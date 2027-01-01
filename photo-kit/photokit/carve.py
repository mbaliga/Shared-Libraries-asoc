"""Photos of an object on the marker mat -> a mesh in real millimetres.

The method is shape from silhouette: find each photo's viewpoint from the mat, cut out the object's outline, and
keep the space that every outline agrees is full. It needs no GPU and no learned model. It cannot see hollows.
"""

from pathlib import Path

import cv2
import numpy as np

from . import mat as matlib
from . import mesh
from .common import PhotoKitError, load_images

MIN_VIEWS = 12
MAX_VOXELS = 24_000_000
LONG_SIDE = 2000
CUT_SIDE = 1100  # outlines are refined at this size


def object_model(paths, out_dir, options, report):
    paper = str(options.get("paper", "a4")).lower()
    if paper not in matlib.PAPERS:
        raise PhotoKitError("bad-option", "paper must be a4 or a3.")
    voxel = float(options.get("voxelMm", 1.0))
    height = float(options.get("heightMm", 150))
    if not (0.3 <= voxel <= 5 and 10 <= height <= 500):
        raise PhotoKitError("bad-option", "voxelMm must be 0.3 to 5 and heightMm 10 to 500.")

    paths = [Path(p) for p in paths]
    mask_paths = {p.name.lower()[: -len(".mask.png")]: p for p in paths if p.name.lower().endswith(".mask.png")}
    photos = [p for p in paths if not p.name.lower().endswith(".mask.png")]

    views = find_viewpoints(load_images(photos, report), paper, report)
    camera = calibrate(views, report)
    half_x, half_y = matlib.clear_area(paper)
    box = np.array([[x, y, z] for x in (-half_x, half_x) for y in (-half_y, half_y) for z in (0.0, height)])
    raster = matlib.raster(paper)
    for view in views:
        view["image"] = cv2.undistort(view["image"], camera["K"], camera["dist"])
        supplied = mask_paths.get(Path(view["name"]).stem.lower())
        if supplied is not None:
            mask = cv2.imread(str(supplied), cv2.IMREAD_GRAYSCALE)
            if mask is None or mask.shape != view["image"].shape[:2]:
                report.warnings.append(f"The mask for {view['name']} does not match its photo and was ignored.")
                supplied = None
            else:
                view["mask"] = cv2.undistort(mask, camera["K"], camera["dist"]) > 127
        if supplied is None:
            view["mask"] = outline(view, camera["K"], paper, raster, box)
    empty = [v for v in views if v["mask"].sum() < 200]
    for view in empty:
        report.skip(view["name"], "no object found against the mat")
    views = [v for v in views if v["mask"].sum() >= 200]
    if len(views) < MIN_VIEWS:
        raise PhotoKitError("too-few-photos", f"Only {len(views)} photos were usable; at least {MIN_VIEWS} are needed.")
    report.used.extend(v["name"] for v in views)

    axes = [np.arange(-half_x + voxel / 2, half_x, voxel), np.arange(-half_y + voxel / 2, half_y, voxel), np.arange(voxel / 2, height, voxel)]
    if np.prod([len(a) for a in axes]) > MAX_VOXELS:
        raise PhotoKitError("too-large", "That volume at that detail is too big. Raise voxelMm or lower heightMm.")
    field = carve(views, camera["K"], axes, voxel)
    if not (field > 0).any():
        raise PhotoKitError(
            "no-object", "The outlines do not agree on any solid. Keep the object still, use a plain background, or supply masks."
        )
    if (field[:, :, -1] > 0).any():
        report.warnings.append("The object reaches the top of the measured height. Raise heightMm.")

    vertices, faces = mesh.march(field, [a[0] for a in axes], voxel)
    vertices, faces, parts = mesh.largest_part(vertices, faces)
    if parts > 1:
        report.warnings.append(f"{parts - 1} small separate pieces were dropped.")
    vertices = mesh.smooth(vertices, faces)
    vertices[:, 2] = np.maximum(vertices[:, 2], 0)

    colours = paint(views, camera["K"], vertices, faces, field, axes, voxel)
    (out_dir / "model.glb").write_bytes(mesh.glb(vertices, faces, colours))
    (out_dir / "model.stl").write_bytes(mesh.stl(vertices, faces))

    size = vertices.max(axis=0) - vertices.min(axis=0)
    report.extra.update(
        dimensionsMm=[round(float(s), 1) for s in size],
        volumeMm3=round(mesh.volume(vertices, faces)),
        triangles=int(len(faces)),
        reprojectionPx=round(camera["error"], 2),
    )
    report.warnings.append("Built from outlines: hollows are filled in, and sizes are good to a few millimetres at best.")
    return [("model.glb", "model/gltf-binary", "model"), ("model.stl", "model/stl", "model")]


