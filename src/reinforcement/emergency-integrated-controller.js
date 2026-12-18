import { STEP, VEHICLE, clamp } from "../core/config.js";
import { angleDelta } from "../core/geometry.js";
import {
  EmergencyInterventionFsm,
  availableBrakeMps2,
  commandToControl,
  controlToCommand,
  normalizeWorldState,
  rearImpactBrakeCapMps2,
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
  isWorldStateCalmForMonitoring,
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
import { createParallelFuturesCandidate } from "./parallel-futures.js";
import { PF_DEFAULT_ENGINE_ID, resolvePfEngine } from "./parallel-futures-engines.js";

/**
 * Per-controller record of Parallel Futures planning traces, committed plans (major decisions) and the
 * actions actually executed, for the live presentation and the decision inspector.
 */
function createParallelFuturesFeedRecorder({ traceCapacity = 24, commitCapacity = 120, executionCapacity = 900 } = {}) {
  const feed = {
    traces: [],
    commits: [],
    executions: [],
    lastTrace: null,
    traceSerial: 0,
    lastCommittedStrategyId: null,
    lastCommitTraceId: null,
    onTrace(trace) {
      feed.traceSerial++;
      feed.lastTrace = trace;
      feed.traces.push(trace);
      if (feed.traces.length > traceCapacity) feed.traces.shift();
    },
    recordCommit(trace, { tick, tS, reason, strategyId, minimumRisk }) {
      const switched = strategyId !== feed.lastCommittedStrategyId;
      let majorReason = null;
      if (reason === "initial-commit") majorReason = "initial-commit";
      else if (switched && minimumRisk) majorReason = "minimum-risk-fallback";
      else if (switched && reason === "committed-plan-unsafe") majorReason = "committed-plan-unsafe";
      else if (switched) majorReason = "strategy-switch";
      trace.major = Boolean(majorReason);
      trace.majorReason = majorReason;
      trace.replan = { reason, previousStrategyId: feed.lastCommittedStrategyId, previousTraceId: feed.lastCommitTraceId };
      const commit = { traceId: trace.traceId, tick, tS, reason, strategyId, selectedId: trace.selectedId, major: Boolean(majorReason), majorReason };
      feed.commits.push(commit);
      if (feed.commits.length > commitCapacity) feed.commits.shift();
      feed.lastCommittedStrategyId = strategyId;
      feed.lastCommitTraceId = trace.traceId;
      return commit;
    },
    recordExecution(entry) {
      feed.executions.push(entry);
      if (feed.executions.length > executionCapacity) feed.executions.shift();
    },
    reset() {
      feed.traces.length = 0;
      feed.commits.length = 0;
      feed.executions.length = 0;
      feed.lastTrace = null;
      feed.lastCommittedStrategyId = null;
      feed.lastCommitTraceId = null;
    },
  };
  return feed;
}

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

const _mirrorStackBuf192 = new Float32Array(192);

function mirrorObsStack(stack) {
  const out = stack.length === 192 ? _mirrorStackBuf192 : new Float32Array(stack.length);
  out.set(stack);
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
export function wrapMirrorEquivariantPolicy(basePolicy) {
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
    /**
     * Same output as forward() without advancing the mirror branch's recurrent memory, for hypothetical
     * observations (Parallel Futures tail values) that must never change the policy's state for real ticks.
     */
    evaluateStateless(obsStack, hiddenState = null) {
      const saved = mirrorHidden;
      try {
        return this.forward(obsStack, hiddenState);
      } finally {
        mirrorHidden = saved;
      }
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

let defaultFuturesPrior = null;

export function setDefaultEmergencyModels({ temporalPolicy = null, residualWorldModel = null, futuresPrior = undefined } = {}) {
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
  // Futures Prior Network (Parallel Futures expert-iteration policy); `null` clears it.
  if (futuresPrior !== undefined) {
    defaultFuturesPrior = futuresPrior && typeof futuresPrior.infer === "function" ? futuresPrior : null;
  }
}

export function getDefaultEmergencyModels() {
  return {
    temporalPolicy: defaultTemporalPolicy,
    residualWorldModel: defaultResidualWorldModel,
    futuresPrior: defaultFuturesPrior,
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

  const refSin = Math.sin(refH);
  const refCos = Math.cos(refH);
  const roadKnown = Boolean(estimated.road?.known);
  const halfRoadBound = ((estimated.road?.roadWidthM ?? 14.0) * 0.5) - 0.25;
  const halfRoadKeep = ((estimated.road?.roadWidthM ?? 16.0) * 0.5) + 6.5;
  const maxFwdKeep = Math.max(72, (egoSrc.speed ?? 0) * 3.3 + 14);
  const egoX = egoSrc.x ?? 0;
  const egoZ = egoSrc.z ?? 0;
  const egoLatOff = estimated.road?.lateralOffsetM ?? 0;

  const srcParticipants = estimated.participants ?? [];
  const participants = [];
  for (let idx = 0; idx < srcParticipants.length; idx++) {
    const p = srcParticipants[idx];
    const rf = Number.isFinite(p.relForwardM) ? p.relForwardM : 0;
    const pSpeed = p.speed ?? 0;
    if (rf < -45 || rf > maxFwdKeep + pSpeed * 1.5) continue;
    if (roadKnown && Number.isFinite(p.x) && Number.isFinite(p.z)) {
      const dx = p.x - egoX;
      const dz = p.z - egoZ;
      const pRoadLat = egoLatOff + (dx * refCos - dz * refSin);
      const vToward = Math.abs((p.vx ?? 0) * refCos - (p.vz ?? 0) * refSin);
      if (Math.abs(pRoadLat) > halfRoadKeep + vToward * 3.2) continue;
    }
    const vru = p.kind === "pedestrian";
    const dvx = (p.vx ?? 0) - egoVx;
    const dvz = (p.vz ?? 0) - egoVz;
    const relVf = dvx * egoSin + dvz * egoCos;
    const relVl = dvx * egoCos - dvz * egoSin;
    if (!vru && rf > 52 && (p.ttcS ?? 6) >= 5.2 && rf + relVf * 3.2 > 18) continue;
    if (!vru && rf < -28 && relVf <= 0.2) continue;
    const isTanker = p.kind === "heavy-tanker" || ((p.heavyScore ?? 0) >= 0.72 && (p.length ?? 4.5) >= 8.0 && pSpeed >= 3.5);
    const isHeavy = Boolean(p.isHeavyVehicle) || isTanker || (p.length ?? 4.5) >= 7.0;
    const isMovingHeavy = isHeavy && pSpeed >= 3.5;
    participants.push({
      id: String(p.trackId ?? `trk-${idx}`),
      kind: vru ? "pedestrian" : isTanker ? "tanker" : isMovingHeavy ? "heavy" : "vehicle",
      vru,
      heavy: isHeavy,
      tanker: isTanker,
      fwdM: rf,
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
    });
  }

  // Also project on-carriageway static obstacles into SafetyWorldState participants so the FSM triggers on roadblocks/stalled hazards
  const mapStatics = estimated.map?.statics ?? [];
  for (let sIdx = 0; sIdx < mapStatics.length; sIdx++) {
    const st = mapStatics[sIdx];
    if (!st || !Number.isFinite(st.x) || !Number.isFinite(st.z)) continue;
    const dx = st.x - egoX;
    const dz = st.z - egoZ;
    if (Math.abs(dx) > 68 || Math.abs(dz) > 68) continue;
    const roadLat = egoLatOff + (dx * refCos - dz * refSin);
    if (Math.abs(roadLat) > halfRoadBound) continue;
    const relFwd = dx * egoSin + dz * egoCos;
    if (relFwd < -8 || relFwd > 65) continue;
    const relLat = dx * egoCos - dz * egoSin;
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

function hasActiveCameraInput(worldObj) {
  const vs = worldObj?.visualState;
  const vd = worldObj?.visualDecision;
  if (vs && vs.available !== false && Array.isArray(vs.tracks) && vs.tracks.length > 0) return true;
  if (vd && Array.isArray(vd.tracks) && vd.tracks.length > 0) return true;
  if (vd && Array.isArray(vd.detections) && vd.detections.length > 0) return true;
  if (vd && vd.brake === true && typeof vd.reason === "string" && (vd.ageMs ?? 9999) <= 450) return true;
  return false;
}

function buildParticipantForecastOverlay(estimated, dec = null) {
  const pred = dec?.rollout?.prediction;
  if (pred?.participants?.length) {
    const out = [];
    const limit = Math.min(pred.participants.length, 8);
    const H = pred.horizonSteps ?? 48;
    const stepDt = pred.stepDt ?? 0.05;
    for (let i = 0; i < limit; i++) {
      const part = pred.participants[i];
      const br = part?.branches?.[0];
      if (!br?.x || !br?.z) continue;
      const pts = [];
      for (let k = 0; k <= 6; k++) {
        const idx = Math.min(H, Math.round((k * 0.36) / stepDt));
        pts.push({
          x: Number(br.x[idx].toFixed(2)),
          z: Number(br.z[idx].toFixed(2)),
        });
      }
      const endIdx = Math.min(H, Math.round(2.16 / stepDt));
      const stdEnd = Math.min(9, (br.sigma ? br.sigma[endIdx] : 0.8) + 1.2);
      out.push({
        trackId: part.trackId ?? `p-${i}`,
        kind: part.kind ?? "vehicle",
        points: pts,
        endStdM: Number(stdEnd.toFixed(2)),
      });
    }
    if (out.length) return out;
  }
  const parts = estimated?.participants;
  if (!parts?.length) return [];
  const out = [];
  const limit = Math.min(parts.length, 8);
  for (let i = 0; i < limit; i++) {
    const p = parts[i];
    if (!p || !Number.isFinite(p.x) || !Number.isFinite(p.z)) continue;
    const vx = p.vx ?? 0, vz = p.vz ?? 0;
    const ax = p.ax ?? 0, az = p.az ?? 0;
    const pts = [];
    for (let k = 0; k <= 6; k++) {
      const t = k * 0.36;
      const t2 = 0.5 * Math.min(t, 1.0) * Math.min(t, 1.0);
      pts.push({
        x: Number((p.x + vx * t + ax * t2).toFixed(2)),
        z: Number((p.z + vz * t + az * t2).toFixed(2)),
      });
    }
    const stdEnd = Math.min(9, (p.positionStdM ?? 0.3) + (p.velocityStdMps ?? 0.5) * 2.16 + 1.5);
    out.push({
      trackId: p.trackId ?? `p-${i}`,
      kind: p.kind ?? "vehicle",
      points: pts,
      endStdM: Number(stdEnd.toFixed(2)),
    });
  }
  return out;
}

function getTraceCandidates(dec) {
  if (!dec?.evaluations?.length) return [];
  if (dec._traceCandidates) return dec._traceCandidates;
  const mapped = dec.evaluations.map((ev) => ({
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
  }));
  Object.defineProperty(dec, "_traceCandidates", { value: mapped, enumerable: false, configurable: true });
  return mapped;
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
        refineTopK: 3,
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
        refineTopK: 3,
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
        refineTopK: 3,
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
        refineTopK: 3,
        worldModelMode: "probabilistic",
      };
    case "parallel-futures-v1":
    case "parallel-futures-fixed":
    case "parallel-futures-no-learning": {
      const hasWm = Boolean(options.residualWorldModel ?? defaultResidualWorldModel);
      const pfConfig = { ...(options.pfConfig ?? {}) };
      if (systemId === "parallel-futures-fixed" && !Number.isInteger(pfConfig.fixedFutures)) pfConfig.fixedFutures = 15;
      if (systemId === "parallel-futures-no-learning") {
        pfConfig.learning = { useRlPrior: false, useLearnedPrior: false, useValue: false, useDepthHead: false };
      }
      if (!hasWm) pfConfig.predictor = "probabilistic";
      return {
        kind: "candidate",
        candidate: null,
        pf: {
          engineId: systemId === "parallel-futures-fixed" ? "fixed" : (options.pfEngine ?? null),
          config: pfConfig,
          useFuturesPrior: systemId !== "parallel-futures-no-learning",
        },
        useFsm: true,
        useSafetyLayer: true,
        useRlGuidance: systemId !== "parallel-futures-no-learning",
        rawBeamObservationOnly: false,
        predictor: hasWm ? "learned" : "probabilistic",
        refineTopK: 3,
        worldModelMode: hasWm ? "learned-residual" : "probabilistic",
      };
    }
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
        refineTopK: 3,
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
  const baseModeCfg = mapSystemToModeConfig(systemId, options);
  const pfFeed = createParallelFuturesFeedRecorder();
  let pfCandidate = null;
  if (baseModeCfg.pf) {
    pfCandidate = createParallelFuturesCandidate(resolvePfEngine(baseModeCfg.pf.engineId ?? PF_DEFAULT_ENGINE_ID), {
      config: baseModeCfg.pf.config,
      futuresPrior: baseModeCfg.pf.useFuturesPrior ? (options.futuresPrior ?? defaultFuturesPrior) : null,
      onTrace: (trace) => pfFeed.onTrace(trace),
    });
  }
  // A rollout-search candidate (e.g. a Parallel Futures engine) can replace the planner while keeping the
  // system's FSM, safety layer, world model and RL wiring unchanged.
  const modeCfg =
    options.candidateOverride && typeof options.candidateOverride.decide === "function"
      ? { ...baseModeCfg, kind: "candidate", candidate: options.candidateOverride }
      : pfCandidate
        ? { ...baseModeCfg, candidate: pfCandidate }
        : baseModeCfg;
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
  let lastPassiveCalmScanTick = -999;
  let lastPassiveCalmState = false;
  let lastPassiveHumanSteer = 0;
  let lastPassiveCalmX = 0;
  let lastPassiveCalmZ = 0;
  let lastPassiveCalmHeading = 0;
  let lastPassiveCalmSpeed = 0;
  let lastLiveScanRef = null;
  let lastLiveStepOut = null;

  // Custom proposer bridging T02+T03 multi-step replanner into T04's 8-state FSM + safety layer
  const hybridProposer = {
    kind: modeCfg.candidate?.id ?? systemId,
    reset() {
      replanner.reset();
    },
    propose(ctx) {
      if (!latestEstimatedState) {
        return {
          control: ctx?.human ? { steer: ctx.human.steer, aDem: ctx.human.aDem } : { steer: 0, aDem: 0 },
          strategyId: "MAINTAIN_STABLE_TRAJECTORY",
          replanned: false,
          predictedRisk: 0,
        };
      }
      if (
        !replanner.activePlan &&
        ctx.fsmState === "MANUAL_DRIVING" &&
        isWorldStateCalmForMonitoring(latestEstimatedState)
      ) {
        return {
          control: ctx?.human ? { steer: ctx.human.steer, aDem: ctx.human.aDem } : { steer: 0, aDem: 0 },
          policyControl: null,
          strategyId: "MAINTAIN_STABLE_TRAJECTORY",
          strategyIndex: 0,
          source: modeCfg.candidate?.id ?? "calm-cruise-fast-path",
          replanned: false,
          replanReason: "calm-cruise",
          predictedRisk: 0,
          minimumRisk: false,
          finalLatM: ctx.ws.ego.roadLatM,
        };
      }
      const decision = replanner.step(latestEstimatedState, {
        candidate: modeCfg.candidate,
        temporalPolicy,
        observationWindow: obsWindow,
        residualModel: residualWorldModel,
        predictor: modeCfg.predictor && modeCfg.predictor !== "none" ? modeCfg.predictor : "probabilistic",
        refineTopK: modeCfg.refineTopK ?? 3,
        allowCalmSkip: false,
        allowGroundTruthOracle: options.allowGroundTruthOracle === true,
      });
      latestDecisionRecord = decision;

      const ego = ctx.ws.ego;
      const cmd = decision.command ?? { steer: 0, targetSpeed: ego.speedMps };
      const ctrl = commandToControl(cmd, ego, ctx.dt ?? STEP);

      // Pre-condition ONLY exact physical road-boundary / rear-brake-cap invariants on clear-sightline vehicle maneuvers
      // so certifyActionWithIndependentSafetyLayer certifies on Check #1 without altering VRU or occlusion decisions!
      // Always honor exact rear-impact brake cap (mathematically identical to certifyActionWithIndependentSafetyLayer's
      // rearCap constraint, avoiding 20-30 brute-force candidate sweeps during AUTONOMOUS_INTERVENTION).
      if (ctx.threats?.rearFast && (ctx.threats.leftEscapeOk || ctx.threats.rightEscapeOk) && ctrl.aDem < -1.0) {
        const rearCap = rearImpactBrakeCapMps2(ctx.ws, ctx.threats);
        if (ctrl.aDem < -rearCap) ctrl.aDem = -rearCap;
      }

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

    if (options.recordTrace === true) {
      traceRecorder.recordActualPose(ego, tick);
    }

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

    // 2. Estimate legal surrounding world state (strictly consumes supplied/published sensor frames; zero access to world.actors)
    const candidateScan =
      scanObj ?? worldObj?.sensorScan ?? worldObj?.pursuit?.scan ?? worldObj?.lastRangeScan ?? null;
    const activeScan = candidateScan ?? { tick, rangeM: 48, rays: [] };

    // Live 409-actor Metro session odd-subtick servo reuse during straight-line control (|steer| < 0.045 rad), keeping full 60 Hz during active lateral dodges
    if (
      options.liveUiShadow === true &&
      options.passiveMonitoringMode !== true &&
      lastLiveStepOut &&
      activeScan &&
      activeScan === lastLiveScanRef &&
      Number.isFinite(activeScan.tick) &&
      tick > activeScan.tick &&
      tick - activeScan.tick < PURSUIT_SCAN_TICKS &&
      ((tick - activeScan.tick) & 1) === 1 &&
      (fsm.state === "AUTONOMOUS_INTERVENTION" || fsm.state === "ACTIVE_RECOVERY" || fsm.state === "STABILIZATION") &&
      Math.abs(fsm.prevOut?.steer ?? 0) < 0.045 &&
      (fsm.authority ?? 0) >= 0.999 &&
      !hasActiveCameraInput(worldObj)
    ) {
      const latencyMs = Number((performance.now() - t0).toFixed(3));
      return {
        ...lastLiveStepOut,
        replanned: false,
        replanReason: null,
        decisionLatencyMs: latencyMs,
        parallelFutures: lastLiveStepOut.parallelFutures ? { freshTraceId: null, commit: null } : null,
      };
    }

    // Ultra-fast < 0.02 ms passive monitoring reuse strictly within < 6 ticks (< 0.10 s) of a verified calm scan with bounded ego motion
    if (
      options.passiveMonitoringMode === true &&
      options.recordTrace !== true &&
      fsm.state === "MANUAL_DRIVING" &&
      (fsm.authority ?? 0) === 0 &&
      lastPassiveCalmState &&
      latestEstimatedState &&
      candidateScan &&
      Number.isFinite(activeScan.tick) &&
      activeScan.tick === lastPassiveCalmScanTick &&
      tick >= lastPassiveCalmScanTick &&
      tick - lastPassiveCalmScanTick < PURSUIT_SCAN_TICKS &&
      Math.hypot((ego.x ?? 0) - lastPassiveCalmX, (ego.z ?? 0) - lastPassiveCalmZ) <=
        Math.max(2.0, Math.abs(lastPassiveCalmSpeed) * PURSUIT_SCAN_TICKS * dt * 1.35) &&
      Math.abs(angleDelta(ego.heading ?? 0, lastPassiveCalmHeading)) <= 0.045 &&
      Math.abs((ego.speed ?? 0) - lastPassiveCalmSpeed) <= 1.4 &&
      !hasActiveCameraInput(worldObj) &&
      Math.abs((humanCmd.steer ?? 0) - lastPassiveHumanSteer) <= 0.05 &&
      (humanCmd.brake ?? 0) <= 0.08
    ) {
      const latencyMs = Number((performance.now() - t0).toFixed(3));
      return {
        systemId,
        provenance: latestEstimatedState.provenance,
        legalSensorOnly: latestEstimatedState.legalSensorOnly,
        fsmState: "MANUAL_DRIVING",
        state: "MANUAL_DRIVING",
        authority: 0,
        takeover: false,
        interventionActive: false,
        strategyId: null,
        decisionId: null,
        appliedCommand: humanCmd,
        command: humanCmd,
        replanned: false,
        replanReason: null,
        attribution: null,
        estimatedWorldState: latestEstimatedState,
        decisionRecord: latestDecisionRecord,
        decisionLatencyMs: latencyMs,
      };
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
          allowCalmSkip: true,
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
      if (options.recordTrace === true && tick % 6 === 0) {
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
          candidates: getTraceCandidates(dec),
          detectedHazards: estimated.hazards,
          participants: estimated.participants,
          participantForecasts: buildParticipantForecastOverlay(estimated, dec),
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

    // Passive monitoring calm-cruise fast-path: skip SafetyWorldState + 45-step human rollout when all 11 hazard signals are calm!
    if (
      options.passiveMonitoringMode === true &&
      options.recordTrace !== true &&
      fsm.state === "MANUAL_DRIVING" &&
      (fsm.authority ?? 0) === 0 &&
      candidateScan &&
      !estimated.sensorHealth?.dropoutActive &&
      (estimated.sensorHealth?.scanAgeS ?? 0) < 0.12 &&
      Math.min(estimated.road?.leftMarginM ?? 0, estimated.road?.rightMarginM ?? 0) >= 1.35 &&
      isWorldStateCalmForMonitoring(estimated) &&
      (estimated.hazards?.vruUrgency ?? 0) < 0.25 &&
      (estimated.hazards?.heavyVehicleProximity ?? 0) < 0.42 &&
      Math.abs(estimated.road?.headingErrorRad ?? 0) <= 0.08 &&
      Math.abs(humanCmd.steer ?? 0) <= 0.08
    ) {
      lastPassiveCalmScanTick = Number.isFinite(activeScan.tick) ? activeScan.tick : -999;
      lastPassiveCalmState = lastPassiveCalmScanTick >= 0;
      lastPassiveHumanSteer = humanCmd.steer ?? 0;
      lastPassiveCalmX = ego.x ?? 0;
      lastPassiveCalmZ = ego.z ?? 0;
      lastPassiveCalmHeading = ego.heading ?? 0;
      lastPassiveCalmSpeed = ego.speed ?? 0;
      const latencyMs = Number((performance.now() - t0).toFixed(3));
      return {
        systemId,
        provenance: estimated.provenance,
        legalSensorOnly: estimated.legalSensorOnly,
        fsmState: "MANUAL_DRIVING",
        state: "MANUAL_DRIVING",
        authority: 0,
        takeover: false,
        interventionActive: false,
        strategyId: null,
        decisionId: null,
        appliedCommand: humanCmd,
        command: humanCmd,
        replanned: false,
        replanReason: null,
        attribution: null,
        estimatedWorldState: estimated,
        decisionRecord: latestDecisionRecord,
        decisionLatencyMs: latencyMs,
      };
    }
    const safetyWs = adaptEstimatedToSafetyWorldState(estimated, options.evalTruth ?? null);

    // 4. Full 8-State Human-AI Authority FSM + Multi-Step Decision Engine + Independent Safety Layer
    const pfSerialBefore = pfFeed.traceSerial;
    const fsmStep = fsm.step({
      worldState: safetyWs,
      humanCommand: humanCmd,
      dt,
      tS: estimated.tS ?? tick * dt,
    });
    // A Parallel Futures search run inside this FSM tick that the replanner committed is a major decision.
    let pfCommit = null;
    const pfFreshTrace = pfFeed.traceSerial !== pfSerialBefore ? pfFeed.lastTrace : null;
    if (pfFreshTrace && fsmStep.replanned) {
      pfCommit = pfFeed.recordCommit(pfFreshTrace, {
        tick,
        tS: estimated.tS ?? tick * dt,
        reason: fsmStep.replanReason ?? "initial-commit",
        strategyId: latestDecisionRecord?.strategyId ?? fsmStep.strategyId ?? null,
        minimumRisk: Boolean(latestDecisionRecord?.minimumRiskMitigation),
      });
    }
    if (
      options.passiveMonitoringMode === true &&
      fsmStep.state === "MANUAL_DRIVING" &&
      (fsmStep.authority ?? 0) === 0 &&
      candidateScan &&
      !estimated.sensorHealth?.dropoutActive &&
      (estimated.sensorHealth?.scanAgeS ?? 0) < 0.12 &&
      Math.min(estimated.road?.leftMarginM ?? 0, estimated.road?.rightMarginM ?? 0) >= 1.35 &&
      (fsmStep.humanPrediction?.risk ?? fsmStep.risk?.predictedHumanRisk ?? 0) < 0.08 &&
      isWorldStateCalmForMonitoring(estimated)
    ) {
      lastPassiveCalmScanTick = Number.isFinite(activeScan.tick) ? activeScan.tick : -999;
      lastPassiveCalmState = lastPassiveCalmScanTick >= 0;
      lastPassiveHumanSteer = humanCmd.steer ?? 0;
      lastPassiveCalmX = ego.x ?? 0;
      lastPassiveCalmZ = ego.z ?? 0;
      lastPassiveCalmHeading = ego.heading ?? 0;
      lastPassiveCalmSpeed = ego.speed ?? 0;
    } else {
      lastPassiveCalmState = false;
    }

    const appliedCmd = fsmStep.command;

    const takeover = Boolean(
      fsmStep.controlled &&
      !["MANUAL_DRIVING", "RISK_MONITORING"].includes(fsmStep.state) &&
      (fsmStep.authority ?? 0) > 0.02,
    );

    // Populate decisionRecord on first takeover (e.g. EMERGING_HAZARD gentle resistance) or active UI shadow,
    // while keeping zero rollout overhead during calm passive monitoring!
    if (
      (takeover && !latestDecisionRecord) ||
      (options.passiveMonitoringMode !== true &&
        options.liveUiShadow === true &&
        (!latestDecisionRecord || (!fsmStep.controlled && tick % 24 === 0 && !isWorldStateCalmForMonitoring(estimated))))
    ) {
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

    // Ensure symmetric non-zero emergency response when initial hazard immediately enters critical range
    // even on frame 1 of an explicit probe (when authority is ramping up from 0 -> maxAuthorityRate*dt):
    const latencyMs = Number((performance.now() - t0).toFixed(3));
    const dec = latestDecisionRecord;

    if (options.recordTrace === true && (tick % 6 === 0 || fsmStep.replanned || fsmStep.transitions?.length)) {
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
        candidates: getTraceCandidates(dec),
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
        participantForecasts: buildParticipantForecastOverlay(estimated, dec),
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

    const pfActive = Boolean(modeCfg.candidate?.engineId);
    if (pfActive && takeover && pfFeed.lastCommitTraceId) {
      pfFeed.recordExecution({
        tick,
        tS: Number((estimated.tS ?? tick * dt).toFixed(3)),
        steer: Number((appliedCmd?.steer ?? 0).toFixed(4)),
        targetSpeed: Number((appliedCmd?.targetSpeed ?? 0).toFixed(3)),
        decelerationMps2: Number.isFinite(appliedCmd?.decelerationMps2) ? Number(appliedCmd.decelerationMps2.toFixed(3)) : null,
        fsmState: fsmStep.state,
        authority: Number((fsmStep.authority ?? 0).toFixed(3)),
        traceId: pfFeed.lastCommitTraceId,
        strategyId: dec?.strategyId ?? fsmStep.strategyId ?? null,
        safetyOverride: Boolean(fsmStep.attribution?.safetyLayerOverrode),
        x: Number((ego.x ?? 0).toFixed(3)),
        z: Number((ego.z ?? 0).toFixed(3)),
      });
    }
    const finalOut = {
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
      parallelFutures: pfActive ? { freshTraceId: pfFreshTrace?.traceId ?? null, commit: pfCommit } : null,
    };
    if (options.liveUiShadow === true && options.passiveMonitoringMode !== true) {
      lastLiveScanRef = activeScan;
      lastLiveStepOut = finalOut;
    }
    return finalOut;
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
      pfFeed.reset();
      latestDecisionRecord = null;
      latestEstimatedState = null;
      lastNonFsmEvalTick = -999;
      lastPassiveCalmScanTick = -999;
      lastPassiveCalmState = false;
      lastPassiveHumanSteer = 0;
      lastPassiveCalmX = 0;
      lastPassiveCalmZ = 0;
      lastPassiveCalmHeading = 0;
      lastPassiveCalmSpeed = 0;
      lastLiveScanRef = null;
      lastLiveStepOut = null;
      stepCounter = 0;
    },
    getFsmSummary: () => fsm.getSummary(),
    getAttributionSummary: () => fsm.getAttributionSummary(),
    getParallelFuturesFeed: () => pfFeed,
    isParallelFutures: () => Boolean(modeCfg.candidate?.engineId),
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
