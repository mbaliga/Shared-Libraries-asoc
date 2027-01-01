"""A field on a grid -> a closed triangle mesh, and the two file formats the apps read."""

import json
import struct

import numpy as np

# Each cube is split into the same six tetrahedra around its 0-7 diagonal, so neighbouring cubes agree on faces
# and the surface has no cracks. Corner k sits at offset (k&1, k>>1&1, k>>2&1) in (x, y, z).
_TETS = [(0, 1, 3, 7), (0, 3, 2, 7), (0, 2, 6, 7), (0, 6, 4, 7), (0, 4, 5, 7), (0, 5, 1, 7)]


def march(field, origin, spacing):
    """Surface where `field` (indexed [x, y, z]) crosses zero; positive is inside. Returns (vertices, faces)."""
    field = np.pad(field.astype(np.float32), 1, constant_values=-spacing)
    field[field == 0] = -1e-4
    nx, ny, nz = field.shape
    inside = field > 0
    count = np.zeros((nx - 1, ny - 1, nz - 1), np.uint8)
    for k in range(8):
        dx, dy, dz = k & 1, k >> 1 & 1, k >> 2 & 1
        count += inside[dx : nx - 1 + dx, dy : ny - 1 + dy, dz : nz - 1 + dz]
    cx, cy, cz = np.nonzero((count > 0) & (count < 8))
    if not len(cx):
        return np.zeros((0, 3)), np.zeros((0, 3), np.int64)
    corner = np.stack(
        [np.ravel_multi_index((cx + (k & 1), cy + (k >> 1 & 1), cz + (k >> 2 & 1)), field.shape) for k in range(8)], axis=1
    )
    flat = field.ravel()

    triangles = []  # each: (n, 3, 2) grid-point index pairs, one pair per triangle corner
    insides = []  # a grid point on the inside, to orient each triangle
    for tet in _TETS:
        ids = corner[:, tet]
        sign = flat[ids] > 0
        total = sign.sum(axis=1)
        order = np.argsort(~sign, axis=1, kind="stable")  # inside corners first
        ids = np.take_along_axis(ids, order, axis=1)
        a, b, c, d = ids[:, 0], ids[:, 1], ids[:, 2], ids[:, 3]
        for m, edges, ref in (
            (total == 1, [[(a, b), (a, c), (a, d)]], a),
            (total == 3, [[(a, d), (b, d), (c, d)]], a),
            (total == 2, [[(a, c), (a, d), (b, d)], [(a, c), (b, d), (b, c)]], a),
        ):
            for tri in edges:
                triangles.append(np.stack([np.stack([p[m], q[m]], axis=1) for p, q in tri], axis=1))
                insides.append(ref[m])
    pairs = np.concatenate(triangles).reshape(-1, 2)
    inner = np.concatenate(insides)

    low, high = pairs.min(axis=1), pairs.max(axis=1)
    keys, faces = np.unique(low.astype(np.int64) * flat.size + high, return_inverse=True)
    low, high = keys // flat.size, keys % flat.size
    p0 = np.stack(np.unravel_index(low, field.shape), axis=1).astype(np.float64)
    p1 = np.stack(np.unravel_index(high, field.shape), axis=1).astype(np.float64)
    v0, v1 = flat[low].astype(np.float64), flat[high].astype(np.float64)
    t = np.clip(v0 / (v0 - v1), 0.02, 0.98)
    vertices = np.asarray(origin) + (p0 + (p1 - p0) * t[:, None] - 1) * spacing
    faces = faces.reshape(-1, 3)

    # Outward means away from the inside corner.
    ref = np.asarray(origin) + (np.stack(np.unravel_index(inner, field.shape), axis=1) - 1) * spacing
    tri = vertices[faces]
    normal = np.cross(tri[:, 1] - tri[:, 0], tri[:, 2] - tri[:, 0])
    backwards = np.einsum("ij,ij->i", normal, tri[:, 0] - ref) < 0
    faces[backwards] = faces[backwards][:, [0, 2, 1]]
    return vertices, faces


def largest_part(vertices, faces):
    """Keep the connected piece with the most triangles; stray blobs come from background that leaked in."""
    label = np.arange(len(vertices))
    while True:
        low = label[faces].min(axis=1)
        new = label.copy()
        for k in range(3):
            np.minimum.at(new, faces[:, k], low)
        new = new[new]
        if np.array_equal(new, label):
            break
        label = new
    face_label = label[faces[:, 0]]
    values, counts = np.unique(face_label, return_counts=True)
    keep = faces[face_label == values[counts.argmax()]]
    used, keep = np.unique(keep, return_inverse=True)
    return vertices[used], keep.reshape(-1, 3), len(values)


