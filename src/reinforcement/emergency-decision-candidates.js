/**
 * Multi-step receding-horizon emergency decision candidates for Ya Rab Ostorha — Autonomous
 * Emergency Decision Intelligence (Task T02).
 *
 * Research Prototype Notice: simulation-based emergency intervention research prototype,
 * not a certified real-world automotive safety system.
 *
 * Every planning candidate (C, D, E) consumes ONLY an EstimatedWorldState produced by
 * emergency-world-state.js (legal sensors, ego odometry, static map). The planners never touch
 * the simulator actor list, scenario labels or scenario ids; world states stamped
 * GROUND_TRUTH_ORACLE are refused unless `{ allowGroundTruthOracle: true }` is passed.
 *
 * Rollouts use the real vehicle plant (integrateVehicle + stepProgressivePursuitSteer) with
 * tire/surface friction (sampleCitySurface) and 3 causal stages
 * [0 .. 0.65 s immediate, 0.65 .. 1.45 s capture/transition, 1.45 .. 2.40 s stabilize/calm].
 *
 * Lateral convention (same as the rest of the code base): positive lateral offset / positive
 * steering is the steer-positive ("left") side.
 */

import { STEP, clamp } from "../core/config.js";
import { angleDelta, bodyOnRoad } from "../core/geometry.js";
import { sampleCitySurface } from "../core/city-surfaces.js";
import { integrateVehicle, seedVehicleMotion, stepProgressivePursuitSteer } from "../core/vehicle.js";
import { KING_LONG_MICROBUS_ID } from "../core/vehicle-spec.js";
import {
  DECISION_CANDIDATE_ARCHITECTURES,
  EMERGENCY_INTELLIGENCE_VERSION,
  EMERGENCY_OBS_DIM,
  EMERGENCY_OBS_FEATURE_NAMES,
  EMERGENCY_TEMPORAL_WINDOW,
  OBSERVATION_PROVENANCE,
  PETROLEUM_TANKER_SPEC,
  RECOVERY_STRATEGY_CATALOG,
} from "./emergency-contracts.js";
import {
  LearnedResidualWorldModel,
  WORLD_MODEL_CONSTANTS,
  WORLD_MODEL_IDS,
  createEgoTrajectory,
  obbSeparationGapM,
  pedestrianGapM,
  predictWorldDeterministicKinematic,
  predictWorldProbabilisticMultiMode,
} from "./emergency-world-state.js";
import { recognizeWorldEnvironment } from "./decision-environment.js";
import { TACTICAL_DECISION_CATALOG, evaluateDecisionCounterfactuals } from "./decision-arena.js";
import { getSharedSequentialDecisionEnsemble } from "./sequential-copilot.js";

export const EMERGENCY_DECISION_SCHEMA = "emergency-decision-v1";
export const DEFAULT_HORIZON_S = 2.4;
export const DEFAULT_STEP_DT = 0.05;
/** Stage boundaries: [immediate, capture/transition, stabilize/calm] end times (s). */
export const PHASE_BOUNDS_S = Object.freeze([0.65, 1.45, 2.4]);

const VRU_SANCTUARY_M = 1.15;
const VEHICLE_MIN_CLEARANCE_M = 0.22;
const TANKER_CLIP_GAP_M = 0.35;
const MAX_OFFROAD_STEPS = 3;
const HIGH_RISK_ZONE_PROB = WORLD_MODEL_CONSTANTS.highRiskOcclusionProb;
// Worst-timing impact severity above which an occluded high-risk zone lacks a speed margin
// (pedestrian impact speed of roughly 6.3 m/s after the best brake-or-maintain response).
const PHANTOM_SEVERITY_GATE = 0.5;
const PED_MASS_KG = 75;
const CAR_MASS_KG = 1500;
const POLICE_MASS_KG = 1800;

const isNum = Number.isFinite;
const fin = (v, d = 0) => (isNum(v) ? v : d);
const sat01 = (v) => (isNum(v) ? (v < 0 ? 0 : v > 1 ? 1 : v) : 0);
const roundTo = (v, d = 3) => {
  const f = 10 ** d;
  return Math.round(fin(v) * f) / f;
};

// ----------------------------------------------------------------------------------------------
// Strategy catalogue helpers and synthetic strategies
// ----------------------------------------------------------------------------------------------

export const STRATEGY_COUNT = RECOVERY_STRATEGY_CATALOG.length;
const STRATEGY_BY_ID = new Map(RECOVERY_STRATEGY_CATALOG.map((s) => [s.id, s]));
export const MAINTAIN_STRATEGY_INDEX = STRATEGY_BY_ID.get("MAINTAIN_STABLE_TRAJECTORY").index;
export const EMERGENCY_BRAKING_STRATEGY_INDEX = STRATEGY_BY_ID.get("EMERGENCY_BRAKING").index;
export const MINIMUM_RISK_STRATEGY_INDEX = STRATEGY_BY_ID.get("MINIMUM_RISK_MITIGATION").index;
export const REVERSE_STRATEGY_INDEX = STRATEGY_BY_ID.get("REVERSE_POCKET_EXTRACTION").index;

/** Evaluated to quantify the risk of NOT intervening (driver keeps current steering / speed intent). */
export const HUMAN_CONTINUE_STRATEGY = Object.freeze({
  index: -1,
  id: "HUMAN_CONTINUE_NO_INTERVENTION",
  label: "Driver Continues (No Intervention)",
  family: "human-continue",
  lateralOffsetM: 0,
  phase1: Object.freeze({ steerBias: 0, throttle: 0, brake: 0, gear: 1 }),
  phase2: Object.freeze({ mode: "human-hold", speedFactor: 1, brake: 0 }),
  phase3: Object.freeze({ mode: "human-hold", speedFactor: 1, brake: 0 }),
});

function reactiveSteerBrake(side) {
  const sign = side >= 0 ? 1 : -1;
  const phase = Object.freeze({ mode: "reactive-hold", steerBias: 0.45 * sign, throttle: 0, brake: 0.5, speedFactor: 0, gear: 1 });
  return Object.freeze({
    index: sign > 0 ? -2 : -3,
    id: sign > 0 ? "REACTIVE_STEER_BRAKE_LEFT" : "REACTIVE_STEER_BRAKE_RIGHT",
    label: "Reactive Brake + Immediate Adjacent Steer (no stabilization)",
    family: "reactive",
    lateralOffsetM: 0,
    phase1: phase,
    phase2: phase,
    phase3: phase,
  });
}
export const REACTIVE_STEER_BRAKE_LEFT = reactiveSteerBrake(1);
export const REACTIVE_STEER_BRAKE_RIGHT = reactiveSteerBrake(-1);

/** Mild preference for the least intrusive action when all candidates are equally safe. */
export const STRATEGY_INTRUSIVENESS = Object.freeze({
  maintain: 0,
  decelerate: 0.012,
  brake: 0.06,
  combined: 0.03,
  "lateral-escape": 0.035,
  evade: 0.06,
  staged: 0.03,
  chicane: 0.05,
  "minimum-risk": 0.07,
  reverse: 0.09,
});

export function resolveStrategy(ref) {
  if (ref && typeof ref === "object" && ref.phase1) return ref;
  if (typeof ref === "number") return ref === -1 ? HUMAN_CONTINUE_STRATEGY : RECOVERY_STRATEGY_CATALOG[ref] ?? null;
  if (typeof ref === "string") return STRATEGY_BY_ID.get(ref) ?? null;
  return null;
}

// ----------------------------------------------------------------------------------------------
// Multi-segment sequence programs (Parallel Futures)
// ----------------------------------------------------------------------------------------------

export const SEQUENCE_FAMILY = "sequence";

/** Lateral target (plan-start lane frame) a strategy finally settles on. */
function finalLateralTargetOf(strategy) {
  if (Number.isFinite(strategy?.secondOffsetM)) return strategy.secondOffsetM;
  return fin(strategy?.lateralOffsetM);
}

/**
 * A closed-loop recovery program made of consecutive segments. Segment i runs its base strategy
 * (catalogue entry or a parameterised copy) from plan time `startS` until the next segment starts;
 * each segment restarts its own three-stage timing, inherits the live steering state and measures its
 * speed factors from the speed at the switch. Lateral targets stay in the plan-start lane frame, so a
 * continuation such as "trail-brake, then capture the left lane" aims at the same lane centre whether
 * it is predicted in a rollout or executed tick by tick by the replanner.
 */
export function createSequenceStrategy(segments, meta = {}) {
  if (!Array.isArray(segments) || segments.length < 2) throw new TypeError("A sequence strategy needs at least two segments");
  const resolved = segments.map((seg, i) => {
    const strategy = resolveStrategy(seg.strategy);
    if (!strategy || strategy.family === SEQUENCE_FAMILY || strategy.family === "human-continue") {
      throw new TypeError(`Invalid sequence segment ${i}: ${String(seg?.strategy?.id ?? seg?.strategy)}`);
    }
    const startS = i === 0 ? 0 : fin(seg.startS, NaN);
    if (!Number.isFinite(startS)) throw new TypeError(`Sequence segment ${i} needs a finite startS`);
    return Object.freeze({ strategy, startS, params: Object.freeze({ ...(seg.params ?? {}) }) });
  });
  for (let i = 1; i < resolved.length; i++) {
    if (!(resolved[i].startS > resolved[i - 1].startS)) throw new TypeError("Sequence segment start times must increase");
  }
  const first = resolved[0].strategy;
  let directional = resolved[resolved.length - 1].strategy;
  for (let i = resolved.length - 1; i >= 0; i--) {
    if (Math.abs(finalLateralTargetOf(resolved[i].strategy)) > 0.2) {
      directional = resolved[i].strategy;
      break;
    }
  }
  const finalLat = Math.abs(finalLateralTargetOf(directional)) > 0.2 ? finalLateralTargetOf(directional) : 0;
  return Object.freeze({
    index: directional.index,
    id: meta.id ?? `SEQ[${resolved.map((s) => `${s.strategy.id}@${s.startS.toFixed(2)}`).join(">")}]`,
    label: meta.label ?? resolved.map((s) => s.strategy.label).join(" → "),
    family: SEQUENCE_FAMILY,
    lateralOffsetM: finalLat,
    phase1: first.phase1,
    phase2: resolved[resolved.length - 1].strategy.phase2,
    phase3: resolved[resolved.length - 1].strategy.phase3,
    segments: Object.freeze(resolved),
    primaryIndex: first.index,
    variantOf: meta.variantOf ?? directional.index,
  });
}

function sequenceHasFamily(strategy, family) {
  return strategy?.family === SEQUENCE_FAMILY && strategy.segments.some((s) => s.strategy.family === family);
}

function lastSegmentFamily(strategy) {
  return strategy?.family === SEQUENCE_FAMILY ? strategy.segments[strategy.segments.length - 1].strategy.family : strategy?.family;
}

function freshCmdBuffers() {
  return {
    cmdDrive: { steer: 0, targetSpeed: 0, gear: 1, stageIndex: 0, coasting: false, reason: "stage1-immediate", brake: 0, surface: null },
    cmdBrake: { steer: 0, targetSpeed: 0, gear: 1, stageIndex: 0, coasting: false, reason: "stage1-immediate", brake: 0, surface: null, decelerationMps2: 1 },
  };
}

function computeSequenceCommand(strategy, ctx, probe, dt, tPlanS) {
  const seq = ctx.seq;
  const segs = strategy.segments;
  const tRoot = tPlanS + ctx.timeOffsetS;
  let i = seq.active < 0 ? 0 : seq.active;
  while (i + 1 < segs.length && tRoot + 1e-9 >= segs[i + 1].startS) i++;
  const sub = seq.subs[i];
  if (i !== seq.active) {
    sub.v0 = probe.speed;
    sub.holdM = undefined;
    sub.capturedM = undefined;
    sub.steerSaturatedSteps = 0;
    seq.active = i;
  }
  sub.normSteer = ctx.normSteer;
  sub.gripNow = ctx.gripNow;
  sub.timeOffsetS = 0;
  if ((ctx.rearMatchSpeedMps ?? 0) > (sub.rearMatchSpeedMps ?? 0)) sub.rearMatchSpeedMps = ctx.rearMatchSpeedMps;
  const cmd = computeEmergencyStrategyCommand(segs[i].strategy, sub, probe, dt, Math.max(0, tRoot - segs[i].startS));
  ctx.normSteer = sub.normSteer;
  if (Math.abs(sub.normSteer) >= 0.95) ctx.steerSaturatedSteps++;
  cmd.segmentIndex = i;
  return cmd;
}

function stageIndexAt(tS) {
  return tS < PHASE_BOUNDS_S[0] ? 0 : tS < PHASE_BOUNDS_S[1] ? 1 : 2;
}

// ----------------------------------------------------------------------------------------------
// Strategy controller (3 causal stages on the real vehicle plant)
// ----------------------------------------------------------------------------------------------

function holdFactor(throttle) {
  return clamp(0.8 + 0.3 * fin(throttle), 0.8, 1.05);
}

/**
 * Friction-aware cascaded lateral controller:
 * remaining lateral distance -> approach-velocity profile (stoppable within the lateral
 * acceleration budget) -> desired heading -> yaw rate (capped by tire grip / speed) -> steer.
 * Returns the normalized steering demand.
 */
function cascadedLateralSteer(ctx, target, shift, headErr, v, aggr, tauPsi) {
  const vv = Math.max(v, 2.5);
  const aLat = Math.max(1.5, aggr * ctx.gripNow);
  const e = target - shift;
  const hsActive = vv > 25;
  const hsDamp = hsActive ? clamp(1 - 0.16 * ((vv - 25) / 15), 0.78, 1) : 1;
  const vStop = Math.sqrt(2 * (hsActive ? 0.58 : 0.7) * aLat * hsDamp * Math.abs(e));
  const vNear = (Math.abs(e) / (hsActive ? 0.42 : 0.35)) * 1.2;
  const vLatCap = Math.min(0.55 * vv, hsActive ? 6.4 : 7.5);
  const yDotDes = Math.sign(e) * Math.min(vLatCap, vStop, vNear);
  const psiDes = Math.asin(clamp(yDotDes / vv, -0.7, 0.7));
  // Apply rack lead compensation only on dry grip (gripNow >= 7.0); at > 25 m/s taper leadGain and cap yaw demand inside 0.86 * gripNow
  const rawLeadGain = ctx.gripNow >= 7.0 && Math.abs(e) > 0.65 ? 1.45 : 1.0;
  const leadGain = hsActive ? 1.0 + (rawLeadGain - 1.0) * clamp(1 - (vv - 25) / 8, 0, 1) : rawLeadGain;
  const omegaCap = ((hsActive ? 0.86 : leadGain * 0.92) * ctx.gripNow) / vv;
  const effTau = hsActive ? Math.max(tauPsi, 0.22 + 0.04 * clamp((vv - 25) / 12, 0, 1)) : tauPsi;
  const omega = clamp(((psiDes - headErr) / effTau) * leadGain, -omegaCap, omegaCap);
  return Math.atan((omega * ctx.spec.wheelbase) / vv) / ctx.spec.maxSteer;
}

function curbMarginForWorldState(worldState) {
  const ego = worldState.ego;
  const grip = clamp(worldState.surface?.gripFactor ?? ego?.gripFactor ?? 1, 0.3, 1.2);
  return 1.18 + 0.90 * Math.max(0, 1 - Math.min(1, grip));
}

/**
 * Per-plan controller context. `startX/startZ` is the plan origin (lateral offsets are measured
 * relative to it along the lane reference); the context persists across closed-loop ticks.
 */
export function createStrategyContext(worldState, strategy, options = {}) {
  const ego = worldState.ego;
  const road = worldState.road;
  const refHeading = options.refHeading ?? road.referenceHeading ?? ego.heading;
  const grip = clamp(worldState.surface?.gripFactor ?? ego.gripFactor ?? 1, 0.3, 1.2);
  const curbMarginM = 1.18 + 0.90 * Math.max(0, 1 - Math.min(1, grip));
  const leftClamp = road.known ? Math.max(0.35, road.leftMarginM - curbMarginM) : 6.5;
  const rightClamp = road.known ? Math.max(0.35, road.rightMarginM - curbMarginM) : 6.5;
  const clampTarget = (v) => clamp(v, -rightClamp, leftClamp);
  const requested1 = fin(strategy.lateralOffsetM);
  const requested2 = isNum(strategy.secondOffsetM) ? strategy.secondOffsetM : null;
  const target1 = clampTarget(requested1);
  const target2 = requested2 === null ? null : clampTarget(requested2);
  const clampLoss = Math.abs(requested1) > 0.2 ? sat01(1 - Math.abs(target1) / Math.abs(requested1)) : 0;
  const humanSteerRad = clamp(fin(worldState.humanIntent?.steerNorm, ego.steer), -1, 1) * ego.maxSteerRad;
  const params = options.params ?? {};
  const ctx = {
    startX: ego.x,
    startZ: ego.z,
    refHeading,
    refSin: Math.sin(refHeading),
    refCos: Math.cos(refHeading),
    v0: ego.speed,
    normSteer: clamp(ego.steer, -1, 1),
    aMax: ego.maxBrakeMps2,
    spec: ego.spec,
    targets: [target1, target2],
    clampLoss,
    capturedM: undefined,
    holdM: undefined,
    gripNow: ego.spec.tireGripMps2 * grip,
    urgentFront: (worldState.hazards?.frontTtcS ?? 99) < 1.75 || Boolean(worldState.hazards?.cutInThreat),
    rearMatchSpeedMps:
      (worldState.hazards?.rearLaneClosingMps ?? 0) > 1.2 && (worldState.hazards?.frontTtcS ?? 99) > 2.1
        ? Math.min(ego.maxSpeedMps ?? 24, ego.speed + (worldState.hazards?.rearLaneClosingMps ?? 0) + 1.2)
        : 0,
    brakeScale: fin(params.brakeScale, 1),
    steerScale: fin(params.steerScale, 1),
    reverseSign: freerSide(worldState),
    humanSteerRad,
    humanBrake: fin(worldState.humanIntent?.brake),
    humanThrottle: fin(worldState.humanIntent?.throttle),
    timeOffsetS: fin(options.timeOffsetS),
    steerSaturatedSteps: 0,
    cmdDrive: { steer: 0, targetSpeed: 0, gear: 1, stageIndex: 0, coasting: false, reason: "stage1-immediate", brake: 0, surface: null },
    cmdBrake: { steer: 0, targetSpeed: 0, gear: 1, stageIndex: 0, coasting: false, reason: "stage1-immediate", brake: 0, surface: null, decelerationMps2: 1 },
    seq: null,
  };
  if (strategy.family === SEQUENCE_FAMILY) {
    const subs = strategy.segments.map((seg) =>
      createStrategyContext(worldState, seg.strategy, { params: seg.params, refHeading, timeOffsetS: 0 }),
    );
    for (const sub of subs) if (sub.clampLoss > ctx.clampLoss) ctx.clampLoss = sub.clampLoss;
    ctx.seq = { active: -1, subs };
  }
  return ctx;
}

function freerSide(worldState) {
  const byId = Object.create(null);
  for (const c of worldState.corridors ?? []) byId[c.id] = c;
  const left = Math.max(byId.HARD_LEFT?.freeDistanceM ?? 0, byId.MID_LEFT?.freeDistanceM ?? 0, byId.SLIGHT_LEFT?.freeDistanceM ?? 0);
  const right = Math.max(byId.HARD_RIGHT?.freeDistanceM ?? 0, byId.MID_RIGHT?.freeDistanceM ?? 0, byId.SLIGHT_RIGHT?.freeDistanceM ?? 0);
  if (Math.abs(left - right) > 1e-6) return left > right ? 1 : -1;
  return (worldState.road?.lateralOffsetM ?? 0) <= 0 ? 1 : -1;
}

/**
 * Closed-loop stage command for a strategy. Returns a reusable command object
 * { steer (rad), targetSpeed, decelerationMps2?, gear, stageIndex, reason }.
 */
