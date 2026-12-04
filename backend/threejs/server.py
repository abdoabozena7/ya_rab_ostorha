"""Serve the standalone Three.js game, observation endpoints, and AI status APIs."""

from __future__ import annotations

import argparse
import base64
from collections.abc import Callable
import json
import os
import shutil
import signal
import socket
import subprocess
import threading
import webbrowser
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Any
from urllib.parse import parse_qs, unquote, urlsplit

from backend.computer_vision import (
    VisionService,
    capabilities as vision_capabilities,
    describe_cv_architecture,
)
from backend.reinforcement import (
    CHASE_PPO_CHECKPOINT_REL,
    MAX_CHECKPOINT_BYTES,
    PolicyTrainingService,
    TrainingJob,
    describe_rl_architecture,
    verify_ppo_checkpoint,
)
from .nlp import ModelUnavailable, health as nlp_health, interpret
from .store import Store, TelemetryStore

ROOT = Path(__file__).resolve().parents[2]
SERVICE_NAME = "ya-rab-ostorha-threejs"
MAX_JSON = 16_384
MAX_STATE_JSON = 131_072
MAX_VISION_JSON = 900_000
MAX_FRAME = 400_000
CHASE_CHECKPOINT = CHASE_PPO_CHECKPOINT_REL

REQUIRED_GAME_FILES = (
    "index.html",
    "public/threejs/game.bundle.js",
    "public/threejs/game.styles.css",
    "public/threejs/pursuit-lab-worker.bundle.js",
)
STATIC_EXACT_ALLOWLIST = frozenset({
    "/",
    "/index.html",
    "/assets/LICENSES.md",
    "/assets/source/rocketbox/LICENSE.md",
    "/assets/source/car-concept/LICENSE.md",
    "/output/policy-lab.json",
    "/output/policy-lab-evaluation.json",
})
STATIC_PREFIX_ALLOWLIST = (
    "/src/",
    "/public/",
    "/assets/models/",
    "/assets/lighting/",
    "/assets/textures/",
)
NO_CACHE_SUFFIXES = frozenset({".js", ".css", ".html"})
KNOWN_POST_ROUTES = frozenset({
    "/api/training/start",
    "/api/training/stop",
    "/api/frame",
    "/api/intent",
    "/api/state",
    "/api/vision/start",
    "/api/vision/stop",
    "/api/vision/stream",
    "/api/vision/frame",
})
CONTROL_POST_ROUTES = frozenset({
    "/api/vision/start",
    "/api/vision/stop",
    "/api/training/start",
    "/api/training/stop",
})

STORE: TelemetryStore = TelemetryStore()
VISION: Any = None
VISION_LOCK = threading.Lock()


def build_architecture_status(
    training_snapshot: dict[str, Any] | None = None,
) -> dict[str, Any]:
    """Build the unified CV + RL domain architecture manifest."""
    return {
        "ok": True,
        "service": SERVICE_NAME,
        "computerVision": describe_cv_architecture(),
        "reinforcementLearning": describe_rl_architecture(training_snapshot),
        "separation": {
            "sharedGroundTruthForbidden": True,
            "cvToRlCoupling": "decoupled-via-immutable-visual-decision-dto",
            "activeVirtualEnv": ".venv-perception",
        },
    }


def _disabled_vision_envelope() -> dict[str, Any]:
    return {
        "schemaVersion": 1,
        "source": "camera-pixels",
        "available": False,
        "status": "disabled",
        "error": None,
        "result": None,
    }


