/* registry.js: the marketplace / registry seam, per owner decision D9: a host-injected interface only, off by default, and no network
   code in the engine. The engine never fetches: a host that wants a registry passes a `transport` object whose methods it implements
   (with its own fetch, its own base URL, its own consent screens). Without one, every call answers { enabled: false } and does nothing.
   The signed-index client itself (index signature, revocation, listing/release readers) is WP-22; this file is only the seam the library
   calls, so that WP-22 can fill it without changing the library.

   transport (all optional except getPackage; every method may be async):
     search({ query, category }) -> [{ loopId, semanticVersion, name?, packageContentDigest? }]
     getPackage({ loopId, semanticVersion, packageContentDigest? }) -> { text, revoked?, sourceDescription? }
       `text` is a loop file (bare LoopDefinition v2 or an asoc.loops bundle); the library imports it through its normal pipeline, so
       a registry package gets the same scan, validation, compatibility and identity checks as a file. */

export const REGISTRY_DISABLED = Object.freeze({ enabled: false, reason: 'no registry is configured: the host has not injected one (off by default, owner decision D9)' });

/** A registry client over a host transport, or the disabled client when `transport` is null/undefined. */
export function createRegistryClient(transport = null) {
  if (transport == null) return { enabled: false, search: async () => REGISTRY_DISABLED, getPackage: async () => REGISTRY_DISABLED };
  if (typeof transport !== 'object' || typeof transport.getPackage !== 'function') throw new TypeError('a registry transport is an object with at least getPackage({ loopId, semanticVersion })');
  return {
    enabled: true,
    async search(q = {}) {
      if (typeof transport.search !== 'function') return { enabled: true, results: [], reason: 'this registry does not search' };
      const r = await transport.search({ query: String(q.query || ''), category: q.category ?? null });
      return { enabled: true, results: Array.isArray(r) ? r.filter((x) => x && typeof x.loopId === 'string') : [] };
    },
    async getPackage(id) {
      if (!id || typeof id.loopId !== 'string' || typeof id.semanticVersion !== 'string') throw new TypeError('getPackage needs { loopId, semanticVersion }');
      const r = await transport.getPackage({ loopId: id.loopId, semanticVersion: id.semanticVersion, packageContentDigest: id.packageContentDigest ?? null });
      if (!r || typeof r.text !== 'string') return { enabled: true, ok: false, reason: 'the registry returned no package text' };
      if (r.revoked) return { enabled: true, ok: false, revoked: true, reason: `${id.loopId}@${id.semanticVersion} is revoked by its registry` };
      return { enabled: true, ok: true, text: r.text, sourceDescription: String(r.sourceDescription || `registry: ${id.loopId}@${id.semanticVersion}`) };
    },
  };
}
