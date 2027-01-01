import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createAppCheck, defineGate } from '../index.js';

const sites = [{ id: 'office', outside: 'flag', fence: { type: 'circle', lat: 1, lng: 1, radiusM: 50 } }];
const gate = defineGate({ require: ['location', 'device'], sites, fallback: 'approval' });
const at = (lat) => async () => ({ fix: { lat, lng: 1, accuracyM: 5, atMs: Date.now() } });

test('one call says yes, flagged, or why not', async () => {
  const app = (location, status) => createAppCheck({ moments: { 'clock-in': gate }, runners: { location, device: async () => ({ status }) } });
  const yes = await app(at(1), 'pass').check('clock-in');
  assert.deepEqual([yes.ok, yes.method, yes.flagged, yes.reason], [true, 'device', false, undefined]);
  assert.equal((await app(at(2), 'pass').check('clock-in')).flagged, true);
  const no = await app(at(1), 'declined').check('clock-in');
  assert.deepEqual([no.ok, no.needsApproval, no.reason], [false, true, 'The phone unlock was cancelled.']);
  await assert.rejects(app(at(1), 'pass').check('clockin'));
});
