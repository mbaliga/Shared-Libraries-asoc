# widget-bench

A test launcher. It binds every home screen widget an app offers the way a real launcher does, then photographs each one at
six sizes, in light, in dark and with text at 150%, and lists what a person would trip over: cut text, small targets, unnamed
buttons, the system's "problem loading" box.

- `apps.json`: which apps, from which repository and branch, and how each is built.
- `run-only.txt` (optional): names to run on a push, instead of all of them.
- `seeds/<app>/`: files written into a debug build before the pictures, so a widget can be seen with content.
- `.github/workflows/widget-bench.yml` runs it and puts the results on the `widget-shots` branch, one folder per app.

It is its own Gradle build and not a library, so no app that uses this repository ever sees it.

What it can't show: a real phone's battery manager, a maker's own launcher, and how a widget looks on your wallpaper.
