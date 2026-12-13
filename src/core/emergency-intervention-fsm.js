/**
 * 8-state human-driving emergency intervention FSM and independent safety layer for Ya Rab Ostorha —
 * Autonomous Emergency Decision Intelligence.
 *
 *   MANUAL_DRIVING -> RISK_MONITORING -> EMERGING_HAZARD -> CRITICAL_HAZARD -> AUTONOMOUS_INTERVENTION
 *     -> ACTIVE_RECOVERY -> STABILIZATION -> SAFE_HANDOVER -> MANUAL_DRIVING
 *
 * Authority (how much of the final command comes from the AI) is rate-limited (default 5.5 per second) and
 * the applied steering / braking are slew-limited, so no command can jump in a single frame. A fixed
 * "independent safety layer" certifies every AI-contributed command against physical limits (steering
 * rate, braking, tyre friction circle), VRU sanctuary, road boundary, rear-impact brake cap and
 * uncertainty / occlusion, and records who contributed what so benchmarks can show the guardrail is not
 * secretly doing all the work.
 *
 * Interfaces
 *   - `EmergencyInterventionFsm.step({ worldState, humanCommand, dt, tS })` -> { command, state, authority, ... }.
 *     `worldState` is a SafetyWorldState (ego-frame participants, road lane model, occlusion, uncertainty);
 *     `humanCommand` is a World-style command, a pedal command or `{ steer, aDem }`.
 *   - A proposer is any object `{ propose(ctx) -> { control, policyControl?, strategyId?, replanned?,
 *     replanReason?, predictedRisk?, finalLatM? }, reset?() }`. The default is the deterministic receding-horizon
 *     `createReferenceProposer()` over the 15-strategy catalog; an RL policy or T02's decision model plugs in here.
 *     Whatever it returns is certified by `certifyActionWithIndependentSafetyLayer` before it reaches the car.
 *   - `computeMinimumRiskFallback(worldState, currentControl)` when every strategy still collides.
 *   - `buildGroundTruthSafetyObservation` / `runEmergencyInterventionEpisode` are TEST HARNESS helpers: ground-truth
 *     observations are flagged `ground-truth-simulator-oracle` and `forbidGroundTruth: true` rejects them.
 *
 * Conventions: lateral positive = LEFT (steering-positive, +x at heading 0). A control is
 * `{ steer (rad), aDem (m/s^2, negative = braking) }`; the World-style command is
 * `{ steer, targetSpeed, decelerationMps2? }` and both convert through commandToControl / controlToCommand.
 * Participants carry forward / lateral position and relative velocity, never world coordinates or scenario labels.
 *
 * Research prototype: simulation-based emergency-intervention research, not a certified safety system.
 */
import { clamp, STEP } from "./config.js";
import { angleDelta } from "./geometry.js";
import { integrateVehicle, seedVehicleMotion } from "./vehicle.js";
import { hashSeed32 } from "./al-warraq-scenarios.js";
import {
  evaluateEmergencyEpisodeOutcome,
  getEmergencyRoadModel,
  getEmergencyScenarioHumanCommand,
  getEmergencyScenarioSensorConditions,
  stepStandaloneEmergencyScenario,
} from "./emergency-scenario-library.js";
import {
  INTERVENTION_STATES,
  OBSERVATION_PROVENANCE,
  RECOVERY_STRATEGY_CATALOG,
} from "../reinforcement/emergency-contracts.js";

export { INTERVENTION_STATES, OBSERVATION_PROVENANCE };

export const EMERGENCY_FSM_VERSION = "emergency-intervention-fsm-v1";

export const FSM_DEFAULTS = Object.freeze({
  maxAuthorityRatePerS: 5.5,
  emergingAuthorityCap: 0.18,
  handoverDurationS: 0.5,
  monitoringTtcS: 3.6,
  emergingTtcS: 2.6,
  criticalTtcS: 1.85,
  heavyCriticalTtcS: 2.5,
  monitoringRisk: 0.12,
  emergingRisk: 0.3,
  criticalRisk: 0.62,
  falsePositiveTtcS: 3.5,
  criticalPersistenceS: 0.05,
  clearHoldS: 0.6,
  interventionMinDwellS: 0.35,
  recoverMaxS: 6.0,
  maxHandoverDeferS: 8.0,
  stabilization: Object.freeze({ headingErrorRad: 0.07, yawRateRadS: 0.18, rearTtcS: 2.4, lateralClearanceM: 0.9, sustainS: 0.45, maxHoldS: 3.0 }),
  steerRateRadS: null,
  jerkLimitMps3: 40,
  calmSpeedFraction: 0.85,
  calmSpeedFloorMps: 6,
  trackHoldS: 0.8,
  trackNoisyGain: 0.2,
  traceLimit: 6000,
  forbidGroundTruth: false,
});

/* ----------------------------------------------------------------------------------------------
 * Small helpers
 * -------------------------------------------------------------------------------------------- */

const finite = (v, fallback) => (Number.isFinite(v) ? v : fallback);
const sgn = (v) => (v > 0 ? 1 : v < 0 ? -1 : 0);
const NORMALIZED = Symbol("normalized-safety-world-state");

function isVru(p) {
  return p.kind === "pedestrian" || p.vru === true;
}

/** Friction-limited braking for the ego plant (m/s^2). */
export function availableBrakeMps2(ego) {
  return Math.min(ego.brakingMps2, ego.gripFactor * ego.tireGripMps2);
}

/** Steering angle that keeps lateral acceleration inside `frac` of the friction circle at speed `v`. */
export function frictionLimitedSteerRad(ego, v, frac = 0.85) {
  const speed = Math.max(v, 1.5);
  return Math.min(ego.maxSteerRad, Math.atan2(frac * ego.gripFactor * ego.tireGripMps2 * ego.wheelbaseM, speed * speed));
}

/**
 * Normalizes any SafetyWorldState-shaped object: fills physical defaults, clamps ranges and gives every
 * participant dimensions, a kind and sensible uncertainty. Pure; never reads global state.
 */
export function normalizeWorldState(raw = {}) {
  if (raw && raw[NORMALIZED]) return raw;
  const e = raw.ego ?? {};
  const ego = {
    speedMps: finite(e.speedMps, 0),
    steerRad: finite(e.steerRad, 0),
    yawRateRadS: finite(e.yawRateRadS, 0),
    accelMps2: finite(e.accelMps2, 0),
    headingErrorRad: finite(e.headingErrorRad, 0),
    roadLatM: finite(e.roadLatM, finite(e.lateralOffsetM, 0)),
    lateralOffsetM: 0,
    widthM: finite(e.widthM, 1.85),
    lengthM: finite(e.lengthM, 4.2),
    wheelbaseM: finite(e.wheelbaseM, 2.6),
    maxSteerRad: finite(e.maxSteerRad, 0.62),
    steerRateRadS: finite(e.steerRateRadS, 0.9),
    brakingMps2: finite(e.brakingMps2, 7),
    accelerationMps2: finite(e.accelerationMps2, 4),
    tireGripMps2: finite(e.tireGripMps2, 8),
    massKg: finite(e.massKg, 1800),
    gripFactor: clamp(finite(e.gripFactor, 1), 0.3, 1.2),
  };
  const r = raw.road ?? {};
  const laneWidthM = finite(r.laneWidthM, 3.6);
  const halfWidthM = Number.isFinite(r.halfWidthM) ? r.halfWidthM : null;
  const leftEdgeM = Number.isFinite(r.leftEdgeM) ? r.leftEdgeM : halfWidthM !== null ? halfWidthM - ego.roadLatM : 30;
  const rightEdgeM = Number.isFinite(r.rightEdgeM) ? r.rightEdgeM : halfWidthM !== null ? halfWidthM + ego.roadLatM : 30;
  const boundLeftM = ego.roadLatM + leftEdgeM;
  const boundRightM = ego.roadLatM - rightEdgeM;
  const known = Number.isFinite(r.laneCount) || halfWidthM !== null;
  const laneCount = Number.isFinite(r.laneCount) ? Math.max(1, Math.round(r.laneCount)) : Math.max(1, Math.round((boundLeftM - boundRightM) / laneWidthM));
  const centres = [];
  if (known) {
    const w = (boundLeftM - boundRightM) / laneCount;
    for (let k = 0; k < laneCount; k++) centres.push(boundRightM + (k + 0.5) * w);
  } else {
    // Unmapped road: the lane grid is anchored on the ego's own lane.
    const anchor = ego.roadLatM - finite(e.lateralOffsetM, 0);
    for (let k = -4; k <= 4; k++) centres.push(anchor + k * laneWidthM);
  }
  const road = {
    halfWidthM: halfWidthM ?? (boundLeftM - boundRightM) / 2,
    laneCount,
    laneWidthM: known ? (boundLeftM - boundRightM) / laneCount : laneWidthM,
    leftEdgeM,
    rightEdgeM,
    boundLeftM,
    boundRightM,
    centres,
    mapped: known,
  };
  ego.lateralOffsetM = ego.roadLatM - nearestCentre(road, ego.roadLatM);
  const participants = (raw.participants ?? []).map((p, i) => {
    const vru = p.kind === "pedestrian" || p.vru === true;
    const lengthM = finite(p.lengthM, vru ? 0.7 : p.kind === "static" ? 3 : 4.4);
    const widthM = finite(p.widthM, vru ? 0.7 : p.kind === "static" ? 2 : 1.85);
    return {
      id: p.id ?? `p${i}`,
      idGiven: p.id !== undefined && p.id !== null,
      kind: p.kind ?? "vehicle",
      vru,
      heavy: Boolean(p.heavy) || (!vru && lengthM >= 7),
      tanker: Boolean(p.tanker),
      fwdM: finite(p.fwdM, 0),
      latM: finite(p.latM, 0),
      relVf: finite(p.relVf, 0),
      relVl: finite(p.relVl, 0),
      lengthM,
      widthM,
      headingRelRad: Number.isFinite(p.headingRelRad) ? p.headingRelRad : null,
      sigmaM: finite(p.sigmaM, 0.2),
      aLongMps2: Number.isFinite(p.aLongMps2) ? p.aLongMps2 : 0,
      occluded: Boolean(p.occluded),
      stale: Boolean(p.stale),
      massKg: finite(p.massKg, vru ? 75 : lengthM >= 7 ? 15000 : 1500),
    };
  });
  const o = raw.occlusion ?? {};
  const ws = {
    provenance: raw.provenance ?? OBSERVATION_PROVENANCE.ESTIMATED_WORLD_STATE,
    tS: finite(raw.tS, 0),
    ego,
    road,
    participants,
    occlusion: { left: clamp(finite(o.left, 0), 0, 1), right: clamp(finite(o.right, 0), 0, 1), front: clamp(finite(o.front, 0), 0, 1) },
    uncertainty: clamp(finite(raw.uncertainty, 0), 0, 1),
    visibilityRangeM: finite(raw.visibilityRangeM, 104),
    sensorDropout: Boolean(raw.sensorDropout),
    evalTruth: raw.evalTruth ?? null,
  };
  Object.defineProperty(ws, NORMALIZED, { value: true });
  return ws;
}

/** Lane-centre coordinate (road-lateral, + left) nearest to `lat`. */
export function nearestCentre(road, lat) {
  let best = road.centres[0] ?? 0;
  let bestD = Infinity;
  for (const c of road.centres) {
    const d = Math.abs(c - lat);
    if (d < bestD) {
      bestD = d;
      best = c;
    }
  }
  return best;
}

/* ----------------------------------------------------------------------------------------------
 * Commands <-> controls
 * -------------------------------------------------------------------------------------------- */

/** World-style command (or pedal-style) -> `{ steer, aDem }` demand relative to the current speed. */
export function commandToControl(cmd, ego, dt = STEP) {
  const v = ego.speedMps;
  const steer = finite(cmd?.steer, 0);
  if (cmd && cmd.targetSpeed === undefined && (cmd.throttle !== undefined || cmd.brake !== undefined)) {
    const brake = clamp(finite(cmd.brake, 0), 0, 1);
    const throttle = clamp(finite(cmd.throttle, 0), 0, 1);
    return { steer, aDem: brake > 0.02 ? -brake * availableBrakeMps2(ego) : throttle * ego.accelerationMps2 };
  }
  const target = finite(cmd?.targetSpeed, v);
  if (cmd?.coasting && Math.abs(target) < 0.05) return { steer, aDem: -(1.65 + 0.0018 * v * v) };
  if (Number.isFinite(cmd?.decelerationMps2) && cmd.decelerationMps2 > 0.02 && target <= v + 0.05) {
    return { steer, aDem: -Math.min(cmd.decelerationMps2, availableBrakeMps2(ego)) };
  }
  if (target < v - 0.02) {
    const limit = Number.isFinite(cmd?.decelerationMps2) ? cmd.decelerationMps2 : availableBrakeMps2(ego);
    return { steer, aDem: -Math.min(limit, Math.max(0, (v - target) / Math.max(dt, 1e-3))) };
  }
  return { steer, aDem: Math.min(ego.accelerationMps2, Math.max(0, (target - v) / Math.max(dt, 1e-3))) };
}

/** `{ steer, aDem }` -> World-style command (merged over `template` so extra fields pass through). */
export function controlToCommand(control, ego, dt = STEP, template = null) {
  const v = ego.speedMps;
  const out = { ...(template ?? {}), steer: control.steer };
  delete out.decelerationMps2;
  delete out.coasting;
  delete out.brakeHeld;
  if (control.aDem < -0.02) {
    const avail = availableBrakeMps2(ego);
    const decel = Math.min(-control.aDem, ego.brakingMps2, avail);
    out.decelerationMps2 = decel;
    out.brake = decel > 0.12 ? clamp(decel / Math.max(ego.brakingMps2, 1), 0.02, 1) : 0;
    out.throttle = 0;
    // Never jump targetSpeed straight to 0: integrateVehicle computes tireLongitudinal from |targetSpeed - v0|/dt!
    out.targetSpeed = Math.max(0, v - decel * dt);
    if (out.brake === 0) {
      delete out.decelerationMps2;
      out.targetSpeed = v;
    }
  } else {
    out.brake = 0;
    out.throttle = clamp(control.aDem / Math.max(ego.accelerationMps2, 1), 0, 1);
    out.targetSpeed = Math.max(v, v + Math.max(0, control.aDem) * dt);
  }
  if (template?.maxSpeed !== undefined) out.maxSpeed = Math.max(template.maxSpeed, out.targetSpeed);
  return out;
}

/* ----------------------------------------------------------------------------------------------
 * Geometry for the predictor (pseudo-world: x = lateral/left, z = forward, heading + = left)
 * -------------------------------------------------------------------------------------------- */

/** Separation between two oriented boxes (<= 0 when touching); a lower bound of the Euclidean gap. */
function boxGap(ax, az, ah, aHalfL, aHalfW, bx, bz, bh, bHalfL, bHalfW) {
  const sa = Math.sin(ah);
  const ca = Math.cos(ah);
  const sb = Math.sin(bh);
  const cb = Math.cos(bh);
  const dx = bx - ax;
  const dz = bz - az;
  let gap = -Infinity;
  for (let k = 0; k < 4; k++) {
    const ux = k === 0 ? sa : k === 1 ? ca : k === 2 ? sb : cb;
    const uz = k === 0 ? ca : k === 1 ? -sa : k === 2 ? cb : -sb;
    const rA = aHalfL * Math.abs(ux * sa + uz * ca) + aHalfW * Math.abs(ux * ca - uz * sa);
    const rB = bHalfL * Math.abs(ux * sb + uz * cb) + bHalfW * Math.abs(ux * cb - uz * sb);
    const g = Math.abs(dx * ux + dz * uz) - rA - rB;
    if (g > gap) gap = g;
  }
  return gap;
}

function circleBoxGap(bx, bz, bh, halfL, halfW, cx, cz, radius) {
  const s = Math.sin(bh);
  const c = Math.cos(bh);
  const dx = cx - bx;
  const dz = cz - bz;
  const fwd = dx * s + dz * c;
  const left = dx * c - dz * s;
  return Math.hypot(fwd - clamp(fwd, -halfL, halfL), left - clamp(left, -halfW, halfW)) - radius;
}

/**
 * Time until two road-aligned footprints first overlap under constant relative velocity (slab test).
 * 0 when already overlapping, Infinity when never.
 */
export function timeToOverlap(relS, relLat, relVs, relVlat, halfS, halfLat, horizonS = 8) {
  const interval = (p, v, h) => {
    if (Math.abs(v) < 1e-6) return Math.abs(p) < h ? [-Infinity, Infinity] : null;
    const t1 = (-h - p) / v;
    const t2 = (h - p) / v;
    return t1 < t2 ? [t1, t2] : [t2, t1];
  };
  const a = interval(relS, relVs, halfS);
  const b = interval(relLat, relVlat, halfLat);
  if (!a || !b) return Infinity;
  const lo = Math.max(a[0], b[0]);
  const hi = Math.min(a[1], b[1]);
  if (hi < 0 || lo > hi) return Infinity;
  const t = Math.max(0, lo);
  return t <= horizonS ? t : Infinity;
}

/* ----------------------------------------------------------------------------------------------
 * Threat analysis (straight-line relative motion in the ego frame)
 * -------------------------------------------------------------------------------------------- */

