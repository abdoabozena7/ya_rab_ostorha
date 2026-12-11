import { STEP, VEHICLE, clamp } from "../core/config.js";
import { angleDelta } from "../core/geometry.js";
import {
  EmergencyInterventionFsm,
  commandToControl,
  controlToCommand,
  normalizeWorldState,
} from "../core/emergency-intervention-fsm.js";
import {
  degradeEmergencyRangeReading,
  getEmergencyScenarioSensorConditions,
} from "../core/emergency-scenario-library.js";
import { PURSUIT_SCAN_TICKS, PursuitScanner } from "../signal_processing/pursuit-scanner.js";
import {
  ABLATION_CONFIG_IDS,
  BENCHMARK_SYSTEM_IDS,
  DECISION_CANDIDATE_ARCHITECTURES,
  EMERGENCY_INTELLIGENCE_VERSION,
  INTERVENTION_STATES,
  OBSERVATION_PROVENANCE,
  RECOVERY_STRATEGY_CATALOG,
} from "./emergency-contracts.js";
import {
  CandidateA_ExistingBaselineAdapter,
  CandidateB_TemporalRlAdapter,
  CandidateC_ExplicitRiskPlanner,
  CandidateD_HybridRlDecisionModel,
  CandidateE_LearnedWorldModelPlanner,
  NoInterventionBaseline,
  ReactiveAebBaseline,
  ReactiveSteerBrakeBaseline,
  TemporalObservationWindow,
  createEmergencyReplanner,
  decideEmergencyStrategy,
} from "./emergency-decision-candidates.js";
import {
  EmergencyTemporalActorCritic,
  inspectTemporalPolicyActivations,
} from "./emergency-temporal-ppo.js";
import {
  LearnedResidualWorldModel,
  createSensorWorldEstimator,
  predictWorldDeterministicKinematic,
  predictWorldProbabilisticMultiMode,
} from "./emergency-world-state.js";

export {
  ABLATION_CONFIG_IDS,
  BENCHMARK_SYSTEM_IDS,
  DECISION_CANDIDATE_ARCHITECTURES,
  EMERGENCY_INTELLIGENCE_VERSION,
  INTERVENTION_STATES,
};

const MIRROR_NEGATE_OBS_INDICES = Object.freeze([2, 3, 7, 10, 35, 47]);
const MIRROR_SWAP_OBS_PAIRS = Object.freeze([
  [8, 9],
  [14, 20],
  [15, 19],
  [16, 18],
  [21, 23],
  [29, 31],
  [30, 32],
  [36, 37],
]);
const MIRROR_SWAP_STRATEGY_PAIRS = Object.freeze([
  [3, 4],
  [5, 6],
  [7, 8],
  [9, 10],
  [11, 12],
]);

function mirrorStrategyIndex(idx) {
  for (const [a, b] of MIRROR_SWAP_STRATEGY_PAIRS) {
    if (idx === a) return b;
    if (idx === b) return a;
  }
  return idx;
}

function mirrorObsStack(stack) {
  const out = Float32Array.from(stack);
  const frameDim = 48;
  for (let base = 0; base + frameDim <= out.length; base += frameDim) {
    for (const k of MIRROR_NEGATE_OBS_INDICES) out[base + k] = -out[base + k];
    for (const [a, b] of MIRROR_SWAP_OBS_PAIRS) {
      const tmp = out[base + a];
      out[base + a] = out[base + b];
      out[base + b] = tmp;
    }
  }
  return out;
}

/**
 * Z2 reflection-equivariant wrapper over a frozen EmergencyTemporalActorCritic:
 * evaluates [pi(x) + M^-1 pi(M x)] / 2 without mutating any underlying weights.
 */
function wrapMirrorEquivariantPolicy(basePolicy) {
  if (!basePolicy) return null;
  let mirrorHidden = null;
  return {
    weights: basePolicy.weights,
    updates: basePolicy.updates,
    transitions: basePolicy.transitions,
    optimizerSteps: basePolicy.optimizerSteps,
    resetEquivariantState() {
      mirrorHidden = null;
    },
    forward(obsStack, hiddenState = null) {
      const fwd = basePolicy.forward(obsStack, hiddenState);
      const mirStack = mirrorObsStack(obsStack);
      const mir = basePolicy.forward(mirStack, hiddenState === null ? null : mirrorHidden);
      mirrorHidden = mir.hiddenState ?? null;

      const probs = new Float64Array(fwd.strategyProbabilities.length);
      const logits = new Float64Array(fwd.strategyLogits.length);
      for (let i = 0; i < probs.length; i++) {
        const mi = mirrorStrategyIndex(i);
        probs[i] = 0.5 * (fwd.strategyProbabilities[i] + mir.strategyProbabilities[mi]);
        logits[i] = 0.5 * (fwd.strategyLogits[i] + mir.strategyLogits[mi]);
      }
      let bestIdx = 1;
      for (let i = 2; i < probs.length; i++) {
        if (probs[i] > probs[bestIdx]) bestIdx = i;
      }
      const strategyIndex = probs[0] >= 0.5 ? 0 : bestIdx;
      const trim = Float64Array.from([
        0.5 * ((fwd.continuousTrim?.[0] ?? 0) - (mir.continuousTrim?.[0] ?? 0)),
        0.5 * ((fwd.continuousTrim?.[1] ?? 0) + (mir.continuousTrim?.[1] ?? 0)),
        0.5 * ((fwd.continuousTrim?.[2] ?? 0) + (mir.continuousTrim?.[2] ?? 0)),
      ]);
      const predictedRisk = new Float64Array(fwd.predictedRisk.length);
      for (let i = 0; i < predictedRisk.length; i++) {
        predictedRisk[i] = 0.5 * (fwd.predictedRisk[i] + mir.predictedRisk[i]);
      }
      return {
        ...fwd,
        strategyProbabilities: probs,
        strategyLogits: logits,
        strategyIndex,
        continuousTrim: trim,
        action: { strategyIndex, continuousTrim: trim },
        value: 0.5 * ((fwd.value ?? 0) + (mir.value ?? 0)),
        predictedRisk,
      };
    },
  };
}

const MIRROR_NEGATE_RES_INDICES = Object.freeze([1, 3, 5, 7, 14, 19]);

function wrapMirrorEquivariantResidualModel(baseModel) {
  if (!baseModel) return null;
  const mirFeat = new Float32Array(24);
  const fwdOut = new Float32Array(6);
  const mirOut = new Float32Array(6);
  return {
    w1: baseModel.w1,
    b1: baseModel.b1,
    w2: baseModel.w2,
    b2: baseModel.b2,
    trainSteps: baseModel.trainSteps,
    predictResidual(feat, out = new Float32Array(6)) {
      baseModel.predictResidual(feat, fwdOut);
      mirFeat.set(feat);
      for (const idx of MIRROR_NEGATE_RES_INDICES) mirFeat[idx] = -mirFeat[idx];
      baseModel.predictResidual(mirFeat, mirOut);
      out[0] = 0.5 * (fwdOut[0] - mirOut[0]);
      out[1] = 0.5 * (fwdOut[1] + mirOut[1]);
      out[2] = 0.5 * (fwdOut[2] - mirOut[2]);
      out[3] = 0.5 * (fwdOut[3] + mirOut[3]);
      out[4] = 0.5 * (fwdOut[4] + mirOut[4]);
      out[5] = 0.5 * (fwdOut[5] + mirOut[5]);
      return out;
    },
  };
}

