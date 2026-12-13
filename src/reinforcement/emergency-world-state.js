/**
 * Sensor-only world-state estimation, world-model predictors and prediction-accuracy
 * evaluation for Ya Rab Ostorha — Autonomous Emergency Decision Intelligence (Task T02).
 *
 * Research Prototype Notice: simulation-based emergency intervention research prototype,
 * not a certified real-world automotive safety system.
 *
 * Boundary (runtimeOracleLeakage === false):
 *   Deployable estimation consumes ONLY
 *     - the PursuitScanner 72-ray first-return scan, its 104 m forward corridor beams and its
 *       ego-compensated velocity-fitted tracks            -> OBSERVATION_PROVENANCE.SENSOR_DERIVED
 *     - optional front-camera Kalman tracks (world.visualState / world.visualDecision)
 *                                                          -> OBSERVATION_PROVENANCE.CAMERA_DERIVED
 *     - ego odometry / IMU / own vehicle spec / driver input
 *     - static map geometry (world.drivingRoads, world.statics, world.terrain)
 *   It never reads the simulator actor list, scenario labels or scenario ids. The only code path
 *   that touches the simulator actor list is the explicitly-labelled offline oracle mode
 *   (`{ oracleMode: true }` / `{ allowGroundTruthOracle: true }`), which stamps
 *   OBSERVATION_PROVENANCE.GROUND_TRUTH_ORACLE, legalSensorOnly === false and
 *   runtimeOracleLeakage === true.
 *
 * Coordinate conventions (identical to decision-environment.js / vehicle.js):
 *   forward = (sin heading, cos heading); "right" = (cos heading, -sin heading).
 *   Positive steering yaws toward positive rightM (the steer-positive / screen-left side).
 *   lateralSide +1 therefore means the steer-positive ("left") side, -1 the opposite side.
 */

import { STEP, VEHICLE } from "../core/config.js";
import { angleDelta, bodyOnRoad } from "../core/geometry.js";
import { laneFrame } from "../core/lane-geometry.js";
import { sampleCitySurface } from "../core/city-surfaces.js";
import {
  KING_LONG_MICROBUS,
  KING_LONG_MICROBUS_ID,
  PLAYER_VEHICLE,
  playerVehicleDimensions,
} from "../core/vehicle-spec.js";
import {
  PURSUIT_LONG_RANGE_M,
  PURSUIT_SCAN_RANGE_M,
  PURSUIT_SCAN_RAYS,
  PURSUIT_SCAN_TICKS,
  PursuitScanner,
} from "../signal_processing/pursuit-scanner.js";
import { DECISION_CORRIDOR_DEFS } from "./decision-environment.js";
import {
  EMERGENCY_INTELLIGENCE_VERSION,
  EMERGENCY_OBS_DIM,
  EMERGENCY_OBS_FEATURE_NAMES,
  INTERVENTION_STATES,
  OBSERVATION_PROVENANCE,
  PETROLEUM_TANKER_SPEC,
} from "./emergency-contracts.js";

export const EMERGENCY_WORLD_STATE_SCHEMA = "emergency-world-state-v1";

export const WORLD_MODEL_IDS = Object.freeze({
  DETERMINISTIC: "deterministic-kinematic",
  PROBABILISTIC: "probabilistic-multi-mode",
  LEARNED: "learned-residual-multi-mode",
});

export const WORLD_MODEL_CONSTANTS = Object.freeze({
  perceptionReactionS: 0.55,
  followerBrakeCarMps2: 6.8,
  followerBrakeHeavyMps2: 3.4,
  unexpectedLeadBrakeMps2: 6.5,
  heavyLengthThresholdM: 7.2,
  heavyPriorLengthM: 8.5,
  tankerLengthM: PETROLEUM_TANKER_SPEC.lengthM,
  tankerWidthM: PETROLEUM_TANKER_SPEC.widthM,
  defaultVehicleLengthM: 4.5,
  defaultVehicleWidthM: 1.9,
  pedestrianRadiusM: 0.35,
  highRiskOcclusionProb: 0.28,
  phantomScenarioWeightCap: 0.02,
  occlusionContingencyReactionS: 0.35,
  maxParticipants: 18,
  sigmaAccelVehicleMps2: 1.6,
  sigmaAccelHeavyMps2: 1.0,
  sigmaAccelPedestrianMps2: 1.0,
  maxSigmaM: 9,
});

const MODEL_CONSTANTS = WORLD_MODEL_CONSTANTS;
const TWO_PI = Math.PI * 2;
const RAY_STEP_RAD = TWO_PI / PURSUIT_SCAN_RAYS;
const PED_RAY_STEP_RAD = RAY_STEP_RAD / 10;
const LONG_BEAM_SPACING_M = 1.55 / 3;
const POSE_RING = 64;
const MAX_STATICS = 160;
const STATIC_QUERY_RADIUS_M = 72;
const TRACK_TTL_S = Object.freeze({ vehicle: 1.6, police: 1.6, pedestrian: 1.2, camera: 0.9 });
const OBS_SPEED_REF_MPS = 25;
const RANGE_RAY_KINDS = Object.freeze({ civilian: "vehicle", police: "police", pedestrian: "pedestrian", static: "static" });

// ----------------------------------------------------------------------------------------------
// Small numeric helpers
// ----------------------------------------------------------------------------------------------

const isNum = Number.isFinite;
const fin = (v, d = 0) => (isNum(v) ? v : d);
const clampN = (v, lo, hi) => {
  const x = isNum(v) ? v : 0;
  return x < lo ? lo : x > hi ? hi : x;
};
const sat01 = (v) => clampN(v, 0, 1);
const wrapPi = (a) => Math.atan2(Math.sin(a), Math.cos(a));
const sigmoid = (x) => 1 / (1 + Math.exp(-clampN(x, -40, 40)));

const _axisScratch = new Float64Array(8);

/**
 * Signed separating-axis gap between two oriented boxes {x, z, heading, width, length}
 * (same formulation as decision-arena.js; negative when overlapping).
 */
export function obbSeparationGapM(a, b) {
  const ah = a.heading ?? 0;
  const bh = b.heading ?? 0;
  const as = Math.sin(ah), ac = Math.cos(ah);
  const bs = Math.sin(bh), bc = Math.cos(bh);
  const dx = b.x - a.x;
  const dz = b.z - a.z;
  const aw = (a.width ?? 1.85) * 0.5, al = (a.length ?? 4.3) * 0.5;
  const bw = (b.width ?? 1.85) * 0.5, bl = (b.length ?? 4.3) * 0.5;
  _axisScratch[0] = ac; _axisScratch[1] = -as;
  _axisScratch[2] = as; _axisScratch[3] = ac;
  _axisScratch[4] = bc; _axisScratch[5] = -bs;
  _axisScratch[6] = bs; _axisScratch[7] = bc;
  let maxGap = -Infinity;
  for (let i = 0; i < 4; i++) {
    const ux = _axisScratch[i * 2];
    const uz = _axisScratch[i * 2 + 1];
    const center = Math.abs(dx * ux + dz * uz);
    const projA = aw * Math.abs(ac * ux - as * uz) + al * Math.abs(as * ux + ac * uz);
    const projB = bw * Math.abs(bc * ux - bs * uz) + bl * Math.abs(bs * ux + bc * uz);
    const gap = center - (projA + projB);
    if (gap > maxGap) maxGap = gap;
  }
  return maxGap;
}

/** Euclidean clearance between a vehicle box and a pedestrian disc {x, z, radius}. */
export function pedestrianGapM(vehicle, ped) {
  const dx = ped.x - vehicle.x;
  const dz = ped.z - vehicle.z;
  const h = vehicle.heading ?? 0;
  const s = Math.sin(h), c = Math.cos(h);
  const localRight = dx * c - dz * s;
  const localFwd = dx * s + dz * c;
  const hw = (vehicle.width ?? 1.85) * 0.5;
  const hl = (vehicle.length ?? 4.3) * 0.5;
  const cr = localRight < -hw ? -hw : localRight > hw ? hw : localRight;
  const cf = localFwd < -hl ? -hl : localFwd > hl ? hl : localFwd;
  return Math.hypot(localRight - cr, localFwd - cf) - (ped.radius ?? MODEL_CONSTANTS.pedestrianRadiusM);
}

// ----------------------------------------------------------------------------------------------
// Ego state (own odometry / IMU / spec — always legal)
// ----------------------------------------------------------------------------------------------

function buildEgoSpec(player, isMicrobus) {
  const s = player?.spec ?? {};
  const mb = isMicrobus ? KING_LONG_MICROBUS : null;
  const pos = (v, d) => (isNum(v) && v > 0 ? v : d);
  return {
    wheelbase: pos(s.wheelbase, mb ? mb.wheelbaseM : PLAYER_VEHICLE.wheelbaseM),
    maxSteer: pos(s.maxSteer, mb ? mb.maxSteerRad : PLAYER_VEHICLE.maxSteerRad),
    steerRate: pos(s.steerRate, mb ? mb.steerRateRadS : VEHICLE.steerRate),
    acceleration: pos(s.acceleration, mb ? mb.accelerationMps2 : VEHICLE.acceleration),
    braking: pos(s.braking, mb ? mb.brakingMps2 : VEHICLE.braking),
    reverseSpeed: pos(s.reverseSpeed, mb ? mb.reverseSpeedMps : VEHICLE.reverseSpeed),
    tireGripMps2: pos(s.tireGripMps2, mb ? mb.tireGripMps2 : 8),
    massKg: pos(s.massKg, mb ? mb.massKg : PLAYER_VEHICLE.massKg),
    realisticDynamics: true,
    cityIntegrity: s.cityIntegrity ?? "city-integrity-v1",
    ...(s.hardSpeedCap !== undefined ? { hardSpeedCap: s.hardSpeedCap } : {}),
  };
}

function readHumanIntent(world, ego) {
  const input = world?.input;
  const manual = world?.mode === "manual";
  let steerNorm = 0;
  let throttle = 0;
  let brake = 0;
  if (input && typeof input === "object" && manual) {
    steerNorm = clampN(fin(input.steer) / Math.max(ego.maxSteerRad, 1e-3), -1, 1);
    const target = fin(input.targetSpeed, ego.speed);
    if (input.brakeHeld) brake = 1;
    else if (target < ego.speed - 0.8) brake = sat01((ego.speed - target) / Math.max(ego.speed, 4));
    if (!input.coasting && target > ego.speed + 0.2) throttle = sat01((target - ego.speed) / 4);
  } else if (isNum(world?.player?.requestedSteerNorm)) {
    steerNorm = clampN(world.player.requestedSteerNorm, -1, 1);
  }
  return { steerNorm, throttle, brake, conflictScore: 0, active: Boolean(manual && input) };
}

function poseAtTick(state, tick, egoNow, tickNow) {
  const slot = ((tick % POSE_RING) + POSE_RING) % POSE_RING;
  if (state.poseTicks[slot] === tick) {
    const o = slot * 5;
    return { x: state.poseData[o], z: state.poseData[o + 1], heading: state.poseData[o + 2], speed: state.poseData[o + 3] };
  }
  const dt = (tickNow - tick) * STEP;
  const h = egoNow.heading;
  return {
    x: egoNow.x - Math.sin(h) * egoNow.speed * dt,
    z: egoNow.z - Math.cos(h) * egoNow.speed * dt,
    heading: h,
    speed: egoNow.speed,
  };
}

function recordPose(state, tick, ego) {
  const slot = ((tick % POSE_RING) + POSE_RING) % POSE_RING;
  const o = slot * 5;
  state.poseTicks[slot] = tick;
  state.poseData[o] = ego.x;
  state.poseData[o + 1] = ego.z;
  state.poseData[o + 2] = ego.heading;
  state.poseData[o + 3] = ego.speed;
}

function extractEgo(world, state, tick, opts) {
  const p = world.player;
  const isMicrobus = p.vehicleModel === KING_LONG_MICROBUS_ID;
  const dims = playerVehicleDimensions(p);
  const spec = buildEgoSpec(p, isMicrobus);
  const x = fin(p.x), z = fin(p.z), heading = fin(p.heading), speed = fin(p.speed);
  const steerRad = fin(p.steer);
  const width = isNum(p.width) && p.width > 0 ? p.width : fin(dims.widthM, 1.85);
  const length = isNum(p.length) && p.length > 0 ? p.length : fin(dims.lengthM, 4.2);

  // Ego longitudinal acceleration and yaw rate: IMU first, then previous pose, then own history.
  let accel = null;
  let yaw = null;
  const imu = world.sensors?.imu;
  if (imu && isNum(imu.longitudinalAccelerationMps2) && isNum(imu.yawRateRadS)) {
    accel = imu.longitudinalAccelerationMps2;
    yaw = imu.yawRateRadS;
  }
  const prev = state.prevEgo;
  if (accel === null && prev && tick > prev.tick) {
    const dt = (tick - prev.tick) * STEP;
    const alpha = clampN(dt / 0.12, 0.25, 1);
    accel = prev.accel + alpha * ((speed - prev.speed) / dt - prev.accel);
    yaw = prev.yaw + alpha * (wrapPi(heading - prev.heading) / dt - prev.yaw);
  } else if (accel === null && prev && tick === prev.tick) {
    accel = prev.accel;
    yaw = prev.yaw;
  } else if (accel === null && p.previous && isNum(p.previous.speed)) {
    accel = (speed - p.previous.speed) / STEP;
    yaw = wrapPi(heading - fin(p.previous.heading, heading)) / STEP;
  }
  accel = clampN(accel ?? 0, -14, 10);
  yaw = clampN(yaw ?? 0, -3, 3);

  const nominalGrip = isMicrobus ? KING_LONG_MICROBUS.tireGripMps2 : 8;
  const grip = clampN(opts.gripFactor ?? 1, 0.3, 1.2);
  if (opts.specAlreadyGripScaled === true) {
    spec.tireGripMps2 = nominalGrip;
  }
  const maxBrake = Math.min(spec.braking, spec.tireGripMps2 * grip);
  return {
    x, z, heading, speed,
    accelMps2: accel,
    yawRateRadS: yaw,
    steer: clampN(steerRad / spec.maxSteer, -1, 1),
    steerRad,
    width, length,
    isMicrobus,
    vehicleModel: isMicrobus ? KING_LONG_MICROBUS_ID : null,
    gripFactor: grip,
    maxSteerRad: spec.maxSteer,
    maxBrakeMps2: maxBrake,
    maxAccelMps2: spec.acceleration,
    maxSpeedMps: isNum(p.maxSpeed) && p.maxSpeed > 0 ? p.maxSpeed : Math.max(speed * 1.06 + 0.5, isMicrobus ? 17.8 : 21.5),
    massKg: spec.massKg,
    spec,
  };
}

// ----------------------------------------------------------------------------------------------
// Static map context: road geometry, surface grip, static footprints (never actors)
// ----------------------------------------------------------------------------------------------

function roadsOf(world) {
  const roads = world?.district?.drivingRoads ?? world?.drivingRoads;
  return Array.isArray(roads) ? roads : [];
}

function buildRoadContext(world, roads, ego) {
  const known = roads.length > 0;
  const body = { x: ego.x, z: ego.z, heading: ego.heading, width: ego.width, length: ego.length };
  const frame = known ? laneFrame(world ?? { drivingRoads: roads }, body, { maxPsi: 1.35 }) : null;
  const halfEgo = ego.width * 0.5;
  const roadWidthM = frame?.road?.width ?? 12;
  const halfW = frame?.halfW ?? roadWidthM * 0.5;
  const lat = frame ? frame.lat : 0;
  const headingErrorRad = frame ? frame.psi : 0;
  const clearlyInsideFrameRoad =
    Boolean(frame) &&
    Math.abs(lat) + halfEgo * Math.abs(Math.cos(headingErrorRad)) + ego.length * 0.5 * Math.abs(Math.sin(headingErrorRad)) <=
      halfW - 0.08 &&
    body.x >= (frame.road.axis === "z" ? frame.road.fixed - halfW : frame.road.min + ego.length * 0.5) &&
    body.x <= (frame.road.axis === "z" ? frame.road.fixed + halfW : frame.road.max - ego.length * 0.5) &&
    body.z >= (frame.road.axis === "z" ? frame.road.min + ego.length * 0.5 : frame.road.fixed - halfW) &&
    body.z <= (frame.road.axis === "z" ? frame.road.max - ego.length * 0.5 : frame.road.fixed + halfW);
  const onRoad = known ? (clearlyInsideFrameRoad ? true : bodyOnRoad(body, roads, 0.05)) : true;
  const leftMarginM = known ? clampN(halfW - lat - halfEgo, -2, 24) : 8;
  const rightMarginM = known ? clampN(halfW + lat - halfEgo, -2, 24) : 8;
  return {
    known,
    hasLaneFrame: Boolean(frame),
    onRoad,
    roadWidthM,
    lateralOffsetM: lat,
    leftMarginM,
    rightMarginM,
    headingErrorRad,
    referenceHeading: wrapPi(ego.heading - headingErrorRad),
    laneOffsetM: frame?.laneOffset ?? 2.6,
    laneDirection: frame ? frame.d : 1,
  };
}

const _surfScratchA = {};
const _surfScratchB = {};

function sampleSurfaceContext(terrain, ego, gripOverride) {
  if (!terrain) {
    const g = clampN(gripOverride ?? 1, 0.3, 1.2);
    return {
      kind: "asphalt", gripFactor: g, minGripAhead: g, waterDepthM: 0, sandDepthM: 0,
      gradeSin: 0, rollingDragMps2: 0, lookaheadKind: "asphalt", fromTerrain: false,
      flatDryAhead: g >= 0.999,
    };
  }
  const here = sampleCitySurface(terrain, ego.x, ego.z, ego.heading, _surfScratchA);
  let minGrip = here.gripMultiplier;
  let kind = here.surfaceKind;
  let allFlatDry =
    here.surfaceKind === "asphalt" &&
    here.gripMultiplier >= 0.999 &&
    Math.abs(fin(here.gradeSin)) < 1e-4 &&
    fin(here.rollingDragMps2) < 1e-4 &&
    fin(here.waterDepthM) < 1e-4 &&
    fin(here.sandDepthM) < 1e-4;
  const hs = Math.sin(ego.heading), hc = Math.cos(ego.heading);
  const lookahead = [6, 14, 26, 44, 64];
  for (let i = 0; i < lookahead.length; i++) {
    const d = lookahead[i];
    const s = sampleCitySurface(terrain, ego.x + hs * d, ego.z + hc * d, ego.heading, _surfScratchB);
    if (i < 3 && s.gripMultiplier < minGrip) {
      minGrip = s.gripMultiplier;
      kind = s.surfaceKind;
    }
    if (
      allFlatDry &&
      (s.surfaceKind !== "asphalt" ||
        s.gripMultiplier < 0.999 ||
        Math.abs(fin(s.gradeSin)) >= 1e-4 ||
        fin(s.rollingDragMps2) >= 1e-4 ||
        fin(s.waterDepthM) >= 1e-4 ||
        fin(s.sandDepthM) >= 1e-4)
    ) {
      allFlatDry = false;
    }
  }
  const g = clampN(gripOverride ?? here.gripMultiplier, 0.3, 1.2);
  return {
    kind: here.surfaceKind,
    gripFactor: g,
    minGripAhead: Math.min(g, clampN(minGrip, 0.3, 1.2)),
    waterDepthM: fin(here.waterDepthM),
    sandDepthM: fin(here.sandDepthM),
    gradeSin: fin(here.gradeSin),
    rollingDragMps2: fin(here.rollingDragMps2),
    lookaheadKind: kind,
    fromTerrain: true,
    flatDryAhead: allFlatDry && g >= 0.999,
  };
}

function gatherStatics(state, world, ego, tick) {
  const cache = state.staticCache;
  const index = world?.staticIndex;
  const source = Array.isArray(world?.statics)
    ? world.statics
    : Array.isArray(world?.staticObstacles)
      ? world.staticObstacles
      : null;
  if (
    cache.list &&
    cache.source === (index ?? source) &&
    Math.hypot(ego.x - cache.x, ego.z - cache.z) < 5 &&
    Math.abs(tick - cache.tick) < 40
  ) {
    return cache.list;
  }
  let near;
  if (index && typeof index.nearFootprintsInto === "function") {
    near = index.nearFootprintsInto(ego, STATIC_QUERY_RADIUS_M, []);
  } else {
    near = source ?? [];
  }
  const out = [];
  for (let i = 0; i < near.length; i++) {
    const s = near[i];
    if (!s) continue;
    let w = fin(s.width, 0);
    let l = fin(s.length, 0);
    if (!(w > 0 && l > 0) && isNum(s.radius) && s.radius > 0) {
      w = l = s.radius * 2;
    }
    if (!(w > 0 && l > 0)) continue;
    const half = Math.hypot(w * 0.5, l * 0.5);
    const sx = fin(s.x), sz = fin(s.z);
    if (Math.abs(sx - ego.x) > STATIC_QUERY_RADIUS_M + half || Math.abs(sz - ego.z) > STATIC_QUERY_RADIUS_M + half) continue;
    out.push({ x: sx, z: sz, heading: fin(s.heading), width: w, length: l, halfExtent: half });
  }
  if (out.length > MAX_STATICS) {
    out.sort((a, b) => Math.hypot(a.x - ego.x, a.z - ego.z) - Math.hypot(b.x - ego.x, b.z - ego.z));
    out.length = MAX_STATICS;
  }
  cache.x = ego.x;
  cache.z = ego.z;
  cache.tick = tick;
  cache.source = index ?? source;
  cache.list = out;
  return out;
}

// ----------------------------------------------------------------------------------------------
// 2-D constant-velocity Kalman filter (state [x z vx vz], full 4x4 covariance)
// ----------------------------------------------------------------------------------------------

const _P0 = new Float64Array(16);
const _K = new Float64Array(8);
const _ROWS = new Float64Array(8);

function kfPredictArrays(s, P, dt, sigmaA) {
  if (!(dt > 0)) return;
  for (let i = 0; i < 16; i++) _P0[i] = P[i];
  const q2 = sigmaA * sigmaA;
  const dt2 = dt * dt;
  s[0] += s[2] * dt;
  s[1] += s[3] * dt;
  for (let i = 0; i < 2; i++) {
    for (let j = 0; j < 2; j++) {
      P[i * 4 + j] = _P0[i * 4 + j] + dt * (_P0[i * 4 + j + 2] + _P0[(i + 2) * 4 + j]) + dt2 * _P0[(i + 2) * 4 + j + 2];
    }
    for (let j = 2; j < 4; j++) {
      P[i * 4 + j] = _P0[i * 4 + j] + dt * _P0[(i + 2) * 4 + j];
    }
  }
  for (let i = 2; i < 4; i++) {
    for (let j = 0; j < 2; j++) {
      P[i * 4 + j] = _P0[i * 4 + j] + dt * _P0[i * 4 + j + 2];
    }
    for (let j = 2; j < 4; j++) P[i * 4 + j] = _P0[i * 4 + j];
  }
  const qpp = q2 * dt2 * dt2 * 0.25, qpv = q2 * dt2 * dt * 0.5, qvv = q2 * dt2;
  for (let a = 0; a < 2; a++) {
    P[a * 4 + a] += qpp;
    P[a * 4 + a + 2] += qpv;
    P[(a + 2) * 4 + a] += qpv;
    P[(a + 2) * 4 + a + 2] += qvv;
  }
}

function kfUpdateArrays(s, P, a, z0, z1, r00, r01, r11) {
  const y0 = z0 - s[a];
  const y1 = z1 - s[a + 1];
  const s00 = P[a * 4 + a] + r00;
  const s01 = P[a * 4 + a + 1] + r01;
  const s11 = P[(a + 1) * 4 + a + 1] + r11;
  const det = s00 * s11 - s01 * s01;
  if (!(det > 1e-12)) return false;
  const i00 = s11 / det, i01 = -s01 / det, i11 = s00 / det;
  for (let r = 0; r < 4; r++) {
    const p0 = P[r * 4 + a], p1 = P[r * 4 + a + 1];
    _K[r * 2] = p0 * i00 + p1 * i01;
    _K[r * 2 + 1] = p0 * i01 + p1 * i11;
  }
  for (let c = 0; c < 4; c++) {
    _ROWS[c] = P[a * 4 + c];
    _ROWS[4 + c] = P[(a + 1) * 4 + c];
  }
  for (let r = 0; r < 4; r++) {
    s[r] += _K[r * 2] * y0 + _K[r * 2 + 1] * y1;
    for (let c = 0; c < 4; c++) {
      P[r * 4 + c] -= _K[r * 2] * _ROWS[c] + _K[r * 2 + 1] * _ROWS[4 + c];
    }
  }
  for (let r = 0; r < 4; r++) {
    for (let c = r + 1; c < 4; c++) {
      const m = 0.5 * (P[r * 4 + c] + P[c * 4 + r]);
      P[r * 4 + c] = m;
      P[c * 4 + r] = m;
    }
    if (P[r * 4 + r] < 1e-9) P[r * 4 + r] = 1e-9;
  }
  return true;
}

const _KA = new Float64Array(4);
const _RA = new Float64Array(4);

/** Scalar velocity update along the unit axis (ax, az): z = v . axis with variance r. */
function kfUpdateAxisVelocity(s, P, ax, az, z, r) {
  const y = z - (s[2] * ax + s[3] * az);
  for (let i = 0; i < 4; i++) _KA[i] = P[i * 4 + 2] * ax + P[i * 4 + 3] * az;
  const sInnov = r + _KA[2] * ax + _KA[3] * az;
  if (!(sInnov > 1e-12)) return false;
  for (let c = 0; c < 4; c++) _RA[c] = P[2 * 4 + c] * ax + P[3 * 4 + c] * az;
  for (let i = 0; i < 4; i++) {
    const k = _KA[i] / sInnov;
    s[i] += k * y;
    for (let c = 0; c < 4; c++) P[i * 4 + c] -= k * _RA[c];
  }
  for (let r0 = 0; r0 < 4; r0++) {
    for (let c = r0 + 1; c < 4; c++) {
      const m = 0.5 * (P[r0 * 4 + c] + P[c * 4 + r0]);
      P[r0 * 4 + c] = m;
      P[c * 4 + r0] = m;
    }
    if (P[r0 * 4 + r0] < 1e-9) P[r0 * 4 + r0] = 1e-9;
  }
  return true;
}

function mahalanobis2(s, P, dt, z0, z1, r00, r01, r11) {
  const px = s[0] + s[2] * dt, pz = s[1] + s[3] * dt;
  const sx = P[0] + 2 * dt * P[2] + dt * dt * P[10];
  const sz = P[5] + 2 * dt * P[7] + dt * dt * P[15];
  const s00 = sx + r00, s01 = r01, s11 = sz + r11;
  const det = s00 * s11 - s01 * s01;
  if (!(det > 1e-12)) return Infinity;
  const d0 = z0 - px, d1 = z1 - pz;
  return (d0 * d0 * s11 - 2 * d0 * d1 * s01 + d1 * d1 * s00) / det;
}

function sigmaAccelForKind(kind) {
  return kind === "pedestrian" ? 1.4 : 2.6;
}

// ----------------------------------------------------------------------------------------------
// Ray clustering and range measurements
// ----------------------------------------------------------------------------------------------

function clusterRays(rays, pose = null, refHeading = null) {
  const n = rays.length;
  const psi = pose && isNum(pose.heading) && isNum(refHeading) ? pose.heading - refHeading : 0;
  const relevant = (i) => {
    const r = rays[i];
    return r && isNum(r.rangeM) && r.kind && r.kind !== "none" && r.kind !== "pedestrian" && r.kind !== "dropout";
  };
  const connected = (a, b) => {
    if (!relevant(a) || !relevant(b) || rays[a].kind !== rays[b].kind) return false;
    const ra = rays[a].rangeM, rb = rays[b].rangeM;
    if (Math.abs(ra - rb) <= 2) return true;
    const aa = a * RAY_STEP_RAD + psi, ab = b * RAY_STEP_RAD + psi;
    const la = ra * Math.sin(aa), lb = rb * Math.sin(ab);
    const fa = ra * Math.cos(aa), fb = rb * Math.cos(ab);
    return Math.abs(la) >= 1.2 && Math.abs(la - lb) <= 0.22 && Math.abs(fa - fb) <= 5.2;
  };
  const clusters = [];
  let current = null;
  for (let i = 0; i < n; i++) {
    if (!relevant(i)) {
      current = null;
      continue;
    }
    if (current && connected(i - 1, i)) {
      current.idx.push(i);
    } else {
      current = { kind: rays[i].kind, idx: [i] };
      clusters.push(current);
    }
  }
  if (clusters.length > 1 && connected(n - 1, 0)) {
    const last = clusters[clusters.length - 1];
    const first = clusters[0];
    if (last !== first && last.idx[last.idx.length - 1] === n - 1 && first.idx[0] === 0) {
      last.idx = last.idx.concat(first.idx);
      clusters.shift();
    }
  }
  return clusters;
}

