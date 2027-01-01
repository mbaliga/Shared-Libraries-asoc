"""Runs one photo job on files. The server and the command line both end up here."""

import json
import os
import traceback
from pathlib import Path

from . import SCHEMA
from .common import PhotoKitError, Report

KINDS = ("panorama", "photosphere", "mosaic", "object-model", "room-model")


def run(kind, inputs, out_dir, options=None):
    """Returns the finished part of a photo-job/1 object: status, outputs, report and, on failure, error."""
    from . import carve, flat, room, sphere

    engines = {
        "panorama": flat.panorama,
        "mosaic": flat.mosaic,
        "photosphere": sphere.photosphere,
        "object-model": carve.object_model,
        "room-model": room.room_model,
    }
    out_dir = Path(out_dir)
    out_dir.mkdir(parents=True, exist_ok=True)
    report = Report()
    try:
        if kind not in engines:
            raise PhotoKitError("bad-kind", f"kind must be one of {', '.join(KINDS)}.")
        inputs = sorted((Path(p) for p in inputs), key=lambda p: p.name)
        produced = engines[kind](inputs, out_dir, options or {}, report)
        outputs = [
            {"name": name, "mediaType": media, "role": role, "bytes": (out_dir / name).stat().st_size}
            for name, media, role in produced
        ]
        return {"status": "done", "outputs": outputs, "report": report.as_dict()}
    except PhotoKitError as error:
        failure = {"code": error.code, "message": error.message}
    except MemoryError:
        failure = {"code": "too-large", "message": "The machine ran out of memory. Use fewer or smaller photos."}
    except Exception:  # an engine bug or an OpenCV assertion: keep the detail in the server's log only
        traceback.print_exc()
        failure = {"code": "engine-failed", "message": "The engine stopped on these photos. The server log has the detail."}
    return {"status": "failed", "outputs": [], "report": report.as_dict(), "error": failure}


def read(job_dir):
    return json.loads((Path(job_dir) / "job.json").read_text())


def write(job_dir, job):
    path = Path(job_dir) / "job.json"
    temporary = path.with_suffix(".tmp")
    temporary.write_text(json.dumps(job, indent=1))
    os.replace(temporary, path)


def new(job_id, kind, options):
    return {
        "schema": SCHEMA,
        "id": job_id,
        "kind": kind,
        "options": options,
        "status": "new",
        "inputs": [],
        "outputs": [],
        "report": {"used": [], "skipped": [], "warnings": []},
    }


def run_stored(job_dir):
    job_dir = Path(job_dir)
    job = read(job_dir)
    result = run(job["kind"], [job_dir / "inputs" / n for n in job["inputs"]], job_dir / "outputs", job["options"])
    write(job_dir, {**job, **result})
