# Standalone Three.js Computer Vision (`src/computer_vision/`)

This package implements the browser-side Computer Vision tracking, 3D ground-plane projection, crossing conflict prediction, and closed-loop longitudinal safety speed/brake authority, paired with the Python YOLOX-Tiny worker in `backend/computer_vision/`:

- **Domain Role & Active Model Contract**: `role-contract.js` (`YOLOX-Tiny / COCO`, `416×416` dual-view full + central `320×180` road crop, `.cache/models/cv/yolox_tiny.onnx`)
- **Camera Pixel Readback & Exact-Frame Admission**: `camera-readback.js`, `camera-evidence.js`
- **Pinhole Ground Projection, 2D Kalman Crossing Forecasts & Speed Policy**: `visual-prediction.js`, `visual-speed-policy.js`, `body-path-evidence.js`
- **Controlled Vision Scenarios & Live Neural Telemetry**: `vision-scenarios.js`, `vision-telemetry.js`

Strict SOLID / Clean-Code Boundary:
- No module in `src/computer_vision/` imports from `src/reinforcement/`.
- Runtime perception modules accept camera pixels, camera calibration, and ego odometry only—never `world.actors` or `world.statics` ground truth.
- Actively governs Metro Self-Driving (`decideDistrictVisualSpeed`) and Metro RL Chase (`visualCrossingBrake` + `PED SAFE` Nitro hold).
