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
    add: async (k, v) => { if (!map.has(k)) map.set(k, structuredClone(v)); },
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
    // Only if there is nothing there. add() fails when there is, which is fine.
    add: async (k, v) => { try { await run('readwrite', (s) => s.add(v, k)); } catch (e) { if (e?.name !== 'ConstraintError') throw e; } },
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
      // Two tabs may both get here: the first to write wins, and both then read that one.
      await store.add('sealer:key', await crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']));
      k = await store.get('sealer:key');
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
  const hasConsent = async (subject, kind) => active(await consentOf(subject, kind));

  // Every change to a person's records waits for the one before, here and in other tabs, so a withdrawal cannot
  // be undone by a save that was already on its way.
  const queues = new Map();
  const oneAtATime = (subject, work) => {
    const locked = () => (globalThis.navigator?.locks ? navigator.locks.request(`asoc-vault:${subject}`, work) : work());
    const next = (queues.get(subject) ?? Promise.resolve()).then(locked, locked);
    queues.set(subject, next.catch(() => {}));
    return next;
  };

  const withdraw = async (subject, kind) => {
    const c = await consentOf(subject, kind);
    // Consent goes first: if a delete then fails, what is left can no longer be used.
    if (active(c)) await store.set(name('consent', kind, subject), { ...c, withdrawnAt: now() });
    await store.delete(name('template', kind, subject));
  };

  return {
    consentOf,
    hasConsent,
    /** Call only after showing the person a notice and getting their own yes. */
    async grantConsent(subject, kind, { noticeVersion, purpose }) {
      if (!noticeVersion || !purpose) throw new Error('Consent needs a notice version and a purpose.');
      await oneAtATime(subject, async () => {
        // A new yes never revives what was recorded under an old one.
        if (!(await hasConsent(subject, kind))) await store.delete(name('template', kind, subject));
        await store.set(name('consent', kind, subject), { subject, kind, noticeVersion, purpose, grantedAt: now(), withdrawnAt: null });
      });
    },
    /** Deletes the template. The count of wrong tries stays, so this cannot be used to clear a lock. */
    withdrawConsent: (subject, kind) => oneAtATime(subject, () => withdraw(subject, kind)),
    /** This person's consent records, templates and try counts on this device. Device keys: see forgetDevice(). */
    erase: (subject) => oneAtATime(subject, async () => {
      for (const kind of KINDS) {
        await withdraw(subject, kind);
        for (const what of ['tries', 'consent']) await store.delete(name(what, kind, subject));
      }
    }),
    save: (subject, kind, modelId, samples) => oneAtATime(subject, async () => {
      if (!(await hasConsent(subject, kind))) throw Object.assign(new Error('No consent on record.'), { code: 'no-consent' });
      const context = `${kind}|${subject}|${modelId}`;
      await store.set(name('template', kind, subject), {
        modelId, enrolledAt: now(), usedAt: now(), sealed: await sealer.seal(JSON.stringify(samples.map((s) => Array.from(s))), context),
      });
    }),
    /** The samples, or null when there are none that can be used: never enrolled, another model, too old, or unreadable. */
    async load(subject, kind, modelId) {
      if (!(await hasConsent(subject, kind))) return null;
      const record = await store.get(name('template', kind, subject));
      if (!record || record.modelId !== modelId) return null;
      if (now() - record.usedAt > retainDays * DAY) { await store.delete(name('template', kind, subject)); return null; }
      try {
        return JSON.parse(await sealer.open(record.sealed, `${kind}|${subject}|${modelId}`));
      } catch {
        return null;
      }
    },
    /** The lock goes by the device's clock, so someone who can change the clock can end it early. */
    async lockedUntil(subject, kind) {
      const t = await store.get(name('tries', kind, subject));
      return t?.lockedUntil > now() ? t.lockedUntil : null;
    },
    recordTry: (subject, kind, passed) => oneAtATime(subject, async () => {
      if (passed) {
        await store.delete(name('tries', kind, subject));
        const record = await store.get(name('template', kind, subject));
        if (record) await store.set(name('template', kind, subject), { ...record, usedAt: now() });
        return;
      }
      const t = (await store.get(name('tries', kind, subject))) ?? { failed: 0, lockedUntil: 0 };
      const failed = (t.lockedUntil && t.lockedUntil <= now() ? 0 : t.failed) + 1;
      await store.set(name('tries', kind, subject), { failed, lockedUntil: failed >= maxTries ? now() + lockMs : 0 });
    }),
    /** Deletes templates nobody has used for `retainDays`, or without consent. Call it when the app starts. */
    async purge() {
      let removed = 0;
      for (const k of await store.keys()) {
        if (typeof k !== 'string' || !k.startsWith('template:')) continue;
        const record = await store.get(k);
        const consent = await store.get(k.replace('template:', 'consent:'));
        if (record && (!active(consent) || now() - record.usedAt > retainDays * DAY)) { await store.delete(k); removed++; }
      }
      return removed;
    },
  };
}
