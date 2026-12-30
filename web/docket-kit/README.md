# docket-kit: forms, reading and dockets, on the web

Dependency-free ES modules for apps that fill forms for people: a form filled from saved answers, answers read off a
page, tenders or competitions matched to rules, and a docket that says what it still lacks. It is the JavaScript
version of `:form-core`, `:reading-core` and `:docket-core`; `test/` holds the Kotlin tests' cases, so both answer alike.

```js
import { FilledForm, formSpec, byLabel, readNotices, addNotices, match, docketStatus, INDIA_SERVICES } from './docket-kit/index.js';
```

| File | What it holds |
|---|---|
| `values.js` | Checks an answer and puts it in one form: day-first dates, lakhs and crores as plain rupees, PAN, GSTIN with its check character, Udyam, PIN code, phone. Digits of any script. |
| `form.js` | `formSpec`, `FilledForm`. Every answer says where it came from. A signature or declaration is never filled, from any source. |
| `reading.js` | `byLabel`, `byBox`, `lines`: answers from the words a reader found, unconfirmed, each with its page and quote. Brings no reader of its own. |
| `notices.js` | `readNotices` from "Label: value" text, `addNotices` (repeats, changed closing dates), `match` with its reasons. |
| `docket.js` | Checklists in four covers, `docketStatus`, and a starting list for Government of India services tenders. A price can only stand in the financial cover, and is always the bidder's. |

Nothing here reads a clock, a disk or the network: the host passes the day and the text in. `npm test` runs the tests.