class Server(ThreadingHTTPServer):
    allow_reuse_address = False
    # Asset loading, telemetry and camera polling can connect in the same frame.
    request_queue_size = 32

    def __init__(
        self,
        server_address: tuple[str, int],
        RequestHandlerClass: type[SimpleHTTPRequestHandler] | None = None,
        *,
        store: TelemetryStore | None = None,
        training: PolicyTrainingService | None = None,
        vision_service_factory: Callable[[], Any] | None = None,
    ) -> None:
        handler_cls = Handler if RequestHandlerClass is None else RequestHandlerClass
        self._injected_store = store
        self.training = training if training is not None else TrainingJob()
        self._vision_service_factory = vision_service_factory
        self._isolated_vision_mode = store is not None or vision_service_factory is not None
        self._isolated_vision: Any = None
        self._isolated_vision_lock = threading.Lock()
        super().__init__(server_address, handler_cls)

    @property
    def active_store(self) -> TelemetryStore:
        return self._injected_store if self._injected_store is not None else STORE

    @property
    def active_vision(self) -> Any:
        return self._isolated_vision if self._isolated_vision_mode else VISION

    def _set_active_vision(self, service: Any) -> None:
        global VISION
        if self._isolated_vision_mode:
            self._isolated_vision = service
        else:
            VISION = service

    @property
    def vision_lifecycle_lock(self) -> threading.Lock:
        return self._isolated_vision_lock if self._isolated_vision_mode else VISION_LOCK

    def create_vision_service(self) -> Any:
        if self._vision_service_factory is not None:
            return self._vision_service_factory()
        return VisionService()

    def start_vision(self) -> dict[str, Any]:
        store = self.active_store
        with self.vision_lifecycle_lock:
            service = self.active_vision
            if service is None:
                service = self.create_vision_service()
                with store.lock:
                    self._set_active_vision(service)
                    store.clear_vision()
            result = service.start()
            if not isinstance(result, dict):
                raise RuntimeError("Vision startup returned an invalid status")
            if not result.get("available"):
                with store.lock:
                    store.clear_vision()
            return result

    def stop_vision(self) -> dict[str, Any]:
        store = self.active_store
        with self.vision_lifecycle_lock:
            with store.lock:
                service = self.active_vision
                self._set_active_vision(None)
                store.clear_vision()
            if service is not None:
                service.close()
        return {
            "available": False,
            "status": "disabled",
            "source": "camera-pixels",
            "error": None,
            "result": None,
        }

    def server_bind(self) -> None:
        if hasattr(socket, "SO_EXCLUSIVEADDRUSE"):
            self.socket.setsockopt(socket.SOL_SOCKET, socket.SO_EXCLUSIVEADDRUSE, 1)
        super().server_bind()

    def server_close(self) -> None:
        try:
            super().server_close()
        finally:
            try:
                self.training.close()
            finally:
                if self._isolated_vision_mode:
                    self.stop_vision()


