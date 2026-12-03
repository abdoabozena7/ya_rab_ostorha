"""Offline admission/lifecycle tests; injected runtimes are not neural proof."""

import base64
import copy
import json
import math
from pathlib import Path
import subprocess
import sys
import threading
import time
import types
import unittest
from unittest.mock import patch

from backend.computer_vision import (
    MODEL_ID,
    MODEL_METHOD,
    MODEL_PATH,
    MODEL_PROVIDER,
    MODEL_SHA256,
    SubprocessVisionRuntime,
    VisionService,
    VisionWorkerRuntime,
    WORKER_PYTHON,
    build_model_descriptor,
    capabilities,
    describe_cv_architecture,
    focus_region,
    merge_view_detections,
    parse_jpeg_dimensions,
    validate_frame,
)
from backend.computer_vision import contracts as cv_contracts
from backend.computer_vision import service as cv_service
from backend.computer_vision import transport as cv_transport


JPEG_BASE64 = (
    "/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAYEBQYFBAYGBQYHBwYIChAKCgkJChQODwwQFxQYGBcUFhYaHSUfGhsj"
    "HBYWICwgIyYnKSopGR8tMC0oMCUoKSj/2wBDAQcHBwoIChMKChMoGhYaKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgo"
    "KCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCj/wAARCAAgACADASIAAhEBAxEB/8QAHwAAAQUBAQEBAQEAAAAAAAAA"
    "AAECAwQFBgcICQoL/8QAtRAAAgEDAwIEAwUFBAQAAAF9AQIDAAQRBRIhMUEGE1FhByJxFDKBkaEII0KxwRVS0fAk"
    "M2JyggkKFhcYGRolJicoKSo0NTY3ODk6Q0RFRkdISUpTVFVWV1hZWmNkZWZnaGlqc3R1dnd4eXqDhIWGh4iJipKT"
    "lJWWl5iZmqKjpKWmp6ipqrKztLW2t7i5usLDxMXGx8jJytLT1NXW19jZ2uHi4+Tl5ufo6erx8vP09fb3+Pn6/8QA"
    "HwEAAwEBAQEBAQEBAQAAAAAAAAECAwQFBgcICQoL/8QAtREAAgECBAQDBAcFBAQAAQJ3AAECAxEEBSExBhJBUQdh"
    "cRMiMoEIFEKRobHBCSMzUvAVYnLRChYkNOEl8RcYGRomJygpKjU2Nzg5OkNERUZHSElKU1RVVldYWVpjZGVmZ2hp"
    "anN0dXZ3eHl6goOEhYaHiImKkpOUlZaXmJmaoqOkpaanqKmqsrO0tba3uLm6wsPExcbHyMnK0tPU1dbX2Nna4uPk"
    "5ebn6Onq8vP09fb3+Pn6/9oADAMBAAIRAxEAPwDMooooAKKKKACiiigAooooA//Z"
)


def frame(frame_id=0, simulation_time=0, stream="unit-stream"):
    return {
        "schema": 1, "streamId": stream, "frameId": frame_id,
        "simulationTimeS": simulation_time, "imageJpegBase64": JPEG_BASE64,
        "camera": {
            "width": 32, "height": 32, "fovYDeg": 76,
            "position": {"x": 0, "y": 1.3, "z": 2.1},
            "headingRad": 0, "groundY": 0.12,
        },
        "ego": {"x": 0, "z": 0, "headingRad": 0, "speedMps": 4,
                "lengthM": 4.2, "widthM": 1.85},
    }


def unit_result(observation):
    result = {key: copy.deepcopy(observation[key]) for key in
              ("streamId", "frameId", "simulationTimeS", "camera", "ego")}
    result.update({
        "width": 32, "height": 32, "latencyMs": 1,
        "model": build_model_descriptor(MODEL_SHA256), "detections": [], "status": "ready",
    })
    return result