export function computeEmergencyStrategyCommand(strategy, ctx, probe, dt, tPlanS) {
  if (strategy.family === SEQUENCE_FAMILY) return computeSequenceCommand(strategy, ctx, probe, dt, tPlanS);
  const t = tPlanS + ctx.timeOffsetS;
  const stage = stageIndexAt(t);
  const phase = stage === 0 ? strategy.phase1 : stage === 1 ? strategy.phase2 : strategy.phase3;
  const spec = ctx.spec;
  const maxSteer = spec.maxSteer;
  const v = probe.speed;
  const dx = probe.x - ctx.startX, dz = probe.z - ctx.startZ;
  const shift = dx * ctx.refCos - dz * ctx.refSin;
  const headErr = angleDelta(probe.heading, ctx.refHeading);
  const defaultReason = stage === 0 ? "stage1-immediate" : stage === 1 ? "stage2-capture" : "stage3-stabilize";
  const mode = phase.mode ?? "primary";
  const family = strategy.family;
  const aMax = ctx.aMax;
  const brakeRate = (b) => clamp(b * ctx.brakeScale * aMax, 0.4, Math.min(aMax, spec.braking));

  // Human-continue: hold the driver's steering and speed intent (risk of not intervening).
  if (family === "human-continue") {
    const steerRad = clamp(ctx.humanSteerRad, -maxSteer, maxSteer);
    ctx.normSteer = stepProgressivePursuitSteer(ctx.normSteer, steerRad / maxSteer, v, dt);
    if (ctx.humanBrake > 0.05) {
      const cmd = ctx.cmdBrake;
      cmd.stageIndex = stage;
      cmd.coasting = false;
      cmd.reason = defaultReason;
      cmd.steer = ctx.normSteer * maxSteer;
      cmd.gear = 1;
      cmd.targetSpeed = 0;
      cmd.decelerationMps2 = brakeRate(ctx.humanBrake);
      cmd.brake = clamp(cmd.decelerationMps2 / Math.max(spec.braking, 1), 0, 1);
      return cmd;
    }
    const cmd = ctx.cmdDrive;
    cmd.stageIndex = stage;
    cmd.coasting = false;
    cmd.reason = defaultReason;
    cmd.steer = ctx.normSteer * maxSteer;
    cmd.gear = 1;
    cmd.brake = 0;
    cmd.targetSpeed = ctx.humanThrottle > 0.05 ? Math.min(probe.maxSpeed, v + 1.5 + 3 * ctx.humanThrottle) : v;
    return cmd;
  }

  // Reactive baselines: constant steer + brake demand for the whole horizon (no stabilization).
  if (family === "reactive") {
    const u = clamp(phase.steerBias, -1, 1);
    ctx.normSteer = stepProgressivePursuitSteer(ctx.normSteer, u, v, dt);
    const cmd = ctx.cmdBrake;
    cmd.stageIndex = stage;
    cmd.coasting = false;
    cmd.reason = "reactive-hold";
    cmd.steer = ctx.normSteer * maxSteer;
    cmd.gear = 1;
    cmd.targetSpeed = 0;
    cmd.decelerationMps2 = brakeRate(phase.brake);
    cmd.brake = clamp(cmd.decelerationMps2 / Math.max(spec.braking, 1), 0, 1);
    return cmd;
  }

  // Reverse pocket extraction: stop, reverse with lock toward the freer side, then drive out.
  if (family === "reverse") {
    const revSpeed = Math.min(spec.reverseSpeed, 3.2);
    if (stage <= 1) {
      if (v > 0.35) {
        ctx.normSteer = stepProgressivePursuitSteer(ctx.normSteer, 0, v, dt);
        const cmd = ctx.cmdBrake;
        cmd.stageIndex = stage;
        cmd.coasting = false;
        cmd.reason = defaultReason;
        cmd.gear = -1;
        cmd.targetSpeed = 0;
        cmd.decelerationMps2 = Math.min(aMax, spec.braking);
        cmd.brake = clamp(cmd.decelerationMps2 / Math.max(spec.braking, 1), 0, 1);
        cmd.steer = ctx.normSteer * maxSteer;
        return cmd;
      }
      const factor = stage === 0 ? clamp(phase.throttle, 0.3, 1) : Math.abs(phase.speedFactor ?? 0.65);
      ctx.normSteer = stepProgressivePursuitSteer(ctx.normSteer, -ctx.reverseSign * 0.62, v, dt);
      const cmd = ctx.cmdDrive;
      cmd.stageIndex = stage;
      cmd.coasting = false;
      cmd.reason = defaultReason;
      cmd.gear = -1;
      cmd.brake = 0;
      cmd.targetSpeed = -revSpeed * factor;
      cmd.steer = ctx.normSteer * maxSteer;
      return cmd;
    }
    ctx.normSteer = stepProgressivePursuitSteer(ctx.normSteer, ctx.reverseSign * 0.4, v, dt);
    const cmd = ctx.cmdDrive;
    cmd.stageIndex = stage;
    cmd.coasting = false;
    cmd.reason = defaultReason;
    cmd.gear = 1;
    cmd.brake = 0;
    cmd.targetSpeed = clamp(0.5 * 8, 2.5, 5);
    cmd.steer = ctx.normSteer * maxSteer;
    return cmd;
  }

  // ---- lateral target ----------------------------------------------------------------------
  const [t1, t2] = ctx.targets;
  const lateralFamily = Math.abs(fin(strategy.lateralOffsetM)) > 0.2;
  if (stage >= 1 && ctx.holdM === undefined) ctx.holdM = shift;
  const baseAggr = clamp(0.35 + 0.75 * Math.abs(strategy.phase1.steerBias ?? 0) * ctx.steerScale, 0.5, 0.95);
  let target = null;
  let aggr = baseAggr;
  let tau = 0.22;
  if (stage === 0) {
    // Non-lateral families hold the lateral position but still align the heading to the lane, so a
    // replan issued mid-maneuver (yawed ego) does not keep drifting along the old heading.
    target = lateralFamily ? (family === "staged" ? t1 * 0.1 : t1) : shift;
  } else if (stage === 1) {
    aggr = Math.max(0.5, 0.85 * baseAggr);
    switch (mode) {
      case "capture-stabilize":
        target = lateralFamily ? t1 : ctx.holdM;
        break;
      case "delayed-capture-left":
      case "delayed-capture-right":
        target = t1;
        break;
      case "chicane-counter":
        target = t2 ?? t1;
        break;
      case "full-stop":
        target = null;
        break;
      default:
        target = ctx.holdM; // align-lane / calm-hold: keep the lateral position, align heading
    }
  } else {
    aggr = Math.max(0.45, 0.7 * baseAggr);
    tau = 0.28;
    if (mode === "full-stop") target = null;
    else if (family === "chicane") target = t2 ?? t1;
    else target = lateralFamily ? t1 : ctx.holdM;
  }
  const boostUrgentLateral = Boolean(ctx.urgentFront) && lateralFamily && stage <= 1;
  if (boostUrgentLateral) {
    aggr = Math.min(0.98, aggr * 1.18);
    tau = 0.16;
  }
  let desired;
  if (target === null) {
    const vv = Math.max(v, 2.5);
    const omega = clamp(-headErr / 0.5, -0.3, 0.3);
    desired = Math.atan((omega * spec.wheelbase) / vv) / maxSteer;
  } else {
    desired = cascadedLateralSteer(ctx, target, shift, headErr, v, aggr, tau);
  }
  const baseSteerLimit = boostUrgentLateral ? 0.96 : 0.86;
  const steerLimit =
    v > 25
      ? Math.min(baseSteerLimit, Math.max(0.06, Math.atan((0.86 * ctx.gripNow * spec.wheelbase) / (v * v)) / maxSteer))
      : baseSteerLimit;
  desired = clamp(desired, -steerLimit, steerLimit);
  ctx.normSteer = stepProgressivePursuitSteer(ctx.normSteer, desired, v, dt);
  if (Math.abs(ctx.normSteer) >= 0.95) ctx.steerSaturatedSteps++;
  const outSteer = ctx.normSteer * maxSteer;

  // ---- speed ---------------------------------------------------------------------------------
  const calmFloor = Math.min(ctx.v0, 4.5);
  const stopMode = mode === "full-stop";
  let vT;
  let decel = 0;
  if (stage === 0) {
    if (phase.brake > 0.05) {
      vT = 0;
      decel = brakeRate(phase.brake);
    } else {
      vT = ctx.v0 * holdFactor(phase.throttle);
    }
  } else {
    vT = stopMode ? 0 : Math.max(calmFloor, ctx.v0 * fin(phase.speedFactor, 1));
    if (stopMode) decel = brakeRate(Math.max(0.85, phase.brake));
    else if (phase.brake > 0.05) decel = brakeRate(phase.brake);
  }
  const allowAccel =
    family === "maintain" ||
    family === "lateral-escape" ||
    family === "evade" ||
    family === "chicane" ||
    family === "staged" ||
    (family === "combined" && stage === 2);
  if (!stopMode && allowAccel && (ctx.rearMatchSpeedMps ?? 0) > vT && (stage >= 1 || family === "maintain")) {
    vT = ctx.rearMatchSpeedMps;
    decel = 0;
  }
  if (v > vT + 0.25) {
    const reqDecel = Math.min(decel > 0 ? decel : Math.min(1.8, spec.braking), spec.braking);
    const cmd = ctx.cmdBrake;
    cmd.stageIndex = stage;
    cmd.coasting = false;
    cmd.reason = defaultReason;
    cmd.steer = outSteer;
    cmd.gear = 1;
    cmd.targetSpeed = Math.max(vT, v - reqDecel * dt);
    cmd.decelerationMps2 = reqDecel;
    cmd.brake = clamp(reqDecel / Math.max(spec.braking, 1), 0, 1);
    return cmd;
  }
  const cmd = ctx.cmdDrive;
  cmd.stageIndex = stage;
  cmd.coasting = false;
  cmd.reason = defaultReason;
  cmd.steer = outSteer;
  cmd.gear = 1;
  cmd.brake = 0;
  cmd.targetSpeed = allowAccel && v < vT - 0.25 ? Math.min(vT, probe.maxSpeed) : v;
  return cmd;
}

// ----------------------------------------------------------------------------------------------
// Ego rollout on the real plant
// ----------------------------------------------------------------------------------------------

const _surfaceScratch = {};
const _constSurface = { surfaceKind: "custom", gripMultiplier: 1, gradeSin: 0, rollingDragMps2: 0, hydroDragCoeff: 0 };

function createProbe(worldState) {
  const e = worldState.ego;
  const probe = {
    x: e.x,
    z: e.z,
    heading: e.heading,
    speed: e.speed,
    steer: e.steerRad,
    maxSpeed: e.maxSpeedMps,
    spec: e.spec,
    type: "vehicle",
    width: e.width,
    length: e.length,
    ...(e.isMicrobus ? { vehicleModel: KING_LONG_MICROBUS_ID } : {}),
  };
  seedVehicleMotion(probe);
  return probe;
}

/**
 * Integrate the strategy on the real vehicle plant for `H` steps of `dt` seconds. Returns an
 * ego trajectory (createEgoTrajectory layout) plus per-step steer/yaw/stage/grip records.
 */
export function rolloutEgoStrategy(worldState, strategy, options = {}) {
  const H = options.horizonSteps ?? Math.round((options.horizonS ?? DEFAULT_HORIZON_S) / (options.dt ?? DEFAULT_STEP_DT));
  const dt = options.dt ?? DEFAULT_STEP_DT;
  const ctx = options.ctx ?? createStrategyContext(worldState, strategy, options);
  const probe = createProbe(worldState);
  const ego = createEgoTrajectory(H, dt, worldState.ego);
  const steer = new Float64Array(H + 1);
  const yaw = new Float64Array(H + 1);
  const grip = new Float64Array(H + 1);
  const stage = new Uint8Array(H + 1);
  const rawTerrain = worldState.map?.terrain ?? null;
  const terrain = rawTerrain && worldState.surface?.flatDryAhead !== true ? rawTerrain : null;
  const gripOverride = worldState.surface?.gripFactor ?? 1;
  ego.x[0] = probe.x;
  ego.z[0] = probe.z;
  ego.heading[0] = probe.heading;
  ego.sin[0] = Math.sin(probe.heading);
  ego.cos[0] = Math.cos(probe.heading);
  ego.speed[0] = probe.speed;
  ego.accel[0] = worldState.ego.accelMps2 ?? 0;
  steer[0] = probe.steer;
  yaw[0] = worldState.ego.yawRateRadS ?? 0;
  grip[0] = worldState.surface?.gripFactor ?? 1;
  stage[0] = stageIndexAt(ctx.timeOffsetS);
  let steerReversals = 0;
  let lastSteerSign = 0;
  let cachedGm = gripOverride;
  for (let k = 1; k <= H; k++) {
    const cmd = computeEmergencyStrategyCommand(strategy, ctx, probe, dt, (k - 1) * dt);
    let gm = 1;
    if (terrain) {
      if ((k & 1) === 1) {
        sampleCitySurface(terrain, probe.x, probe.z, probe.heading, _surfaceScratch);
        cachedGm = _surfaceScratch.gripMultiplier;
      }
      cmd.surface = _surfaceScratch;
      gm = cachedGm;
    } else if (gripOverride < 0.999) {
      _constSurface.gripMultiplier = gripOverride;
      cmd.surface = _constSurface;
      gm = gripOverride;
    } else {
      cmd.surface = null;
    }
    const prevSpeed = probe.speed;
    const prevHeading = probe.heading;
    integrateVehicle(probe, cmd, dt, probe);
    ctx.gripNow = ctx.spec.tireGripMps2 * clamp(gm, 0.3, 1.2);
    ego.x[k] = probe.x;
    ego.z[k] = probe.z;
    ego.heading[k] = probe.heading;
    ego.sin[k] = Math.sin(probe.heading);
    ego.cos[k] = Math.cos(probe.heading);
    ego.speed[k] = probe.speed;
    ego.accel[k] = (probe.speed - prevSpeed) / dt;
    steer[k] = probe.steer;
    yaw[k] = angleDelta(probe.heading, prevHeading) / dt;
    grip[k] = gm;
    stage[k] = cmd.stageIndex;
    const s = Math.abs(probe.steer) > 0.08 ? Math.sign(probe.steer) : 0;
    if (s !== 0) {
      if (lastSteerSign !== 0 && s !== lastSteerSign) steerReversals++;
      lastSteerSign = s;
    }
  }
  return { ego, steer, yaw, grip, stage, ctx, steerReversals, H, dt, strategy };
}

// ----------------------------------------------------------------------------------------------
// Risk evaluation of an ego rollout against predicted futures
// ----------------------------------------------------------------------------------------------

/**
 * Criticality weights of the risk dimensions. Pair dimensions (front/rear/lateral/vru/heavy) are
 * combined per participant (max, no triple counting of one object) and then unioned across
 * participants; ego-only dimensions (boundary/stability/feasibility/uncertainty) are unioned on
 * top. `secondary` is a reporting/gating dimension already represented in the rear-pair risk.
 */
export const RISK_DIMENSION_WEIGHTS = Object.freeze({
  front: 0.95,
  rear: 0.9,
  lateral: 0.75,
  vru: 1.0,
  heavy: 0.95,
  boundary: 0.85,
  stability: 0.45,
  feasibility: 1.0,
  uncertainty: 0.3,
  secondary: 0.6,
});

const W = RISK_DIMENSION_WEIGHTS;
const _eb = { x: 0, z: 0, heading: 0, width: 1.85, length: 4.2 };
const _pb = { x: 0, z: 0, heading: 0, width: 1.9, length: 4.5 };
const _pd = { x: 0, z: 0, radius: 0.35 };

function assertLegalWorldState(worldState, options) {
  if (!worldState || !worldState.ego || !Array.isArray(worldState.participants)) {
    throw new TypeError("Emergency decision candidates require an EstimatedWorldState (see emergency-world-state.js)");
  }
  if (worldState.provenance === OBSERVATION_PROVENANCE.GROUND_TRUTH_ORACLE && options.allowGroundTruthOracle !== true) {
    throw new Error("Oracle world state requires { allowGroundTruthOracle: true } (offline training / oracle comparison only)");
  }
}

function resetPairResult(out) {
  out.minGap = Infinity;
  out.minGapStep = -1;
  out.role = "lateral";
  out.front = 0;
  out.rear = 0;
  out.lateral = 0;
  out.vru = 0;
  out.heavy = 0;
  out.pairRisk = 0;
  out.rearEvent = 0;
  out.rearNear = 0;
  out.extraNear = 0;
  out.sigmaAtMin = 0;
  out.contact = false;
  out.physicalOverlap = false;
  out.overlapStep = -1;
  out.contactStep = -1;
  out.contactRelSpeed = 0;
  out.contactRole = "";
  out.phantomImpactSpeed = 0;
  out.phantomSeverity = 0;
  return out;
}

function newPairResult() {
  return resetPairResult({});
}

const _pairPool = [];
function acquirePairResult(slot) {
  while (_pairPool.length <= slot) _pairPool.push(newPairResult());
  return resetPairResult(_pairPool[slot]);
}

function nearRisk(gap, gSafe, ped) {
  if (gap >= gSafe) return 0;
  if (gap <= 0) return 1;
  return sat01((gSafe - gap) / gSafe) ** (ped ? 1.2 : 1.5);
}

function evaluatePair(roll, tr, ped, heavy, out = newPairResult()) {
  const ego = roll.ego;
  const H = roll.H;
  _eb.width = ego.width;
  _eb.length = ego.length;
  _pb.width = tr.width;
  _pb.length = tr.length;
  const rEgo = Math.hypot(ego.width * 0.5, ego.length * 0.5);
  const pedRad = tr.radius || WORLD_MODEL_CONSTANTS.pedestrianRadiusM;
  const rPart = ped ? pedRad : Math.hypot(tr.width * 0.5, tr.length * 0.5);
  const rSum = rEgo + rPart;
  const roleThr = 0.45 * (ego.length + (ped ? 0 : tr.length));
  const egoSin = ego.sin;
  const egoCos = ego.cos;
  for (let k = 0; k <= H; k++) {
    const dx = tr.x[k] - ego.x[k];
    const dz = tr.z[k] - ego.z[k];
    const ev = ego.speed[k];
    const maxRelUpper = Math.abs(ev) + tr.speed[k];
    const gSafeUpper = ped
      ? VRU_SANCTUARY_M + 0.1 * Math.max(0, ev) + 0.85
      : (heavy ? 1.05 : 0.62) + 0.055 * maxRelUpper + 0.55;
    const checkNeed = (out.minGap < gSafeUpper ? gSafeUpper : out.minGap) + rSum + 0.05;
    if (checkNeed < 1e6 && dx * dx + dz * dz > checkNeed * checkNeed) continue;
    const eh = ego.heading[k];
    const sh = egoSin ? egoSin[k] : Math.sin(eh);
    const ch = egoCos ? egoCos[k] : Math.cos(eh);
    _eb.x = ego.x[k];
    _eb.z = ego.z[k];
    _eb.heading = eh;
    let gap;
    if (ped) {
      _pd.x = tr.x[k];
      _pd.z = tr.z[k];
      _pd.radius = pedRad;
      gap = pedestrianGapM(_eb, _pd);
    } else {
      _pb.x = tr.x[k];
      _pb.z = tr.z[k];
      _pb.heading = tr.heading[k];
      gap = obbSeparationGapM(_eb, _pb);
    }
    const relF = dx * sh + dz * ch;
    const relSpeed = Math.hypot(tr.vx[k] - sh * ev, tr.vz[k] - ch * ev);
    const sigma = tr.sigma[k];
    const role = ped ? "vru" : relF > roleThr ? "front" : relF < -roleThr ? "rear" : "lateral";
    const partMoving = !ped && tr.speed[k] > 0.35;
    // Bounded uncertainty inflation of the gap (perception uncertainty makes near-misses riskier).
    const gapEff = gap - Math.min(ped ? 0.8 : 0.5, (ped ? 0.8 : 0.5) * sigma);
    const gSafe = ped
      ? VRU_SANCTUARY_M + 0.1 * Math.max(0, ev)
      : role !== "rear" && partMoving
        ? (heavy ? 1.05 : 0.62) + 0.055 * relSpeed
        : (heavy ? 0.9 : 0.5) + 0.05 * relSpeed;
    const nearRaw = nearRisk(gap, gSafe, ped);
    const nearEff = nearRisk(gapEff, gSafe, ped);
    if (nearEff - nearRaw > out.extraNear) out.extraNear = nearEff - nearRaw;
    const contact = gap <= (ped ? 0.12 : 0.16);
    if (gap <= (ped ? 0.04 : 0.02)) {
      if (!out.physicalOverlap) out.overlapStep = k;
      out.physicalOverlap = true;
    }
    let evSev = 0;
    if (contact) {
      evSev = (ped ? 1 : 0.7 + 0.3 * sat01(relSpeed / 10)) * (1 - 0.3 * (k / Math.max(1, H)));
      if (!out.contact) {
        out.contact = true;
        out.contactStep = k;
        out.contactRelSpeed = relSpeed;
        out.contactRole = role;
      }
    }
    const val = Math.max(evSev, 0.6 * nearEff);
    if (val > out[role]) out[role] = val;
    if (heavy && val > out.heavy) out.heavy = val;
    if (role === "rear") {
      if (evSev > out.rearEvent) out.rearEvent = evSev;
      if (nearEff > out.rearNear) out.rearNear = nearEff;
    }
    if (gap < out.minGap) {
      out.minGap = gap;
      out.minGapStep = k;
      out.role = role;
      out.sigmaAtMin = sigma;
    }
  }
  out.pairRisk = Math.max(W.front * out.front, W.rear * out.rear, W.lateral * out.lateral, W.vru * out.vru, W.heavy * out.heavy);
  return out;
}