function longBeamStats(longRange, clusterRangeM, clusterRightM, forwardM) {
  const beams = longRange && longRange.beams;
  if (!Array.isArray(beams) || forwardM <= 0.5 || Math.abs(clusterRightM) > 1.9) return { count: 0, outerBoth: false };
  const isHit = (b) => b && isNum(b.rangeM) && b.kind !== "none" && b.kind !== "pedestrian" && b.kind !== "static";
  let seed = -1;
  let bestD = Infinity;
  for (let i = 0; i < beams.length; i++) {
    const b = beams[i];
    if (!isHit(b) || Math.abs(b.rangeM - clusterRangeM) > 1.3) continue;
    const d = Math.abs(b.offsetRightM - clusterRightM);
    if (d < bestD) {
      bestD = d;
      seed = i;
    }
  }
  if (seed < 0) return { count: 0, outerBoth: false };
  // A flat face gives a contiguous run of beams with (nearly) equal range.
  let lo = seed, hi = seed;
  while (lo > 0 && isHit(beams[lo - 1]) && Math.abs(beams[lo - 1].rangeM - beams[lo].rangeM) <= 0.6) lo--;
  while (hi < beams.length - 1 && isHit(beams[hi + 1]) && Math.abs(beams[hi + 1].rangeM - beams[hi].rangeM) <= 0.6) hi++;
  return { count: hi - lo + 1, outerBoth: lo === 0 && hi === beams.length - 1 };
}

/**
 * Evidence in [0, 1] that a range cluster is a heavy vehicle / tanker. Uses only ray
 * geometry: visible flank length, 104 m corridor-beam lateral coverage and face width.
 */
function heavyEvidenceFromGeometry(m) {
  let e = 0;
  if (m.faceType === "flank" || m.faceType === "corner") {
    if (m.flankLenM >= MODEL_CONSTANTS.heavyLengthThresholdM) e = Math.max(e, 0.92);
    else if (m.flankLenM >= 5.6) e = Math.max(e, 0.35 + 0.3 * (m.flankLenM - 5.6) / 1.6);
  }
  if (m.longBeamCount >= 5) e = Math.max(e, m.longBeamOuterBoth ? 0.8 : 0.7);
  else if (m.longBeamCount === 4) e = Math.max(e, 0.3);
  if (m.faceType !== "flank" && m.nRays >= 3 && m.faceWidthM >= 2.7 && m.rangeM <= 26) e = Math.max(e, 0.45);
  return e;
}

/**
 * Detects an L-shaped cluster (a rear/front face plus one visible side) in lane-frame hit
 * coordinates. A flat face has a constant along-lane coordinate, a flat side a constant
 * across-lane coordinate; the corner is where the two meet. Returns null for other shapes.
 */
function detectCorner(hA, hL) {
  const n = hA.length;
  const tol = 0.3;
  const minSpan = 0.8;
  const spread = (arr, from, to) => {
    let lo = Infinity, hi = -Infinity;
    for (let k = from; k <= to; k++) {
      if (arr[k] < lo) lo = arr[k];
      if (arr[k] > hi) hi = arr[k];
    }
    return hi - lo;
  };
  const mean = (arr, from, to) => {
    let s = 0;
    for (let k = from; k <= to; k++) s += arr[k];
    return s / (to - from + 1);
  };
  for (let s = 1; s <= n - 2; s++) {
    const a1 = spread(hA, 0, s), l1 = spread(hL, 0, s);
    const a2 = spread(hA, s, n - 1), l2 = spread(hL, s, n - 1);
    if (a1 <= tol && l1 >= minSpan && l2 <= tol && a2 >= minSpan) {
      return { a: mean(hA, 0, s), l: mean(hL, s, n - 1), faceWidthM: l1, flankLenM: a2 };
    }
    if (l1 <= tol && a1 >= minSpan && a2 <= tol && l2 >= minSpan) {
      return { a: mean(hA, s, n - 1), l: mean(hL, 0, s), faceWidthM: l2, flankLenM: a1 };
    }
  }
  return null;
}

function buildClusterMeasurement(cluster, rays, scannerTracks, pose, longRange, refHeading) {
  const n = cluster.idx.length;
  const c0 = Math.cos(pose.heading), s0 = Math.sin(pose.heading);
  // Lane-axis frame: A = along the lane, Lt = across the lane (identical to the vehicle body frame
  // for lane-following traffic). All shape reasoning below happens in this frame.
  const sRef = Math.sin(refHeading), cRef = Math.cos(refHeading);
  const poseA = pose.x * sRef + pose.z * cRef;
  const poseL = pose.x * cRef - pose.z * sRef;
  let sumR = 0, sumF = 0, rMean = 0;
  let aMin = Infinity, aMax = -Infinity, lMin = Infinity, lMax = -Infinity;
  let rMin = Infinity;
  const er = new Array(n), ef = new Array(n), hA = new Array(n), hL = new Array(n);
  for (let k = 0; k < n; k++) {
    const i = cluster.idx[k];
    const r = rays[i].rangeM;
    const a = i * RAY_STEP_RAD;
    er[k] = r * Math.sin(a);
    ef[k] = r * Math.cos(a);
    const dx = er[k] * c0 + ef[k] * s0, dz = -er[k] * s0 + ef[k] * c0;
    hA[k] = poseA + dx * sRef + dz * cRef;
    hL[k] = poseL + dx * cRef - dz * sRef;
    sumR += er[k];
    sumF += ef[k];
    rMean += r;
    if (r < rMin) rMin = r;
    if (hA[k] < aMin) aMin = hA[k];
    if (hA[k] > aMax) aMax = hA[k];
    if (hL[k] < lMin) lMin = hL[k];
    if (hL[k] > lMax) lMax = hL[k];
  }
  rMean /= n;
  const meanR = sumR / n, meanF = sumF / n;
  const rho = Math.max(0.5, Math.hypot(meanR, meanF));
  const spacing = Math.max(0.05, rMean * RAY_STEP_RAD);
  const extA = aMax - aMin, extL = lMax - lMin;
  const corner = n >= 3 ? detectCorner(hA, hL) : null;
  const flank = !corner && n >= 3 && extA >= 2.4 && extA > 1.4 * extL;
  const worldOf = (right, fwd) => ({ x: pose.x + right * c0 + fwd * s0, z: pose.z - right * s0 + fwd * c0 });
  const surface = worldOf(meanR, meanF);
  const ux = (surface.x - pose.x) / rho, uz = (surface.z - pose.z) / rho;

  // Scanner track attached to this cluster (its representative is a ray endpoint of the run).
  let scannerTrack = null;
  let bestD = 0.35;
  for (let t = 0; t < scannerTracks.length; t++) {
    const tr = scannerTracks[t];
    if (tr.kind !== cluster.kind) continue;
    for (let k = 0; k < n; k++) {
      const d = Math.hypot(tr.rightM - er[k], tr.forwardM - ef[k]);
      if (d < bestD) {
        bestD = d;
        scannerTrack = tr;
      }
    }
  }

  const lb = longBeamStats(longRange, rMin, meanR, meanF);
  let hitX = null, hitZ = null;
  if (n <= 6) {
    hitX = new Array(n);
    hitZ = new Array(n);
    for (let k = 0; k < n; k++) {
      const w = worldOf(er[k], ef[k]);
      hitX[k] = w.x;
      hitZ[k] = w.z;
    }
  }
  // Depth directions point away from the ego.
  const uA = ux * sRef + uz * cRef;
  const uLt = ux * cRef - uz * sRef;
  const sgA = uA >= 0 ? 1 : -1, sgL = uLt >= 0 ? 1 : -1;
  let hyp0;
  let hyps;
  if (corner) {
    hyp0 = HYP_CORNER;
    hyps = HYPS_CORNER;
  } else if (flank) {
    hyp0 = HYP_SIDE;
    hyps = HYPS_SIDE;
  } else {
    if (n >= 2) hyp0 = extA > 1.3 * extL && extA > 0.4 ? HYP_SIDE : HYP_FACE;
    else hyp0 = Math.abs(uA) >= 0.75 ? HYP_FACE : HYP_SIDE;
    const clearInLaneFace =
      hyp0 === HYP_FACE && uA >= 0.96 && Math.abs(0.5 * (lMin + lMax) - poseL) <= 1.35;
    hyps = clearInLaneFace ? HYPS_FACE : n <= 3 ? HYPS_AMBIGUOUS : hyp0 === HYP_SIDE ? HYPS_SIDE : HYPS_FACE;
  }
  const m = {
    source: "range",
    kind: cluster.kind === "police" ? "police" : "vehicle",
    rayKind: cluster.kind,
    sx: surface.x, sz: surface.z, ux, uz,
    hitX, hitZ,
    refAX: sRef, refAZ: cRef, refLX: cRef, refLZ: -sRef,
    sgA, sgL,
    aNear: sgA > 0 ? aMin : aMax,
    aMid: 0.5 * (aMin + aMax),
    lNear: sgL > 0 ? lMin : lMax,
    lMid: 0.5 * (lMin + lMax),
    cornerA: corner ? corner.a : NaN,
    cornerL: corner ? corner.l : NaN,
    hyp0,
    hyps,
    faceType: corner ? "corner" : flank ? "flank" : "face",
    rho, rangeM: rMin, spacing, nRays: n,
    faceWidthM: corner ? corner.faceWidthM + spacing * 0.5 : Math.max(spacing * 0.5, n * spacing),
    flankLenM: corner ? corner.flankLenM + spacing * 0.5 : flank ? extA + spacing * 0.5 : 0,
    visibleAlongM: extA + spacing * 0.5,
    longBeamCount: lb.count, longBeamOuterBoth: lb.outerBoth,
    scannerId: scannerTrack ? scannerTrack.trackId : -1,
    velValid: false, vx: 0, vz: 0, velR00: 0, velR01: 0, velR11: 0,
    egoHeading: pose.heading,
    egoX: pose.x, egoZ: pose.z,
  };
  m.heavyEvidence = heavyEvidenceFromGeometry(m);
  if (!corner && scannerTrack && scannerTrack.motionKnown && isNum(scannerTrack.estimatedXMps) && isNum(scannerTrack.estimatedZMps)) {
    const vx = scannerTrack.estimatedXMps, vz = scannerTrack.estimatedZMps;
    const vAlong = vx * sRef + vz * cRef;
    const vLat = vx * cRef - vz * sRef;
    const ambiguous = !flank && n <= 1 && rMin > 10 && lb.count < 2;
    const sa = ambiguous ? 4 : 0.35 + 0.012 * rho;
    // The surface-point velocity constrains only the component along the surface normal: the lane
    // axis for a rear/front face, the cross-lane axis for a side. The anchor point slides along
    // the surface under ego yaw/translation, so the tangential component carries no information.
    if (flank) {
      m.velValid = Math.abs(vLat) <= 6;
      m.velAxis = true;
      m.vA = NaN;
      m.varA = NaN;
      m.vL = vLat;
      m.varL = (0.7 + 0.1 * rho) ** 2;
    } else if (Math.abs(vAlong) <= 45) {
      m.velValid = true;
      m.velAxis = true;
      m.vA = vAlong;
      m.varA = sa * sa;
      m.vL = vLat;
      m.varL = Math.abs(vLat) <= 6 ? (0.7 + 0.1 * rho) ** 2 : NaN;
    }
  }
  return m;
}

function buildPedestrianMeasurement(t, pose, refHeading) {
  const rho = Math.max(0.5, Math.hypot(t.rightM, t.forwardM));
  const c0 = Math.cos(pose.heading), s0 = Math.sin(pose.heading);
  const sx = pose.x + t.rightM * c0 + t.forwardM * s0;
  const sz = pose.z - t.rightM * s0 + t.forwardM * c0;
  const m = {
    source: "range",
    kind: "pedestrian", rayKind: "pedestrian",
    sx, sz, ux: (sx - pose.x) / rho, uz: (sz - pose.z) / rho,
    faceType: "point",
    rho, rangeM: rho, spacing: Math.max(0.05, rho * PED_RAY_STEP_RAD), nRays: 1,
    faceWidthM: 0.7, flankLenM: 0, longBeamCount: 0, longBeamOuterBoth: false,
    scannerId: t.trackId, heavyEvidence: 0,
    velValid: false, vx: 0, vz: 0, velR00: 0, velR01: 0, velR11: 0,
    egoHeading: pose.heading, egoX: pose.x, egoZ: pose.z,
  };
  if (t.motionKnown && isNum(t.estimatedXMps) && isNum(t.estimatedZMps)) {
    const speed = Math.hypot(t.estimatedXMps, t.estimatedZMps);
    if (speed <= 4.5) {
      const ux = m.ux, uz = m.uz;
      const sa = 0.3 + 0.012 * rho, st = 0.45 + 0.03 * rho;
      const tx = -uz, tz = ux;
      m.velValid = true;
      m.vx = t.estimatedXMps;
      m.vz = t.estimatedZMps;
      m.velR00 = sa * sa * ux * ux + st * st * tx * tx;
      m.velR01 = sa * sa * ux * uz + st * st * tx * tz;
      m.velR11 = sa * sa * uz * uz + st * st * tz * tz;
    }
  }
  void refHeading;
  return m;
}

// Hypotheses for a vehicle range cluster (lane-aligned body):
//   FACE   a rear/front face was hit    -> centre lies half a length further along the lane axis,
//   SIDE   a side was hit (long flank or grazing hit) -> half a width further across the lane,
//   CORNER an L-shaped cluster: face and side both visible -> centre from the corner point.
// Pedestrians use a point model.
const HYP_FACE = 0;
const HYP_SIDE = 1;
const HYP_CORNER = 2;
const HYPS_FACE = Object.freeze([HYP_FACE]);
const HYPS_SIDE = Object.freeze([HYP_SIDE]);
const HYPS_CORNER = Object.freeze([HYP_CORNER]);
const HYPS_AMBIGUOUS = Object.freeze([HYP_FACE, HYP_SIDE]);

function measurementCenter(m, length, width, out, hyp = m.hyp0) {
  if (m.kind === "pedestrian") {
    out.x = m.sx + m.ux * MODEL_CONSTANTS.pedestrianRadiusM;
    out.z = m.sz + m.uz * MODEL_CONSTANTS.pedestrianRadiusM;
    out.depth = MODEL_CONSTANTS.pedestrianRadiusM;
    return out;
  }
  let a, l;
  if (hyp === HYP_SIDE) {
    a = m.aMid;
    l = m.lNear + m.sgL * width * 0.5;
    out.depth = width * 0.5;
  } else if (hyp === HYP_CORNER) {
    a = m.cornerA + m.sgA * length * 0.5;
    l = m.cornerL + m.sgL * width * 0.5;
    out.depth = length * 0.5;
  } else {
    a = m.aNear + m.sgA * length * 0.5;
    l = m.lMid;
    out.depth = length * 0.5;
  }
  out.x = a * m.refAX + l * m.refLX;
  out.z = a * m.refAZ + l * m.refLZ;
  return out;
}

function measurementNoise(m, depth, out, hyp = m.hyp0, length = MODEL_CONSTANTS.defaultVehicleLengthM, width = MODEL_CONSTANTS.defaultVehicleWidthM) {
  if (m.kind === "pedestrian") {
    const sAlong = 0.1 + 0.01 * m.rho;
    const sTang = 0.12 + 0.25 * m.rho * PED_RAY_STEP_RAD;
    const tx = -m.uz, tz = m.ux;
    out.r00 = sAlong * sAlong * m.ux * m.ux + sTang * sTang * tx * tx;
    out.r01 = sAlong * sAlong * m.ux * m.uz + sTang * sTang * tx * tz;
    out.r11 = sAlong * sAlong * m.uz * m.uz + sTang * sTang * tz * tz;
    return out;
  }
  const sRange = 0.1 + 0.01 * m.rho;
  const sQuant = 0.29 * m.spacing + 0.12;
  let sA, sL;
  if (hyp === HYP_SIDE) {
    // Only part of the side is visible: the centre is uniform along the unseen remainder.
    const unseenM = Math.max(0, length - m.visibleAlongM);
    sL = Math.sqrt(sRange * sRange + (0.12 * width * 0.5) ** 2 + 0.01);
    sA = Math.sqrt(sQuant * sQuant + (0.29 * unseenM) ** 2);
  } else if (hyp === HYP_CORNER) {
    sA = Math.sqrt(sRange * sRange + (0.12 * length * 0.5) ** 2);
    sL = Math.sqrt(sRange * sRange + (0.12 * width * 0.5) ** 2 + 0.01);
  } else {
    sA = Math.sqrt(sRange * sRange + (0.12 * depth) ** 2);
    sL = sQuant;
  }
  const sr = m.refAX, cr = m.refAZ;
  out.r00 = sA * sA * sr * sr + sL * sL * cr * cr;
  out.r01 = (sA * sA - sL * sL) * sr * cr;
  out.r11 = sA * sA * cr * cr + sL * sL * sr * sr;
  return out;
}

/** Best hypothesis for matching a measurement to a track; small clusters are ambiguous. */
function bestMeasurementHypothesis(m, tr, dt, cen, nz) {
  const hyps = m.hyps ?? HYPS_FACE;
  let best = hyps[0];
  let bestD2 = Infinity;
  for (let i = 0; i < hyps.length; i++) {
    const h = hyps[i];
    const c = measurementCenter(m, tr.length, tr.width, cen, h);
    measurementNoise(m, c.depth, nz, h, tr.length, tr.width);
    const d2 = mahalanobis2(tr.s, tr.P, dt, c.x, c.z, nz.r00, nz.r01, nz.r11);
    if (d2 < bestD2) {
      bestD2 = d2;
      best = h;
    }
  }
  return { hyp: best, d2: bestD2 };
}

// ----------------------------------------------------------------------------------------------
// Track management
// ----------------------------------------------------------------------------------------------

function createTrack(id, kind, t0, source) {
  const ped = kind === "pedestrian";
  return {
    id,
    kind,
    scannerId: -1,
    s: new Float64Array(4),
    P: new Float64Array(16),
    t: t0,
    born: t0,
    lastMeasT: t0,
    lastRangeT: -1e9,
    lastCameraT: -1e9,
    lastVelT: t0,
    lastVelVx: 0,
    lastVelVz: 0,
    velSeeded: false,
    lastHyp: -1,
    hits: 0,
    cameraHits: 0,
    ax: 0,
    az: 0,
    heading: 0,
    width: ped ? MODEL_CONSTANTS.pedestrianRadiusM * 2 : MODEL_CONSTANTS.defaultVehicleWidthM,
    length: ped ? MODEL_CONSTANTS.pedestrianRadiusM * 2 : MODEL_CONSTANTS.defaultVehicleLengthM,
    heavyScore: 0,
    flankLenMax: 0,
    cameraHeavy: false,
    cameraOnly: source === "camera",
    rejectedV: null,
    rejectedAxis: null,
  };
}

function seedTrackVelocityRef(tr, tScan) {
  tr.lastVelT = tScan;
  tr.lastVelVx = tr.s[2];
  tr.lastVelVz = tr.s[3];
  tr.velSeeded = true;
}

function updateTrackAcceleration(tr, tScan) {
  if (!tr.velSeeded) {
    if (tr.hits >= 3 && tScan - tr.born >= 0.15) seedTrackVelocityRef(tr, tScan);
    return;
  }
  const dtv = tScan - tr.lastVelT;
  if (dtv >= 0.08 && tr.hits >= 2) {
    const limit = tr.kind === "pedestrian" ? 3 : 9;
    const rawAx = clampN((tr.s[2] - tr.lastVelVx) / dtv, -limit, limit);
    const rawAz = clampN((tr.s[3] - tr.lastVelVz) / dtv, -limit, limit);
    tr.ax += 0.45 * (rawAx - tr.ax);
    tr.az += 0.45 * (rawAz - tr.az);
    tr.lastVelT = tScan;
    tr.lastVelVx = tr.s[2];
    tr.lastVelVz = tr.s[3];
  }
}

function trackTtl(tr) {
  return tr.cameraOnly ? TRACK_TTL_S.camera : TRACK_TTL_S[tr.kind] ?? 1.6;
}

function applyHeavyState(tr, evidence, flankLenM, m) {
  if (tr.kind === "pedestrian") return;
  if (flankLenM > tr.flankLenMax) tr.flankLenMax = flankLenM;
  const nextScore = Math.max(evidence, tr.heavyScore * 0.93);
  const wasHeavy = tr.heavyScore >= 0.5;
  tr.heavyScore = nextScore;
  const heavy = nextScore >= 0.5;
  if (heavy) {
    tr.width = MODEL_CONSTANTS.tankerWidthM;
    tr.length = clampN(
      tr.flankLenMax >= MODEL_CONSTANTS.heavyLengthThresholdM ? tr.flankLenMax + 0.8 : MODEL_CONSTANTS.heavyPriorLengthM,
      7.6,
      12.5,
    );
    if (!wasHeavy && m && m.source === "range") {
      const c = measurementCenter(m, tr.length, tr.width, {});
      tr.s[0] = c.x;
      tr.s[1] = c.z;
    }
  }
}

const _centerScratch = { x: 0, z: 0, depth: 0 };
const _noiseScratch = { r00: 0, r01: 0, r11: 0 };

function applyAxisVelocity(tr, m, tScan, hyp) {
  const side = hyp === HYP_SIDE;
  const ax = side ? m.refLX : m.refAX;
  const az = side ? m.refLZ : m.refAZ;
  const z = side ? m.vL : m.vA;
  const zVar = side ? m.varL : m.varA;
  if (!isNum(z) || !isNum(zVar)) return;
  const vAxis = tr.s[2] * ax + tr.s[3] * az;
  const dv = z - vAxis;
  // Maintain minimum velocity covariance responsiveness so sudden cut-ins or hard braking update immediately
  const axisVar0 = tr.P[10] * ax * ax + 2 * tr.P[11] * ax * az + tr.P[15] * az * az;
  if (tr.hits >= 1 && Math.abs(dv) > 1.5 && axisVar0 < 0.95) {
    const boost = 0.95 - axisVar0;
    tr.P[10] += boost * ax * ax;
    tr.P[11] += boost * ax * az;
    tr.P[14] = tr.P[11];
    tr.P[15] += boost * az * az;
  }
  const filterVar = Math.max(1e-6, tr.P[10] * ax * ax + 2 * tr.P[11] * ax * az + tr.P[15] * az * az);
  const gate = Math.max(7, 4 * Math.sqrt(filterVar + zVar));
  const consistent = tr.rejectedAxis !== null && Math.abs(z - tr.rejectedAxis) <= 2.5;
  if (tr.hits > 0 && Math.abs(dv) > gate && consistent) {
    // Two consecutive measurements agree with each other but not with the filter (e.g. the
    // visible face changed): restart the velocity component along the axis.
    tr.P[10] += 900 * ax * ax;
    tr.P[11] += 900 * ax * az;
    tr.P[14] = tr.P[11];
    tr.P[15] += 900 * az * az;
    kfUpdateAxisVelocity(tr.s, tr.P, ax, az, z, zVar);
    tr.ax = 0;
    tr.az = 0;
    tr.rejectedAxis = null;
    seedTrackVelocityRef(tr, tScan);
  } else if (tr.hits === 0 || Math.abs(dv) <= gate) {
    tr.rejectedAxis = null;
    kfUpdateAxisVelocity(tr.s, tr.P, ax, az, z, zVar);
    if (!tr.velSeeded) seedTrackVelocityRef(tr, tScan);
    else updateTrackAcceleration(tr, tScan);
  } else {
    tr.rejectedAxis = z;
  }
}

function applyRangeMeasurement(tr, m, tScan, hyp = m.hyp0) {
  if (tScan > tr.t) {
    kfPredictArrays(tr.s, tr.P, tScan - tr.t, sigmaAccelForKind(tr.kind));
    tr.t = tScan;
  }
  m.hyp0 = hyp;
  const c = measurementCenter(m, tr.length, tr.width, _centerScratch, hyp);
  const nz = measurementNoise(m, c.depth, _noiseScratch, hyp, tr.length, tr.width);
  tr.lastHyp = hyp;
  kfUpdateArrays(tr.s, tr.P, 0, c.x, c.z, nz.r00, nz.r01, nz.r11);
  if (m.velValid && m.velAxis) {
    applyAxisVelocity(tr, m, tScan, hyp);
  } else if (m.velValid) {
    const r00 = m.velR00, r01 = m.velR01, r11 = m.velR11;
    const dvx = m.vx - tr.s[2], dvz = m.vz - tr.s[3];
    const dvMag = Math.hypot(dvx, dvz);
    if (tr.hits >= 1 && dvMag > 1.5) {
      tr.P[10] = Math.max(tr.P[10], 0.95);
      tr.P[15] = Math.max(tr.P[15], 0.95);
    }
    const gate = Math.max(7, 4 * Math.sqrt(0.5 * (tr.P[10] + tr.P[15]) + 0.5 * (r00 + r11)));
    const consistent = tr.rejectedV && Math.hypot(m.vx - tr.rejectedV.x, m.vz - tr.rejectedV.z) <= 2.5;
    if (tr.hits > 0 && dvMag > gate && consistent) {
      // Two consecutive measurements agree with each other but not with the filter (e.g. the
      // visible face changed): the filter velocity was wrong, so restart it.
      tr.s[2] = m.vx;
      tr.s[3] = m.vz;
      for (let i = 0; i < 4; i++) {
        tr.P[2 * 4 + i] = 0;
        tr.P[3 * 4 + i] = 0;
        tr.P[i * 4 + 2] = 0;
        tr.P[i * 4 + 3] = 0;
      }
      tr.P[10] = r00; tr.P[11] = r01; tr.P[14] = r01; tr.P[15] = r11;
      tr.ax = 0;
      tr.az = 0;
      tr.rejectedV = null;
      seedTrackVelocityRef(tr, tScan);
    } else if (tr.hits === 0 || dvMag <= gate) {
      tr.rejectedV = null;
      kfUpdateArrays(tr.s, tr.P, 2, m.vx, m.vz, r00, r01, r11);
      if (!tr.velSeeded) seedTrackVelocityRef(tr, tScan);
      else updateTrackAcceleration(tr, tScan);
    } else {
      tr.rejectedV = { x: m.vx, z: m.vz };
    }
  }
  const speed = Math.hypot(tr.s[2], tr.s[3]);
  if (speed > 1.0) tr.heading = Math.atan2(tr.s[2], tr.s[3]);
  if (m.scannerId >= 0) tr.scannerId = m.scannerId;
  tr.hits++;
  tr.lastMeasT = Math.max(tr.lastMeasT, tScan);
  tr.lastRangeT = tScan;
  tr.cameraOnly = false;
  updateTrackAcceleration(tr, tScan);
  applyHeavyState(tr, m.heavyEvidence ?? 0, m.flankLenM ?? 0, m);
}

function initTrackFromRange(state, m, tScan, refHeading, egoPose = null) {
  const tr = createTrack(state.nextId++, m.kind, tScan, "range");
  tr.heading = refHeading;
  const c = measurementCenter(m, tr.length, tr.width, _centerScratch, m.hyp0);
  const nz = measurementNoise(m, c.depth, _noiseScratch, m.hyp0, tr.length, tr.width);
  tr.s[0] = c.x;
  tr.s[1] = c.z;
  tr.P[0] = nz.r00; tr.P[1] = nz.r01; tr.P[4] = nz.r01; tr.P[5] = nz.r11;
  const ped = m.kind === "pedestrian";
  // Lane-frame velocity prior: vehicles follow lanes (small lateral velocity, unknown speed
  // along the lane); adjacent-lane flank vehicles right beside a moving ego carry a weak
  // co-moving traffic prior (updated immediately on the next 10 Hz scan) rather than 0 m/s.
  {
    const sA = ped ? 1.4 : 12, sL = ped ? 1.4 : 1.5;
    const ax = Math.sin(refHeading), az = Math.cos(refHeading), lx = Math.cos(refHeading), lz = -Math.sin(refHeading);
    let vPriorA = 0;
    if (!ped && !m.velValid && egoPose && (egoPose.speed ?? 0) > 6) {
      const dx = c.x - egoPose.x, dz = c.z - egoPose.z;
      const relFwd = dx * ax + dz * az;
      const relLat = dx * lx + dz * lz;
      if (Math.abs(relLat) > 1.85 && Math.abs(relLat) < 4.4 && Math.abs(relFwd) < 9.5) {
        vPriorA = 0.9 * egoPose.speed;
      }
    }
    tr.s[2] = vPriorA * ax;
    tr.s[3] = vPriorA * az;
    tr.P[10] = sA * sA * ax * ax + sL * sL * lx * lx;
    tr.P[11] = sA * sA * ax * az + sL * sL * lx * lz;
    tr.P[14] = tr.P[11];
    tr.P[15] = sA * sA * az * az + sL * sL * lz * lz;
    if (m.velValid && m.velAxis) {
      const side = m.hyp0 === HYP_SIDE;
      const z = side ? m.vL : m.vA;
      const zVar = side ? m.varL : m.varA;
      if (isNum(z) && isNum(zVar)) {
        kfUpdateAxisVelocity(tr.s, tr.P, side ? m.refLX : m.refAX, side ? m.refLZ : m.refAZ, z, zVar);
        seedTrackVelocityRef(tr, tScan);
      }
    } else if (m.velValid) {
      kfUpdateArrays(tr.s, tr.P, 2, m.vx, m.vz, m.velR00, m.velR01, m.velR11);
      seedTrackVelocityRef(tr, tScan);
    }
  }
  const speed = Math.hypot(tr.s[2], tr.s[3]);
  if (speed > 1.0) tr.heading = Math.atan2(tr.s[2], tr.s[3]);
  tr.scannerId = m.scannerId;
  tr.lastHyp = m.hyp0;
  tr.hits = 1;
  tr.lastRangeT = tScan;
  tr.lastMeasT = tScan;
  tr.lastVelT = tScan;
  applyHeavyState(tr, m.heavyEvidence ?? 0, m.flankLenM ?? 0, m);
  state.tracks.set(tr.id, tr);
  return tr;
}

