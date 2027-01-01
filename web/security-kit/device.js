// Device unlock: the phone's own Face ID, fingerprint or screen lock. The app never sees the biometric.
// In a Capacitor app the native plugin holds a hardware-backed key; in a browser it is a passkey.
// Both sign a challenge, so a server can check the result (verify-device.js).
import { b64 } from './bytes.js';
import { nativePlugin } from './native.js';
import { verifyNative, verifyPasskey } from './verify-device.js';

const randomChallenge = () => b64(crypto.getRandomValues(new Uint8Array(32)));
const reasonFor = (e) => {
  const code = e?.code ?? e?.name;
  if (['declined', 'NotAllowedError', 'AbortError'].includes(code)) return 'declined';
  if (['unavailable', 'unsupported', 'NotSupportedError', 'SecurityError'].includes(code)) return 'unavailable';
  if (code === 'lost') return 'lost'; // the key is gone, e.g. a new fingerprint was added: enrol again
  return 'fail';
};

export async function deviceSupport() {
  const native = nativePlugin();
  if (native) return native.deviceSupport();
  const pk = globalThis.PublicKeyCredential;
  const available = Boolean(pk && await pk.isUserVerifyingPlatformAuthenticatorAvailable?.().catch(() => false));
  return { available, kind: available ? 'passkey' : 'none' };
}

/** Returns what to store for this person on this device: send publicKey to the server. */
export async function enrolDevice({ subject, appName = 'App', rpId } = {}) {
  const native = nativePlugin();
  if (native) {
    const made = await native.createKey({ keyId: subject, title: appName });
    return { method: 'native', publicKey: made.publicKey, hardware: made.hardware ?? 'unknown', keyId: subject };
  }
  const credential = await navigator.credentials.create({
    publicKey: {
      challenge: crypto.getRandomValues(new Uint8Array(32)),
      rp: { name: appName, ...(rpId ? { id: rpId } : {}) },
      user: { id: crypto.getRandomValues(new Uint8Array(16)), name: subject, displayName: subject },
      pubKeyCredParams: [{ type: 'public-key', alg: -7 }], // ES256
      authenticatorSelection: { authenticatorAttachment: 'platform', userVerification: 'required', residentKey: 'preferred' },
      attestation: 'none',
      timeout: 60_000,
    },
  });
  return {
    method: 'passkey',
    publicKey: b64(credential.response.getPublicKey()),
    credentialId: b64(credential.rawId),
    rpId: rpId ?? location.hostname,
    hardware: 'unknown',
  };
}

/**
 * Asks for the unlock and signs `challenge` (base64, from your server; a random one is used when there is none,
 * which proves nothing to anyone else). Returns { status, signed?, serverVerifiable }.
 */
export async function unlockDevice(record, { challenge, reason = 'Confirm it is you' } = {}) {
  const given = Boolean(challenge);
  const nonce = challenge ?? randomChallenge();
  try {
    const native = nativePlugin();
    if (record.method === 'native') {
      if (!native) return { status: 'unavailable' };
      const { signature } = await native.sign({ keyId: record.keyId, challenge: nonce, title: reason });
      const ok = await verifyNative({ publicKey: record.publicKey, challenge: nonce, signature });
      return { status: ok ? 'pass' : 'fail', signed: { method: 'native', challenge: nonce, signature }, serverVerifiable: ok && given };
    }
    const got = await navigator.credentials.get({
      publicKey: {
        challenge: Uint8Array.from(atob(nonce), (c) => c.charCodeAt(0)),
        rpId: record.rpId,
        allowCredentials: [{ type: 'public-key', id: Uint8Array.from(atob(record.credentialId), (c) => c.charCodeAt(0)) }],
        userVerification: 'required',
        timeout: 60_000,
      },
    });
    const assertion = {
      authenticatorData: b64(got.response.authenticatorData),
      clientDataJSON: b64(got.response.clientDataJSON),
      signature: b64(got.response.signature),
    };
    const checked = await verifyPasskey({ publicKey: record.publicKey, challenge: nonce, origin: location.origin, rpId: record.rpId, assertion });
    return { status: checked.ok ? 'pass' : 'fail', signed: { method: 'passkey', challenge: nonce, assertion }, serverVerifiable: checked.ok && given };
  } catch (e) {
    return { status: reasonFor(e) };
  }
}