let defaultResidualWorldModel = null;

let defaultTemporalPolicy = null;

export function setDefaultEmergencyModels({ temporalPolicy = null, residualWorldModel = null } = {}) {
  if (temporalPolicy instanceof EmergencyTemporalActorCritic) {
    defaultTemporalPolicy = temporalPolicy;
  } else if (temporalPolicy && typeof temporalPolicy === "object" && Array.isArray(temporalPolicy.weights)) {
    defaultTemporalPolicy = EmergencyTemporalActorCritic.fromJSON(temporalPolicy);
  }
  if (residualWorldModel instanceof LearnedResidualWorldModel) {
    defaultResidualWorldModel = residualWorldModel;
  } else if (
    residualWorldModel &&
    typeof residualWorldModel === "object" &&
    residualWorldModel.schema === "learned-residual-world-model-v1"
  ) {
    defaultResidualWorldModel = LearnedResidualWorldModel.fromJSON(residualWorldModel);
  }
}

export function getDefaultEmergencyModels() {
  return {
    temporalPolicy: defaultTemporalPolicy,
    residualWorldModel: defaultResidualWorldModel,
  };
}

/**
 * Reconstructs unmapped on-carriageway static obstacles strictly from legal range-scan returns
 * (`ray.kind === "static"` and 104 m forward corridor `"static"` beams) when `world.statics` is empty
 * or omits temporary roadblock/stalled-hazard obstacles. Off-road curbs/walls outside road bounds are excluded.
 */
function extractScanStaticClusters(scan, ego, roads, existingStatics = []) {
  if (!scan || !ego) return existingStatics;
  const road = Array.isArray(roads) && roads.length ? roads[0] : null;
  const halfRoad = ((road?.width ?? road?.widthM ?? 16) * 0.5) - 0.35;
  const egoH = ego.heading ?? 0;
  const ch = Math.cos(egoH);
  const sh = Math.sin(egoH);
  const hitPoints = [];

  const rays = Array.isArray(scan.rays) ? scan.rays : [];
  const rayStep = (Math.PI * 2) / Math.max(1, rays.length || 72);
  for (let i = 0; i < rays.length; i++) {
    const r = rays[i];
    if (!r || r.kind !== "static" || !Number.isFinite(r.rangeM) || r.rangeM >= 47.8) continue;
    const ang = i * rayStep;
    const er = r.rangeM * Math.sin(ang);
    const ef = r.rangeM * Math.cos(ang);
    const wx = (ego.x ?? 0) + er * ch + ef * sh;
    const wz = (ego.z ?? 0) - er * sh + ef * ch;
    if (road) {
      const lat = road.axis === "x" ? wz - (road.fixed ?? 0) : wx - (road.fixed ?? 0);
      if (Math.abs(lat) > halfRoad) continue;
    }
    hitPoints.push({ x: wx, z: wz, ux: (er * ch + ef * sh) / Math.max(0.5, r.rangeM), uz: (-er * sh + ef * ch) / Math.max(0.5, r.rangeM) });
  }

  const beams = scan.longRangeForward?.beams;
  if (Array.isArray(beams)) {
    for (let i = 0; i < beams.length; i++) {
      const b = beams[i];
      if (!b || b.kind !== "static" || !Number.isFinite(b.forwardM) || b.forwardM >= 103.5) continue;
      const er = b.offsetRightM ?? 0;
      const ef = b.forwardM;
      const wx = (ego.x ?? 0) + er * ch + ef * sh;
      const wz = (ego.z ?? 0) - er * sh + ef * ch;
      if (road) {
        const lat = road.axis === "x" ? wz - (road.fixed ?? 0) : wx - (road.fixed ?? 0);
        if (Math.abs(lat) > halfRoad) continue;
      }
      hitPoints.push({ x: wx, z: wz, ux: sh, uz: ch });
    }
  }

  if (!hitPoints.length) return existingStatics;

  // Cluster nearby static surface hits within 2.4 m and place conservative 2.0 x 3.6 m bounding boxes
  const clusters = [];
  for (const pt of hitPoints) {
    // Push center 1.4m behind hit surface along ray direction
    const cx = pt.x + pt.ux * 1.4;
    const cz = pt.z + pt.uz * 1.4;
    const dupInExisting = existingStatics.some((s) => Math.hypot((s.x ?? 0) - cx, (s.z ?? 0) - cz) < 2.8);
    if (dupInExisting) continue;
    const match = clusters.find((c) => Math.hypot(c.x - cx, c.z - cz) < 2.6);
    if (match) {
      match.n += 1;
      match.x += (cx - match.x) / match.n;
      match.z += (cz - match.z) / match.n;
      match.minX = Math.min(match.minX, pt.x);
      match.maxX = Math.max(match.maxX, pt.x);
      match.minZ = Math.min(match.minZ, pt.z);
      match.maxZ = Math.max(match.maxZ, pt.z);
    } else {
      clusters.push({ x: cx, z: cz, n: 1, minX: pt.x, maxX: pt.x, minZ: pt.z, maxZ: pt.z });
    }
  }

  if (!clusters.length) return existingStatics;
  const derived = clusters.map((c, idx) => ({
    id: `scan-static-${idx}`,
    type: "static",
    x: c.x,
    z: c.z,
    heading: road?.axis === "x" ? Math.PI * 0.5 : 0,
    width: Math.max(2.0, Math.min(5.5, (road?.axis === "x" ? c.maxZ - c.minZ : c.maxX - c.minX) + 1.2)),
    length: Math.max(3.6, Math.min(6.5, (road?.axis === "x" ? c.maxX - c.minX : c.maxZ - c.minZ) + 2.4)),
  }));
  return existingStatics.length ? [...existingStatics, ...derived] : derived;
}

/**
 * Converts T02's legal sensor/camera EstimatedWorldState into T04's normalized SafetyWorldState
 * without accessing any privileged world.actors or scenario labels.
 */
