"""Photo spheres: overlapping photos from one spot -> a 2:1 equirectangular JPEG.

Matched points come from OpenCV; rotations.py turns them into camera rotations. The picture itself is rendered here, by
looking up every equirectangular pixel in every photo, which handles the wrap at 180 degrees and the poles.

World axes follow OpenCV: x right, y down, z forward.
"""

import cv2
import numpy as np

from .common import PhotoKitError, load_images, shrink, write_jpeg
from .gpano import add_gpano
from .rotations import solve as rotations_solve

BANDS = 5


def photosphere(paths, out_dir, options, report):
    width = int(options.get("width", 4096))
    width = max(512, min(8192, width - width % 64))
    height = width // 2

    loaded = load_images(paths, report)
    if len(loaded) < 3:
        raise PhotoKitError("too-few-photos", "A photo sphere needs at least 3 overlapping photos, usually 20 or more.")
    images = [shrink(image, 2400)[0] for _, image in loaded]
    cameras, indices, disagreement = solve_cameras(images)
    if disagreement > 0.18:
        report.warnings.append(
            "The photos were not all taken from one spot, so edges may double or bend, most on things close by. "
            "Turn the phone about itself, not about your body."
        )
    for i, (name, _) in enumerate(loaded):
        if i in indices:
            report.used.append(name)
        else:
            report.skip(name, "did not match any neighbouring photo")
    images = [images[i] for i in indices]
    report.extra["disagreementDeg"] = round(disagreement, 2)

    gains = exposure_gains(images, cameras)
    picture, covered = render(images, cameras, gains, width, height)

    # Share of the sphere's area (not of the pixels: rows near the poles are smaller).
    weight = np.cos((0.5 - (np.arange(height) + 0.5) / height) * np.pi)
    coverage = float((covered.mean(axis=1) * weight).sum() / weight.sum())
    if coverage < 0.98:
        report.warnings.append(
            f"The photos saw about {coverage:.0%} of the sphere. The rest is black; add photos there, often straight up and down."
        )
    ok, data = cv2.imencode(".jpg", picture, [cv2.IMWRITE_JPEG_QUALITY, 92])
    if not ok:
        raise PhotoKitError("encode-failed", "The result could not be written as a JPEG.")
    (out_dir / "photosphere.jpg").write_bytes(add_gpano(data.tobytes(), width, height))
    report.extra.update(width=width, height=height, coverage=round(coverage, 3))
    return [("photosphere.jpg", "image/jpeg", "equirect")]