class UnitRuntime:
    """Explicit test double for orchestration, not a detector substitute."""

    def __init__(self):
        self.alive = True
        self.entered = threading.Event()
        self.release = threading.Event()
        self.release.set()
        self.frames = []
        self.transform = lambda value: value
        self.starts = 0

    def start(self):
        self.starts += 1
        return build_model_descriptor(MODEL_SHA256)

    def infer(self, observation):
        self.frames.append(copy.deepcopy(observation))
        self.entered.set()
        if not self.release.wait(timeout=2):
            raise RuntimeError("Unit runtime deliberately blocked")
        if not self.alive:
            raise RuntimeError("Unit runtime closed")
        return self.transform(unit_result(observation))

    def close(self):
        self.alive = False
        self.release.set()


class FocusViewGeometryTests(unittest.TestCase):
    def test_fixed_focus_uses_only_camera_dimensions_and_maps_local_pixel_boxes(self):
        region = focus_region(640, 360)
        self.assertEqual(region, (160, 90, 320, 180))
        local = {"classId": 0, "box": [20.5, 30, 40.5, 90], "confidence": .72,
                 "label": "person", "labelAr": "شخص"}
        observed = merge_view_detections([([local], region[:2])], 640, 360)
        self.assertEqual(observed, [{
            "box": [180.5, 120, 200.5, 180], "label": "person", "confidence": .72,
        }])
        self.assertEqual(focus_region(641, 361), (160, 90, 320, 180))
        self.assertIsNone(focus_region(32, 32))

    def test_overlapping_views_keep_one_actual_highest_score_per_semantic_label(self):
        full = [
            {"classId": 0, "box": [355, 170, 380, 210], "confidence": .4},
            {"classId": 0, "box": [100, 100, 120, 140], "confidence": .5},
            {"classId": 2, "box": [355, 170, 380, 210], "confidence": .8},
        ]
        focused = [
            {"classId": 0, "box": [196, 80, 221, 120], "confidence": .7},
            {"classId": 7, "box": [195, 80, 220, 120], "confidence": .6},
        ]
        observed = merge_view_detections([(full, (0, 0)), (focused, (160, 90))], 640, 360)
        self.assertEqual(observed, [
            {"box": [355, 170, 380, 210], "label": "vehicle", "confidence": .8},
            {"box": [356, 170, 381, 210], "label": "person", "confidence": .7},
            {"box": [100, 100, 120, 140], "label": "person", "confidence": .5},
        ])

    def test_clipping_and_unsupported_classes_cannot_create_extra_semantic_findings(self):
        findings = [
            {"classId": 0, "box": [-5, -4, 20, 40], "confidence": .6},
            {"classId": 16, "box": [5, 5, 30, 40], "confidence": .9},
            {"classId": 0, "box": [700, 10, 710, 20], "confidence": .8},
        ]
        self.assertEqual(merge_view_detections([(findings, (0, 0))], 640, 360), [
            {"box": [0, 0, 20, 40], "label": "person", "confidence": .6},
        ])


