// The loop library and the loop file format (WP-11: the import pipeline, identity, read-only installed loops, fork lineage, the D6
// lifecycle, list filters, versions, licences, per-version run records, the D9 registry seam).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createLibrary, importLoops, exportLoops, identityStatus, profileFromKinds, BUNDLE_FORMAT, BUNDLE_VERSION, LibraryError } from '../library.js';
import { installationIssues, forkLineageIssues, semanticDigestSync, definitionPackageDigest } from '../lineage.js';
import { createKinds } from '../designer.js';
import { profileFromServers } from '../compat.js';
import { sha256HexSync } from '../sha256.js';
import { seqDef, refineDef } from './helpers.js';

const mem = () => { const m = new Map(); return { get: (k) => m.get(k) ?? null, set: (k, v) => m.set(k, v), m }; };
const clone = (o) => JSON.parse(JSON.stringify(o));
const A = seqDef(2, { over: { loopId: 'a.one', name: 'One' } }), B = refineDef({ loopId: 'a.two', name: 'Two' });
const clock = () => { let t = Date.UTC(2026, 11, 9, 12, 0, 0); return () => (t += 1000); };
// step kinds for A (start, t1, t2, end) and B (prop, crit); a profile from them knows only those slots
const KINDS = createKinds(['start', 't1', 't2', 'end', 'prop', 'crit'].map((id) => ({ id, slotId: `${id}-slot`, category: ['start', 'end'].includes(id) ? 'DETERMINISTIC_TRANSFORMATION' : 'MODEL_INFERENCE', label: id })));
const withOptional = (slot) => { const d = clone(A); d.loopId = 'a.opt'; d.nodes[2].implementation.slotId = slot; d.nodes[2].config = { ...d.nodes[2].config, optional: true }; return d; };

test('the file format: one loop is a bare definition, several are a bundle; both read back; a bare array is read too', () => {
  assert.equal(JSON.parse(exportLoops([A])).loopId, 'a.one');
  const b = JSON.parse(exportLoops([A, B])); assert.equal(b.format, BUNDLE_FORMAT); assert.equal(b.formatVersion, BUNDLE_VERSION); assert.equal(b.loops.length, 2);
  assert.equal(importLoops(exportLoops([A, B])).loops.length, 2); assert.equal(importLoops(exportLoops([A])).loops.length, 1); assert.equal(importLoops(JSON.stringify([A, B])).loops.length, 2);
});

test('import: bad loops named and left out, loopIds never rewritten (a clash is LOOP-ID-002), provenance untouched, other formats and newer versions refused', () => {
  const r = importLoops(exportLoops([A, { loopId: 'x', nodes: [] }]), { existingIds: ['a.one'] });
  assert.equal(r.loops.length, 0, 'library-08: a.one is not renamed a.one-2');
  assert.deepEqual(r.rejected.map((x) => [x.name, x.stage, x.code || null]), [['One', 'REJECTED_POLICY', 'LOOP-ID-002'], ['x', 'REJECTED_POLICY', null]]);
  const ok = importLoops(exportLoops([A])); assert.equal(ok.loops[0].loopId, 'a.one'); assert.deepEqual(ok.loops[0].provenance, A.provenance, 'library-03: the author principal is not overwritten'); assert.equal(ok.loops[0].provenance.imported, undefined);
  assert.match(importLoops('{nope').rejected[0].errors[0], /not JSON/); assert.match(importLoops('{"format":"other","loops":[]}').rejected[0].errors[0], /not a loop file/);
  assert.match(importLoops(JSON.stringify({ format: BUNDLE_FORMAT, formatVersion: 9, loops: [A] })).rejected[0].errors[0], /version 9/);
  assert.equal(importLoops('[]').loops.length, 0); assert.equal(A.provenance.imported, undefined, 'the input is not modified');
  assert.match(importLoops(JSON.stringify({ manifest: { packageInventory: [] }, files: {} })).rejected[0].errors[0], /importAny/);
});

