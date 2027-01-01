import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, generateKeyPairSync, sign } from 'node:crypto';
import { verifyNative, verifyPasskey } from '../verify-device.js';

const { publicKey, privateKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
const spki = publicKey.export({ type: 'spki', format: 'der' }).toString('base64');
const challenge = Buffer.alloc(32, 7).toString('base64');
const b64url = Buffer.alloc(32, 7).toString('base64url');

test('a native signature over the challenge is accepted, and over anything else is not', async () => {
  for (let i = 0; i < 20; i++) { // DER lengths vary from one signature to the next
    const signature = sign('sha256', Buffer.alloc(32, 7), privateKey).toString('base64');
    assert.equal(await verifyNative({ publicKey: spki, challenge, signature }), true);
    assert.equal(await verifyNative({ publicKey: spki, challenge: Buffer.alloc(32, 8).toString('base64'), signature }), false);
  }
  assert.equal(await verifyNative({ publicKey: spki, challenge, signature: 'AAAA' }), false);
});

function assertion({ flags = 0x05, origin = 'https://app.example', rpId = 'app.example', type = 'webauthn.get', sent = b64url } = {}) {
  const client = Buffer.from(JSON.stringify({ type, challenge: sent, origin }));
  const auth = Buffer.concat([createHash('sha256').update(rpId).digest(), Buffer.from([flags, 0, 0, 0, 0])]);
  const signature = sign('sha256', Buffer.concat([auth, createHash('sha256').update(client).digest()]), privateKey);
  return { authenticatorData: auth.toString('base64'), clientDataJSON: client.toString('base64'), signature: signature.toString('base64') };
}
const check = (a) => verifyPasskey({ publicKey: spki, challenge, origin: 'https://app.example', rpId: 'app.example', assertion: a });

test('passkey: a good one passes and each wrong part is named', async () => {
  assert.deepEqual(await check(assertion()), { ok: true });
  assert.equal((await check(assertion({ flags: 0x01 }))).reason, 'not-verified');
  assert.equal((await check(assertion({ origin: 'https://evil.example' }))).reason, 'origin');
  assert.equal((await check(assertion({ rpId: 'evil.example' }))).reason, 'site');
  assert.equal((await check(assertion({ sent: 'AAAA' }))).reason, 'challenge');
  assert.equal((await check(assertion({ type: 'webauthn.create' }))).reason, 'type');
  const forged = { ...assertion(), signature: sign('sha256', Buffer.from('x'), privateKey).toString('base64') };
  assert.equal((await check(forged)).reason, 'signature');
});
