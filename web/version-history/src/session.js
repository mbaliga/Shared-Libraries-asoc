// The history of the design that is open. An app hands over its design and hears back when another state of it should be shown; versions,
// branches, clones, comparing, bringing branches together and the connection to Git are all here, with no page and no app in sight.
//   app: { id, name, version (of its files), words: { one: 'design', many: 'designs', a: 'a design' }, sets, toFiles(design) Map of path to text, fromFiles(Map, version) design, owns(path), model(design), design(model, like),
//          rename, titleOf(design), withTitle(design, name), describe(change, a, b) { group, text, ids }, check(design) notes or throws }
//   host: { get() the design now (also while an earlier one is shown), set(design, why) go on with this one and forget undo, show(design, true) only show
//          it and show(null, false) come back, changed() the history moved, who() { name, email } }
import { Graph } from './repo.js';
import { commitBytes, tagBytes, nameOf } from './objects.js';
import { utf8 } from './bytes.js';
import { differ, merge, lines } from './doc.js';
import { MARK, KIND, KINDS, HEAD, TAG, slug, label, free } from './names.js';
import { writeBundle, readBundle, readPack } from './pack.js';

const now = () => Math.floor(Date.now() / 1000), uid = () => Array.from(crypto.getRandomValues(new Uint8Array(8)), (b) => b.toString(16).padStart(2, '0')).join('');
/** When a version is kept by itself: after this much quiet, this long since the last one, or this many steps. */
export const AUTO = { quiet: 45, every: 600, steps: 80 };

export class Session {
  constructor({ app, host, store }) { this.app = app; this.host = host; this.store = store; this.g = new Graph(store); this.rec = null; this.last = 0; this.words = { one: 'design', many: 'designs', a: `a ${app.words?.one || 'design'}`, ...app.words }; this.line = Promise.resolve(); this.looking = null; }
  /** One thing at a time: two quick taps never write over each other. */
  turn(f) { const r = this.line.then(f); this.line = r.catch(() => {}); return r; }
  /** Files the app wrote, the marker with them. All others are someone else's and are left as they are. */
  owns(p) { return p === MARK || this.app.owns(p); }
  get branch() { return label(this.rec.head); }
  get tip() { return this.rec.refs[this.rec.head] || null; }
  get steps() { return this.rec?.steps || []; }

  // ── opening
  /** Picks up the design the app has just brought back, or starts a history for it. brought: false when the app opened something of its own, such as
   *  a sample. Work from before there was a history is one version with no past, and this is its only other copy, so it is never taken for untouched. */
  open(id, brought = true) { return this.turn(async () => { this.rec = id ? await this.store.repo(id) : null; if (this.rec?.app !== this.app.id) this.rec = null; if (!this.rec) await this.fresh(brought); this.last = Date.now(); this.host.changed(); return this.rec.id; }); }
  /** The app has opened something else (a new design, a file, a sample): it gets a history of its own. Steps not yet in a version of the old one go in first. */
  begin(before) { return this.turn(async () => { const old = this.rec; if (old && before) await this.write({ design: before }); const idle = old && !old.brought && !old.remote && Object.keys(old.refs).length === 1 && !(await this.g.commit(this.tip)).parents.length; await this.fresh(); if (idle) await this.store.forget(old.id); // a design nothing was done to leaves no trace
    this.host.changed(); return this.rec.id; }); }
  async fresh(brought = false) { this.looking = null; const t = Date.now(); this.rec = { id: uid(), app: this.app.id, title: this.app.titleOf(this.host.get()), made: t, used: t, head: HEAD + 'main', refs: {}, steps: [], remote: null, seen: {}, ...(brought ? { brought } : {}) }; await this.write({ subject: 'Start', kind: 'start', force: true }); }