class PixelAdmissionTests(unittest.TestCase):
    def test_actual_rgb_jpeg_header_and_metadata_are_copied(self):
        original = frame()
        admitted, pixels = validate_frame(original)
        self.assertEqual(pixels[:2], b"\xff\xd8")
        self.assertEqual(parse_jpeg_dimensions(pixels), (32, 32))
        original["camera"]["position"]["x"] = 20
        self.assertEqual(admitted["camera"]["position"]["x"], 0)
        without_schema = frame()
        del without_schema["schema"]
        self.assertEqual(validate_frame(without_schema)[0]["frameId"], 0)

    def test_unknown_truth_keys_are_rejected_at_every_metadata_level(self):
        for path, key in (
            ((), "actors"), ((), "scenarioId"), ((), "futurePath"),
            (("camera",), "world"), (("camera",), "mount"),
            (("camera", "position"), "actorId"), (("ego",), "intent"),
            (("ego",), "sensorHits"),
        ):
            with self.subTest(path=path, key=key):
                observation = frame()
                target = observation
                for part in path:
                    target = target[part]
                target[key] = {"truth": True}
                with self.assertRaisesRegex(ValueError, "unknown/missing"):
                    VisionService().submit(observation)

    def test_audit_11_camera_calibration_accepts_independent_optional_fields(self):
        for calibration in (
            {"pitchRad": -math.pi / 2}, {"rollRad": math.pi}, {"geometrySupported": False},
            {"pitchRad": math.pi / 2, "rollRad": -math.pi, "geometrySupported": True},
        ):
            with self.subTest(calibration=calibration):
                observation = frame()
                observation["camera"].update(calibration)
                self.assertEqual(validate_frame(observation)[0], observation)

    def test_audit_11_camera_calibration_rejects_invalid_orientation_and_geometry(self):
        for key, value in (
            ("pitchRad", True), ("pitchRad", None), ("pitchRad", float("nan")),
            ("pitchRad", math.pi / 2 + 0.01), ("pitchRad", -math.pi / 2 - 0.01),
            ("rollRad", "0"), ("rollRad", float("-inf")),
            ("rollRad", math.pi + 0.01), ("rollRad", -math.pi - 0.01),
            ("geometrySupported", 0), ("geometrySupported", None),
        ):
            with self.subTest(key=key, value=value):
                observation = frame()
                observation["camera"][key] = value
                with self.assertRaisesRegex(ValueError, rf"camera\.{key}"):
                    validate_frame(observation)

    def test_audit_11_unsupported_geometry_preserves_pixels_not_planar_height(self):
        observation = frame()
        camera = observation["camera"]
        camera["position"]["y"] = camera["groundY"]
        with self.assertRaisesRegex(ValueError, "above its declared flat ground"):
            validate_frame(observation)
        camera["geometrySupported"] = False
        self.assertEqual(validate_frame(observation)[0], observation)
        camera["groundY"] = float("inf")
        with self.assertRaisesRegex(ValueError, r"camera\.groundY"):
            validate_frame(observation)

    def test_nonfinite_boolean_negative_and_unbounded_metadata_are_rejected(self):
        for path, value in (
            (("schema",), True), (("frameId",), True), (("frameId",), 1.0),
            (("frameId",), -1), (("frameId",), 2 ** 53),
            (("simulationTimeS",), float("nan")), (("simulationTimeS",), -0.1),
            (("simulationTimeS",), True), (("camera", "width"), True),
            (("camera", "height"), 1081), (("camera", "fovYDeg"), float("inf")),
            (("camera", "position", "x"), False), (("ego", "speedMps"), True),
            (("ego", "lengthM"), 0), (("streamId",), ""), (("streamId",), "x" * 81),
        ):
            with self.subTest(path=path, value=value):
                observation = frame()
                target = observation
                for part in path[:-1]:
                    target = target[part]
                target[path[-1]] = value
                with self.assertRaises(ValueError):
                    validate_frame(observation)

    def test_bad_non_rgb_oversize_and_mismatched_images_are_rejected(self):
        pixels = base64.b64decode(JPEG_BASE64)
        for encoded in (
            "not base64", JPEG_BASE64 + "\n", base64.b64encode(b"\x89PNG\r\n").decode(),
            base64.b64encode(pixels[:-2]).decode(), "a" * (cv_contracts.MAX_BASE64_CHARS + 1),
            base64.b64encode(pixels.replace(b"\xff\xc0\x00\x11\x08", b"\xff\xc0\x00\x11\x0c")).decode(),
        ):
            with self.subTest(encoded=encoded[:30]):
                observation = frame()
                observation["imageJpegBase64"] = encoded
                with self.assertRaises(ValueError):
                    validate_frame(observation)
        observation = frame()
        observation["camera"]["width"] = 64
        with self.assertRaisesRegex(ValueError, "dimensions"):
            validate_frame(observation)


