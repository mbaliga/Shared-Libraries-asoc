# photo-job/1: the photo-kit interface

One request and result shape for turning photos into pictures and 3D models. Apps talk to this shape, not to an
engine, so the same app code works whether the work runs on the user's private server or (later) on the device.

Status: draft. The private-server engine in `photokit/` implements it. No on-device engine implements it yet.

## Kinds

| `kind` | Input | Output files | For |
|---|---|---|---|
| `panorama` | 2 or more overlapping photos, turning on the spot | `panorama.jpg` | Fotoz |
| `photosphere` | Overlapping photos in every direction from one spot | `photosphere.jpg` (2:1 equirectangular, GPano XMP) | Fotoz; a room in a smart home twin |
| `mosaic` | Overlapping photos of a flat thing (painting, page, wall), camera moving across it | `mosaic.jpg` | Fotoz |
| `object-model` | 12 or more photos around an object standing on the printed marker mat | `model.glb`, `model.stl` | Alloy (reference part); a smart home inventory item |
| `room-model` | 5 or more frames, each a photo with its depth map and camera pose | `model.glb` | The smart home twin, from a walk-around scan |

## HTTP (private server)

Every route except `GET /v1/health` needs `Authorization: Bearer <token>`.

| Route | Body | Answers |
|---|---|---|
| `GET /v1/health` | | `{"ok":true,"schema":"photo-job/1"}` |
| `GET /v1/mat?paper=a4` | | The printable marker mat as SVG (`a4` or `a3`). Print at 100% and check the 50 mm bar. |
| `POST /v1/jobs` | `{"kind":"photosphere","options":{}}` | 201, the job |
| `PUT /v1/jobs/{id}/inputs/{name}` | the image file's bytes | 200, the job |
| `POST /v1/jobs/{id}/start` | | 202, the job |
| `GET /v1/jobs/{id}` | | the job; poll until `done` or `failed` |
| `GET /v1/jobs/{id}/outputs/{name}` | | the file |
| `DELETE /v1/jobs/{id}` | | 204; inputs and outputs are removed |

`{name}` matches `[A-Za-z0-9][A-Za-z0-9._-]{0,79}` and ends in `.jpg`, `.jpeg`, `.png`, `.webp` or `.pose.json`.
For `object-model`, a photo `a.jpg` may come with a mask `a.mask.png` (white = object), for example from a
subject-lift tool on the phone. A supplied mask is used as is.

## Frames for `room-model`

The capture app (with the phone's AR tracking) supplies three files per frame, sharing one stem:

| File | Holds |
|---|---|
| `0001.jpg` | The photo, as the sensor saw it: `K` and the depth map refer to these pixels, so EXIF rotation is ignored. |
| `0001.depth.png` | 16-bit PNG, distance along the view axis in **millimetres**, 0 where unknown. Any size with the photo's aspect ratio. |
| `0001.pose.json` | `{"K":[fx,fy,cx,cy],"cameraToWorld":[16 numbers, row-major]}` with `K` in photo pixels. |

World: metres, **Y up**, gravity aligned. Camera: looks along **-Z** with +Y up. That is the ARCore and OpenGL
convention, so an ARCore camera pose passes through unchanged. All frames of one job share one world.

The engine does not work out where the camera was, and it does not read Wi-Fi, Bluetooth or IR: a scanner keeps those
on its own side, keyed to the same poses.

## Job

```json
{
  "schema": "photo-job/1",
  "id": "9f2c…",
  "kind": "object-model",
  "options": { "paper": "a4", "voxelMm": 1.0, "heightMm": 150 },
  "status": "new | queued | running | done | failed",
  "inputs": ["001.jpg", "002.jpg"],
  "outputs": [{ "name": "model.glb", "mediaType": "model/gltf-binary", "role": "model", "bytes": 0 }],
  "report": {
    "used": ["001.jpg"],
    "skipped": [{ "name": "002.jpg", "reason": "fewer than 3 mat markers visible" }],
    "warnings": []
  },
  "error": { "code": "not-enough-overlap", "message": "…" }
}
```

The JSON Schema is `schema/photo-job.v1.schema.json`. Show `report.skipped` and `report.warnings` to the person:
they say which photos to retake.

### Options and report fields per kind

| `kind` | Options (default) | Extra report fields |
|---|---|---|
| `panorama` | `maxWidth` (12000) | `width`, `height` |
| `photosphere` | `width` (4096; height is half) | `width`, `height`, `coverage` (0 to 1: how much of the sphere the photos saw; the rest is black), `disagreementDeg` |
| `mosaic` | `maxWidth` (12000) | `width`, `height` |
| `object-model` | `paper` (`a4`), `voxelMm` (1.0), `heightMm` (150) | `dimensionsMm` `[x,y,z]`, `volumeMm3`, `triangles`, `reprojectionPx` |
| `room-model` | `voxelM` (0.04; coarsened if the space is large) | `dimensionsM` `[x, height, z]`, `triangles`, `voxelM` |

## Taking the photos (for a capture app)

- **A 360 view of a spot is a `photosphere` job**, including a single level turn (the result is then a band, the rest
  black). `panorama` is for less than a full turn; on a full one it can leave photos out.
- Rings at 0, +45 and -45 degrees with about 35% overlap work, portrait or landscape. Add one photo straight up and one
  straight down to close the small holes at the poles.
- Keep the phone itself in one place and move your body round it. A turn of 30 cm radius still joins on a drawn room,
  with some doubling, and the report carries a warning.
- EXIF orientation is honoured. Heading and pitch hints are not read; none are needed.

## Files

- `model.glb`: glTF 2.0 binary, **metres, Y up**, vertex colours. For an object, the origin is the centre of the mat,
  on its surface; for a room, it is the origin of the scan's world. three.js `GLTFLoader` opens it as is.
- `model.stl`: binary STL, **millimetres, Z up**, same origin. For CAD and slicers.
- `photosphere.jpg`: equirectangular with `GPano:ProjectionType`, so a 360 viewer recognises it. The centre
  column is the direction of the first used photo.
- No output carries EXIF, so no location or camera details leave with it.

## What a model can and cannot be

The first object-model engine carves the object from its outlines. It gives real millimetres from the mat, and it
cannot see hollows (the inside of a cup stays filled). Surfaces no photo saw from the side can bulge. Treat sizes as
good to a few millimetres at best, not as CAD dimensions. Glass, mirrors, white objects on the white mat and very
thin parts come out badly unless a mask is supplied.
