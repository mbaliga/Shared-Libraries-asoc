// attachPinchLadder against a stand-in element (Node's EventTarget): pointer bookkeeping,
// preventDefault only on two-pointer frames, reset below two pointers, ctrl+wheel. Real browser
// touch arbitration (touch-action, pointercancel on native pan) is a device check, not covered here.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { attachPinchLadder, createLadder, ZoomCursor, PINCH_STEP_THRESHOLD } from '../index.js';

function fakeEl() {
  const el = new EventTarget();
  el.style = { touchAction: 'auto' };
  el.clientHeight = 600;
  el.getBoundingClientRect = () => ({ left: 10, top: 20 });
  return el;
}
function fire(el, type, props) {
  const e = new Event(type, { cancelable: true });
  Object.assign(e, props);
  el.dispatchEvent(e);
  return e;
}
const down = (el, id, x, y) => fire(el, 'pointerdown', { pointerId: id, clientX: x, clientY: y });
const move = (el, id, x, y) => fire(el, 'pointermove', { pointerId: id, clientX: x, clientY: y });
const up = (el, id) => fire(el, 'pointerup', { pointerId: id });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

test('one finger is never prevented and never steps', () => {
  const el = fakeEl(); const steps = [];
  attachPinchLadder(el, { onStep: (d) => steps.push(d) });
  assert.equal(down(el, 1, 100, 100).defaultPrevented, false);
  for (let x = 100; x < 400; x += 20) assert.equal(move(el, 1, x, 100).defaultPrevented, false);
  up(el, 1);
  assert.deepEqual(steps, []);
});

test('fingers together steps OUT (positive), only two-pointer frames are prevented, centroid is local', () => {
  const el = fakeEl(); const steps = []; const infos = []; let ended = 0;
  attachPinchLadder(el, { onStep: (d, info) => { steps.push(d); infos.push(info); }, onEnd: () => { ended++; } });
  assert.equal(down(el, 1, 100, 200).defaultPrevented, false);
  assert.equal(down(el, 2, 300, 200).defaultPrevented, false); // baseline frame: nothing to compare yet
  // Spread 100 -> 50 is ln(0.5) = -0.69: three steps out.
  const e = move(el, 2, 200, 200); // centroid (150,200), spread 50
  assert.equal(e.defaultPrevented, true);
  assert.deepEqual(steps, [3]);
  assert.deepEqual(infos[0].centroid, { x: 140, y: 180 });
  assert.equal(infos[0].source, 'touch');
  up(el, 2);
  assert.equal(ended, 1);
  // Back to one finger: its moves pass through again.
  assert.equal(move(el, 1, 50, 50).defaultPrevented, false);
});

test('fingers apart steps IN (negative)', () => {
  const el = fakeEl(); const steps = [];
  attachPinchLadder(el, { onStep: (d) => steps.push(d) });
  down(el, 1, 100, 100); down(el, 2, 140, 100); // spread 20
  move(el, 2, 180, 100); // spread 40: ln 2 = 0.69 apart
  assert.deepEqual(steps, [-3]);
});

test('fewer than two pointers resets the baseline and the residual', () => {
  const el = fakeEl(); const steps = [];
  attachPinchLadder(el, { onStep: (d) => steps.push(d) });
  down(el, 1, 100, 100); down(el, 2, 300, 100); // spread 100
  move(el, 2, 264, 100); // spread 82: ln(100/82) = 0.198, a charge just under one step
  assert.deepEqual(steps, []);
  up(el, 2);
  down(el, 2, 500, 100); // re-landing far away must not read as a zoom (spread 200 vs 82)
  assert.deepEqual(steps, []);
  // ln(200/185) = 0.078 more: with the old 0.198 still banked that would step; fresh, it does not.
  for (const x of [490, 480, 470]) move(el, 2, x, 100);
  assert.deepEqual(steps, []);
});

test('a spread under the minimum is not trusted as a baseline', () => {
  const el = fakeEl(); const steps = [];
  attachPinchLadder(el, { onStep: (d) => steps.push(d) });
  down(el, 1, 100, 100); down(el, 2, 104, 100); // spread 2 px
  const e = move(el, 2, 200, 100);
  assert.equal(e.defaultPrevented, false);
  assert.deepEqual(steps, []);
});

test('with a cursor it reports the rungs actually moved and the new index, and settles', () => {
  const ladder = createLadder([{ key: 'detail', kind: 'DETAIL' }, { key: 'grid', kind: 'GRID' }, { key: 'list', kind: 'LIST' }]);
  const cursor = new ZoomCursor(ladder, { startIndex: 1 });
  const el = fakeEl(); const steps = []; const ends = [];
  attachPinchLadder(el, { cursor, onStep: (d, info) => steps.push([d, info.index]), onEnd: (info) => ends.push(info.index) });
  down(el, 1, 100, 100); down(el, 2, 300, 100);
  move(el, 2, 200, 100); // three thresholds out, one rung available
  move(el, 2, 150, 100); // pushing against the end: no report
  up(el, 1);
  assert.deepEqual(steps, [[1, 2]]);
  assert.deepEqual(ends, [2]);
  assert.equal(cursor.residual, 0);
});

test('ctrl+wheel is a pinch: prevented, one step per mouse notch, settles; a plain wheel passes', async () => {
  const el = fakeEl(); const steps = []; let ended = 0;
  attachPinchLadder(el, { onStep: (d, info) => steps.push([d, info.source]), onEnd: () => { ended++; }, settleMs: 5 });
  assert.equal(fire(el, 'wheel', { ctrlKey: false, deltaY: 100, deltaMode: 0 }).defaultPrevented, false);
  assert.equal(fire(el, 'wheel', { ctrlKey: true, deltaY: 100, deltaMode: 0, clientX: 10, clientY: 20 }).defaultPrevented, true);
  fire(el, 'wheel', { ctrlKey: true, deltaY: -100, deltaMode: 0 });
  assert.deepEqual(steps, [[1, 'wheel'], [-1, 'wheel']]);
  await sleep(30);
  assert.equal(ended, 1);
});

test('a trackpad pinch (small ctrl+wheel deltas) accumulates like fingers', () => {
  const el = fakeEl(); const steps = [];
  attachPinchLadder(el, { onStep: (d) => steps.push(d), settleMs: 1 });
  // Chrome reports deltaY = -100 ln(scale): ten frames of deltaY 3 is ln(scale) = -0.30 in all.
  for (let i = 0; i < 10; i++) fire(el, 'wheel', { ctrlKey: true, deltaY: 3, deltaMode: 0 });
  assert.deepEqual(steps, [1]);
  assert.ok(0.30 - PINCH_STEP_THRESHOLD > 0);
});

test('detach removes every listener and restores touch-action', () => {
  const el = fakeEl(); const steps = [];
  const detach = attachPinchLadder(el, { onStep: (d) => steps.push(d) });
  assert.equal(el.style.touchAction, 'pan-x pan-y');
  detach();
  assert.equal(el.style.touchAction, 'auto');
  down(el, 1, 100, 100); down(el, 2, 300, 100);
  assert.equal(move(el, 2, 150, 100).defaultPrevented, false);
  assert.equal(fire(el, 'wheel', { ctrlKey: true, deltaY: 100 }).defaultPrevented, false);
  assert.deepEqual(steps, []);
});
