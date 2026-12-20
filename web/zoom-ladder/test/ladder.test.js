// The same cases as the Kotlin :zoom-ladder tests (PinchTest, ZoomLadderTest, ZoomCursorTest),
// which port Fotoz's GridZoomTest/PinchDirectionTest and Fylz's DetailLevelLadderTest.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  PINCH_STEP_THRESHOLD, MIN_PINCH_SPREAD_PX, accumulatePinch, resolvePinchDirection, PinchStepper, createLadder, ZoomCursor,
} from '../index.js';

const near = (a, b, eps = 1e-6) => assert.ok(Math.abs(a - b) <= eps, `${a} != ${b}`);
const T = PINCH_STEP_THRESHOLD;

// Fotoz's ladder: index = Fotoz rung - 1 (1..6 columns), then Stamps.
const fotoz = createLadder([
  ...[1, 2, 3, 4, 5, 6].map((n) => ({ key: `columns-${n}`, kind: 'GRID', payload: n, label: n === 1 ? '1 column' : `${n} columns` })),
  { key: 'stamps', kind: 'GRID', payload: 'stamps', label: 'Stamps' },
]);
const LAST_GRID = 5; const STAMPS = 6; const NO_STAMPS = [0, LAST_GRID];

// Fylz's densities in the owner's order, then the list.
const fylz = createLadder([
  { key: 'grid-detailed', kind: 'GRID', payload: 'DETAILED' },
  { key: 'grid-comfortable', kind: 'GRID', payload: 'COMFORTABLE' },
  { key: 'grid-compact', kind: 'GRID', payload: 'COMPACT' },
  { key: 'list', kind: 'LIST', payload: null },
]);

// ---- accumulator ----

test('the constants are the ones both apps shipped', () => {
  assert.equal(T, 0.22); assert.equal(MIN_PINCH_SPREAD_PX, 8);
});

test('a small pinch under the threshold changes nothing and charges the residual', () => {
  const r = accumulatePinch(0, 1.02);
  assert.equal(r.steps, 0); assert.notEqual(r.residual, 0);
});

test('crossing the threshold registers one step and keeps only the leftover', () => {
  const r = accumulatePinch(0, 1.30);
  assert.equal(r.steps, -1); near(r.residual, -(Math.log(1.30) - T));
});

test('fingers apart zooms in (negative), together zooms out (positive)', () => {
  assert.ok(accumulatePinch(0, 1.5).steps < 0);
  assert.ok(accumulatePinch(0, 1 / 1.5).steps > 0);
});

test('one huge frame registers several steps', () => {
  assert.equal(accumulatePinch(0, 0.01).steps, 20);
});

test('residual never reaches a threshold, so a small reversal cannot jump', () => {
  const over = accumulatePinch(0, 0.0001);
  assert.ok(Math.abs(over.residual) < T);
  assert.equal(accumulatePinch(over.residual, 1.02).steps, 0);
});

test('many small frames add up to one big frame', () => {
  let residual = 0; let steps = 0;
  for (let i = 0; i < 100; i++) { const r = accumulatePinch(residual, 0.99); residual = r.residual; steps += r.steps; }
  const once = accumulatePinch(0, 0.99 ** 100);
  assert.equal(steps, once.steps); near(residual, once.residual, 1e-9);
});

test('the stepper carries and resets', () => {
  const s = new PinchStepper();
  assert.equal(s.feed(1 / 1.15), 0); assert.equal(s.feed(1 / 1.15), 1);
  s.reset(); assert.equal(s.residual, 0); assert.equal(s.feed(1 / 1.15), 0);
});

test('bad inputs are rejected', () => {
  assert.throws(() => accumulatePinch(0, 0), RangeError);
  assert.throws(() => accumulatePinch(0, Infinity), RangeError);
  assert.throws(() => accumulatePinch(0, 1.1, 0), RangeError);
  assert.throws(() => accumulatePinch(NaN, 1.1), RangeError);
});

// ---- whole-gesture direction ----

test('direction: together, apart, nothing, exact threshold, custom threshold', () => {
  assert.equal(resolvePinchDirection(Math.log(0.5)), 'together');
  assert.equal(resolvePinchDirection(Math.log(2)), 'apart');
  assert.equal(resolvePinchDirection(0), null);
  assert.equal(resolvePinchDirection(T * 0.5), null);
  assert.equal(resolvePinchDirection(-T * 0.5), null);
  assert.equal(resolvePinchDirection(T), 'apart');
  assert.equal(resolvePinchDirection(-T), 'together');
  assert.equal(resolvePinchDirection(0.05, 0.1), null);
  assert.equal(resolvePinchDirection(0.2, 0.1), 'apart');
  assert.equal(resolvePinchDirection(-0.2, 0.1), 'together');
});

// ---- ladder shape and lookup ----

test('a ladder needs rungs, unique keys and known kinds', () => {
  assert.throws(() => createLadder([]), RangeError);
  assert.throws(() => createLadder([{ key: 'a', kind: 'GRID' }, { key: 'a', kind: 'LIST' }]), RangeError);
  assert.throws(() => createLadder([{ key: 'a', kind: 'TILES' }]), TypeError);
});