class VisionServiceUnitTests(unittest.TestCase):
    def setUp(self):
        self.runtimes = []
        self.runtime = None

        def build_unit_runtime():
            runtime = UnitRuntime()
            self.runtimes.append(runtime)
            self.runtime = runtime
            return runtime

        self.service = VisionService(runtime_factory=build_unit_runtime)
        self.addCleanup(self.service.close)
        self.assertTrue(self.service.start()["available"])

    def wait_for_frame(self, stream, frame_id):
        deadline = time.monotonic() + 2
        while time.monotonic() < deadline:
            observed = self.service.snapshot(stream)
            if observed["result"] is not None and observed["result"]["frameId"] == frame_id:
                return observed
            time.sleep(0.002)
        self.fail(f"No unit frame {frame_id}: {self.service.snapshot(stream)}")

    def test_sync_boundary_returns_exact_provenance_and_rejects_repeated_time_identity(self):
        first = self.service.process_frame(frame(3, 0.4))
        self.assertEqual(first["frameId"], 3)
        self.assertEqual(first["ego"], frame()["ego"])
        for observation in (frame(3, 0.5), frame(2, 0.6), frame(4, 0.3)):
            with self.subTest(observation=observation["frameId"]), self.assertRaises(ValueError):
                self.service.submit(observation)
        self.assertEqual(self.service.process_frame(frame(5, 0.5))["frameId"], 5)

    def test_audit_11_worker_must_preserve_exact_optional_calibration(self):
        observation = frame()
        observation["camera"].update(pitchRad=0.1, rollRad=-0.2, geometrySupported=False)
        first = self.service.process_frame(observation)
        self.assertEqual(first["camera"], observation["camera"])
        self.assertIs(first["camera"]["geometrySupported"], False)

        def change_geometry_type(result):
            result["camera"]["geometrySupported"] = 0
            return result

        self.runtime.transform = change_geometry_type
        observation["frameId"] += 1
        with self.assertRaisesRegex(ValueError, "changed frame provenance: camera"):
            self.service.process_frame(observation)
        self.assertIsNone(self.service.snapshot(observation["streamId"])["result"])

    def test_audit_30_registered_stream_rejects_delayed_unseen_frame_and_previous_generation(self):
        acknowledge = self.service.register_stream
        self.assertEqual(acknowledge("camera-b", 2), {"streamId": "camera-b", "generation": 2})
        with self.assertRaisesRegex(ValueError, "current"):
            self.service.submit(frame(stream="camera-a"))
        for stream, generation in (("camera-a", 1), ("camera-b", 1), ("camera-a", 2)):
            with self.subTest(stream=stream, generation=generation), self.assertRaises(ValueError):
                acknowledge(stream, generation)

        observation = frame(12, 1.2, "camera-b")
        self.assertEqual(self.service.process_frame(observation), unit_result(observation))
        self.assertEqual(acknowledge("camera-b", 2), {"streamId": "camera-b", "generation": 2})
        self.assertEqual(self.service.snapshot("camera-b")["result"], unit_result(observation))
        with self.assertRaisesRegex(ValueError, "monotonically"):
            self.service.submit(observation)
        with self.assertRaises(ValueError):
            acknowledge("camera-b", 3)

        self.assertEqual(acknowledge("camera-c", 4), {"streamId": "camera-c", "generation": 4})
        with self.assertRaises(ValueError):
            acknowledge("camera-b", 5)
        self.assertIsNone(self.service.snapshot("camera-b")["result"])
        next_observation = frame(stream="camera-c")
        self.assertEqual(self.service.process_frame(next_observation), unit_result(next_observation))
        self.assertEqual(self.runtime.frames, [observation, next_observation])

    def test_audit_30_registration_validates_exact_token_and_safe_generation(self):
        register = self.service.register_stream
        for token in ("", "a" * 81, " a", "a b", "a\n", "\u00e9", 1):
            with self.subTest(token=token), self.assertRaisesRegex(ValueError, "streamId"):
                register(token, 0)
        for generation in (True, 1.0, -1, 2 ** 53, float("inf"), "1", None):
            with self.subTest(generation=generation), self.assertRaisesRegex(ValueError, "generation"):
                register("camera", generation)
        token = "!" + "~" * 79
        self.assertEqual(register(token, 0), {"streamId": token, "generation": 0})
        highest = 2 ** 53 - 1
        self.assertEqual(register("camera", highest), {"streamId": "camera", "generation": highest})

    def test_audit_30_stream_bound_survives_warm_start_and_resets_on_restart(self):
        for generation in range(cv_contracts.MAX_STREAMS):
            current = self.service.register_stream(f"camera-{generation}", generation)
        self.assertTrue(self.service.start()["available"])
        with self.assertRaisesRegex(ValueError, "Stream limit"):
            self.service.register_stream("camera-over-limit", cv_contracts.MAX_STREAMS)
        self.assertEqual(
            self.service.register_stream(current["streamId"], current["generation"]), current,
        )
        self.service.close()
        with self.assertRaises(RuntimeError):
            self.service.register_stream("camera-0", 0)
        self.assertTrue(self.service.start()["available"])
        self.assertEqual(len(self.runtimes), 2)
        self.assertEqual(self.service.register_stream("camera-0", 0),
                         {"streamId": "camera-0", "generation": 0})
        self.assertEqual(self.service.process_frame(frame(stream="camera-0"))["streamId"], "camera-0")

    def test_audit_30_dequeued_old_work_cannot_reenter_worker_after_registration(self):
        dequeued, dispatch = threading.Event(), threading.Event()
        self.addCleanup(dispatch.set)
        execute = self.service._execute

        def delay_old_dispatch(pending):
            if pending[0]["streamId"] == "camera-a":
                dequeued.set()
                dispatch.wait(timeout=2)
            return execute(pending)

        with patch.object(self.service, "_execute", side_effect=delay_old_dispatch):
            self.service.register_stream("camera-a", 1)
            self.service.submit(frame(stream="camera-a"))
            self.assertTrue(dequeued.wait(timeout=1))
            self.service.register_stream("camera-b", 2)
            self.service.process_frame(frame(stream="camera-b"))
            dispatch.set()
            self.service.submit(frame(1, 0.1, "camera-b"))
            self.wait_for_frame("camera-b", 1)
        self.assertEqual([item["streamId"] for item in self.runtime.frames], ["camera-b", "camera-b"])

    def test_validated_legacy_probe_can_claim_only_the_first_implicit_stream(self):
        invalid = frame(stream="invalid")
        invalid["imageJpegBase64"] = "invalid"
        with self.assertRaises(ValueError):
            self.service.submit(invalid)
        observation = frame(3, 0.3)
        first = self.service.process_frame(observation)
        with self.assertRaises(ValueError):
            self.service.submit(frame(stream="unregistered"))
        self.service.register_stream(observation["streamId"], 0)
        self.assertEqual(self.service.snapshot(observation["streamId"])["result"], first)
        with self.assertRaisesRegex(ValueError, "monotonically"):
            self.service.submit(observation)

    def test_latest_slot_replaces_work_and_never_uses_mutated_admitted_metadata(self):
        self.runtime.release.clear()
        self.service.submit(frame(1, 0.1))
        self.assertTrue(self.runtime.entered.wait(timeout=1))
        self.service.submit(frame(2, 0.2))
        newest = frame(3, 0.3)
        self.assertEqual(self.service.submit(newest)["frameId"], 3)
        newest["ego"]["x"] = 800
        self.runtime.release.set()
        observed = self.wait_for_frame("unit-stream", 3)
        self.assertEqual([item["frameId"] for item in self.runtime.frames], [1, 3])
        self.assertEqual(observed["result"]["ego"]["x"], 0)

    def test_new_stream_discards_inflight_result_and_retired_stream_cannot_return(self):
        self.service.register_stream("unit-stream", 1)
        self.runtime.release.clear()
        self.service.submit(frame(50, 5))
        self.assertTrue(self.runtime.entered.wait(timeout=1))
        self.service.submit(frame(51, 5.1))
        self.service.register_stream("new-stream", 2)
        self.service.submit(frame(0, 0, "new-stream"))
        self.assertIsNone(self.service.snapshot("unit-stream")["result"])
        self.assertIsNone(self.service.snapshot("new-stream")["result"])
        self.runtime.release.set()
        self.wait_for_frame("new-stream", 0)
        self.assertIsNone(self.service.snapshot("unit-stream")["result"])
        self.assertEqual([item["frameId"] for item in self.runtime.frames], [50, 0])
        with self.assertRaisesRegex(ValueError, "Retired"):
            self.service.submit(frame(52, 5.2))

    def test_expired_result_and_slow_inference_are_explicitly_unavailable(self):
        clock = [10.0]
        with patch.object(cv_service, "time", types.SimpleNamespace(monotonic=lambda: clock[0])):
            self.service.process_frame(frame())
            clock[0] = 10.75
            expired = self.service.snapshot("unit-stream")
            self.assertEqual(expired["status"], "stale")
            self.assertFalse(expired["available"])
            self.assertIsNone(expired["result"])
            self.runtime.transform = lambda result: (clock.__setitem__(0, 11.6) or result)
            clock[0] = 10.8
            with self.assertRaisesRegex(RuntimeError, "expired"):
                self.service.process_frame(frame(1, 0.1))
            self.assertEqual(self.service.snapshot("unit-stream")["status"], "stale")

    def test_bad_worker_data_cannot_inherit_a_good_result_and_valid_input_recovers(self):
        self.service.process_frame(frame())
        for field, value in (("future", []), ("latencyMs", float("nan")), ("frameId", True)):
            with self.subTest(field=field):
                self.runtime.transform = lambda result: dict(result, **{field: value})
                current = self.service._last_id + 1
                with self.assertRaises((ValueError, RuntimeError)):
                    self.service.process_frame(frame(current, current / 10))
                snapshot = self.service.snapshot("unit-stream")
                self.assertEqual(snapshot["status"], "error")
                self.assertFalse(snapshot["available"])
                self.assertIsNone(snapshot["result"])
        self.runtime.transform = lambda result: result
        self.assertEqual(self.service.process_frame(frame(4, 0.4))["frameId"], 4)
        self.assertTrue(self.service.snapshot("unit-stream")["available"])

    def test_disconnection_close_and_repeated_start_do_not_leave_resources(self):
        self.assertTrue(self.service.start()["available"])
        self.assertEqual(self.runtime.starts, 1)
        self.service.process_frame(frame())
        self.runtime.alive = False
        self.assertEqual(self.service.snapshot("unit-stream")["status"], "error")
        self.assertIsNone(self.service.snapshot("unit-stream")["result"])
        thread = self.service._thread
        self.service.close()
        self.service.close()
        self.assertFalse(thread.is_alive())
        self.assertEqual(self.service.snapshot("unit-stream")["status"], "disabled")
        with self.assertRaises(RuntimeError):
            self.service.submit(frame())

    def test_start_acknowledges_a_live_worker_but_does_not_refresh_a_stale_camera(self):
        clock = [10.0]
        with patch.object(cv_service, "time", types.SimpleNamespace(monotonic=lambda: clock[0])):
            self.service.process_frame(frame())
            clock[0] += 1
            start = self.service.start()
            self.assertTrue(start["available"])
            self.assertIsNone(start["result"])
            self.assertEqual(self.runtime.starts, 1)
            self.assertFalse(self.service.snapshot("unit-stream")["available"])
            self.service.register_stream("new-stream", 0)
            self.assertEqual(self.service.snapshot("new-stream")["status"], "loading")
            self.assertEqual(self.service.process_frame(frame(1, 0.1, "new-stream"))["streamId"], "new-stream")

    def test_closing_while_work_is_inflight_prevents_late_publication(self):
        self.service.register_stream("unit-stream", 0)
        self.runtime.release.clear()
        self.service.submit(frame())
        self.assertTrue(self.runtime.entered.wait(timeout=1))
        self.service.submit(frame(1, 0.1))
        thread = self.service._thread
        self.service.close()
        self.assertFalse(thread.is_alive())
        self.assertFalse(self.runtime.alive)
        self.assertEqual([item["frameId"] for item in self.runtime.frames], [0])
        self.assertIsNone(self.service.snapshot("unit-stream")["result"])
        self.assertEqual(self.service.snapshot("unit-stream")["status"], "disabled")