/** Closed-form contingency evaluation of a phantom emerging from an occluded zone. */
function evaluatePhantom(roll, phantom, worldState, out = newPairResult()) {
  const ego = roll.ego;
  const H = roll.H;
  const ped = phantom.kind === "pedestrian";
  const ax = phantom.x[0], az = phantom.z[0];
  const kE = phantom.emergeStep;
  const wx = phantom.vx[Math.min(H, Math.max(kE, 0))], wz = phantom.vz[Math.min(H, Math.max(kE, 0))];
  const tReact = WORLD_MODEL_CONSTANTS.occlusionContingencyReactionS;
  const radius = ped ? WORLD_MODEL_CONSTANTS.pedestrianRadiusM : 0.95;
  let worst = 0;
  let worstImpact = 0;
  let minMargin = Infinity;
  const egoSin = ego.sin;
  const egoCos = ego.cos;
  for (let ke = 0; ke <= H; ke += 2) {
    const eh = ego.heading[ke];
    const sh = egoSin ? egoSin[ke] : Math.sin(eh);
    const ch = egoCos ? egoCos[ke] : Math.cos(eh);
    const dxA = ax - ego.x[ke], dzA = az - ego.z[ke];
    const fwd = dxA * sh + dzA * ch;
    const lat = dxA * ch - dzA * sh;
    const dAhead = fwd - ego.length * 0.5;
    if (dAhead < -0.5 || dAhead > 70) continue;
    const v = Math.max(0, ego.speed[ke]);
    const wLat = wx * ch - wz * sh;
    const half = ego.width * 0.5 + radius + 0.15;
    let tEnter, tLeave;
    if (Math.abs(wLat) < 0.05) {
      if (Math.abs(lat) > half) continue;
      tEnter = 0;
      tLeave = 8;
    } else {
      const t1 = (-half - lat) / wLat, t2 = (half - lat) / wLat;
      tEnter = Math.max(0, Math.min(t1, t2));
      tLeave = Math.max(t1, t2);
      if (tLeave < 0) continue;
    }
    const aEff = Math.max(2.5, 0.85 * worldState.ego.maxBrakeMps2 * (roll.grip[ke] || 1));
    const d0 = Math.max(0, dAhead);
    let tArrB = Infinity, vImpB = 0;
    if (v * tReact >= d0) {
      tArrB = v > 0.1 ? d0 / v : Infinity;
      vImpB = v;
    } else {
      const rem = d0 - v * tReact;
      const disc = v * v - 2 * aEff * rem;
      if (disc > 0) {
        tArrB = tReact + (v - Math.sqrt(disc)) / aEff;
        vImpB = Math.sqrt(disc);
      }
    }
    const tArrM = v > 0.1 ? d0 / v : Infinity;
    // Severity grows continuously with the impact speed so that slowing down is rewarded.
    const sev = (vImp) => (ped ? 0.1 + 0.9 * sat01(vImp / 11) ** 1.4 : 0.1 + 0.9 * sat01(vImp / 14) ** 1.4);
    const hitB = isNum(tArrB) && tArrB >= tEnter - 0.25 && tArrB <= tLeave + 0.4;
    const hitM = isNum(tArrM) && tArrM >= tEnter - 0.25 && tArrM <= tLeave + 0.4;
    const sevB = hitB ? sev(vImpB) : 0;
    const sevM = hitM ? sev(v) : 0;
    const best = Math.min(sevB, sevM);
    if (best > worst) {
      worst = best;
      worstImpact = best === sevB ? vImpB : v;
    }
    const margin = d0 - (v * tReact + (v * v) / (2 * aEff));
    if (Math.abs(lat) <= half + 3 && margin < minMargin) minMargin = margin;
  }
  if (ped) out.vru = worst;
  else out.front = worst;
  out.pairRisk = ped ? W.vru * worst : W.front * worst;
  out.phantomImpactSpeed = worstImpact;
  out.minGap = isNum(minMargin) ? minMargin : Infinity;
  out.phantomSeverity = worst;
  return out;
}

const _nearRollStatics = [];

function evaluateStaticsAndRoad(roll, worldState) {
  const ego = roll.ego;
  const H = roll.H;
  const statics = worldState.map?.statics ?? worldState.staticObstacles ?? [];
  const roads = worldState.map?.roads ?? [];
  const halfDiag = Math.hypot(ego.width * 0.5, ego.length * 0.5);
  _eb.width = ego.width;
  _eb.length = ego.length;
  let minStaticGap = Infinity;
  let staticImpact = false;
  let nearStatic = 0;
  let offRoadSteps = 0;
  let nearCurbSteps = 0;
  _nearRollStatics.length = 0;
  if (statics.length > 0) {
    let rMinX = ego.x[0], rMaxX = ego.x[0], rMinZ = ego.z[0], rMaxZ = ego.z[0];
    for (let k = 1; k <= H; k++) {
      const x = ego.x[k], z = ego.z[k];
      if (x < rMinX) rMinX = x;
      else if (x > rMaxX) rMaxX = x;
      if (z < rMinZ) rMinZ = z;
      else if (z > rMaxZ) rMaxZ = z;
    }
    for (let i = 0; i < statics.length; i++) {
      const st = statics[i];
      const reach = halfDiag + (st.halfExtent ?? 4) + 4.5;
      if (st.x < rMinX - reach || st.x > rMaxX + reach || st.z < rMinZ - reach || st.z > rMaxZ + reach) continue;
      _nearRollStatics.push(st);
    }
  }
  const nNearStatics = _nearRollStatics.length;
  const hasRoads = roads.length > 0;
  for (let k = 0; k <= H; k++) {
    _eb.x = ego.x[k];
    _eb.z = ego.z[k];
    _eb.heading = ego.heading[k];
    for (let i = 0; i < nNearStatics; i++) {
      const st = _nearRollStatics[i];
      const reach = halfDiag + (st.halfExtent ?? 4) + 4.5;
      if (Math.abs(st.x - _eb.x) > reach || Math.abs(st.z - _eb.z) > reach) continue;
      const gap = obbSeparationGapM(_eb, st);
      if (gap < minStaticGap) minStaticGap = gap;
      if (gap <= 0.02) staticImpact = true;
      const gSafe = 0.5 + 0.1 * Math.max(0, ego.speed[k]);
      const near = nearRisk(gap, gSafe, false);
      if (near > nearStatic) nearStatic = near;
    }
    if (hasRoads && !bodyOnRoad(_eb, roads, 0.45)) {
      if (!bodyOnRoad(_eb, roads, 0.05)) offRoadSteps++;
      else nearCurbSteps++;
    }
  }
  _nearRollStatics.length = 0;
  return { minStaticGap, staticImpact, nearStatic, offRoadSteps, nearCurbSteps };
}

function cvarOf(values, weights, alpha) {
  const n = values.length;
  const idx = Array.from({ length: n }, (_, i) => i).sort((a, b) => values[b] - values[a]);
  let remaining = Math.max(1e-9, 1 - alpha);
  let acc = 0;
  for (let k = 0; k < n && remaining > 1e-12; k++) {
    const i = idx[k];
    const take = Math.min(weights[i], remaining);
    acc += take * values[i];
    remaining -= take;
  }
  return acc / Math.max(1e-9, 1 - alpha - remaining);
}

function cumulativeFromRisks(pairKeep, E, recovery) {
  let keep = pairKeep;
  keep *= 1 - W.boundary * sat01(E.boundary);
  keep *= 1 - W.stability * sat01(E.stability);
  keep *= 1 - W.feasibility * sat01(E.feasibility);
  keep *= 1 - W.uncertainty * sat01(E.uncertainty);
  const r = 1 - keep;
  return sat01(r + 0.12 * (1 - sat01(recovery)) * (1 - r));
}

function participantMass(p) {
  if (p.isVru) return PED_MASS_KG;
  if (p.isHeavy) return PETROLEUM_TANKER_SPEC.massKg;
  return p.kind === "police" ? POLICE_MASS_KG : CAR_MASS_KG;
}

function stopDistance(v, aMax) {
  const s = Math.max(0, v);
  return (s * s) / (2 * Math.max(2, aMax)) + s * 0.5;
}

/**
 * Multi-step consequence evaluation of one recovery strategy.
 *
 * Simulates the ego for `horizonS` (default 2.40 s, 48 steps of 0.05 s) over 3 causal stages on
 * the real plant (friction-limited by sampleCitySurface), predicts surrounding participants with
 * the chosen world model (reacting to this very ego trajectory), and scores 11 risk dimensions.
 *
 * options: { predictor: "deterministic" | "probabilistic" | "learned", residualModel, horizonS, dt,
 *   escapeAvailable, includeTrajectory, includePrediction, ctx, timeOffsetS, params,
 *   allowGroundTruthOracle }
 */
export function rolloutCandidateStrategy(worldState, strategyRef, options = {}) {
  const strategy = resolveStrategy(strategyRef);
  if (!strategy) throw new TypeError(`Unknown recovery strategy: ${String(strategyRef)}`);
  assertLegalWorldState(worldState, options);
  const dt = options.dt ?? DEFAULT_STEP_DT;
  const hz = worldState.hazards ?? {};
  const defaultHorizonS =
    worldState.ego.speed > 25 && (Boolean(hz.centerBlocked) || (hz.frontTtcS ?? 6) < 2.8)
      ? 2.8
      : DEFAULT_HORIZON_S;
  const H = Math.max(2, Math.round((options.horizonS ?? defaultHorizonS) / dt));
  const roll = rolloutEgoStrategy(worldState, strategy, { dt, horizonSteps: H, ctx: options.ctx, timeOffsetS: options.timeOffsetS, params: options.params });
  const ego = roll.ego;
  const predictorKind = options.predictor ?? "probabilistic";
  const predOptions = options.predictorOptions
    ? { pruneOffCorridor: true, ...options.predictorOptions }
    : { pruneOffCorridor: true };
  const pred =
    predictorKind === "deterministic"
      ? predictWorldDeterministicKinematic(worldState, ego, H, dt, predOptions)
      : predictWorldProbabilisticMultiMode(worldState, ego, H, dt, {
          ...predOptions,
          residualModel: predictorKind === "learned" ? options.residualModel ?? null : null,
        });
  const adjPassable = Boolean(
    worldState.corridors?.some(
      (c) =>
        (c.id === "SLIGHT_LEFT" || c.id === "MID_LEFT" || c.id === "SLIGHT_RIGHT" || c.id === "MID_RIGHT") &&
        c.passable,
    ),
  );
  const escapeAvailable = options.escapeAvailable ?? (Boolean(hz.hasLateralEscape) || adjPassable);

  // ---- pairwise results for every participant branch (zero-GC pooled pair records) -----------
  const nParts = pred.participants.length;
  const pairs = new Array(nParts);
  let pairSlot = 0;
  for (let i = 0; i < nParts; i++) {
    const part = pred.participants[i];
    const nBr = part.branches.length;
    const row = new Array(nBr);
    for (let b = 0; b < nBr; b++) {
      const br = part.branches[b];
      const slotOut = acquirePairResult(pairSlot++);
      row[b] = br.phantom ? evaluatePhantom(roll, br.phantom, worldState, slotOut) : evaluatePair(roll, br, part.isVru, part.isHeavy, slotOut);
    }
    pairs[i] = row;
  }

  // Scenario aggregation (nominal + single deviations)
  const nScen = pred.scenarios.length;
  const scenWeights = new Float64Array(nScen);
  const sFront = new Float64Array(nScen);
  const sRear = new Float64Array(nScen);
  const sLat = new Float64Array(nScen);
  const sVru = new Float64Array(nScen);
  const sHeavy = new Float64Array(nScen);
  const sRearEv = new Float64Array(nScen);
  const sRearNear = new Float64Array(nScen);
  const sPairKeep = new Float64Array(nScen);
  for (let s = 0; s < nScen; s++) {
    const sc = pred.scenarios[s];
    const pickIdx = sc.picks.length ? sc.picks[0][0] : -1;
    const pickBr = sc.picks.length ? sc.picks[0][1] : 0;
    let dFront = 0, dRear = 0, dLat = 0, dVru = 0, dHeavy = 0, dRearEv = 0, dRearNear = 0, keep = 1;
    for (let i = 0; i < nParts; i++) {
      const r = pairs[i][i === pickIdx ? pickBr : 0];
      if (r.front > dFront) dFront = r.front;
      if (r.rear > dRear) dRear = r.rear;
      if (r.lateral > dLat) dLat = r.lateral;
      if (r.vru > dVru) dVru = r.vru;
      if (r.heavy > dHeavy) dHeavy = r.heavy;
      if (r.rearEvent > dRearEv) dRearEv = r.rearEvent;
      if (r.rearNear > dRearNear) dRearNear = r.rearNear;
      keep *= 1 - sat01(r.pairRisk);
    }
    sFront[s] = dFront;
    sRear[s] = dRear;
    sLat[s] = dLat;
    sVru[s] = dVru;
    sHeavy[s] = dHeavy;
    sRearEv[s] = dRearEv;
    sRearNear[s] = dRearNear;
    sPairKeep[s] = keep;
    scenWeights[s] = sc.weight;
  }

  // ---- ego-only dimensions ---------------------------------------------------------------------
  const road = evaluateStaticsAndRoad(roll, worldState);
  const v0 = worldState.ego.speed;
  const refSin = roll.ctx.refSin, refCos = roll.ctx.refCos;
  const endDx = ego.x[H] - roll.ctx.startX, endDz = ego.z[H] - roll.ctx.startZ;
  const lateralShiftM = endDx * refCos - endDz * refSin;
  const forwardProgressM = endDx * refSin + endDz * refCos;
  const endHeadErr = angleDelta(ego.heading[H], roll.ctx.refHeading);
  const endYaw = roll.yaw[H];
  const endSpeed = ego.speed[H];
  let minAccel = 0;
  let maxUtil = 0;
  let maxLatAccel = 0;
  const gripLimit = worldState.ego.spec.tireGripMps2;
  for (let k = 1; k <= H; k++) {
    if (ego.accel[k] < minAccel) minAccel = ego.accel[k];
    const lat = Math.abs(ego.speed[k] * roll.yaw[k]);
    if (lat > maxLatAccel) maxLatAccel = lat;
    const util = lat / Math.max(1, gripLimit * (roll.grip[k] || 1));
    if (util > maxUtil) maxUtil = util;
  }
  const stability = sat01(
    0.5 * sat01((maxUtil - 0.85) / 0.15) +
      0.2 * sat01(Math.abs(endHeadErr) / 0.4) +
      0.15 * sat01(Math.max(0, roll.steerReversals - 2) / 4) +
      0.15 * sat01(Math.abs(endYaw) / 0.4),
  );
  const boundaryRoad = road.offRoadSteps > 0 ? sat01(0.5 + 0.1 * road.offRoadSteps) : 0.25 * sat01(road.nearCurbSteps / 10);
  const boundary = Math.max(boundaryRoad, road.staticImpact ? 1 : 0.9 * road.nearStatic);

  let feasibility = 0;
  const feasReasons = [];
  if (strategy.family === "reverse") {
    if (v0 > 4.2) { feasibility = 1; feasReasons.push("reverse-above-speed-limit"); }
    if (hz.forbidReverse) { feasibility = 1; feasReasons.push("reverse-forbidden-closing-rear-traffic"); }
    const centerFree = worldState.corridors?.find((c) => c.id === "CENTER")?.freeDistanceM ?? 99;
    if (!(hz.allForwardSealed || centerFree < 9)) { feasibility = 1; feasReasons.push("reverse-requires-sealed-forward-corridor"); }
  } else if (sequenceHasFamily(strategy, "reverse")) {
    // A reverse segment is judged at the speed the program predicts when that segment starts.
    for (const seg of strategy.segments) {
      if (seg.strategy.family !== "reverse") continue;
      const kStart = Math.min(H, Math.max(0, Math.round(seg.startS / dt)));
      if (ego.speed[kStart] > 4.2) { feasibility = 1; feasReasons.push("reverse-above-speed-limit"); }
    }
    if (hz.forbidReverse) { feasibility = 1; feasReasons.push("reverse-forbidden-closing-rear-traffic"); }
    const centerFree = worldState.corridors?.find((c) => c.id === "CENTER")?.freeDistanceM ?? 99;
    if (!(hz.allForwardSealed || centerFree < 9)) { feasibility = 1; feasReasons.push("reverse-requires-sealed-forward-corridor"); }
  }
  if (roll.ctx.clampLoss > 0.62) {
    feasibility = 1;
    feasReasons.push("lateral-target-clamped-by-road-margin");
  } else if (roll.ctx.clampLoss > 0.35) {
    feasibility = Math.max(feasibility, 0.8 * roll.ctx.clampLoss);
    feasReasons.push("lateral-target-clamped-by-road-margin");
  }
  feasibility = Math.max(feasibility, 0.5 * sat01(roll.ctx.steerSaturatedSteps / H));

  // Tail state (nominal scenario) for recovery quality and RL value bootstrapping
  const tail = tailState(pred, roll, worldState);
  const aMax = worldState.ego.maxBrakeMps2;
  const marginEnd = worldState.road.known ? Math.min(worldState.road.leftMarginM - lateralShiftM, worldState.road.rightMarginM + lateralShiftM) : 3;
  const lastFamily = lastSegmentFamily(strategy);
  const stopFamily = lastFamily === "brake" || lastFamily === "minimum-risk" || lastFamily === "reactive";
  const speedScore = endSpeed >= 4.5 || endSpeed >= 0.45 * v0 || stopFamily ? 1 : 0.6;
  const tailClear = tail.frontGapM === null ? 1 : sat01(tail.frontGapM / (stopDistance(endSpeed, aMax) + 3));
  const recoveryQuality = road.offRoadSteps > MAX_OFFROAD_STEPS
    ? 0
    : sat01(
        0.3 * (1 - sat01(Math.abs(endHeadErr) / 0.35)) +
          0.2 * (1 - sat01(Math.abs(endYaw) / 0.35)) +
          0.2 * sat01(marginEnd / 1.5) +
          0.15 * speedScore +
          0.15 * tailClear,
      );

  // Perception-uncertainty exposure
  let extraNear = 0;
  let minGapAny = Infinity;
  for (let i = 0; i < pairs.length; i++) {
    // Perception-uncertainty exposure is about the nominal estimate; behavioural alternatives
    // (cut-in, phantom) are separate scenarios and must not leak into every scenario.
    if (pairs[i][0].extraNear > extraNear) extraNear = pairs[i][0].extraNear;
    if (pairs[i][0].minGap < minGapAny) minGapAny = pairs[i][0].minGap;
  }
  const exposure = sat01((12 - minGapAny) / 12);
  const uncertainty = sat01(0.7 * extraNear + 0.3 * (worldState.sensorHealth?.overallUncertainty ?? 0) * exposure);
  const induced = minAccel <= -2.2 || Math.abs(lateralShiftM) > 1.2;
  const centerFreeM = worldState.corridors?.find((c) => c.id === "CENTER")?.freeDistanceM ?? 99;
  let rearApproachMps = hz.rearLaneClosingMps ?? 0;
  const egoSh = Math.sin(worldState.ego.heading), egoCh = Math.cos(worldState.ego.heading);
  for (const p of worldState.participants ?? []) {
    if (p.kind === "pedestrian" || p.relForwardM >= 0.2 || p.relForwardM < -42 || Math.abs(p.relRightM) > 1.65) continue;
    const closing = (p.vx ?? 0) * egoSh + (p.vz ?? 0) * egoCh - v0;
    if (closing > rearApproachMps) rearApproachMps = closing;
  }
  const hasSqueezeLead =
    (hz.frontTtcS ?? 99) < 3.8 ||
    (Boolean(hz.forbidHardBrake) && (Boolean(hz.centerBlocked) || Boolean(hz.cutInThreat) || centerFreeM < 62));
  const squeezeSightlineActive = rearApproachMps > 1.75 && hasSqueezeLead && escapeAvailable === true;
  const sightlineOcclusionPenalty =
    squeezeSightlineActive && (Math.abs(lateralShiftM) < 2.35 || strategy.family === "staged") ? 0.34 : 0;
  const hasNearForwardTrack = (worldState.participants ?? []).some(
    (p) => (p.relForwardM ?? 0) > 1.0 && (p.relForwardM ?? 99) < 39.5,
  );
  const longRangeUnverifiedQueue =
    v0 > 23.5
      ? Boolean(hz.centerBlocked) && centerFreeM < 96 && !hasNearForwardTrack
      : centerFreeM < 45 && v0 > 18.0 && !hasNearForwardTrack && rearApproachMps < 2.2;
  const unverifiedFlankQueuePenalty =
    longRangeUnverifiedQueue && Math.abs(lateralShiftM) > 1.4
      ? rearApproachMps < 2.2
        ? endSpeed > (v0 > 23.5 ? Math.min(v0 - 4.0, 26.0) : v0 - 3.5)
          ? 0.28
          : 0
        : v0 > 26.5 && endSpeed > v0 - 2.2
          ? 0.12
          : 0
      : 0;
  let postHorizonFrontalRisk = 0;
  if (v0 > 23.5 && tail.frontGapM !== null && tail.frontClosingMps > 4.0) {
    const reqTailGap = (tail.frontClosingMps * tail.frontClosingMps) / (2 * Math.max(2.5, aMax * 0.92));
    if (tail.frontGapM < reqTailGap * 0.92) {
      postHorizonFrontalRisk = 0.72 * sat01((reqTailGap - tail.frontGapM) / Math.max(8, reqTailGap));
    }
  }
  const extraHorizonPenalty = sightlineOcclusionPenalty + unverifiedFlankQueuePenalty + postHorizonFrontalRisk;

  // ---- per-scenario cumulative risk, CVaR --------------------------------------------------------
  const cumulative = new Float64Array(nScen);
  const expected = { front: 0, rear: 0, lateral: 0, vru: 0, heavy: 0, secondary: 0 };
  const worstDims = { front: 0, rear: 0, lateral: 0, vru: 0, heavy: 0, secondary: 0 };
  for (let s = 0; s < nScen; s++) {
    const dFront = Math.max(sFront[s], postHorizonFrontalRisk);
    const dRear = sRear[s];
    const dLat = sLat[s];
    const dVru = sVru[s];
    const dHeavy = sHeavy[s];
    const secondary = sat01((induced ? Math.max(sRearEv[s], 0.5 * sRearNear[s]) : 0) + sightlineOcclusionPenalty);
    cumulative[s] = sat01(
      cumulativeFromRisks(sPairKeep[s], { boundary, stability, feasibility, uncertainty }, recoveryQuality) +
        extraHorizonPenalty,
    );
    const w = scenWeights[s];
    expected.front += w * dFront;
    expected.rear += w * dRear;
    expected.lateral += w * dLat;
    expected.vru += w * dVru;
    expected.heavy += w * dHeavy;
    expected.secondary += w * secondary;
    if (dFront > worstDims.front) worstDims.front = dFront;
    if (dRear > worstDims.rear) worstDims.rear = dRear;
    if (dLat > worstDims.lateral) worstDims.lateral = dLat;
    if (dVru > worstDims.vru) worstDims.vru = dVru;
    if (dHeavy > worstDims.heavy) worstDims.heavy = dHeavy;
    if (secondary > worstDims.secondary) worstDims.secondary = secondary;
  }
  let cumulativeRisk = 0;
  for (let s = 0; s < nScen; s++) cumulativeRisk += scenWeights[s] * cumulative[s];
  // CVaR over the likely scenarios only: phantoms are adversarial contingencies handled by the
  // speed-margin gate and their (capped) expected-risk weight, not by the tail statistic.
  const cvarValues = [];
  const cvarWeights = [];
  for (let s = 0; s < nScen; s++) {
    if (pred.scenarios[s].phantom) continue;
    cvarValues.push(cumulative[s]);
    cvarWeights.push(scenWeights[s]);
  }
  const cvar90Risk = cvarOf(cvarValues, cvarWeights, 0.9);

  // ---- hard / soft gates -------------------------------------------------------------------------
  const hard = [];
  const soft = [];
  let vruMinGap = Infinity;
  let heavyMinGap = Infinity;
  let vehicleMinGap = Infinity;
  let nominalRearCollision = false;
  let nominalVehicleCollision = false;
  let nominalVruContact = false;
  let nominalHeavyContact = false;
  let nominalPhysicalOverlap = false;
  let phantomWorst = 0;
  let phantomViolation = false;
  const impacts = [];
  for (let i = 0; i < pred.participants.length; i++) {
    const part = pred.participants[i];
    for (let b = 0; b < part.branches.length; b++) {
      const br = part.branches[b];
      const r = pairs[i][b];
      if (br.phantom) {
        if (r.phantomSeverity > phantomWorst) phantomWorst = r.phantomSeverity;
        const zoneProb = br.zoneProb ?? br.weight;
        if (zoneProb >= HIGH_RISK_ZONE_PROB && r.phantomSeverity >= PHANTOM_SEVERITY_GATE) phantomViolation = true;
        continue;
      }
      if (part.isVru) {
        if (br.weight >= 0.05 && r.minGap < vruMinGap) vruMinGap = r.minGap;
        if (b === 0 && r.contact) nominalVruContact = true;
        if (b === 0 && r.physicalOverlap) nominalPhysicalOverlap = true;
      } else if (b === 0) {
        if (part.isHeavy && r.minGap < heavyMinGap) heavyMinGap = r.minGap;
        if (r.minGap < vehicleMinGap) vehicleMinGap = r.minGap;
        if (r.physicalOverlap) nominalPhysicalOverlap = true;
        if (r.contact) {
          nominalVehicleCollision = true;
          if (r.contactRole === "rear") nominalRearCollision = true;
          if (part.isHeavy) nominalHeavyContact = true;
        }
      }
      if (b === 0 && r.contact) {
        impacts.push({ trackId: part.trackId, kind: part.kind, role: r.contactRole, relSpeedMps: r.contactRelSpeed, step: r.contactStep, overlapStep: r.overlapStep, physicalOverlap: r.physicalOverlap, mass: participantMass(part), isVru: part.isVru, isHeavy: part.isHeavy });
      }
    }
  }
  if (vruMinGap < VRU_SANCTUARY_M || nominalVruContact) hard.push("vru-sanctuary-violation");
  if (road.offRoadSteps > MAX_OFFROAD_STEPS) hard.push("leaves-drivable-road");
  if (road.staticImpact) hard.push("static-impact");
  if (nominalHeavyContact || heavyMinGap < TANKER_CLIP_GAP_M) hard.push("heavy-vehicle-clip");
  if (nominalRearCollision) hard.push(escapeAvailable && induced ? "avoidable-secondary-rear-end" : "rear-end-collision");
  if (nominalVehicleCollision && !nominalRearCollision) hard.push("vehicle-collision");
  else if (!nominalVehicleCollision && vehicleMinGap < VEHICLE_MIN_CLEARANCE_M) hard.push("vehicle-clearance-violation");
  if (feasibility >= 1) hard.push("infeasible-strategy");
  if (phantomViolation) soft.push("occluded-zone-without-speed-margin");

  // Societal harm of the nominal collisions (inelastic delta-v, VRU/tanker weighted)
  const egoMass = worldState.ego.massKg;
  let societal = 0, vruHarm = 0, tankerHarm = 0, egoDeltaV = 0;
  for (const im of impacts) {
    const vRel = im.relSpeedMps;
    const dvEgo = (im.mass / (egoMass + im.mass)) * vRel;
    const dvOther = (egoMass / (egoMass + im.mass)) * vRel;
    egoDeltaV = Math.max(egoDeltaV, dvEgo);
    const w = im.isVru ? 6 : im.isHeavy ? 4 : 1;
    societal += dvEgo * dvEgo + w * dvOther * dvOther;
    if (im.isVru) vruHarm += dvOther * dvOther + 1;
    if (im.isHeavy) tankerHarm += dvOther * dvOther + 1;
  }

  const rejected = hard.length > 0 || soft.length > 0;
  const rejectionReasons = hard.concat(soft);
  const trajectory = options.includeTrajectory === false ? null : buildTrajectory(roll);
  const result = {
    schema: "emergency-rollout-v1",
    strategyIndex: strategy.index,
    strategyId: strategy.id,
    label: strategy.label,
    family: strategy.family,
    variantOf: strategy.variantOf ?? null,
    accepted: !rejected,
    rejectionReason: rejected ? rejectionReasons[0] : null,
    rejectionReasons,
    hardViolations: hard,
    softViolations: soft,
    frontalRisk: roundTo(expected.front, 4),
    rearRisk: roundTo(expected.rear, 4),
    lateralRisk: roundTo(expected.lateral, 4),
    vruRisk: roundTo(expected.vru, 4),
    heavyVehicleChainRisk: roundTo(expected.heavy, 4),
    roadBoundaryRisk: roundTo(boundary, 4),
    stabilityRisk: roundTo(stability, 4),
    feasibilityViolation: roundTo(feasibility, 4),
    uncertaintyPenalty: roundTo(uncertainty, 4),
    secondaryCollisionRisk: roundTo(expected.secondary, 4),
    recoveryQuality: roundTo(recoveryQuality, 4),
    cumulativeRisk: roundTo(cumulativeRisk, 4),
    cvar90Risk: roundTo(cvar90Risk, 4),
    worstCaseDimensions: {
      front: roundTo(worstDims.front, 4), rear: roundTo(worstDims.rear, 4), lateral: roundTo(worstDims.lateral, 4),
      vru: roundTo(worstDims.vru, 4), heavy: roundTo(worstDims.heavy, 4), secondary: roundTo(worstDims.secondary, 4),
    },
    predictedTrajectory: trajectory,
    physicalOverlap: nominalPhysicalOverlap || road.staticImpact,
    unavoidableCollision: nominalVehicleCollision || nominalVruContact || road.staticImpact,
    predictor: pred.model,
    scenarioCount: nScen,
    horizonS: H * dt,
    dt,
    metrics: {
      minVehicleGapM: roundTo(vehicleMinGap, 3),
      minVruGapM: roundTo(vruMinGap, 3),
      minHeavyGapM: roundTo(heavyMinGap, 3),
      minStaticGapM: roundTo(road.minStaticGap, 3),
      offRoadSteps: road.offRoadSteps,
      nearCurbSteps: road.nearCurbSteps,
      maxLateralAccelMps2: roundTo(maxLatAccel, 3),
      lateralAccelUtilization: roundTo(maxUtil, 3),
      minAccelMps2: roundTo(minAccel, 3),
      endSpeedMps: roundTo(endSpeed, 3),
      endHeadingErrorRad: roundTo(endHeadErr, 4),
      endYawRateRadS: roundTo(endYaw, 4),
      lateralShiftM: roundTo(lateralShiftM, 3),
      forwardProgressM: roundTo(forwardProgressM, 3),
      steerReversals: roll.steerReversals,
      egoInducedManeuver: induced,
      phantomSeverity: roundTo(phantomWorst, 3),
      targetClampLoss: roundTo(roll.ctx.clampLoss, 3),
      feasibilityReasons: feasReasons,
      escapeAvailable,
    },
    harm: {
      societal: roundTo(societal, 3),
      vru: roundTo(vruHarm, 3),
      tanker: roundTo(tankerHarm, 3),
      egoDeltaVMps: roundTo(egoDeltaV, 3),
      impacts,
    },
    tail,
    strategyDef: strategy,
    ctx: options.keepContext ? roll.ctx : undefined,
  };
  Object.defineProperty(result, "_roll", { value: roll, enumerable: false, configurable: true });
  Object.defineProperty(result, "_pred", { value: pred, enumerable: false, configurable: true });
  // Per-scenario cumulative risk (Parallel Futures: prediction uncertainty and contingency values).
  Object.defineProperty(result, "_scenarioRisk", { value: cumulative, enumerable: false, configurable: true });
  Object.defineProperty(result, "_scenarioWeights", { value: scenWeights, enumerable: false, configurable: true });
  if (options.includePrediction) result.prediction = pred;
  return result;
}

