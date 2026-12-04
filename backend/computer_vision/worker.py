"""Isolated YOLOX-Tiny JSON-lines worker; importing this module loads no CV packages.

Run inside `.venv-perception` via:
    python -B -u -m backend.computer_vision.worker --worker
"""

import hashlib
import json
import sys
import time

from .contracts import (
    DEFAULT_WORKER_THREADS,
    MAX_BASE64_CHARS,
    MAX_SAFE_INTEGER,
    MAX_STREAMS,
    MODEL_PATH,
    MODEL_PROVIDER,
    MODEL_SHA256,
    build_model_descriptor,
    validate_frame,
    validate_keys,
    validate_number,
)
from .focus_fusion import focus_region, merge_view_detections


class PixelDetector:
    """Load the pinned YOLOX-Tiny ONNX model, verify SHA-256/tensors, and fuse views."""

    threads = DEFAULT_WORKER_THREADS

    def __init__(self):
        if not MODEL_PATH.is_file():
            raise RuntimeError(f"Pinned YOLOX-Tiny weights are missing: {MODEL_PATH}")
        digest = hashlib.sha256(MODEL_PATH.read_bytes()).hexdigest()
        if digest != MODEL_SHA256:
            raise RuntimeError("Existing YOLOX-Tiny weights do not match the selected SHA-256")
        from . import detector

        self.detector = detector
        self.threads = DEFAULT_WORKER_THREADS
        detector.cv2.setNumThreads(1)
        options = detector.ort.SessionOptions()
        options.intra_op_num_threads = self.threads
        options.inter_op_num_threads = 1
        options.execution_mode = detector.ort.ExecutionMode.ORT_SEQUENTIAL
        options.graph_optimization_level = detector.ort.GraphOptimizationLevel.ORT_ENABLE_ALL
        options.enable_cpu_mem_arena = True
        options.enable_mem_pattern = True
        options.add_session_config_entry("session.set_denormal_as_zero", "1")
        options.log_severity_level = 3
        self.session = detector.ort.InferenceSession(
            str(MODEL_PATH),
            options,
            providers=[MODEL_PROVIDER],
        )
        inputs, outputs = self.session.get_inputs(), self.session.get_outputs()
        if (
            len(inputs) != 1
            or inputs[0].shape != [1, 3, 416, 416]
            or inputs[0].type != "tensor(float)"
            or len(outputs) != 1
            or outputs[0].shape != [1, 3549, 85]
            or outputs[0].type != "tensor(float)"
        ):
            raise RuntimeError("Pinned YOLOX model has unexpected input/output tensors")
        if self.session.get_providers() != [MODEL_PROVIDER]:
            raise RuntimeError("Selected CPU execution provider was not activated")
        self.input_name = inputs[0].name
        self.output_name = outputs[0].name
        self._canvas_u8 = detector.np.full((416, 416, 3), 114, dtype=detector.np.uint8)
        self._tensor_f32 = detector.np.empty((1, 3, 416, 416), dtype=detector.np.float32)
        self._ort_feed = {
            self.input_name: detector.ort.OrtValue.ortvalue_from_numpy(self._tensor_f32)
        }
        warmup = detector.np.full((1, 3, 416, 416), 114, dtype=detector.np.float32)
        output = self.session.run(None, {self.input_name: warmup})[0]
        if output.shape != (1, 3549, 85) or not detector.np.isfinite(output).all():
            raise RuntimeError("YOLOX tensor readiness inference failed")
        self.model = build_model_descriptor(digest)
        self.stream = None
        self.retired = set()
        self.last_id = -1
        self.last_time = -1

    def ready(self) -> dict:
        """Return the worker readiness handshake payload."""
        return {
            "type": "ready",
            "model": self.model,
            "threads": self.threads,
            "inputShape": [1, 3, 416, 416],
            "outputShape": [1, 3549, 85],
        }

    def _infer_view(self, tensor, ratio, width, height):
        if tensor is getattr(self, "_tensor_f32", None):
            output = self.session.run_with_ort_values(
                [self.output_name], self._ort_feed
            )[0].numpy()
        else:
            output = self.session.run(None, {self.input_name: tensor})[0]
        if not self.detector.np.isfinite(output).all():
            raise RuntimeError("YOLOX produced nonfinite detector output")
        return self.detector.decode(output, ratio, width, height)

    def _admit_stream_frame(self, frame):
        admitted, jpeg = validate_frame(frame)
        stream = admitted["streamId"]
        if stream in self.retired:
            raise ValueError("Worker rejected a retired stream")
        if stream != self.stream:
            if len(self.retired) >= MAX_STREAMS - 1:
                raise ValueError("Worker stream limit reached")
            if self.stream is not None:
                self.retired.add(self.stream)
            self.stream = stream
            self.last_id = self.last_time = -1
        if admitted["frameId"] <= self.last_id or admitted["simulationTimeS"] < self.last_time:
            raise ValueError("Worker rejected nonmonotonic frame identity/time")
        self.last_id, self.last_time = admitted["frameId"], admitted["simulationTimeS"]
        return admitted, jpeg

    def process(self, frame) -> dict:
        """Admit a camera frame, run full + central half-crop inference, and fuse detections."""
        started = time.perf_counter()
        admitted, jpeg = self._admit_stream_frame(frame)
        image = self.detector.decode_image(jpeg)
        tensor, ratio, width, height = self.detector.image_tensor_into(
            image, self._canvas_u8, self._tensor_f32
        )
        if (width, height) != (admitted["camera"]["width"], admitted["camera"]["height"]):
            raise ValueError("Decoded JPEG dimensions disagree with camera metadata")
        views = [(self._infer_view(tensor, ratio, width, height), (0, 0))]
        region = focus_region(width, height)
        if region is not None:
            x, y, crop_width, crop_height = region
            crop_tensor, crop_ratio, _, _ = self.detector.image_tensor_into(
                image[y:y + crop_height, x:x + crop_width],
                self._canvas_u8,
                self._tensor_f32,
            )
            views.append((self._infer_view(crop_tensor, crop_ratio, crop_width, crop_height), (x, y)))
        detections = merge_view_detections(views, width, height)
        return {
            "streamId": admitted["streamId"],
            "frameId": admitted["frameId"],
            "simulationTimeS": admitted["simulationTimeS"],
            "camera": admitted["camera"],
            "ego": admitted["ego"],
            "width": width,
            "height": height,
            "latencyMs": round((time.perf_counter() - started) * 1000, 3),
            "model": self.model,
            "detections": detections,
            "status": "ready",
        }


