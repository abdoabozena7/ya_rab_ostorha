"""Serve the standalone Three.js game and its local observation API."""

import argparse
import base64
import hashlib
import json
import signal
import socket
import threading
import time
import webbrowser
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import parse_qs, unquote, urlsplit
from .nlp import health as nlp_health, interpret, ModelUnavailable
from .reinforcement.training import TrainingJob


ROOT = Path(__file__).resolve().parents[2]
MAX_JSON = 16_384
MAX_FRAME = 400_000
CHASE_CHECKPOINT = "public/threejs/pako-chase-ppo.json"
MAX_CHECKPOINT_BYTES = 2_000_000
PERCEPTION = None
VISION = None
VISION_LOCK = threading.Lock()


class Store:
    def __init__(self):
        self.lock = threading.Lock()
        self.state = {"connected": False, "speedKmh": 0, "fuel": 100, "mode": "manual"}
        self.state_at = 0.0
        self.frame = b""
        self.frame_id = 0
        self.clear_vision()

    def clear_vision(self):
        self.vision_frame = b""
        self.vision_metadata = None
        self.vision_registration = None


STORE = Store()


class Server(ThreadingHTTPServer):
    allow_reuse_address = False
    # Asset loading, telemetry and camera polling can connect in the same frame.
    request_queue_size = 32

    def __init__(self, *args, **kwargs):
        self.training = TrainingJob()
        super().__init__(*args, **kwargs)

    def server_bind(self):
        if hasattr(socket, "SO_EXCLUSIVEADDRUSE"):
            self.socket.setsockopt(socket.SOL_SOCKET, socket.SO_EXCLUSIVEADDRUSE, 1)
        super().server_bind()

    def server_close(self):
        try:
            super().server_close()
        finally:
            self.training.close()


