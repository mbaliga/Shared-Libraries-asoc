# photo-kit

Photos to panoramas, photo spheres, flat mosaics and 3D models of objects and rooms, on your own machine. No network calls, no telemetry,
no cloud, no learned models. The interface every app uses is [`SPEC.md`](SPEC.md) (`photo-job/1`); a browser client is
in [`../web/photo-kit/`](../web/photo-kit/).

```sh
pip install -r requirements.txt
python3 -m photokit mat a4 > mat-a4.pdf                    # optional; a3 too. Print, then measure its line
python3 -m photokit run object-model out/ photos/*.jpg
python3 -m photokit run photosphere out/ photos/*.jpg
PHOTOKIT_TOKEN=… python3 -m photokit serve --data jobs/    # this machine only, unless --host says otherwise
python3 -m unittest discover -s tests -v                   # about 10 minutes; every photo is drawn by tests/synth.py
```

## Taking the photos

- **Panorama and photo sphere:** turn about the phone, not about yourself. Overlap by about a third. Use one zoom
  level. For a sphere: a level ring, a ring tilted up, a ring tilted down, then straight up and down (about 30 photos).
- **Mosaic:** keep the phone parallel to the flat thing and move it across.
- **Room model:** comes from a scanner app that records photos, depth and poses (SPEC.md); not taken by hand.
- **Object model:** stand the object still and walk round it: about 12 photos from low (20 degrees), 12 from half
  height, 6 from high up, looking down into any hollow. Soft light, one zoom level.
  - *On the printed mat* (gives true size): put the object in the middle, and leave both still. Any home printer will
    do. If the line on the page does not measure 100 mm, send its length as `matLineMm`.
  - *Without a mat:* stand it on something flat with a pattern that does not repeat, such as newspaper or wood grain,
    keep that surface in every photo, and give one measurement (`--option knownHeightMm=54`).

## Engines

| Kind | Engine | Licence |
|---|---|---|
| `panorama`, `mosaic` | OpenCV `Stitcher` | Apache-2.0 |
| `photosphere` | OpenCV feature matching; shared-lens rotation solve and equirectangular renderer here | Apache-2.0 |
| `object-model` | OpenCV ArUco, calibration and GrabCut; carving, photo matching and meshing here (numpy); without a mat, viewpoints from COLMAP (`pycolmap`) | Apache-2.0 / BSD-3 |
| `room-model` | Depth fusion and meshing here (numpy), from a phone's AR poses | Apache-2.0 / BSD-3 |

## Evidence and limits

Tested only on drawn scenes, never on real photographs or a phone.

- Photo sphere: 30 drawn photos of a room, all joined, whole sphere covered. It still joins with the camera 30 cm in
  front of a turning body; OpenCV's own ray bundle adjuster, used at first, bent that case badly.
- Object model: a drawn 70 x 44 x 54 mm part with a 14 mm sunk pocket. On the mat it comes out 71 x 45 x 54.4, the
  surface within 0.2 mm on average, the pocket floor within 0.2 mm. Without a mat, given only its height: 71 x 45 x 54,
  0.2 mm on average. This part is textured all over, which is the easy case; plain parts will keep their outline shape.
  It takes about 2 minutes on the mat and 3 to 4 without, on a 4-core CPU.
- Room model: a drawn 5.2 x 4.0 x 2.8 m room with 1 cm depth noise comes out within 5 cm. Real phone depth and
  tracking drift will be much worse. Places no frame looked at stay open, so a scan must look up and down. The mesh is
  heavy (about 440,000 triangles for that one room) and is not simplified yet.
- Real photos will be harder: hand shake, lens blur, blank walls, shadows. The outline step is the part
  most likely to need work; a mask from the phone's subject lift can replace it.

## Not here yet

- An on-device engine. Fotoz's pure-Kotlin sideways panorama moves to `../panorama` in its own draft, as the start of
  one.
- Dense photogrammetry of plain or very fine surfaces. The usual open tools need an NVIDIA GPU for that step, or are
  AGPL (OpenMVS).
- Image-to-3D models. If added, they run through the loop engine and come from the shared model catalogue.

## Open choices

| Choice | Suggested | Why it waits |
|---|---|---|
| Alloy Forge: bring `model.stl` in as a reference body | its own draft, after this one | I found no mesh import in Forge, and other Alloy work is paused. |
