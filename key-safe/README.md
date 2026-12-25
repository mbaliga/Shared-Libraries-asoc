# key-safe

One place to keep an AI key, a token or a password on an Android phone. Each secret is sealed with AES-256-GCM under a
key that the Android Keystore makes and never gives out, so a copy of the app's files does not hold the secret. The
module needs nothing but the Android SDK, makes no network call and logs nothing.

```kotlin
val safe = KeySafe.open(context, file = "clackpad_keys", alias = "clackpad.keys.v1")

safe.save("openai", typedKey)                       // a CharArray, wiped afterwards
when (val found = safe.read("openai")) {
    is Reading.Found -> found.use { callProvider(it) }   // wiped after the block
    Reading.None -> askForKey()
    Reading.Lost -> askForKeyAgain()                // from another phone, or damaged. Already removed
    is Reading.Unavailable -> tryLater()            // the Keystore failed for now. Still stored
}
```

Keep these calls off the main thread.

## What it does not do

It protects the stored copy. While an app is using a key, the key is in that app's memory, and anything that controls
the app or an unlocked, rooted phone can use the safe as the app does. It has no fingerprint prompt.

## Taking it into an app

With the submodule and `includeBuild("shared-libraries")`:

```kotlin
implementation("com.asystemofcells:key-safe:0.1.0")
```

Clackpad can't include this build, so it takes the folder as a subproject, the way it already takes `:crash-recovery`.

Pass the file and alias the app already uses, and what people have saved keeps opening:

| App | `file` | `alias` | Notes |
|---|---|---|---|
| Clackpad | a new one | a new one | Stores its keys as plain text today. `safe.moveIn("byo_key", secretPrefs, "byo_key")` seals each one and then removes the plain copy. |
| Fylz | `fylz_byok_vault` | `fylz.byok.v1` | Opens as it is. |
| Assay | `assay_secure` | `assay_github_token` | Opens as it is, under the id `github_token`. |
| Mail | `sealed` | `ygm.sealed.v1` | Opens as it is. |
| Fonebrew, Nooz | | | They seal in the same way with a colon between the two parts, which opens too, but they keep the text in their own storage. |
| Fotoz | | | Keeps two entries for each secret, so it needs a small move of its own. |

`file` must hold nothing but these secrets, since a value that is not sealed counts as damaged and is removed. Never
change the alias of an app that people already use, because everything under the old one is lost.

Leave the file out of backups in `data_extraction_rules.xml`. A restored copy can't be opened on another phone, and reads as
`Lost`.

## Tests

The tests run on a computer with an ordinary AES key where the phone has its Keystore. They cover sealing, damaged
values, a Keystore that fails, two safes at once and moving plain text in. `KeystoreKeys.kt`, the 25 lines that talk to
the real Keystore, needs a phone: save a key, restart the phone, read it back.
