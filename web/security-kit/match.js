// Comparing face and voice templates. A template is a short list of numbers made by a model; the picture or
// recording it came from is thrown away. Thresholds belong to one model and must be re-measured for another.

export function euclidean(a, b) {
  let sum = 0;
  for (let i = 0; i < a.length; i++) sum += (a[i] - b[i]) ** 2;
  return Math.sqrt(sum);
}

export function cosineDistance(a, b) {
  let dot = 0;
  let na = 0;
  let nb = 0;
  for (let i = 0; i < a.length; i++) { dot += a[i] * b[i]; na += a[i] * a[i]; nb += b[i] * b[i]; }
  return na && nb ? 1 - dot / Math.sqrt(na * nb) : 2;
}

export const MODELS = Object.freeze({
  // dlib's own threshold is 0.6. Stricter here: more real people are asked to try again, fewer others get in.
  face: { id: 'dlib-resnet-v1', size: 128, distance: 'euclidean', maxDistance: 0.45 },
  // Cosine distance 0.2 (similarity 0.8). Not measured on real speakers here: measure before relying on it.
  voice: { id: 'resemblyzer-ge2e-0.1.4', size: 256, distance: 'cosine', maxDistance: 0.2 },
});

const measure = { euclidean, cosine: cosineDistance };

export function checkEmbedding(model, e) {
  if (!e || e.length !== model.size || !Array.from(e).every(Number.isFinite)) throw new Error(`Not a ${model.id} template.`);
  return Array.from(e);
}

/** The mean distance from the probe to each enrolled sample. */
export function score(model, templates, probe) {
  if (!templates.length) return Infinity;
  const p = checkEmbedding(model, probe);
  return templates.reduce((sum, t) => sum + measure[model.distance](t, p), 0) / templates.length;
}

export const matches = (model, templates, probe, maxDistance = model.maxDistance) => score(model, templates, probe) <= maxDistance;

/** Every sample must be close to every other, so one enrolment cannot hold two people. */
export function consistent(model, samples, maxDistance = model.maxDistance) {
  const all = samples.map((s) => checkEmbedding(model, s));
  return all.every((a, i) => all.slice(i + 1).every((b) => measure[model.distance](a, b) <= maxDistance));
}
