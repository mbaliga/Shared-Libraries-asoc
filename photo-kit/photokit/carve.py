"""Photos of an object on the marker mat -> a mesh in real millimetres.

First shape from silhouette: find each photo's viewpoint, cut out the object's outline, and keep the space the
outlines agree is full. Then multi-view stereo (stereo.py) carves what the photos agree lies deeper, which is what
recovers hollows and flat faces. Viewpoints come from the printed mat, or, without one, from poses.py. No GPU and no
learned model.
"""

from pathlib import Path

import cv2
import numpy as np

from . import mat as matlib
from . import mesh, poses, stereo
from .common import PhotoKitError, load_images

MIN_VIEWS = 12
MAX_VOXELS = 24_000_000
LONG_SIDE = 2000
CUT_SIDE = 1100  # outlines are refined at this size


def object_model(paths, out_dir, options, report):
    paper = str(options.get("paper", "a4")).lower()
    if paper not in matlib.PAPERS:
        raise PhotoKitError("bad-option", "paper must be a4 or a3.")
    mode = str(options.get("mat", "auto")).lower()
    if mode not in ("auto", "yes", "no"):
        raise PhotoKitError("bad-option", "mat must be auto, yes or no.")
    voxel = float(options.get("voxelMm", 0.8))
    height = float(options.get("heightMm", 150 if paper == "a4" else 220))
    if not (0.3 <= voxel <= 5 and 10 <= height <= 500):
        raise PhotoKitError("bad-option", "voxelMm must be 0.3 to 5 and heightMm 10 to 500.")
    use_stereo = str(options.get("stereo", "true")).lower() not in ("false", "0", "no")

    paths = [Path(p) for p in paths]
    mask_paths = {p.name.lower()[: -len(".mask.png")]: p for p in paths if p.name.lower().endswith(".mask.png")}
    pose_paths = {p.name.lower()[: -len(".pose.json")]: p for p in paths if p.name.lower().endswith(".pose.json")}
    photos = [p for p in paths if not p.name.lower().endswith((".mask.png", ".pose.json"))]
    loaded = load_images(photos, report)
    if len(loaded) < MIN_VIEWS:
        raise PhotoKitError("too-few-photos", f"At least {MIN_VIEWS} photos around the object are needed.")

    with_mat = mode == "yes" or (mode == "auto" and not pose_paths and mat_in_sight(loaded, paper))
    if with_mat:
        scene = from_mat(loaded, mask_paths, paper, height, options, report)
    else:
        scene = without_mat(loaded, mask_paths, pose_paths, options, report)
    views, K, axes_of = scene["views"], scene["K"], scene["box"]

    low, high = axes_of
    axes = [np.arange(lo + voxel / 2, hi, voxel) for lo, hi in zip(low, high)]
    while np.prod([len(a) for a in axes]) > MAX_VOXELS:
        voxel *= 1.25
        axes = [np.arange(lo + voxel / 2, hi, voxel) for lo, hi in zip(low, high)]
        report.warnings.append(f"The object is large, so detail was reduced to {voxel:.1f} mm.")
    # Without a mat the outlines are less trustworthy, so one or two bad ones may not carve the object away.
    forgive = 0 if with_mat else max(1, len(views) // 12)
    field = carve(views, K, axes, voxel, forgive)
    if not (field > 0).any():
        raise PhotoKitError(
            "no-object", "The outlines do not agree on any solid. Keep the object still, use a plain background, or supply masks."
        )
    if (field[:, :, -1] > 0).any():
        report.warnings.append("The object reaches the top of the measured height. Raise heightMm.")
    origin = np.array([a[0] for a in axes])
    if use_stereo:
        # The outline shape can bulge well above a hollow, so the photos have to be searched some way behind it.
        behind = 0.8 * float((np.argwhere(field > 0).max(axis=0) - np.argwhere(field > 0).min(axis=0)).min() + 1) * voxel
        field = stereo.refine(views, K, field, origin, voxel, max(behind, 8.0), report)

    vertices, faces = mesh.march(field, [a[0] for a in axes], voxel)
    vertices, faces, parts = mesh.largest_part(vertices, faces)
    if parts > 1:
        report.warnings.append(f"{parts - 1} small separate pieces were dropped.")
    vertices = mesh.smooth(vertices, faces)
    vertices[:, 2] = np.maximum(vertices[:, 2], 0)
    colours = paint(views, K, vertices, faces, field, axes, voxel)

    factor, scale_from = scene["factor"], scene["scale"]
    extent = vertices.max(axis=0) - vertices.min(axis=0)
    known = None
    for key, current in (("knownHeightMm", extent[2]), ("knownLongestMm", extent.max())):
        if options.get(key) is not None:
            known = float(options[key])
            if not 1 <= known <= 10000:
                raise PhotoKitError("bad-option", f"{key} must be 1 to 10000.")
            factor, scale_from = known / current, key
    if scale_from == "unknown":
        factor = 100 / extent.max()
        report.warnings.append(
            "The true size is unknown: the longest side was set to 100 mm. Measure one and send knownHeightMm or knownLongestMm."
        )
    vertices = vertices * factor

    (out_dir / "model.glb").write_bytes(mesh.glb(vertices, faces, colours))
    (out_dir / "model.stl").write_bytes(mesh.stl(vertices, faces))
    report.used.extend(v["name"] for v in views)
    size = vertices.max(axis=0) - vertices.min(axis=0)
    report.extra.update(
        dimensionsMm=[round(float(s), 1) for s in size],
        volumeMm3=round(mesh.volume(vertices, faces)),
        triangles=int(len(faces)),
        viewpoints=scene["how"],
        scaleFrom=scale_from,
    )
    report.warnings.append(
        "Hollows and flat faces are only as good as the surface detail the photos could match; plain, shiny or clear parts stay as their outline."
    )
    return [("model.glb", "model/gltf-binary", "model"), ("model.stl", "model/stl", "model")]


def mat_in_sight(loaded, paper):
    """Whether the printed mat shows in enough photos to use it."""
    corners = matlib.layout(paper)
    seen = 0
    for _, image in loaded:
        small = cv2.resize(image, None, fx=0.5, fy=0.5, interpolation=cv2.INTER_AREA) if max(image.shape) > 2000 else image
        seen += sum(i in corners for i, _ in matlib.detect(cv2.cvtColor(small, cv2.COLOR_BGR2GRAY))) >= 3
    return seen >= max(MIN_VIEWS, len(loaded) // 2)


def supplied_mask(view, mask_paths, K, dist, report):
    path = mask_paths.get(Path(view["name"]).stem.lower())
    if path is None:
        return None
    mask = cv2.imread(str(path), cv2.IMREAD_GRAYSCALE)
    if mask is None or mask.shape != view["image"].shape[:2]:
        report.warnings.append(f"The mask for {view['name']} does not match its photo and was ignored.")
        return None
    return (cv2.undistort(mask, K, dist) if dist is not None else mask) > 127


def usable(views, report, why):
    for view in [v for v in views if v["mask"].sum() < 200]:
        report.skip(view["name"], why)
    views = [v for v in views if v["mask"].sum() >= 200]
    if len(views) < MIN_VIEWS:
        raise PhotoKitError("too-few-photos", f"Only {len(views)} photos were usable; at least {MIN_VIEWS} are needed.")
    return views


def from_mat(loaded, mask_paths, paper, height, options, report):
    factor = printed_scale(options, report)
    views = find_viewpoints(loaded, paper, report)
    camera = calibrate(views, report)
    half_x, half_y = matlib.clear_area(paper)
    box = np.array([[x, y, z] for x in (-half_x, half_x) for y in (-half_y, half_y) for z in (0.0, height)])
    raster = matlib.raster(paper)
    for view in views:
        mask = supplied_mask(view, mask_paths, camera["K"], camera["dist"], report)
        view["image"] = cv2.undistort(view["image"], camera["K"], camera["dist"])
        view["mask"] = mask if mask is not None else outline(view, camera["K"], paper, raster, box)
    views = usable(views, report, "no object found against the mat")
    report.extra["reprojectionPx"] = round(camera["error"], 2)
    return dict(
        views=views, K=camera["K"], box=((-half_x, -half_y, 0.0), (half_x, half_y, height)), factor=factor, scale="mat", how="mat"
    )


def printed_scale(options, report):
    """How large the mat really came out, from the measured length of its check line."""
    if options.get("matLineMm") is None:
        report.warnings.append(
            f"Sizes assume the mat printed at actual size. Measure its line, and send matLineMm if it is not {matlib.LINE_MM:.0f} mm."
        )
        return 1.0
    line = float(options["matLineMm"])
    if not 50 <= line <= 200:
        raise PhotoKitError("bad-option", "matLineMm is the measured length of the mat's line, 50 to 200.")
    return line / matlib.LINE_MM


def without_mat(loaded, mask_paths, pose_paths, options, report):
    limit = 1600
    scale = min(1.0, limit / max(max(i.shape[:2]) for _, i in loaded))
    if scale < 1:
        loaded = [(n, cv2.resize(i, None, fx=scale, fy=scale, interpolation=cv2.INTER_AREA)) for n, i in loaded]
        # Supplied masks and AR lens numbers refer to the full photo.
    if pose_paths:
        views, K = poses.from_ar(loaded, pose_paths, report)
        if len(views) < MIN_VIEWS:
            raise PhotoKitError("too-few-photos", f"At least {MIN_VIEWS} photos with a pose are needed.")
        K = K.copy()
        K[:2] *= scale
        target = poses.looked_at(views)
        # The AR world's floor is unknown to us, so the object's base is found from what stands out around the target.
        points = sparse(views, K, target)
        low = np.percentile(points[:, 2], 2) if len(points) else target[2] - 100
        shift = np.array([target[0], target[1], low])
        for v in views:
            v["t"] = v["t"] + v["R"] @ shift
        points = points - shift
        factor, how, source = 1.0, "ar-poses", "ar-poses"
    else:
        views, K, points = poses.from_photos(loaded, report)
        if len(views) < MIN_VIEWS:
            raise PhotoKitError("too-few-photos", f"Only {len(views)} photos could be placed; at least {MIN_VIEWS} are needed.")
        views, points = poses.settle(views, points, report)
        factor, how, source = 1.0, "photos", "unknown"

    eyes = np.array([-v["R"].T @ v["t"] for v in views])
    distance = float(np.median(np.linalg.norm(eyes, axis=1)))
    # The object: detail standing proud of the table, near where the cameras aim.
    radius = np.hypot(points[:, 0], points[:, 1])
    proud = points[(points[:, 2] > distance * 0.012) & (radius < distance * 0.35) & (points[:, 2] < distance * 0.8)]
    proud = standing(proud, cell=distance * 0.025, floor=distance * 0.06)
    if len(proud) < 20:
        raise PhotoKitError(
            "no-object", "Nothing with detail was found standing on the surface. A very plain object needs the mat or masks."
        )
    middle = np.median(proud[:, :2], axis=0)
    spread = np.hypot(*(proud[:, :2] - middle).T)
    proud = proud[spread <= np.percentile(spread, 97) * 1.2]
    low, high = proud.min(axis=0), proud.max(axis=0)
    margin = 0.15 * (high - low).max() + distance * 0.01
    low, high = low - margin, high + margin
    low[2] = 0.0
    for view in views:
        mask = supplied_mask(view, mask_paths, K, None, report)
        view["mask"] = mask if mask is not None else cut_out(view, K, proud)
    views = usable(views, report, "the object could not be told from its surroundings")
    return dict(views=views, K=K, box=(tuple(low), tuple(high)), factor=factor, scale=source, how=how)


def standing(points, cell, floor):
    """The largest clump of points that reaches down to the table. Floating strays are mismatches, not the object."""
    if not len(points):
        return points
    keys = [tuple(k) for k in np.floor(points / cell).astype(int)]
    members = {}
    for i, key in enumerate(keys):
        members.setdefault(key, []).append(i)
    best, done = [], set()
    for start in members:
        if start in done:
            continue
        done.add(start)
        clump, queue = [], [start]
        while queue:
            at = queue.pop()
            clump += members[at]
            for d in np.ndindex(3, 3, 3):
                beside = (at[0] + d[0] - 1, at[1] + d[1] - 1, at[2] + d[2] - 1)
                if beside in members and beside not in done:
                    done.add(beside)
                    queue.append(beside)
        if len(clump) > len(best) and points[clump, 2].min() < floor:
            best = clump
    return points[best]


def sparse(views, K, target):
    """Matched feature points near the target, triangulated from neighbouring posed photos."""
    finder = cv2.SIFT_create(nfeatures=3000)
    matcher = cv2.BFMatcher(cv2.NORM_L2)
    features = [finder.detectAndCompute(cv2.cvtColor(v["image"], cv2.COLOR_BGR2GRAY), None) for v in views]
    eyes = [-v["R"].T @ v["t"] for v in views]
    out = []
    for i, v in enumerate(views):
        others = sorted((np.linalg.norm(eyes[i] - eyes[j]), j) for j in range(len(views)) if j != i)
        for _, j in others[:3]:
            if features[i][1] is None or features[j][1] is None:
                continue
            good = [m for m, n in matcher.knnMatch(features[i][1], features[j][1], k=2) if m.distance < 0.75 * n.distance]
            if not good:
                continue
            a = np.float64([features[i][0][m.queryIdx].pt for m in good]).T
            b = np.float64([features[j][0][m.trainIdx].pt for m in good]).T
            p = K @ np.column_stack([v["R"], v["t"]])
            q = K @ np.column_stack([views[j]["R"], views[j]["t"]])
            x = cv2.triangulatePoints(p, q, a, b)
            x = (x[:3] / x[3]).T
            for point, pixel in zip(x, a.T):
                local = p @ np.append(point, 1)
                if local[2] > 0 and np.linalg.norm(local[:2] / local[2] - pixel) < 2:
                    out.append(point)
    out = np.array(out).reshape(-1, 3)
    reach = np.median([np.linalg.norm(e - target) for e in eyes])
    return out[np.linalg.norm(out - target, axis=1) < reach * 0.6]


def cut_out(view, K, proud):
    """The object's mask with no mat to compare against: GrabCut, started from the object's own feature points."""
    image = view["image"]
    h, w = image.shape[:2]
    u, v, z = project(proud, K, view["R"], view["t"])
    ok = (z > 0) & (u >= 0) & (v >= 0) & (u < w) & (v < h)
    if ok.sum() < 8:
        return np.zeros((h, w), bool)
    scale = min(1.0, CUT_SIDE / max(h, w))
    size = (round(w * scale), round(h * scale))
    small = cv2.resize(image, size, interpolation=cv2.INTER_AREA)
    hull = cv2.convexHull((np.stack([u[ok], v[ok]], axis=1) * scale).astype(np.int32))
    core = cv2.fillConvexPoly(np.zeros(small.shape[:2], np.uint8), hull, 1)
    grow = max(9, int(np.sqrt(core.sum()) * 0.25)) | 1
    reach = cv2.dilate(core, np.ones((grow, grow), np.uint8))
    shrink = max(5, grow // 2) | 1
    trimap = np.full(core.shape, cv2.GC_BGD, np.uint8)
    trimap[reach > 0] = cv2.GC_PR_BGD
    trimap[core > 0] = cv2.GC_PR_FGD
    trimap[cv2.erode(core, np.ones((shrink, shrink), np.uint8)) > 0] = cv2.GC_FGD
    cv2.setRNGSeed(0)
    cv2.grabCut(small, trimap, None, np.zeros((1, 65)), np.zeros((1, 65)), 4, cv2.GC_INIT_WITH_MASK)
    cut = biggest_blob(np.isin(trimap, (cv2.GC_FGD, cv2.GC_PR_FGD)).astype(np.uint8))
    return cv2.resize(cut.astype(np.float32), (w, h), interpolation=cv2.INTER_LINEAR) > 0.5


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


def carve(views, K, axes, voxel, forgive=0):
    """For every voxel, the smallest distance (mm) inside any outline. Positive means the outlines call it solid.

    With `forgive`, that many of the worst outlines are ignored at each voxel.
    """
    nx, ny, nz = (len(a) for a in axes)
    worst = np.full((forgive + 1, nx, ny, nz), np.inf, np.float32)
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
            # Keep the few smallest values seen so far, in order.
            for level in range(forgive + 1):
                lower = np.minimum(worst[level, :, :, k], value)
                value = np.maximum(worst[level, :, :, k], value)
                worst[level, :, :, k] = lower
            seen[:, :, k] += inside.reshape(nx, ny)
    field = worst[forgive]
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
