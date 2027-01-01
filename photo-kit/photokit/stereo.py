"""Multi-view stereo that sharpens a shape cut from outlines.

Outlines alone leave faces bulging and hollows filled. Here each photo looks a little way behind the outline shape's
surface for the depth at which its neighbours show the same patch (a plane sweep that follows the surface, scored by
normalised cross-correlation). The depths are fused, and only ever remove material. Where a surface has no texture
there is nothing to match, and the outline shape stays.

Everything runs on the CPU with numpy and OpenCV.
"""

import cv2
import numpy as np

WORK_SIDE = 1100  # photos are matched at this size
WINDOW = 7
NEIGHBOURS = 4
MIN_SCORE = 0.6


def prepare(views, K):
    """Smaller grey copies of the (already undistorted) photos and their outlines."""
    h, w = views[0]["image"].shape[:2]
    scale = min(1.0, WORK_SIDE / max(h, w))
    size = (round(w * scale), round(h * scale))
    K = K.copy()
    K[:2] *= scale
    out = []
    for v in views:
        grey = cv2.cvtColor(v["image"], cv2.COLOR_BGR2GRAY)
        out.append(
            dict(
                grey=cv2.resize(grey, size, interpolation=cv2.INTER_AREA).astype(np.float32),
                mask=cv2.resize(v["mask"].astype(np.uint8), size, interpolation=cv2.INTER_NEAREST) > 0,
                R=v["R"],
                t=v["t"],
                eye=-v["R"].T @ v["t"],
            )
        )
    return out, K


def trilinear(field, at, outside):
    """field sampled at fractional indices `at` (N x 3)."""
    limit = np.array(field.shape) - 1
    ok = ((at >= 0) & (at <= limit)).all(axis=1)
    out = np.full(len(at), outside, np.float32)
    p = at[ok]
    base = np.minimum(p.astype(np.int64), limit - 1)
    t = (p - base).astype(np.float32)
    flat = field.ravel()
    sy, sx = field.shape[2], field.shape[1] * field.shape[2]
    index = base[:, 0] * sx + base[:, 1] * sy + base[:, 2]
    value = 0
    for dx in (0, 1):
        wx = t[:, 0] if dx else 1 - t[:, 0]
        for dy in (0, 1):
            wy = t[:, 1] if dy else 1 - t[:, 1]
            low = flat[index + dx * sx + dy * sy]
            high = flat[index + dx * sx + dy * sy + 1]
            value = value + wx * wy * (low + (high - low) * t[:, 2])
    out[ok] = value
    return out


def render_depth(field, origin, voxel, view, K):
    """Depth (along the view axis) of the first surface seen through each pixel of the outline; 0 where none."""
    mask = view["mask"]
    depth = np.zeros(mask.shape, np.float32)
    v, u = np.nonzero(mask)
    if not len(v):
        return depth
    local = np.stack([(u - K[0, 2]) / K[0, 0], (v - K[1, 2]) / K[1, 1], np.ones(len(u))], axis=1)
    rays = local @ view["R"]  # R^T applied to each
    low = origin - voxel
    high = origin + (np.array(field.shape)) * voxel
    with np.errstate(divide="ignore", invalid="ignore"):
        a = (low - view["eye"]) / rays
        b = (high - view["eye"]) / rays
    near = np.nanmax(np.minimum(a, b), axis=1)
    far = np.nanmin(np.maximum(a, b), axis=1)
    live = np.nonzero(far > np.maximum(near, 0))[0]
    z = np.maximum(near[live], 0)
    step = voxel * 0.8
    before = np.full(len(live), -voxel, np.float32)
    while len(live):
        at = (view["eye"] + rays[live] * z[:, None] - origin) / voxel
        value = trilinear(field, at, -voxel)
        hit = value > 0
        if hit.any():
            share = np.clip(-before[hit] / np.maximum(value[hit] - before[hit], 1e-6), 0, 1)
            depth[v[live[hit]], u[live[hit]]] = z[hit] - step * (1 - share)
        going = ~hit & (z < far[live])
        live, z, before = live[going], z[going] + step, value[going]
    return depth


def neighbours(views, i, target):
    """The photos that look at the object from a usefully different, but not too different, direction."""
    mine = target - views[i]["eye"]
    mine /= np.linalg.norm(mine)
    ranked = []
    for j, other in enumerate(views):
        if j == i:
            continue
        theirs = target - other["eye"]
        angle = np.degrees(np.arccos(np.clip(mine @ theirs / np.linalg.norm(theirs), -1, 1)))
        if 5 <= angle <= 45:
            ranked.append((abs(angle - 16), j))
    return [j for _, j in sorted(ranked)[:NEIGHBOURS]]


def box(a):
    return cv2.boxFilter(a, -1, (WINDOW, WINDOW), borderType=cv2.BORDER_REPLICATE)