test('import stages 1-2: the size cap and the content scan are all-or-nothing for the whole file', () => {
  const secret = clone(B); secret.objective = 'use key AKIA' + 'ABCDEFGHIJKLMNOP'; // LOOP-PKG-001
  const r = importLoops(exportLoops([A, secret]));
  assert.equal(r.loops.length, 0, 'a clean loop beside an unsafe one is not imported on its own (LOOP-PKG-005)');
  assert.equal(r.rejected.length, 1); assert.equal(r.rejected[0].stage, 'REJECTED_UNSAFE'); assert.match(r.rejected[0].errors.join(' '), /LOOP-PKG-001/); assert.match(r.rejected[0].errors.join(' '), /LOOP-PKG-005/);
  const bidi = clone(A); bidi.objective = 'tidy ‮ up'; assert.match(importLoops(exportLoops([bidi])).rejected[0].errors.join(' '), /LOOP-PKG-006/);
  const big = importLoops(exportLoops([A]), { limits: { maxDocumentBytes: 100 } }); assert.equal(big.loops.length, 0); assert.equal(big.rejected[0].stage, 'REJECTED_UNSAFE'); assert.match(big.rejected[0].errors[0], /larger than 100 bytes/);
});

test('import stage 3: a fractional number is refused (library-09, LOOP-PKG-003)', () => {
  const f = clone(A); f.inputSchema.inlineSchema = { type: 'object', properties: { threshold: { type: 'number', default: 7.5 } } };
  const r = importLoops(exportLoops([f])); assert.equal(r.loops.length, 0); assert.match(r.rejected[0].errors.join(' '), /LOOP-PKG-003/);
});

test('import stage 4 (library-04, designer-06): the host step-kind check is not an import gate; DEGRADED is installed and runs without the step; UNSUPPORTED is BLOCKED_INCOMPATIBLE', () => {
  const lib = createLibrary({ storage: mem(), kinds: KINDS, now: clock() });
  const deg = withOptional('other-app-review');
  const r = lib.importText(exportLoops([deg]));
  assert.equal(r.loops.length, 1, 'stored although this app has no step for other-app-review'); assert.equal(r.candidates[0].preview.compatibility.outcome, 'DEGRADED'); assert.equal(r.candidates[0].preview.compatibility.withoutUnavailable, true);
  const run = lib.checkRun('a.opt'); assert.equal(run.ok, true, run.errors.join('; ')); assert.ok(!run.def.nodes.some((n) => n.nodeId === 't2'), 'the unavailable optional step is left out'); assert.equal(run.compat.outcome, 'DEGRADED');
  const unsup = clone(A); unsup.loopId = 'a.unsup'; unsup.nodes[1].implementation.slotId = 'rm-rf';
  const u = lib.importText(exportLoops([unsup])); assert.equal(u.loops.length, 0); assert.equal(u.rejected[0].stage, 'BLOCKED_INCOMPATIBLE'); assert.match(u.rejected[0].errors[0], /not a step this app can run \(slot rm-rf\)/); assert.equal(lib.get('a.unsup'), null);
  // without a profile or kinds nothing is evaluated and nothing is refused for being foreign
  assert.equal(createLibrary({ storage: mem() }).importText(exportLoops([unsup])).loops.length, 1);
});