def find_viewpoints(loaded, paper, report):
    corners = matlib.layout(paper)
    views = []
    for name, image in loaded:
        scale = min(1.0, LONG_SIDE / max(image.shape[:2]))
        if scale < 1:
            image = cv2.resize(image, None, fx=scale, fy=scale, interpolation=cv2.INTER_AREA)
        found = [(i, c) for i, c in matlib.detect(cv2.cvtColor(image, cv2.COLOR_BGR2GRAY)) if i in corners]
        if len(found) < 3:
            report.skip(name, "fewer than 3 mat markers visible")
            continue
        views.append(
            dict(
                name=name,
                image=image,
                points=np.concatenate([corners[i] for i, _ in found]).astype(np.float32),
                pixels=np.concatenate([c for _, c in found]).astype(np.float32),
            )
        )
    if views:
        # One camera, one size: photos at another size or orientation cannot share the lens solve.
        sizes = [v["image"].shape[:2] for v in views]
        common = max(set(sizes), key=sizes.count)
        for view in views:
            if view["image"].shape[:2] != common:
                report.skip(view["name"], "different size or orientation from the rest")
        views = [v for v in views if v["image"].shape[:2] == common]
    if len(views) < MIN_VIEWS:
        raise PhotoKitError(
            "too-few-photos",
            f"The mat was found in only {len(views)} photos; at least {MIN_VIEWS} are needed. Keep several markers in every photo.",
        )
    return views


def calibrate(views, report):
    """Solve the lens and every photo's position from the mat. Drops photos that do not fit (moved mat, blur)."""
    h, w = views[0]["image"].shape[:2]
    flags = cv2.CALIB_USE_INTRINSIC_GUESS | cv2.CALIB_FIX_ASPECT_RATIO | cv2.CALIB_FIX_PRINCIPAL_POINT | cv2.CALIB_ZERO_TANGENT_DIST | cv2.CALIB_FIX_K3
    limit = max(1.5, max(w, h) / 800)
    for _ in range(3):
        guess = np.array([[max(w, h), 0, (w - 1) / 2], [0, max(w, h), (h - 1) / 2], [0, 0, 1]], np.float64)
        error, K, dist, rvecs, tvecs, _, _, per_view = cv2.calibrateCameraExtended(
            [v["points"] for v in views], [v["pixels"] for v in views], (w, h), guess, np.zeros(5), flags=flags
        )
        per_view = per_view.ravel()
        bad = per_view > limit
        if not bad.any() or len(views) - bad.sum() < MIN_VIEWS:
            break
        for view, is_bad in zip(list(views), bad):
            if is_bad:
                report.skip(view["name"], "the mat does not line up (blurred, or the mat bent or moved)")
                views.remove(view)
    if error > 2 * limit:
        raise PhotoKitError("cannot-align", "The mat could not be lined up. Print it flat at 100% and use one zoom level for all photos.")
    for view, rvec, tvec in zip(views, rvecs, tvecs):
        view["R"] = cv2.Rodrigues(rvec)[0]
        view["t"] = tvec.ravel()
    return dict(K=K, dist=dist, error=float(error))


def project(points, K, R, t):
    local = points @ R.T + t
    z = local[:, 2]
    return local[:, 0] / z * K[0, 0] + K[0, 2], local[:, 1] / z * K[1, 1] + K[1, 2], z


