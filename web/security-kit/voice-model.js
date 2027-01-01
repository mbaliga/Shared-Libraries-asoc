// The speaker model, run in plain JavaScript: three LSTM layers of 256 and one linear layer (Resemblyzer's
// GE2E encoder, Apache-2.0). Its weights are a separate download; tools/export-voice-model.py makes the file.
import { MEL_BANDS } from './audio.js';

const HIDDEN = 256;
const LAYERS = 3;
const PARTIAL = 160; // frames in one piece (1.6 s)

/** Reads the file: float32 little-endian, in PyTorch's order, layer by layer, then the linear layer. */
export function readWeights(buffer) {
  const all = new Float32Array(buffer);
  let at = 0;
  const take = (n) => all.subarray(at, (at += n));
  const layers = Array.from({ length: LAYERS }, (_, l) => {
    const inputs = l === 0 ? MEL_BANDS : HIDDEN;
    return { inputs, wx: take(4 * HIDDEN * inputs), wh: take(4 * HIDDEN * HIDDEN), bx: take(4 * HIDDEN), bh: take(4 * HIDDEN) };
  });
  const linear = { w: take(HIDDEN * HIDDEN), b: take(HIDDEN) };
  if (at !== all.length) throw new Error('Not the expected voice model file.');
  return { layers, linear };
}

const sigmoid = (x) => 1 / (1 + Math.exp(-x));

function lstm({ inputs, wx, wh, bx, bh }, sequence) {
  let h = new Float32Array(HIDDEN);
  const c = new Float32Array(HIDDEN);
  const z = new Float32Array(4 * HIDDEN);
  const out = [];
  for (const x of sequence) {
    for (let r = 0; r < 4 * HIDDEN; r++) {
      let sum = bx[r] + bh[r];
      for (let i = 0, o = r * inputs; i < inputs; i++) sum += wx[o + i] * x[i];
      for (let i = 0, o = r * HIDDEN; i < HIDDEN; i++) sum += wh[o + i] * h[i];
      z[r] = sum;
    }
    const next = new Float32Array(HIDDEN);
    for (let i = 0; i < HIDDEN; i++) { // gates in PyTorch's order: input, forget, cell, output
      c[i] = sigmoid(z[HIDDEN + i]) * c[i] + sigmoid(z[i]) * Math.tanh(z[2 * HIDDEN + i]);
      next[i] = sigmoid(z[3 * HIDDEN + i]) * Math.tanh(c[i]);
    }
    h = next;
    out.push(h);
  }
  return out;
}

const unit = (v) => {
  const length = Math.hypot(...v) || 1;
  return v.map((x) => x / length);
};

/** One 160-frame piece to a 256-number voice print. */
export function embedPiece({ layers, linear }, mels) {
  let sequence = mels;
  for (const layer of layers) sequence = lstm(layer, sequence);
  const last = sequence[sequence.length - 1];
  const out = Array.from({ length: HIDDEN }, (_, r) => {
    let sum = linear.b[r];
    for (let i = 0, o = r * HIDDEN; i < HIDDEN; i++) sum += linear.w[o + i] * last[i];
    return Math.max(0, sum);
  });
  return unit(out);
}

/** Start frames of the pieces: about 1.3 a second, the last kept if three quarters of it is sound. */
export function pieceStarts(samples, rate = 1.3, minCoverage = 0.75) {
  const frames = Math.ceil((samples + 1) / 160);
  const step = Math.round(16000 / rate / 160);
  const starts = [];
  for (let i = 0; i < Math.max(1, frames - PARTIAL + step + 1); i += step) starts.push(i);
  if (starts.length > 1 && (samples - starts.at(-1) * 160) / (PARTIAL * 160) < minCoverage) starts.pop();
  return starts;
}

export { PARTIAL };