def reject_nonfinite_constant(value):
    """Reject NaN/Infinity tokens during JSON request parsing."""
    raise ValueError(f"Nonfinite JSON number: {value}")


def strict_json_object(pairs) -> dict:
    """Build a dict from JSON key-value pairs while rejecting duplicate keys."""
    result = {}
    for key, value in pairs:
        if key in result:
            raise ValueError(f"Duplicate JSON field: {key}")
        result[key] = value
    return result


def send_worker_message(message: dict) -> None:
    """Serialize one compact JSON-line reply to stdout and flush immediately."""
    sys.stdout.write(json.dumps(message, allow_nan=False, separators=(",", ":")) + "\n")
    sys.stdout.flush()


def run_worker(detector_factory=PixelDetector) -> int:
    """Run the bounded stdin/stdout JSON-lines inference loop (`0` on EOF, `1` on startup failure)."""
    try:
        detector = detector_factory()
        send_worker_message(detector.ready())
    except Exception as error:
        message = f"{type(error).__name__}: {error}"[:2000]
        send_worker_message({"type": "error", "error": message})
        print(message, file=sys.stderr, flush=True)
        return 1

    while True:
        line = sys.stdin.readline(MAX_BASE64_CHARS + 16_384)
        if not line:
            return 0
        request_id = None
        try:
            if not line.endswith("\n"):
                raise ValueError("Worker request exceeds the bounded protocol")
            request = json.loads(
                line,
                parse_constant=reject_nonfinite_constant,
                object_pairs_hook=strict_json_object,
            )
            validate_keys(request, {"type", "requestId", "frame"}, "worker request")
            request_id = validate_number(
                request["requestId"],
                "requestId",
                1,
                MAX_SAFE_INTEGER,
                integer=True,
            )
            if request["type"] != "frame":
                raise ValueError("Unsupported worker request")
            result = detector.process(request["frame"])
            send_worker_message({"type": "result", "requestId": request_id, "result": result})
        except Exception as error:
            message = f"{type(error).__name__}: {error}"[:2000]
            send_worker_message({"type": "error", "requestId": request_id, "error": message})
            print(message, file=sys.stderr, flush=True)


if __name__ == "__main__":
    if sys.argv[1:] != ["--worker"]:
        print("Use --worker for the owned local pixel-detector subprocess.", file=sys.stderr)
        raise SystemExit(2)
    raise SystemExit(run_worker())
