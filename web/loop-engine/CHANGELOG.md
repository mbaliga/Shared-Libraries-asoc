# Changelog: @asoc/loop-engine

The engine version is `ENGINE_VERSION` in `version.js`, equal to `package.json` `version` (a test checks it) and, once
the Kotlin module exists, to the `:loop-engine` Gradle version. The conformance corpus has its own version in
`conformance/loops/VERSION`.

## Versioning rules

- **Major:** any change to an existing conformance vector's `expected` value, to the LoopDefinition v2 contract or the
  frozen registries, or a removed or renamed export.
- **Minor:** new vectors, new kinds, new exports or features, a status flip from `xfail` to `pass`.
- **Patch:** fixes that change no vector and no export.

The corpus `VERSION` follows the same rules for the corpus alone: a changed `expected` is a major bump, added vectors
are a minor bump.

## 1.1.0

- Shared conformance corpus `conformance/loops/` (corpus 1.0.0): vector format and schema, runner
  `test/conformance.test.js` with a kind-to-handler registry (`test/conformance/kinds/`), xfail/unexpected-pass rules,
  per-surface status. 150 vectors across canonicalize, semanticDigest, validate, packageScan, condition, gateway,
  params, budget, scenario and replay; 83 of them are known failures owned by later work packages.
- `version.js` exports `ENGINE_VERSION` (re-exported by `index.js`); it was a literal `1.0.0` in `index.js`.
- `package.json`: name `@asoc/loop-engine`, version, `exports` and `files`.
- CI: `.github/workflows/web-loop-engine.yml` runs `npm test` on Node 20.
- Docs: README test count and Kotlin mapping corrected; MIGRATION-loop-engine.md marked superseded.
- No runtime behaviour changed.

## 1.0.0

- The first web port (LoopDefinition v2 validation, digest, gateways, runner and run driver, ledger, replay,
  loop-config, designer, library, compatibility).
