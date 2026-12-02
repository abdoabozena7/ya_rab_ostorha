import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFile, readdir } from "node:fs/promises";
import { join, relative, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { isDeepStrictEqual, parseArgs } from "node:util";
import { CITY_FLYOVER_PROFILE } from "../src/core/city-flyover.js";
import { PEOPLE_MODELS, STEP } from "../src/core/config.js";
import { GRAND_CITY_DENSE_DEFAULTS, GRAND_CITY_POPULATION_DEFAULTS, METRO_DENSE_CITY } from "../src/core/unified-city.js";
import { KING_LONG_MICROBUS_ID } from "../src/core/vehicle-spec.js";

const root = fileURLToPath(new URL("../", import.meta.url));
const hash = bytes => createHash("sha256").update(bytes).digest("hex");
const isHash = value => /^[a-f0-9]{64}$/.test(value ?? "");
const retainedPath = ".runtime-proof/camera-people-20261117/camera-sample.json";
const weightsPath = ".cache/models/cv/yolox_tiny.onnx";
const rendered = "live-rendered-metro";
const selected = Object.freeze({ id: "YOLOX-Tiny / COCO", provider: "CPUExecutionProvider",
  method: "onnxruntime-yolox-tiny-416-full+center-half",
  weightsSha256: "427cc366d34e27ff7a03e2899b5e3671425c262ea2291f88bb942bc1cc70b0f7" });
const comparison = Object.freeze({ ...selected, method: "onnxruntime-yolox-tiny-416-full" });
const profile = Object.freeze({ world: "metro", cityVersion: 5, densityProfile: METRO_DENSE_CITY,
  terrainProfile: CITY_FLYOVER_PROFILE, vehicle: KING_LONG_MICROBUS_ID, publicPopulation: GRAND_CITY_DENSE_DEFAULTS,
  lighterControlPopulation: GRAND_CITY_POPULATION_DEFAULTS, camera: "front-rgb-overlay-free",
  width: 640, height: 360, fovYDeg: 76, jpegQuality: 0.86, maximumAgeMs: 750 });
const labels = ["person", "vehicle"];
const crosses = new Set(["cross-left", "cross-right", "missing", "stale"]);
const kinds = [...crosses, "stationary", "parallel", "empty"];
const staleDelivery = { mode: "stale", delayTicks: 0, lastDeliveryTick: 84, firstScoredStaleTick: 132 };
const cameraBrakeClasses = new Map([["camera", "person"], ["camera-vehicle", "vehicle"]]);

function requireEvidence(condition, message) {
  if (!condition) throw new Error(message);
}

export async function metroVisionIdentity() {
  const tree = await readdir(join(root, "src"), { recursive: true, withFileTypes: true });
  const files = tree.filter(entry => entry.isFile()).map(entry => relative(root, join(entry.parentPath, entry.name)));
  files.push("package-lock.json", "public/threejs/game.bundle.js", "tools/verify-metro-audit-models.mjs",
    "backend/threejs/requirements-perception.txt", "backend/threejs/server.py", "backend/threejs/vision.py",
    "backend/threejs/vision_tracking.py", "backend/threejs/detector.py",
    "backend/threejs/computer_vision/requirements-perception.txt", "backend/threejs/computer_vision/vision.py",
    "backend/threejs/computer_vision/vision_tracking.py", "backend/threejs/computer_vision/detector.py",
    "assets/lighting/urban_alley_01_1k.hdr",
    "assets/models/props/market-produce.glb", "assets/models/props/roof-water-tank.glb",
    ...PEOPLE_MODELS.map(name => `assets/models/people/${name}.glb`));
  for (const dir of ["assets/models/buildings", "assets/textures/roads"]) {
    const assets = await readdir(join(root, dir), { recursive: true, withFileTypes: true });
    files.push(...assets.filter(entry => entry.isFile()).map(entry => relative(root, join(entry.parentPath, entry.name))));
  }
  const digests = await Promise.all(files.map(path => path.replaceAll("\\", "/")).sort().map(async path =>
    [path, hash(await readFile(join(root, path)))]));
  return { sourceSha256: hash(JSON.stringify(digests)), bundleSha256: new Map(digests).get("public/threejs/game.bundle.js"),
    profile, models: { selected, comparison } };
}

function iou(a, b) {
  const area = q => (q[2] - q[0]) * (q[3] - q[1]);
  const overlap = Math.max(0, Math.min(a[2], b[2]) - Math.max(a[0], b[0])) *
    Math.max(0, Math.min(a[3], b[3]) - Math.max(a[1], b[1]));
  return overlap / (area(a) + area(b) - overlap);
}

function checkBoxes(rows, predictions) {
  requireEvidence(Array.isArray(rows) && rows.every(row => labels.includes(row?.label) && row.box?.length === 4 &&
    Array.isArray(row.box) && row.box.every(Number.isFinite) && row.box[0] >= 0 && row.box[1] >= 0 &&
    row.box[2] <= profile.width && row.box[3] <= profile.height &&
    row.box[2] > row.box[0] && row.box[3] > row.box[1] && (!predictions ||
      (Number.isFinite(row.confidence) && row.confidence >= 0 && row.confidence <= 1))), "Invalid frame boxes.");
}

const rate = (n, denominator) => denominator ? n / denominator : null;
const percentile = (values, p) => values.length ? [...values].sort((a, b) => a - b)[Math.ceil(values.length * p) - 1] : null;

function detectorScore(frames, model) {
  const counts = Object.fromEntries(labels.map(label => [label, { tp: 0, fp: 0, fn: 0 }]));
  const latencies = [];
  let undeliveredFrames = 0, staleResults = 0;
  for (const frame of frames) {
    const result = frame.results[model], used = new Set();
    if (!result) undeliveredFrames++;
    else {
      latencies.push(result.publishedMs - frame.capturedMs);
      if (latencies.at(-1) >= profile.maximumAgeMs) staleResults++;
    }
    const detections = result && latencies.at(-1) < profile.maximumAgeMs ? result.detections : [];
    for (const detection of [...detections].sort((a, b) => b.confidence - a.confidence)) {
      let best = -1, overlap = 0;
      frame.truth.forEach((truth, index) => {
        if (truth.label !== detection.label || used.has(index)) return;
        const ratio = iou(truth.box, detection.box);
        if (ratio >= .5 && ratio > overlap) [best, overlap] = [index, ratio];
      });
      if (best >= 0) used.add(best);
      counts[detection.label][best >= 0 ? "tp" : "fp"]++;
    }
    frame.truth.forEach(({ label }, index) => { if (!used.has(index)) counts[label].fn++; });
  }
  return { frames: frames.length, undeliveredFrames, staleResults, endToEndP95Ms: percentile(latencies, .95),
    classes: Object.fromEntries(labels.map(label => {
      const { tp, fp, fn } = counts[label];
      return [label, { tp, fp, fn, precision: rate(tp, tp + fp), recall: rate(tp, tp + fn),
        falsePositivesPerFrame: rate(fp, frames.length) }];
    })) };
}

function cameraJpeg(jpeg) {
    if (jpeg.length < 24 || jpeg.length > 640_000 || jpeg[0] !== 255 || jpeg[1] !== 216 ||
        jpeg.at(-2) !== 255 || jpeg.at(-1) !== 217) return false;
    let validSize = false;
    for (let offset = 2; offset + 4 < jpeg.length - 2;) {
      if (jpeg[offset++] !== 255) return false;
      const marker = jpeg[offset++];
      const length = jpeg.readUInt16BE(offset);
      if (length < 2 || offset + length >= jpeg.length - 2) return false;
      if (marker === 0xda) return validSize;
      if ([0xc0, 0xc1, 0xc2].includes(marker)) {
        if (validSize || length !== 17 || jpeg[offset + 2] !== 8 || jpeg[offset + 7] !== 3 ||
            jpeg.readUInt16BE(offset + 3) !== profile.height || jpeg.readUInt16BE(offset + 5) !== profile.width) return false;
        validSize = true;
      }
      offset += length;
    }
    return false;
}

function checkFrames(frames, ticks, synthetic) {
  requireEvidence(Array.isArray(frames) && isDeepStrictEqual(frames.map(frame => frame.tick), ticks),
    "Rendered frame sequence does not cover the frozen sample ticks.");
  const index = new Map();
  let previous;
  for (const frame of frames) {
    requireEvidence(typeof frame.streamId === "string" && frame.streamId.length > 0 &&
      Number.isSafeInteger(frame.frameId) && frame.frameId >= 0 && Number.isFinite(frame.capturedMs) &&
      frame.capturedMs >= 0 && (!previous || frame.streamId === previous.streamId &&
      frame.frameId > previous.frameId && frame.capturedMs > previous.capturedMs) && isHash(frame.jpegSha256) &&
      frame.results && Object.hasOwn(frame.results, "selected") && Object.hasOwn(frame.results, "comparison"),
    "Invalid or nonmonotonic rendered frame identity.");
    if (!synthetic) {
      requireEvidence(typeof frame.imageJpegBase64 === "string" && frame.imageJpegBase64.length <= 853_336,
        "Rendered frame bytes are absent or exceed the camera's size bound.");
      const jpeg = Buffer.from(frame.imageJpegBase64, "base64");
      requireEvidence(cameraJpeg(jpeg) && hash(jpeg) === frame.jpegSha256,
        "Rendered frame bytes do not match the recorded 640×360 JPEG.");
    }
    checkBoxes(frame.truth, false);
    for (const result of [frame.results.selected, frame.results.comparison]) {
      if (result === null) continue;
      requireEvidence(result?.frameId === frame.frameId && result.streamId === frame.streamId &&
        result.jpegSha256 === frame.jpegSha256 && Number.isFinite(result.publishedMs) && result.publishedMs >= frame.capturedMs,
      "Detector measurement does not match the exact rendered frame.");
      checkBoxes(result.detections, true);
    }
    index.set(frame.frameId, frame);
    previous = frame;
  }
  return index;
}

function targetMask(frame, targetId) {
  const mask = frame.labelDiagnostics?.imageTruth;
  if (!mask || mask.actorId !== targetId) return { status: "missingWitness" };
  const { status, A, V, box } = mask;
  if (!Number.isSafeInteger(A) || !Number.isSafeInteger(V) || A < 0 || A > profile.width * profile.height ||
      V < 0 || V > A) return { status: "missingWitness" };
  if (!targetId && status === "absent" && A === 0 && box === null) return { status: "absent" };
  const truth = frame.truth.find(row => row.label === "person" && row.actorId === targetId);
  if (targetId && !truth && A === 0 && box === null && ["out-of-frame", "unsupported"].includes(status))
    return { status: status === "out-of-frame" ? "outOfFrame" : status };
  if (targetId && !truth && A > 0 && V === 0 && status === "occluded" && box === null) return { status };
  if (targetId && truth && status === "visible" && V > 0 && isDeepStrictEqual(truth.box, box) &&
      V <= (box[2] - box[0]) * (box[3] - box[1]))
    return V >= 16 && V * 4 >= A ? { status: "eligible", box } : { status: "belowVisibilityThreshold" };
  return { status: "missingWitness" };
}

function summarizeVisibleTarget(frames, targetId) {
  const visibility = { eligible: 0, occluded: 0, outOfFrame: 0, belowVisibilityThreshold: 0,
    unsupported: 0, absent: 0, missingWitness: 0 };
  const counters = () => ({ matched: 0, missed: 0, missingResult: 0, lateResult: 0 });
  const models = { selected: counters(), comparison: counters() };
  for (const frame of frames) {
    const mask = targetMask(frame, targetId);
    visibility[mask.status]++;
    if (mask.status !== "eligible") continue;
    for (const [name, tally] of Object.entries(models)) {
      const result = frame.results[name];
      if (!result) tally.missingResult++;
      else if (result.publishedMs - frame.capturedMs >= profile.maximumAgeMs) tally.lateResult++;
      const matched = result?.detections.some(row => row.label === "person" && iou(mask.box, row.box) >= .5);
      tally[matched ? "matched" : "missed"]++;
    }
  }
  return { scheduled: frames.length, visibility, ...models };
}

function checkActuation(arm, trial, frames, name, synthetic) {
  const { kind, durationTicks } = trial;
  const trace = arm.trace;
  requireEvidence(Array.isArray(trace) && trace.length === durationTicks + 1 &&
    trace[0]?.targetInLane === false, "Both arms require full tick traces, starting outside the lane.");
  let entryTick = null, cameraTick = null, targetCameraTick = null, vehicleCameraTick = null, vehicleCameraBrakeTicks = 0;
  let guardTick = null, minimumClearanceM = null, staleHold = null;
  const control = kind === "stale" ? trial.cameraDelivery : null;
  const stalePrefix = control ? { personBrakeTicks: 0, vehicleBrakeTicks: 0, firstPersonSlowTick: null, firstVehicleSlowTick: null } : null;
  const observedFresh = new Set();
  let unavailable = false;
  const isEmpty = kind === "empty";
  for (const [tick, sample] of trace.entries()) {
    requireEvidence(sample.tick === tick && Number.isFinite(sample.atMs) && sample.atMs >= 0 &&
      (tick === 0 || sample.atMs >= trace[tick - 1].atMs) && typeof sample.targetInLane === "boolean" &&
      Number.isFinite(sample.speedMps) && Number.isFinite(sample.appliedBrake) &&
      sample.appliedBrake >= 0 && sample.appliedBrake <= 1 && typeof sample.guardWouldBrake === "boolean" &&
      (cameraBrakeClasses.has(sample.source) || ["guard", "route", "unavailable-hold", "none"].includes(sample.source)) &&
      !(sample.guardWouldBrake && sample.appliedBrake > 0 && sample.source !== "guard") &&
      (isEmpty ? sample.bumperClearanceM === null : Number.isFinite(sample.bumperClearanceM)),
    "Invalid physical trace sample.");
    if (sample.targetInLane) entryTick ??= tick;
    if (!isEmpty) minimumClearanceM = Math.min(minimumClearanceM ?? Infinity, sample.bumperClearanceM);
    const slowed = sample.appliedBrake > 0 && sample.speedMps > .05 &&
      trace[tick + 1]?.speedMps < sample.speedMps - .01;
    const frame = frames.get(sample.frameId);
    const publication = frame?.results.selected;
    const same = publication && frame.streamId === sample.streamId && frame.tick <= tick && publication.publishedMs <= sample.atMs;
    const stale = same && (sample.atMs - frame.capturedMs >= profile.maximumAgeMs ||
      (tick - frame.tick) * STEP * 1000 >= profile.maximumAgeMs);
    if (control && tick < control.firstScoredStaleTick && sample.visualStatus === "ready") {
      const observed = frames.get(sample.visualFrameId);
      if (observed && observed.streamId === sample.visualStreamId && observed.tick <= tick &&
          observed.results.selected?.publishedMs <= sample.atMs && sample.atMs - observed.capturedMs < profile.maximumAgeMs &&
          (tick - observed.tick) * STEP * 1000 < profile.maximumAgeMs)
        observedFresh.add(observed.frameId);
    }
    const brakeClass = cameraBrakeClasses.get(sample.source);
    if (brakeClass) {
      requireEvidence(!control || tick < control.firstScoredStaleTick,
        "Camera brake recorded at or after the frozen stale-scoring cutoff.");
      const box = Number.isSafeInteger(sample.boxIndex) ? publication?.detections[sample.boxIndex] : null;
      const support = sample.cameraSupport;
      const expectedReason = brakeClass === "vehicle"
        ? ["observed-vehicle-view-caution", "camera-evidence-hold"].includes(sample.visualReason)
        : sample.visualReason !== "observed-vehicle-view-caution";
      const supportMatches = expectedReason && ((synthetic && !support && brakeClass === "person") ||
        (support?.status === "fresh" && support.trackLabel === brakeClass && typeof support.trackId === "string" &&
          support.trackId.length > 0 && support.trackId === sample.evidenceTrackId &&
          support.frameId === sample.frameId && support.streamId === sample.streamId && support.boxIndex === sample.boxIndex &&
          isDeepStrictEqual(support.box, box?.box) && sample.visualAvailable === true &&
          Number.isFinite(sample.visualAgeMs) && sample.visualAgeMs >= 0 && sample.visualAgeMs < profile.maximumAgeMs &&
          ["camera-pixels", "both"].includes(sample.productionSource)));
      requireEvidence(name === "camera-first" && kind !== "missing" && (!control || frame?.tick <= control.lastDeliveryTick) &&
        same && !stale && !sample.guardWouldBrake && sample.appliedBrake > 0 && box?.label === brakeClass && supportMatches,
      "Camera brake has stale/mismatched evidence, wrong detector/track class, or belongs to the independent guard.");
      if (stalePrefix) {
        if (brakeClass === "vehicle") {
          stalePrefix.vehicleBrakeTicks++;
          if (slowed) stalePrefix.firstVehicleSlowTick ??= tick;
        } else {
          stalePrefix.personBrakeTicks++;
          if (slowed) stalePrefix.firstPersonSlowTick ??= tick;
        }
      } else if (brakeClass === "vehicle") {
        vehicleCameraBrakeTicks++;
        if (slowed) vehicleCameraTick ??= tick;
      } else if (slowed) {
        cameraTick ??= tick;
        const mask = targetMask(frame, arm.targetId);
        const matchesTarget = synthetic && !frame.labelDiagnostics?.imageTruth
          ? frame.truth.some(truth => truth.label === "person" && truth.actorId === arm.targetId && iou(truth.box, box.box) >= .5)
          : mask.status === "eligible" && iou(mask.box, box.box) >= .5;
        if (matchesTarget) targetCameraTick ??= tick;
      }
    }
    if (sample.source === "guard") {
      requireEvidence(sample.guardWouldBrake && sample.appliedBrake > 0, "Guard attribution lacks an applied independent brake.");
      if (slowed) guardTick ??= tick;
    }
    if (sample.source === "unavailable-hold" && !sample.guardWouldBrake) {
      unavailable ||= kind === "missing" && frames.size === 0 && sample.appliedBrake > 0;
      if (control && tick >= control.firstScoredStaleTick && frame?.tick <= control.lastDeliveryTick && stale &&
          observedFresh.has(sample.frameId) && sample.visualAvailable === false && sample.visualStatus === "stale" &&
          sample.visualFrameId === sample.frameId && sample.visualStreamId === sample.streamId &&
          ["camera-pixels", "both"].includes(sample.productionSource) &&
          sample.visualCapMps === 0 && sample.finalMps === 0 &&
          [sample.requestedMps, sample.behaviorMps, sample.independentGuard?.capMps].every(n => Number.isFinite(n) && n > 0)) {
        const next = trace[tick + 1];
        const stopped = sample.appliedBrake === 0 && sample.speedMps === 0 && next?.speedMps === 0 &&
          Number.isFinite(sample.x) && Number.isFinite(sample.z) && next.x === sample.x && next.z === sample.z;
        if (slowed || stopped)
          staleHold ??= { tick, frameId: sample.frameId, kind: stopped ? "maintained-stop" : "applied-brake" };
      }
    }
  }
  requireEvidence((entryTick !== null) === crosses.has(kind), `Actual lane entry disagrees with ${kind} control.`);
  if (name === "camera-first" && ["missing", "stale"].includes(kind))
    requireEvidence(unavailable || staleHold, `The ${kind} control did not exhibit a camera-unavailable hold.`);
  return { entryTick, cameraTick, targetCameraTick, vehicleCameraTick, vehicleCameraBrakeTicks, guardTick, minimumClearanceM,
    ...(control ? { stalePrefix, staleHold } : {}) };
}

export function scoreMetroVisionPairs(manifest, recording) {
  const synthetic = manifest?.origin === "synthetic";
  requireEvidence(manifest?.schema === "metro-vision-frozen-v1" && recording?.schema === "metro-vision-pairs-v1" &&
    (synthetic || manifest.origin === rendered) && recording.origin === manifest.origin &&
    Array.isArray(manifest.cases) && manifest.cases.length && Array.isArray(recording.cases) &&
    recording.cases.length === manifest.cases.length, "A matched held-out manifest and recording are required.");
  const byId = new Map(recording.cases.map(trial => [trial.id, trial]));
  requireEvidence(byId.size === recording.cases.length &&
    new Set(manifest.cases.map(trial => trial.id)).size === manifest.cases.length &&
    new Set(manifest.cases.map(trial => trial.seed)).size === manifest.cases.length,
  "Frozen case IDs and seeds must be unique.");
  if (!synthetic) {
    const trials = manifest.cases;
    requireEvidence(kinds.every(kind => trials.some(trial => trial.kind === kind)) &&
      ["cross-right", "cross-left"].every(kind => trials.some(trial => trial.kind === kind && trial.population === "public")) &&
      trials.some(trial => trial.population === "lighter-control") &&
      ["flat", "slope", "occlusion"].every(tag => trials.some(trial =>
        ["cross-left", "cross-right"].includes(trial.kind) && trial.tags?.includes(tag))),
    "Frozen matrix must cover mirrored public crossings, flat/slope/occlusion, a lighter-density control, and all negative/control kinds.");
  }
  const frames = [];
  const pairs = manifest.cases.map(trial => {
    const { id, seed, kind, population, sampleTicks, durationTicks } = trial;
    const observed = byId.get(id);
    requireEvidence(typeof id === "string" && id.length > 0 && typeof seed === "string" && seed.length > 0 &&
      kinds.includes(kind) && ["public", "lighter-control"].includes(population) &&
      (synthetic || (Array.isArray(trial.tags) && trial.tags.every(tag => ["flat", "slope", "occlusion"].includes(tag)) &&
        !(trial.tags.includes("flat") && trial.tags.includes("slope")))) &&
      isHash(trial.stimulusSha256) && Number.isSafeInteger(durationTicks) && durationTicks > 1 && Array.isArray(sampleTicks) &&
      sampleTicks.every((tick, i) => Number.isSafeInteger(tick) && tick >= 0 && tick <= durationTicks &&
        (!i || tick > sampleTicks[i - 1])) && (kind === "missing" ? !sampleTicks.length : sampleTicks.length >= 2),
    "Invalid frozen vision case.");
    const camera = observed?.arms?.["camera-first"], baseline = observed?.arms?.["sensors-only"];
    const expectedPopulation = population === "public" ? profile.publicPopulation : profile.lighterControlPopulation;
    requireEvidence(observed?.seed === seed && camera && baseline && isHash(camera.openingSha256) &&
      camera.openingSha256 === baseline.openingSha256 && camera.stimulusSha256 === trial.stimulusSha256 &&
      baseline.stimulusSha256 === trial.stimulusSha256 && camera.targetId === baseline.targetId &&
      (kind === "empty" ? camera.targetId === null : typeof camera.targetId === "string" && camera.targetId.length) &&
      [camera, baseline].every(arm => isDeepStrictEqual(arm.population, expectedPopulation)) &&
      camera.trace?.[0]?.speedMps === baseline.trace?.[0]?.speedMps &&
      camera.trace?.[0]?.bumperClearanceM === baseline.trace?.[0]?.bumperClearanceM,
    "Vision arms must share the frozen seed, opening, population, target and stimulus.");
    const index = checkFrames(camera.frames, sampleTicks, synthetic);
    let targetWitnesses = camera.frames;
    if (kind === "missing" && (!synthetic || trial.withheldSampleTicks)) {
      const ticks = trial.withheldSampleTicks;
      requireEvidence(Array.isArray(ticks) && ticks.length >= 2 && ticks.every((tick, i) =>
        Number.isSafeInteger(tick) && tick >= 0 && tick <= durationTicks && (!i || tick > ticks[i - 1])),
      "Missing control requires manifest-bound withheld RGB sample ticks.");
      checkFrames(camera.withheldFrames, ticks, synthetic);
      requireEvidence(camera.withheldFrames.every(frame => frame.results.selected === null && frame.results.comparison === null),
        "Missing camera control must not deliver detector observations.");
      targetWitnesses = camera.withheldFrames;
    }
    if (kind === "stale") {
      requireEvidence(isDeepStrictEqual(trial.cameraDelivery, staleDelivery) &&
        sampleTicks.includes(staleDelivery.lastDeliveryTick) && sampleTicks.includes(staleDelivery.firstScoredStaleTick),
      "Missing or mismatched manifest-bound stale delivery and scoring cutoffs.");
      requireEvidence([camera.frames, baseline.frames ?? []].every(rows => rows.every(frame =>
        frame.tick <= staleDelivery.lastDeliveryTick || (frame.results.selected === null && frame.results.comparison === null))),
      "Detector observation delivered after the frozen stale delivery cutoff.");
    }
    frames.push(...index.values());
    const a = checkActuation(camera, trial, index, "camera-first", synthetic);
    const b = checkActuation(baseline, trial, new Map(), "sensors-only", synthetic);
    const lead = (first, later) => first === null || later === null ? null : (later - first) * STEP;
    const targetVisible = !synthetic || targetWitnesses.some(frame => frame.labelDiagnostics?.imageTruth)
      ? summarizeVisibleTarget(targetWitnesses, camera.targetId) : null;
    return { id, kind, population, cameraFirst: a, sensorsOnly: b,
      ...(targetVisible ? { targetVisible } : {}),
      cameraLeadToActualEntryS: lead(a.targetCameraTick, a.entryTick),
      cameraLeadVsBaselineGuardS: lead(a.targetCameraTick, b.guardTick),
      baselineGuardLeadToActualEntryS: lead(b.guardTick, b.entryTick),
      clearanceDeltaM: kind === "empty" ? null : a.minimumClearanceM - b.minimumClearanceM };
  });
  return { status: synthetic ? "SYNTHETIC_ONLY" : "MEASURED", origin: manifest.origin, eligibleRenderedEvidence: !synthetic,
    detector: { selected: detectorScore(frames, "selected"), comparison: detectorScore(frames, "comparison") }, pairs };
}

async function probeRetainedWorker() {
  const frame = JSON.parse(await readFile(join(root, retainedPath), "utf8"));
  const jpeg = Buffer.from(frame.imageJpegBase64, "base64");
  requireEvidence(cameraJpeg(jpeg), "Retained sample is not a 640×360 camera JPEG.");
  const repetitions = 5;
  const requests = Array.from({ length: repetitions }, (_, i) => JSON.stringify({
    type: "frame", requestId: i + 1, frame: { ...frame, frameId: frame.frameId + i },
  })).join("\n") + "\n";
  const python = join(root, ".venv-perception", "Scripts", "python.exe");
  const proc = spawnSync(python, ["-B", "-m", "backend.threejs.vision_tracking", "--worker"],
    { cwd: root, input: requests, encoding: "utf8", timeout: 30_000, windowsHide: true });
  if (proc.error) throw proc.error;
  if (proc.status !== 0) throw new Error(`Installed worker exited ${proc.status}: ${proc.stderr.trim()}`);
  const [ready, ...messages] = proc.stdout.trim().split("\n").map(line => JSON.parse(line));
  requireEvidence(ready?.type === "ready" && isDeepStrictEqual(ready.model, selected) && messages.length === repetitions &&
    messages.every((msg, i) => msg.type === "result" && msg.requestId === i + 1 &&
      msg.result?.streamId === frame.streamId && msg.result.frameId === frame.frameId + i &&
      msg.result.width === profile.width && msg.result.height === profile.height &&
      Number.isFinite(msg.result.latencyMs) && isDeepStrictEqual(msg.result.model, selected)),
  "Installed pinned worker did not return exact retained-frame results.");
  const times = messages.map(msg => msg.result.latencyMs);
  return { status: "RETAINED_CPU_PROBE", eligibleRenderedEvidence: false, sample: retainedPath,
    jpegSha256: hash(jpeg), model: ready.model, repetitions,
    workerMedianMs: percentile(times, .5), workerP95Ms: percentile(times, .95),
    detectionsPerRepeat: messages.map(msg => msg.result.detections.length), renderedHoldout: "BLOCKED",
    scope: "The same historical JPEG, repeated; no held-out labels, per-frame end-to-end or applied driving measurements." };
}

async function main() {
  const { positionals, values } = parseArgs({ allowPositionals: true, options: {
    manifest: { type: "string" }, manifestSha: { type: "string" },
    recording: { type: "string" }, recordingSha: { type: "string" }, help: { type: "boolean" },
  } });
  const usage = "node tools/verify-metro-audit-models.mjs [probe-retained | identity | " +
    "score --manifest FILE --manifestSha SHA --recording FILE --recordingSha SHA]";
  if (values.help) return console.log(usage);
  const [mode] = positionals;
  if (!mode && !Object.keys(values).length) {
    console.log(JSON.stringify({ status: "BLOCKED", reason: "No independently frozen current rendered-pixel and paired brake capture was supplied.",
      metrics: null, usage }, null, 2));
    process.exitCode = 2;
    return;
  }
  if (positionals.length !== 1) throw new Error(usage);
  let report;
  if (mode === "probe-retained" && !Object.keys(values).length) report = await probeRetainedWorker();
  else if (mode === "identity" && !Object.keys(values).length) report = await metroVisionIdentity();
  else if (mode === "score" && values.manifest && values.recording && isHash(values.manifestSha) && isHash(values.recordingSha)) {
    const [manifestBytes, recordingBytes, identity, weights] = await Promise.all([
      readFile(values.manifest), readFile(values.recording), metroVisionIdentity(), readFile(join(root, weightsPath)),
    ]);
    requireEvidence(hash(manifestBytes) === values.manifestSha && hash(recordingBytes) === values.recordingSha,
      "Expected externally frozen split and independently retained capture digests.");
    const manifest = JSON.parse(manifestBytes), recording = JSON.parse(recordingBytes);
    requireEvidence(manifest.origin === rendered && recording.manifestSha256 === values.manifestSha &&
      isDeepStrictEqual(manifest.identity, identity) && isDeepStrictEqual(recording.identity, identity) &&
      hash(weights) === selected.weightsSha256, "Synthetic, stale or mismatched rendered evidence cannot be scored by the held-out CLI.");
    report = { manifestSha256: values.manifestSha, recordingSha256: values.recordingSha,
      identity, ...scoreMetroVisionPairs(manifest, recording) };
  } else throw new Error(usage);
  console.log(JSON.stringify(report, null, 2));
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try { await main(); }
  catch (error) {
    console.error(JSON.stringify({ status: "BLOCKED", reason: error.message, metrics: null }));
    process.exitCode = 2;
  }
}
