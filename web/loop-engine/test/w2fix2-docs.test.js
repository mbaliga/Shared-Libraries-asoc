// Wave-2 fix 2: the versions and the docs say what the code does (verify:parity minor 4, verify:money minor 2).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { ENGINE_VERSION } from '../version.js';

const read = (rel) => fs.readFileSync(new URL(rel, import.meta.url), 'utf8');
const corpus = read('../../../conformance/loops/VERSION').trim();

test('engine, package.json, Gradle, Kotlin and corpus versions agree, and the CHANGELOG heading names both', () => {
  assert.equal(JSON.parse(read('../package.json')).version, ENGINE_VERSION);
  assert.equal(/val loopEngineVersion = "([^"]+)"/.exec(read('../../../loop-engine/build.gradle.kts'))[1], ENGINE_VERSION);
  assert.equal(/const val ENGINE_VERSION = "([^"]+)"/.exec(read('../../../loop-engine/src/main/kotlin/com/asystemofcells/loop/engine/EngineVersion.kt'))[1], ENGINE_VERSION);
  const top = /^## (\S+)(?: \(corpus (\S+)\))?$/m.exec(read('../CHANGELOG.md'));
  assert.equal(top[1], ENGINE_VERSION, 'the newest CHANGELOG entry is the current version');
  assert.equal(top[2], corpus, 'the newest CHANGELOG entry names the corpus VERSION');
});

test('docs/loop-engine/DECISIONS.md states the current engine and corpus versions', () => {
  const line = read('../../../docs/loop-engine/DECISIONS.md').split('\n').find((l) => l.startsWith('Status as of'));
  assert.ok(line, 'no "Status as of" line');
  assert.ok(line.includes(`engine ${ENGINE_VERSION}, corpus ${corpus}`), line);
});

test('replay.js does not claim a subloop what-if it cannot know; it refuses a different child budget carve', () => {
  // wave-2 fix 4: the subloop what-if is no longer conservative but exact or refused (SUBLOOP_CARVE); the docs say so
  const src = read('../replay.js');
  const doc = src.slice(src.indexOf('What-if replay'), src.indexOf('export async function replayWhatIf'));
  assert.ok(!/so the answer equals what the live run would have charged/.test(doc));
  assert.match(doc.replace(/\s*\*\s*/g, ' '), /a subloop child that would have run on a different budget carve/);
  assert.match(read('../README.md').replace(/\s+/g, ' '), /over a subloop step the answer is exact only when the child's carve is unchanged/);
});