test('import stages 5-6: the preview, the stored bytes, the LoopInstallation record (schema-valid) and the receipt', () => {
  const lib = createLibrary({ storage: mem(), kinds: KINDS, now: clock(), principal: 'user:me' });
  const text = exportLoops([B]);
  const p = lib.previewImport(text); assert.equal(lib.get('a.two'), null, 'previewing stores nothing');
  const c = p.candidates[0]; assert.equal(c.preview.identity, 'new'); assert.equal(c.preview.publisher, 'user:test'); assert.deepEqual(c.preview.stages.map((s) => s.nodeId), ['start', 'prop', 'crit', 'end']);
  assert.equal(c.preview.semanticDigest, semanticDigestSync(B)); assert.deepEqual(c.preview.license.licenseRef, { spdxId: 'MIT' });
  const r = lib.install(p.candidates, { sourceName: 'two.loop.json' }); assert.equal(r.installed.length, 1);
  const e = lib.entry('a.two'); assert.equal(e.source, 'imported'); assert.equal(e.readOnly, true); assert.deepEqual(e.def, B, 'the installed definition is identical to the file (FB-RAT-IMP-006)');
  assert.deepEqual(installationIssues(e.installation), []); assert.equal(e.installation.installationState, 'INSTALLED');
  assert.equal(e.installation.source.expectedDigest.digestHex, sha256HexSync(text)); assert.deepEqual(e.installation.releaseIdentity.packageContentDigest, definitionPackageDigest(B));
  assert.equal(e.receipt.validation.rulesetVersion, 'fb-loop-validation-rules-1'); assert.equal(e.receipt.compatibility.outcome, 'COMPATIBLE'); assert.ok(e.receipt.engineVersion); assert.equal(e.receipt.installedAtUtc, e.installation.createdAtUtc);
  assert.deepEqual(e.contributions, [{ contributorId: 'user:me', contributionDescription: 'imported a.two@1.0.0 from two.loop.json' }]);
});

test('identity (library-08): same id+version+digest is already installed; same id+version with other content is LOOP-ID-002; a new version installs beside', () => {
  const lib = createLibrary({ storage: mem(), builtins: [A], now: clock() });
  const again = lib.importText(exportLoops([A])); assert.equal(again.loops.length, 0); assert.deepEqual(again.alreadyInstalled.map((x) => x.loopId), ['a.one'], 'the exported built-in is recognised, not imported as a.one-2');
  assert.equal(lib.importText(exportLoops([B])).loops.length, 1); assert.equal(lib.importText(exportLoops([B])).alreadyInstalled.length, 1);
  assert.equal(lib.list({ source: 'imported' }).length, 1, 'importing twice keeps one copy');
  const changed = clone(B); changed.objective = 'something else';
  const c = lib.importText(exportLoops([changed])); assert.equal(c.loops.length, 0); assert.equal(c.rejected[0].code, 'LOOP-ID-002');
  const v2 = { ...changed, semanticVersion: '1.1.0' };
  assert.equal(lib.importText(exportLoops([v2])).loops.length, 1); assert.equal(lib.list({ query: 'a.two' }).length, 2);
  assert.equal(lib.get('a.two').semanticVersion, '1.1.0', 'get gives the newest'); assert.equal(lib.get('a.two', '1.0.0').objective, B.objective, 'the old release is still there');
  assert.equal(identityStatus({ loopId: 'z', semanticVersion: '1.0.0', semanticDigest: 'x' }, [{ loopId: 'z', semanticVersion: '1.0.1', semanticDigest: 'y', source: 'yours' }]), 'conflict', 'an import never takes over the id of your own loop');
});