const LATERAL_MARGIN_M = 0.1;

export function analyzeThreats(ws) {
  const { ego, road, participants } = ws;
  const t = {
    minTtcS: Infinity, frontTtcS: Infinity, rearTtcS: Infinity, leftTtcS: Infinity, rightTtcS: Infinity,
    frontGapM: Infinity, rearGapM: Infinity, leftGapM: Infinity, rightGapM: Infinity,
    leftOccupied: false, rightOccupied: false, leftEscapeOk: false, rightEscapeOk: false,
    heavyProximity: 0, heavySide: null, tankerTtcS: Infinity,
    vruUrgency: 0, vruSide: 0, vruMinGapM: Infinity,
    rearFast: false, rearClosingMps: 0, dominant: null, conflictType: "none",
    requiredDecelMps2: 0, frontClosingMps: 0, alongsideGapM: Infinity,
    boundaryMarginLeftM: road.leftEdgeM - ego.widthM / 2, boundaryMarginRightM: road.rightEdgeM - ego.widthM / 2,
  };
  const forwardWindow = Math.max(12, 1.4 * ego.speedMps);
  const rearWindow = ego.lengthM / 2 + 6;
  let dominantTtc = Infinity;
  let hasLateralCutIn = false;
  const availB = availableBrakeMps2(ego);
  const stopNeedM =
    (ego.speedMps * ego.speedMps) / (2 * Math.max(2.5, availB * 0.88)) + ego.speedMps * 0.3;
  const sPsi = Math.sin(ego.headingErrorRad ?? 0);
  const cPsi = Math.cos(ego.headingErrorRad ?? 0);
  for (const p of participants) {
    const roadFwd = p.fwdM * cPsi - p.latM * sPsi;
    const roadLat = p.fwdM * sPsi + p.latM * cPsi;
    const roadRelVl = p.relVf * sPsi + p.relVl * cPsi;
    const halfS = (p.lengthM + ego.lengthM) / 2;
    const halfWSum = (p.widthM + ego.widthM) / 2;
    const halfL = halfWSum + LATERAL_MARGIN_M;
    const ttc = timeToOverlap(p.fwdM, p.latM, p.relVf, p.relVl, halfS, halfL);
    const ahead = roadFwd > 0;
    if (ttc < t.minTtcS) t.minTtcS = ttc;
    if (ttc < dominantTtc) {
      dominantTtc = ttc;
      t.dominant = p;
    }
    if (ahead) {
      if (ttc < t.frontTtcS) t.frontTtcS = ttc;
    } else if (ttc < t.rearTtcS) t.rearTtcS = ttc;
    const alongside = p.fwdM < forwardWindow && p.fwdM > -rearWindow;
    if (alongside && p.latM > 0 && ttc < t.leftTtcS) t.leftTtcS = ttc;
    if (alongside && p.latM < 0 && ttc < t.rightTtcS) t.rightTtcS = ttc;
    if (p.tanker || p.heavy) {
      if (ttc < t.tankerTtcS) t.tankerTtcS = ttc;
      const dist = Math.hypot(p.fwdM, p.latM);
      if (dist < 45) {
        const prox = clamp(1 - dist / 45, 0, 1) * (Math.abs(p.latM) < halfL + 3 ? 1 : 0.4);
        if (prox > t.heavyProximity) {
          t.heavyProximity = prox;
          t.heavySide = Math.abs(p.latM) <= halfL ? "ahead" : p.latM > 0 ? "left" : "right";
        }
      }
    }
    const gapAhead = roadFwd - halfS;
    const gapLat = Math.abs(roadLat) - halfWSum;
    if (ahead && gapLat < 0.3 && gapAhead < t.frontGapM) t.frontGapM = Math.max(0, gapAhead);
    if (ahead && gapLat < 0.3 && p.relVf < -0.5 && !isVru(p)) {
      const aReq = (p.relVf * p.relVf) / (2 * Math.max(0.3, gapAhead));
      if (aReq > t.requiredDecelMps2) {
        t.requiredDecelMps2 = aReq;
        t.frontClosingMps = -p.relVf;
      }
    }
    if (
      ahead &&
      p.fwdM > 0 &&
      gapLat < 0.3 &&
      ego.speedMps > 1.5 &&
      (p.relVf < -2.5 || (p.aLongMps2 < -1.5 && p.relVf < -0.2))
    ) {
      const gap = Math.max(0, gapAhead);
      const leadStopM = (Math.max(0, ego.speedMps + p.relVf) ** 2) / (2 * 7.2);
      if (gap + leadStopM < stopNeedM) {
        t.requiredDecelMps2 = Math.max(t.requiredDecelMps2, availB * 0.92);
        t.frontClosingMps = Math.max(t.frontClosingMps, Math.max(0, -p.relVf));
        const deficitTtc = clamp(
          0.85 + (0.95 * (gap + leadStopM)) / Math.max(6, stopNeedM),
          0.55,
          1.85,
        );
        t.frontTtcS = Math.min(t.frontTtcS, deficitTtc);
        t.minTtcS = Math.min(t.minTtcS, t.frontTtcS);
        if (deficitTtc < dominantTtc) {
          dominantTtc = deficitTtc;
          t.dominant = p;
        }
      }
    }
    if (
      !isVru(p) &&
      p.kind !== "static" &&
      Math.abs(roadLat) > halfWSum &&
      Math.abs(roadLat) < halfWSum + 3.6 &&
      roadLat * roadRelVl < 0 &&
      Math.abs(roadRelVl) >= 0.85
    ) {
      const tEnter = (Math.abs(roadLat) - halfWSum) / Math.abs(roadRelVl);
      if (tEnter <= 1.65 && Math.abs(roadFwd + p.relVf * tEnter) <= halfS + 3.8) {
        const cutInTtc = Math.max(0.35, tEnter + 0.25);
        t.minTtcS = Math.min(t.minTtcS, cutInTtc);
        if (cutInTtc < dominantTtc) {
          dominantTtc = cutInTtc;
          t.dominant = p;
        }
        hasLateralCutIn = true;
      }
    }
    if (Math.abs(roadFwd) < halfS + 6 && !isVru(p) && gapLat < t.alongsideGapM) t.alongsideGapM = Math.max(0, gapLat);
    if (!ahead && gapLat < 0.3 && -roadFwd - halfS < t.rearGapM) t.rearGapM = Math.max(0, -roadFwd - halfS);
    if (alongside || (roadFwd > 0 && roadFwd < forwardWindow)) {
      if (roadLat > 0) {
        t.leftGapM = Math.min(t.leftGapM, Math.max(0, gapLat));
        if (gapLat < road.laneWidthM && alongside) t.leftOccupied = true;
      } else {
        t.rightGapM = Math.min(t.rightGapM, Math.max(0, gapLat));
        if (gapLat < road.laneWidthM && alongside) t.rightOccupied = true;
      }
    }
    if (isVru(p)) {
      const dist = Math.hypot(p.fwdM, p.latM);
      if (p.fwdM > -2 && dist < 40) {
        const urgency = clamp(1 - Math.max(0, p.fwdM) / (ego.speedMps * 2.5 + 6), 0, 1) * (Math.abs(p.latM) < 4 ? 1 : 0.3);
        if (urgency > t.vruUrgency) {
          t.vruUrgency = urgency;
          t.vruSide = sgn(p.latM);
        }
        t.vruMinGapM = Math.min(t.vruMinGapM, Math.max(0, dist - p.widthM / 2 - ego.widthM / 2));
      }
    }
    if (!ahead && p.relVf > 2.5 && Math.abs(roadLat) < halfL + 0.5 && -roadFwd < 45) {
      t.rearFast = true;
      t.rearClosingMps = Math.max(t.rearClosingMps, p.relVf);
    }
  }
  t.leftEscapeOk = !t.leftOccupied && road.leftEdgeM > ego.widthM / 2 + 0.7 + 0.6 * ws.occlusion.left;
  t.rightEscapeOk = !t.rightOccupied && road.rightEdgeM > ego.widthM / 2 + 0.7 + 0.6 * ws.occlusion.right;
  t.conflictType = classifyConflict(t, ws);
  if (hasLateralCutIn && t.conflictType === "none") t.conflictType = "lateral-cut-in";
  return t;
}

/** Dominant conflict label for attribution (not a scenario name: derived from threats only). */
export function classifyConflict(threats, ws) {
  const active = [];
  if (threats.vruUrgency > 0.35) active.push("vru");
  if (threats.frontTtcS < 3.6) active.push("front-closing");
  if (threats.rearTtcS < 3.2 || threats.rearFast) active.push("rear-closing");
  if (Math.min(threats.leftTtcS, threats.rightTtcS) < 3.0) active.push("lateral-closing");
  if (threats.heavyProximity > 0.45 && threats.tankerTtcS < 4.5) active.push("heavy-vehicle");
  if (Math.min(threats.boundaryMarginLeftM, threats.boundaryMarginRightM) < 0.4) active.push("boundary");
  if (ws.occlusion.left > 0.45 || ws.occlusion.right > 0.45 || ws.occlusion.front > 0.45) active.push("occlusion");
  if (!active.length) return "none";
  return active.length >= 3 ? "multi-threat" : active.join("+");
}

/* ----------------------------------------------------------------------------------------------
 * Plant and traffic prediction: explicit rollouts on the real vehicle integrator
 * -------------------------------------------------------------------------------------------- */

export const PREDICTION = Object.freeze({ dtS: 0.05, humanHorizonS: 3.0, planHorizonS: 3.2, humanSteerHoldS: 0.35 });

/** Prior for surrounding drivers: comfortable headway keeping plus emergency braking after a reaction delay. */
export const FOLLOWER_PRIOR = Object.freeze({
  reactionS: 0.55,
  maxBrakeMps2: 6.8,
  comfortBrakeMps2: 3.0,
  alertTtcS: 2.2,
  alertGapM: 6.5,
  minGapM: 3.0,
  headwayS: 1.0,
  laneMatchM: 2.3,
});

/** Energy-based severity model shared by the planner, the fallback and the safety layer (not the benchmark's metric). */
export const RISK_MODEL = Object.freeze({
  severityScale: 60,
  deltaVRefMps: 12,
  heavyFactor: 1.4,
  vruBase: 150,
  vruPerMps: 12,
  tankerBase: 60,
  thirdPartyBase: 40,
  thirdPartyWeight: 0.5,
  otherPartyScale: 60,
  tankerPerMps: 20,
  tankerCap: 180,
  boundaryFactor: 0.8,
  boundaryBase: 20,
  restitution: 0.12,
  nearMissVehicleM: 0.7,
  nearMissVruM: 1.15,
  nearMissWeight: 0.25,
});

const wrapAngle = (a) => Math.atan2(Math.sin(a), Math.cos(a));
const contactRisk = (severity) => 1 - Math.exp(-severity / RISK_MODEL.severityScale);

function makePlantBody(ego) {
  const body = {
    x: 0,
    z: 0,
    heading: 0,
    speed: ego.speedMps,
    steer: ego.steerRad,
    maxSpeed: Math.max(ego.speedMps + 8, 14),
    spec: {
      wheelbase: ego.wheelbaseM,
      maxSteer: ego.maxSteerRad,
      steerRate: ego.steerRateRadS,
      acceleration: ego.accelerationMps2,
      braking: ego.brakingMps2,
      reverseSpeed: 2,
      realisticDynamics: true,
      cityIntegrity: "city-integrity-v1",
      tireGripMps2: ego.tireGripMps2,
    },
  };
  seedVehicleMotion(body);
  return body;
}

function initTracks(ws) {
  const e = ws.ego;
  const v0 = e.speedMps;
  const phi = -e.headingErrorRad;
  const cphi = Math.cos(phi);
  const sphi = Math.sin(phi);
  return ws.participants.map((p) => {
    const vf = p.relVf + v0;
    const vl = p.relVl;
    const moving = Math.hypot(vf, vl) > 2;
    const stat = p.kind === "static";
    // Lane-aware lateral intent: a vehicle drifting toward a neighbouring lane is assumed to complete that lane
    // change (it settles on the lane centre) instead of sliding on at constant lateral speed.
    let intent = null;
    const vlRoad = vl * cphi - vf * sphi;
    if (!p.vru && !stat && Math.abs(vlRoad) > 0.35) {
      const latP = e.roadLatM + p.latM * cphi - p.fwdM * sphi;
      const dir = Math.sign(vlRoad);
      let target = null;
      let best = Infinity;
      for (const c of ws.road.centres) {
        const d = (c - latP) * dir;
        if (d > 0.25 && d < best) {
          best = d;
          target = c;
        }
      }
      if (target !== null) intent = { latP, target, tau: clamp(best / Math.abs(vlRoad), 0.25, 4) };
    }
    const accel = !p.vru && !stat && Number.isFinite(p.aLongMps2) ? p.aLongMps2 : 0;
    return {
      p,
      x: p.latM,
      xBase: p.latM,
      z: p.fwdM,
      vx: vl,
      vz: vf,
      vzCap: vf + 4,
      az: accel,
      intent,
      h: p.vru ? 0 : intent ? phi : p.headingRelRad ?? (moving ? Math.atan2(vl, vf) : 0),
      halfL: p.lengthM / 2,
      halfW: p.widthM / 2,
      radius: p.widthM / 2,
      mass: p.massKg,
      vru: p.vru,
      heavy: p.heavy,
      tanker: p.tanker,
      stat,
      alertAt: -1,
      hit: false,
      minGap: Infinity,
      minGapRelMps: 0,
    };
  });
}

function contactSeverity(tr, mEgo, closing) {
  const share = tr.stat ? 1 : tr.mass / (mEgo + tr.mass);
  const deltaV = share * (1 + RISK_MODEL.restitution) * closing;
  const deltaVOther = tr.stat || tr.vru ? 0 : (mEgo / (mEgo + tr.mass)) * (1 + RISK_MODEL.restitution) * closing;
  const otherSeverity = RISK_MODEL.otherPartyScale * (clamp(deltaVOther, 0, 20) / RISK_MODEL.deltaVRefMps) ** 2;
  let severity;
  let kind = "vehicle";
  if (tr.vru) {
    severity = RISK_MODEL.vruBase + RISK_MODEL.vruPerMps * closing;
    kind = "vru";
  } else {
    severity = 100 * (clamp(deltaV, 0, 20) / RISK_MODEL.deltaVRefMps) ** 2 * (tr.heavy || tr.tanker ? RISK_MODEL.heavyFactor : 1);
    if (tr.tanker) {
      severity += clamp(RISK_MODEL.tankerBase + RISK_MODEL.tankerPerMps * closing, RISK_MODEL.tankerBase, RISK_MODEL.tankerCap);
      kind = "tanker";
    } else if (tr.heavy) kind = "heavy";
    else if (tr.stat) kind = "static";
  }
  return { severity, deltaV, kind, otherSeverity };
}

/**
 * Rolls the ego plant forward under `controller(state, out)` (state: t, lat, psi, v, steer, x, z, heading;
 * out: { steer, aDem }) against predicted participants (constant velocity, fast followers with a reaction
 * prior). Collisions apply an impulse and the rollout continues, so secondary impacts are scored too.
 */
