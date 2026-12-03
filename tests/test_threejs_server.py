import base64
import http.client
import io
import json
import os
import shutil
import socket
import subprocess
import sys
import threading
import time
import unittest
from concurrent.futures import ThreadPoolExecutor
from contextlib import contextmanager, redirect_stdout
from pathlib import Path
from unittest.mock import patch
from urllib.error import HTTPError, URLError
from urllib.request import Request, urlopen
from uuid import uuid4

from backend.computer_vision import VisionService
from backend.reinforcement import (
    CHASE_PPO_CHECKPOINT_REL,
    MAX_CHECKPOINT_BYTES,
    PRIMARY_PPO_MODEL_ID,
    PolicyTrainingService,
    TrainingJob,
    describe_rl_architecture,
    inspect_ppo_checkpoint,
    training_service,
    verify_ppo_checkpoint,
)
from backend.threejs import nlp, server
from backend.threejs.store import TelemetryStore
from tests.test_threejs_vision import JPEG_BASE64, UnitRuntime, frame


class ThreeJsServerTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.http = server.Server(("127.0.0.1", 0), server.Handler)
        cls.thread = threading.Thread(target=cls.http.serve_forever, daemon=True)
        cls.thread.start()
        cls.base = f"http://127.0.0.1:{cls.http.server_port}"

    @classmethod
    def tearDownClass(cls):
        cls.http.shutdown()
        cls.http.server_close()
        cls.thread.join()

    def setUp(self):
        self.previous_store = server.STORE
        server.STORE = server.Store()

    def tearDown(self):
        server.STORE = self.previous_store

    def request(self, path, data=None, method=None, content_type="application/json", *, base=None):
        body = data if isinstance(data, bytes) else None if data is None else json.dumps(data).encode()
        request = Request((base or self.base) + path, data=body, method=method,
                          headers={"Content-Type": content_type})
        return urlopen(request, timeout=5)

    def post_json(self, path, data, status=200, *, base=None):
        if status >= 400:
            with self.assertRaises(HTTPError) as raised:
                self.request(path, data, base=base)
            with raised.exception as response:
                self.assertEqual(response.code, status)
                return json.load(response)
        with self.request(path, data, base=base) as response:
            self.assertEqual(response.status, status)
            return json.load(response)

    @contextmanager
    def training_server(self):
        with server.Server(("127.0.0.1", 0), server.Handler) as http:
            http.training.log = Path(os.devnull)
            thread = threading.Thread(target=http.serve_forever, daemon=True)
            thread.start()
            try:
                yield f"http://127.0.0.1:{http.server_port}"
            finally:
                http.shutdown()
                thread.join()

    def test_audit_06_metro_typed_and_transcribed_intent_reach_the_optional_model(self):
        inputs = (("وديني السوق", "market"), ("عايز أجيب عيش من الفرن", "district-bakery"))
        completions = []
        for _, destination in inputs:
            intent = {"action": "navigate", "destination": destination,
                      "meaning": "Visit a Metro place", "message": "On the way."}
            response = {"model": nlp.MODEL_ID, "choices": [{"message": {"content": json.dumps(intent)}}]}
            completions.append(io.BytesIO(json.dumps(response).encode()))

        with patch.object(nlp, "urlopen", side_effect=completions) as model:
            for text, destination in inputs:
                result = self.post_json("/api/intent", {"text": text, "environment": "metro", "history": []})
                self.assertEqual((result["action"], result["destination"]), ("navigate", destination))
        self.assertEqual(model.call_count, 2)
        for call, (text, destination) in zip(model.call_args_list, inputs):
            request = call.args[0]
            self.assertTrue(request.full_url.endswith("/v1/chat/completions"))
            payload = json.loads(request.data)
            self.assertEqual(payload["messages"][-1], {"role": "user", "content": text})
            allowed = payload["response_format"]["schema"]["properties"]["destination"]["enum"]
            self.assertIn(destination, allowed)
            self.assertNotIn("lab-north", allowed)

        with patch.object(nlp, "urlopen", side_effect=URLError("model offline")) as model:
            self.assertIn("Choose a place from the buttons", self.post_json(
                "/api/intent", {"text": inputs[0][0], "environment": "metro"}, 503)["error"])
            self.assertEqual(self.post_json(
                "/api/intent", {"text": inputs[0][0], "environment": "not-a-world"}, 400)["error"],
                "Unknown environment")
        model.assert_called_once()

    def test_audit_30_stream_replacement_clears_the_preview_in_admission_order(self):
        registration = "/api/vision/stream"
        preview = "/api/vision/frame"
        a = {"streamId": "camera-a", "generation": 1}
        b = {"streamId": "camera-b", "generation": 2}
        service = VisionService(runtime_factory=UnitRuntime)
        self.addCleanup(service.close)
        original_submit = service.submit
        preview_lock = server.STORE.lock
        old_unlocked, release = threading.Event(), threading.Event()
        old_request = None
        held_at_admission = False

        def observe_submit(observation):
            nonlocal old_request, held_at_admission
            result = original_submit(observation)
            if observation["streamId"] == a["streamId"] and observation["frameId"] == 2:
                old_request = threading.current_thread()
                held_at_admission = preview_lock.locked()
            return result

        class HoldOldAfterUnlock:
            def __enter__(self):
                preview_lock.acquire()

            def __exit__(self, *_):
                preview_lock.release()
                if threading.current_thread() is old_request:
                    old_unlocked.set()
                    if not release.wait(5):
                        raise RuntimeError("Replacement registration did not finish")

        def assert_no_preview():
            with self.assertRaises(HTTPError) as raised:
                self.request(preview)
            with raised.exception as response:
                self.assertEqual(response.code, 404)

        with patch.object(server, "VISION", None), \
                patch.object(server, "VisionService", return_value=service):
            self.post_json(registration, a, 503)
            self.assertTrue(self.post_json("/api/vision/start", {})["available"])
            self.assertEqual(self.post_json(registration, a), a)
            self.post_json(preview, frame(1, 0.1, a["streamId"]), 202)
            with self.request(preview) as response:
                self.assertEqual(response.headers["X-Frame-Id"], "1")
                self.assertEqual(response.read(), base64.b64decode(JPEG_BASE64))

            with patch.object(service, "submit", side_effect=observe_submit), \
                    patch.object(server.STORE, "lock", HoldOldAfterUnlock()), ThreadPoolExecutor(1) as requests:
                old = requests.submit(self.post_json, preview, frame(2, 0.2, a["streamId"]), 202)
                try:
                    self.assertTrue(old_unlocked.wait(3))
                    self.assertTrue(held_at_admission, "the admitted frame did not hold the preview lock")
                    self.assertEqual(self.post_json(registration, b), b)
                finally:
                    release.set()
                self.assertEqual(old.result(timeout=5)["frameId"], 2)
            assert_no_preview()
            self.post_json(preview, frame(0, 0, "delayed-first-stream"), 400)
            self.post_json(registration, a, 400)
            self.post_json(registration, {**b, "generation": True}, 400)
            self.post_json(preview, frame(7, 0.3, b["streamId"]), 202)
            self.post_json(preview, frame(7, 0.4, b["streamId"]), 400)
            self.assertEqual(self.post_json(registration, b), b)
            with self.request(preview) as response:
                self.assertEqual(response.headers["X-Frame-Id"], "7")
                self.assertEqual(response.read(), base64.b64decode(JPEG_BASE64))
            self.post_json("/api/vision/stop", {})
            assert_no_preview()

    def test_audit_34_only_the_training_owner_can_stop_and_reap_the_worker(self):
        # All owners in this test share one lease, but concurrent suites and the game do not.
        fixture_weights = server.ROOT / f".audit-34-{uuid4().hex}.json"
        fixture_lock = fixture_weights.with_suffix(".lock")
        popen = subprocess.Popen
        children = []

        def spawn(command, *args, **kwargs):
            if command[1] != str(training_service.ROOT / "tools" / "train-policy.mjs"):
                return popen(command, *args, **kwargs)
            self.assertEqual(command[2], str(fixture_weights))
            child = popen([sys.executable, "-B", "-S", "-c", "import time; time.sleep(60)"], *args, **kwargs)
            children.append(child)
            return child

        def cleanup_children():
            for child in children:
                if child.poll() is None:
                    child.kill()
                child.wait(timeout=5)

        def probe_lock():
            result = subprocess.run(
                [sys.executable, "-B", "-S", "-c",
                 "import sys; from pathlib import Path; "
                 "from backend.reinforcement.training_service import claim_file_lease; "
                 "lease = claim_file_lease(Path(sys.argv[1])); "
                 "print('busy' if lease is None else 'available')",
                 str(fixture_lock)], cwd=server.ROOT, capture_output=True, text=True, timeout=5, check=True,
            )
            return result.stdout.strip()

        self.addCleanup(fixture_lock.unlink, missing_ok=True)
        self.addCleanup(cleanup_children)
        with patch.object(server, "TrainingJob", side_effect=lambda: TrainingJob(fixture_weights)), \
                patch.object(training_service.shutil, "which", return_value=sys.executable), \
                patch.object(training_service.subprocess, "Popen", side_effect=spawn):
            with self.training_server() as owner:
                with self.training_server() as competitor:
                    self.assertTrue(self.post_json("/api/training/start", {}, 202, base=owner)["running"])
                    rejected = self.post_json("/api/training/start", {}, 409, base=competitor)
                    self.assertIn("owns this output", rejected["error"])
                    self.assertFalse(rejected["running"])
                    self.post_json("/api/training/stop", {}, 409, base=competitor)
                self.assertEqual(len(children), 1)
                self.assertEqual(probe_lock(), "busy")
                self.assertIsNone(children[0].poll(), "nonowner shutdown stopped another server's child")
                with patch.object(children[0], "terminate", side_effect=PermissionError("denied by fixture")):
                    failed = self.post_json("/api/training/stop", {}, 400, base=owner)
                    self.assertIn("Could not stop and reap the owned training worker", failed["error"])
                    self.assertEqual(probe_lock(), "busy")

            self.assertIsNotNone(children[0].returncode, "owner shutdown did not reap its worker")
            self.assertEqual(probe_lock(), "available")
            with self.training_server() as next_owner:
                self.post_json("/api/training/start", {}, 202, base=next_owner)
                stopped = self.post_json("/api/training/stop", {}, base=next_owner)
                self.assertFalse(stopped["running"])
                self.assertIsNotNone(stopped["exitCode"])

    def test_audit_43_check_reports_optional_chase_readiness_without_blocking_manual(self):
        name = "public/threejs/pako-chase-ppo.json"
        checkpoint = server.ROOT / name
        real_open = Path.open
        shipped = checkpoint.read_bytes()

        for status, contents in (("ready", shipped), ("missing", None), ("invalid", b"not-json"),
                                 ("unapproved", shipped + b"\n")):
            def open_fixture(path, *args, **kwargs):
                if path == checkpoint:
                    if contents is None:
                        raise FileNotFoundError(checkpoint)
                    return io.BytesIO(contents)
                return real_open(path, *args, **kwargs)

            with self.subTest(status=status), patch.object(Path, "open", open_fixture):
                stdout = io.StringIO()
                with patch.object(sys, "argv", ["server", "--check"]), redirect_stdout(stdout):
                    server.main()
                report = json.loads(stdout.getvalue())
                self.assertTrue(report["ok"])
                self.assertTrue(report["manualReady"])
                self.assertEqual(report["checkpoints"][name], {"ready": status == "ready", "status": status})
                if status == "missing":
                    def serve_manual(http):
                        with ThreadPoolExecutor(1) as pool:
                            base = f"http://127.0.0.1:{http.server_port}"
                            health = pool.submit(self.request, "/api/health", base=base)
                            http.timeout = 3
                            http.handle_request()
                            with health.result(timeout=5) as response:
                                self.assertTrue(json.load(response)["ok"])
                    with patch.object(sys, "argv", ["server", "--port", "0"]), redirect_stdout(stdout), \
                            patch.object(server.Server, "serve_forever", serve_manual):
                        server.main()

    def test_root_serves_the_real_game_bundle_and_local_player_model(self):
        with self.request("/") as response:
            html = response.read().decode()
        self.assertIn("/public/threejs/game.bundle.js", html)
        self.assertNotIn("dashboard.bundle.js", html)
        for path, prefix in (
            ("/public/threejs/game.bundle.js", None),
            ("/public/threejs/game.styles.css", None),
            ("/assets/models/vehicles/player-concept.glb", b"glTF"),
        ):
            with self.subTest(path=path), self.request(path) as response:
                body = response.read()
                self.assertGreater(len(body), 1000)
                if prefix:
                    self.assertTrue(body.startswith(prefix))
        with self.request("/", method="HEAD") as response:
            self.assertEqual(response.status, 200)
            self.assertEqual(response.read(), b"")

    def test_health_identifies_a_standalone_game_without_external_simulator(self):
        with self.request("/api/health") as response:
            health = json.load(response)
        self.assertTrue(health["ok"])
        self.assertEqual(health["mode"], "threejs")
        self.assertFalse(health["externalSimulator"])

    def test_browser_and_camera_burst_survives_a_delayed_accept_loop(self):
        clients = []
        with server.Server(("127.0.0.1", 0), server.Handler) as http:
            try:
                for _ in range(12):
                    client = socket.create_connection(http.server_address, timeout=0.5)
                    clients.append(client)
                    client.sendall(b"GET /api/health HTTP/1.0\r\nHost: localhost\r\n\r\n")
                thread = threading.Thread(target=http.serve_forever, daemon=True)
                thread.start()
                try:
                    for client in clients:
                        client.settimeout(3)
                        response = b""
                        while block := client.recv(4096):
                            response += block
                        headers, body = response.split(b"\r\n\r\n", 1)
                        self.assertIn(b"200 OK", headers)
                        self.assertEqual(json.loads(body)["mode"], "threejs")
                finally:
                    http.shutdown()
                    thread.join()
            finally:
                for client in clients:
                    client.close()

    def test_polling_reuses_one_connection_and_consumes_control_bodies(self):
        connection = http.client.HTTPConnection(*self.http.server_address, timeout=3)
        try:
            connection.request("GET", "/api/health")
            response = connection.getresponse()
            self.assertEqual(json.load(response)["mode"], "threejs")
            original_socket = connection.sock
            self.assertIsNotNone(original_socket)
            connection.request("POST", "/api/vision/stop", b"{}",
                               {"Content-Type": "application/json"})
            response = connection.getresponse()
            self.assertEqual(json.load(response)["status"], "disabled")
            self.assertIs(connection.sock, original_socket)
            connection.request("GET", "/api/state")
            response = connection.getresponse()
            self.assertFalse(json.load(response)["connected"])
            self.assertIs(connection.sock, original_socket)
        finally:
            connection.close()

    def test_unread_oversized_body_closes_without_poisoning_the_next_request(self):
        connection = http.client.HTTPConnection(*self.http.server_address, timeout=3)
        try:
            connection.request("POST", "/api/state", b"{}",
                               {"Content-Length": str(server.MAX_STATE_JSON + 1)})
            response = connection.getresponse()
            self.assertEqual(response.status, 400)
            self.assertTrue(response.will_close)
            response.read()
            connection.request("GET", "/api/health")
            response = connection.getresponse()
            self.assertEqual(json.load(response)["mode"], "threejs")
        finally:
            connection.close()

    def test_observations_round_trip_and_invalid_updates_preserve_the_last_state(self):
        state = {"speedKmh": 22, "mode": "auto", "position": {"x": 10, "z": 20}}
        with self.request("/api/state", state):
            pass
        with self.assertRaises(HTTPError) as raised:
            self.request("/api/state", {"unknown": "value"})
        self.assertEqual(raised.exception.code, 400)
        with self.request("/api/state") as response:
            observed = json.load(response)
        self.assertEqual(observed["position"], state["position"])
        self.assertEqual(observed["speedKmh"], 22)
        self.assertTrue(observed["connected"])

    def test_optional_camera_detection_is_explicitly_off_without_model_dependencies(self):
        with self.request("/api/detections") as response:
            result = json.load(response)
        self.assertFalse(result["available"])
        self.assertEqual(result["status"], "disabled")
        self.assertIsNone(result["result"])
        self.assertEqual(result["latestFrameId"], 0)
        self.assertIn("/api/vision/start", result["error"])
        jpeg_bytes = base64.b64decode(JPEG_BASE64)
        with self.request("/api/frame", jpeg_bytes, content_type="image/jpeg") as frame_response:
            self.assertEqual(json.load(frame_response)["frameId"], 1)
        with self.request("/api/detections") as after_frame:
            self.assertEqual(json.load(after_frame)["latestFrameId"], 1)
        with self.request("/api/training") as response:
            self.assertFalse(json.load(response)["running"])

    def test_private_files_and_native_engine_routes_are_not_served(self):
        paths = (
            "/.git/HEAD", "/.runtime-proof/active.json", "/backend/server.py",
            "/config/dashboard-preferences.json", "/public/../README.md",
            "/api/simulation/state", "/legacy/carla-dashboard/index.html",
        )
        for path in paths:
            for method in ("GET", "HEAD"):
                with self.subTest(path=path, method=method), self.assertRaises(HTTPError) as raised:
                    self.request(path, method=method)
                self.assertEqual(raised.exception.code, 404)
        with self.assertRaises(HTTPError) as raised:
            self.request("/api/simulation/start", {})
        self.assertEqual(raised.exception.code, 404)

    def test_public_module_entrypoint_checks_files_without_site_packages(self):
        result = subprocess.run(
            [sys.executable, "-S", "-m", "backend.threejs.server", "--check"],
            cwd=server.ROOT, capture_output=True, text=True, timeout=20, check=True,
        )
        self.assertEqual(json.loads(result.stdout)["mode"], "threejs")
        self.assertEqual(result.stderr, "")

    @unittest.skipUnless(sys.platform == "win32", "Windows launcher integration")
    def test_both_windows_launchers_use_the_standalone_entrypoint(self):
        powershell = shutil.which("powershell.exe")
        self.assertIsNotNone(powershell)
        for name in ("Start-YA-RAB-OSTORHA.ps1", "Run-Project.ps1"):
            with self.subTest(launcher=name):
                result = subprocess.run(
                    [powershell, "-NoProfile", "-File", str(server.ROOT / name), "-Check"],
                    cwd=server.ROOT, capture_output=True, text=True, timeout=20, check=False,
                )
                self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
                report = json.loads(result.stdout)
                self.assertEqual(report["mode"], "threejs")
                self.assertFalse(report["externalSimulator"])

    def test_duplicate_port_bind_raises_oserror_immediately(self):
        self.assertFalse(server.Server.allow_reuse_address)
        with self.assertRaises(OSError):
            server.Server(self.http.server_address, server.Handler)
        with self.request("/api/health") as response:
            self.assertTrue(json.load(response)["ok"])

    def test_slow_vision_start_and_stop_do_not_block_state_polling(self):
        in_start = threading.Event()
        in_close = threading.Event()

        class SlowVisionService:
            def start(self):
                in_start.set()
                time.sleep(0.6)
                return {
                    "schemaVersion": 1, "source": "camera-pixels",
                    "available": True, "status": "ready", "error": None, "result": None,
                }

            def close(self):
                in_close.set()
                time.sleep(0.6)

        with patch.object(server, "VISION", None), \
                patch.object(server, "VisionService", return_value=SlowVisionService()), \
                ThreadPoolExecutor(2) as pool:
            starting = pool.submit(self.post_json, "/api/vision/start", {})
            self.assertTrue(in_start.wait(timeout=2.0))
            started_at = time.monotonic()
            self.post_json("/api/state", {"speedKmh": 34, "mode": "auto"})
            with self.request("/api/state") as response:
                observed = json.load(response)
            state_elapsed = time.monotonic() - started_at
            self.assertLess(state_elapsed, 0.2)
            self.assertEqual(observed["speedKmh"], 34)
            self.assertTrue(observed["connected"])
            self.assertTrue(starting.result(timeout=3.0)["available"])

            stopping = pool.submit(self.post_json, "/api/vision/stop", {})
            self.assertTrue(in_close.wait(timeout=2.0))
            close_started_at = time.monotonic()
            with self.request("/api/state") as response:
                during_close = json.load(response)
            close_state_elapsed = time.monotonic() - close_started_at
            self.assertLess(close_state_elapsed, 0.2)
            self.assertEqual(during_close["speedKmh"], 34)
            self.assertEqual(stopping.result(timeout=3.0)["status"], "disabled")

    def test_verify_and_inspect_ppo_checkpoint_enforces_size_schema_and_allowlist(self):
        self.assertEqual(verify_ppo_checkpoint(), "ready")
        shipped_info = inspect_ppo_checkpoint()
        self.assertTrue(shipped_info["ready"])
        self.assertEqual(shipped_info["status"], "ready")
        self.assertEqual(shipped_info["path"], CHASE_PPO_CHECKPOINT_REL)
        self.assertEqual(shipped_info["algorithm"], PRIMARY_PPO_MODEL_ID)
        self.assertEqual(shipped_info["observation"], "dispatch-route-v2")
        self.assertIsInstance(shipped_info["updates"], int)
        self.assertIsInstance(shipped_info["transitions"], int)
        self.assertGreater(shipped_info["parameterCount"], 13000)

        fixture_dir = server.ROOT / f".rl-checkpoint-fixture-{uuid4().hex}"
        fixture_dir.mkdir(parents=True, exist_ok=True)
        self.addCleanup(shutil.rmtree, fixture_dir, True)

        missing_path = fixture_dir / "missing.json"
        self.assertEqual(verify_ppo_checkpoint(missing_path), "missing")
        missing_info = inspect_ppo_checkpoint(missing_path)
        self.assertFalse(missing_info["ready"])
        self.assertIsNone(missing_info["sha256"])
        self.assertIsNone(missing_info["parameterCount"])
        self.assertEqual(
            describe_rl_architecture(root=fixture_dir)["primaryModel"]["parameterCount"],
            14116,
        )

        # Opening a directory as a binary file triggers an OSError -> "unreadable".
        self.assertEqual(verify_ppo_checkpoint(fixture_dir), "unreadable")
        self.assertEqual(inspect_ppo_checkpoint(fixture_dir)["status"], "unreadable")

        invalid_json = fixture_dir / "invalid.json"
        invalid_json.write_bytes(b"{not-valid-json")
        self.assertEqual(verify_ppo_checkpoint(invalid_json), "invalid")

        bad_observation = fixture_dir / "bad-obs.json"
        bad_observation.write_text(json.dumps({"observation": 42, "weights": [0.1]}), encoding="utf-8")
        self.assertEqual(verify_ppo_checkpoint(bad_observation), "invalid")

        oversized = fixture_dir / "oversized.json"
        oversized.write_bytes(b" " * (MAX_CHECKPOINT_BYTES + 1))
        self.assertEqual(verify_ppo_checkpoint(oversized), "invalid")

        custom_ckpt = fixture_dir / "custom-ppo.json"
        custom_raw = json.dumps({
            "algorithm": PRIMARY_PPO_MODEL_ID,
            "observation": "dispatch-route-v2",
            "updates": 3,
            "transitions": 120,
            "weights": [0.25, -0.5, 0.75, 0.0],
        }).encode("utf-8")
        custom_ckpt.write_bytes(custom_raw)
        empty_allowlist = fixture_dir / "allowlist.json"
        empty_allowlist.write_text(json.dumps({"schema": 1, "verified": []}), encoding="utf-8")
        self.assertEqual(verify_ppo_checkpoint(custom_ckpt, empty_allowlist), "unapproved")
        unapproved_info = inspect_ppo_checkpoint(custom_ckpt, empty_allowlist)
        self.assertFalse(unapproved_info["ready"])
        self.assertEqual(unapproved_info["parameterCount"], 4)
        self.assertIsNotNone(unapproved_info["sha256"])

        approved_allowlist = fixture_dir / "approved.json"
        approved_allowlist.write_text(json.dumps({
            "schema": 1,
            "verified": [{
                "sha256": unapproved_info["sha256"],
                "observation": "dispatch-route-v2",
            }],
        }), encoding="utf-8")
        self.assertEqual(verify_ppo_checkpoint(custom_ckpt, approved_allowlist), "ready")
        self.assertTrue(inspect_ppo_checkpoint(custom_ckpt, approved_allowlist)["ready"])

    def test_rl_status_and_architecture_endpoints_expose_decoupled_cv_and_rl_contracts(self):
        with self.request("/api/rl/status") as rl_response:
            rl_status = json.load(rl_response)
        self.assertEqual(rl_status["domain"], "reinforcement_learning")
        self.assertEqual(rl_status["primaryModel"]["id"], PRIMARY_PPO_MODEL_ID)
        self.assertEqual(rl_status["primaryModel"]["checkpointPath"], CHASE_PPO_CHECKPOINT_REL)
        self.assertEqual(rl_status["primaryModel"]["status"], "ready")
        self.assertTrue(rl_status["primaryModel"]["ready"])
        self.assertEqual(rl_status["secondaryPolicy"]["id"], "tabular-q-learning")
        self.assertFalse(rl_status["secondaryPolicy"]["trainingJob"]["running"])
        self.assertEqual(len(rl_status["observationBoundary"]), 3)
        self.assertEqual(len(rl_status["safetyAuthority"]), 2)

        with self.request("/api/architecture") as arch_response:
            architecture = json.load(arch_response)
        self.assertTrue(architecture["ok"])
        self.assertEqual(architecture["service"], "ya-rab-ostorha-threejs")
        self.assertEqual(
            architecture["computerVision"]["activeModel"]["id"],
            "YOLOX-Tiny / COCO",
        )
        self.assertEqual(architecture["reinforcementLearning"], rl_status)
        self.assertEqual(architecture["separation"], {
            "sharedGroundTruthForbidden": True,
            "cvToRlCoupling": "decoupled-via-immutable-visual-decision-dto",
            "activeVirtualEnv": ".venv-perception",
        })

    def test_server_dependency_injection_isolates_store_training_and_vision(self):
        isolated_store = TelemetryStore()
        isolated_weights = server.ROOT / f".di-weights-{uuid4().hex}.json"
        self.addCleanup(isolated_weights.with_suffix(".lock").unlink, missing_ok=True)
        isolated_training = PolicyTrainingService(isolated_weights)
        isolated_vision = VisionService(runtime_factory=UnitRuntime)
        self.addCleanup(isolated_vision.close)

        with server.Server(
            ("127.0.0.1", 0),
            server.Handler,
            store=isolated_store,
            training=isolated_training,
            vision_service_factory=lambda: isolated_vision,
        ) as isolated_http:
            thread = threading.Thread(target=isolated_http.serve_forever, daemon=True)
            thread.start()
            isolated_base = f"http://127.0.0.1:{isolated_http.server_port}"
            try:
                self.post_json("/api/state", {"speedKmh": 58, "mode": "auto"}, base=isolated_base)
                with self.request("/api/state", base=isolated_base) as isolated_resp:
                    self.assertEqual(json.load(isolated_resp)["speedKmh"], 58)
                with self.request("/api/state") as default_resp:
                    self.assertEqual(json.load(default_resp)["speedKmh"], 0)

                started = self.post_json("/api/vision/start", {}, base=isolated_base)
                self.assertTrue(started["available"])
                self.assertIsNone(server.VISION)
            finally:
                isolated_http.shutdown()
                thread.join()


if __name__ == "__main__":
    unittest.main()