class Handler(SimpleHTTPRequestHandler):
    protocol_version = "HTTP/1.1"
    server: Server

    def __init__(self, *args: Any, **kwargs: Any) -> None:
        super().__init__(*args, directory=str(ROOT), **kwargs)

    def end_headers(self) -> None:
        # Source files are edited in place in this development server. Revalidate
        # modules on reload so an old import cannot run against newer HTML.
        path = urlsplit(self.path).path
        if path == "/" or Path(path).suffix in NO_CACHE_SUFFIXES:
            self.send_header("Cache-Control", "no-cache")
        super().end_headers()

    def _json(self, status: int, value: Any) -> None:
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

    def _jpeg(self, frame_bytes: bytes, frame_id: int) -> None:
        self.send_response(200)
        self.send_header("Content-Type", "image/jpeg")
        self.send_header("X-Frame-Id", str(frame_id))
        self.send_header("Cache-Control", "no-store")
        self.send_header("Content-Length", str(len(frame_bytes)))
        self.end_headers()
        if self.command != "HEAD":
            self.wfile.write(frame_bytes)

    def _static_allowed(self) -> bool:
        path = unquote(urlsplit(self.path).path).replace("\\", "/")
        parts = path.strip("/").split("/")
        if any(part.startswith(".") or ":" in part or "\0" in part for part in parts):
            return False
        allowed = (
            path in STATIC_EXACT_ALLOWLIST
            or path.startswith(STATIC_PREFIX_ALLOWLIST)
        )
        target = (ROOT / ("index.html" if path == "/" else path.lstrip("/"))).resolve()
        return allowed and target.is_relative_to(ROOT) and not target.is_dir()

    def do_HEAD(self) -> None:
        if not self._static_allowed():
            self._json(404, {"error": "Not found"})
            return
        super().do_HEAD()

    def _read_json(self, maximum: int = MAX_JSON) -> Any:
        size = int(self.headers.get("Content-Length", "0"))
        if not 0 < size <= maximum:
            raise ValueError("Invalid JSON size")
        return json.loads(self.rfile.read(size))

    def do_GET(self) -> None:
        path = unquote(urlsplit(self.path).path)
        store = self.server.active_store

        if path == "/api/health":
            self._json(200, {
                "ok": True,
                "service": SERVICE_NAME,
                "mode": "threejs",
                "externalSimulator": False,
            })
            return
        if path == "/api/architecture":
            self._json(200, build_architecture_status(self.server.training.snapshot()))
            return
        if path == "/api/rl/status":
            self._json(200, describe_rl_architecture(self.server.training.snapshot()))
            return
        if path == "/api/nlp/health":
            self._json(200, nlp_health())
            return
        if path == "/api/training":
            self._json(200, self.server.training.snapshot())
            return
        if path == "/api/vision/capabilities":
            self._json(200, vision_capabilities())
            return
        if path == "/api/vision/state":
            stream = parse_qs(urlsplit(self.path).query).get("streamId", [""])[0]
            vision = self.server.active_vision
            self._json(
                200,
                vision.snapshot(stream) if vision is not None else _disabled_vision_envelope(),
            )
            return
        if path == "/api/vision/frame":
            frame_bytes, metadata = store.read_vision_frame()
            if not frame_bytes or metadata is None:
                self._json(404, {"error": "No admitted front vision frame yet"})
                return
            self._jpeg(frame_bytes, metadata["frameId"])
            return
        if path == "/api/detections":
            _, latest_frame_id = store.read_camera_frame()
            self._json(200, {
                "schemaVersion": 1,
                "source": "camera-pixels",
                "available": False,
                "status": "disabled",
                "result": None,
                "error": "Legacy /api/detections thread is retired; use /api/vision/start and /api/vision/state.",
                "latestFrameId": latest_frame_id,
            })
            return
        if path == "/api/state":
            self._json(200, store.read_state())
            return
        if path == "/api/frame":
            frame_bytes, frame_id = store.read_camera_frame()
            if not frame_bytes:
                self._json(404, {"error": "No camera frame yet"})
                return
            self._jpeg(frame_bytes, frame_id)
            return
        if path.startswith("/api/") or not self._static_allowed():
            self._json(404, {"error": "Not found"})
            return
        super().do_GET()

    def _handle_vision_stream_post(self) -> None:
        data = self._read_json()
        if not isinstance(data, dict) or set(data) != {"streamId", "generation"}:
            raise ValueError("Expected streamId and generation")
        registration = (data["streamId"], data["generation"])
        store = self.server.active_store
        result = None
        with store.lock:
            vision = self.server.active_vision
            if vision is not None:
                result = vision.register_stream(*registration)
                if store.vision_registration != registration:
                    store.clear_vision()
                    store.vision_registration = registration
        if result is None:
            self._json(503, {"error": "Start local camera perception before registering streams."})
            return
        self._json(200, result)

    def _handle_vision_frame_post(self) -> None:
        if self.server.active_vision is None:
            self._json(503, {"error": "Start local camera perception before submitting frames."})
            return
        data = self._read_json(MAX_VISION_JSON)
        store = self.server.active_store
        result = None
        # The stream admission order also governs the raw JPEG preview.
        with store.lock:
            vision = self.server.active_vision
            if vision is not None:
                result = vision.submit(data)
                store.vision_frame = base64.b64decode(data["imageJpegBase64"], validate=True)
                store.vision_metadata = {
                    key: value for key, value in data.items() if key != "imageJpegBase64"
                }
        if result is None:
            self._json(503, {"error": "Start local camera perception before submitting frames."})
            return
        self._json(202, result)

    def _handle_camera_frame_post(self) -> None:
        size = int(self.headers.get("Content-Length", "0"))
        if not 0 < size <= MAX_FRAME or self.headers.get("Content-Type") != "image/jpeg":
            raise ValueError("Expected a JPEG frame under 400 KB")
        frame_bytes = self.rfile.read(size)
        if not frame_bytes.startswith(b"\xff\xd8"):
            raise ValueError("Invalid JPEG frame")
        frame_id = self.server.active_store.record_camera_frame(frame_bytes)
        self._json(200, {"ok": True, "frameId": frame_id})

    def do_POST(self) -> None:
        path = urlsplit(self.path).path
        if path not in KNOWN_POST_ROUTES:
            self._json(404, {"error": "Unknown API endpoint"})
            return
        try:
            if path in CONTROL_POST_ROUTES and int(self.headers.get("Content-Length", "0")):
                self._read_json()

            if path == "/api/vision/start":
                result = self.server.start_vision()
                self._json(200 if result.get("available") else 503, result)
                return
            if path == "/api/vision/stop":
                self._json(200, self.server.stop_vision())
                return
            if path == "/api/vision/stream":
                self._handle_vision_stream_post()
                return
            if path == "/api/vision/frame":
                self._handle_vision_frame_post()
                return
            if path == "/api/training/start":
                started = self.server.training.start()
                result = self.server.training.snapshot()
                if not started:
                    result["error"] = "A training worker already owns this output."
                self._json(202 if started else 409, result)
                return
            if path == "/api/training/stop":
                stopped = self.server.training.stop()
                result = self.server.training.snapshot()
                if not stopped:
                    result["error"] = "This server has no running training worker."
                self._json(200 if stopped else 409, result)
                return
            if path == "/api/frame":
                self._handle_camera_frame_post()
                return

            data = self._read_json(MAX_STATE_JSON if path == "/api/state" else MAX_JSON)
            if not isinstance(data, dict):
                raise ValueError("Expected JSON object")
            if path == "/api/intent":
                self._json(
                    200,
                    interpret(
                        data.get("text"),
                        data.get("environment", "city"),
                        data.get("history"),
                    ),
                )
                return
            if path == "/api/state":
                self.server.active_store.update_state(data)
                self._json(200, {"ok": True})
                return
            self._json(404, {"error": "Unknown API endpoint"})
        except ModelUnavailable as error:
            self._json(503, {"error": str(error)})
        except (ValueError, json.JSONDecodeError, RuntimeError) as error:
            self._json(400, {"error": str(error)})