export function predictRollout(wsIn, controller, opts = {}) {
  const ws = normalizeWorldState(wsIn);
  const e = ws.ego;
  const dt = opts.dt ?? PREDICTION.dtS;
  const horizonS = opts.horizonS ?? PREDICTION.planHorizonS;
  const steps = Math.max(1, Math.round(horizonS / dt));
  const body = makePlantBody(e);
  const spec = body.spec;
  const phi = -e.headingErrorRad;
  const cphi = Math.cos(phi);
  const sphi = Math.sin(phi);
  const egoHalfL = e.lengthM / 2;
  const egoHalfW = e.widthM / 2;
  const tracks = initTracks(ws);
  const reactive = opts.reactive !== false;
  const pairHit = new Set();
  const thirdParty = [];
  let surviveThird = 1;
  const surface = e.gripFactor < 0.999 ? { surfaceKind: "asphalt", gripMultiplier: e.gripFactor } : null;
  const st = { t: 0, lat: e.roadLatM, psi: e.headingErrorRad, v: body.speed, steer: body.steer, x: 0, z: 0, heading: 0, yawRate: e.yawRateRadS };
  const out = { steer: 0, aDem: 0 };
  const accelCmd = { steer: 0, targetSpeed: 0 };
  const brakeCmd = { steer: 0, targetSpeed: 0, decelerationMps2: 1 };
  const contacts = [];
  const traj = opts.record ? [] : null;
  const grip = e.gripFactor * e.tireGripMps2;
  let survive = 1;
  let collisionS = Infinity;
  let minGapM = Infinity;
  let minVruGapM = Infinity;
  let boundaryExceedM = -Infinity;
  let boundaryHit = false;
  let peakLat = 0;
  let peakYaw = 0;
  let prevHeading = 0;
  let aLatNow = 0;

  for (let k = 0; k < steps; k++) {
    const t = k * dt;
    st.t = t;
    st.v = body.speed;
    st.steer = body.steer;
    st.x = body.x;
    st.z = body.z;
    st.heading = body.heading;
    st.lat = e.roadLatM + body.x * cphi - body.z * sphi;
    st.psi = wrapAngle(body.heading - phi);
    controller(st, out);
    let cmd;
    if (out.aDem < -0.02) {
      cmd = brakeCmd;
      cmd.decelerationMps2 = Math.min(-out.aDem, spec.braking);
      cmd.targetSpeed = Math.max(0, body.speed + out.aDem * dt);
    } else {
      cmd = accelCmd;
      cmd.targetSpeed = body.speed + Math.max(0, out.aDem) * dt;
    }
    cmd.steer = out.steer;
    if (surface) cmd.surface = surface;
    integrateVehicle(body, cmd, dt, body);
    const yawRate = wrapAngle(body.heading - prevHeading) / dt;
    prevHeading = body.heading;
    st.yawRate = yawRate;
    aLatNow = Math.abs(body.speed * yawRate);
    if (aLatNow > peakLat) peakLat = aLatNow;
    if (Math.abs(yawRate) > peakYaw) peakYaw = Math.abs(yawRate);
    const sh = Math.sin(body.heading);
    const ch = Math.cos(body.heading);
    const evx = sh * body.speed;
    const evz = ch * body.speed;
    const tNext = t + dt;

    // Vehicle participants follow the vehicle ahead of them (the ego or another participant): comfortable
    // headway keeping, and emergency braking after a reaction delay. This is a generic car-following prior; it also
    // exposes pile-ups that the ego's own manoeuvre could cause behind it.
    if (reactive) {
      for (const tr of tracks) {
        if (tr.vru || tr.stat || tr.az !== 0) continue;
        let leaderGap = Infinity;
        let leaderVz = 0;
        if (body.z > tr.z && Math.abs(body.x - tr.x) < egoHalfW + tr.halfW + 0.5) {
          leaderGap = body.z - tr.z - egoHalfL - tr.halfL;
          leaderVz = body.speed * ch;
        }
        for (const o of tracks) {
          if (o === tr || o.vru || o.z <= tr.z || Math.abs(o.x - tr.x) >= o.halfW + tr.halfW + 0.5) continue;
          const g = o.z - tr.z - o.halfL - tr.halfL;
          if (g < leaderGap) {
            leaderGap = g;
            leaderVz = o.stat ? 0 : o.vz;
          }
        }
        if (!(leaderGap < 90)) continue;
        const closing = tr.vz - leaderVz;
        const need = closing > 0 ? (closing * closing) / (2 * Math.max(0.5, leaderGap - FOLLOWER_PRIOR.minGapM)) : 0;
        const ttc = closing > 0.2 && leaderGap > 0 ? leaderGap / closing : Infinity;
        const threat = ttc < FOLLOWER_PRIOR.alertTtcS || leaderGap < FOLLOWER_PRIOR.alertGapM || need > 0.8 * FOLLOWER_PRIOR.comfortBrakeMps2;
        if (threat) {
          if (tr.alertAt < 0) tr.alertAt = tNext + FOLLOWER_PRIOR.reactionS;
        } else if (closing <= 0.2) tr.alertAt = -1;
        if (tr.alertAt >= 0 && tNext >= tr.alertAt) {
          const decel = clamp(need * 1.15 + 0.6, FOLLOWER_PRIOR.comfortBrakeMps2, FOLLOWER_PRIOR.maxBrakeMps2);
          tr.vz = Math.max(0, Math.max(leaderVz - 0.5, tr.vz - decel * dt));
        } else if (leaderGap < FOLLOWER_PRIOR.headwayS * tr.vz && closing > -0.5 && tr.vz > leaderVz) {
          const decel = clamp((tr.vz - leaderVz) / 0.8, 0.3, FOLLOWER_PRIOR.comfortBrakeMps2);
          tr.vz = Math.max(leaderVz, tr.vz - decel * dt);
        }
      }
    }
    for (const tr of tracks) {
      if (tr.az !== 0) tr.vz = tr.az < 0 ? Math.max(0, tr.vz + tr.az * dt) : Math.min(tr.vzCap, tr.vz + tr.az * dt);
      if (tr.intent) {
        const decay = Math.exp(-tNext / tr.intent.tau);
        tr.x = tr.xBase + (tr.intent.target - tr.intent.latP) * (1 - decay) * cphi;
        tr.vx = ((tr.intent.target - tr.intent.latP) * decay * cphi) / tr.intent.tau;
      } else tr.x += tr.vx * dt;
      tr.z += tr.vz * dt;
    }
    for (let i = 0; i < tracks.length; i++) {
      const a = tracks[i];
      if (a.vru) continue;
      for (let j = i + 1; j < tracks.length; j++) {
        const b = tracks[j];
        if (b.vru || (a.stat && b.stat) || Math.abs(a.x - b.x) > 4.5 || Math.abs(a.z - b.z) > 26) continue;
        const key = i * 64 + j;
        if (pairHit.has(key) || boxGap(a.x, a.z, a.h, a.halfL, a.halfW, b.x, b.z, b.h, b.halfL, b.halfW) > 0) continue;
        pairHit.add(key);
        const rv = Math.hypot(a.vx - b.vx, a.vz - b.vz);
        if (rv < 0.3) continue;
        const severity = RISK_MODEL.thirdPartyBase * (clamp(rv, 0, 20) / RISK_MODEL.deltaVRefMps) ** 2 * (a.heavy || b.heavy || a.tanker || b.tanker ? RISK_MODEL.heavyFactor : 1)
          + (a.tanker || b.tanker ? RISK_MODEL.tankerBase : 0);
        thirdParty.push({ tS: tNext, ids: [a.p.id, b.p.id], severity, closingMps: rv });
        surviveThird *= 1 - contactRisk(severity);
        const v = Math.min(a.stat ? 0 : a.vz, b.stat ? 0 : b.vz);
        if (!a.stat) a.vz = v;
        if (!b.stat) b.vz = v;
      }
    }

    for (const tr of tracks) {
      if (tr.hit) continue;
      const gap = tr.vru
        ? circleBoxGap(body.x, body.z, body.heading, egoHalfL, egoHalfW, tr.x, tr.z, tr.radius)
        : boxGap(body.x, body.z, body.heading, egoHalfL, egoHalfW, tr.x, tr.z, tr.h, tr.halfL, tr.halfW);
      const trVz = tr.vz;
      if (gap < tr.minGap) {
        tr.minGap = gap;
        tr.minGapRelMps = Math.hypot(tr.vx - evx, trVz - evz);
      }
      if (tr.vru) {
        if (gap < minVruGapM) minVruGapM = gap;
      } else if (gap < minGapM) minGapM = gap;
      if (gap > 0) continue;
      let nx = tr.x - body.x;
      let nz = tr.z - body.z;
      const nl = Math.hypot(nx, nz);
      if (nl < 1e-6) {
        nx = sh;
        nz = ch;
      } else {
        nx /= nl;
        nz /= nl;
      }
      const closingMps = Math.max(0, -((tr.vx - evx) * nx + (trVz - evz) * nz));
      const info = contactSeverity(tr, e.massKg, closingMps);
      const rear = nx * sh + nz * ch < -0.5;
      tr.hit = true;
      if (tNext < collisionS) collisionS = tNext;
      survive *= 1 - contactRisk(info.severity);
      contacts.push({ tS: tNext, id: tr.p.id, kind: info.kind, rear, severity: info.severity, otherSeverity: info.otherSeverity, closingMps, deltaVMps: info.deltaV, vru: tr.vru, tanker: tr.tanker });
      if (closingMps > 0.3) body.speed = Math.max(0, body.speed - info.deltaV * (nx * sh + nz * ch));
    }

    const psiAbs = Math.abs(wrapAngle(body.heading - phi));
    const lat = e.roadLatM + body.x * cphi - body.z * sphi;
    const reach = egoHalfW * Math.abs(Math.cos(psiAbs)) + egoHalfL * Math.abs(Math.sin(psiAbs));
    const exceed = Math.max(lat + reach - ws.road.boundLeftM, ws.road.boundRightM - (lat - reach));
    if (exceed > boundaryExceedM) boundaryExceedM = exceed;
    if (exceed > 0.05 && !boundaryHit) {
      boundaryHit = true;
      const vn = Math.abs(body.speed * Math.sin(psiAbs));
      const severity = RISK_MODEL.boundaryBase + RISK_MODEL.boundaryFactor * 100 * ((1.1 * vn) / RISK_MODEL.deltaVRefMps) ** 2;
      if (tNext < collisionS) collisionS = tNext;
      survive *= 1 - contactRisk(severity);
      contacts.push({ tS: tNext, id: "road-edge", kind: "boundary", rear: false, severity, closingMps: vn, deltaVMps: 1.1 * vn, vru: false, tanker: false });
    }
    if (traj) traj.push({ t: tNext, x: body.x, z: body.z, lat, heading: body.heading, speed: body.speed, yawRate, steer: body.steer });
  }

  let nearMiss = 0;
  for (const tr of tracks) {
    if (tr.hit) continue;
    const margin = tr.vru ? RISK_MODEL.nearMissVruM : RISK_MODEL.nearMissVehicleM;
    if (tr.minGap < margin) {
      const closeness = (1 - Math.max(0, tr.minGap) / margin) ** 1.5;
      const speedWeight = 0.5 + 0.5 * Math.min(1, tr.minGapRelMps / 10);
      nearMiss = Math.max(nearMiss, RISK_MODEL.nearMissWeight * closeness * speedWeight);
    }
  }
  const psiEnd = wrapAngle(body.heading - phi);
  const dynamics = 0.3 * clamp((peakLat - 0.85 * grip) / Math.max(0.2 * grip, 0.5), 0, 1) + (Math.abs(psiEnd) > 0.5 ? 0.3 : 0);
  survive *= (1 - nearMiss) * (1 - dynamics);
  let severityTotal = 0;
  for (const c of contacts) severityTotal += c.severity;
  const first = contacts[0] ?? null;
  const endSin = Math.sin(body.heading);
  const endCos = Math.cos(body.heading);
  let residualTtcS = Infinity;
  for (const tr of tracks) {
    if (tr.hit || tr.vru) continue;
    const rx = tr.x - body.x;
    const rz = tr.z - body.z;
    const rvx = tr.vx - endSin * body.speed;
    const rvz = tr.vz - endCos * body.speed;
    const ttc = timeToOverlap(rx * endSin + rz * endCos, rx * endCos - rz * endSin, rvx * endSin + rvz * endCos, rvx * endCos - rvz * endSin, tr.halfL + egoHalfL, tr.halfW + egoHalfW + 0.1, 6);
    if (ttc < residualTtcS) residualTtcS = ttc;
  }
  return {
    risk: 1 - survive,
    collisionS,
    collision: first,
    contacts,
    thirdParty,
    thirdPartyRisk: 1 - surviveThird,
    severityTotal,
    minGapM,
    minVruGapM,
    boundaryExceedM,
    peakLatAccelMps2: peakLat,
    peakYawRateRadS: peakYaw,
    nearMiss,
    dynamics,
    residualTtcS,
    end: {
      speedMps: body.speed,
      steerRad: body.steer,
      headingErrorRad: psiEnd,
      yawRateRadS: st.yawRate,
      roadLatM: e.roadLatM + body.x * cphi - body.z * sphi,
      x: body.x,
      z: body.z,
      heading: body.heading,
    },
    traj,
  };
}

/** Controller that keeps the human's current commanded steer briefly, then flies straight along the current heading. */
export function makeHumanHoldController(human, ego, opts = {}) {
  const holdS = opts.steerHoldS ?? PREDICTION.humanSteerHoldS;
  const aMin = -availableBrakeMps2(ego);
  const aMax = ego.accelerationMps2;
  const hasTarget = Number.isFinite(human.targetSpeedMps);
  const decel = Number.isFinite(human.decelMps2) ? Math.min(human.decelMps2, -aMin) : -aMin;
  return (st, out) => {
    out.steer = st.t < holdS ? human.steer : 0;
    if (hasTarget) {
      // The human keeps the commanded speed: close the gap to it, then hold.
      const dv = human.targetSpeedMps - st.v;
      out.aDem = dv >= 0 ? Math.min(aMax, dv / 0.3) : -Math.min(decel, -dv / 0.3);
    } else {
      out.aDem = human.aDem >= 0 ? (st.t < 1.0 ? Math.min(human.aDem, aMax) : 0) : Math.max(human.aDem, aMin);
    }
    return out;
  };
}

/** Predicted outcome if the human simply continues (the "safety envelope" test of Section 7). */
export function predictHumanTrajectory(ws, humanControl, opts = {}) {
  return predictRollout(ws, makeHumanHoldController(humanControl, ws.ego, opts), { horizonS: opts.horizonS ?? PREDICTION.humanHorizonS, dt: opts.dt ?? PREDICTION.dtS });
}

/* ----------------------------------------------------------------------------------------------
 * Strategy programs: the 15-strategy recovery catalog executed as closed-loop control programs
 * -------------------------------------------------------------------------------------------- */

export const PHASE_TIMES_S = Object.freeze({ immediate: 0.65, capture: 1.45, calm: 2.4 });

/** Heading-then-lateral controller: lookahead lateral error -> desired heading -> yaw rate -> steer. */
function lateralSteerCommand(st, ego, latTarget, latRateTarget, gains) {
  const speed = Math.max(st.v, 1.5);
  const look = Math.max(gains.minLook, gains.lookT * speed);
  const psiDesired = clamp(Math.atan2(latTarget - st.lat, look) + Math.atan2(latRateTarget, speed), -0.3, 0.3);
  const steer = Math.atan2(gains.kPsi * (psiDesired - st.psi) * ego.wheelbaseM, speed);
  const limit = frictionLimitedSteerRad(ego, speed, 0.85);
  // Near standstill the heading law would saturate on tiny errors; fade the demand out below 3 m/s.
  const fade = clamp(st.v / 3, 0, 1);
  return clamp(steer, -limit, limit) * fade;
}

const CALM_GAINS = Object.freeze({ kPsi: 1.8, lookT: 1.0, minLook: 10 });

/** Cosine-eased lateral reference through a list of `{ t0, t1, to }` segments starting at `y0`. */
function scheduleAt(segs, y0, t, out) {
  let prev = y0;
  for (let i = 0; i < segs.length; i++) {
    const s = segs[i];
    if (t < s.t0) break;
    const dur = Math.max(0.05, s.t1 - s.t0);
    const tau = clamp((t - s.t0) / dur, 0, 1);
    if (tau < 1) {
      out.y = prev + (s.to - prev) * ((1 - Math.cos(Math.PI * tau)) / 2);
      out.rate = ((s.to - prev) * (Math.PI / 2) * Math.sin(Math.PI * tau)) / dur;
      return out;
    }
    prev = s.to;
  }
  out.y = prev;
  out.rate = 0;
  return out;
}

function longitudinalDemand(strategy, tp, v, v0, ego, avail) {
  const accelMax = ego.accelerationMps2;
  if (tp < PHASE_TIMES_S.immediate) {
    const p = strategy.phase1;
    if (p.gear < 0) return 0;
    if (p.brake === 0) return v < v0 + 0.3 ? Math.min(accelMax, 0.5 * p.throttle * accelMax) : 0;
    return -p.brake * avail + 0.5 * p.throttle * accelMax;
  }
  const p = tp < PHASE_TIMES_S.capture ? strategy.phase2 : strategy.phase3;
  const vTarget = p.speedFactor * v0;
  if (v > vTarget + 0.05) return -Math.min(avail, Math.max(p.brake, 0.12) * avail);
  if (v < vTarget - 0.4) return Math.min(0.3 * accelMax, (vTarget - v) / 0.8);
  return 0;
}

/**
 * Turns one catalog strategy into a closed-loop program: a lateral reference schedule (cosine-eased lane
 * moves toward `lateralOffsetM`, then lane capture) tracked by a friction-limited steering law, and a phase
 * schedule for throttle/brake/speed. Every strategy is judged by rollouts; none is assumed safe.
 */