  // ── steps, as the app makes them
  /** One change was made. text: what it did, in the app's words. by: 'you' or 'ai'. over: it goes on from the last one, as a slider does, and takes its place. */
  step(text, by = 'you', over = false) { if (!this.rec) return; if (over && this.count?.length) { const n = this.count.pop(); if (n) this.rec.steps.splice(-n); } for (const t of [].concat(text).filter(Boolean)) this.rec.steps.push({ text: String(t).replace(/\s+/g, ' ').slice(0, 200), by, at: Date.now() }); this.undone = []; this.count = [...(this.count || []), [].concat(text).filter(Boolean).length].slice(-300); this.moved(); }
  back() { if (!this.rec) return; const n = this.count?.pop() ?? 1; (this.undone = this.undone || []).push({ n, list: n && this.rec.steps.length >= n ? this.rec.steps.splice(-n) : [] }); this.moved(); }
  again() { if (!this.rec) return; const u = this.undone?.pop(); if (!u) return; this.rec.steps.push(...u.list); (this.count = this.count || []).push(u.n); this.moved(); }
  moved() { this.touched = Date.now(); this.host.changed('steps'); clearTimeout(this.kt); this.kt = setTimeout(() => this.turn(() => this.keep()), 1500); this.kt.unref?.(); }
  async keep() { if (this.rec) await this.store.write({ repo: this.rec }); }
  /** Called now and then by the page. Keeps a version when the work has gone quiet or has gone on for long. */
  tick() { if (!this.rec || this.looking || !this.steps.length || this.held) return; const t = Date.now(), quiet = (t - (this.touched || 0)) / 1000, since = (t - this.last) / 1000; if ((since > AUTO.every && quiet > AUTO.quiet) || since > AUTO.every * 2 || this.steps.length >= AUTO.steps) return this.save(); }

  // ── versions
  /** Keeps a version of the design as it is. With a name it is one of yours; without, one the app keeps by itself. */
  save(name, note) { return this.turn(() => this.write({ subject: name, note, kind: name ? 'version' : 'auto' })); }
  /** A version made of one request to a model, so that what it did stands apart from what you did. Call before() first. */
  asked(text) { return this.turn(() => this.write({ subject: text, kind: 'ai' })); }
  before() { return this.turn(() => this.write({})); }

