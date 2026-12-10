import { pairCameraEvidence, projectPixelTrack } from "../computer_vision/camera-evidence.js";
import {
  forecastPursuitSurface, PURSUIT_SCAN_RANGE_M, PURSUIT_SCAN_RAYS, PURSUIT_SCAN_TICKS,
} from "../signal_processing/pursuit-scanner.js";

const hues = { static: "#7d7365", civilian: "#38b29a", police: "#e85d2a", pedestrian: "#f0a830" };
const returnRadii = { pedestrian: 3.6, police: 3.1, civilian: 2.7, static: 2.0 };
const rayStep = 2 * Math.PI / PURSUIT_SCAN_RAYS;
const labels = { matched: "Camera recognition live", off: "Detector off", waiting: "Waiting for recognition",
  stale: "Camera result expired", starting: "Starting detector", mismatch: "Image does not match result",
  unavailable: "Detector unavailable", error: "Detector error" };
const text = (node, value) => { if (node.textContent !== value) node.textContent = value; };
const freshScan = (scan, tick, paused = false) =>
  Boolean(scan && tick >= scan.tick && (paused || tick - scan.tick < PURSUIT_SCAN_TICKS));
const freshForecastScan = (scan, tick, paused = false) =>
  Boolean(scan && tick >= scan.tick && (paused || tick - scan.tick < PURSUIT_SCAN_TICKS * 2));

function compareForecastPriority(a, b) {
  if (a.ahead !== b.ahead) return b.ahead - a.ahead;
  if (a.ahead) {
    const costA = a.absRight * 1.75 + a.range;
    const costB = b.absRight * 1.75 + b.range;
    if (Math.abs(costA - costB) > 1e-6) return costA - costB;
  }
  if (Math.abs(a.range - b.range) > 1e-6) return a.range - b.range;
  return a.absRight - b.absRight;
}

export function pedestrianForecasts({ scan, tick, pair, paused = false }) {
  const ego = pair?.frame?.ego;
  const hasEgo = ego && [ego.x, ego.z, ego.headingRad].every(Number.isFinite);
  const cosE = hasEgo ? Math.cos(ego.headingRad) : 1;
  const sinE = hasEgo ? Math.sin(ego.headingRad) : 0;
  const camera = (pair?.visual?.tracks ?? []).flatMap(track => {
    if (track.label !== "person") return [];
    const fitted = projectPixelTrack(track, pair);
    if (!fitted?.predicted.length) return [];
    const { x, z } = track.position, { x: vx, z: vz } = track.velocity;
    const rightM = hasEgo ? (x - ego.x) * cosE - (z - ego.z) * sinE : 0;
    const forwardM = hasEgo ? (x - ego.x) * sinE + (z - ego.z) * cosE : 10;
    return [{
      forecast: { id: `camera:${track.id}`, source: "camera", heading: Math.atan2(vx, vz),
        points: [0, .5, 1, 2].map(secondsAhead => ({ x: x + vx * secondsAhead, z: z + vz * secondsAhead, secondsAhead })) },
      ahead: forwardM > -1.0 ? 1 : 0,
      absRight: Math.abs(rightM),
      range: Math.hypot(rightM, forwardM),
    }];
  });
  const sensor = !freshForecastScan(scan, tick, paused) ? [] : scan.tracks.flatMap(track => {
    if (track.kind !== "pedestrian" || track.ageS !== 0 || !track.motionKnown) return [];
    const { observedXM: x, observedZM: z, estimatedXMps: vx, estimatedZMps: vz, rightM, forwardM } = track;
    const speed = Math.hypot(vx, vz);
    if (!(speed >= .25 && speed <= 5.2) || camera.some(({ forecast: { points: [at] } }) => Math.hypot(at.x - x, at.z - z) < 1.05))
      return [];
    const points = forecastPursuitSurface(track).points
      .filter(({ secondsAhead, allowanceM }) => [.5, 1, 2].includes(secondsAhead) && allowanceM < 5.2)
      .map(({ xM, zM, secondsAhead }) => ({ x: xM, z: zM, secondsAhead }));
    return points.length ? [{
      forecast: { id: `range:${track.trackId}`, source: "sensor", heading: Math.atan2(vx, vz),
        points: [{ x, z, secondsAhead: 0 }, ...points] },
      ahead: forwardM > -1.0 ? 1 : 0,
      absRight: Math.abs(rightM),
      range: Math.hypot(rightM, forwardM),
    }] : [];
  });
  return [...camera, ...sensor]
    .sort(compareForecastPriority)
    .slice(0, 6)
    .map(({ forecast }) => forecast);
}

