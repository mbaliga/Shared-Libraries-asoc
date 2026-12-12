/* Runs one vector's handler in a worker thread, so a run that never yields can be terminated from outside. */
import { parentPort, workerData } from 'node:worker_threads';

const { handlerUrl, input } = workerData;
try {
  const mod = await import(handlerUrl);
  const actual = await mod.run(input);
  parentPort.postMessage({ actual });
} catch (e) {
  parentPort.postMessage({ actual: { harnessError: `${e && e.name}: ${e && e.message}` } });
}