  async write({ design = this.host.get(), subject, note, kind = 'auto', parents, force, files, ref = this.rec.head } = {}) {
    const rec = this.rec, tip = rec.refs[ref] || null, n = rec.steps.length, steps = parents || kind === 'start' ? [] : rec.steps.slice(0, n), list = files || this.app.toFiles(design); list.set(MARK, lines({ app: this.app.id, name: this.app.name, version: this.app.version || 1 }));
    if (tip) { const was = await this.g.listing(tip); for (const [p, e] of was) if (!this.owns(p) && !list.has(p)) list.set(p, e); } // files other people put in the repository stay in it
    const { tree, objects } = await this.g.snapshot(list), old = tip && (await this.g.commit(tip));
    if (old && old.tree === tree && !force && !parents) { if (n) { rec.steps.splice(0, n); this.count = []; } if (kind === 'version') return this.mark(tip, subject); await this.keep(); return null; }
    subject = String(subject || '').replace(/\s+/g, ' ').trim().slice(0, 120) || (steps.length ? steps[0].text + (steps.length > 1 ? `, and ${steps.length - 1} more` : '') : 'Changes');
    const by = this.host.who?.() || {}, me = { name: by.name || this.app.name, email: by.email || '', time: Math.max(now(), old ? old.committer.time : 0) }, body = steps.slice(0, 200).map((s) => `- ${s.by === 'ai' && kind !== 'ai' ? 'AI: ' : ''}${s.text}`);
    const message = [subject, note && '\n' + String(note).trim(), body.length && '\n' + body.join('\n'), `\n${KIND}: ${kind}`].filter(Boolean).join('\n'), data = commitBytes({ tree, parents: parents || (tip ? [tip] : []), author: me, message }), sha = nameOf('commit', data);
    objects.push({ sha, type: 'commit', data }); const title = this.app.titleOf(design), next = { ...rec, title, used: Date.now(), steps: rec.steps.slice(n), refs: { ...rec.refs, [ref]: sha } };
    if (!(await this.store.write({ objects: await this.g.compress(objects), repo: next, expect: tip ? { [ref]: tip } : undefined }))) { // another tab has moved this branch: nothing is written over, this one goes on beside it
      const now2 = await this.store.repo(rec.id), side = HEAD + free(ref.slice(HEAD.length) + '-other-window', new Set(Object.keys(now2.refs).map((r) => r.slice(HEAD.length)))); Object.assign(next, { refs: { ...now2.refs, [side]: sha }, head: side }); await this.store.write({ objects: await this.g.compress(objects), repo: next }); next.told = `This ${this.words.one} is open in another window. What you do here now goes on the branch ${label(side)}.`;
    }
    const told = next.told; delete next.told; this.rec = next; this.count = []; this.undone = []; this.last = Date.now(); this.host.changed(); if (told) this.host.say?.(told); return sha;
  }
  /** Gives an earlier version a name: a Git tag that carries it. */
  async mark(sha, name) { name = String(name).replace(/\s+/g, ' ').trim().slice(0, 120); if (!name) return null; const taken = new Set(Object.keys(this.rec.refs).filter((r) => r.startsWith(TAG)).map((r) => r.slice(TAG.length))), tag = free(slug(name), taken), by = this.host.who?.() || {}, data = tagBytes({ object: sha, tag, tagger: { name: by.name || this.app.name, email: by.email || '', time: now() }, message: name }), id = nameOf('tag', data); this.rec.refs[TAG + tag] = id; await this.store.write({ objects: await this.g.compress([{ sha: id, type: 'tag', data }]), repo: this.rec }); this.host.changed(); return sha; }
  name(sha, name) { return this.turn(() => this.mark(sha, name)); }

  /** The versions of a branch, newest first: { sha, name, kind, time, who, steps, note, parents, names, branches }. */
  async versions(ref = this.rec.head, limit = 500) {
    const tip = this.rec.refs[ref] || this.rec.seen[ref]; if (!tip) return []; const names = new Map(), at = new Map(); for (const [r, s] of Object.entries(this.rec.refs)) if (r.startsWith(TAG)) { const t = await this.g.tag(s), c = await this.g.peel(s); names.set(c, [...(names.get(c) || []), t ? t.message.trim().split('\n')[0] : label(r)]); } else at.set(s, [...(at.get(s) || []), r]);
    return (await this.g.log([tip], limit)).map((c) => ({ ...read(c), names: names.get(c.sha) || [], branches: at.get(c.sha) || [] }));
  }
  /** The design as it was in a version. */
  async design(sha) { const m = new Map(); for (const [p, e] of await this.g.listing(sha)) if (this.owns(p)) m.set(p, await this.g.textOf(e.sha)); return this.read(m); }
  read(m) { let a = {}; try { a = JSON.parse(m.get(MARK)); } catch { /* said below */ } if (a?.app !== this.app.id) { const by = String(a?.name || a?.app || '').replace(/\s+/g, ' ').trim().slice(0, 60); throw new Error(by ? `This was made with ${by}. Open it there.` : `Nothing in this Git history was made with ${this.app.name}.`); } if (a.version > (this.app.version || 1)) throw new Error(`This was made with a newer version of ${this.app.name}.`); m.delete(MARK); try { return this.app.fromFiles(m, a.version); } catch (e) { throw e instanceof SyntaxError ? new Error('The files of this version cannot be read. Someone may have changed them by hand.') : e; } }
  /** Shows an earlier version on the canvas without changing anything; look(null) comes back. */
  look(sha) { return this.turn(async () => { if (!sha) { if (this.looking) { this.looking = null; this.host.show(null, false); this.host.changed(); } return null; } const d = await this.design(sha); this.looking = { sha, design: d }; this.host.show(d, true); this.host.changed(); return d; }); }
  leave() { if (this.looking) { this.looking = null; this.host.show(null, false); } }
  /** Goes on from an earlier version. Nothing is thrown away: what was here is kept first, and going back is a new version on top. */
  restore(sha) { return this.turn(async () => { this.leave(); await this.write({}); const v = read(await this.g.commit(sha)), d = await this.design(sha), n = (await this.versions()).find((x) => x.sha === sha)?.names[0]; await this.write({ design: d, subject: `Back to ${n || v.name}`, kind: 'restore' }); this.host.set(d, 'restore'); return this.tip; }); }