/**
 * True when every hit point of a small range cluster lies on (or within a tolerance of) the
 * predicted footprint boundary of an existing track: such a cluster is a grazing flank/corner
 * fragment of an object that is already tracked, not a new object.
 */
function fragmentExplainedBy(m, tr, dt) {
  const cx = tr.s[0] + tr.s[2] * dt, cz = tr.s[1] + tr.s[3] * dt;
  const sigma = Math.sqrt(Math.max(tr.P[0], tr.P[5]) + dt * dt * Math.max(tr.P[10], tr.P[15]));
  const tol = 0.6 + 1.2 * Math.min(sigma, 1.5) + (tr.heavyScore >= 0.5 ? 0.3 : 0);
  const sH = Math.sin(tr.heading), cH = Math.cos(tr.heading);
  const hl = tr.length * 0.5, hw = tr.width * 0.5;
  for (let k = 0; k < m.hitX.length; k++) {
    const dx = m.hitX[k] - cx, dz = m.hitZ[k] - cz;
    const a = Math.abs(dx * sH + dz * cH) - hl;
    const b = Math.abs(dx * cH - dz * sH) - hw;
    const outside = a > 0 || b > 0;
    // Distance to the footprint boundary for hits outside it; hits inside count as explained
    // (the body length is a prior, so the real surface may lie inside the predicted footprint).
    const d = outside ? Math.hypot(Math.max(a, 0), Math.max(b, 0)) : 0;
    if (d > tol) return false;
  }
  return true;
}

/**
 * Bodies cannot interpenetrate: two vehicle tracks whose footprints overlap by more than a metre
 * and that move alike are duplicates of one body (e.g. a face and a side measured as separate
 * objects); the better supported track survives.
 */
const _mergeBoxA = { x: 0, z: 0, heading: 0, width: 0, length: 0 };
const _mergeBoxB = { x: 0, z: 0, heading: 0, width: 0, length: 0 };

function mergeOverlappingTracks(state) {
  if (state.tracks.size < 2) return;
  const list = [];
  for (const tr of state.tracks.values()) if (tr.kind !== "pedestrian" && !tr.cameraOnly && tr.hits >= 1) list.push(tr);
  for (let i = 0; i < list.length; i++) {
    const a = list[i];
    if (!state.tracks.has(a.id)) continue;
    for (let j = i + 1; j < list.length; j++) {
      const b = list[j];
      if (!state.tracks.has(b.id)) continue;
      if (a.hits < 2 && b.hits < 2) continue;
      const reach = 0.5 * (a.length + b.length) + 1;
      if (Math.abs(a.s[0] - b.s[0]) > reach || Math.abs(a.s[1] - b.s[1]) > reach) continue;
      _mergeBoxA.x = a.s[0]; _mergeBoxA.z = a.s[1]; _mergeBoxA.heading = a.heading; _mergeBoxA.width = a.width; _mergeBoxA.length = a.length;
      _mergeBoxB.x = b.s[0]; _mergeBoxB.z = b.s[1]; _mergeBoxB.heading = b.heading; _mergeBoxB.width = b.width; _mergeBoxB.length = b.length;
      const penetrationM = -obbSeparationGapM(_mergeBoxA, _mergeBoxB);
      const dv = Math.hypot(a.s[2] - b.s[2], a.s[3] - b.s[3]);
      const dominant = Math.max(a.hits, b.hits) >= Math.min(a.hits, b.hits) + 2 || a.heavyScore >= 0.5 || b.heavyScore >= 0.5;
      if (dv > 6 && !(dominant && penetrationM >= 1.25)) continue;
      const needed = a.heavyScore >= 0.5 || b.heavyScore >= 0.5 ? 1.15 : 1.0;
      if (penetrationM < needed) continue;
      const keepA = a.heavyScore >= 0.5 && b.heavyScore < 0.5 ? true : b.heavyScore >= 0.5 && a.heavyScore < 0.5 ? false : a.hits >= b.hits;
      state.tracks.delete(keepA ? b.id : a.id);
      if (!keepA) break;
    }
  }
}

function associateAndUpdate(state, measurements, tScan, refHeading, egoPose = null) {
  const pairs = [];
  const tracks = Array.from(state.tracks.values());
  const rNoise = { r00: 0, r01: 0, r11: 0 };
  const cen = { x: 0, z: 0, depth: 0 };
  const usedM = new Uint8Array(measurements.length);
  for (let mi = 0; mi < measurements.length; mi++) {
    const m = measurements[mi];
    if (m.kind === "pedestrian" || !m.hitX || m.nRays > 2) continue;
    for (let ti = 0; ti < tracks.length; ti++) {
      const tr = tracks[ti];
      if (tr.kind === "pedestrian" || tr.cameraOnly || tr.hits < 2) continue;
      const dt = Math.max(0, tScan - tr.t);
      if (!fragmentExplainedBy(m, tr, dt)) continue;
      // A fragment that no face/side hypothesis reconciles with the track is absorbed, not tracked.
      if (bestMeasurementHypothesis(m, tr, dt, cen, rNoise).d2 > 4) {
        usedM[mi] = 1;
        break;
      }
    }
  }
  for (let mi = 0; mi < measurements.length; mi++) {
    if (usedM[mi]) continue;
    const m = measurements[mi];
    for (let ti = 0; ti < tracks.length; ti++) {
      const tr = tracks[ti];
      if ((m.kind === "pedestrian") !== (tr.kind === "pedestrian")) continue;
      if (m.kind === "police" && tr.kind !== "police" && tr.hits > 2) continue;
      const dt = Math.max(0, tScan - tr.t);
      const best = bestMeasurementHypothesis(m, tr, dt, cen, rNoise);
      const c = measurementCenter(m, tr.length, tr.width, cen, best.hyp);
      const d2 = best.d2;
      const dist = Math.hypot(c.x - (tr.s[0] + tr.s[2] * dt), c.z - (tr.s[1] + tr.s[3] * dt));
      const sameId = m.scannerId >= 0 && tr.scannerId === m.scannerId;
      if (dist > 14) continue;
      if (d2 <= 18 || (sameId && dist <= 5)) pairs.push({ mi, ti, hyp: best.hyp, cost: sameId ? d2 * 0.5 : d2 });
    }
  }
  pairs.sort((a, b) => a.cost - b.cost);
  const usedT = new Uint8Array(tracks.length);
  const updated = new Set();
  for (let k = 0; k < pairs.length; k++) {
    const p = pairs[k];
    if (usedM[p.mi] || usedT[p.ti]) continue;
    usedM[p.mi] = 1;
    usedT[p.ti] = 1;
    applyRangeMeasurement(tracks[p.ti], measurements[p.mi], tScan, p.hyp);
    updated.add(tracks[p.ti].id);
  }
  // An extended object returns several clusters per scan (its face plus grazing sides). Attach the
  // remaining clusters to a track that already explains them instead of spawning ghost objects.
  for (let mi = 0; mi < measurements.length; mi++) {
    if (usedM[mi] || measurements[mi].kind === "pedestrian") continue;
    const m = measurements[mi];
    let bestTi = -1;
    let bestHyp = m.hyp0;
    let bestD2 = Infinity;
    for (let ti = 0; ti < tracks.length; ti++) {
      const tr = tracks[ti];
      if (tr.kind === "pedestrian" || tr.cameraOnly) continue;
      const dt = Math.max(0, tScan - tr.t);
      const b = bestMeasurementHypothesis(m, tr, dt, cen, rNoise);
      const explained = b.d2 <= 9 || (m.hitX && m.nRays <= 2 && tr.hits >= 2 && fragmentExplainedBy(m, tr, dt));
      if (explained && b.d2 < bestD2) {
        bestD2 = b.d2;
        bestTi = ti;
        bestHyp = b.hyp;
      }
    }
    if (bestTi < 0) continue;
    usedM[mi] = 1;
    if (bestD2 <= 4) {
      applyRangeMeasurement(tracks[bestTi], m, tScan, bestHyp);
      updated.add(tracks[bestTi].id);
    }
  }
  for (let mi = 0; mi < measurements.length; mi++) {
    if (usedM[mi]) continue;
    const tr = initTrackFromRange(state, measurements[mi], tScan, refHeading, egoPose);
    updated.add(tr.id);
  }
  mergeOverlappingTracks(state);
  return updated;
}

// ----------------------------------------------------------------------------------------------
// Camera fusion (world.visualState tracks / world.visualDecision payloads)
// ----------------------------------------------------------------------------------------------

function readCameraTracks(world) {
  const vs = world?.visualState;
  const vd = world?.visualDecision;
  let raw = null;
  let frameId = null;
  let ageMs = null;
  if (vs && vs.available !== false && Array.isArray(vs.tracks)) {
    raw = vs.tracks;
    frameId = vs.frameId ?? null;
    ageMs = vs.ageMs ?? null;
  } else if (vd && Array.isArray(vd.tracks)) {
    raw = vd.tracks;
    frameId = vd.frameId ?? vd.evidenceFrameId ?? null;
    ageMs = vd.ageMs ?? null;
  } else if (vd && Array.isArray(vd.detections)) {
    raw = vd.detections;
    frameId = vd.frameId ?? vd.evidenceFrameId ?? null;
    ageMs = vd.ageMs ?? null;
  }
  const out = [];
  let alert = null;
  if (vd && typeof vd.reason === "string" && vd.brake === true && /person|pedestrian/i.test(vd.reason) && (vd.ageMs ?? 9999) <= 450) {
    alert = { crossingTimeS: isNum(vd.crossingTimeS) ? vd.crossingTimeS : 2.0 };
  }
  if (!raw) return { tracks: out, frameId, ageMs, alert };
  for (let i = 0; i < raw.length; i++) {
    const t = raw[i];
    if (!t) continue;
    const pos = t.position ?? (isNum(t.x) && isNum(t.z) ? { x: t.x, z: t.z } : null);
    if (!pos || !isNum(pos.x) || !isNum(pos.z)) continue;
    const age = isNum(t.ageMs) ? t.ageMs : fin(ageMs, 0);
    if (age > 650) continue;
    const conf = isNum(t.confidence) ? t.confidence : 0.6;
    if (conf < 0.25) continue;
    const vel = t.velocity ?? { x: fin(t.vx), z: fin(t.vz) };
    const label = String(t.label ?? t.kind ?? "vehicle").toLowerCase();
    const kind = /person|pedestrian|human/.test(label) ? "pedestrian" : /police/.test(label) ? "police" : "vehicle";
    const pc = t.positionCovarianceM2;
    const vc = t.velocityCovarianceM2S2;
    const pStd = Math.max(0.15, fin(t.uncertaintyM, 0.5));
    const vStd = Math.max(0.2, fin(t.velocityUncertaintyMps, 0.8));
    out.push({
      id: String(t.id ?? `cam-${i}`),
      kind,
      confidence: conf,
      reliable: t.reliable !== false,
      x: pos.x,
      z: pos.z,
      vx: fin(vel.x),
      vz: fin(vel.z),
      p00: pc && isNum(pc.xx) ? Math.max(pc.xx, 0.02) : pStd * pStd,
      p01: pc && isNum(pc.xz) ? pc.xz : 0,
      p11: pc && isNum(pc.zz) ? Math.max(pc.zz, 0.02) : pStd * pStd,
      v00: vc && isNum(vc.xx) ? Math.max(vc.xx, 0.02) : vStd * vStd,
      v01: vc && isNum(vc.xz) ? vc.xz : 0,
      v11: vc && isNum(vc.zz) ? Math.max(vc.zz, 0.02) : vStd * vStd,
      heavy: Boolean(t.heavy) || fin(t.lengthM, 0) >= MODEL_CONSTANTS.heavyLengthThresholdM || /truck|tanker/.test(label),
      lengthM: fin(t.lengthM, 0),
      ageMs: age,
    });
  }
  return { tracks: out, frameId, ageMs, alert };
}

function fuseCameraTracks(state, cam, ego, tNow, refHeading) {
  const used = new Set();
  const tracks = Array.from(state.tracks.values());
  const cen = { x: 0, z: 0 };
  const ordered = cam.tracks.slice().sort((a, b) => Math.hypot(a.x - ego.x, a.z - ego.z) - Math.hypot(b.x - ego.x, b.z - ego.z));
  for (let i = 0; i < ordered.length; i++) {
    const c = ordered[i];
    const rho = Math.max(0.5, Math.hypot(c.x - ego.x, c.z - ego.z));
    const ux = (c.x - ego.x) / rho, uz = (c.z - ego.z) / rho;
    const tCam = tNow - c.ageMs / 1000;
    let best = null;
    let bestD = Infinity;
    for (let k = 0; k < tracks.length; k++) {
      const tr = tracks[k];
      if (used.has(tr.id)) continue;
      if ((c.kind === "pedestrian") !== (tr.kind === "pedestrian")) continue;
      const depth = c.kind === "pedestrian" ? MODEL_CONSTANTS.pedestrianRadiusM : 0.5 * tr.length * Math.abs(Math.cos(tr.heading - Math.atan2(ux, uz))) + 0.5 * tr.width;
      cen.x = c.x + ux * depth;
      cen.z = c.z + uz * depth;
      const dt = Math.max(0, tCam - tr.t);
      const d2 = mahalanobis2(tr.s, tr.P, dt, cen.x, cen.z, c.p00 + 0.5, c.p01, c.p11 + 0.5);
      if (d2 < bestD && d2 <= 18) {
        bestD = d2;
        best = { tr, cx: cen.x, cz: cen.z };
      }
    }
    let tr;
    if (best) {
      tr = best.tr;
      if (tCam > tr.t) {
        kfPredictArrays(tr.s, tr.P, tCam - tr.t, sigmaAccelForKind(tr.kind));
        tr.t = tCam;
      }
      kfUpdateArrays(tr.s, tr.P, 0, best.cx, best.cz, c.p00 + 0.25, c.p01, c.p11 + 0.25);
      const speed = Math.hypot(c.vx, c.vz);
      if (c.reliable && speed <= (c.kind === "pedestrian" ? 4.5 : 45)) {
        const dvMag = Math.hypot(c.vx - tr.s[2], c.vz - tr.s[3]);
        if (tr.hits >= 1 && dvMag > 1.5) {
          tr.P[10] = Math.max(tr.P[10], 0.95);
          tr.P[15] = Math.max(tr.P[15], 0.95);
        }
        kfUpdateArrays(tr.s, tr.P, 2, c.vx, c.vz, c.v00 + 0.4, c.v01, c.v11 + 0.4);
        if (!tr.velSeeded) seedTrackVelocityRef(tr, tNow);
        else updateTrackAcceleration(tr, tNow);
      }
      tr.cameraHits++;
      tr.lastCameraT = tNow;
      tr.lastMeasT = Math.max(tr.lastMeasT, tNow);
      tr.hits++;
      if (c.heavy) {
        tr.cameraHeavy = true;
        applyHeavyState(tr, 0.92, c.lengthM, null);
      }
    } else if (c.reliable && c.confidence >= 0.5 && rho <= 110) {
      tr = createTrack(state.nextId++, c.kind, tNow, "camera");
      tr.heading = refHeading;
      tr.s[0] = c.x + ux * (c.kind === "pedestrian" ? MODEL_CONSTANTS.pedestrianRadiusM : tr.length * 0.5);
      tr.s[1] = c.z + uz * (c.kind === "pedestrian" ? MODEL_CONSTANTS.pedestrianRadiusM : tr.length * 0.5);
      tr.s[2] = c.vx;
      tr.s[3] = c.vz;
      tr.P[0] = c.p00 + 0.5; tr.P[1] = c.p01; tr.P[4] = c.p01; tr.P[5] = c.p11 + 0.5;
      tr.P[10] = c.v00 + 0.4; tr.P[11] = c.v01; tr.P[14] = c.v01; tr.P[15] = c.v11 + 0.4;
      if (Math.hypot(c.vx, c.vz) > 1) tr.heading = Math.atan2(c.vx, c.vz);
      tr.hits = 1;
      tr.cameraHits = 1;
      tr.lastCameraT = tNow;
      tr.lastMeasT = tNow;
      seedTrackVelocityRef(tr, tNow);
      if (c.heavy) applyHeavyState(tr, 0.92, c.lengthM, null);
      state.tracks.set(tr.id, tr);
    } else {
      continue;
    }
    used.add(tr.id);
  }
}

// ----------------------------------------------------------------------------------------------
// Participants (fused tracks) and constant-velocity / quadratic TTC
// ----------------------------------------------------------------------------------------------

const _ttcA = { x: 0, z: 0, heading: 0, width: 1.85, length: 4.2 };
const _ttcB = { x: 0, z: 0, heading: 0, width: 1.85, length: 4.2 };
const _ttcPed = { x: 0, z: 0, radius: MODEL_CONSTANTS.pedestrianRadiusM };

/** First time (<= horizon) at which constant-velocity ego and participant boxes touch; horizon if none. */
function constantVelocityTtc(ego, p, horizon = 6, step = 0.1) {
  const dx0 = p.x - ego.x, dz0 = p.z - ego.z;
  if (Math.abs(dx0) > 130 || Math.abs(dz0) > 130) return horizon;
  const evx = Math.sin(ego.heading) * ego.speed;
  const evz = Math.cos(ego.heading) * ego.speed;
  const ped = p.kind === "pedestrian";
  const rvx = p.vx - evx, rvz = p.vz - evz;
  const rEgo = Math.hypot(ego.width * 0.5, ego.length * 0.5);
  const rPart = ped ? (p.radius ?? MODEL_CONSTANTS.pedestrianRadiusM) : Math.hypot(p.width * 0.5, p.length * 0.5);
  const rSum = rEgo + rPart + 0.25;
  const rv2 = rvx * rvx + rvz * rvz;
  const tClosest = rv2 > 1e-8 ? clampN(-(dx0 * rvx + dz0 * rvz) / rv2, 0, horizon) : 0;
  const minDx = dx0 + rvx * tClosest, minDz = dz0 + rvz * tClosest;
  if (minDx * minDx + minDz * minDz > rSum * rSum) return horizon;
  _ttcA.heading = ego.heading;
  _ttcA.width = ego.width;
  _ttcA.length = ego.length;
  _ttcB.heading = p.heading;
  _ttcB.width = p.width;
  _ttcB.length = p.length;
  for (let t = 0; t <= horizon + 1e-9; t += step) {
    const cx = dx0 + rvx * t, cz = dz0 + rvz * t;
    if (cx * cx + cz * cz > rSum * rSum) continue;
    _ttcA.x = ego.x + evx * t;
    _ttcA.z = ego.z + evz * t;
    const bx = p.x + p.vx * t;
    const bz = p.z + p.vz * t;
    let gap;
    if (ped) {
      _ttcPed.x = bx;
      _ttcPed.z = bz;
      gap = pedestrianGapM(_ttcA, _ttcPed);
    } else {
      _ttcB.x = bx;
      _ttcB.z = bz;
      gap = obbSeparationGapM(_ttcA, _ttcB);
    }
    if (gap <= 0.15) return t;
  }
  return horizon;
}

function participantTtc(ego, p, horizon = 6) {
  let ttc = constantVelocityTtc(ego, p, horizon);
  if (p.kind !== "pedestrian" && p.relForwardM > 0) {
    const halfW = ego.width * 0.5;
    const inDirectPath = Math.abs(p.relRightM) <= halfW + p.width * 0.5 + 0.12;
    if (inDirectPath) {
      const s = Math.sin(ego.heading), c = Math.cos(ego.heading);
      const leadSpeedAlong = p.vx * s + p.vz * c;
      const accelAlong = isNum(p.accelAlong) ? p.accelAlong : fin(p.ax) * s + fin(p.az) * c;
      const peacefulFollow = leadSpeedAlong >= ego.speed - 2.0 && accelAlong >= -1.5;
      if (!peacefulFollow && (accelAlong < -1.0 || leadSpeedAlong < ego.speed - 2.5)) {
        const longGap = Math.max(0, p.relForwardM - (ego.length + p.length) * 0.5);
        const aRel = Math.max(0, fin(ego.accelMps2) - accelAlong);
        const vRel = Math.max(0, ego.speed - leadSpeedAlong);
        let quadTtc = horizon;
        if (longGap <= 0.05) quadTtc = 0;
        else if (aRel > 1e-4) quadTtc = (-vRel + Math.sqrt(vRel * vRel + 2 * aRel * longGap)) / aRel;
        else if (vRel > 1e-3) quadTtc = longGap / vRel;
        if (quadTtc < ttc) ttc = quadTtc;
      }
    }
  }
  return ttc;
}

function participantKindLabel(baseKind, heavy) {
  if (baseKind === "pedestrian") return "pedestrian";
  if (baseKind === "police") return "police";
  return heavy ? "heavy-tanker" : "vehicle";
}

function provenanceForSource(source) {
  switch (source) {
    case "range": return OBSERVATION_PROVENANCE.SENSOR_DERIVED;
    case "camera": return OBSERVATION_PROVENANCE.CAMERA_DERIVED;
    case "oracle": return OBSERVATION_PROVENANCE.GROUND_TRUTH_ORACLE;
    default: return OBSERVATION_PROVENANCE.ESTIMATED_WORLD_STATE;
  }
}

function finalizeParticipant(p, ego) {
  const c = Math.cos(ego.heading), s = Math.sin(ego.heading);
  const dx = p.x - ego.x, dz = p.z - ego.z;
  p.relForwardM = dx * s + dz * c;
  p.relRightM = dx * c - dz * s;
  p.accelAlong = fin(p.ax) * s + fin(p.az) * c;
  p.speed = Math.hypot(p.vx, p.vz);
  p.ttcS = participantTtc(ego, p);
  return p;
}

function snapshotTrack(tr, tNow, ego, refHeading) {
  const dt = Math.max(0, tNow - tr.t);
  const q = sigmaAccelForKind(tr.kind);
  const P = tr.P, s = tr.s;
  const q2dt4 = q * q * dt * dt * dt * dt * 0.25;
  const pxx = P[0] + 2 * dt * P[2] + dt * dt * P[10] + q2dt4;
  const pzz = P[5] + 2 * dt * P[7] + dt * dt * P[15] + q2dt4;
  const positionStdM = Math.sqrt(Math.max(1e-6, 0.5 * (pxx + pzz)));
  const velocityStdMps = Math.sqrt(Math.max(1e-6, 0.5 * (P[10] + P[15]) + q * q * dt * dt));
  const staleS = Math.max(0, tNow - tr.lastMeasT);
  const ttl = trackTtl(tr);
  const heavy = tr.kind !== "pedestrian" && tr.heavyScore >= 0.5;
  const rangeFresh = tNow - tr.lastRangeT <= 0.6;
  const camFresh = tNow - tr.lastCameraT <= 0.6;
  const source = rangeFresh && camFresh ? "fused" : camFresh && !rangeFresh ? "camera" : rangeFresh ? "range" : tr.lastRangeT >= tr.lastCameraT ? "range" : "camera";
  const speed = Math.hypot(s[2], s[3]);
  const heading = speed > 1.0 ? Math.atan2(s[2], s[3]) : fin(tr.heading, refHeading);
  const confidence = clampN(0.2 + 0.1 * Math.min(tr.hits, 7) + (source === "fused" ? 0.15 : 0) - 0.45 * (staleS / ttl), 0.05, 0.98);
  const p = {
    trackId: tr.id,
    scannerTrackId: tr.scannerId,
    kind: participantKindLabel(tr.kind, heavy),
    source,
    provenance: provenanceForSource(source),
    x: s[0] + s[2] * dt,
    z: s[1] + s[3] * dt,
    vx: s[2],
    vz: s[3],
    ax: tr.ax,
    az: tr.az,
    heading,
    speed,
    width: tr.width,
    length: tr.length,
    positionStdM,
    velocityStdMps,
    confidence,
    ageS: staleS,
    lifetimeS: Math.max(0, tNow - tr.born),
    observed: staleS <= 0.25,
    isHeavyVehicle: heavy,
    heavyScore: tr.heavyScore,
    relForwardM: 0,
    relRightM: 0,
    ttcS: 6,
  };
  return finalizeParticipant(p, ego);
}

function buildOracleParticipants(world, ego, refHeading) {
  // OFFLINE ORACLE ONLY — the single place that reads the simulator actor list.
  const src = Array.isArray(world.actors) ? world.actors : [];
  const out = [];
  let nextId = 1;
  for (let i = 0; i < src.length; i++) {
    const a = src[i];
    if (!a || a === world.player || !isNum(a.x) || !isNum(a.z)) continue;
    if (Math.abs(a.x - ego.x) > 95 || Math.abs(a.z - ego.z) > 95) continue;
    const ped = a.type === "pedestrian";
    const h = fin(a.heading, refHeading);
    const spd = fin(a.speed, 0);
    const vx = isNum(a.vx) ? a.vx : Math.sin(h) * spd;
    const vz = isNum(a.vz) ? a.vz : Math.cos(h) * spd;
    const length = ped ? 0.7 : fin(a.length, MODEL_CONSTANTS.defaultVehicleLengthM);
    const width = ped ? 0.7 : fin(a.width, MODEL_CONSTANTS.defaultVehicleWidthM);
    const heavy = !ped && (Boolean(a.isHazardousTanker) || a.subKind === "petroleum-tanker" || length >= MODEL_CONSTANTS.heavyLengthThresholdM);
    const kind = ped ? "pedestrian" : a.pursuitRole === "police" ? "police" : "vehicle";
    const p = {
      trackId: nextId++,
      scannerTrackId: -1,
      kind: participantKindLabel(kind, heavy),
      source: "oracle",
      provenance: OBSERVATION_PROVENANCE.GROUND_TRUTH_ORACLE,
      x: a.x, z: a.z, vx, vz,
      ax: 0, az: 0,
      heading: Math.hypot(vx, vz) > 1 ? Math.atan2(vx, vz) : h,
      speed: Math.hypot(vx, vz),
      width, length,
      positionStdM: 0.02,
      velocityStdMps: 0.05,
      confidence: 1,
      ageS: 0,
      lifetimeS: 1,
      observed: true,
      isHeavyVehicle: heavy,
      heavyScore: heavy ? 1 : 0,
      relForwardM: 0, relRightM: 0, ttcS: 6,
      oracleId: a.id ?? null,
    };
    out.push(finalizeParticipant(p, ego));
  }
  return out;
}

function limitParticipants(list, ego) {
  if (list.length <= MODEL_CONSTANTS.maxParticipants) return list;
  list.sort((a, b) => {
    const pa = a.kind === "pedestrian" || a.isHeavyVehicle ? -1e3 : 0;
    const pb = b.kind === "pedestrian" || b.isHeavyVehicle ? -1e3 : 0;
    return Math.hypot(a.x - ego.x, a.z - ego.z) + pa - (Math.hypot(b.x - ego.x, b.z - ego.z) + pb);
  });
  list.length = MODEL_CONSTANTS.maxParticipants;
  return list;
}

// ----------------------------------------------------------------------------------------------
// Occlusion shadow zones (blind cones behind large foreground blockers)
// ----------------------------------------------------------------------------------------------

function boxCornersEgo(b, ego, c, s, out) {
  const h = b.heading ?? 0;
  const bs = Math.sin(h), bc = Math.cos(h);
  const hw = b.width * 0.5, hl = b.length * 0.5;
  let k = 0;
  for (let i = 0; i < 4; i++) {
    const sr = i === 0 || i === 3 ? -1 : 1;
    const sf = i < 2 ? -1 : 1;
    const wx = b.x + bc * hw * sr + bs * hl * sf;
    const wz = b.z - bs * hw * sr + bc * hl * sf;
    const dx = wx - ego.x, dz = wz - ego.z;
    out[k++] = dx * c - dz * s;
    out[k++] = dx * s + dz * c;
  }
  return out;
}

function stoppingSpeedForDistance(distM, decelMps2, reactionS) {
  const a = Math.max(1.5, decelMps2);
  const d = Math.max(0.3, distM);
  return -a * reactionS + Math.sqrt((a * reactionS) ** 2 + 2 * a * d);
}

const _occCorners = new Float64Array(8);