def smooth(vertices, faces, rounds=6):
    """Taubin smoothing: removes the voxel steps without shrinking the shape."""
    edges = np.concatenate([faces[:, [0, 1]], faces[:, [1, 2]], faces[:, [2, 0]]])
    edges = np.concatenate([edges, edges[:, ::-1]])
    degree = np.bincount(edges[:, 0], minlength=len(vertices)).astype(np.float64)[:, None]
    for _ in range(rounds):
        for step in (0.5, -0.53):
            total = np.stack([np.bincount(edges[:, 0], vertices[edges[:, 1], k], len(vertices)) for k in range(3)], axis=1)
            vertices = vertices + step * (total / degree - vertices)
    return vertices


def volume(vertices, faces):
    tri = vertices[faces]
    return float(np.einsum("ij,ij->i", tri[:, 0], np.cross(tri[:, 1], tri[:, 2])).sum() / 6)


def normals(vertices, faces):
    tri = vertices[faces]
    face_normal = np.cross(tri[:, 1] - tri[:, 0], tri[:, 2] - tri[:, 0])
    total = np.zeros_like(vertices)
    for k in range(3):
        np.add.at(total, faces[:, k], face_normal)
    return total / np.maximum(np.linalg.norm(total, axis=1, keepdims=True), 1e-9)


def stl(vertices, faces):
    """Binary STL, millimetres, Z up."""
    tri = vertices[faces].astype(np.float32)
    normal = np.cross(tri[:, 1] - tri[:, 0], tri[:, 2] - tri[:, 0])
    normal /= np.maximum(np.linalg.norm(normal, axis=1, keepdims=True), 1e-9)
    record = np.zeros(len(faces), dtype=[("n", "<f4", 3), ("v", "<f4", (3, 3)), ("a", "<u2")])
    record["n"], record["v"] = normal, tri
    return b"photo-kit STL, millimetres".ljust(80, b" ") + struct.pack("<I", len(faces)) + record.tobytes()


def glb(vertices, faces, colours):
    """glTF 2.0 binary, metres, Y up, vertex colours (sRGB bytes in, stored linear as glTF expects)."""

    def y_up(v):
        return np.stack([v[:, 0], v[:, 2], -v[:, 1]], axis=1)

    position = (y_up(vertices) / 1000).astype(np.float32)
    normal = y_up(normals(vertices, faces)).astype(np.float32)
    c = colours.astype(np.float32) / 255
    linear = np.where(c <= 0.04045, c / 12.92, ((c + 0.055) / 1.055) ** 2.4)
    colour = np.concatenate([np.round(linear * 65535), np.full((len(c), 1), 65535)], axis=1).astype(np.uint16)
    index = faces.astype(np.uint32).ravel()

    blobs = [position.tobytes(), normal.tobytes(), colour.tobytes(), index.tobytes()]
    views, offset = [], 0
    for blob, target in zip(blobs, (34962, 34962, 34962, 34963)):
        views.append({"buffer": 0, "byteOffset": offset, "byteLength": len(blob), "target": target})
        offset += len(blob)
    document = {
        "asset": {"version": "2.0", "generator": "asoc photo-kit"},
        "scene": 0,
        "scenes": [{"nodes": [0]}],
        "nodes": [{"mesh": 0, "name": "object"}],
        "meshes": [{"primitives": [{"attributes": {"POSITION": 0, "NORMAL": 1, "COLOR_0": 2}, "indices": 3, "material": 0}]}],
        "materials": [{"pbrMetallicRoughness": {"metallicFactor": 0.0, "roughnessFactor": 0.9}}],
        "accessors": [
            {"bufferView": 0, "componentType": 5126, "count": len(position), "type": "VEC3",
             "min": position.min(axis=0).tolist(), "max": position.max(axis=0).tolist()},
            {"bufferView": 1, "componentType": 5126, "count": len(normal), "type": "VEC3"},
            {"bufferView": 2, "componentType": 5123, "normalized": True, "count": len(colour), "type": "VEC4"},
            {"bufferView": 3, "componentType": 5125, "count": len(index), "type": "SCALAR"},
        ],
        "bufferViews": views,
        "buffers": [{"byteLength": offset}],
    }
    body = b"".join(blobs)
    text = json.dumps(document, separators=(",", ":")).encode()
    text += b" " * (-len(text) % 4)
    body += b"\x00" * (-len(body) % 4)
    total = 12 + 8 + len(text) + 8 + len(body)
    return (
        struct.pack("<4sII", b"glTF", 2, total)
        + struct.pack("<I4s", len(text), b"JSON") + text
        + struct.pack("<I4s", len(body), b"BIN\x00") + body
    )