class Handler(SimpleHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def __init__(self, *args, **kwargs):
        super().__init__(*args, directory=str(ROOT), **kwargs)

    def end_headers(self):
        # Source files are edited in place in this development server. Revalidate
        # modules on reload so an old import cannot run against newer HTML.
        path = urlsplit(self.path).path
        if path == "/" or Path(path).suffix in {".js", ".css", ".html"}:
            self.send_header("Cache-Control", "no-cache")
        super().end_headers()

    def _json(self, status, value):
        body = json.dumps(value).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Cache-Control", "no-store")
        self.send_header("Content-Length", str(len(body)))
        if status >= 400:
            self.send_header("Connection", "close")
            self.close_connection = True
        self.end_headers()
        if self.command != "HEAD":
            self.wfile.write(body)

    def _static_allowed(self):
        path = unquote(urlsplit(self.path).path).replace("\\", "/")
        parts = path.strip("/").split("/")
        if any(part.startswith(".") or ":" in part or "\0" in part for part in parts):
            return False
        allowed = path in {
            "/", "/index.html", "/assets/LICENSES.md",
            "/assets/source/rocketbox/LICENSE.md",
            "/assets/source/car-concept/LICENSE.md",
            "/output/policy-lab.json", "/output/policy-lab-evaluation.json",
        } or path.startswith((
            "/src/", "/public/", "/assets/models/",
            "/assets/lighting/", "/assets/textures/",
        ))
        target = (ROOT / ("index.html" if path == "/" else path.lstrip("/"))).resolve()
        return allowed and target.is_relative_to(ROOT) and not target.is_dir()

    def do_HEAD(self):
        if not self._static_allowed():
            return self._json(404, {"error": "Not found"})
        return super().do_HEAD()

    def _read_json(self, maximum=MAX_JSON):
        size = int(self.headers.get("Content-Length", "0"))
        if not 0 < size <= maximum:
            raise ValueError("Invalid JSON size")
        return json.loads(self.rfile.read(size))

    def do_GET(self):
        path = unquote(urlsplit(self.path).path)
        if path == "/api/health":
            return self._json(200, {
                "ok": True, "service": "ya-rab-ostorha-threejs",
                "mode": "threejs", "externalSimulator": False,
            })
        if path == "/api/nlp/health":
            return self._json(200, nlp_health())
        if path == "/api/training":
            return self._json(200, self.server.training.snapshot())
        if path == "/api/vision/capabilities":
            from .computer_vision.vision import capabilities
            return self._json(200, capabilities())
        if path == "/api/vision/state":
            stream = parse_qs(urlsplit(self.path).query).get("streamId", [""])[0]
            vision = VISION
            return self._json(200, vision.snapshot(stream) if vision is not None else {
                "schemaVersion": 1, "source": "camera-pixels", "available": False,
                "status": "disabled", "error": None, "result": None,
            })
        if path == "/api/vision/frame":
            with STORE.lock:
                frame = STORE.vision_frame
                metadata = STORE.vision_metadata
            if not frame:
                return self._json(404, {"error": "No admitted front vision frame yet"})
            self.send_response(200)
            self.send_header("Content-Type", "image/jpeg")
            self.send_header("Cache-Control", "no-store")
            self.send_header("Content-Length", str(len(frame)))
            self.send_header("X-Frame-Id", str(metadata["frameId"]))
            self.end_headers()
            return self.wfile.write(frame)
        if path == "/api/detections":
            result = PERCEPTION.snapshot() if PERCEPTION else {
                "schemaVersion": 1, "source": "camera-pixels", "available": False,
                "status": "disabled", "result": None,
                "error": "Optional camera detection is disabled. Start with --perception after installing its dependencies and model.",
            }
            with STORE.lock:
                result["latestFrameId"] = STORE.frame_id
            return self._json(200, result)
        if path == "/api/state":
            with STORE.lock:
                state = STORE.state.copy()
                state["connected"] = state["connected"] and time.monotonic() - STORE.state_at < 2
            return self._json(200, state)
        if path == "/api/frame":
            with STORE.lock:
                frame = STORE.frame
                frame_id = STORE.frame_id
            if not frame:
                return self._json(404, {"error": "No camera frame yet"})
            self.send_response(200)
            self.send_header("Content-Type", "image/jpeg")
            self.send_header("X-Frame-Id", str(frame_id))
            self.send_header("Cache-Control", "no-store")
            self.send_header("Content-Length", str(len(frame)))
            self.end_headers()
            return self.wfile.write(frame)
        if path.startswith("/api/") or not self._static_allowed():
            return self._json(404, {"error": "Not found"})
        return super().do_GET()

    def do_POST(self):
        global VISION
        path = urlsplit(self.path).path
        if path not in {
            "/api/training/start", "/api/training/stop",
            "/api/frame", "/api/intent", "/api/state",
            "/api/vision/start", "/api/vision/stop", "/api/vision/stream", "/api/vision/frame",
        }:
            return self._json(404, {"error": "Unknown API endpoint"})
        try:
            if path in {"/api/vision/start", "/api/vision/stop",
                        "/api/training/start", "/api/training/stop"}:
                if int(self.headers.get("Content-Length", "0")):
                    self._read_json()
            if path == "/api/vision/start":
                with VISION_LOCK:
                    if VISION is None:
                        from .computer_vision.vision import VisionService
                        vision_service = VisionService()
                        with STORE.lock:
                            VISION = vision_service
                            STORE.clear_vision()
                    result = VISION.start()
                    if not isinstance(result, dict):
                        raise RuntimeError("Vision startup returned an invalid status")
                    if not result.get("available"):
                        with STORE.lock:
                            STORE.clear_vision()
                return self._json(200 if result.get("available") else 503, result)
            if path == "/api/vision/stop":
                with VISION_LOCK:
                    with STORE.lock:
                        vision = VISION
                        VISION = None
                        STORE.clear_vision()
                    if vision is not None:
                        vision.close()
                return self._json(200, {
                    "available": False, "status": "disabled", "source": "camera-pixels",
                    "error": None, "result": None,
                })
            if path == "/api/vision/stream":
                data = self._read_json()
                if not isinstance(data, dict) or set(data) != {"streamId", "generation"}:
                    raise ValueError("Expected streamId and generation")
                registration = data["streamId"], data["generation"]
                result = None
                with STORE.lock:
                    if VISION is not None:
                        result = VISION.register_stream(*registration)
                        if STORE.vision_registration != registration:
                            STORE.clear_vision()
                            STORE.vision_registration = registration
                if result is None:
                    return self._json(503, {"error": "Start local camera perception before registering streams."})
                return self._json(200, result)
            if path == "/api/vision/frame":
                if VISION is None:
                    return self._json(503, {"error": "Start local camera perception before submitting frames."})
                data = self._read_json(900_000)
                result = None
                # The stream admission order also governs the raw JPEG preview.
                with STORE.lock:
                    if VISION is not None:
                        result = VISION.submit(data)
                        STORE.vision_frame = base64.b64decode(data["imageJpegBase64"], validate=True)
                        STORE.vision_metadata = {key: value for key, value in data.items()
                                                 if key != "imageJpegBase64"}
                if result is None:
                    return self._json(503, {"error": "Start local camera perception before submitting frames."})
                return self._json(202, result)
            if path == "/api/training/start":
                started = self.server.training.start()
                result = self.server.training.snapshot()
                if not started:
                    result["error"] = "A training worker already owns this output."
                return self._json(202 if started else 409, result)
            if path == "/api/training/stop":
                stopped = self.server.training.stop()
                result = self.server.training.snapshot()
                if not stopped:
                    result["error"] = "This server has no running training worker."
                return self._json(200 if stopped else 409, result)
            if path == "/api/frame":
                size = int(self.headers.get("Content-Length", "0"))
                if not 0 < size <= MAX_FRAME or self.headers.get("Content-Type") != "image/jpeg":
                    raise ValueError("Expected a JPEG frame under 400 KB")
                frame = self.rfile.read(size)
                if not frame.startswith(b"\xff\xd8"):
                    raise ValueError("Invalid JPEG frame")
                with STORE.lock:
                    STORE.frame = frame
                    STORE.frame_id += 1
                    frame_id = STORE.frame_id
                if PERCEPTION:
                    PERCEPTION.submit(frame, frame_id)
                return self._json(200, {"ok": True, "frameId": frame_id})

            data = self._read_json()
            if not isinstance(data, dict):
                raise ValueError("Expected JSON object")
            if path == "/api/intent":
                return self._json(200, interpret(data.get("text"), data.get("environment", "city"), data.get("history")))
            if path == "/api/state":
                allowed = {"speedKmh", "fuel", "mode", "safety", "position", "onRoad", "sensorsM", "light", "destination", "actors"}
                if set(data) - allowed:
                    raise ValueError("Unknown state field")
                with STORE.lock:
                    STORE.state = {**data, "connected": True}
                    STORE.state_at = time.monotonic()
                return self._json(200, {"ok": True})
            return self._json(404, {"error": "Unknown API endpoint"})
        except ModelUnavailable as error:
            return self._json(503, {"error": str(error)})
        except (ValueError, json.JSONDecodeError, RuntimeError) as error:
            return self._json(400, {"error": str(error)})


def _chase_checkpoint_status():
    try:
        with (ROOT / CHASE_CHECKPOINT).open("rb") as stream:
            raw = stream.read(MAX_CHECKPOINT_BYTES + 1)
    except FileNotFoundError:
        return "missing"
    except OSError:
        return "unreadable"
    if len(raw) > MAX_CHECKPOINT_BYTES:
        return "invalid"
    try:
        observation = json.loads(raw)["observation"]
        if not isinstance(observation, str):
            return "invalid"
    except (ValueError, KeyError, TypeError, RecursionError):
        return "invalid"
    try:
        manifest = json.loads((ROOT / "config" / "pako-release-policies.json").read_text(encoding="utf-8"))
        digest = hashlib.sha256(raw).hexdigest()
        if any(isinstance(entry, dict) and entry.get("sha256") == digest
               and entry.get("observation") == observation for entry in manifest["verified"]):
            return "ready"
    except (OSError, ValueError, KeyError, TypeError, RecursionError):
        pass
    return "unapproved"


def main():
    global PERCEPTION, VISION
    parser = argparse.ArgumentParser(description="Ya Rab Ostorha standalone Three.js game")
    parser.add_argument("--host", default="127.0.0.1")
    parser.add_argument("--port", type=int, default=8000)
    parser.add_argument("--check", action="store_true", help="Check local game files without starting a server")
    parser.add_argument("--open-browser", action="store_true")
    parser.add_argument("--perception", action="store_true", help="Enable the optional local YOLOX camera detector")
    args = parser.parse_args()
    required = [
        "index.html", "public/threejs/game.bundle.js",
        "public/threejs/game.styles.css", "public/threejs/pursuit-lab-worker.bundle.js",
    ]
    missing = [name for name in required if not (ROOT / name).is_file()]
    if missing:
        parser.error("Missing game files: " + ", ".join(missing) + ". Run npm ci and npm run build:dashboard.")
    if args.check:
        chase_status = _chase_checkpoint_status()
        print(json.dumps({
            "ok": True, "manualReady": True, "mode": "threejs", "externalSimulator": False,
            "url": f"http://{args.host}:{args.port}/",
            "checkpoints": {CHASE_CHECKPOINT: {"ready": chase_status == "ready", "status": chase_status}},
        }))
        return
    if args.perception:
        try:
            from .computer_vision.detector import PERCEPTION
        except ImportError as error:
            parser.error(f"Optional camera detection dependencies are unavailable: {error}")
    server = Server((args.host, args.port), Handler)
    url = f"http://{args.host}:{server.server_port}/"
    print(f"Three.js: {url}", flush=True)
    try:
        if args.open_browser:
            webbrowser.open(url)
        server.serve_forever()
    except KeyboardInterrupt:
        print("Three.js server stopped.", flush=True)
    finally:
        try:
            server.server_close()
        finally:
            with VISION_LOCK:
                with STORE.lock:
                    vision = VISION
                    VISION = None
                    STORE.clear_vision()
                if vision is not None:
                    vision.close()


def _interrupt_server(_signum, _frame):
    raise KeyboardInterrupt


if __name__ == "__main__":
    signal.signal(signal.SIGTERM, _interrupt_server)
    if hasattr(signal, "SIGBREAK"):
        signal.signal(signal.SIGBREAK, _interrupt_server)
    main()