test('lookup by key, payload and predicate; unknown keys fall back', () => {
  assert.equal(fylz.indexOfKey('grid-compact'), 2);
  assert.equal(fylz.indexOfKey('nope'), -1);
  assert.equal(fylz.indexOfPayload('COMFORTABLE'), 1);
  assert.equal(fylz.indexWhere((r) => r.kind === 'LIST'), 3);
  assert.equal(fylz.indexOfKeyOr('gone', 1), 1);
  assert.equal(fylz.indexOfKeyOr(null, 99), 3);
  assert.equal(fylz.rungAt(-5).key, 'grid-detailed');
  assert.equal(fylz.rungAt(999).key, 'list');
});

test('canonical order is reported', () => {
  assert.equal(fylz.kindsInCanonicalOrder, true);
  assert.equal(createLadder([{ key: 'list', kind: 'LIST' }, { key: 'grid', kind: 'GRID' }]).kindsInCanonicalOrder, false);
});

test('step clamps at both ends and honours a range', () => {
  assert.equal(fylz.step(1, 1), 2); assert.equal(fylz.step(1, 2), 3); assert.equal(fylz.step(1, 99), 3);
  assert.equal(fylz.step(1, -1), 0); assert.equal(fylz.step(1, -99), 0);
  assert.equal(fotoz.step(LAST_GRID, 1, NO_STAMPS), LAST_GRID);
  assert.equal(fotoz.step(STAMPS, 0, NO_STAMPS), LAST_GRID);
});

test('the density button wraps', () => {
  assert.equal(fotoz.wrapOut(0), 1); assert.equal(fotoz.wrapOut(LAST_GRID), STAMPS); assert.equal(fotoz.wrapOut(STAMPS), 0);
  assert.equal(fotoz.wrapOut(LAST_GRID, NO_STAMPS), 0); assert.equal(fotoz.wrapOut(STAMPS, NO_STAMPS), 0);
});

// ---- pinch along the ladder (Fotoz GridZoomTest) ----

test('ladder pinch: one step, leftover kept', () => {
  const r = fotoz.pinch(3, 0, 1.30);
  assert.equal(r.index, 2); assert.equal(r.moved, -1); near(r.residual, -(Math.log(1.30) - T));
});

test('ladder pinch: apart = fewer columns, together = more, on to stamps and back', () => {
  assert.equal(fotoz.pinch(2, 0, 1.5).index, 1);
  assert.equal(fotoz.pinch(2, 0, 1 / 1.5).index, 3);
  assert.equal(fotoz.pinch(LAST_GRID, 0, 1 / 1.5).index, STAMPS);
  const first = fotoz.pinch(STAMPS, 0, 1.30);
  assert.equal(first.index, LAST_GRID);
  assert.equal(fotoz.pinch(first.index, first.residual, 1.30).index, LAST_GRID - 1);
});

test('ladder pinch: closed ends, and motion against an end is discarded', () => {
  assert.equal(fotoz.pinch(0, 0, 0.001).index, STAMPS);
  assert.equal(fotoz.pinch(STAMPS, 0, 1000).index, 0);
  assert.equal(fotoz.pinch(0, 0, 3).index, 0);
  const over = fotoz.pinch(STAMPS, 0, 0.01);
  assert.equal(over.residual, 0);
  assert.equal(fotoz.pinch(over.index, over.residual, 1.02).index, STAMPS);
  assert.equal(fotoz.pinch(0, 0, 100).residual, 0);
  const capped = fotoz.pinch(LAST_GRID, 0, 0.1, NO_STAMPS);
  assert.equal(capped.index, LAST_GRID); assert.equal(capped.residual, 0);
});

test('ladder pinch: a finger resting on a boundary does not flicker', () => {
  let r = fotoz.pinch(2, 0, 0.78);
  assert.equal(r.index, 3);
  for (let i = 0; i < 10; i++) { r = fotoz.pinch(r.index, r.residual, 1.03); r = fotoz.pinch(r.index, r.residual, 1 / 1.03); }
  assert.equal(r.index, 3);
});

// ---- cursor ----

const music = createLadder([
  { key: 'detail', kind: 'DETAIL' }, { key: 'carousel', kind: 'BESPOKE' },
  { key: 'grid-2', kind: 'GRID', payload: 2 }, { key: 'grid-3', kind: 'GRID', payload: 3 }, { key: 'grid-5', kind: 'GRID', payload: 5 },
  { key: 'list', kind: 'LIST' },
]);

test('cursor: bespoke out to grid out to list; apart into detail and stop', () => {
  const c = new ZoomCursor(music, { startIndex: 1 });
  assert.equal(c.onScale(0.78), 1); assert.equal(c.rung.kind, 'GRID');
  assert.equal(c.onScale(0.4), 3); assert.equal(c.rung.key, 'list'); assert.equal(c.residual, 0);
  const d = new ZoomCursor(music, { startIndex: 1 });
  assert.equal(d.onScale(2), -1); assert.equal(d.rung.kind, 'DETAIL'); assert.equal(d.onScale(2), 0);
});

test('cursor: end drops the residual; step/wrap/jump clamp; a narrowed range pulls it in', () => {
  const c = new ZoomCursor(music, { startIndex: 2 });
  assert.equal(c.onScale(1 / 1.15), 0); assert.equal(c.endGesture(), 2); assert.equal(c.onScale(1 / 1.15), 0); assert.equal(c.onScale(1 / 1.15), 1);
  const s = new ZoomCursor(music, { startIndex: 4 });
  assert.equal(s.step(5), 1); assert.equal(s.step(1), 0); assert.equal(s.wrapOut(), 0); s.jumpTo(99); assert.equal(s.index, 5);
  s.range = [1, 4]; assert.equal(s.index, 4); assert.equal(s.onScale(10), -3); assert.equal(s.index, 1);
});