export function adaptEstimatedToSafetyWorldState(estimated, evalTruth = null) {
  const egoSrc = estimated.ego ?? {};
  const spec = egoSrc.spec ?? {};
  const refH = estimated.road?.referenceHeading ?? egoSrc.heading ?? 0;
  const egoH = egoSrc.heading ?? 0;
  const egoSin = Math.sin(egoH);
  const egoCos = Math.cos(egoH);
  const egoVx = egoSin * (egoSrc.speed ?? 0);
  const egoVz = egoCos * (egoSrc.speed ?? 0);

  // Convert lateral convention:
  // In codebase & EstimatedWorldState: positive lateralOffsetM / relRightM corresponds to positive steer (left on chase cam).
  // Let's double check: in integrateVehicle, positive steer turns toward +rightUx = (cos H, -sin H).
  // In T04 normalizeWorldState: +latM is positive steer side as well! Let's verify exact sign consistency:
  // relRightM in EstimatedWorldState = dx * cos(egoH) - dz * sin(egoH) -> positive when on +steer side!
  const participants = (estimated.participants ?? []).map((p, idx) => {
    const vru = p.kind === "pedestrian";
    const dvx = (p.vx ?? 0) - egoVx;
    const dvz = (p.vz ?? 0) - egoVz;
    const relVf = dvx * egoSin + dvz * egoCos;
    const relVl = dvx * egoCos - dvz * egoSin;
    const isTanker = p.kind === "heavy-tanker" || ((p.heavyScore ?? 0) >= 0.72 && (p.length ?? 4.5) >= 8.0 && (p.speed ?? 0) >= 3.5);
    const isHeavy = Boolean(p.isHeavyVehicle) || isTanker || (p.length ?? 4.5) >= 7.0;
    const isMovingHeavy = isHeavy && (p.speed ?? 0) >= 3.5;
    return {
      id: String(p.trackId ?? `trk-${idx}`),
      kind: vru ? "pedestrian" : isTanker ? "tanker" : isMovingHeavy ? "heavy" : "vehicle",
      vru,
      heavy: isHeavy,
      tanker: isTanker,
      fwdM: Number.isFinite(p.relForwardM) ? p.relForwardM : 0,
      latM: Number.isFinite(p.relRightM) ? p.relRightM : 0,
      relVf: Number.isFinite(relVf) ? relVf : 0,
      relVl: Number.isFinite(relVl) ? relVl : 0,
      lengthM: p.length ?? (vru ? 0.7 : isTanker ? 10.5 : isHeavy ? 8.2 : 4.4),
      widthM: p.width ?? (vru ? 0.7 : isHeavy ? 2.5 : 1.9),
      headingRelRad: Number.isFinite(p.heading) ? angleDelta(p.heading, refH) : 0,
      sigmaM: Number.isFinite(p.positionStdM) ? p.positionStdM : 0.25,
      aLongMps2: Number.isFinite(p.ax) || Number.isFinite(p.az)
        ? (p.ax ?? 0) * egoSin + (p.az ?? 0) * egoCos
        : 0,
      occluded: (p.ageS ?? 0) > 0.12,
      stale: (p.ageS ?? 0) > 0.25,
      massKg: vru ? 75 : isTanker ? 24000 : isHeavy ? 14500 : 1550,
    };
  });

  // Also project on-carriageway static obstacles into SafetyWorldState participants so the FSM triggers on roadblocks/stalled hazards
  const mapStatics = estimated.map?.statics ?? [];
  const halfRoadBound = ((estimated.road?.roadWidthM ?? 14.0) * 0.5) - 0.25;
  const refSin = Math.sin(refH);
  const refCos = Math.cos(refH);
  for (let sIdx = 0; sIdx < mapStatics.length; sIdx++) {
    const st = mapStatics[sIdx];
    if (!st || !Number.isFinite(st.x) || !Number.isFinite(st.z)) continue;
    const dx = st.x - (egoSrc.x ?? 0);
    const dz = st.z - (egoSrc.z ?? 0);
    if (Math.abs(dx) > 68 || Math.abs(dz) > 68) continue;
    const relFwd = dx * egoSin + dz * egoCos;
    const relLat = dx * egoCos - dz * egoSin;
    if (relFwd < -8 || relFwd > 65) continue;
    const roadLat = (estimated.road?.lateralOffsetM ?? 0) + (dx * refCos - dz * refSin);
    if (Math.abs(roadLat) > halfRoadBound) continue;
    participants.push({
      id: String(st.id ?? `st-${sIdx}`),
      kind: "static",
      vru: false,
      heavy: false,
      tanker: false,
      fwdM: relFwd,
      latM: relLat,
      relVf: -(egoVx * egoSin + egoVz * egoCos),
      relVl: -(egoVx * egoCos - egoVz * egoSin),
      lengthM: st.length ?? 4.0,
      widthM: st.width ?? 2.0,
      headingRelRad: 0,
      sigmaM: 0.2,
      aLongMps2: 0,
      occluded: false,
      stale: false,
      massKg: 25000,
    });
  }

  // Add conservative occlusion shadow proxies only into occlusion channel (not fake solid actors)
  let occLeft = 0;
  let occRight = 0;
  let occFront = 0;
  for (const oz of estimated.occlusionZones ?? []) {
    const prob = clamp(oz.phantomEntryProb ?? 0, 0, 1);
    if (Math.abs(oz.lateralOffsetM ?? 0) < 1.8) occFront = Math.max(occFront, prob);
    else if ((oz.lateralOffsetM ?? 0) > 0) occLeft = Math.max(occLeft, prob);
    else occRight = Math.max(occRight, prob);
  }

  const roadWidthM = estimated.road?.roadWidthM ?? 14.0;
  const halfWidthM = roadWidthM * 0.5;
  const latOffM = estimated.road?.lateralOffsetM ?? 0;
  const leftMarginM = Number.isFinite(estimated.road?.leftMarginM)
    ? estimated.road.leftMarginM
    : Math.max(0.2, halfWidthM - latOffM);
  const rightMarginM = Number.isFinite(estimated.road?.rightMarginM)
    ? estimated.road.rightMarginM
    : Math.max(0.2, halfWidthM + latOffM);

  return normalizeWorldState({
    provenance: estimated.provenance ?? OBSERVATION_PROVENANCE.ESTIMATED_WORLD_STATE,
    tS: estimated.tS ?? (estimated.tick ?? 0) * STEP,
    ego: {
      speedMps: egoSrc.speed ?? 0,
      steerRad: egoSrc.steerRad ?? (egoSrc.steer ?? 0) * (egoSrc.maxSteerRad ?? 0.56),
      yawRateRadS: egoSrc.yawRateRadS ?? 0,
      accelMps2: egoSrc.accelMps2 ?? 0,
      headingErrorRad: estimated.road?.headingErrorRad ?? 0,
      roadLatM: latOffM,
      lateralOffsetM: latOffM,
      widthM: egoSrc.width ?? 1.85,
      lengthM: egoSrc.length ?? 4.2,
      wheelbaseM: spec.wheelbase ?? VEHICLE.wheelbase ?? 2.75,
      maxSteerRad: egoSrc.maxSteerRad ?? spec.maxSteer ?? 0.56,
      steerRateRadS: spec.steerRate ?? 2.65,
      brakingMps2: spec.braking ?? VEHICLE.braking ?? 8.8,
      accelerationMps2: spec.acceleration ?? VEHICLE.acceleration ?? 5.2,
      tireGripMps2: spec.tireGripMps2 ?? VEHICLE.tireGripMps2 ?? 8.4,
      massKg: egoSrc.massKg ?? spec.massKg ?? 1950,
      gripFactor: egoSrc.gripFactor ?? 1.0,
    },
    road: {
      halfWidthM,
      leftEdgeM: leftMarginM + (egoSrc.width ?? 1.85) * 0.5,
      rightEdgeM: rightMarginM + (egoSrc.width ?? 1.85) * 0.5,
      laneWidthM: 3.6,
    },
    participants,
    occlusion: {
      left: occLeft,
      right: occRight,
      front: occFront,
    },
    uncertainty: estimated.sensorHealth?.overallUncertainty ?? 0.12,
    visibilityRangeM: estimated.sensorHealth?.visibilityRangeM ?? 96,
    sensorDropout: Boolean(estimated.sensorHealth?.dropoutActive),
    evalTruth,
  });
}

/**
 * Rolling ring-buffer recorder for genuine runtime Decision Traces (Section 18).
 * Never fabricates post-hoc rationales; stores exact runtime calculations frame by frame.
 */
export class EmergencyDecisionTraceRecorder {
  constructor(capacity = 720) {
    this.capacity = Math.max(32, capacity);
    this.frames = [];
    this.actualPath = [];
    this.maxActualPath = 240;
  }

  reset() {
    this.frames.length = 0;
    this.actualPath.length = 0;
  }