function buildOcclusionZones(ego, participants, statics) {
  const zones = [];
  const c = Math.cos(ego.heading), s = Math.sin(ego.heading);
  const corners = _occCorners;
  const halfPath = ego.width * 0.5 + 0.3;
  const decel = Math.max(2.5, 0.85 * ego.maxBrakeMps2);

  const consider = (b, key) => {
    boxCornersEgo(b, ego, c, s, corners);
    let minB = Infinity, maxB = -Infinity, near = Infinity, far = 0, anyAhead = false;
    let minAbsRight = Infinity, minRight = Infinity, maxRight = -Infinity;
    for (let i = 0; i < 4; i++) {
      const r = corners[i * 2], f = corners[i * 2 + 1];
      minRight = Math.min(minRight, r);
      maxRight = Math.max(maxRight, r);
      if (f < 0.3) continue;
      anyAhead = true;
      const bearing = Math.atan2(r, f);
      const range = Math.hypot(r, f);
      if (bearing < minB) minB = bearing;
      if (bearing > maxB) maxB = bearing;
      if (range < near) near = range;
      if (range > far) far = range;
      minAbsRight = Math.min(minAbsRight, Math.abs(r));
    }
    if (!anyAhead || near < 2.5 || near > 36) return;
    const span = maxB - minB;
    if (!(span > 0.03)) return;
    const straddles = minRight <= halfPath && maxRight >= -halfPath;
    const distToPath = straddles ? 0 : Math.max(0, minAbsRight - halfPath);
    if (distToPath > 7.5) return;
    const dxc = b.x - ego.x, dzc = b.z - ego.z;
    const centerRight = dxc * c - dzc * s;
    const centerFwd = dxc * s + dzc * c;
    if (centerFwd < 0.5) return;

    const stationary = b.speed < 1.2;
    const adj = sat01(1 - distToPath / 6);
    const spanM = span * near;
    const size = Math.min(1.2, (0.5 + 0.5 * sat01(spanM / 5)) * (b.heavy ? 1.2 : 1));
    const base = b.kind === "static" ? 0.10 : stationary ? 0.38 + (b.heavy ? 0.20 : 0) : 0.04 + (b.heavy ? 0.04 : 0);
    const rangeF = clampN(1.15 - near / 60, 0.35, 1);
    const prob = clampN(base * (0.55 + 0.45 * adj) * (0.6 + 0.4 * size) * rangeF, 0, 0.92);
    if (prob < 0.03) return;
    const sides = straddles ? [1, -1] : [Math.sign(centerRight) || 1];
    for (let si = 0; si < sides.length; si++) {
      const side = sides[si];
      let ar = 0, af = -Infinity, bestScore = Infinity;
      for (let i = 0; i < 4; i++) {
        const r = corners[i * 2], f = corners[i * 2 + 1];
        if (f < 0.5) continue;
        if (straddles && Math.sign(r || side) !== side) continue;
        const score = straddles ? -f * 10 + Math.abs(r) : Math.abs(r) * 10 - f;
        if (score < bestScore) {
          bestScore = score;
          ar = r;
          af = f;
        }
      }
      if (!isNum(af) || af === -Infinity) continue;
      const anchorRight = ar - side * 0.25;
      const anchorFwd = af + 0.5;
      const dir = { x: -side * c, z: side * s };
      zones.push({
        id: `occ-${key}-${side > 0 ? "L" : "R"}`,
        blockerTrackId: b.trackId ?? -1,
        blockerKind: b.kind,
        heavy: Boolean(b.heavy),
        angleCenterRad: 0.5 * (minB + maxB),
        angleSpanRad: span,
        startRangeM: near,
        endRangeM: far,
        lateralSide: straddles && Math.abs(centerRight) < halfPath * 0.5 ? side : Math.sign(centerRight) || side,
        lateralOffsetM: centerRight,
        distanceToPathM: distToPath,
        anchorRightM: anchorRight,
        anchorForwardM: anchorFwd,
        anchorX: ego.x + anchorRight * c + anchorFwd * s,
        anchorZ: ego.z - anchorRight * s + anchorFwd * c,
        entryDirX: dir.x,
        entryDirZ: dir.z,
        phantomKind: stationary ? "pedestrian" : "vehicle",
        phantomSpeedMps: stationary ? 1.5 : 4.0,
        phantomEntryProb: prob,
        conservativeSpeedMps: stoppingSpeedForDistance(anchorFwd - ego.length * 0.5 - 1.15, decel, MODEL_CONSTANTS.occlusionContingencyReactionS),
        straddlesPath: straddles,
      });
    }
  };

  for (let i = 0; i < participants.length; i++) {
    const p = participants[i];
    if (p.kind === "pedestrian") continue;
    consider({ kind: p.kind, x: p.x, z: p.z, heading: p.heading, width: p.width, length: p.length, speed: p.speed, heavy: p.isHeavyVehicle, trackId: p.trackId }, `t${p.trackId}`);
  }
  for (let i = 0; i < statics.length; i++) {
    const st = statics[i];
    const big = Math.max(st.width, st.length);
    if (big > 10 || big < 1.2) continue;
    const sdx = st.x - ego.x, sdz = st.z - ego.z;
    if (sdx * sdx + sdz * sdz > 1600) continue;
    consider({ kind: "static", x: st.x, z: st.z, heading: st.heading, width: st.width, length: st.length, speed: 0, heavy: false, trackId: -1 }, `s${i}`);
  }
  zones.sort((a, b) => b.phantomEntryProb / (1 + b.startRangeM / 25) - a.phantomEntryProb / (1 + a.startRangeM / 25));
  if (zones.length > 6) zones.length = 6;
  return zones;
}

function zoneShadowFor(zones, centerRad, halfSpan, rear) {
  if (rear) return 0;
  let best = 0;
  const lo = centerRad - halfSpan, hi = centerRad + halfSpan;
  for (let i = 0; i < zones.length; i++) {
    const z = zones[i];
    const zlo = z.angleCenterRad - z.angleSpanRad * 0.5 - 0.04;
    const zhi = z.angleCenterRad + z.angleSpanRad * 0.5 + 0.04;
    const overlap = Math.min(hi, zhi) - Math.max(lo, zlo);
    if (overlap <= 0) continue;
    const frac = overlap / Math.max(1e-6, Math.min(hi - lo, zhi - zlo));
    best = Math.max(best, sat01(frac) * z.phantomEntryProb);
  }
  return best;
}

// ----------------------------------------------------------------------------------------------
// Corridors
// ----------------------------------------------------------------------------------------------

const RAY_KIND_SEVERITY = Object.freeze({ pedestrian: 4, police: 3, static: 2, vehicle: 1, none: 0 });

const CORRIDOR_RAY_INDICES = Object.freeze(
  DECISION_CORRIDOR_DEFS.map((def) => {
    const centerRad = (def.centerDeg * Math.PI) / 180;
    const halfSpan = (def.halfSpanDeg * Math.PI) / 180;
    const idxs = [];
    for (let i = 0; i < PURSUIT_SCAN_RAYS; i++) {
      const bearing = wrapPi(i * RAY_STEP_RAD);
      if (Math.abs(angleDelta(bearing, centerRad)) <= halfSpan + 1e-6) idxs.push(i);
    }
    return Int32Array.from(idxs);
  }),
);

function rayIsDropped(r) {
  return !r || !isNum(r.rangeM) || r.kind === "dropout" || r.valid === false;
}

function buildCorridors(c, zones) {
  const { ego, road, participants } = c;
  const rays = c.rays ?? [];
  const usePrecomputedRays = rays.length === PURSUIT_SCAN_RAYS;
  const halfL = ego.length * 0.5;
  const halfW = ego.width * 0.5;
  const sh = Math.sin(ego.heading);
  const ch = Math.cos(ego.heading);
  const evx = sh * ego.speed;
  const evz = ch * ego.speed;

  let centerLead = null;
  for (let k = 0; k < participants.length; k++) {
    const p = participants[k];
    if (p.kind === "pedestrian" || p.confidence < 0.15 || p.relForwardM <= 0) continue;
    if (Math.abs(p.relRightM) <= halfW + p.width * 0.5 + 0.55) {
      if (!centerLead || p.relForwardM < centerLead.relForwardM) centerLead = p;
    }
  }
  const centerLeadSpeedAlong = centerLead ? centerLead.vx * sh + centerLead.vz * ch : null;
  const centerLeadAccelAlong = centerLead
    ? isNum(centerLead.accelAlong)
      ? centerLead.accelAlong
      : fin(centerLead.ax) * sh + fin(centerLead.az) * ch
    : 0;

  const out = [];
  for (let d = 0; d < DECISION_CORRIDOR_DEFS.length; d++) {
    const def = DECISION_CORRIDOR_DEFS[d];
    const centerRad = (def.centerDeg * Math.PI) / 180;
    const halfSpan = (def.halfSpanDeg * Math.PI) / 180;
    const forward = def.group === "forward";
    let free = PURSUIT_SCAN_RANGE_M;
    let blocker = "none";
    let inWindow = 0;
    let dropped = 0;
    let rayHit = false;
    if (usePrecomputedRays) {
      const rayIdxs = CORRIDOR_RAY_INDICES[d];
      inWindow = rayIdxs.length;
      for (let m = 0; m < inWindow; m++) {
        const r = rays[rayIdxs[m]];
        if (rayIsDropped(r)) {
          dropped++;
          continue;
        }
        const kind = RANGE_RAY_KINDS[r.kind] ?? "none";
        const net = Math.max(0, r.rangeM - halfL * 0.85);
        if (kind !== "none") rayHit = true;
        const sev = RAY_KIND_SEVERITY[kind] ?? 0;
        const curSev = RAY_KIND_SEVERITY[blocker] ?? 0;
        if (net < free - 0.15 || (Math.abs(net - free) <= 0.15 && (sev > curSev || (sev === curSev && net < free)))) {
          free = net;
          blocker = kind;
        }
      }
    } else {
      for (let i = 0; i < rays.length; i++) {
        const bearing = wrapPi(i * RAY_STEP_RAD);
        if (Math.abs(angleDelta(bearing, centerRad)) > halfSpan + 1e-6) continue;
        inWindow++;
        const r = rays[i];
        if (rayIsDropped(r)) {
          dropped++;
          continue;
        }
        const kind = RANGE_RAY_KINDS[r.kind] ?? "none";
        const net = Math.max(0, r.rangeM - halfL * 0.85);
        if (kind !== "none") rayHit = true;
        const sev = RAY_KIND_SEVERITY[kind] ?? 0;
        const curSev = RAY_KIND_SEVERITY[blocker] ?? 0;
        if (net < free - 0.15 || (Math.abs(net - free) <= 0.15 && (sev > curSev || (sev === curSev && net < free)))) {
          free = net;
          blocker = kind;
        }
      }
    }
    if (def.centerDeg === 0 && !rayHit && c.longRange && Array.isArray(c.longRange.beams)) {
      let longMin = PURSUIT_LONG_RANGE_M;
      let longKind = "none";
      for (let i = 0; i < c.longRange.beams.length; i++) {
        const b = c.longRange.beams[i];
        if (!b || b.kind === "none" || !isNum(b.rangeM)) continue;
        if (b.rangeM < longMin) {
          longMin = b.rangeM;
          longKind = RANGE_RAY_KINDS[b.kind] ?? "vehicle";
        }
      }
      if (longKind !== "none") {
        free = Math.max(free, Math.max(0, longMin - halfL * 0.85));
        blocker = longKind;
      } else {
        free = Math.max(free, PURSUIT_LONG_RANGE_M - halfL * 0.85);
      }
    }
    const unknown = inWindow > 0 && dropped / inWindow > 0.5;
    if (unknown) {
      free = Math.min(free, 12);
      blocker = "unknown";
    }

    // Participants refine the window with pedestrians (fine rays), camera-only objects, and flank trains.
    let closingTtc = 6;
    let entryRisk = 0;
    let flankOccupied = false;
    for (let k = 0; k < participants.length; k++) {
      const p = participants[k];
      const ped = p.kind === "pedestrian";
      if (!ped && p.confidence >= 0.15) {
        const rr = p.relRightM, rf = p.relForwardM;
        const inLeftFlank = (def.id === "SLIGHT_LEFT" || def.id === "MID_LEFT") && rr > 1.3 && rr < 4.6;
        const inRightFlank = (def.id === "SLIGHT_RIGHT" || def.id === "MID_RIGHT") && rr < -1.3 && rr > -4.6;
        if ((inLeftFlank || inRightFlank) && rf > -4.5 && rf < Math.max(14, ego.speed * 0.85)) {
          entryRisk = Math.max(entryRisk, 0.88);
          if (Math.abs(rf) < (ego.length + p.length) * 0.5 + 3.2) {
            flankOccupied = true;
          }
        }
      }
      const range = Math.hypot(p.relRightM, p.relForwardM);
      if (range < 0.3) continue;
      const bearing = Math.atan2(p.relRightM, p.relForwardM);
      const margin = Math.max(0.08, Math.atan2(p.width * 0.5, range));
      const inside = Math.abs(angleDelta(bearing, centerRad)) <= halfSpan + margin;
      if (inside) {
        const nearSurface = Math.max(0, range - (ped ? MODEL_CONSTANTS.pedestrianRadiusM : 0.5 * Math.min(p.length, 6)) - halfL * 0.85);
        if ((ped || p.source === "camera") && nearSurface < free) {
          free = nearSurface;
          blocker = participantBlockerKind(p);
        } else if (blocker === "vehicle" && p.isHeavyVehicle && Math.abs(nearSurface - free) <= 3.5) {
          blocker = "heavy-tanker";
        }
        const relVx = p.vx - evx, relVz = p.vz - evz;
        const closing = -((p.x - ego.x) * relVx + (p.z - ego.z) * relVz) / range;
        if (closing > 0.1) {
          const ttc = Math.max(0.05, Math.max(0, range - halfL * 0.85 - 0.5 * Math.min(p.length, 6)) / closing);
          if (ttc < closingTtc) closingTtc = ttc;
        }
      } else if (range <= 45 && p.confidence >= 0.15) {
        // Will the participant's constant-velocity bearing enter this window within 2.4 s?
        for (let t = 0.4; t <= 2.4; t += 0.4) {
          const rx = p.x + p.vx * t - (ego.x + evx * t);
          const rz = p.z + p.vz * t - (ego.z + evz * t);
          const rr = rx * ch - rz * sh;
          const rf = rx * sh + rz * ch;
          if (rf < 0.5 && forward) continue;
          const b = Math.atan2(rr, rf);
          if (Math.abs(angleDelta(b, centerRad)) <= halfSpan + 0.05) {
            entryRisk = Math.max(entryRisk, sat01(1 - t / 2.4) * Math.min(1, 0.4 + p.confidence));
            break;
          }
        }
      }
    }
    if (forward && (blocker === "static" || blocker === "curb") && ego.speed > 0.5) {
      const closing = ego.speed * Math.max(0.2, Math.cos(centerRad));
      closingTtc = Math.min(closingTtc, free / closing);
    }

    let curbLimited = false;
    if (forward && road.known && road.onRoad && Math.abs(def.centerDeg) >= 9) {
      const sinAbs = Math.max(0.16, Math.abs(Math.sin(centerRad)));
      const sideMargin = def.centerDeg > 0 ? road.leftMarginM : road.rightMarginM;
      const reach = Math.max(0, (sideMargin + 0.35) / sinAbs);
      if (reach < free) {
        free = reach;
        curbLimited = true;
        if (reach < 5.5) blocker = "curb";
      }
    }

    const shadow = zoneShadowFor(zones, centerRad, halfSpan, !forward);
    entryRisk = Math.max(entryRisk, 0.5 * shadow);
    let minPass = forward ? Math.max(6.2, halfW * 3.1) : 4.2;
    if (
      def.id === "CENTER" &&
      (blocker === "vehicle" || blocker === "heavy-tanker" || blocker === "police" || blocker === "static" || Boolean(c.longCenterThreat))
    ) {
      const normalHeadwayFollow =
        !c.longCenterThreat &&
        blocker !== "static" &&
        centerLead !== null &&
        centerLeadSpeedAlong >= ego.speed - 2.0 &&
        centerLeadAccelAlong >= -1.5 &&
        Math.abs(centerLead.relForwardM - (ego.length + centerLead.length) * 0.5 - free) <= 6.5;
      if (!normalHeadwayFollow) {
        const hsLongActive =
          ego.speed > 23.5 &&
          (Boolean(c.longCenterThreat) ||
            (centerLead !== null && centerLead.relForwardM > 45 && centerLeadSpeedAlong < ego.speed - 7.5));
        if (hsLongActive) {
          const egoStopNeedM =
            (ego.speed * ego.speed) / (2 * Math.max(2.5, ego.maxBrakeMps2 * 0.88)) + 0.45 * ego.speed + 3.5;
          minPass = Math.max(minPass, Math.min(96, egoStopNeedM));
          if (c.longCenterThreat) {
            free = Math.min(free, Math.max(0, c.longCenterThreat.curLongMinM - halfL * 0.85));
            closingTtc = Math.min(closingTtc, c.longCenterThreat.longTtc);
          }
        } else {
          const stopThresh = Math.min(
            PURSUIT_SCAN_RANGE_M - 3.5,
            Math.max(14, (ego.speed * ego.speed) / (2 * Math.max(2.8, ego.maxBrakeMps2)) + 3.0),
          );
          minPass = Math.max(minPass, stopThresh);
        }
      }
    }
    closingTtc = Math.min(6, closingTtc);
    const passable =
      !unknown &&
      !flankOccupied &&
      free >= minPass &&
      !(blocker === "pedestrian" && free < 11.5) &&
      closingTtc >= 1.05 &&
      shadow < 0.6;
    out.push({
      id: def.id,
      group: def.group,
      centerDeg: def.centerDeg,
      steerHint: def.steerHint,
      freeDistanceM: free,
      closingTtcS: closingTtc,
      blockerKind: blocker,
      entryRisk: sat01(entryRisk),
      occlusionShadow: sat01(shadow),
      passable,
      curbLimited,
      observed: !unknown,
      clearConfidence: sat01(1 - 0.5 * entryRisk - 0.5 * shadow),
    });
  }
  return out;
}

function participantBlockerKind(p) {
  if (p.kind === "pedestrian") return "pedestrian";
  if (p.kind === "police") return "police";
  if (p.kind === "heavy-tanker") return "heavy-tanker";
  return "vehicle";
}

// ----------------------------------------------------------------------------------------------
// Hazards
// ----------------------------------------------------------------------------------------------

function simulateBrakeRearGap(gapM, egoSpeed, egoBrake, rearSpeed, rearBrake, reactionS) {
  let ev = Math.max(0, egoSpeed), rv = Math.max(0, rearSpeed);
  let gap = gapM;
  let min = gap;
  const dt = 0.05;
  for (let t = 0; t < 6; t += dt) {
    const ev1 = Math.max(0, ev - egoBrake * dt);
    const rv1 = t >= reactionS ? Math.max(0, rv - rearBrake * dt) : rv;
    gap += ((ev + ev1) * 0.5 - (rv + rv1) * 0.5) * dt;
    ev = ev1;
    rv = rv1;
    if (gap < min) min = gap;
    if (ev <= 0 && rv <= 0) break;
  }
  return min;
}

const ttcInv = (ttc) => sat01((1 / Math.max(ttc, 0.25) - 1 / 6) / (2 - 1 / 6));

function buildHazards(c, corridors, zones) {
  const { ego, road, participants, humanIntent } = c;
  const byId = Object.create(null);
  for (let i = 0; i < corridors.length; i++) byId[corridors[i].id] = corridors[i];
  const halfW = ego.width * 0.5;
  const halfL = ego.length * 0.5;
  const ch = Math.cos(ego.heading), sh = Math.sin(ego.heading);
  const cRef = Math.cos(road.referenceHeading), sRef = Math.sin(road.referenceHeading);

  let frontTtc = 6, linearFrontTtc = 6, rearTtc = 6, leftTtc = 6, rightTtc = 6;
  let frontLead = null;
  let nearestInLaneLead = null;
  let vruMinDist = PURSUIT_SCAN_RANGE_M, vruUrgency = 0, vruSide = 0, vruInPath = false;
  let heavyMinGap = Infinity, heavyProx = 0;
  let rearClear = Math.min(byId.REAR_LEFT.freeDistanceM, byId.REAR_CENTER.freeDistanceM, byId.REAR_RIGHT.freeDistanceM);
  let rearClosingSpeed = 0, rearClosingTtc = 6, rearBrakeMinGap = 99, rearLaneGap = byId.REAR_CENTER.freeDistanceM, rearLaneClosing = 0;
  let cutInThreat = false, cutInTtc = 6, cutInSide = 0;
  let policeVisible = 0, nearestPolice = PURSUIT_SCAN_RANGE_M, policeL = 0, policeR = 0;
  let followerHeavy = false;

  const egoBox = { x: ego.x, z: ego.z, heading: ego.heading, width: ego.width, length: ego.length };
  for (let i = 0; i < participants.length; i++) {
    const p = participants[i];
    const rr = p.relRightM, rf = p.relForwardM;
    const ped = p.kind === "pedestrian";
    const vR = p.vx * ch - p.vz * sh; // participant velocity along the ego right axis
    const vF = p.vx * sh + p.vz * ch; // participant velocity along ego forward
    const dist = Math.hypot(rr, rf);
    const gapBox = ped
      ? pedestrianGapM(egoBox, { x: p.x, z: p.z, radius: MODEL_CONSTANTS.pedestrianRadiusM })
      : obbSeparationGapM(egoBox, p);
    const gapPos = Math.max(0, gapBox);

    if (p.kind === "police") {
      policeVisible++;
      if (dist < nearestPolice) nearestPolice = dist;
      const threat = 1 - Math.min(dist, PURSUIT_SCAN_RANGE_M) / PURSUIT_SCAN_RANGE_M;
      if (rr > 0) policeL = Math.max(policeL, threat);
      else if (rr < 0) policeR = Math.max(policeR, threat);
      else {
        policeL = Math.max(policeL, threat);
        policeR = Math.max(policeR, threat);
      }
    }
    if (p.isHeavyVehicle) {
      heavyMinGap = Math.min(heavyMinGap, gapPos);
      heavyProx = Math.max(heavyProx, sat01(1 - gapPos / 40));
    }

    if (ped) {
      if (gapPos < vruMinDist) vruMinDist = gapPos;
      const entersPath = Math.abs(rr) <= halfW + 2.6 || Math.abs(rr + vR * 1.4) <= halfW + 2.2 || (rr * (rr + vR * 1.4) <= 0 && rf > -0.5 && rf < 24);
      if (rf > -0.8 && rf < 25 && entersPath) {
        vruInPath = true;
        const egoTtc = ego.speed > 0.4 ? Math.max(0.05, rf - halfL) / ego.speed : 6;
        const ttc = Math.min(p.ttcS, egoTtc);
        vruUrgency = Math.max(vruUrgency, sat01(1 - Math.min(gapPos / 22, ttc / 3.5)));
        if (Math.abs(rr) > 1e-9) vruSide += Math.sign(rr) / Math.max(1, gapPos);
      }
      continue;
    }

    // Vehicles: directional TTC, quadratic/stopping-deficit TTC, lateral bands, cut-in intent, rear threat
    const inLane = Math.abs(rr) <= halfW + p.width * 0.5 + 0.45;
    const inDirectPath = Math.abs(rr) <= halfW + p.width * 0.5 + 0.12;
    const accelAlong = isNum(p.accelAlong) ? p.accelAlong : fin(p.ax) * sh + fin(p.az) * ch;
    if (rf > 0) {
      if (inLane) {
        const cvGap = Math.max(0, rf - (ego.length + p.length) * 0.5);
        const cvClose = ego.speed - vF;
        const cvTtc = cvGap <= 0.05 ? 0 : cvClose > 1e-3 ? Math.min(6, cvGap / cvClose) : 6;
        if (cvTtc < linearFrontTtc) linearFrontTtc = cvTtc;
      }
      if (p.ttcS < frontTtc) {
        frontTtc = p.ttcS;
        frontLead = p;
      }
      if (inDirectPath) {
        if (!nearestInLaneLead || rf < nearestInLaneLead.relForwardM) {
          nearestInLaneLead = p;
        }
        const leadSpeedAlong = vF;
        const peacefulFollow = leadSpeedAlong >= ego.speed - 2.0 && accelAlong >= -1.5;
        if (!peacefulFollow && (accelAlong < -1.0 || leadSpeedAlong < ego.speed - 2.5)) {
          const fwdGap = Math.max(0, rf - (ego.length + p.length) * 0.5);
          const aRel = Math.max(0, fin(ego.accelMps2) - accelAlong);
          const vRel = Math.max(0, ego.speed - leadSpeedAlong);
          const quadTtc =
            fwdGap <= 0.05
              ? 0
              : aRel > 1e-4
                ? (-vRel + Math.sqrt(vRel * vRel + 2 * aRel * fwdGap)) / aRel
                : vRel > 1e-3
                  ? fwdGap / vRel
                  : 6;
          if (quadTtc < frontTtc) {
            frontTtc = quadTtc;
            frontLead = p;
          }
          const leadStopDist = (Math.max(0, leadSpeedAlong) ** 2) / (2 * 7.2);
          const egoStopDist =
            (Math.max(0, ego.speed) ** 2) / (2 * Math.max(2.5, ego.maxBrakeMps2 * 0.90)) + ego.speed * 0.28;
          if (leadSpeedAlong < ego.speed - 2.5 && fwdGap + leadStopDist < egoStopDist) {
            const deficitTtc = clampN(
              0.85 + (1.05 * (fwdGap + leadStopDist)) / Math.max(6, egoStopDist),
              0.55,
              1.85,
            );
            if (deficitTtc < frontTtc) {
              frontTtc = deficitTtc;
              frontLead = p;
            }
          }
        }
      }
    } else if (rf < -0.3 * (ego.length + p.length) * 0.5 && p.ttcS < rearTtc) {
      rearTtc = p.ttcS;
    }

    const longGap = Math.abs(rf) - (ego.length + p.length) * 0.5;
    const bandLo = halfW + 0.2, bandHi = halfW + 0.2 + 4.4;
    if (Math.abs(rr) >= bandLo && Math.abs(rr) <= bandHi) {
      let sideTtc = 6;
      if (longGap <= 0.8) sideTtc = 0;
      else if (rf > 0 && ego.speed - vF > 0.2) sideTtc = longGap / (ego.speed - vF);
      else if (rf < 0 && vF - ego.speed > 0.2) sideTtc = longGap / (vF - ego.speed);
      if (rr > 0) leftTtc = Math.min(leftTtc, sideTtc);
      else rightTtc = Math.min(rightTtc, sideTtc);
    }

    // Cut-in intent is lane-relative when a lane frame exists so ego heading drift does not trigger false cut-ins.
    const rrRef = (p.x - ego.x) * cRef - (p.z - ego.z) * sRef;
    const vLatRef = p.vx * cRef - p.vz * sRef;
    const latOff = road.hasLaneFrame ? rrRef : rr;
    const latVel = road.hasLaneFrame ? vLatRef : vR;
    if (
      p.confidence >= 0.2 &&
      p.velocityStdMps <= 4.5 &&
      !(rf < -2.0 && vF <= ego.speed + 0.8) &&
      Math.abs(latOff) > halfW &&
      Math.abs(latOff) < halfW + 4.5 &&
      latOff * latVel < 0 &&
      Math.abs(latVel) >= 0.75
    ) {
      const tLat = Math.max(0, (Math.abs(latOff) - halfW - p.width * 0.5 - 0.25) / Math.abs(latVel));
      if (tLat <= 1.75) {
        const rfAtEntry = rf + (vF - ego.speed) * tLat + 0.5 * accelAlong * tLat * tLat;
        const rearEntryLim = (ego.length + p.length) * 0.5 + (rf >= -2.0 ? 4.2 : 0.8);
        const nearEntryLim = (ego.length + p.length) * 0.5 + 4.2;
        const fwdEntryLim = (ego.length + p.length) * 0.5 + Math.max(4.2, ego.speed * 0.95);
        if (rfAtEntry >= -rearEntryLim && rfAtEntry <= fwdEntryLim) {
          const entryCutTtc = Math.max(0.30, tLat + 0.20);
          const sideSign = Math.abs(latOff) > 1e-9 ? Math.sign(latOff) : 0;
          cutInThreat = true;
          if (entryCutTtc < cutInTtc) {
            cutInTtc = entryCutTtc;
            cutInSide = sideSign;
          } else if (cutInSide === 0) {
            cutInSide = sideSign;
          }
          const extraLongTtc = Math.max(0, rfAtEntry - nearEntryLim) / Math.max(8, ego.speed);
          const cutFrontTtc = Math.max(0.65, tLat + 0.45 + extraLongTtc);
          if (cutFrontTtc < frontTtc) {
            frontTtc = cutFrontTtc;
            if (!frontLead || rf > -2.0) frontLead = p;
          }
        }
      }
    }
    if (rf > 0.5 && rf < 24 && Math.abs(rr) <= halfW + 4.8 && p.confidence >= 0.2) {
      const movingInward = Math.abs(vLatRef) >= 0.85 && Math.abs(vLatRef) > 0.8 * p.velocityStdMps && rrRef * vLatRef < -0.45;
      if (movingInward) {
        const latTtc = Math.max(0.1, (Math.abs(rrRef) - halfW - p.width * 0.5) / Math.abs(vLatRef));
        const combined = Math.min(latTtc, p.ttcS);
        if (combined <= 3 && combined < cutInTtc) {
          cutInThreat = true;
          cutInTtc = combined;
          cutInSide = Math.abs(rr) > 1e-9 ? Math.sign(rr) : 0;
        }
      }
    }

    if (rf < 0.2 && rf > -26 && Math.abs(rr) <= halfW + 2.8) {
      const rearGap = Math.max(0.05, -rf - (ego.length + p.length) * 0.5 + 0.0);
      if (rearGap < rearClear) rearClear = rearGap;
      const closing = vF - ego.speed;
      if (closing > 0.25) {
        if (closing > rearClosingSpeed) rearClosingSpeed = closing;
        const rTtc = rearGap / closing;
        if (rTtc < rearClosingTtc) rearClosingTtc = rTtc;
      }
      if (inLane) {
        if (rearGap < rearLaneGap) rearLaneGap = rearGap;
        if (closing > rearLaneClosing) rearLaneClosing = closing;
        if (ego.speed > 2) {
          const heavyFollower = p.isHeavyVehicle;
          const net = simulateBrakeRearGap(
            rearGap, ego.speed, ego.maxBrakeMps2, Math.max(0, p.speed),
            heavyFollower ? MODEL_CONSTANTS.followerBrakeHeavyMps2 : MODEL_CONSTANTS.followerBrakeCarMps2,
            MODEL_CONSTANTS.perceptionReactionS,
          );
          if (net < rearBrakeMinGap) {
            rearBrakeMinGap = net;
            followerHeavy = heavyFollower;
          }
        }
      }
    }
  }

  const forwardCorr = corridors.filter((x) => x.group === "forward");
  const passableForward = forwardCorr.filter((x) => x.passable);
  const egoStopNeedM =
    (ego.speed * ego.speed) / (2 * Math.max(2.5, ego.maxBrakeMps2 * 0.88)) + ego.speed * 0.45 + 3.5;
  const inLaneLeadAlong = nearestInLaneLead ? nearestInLaneLead.vx * sh + nearestInLaneLead.vz * ch : null;
  const inLaneLeadAccel = nearestInLaneLead
    ? isNum(nearestInLaneLead.accelAlong)
      ? nearestInLaneLead.accelAlong
      : fin(nearestInLaneLead.ax) * sh + fin(nearestInLaneLead.az) * ch
    : 0;
  const hsLongActive =
    ego.speed > 23.5 &&
    (Boolean(c.longCenterThreat) ||
      (nearestInLaneLead !== null && nearestInLaneLead.relForwardM > 45 && inLaneLeadAlong < ego.speed - 7.5));
  const dynamicSafeCenter = hsLongActive
    ? clampN(Math.max(15.5, egoStopNeedM), 15.5, Math.min(96, Math.max(PURSUIT_SCAN_RANGE_M - 1.5, egoStopNeedM)))
    : clampN(Math.max(15.5, egoStopNeedM), 15.5, PURSUIT_SCAN_RANGE_M - 1.5);
  if (c.longCenterThreat) {
    frontTtc = Math.min(frontTtc, c.longCenterThreat.longTtc, c.longCenterThreat.longDeficitTtc);
    linearFrontTtc = Math.min(linearFrontTtc, c.longCenterThreat.longTtc);
  }
  const peacefulCenterFollow =
    !c.longCenterThreat &&
    nearestInLaneLead !== null &&
    (byId.CENTER.blockerKind === "vehicle" ||
      byId.CENTER.blockerKind === "heavy-tanker" ||
      byId.CENTER.blockerKind === "police") &&
    inLaneLeadAlong >= ego.speed - 2.0 &&
    inLaneLeadAccel >= -1.5 &&
    byId.CENTER.freeDistanceM >= Math.max(14, ego.speed * 0.90) &&
    Math.abs(nearestInLaneLead.relForwardM - (ego.length + nearestInLaneLead.length) * 0.5 - byId.CENTER.freeDistanceM) <= 6.5;
  const centerBlocked =
    !byId.CENTER.passable || (!peacefulCenterFollow && byId.CENTER.freeDistanceM < dynamicSafeCenter);
  const allForwardSealed = passableForward.length === 0 && forwardCorr.every((x) => x.freeDistanceM < 6.8);
  const forbidReverse = rearClear < 2.2 || rearClosingSpeed > 2.2 || rearClosingTtc <= 2.6;
  const leftEscapePassable = (byId.SLIGHT_LEFT.passable || byId.MID_LEFT.passable || byId.HARD_LEFT.passable) && byId.REAR_LEFT.freeDistanceM >= 6.5 && byId.REAR_LEFT.passable !== false;
  const rightEscapePassable = (byId.SLIGHT_RIGHT.passable || byId.MID_RIGHT.passable || byId.HARD_RIGHT.passable) && byId.REAR_RIGHT.freeDistanceM >= 6.5 && byId.REAR_RIGHT.passable !== false;
  const leftEscapeFree = Math.max(byId.SLIGHT_LEFT.freeDistanceM, byId.MID_LEFT.freeDistanceM);
  const rightEscapeFree = Math.max(byId.SLIGHT_RIGHT.freeDistanceM, byId.MID_RIGHT.freeDistanceM);
  const hasLateralEscape = leftEscapePassable || rightEscapePassable;
  const escapeSide =
    leftEscapePassable && !rightEscapePassable
      ? 1
      : rightEscapePassable && !leftEscapePassable
        ? -1
        : leftEscapePassable && rightEscapePassable
          ? leftEscapeFree > rightEscapeFree + 1e-6
            ? 1
            : rightEscapeFree > leftEscapeFree + 1e-6
              ? -1
              : 0
          : 0;

  const pedForcesFullStop = vruInPath && vruMinDist < 15 && !leftEscapePassable && !rightEscapePassable;
  const forbidHardBrake = ego.speed >= 10 && hasLateralEscape && !pedForcesFullStop && rearBrakeMinGap <= 0.45;

  // Human steering conflict (driver weaving into a closing / blocked corridor)
  const req = humanIntent.active ? humanIntent.steerNorm : ego.steer;
  let intended = byId.CENTER;
  if (req > 0.34) intended = byId.MID_LEFT;
  else if (req > 0.12) intended = byId.SLIGHT_LEFT;
  else if (req < -0.34) intended = byId.MID_RIGHT;
  else if (req < -0.12) intended = byId.SLIGHT_RIGHT;
  const intendedFree = Math.min(intended.freeDistanceM, Math.abs(req) <= 0.28 ? byId.CENTER.freeDistanceM : intended.freeDistanceM);
  const effectiveCenterCloseMps =
    intended === byId.CENTER && peacefulCenterFollow
      ? Math.max(0.1, ego.speed - inLaneLeadAlong)
      : ego.speed;
  const driverProjectedTtc = ego.speed > 1 ? Math.min(6, intendedFree / Math.max(0.1, effectiveCenterCloseMps)) : 6;
  const driverWeaveConflict = ego.speed >= 8.5 && (!intended.passable || driverProjectedTtc <= 1.65 || (centerBlocked && Math.abs(req) <= 0.22));
  const conflictScore = driverWeaveConflict ? clampN(1 - driverProjectedTtc / 2.2, 0.25, 1) : 0;

  // Occlusion exposure: faster than the zone's conservative speed
  let occlusionMax = 0;
  let occlusionExcess = 0;
  for (let i = 0; i < zones.length; i++) {
    const z = zones[i];
    occlusionMax = Math.max(occlusionMax, z.phantomEntryProb);
    const excess = sat01((ego.speed - z.conservativeSpeedMps) / Math.max(3, z.conservativeSpeedMps));
    occlusionExcess = Math.max(occlusionExcess, z.phantomEntryProb * excess);
  }

  if (c.cameraAlert) {
    vruInPath = true;
    vruUrgency = Math.max(vruUrgency, sat01(1 - c.cameraAlert.crossingTimeS / 3.5));
  }
  const pincerActive = policeVisible >= 2 && nearestPolice < 24 && policeL > 0.22 && policeR > 0.22;
  const curbPinched = !road.onRoad || road.leftMarginM < 1.35 || road.rightMarginM < 1.35 || Math.abs(road.headingErrorRad) > 0.28;

  const frontUrgency = sat01(1 - frontTtc / 2.0);
  const rearUrgency = sat01(1 - rearTtc / 1.4);
  const cutInUrgency = cutInThreat ? sat01(1 - cutInTtc / 3.2) : 0;
  const criticalHazardScore = sat01(Math.max(
    frontUrgency,
    0.85 * rearUrgency,
    0.95 * vruUrgency,
    allForwardSealed ? 0.8 : 0,
    0.9 * cutInUrgency,
  ));
  const emergingHazardScore = sat01(Math.max(
    0.8 * sat01(1 - frontTtc / 4.5),
    0.7 * sat01(1 - rearTtc / 3.5),
    0.75 * occlusionExcess,
    0.6 * cutInUrgency,
    0.5 * vruUrgency,
    0.5 * conflictScore,
    0.35 * c.sensor.overallUncertainty,
    0.6 * criticalHazardScore,
  ));

  if (byId.CENTER.blockerKind === "static" && ego.speed > 0.2) {
    const staticTtc = byId.CENTER.freeDistanceM / ego.speed;
    if (staticTtc < linearFrontTtc) linearFrontTtc = staticTtc;
  }

  return {
    frontTtcS: frontTtc,
    linearFrontTtcS: linearFrontTtc,
    rearTtcS: rearTtc,
    leftTtcS: leftTtc,
    rightTtcS: rightTtc,
    vruUrgency,
    vruMinDistM: vruMinDist,
    vruSideBias: clampN(vruSide, -1, 1),
    vruInPath,
    heavyVehicleProximity: heavyProx,
    heavyMinGapM: Number.isFinite(heavyMinGap) ? heavyMinGap : PURSUIT_SCAN_RANGE_M,
    forbidHardBrake,
    forbidReverse,
    allForwardSealed,
    emergingHazardScore,
    criticalHazardScore,
    rearBrakeMinGapM: Math.min(99, rearBrakeMinGap),
    rearClearM: rearClear,
    rearClosingSpeedMps: rearClosingSpeed,
    rearClosingTtcS: rearClosingTtc,
    rearLaneGapM: rearLaneGap,
    rearLaneClosingMps: rearLaneClosing,
    rearFollowerHeavy: followerHeavy,
    frontLeadSpeedAlongMps: frontLead ? frontLead.vx * sh + frontLead.vz * ch : null,
    frontLeadAccelAlongMps2: frontLead ? frontLead.ax * sh + frontLead.az * ch : 0,
    centerBlocked,
    hasLateralEscape,
    leftEscapePassable,
    rightEscapePassable,
    escapeSide,
    cutInThreat,
    cutInTtcS: cutInTtc,
    cutInSide,
    driverWeaveConflict,
    driverProjectedTtcS: driverProjectedTtc,
    policeVisibleCount: policeVisible,
    nearestPoliceDistM: nearestPolice,
    pincerActive,
    curbPinched,
    occlusionMaxProb: occlusionMax,
    occlusionSpeedExcess: occlusionExcess,
    cameraPedestrianAlert: Boolean(c.cameraAlert),
    conflictScore,
  };
}

