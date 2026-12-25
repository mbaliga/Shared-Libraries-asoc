# version-history

Versions, branches and clones for an app in which people make things, kept on their device as real Git objects. No dependencies, no build step, no server, no tracking. If they want, the same history goes to a folder, GitHub, a Git server or a file, and any Git tool opens it.

What is saved, and what another program needs to read or write it without this code, is in [FORMAT.md](FORMAT.md). An app with Git code of its own needs only that page.

[`demo.html`](demo.html) is a small drawing app with a history. Serve this folder and open it: `python3 -m http.server 8080`.

| File | What it holds |
| --- | --- |
| `src/bytes.js`, `src/objects.js`, `src/pack.js` | SHA-1, zlib, blobs, trees, commits, tags, packs and bundles, byte for byte as Git writes them |
| `src/names.js` | The names that are saved, and branch names from what people type |
| `src/store.js` | The browser's database, or memory |
| `src/repo.js` | Files to a tree and back, the order of versions, the version two branches last shared |
| `src/doc.js` | A design as text with one thing to a line; what differs; bringing two together |
| `src/session.js` | Everything a person can do: versions, branches, clones, comparing, syncing. No page needed |
| `src/remotes.js` | A Git server, GitHub, a folder |
| `src/graph.js`, `src/panel.js` | The picture of the history, and a panel an app can show |

## Using it

1. Write an adapter. The one in `demo.html` is 20 lines: the app's `id`, `name` and file `version`, its files, its sets of things with ids, and words for what changed. `words: { one: 'image', many: 'images', a: 'an image' }` replaces "design" in every sentence. The package writes and checks the marker file itself.
2. Call `createHistory({ app, get, set, show, select, save, say, blip })` once the first design is open, then `open()`.
3. Tell it what happens: `step(what, 'you' or 'ai')`, `back()` and `again()` for undo and redo, `begin(before)` when another design is opened, `before()` and `asked(request)` around a request to a model. Refuse changes while `looking` is true.
4. The look is the page's. Set `--ground`, `--ink`, `--dim`, `--glass`, `--glass2`, `--acc`, `--bad`, `--warn`, `--mono`, `--edge` and `--ctl`; anything left out follows the browser's own colours. The body has the class `ah-on` while the panel is open.

`Session` in `src/session.js` does all of it without the panel, for an app that draws its own.

## Limits

- github.com, gitlab.com and bitbucket.org do not let web pages speak Git to them. GitHub works through its web interface, with a token for one repository. The others work through a folder or a file.
- Only Chrome and Edge on a computer give a page a folder.
- Safari can clear a site's data after seven days of use without a visit, unless the app is on the home screen.
- SHA-1 repositories only, which is Git's default.
- GitHub was tested with a stand-in and with real answers for reading, not with a real account.

## Tests

`npm test` needs Node 20 and Git. It checks every format against Git, and the connections against Git's own server program, a stand-in for GitHub and a real folder. `node test/page.mjs` runs the demo in a browser (`PLAYWRIGHT` and `CHROME` say where they are).

Apache License 2.0, see [LICENSE](LICENSE).
