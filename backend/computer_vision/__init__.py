"""Standalone Three.js pixel-only Computer Vision package (`python -S` safe).

Importing `backend.computer_vision` loads only standard-library contracts,
geometric view fusion, subprocess RPC transport, and lifecycle orchestration.
Heavy CV dependencies (`cv2`, `numpy`, `onnxruntime`) remain isolated inside
`.venv-perception` via `backend.computer_vision.worker`.
"""

from .contracts import (
    DEFAULT_WORKER_THREADS,
    MODEL_ID,
    MODEL_METHOD,
    MODEL_PATH,
    MODEL_PROVIDER,
    MODEL_SHA256,
    STALE_AFTER_S,
    WORKER_PYTHON,
    build_model_descriptor,
    build_vision_envelope,
    describe_cv_architecture,
    parse_jpeg_dimensions,
    validate_frame,
    validate_model_identity,
    validate_worker_result,
)
from .focus_fusion import focus_region, merge_view_detections
from .service import VisionService, capabilities
from .transport import (
    FrameInferenceError,
    SubprocessVisionRuntime,
    VisionWorkerRuntime,
)

__all__ = [
    "DEFAULT_WORKER_THREADS",
    "FrameInferenceError",
    "MODEL_ID",
    "MODEL_METHOD",
    "MODEL_PATH",
    "MODEL_PROVIDER",
    "MODEL_SHA256",
    "STALE_AFTER_S",
    "SubprocessVisionRuntime",
    "VisionService",
    "VisionWorkerRuntime",
    "WORKER_PYTHON",
    "build_model_descriptor",
    "build_vision_envelope",
    "capabilities",
    "describe_cv_architecture",
    "focus_region",
    "merge_view_detections",
    "parse_jpeg_dimensions",
    "validate_frame",
    "validate_model_identity",
    "validate_worker_result",
]
