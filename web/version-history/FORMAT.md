# The saved format

A history is an ordinary Git repository. Any program that reads and writes Git can work with one, with none of the code in this folder. Three names are fixed, because they end up in every repository people have: `made-with.json`, `Version-Kind` and `refs/tags/` for named versions.

## The marker

`made-with.json` at the top of the repository, in every version:

```json
{
"name": "Some Editor",
"app": "some-editor",
"version": 2
}
```

| Key | Meaning |
| --- | --- |
| `app` | The app's id. Small letters, digits and hyphens. It never changes, even if the app gets another name |
| `name` | The app's name as people know it. Another app shows it: "This was made with Some Editor. Open it there." So no app needs a list of the others |
| `version` | The version of that app's own files. A higher one than an app knows is not opened |

Unknown keys are left alone when reading.

## The files

Each app decides its own. Two habits make Git's comparisons readable: one thing to a line, and the same data always written as the same text (`rows` and `lines` in `src/doc.js` do both). Files an app does not know are kept in every version it writes.

## A version is a commit

```
Warmer sky

For the client

- Sky: colour
- AI: Boat 2: size

Version-Kind: version
```

The first line is its name. Then come a note, if there is one, and what was done, one step to a line, with `AI: ` before a step a model took. The last line is a Git trailer: `git log --format='%(trailers:key=Version-Kind,valueonly)'` reads it.

| `Version-Kind` | How it came about |
| --- | --- |
| `version` | A person kept it and named it |
| `auto` | The app kept it by itself |
| `ai` | One request to a model. The first line is the request |
| `restore` | Going on from an earlier version |
| `merge` | Two branches brought together. It has two parents |
| `start`, `clone` | The first version, or the first after a clone |

Only the first line is needed. A commit with no trailer, or a word not in this list, reads as `version`, or as `merge` when it has two parents.

## Branches and names

- A branch is a branch. `Night version` is `night-version`: small letters, with a hyphen for anything that is not a letter or a digit.
- A name given to a version later is an annotated tag. The tag's message is the name as typed.

## What another app has to do

**To read one:** open the repository or a `.bundle`, check `app`, and read the files. Take the trailer and the tags if it shows a history.

**To write one that opens here:** commit its files and the marker. Nothing else is asked for.

**To share one:** never push by force, never rewrite a version that has left the device, keep files it does not know, and use SHA-1 repositories (Git's default).

An app whose repositories are ordinary code needs no marker. Its versions, steps and names can still follow this page, and then they read the same in every app.

## On the device only

The browser's database is called `version-history`. Its layout is this package's own business and may change. Only what is above is a promise.
