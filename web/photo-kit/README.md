# photo-kit client

A dependency-free ES module for [`photo-job/1`](../../photo-kit/SPEC.md). It calls only the server you point it at.

```js
import { photoKit } from './photo-kit/photo-kit.js';

const kit = photoKit({ baseUrl: 'http://my-server:8787', token });
const job = await kit.run('photosphere', [...files].map((f) => ({ name: f.name, blob: f })), { onProgress: console.log });
const picture = await kit.output(job, 'photosphere.jpg');
```

`kit.mat('a4')` is the marker mat as a PDF to print. `object-model` also works without it; send
`{ knownHeightMm }` so the model comes out true to size.

A page on another origin needs the server started with `--allow-origin`. `npm test` runs it against the real server
(set `PYTHON` to an interpreter that has `photo-kit/requirements.txt`).
