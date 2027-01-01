// Sound in, mel frames out, the way the voice model was trained (Resemblyzer 0.1.4: 16 kHz, 40 mel bands,
// 25 ms windows every 10 ms, power not log). The mel filters and the spectrum follow librosa's defaults.
// One difference: silence is found by loudness here, where Resemblyzer uses the WebRTC detector.

export const RATE = 16000;
const WINDOW = 400;
const HOP = 160;
const FFT = 400;
export const MEL_BANDS = 40;

/** Windowed-sinc resampling to 16 kHz. */
export function resample(samples, from, to = RATE) {
  if (from === to) return Float32Array.from(samples);
  const ratio = from / to;
  const cutoff = Math.min(1, to / from);
  const reach = Math.ceil(16 / cutoff);
  const out = new Float32Array(Math.floor(samples.length / ratio));
  for (let i = 0; i < out.length; i++) {
    const centre = i * ratio;
    let sum = 0;
    let weight = 0;
    for (let j = Math.ceil(centre - reach); j <= Math.floor(centre + reach); j++) {
      if (j < 0 || j >= samples.length) continue;
      const x = (j - centre) * cutoff;
      const w = (x === 0 ? 1 : Math.sin(Math.PI * x) / (Math.PI * x)) * (0.5 + 0.5 * Math.cos((Math.PI * (j - centre)) / (reach + 1)));
      sum += samples[j] * w;
      weight += w;
    }
    out[i] = weight ? sum / weight : 0;
  }
  return out;
}

const rms = (x, from = 0, to = x.length) => {
  let sum = 0;
  for (let i = from; i < to; i++) sum += x[i] * x[i];
  return Math.sqrt(sum / Math.max(1, to - from));
};

/** Drops long silences, keeping up to 90 ms on each side of speech. Also says how much speech there was. */
export function trimSilence(samples, { frameMs = 30, floor = 0.004, belowPeak = 0.06, padFrames = 3 } = {}) {
  const size = (RATE * frameMs) / 1000;
  const levels = [];
  for (let at = 0; at + size <= samples.length; at += size) levels.push(rms(samples, at, at + size));
  const peak = [...levels].sort((a, b) => a - b)[Math.floor(levels.length * 0.95)] ?? 0;
  const threshold = Math.max(floor, peak * belowPeak);
  const voiced = levels.map((l) => l > threshold);
  const keep = voiced.map((_, i) => voiced.slice(Math.max(0, i - padFrames), i + padFrames + 1).some(Boolean));
  const out = new Float32Array(keep.filter(Boolean).length * size);
  let to = 0;
  keep.forEach((k, i) => { if (k) { out.set(samples.subarray(i * size, (i + 1) * size), to); to += size; } });
  return { samples: out, speechSeconds: (voiced.filter(Boolean).length * frameMs) / 1000 };
}

/** Raises a quiet recording to -30 dBFS; never turns a loud one down. */
export function normaliseVolume(samples, targetDb = -30) {
  const level = rms(samples);
  if (!level) return samples;
  const gain = 10 ** ((targetDb - 20 * Math.log10(level)) / 20);
  return gain <= 1 ? samples : samples.map((v) => v * gain);
}

const hzToMel = (hz) => (hz < 1000 ? hz / (200 / 3) : 15 + Math.log(hz / 1000) / (Math.log(6.4) / 27));
const melToHz = (mel) => (mel < 15 ? mel * (200 / 3) : 1000 * Math.exp((Math.log(6.4) / 27) * (mel - 15)));

export function melFilters(bands = MEL_BANDS, fft = FFT, rate = RATE) {
  const bins = fft / 2 + 1;
  const top = hzToMel(rate / 2);
  const edges = Array.from({ length: bands + 2 }, (_, i) => melToHz((top * i) / (bands + 1)));
  return Array.from({ length: bands }, (_, b) => {
    const [lo, mid, hi] = [edges[b], edges[b + 1], edges[b + 2]];
    const scale = 2 / (hi - lo);
    return Float64Array.from({ length: bins }, (_, k) => {
      const hz = (k * rate) / fft;
      return Math.max(0, Math.min((hz - lo) / (mid - lo), (hi - hz) / (hi - mid))) * scale;
    });
  });
}

let tables;
const prepare = () => {
  const window = Float64Array.from({ length: WINDOW }, (_, i) => 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / WINDOW));
  const bins = FFT / 2 + 1;
  const cos = [];
  const sin = [];
  for (let k = 0; k < bins; k++) {
    cos.push(Float64Array.from({ length: FFT }, (_, n) => Math.cos((2 * Math.PI * ((k * n) % FFT)) / FFT)));
    sin.push(Float64Array.from({ length: FFT }, (_, n) => Math.sin((2 * Math.PI * ((k * n) % FFT)) / FFT)));
  }
  return { window, cos, sin, filters: melFilters() };
};

/** An array of 40-number frames. The signal is padded with zeros by half a window at both ends (librosa, centred). */
export function melSpectrogram(samples) {
  const { window, cos, sin, filters } = (tables ??= prepare());
  const half = FFT / 2;
  const frames = 1 + Math.floor(samples.length / HOP);
  const piece = new Float64Array(WINDOW);
  const power = new Float64Array(half + 1);
  const out = [];
  for (let f = 0; f < frames; f++) {
    const start = f * HOP - half;
    for (let n = 0; n < WINDOW; n++) piece[n] = (samples[start + n] ?? 0) * window[n];
    for (let k = 0; k <= half; k++) {
      let re = 0;
      let im = 0;
      const c = cos[k];
      const s = sin[k];
      for (let n = 0; n < WINDOW; n++) { re += piece[n] * c[n]; im += piece[n] * s[n]; }
      power[k] = re * re + im * im;
    }
    out.push(Float32Array.from(filters, (filter) => {
      let sum = 0;
      for (let k = 0; k <= half; k++) sum += filter[k] * power[k];
      return sum;
    }));
  }
  return out;
}
