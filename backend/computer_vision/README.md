# Computer Vision Backend (`backend/computer_vision/`)

This package implements the strict pixel-only Computer Vision backend for the standalone Three.js simulation (`metro` City and Chase modes). The standard HTTP host (`python -S`) imports `backend.computer_vision` with **zero** third-party CV packages; neural inference runs exclusively inside an isolated `.venv-perception` child process.

## SOLID Module Architecture

- **`contracts.py`** *(Single Responsibility & Interface Segregation)*: Pinned model/runtime constants (`DEFAULT_WORKER_THREADS`), `build_model_descriptor()`, `build_vision_envelope()`, strict RGB JPEG header parsing (`parse_jpeg_dimensions`), camera calibration + ego odometry admission (`validate_frame`), worker provenance verification (`validate_worker_result`), and `describe_cv_architecture()`.
- **`detector.py`** *(Single Responsibility)*: Stateless YOLOX-Tiny `[1, 3, 416, 416] -> [1, 3549, 85]` preprocessing (`decode_image`, `image_tensor`, zero-allocation `image_tensor_into`, `preprocess`), objectness pre-filtered head decoding, and classwise NMS (`decode`). Loaded only inside the child worker.
- **`focus_fusion.py`** *(Single Responsibility)*: Pure geometric fusion (`focus_region`, `merge_view_detections`) combining full-frame (`640x360`) and fixed central half-crop (`320x180`) detections while discarding crop-clipped pedestrian bottoms so footpoint range estimates stay grounded.
- **`worker.py`** *(Single Responsibility)*: `PixelDetector` (verifies SHA-256 and warmup tensor shapes on multi-core `CPUExecutionProvider` with `ORT_ENABLE_ALL` and reusable preallocated input buffers) and the bounded stdin/stdout JSON-lines worker CLI (`python -B -u -m backend.computer_vision.worker --worker`).
- **`transport.py`** *(Single Responsibility & Dependency Inversion)*: `VisionWorkerRuntime` (`typing.Protocol`), `FrameInferenceError`, and `SubprocessVisionRuntime` managing bounded JSON-lines RPC, startup/inference timeouts, and clean process teardown.
- **`service.py`** *(Single Responsibility & Open/Closed / Dependency Inversion)*: `capabilities()` and `VisionService(runtime_factory=SubprocessVisionRuntime)` orchestrating monotonic stream generations, a single replaceable latest-frame slot, and the `750 ms` (`STALE_AFTER_S`) freshness expiry.

## Active Model & Worker Environment

- **Model**: `YOLOX-Tiny / COCO` (`.cache/models/cv/yolox_tiny.onnx`)
- **Pinned SHA-256**: `427cc366d34e27ff7a03e2899b5e3671425c262ea2291f88bb942bc1cc70b0f7`
- **Method & Provider**: `onnxruntime-yolox-tiny-416-full+center-half` on `CPUExecutionProvider`
- **Worker Interpreter**: `.venv-perception/Scripts/python.exe` (dependencies pinned in `backend/computer_vision/requirements.txt`)

## Pixel-Only Boundary & Closed-Loop Safety Authority

1. **Admitted Inputs Only**: `640x360` front-camera RGB JPEG bytes, camera calibration (`fovYDeg`, `position`, `headingRad`, `pitchRad`, `rollRad`, `groundY`), and ego vehicle odometry (`x`, `z`, `headingRad`, `speedMps`, `lengthM`, `widthM`).
2. **Forbidden Inputs**: `world.actors` ground-truth coordinates, `world.statics` colliders, and scripted pedestrian crossing flags or future paths are rejected at every schema level.
3. **Closed-Loop Driving Integration**: Browser-side `src/computer_vision/visual-prediction.js` projects fused image footpoints onto the flat ground plane and tracks crossing trajectories with a 2D Kalman filter, feeding `src/computer_vision/visual-speed-policy.js` for graded speed caps (`caution` / `slow` / `stop`) and active Chase pedestrian braking.
