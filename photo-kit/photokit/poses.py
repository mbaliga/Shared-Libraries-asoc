"""Viewpoints without a printed mat: from the photos themselves (COLMAP), or from a phone's AR poses.

Structure from motion finds where each photo was taken from the detail in the object and what it stands on, up to an
unknown overall size. The table (or floor) under the object gives "up". A size the person measures, or AR poses in
metres, fix the scale.
"""

import contextlib
import json
import shutil
import tempfile
from pathlib import Path

import cv2
import numpy as np

from .common import PhotoKitError

WORKING_DISTANCE = 400.0  # "millimetres" from camera to object before the true scale is known
TO_LENS = np.diag([1.0, -1.0, -1.0])  # AR camera (y up, -z forward) -> x right, y down, z forward
TO_GRID = np.array([[1.0, 0, 0], [0, 0, -1], [0, 1, 0]])  # AR world (y up) -> z up


def from_ar(loaded, pose_paths, report):
    """Photos with `<stem>.pose.json` (see SPEC.md). Returns (views in mm, K)."""
    views, lenses = [], []
    for name, image in loaded:
        path = pose_paths.get(name.rsplit(".", 1)[0].lower())
        try:
            pose = json.loads(path.read_text())
            fx, fy, cx, cy = (float(v) for v in pose["K"])
            matrix = np.array(pose["cameraToWorld"], np.float64).reshape(4, 4)
            assert np.isfinite(matrix).all() and fx > 0
        except Exception:
            report.skip(name, "has no usable pose file")
            continue
        rotation = TO_GRID @ matrix[:3, :3] @ TO_LENS  # lens -> world
        eye = TO_GRID @ matrix[:3, 3] * 1000
        lenses.append((fx, fy, cx, cy))
        views.append(dict(name=name, image=image, R=rotation.T, t=-rotation.T @ eye))
    if not views:
        return views, None
    fx, fy, cx, cy = np.median(np.array(lenses), axis=0)
    return views, np.array([[fx, 0, cx], [0, fy, cy], [0, 0, 1]])


def from_photos(loaded, report):
    """Structure from motion. Returns (views with undistorted photos, K, sparse points), in arbitrary units."""
    try:
        import pycolmap
    except ImportError as error:
        raise PhotoKitError(
            "needs-mat", "This server cannot work without the marker mat (pycolmap is not installed). Print the mat, or install it."
        ) from error

    sizes = [image.shape[:2] for _, image in loaded]
    common = max(set(sizes), key=sizes.count)
    for name, image in loaded:
        if image.shape[:2] != common:
            report.skip(name, "different size or orientation from the rest")
    loaded = [(n, i) for n, i in loaded if i.shape[:2] == common]

    folder = Path(tempfile.mkdtemp(prefix="photokit-sfm-"))
    try:
        (folder / "photos").mkdir()
        (folder / "model").mkdir()
        names = {}
        for k, (name, image) in enumerate(loaded):
            stored = f"{k:04d}.png"
            cv2.imwrite(str(folder / "photos" / stored), image)
            names[stored] = (name, image)
        database = folder / "database.db"
        pycolmap.set_random_seed(0)
        pycolmap.logging.minloglevel = 3  # its own errors are reported as ours
        reader = pycolmap.ImageReaderOptions()
        reader.camera_model = "SIMPLE_RADIAL"
        pycolmap.extract_features(database, folder / "photos", camera_mode=pycolmap.CameraMode.SINGLE, reader_options=reader)
        pycolmap.match_exhaustive(database)
        models = pycolmap.incremental_mapping(database, folder / "photos", folder / "model")
        if not models:
            raise PhotoKitError(
                "cannot-align",
                "The photos could not be placed in space. Stand the object on something with detail (newspaper, wood grain, a cloth "
                "with a pattern), keep everything still and overlap the photos well. Or print the mat.",
            )
        model = max(models.values(), key=lambda m: m.num_reg_images())
        # Points seen only twice, or that reproject badly, are often false matches on repeating patterns.
        points = np.array([p.xyz for p in model.points3D.values() if p.track.length() >= 3 and p.error < 1.5])

        views, placed = [], set()
        K = dist = None
        for entry in model.images.values():
            if not entry.has_pose:
                continue
            name, image = names[entry.name]
            f, cx, cy, k1 = entry.camera.params
            # COLMAP counts from the corner of the first pixel, OpenCV from its centre.
            K = np.array([[f, 0, cx - 0.5], [0, f, cy - 0.5], [0, 0, 1]])
            dist = np.array([k1, 0, 0, 0, 0])
            pose = entry.cam_from_world() if callable(entry.cam_from_world) else entry.cam_from_world
            views.append(dict(name=name, image=cv2.undistort(image, K, dist), R=np.array(pose.rotation.matrix()), t=np.array(pose.translation)))
            placed.add(entry.name)
        for stored, (name, _) in names.items():
            if stored not in placed:
                report.skip(name, "could not be placed among the other photos")
        views.sort(key=lambda v: v["name"])
        return views, K, points
    finally:
        shutil.rmtree(folder, ignore_errors=True)