// ----------------------------------------------------------------------------------------------
// Observation vector (48 features, EMERGENCY_OBS_FEATURE_NAMES order, all finite, [-1, 1])
// ----------------------------------------------------------------------------------------------

const OBS_INDEX = Object.freeze(Object.fromEntries(EMERGENCY_OBS_FEATURE_NAMES.map((n, i) => [n, i])));

function buildObservationVector(c, corridors, zones, hazards) {
  const { ego, road, surface, humanIntent, sensor } = c;
  const v = new Float32Array(EMERGENCY_OBS_DIM);
  const set = (name, value, lo = -1, hi = 1) => {
    v[OBS_INDEX[name]] = clampN(value, lo, hi);
  };
  const byId = Object.create(null);
  for (let i = 0; i < corridors.length; i++) byId[corridors[i].id] = corridors[i];
  const free = (id) => sat01(byId[id].freeDistanceM / PURSUIT_SCAN_RANGE_M);

  set("ego_speed_norm", ego.speed / OBS_SPEED_REF_MPS);
  set("ego_accel_norm", ego.accelMps2 / 10);
  set("ego_steer_norm", ego.steer);
  set("ego_yaw_rate_norm", ego.yawRateRadS / 0.9);
  set("ego_is_microbus", ego.isMicrobus ? 1 : 0);
  set("surface_grip_norm", surface.gripFactor);
  set("road_width_norm", road.roadWidthM / 24);
  set("road_lat_offset_norm", road.lateralOffsetM / Math.max(2, road.roadWidthM * 0.5));
  set("road_left_margin_norm", road.leftMarginM / 10);
  set("road_right_margin_norm", road.rightMarginM / 10);
  set("human_steer_norm", humanIntent.steerNorm);
  set("human_throttle_norm", humanIntent.throttle);
  set("human_brake_norm", humanIntent.brake);
  set("human_conflict_score", hazards.conflictScore);
  set("corr_hl_free", free("HARD_LEFT"));
  set("corr_ml_free", free("MID_LEFT"));
  set("corr_sl_free", free("SLIGHT_LEFT"));
  set("corr_ctr_free", free("CENTER"));
  set("corr_sr_free", free("SLIGHT_RIGHT"));
  set("corr_mr_free", free("MID_RIGHT"));
  set("corr_hr_free", free("HARD_RIGHT"));
  set("corr_rl_free", free("REAR_LEFT"));
  set("corr_rc_free", free("REAR_CENTER"));
  set("corr_rr_free", free("REAR_RIGHT"));
  set("front_ttc_inv", ttcInv(hazards.frontTtcS));
  const leadAlong = hazards.frontLeadSpeedAlongMps;
  set("front_rel_speed_norm", leadAlong === null ? 0 : (ego.speed - leadAlong) / 20);
  set("front_rel_accel_norm", leadAlong === null ? 0 : hazards.frontLeadAccelAlongMps2 / 8);
  set("rear_ttc_inv", ttcInv(hazards.rearTtcS));
  set("rear_rel_speed_norm", hazards.rearClosingSpeedMps / 20);
  set("left_lane_ttc_inv", ttcInv(hazards.leftTtcS));
  set("left_lane_entry_risk", Math.max(byId.SLIGHT_LEFT.entryRisk, byId.MID_LEFT.entryRisk, byId.HARD_LEFT.entryRisk));
  set("right_lane_ttc_inv", ttcInv(hazards.rightTtcS));
  set("right_lane_entry_risk", Math.max(byId.SLIGHT_RIGHT.entryRisk, byId.MID_RIGHT.entryRisk, byId.HARD_RIGHT.entryRisk));
  set("heavy_tanker_proximity", hazards.heavyVehicleProximity);
  set("vru_urgency", hazards.vruUrgency);
  set("vru_side_bias", hazards.vruSideBias);
  let occL = 0, occR = 0, occF = 0;
  for (let i = 0; i < zones.length; i++) {
    const z = zones[i];
    const relevance = z.phantomEntryProb * sat01(1.1 - z.startRangeM / 40);
    if (Math.abs(z.angleCenterRad) < 0.14 || z.straddlesPath) occF = Math.max(occF, relevance);
    if (z.lateralSide > 0) occL = Math.max(occL, relevance);
    else if (z.lateralSide < 0) occR = Math.max(occR, relevance);
  }
  set("occlusion_left_shadow", occL);
  set("occlusion_right_shadow", occR);
  set("occlusion_front_shadow", occF);
  set("obs_uncertainty_level", sensor.overallUncertainty);
  set("sensor_dropout_flag", sensor.dropoutActive ? 1 : 0);
  set("visibility_range_norm", sensor.visibilityRangeM / PURSUIT_SCAN_RANGE_M);
  set("all_forward_sealed_flag", hazards.allForwardSealed ? 1 : 0);
  set("forbid_hard_brake_flag", hazards.forbidHardBrake ? 1 : 0);
  set("forbid_reverse_flag", hazards.forbidReverse ? 1 : 0);
  set("active_intervention_flag", c.fsm.activeIntervention ? 1 : 0);
  set("stabilization_progress", c.fsm.stabilizationProgress);
  set("heading_error_norm", road.headingErrorRad / (Math.PI * 0.5));
  return v;
}

// ----------------------------------------------------------------------------------------------
// Assembly shared by the live estimator and the synthetic builder
// ----------------------------------------------------------------------------------------------

function assembleWorldState(c) {
  const zones = c.zonesOverride ?? buildOcclusionZones(c.ego, c.participants, c.statics);
  const corridors = buildCorridors(c, zones);
  const hazards = buildHazards(c, corridors, zones);
  const humanIntent = { ...c.humanIntent, conflictScore: hazards.conflictScore };
  const cc = { ...c, humanIntent };
  const observationVector = buildObservationVector(cc, corridors, zones, hazards);
  const oracle = c.provenance === OBSERVATION_PROVENANCE.GROUND_TRUTH_ORACLE;
  const state = {
    schema: EMERGENCY_WORLD_STATE_SCHEMA,
    version: EMERGENCY_INTELLIGENCE_VERSION,
    provenance: c.provenance,
    legalSensorOnly: !oracle,
    runtimeOracleLeakage: oracle,
    sources: c.sources,
    tick: c.tick,
    tS: c.tS,
    dtS: c.dtS,
    ego: c.ego,
    humanIntent,
    road: c.road,
    surface: c.surface,
    corridors,
    participants: c.participants,
    staticObstacles: c.statics,
    occlusionZones: zones,
    sensorHealth: c.sensor,
    hazards,
    observationVector,
    featureNames: EMERGENCY_OBS_FEATURE_NAMES,
  };
  Object.defineProperty(state, "map", {
    value: { roads: c.roads, terrain: c.terrain ?? null, statics: c.statics },
    enumerable: false,
    writable: true,
    configurable: true,
  });
  return state;
}

function readSensorConditions(world, opts) {
  const v = opts.visibilityRangeM ?? world?.visibilityRangeM ?? world?.sensorConditions?.visibilityRangeM ?? world?.weather?.visibilityM ?? PURSUIT_SCAN_RANGE_M;
  return clampN(v, 8, PURSUIT_LONG_RANGE_M);
}

function buildSensorHealth({ rays, scan, tick, visibilityRangeM, participants, cameraAvailable, scanMissing }) {
  const rayList = rays ?? [];
  let dropped = 0;
  let rangeSum = 0, rangeN = 0;
  for (let i = 0; i < rayList.length; i++) {
    const r = rayList[i];
    if (rayIsDropped(r)) {
      dropped++;
    } else if (r.kind !== "none") {
      rangeSum += r.rangeM;
      rangeN++;
    }
  }
  const droppedRayRatio = rayList.length ? dropped / rayList.length : 1;
  const scanAgeS = scan && isNum(scan.tick) ? Math.max(0, (tick - scan.tick) * STEP) : 9;
  const meanRange = rangeN ? rangeSum / rangeN : 20;
  const rangeNoiseStdM = 0.05 + 0.004 * meanRange;
  let posStd = 0;
  for (let i = 0; i < participants.length; i++) posStd += participants[i].positionStdM;
  const meanPosStd = participants.length ? posStd / participants.length : 0;
  const dropoutActive = scanMissing || droppedRayRatio > 0.08 || scanAgeS > 0.45;
  const overall = sat01(
    0.35 * sat01(droppedRayRatio * 4) +
      0.25 * sat01(1 - visibilityRangeM / PURSUIT_SCAN_RANGE_M) +
      0.25 * sat01(meanPosStd / 3) +
      0.15 * (dropoutActive ? 1 : 0),
  );
  return {
    dropoutActive,
    droppedRayRatio,
    rangeNoiseStdM,
    visibilityRangeM,
    overallUncertainty: overall,
    scanAgeS,
    cameraAvailable: Boolean(cameraAvailable),
  };
}

// ----------------------------------------------------------------------------------------------
// Synthetic ray casting (used only when no PursuitScanner frame exists, e.g. replayed estimates)
// ----------------------------------------------------------------------------------------------

function rayBoxDistance(ox, oz, dx, dz, b) {
  if (b.circle) {
    const fx = ox - b.x, fz = oz - b.z;
    const bq = fx * dx + fz * dz;
    const cq = fx * fx + fz * fz - b.radius * b.radius;
    const disc = bq * bq - cq;
    if (disc < 0) return Infinity;
    const t = -bq - Math.sqrt(disc);
    return t >= 0 ? t : cq <= 0 ? 0 : Infinity;
  }
  const hb = b.heading ?? 0;
  const bs = Math.sin(hb), bc = Math.cos(hb);
  const rx = ox - b.x, rz = oz - b.z;
  const lox = rx * bc - rz * bs, loz = rx * bs + rz * bc;
  const ldx = dx * bc - dz * bs, ldz = dx * bs + dz * bc;
  let tMin = 0, tMax = Infinity;
  const hw = b.width * 0.5, hl = b.length * 0.5;
  if (Math.abs(ldx) < 1e-12) {
    if (Math.abs(lox) > hw) return Infinity;
  } else {
    let a = (-hw - lox) / ldx, c2 = (hw - lox) / ldx;
    if (a > c2) [a, c2] = [c2, a];
    tMin = Math.max(tMin, a);
    tMax = Math.min(tMax, c2);
  }
  if (Math.abs(ldz) < 1e-12) {
    if (Math.abs(loz) > hl) return Infinity;
  } else {
    let a = (-hl - loz) / ldz, c2 = (hl - loz) / ldz;
    if (a > c2) [a, c2] = [c2, a];
    tMin = Math.max(tMin, a);
    tMax = Math.min(tMax, c2);
  }
  return tMin <= tMax ? tMin : Infinity;
}

function castSyntheticSensors(ego, participants, statics) {
  const boxes = [];
  for (let i = 0; i < participants.length; i++) {
    const p = participants[i];
    if (p.kind === "pedestrian") boxes.push({ circle: true, x: p.x, z: p.z, radius: MODEL_CONSTANTS.pedestrianRadiusM, rayKind: "pedestrian" });
    else boxes.push({ x: p.x, z: p.z, heading: p.heading, width: p.width, length: p.length, rayKind: p.kind === "police" ? "police" : "civilian" });
  }
  for (let i = 0; i < statics.length; i++) {
    const st = statics[i];
    boxes.push({ x: st.x, z: st.z, heading: st.heading, width: st.width, length: st.length, rayKind: "static" });
  }
  const c = Math.cos(ego.heading), s = Math.sin(ego.heading);
  const rays = new Array(PURSUIT_SCAN_RAYS);
  for (let i = 0; i < PURSUIT_SCAN_RAYS; i++) {
    const a = i * RAY_STEP_RAD;
    const dr = Math.sin(a), df = Math.cos(a);
    const dx = dr * c + df * s, dz = -dr * s + df * c;
    let best = PURSUIT_SCAN_RANGE_M;
    let kind = "none";
    for (let k = 0; k < boxes.length; k++) {
      const t = rayBoxDistance(ego.x, ego.z, dx, dz, boxes[k]);
      if (t < best) {
        best = t;
        kind = boxes[k].rayKind;
      }
    }
    rays[i] = { rangeM: best, kind };
  }
  const beams = [];
  for (let n = -3; n <= 3; n++) {
    const off = n * LONG_BEAM_SPACING_M;
    const ox = ego.x + off * c, oz = ego.z - off * s;
    let best = PURSUIT_LONG_RANGE_M;
    let kind = "none";
    for (let k = 0; k < boxes.length; k++) {
      const t = rayBoxDistance(ox, oz, s, c, boxes[k]);
      if (t < best) {
        best = t;
        kind = boxes[k].rayKind;
      }
    }
    beams.push({ offsetRightM: off, rangeM: best, forwardM: best, kind });
  }
  return { rays, longRange: { maxRangeM: PURSUIT_LONG_RANGE_M, beams } };
}

// ----------------------------------------------------------------------------------------------
// Sensor world estimator (stateful, per world / episode)
// ----------------------------------------------------------------------------------------------

const DROPPED_RAYS = Object.freeze(Array.from({ length: PURSUIT_SCAN_RAYS }, () => Object.freeze({ rangeM: NaN, kind: "dropout" })));
const worldEstimators = new WeakMap();

function createEstimatorState(options) {
  return {
    options,
    scanner: options.scanner ?? null,
    boundWorld: null,
    tracks: new Map(),
    nextId: 1,
    lastTick: -1,
    lastScanTick: -1,
    lastCameraKey: null,
    poseTicks: new Int32Array(POSE_RING).fill(-1),
    poseData: new Float64Array(POSE_RING * 5),
    prevEgo: null,
    staticCache: { x: NaN, z: NaN, tick: -1e9, list: null, source: null },
    lastState: null,
    prevLongCenterMinM: Infinity,
    prevLongCenterTick: -1,
    longCenterMinM: Infinity,
    longCenterClosingMps: 0,
    longCenterKind: "none",
    longCenterOffsetRightM: 0,
    longCenterBeamCount: 0,
    longCenterScanTick: -1,
    longCenterValid: false,
  };
}

function resetEstimatorState(state) {
  state.tracks.clear();
  state.nextId = 1;
  state.lastTick = -1;
  state.lastScanTick = -1;
  state.lastCameraKey = null;
  state.poseTicks.fill(-1);
  state.prevEgo = null;
  state.staticCache = { x: NaN, z: NaN, tick: -1e9, list: null, source: null };
  state.lastState = null;
  state.prevLongCenterMinM = Infinity;
  state.prevLongCenterTick = -1;
  state.longCenterMinM = Infinity;
  state.longCenterClosingMps = 0;
  state.longCenterKind = "none";
  state.longCenterOffsetRightM = 0;
  state.longCenterBeamCount = 0;
  state.longCenterScanTick = -1;
  state.longCenterValid = false;
  if (state.options.scanner == null) state.scanner = null;
}

function acquireScan(state, world, tick, opts) {
  if (opts.scan) return opts.scan;
  if (opts.scanner) return opts.scanner.sample(world);
  const ws = world?.sensorScan ?? world?.pursuit?.scan ?? world?.lastRangeScan ?? null;
  if (opts.preferWorldScan !== false && ws && isNum(ws.tick) && Math.abs(tick - ws.tick) <= PURSUIT_SCAN_TICKS * 2) return ws;
  return { tick, rangeM: PURSUIT_SCAN_RANGE_M, rays: [] };
}

/**
 * Splits range clusters that bridge several objects. A single lane-aligned body shows at most one
 * rear/front face and one side (an L), so a contour with a third run, or two parallel runs
 * separated by a depth jump, belongs to adjacent objects (double-parked pairs, queues).
 * Pair types in lane-frame coordinates: 1 = face-like (constant along-lane coordinate),
 * 2 = flank-like (constant across-lane coordinate), 3 = jump, 0 = negligible.
 */
function splitClustersByShape(clusters, rays, pose, refHeading) {
  const out = [];
  const c0 = Math.cos(pose.heading), s0 = Math.sin(pose.heading);
  const sRef = Math.sin(refHeading), cRef = Math.cos(refHeading);
  for (let ci = 0; ci < clusters.length; ci++) {
    const cl = clusters[ci];
    const n = cl.idx.length;
    if (n < 3) {
      out.push(cl);
      continue;
    }
    const hA = new Array(n), hL = new Array(n);
    for (let k = 0; k < n; k++) {
      const i = cl.idx[k];
      const r = rays[i].rangeM;
      const ang = i * RAY_STEP_RAD;
      const er = r * Math.sin(ang), ef = r * Math.cos(ang);
      const dx = er * c0 + ef * s0, dz = -er * s0 + ef * c0;
      hA[k] = dx * sRef + dz * cRef;
      hL[k] = dx * cRef - dz * sRef;
    }
    let start = 0;
    let cur = 0;
    let runs = 0;
    let jumpAt = -1;
    for (let p = 0; p < n - 1; p++) {
      const ada = Math.abs(hA[p + 1] - hA[p]), adl = Math.abs(hL[p + 1] - hL[p]);
      let type;
      if (ada < 0.12 && adl < 0.12) type = 0;
      else if (ada <= 0.2 + 0.35 * adl) type = 1;
      else if (adl <= 0.2 + 0.35 * ada) type = 2;
      else type = 3;
      if (type === 0) continue;
      if (type === 3) {
        if (jumpAt < 0) jumpAt = p;
        continue;
      }
      if (cur === 0) {
        cur = type;
        runs = 1;
      } else if (type === cur) {
        if (jumpAt >= 0) {
          // two parallel runs separated by a depth jump: adjacent objects
          out.push({ kind: cl.kind, idx: cl.idx.slice(start, jumpAt + 1) });
          start = jumpAt + 1;
          runs = 1;
        }
      } else {
        runs++;
        cur = type;
        if (runs >= 3) {
          // face-side-face (or side-face-side): the third run belongs to another object
          out.push({ kind: cl.kind, idx: cl.idx.slice(start, p + 1) });
          start = p;
          runs = 1;
        }
      }
      jumpAt = -1;
    }
    out.push({ kind: cl.kind, idx: start === 0 ? cl.idx : cl.idx.slice(start) });
  }
  return out;
}

function ingestScan(state, scan, ego, refHeading, tick) {
  const tScan = scan.tick * STEP;
  const pose = poseAtTick(state, scan.tick, ego, tick);
  const rays = scan.rays ?? [];
  const scannerTracks = [];
  const all = scan.tracks ?? [];
  for (let i = 0; i < all.length; i++) {
    const t = all[i];
    if (!t || (t.ageS ?? 0) > 1e-9 || !isNum(t.rightM) || !isNum(t.forwardM)) continue;
    if (t.kind === "static") continue;
    scannerTracks.push(t);
  }
  const measurements = [];
  const clusters = splitClustersByShape(clusterRays(rays, pose, refHeading), rays, pose, refHeading);
  for (let i = 0; i < clusters.length; i++) {
    if (clusters[i].kind === "static") continue;
    measurements.push(buildClusterMeasurement(clusters[i], rays, scannerTracks, pose, scan.longRangeForward, refHeading));
  }
  for (let i = 0; i < scannerTracks.length; i++) {
    if (scannerTracks[i].kind === "pedestrian") measurements.push(buildPedestrianMeasurement(scannerTracks[i], pose, refHeading));
  }
  associateAndUpdate(state, measurements, tScan, refHeading, pose);
}