function drawRange(ctx, scan) {
  const { width, height } = ctx.canvas, size = Math.min(width, height), center = width / 2, y = height / 2;
  const scale = size * .451 / PURSUIT_SCAN_RANGE_M;
  ctx.fillStyle = "#161412";
  ctx.fillRect(0, 0, width, height);
  ctx.strokeStyle = "rgba(216, 202, 178, 0.18)";
  ctx.lineWidth = 1;
  for (let ring = 1; ring <= 4; ring++) {
    ctx.beginPath();
    ctx.arc(center, y, ring * PURSUIT_SCAN_RANGE_M * scale / 4, 0, Math.PI * 2);
    ctx.stroke();
  }
  if (scan) {
    const returns = [];
    ctx.strokeStyle = "rgba(216, 202, 178, 0.36)";
    ctx.beginPath();
    for (const [i, ray] of scan.rays.entries()) {
      const angle = i * rayStep, extent = ray.rangeM * scale;
      const x = center + Math.sin(angle) * extent, endY = y - Math.cos(angle) * extent;
      ctx.moveTo(center, y);
      ctx.lineTo(x, endY);
      if (ray.kind !== "none") returns.push({ x, y: endY, kind: ray.kind });
    }
    ctx.stroke();
    for (const { x, y: endY, kind } of returns) {
      ctx.fillStyle = hues[kind] ?? hues.static;
      ctx.beginPath();
      ctx.arc(x, endY, returnRadii[kind] ?? returnRadii.static, 0, Math.PI * 2);
      ctx.fill();
    }
    // Fine pedestrian observations provide return points, not another clearance scan.
    ctx.fillStyle = hues.pedestrian;
    for (const track of scan.tracks) {
      if (track.kind !== "pedestrian" || track.ageS !== 0) continue;
      ctx.beginPath();
      ctx.arc(center + track.rightM * scale, y - track.forwardM * scale, 4, 0, Math.PI * 2);
      ctx.fill();
    }
  }
  ctx.fillStyle = "#f6efe2";
  ctx.beginPath();
  ctx.moveTo(center, y - 8);
  ctx.lineTo(center + 5, y + 5);
  ctx.lineTo(center - 5, y + 5);
  ctx.closePath();
  ctx.fill();
  ctx.font = '600 12px "Bahnschrift", "Segoe UI", system-ui, sans-serif';
  ctx.fillStyle = "#c4b69e";
  ctx.fillText(`${PURSUIT_SCAN_RANGE_M} m`, 9, height - 8);
  ctx.fillText("Front", 9, 17);
}