def solve_cameras(images):
    """Returns (cameras, indices, disagreement): camera-to-world R and lens for the largest connected set of photos.

    `disagreement` is the median angle, in degrees, by which matched points still miss each other.
    """
    cv2.setRNGSeed(0)
    finder = cv2.SIFT_create(nfeatures=4000)
    work = [shrink(image, 1200) for image in images]
    features = [cv2.detail.computeImageFeatures2(finder, image) for image, _ in work]
    matcher = cv2.detail.BestOf2NearestMatcher_create(False, 0.3)
    pairwise = matcher.apply2(features)
    matcher.collectGarbage()

    indices = largest_component(pairwise, len(images), 1.0)
    if len(indices) < 2:
        raise PhotoKitError("not-enough-overlap", "The photos do not overlap enough. Overlap each with its neighbours by about a third.")

    order = {photo: k for k, photo in enumerate(indices)}
    keypoints = [f.getKeypoints() for f in features]
    centres = [np.array([image.shape[1] / 2, image.shape[0] / 2]) for image, _ in work]
    # Points are measured in full-size pixels from each photo's centre, so one focal length fits all.
    pairs = []
    for info in pairwise:
        a, b = info.src_img_idx, info.dst_img_idx
        if a < b and a in order and b in order and info.confidence > 1.0:
            kept = [m for m, inlier in zip(info.getMatches(), info.getInliers()) if inlier]
            if len(kept) >= 6:
                in_a = (np.array([keypoints[a][m.queryIdx].pt for m in kept]) - centres[a]) / work[a][1]
                in_b = (np.array([keypoints[b][m.trainIdx].pt for m in kept]) - centres[b]) / work[b][1]
                pairs.append((order[a], order[b], in_a, in_b, info.confidence))
    failed = PhotoKitError("cannot-align", "The photos could not be lined up. Turn on the spot, and avoid blank walls.")
    if not pairs:
        raise failed
    long_side = max(max(images[i].shape[:2]) for i in indices)
    guesses = [long_side * k for k in (0.55, 0.65, 0.75, 0.85, 1.0, 1.2, 1.5, 2.0)]
    ok, estimated = cv2.detail_HomographyBasedEstimator().apply(features, pairwise, None)
    if ok:
        guesses.append(float(np.median([estimated[i].focal / work[i][1] for i in indices])))
    rotations, focal, disagreement = rotations_solve(len(indices), pairs, guesses)

    rotations = [np.array(r, dtype=np.float32) for r in rotations]
    rotations = cv2.detail.waveCorrect(rotations, cv2.detail.WAVE_CORRECT_HORIZ)
    rotations = [np.array(r, dtype=np.float64) for r in rotations]
    # Wave correction can come out upside down: camera "down" must agree with world "down".
    if sum(r[1, 1] for r in rotations) < 0:
        flip = np.diag([-1.0, -1.0, 1.0])
        rotations = [flip @ r for r in rotations]
    # Heading: the first used photo looks at the centre column.
    forward = rotations[0][:, 2]
    yaw = np.arctan2(forward[0], forward[2])
    turn = np.array([[np.cos(yaw), 0, -np.sin(yaw)], [0, 1, 0], [np.sin(yaw), 0, np.cos(yaw)]])
    rotations = [turn @ r for r in rotations]

    cameras = [
        dict(f=focal, fy=focal, cx=(images[i].shape[1] - 1) / 2, cy=(images[i].shape[0] - 1) / 2, R=r)
        for r, i in zip(rotations, indices)
    ]
    return cameras, indices, disagreement


def largest_component(pairwise, n, threshold):
    parent = list(range(n))

    def root(i):
        while parent[i] != i:
            parent[i] = parent[parent[i]]
            i = parent[i]
        return i

    for info in pairwise:
        a, b = info.src_img_idx, info.dst_img_idx
        if a >= 0 and b >= 0 and a != b and info.confidence > threshold:
            parent[root(a)] = root(b)
    groups = {}
    for i in range(n):
        groups.setdefault(root(i), []).append(i)
    return max(groups.values(), key=len)


def directions(x0, x1, width, height):
    """Unit view directions for equirectangular columns x0..x1 (may run past either edge: they wrap)."""
    lon = (np.arange(x0, x1, dtype=np.float32) + 0.5) / width * 2 * np.pi - np.pi
    lat = np.pi / 2 - (np.arange(height, dtype=np.float32) + 0.5) / height * np.pi
    lon, lat = np.meshgrid(lon, lat)
    return np.stack([np.cos(lat) * np.sin(lon), -np.sin(lat), np.cos(lat) * np.cos(lon)], axis=-1)


def lookup(image, camera, rays):
    """Sample `image` along `rays`. Returns the colours and a weight that is 0 outside the photo and rises inwards."""
    h, w = image.shape[:2]
    local = rays @ camera["R"].astype(np.float32)  # world -> camera is R transposed
    z = local[..., 2]
    front = z > 0.05
    safe = np.where(front, z, 1.0)
    u = np.where(front, camera["f"] * local[..., 0] / safe + camera["cx"], -1e4).astype(np.float32)
    v = np.where(front, camera["fy"] * local[..., 1] / safe + camera["cy"], -1e4).astype(np.float32)
    u = np.clip(u, -1e4, 1e4)
    v = np.clip(v, -1e4, 1e4)
    colours = cv2.remap(image, u, v, cv2.INTER_LINEAR, borderMode=cv2.BORDER_REPLICATE)
    edge_x = np.minimum(u, w - 1 - u) / (w / 2)
    edge_y = np.minimum(v, h - 1 - v) / (h / 2)
    weight = np.clip(edge_x, 0, 1) * np.clip(edge_y, 0, 1)
    weight[~front] = 0
    return colours, weight.astype(np.float32)


