// lineage.js and sha256.js: release identity computed synchronously equals digest.js; ForkLineage records against the Fonebrew schema and
// fixtures; versions and licences.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { semanticDigest, packageContentDigest, canonicalize } from '../digest.js';
import { sha256HexSync } from '../sha256.js';
import { semanticDigestSync, definitionPackageDigest, releaseIdentity, forkLineage, forkLineageIssues, installationIssues, compareVersions, bumpVersion, resolveLicenseRef, lineageFindings, integrityOfText } from '../lineage.js';
import { seqDef, refineDef } from './helpers.js';

const fixtures = (name, kind) => { const dir = new URL(`../schemas/fixtures/${name}/${kind}/`, import.meta.url); return readdirSync(dir).filter((f) => f.endsWith('.json')).map((f) => [f, JSON.parse(readFileSync(new URL(f, dir), 'utf8'))]); };

test('sha256HexSync equals SHA-256 for padding edge cases and non-ASCII text', () => {
  for (const s of ['', 'abc', 'a'.repeat(55), 'a'.repeat(56), 'a'.repeat(63), 'a'.repeat(64), 'a'.repeat(1000), 'é漢\u{1F600}'.repeat(300)]) assert.equal(sha256HexSync(s), createHash('sha256').update(s).digest('hex'), JSON.stringify(s.slice(0, 8)));
  assert.equal(sha256HexSync(new Uint8Array([0, 255, 7])), createHash('sha256').update(Buffer.from([0, 255, 7])).digest('hex'));
});

test('the synchronous semantic digest and definition package digest equal digest.js (async)', async () => {
  for (const def of [seqDef(3), refineDef(), { ...seqDef(1), presentation: { layout: { x: 1 } } }]) {
    assert.equal(semanticDigestSync(def), (await semanticDigest(def)).digest);
    const p = await packageContentDigest({ 'definition.json': canonicalize(def) });
    assert.deepEqual(definitionPackageDigest(def), { algorithm: p.algorithm, digestHex: p.digestHex, byteLength: p.byteLength });
  }
  const id = releaseIdentity(refineDef()); assert.equal(id.loopId, 'refine'); assert.equal(id.digestVersion, 'fb-semantic-digest-1');
  assert.throws(() => semanticDigestSync({ ...seqDef(1), threshold: 0.5 }), (e) => e.code === 'LOOP-PKG-003');
  assert.deepEqual(integrityOfText('abc'), { algorithm: 'SHA-256', digestHex: createHash('sha256').update('abc').digest('hex'), byteLength: 3 });
});

test('the Fonebrew ForkLineage and LoopInstallation fixtures: valid and adversarial pass the schema, invalid fail it', () => {
  for (const [name, issues] of [['loop-fork-lineage', forkLineageIssues], ['loop-installation', installationIssues]]) {
    for (const [f, doc] of [...fixtures(name, 'valid'), ...fixtures(name, 'adversarial')]) assert.deepEqual(issues(doc), [], `${name}/${f}`);
    for (const [f, doc] of fixtures(name, 'invalid')) assert.ok(issues(doc).length > 0, `${name}/${f}`);
  }
});

test('forkLineage: the parent release identity, fork time, actor, reason, the attribution carried over and the licence (FB-RAT-LIN-001/002)', () => {
  const parent = { loopId: 'p.loop', semanticVersion: '2.1.0', packageDigest: definitionPackageDigest(seqDef(1)) };
  const rec = forkLineage(parent, { now: Date.UTC(2026, 11, 9), forkId: 'fork-1', reason: 'try it', principal: 'user:me', parentLicenseRef: { spdxId: 'Apache-2.0' }, parentContributions: [{ contributorId: 'author:x', contributionDescription: 'wrote it' }] });
  assert.deepEqual(forkLineageIssues(rec), []);
  assert.deepEqual(rec.parentReleaseRef, parent); assert.equal(rec.createdAtUtc, '2026-12-09T00:00:00Z'); assert.equal(rec.forkReason, 'try it'); assert.equal(rec.initiatingActor, 'USER');
  assert.deepEqual(rec.authorshipContributions, [{ contributorId: 'author:x', contributionDescription: 'wrote it' }, { contributorId: 'user:me', contributionDescription: 'forked p.loop@2.1.0: try it' }]);
  assert.deepEqual(rec.licenseRef, { spdxId: 'Apache-2.0' }); assert.equal(rec.attributionRequired, true); assert.equal(rec.lineageEvents[0].eventType, 'FORK_CREATED');
  assert.throws(() => forkLineage(parent, { actor: 'ROBOT' }), /actor/);
  assert.deepEqual(forkLineageIssues(forkLineage(parent, {})), [], 'defaults are schema-valid too (no licence: NOASSERTION)');
});

test('LOOP-LINEAGE-001: a definition that says it was forked without the parent release identity', () => {
  const pd = definitionPackageDigest(seqDef(1));
  assert.deepEqual(lineageFindings(seqDef(1)), []);
  assert.equal(lineageFindings({ ...seqDef(1), provenance: { copiedFrom: 'x' } })[0].code, 'LOOP-LINEAGE-001');
  assert.deepEqual(lineageFindings({ ...seqDef(1), provenance: { copiedFrom: 'x', forkedFrom: { loopId: 'x', semanticVersion: '1.0.0', packageDigest: pd } } }), []);
});

test('versions: compareVersions and bumpVersion', () => {
  assert.equal(compareVersions('1.0.10', '1.0.9'), 1); assert.equal(compareVersions('1.0.0-rc.1', '1.0.0'), -1); assert.equal(compareVersions('2.0.0', '2.0.0'), 0); assert.equal(compareVersions('x', '0.0.1'), -1);
  assert.equal(bumpVersion('1.2.3'), '1.2.4'); assert.equal(bumpVersion('1.2.3', 'minor'), '1.3.0'); assert.equal(bumpVersion('1.2.3-rc.1', 'major'), '2.0.0'); assert.equal(bumpVersion('nope'), '1.0.0');
});

test('resolveLicenseRef: SPDX kept, dangling file refs mapped or reported, nothing declared is NOASSERTION', () => {
  assert.deepEqual(resolveLicenseRef({ spdxId: 'MIT OR Apache-2.0' }), { licenseRef: { spdxId: 'MIT OR Apache-2.0' }, issue: null });
  assert.match(resolveLicenseRef({ spdxId: 'not a licence!' }).issue, /not an SPDX/);
  assert.deepEqual(resolveLicenseRef({ licenseFileRef: 'LICENSE' }), { licenseRef: { licenseFileRef: 'LICENSE' }, issue: null }, 'inside the package: fine');
  assert.match(resolveLicenseRef({ licenseFileRef: '../../LICENSE' }).issue, /outside the package/);
  assert.deepEqual(resolveLicenseRef({ licenseFileRef: '../../LICENSE' }, { '../../LICENSE': { customLicenseText: 'All rights reserved.' } }).licenseRef, { customLicenseText: 'All rights reserved.' });
  assert.deepEqual(resolveLicenseRef(null).licenseRef, { spdxId: 'NOASSERTION' });
});