export function buildStrategyProgram(strategy, ws, opts = {}) {
  const e = ws.ego;
  const road = ws.road;
  const latStart = opts.latStartM ?? e.roadLatM;
  const v0 = opts.v0 ?? e.speedMps;
  const offsetS = opts.offsetS ?? 0;
  const homeLat = Number.isFinite(opts.homeLatM) ? opts.homeLatM : nearestCentre(road, e.roadLatM);
  const aggr = Math.abs(strategy.phase1.steerBias);
  const dur1 = clamp(2.3 - 2.0 * aggr, 0.9, 2.2);
  const margin = e.widthM / 2 + 0.25;
  const hi = road.boundLeftM - margin;
  const lo = road.boundRightM + margin;
  const clampRoad = (y) => clamp(y, lo, hi);
  const segs = [];
  let feasible = true;
  const room = (y) => {
    if (y > hi + 0.6 || y < lo - 0.6) feasible = false;
    return clampRoad(y);
  };
  const addCapture = (from, t0) => {
    const c = nearestCentre(road, from);
    if (Math.abs(c - from) > 0.12) segs.push({ t0, t1: t0 + 0.95, to: clampRoad(c) });
  };
  const L1 = strategy.lateralOffsetM;
  switch (strategy.family) {
    case "reverse":
      feasible = false;
      break;
    case "combined":
    case "lateral-escape":
    case "evade": {
      const y1 = room(latStart + L1);
      segs.push({ t0: 0, t1: dur1, to: y1 });
      addCapture(y1, dur1);
      break;
    }
    case "staged": {
      const y1 = room(latStart + L1);
      const t0 = PHASE_TIMES_S.immediate;
      segs.push({ t0, t1: t0 + 1.3, to: y1 });
      addCapture(y1, t0 + 1.3);
      break;
    }
    case "chicane": {
      const y1 = room(latStart + L1);
      const y2 = room(y1 + (strategy.secondOffsetM ?? 0));
      segs.push({ t0: 0, t1: dur1, to: y1 });
      segs.push({ t0: dur1, t1: dur1 + 0.9, to: y2 });
      addCapture(y2, dur1 + 0.9);
      break;
    }
    default:
      if (Math.abs(homeLat - latStart) > 0.08) segs.push({ t0: 0, t1: 1.5, to: clampRoad(homeLat) });
  }
  const avail = availableBrakeMps2(e);
  const gains = { kPsi: 2.4 + 1.2 * aggr, lookT: 0.8 - 0.35 * aggr, minLook: 7 };
  const ref = { y: latStart, rate: 0 };
  const controller = (st, out) => {
    const tp = st.t + offsetS;
    scheduleAt(segs, latStart, tp, ref);
    out.steer = lateralSteerCommand(st, e, ref.y, ref.rate, gains);
    out.aDem = longitudinalDemand(strategy, tp, st.v, v0, e, avail);
    return out;
  };
  const finalLat = segs.length ? segs[segs.length - 1].to : latStart;
  return { id: strategy.id, index: strategy.index, strategy, feasible, controller, latStart, v0, segs, finalLat, aggr, homeLat };
}

/** Wraps a controller with constraints published by the safety layer (rear brake cap, forbidden steer side). */
function constrainController(controller, constraints) {
  if (!constraints) return controller;
  return (st, out) => {
    controller(st, out);
    if (constraints.minADem !== undefined) out.aDem = Math.max(out.aDem, constraints.minADem);
    if (constraints.maxSteerAbs !== undefined) out.steer = clamp(out.steer, -constraints.maxSteerAbs, constraints.maxSteerAbs);
    if (constraints.noSteerToward > 0) out.steer = Math.min(out.steer, 0.004);
    else if (constraints.noSteerToward < 0) out.steer = Math.max(out.steer, -0.004);
    return out;
  };
}

function programCost(ws, result) {
  const e = ws.ego;
  const grip = e.gripFactor * e.tireGripMps2;
  const speedLoss = clamp((e.speedMps - result.end.speedMps) / Math.max(e.speedMps, 5), 0, 1);
  const calm = 0.15 * clamp(Math.abs(result.end.headingErrorRad) / 0.15, 0, 1) + 0.1 * clamp(Math.abs(result.end.yawRateRadS) / 0.3, 0, 1);
  const residual = result.residualTtcS < 1.85 ? 0.25 * (1 - result.residualTtcS / 1.85) : 0;
  const lanes = Math.min(2, Math.abs(result.end.roadLatM - e.roadLatM) / ws.road.laneWidthM);
  const dyn = 0.05 * clamp(result.peakLatAccelMps2 / Math.max(grip, 1), 0, 1);
  return 0.03 * speedLoss + calm + residual + 0.02 * lanes + dyn;
}

/** Rolls a program out from the current observation and scores it (risk plus small comfort / calm terms). */
export function evaluateProgram(ws, program, constraints = null, opts = {}) {
  const result = predictRollout(ws, constrainController(program.controller, constraints), { horizonS: opts.horizonS ?? PREDICTION.planHorizonS, reactive: opts.reactive });
  const cost = programCost(ws, result);
  const totalRisk = 1 - (1 - result.risk) * (1 - RISK_MODEL.thirdPartyWeight * result.thirdPartyRisk);
  return { program, result, cost, score: totalRisk + cost };
}

/** Calm lane-keeping control used for stabilization and for the handover blend. */
export function computeCalmHoldControl(wsIn, opts = {}) {
  const ws = normalizeWorldState(wsIn);
  const e = ws.ego;
  const lane = Number.isFinite(opts.laneLatM) ? opts.laneLatM : nearestCentre(ws.road, e.roadLatM);
  const st = { t: 0, lat: e.roadLatM, psi: e.headingErrorRad, v: e.speedMps, steer: e.steerRad };
  const steer = lateralSteerCommand(st, e, lane, 0, CALM_GAINS);
  const target = opts.speedTargetMps ?? e.speedMps;
  const decel = opts.decelMps2 ?? 1.0;
  let aDem = 0;
  if (e.speedMps > target + 0.1) aDem = -Math.min(decel, (e.speedMps - target) / 0.5);
  else if (e.speedMps < target - 0.5) aDem = Math.min(1.0, (target - e.speedMps) / 1.0);
  return { steer, aDem };
}

export function makeCalmHoldController(wsIn, opts = {}) {
  const ws = normalizeWorldState(wsIn);
  const e = ws.ego;
  const lane = Number.isFinite(opts.laneLatM) ? opts.laneLatM : nearestCentre(ws.road, e.roadLatM);
  const target = opts.speedTargetMps ?? e.speedMps;
  const decel = opts.decelMps2 ?? 1.0;
  return (st, out) => {
    out.steer = lateralSteerCommand(st, e, lane, 0, CALM_GAINS);
    out.aDem = st.v > target + 0.1 ? -Math.min(decel, (st.v - target) / 0.5) : st.v < target - 0.5 ? Math.min(1.0, (target - st.v) / 1.0) : 0;
    return out;
  };
}

/**
 * Lane-change commitment: once a lateral manoeuvre is under way a flip to the opposite side is refused unless the
 * continuing plan has become clearly unsafe (prevents steering dither between mirror-image strategies).
 */
function commitsToPlan(plan, best, current, ws) {
  const L = plan.strategy?.lateralOffsetM ?? 0;
  const B = best.program.strategy?.lateralOffsetM ?? 0;
  if (L === 0 || B === 0 || Math.sign(L) === Math.sign(B)) return false;
  const span = plan.finalLat - plan.latStart;
  if (Math.abs(span) < 0.5) return false;
  const progress = (ws.ego.roadLatM - plan.latStart) / span;
  return progress >= 0.3 && current.result.risk < 0.6;
}

export const REFERENCE_PROPOSER_DEFAULTS = Object.freeze({
  replanIntervalS: 0.1,
  replanImprovement: 0.12,
  unavoidableRisk: 0.45,
  allowReverse: false,
});

/**
 * Deterministic receding-horizon reference planner over the 15-strategy catalog. It re-observes every
 * 0.1 s, re-scores the continuing plan against every alternative from the *current* state, switches only
 * when an alternative is clearly better (or the plan became infeasible) and falls back to the minimum-risk
 * sweep when every strategy still predicts a collision. Pluggable: any object with `propose(ctx)` and
 * `reset()` can replace it (an RL policy, T02's decision model, ...).
 */
export function createReferenceProposer(options = {}) {
  const cfg = { ...REFERENCE_PROPOSER_DEFAULTS, ...options };
  let plan = null;
  const out = { steer: 0, aDem: 0 };
  const st = { t: 0, lat: 0, psi: 0, v: 0, steer: 0, x: 0, z: 0, heading: 0, yawRate: 0 };

  const stateOf = (ws, tp) => {
    st.t = tp;
    st.lat = ws.ego.roadLatM;
    st.psi = ws.ego.headingErrorRad;
    st.v = ws.ego.speedMps;
    st.steer = ws.ego.steerRad;
    return st;
  };

  const api = {
    kind: "reference-receding-horizon-v1",
    reset() {
      plan = null;
    },
    get plan() {
      return plan;
    },
    propose(ctx) {
      const ws = normalizeWorldState(ctx.worldState ?? ctx.ws);
      const tS = ctx.tS;
      const first = !plan || ctx.fresh === true;
      const due = first || ctx.forceReplan === true || tS - plan.lastEvalS >= cfg.replanIntervalS - 1e-9;
      let replanned = false;
      let replanReason = null;
      if (due) {
        replanned = true;
        const evals = [];
        for (const strategy of RECOVERY_STRATEGY_CATALOG) {
          if (strategy.family === "reverse" && !cfg.allowReverse) continue;
          const program = buildStrategyProgram(strategy, ws, { homeLatM: ctx.homeLatM });
          if (program.feasible) evals.push(evaluateProgram(ws, program, ctx.constraints));
        }
        evals.sort((a, b) => a.score - b.score);
        let best = evals[0];
        let current = null;
        if (plan && !plan.fallback) {
          const continued = buildStrategyProgram(plan.strategy, ws, { latStartM: plan.latStart, v0: plan.v0, offsetS: tS - plan.t0, homeLatM: plan.homeLat });
          current = evaluateProgram(ws, continued, ctx.constraints);
        }
        let adopt = null;
        if (first || !plan) {
          adopt = best;
          replanReason = "initial";
        } else if (plan.fallback) {
          adopt = best;
          replanReason = "reobserve-after-minimum-risk";
        } else if (best.program.id === plan.id) {
          replanReason = "periodic-reobserve";
          plan.riskNow = current.result.risk;
        } else if (commitsToPlan(plan, best, current, ws)) {
          replanReason = "periodic-reobserve";
          plan.riskNow = current.result.risk;
        } else if (current.result.risk > 0.4 || best.score < current.score - cfg.replanImprovement) {
          adopt = best;
          const c = current.result.collision;
          replanReason = c ? (c.rear ? "secondary-rear-threat" : c.vru ? "vru-conflict" : "gap-closed") : "better-strategy";
        } else {
          replanReason = "periodic-reobserve";
          plan.riskNow = current.result.risk;
        }
        if (adopt && adopt.result.risk > cfg.unavoidableRisk && adopt.result.collisionS < Infinity) {
          const keep = plan?.fallback && plan.candidate ? { candidate: plan.candidate, latStart: plan.latStart, elapsedS: tS - plan.t0 } : null;
          const fb = computeMinimumRiskFallback(ws, ctx.currentControl ?? null, { constraints: ctx.constraints, keep });
          if (fb.predicted.severityTotal < adopt.result.severityTotal * 0.95 || (!fb.predicted.vruContact && adopt.result.contacts.some((c) => c.vru)) || fb.kept) {
            const continuing = fb.kept && plan?.fallback;
            plan = {
              id: fb.id, index: fb.index, strategy: null, program: fb.program, candidate: fb.candidate,
              t0: continuing ? plan.t0 : tS, lastEvalS: tS, latStart: continuing ? plan.latStart : ws.ego.roadLatM, v0: ws.ego.speedMps, homeLat: ctx.homeLatM,
              riskNow: fb.predicted.risk, fallback: true, finalLat: fb.program.finalLat, severity: fb.predicted.severityTotal,
            };
            replanReason = "no-collision-free-option";
            adopt = null;
          }
        }
        if (adopt) {
          plan = { id: adopt.program.id, index: adopt.program.index, strategy: adopt.program.strategy, program: adopt.program, t0: tS, lastEvalS: tS, latStart: ws.ego.roadLatM, v0: ws.ego.speedMps, homeLat: adopt.program.homeLat, riskNow: adopt.result.risk, fallback: false, finalLat: adopt.program.finalLat };
        } else if (plan) plan.lastEvalS = tS;
      }
      plan.program.controller(stateOf(ws, tS - plan.t0), out);
      return {
        control: { steer: out.steer, aDem: out.aDem },
        policyControl: null,
        strategyId: plan.id,
        strategyIndex: plan.index,
        replanned,
        replanReason,
        predictedRisk: plan.riskNow,
        minimumRisk: plan.fallback,
        finalLatM: plan.finalLat,
      };
    },
  };
  return api;
}

/* ----------------------------------------------------------------------------------------------
 * Minimum-risk fallback: when every collision-free option is physically impossible
 * -------------------------------------------------------------------------------------------- */

export const MINIMUM_RISK_DEFAULTS = Object.freeze({
  decelFractions: Object.freeze([0, 0.3, 0.55, 0.8, 1]),
  shiftsM: Object.freeze([0, -0.8, 0.8]),
  releaseAfterS: Object.freeze([null, 0.8]),
  releaseFraction: 0.35,
  // Moving into a neighbouring lane to graze slower / same-speed traffic instead of a high-closing-speed impact.
  // Off by default: the experiment in the T04 handoff measured higher realized severity than lane-aligned braking.
  laneDeparture: Object.freeze({ enabled: false, decelFractions: Object.freeze([0.55, 1]), durationS: 1.2, penalty: 20 }),
  horizonS: 4.5,
  weights: Object.freeze({ vru: 3, tanker: 2.5, heavy: 1.3, vehicle: 1, static: 1, boundary: 1, rear: 0.8, otherParty: 0 }),
  lateralPenalty: 4,
  continuityWeight: 0.01,
  keepMargin: 0.1,
});

const MRF_PLAN = Object.freeze({ id: "MINIMUM_RISK_MITIGATION", index: 13 });
const DEPARTURE_GAINS = Object.freeze({ kPsi: 2.6, lookT: 0.7, minLook: 7 });

function makeMinimumRiskProgram(ws, candidate, latStart, offsetS = 0) {
  const e = ws.ego;
  const avail = availableBrakeMps2(e);
  const target = latStart + candidate.shiftM;
  const segs = candidate.shiftM === 0 ? [] : [{ t0: 0, t1: candidate.durationS ?? 1.0, to: target }];
  const gains = candidate.kind === "lane-departure" ? DEPARTURE_GAINS : CALM_GAINS;
  const ref = { y: latStart, rate: 0 };
  const controller = (st, out) => {
    const tp = st.t + offsetS;
    scheduleAt(segs, latStart, tp, ref);
    out.steer = lateralSteerCommand(st, e, ref.y, ref.rate, gains);
    const f = candidate.releaseS !== null && tp >= candidate.releaseS ? candidate.decelFraction * candidate.releaseFraction : candidate.decelFraction;
    out.aDem = st.v > 0.15 ? -f * avail : 0;
    return out;
  };
  return { ...MRF_PLAN, strategy: null, feasible: true, controller, latStart, v0: e.speedMps, segs, finalLat: segs.length ? target : latStart, homeLat: latStart, candidate };
}

function weightedSeverity(contacts, weights) {
  let total = 0;
  for (const c of contacts) {
    const w = c.kind === "vru" ? weights.vru : c.kind === "tanker" ? weights.tanker : c.kind === "heavy" ? weights.heavy : c.kind === "boundary" ? weights.boundary : c.kind === "static" ? weights.static : weights.vehicle;
    total += c.severity * w * (c.rear ? weights.rear : 1) + weights.otherParty * (c.otherSeverity ?? 0);
  }
  return total;
}

/**
 * Energy-based minimum-risk selection for situations where no strategy avoids every collision. It sweeps
 * braking level x small lane-aligned shift x optional brake release (plus, optionally, one lane departure to
 * graze neighbouring traffic), rolls each out on the real plant with the surrounding-driver prior and picks the
 * least weighted impact severity: VRU and tanker contacts dominate, the other party's harm is counted.
 */
