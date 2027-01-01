"""The printed marker mat: where the object stands, and how each photo's viewpoint is found.

Mat coordinates are millimetres: origin at the centre of the page, x right, y towards the top of the page,
z up out of the page.
"""

import cv2
import numpy as np

PAPERS = {"a4": (210.0, 297.0), "a3": (297.0, 420.0)}
MARKER_MM = {"a4": 28.0, "a3": 40.0}
MARGIN_MM = 8.0
DICTIONARY = cv2.aruco.DICT_4X4_50
CELLS = 6  # 4x4 bits plus a one-cell black border


def layout(paper):
    """{marker id: 4x3 array of its corners, in OpenCV's order: top-left, top-right, bottom-right, bottom-left}."""
    width, height = PAPERS[paper]
    size = MARKER_MM[paper]
    xs = np.linspace(-width / 2 + MARGIN_MM, width / 2 - MARGIN_MM - size, 4)
    ys = np.linspace(height / 2 - MARGIN_MM, -height / 2 + MARGIN_MM + size, 5)
    spots = [(x, ys[0]) for x in xs]  # top row
    spots += [(xs[-1], y) for y in ys[1:-1]]  # right column
    spots += [(x, ys[-1]) for x in xs[::-1]]  # bottom row
    spots += [(xs[0], y) for y in ys[-2:0:-1]]  # left column
    return {
        i: np.array([[x, y, 0], [x + size, y, 0], [x + size, y - size, 0], [x, y - size, 0]], np.float64)
        for i, (x, y) in enumerate(spots)
    }


def clear_area(paper):
    """Half-width and half-depth (mm) of the bare middle of the mat, where the object goes."""
    width, height = PAPERS[paper]
    inset = MARGIN_MM + MARKER_MM[paper] + 2.0
    return width / 2 - inset, height / 2 - inset


def bits(marker_id):
    """CELLS x CELLS array, True where black."""
    dictionary = cv2.aruco.getPredefinedDictionary(DICTIONARY)
    return cv2.aruco.generateImageMarker(dictionary, marker_id, CELLS) < 128


def svg(paper):
    width, height = PAPERS[paper]
    size = MARKER_MM[paper]
    cell = size / CELLS
    parts = [
        f'<svg xmlns="http://www.w3.org/2000/svg" width="{width}mm" height="{height}mm" viewBox="0 0 {width} {height}">',
        f'<rect width="{width}" height="{height}" fill="#fff"/>',
    ]
    for marker_id, corners in layout(paper).items():
        left, top = corners[0][0] + width / 2, height / 2 - corners[0][1]
        for row, col in zip(*np.nonzero(bits(marker_id))):
            parts.append(
                f'<rect x="{left + col * cell:.3f}" y="{top + row * cell:.3f}" width="{cell + 0.02:.3f}" height="{cell + 0.02:.3f}" fill="#000"/>'
            )
    y = height - 4.0
    parts.append(f'<rect x="{width / 2 - 25}" y="{y}" width="50" height="0.6" fill="#000"/>')
    parts.append(
        f'<text x="{width / 2}" y="{y - 1.2}" font-family="sans-serif" font-size="3" text-anchor="middle">'
        f"50 mm - print at 100% and check with a ruler ({paper.upper()})</text>"
    )
    parts.append("</svg>")
    return "".join(parts)


def raster(paper, px_per_mm=5):
    """The mat as a grey image, page top first. Used by the silhouette step and by the tests."""
    width, height = PAPERS[paper]
    image = np.full((round(height * px_per_mm), round(width * px_per_mm)), 255, np.uint8)
    size = MARKER_MM[paper]
    side = round(size * px_per_mm)
    for marker_id, corners in layout(paper).items():
        left = round((corners[0][0] + width / 2) * px_per_mm)
        top = round((height / 2 - corners[0][1]) * px_per_mm)
        marker = np.where(bits(marker_id), 0, 255).astype(np.uint8)
        image[top : top + side, left : left + side] = cv2.resize(marker, (side, side), interpolation=cv2.INTER_NEAREST)
    return image


def detect(gray):
    """[(id, 4x2 corners)] for the markers visible in one photo."""
    params = cv2.aruco.DetectorParameters()
    params.cornerRefinementMethod = cv2.aruco.CORNER_REFINE_SUBPIX
    detector = cv2.aruco.ArucoDetector(cv2.aruco.getPredefinedDictionary(DICTIONARY), params)
    corners, ids, _ = detector.detectMarkers(gray)
    if ids is None:
        return []
    return [(int(i), c.reshape(4, 2)) for i, c in zip(ids.ravel(), corners)]