  // ── branches
  branches() { return Object.entries(this.rec.refs).filter(([r]) => r.startsWith(HEAD)).map(([ref, sha]) => ({ ref, sha, name: label(ref), here: ref === this.rec.head })); }
  /** Branches that are on the connected Git and not here yet. */
  away() { return Object.entries(this.rec.seen).filter(([r]) => r.startsWith(HEAD) && !this.rec.refs[r]).map(([ref, sha]) => ({ ref, sha, name: label(ref) })); }
  /** Starts a branch, from here or from an earlier version, and goes to it. */
  start(name, from) { return this.turn(async () => { this.leave(); await this.write({}); const ref = HEAD + free(slug(name), new Set([...Object.keys(this.rec.refs), ...Object.keys(this.rec.seen)].filter((r) => r.startsWith(HEAD)).map((r) => r.slice(HEAD.length)))), sha = from || this.tip, d = from && from !== this.tip ? await this.design(from) : null; this.rec.refs[ref] = sha; this.rec.head = ref; await this.keep(); if (d) this.host.set(d, 'branch'); this.host.changed(); return ref; }); }
  go(ref) { return this.turn(async () => { this.leave(); if (ref === this.rec.head) return; await this.write({}); const sha = this.rec.refs[ref] || this.rec.seen[ref], d = await this.design(sha); this.rec.refs[ref] = sha; this.rec.head = ref; await this.keep(); this.host.set(d, 'branch'); this.host.changed(); }); }
  rename(ref, name) { return this.turn(async () => { const to = HEAD + slug(name); if (to === ref) return ref; if (this.rec.refs[to]) throw new Error(`There is a branch called ${label(to)} already.`); this.rec.refs[to] = this.rec.refs[ref]; delete this.rec.refs[ref]; if (this.rec.head === ref) this.rec.head = to; await this.keep(); this.host.changed(); return to; }); }
  /** Whether everything on a branch is also on another one, so that removing it loses nothing. */
  async safe(ref) { for (const b of this.branches()) if (b.ref !== ref && (await this.g.isBehind(this.rec.refs[ref], b.sha))) return true; return false; }
  remove(ref) { return this.turn(async () => { if (ref === this.rec.head) throw new Error('This branch is open. Go to another one first.'); delete this.rec.refs[ref]; await this.keep(); this.host.changed(); }); }

