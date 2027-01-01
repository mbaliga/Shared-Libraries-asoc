"""The printed marker mat: where the object stands, and how each photo's viewpoint is found.

Mat coordinates are millimetres: origin at the centre of the page, x right, y towards the top of the page,
z up out of the page.
"""

import cv2
import numpy as np

PAPERS = {"a4": (210.0, 297.0), "a3": (297.0, 420.0)}
MARKER_MM = {"a4": 28.0, "a3": 40.0}
# Home printers leave a blank border, widest at the foot of the page, so everything printed stays well inside it.
MARGIN_MM = 12.0
FOOT_MM = 20.0
LINE_MM = 100.0  # the check line; people measure it to tell us how large the print really came out
DICTIONARY = cv2.aruco.DICT_4X4_50
CELLS = 6  # 4x4 bits plus a one-cell black border


def layout(paper):
    """{marker id: 4x3 array of its corners, in OpenCV's order: top-left, top-right, bottom-right, bottom-left}."""
    width, height = PAPERS[paper]
    size = MARKER_MM[paper]
    xs = np.linspace(-width / 2 + MARGIN_MM, width / 2 - MARGIN_MM - size, 4)
    ys = np.linspace(height / 2 - MARGIN_MM, -height / 2 + FOOT_MM + size, 5)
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
    size = MARKER_MM[paper]
    return width / 2 - MARGIN_MM - size - 2.0, height / 2 - FOOT_MM - size - 2.0


def bits(marker_id):
    """CELLS x CELLS array, True where black."""
    dictionary = cv2.aruco.getPredefinedDictionary(DICTIONARY)
    return cv2.aruco.generateImageMarker(dictionary, marker_id, CELLS) < 128


def _ink(paper):
    """What gets printed: black rectangles (x, y, width, height) in mm from the top left, and the line's caption."""
    width, height = PAPERS[paper]
    cell = MARKER_MM[paper] / CELLS
    rects = []
    for marker_id, corners in layout(paper).items():
        left, top = corners[0][0] + width / 2, height / 2 - corners[0][1]
        for row, col in zip(*np.nonzero(bits(marker_id))):
            rects.append((left + col * cell, top + row * cell, cell + 0.02, cell + 0.02))
    start, y = (width - LINE_MM) / 2, height - 12.0
    rects.append((start, y, LINE_MM, 0.5))
    rects += [(x, y - 1.5, 0.4, 3.5) for x in (start, start + LINE_MM - 0.4)]  # end ticks
    caption = f"This line is {LINE_MM:.0f} mm when printed at actual size. Measure it. ({paper.upper()})"
    return rects, (width / 2, y - 2.5, caption)


def svg(paper):
    width, height = PAPERS[paper]
    rects, (centre, baseline, caption) = _ink(paper)
    parts = [
        f'<svg xmlns="http://www.w3.org/2000/svg" width="{width}mm" height="{height}mm" viewBox="0 0 {width} {height}">',
        f'<rect width="{width}" height="{height}" fill="#fff"/>',
    ]
    parts += [f'<rect x="{x:.3f}" y="{y:.3f}" width="{w:.3f}" height="{h:.3f}" fill="#000"/>' for x, y, w, h in rects]
    parts.append(f'<text x="{centre}" y="{baseline}" font-family="sans-serif" font-size="3" text-anchor="middle">{caption}</text>')
    parts.append("</svg>")
    return "".join(parts)


def pdf(paper):
    """The mat as a one-page PDF, which prints to size more dependably than SVG and asks viewers not to rescale it."""
    width, height = PAPERS[paper]
    rects, (centre, baseline, caption) = _ink(paper)
    pt = 72 / 25.4
    draw = [f"{x * pt:.3f} {(height - y - h) * pt:.3f} {w * pt:.3f} {h * pt:.3f} re" for x, y, w, h in rects]
    size = 3 * pt
    left = centre * pt - 0.47 * size * len(caption) / 2  # Helvetica averages about half its size per letter
    escaped = caption.replace("\\", "\\\\").replace("(", "\\(").replace(")", "\\)")
    draw += ["f", f"BT /F1 {size:.2f} Tf {left:.2f} {(height - baseline) * pt:.2f} Td ({escaped}) Tj ET"]
    stream = "\n".join(draw).encode("ascii")
    objects = [
        b"<< /Type /Catalog /Pages 2 0 R /ViewerPreferences << /PrintScaling /None >> >>",
        b"<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
        f"<< /Type /Page /Parent 2 0 R /MediaBox [0 0 {width * pt:.2f} {height * pt:.2f}] "
        "/Resources << /Font << /F1 5 0 R >> >> /Contents 4 0 R >>".encode("ascii"),
        b"<< /Length %d >>\nstream\n%s\nendstream" % (len(stream), stream),
        b"<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
    ]
    out = bytearray(b"%PDF-1.4\n")
    offsets = []
    for number, body in enumerate(objects, 1):
        offsets.append(len(out))
        out += b"%d 0 obj\n%s\nendobj\n" % (number, body)
    table = len(out)
    out += b"xref\n0 %d\n0000000000 65535 f \n" % (len(objects) + 1)
    out += b"".join(b"%010d 00000 n \n" % offset for offset in offsets)
    out += b"trailer\n<< /Size %d /Root 1 0 R >>\nstartxref\n%d\n%%%%EOF\n" % (len(objects) + 1, table)
    return bytes(out)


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
