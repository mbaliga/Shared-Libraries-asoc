// Checks a device-unlock signature. Run this on a server, with a challenge the server made and a public key the
// server stored at enrolment. It shows that the enrolled key signed this challenge, no more: the server takes the
// app's word at enrolment that the key is in hardware and needs an unlock (key attestation is not built). So enrol
// over a signed-in session you trust.
// It also runs on the device, where it only guards against mistakes. No dependencies beyond WebCrypto.
import { b64url, concat, same, unb64, utf8 } from './bytes.js';

/** ASN.1 DER ECDSA signature (what WebAuthn, Android Keystore and Secure Enclave give) to the 64 raw bytes WebCrypto wants. */
export function derToRaw(der) {
  let i = 0;
  const byte = () => der[i++];
  const length = () => { const n = byte(); return n < 0x80 ? n : Array.from({ length: n & 0x7f }, byte).reduce((a, b) => a * 256 + b, 0); };
  const integer = () => {
    if (byte() !== 0x02) throw new Error('Not a signature');
    const n = length();
    let v = der.slice(i, i + n);
    i += n;
    while (v.length > 32 && v[0] === 0) v = v.slice(1);
    if (v.length > 32) throw new Error('Not a P-256 signature');
    return concat(new Uint8Array(32 - v.length), v);
  };
  if (byte() !== 0x30) throw new Error('Not a signature');
  length();
  return concat(integer(), integer());
}

/** True when `signature` (DER) over `data` was made by the P-256 key `publicKey` (SPKI, base64). */
export async function verifySignature({ publicKey, data, signature }) {
  try {
    const key = await crypto.subtle.importKey('spki', unb64(publicKey), { name: 'ECDSA', namedCurve: 'P-256' }, false, ['verify']);
    return await crypto.subtle.verify({ name: 'ECDSA', hash: 'SHA-256' }, key, derToRaw(unb64(signature)), data);
  } catch {
    return false;
  }
}

/** For the native plugin: the signature is over the challenge bytes themselves. */
export const verifyNative = ({ publicKey, challenge, signature }) => verifySignature({ publicKey, data: unb64(challenge), signature });

/**
 * For a browser passkey: checks the type, challenge, origin, site id, the "user was verified" bit and the signature.
 * `assertion` is { authenticatorData, clientDataJSON, signature } in base64.
 * Returns { ok, reason? }. It does not check the signature counter, which passkeys that sync leave at zero.
 */
export async function verifyPasskey({ publicKey, challenge, origin, rpId, assertion }) {
  try {
    const client = unb64(assertion.clientDataJSON);
    const auth = unb64(assertion.authenticatorData);
    const seen = JSON.parse(new TextDecoder().decode(client));
    if (seen.type !== 'webauthn.get') return { ok: false, reason: 'type' };
    if (seen.challenge !== b64url(unb64(challenge))) return { ok: false, reason: 'challenge' };
    if (seen.origin !== origin) return { ok: false, reason: 'origin' };
    if (seen.crossOrigin === true) return { ok: false, reason: 'origin' };
    const rpHash = new Uint8Array(await crypto.subtle.digest('SHA-256', utf8(rpId)));
    if (auth.length < 37 || !same(auth.slice(0, 32), rpHash)) return { ok: false, reason: 'site' };
    if ((auth[32] & 0x01) === 0 || (auth[32] & 0x04) === 0) return { ok: false, reason: 'not-verified' };
    const data = concat(auth, new Uint8Array(await crypto.subtle.digest('SHA-256', client)));
    return (await verifySignature({ publicKey, data, signature: assertion.signature })) ? { ok: true } : { ok: false, reason: 'signature' };
  } catch {
    return { ok: false, reason: 'unreadable' };
  }
}
