# asoc-security (Capacitor 9)

The native half of [`web/security-kit`](../web/security-kit/README.md) for a Capacitor app: a device-unlock key in the
Android Keystore or Secure Enclave, and one location reading that says whether it was mocked. The web module finds it
by itself.

Add it as a `file:` dependency, keeping `security-android/` beside this folder (the Android build compiles its
`src/platform` sources). CI builds it into a blank app for Android and the iOS simulator. It has not run on a phone.
