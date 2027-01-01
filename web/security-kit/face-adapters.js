// Joins face.js to the two libraries it can use. Neither is bundled: the app passes them in, with the model
// files listed in models.json. Both run on the device; nothing is sent anywhere.
//
//   import { FaceLandmarker, FilesetResolver } from '@mediapipe/tasks-vision';   // Apache-2.0
//   import * as faceapi from '@vladmandic/face-api';                             // MIT
import { CHIP_SIZE, MEDIAPIPE_POINTS, similarity, targets } from './align.js';

const pick = (shapes, name) => shapes?.find((c) => c.categoryName === name)?.score ?? 0;

/** One MediaPipe result as the observation liveness.js reads. Exported for tests. */
export function observe(result, width, height) {
  const faces = result.faceLandmarks?.length ?? 0;
  if (faces !== 1) return { faces, yaw: 0, blink: 0, jawOpen: 0, smile: 0, points: null };
  const marks = result.faceLandmarks[0];
  const shapes = result.faceBlendshapes?.[0]?.categories;
  const at = (i) => [marks[i].x * width, marks[i].y * height];
  const points = MEDIAPIPE_POINTS.map(at);
  const eyeMid = [(points[0][0] + points[2][0]) / 2, (points[0][1] + points[2][1]) / 2];
  const eyeWidth = Math.hypot(points[0][0] - points[2][0], points[0][1] - points[2][1]) || 1;
  // How far the nose sits from the middle of the eyes, measured along the line of the eyes, so tilting is not turning.
  const along = [(points[0][0] - points[2][0]) / eyeWidth, (points[0][1] - points[2][1]) / eyeWidth];
  const yaw = ((points[4][0] - eyeMid[0]) * along[0] + (points[4][1] - eyeMid[1]) * along[1]) / eyeWidth;
  return {
    faces,
    yaw,
    blink: Math.min(pick(shapes, 'eyeBlinkLeft'), pick(shapes, 'eyeBlinkRight')),
    jawOpen: pick(shapes, 'jawOpen'),
    smile: (pick(shapes, 'mouthSmileLeft') + pick(shapes, 'mouthSmileRight')) / 2,
    points,
  };
}

export async function mediapipeDetector({ vision, wasmPath, modelPath }) {
  const files = await vision.FilesetResolver.forVisionTasks(wasmPath);
  const landmarker = await vision.FaceLandmarker.createFromOptions(files, {
    baseOptions: { modelAssetPath: modelPath },
    runningMode: 'VIDEO',
    numFaces: 2, // two, so that a second face is noticed
    outputFaceBlendshapes: true,
  });
  let last = 0;
  return (frame, atMs) => {
    last = Math.max(last + 1, Math.round(atMs));
    return observe(landmarker.detectForVideo(frame, last), frame.videoWidth || frame.width, frame.videoHeight || frame.height);
  };
}

export async function faceapiEmbedder({ faceapi, modelPath }) {
  await faceapi.tf.ready();
  await faceapi.nets.faceRecognitionNet.loadFromUri(modelPath);
  const chip = document.createElement('canvas');
  chip.width = chip.height = CHIP_SIZE;
  const draw = chip.getContext('2d', { willReadFrequently: true });
  // The first run sets the model up and takes seconds; do it now, not in front of the camera.
  await faceapi.nets.faceRecognitionNet.computeFaceDescriptor(chip);
  return async (frame, points) => {
    const t = similarity(points, targets());
    draw.setTransform(1, 0, 0, 1, 0, 0);
    draw.clearRect(0, 0, CHIP_SIZE, CHIP_SIZE);
    draw.setTransform(t.a, t.b, -t.b, t.a, t.e, t.f);
    draw.drawImage(frame, 0, 0);
    return Array.from(await faceapi.nets.faceRecognitionNet.computeFaceDescriptor(chip));
  };
}

/** The front camera as frames(): stops it when the caller stops looking, the time is up, or the page is hidden. */
export function cameraFrames(video, { facingMode = 'user', media = navigator.mediaDevices } = {}) {
  return async function* frames({ signal } = {}) {
    const stop = new AbortController();
    const halted = new Promise((resolve) => stop.signal.addEventListener('abort', () => resolve(null), { once: true }));
    const halt = () => stop.abort();
    signal?.addEventListener('abort', halt, { once: true });
    if (signal?.aborted) halt();
    const hidden = () => { if (document.hidden) halt(); };
    document.addEventListener('visibilitychange', hidden);
    const asked = media.getUserMedia({ video: { facingMode, width: { ideal: 640 }, height: { ideal: 480 } }, audio: false });
    let stream = null;
    const release = () => stream?.getTracks().forEach((t) => t.stop());
    try {
      stream = await Promise.race([asked, halted]);
      // The permission prompt may be answered after we gave up: switch that camera off too.
      if (!stream) { asked.then((late) => late.getTracks().forEach((t) => t.stop()), () => {}); return; }
      stop.signal.addEventListener('abort', release, { once: true });
      video.srcObject = stream;
      video.muted = true;
      video.playsInline = true;
      await Promise.race([video.play(), halted]);
      while (!stop.signal.aborted && stream.getVideoTracks()[0]?.readyState === 'live') {
        await new Promise((next) => { const t = setTimeout(next, 200); requestAnimationFrame(() => { clearTimeout(t); next(); }); });
        if (video.readyState >= 2 && !stop.signal.aborted) yield video;
      }
    } finally {
      release();
      signal?.removeEventListener('abort', halt);
      document.removeEventListener('visibilitychange', hidden);
      video.srcObject = null;
    }
  };
}
