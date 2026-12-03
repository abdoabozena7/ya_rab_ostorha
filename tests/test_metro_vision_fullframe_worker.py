import base64
from contextlib import redirect_stderr, redirect_stdout
import io
import json
from types import SimpleNamespace
import unittest
from unittest.mock import Mock, patch

from backend.computer_vision import MODEL_SHA256, build_model_descriptor
from tools import metro_vision_fullframe_worker as worker


class FullFrameWorkerTests(unittest.TestCase):
    def test_audit_38_protocol_dispatches_only_the_original_view(self):
        # A 640x360 JPEG header; the pixel decoder is stubbed for this dispatch test.
        jpeg = bytes.fromhex("ffd8ffc00011080168028003011100021100031100"
                             "ffda000c03010002110311003f0000ffd9")
        frame = {
            "schema": 1, "streamId": "audit", "frameId": 10, "simulationTimeS": 0.5,
            "camera": {"width": 640, "height": 360, "fovYDeg": 76, "headingRad": 0,
                       "groundY": 0.12, "position": {"x": 0, "y": 1.3, "z": 2.1}},
            "ego": {"x": 0, "z": 0, "headingRad": 0, "speedMps": 4,
                    "lengthM": 4.2, "widthM": 1.85},
            "imageJpegBase64": base64.b64encode(jpeg).decode("ascii"),
        }
        image, tensor = object(), object()
        decoder = SimpleNamespace(
            decode_image=Mock(return_value=image),
            image_tensor=Mock(return_value=(tensor, 0.65, 640, 360)),
        )
        finding = {"box": [100, 180, 120, 210], "classId": 0, "confidence": 0.82}
        infer = Mock(return_value=[finding])

        def fake_initialize(detector):
            detector.model = build_model_descriptor(MODEL_SHA256)
            detector.detector = decoder
            detector.stream, detector.retired = None, set()
            detector.last_id = detector.last_time = -1

        requests = "".join(json.dumps({"type": "frame", "requestId": i, "frame": frame}) + "\n"
                           for i in (1, 2))
        stdout, stderr = io.StringIO(), io.StringIO()
        with (patch.object(worker.PixelDetector, "__init__", fake_initialize),
              patch.object(worker.FullFrameDetector, "_infer_view", infer),
              patch("sys.stdin", io.StringIO(requests)),
              redirect_stdout(stdout), redirect_stderr(stderr)):
            self.assertEqual(worker.run_worker(), 0)

        ready, response, duplicate = map(json.loads, stdout.getvalue().splitlines())
        self.assertEqual(ready["type"], "ready")
        self.assertEqual(ready["model"], {
            **build_model_descriptor(MODEL_SHA256), "method": "onnxruntime-yolox-tiny-416-full",
        })
        self.assertEqual((response["type"], response["requestId"]), ("result", 1))
        result = response["result"]
        for key in ("streamId", "frameId", "simulationTimeS", "camera", "ego"):
            self.assertEqual(result[key], frame[key])
        self.assertEqual(result["model"], ready["model"])
        self.assertEqual(result["detections"], [{
            "box": finding["box"], "label": "person", "confidence": 0.82,
        }])
        self.assertEqual((duplicate["type"], duplicate["requestId"]), ("error", 2))
        self.assertIn("nonmonotonic", duplicate["error"])
        decoder.decode_image.assert_called_once_with(jpeg)
        decoder.image_tensor.assert_called_once_with(image)
        infer.assert_called_once_with(tensor, 0.65, 640, 360)
