# photo-kit

Photos to panoramas, photo spheres, flat mosaics and 3D models of objects and rooms, on your own machine. No network calls, no telemetry,
no cloud, no learned models. The interface every app uses is [`SPEC.md`](SPEC.md) (`photo-job/1`); a browser client is
in [`../web/photo-kit/`](../web/photo-kit/).

```sh
pip install -r requirements.txt
python3 -m photokit mat a4 > mat.svg                       # print at 100%, check the 50 mm bar
python3 -m photokit run object-model out/ photos/*.jpg
python3 -m photokit run photosphere out/ photos/*.jpg
PHOTOKIT_TOKEN=… python3 -m photokit serve --data jobs/    # this machine only, unless --host says otherwise
python3 -m unittest discover -s tests -v                   # a few minutes; every photo is drawn by tests/synth.py
```

## Taking the photos

- **Panorama and photo sphere:** turn about the phone, not about yourself. Overlap by about a third. Use one zoom
  level. For a sphere: a level ring, a ring tilted up, a ring tilted down, then straight up and down (about 30 photos).
- **Mosaic:** keep the phone parallel to the flat thing and move it across.
- **Room model:** comes from a scanner app that records photos, depth and poses (SPEC.md); not taken by hand.
- **Object model:** print the mat, stand the object in the middle, and leave the mat and object still. Walk round it:
  about 12 photos from low (20 degrees), 12 from half height, 6 from high up. Plain background, soft light.

## Engines

| Kind | Engine | Licence |
|---|---|---|
| `panorama`, `mosaic` | OpenCV `Stitcher` | Apache-2.0 |
| `photosphere` | OpenCV feature matching; shared-lens rotation solve and equirectangular renderer here | Apache-2.0 |
| `object-model` | OpenCV ArUco, calibration and GrabCut; carving and meshing here (numpy) | Apache-2.0 / BSD-3 |
| `room-model` | Depth fusion and meshing here (numpy), from a phone's AR poses | Apache-2.0 / BSD-3 |

## Evidence and limits

Tested only on drawn scenes, never on real photographs or a phone.

- Photo sphere: 30 drawn photos of a room, all joined, whole sphere covered. It still joins with the camera 30 cm in
  front of a turning body; OpenCV's own ray bundle adjuster, used at first, bent that case badly.
- Object model: a 70 x 44 x 54 mm part comes out about 73 x 47 x 56, that is 2 to 5 mm too large, because outlines
  from finitely many viewpoints cannot shave every face. Colour smears where two parts of an object meet.
- Room model: a drawn 5.2 x 4.0 x 2.8 m room with 1 cm depth noise comes out within 5 cm. Real phone depth and
  tracking drift will be much worse. Places no frame looked at stay open, so a scan must look up and down. The mesh is
  heavy (about 440,000 triangles for that one room) and is not simplified yet.
- Real photos will be harder: hand shake, parallax, blank walls, shadows on the mat. The outline step is the part
  most likely to need work; a mask from the phone's subject lift can replace it.

## Not here yet

- An on-device engine. Fotoz has its own pure-Kotlin sideways panorama; moving it here is a licence decision
  (Fotoz is PolyForm Noncommercial, this repo is Apache-2.0).
- Detailed photogrammetry that sees hollows. The usual open tools need an NVIDIA GPU for the dense step, or are AGPL
  (OpenMVS).
- Image-to-3D models. If added, they run through the loop engine and come from the shared model catalogue.

## Open choices

| Choice | Suggested | Why it waits |
|---|---|---|
| Move Fotoz's pure-Kotlin panorama here, as the start of an on-device engine | owner's call | Relicensing it under Apache-2.0 cannot be taken back. Fotoz's offline build has no internet permission, so it cannot use a server. |
| Alloy Forge: bring `model.stl` in as a reference body | its own draft, after this one | I found no mesh import in Forge, and other Alloy work is paused. |
| Detailed photogrammetry on the private server | later | The dense step of the usual tools needs an NVIDIA GPU. |