def outline(view, K, paper, raster, box):
    """The object's mask: what differs from the mat we expect to see and from the backdrop, tidied by GrabCut."""
    image = view["image"]
    h, w = image.shape[:2]
    width_mm, height_mm = matlib.PAPERS[paper]
    px = raster.shape[1] / width_mm
    # raster pixel -> mat millimetres -> photo pixel
    to_mm = np.array([[1 / px, 0, -width_mm / 2], [0, -1 / px, height_mm / 2], [0, 0, 1]])
    homography = K @ np.column_stack([view["R"][:, 0], view["R"][:, 1], view["t"]]) @ to_mm
    expected = cv2.warpPerspective(raster, homography, (w, h), flags=cv2.INTER_LINEAR, borderValue=128)
    page = cv2.warpPerspective(np.full(raster.shape, 255, np.uint8), homography, (w, h), flags=cv2.INTER_NEAREST) > 0

    u, v, z = project(box, K, view["R"], view["t"])
    reach = np.zeros((h, w), np.uint8)
    cv2.fillConvexPoly(reach, cv2.convexHull(np.stack([u, v], axis=1).astype(np.int32)), 1)
    reach = reach.astype(bool)

    lab = cv2.cvtColor(image, cv2.COLOR_BGR2LAB).astype(np.float32)
    white = page & (expected > 250)
    black = page & (expected < 5)
    paper_lab = np.median(lab[white], axis=0)
    ink_lab = np.median(lab[black], axis=0) if black.any() else np.array([30.0, 128, 128])
    ring = ~page & ~reach
    ring[h // 12 : -h // 12, w // 12 : -w // 12] = False
    backdrop = np.median(lab[ring], axis=0) if ring.sum() > 500 else paper_lab

    def differs(reference, dark, light):
        chroma = np.hypot(lab[..., 1] - reference[1], lab[..., 2] - reference[2])
        return (chroma > 12) | (lab[..., 0] < reference[0] - dark) | (lab[..., 0] > reference[0] + light)

    # A shadow darkens without changing colour, so plain darkening has to be strong to count.
    on_white = white & differs(paper_lab, paper_lab[0] * 0.35, 30)
    on_ink = black & differs(ink_lab, 60, (paper_lab[0] - ink_lab[0]) * 0.5)
    off_page = ~page & differs(backdrop, 45, 45)
    guess = (on_white | on_ink | off_page) & reach
    guess = cv2.morphologyEx(guess.astype(np.uint8), cv2.MORPH_OPEN, np.ones((3, 3), np.uint8))
    guess = cv2.morphologyEx(guess, cv2.MORPH_CLOSE, np.ones((7, 7), np.uint8))
    guess = biggest_blob(guess)
    if guess.sum() < 200:
        return guess.astype(bool)

    scale = min(1.0, CUT_SIDE / max(h, w))
    size = (round(w * scale), round(h * scale))
    small = cv2.resize(image, size, interpolation=cv2.INTER_AREA)
    small_guess = cv2.resize(guess, size, interpolation=cv2.INTER_NEAREST)
    small_reach = cv2.resize(reach.astype(np.uint8), size, interpolation=cv2.INTER_NEAREST)
    trimap = np.full(small_guess.shape, cv2.GC_BGD, np.uint8)
    trimap[small_reach > 0] = cv2.GC_PR_BGD
    trimap[small_guess > 0] = cv2.GC_PR_FGD
    trimap[cv2.erode(small_guess, np.ones((11, 11), np.uint8)) > 0] = cv2.GC_FGD
    # What looks exactly like the printed mat is mat, however close it sits to the object.
    as_printed = (white & ~differs(paper_lab, paper_lab[0] * 0.35, 30)) | (black & ~differs(ink_lab, 60, (paper_lab[0] - ink_lab[0]) * 0.5))
    as_printed = cv2.erode(as_printed.astype(np.uint8), np.ones((5, 5), np.uint8))
    as_printed = cv2.resize(as_printed, size, interpolation=cv2.INTER_NEAREST)
    trimap[(as_printed > 0) & (trimap != cv2.GC_FGD)] = cv2.GC_BGD
    cv2.setRNGSeed(0)
    cv2.grabCut(small, trimap, None, np.zeros((1, 65)), np.zeros((1, 65)), 3, cv2.GC_INIT_WITH_MASK)
    cut = np.isin(trimap, (cv2.GC_FGD, cv2.GC_PR_FGD)).astype(np.uint8)
    cut = biggest_blob(cut)
    return cv2.resize(cut.astype(np.float32), (w, h), interpolation=cv2.INTER_LINEAR) > 0.5


def biggest_blob(mask):
    count, labels, stats, _ = cv2.connectedComponentsWithStats(mask, connectivity=8)
    if count <= 1:
        return mask
    keep = 1 + int(np.argmax(stats[1:, cv2.CC_STAT_AREA]))
    return (labels == keep).astype(np.uint8)


def sample(image, u, v, border):
    """Bilinear lookup of many points; cv2.remap needs them folded into a narrow image."""
    n = len(u)
    cols = 4096
    rows = -(-n // cols)
    mx = np.zeros(rows * cols, np.float32)
    my = np.zeros(rows * cols, np.float32)
    mx[:n], my[:n] = u, v
    out = cv2.remap(image, mx.reshape(rows, cols), my.reshape(rows, cols), cv2.INTER_LINEAR, borderMode=cv2.BORDER_CONSTANT, borderValue=border)
    return out.reshape(rows * cols, *out.shape[2:])[:n]


def carve(views, K, axes, voxel):
    """For every voxel, the smallest distance (mm) inside any outline. Positive means all outlines call it solid."""
    nx, ny, nz = (len(a) for a in axes)
    field = np.full((nx, ny, nz), np.inf, np.float32)
    seen = np.zeros((nx, ny, nz), np.uint16)
    gx, gy = np.meshgrid(axes[0], axes[1], indexing="ij")
    for view in views:
        mask = view["mask"].astype(np.uint8)
        h, w = mask.shape
        signed = cv2.distanceTransform(mask, cv2.DIST_L2, 5) - cv2.distanceTransform(1 - mask, cv2.DIST_L2, 5)
        signed -= np.where(mask > 0, 0.5, -0.5).astype(np.float32)
        for k, z in enumerate(axes[2]):
            points = np.stack([gx.ravel(), gy.ravel(), np.full(gx.size, z)], axis=1)
            u, v, depth = project(points, K, view["R"], view["t"])
            inside = (depth > 1) & (u >= 0) & (v >= 0) & (u <= w - 1) & (v <= h - 1)
            value = sample(signed, np.where(inside, u, 0), np.where(inside, v, 0), 0) * (depth / K[0, 0])
            value = np.where(inside, value, np.inf).reshape(nx, ny).astype(np.float32)
            np.minimum(field[:, :, k], value, out=field[:, :, k])
            seen[:, :, k] += inside.reshape(nx, ny)
    field[seen < max(3, len(views) // 3)] = -voxel
    return np.clip(field, -4 * voxel, 4 * voxel)


def paint(views, K, vertices, faces, field, axes, voxel):
    """Colour each vertex from the photo that looks at it most squarely and is not blocked by the object itself."""
    normal = mesh.normals(vertices, faces)
    best = np.full(len(vertices), 0.05)
    colour = np.full((len(vertices), 3), 128.0)
    origin = np.array([a[0] for a in axes])
    limit = np.array(field.shape) - 1
    for view in views:
        eye = -view["R"].T @ view["t"]
        toward = eye - vertices
        toward /= np.linalg.norm(toward, axis=1, keepdims=True)
        facing = np.einsum("ij,ij->i", normal, toward)
        better = np.nonzero(facing > best)[0]
        if not len(better):
            continue
        clear = np.ones(len(better), bool)
        for step in np.arange(3.0, 80.0, 2.0):
            at = np.rint((vertices[better] + toward[better] * step * voxel - origin) / voxel).astype(np.int64)
            within = ((at >= 0) & (at <= limit)).all(axis=1)
            clear[within] &= field[tuple(at[within].T)] <= 0
        better = better[clear]
        u, v, _ = project(vertices[better], K, view["R"], view["t"])
        h, w = view["mask"].shape
        ok = (u >= 0) & (v >= 0) & (u <= w - 1) & (v <= h - 1)
        better, u, v = better[ok], u[ok], v[ok]
        # Pull slightly off the outline, where a pixel is half object and half background.
        core = cv2.erode(view["mask"].astype(np.uint8), np.ones((5, 5), np.uint8))
        ok = core[np.rint(v).astype(int), np.rint(u).astype(int)] > 0
        better, u, v = better[ok], u[ok], v[ok]
        if not len(better):
            continue
        picked = sample(view["image"], u.astype(np.float32), v.astype(np.float32), 0)
        colour[better] = picked[:, ::-1]  # BGR -> RGB
        best[better] = facing[better]
    return colour.astype(np.uint8)
