// Location fencing with several sites. The geometry and the flags match :presence-core (Kotlin);
// test/vectors/fence.json is run by both. This module only judges a fix; location.js gets one.

const EARTH_M = 6371008.8;
const rad = (d) => (d * Math.PI) / 180;

export const DEFAULTS = Object.freeze({
  maxAccuracyM: 150, // a fix vaguer than this cannot show where anyone is
  maxAccuracyBufferM: 100, // the most a fix's accuracy may widen a fence
  maxAgeMs: 2 * 60_000,
  clockSkewMs: 5 * 60_000,
  maxSpeedKmh: 120,
  minTravelIntervalMs: 60_000,
});

export function distanceM(a, b) {
  const h = Math.sin(rad(b.lat - a.lat) / 2) ** 2
    + Math.cos(rad(a.lat)) * Math.cos(rad(b.lat)) * Math.sin(rad(b.lng - a.lng) / 2) ** 2;
  return 2 * EARTH_M * Math.asin(Math.sqrt(Math.min(1, Math.max(0, h))));
}

/** Metres from the fix to the fence: 0 when inside. A polygon is flattened locally, so it suits a site, not a region. */
export function metresOutside(fence, fix) {
  if (fence.type === 'circle') return Math.max(0, distanceM(fence, fix) - fence.radiusM);
  const xy = fence.corners.map((c) => [rad(c.lng - fix.lng) * EARTH_M * Math.cos(rad(fix.lat)), rad(c.lat - fix.lat) * EARTH_M]);
  let inside = false;
  let nearest = Infinity;
  for (let i = 0; i < xy.length; i++) {
    const [ax, ay] = xy[i];
    const [bx, by] = xy[(i + 1) % xy.length];
    if ((ay > 0) !== (by > 0) && ax + ((0 - ay) / (by - ay)) * (bx - ax) > 0) inside = !inside;
    const dx = bx - ax;
    const dy = by - ay;
    const length = dx * dx + dy * dy;
    const t = length === 0 ? 0 : Math.min(1, Math.max(0, -(ax * dx + ay * dy) / length));
    nearest = Math.min(nearest, Math.hypot(ax + t * dx, ay + t * dy));
  }
  return inside ? 0 : nearest;
}

/** Inside the fence, or within the fix's accuracy (capped) of it. */
export function isInside(fence, fix, options = {}) {
  const o = { ...DEFAULTS, ...options };
  const buffer = Math.min(o.maxAccuracyBufferM, Math.max(0, fix.accuracyM || 0));
  return metresOutside(fence, fix) <= buffer;
}

const finite = (n) => typeof n === 'number' && Number.isFinite(n);
const okPoint = (p) => p && finite(p.lat) && finite(p.lng) && Math.abs(p.lat) <= 90 && Math.abs(p.lng) <= 180;

export const LOCATION_FLAGS = ['DENIED', 'TIMEOUT', 'UNSUPPORTED', 'UNAVAILABLE', 'MOCK_LOCATION', 'INACCURATE', 'STALE', 'OUTSIDE_FENCE', 'CLOCK_SKEW', 'IMPOSSIBLE_TRAVEL'];

/** A typo here would quietly let people in, so it is an error. */
export function checkProblems(onProblem = {}) {
  for (const [flag, action] of Object.entries(onProblem)) {
    if (!LOCATION_FLAGS.includes(flag) || !['allow', 'flag', 'block'].includes(action)) throw new Error(`onProblem: ${flag}: ${action} is not understood.`);
  }
}