test('read-only installed loops (library-02): save refuses with LOOP-ID-002 and the digest is unchanged; fork-to-edit records lineage (library-03)', () => {
  const st = mem(), lib = createLibrary({ storage: st, builtins: [A], now: clock(), principal: 'user:me' });
  lib.importText(exportLoops([B]));
  const before = lib.entry('a.two').identity.semanticDigest, x = clone(lib.get('a.two')); x.objective = 'changed in place';
  assert.throws(() => lib.save(x), (e) => e instanceof LibraryError && e.code === 'LOOP-ID-002' && /installed release/.test(e.message));
  assert.equal(lib.entry('a.two').identity.semanticDigest, before); assert.equal(lib.get('a.two').objective, B.objective);
  assert.throws(() => lib.save(A), (e) => e.code === 'LOOP-ID-002' && /duplicate it first/.test(e.message));
  assert.equal(lib.isReadOnly('a.two'), true); assert.equal(lib.isReadOnly('a.one'), true);
  const f = lib.fork('a.two', { name: 'Mine', reason: 'add a retry' }), e = lib.entry(f.loopId);
  assert.notEqual(f.loopId, 'a.two'); assert.equal(e.source, 'yours'); assert.equal(e.state, 'UNUSED'); assert.equal(e.readOnly, false);
  assert.equal(f.provenance.initiatingPrincipal, 'user:test', 'the original author principal is kept'); assert.equal(f.provenance.copiedFrom, 'a.two');
  assert.deepEqual(f.provenance.forkedFrom, { loopId: 'a.two', semanticVersion: '1.0.0', packageDigest: definitionPackageDigest(B) });
  assert.deepEqual(forkLineageIssues(e.lineage), []); assert.deepEqual(e.lineage.parentReleaseRef, f.provenance.forkedFrom); assert.equal(e.lineage.forkReason, 'add a retry'); assert.equal(e.lineage.initiatingActor, 'USER');
  assert.deepEqual(e.lineage.authorshipContributions.map((c) => c.contributorId), ['user:me', 'user:me'], 'the import contribution is carried, the fork is appended');
  assert.match(e.lineage.authorshipContributions[1].contributionDescription, /forked a\.two@1\.0\.0: add a retry/);
  assert.deepEqual(e.lineage.licenseRef, { spdxId: 'MIT' });
  f.objective = 'edited'; assert.equal(lib.save(f).objective, 'edited');
  // a draft records its lineage when first saved; a fork of a fork keeps the attribution chain
  const d = lib.draft('a.one'); assert.equal(lib.get(d.loopId), null); lib.save(d); assert.deepEqual(forkLineageIssues(lib.entry(d.loopId).lineage), []);
  const g = lib.fork(f.loopId); assert.equal(lib.entry(g.loopId).lineage.authorshipContributions.length, 3);
  // and it all survives a reload
  const again = createLibrary({ storage: st, builtins: [A] }); assert.equal(again.isReadOnly('a.two'), true); assert.equal(again.entry(f.loopId).lineage.forkReason, 'add a retry');
});

test('the library: built-ins are read-only, yours are saved, copied, drafted, removed, and survive a reload', () => {
  const st = mem(); const lib = createLibrary({ storage: st, builtins: [A] });
  assert.equal(lib.list()[0].source, 'built-in'); assert.throws(() => lib.save(A), /duplicate it first/); assert.throws(() => lib.remove('a.one'), /cannot be removed/);
  const mine = lib.duplicate('a.one', 'Mine'); assert.equal(mine.name, 'Mine'); assert.equal(lib.get(mine.loopId).provenance.copiedFrom, 'a.one');
  const draft = lib.draft('a.one'); assert.equal(lib.get(draft.loopId), null, 'a draft is not saved'); lib.save(draft); assert.ok(lib.get(draft.loopId));
  const again = createLibrary({ storage: st, builtins: [A] }); assert.equal(again.list().filter((x) => x.source === 'yours').length, 2);
  again.remove(mine.loopId); assert.equal(createLibrary({ storage: st, builtins: [A] }).get(mine.loopId), null);
  assert.throws(() => lib.save({ ...A, loopId: 'bad', nodes: [] }), Error); assert.throws(() => lib.duplicate('nope'), /no such loop/);
  const imp = lib.importText(exportLoops([B])); assert.equal(imp.loops.length, 1); assert.equal(lib.list().find((x) => x.def.loopId === 'a.two').source, 'imported'); assert.match(lib.exportMine(), /a\.two/);
  assert.equal(st.get('loops'), null, 'built-ins are never seeded into storage (D6)');
});

test('lifecycle (D6): your loops are UNUSED -> RUNNING -> RETIRED, only UNUSED is editable, a copy of any state is a fresh UNUSED draft', () => {
  const lib = createLibrary({ storage: mem(), builtins: [A], now: clock() });
  const m = lib.duplicate('a.one', 'Live'); assert.equal(lib.entry(m.loopId).state, 'UNUSED');
  assert.throws(() => lib.retire(m.loopId), /only a Running loop can retire/);
  assert.equal(lib.trigger(m.loopId), 'RUNNING'); assert.equal(lib.isReadOnly(m.loopId), true);
  const edit = clone(lib.get(m.loopId)); edit.objective = 'x'; assert.throws(() => lib.save(edit), (e) => e.code === 'LIBRARY-NOT-EDITABLE');
  assert.throws(() => lib.trigger(m.loopId), /only an Unused loop can be triggered/);
  assert.equal(lib.retire(m.loopId), 'RETIRED'); assert.deepEqual(lib.list({ state: 'RETIRED' }).map((r) => r.def.loopId), [m.loopId]);
  const c = lib.duplicate(m.loopId); assert.equal(lib.entry(c.loopId).state, 'UNUSED');
  assert.throws(() => lib.trigger('a.one'), /no lifecycle/);
});

