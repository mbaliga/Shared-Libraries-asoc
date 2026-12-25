// Just enough of a page for the panel to draw itself in Node: elements that hold elements, ids, classes and clicks.
class El {
  constructor(tag) { this.tagName = tag.toUpperCase(); this.kids = []; this.attrs = {}; this.on = {}; this.style = {}; this.dataset = {}; this.hidden = false; this.value = ''; this.parentNode = null; this.own = '';
    this.classList = { toggle: (c, on) => { const l = new Set(this.className.split(' ').filter(Boolean)); if (on ?? !l.has(c)) l.add(c); else l.delete(c); this.className = [...l].join(' '); } }; }
  get className() { return this.attrs.class || ''; } set className(v) { this.attrs.class = v; } get id() { return this.attrs.id; }
  get textContent() { return this.own + this.kids.map((k) => (k instanceof El ? k.textContent : k)).join(''); } set textContent(v) { this.kids = []; this.own = String(v); } set innerHTML(v) { this.html = v; }
  get isConnected() { return this === document.body || !!this.parentNode?.isConnected; }
  setAttribute(k, v) { if (k === 'hidden') this.hidden = true; else if (k === 'value') this.value = v; else this.attrs[k] = String(v); }
  addEventListener(n, f) { (this.on[n] = this.on[n] || []).push(f); } append(...l) { for (const k of l) { if (k instanceof El) k.parentNode = this; this.kids.push(k); } } replaceChildren(...l) { for (const k of this.kids) if (k instanceof El) k.parentNode = null; this.kids = []; this.own = ''; this.append(...l); }
  replaceWith(e) { const p = this.parentNode; p.kids[p.kids.indexOf(this)] = e; e.parentNode = p; } contains(e) { return e === this || this.kids.some((k) => k instanceof El && k.contains(e)); } focus() {} blur() {} select() {}
  all() { return this.kids.flatMap((k) => (k instanceof El ? [k, ...k.all()] : [])); }
  querySelectorAll(q) { const last = q.split(' ').at(-1), [, tag, id, cls] = /^([a-z]*)(?:#([\w-]+))?(?:\.([\w-]+))?/.exec(last); return this.all().filter((e) => (!tag || e.tagName === tag.toUpperCase()) && (!id || e.id === id) && (!cls || e.className.split(' ').includes(cls)) && (!/\[id\]/.test(last) || e.id)); } querySelector(q) { return this.querySelectorAll(q)[0] || null; }
  async click() { for (const f of this.on.click || []) await f({ target: this, preventDefault() {}, stopPropagation() {} }); }
}
export function page() {
  const mem = new Map(); globalThis.document = { createElement: (t) => new El(t), head: new El('head'), body: new El('body'), activeElement: null, hidden: false, addEventListener() {}, querySelector: () => null }; globalThis.window = {}; globalThis.addEventListener = () => {}; globalThis.localStorage = { getItem: (k) => mem.get(k) ?? null, setItem: (k, v) => mem.set(k, v) };
  const every = globalThis.setInterval; globalThis.setInterval = (...a) => { const t = every(...a); t.unref(); return t; };
  return { box: () => document.body.kids.find((e) => e.className.split(' ')[0] === 'ah'), press: async (text) => { const b = document.body.all().find((e) => e.tagName === 'BUTTON' && (e.textContent === text || e.attrs['aria-label'] === text || e.querySelector('b')?.textContent === text)); if (!b) throw new Error(`No button ${text} in: ${document.body.textContent}`); await b.click(); await rest(); } };
}
export const rest = async () => { for (let i = 0; i < 12; i++) await new Promise((ok) => setTimeout(ok, 4)); };
