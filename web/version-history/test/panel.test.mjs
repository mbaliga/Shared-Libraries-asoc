// The panel over a design that goes away under it, and what it says after an undo.
import test from 'node:test'; import assert from 'node:assert/strict';
import { app } from './toy.mjs'; import { page, rest } from './dom.mjs';
const P = page(), { createHistory } = await import('../src/panel.js');
async function start() {
  document.body.replaceChildren(); const h = { doc: { title: 'Sketch', scale: 1, notes: [] }, shown: null, said: [] };
  h.H = await createHistory({ app, get: () => h.doc, set: (d) => { h.doc = d; h.shown = null; }, show: (d, on) => { h.shown = on ? d : null; }, say: (t) => h.said.push(t) }); await h.H.open(false); h.put = (id, at) => { h.doc = { ...h.doc, notes: [...h.doc.notes.filter((n) => n.id !== id), { id, at }] }; h.H.step(`Put ${id}`); }; return h;
}
/** Two branches, the other one being looked at on top of this one. */
async function trial() { const h = await start(), s = h.H.session; h.put('n1', 1); await s.save('Base'); await s.start('Side'); h.put('n2', 2); await s.go('refs/heads/main'); h.put('n3', 3); h.H.toggle(true); await rest(); await P.press('Branches'); await P.press('Side'); await P.press('Bring into Main'); assert.equal(h.H.looking, true); assert.equal(h.shown.notes.length, 3); return h; }

test('another design opened while two branches are being looked at: the panel lets go of them', async () => {
  const h = await trial(), before = h.doc; h.doc = { title: 'Another', scale: 1, notes: [] }; h.shown = null; await h.H.begin(before); await rest(); assert.equal(h.H.looking, false, 'the app takes changes again'); assert.doesNotMatch(P.box().textContent, /missing/); assert.match(P.box().textContent, /^History/);
});
test('a design set aside while two branches are being looked at is on the canvas again first', async () => { const h = await trial(); await h.H.park(); await rest(); assert.equal(h.shown, null); assert.equal(h.H.looking, false); h.H.toggle(true); await rest(); assert.match(P.box().textContent, /^History/); });
test('after an undo past the last version the panel says so, and that version can be looked at', async () => {
  const h = await start(), s = h.H.session, first = h.doc; h.put('n1', 1); await s.save('With a note'); h.doc = first; h.H.back(); h.H.toggle(true); await rest(); assert.match(P.box().textContent, /taken back since the last version/); await P.press('With a note'); assert.equal(h.shown?.notes.length, 1, 'the version, not the design as it is now');
  await P.press('Back'); await s.look(null); h.put('n1', 1); await s.save(); await rest(); assert.match(P.box().textContent, /Nothing new since the last version/);
});
