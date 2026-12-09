# loop-studio — a minimal loop editor on `loop-engine`

One module (`studio.js`) and one demo (`demo.html`). It renders a LoopDefinition v2 as a graph and edits it, validates
it with the engine, and runs it against **mock executors** so you can watch the §9 states, gateway choices and budgets
live. House style follows Alloy `docs/STYLE.md`: glass panels, monospace uppercase labels, explanations behind an `i`,
accent mint, toggleable square-wave blips (off by default), bottom sheets under 900px, state never by hue alone.

```
python3 -m http.server -d web 8080      # from the repo root; ES modules do not load from file://
open http://localhost:8080/loop-studio/demo.html          # add ?autorun to run at once
```

```js
import { mountStudio } from './studio.js';
const studio = mountStudio(el, { definition, executors /* optional */, theme: 'dark', onChange, onRun });
studio.getDefinition(); studio.setDefinition(def); studio.validate(); studio.run(); studio.replay(); studio.importText(text); studio.destroy();
```

It has **no editing operations of its own**. Every edit is a typed operation of the designer core
([`../loop-engine/designer.js`](../loop-engine/DESIGNER.md)): the same operations, refusals, `needsCondition` rule and undo history as Forge's
canvas and every other app on the designer. The studio registers one designer step kind per node category (`STUDIO_KINDS`: `transform`,
`model`, `tool`, `human`, `subloop`, `verifier`, `artifact`, `wait`; typed slots `studio.<kind>`, the subloop as `EMBEDDED_SUBLOOP`).

| Area | What it does |
|---|---|
| Graph | Plain SVG: drag nodes (`moveStep`), drag from the dot on a node to another node to connect (`connect`), wheel to zoom, drag the ground to pan, Delete removes the selection (`removeStep`, which closes the wires up through the step, or `disconnect`), Ctrl/Cmd+Z undo, Shift to redo. Nodes carry a two-letter category glyph and badge with finding counts (`!` error, `~` warning); `END`/`START` are marked in text. Gateway edges are dashed and labelled with their outcome. |
| Add | Palette of the eight categories (`addStep`; the subloop with `addSubloop`). |
| Find | Search steps by id, name, category or explanation; matches are outlined (dashed, not by hue alone), Enter selects and centres the first. Hidden under 900px. |
| Minimap | Every step and the visible area; tap to centre there. Hidden under 900px. |
| Inspector | Node: name, explanation, passthrough, role, model, system prompt, mock output (`setNodeField` config), retries and timeout (`retryPolicy`, `timeoutPolicy`), side effects, subloop depth. Edge: label (`setWire`). Gateway: exhaustive, each outcome's label, priority and test (`setWire`, checked live with `checkCondition`), make default (`setGateway`), remove (`disconnect`). Loop: name and objective (`setMeta`), budgets (`setBudget`), verification flags (`setVerification`). A refused edit is shown with its code; nothing changes. |
| Gateways | The designer's rule: the first way out is a plain wire; a second way out needs a test, so the studio asks for one (the existing way out stays the default). A gateway left with one way out dissolves. |
| Validate | `validateLoop` (the engine's rules plus the designer's); findings list (click to select the object), badges on nodes. |
| Run | Objective + params JSON, then the engine with mock executors keyed by category (`node.config.mock`: `a|b|c` cycles by round, `{round}` substituted, JSON parsed; human-decision nodes prompt you). Live state, trace, budget meters, Stop, and **Replay last run** (`replayRun`). |
| Import / Export | Through the library's loop-file pipeline (`importLoops` / `exportLoops`): size cap, content-safety scan (all or nothing), rule validation. A bundle (`asoc.loops`) yields its loops: the first opens, the others are offered; rejections are findings with their stage (`REJECTED_UNSAFE`, `REJECTED_POLICY`). Nothing is installed: the studio edits a copy. Export writes one bare definition. Positions live in `presentation`, which never changes the semantic digest. |

```js
import { createStudioModel } from './studio.js';      // the same editor without a DOM
const m = createStudioModel({ definition });
m.apply('addStep', 'model');                          // { ok, changed, added } | { ok: false, refused } | { ok: false, needsCondition, pending }
m.apply('connect', 'start', 'model', { cond: 'approved' }); m.undo(); m.importText(text); m.exportText(); m.validate();
```

Tests: `node --test web/loop-studio/*.test.js` (CI runs them in the `web loop-engine` workflow). They check that `studio.js` defines no
editing operations and never writes the graph directly, that a bundle import yields loops and invalid or unsafe text is rejected with
findings, that every valid v2 fixture writes back with the same semantic digest, and that `demo.html`'s loop is built only from designer
operations and runs to a verified success.

Not done (FB-RAT-WEB-001 and the designer's gaps):
- The designer has no operation to change the start step, mark another end step, change a node's category or `onFailureTerminalState`,
  or retarget a gateway outcome, so the studio shows these read-only (retarget by removing the wire and connecting again). Node ids
  and the loop id are never rewritten.
- `.floop.json` packages and BPMN go through `library.importAny` / `exportPackage` once WP-12 lands; the studio uses `importLoops` /
  `exportLoops` until then.
- Budgets edit `cost.amount`; minor-unit money (owner decision D2) waits for `setBudget` to accept `amountMinor`.
- No compatibility check at import (the studio runs every category on mocks); no AI-proposal review panel (the model has `proposal()`),
  no tap connection grammar on the phone layout, no comments, no version history view, no multi-select.

Per LOOP_WEB_STUDIO_SPEC §7 the browser neither holds credentials nor originates real execution: the studio's Run
button never calls a model. A host may pass its own `executors`, which is the host's decision.

I chose plain SVG over `web/orrery-kit` `Graph`: that module is a force-directed canvas graph; a loop is a small, hand-placed,
directed graph with labelled gateway edges, so a force layout would fight the author.