function pruneTracks(state, tNow) {
  for (const [id, tr] of state.tracks) {
    if (tNow - tr.lastMeasT > trackTtl(tr)) state.tracks.delete(id);
  }
}

function interventionContext(opts) {
  const name = typeof opts.interventionState === "string" ? opts.interventionState : null;
  const idx = name ? INTERVENTION_STATES.indexOf(name) : -1;
  const active = typeof opts.activeIntervention === "boolean" ? opts.activeIntervention : idx >= 4 && idx <= 6;
  return {
    activeIntervention: active,
    stabilizationProgress: clampN(opts.stabilizationProgress ?? (name === "STABILIZATION" ? 0.7 : 0), 0, 1),
  };
}

function estimateWithState(state, world, opts) {
  if (!world || !world.player) throw new TypeError("estimateEmergencyWorldState requires a world with a player vehicle");
  const tick = Number.isSafeInteger(world.tick) && world.tick >= 0 ? world.tick : 0;
  if (state.boundWorld !== world || tick < state.lastTick) {
    resetEstimatorState(state);
    state.boundWorld = world;
  }
  const oracle = opts.oracleMode === true || opts.allowGroundTruthOracle === true;
  const tS = tick * STEP;
  const roads = roadsOf(world);
  const isMicrobusRaw = world.player.vehicleModel === KING_LONG_MICROBUS_ID;
  const nominalGripRaw = isMicrobusRaw ? KING_LONG_MICROBUS.tireGripMps2 : 8;
  const rawSpecTireGrip = world.player?.spec?.tireGripMps2;
  const specAlreadyGripScaled =
    opts.gripFactor === undefined &&
    isNum(rawSpecTireGrip) &&
    rawSpecTireGrip > 0 &&
    rawSpecTireGrip < nominalGripRaw - 0.05;
  const inferredGrip = specAlreadyGripScaled
    ? clampN(rawSpecTireGrip / nominalGripRaw, 0.3, 1.0)
    : opts.gripFactor;
  const surface = sampleSurfaceContext(
    world.terrain,
    { x: fin(world.player.x), z: fin(world.player.z), heading: fin(world.player.heading) },
    inferredGrip,
  );
  const ego = extractEgo(world, state, tick, {
    gripFactor: surface.gripFactor,
    specAlreadyGripScaled,
  });
  const road = buildRoadContext(world, roads, ego);
  const statics = gatherStatics(state, world, ego, tick);
  const humanIntent = readHumanIntent(world, ego);
  recordPose(state, tick, ego);
  state.prevEgo = { tick, speed: ego.speed, heading: ego.heading, accel: ego.accelMps2, yaw: ego.yawRateRadS };

  let scan = null;
  let scanMissing = false;
  try {
    scan = acquireScan(state, world, tick, opts);
  } catch {
    scan = null;
  }
  if (!scan || !Array.isArray(scan.rays)) {
    scan = null;
    scanMissing = true;
  }
  const cam = readCameraTracks(world);
  let participants;
  let longCenterThreat = null;
  if (oracle) {
    participants = limitParticipants(buildOracleParticipants(world, ego, road.referenceHeading), ego);
  } else {
    if (scan && scan.tick !== state.lastScanTick) {
      const beams = scan.longRangeForward?.beams;
      if (Array.isArray(beams) && beams.length > 0) {
        let curLongMinM = Infinity;
        let curLongKind = "none";
        for (let i = 0; i < beams.length; i++) {
          const b = beams[i];
          if (!b || b.kind === "none" || b.kind === "dropout") continue;
          if (Math.abs(b.offsetRightM ?? 0) > 1.1) continue;
          const d = isNum(b.forwardM) ? b.forwardM : b.rangeM;
          if (isNum(d) && d < 102 && d < curLongMinM) {
            curLongMinM = d;
            curLongKind = b.kind;
          }
        }
        if (curLongMinM < 102) {
          let nearOffSum = 0;
          let nearCnt = 0;
          for (let i = 0; i < beams.length; i++) {
            const b = beams[i];
            if (!b || b.kind === "none" || b.kind === "dropout") continue;
            const off = b.offsetRightM ?? 0;
            if (Math.abs(off) > 1.1) continue;
            const d = isNum(b.forwardM) ? b.forwardM : b.rangeM;
            if (isNum(d) && Math.abs(d - curLongMinM) <= 1.8) {
              nearOffSum += off;
              nearCnt++;
            }
          }
          const dtLong = state.prevLongCenterTick >= 0 ? (scan.tick - state.prevLongCenterTick) * STEP : 0;
          if (dtLong >= 0.08 && dtLong <= 0.65 && isNum(state.prevLongCenterMinM) && state.prevLongCenterMinM < 102) {
            const rawClosing = (state.prevLongCenterMinM - curLongMinM) / dtLong;
            if (rawClosing >= -15 && rawClosing <= ego.speed + 14) {
              state.longCenterMinM = curLongMinM;
              state.longCenterClosingMps = rawClosing;
              state.longCenterKind = curLongKind;
              state.longCenterOffsetRightM = nearCnt > 0 ? nearOffSum / nearCnt : 0;
              state.longCenterBeamCount = nearCnt;
              state.longCenterScanTick = scan.tick;
              state.longCenterValid = true;
            } else {
              state.longCenterValid = false;
            }
          } else {
            state.longCenterValid = false;
          }
          state.prevLongCenterMinM = curLongMinM;
          state.prevLongCenterTick = scan.tick;
        } else {
          state.prevLongCenterMinM = Infinity;
          state.prevLongCenterTick = scan.tick;
          state.longCenterValid = false;
          state.longCenterMinM = Infinity;
          state.longCenterClosingMps = 0;
        }
      }
      ingestScan(state, scan, ego, road.referenceHeading, tick);
      state.lastScanTick = scan.tick;
    }
    const camKey = cam.frameId ?? tick;
    if (cam.tracks.length && camKey !== state.lastCameraKey) {
      fuseCameraTracks(state, cam, ego, tS, road.referenceHeading);
      state.lastCameraKey = camKey;
    }
    pruneTracks(state, tS);
    participants = [];
    for (const tr of state.tracks.values()) {
      const p = snapshotTrack(tr, tS, ego, road.referenceHeading);
      if (p.confidence < 0.1 || Math.hypot(p.x - ego.x, p.z - ego.z) > 115) continue;
      participants.push(p);
    }

    // Legal 104 m forward range-rate lookahead strictly above 23.5 m/s (all <= 23.5 m/s suites 100% unaffected)
    if (ego.speed > 23.5 && state.longCenterValid && state.longCenterScanTick >= 0) {
      const scanAgeLong = Math.max(0, (tick - state.longCenterScanTick) * STEP);
      if (scanAgeLong <= 0.25) {
        const curLongMinM = Math.max(1, state.longCenterMinM - state.longCenterClosingMps * Math.min(scanAgeLong, 0.12));
        const longClosingMps = state.longCenterClosingMps;
        if (curLongMinM > 45 && curLongMinM < 98 && longClosingMps >= Math.max(7.5, ego.speed * 0.35)) {
          const egoStopNeedM =
            (ego.speed * ego.speed) / (2 * Math.max(2.5, ego.maxBrakeMps2 * 0.88)) + 0.45 * ego.speed + 3.5;
          const longTtc = curLongMinM / longClosingMps;
          const longDeficitTtc = clampN(
            0.85 + 1.05 * (curLongMinM / Math.max(20, egoStopNeedM)),
            0.72,
            1.90,
          );
          longCenterThreat = {
            curLongMinM,
            longClosingMps,
            egoStopNeedM,
            longTtc,
            longDeficitTtc,
            kind: state.longCenterKind,
          };
          const alreadyTrackedInCenter = participants.some(
            (p) => Math.abs(p.relRightM) <= 1.85 && Math.abs(p.relForwardM - curLongMinM) <= 8.0,
          );
          if (!alreadyTrackedInCenter) {
            const isPed = state.longCenterKind === "pedestrian";
            const isHeavy = !isPed && state.longCenterBeamCount >= 5;
            const proxyLen = isPed ? 0.7 : isHeavy ? MODEL_CONSTANTS.heavyPriorLengthM : MODEL_CONSTANTS.defaultVehicleLengthM;
            const proxyWid = isPed ? 0.7 : isHeavy ? MODEL_CONSTANTS.tankerWidthM : MODEL_CONSTANTS.defaultVehicleWidthM;
            const vLeadAlong =
              state.longCenterKind === "static" || isPed ? 0 : Math.max(0, ego.speed - longClosingMps);
            const sh = Math.sin(ego.heading), ch = Math.cos(ego.heading);
            const relFwdCenter = curLongMinM + proxyLen * 0.5;
            const relRightCenter = state.longCenterOffsetRightM;
            const px = ego.x + relRightCenter * ch + relFwdCenter * sh;
            const pz = ego.z - relRightCenter * sh + relFwdCenter * ch;
            participants.push(
              finalizeParticipant(
                {
                  trackId: 900001,
                  scannerTrackId: -1,
                  kind: participantKindLabel(
                    isPed ? "pedestrian" : state.longCenterKind === "police" ? "police" : "vehicle",
                    isHeavy,
                  ),
                  source: "range",
                  provenance: OBSERVATION_PROVENANCE.SENSOR_DERIVED,
                  x: px,
                  z: pz,
                  vx: sh * vLeadAlong,
                  vz: ch * vLeadAlong,
                  ax: 0,
                  az: 0,
                  heading: road.referenceHeading,
                  speed: vLeadAlong,
                  width: proxyWid,
                  length: proxyLen,
                  positionStdM: 0.45,
                  velocityStdMps: 0.9,
                  confidence: 0.78,
                  ageS: scanAgeLong,
                  lifetimeS: 0.2,
                  observed: scanAgeLong <= 0.2,
                  isHeavyVehicle: isHeavy,
                  heavyScore: isHeavy ? 0.75 : 0,
                  relForwardM: 0,
                  relRightM: 0,
                  ttcS: 6,
                },
                ego,
              ),
            );
          }
        }
      }
    }

    limitParticipants(participants, ego);
  }

  const rays = scan ? scan.rays : DROPPED_RAYS;
  const visibilityRangeM = readSensorConditions(world, opts);
  const sensor = buildSensorHealth({ rays, scan, tick, visibilityRangeM, participants, cameraAvailable: cam.tracks.length > 0, scanMissing });
  const dtS = state.lastTick >= 0 && tick > state.lastTick ? (tick - state.lastTick) * STEP : PURSUIT_SCAN_TICKS * STEP;
  const ws = assembleWorldState({
    tick, tS, dtS, ego, road, surface, statics, roads, terrain: world.terrain ?? null,
    participants, rays, longRange: scan ? scan.longRangeForward : null, longCenterThreat, sensor, humanIntent,
    provenance: oracle ? OBSERVATION_PROVENANCE.GROUND_TRUTH_ORACLE : OBSERVATION_PROVENANCE.ESTIMATED_WORLD_STATE,
    sources: {
      range: Boolean(scan),
      scanTick: scan && isNum(scan.tick) ? scan.tick : -1,
      camera: cam.tracks.length > 0,
      odometry: true,
      roadMap: roads.length > 0,
      oracle,
    },
    fsm: interventionContext(opts),
    cameraAlert: cam.alert,
  });
  state.lastTick = tick;
  state.lastState = ws;
  return ws;
}

/**
 * Stateful per-world / per-episode estimator. Fuses the PursuitScanner rays + tracks,
 * optional front-camera tracks, ego odometry and static map geometry into an
 * EstimatedWorldState. Never reads actor lists unless `oracleMode` is requested.
 */
export function createSensorWorldEstimator(options = {}) {
  const state = createEstimatorState(options);
  return {
    schema: "sensor-world-estimator-v1",
    options,
    estimate(world, overrides = {}) {
      return estimateWithState(state, world, { ...options, ...overrides });
    },
    reset() {
      resetEstimatorState(state);
      state.boundWorld = null;
    },
    get scanner() {
      return state.scanner;
    },
    get trackCount() {
      return state.tracks.size;
    },
    get lastState() {
      return state.lastState;
    },
  };
}

/**
 * Estimate the surrounding emergency world state. `estimatorOrOptions` is either an estimator
 * created by createSensorWorldEstimator (preferred in closed loops) or a plain options object,
 * in which case one estimator is created lazily per world and reused for later calls.
 */
export function estimateEmergencyWorldState(world, estimatorOrOptions = {}) {
  if (estimatorOrOptions && typeof estimatorOrOptions.estimate === "function") {
    return estimatorOrOptions.estimate(world);
  }
  const opts = estimatorOrOptions ?? {};
  if (!world || typeof world !== "object") throw new TypeError("estimateEmergencyWorldState requires a world object");
  let est = worldEstimators.get(world);
  if (!est) {
    est = createSensorWorldEstimator(opts);
    worldEstimators.set(world, est);
  }
  return est.estimate(world, opts);
}

// ----------------------------------------------------------------------------------------------
// Synthetic world-state builder (replayed estimates, unit scenarios, world-model episodes)
// ----------------------------------------------------------------------------------------------

function synthParticipant(spec, index, ego, refHeading) {
  const ped = spec.kind === "pedestrian";
  const vx = fin(spec.vx), vz = fin(spec.vz);
  const speed = Math.hypot(vx, vz);
  const length = isNum(spec.length) ? spec.length : ped ? 0.7 : spec.kind === "heavy-tanker" || spec.isHeavyVehicle ? MODEL_CONSTANTS.tankerLengthM : MODEL_CONSTANTS.defaultVehicleLengthM;
  const heavy = !ped && (spec.kind === "heavy-tanker" || spec.isHeavyVehicle === true || length >= MODEL_CONSTANTS.heavyLengthThresholdM);
  const width = isNum(spec.width) ? spec.width : ped ? 0.7 : heavy ? MODEL_CONSTANTS.tankerWidthM : MODEL_CONSTANTS.defaultVehicleWidthM;
  const baseKind = ped ? "pedestrian" : spec.kind === "police" ? "police" : "vehicle";
  const source = spec.source ?? "range";
  const p = {
    trackId: spec.trackId ?? index + 1,
    scannerTrackId: -1,
    kind: participantKindLabel(baseKind, heavy),
    source,
    provenance: spec.provenance ?? provenanceForSource(source),
    x: fin(spec.x), z: fin(spec.z), vx, vz,
    ax: isNum(spec.ax) ? spec.ax : isNum(spec.accelAlong) ? Math.sin(ego.heading) * spec.accelAlong : 0,
    az: isNum(spec.az) ? spec.az : isNum(spec.accelAlong) ? Math.cos(ego.heading) * spec.accelAlong : 0,
    heading: isNum(spec.heading) ? spec.heading : speed > 1 ? Math.atan2(vx, vz) : refHeading,
    speed,
    width, length,
    positionStdM: fin(spec.positionStdM, 0.3),
    velocityStdMps: fin(spec.velocityStdMps, 0.5),
    confidence: fin(spec.confidence, 0.8),
    ageS: fin(spec.ageS, 0),
    lifetimeS: fin(spec.lifetimeS, 2),
    observed: spec.observed !== false,
    isHeavyVehicle: heavy,
    heavyScore: heavy ? 1 : 0,
    relForwardM: 0, relRightM: 0, ttcS: 6,
  };
  return finalizeParticipant(p, ego);
}

/**
 * Build a complete EstimatedWorldState from explicit participant estimates (no world, no
 * scanner). Rays are synthesized by ray-casting the supplied participants and statics so the
 * corridor/hazard/observation pipeline is identical to the live estimator.
 */
export function createWorldStateFromParticipants(spec = {}) {
  const e = spec.ego ?? {};
  const isMicrobus = Boolean(e.isMicrobus) || e.vehicleModel === KING_LONG_MICROBUS_ID;
  const dims = playerVehicleDimensions(isMicrobus ? { vehicleModel: KING_LONG_MICROBUS_ID } : {});
  const espec = buildEgoSpec({ spec: e.spec }, isMicrobus);
  const grip = clampN(e.gripFactor ?? 1, 0.3, 1.2);
  const speed = fin(e.speed);
  const steerNorm = clampN(fin(e.steer), -1, 1);
  const ego = {
    x: fin(e.x), z: fin(e.z), heading: fin(e.heading), speed,
    accelMps2: fin(e.accelMps2), yawRateRadS: fin(e.yawRateRadS),
    steer: steerNorm, steerRad: steerNorm * espec.maxSteer,
    width: isNum(e.width) ? e.width : dims.widthM,
    length: isNum(e.length) ? e.length : dims.lengthM,
    isMicrobus, vehicleModel: isMicrobus ? KING_LONG_MICROBUS_ID : null,
    gripFactor: grip,
    maxSteerRad: espec.maxSteer,
    maxBrakeMps2: Math.min(espec.braking, espec.tireGripMps2 * grip),
    maxAccelMps2: espec.acceleration,
    maxSpeedMps: isNum(e.maxSpeed) ? e.maxSpeed : Math.max(speed * 1.06 + 0.5, isMicrobus ? 17.8 : 21.5),
    massKg: espec.massKg,
    spec: espec,
  };
  const roads = Array.isArray(spec.roads) ? spec.roads : [];
  const road = buildRoadContext(null, roads, ego);
  const surface = sampleSurfaceContext(spec.terrain ?? null, ego, e.gripFactor);
  const statics = (spec.statics ?? []).map((s) => ({
    x: fin(s.x), z: fin(s.z), heading: fin(s.heading), width: fin(s.width, 1.5), length: fin(s.length, 1.5),
    halfExtent: Math.hypot(fin(s.width, 1.5) * 0.5, fin(s.length, 1.5) * 0.5),
  }));
  const tick = Number.isSafeInteger(spec.tick) ? spec.tick : 0;
  const participants = (spec.participants ?? []).map((p, i) => synthParticipant(p, i, ego, road.referenceHeading));
  const sensors = spec.rays ? { rays: spec.rays, longRange: spec.longRange ?? null } : castSyntheticSensors(ego, participants, statics);
  const visibility = clampN(spec.visibilityRangeM ?? PURSUIT_SCAN_RANGE_M, 8, PURSUIT_LONG_RANGE_M);
  const sensor = {
    ...buildSensorHealth({ rays: sensors.rays, scan: { tick }, tick, visibilityRangeM: visibility, participants, cameraAvailable: false, scanMissing: false }),
    ...(spec.sensor ?? {}),
  };
  const humanIntent = spec.humanIntent
    ? { steerNorm: 0, throttle: 0, brake: 0, conflictScore: 0, active: true, ...spec.humanIntent }
    : { steerNorm: 0, throttle: 0, brake: 0, conflictScore: 0, active: false };
  return assembleWorldState({
    tick,
    tS: fin(spec.tS, tick * STEP),
    dtS: fin(spec.dtS, PURSUIT_SCAN_TICKS * STEP),
    ego, road, surface, statics, roads, terrain: spec.terrain ?? null,
    participants, rays: sensors.rays, longRange: sensors.longRange, sensor, humanIntent,
    provenance: spec.provenance ?? OBSERVATION_PROVENANCE.ESTIMATED_WORLD_STATE,
    sources: { range: true, camera: false, odometry: true, roadMap: roads.length > 0, oracle: spec.provenance === OBSERVATION_PROVENANCE.GROUND_TRUTH_ORACLE },
    fsm: interventionContext(spec),
    cameraAlert: null,
    zonesOverride: Array.isArray(spec.occlusionZones) ? spec.occlusionZones : null,
  });
}

// ----------------------------------------------------------------------------------------------
// World-model predictors (use ONLY worldState.participants + worldState.occlusionZones)
// ----------------------------------------------------------------------------------------------

export const WORLD_MODEL_BRANCH_IDS = Object.freeze({
  KEEP: "keep-lane",
  ALT: "unexpected-brake/cut-in",
  PHANTOM: "phantom-occlusion-emergence",
});

const BRANCH = WORLD_MODEL_BRANCH_IDS;
const PERSIST_S = 1.0;
const ACC_PERSIST_MAX = 2.5;

const _preparedParticipantsCache = new WeakMap();
const _residualCache = new WeakMap();

/** Pre-allocated ego trajectory container shared by rollouts and predictors. */
export function createEgoTrajectory(horizonSteps, stepDt, ego = null) {
  const n = horizonSteps + 1;
  return {
    isEgoTrajectory: true,
    horizonSteps,
    stepDt,
    x: new Float64Array(n),
    z: new Float64Array(n),
    heading: new Float64Array(n),
    sin: new Float64Array(n),
    cos: new Float64Array(n),
    speed: new Float64Array(n),
    accel: new Float64Array(n),
    width: ego ? ego.width : 1.85,
    length: ego ? ego.length : 4.2,
  };
}

/**
 * Normalise `egoStepCommands` into an ego trajectory. Accepted shapes:
 *   - an ego trajectory created by createEgoTrajectory (used as-is),
 *   - an array of post-step ego states { x, z, heading, speed, accelMps2 } for steps 1..H,
 *   - an array of commands { accelMps2 | (targetSpeed, decelerationMps2), steer | yawRateRadS }
 *     integrated with a bounded-acceleration kinematic bicycle,
 *   - null/empty: constant velocity and heading.
 */
export function normalizeEgoTrajectory(worldState, egoStepCommands, horizonSteps, stepDt) {
  if (egoStepCommands && egoStepCommands.isEgoTrajectory) {
    if (!egoStepCommands.sin) {
      const n = egoStepCommands.heading.length;
      egoStepCommands.sin = new Float64Array(n);
      egoStepCommands.cos = new Float64Array(n);
      for (let k = 0; k < n; k++) {
        egoStepCommands.sin[k] = Math.sin(egoStepCommands.heading[k]);
        egoStepCommands.cos[k] = Math.cos(egoStepCommands.heading[k]);
      }
    }
    return egoStepCommands;
  }
  const ego = worldState.ego;
  const traj = createEgoTrajectory(horizonSteps, stepDt, ego);
  const wheelbase = ego.spec?.wheelbase ?? 2.6;
  const brakeCap = ego.maxBrakeMps2 ?? 8;
  const accCap = ego.maxAccelMps2 ?? 3;
  traj.x[0] = ego.x;
  traj.z[0] = ego.z;
  traj.heading[0] = ego.heading;
  traj.sin[0] = Math.sin(ego.heading);
  traj.cos[0] = Math.cos(ego.heading);
  traj.speed[0] = ego.speed;
  traj.accel[0] = ego.accelMps2 ?? 0;
  for (let k = 1; k <= horizonSteps; k++) {
    const cmd = egoStepCommands ? egoStepCommands[k - 1] : null;
    if (cmd && isNum(cmd.x) && isNum(cmd.z)) {
      traj.x[k] = cmd.x;
      traj.z[k] = cmd.z;
      traj.heading[k] = isNum(cmd.heading) ? cmd.heading : traj.heading[k - 1];
      traj.sin[k] = Math.sin(traj.heading[k]);
      traj.cos[k] = Math.cos(traj.heading[k]);
      traj.speed[k] = isNum(cmd.speed) ? cmd.speed : Math.hypot(cmd.x - traj.x[k - 1], cmd.z - traj.z[k - 1]) / stepDt;
      traj.accel[k] = isNum(cmd.accelMps2) ? cmd.accelMps2 : (traj.speed[k] - traj.speed[k - 1]) / stepDt;
      continue;
    }
    let acc = 0;
    let yaw = 0;
    if (cmd) {
      if (isNum(cmd.accelMps2)) acc = cmd.accelMps2;
      else if (isNum(cmd.targetSpeed)) {
        const lim = isNum(cmd.decelerationMps2) ? Math.min(cmd.decelerationMps2, brakeCap) : brakeCap;
        acc = clampN((cmd.targetSpeed - traj.speed[k - 1]) / stepDt, -lim, accCap);
      }
      if (isNum(cmd.yawRateRadS)) yaw = cmd.yawRateRadS;
      else if (isNum(cmd.steer)) yaw = (traj.speed[k - 1] / wheelbase) * Math.tan(cmd.steer);
    }
    const v0 = traj.speed[k - 1];
    const v1 = Math.max(-6, v0 + acc * stepDt);
    const hm = traj.heading[k - 1] + 0.5 * yaw * stepDt;
    const vm = 0.5 * (v0 + v1);
    traj.heading[k] = traj.heading[k - 1] + yaw * stepDt;
    traj.sin[k] = Math.sin(traj.heading[k]);
    traj.cos[k] = Math.cos(traj.heading[k]);
    traj.x[k] = traj.x[k - 1] + Math.sin(hm) * vm * stepDt;
    traj.z[k] = traj.z[k - 1] + Math.cos(hm) * vm * stepDt;
    traj.speed[k] = v1;
    traj.accel[k] = acc;
  }
  return traj;
}

function prepareParticipants(worldState, pruneOffCorridor = false) {
  let entry = _preparedParticipantsCache.get(worldState);
  if (entry) return pruneOffCorridor ? entry.pruned : entry.full;
  const list = Array.isArray(worldState.participants) ? worldState.participants : [];
  const full = [];
  const pruned = [];
  const ego = worldState.ego;
  const road = worldState.road;
  const roadKnown = Boolean(road?.known);
  const halfRoadKeep = ((road?.roadWidthM ?? 16) * 0.5) + 7.5;
  const refCos = roadKnown ? Math.cos(road.referenceHeading ?? ego.heading) : 1;
  const refSin = roadKnown ? Math.sin(road.referenceHeading ?? ego.heading) : 0;
  const maxFwdHorizon = Math.max(72, (ego?.speed ?? 0) * 3.3 + 16);
  for (let i = 0; i < list.length; i++) {
    const p = list[i];
    if (!p || !isNum(p.x) || !isNum(p.z)) continue;
    if (fin(p.confidence, 1) < 0.1) continue;
    const ped = p.kind === "pedestrian";
    const heavy = !ped && (Boolean(p.isHeavyVehicle) || p.kind === "heavy-tanker");
    const vx = fin(p.vx), vz = fin(p.vz);
    const speed = Math.hypot(vx, vz);
    const dist = ego ? Math.hypot(p.x - ego.x, p.z - ego.z) : 0;
    const item = {
      index: i,
      id: p.trackId ?? i,
      src: p,
      kind: p.kind,
      ped,
      heavy,
      police: p.kind === "police",
      x: p.x, z: p.z, vx, vz, speed, dist,
      heading: isNum(p.heading) ? p.heading : speed > 0.5 ? Math.atan2(vx, vz) : 0,
      width: fin(p.width, ped ? 0.7 : MODEL_CONSTANTS.defaultVehicleWidthM),
      length: fin(p.length, ped ? 0.7 : MODEL_CONSTANTS.defaultVehicleLengthM),
      radius: ped ? Math.max(0.2, fin(p.width, 0.7) * 0.5) : 0,
      ax: fin(p.ax), az: fin(p.az),
      sigma0: Math.max(0.08, fin(p.positionStdM, 0.3)),
      sigmaV: Math.max(0.1, fin(p.velocityStdMps, 0.5)),
      sigmaA: ped ? MODEL_CONSTANTS.sigmaAccelPedestrianMps2 : heavy ? MODEL_CONSTANTS.sigmaAccelHeavyMps2 : MODEL_CONSTANTS.sigmaAccelVehicleMps2,
      confidence: fin(p.confidence, 1),
    };
    full.push(item);
    let relevant = true;
    if (ego) {
      const rf = fin(p.relForwardM, 0);
      if (rf < -44 && speed <= Math.max(0, (ego.speed ?? 0) - 1.5)) relevant = false;
      else if (rf > maxFwdHorizon + speed * 1.5) relevant = false;
      else if (roadKnown) {
        const dx = p.x - ego.x, dz = p.z - ego.z;
        const pRoadLat = (road.lateralOffsetM ?? 0) + (dx * refCos - dz * refSin);
        const vToward = Math.abs(vx * refCos - vz * refSin);
        if (Math.abs(pRoadLat) > halfRoadKeep + vToward * 3.2) relevant = false;
      }
    }
    if (relevant) pruned.push(item);
  }
  const addOrder = (arr) => {
    const orderIdx = Array.from({ length: arr.length }, (_, k) => k).sort((a, b) => arr[a].dist - arr[b].dist);
    arr.orderIdx = orderIdx;
    return arr;
  };
  entry = { full: addOrder(full), pruned: addOrder(pruned) };
  _preparedParticipantsCache.set(worldState, entry);
  return pruneOffCorridor ? entry.pruned : entry.full;
}

function createPredTrajectory(H, p) {
  const n = H + 1;
  return {
    id: null,
    weight: 1,
    altType: undefined,
    zoneProb: undefined,
    phantom: undefined,
    x: new Float64Array(n), z: new Float64Array(n),
    vx: new Float64Array(n), vz: new Float64Array(n),
    heading: new Float64Array(n), speed: new Float64Array(n),
    sigma: new Float64Array(n),
    width: p.width, length: p.length, radius: p.radius,
  };
}

function seedPredTrajectory(tr, p) {
  tr.x[0] = p.x;
  tr.z[0] = p.z;
  tr.vx[0] = p.vx;
  tr.vz[0] = p.vz;
  tr.heading[0] = p.heading;
  tr.speed[0] = p.speed;
}