test('versions: saving a changed loop bumps the patch version; an unchanged save does not; a version the caller raised is kept', () => {
  const lib = createLibrary({ storage: mem(), builtins: [A], now: clock() });
  const m = lib.duplicate('a.one', 'V'); assert.equal(m.semanticVersion, '1.0.0');
  const e1 = { ...m, objective: 'changed' }; assert.equal(lib.save(e1).semanticVersion, '1.0.1'); assert.equal(e1.semanticVersion, '1.0.0', 'the argument is not modified');
  assert.equal(lib.save(lib.get(m.loopId)).semanticVersion, '1.0.1', 'no change, no bump');
  assert.equal(lib.save({ ...e1, objective: 'again' }).semanticVersion, '1.0.2', 'a stale draft still gets the next version');
  assert.equal(lib.save({ ...lib.get(m.loopId), objective: 'big', semanticVersion: '2.0.0' }).semanticVersion, '2.0.0');
  assert.equal(lib.save({ ...lib.get(m.loopId), presentation: { layout: 'moved' } }).semanticVersion, '2.0.0', 'a layout-only edit is not a new version');
});

test('list({ query, source, category, fits })', () => {
  const lib = createLibrary({ storage: mem(), builtins: [A, B], kinds: KINDS, now: clock() });
  lib.importText(exportLoops([withOptional('other-app-review')])); lib.duplicate('a.two', 'Refiner of mine');
  assert.deepEqual(lib.list({ query: 'refiner' }).map((r) => r.source), ['yours']);
  assert.deepEqual(lib.list({ source: ['built-in'] }).map((r) => r.def.loopId), ['a.one', 'a.two']);
  assert.equal(lib.list({ category: 'MODEL_INFERENCE' }).length, 4); assert.equal(lib.list({ category: 'HUMAN_DECISION' }).length, 0);
  assert.deepEqual(lib.list({ fits: 'DEGRADED' }).map((r) => r.def.loopId), ['a.opt']);
  const narrow = profileFromServers({ app: 'narrow', categories: ['DETERMINISTIC_TRANSFORMATION', 'MODEL_INFERENCE'], slots: ['start-slot', 't1-slot', 't2-slot', 'end-slot'] });
  assert.deepEqual(lib.list({ fits: narrow }).map((r) => r.def.loopId), ['a.one', 'a.opt'], 'refine loops need prop and crit');
  assert.equal(lib.list({ fits: true }).length, 4); assert.ok(lib.list({ fits: true })[0].compat);
  assert.throws(() => createLibrary({ storage: mem() }).list({ fits: true }), /needs a profile/);
});

test('licences (library-10): a dangling licenseFileRef is replaced on export through the host map; SPDX ids are kept; a fork carries the parent licence', () => {
  const dangling = { ...A, loopId: 'a.lic', licenseRef: { licenseFileRef: '../../LICENSE' } };
  assert.deepEqual(JSON.parse(exportLoops([dangling])).licenseRef, { licenseFileRef: '../../LICENSE' }, 'nothing to map it with: unchanged');
  const out = JSON.parse(exportLoops([dangling, A], { licenses: { '../../LICENSE': 'LicenseRef-PolyForm-Noncommercial-1.0.0' } }));
  assert.deepEqual(out.loops[0].licenseRef, { spdxId: 'LicenseRef-PolyForm-Noncommercial-1.0.0' }); assert.deepEqual(out.loops[1].licenseRef, { spdxId: 'MIT' });
  const lib = createLibrary({ storage: mem(), builtins: [dangling], licenses: { '../../LICENSE': 'LicenseRef-PolyForm-Noncommercial-1.0.0' }, now: clock() });
  const f = lib.fork('a.lic'); assert.deepEqual(lib.entry(f.loopId).lineage.licenseRef, { spdxId: 'LicenseRef-PolyForm-Noncommercial-1.0.0' });
  assert.match(lib.exportMine(), /LicenseRef-PolyForm-Noncommercial-1\.0\.0/);
  assert.match(lib.previewImport(exportLoops([{ ...B, licenseRef: { licenseFileRef: '/etc/LICENSE' } }])).candidates[0].preview.license.issue, /outside the package/);
});