function buildTrajectory(roll) {
  const out = new Array(roll.H + 1);
  for (let k = 0; k <= roll.H; k++) {
    out[k] = {
      t: roundTo(k * roll.dt, 3),
      x: roundTo(roll.ego.x[k], 3),
      z: roundTo(roll.ego.z[k], 3),
      heading: roundTo(roll.ego.heading[k], 4),
      speed: roundTo(roll.ego.speed[k], 3),
      stage: roll.stage[k],
    };
  }
  return out;
}

/** Nearest nominal front/rear participants at the end of the horizon (for recovery + RL tail value). */
function tailState(pred, roll, worldState) {
  const H = roll.H, ego = roll.ego;
  const eh = ego.heading[H];
  const sh = Math.sin(eh), ch = Math.cos(eh);
  let frontGap = null, frontClosing = 0, rearGap = null, rearClosing = 0;
  for (let i = 0; i < pred.participants.length; i++) {
    const part = pred.participants[i];
    const br = part.branches[0];
    const dx = br.x[H] - ego.x[H], dz = br.z[H] - ego.z[H];
    const relF = dx * sh + dz * ch;
    const relR = dx * ch - dz * sh;
    const lim = ego.width * 0.5 + part.width * 0.5 + 1.5;
    if (Math.abs(relR) > lim) continue;
    const gap = Math.abs(relF) - (ego.length + part.length) * 0.5;
    const vA = br.vx[H] * sh + br.vz[H] * ch;
    if (relF > 0 && (frontGap === null || gap < frontGap)) {
      frontGap = Math.max(0, gap);
      frontClosing = ego.speed[H] - vA;
    } else if (relF < 0 && (rearGap === null || gap < rearGap)) {
      rearGap = Math.max(0, gap);
      rearClosing = vA - ego.speed[H];
    }
  }
  return {
    speedMps: ego.speed[H],
    accelMps2: ego.accel[H],
    steerNorm: roll.steer[H] / worldState.ego.maxSteerRad,
    yawRateRadS: roll.yaw[H],
    headingErrorRad: angleDelta(ego.heading[H], roll.ctx.refHeading),
    frontGapM: frontGap,
    frontClosingMps: frontClosing,
    rearGapM: rearGap,
    rearClosingMps: rearClosing,
    lateralShiftM: (ego.x[H] - roll.ctx.startX) * roll.ctx.refCos - (ego.z[H] - roll.ctx.startZ) * roll.ctx.refSin,
  };
}

/** Risk of NOT intervening: the driver's current steering/speed intent held over the horizon. */
export function rolloutHumanContinuation(worldState, options = {}) {
  return rolloutCandidateStrategy(worldState, HUMAN_CONTINUE_STRATEGY, options);
}

/**
 * Cheap ego-only check of the first `horizonS` seconds of a program on the real plant (no world-model
 * prediction). Static impact and road departure beyond the tolerated steps are exact: the full evaluation
 * integrates the identical prefix and must report the same hard violation (`guaranteedHardViolation`).
 * A deep overlap with a confidently tracked participant under constant velocity is reported separately as
 * `likelyHardViolation` (the full world model may still predict a reaction).
 */
export function prefixFeasibilityCheck(worldState, strategyRef, options = {}) {
  const strategy = resolveStrategy(strategyRef);
  if (!strategy) throw new TypeError(`Unknown recovery strategy: ${String(strategyRef)}`);
  assertLegalWorldState(worldState, options);
  const dt = options.dt ?? DEFAULT_STEP_DT;
  const H = Math.max(2, Math.round((options.horizonS ?? 0.6) / dt));
  const roll = rolloutEgoStrategy(worldState, strategy, { dt, horizonSteps: H, params: options.params });
  const road = evaluateStaticsAndRoad(roll, worldState);
  const reasons = [];
  if (road.staticImpact) reasons.push("static-impact");
  if (road.offRoadSteps > MAX_OFFROAD_STEPS) reasons.push("leaves-drivable-road");
  const ego = roll.ego;
  let overlapTrackId = null;
  for (const p of worldState.participants ?? []) {
    if (fin(p.confidence) < 0.6 || fin(p.positionStdM, 1) > 0.8 || p.observed === false) continue;
    const ped = p.kind === "pedestrian";
    for (let k = 1; k <= H && overlapTrackId === null; k++) {
      const t = k * dt;
      const px = p.x + fin(p.vx) * t;
      const pz = p.z + fin(p.vz) * t;
      if (Math.abs(px - ego.x[k]) > 9 || Math.abs(pz - ego.z[k]) > 9) continue;
      _eb.x = ego.x[k];
      _eb.z = ego.z[k];
      _eb.heading = ego.heading[k];
      _eb.width = ego.width;
      _eb.length = ego.length;
      let gap;
      if (ped) {
        _pd.x = px;
        _pd.z = pz;
        _pd.radius = fin(p.radius, WORLD_MODEL_CONSTANTS.pedestrianRadiusM);
        gap = pedestrianGapM(_eb, _pd);
      } else {
        _pb.x = px;
        _pb.z = pz;
        _pb.heading = fin(p.heading, ego.heading[k]);
        _pb.width = fin(p.width, 1.9);
        _pb.length = fin(p.length, 4.5);
        gap = obbSeparationGapM(_eb, _pb);
      }
      if (gap <= -0.1) overlapTrackId = p.trackId;
    }
    if (overlapTrackId !== null) break;
  }
  return {
    feasible: reasons.length === 0 && overlapTrackId === null,
    guaranteedHardViolation: reasons.length > 0,
    likelyHardViolation: overlapTrackId !== null,
    reasons: overlapTrackId !== null ? reasons.concat("constant-velocity-early-overlap") : reasons,
    overlapTrackId,
    horizonS: H * dt,
    offRoadSteps: road.offRoadSteps,
    staticImpact: road.staticImpact,
  };
}

// ----------------------------------------------------------------------------------------------
// Receding-horizon planner over all 15 strategies
// ----------------------------------------------------------------------------------------------

const COLLISION_REASONS = new Set([
  "vru-sanctuary-violation",
  "static-impact",
  "heavy-vehicle-clip",
  "rear-end-collision",
  "avoidable-secondary-rear-end",
  "vehicle-collision",
  "vehicle-clearance-violation",
]);

function intrusiveness(r) {
  const base = STRATEGY_INTRUSIVENESS[r.family] ?? 0.05;
  return base + 0.01 * sat01(Math.abs(r.metrics.lateralShiftM ?? 0) / 5);
}

/** Selection objective (lower is better): CVaR-weighted risk + intrusiveness + continuity (+ optional RL guidance). */
export function strategySelectionScore(r, options = {}) {
  let j = 0.5 * r.cumulativeRisk + 0.5 * r.cvar90Risk + intrusiveness(r);
  const v0 = options.egoSpeedMps ?? 0;
  if (v0 > 5) {
    const speedDropFrac = sat01((v0 - r.metrics.endSpeedMps) / Math.max(v0, 1));
    j += 0.02 * speedDropFrac;
  }
  const prev = options.previousStrategyIndex;
  if (Number.isInteger(prev) && prev >= 0) {
    if (r.strategyIndex === prev || r.variantOf === prev) j -= 0.04;
    else {
      const a = RECOVERY_STRATEGY_CATALOG[prev]?.lateralOffsetM ?? 0;
      const b = r.family === "maintain" ? 0 : (RECOVERY_STRATEGY_CATALOG[r.variantOf ?? r.strategyIndex]?.lateralOffsetM ?? 0);
      if (a * b < 0) j += 0.03; // abrupt lateral sign flip breaks steering continuity
    }
  }
  if (typeof options.scoreAdjust === "function") j += options.scoreAdjust(r);
  return j;
}

function markAvoidableRearEnds(rollouts) {
  const collisionFree = rollouts.some((r) => !r.unavoidableCollision && !r.hardViolations.some((h) => COLLISION_REASONS.has(h)));
  if (!collisionFree) return;
  for (const r of rollouts) {
    const i = r.hardViolations.indexOf("rear-end-collision");
    if (i >= 0) {
      r.hardViolations[i] = "avoidable-secondary-rear-end";
      r.rejectionReasons = r.hardViolations.concat(r.softViolations);
      r.rejectionReason = r.rejectionReasons[0];
    }
  }
}

function harmOrder(a, b) {
  if ((a.harm.vru > 0) !== (b.harm.vru > 0)) return a.harm.vru > 0 ? 1 : -1;
  if (Boolean(a.physicalOverlap) !== Boolean(b.physicalOverlap)) return a.physicalOverlap ? 1 : -1;
  if (!a.physicalOverlap && !b.physicalOverlap) {
    const aGap = Math.min(a.metrics?.minVehicleGapM ?? 99, a.metrics?.minStaticGapM ?? 99);
    const bGap = Math.min(b.metrics?.minVehicleGapM ?? 99, b.metrics?.minStaticGapM ?? 99);
    if (Math.abs(aGap - bGap) > 0.015) return bGap - aGap;
    return a.cumulativeRisk - b.cumulativeRisk;
  }
  if (a.harm.vru !== b.harm.vru) return a.harm.vru - b.harm.vru;
  if ((a.harm.tanker > 0) !== (b.harm.tanker > 0)) return a.harm.tanker > 0 ? 1 : -1;
  if (a.harm.tanker !== b.harm.tanker) return a.harm.tanker - b.harm.tanker;
  if (Math.abs(a.harm.societal - b.harm.societal) > 0.5) return a.harm.societal - b.harm.societal;
  const aMin = a.strategyIndex === MINIMUM_RISK_STRATEGY_INDEX ? -1 : 0;
  const bMin = b.strategyIndex === MINIMUM_RISK_STRATEGY_INDEX ? -1 : 0;
  if (aMin !== bMin) return aMin - bMin;
  return a.cumulativeRisk - b.cumulativeRisk;
}

/**
 * Choose the best rollout. Tier 1: fully accepted strategies by selection score. Tier 2: only soft
 * (occlusion-margin) violations remain -> relax and pick the best. Tier 3: every strategy
 * collides (unavoidable): minimum societal harm (zero-VRU, zero-tanker first), flagged honestly.
 */
export function selectBestRollout(rollouts, options = {}) {
  markAvoidableRearEnds(rollouts);
  const scored = rollouts.map((r) => ({ r, score: strategySelectionScore(r, options) }));
  const accepted = scored.filter((x) => x.r.accepted);
  if (accepted.length) {
    accepted.sort((a, b) => a.score - b.score);
    return { selected: accepted[0].r, score: accepted[0].score, ranking: scored.slice().sort((a, b) => a.score - b.score), unavoidableEmergency: false, relaxedConstraints: [], tier: 1 };
  }
  const soft = scored.filter((x) => x.r.hardViolations.length === 0);
  if (soft.length) {
    soft.sort((a, b) => a.score - b.score);
    return { selected: soft[0].r, score: soft[0].score, ranking: scored.slice().sort((a, b) => a.score - b.score), unavoidableEmergency: false, relaxedConstraints: soft[0].r.softViolations.slice(), tier: 2 };
  }
  // No fully-valid candidate: prefer candidates that only fail non-collision hard gates?  No - every
  // remaining candidate has a hard violation; rank by societal harm.
  const nonCollisionFailures = scored.filter((x) => !x.r.hardViolations.some((h) => COLLISION_REASONS.has(h)) && !x.r.hardViolations.includes("infeasible-strategy"));
  const pool = nonCollisionFailures.length ? nonCollisionFailures : scored.filter((x) => !x.r.hardViolations.includes("infeasible-strategy"));
  const ranked = (pool.length ? pool : scored).slice().sort((a, b) => harmOrder(a.r, b.r));
  const unavoidable = !nonCollisionFailures.length;
  return {
    selected: ranked[0].r,
    score: ranked[0].score,
    ranking: scored.slice().sort((a, b) => a.score - b.score),
    unavoidableEmergency: unavoidable,
    relaxedConstraints: ranked[0].r.hardViolations.slice(),
    tier: 3,
  };
}

function strategyVariants(base, worldState) {
  const variants = [];
  const road = worldState.road;
  const lateral = Math.abs(base.lateralOffsetM ?? 0) > 0.2;
  const curbMarginM = curbMarginForWorldState(worldState);
  const room = (side) => (road.known ? Math.max(0, (side > 0 ? road.leftMarginM : road.rightMarginM) - curbMarginM) : 6.5);
  const hasBrake = (base.phase1?.brake ?? 0) > 0.05 || (base.phase3?.brake ?? 0) > 0.05;
  if (lateral) {
    const side = Math.sign(base.lateralOffsetM);
    for (const delta of [-0.7, 0.7]) {
      const target = base.lateralOffsetM + side * delta;
      if (Math.abs(target) < 0.8 || Math.abs(target) > room(side) + 0.35) continue;
      variants.push({ strategy: { ...base, lateralOffsetM: target, variantOf: base.index, id: `${base.id}~lat${delta > 0 ? "+" : ""}${delta}` }, params: {} });
    }
    for (const scale of [0.85, 1.12]) {
      variants.push({ strategy: { ...base, variantOf: base.index, id: `${base.id}~steer${scale}` }, params: { steerScale: scale } });
    }
    if (hasBrake) {
      variants.push({
        strategy: { ...base, variantOf: base.index, id: `${base.id}~steer1.22_brake1.25` },
        params: { steerScale: 1.22, brakeScale: 1.25 },
      });
    }
  }
  for (const scale of [0.7, 1.3]) {
    if (hasBrake) {
      variants.push({ strategy: { ...base, variantOf: base.index, id: `${base.id}~brake${scale}` }, params: { brakeScale: scale } });
    }
  }
  return variants;
}