export function computeMinimumRiskFallback(worldState, currentControl = null, options = {}) {
  const ws = normalizeWorldState(worldState);
  const cfg = { ...MINIMUM_RISK_DEFAULTS, ...options, laneDeparture: { ...MINIMUM_RISK_DEFAULTS.laneDeparture, ...(options.laneDeparture ?? {}) } };
  const weights = { ...MINIMUM_RISK_DEFAULTS.weights, ...(options.weights ?? {}) };
  const e = ws.ego;
  const latStart = e.roadLatM;
  const roomLeft = Math.max(0, ws.road.boundLeftM - e.widthM / 2 - 0.3 - latStart);
  const roomRight = Math.max(0, latStart - e.widthM / 2 - 0.3 - ws.road.boundRightM);
  let best = null;
  let evaluated = 0;
  const consider = (candidate, penalty) => {
    const program = makeMinimumRiskProgram(ws, candidate, latStart);
    const result = predictRollout(ws, constrainController(program.controller, options.constraints ?? null), { horizonS: cfg.horizonS });
    evaluated++;
    // Near misses and road-edge excursions that do not become contacts still cost something, so the sweep keeps
    // the VRU sanctuary and the carriageway when several candidates are collision-free.
    const nearMiss = 25 * Math.max(0, RISK_MODEL.nearMissVruM - result.minVruGapM) + 5 * Math.max(0, RISK_MODEL.nearMissVehicleM - result.minGapM) + 50 * Math.max(0, result.boundaryExceedM + 0.1);
    let score = weightedSeverity(result.contacts, weights) + penalty + nearMiss + 40 * clamp(result.peakYawRateRadS - 0.4, 0, 1);
    if (currentControl) score += cfg.continuityWeight * Math.abs(-candidate.decelFraction * availableBrakeMps2(e) - currentControl.aDem);
    const entry = { candidate, program, result, score };
    if (!best || score < best.score) best = entry;
  };
  for (const decelFraction of cfg.decelFractions) {
    for (const shiftM of cfg.shiftsM) {
      if ((shiftM > 0 && shiftM > roomLeft) || (shiftM < 0 && -shiftM > roomRight)) continue;
      for (const releaseS of cfg.releaseAfterS) {
        if (releaseS !== null && decelFraction === 0) continue;
        consider({ kind: "in-lane", decelFraction, shiftM, releaseS, releaseFraction: cfg.releaseFraction }, cfg.lateralPenalty * Math.abs(shiftM));
      }
    }
  }
  if (cfg.laneDeparture.enabled) {
    for (const dir of [-1, 1]) {
      let target = null;
      for (const c of ws.road.centres) {
        const d = (c - latStart) * dir;
        if (d > ws.road.laneWidthM * 0.5 && (target === null || d < (target - latStart) * dir)) target = c;
      }
      if (target === null) continue;
      const shiftM = target - latStart;
      if ((shiftM > 0 && shiftM > roomLeft) || (shiftM < 0 && -shiftM > roomRight)) continue;
      for (const decelFraction of cfg.laneDeparture.decelFractions) {
        consider({ kind: "lane-departure", decelFraction, shiftM, releaseS: null, releaseFraction: 1, durationS: cfg.laneDeparture.durationS }, cfg.laneDeparture.penalty);
      }
    }
  }
  // Commitment: keep executing the previously chosen candidate unless a new one is clearly better, so the
  // receding-horizon replan does not dither between braking levels (every delay raises the impact speed).
  let kept = false;
  if (options.keep) {
    const k = options.keep;
    const program = makeMinimumRiskProgram(ws, k.candidate, k.latStart, k.elapsedS);
    const result = predictRollout(ws, constrainController(program.controller, options.constraints ?? null), { horizonS: cfg.horizonS });
    evaluated++;
    const score = weightedSeverity(result.contacts, weights) + 40 * clamp(result.peakYawRateRadS - 0.4, 0, 1)
      + (k.candidate.kind === "lane-departure" ? cfg.laneDeparture.penalty : cfg.lateralPenalty * Math.abs(k.candidate.shiftM));
    if (score <= best.score * (1 + cfg.keepMargin) + 1) {
      best = { candidate: k.candidate, program, result, score };
      kept = true;
    }
  }
  const st = { t: options.keep && kept ? options.keep.elapsedS : 0, lat: e.roadLatM, psi: e.headingErrorRad, v: e.speedMps, steer: e.steerRad };
  const control = { steer: 0, aDem: 0 };
  best.program.controller(kept ? { ...st, t: 0 } : st, control);
  const r = best.result;
  return {
    ...MRF_PLAN,
    control: { steer: control.steer, aDem: control.aDem },
    program: best.program,
    candidate: best.candidate,
    kept,
    predicted: {
      risk: r.risk,
      severityTotal: r.severityTotal,
      weightedSeverity: best.score,
      collisionS: r.collisionS,
      vruContact: r.contacts.some((c) => c.vru),
      tankerContact: r.contacts.some((c) => c.tanker),
      contacts: r.contacts.map((c) => ({ kind: c.kind, tS: c.tS, closingMps: c.closingMps, rear: c.rear })),
    },
    evaluated,
    reason: "no-collision-free-option",
  };
}

/* ----------------------------------------------------------------------------------------------
 * Independent safety layer (Section 17)
 * -------------------------------------------------------------------------------------------- */

export const SAFETY_LAYER_LIMITS = Object.freeze({
  vruSanctuaryM: 1.15,
  boundaryMarginM: 0.1,
  rearMinGapM: 0.3,
  frictionUtilization: 1.0,
  occlusionShadow: 0.45,
  swerveSpeedMps: 9,
  swerveLateralM: 0.9,
  checkHorizonS: 1.2,
  checkDtS: 0.06,
  steerHoldS: 0.4,
  uncertaintyPaddingM: 0.4,
  steerRateEps: 1e-4,
});

/** Largest ego deceleration that a fast follower (reaction + max braking prior) can still avoid rear-ending. */
export function rearImpactBrakeCapMps2(ws, threats, limits = SAFETY_LAYER_LIMITS) {
  const e = ws.ego;
  const avail = availableBrakeMps2(e);
  const sPsi = Math.sin(e.headingErrorRad ?? 0);
  const cPsi = Math.cos(e.headingErrorRad ?? 0);
  let follower = null;
  let followerRoadFwd = -Infinity;
  for (const p of ws.participants) {
    const roadFwd = p.fwdM * cPsi - p.latM * sPsi;
    const roadLat = p.fwdM * sPsi + p.latM * cPsi;
    if (p.vru || p.kind === "static" || roadFwd >= 0 || Math.abs(roadLat) > FOLLOWER_PRIOR.laneMatchM || p.relVf <= 1.0) continue;
    if (!follower || roadFwd > followerRoadFwd) {
      follower = p;
      followerRoadFwd = roadFwd;
    }
  }
  if (!follower) return avail;
  const gap0 = -followerRoadFwd - (follower.lengthM + e.lengthM) / 2;
  const vf0 = e.speedMps + follower.relVf;
  for (let a = avail; a > 1.0; a -= 0.25) {
    let xe = 0;
    let xf = 0;
    let ve = e.speedMps;
    let vf = vf0;
    let ok = true;
    for (let t = 0; t < 6; t += 0.05) {
      ve = Math.max(0, ve - a * 0.05);
      vf = t >= FOLLOWER_PRIOR.reactionS ? Math.max(0, vf - FOLLOWER_PRIOR.maxBrakeMps2 * 0.05) : vf;
      xe += ve * 0.05;
      xf += vf * 0.05;
      if (gap0 + xe - xf < limits.rearMinGapM) {
        ok = false;
        break;
      }
      if (ve === 0 && vf === 0) break;
    }
    if (ok) return a;
  }
  return 1.0;
}

function makeHeldController(control, steerHoldS) {
  return (st, out) => {
    out.steer = st.t < steerHoldS ? control.steer : 0;
    out.aDem = control.aDem;
    return out;
  };
}

function actuatorLimits(ws, prev, dt, limits) {
  const e = ws.ego;
  const steerLimit = Math.min(e.maxSteerRad, Math.max(0.24, frictionLimitedSteerRad(e, e.speedMps, 0.98)));
  const maxStep = Math.max(e.steerRateRadS * dt, 0.085);
  return { steerLimit, maxStep, avail: availableBrakeMps2(e), accelMax: Math.min(e.accelerationMps2, e.gripFactor * e.tireGripMps2), prev, limits };
}

function clampPhysical(c, act, violations) {
  let steer = c.steer;
  let aDem = c.aDem;
  const eps = act.limits.steerRateEps;
  const lo = act.prev.steer - act.maxStep - eps;
  const hi = act.prev.steer + act.maxStep + eps;
  if (steer > hi || steer < lo) {
    violations.push({ id: "steering-rate", class: "physical", magnitude: Math.abs(steer - clamp(steer, lo, hi)) });
    steer = clamp(steer, act.prev.steer - act.maxStep, act.prev.steer + act.maxStep);
  }
  if (Math.abs(steer) > act.steerLimit + eps) {
    violations.push({ id: "steer-limit", class: "physical", magnitude: Math.abs(steer) - act.steerLimit });
    steer = clamp(steer, -act.steerLimit, act.steerLimit);
  }
  if (aDem < -act.avail - 1e-6) {
    violations.push({ id: "braking-limit", class: "physical", magnitude: -act.avail - aDem });
    aDem = -act.avail;
  } else if (aDem > act.accelMax + 1e-6) {
    violations.push({ id: "accel-limit", class: "physical", magnitude: aDem - act.accelMax });
    aDem = act.accelMax;
  }
  return { steer, aDem };
}

function envelopeViolations(ws, threats, act, c, ctx, out) {
  const e = ws.ego;
  const lim = act.limits;
  const v = e.speedMps;
  const grip = e.gripFactor * e.tireGripMps2;
  const effSteer = Math.min(Math.abs(c.steer), frictionLimitedSteerRad(e, v, 0.96));
  const aLat = (v * v * Math.tan(effSteer)) / e.wheelbaseM;
  const util = Math.hypot(c.aDem, aLat) / Math.max(grip, 0.5);
  if (util > lim.frictionUtilization + 1e-6) out.push({ id: "friction-circle", class: "physical", magnitude: util - lim.frictionUtilization });
  const roll = predictRollout(ws, makeHeldController(c, lim.steerHoldS), { horizonS: lim.checkHorizonS, dt: lim.checkDtS });
  const pad = lim.uncertaintyPaddingM * ws.uncertainty;
  if (ctx.vruGap0 !== undefined && Number.isFinite(roll.minVruGapM)) {
    const required = Math.min(lim.vruSanctuaryM + pad, ctx.vruGap0);
    if (roll.minVruGapM < required - 0.02) out.push({ id: "vru-sanctuary", class: "envelope", magnitude: required - roll.minVruGapM });
  }
  const allowed = Math.max(-lim.boundaryMarginM, ctx.exceed0 + 0.02);
  if (roll.boundaryExceedM > allowed) out.push({ id: "road-boundary", class: "envelope", magnitude: roll.boundaryExceedM - allowed });
  if (ctx.rearCap !== undefined && c.aDem < -ctx.rearCap - 0.05) out.push({ id: "rear-impact-brake-cap", class: "envelope", magnitude: -ctx.rearCap - c.aDem });
  if (v >= lim.swerveSpeedMps) {
    const dy = roll.end.roadLatM - e.roadLatM;
    const side = dy > 0 ? "left" : "right";
    if (Math.abs(dy) >= lim.swerveLateralM && ws.occlusion[side] >= lim.occlusionShadow) {
      out.push({ id: "occluded-shadow-swerve", class: "envelope", magnitude: Math.abs(dy), side: sgn(dy) });
    }
  }
  const stopDist = (v * v) / (2 * Math.max(act.avail, 1)) + v * 0.3;
  if (c.aDem > 0.1 && ws.visibilityRangeM < stopDist + 5) out.push({ id: "visibility-speed", class: "envelope", magnitude: stopDist + 5 - ws.visibilityRangeM });
}

function buildCandidates(c, act, ctx) {
  const loSteer = Math.max(-act.steerLimit, act.prev.steer - act.maxStep);
  const hiSteer = Math.min(act.steerLimit, act.prev.steer + act.maxStep);
  const steerRaw = [];
  for (const m of [1, 0.8, 0.6, 0.4, 0.2, 0, -0.4]) steerRaw.push(c.steer * m);
  for (const f of [-0.4, -0.2, -0.1, -0.05, -0.02, 0.02, 0.05, 0.1, 0.2, 0.4]) {
    steerRaw.push(clamp(f * act.steerLimit, -act.steerLimit, act.steerLimit));
  }
  const steerBestDist = new Map();
  for (let i = 0; i < steerRaw.length; i++) {
    const rawS = steerRaw[i];
    const clampedS = clamp(rawS, loSteer, hiSteer);
    const keyS = Math.round(clampedS * 1e6);
    const dS = Math.abs(rawS - c.steer) / Math.max(0.2 * act.steerLimit, 1e-3);
    const prev = steerBestDist.get(keyS);
    if (!prev || dS < prev.dS) steerBestDist.set(keyS, { steer: clampedS, dS });
  }
  const accelRaw = [];
  for (const d of [0, -0.75, -1.5, -2.5, -4, -act.avail, 0.75, 1.5, 2.5, 4]) {
    accelRaw.push(clamp(c.aDem + d, -act.avail, act.accelMax));
  }
  for (const a of [0, -1, -2, -3, -4, -5, -6]) if (a >= -act.avail) accelRaw.push(a);
  if (ctx.rearCap !== undefined) accelRaw.push(clamp(-ctx.rearCap, -act.avail, act.accelMax));
  const accelBestDist = new Map();
  for (let i = 0; i < accelRaw.length; i++) {
    const clampedA = clamp(accelRaw[i], -act.avail, act.accelMax);
    const keyA = Math.round(clampedA * 1e6);
    const dA = Math.abs(clampedA - c.aDem) / 2.5;
    const prev = accelBestDist.get(keyA);
    if (!prev || dA < prev.dA) accelBestDist.set(keyA, { aDem: clampedA, dA });
  }
  const list = [];
  for (const { steer, dS } of steerBestDist.values()) {
    for (const { aDem, dA } of accelBestDist.values()) {
      if (Math.abs(steer - c.steer) < 1e-9 && Math.abs(aDem - c.aDem) < 1e-9) continue;
      list.push({ steer, aDem, dist: dS + dA });
    }
  }
  list.sort((a, b) => a.dist - b.dist);
  return list;
}

const controlDistance = (a, b) => Math.abs(a.steer - b.steer) / 0.1 + Math.abs(a.aDem - b.aDem) / 3;

/**
 * Independent certification of one control proposal (Section 17). Checks steering rate, braking, the tyre
 * friction circle, VRU sanctuary (>= 1.15 m), road-boundary retention, the rear-impact brake cap and the
 * occlusion / uncertainty constraint with its own geometry (it shares only the plant integrator with the
 * planner). Violations are repaired by projecting to the nearest certified command; if none exists the
 * minimum-risk fallback is returned and flagged. The result records who contributed what.
 *
 * proposal: { control | steer, aDem, policyControl?, strategyId?, source?, humanControl? }
 * context:  { worldState, previousControl?, dt?, threats?, humanControl?, authority?, limits? }
 */
export function certifyActionWithIndependentSafetyLayer(proposal, context = {}) {
  const ws = normalizeWorldState(context.worldState ?? context.ws);
  const e = ws.ego;
  const dt = context.dt ?? STEP;
  const limits = context.limits ? { ...SAFETY_LAYER_LIMITS, ...context.limits } : SAFETY_LAYER_LIMITS;
  const prev = context.previousControl ?? { steer: e.steerRad, aDem: e.accelMps2 };
  const threats = context.threats ?? analyzeThreats(ws);
  const proposed = { steer: finite(proposal?.control?.steer ?? proposal?.steer, 0), aDem: finite(proposal?.control?.aDem ?? proposal?.aDem, 0) };
  const act = actuatorLimits(ws, prev, dt, limits);

  const ctx = { vruGap0: undefined, exceed0: 0, rearCap: undefined };
  for (const p of ws.participants) {
    if (!p.vru) continue;
    const gap = circleBoxGap(0, 0, 0, e.lengthM / 2, e.widthM / 2, p.latM, p.fwdM, p.widthM / 2);
    ctx.vruGap0 = ctx.vruGap0 === undefined ? gap : Math.min(ctx.vruGap0, gap);
  }
  const psi = Math.abs(e.headingErrorRad);
  const reach0 = (e.widthM / 2) * Math.cos(psi) + (e.lengthM / 2) * Math.sin(psi);
  ctx.exceed0 = Math.max(e.roadLatM + reach0 - ws.road.boundLeftM, ws.road.boundRightM - (e.roadLatM - reach0));
  const avail = act.avail;
  let rearCap = avail;
  if (threats.rearFast && (threats.leftEscapeOk || threats.rightEscapeOk)) {
    rearCap = rearImpactBrakeCapMps2(ws, threats, limits);
    if (rearCap < avail - 0.1) ctx.rearCap = rearCap;
  }

  const physical = [];
  const conditioned = clampPhysical(proposed, act, physical);
  const envelope = [];
  envelopeViolations(ws, threats, act, conditioned, ctx, envelope);
  let control = conditioned;
  let certified = envelope.length === 0;
  let fallback = null;
  let tried = 0;
  if (!certified) {
    for (const cand of buildCandidates(conditioned, act, ctx)) {
      tried++;
      const cc = clampPhysical(cand, act, []);
      const probe = [];
      envelopeViolations(ws, threats, act, cc, ctx, probe);
      if (probe.length === 0) {
        control = cc;
        certified = true;
        break;
      }
    }
  }
  if (!certified) {
    fallback = computeMinimumRiskFallback(ws, prev, { constraints: null });
    control = clampPhysical(fallback.control, act, []);
  }

  const constraints = {};
  if (rearCap < avail - 0.1 && threats.rearFast) constraints.minADem = -rearCap;
  if (e.speedMps >= limits.swerveSpeedMps) {
    const left = ws.occlusion.left >= limits.occlusionShadow;
    const right = ws.occlusion.right >= limits.occlusionShadow;
    if (left && !right) constraints.noSteerToward = 1;
    else if (right && !left) constraints.noSteerToward = -1;
  }
  if (Number.isFinite(constraints.minADem) && control.aDem < constraints.minADem) {
    control = clampPhysical({ steer: control.steer, aDem: constraints.minADem }, act, []);
  }
  if (constraints.noSteerToward === 1 && control.steer > 0) {
    control = clampPhysical({ steer: 0, aDem: control.aDem }, act, []);
  } else if (constraints.noSteerToward === -1 && control.steer < 0) {
    control = clampPhysical({ steer: 0, aDem: control.aDem }, act, []);
  }
  const finalResiduals = [];
  if (control !== conditioned || envelope.length > 0) {
    envelopeViolations(ws, threats, act, control, ctx, finalResiduals);
  }
  if (Number.isFinite(constraints.minADem) && control.aDem < constraints.minADem - 1e-6) {
    finalResiduals.push({ id: "rear-impact-cap-residual", class: "envelope", magnitude: constraints.minADem - control.aDem });
  }
  if (constraints.noSteerToward === 1 && control.steer > 1e-6) {
    finalResiduals.push({ id: "occlusion-no-steer-left-residual", class: "envelope", magnitude: control.steer });
  }
  if (constraints.noSteerToward === -1 && control.steer < -1e-6) {
    finalResiduals.push({ id: "occlusion-no-steer-right-residual", class: "envelope", magnitude: -control.steer });
  }
  certified = finalResiduals.length === 0;

  const envelopeOverride = envelope.length > 0;
  const changedFromConditioned = controlDistance(control, conditioned) > 0.01;
  const adjusted = controlDistance(control, proposed) > 0.01;
  const violations = [...physical, ...envelope, ...finalResiduals];
  const overrideReason = envelopeOverride
    ? envelope.map((v) => v.id).join("+")
    : physical.length
      ? `actuator-limit:${physical.map((v) => v.id).join("+")}`
      : null;
  const attribution = {
    policyProposed: proposal?.policyControl ?? null,
    decisionModelSelected: proposal?.strategyId ?? null,
    safetyLayerOverrode: envelopeOverride && (changedFromConditioned || fallback !== null),
    humanInput: context.humanControl ?? proposal?.humanControl ?? null,
    conflictType: context.conflictType ?? threats.conflictType,
    overrideReason: envelopeOverride ? overrideReason : null,
    source: proposal?.source ?? null,
  };
  return {
    certified,
    control,
    proposed,
    conditioned,
    adjusted,
    actuatorConditioned: physical.length > 0,
    envelopeOverride,
    fallback: fallback !== null,
    fallbackInfo: fallback ? { candidate: fallback.candidate, predicted: fallback.predicted, evaluated: fallback.evaluated } : null,
    violations,
    overrideReason,
    constraints,
    attribution,
    candidatesTried: tried,
    work: { proposerDelta: controlDistance(conditioned, context.humanControl ?? prev), layerDelta: controlDistance(control, conditioned) },
  };
}

