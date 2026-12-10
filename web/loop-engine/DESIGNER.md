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

`openDraft(def, kinds)` gives `{ def, steps, wires, gateways }`. The draft's `def` is the definition being edited and the only source of
truth; `steps`, `wires` and `gateways` are views of it for a canvas (a wire carries its `edgeId`, `gatewayId`, test, outcome label,
priority and whether it is the default; a gateway lists its outcomes in priority order, its default wire and `exhaustive`). Every edit is a
typed operation that returns a new draft; `createHistory` adds undo and redo. `toDefinition` returns the definition, so opening and saving
with no edit gives the same bytes and the same semantic digest (FB-RAT-PKG-009), whatever the host's kinds are. Nodes with no slot (a
capability binding, a subloop) open as steps of kind `capability` or `subloop` unless the host has a kind for that `implementation`.

What an edit does not do: it never derives the verification policy or the escalations from the kinds (adding or removing a step adds or
removes only that step's own verifier and escalation entries), never touches budgets, never renames a gateway, relabels an outcome or
renumbers a priority it was not asked to change.

| Operation | What it changes |
|---|---|
| `addStep(d, kind, at?)`, `removeStep(d, id)` | a step; removing closes the wires up through it |
| `moveStep`, `tidy` | presentation only (never the semantic digest) |
| `setStep(d, id, { name, prompt })` | the name and prompt, written only when they changed |
| `connect(d, from, to, { cond, label, priority }?)` | a wire; see below |
| `disconnect(d, wire)`, `setWire(d, wire, { label, cond, priority, outcomeLabel })` | a wire and its gateway outcome |
| `setGateway(d, gatewayId or from, { conditions, defaultWire, order, priorities, exhaustive })` | a gateway as a decision group; free-form tests are checked with `checkCondition` |
| `setMeta(d, { name, objective })` | name and objective (so undo covers them) |
| `setBudget(d, dim, value)` | one budget dimension (steps, wallClockSeconds, tokens, cost, toolCalls and the optional ones); `cost` takes Money `{ amountMinor, currency }` (owner decision D2) or the legacy `{ amount, currency }`, and the written cost keeps one amount field |
| `setStart(d, id)`, `setEnd(d, id, isEnd = true)` | the start step; mark or unmark an end step (the last end step stays) |
| `setCategory(d, id, category)`, `setOnFailure(d, id, state)` | a node's category; its `onFailureTerminalState` (its escalation entry follows) |
| `retarget(d, wire, to)` | point a wire at another step; a gateway outcome or default on it follows, keeping its test and label |
| `renameStep(d, id, newId)` | a step's id; every edge, outcome, default, `joinNodeId`, start/end, verifier reference and escalation follows |
| `setVerification(d, { requireVerificationForSuccess, unverifiedSuccessAllowed })` | the verification flags; nothing else changes them |
| `setNodeField(d, id, field, value)` | explanation, config, timeoutPolicy, retryPolicy, idempotencyMode, idempotencyKeyStrategy, sideEffectClass, requestedCapabilities, authorityClass (or `authorityRung`), maxRecursionDepth |
| `addParam`, `removeParam`, `setParam` | the inline input schema's parameters |
| `addSubloop(d, ref, maxRecursionDepth)` | a BOUNDED_SUBLOOP step (embedded path or `{ loopId, semanticVersion, packageDigest }`) |
| `applyProposal(d, [{ op, args }])` | an AI or Distiller proposal: `{ ok, draft, diff, historyEntry }`, pushed as one undo entry (FB-RAT-PHN-006) |

Wires and gateways: the first way out of a step is a plain wire. A second way out makes a gateway: with a test, the new wire is a tested
outcome and the old one the default; without one, when the step's kind offers tests, the old wire takes the kind's first test and the new
one is the default. A wire that would be a second untested way out is not made: `connect` returns the draft unchanged with
`needsCondition: true`, `pending` and a `message`, so the UI asks for a test. A gateway left with one way out dissolves into a plain wire.

Refusals: an operation that would introduce an error the designer is responsible for (a gateway gap, a schema error, a duplicate id, a
required verifier with nothing to produce it, a parameter still used by a prompt) throws a `DesignerRefusal` with a `code` and leaves the
draft as it was. A draft may still be unfinished while it is drawn (no end reachable yet, a cycle with no way out yet, a prompt naming a
parameter not declared yet); `validateLoop` reports that instead of refusing it.

`semanticDiff(before, after)` lists nodes, edges, gateways, schemas, budgets, verification and other fields that changed, validation
before and after, and, apart from the rest, every authority change (higher rung, new capabilities, stronger side-effect class, a new node
that asks for any). Presentation-only changes are not changes.

The tap connection grammar of FB-RAT-PHN-004 is `connectionDraft()` and `connectionStep(c, draft, event)`: IDLE, SOURCE_SELECTED,
AWAITING_DESTINATION, DESTINATION_CHOSEN, LABELED, CONDITIONED, PREVIEWING, COMMITTED (the state names of LOOP_PHONE_AUTHORING_SPEC §7).
Only `commit` changes the loop draft; `cancel` from any intermediate state is a pure discard.

`validateLoop(def, kinds)` returns `{ ok, findings, errors, warnings }`. `findings` are `{ code, severity, message, objectId, objectType }`;
the engine's findings keep their registry codes, the host-kind rules use `DESIGNER-*` codes (`registry: false`; how they map into the
registry is owner decision D4). `errors` and `warnings` are the old string lists. A step budget below steps × 4 + 6 is a warning
(`DESIGNER-BUDGET-STEPS`); the designer does not raise it.

The edit-script vectors in `conformance/loops/editScript/` pin all of this; `test/conformance/edit-script.js` runs them through the corpus runner (`test/conformance/kinds/editScript.js`).

## Not done

- `web/loop-studio` runs on this core since WP-18 (its own editing functions are gone), including the structure operations above (w2fix-b).
- Forge's canvas (WP-19) still has to handle `needsCondition`, use `setMeta`, `setBudget` and structured findings, and offer free-form tests.
- Forge's shipped loops are checked by `test/designer-ops.test.js` and `test/forge-builtins.test.js` only when `ALLOY_FORGE_LOOPS`
  points at them: they are PolyForm-NC in Alloy and are not copied into this repository (owner decision D5).
- The Kotlin phone editor (`domain/loop/authoring`) is not changed; the shared fixtures (`test/`) are what keeps the two in agreement, and
  Kotlin does not run them yet.
- The `.floop` container and the ten-axis evaluation of the compatibility contract are not reimplemented here.