/**
 * Evaluate the catalogue (or a subset) against the chosen world model and select the best strategy.
 * options: { predictor, residualModel, strategies, order, maxRollouts, refineTopK, previousStrategyIndex,
 *            scoreAdjust, includePrediction, horizonS, dt, evaluateNoIntervention }
 */
export function planEmergencyStrategies(worldState, options = {}) {
  assertLegalWorldState(worldState, options);
  const started = typeof performance !== "undefined" ? performance.now() : Date.now();
  const strategies = (options.strategies ?? RECOVERY_STRATEGY_CATALOG).slice();
  if (options.order) strategies.sort((a, b) => options.order[a.index] - options.order[b.index]);
  const limit = Math.min(strategies.length, options.maxRollouts ?? strategies.length);
  const base = {
    predictor: options.predictor ?? "probabilistic",
    residualModel: options.residualModel ?? null,
    horizonS: options.horizonS,
    dt: options.dt,
    escapeAvailable: options.escapeAvailable,
    allowGroundTruthOracle: options.allowGroundTruthOracle,
    predictorOptions: options.predictorOptions ?? { maxAlternateParticipants: 4 },
    includeTrajectory: options.includeAllTrajectories === true,
  };
  const rollouts = options.precomputed ? options.precomputed.rollouts.slice() : [];
  if (!options.precomputed) {
    for (let i = 0; i < limit; i++) rollouts.push(rolloutCandidateStrategy(worldState, strategies[i], base));
  }
  const scoreOpts = {
    egoSpeedMps: worldState.ego.speed,
    previousStrategyIndex: options.previousStrategyIndex,
    scoreAdjust: options.scoreAdjust,
  };
  let result = selectBestRollout(rollouts, scoreOpts);

  // Continuous lateral / brake parameter refinement around the best proposals (hybrid candidates)
  let refinedFrom = null;
  const topK = options.refineTopK ?? 0;
  if (topK > 0) {
    const pool = result.ranking.filter(
      (x) => !x.r.hardViolations.includes("infeasible-strategy") && x.r.strategyIndex >= 0 && x.r.variantOf === null,
    );
    const effK = pool.length > 0 && pool[0].r.accepted && pool[0].r.cumulativeRisk < 0.008 ? 1 : topK;
    const ordered = pool.slice(0, effK);
    if (ordered.length === effK && pool.length > effK) {
      const kthScore = ordered[effK - 1].score;
      for (let i = effK; i < pool.length && Math.abs(pool[i].score - kthScore) <= 1e-9; i++) {
        ordered.push(pool[i]);
      }
    }
    const extra = [];
    for (const item of ordered) {
      const baseStrategy = RECOVERY_STRATEGY_CATALOG[item.r.strategyIndex];
      for (const v of strategyVariants(baseStrategy, worldState)) {
        const r = rolloutCandidateStrategy(worldState, v.strategy, { ...base, params: v.params });
        r.params = v.params;
        r.refinedFrom = baseStrategy.id;
        extra.push(r);
      }
    }
    if (extra.length) {
      const bestBefore = result;
      rollouts.push(...extra);
      result = selectBestRollout(rollouts, scoreOpts);
      if (result.selected !== bestBefore.selected && result.selected.variantOf !== null) refinedFrom = bestBefore.selected.strategyId;
    }
  }
  if (result.selected && !result.selected.predictedTrajectory && result.selected._roll) {
    result.selected.predictedTrajectory = buildTrajectory(result.selected._roll);
  }
  if (options.includePrediction && result.selected) {
    if (result.selected._pred) {
      result.selected.prediction = result.selected._pred;
    } else {
      const sel = result.selected;
      const again = rolloutCandidateStrategy(worldState, sel.strategyDef, { ...base, includeTrajectory: true, params: sel.params, includePrediction: true });
      again.params = sel.params;
      again.refinedFrom = sel.refinedFrom;
      result = { ...result, selected: again };
    }
  }
  let humanContinue = options.precomputed?.humanContinue ?? null;
  if (!humanContinue && options.evaluateNoIntervention !== false) {
    humanContinue = rolloutCandidateStrategy(worldState, HUMAN_CONTINUE_STRATEGY, { ...base, includeTrajectory: false });
  }
  const finished = typeof performance !== "undefined" ? performance.now() : Date.now();
  return {
    ...result,
    rollouts,
    humanContinue,
    refinedFrom,
    computeMs: finished - started,
  };
}

// ----------------------------------------------------------------------------------------------
// Uniform decision record + immediate control command
// ----------------------------------------------------------------------------------------------

function finalizeCommand(cmd, ctx) {
  const out = {
    steer: cmd.steer,
    targetSpeed: cmd.targetSpeed,
    gear: cmd.gear,
    stageIndex: cmd.stageIndex,
    reason: cmd.reason,
    brakeHeld: cmd.decelerationMps2 !== undefined && cmd.decelerationMps2 >= 0.45 * ctx.aMax,
  };
  if (cmd.decelerationMps2 !== undefined) out.decelerationMps2 = cmd.decelerationMps2;
  return out;
}

/** First-step control command of a strategy executed from the given world state. */
export function strategyCommandFromWorldState(worldState, strategyRef, params = {}) {
  const strategy = resolveStrategy(strategyRef);
  if (!strategy || strategy.family === "human-continue") return null;
  const ctx = createStrategyContext(worldState, strategy, { params });
  const probe = createProbe(worldState);
  const cmd = computeEmergencyStrategyCommand(strategy, ctx, probe, STEP, 0);
  return finalizeCommand(cmd, ctx);
}

function compactEvaluation(r, score) {
  return {
    strategyIndex: r.strategyIndex,
    strategyId: r.strategyId,
    variantOf: r.variantOf,
    accepted: r.accepted,
    rejectionReason: r.rejectionReason,
    cumulativeRisk: r.cumulativeRisk,
    cvar90Risk: r.cvar90Risk,
    frontalRisk: r.frontalRisk,
    rearRisk: r.rearRisk,
    vruRisk: r.vruRisk,
    score: roundTo(score ?? 0, 4),
  };
}

const ARCHITECTURE_NAMES = Object.freeze({
  [DECISION_CANDIDATE_ARCHITECTURES.CANDIDATE_A_EXISTING_BASELINE]: "Candidate A — Existing Yarab baseline (sensor-only adapter)",
  [DECISION_CANDIDATE_ARCHITECTURES.CANDIDATE_B_TEMPORAL_RL]: "Candidate B — Temporal model-free RL",
  [DECISION_CANDIDATE_ARCHITECTURES.CANDIDATE_C_EXPLICIT_RISK_PLANNER]: "Candidate C — Explicit risk-aware receding-horizon planner",
  [DECISION_CANDIDATE_ARCHITECTURES.CANDIDATE_D_HYBRID_RL_DECISION_MODEL]: "Candidate D — Hybrid RL + explicit multi-step decision model",
  [DECISION_CANDIDATE_ARCHITECTURES.CANDIDATE_E_LEARNED_WORLD_MODEL_PLANNER]: "Candidate E — Learned world-model planner with RL value guidance",
});

function baseDecision(architecture, worldState, extras = {}) {
  const oracle = worldState.provenance === OBSERVATION_PROVENANCE.GROUND_TRUTH_ORACLE;
  return {
    schema: EMERGENCY_DECISION_SCHEMA,
    version: EMERGENCY_INTELLIGENCE_VERSION,
    candidateId: architecture,
    candidateName: ARCHITECTURE_NAMES[architecture] ?? architecture,
    tick: worldState.tick,
    tS: worldState.tS,
    provenance: worldState.provenance,
    legalSensorOnly: worldState.legalSensorOnly !== false && !oracle,
    runtimeOracleLeakage: oracle || extras.runtimeOracleLeakage === true,
    // Perception dropout is surfaced rather than hidden; the safety FSM decides on a minimal-risk fallback.
    sensorDegraded: Boolean(worldState.sensorHealth?.dropoutActive) || (worldState.sensorHealth?.overallUncertainty ?? 0) >= 0.5,
    ...extras,
  };
}

function harmScore(h) {
  return h ? 6 * h.vru + 4 * h.tanker + h.societal : 0;
}

export function decisionFromPlan(architecture, worldState, plan, extras = {}) {
  const sel = plan.selected;
  const baseIndex = sel.variantOf ?? sel.strategyIndex;
  const params = sel.params ?? {};
  const execStrategy = sel.strategyDef ?? RECOVERY_STRATEGY_CATALOG[baseIndex];
  const riskHuman = plan.humanContinue ? plan.humanContinue.cumulativeRisk : null;
  const riskReduces = riskHuman === null
    ? baseIndex !== MAINTAIN_STRATEGY_INDEX
    : riskHuman >= INTERVENE_RISK_ON && riskHuman - sel.cumulativeRisk >= INTERVENE_MARGIN;
  // When a collision is unavoidable every candidate's risk saturates near 1; act on severity
  // (inelastic delta-v, VRU / tanker weighted) so minimum-harm mitigation is still executed.
  const harmHuman = plan.humanContinue ? harmScore(plan.humanContinue.harm) : 0;
  const harmSelected = harmScore(sel.harm);
  const harmReduces = plan.unavoidableEmergency === true && harmHuman > 0 && harmHuman - harmSelected >= Math.max(1, INTERVENE_HARM_FRACTION * harmHuman);
  // A high-risk occluded zone approached without a speed margin triggers a (gentle) slowdown even
  // though no visible participant is on a collision course yet.
  const occlusionMargin =
    (plan.humanContinue?.softViolations ?? []).includes("occluded-zone-without-speed-margin") &&
    !(sel.softViolations ?? []).includes("occluded-zone-without-speed-margin") &&
    sel.hardViolations.length === 0;
  const intervene = riskReduces || harmReduces || occlusionMargin;
  return baseDecision(architecture, worldState, {
    strategyIndex: baseIndex,
    strategyId: sel.strategyId,
    strategyLabel: sel.label,
    family: sel.family,
    refinedFrom: plan.refinedFrom ?? null,
    intervene,
    interventionReason: riskReduces
      ? "predicted-risk-of-non-intervention-exceeds-best-strategy"
      : harmReduces
        ? "unavoidable-emergency-minimum-harm-mitigation"
        : occlusionMargin
          ? "occluded-zone-speed-margin"
          : "no-material-risk-reduction-available",
    accepted: sel.accepted,
    rejectionReason: sel.rejectionReason,
    relaxedConstraints: plan.relaxedConstraints,
    unavoidableEmergency: plan.unavoidableEmergency,
    minimumRiskMitigation: plan.unavoidableEmergency || baseIndex === MINIMUM_RISK_STRATEGY_INDEX,
    selectionTier: plan.tier,
    confidence: roundTo(sat01(1 - sel.cvar90Risk), 3),
    command: strategyCommandFromWorldState(worldState, execStrategy, params),
    rollout: sel,
    baselineRisk: riskHuman,
    noInterventionRollout: plan.humanContinue
      ? { cumulativeRisk: plan.humanContinue.cumulativeRisk, cvar90Risk: plan.humanContinue.cvar90Risk, rejectionReasons: plan.humanContinue.rejectionReasons, harm: plan.humanContinue.harm }
      : null,
    evaluations: plan.ranking.map((x) => compactEvaluation(x.r, x.score)),
    computeMs: roundTo(plan.computeMs, 2),
    activePlan: null,
    ...extras,
  });
}

const INTERVENE_RISK_ON = 0.12;
const INTERVENE_MARGIN = 0.05;
const INTERVENE_HARM_FRACTION = 0.15;

// ----------------------------------------------------------------------------------------------
// Temporal policy plumbing (Candidate B and the RL parts of D / E)
// ----------------------------------------------------------------------------------------------

/** Ring buffer of the last N 48-d observation vectors, flattened oldest -> newest (plus the recurrent memory of stateful policies). */
export class TemporalObservationWindow {
  constructor(size = EMERGENCY_TEMPORAL_WINDOW) {
    this.size = size;
    this.frames = [];
    this.lastTick = null;
    this.hiddenPrev = null;
    this.hiddenCur = null;
    this.hiddenTick = null;
  }

  push(vector, tick = null) {
    if (tick !== null && tick === this.lastTick && this.frames.length) {
      this.frames[this.frames.length - 1] = Float32Array.from(vector);
      return this;
    }
    this.frames.push(Float32Array.from(vector));
    if (this.frames.length > this.size) this.frames.shift();
    this.lastTick = tick;
    return this;
  }

  reset() {
    this.frames = [];
    this.lastTick = null;
    this.hiddenPrev = null;
    this.hiddenCur = null;
    this.hiddenTick = null;
  }

  /** size x 48 floats; missing history is padded by repeating the oldest available frame. */
  flatten() {
    const out = new Float32Array(this.size * EMERGENCY_OBS_DIM);
    const n = this.frames.length;
    for (let k = 0; k < this.size; k++) {
      const src = n === 0 ? null : this.frames[Math.max(0, n - this.size + k)] ?? this.frames[0];
      if (src) out.set(src, k * EMERGENCY_OBS_DIM);
    }
    return out;
  }
}

const windowRegistry = new WeakMap();

function windowFor(worldState, context) {
  if (context.observationWindow instanceof TemporalObservationWindow) {
    context.observationWindow.push(worldState.observationVector, worldState.tick);
    return context.observationWindow;
  }
  const key = context.windowKey ?? context.estimator ?? context.world ?? null;
  let win = key && typeof key === "object" ? windowRegistry.get(key) : null;
  if (!win) {
    win = new TemporalObservationWindow();
    if (key && typeof key === "object") windowRegistry.set(key, win);
  }
  win.push(worldState.observationVector, worldState.tick);
  return win;
}

function softmaxArray(logits) {
  let max = -Infinity;
  for (let i = 0; i < logits.length; i++) if (logits[i] > max) max = logits[i];
  const out = new Float64Array(logits.length);
  let sum = 0;
  for (let i = 0; i < logits.length; i++) {
    out[i] = Math.exp(logits[i] - max);
    sum += out[i];
  }
  for (let i = 0; i < out.length; i++) out[i] /= sum;
  return out;
}

function normalizePolicyResult(raw) {
  if (raw === null || raw === undefined) return null;
  let probs = null;
  let value = null;
  let idx = null;
  let hiddenState = null;
  let trim = null;
  let predictedRisk = null;
  if (Array.isArray(raw) || ArrayBuffer.isView(raw)) {
    probs = Float64Array.from(raw);
  } else if (typeof raw === "object") {
    const p = raw.actionProbs ?? raw.strategyProbabilities ?? raw.strategyProbs ?? raw.policyProbs ?? raw.probs ?? raw.probabilities ?? null;
    const lg = raw.logits ?? raw.strategyLogits ?? raw.actionLogits ?? raw.policyLogits ?? null;
    if (p) probs = Float64Array.from(p);
    else if (lg) probs = softmaxArray(Float64Array.from(lg));
    const i = raw.strategyIndex ?? raw.action?.strategyIndex ?? raw.action ?? raw.actionIndex ?? raw.argmax ?? null;
    if (Number.isInteger(i)) idx = i;
    value = raw.value ?? raw.valueEstimate ?? raw.v ?? raw.criticValue ?? null;
    hiddenState = raw.hiddenState ?? null;
    trim = raw.continuousTrim ?? raw.action?.continuousTrim ?? null;
    predictedRisk = raw.predictedRisk ?? null;
  } else if (Number.isInteger(raw)) {
    idx = raw;
  }
  if (probs && probs.length !== STRATEGY_COUNT) probs = null;
  if (idx === null && probs) {
    idx = 0;
    for (let i = 1; i < probs.length; i++) if (probs[i] > probs[idx]) idx = i;
  }
  if (idx === null || idx < 0 || idx >= STRATEGY_COUNT) return null;
  return {
    probs,
    strategyIndex: idx,
    value: isNum(value) ? value : null,
    confidence: probs ? probs[idx] : null,
    hiddenState,
    // [steerDelta, throttleBrakeTrim, takeoverUrgency] of the recurrent actor-critic (emergency-temporal-ppo)
    continuousTrim: trim && trim.length >= 3 ? Float64Array.from(trim) : null,
    predictedRisk: predictedRisk ? Array.from(predictedRisk) : null,
  };
}

/**
 * Call a temporal policy with the flattened 4 x 48 observation window and return
 * { probs, strategyIndex, value, hiddenState, continuousTrim }.
 *  - recurrent actor-critics (EmergencyTemporalActorCritic: `forward(obsStack, hiddenState)`) are called
 *    with the recurrent memory supplied in `extra.hiddenState` (null = zero memory);
 *  - any other object exposing decide/act/predict/infer/evaluate/forward, or a plain function, is called
 *    as `fn(obsWindow, { observation, ...extra })`.
 */
export function invokeTemporalPolicy(policy, obsWindow, observation, extra = {}) {
  if (!policy) return null;
  const payload = { observation, ...extra };
  let raw;
  if (typeof policy === "function") raw = policy(obsWindow, payload);
  else if (typeof policy.forward === "function" && "weights" in policy) raw = policy.forward(obsWindow, extra.hiddenState ?? null);
  else {
    for (const name of ["decide", "act", "predict", "infer", "evaluate", "forward"]) {
      if (typeof policy[name] === "function") {
        raw = policy[name](obsWindow, payload);
        break;
      }
    }
  }
  return normalizePolicyResult(raw);
}

const OBS_NAME_TO_INDEX = Object.freeze(
  Object.fromEntries(EMERGENCY_OBS_FEATURE_NAMES.map((n, i) => [n, i])),
);
const _tailFlatScratch = new Float32Array(EMERGENCY_TEMPORAL_WINDOW * EMERGENCY_OBS_DIM);

/** Approximate observation vector at the end of a rollout (for RL value bootstrapping). */
export function projectObservationAtTail(worldState, rollout, outVec = null) {
  const v = outVec ?? Float32Array.from(worldState.observationVector);
  if (outVec) v.set(worldState.observationVector);
  const set = (n, x) => {
    v[OBS_NAME_TO_INDEX[n]] = clamp(fin(x), -1, 1);
  };
  const t = rollout.tail;
  const road = worldState.road;
  set("ego_speed_norm", t.speedMps / 25);
  set("ego_accel_norm", t.accelMps2 / 10);
  set("ego_steer_norm", t.steerNorm);
  set("ego_yaw_rate_norm", t.yawRateRadS / 0.9);
  set("road_lat_offset_norm", (road.lateralOffsetM + t.lateralShiftM) / Math.max(2, road.roadWidthM * 0.5));
  set("road_left_margin_norm", (road.leftMarginM - t.lateralShiftM) / 10);
  set("road_right_margin_norm", (road.rightMarginM + t.lateralShiftM) / 10);
  set("heading_error_norm", (road.headingErrorRad + t.headingErrorRad) / (Math.PI * 0.5));
  const ttcInv = (ttc) => sat01((1 / Math.max(ttc, 0.25) - 1 / 6) / (2 - 1 / 6));
  if (t.frontGapM !== null) {
    const closing = Math.max(0, t.frontClosingMps);
    set("front_ttc_inv", ttcInv(closing > 0.1 ? t.frontGapM / closing : 6));
    set("front_rel_speed_norm", t.frontClosingMps / 20);
    set("corr_ctr_free", sat01(t.frontGapM / 48));
  }
  if (t.rearGapM !== null) {
    const closing = Math.max(0, t.rearClosingMps);
    set("rear_ttc_inv", ttcInv(closing > 0.1 ? t.rearGapM / closing : 6));
    set("rear_rel_speed_norm", t.rearClosingMps / 20);
  }
  set("human_steer_norm", 0);
  set("human_throttle_norm", 0);
  set("human_brake_norm", 0);
  set("active_intervention_flag", 1);
  set("stabilization_progress", 1);
  return v;
}

export function mappedPolicyContext(worldState, context) {
  const policy = context.temporalPolicy ?? null;
  if (!policy) return { policy: null, window: null, current: null };
  const win = windowFor(worldState, context);
  const flat = win.flatten();
  // The recurrent memory advances once per control tick even if several candidates are evaluated
  // on the same tick: the input memory is the state left by the previous tick.
  if (win.hiddenTick !== worldState.tick) {
    win.hiddenPrev = win.hiddenCur;
    win.hiddenTick = worldState.tick;
  }
  const current = invokeTemporalPolicy(policy, flat, worldState.observationVector, { worldState, context, hiddenState: win.hiddenPrev });
  if (current?.hiddenState) win.hiddenCur = current.hiddenState;
  return { policy, window: win, flat, current };
}

// ----------------------------------------------------------------------------------------------
// Candidate adapters
// ----------------------------------------------------------------------------------------------

const BASELINE_TO_STRATEGY = Object.freeze({ 0: 0, 1: 1, 2: 2, 3: 3, 4: 4, 5: 5, 6: 6, 7: 7, 8: 8, 9: 0, 10: REVERSE_STRATEGY_INDEX, 11: REVERSE_STRATEGY_INDEX });