  // ── comparing and bringing together
  /** What changed from one version to another (or to the design as it is now, when b is blank): [{ kind, group, text, ids }]. */
  async compare(a, b) { const A = typeof a === 'string' ? await this.design(a) : a, B = b == null ? this.host.get() : typeof b === 'string' ? await this.design(b) : b; return this.told(A, B); }
  told(A, B) { const all = differ(this.app.model(A), this.app.model(B)), many = new Map(), one = []; for (const c of all) if (this.app.sets?.[c.set]?.many) { const k = c.set + c.kind; if (many.has(k)) many.get(k).count++; else { const m = { ...c, many: true, count: 1 }; many.set(k, m); one.push(m); } } else one.push(c);
    return one.flatMap((c) => { const d = this.app.describe(c, A, B); return d ? [].concat(d).map((x) => ({ kind: c.kind, ...x })) : []; }); }
  /**
   * Brings another branch into this one. Returns { done: true } when it could simply follow, { nothing: true }, or a plan to look at:
   * { ref, name, clashes: [{ key, text, ours, theirs }], changes, notes, picks }. Call bring(plan) with plan.picks filled in to go through with it.
   */
  weigh(ref, picks = {}, called) { return this.turn(async () => {
    this.leave(); if (this.steps.length) await this.write({}); const mine = this.tip, theirs = this.rec.refs[ref] || this.rec.seen[ref] || ref, name = called || label(ref); if (await this.g.isBehind(theirs, mine)) return { nothing: true, name }; const base = await this.g.base(mine, theirs); if (!base) throw new Error('These two have no version in common, so they cannot be brought together.');
    if (base === mine) return { ref, name, follow: theirs, mine, clashes: [], notes: [], changes: await this.compare(mine, theirs), picks };
    const [B, O, T] = [await this.design(base), await this.design(mine), await this.design(theirs)], m = merge(this.app.model(B), this.app.model(O), this.app.model(T), this.app, picks), made = this.app.design(m.model, O, T); let notes = [...m.notes, ...(made.notes || [])], design = made.design, wrong = null; try { notes = [...notes, ...(this.app.check?.(design) || [])]; } catch (e) { wrong = e.message; }
    const extra = await this.others(base, mine, theirs, picks); return { ref, name, mine, theirs, design, wrong, notes, picks, extra: extra.files, clashes: [...m.clashes.map((c) => ({ key: c.key, ...this.app.clash(c, O, T) })), ...extra.clashes], changes: wrong ? [] : this.told(O, design) };
  }); }
  /** Files in the repository that are not the app's: the same rule, whole files. */
  async others(b, o, t, picks) { const [B, O, T] = await Promise.all([b, o, t].map(async (s) => new Map([...(await this.g.listing(s))].filter(([p]) => !this.owns(p)).map(([p, e]) => [p, e])))), files = new Map(), clashes = [], eq = (x, y) => x?.sha === y?.sha; for (const p of new Set([...O.keys(), ...T.keys()])) { const x = O.get(p), y = T.get(p), w = B.get(p); let v; if (eq(x, y) || eq(w, y)) v = x; else if (eq(w, x)) v = y; else { const key = 'file/' + p; clashes.push({ key, text: `File ${p}`, ours: x ? 'Yours' : 'Removed', theirs: y ? 'Theirs' : 'Removed' }); v = picks[key] === 'theirs' ? y : x; } if (v) files.set(p, v); } return { files, clashes }; }
  bring(plan) { return this.turn(async () => {
    if (this.tip !== plan.mine || this.steps.length) throw new Error(`The ${this.words.one} changed meanwhile. Look at the two again.`); if (plan.wrong) throw new Error(plan.wrong);
    if (plan.follow) { const d = await this.design(plan.follow); this.rec.refs[this.rec.head] = plan.follow; await this.keep(); this.host.set(d, 'merge'); this.host.changed(); return this.tip; }
    const files = this.app.toFiles(plan.design); for (const [p, e] of plan.extra) files.set(p, e); const n = plan.clashes.length, sha = await this.write({ design: plan.design, files, subject: `${plan.name} brought into ${this.branch}`, note: [...plan.notes, n && `${n} ${n > 1 ? 'things were' : 'thing was'} changed on both; ${plan.clashes.map((c) => `${c.text}: ${plan.picks[c.key] === 'theirs' ? c.theirs : c.ours}`).join('; ')}`].filter(Boolean).join('\n'), kind: 'merge', parents: [plan.mine, plan.theirs], force: true }); this.host.set(plan.design, 'merge'); return sha;
  }); }

