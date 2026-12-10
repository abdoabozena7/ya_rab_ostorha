import * as THREE from "three";
import { createCameraReadback } from "../computer_vision/camera-readback.js";

export function createBridge({ renderer, readState }) {
  let enabled = false, lastFrameId = 0, framePending = false;
  const capture = document.createElement("canvas");
  capture.width = 480;
  capture.height = 270;
  const context = capture.getContext("2d");
  const source = document.createElement("canvas");
  const sourceContext = source.getContext("2d");
  let previewPixels, previewImage;
  async function checkHealth() {
    try {
      const response = await fetch("/api/health", { cache: "no-store" });
      enabled = response.ok && (await response.json()).ok === true;
    } catch { enabled = false; }
  }
  async function report() {
    if (!enabled) return;
    try {
      const response = await fetch("/api/state", {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify(readState()),
      });
      if (!response.ok) enabled = false;
    } catch { enabled = false; }
  }
  function sendFrame(previewTarget, preEncodedJpegBase64 = null) {
    if (!enabled || framePending) return;
    framePending = true;
    if (typeof preEncodedJpegBase64 === "string" && preEncodedJpegBase64.length > 0 && preEncodedJpegBase64.length < 520000) {
      Promise.resolve().then(async () => {
        try {
          const bin = atob(preEncodedJpegBase64);
          const bytes = new Uint8Array(bin.length);
          for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
          const response = await fetch("/api/frame", {
            method: "POST", headers: { "Content-Type": "image/jpeg" }, body: bytes,
          });
          if (response.ok) lastFrameId = (await response.json()).frameId;
          else enabled = false;
        } catch {
          enabled = false;
        } finally { framePending = false; }
      });
      return;
    }
    try {
      const { width, height } = previewTarget;
      if (previewImage?.width !== width || previewImage?.height !== height) {
        source.width = width;
        source.height = height;
        previewPixels = new Uint8Array(width * height * 4);
        previewImage = sourceContext.createImageData(width, height);
      }
      renderer.readRenderTargetPixels(previewTarget, 0, 0, width, height, previewPixels);
      const row = width * 4;
      for (let y = 0; y < height; y++) {
        const from = (height - 1 - y) * row;
        previewImage.data.set(previewPixels.subarray(from, from + row), y * row);
      }
      sourceContext.putImageData(previewImage, 0, 0);
      context.drawImage(source, 0, 0, capture.width, capture.height);
    } catch (error) {
      framePending = false;
      throw error;
    }
    capture.toBlob(async (blob) => {
      try {
        if (!blob) return;
        const response = await fetch("/api/frame", {
          method: "POST", headers: { "Content-Type": "image/jpeg" }, body: blob,
        });
        if (response.ok) lastFrameId = (await response.json()).frameId;
        else enabled = false;
      } catch {
        enabled = false;
      } finally { framePending = false; }
    }, "image/jpeg", 0.55);
  }
  checkHealth();
  setInterval(checkHealth, 5000);
  setInterval(report, 500);
  return { sendFrame, get lastFrameId() { return lastFrameId; } };
}

let lastStreamGeneration = -1;
function nextStreamGeneration() {
  const epochUs = Math.floor((performance.timeOrigin + performance.now()) * 1000);
  const next = Math.max(lastStreamGeneration + 1, epochUs);
  if (!Number.isSafeInteger(next) || next < 0) throw new Error("Camera stream clock is out of range.");
  lastStreamGeneration = next;
  return next;
}

const flatnessTolerance = 0.001;
const groundSampleDepths = [0, 2, 6, 12, 24, 40, 60];
function supportsGroundPlane(terrainElevationAt, heightM, position, headingRad, halfWidthPerM) {
  const sin = Math.sin(headingRad), cos = Math.cos(headingRad);
  // Reject terrain changes in the usable camera footprint; this is not a terrain reconstruction.
  for (const depth of groundSampleDepths) {
    const centerX = position.x + depth * sin, centerZ = position.z + depth * cos;
    for (let fraction = depth === 0 ? 1 : -1; fraction <= 1; fraction += 0.5) {
      const side = fraction * depth * halfWidthPerM;
      const height = terrainElevationAt(centerX - cos * side, centerZ + sin * side);
      if (!Number.isFinite(height) || Math.abs(height - heightM) > flatnessTolerance) return false;
    }
  }
  return true;
}