const _nomSimScratch = {
  cap: 0,
  spd: new Float64Array(0),
  ux: new Float64Array(0),
  uz: new Float64Array(0),
  alert: new Float64Array(0),
  a0: new Float64Array(0),
  latLeft: new Float64Array(0),
};

function ensureNomScratch(n) {
  if (_nomSimScratch.cap < n) {
    const cap = Math.max(n, 24);
    _nomSimScratch.cap = cap;
    _nomSimScratch.spd = new Float64Array(cap);
    _nomSimScratch.ux = new Float64Array(cap);
    _nomSimScratch.uz = new Float64Array(cap);
    _nomSimScratch.alert = new Float64Array(cap);
    _nomSimScratch.a0 = new Float64Array(cap);
    _nomSimScratch.latLeft = new Float64Array(cap);
  }
  return _nomSimScratch;
}

function initSimState(P) {
  const n = P.length;
  const st = ensureNomScratch(n);
  for (let i = 0; i < n; i++) initSimStateAt(st, P, i);
  return st;
}

function initSimStateAt(st, P, i) {
  const p = P[i];
  st.spd[i] = p.speed;
  if (p.speed > 0.6) {
    st.ux[i] = p.vx / p.speed;
    st.uz[i] = p.vz / p.speed;
  } else {
    st.ux[i] = Math.sin(p.heading);
    st.uz[i] = Math.cos(p.heading);
  }
  st.alert[i] = 0;
  st.latLeft[i] = 0;
  const brakeCap = p.heavy ? MODEL_CONSTANTS.followerBrakeHeavyMps2 : MODEL_CONSTANTS.followerBrakeCarMps2;
  const aAlong = p.ax * st.ux[i] + p.az * st.uz[i];
  const a = p.ped ? 0 : clampN(aAlong, -brakeCap, ACC_PERSIST_MAX) * 0.8;
  st.a0[i] = Math.abs(a) < 0.3 ? 0 : a;
}

const _leader = { found: false, gap: Infinity, along: 0, accel: 0 };

function considerLeader(out, px, pz, ux, uz, L, W, lx, lz, lvx, lvz, la, LL, LW) {
  const dx = lx - px, dz = lz - pz;
  const fwd = dx * ux + dz * uz;
  if (fwd <= 0) return;
  const gap = fwd - (L + LL) * 0.5;
  if (gap < -2 || gap >= out.gap) return;
  const lat = dx * uz - dz * ux;
  if (Math.abs(lat) > (W + LW) * 0.5 + 0.35) return;
  const lspd = Math.hypot(lvx, lvz);
  if (lspd > 1 && (lvx * ux + lvz * uz) / lspd < 0.5) return;
  out.found = true;
  out.gap = gap;
  out.along = lvx * ux + lvz * uz;
  out.accel = la;
}

function findLeader(P, i, k1, dt, px, pz, ux, uz, ego, view, thirdParty, out) {
  out.found = false;
  out.gap = Infinity;
  const p = P[i];
  const es = ego.sin ? ego.sin[k1] : Math.sin(ego.heading[k1]);
  const ec = ego.cos ? ego.cos[k1] : Math.cos(ego.heading[k1]);
  considerLeader(
    out, px, pz, ux, uz, p.length, p.width,
    ego.x[k1], ego.z[k1], es * ego.speed[k1], ec * ego.speed[k1], ego.accel[k1], ego.length, ego.width,
  );
  if (!thirdParty) return out;
  for (let j = 0; j < P.length; j++) {
    if (j === i || P[j].ped) continue;
    const tj = view[j];
    const la = k1 > 0 ? (tj.speed[k1] - tj.speed[k1 - 1]) / dt : 0;
    considerLeader(out, px, pz, ux, uz, p.length, p.width, tj.x[k1], tj.z[k1], tj.vx[k1], tj.vz[k1], la, tj.length, tj.width);
  }
  return out;
}

function stepVehicle(P, i, k, dt, ego, view, st, alt, thirdParty, react) {
  const p = P[i];
  const tr = view[i];
  const t = k * dt;
  let spd = st.spd[i];
  const ux = st.ux[i], uz = st.uz[i];
  let a = st.a0[i] * Math.exp(-(t - dt) / PERSIST_S);
  const brakeCap = p.heavy ? MODEL_CONSTANTS.followerBrakeHeavyMps2 : MODEL_CONSTANTS.followerBrakeCarMps2;
  const reactS = alt && alt.type === "delayed" ? 1.25 : react;
  const forced = alt && alt.type === "brake" && t >= alt.tStart;
  if (forced) a = -alt.decel;
  const lead = findLeader(P, i, k - 1, dt, tr.x[k - 1], tr.z[k - 1], ux, uz, ego, view, thirdParty, _leader);
  if (lead.found) {
    const closing = spd - lead.along;
    const trig = lead.gap > -1 && ((closing > 0.3 && (lead.gap / closing < 1.85 || lead.gap < 7.5)) || (lead.accel < -2.2 && lead.gap < 20 && closing > 0));
    st.alert[i] = trig ? Math.min(st.alert[i] + dt, reactS + 0.15) : Math.max(0, st.alert[i] - 2 * dt);
    if (st.alert[i] >= reactS && closing > 0.1 && !forced) a = Math.min(a, -brakeCap);
    if (lead.gap <= 0 && closing > 0) spd = Math.min(spd, Math.max(0, lead.along));
  } else {
    st.alert[i] = Math.max(0, st.alert[i] - 2 * dt);
  }
  const spdNew = Math.max(0, spd + a * dt);
  const sAvg = 0.5 * (spd + spdNew);
  let x = tr.x[k - 1] + ux * sAvg * dt;
  let z = tr.z[k - 1] + uz * sAvg * dt;
  let vlx = 0, vlz = 0;
  if (alt && alt.type === "cutin" && t >= alt.tStart && st.latLeft[i] > 1e-6) {
    const d = Math.min(alt.vLat * dt, st.latLeft[i]);
    x += alt.lx * d;
    z += alt.lz * d;
    st.latLeft[i] -= d;
    vlx = alt.lx * alt.vLat;
    vlz = alt.lz * alt.vLat;
  }
  st.spd[i] = spdNew;
  tr.x[k] = x;
  tr.z[k] = z;
  tr.vx[k] = ux * spdNew + vlx;
  tr.vz[k] = uz * spdNew + vlz;
  tr.speed[k] = Math.hypot(tr.vx[k], tr.vz[k]);
  tr.heading[k] = tr.speed[k] > 1 ? Math.atan2(tr.vx[k], tr.vz[k]) : tr.heading[k - 1];
}

function stepPedestrian(P, i, k, dt, view, st, alt) {
  const p = P[i];
  const tr = view[i];
  let vx = p.vx, vz = p.vz;
  if (alt && alt.type === "step") {
    vx = alt.dx * alt.speed;
    vz = alt.dz * alt.speed;
  }
  const spd = Math.hypot(vx, vz);
  if (spd > 3.5) {
    vx *= 3.5 / spd;
    vz *= 3.5 / spd;
  }
  tr.x[k] = tr.x[k - 1] + vx * dt;
  tr.z[k] = tr.z[k - 1] + vz * dt;
  tr.vx[k] = vx;
  tr.vz[k] = vz;
  tr.speed[k] = Math.hypot(vx, vz);
  tr.heading[k] = tr.speed[k] > 0.3 ? Math.atan2(vx, vz) : tr.heading[k - 1];
  void st;
}

function fillSigma(tr, p, H, dt, factor = 1) {
  if (factor === 1 && dt === 0.05 && H <= 64) {
    let base = p._sigma05;
    if (!base) {
      base = new Float64Array(65);
      for (let k = 0; k <= 64; k++) {
        const t = k * 0.05;
        base[k] = Math.min(MODEL_CONSTANTS.maxSigmaM, p.sigma0 + p.sigmaV * t + 0.5 * p.sigmaA * t * t);
      }
      p._sigma05 = base;
    }
    tr.sigma.set(base.subarray(0, H + 1));
    return;
  }
  for (let k = 0; k <= H; k++) {
    const t = k * dt;
    const s = (p.sigma0 + p.sigmaV * t + 0.5 * p.sigmaA * t * t) * factor;
    tr.sigma[k] = Math.min(MODEL_CONSTANTS.maxSigmaM, s);
  }
}

function simulateNominal(P, ego, H, dt, thirdParty) {
  const view = new Array(P.length);
  for (let i = 0; i < P.length; i++) {
    view[i] = createPredTrajectory(H, P[i]);
    seedPredTrajectory(view[i], P[i]);
  }
  const st = initSimState(P);
  for (let k = 1; k <= H; k++) {
    for (let i = 0; i < P.length; i++) {
      if (P[i].ped) stepPedestrian(P, i, k, dt, view, st, null);
      else stepVehicle(P, i, k, dt, ego, view, st, null, thirdParty, MODEL_CONSTANTS.perceptionReactionS);
    }
  }
  for (let i = 0; i < P.length; i++) fillSigma(view[i], P[i], H, dt);
  return view;
}

const _altSimScratch = {
  cap: 0,
  spd: new Float64Array(0),
  ux: new Float64Array(0),
  uz: new Float64Array(0),
  alert: new Float64Array(0),
  a0: new Float64Array(0),
  latLeft: new Float64Array(0),
};

function ensureAltScratch(n) {
  if (_altSimScratch.cap < n) {
    const cap = Math.max(n, 24);
    _altSimScratch.cap = cap;
    _altSimScratch.spd = new Float64Array(cap);
    _altSimScratch.ux = new Float64Array(cap);
    _altSimScratch.uz = new Float64Array(cap);
    _altSimScratch.alert = new Float64Array(cap);
    _altSimScratch.a0 = new Float64Array(cap);
    _altSimScratch.latLeft = new Float64Array(cap);
  }
  return _altSimScratch;
}

function simulateAlternate(P, i, alt, ego, H, dt, nominalView, thirdParty) {
  const p = P[i];
  const tr = createPredTrajectory(H, p);
  seedPredTrajectory(tr, p);
  const prevView = nominalView[i];
  nominalView[i] = tr;
  const st = ensureAltScratch(i + 1);
  initSimStateAt(st, P, i);
  if (alt.type === "cutin") st.latLeft[i] = alt.maxShift;
  for (let k = 1; k <= H; k++) {
    if (p.ped) stepPedestrian(P, i, k, dt, nominalView, st, alt);
    else stepVehicle(P, i, k, dt, ego, nominalView, st, alt, thirdParty, MODEL_CONSTANTS.perceptionReactionS);
  }
  nominalView[i] = prevView;
  fillSigma(tr, p, H, dt, 1.15);
  return tr;
}

/** Relevance-weighted alternate behaviour for a participant (null when no plausible alternate). */
function chooseAlternate(p, worldState, cutInLogit) {
  const ego = worldState.ego;
  const road = worldState.road;
  const cRef = Math.cos(road.referenceHeading), sRef = Math.sin(road.referenceHeading);
  const dx = p.x - ego.x, dz = p.z - ego.z;
  const dist = Math.hypot(dx, dz);
  if (dist > 55) return null;
  const rrRef = dx * cRef - dz * sRef;
  const rfRef = dx * sRef + dz * cRef;
  const vLatRef = p.vx * cRef - p.vz * sRef;
  const halfPath = ego.width * 0.5 + p.width * 0.5 + 0.45;
  const unc = sat01(p.sigmaV / 4);
  if (p.ped) {
    if (Math.abs(rrRef) > 14 || rfRef < -3) return null;
    const toward = -Math.sign(rrRef || 1);
    const dirX = toward * cRef, dirZ = -toward * sRef;
    const weight = clampN(0.22 + 0.25 * unc + (isNum(cutInLogit) ? 0.25 * sigmoid(cutInLogit) : 0), 0.05, 0.6);
    return { type: "step", dx: dirX, dz: dirZ, speed: 1.5, weight };
  }
  const alongLane = Math.cos(wrapPi(p.heading - road.referenceHeading));
  const inPath = Math.abs(rrRef) <= halfPath;
  const adjacent = !inPath && Math.abs(rrRef) <= 6;
  const parked = p.speed < 1.0;
  if (p.speed > 2 && alongLane < 0.4) return null;
  const learned = isNum(cutInLogit) ? 0.3 * sigmoid(cutInLogit) : 0;
  if (rfRef > 1 && inPath) {
    // a stopped obstacle cannot brake any harder
    if (parked) return null;
    const decel = p.heavy ? MODEL_CONSTANTS.followerBrakeHeavyMps2 : MODEL_CONSTANTS.unexpectedLeadBrakeMps2;
    const weight = clampN((p.heavy ? 0.10 : 0.14) + 0.25 * unc + learned, 0.05, 0.6);
    return { type: "brake", tStart: 0.4, decel, weight };
  }
  if (adjacent && rfRef > -2) {
    const toward = -Math.sign(rrRef || 1);
    const intent = (rrRef * vLatRef < 0) ? sat01((Math.abs(vLatRef) - 0.3) / 1.5) : 0;
    const vLat = clampN(1.0 + 0.03 * p.speed, 1.2, 2.6);
    // parked vehicles rarely pull out; moving neighbours change lane more often
    const weight = clampN((parked ? 0.03 : 0.12) + 0.25 * unc + 0.3 * intent + learned, 0.03, 0.6);
    return { type: "cutin", tStart: 0.3, vLat, lx: toward * cRef, lz: -toward * sRef, maxShift: Math.min(Math.abs(rrRef), 3.6), weight };
  }
  if (rfRef < -1 && inPath) {
    return { type: "delayed", weight: clampN(0.12 + 0.2 * unc + learned, 0.05, 0.5) };
  }
  return null;
}

function buildPhantom(zone, ego, H, dt) {
  let kArr = H;
  for (let k = 0; k <= H; k++) {
    const dx = zone.anchorX - ego.x[k], dz = zone.anchorZ - ego.z[k];
    const fwd = dx * Math.sin(ego.heading[k]) + dz * Math.cos(ego.heading[k]);
    if (fwd <= 0) {
      kArr = k;
      break;
    }
  }
  const dPath = Math.max(0, Math.abs(zone.anchorRightM) - (ego.width * 0.5 + 0.35));
  const tLead = dPath / Math.max(0.5, zone.phantomSpeedMps);
  const kEmerge = clampN(Math.round((kArr * dt - tLead) / dt), 0, H);
  const n = H + 1;
  const x = new Float64Array(n), z = new Float64Array(n), vx = new Float64Array(n), vz = new Float64Array(n);
  for (let k = 0; k <= H; k++) {
    const run = Math.max(0, k - kEmerge) * dt;
    x[k] = zone.anchorX + zone.entryDirX * zone.phantomSpeedMps * run;
    z[k] = zone.anchorZ + zone.entryDirZ * zone.phantomSpeedMps * run;
    vx[k] = k >= kEmerge ? zone.entryDirX * zone.phantomSpeedMps : 0;
    vz[k] = k >= kEmerge ? zone.entryDirZ * zone.phantomSpeedMps : 0;
  }
  return {
    zoneId: zone.id,
    kind: zone.phantomKind,
    emergeStep: kEmerge,
    radius: zone.phantomKind === "pedestrian" ? MODEL_CONSTANTS.pedestrianRadiusM : 0,
    width: zone.phantomKind === "pedestrian" ? 0.7 : 1.9,
    length: zone.phantomKind === "pedestrian" ? 0.7 : 4.5,
    x, z, vx, vz,
  };
}

function packPrediction(model, worldState, P, ego, H, dt, nominal, alternates, phantoms, residual) {
  const nP = P.length;
  const participants = new Array(nP);
  const scenarios = [];
  let nominalW = 1;
  for (let i = 0; i < nP; i++) {
    const p = P[i];
    const alt = alternates[i];
    const ph = phantoms[i];
    const wAlt = alt ? alt.weight : 0;
    const wPh = ph ? Math.min(ph.weight, MODEL_CONSTANTS.phantomScenarioWeightCap) : 0;
    const keepBr = nominal[i];
    keepBr.id = BRANCH.KEEP;
    keepBr.weight = Math.max(0.2, 1 - wAlt - wPh);
    const branches = [keepBr];
    if (alt) {
      const altBr = alt.traj;
      altBr.id = BRANCH.ALT;
      altBr.weight = wAlt;
      altBr.altType = alt.type;
      branches.push(altBr);
    }
    if (ph) {
      branches.push({
        id: BRANCH.PHANTOM,
        weight: wPh,
        altType: undefined,
        zoneProb: ph.weight,
        phantom: ph.phantom,
        x: keepBr.x, z: keepBr.z, vx: keepBr.vx, vz: keepBr.vz,
        heading: keepBr.heading, speed: keepBr.speed, sigma: keepBr.sigma,
        width: keepBr.width, length: keepBr.length, radius: keepBr.radius,
      });
    }
    let sum = 0;
    for (let b = 0; b < branches.length; b++) sum += branches[b].weight;
    for (let b = 0; b < branches.length; b++) branches[b].weight /= sum;
    nominalW *= branches[0].weight;
    participants[i] = {
      index: p.index,
      trackId: p.id,
      kind: p.kind,
      isVru: p.ped,
      isHeavy: p.heavy,
      width: p.width,
      length: p.length,
      radius: p.radius,
      confidence: p.confidence,
      branches,
    };
  }
  scenarios.push({ id: "nominal", weight: nominalW, picks: [] });
  for (let i = 0; i < nP; i++) {
    const brs = participants[i].branches;
    if (brs.length <= 1) continue;
    let others = 1;
    for (let j = 0; j < nP; j++) if (j !== i) others *= participants[j].branches[0].weight;
    for (let b = 1; b < brs.length; b++) {
      const phantom = brs[b].id === BRANCH.PHANTOM;
      scenarios.push({ id: `${participants[i].trackId}:${brs[b].id}`, weight: brs[b].weight * others, picks: [[i, b]], phantom });
    }
  }
  let total = 0;
  for (let s = 0; s < scenarios.length; s++) total += scenarios[s].weight;
  for (let s = 0; s < scenarios.length; s++) scenarios[s].weight = total > 0 ? scenarios[s].weight / total : 1 / scenarios.length;
  return {
    model,
    horizonSteps: H,
    stepDt: dt,
    horizonS: H * dt,
    ego,
    participants,
    scenarios,
    residualApplied: Boolean(residual),
    worldTick: worldState.tick,
  };
}

function predictInternal(model, worldState, egoStepCommands, horizonSteps, stepDt, options) {
  const H = Math.max(1, Math.round(horizonSteps));
  const dt = stepDt > 0 ? stepDt : 0.05;
  const ego = normalizeEgoTrajectory(worldState, egoStepCommands, H, dt);
  const P = prepareParticipants(worldState, options.pruneOffCorridor === true);
  const thirdParty = options.thirdPartyInteractions !== false;
  const nominal = simulateNominal(P, ego, H, dt, thirdParty);
  const probabilistic = model !== WORLD_MODEL_IDS.DETERMINISTIC;
  const residual = probabilistic ? options.residualModel ?? null : null;
  const alternates = new Array(P.length).fill(null);
  const phantoms = new Array(P.length).fill(null);
  const cutLogits = residual ? applyResidualCorrections(residual, worldState, P, nominal, H, dt) : null;
  if (probabilistic) {
    const orderIdx = P.orderIdx;
    const maxAlt = options.maxAlternateParticipants ?? 8;
    let used = 0;
    for (let n = 0; n < orderIdx.length && used < maxAlt; n++) {
      const i = orderIdx[n];
      const spec = chooseAlternate(P[i], worldState, cutLogits ? cutLogits.get(P[i].id) : undefined);
      if (!spec) continue;
      used++;
      alternates[i] = { type: spec.type, weight: spec.weight, traj: simulateAlternate(P, i, spec, ego, H, dt, nominal, thirdParty) };
    }
    if (options.includePhantoms !== false) {
      const zones = Array.isArray(worldState.occlusionZones) ? worldState.occlusionZones : [];
      for (let z = 0; z < zones.length; z++) {
        const zone = zones[z];
        if (zone.phantomEntryProb < 0.12) continue;
        const idx = P.findIndex((p) => p.id === zone.blockerTrackId);
        if (idx < 0 || phantoms[idx]) continue;
        phantoms[idx] = { weight: zone.phantomEntryProb, phantom: buildPhantom(zone, ego, H, dt) };
      }
    }
  }
  const pred = packPrediction(model, worldState, P, ego, H, dt, nominal, alternates, phantoms, residual);
  pred.thirdPartyInteractions = thirdParty;
  return pred;
}

/**
 * Deterministic kinematic world model: constant velocity + bounded decaying acceleration, with
 * realistic trailing-vehicle braking (0.55 s perception-reaction, then 6.8 m/s^2 for cars and
 * 3.4 m/s^2 for heavy trucks/tankers) reacting to the ego (and other vehicles) as leader.
 */
export function predictWorldDeterministicKinematic(worldState, egoStepCommands, horizonSteps, stepDt, options = {}) {
  return predictInternal(WORLD_MODEL_IDS.DETERMINISTIC, worldState, egoStepCommands, horizonSteps, stepDt, options);
}

/**
 * Probabilistic multi-mode world model: per uncertain participant up to three weighted branches
 * (keep-lane, unexpected-brake/cut-in, phantom-occlusion-emergence) with covariance growth
 * sigma(t) = sigma0 + sigmaV t + 0.5 sigmaA t^2. Pass `{ residualModel }` for the learned variant.
 */
export function predictWorldProbabilisticMultiMode(worldState, egoStepCommands, horizonSteps, stepDt, options = {}) {
  const id = options.residualModel ? WORLD_MODEL_IDS.LEARNED : WORLD_MODEL_IDS.PROBABILISTIC;
  return predictInternal(id, worldState, egoStepCommands, horizonSteps, stepDt, options);
}

// ----------------------------------------------------------------------------------------------
// Learned residual world model (24 -> 32 -> 6 TypedArray MLP)
// ----------------------------------------------------------------------------------------------

export const RESIDUAL_INPUT_DIM = 24;
export const RESIDUAL_HIDDEN_DIM = 32;
export const RESIDUAL_OUTPUT_DIM = 6; // [dx, dz, dvx, dvz, logVarPos, cutInLogit]
export const RESIDUAL_HORIZON_S = 2.4;
const RESIDUAL_ANCHOR_FRACTIONS = Object.freeze([0.25, 0.5, 0.75, 1]);
const RESIDUAL_REG_SCALES = Object.freeze([2.0, 2.0, 1.5, 1.5]);

