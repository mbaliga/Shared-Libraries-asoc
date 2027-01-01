"""The private-server side of photo-job/1 (see ../SPEC.md). Standard library only, no outbound connections."""

import hmac
import json
import queue
import re
import shutil
import subprocess
import sys
import threading
import uuid
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import parse_qs, urlsplit

from . import SCHEMA, jobs, mat

MAX_FILE = 40 * 1024 * 1024
MAX_FILES = 1500  # a room scan sends a photo, a depth map and a pose per frame
MAX_JOB = 1536 * 1024 * 1024
TIMEOUT = 45 * 60
NAME = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$")
SUFFIXES = (".jpg", ".jpeg", ".png", ".webp", ".pose.json")
ROUTE = re.compile(r"^/v1/jobs/([0-9a-f]{32})(?:/(inputs|outputs|start)(?:/([^/]+))?)?$")


class Store:
    def __init__(self, data):
        self.data = Path(data)
        self.data.mkdir(parents=True, exist_ok=True, mode=0o700)
        self.lock = threading.Lock()
        self.queue = queue.Queue()
        # A restart must not leave jobs that look alive.
        for path in self.data.glob("*/job.json"):
            job = json.loads(path.read_text())
            if job["status"] == "queued":
                self.queue.put(job["id"])
            elif job["status"] == "running":
                self.fail(job["id"], "interrupted", "The server stopped while this job was running. Start a new one.")
        threading.Thread(target=self.work, daemon=True).start()

    def dir(self, job_id):
        return self.data / job_id

    def fail(self, job_id, code, message):
        with self.lock:
            job = jobs.read(self.dir(job_id))
            job.update(status="failed", error={"code": code, "message": message})
            jobs.write(self.dir(job_id), job)

    def work(self):
        """One job at a time, each in its own process so a crash or a runaway cannot take the server down."""
        while True:
            job_id = self.queue.get()
            try:
                with self.lock:
                    job = jobs.read(self.dir(job_id))
                    job["status"] = "running"
                    jobs.write(self.dir(job_id), job)
                subprocess.run(
                    [sys.executable, "-m", "photokit", "_job", str(self.dir(job_id).resolve())],
                    cwd=Path(__file__).resolve().parent.parent,
                    timeout=TIMEOUT,
                    check=True,
                )
            except subprocess.TimeoutExpired:
                self.fail(job_id, "timed-out", "The job took too long. Use fewer photos.")
            except FileNotFoundError:
                pass  # deleted while waiting
            except Exception as error:
                print("job failed:", job_id, repr(error), file=sys.stderr)
                if self.dir(job_id).exists():
                    self.fail(job_id, "engine-failed", "The engine stopped, possibly out of memory. Use fewer photos.")


