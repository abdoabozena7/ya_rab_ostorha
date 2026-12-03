const clamp = (value, low, high) => Math.min(high, Math.max(low, value));

export function buildVisionNetworkFrame({
  evidence = null,
  visualState = null,
  egoSpeedMps = 0,
} = {}) {
  const enabled = Boolean(evidence?.enabled);
  const result = evidence?.result ?? null;
  const visual = visualState ?? evidence?.visual ?? null;
  const frame = evidence?.frame ?? null;
  const availabilityStatus =
    typeof evidence?.availability === "string"
      ? evidence.availability
      : (evidence?.availability?.status ?? "disabled");

  const availabilityError =
    typeof evidence?.availability === "object" ? (evidence?.availability?.error ?? null) : null;
  const isStarting =
    availabilityStatus === "starting" ||
    availabilityStatus === "loading" ||
    availabilityStatus === "waiting";
  const isStale =
    availabilityStatus === "stale" ||
    (availabilityStatus !== "error" && visual?.status === "stale");
  const isError =
    !isStale &&
    (availabilityStatus === "error" ||
      visual?.status === "error" ||
      Boolean(availabilityError));
  const isStaleOrError = isStale || isError;
  const availabilityReady =
    !isStaleOrError &&
    !isStarting &&
    availabilityStatus !== "disabled" &&
    availabilityStatus !== "unavailable" &&
    (typeof evidence?.availability !== "object" || evidence?.availability?.available !== false);
  const available = Boolean(enabled && availabilityReady && (result || visual?.available));
  const camera = frame?.camera ?? result?.camera ?? null;
  const width = Number.isFinite(camera?.width) ? camera.width : (result?.width ?? 640);
  const height = Number.isFinite(camera?.height) ? camera.height : (result?.height ?? 360);
  const frameArea = Math.max(1, width * height);

  const detections = available && Array.isArray(result?.detections) ? result.detections : [];
  const tracks = available && Array.isArray(visual?.tracks) ? visual.tracks : [];
  const forecasts = available && Array.isArray(visual?.forecasts) ? visual.forecasts : [];
  const decision = available ? (visual?.decision ?? null) : null;

  const hasFrame = Boolean(frame);
  const fovDeg = Number.isFinite(camera?.fovYDeg) ? camera.fovYDeg : 76;
  const camHeightM =
    Number.isFinite(camera?.position?.y) && Number.isFinite(camera?.groundY)
      ? Math.max(0, camera.position.y - camera.groundY)
      : 0;
  const ageMs = Number.isFinite(visual?.ageMs) ? visual.ageMs : null;
  const freshness = available
    ? ageMs !== null
      ? clamp(1 - ageMs / 750, -0.5, 1)
      : 0.85
    : 0;
  const latencyMs = Number.isFinite(result?.latencyMs)
    ? result.latencyMs
    : Number.isFinite(visual?.latencyMs)
      ? visual.latencyMs
      : 0;
  const latencyScore = available && latencyMs > 0 ? clamp(1 - latencyMs / 180, 0.15, 1) : 0;
  const normSpeed = clamp(Math.abs(egoSpeedMps) / 18, 0, 1);

  const layer0Nodes = [
    {
      id: "cv-frame",
      label: "Frame admitted",
      rawValue: hasFrame ? 1 : 0,
      activation: hasFrame ? 0.9 : 0,
      signed: hasFrame ? 1 : 0,
    },
    {
      id: "cv-rgb-full",
      label: `Full RGB ${width}×${height}`,
      rawValue: hasFrame ? 1 : 0,
      activation: available ? 0.92 : hasFrame ? 0.25 : 0,
      signed: hasFrame ? 1 : 0,
    },
    {
      id: "cv-rgb-focus",
      label: `Focus crop ${Math.round(width / 2)}×${Math.round(height / 2)}`,
      rawValue: available ? 1 : 0,
      activation: available ? 0.86 : 0,
      signed: available ? 1 : 0,
    },
    {
      id: "cv-calib",
      label: `FOV ${Math.round(fovDeg)}° calib`,
      rawValue: camera ? fovDeg / 100 : 0,
      activation: camera ? 0.72 : 0,
      signed: camera ? fovDeg / 100 : 0,
    },
    {
      id: "cv-ground",
      label: "Ground plane",
      rawValue: camHeightM,
      activation: camHeightM > 0.1 ? clamp(camHeightM / 2.2, 0.25, 0.9) : 0,
      signed: camHeightM,
    },
    {
      id: "cv-speed",
      label: "Ego speed",
      rawValue: egoSpeedMps,
      activation: clamp(normSpeed, 0.08, 1),
      signed: egoSpeedMps,
    },
    {
      id: "cv-fresh",
      label: "Frame freshness",
      rawValue: freshness,
      activation: freshness > 0 ? clamp(freshness, 0.15, 1) : 0,
      signed: freshness,
    },
    {
      id: "cv-latency",
      label: "Worker latency",
      rawValue: latencyMs,
      activation: latencyScore,
      signed: available ? latencyScore : 0,
    },
    {
      id: "cv-live",
      label: "Detector live",
      rawValue: available ? 1 : 0,
      activation: available ? 1 : 0,
      signed: available ? 1 : -1,
    },
  ];

  let fullS8 = 0;
  let fullS16 = 0;
  let fullS32 = 0;
  let focusS8 = 0;
  let focusS16 = 0;
  let nmsPeak = 0;
  let footpointGate = 0;

  for (const det of detections) {
    const conf = Number.isFinite(det?.confidence) ? clamp(det.confidence, 0, 1) : 0;
    const box = Array.isArray(det?.box) && det.box.length === 4 ? det.box : null;
    if (conf > nmsPeak) nmsPeak = conf;
    if (!box) continue;

    const bw = Math.max(0, box[2] - box[0]);
    const bh = Math.max(0, box[3] - box[1]);
    const cx = (box[0] + box[2]) * 0.5;
    const cy = (box[1] + box[3]) * 0.5;
    const scale = Math.sqrt((bw * bh) / frameArea);

    if (scale < 0.11) fullS8 = Math.max(fullS8, conf);
    if (scale >= 0.07 && scale <= 0.28) fullS16 = Math.max(fullS16, conf);
    if (scale > 0.18) fullS32 = Math.max(fullS32, conf);

    const inFocus =
      cx >= width * 0.22 &&
      cx <= width * 0.78 &&
      cy >= height * 0.18 &&
      cy <= height * 0.84;
    if (inFocus) {
      if (scale < 0.18) focusS8 = Math.max(focusS8, conf);
      if (scale >= 0.08) focusS16 = Math.max(focusS16, conf);
    }

    if (box[3] >= height * 0.42) {
      footpointGate = Math.max(footpointGate, conf);
    }
  }

  if (available && detections.length === 0) {
    fullS8 = 0.14;
    fullS16 = 0.14;
    fullS32 = 0.12;
    focusS8 = 0.14;
    focusS16 = 0.12;
  }

  const tensorHealth = available ? 1 : isError ? -0.6 : isStale ? -0.25 : 0;

  const layer1Nodes = [
    { id: "fpn-full-s8", label: "Full S8 · 52×52", rawValue: fullS8, bias: 0, activation: fullS8, signed: fullS8 },
    { id: "fpn-full-s16", label: "Full S16 · 26×26", rawValue: fullS16, bias: 0, activation: fullS16, signed: fullS16 },
    { id: "fpn-full-s32", label: "Full S32 · 13×13", rawValue: fullS32, bias: 0, activation: fullS32, signed: fullS32 },
    { id: "fpn-focus-s8", label: "Focus S8 · 52×52", rawValue: focusS8, bias: 0, activation: focusS8, signed: focusS8 },
    { id: "fpn-focus-s16", label: "Focus S16 · 26×26", rawValue: focusS16, bias: 0, activation: focusS16, signed: focusS16 },
    { id: "fpn-nms", label: "Classwise NMS", rawValue: nmsPeak, bias: 0, activation: nmsPeak, signed: nmsPeak },
    { id: "fpn-footpoint", label: "Footpoint gate", rawValue: footpointGate, bias: 0, activation: footpointGate, signed: footpointGate },
    { id: "fpn-health", label: "Tensor health", rawValue: tensorHealth, bias: 0, activation: tensorHealth > 0 ? tensorHealth : 0, signed: tensorHealth },
  ];

  let personScore = 0;
  let vehicleScore = 0;
  for (const det of detections) {
    const conf = Number.isFinite(det?.confidence) ? clamp(det.confidence, 0, 1) : 0;
    if (det?.label === "person") personScore = Math.max(personScore, conf);
    else if (det?.label === "vehicle" || det?.label === "motion") vehicleScore = Math.max(vehicleScore, conf);
  }
  for (const track of tracks) {
    const conf = Number.isFinite(track?.confidence) ? clamp(track.confidence, 0, 1) : 0.7;
    if (track?.label === "person") personScore = Math.max(personScore, conf);
    else if (track?.label === "vehicle") vehicleScore = Math.max(vehicleScore, conf);
  }

  const projectedCount = Number.isFinite(visual?.projectedDetections)
    ? visual.projectedDetections
    : tracks.length;
  const projectedActivation = available
    ? clamp(projectedCount / Math.max(1, detections.length, projectedCount), 0, 1)
    : 0;
  const reliableTracks = tracks.filter((t) => t?.reliable).length;
  const minSigmaM = tracks.length
    ? Math.min(...tracks.map((t) => (Number.isFinite(t?.uncertaintyM) ? t.uncertaintyM : 1)))
    : 0;
  const sigmaConfidence = tracks.length ? clamp(1 - minSigmaM, 0.1, 1) : 0;

  const conflictForecasts = forecasts.filter((f) => f?.conflict);
  const hasConflict = Boolean(conflictForecasts.length > 0 || decision?.brake);
  const conflictScore = hasConflict
    ? clamp(Number.isFinite(decision?.confidence) ? decision.confidence : Math.max(0.75, personScore), 0.2, 1)
    : 0;

  let minCrossingS = Infinity;
  for (const f of forecasts) {
    if (Number.isFinite(f?.crossingTimeS) && f.crossingTimeS > 0 && f.crossingTimeS < minCrossingS) {
      minCrossingS = f.crossingTimeS;
    }
  }
  if (!Number.isFinite(minCrossingS) && Number.isFinite(decision?.crossingTimeS) && decision.crossingTimeS > 0) {
    minCrossingS = decision.crossingTimeS;
  }
  const inverseTtc = Number.isFinite(minCrossingS) ? clamp(1 / Math.max(0.35, minCrossingS), 0, 2.8) : 0;

  const layer2Nodes = [
    { id: "risk-person", label: "Person score", rawValue: personScore, bias: 0, activation: personScore, signed: personScore },
    { id: "risk-vehicle", label: "Vehicle score", rawValue: vehicleScore, bias: 0, activation: vehicleScore, signed: vehicleScore },
    { id: "risk-ground", label: "Projected ground", rawValue: projectedCount, bias: 0, activation: projectedActivation, signed: projectedActivation },
    { id: "risk-tracks", label: "Kalman tracks", rawValue: tracks.length, bias: 0, activation: clamp(tracks.length / 4, 0, 1), signed: tracks.length },
    { id: "risk-reliable", label: "Reliable motion", rawValue: reliableTracks, bias: 0, activation: clamp(reliableTracks / Math.max(1, tracks.length), 0, 1), signed: reliableTracks },
    { id: "risk-sigma", label: "Position σ bound", rawValue: tracks.length ? minSigmaM : 0, bias: 0, activation: sigmaConfidence, signed: sigmaConfidence },
    { id: "risk-conflict", label: "Crossing conflict", rawValue: conflictScore, bias: 0, activation: conflictScore, signed: conflictScore },
    { id: "risk-ttc", label: "Inverse TTC", rawValue: inverseTtc, bias: 0, activation: clamp(inverseTtc / 1.4, 0, 1), signed: inverseTtc },
  ];

  const reason = typeof decision?.reason === "string" ? decision.reason : "";
  const isBraking = Boolean(available && decision?.brake);
  const targetSpeedMps = Number.isFinite(decision?.targetSpeedMps)
    ? decision.targetSpeedMps
    : egoSpeedMps;

  const standbySelected = !available || isStale;
  const committedSelected = !standbySelected && isBraking && /committed/i.test(reason);
  const awaitSelected = !standbySelected && isBraking && !committedSelected && /awaiting/i.test(reason);
  const crossingBrakeSelected = !standbySelected && isBraking && !committedSelected && !awaitSelected;
  const slowSelected = !standbySelected && !isBraking && targetSpeedMps > 0 && targetSpeedMps < 3.0 && egoSpeedMps >= 3.0;
  const cautionSelected =
    !standbySelected &&
    !isBraking &&
    !slowSelected &&
    Number.isFinite(decision?.targetSpeedMps) &&
    targetSpeedMps < egoSpeedMps - 0.4;
  const clearSelected =
    !standbySelected &&
    !isBraking &&
    !slowSelected &&
    !cautionSelected;

  const confValue = Number.isFinite(decision?.confidence)
    ? decision.confidence
    : Math.max(personScore, vehicleScore, available ? 0.8 : 0);

  const layer3Nodes = [
    {
      id: "cv-out-clear",
      label: "Clear cruise",
      rawValue: clearSelected ? Math.max(0.5, 1 - conflictScore) : available ? -conflictScore : 0,
      activation: clearSelected ? 0.88 : 0,
      signed: clearSelected ? 1 : -conflictScore,
      selected: clearSelected,
    },
    {
      id: "cv-out-caution",
      label: "Caution cap",
      rawValue: cautionSelected ? targetSpeedMps : 0,
      activation: cautionSelected ? 0.78 : 0,
      signed: cautionSelected ? 1 : 0,
      selected: cautionSelected,
    },
    {
      id: "cv-out-slow",
      label: "Slow approach",
      rawValue: slowSelected ? targetSpeedMps : 0,
      activation: slowSelected ? 0.82 : 0,
      signed: slowSelected ? 1 : 0,
      selected: slowSelected,
    },
    {
      id: "cv-out-brake",
      label: "Crossing brake",
      rawValue: crossingBrakeSelected ? confValue : available ? -0.25 : 0,
      activation: crossingBrakeSelected ? clamp(confValue, 0.5, 1) : 0,
      signed: crossingBrakeSelected ? confValue : -0.25,
      selected: crossingBrakeSelected,
    },
    {
      id: "cv-out-stop",
      label: "Committed stop",
      rawValue: committedSelected ? confValue : 0,
      activation: committedSelected ? 0.92 : 0,
      signed: committedSelected ? confValue : 0,
      selected: committedSelected,
    },
    {
      id: "cv-out-await",
      label: "Await clearance",
      rawValue: awaitSelected ? confValue : 0,
      activation: awaitSelected ? 0.86 : 0,
      signed: awaitSelected ? confValue : 0,
      selected: awaitSelected,
    },
    {
      id: "cv-out-standby",
      label: "Standby / Hold",
      rawValue: standbySelected ? 1 : -0.8,
      activation: standbySelected ? 0.65 : 0,
      signed: standbySelected ? 1 : -0.8,
      selected: standbySelected,
    },
  ];

  const edges = [];
  if (available) {
    const l0ToL1 = [
      [0, 7, 0.7],
      [1, 0, Math.max(0.2, fullS8)],
      [1, 1, Math.max(0.2, fullS16)],
      [1, 2, Math.max(0.2, fullS32)],
      [2, 3, Math.max(0.2, focusS8)],
      [2, 4, Math.max(0.2, focusS16)],
      [3, 6, footpointGate > 0 ? footpointGate : 0.25],
      [4, 6, footpointGate > 0 ? footpointGate * 0.85 : 0.22],
      [6, 7, freshness],
      [7, 5, latencyScore * 0.6],
      [8, 5, Math.max(0.3, nmsPeak)],
      [8, 7, tensorHealth],
    ];
    for (const [fromIndex, toIndex, flux] of l0ToL1) {
      edges.push({ fromLayer: 0, fromIndex, toLayer: 1, toIndex, weight: 1, flux });
    }

    const l1ToL2 = [
      [0, 0, fullS8 * 0.7],
      [1, 0, fullS16 * 0.85],
      [2, 1, fullS32 * 0.85],
      [3, 0, focusS8 * 0.9],
      [4, 0, focusS16 * 0.8],
      [5, 0, personScore],
      [5, 1, vehicleScore],
      [6, 2, projectedActivation],
      [6, 3, clamp(tracks.length / 3, 0.15, 1)],
      [6, 5, sigmaConfidence],
      [7, 4, clamp(reliableTracks / Math.max(1, tracks.length), 0.15, 1)],
      [5, 6, conflictScore > 0 ? conflictScore : -0.25],
      [6, 7, clamp(inverseTtc / 1.4, 0, 1)],
    ];
    for (const [fromIndex, toIndex, flux] of l1ToL2) {
      if (Math.abs(flux) > 0.04) {
        edges.push({ fromLayer: 1, fromIndex, toLayer: 2, toIndex, weight: 1, flux });
      }
    }

    const l2ToL3 = [
      [0, 3, hasConflict ? personScore : -0.2],
      [6, 3, hasConflict ? conflictScore : -0.45],
      [7, 3, hasConflict ? clamp(inverseTtc / 1.4, 0.3, 1) : -0.2],
      [6, 0, hasConflict ? -conflictScore : 0.82],
      [7, 0, hasConflict ? -clamp(inverseTtc / 1.4, 0.2, 1) : 0.45],
      [4, 4, committedSelected ? 0.9 : 0],
      [4, 5, awaitSelected ? 0.85 : 0],
      [1, 1, cautionSelected ? Math.max(0.45, vehicleScore) : 0],
      [5, 2, slowSelected ? 0.75 : 0],
      [2, 6, isStale ? 0.75 : -0.6],
    ];
    for (const [fromIndex, toIndex, flux] of l2ToL3) {
      if (Math.abs(flux) > 0.04) {
        edges.push({ fromLayer: 2, fromIndex, toLayer: 3, toIndex, weight: 1, flux });
      }
    }
  } else {
    edges.push(
      { fromLayer: 0, fromIndex: 8, toLayer: 1, toIndex: 7, weight: 1, flux: -0.65 },
      { fromLayer: 1, fromIndex: 7, toLayer: 2, toIndex: 6, weight: 1, flux: -0.55 },
      { fromLayer: 2, fromIndex: 6, toLayer: 3, toIndex: 6, weight: 1, flux: 0.75 },
    );
  }

  const modelId = result?.model?.id ?? visual?.model?.id ?? "YOLOX-Tiny ONNX";
  let statusLabel = "Detector standby";
  let subtitle;
  if (isError) {
    statusLabel = "Detector error";
    subtitle = `Detector error · standby — ${availabilityError || "startup or inference failed; retry detector"}`;
  } else if (isStale) {
    statusLabel = "Updating detector…";
    subtitle = `Updating detector… · ${availabilityError || "awaiting next fresh RGB inference"}`;
  } else if (isStarting) {
    statusLabel = "Starting detector…";
    subtitle = "Detector starting · standby until first analysed RGB frame arrives";
  } else if (!enabled || availabilityStatus === "disabled") {
    statusLabel = "Detector standby";
    subtitle = "Detector off · standby — start detector in Camera or Car's view";
  } else if (!available) {
    statusLabel = "Updating detector…";
    subtitle = `Updating detector… (${availabilityStatus}) — waiting for matched RGB inference`;
  } else {
    statusLabel = "Live perception";
    subtitle = `${modelId} · Frame #${result?.frameId ?? visual?.frameId ?? 0} · ${detections.length} det · ${tracks.length} tracks · ${latencyMs.toFixed(1)} ms`;
  }

  return {
    kind: "cv-vision",
    available,
    mode: available ? (isBraking ? "active-brake" : "live-perception") : "standby",
    title: "Pixel Vision Pipeline · YOLOX-Tiny + Ground Kalman",
    subtitle,
    meta: {
      model: modelId,
      enabled,
      availabilityStatus,
      statusLabel,
      starting: isStarting,
      stale: isStale,
      error: isError,
      frameId: result?.frameId ?? visual?.frameId ?? null,
      latencyMs: available ? latencyMs : null,
      detectionCount: detections.length,
      trackCount: tracks.length,
      projectedDetections: projectedCount,
      decisionReason: reason || null,
    },
    layers: [
      { id: "camera-odom", title: "RGB & Odom", nodes: layer0Nodes },
      { id: "yolox-fpn", title: "YOLOX FPN", nodes: layer1Nodes },
      { id: "tracks-risk", title: "Kalman Track", nodes: layer2Nodes },
      { id: "output", title: "Output", nodes: layer3Nodes },
    ],
    edges,
  };
}