def match(views, i, sources, prior, K, behind, front, step):
    """For each outline pixel of photo i: (depth, score). The sweep runs from `front` before the prior to `behind`."""
    view = views[i]
    ys, xs = np.nonzero(prior > 0)
    depth, score = np.zeros_like(prior), np.zeros_like(prior)
    if not len(ys) or not sources:
        return depth, score
    y0, y1 = max(0, ys.min() - WINDOW), min(prior.shape[0], ys.max() + WINDOW + 1)
    x0, x1 = max(0, xs.min() - WINDOW), min(prior.shape[1], xs.max() + WINDOW + 1)
    known = prior[y0:y1, x0:x1]
    # Pixels just off the outline borrow a neighbour's depth, so windows at the rim still compare something sensible.
    spread = cv2.dilate(known, np.ones((2 * WINDOW + 1, 2 * WINDOW + 1), np.uint8))
    base = np.where(known > 0, known, spread).astype(np.float32)
    u, v = np.meshgrid(np.arange(x0, x1), np.arange(y0, y1))
    rays = (np.stack([(u - K[0, 2]) / K[0, 0], (v - K[1, 2]) / K[1, 1], np.ones_like(u, np.float64)], axis=-1) @ view["R"]).astype(np.float32)
    ref = view["grey"][y0:y1, x0:x1]
    ref_mean = box(ref)
    ref_var = box(ref * ref) - ref_mean**2

    offsets = np.arange(-front, behind + step / 2, step, dtype=np.float32)
    volume = np.full((len(offsets),) + ref.shape, -1.0, np.float32)
    moved = []
    for j in sources:
        s = views[j]
        a = (s["R"] @ view["eye"] + s["t"]).astype(np.float32)
        b = rays @ s["R"].T.astype(np.float32)
        moved.append((a, b, s["grey"]))
    fx, fy, cx, cy = np.float32([K[0, 0], K[1, 1], K[0, 2], K[1, 2]])
    for k, offset in enumerate(offsets):
        z = base + offset
        best, second = np.full(ref.shape, -1.0, np.float32), np.full(ref.shape, -1.0, np.float32)
        for a, b, grey in moved:
            zs = a[2] + b[..., 2] * z
            zs = np.where(zs > 1e-3, zs, 1e-3)
            mx = (a[0] + b[..., 0] * z) / zs * fx + cx
            my = (a[1] + b[..., 1] * z) / zs * fy + cy
            warped = cv2.remap(grey, mx, my, cv2.INTER_LINEAR, borderMode=cv2.BORDER_REPLICATE)
            mean = box(warped)
            var = box(warped * warped) - mean**2
            ncc = (box(ref * warped) - ref_mean * mean) / np.sqrt(np.maximum(ref_var * var, 1.0))
            second = np.maximum(second, np.minimum(best, ncc))
            best = np.maximum(best, ncc)
        volume[k] = (best + second) / 2 if len(moved) > 1 else best

    index = volume.argmax(axis=0)
    peak = np.take_along_axis(volume, index[None], 0)[0]
    left = np.take_along_axis(volume, np.clip(index - 1, 0, None)[None], 0)[0]
    right = np.take_along_axis(volume, np.clip(index + 1, None, len(offsets) - 1)[None], 0)[0]
    curve = left - 2 * peak + right
    shift = np.where(curve < -1e-6, 0.5 * (left - right) / np.where(curve < -1e-6, curve, 1), 0)
    found = base + offsets[index] + np.clip(shift, -0.5, 0.5) * step

    good = (
        (known > 0)
        & (peak > MIN_SCORE)
        & (peak - np.median(volume, axis=0) > 0.15)
        & (ref_var > 12)
        & (index > 0)
        & (index < len(offsets) - 1)
    )
    # A depth that disagrees with the ones round it is a mismatch.
    smooth = cv2.medianBlur(np.where(good, found, 0).astype(np.float32), 5)
    good &= np.abs(found - smooth) < 3 * step
    depth[y0:y1, x0:x1] = np.where(good, found, 0)
    score[y0:y1, x0:x1] = np.where(good, peak, 0)
    return depth, score


def refine(views, K, field, origin, voxel, behind, report):
    """Carve `field` (mm inside the surface, positive) with what the photos agree on. Returns the new field."""
    work, K = prepare(views, K)
    solid = np.argwhere(field > -voxel)
    points = origin + solid * voxel
    target = origin + np.argwhere(field > 0).mean(axis=0) * voxel
    distance = np.median([np.linalg.norm(w["eye"] - target) for w in work])
    step = max(voxel * 0.4, distance / K[0, 0])  # about one pixel
    behind = min(behind, 160 * step)
    limit = 3 * voxel

    total = np.zeros(len(points), np.float32)
    weight = np.zeros(len(points), np.float32)
    seen = np.zeros(len(points), np.uint16)
    measured = 0
    for i, view in enumerate(work):
        prior = render_depth(field, origin, voxel, view, K)
        depth, score = match(work, i, neighbours(work, i, target), prior, K, behind, 2 * voxel, step)
        measured += int((depth > 0).sum())
        local = points @ view["R"].T + view["t"]
        z = local[:, 2]
        u = np.rint(local[:, 0] / z * K[0, 0] + K[0, 2]).astype(np.int64)
        v = np.rint(local[:, 1] / z * K[1, 1] + K[1, 2]).astype(np.int64)
        h, w = depth.shape
        inside = (z > 0) & (u >= 0) & (v >= 0) & (u < w) & (v < h)
        at = np.nonzero(inside)[0]
        d = depth[v[at], u[at]]
        s = score[v[at], u[at]]
        sdf = z[at] - d  # positive: behind the measured surface, so solid
        use = (d > 0) & (sdf > -behind) & (sdf < limit)
        at, sdf, s = at[use], sdf[use], s[use]
        w_ = np.maximum(s - MIN_SCORE, 0.05)
        total[at] += np.clip(sdf, -limit, limit) * w_
        weight[at] += w_
        seen[at] += 1

    use = seen >= 3
    refined = field.copy()
    flat = solid[use]
    values = total[use] / weight[use]
    index = (flat[:, 0], flat[:, 1], flat[:, 2])
    refined[index] = np.minimum(refined[index], values)
    report.extra["stereoPixels"] = measured
    return refined
