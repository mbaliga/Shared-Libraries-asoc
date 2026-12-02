# The loop designer core

One model of "a loop being designed", shared by every app. Forge's canvas, the web studio and the phone editor differ in how they look and
feel; they must not differ in what a loop is, what an edit does, what makes a loop valid, how loops are stored and travel, or whether
another app's loop can run here. Those live in `designer.js`, `library.js` and `compat.js`.

## One format

A loop is a **LoopDefinition v2** (`schemas/loop-definition.v2.schema.json`), unchanged. It travels as a `.json` file that is either one bare
definition or the bundle

```json
{ "format": "asoc.loops", "formatVersion": 1, "loops": [ { "loopId": "...", "nodes": [], "edges": [], "gateways": [] } ] }
```

A bare array of definitions is also read. The `.floop` package (signed, with manifest and compatibility declaration, `LOOP_PACKAGE_SPEC.md`)
is a different, larger container for distribution; this file format is for moving loops between the apps a person owns. Presentation keys
(`presentation.x/y`) never change the semantic digest, so two apps that lay a loop out differently still hold the same loop.

Conventions in the schema's open space, shared by every app: `name` (display name), `node.config.name`, `.role`, `.systemPrompt`,
`.optional` (the loop is still meaningful without this node), `.passthrough`; defaults for the run form are JSON-Schema `default`s in the
input schema.

## What an app supplies

1. **Step kinds** (`createKinds`): what its nodes are. Each kind names the typed slot its executor is registered under (`slotId`), the node
   category, a label and tip, whether there can be one or many, whether a loop needs it, what it needs in the same loop, which tests a wire
   leaving it can carry, and the capability IDs it requests. The kinds decide what `validateLoop` and the canvas allow.
2. **A profile** (`compat.js`): the categories, slots and capability IDs the app provides, the engine it ships and whether a model is bound.
3. **Storage** (`library.js`): `get(key)` and `set(key, string)`.

## Capabilities and MCP

Loops never name MCP servers or tools. They ask for **capability IDs**: the frozen `fb.*` registry in `android-ide-core`
(`schemas/loops/registries/capability-ids.v1.json`) and, for things only one app has, that app's own namespace (Forge: `fb.forge.*`; the loop schema requires every capability ID to match `^fb\.[a-z0-9_]+(\.[a-z0-9_]+)+$`, so an app namespaces under `fb.<app>.`). An app's
profile lists what it provides. `profileFromServers` builds that list from the MCP servers (or other providers) the person has connected,
using the capability IDs **each server declares it provides**; tool names are never read as capabilities. Connect a server, rebuild the
profile, evaluate again.

`evaluateCompatibility(def, profile)` answers per node and overall, with the outcome levels of `LOOP_COMPATIBILITY_CONTRACT.md` §3:

| Outcome | When | Runs? |
|---|---|---|
| `COMPATIBLE` | everything it uses is here | yes |
| `COMPATIBLE_WITH_BINDINGS` | a required model slot has nothing bound | after you pick a model |
| `DEGRADED` | only optional nodes are missing; `withoutUnavailable` gives the loop that would run | yes, without them |
| `BLOCKED` | a capability is missing but a local action (connect a provider) would supply it | after that |
| `UNSUPPORTED` | a step, node category or engine this app does not have, or a loop that is not a loop | no |

Precedence is UNSUPPORTED, BLOCKED, DEGRADED, COMPATIBLE_WITH_BINDINGS, COMPATIBLE. Covered axes: schema, engine, node type, capability, and
the presence (not the class) of a model. Not yet covered: execution target, platform and distribution, device, resource, policy. The result
lists `axes` so a UI cannot claim more.

## Editing

`openDraft(def, kinds)` gives `{ def, steps, wires }`. Every edit (`addStep`, `removeStep`, `moveStep`, `setStep`, `connect`, `disconnect`,
`setWire`, `tidy`) returns a new draft; `createHistory` adds undo and redo. `toDefinition` writes a draft back: the wires leaving a step that
have a test become its gateway's outcomes in order, the one without a test is the default way out. A second wire from a step gets a test
automatically (the first wire takes the kind's first condition) so the loop stays valid.

## Not done

- `web/loop-studio` still has its own node-level editing functions; moving it onto this core is the next step.
- The Kotlin phone editor (`domain/loop/authoring`) is not changed; the shared fixtures (`test/`) are what keeps the two in agreement, and
  Kotlin does not run them yet.
- The `.floop` container and the ten-axis evaluation of the compatibility contract are not reimplemented here.
