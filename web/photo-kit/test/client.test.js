// Drives the real Python server, so the client and the server cannot drift apart.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { PhotoKitError, photoKit } from '../photo-kit.js';

const engine = fileURLToPath(new URL('../../../photo-kit', import.meta.url));
const port = 8900 + Math.floor(Math.random() * 500);
const token = 'test-token';
let server, data;

before(async () => {
  data = await mkdtemp(join(tmpdir(), 'photo-kit-'));
  server = spawn(process.env.PYTHON ?? 'python3', ['-m', 'photokit', 'serve', '--data', data, '--port', String(port)], {
    cwd: engine,
    env: { ...process.env, PHOTOKIT_TOKEN: token },
    stdio: 'ignore',
  });
  for (let i = 0; i < 100; i++) {
    if (await fetch(`http://127.0.0.1:${port}/v1/health`).then((r) => r.ok, () => false)) return;
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error('server did not start');
});

after(async () => {
  server.kill();
  await rm(data, { recursive: true, force: true });
});

const client = (t = token) => photoKit({ baseUrl: `http://127.0.0.1:${port}/`, token: t });

test('the mat comes as a PDF to print, or as an SVG', async () => {
  const sheet = await client().mat('a4');
  assert.equal(sheet.type, 'application/pdf');
  assert.match(await sheet.text(), /^%PDF-1\.4/);
  assert.match(await (await client().mat('a3', 'svg')).text(), /^<svg /);
});

test('a wrong token is refused', async () => {
  await assert.rejects(client('nope').mat(), (e) => e instanceof PhotoKitError && e.code === 'unauthorised');
});

test('a job that cannot work fails with a code, a message and a report', async () => {
  const photos = [
    { name: 'a.jpg', blob: new Blob(['not a photo']) },
    { name: 'b.jpg', blob: new Blob(['nor this']) },
  ];
  await assert.rejects(client().run('panorama', photos, { pollMs: 100 }), (e) => {
    assert.equal(e.code, 'too-few-photos');
    assert.equal(e.job.report.skipped.length, 2);
    return true;
  });
});

test('names that try to leave the job folder are refused', async () => {
  await assert.rejects(client().run('panorama', [{ name: '../x.jpg', blob: new Blob(['x']) }]), PhotoKitError);
});
