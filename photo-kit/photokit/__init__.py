"""photo-kit: photos to panoramas, photo spheres and 3D models, on your own machine.

No network calls and no telemetry. See ../SPEC.md for the interface (photo-job/1).
"""

import os

# Must be set before cv2 is first imported: refuse absurdly large decodes.
os.environ.setdefault("OPENCV_IO_MAX_IMAGE_PIXELS", str(80_000_000))

__version__ = "0.1.0"
SCHEMA = "photo-job/1"