def _close_global_vision() -> None:
    global VISION
    with VISION_LOCK:
        with STORE.lock:
            vision = VISION
            VISION = None
            STORE.clear_vision()
        if vision is not None:
            vision.close()


def open_high_performance_browser(url: str) -> None:
    """Prefer dedicated GPU adapter on Windows hybrid laptops when opening a Chromium browser."""
    if os.name == "nt":
        program_roots = [
            os.environ.get("ProgramFiles", r"C:\Program Files"),
            os.environ.get("ProgramFiles(x86)", r"C:\Program Files (x86)"),
            os.environ.get("LOCALAPPDATA", ""),
        ]
        candidates = [
            r"Google\Chrome\Application\chrome.exe",
            r"Microsoft\Edge\Application\msedge.exe",
            r"BraveSoftware\Brave-Browser\Application\brave.exe",
        ]
        for base in program_roots:
            if not base:
                continue
            for rel in candidates:
                exe = Path(base) / rel
                if exe.is_file():
                    try:
                        subprocess.Popen(
                            [str(exe), "--force_high_performance_gpu", url],
                            stdout=subprocess.DEVNULL,
                            stderr=subprocess.DEVNULL,
                            creationflags=getattr(subprocess, "DETACHED_PROCESS", 0),
                        )
                        return
                    except OSError:
                        pass
        for cmd in ("chrome", "msedge", "brave"):
            found = shutil.which(cmd)
            if found:
                try:
                    subprocess.Popen(
                        [found, "--force_high_performance_gpu", url],
                        stdout=subprocess.DEVNULL,
                        stderr=subprocess.DEVNULL,
                    )
                    return
                except OSError:
                    pass
    webbrowser.open(url)


def main() -> None:
    parser = argparse.ArgumentParser(description="Ya Rab Ostorha standalone Three.js game")
    parser.add_argument("--host", default="127.0.0.1")
    parser.add_argument("--port", type=int, default=8000)
    parser.add_argument(
        "--check",
        action="store_true",
        help="Check local game files without starting a server",
    )
    parser.add_argument("--open-browser", action="store_true")
    args = parser.parse_args()

    missing = [name for name in REQUIRED_GAME_FILES if not (ROOT / name).is_file()]
    if missing:
        parser.error(
            "Missing game files: "
            + ", ".join(missing)
            + ". Run npm ci and npm run build:dashboard."
        )
    if args.check:
        chase_status = verify_ppo_checkpoint()
        print(json.dumps({
            "ok": True,
            "manualReady": True,
            "mode": "threejs",
            "externalSimulator": False,
            "url": f"http://{args.host}:{args.port}/",
            "checkpoints": {
                CHASE_CHECKPOINT: {
                    "ready": chase_status == "ready",
                    "status": chase_status,
                },
            },
        }))
        return

    server = Server((args.host, args.port), Handler)
    url = f"http://{args.host}:{server.server_port}/"
    print(f"Three.js: {url}", flush=True)
    try:
        if args.open_browser:
            open_high_performance_browser(url)
        server.serve_forever()
    except KeyboardInterrupt:
        print("Three.js server stopped.", flush=True)
    finally:
        try:
            server.server_close()
        finally:
            _close_global_vision()


def _interrupt_server(_signum: int, _frame: Any) -> None:
    raise KeyboardInterrupt


if __name__ == "__main__":
    signal.signal(signal.SIGTERM, _interrupt_server)
    if hasattr(signal, "SIGBREAK"):
        signal.signal(signal.SIGBREAK, _interrupt_server)
    main()