test('the run record: what ran, the last result, capped at 100, a summary only; a full or blocked store does not break it', () => {
  const st = mem(); const lib = createLibrary({ storage: st, builtins: [A, B] });
  assert.ok(lib.list().every((x) => x.stats.runs === 0));
  lib.record({ loopId: 'a.one', goal: 'g', state: 'SUCCEEDED_VERIFIED', ok: true, rounds: 2, score: 8, tokens: 100, project: { secret: 1 }, extra: 'x' });
  const row = lib.list().find((x) => x.def.loopId === 'a.one'); assert.equal(row.stats.runs, 1); assert.equal(row.stats.ok, 1); assert.equal(row.stats.last.rounds, 2); assert.ok(!st.get('looprun').includes('secret'));
  for (let i = 0; i < 120; i++) lib.record({ loopId: 'a.two', ok: false }); assert.equal(lib.history().length, 100); lib.clearHistory(); assert.equal(lib.history().length, 0);
  const broken = createLibrary({ storage: { get: () => { throw new Error('blocked'); }, set: () => { throw new Error('full'); } }, builtins: [A] });
  assert.doesNotThrow(() => broken.record({ loopId: 'a.one', ok: true })); assert.equal(broken.history().length, 1);
});

test('run records carry runId, semanticVersion and semanticDigest, and stats are per version (library-07)', () => {
  const lib = createLibrary({ storage: mem(), builtins: [A], now: clock() });
  const m = lib.duplicate('a.one', 'Counted');
  lib.record({ loopId: m.loopId, ok: true, runId: 'run-1' });
  const h = lib.history()[0]; assert.equal(h.runId, 'run-1'); assert.equal(h.semanticVersion, '1.0.0'); assert.equal(h.semanticDigest, semanticDigestSync(m));
  lib.record({ loopId: m.loopId, ok: true }); assert.match(lib.history()[0].runId, /^run_/); assert.notEqual(lib.history()[0].runId, lib.history()[1].runId);
  assert.equal(lib.list({ query: 'counted' })[0].stats.runs, 2);
  lib.save({ ...lib.get(m.loopId), objective: 'new content' });
  assert.equal(lib.list({ query: 'counted' })[0].stats.runs, 0, 'runs of 1.0.0 are not credited to 1.0.1');
});

test('a library written before WP-11 still loads: bare definitions are migrated, imported ones become read-only installed loops', () => {
  const st = mem(); st.set('loops', JSON.stringify([{ ...B, provenance: { ...B.provenance, imported: true } }, { ...A, loopId: 'user.old' }, 'junk']));
  const lib = createLibrary({ storage: st, kinds: KINDS, now: clock() });
  const imp = lib.entry('a.two'), mine = lib.entry('user.old');
  assert.equal(imp.source, 'imported'); assert.equal(imp.readOnly, true); assert.deepEqual(installationIssues(imp.installation), []); assert.equal(imp.receipt.compatibility.outcome, 'COMPATIBLE');
  assert.equal(mine.source, 'yours'); assert.equal(mine.state, 'UNUSED');
  assert.ok(st.get('loops.v2')); assert.ok(st.get('loops'), 'the old key is left as it was');
  assert.equal(createLibrary({ storage: st }).list().length, 2, 'migrated once, read from the new key afterwards');
});

