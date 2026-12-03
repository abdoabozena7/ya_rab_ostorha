/**
 * Explicit Computer Vision domain contract (Single Responsibility & Interface Segregation).
 *
 * Defines the single active CV model, strict pixel-only input boundary,
 * pipeline stages, and closed-loop driving authority across Metro City.
 */

export const CV_ACTIVE_MODEL = Object.freeze({
  id: "YOLOX-Tiny / COCO",
  method: "onnxruntime-yolox-tiny-416-full+center-half",
  provider: "CPUExecutionProvider",
  inputTensorShape: Object.freeze([1, 3, 416, 416]),
  outputTensorShape: Object.freeze([1, 3549, 85]),
  cameraFrameSize: Object.freeze([640, 360]),
  focusCropSize: Object.freeze([320, 180]),
  weightsPath: ".cache/models/cv/yolox_tiny.onnx",
  weightsSha256: "427cc366d34e27ff7a03e2899b5e3671425c262ea2291f88bb942bc1cc70b0f7",
  freshnessLimitMs: 750,
});

export const CV_DOMAIN_ROLE = Object.freeze({
  domain: "computer_vision",
  summary:
    "Pixel-only front-camera object recognition, pinhole ground-plane projection, 2D Kalman pedestrian crossing prediction, and active longitudinal safety speed/brake authority.",
  allowedInputs: Object.freeze([
    "640x360 front-camera RGB JPEG bytes",
    "camera intrinsics/extrinsics (fovYDeg, position, headingRad, pitchRad, rollRad, groundY)",
    "ego vehicle odometry (x, z, headingRad, speedMps, lengthM, widthM)",
  ]),
  forbiddenInputs: Object.freeze([
    "simulator actor ground-truth coordinates or velocities",
    "simulator static collider ground truth",
    "scripted crossing intent or future actor paths",
    "reinforcement learning policy internals",
  ]),
  closedLoopAuthorities: Object.freeze([
    "Metro Self-Driving: graded speed caps (clear -> caution -> slow -> stop = 0 m/s) via visual-speed-policy.js",
    "Metro RL Chase: camera-pixel pedestrian crossing emergency brake & PED SAFE Nitro suppression via pursuit-controller.js",
    "Car's View & Neural Net: exact-frame bounding boxes, 3D pedestrian forecast silhouettes, and live FPN + Kalman telemetry",
  ]),
});