/* ----------------------------------------------------------------------------------------------
 * The 8-state intervention FSM
 * -------------------------------------------------------------------------------------------- */

const S = Object.freeze({
  MANUAL: "MANUAL_DRIVING",
  MONITOR: "RISK_MONITORING",
  EMERGING: "EMERGING_HAZARD",
  CRITICAL: "CRITICAL_HAZARD",
  AUTONOMOUS: "AUTONOMOUS_INTERVENTION",
  RECOVERY: "ACTIVE_RECOVERY",
  STABILIZE: "STABILIZATION",
  HANDOVER: "SAFE_HANDOVER",
});

/** Allowed authority range per state (AI share of the final command). */
export const AUTHORITY_BY_STATE = Object.freeze({
  MANUAL_DRIVING: Object.freeze([0, 0]),
  RISK_MONITORING: Object.freeze([0, 0]),
  EMERGING_HAZARD: Object.freeze([0, 0.18]),
  CRITICAL_HAZARD: Object.freeze([0, 1]),
  AUTONOMOUS_INTERVENTION: Object.freeze([1, 1]),
  ACTIVE_RECOVERY: Object.freeze([1, 1]),
  STABILIZATION: Object.freeze([1, 1]),
  SAFE_HANDOVER: Object.freeze([0, 1]),
});

const AI_STATES = new Set([S.CRITICAL, S.AUTONOMOUS, S.RECOVERY, S.STABILIZE, S.HANDOVER]);

/** World-style command, pedal command or `{ steer, aDem }` -> control (with the commanded speed target when there is one). */
export function resolveHumanControl(raw, ego, dt) {
  if (!raw) return { steer: ego.steerRad, aDem: 0 };
  if (Number.isFinite(raw.aDem)) return { steer: finite(raw.steer, 0), aDem: raw.aDem };
  const base = raw.steerNorm !== undefined && raw.steer === undefined
    ? commandToControl({ ...raw, steer: clamp(raw.steerNorm, -1, 1) * ego.maxSteerRad }, ego, dt)
    : commandToControl(raw, ego, dt);
  if (raw.targetSpeed !== undefined && !raw.coasting && Number.isFinite(raw.targetSpeed)) {
    base.targetSpeedMps = raw.targetSpeed;
    if (Number.isFinite(raw.decelerationMps2)) base.decelMps2 = raw.decelerationMps2;
  }
  return base;
}

export class EmergencyInterventionFsm {
  constructor(options = {}) {
    this.cfg = { ...FSM_DEFAULTS, ...options, stabilization: { ...FSM_DEFAULTS.stabilization, ...(options.stabilization ?? {}) } };
    this.proposer = options.proposer ?? createReferenceProposer(options.proposerOptions);
    this.reset();
  }

  reset() {
    this.state = S.MANUAL;
    this.stateSinceS = 0;
    this.tS = 0;
    this.steps = 0;
    this.authority = 0;
    this.emergingAlpha = 0;
    this.prevOut = null;
    this.prevAi = null;
    this.prevAuthority = 0;
    this.lastUrgentBoost = false;
    this.steerLatch = false;
    this.brakeLatch = false;
    this.timers = { crit: 0, clear: 0, recovered: 0, stable: 0, deferred: 0, speedTimeout: 0 };
    this.handoverStartS = null;
    this.homeLatM = null;
    this.finalLatM = null;
    this.fresh = true;
    this.constraints = null;
    this.takeoverSnapshot = null;
    this._cachedHumanPred = null;
    this._cachedHumanPredStep = -999;
    this.entrySpeedMps = null;
    this.planRisk = 0;
    this.memory = new Map();
    this.metrics = {
      steps: 0,
      transitions: [],
      stateTicks: Object.fromEntries(INTERVENTION_STATES.map((s) => [s, 0])),
      replanCount: 0,
      replans: [],
      strategySwitchCount: 0,
      takeovers: 0,
      unnecessaryInterventions: 0,
      unnecessaryDetails: [],
      abortedHandovers: 0,
      deferredHandoverS: 0,
      controlledTicks: 0,
      maxAuthorityRatePerS: 0,
      maxControlledSteerStepRatio: 0,
      maxControlledSteerStepRad: 0,
      maxControlledBrakeJerkMps3: 0,
      contribution: {
        aiAuthorityTicks: 0,
        proposalTicks: 0,
        policyProposedTicks: 0,
        decisionModelTicks: 0,
        safetyOverrideTicks: 0,
        actuatorConditionedTicks: 0,
        fallbackTicks: 0,
        proposerWork: 0,
        layerWork: 0,
        overrideReasons: {},
      },
    };
    this.trace = [];
    this.proposer.reset?.();
  }

  transition(to, reason, extra = null) {
    if (to === this.state) return;
    const from = this.state;
    this.metrics.transitions.push({ tS: this.tS, from, to, reason, authority: this.authority, ...(extra ?? {}) });
    this.state = to;
    this.stateSinceS = this.tS;
    const T = this.timers;
    T.clear = 0;
    T.stable = 0;
    T.recovered = 0;
    T.crit = 0;
    T.speedTimeout = 0;
    if (to === S.STABILIZE) T.deferred = 0;
    this.thisTick.push({ from, to, reason });
  }

  dwellS() {
    return this.tS - this.stateSinceS;
  }

  updateHome(ws) {
    const e = ws.ego;
    const c = nearestCentre(ws.road, e.roadLatM);
    const settled = Math.abs(e.headingErrorRad) <= 0.04 && Math.abs(e.roadLatM - c) <= 0.6 && Math.abs(e.yawRateRadS) <= 0.1;
    if (this.homeLatM === null || (settled && (this.state === S.MANUAL || this.state === S.MONITOR))) this.homeLatM = c;
  }

  classify(ws, threats, humanPred, tc) {
    const cfg = this.cfg;
    const e = ws.ego;
    const avail = availableBrakeMps2(e);
    const urgency = threats.requiredDecelMps2 / Math.max(avail, 1);
    const heavyCollision = humanPred.collision && (humanPred.collision.kind === "tanker" || humanPred.collision.kind === "heavy");
    const tankerImminent = Boolean(heavyCollision) && humanPred.collisionS < cfg.heavyCriticalTtcS;
    const crit = tc < cfg.criticalTtcS || humanPred.risk >= cfg.criticalRisk || tankerImminent || (urgency >= 0.8 && threats.frontTtcS < 3.5);
    const emerging = tc < cfg.emergingTtcS || humanPred.risk >= cfg.emergingRisk || threats.vruUrgency >= 0.5 || urgency >= 0.55;
    const maxOcc = Math.max(ws.occlusion.left, ws.occlusion.right, ws.occlusion.front);
    const monitoring = threats.minTtcS < cfg.monitoringTtcS || humanPred.collisionS < 3.0 || humanPred.risk >= cfg.monitoringRisk
      || threats.heavyProximity >= 0.45 || (maxOcc >= 0.5 && e.speedMps > 6) || threats.vruUrgency >= 0.3 || urgency >= 0.35;
    return { crit, emerging, monitoring, urgency, tankerImminent };
  }

  emergingAlphaTarget(ws, threats, humanPred, human, tc) {
    const cfg = this.cfg;
    const hold = computeCalmHoldControl(ws, { laneLatM: this.homeLatM ?? undefined });
    const dSteer = human.steer - hold.steer;
    const dom = humanPred.collision ? ws.participants.find((p) => p.id === humanPred.collision.id) ?? threats.dominant : threats.dominant;
    let side = 0;
    if (dom && Math.abs(dom.latM) > (ws.ego.widthM + dom.widthM) / 2 - 0.1) side = sgn(dom.latM);
    const into = side !== 0 && sgn(dSteer) === side && Math.abs(dSteer) > 0.003;
    if (!into) return { target: 0, steer: hold.steer, side, into };
    const g = clamp((cfg.emergingTtcS + 0.2 - tc) / (cfg.emergingTtcS - cfg.criticalTtcS), 0.3, 1);
    return { target: cfg.emergingAuthorityCap * g, steer: hold.steer, side, into };
  }

  calmSpeedTarget(ws, threats) {
    const cfg = this.cfg;
    const e = ws.ego;
    const entry = this.entrySpeedMps ?? e.speedMps;
    const cap = Math.max(cfg.calmSpeedFloorMps, cfg.calmSpeedFraction * entry);
    if (threats.rearFast || threats.rearTtcS < 3.5) return Math.max(Math.min(e.speedMps, entry), 0);
    return Math.min(e.speedMps, cap);
  }

  holdPrediction(ws, threats) {
    const lane = this.finalLatM ?? nearestCentre(ws.road, ws.ego.roadLatM);
    return predictRollout(ws, makeCalmHoldController(ws, { laneLatM: lane, speedTargetMps: ws.ego.speedMps }), { horizonS: PREDICTION.humanHorizonS });
  }

  stableNow(ws, threats, appliedADem) {
    const cfg = this.cfg.stabilization;
    const e = ws.ego;
    const lane = this.finalLatM ?? nearestCentre(ws.road, e.roadLatM);
    const calmCap = Math.max(this.cfg.calmSpeedFloorMps, this.cfg.calmSpeedFraction * (this.entrySpeedMps ?? e.speedMps));
    const rearLimited = threats.rearFast || threats.rearTtcS < 4.0;
    return {
      heading: Math.abs(e.headingErrorRad) <= cfg.headingErrorRad,
      yaw: Math.abs(e.yawRateRadS) <= cfg.yawRateRadS,
      clearance: threats.alongsideGapM >= cfg.lateralClearanceM,
      rearTtc: threats.rearTtcS >= cfg.rearTtcS,
      lane: Math.abs(e.roadLatM - lane) <= 0.6,
      speed: e.speedMps <= calmCap + 0.75 || (rearLimited && Math.abs(appliedADem) <= 0.5),
      front: threats.frontTtcS >= 3.0,
    };
  }

  advanceState(ws, threats, humanPred, human, flags, dt, tc) {
    const cfg = this.cfg;
    const T = this.timers;
    const dwell = this.dwellS();
    const goCritical = (reason) => {
      this.takeoverSnapshot = { tS: this.tS, estTtcS: threats.minTtcS, humanCollisionS: humanPred.collisionS, conflictType: threats.conflictType, evalTruth: ws.evalTruth };
      this.entrySpeedMps = ws.ego.speedMps;
      this.fresh = true;
      this.finalLatM = null;
      this.proposer.reset?.();
      this.transition(S.CRITICAL, reason);
    };
    const critPersisted = () => {
      T.crit = flags.crit ? T.crit + dt : 0;
      return flags.crit && (T.crit >= cfg.criticalPersistenceS || tc < 1.0);
    };
    switch (this.state) {
      case S.MANUAL:
        if (critPersisted()) goCritical("predicted-human-risk");
        else if (flags.emerging) this.transition(S.EMERGING, "emerging-hazard");
        else if (flags.monitoring) this.transition(S.MONITOR, "elevated-risk");
        break;
      case S.MONITOR:
        if (critPersisted()) goCritical("predicted-human-risk");
        else if (flags.emerging) this.transition(S.EMERGING, "emerging-hazard");
        else if (!flags.monitoring) {
          T.clear += dt;
          if (T.clear >= cfg.clearHoldS) this.transition(S.MANUAL, "risk-cleared");
        } else T.clear = 0;
        break;
      case S.EMERGING:
        if (critPersisted()) goCritical("predicted-human-risk");
        else if (!flags.emerging) {
          T.clear += dt;
          if (T.clear >= cfg.clearHoldS) this.transition(flags.monitoring ? S.MONITOR : S.MANUAL, "emerging-cleared");
        } else T.clear = 0;
        break;
      case S.CRITICAL:
        if (this.authority >= 0.98) {
          this.metrics.takeovers++;
          const snap = this.takeoverSnapshot;
          const truth = snap?.evalTruth;
          const trueNoConflict = truth ? truth.minTtcS > cfg.falsePositiveTtcS && !truth.conflict : false;
          const estNoConflict = !truth && snap && snap.estTtcS > cfg.falsePositiveTtcS && snap.humanCollisionS > cfg.falsePositiveTtcS && snap.conflictType === "none";
          if (trueNoConflict || estNoConflict) {
            this.metrics.unnecessaryInterventions++;
            this.metrics.unnecessaryDetails.push({ tS: this.tS, ...snap, evalTruth: truth ?? null });
          }
          this.transition(S.AUTONOMOUS, "authority-reached");
        } else if (!flags.crit) {
          T.clear += dt;
          if (T.clear >= cfg.clearHoldS && this.authority < 0.5) this.transition(S.EMERGING, "critical-cleared");
        } else T.clear = 0;
        break;
      case S.AUTONOMOUS:
        if (dwell >= cfg.interventionMinDwellS && (this.planRisk < cfg.criticalRisk || dwell >= PHASE_TIMES_S.immediate)) this.transition(S.RECOVERY, "immediate-threat-handled");
        break;
      case S.RECOVERY: {
        const preImmediate =
          dwell >= 0.4 &&
          threats.frontTtcS >= Math.max(cfg.criticalTtcS, 3.2) &&
          threats.requiredDecelMps2 < 2.0;
        const secondary =
          preImmediate &&
          threats.rearTtcS >= cfg.criticalTtcS &&
          threats.leftTtcS >= cfg.criticalTtcS &&
          threats.rightTtcS >= cfg.criticalTtcS;
        const hold = secondary ? this.holdPrediction(ws, threats) : null;
        if (secondary && hold.collisionS === Infinity && hold.risk < 0.1) {
          T.recovered += dt;
          if (T.recovered >= 0.2) this.transition(S.STABILIZE, "immediate-and-secondary-threats-resolved");
        } else T.recovered = 0;
        if (dwell > cfg.recoverMaxS && this.state === S.RECOVERY) this.transition(S.STABILIZE, "recovery-timeout");
        break;
      }
      case S.STABILIZE: {
        const hold = this.holdPrediction(ws, threats);
        if (
          flags.crit ||
          hold.risk >= 0.14 ||
          hold.collisionS < 2.8 ||
          threats.minTtcS < 2.4 ||
          threats.frontTtcS < 2.9 ||
          threats.requiredDecelMps2 >= 2.0
        ) {
          this.fresh = true;
          this.transition(S.RECOVERY, "hazard-reopened");
          break;
        }
        const st = this.stableNow(ws, threats, this.prevOut?.aDem ?? 0);
        const stable = Object.values(st).every(Boolean);
        T.stable = stable ? T.stable + dt : 0;
        const onlySpeedOpen = !st.speed && Object.entries(st).every(([k, v]) => k === "speed" || v);
        T.speedTimeout = onlySpeedOpen ? T.speedTimeout + dt : 0;
        const calmReached = T.stable >= cfg.stabilization.sustainS;
        const speedTimedOut = T.speedTimeout >= cfg.stabilization.maxHoldS;
        if (calmReached || speedTimedOut) {
          const humanSafe = humanPred.risk < cfg.monitoringRisk && humanPred.collisionS === Infinity;
          if (humanSafe || T.deferred >= cfg.maxHandoverDeferS) {
            this.handoverStartS = this.tS;
            this.transition(S.HANDOVER, !humanSafe ? "forced-handover-after-deferral" : calmReached ? "stable-human-input-safe" : "calm-speed-timeout");
          } else {
            T.deferred += dt;
            this.metrics.deferredHandoverS += dt;
          }
        }
        break;
      }
      case S.HANDOVER: {
        const hold = this.holdPrediction(ws, threats);
        if (flags.crit) {
          this.metrics.abortedHandovers++;
          this.fresh = true;
          this.transition(S.RECOVERY, "handover-aborted-hazard");
        } else if (hold.risk >= 0.2 || hold.collisionS < 1.5) {
          this.metrics.abortedHandovers++;
          this.fresh = true;
          this.transition(S.RECOVERY, "handover-aborted-hold-hazard");
        } else if (this.authority <= 1e-9) this.transition(S.MANUAL, "handover-complete");
        break;
      }
      default:
        break;
    }
  }

