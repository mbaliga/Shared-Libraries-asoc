"""Made-up scenes with known answers. Nothing here is a real photo, so the repo holds no one's pictures."""

import cv2
import numpy as np

from photokit import mat as matlib

# ---------------------------------------------------------------- a room, for panoramas and photo spheres

ROOM_HALF = np.array([2.6, 1.4, 2.0])  # half width, half height, half depth (metres); y is down


def _wall(seed, size=1600):
    """A busy flat texture: tinted ground, grid, posters and small marks, so there is always something to match."""
    rng = np.random.default_rng(seed)
    base = rng.integers(90, 200, 3)
    wall = np.full((size, size, 3), base, np.uint8)
    noise = cv2.resize(rng.integers(-18, 19, (size // 8, size // 8)).astype(np.float32), (size, size))
    wall = np.clip(wall.astype(np.float32) + noise[..., None], 0, 255).astype(np.uint8)
    for x in range(0, size, 200):
        cv2.line(wall, (x, 0), (x, size), (int(base[0]) // 2,) * 3, 3)
    for _ in range(140):
        x, y = rng.integers(0, size - 60, 2)
        w, h = rng.integers(20, 180, 2)
        colour = tuple(int(c) for c in rng.integers(0, 255, 3))
        kind = rng.integers(0, 4)
        if kind == 0:
            cv2.rectangle(wall, (int(x), int(y)), (int(x + w), int(y + h)), colour, -1)
        elif kind == 1:
            cv2.circle(wall, (int(x), int(y)), int(min(w, h) // 2), colour, -1)
        elif kind == 2:
            points = (rng.integers(0, 120, (5, 2)) + [x, y]).astype(np.int32)
            cv2.fillPoly(wall, [points], colour)
        else:
            text = "".join(chr(c) for c in rng.integers(65, 91, 5))
            cv2.putText(wall, text, (int(x), int(y) + 40), cv2.FONT_HERSHEY_DUPLEX, float(rng.uniform(0.8, 2.2)), colour, 3)
    return wall


_WALLS = None


def room_colours(rays):
    """Colour seen from the room's centre along each ray (HxWx3, world axes)."""
    global _WALLS
    if _WALLS is None:
        _WALLS = [_wall(seed) for seed in range(6)]
    rays = rays.astype(np.float32)
    with np.errstate(divide="ignore"):
        t = ROOM_HALF.astype(np.float32) / np.maximum(np.abs(rays), 1e-6)
    axis = np.argmin(t, axis=-1)
    distance = np.take_along_axis(t, axis[..., None], axis=-1)[..., 0]
    hit = rays * distance[..., None] / ROOM_HALF.astype(np.float32)  # -1..1 on the hit face
    out = np.zeros(rays.shape, np.uint8)
    for a in range(3):
        for side, sign in enumerate((-1, 1)):
            face = (axis == a) & (np.sign(rays[..., a]) == sign)
            if not face.any():
                continue
            u, v = [k for k in range(3) if k != a]
            texture = _WALLS[a * 2 + side]
            size = texture.shape[0]
            mapx = ((hit[..., u] + 1) / 2 * (size - 1)).astype(np.float32)
            mapy = ((hit[..., v] + 1) / 2 * (size - 1)).astype(np.float32)
            sampled = cv2.remap(texture, mapx, mapy, cv2.INTER_LINEAR, borderMode=cv2.BORDER_REPLICATE)
            out[face] = sampled[face]
    return out


def rotation(yaw, pitch, roll=0.0):
    """Camera-to-world for a camera turned `yaw` right, tilted `pitch` up (degrees)."""
    y, p, r = np.radians([yaw, pitch, roll])
    ry = np.array([[np.cos(y), 0, np.sin(y)], [0, 1, 0], [-np.sin(y), 0, np.cos(y)]])
    rx = np.array([[1, 0, 0], [0, np.cos(p), -np.sin(p)], [0, np.sin(p), np.cos(p)]])
    rz = np.array([[np.cos(r), -np.sin(r), 0], [np.sin(r), np.cos(r), 0], [0, 0, 1]])
    return ry @ rx @ rz


def room_photo(yaw, pitch, roll=0.0, width=1200, height=900, hfov=75.0, gain=1.0, seed=0, radius=0.0):
    """`radius` (m) holds the camera that far in front of a turning body, as a hand does."""
    f = width / 2 / np.tan(np.radians(hfov) / 2)
    u, v = np.meshgrid(np.arange(width), np.arange(height))
    rays = np.stack([(u - width / 2 + 0.5) / f, (v - height / 2 + 0.5) / f, np.ones_like(u, np.float64)], axis=-1)
    rays /= np.linalg.norm(rays, axis=-1, keepdims=True)
    rays = rays @ rotation(yaw, pitch, roll).T
    if radius:
        eye = rotation(yaw, 0) @ np.array([0.0, 0.0, radius])
        reach = ((ROOM_HALF * np.sign(rays) - eye) / np.where(rays == 0, 1e-9, rays)).min(axis=-1)
        hit = eye + rays * reach[..., None]
        rays = hit / np.linalg.norm(hit, axis=-1, keepdims=True)
    image = room_colours(rays).astype(np.float32) * gain
    image += np.random.default_rng(seed).normal(0, 1.5, image.shape)
    return np.clip(image, 0, 255).astype(np.uint8)


def sphere_shots():
    """(yaw, pitch) for a full sphere: a level ring, a ring up, a ring down, straight up and straight down."""
    shots = [(i * 30, 0) for i in range(12)]
    shots += [(i * 45 + 10, 40) for i in range(8)]
    shots += [(i * 45 + 20, -40) for i in range(8)]
    shots += [(0, 82), (0, -82)]
    return shots


def write_sphere_photos(folder, shots=None, **kw):
    paths = []
    rng = np.random.default_rng(1)
    for i, (yaw, pitch) in enumerate(shots or sphere_shots()):
        jitter = rng.uniform(-2.5, 2.5, 3)
        image = room_photo(yaw + jitter[0], pitch + jitter[1], jitter[2], gain=float(rng.uniform(0.85, 1.15)), seed=i, **kw)
        path = folder / f"{i:03d}.jpg"
        cv2.imwrite(str(path), image, [cv2.IMWRITE_JPEG_QUALITY, 92])
        paths.append(path)
    return paths


# ---------------------------------------------------------------- an object on the mat

# A made-up gadget with known sizes (mm): a 70 x 44 x 24 box with a 26 wide, 30 tall knob on it.
BOX = (np.array([0.0, 0.0, 12.0]), np.array([35.0, 22.0, 12.0]))
KNOB_XY, KNOB_R, KNOB_TOP = np.array([14.0, 0.0]), 13.0, 54.0
# A round pocket sunk into the top of the box: no outline can show it.
POCKET_XY, POCKET_R, POCKET_FLOOR = np.array([-17.0, 0.0]), 12.0, 10.0
TRUE_DIMENSIONS = (70.0, 44.0, 54.0)
TRUE_VOLUME = 70 * 44 * 24 + np.pi * 13**2 * 30 - np.pi * 12**2 * 14


def value_noise(p, cell, seed):
    """Smooth random blotches in space, -1..1, about `cell` units across. They never repeat within a scene."""
    lattice = np.random.default_rng(seed).uniform(-1, 1, 1 << 20)
    q = p / cell
    base = np.floor(q).astype(np.int64)
    t = q - base
    t = t * t * (3 - 2 * t)
    out = 0
    for corner in range(8):
        d = np.array([corner & 1, corner >> 1 & 1, corner >> 2 & 1])
        i = base + d
        mixed = (i[..., 0] * 73856093) ^ (i[..., 1] * 19349663) ^ (i[..., 2] * 83492791)
        weight = np.prod(np.where(d, t, 1 - t), axis=-1)
        out = out + weight * lattice[mixed & (len(lattice) - 1)]
    return out


def _gadget(p):
    q = np.abs(p - BOX[0]) - BOX[1]
    box = np.linalg.norm(np.maximum(q, 0), axis=-1) + np.minimum(q.max(axis=-1), 0)
    pocket = np.maximum(np.linalg.norm(p[..., :2] - POCKET_XY, axis=-1) - POCKET_R, POCKET_FLOOR - p[..., 2])
    box = np.maximum(box, -pocket)
    r = np.linalg.norm(p[..., :2] - KNOB_XY, axis=-1) - KNOB_R
    z = np.abs(p[..., 2] - (24 + KNOB_TOP) / 2) - (KNOB_TOP - 24) / 2
    knob = np.linalg.norm(np.maximum(np.stack([r, z], -1), 0), axis=-1) + np.minimum(np.maximum(r, z), 0)
    return box, knob


def mat_photo(azimuth, elevation, distance=430.0, paper="a4", width=1600, height=1200, seed=0, with_object=True, with_mat=True):
    """A perspective photo of the gadget standing on the mat on a plain grey table, or with no mat on a busy one."""
    az, el = np.radians([azimuth, elevation])
    eye = distance * np.array([np.cos(el) * np.sin(az), -np.cos(el) * np.cos(az), np.sin(el)])
    target = np.array([0.0, 0.0, 15.0])
    forward = (target - eye) / np.linalg.norm(target - eye)
    right = np.cross(forward, [0, 0, 1])
    right /= np.linalg.norm(right)
    down = np.cross(forward, right)
    f = 1500.0 * width / 1600
    u, v = np.meshgrid(np.arange(width), np.arange(height))
    rays = (u - (width - 1) / 2)[..., None] / f * right + (v - (height - 1) / 2)[..., None] / f * down + forward
    rays /= np.linalg.norm(rays, axis=-1, keepdims=True)

    rng = np.random.default_rng(seed)
    image = np.zeros((height, width, 3))
    image[:] = (150, 155, 160)  # table, BGR
    if not with_mat:
        with np.errstate(divide="ignore", invalid="ignore"):
            reach = -eye[2] / rays[..., 2]
        floor = eye + rays * np.where(reach > 0, reach, 0)[..., None]
        near = (reach > 0) & (np.linalg.norm(floor[..., :2], axis=-1) < 900)
        grain = value_noise(floor[near] * [1, 6, 1], 24, 11) * 22 + value_noise(floor[near], 4, 12) * 28
        image[near] = np.array([120, 160, 190]) + grain[:, None]
    # the mat
    page_w, page_h = matlib.PAPERS[paper]
    raster = matlib.raster(paper, 8)
    with np.errstate(divide="ignore", invalid="ignore"):
        t = -eye[2] / rays[..., 2]
    hit = eye + rays * np.where(t > 0, t, 0)[..., None]
    on_page = (t > 0) & (np.abs(hit[..., 0]) < page_w / 2) & (np.abs(hit[..., 1]) < page_h / 2)
    mapx = ((hit[..., 0] + page_w / 2) * 8 - 0.5).astype(np.float32)
    mapy = ((page_h / 2 - hit[..., 1]) * 8 - 0.5).astype(np.float32)
    ink = cv2.remap(raster, mapx, mapy, cv2.INTER_LINEAR, borderMode=cv2.BORDER_REPLICATE)
    if with_mat:
        image[on_page] = (ink[on_page] * 0.86 + 20)[:, None]

    if with_object:
        depth = np.full(rays.shape[:2], distance - 120.0)
        # Only rays passing near the gadget are worth marching.
        centre = np.array([0.0, 0.0, 27.0]) - eye
        live = np.linalg.norm(np.cross(rays, centre), axis=-1) < 55
        found = np.zeros(rays.shape[:2], bool)
        for _ in range(80):
            index = np.nonzero(live)
            p = eye + rays[index] * depth[index][:, None]
            d = np.minimum(*_gadget(p))
            depth[index] += d
            hit_now = d < 0.05
            far = depth[index] > distance + 150
            found[index[0][hit_now], index[1][hit_now]] = True
            stop = hit_now | far
            live[index[0][stop], index[1][stop]] = False
            if not live.any():
                break
        index = np.nonzero(found)
        p = eye + rays[index] * depth[index][:, None]
        box, knob = _gadget(p)
        n = np.stack([np.minimum(*_gadget(p + e)) - np.minimum(*_gadget(p - e)) for e in np.eye(3) * 0.1], axis=-1)
        n /= np.linalg.norm(n, axis=-1, keepdims=True)
        light = np.array([0.3, -0.5, 0.8]) / np.linalg.norm([0.3, -0.5, 0.8])
        shade = 0.55 + 0.45 * np.clip(n @ light, 0, 1)
        colour = np.where((knob < box)[:, None], [40, 150, 235], [150, 90, 40])  # orange knob, blue box (BGR)
        speckle = value_noise(p, 2.2, 21) * 34 + value_noise(p, 7.0, 22) * 22
        image[index] = colour * shade[:, None] + speckle[:, None]

    image = cv2.GaussianBlur(image, (3, 3), 0.6)
    image += rng.normal(0, 1.5, image.shape)
    return np.clip(image, 0, 255).astype(np.uint8)


def mat_shots(low=12, middle=12, high=6):
    """Three rings around the object as (azimuth, elevation): low, middle and high."""
    rings = ((low, 20, 0.0), (middle, 45, 0.5), (high, 70, 0.0))
    return [((i + offset) * 360 / count, elevation) for count, elevation, offset in rings for i in range(count)]


def write_mat_photos(folder, paper="a4", shots=None, **kw):
    paths = []
    shots = shots or mat_shots()
    for i, (azimuth, elevation) in enumerate(shots):
        path = folder / f"{i:03d}.jpg"
        cv2.imwrite(str(path), mat_photo(azimuth, elevation, paper=paper, seed=i, **kw), [cv2.IMWRITE_JPEG_QUALITY, 92])
        paths.append(path)
    return paths


# ---------------------------------------------------------------- a walk-around scan of the same room


def write_scan(folder, shots=None, width=640, height=480, hfov=70.0, noise=0.01):
    """Photo, depth and pose per frame, as an AR phone would give them. World is Y up; the room is centred."""
    f = width / 2 / np.tan(np.radians(hfov) / 2)
    cx, cy = (width - 1) / 2, (height - 1) / 2
    shots = shots or [(yaw, pitch, (0.6 * np.sin(np.radians(yaw)), 0.4 * np.cos(np.radians(yaw)))) for yaw in range(0, 360, 30) for pitch in (-40, 0, 40)]
    rng = np.random.default_rng(3)
    paths = []
    u, v = np.meshgrid(np.arange(width), np.arange(height))
    local = np.stack([(u - cx) / f, (v - cy) / f, np.ones_like(u, np.float64)], axis=-1)  # depth 1 along the view axis
    for i, (yaw, pitch, (x, z)) in enumerate(shots):
        r = rotation(yaw, pitch)  # lens -> the room's y-down axes
        eye = np.array([x, 0.0, z])
        rays = local @ r.T
        with np.errstate(divide="ignore"):
            t = (ROOM_HALF * np.sign(rays) - eye) / np.where(rays == 0, 1e-9, rays)
        depth = t.min(axis=-1)
        hit = eye + rays * depth[..., None]
        image = room_colours(hit / np.linalg.norm(hit, axis=-1, keepdims=True))
        depth = depth + rng.normal(0, noise, depth.shape)
        flip = np.diag([1.0, -1.0, -1.0])  # room axes (y down) -> world (y up)
        matrix = np.eye(4)
        matrix[:3, :3] = flip @ r @ flip  # camera (y up, -z forward) -> world
        matrix[:3, 3] = flip @ eye
        stem = folder / f"{i:04d}"
        cv2.imwrite(f"{stem}.jpg", image)
        cv2.imwrite(f"{stem}.depth.png", np.round(depth * 1000).astype(np.uint16))
        pose = '{"K": [%r, %r, %r, %r], "cameraToWorld": %s}' % (float(f), float(f), cx, cy, [float(a) for a in matrix.ravel()])
        (folder / f"{i:04d}.pose.json").write_text(pose)
        paths += [folder / f"{i:04d}.jpg", folder / f"{i:04d}.depth.png", folder / f"{i:04d}.pose.json"]
    return paths