/** Map a legacy (12 decisions x 6 phases) tactical selection onto the 15-strategy catalogue. */
export function mapBaselineSelectionToStrategy(decisionIndex, phase2Index = 0, phase3Index = 0) {
  let idx = BASELINE_TO_STRATEGY[decisionIndex] ?? MAINTAIN_STRATEGY_INDEX;
  const left = decisionIndex === 3 || decisionIndex === 5 || decisionIndex === 7;
  const right = decisionIndex === 4 || decisionIndex === 6 || decisionIndex === 8;
  if ((left || right) && phase3Index === 3 && phase2Index === 1) idx = left ? 11 : 12;
  return idx;
}

function recognizedFromWorldState(ws) {
  // Best-effort reconstruction of the baseline recognizer output from an EstimatedWorldState
  // (used only when no live world is supplied; flagged approximate in the decision record).
  const byId = Object.create(null);
  for (const c of ws.corridors) byId[c.id] = c;
  const hz = ws.hazards, ego = ws.ego, road = ws.road;
  const free = (id) => sat01(byId[id].freeDistanceM / 48);
  const f = new Float64Array(36);
  const routeDelta = -road.headingErrorRad;
  f[0] = sat01(Math.max(0, ego.speed) / Math.max(8, ego.maxSpeedMps));
  f[1] = sat01(Math.max(0, -ego.speed) / 6);
  f[2] = ego.steer;
  f[4] = ego.isMicrobus ? 1 : 0;
  f[5] = road.onRoad ? 1 : -1;
  f[6] = sat01(road.roadWidthM / 24);
  f[7] = clamp(road.lateralOffsetM / Math.max(2, road.roadWidthM * 0.5), -1, 1);
  f[8] = clamp(road.leftMarginM / 10, -1, 1);
  f[9] = clamp(road.rightMarginM / 10, -1, 1);
  f[10] = clamp(road.headingErrorRad / (Math.PI * 0.5), -1, 1);
  f[11] = Math.sin(routeDelta);
  f[12] = Math.cos(routeDelta);
  ["HARD_LEFT", "MID_LEFT", "SLIGHT_LEFT", "CENTER", "SLIGHT_RIGHT", "MID_RIGHT", "HARD_RIGHT"].forEach((id, i) => {
    f[13 + i] = free(id);
  });
  f[20] = sat01(byId.CENTER.freeDistanceM / 104);
  f[21] = free("REAR_LEFT");
  f[22] = free("REAR_CENTER");
  f[23] = free("REAR_RIGHT");
  f[24] = hz.vruUrgency;
  f[25] = hz.vruSideBias;
  f[26] = hz.cutInThreat ? sat01(1 - hz.cutInTtcS / 3.2) : 0;
  f[27] = hz.cutInSide;
  f[28] = sat01(Math.max(hz.rearClosingSpeedMps / 12, hz.rearClosingTtcS < 5.5 ? 1 - hz.rearClosingTtcS / 5.5 : 0, hz.rearClearM < 4 ? 1 - hz.rearClearM / 4 : 0));
  f[29] = sat01((hz.policeVisibleCount > 0 ? 0.35 : 0) + (1 - Math.min(hz.nearestPoliceDistM, 48) / 48) * 0.65);
  f[31] = hz.allForwardSealed ? 1 : -1;
  f[32] = ws.humanIntent.active ? ws.humanIntent.steerNorm : ego.steer;
  f[33] = hz.driverWeaveConflict ? clamp(1 - hz.driverProjectedTtcS / 2.2, 0.25, 1) : 0;
  f[34] = ego.speed >= 14.5 ? sat01(Math.max(hz.rearBrakeMinGapM < 2.5 ? (2.5 - hz.rearBrakeMinGapM) / 5.5 : 0, hz.rearLaneGapM < 14 && hz.rearLaneClosingMps > 1.8 ? (hz.rearLaneClosingMps / 7.5) * (1 - hz.rearLaneGapM / 18) : 0)) : 0;
  f[35] = sat01((hz.escapeSide < 0 ? byId.REAR_RIGHT.freeDistanceM : hz.escapeSide > 0 ? byId.REAR_LEFT.freeDistanceM : Math.max(byId.REAR_LEFT.freeDistanceM, byId.REAR_RIGHT.freeDistanceM)) / 48);
  let archetype = "CLEAR_CRUISE";
  if (hz.allForwardSealed) archetype = "SEALED_BARRICADE_REVERSE";
  else if (hz.vruInPath && (hz.vruMinDistM < 16 || hz.vruUrgency > 0.35)) archetype = "PEDESTRIAN_CROSSING";
  else if (hz.forbidHardBrake && (hz.centerBlocked || hz.driverWeaveConflict || hz.cutInThreat)) archetype = "HIGHWAY_WEAVE_DILEMMA";
  else if (hz.pincerActive) archetype = "PINCER_ESCAPE";
  else if (hz.cutInThreat && hz.cutInTtcS <= 2.4) archetype = "CUT_IN_HAZARD";
  else if (hz.curbPinched && hz.centerBlocked) archetype = "CURB_RECOVERY";
  else if (hz.centerBlocked || hz.driverWeaveConflict) archetype = "LANE_OBSTRUCTION";
  return {
    schema: "recognized-environment-v2",
    legalSensorOnly: true,
    situationArchetype: archetype,
    ego: { speedMps: ego.speed, steer: ego.steer, nitroCharge: 0, widthM: ego.width, lengthM: ego.length, isMicrobus: ego.isMicrobus },
    road: { ...road, steerLeftMarginM: road.leftMarginM, steerRightMarginM: road.rightMarginM },
    corridors: ws.corridors,
    longRangeForwardM: byId.CENTER.freeDistanceM,
    hazards: {
      pedestrianInCorridor: hz.vruInPath,
      minPedestrianDistM: hz.vruMinDistM,
      cutInThreat: hz.cutInThreat,
      centerBlocked: hz.centerBlocked,
      allForwardSealed: hz.allForwardSealed,
      forbidReverse: hz.forbidReverse,
      forbidHardBrake: hz.forbidHardBrake,
      driverWeaveConflict: hz.driverWeaveConflict,
      driverProjectedTtcS: hz.driverProjectedTtcS,
      hasLateralEscape: hz.hasLateralEscape,
      escapeSide: hz.escapeSide,
      policeVisibleCount: hz.policeVisibleCount,
      pincerActive: hz.pincerActive,
      curbPinched: hz.curbPinched,
    },
    features: f,
  };
}

function previewRollout(worldState, strategyIndex, context, params = {}) {
  try {
    return rolloutCandidateStrategy(worldState, strategyIndex, {
      predictor: "probabilistic",
      allowGroundTruthOracle: context.allowGroundTruthOracle,
      includeTrajectory: true,
      includePrediction: context.includePrediction === true,
      params,
    });
  } catch {
    return null;
  }
}

/** Continuous trims [steerDelta, throttleBrakeTrim, takeoverUrgency] of a recurrent policy -> controller scales. */
function trimToParams(trim, strategy = null) {
  if (!trim) return null;
  const sideSign = strategy ? Math.sign(fin(strategy.lateralOffsetM) || fin(strategy.phase1?.steerBias)) : 1;
  return { steerScale: clamp(1 + 0.3 * trim[0] * sideSign, 0.7, 1.3), brakeScale: clamp(1 + 0.4 * trim[1], 0.6, 1.4) };
}

export const CandidateA_ExistingBaselineAdapter = Object.freeze({
  id: DECISION_CANDIDATE_ARCHITECTURES.CANDIDATE_A_EXISTING_BASELINE,
  name: ARCHITECTURE_NAMES[DECISION_CANDIDATE_ARCHITECTURES.CANDIDATE_A_EXISTING_BASELINE],
  usesRolloutSearch: false,
  /**
   * Wraps the shipped TacticalDecisionEnsemble. Honest default: sensor-only recognizer + the learned
   * policy's own selection. `context.baselineMode === "as-shipped-oracle-shield"` (requires
   * `allowGroundTruthOracle: true` and a live `context.world`) reproduces the original behaviour
   * including its privileged counterfactual shield and is flagged runtimeOracleLeakage = true.
   */
  decide(worldState, context = {}) {
    assertLegalWorldState(worldState, context);
    const ensemble = context.ensemble ?? getSharedSequentialDecisionEnsemble();
    const world = context.world ?? null;
    let recognized;
    let recognizerSource;
    if (world && world.player) {
      recognized = recognizeWorldEnvironment(world, context.scanner ?? null);
      recognizerSource = "baseline-recognizer(world, legal sensors)";
    } else {
      recognized = recognizedFromWorldState(worldState);
      recognizerSource = "worldstate-approximation";
    }
    const speed = worldState.ego.speed;
    const haz = recognized.hazards ?? {};
    const triggerHighwayDilemma = Boolean(haz.forbidHardBrake) && (Boolean(haz.centerBlocked) || Boolean(haz.driverWeaveConflict) || Boolean(haz.cutInThreat));
    const triggerImminentWeave = speed >= 15 && Boolean(haz.driverWeaveConflict) && (haz.driverProjectedTtcS ?? 9) <= 1.35 && Boolean(haz.hasLateralEscape);
    const triggered = speed >= 12 && (triggerHighwayDilemma || triggerImminentWeave);
    const pred = ensemble.predict(recognized);
    let sequence = pred.sequence;
    let leakage = false;
    let shielded = false;
    if (context.baselineMode === "as-shipped-oracle-shield") {
      if (context.allowGroundTruthOracle !== true || !world) {
        throw new Error("as-shipped-oracle-shield reproduces the privileged counterfactual shield: pass { allowGroundTruthOracle: true, world }");
      }
      const trace = evaluateDecisionCounterfactuals(world, {
        scanner: context.scanner ?? null,
        recognized,
        horizonTicks: 138,
        policyFn: (rec) => ensemble.predict(rec),
      });
      const sel = trace.modelSelection;
      sequence = sel && sel.legal ? sel.sequence : trace.oracleDecision.sequence;
      if (haz.forbidHardBrake) {
        const structured = trace.candidates
          .filter((c) => c.legal && Math.abs(TACTICAL_DECISION_CATALOG[c.index]?.lateralTargetM ?? 0) >= 3 && c.sequence[1] !== 0 && c.sequence[2] === 4)
          .sort((a, b) => b.totalScore - a.totalScore)[0];
        const fullLane = trace.candidates
          .filter((c) => c.legal && Math.abs(TACTICAL_DECISION_CATALOG[c.index]?.lateralTargetM ?? 0) >= 3)
          .sort((a, b) => b.totalScore - a.totalScore)[0];
        if (structured) sequence = structured.sequence;
        else if (fullLane) sequence = fullLane.sequence;
      }
      leakage = true;
      shielded = true;
    }
    const strategyIndex = mapBaselineSelectionToStrategy(sequence[0], sequence[1], sequence[2]);
    const strategy = RECOVERY_STRATEGY_CATALOG[strategyIndex];
    const preview = context.includeRollout === false ? null : previewRollout(worldState, strategyIndex, context);
    return baseDecision(DECISION_CANDIDATE_ARCHITECTURES.CANDIDATE_A_EXISTING_BASELINE, worldState, {
      strategyIndex,
      strategyId: strategy.id,
      strategyLabel: strategy.label,
      family: strategy.family,
      intervene: triggered,
      interventionReason: triggered ? "baseline-highway-dilemma-trigger" : "baseline-trigger-not-met",
      confidence: roundTo(pred.confidence ?? 0, 3),
      accepted: preview ? preview.accepted : null,
      rejectionReason: preview ? preview.rejectionReason : null,
      unavoidableEmergency: false,
      command: triggered ? strategyCommandFromWorldState(worldState, strategyIndex) : null,
      rollout: preview,
      baselineRisk: null,
      evaluations: [],
      legacy: { decisionId: pred.decisionId, sequence, specialistId: pred.specialistId, recognizer: recognizerSource, oracleShield: shielded },
      approximateRecognizer: recognizerSource === "worldstate-approximation",
      runtimeOracleLeakage: leakage,
      legalSensorOnly: !leakage,
      activePlan: null,
      note: "Rollout shown for reporting only; the baseline selection itself performs no explicit multi-step consequence search on estimated state.",
    });
  },
});

export const CandidateB_TemporalRlAdapter = Object.freeze({
  id: DECISION_CANDIDATE_ARCHITECTURES.CANDIDATE_B_TEMPORAL_RL,
  name: ARCHITECTURE_NAMES[DECISION_CANDIDATE_ARCHITECTURES.CANDIDATE_B_TEMPORAL_RL],
  usesRolloutSearch: false,
  /** Direct model-free strategy selection from the 4-frame observation window (no rollout search). */
  decide(worldState, context = {}) {
    assertLegalWorldState(worldState, context);
    const pc = mappedPolicyContext(worldState, context);
    let strategyIndex = MAINTAIN_STRATEGY_INDEX;
    let confidence = 0;
    let value = null;
    let available = false;
    if (pc.current) {
      available = true;
      strategyIndex = pc.current.strategyIndex;
      confidence = pc.current.confidence ?? 0;
      value = pc.current.value;
    }
    const strategy = RECOVERY_STRATEGY_CATALOG[strategyIndex];
    const trimParams = pc.current ? trimToParams(pc.current.continuousTrim, strategy) : null;
    const preview = context.includeRollout === false ? null : previewRollout(worldState, strategyIndex, context, trimParams ?? {});
    const intervene = available && strategyIndex !== MAINTAIN_STRATEGY_INDEX;
    return baseDecision(DECISION_CANDIDATE_ARCHITECTURES.CANDIDATE_B_TEMPORAL_RL, worldState, {
      strategyIndex,
      strategyId: strategy.id,
      strategyLabel: strategy.label,
      family: strategy.family,
      intervene,
      interventionReason: available ? (intervene ? "policy-selected-non-maintain-strategy" : "policy-selected-maintain") : "no-temporal-policy-supplied",
      confidence: roundTo(confidence, 3),
      accepted: preview ? preview.accepted : null,
      rejectionReason: preview ? preview.rejectionReason : null,
      unavoidableEmergency: false,
      command: intervene ? strategyCommandFromWorldState(worldState, strategyIndex, trimParams ?? {}) : null,
      rollout: preview,
      baselineRisk: null,
      evaluations: [],
      rl: { policyAvailable: available, value, probs: pc.current?.probs ? Array.from(pc.current.probs, (v) => roundTo(v, 4)) : null, continuousTrim: pc.current?.continuousTrim ? Array.from(pc.current.continuousTrim, (v) => roundTo(v, 3)) : null },
      activePlan: null,
      note: "Model-free selection; the attached rollout is a reporting-only evaluation by the explicit world model.",
    });
  },
});

export const CandidateC_ExplicitRiskPlanner = Object.freeze({
  id: DECISION_CANDIDATE_ARCHITECTURES.CANDIDATE_C_EXPLICIT_RISK_PLANNER,
  name: ARCHITECTURE_NAMES[DECISION_CANDIDATE_ARCHITECTURES.CANDIDATE_C_EXPLICIT_RISK_PLANNER],
  usesRolloutSearch: true,
  /** Pure receding-horizon planner: all 15 strategies, probabilistic multi-mode rollouts, CVaR90 minimisation. */
  decide(worldState, context = {}) {
    const plan = planEmergencyStrategies(worldState, {
      predictor: context.predictor ?? "probabilistic",
      previousStrategyIndex: context.previousStrategyIndex,
      allowGroundTruthOracle: context.allowGroundTruthOracle,
      horizonS: context.horizonS,
      dt: context.dt,
      includePrediction: context.includePrediction === true,
    });
    return decisionFromPlan(DECISION_CANDIDATE_ARCHITECTURES.CANDIDATE_C_EXPLICIT_RISK_PLANNER, worldState, plan, {
      worldModel: { kind: WORLD_MODEL_IDS.PROBABILISTIC, residualModelTrained: false },
      rl: { used: false },
    });
  },
});

const PRIOR_WEIGHT = 0.03;
const VALUE_WEIGHT = 0.05;

function rlScoreAdjust(prior, valueByStrategy, valueScale) {
  const pMax = prior ? Math.max(...prior) : 1;
  // Critic values have an arbitrary scale/offset: use the tail value relative to the other evaluated
  // strategies (mean-centred, range-normalised), so only the critic's *ranking* guides the search.
  let vMean = 0, vRange = 0;
  if (valueByStrategy && valueByStrategy.size > 1) {
    const vals = Array.from(valueByStrategy.values()).filter(isNum);
    if (vals.length > 1) {
      vMean = vals.reduce((s, v) => s + v, 0) / vals.length;
      vRange = Math.max(...vals) - Math.min(...vals);
    }
  }
  return (r) => {
    const idx = r.variantOf ?? r.strategyIndex;
    let adj = 0;
    if (prior && idx >= 0 && idx < prior.length) adj += PRIOR_WEIGHT * Math.log(pMax / Math.max(prior[idx], 1e-3));
    const v = valueByStrategy ? valueByStrategy.get(idx) : null;
    if (isNum(v) && vRange > 1e-6) adj -= VALUE_WEIGHT * clamp(((v - vMean) / vRange) * 2 * valueScale, -1, 1);
    return adj;
  };
}

const _tailVecScratch = new Float32Array(EMERGENCY_OBS_DIM);

function tailValuesForTopStrategies(worldState, plan, pc, context, k = 6) {
  const values = new Map();
  if (!pc.policy || !pc.window) return values;
  const base = pc.window.frames;
  const winSize = pc.window.size;
  const sorted = plan.rollouts
    .filter((r) => r.strategyIndex >= 0 && r.variantOf === null)
    .sort((a, b) => a.cumulativeRisk - b.cumulativeRisk);
  const candidates = sorted.slice(0, k);
  if (candidates.length === k && sorted.length > k) {
    const kthRisk = candidates[k - 1].cumulativeRisk;
    for (let i = k; i < sorted.length && Math.abs(sorted[i].cumulativeRisk - kthRisk) <= 1e-9; i++) {
      candidates.push(sorted[i]);
    }
  }
  const flatBuf = winSize === EMERGENCY_TEMPORAL_WINDOW ? _tailFlatScratch : new Float32Array(winSize * EMERGENCY_OBS_DIM);
  const prevCount = Math.max(0, base.length - 1);
  for (let slot = 0; slot < winSize - 1; slot++) {
    const src = prevCount === 0 ? null : base[Math.max(0, prevCount - (winSize - 1) + slot)] ?? base[0];
    if (src) flatBuf.set(src, slot * EMERGENCY_OBS_DIM);
  }
  for (const r of candidates) {
    const tailVec = projectObservationAtTail(worldState, r, _tailVecScratch);
    if (prevCount === 0) {
      for (let slot = 0; slot < winSize - 1; slot++) flatBuf.set(tailVec, slot * EMERGENCY_OBS_DIM);
    }
    flatBuf.set(tailVec, (winSize - 1) * EMERGENCY_OBS_DIM);
    const res = invokeTemporalPolicy(pc.policy, flatBuf, tailVec, { worldState, context, tail: true, hiddenState: pc.current?.hiddenState ?? null });
    if (res && res.value !== null) values.set(r.strategyIndex, res.value);
  }
  return values;
}

function mirrorPartnerStrategyIndex(idx) {
  if (idx >= 3 && idx <= 12) return idx % 2 === 1 ? idx + 1 : idx - 1;
  return idx;
}

function runHybridPlanner(architecture, worldState, context, plannerOptions, extras) {
  const pc = mappedPolicyContext(worldState, context);
  const prior = pc.current?.probs ? Array.from(pc.current.probs) : null;
  const order = prior ? Object.fromEntries(Array.from({ length: STRATEGY_COUNT }, (_, i) => [i, -prior[i]])) : null;
  // 1) evaluate every strategy once (priority order by RL prior)
  const first = planEmergencyStrategies(worldState, { ...plannerOptions, order, refineTopK: 0, evaluateNoIntervention: true });
  // 1b) the policy's own continuous action (trims) is evaluated symmetrically so Z2 ties never favor Left over Right
  if (pc.current && pc.current.strategyIndex !== MAINTAIN_STRATEGY_INDEX && pc.current.continuousTrim) {
    const idxA = pc.current.strategyIndex;
    const idxB = mirrorPartnerStrategyIndex(idxA);
    const trimIndices = idxB !== idxA ? [idxA, idxB] : [idxA];
    for (const tIdx of trimIndices) {
      const baseStrategy = RECOVERY_STRATEGY_CATALOG[tIdx];
      const trimParams = trimToParams(pc.current.continuousTrim, baseStrategy);
      if (!trimParams) continue;
      const variant = { ...baseStrategy, variantOf: baseStrategy.index, id: `${baseStrategy.id}~rl-trim` };
      const r = rolloutCandidateStrategy(worldState, variant, {
        predictor: plannerOptions.predictor ?? "probabilistic",
        residualModel: plannerOptions.residualModel ?? null,
        horizonS: plannerOptions.horizonS,
        dt: plannerOptions.dt,
        params: trimParams,
        allowGroundTruthOracle: plannerOptions.allowGroundTruthOracle,
      });
      r.params = trimParams;
      r.refinedFrom = baseStrategy.id;
      first.rollouts.push(r);
    }
  }
  // 2) RL value bootstrap at the rollout tails + prior shaping,
  // 3) continuous refinement around the top proposals (re-using the evaluated rollouts)
  const valueMap = tailValuesForTopStrategies(worldState, first, pc, context);
  const adjust = rlScoreAdjust(prior, valueMap, context.valueScale ?? 1);
  const effectiveTopK =
    context.refineTopK === 0
      ? 0
      : plannerOptions.refineTopK !== undefined
        ? Math.max(context.refineTopK ?? plannerOptions.refineTopK, plannerOptions.refineTopK)
        : (context.refineTopK ?? 3);
  const plan = planEmergencyStrategies(worldState, {
    ...plannerOptions,
    order,
    refineTopK: effectiveTopK,
    scoreAdjust: adjust,
    precomputed: { rollouts: first.rollouts, humanContinue: first.humanContinue },
    includePrediction: context.includePrediction === true,
  });
  plan.computeMs += first.computeMs;
  return decisionFromPlan(architecture, worldState, plan, {
    ...extras,
    rl: {
      used: Boolean(pc.current),
      policyAvailable: Boolean(pc.policy),
      priorTop: prior ? prior.indexOf(Math.max(...prior)) : null,
      priorEntropy: prior ? roundTo(-prior.reduce((s, p) => s + (p > 0 ? p * Math.log(p) : 0), 0), 3) : null,
      stateValue: pc.current?.value ?? null,
      tailValuesUsed: valueMap.size,
      priorWeight: PRIOR_WEIGHT,
      valueWeight: VALUE_WEIGHT,
    },
  });
}

