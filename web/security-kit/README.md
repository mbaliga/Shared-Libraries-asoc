# security-kit: location, device unlock, face and voice checks any app can ask for

An app says which checks it wants. The checks run on the person's own phone or computer.

| Check | What it proves | What it does not |
|---|---|---|
| `device` | Someone unlocked this phone (Face ID, fingerprint or screen lock) and the key enrolled for this person signed, which a server can verify | Who unlocked it: anyone who knows the passcode, or added their own finger or face, passes |
| `location` | The phone reported being at one of the allowed sites | That the report is true: a rooted or changed phone can lie |
| `face` | The camera saw the enrolled face, without a break, while two random actions were done | That it was not a good video, deepfake or fake camera |
| `voice` | The microphone heard a voice close to the enrolled one | That it was not a recording. A transcriber that checks the random digits makes a plain replay fail |

**Only a server can make any of this binding.** On the device, a person who can change the app can skip every check.
The device unlock is the one a server can verify (`verify-device.js`): issue a fresh random challenge, keep the
public key from enrolment, check the signature. The server still trusts the enrolment itself, because key
attestation is not built: enrol only over a sign-in you already trust. Face, voice and location stay claims.

Retina scanning is not here: phone cameras cannot do it. Face ID and fingerprint are used through the device unlock,
so the app never sees them.

## Use

```js
import * as security from './security-kit/index.js';

const sites = [{ id: 'office', outside: 'flag', fence: { type: 'circle', lat: 17.44, lng: 78.38, radiusM: 150 } }];
const gate = security.defineGate({ require: ['location', 'device'], oneOf: ['face', 'voice'], sites, fallback: 'approval' });

const vault = security.createVault({ store: security.indexedDbStore() });
await vault.purge();

// Once per person and device
const record = await security.enrolDevice({ subject: personId, appName: 'IHCM' });   // send record.publicKey to the server

// Each time
const outcome = await security.runGate(gate, {
  location: () => security.readLocation(),                // the gate judges it against its sites
  device: () => security.unlockDevice(record, { challenge }),   // base64, from the server
  face: () => face.verify(personId, { onPrompt: show }),
  voice: () => voice.verify(personId),
});
// outcome.decision: 'allow' | 'flag' | 'block' | 'ask-approval'; outcome.reasons; outcome.assurance
```

Face and voice need the libraries and model files in [`models.json`](models.json), which the app ships itself:

```js
import * as vision from '@mediapipe/tasks-vision';
import * as faceapi from '@vladmandic/face-api';

const detect = await security.mediapipeDetector({ vision, wasmPath: 'models/vision', modelPath: 'models/face_landmarker.task' });
const embed = await security.faceapiEmbedder({ faceapi, modelPath: 'models/face-api' });
const authorise = async () => (await security.unlockDevice(record)).status === 'pass';   // before enrolling again
const face = security.createFaceCheck({ vault, detect, embed, authorise, frames: security.cameraFrames(videoElement) });

const print = security.voiceEmbedder(await (await fetch('models/voice-model.bin')).arrayBuffer());
const voice = security.createVoiceCheck({ vault, authorise, embed: print, record: security.microphone(), onPrompt: show });

// Before either is enrolled: show your notice, get the person's own yes, then
await vault.grantConsent(personId, 'face', { noticeVersion: '2027-01', purpose: 'Clocking in' });
await face.enrol(personId, { onPrompt: show });

await vault.withdrawConsent(personId, 'face');   // deletes the template at once
await vault.erase(personId);                     // their consent, templates and try counts
await security.forgetDevice(record);             // the native key. A passkey is removed in password settings
```

## One call

An app that only wants "may this go ahead?" wraps its gates once and calls `check` (see `app-check.js`):

```js
const app = security.createAppCheck({ moments: { 'sign-in': signInGate, 'clock-in': gate }, runners });
const checked = await app.check('clock-in');   // { ok, method, reason, flagged, needsApproval, outcome }
```

## Rules built in

- Face and voice are refused in a gate without `device`, unless the app sets `biometricAlone: true`.
- No template is saved without consent on record. Pictures and recordings are never kept.
- Templates are AES-GCM sealed under a key the browser will not give out, and tied to person, kind and model.
- Five wrong tries lock face or voice for 15 minutes, by the device's clock. A refused camera is not a wrong try.
- Someone already enrolled is enrolled again only if `authorise` says yes. Without it, not at all.
- Anything that cannot show a person is inside a site (denied, vague, old or mocked location) counts as outside.
- The camera is not opened if the location already blocks or the unlock fails.
- Give people another way in (`fallback: 'approval'`). Some faces and voices will not match, and some people will say no.

Keeping face or voice data is regulated in many places (India's DPDP Act, the EU's GDPR, Illinois BIPA and others).
Have the notice, the purpose and the retention period checked before real people are enrolled.

## In a Capacitor app

Add `security-capacitor/` (keep `security-android/` beside it). It gives the Android Keystore or Secure Enclave key
in place of a passkey, and location readings that say when they were mocked. iOS needs `NSFaceIDUsageDescription`,
`NSCameraUsageDescription`, `NSMicrophoneUsageDescription` and `NSLocationWhenInUseUsageDescription` in Info.plist.

Native Android apps use `:security-core` and `:security-android`: gate, sites, vault, device unlock and location.
**Face and voice are not yet run natively there.**

## How far it has been tried

`npm test` here and `./gradlew :security-core:test` cover the rules; both run the same location cases. In headless
desktop Chrome (1 January 2027): a passkey unlock signed and verified with a virtual authenticator; a still picture
fed to the camera was refused; location and microphone permission paths worked; templates survived a reload.

The voice code gives the same mel frames as librosa and the same embedding as ONNX Runtime with the same weights.

Thresholds are **not** measured for real use. On 16 faces cut from sample photos, altered copies of a face scored
0.06 to 0.20 and different people 0.42 to 0.91 (match is 0.45 or under), so 1 of 120 different pairs would have
passed. Voice was tried on four synthetic voices only.

Not tried at all: any real phone, a live person doing the actions, real voices, Face ID or fingerprint hardware.
