# Standalone Three.js Computer Vision (`src/computer_vision/`)

This directory enforces the strict pixel-only Computer Vision boundary for the standalone Three.js simulation:

- **Camera Pixel Readback & Exact-Frame Admission**: `camera-readback.js`, `camera-evidence.js`
- **Image-Derived Tracking, Crossing Forecasts & Speed Policy**: `visual-prediction.js`, `visual-speed-policy.js`, `body-path-evidence.js`
- **Controlled Vision Scenarios & Live Telemetry**: `vision-scenarios.js`, `vision-telemetry.js`

No module in `src/computer_vision/` imports from `src/reinforcement/`, and runtime perception modules never read private `world.actors` or `world.statics` ground truth.