  // ── designs on this device
  async designs() { return (await this.store.repos()).filter((r) => r.app === this.app.id).sort((a, b) => b.used - a.used).map((r) => ({ id: r.id, title: r.title, used: r.used, branches: Object.keys(r.refs).filter((x) => x.startsWith(HEAD)).length, here: r.id === this.rec?.id, remote: r.remote?.label || null })); }
  visit(id) { return this.turn(async () => { this.leave(); if (this.rec) await this.write({}); const r = await this.store.repo(id); if (!r) throw new Error(`That ${this.words.one} is no longer here.`); const old = this.rec; this.rec = r; try { const d = await this.design(this.tip); r.used = Date.now(); await this.keep(); this.count = []; this.host.set(d, 'open'); this.host.changed(); } catch (e) { this.rec = old; throw e; } return id; }); }
  /** A second design with the same history, free to go its own way. It takes no extra room and has no connection to Git. */
  clone(title) { return this.turn(async () => { this.leave(); await this.write({}); const t = Date.now(), r = { ...structuredClone(this.rec), id: uid(), title, made: t, used: t, remote: null, seen: {}, steps: [] }; const d = this.app.withTitle(await this.design(this.tip), title); this.rec = r; await this.keep(); await this.write({ design: d, subject: `Copied from ${this.rec.title}`, kind: 'clone' }); this.host.set(d, 'open'); this.host.changed(); return r.id; }); }
  discard(id) { return this.turn(async () => { if (id === this.rec?.id) throw new Error(`This ${this.words.one} is open. Open another one first.`); await this.store.forget(id); await this.tidy(); this.host.changed(); }); }
  async tidy() { const keep = new Set(); for (const r of await this.store.repos()) for (const s of await this.g.reach([...Object.values(r.refs), ...Object.values(r.seen || {})])) keep.add(s); this.g.seen.clear(); return this.store.tidy(keep); }