class StandardLibraryAndTransportTests(unittest.TestCase):
    def test_default_import_is_stdlib_only_and_never_starts_a_process(self):
        script = (
            "import json,sys; "
            "from backend.computer_vision import VisionService,capabilities,describe_cv_architecture; "
            "import backend.computer_vision.worker; "
            "s=VisionService(); "
            "arch=describe_cv_architecture(); "
            "print(json.dumps({'status':s.snapshot('x')['status'],'domain':arch['domain'],"
            "'heavy':[n for n in ('cv2','numpy','onnxruntime') if n in sys.modules]}))"
        )
        observed = subprocess.run(
            [sys.executable, "-S", "-B", "-c", script], cwd=cv_contracts.ROOT,
            text=True, capture_output=True, timeout=10, check=True,
        )
        self.assertEqual(
            json.loads(observed.stdout),
            {"status": "disabled", "domain": "computer_vision", "heavy": []},
        )
        self.assertEqual(observed.stderr, "")

    def test_absent_runtime_is_an_error_not_an_empty_ready_detection(self):
        missing_python = cv_contracts.ROOT / "not-installed-python.exe"
        service = VisionService(
            runtime_factory=lambda: SubprocessVisionRuntime(worker_python=missing_python),
        )
        self.addCleanup(service.close)
        with patch.object(cv_transport.subprocess, "Popen") as popen:
            observed = service.start()
            popen.assert_not_called()
        self.assertEqual(observed["status"], "error")
        self.assertFalse(observed["available"])
        self.assertIn("interpreter is missing", observed["error"])
        self.assertIsNone(observed["result"])

    def protocol_runtime(self, script):
        # These are actual stdlib child processes, explicitly not model checks.
        runtime = SubprocessVisionRuntime(
            command=[sys.executable, "-S", "-B", "-u", "-c", script],
            worker_python=Path(sys.executable),
            model_path=Path(__file__),
            startup_timeout_s=0.2,
            rpc_timeout_s=0.1,
        )
        self.addCleanup(runtime.close)
        return runtime

    def test_startup_timeout_kills_and_joins_the_owned_protocol_process(self):
        runtime = self.protocol_runtime("import time; time.sleep(20)")
        with self.assertRaisesRegex(RuntimeError, "startup timed out"):
            runtime.start()
        self.assertIsNotNone(runtime.process.poll())
        self.assertTrue(all(not thread.is_alive() for thread in runtime.threads))

    def test_rpc_timeout_and_wrong_tensor_readiness_cannot_report_success(self):
        ready = {
            "type": "ready", "model": build_model_descriptor(MODEL_SHA256), "threads": 2,
            "inputShape": [1, 3, 416, 416], "outputShape": [1, 3549, 85],
        }
        script = f"import time; print({json.dumps(ready)!r}, flush=True); time.sleep(20)"
        runtime = self.protocol_runtime(script)
        runtime.start()
        with self.assertRaisesRegex(RuntimeError, "inference timed out"):
            runtime.infer(frame())
        self.assertIsNotNone(runtime.process.poll())
        self.assertTrue(all(not thread.is_alive() for thread in runtime.threads))
        ready["inputShape"] = [1, 3, 640, 640]
        script = f"import time; print({json.dumps(ready)!r}, flush=True); time.sleep(20)"
        wrong = self.protocol_runtime(script)
        with self.assertRaisesRegex(RuntimeError, "tensors"):
            wrong.start()
        self.assertIsNotNone(wrong.process.poll())


