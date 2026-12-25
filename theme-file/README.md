# theme-file

One reader for the colour file that every asoc app accepts
([asystemofcells.dev/themes](https://asystemofcells.dev/themes/)). It has no dependencies and no Android types.
[`web/theme-file`](../web/theme-file/theme-file.js) is the same reader for web pages and web views.

```kotlin
when (val result = ThemeFile.parse(text)) {
    is ThemeFile.Result.Valid -> apply(result.theme)          // name, light, dark: eight ARGB colours each
    is ThemeFile.Result.Invalid -> show(result.reason)        // names the one thing to fix
}
```

```js
const result = parseTheme(text);
if (result.ok) apply(result.theme); else show(result.reason);  // colours are ready for CSS
```

`reason` is plain English. An app in another language can write its own sentence from `field`, like
`colors.dark.primary`. `hardToRead` says when a theme's own text is hard to read on its own background, so the app
can warn before it applies the theme.

The module stops at eight colours. Turning them into Material colours, CSS variables or anything else stays in each app.

## What is checked

`src/test/resources/theme-cases.json` holds the files both readers must agree on, with the exact answer for each. Add a
case there and both test runs pick it up.

The JSON must be strict. Android's own reader accepts single quotes, comments and bare keys, and a browser does not, so
the same file could open in one app and be refused by the next.

## Taking it into an app

With the submodule and `includeBuild("shared-libraries")`:

```kotlin
implementation("com.asystemofcells:theme-file:0.1.0")
```

An app that can't include this build (Clackpad and Liftoff use another Android Gradle Plugin) can take the folder itself:

```kotlin
android.sourceSets["main"].kotlin.srcDir("../shared-libraries/theme-file/src/main/kotlin")
```

| App | What changes there |
|---|---|
| Fylz, brwsr | Delete `ThemeFile.kt` and change the import. The names are the same. `Invalid` also has a `field` now. |
| Mail | The same, if it keeps no other use of its own copy. |
| Fotoz | `ThemeJson.kt` keeps its presets and Material mapping, and drops its parser. Colours arrive as numbers, not text. |
| Runout | `src/theme.js` keeps its CSS mapping and drops its parser. A theme with no name is refused here; Runout lets it through today. |
| Fonebrew | Not yet. It reads a different, larger theme format. |

A theme already saved in an app is read again with these stricter rules. One saved with loose JSON gives null from
`parseOrNull`, so the app goes back to its own colours.
