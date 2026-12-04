"""Strict pixel-only Computer Vision contracts, schema validation, and architecture metadata.

Importing this module uses only the Python standard library (`python -S` safe)
and never imports OpenCV, NumPy, or ONNXRuntime.
"""

import base64
import binascii
import copy
import math
import os
from pathlib import Path


def _resolve_default_worker_threads() -> int:
    raw = os.environ.get("OSTORHA_CV_THREADS", "").strip()
    if raw:
        try:
            return max(1, min(16, int(raw)))
        except ValueError:
            pass
    return min(6, max(2, (os.cpu_count() or 4) // 2))


ROOT = Path(__file__).resolve().parents[2]
WORKER_PYTHON = ROOT / ".venv-perception" / "Scripts" / "python.exe"
MODEL_PATH = ROOT / ".cache" / "models" / "cv" / "yolox_tiny.onnx"
MODEL_SHA256 = "427cc366d34e27ff7a03e2899b5e3671425c262ea2291f88bb942bc1cc70b0f7"
MODEL_ID = "YOLOX-Tiny / COCO"
MODEL_METHOD = "onnxruntime-yolox-tiny-416-full+center-half"
MODEL_PROVIDER = "CPUExecutionProvider"
DEFAULT_WORKER_THREADS = _resolve_default_worker_threads()
MAX_JPEG_BYTES = 640_000
MAX_BASE64_CHARS = 4 * ((MAX_JPEG_BYTES + 2) // 3)
MAX_REPLY_CHARS = 65_536
MAX_STREAMS = 64
MAX_SAFE_INTEGER = 2 ** 53 - 1
STALE_AFTER_S = 0.75
STARTUP_TIMEOUT_S = 15.0
RPC_TIMEOUT_S = 4.0
CLOSE_TIMEOUT_S = 1.0


def build_model_descriptor(sha256=None) -> dict:
    """Build the canonical YOLOX-Tiny model identity descriptor."""
    return {
        "id": MODEL_ID,
        "method": MODEL_METHOD,
        "provider": MODEL_PROVIDER,
        "weightsSha256": sha256,
    }


def build_vision_envelope(status, available, model, error=None, result=None) -> dict:
    """Build an immutable camera-pixels status envelope for HTTP/service callers."""
    return {
        "schemaVersion": 1,
        "source": "camera-pixels",
        "status": status,
        "available": available,
        "model": copy.deepcopy(model),
        "error": error,
        "result": copy.deepcopy(result),
    }


def validate_keys(value, required, name, optional=()) -> None:
    """Reject non-dict objects, non-string keys, missing keys, or undeclared truth fields."""
    if type(value) is not dict:
        raise ValueError(f"{name} must be an object")
    actual = set(value)
    if not all(type(key) is str for key in actual):
        raise ValueError(f"{name} keys must be strings")
    extra = actual - set(required) - set(optional)
    missing = set(required) - actual
    if extra or missing:
        raise ValueError(f"{name} unknown/missing fields: {sorted(extra)}/{sorted(missing)}")


def validate_number(value, name, minimum=-1_000_000, maximum=1_000_000, integer=False):
    """Validate finite numeric bounds while strictly rejecting booleans."""
    if type(value) not in (int, float) or (integer and type(value) is not int):
        raise ValueError(f"{name} must be a {'whole ' if integer else ''}number, not a boolean")
    if (type(value) is float and not math.isfinite(value)) or not minimum <= value <= maximum:
        raise ValueError(f"{name} must be finite and within [{minimum}, {maximum}]")
    return value


def validate_stream_id(stream_id) -> None:
    """Ensure stream identifiers are bounded printable ASCII tokens."""
    if (
        type(stream_id) is not str
        or not stream_id
        or len(stream_id) > 80
        or any(ord(char) < 33 or ord(char) > 126 for char in stream_id)
    ):
        raise ValueError("streamId must be a nonempty printable token of at most 80 characters")


def parse_jpeg_dimensions(jpeg) -> tuple[int, int]:
    """Bound RGB JPEG geometry before handing bytes to the worker decoder."""
    if not jpeg.startswith(b"\xff\xd8") or not jpeg.endswith(b"\xff\xd9"):
        raise ValueError("imageJpegBase64 must contain a complete JPEG")
    offset = 2
    dimensions = None
    sof_markers = {
        0xC0, 0xC1, 0xC2, 0xC3, 0xC5, 0xC6, 0xC7,
        0xC9, 0xCA, 0xCB, 0xCD, 0xCE, 0xCF,
    }
    while offset < len(jpeg) - 2:
        if jpeg[offset] != 0xFF:
            raise ValueError("Invalid JPEG marker")
        while offset < len(jpeg) and jpeg[offset] == 0xFF:
            offset += 1
        if offset >= len(jpeg):
            break
        marker = jpeg[offset]
        offset += 1
        if marker in (0x00, 0xD8, 0xD9) or 0xD0 <= marker <= 0xD7:
            raise ValueError("Invalid JPEG header")
        if offset + 2 > len(jpeg):
            break
        length = int.from_bytes(jpeg[offset:offset + 2], "big")
        end = offset + length
        if length < 2 or end > len(jpeg) - 2:
            raise ValueError("Truncated JPEG segment")
        if marker in sof_markers:
            if marker not in (0xC0, 0xC1, 0xC2) or dimensions is not None or length != 17:
                raise ValueError("Unsupported JPEG encoding")
            if jpeg[offset + 2] != 8 or jpeg[offset + 7] != 3:
                raise ValueError("Camera JPEG must be 8-bit three-channel RGB")
            height = int.from_bytes(jpeg[offset + 3:offset + 5], "big")
            width = int.from_bytes(jpeg[offset + 5:offset + 7], "big")
            validate_number(width, "JPEG width", 32, 1920, integer=True)
            validate_number(height, "JPEG height", 32, 1080, integer=True)
            dimensions = (width, height)
        if marker == 0xDA:
            if dimensions is None or end >= len(jpeg) - 2:
                raise ValueError("JPEG has no RGB image scan")
            return dimensions
        offset = end
    raise ValueError("JPEG has no complete RGB image header")


def validate_frame(frame) -> tuple[dict, bytes]:
    """Return an independent, strictly admitted frame and its encoded pixels.

    Full JPEG decoding happens in the worker, not in the standard Python host.
    No unknown metadata is forwarded, including inside calibration/odometry.
    """
    validate_keys(
        frame,
        {"streamId", "frameId", "simulationTimeS", "imageJpegBase64", "camera", "ego"},
        "frame",
        optional={"schema"},
    )
    if "schema" in frame and (type(frame["schema"]) is not int or frame["schema"] != 1):
        raise ValueError("frame.schema must be 1")
    validate_stream_id(frame["streamId"])
    validate_number(frame["frameId"], "frameId", 0, MAX_SAFE_INTEGER, integer=True)
    validate_number(frame["simulationTimeS"], "simulationTimeS", 0, 1_000_000_000)

    camera = frame["camera"]
    validate_keys(
        camera,
        {"width", "height", "fovYDeg", "position", "headingRad", "groundY"},
        "camera",
        optional={"pitchRad", "rollRad", "geometrySupported"},
    )
    validate_number(camera["width"], "camera.width", 32, 1920, integer=True)
    validate_number(camera["height"], "camera.height", 32, 1080, integer=True)
    validate_number(camera["fovYDeg"], "camera.fovYDeg", 1, 175)
    validate_number(camera["headingRad"], "camera.headingRad")
    validate_number(camera["groundY"], "camera.groundY", -10_000, 10_000)
    if "pitchRad" in camera:
        validate_number(camera["pitchRad"], "camera.pitchRad", -math.pi / 2, math.pi / 2)
    if "rollRad" in camera:
        validate_number(camera["rollRad"], "camera.rollRad", -math.pi, math.pi)
    if "geometrySupported" in camera and type(camera["geometrySupported"]) is not bool:
        raise ValueError("camera.geometrySupported must be a boolean")
    validate_keys(camera["position"], {"x", "y", "z"}, "camera.position")
    for key, value in camera["position"].items():
        validate_number(value, f"camera.position.{key}")
    height_above_ground = camera["position"]["y"] - camera["groundY"]
    if camera.get("geometrySupported", True) and not 0.05 <= height_above_ground <= 20:
        raise ValueError("camera.position.y must be above its declared flat ground")

    ego = frame["ego"]
    validate_keys(ego, {"x", "z", "headingRad", "speedMps", "lengthM", "widthM"}, "ego")
    for key in ("x", "z", "headingRad"):
        validate_number(ego[key], f"ego.{key}")
    validate_number(ego["speedMps"], "ego.speedMps", -80, 80)
    validate_number(ego["lengthM"], "ego.lengthM", 0.1, 30)
    validate_number(ego["widthM"], "ego.widthM", 0.1, 10)

    encoded = frame["imageJpegBase64"]
    if type(encoded) is not str or not encoded or len(encoded) > MAX_BASE64_CHARS:
        raise ValueError("imageJpegBase64 exceeds the bounded camera payload")
    try:
        jpeg = base64.b64decode(encoded, validate=True)
    except (ValueError, binascii.Error) as error:
        raise ValueError("imageJpegBase64 is not strict base64") from error
    if len(jpeg) > MAX_JPEG_BYTES:
        raise ValueError("JPEG exceeds the bounded camera payload")
    if parse_jpeg_dimensions(jpeg) != (camera["width"], camera["height"]):
        raise ValueError("JPEG dimensions do not match camera calibration")
    return copy.deepcopy(frame), jpeg


def validate_model_identity(model) -> None:
    """Verify the worker loaded the exact pinned YOLOX-Tiny weights, method, and CPU provider."""
    if model != build_model_descriptor(MODEL_SHA256):
        raise RuntimeError("Vision worker did not load the pinned model/method/CPU provider")


def _same_json(left, right) -> bool:
    if type(left) is not type(right):
        return False
    if type(left) is dict:
        return left.keys() == right.keys() and all(
            _same_json(left[key], right[key]) for key in left
        )
    if type(left) is list:
        return len(left) == len(right) and all(
            _same_json(a, b) for a, b in zip(left, right)
        )
    return left == right


def validate_worker_result(result, frame) -> dict:
    """Verify worker output preserves frame provenance and bounded semantic detections."""
    validate_keys(
        result,
        {
            "streamId", "frameId", "simulationTimeS", "camera", "ego", "width", "height",
            "latencyMs", "model", "detections", "status",
        },
        "worker result",
    )
    for key in ("streamId", "frameId", "simulationTimeS", "camera", "ego"):
        if not _same_json(result[key], frame[key]):
            raise ValueError(f"Worker result changed frame provenance: {key}")
    if result["status"] != "ready":
        raise ValueError("Worker result is not ready")
    validate_model_identity(result["model"])
    width, height = frame["camera"]["width"], frame["camera"]["height"]
    if type(result["width"]) is not int or type(result["height"]) is not int:
        raise ValueError("Worker dimensions must be integers")
    if (result["width"], result["height"]) != (width, height):
        raise ValueError("Decoded dimensions do not match the admitted image")
    validate_number(result["latencyMs"], "latencyMs", 0, RPC_TIMEOUT_S * 1000)
    detections = result["detections"]
    if type(detections) is not list or len(detections) > 30:
        raise ValueError("Worker detections exceed the detector limit")
    for detection in detections:
        validate_keys(detection, {"box", "label", "confidence"}, "detection")
        if detection["label"] not in ("person", "vehicle"):
            raise ValueError("Unsupported semantic detector label")
        validate_number(detection["confidence"], "confidence", 0, 1)
        box = detection["box"]
        if type(box) is not list or len(box) != 4:
            raise ValueError("Detection box must contain four pixel coordinates")
        for index, value in enumerate(box):
            validate_number(value, "box", 0, width if index % 2 == 0 else height)
        if not box[0] < box[2] or not box[1] < box[3]:
            raise ValueError("Detection box has no pixel area")
    return result


def describe_cv_architecture() -> dict:
    """Return a structured manifest of the Computer Vision boundary and pipeline."""
    return {
        "domain": "computer_vision",
        "role": "Pixel-only front-camera object detection, dual-view footpoint fusion, 2D ground-plane Kalman tracking, and predictive pedestrian crossing safety speed/brake authority.",
        "activeModel": {
            "id": MODEL_ID,
            "method": MODEL_METHOD,
            "provider": MODEL_PROVIDER,
            "inputResolution": [416, 416],
            "cameraStreamResolution": [640, 360],
            "weightsPath": ".cache/models/cv/yolox_tiny.onnx",
            "weightsSha256": MODEL_SHA256,
            "installed": MODEL_PATH.is_file(),
        },
        "workerEnvironment": {
            "pythonPath": ".venv-perception/Scripts/python.exe",
            "installed": WORKER_PYTHON.is_file(),
        },
        "workerThreads": DEFAULT_WORKER_THREADS,
        "inputBoundary": [
            "640x360 front-camera RGB JPEG bytes",
            "camera calibration (fovYDeg, position, headingRad, pitchRad, rollRad, groundY)",
            "ego vehicle odometry (x, z, headingRad, speedMps, lengthM, widthM)",
        ],
        "forbiddenInputs": [
            "world.actors ground-truth coordinates",
            "world.statics colliders",
            "scripted pedestrian crossing flags or future paths",
        ],
        "pipelineStages": [
            "backend/computer_vision/contracts.py: strict JPEG + calibration + odometry admission",
            "backend/computer_vision/detector.py: YOLOX-Tiny 416x416 ONNX preprocessing & multi-stride NMS",
            "backend/computer_vision/focus_fusion.py: full-frame + 320x180 center-road crop fusion with footpoint protection",
            "src/computer_vision/visual-prediction.js: pinhole ground projection & 2D Kalman crossing forecast",
            "src/computer_vision/visual-speed-policy.js: graded speed cap (caution/slow/stop) & Chase pedestrian brake",
        ],
    }
