from pathlib import Path

import cv2


class PhotoKitError(Exception):
    """A failure the person can act on. `code` is stable; `message` says what to do."""

    def __init__(self, code, message):
        super().__init__(message)
        self.code = code
        self.message = message


class Report:
    def __init__(self):
        self.used = []
        self.skipped = []
        self.warnings = []
        self.extra = {}

    def skip(self, name, reason):
        self.skipped.append({"name": name, "reason": reason})

    def as_dict(self):
        return {"used": self.used, "skipped": self.skipped, "warnings": self.warnings, **self.extra}


def load_images(paths, report):
    """Decode each photo upright (cv2 applies EXIF orientation). Unreadable files are reported, not fatal."""
    out = []
    for path in paths:
        path = Path(path)
        try:
            image = cv2.imread(str(path), cv2.IMREAD_COLOR)
        except cv2.error:
            image = None
        if image is None:
            report.skip(path.name, "could not be read as an image")
        else:
            out.append((path.name, image))
    return out


def shrink(image, long_side):
    h, w = image.shape[:2]
    scale = min(1.0, long_side / max(h, w))
    if scale == 1.0:
        return image, 1.0
    return cv2.resize(image, (round(w * scale), round(h * scale)), interpolation=cv2.INTER_AREA), scale


def write_jpeg(path, image, quality=92):
    ok, data = cv2.imencode(".jpg", image, [cv2.IMWRITE_JPEG_QUALITY, quality])
    if not ok:
        raise PhotoKitError("encode-failed", "The result could not be written as a JPEG.")
    Path(path).write_bytes(data.tobytes())
