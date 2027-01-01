// Turns a detected face into the square the dlib model was trained on: 150 px, eyes and nose in fixed places.
// The target positions are dlib's five-point template (dlib/image_transforms/interpolation.h, Boost licence).
export const CHIP_SIZE = 150;
const PADDING = 0.25;
const TEMPLATE = [
  [0.8595674595992, 0.2134981538014], [0.6460604764104, 0.2289674387677], // eye on the image's right: outer, inner
  [0.1205750620789, 0.2137274526848], [0.3340850613712, 0.2290642403242], // eye on the image's left: outer, inner
  [0.4901123135679, 0.6277975316475], // under the nose
];
/** The same five points among MediaPipe Face Landmarker's 478, in the same order. */
export const MEDIAPIPE_POINTS = [263, 362, 33, 133, 2];

export const targets = () => TEMPLATE.map(([x, y]) => [((PADDING + x) / (2 * PADDING + 1)) * CHIP_SIZE, ((PADDING + y) / (2 * PADDING + 1)) * CHIP_SIZE]);

/** Least-squares rotation, scale and shift from `from` points to `to` points: canvas setTransform(a, b, -b, a, e, f). */
export function similarity(from, to) {
  const mean = (pts) => pts.reduce((m, [x, y]) => [m[0] + x / pts.length, m[1] + y / pts.length], [0, 0]);
  const mf = mean(from);
  const mt = mean(to);
  let dot = 0;
  let cross = 0;
  let norm = 0;
  for (let i = 0; i < from.length; i++) {
    const x = from[i][0] - mf[0];
    const y = from[i][1] - mf[1];
    const u = to[i][0] - mt[0];
    const v = to[i][1] - mt[1];
    dot += x * u + y * v;
    cross += x * v - y * u;
    norm += x * x + y * y;
  }
  if (!norm) throw new Error('The face points are all in one place.');
  const a = dot / norm;
  const b = cross / norm;
  return { a, b, e: mt[0] - a * mf[0] + b * mf[1], f: mt[1] - b * mf[0] - a * mf[1] };
}

export const apply = (t, [x, y]) => [t.a * x - t.b * y + t.e, t.b * x + t.a * y + t.f];