export async function probeVisionCapabilities() {
  try {
    const response = await fetch("/api/vision/capabilities", {
      cache: "no-store",
      signal: AbortSignal.timeout(5000),
    });
    if (!response.ok) {
      const data = await response.json().catch(() => null);
      throw new Error(data?.error ?? `Vision HTTP ${response.status}`);
    }
    const data = await response.json();
    return {
      ok: true,
      installed: !data?.error,
      available: Boolean(data?.available),
      status: data?.status ?? "disabled",
      error: data?.error ?? null,
    };
  } catch (err) {
    return {
      ok: false,
      installed: false,
      available: false,
      status: "unavailable",
      error: err?.message ?? String(err),
    };
  }
}

const JPEG_ENCODER_WORKER_SOURCE = `
let offscreen = null;
let ctx = null;
let imageData = null;
let queue = Promise.resolve();

function bytesToBase64(bytes) {
  const chunkSize = 0x8000;
  let binary = "";
  for (let offset = 0; offset < bytes.length; offset += chunkSize) {
    binary += String.fromCharCode.apply(null, bytes.subarray(offset, offset + chunkSize));
  }
  return btoa(binary);
}

async function encodeFrame(data) {
  const { id, buffer, width, height } = data;
  try {
    if (!offscreen || offscreen.width !== width || offscreen.height !== height) {
      offscreen = new OffscreenCanvas(width, height);
      ctx = offscreen.getContext("2d");
      imageData = ctx.createImageData(width, height);
    }
    const src = new Uint8Array(buffer);
    const dst = imageData.data;
    const stride = width * 4;
    for (let row = 0; row < height; row++) {
      const from = (height - row - 1) * stride;
      dst.set(src.subarray(from, from + stride), row * stride);
    }
    ctx.putImageData(imageData, 0, 0);
    const blob = await offscreen.convertToBlob({ type: "image/jpeg", quality: 0.86 });
    const jpegBytes = new Uint8Array(await blob.arrayBuffer());
    const dataUrl = "data:image/jpeg;base64," + bytesToBase64(jpegBytes);
    self.postMessage({ id, ok: true, dataUrl, buffer }, [buffer]);
  } catch (err) {
    const transfer = buffer instanceof ArrayBuffer ? [buffer] : [];
    self.postMessage({ id, ok: false, error: err?.message ?? String(err), buffer }, transfer);
  }
}

self.onmessage = (event) => {
  queue = queue.then(() => encodeFrame(event.data));
};
`;

function createJpegEncoderWorker() {
  if (
    typeof OffscreenCanvas !== "function" ||
    typeof Worker !== "function" ||
    typeof Blob !== "function" ||
    typeof URL?.createObjectURL !== "function" ||
    typeof OffscreenCanvas.prototype?.convertToBlob !== "function"
  ) {
    return null;
  }
  let url = null;
  try {
    url = URL.createObjectURL(new Blob([JPEG_ENCODER_WORKER_SOURCE], { type: "text/javascript" }));
    const worker = new Worker(url);
    return { worker, url };
  } catch {
    if (url && typeof URL?.revokeObjectURL === "function") URL.revokeObjectURL(url);
    return null;
  }
}