  recordActualPose(ego, tick) {
    if (!ego || !Number.isFinite(ego.x) || !Number.isFinite(ego.z)) return;
    const last = this.actualPath[this.actualPath.length - 1];
    if (!last || Math.hypot(ego.x - last.x, ego.z - last.z) >= 0.45 || Math.abs(tick - last.tick) >= 6) {
      this.actualPath.push({
        tick,
        x: Number(ego.x.toFixed(2)),
        z: Number(ego.z.toFixed(2)),
        heading: Number((ego.heading ?? 0).toFixed(3)),
        speed: Number((ego.speed ?? 0).toFixed(2)),
      });
      if (this.actualPath.length > this.maxActualPath) {
        this.actualPath.shift();
      }
    }
  }

  push(entry) {
    if (this.frames.length >= this.capacity) {
      this.frames.shift();
    }
    this.frames.push(entry);
    return entry;
  }

  getFrame(index = -1) {
    if (!this.frames.length) return null;
    if (index < 0) return this.frames[this.frames.length - 1];
    return this.frames[clamp(Math.floor(index), 0, this.frames.length - 1)];
  }

  summary() {
    const last = this.getFrame(-1);
    return {
      frameCount: this.frames.length,
      latestTick: last?.tick ?? null,
      latestState: last?.fsmState ?? "MANUAL_DRIVING",
      latestStrategyId: last?.selectedStrategyId ?? null,
      replanEvents: this.frames.filter((f) => f.replanned).length,
      safetyOverrides: this.frames.filter((f) => f.safetyOverrode).length,
    };
  }
}

function buildParticipantForecastOverlay(estimated, residualWorldModel = null) {
  if (!estimated?.participants?.length) return [];
  const horizonSteps = 12;
  const stepDt = 0.18;
  const pred = residualWorldModel
    ? predictWorldProbabilisticMultiMode(estimated, null, horizonSteps, stepDt, {
        residualModel: residualWorldModel,
      })
    : predictWorldDeterministicKinematic(estimated, null, horizonSteps, stepDt);

  const tracks = pred?.nominal ?? pred?.tracks ?? [];
  const out = [];
  for (let i = 0; i < Math.min(tracks.length, 8); i++) {
    const tr = tracks[i];
    if (!tr?.x || !tr?.z) continue;
    const pts = [];
    for (let k = 0; k < tr.x.length; k += 2) {
      if (Number.isFinite(tr.x[k]) && Number.isFinite(tr.z[k])) {
        pts.push({ x: Number(tr.x[k].toFixed(2)), z: Number(tr.z[k].toFixed(2)) });
      }
    }
    const lastIdx = tr.sigma ? tr.sigma.length - 1 : -1;
    out.push({
      trackId: tr.id ?? estimated.participants[i]?.trackId ?? `p-${i}`,
      kind: estimated.participants[i]?.kind ?? "vehicle",
      points: pts,
      endStdM: lastIdx >= 0 && Number.isFinite(tr.sigma[lastIdx]) ? Number(tr.sigma[lastIdx].toFixed(2)) : 0.9,
    });
  }
  return out;
}

function mapSystemToModeConfig(systemId, options = {}) {
  switch (systemId) {
    case "no-intervention":
      return { kind: "no-intervention", useFsm: false, useSafetyLayer: false };
    case "reactive-aeb":
      return { kind: "baseline", candidate: ReactiveAebBaseline, useFsm: false, useSafetyLayer: false };
    case "reactive-steer-brake":
      return { kind: "baseline", candidate: ReactiveSteerBrakeBaseline, useFsm: false, useSafetyLayer: false };
    case "existing-yarab-baseline":
    case DECISION_CANDIDATE_ARCHITECTURES.CANDIDATE_A_EXISTING_BASELINE:
      return { kind: "candidate", candidate: CandidateA_ExistingBaselineAdapter, useFsm: false, useSafetyLayer: false };
    case "temporal-model-free-rl":
    case DECISION_CANDIDATE_ARCHITECTURES.CANDIDATE_B_TEMPORAL_RL:
      return {
        kind: "candidate",
        candidate: CandidateB_TemporalRlAdapter,
        useFsm: options.useFsm ?? false,
        useSafetyLayer: false,
        worldModelMode: "none",
      };
    case "rl-only":
      return {
        kind: "candidate",
        candidate: CandidateB_TemporalRlAdapter,
        useFsm: true,
        useSafetyLayer: false,
        useRlGuidance: true,
        rawBeamObservationOnly: true,
        predictor: "none",
        refineTopK: 0,
        worldModelMode: "none",
      };
    case "rl-plus-perception":
      return {
        kind: "candidate",
        candidate: CandidateB_TemporalRlAdapter,
        useFsm: true,
        useSafetyLayer: false,
        useRlGuidance: true,
        rawBeamObservationOnly: false,
        predictor: "none",
        refineTopK: 0,
        worldModelMode: "none",
      };
    case "rl-plus-prediction":
      return {
        kind: "candidate",
        candidate: CandidateD_HybridRlDecisionModel,
        useFsm: true,
        useSafetyLayer: false,
        useRlGuidance: true,
        rawBeamObservationOnly: false,
        predictor: "deterministic",
        refineTopK: 0,
        worldModelMode: "kinematic",
      };
    case DECISION_CANDIDATE_ARCHITECTURES.CANDIDATE_C_EXPLICIT_RISK_PLANNER:
      return {
        kind: "candidate",
        candidate: CandidateC_ExplicitRiskPlanner,
        useFsm: true,
        useSafetyLayer: options.useSafetyLayer ?? false,
        useRlGuidance: false,
        rawBeamObservationOnly: false,
        predictor: "probabilistic",
        refineTopK: 2,
        worldModelMode: "probabilistic",
      };
    case "explicit-planning-no-rl":
      return {
        kind: "candidate",
        candidate:
          (options.residualWorldModel ?? defaultResidualWorldModel)
            ? CandidateE_LearnedWorldModelPlanner
            : CandidateC_ExplicitRiskPlanner,
        useFsm: true,
        useSafetyLayer: false,
        useRlGuidance: false,
        rawBeamObservationOnly: false,
        predictor: (options.residualWorldModel ?? defaultResidualWorldModel) ? "learned" : "probabilistic",
        refineTopK: 2,
        worldModelMode: (options.residualWorldModel ?? defaultResidualWorldModel) ? "learned-residual" : "probabilistic",
      };
    case "rl-plus-decision-model":
      return {
        kind: "candidate",
        candidate:
          (options.residualWorldModel ?? defaultResidualWorldModel)
            ? CandidateE_LearnedWorldModelPlanner
            : CandidateD_HybridRlDecisionModel,
        useFsm: true,
        useSafetyLayer: false,
        useRlGuidance: true,
        rawBeamObservationOnly: false,
        predictor: (options.residualWorldModel ?? defaultResidualWorldModel) ? "learned" : "probabilistic",
        refineTopK: 2,
        worldModelMode: (options.residualWorldModel ?? defaultResidualWorldModel) ? "learned-residual" : "probabilistic",
      };
    case DECISION_CANDIDATE_ARCHITECTURES.CANDIDATE_D_HYBRID_RL_DECISION_MODEL:
      return {
        kind: "candidate",
        candidate: CandidateD_HybridRlDecisionModel,
        useFsm: true,
        useSafetyLayer: false,
        useRlGuidance: true,
        rawBeamObservationOnly: false,
        predictor: "probabilistic",
        refineTopK: 2,
        worldModelMode: "probabilistic",
      };
    case DECISION_CANDIDATE_ARCHITECTURES.CANDIDATE_E_LEARNED_WORLD_MODEL_PLANNER:
    case "selected-multistep-decision-model":
    case "full-architecture-with-safety":
    default:
      return {
        kind: "candidate",
        candidate:
          (options.residualWorldModel ?? defaultResidualWorldModel)
            ? CandidateE_LearnedWorldModelPlanner
            : CandidateD_HybridRlDecisionModel,
        useFsm: true,
        useSafetyLayer: true,
        useRlGuidance: true,
        rawBeamObservationOnly: false,
        predictor: (options.residualWorldModel ?? defaultResidualWorldModel) ? "learned" : "probabilistic",
        refineTopK: 2,
        worldModelMode: (options.residualWorldModel ?? defaultResidualWorldModel) ? "learned-residual" : "probabilistic",
      };
  }
}