def looked_at(views):
    """The point closest to every camera's line of sight: where the person was aiming, so the object."""
    a, b = np.zeros((3, 3)), np.zeros(3)
    for v in views:
        eye = -v["R"].T @ v["t"]
        forward = v["R"][2]
        across = np.eye(3) - np.outer(forward, forward)
        a += across
        b += across @ eye
    return np.linalg.solve(a, b)


def table_plane(points, views, target):
    """(normal, offset) of the surface the object stands on: the best flat set of points under the cameras."""
    eyes = np.array([-v["R"].T @ v["t"] for v in views])
    up_guess = -np.mean([v["R"][1] for v in views], axis=0)  # the top of the picture
    up_guess /= np.linalg.norm(up_guess)
    reach = np.median(np.linalg.norm(eyes - target, axis=1))
    near = points[np.linalg.norm(points - target, axis=1) < reach * 1.5]
    if len(near) < 30:
        return None
    rng = np.random.default_rng(0)
    tolerance = reach * 0.004
    best, best_count = None, 0
    for _ in range(600):
        a, b, c = near[rng.choice(len(near), 3, replace=False)]
        normal = np.cross(b - a, c - a)
        length = np.linalg.norm(normal)
        if length < 1e-12:
            continue
        normal /= length
        if normal @ up_guess < 0:
            normal = -normal
        if normal @ up_guess < 0.7 or (eyes @ normal - a @ normal).min() <= 0:
            continue
        count = int((np.abs(near @ normal - a @ normal) < tolerance).sum())
        if count > best_count:
            best, best_count = (normal, a @ normal), count
    if best is None or best_count < max(25, len(near) // 10):
        return None
    normal, offset = best
    inliers = near[np.abs(near @ normal - offset) < tolerance]
    centre = inliers.mean(axis=0)
    fitted = np.linalg.svd(inliers - centre)[2][2]
    if fitted @ normal < 0:
        fitted = -fitted
    return fitted, float(fitted @ centre)


def settle(views, points, report):
    """Move into object coordinates: z up off the table, origin under the object, camera distance about 400."""
    target = looked_at(views)
    plane = table_plane(points, views, target)
    if plane is None:
        raise PhotoKitError(
            "no-table",
            "The surface under the object could not be found. Stand it on something flat with detail, and include that surface in the photos.",
        )
    normal, offset = plane
    origin = target - normal * (target @ normal - offset)
    forward = views[0]["R"][2]
    x = np.cross(forward, normal)
    x /= np.linalg.norm(x)
    axes = np.stack([x, np.cross(normal, x), normal])
    eyes = np.array([-v["R"].T @ v["t"] for v in views])
    scale = WORKING_DISTANCE / np.median(np.linalg.norm(eyes - target, axis=1))
    for v, eye in zip(views, eyes):
        rotation = v["R"] @ axes.T
        v["R"], v["t"] = rotation, -rotation @ (axes @ (eye - origin) * scale)
    return views, (points - origin) @ axes.T * scale
