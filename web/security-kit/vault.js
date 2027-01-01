// Consent, templates and the try counter, kept on the device.
//
// Nothing can be saved for a person without their consent on record. Withdrawing it deletes their templates
// at once. Templates are sealed with AES-GCM before they are stored, and tied to the person, the kind and the
// model, so one person's record cannot be moved under another's name.
import { b64, unb64, utf8 } from './bytes.js';

export const KINDS = ['face', 'voice'];
const DAY = 86_400_000;

export function memoryStore() {
  const map = new Map();
  return {
    get: async (k) => (map.has(k) ? structuredClone(map.get(k)) : undefined),
    set: async (k, v) => { map.set(k, structuredClone(v)); },
    delete: async (k) => { map.delete(k); },
    keys: async () => [...map.keys()],
  };
}

export function indexedDbStore(name = 'asoc-security') {
  const open = () => new Promise((resolve, reject) => {
    const r = indexedDB.open(name, 1);
    r.onupgradeneeded = () => r.result.createObjectStore('kv');
    r.onsuccess = () => resolve(r.result);
    r.onerror = () => reject(r.error);
  });
  const run = async (mode, make) => {
    const db = await open();
    try {
      return await new Promise((resolve, reject) => {
        const tx = db.transaction('kv', mode);
        const request = make(tx.objectStore('kv'));
        tx.oncomplete = () => resolve(request.result);
        tx.onerror = tx.onabort = () => reject(tx.error);
      });
    } finally {
      db.close();
    }
  };
  return {
    get: (k) => run('readonly', (s) => s.get(k)),
    set: async (k, v) => { await run('readwrite', (s) => s.put(v, k)); },
    delete: async (k) => { await run('readwrite', (s) => s.delete(k)); },
    keys: () => run('readonly', (s) => s.getAllKeys()),
  };
}

/** An AES key that can be used but not read out, kept in the same store (IndexedDB can hold a CryptoKey). */
export function webCryptoSealer(store) {
  let made;
  const key = () => (made ??= (async () => {
    let k = await store.get('sealer:key');
    if (!k) {
      k = await crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
      await store.set('sealer:key', k);
    }
    return k;
  })().catch((e) => { made = undefined; throw e; }));
  return {
    async seal(text, context) {
      const iv = crypto.getRandomValues(new Uint8Array(12));
      const out = await crypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData: utf8(context) }, await key(), utf8(text));
      return `${b64(iv)}.${b64(out)}`;
    },
    async open(sealed, context) {
      const [iv, body] = sealed.split('.').map(unb64);
      const out = await crypto.subtle.decrypt({ name: 'AES-GCM', iv, additionalData: utf8(context) }, await key(), body);
      return new TextDecoder().decode(out);
    },
  };
}

const checkKind = (kind) => { if (!KINDS.includes(kind)) throw new Error(`Unknown kind ${kind}.`); };
const name = (what, kind, subject) => {
  checkKind(kind);
  if (!subject) throw new Error('A person id is needed.');
  return `${what}:${kind}:${encodeURIComponent(subject)}`;
};

export function createVault({ store, sealer = webCryptoSealer(store), now = () => Date.now(), retainDays = 365, maxTries = 5, lockMs = 15 * 60_000 }) {
  const consentOf = async (subject, kind) => store.get(name('consent', kind, subject));
  const active = (c) => Boolean(c && !c.withdrawnAt);

  const vault = {
    /** Call only after showing the person a notice and getting their own yes. */
    async grantConsent(subject, kind, { noticeVersion, purpose }) {
      if (!noticeVersion || !purpose) throw new Error('Consent needs a notice version and a purpose.');
      await store.set(name('consent', kind, subject), { subject, kind, noticeVersion, purpose, grantedAt: now(), withdrawnAt: null });
    },
    consentOf,
    hasConsent: async (subject, kind) => active(await consentOf(subject, kind)),
    async withdrawConsent(subject, kind) {
      await store.delete(name('template', kind, subject));
      await store.delete(name('tries', kind, subject));
      const c = await consentOf(subject, kind);
      if (active(c)) await store.set(name('consent', kind, subject), { ...c, withdrawnAt: now() });
    },
    /** Everything about a person on this device, consent records included. */
    async erase(subject) {
      for (const kind of KINDS) for (const what of ['template', 'tries', 'consent']) await store.delete(name(what, kind, subject));
    },
    async save(subject, kind, modelId, samples) {
      if (!active(await consentOf(subject, kind))) throw Object.assign(new Error('No consent on record.'), { code: 'no-consent' });
      const context = `${kind}|${subject}|${modelId}`;
      await store.set(name('template', kind, subject), {
        modelId, enrolledAt: now(), usedAt: now(), sealed: await sealer.seal(JSON.stringify(samples.map((s) => Array.from(s))), context),
      });
      await store.delete(name('tries', kind, subject));
    },
    /** The samples, or null when there are none that can be used: never enrolled, another model, too old, or unreadable. */
    async load(subject, kind, modelId) {
      if (!active(await consentOf(subject, kind))) return null;
      const record = await store.get(name('template', kind, subject));
      if (!record || record.modelId !== modelId) return null;
      if (now() - record.usedAt > retainDays * DAY) { await store.delete(name('template', kind, subject)); return null; }
      try {
        return JSON.parse(await sealer.open(record.sealed, `${kind}|${subject}|${modelId}`));
      } catch {
        return null;
      }
    },
    async lockedUntil(subject, kind) {
      const t = await store.get(name('tries', kind, subject));
      return t?.lockedUntil > now() ? t.lockedUntil : null;
    },
    async recordTry(subject, kind, passed) {
      if (passed) {
        await store.delete(name('tries', kind, subject));
        const record = await store.get(name('template', kind, subject));
        if (record) await store.set(name('template', kind, subject), { ...record, usedAt: now() });
        return;
      }
      const t = (await store.get(name('tries', kind, subject))) ?? { failed: 0, lockedUntil: 0 };
      const failed = (t.lockedUntil && t.lockedUntil <= now() ? 0 : t.failed) + 1;
      await store.set(name('tries', kind, subject), { failed, lockedUntil: failed >= maxTries ? now() + lockMs : 0 });
    },
    /** Deletes templates nobody has used for `retainDays`. Call it when the app starts. */
    async purge() {
      let removed = 0;
      for (const k of await store.keys()) {
        if (typeof k !== 'string' || !k.startsWith('template:')) continue;
        const record = await store.get(k);
        if (record && now() - record.usedAt > retainDays * DAY) { await store.delete(k); removed++; }
      }
      return removed;
    },
  };
  return vault;
}