function mulberry32(seed) {
  let a = (seed >>> 0) || 1;
  return () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function gaussian(rng) {
  const u = Math.max(1e-9, rng());
  const v = rng();
  return Math.sqrt(-2 * Math.log(u)) * Math.cos(TWO_PI * v);
}

/**
 * 24 bounded features describing one participant relative to the ego at forecast time fraction
 * `tFrac` (= t / 2.4 s). Residual targets are expressed in the ego frame at observation time.
 */
export function buildResidualFeatures(worldState, p, tFrac, out = new Float32Array(RESIDUAL_INPUT_DIM)) {
  const ego = worldState.ego;
  const road = worldState.road;
  const ch = Math.cos(ego.heading), sh = Math.sin(ego.heading);
  const cRef = Math.cos(road.referenceHeading), sRef = Math.sin(road.referenceHeading);
  const dx = p.x - ego.x, dz = p.z - ego.z;
  const relF = dx * sh + dz * ch;
  const relR = dx * ch - dz * sh;
  const vF = fin(p.vx) * sh + fin(p.vz) * ch;
  const vR = fin(p.vx) * ch - fin(p.vz) * sh;
  const aF = fin(p.ax) * sh + fin(p.az) * ch;
  const aR = fin(p.ax) * ch - fin(p.az) * sh;
  const heavy = Boolean(p.heavy ?? p.isHeavyVehicle);
  const ped = p.kind === "pedestrian";
  const halfRoad = Math.max(2, road.roadWidthM * 0.5);
  const latRoad = road.lateralOffsetM + (dx * cRef - dz * sRef);
  let shadow = 0;
  const zones = worldState.occlusionZones ?? [];
  const pid = p.trackId ?? p.id;
  for (let i = 0; i < zones.length; i++) if (zones[i].blockerTrackId === pid) shadow = Math.max(shadow, zones[i].phantomEntryProb);
  const set = (i, v) => {
    out[i] = clampN(v, -1, 1);
  };
  set(0, relF / 60);
  set(1, relR / 12);
  set(2, (vF - ego.speed) / 20);
  set(3, vR / 6);
  set(4, aF / 6);
  set(5, aR / 3);
  set(6, Math.hypot(fin(p.vx), fin(p.vz)) / 25);
  set(7, Math.sin(fin(p.heading) - ego.heading));
  set(8, Math.cos(fin(p.heading) - ego.heading));
  set(9, (fin(p.width, 1.9) - 1.9) / 1.0);
  set(10, (fin(p.length, 4.5) - 4.5) / 7);
  set(11, heavy ? 1 : 0);
  set(12, ped ? 1 : 0);
  set(13, p.kind === "police" ? 1 : 0);
  set(14, latRoad / halfRoad);
  set(15, (halfRoad - Math.abs(latRoad)) / 10);
  set(16, shadow);
  set(17, ego.speed / OBS_SPEED_REF_MPS);
  set(18, ego.accelMps2 / 10);
  set(19, ego.steer);
  set(20, tFrac);
  set(21, fin(p.positionStdM, 0.3) / 3);
  set(22, fin(p.velocityStdMps, 0.5) / 5);
  set(23, ttcInv(fin(p.ttcS, 6)));
  return out;
}

export class LearnedResidualWorldModel {
  constructor(options = {}) {
    const hidden = options.hiddenDim ?? RESIDUAL_HIDDEN_DIM;
    this.schema = "learned-residual-world-model-v1";
    this.inputDim = RESIDUAL_INPUT_DIM;
    this.hiddenDim = hidden;
    this.outputDim = RESIDUAL_OUTPUT_DIM;
    this.seed = options.seed ?? 1;
    this.trainSteps = 0;
    this.meta = options.meta ?? null;
    this.w1 = new Float32Array(hidden * this.inputDim);
    this.b1 = new Float32Array(hidden);
    this.w2 = new Float32Array(this.outputDim * hidden); // zero: untrained model == constant velocity
    this.b2 = new Float32Array(this.outputDim);
    const rng = mulberry32(this.seed);
    const scale = Math.sqrt(1 / this.inputDim);
    for (let i = 0; i < this.w1.length; i++) this.w1[i] = gaussian(rng) * scale;
    this._act = new Float32Array(hidden);
    this._optimizer = null;
  }

  /** Forward pass: writes [dx, dz, dvx, dvz, logVarPos, cutInLogit] into `out`. */
  predictResidual(features, out = new Float32Array(RESIDUAL_OUTPUT_DIM)) {
    const H = this.hiddenDim, I = this.inputDim, O = this.outputDim;
    const act = this._act;
    for (let h = 0; h < H; h++) {
      let s = this.b1[h];
      const o = h * I;
      for (let i = 0; i < I; i++) s += this.w1[o + i] * features[i];
      act[h] = Math.tanh(s);
    }
    for (let k = 0; k < O; k++) {
      let s = this.b2[k];
      const o = k * H;
      for (let h = 0; h < H; h++) s += this.w2[o + h] * act[h];
      out[k] = s;
    }
    out[0] = clampN(out[0], -8, 8);
    out[1] = clampN(out[1], -8, 8);
    out[2] = clampN(out[2], -6, 6);
    out[3] = clampN(out[3], -6, 6);
    out[4] = clampN(out[4], -3, 3);
    out[5] = clampN(out[5], -8, 8);
    return out;
  }

  _ensureOptimizer() {
    if (this._optimizer) return this._optimizer;
    const mk = (n) => ({ m: new Float32Array(n), v: new Float32Array(n), g: new Float32Array(n) });
    this._optimizer = { w1: mk(this.w1.length), b1: mk(this.b1.length), w2: mk(this.w2.length), b2: mk(this.b2.length) };
    return this._optimizer;
  }

  /**
   * One Adam step on a mini-batch of { input: Float32Array(24), target: Float32Array(6), sigmaKin }.
   * target = [dx, dz, dvx, dvz, (unused), cutInLabel]; sigmaKin is the kinematic position sigma at
   * the forecast time (calibrates logVarPos as a multiplier of the kinematic variance).
   */
  trainStep(samples, options = {}) {
    const lr = options.lr ?? 3e-3;
    const decay = options.weightDecay ?? 1e-5;
    const nllWeight = options.nllWeight ?? 0.3;
    const bceWeight = options.bceWeight ?? 0.5;
    const n = samples.length;
    if (!n) return { loss: 0, regLoss: 0, nllLoss: 0, bceLoss: 0, n: 0 };
    const H = this.hiddenDim, I = this.inputDim, O = this.outputDim;
    const opt = this._ensureOptimizer();
    for (const key of ["w1", "b1", "w2", "b2"]) opt[key].g.fill(0);
    const act = this._act;
    const dOut = new Float64Array(O);
    const dAct = new Float64Array(H);
    let regLoss = 0, nllLoss = 0, bceLoss = 0;
    for (let s = 0; s < n; s++) {
      const x = samples[s].input;
      const y = samples[s].target;
      for (let h = 0; h < H; h++) {
        let v = this.b1[h];
        const o = h * I;
        for (let i = 0; i < I; i++) v += this.w1[o + i] * x[i];
        act[h] = Math.tanh(v);
      }
      const out = new Float64Array(O);
      for (let k = 0; k < O; k++) {
        let v = this.b2[k];
        const o = k * H;
        for (let h = 0; h < H; h++) v += this.w2[o + h] * act[h];
        out[k] = v;
      }
      dOut.fill(0);
      for (let k = 0; k < 4; k++) {
        const err = (out[k] - y[k]) / RESIDUAL_REG_SCALES[k];
        regLoss += err * err;
        dOut[k] = (2 * err) / RESIDUAL_REG_SCALES[k];
      }
      const e2 = (((out[0] - y[0]) ** 2) + ((out[1] - y[1]) ** 2)) / 2;
      const sk2 = Math.max(0.04, (samples[s].sigmaKin ?? 0.5) ** 2);
      const lv = clampN(out[4], -3, 3);
      const ratio = e2 / (sk2 * Math.exp(lv));
      nllLoss += 0.5 * (ratio + lv);
      dOut[4] = out[4] > -3 && out[4] < 3 ? nllWeight * 0.5 * (1 - ratio) : 0;
      const p = sigmoid(out[5]);
      const label = y[5];
      bceLoss += -(label * Math.log(Math.max(1e-6, p)) + (1 - label) * Math.log(Math.max(1e-6, 1 - p)));
      dOut[5] = bceWeight * (p - label);
      dAct.fill(0);
      for (let k = 0; k < O; k++) {
        const d = dOut[k];
        if (d === 0) continue;
        opt.b2.g[k] += d;
        const o = k * H;
        for (let h = 0; h < H; h++) {
          opt.w2.g[o + h] += d * act[h];
          dAct[h] += d * this.w2[o + h];
        }
      }
      for (let h = 0; h < H; h++) {
        const dPre = dAct[h] * (1 - act[h] * act[h]);
        if (dPre === 0) continue;
        opt.b1.g[h] += dPre;
        const o = h * I;
        for (let i = 0; i < I; i++) opt.w1.g[o + i] += dPre * x[i];
      }
    }
    this.trainSteps++;
    const t = this.trainSteps;
    const b1c = 1 - 0.9 ** t, b2c = 1 - 0.999 ** t;
    const apply = (param, o) => {
      for (let i = 0; i < param.length; i++) {
        const g = o.g[i] / n + decay * param[i];
        o.m[i] = 0.9 * o.m[i] + 0.1 * g;
        o.v[i] = 0.999 * o.v[i] + 0.001 * g * g;
        param[i] -= (lr * (o.m[i] / b1c)) / (Math.sqrt(o.v[i] / b2c) + 1e-8);
      }
    };
    apply(this.w1, opt.w1);
    apply(this.b1, opt.b1);
    apply(this.w2, opt.w2);
    apply(this.b2, opt.b2);
    return {
      loss: (regLoss + nllWeight * nllLoss + bceWeight * bceLoss) / n,
      regLoss: regLoss / n,
      nllLoss: nllLoss / n,
      bceLoss: bceLoss / n,
      n,
    };
  }

  /** Mean loss over samples without updating parameters. */
  evaluateLoss(samples) {
    const out = new Float32Array(RESIDUAL_OUTPUT_DIM);
    let reg = 0, bce = 0;
    for (let s = 0; s < samples.length; s++) {
      this.predictResidual(samples[s].input, out);
      for (let k = 0; k < 4; k++) reg += ((out[k] - samples[s].target[k]) / RESIDUAL_REG_SCALES[k]) ** 2;
      const p = sigmoid(out[5]);
      const label = samples[s].target[5];
      bce += -(label * Math.log(Math.max(1e-6, p)) + (1 - label) * Math.log(Math.max(1e-6, 1 - p)));
    }
    const n = Math.max(1, samples.length);
    return { regLoss: reg / n, bceLoss: bce / n };
  }

  /** Shuffled mini-batch training loop. Deterministic for a fixed seed. */
  fit(samples, options = {}) {
    const epochs = options.epochs ?? 20;
    const batchSize = options.batchSize ?? 64;
    const rng = mulberry32((options.seed ?? this.seed) + 17);
    const order = Array.from({ length: samples.length }, (_, i) => i);
    let last = null;
    for (let e = 0; e < epochs; e++) {
      for (let i = order.length - 1; i > 0; i--) {
        const j = Math.floor(rng() * (i + 1));
        [order[i], order[j]] = [order[j], order[i]];
      }
      for (let b = 0; b < order.length; b += batchSize) {
        const batch = [];
        for (let k = b; k < Math.min(order.length, b + batchSize); k++) batch.push(samples[order[k]]);
        last = this.trainStep(batch, options);
      }
    }
    return last;
  }

  toJSON() {
    const r = (arr) => Array.from(arr, (v) => Number(v.toPrecision(7)));
    return {
      schema: this.schema,
      version: EMERGENCY_INTELLIGENCE_VERSION,
      inputDim: this.inputDim,
      hiddenDim: this.hiddenDim,
      outputDim: this.outputDim,
      seed: this.seed,
      trainSteps: this.trainSteps,
      meta: this.meta,
      w1: r(this.w1),
      b1: r(this.b1),
      w2: r(this.w2),
      b2: r(this.b2),
    };
  }

  static fromJSON(json) {
    if (!json || json.schema !== "learned-residual-world-model-v1") throw new Error("Invalid learned residual world-model checkpoint schema");
    if (json.inputDim !== RESIDUAL_INPUT_DIM || json.outputDim !== RESIDUAL_OUTPUT_DIM) throw new Error("Residual world-model dimensions do not match 24 -> hidden -> 6");
    const model = new LearnedResidualWorldModel({ hiddenDim: json.hiddenDim, seed: json.seed ?? 1, meta: json.meta ?? null });
    if (json.w1.length !== model.w1.length || json.w2.length !== model.w2.length) throw new Error("Residual world-model weight arrays have the wrong length");
    model.w1.set(json.w1);
    model.b1.set(json.b1);
    model.w2.set(json.w2);
    model.b2.set(json.b2);
    model.trainSteps = json.trainSteps ?? 0;
    return model;
  }
}

const _resFeatScratch = new Float32Array(RESIDUAL_INPUT_DIM);
const _resOutScratch = new Float32Array(RESIDUAL_OUTPUT_DIM);

function getCachedResidualDeltas(model, worldState, P, H, dt) {
  let cachedList = _residualCache.get(worldState);
  if (cachedList) {
    for (let c = 0; c < cachedList.length; c++) {
      const hit = cachedList[c];
      if (hit.model === model && hit.P === P && hit.H === H && hit.dt === dt) return hit;
    }
  } else {
    cachedList = [];
    _residualCache.set(worldState, cachedList);
  }
  const logits = new Map();
  const ego = worldState.ego;
  const c0 = Math.cos(ego.heading), s0 = Math.sin(ego.heading);
  const feat = _resFeatScratch;
  const out = _resOutScratch;
  const A = RESIDUAL_ANCHOR_FRACTIONS.length;
  const rows = {
    dx: new Float64Array(A + 1), dz: new Float64Array(A + 1),
    vx: new Float64Array(A + 1), vz: new Float64Array(A + 1), lv: new Float64Array(A + 1),
  };
  const ks = new Int32Array(A + 1);
  for (let a = 0; a < A; a++) ks[a + 1] = Math.max(1, Math.round(RESIDUAL_ANCHOR_FRACTIONS[a] * H));
  const perParticipant = new Array(P.length).fill(null);
  for (let i = 0; i < P.length; i++) {
    const p = P[i];
    if (p.confidence < 0.15) continue;
    let cutLogit = 0;
    for (let a = 0; a < A; a++) {
      const t = ks[a + 1] * dt;
      buildResidualFeatures(worldState, p.src, t / RESIDUAL_HORIZON_S, feat);
      model.predictResidual(feat, out);
      rows.dx[a + 1] = out[0] * c0 + out[1] * s0;
      rows.dz[a + 1] = -out[0] * s0 + out[1] * c0;
      rows.vx[a + 1] = out[2] * c0 + out[3] * s0;
      rows.vz[a + 1] = -out[2] * s0 + out[3] * c0;
      rows.lv[a + 1] = out[4];
      cutLogit = out[5];
    }
    const dx = new Float64Array(H + 1);
    const dz = new Float64Array(H + 1);
    const dvx = new Float64Array(H + 1);
    const dvz = new Float64Array(H + 1);
    const sigScale = new Float64Array(H + 1);
    for (let k = 1; k <= H; k++) {
      let a = 1;
      while (a < A && ks[a] < k) a++;
      const k0 = ks[a - 1], k1 = ks[a];
      const u = k1 > k0 ? (k - k0) / (k1 - k0) : 1;
      dx[k] = rows.dx[a - 1] + u * (rows.dx[a] - rows.dx[a - 1]);
      dz[k] = rows.dz[a - 1] + u * (rows.dz[a] - rows.dz[a - 1]);
      dvx[k] = rows.vx[a - 1] + u * (rows.vx[a] - rows.vx[a - 1]);
      dvz[k] = rows.vz[a - 1] + u * (rows.vz[a] - rows.vz[a - 1]);
      sigScale[k] = Math.exp(0.5 * (rows.lv[a - 1] + u * (rows.lv[a] - rows.lv[a - 1])));
    }
    perParticipant[i] = { dx, dz, dvx, dvz, sigScale };
    logits.set(p.id, cutLogit);
  }
  const entry = { model, P, H, dt, perParticipant, logits };
  cachedList.push(entry);
  return entry;
}

function applyResidualCorrections(model, worldState, P, nominal, H, dt) {
  const { perParticipant, logits } = getCachedResidualDeltas(model, worldState, P, H, dt);
  for (let i = 0; i < P.length; i++) {
    const d = perParticipant[i];
    if (!d) continue;
    const tr = nominal[i];
    for (let k = 1; k <= H; k++) {
      tr.x[k] += d.dx[k];
      tr.z[k] += d.dz[k];
      tr.vx[k] += d.dvx[k];
      tr.vz[k] += d.dvz[k];
      tr.sigma[k] *= d.sigScale[k];
      tr.speed[k] = Math.hypot(tr.vx[k], tr.vz[k]);
    }
  }
  return logits;
}

// ----------------------------------------------------------------------------------------------
// Prediction-accuracy evaluation (prediction error is measured separately from decision error)
// ----------------------------------------------------------------------------------------------

export const WORLD_MODEL_CONDITIONS = Object.freeze([
  "nominal",
  "unexpected-braking",
  "unexpected-lane-change",
  "delayed-observation",
  "partial-occlusion",
  "sensor-noise",
]);

const SYNTH_ROAD = Object.freeze({ id: "synthetic-avenue", axis: "z", fixed: 0, min: -400, max: 800, width: 16, laneOffsetM: 3.7 });

function buildSyntheticEpisode(seed, condition, frameCount, dtS) {
  const rng = mulberry32(seed);
  const R = (a, b) => a + (b - a) * rng();
  const vEgo = R(12, 20);
  const egoX = R(-0.5, 0.5);
  const headway = R(1.0, 2.8);
  const side = rng() < 0.5 ? 1 : -1;
  const actors = [
    { id: "lead", kind: "vehicle", x: egoX, z: vEgo * headway + 6, vx: 0, vz: vEgo - R(0, 5), width: 1.9, length: 4.5 },
    { id: "neighbor", kind: "vehicle", x: egoX + side * 3.6, z: R(2, 26), vx: 0, vz: vEgo + R(-3, 2), width: 1.9, length: 4.5 },
    { id: "follower", kind: "vehicle", x: egoX, z: -R(14, 28), vx: 0, vz: vEgo + R(0, 5), width: 1.9, length: 4.5 },
    { id: "walker", kind: "pedestrian", x: egoX + (rng() < 0.5 ? 1 : -1) * R(5, 8), z: R(20, 40), vx: (rng() < 0.5 ? 1 : -1) * R(0, 1.3), vz: 0, width: 0.7, length: 0.7 },
  ];
  const lead = actors[0], neighbor = actors[1];
  let brakeAt = Infinity, brakeDecel = 0, cutAt = Infinity, cutSpeed = 0;
  if (condition === "unexpected-braking") {
    if (rng() < (headway < 1.8 ? 0.85 : 0.2)) {
      brakeAt = R(0.4, 1.4);
      brakeDecel = R(4, 7);
    }
  } else if (condition === "unexpected-lane-change") {
    const ahead = neighbor.z > 3 && neighbor.z < 24;
    if (rng() < (ahead ? 0.85 : 0.15)) {
      cutAt = R(0.3, 1.2);
      cutSpeed = R(1.8, 2.8);
    }
  }
  let blocker = null, hidden = null, emergeAt = Infinity;
  if (condition === "partial-occlusion") {
    neighbor.x = egoX - side * 3.6;
    blocker = { id: "blocker", kind: "heavy-tanker", x: egoX + side * 3.4, z: R(20, 30), vx: 0, vz: 0, width: 2.5, length: 8, isHeavyVehicle: true };
    hidden = { id: "hidden-walker", kind: "pedestrian", x: blocker.x + side * 0.1, z: blocker.z + 5.5, vx: 0, vz: 0, width: 0.7, length: 0.7 };
    emergeAt = R(0.8, 1.8);
    actors.push(blocker);
  }
  const sigmaPos = condition === "sensor-noise" ? 0.7 : 0.25;
  const sigmaVel = condition === "sensor-noise" ? 1.4 : 0.35;
  const delayS = condition === "delayed-observation" ? 0.3 : 0;
  const delayFrames = Math.round(delayS / dtS);
  const truthHistory = [];
  const frames = [];
  const sim = actors.map((a) => ({ ...a }));
  const hid = hidden ? { ...hidden } : null;
  const tick0 = 600;
  for (let f = 0; f < frameCount; f++) {
    const t = f * dtS;
    if (f > 0) {
      for (const a of sim) {
        if (a.id === "lead" && t >= brakeAt) a.vz = Math.max(2, a.vz - brakeDecel * dtS);
        if (a.id === "neighbor" && t >= cutAt) {
          const dir = Math.sign(egoX - a.x);
          if (Math.abs(egoX - a.x) > 0.05) {
            const step = Math.min(cutSpeed * dtS, Math.abs(egoX - a.x));
            a.x += dir * step;
            a.vx = dir * cutSpeed;
          } else a.vx = 0;
        } else {
          a.x += a.vx * dtS;
        }
        a.z += a.vz * dtS;
      }
      if (hid) {
        if (t >= emergeAt) hid.vx = -side * 1.4;
        hid.x += hid.vx * dtS;
        hid.z += hid.vz * dtS;
      }
    }
    const egoNow = { x: egoX, z: vEgo * t, heading: 0, speed: vEgo };
    const snap = sim.map((a) => ({ ...a }));
    const hidSnap = hid ? { ...hid } : null;
    truthHistory.push({ actors: snap, hidden: hidSnap, ego: egoNow });
    const obs = truthHistory[Math.max(0, f - delayFrames)];
    const estimated = [];
    for (const a of obs.actors) {
      estimated.push({
        trackId: actors.findIndex((q) => q.id === a.id) + 1,
        kind: a.kind,
        x: a.x + a.vx * delayS + gaussian(rng) * sigmaPos,
        z: a.z + a.vz * delayS + gaussian(rng) * sigmaPos,
        vx: a.vx + gaussian(rng) * sigmaVel,
        vz: a.vz + gaussian(rng) * sigmaVel,
        width: a.width, length: a.length,
        isHeavyVehicle: a.isHeavyVehicle,
        positionStdM: sigmaPos + (delayS > 0 ? 0.35 : 0) + (condition === "sensor-noise" ? 0.3 : 0),
        velocityStdMps: sigmaVel + (delayS > 0 ? 0.4 : 0),
        ageS: delayS,
        confidence: 0.85,
      });
    }
    if (hidSnap && t >= emergeAt + 0.3) {
      estimated.push({
        trackId: 99, kind: "pedestrian", x: hidSnap.x + gaussian(rng) * sigmaPos, z: hidSnap.z + gaussian(rng) * sigmaPos,
        vx: hidSnap.vx, vz: hidSnap.vz, width: 0.7, length: 0.7, positionStdM: 0.3, velocityStdMps: 0.4, confidence: 0.8,
      });
    }
    const worldState = createWorldStateFromParticipants({
      ego: { x: egoNow.x, z: egoNow.z, heading: 0, speed: vEgo },
      participants: estimated,
      roads: [SYNTH_ROAD],
      tick: tick0 + Math.round((f * dtS) / STEP),
      tS: f * dtS,
      dtS,
    });
    const truthParticipants = snap.map((a) => ({ id: a.id, x: a.x, z: a.z, vx: a.vx, vz: a.vz }));
    if (hidSnap && t >= emergeAt + 0.3) truthParticipants.push({ id: "hidden-walker", x: hidSnap.x, z: hidSnap.z, vx: hidSnap.vx, vz: hidSnap.vz, estimatedTrackId: 99 });
    frames.push({
      tS: t,
      worldState,
      truth: {
        ego: egoNow,
        participants: truthParticipants,
        hiddenEntrants: hidSnap && t < emergeAt + 0.3 ? [{ id: "hidden-walker", x: hid.x, z: hid.z, tEmergeS: emergeAt + 0.3 }] : [],
      },
    });
  }
  return { id: `${condition}-${seed}`, condition, dtS, seed, frames };
}

/**
 * Deterministic synthetic episodes for the five stress conditions (+ nominal). The scripted
 * events (hard lead braking, cut-ins) are statistically tied to observable features so that a
 * residual model can learn them; this is a self-test / pre-training dataset, not a benchmark.
 */
export function createSyntheticWorldModelEpisodes(options = {}) {
  const seed = options.seed ?? 1;
  const perCondition = options.perCondition ?? 6;
  const frames = options.frames ?? 30;
  const dtS = options.dtS ?? 0.1;
  const conditions = options.conditions ?? WORLD_MODEL_CONDITIONS;
  const episodes = [];
  for (let c = 0; c < conditions.length; c++) {
    for (let n = 0; n < perCondition; n++) {
      episodes.push(buildSyntheticEpisode(seed * 7919 + c * 131 + n * 17 + 5, conditions[c], frames, dtS));
    }
  }
  return episodes;
}

function associateTruth(worldState, truthParticipants, gateM = 5) {
  const pairs = [];
  const parts = worldState.participants;
  for (let i = 0; i < parts.length; i++) {
    for (let j = 0; j < truthParticipants.length; j++) {
      const t = truthParticipants[j];
      const d = Math.hypot(parts[i].x - t.x, parts[i].z - t.z);
      if (d <= gateM) pairs.push({ i, j, d });
    }
  }
  pairs.sort((a, b) => a.d - b.d);
  const usedI = new Set(), usedJ = new Set(), map = new Map();
  for (const p of pairs) {
    if (usedI.has(p.i) || usedJ.has(p.j)) continue;
    usedI.add(p.i);
    usedJ.add(p.j);
    map.set(p.i, truthParticipants[p.j].id);
  }
  return map;
}

/**
 * Turn episodes into residual training samples: for each estimated participant and anchor time
 * the constant-velocity prediction error (ego frame at observation time) is the regression target.
 */
export function buildResidualTrainingSamples(episodes, options = {}) {
  const anchors = options.anchorsS ?? [0.4, 0.8, 1.2, 1.6, 2.0, 2.4];
  const stride = options.frameStride ?? 2;
  const maxSamples = options.maxSamples ?? 20000;
  const samples = [];
  for (let e = 0; e < episodes.length && samples.length < maxSamples; e++) {
    const ep = episodes[e];
    const dtF = ep.dtS;
    for (let f = 0; f < ep.frames.length; f += stride) {
      const frame = ep.frames[f];
      const ws = frame.worldState;
      const assoc = associateTruth(ws, frame.truth.participants);
      const c0 = Math.cos(ws.ego.heading), s0 = Math.sin(ws.ego.heading);
      const cRef = Math.cos(ws.road.referenceHeading), sRef = Math.sin(ws.road.referenceHeading);
      for (const [pi, truthId] of assoc) {
        const p = ws.participants[pi];
        for (let a = 0; a < anchors.length; a++) {
          const tA = anchors[a];
          const fk = f + Math.round(tA / dtF);
          if (fk >= ep.frames.length) continue;
          const tr = ep.frames[fk].truth.participants.find((q) => q.id === truthId);
          if (!tr) continue;
          const ex = tr.x - (p.x + p.vx * tA), ez = tr.z - (p.z + p.vz * tA);
          const evx = tr.vx - p.vx, evz = tr.vz - p.vz;
          const relLat = (p.x - ws.ego.x) * cRef - (p.z - ws.ego.z) * sRef;
          const latDisp = ex * cRef - ez * sRef;
          const toward = -Math.sign(relLat || 1);
          const label = toward * latDisp >= 0.8 && Math.abs(relLat) < 7 && p.kind !== "pedestrian" ? 1 : 0;
          const sigmaA = p.kind === "pedestrian" ? MODEL_CONSTANTS.sigmaAccelPedestrianMps2 : MODEL_CONSTANTS.sigmaAccelVehicleMps2;
          samples.push({
            input: buildResidualFeatures(ws, p, tA / RESIDUAL_HORIZON_S, new Float32Array(RESIDUAL_INPUT_DIM)),
            target: Float32Array.of(ex * c0 - ez * s0, ex * s0 + ez * c0, evx * c0 - evz * s0, evx * s0 + evz * c0, 0, label),
            sigmaKin: Math.min(MODEL_CONSTANTS.maxSigmaM, p.positionStdM + p.velocityStdMps * tA + 0.5 * sigmaA * tA * tA),
          });
        }
      }
    }
  }
  return samples;
}

function normalizeModelSpecs(worldModels) {
  const specs = [];
  const add = (id, v) => {
    if (v instanceof LearnedResidualWorldModel) specs.push({ id, kind: "learned", residualModel: v });
    else if (typeof v === "function") specs.push({ id, kind: "custom", fn: v });
    else if (v === true || typeof v === "string") {
      const kind = typeof v === "string" ? v : id;
      specs.push({ id, kind: /determin/i.test(kind) ? "deterministic" : "probabilistic" });
    } else if (v && typeof v === "object") {
      specs.push({ id: v.id ?? id, kind: v.kind ?? (v.residualModel ? "learned" : /determin/i.test(id) ? "deterministic" : "probabilistic"), residualModel: v.residualModel, fn: v.fn, options: v.options });
    }
  };
  if (Array.isArray(worldModels)) worldModels.forEach((v, i) => add(v?.id ?? `model-${i}`, v));
  else if (worldModels && typeof worldModels === "object" && !(worldModels instanceof LearnedResidualWorldModel)) {
    for (const [id, v] of Object.entries(worldModels)) add(id, v);
  } else if (worldModels instanceof LearnedResidualWorldModel) add("learned-residual", worldModels);
  if (!specs.length) {
    add("deterministic", true);
    add("probabilistic", true);
  }
  return specs;
}

function newAccumulator() {
  return { n: 0, posSq: 0, velSq: 0, nll: 0, minModeSq: 0, hiddenTotal: 0, hiddenCovered: 0, horizonErr: new Float64Array(64), horizonN: new Int32Array(64) };
}

function finishAccumulator(acc) {
  const n = Math.max(1, acc.n);
  return {
    samples: acc.n,
    positionRmseM: Math.sqrt(acc.posSq / n),
    minModePositionRmseM: Math.sqrt(acc.minModeSq / n),
    velocityRmseMps: Math.sqrt(acc.velSq / n),
    nll: acc.nll / n,
    occlusionRecall: acc.hiddenTotal > 0 ? acc.hiddenCovered / acc.hiddenTotal : null,
    occlusionEntrants: acc.hiddenTotal,
  };
}

function mixtureStats(pred, pIdx, k) {
  const part = pred.participants[pIdx];
  let mx = 0, mz = 0, mvx = 0, mvz = 0;
  for (let b = 0; b < part.branches.length; b++) {
    const br = part.branches[b];
    mx += br.weight * br.x[k];
    mz += br.weight * br.z[k];
    mvx += br.weight * br.vx[k];
    mvz += br.weight * br.vz[k];
  }
  return { mx, mz, mvx, mvz, branches: part.branches };
}

/**
 * Measure world-model PREDICTION error (position/velocity RMSE, mixture NLL, occlusion recall)
 * per model and per stress condition, independent of any decision made with the predictions.
 *
 * episodes[].frames[] = { tS, worldState, truth: { ego, participants: [{id,x,z,vx,vz}], hiddenEntrants } }
 * worldModels: { name: true | "deterministic" | "probabilistic" | LearnedResidualWorldModel |
 *                { kind, residualModel } | fn(worldState, egoSteps, H, dt) -> prediction }
 */
export function evaluateWorldModelPredictionAccuracy(episodes, worldModels, options = {}) {
  const specs = normalizeModelSpecs(worldModels);
  const horizonS = options.horizonS ?? 2.4;
  const stride = options.frameStride ?? 2;
  const perModel = {};
  for (const spec of specs) {
    const overall = newAccumulator();
    const byCondition = new Map();
    for (let e = 0; e < episodes.length; e++) {
      const ep = episodes[e];
      const dtF = ep.dtS;
      let acc = byCondition.get(ep.condition);
      if (!acc) {
        acc = newAccumulator();
        byCondition.set(ep.condition, acc);
      }
      for (let f = 0; f < ep.frames.length - 1; f += stride) {
        const frame = ep.frames[f];
        const ws = frame.worldState;
        const H = Math.min(Math.round(horizonS / dtF), ep.frames.length - 1 - f);
        if (H < 1) continue;
        const egoSteps = [];
        for (let k = 1; k <= H; k++) {
          const eg = ep.frames[f + k].truth.ego;
          egoSteps.push({ x: eg.x, z: eg.z, heading: eg.heading, speed: eg.speed });
        }
        let pred;
        if (spec.kind === "deterministic") pred = predictWorldDeterministicKinematic(ws, egoSteps, H, dtF, spec.options ?? {});
        else if (spec.kind === "custom") pred = spec.fn(ws, egoSteps, H, dtF);
        else pred = predictWorldProbabilisticMultiMode(ws, egoSteps, H, dtF, { ...(spec.options ?? {}), residualModel: spec.residualModel ?? null });
        const assoc = associateTruth(ws, frame.truth.participants);
        for (let pi = 0; pi < pred.participants.length; pi++) {
          const idx = pred.participants[pi].index;
          const truthId = assoc.get(idx);
          if (truthId === undefined) continue;
          for (let k = 1; k <= H; k++) {
            const tr = ep.frames[f + k].truth.participants.find((q) => q.id === truthId);
            if (!tr) continue;
            const { mx, mz, mvx, mvz, branches } = mixtureStats(pred, pi, k);
            const ex = mx - tr.x, ez = mz - tr.z;
            const dp = ex * ex + ez * ez;
            const dv = (mvx - tr.vx) ** 2 + (mvz - tr.vz) ** 2;
            let like = 0;
            let minD = Infinity;
            for (let b = 0; b < branches.length; b++) {
              const br = branches[b];
              const s = Math.max(0.1, br.sigma[k]);
              const d2 = (br.x[k] - tr.x) ** 2 + (br.z[k] - tr.z) ** 2;
              if (d2 < minD) minD = d2;
              like += br.weight * Math.exp(-d2 / (2 * s * s)) / (TWO_PI * s * s);
            }
            const nll = -Math.log(Math.max(1e-300, like));
            for (const a of [overall, acc]) {
              a.n++;
              a.posSq += dp;
              a.velSq += dv;
              a.minModeSq += minD;
              a.nll += nll;
              a.horizonErr[k] += Math.sqrt(dp);
              a.horizonN[k]++;
            }
          }
        }
        // Occlusion recall: was an emerging hidden entrant covered by an occlusion zone beforehand?
        const hiddens = frame.truth.hiddenEntrants ?? [];
        for (const h of hiddens) {
          if (h.tEmergeS - frame.tS < 0 || h.tEmergeS - frame.tS > horizonS + 1e-9) continue;
          let covered = false;
          for (const z of ws.occlusionZones ?? []) {
            if (z.phantomEntryProb < 0.05) continue;
            if (Math.hypot(z.anchorX - h.x, z.anchorZ - h.z) <= 3.5) covered = true;
          }
          for (const a of [overall, acc]) {
            a.hiddenTotal++;
            if (covered) a.hiddenCovered++;
          }
        }
      }
    }
    const conditions = {};
    for (const [name, acc] of byCondition) conditions[name] = finishAccumulator(acc);
    const profile = [];
    for (let k = 1; k < 64; k++) if (overall.horizonN[k] > 0) profile.push({ step: k, meanPositionErrorM: overall.horizonErr[k] / overall.horizonN[k] });
    perModel[spec.id] = { kind: spec.kind, overall: finishAccumulator(overall), byCondition: conditions, errorByHorizonStep: profile };
  }
  return {
    schema: "world-model-prediction-accuracy-v1",
    horizonS,
    note: "Prediction error only (no decision logic involved); decision error is measured by the benchmark harness.",
    conditions: Array.from(new Set(episodes.map((e) => e.condition))),
    episodes: episodes.length,
    perModel,
  };
}