def handler(store, token, allow_origin):
    expected = f"Bearer {token}".encode()

    class Handler(BaseHTTPRequestHandler):
        server_version = "photo-kit"
        timeout = 120

        def send(self, status, body=b"", media="application/json", headers=()):
            if isinstance(body, dict):
                body = json.dumps(body).encode()
            self.send_response(status)
            self.send_header("Content-Type", media)
            self.send_header("Content-Length", str(len(body)))
            self.send_header("X-Content-Type-Options", "nosniff")
            self.send_header("Cache-Control", "no-store")
            if allow_origin:
                self.send_header("Access-Control-Allow-Origin", allow_origin)
                self.send_header("Vary", "Origin")
            for name, value in headers:
                self.send_header(name, value)
            self.end_headers()
            if self.command != "HEAD":
                self.wfile.write(body)

        def error(self, status, code, message):
            self.close_connection = True  # an unread upload must not be parsed as the next request
            self.send(status, {"error": {"code": code, "message": message}})

        def authorised(self):
            if hmac.compare_digest(self.headers.get("Authorization", "").encode("utf-8", "replace"), expected):
                return True
            self.error(401, "unauthorised", "Send the server token as Authorization: Bearer <token>.")
            return False

        def body(self, limit):
            try:
                length = int(self.headers.get("Content-Length", ""))
            except ValueError:
                length = -1
            if not 0 <= length <= limit:
                self.error(413, "too-large", f"Send a Content-Length of at most {limit} bytes.")
                return None
            data = self.rfile.read(length)
            if len(data) != length:
                self.error(400, "short-body", "The upload was cut off.")
                return None
            return data

        def do_OPTIONS(self):
            self.send(
                204,
                headers=[
                    ("Access-Control-Allow-Methods", "GET, POST, PUT, DELETE"),
                    ("Access-Control-Allow-Headers", "Authorization, Content-Type"),
                ],
            )

        def job(self):
            """(id, part, name) for a job route whose job exists, else None after answering."""
            match = ROUTE.match(urlsplit(self.path).path)
            if not match or not (store.dir(match[1]) / "job.json").is_file():
                self.error(404, "not-found", "No such job.")
                return None
            return match.groups()

        def do_GET(self):
            url = urlsplit(self.path)
            if url.path == "/v1/health":
                return self.send(200, {"ok": True, "schema": SCHEMA})
            if not self.authorised():
                return
            if url.path == "/v1/mat":
                query = parse_qs(url.query)
                paper = query.get("paper", ["a4"])[0]
                wanted = query.get("format", ["pdf"])[0]
                if paper not in mat.PAPERS or wanted not in ("pdf", "svg"):
                    return self.error(400, "bad-option", "paper must be a4 or a3, and format pdf or svg.")
                if wanted == "svg":
                    return self.send(200, mat.svg(paper).encode(), "image/svg+xml")
                return self.send(200, mat.pdf(paper), "application/pdf")
            found = self.job()
            if not found:
                return
            job_id, part, name = found
            job = jobs.read(store.dir(job_id))
            if part is None:
                return self.send(200, job)
            if part == "outputs":
                for output in job["outputs"]:
                    if output["name"] == name:  # only names the engine listed, never a path from the request
                        data = (store.dir(job_id) / "outputs" / output["name"]).read_bytes()
                        return self.send(200, data, output["mediaType"])
            self.error(404, "not-found", "No such file.")

        def do_POST(self):
            if not self.authorised():
                return
            path = urlsplit(self.path).path
            if path == "/v1/jobs":
                raw = self.body(64 * 1024)
                if raw is None:
                    return
                try:
                    request = json.loads(raw)
                    kind, options = request["kind"], request.get("options", {})
                    assert kind in jobs.KINDS and isinstance(options, dict)
                except Exception:
                    return self.error(400, "bad-request", f"Send {{kind, options}}; kind is one of {', '.join(jobs.KINDS)}.")
                job_id = uuid.uuid4().hex
                (store.dir(job_id) / "inputs").mkdir(parents=True)
                job = jobs.new(job_id, kind, options)
                jobs.write(store.dir(job_id), job)
                return self.send(201, job)
            found = self.job()
            if not found:
                return
            job_id, part, _ = found
            if part != "start":
                return self.error(404, "not-found", "No such route.")
            with store.lock:
                job = jobs.read(store.dir(job_id))
                if job["status"] != "new" or not job["inputs"]:
                    return self.error(409, "cannot-start", "A job starts once, after its photos are uploaded.")
                job["status"] = "queued"
                jobs.write(store.dir(job_id), job)
            store.queue.put(job_id)
            self.send(202, job)

        def do_PUT(self):
            if not self.authorised():
                return
            found = self.job()
            if not found:
                return
            job_id, part, name = found
            if part != "inputs" or not name or not NAME.match(name) or not name.lower().endswith(SUFFIXES):
                return self.error(400, "bad-name", "Name photos with letters, digits, . _ - and end in .jpg, .png, .webp or .pose.json.")
            data = self.body(MAX_FILE)
            if data is None:
                return
            folder = store.dir(job_id) / "inputs"
            with store.lock:
                job = jobs.read(store.dir(job_id))
                if job["status"] != "new":
                    return self.error(409, "already-started", "Photos cannot be added after the job starts.")
                others = [n for n in job["inputs"] if n != name]
                if len(others) >= MAX_FILES or sum((folder / n).stat().st_size for n in others) + len(data) > MAX_JOB:
                    return self.error(413, "too-large", "That is more photos than one job takes.")
                (folder / name).write_bytes(data)
                job["inputs"] = sorted(others + [name])
                jobs.write(store.dir(job_id), job)
            self.send(200, job)

        def do_DELETE(self):
            if not self.authorised():
                return
            found = self.job()
            if not found:
                return
            job_id, part, _ = found
            if part is not None:
                return self.error(404, "not-found", "No such route.")
            with store.lock:
                if jobs.read(store.dir(job_id))["status"] == "running":
                    return self.error(409, "running", "Wait for the job to finish before removing it.")
                shutil.rmtree(store.dir(job_id))
            self.send(204)

    return Handler


def make(data, token, host="127.0.0.1", port=8787, allow_origin=None):
    return ThreadingHTTPServer((host, port), handler(Store(data), token, allow_origin))