def exposure_gains(images, cameras, width=720):
    """One brightness gain per photo, so that overlaps agree (Brown and Lowe, 2007)."""
    n = len(images)
    rays = directions(0, width, width, width // 2)
    greys, masks = [], []
    for image, camera in zip(images, cameras):
        colours, weight = lookup(image, camera, rays)
        greys.append(cv2.cvtColor(colours, cv2.COLOR_BGR2GRAY).astype(np.float32))
        masks.append(weight > 0)
    a = np.zeros((n, n))
    b = np.zeros(n)
    noise, prior = 10.0, 0.1
    for i in range(n):
        b[i] += 1 / prior**2
        a[i, i] += 1 / prior**2
        for j in range(n):
            if i == j:
                continue
            both = masks[i] & masks[j]
            count = int(both.sum())
            if count < 50:
                continue
            mi, mj = greys[i][both].mean(), greys[j][both].mean()
            a[i, i] += count * (mi / noise) ** 2 / 1000
            a[i, j] -= count * mi * mj / noise**2 / 1000
            a[j, i] -= count * mi * mj / noise**2 / 1000
            a[j, j] += count * (mj / noise) ** 2 / 1000
    return np.clip(np.linalg.solve(a, b), 0.5, 2.0)


def render(images, cameras, gains, width, height):
    """Each pixel goes to the photo that sees it furthest from its border; seams are blended band by band."""
    pad = 2 ** (BANDS + 1)
    rays = directions(-pad, width + pad, width, height)

    best = np.zeros(rays.shape[:2], np.float32)
    owner = np.full(rays.shape[:2], -1, np.int32)
    for i, (image, camera) in enumerate(zip(images, cameras)):
        _, weight = lookup(image, camera, rays)
        take = weight > best
        best[take] = weight[take]
        owner[take] = i

    sums, totals = None, None
    for i, (image, camera) in enumerate(zip(images, cameras)):
        mask = (owner == i).astype(np.float32)
        if not mask.any():
            continue
        colours, _ = lookup(image, camera, rays)
        layer = np.clip(colours.astype(np.float32) * gains[i], 0, 255)
        bands, weights = pyramid(layer, mask)
        if sums is None:
            sums = [band * w[..., None] for band, w in zip(bands, weights)]
            totals = weights
        else:
            for k in range(len(sums)):
                sums[k] += bands[k] * weights[k][..., None]
                totals[k] += weights[k]

    blended = None
    for k in range(len(sums) - 1, -1, -1):
        level = sums[k] / np.maximum(totals[k], 1e-6)[..., None]
        if blended is None:
            blended = level
        else:
            blended = cv2.pyrUp(blended, dstsize=(level.shape[1], level.shape[0])) + level
    blended = np.clip(blended, 0, 255).astype(np.uint8)
    covered = owner >= 0
    blended[~covered] = 0
    return blended[:, pad : pad + width], covered[:, pad : pad + width]


def pyramid(layer, mask):
    """Laplacian bands of the photo and the matching Gaussian levels of its mask."""
    gaussians, weights = [layer], [mask]
    for _ in range(BANDS):
        gaussians.append(cv2.pyrDown(gaussians[-1]))
        weights.append(cv2.pyrDown(weights[-1]))
    bands = []
    for k in range(BANDS):
        up = cv2.pyrUp(gaussians[k + 1], dstsize=(gaussians[k].shape[1], gaussians[k].shape[0]))
        bands.append(gaussians[k] - up)
    bands.append(gaussians[-1])
    return bands, weights