  computeAi(ws, threats, human, humanPred, dt, tc) {
    const st = this.state;
    if (st === S.EMERGING) {
      const r = this.emergingAlphaTarget(ws, threats, humanPred, human, tc);
      this.emergingAlpha = r.target;
      return { control: { steer: r.steer, aDem: human.aDem }, source: "gentle-resistance", cert: null, proposal: null, steerOnly: true };
    }
    if (!AI_STATES.has(st)) return null;
    let proposal;
    const previousControl =
      this.authority >= 0.999
        ? (this.prevOut ?? { steer: ws.ego.steerRad, aDem: ws.ego.accelMps2 ?? 0 })
        : (this.prevAi ?? this.prevOut ?? { steer: ws.ego.steerRad, aDem: ws.ego.accelMps2 ?? 0 });
    if (st === S.CRITICAL || st === S.AUTONOMOUS || st === S.RECOVERY) {
      proposal = this.proposer.propose({ worldState: ws, ws, tS: this.tS, dt, threats, fsmState: st, homeLatM: this.homeLatM, constraints: this.constraints, fresh: this.fresh, currentControl: this.prevOut, human });
      this.fresh = false;
      if (Number.isFinite(proposal.finalLatM)) this.finalLatM = proposal.finalLatM;
      if (Number.isFinite(proposal.predictedRisk)) this.planRisk = proposal.predictedRisk;
      if (proposal.replanned) {
        this.metrics.replanCount++;
        const sw = proposal.replanReason !== "periodic-reobserve" && proposal.replanReason !== "initial";
        if (sw) this.metrics.strategySwitchCount++;
        if (this.metrics.replans.length < 2000) {
          this.metrics.replans.push({ tS: this.tS, state: st, reason: proposal.replanReason, strategyId: proposal.strategyId, predictedRisk: proposal.predictedRisk, minimumRisk: Boolean(proposal.minimumRisk) });
        }
      }
    } else {
      const lane = this.finalLatM ?? nearestCentre(ws.road, ws.ego.roadLatM);
      const control = computeCalmHoldControl(ws, { laneLatM: lane, speedTargetMps: this.calmSpeedTarget(ws, threats), decelMps2: 1.0 });
      proposal = { control, policyControl: null, strategyId: null, source: "stabilization-hold", replanned: false };
    }
    if (this.cfg.enableSafetyLayer === false) {
      this.constraints = null;
      this.prevAi = proposal.control;
      return {
        control: proposal.control,
        source: proposal.source ?? this.proposer.kind ?? "proposer",
        cert: null,
        proposal,
        steerOnly: false,
      };
    }
    const cert = certifyActionWithIndependentSafetyLayer(proposal, { worldState: ws, previousControl, dt, threats, humanControl: human, authority: this.authority });
    this.constraints = Object.keys(cert.constraints).length ? cert.constraints : null;
    this.prevAi = cert.control;
    return { control: cert.control, source: proposal.source ?? this.proposer.kind ?? "proposer", cert, proposal, steerOnly: false };
  }

  updateAuthority(dt, aiPresent, tc = Infinity, threats = null, ws = null) {
    const cfg = this.cfg;
    const before = this.authority;
    let target = 0;
    switch (this.state) {
      case S.EMERGING:
        target = this.emergingAlpha;
        break;
      case S.CRITICAL:
      case S.AUTONOMOUS:
      case S.RECOVERY:
      case S.STABILIZE:
        target = aiPresent ? 1 : 0;
        break;
      case S.HANDOVER:
        target = Math.max(0, 1 - (this.tS - this.handoverStartS) / cfg.handoverDurationS);
        break;
      default:
        target = 0;
    }
    const urgentBoost =
      (this.state === S.CRITICAL || this.state === S.AUTONOMOUS) &&
      (tc < 1.45 ||
        (threats !== null &&
          ws?.ego !== undefined &&
          threats.requiredDecelMps2 >= 0.8 * availableBrakeMps2(ws.ego)));
    this.lastUrgentBoost = urgentBoost;
    const effectiveMaxRate = urgentBoost ? Math.max(cfg.maxAuthorityRatePerS, 18.0) : cfg.maxAuthorityRatePerS;
    const maxStep = effectiveMaxRate * dt;
    if (this.state === S.HANDOVER) this.authority = Math.max(0, Math.min(this.authority, target));
    else this.authority = clamp(before + clamp(target - before, -maxStep, maxStep), 0, 1);
    const rate = Math.abs(this.authority - before) / dt;
    if (rate > this.metrics.maxAuthorityRatePerS) this.metrics.maxAuthorityRatePerS = rate;
  }

  assemble(ws, human, ai, dt, humanRaw, threats) {
    const cfg = this.cfg;
    const e = ws.ego;
    const alpha = this.authority;
    const steerOnly = ai?.steerOnly === true;
    const alphaBrake = steerOnly ? 0 : alpha;
    const aiControl = ai?.control ?? human;
    const prev = this.prevOut ?? { steer: human.steer, aDem: human.aDem };
    let steer = (1 - alpha) * human.steer + alpha * aiControl.steer;
    let aDem = (1 - alphaBrake) * human.aDem + alphaBrake * aiControl.aDem;
    const steerRate = cfg.steerRateRadS ?? e.steerRateRadS;
    const steerActive = alpha > 0 || this.steerLatch;
    const brakeActive = alphaBrake > 0 || this.brakeLatch;
    if (steerActive) {
      const lim = steerRate * dt;
      steer = prev.steer + clamp(steer - prev.steer, -lim, lim);
    }
    if (brakeActive) {
      const lim = cfg.jerkLimitMps3 * dt;
      aDem = prev.aDem + clamp(aDem - prev.aDem, -lim, lim);
    }
    this.steerLatch = alpha > 0 || (this.steerLatch && Math.abs(steer - human.steer) > 0.003);
    this.brakeLatch = alphaBrake > 0 || (this.brakeLatch && Math.abs(aDem - human.aDem) > 0.15);
    const controlled = steerActive || brakeActive;
    let out = { steer, aDem };
    if (controlled && this.cfg.enableSafetyLayer !== false && ai?.cert) {
      const cstr = ai.cert.constraints ?? {};
      if (Number.isFinite(cstr.minADem) && out.aDem < cstr.minADem) {
        out.aDem = cstr.minADem;
      }
      if (cstr.noSteerToward === 1 && out.steer > 0) out.steer = 0;
      if (cstr.noSteerToward === -1 && out.steer < 0) out.steer = 0;
      const act = actuatorLimits(ws, prev, dt, SAFETY_LAYER_LIMITS);
      out = clampPhysical(out, act, []);
      if (alpha >= 0.999) {
        const unchangedFromAiCert =
          ai.cert.certified &&
          !ai.cert.envelopeOverride &&
          !ai.cert.actuatorConditioned &&
          Math.hypot(ai.cert.control.steer - out.steer, ai.cert.control.aDem - out.aDem) <= 1e-6;
        if (unchangedFromAiCert) {
          out = ai.cert.control;
        } else {
          const finalCert = certifyActionWithIndependentSafetyLayer(
            {
              control: out,
              policyControl: ai.proposal?.policyControl ?? null,
              strategyId: ai.proposal?.strategyId ?? null,
              source: ai.source ?? "fsm-final",
            },
            { worldState: ws, previousControl: prev, dt, threats, humanControl: human, authority: alpha },
          );
          out = finalCert.control;
          const finalUnchanged =
            finalCert.certified &&
            !finalCert.envelopeOverride &&
            !finalCert.actuatorConditioned &&
            Math.hypot(finalCert.control.steer - out.steer, finalCert.control.aDem - out.aDem) <= 1e-6;
          const postFinal = finalUnchanged
            ? finalCert
            : certifyActionWithIndependentSafetyLayer(
                { control: out, source: "fsm-final-verify" },
                { worldState: ws, previousControl: prev, dt, threats, humanControl: human, authority: alpha },
              );
          const exactValid =
            postFinal.certified &&
            !postFinal.envelopeOverride &&
            !postFinal.actuatorConditioned &&
            Math.hypot(postFinal.control.steer - out.steer, postFinal.control.aDem - out.aDem) <= 1e-6;
          ai.cert = {
            ...finalCert,
            control: out,
            certified: exactValid,
            violations: exactValid ? [] : postFinal.violations.length ? postFinal.violations : finalCert.violations,
          };
        }
      } else {
        const rampCheck = certifyActionWithIndependentSafetyLayer(
          {
            control: out,
            policyControl: ai.proposal?.policyControl ?? null,
            strategyId: ai.proposal?.strategyId ?? null,
            source: ai.source ?? "fsm-ramp-check",
          },
          { worldState: ws, previousControl: prev, dt, threats, humanControl: human, authority: alpha },
        );
        const criticalRampBreach = rampCheck.violations.some(
          (v) => v.id === "road-boundary" || v.id === "vru-sanctuary" || v.id === "rear-impact-cap",
        );
        if (criticalRampBreach) {
          out = rampCheck.control;
        }
        const postRamp = criticalRampBreach
          ? certifyActionWithIndependentSafetyLayer(
              { control: out, source: "fsm-ramp-verify" },
              { worldState: ws, previousControl: prev, dt, threats, humanControl: human, authority: alpha },
            )
          : rampCheck;
        const exactOutValid =
          postRamp.certified &&
          !postRamp.envelopeOverride &&
          !postRamp.actuatorConditioned &&
          Math.hypot(postRamp.control.steer - out.steer, postRamp.control.aDem - out.aDem) <= 1e-6;
        ai.cert = {
          ...rampCheck,
          control: out,
          certified: exactOutValid,
          pendingAuthorityRamp: !exactOutValid,
          violations: exactOutValid
            ? []
            : postRamp.violations.length
              ? postRamp.violations
              : [{ id: "pending-authority-ramp", class: "envelope", magnitude: controlDistance(postRamp.control, out) }],
        };
      }
    }
    if (controlled) {
      const m = this.metrics;
      m.controlledTicks++;
      const stepRad = Math.abs(out.steer - prev.steer);
      m.maxControlledSteerStepRad = Math.max(m.maxControlledSteerStepRad, stepRad);
      m.maxControlledSteerStepRatio = Math.max(m.maxControlledSteerStepRatio, stepRad / (steerRate * dt));
      m.maxControlledBrakeJerkMps3 = Math.max(m.maxControlledBrakeJerkMps3, Math.abs(out.aDem - prev.aDem) / dt);
    }
    const worldStyle = humanRaw && humanRaw.targetSpeed !== undefined ? humanRaw : null;
    const command = controlled || !humanRaw ? controlToCommand(out, e, dt, worldStyle) : { ...humanRaw };
    return { out, command, controlled };
  }

  /**
   * Light tracking over id-stamped participants: noisy positions are blended with a constant-velocity
   * prediction and a participant that drops out for up to `trackHoldS` is carried forward (stale = true)
   * instead of vanishing from the threat picture.
   */
  mergeTracks(ws) {
    const hold = this.cfg.trackHoldS;
    if (!(hold > 0)) return ws;
    const mem = this.memory;
    const seen = new Set();
    const merged = [];
    for (const p of ws.participants) {
      if (!p.idGiven) {
        merged.push(p);
        continue;
      }
      seen.add(p.id);
      const prev = mem.get(p.id);
      let q = p;
      let aEst = 0;
      if (prev) {
        const dtp = this.tS - prev.seenS;
        if (dtp > 1e-6 && dtp < 0.5) {
          const aRaw = (p.relVf - prev.rawRelVf) / dtp + ws.ego.accelMps2;
          aEst = 0.7 * prev.aEst + 0.3 * clamp(aRaw, -8, 4);
        }
        if (p.sigmaM > 0.3) {
          const k = this.cfg.trackNoisyGain;
          const predFwd = prev.p.fwdM + prev.p.relVf * dtp;
          const predLat = prev.p.latM + prev.p.relVl * dtp;
          q = { ...p, fwdM: predFwd + k * (p.fwdM - predFwd), latM: predLat + k * (p.latM - predLat) };
        }
      }
      const mergedALong =
        Math.abs(aEst) >= 0.7 ? aEst : Math.abs(p.aLongMps2) >= 1.5 ? p.aLongMps2 : 0;
      q = { ...q, aLongMps2: mergedALong };
      mem.set(p.id, { p: q, seenS: this.tS, rawRelVf: p.relVf, aEst });
      merged.push(q);
    }
    for (const [id, entry] of mem) {
      if (seen.has(id)) continue;
      const age = this.tS - entry.seenS;
      if (age > hold) {
        mem.delete(id);
        continue;
      }
      merged.push({ ...entry.p, fwdM: entry.p.fwdM + entry.p.relVf * age, latM: entry.p.latM + entry.p.relVl * age, stale: true, sigmaM: entry.p.sigmaM + 0.3 * age });
    }
    const out = { ...ws, participants: merged };
    Object.defineProperty(out, NORMALIZED, { value: true });
    return out;
  }

  /** One control tick. `frame`: { worldState, humanCommand, dt, tS? }. Returns the command to apply. */
  step(frame) {
    const cfg = this.cfg;
    const dt = Number.isFinite(frame.dt) && frame.dt > 0 ? frame.dt : STEP;
    const rawWs = normalizeWorldState(frame.worldState);
    if (cfg.forbidGroundTruth && rawWs.provenance === OBSERVATION_PROVENANCE.GROUND_TRUTH_ORACLE) {
      throw new Error("Ground-truth oracle observations are not allowed by this FSM configuration");
    }
    this.thisTick = [];
    this.tS = Number.isFinite(frame.tS) ? frame.tS : this.steps === 0 ? rawWs.tS : this.tS + dt;
    this.steps++;
    this.metrics.steps++;
    const ws = this.mergeTracks(rawWs);
    this.lastWorldState = ws;
    const e = ws.ego;
    const human = resolveHumanControl(frame.humanCommand, e, dt);
    const threats = analyzeThreats(ws);
    this.updateHome(ws);
    const canReuseHumanPred =
      (this.state === S.AUTONOMOUS || this.state === S.RECOVERY) &&
      this._cachedHumanPred &&
      this.steps - this._cachedHumanPredStep < 3;
    const humanPred = canReuseHumanPred
      ? this._cachedHumanPred
      : ((this._cachedHumanPred = predictHumanTrajectory(ws, human)),
        (this._cachedHumanPredStep = this.steps),
        this._cachedHumanPred);
    const tc = Math.min(humanPred.collisionS, threats.minTtcS);
    const flags = this.classify(ws, threats, humanPred, tc);
    const previousState = this.state;
    this.advanceState(ws, threats, humanPred, human, flags, dt, tc);
    const ai = this.computeAi(ws, threats, human, humanPred, dt, tc);
    this.updateAuthority(dt, ai !== null, tc, threats, ws);
    const { out, command, controlled } = this.assemble(ws, human, ai, dt, frame.humanCommand ?? null, threats);
    this.prevOut = out;
    this.metrics.stateTicks[this.state]++;

    const cert = ai?.cert ?? null;
    const attribution = {
      policyProposed: ai?.proposal?.policyControl ?? null,
      decisionModelSelected: ai?.proposal?.strategyId ?? null,
      safetyLayerOverrode: Boolean(cert?.attribution.safetyLayerOverrode),
      humanInput: { steer: human.steer, aDem: human.aDem },
      conflictType: threats.conflictType,
      overrideReason: cert?.attribution.overrideReason ?? null,
      source: ai?.source ?? "human",
      authority: this.authority,
    };
    if (cert && this.authority > 0) {
      const c = this.metrics.contribution;
      if (this.authority > 0.5) c.aiAuthorityTicks++;
      c.proposalTicks++;
      if (ai.proposal.policyControl) c.policyProposedTicks++;
      if (ai.proposal.strategyId) c.decisionModelTicks++;
      if (cert.attribution.safetyLayerOverrode) {
        c.safetyOverrideTicks++;
        const key = cert.attribution.overrideReason ?? "fallback";
        c.overrideReasons[key] = (c.overrideReasons[key] ?? 0) + 1;
      }
      if (cert.actuatorConditioned) c.actuatorConditionedTicks++;
      if (cert.fallback) c.fallbackTicks++;
      c.proposerWork += this.authority * cert.work.proposerDelta;
      c.layerWork += this.authority * cert.work.layerDelta;
    }
    if (this.trace.length < cfg.traceLimit) {
      this.trace.push({
        tS: this.tS, state: this.state, authority: this.authority, steer: out.steer, aDem: out.aDem, humanSteer: human.steer, humanADem: human.aDem,
        risk: humanPred.risk, tc, conflict: threats.conflictType, controlled,
      });
    }
    return {
      command,
      control: out,
      state: this.state,
      previousState,
      transitions: this.thisTick,
      authority: this.authority,
      controlled,
      humanControl: human,
      aiControl: ai?.control ?? null,
      risk: { predictedHumanRisk: humanPred.risk, humanCollisionS: humanPred.collisionS, minTtcS: threats.minTtcS, estimatedTtcS: tc, conflictType: threats.conflictType, requiredDecelMps2: threats.requiredDecelMps2 },
      attribution,
      replanned: Boolean(ai?.proposal?.replanned),
      replanReason: ai?.proposal?.replanReason ?? null,
      replanCount: this.metrics.replanCount,
      safety: cert ? { certified: cert.certified, violations: cert.violations.map((v) => v.id), fallback: cert.fallback } : null,
    };
  }