export function mountCityPerception(get, { onVisibility, onDetector }) {
  const panel = get("driveSense"), toggle = get("driveSenseBtn"), detector = get("driveSenseDetector");
  const image = get("driveSenseImage"), camera = image.getContext("2d");
  const rangeMap = get("driveSenseMap"), range = rangeMap.getContext("2d"), rangeStatus = get("driveSenseRangeStatus");
  rangeMap.setAttribute("aria-label", "Virtual range map. Lines stop at the first return or sensor limit. "
    + "Dots mark returns, including fine pedestrian returns. Rings mark distance.");
  rangeMap.setAttribute("aria-describedby", "driveSenseRangeStatus");
  const empty = get("driveSenseEmpty"), status = get("driveSenseRecognition");
  let key = null, rendered = null, generation = 0, drawingScan, busy = false;
  let report = null;
  function clearImage(message) {
    camera.clearRect(0, 0, image.width, image.height);
    image.hidden = true;
    delete image.dataset.frameId;
    delete image.dataset.streamId;
    rendered = null;
    empty.hidden = false;
    text(empty, message);
  }
  function show(value) {
    if (value === !panel.hidden) return;
    panel.hidden = !value;
    toggle.setAttribute("aria-expanded", String(value));
    if (!value) {
      generation++;
      key = drawingScan = report = null;
      clearImage("Waiting for front RGB…");
    }
    onVisibility(value);
  }
  toggle.onclick = () => show(panel.hidden);
  get("driveSenseClose").onclick = () => { show(false); toggle.focus(); };
  detector.onclick = async () => {
    busy = detector.disabled = true;
    const error = get("driveSenseError");
    error.hidden = true;
    try {
      const result = await onDetector();
      if (!result?.ok) throw new Error(result?.error || "Camera could not change state.");
    } catch (failure) {
      text(error, failure.message);
      error.hidden = false;
    } finally {
      busy = detector.disabled = false;
    }
  };

  function update({ scan, tick, evidence, paused = false }) {
    if (panel.hidden) return [];
    const sensed = freshScan(scan, tick, paused) ? scan : null;
    if (sensed !== drawingScan) {
      drawRange(range, sensed);
      drawingScan = sensed;
    }
    text(rangeStatus, sensed ? `${PURSUIT_SCAN_RAYS} sampled rays · gaps and behind hits: unknown`
      : "Waiting for a current scan · range unknown");
    const ageS = evidence.frame ? tick / 60 - evidence.frame.simulationTimeS : 0;
    const pair = pairCameraEvidence(ageS > .75 || ageS < -.00001
      ? { ...evidence, availability: { status: "stale" } } : evidence);
    const people = pair.result?.detections.filter(detection => detection.label === "person").length ?? 0;
    const vehicles = pair.result?.detections.filter(detection => detection.label === "vehicle").length ?? 0;
    const recognition = `${people} ${people === 1 ? "person" : "people"} · ${vehicles} ${vehicles === 1 ? "vehicle" : "vehicles"}`;
    const state = labels[pair.status] ?? "Waiting for front camera";
    text(status, pair.canAnalyze
      ? rendered?.key === pair.key && rendered.analyzed ? recognition : "Matching camera image…"
      : state);
    text(detector, evidence.enabled ? "Stop detector" : "Start detector");
    detector.disabled = busy;
    if ((!pair.canAnalyze && rendered?.analyzed) || pair.status === "stale") clearImage(state);
    const nextKey = pair.key && `${pair.key}:${pair.status}`;
    if (key !== nextKey) {
      key = nextKey;
      const current = ++generation;
      if (!pair.rawAvailable || pair.status === "stale") clearImage(state);
      else {
        const next = new Image();
        next.src = `data:image/jpeg;base64,${pair.frame.imageJpegBase64}`;
        next.decode().then(() => {
          if (generation !== current || panel.hidden) return;
          image.width = pair.frame.camera.width;
          image.height = pair.frame.camera.height;
          camera.drawImage(next, 0, 0, image.width, image.height);
          for (const detection of pair.result?.detections ?? []) {
            const [x1, y1, x2, y2] = detection.box;
            const label = detection.label === "person" ? "Person" : detection.label === "vehicle" ? "Vehicle" : "Motion";
            const labelY = Math.max(21, y1);
            camera.strokeStyle = detection.label === "person" ? "#f0a830" : "#38b29a";
            camera.lineWidth = 3;
            camera.strokeRect(x1, y1, x2 - x1, y2 - y1);
            camera.font = '700 20px "Bahnschrift", "Segoe UI", system-ui, sans-serif';
            camera.fillStyle = "rgba(24, 21, 18, 0.90)";
            camera.fillRect(x1, labelY - 21, camera.measureText(label).width + 12, 23);
            camera.fillStyle = camera.strokeStyle;
            camera.fillText(label, x1 + 5, labelY - 3);
          }
          image.hidden = false;
          empty.hidden = true;
          image.dataset.frameId = String(pair.frame.frameId);
          image.dataset.streamId = pair.frame.streamId;
          rendered = { key: pair.key, analyzed: pair.canAnalyze };
          if (pair.canAnalyze) text(status, recognition);
        }).catch(() => {
          if (generation === current) clearImage("Front RGB could not be decoded.");
        });
      }
    }
    const forecasts = pedestrianForecasts({ scan: sensed, tick, pair, paused });
    report = { rangeTick: sensed?.tick ?? null, camera: pair.status, cameraFrame: pair.result?.frameId ?? null,
      cameraSource: pair.result?.model.id ?? null, people, vehicles,
      forecasts: forecasts.map(({ id, source, points }) => ({ id, source, points })) };
    return forecasts;
  }
  return { show, update, get open() { return !panel.hidden; }, get report() { return report; } };
}