export function createVisualClient({ renderer, onResult, onStatus, onFrame }) {
  const width = 640, height = 360;
  const maxResultAgeMs = 750, idlePollMs = 80, activePollMs = 32;
  const jpegPrefix = "data:image/jpeg;base64,";
  const target = new THREE.WebGLRenderTarget(width, height, {
    minFilter: THREE.LinearFilter, magFilter: THREE.LinearFilter,
    depthBuffer: true, stencilBuffer: false,
  });
  target.texture.colorSpace = THREE.SRGBColorSpace;
  const pixels = new Uint8Array(width * height * 4);
  const encoderHandle = createJpegEncoderWorker();
  let encoderWorker = encoderHandle?.worker ?? null;
  let encoderWorkerUrl = encoderHandle?.url ?? null;
  let transferBytes = encoderWorker ? new Uint8Array(pixels.byteLength) : null;
  let encodeRequestId = 0;
  const readback = createCameraReadback(renderer, pixels, { pollMs: encoderWorker ? 2 : 8 });
  const canvas = encoderWorker ? null : document.createElement("canvas");
  if (canvas) {
    canvas.width = width;
    canvas.height = height;
  }
  const context = canvas ? canvas.getContext("2d", { willReadFrequently: true }) : null;
  const image = context ? context.createImageData(width, height) : null;
  const position = new THREE.Vector3(), direction = new THREE.Vector3(), orientation = new THREE.Quaternion();
  const levelRight = new THREE.Vector3(), sensorRight = new THREE.Vector3(), sensorUp = new THREE.Vector3();
  const newStream = () => ({
    id: crypto.randomUUID(), requests: new AbortController(), registered: false,
    registration: null, inFlight: null, queued: null,
  });
  let stream = newStream(), frameId = 0, lastSampleS = -Infinity;
  let enabled = false, previewEnabled = false, disposed = false, captureJob = null;
  let lifecycle = 0, latestFrame = null, previewFrame = null;
  const frames = new Map();
  const results = new Map();
  let restartRequired = false;
  let timer = null, resultExpiry = null, polling = false, lastResultId = -1, lastAcknowledged = null;
  const timings = [];
  let status = { available: false, status: "disabled", source: "camera-pixels", error: null, result: null };
  const isCurrentStream = (candidate) => !disposed && stream === candidate;
  const canSend = (candidate) => isCurrentStream(candidate) && enabled && candidate.registered;
  const ageOf = (timing) => performance.now() - timing.startedMs;
  const notify = (next) => {
    if (next.result === null) {
      clearTimeout(resultExpiry);
      resultExpiry = null;
    }
    if (next.status === "error" && enabled) restartRequired = true;
    if (next.status === "ready" && next.result) restartRequired = false;
    status = { ...status, error: null, ...next };
    onStatus?.(status);
  };
  async function request(url, options, streamSignal, timeoutMs = 10000) {
    const timeout = AbortSignal.timeout(timeoutMs);
    const controller = streamSignal && new AbortController();
    const abort = (event) => controller.abort(event.target.reason);
    if (controller) {
      if (streamSignal.aborted) controller.abort(streamSignal.reason);
      else streamSignal.addEventListener("abort", abort, { once: true });
      timeout.addEventListener("abort", abort, { once: true });
    }
    const signal = controller?.signal ?? timeout;
    try {
      signal.throwIfAborted();
      const response = await fetch(url, { ...options, signal });
      const data = await response.json();
      signal.throwIfAborted();
      if (!response.ok) throw new Error(data?.error ?? `Vision HTTP ${response.status}`);
      return data;
    } finally {
      if (controller) {
        streamSignal.removeEventListener("abort", abort);
        timeout.removeEventListener("abort", abort);
      }
    }
  }
  const staleResult = (message, data) => notify({
    ...data, available: false, status: "stale", error: message, result: null,
  });
  function schedulePoll(delay) {
    if (!canSend(stream) || polling) return;
    clearTimeout(timer);
    timer = setTimeout(poll, delay);
  }
  async function poll() {
    timer = null;
    const requested = stream;
    if (!canSend(requested) || polling) return;
    polling = true;
    try {
      const { result, ...data } = await request(
        `/api/vision/state?streamId=${encodeURIComponent(requested.id)}`,
        { cache: "no-store" }, requested.requests.signal);
      if (!canSend(requested)) return;
      if (data.available !== true || data.status !== "ready" || !result) {
        notify({ ...data, result: null });
        return;
      }
      if ((data.source && data.source !== "camera-pixels") || result.streamId !== requested.id ||
          !Number.isSafeInteger(result.frameId) || result.frameId < 0) {
        staleResult("Camera result did not match the current stream.", data);
        return;
      }
      if (result.frameId < lastResultId) return;
      const timing = timings.find((item) => item.streamId === requested.id && item.frameId === result.frameId);
      const observedAfterMs = timing ? ageOf(timing) : Infinity;
      if (timing?.postedAfterMs === undefined || result.simulationTimeS !== timing.simulationTimeS ||
          observedAfterMs >= maxResultAgeMs ||
          (latestFrame?.simulationTimeS - timing.simulationTimeS) * 1000 >= maxResultAgeMs) {
        staleResult("Camera result did not match a fresh capture.", data);
        return;
      }
      const newer = result.frameId > lastResultId;
      if (newer) {
        lastResultId = result.frameId;
        results.set(lastResultId, result);
        if (results.size > 12) results.delete(results.keys().next().value);
        timing.observedAfterMs = observedAfterMs;
      }
      const current = results.get(lastResultId);
      clearTimeout(resultExpiry);
      resultExpiry = setTimeout(() => {
        if (canSend(requested) && status.result === current)
          staleResult("Camera observation is older than 750ms.");
      }, maxResultAgeMs - observedAfterMs);
      notify({ ...data, result: current });
      if (newer && canSend(requested)) onResult?.(result);
    } catch (error) {
      if (canSend(requested))
        notify({ available: false, status: "error", error: error.message, result: null });
    } finally {
      if (canSend(requested)) {
        polling = false;
        // Check sooner while an admitted frame could still produce a fresh result.
        const awaiting = lastAcknowledged?.frameId > lastResultId && ageOf(lastAcknowledged) < maxResultAgeMs;
        schedulePoll(awaiting ? activePollMs : idlePollMs);
      }
    }
  }
  async function registerStream(requested) {
    try {
      const generation = nextStreamGeneration();
      const ack = await request("/api/vision/stream", {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ streamId: requested.id, generation }),
      }, requested.requests.signal);
      if (!isCurrentStream(requested)) return { ok: false, error: "Camera stream was superseded." };
      if (ack?.streamId !== requested.id || ack.generation !== generation)
        throw new Error("Vision did not acknowledge the current camera stream.");
    } catch (error) {
      if (isCurrentStream(requested)) {
        enabled = false;
        requested.queued = null;
        notify({ available: false, status: "error", error: error.message, result: null });
      }
      return { ok: false, error: error.message };
    }
    requested.registered = true;
    void upload(requested);
    schedulePoll(0);
    return { ok: true, streamId: requested.id };
  }
  function cancelCapture() {
    captureJob = null;
    readback.reset();
  }
  function reset() {
    if (disposed) return stream.id;
    const previous = stream, current = stream = newStream();
    previous.queued = null;
    previous.requests.abort();
    clearTimeout(timer);
    polling = false;
    cancelCapture();
    frames.clear();
    results.clear();
    latestFrame = previewFrame = null;
    frameId = 0;
    lastResultId = -1;
    lastAcknowledged = null;
    lastSampleS = -Infinity;
    notify({ available: false, result: null, status: enabled ? "loading" : "disabled", error: null });
    if (enabled && isCurrentStream(current)) current.registration = registerStream(current);
    return current.id;
  }
  async function start() {
    const superseded = { ok: false, error: "Camera startup was superseded by a newer action." };
    if (disposed) return superseded;
    const operation = ++lifecycle;
    notify({ available: false, status: "loading", error: null, result: null });
    try {
      if (restartRequired) await request("/api/vision/stop", { method: "POST" });
      if (operation !== lifecycle || disposed) return superseded;
      const result = await request("/api/vision/start", { method: "POST" }, undefined, 25000);
      if (operation !== lifecycle || disposed) return superseded;
      if (!result.available) throw new Error(result.error ?? "Local camera perception is unavailable.");
      enabled = true;
      restartRequired = false;
      const streamId = reset();
      const requested = stream;
      if (streamId !== requested.id || !requested.registration) return superseded;
      const registration = await requested.registration;
      if (operation !== lifecycle || !isCurrentStream(requested)) return superseded;
      if (!registration.ok) return registration;
      notify({ ...result, result: null });
      return operation === lifecycle && isCurrentStream(requested) ? { ok: true, streamId } : superseded;
    } catch (error) {
      if (operation === lifecycle && !disposed) {
        enabled = false;
        notify({ available: false, status: "error", error: error.message, result: null });
      }
      return { ok: false, error: error.message };
    }
  }
  async function stop() {
    const superseded = { ok: false, error: "Camera stop was superseded by a newer action." };
    if (disposed) return superseded;
    const operation = ++lifecycle;
    enabled = false;
    restartRequired = false;
    reset();
    try {
      await request("/api/vision/stop", { method: "POST" });
      if (operation !== lifecycle || disposed) return superseded;
      return { ok: true };
    } catch (error) {
      if (operation === lifecycle && !disposed)
        notify({ available: false, status: "error", error: error.message, result: null });
      return { ok: false, error: error.message };
    }
  }
  const isCurrentCapture = (job) => captureJob === job && isCurrentStream(job.stream);

  function failCapture(job, stage, error) {
    if (!isCurrentCapture(job)) return;
    captureJob = null;
    notify({ available: false, status: "error", error: `Camera ${stage} failed: ${error.message}`, result: null });
  }

  async function upload(requested) {
    if (!canSend(requested) || requested.inFlight || !requested.queued) return;
    const job = requested.queued;
    requested.queued = null;
    const { frame, timing } = job;
    if (ageOf(timing) >= maxResultAgeMs) return;
    requested.inFlight = job;
    timing.postedAfterMs = ageOf(timing);
    try {
      const ack = await request("/api/vision/frame", {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify(frame),
      }, requested.requests.signal);
      if (!canSend(requested)) return;
      if (ack?.accepted !== true || ack.streamId !== frame.streamId || ack.frameId !== frame.frameId)
        throw new Error("Vision did not acknowledge the submitted camera frame.");
      timing.acknowledgedAfterMs = ageOf(timing);
      lastAcknowledged = timing;
      schedulePoll(0);
    } catch (error) {
      if (canSend(requested))
        notify({ available: false, status: "error", error: error.message, result: null });
    } finally {
      requested.inFlight = null;
      if (canSend(requested)) void upload(requested);
    }
  }

  function publishJpeg(job, encoded) {
    if (!isCurrentCapture(job)) return;
    const { frame, timing, stream: requested } = job;
    if (typeof encoded !== "string" || !encoded.startsWith(jpegPrefix) || encoded.length === jpegPrefix.length)
      throw new Error("The front camera did not encode a JPEG.");
    frame.imageJpegBase64 = encoded.slice(jpegPrefix.length);
    timing.encodedAfterMs = performance.now() - timing.startedMs;
    Object.freeze(frame.camera.position);
    Object.freeze(frame.camera);
    Object.freeze(frame.ego);
    Object.freeze(frame);
    frames.set(frame.frameId, frame);
    if (frames.size > 12) frames.delete(frames.keys().next().value);
    latestFrame = frame;
    if (status.result && (frame.simulationTimeS - status.result.simulationTimeS) * 1000 >= maxResultAgeMs)
      staleResult("Camera observation is older than 750ms.");
    if (!isCurrentCapture(job)) return;
    onFrame?.(frame);
    if (!isCurrentCapture(job)) return;
    captureJob = null;
    if (enabled) requested.queued = job;
    void upload(requested);
  }

  function revokeWorkerUrl() {
    if (encoderWorkerUrl && typeof URL?.revokeObjectURL === "function") {
      URL.revokeObjectURL(encoderWorkerUrl);
      encoderWorkerUrl = null;
    }
  }

  if (encoderWorker) {
    encoderWorker.onmessage = ({ data }) => {
      revokeWorkerUrl();
      if (disposed) return;
      if (data?.buffer instanceof ArrayBuffer && data.buffer.byteLength === pixels.byteLength && !transferBytes) {
        transferBytes = new Uint8Array(data.buffer);
      }
      const job = captureJob;
      if (!job || job.encodeId !== data?.id || !isCurrentCapture(job)) return;
      if (!data.ok) {
        failCapture(job, "encoding", new Error(data.error || "Worker JPEG encoding failed."));
        return;
      }
      try {
        job.timing.encodeMs = performance.now() - job.encodeStartedMs;
        publishJpeg(job, data.dataUrl);
      } catch (error) {
        failCapture(job, "encoding", error);
      }
    };
    encoderWorker.onerror = (event) => {
      revokeWorkerUrl();
      if (disposed) return;
      const job = captureJob;
      if (job && job.encodeId !== undefined && isCurrentCapture(job)) {
        failCapture(job, "encoding", new Error(event?.message || "Camera JPEG worker failed."));
      }
    };
  }

  function convertPixels(job) {
    if (!isCurrentCapture(job)) return;
    try {
      if (encoderWorker) {
        const encodeStartedMs = performance.now();
        job.timing.renderReadbackMs = encodeStartedMs - job.timing.startedMs;
        job.encodeStartedMs = encodeStartedMs;
        const id = job.encodeId = ++encodeRequestId;
        const outbound = transferBytes?.byteLength === pixels.byteLength
          ? transferBytes
          : new Uint8Array(pixels.byteLength);
        transferBytes = null;
        outbound.set(pixels);
        encoderWorker.postMessage(
          { id, buffer: outbound.buffer, width, height },
          [outbound.buffer],
        );
        return;
      }
      const stride = width * 4;
      for (let row = 0; row < height; row++)
        image.data.set(pixels.subarray((height - row - 1) * stride, (height - row) * stride), row * stride);
      context.putImageData(image, 0, 0);
      const encodeStartedMs = performance.now();
      job.timing.renderReadbackMs = encodeStartedMs - job.timing.startedMs;
      // Encode in the fence callback: Chrome's toBlob tasks starved this capture slot under load.
      const encoded = canvas.toDataURL("image/jpeg", 0.86);
      job.timing.encodeMs = performance.now() - encodeStartedMs;
      publishJpeg(job, encoded);
    } catch (error) { failCapture(job, "encoding", error); }
  }

  function capture(scene, camera, ego, simulationTimeS, terrainElevationAt) {
    if ((!enabled && !previewEnabled) || disposed || captureJob || simulationTimeS - lastSampleS < 0.1 - 1e-9) return;
    lastSampleS = simulationTimeS;
    const currentFrame = ++frameId;
    const streamId = stream.id;
    const timing = { streamId, frameId: currentFrame, simulationTimeS,
      startedMs: performance.now(), readbackMode: readback.asynchronous ? "pbo" : "sync" };
    // Sample the supplied front camera and ego at admission, never when the fence or JPEG completes.
    camera.getWorldPosition(position);
    camera.getWorldQuaternion(orientation);
    direction.set(0, 0, -1).applyQuaternion(orientation);
    const headingRad = Math.atan2(direction.x, direction.z);
    const horizontal = Math.hypot(direction.x, direction.z);
    const pitchRad = Math.atan2(direction.y, horizontal);
    levelRight.set(-Math.cos(headingRad), 0, Math.sin(headingRad));
    sensorRight.set(1, 0, 0).applyQuaternion(orientation);
    sensorUp.set(0, 1, 0).applyQuaternion(orientation);
    // Positive roll is right-handed about the optical forward axis (local -Z).
    const rollRad = Math.atan2(sensorUp.dot(levelRight), sensorRight.dot(levelRight));
    const ground = ego.ground;
    const sampledHeightM = terrainElevationAt?.(ego.x, ego.z);
    const heightM = ground?.heightM ?? sampledHeightM ?? 0;
    const groundY = 0.12 + (Number.isFinite(heightM) ? heightM : 0);
    const cameraHeightM = position.y - groundY;
    const geometrySupported = horizontal > 1e-6 && cameraHeightM >= 0.2 && cameraHeightM <= 8 &&
      Number.isFinite(heightM) && !ego.curbSupportId &&
      [ground?.pitchRad, ground?.rollRad, ground?.twistM].every((value) =>
        value === undefined || (Number.isFinite(value) && Math.abs(value) <= flatnessTolerance)) &&
      (!terrainElevationAt || (Number.isFinite(sampledHeightM) &&
        Math.abs(sampledHeightM - heightM) <= flatnessTolerance &&
        supportsGroundPlane(terrainElevationAt, heightM, position, headingRad,
          width / height * Math.tan(camera.fov * Math.PI / 360))));
    const frame = {
      schema: 1, streamId, frameId: currentFrame, simulationTimeS,
      camera: { width, height, fovYDeg: camera.fov,
        position: { x: position.x, y: position.y, z: position.z },
        headingRad, groundY, pitchRad, rollRad, geometrySupported },
      ego: { x: ego.x, z: ego.z, headingRad: ego.heading,
        speedMps: ego.speed, lengthM: ego.length, widthM: ego.width },
    };
    const job = captureJob = { frame, timing, stream };
    timings.push(timing);
    if (timings.length > 120) timings.shift();
    const oldTarget = renderer.getRenderTarget();
    const oldFace = renderer.getActiveCubeFace?.() ?? 0;
    const oldLevel = renderer.getActiveMipmapLevel?.() ?? 0;
    let deferred;
    try {
      // The target has its own 640x360 viewport/scissor; setViewport would apply the display DPR.
      renderer.setRenderTarget(target);
      previewFrame = null;
      renderer.render(scene, camera);
      if (!isCurrentCapture(job)) return;
      previewFrame = Object.freeze({ streamId, frameId: currentFrame });
      deferred = readback.begin(target, () => convertPixels(job), (error) => failCapture(job, "capture", error));
      timing.renderSubmitMs = performance.now() - timing.startedMs;
    } catch (error) {
      failCapture(job, "capture", error);
      return;
    } finally {
      renderer.setRenderTarget(oldTarget, oldFace, oldLevel);
    }
    if (!deferred) convertPixels(job);
  }
  function dispose() {
    if (disposed) return;
    disposed = true;
    enabled = false;
    lifecycle++;
    clearTimeout(timer);
    clearTimeout(resultExpiry);
    stream.requests.abort();
    stream.queued = captureJob = null;
    if (encoderWorker) {
      encoderWorker.onmessage = null;
      encoderWorker.onerror = null;
      encoderWorker.terminate();
      encoderWorker = null;
    }
    revokeWorkerUrl();
    transferBytes = null;
    readback.dispose();
    frames.clear();
    results.clear();
    latestFrame = previewFrame = null;
    status = { available: false, status: "disabled", source: "camera-pixels", error: null, result: null };
    target.dispose();
  }
  return {
    start, stop, reset, capture, dispose,
    setPreviewEnabled(value) {
      if (typeof value !== "boolean") throw new Error("Camera preview needs a boolean state.");
      previewEnabled = value;
      if (!value && !enabled) cancelCapture();
    },
    getFrame(resultStream, resultFrame) {
      return resultStream === stream.id ? frames.get(resultFrame) ?? null : null;
    },
    getResult(resultStream, resultFrame) {
      return resultStream === stream.id ? results.get(resultFrame) ?? null : null;
    },
    getFreshResult(resultStream, resultFrame) {
      if (!enabled || status.status !== "ready" || resultStream !== stream.id) return null;
      const timing = timings.find(item => item.streamId === resultStream && item.frameId === resultFrame);
      if (!timing || timing.observedAfterMs === undefined || ageOf(timing) >= maxResultAgeMs) return null;
      return results.get(resultFrame) ?? null;
    },
    get latestFrame() { return latestFrame; },
    // The target's rendered stamp can precede its CPU readback and JPEG.
    get previewFrame() { return previewFrame; },
    get previewTexture() { return target.texture; },
    get previewTarget() { return target; },
    get streamId() { return stream.id; },
    get status() { return status; },
    get enabled() { return enabled; },
    get restartRequired() { return restartRequired; },
    get timings() { return timings.map((item) => ({ ...item })); },
  };
}