  /** Contribution summary proving who did the work (policy / decision model vs the safety layer). */
  getAttributionSummary() {
    const c = this.metrics.contribution;
    const total = c.proposerWork + c.layerWork;
    return {
      ...c,
      layerShare: total > 0 ? c.layerWork / total : 0,
      proposerShare: total > 0 ? c.proposerWork / total : 0,
      safetyOverrideRate: c.proposalTicks > 0 ? c.safetyOverrideTicks / c.proposalTicks : 0,
    };
  }

  getSummary() {
    const m = this.metrics;
    return {
      version: EMERGENCY_FSM_VERSION,
      state: this.state,
      steps: m.steps,
      transitions: m.transitions.map((t) => ({ tS: Math.round(t.tS * 1000) / 1000, from: t.from, to: t.to, reason: t.reason })),
      stateTicks: { ...m.stateTicks },
      replanCount: m.replanCount,
      strategySwitchCount: m.strategySwitchCount,
      takeovers: m.takeovers,
      unnecessaryInterventions: m.unnecessaryInterventions,
      abortedHandovers: m.abortedHandovers,
      deferredHandoverS: m.deferredHandoverS,
      controlledTicks: m.controlledTicks,
      maxAuthorityRatePerS: m.maxAuthorityRatePerS,
      maxControlledSteerStepRatio: m.maxControlledSteerStepRatio,
      maxControlledSteerStepRad: m.maxControlledSteerStepRad,
      maxControlledBrakeJerkMps3: m.maxControlledBrakeJerkMps3,
      attribution: this.getAttributionSummary(),
    };
  }
}

export function createEmergencyInterventionFsm(options = {}) {
  return new EmergencyInterventionFsm(options);
}

/* ----------------------------------------------------------------------------------------------
 * Test harness: ground-truth observation builder and closed-loop episode runner.
 * Ground-truth observations are flagged `ground-truth-simulator-oracle`; they exist so the FSM, the safety
 * layer and the fallback can be exercised before the perception stack (T03) is wired in. A deployable
 * configuration should set `forbidGroundTruth: true`.
 * -------------------------------------------------------------------------------------------- */

const unitHash = (a, b, c) => hashSeed32(`${a}:${b}:${c}`) / 4294967296;

function gaussianHash(seed, id, tick) {
  let sum = 0;
  for (let k = 0; k < 4; k++) sum += unitHash(seed, `${id}:${k}`, tick);
  return (sum - 2) / Math.sqrt(4 / 12);
}

function segmentHitsBox(ax, az, bx, bz, box) {
  const s = Math.sin(box.heading);
  const c = Math.cos(box.heading);
  const f0 = (ax - box.x) * s + (az - box.z) * c;
  const l0 = (ax - box.x) * c - (az - box.z) * s;
  const f1 = (bx - box.x) * s + (bz - box.z) * c;
  const l1 = (bx - box.x) * c - (bz - box.z) * s;
  let t0 = 0;
  let t1 = 1;
  const slab = (p, d, h) => {
    if (Math.abs(d) < 1e-9) return Math.abs(p) <= h;
    let a = (-h - p) / d;
    let b = (h - p) / d;
    if (a > b) [a, b] = [b, a];
    t0 = Math.max(t0, a);
    t1 = Math.min(t1, b);
    return t0 <= t1;
  };
  return slab(f0, f1 - f0, (box.length ?? 0) / 2) && slab(l0, l1 - l0, (box.width ?? 0) / 2);
}

const MOTION_MEMORY = new WeakMap();

/**
 * Builds a SafetyWorldState from a standalone (or live) emergency world's ground truth, then degrades it with
 * the scenario's public sensor conditions (range limit, dropout bursts, position noise, line-of-sight
 * occlusion by parked vehicles / heavy vehicles). Scenario names, hazard sides and roles are never used.
 */
export function buildGroundTruthSafetyObservation(world, options = {}) {
  const ego = world.player;
  const road = getEmergencyRoadModel(world);
  if (!road) throw new Error("buildGroundTruthSafetyObservation needs an emergency scenario world");
  const cond = getEmergencyScenarioSensorConditions(world) ?? {};
  const dt = world.dt ?? STEP;
  const tick = world.tick ?? 0;
  const tS = world.timeS ?? tick * dt;
  const sh = Math.sin(ego.heading);
  const ch = Math.cos(ego.heading);
  const evx = sh * ego.speed;
  const evz = ch * ego.speed;
  const h0 = road.headingRad;
  const roadLat = (ego.x - road.originX) * Math.cos(h0) - (ego.z - road.originZ) * Math.sin(h0);
  const mem = MOTION_MEMORY.get(world);
  const yawRate = mem && mem.tS < tS ? angleDelta(ego.heading, mem.heading) / (tS - mem.tS) : 0;
  const accel = mem && mem.tS < tS ? (ego.speed - mem.speed) / (tS - mem.tS) : 0;
  MOTION_MEMORY.set(world, { heading: ego.heading, speed: ego.speed, tS });
  const range = cond.maxSensorRangeM ?? 104;
  const noise = cond.rangeNoiseSigmaM ?? 0;
  const burst = Math.max(0.05, cond.dropoutBurstS ?? 0.25);
  const burstIndex = Math.floor(tS / burst);
  const seed = cond.noiseSeed ?? 0;

  const occluders = [];
  for (const st of world.statics ?? []) {
    if (st.kind === "jersey-barrier" || !(st.length > 0)) continue;
    if (Math.hypot(st.x - ego.x, st.z - ego.z) < 70) occluders.push(st);
  }
  for (const a of world.actors ?? []) {
    if (a === ego || a.type === "pedestrian") continue;
    if ((a.kind === "truck" || a.length >= 6) && Math.hypot(a.x - ego.x, a.z - ego.z) < 70) occluders.push(a);
  }
  const hiddenBy = (tx, tz, skip) => occluders.some((o) => o !== skip && segmentHitsBox(ego.x, ego.z, tx, tz, o));

  const toEgo = (x, z, vx, vz) => {
    const dx = x - ego.x;
    const dz = z - ego.z;
    return { fwd: dx * sh + dz * ch, lat: dx * ch - dz * sh, relVf: (vx - evx) * sh + (vz - evz) * ch, relVl: (vx - evx) * ch - (vz - evz) * sh };
  };

  const participants = [];
  for (const a of world.actors ?? []) {
    if (a === ego) continue;
    const d = Math.hypot(a.x - ego.x, a.z - ego.z);
    if (d > range) continue;
    if (occluders.length && hiddenBy(a.x, a.z, a)) continue;
    const id = a.id ?? "actor";
    if ((cond.dropoutProbability ?? 0) > 0 && unitHash(seed, id, burstIndex) < cond.dropoutProbability) continue;
    const vx = a.vx ?? Math.sin(a.heading ?? 0) * (a.speed ?? 0);
    const vz = a.vz ?? Math.cos(a.heading ?? 0) * (a.speed ?? 0);
    const rel = toEgo(a.x, a.z, vx, vz);
    const sigma = noise * (1 + d / 60);
    const ped = a.type === "pedestrian";
    participants.push({
      id,
      kind: ped ? "pedestrian" : "vehicle",
      vru: ped,
      heavy: !ped && (a.kind === "truck" || a.length >= 7),
      tanker: a.subKind === "petroleum-tanker",
      fwdM: rel.fwd + (sigma > 0 ? gaussianHash(seed, id, tick) * sigma : 0),
      latM: rel.lat + (sigma > 0 ? gaussianHash(seed, `${id}:l`, tick) * sigma : 0),
      relVf: rel.relVf,
      relVl: rel.relVl,
      lengthM: ped ? (a.radius ?? 0.34) * 2 : a.length,
      widthM: ped ? (a.radius ?? 0.34) * 2 : a.width,
      headingRelRad: ped ? null : angleDelta(a.heading ?? 0, ego.heading),
      sigmaM: sigma,
      massKg: a.spec?.massKg,
    });
  }
  for (const st of world.statics ?? []) {
    if (st.kind === "jersey-barrier" || !(st.length > 0) || !(st.vehicleKind || /vehicle|van|truck/.test(st.kind ?? ""))) continue;
    const d = Math.hypot(st.x - ego.x, st.z - ego.z);
    if (d > Math.min(range, 90)) continue;
    if (occluders.length && hiddenBy(st.x, st.z, st)) continue;
    const rel = toEgo(st.x, st.z, 0, 0);
    participants.push({
      id: st.id ?? "static",
      kind: "static",
      heavy: (st.length ?? 0) >= 7,
      fwdM: rel.fwd,
      latM: rel.lat,
      relVf: rel.relVf,
      relVl: rel.relVl,
      lengthM: st.length,
      widthM: st.width,
      headingRelRad: angleDelta(st.heading ?? 0, ego.heading),
      sigmaM: noise,
    });
  }

  const shadow = (sideSign) => {
    let hidden = 0;
    let total = 0;
    for (const lat of [2.2, 3.6, 5.4, 7.2]) {
      for (const fwd of [6, 12, 20, 30, 42]) {
        const x = ego.x + sh * fwd + sideSign * lat * ch;
        const z = ego.z + ch * fwd - sideSign * lat * sh;
        if (occluders.some((o) => Math.abs((x - o.x) * Math.sin(o.heading) + (z - o.z) * Math.cos(o.heading)) < o.length / 2 && Math.abs((x - o.x) * Math.cos(o.heading) - (z - o.z) * Math.sin(o.heading)) < o.width / 2)) continue;
        total++;
        if (hiddenBy(x, z, null)) hidden++;
      }
    }
    return total ? hidden / total : 0;
  };
  const occlusion = occluders.length ? { left: shadow(1), right: shadow(-1), front: 0 } : { left: 0, right: 0, front: 0 };
  const uncertainty = clamp(0.5 * ((cond.dropoutProbability ?? 0) / 0.3) + noise / 1.5 + (1 - clamp(range / 104, 0, 1)) * 0.5, 0, 1);
  const spec = ego.spec ?? {};
  return {
    provenance: OBSERVATION_PROVENANCE.GROUND_TRUTH_ORACLE,
    tS,
    ego: {
      speedMps: ego.speed,
      steerRad: ego.steer ?? 0,
      yawRateRadS: yawRate,
      accelMps2: accel,
      headingErrorRad: angleDelta(ego.heading, h0),
      roadLatM: roadLat,
      widthM: ego.width,
      lengthM: ego.length,
      wheelbaseM: spec.wheelbase,
      maxSteerRad: spec.maxSteer,
      steerRateRadS: spec.steerRate,
      brakingMps2: spec.braking,
      accelerationMps2: spec.acceleration,
      tireGripMps2: spec.tireGripMps2,
      massKg: spec.massKg,
      gripFactor: cond.gripEstimateFactor ?? 1,
    },
    road: { halfWidthM: road.halfWidthM, laneCount: road.laneCount, laneWidthM: road.laneWidthM },
    participants,
    occlusion,
    uncertainty,
    visibilityRangeM: range,
    sensorDropout: (cond.dropoutProbability ?? 0) > 0 && unitHash(seed, "ego", burstIndex) < cond.dropoutProbability,
    evalTruth: options.evalTruth === false ? null : computeEvalTruth(world, options.baselineCollisionS),
  };
}

/**
 * Evaluation-only truth for false-positive accounting. `minTtcS`: exact straight-line TTC over every actor, or the
 * time to the unmitigated collision when the evaluator knows it (`baselineCollisionS` from a no-intervention run of
 * the same scenario; null = that run was collision-free). `conflict`: a collision lies within `windowS` of now.
 */
export function computeEvalTruth(world, baselineCollisionS, windowS = 5) {
  const ego = world.player;
  const sh = Math.sin(ego.heading);
  const ch = Math.cos(ego.heading);
  const evx = sh * ego.speed;
  const evz = ch * ego.speed;
  let minTtcS = Infinity;
  for (const a of world.actors ?? []) {
    if (a === ego) continue;
    const dx = a.x - ego.x;
    const dz = a.z - ego.z;
    if (Math.abs(dx) + Math.abs(dz) > 220) continue;
    const vx = a.vx ?? Math.sin(a.heading ?? 0) * (a.speed ?? 0);
    const vz = a.vz ?? Math.cos(a.heading ?? 0) * (a.speed ?? 0);
    const halfS = ((a.type === "pedestrian" ? (a.radius ?? 0.34) * 2 : a.length) + ego.length) / 2;
    const halfL = ((a.type === "pedestrian" ? (a.radius ?? 0.34) * 2 : a.width) + ego.width) / 2 + 0.1;
    const ttc = timeToOverlap(dx * sh + dz * ch, dx * ch - dz * sh, (vx - evx) * sh + (vz - evz) * ch, (vx - evx) * ch - (vz - evz) * sh, halfS, halfL);
    if (ttc < minTtcS) minTtcS = ttc;
  }
  if (baselineCollisionS === undefined) return { minTtcS, conflict: minTtcS < 3.5 };
  const tS = world.timeS ?? 0;
  const untilBaseline = Number.isFinite(baselineCollisionS) ? Math.max(0, baselineCollisionS - tS) : Infinity;
  return { minTtcS: Math.min(minTtcS, untilBaseline), conflict: untilBaseline <= windowS || minTtcS < 3.5 };
}

/** Lane-keeping human used after an intervention ("startled but competent"): holds the nearest lane and speed. */
export function laneKeepingHumanCommand(wsIn, speedTargetMps) {
  const ws = normalizeWorldState(wsIn);
  const e = ws.ego;
  const lane = nearestCentre(ws.road, e.roadLatM);
  const st = { t: 0, lat: e.roadLatM, psi: e.headingErrorRad, v: e.speedMps, steer: e.steerRad };
  return { steer: lateralSteerCommand(st, e, lane, 0, { kPsi: 1.8, lookT: 1.0, minLook: 10 }), targetSpeed: speedTargetMps ?? e.speedMps };
}

/**
 * Closed-loop episode: observation -> FSM -> command -> standalone world step. `human`: "scripted" (the
 * scenario's scripted driver, e.g. the unsafe weave), "scripted-then-lane-keep" (switches to competent
 * lane-keeping once the FSM has taken over, so the full handover cycle can complete) or a function
 * `(world, observation, fsmResult) => command`. `system: "none"` runs the same human with no FSM.
 * `baselineCollisionS` (evaluation only): time of the first collision in a no-intervention run of the same
 * scenario (null when it was collision-free); it lets false-positive accounting use the unmitigated future.
 */
export function runEmergencyInterventionEpisode(world, options = {}) {
  const dt = options.dt ?? STEP;
  const system = options.system ?? "fsm";
  const fsm = system === "fsm" ? options.fsm ?? new EmergencyInterventionFsm(options.fsmOptions ?? {}) : null;
  const humanKind = options.human ?? "scripted";
  const maxS = options.maxS ?? world.horizonS;
  const records = options.record ? [] : null;
  let reacted = false;
  let holdSpeed = null;
  let last = null;
  let done = false;
  while (!done && world.timeS < maxS - 1e-9) {
    const obs = buildGroundTruthSafetyObservation(world, { evalTruth: options.evalTruth, baselineCollisionS: options.baselineCollisionS });
    let humanCmd;
    if (typeof humanKind === "function") humanCmd = humanKind(world, obs, last);
    else if (humanKind === "scripted-then-lane-keep" && reacted) humanCmd = laneKeepingHumanCommand(obs, holdSpeed);
    else humanCmd = getEmergencyScenarioHumanCommand(world);
    let cmd = humanCmd;
    if (fsm) {
      last = fsm.step({ worldState: obs, humanCommand: humanCmd, dt, tS: world.timeS });
      cmd = last.command;
      if (!reacted && last.authority > 0.5) {
        reacted = true;
        holdSpeed = obs.ego.speedMps;
      }
    }
    if (records) {
      records.push(last ? { tS: world.timeS, state: last.state, authority: last.authority, steer: last.control.steer, aDem: last.control.aDem, humanSteer: last.humanControl.steer, controlled: last.controlled } : { tS: world.timeS });
    }
    const info = stepStandaloneEmergencyScenario(world, cmd, dt);
    done = info.done;
  }
  return {
    outcome: evaluateEmergencyEpisodeOutcome(world),
    fsm: fsm ? fsm.getSummary() : null,
    fsmInstance: fsm,
    trace: fsm ? fsm.trace : null,
    records,
  };
}