  // ── Git, as a file and as a connection
  async everything() { const refs = Object.fromEntries(Object.entries(this.rec.refs)), list = []; for (const s of await this.g.reach(Object.values(refs))) list.push({ sha: s, ...(await this.g.must(s)) }); return { refs, list }; }
  bundle() { return this.turn(async () => { await this.write({}); const { refs, list } = await this.everything(); return writeBundle({ HEAD: this.tip, ...refs }, list); }); }
  /** Opens a history from a bundle, a folder or a server as a design of its own. */
  async takeBundle(bytes) { const { refs, pack } = readBundle(bytes); return this.take({ refs, objects: await readPack(pack) }); }
  take({ refs, objects, head, remote = null }) { return this.turn(async () => {
    this.leave(); const heads = Object.keys(refs).filter((r) => r.startsWith(HEAD)); if (!heads.length) throw new Error('There are no versions in it.'); const h = head && refs[head] ? head : heads.find((r) => refs[r] === refs.HEAD) || (refs[HEAD + 'main'] ? HEAD + 'main' : heads[0]); await this.store.write({ objects: await this.g.compress(objects) });
    if (this.rec) await this.write({}); const old = this.rec, t = Date.now(), own = Object.fromEntries(Object.entries(refs).filter(([r]) => r.startsWith(HEAD) || r.startsWith(TAG))); this.rec = { id: uid(), app: this.app.id, title: '', made: t, used: t, head: h, refs: own, steps: [], remote, seen: remote ? { ...own } : {} };
    try { await this.g.reach(Object.values(own)); const d = await this.design(this.tip); this.rec.title = this.app.titleOf(d); await this.keep(); this.count = []; this.host.set(d, 'open'); this.host.changed(); return this.rec.id; } catch (e) { this.rec = old; await this.tidy(); throw e; }
  }); }
  connect(remote) { return this.turn(async () => { this.rec.remote = remote; this.rec.seen = {}; await this.keep(); this.host.changed(); }); }
  disconnect() { return this.connect(null); }
  /**
   * Meets the connected Git: takes what is new there, sends what is new here. Never writes over anything there. `port` is a remote from
   * remotes.js. Returns { got, sent, merge: ref } where merge names the open branch when both sides moved and the person has to look.
   */
  sync(port, tell = () => {}) { return this.turn(async () => {
    this.leave(); await this.write({}); tell('Looking'); const { refs: there } = await port.list(), own = Object.fromEntries(Object.entries(there).filter(([r]) => r.startsWith(HEAD) || r.startsWith(TAG))), rec = this.rec, want = []; for (const s of new Set(Object.values(own))) if (!(await this.store.has([s])).size) want.push(s);
    if (want.length) { tell('Getting versions'); const objs = await port.get(want, await this.recent(), async (s) => (await this.store.has([s])).size > 0, tell, (s) => this.g.read(s)); await this.store.write({ objects: await this.g.compress(objs) }); await this.g.reach(want); }
    const heads = Object.keys(own).filter((r) => r.startsWith(HEAD)); if (heads.length && !Object.keys(rec.seen).length) { const mine = await this.g.ancestors(this.tip); let any = false; for (const r of heads) for (const s of await this.g.ancestors(own[r])) if (mine.has(s)) any = true; if (!any) throw new Error(`That repository holds something else already. Make an empty one for this ${this.words.one}, or open what is in it as ${this.words.a} of its own.`); }
    rec.seen = { ...own }; const send = [], out = { got: 0, sent: 0, merge: null, later: [] }; let reload = null;
    for (const [r, s] of Object.entries(rec.refs)) { const t = own[r]; if (t === s) continue; if (!t) { send.push({ ref: r, from: null, to: s }); continue; } if (r.startsWith(TAG)) continue; if (await this.g.isBehind(s, t)) { rec.refs[r] = t; out.got++; if (r === rec.head) reload = t; } else if (await this.g.isBehind(t, s)) send.push({ ref: r, from: t, to: s }); else if (r === rec.head) out.merge = r; else out.later.push(label(r)); }
    for (const [r, s] of Object.entries(own)) if (r.startsWith(TAG) && !rec.refs[r]) { rec.refs[r] = s; }
    await this.keep(); if (reload) this.host.set(await this.design(reload), 'sync');
    if (send.length) { tell('Sending versions'); const need = await this.g.reach(send.map((x) => x.to), [...new Set(await Promise.all(Object.values(own).map((s) => this.g.peel(s))))]), refsNow = await port.put(send, need, (s) => this.g.must(s), tell); Object.assign(rec.seen, refsNow || Object.fromEntries(send.map((x) => [x.ref, x.to]))); out.sent = send.length; }
    rec.synced = Date.now(); await this.keep(); this.host.changed(); return out;
  }); }
  async recent() { return (await this.g.log(Object.entries(this.rec.refs).filter(([r]) => r.startsWith(HEAD)).map(([, s]) => s), 200)).map((c) => c.sha); }
  /** The open branch as the connected Git has it: what to weigh() when both sides moved. */
  get there() { return this.rec.seen[this.rec.head]; }
}
/** A Git commit as a version to show. One made with any other Git tool reads just as well. */
export function read(c) {
  const [subject, ...rest] = c.message.trim().split('\n'), told = new RegExp(`^${KIND}: (\\w+)$`, 'm').exec(c.message)?.[1], kind = KINDS.includes(told) ? told : c.parents.length > 1 ? 'merge' : 'version', body = rest.filter((l) => !l.startsWith(KIND + ': '));
  return { sha: c.sha, parents: c.parents, name: subject || 'No name', kind, time: c.author.time, who: c.author.name, steps: body.filter((l) => l.startsWith('- ')).map((l) => (l.startsWith('- AI: ') ? { text: l.slice(6), by: 'ai' } : { text: l.slice(2), by: kind === 'ai' ? 'ai' : 'you' })), note: body.filter((l) => !l.startsWith('- ')).join('\n').trim() };
}
