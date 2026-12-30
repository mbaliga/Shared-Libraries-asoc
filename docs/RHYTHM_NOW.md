# rhythm-now/1: what Ebbflow's headset reading says at this moment

Status: draft, 30 December 2026. Module: `:rhythm-now` (plain Java, Android library).

`rhythm-feed/1` brings hourly totals from the apps to Ebbflow. This is the other direction, and live: one derived
state from Ebbflow to the apps, so that Runout can follow it with the volume and Liftoff with its light.

## The promises

1. **On the phone only.** A ContentProvider. No server, account or network, and nothing is kept.
2. **The derived state, never the signal.** A word, a number and how long they are good for. No raw EEG, no bands, no
   channels, no history.
3. **The person switches each app on, inside Ebbflow.** Ebbflow checks its own list for every single read, by the
   package Android says is asking. Switching an app off takes effect at once.
4. **"Can't tell" is an answer.** Poor contact, a tight jaw, an untaught Ebbflow and a silent one all come out as
   `unknown`, with the reason. A reader never has to guess.
5. **Nothing breaks without it.** No Ebbflow, an old one, a crashed one: the reader hears `unknown` and goes on.

## The row

`content://xyz.mdhv.ebbflow.rhythmnow/now`, always one row:

| Column | |
|---|---|
| `state` | `concentrating`, `between`, `resting` or `unknown` |
| `level` | 0 = like the person's own rest, 100 = like their own concentrating. Null while unknown |
| `why` | `off`, `untaught`, `settling`, `signal` or `not_allowed`. Empty while known |
| `held_ms` | how long the state has held |
| `valid_ms` | how much longer the row may be used, at most a minute |
| `sample` | 1 when a made-up headset is speaking. Say "Sample" wherever it shows |
| `algo` | how it was worked out, with its version |

The reader itself adds two reasons: `missing` (no Ebbflow here that can answer) and `stopped` (it went quiet).

**How far to trust it.** The state says which of two examples the person recorded the signal looks more like: resting,
or counting backwards in their head. It is a guess about effort, not a measurement of attention, and it is not
medical. Ebbflow serves `unknown` until it could tell the person's two examples apart on parts it had not learnt from.

## Reader: what to declare

```xml
<uses-permission android:name="xyz.mdhv.ebbflow.permission.READ_RHYTHM_NOW" />
<queries>
    <package android:name="xyz.mdhv.ebbflow" />
</queries>
```

The permission is granted at install and allows nothing by itself: it is how Ebbflow finds the apps to list.

```java
RhythmNowReader reader = new RhythmNowReader(context, now -> {
    if (now.known()) follow(now.levelOr(0f)); else letGo();
});
reader.start();   // when the feature is switched on in your app
reader.stop();    // when it is switched off
```

`RhythmNowReader.allowIntent(context)` opens the page in Ebbflow where the person switches your app on. Offer it when
`why` is `not_allowed`.

## Reader: how to act on it

- **Off until chosen,** in your app as well as in Ebbflow.
- **Slowly.** The state is already smoothed. Ease on top of it over seconds, so nobody notices a step.
- **Inside limits the person set.** Never louder than their volume, never brighter than their brightness.
- **Let go on `unknown`.** Ease back to how it was without the reading. Don't hold the last value.
- **No verdicts.** Resting is not a failure. Don't colour it red, don't alert, don't keep score.

## Ebbflow: what it declares

```xml
<permission android:name="xyz.mdhv.ebbflow.permission.READ_RHYTHM_NOW" android:protectionLevel="normal" />
<provider
    android:name=".now.NowProvider"
    android:authorities="xyz.mdhv.ebbflow.rhythmnow"
    android:exported="true"
    android:readPermission="xyz.mdhv.ebbflow.permission.READ_RHYTHM_NOW" />
```

`NowProvider` extends `RhythmNowProvider` and answers `allowed(package)` and `now()`. It is the approach Ebbflow already
uses for sharing your normal (`READ_NORMAL` and its own list), with its own switch, so allowing one never allows the
other. A dangerous permission, as `rhythm-feed` uses, would ask the same question twice: once in the app and once in
Ebbflow.

## Known readers

| App | Packages | What follows |
|---|---|---|
| Runout | `com.runout.app` | the volume |
| Liftoff | `com.asoc.liftoff`, `com.bos.sphere` | the signal wallpaper's light, the calm style |