/** Throws on a site that could never be matched, so a typo is not silently "outside" or "inside". */
export function checkSites(sites) {
  if (!Array.isArray(sites) || sites.length === 0) throw new Error('A location rule needs at least one site.');
  const ids = new Set();
  for (const s of sites) {
    if (!s.id || ids.has(s.id)) throw new Error(`Site ids must be present and different (${s.id}).`);
    ids.add(s.id);
    if (s.outside !== undefined && s.outside !== 'flag' && s.outside !== 'block') throw new Error(`Site ${s.id}: outside must be "flag" or "block".`);
    const f = s.fence;
    const good = f?.type === 'circle' ? okPoint(f) && finite(f.radiusM) && f.radiusM > 0
      : f?.type === 'polygon' ? Array.isArray(f.corners) && f.corners.length >= 3 && f.corners.every(okPoint)
        : false;
    if (!good) throw new Error(`Site ${s.id}: the fence is not a circle or a polygon of at least three corners.`);
  }
  return sites;
}

/**
 * Judges one reading against the sites a person may be at.
 *
 * `reading` is what location.js returns: { fix } or { error: 'denied'|'unavailable'|'timeout'|'unsupported' }.
 * A fix is { lat, lng, accuracyM, atMs, mock? }.
 *
 * Anything that cannot show the person is inside (no fix, a vague or old fix, a mocked fix) is treated like
 * being outside. The action for that is the expected site's (`siteId`), or else the strictest of all sites.
 * `onProblem` can override it per flag, e.g. { DENIED: 'flag' }. Speed and clock flags only ever flag.
 */
export function judgeLocation(reading, sites, { siteId, previous, serverNowMs, nowMs = Date.now(), onProblem = {}, limits = {} } = {}) {
  checkSites(sites);
  checkProblems(onProblem);
  const o = { ...DEFAULTS, ...limits };
  const expected = siteId === undefined ? null : sites.find((s) => s.id === siteId);
  if (siteId !== undefined && !expected) throw new Error(`No site ${siteId}.`);
  const pool = expected ? [expected] : sites;
  const strict = pool.some((s) => (s.outside ?? 'flag') === 'block') ? 'block' : 'flag';
  const flags = [];
  let site = null;
  let away = null;

  const fix = reading?.fix;
  if (!fix || !okPoint(fix)) {
    flags.push({ denied: 'DENIED', timeout: 'TIMEOUT', unsupported: 'UNSUPPORTED' }[reading?.error] ?? 'UNAVAILABLE');
  } else {
    if (fix.mock) flags.push('MOCK_LOCATION');
    if (!finite(fix.accuracyM) || fix.accuracyM < 0 || fix.accuracyM > o.maxAccuracyM) flags.push('INACCURATE');
    // Too old, or dated ahead of the clock.
    if (!finite(fix.atMs) || nowMs - fix.atMs > o.maxAgeMs || fix.atMs - nowMs > o.clockSkewMs) flags.push('STALE');
    const ranked = pool.map((s) => ({ s, m: metresOutside(s.fence, fix) })).sort((a, b) => a.m - b.m);
    away = ranked[0].m;
    if (isInside(ranked[0].s.fence, fix, o)) site = ranked[0].s;
    else flags.push('OUTSIDE_FENCE');
    if (finite(serverNowMs) && finite(fix.atMs) && Math.abs(serverNowMs - fix.atMs) > o.clockSkewMs) flags.push('CLOCK_SKEW');
    if (previous && finite(previous.atMs) && finite(fix.atMs) && previous.atMs <= fix.atMs) {
      const metres = Math.max(0, distanceM(previous, fix) - (previous.accuracyM || 0) - (fix.accuracyM || 0));
      const kmh = (metres * 3600) / Math.max(fix.atMs - previous.atMs, o.minTravelIntervalMs);
      if (kmh > o.maxSpeedKmh) flags.push('IMPOSSIBLE_TRAVEL');
    }
  }

  const soft = new Set(['CLOCK_SKEW', 'IMPOSSIBLE_TRAVEL']);
  let action = 'allow';
  for (const flag of flags) {
    const wanted = onProblem[flag] ?? (soft.has(flag) ? 'flag' : strict);
    if (wanted === 'block') action = 'block';
    else if (wanted === 'flag' && action !== 'block') action = 'flag';
  }
  return { action, flags, siteId: site?.id ?? null, metresAway: away === null ? null : Math.round(away) };
}
