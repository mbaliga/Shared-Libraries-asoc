"""Photos with depth and camera poses (from a phone's AR tracking) -> a mesh of the room, in metres.

Depth frames are fused into a truncated signed distance grid (Curless and Levoy, 1996) and the surface is meshed.
Nothing here works out where the camera was: the poses must come with the photos.

World: metres, Y up. Camera: looks along -Z, +Y up (ARCore and OpenGL). Internally the grid is Z up, like mesh.py.
"""

import json
from pathlib import Path

import cv2
import numpy as np

from . import mesh
from .common import PhotoKitError

MAX_VOXELS = 16_000_000
MAX_RANGE = 8.0  # metres; phone depth is noise beyond this
# world Y up -> grid Z up
TO_GRID = np.array([[1.0, 0, 0], [0, 0, -1], [0, 1, 0]])
# camera x right, y up, -z forward -> x right, y down, z forward
TO_LENS = np.diag([1.0, -1, -1])


def room_model(paths, out_dir, options, report):
    voxel = float(options.get("voxelM", 0.04))
    if not 0.01 <= voxel <= 0.2:
        raise PhotoKitError("bad-option", "voxelM must be 0.01 to 0.2.")
    frames = load_frames(paths, report)
    if len(frames) < 5:
        raise PhotoKitError("too-few-photos", "At least 5 photos with depth and a pose are needed.")

    low, high = bounds(frames)
    # Coarsen until the grid fits in memory, and say so.
    while np.prod(np.ceil((high - low) / voxel) + 1) > MAX_VOXELS:
        voxel *= 1.25
    if voxel > float(options.get("voxelM", 0.04)) * 1.01:
        report.warnings.append(f"The space is large, so detail was reduced to {voxel * 100:.0f} cm.")
    axes = [np.arange(lo, hi + voxel, voxel) for lo, hi in zip(low, high)]

    field, colour = fuse(frames, axes, voxel)
    # Unseen space is treated as open for meshing; the faces it invents are removed straight after.
    vertices, faces = mesh.march(np.where(np.isnan(field), -voxel, field), [a[0] for a in axes], voxel)
    vertices, faces = observed(vertices, faces, field, axes, voxel)
    if not len(faces):
        raise PhotoKitError("no-surface", "The depth frames do not agree on any surface. Check the poses and depth units.")

    at = np.clip(np.rint((vertices - [a[0] for a in axes]) / voxel).astype(int), 0, np.array(field.shape) - 1)
    colours = colour[tuple(at.T)]
    # GLB is Y up in metres; mesh.glb expects millimetres with Z up.
    (out_dir / "model.glb").write_bytes(mesh.glb(vertices * 1000, faces, colours))

    size = vertices.max(axis=0) - vertices.min(axis=0)
    report.extra.update(
        dimensionsM=[round(float(size[i]), 2) for i in (0, 2, 1)],  # x, y (height), z
        triangles=int(len(faces)),
        voxelM=round(voxel, 3),
    )
    report.used.extend(f["name"] for f in frames)
    return [("model.glb", "model/gltf-binary", "model")]


def load_frames(paths, report):
    by_name = {Path(p).name.lower(): Path(p) for p in paths}
    frames = []
    for name, path in sorted(by_name.items()):
        if name.endswith((".depth.png", ".pose.json")):
            continue
        stem = name.rsplit(".", 1)[0]
        depth_path, pose_path = by_name.get(stem + ".depth.png"), by_name.get(stem + ".pose.json")
        if depth_path is None or pose_path is None:
            report.skip(path.name, "has no depth or no pose")
            continue
        image = cv2.imread(str(path), cv2.IMREAD_COLOR | cv2.IMREAD_IGNORE_ORIENTATION)
        depth = cv2.imread(str(depth_path), cv2.IMREAD_UNCHANGED)
        try:
            pose = json.loads(pose_path.read_text())
            fx, fy, cx, cy = (float(v) for v in pose["K"])
            matrix = np.array(pose["cameraToWorld"], np.float64).reshape(4, 4)
            assert np.isfinite(matrix).all() and fx > 0 and fy > 0
            assert np.abs(matrix[:3, :3] @ matrix[:3, :3].T - np.eye(3)).max() < 0.05
        except (ValueError, KeyError, TypeError, AssertionError):
            report.skip(path.name, "the pose file is not usable")
            continue
        if image is None or depth is None or depth.dtype != np.uint16 or depth.ndim != 2:
            report.skip(path.name, "the photo or its 16-bit depth could not be read")
            continue
        h, w = depth.shape
        scale = w / image.shape[1]
        if abs(h / w - image.shape[0] / image.shape[1]) > 0.02:
            report.skip(path.name, "depth and photo have different shapes")
            continue
        metres = depth.astype(np.float32) / 1000
        metres[metres > MAX_RANGE] = 0
        rotation = TO_GRID @ matrix[:3, :3] @ TO_LENS  # lens -> grid
        frames.append(
            dict(
                name=path.name,
                depth=metres,
                image=cv2.resize(image, (w, h), interpolation=cv2.INTER_AREA),
                K=(fx * scale, fy * scale, (cx + 0.5) * scale - 0.5, (cy + 0.5) * scale - 0.5),
                R=rotation,
                eye=TO_GRID @ matrix[:3, 3],
            )
        )
    return frames


