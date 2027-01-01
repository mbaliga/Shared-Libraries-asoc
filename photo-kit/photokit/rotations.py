"""Camera rotations and one shared focal length from matched points, tolerant of a handheld turn.

OpenCV's ray bundle adjuster gives each photo its own focal length and treats every match alike. A phone turned by
hand moves as it turns, so some matches disagree (parallax), and that adjuster can then bend whole photos. Here all
photos share one lens, and matches that disagree are weighted down.
"""

import numpy as np

# Robust-loss widths, degrees: start forgiving, finish strict.
SCALES = (6.0, 3.0, 1.5, 0.8, 0.4)


def bearings(points, f):
    rays = np.column_stack([points / f, np.ones(len(points))])
    return rays / np.linalg.norm(rays, axis=1, keepdims=True)


def exp(w):
    angle = np.linalg.norm(w)
    if angle < 1e-12:
        return np.eye(3)
    x, y, z = w / angle
    k = np.array([[0, -z, y], [z, 0, -x], [-y, x, 0]])
    return np.eye(3) + np.sin(angle) * k + (1 - np.cos(angle)) * k @ k


def skew(v):
    out = np.zeros((len(v), 3, 3))
    out[:, 0, 1], out[:, 0, 2], out[:, 1, 2] = -v[:, 2], v[:, 1], -v[:, 0]
    return out - out.transpose(0, 2, 1)


def align(a, b):
    """The rotation taking directions b onto directions a, ignoring the matches that disagree."""
    weight = np.ones(len(a))
    for scale in (8.0, 4.0, 2.0, 1.0):
        u, _, vt = np.linalg.svd((a * weight[:, None]).T @ b)
        rotation = u @ np.diag([1, 1, np.linalg.det(u @ vt)]) @ vt
        error = np.degrees(np.linalg.norm(a - b @ rotation.T, axis=1))
        weight = 1 / (1 + (error / scale) ** 2)
    return rotation


def initial(n, pairs, f):
    """Chain the best-matched pairs outwards from the first photo."""
    rotations = [None] * n
    rotations[0] = np.eye(3)
    for _ in range(n - 1):
        options = [p for p in pairs if (rotations[p[0]] is None) != (rotations[p[1]] is None)]
        if not options:
            break
        i, j, a, b, _ = max(options, key=lambda p: p[4])
        turn = align(bearings(a, f), bearings(b, f))  # camera j -> camera i
        if rotations[j] is None:
            rotations[j] = rotations[i] @ turn
        else:
            rotations[i] = rotations[j] @ turn.T
    return [r if r is not None else np.eye(3) for r in rotations]


def residuals(pairs, rotations, f):
    return [bearings(a, f) @ rotations[i].T - bearings(b, f) @ rotations[j].T for i, j, a, b, _ in pairs]


def cost(errors, scale):
    return sum(np.log1p((np.degrees(np.linalg.norm(e, axis=1)) / scale) ** 2).sum() for e in errors)


def solve(n, pairs, guesses):
    """pairs: (i, j, points in i, points in j, confidence), points measured from each photo's centre.

    Returns (rotations camera-to-world, focal, median disagreement in degrees).
    """
    # The starting focal length that explains the matches best.
    starts = []
    for f in guesses:
        rotations = initial(n, pairs, f)
        starts.append((cost(residuals(pairs, rotations, f), 2.0), f, rotations))
    _, f, rotations = min(starts, key=lambda s: s[0])

    size = 3 * n + 1
    for scale in SCALES:
        damping = 1e-3
        for _ in range(12):
            errors = residuals(pairs, rotations, f)
            normal, gradient = np.zeros((size, size)), np.zeros(size)
            for (i, j, a, b, _), error in zip(pairs, errors):
                weight = 1 / (1 + (np.degrees(np.linalg.norm(error, axis=1)) / scale) ** 2)
                in_i, in_j = bearings(a, f) @ rotations[i].T, bearings(b, f) @ rotations[j].T
                step = 1e-4
                by_focal = (
                    (bearings(a, f * np.exp(step)) @ rotations[i].T - bearings(b, f * np.exp(step)) @ rotations[j].T) - error
                ) / step
                jacobian = np.concatenate([-skew(in_i), skew(in_j), by_focal[:, :, None]], axis=2)
                where = np.r_[3 * i : 3 * i + 3, 3 * j : 3 * j + 3, 3 * n]
                normal[np.ix_(where, where)] += np.einsum("m,mki,mkj->ij", weight, jacobian, jacobian)
                gradient[where] += np.einsum("m,mki,mk->i", weight, jacobian, error)
            normal[:3] = 0  # the first photo stays put
            normal[:, :3] = 0
            gradient[:3] = 0
            normal[:3, :3] = np.eye(3)
            delta = -np.linalg.solve(normal + damping * np.diag(np.diag(normal) + 1e-9), gradient)
            trial = [exp(delta[3 * k : 3 * k + 3]) @ r for k, r in enumerate(rotations)]
            trial_f = f * float(np.exp(np.clip(delta[-1], -0.2, 0.2)))
            if cost(residuals(pairs, trial, trial_f), scale) < cost(errors, scale):
                rotations, f, damping = trial, trial_f, damping / 4
                if np.abs(delta).max() < 1e-6:
                    break
            else:
                damping *= 8

    distance = np.concatenate([np.linalg.norm(e, axis=1) for e in residuals(pairs, rotations, f)])
    return rotations, f, float(np.degrees(np.median(distance)))