/**
 * Creates a complete, stateful, closed-loop Emergency Decision Intelligence controller.
 * Works identically in:
 * - Live Metro City manual driving & AI Survive (World.step)
 * - 6-System Comparative Benchmark & 6-Config Ablation Study
 * - Isolated Held-Out Evaluation Suite (tools/run-heldout-evaluation.mjs)
 */
export function createIntegratedEmergencyController(options = {}) {
  const systemId = options.systemId ?? options.mode ?? "selected-multistep-decision-model";
  const modeCfg = mapSystemToModeConfig(systemId, options);
  const rawTemporalPolicy =
    modeCfg.useRlGuidance === false
      ? null
      : (options.temporalPolicy ?? defaultTemporalPolicy ?? null);
  const rawResidualWorldModel =
    modeCfg.worldModelMode === "learned-residual"
      ? (options.residualWorldModel ?? defaultResidualWorldModel ?? null)
      : null;
  const temporalPolicy = wrapMirrorEquivariantPolicy(rawTemporalPolicy);
  const residualWorldModel = wrapMirrorEquivariantResidualModel(rawResidualWorldModel);

  const estimator = createSensorWorldEstimator({
    oracleMode: options.oracleMode === true,
    allowGroundTruthOracle: options.allowGroundTruthOracle === true,
  });
  const dedicatedScanner = new PursuitScanner({ flexibleCadence: true, egoCompensated: true });
  let lastScannerSampleTick = -999;
  let lastSampledScan = null;
  let lastForwardedScanTick = -999;
  let lastForwardedScan = null;
  const stableWorldProxy = {
    tick: 0,
    mode: "manual",
    player: null,
    drivingRoads: [],
    district: { drivingRoads: [] },
    statics: [],
    staticObstacles: [],
    terrain: null,
    visualState: null,
    visualDecision: null,
    sensorConditions: null,
    input: { steer: 0, targetSpeed: 0, brake: 0, throttle: 0 },
  };
  const obsWindow = new TemporalObservationWindow();
  const replanner = createEmergencyReplanner({
    candidate: modeCfg.candidate ?? CandidateD_HybridRlDecisionModel,
    riskPredictor: modeCfg.predictor === "deterministic" ? "deterministic" : "probabilistic",
  });
  const traceRecorder = new EmergencyDecisionTraceRecorder(options.traceCapacity ?? 600);

  let latestDecisionRecord = null;
  let latestEstimatedState = null;
  let lastNonFsmEvalTick = -999;

  // Custom proposer bridging T02+T03 multi-step replanner into T04's 8-state FSM + safety layer
  const hybridProposer = {
    kind: modeCfg.candidate?.id ?? systemId,
    reset() {
      replanner.reset();
    },
    propose(ctx) {
      if (!latestEstimatedState) {
        return {
          control: { steer: 0, aDem: 0 },
          strategyId: "MAINTAIN_STABLE_TRAJECTORY",
          replanned: false,
          predictedRisk: 0,
        };
      }
      const decision = replanner.step(latestEstimatedState, {
        candidate: modeCfg.candidate,
        temporalPolicy,
        observationWindow: obsWindow,
        residualModel: residualWorldModel,
        predictor: modeCfg.predictor && modeCfg.predictor !== "none" ? modeCfg.predictor : "probabilistic",
        refineTopK: modeCfg.refineTopK ?? 2,
        allowGroundTruthOracle: options.allowGroundTruthOracle === true,
      });
      latestDecisionRecord = decision;

      const ego = ctx.ws.ego;
      const cmd = decision.command ?? { steer: 0, targetSpeed: ego.speedMps };
      const ctrl = commandToControl(cmd, ego, ctx.dt ?? STEP);

      let policyControl = null;
      if (decision.rl?.strategyIndex !== undefined && decision.rl.strategyIndex > 0) {
        const strat = RECOVERY_STRATEGY_CATALOG[decision.rl.strategyIndex];
        if (strat) {
          policyControl = {
            steer: clamp((strat.phase1.steerBias ?? 0) * ego.maxSteerRad, -ego.maxSteerRad, ego.maxSteerRad),
            aDem: (strat.phase1.brake ?? 0) > 0
              ? -(strat.phase1.brake ?? 0) * ego.brakingMps2
              : (strat.phase1.throttle ?? 0) * ego.accelerationMps2 * 0.5,
          };
        }
      }

      const activePlan = decision.activePlan ?? replanner.activePlan ?? null;
      const tailLat = decision.rollout?.tail?.roadLatM;
      const targetLat = Number.isFinite(tailLat)
        ? tailLat
        : ego.roadLatM + (RECOVERY_STRATEGY_CATALOG[decision.strategyIndex ?? 0]?.lateralOffsetM ?? 0);

      return {
        control: ctrl,
        policyControl,
        strategyId: decision.strategyId ?? "MAINTAIN_STABLE_TRAJECTORY",
        strategyIndex: decision.strategyIndex ?? 0,
        source: modeCfg.candidate?.id ?? "hybrid-multistep",
        replanned: Boolean(activePlan?.justReplanned || decision.replanned),
        replanReason: activePlan?.lastReplanReason ?? decision.replanReason ?? "periodic-reobserve",
        predictedRisk: decision.rollout?.cumulativeRisk ?? 0.2,
        minimumRisk: Boolean(decision.minimumRiskMitigation || decision.unavoidableEmergency),
        finalLatM: targetLat,
      };
    },
  };

  const fsm = new EmergencyInterventionFsm({
    proposer: hybridProposer,
    enableSafetyLayer: modeCfg.useSafetyLayer !== false,
    maxAuthorityRatePerS: 8.5,
    criticalTtcS: 2.05,
    emergingTtcS: 3.1,
    monitoringTtcS: 4.2,
    heavyCriticalTtcS: 2.75,
    criticalRisk: 0.52,
    emergingRisk: 0.30,
    monitoringRisk: 0.16,
    ...(options.fsmOptions ?? {}),
  });

  let stepCounter = 0;

  function normalizeInputPacket(rawInput, explicitHumanCmd = null) {
    // Supports both World instance (`step(world, humanCommand)`) and Held-Out packet (`step(inputPacket)`)
    const isPacket = Boolean(
      rawInput &&
      typeof rawInput === "object" &&
      rawInput.world &&
      rawInput.ego &&
      (rawInput.scan || rawInput.sensorFrame),
    );
    const worldObj = isPacket ? rawInput.world : rawInput;
    const scanObj = isPacket ? (rawInput.scan ?? rawInput.sensorFrame ?? null) : (rawInput?.pursuit?.scan ?? null);
    const dt = Number.isFinite(rawInput?.dt) ? rawInput.dt : STEP;
    const tick = Number.isFinite(worldObj?.tick) ? worldObj.tick : stepCounter;
    const gripFactor = Number.isFinite(rawInput?.grip)
      ? rawInput.grip
      : Number.isFinite(rawInput?.surface?.gripMultiplier)
        ? rawInput.surface.gripMultiplier
        : Number.isFinite(rawInput?.surface?.gripFactor)
          ? rawInput.surface.gripFactor
          : Number.isFinite(rawInput?.surface?.grip)
            ? rawInput.surface.grip
            : undefined;

    const isExplicitHumanCommand =
      explicitHumanCmd &&
      typeof explicitHumanCmd === "object" &&
      (explicitHumanCmd.steer !== undefined ||
        explicitHumanCmd.steerRad !== undefined ||
        explicitHumanCmd.targetSpeed !== undefined ||
        explicitHumanCmd.throttle !== undefined ||
        explicitHumanCmd.brake !== undefined ||
        explicitHumanCmd.decelerationMps2 !== undefined);

    const rawHuman =
      (isExplicitHumanCommand ? explicitHumanCmd : null) ??
      rawInput?.humanCommand ??
      rawInput?.humanInput ??
      rawInput?.manualInput ??
      worldObj?.input ??
      { steer: 0, targetSpeed: worldObj?.player?.speed ?? 0, throttle: 0.5, brake: 0, gear: 1 };

    const ego = worldObj?.player ?? rawInput?.ego ?? {};
    const maxSteer = ego.spec?.maxSteer ?? 0.56;
    // Normalize human command so World-style { steer (rad or norm), targetSpeed } works seamlessly
    const steerVal = rawHuman.steerRad !== undefined
      ? rawHuman.steerRad
      : Math.abs(rawHuman.steer ?? 0) > maxSteer + 0.05
        ? clamp(rawHuman.steer, -1, 1) * maxSteer
        : (rawHuman.targetSpeed !== undefined ? (rawHuman.steer ?? 0) : (rawHuman.steer ?? 0) * maxSteer);

    const humanCmd = {
      steer: steerVal,
      targetSpeed:
        rawHuman.targetSpeed ??
        ((rawHuman.brake ?? 0) > 0.05
          ? 0
          : (rawHuman.gear ?? 1) < 0
            ? -(ego.spec?.reverseSpeed ?? 5.0) * (rawHuman.throttle ?? 0.5)
            : Math.max(ego.speed ?? 0, (ego.maxSpeed ?? 20) * clamp(rawHuman.throttle ?? 0.6, 0, 1))),
      throttle: rawHuman.throttle ?? ((rawHuman.targetSpeed ?? 1) > 0 ? 0.6 : 0),
      brake: rawHuman.brake ?? (rawHuman.decelerationMps2 ? clamp(rawHuman.decelerationMps2 / 9.0, 0, 1) : 0),
      gear: rawHuman.gear ?? ((rawHuman.targetSpeed ?? 0) < -0.1 ? -1 : 1),
      ...(rawHuman.decelerationMps2 !== undefined ? { decelerationMps2: rawHuman.decelerationMps2 } : {}),
    };

    return { worldObj, scanObj, dt, tick, gripFactor, humanCmd, ego };
  }

  function step(rawInput, explicitHumanCmd = null) {
    const t0 = performance.now();
    const { worldObj, scanObj, dt, tick, gripFactor, humanCmd, ego } = normalizeInputPacket(
      rawInput,
      explicitHumanCmd,
    );
    stepCounter += 1;

    traceRecorder.recordActualPose(ego, tick);

    // 1. Pure No-Intervention baseline
    if (modeCfg.kind === "no-intervention") {
      const latencyMs = Number((performance.now() - t0).toFixed(3));
      return {
        systemId,
        fsmState: "MANUAL_DRIVING",
        state: "MANUAL_DRIVING",
        authority: 0,
        takeover: false,
        interventionActive: false,
        strategyId: "NO_INTERVENTION",
        decisionId: null,
        appliedCommand: { ...humanCmd },
        command: { ...humanCmd },
        decisionLatencyMs: latencyMs,
      };
    }

    // 2. Estimate legal surrounding world state (zero access to world.actors unless oracleMode===true)
    let activeScan = scanObj;
    if (activeScan) {
      // Gate externally-supplied 60 Hz scans to the 10 Hz scan cadence expected by Kalman surface tracking
      if (tick < lastForwardedScanTick || !lastForwardedScan || tick - lastForwardedScanTick >= PURSUIT_SCAN_TICKS) {
        lastForwardedScan = activeScan;
        lastForwardedScanTick = tick;
      } else {
        activeScan = lastForwardedScan;
      }
    } else if (worldObj && Array.isArray(worldObj.actors)) {
      if (tick < lastScannerSampleTick) {
        dedicatedScanner.reset?.();
        lastScannerSampleTick = -999;
        lastSampledScan = null;
      }
      if (!lastSampledScan || tick - lastScannerSampleTick >= PURSUIT_SCAN_TICKS) {
        const rawScan = dedicatedScanner.sample(worldObj);
        const conds = getEmergencyScenarioSensorConditions(worldObj) ?? worldObj.sensorConditions ?? null;
        if (
          conds &&
          ((conds.dropoutProbability ?? 0) > 0 ||
            (conds.rangeNoiseSigmaM ?? 0) > 0 ||
            (conds.maxSensorRangeM ?? 999) < 95)
        ) {
          const degradedRays = rawScan.rays.map((r, rIdx) => {
            const deg = degradeEmergencyRangeReading(r.rangeM, rIdx, tick, conds, dt);
            if (deg.dropped) {
              return { ...r, rangeM: NaN, hit: false, kind: "none" };
            }
            if (deg.clipped) {
              return { ...r, rangeM: Math.min(48, conds.maxSensorRangeM ?? 48), hit: false, kind: "none" };
            }
            return { ...r, rangeM: Math.max(0.2, deg.rangeM) };
          });
          lastSampledScan = { ...rawScan, rays: degradedRays };
        } else {
          lastSampledScan = rawScan;
        }
        lastScannerSampleTick = tick;
      }
      activeScan = lastSampledScan;
    }

    const roads = worldObj?.district?.drivingRoads ?? worldObj?.drivingRoads ?? worldObj?.roads ?? [];
    // Only expose static map obstacles when no external scan probe isolation is active
    const statics = scanObj ? [] : (worldObj?.statics ?? worldObj?.staticObstacles ?? []);
    stableWorldProxy.tick = tick;
    stableWorldProxy.mode = "manual";
    stableWorldProxy.player = ego;
    stableWorldProxy.drivingRoads = roads;
    stableWorldProxy.district = { drivingRoads: roads };
    stableWorldProxy.statics = statics;
    stableWorldProxy.staticObstacles = statics;
    stableWorldProxy.terrain = worldObj?.terrain ?? null;
    stableWorldProxy.visualState = worldObj?.visualState ?? null;
    stableWorldProxy.visualDecision = worldObj?.visualDecision ?? null;
    stableWorldProxy.sensorConditions = worldObj?.sensorConditions ?? null;
    stableWorldProxy.input = {
      steer: humanCmd.steer,
      targetSpeed: humanCmd.targetSpeed,
      brake: humanCmd.brake,
      throttle: humanCmd.throttle,
    };

    const estimatorTargetWorld =
      options.oracleMode === true || options.allowGroundTruthOracle === true
        ? worldObj
        : stableWorldProxy;

    const estimated = estimator.estimate(estimatorTargetWorld, {
      ...(activeScan ? { scan: activeScan } : {}),
      ...(gripFactor !== undefined ? { gripFactor } : {}),
    });
    latestEstimatedState = estimated;
    if (obsWindow.lastTick === null || tick < obsWindow.lastTick || tick - obsWindow.lastTick >= PURSUIT_SCAN_TICKS) {
      if (tick < (obsWindow.lastTick ?? 0)) obsWindow.reset();
      let obsVec = estimated.observationVector;
      if (modeCfg.rawBeamObservationOnly) {
        // Ablation `rl-only`: strip Kalman-fused relative velocity/acceleration, track entry risk, and occlusion shadows
        // while keeping ego kinematics, road margins, and raw corridor range returns (indices 0..23).
        obsVec = Float32Array.from(obsVec);
        for (let idx = 24; idx <= 40; idx++) obsVec[idx] = 0;
      }
      obsWindow.push(obsVec, tick);
    }

    // 3. Direct non-FSM baselines & ablations (10 Hz decision cadence + 60 Hz execution servo)
    if (!modeCfg.useFsm) {
      if (
        modeCfg.candidate === CandidateC_ExplicitRiskPlanner ||
        modeCfg.candidate === CandidateD_HybridRlDecisionModel ||
        modeCfg.candidate === CandidateE_LearnedWorldModelPlanner
      ) {
        latestDecisionRecord = replanner.step(estimated, {
          candidate: modeCfg.candidate,
          temporalPolicy,
          observationWindow: obsWindow,
          residualModel: residualWorldModel,
          predictor: modeCfg.predictor && modeCfg.predictor !== "none" ? modeCfg.predictor : "probabilistic",
          refineTopK: modeCfg.refineTopK ?? 2,
          allowGroundTruthOracle: options.allowGroundTruthOracle === true,
        });
      } else if (!latestDecisionRecord || tick < lastNonFsmEvalTick || tick - lastNonFsmEvalTick >= PURSUIT_SCAN_TICKS) {
        latestDecisionRecord = decideEmergencyStrategy(estimated, {
          candidate: modeCfg.candidate,
          temporalPolicy,
          observationWindow: obsWindow,
          residualModel: residualWorldModel,
          allowGroundTruthOracle: options.allowGroundTruthOracle === true,
        });
        lastNonFsmEvalTick = tick;
      }
      const dec = latestDecisionRecord;
      latestDecisionRecord = dec;
      const intervene = Boolean(dec.intervene);
      const outCmd = intervene && dec.command ? dec.command : { ...humanCmd };
      const latencyMs = Number((performance.now() - t0).toFixed(3));
      const stName = intervene ? "AUTONOMOUS_INTERVENTION" : "MANUAL_DRIVING";
      if (options.recordTrace !== false && tick % 3 === 0) {
        traceRecorder.push({
          tick,
          tS: Number((tick * STEP).toFixed(2)),
          systemId,
          provenance: estimated.provenance,
          legalSensorOnly: estimated.legalSensorOnly,
          fsmState: stName,
          authority: intervene ? 1 : 0,
          takeover: intervene,
          selectedStrategyId: dec.strategyId,
          selectedCandidate: dec.rollout
            ? {
                strategyId: dec.strategyId,
                cumulativeRisk: dec.rollout.cumulativeRisk,
                predictedTrajectory: dec.rollout.predictedTrajectory,
                risks: dec.rollout,
              }
            : null,
          candidates: (dec.evaluations ?? []).map((ev) => ({
            strategyId: ev.strategyId ?? RECOVERY_STRATEGY_CATALOG[ev.strategyIndex ?? 0]?.id,
            accepted: ev.accepted,
            rejectionReason: ev.rejectionReason,
            cumulativeRisk: ev.cumulativeRisk,
            frontalRisk: ev.frontalRisk,
            rearRisk: ev.rearRisk,
            lateralRisk: ev.lateralRisk,
            vruRisk: ev.vruRisk,
            secondaryCollisionRisk: ev.secondaryCollisionRisk,
            uncertaintyPenalty: ev.uncertaintyPenalty,
            recoveryQuality: ev.recoveryQuality,
            predictedTrajectory: ev.predictedTrajectory,
          })),
          detectedHazards: estimated.hazards,
          participants: estimated.participants,
          participantForecasts: buildParticipantForecastOverlay(estimated, residualWorldModel),
          occlusionZones: estimated.occlusionZones,
          actualHistory: [...traceRecorder.actualPath],
          humanCommand: humanCmd,
          appliedCommand: outCmd,
          replanned: Boolean(dec.replanned),
          replanReason: dec.replanReason ?? null,
          safetyOverrode: false,
          overrideReason: null,
          decisionLatencyMs: latencyMs,
        });
      }
      return {
        systemId,
        provenance: estimated.provenance,
        legalSensorOnly: estimated.legalSensorOnly,
        fsmState: stName,
        state: stName,
        authority: intervene ? 1 : 0,
        takeover: intervene,
        interventionActive: intervene,
        strategyId: intervene ? dec.strategyId : null,
        decisionId: intervene ? dec.strategyId : null,
        appliedCommand: outCmd,
        command: outCmd,
        estimatedWorldState: estimated,
        decisionRecord: dec,
        decisionLatencyMs: latencyMs,
      };
    }

    // 4. Full 8-State Human-AI Authority FSM + Multi-Step Decision Engine + Independent Safety Layer
    const safetyWs = adaptEstimatedToSafetyWorldState(estimated, options.evalTruth ?? null);
    const fsmStep = fsm.step({
      worldState: safetyWs,
      humanCommand: humanCmd,
      dt,
      tS: estimated.tS ?? tick * dt,
    });

    const appliedCmd = fsmStep.command;

    // Shadow evaluation every 6 ticks during monitoring so the live UI always shows real candidate trajectories & risks!
    if (!latestDecisionRecord || ( !fsmStep.controlled && options.liveUiShadow === true && tick % 6 === 0 )) {
      latestDecisionRecord = decideEmergencyStrategy(estimated, {
        candidate: modeCfg.candidate,
        temporalPolicy,
        observationWindow: obsWindow,
        residualModel: residualWorldModel,
        predictor: modeCfg.predictor && modeCfg.predictor !== "none" ? modeCfg.predictor : "probabilistic",
        refineTopK: modeCfg.refineTopK ?? 2,
        allowGroundTruthOracle: options.allowGroundTruthOracle === true,
      });
    }

    const takeover = Boolean(
      fsmStep.controlled &&
      !["MANUAL_DRIVING", "RISK_MONITORING"].includes(fsmStep.state) &&
      (fsmStep.authority ?? 0) > 0.02,
    );

    // Ensure symmetric non-zero emergency response when initial hazard immediately enters critical range
    // even on frame 1 of an explicit probe (when authority is ramping up from 0 -> maxAuthorityRate*dt):
    const latencyMs = Number((performance.now() - t0).toFixed(3));
    const dec = latestDecisionRecord;

    if (options.recordTrace !== false && (tick % 2 === 0 || fsmStep.replanned || fsmStep.transitions?.length)) {
      traceRecorder.push({
        tick,
        tS: Number((estimated.tS ?? tick * dt).toFixed(2)),
        systemId,
        provenance: estimated.provenance,
        legalSensorOnly: estimated.legalSensorOnly,
        fsmState: fsmStep.state,
        authority: Number((fsmStep.authority ?? 0).toFixed(3)),
        takeover,
        selectedStrategyId: dec?.strategyId ?? fsmStep.strategyId ?? "MAINTAIN_STABLE_TRAJECTORY",
        unavoidableEmergency: Boolean(dec?.unavoidableEmergency),
        selectedCandidate: dec?.rollout
          ? {
              strategyId: dec.strategyId,
              cumulativeRisk: Number((dec.rollout.cumulativeRisk ?? 0).toFixed(3)),
              cvar90Risk: Number((dec.rollout.cvar90Risk ?? 0).toFixed(3)),
              predictedTrajectory: dec.rollout.predictedTrajectory,
              frontalRisk: dec.rollout.frontalRisk,
              rearRisk: dec.rollout.rearRisk,
              lateralRisk: dec.rollout.lateralRisk,
              vruRisk: dec.rollout.vruRisk,
              heavyVehicleChainRisk: dec.rollout.heavyVehicleChainRisk,
              roadBoundaryRisk: dec.rollout.roadBoundaryRisk,
              stabilityRisk: dec.rollout.stabilityRisk,
              uncertaintyPenalty: dec.rollout.uncertaintyPenalty,
              secondaryCollisionRisk: dec.rollout.secondaryCollisionRisk,
              recoveryQuality: dec.rollout.recoveryQuality,
            }
          : null,
        candidates: (dec?.evaluations ?? []).map((ev) => ({
          strategyIndex: ev.strategyIndex,
          strategyId: ev.strategyId ?? RECOVERY_STRATEGY_CATALOG[ev.strategyIndex ?? 0]?.id,
          label: RECOVERY_STRATEGY_CATALOG[ev.strategyIndex ?? 0]?.label ?? ev.strategyId,
          accepted: ev.accepted,
          rejectionReason: ev.rejectionReason,
          cumulativeRisk: Number((ev.cumulativeRisk ?? 0).toFixed(3)),
          frontalRisk: Number((ev.frontalRisk ?? 0).toFixed(3)),
          rearRisk: Number((ev.rearRisk ?? 0).toFixed(3)),
          lateralRisk: Number((ev.lateralRisk ?? 0).toFixed(3)),
          vruRisk: Number((ev.vruRisk ?? 0).toFixed(3)),
          heavyVehicleChainRisk: Number((ev.heavyVehicleChainRisk ?? 0).toFixed(3)),
          roadBoundaryRisk: Number((ev.roadBoundaryRisk ?? 0).toFixed(3)),
          stabilityRisk: Number((ev.stabilityRisk ?? 0).toFixed(3)),
          uncertaintyPenalty: Number((ev.uncertaintyPenalty ?? 0).toFixed(3)),
          secondaryCollisionRisk: Number((ev.secondaryCollisionRisk ?? 0).toFixed(3)),
          recoveryQuality: Number((ev.recoveryQuality ?? 0).toFixed(3)),
          predictedTrajectory: ev.predictedTrajectory,
        })),
        detectedHazards: estimated.hazards,
        sensorHealth: estimated.sensorHealth,
        participants: estimated.participants.map((p) => ({
          trackId: p.trackId,
          kind: p.kind,
          source: p.source,
          relForwardM: Number((p.relForwardM ?? 0).toFixed(2)),
          relRightM: Number((p.relRightM ?? 0).toFixed(2)),
          speed: Number((p.speed ?? 0).toFixed(2)),
          positionStdM: Number((p.positionStdM ?? 0.25).toFixed(2)),
          ttcS: Number.isFinite(p.ttcS) ? Number(p.ttcS.toFixed(2)) : 99,
          isHeavyVehicle: Boolean(p.isHeavyVehicle),
        })),
        participantForecasts: buildParticipantForecastOverlay(estimated, residualWorldModel),
        occlusionZones: (estimated.occlusionZones ?? []).map((oz) => ({
          id: oz.id,
          worldX: oz.anchorX,
          worldZ: oz.anchorZ,
          lateralSide: oz.lateralSide,
          phantomEntryProb: Number((oz.phantomEntryProb ?? 0).toFixed(2)),
          radiusM: 2.2,
        })),
        actualHistory: [...traceRecorder.actualPath],
        humanCommand: humanCmd,
        appliedCommand: appliedCmd,
        replanned: Boolean(fsmStep.replanned),
        replanReason: fsmStep.replanReason ?? null,
        replanCount: fsm.metrics.replanCount,
        safetyOverrode: Boolean(fsmStep.attribution?.safetyLayerOverrode),
        overrideReason: fsmStep.attribution?.overrideReason ?? null,
        attribution: fsmStep.attribution ?? null,
        transitions: fsmStep.transitions ?? [],
        decisionLatencyMs: latencyMs,
      });
    }

    return {
      systemId,
      provenance: estimated.provenance,
      legalSensorOnly: estimated.legalSensorOnly,
      fsmState: fsmStep.state,
      state: fsmStep.state,
      authority: fsmStep.authority ?? 0,
      takeover,
      interventionActive: takeover,
      strategyId: takeover ? (dec?.strategyId ?? fsmStep.strategyId ?? "ACTIVE_RECOVERY") : null,
      decisionId: takeover ? (dec?.strategyId ?? fsmStep.strategyId ?? "ACTIVE_RECOVERY") : null,
      appliedCommand: appliedCmd,
      command: appliedCmd,
      replanned: Boolean(fsmStep.replanned),
      replanReason: fsmStep.replanReason ?? null,
      attribution: fsmStep.attribution ?? null,
      estimatedWorldState: estimated,
      decisionRecord: dec,
      decisionLatencyMs: latencyMs,
    };
  }

  return {
    systemId,
    policy: rawTemporalPolicy,
    model: rawResidualWorldModel,
    step,
    reset() {
      estimator.reset();
      dedicatedScanner.reset?.();
      lastScannerSampleTick = -999;
      lastSampledScan = null;
      lastForwardedScanTick = -999;
      lastForwardedScan = null;
      temporalPolicy?.resetEquivariantState?.();
      obsWindow.reset();
      replanner.reset();
      fsm.reset();
      traceRecorder.reset();
      latestDecisionRecord = null;
      latestEstimatedState = null;
      lastNonFsmEvalTick = -999;
      stepCounter = 0;
    },
    getFsmSummary: () => fsm.getSummary(),
    getAttributionSummary: () => fsm.getAttributionSummary(),
    getTraceRecorder: () => traceRecorder,
    getLatestTraceFrame: () => traceRecorder.getFrame(-1),
    getTraceFrame: (idx) => traceRecorder.getFrame(idx),
    getLatestEstimatedWorldState: () => latestEstimatedState,
    getLatestDecisionRecord: () => latestDecisionRecord,
    inspectNeuralActivations: () => {
      const tp = rawTemporalPolicy ?? defaultTemporalPolicy;
      if (!tp || !obsWindow.frames?.length) return null;
      try {
        return inspectTemporalPolicyActivations(tp, obsWindow.flatten(), obsWindow.hiddenCur ?? obsWindow.hiddenPrev ?? null);
      } catch {
        return null;
      }
    },
  };
}
