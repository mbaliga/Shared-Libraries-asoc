import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import * as engine from '../index.js';
import { ENGINE_VERSION } from '../version.js';

const pkg = JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8'));

test('ENGINE_VERSION equals package.json version', () => {
  assert.equal(ENGINE_VERSION, pkg.version);
  assert.match(ENGINE_VERSION, /^\d+\.\d+\.\d+$/);
});

test('index.js re-exports ENGINE_VERSION from version.js', () => {
  assert.equal(engine.ENGINE_VERSION, ENGINE_VERSION);
});

test('package.json names the package and maps its entry point', () => {
  assert.equal(pkg.name, '@asoc/loop-engine');
  assert.equal(pkg.exports['.'], './index.js');
  assert.deepEqual(Object.keys(pkg.dependencies || {}), [], 'the engine stays dependency-free');
});

test('CHANGELOG.md has an entry for the current version', () => {
  const log = fs.readFileSync(new URL('../CHANGELOG.md', import.meta.url), 'utf8');
  assert.ok(log.includes(`## ${ENGINE_VERSION}`), `CHANGELOG.md lacks '## ${ENGINE_VERSION}'`);
});

test('the Kotlin :loop-engine Gradle version equals ENGINE_VERSION (CHANGELOG versioning rules)', () => {
  const gradle = fs.readFileSync(new URL('../../../loop-engine/build.gradle.kts', import.meta.url), 'utf8');
  const m = /val loopEngineVersion = "([^"]+)"/.exec(gradle);
  assert.ok(m, 'loopEngineVersion not found in loop-engine/build.gradle.kts');
  assert.equal(m[1], ENGINE_VERSION);
});

test('the conformance corpus VERSION is MAJOR.MINOR.PATCH', () => {
  assert.match(fs.readFileSync(new URL('../../../conformance/loops/VERSION', import.meta.url), 'utf8').trim(), /^\d+\.\d+\.\d+$/);
});
