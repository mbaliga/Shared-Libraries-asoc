// Gets one location reading. Uses the native plugin in a Capacitor app, which can say whether the
// reading was mocked; a browser cannot, so `mock` is left out there.
import { nativePlugin } from './native.js';

export async function readLocation({ timeoutMs = 10_000, highAccuracy = true } = {}) {
  const native = nativePlugin();
  if (native) {
    try {
      return await native.getFix({ timeoutMs, highAccuracy });
    } catch (e) {
      return { error: ['denied', 'timeout', 'unsupported'].includes(e?.code) ? e.code : 'unavailable' };
    }
  }
  const geo = globalThis.navigator?.geolocation;
  if (!geo) return { error: 'unsupported' };
  return new Promise((resolve) => {
    geo.getCurrentPosition(
      (p) => resolve({ fix: { lat: p.coords.latitude, lng: p.coords.longitude, accuracyM: p.coords.accuracy, atMs: p.timestamp } }),
      (e) => resolve({ error: e.code === 1 ? 'denied' : e.code === 3 ? 'timeout' : 'unavailable' }),
      { enableHighAccuracy: highAccuracy, timeout: timeoutMs, maximumAge: 30_000 },
    );
  });
}