export const CandidateD_HybridRlDecisionModel = Object.freeze({
  id: DECISION_CANDIDATE_ARCHITECTURES.CANDIDATE_D_HYBRID_RL_DECISION_MODEL,
  name: ARCHITECTURE_NAMES[DECISION_CANDIDATE_ARCHITECTURES.CANDIDATE_D_HYBRID_RL_DECISION_MODEL],
  usesRolloutSearch: true,
  /** RL prior + tail-value bootstrap over a full 15-strategy probabilistic evaluation with continuous refinement. */
  decide(worldState, context = {}) {
    assertLegalWorldState(worldState, context);
    return runHybridPlanner(
      DECISION_CANDIDATE_ARCHITECTURES.CANDIDATE_D_HYBRID_RL_DECISION_MODEL,
      worldState,
      context,
      {
        predictor: context.predictor ?? "probabilistic",
        previousStrategyIndex: context.previousStrategyIndex,
        allowGroundTruthOracle: context.allowGroundTruthOracle,
        horizonS: context.horizonS,
        dt: context.dt,
        maxRollouts: context.maxRollouts,
        refineTopK: context.refineTopK === 0 ? 0 : (context.refineTopK ?? 3),
      },
      { worldModel: { kind: WORLD_MODEL_IDS.PROBABILISTIC, residualModelTrained: false } },
    );
  },
});

let defaultResidualModel = null;

export const CandidateE_LearnedWorldModelPlanner = Object.freeze({
  id: DECISION_CANDIDATE_ARCHITECTURES.CANDIDATE_E_LEARNED_WORLD_MODEL_PLANNER,
  name: ARCHITECTURE_NAMES[DECISION_CANDIDATE_ARCHITECTURES.CANDIDATE_E_LEARNED_WORLD_MODEL_PLANNER],
  usesRolloutSearch: true,
  /** LearnedResidualWorldModel + probabilistic multi-step planning + RL value guidance (optional). */
  decide(worldState, context = {}) {
    assertLegalWorldState(worldState, context);
    const model = context.residualModel ?? (defaultResidualModel ??= new LearnedResidualWorldModel({ seed: 1 }));
    return runHybridPlanner(
      DECISION_CANDIDATE_ARCHITECTURES.CANDIDATE_E_LEARNED_WORLD_MODEL_PLANNER,
      worldState,
      context,
      {
        predictor: "learned",
        residualModel: model,
        previousStrategyIndex: context.previousStrategyIndex,
        allowGroundTruthOracle: context.allowGroundTruthOracle,
        horizonS: context.horizonS,
        dt: context.dt,
        refineTopK: context.refineTopK === 0 ? 0 : (context.refineTopK ?? 3),
      },
      { worldModel: { kind: WORLD_MODEL_IDS.LEARNED, residualModelTrained: model.trainSteps > 0, trainSteps: model.trainSteps } },
    );
  },
});

// ----------------------------------------------------------------------------------------------
// Reactive comparison baselines
// ----------------------------------------------------------------------------------------------

export const AEB_TTC_THRESHOLD_S = 1.9;
export const REACTIVE_STEER_BRAKE_TTC_S = 2.2;

const NO_ACTION_STRATEGY_ID = "NO_ACTION";

function baselineDecision(id, name, worldState, context, strategyRef, intervene, reason) {
  const strategy = resolveStrategy(strategyRef);
  const reportStrategy = strategy ?? HUMAN_CONTINUE_STRATEGY;
  let rollout = null;
  if (context.includeRollout !== false) {
    try {
      rollout = rolloutCandidateStrategy(worldState, reportStrategy, { predictor: "probabilistic", allowGroundTruthOracle: context.allowGroundTruthOracle });
    } catch {
      rollout = null;
    }
  }
  return baseDecision(id, worldState, {
    candidateName: name,
    strategyIndex: strategy ? strategy.index : -1,
    strategyId: strategy ? strategy.id : NO_ACTION_STRATEGY_ID,
    strategyLabel: strategy ? strategy.label : "No intervention",
    family: strategy ? strategy.family : "none",
    intervene,
    interventionReason: reason,
    confidence: 1,
    accepted: rollout ? rollout.accepted : null,
    rejectionReason: rollout ? rollout.rejectionReason : null,
    unavoidableEmergency: false,
    command: intervene && strategy ? strategyCommandFromWorldState(worldState, strategy) : null,
    rollout,
    baselineRisk: null,
    evaluations: [],
    activePlan: null,
    reactive: true,
    note: "Reactive baseline: no multi-step consequence search, no rear-pileup projection.",
  });
}

export const NoInterventionBaseline = Object.freeze({
  id: "no-intervention",
  name: "No intervention (driver continues)",
  usesRolloutSearch: false,
  decide(worldState, context = {}) {
    assertLegalWorldState(worldState, context);
    return baselineDecision(NoInterventionBaseline.id, NoInterventionBaseline.name, worldState, context, null, false, "baseline-never-intervenes");
  },
});

export const ReactiveAebBaseline = Object.freeze({
  id: "reactive-aeb",
  name: "Reactive AEB (frontal TTC < 1.9 s -> full brake)",
  usesRolloutSearch: false,
  decide(worldState, context = {}) {
    assertLegalWorldState(worldState, context);
    const state = context.baselineState ?? null;
    const ttc = worldState.hazards.linearFrontTtcS ?? worldState.hazards.frontTtcS;
    const latched = state?.aebLatched === true && worldState.ego.speed > 0.3;
    const trigger = ttc < AEB_TTC_THRESHOLD_S || latched;
    if (state) state.aebLatched = trigger && worldState.ego.speed > 0.3;
    return baselineDecision(
      ReactiveAebBaseline.id, ReactiveAebBaseline.name, worldState, context,
      trigger ? EMERGENCY_BRAKING_STRATEGY_INDEX : null,
      trigger,
      trigger ? `frontal-ttc-${roundTo(ttc, 2)}s-below-${AEB_TTC_THRESHOLD_S}s` : "frontal-ttc-above-threshold",
    );
  },
});

export const ReactiveSteerBrakeBaseline = Object.freeze({
  id: "reactive-steer-brake",
  name: "Reactive steer + brake (myopic one-step adjacent-ray escape)",
  usesRolloutSearch: false,
  decide(worldState, context = {}) {
    assertLegalWorldState(worldState, context);
    const byId = Object.create(null);
    for (const c of worldState.corridors) byId[c.id] = c;
    const ttc = worldState.hazards.linearFrontTtcS ?? worldState.hazards.frontTtcS;
    const trigger = ttc < REACTIVE_STEER_BRAKE_TTC_S;
    let strategy = null;
    let reason = "frontal-ttc-above-threshold";
    if (trigger) {
      const left = Math.max(byId.SLIGHT_LEFT.freeDistanceM, byId.MID_LEFT.freeDistanceM);
      const right = Math.max(byId.SLIGHT_RIGHT.freeDistanceM, byId.MID_RIGHT.freeDistanceM);
      const center = byId.CENTER.freeDistanceM;
      if (Math.max(left, right) > center + 4 && Math.max(left, right) >= 8) {
        strategy = left >= right ? REACTIVE_STEER_BRAKE_LEFT : REACTIVE_STEER_BRAKE_RIGHT;
        reason = "myopic-adjacent-ray-steer-with-brake";
      } else {
        strategy = RECOVERY_STRATEGY_CATALOG[EMERGENCY_BRAKING_STRATEGY_INDEX];
        reason = "no-adjacent-escape-brake-only";
      }
    }
    return baselineDecision(ReactiveSteerBrakeBaseline.id, ReactiveSteerBrakeBaseline.name, worldState, context, strategy, trigger, reason);
  },
});

// ----------------------------------------------------------------------------------------------
// Registry and uniform decideEmergencyStrategy adapter
// ----------------------------------------------------------------------------------------------

export const EMERGENCY_DECISION_CANDIDATES = Object.freeze({
  [DECISION_CANDIDATE_ARCHITECTURES.CANDIDATE_A_EXISTING_BASELINE]: CandidateA_ExistingBaselineAdapter,
  [DECISION_CANDIDATE_ARCHITECTURES.CANDIDATE_B_TEMPORAL_RL]: CandidateB_TemporalRlAdapter,
  [DECISION_CANDIDATE_ARCHITECTURES.CANDIDATE_C_EXPLICIT_RISK_PLANNER]: CandidateC_ExplicitRiskPlanner,
  [DECISION_CANDIDATE_ARCHITECTURES.CANDIDATE_D_HYBRID_RL_DECISION_MODEL]: CandidateD_HybridRlDecisionModel,
  [DECISION_CANDIDATE_ARCHITECTURES.CANDIDATE_E_LEARNED_WORLD_MODEL_PLANNER]: CandidateE_LearnedWorldModelPlanner,
  "no-intervention": NoInterventionBaseline,
  "reactive-aeb": ReactiveAebBaseline,
  "reactive-steer-brake": ReactiveSteerBrakeBaseline,
});

let selectedMultistepCandidateId = DECISION_CANDIDATE_ARCHITECTURES.CANDIDATE_D_HYBRID_RL_DECISION_MODEL;

/** Choose which planning candidate the benchmark id "selected-multistep-decision-model" resolves to. */
export function setSelectedMultistepCandidate(candidateRef) {
  const cand = resolveCandidate(candidateRef);
  if (!cand.usesRolloutSearch) throw new Error("The selected multi-step decision model must be a rollout-search candidate (C, D or E)");
  selectedMultistepCandidateId = cand.id;
  return cand.id;
}

const CANDIDATE_ALIASES = Object.freeze({
  a: DECISION_CANDIDATE_ARCHITECTURES.CANDIDATE_A_EXISTING_BASELINE,
  b: DECISION_CANDIDATE_ARCHITECTURES.CANDIDATE_B_TEMPORAL_RL,
  c: DECISION_CANDIDATE_ARCHITECTURES.CANDIDATE_C_EXPLICIT_RISK_PLANNER,
  d: DECISION_CANDIDATE_ARCHITECTURES.CANDIDATE_D_HYBRID_RL_DECISION_MODEL,
  e: DECISION_CANDIDATE_ARCHITECTURES.CANDIDATE_E_LEARNED_WORLD_MODEL_PLANNER,
  "existing-yarab-baseline": DECISION_CANDIDATE_ARCHITECTURES.CANDIDATE_A_EXISTING_BASELINE,
  "temporal-model-free-rl": DECISION_CANDIDATE_ARCHITECTURES.CANDIDATE_B_TEMPORAL_RL,
  none: "no-intervention",
  aeb: "reactive-aeb",
  "steer-brake": "reactive-steer-brake",
});

export function resolveCandidate(ref) {
  if (ref && typeof ref === "object" && typeof ref.decide === "function") return ref;
  const key = String(ref ?? "").toLowerCase();
  if (key === "selected-multistep-decision-model") return EMERGENCY_DECISION_CANDIDATES[selectedMultistepCandidateId];
  const id = EMERGENCY_DECISION_CANDIDATES[ref] ? ref : CANDIDATE_ALIASES[key] ?? key;
  const cand = EMERGENCY_DECISION_CANDIDATES[id];
  if (!cand) throw new Error(`Unknown emergency decision candidate: ${String(ref)}`);
  return cand;
}

/**
 * Uniform adapter over every competing candidate and baseline.
 * context: { candidate, temporalPolicy, residualModel, world, scanner, ensemble, replanner,
 *            allowGroundTruthOracle, previousStrategyIndex, baselineState, ... }
 * With `context.replanner` the decision is produced through the closed-loop replanner.
 */
export function decideEmergencyStrategy(worldState, context = {}) {
  const candidate = resolveCandidate(context.candidate ?? context.candidateId ?? context.architecture ?? DECISION_CANDIDATE_ARCHITECTURES.CANDIDATE_C_EXPLICIT_RISK_PLANNER);
  assertLegalWorldState(worldState, context);
  if (context.replanner) return context.replanner.step(worldState, { ...context, candidate });
  return candidate.decide(worldState, context);
}

// ----------------------------------------------------------------------------------------------
// Closed-loop replanning with an active plan
// ----------------------------------------------------------------------------------------------

export const REPLAN_DEVIATION_M = 1.1;
export const REPLAN_RISK_SPIKE = 0.35;

export function isWorldStateCalmForMonitoring(worldState) {
  const hz = worldState?.hazards;
  if (!hz) return false;
  return (
    (hz.frontTtcS ?? 6) >= 3.8 &&
    (hz.rearTtcS ?? 6) >= 2.8 &&
    !hz.cutInThreat &&
    !hz.vruInPath &&
    (hz.criticalHazardScore ?? 0) < 0.12 &&
    (hz.emergingHazardScore ?? 0) < 0.16 &&
    (hz.conflictScore ?? 0) < 0.15 &&
    !hz.centerBlocked &&
    !hz.allForwardSealed &&
    (hz.occlusionMaxProb ?? 0) < HIGH_RISK_ZONE_PROB
  );
}

function cloneCtx(ctx, worldState, ageS) {
  const out = {
    ...ctx,
    targets: ctx.targets.slice(),
    normSteer: clamp(worldState.ego.steer, -1, 1),
    urgentFront: (worldState.hazards?.frontTtcS ?? 99) < 1.75 || Boolean(worldState.hazards?.cutInThreat),
    timeOffsetS: ageS,
    steerSaturatedSteps: 0,
    cmdDrive: { steer: 0, targetSpeed: 0, gear: 1, stageIndex: 0, coasting: false, reason: "stage1-immediate", brake: 0, surface: null },
    cmdBrake: { steer: 0, targetSpeed: 0, gear: 1, stageIndex: 0, coasting: false, reason: "stage1-immediate", brake: 0, surface: null, decelerationMps2: 1 },
  };
  if (ctx.seq) {
    // Monitoring re-rollouts of a committed sequence must never advance the live plan's segment state.
    out.seq = {
      active: ctx.seq.active,
      subs: ctx.seq.subs.map((s) => ({
        ...s,
        targets: s.targets.slice(),
        urgentFront: out.urgentFront,
        steerSaturatedSteps: 0,
        ...freshCmdBuffers(),
      })),
    };
  }
  return out;
}

/** Copy of a (possibly sequence) strategy context re-anchored at plan age `ageS` (monitoring rollouts). */
export function cloneStrategyContext(ctx, worldState, ageS) {
  return cloneCtx(ctx, worldState, ageS);
}

function lerpTrack(arr, dt, t) {
  const f = clamp(t / dt, 0, arr.length - 1);
  const i0 = Math.floor(f), i1 = Math.min(arr.length - 1, i0 + 1);
  return arr[i0] + (arr[i1] - arr[i0]) * (f - i0);
}

function plannedCorridorIds(strategy) {
  const side = Math.sign(strategy.lateralOffsetM ?? 0);
  if (side > 0) return ["SLIGHT_LEFT", "MID_LEFT"];
  if (side < 0) return ["SLIGHT_RIGHT", "MID_RIGHT"];
  if (strategy.family === SEQUENCE_FAMILY) {
    return strategy.segments.every((s) => s.strategy.family === "maintain" || s.strategy.family === "decelerate") ? ["CENTER"] : [];
  }
  return strategy.family === "maintain" || strategy.family === "decelerate" ? ["CENTER"] : [];
}

/**
 * Closed-loop replanner. Keeps an `activePlan` ({ selectedStrategy, stageIndex, planAgeS,
 * replanCount, lastReplanReason }) and replans immediately when a relied-upon corridor closes,
 * a participant deviates from its prediction by > 1.1 m (two consecutive checks), or the committed
 * strategy's risk spikes by > 0.35. New plans start from the live steering state (continuity).
 */
function corridorPassableMask(ws) {
  let mask = 0;
  const corrs = ws?.corridors;
  if (!corrs) return 0;
  const n = Math.min(corrs.length, 16);
  for (let i = 0; i < n; i++) {
    if (corrs[i]?.passable) mask |= 1 << i;
  }
  return mask;
}