test('registry (D9): off by default; a host-injected transport is used through the same import pipeline; revoked releases are refused', async () => {
  const off = createLibrary({ storage: mem() });
  assert.equal(off.registry.enabled, false); assert.equal((await off.registry.search({ query: 'x' })).enabled, false);
  const r0 = await off.installFromRegistry({ loopId: 'a.two', semanticVersion: '1.0.0' }); assert.equal(r0.loops.length, 0); assert.match(r0.rejected[0].errors[0], /no registry is configured/);
  const calls = [];
  const transport = { search: async (q) => { calls.push(['search', q]); return [{ loopId: 'a.two', semanticVersion: '1.0.0' }]; }, getPackage: async (id) => { calls.push(['get', id]); return id.loopId === 'bad' ? { text: '{}', revoked: true } : { text: exportLoops([B]) }; } };
  const on = createLibrary({ storage: mem(), registry: transport, now: clock() });
  assert.equal(on.registry.enabled, true); assert.equal((await on.registry.search({ query: 'two' })).results.length, 1);
  const r = await on.installFromRegistry({ loopId: 'a.two', semanticVersion: '1.0.0' }); assert.equal(r.loops.length, 1);
  assert.equal(on.entry('a.two').installation.source.transferChannel, 'HTTPS_URL'); assert.equal(on.entry('a.two').readOnly, true);
  const bad = await on.installFromRegistry({ loopId: 'bad', semanticVersion: '1.0.0' }); assert.equal(bad.rejected[0].stage, 'REJECTED_UNSAFE'); assert.match(bad.rejected[0].errors[0], /revoked/);
  assert.deepEqual(calls.map((c) => c[0]), ['search', 'get', 'get']);
  assert.throws(() => createLibrary({ storage: mem(), registry: { search() {} } }), /getPackage/);
});

test('no network code in the library, lineage or registry modules (D9; the engine never makes network calls)', () => {
  for (const f of ['library.js', 'lineage.js', 'registry.js', 'sha256.js']) {
    const src = readFileSync(new URL('../' + f, import.meta.url), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '');
    assert.doesNotMatch(src, /\bfetch\s*\(|XMLHttpRequest|WebSocket|EventSource|sendBeacon|['"]node:(http|https|net|dgram)['"]/, f);
  }
});

test('profileFromKinds: the app profile the library derives from its step kinds', () => {
  const p = profileFromKinds(KINDS); assert.deepEqual(p.slots.sort(), ['crit-slot', 'end-slot', 'prop-slot', 'start-slot', 't1-slot', 't2-slot']); assert.deepEqual(p.categories.sort(), ['DETERMINISTIC_TRANSFORMATION', 'MODEL_INFERENCE']); assert.equal(p.models, true);
});

// w2fix-b (verify:io MINOR 2 and 3): what previewImport hands out is a copy, and importAny's options reach the library.
test('previewImport: the preview loops are copies of the candidates, and install() re-identifies what it stores', () => {
  const lib = createLibrary({ storage: mem(), now: clock() });
  const p = lib.previewImport(exportLoops([B]));
  assert.notEqual(p.loops[0], p.candidates[0].def, 'loops[i] is not the candidate definition');
  p.loops[0].objective = 'edited preview';
  assert.notEqual(p.candidates[0].def.objective, 'edited preview');
  p.candidates[0].def.objective = 'edited candidate';
  lib.install(p.candidates);
  const e = lib.entry('a.two');
  assert.equal(e.def.objective, 'edited candidate');
  assert.equal(e.identity.semanticDigest, semanticDigestSync(e.def), 'identity recomputed from the stored definition, not the stale candidate identity');
});

test('importAny with a library honours channel and sourceName, and digests the picked file', async () => {
  const { importAny } = await import('../library.js');
  const { integrityOfText } = await import('../lineage.js');
  const text = JSON.stringify(B, null, 4);
  const lib = createLibrary({ storage: mem(), now: clock() });
  const r = await importAny(text, 'two.loop.json', { library: lib, channel: 'SHARE_SHEET', sourceName: 'from a friend' });
  assert.equal(r.loops.length, 1);
  const inst = lib.entry('a.two').installation;
  assert.equal(inst.source.transferChannel, 'SHARE_SHEET');
  assert.equal(inst.source.sourceDescription, 'from a friend');
  assert.deepEqual(inst.source.expectedDigest, integrityOfText(text));
});
