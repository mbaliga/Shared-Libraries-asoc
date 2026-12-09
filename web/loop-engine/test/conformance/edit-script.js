/* Conformance kind `editScript` (conformance/loops/editScript/*.json): open a definition in the designer with the vector's step kinds,
   apply its operations in order, write the draft back and compare with `expected` (WP-06). kinds/editScript.js registers it with the
   corpus runner; the comparison rules are this kind's own (below), so the handler exports `match`.

   input:    { definition, kinds?: [kind data], ops: [{ op, args }] }  ops are DESIGNER_OPS names plus 'undo', 'redo', 'applyProposal'
             (args: [[{ op, args }...]]) and 'connection' (args: [[event...]], the FB-RAT-PHN-004 grammar). A wire argument may be
             { from, to }. A refused operation leaves the draft unchanged and the script goes on.
   expected: { digestEqualsInput?: bool, inputSemanticDigest?: 'sha256:...' (pins the input's digest across surfaces), semanticDigest?: 'sha256:...', valid?: bool, errorCodes?: [code] (exact set of ERROR codes),
               refused?: [{ index, code? }] (exact list), equals?: { '/json/pointer': value } over { definition, draft, last },
               findings?: [{ code, objectId }] (each present in validateLoop(definition, kinds).findings),
               historyUndoToInput?: bool (undoing every pushed entry returns the input definition) } */
import { openDraft, toDefinition, createKinds, applyOp, applyProposal, createHistory, connectionDraft, connectionStep, validateLoop, DESIGNER_OPS } from '../../designer.js';
import { validateDefinition } from '../../validate.js';
import { semanticDigest } from '../../digest.js';

const pointer = (root, p) => p.split('/').slice(1).reduce((o, k) => (o == null ? undefined : o[k.replace(/~1/g, '/').replace(/~0/g, '~')]), root);
const strip = (d) => ({ steps: d.steps, wires: d.wires, gateways: d.gateways });

/** Runs one vector; returns { ok, problems: [string] }. */
export async function runEditScript(vector) {
  const { input, expected } = vector, problems = [];
  const kinds = createKinds(input.kinds || []);
  const h = createHistory(openDraft(input.definition, kinds));
  const refused = []; let last = null;
  (input.ops || []).forEach((step, index) => {
    try {
      if (step.op === 'undo') { h.undo(); return; }
      if (step.op === 'redo') { h.redo(); return; }
      if (step.op === 'applyProposal') { const r = applyProposal(h.current, step.args[0], step.args[1]); last = r; if (!r.ok) { refused.push({ index, code: r.refused.code }); return; } h.push(r.draft); return; }
      if (step.op === 'connection') {
        let c = connectionDraft(); for (const ev of step.args[0]) c = connectionStep(c, h.current, ev); last = { state: c.state, preview: c.preview ? { needsCondition: c.preview.needsCondition, diff: c.preview.diff } : null };
        if (c.state === 'COMMITTED') h.push(c.draft); return;
      }
      if (!DESIGNER_OPS[step.op]) throw Object.assign(new Error(`unknown op ${step.op}`), { code: 'unknownOp' });
      const next = applyOp(h.current, { op: step.op, args: step.args || [] }); h.push(next); last = null;
    } catch (e) { refused.push({ index, code: e.code || 'error', message: e.message }); }
  });
  const out = toDefinition(h.current);
  if (expected.digestEqualsInput != null) {
    const a = (await semanticDigest(input.definition)).digest, b = (await semanticDigest(out)).digest;
    if ((a === b) !== expected.digestEqualsInput) problems.push(`digestEqualsInput: expected ${expected.digestEqualsInput}, input ${a}, output ${b}`);
  }
  if (expected.inputSemanticDigest) { const a = (await semanticDigest(input.definition)).digest; if (a !== expected.inputSemanticDigest) problems.push(`inputSemanticDigest: expected ${expected.inputSemanticDigest}, got ${a}`); }
  if (expected.semanticDigest) { const b = (await semanticDigest(out)).digest; if (b !== expected.semanticDigest) problems.push(`semanticDigest: expected ${expected.semanticDigest}, got ${b}`); }
  const rep = validateDefinition(out);
  if (expected.valid != null && rep.valid !== expected.valid) problems.push(`valid: expected ${expected.valid}, got ${rep.valid} (${rep.findings.filter((f) => f.severity === 'ERROR').map((f) => f.code + ' ' + f.message).join('; ')})`);
  if (expected.errorCodes) { const got = [...new Set(rep.findings.filter((f) => f.severity === 'ERROR').map((f) => f.code))].sort(), want = [...new Set(expected.errorCodes)].sort(); if (JSON.stringify(got) !== JSON.stringify(want)) problems.push(`errorCodes: expected ${want}, got ${got}`); }
  if (expected.refused) {
    const got = refused.map((r) => ({ index: r.index, code: r.code }));
    const okList = got.length === expected.refused.length && expected.refused.every((r, i) => got[i].index === r.index && (r.code == null || got[i].code === r.code));
    if (!okList) problems.push(`refused: expected ${JSON.stringify(expected.refused)}, got ${JSON.stringify(refused)}`);
  }
  const root = { definition: out, draft: strip(h.current), last };
  for (const [p, v] of Object.entries(expected.equals || {})) { const got = pointer(root, p); if (JSON.stringify(got) !== JSON.stringify(v)) problems.push(`${p}: expected ${JSON.stringify(v)}, got ${JSON.stringify(got)}`); }
  if (expected.findings) { const fs = validateLoop(out, kinds).findings; for (const f of expected.findings) if (!fs.some((x) => x.code === f.code && (f.objectId === undefined || x.objectId === f.objectId))) problems.push(`finding ${JSON.stringify(f)} missing (got ${JSON.stringify(fs.map((x) => [x.code, x.objectId]))})`); }
  if (expected.historyUndoToInput) { while (h.canUndo()) h.undo(); if (JSON.stringify(toDefinition(h.current)) !== JSON.stringify(input.definition)) problems.push('undoing every entry did not return the input definition'); }
  return { ok: problems.length === 0, problems };
}