export function createEmergencyReplanner(options = {}) {
  const st = {
    plan: null,
    replanCount: 0,
    lastReplanReason: null,
    lastTS: null,
    lastReplanTS: -1e9,
    lastReplanCheckTS: -1e9,
    lastReplanCheckScanTick: -999,
    lastRejectedReplanTS: -1e9,
    lastRejectedReason: null,
    lastRejectedCorridorMask: 0,
    lastRejectedCutIn: false,
    lastRejectedVru: false,
    lastNonInterveneScanTick: -999,
    lastNonInterveneDecision: null,
    lastRiskTS: -1e9,
    lastRiskScanTick: -999,
    deviationStreak: 0,
  };

  const corridorMap = (ws) => {
    const m = Object.create(null);
    for (const c of ws.corridors) m[c.id] = c;
    return m;
  };

  function publicPlan() {
    const p = st.plan;
    if (!p) return null;
    return {
      selectedStrategy: p.selectedStrategy,
      selectedStrategyIndex: p.strategyIndex,
      stageIndex: p.stageIndex,
      planAgeS: roundTo(p.planAgeS, 3),
      replanCount: st.replanCount,
      lastReplanReason: st.lastReplanReason,
      horizonS: p.horizonS,
    };
  }

  function startPlan(ws, decision, tS) {
    const rollout = decision.rollout;
    const strategy = rollout.strategyDef ?? RECOVERY_STRATEGY_CATALOG[decision.strategyIndex];
    const params = rollout.params ?? {};
    const ctx = createStrategyContext(ws, strategy, { params });
    const predicted = new Map();
    const pred = rollout.prediction;
    if (pred) {
      for (const part of pred.participants) predicted.set(part.trackId, { x: part.branches[0].x, z: part.branches[0].z, dt: pred.stepDt });
    }
    const byId = corridorMap(ws);
    const ids = plannedCorridorIds(strategy);
    st.plan = {
      strategy,
      strategyIndex: decision.strategyIndex,
      selectedStrategy: decision.strategyId,
      startTS: tS,
      planAgeS: 0,
      stageIndex: 0,
      ctx,
      params,
      horizonS: rollout.horizonS ?? DEFAULT_HORIZON_S,
      predicted,
      predictedAnchorTS: tS,
      warmupReanchored: tS >= 0.095,
      baselineRisk: rollout.cumulativeRisk,
      lastRisk: rollout.cumulativeRisk,
      corridorIds: ids,
      committedPassable: ids.some((id) => byId[id]?.passable),
      initiallyAccepted: Boolean(rollout.accepted),
      hadInitialHardViolation: (rollout.hardViolations?.length ?? 0) > 0,
      // Parallel Futures: a contingent plan executes only its shared trunk until the branch point, then
      // re-decides with the newly observed state; PF plans also re-observe periodically.
      reconsiderAtS: Number.isFinite(decision.reconsiderAtS) ? decision.reconsiderAtS : null,
      branchPointHandled: false,
      periodicReplanS: Number.isFinite(decision.periodicReplanS) ? decision.periodicReplanS : null,
      lastPeriodicAgeS: 0,
      decision,
    };
    st.deviationStreak = 0;
    st.lastRiskTS = tS;
    st.lastRejectedReplanTS = -1e9;
    st.lastRejectedReason = null;
    st.lastRejectedCorridorMask = 0;
    st.lastRejectedCutIn = false;
    st.lastRejectedVru = false;
  }

  function detectTrigger(ws, tS) {
    const plan = st.plan;
    const age = tS - plan.startTS;
    if (plan.reconsiderAtS !== null && !plan.branchPointHandled && age >= plan.reconsiderAtS) {
      plan.branchPointHandled = true;
      return "contingency-branch-point";
    }
    if (plan.periodicReplanS !== null && age - plan.lastPeriodicAgeS >= plan.periodicReplanS) {
      plan.lastPeriodicAgeS = age;
      return "periodic-reobserve";
    }
    // 1) a corridor the plan relies on closed while en route, OR CENTER in the newly captured lane became blocked
    if (age >= 0.36) {
      const shift = (ws.ego.x - plan.ctx.startX) * plan.ctx.refCos - (ws.ego.z - plan.ctx.startZ) * plan.ctx.refSin;
      const target = plan.ctx.targets[0] ?? 0;
      const headToward = angleDelta(ws.ego.heading, plan.ctx.refHeading) * Math.sign(target || 1);
      const enRoute = Math.abs(target) < 0.2 || Math.abs(shift) < 0.78 * Math.abs(target);
      const byId = corridorMap(ws);
      const sameSideMergeClosing = Boolean(ws.hazards?.cutInThreat) && (ws.hazards?.cutInSide ?? 0) * target > 0;
      const noseAimedOpen =
        headToward > 0.08 &&
        Math.abs(shift) > 0.55 &&
        Boolean(byId.CENTER?.passable) &&
        (byId.CENTER?.freeDistanceM ?? 0) >= 24 &&
        !sameSideMergeClosing;
      const corridorSafe = (id) => {
        const freeM = byId[id]?.freeDistanceM ?? 0;
        const openNow = Boolean(byId[id]?.passable) || (age < 1.35 && freeM >= 22);
        const ttcOk = age > 0.74 || (byId[id]?.closingTtcS ?? 99) >= 1.65 || (age < 1.35 && freeM >= 22);
        return openNow && ttcOk;
      };
      if (
        plan.corridorIds.length &&
        plan.committedPassable &&
        enRoute &&
        (sameSideMergeClosing || (!noseAimedOpen && !plan.corridorIds.some(corridorSafe)))
      ) {
        return "corridor-closed";
      }
      const hasRearFollower = (ws.participants ?? []).some(
        (p) => (p.relForwardM ?? 0) < -2 && (p.relForwardM ?? -99) > -35 && Math.abs(p.relRightM ?? 0) < 2.4,
      );
      const minCaptureAge = hasRearFollower ? 1.25 : 0.68;
      const vNow = ws.ego.speed ?? 0;
      const hsCenterClearInLane =
        vNow > 23.5 && (ws.hazards?.frontTtcS ?? 6) >= 3.5 && (byId.CENTER?.freeDistanceM ?? 99) > 26;
      const baseStopNeedM = Math.max(18, vNow <= 23.5 ? vNow * 1.85 : 43);
      const hsInLaneStopNeedM =
        vNow > 23.5 && (ws.hazards?.frontTtcS ?? 6) < 2.8
          ? Math.min(
              94,
              (vNow * vNow) / (2 * Math.max(2.5, (ws.ego.maxBrakeMps2 ?? 8) * 0.88)) + 0.4 * vNow + 3,
            )
          : 0;
      const stopNeedM = Math.max(baseStopNeedM, hsInLaneStopNeedM);
      if (
        !enRoute &&
        !hsCenterClearInLane &&
        age >= minCaptureAge &&
        plan.strategy.family !== "brake" &&
        ((byId.CENTER?.freeDistanceM ?? 99) < stopNeedM || (byId.CENTER?.closingTtcS ?? 99) < 2.65)
      ) {
        return "captured-lane-blocked";
      }
    }
    // Re-anchor linear track baseline once the 2nd 10 Hz range scan (tS >= 0.10 s) resolves participant velocities:
    // if the cold-start plan now collides with a moving adjacent vehicle, immediately trigger `committed-plan-unsafe`;
    // otherwise re-anchor `plan.predicted` to the velocity-resolved tracks.
    if (!plan.warmupReanchored && tS >= 0.10) {
      plan.warmupReanchored = true;
      const warmRoll = rolloutCandidateStrategy(ws, plan.strategy, {
        ctx: cloneCtx(plan.ctx, ws, age),
        horizonS: DEFAULT_HORIZON_S,
        predictor: options.riskPredictor ?? "probabilistic",
        includeTrajectory: false,
      });
      plan.lastCommittedRollout = warmRoll;
      plan.lastRisk = warmRoll.cumulativeRisk;
      if (!plan.hadInitialHardViolation && (warmRoll.hardViolations?.length ?? 0) > 0) {
        return "committed-plan-unsafe";
      }
      const warmPred = predictWorldProbabilisticMultiMode(ws, { horizonS: plan.horizonS });
      plan.predicted.clear();
      for (const part of warmPred.participants) {
        plan.predicted.set(part.trackId, { x: part.branches[0].x, z: part.branches[0].z, dt: warmPred.stepDt });
      }
      plan.predictedAnchorTS = tS;
      st.deviationStreak = 0;
    }
    // 2) unexpected cut-in / braking: observed participant deviates from the committed prediction
    const predAge = Math.max(0, tS - (plan.predictedAnchorTS ?? plan.startTS));
    let dev = 0;
    for (const p of ws.participants) {
      const pr = plan.predicted.get(p.trackId);
      if (!pr || !p.observed || p.confidence < 0.4 || p.positionStdM > 1.2) continue;
      if (Math.hypot(p.relForwardM, p.relRightM) > 45) continue;
      const d = Math.hypot(p.x - lerpTrack(pr.x, pr.dt, predAge), p.z - lerpTrack(pr.z, pr.dt, predAge));
      if (d > dev) dev = d;
    }
    st.deviationStreak = dev > REPLAN_DEVIATION_M ? st.deviationStreak + 1 : 0;
    if (st.deviationStreak >= 2) return "prediction-deviation";
    // 3) risk of the committed strategy spikes over its full receding horizon or becomes rejected
    const scanTickNow = ws.sources?.scanTick ?? -1;
    const urgentRiskCheck = Boolean(ws.hazards?.cutInThreat) || (ws.hazards?.frontTtcS ?? 99) < 1.5;
    const riskCadenceS = urgentRiskCheck ? 0.05 : 0.1;
    const newScanForRisk = urgentRiskCheck || scanTickNow < 0 || scanTickNow !== st.lastRiskScanTick || Boolean(ws.sources?.camera);
    if (newScanForRisk && tS - st.lastRiskTS >= riskCadenceS) {
      st.lastRiskTS = tS;
      st.lastRiskScanTick = scanTickNow;
      const r = rolloutCandidateStrategy(ws, plan.strategy, {
        ctx: cloneCtx(plan.ctx, ws, age),
        horizonS: DEFAULT_HORIZON_S,
        predictor: options.riskPredictor ?? "probabilistic",
        includeTrajectory: false,
      });
      const spikeVsBase = r.cumulativeRisk - plan.baselineRisk;
      const spikeVsPrev = r.cumulativeRisk - plan.lastRisk;
      plan.lastRisk = r.cumulativeRisk;
      plan.lastCommittedRollout = r;
      const minImpactStep = (r.harm?.impacts ?? []).reduce((m, im) => Math.min(m, im.step ?? 999), 999);
      const minOverlapStep = (r.harm?.impacts ?? []).reduce(
        (m, im) => (im.physicalOverlap && im.overlapStep >= 0 ? Math.min(m, im.overlapStep) : m),
        999,
      );
      const minImpactS = minImpactStep * (r.dt ?? DEFAULT_STEP_DT);
      const minOverlapS = minOverlapStep * (r.dt ?? DEFAULT_STEP_DT);
      const imminentThreat =
        minImpactS <= 0.95 &&
        (minOverlapS <= 0.95 || Boolean(ws.hazards?.cutInThreat) || (ws.hazards?.frontTtcS ?? 99) < 1.45);
      if (imminentThreat && (r.hardViolations?.length ?? 0) > 0) {
        return "committed-plan-unsafe";
      }
      const urgentHardViolation = age >= 1.25 || minOverlapS <= 1.20 || (minImpactS <= 1.20 && Boolean(ws.hazards?.cutInThreat));
      if (!plan.hadInitialHardViolation && (r.hardViolations?.length ?? 0) > 0 && urgentHardViolation) {
        return "committed-plan-unsafe";
      }
      if (urgentHardViolation && (spikeVsBase > 0.32 || spikeVsPrev > REPLAN_RISK_SPIKE)) return "risk-spike";
      if (urgentHardViolation && plan.initiallyAccepted && !r.accepted) return "seek-better-plan";
    }
    return null;
  }

  return {
    schema: "emergency-replanner-v1",
    get activePlan() {
      return publicPlan();
    },
    reset() {
      st.plan = null;
      st.replanCount = 0;
      st.lastReplanReason = null;
      st.lastTS = null;
      st.lastReplanTS = -1e9;
      st.lastReplanCheckTS = -1e9;
      st.lastReplanCheckScanTick = -999;
      st.lastRejectedReplanTS = -1e9;
      st.lastRejectedReason = null;
      st.lastRejectedCorridorMask = 0;
      st.lastRejectedCutIn = false;
      st.lastRejectedVru = false;
      st.lastNonInterveneScanTick = -999;
      st.lastNonInterveneDecision = null;
      st.lastRiskTS = -1e9;
      st.lastRiskScanTick = -999;
      st.deviationStreak = 0;
    },
    /** Advance one control tick and return the current decision with a fresh executable command. */
    step(worldState, context = {}) {
      assertLegalWorldState(worldState, context);
      const candidate = resolveCandidate(context.candidate ?? options.candidate ?? DECISION_CANDIDATE_ARCHITECTURES.CANDIDATE_C_EXPLICIT_RISK_PLANNER);
      const tS = worldState.tS;
      const dtTick = st.lastTS === null ? STEP : Math.max(1e-3, tS - st.lastTS);
      st.lastTS = tS;
      const scanTick = worldState.sources?.scanTick ?? -1;
      const hzNow = worldState.hazards ?? {};
      let decision = null;
      let replanned = false;
      let reason = null;

      if (!st.plan) {
        if (context.allowCalmSkip === true && isWorldStateCalmForMonitoring(worldState)) {
          const maintainStrat = RECOVERY_STRATEGY_CATALOG[MAINTAIN_STRATEGY_INDEX];
          return baseDecision(candidate.id, worldState, {
            strategyIndex: MAINTAIN_STRATEGY_INDEX,
            strategyId: maintainStrat.id,
            strategyLabel: maintainStrat.label,
            family: maintainStrat.family,
            intervene: false,
            interventionReason: "calm-cruise-fast-path",
            confidence: 1,
            accepted: true,
            rejectionReason: null,
            unavoidableEmergency: false,
            minimumRiskMitigation: false,
            command: null,
            rollout: null,
            baselineRisk: 0,
            evaluations: [],
            computeMs: 0,
            activePlan: null,
            replanned: false,
          });
        }
        if (
          st.lastNonInterveneDecision &&
          scanTick >= 0 &&
          scanTick === st.lastNonInterveneScanTick &&
          !worldState.sources?.camera &&
          (hzNow.frontTtcS ?? 6) >= 2.1 &&
          !hzNow.cutInThreat &&
          !hzNow.vruInPath &&
          !hzNow.allForwardSealed
        ) {
          return {
            ...st.lastNonInterveneDecision,
            tick: worldState.tick,
            tS,
            activePlan: null,
            replanned: false,
          };
        }
        const decideCtx = { ...context, includePrediction: true, candidate: undefined, replanner: undefined };
        decision = candidate.decide(worldState, decideCtx);
        if (decision.intervene && decision.rollout) {
          st.replanCount = 0;
          st.lastReplanReason = "initial-commit";
          st.lastNonInterveneDecision = null;
          st.lastNonInterveneScanTick = -999;
          startPlan(worldState, decision, tS);
          st.lastReplanTS = tS;
          st.lastReplanCheckTS = tS;
          st.lastReplanCheckScanTick = scanTick;
          replanned = true;
        } else {
          st.lastNonInterveneScanTick = scanTick;
          st.lastNonInterveneDecision = decision;
          return { ...decision, activePlan: null, replanned: false };
        }
      } else {
        const plan = st.plan;
        plan.planAgeS = tS - plan.startTS;
        const fastCooldown = Boolean(hzNow.cutInThreat) || (hzNow.frontTtcS ?? 99) < 1.4;
        const effCooldownS = fastCooldown ? Math.min(options.cooldownS ?? 0.12, 0.05) : (options.cooldownS ?? 0.12);
        if (plan.planAgeS >= plan.horizonS) reason = "plan-horizon-complete";
        else if (tS - st.lastReplanTS >= effCooldownS) {
          reason = detectTrigger(worldState, tS);
        } else {
          st.deviationStreak = 0;
        }
        const sameScanAlreadyChecked =
          !fastCooldown &&
          scanTick >= 0 &&
          scanTick === st.lastReplanCheckScanTick &&
          !worldState.sources?.camera &&
          tS - st.lastReplanCheckTS < 0.11;
        if (reason && reason !== "plan-horizon-complete" && reason !== "contingency-branch-point" && sameScanAlreadyChecked) {
          reason = null;
        }
        const inLaneBrakePlan = plan.strategy.family === "brake";
        if (
          inLaneBrakePlan &&
          reason &&
          reason !== "plan-horizon-complete" &&
          reason !== "contingency-branch-point" &&
          !hzNow.hasLateralEscape &&
          tS - st.lastRejectedReplanTS < 0.45
        ) {
          const curMask = corridorPassableMask(worldState);
          if (
            (curMask & ~st.lastRejectedCorridorMask) === 0 &&
            (!hzNow.cutInThreat || st.lastRejectedCutIn) &&
            (!hzNow.vruInPath || st.lastRejectedVru)
          ) {
            reason = null;
            st.deviationStreak = 0;
          }
        }
        if (reason) {
          st.lastReplanCheckTS = tS;
          st.lastReplanCheckScanTick = scanTick;
          const curRoll =
            reason === "plan-horizon-complete"
              ? null
              : (plan.lastCommittedRollout ??
                rolloutCandidateStrategy(worldState, plan.strategy, {
                  ctx: cloneCtx(plan.ctx, worldState, plan.planAgeS),
                  horizonS: DEFAULT_HORIZON_S,
                  predictor: options.riskPredictor ?? "probabilistic",
                  includeTrajectory: false,
                }));
          const recentlyRejected = tS - st.lastRejectedReplanTS < 0.25 && plan.planAgeS > 0.35;
          const decideCtx = {
            ...context,
            includePrediction: true,
            candidate: undefined,
            replanner: undefined,
            previousStrategyIndex: plan.strategyIndex,
            ...(recentlyRejected && context.refineTopK !== 0 ? { refineTopK: 1 } : {}),
          };
          decision = candidate.decide(worldState, decideCtx);
          const hazardClear =
            worldState.hazards.criticalHazardScore < 0.15 &&
            worldState.hazards.emergingHazardScore < 0.25 &&
            !worldState.hazards.cutInThreat;
          if (!decision.intervene && (reason === "plan-horizon-complete" || (hazardClear && plan.planAgeS >= 0.65))) {
            st.plan = null;
            st.lastReplanReason = reason === "plan-horizon-complete" ? "plan-complete-hazard-cleared" : "hazard-cleared";
            return { ...decision, activePlan: null, replanned: false, interventionEnded: true };
          }
          const nextRoll = decision.rollout;
          const curHard = curRoll?.hardViolations?.length ?? 0;
          const nextHard = nextRoll?.hardViolations?.length ?? 99;
          const curLat = RECOVERY_STRATEGY_CATALOG[plan.strategyIndex]?.lateralOffsetM ?? 0;
          const nextLat = RECOVERY_STRATEGY_CATALOG[decision.strategyIndex]?.lateralOffsetM ?? 0;
          const signFlip = curLat * nextLat < 0;
          const worsensOverlap = Boolean(nextRoll?.physicalOverlap) && !curRoll?.physicalOverlap;
          const cutInFromOpposite =
            Boolean(worldState.hazards?.cutInThreat) && (worldState.hazards?.cutInSide ?? 0) * curLat <= 0;
          // At a contingency branch point the shared trunk kept both sides open: switching sides is the
          // purpose of the branch as long as the car has not yet moved laterally.
          const planShiftM =
            (worldState.ego.x - plan.ctx.startX) * plan.ctx.refCos - (worldState.ego.z - plan.ctx.startZ) * plan.ctx.refSin;
          const openBranchPoint = reason === "contingency-branch-point" && Math.abs(planShiftM) < 0.6;
          const abandoningLateralMidCutIn =
            plan.planAgeS < 1.25 &&
            Math.abs(curLat) > 1.5 &&
            Math.abs(nextLat) < 0.2 &&
            reason !== "corridor-closed" &&
            !openBranchPoint &&
            (Boolean(nextRoll?.physicalOverlap) || nextHard > 0 || cutInFromOpposite);
          const unsafeSignFlip =
            plan.planAgeS < 1.45 &&
            signFlip &&
            reason !== "corridor-closed" &&
            !openBranchPoint &&
            !(Boolean(curRoll?.physicalOverlap) && nextHard === 0 && Boolean(nextRoll?.accepted));
          const blockedTransition = worsensOverlap || abandoningLateralMidCutIn || unsafeSignFlip;
          const shouldCommitReplan =
            Boolean(nextRoll) &&
            (reason === "plan-horizon-complete" ||
              // Explicit physical corridor closure or captured-lane blockage -> immediately switch to safe alternative!
              ((reason === "corridor-closed" || reason === "captured-lane-blocked" || reason === "contingency-branch-point") &&
                !blockedTransition &&
                nextHard <= curHard &&
                decision.strategyId !== plan.selectedStrategy) ||
              // Significant prediction deviation or risk spike with safer replacement -> switch cleanly
              ((reason === "prediction-deviation" || reason === "risk-spike") &&
                !blockedTransition &&
                nextHard <= curHard &&
                decision.strategyId !== plan.selectedStrategy &&
                nextRoll.cumulativeRisk < (curRoll?.cumulativeRisk ?? 99) - 0.08) ||
              // Current plan now collides / violates a hard rule -> must replan if next is better or safer!
              (curHard > 0 &&
                !blockedTransition &&
                (nextHard < curHard || nextRoll.cumulativeRisk < (curRoll?.cumulativeRisk ?? 99) - 0.05)) ||
              // Current plan has soft-only violation -> upgrade if next is fully accepted without worse hard violations
              (!curRoll?.accepted && nextRoll.accepted && nextHard <= curHard && !blockedTransition) ||
              // Current plan is still safe -> only refine in same direction with substantial risk reduction
              (curHard === 0 && nextHard === 0 && !signFlip && decision.strategyIndex !== plan.strategyIndex &&
                nextRoll.cumulativeRisk < (curRoll?.cumulativeRisk ?? 0) - 0.25));
          if (shouldCommitReplan) {
            st.replanCount++;
            st.lastReplanReason = reason;
            startPlan(worldState, decision, tS);
            st.lastReplanTS = tS;
            replanned = true;
          } else {
            if (reason === "prediction-deviation" && curRoll?._pred) {
              plan.predicted.clear();
              for (const part of curRoll._pred.participants) {
                plan.predicted.set(part.trackId, { x: part.branches[0].x, z: part.branches[0].z, dt: curRoll._pred.stepDt });
              }
              plan.predictedAnchorTS = tS;
            }
            st.lastRejectedReplanTS = tS;
            st.lastRejectedReason = reason;
            st.lastRejectedCorridorMask = corridorPassableMask(worldState);
            st.lastRejectedCutIn = Boolean(hzNow.cutInThreat);
            st.lastRejectedVru = Boolean(hzNow.vruInPath);
            st.deviationStreak = 0;
            decision = null;
          }
        }
      }

      const plan = st.plan;
      plan.planAgeS = tS - plan.startTS;
      plan.stageIndex = stageIndexAt(plan.planAgeS);
      if (
        plan.stageIndex >= 1 &&
        (worldState.hazards?.frontTtcS ?? 99) > 2.8 &&
        !worldState.hazards?.vruInPath &&
        !worldState.hazards?.centerBlocked
      ) {
        let rearInLaneV = (worldState.hazards?.rearClosingSpeedMps ?? 0) > 0.5
          ? worldState.ego.speed + worldState.hazards.rearClosingSpeedMps
          : 0;
        const sh = Math.sin(worldState.ego.heading), ch = Math.cos(worldState.ego.heading);
        for (const p of worldState.participants ?? []) {
          if (p.kind === "pedestrian" || p.relForwardM >= 0 || p.relForwardM < -18 || Math.abs(p.relRightM) > 2.0) continue;
          const vF = (p.vx ?? 0) * sh + (p.vz ?? 0) * ch;
          if (vF > rearInLaneV) rearInLaneV = vF;
        }
        if (rearInLaneV > 4.0) {
          plan.ctx.rearMatchSpeedMps = Math.max(
            plan.ctx.rearMatchSpeedMps ?? 0,
            Math.min(worldState.ego.maxSpeedMps ?? 24, rearInLaneV + 0.8),
          );
        }
      }
      const probe = createProbe(worldState);
      const cmd = computeEmergencyStrategyCommand(plan.strategy, plan.ctx, probe, dtTick, plan.planAgeS);
      const command = finalizeCommand(cmd, plan.ctx);
      const base = decision ?? plan.decision;
      return {
        ...base,
        tick: worldState.tick,
        tS,
        intervene: true,
        command,
        replanned,
        replanReason: replanned ? st.lastReplanReason : null,
        activePlan: publicPlan(),
      };
    },
  };
}

export const EMERGENCY_DECISION_CANDIDATES_VERSION = EMERGENCY_INTELLIGENCE_VERSION;

export async function createHeldoutController(options = {}) {
  const mod = await import("./emergency-integrated-controller.js");
  const { temporalPolicy: defPpo, residualWorldModel: defWm } = mod.getDefaultEmergencyModels();
  if ((!defPpo || !defWm) && typeof process !== "undefined" && process.versions?.node) {
    const fsSpec = `node:${"fs"}`;
    const pathSpec = `node:${"path"}`;
    const fs = await import(fsSpec);
    const path = await import(pathSpec);
    const root = path.resolve(process.cwd());
    const ppoPath = path.join(root, "public/threejs/emergency-intervention-ppo-v1.json");
    const wmPath = path.join(root, "public/threejs/emergency-world-model-v1.json");
    let loadedPpo = defPpo;
    let loadedWm = defWm;
    if (!loadedPpo && fs.existsSync(ppoPath)) {
      const { EmergencyTemporalActorCritic } = await import("./emergency-temporal-ppo.js");
      loadedPpo = EmergencyTemporalActorCritic.fromJSON(JSON.parse(fs.readFileSync(ppoPath, "utf8")));
    }
    if (!loadedWm && fs.existsSync(wmPath)) {
      const { LearnedResidualWorldModel } = await import("./emergency-world-state.js");
      loadedWm = LearnedResidualWorldModel.fromJSON(JSON.parse(fs.readFileSync(wmPath, "utf8")));
    }
    mod.setDefaultEmergencyModels({ temporalPolicy: loadedPpo, residualWorldModel: loadedWm });
  }
  return mod.createIntegratedEmergencyController({
    systemId: "selected-multistep-decision-model",
    recordTrace: false,
    ...options,
  });
}

