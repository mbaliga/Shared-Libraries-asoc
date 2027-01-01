"""Panoramas and flat mosaics, both on OpenCV's Stitcher (Apache-2.0)."""

import cv2
import numpy as np

from .common import PhotoKitError, load_images, shrink, write_jpeg

_STATUS = {
    cv2.Stitcher_ERR_NEED_MORE_IMGS: ("not-enough-overlap", "The photos do not overlap enough to join. Overlap each one with the last by about a third."),
    cv2.Stitcher_ERR_HOMOGRAPHY_EST_FAIL: ("cannot-align", "The photos could not be lined up. Turn on the spot, and avoid blank walls and repeating patterns."),
    cv2.Stitcher_ERR_CAMERA_PARAMS_ADJUST_FAIL: ("cannot-align", "The photos could not be lined up. Turn on the spot, and avoid blank walls and repeating patterns."),
}


def panorama(paths, out_dir, options, report):
    return _stitch(paths, out_dir, options, report, cv2.Stitcher_PANORAMA, "panorama.jpg")


def mosaic(paths, out_dir, options, report):
    return _stitch(paths, out_dir, options, report, cv2.Stitcher_SCANS, "mosaic.jpg")


def _stitch(paths, out_dir, options, report, mode, out_name):
    loaded = load_images(paths, report)
    if len(loaded) < 2:
        raise PhotoKitError("too-few-photos", "At least 2 readable photos are needed.")
    # Keeps memory bounded: 2400 px a side is about 4 MP a photo.
    images = [shrink(image, 2400)[0] for _, image in loaded]
    cv2.setRNGSeed(0)
    stitcher = cv2.Stitcher_create(mode)
    status, result = stitcher.stitch(images)
    if status != cv2.Stitcher_OK:
        raise PhotoKitError(*_STATUS.get(status, ("stitch-failed", "The photos could not be joined.")))

    used = {int(i) for i in np.ravel(stitcher.component())}
    for i, (name, _) in enumerate(loaded):
        if i in used:
            report.used.append(name)
        else:
            report.skip(name, "did not overlap the others enough to be joined")
    if report.skipped:
        report.warnings.append("Some photos were left out. The picture covers only the ones listed as used.")

    result = crop_to_filled(result)
    max_width = int(options.get("maxWidth", 12000))
    if result.shape[1] > max_width:
        result, _ = shrink(result, max_width)
    write_jpeg(out_dir / out_name, result)
    report.extra.update(width=int(result.shape[1]), height=int(result.shape[0]))
    return [(out_name, "image/jpeg", "image")]


def crop_to_filled(image):
    """Trim the black border a stitch leaves: shrink from the worst side until no border pixel is empty."""
    gray = cv2.cvtColor(image, cv2.COLOR_BGR2GRAY)
    empty = (gray == 0).astype(np.uint8)
    # Only empty pixels connected to the edge are border; a black object inside the picture is not.
    count, labels = cv2.connectedComponents(empty, connectivity=4)
    edge = np.unique(np.concatenate([labels[0], labels[-1], labels[:, 0], labels[:, -1]]))
    border = np.isin(labels, edge[edge != 0]) & (empty == 1)
    top, bottom, left, right = 0, image.shape[0], 0, image.shape[1]
    while bottom - top > 16 and right - left > 16:
        sides = {
            "top": border[top, left:right].mean(),
            "bottom": border[bottom - 1, left:right].mean(),
            "left": border[top:bottom, left].mean(),
            "right": border[top:bottom, right - 1].mean(),
        }
        worst = max(sides, key=sides.get)
        if sides[worst] < 0.002:
            break
        if worst == "top":
            top += 2
        elif worst == "bottom":
            bottom -= 2
        elif worst == "left":
            left += 2
        else:
            right -= 2
    return image[top:bottom, left:right]