class ArchitectureAndDependencyInjectionTests(unittest.TestCase):
    def test_describe_cv_architecture_reports_strict_boundary_and_pipeline_stages(self):
        architecture = describe_cv_architecture()
        self.assertEqual(architecture["domain"], "computer_vision")
        self.assertEqual(architecture["activeModel"], {
            "id": MODEL_ID,
            "method": MODEL_METHOD,
            "provider": MODEL_PROVIDER,
            "inputResolution": [416, 416],
            "cameraStreamResolution": [640, 360],
            "weightsPath": ".cache/models/cv/yolox_tiny.onnx",
            "weightsSha256": MODEL_SHA256,
            "installed": MODEL_PATH.is_file(),
        })
        self.assertEqual(architecture["workerEnvironment"], {
            "pythonPath": ".venv-perception/Scripts/python.exe",
            "installed": WORKER_PYTHON.is_file(),
        })
        self.assertEqual(len(architecture["inputBoundary"]), 3)
        self.assertIn("640x360 front-camera RGB JPEG bytes", architecture["inputBoundary"])
        self.assertIn("world.actors ground-truth coordinates", architecture["forbiddenInputs"])
        self.assertIn("world.statics colliders", architecture["forbiddenInputs"])
        self.assertEqual(len(architecture["pipelineStages"]), 5)
        self.assertTrue(
            architecture["pipelineStages"][0].startswith("backend/computer_vision/contracts.py:")
        )
        self.assertTrue(
            architecture["pipelineStages"][-1].startswith("src/computer_vision/visual-speed-policy.js:")
        )

        missing = cv_contracts.ROOT / "nonexistent-cv-artifact"
        with (
            patch.object(cv_contracts, "MODEL_PATH", missing),
            patch.object(cv_contracts, "WORKER_PYTHON", missing),
            patch.object(cv_service, "MODEL_PATH", missing),
            patch.object(cv_service, "WORKER_PYTHON", missing),
        ):
            uninstalled = describe_cv_architecture()
            self.assertFalse(uninstalled["activeModel"]["installed"])
            self.assertFalse(uninstalled["workerEnvironment"]["installed"])
            disabled_caps = capabilities()
            self.assertEqual(disabled_caps["status"], "disabled")
            self.assertFalse(disabled_caps["available"])
            self.assertIn("interpreter is missing", disabled_caps["error"])
            self.assertIn("weights are missing", disabled_caps["error"])

    def test_vision_service_constructor_di_accepts_protocol_runtimes_and_rejects_noncallables(self):
        with self.assertRaises(TypeError):
            VisionService(runtime_factory="not-a-callable")

        default_service = VisionService()
        self.assertIs(default_service._runtime_factory, SubprocessVisionRuntime)
        default_runtime = SubprocessVisionRuntime()
        self.addCleanup(default_runtime.close)
        self.assertIsInstance(default_runtime, VisionWorkerRuntime)

        injected_instances = []

        def custom_factory():
            instance = UnitRuntime()
            injected_instances.append(instance)
            return instance

        service = VisionService(runtime_factory=custom_factory)
        self.addCleanup(service.close)
        self.assertEqual(injected_instances, [])

        started = service.start()
        self.assertTrue(started["available"])
        self.assertEqual(len(injected_instances), 1)
        self.assertIs(service._runtime, injected_instances[0])
        self.assertIsInstance(injected_instances[0], VisionWorkerRuntime)

        # Warm start reuses active injected runtime without calling factory again.
        self.assertTrue(service.start()["available"])
        self.assertEqual(len(injected_instances), 1)

        # Restart after close requests a fresh runtime from the injected factory.
        service.close()
        self.assertIsNone(service._runtime)
        self.assertFalse(injected_instances[0].alive)
        self.assertTrue(service.start()["available"])
        self.assertEqual(len(injected_instances), 2)
        self.assertIs(service._runtime, injected_instances[1])


if __name__ == "__main__":
    unittest.main()