def bounds(frames):
    """The box around everything the depth frames saw, with a little room."""
    points = []
    for f in frames:
        h, w = f["depth"].shape
        v, u = np.mgrid[0:h:8, 0:w:8]
        d = f["depth"][v, u]
        fx, fy, cx, cy = f["K"]
        local = np.stack([(u - cx) / fx * d, (v - cy) / fy * d, d], axis=-1)[d > 0]
        points.append(local @ f["R"].T + f["eye"])
    points = np.concatenate(points)
    if not len(points):
        raise PhotoKitError("no-surface", "The depth frames are empty.")
    return np.percentile(points, 0.2, axis=0) - 0.15, np.percentile(points, 99.8, axis=0) + 0.15


def fuse(frames, axes, voxel):
    """Signed distance (metres, positive behind the surface) averaged over the frames that saw each voxel."""
    shape = tuple(len(a) for a in axes)
    total = np.zeros(shape, np.float32)
    weight = np.zeros(shape, np.float32)
    colour = np.zeros(shape + (3,), np.float32)
    colour_weight = np.zeros(shape, np.float32)
    truncation = 3 * voxel
    gx, gy = np.meshgrid(axes[0], axes[1], indexing="ij")
    for f in frames:
        h, w = f["depth"].shape
        fx, fy, cx, cy = f["K"]
        for k, z in enumerate(axes[2]):
            local = (np.stack([gx, gy, np.full(gx.shape, z)], axis=-1) - f["eye"]) @ f["R"]
            depth = local[..., 2]
            front = depth > 0.1
            safe = np.where(front, depth, 1.0)
            u = np.rint(local[..., 0] / safe * fx + cx)
            v = np.rint(local[..., 1] / safe * fy + cy)
            inside = front & (u >= 0) & (v >= 0) & (u < w) & (v < h)
            ui, vi = np.where(inside, u, 0).astype(int), np.where(inside, v, 0).astype(int)
            seen = np.where(inside, f["depth"][vi, ui], 0)
            behind = depth - seen  # how far past the surface this voxel is
            use = (seen > 0) & (behind < truncation)
            total[:, :, k][use] += np.clip(behind[use], -truncation, truncation).astype(np.float32)
            weight[:, :, k][use] += 1
            near = use & (np.abs(behind) < truncation)
            colour[:, :, k][near] += f["image"][vi[near], ui[near]][:, ::-1]
            colour_weight[:, :, k][near] += 1
    field = np.where(weight > 0, total / np.maximum(weight, 1), -truncation).astype(np.float32)
    painted = colour / np.maximum(colour_weight, 1)[..., None]
    painted[colour_weight == 0] = 128
    # Unseen voxels must never look like the far side of a surface.
    field[weight == 0] = np.nan
    return field, painted.astype(np.uint8)


def observed(vertices, faces, field, axes, voxel):
    """Keep triangles whose surface the cameras actually measured, not the edges between seen and unseen space."""
    at = (vertices - [a[0] for a in axes]) / voxel
    limit = np.array(field.shape) - 1
    ok = np.ones(len(vertices), bool)
    for corner in range(8):
        index = np.floor(at + 1e-6).astype(int) + [corner & 1, corner >> 1 & 1, corner >> 2 & 1]
        frac = at - np.floor(at + 1e-6)
        needed = np.all((frac > 0.01) | (np.array([corner & 1, corner >> 1 & 1, corner >> 2 & 1]) == 0), axis=1)
        index = np.clip(index, 0, limit)
        ok &= ~needed | ~np.isnan(field[tuple(index.T)])
    keep = faces[ok[faces].all(axis=1)]
    used, keep = np.unique(keep, return_inverse=True)
    return vertices[used], keep.reshape(-1, 3)
