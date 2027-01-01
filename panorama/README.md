# :panorama

Sideways panorama stitching in plain Kotlin, for Android and any JVM. No native code, no network, no dependency but
coroutines. Coordinate: `com.asystemofcells:panorama`.

It takes photos from one spot, turned left to right: `PairAligner` finds how neighbours overlap, `PanoGeometry` plans
the canvas, `PanoCompositor` draws it with exposure gains and blended seams, `AutoCrop` trims it. The host supplies
pixels through `PanoSource` and draws through `PanoCanvas`.

Moved from Foto Xplorr (Fotoz), where it was PolyForm Noncommercial, with the owner's yes on 2027-01-01; here it is
Apache-2.0.

Limits: translation only (no roll, no 360 spheres), tested on drawn scenes, not on real photographs. Spheres and
flat mosaics are in `photo-kit/`.

`./gradlew :panorama:test`
