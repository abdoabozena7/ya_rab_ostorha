import { STEP, VEHICLE, clamp } from "../core/config.js";
import {
  angleDelta,
  bodyOnRoad,
  distance,
  isDiagonalRoad,
  overlaps,
  pointOnRoad,
  roadFrame,
  roadIntersection,
  roadPointAt,
  roadProject,
} from "../core/geometry.js";
import { METRO_CITY_CURBS, isPoseSupportedWithCurbs } from "../core/pako-curb.js";
import { NITRO_SPEC, pursuitCommand, validatePursuitAction } from "../core/pursuit-controls.js";
import { integrateVehicle, vehicleProbe, vehicleProbeInto } from "../core/vehicle.js";
import {
  PURSUIT_LONG_RANGE_M,
  PURSUIT_SCAN_RAYS,
  PURSUIT_SCAN_RANGE_M,
  PURSUIT_SCAN_TICKS,
  forecastPursuitSurface,
} from "../signal_processing/pursuit-scanner.js";
import {
  cityPursuitRolloutPose,
  getAsphaltEffectiveCurb,
  stepCityPursuitPose,
  usesCityPursuitRollout,
} from "./pako-evasive-control.js";
import { guardDispatchAction, requireDispatchScan } from "./pursuit-shield.js";
import { certifyActionWithPhysicsBarrier } from "./physics-barrier-agent.js";
import { curbRecoveryHeading, isPursuitPoseStalled } from "./relative-kinematics.js";
import {
  analyzePursuitNitroUrgency,
  decideTacticalNitro,
  isSteeredNitroCorridorViable,
  reserveNitroTurnGrip,
} from "./tactical-nitro-agent.js";
import {
  MODEL_SEARCH_STEER_DELTAS,
  evaluateTacticalDecisionPotentials,
  preservesPpoSteering,
  selectApproachingLaneLead,
  selectHeadOnInterceptor,
  shouldForbidReverseUnderRearClosing,
} from "./model-guided-search.js";

export const HYBRID_ESCAPE_PLANNER_ID = "hybrid-escape-planner-v1";
export const HYBRID_ESCAPE_PLANNER_V2 = "hybrid-escape-planner-v2";

export const TACTICAL_ESCAPE_MODES = Object.freeze([
  "OPEN_SPRINT",
  "GAP_THREAD",
  "CHICANE_WEAVE",
  "ENCIRCLEMENT_BREAKOUT",
  "LOS_EVASIVE_TURN",
  "PEDESTRIAN_SAFE_BYPASS",
]);

const LEGACY_TACTICAL_MODES = Object.freeze([
  "OPEN_SPRINT",
  "GAP_THREAD",
  "ENCIRCLEMENT_BREAKOUT",
  "LOS_EVASIVE_TURN",
  "PEDESTRIAN_SAFE_BYPASS",
]);

const RAY_STEP = (Math.PI * 2) / PURSUIT_SCAN_RAYS;
const ROLLOUT_DT = 0.05;
const ROLLOUT_TICKS_PER_STEP = Math.max(1, Math.round(ROLLOUT_DT / STEP));
const ROLLOUT_STEPS = 30; // 30 * 0.05s = 1.50s receding horizon
const S_CURVE_OFFSETS_M = Object.freeze([
  -4.2, -3.4, -2.7, -2.0, -1.3, -0.6, 0.6, 1.3, 2.0, 2.7, 3.4, 4.2,
]);
const REVERSE_J_TURN_STEERS_V1 = Object.freeze([-1.0, -0.6, 0, 0.6, 1.0]);
const REVERSE_J_TURN_STEERS_V2 = Object.freeze([-1.0, -0.65, 0, 0.65, 1.0]);
const CORRIDOR_STATIONS_M = Object.freeze([6.5, 11.0, 15.5, 20.5, 25.5, 31.0, 36.5]);
const LABYRINTH_SPEED_CAPS_MPS = Object.freeze([17.5, 13.5, 10.2, 7.8]);
const CHICANE_DOUBLETS_M = Object.freeze([
  [2.85, -1.25],
  [-2.85, 1.25],
  [2.9, -2.2],
  [-2.9, 2.2],
]);
const SLIP_TIMING_OFFSETS_M = Object.freeze([-3.3, -2.2, 2.2, 3.3]);
const CURB_POCKET_MAX_SPEED_MPS = 3.5;
const CURB_POCKET_NOSE_OUT_MIN = 0.35;
const CURB_POCKET_TURN_MARGIN_M = 0.6;
const FORWARD_DEADLOCK_SCANS = 6;

// Reverse steer (-1/+1) that yaws a nose-out, room-starved body toward the road axis, or 0 when the
// body can simply drive forward back onto the carriageway.
export function detectCurbPocketRevSteer(player, worldModel) {
  const rc = worldModel.roadCtx;
  if (!rc?.road || (Math.abs(player.speed ?? 0) >= CURB_POCKET_MAX_SPEED_MPS && !worldModel.poseStalled)) return 0;
  if (worldModel.rearClearM < worldModel.halfL + 1.0) return 0;
  const delta = rc.roadHeadingDelta;
  const outwardSign = Math.sign(rc.egoRightFromCenterM) || 1;
  if (-outwardSign * Math.sin(delta) <= CURB_POCKET_NOSE_OUT_MIN) return 0;
  const wheelbase = Math.max(1.6, player.spec?.wheelbase ?? VEHICLE.wheelbase);
  const turnRadiusM = (wheelbase / Math.tan(player.spec?.maxSteer ?? VEHICLE.maxSteer)) * 1.15;
  const roomM = rc.roadWidthM * 0.5 - worldModel.halfW - Math.abs(rc.egoRightFromCenterM);
  const needM = turnRadiusM * (1 - Math.cos(delta)) + CURB_POCKET_TURN_MARGIN_M;
  return roomM < needM ? (delta > 0 ? -1 : 1) : 0;
}

const plannerStates = new WeakMap();
const _rollPoseA = {};
const _rollPoseB = {};
const _sampledPosesScratch = Array.from({ length: 12 }, () => ({
  x: 0,
  z: 0,
  heading: 0,
  speed: 0,
}));
const _sliceProbe = { type: "vehicle", x: 0, z: 0, heading: 0, width: 1.85, length: 4.2 };

function makeAction(steer, throttle, brake, gear, nitro = 0) {
  const s = Number.isFinite(steer) ? (Math.abs(steer) < 1e-6 ? 0 : clamp(steer, -1, 1)) : 0;
  const t = Number.isFinite(throttle) ? (throttle <= 1e-6 ? 0 : clamp(throttle, 0, 1)) : 0;
  const b = Number.isFinite(brake) ? (brake <= 1e-6 ? 0 : clamp(brake, 0, 1)) : 0;
  const g = gear === -1 ? -1 : 1;
  if (nitro >= 0.5 && b === 0 && g === 1 && t > 0) {
    return { steer: s, throttle: t, brake: b, gear: g, nitro: 1 };
  }
  return { steer: s, throttle: b > 0 ? 0 : t, brake: b, gear: g };
}

function stripNitro(action) {
  if (!action || !Object.prototype.hasOwnProperty.call(action, "nitro")) return action;
  return {
    steer: action.steer,
    throttle: action.throttle,
    brake: action.brake,
    gear: action.gear,
  };
}

function wedgeBucketKey(action) {
  if (!action) return null;
  const s = action.steer ?? 0;
  const sb = s < -0.58 ? -2 : s < -0.16 ? -1 : s <= 0.16 ? 0 : s <= 0.58 ? 1 : 2;
  return `${action.gear === -1 ? -1 : 1}:${sb}`;
}

function isActionWedged(state, action, tick) {
  if (!state?.wedgedUntilTick || !action || action.brake > 0 || (action.throttle ?? 0) <= 0.1) return false;
  const key = wedgeBucketKey(action);
  return key !== null && (state.wedgedUntilTick[key] ?? -1) > tick;
}

function getPlannerState(obsWorld) {
  const key = obsWorld?.pursuit?.gta ?? obsWorld?.player ?? obsWorld;
  const tick = obsWorld?.tick ?? 0;
  const player = obsWorld?.player;
  let state = plannerStates.get(key);
  if (!state || tick < state.lastTick) {
    state = {
      lastTick: tick,
      episodeOrigin: player ? { x: player.x, z: player.z } : { x: 0, z: 0 },
      pocketOrigin: player ? { x: player.x, z: player.z } : { x: 0, z: 0 },
      pocketActive: false,
      startedInSiegePocket: false,
      jTurnCommit: null,
      jTurnCooldownUntilTick: -1,
      unpinCommit: null,
      sealedTrap: null,
      activeChicane: null,
      sealedState: null,
      lastAction: null,
      lastTacticalMode: null,
      stalledScans: 0,
      revFailScans: 0,
      fwdFailScans: 0,
      revFailTick: -9999,
      revBlockedRearM: 0,
      lastRearClearM: PURSUIT_SCAN_RANGE_M,
      lastFrontClearM: PURSUIT_SCAN_RANGE_M,
      anchorStallScans: 0,
      stallAnchor: player ? { x: player.x, z: player.z } : { x: 0, z: 0 },
      prevScanPose: player
        ? { x: player.x, z: player.z, heading: player.heading ?? 0, speed: player.speed ?? 0 }
        : null,
      observedPatrolMotion: [],
      prevPoliceClusters: null,
      prevPoliceClustersTick: -1,
      prevPoliceEgoPose: null,
      prevHealth: player?.health ?? 260,
      recentHullHitTick: -9999,
      wedgeCounts: {},
      wedgedUntilTick: {},
    };
    if (key && typeof key === "object") plannerStates.set(key, state);
  }
  return state;
}

function isRuntimeClosureStatic(body, closures, roadblockBarrier) {
  return Boolean(
    !body ||
    (closures && closures.has(body)) ||
    body === roadblockBarrier ||
    body.gtaRoadblock ||
    body.kind === "roadblock" ||
    (typeof body.id === "string" &&
      (body.id.startsWith("street-pursuit-") || body.id.includes("roadblock"))),
  );
}

const declaredStaticGridCache = new WeakMap();
const crazyStaticSetCache = new WeakMap();
const DECLARED_GRID_CELL_M = 32;
const SUPPORT_ON_ASPHALT = Object.freeze({ supported: true, onAsphalt: true });
const SUPPORT_CURB = Object.freeze({ supported: true, onAsphalt: false });
const SUPPORT_NONE = Object.freeze({ supported: false, onAsphalt: false });
const _narrowSupportProbe = { type: "vehicle", x: 0, z: 0, heading: 0, width: 1.33, length: 4.2 };
const _sampledPosesViews = Array.from({ length: _sampledPosesScratch.length + 1 }, (_, len) =>
  _sampledPosesScratch.slice(0, len),
);

function getDeclaredStaticGrid(declared) {
  let cached = declaredStaticGridCache.get(declared);
  if (cached && cached.len === declared.length) return cached;
  const cells = new Map();
  let maxHalfSpan = 4;
  for (let i = 0; i < declared.length; i++) {
    const s = declared[i];
    if (!s) continue;
    const halfSpan = ((s.width ?? 4) + (s.length ?? 4)) * 0.5;
    if (halfSpan > maxHalfSpan) maxHalfSpan = halfSpan;
    const x0 = Math.floor((s.x - halfSpan) / DECLARED_GRID_CELL_M);
    const x1 = Math.floor((s.x + halfSpan) / DECLARED_GRID_CELL_M);
    const z0 = Math.floor((s.z - halfSpan) / DECLARED_GRID_CELL_M);
    const z1 = Math.floor((s.z + halfSpan) / DECLARED_GRID_CELL_M);
    for (let cx = x0; cx <= x1; cx++) {
      for (let cz = z0; cz <= z1; cz++) {
        const key = (cx << 16) ^ (cz & 0xffff);
        let bucket = cells.get(key);
        if (!bucket) {
          bucket = [];
          cells.set(key, bucket);
        }
        bucket.push(s);
      }
    }
  }
  cached = { len: declared.length, cells, maxHalfSpan, seen: new WeakSet() };
  declaredStaticGridCache.set(declared, cached);
  return cached;
}

function getCrazyPresentSet(obsWorld) {
  if (!obsWorld.pursuit?.crazy || !Array.isArray(obsWorld.statics)) return null;
  const key = obsWorld.staticIndex ?? obsWorld.statics;
  let cached = crazyStaticSetCache.get(key);
  if (!cached || cached.len !== obsWorld.statics.length) {
    cached = { len: obsWorld.statics.length, set: new Set(obsWorld.statics) };
    crazyStaticSetCache.set(key, cached);
  }
  return cached.set;
}

function collectDeclaredNearStatics(obsWorld, player, radiusM = 58) {
  const closures = obsWorld.pursuit?.closures;
  const roadblockBarrier = obsWorld.pursuit?.gta?.roadblock?.barrier;
  const crazyPresent = getCrazyPresentSet(obsWorld);
  const declared =
    obsWorld.pursuit?.staticOverlay?.permanent ??
    obsWorld.district?.statics ??
    null;
  const px = player.x;
  const pz = player.z;
  const out = [];

  if (declared && declared.length > 96) {
    const grid = getDeclaredStaticGrid(declared);
    const pad = radiusM + 2;
    const x0 = Math.floor((px - pad) / DECLARED_GRID_CELL_M);
    const x1 = Math.floor((px + pad) / DECLARED_GRID_CELL_M);
    const z0 = Math.floor((pz - pad) / DECLARED_GRID_CELL_M);
    const z1 = Math.floor((pz + pad) / DECLARED_GRID_CELL_M);
    const seen = new Set();
    for (let cx = x0; cx <= x1; cx++) {
      for (let cz = z0; cz <= z1; cz++) {
        const bucket = grid.cells.get((cx << 16) ^ (cz & 0xffff));
        if (!bucket) continue;
        for (let bi = 0; bi < bucket.length; bi++) {
          const s = bucket[bi];
          if (seen.has(s)) continue;
          seen.add(s);
          if (isRuntimeClosureStatic(s, closures, roadblockBarrier)) continue;
          if (crazyPresent && s.kind === "parked-vehicle" && !crazyPresent.has(s)) continue;
          const halfSpan = ((s.width ?? 4) + (s.length ?? 4)) * 0.5;
          const dx = s.x - px;
          const dz = s.z - pz;
          const reach = radiusM + halfSpan;
          if (Math.abs(dx) > reach || Math.abs(dz) > reach) continue;
          if (dx * dx + dz * dz <= radiusM * radiusM) out.push(s);
        }
      }
    }
    return out;
  }

  const source =
    declared ??
    (obsWorld.staticIndex?.near
      ? obsWorld.staticIndex.near(player, radiusM + 10)
      : (obsWorld.statics ?? []));
  const rSq = radiusM * radiusM;
  for (let i = 0; i < source.length; i++) {
    const s = source[i];
    if (isRuntimeClosureStatic(s, closures, roadblockBarrier)) continue;
    if (crazyPresent && s.kind === "parked-vehicle" && !crazyPresent.has(s)) continue;
    const halfSpan = ((s.width ?? 4) + (s.length ?? 4)) * 0.5;
    const dx = s.x - px;
    const dz = s.z - pz;
    if (Math.abs(dx) > radiusM + halfSpan || Math.abs(dz) > radiusM + halfSpan) {
      continue;
    }
    if (dx * dx + dz * dz <= rSq) out.push(s);
  }
  return out;
}

function isPointOnDrivingAsphalt(px, pz, drivingRoads, margin = -0.05) {
  if (!drivingRoads?.length) return true;
  return pointOnRoad({ x: px, z: pz }, drivingRoads, margin);
}

function boxGapToPoint(pose, px, pz, halfW, halfL) {
  const dx = px - pose.x;
  const dz = pz - pose.z;
  const c = pose._hCached === pose.heading ? pose._cos : Math.cos(pose.heading);
  const s = pose._hCached === pose.heading ? pose._sin : Math.sin(pose.heading);
  const right = Math.abs(dx * c - dz * s) - halfW;
  const forward = Math.abs(dx * s + dz * c) - halfL;
  if (right <= 0 && forward <= 0) return right > forward ? right : forward;
  const rPos = right > 0 ? right : 0;
  const fPos = forward > 0 ? forward : 0;
  return Math.sqrt(rPos * rPos + fPos * fPos);
}

/**
 * Fast zero-allocation 2D OBB separating-axis gap between egoPose and an oriented vehicle box.
 * Returns exact Euclidean separation (> 0) when disjoint, or negative penetration depth (<= 0) when overlapping.
 */
export function orientedVehicleGap(
  egoPose,
  egoHalfW,
  egoHalfL,
  boxX,
  boxZ,
  boxSin,
  boxCos,
  boxHalfW,
  boxHalfL,
) {
  const dx = boxX - egoPose.x;
  const dz = boxZ - egoPose.z;
  const sA = egoPose._hCached === egoPose.heading ? egoPose._sin : Math.sin(egoPose.heading);
  const cA = egoPose._hCached === egoPose.heading ? egoPose._cos : Math.cos(egoPose.heading);
  const cosRel = Math.abs(sA * boxSin + cA * boxCos);
  const sinRel = Math.abs(sA * boxCos - cA * boxSin);

  const dRightA = Math.abs(dx * cA - dz * sA) - (egoHalfW + boxHalfW * cosRel + boxHalfL * sinRel);
  const dFwdA = Math.abs(dx * sA + dz * cA) - (egoHalfL + boxHalfW * sinRel + boxHalfL * cosRel);
  const dRightB = Math.abs(dx * boxCos - dz * boxSin) - (boxHalfW + egoHalfW * cosRel + egoHalfL * sinRel);
  const dFwdB = Math.abs(dx * boxSin + dz * boxCos) - (boxHalfL + egoHalfW * sinRel + egoHalfL * cosRel);

  if (dRightA <= 0 && dFwdA <= 0 && dRightB <= 0 && dFwdB <= 0) {
    const mA = dRightA > dFwdA ? dRightA : dFwdA;
    const mB = dRightB > dFwdB ? dRightB : dFwdB;
    return mA > mB ? mA : mB;
  }
  const gapA =
    dRightA > 0 && dFwdA > 0
      ? Math.sqrt(dRightA * dRightA + dFwdA * dFwdA)
      : dRightA > dFwdA
        ? dRightA
        : dFwdA;
  const gapB =
    dRightB > 0 && dFwdB > 0
      ? Math.sqrt(dRightB * dRightB + dFwdB * dFwdB)
      : dRightB > dFwdB
        ? dRightB
        : dFwdB;
  return gapA > gapB ? gapA : gapB;
}

function intrudesStatic(start, pose, obstacle, margin) {
  if (!overlaps(pose, obstacle, margin)) return false;
  if (!overlaps(start, obstacle, margin)) return true;
  if (![start.width, start.length, obstacle.width, obstacle.length].every(Number.isFinite)) {
    return overlaps(pose, obstacle, 0);
  }
  const h = obstacle.heading ?? 0;
  const args = [start.width * 0.5, start.length * 0.5, obstacle.x, obstacle.z,
    Math.sin(h), Math.cos(h), obstacle.width * 0.5, obstacle.length * 0.5];
  const startGap = orientedVehicleGap(start, ...args);
  const gap = orientedVehicleGap(pose, ...args);
  return gap < Math.min(0, startGap) || gap < startGap - 0.001;
}

function initRolloutPoseScratch(player, target, altBuf) {
  vehicleProbeInto(player, player.speed ?? 0, target);
  vehicleProbeInto(player, player.speed ?? 0, altBuf);
  target.spec = altBuf.spec = player.spec;
  target.maxSpeed = altBuf.maxSpeed = player.maxSpeed;
  target.vehicleModel = altBuf.vehicleModel = player.vehicleModel;
  target.chaseSlipRad = altBuf.chaseSlipRad = player.chaseSlipRad ?? 0;
  target.gtaSlipMps = altBuf.gtaSlipMps = player.gtaSlipMps ?? 0;
  target.gtaYawRate = altBuf.gtaYawRate = player.gtaYawRate ?? 0;
  target.nitroCharge = altBuf.nitroCharge = player.nitroCharge ?? 1;
  target.nitroActive = altBuf.nitroActive = player.nitroActive ?? false;
  target.nitroIntensity = altBuf.nitroIntensity = player.nitroIntensity ?? 0;
  target.nitroSuppressedByPedestrian = altBuf.nitroSuppressedByPedestrian = false;
  return target;
}

const _boostedSpecCache = new WeakMap();
function getBoostedSpec(origSpec) {
  const base = origSpec ?? VEHICLE;
  let cached = _boostedSpecCache.get(base);
  if (!cached) {
    cached = {
      ...base,
      acceleration: (base.acceleration ?? VEHICLE.acceleration) * NITRO_SPEC.accelMultiplier,
    };
    _boostedSpecCache.set(base, cached);
  }
  return cached;
}

function stepKinematicRolloutPose(pose, altBuf, action) {
  if (usesCityPursuitRollout(pose.spec)) {
    const out = stepCityPursuitPose(pose, action, ROLLOUT_TICKS_PER_STEP, pose, 0);
    out._hCached = out.heading;
    out._cos = Math.cos(out.heading);
    out._sin = Math.sin(out.heading);
    return out;
  }
  let cur = pose;
  let dst = altBuf;
  const clean = (action.nitro ?? 0) === 0 ? action : stripNitro(action);
  const boosted = (action.nitro ?? 0) >= 0.5 && clean.gear === 1 && clean.brake === 0 && clean.throttle > 0;
  for (let i = 0; i < ROLLOUT_TICKS_PER_STEP; i++) {
    const origSpec = cur.spec;
    const origMax = cur.maxSpeed ?? 28;
    if (boosted) {
      cur.maxSpeed = Math.min(NITRO_SPEC.maxBoostSpeedMps, origMax * NITRO_SPEC.speedMultiplier);
      cur.spec = getBoostedSpec(origSpec);
    }
    const next = integrateVehicle(cur, pursuitCommand(cur, clean, STEP), STEP, dst);
    cur.spec = origSpec;
    cur.maxSpeed = origMax;
    next.spec = origSpec;
    next.maxSpeed = origMax;
    const slip0 = cur.gtaSlipMps ?? 0;
    const yaw0 = cur.gtaYawRate ?? 0;
    if (Math.abs(slip0) > 1e-4 || Math.abs(yaw0) > 1e-4) {
      const slip = slip0 * Math.exp(-3.8 * STEP);
      const yaw = yaw0 * Math.exp(-3.0 * STEP);
      const avgSlip = (slip0 + slip) * 0.5;
      const avgYaw = (yaw0 + yaw) * 0.5;
      next.x += Math.cos(next.heading) * avgSlip * STEP;
      next.z -= Math.sin(next.heading) * avgSlip * STEP;
      next.heading += avgYaw * STEP;
      next.gtaSlipMps = slip;
      next.gtaYawRate = yaw;
    } else {
      next.gtaSlipMps = 0;
      next.gtaYawRate = 0;
    }
    dst = cur;
    cur = next;
  }
  cur._hCached = cur.heading;
  cur._cos = Math.cos(cur.heading);
  cur._sin = Math.sin(cur.heading);
  return cur;
}

function filterNearbyRoads(roads, player, radiusM = 64) {
  if (!roads?.length) return [];
  const out = [];
  for (let i = 0; i < roads.length; i++) {
    const r = roads[i];
    if (!r) continue;
    const proj = roadProject(r, player);
    const hw = (r.width ?? 8) * 0.5;
    if (proj.absLateral > hw + radiusM) continue;
    const f = roadFrame(r);
    const alongOut =
      proj.along < f.minAlong
        ? f.minAlong - proj.along
        : proj.along > f.maxAlong
          ? proj.along - f.maxAlong
          : 0;
    if (alongOut > radiusM) continue;
    out.push(r);
  }
  return out.length ? out : roads;
}

function checkPoseSupport(pose, roads, curb, allowCurbLip = false) {
  if (!roads?.length) return SUPPORT_ON_ASPHALT;
  if (bodyOnRoad(pose, roads)) return SUPPORT_ON_ASPHALT;
  if (curb?.mode === METRO_CITY_CURBS && isPoseSupportedWithCurbs(curb, roads, pose)) {
    if (allowCurbLip && pointOnRoad(pose, roads, -1.05)) return SUPPORT_CURB;
    if (pointOnRoad(pose, roads, -0.35)) return SUPPORT_CURB;
  }
  if (allowCurbLip && pointOnRoad(pose, roads, -0.95)) {
    _narrowSupportProbe.x = pose.x;
    _narrowSupportProbe.z = pose.z;
    _narrowSupportProbe.heading = pose.heading;
    _narrowSupportProbe.width = pose.width * 0.72;
    _narrowSupportProbe.length = pose.length;
    if (bodyOnRoad(_narrowSupportProbe, roads)) return SUPPORT_CURB;
  }
  return SUPPORT_NONE;
}

function offRoadDistanceM(p, roads) {
  if (!roads?.length) return 0;
  const x = p.x;
  const z = p.z;
  let best = Infinity;
  for (let i = 0; i < roads.length; i++) {
    const road = roads[i];
    if (!road) continue;
    const hw = (road.width ?? 8) * 0.5;
    let latOut = 0;
    let alongOut = 0;
    if (isDiagonalRoad(road)) {
      const dx = x - road.x1;
      const dz = z - road.z1;
      const along = dx * road.ux + dz * road.uz;
      alongOut = (along < 0 ? -along : along > road.length ? along - road.length : 0) - hw;
      latOut = Math.abs(-dx * road.uz + dz * road.ux) - hw;
    } else if (road.axis === "z") {
      latOut = Math.abs(x - road.fixed) - hw;
      alongOut = (z < road.min ? road.min - z : z > road.max ? z - road.max : 0) - hw;
    } else {
      latOut = Math.abs(z - road.fixed) - hw;
      alongOut = (x < road.min ? road.min - x : x > road.max ? x - road.max : 0) - hw;
    }
    if (latOut <= 0 && alongOut <= 0) return 0;
    const d = Math.max(latOut, alongOut);
    if (d < best) best = d;
  }
  return best;
}

function findCurrentRoadContext(player, drivingRoads) {
  if (!drivingRoads?.length) {
    return {
      road: null,
      roadHeading: player.heading ?? 0,
      roadHeadingDelta: 0,
      roadWidthM: 10,
      alongM: 0,
      egoRightFromCenterM: 0,
      frame: null,
    };
  }
  let best = null;
  let bestScore = Infinity;
  for (let i = 0; i < drivingRoads.length; i++) {
    const r = drivingRoads[i];
    if (!r || r.parkingBay || r.supportApron) continue;
    const f = roadFrame(r);
    const proj = roadProject(r, player);
    const hw = (r.width ?? 8) * 0.5;
    const alongOut =
      proj.along < f.minAlong
        ? f.minAlong - proj.along
        : proj.along > f.maxAlong
          ? proj.along - f.maxAlong
          : 0;
    if (alongOut > hw + 4.5 || proj.absLateral > hw + 4.0) continue;
    const revHeading = Math.atan2(-f.ux, -f.uz);
    const dFwd = Math.abs(angleDelta(f.heading, player.heading ?? 0));
    const dRev = Math.abs(angleDelta(revHeading, player.heading ?? 0));
    const useFwd = dFwd <= dRev;
    const angErr = useFwd ? dFwd : dRev;
    const latOut = Math.max(0, proj.absLateral - hw);
    const score = angErr * 5.0 + latOut * 2.5 + alongOut * 0.8 - (r.width ?? 8) * 0.04;
    if (score < bestScore) {
      bestScore = score;
      const roadHeading = useFwd ? f.heading : revHeading;
      const rx = Math.cos(roadHeading);
      const rz = -Math.sin(roadHeading);
      const centerPt = roadPointAt(r, clamp(proj.along, f.minAlong, f.maxAlong), 0);
      const egoRightFromCenterM = (player.x - centerPt.x) * rx + (player.z - centerPt.z) * rz;
      best = {
        road: r,
        roadHeading,
        centerOriginX: centerPt.x,
        centerOriginZ: centerPt.z,
        travelSign: useFwd ? 1 : -1,
        roadHeadingDelta: angleDelta(roadHeading, player.heading ?? 0),
        roadWidthM: r.width ?? 8,
        alongM: proj.along,
        egoRightFromCenterM,
        frame: f,
      };
    }
  }
  if (!best) {
    return {
      road: null,
      roadHeading: player.heading ?? 0,
      centerOriginX: player.x,
      centerOriginZ: player.z,
      travelSign: 1,
      roadHeadingDelta: 0,
      roadWidthM: 10,
      alongM: 0,
      egoRightFromCenterM: 0,
      frame: null,
    };
  }
  return best;
}

function measureContinuousAsphaltAheadM(player, heading, roads, nearStatics, maxDistM = PURSUIT_LONG_RANGE_M) {
  if (!roads?.length) return maxDistM;
  const sin = Math.sin(heading);
  const cos = Math.cos(heading);
  const probe = {
    type: "vehicle",
    x: player.x,
    z: player.z,
    heading,
    width: Math.max(1.5, (player.width ?? VEHICLE.width) * 0.88),
    length: player.length ?? VEHICLE.length,
  };
  let clearM = 0;
  for (let d = 4; d <= maxDistM; d += 4) {
    probe.x = player.x + sin * d;
    probe.z = player.z + cos * d;
    if (!bodyOnRoad(probe, roads, 0.05)) break;
    let blockedByStatic = false;
    for (let i = 0; i < nearStatics.length; i++) {
      if (overlaps(probe, nearStatics[i], 0.12)) {
        blockedByStatic = true;
        break;
      }
    }
    if (blockedByStatic) break;
    clearM = d;
  }
  return clearM;
}

function discoverIntersectingBranches(
  player,
  roadCtx,
  drivingRoads,
  roads,
  nearStatics,
  scan,
  sinEgo,
  cosEgo,
  minForwardM = 3.5,
  maxForwardM = 30.0,
  rayObstacles = null,
) {
  const branches = [];
  const curRoad = roadCtx.road;
  if (!curRoad || !drivingRoads?.length) return branches;
  const egoWidth = player.width ?? VEHICLE.width;
  const nRays = scan.rays.length;

  for (let i = 0; i < drivingRoads.length; i++) {
    const other = drivingRoads[i];
    if (!other || other.id === curRoad.id || other.parkingBay || other.supportApron) continue;
    if ((other.width ?? 8) < egoWidth + 0.55) continue;
    const hit = roadIntersection(curRoad, other, 0.5);
    if (!hit) continue;
    const dx = hit.x - player.x;
    const dz = hit.z - player.z;
    const forwardM = dx * sinEgo + dz * cosEgo;
    if (forwardM < minForwardM || forwardM > maxForwardM) continue;

    const otherFrame = roadFrame(other);
    const boundsMin = isDiagonalRoad(other) ? 0 : other.min;
    const boundsMax = isDiagonalRoad(other) ? other.length : other.max;
    const signs = other.flow ? [other.flow] : [1, -1];

    for (const sgn of signs) {
      const roomAlong = sgn > 0 ? boundsMax - hit.alongB : hit.alongB - boundsMin;
      if (roomAlong < 24) continue;
      const branchHeading = sgn > 0 ? otherFrame.heading : Math.atan2(-otherFrame.ux, -otherFrame.uz);
      const turnDelta = angleDelta(branchHeading, roadCtx.roadHeading);
      const maxTurnAbs = minForwardM < 0 ? 2.85 : 2.45;
      if (Math.abs(turnDelta) < 0.35 || Math.abs(turnDelta) > maxTurnAbs) continue;

      const entryDist = Math.min(26, roomAlong - 4);
      const targetPt = roadPointAt(other, hit.alongB + sgn * entryDist, sgn * Math.min(1.6, (other.width ?? 8) * 0.16));
      const geomRoomM = measureContinuousAsphaltAheadM(
        { ...player, x: hit.x, z: hit.z },
        branchHeading,
        roads,
        nearStatics,
        64,
      );
      if (geomRoomM < 20) continue;

      // Estimate observed ray clearance toward the branch entry sector + along-arm passability
      const bearingToTarget = Math.atan2(targetPt.x - player.x, targetPt.z - player.z);
      const relAngle = angleDelta(bearingToTarget, player.heading ?? 0);
      const centerRayIdx = ((Math.round(relAngle / RAY_STEP) % nRays) + nRays) % nRays;
      const sectorCenterRayM = scan.rays[centerRayIdx].rangeM;
      let sectorRaySum = 0;
      let sectorMinRay = PURSUIT_SCAN_RANGE_M;
      let sectorMaxRay = 0;
      for (let off = -2; off <= 2; off++) {
        const r = scan.rays[(centerRayIdx + off + nRays) % nRays];
        sectorRaySum += r.rangeM;
        if (r.rangeM < sectorMinRay) sectorMinRay = r.rangeM;
        if (r.rangeM > sectorMaxRay) sectorMaxRay = r.rangeM;
      }

      let armPassableM = Math.min(28, roomAlong - 4);
      let armSealed = false;
      if (minForwardM < 0 && Array.isArray(rayObstacles) && rayObstacles.length > 0) {
        const bSin = Math.sin(branchHeading);
        const bCos = Math.cos(branchHeading);
        const maxArmLat = Math.max(0, (other.width ?? 8) * 0.5 - egoWidth * 0.5 - 0.25);
        const latSamples = [-2.4, -1.2, 0, 1.2, 2.4].filter((lv) => Math.abs(lv) <= maxArmLat + 1e-6);
        if (latSamples.length === 0) latSamples.push(0);
        for (const dArm of [8.5, 13.0, 17.5, 22.5, 27.0]) {
          if (dArm > roomAlong - 4) break;
          let anyLaneOpen = false;
          for (let li = 0; li < latSamples.length; li++) {
            const latTry = latSamples[li];
            let laneBlocked = false;
            for (let ri = 0; ri < rayObstacles.length; ri++) {
              const ro = rayObstacles[ri];
              if (ro.kind !== "police" && ro.kind !== "civilian") continue;
              const rdx = ro.x - hit.x;
              const rdz = ro.z - hit.z;
              const rAlong = rdx * bSin + rdz * bCos;
              if (Math.abs(rAlong - dArm) > 2.75) continue;
              const rLat = rdx * bCos - rdz * bSin;
              if (Math.abs(rLat - latTry) < egoWidth * 0.5 + 0.88) {
                laneBlocked = true;
                break;
              }
            }
            if (!laneBlocked) {
              anyLaneOpen = true;
              break;
            }
          }
          if (!anyLaneOpen) {
            armPassableM = Math.max(0, dArm - 4.0);
            armSealed = true;
            break;
          }
        }
      }

      const openEstimateM = armSealed
        ? armPassableM
        : Math.min(roomAlong, Math.max(geomRoomM, sectorRaySum / 5));
      branches.push({
        roadId: other.id,
        road: other,
        hitX: hit.x,
        hitZ: hit.z,
        forwardM,
        turnSign: Math.sign(turnDelta),
        turnDeltaRad: turnDelta,
        branchHeading,
        targetX: targetPt.x,
        targetZ: targetPt.z,
        openDistanceM: openEstimateM,
        sectorMinRayM: sectorMinRay,
        sectorCenterRayM,
        sectorMaxRayM: sectorMaxRay,
        armPassableM,
        armSealed,
        widthM: other.width ?? 8,
      });
    }
  }

  branches.sort((a, b) => b.openDistanceM - a.openDistanceM || Math.abs(a.forwardM) - Math.abs(b.forwardM));
  return branches.slice(0, 6);
}

function estimateTrackWorldVelocity(track) {
  if (track.kind === "static" || !track.motionKnown || track.ageS > 0.35) {
    return { x: 0, z: 0, reliable: track.kind === "static" };
  }
  const surf = forecastPursuitSurface(track);
  let vx = 0;
  let vz = 0;
  if (surf.status === "constant-velocity" && surf.points.length > 0) {
    const p0 = surf.points[0];
    vx = (p0.xM - track.observedXM) / p0.secondsAhead;
    vz = (p0.zM - track.observedZM) / p0.secondsAhead;
  }
  const maxSpd = track.kind === "pedestrian" ? 4.5 : 38;
  if (!Number.isFinite(vx) || !Number.isFinite(vz) || Math.hypot(vx, vz) > maxSpd) {
    return { x: 0, z: 0, reliable: false };
  }
  return { x: vx, z: vz, reliable: surf.status === "constant-velocity" && surf.points.length > 0 };
}

/**
 * Layer 1 — Unified Ego-Centric Sensor + CV World Model.
 * Strictly respects RL_DOMAIN_ROLE: reads only ego state, the 10 Hz scan,
 * static road/building geometry, and the camera-pixels visualState DTO.
 */
export function buildFusedEscapeWorldModel(obsWorld, scan = null, plannerState = null) {
  const activeScan = scan ?? requireDispatchScan(obsWorld);
  const { player, visualState } = obsWorld;
  const allRoads = obsWorld.roads ?? obsWorld.district?.roads ?? [];
  const allDrivingRoads = obsWorld.drivingRoads ?? obsWorld.district?.drivingRoads ?? allRoads;
  const horizonS = ROLLOUT_STEPS * ROLLOUT_DT;
  const egoAbsSpd = Math.abs(player.speed ?? 0);
  const maxReachableM = Math.max(egoAbsSpd, Math.min(player.maxSpeed ?? 30, egoAbsSpd + 22)) * horizonS;
  const roadEnvM = clamp(maxReachableM + 26, 66, 132);
  const staticEnvM = clamp(maxReachableM + 16, 48, 114);
  const roads = filterNearbyRoads(allRoads, player, roadEnvM);
  const drivingRoads = filterNearbyRoads(allDrivingRoads, player, roadEnvM);
  const rawCurb = obsWorld.pursuit?.gta?.curb ?? null;
  const effectiveCurb = getAsphaltEffectiveCurb(rawCurb) ?? rawCurb;
  const halfW = (player.width ?? VEHICLE.width) * 0.5;
  const halfL = (player.length ?? VEHICLE.length) * 0.5;
  const egoWidth = halfW * 2;
  const sinEgo = Math.sin(player.heading ?? 0);
  const cosEgo = Math.cos(player.heading ?? 0);
  const egoOnAsphalt = Boolean(drivingRoads?.length && bodyOnRoad(player, drivingRoads));

  const nearStatics = collectDeclaredNearStatics(obsWorld, player, staticEnvM);

  const roadCtx = findCurrentRoadContext(player, drivingRoads);
  const asphaltGeomAheadM = measureContinuousAsphaltAheadM(
    player,
    Math.abs(roadCtx.roadHeadingDelta) <= 0.30 ? roadCtx.roadHeading : (player.heading ?? 0),
    allRoads,
    nearStatics,
    PURSUIT_LONG_RANGE_M,
  );

  const episodeTick = (obsWorld.tick ?? 0) - (obsWorld.pursuit?.startedTick ?? 0);
  if (plannerState && episodeTick <= 12 && !plannerState.startedInSiegePocket) {
    let initPoliceRays = 0;
    const initQ = [0, 0, 0, 0];
    for (let ri = 0; ri < activeScan.rays.length; ri++) {
      const r = activeScan.rays[ri];
      if (r.kind === "police" && r.rangeM <= 28.0) {
        initPoliceRays++;
        const ang = ri * RAY_STEP;
        const q = Math.cos(ang) >= 0 ? (Math.sin(ang) >= 0 ? 0 : 1) : (Math.sin(ang) >= 0 ? 2 : 3);
        initQ[q] = 1;
      }
    }
    if (initPoliceRays >= 4 && initQ[0] + initQ[1] + initQ[2] + initQ[3] >= 3) {
      plannerState.startedInSiegePocket = true;
    }
  }
  const inInitialSiegePocket = Boolean(
    plannerState?.startedInSiegePocket &&
      Math.hypot(player.x - plannerState.episodeOrigin.x, player.z - plannerState.episodeOrigin.z) < 35.0,
  );

  // Detect stationary siege roadblock clusters whose closest-ray anchor slid along a side face at ego's velocity
  const currentPoliceClusters = inInitialSiegePocket
    ? buildVehicleRayClusters(activeScan, player, sinEgo, cosEgo)
    : [];
  const stationaryPoliceClusters = [];
  if (inInitialSiegePocket && Math.abs(player.speed ?? 0) >= 2.5) {
    const dtTicks = (obsWorld.tick ?? 0) - (plannerState.prevPoliceClustersTick ?? -1);
    const prevClusters = plannerState.prevPoliceClusters;
    const prevEgo = plannerState.prevPoliceEgoPose;
    if (prevClusters && prevEgo && dtTicks > 0 && dtTicks <= 18) {
      const egoMovedM = Math.hypot(player.x - prevEgo.x, player.z - prevEgo.z);
      if (egoMovedM >= 0.40) {
        const cornerTolM = Math.min(0.55, egoMovedM * 0.48);
        for (let ci = 0; ci < currentPoliceClusters.length; ci++) {
          const c = currentPoliceClusters[ci];
          if (c.kind !== "police" || c.points.length < 3 || c.spanM < 1.45) continue;
          const midX = 0.5 * (c.firstPt.x + c.lastPt.x);
          const midZ = 0.5 * (c.firstPt.z + c.lastPt.z);
          for (let pi = 0; pi < prevClusters.length; pi++) {
            const pc = prevClusters[pi];
            if (Math.hypot(midX - pc.midX, midZ - pc.midZ) > 2.4) continue;
            const firstFixed =
              c.leftRayFree &&
              pc.leftRayFree &&
              Math.hypot(c.firstPt.x - pc.firstX, c.firstPt.z - pc.firstZ) <= cornerTolM;
            const lastFixed =
              c.rightRayFree &&
              pc.rightRayFree &&
              Math.hypot(c.lastPt.x - pc.lastX, c.lastPt.z - pc.lastZ) <= cornerTolM;
            if (firstFixed || lastFixed) {
              stationaryPoliceClusters.push(c);
              break;
            }
          }
        }
      }
    }
  }
  if (inInitialSiegePocket && obsWorld.tick !== plannerState.prevPoliceClustersTick) {
    plannerState.prevPoliceClusters = currentPoliceClusters
      .filter((c) => c.kind === "police" && c.points.length >= 3 && c.spanM >= 1.45)
      .map((c) => ({
        firstX: c.firstPt.x,
        firstZ: c.firstPt.z,
        lastX: c.lastPt.x,
        lastZ: c.lastPt.z,
        midX: 0.5 * (c.firstPt.x + c.lastPt.x),
        midZ: 0.5 * (c.firstPt.z + c.lastPt.z),
        leftRayFree: c.leftRayFree,
        rightRayFree: c.rightRayFree,
      }));
    plannerState.prevPoliceClustersTick = obsWorld.tick ?? 0;
    plannerState.prevPoliceEgoPose = { x: player.x, z: player.z };
  }

  const fusedTracks = [];
  const observedPatrolMotion = [];
  const previousPatrolMotion = plannerState?.observedPatrolMotion ?? [];
  const reusedPatrolMotion = new Set();
  let onAsphaltPedCaution = false;
  let nearestOnAsphaltPed = null;
  let nearestForwardBlocker = null;

  const egoSpdNow = player.speed ?? 0;
  const egoVxNow = sinEgo * egoSpdNow;
  const egoVzNow = cosEgo * egoSpdNow;

  for (let i = 0; i < activeScan.tracks.length; i++) {
    const t = activeScan.tracks[i];
    if (t.ageS > 0.35) continue;
    const anchoredHistory = t.ageS > 0 && Number.isFinite(t.observedXM) && Number.isFinite(t.observedZM);
    const x = anchoredHistory ? t.observedXM : player.x + t.rightM * cosEgo + t.forwardM * sinEgo;
    const z = anchoredHistory ? t.observedZM : player.z - t.rightM * sinEgo + t.forwardM * cosEgo;
    const rightM = anchoredHistory ? (x - player.x) * cosEgo - (z - player.z) * sinEgo : t.rightM;
    const forwardM = anchoredHistory ? (x - player.x) * sinEgo + (z - player.z) * cosEgo : t.forwardM;
    let vel = estimateTrackWorldVelocity(t);
    if (t.kind === "police" && t.ageS === 0) {
      if (vel.reliable) {
        observedPatrolMotion.push({ id: t.trackId, tick: activeScan.tick, x, z, vx: vel.x, vz: vel.z });
      } else {
        let match = null;
        let errorM = 1.15;
        for (const old of previousPatrolMotion) {
          const ageTicks = activeScan.tick - old.tick;
          if (ageTicks <= 0 || ageTicks > PURSUIT_SCAN_TICKS * 2 || reusedPatrolMotion.has(old)) continue;
          const elapsed = ageTicks * STEP;
          const error = Math.hypot(x - old.x - old.vx * elapsed, z - old.z - old.vz * elapsed);
          if (error < errorM && (t.trackId === old.id || error < 0.72)) {
            errorM = error;
            match = old;
          }
        }
        if (match) {
          // A fresh surface can inherit a recent motion fit, but cannot renew its age.
          reusedPatrolMotion.add(match);
          observedPatrolMotion.push(match);
          vel = { x: match.vx, z: match.vz, reliable: true };
        }
      }
    }
    let speedMps = Math.hypot(vel.x, vel.z);
    if (
      t.kind === "police" &&
      speedMps >= 2.0 &&
      stationaryPoliceClusters.length > 0 &&
      Math.abs(forwardM) <= halfL + 1.5 &&
      Math.abs(rightM) <= 5.2 &&
      Math.hypot(vel.x - egoVxNow, vel.z - egoVzNow) <= Math.max(2.4, Math.abs(egoSpdNow) * 0.30)
    ) {
      let onStationaryCluster = false;
      for (let sci = 0; sci < stationaryPoliceClusters.length; sci++) {
        const sc = stationaryPoliceClusters[sci];
        for (let spi = 0; spi < sc.points.length; spi++) {
          if (Math.hypot(sc.points[spi].x - x, sc.points[spi].z - z) <= 1.75) {
            onStationaryCluster = true;
            break;
          }
        }
        if (onStationaryCluster) break;
      }
      if (onStationaryCluster) {
        vel = { x: 0, z: 0, reliable: true };
        speedMps = 0;
      }
    }
    const onAsphalt =
      t.kind === "pedestrian"
        ? isPointOnDrivingAsphalt(x, z, drivingRoads, -0.05) ||
          (speedMps > 0.2 && isPointOnDrivingAsphalt(x + vel.x * 0.9, z + vel.z * 0.9, drivingRoads, -0.05))
        : true;
    const startGap = boxGapToPoint(player, x, z, halfW, halfL);
    const item = {
      trackId: t.trackId,
      kind: t.kind,
      x,
      z,
      vx: vel.x,
      vz: vel.z,
      speedMps,
      motionKnown: vel.reliable,
      ageS: t.ageS,
      rightM,
      forwardM,
      rawRightMps: t.motionKnown && t.ageS === 0 ? t.rightMps : 0,
      rawForwardMps: t.motionKnown && t.ageS === 0 ? t.forwardMps : null,
      onAsphalt,
      startGap,
    };
    fusedTracks.push(item);

    if (t.kind === "pedestrian") {
      const euclid = Math.hypot(rightM, forwardM);
      if ((onAsphalt || !egoOnAsphalt || euclid <= halfW + 1.15) &&
          (euclid <= halfW + 3.2 || (forwardM >= -1.2 && forwardM <= 36 && Math.abs(rightM) <= halfW + 3.6))) {
        onAsphaltPedCaution = true;
      }
      if (onAsphalt && forwardM > -0.5 && forwardM <= 38 && Math.abs(rightM) <= halfW + 3.4) {
        if (!nearestOnAsphaltPed || forwardM < nearestOnAsphaltPed.forwardM) {
          nearestOnAsphaltPed = item;
        }
      }
    } else if ((t.kind === "police" || t.kind === "civilian") && forwardM > 0 && forwardM <= 35 &&
        Math.abs(rightM) <= halfW + 0.95) {
      if (!nearestForwardBlocker || forwardM < nearestForwardBlocker.forwardM) {
        nearestForwardBlocker = item;
      }
    }
  }

  if (plannerState) plannerState.observedPatrolMotion = observedPatrolMotion;

  // Fuse 72 first-return rays (48m) + cluster association with moving tracks (zero phantom oncoming inflation!)
  const rayObstacles = [];
  let frontClearM = PURSUIT_SCAN_RANGE_M;
  let directLaneClearM = Math.max(PURSUIT_SCAN_RANGE_M, asphaltGeomAheadM);
  let frontLeftClearSum = 0;
  let frontRightClearSum = 0;
  let rearClearM = PURSUIT_SCAN_RANGE_M;
  let rearLeftClearM = PURSUIT_SCAN_RANGE_M;
  let rearRightClearM = PURSUIT_SCAN_RANGE_M;
  const quadrants22M = [0, 0, 0, 0];
  let nearbyVehicles22M = 0;

  const nRays = activeScan.rays.length;
  for (let i = 0; i < nRays; i++) {
    const ray = activeScan.rays[i];
    const angle = i * RAY_STEP;
    const signedAngle = angle > Math.PI ? angle - Math.PI * 2 : angle;
    const absAngle = Math.abs(signedAngle);
    const sinA = Math.sin(angle);
    const cosA = Math.cos(angle);
    const rightM = ray.rangeM * sinA;
    const forwardM = ray.rangeM * cosA;
    const wx = player.x + rightM * cosEgo + forwardM * sinEgo;
    const wz = player.z - rightM * sinEgo + forwardM * cosEgo;
    const onAsphalt = ray.kind !== "none" ? isPointOnDrivingAsphalt(wx, wz, drivingRoads, -0.05) : true;

    if (signedAngle >= 0.14 && signedAngle <= 1.15) {
      frontRightClearSum += ray.kind === "pedestrian" && onAsphalt ? Math.min(ray.rangeM, 8) : ray.rangeM;
    } else if (signedAngle <= -0.14 && signedAngle >= -1.15) {
      frontLeftClearSum += ray.kind === "pedestrian" && onAsphalt ? Math.min(ray.rangeM, 8) : ray.rangeM;
    }

    if (absAngle >= Math.PI - 0.30 && Math.abs(rightM) <= halfW + 0.42) {
      if (ray.rangeM < rearClearM) rearClearM = ray.rangeM;
    } else if (signedAngle < -1.95 && signedAngle > -(Math.PI - 0.30)) {
      if (ray.rangeM < rearLeftClearM) rearLeftClearM = ray.rangeM;
    } else if (signedAngle > 1.95 && signedAngle < Math.PI - 0.30) {
      if (ray.rangeM < rearRightClearM) rearRightClearM = ray.rangeM;
    }

    if (ray.kind === "none") continue;

    if ((ray.kind === "police" || ray.kind === "civilian") && ray.rangeM <= 24.5) {
      nearbyVehicles22M++;
      const qIdx = forwardM >= 0 ? (rightM >= 0 ? 0 : 1) : (rightM >= 0 ? 2 : 3);
      quadrants22M[qIdx] = 1;
    }

    const ignoreSidewalkPed =
      ray.kind === "pedestrian" && egoOnAsphalt && !onAsphalt && Math.hypot(rightM, forwardM) > halfW + 1.1;

    if (!ignoreSidewalkPed && forwardM > 0) {
      if (absAngle <= 0.28 && ray.rangeM < frontClearM) {
        frontClearM = ray.rangeM;
      }
      if (Math.abs(rightM) <= halfW + 0.55 && forwardM < directLaneClearM) {
        directLaneClearM = forwardM;
      }
    }

    if (ray.kind === "pedestrian") {
      if (!ignoreSidewalkPed && (ray.rangeM <= halfW + 3.2 || (forwardM >= -1.2 && forwardM <= 36 && Math.abs(rightM) <= halfW + 3.4))) {
        onAsphaltPedCaution = true;
      }
      if (onAsphalt && forwardM > 0 && forwardM <= 38 && Math.abs(rightM) <= halfW + 3.2) {
        if (!nearestOnAsphaltPed || forwardM < nearestOnAsphaltPed.forwardM) {
          nearestOnAsphaltPed = {
            kind: "pedestrian",
            x: wx,
            z: wz,
            vx: 0,
            vz: 0,
            rightM,
            forwardM,
            onAsphalt: true,
          };
        }
      }
    } else if ((ray.kind === "police" || ray.kind === "civilian") && forwardM > 0 && forwardM <= 35 &&
        Math.abs(rightM) <= halfW + 0.85) {
      if (!nearestForwardBlocker || forwardM < nearestForwardBlocker.forwardM) {
        nearestForwardBlocker = { kind: ray.kind, x: wx, z: wz, rightM, forwardM, vx: 0, vz: 0 };
      }
    }

    if (ray.rangeM <= 42) {
      let vx = 0;
      let vz = 0;
      if (ray.kind !== "static") {
        let bestDist = 2.6;
        for (let ti = 0; ti < fusedTracks.length; ti++) {
          const tr = fusedTracks[ti];
          if (tr.kind !== ray.kind || !tr.motionKnown) continue;
          const d = Math.hypot(tr.x - wx, tr.z - wz);
          if (d < bestDist) {
            bestDist = d;
            vx = tr.vx;
            vz = tr.vz;
          }
        }
      }
      rayObstacles.push({
        kind: ray.kind,
        x: wx,
        z: wz,
        vx,
        vz,
        rightM,
        forwardM,
        rangeM: ray.rangeM,
        onAsphalt,
        startGap: boxGapToPoint(player, wx, wz, halfW, halfL),
      });
    }
  }

  // Fuse 104m 7-beam longRangeForward corridor (ignoring off-asphalt sidewalk pedestrians)
  let longRangeForwardM = Math.min(frontClearM, asphaltGeomAheadM);
  const longRangeCivilianBeams = [];
  const lrf = activeScan.longRangeForward;
  if (lrf && Array.isArray(lrf.beams) && lrf.beams.length > 0) {
    let minBeamM = lrf.maxRangeM ?? PURSUIT_LONG_RANGE_M;
    for (let i = 0; i < lrf.beams.length; i++) {
      const b = lrf.beams[i];
      if (!b || b.kind === "none") continue;
      const bRight = b.offsetRightM ?? 0;
      const bFwd = b.forwardM ?? b.rangeM;
      const bx = player.x + bRight * cosEgo + bFwd * sinEgo;
      const bz = player.z - bRight * sinEgo + bFwd * cosEgo;
      if (b.kind === "pedestrian" && egoOnAsphalt) {
        if (Math.abs(bRight) > halfW + 0.35 && !isPointOnDrivingAsphalt(bx, bz, drivingRoads, -0.05)) {
          continue;
        }
      }
      if (b.kind === "civilian") {
        longRangeCivilianBeams.push({ x: bx, z: bz, rightM: bRight, forwardM: bFwd });
      }
      if (bFwd < minBeamM) minBeamM = bFwd;
    }
    longRangeForwardM = Math.min(asphaltGeomAheadM, minBeamM);
    if (minBeamM < directLaneClearM) {
      directLaneClearM = minBeamM;
    }
  }
  directLaneClearM = Math.min(directLaneClearM, asphaltGeomAheadM);

  // Fuse fresh camera-pixels visualState DTO
  const cvPedestrianZones = [];
  let cvBrakeActive = false;
  const visualFresh = Boolean(
    visualState?.source === "visual-prediction" &&
    visualState.available === true &&
    visualState.status === "ready" &&
    Number.isSafeInteger(visualState.frameId) &&
    Number.isFinite(visualState.ageMs) && visualState.ageMs >= 0 && visualState.ageMs <= 650,
  );
  if (visualFresh) {
    if (visualState.decision?.available === true && visualState.decision.brake === true &&
        visualState.decision.evidenceFrameId === visualState.frameId) {
      cvBrakeActive = true;
      onAsphaltPedCaution = true;
    }
    if (Array.isArray(visualState.forecasts)) {
      for (const fc of visualState.forecasts) {
        if (fc?.label !== "person" || fc.qualified !== true ||
            ![fc.lateralM, fc.longitudinalM, fc.lateralSpeedMps, fc.forwardSpeedMps].every(Number.isFinite)) continue;
        for (const secondsAhead of [0, 0.4, 0.8, 1.2, 1.5]) {
          const right = fc.lateralM + fc.lateralSpeedMps * secondsAhead;
          const forward = fc.longitudinalM + fc.forwardSpeedMps * secondsAhead;
          const wx = player.x + right * cosEgo + forward * sinEgo;
          const wz = player.z - right * sinEgo + forward * cosEgo;
          if (egoOnAsphalt && !isPointOnDrivingAsphalt(wx, wz, drivingRoads) &&
              Math.hypot(right, forward) > halfW + 1.2) continue;
          cvPedestrianZones.push({ x: wx, z: wz, secondsAhead });
          if (forward > 0 && forward <= 42 && Math.abs(right) <= halfW + 1.2) onAsphaltPedCaution = true;
        }
      }
    }
  }

  // Evaluate lateral gap corridors across S_CURVE_OFFSETS_M to detect GAP_THREAD opportunities
  let bestGapCorridorClearM = 0;
  let bestGapOffsetM = 0;
  let maxGapWidthM = 0;
  const roadRightX = Math.cos(roadCtx.roadHeading);
  const roadRightZ = -Math.sin(roadCtx.roadHeading);
  const roadFwdX = Math.sin(roadCtx.roadHeading);
  const roadFwdZ = Math.cos(roadCtx.roadHeading);
  const roadHalfW = roadCtx.roadWidthM * 0.5;

  for (const offM of S_CURVE_OFFSETS_M) {
    const absLatOnRoad = Math.abs(roadCtx.egoRightFromCenterM + offM);
    if (absLatOnRoad > roadHalfW - halfW + 0.85) continue;
    let clearAlong = 36;
    for (let i = 0; i < rayObstacles.length; i++) {
      const ro = rayObstacles[i];
      if (ro.kind === "pedestrian" && !ro.onAsphalt && egoOnAsphalt) continue;
      const dx = ro.x - player.x;
      const dz = ro.z - player.z;
      const fwd = dx * roadFwdX + dz * roadFwdZ;
      if (fwd < 2.2 || fwd > 36) continue;
      const lat = dx * roadRightX + dz * roadRightZ;
      const expectedShift = offM * clamp(fwd / 9.5, 0, 1);
      const margin = ro.kind === "pedestrian" ? halfW + 1.35 : halfW + 0.25;
      if (Math.abs(lat - expectedShift) < margin && fwd < clearAlong) {
        clearAlong = fwd;
      }
    }
    if (clearAlong > bestGapCorridorClearM + 0.05 ||
        (Math.abs(clearAlong - bestGapCorridorClearM) <= 0.05 && Math.abs(offM) < Math.abs(bestGapOffsetM))) {
      bestGapCorridorClearM = clearAlong;
      bestGapOffsetM = offM;
      maxGapWidthM = egoWidth + 0.65;
    }
  }

  const crossBranches = discoverIntersectingBranches(
    player,
    roadCtx,
    drivingRoads,
    roads,
    nearStatics,
    activeScan,
    sinEgo,
    cosEgo,
    3.5,
    30.0,
    null,
  ).slice(0, 4);

  const rearCrossBranches = discoverIntersectingBranches(
    player,
    roadCtx,
    drivingRoads,
    roads,
    nearStatics,
    activeScan,
    sinEgo,
    cosEgo,
    -19.5,
    6.5,
    rayObstacles,
  );

  // Widest open angular sector in 360° scan (for Reverse J-Turn nose-swing target)
  let widestSectorHeading = roadCtx.roadHeading;
  let widestSectorScore = -Infinity;
  for (let i = 0; i < nRays; i++) {
    let sum = 0;
    for (let w = -3; w <= 3; w++) {
      sum += activeScan.rays[(i + w + nRays) % nRays].rangeM;
    }
    const sectorWorldH = (player.heading ?? 0) + i * RAY_STEP;
    const fwdBias = Math.cos(angleDelta(sectorWorldH, roadCtx.roadHeading)) * 14;
    const score = sum + fwdBias;
    if (score > widestSectorScore) {
      widestSectorScore = score;
      widestSectorHeading = sectorWorldH;
    }
  }

  // Scan [-110° .. +110°] relative to player.heading for up to 5 local-maxima open visual sectors
  // where contiguous rays spanning width >= egoWidth + 0.45 m have rangeM >= 14.0 m (ignoring sidewalk-only peds).
  const maxRelRayIdx = Math.min(22, Math.floor((110 * Math.PI) / 180 / RAY_STEP));
  const visRayLen = maxRelRayIdx * 2 + 1;
  const visEffRanges = new Float64Array(visRayLen);
  for (let k = 0; k < visRayLen; k++) {
    const relIdx = k - maxRelRayIdx;
    const rIdx = (relIdx + nRays) % nRays;
    const ray = activeScan.rays[rIdx];
    let effR = ray.rangeM;
    if (ray.kind === "pedestrian" && egoOnAsphalt && ray.rangeM > halfW + 1.1) {
      const a = rIdx * RAY_STEP;
      const rM = ray.rangeM * Math.sin(a);
      const fM = ray.rangeM * Math.cos(a);
      const wx = player.x + rM * cosEgo + fM * sinEgo;
      const wz = player.z - rM * sinEgo + fM * cosEgo;
      if (!isPointOnDrivingAsphalt(wx, wz, drivingRoads, -0.05)) {
        effR = PURSUIT_SCAN_RANGE_M;
      }
    }
    visEffRanges[k] = effR;
  }

  const rawVisualCandidates = [];
  const reqSectorWidthM = egoWidth + 0.45;
  let rk = 0;
  while (rk < visRayLen) {
    if (visEffRanges[rk] < 14.0) {
      rk++;
      continue;
    }
    let rEnd = rk;
    let minRunRangeM = visEffRanges[rk];
    while (rEnd + 1 < visRayLen && visEffRanges[rEnd + 1] >= 14.0) {
      rEnd++;
      if (visEffRanges[rEnd] < minRunRangeM) minRunRangeM = visEffRanges[rEnd];
    }
    const runCount = rEnd - rk + 1;
    const spanWidthM = 2 * minRunRangeM * Math.sin(Math.min(Math.PI * 0.49, runCount * RAY_STEP * 0.5));
    if (spanWidthM >= reqSectorWidthM) {
      const halfMarginRays = Math.max(
        0,
        Math.ceil(Math.asin(Math.min(0.95, reqSectorWidthM / (2 * Math.max(14.0, minRunRangeM)))) / RAY_STEP) - 1,
      );
      let loK = rk + halfMarginRays <= rEnd - halfMarginRays ? rk + halfMarginRays : Math.round(0.5 * (rk + rEnd));
      let hiK = rk + halfMarginRays <= rEnd - halfMarginRays ? rEnd - halfMarginRays : loK;
      if (loK < hiK && rk > 0 && visEffRanges[rk - 1] < 4.5) loK++;
      if (loK < hiK && rEnd + 1 < visRayLen && visEffRanges[rEnd + 1] < 4.5) hiK--;
      const localScores = new Float64Array(hiK - loK + 1);
      for (let ck = loK; ck <= hiK; ck++) {
        const relA = (ck - maxRelRayIdx) * RAY_STEP;
        const secH = (player.heading ?? 0) + relA;
        const rL = ck > rk ? visEffRanges[ck - 1] : visEffRanges[ck];
        const rC = visEffRanges[ck];
        const rR = ck < rEnd ? visEffRanges[ck + 1] : visEffRanges[ck];
        const avgR = (rL + rC + rR) / 3;
        const probe16OnRoad =
          !roads.length ||
          pointOnRoad(
            { x: player.x + Math.sin(secH) * 15, z: player.z + Math.cos(secH) * 15 },
            roads,
            0.25,
          );
        localScores[ck - loK] = avgR + (probe16OnRoad ? 10.0 : 0) - Math.abs(relA) * 2.2;
      }
      if (hiK - loK <= 3) {
        let bestLocalIdx = loK;
        let bestLocalSc = -Infinity;
        for (let ck = loK; ck <= hiK; ck++) {
          if (localScores[ck - loK] > bestLocalSc) {
            bestLocalSc = localScores[ck - loK];
            bestLocalIdx = ck;
          }
        }
        rawVisualCandidates.push({
          k: bestLocalIdx,
          score: bestLocalSc,
          minRangeM: minRunRangeM,
          widthM: spanWidthM,
        });
      } else {
        const runPeaks = [];
        for (let ck = loK; ck <= hiK; ck++) {
          const sc = localScores[ck - loK];
          const prevSc = ck > loK ? localScores[ck - 1 - loK] : -Infinity;
          const nextSc = ck < hiK ? localScores[ck + 1 - loK] : -Infinity;
          if (sc >= prevSc - 1e-6 && sc >= nextSc - 1e-6) {
            runPeaks.push({ k: ck, score: sc, minRangeM: minRunRangeM, widthM: spanWidthM });
          }
        }
        runPeaks.sort((a, b) => b.score - a.score);
        const keptInRun = [];
        for (let pi = 0; pi < runPeaks.length; pi++) {
          if (keptInRun.every((prev) => Math.abs(prev.k - runPeaks[pi].k) >= 3)) {
            keptInRun.push(runPeaks[pi]);
          }
        }
        rawVisualCandidates.push(...keptInRun);
      }
    }
    rk = rEnd + 1;
  }
  rawVisualCandidates.sort((a, b) => b.score - a.score);
  const openVisualSectors = rawVisualCandidates.slice(0, 5).map((cand) => {
    const sectorRelAngle = (cand.k - maxRelRayIdx) * RAY_STEP;
    const sectorHeading = (player.heading ?? 0) + sectorRelAngle;
    return {
      relAngleRad: Number(sectorRelAngle.toFixed(4)),
      sectorHeading,
      targetX: player.x + Math.sin(sectorHeading) * 20,
      targetZ: player.z + Math.cos(sectorHeading) * 20,
      rangeM: Number(visEffRanges[cand.k].toFixed(2)),
      minRangeM: Number(cand.minRangeM.toFixed(2)),
      widthM: Number(cand.widthM.toFixed(2)),
    };
  });

  const occupiedQuadrants = quadrants22M[0] + quadrants22M[1] + quadrants22M[2] + quadrants22M[3];
  const isEncircledPocket =
    nearbyVehicles22M >= 4 && occupiedQuadrants >= 3;

  const openCorridorClearM = Math.abs(roadCtx.roadHeadingDelta) <= 0.30
    ? Math.max(longRangeForwardM, Math.min(frontClearM, asphaltGeomAheadM))
    : Math.min(frontClearM, asphaltGeomAheadM);

  const effectiveRearClearM = rearClearM;
  // Scan rear hemisphere [115°..245°] for contiguous open escape sectors wide enough for egoWidth + 0.25m
  let bestRearContigRangeM = effectiveRearClearM;
  let bestRearRevSteer = rearLeftClearM >= rearRightClearM ? -1 : 1;
  const rearStartIdx = Math.max(1, Math.floor((115 * Math.PI) / 180 / RAY_STEP));
  const rearEndIdx = Math.min(nRays - 1, Math.ceil((245 * Math.PI) / 180 / RAY_STEP));
  const minRearValidRangeM = halfL + 2.1;
  let rrk = rearStartIdx;
  while (rrk <= rearEndIdx) {
    const r0 = activeScan.rays[rrk].rangeM;
    if (r0 < minRearValidRangeM) {
      rrk++;
      continue;
    }
    let rrEnd = rrk;
    let minRR = r0;
    let peakRR = r0;
    let peakIdx = rrk;
    while (rrEnd + 1 <= rearEndIdx && activeScan.rays[rrEnd + 1].rangeM >= minRearValidRangeM) {
      rrEnd++;
      const rv = activeScan.rays[rrEnd].rangeM;
      if (rv < minRR) minRR = rv;
      if (rv > peakRR) {
        peakRR = rv;
        peakIdx = rrEnd;
      }
    }
    const runCnt = rrEnd - rrk + 1;
    const chordW = 2 * minRR * Math.sin(Math.min(Math.PI * 0.49, runCnt * RAY_STEP * 0.5));
    if (chordW >= egoWidth + 0.25) {
      const centerIdx = Math.round(0.5 * (rrk + rrEnd));
      const secRange = Math.min(peakRR, 0.5 * (minRR + activeScan.rays[centerIdx].rangeM));
      // Only allow angled rear escape when immediate rear bumper isn't pinned across that turn side
      const centerAng = centerIdx * RAY_STEP;
      const signedRearAng = centerAng > Math.PI ? centerAng - Math.PI * 2 : centerAng;
      const blockedDirectCenter =
        effectiveRearClearM < halfL + 0.55 && Math.abs(Math.abs(signedRearAng) - Math.PI) < 0.28;
      if (!blockedDirectCenter && secRange > bestRearContigRangeM) {
        bestRearContigRangeM = secRange;
        if (Math.abs(Math.abs(signedRearAng) - Math.PI) < 0.20) {
          bestRearRevSteer = rearLeftClearM >= rearRightClearM ? -0.65 : 0.65;
        } else {
          // signedRearAng < 0 is rear-left (180..245 deg -> steer < 0 swings rear left); > 0 is rear-right (steer > 0)
          bestRearRevSteer = signedRearAng < 0 ? -1 : 1;
        }
      }
    }
    rrk = rrEnd + 1;
  }
  const bestRearSectorM =
    effectiveRearClearM < halfL + 0.45 && bestRearContigRangeM < halfL + 2.8
      ? effectiveRearClearM
      : Math.max(effectiveRearClearM, bestRearContigRangeM);
  const hasDirectPedHazard = Boolean(
    cvBrakeActive ||
    (nearestOnAsphaltPed &&
      nearestOnAsphaltPed.forwardM > -0.5 &&
      nearestOnAsphaltPed.forwardM <= 34 &&
      Math.abs(nearestOnAsphaltPed.rightM) <= halfW + 2.4),
  );

  return {
    scan: activeScan,
    roads,
    drivingRoads,
    effectiveCurb,
    nearStatics,
    halfW,
    halfL,
    egoWidth,
    egoOnAsphalt,
    roadCtx,
    asphaltGeomAheadM,
    openCorridorClearM,
    longRangeForwardM,
    longRangeCivilianBeams,
    directLaneClearM,
    frontClearM,
    frontLeftClearSum,
    frontRightClearSum,
    rearClearM: effectiveRearClearM,
    rearLeftClearM,
    rearRightClearM,
    bestRearSectorM,
    bestRearRevSteer,
    openVisualSectors,
    fusedTracks,
    rayObstacles,
    cvPedestrianZones,
    cvBrakeActive,
    cameraForecast: visualFresh ? { streamId: visualState.streamId, frameId: visualState.frameId,
      ageMs: visualState.ageMs, zones: cvPedestrianZones.length } : null,
    onAsphaltPedCaution,
    hasDirectPedHazard,
    nearestOnAsphaltPed,
    nearestForwardBlocker,
    bestGapCorridorClearM,
    bestGapOffsetM,
    maxGapWidthM,
    crossBranches,
    rearCrossBranches,
    widestSectorHeading,
    isEncircledPocket,
    inInitialSiegePocket,
  };
}

function buildVehicleRayClusters(scan, player, sinEgo, cosEgo) {
  const rays = scan.rays;
  const nRays = rays.length;
  const clusters = [];
  let cur = null;

  for (let i = 0; i < nRays; i++) {
    const ray = rays[i];
    if (!ray || (ray.kind !== "police" && ray.kind !== "civilian") || ray.rangeM > 44) {
      if (cur) {
        clusters.push(cur);
        cur = null;
      }
      continue;
    }
    const angle = i * RAY_STEP;
    const rightM = ray.rangeM * Math.sin(angle);
    const forwardM = ray.rangeM * Math.cos(angle);
    const wx = player.x + rightM * cosEgo + forwardM * sinEgo;
    const wz = player.z - rightM * sinEgo + forwardM * cosEgo;
    const pt = { idx: i, kind: ray.kind, rangeM: ray.rangeM, rightM, forwardM, x: wx, z: wz };
    if (
      cur &&
      cur.kind === ray.kind &&
      Math.abs(ray.rangeM - cur.lastPt.rangeM) <= 1.55 &&
      Math.hypot(wx - cur.lastPt.x, wz - cur.lastPt.z) <= 1.75
    ) {
      cur.points.push(pt);
      cur.lastPt = pt;
      if (ray.rangeM < cur.minRangeM) cur.minRangeM = ray.rangeM;
    } else {
      if (cur) clusters.push(cur);
      cur = { kind: ray.kind, points: [pt], firstPt: pt, lastPt: pt, minRangeM: ray.rangeM };
    }
  }
  if (cur) clusters.push(cur);

  // Merge wrap-around seam at ray 0 / nRays - 1
  if (clusters.length > 1) {
    const first = clusters[0];
    const last = clusters[clusters.length - 1];
    if (
      first.firstPt.idx === 0 &&
      last.lastPt.idx === nRays - 1 &&
      first.kind === last.kind &&
      Math.abs(first.firstPt.rangeM - last.lastPt.rangeM) <= 2.35
    ) {
      last.points.push(...first.points);
      last.lastPt = first.lastPt;
      last.minRangeM = Math.min(last.minRangeM, first.minRangeM);
      clusters.shift();
    }
  }

  for (let ci = 0; ci < clusters.length; ci++) {
    const c = clusters[ci];
    const prevIdx = (c.firstPt.idx - 1 + nRays) % nRays;
    const nextIdx = (c.lastPt.idx + 1) % nRays;
    c.leftRayFree = rays[prevIdx].rangeM > c.firstPt.rangeM + 2.4;
    c.rightRayFree = rays[nextIdx].rangeM > c.lastPt.rangeM + 2.4;
    c.spanM = Math.hypot(c.lastPt.x - c.firstPt.x, c.lastPt.z - c.firstPt.z);
    c.used = false;
  }
  return clusters;
}

function clampBoxForInitialClearance(player, egoHalfW, egoHalfL, box, minStartTarget) {
  let gap0 = orientedVehicleGap(
    player,
    egoHalfW,
    egoHalfL,
    box.x,
    box.z,
    box.sin,
    box.cos,
    box.halfW,
    box.halfL,
  );
  if (gap0 < 0.25) {
    const targetGap = Math.min(0.25, Math.max(-0.02, minStartTarget - 0.02));
    for (const scale of [0.76, 0.56, 0.36, 0.20]) {
      const hw = 0.88 * scale;
      const hl = 2.05 * scale;
      const g = orientedVehicleGap(player, egoHalfW, egoHalfL, box.x, box.z, box.sin, box.cos, hw, hl);
      box.halfW = hw;
      box.halfL = hl;
      gap0 = g;
      if (g >= targetGap) break;
    }
  }
  box.startGap = gap0;
  return box;
}

function clipBoxAgainstOpenRays(player, scan, egoHalfW, egoHalfL, box, minStartTarget, allowSkip = false) {
  const rays = scan?.rays;
  if (!rays?.length) return clampBoxForInitialClearance(player, egoHalfW, egoHalfL, box, minStartTarget);
  const nRays = rays.length;
  const pHeading = player.heading ?? 0;

  if (allowSkip && box.speedMps < 1.5) {
    const cdx = box.x - player.x;
    const cdz = box.z - player.z;
    const cDist = Math.hypot(cdx, cdz);
    if (cDist > 0.6) {
      const cRel = angleDelta(Math.atan2(cdx, cdz), pHeading);
      const cIdx = ((Math.round(cRel / RAY_STEP) % nRays) + nRays) % nRays;
      if (rays[cIdx].rangeM > cDist + 1.4) {
        return null;
      }
    }
  }

  // Ensure stationary/slow vehicleBoxes never protrude phantom corners across confirmed open LiDAR rays
  if (box.speedMps < 2.2) {
    for (let iter = 0; iter < 4; iter++) {
      let openViolations = 0;
      let pushX = 0;
      let pushZ = 0;
      for (const sL of [-1, 1]) {
        for (const sW of [-1, 1]) {
          const cx = box.x + sL * box.sin * box.halfL + sW * box.cos * box.halfW;
          const cz = box.z + sL * box.cos * box.halfL - sW * box.sin * box.halfW;
          const dx = cx - player.x;
          const dz = cz - player.z;
          const cornerDist = Math.hypot(dx, dz);
          if (cornerDist < 0.6) continue;
          const relA = angleDelta(Math.atan2(dx, dz), pHeading);
          const idx = ((Math.round(relA / RAY_STEP) % nRays) + nRays) % nRays;
          if (rays[idx].rangeM > cornerDist + 1.0) {
            openViolations++;
            pushX += box.x - cx;
            pushZ += box.z - cz;
          }
        }
      }
      if (openViolations === 0) break;
      if (openViolations === 4 && allowSkip) return null;
      const pLen = Math.hypot(pushX, pushZ);
      if (pLen > 1e-4) {
        box.x += (pushX / pLen) * 0.28;
        box.z += (pushZ / pLen) * 0.28;
      }
      box.halfW = Math.max(0.42, box.halfW * 0.80);
      box.halfL = Math.max(0.72, box.halfL * 0.80);
    }
  }

  return clampBoxForInitialClearance(player, egoHalfW, egoHalfL, box, minStartTarget);
}

function findBestWindowInSlice(latOffsets, clearFlags, clearances, preferLatM = 0) {
  let best = null;
  let bestScore = -Infinity;
  const n = latOffsets.length;
  const latStep = n > 1 ? Math.abs(latOffsets[1] - latOffsets[0]) : 0.60;
  let i = 0;
  while (i < n) {
    if (!clearFlags[i]) {
      i++;
      continue;
    }
    let j = i;
    let minClear = clearances[i];
    let peakClear = clearances[i];
    let peakIdx = i;
    while (j + 1 < n && clearFlags[j + 1]) {
      j++;
      if (clearances[j] < minClear) minClear = clearances[j];
      if (clearances[j] > peakClear) {
        peakClear = clearances[j];
        peakIdx = j;
      }
    }
    const widthM = 2.05 + (j - i) * latStep;
    const geometricCenter = 0.5 * (latOffsets[i] + latOffsets[j]);
    const centerLatM =
      j - i >= 2 ? 0.65 * geometricCenter + 0.35 * latOffsets[peakIdx] : geometricCenter;
    const score = widthM * 2.2 + Math.min(2.5, peakClear) * 1.4 - Math.abs(centerLatM - preferLatM) * 0.22;
    if (score > bestScore) {
      bestScore = score;
      best = {
        centerLatM,
        minLatM: latOffsets[i],
        maxLatM: latOffsets[j],
        widthM,
        peakClearM: peakClear,
      };
    }
    i = j + 1;
  }
  return best;
}

/**
 * Layer 1.5 — Full Spatiotemporal Environment Recognition.
 * Builds oriented 2D OBB vehicle footprints from legal sensor tracks/rays, evaluates
 * arrival-time lateral corridor slices, detects wall-to-wall sealed barricades early
 * (14-18.5 m out), identifies 2-stage staggered chicane gates, and computes closing TTCs.
 */
export function recognizeEnvironmentSituation(obsWorld, worldModel = null, options = {}) {
  const recognitionMode = options?.recognitionMode === "v1-legacy" ? "v1-legacy" : "v2-full";
  const wm = worldModel ?? buildFusedEscapeWorldModel(obsWorld);
  const { player } = obsWorld;

  if (recognitionMode === "v1-legacy") {
    return {
      recognitionMode: "v1-legacy",
      recognizedHazard: "legacy-point-mode",
      forwardCorridorSealed: false,
      sealDistanceM: null,
      branchBeforeSeal: null,
      chicanePlan: {
        active: false,
        gate1LatM: 0,
        gate1FwdM: null,
        gate2LatM: 0,
        gate2FwdM: null,
        shiftM: 0,
      },
      labyrinthPath: {
        active: false,
        waypoints: [],
        maxStationIndex: -1,
        maxReachFwdM: 0,
        maxLatExcursionM: 0,
      },
      multiGateBlockage: false,
      hasSingleConstantCorridor: true,
      threatTtc: {
        rearClosingTtcS: null,
        flankClosingTtcS: null,
        frontLeadSpeedMps: null,
      },
      slipWindow: { active: false, preferredSide: 0, featherSeconds: 0 },
      jTurnExitHeading: wm.widestSectorHeading,
      vehicleBoxes: [],
      vehicleBoxCount: 0,
      corridorSlices: [],
    };
  }

  const sinEgo = Math.sin(player.heading ?? 0);
  const cosEgo = Math.cos(player.heading ?? 0);
  const roadHeading = wm.roadCtx.roadHeading;
  const roadSin = Math.sin(roadHeading);
  const roadCos = Math.cos(roadHeading);
  const roadRightX = Math.cos(roadHeading);
  const roadRightZ = -Math.sin(roadHeading);
  const roadHalfW = wm.roadCtx.roadWidthM * 0.5;

  // 1) Build free-space-consistent Oriented Vehicle Boxes from fusedTracks + contiguous ray clusters
  const clusters = buildVehicleRayClusters(wm.scan, player, sinEgo, cosEgo);
  const vehicleBoxes = [];

  for (let ti = 0; ti < wm.fusedTracks.length; ti++) {
    const tr = wm.fusedTracks[ti];
    if (tr.kind !== "police" && tr.kind !== "civilian") continue;

    let matchedCluster = null;
    let bestClusterDist = 1.9;
    for (let ci = 0; ci < clusters.length; ci++) {
      const c = clusters[ci];
      if (c.kind !== tr.kind) continue;
      for (let pi = 0; pi < c.points.length; pi++) {
        const d = Math.hypot(c.points[pi].x - tr.x, c.points[pi].z - tr.z);
        if (d < bestClusterDist) {
          bestClusterDist = d;
          matchedCluster = c;
        }
      }
    }

    let boxSin = roadSin;
    let boxCos = roadCos;
    if (tr.motionKnown && tr.speedMps >= 1.2) {
      boxSin = tr.vx / tr.speedMps;
      boxCos = tr.vz / tr.speedMps;
    } else if (matchedCluster && matchedCluster.spanM >= 2.25) {
      const fdx = matchedCluster.lastPt.x - matchedCluster.firstPt.x;
      const fdz = matchedCluster.lastPt.z - matchedCluster.firstPt.z;
      const fLen = Math.hypot(fdx, fdz);
      if (fLen > 1e-4) {
        boxSin = fdx / fLen;
        boxCos = fdz / fLen;
      }
    }

    const dist0 = Math.hypot(tr.x - player.x, tr.z - player.z);
    const uRayX = dist0 > 1e-4 ? (tr.x - player.x) / dist0 : sinEgo;
    const uRayZ = dist0 > 1e-4 ? (tr.z - player.z) / dist0 : cosEgo;

    if (matchedCluster && !matchedCluster.used && matchedCluster.spanM > 2.65 && tr.speedMps < 1.2) {
      // Multi-vehicle contiguous barricade run (e.g. cruisers parked bumper-to-bumper sealing a lane):
      // recess each box by exact OBB support depth along its ray so it NEVER protrudes into confirmed free space!
      matchedCluster.used = true;
      const segCount = Math.min(4, Math.max(2, Math.ceil(matchedCluster.spanM / 2.10)));
      for (let sIdx = 0; sIdx < segCount; sIdx++) {
        const frac = segCount === 1 ? 0.5 : sIdx / (segCount - 1);
        const pIdx = Math.min(
          matchedCluster.points.length - 1,
          Math.round(frac * (matchedCluster.points.length - 1)),
        );
        const pt = matchedCluster.points[pIdx];
        const pDist = Math.hypot(pt.x - player.x, pt.z - player.z);
        const ux = pDist > 1e-4 ? (pt.x - player.x) / pDist : uRayX;
        const uz = pDist > 1e-4 ? (pt.z - player.z) / pDist : uRayZ;
        const segSupport =
          2.05 * Math.abs(ux * roadSin + uz * roadCos) +
          0.88 * Math.abs(ux * roadCos - uz * roadSin);
        const segBox = {
          kind: tr.kind,
          x: pt.x + ux * segSupport,
          z: pt.z + uz * segSupport,
          vx: tr.vx,
          vz: tr.vz,
          speedMps: tr.speedMps,
          sin: roadSin,
          cos: roadCos,
          halfW: 0.88,
          halfL: 2.05,
          rightM: pt.rightM,
          forwardM: pt.forwardM,
          startGap: tr.startGap,
        };
        const clippedSeg = clipBoxAgainstOpenRays(
          player,
          wm.scan,
          wm.halfW,
          wm.halfL,
          segBox,
          pt.rangeM - wm.halfL,
          true,
        );
        if (clippedSeg) vehicleBoxes.push(clippedSeg);
      }
      continue;
    }

    const supportRecessM =
      2.05 * Math.abs(uRayX * boxSin + uRayZ * boxCos) +
      0.88 * Math.abs(uRayX * boxCos - uRayZ * boxSin);

    let boxX = tr.x + uRayX * supportRecessM;
    let boxZ = tr.z + uRayZ * supportRecessM;
    if (matchedCluster) {
      matchedCluster.used = true;
      const midX = 0.5 * (matchedCluster.firstPt.x + matchedCluster.lastPt.x);
      const midZ = 0.5 * (matchedCluster.firstPt.z + matchedCluster.lastPt.z);
      const midDist = Math.hypot(midX - player.x, midZ - player.z);
      const mUx = midDist > 1e-4 ? (midX - player.x) / midDist : uRayX;
      const mUz = midDist > 1e-4 ? (midZ - player.z) / midDist : uRayZ;
      const midSupport =
        2.05 * Math.abs(mUx * boxSin + mUz * boxCos) +
        0.88 * Math.abs(mUx * boxCos - mUz * boxSin);
      boxX = midX + mUx * midSupport;
      boxZ = midZ + mUz * midSupport;
      // Carve away from confirmed open adjacent ray so corner hits never steal real gate width
      const rayRightX = mUz;
      const rayRightZ = -mUx;
      if (matchedCluster.leftRayFree && !matchedCluster.rightRayFree) {
        boxX += rayRightX * 0.42;
        boxZ += rayRightZ * 0.42;
      } else if (matchedCluster.rightRayFree && !matchedCluster.leftRayFree) {
        boxX -= rayRightX * 0.42;
        boxZ -= rayRightZ * 0.42;
      }
    }

    const box = {
      kind: tr.kind,
      x: boxX,
      z: boxZ,
      vx: tr.vx,
      vz: tr.vz,
      speedMps: tr.speedMps,
      sin: boxSin,
      cos: boxCos,
      halfW: 0.88,
      halfL: 2.05,
      rightM: tr.rightM,
      forwardM: tr.forwardM,
      startGap: tr.startGap,
    };
    const clippedBox = clipBoxAgainstOpenRays(player, wm.scan, wm.halfW, wm.halfL, box, tr.startGap, false);
    if (clippedBox) vehicleBoxes.push(clippedBox);
  }

  // 2) Spatiotemporal Lateral Corridor Slices along roadCtx.roadHeading (0.60 m lateral spacing)
  const latStepM = 0.60;
  const maxSliceLat = Math.max(latStepM, roadHalfW - wm.halfW + 0.25);
  const latOffsets = [];
  const halfSteps = Math.max(1, Math.floor(maxSliceLat / latStepM));
  for (let k = -halfSteps; k <= halfSteps; k++) {
    latOffsets.push(Math.round(k * latStepM * 1000) / 1000);
  }

  const centerOriginX = wm.roadCtx.centerOriginX;
  const centerOriginZ = wm.roadCtx.centerOriginZ;
  const egoFwdOnRoad =
    (player.x - centerOriginX) * roadSin + (player.z - centerOriginZ) * roadCos;
  const egoPaceMps = Math.max(Math.abs(player.speed ?? 0), 6.5);

  _sliceProbe.width = wm.halfW * 2;
  _sliceProbe.length = wm.halfL * 2;
  _sliceProbe.heading = roadHeading;
  _sliceProbe._sin = roadSin;
  _sliceProbe._cos = roadCos;
  const sliceStatics = [];
  const sliceHalfPad = wm.halfW + wm.halfL + 0.4;
  for (let si = 0; si < wm.nearStatics.length; si++) {
    const st = wm.nearStatics[si];
    const halfSpan = ((st.width ?? 4) + (st.length ?? 4)) * 0.5;
    const dxS = st.x - centerOriginX, dzS = st.z - centerOriginZ;
    const sFwd = dxS * roadSin + dzS * roadCos - egoFwdOnRoad;
    if (sFwd < -(halfSpan + 4.5) || sFwd > 38.5 + halfSpan) continue;
    const sLat = Math.abs(dxS * roadRightX + dzS * roadRightZ);
    if (sLat > maxSliceLat + halfSpan + 3.5) continue;
    sliceStatics.push({ st, reach: halfSpan + sliceHalfPad });
  }
  const sliceVehBoxes = vehicleBoxes.filter(box => !(box.forwardM < -2.0 && Math.abs(box.rightM) < 2.4));
  const sliceRayObs = wm.rayObstacles.filter(ro => ro.forwardM >= 1.5 && !(ro.kind === "pedestrian" && wm.egoOnAsphalt && !ro.onAsphalt));
  const slicePedTracks = wm.fusedTracks.filter(tr => tr.kind === "pedestrian" && tr.forwardM >= -0.5);

  const evalOffsetAtTime = (d, lat, tEval, civExtraBufferM = 0.38) => {
    _sliceProbe.x = centerOriginX + roadSin * (egoFwdOnRoad + d) + roadRightX * lat;
    _sliceProbe.z = centerOriginZ + roadCos * (egoFwdOnRoad + d) + roadRightZ * lat;
    if (wm.roads.length > 0 && !checkPoseSupport(_sliceProbe, wm.roads, wm.effectiveCurb, true).supported) {
      return -1.0;
    }
    let minGap = 4.0;
    for (let si = 0; si < sliceStatics.length; si++) {
      const item = sliceStatics[si];
      const st = item.st;
      if (Math.abs(_sliceProbe.x - st.x) > item.reach || Math.abs(_sliceProbe.z - st.z) > item.reach) continue;
      if (overlaps(_sliceProbe, st, 0.10)) return -0.5;
    }
    for (let bi = 0; bi < sliceVehBoxes.length; bi++) {
      const box = sliceVehBoxes[bi];
      const bx = box.x + box.vx * tEval;
      const bz = box.z + box.vz * tEval;
      const dxB = bx - _sliceProbe.x, dzB = bz - _sliceProbe.z;
      if (dxB * dxB + dzB * dzB > 46.24) continue;
      const gap = orientedVehicleGap(
        _sliceProbe,
        wm.halfW,
        wm.halfL,
        bx,
        bz,
        box.sin,
        box.cos,
        box.halfW,
        box.halfL,
      );
      const civPad = box.kind === "civilian" ? civExtraBufferM : 0;
      const req = 0.10 + civPad;
      if (gap < req) return gap - req;
      const effGap = gap - civPad;
      if (effGap < minGap) minGap = effGap;
    }
    const tRay = Math.min(tEval, 1.50);
    for (let ri = 0; ri < sliceRayObs.length; ri++) {
      const ro = sliceRayObs[ri];
      const rx = ro.x + ro.vx * tRay;
      const rz = ro.z + ro.vz * tRay;
      const dxR = rx - _sliceProbe.x, dzR = rz - _sliceProbe.z;
      if (dxR * dxR + dzR * dzR > 33.64) continue;
      const gap = boxGapToPoint(_sliceProbe, rx, rz, wm.halfW, wm.halfL);
      const civPad = ro.kind === "civilian" ? civExtraBufferM : 0;
      const req = ro.kind === "pedestrian" ? 1.15 : 0.10 + civPad;
      if (gap < req) return gap - req;
      const effGap = gap - civPad;
      if (effGap < minGap) minGap = effGap;
    }
    for (let ti = 0; ti < slicePedTracks.length; ti++) {
      const tr = slicePedTracks[ti];
      const px = tr.x + tr.vx * tRay;
      const pz = tr.z + tr.vz * tRay;
      const dxP = px - _sliceProbe.x, dzP = pz - _sliceProbe.z;
      if (dxP * dxP + dzP * dzP > 36.0) continue;
      if (wm.egoOnAsphalt && !tr.onAsphalt && !isPointOnDrivingAsphalt(px, pz, wm.drivingRoads, -0.05)) continue;
      const gap = boxGapToPoint(_sliceProbe, px, pz, wm.halfW, wm.halfL);
      if (gap < 1.15) return gap - 1.15;
      if (gap < minGap) minGap = gap;
    }
    for (let ci = 0; ci < wm.cvPedestrianZones.length; ci++) {
      const cz = wm.cvPedestrianZones[ci];
      if (Math.abs(cz.secondsAhead - tRay) > 0.65) continue;
      const gap = boxGapToPoint(_sliceProbe, cz.x, cz.z, wm.halfW, wm.halfL);
      if (gap < 1.15) return gap - 1.15;
      if (gap < minGap) minGap = gap;
    }
    return minGap;
  };

  const rawSlices = [];
  let forwardCorridorSealed = false;
  let sealDistanceM = null;
  let branchBeforeSeal = null;

  for (let si = 0; si < CORRIDOR_STATIONS_M.length; si++) {
    const d = CORRIDOR_STATIONS_M[si];
    const tArr = d / egoPaceMps;
    const tPred = Math.min(tArr, 1.8);
    const clearFlags = new Array(latOffsets.length);
    const clearances = new Float64Array(latOffsets.length);
    let clearCount = 0;
    let maxContiguousRun = 0;
    let curRun = 0;

    for (let k = 0; k < latOffsets.length; k++) {
      const gap = evalOffsetAtTime(d, latOffsets[k], tPred, 0.38);
      const isClear = gap >= 0;
      clearFlags[k] = isClear;
      clearances[k] = gap;
      if (isClear) {
        clearCount++;
        curRun++;
        if (curRun > maxContiguousRun) maxContiguousRun = curRun;
      } else {
        curRun = 0;
      }
    }

    const maxContiguousClearWidthM =
      maxContiguousRun > 0 ? Number((wm.egoWidth + 0.20 + (maxContiguousRun - 1) * latStepM).toFixed(2)) : 0;
    const bestWindow = findBestWindowInSlice(latOffsets, clearFlags, clearances, wm.roadCtx.egoRightFromCenterM);

    // Check sealed forward barricade at d <= 18.5 m:
    // Require true vehicle/building wall-to-wall seal (not a single lane with open gap >= 16.5m or pedestrian-only wait)!
    if (
      !forwardCorridorSealed &&
      d <= 18.5 &&
      clearCount === 0 &&
      wm.bestGapCorridorClearM < 16.5 &&
      wm.openCorridorClearM < 18.5 &&
      wm.frontClearM < 18.5 &&
      !(
        wm.openVisualSectors?.[0]?.rangeM >= 22.0 &&
        Math.abs(wm.openVisualSectors[0].relAngleRad) <= 1.05
      )
    ) {
      let staticVehClearCount = 0;
      for (let k = 0; k < latOffsets.length; k++) {
        // Test vehicle/building seal at t=0.20s excluding walking pedestrians
        _sliceProbe.x = centerOriginX + roadSin * (egoFwdOnRoad + d) + roadRightX * latOffsets[k];
        _sliceProbe.z = centerOriginZ + roadCos * (egoFwdOnRoad + d) + roadRightZ * latOffsets[k];
        if (wm.roads.length > 0 && !checkPoseSupport(_sliceProbe, wm.roads, wm.effectiveCurb, true).supported) {
          continue;
        }
        let blocked = false;
        for (let si2 = 0; si2 < wm.nearStatics.length; si2++) {
          if (overlaps(_sliceProbe, wm.nearStatics[si2], 0.10)) {
            blocked = true;
            break;
          }
        }
        if (!blocked) {
          for (let bi = 0; bi < vehicleBoxes.length; bi++) {
            const box = vehicleBoxes[bi];
            if (box.forwardM < -2.0 && Math.abs(box.rightM) < 2.4) continue;
            // Moving forward civilian traffic does not permanently seal a street into a cul-de-sac
            if (box.kind === "civilian" && box.speedMps >= 1.5) continue;
            if (
              orientedVehicleGap(
                _sliceProbe,
                wm.halfW,
                wm.halfL,
                box.x + box.vx * 0.20,
                box.z + box.vz * 0.20,
                box.sin,
                box.cos,
                box.halfW,
                box.halfL,
              ) < 0.10
            ) {
              blocked = true;
              break;
            }
          }
        }
        if (!blocked) {
          for (let ri = 0; ri < wm.rayObstacles.length; ri++) {
            const ro = wm.rayObstacles[ri];
            if (ro.forwardM < 1.5 || ro.kind === "pedestrian") continue;
            if (ro.kind === "civilian" && Math.hypot(ro.vx, ro.vz) >= 1.5) continue;
            if (boxGapToPoint(_sliceProbe, ro.x + ro.vx * 0.20, ro.z + ro.vz * 0.20, wm.halfW, wm.halfL) < 0.10) {
              blocked = true;
              break;
            }
          }
        }
        if (!blocked) {
          staticVehClearCount++;
          break;
        }
      }
      if (staticVehClearCount === 0) {
        const earlyBranch =
          wm.crossBranches.find((br) => br.forwardM < d - 1.5 && br.sectorMinRayM >= 9.0 && br.openDistanceM >= 22) ??
          null;
        if (!earlyBranch) {
          forwardCorridorSealed = true;
          sealDistanceM = d;
          branchBeforeSeal = null;
        } else {
          branchBeforeSeal = earlyBranch.roadId;
        }
      }
    }

    rawSlices.push({
      d,
      tArr: Number(tArr.toFixed(2)),
      clearFlags,
      clearances,
      clearCount,
      maxContiguousClearWidthM,
      bestWindow,
    });
  }

  // 3) 7-Station Dynamic Programming Multi-Stage Labyrinth Path (labyrinthPath) + 2-Stage Chicane Recognition
  const nStations = rawSlices.length;
  const nLat = latOffsets.length;
  const egoLat0 = wm.roadCtx.egoRightFromCenterM;
  const dpScores = Array.from({ length: nStations }, () => new Float64Array(nLat).fill(-Infinity));
  const dpParents = Array.from({ length: nStations }, () => new Int16Array(nLat).fill(-1));

  if (nStations > 0 && nLat > 0) {
    const d0 = CORRIDOR_STATIONS_M[0];
    const maxShift0 = Math.max(3.65, d0 * 0.56);
    const initSlopeShift = Math.sin(angleDelta(player.heading ?? roadHeading, roadHeading)) * d0;
    const midD0 = 0.5 * d0;
    const tMid0 = Math.min(midD0 / egoPaceMps, 1.8);
    for (let k = 0; k < nLat; k++) {
      if (!rawSlices[0].clearFlags[k]) continue;
      const curShift = latOffsets[k] - egoLat0;
      if (Math.abs(curShift) > maxShift0 + 1e-6) continue;
      const midLat0 = 0.5 * (egoLat0 + latOffsets[k]);
      if (evalOffsetAtTime(midD0, midLat0, tMid0, 0.38) < -0.05) continue;
      const gap = rawSlices[0].clearances[k];
      const secondDiffJerk = Math.abs(curShift - initSlopeShift);
      dpScores[0][k] =
        12.0 + 2.5 * Math.min(1.5, gap) - 0.55 * Math.abs(curShift) - 0.35 * secondDiffJerk;
    }

    for (let si = 1; si < nStations; si++) {
      const d = CORRIDOR_STATIONS_M[si];
      const dPrev = CORRIDOR_STATIONS_M[si - 1];
      const stepD = d - dPrev;
      const maxShiftForStep = Math.max(2.80, stepD * 0.56);
      const midD = 0.5 * (dPrev + d);
      const tMid = Math.min(midD / egoPaceMps, 1.8);
      // 0 = untested, 1 = clear, 2 = blocked (evaluated lazily only for reachable DP transitions)
      const midClearState = new Uint8Array(2 * nLat - 1);
      for (let k = 0; k < nLat; k++) {
        if (!rawSlices[si].clearFlags[k]) continue;
        const gap = rawSlices[si].clearances[k];
        let bestParent = -1;
        let bestNodeScore = -Infinity;
        for (let kPrev = 0; kPrev < nLat; kPrev++) {
          const prevScore = dpScores[si - 1][kPrev];
          if (prevScore === -Infinity) continue;
          const curShift = latOffsets[k] - latOffsets[kPrev];
          if (Math.abs(curShift) > maxShiftForStep + 1e-6) continue;
          const mIdx = kPrev + k;
          let mState = midClearState[mIdx];
          if (mState === 0) {
            const midLat = (-halfSteps + 0.5 * mIdx) * latStepM;
            mState = evalOffsetAtTime(midD, midLat, tMid, 0.38) >= 0 ? 1 : 2;
            midClearState[mIdx] = mState;
          }
          if (mState !== 1) continue;
          const latPrev2 = si === 1 ? egoLat0 : latOffsets[dpParents[si - 1][kPrev]];
          const prevShift = latOffsets[kPrev] - latPrev2;
          const secondDiffJerk = Math.abs(curShift - prevShift);
          const candScore =
            prevScore +
            12.0 +
            2.5 * Math.min(1.5, gap) -
            0.55 * Math.abs(curShift) -
            0.35 * secondDiffJerk;
          if (candScore > bestNodeScore) {
            bestNodeScore = candScore;
            bestParent = kPrev;
          }
        }
        if (bestParent >= 0) {
          dpScores[si][k] = bestNodeScore;
          dpParents[si][k] = bestParent;
        }
      }
    }
  }

  let bestDpSi = -1;
  let bestDpK = -1;
  let bestDpScore = -Infinity;
  for (let si = 0; si < nStations; si++) {
    for (let k = 0; k < nLat; k++) {
      if (dpScores[si][k] > bestDpScore) {
        bestDpScore = dpScores[si][k];
        bestDpSi = si;
        bestDpK = k;
      }
    }
  }

  const labyrinthWaypoints = [];
  let maxLatExcursionM = 0;
  if (bestDpSi >= 0 && bestDpK >= 0) {
    const idxChain = new Array(bestDpSi + 1);
    let curK = bestDpK;
    for (let si = bestDpSi; si >= 0; si--) {
      idxChain[si] = curK;
      curK = dpParents[si][curK];
    }
    for (let si = 0; si <= bestDpSi; si++) {
      const latM = latOffsets[idxChain[si]];
      const exc = Math.abs(latM - egoLat0);
      if (exc > maxLatExcursionM) maxLatExcursionM = exc;
      labyrinthWaypoints.push({
        fwdM: CORRIDOR_STATIONS_M[si],
        latM,
        clearanceM: Number(rawSlices[si].clearances[idxChain[si]].toFixed(3)),
      });
    }
  }

  const labyrinthPath = {
    active: labyrinthWaypoints.length >= 2,
    waypoints: labyrinthWaypoints,
    maxStationIndex: bestDpSi,
    maxReachFwdM: labyrinthWaypoints.length ? labyrinthWaypoints[labyrinthWaypoints.length - 1].fwdM : 0,
    maxLatExcursionM: Number(maxLatExcursionM.toFixed(2)),
    score: Number.isFinite(bestDpScore) ? Number(bestDpScore.toFixed(3)) : null,
  };

  let hasSingleConstantCorridor = false;
  const checkStationsLen = Math.min(6, rawSlices.length); // 6.5 .. 31.0 m
  for (let k = 0; k < latOffsets.length; k++) {
    if (Math.abs(latOffsets[k] - wm.roadCtx.egoRightFromCenterM) > 4.2) continue;
    let allClear = true;
    for (let si = 0; si < checkStationsLen; si++) {
      if (!rawSlices[si].clearFlags[k] || rawSlices[si].clearances[k] < 0.14) {
        allClear = false;
        break;
      }
    }
    if (allClear) {
      hasSingleConstantCorridor = true;
      break;
    }
  }

  let restrictedGateSlices = 0;
  for (let si = 0; si < rawSlices.length; si++) {
    if (rawSlices[si].clearCount > 0 && rawSlices[si].clearCount < latOffsets.length) {
      restrictedGateSlices++;
    }
  }
  const multiGateBlockage =
    !forwardCorridorSealed && !hasSingleConstantCorridor && restrictedGateSlices >= 1;

  let chicanePlan = {
    active: false,
    gate1LatM: 0,
    gate1FwdM: null,
    gate2LatM: 0,
    gate2FwdM: null,
    shiftM: 0,
  };

  if (!forwardCorridorSealed && !hasSingleConstantCorridor) {
    // Evaluate near-static/roadblock structure (t=0.25s) alongside arrival-time slices so a distant flanker
    // crossing at t=1.3s never masks Stage 1's true longitudinal exit station (d ~ 11.5m)!
    const staticSlices = CORRIDOR_STATIONS_M.slice(0, 6).map((d) => {
      const cf = new Array(latOffsets.length);
      const cl = new Float64Array(latOffsets.length);
      let cc = 0;
      for (let k = 0; k < latOffsets.length; k++) {
        const g = evalOffsetAtTime(d, latOffsets[k], 0.25);
        cf[k] = g >= 0;
        cl[k] = g;
        if (g >= 0) cc++;
      }
      return { d, clearFlags: cf, clearances: cl, clearCount: cc, bestWindow: findBestWindowInSlice(latOffsets, cf, cl, wm.roadCtx.egoRightFromCenterM) };
    });

    // Zone 1: stations in 6.5 .. 15.5 m (indices 0, 1, 2)
    let bestS1 = null;
    let s1Exit = null;
    if (wm.inInitialSiegePocket) {
      let bestS1Idx = -1;
      const gateMaxClear = Math.max(1, latOffsets.length - 5);
      for (let si = 0; si <= 2 && si < staticSlices.length; si++) {
        const sl = rawSlices[si].clearCount > 0 ? rawSlices[si] : staticSlices[si];
        const stSl = staticSlices[si];
        if (stSl.clearCount > 0 && stSl.clearCount <= gateMaxClear) {
          if (!bestS1 || stSl.clearCount <= bestS1.clearCount) {
            bestS1 = stSl;
            bestS1Idx = si;
          }
        } else if (sl.clearCount > 0 && sl.clearCount <= gateMaxClear) {
          if (!bestS1 || sl.clearCount <= bestS1.clearCount) {
            bestS1 = sl;
            bestS1Idx = si;
          }
        }
      }
      if (!bestS1) {
        for (let si = 0; si <= 2 && si < staticSlices.length; si++) {
          const stSl = staticSlices[si];
          if (stSl.clearCount > 0 && stSl.clearCount < latOffsets.length) {
            if (!bestS1 || stSl.clearCount <= bestS1.clearCount) {
              bestS1 = stSl;
              bestS1Idx = si;
            }
          }
        }
      }
      s1Exit = bestS1;
      if (bestS1 && bestS1Idx >= 0 && bestS1Idx + 1 <= 2 && bestS1Idx + 1 < staticSlices.length) {
        const nextSt = staticSlices[bestS1Idx + 1];
        if (
          nextSt.clearCount > 0 &&
          nextSt.clearCount <= bestS1.clearCount + 3 &&
          nextSt.bestWindow &&
          bestS1.bestWindow &&
          Math.sign(nextSt.bestWindow.centerLatM) === Math.sign(bestS1.bestWindow.centerLatM)
        ) {
          s1Exit = nextSt;
        }
      }
    } else {
      for (let si = 0; si <= 2 && si < staticSlices.length; si++) {
        const sl = rawSlices[si].clearCount > 0 ? rawSlices[si] : staticSlices[si];
        const stSl = staticSlices[si];
        if (stSl.clearCount > 0 && stSl.clearCount < latOffsets.length) {
          if (!bestS1 || stSl.clearCount <= bestS1.clearCount) bestS1 = stSl;
          s1Exit = stSl;
        } else if (sl.clearCount > 0 && sl.clearCount < latOffsets.length) {
          if (!bestS1 || sl.clearCount <= bestS1.clearCount) bestS1 = sl;
          if (!s1Exit) s1Exit = sl;
        }
      }
    }
    if (bestS1) {
      const exitD1 = s1Exit ? s1Exit.d : bestS1.d;
      const zone1Clear = new Array(latOffsets.length);
      const zone1Clearance = new Float64Array(latOffsets.length);
      for (let k = 0; k < latOffsets.length; k++) {
        let ok = true;
        let minC = 4.0;
        for (let si = 0; si < staticSlices.length && staticSlices[si].d <= exitD1 + 0.1; si++) {
          const checkSl = rawSlices[si].clearCount > 0 ? rawSlices[si] : staticSlices[si];
          if (!checkSl.clearFlags[k]) {
            ok = false;
            break;
          }
          if (checkSl.clearances[k] < minC) minC = checkSl.clearances[k];
        }
        zone1Clear[k] = ok;
        zone1Clearance[k] = ok ? minC : -1;
      }
      const gate1Win = findBestWindowInSlice(
        latOffsets,
        zone1Clear,
        zone1Clearance,
        wm.roadCtx.egoRightFromCenterM,
      );

      if (gate1Win) {
        // Zone 2: stations in 18.0 .. 27.0 m (indices 3, 4, 5) where gate1Win becomes blocked
        let bestS2 = null;
        for (let si = 3; si <= 5 && si < staticSlices.length; si++) {
          const sl = rawSlices[si].clearCount > 0 ? rawSlices[si] : staticSlices[si];
          if (sl.d < exitD1 + 3.4 || sl.clearCount <= 0 || sl.clearCount >= latOffsets.length) continue;
          let kNearest1 = 0;
          let bestKDist = Infinity;
          for (let k = 0; k < latOffsets.length; k++) {
            const kd = Math.abs(latOffsets[k] - gate1Win.centerLatM);
            if (kd < bestKDist) {
              bestKDist = kd;
              kNearest1 = k;
            }
          }
          if (!sl.clearFlags[kNearest1] || sl.clearances[kNearest1] < 0.12) {
            if (!bestS2 || sl.clearCount < bestS2.clearCount) bestS2 = sl;
          }
        }

        if (bestS2 && bestS2.bestWindow) {
          const w1 = gate1Win;
          const w2 = bestS2.bestWindow;
          const span1 = w1.maxLatM - w1.minLatM;
          const span2 = w2.maxLatM - w2.minLatM;
          const baseM1 = Math.min(1.25, span1 * 0.42);
          const baseM2 = Math.min(1.25, span2 * 0.42);
          const baseSafe1 = clamp(
            wm.roadCtx.egoRightFromCenterM,
            w1.minLatM + baseM1,
            w1.maxLatM - baseM1,
          );
          const baseSafe2 = clamp(baseSafe1, w2.minLatM + baseM2, w2.maxLatM - baseM2);
          if (Math.abs(baseSafe2 - baseSafe1) >= 1.6) {
            const safe1 = baseSafe1;
            let safe2 = baseSafe2;
            let effExitD1 = exitD1;
            const tightGate2Margin = wm.inInitialSiegePocket && Math.abs(baseSafe2) < 1.22;
            if (tightGate2Margin) {
              const margin2 = Math.min(1.48, span2 * 0.44);
              safe2 = clamp(
                0.55 * w2.centerLatM + 0.45 * baseSafe2,
                w2.minLatM + margin2,
                w2.maxLatM - margin2,
              );
            } else if (wm.inInitialSiegePocket && staticSlices[2]?.clearCount > 0 && staticSlices[2].clearCount < latOffsets.length) {
              effExitD1 = staticSlices[2].d;
            }
            const shiftM = safe2 - safe1;
            chicanePlan = {
              active: true,
              gate1LatM: Number(safe1.toFixed(2)),
              gate1FwdM: effExitD1,
              origGate1FwdM: effExitD1,
              advM: 0,
              gate2LatM: Number(safe2.toFixed(2)),
              gate2FwdM: bestS2.d,
              shiftM: Number(shiftM.toFixed(2)),
              tightGate2Margin,
              roadHeading,
              centerOriginX,
              centerOriginZ,
            };
          }
        }
      }
    }
  }

  // 4) Closing Threat TTC Map & Slip-Gap Window
  const egoVx = sinEgo * (player.speed ?? 0);
  const egoVz = cosEgo * (player.speed ?? 0);
  let rearClosingTtcS = Infinity;
  let flankClosingTtcS = Infinity;
  let flankPreferredSide = 0;
  let frontLeadSpeedMps = null;
  let movingNearbyVehicles = 0;

  for (let ti = 0; ti < wm.fusedTracks.length; ti++) {
    const tr = wm.fusedTracks[ti];
    if (tr.kind !== "police" && tr.kind !== "civilian") continue;
    if (tr.speedMps >= 1.5 && Math.hypot(tr.rightM, tr.forwardM) <= 24) {
      movingNearbyVehicles++;
    }
    const relVx = tr.vx - egoVx;
    const relVz = tr.vz - egoVz;
    const relFwdMps = relVx * sinEgo + relVz * cosEgo;
    const relRightMps = relVx * cosEgo - relVz * sinEgo;

    if (tr.forwardM < -1.2 && Math.abs(tr.rightM) <= 3.6 && relFwdMps > 0.8) {
      const distRear = Math.max(0.1, -tr.forwardM - wm.halfL - 2.0);
      const ttc = distRear / relFwdMps;
      if (ttc < rearClosingTtcS) rearClosingTtcS = ttc;
    }

    if (Math.abs(tr.rightM) >= 1.5 && tr.forwardM >= -4.5 && tr.forwardM <= 26.0) {
      const closingLatMps = -Math.sign(tr.rightM) * relRightMps;
      if (closingLatMps > 1.1) {
        const latGap = Math.max(0.1, Math.abs(tr.rightM) - wm.halfW - 0.9);
        const ttc = latGap / closingLatMps;
        if (ttc < flankClosingTtcS) {
          flankClosingTtcS = ttc;
          flankPreferredSide = -Math.sign(tr.rightM);
        }
      }
    }
  }

  if (wm.nearestForwardBlocker && wm.nearestForwardBlocker.speedMps >= 1.4) {
    const leadAlongRoad =
      wm.nearestForwardBlocker.vx * roadSin + wm.nearestForwardBlocker.vz * roadCos;
    if (leadAlongRoad >= 1.2) {
      frontLeadSpeedMps = Number(leadAlongRoad.toFixed(2));
    }
  }

  const rearTtcOut = rearClosingTtcS <= 6.0 ? Number(rearClosingTtcS.toFixed(2)) : null;
  const flankTtcOut = flankClosingTtcS <= 6.0 ? Number(flankClosingTtcS.toFixed(2)) : null;
  const preferredSlipSide =
    wm.bestGapOffsetM !== 0
      ? Math.sign(wm.bestGapOffsetM)
      : flankPreferredSide !== 0
        ? flankPreferredSide
        : wm.frontRightClearSum >= wm.frontLeftClearSum
          ? 1
          : -1;
  const slipActive = Boolean(
    (flankTtcOut !== null && flankTtcOut <= 2.6) ||
    (frontLeadSpeedMps !== null && frontLeadSpeedMps >= 1.5),
  );

  // 5) Compute optimal J-Turn exit heading (open upstream/rear cross-branch in [-19.5, +6.5]m or opposite road heading)
  const oppositeRoadHeading = Math.atan2(-roadSin, -roadCos);
  let jTurnExitHeading = oppositeRoadHeading;
  let bestExitScore = -Infinity;
  const nRays = wm.scan.rays.length;
  const scoreExitHeading = (candHeading, bonus = 0) => {
    const relA = angleDelta(candHeading, player.heading ?? 0);
    const cIdx = ((Math.round(relA / RAY_STEP) % nRays) + nRays) % nRays;
    let minR = PURSUIT_SCAN_RANGE_M;
    let sumR = 0;
    for (let off = -2; off <= 2; off++) {
      const r = wm.scan.rays[(cIdx + off + nRays) % nRays].rangeM;
      sumR += r;
      if (r < minR) minR = r;
    }
    return sumR / 5 + Math.min(20, minR) * 0.8 + bonus;
  };

  bestExitScore = scoreExitHeading(oppositeRoadHeading, 6.0);
  if (Array.isArray(wm.rearCrossBranches)) {
    for (let bi = 0; bi < wm.rearCrossBranches.length; bi++) {
      const rb = wm.rearCrossBranches[bi];
      if (rb.armSealed) continue;
      if (rb.sectorMinRayM < 8.5 && ((rb.armPassableM ?? 0) < 22 || (rb.sectorMaxRayM ?? 0) < 13.5)) continue;
      const sc = scoreExitHeading(rb.branchHeading, Math.min(18, (rb.armPassableM ?? rb.openDistanceM) * 0.45));
      if (sc > bestExitScore) {
        bestExitScore = sc;
        jTurnExitHeading = rb.branchHeading;
      }
    }
  }

  let recognizedHazard = "open-corridor";
  if (forwardCorridorSealed) {
    recognizedHazard = "sealed-barricade";
  } else if (wm.hasDirectPedHazard || (wm.nearestOnAsphaltPed && wm.nearestOnAsphaltPed.forwardM <= 28)) {
    recognizedHazard = "crosswalk-pedestrians";
  } else if (chicanePlan.active) {
    recognizedHazard = "staggered-chicane";
  } else if (frontLeadSpeedMps !== null && movingNearbyVehicles >= 2) {
    recognizedHazard = "rolling-box";
  } else if ((flankTtcOut !== null && flankTtcOut <= 2.8) || wm.isEncircledPocket) {
    recognizedHazard = "intersection-pincer";
  }

  const corridorSlices = rawSlices.map((sl) => ({
    distanceM: sl.d,
    tArrivalS: sl.tArr,
    clearCount: sl.clearCount,
    maxClearWidthM: sl.maxContiguousClearWidthM,
    bestCenterLatM: sl.bestWindow ? Number(sl.bestWindow.centerLatM.toFixed(2)) : null,
  }));

  return {
    recognitionMode: "v2-full",
    recognizedHazard,
    forwardCorridorSealed,
    sealDistanceM,
    branchBeforeSeal,
    chicanePlan,
    labyrinthPath,
    multiGateBlockage,
    hasSingleConstantCorridor,
    threatTtc: {
      rearClosingTtcS: rearTtcOut,
      flankClosingTtcS: flankTtcOut,
      frontLeadSpeedMps,
    },
    slipWindow: {
      active: slipActive,
      preferredSide: preferredSlipSide,
      featherSeconds: 0.30,
    },
    jTurnExitHeading,
    oppositeRoadHeading,
    vehicleBoxes,
    vehicleBoxCount: vehicleBoxes.length,
    corridorSlices,
  };
}

/**
 * Layer 2 — Tactical Decision Model.
 * Scores explicit tactical modes in [0, 1] (including CHICANE_WEAVE and early sealed-corridor
 * ENCIRCLEMENT_BREAKOUT in v2-full) and selects tacticalMode.
 */
export function selectTacticalEscapeDecision(
  obsWorld,
  worldModel,
  plannerState = null,
  situation = null,
  options = {},
) {
  const state = plannerState ?? getPlannerState(obsWorld);
  const isV2 =
    options?.recognitionMode !== "v1-legacy" && situation?.recognitionMode !== "v1-legacy";
  const { player, tick } = obsWorld;
  const speed = player.speed ?? 0;
  const absSpeed = Math.abs(speed);

  if (worldModel.isEncircledPocket && !state.pocketActive) {
    state.pocketOrigin = tick <= 18 ? { ...state.episodeOrigin } : { x: player.x, z: player.z };
    state.pocketActive = true;
  } else if (state.pocketActive) {
    const dispFromPocket = Math.hypot(player.x - state.pocketOrigin.x, player.z - state.pocketOrigin.z);
    if (dispFromPocket >= 34 && !worldModel.isEncircledPocket) {
      state.pocketActive = false;
    }
  }

  // Track world-locked chicane continuity across Gate 1 -> Gate 2 in v2-full (never overwrite once committed past Gate 1!)
  let effectiveChicane = null;
  if (isV2) {
    if (
      state.activeChicane &&
      state.activeChicane.road === worldModel.roadCtx.road &&
      tick <= state.activeChicane.untilTick &&
      !situation?.forwardCorridorSealed
    ) {
      const advM =
        (player.x - state.activeChicane.originX) * Math.sin(state.activeChicane.roadHeading) +
        (player.z - state.activeChicane.originZ) * Math.cos(state.activeChicane.roadHeading);
      const exitedOntoBranch =
        advM > state.activeChicane.gate1FwdM + 3.0 &&
        Math.abs(angleDelta(player.heading ?? 0, state.activeChicane.roadHeading)) > 0.46 &&
        Math.abs(worldModel.roadCtx.egoRightFromCenterM) > 4.2;
      if (!exitedOntoBranch && advM >= -1.0 && advM < state.activeChicane.gate2FwdM + 2.5) {
        effectiveChicane = {
          active: true,
          gate1LatM: state.activeChicane.gate1LatM,
          gate1FwdM: state.activeChicane.gate1FwdM - advM,
          origGate1FwdM: state.activeChicane.gate1FwdM,
          advM,
          gate2LatM: state.activeChicane.gate2LatM,
          gate2FwdM: Math.max(3.0, state.activeChicane.gate2FwdM - advM),
          shiftM: state.activeChicane.shiftM,
          tightGate2Margin: Boolean(state.activeChicane.tightGate2Margin),
          roadHeading: state.activeChicane.roadHeading,
          centerOriginX: state.activeChicane.centerOriginX,
          centerOriginZ: state.activeChicane.centerOriginZ,
        };
      } else {
        state.activeChicane = null;
      }
    }
    if (!effectiveChicane && situation?.chicanePlan?.active && !situation?.forwardCorridorSealed) {
      effectiveChicane = situation.chicanePlan;
      state.activeChicane = {
        ...effectiveChicane,
        road: worldModel.roadCtx.road,
        originX: player.x,
        originZ: player.z,
        roadHeading: worldModel.roadCtx.roadHeading,
        centerOriginX: worldModel.roadCtx.centerOriginX,
        centerOriginZ: worldModel.roadCtx.centerOriginZ,
        untilTick: tick + 150,
      };
    }
  }

  const faultSuppressRearNitro = Boolean(obsWorld?.pursuit?.frozenDriver?._faultSuppressRearNitro);
  worldModel.faultSuppressRearNitro = faultSuppressRearNitro;
  const nitroUrgency = analyzePursuitNitroUrgency(obsWorld, worldModel, situation, state);
  const rearClosingForbidsReverse = shouldForbidReverseUnderRearClosing({
    player,
    worldModel,
    situation,
    nitroUrgency,
    scan: worldModel.scan,
    stalledScans: state?.stalledScans ?? 0,
    faultSuppressRearNitro,
  });

  // Track persistent sealed-corridor turnaround state (Shield-Verified K-Turn / J-Turn in v2-full)
  if (isV2) {
    const distFromEpStart = Math.hypot(
      player.x - state.episodeOrigin.x,
      player.z - state.episodeOrigin.z,
    );
    if (
      !rearClosingForbidsReverse &&
      situation?.forwardCorridorSealed &&
      situation.sealDistanceM !== null &&
      situation.sealDistanceM <= 19.5 &&
      !situation.branchBeforeSeal &&
      !state.activeChicane &&
      !state.sealedTrap &&
      (distFromEpStart < 9.5 || absSpeed < 4.5) &&
      tick >= state.jTurnCooldownUntilTick
    ) {
      const trapH = worldModel.roadCtx.roadHeading;
      const openRearBranches = (worldModel.rearCrossBranches ?? [])
        .filter(
          (rb) =>
            !rb.armSealed &&
            (rb.sectorMinRayM >= 8.5 ||
              ((rb.armPassableM ?? 0) >= 22 && (rb.sectorMaxRayM ?? 0) >= 13.5)),
        )
        .sort(
          (a, b) =>
            (b.armPassableM ?? b.openDistanceM) * 0.65 +
            b.sectorMinRayM -
            ((a.armPassableM ?? a.openDistanceM) * 0.65 + a.sectorMinRayM),
        );
      const bestRb = openRearBranches[0] ?? null;
      const exitH = bestRb ? bestRb.branchHeading : situation.jTurnExitHeading;
      const revSign = bestRb
        ? -Math.sign(angleDelta(bestRb.branchHeading, trapH)) || 1
        : worldModel.rearLeftClearM >= worldModel.rearRightClearM
          ? -1
          : 1;
      state.sealedTrap = {
        phase: (player.speed ?? 0) > 0.10 ? "brake" : "rev-pivot",
        revSign,
        hasReversed: false,
        kTurnCycle: 0,
        cycleStartTurned: 0,
        cycleStartX: player.x,
        cycleStartZ: player.z,
        sealedHeading: trapH,
        exitHeading: exitH,
        oppositeHeading: situation.oppositeRoadHeading,
        branchHitX: bestRb ? bestRb.hitX : null,
        branchHitZ: bestRb ? bestRb.hitZ : null,
        branchTargetX: bestRb ? bestRb.targetX : null,
        branchTargetZ: bestRb ? bestRb.targetZ : null,
        originX: player.x,
        originZ: player.z,
        untilTick: tick + Math.round(9.5 / STEP),
      };
    } else if (state.sealedTrap) {
      const turnedAngle = Math.abs(
        angleDelta(player.heading ?? 0, state.sealedTrap.sealedHeading),
      );
      const exitErrAbs = Math.abs(
        angleDelta(player.heading ?? 0, state.sealedTrap.exitHeading),
      );
      const dispFromTrap = Math.hypot(
        player.x - state.sealedTrap.originX,
        player.z - state.sealedTrap.originZ,
      );
      const alignedWithExit =
        ((state.sealedTrap.hasReversed || dispFromTrap >= 4.5) &&
          turnedAngle >= 1.18 &&
          exitErrAbs <= 0.30 &&
          worldModel.frontClearM >= 15.0 &&
          (player.speed ?? 0) >= 3.6) ||
        (dispFromTrap >= 8.5 &&
          exitErrAbs <= 0.36 &&
          worldModel.frontClearM >= 13.5 &&
          (player.speed ?? 0) >= 2.8);
      if (
        tick > state.sealedTrap.untilTick ||
        alignedWithExit ||
        (dispFromTrap >= 9.5 && turnedAngle >= 1.38 && (player.speed ?? 0) >= 2.5 && worldModel.frontClearM >= 12.0) ||
        dispFromTrap >= 24
      ) {
        state.sealedTrap = null;
        state.jTurnCommit = null;
        state.jTurnCooldownUntilTick = tick + Math.round(1.8 / STEP);
      }
    }
  }

  // 1) OPEN_SPRINT score
  const alignedStraight = Math.abs(worldModel.roadCtx.roadHeadingDelta) <= 0.28;
  const legalSprintWidth = worldModel.roadCtx.roadWidthM >= worldModel.egoWidth + 0.7;
  const inSealedTurnaround = Boolean(isV2 && (situation?.forwardCorridorSealed || state.sealedTrap));
  let openSprintScore = 0;
  if (
    worldModel.egoOnAsphalt &&
    alignedStraight &&
    legalSprintWidth &&
    worldModel.openCorridorClearM >= 36 &&
    worldModel.directLaneClearM >= 35 &&
    !worldModel.hasDirectPedHazard &&
    !inSealedTurnaround &&
    !(isV2 && effectiveChicane?.active)
  ) {
    openSprintScore = clamp(0.72 + (worldModel.openCorridorClearM - 36) / 140, 0.72, 0.98);
  } else if (
    worldModel.egoOnAsphalt &&
    alignedStraight &&
    !worldModel.hasDirectPedHazard &&
    !inSealedTurnaround
  ) {
    openSprintScore = clamp((worldModel.openCorridorClearM - 16) / 55, 0, 0.42);
  }

  // 2) GAP_THREAD score
  let gapThreadScore = 0;
  if (
    !inSealedTurnaround &&
    worldModel.directLaneClearM < 35 &&
    worldModel.bestGapCorridorClearM >= 13.5 &&
    worldModel.maxGapWidthM >= worldModel.egoWidth + 0.35
  ) {
    gapThreadScore = clamp(
      0.66 +
        (35 - Math.min(35, worldModel.directLaneClearM)) * 0.006 +
        Math.min(0.20, (worldModel.bestGapCorridorClearM - 13.5) / 80),
      0.66,
      0.95,
    );
  }

  // 2.5) CHICANE_WEAVE score (v2-full: active 2-stage chicane OR multi-stage DP labyrinth path)
  const labyrinthMultiWeave = Boolean(
    isV2 &&
      !inSealedTurnaround &&
      situation?.multiGateBlockage &&
      situation?.labyrinthPath?.waypoints?.length >= 3 &&
      situation.labyrinthPath.maxLatExcursionM >= 1.25,
  );
  let chicaneWeaveScore = 0;
  if (isV2 && (effectiveChicane?.active || labyrinthMultiWeave) && !inSealedTurnaround) {
    const exc = effectiveChicane?.active
      ? Math.abs(effectiveChicane.shiftM ?? 2.0)
      : situation.labyrinthPath.maxLatExcursionM;
    chicaneWeaveScore = clamp(0.92 + Math.min(0.05, exc * 0.012), 0.92, 0.97);
  }

  // 3) ENCIRCLEMENT_BREAKOUT score (with early sealed-barricade trigger + 3-point turnaround in v2-full)
  let encirclementScore = 0;
  const activeCommit = state.jTurnCommit;
  const closePedBlockingFront = Boolean(
    worldModel.cvBrakeActive ||
      (worldModel.nearestOnAsphaltPed && worldModel.nearestOnAsphaltPed.forwardM <= 12.0),
  );
  const hasOpenForwardRayGap = Boolean(
    isV2 &&
      worldModel.openVisualSectors?.length > 0 &&
      worldModel.openVisualSectors[0].rangeM >= 16.0 &&
      !closePedBlockingFront,
  );
  const forwardCorridorOpened =
    worldModel.frontClearM >= 18 ||
    (worldModel.bestGapCorridorClearM >= 18 && worldModel.frontClearM >= 9.5) ||
    (hasOpenForwardRayGap && worldModel.frontClearM >= 6.5);

  if (isV2 && state.sealedTrap) {
    encirclementScore = 0.99;
  } else if (activeCommit) {
    const rearBlockedWhileSlow =
      absSpeed < 1.8 &&
      worldModel.rearClearM < worldModel.halfL + 0.85 &&
      worldModel.bestRearSectorM < worldModel.halfL + 1.8;
    const minReleaseFrontM = activeCommit.fromSealedBarricade ? 19.5 : 11.5;
    const exitAligned = !activeCommit.fromGoalRetreat ||
      Math.abs(angleDelta(activeCommit.targetHeading, player.heading ?? 0)) <= 0.45;
    const shouldReleaseCommit =
      activeCommit.scansRemaining <= 0 ||
      (activeCommit.scansElapsed >= 3 && forwardCorridorOpened && exitAligned &&
        worldModel.frontClearM >= minReleaseFrontM) ||
      worldModel.bestRearSectorM < 1.8 ||
      (!activeCommit.fromSealedBarricade && rearBlockedWhileSlow);
    if (shouldReleaseCommit) {
      state.jTurnCommit = null;
      state.jTurnCooldownUntilTick = tick + Math.round(1.2 / STEP);
    } else {
      encirclementScore = 0.99;
    }
  }

  if (!encirclementScore && !state.jTurnCommit) {
    const cooldownClear = tick >= state.jTurnCooldownUntilTick;
    const reartrulySuperior =
      worldModel.frontClearM < 4.2 && worldModel.bestRearSectorM > worldModel.frontClearM + 2.5;
    const pinnedUnpinOverride =
      isV2 &&
      state.stalledScans >= 2 &&
      absSpeed < 1.6 &&
      worldModel.frontClearM < 6.5 &&
      worldModel.bestRearSectorM >= 4.2 &&
      (!hasOpenForwardRayGap || reartrulySuperior);
    const earlySealedBarricade =
      cooldownClear &&
      isV2 &&
      Boolean(
        situation?.forwardCorridorSealed &&
        situation.sealDistanceM !== null &&
        situation.sealDistanceM <= 19.5 &&
        !situation.branchBeforeSeal &&
        worldModel.bestRearSectorM >= 4.0,
      );
    const forwardBoxed =
      cooldownClear &&
      worldModel.frontClearM < 7.2 &&
      worldModel.bestGapCorridorClearM < 13.5 &&
      (!hasOpenForwardRayGap || reartrulySuperior) &&
      absSpeed < 7.5 &&
      worldModel.bestRearSectorM >= 4.2;
    const stalledInPocket =
      (cooldownClear &&
        state.stalledScans >= 3 &&
        worldModel.frontClearM < 10.5 &&
        (!hasOpenForwardRayGap || reartrulySuperior) &&
        absSpeed < 3.5 &&
        worldModel.bestRearSectorM >= 4.2) ||
      pinnedUnpinOverride;
    if (!rearClosingForbidsReverse && (earlySealedBarricade || forwardBoxed || stalledInPocket)) {
      encirclementScore = 0.99;
    }
  }

  // 4) LOS_EVASIVE_TURN score
  let losTurnScore = 0;
  const bestBranch = worldModel.crossBranches[0] ?? null;
  if (bestBranch && bestBranch.openDistanceM >= 24) {
    const branchBlockedBySeal =
      isV2 &&
      situation?.forwardCorridorSealed &&
      situation.sealDistanceM !== null &&
      bestBranch.forwardM >= situation.sealDistanceM - 1.5;
    if (!branchBlockedBySeal) {
      const blockedStraight = worldModel.openCorridorClearM < 34 || worldModel.directLaneClearM < 28;
      if (blockedStraight && openSprintScore < 0.7) {
        losTurnScore = clamp(
          0.60 +
            Math.min(0.24, (bestBranch.openDistanceM - 24) / 90) +
            (worldModel.openCorridorClearM < 24 ? 0.10 : 0),
          0.58,
          0.92,
        );
      } else {
        losTurnScore = clamp(0.25 + (bestBranch.openDistanceM - 24) / 140, 0.15, 0.48);
      }
    }
  }

  // 5) PEDESTRIAN_SAFE_BYPASS score
  let pedBypassScore = 0;
  if (worldModel.hasDirectPedHazard || worldModel.nearestOnAsphaltPed) {
    const ped = worldModel.nearestOnAsphaltPed;
    const proximity = ped ? clamp((38 - ped.forwardM) / 34, 0.15, 1) : 1;
    const inDirectBand = worldModel.cvBrakeActive || (ped && Math.abs(ped.rightM) <= worldModel.halfW + 2.6);
    pedBypassScore = inDirectBand ? clamp(0.84 + proximity * 0.14, 0.84, 0.98) : clamp(0.45 + proximity * 0.25, 0.4, 0.7);
  }

  const tacticalScores = {
    OPEN_SPRINT: Number(openSprintScore.toFixed(4)),
    GAP_THREAD: Number(gapThreadScore.toFixed(4)),
    CHICANE_WEAVE: Number(chicaneWeaveScore.toFixed(4)),
    ENCIRCLEMENT_BREAKOUT: Number(encirclementScore.toFixed(4)),
    LOS_EVASIVE_TURN: Number(losTurnScore.toFixed(4)),
    PEDESTRIAN_SAFE_BYPASS: Number(pedBypassScore.toFixed(4)),
  };

  const activeModes = isV2 ? TACTICAL_ESCAPE_MODES : LEGACY_TACTICAL_MODES;
  let tacticalMode = "GAP_THREAD";
  let bestModeScore = -1;
  for (const mode of activeModes) {
    if (tacticalScores[mode] > bestModeScore) {
      bestModeScore = tacticalScores[mode];
      tacticalMode = mode;
    }
  }
  if (bestModeScore < 0.25) {
    tacticalMode = worldModel.openCorridorClearM >= 26 ? "OPEN_SPRINT" : "GAP_THREAD";
  }

  // Suppress Nitro whenever a civilian vehicle is within 30 m ahead in ego's lane (or within braking distance on longRangeForward)
  const civLaneHalfBandM = worldModel.halfW + 1.35;
  const realisticDrive = Boolean(usesCityPursuitRollout(player.spec) || player.spec?.realisticDynamics);
  const isMicrobusPlant = player.vehicleModel === "king-long-microbus";
  const effDecel = isMicrobusPlant ? 5.5 : 8.0;
  const egoBrakingDecel = realisticDrive
    ? effDecel
    : Math.max(5.2, player.spec?.braking ?? VEHICLE.braking);
  const civLongStopHorizonM = Math.max(
    30.0,
    (Math.max(0, speed) * Math.max(0, speed)) / (2 * egoBrakingDecel) + 10.0,
  );
  let civilianInLaneAhead = false;
  for (let i = 0; i < worldModel.fusedTracks.length; i++) {
    const tr = worldModel.fusedTracks[i];
    if (tr.kind === "civilian" && tr.forwardM > 0 && tr.forwardM <= 30.0 && Math.abs(tr.rightM) <= civLaneHalfBandM) {
      civilianInLaneAhead = true;
      break;
    }
  }
  if (!civilianInLaneAhead) {
    for (let i = 0; i < worldModel.rayObstacles.length; i++) {
      const ro = worldModel.rayObstacles[i];
      if (ro.kind === "civilian" && ro.forwardM > 0 && ro.forwardM <= 30.0 && Math.abs(ro.rightM) <= civLaneHalfBandM) {
        civilianInLaneAhead = true;
        break;
      }
    }
  }
  if (!civilianInLaneAhead && Array.isArray(worldModel.longRangeCivilianBeams)) {
    for (let i = 0; i < worldModel.longRangeCivilianBeams.length; i++) {
      const cb = worldModel.longRangeCivilianBeams[i];
      if (cb.forwardM > 0 && cb.forwardM <= civLongStopHorizonM && Math.abs(cb.rightM) <= civLaneHalfBandM) {
        civilianInLaneAhead = true;
        break;
      }
    }
  }

  const nitroCharge = Number.isFinite(player.nitroCharge) ? player.nitroCharge : 1;
  const lidarStopHorizonM = isMicrobusPlant
    ? (worldModel.longRangeForwardM >= 92 ? 36.5 : 30.5)
    : (worldModel.longRangeForwardM >= 92 ? 34.5 : 28.5);
  const lidarSafeCruiseMps = realisticDrive
    ? Math.sqrt(2 * effDecel * lidarStopHorizonM)
    : 38.5;
  const minNitroCorridorM =
    Math.max(0, speed) > 21.5
      ? Math.max(40, (speed * speed) / (2 * egoBrakingDecel) + 9.0)
      : 40;
  const straightNitroCorridor = isSteeredNitroCorridorViable(
    obsWorld,
    worldModel,
    0,
    speed,
    nitroUrgency,
    {
      vehicleBoxes: isV2 ? situation?.vehicleBoxes : null,
      situation,
      plannerState: state,
    },
  );
  const rearRamThreatActive = Boolean(
    !faultSuppressRearNitro &&
      (nitroUrgency.rearTailgateActive ||
        nitroUrgency.rearShoveImpactActive ||
        (situation?.threatTtc?.rearClosingTtcS !== null &&
          situation?.threatTtc?.rearClosingTtcS !== undefined &&
          situation.threatTtc.rearClosingTtcS <= 2.8) ||
        (isV2 &&
          (obsWorld.tick ?? 0) - (state?.recentHullHitTick ?? -9999) <= 72 &&
          worldModel.rearClearM <= worldModel.halfL + 11.0)),
  );
  const hasCloseRearOrFlankThreat = Boolean(
    !faultSuppressRearNitro &&
      (rearRamThreatActive ||
        nitroUrgency.encirclementActive ||
        Boolean(worldModel.isEncircledPocket) ||
        (situation?.threatTtc?.flankClosingTtcS !== null &&
          situation?.threatTtc?.flankClosingTtcS !== undefined &&
          situation.threatTtc.flankClosingTtcS <= 2.8)),
  );
  const hasNitroCharge = nitroUrgency.hasSufficientCharge;
  const canRequestNitro = Boolean(
    !faultSuppressRearNitro &&
      hasNitroCharge &&
      (nitroUrgency.openSprintActive || tacticalMode === "OPEN_SPRINT") &&
      straightNitroCorridor.viable,
  );
  const canBreakoutNitro = Boolean(
    isV2 &&
      !faultSuppressRearNitro &&
      hasNitroCharge &&
      (nitroUrgency.rearTailgateActive ||
        nitroUrgency.encirclementActive ||
        nitroUrgency.openSprintActive),
  );

  return {
    tacticalMode,
    tacticalScores,
    canRequestNitro,
    canBreakoutNitro,
    rearRamThreatActive,
    pincerThreatActive: hasCloseRearOrFlankThreat,
    nitroUrgency,
    straightNitroCorridor,
    faultSuppressRearNitro,
    rearClosingForbidsReverse,
    nitroSuppressedByCivilian: Boolean(straightNitroCorridor.suppressedByCivilian && civilianInLaneAhead),
    bestBranch,
    effectiveChicane,
    allowCurbLip:
      tacticalMode === "GAP_THREAD" ||
      tacticalMode === "CHICANE_WEAVE" ||
      tacticalMode === "ENCIRCLEMENT_BREAKOUT" ||
      tacticalMode === "LOS_EVASIVE_TURN" ||
      tacticalMode === "PEDESTRIAN_SAFE_BYPASS",
  };
}

const HORIZON_PROBE_DISTS = Object.freeze([3.0, 8.0, 15.0, 24.5, 36.0]);
const _horizonProbe = { type: "vehicle", x: 0, z: 0, heading: 0, width: 1.85, length: 4.2 };

function estimateHorizonOpenRayM(endPose, worldModel, situation = null) {
  const { scan, roads, effectiveCurb, nearStatics, rayObstacles, fusedTracks, drivingRoads, halfW, halfL, egoOnAsphalt } =
    worldModel;
  const isV2 = situation?.recognitionMode === "v2-full";
  const vehicleBoxes = isV2 ? situation.vehicleBoxes : null;
  const sinH = Math.sin(endPose.heading);
  const cosH = Math.cos(endPose.heading);
  const probe = _horizonProbe;
  probe.x = endPose.x;
  probe.z = endPose.z;
  probe.heading = endPose.heading;
  probe.width = halfW * 2;
  probe.length = halfL * 2;

  // True spatial continuation check ahead of endPose (critical when starting from low speed!)
  let aheadClearM = 0;
  const alignedWithStreet = Math.abs(angleDelta(endPose.heading, worldModel.roadCtx.roadHeading)) <= 0.52;
  for (let pi = 0; pi < HORIZON_PROBE_DISTS.length; pi++) {
    const d = HORIZON_PROBE_DISTS[pi];
    probe.x = endPose.x + sinH * d;
    probe.z = endPose.z + cosH * d;
    const probeSupported = !alignedWithStreet
      ? checkPoseSupport(probe, roads, effectiveCurb, true).supported
      : checkPoseSupport(probe, roads, effectiveCurb, true).supported ||
        (effectiveCurb?.mode === METRO_CITY_CURBS && isPoseSupportedWithCurbs(effectiveCurb, roads, probe));
    if (!probeSupported) break;
    let blocked = false;
    for (let si = 0; si < nearStatics.length; si++) {
      const st = nearStatics[si];
      const reach = ((st.width ?? 4) + (st.length ?? 4)) * 0.5 + halfW + halfL + 0.4;
      if (Math.abs(probe.x - st.x) > reach || Math.abs(probe.z - st.z) > reach) continue;
      if (overlaps(probe, st, 0.12)) {
        blocked = true;
        break;
      }
    }
    if (blocked) break;
    const tAhead = ROLLOUT_STEPS * ROLLOUT_DT + d / Math.max(8.0, Math.abs(endPose.speed) + 4.0);
    for (let ri = 0; ri < rayObstacles.length; ri++) {
      const ro = rayObstacles[ri];
      if (ro.kind === "pedestrian" && egoOnAsphalt && !ro.onAsphalt) continue;
      const ox = ro.x + ro.vx * Math.min(1.6, tAhead);
      const oz = ro.z + ro.vz * Math.min(1.6, tAhead);
      if (Math.abs(ox - probe.x) > 4.5 || Math.abs(oz - probe.z) > 4.5) continue;
      if (boxGapToPoint(probe, ox, oz, halfW, halfL) < (ro.kind === "pedestrian" ? 1.1 : 0.25)) {
        blocked = true;
        break;
      }
    }
    if (blocked) break;
    if (vehicleBoxes) {
      const tBox = Math.min(1.6, tAhead);
      for (let bi = 0; bi < vehicleBoxes.length; bi++) {
        const box = vehicleBoxes[bi];
        if (box.forwardM < -2.0 && Math.abs(box.rightM) < 2.4 && d > 5.0) continue;
        const bx = box.x + box.vx * tBox;
        const bz = box.z + box.vz * tBox;
        if (Math.abs(bx - probe.x) > 5.5 || Math.abs(bz - probe.z) > 5.5) continue;
        if (orientedVehicleGap(probe, halfW, halfL, bx, bz, box.sin, box.cos, box.halfW, box.halfL) < 0.14) {
          blocked = true;
          break;
        }
      }
      if (blocked) break;
    }
    for (let ti = 0; ti < fusedTracks.length; ti++) {
      const tr = fusedTracks[ti];
      if (tr.kind === "pedestrian") {
        if (egoOnAsphalt && !tr.onAsphalt) continue;
        const ox = tr.x + tr.vx * Math.min(1.6, tAhead);
        const oz = tr.z + tr.vz * Math.min(1.6, tAhead);
        if (Math.abs(ox - probe.x) > 4.5 || Math.abs(oz - probe.z) > 4.5) continue;
        if (boxGapToPoint(probe, ox, oz, halfW, halfL) < 1.1) {
          blocked = true;
          break;
        }
      } else if (!vehicleBoxes) {
        const ox = tr.x + tr.vx * Math.min(1.6, tAhead);
        const oz = tr.z + tr.vz * Math.min(1.6, tAhead);
        if (Math.abs(ox - probe.x) > 4.5 || Math.abs(oz - probe.z) > 4.5) continue;
        if (boxGapToPoint(probe, ox, oz, halfW, halfL) < 0.25) {
          blocked = true;
          break;
        }
      }
    }
    if (blocked) break;
    aheadClearM = d;
  }

  if (aheadClearM < 36.0) {
    return aheadClearM;
  }

  const nRays = scan.rays.length;
  const relAngle = angleDelta(endPose.heading, obsHeadingOf(worldModel));
  const centerIdx = ((Math.round(relAngle / RAY_STEP) % nRays) + nRays) % nRays;
  let minSectorM = PURSUIT_SCAN_RANGE_M;
  const sinE = Math.sin(obsHeadingOf(worldModel));
  const cosE = Math.cos(obsHeadingOf(worldModel));
  for (let off = -1; off <= 1; off++) {
    const idx = (centerIdx + off + nRays) % nRays;
    const ray = scan.rays[idx];
    if (ray.kind === "none") continue;
    if (ray.kind === "pedestrian" && egoOnAsphalt) {
      const a = idx * RAY_STEP;
      const rM = ray.rangeM * Math.sin(a);
      const fM = ray.rangeM * Math.cos(a);
      if (
        Math.abs(rM) > halfW + 0.45 &&
        !isPointOnDrivingAsphalt(
          worldModel.egoX + rM * cosE + fM * sinE,
          worldModel.egoZ - rM * sinE + fM * cosE,
          drivingRoads,
        )
      ) {
        continue;
      }
    }
    if (ray.rangeM < minSectorM) minSectorM = ray.rangeM;
  }
  if (Math.abs(relAngle) <= 0.16 && worldModel.longRangeForwardM > minSectorM && aheadClearM >= 36.0) {
    return worldModel.longRangeForwardM;
  }
  return Math.min(aheadClearM + 12.0, Math.max(aheadClearM, minSectorM));
}

const UNPIN_STEERS = Object.freeze([0, -0.4, 0.4, -0.7, 0.7, -1, 1]);
const UNPIN_OPTIONS = Object.freeze({ allowCurbLip: true, allowPoliceUnpin: true, verdictOnly: true });
// A rigid body one metre from the bumper in the travel direction already caps what a pin can achieve.
const UNPIN_MIN_RAY_ROOM_M = 1.35;
const UNPIN_BLOCKED_SCORE = 40;
const UNPIN_ROLLING_HOLD_SCANS = 12;
const UNPIN_ROLLING_MIN_MPS = 0.25;
const UNPIN_ROLLING_EXIT_M = 2.2;
const UNPIN_FORWARD_OPEN_M = 7.5;

// Metres between the bumper and the nearest scan return inside +-15 deg of the bearing a steered body sweeps first.
function steeredRayRoomM(scan, player, halfL, action) {
  const rays = scan?.rays;
  if (!rays?.length) return Infinity;
  const arcRad = 0.6 * (action.steer ?? 0) * (player.spec?.maxSteer ?? VEHICLE.maxSteer);
  const bearing = action.gear === -1 ? Math.PI - arcRad : arcRad;
  const n = rays.length;
  const center = Math.round(bearing / RAY_STEP);
  let nearest = PURSUIT_SCAN_RANGE_M;
  for (let off = -3; off <= 3; off++) {
    const ray = rays[(((center + off) % n) + n) % n];
    if (ray.kind !== "none" && ray.rangeM < nearest) nearest = ray.rangeM;
  }
  return nearest - halfL;
}

export function findDisplacementUnpin(world, worldModel, state, situation = null, preferredSteer = 0, jammed = false) {
  const { player, tick } = world;
  const old = state.displacementUnpin;
  if (!old && !jammed && Math.abs(player.speed ?? 0) >= 1.8) return null;
  const model = worldModel ?? buildFusedEscapeWorldModel(world);
  const { halfW, halfL, roads, effectiveCurb, nearStatics, fusedTracks, rayObstacles } = model;
  const sinH = Math.sin(player.heading ?? 0), cosH = Math.cos(player.heading ?? 0);
  const offRoadStart = offRoadDistanceM(player, roads);
  const unsupportedStart = roads.length > 0 && !checkPoseSupport(player, roads, effectiveCurb, true).supported &&
    !pointOnRoad(player, roads, -1.45);
  const inwardHeading = unsupportedStart ? curbRecoveryHeading(player, roads) : null;
  const inwardError = inwardHeading === null ? 0 : Math.abs(angleDelta(inwardHeading, player.heading));
  const forwardRoom = model.frontClearM - halfL;
  const rearRoom = model.rearClearM - halfL;
  const roadHeading = model.roadCtx.roadHeading;
  const startRoadError = Math.abs(angleDelta(roadHeading, player.heading ?? 0));
  const failedActions = state.failedUnpinActions ??= new Map();
  const closeUnpinStatics = nearStatics.filter((ob) => {
    const r = Math.max(ob.width ?? 4, ob.length ?? 4) + halfL + 7.5;
    return Math.abs(ob.x - player.x) <= r && Math.abs(ob.z - player.z) <= r;
  });
  const unpinCivBoxes = (situation?.vehicleBoxes ?? []).filter(
    (b) => b.kind === "civilian" && Math.abs(b.x - player.x) <= 22 && Math.abs(b.z - player.z) <= 22,
  );
  const returnsBySource = [fusedTracks, rayObstacles];
  const preview = (action) => {
    let pose = initRolloutPoseScratch(player, _rollPoseA, _rollPoseB);
    // A car wedged against bodies keeps a speed reading it cannot translate into travel.
    if (jammed) {
      pose.speed = 0;
      pose.gtaSlipMps = 0;
      pose.gtaYawRate = 0;
    }
    let spare = _rollPoseB;
    let supported = !unsupportedStart;
    let policeGap = 3.5;
    let vehicleGap = 3.5;
    // A patrol is a rigid body: the car stops where it touches one unless the gap is opening.
    let solidStep = 0;
    let hasUsable = false;
    let uX = 0, uZ = 0, uH = 0, uS = 0;
    for (let step = 1; step <= 11 && !solidStep; step++) {
      const next = stepKinematicRolloutPose(pose, spare, action);
      if (next !== pose) spare = pose;
      pose = next;
      const t = step * ROLLOUT_DT;
      if (roads.length) {
        if (checkPoseSupport(pose, roads, effectiveCurb, true).supported || pointOnRoad(pose, roads, -1.45)) {
          supported = true;
        } else if (supported || offRoadDistanceM(pose, roads) > offRoadStart + 0.95) {
          return null;
        }
      }
      for (let si = 0; si < closeUnpinStatics.length; si++) {
        const ob = closeUnpinStatics[si];
        const radius = Math.max(ob.width ?? 4, ob.length ?? 4) + halfL + 1;
        if (Math.abs(ob.x - pose.x) <= radius && Math.abs(ob.z - pose.z) <= radius && intrudesStatic(player, pose, ob, 0.12)) return null;
      }
      for (let bi = 0; bi < unpinCivBoxes.length; bi++) {
        const box = unpinCivBoxes[bi];
        const px = box.x + box.vx * t, pz = box.z + box.vz * t;
        if (Math.abs(px - pose.x) > 7.5 || Math.abs(pz - pose.z) > 7.5) continue;
        const gap = orientedVehicleGap(pose, halfW, halfL, px, pz, box.sin, box.cos, box.halfW, box.halfL);
        if (gap < 0.26 && !(gap >= 0.05 && gap >= box.startGap - 0.004)) return null;
        if (gap < vehicleGap) vehicleGap = gap;
      }
      for (let srcIdx = 0; srcIdx < returnsBySource.length; srcIdx++) {
        const returns = returnsBySource[srcIdx];
        for (let oi = 0; oi < returns.length; oi++) {
          const ob = returns[oi];
          const px = ob.x + ob.vx * t, pz = ob.z + ob.vz * t;
          if (Math.abs(px - pose.x) > 7.5 || Math.abs(pz - pose.z) > 7.5) continue;
          const gap = boxGapToPoint(pose, px, pz, halfW, halfL);
          if (ob.kind === "police") {
            if (gap < 0.1 && gap < ob.startGap - 0.004) solidStep ||= step;
            // Let an existing patrol overlap separate, but prefer the gap that actually opens.
            if (step >= 5) policeGap = Math.min(policeGap, gap - Math.min(0.45, ob.startGap));
          } else {
            const min = ob.kind === "pedestrian" ? (ob.onAsphalt ? 1.10 : 0.48) : ob.kind === "civilian" ? 0.38 : 0.18;
            const separatingFromStatic = ob.kind === "static" && gap >= ob.startGap + 0.003 * step;
            if (gap < min && !separatingFromStatic && !(gap >= 0.1 && gap >= ob.startGap - 0.004)) return null;
            if (ob.kind === "civilian" && gap < vehicleGap) vehicleGap = gap;
          }
        }
      }
      if (!solidStep) {
        hasUsable = true;
        uX = pose.x; uZ = pose.z; uH = pose.heading; uS = pose.speed;
      }
    }
    if (!hasUsable) return null;
    const usable = { x: uX, z: uZ, heading: uH, speed: uS };
    const progress = ((usable.x - player.x) * sinH + (usable.z - player.z) * cosH) * action.gear;
    if (progress < 0.35) return null;
    const rayRoom = steeredRayRoomM(model.scan, player, halfL, action);
    const room = Math.min(action.gear === -1 ? rearRoom : forwardRoom, rayRoom);
    const headingGain = startRoadError - Math.abs(angleDelta(roadHeading, usable.heading));
    const inwardGain = offRoadStart - offRoadDistanceM(usable, roads);
    const inwardTurn = inwardHeading === null ? 0 : inwardError - Math.abs(angleDelta(inwardHeading, usable.heading));
    if (!supported && inwardGain <= 0.02 && inwardTurn < 0.06) return null;
    const score = 4 * progress + 2.8 * policeGap + Math.min(2.0, vehicleGap) +
      Math.min(2.5, room * 0.18) + headingGain * 9 + inwardGain * 6 + inwardTurn * 4 -
      Math.abs(action.steer - preferredSteer) * 0.25 + (action.gear === 1 ? 1.0 : 0) -
      (rayRoom < UNPIN_MIN_RAY_ROOM_M ? UNPIN_BLOCKED_SCORE : 0);
    return { action, score, progress, endPose: usable };
  };
  const certify = candidate => {
    const checked = guardDispatchAction(world, candidate.action, UNPIN_OPTIONS);
    return checked.reason ? null : { ...candidate, action: checked.action };
  };
  if (old) {
    const moved = ((player.x - old.x) * old.sin + (player.z - old.z) * old.cos) * old.action.gear;
    const scans = (tick - old.tick) / PURSUIT_SCAN_TICKS;
    const usefulExit = old.action.gear === 1
      ? moved >= 1.7 && (player.speed ?? 0) >= 2.8
      : moved >= 3.2 || (moved >= 1.5 && startRoadError <= 0.27 && forwardRoom >= 5.5);
    if (usefulExit) {
      state.displacementUnpin = null;
      state.failedUnpin = null;
      failedActions.clear();
      return null;
    }
    // A body already rolling along the held gear is accelerating out of the pin; flipping the gear at the
    // third scan would cancel that momentum and oscillate in place.
    const rolling = (player.speed ?? 0) * old.action.gear > UNPIN_ROLLING_MIN_MPS && scans < UNPIN_ROLLING_HOLD_SCANS &&
      moved < UNPIN_ROLLING_EXIT_M && !(old.action.gear === -1 && forwardRoom >= UNPIN_FORWARD_OPEN_M);
    if (scans < 3 || (moved >= 0.15 && scans < 14) || rolling) {
      const retained = preview(old.action);
      const checked = retained && certify(retained);
      if (checked) return checked;
    }
    if (scans >= 3 && moved < 0.15) {
      failedActions.set(wedgeBucketKey(old.action), tick + 72);
      state.failedUnpin = { ...old.action, untilTick: tick + 42 };
    }
    state.displacementUnpin = null;
  }
  const failed = state.failedUnpin?.untilTick >= tick ? state.failedUnpin : null;
  const candidates = [];
  for (const gear of [1, -1]) {
    for (const steer of UNPIN_STEERS) {
      const action = makeAction(steer, 1, 0, gear);
      if ((failedActions.get(wedgeBucketKey(action)) ?? -1) >= tick) continue;
      if (failed && gear === failed.gear && Math.abs(steer - failed.steer) < 0.26) continue;
      const candidate = preview(action);
      if (!candidate) continue;
      if (failed && gear !== failed.gear) candidate.score += 5 + (steer * failed.steer < 0 ? 3 : 0);
      candidates.push(candidate);
    }
  }
  candidates.sort((a, b) => b.score - a.score);
  for (const candidate of candidates) {
    const checked = certify(candidate);
    if (!checked) continue;
    state.displacementUnpin = { action: checked.action, x: player.x, z: player.z, sin: sinH, cos: cosH, tick };
    return checked;
  }
  return null;
}

function obsHeadingOf(worldModel) {
  return worldModel.egoHeading ?? 0;
}

function evaluateRolloutCandidate(
  obsWorld,
  worldModel,
  tactical,
  ppoAction,
  plannerState,
  spec,
  situation = null,
  maxSteps = ROLLOUT_STEPS,
) {
  const { player } = obsWorld;
  const { halfW, halfL, roads, drivingRoads, effectiveCurb, nearStatics, fusedTracks, rayObstacles, cvPedestrianZones } =
    worldModel;
  const isV2 = situation?.recognitionMode === "v2-full";
  const vehicleBoxes = isV2 ? situation.vehicleBoxes : null;
  const allowCurbLip = Boolean(spec.allowCurbLip || tactical.allowCurbLip);
  const startSupported = tactical.rolloutStartSupported ??= checkPoseSupport(player, roads, effectiveCurb, true).supported;
  const startOffRoadM = !startSupported && roads.length > 0 ? (tactical.rolloutStartOffRoadM ??= offRoadDistanceM(player, roads)) : 0;
  const canRecoverFromCurb = Boolean(!startSupported && roads.length > 0);
  let recoveredSupport = startSupported;
  let prevOffRoadM = startOffRoadM;
  let turnedInward = false;
  const isMicrobus = player.vehicleModel === "king-long-microbus";
  const pedMinClearM = tactical.tacticalMode === "PEDESTRIAN_SAFE_BYPASS" ? 1.38 : 1.25;

  let pose = initRolloutPoseScratch(player, _rollPoseA, _rollPoseB);
  let altBuf = _rollPoseB;
  let firstAction = null;
  let prevSteer = plannerState.lastAction?.steer ?? clamp((player.steer ?? 0) / (player.spec?.maxSteer ?? VEHICLE.maxSteer), -1, 1);
  let steerDeltaSum = 0;
  let minObstacleClearanceM = 3.5;
  let minLateVehicleClearanceM = 3.5;
  let minOnAsphaltPedClearM = Infinity;
  let unsupportedCount = 0;
  const egoSpan = halfW + halfL + 0.5;
  const sinEgo0 = Math.sin(player.heading ?? 0);
  const cosEgo0 = Math.cos(player.heading ?? 0);
  _sampledPosesScratch[0].x = player.x;
  _sampledPosesScratch[0].z = player.z;
  _sampledPosesScratch[0].heading = player.heading ?? 0;
  _sampledPosesScratch[0].speed = player.speed ?? 0;
  let sampledPoseCount = 1;

  const crazySurviveRollout = Boolean(obsWorld.pursuit?.crazy && obsWorld.pursuit?.survive);
  const horizonEnvS = ROLLOUT_STEPS * ROLLOUT_DT;
  const envRadiusM = (tactical._rolloutEnvRadiusM ??=
    Math.max(Math.abs(player.speed ?? 0), Math.min(player.maxSpeed ?? 30, Math.abs(player.speed ?? 0) + 22)) * horizonEnvS + 10);
  const rolloutStatics = (tactical.rolloutStatics ??= (() => {
    const arr = [];
    for (let si = 0; si < nearStatics.length; si++) {
      const st = nearStatics[si];
      const halfSpan = ((st.width ?? 4) + (st.length ?? 4)) * 0.5;
      const dx = st.x - player.x;
      const dz = st.z - player.z;
      const maxR = envRadiusM + halfSpan;
      if (dx * dx + dz * dz <= maxR * maxR) {
        arr.push({ st, reach: halfSpan + egoSpan });
      }
    }
    return arr;
  })());
  const civBoxes = (tactical.rolloutCivBoxes ??= (vehicleBoxes
    ? vehicleBoxes.filter(ob => {
        if (ob.kind !== "civilian") return false;
        const dx = ob.x - player.x, dz = ob.z - player.z;
        const maxR = envRadiusM + Math.hypot(ob.vx ?? 0, ob.vz ?? 0) * horizonEnvS + 9;
        return dx * dx + dz * dz <= maxR * maxR;
      })
    : []));
  const policeBoxes = (tactical.rolloutPoliceBoxes ??= (vehicleBoxes
    ? vehicleBoxes.filter(ob => {
        if (ob.kind === "civilian") return false;
        const dx = ob.x - player.x, dz = ob.z - player.z;
        const maxR = envRadiusM + Math.hypot(ob.vx ?? 0, ob.vz ?? 0) * 1.25 + 9;
        return dx * dx + dz * dz <= maxR * maxR;
      })
    : null));
  const civTracks = (tactical.rolloutCivTracks ??= fusedTracks.filter(ob => {
    if (ob.kind !== "civilian") return false;
    const dx = ob.x - player.x, dz = ob.z - player.z;
    const maxR = envRadiusM + (ob.speedMps ?? 0) * horizonEnvS + 8;
    return dx * dx + dz * dz <= maxR * maxR;
  }));
  const nonVehTracks = (tactical.rolloutNonVehTracks ??= fusedTracks.filter(tr => {
    if (vehicleBoxes && (tr.kind === "police" || tr.kind === "civilian")) return false;
    const dx = tr.x - player.x, dz = tr.z - player.z;
    const maxR = envRadiusM + (tr.speedMps ?? 0) * horizonEnvS + 8;
    return dx * dx + dz * dz <= maxR * maxR;
  }));
  const civRays = (tactical.rolloutCivRays ??= rayObstacles.filter(ob => {
    if (ob.kind !== "civilian") return false;
    const dx = ob.x - player.x, dz = ob.z - player.z;
    const maxR = envRadiusM + Math.hypot(ob.vx ?? 0, ob.vz ?? 0) * horizonEnvS + 8;
    return dx * dx + dz * dz <= maxR * maxR;
  }));
  const nonCivRays = (tactical.rolloutNonCivRays ??= rayObstacles.filter(ro => {
    if (isV2 && ro.kind === "civilian") return false;
    const dx = ro.x - player.x, dz = ro.z - player.z;
    const maxR = envRadiusM + Math.hypot(ro.vx ?? 0, ro.vz ?? 0) * 1.25 + 8;
    return dx * dx + dz * dz <= maxR * maxR;
  }));
  const egoSpd0 = player.speed ?? 0;
  const egoVx0 = sinEgo0 * egoSpd0;
  const egoVz0 = cosEgo0 * egoSpd0;
  // Lateral intent of a fast-closing civilian is not observable at the scan's accuracy, so the required
  // clearance grows with the relative speed and the look-ahead time (never below the legacy gap).
  const civUncertaintyPad = (vx, vz, t) =>
    clamp((Math.hypot(vx - egoVx0, vz - egoVz0) - 6) * 0.05, 0, 0.5) * Math.min(1, 0.4 + t);
  const civRequiredGap = (base, startGap, pad) => (pad > 0 ? Math.min(base + pad, Math.max(base, startGap - 0.02)) : base);
  const rearSameLane = (fwdM, rightM, vx, vz) => fwdM < -(halfL + 0.8) &&
    (Math.abs(rightM) <= halfW + 0.65 || vx * sinEgo0 + vz * cosEgo0 <= egoSpd0 + 0.5);
  const isFlankCivNow = (fwdM, rightM) => fwdM >= -(halfL + 0.35) && fwdM <= halfL + 2.0 &&
    Math.abs(rightM) >= halfW - 0.05 && rightM * rightM + fwdM * fwdM <= 8.2 ** 2;
  const highSpeedFlankMicrobus = isMicrobus && !crazySurviveRollout && Math.abs(egoSpd0) >= 7.5;
  for (let step = 0; step < maxSteps; step++) {
    const t = (step + 1) * ROLLOUT_DT;
    const stepAction = reserveNitroTurnGrip(pose, spec.control(pose, step, t));
    if (step === 0) {
      firstAction = validatePursuitAction(stepAction);
      if (isV2 && !crazySurviveRollout && firstAction.gear === 1 && Math.abs(firstAction.steer) > 0.06) {
        for (let ti = 0; ti < civTracks.length; ti++) {
          const tr = civTracks[ti];
          if (
            Math.abs(tr.forwardM) <= halfL + 1.6 &&
            Math.abs(tr.rightM) > 0.25 &&
            Math.abs(tr.rightM) <= halfW + 1.95 &&
            firstAction.steer * tr.rightM > 0.06
          ) {
            return null;
          }
        }
      }
    }
    steerDeltaSum += Math.abs(stepAction.steer - prevSteer);
    prevSteer = stepAction.steer;

    const nextPose = stepKinematicRolloutPose(pose, altBuf, stepAction);
    altBuf = pose === nextPose ? altBuf : pose;
    pose = nextPose;
    if (((step + 1) % 3 === 0 || step === maxSteps - 1) && sampledPoseCount < _sampledPosesScratch.length) {
      const spSlot = _sampledPosesScratch[sampledPoseCount++];
      spSlot.x = pose.x;
      spSlot.z = pose.z;
      spSlot.heading = pose.heading;
      spSlot.speed = pose.speed;
    }

    const civStartPullAwayDelta = Math.min(0.016, 0.004 * (step + 1));

    // Full-horizon (all steps 0 .. maxSteps - 1) hard zero-contact check for ALL civilian vehicles!
    if (isV2) {
      const forward = stepAction.gear === 1;
      for (let bi = 0; bi < civBoxes.length; bi++) {
        const box = civBoxes[bi];
        if (forward && rearSameLane(box.forwardM, box.rightM, box.vx, box.vz)) continue;
        if (
          step === 0 &&
          highSpeedFlankMicrobus &&
          isFlankCivNow(box.forwardM, box.rightM) &&
          box.startGap < 0.46 &&
          firstAction.steer * -Math.sign(box.rightM) < 0.08
        ) {
          return null;
        }
        const bx = box.x + box.vx * t;
        const bz = box.z + box.vz * t;
        const dxB = bx - pose.x, dzB = bz - pose.z;
        if (dxB * dxB + dzB * dzB > 72.25) continue;
        const gap = orientedVehicleGap(pose, halfW, halfL, bx, bz, box.sin, box.cos, box.halfW, box.halfL);
        if (gap < minObstacleClearanceM) minObstacleClearanceM = gap;
        const escapingCloseCiv =
          box.startGap < 0.38 &&
          ((box.startGap >= 0.18 && gap >= box.startGap - 0.008) ||
            (gap >= box.startGap + civStartPullAwayDelta && gap >= 0.04));
        if (!escapingCloseCiv && gap < civRequiredGap(0.38, box.startGap, civUncertaintyPad(box.vx, box.vz, t))) return null;
      }
      for (let ti = 0; ti < civTracks.length; ti++) {
        const tr = civTracks[ti];
        if (forward && rearSameLane(tr.forwardM, tr.rightM, tr.vx, tr.vz)) continue;
        const px = tr.x + tr.vx * t;
        const pz = tr.z + tr.vz * t;
        const dxT = px - pose.x, dzT = pz - pose.z;
        if (dxT * dxT + dzT * dzT > 64.0) continue;
        const flankNow = step < 8 && isFlankCivNow(tr.forwardM, tr.rightM);
        let gap = boxGapToPoint(pose, px, pz, halfW, halfL);
        if (flankNow) {
          const rawGap = boxGapToPoint(pose, tr.x, tr.z, halfW, halfL);
          if (rawGap < gap) gap = rawGap;
        }
        if (gap < minObstacleClearanceM) minObstacleClearanceM = gap;
        const reqTrackGap = highSpeedFlankMicrobus && flankNow ? 0.50 : 0.43;
        const mustWidenFlank = highSpeedFlankMicrobus && flankNow && step >= 1;
        const escapingCloseCiv =
          tr.startGap < reqTrackGap &&
          ((!mustWidenFlank && tr.startGap >= 0.20 && gap >= tr.startGap - 0.008) ||
            (gap >= tr.startGap + civStartPullAwayDelta && gap >= 0.06));
        if (!escapingCloseCiv && gap < civRequiredGap(reqTrackGap, tr.startGap, civUncertaintyPad(tr.vx, tr.vz, t))) return null;
      }
      for (let ri = 0; ri < civRays.length; ri++) {
        const ro = civRays[ri];
        if (forward && rearSameLane(ro.forwardM, ro.rightM, ro.vx, ro.vz)) continue;
        const px = ro.x + ro.vx * t;
        const pz = ro.z + ro.vz * t;
        const dxR = px - pose.x, dzR = pz - pose.z;
        if (dxR * dxR + dzR * dzR > 64.0) continue;
        let gap = boxGapToPoint(pose, px, pz, halfW, halfL);
        if (step < 8 && isFlankCivNow(ro.forwardM, ro.rightM)) {
          const rawGap = boxGapToPoint(pose, ro.x, ro.z, halfW, halfL);
          if (rawGap < gap) gap = rawGap;
        }
        if (gap < minObstacleClearanceM) minObstacleClearanceM = gap;
        const escapingCloseCiv =
          ro.startGap < 0.35 &&
          ((ro.startGap >= 0.18 && gap >= ro.startGap - 0.008) ||
            (gap >= ro.startGap + civStartPullAwayDelta && gap >= 0.04));
        if (!escapingCloseCiv && gap < civRequiredGap(0.35, ro.startGap, civUncertaintyPad(ro.vx, ro.vz, t))) return null;
      }
    }

    const checkEvery = step <= (isV2 ? (Math.abs(pose.speed ?? 0) > 22 ? 10 : 5) : 6) || step === maxSteps - 1 || (step & 1) === 1;
    if (checkEvery) {
      const sup = checkPoseSupport(pose, roads, effectiveCurb, allowCurbLip);
      if (sup.supported) {
        recoveredSupport = true;
        prevOffRoadM = 0;
      } else if (recoveredSupport) {
        return null;
      } else if (canRecoverFromCurb) {
        const curOffRoadM = offRoadDistanceM(pose, roads);
        if (curOffRoadM > startOffRoadM + 0.42) return null;
        if (curOffRoadM < prevOffRoadM - 0.01) turnedInward = true;
        if ((turnedInward || step >= 18) && curOffRoadM > prevOffRoadM + 1e-4) return null;
        prevOffRoadM = curOffRoadM;
        if (step === maxSteps - 1 && curOffRoadM >= startOffRoadM - 0.01 && Math.abs(pose.speed ?? 0) > 0.2) {
          return null;
        }
      } else {
        unsupportedCount++;
        if (unsupportedCount > 1) return null;
      }
      let poseOnDrivingAsphaltComputed = false;
      let poseOnDrivingAsphaltVal = false;
      const getPoseOnDrivingAsphalt = () => {
        if (!poseOnDrivingAsphaltComputed) {
          poseOnDrivingAsphaltComputed = true;
          poseOnDrivingAsphaltVal =
            (sup.onAsphalt && (!drivingRoads?.length || bodyOnRoad(pose, drivingRoads))) ||
            (isMicrobus && Boolean(drivingRoads?.length && pointOnRoad(pose, drivingRoads, 0.35)));
        }
        return poseOnDrivingAsphaltVal;
      };
      const hardVehWindow = isV2
        ? (Math.abs(player.speed ?? 0) < 5.0 ? t <= 1.35 : t <= 0.85)
        : t <= 0.45;

      // Static building/barrier check with fast AABB + squared distance reject (always hard constraint)
      for (let si = 0; si < rolloutStatics.length; si++) {
        const item = rolloutStatics[si];
        const st = item.st;
        const dxS = pose.x - st.x, dzS = pose.z - st.z;
        if (Math.abs(dxS) > item.reach || Math.abs(dzS) > item.reach) continue;
        if (dxS * dxS + dzS * dzS > item.reach * item.reach) continue;
        if (intrudesStatic(player, pose, st, 0.16)) return null;
      }

      // Oriented 2D OBB Police Footprints in v2-full (civilians already checked at every single step above)
      if (policeBoxes) {
        const tBox = Math.min(t, 1.25);
        for (let bi = 0; bi < policeBoxes.length; bi++) {
          const box = policeBoxes[bi];
          if (stepAction.gear === 1 && box.forwardM < -(halfL + 0.35)) continue;
          const bx = box.x + box.vx * tBox;
          const bz = box.z + box.vz * tBox;
          const dxP = bx - pose.x, dzP = bz - pose.z;
          if (dxP * dxP + dzP * dzP > 72.25) continue;
          const gap = orientedVehicleGap(
            pose,
            halfW,
            halfL,
            bx,
            bz,
            box.sin,
            box.cos,
            box.halfW,
            box.halfL,
          );
          if (gap < minObstacleClearanceM) minObstacleClearanceM = gap;
          if (hardVehWindow) {
            const escapingClose =
              box.startGap < 0.32 && (gap >= box.startGap - 0.06 || t <= 0.16) && gap >= -0.10;
            if (!escapingClose && gap < 0.10) return null;
          } else {
            if (gap < -0.12 && !(box.startGap < 0.10 && gap >= box.startGap - 0.02)) {
              return null;
            }
            if (
              box.speedMps <= 1.2 &&
              gap < 0.12 &&
              !(box.startGap < 0.28 && gap >= box.startGap - 0.04)
            ) {
              return null;
            }
            if (gap < minLateVehicleClearanceM) minLateVehicleClearanceM = gap;
          }
        }
      }

      // Fused track clearance check (pedestrians & statics; v1-legacy also checks vehicle points here)
      for (let ti = 0; ti < nonVehTracks.length; ti++) {
        const tr = nonVehTracks[ti];
        const px = tr.x + tr.vx * t;
        const pz = tr.z + tr.vz * t;
        const dxN = px - pose.x, dzN = pz - pose.z;
        if (dxN * dxN + dzN * dzN > 56.25) continue;
        const gap = boxGapToPoint(pose, px, pz, halfW, halfL);

        if (tr.kind === "pedestrian") {
          const steppingOntoRoad =
            isV2 &&
            tr.speedMps > 0.25 &&
            tr.rightM * (tr.vx * cosEgo0 - tr.vz * sinEgo0) < -0.15 &&
            isPointOnDrivingAsphalt(px, pz, drivingRoads, 0.25);
          const pedNowOnAsphalt =
            tr.onAsphalt || steppingOntoRoad || isPointOnDrivingAsphalt(px, pz, drivingRoads, -0.05);
          if (!pedNowOnAsphalt && getPoseOnDrivingAsphalt()) {
            if (gap < (sup.onAsphalt ? 0.38 : 0.52)) return null;
          } else {
            if (gap < minOnAsphaltPedClearM) minOnAsphaltPedClearM = gap;
            if (gap < minObstacleClearanceM) minObstacleClearanceM = gap;
            const flankPedSafe =
              isV2 &&
              stepAction.gear === 1 &&
              tr.forwardM < halfL - 0.28 &&
              Math.abs(tr.rightM) > halfW + 0.08 &&
              tr.startGap >= 0.10 &&
              stepAction.steer * tr.rightM <= 0.02 &&
              gap >= tr.startGap + (t <= 0.30 ? -0.004 : 0.02);
            const escapingClosePed =
              flankPedSafe || (tr.startGap < pedMinClearM && gap >= tr.startGap + 0.03 && gap >= 0.45);
            if (!escapingClosePed && gap < pedMinClearM) return null;
          }
        } else if (tr.kind === "static") {
          if (gap < minObstacleClearanceM) minObstacleClearanceM = gap;
          const escapingTouch = tr.startGap < 0.20 && gap >= tr.startGap - 0.005 && gap >= -0.02;
          if (!escapingTouch && gap < 0.20) return null;
        } else {
          if (gap < minObstacleClearanceM) minObstacleClearanceM = gap;
          if (!hardVehWindow) {
            if (tr.speedMps <= 1.2 && gap < 0.20 && !(tr.startGap < 0.20 && gap >= tr.startGap - 0.005)) {
              return null;
            }
            if (gap < minLateVehicleClearanceM) minLateVehicleClearanceM = gap;
          } else {
            const escapingTouch = tr.startGap < 0.16 && gap >= tr.startGap - 0.01 && gap >= -0.04;
            if (!escapingTouch && gap < 0.16) return null;
          }
        }
      }

      // Ray surface obstacles (civilians in v2 already checked at every step above)
      const tRay = isV2 ? Math.min(t, 1.25) : t;
      for (let ri = 0; ri < nonCivRays.length; ri++) {
        const ro = nonCivRays[ri];
        if (isV2 && stepAction.gear === 1 && ro.forwardM < -(halfL + 0.35) && ro.kind !== "static") {
          continue;
        }
        const px = ro.x + ro.vx * tRay;
        const pz = ro.z + ro.vz * tRay;
        const dxRo = px - pose.x, dzRo = pz - pose.z;
        if (dxRo * dxRo + dzRo * dzRo > 56.25) continue;
        const gap = boxGapToPoint(pose, px, pz, halfW, halfL);

        if (ro.kind === "pedestrian") {
          if (!ro.onAsphalt && getPoseOnDrivingAsphalt()) {
            if (gap < (sup.onAsphalt ? 0.36 : 0.50)) return null;
          } else {
            if (gap < minOnAsphaltPedClearM) minOnAsphaltPedClearM = gap;
            if (gap < minObstacleClearanceM) minObstacleClearanceM = gap;
            const flankPedRaySafe =
              isV2 &&
              stepAction.gear === 1 &&
              ro.forwardM < halfL - 0.28 &&
              Math.abs(ro.rightM) > halfW + 0.08 &&
              ro.startGap >= 0.10 &&
              stepAction.steer * ro.rightM <= 0.02 &&
              gap >= ro.startGap + (t <= 0.30 ? -0.004 : 0.02);
            const escapingClosePed =
              flankPedRaySafe || (ro.startGap < pedMinClearM && gap >= ro.startGap + 0.03 && gap >= 0.45);
            if (!escapingClosePed && gap < pedMinClearM) return null;
          }
        } else if (ro.kind === "static") {
          if (gap < minObstacleClearanceM) minObstacleClearanceM = gap;
          const escapingTouch = ro.startGap < 0.18 && gap >= ro.startGap - 0.005 && gap >= -0.02;
          if (!escapingTouch && gap < 0.18) return null;
        } else {
          if (gap < minObstacleClearanceM) minObstacleClearanceM = gap;
          const movingFast = Math.hypot(ro.vx, ro.vz) > 1.2;
          if (!hardVehWindow && movingFast) {
            if (gap < minLateVehicleClearanceM) minLateVehicleClearanceM = gap;
          } else {
            const margin = hardVehWindow ? (isV2 ? 0.12 : 0.15) : 0.20;
            const escapingTouch = ro.startGap < margin && gap >= ro.startGap - 0.01 && gap >= -0.04;
            if (!escapingTouch && gap < margin) return null;
          }
        }
      }

      // Fresh CV crossing forecast zones (always hard constraint)
      for (let ci = 0; ci < cvPedestrianZones.length; ci++) {
        const cz = cvPedestrianZones[ci];
        if (Math.abs(cz.secondsAhead - t) > 0.45) continue;
        const gap = boxGapToPoint(pose, cz.x, cz.z, halfW, halfL);
        if (gap < minOnAsphaltPedClearM) minOnAsphaltPedClearM = gap;
        if (gap < minObstacleClearanceM) minObstacleClearanceM = gap;
        if (gap < 1.25) return null;
      }
    }
  }

  // Terminal Braking Viability Check Against Civilians Ahead (prevents ending fast right behind a slower civilian)
  if (isV2 && firstAction.gear === 1 && (pose.speed ?? 0) > 3.5) {
    const tEnd = maxSteps * ROLLOUT_DT;
    const brakingDecel = Math.max(5.2, player.spec?.braking ?? VEHICLE.braking);
    const sinEnd = Math.sin(pose.heading);
    const cosEnd = Math.cos(pose.heading);
    const latLimitM = halfW + 1.25;
    const checkCivTerminalStop = (ox, oz, vx, vz, extraHalfLen = 0, maxLookFwdM = 32.0) => {
      const dxC = ox - pose.x;
      const dzC = oz - pose.z;
      const fwdFromEnd = dxC * sinEnd + dzC * cosEnd - extraHalfLen;
      const civProjMps = vx * sinEnd + vz * cosEnd;
      const effMaxLookFwdM = civProjMps < -2.0 ? Math.max(maxLookFwdM, 48.0) : maxLookFwdM;
      if (fwdFromEnd <= -1.0 || fwdFromEnd >= effMaxLookFwdM) return false;
      const latFromEnd = Math.abs(dxC * cosEnd - dzC * sinEnd);
      if (latFromEnd >= latLimitM) return false;
      if (maxSteps < ROLLOUT_STEPS && firstAction.brake >= 0.45 && fwdFromEnd >= halfL + 3.8 && Math.abs(firstAction.steer) >= 0.22 && civProjMps >= -2.0) {
        return false;
      }
      // Oncoming vehicles (civProjMps < -1.5 at high ego speed >= 18.0 m/s) close DURING ego's braking time!
      if (!isMicrobus && civProjMps < -1.5 && pose.speed >= 18.0) {
        const tStop = pose.speed / brakingDecel;
        const egoStopDist = (pose.speed * pose.speed) / (2 * brakingDecel);
        const oncomingAdvance = Math.min(22.0, -civProjMps * tStop);
        return fwdFromEnd < egoStopDist + oncomingAdvance + halfL + 2.8;
      }
      const civAlongMps = Math.max(0, civProjMps);
      if (pose.speed <= civAlongMps + 0.5) return false;
      const relSpd = pose.speed - civAlongMps;
      const reqStopM = (relSpd * relSpd) / (2 * brakingDecel) + halfL + 2.4;
      return fwdFromEnd < reqStopM;
    };

    const baseStopLookM = Math.max(32.0, ((pose.speed ?? 0) ** 2) / (2 * brakingDecel) + halfL + 6.0);
    for (let bi = 0; bi < civBoxes.length; bi++) {
      const box = civBoxes[bi];
      if (checkCivTerminalStop(box.x + box.vx * tEnd, box.z + box.vz * tEnd, box.vx, box.vz, box.halfL, baseStopLookM)) {
        return null;
      }
    }
    for (let ti = 0; ti < civTracks.length; ti++) {
      const tr = civTracks[ti];
      let tvx = tr.vx ?? 0;
      let tvz = tr.vz ?? 0;
      if (!isMicrobus && Math.hypot(tvx, tvz) < 2.0 && tr.forwardM > 6.0 && Number.isFinite(tr.rawForwardMps)) {
        const rawAlong = tr.rawForwardMps + (player.speed ?? 0);
        if (rawAlong < -3.0) {
          const s0 = Math.sin(player.heading ?? 0);
          const c0 = Math.cos(player.heading ?? 0);
          tvx = s0 * Math.max(-18.0, rawAlong);
          tvz = c0 * Math.max(-18.0, rawAlong);
        }
      }
      if (checkCivTerminalStop(tr.x + tvx * tEnd, tr.z + tvz * tEnd, tvx, tvz, 0, baseStopLookM)) {
        return null;
      }
    }
    for (let ri = 0; ri < civRays.length; ri++) {
      const ro = civRays[ri];
      if (checkCivTerminalStop(ro.x + ro.vx * tEnd, ro.z + ro.vz * tEnd, ro.vx, ro.vz, 0, baseStopLookM)) {
        return null;
      }
    }
    if (Array.isArray(worldModel.longRangeCivilianBeams) && (pose.speed ?? 0) > 14.0) {
      const lrLookM = Math.max(44.0, baseStopLookM + 4.0);
      for (let bi = 0; bi < worldModel.longRangeCivilianBeams.length; bi++) {
        const cb = worldModel.longRangeCivilianBeams[bi];
        if (checkCivTerminalStop(cb.x, cb.z, 0, 0, 0, lrLookM)) {
          return null;
        }
      }
    }
    // Also check opposite-lane high-speed closure: when driving >= 22.0 m/s with an unresolved civilian track
    // 16..42m ahead, treat it as potentially oncoming (-7.5 m/s) so we change back to the open lane early!
    if (!isMicrobus && (pose.speed ?? 0) >= 18.0) {
      const s0 = Math.sin(player.heading ?? 0);
      const c0 = Math.cos(player.heading ?? 0);
      for (let ti = 0; ti < fusedTracks.length; ti++) {
        const tr = fusedTracks[ti];
        if (tr.kind !== "civilian" || tr.motionKnown) continue;
        if (tr.forwardM < 14.0 || tr.forwardM > 44.0) continue;
        const oncomingGuess = -7.5;
        const gvx = s0 * oncomingGuess;
        const gvz = c0 * oncomingGuess;
        if (checkCivTerminalStop(tr.x + gvx * tEnd, tr.z + gvz * tEnd, gvx, gvz, 0, 46.0)) {
          return null;
        }
      }
    }
  }

  const dx = pose.x - player.x;
  const dz = pose.z - player.z;
  const refH = spec.progressHeading ?? worldModel.roadCtx.roadHeading;
  const sealedTrapActive = Boolean(
    isV2 && (situation?.forwardCorridorSealed || plannerState.sealedTrap || plannerState.jTurnCommit?.fromSealedBarricade),
  );
  const sealedHeading =
    plannerState.sealedTrap?.sealedHeading ??
    plannerState.jTurnCommit?.sealedHeading ??
    worldModel.roadCtx.roadHeading;
  const awayFromSealedM = -(dx * Math.sin(sealedHeading) + dz * Math.cos(sealedHeading));

  const forwardOrEscapeDisplacementM =
    spec.family === "reverse-j-turn"
      ? isV2
        ? Number.isFinite(tactical.escapeHeading)
          ? dx * Math.sin(tactical.escapeHeading) + dz * Math.cos(tactical.escapeHeading) +
            (player.spec?.wheelbase ?? VEHICLE.wheelbase) *
              (Math.abs(angleDelta(tactical.escapeHeading, player.heading ?? 0)) -
                Math.abs(angleDelta(tactical.escapeHeading, pose.heading)))
          : (sealedTrapActive
            ? Math.max(-1.5, awayFromSealedM) * 0.95 + Math.hypot(dx, dz) * 0.45
            : Math.hypot(dx, dz) * 0.75) +
          Math.cos(angleDelta(pose.heading, refH)) * 6.2
        : Math.hypot(dx, dz) * 0.75 + Math.cos(angleDelta(pose.heading, worldModel.widestSectorHeading)) * 4.5
      : dx * Math.sin(tactical.escapeHeading ?? refH) + dz * Math.cos(tactical.escapeHeading ?? refH);

  const terminalSpeedMps =
    spec.family === "reverse-j-turn" ? Math.max(Math.abs(pose.speed), pose.speed + 4.0) : Math.max(0, pose.speed);
  const openHorizonRayM = estimateHorizonOpenRayM(pose, worldModel, situation);

  const ppoLong = ppoAction.brake > 0 ? -ppoAction.brake : ppoAction.throttle * ppoAction.gear;
  const candLong = firstAction.brake > 0 ? -firstAction.brake : firstAction.throttle * firstAction.gear;
  const ppoAgreementBonus = clamp(
    1 - (0.65 * Math.abs(firstAction.steer - ppoAction.steer) + 0.35 * Math.abs(candLong - ppoLong)),
    0,
    1,
  );
  const lastSteer = plannerState.lastAction?.steer ?? 0;
  const steerJerkPenalty = Math.abs(firstAction.steer - lastSteer) * 0.55 + (steerDeltaSum / ROLLOUT_STEPS) * 1.35;

  let score =
    2.4 * forwardOrEscapeDisplacementM +
    1.1 * terminalSpeedMps +
    3.2 * Math.min(3.5, Math.max(0, minObstacleClearanceM)) +
    1.8 * (openHorizonRayM * 0.1) +
    1.4 * ppoAgreementBonus -
    0.6 * steerJerkPenalty;

  if (isV2) {
    if (
      sealedTrapActive &&
      !situation?.branchBeforeSeal &&
      spec.family !== "reverse-j-turn" &&
      spec.family !== "u-turn-escape" &&
      spec.family !== "cross-turn"
    ) {
      const endMatchesTrap = Math.abs(angleDelta(pose.heading, sealedHeading)) < 1.15;
      if (endMatchesTrap || situation?.forwardCorridorSealed) {
        score -= 32.0;
      }
    }
    if (
      situation?.branchBeforeSeal &&
      worldModel.isEncircledPocket &&
      worldModel.directLaneClearM < 16.0
    ) {
      if (
        spec.family === "cross-turn" &&
        spec.branch?.roadId === situation.branchBeforeSeal &&
        spec.branch.sectorMinRayM >= 9.0
      ) {
        score += 22.0;
      } else if (
        spec.family !== "cross-turn" &&
        spec.family !== "ray-gap" &&
        Math.abs(angleDelta(pose.heading, worldModel.roadCtx.roadHeading)) < 0.45
      ) {
        score -= 22.0;
      }
    }
    if (spec.family === "u-turn-escape" && sealedTrapActive && openHorizonRayM >= 12.0) {
      score += 28.0 + Math.cos(angleDelta(pose.heading, refH)) * 6.5;
    }
    if (
      spec.family === "ray-gap" &&
      Math.abs(player.speed ?? 0) < 4.5 &&
      worldModel.frontClearM < 6.5 &&
      openHorizonRayM >= 14.0
    ) {
      score += 22.0;
    }
    if (spec.family !== "reverse-j-turn") {
      const brakingDecel = Math.max(5.5, player.spec?.braking ?? VEHICLE.braking);
      const terminalStopReqM = Math.min(
        22.0,
        (terminalSpeedMps * terminalSpeedMps) / (2 * brakingDecel) + 1.2,
      );
      if (openHorizonRayM < terminalStopReqM) {
        score -= (terminalStopReqM - openHorizonRayM) * 4.6 + (openHorizonRayM < 5.5 ? 12.0 : 0);
      }
    }
    if (minLateVehicleClearanceM < 0.35) {
      score -= (0.35 - minLateVehicleClearanceM) * 42.0 + (minLateVehicleClearanceM < 0.05 ? 16.0 : 0);
    } else {
      score += 4.5 + Math.min(1.4, minLateVehicleClearanceM - 0.35) * 2.2;
    }
    if (
      spec.family === "ray-gap" &&
      plannerState.stalledScans < 2 &&
      Math.abs(worldModel.roadCtx.roadHeadingDelta) < 0.85 &&
      (worldModel.openCorridorClearM >= 18.0 || worldModel.bestGapCorridorClearM >= 16.0)
    ) {
      score -= Math.abs(angleDelta(refH, worldModel.roadCtx.roadHeading)) * 12.0;
    }
    const chicaneModeOrMultiGate =
      tactical.tacticalMode === "CHICANE_WEAVE" || Boolean(situation?.multiGateBlockage);
    const chicaneWeaveBonus =
      firstAction.brake > 0.15 && !worldModel.hasDirectPedHazard ? 8.5 : 16.0;
    if (spec.family === "labyrinth-chain" && chicaneModeOrMultiGate) {
      score += chicaneWeaveBonus;
    }
    if (
      spec.family === "cross-turn" &&
      tactical.tacticalMode === "CHICANE_WEAVE" &&
      worldModel.isEncircledPocket &&
      worldModel.directLaneClearM < 18.0 &&
      spec.branch &&
      spec.branch.openDistanceM >= 26 &&
      spec.branch.sectorMinRayM >= 11 &&
      spec.branch.forwardM >= 10.0 &&
      spec.branch.forwardM <= 19.5 &&
      openHorizonRayM >= 12.0
    ) {
      score += 14.5;
    }
    if (tactical.tacticalMode === "CHICANE_WEAVE") {
      const cp = tactical.effectiveChicane?.active ? tactical.effectiveChicane : null;
      const refGate1Sign = Math.sign(
        cp?.gate1LatM || (situation?.labyrinthPath?.waypoints?.[0]?.latM ?? 0),
      );
      const cpRoadH = cp?.roadHeading ?? worldModel.roadCtx.roadHeading;
      const cpOrigX = cp?.centerOriginX ?? worldModel.roadCtx.centerOriginX;
      const cpOrigZ = cp?.centerOriginZ ?? worldModel.roadCtx.centerOriginZ;
      const cpRightX = Math.cos(cpRoadH);
      const cpRightZ = -Math.sin(cpRoadH);
      const curLatNow = cp
        ? (player.x - cpOrigX) * cpRightX + (player.z - cpOrigZ) * cpRightZ
        : worldModel.roadCtx.egoRightFromCenterM;
      const pastGate1 = Boolean(
        cp &&
          cp.tightGate2Margin &&
          worldModel.inInitialSiegePocket &&
          cp.gate1FwdM <= 2.2 &&
          cp.gate2FwdM > 2.5,
      );
      const needGate2Dir =
        pastGate1 && Math.abs(cp.gate2LatM - curLatNow) > 0.75
          ? Math.sign(cp.gate2LatM - curLatNow)
          : 0;

      if (spec.id.startsWith("s-chicane:plan-")) {
        score += chicaneWeaveBonus;
      } else if (spec.id.startsWith("s-chicane:doublet")) {
        const candGate1Sign = Math.sign(spec.stage1LatM ?? 0);
        if (refGate1Sign === 0 || candGate1Sign === refGate1Sign) {
          score += chicaneWeaveBonus;
        } else {
          score -= 18.0;
        }
      } else if (spec.id.startsWith("chicane-brake-turn:")) {
        const candSign = Math.sign(spec.targetRoadCenterLat ?? 0);
        if (refGate1Sign !== 0 && candSign !== refGate1Sign && (cp?.gate1FwdM ?? 0) > 3.5) {
          score -= 12.0;
        } else if (needGate2Dir !== 0 && (spec.targetRoadCenterLat - curLatNow) * needGate2Dir < 0.2) {
          score -= 18.0;
        }
      } else if (
        spec.family !== "labyrinth-chain" &&
        spec.family !== "ray-gap" &&
        spec.family !== "cross-turn" &&
        cp &&
        cp.gate2FwdM > 4.0
      ) {
        if (needGate2Dir !== 0 && spec.family === "slip-timing") {
          const endLat = (pose.x - cpOrigX) * cpRightX + (pose.z - cpOrigZ) * cpRightZ;
          if ((endLat - curLatNow) * needGate2Dir < 0.35) {
            score -= 18.0;
          }
        } else if (
          cp.gate2FwdM > 8.5 &&
          (spec.family === "s-curve" || spec.family === "ppo-offset" || spec.family === "open-sprint")
        ) {
          score -= 14.0;
        }
      }
    }
    if (
      !tactical.faultSuppressRearNitro &&
      situation?.threatTtc?.rearClosingTtcS !== null &&
      situation?.threatTtc?.rearClosingTtcS < 1.6 &&
      !sealedTrapActive &&
      !worldModel.hasDirectPedHazard &&
      firstAction.brake > 0.25
    ) {
      score -= 6.5;
    }
  } else {
    if (spec.family !== "reverse-j-turn" && openHorizonRayM < 6.5) {
      score -= (6.5 - openHorizonRayM) * 4.5;
    }
    if (minLateVehicleClearanceM < 0.24) {
      score -= (0.24 - minLateVehicleClearanceM) * 32.0;
    } else {
      score += 4.5;
    }
  }

  if (
    spec.targetRoadCenterLat !== undefined &&
    tactical.tacticalMode !== "CHICANE_WEAVE" &&
    plannerState.corridor?.road === worldModel.roadCtx.road &&
    plannerState.corridor.untilTick >= obsWorld.tick
  ) {
    score += Math.max(0, 7 - Math.abs(spec.targetRoadCenterLat - plannerState.corridor.lateralM) * 6);
  }

  let displacementFromPocketOriginM = 0;
  if (plannerState.pocketActive) {
    const startPocketDist = Math.hypot(
      player.x - plannerState.pocketOrigin.x,
      player.z - plannerState.pocketOrigin.z,
    );
    const endPocketDist = Math.hypot(
      pose.x - plannerState.pocketOrigin.x,
      pose.z - plannerState.pocketOrigin.z,
    );
    displacementFromPocketOriginM = endPocketDist - startPocketDist;
    score += 3.0 * displacementFromPocketOriginM;
  }

  if (Number.isFinite(minOnAsphaltPedClearM)) {
    score += Math.min(2.6, minOnAsphaltPedClearM) * 2.0;
  }
  if (tactical.tacticalMode === "OPEN_SPRINT" && (firstAction.nitro ?? 0) >= 0.5) {
    score += 2.2;
  } else if (
    isV2 &&
    tactical.pincerThreatActive &&
    (firstAction.nitro ?? 0) >= 0.5 &&
    openHorizonRayM >= 14.0 &&
    !worldModel.onAsphaltPedCaution
  ) {
    score += 3.2;
  }
  if (spec.family === "reverse-j-turn") {
    if (tactical.tacticalMode === "ENCIRCLEMENT_BREAKOUT") {
      score += isV2 ? 22.0 : 18.0;
      if (isV2 && sealedTrapActive && spec.id.startsWith("curb-offset-jturn:")) {
        score += 16.0;
      }
      const lockedSign = plannerState.sealedTrap?.revSteerSign ?? plannerState.jTurnCommit?.revSteerSign ?? 0;
      if (isV2 && lockedSign !== 0) {
        const candSign = Math.sign(spec.revSteer ?? firstAction.steer);
        score += candSign === lockedSign ? 6.5 : 0;
      } else if (!isV2 && plannerState.jTurnCommit && Math.abs(firstAction.steer - plannerState.jTurnCommit.steer) < 0.25) {
        score += 3.5;
      }
    } else {
      score -= isV2 ? 36.0 : 10.0;
    }
  }

  const sampledEgoPoses = _sampledPosesViews[sampledPoseCount] ?? _sampledPosesScratch.slice(0, sampledPoseCount);
  const decisionPotentials = evaluateTacticalDecisionPotentials({
    egoPoses: sampledEgoPoses,
    dtStep: ROLLOUT_DT * 3,
    spec,
    firstAction,
    ppoAction,
    worldModel,
    approachLead: tactical.approachLead,
    nitroUrgency: tactical.nitroUrgency,
    terminalSpeedMps,
    faultSuppressRearNitro: tactical.faultSuppressRearNitro,
  });
  score += decisionPotentials.decisionScoreDelta;

  if (!tactical.faultSuppressRearNitro) {
    if (decisionPotentials.risk.minPursuerGapM < 0.85 && decisionPotentials.risk.impactCount === 0) {
      score -= (0.85 - Math.max(0, decisionPotentials.risk.minPursuerGapM)) * 9.0;
    }
    const rearTtcCheck =
      tactical.nitroUrgency?.rearClosingTtcS ?? situation?.threatTtc?.rearClosingTtcS ?? null;
    const forbidBrakeForRear =
      !worldModel.hasDirectPedHazard &&
      !sealedTrapActive &&
      spec.family !== "u-turn-escape" &&
      (Boolean(tactical.nitroUrgency?.rearTailgateActive) ||
        (rearTtcCheck !== null && rearTtcCheck !== undefined && rearTtcCheck <= 3.0));
    if (forbidBrakeForRear && firstAction.brake > 0.08) {
      score -= 34.0 * firstAction.brake;
    }
  }

  return {
    id: spec.id,
    family: spec.family,
    isPurePpo: Boolean(spec.isPurePpo),
    usedPpoFusion: Boolean(spec.usedPpoFusion || spec.isPurePpo),
    modelPreserved: Boolean(decisionPotentials.isModelPreserved),
    ppoDist: Number(decisionPotentials.ppoDist.toFixed(4)),
    impactCount: decisionPotentials.risk.impactCount,
    maxImpactEnergy: Number(decisionPotentials.risk.maxImpactEnergy.toFixed(2)),
    sandwichRisk: Number(decisionPotentials.risk.sandwichRisk.toFixed(4)),
    revSteer: spec.revSteer,
    targetRoadCenterLat: spec.targetRoadCenterLat,
    allowCurbLip,
    firstAction,
    endPose: { x: pose.x, z: pose.z, heading: pose.heading, speed: pose.speed },
    forwardOrEscapeDisplacementM: Number(forwardOrEscapeDisplacementM.toFixed(3)),
    displacementFromPocketOriginM: Number(displacementFromPocketOriginM.toFixed(3)),
    terminalSpeedMps: Number(terminalSpeedMps.toFixed(3)),
    minObstacleClearanceM: Number(Math.min(3.5, Math.max(0, minObstacleClearanceM)).toFixed(3)),
    minOnAsphaltPedClearM: Number.isFinite(minOnAsphaltPedClearM)
      ? Number(minOnAsphaltPedClearM.toFixed(3))
      : null,
    openHorizonRayM: Number(openHorizonRayM.toFixed(2)),
    ppoAgreementBonus: Number(ppoAgreementBonus.toFixed(3)),
    score: Number(score.toFixed(4)),
  };
}

/**
 * Layer 3 — Receding-Horizon Kinodynamic Trajectory Search + PPO Policy Fusion.
 * Simulates multi-step trajectories (horizon = 1.5s, dt = 0.05s, 30 steps), adding
 * 2-stage chicane weaves, timed slip-gap rollouts, and early sealed-corridor J-turns in v2-full.
 */
export function searchKinodynamicEscapeRollouts(
  obsWorld,
  worldModel,
  tactical,
  ppoAction,
  plannerState = null,
  options = {},
  situation = null,
) {
  const state = plannerState ?? getPlannerState(obsWorld);
  const isV2 =
    options?.recognitionMode !== "v1-legacy" && situation?.recognitionMode !== "v1-legacy";
  const { player } = obsWorld;
  worldModel.egoX = player.x;
  worldModel.egoZ = player.z;
  worldModel.egoHeading = player.heading ?? 0;
  const headOn = isV2 ? selectHeadOnInterceptor(player, worldModel.fusedTracks, worldModel.halfW,
    worldModel.halfL, worldModel.rayObstacles) : null;
  worldModel.headOnInterceptor = headOn;

  const roadHeading = worldModel.roadCtx.roadHeading;
  const roadSin = Math.sin(roadHeading);
  const roadCos = Math.cos(roadHeading);
  const roadRightX = Math.cos(roadHeading);
  const roadRightZ = -Math.sin(roadHeading);
  const roadHalfW = worldModel.roadCtx.roadWidthM * 0.5;
  const maxLegalHalfLat = roadHalfW - worldModel.halfW + (tactical.allowCurbLip ? 0.58 : 0.05);
  const highSpeedMode = (player.maxSpeed ?? 28) > 33 || Math.abs(player.speed ?? 0) > 30;
  const gripLat = highSpeedMode
    ? Math.min(9.8, (player.spec?.tireGripMps2 ?? VEHICLE.tireGripMps2 ?? 7.5) * 0.84)
    : Math.min(6.6, (player.spec?.tireGripMps2 ?? VEHICLE.tireGripMps2 ?? 7.5) * 0.88);
  const wheelbase = Math.max(1.6, player.spec?.wheelbase ?? VEHICLE.wheelbase);
  const maxSteer = player.spec?.maxSteer ?? VEHICLE.maxSteer;

  const realisticDrive = Boolean(usesCityPursuitRollout(player.spec) || player.spec?.realisticDynamics);
  const isMicrobusRollout = player.vehicleModel === "king-long-microbus";
  const rawBrakingMps2 = Math.max(5.5, player.spec?.braking ?? VEHICLE.braking);
  const gripDecelBound = Number.isFinite(player.spec?.tireGripMps2)
    ? Math.min(rawBrakingMps2, player.spec.tireGripMps2 * 0.90)
    : rawBrakingMps2;
  const effDecel = highSpeedMode
    ? (isMicrobusRollout ? gripDecelBound * 0.78 : gripDecelBound * 0.88)
    : (isMicrobusRollout ? 5.5 : 8.0);
  const lidarStopHorizonM = isMicrobusRollout
    ? (worldModel.longRangeForwardM >= 92 ? 36.5 : 30.5)
    : (worldModel.longRangeForwardM >= 92 ? 30.5 : 26.0);
  let baseLidarCruiseMps =
    isV2 && realisticDrive ? Math.sqrt(2 * effDecel * lidarStopHorizonM) : Math.max(38.5, player.maxSpeed ?? 38.5);
  if (highSpeedMode && isV2) {
    const straightOpenAvenue =
      Math.abs(worldModel.roadCtx.roadHeadingDelta) <= 0.24 &&
      !worldModel.hasDirectPedHazard &&
      !situation?.multiGateBlockage &&
      !situation?.chicanePlan?.active;
    const verifiedSightM =
      worldModel.frontClearM < PURSUIT_SCAN_RANGE_M - 0.5 || !straightOpenAvenue
        ? Math.min(worldModel.frontClearM, worldModel.longRangeForwardM, worldModel.directLaneClearM, worldModel.asphaltGeomAheadM)
        : Math.min(worldModel.longRangeForwardM, worldModel.directLaneClearM, worldModel.asphaltGeomAheadM);
    const hsReactS = 0.34;
    const hsVisM = Math.max(12.0, verifiedSightM - 10.0);
    let hsSightCapMps = Math.min(
      player.maxSpeed ?? 48,
      effDecel * (Math.sqrt(hsReactS * hsReactS + (2 * hsVisM) / effDecel) - hsReactS),
    );
    if (Number.isFinite(options?.routeCurveSpeedMps) && options.routeCurveSpeedMps > 0) {
      hsSightCapMps = Math.min(hsSightCapMps, Math.max(15.5, options.routeCurveSpeedMps));
    }
    baseLidarCruiseMps = Math.max(14.5, hsSightCapMps);
  }

  const nitroUrgency =
    tactical.nitroUrgency ?? analyzePursuitNitroUrgency(obsWorld, worldModel, situation, state);
  const faultSuppressRearNitro = Boolean(
    tactical.faultSuppressRearNitro ||
      obsWorld?.pursuit?.frozenDriver?._faultSuppressRearNitro ||
      nitroUrgency.suppressedByFault,
  );
  worldModel.faultSuppressRearNitro = faultSuppressRearNitro;
  const directPedNitroHold = worldModel.hasDirectPedHazard && worldModel.nearestOnAsphaltPed?.forwardM < 24;
  const nitroThreatEligible = Boolean(
    !faultSuppressRearNitro && !directPedNitroHold &&
      nitroUrgency.hasSufficientCharge &&
      (nitroUrgency.rearTailgateActive ||
        nitroUrgency.encirclementActive ||
        nitroUrgency.openSprintActive),
  );
  const effRearClosingTtcS =
    nitroUrgency.rearClosingTtcS ?? situation?.threatTtc?.rearClosingTtcS ?? null;
  const forbidRearRamSlowdown = Boolean(
    !faultSuppressRearNitro &&
      !worldModel.hasDirectPedHazard &&
      (nitroUrgency.rearTailgateActive ||
        (effRearClosingTtcS !== null && effRearClosingTtcS !== undefined && effRearClosingTtcS <= 3.0)),
  );
  // With a patrol on the bumper every cruise-cap brake is a shove. The cap then follows the stopping
  // distance the observed free corridor affords and anything above it coasts instead of braking.
  let lidarSafeCruiseMps = baseLidarCruiseMps;
  if (isV2 && realisticDrive && forbidRearRamSlowdown) {
    const openAheadM = (
      highSpeedMode && worldModel.frontClearM >= PURSUIT_SCAN_RANGE_M - 0.5
        ? Math.min(worldModel.longRangeForwardM, worldModel.directLaneClearM, worldModel.asphaltGeomAheadM)
        : Math.min(worldModel.frontClearM, worldModel.longRangeForwardM, worldModel.directLaneClearM)
    ) - 6.0;
    if (openAheadM > 0) {
      const reactionS = 0.32;
      const stopLimitedMps = effDecel * (Math.sqrt(reactionS * reactionS + (2 * openAheadM) / effDecel) - reactionS);
      const maxRearEscapeCap = highSpeedMode ? (player.maxSpeed ?? 48) : Math.min(player.maxSpeed ?? 27, 27);
      lidarSafeCruiseMps = Math.max(baseLidarCruiseMps, Math.min(stopLimitedMps, maxRearEscapeCap));
    }
  }
  const capBrake = brake => (forbidRearRamSlowdown ? 0 : brake);
  const rearClosingForbidsReverse = Boolean(
    tactical.rearClosingForbidsReverse ??
      shouldForbidReverseUnderRearClosing({
        player,
        worldModel,
        situation,
        nitroUrgency,
        scan: worldModel.scan,
        stalledScans: state?.stalledScans ?? 0,
        faultSuppressRearNitro,
      }),
  );

  const remainingStopM = Math.abs(player.speed ?? 0) * 0.3 +
    (player.speed ?? 0) ** 2 / (2 * Math.max(4, player.spec?.braking ?? VEHICLE.braking));
  tactical.approachLead = isV2 ? selectApproachingLaneLead(player, worldModel) : null;
  const nitroViabilityCache = new Map();
  const noBoostCorridor = { viable: false, maxSafeBoostSpeedMps: lidarSafeCruiseMps, effectiveClearM: 0 };
  const getSteeredNitroCorridor = (steerNorm) => {
    if (directPedNitroHold || (!nitroThreatEligible && !tactical.canRequestNitro)) return noBoostCorridor;
    const qSteer = Math.round(clamp(steerNorm ?? 0, -1, 1) * 10) / 10;
    let cached = nitroViabilityCache.get(qSteer);
    if (!cached) {
      cached = isSteeredNitroCorridorViable(
        obsWorld,
        worldModel,
        qSteer,
        player.speed,
        nitroUrgency,
        {
          vehicleBoxes: isV2 ? situation?.vehicleBoxes : null,
          situation,
          plannerState: state,
        },
      );
      nitroViabilityCache.set(qSteer, cached);
    }
    return cached;
  };

  if (isV2 && !headOn && !state.sealedTrap && !state.jTurnCommit && !situation?.multiGateBlockage &&
      tactical.tacticalMode === "OPEN_SPRINT" && ppoAction?.gear === 1 && ppoAction.brake <= 0.08 &&
      Math.abs(ppoAction.steer) <= 0.24 && Math.abs(worldModel.roadCtx.roadHeadingDelta) < 0.20 &&
      Math.min(worldModel.frontClearM, worldModel.longRangeForwardM, worldModel.directLaneClearM) >= Math.max(33, remainingStopM + 10) &&
      !worldModel.onAsphaltPedCaution && !tactical.approachLead) {
    const fastCorr = nitroThreatEligible || tactical.canRequestNitro ? getSteeredNitroCorridor(ppoAction.steer) : noBoostCorridor;
    const wantFastNitro = Boolean((nitroThreatEligible || tactical.canRequestNitro) && fastCorr.viable && (player.speed ?? 0) <= fastCorr.maxSafeBoostSpeedMps);
    const action = makeAction(ppoAction.steer, wantFastNitro ? Math.max(0.96, ppoAction.throttle) : Math.max(0.72, ppoAction.throttle), 0, 1, wantFastNitro ? 1 : 0);
    const spec = {
      id: "ppo-clear-corridor", family: "ppo", isPurePpo: true, progressHeading: roadHeading,
      control: () => action,
    };
    const result = evaluateRolloutCandidate(obsWorld, worldModel, tactical, ppoAction, state, spec, situation, 16);
    if (result && result.minObstacleClearanceM >= 0.62 && (result.impactCount === 0 || nitroUrgency.rearTailgateActive)) {
      // The submitted action is certified with the full barrier, so the ranking must use the same verdict.
      const checked = guardDispatchAction(obsWorld, result.firstAction);
      if (!checked.reason && (!wantFastNitro || (checked.action.nitro ?? 0) >= 0.5)) {
        return { selectedAction: checked.action, usedPpoFusion: true, modelPreserved: true, bestTrajectory: result,
          bestForwardTrajectory: result, purePpoTrajectory: result, candidateCount: 1, feasibleCount: 1 };
      }
    }
  }

  let minLongRangeCivM = Infinity;
  if (Array.isArray(worldModel.longRangeCivilianBeams)) {
    for (let li = 0; li < worldModel.longRangeCivilianBeams.length; li++) {
      const lb = worldModel.longRangeCivilianBeams[li];
      const fM = lb?.forwardM ?? lb?.rangeM;
      if (Number.isFinite(fM) && fM > 0 && fM < minLongRangeCivM) minLongRangeCivM = fM;
    }
  }

  const getSafeBoostSpeedCapMps = (steerNorm, corr = null) => {
    const stepCorr = corr ?? getSteeredNitroCorridor(steerNorm);
    if (!isV2 || !realisticDrive) return stepCorr.maxSafeBoostSpeedMps;
    const absSt = Math.abs(steerNorm ?? 0);
    const straightLongRange =
      absSt <= 0.14 &&
      Math.abs(worldModel.roadCtx.roadHeadingDelta) <= 0.25 &&
      worldModel.longRangeForwardM >= 88 &&
      (!Array.isArray(worldModel.longRangeCivilianBeams) || worldModel.longRangeCivilianBeams.length === 0);
    const cleanRearEscape = nitroUrgency.rearTailgateActive && absSt <= 0.22 && stepCorr.effectiveClearM >= 20;
    const hardPlantCap = highSpeedMode
      ? Math.max(isMicrobusRollout ? 22.5 : 24.5, Math.min(player.maxSpeed ?? 48, lidarSafeCruiseMps + 2.5))
      : cleanRearEscape
        ? (isMicrobusRollout ? 22.5 : 24.5)
        : straightLongRange ? (isMicrobusRollout ? 21.4 : 23.2) : (isMicrobusRollout ? 19.2 : 21.6);
    return Math.min(stepCorr.maxSafeBoostSpeedMps, hardPlantCap);
  };

  const isSteeredCorridorClearOfCivilians = (steerNorm, refPose = player) => {
    const corr = getSteeredNitroCorridor(steerNorm);
    if (!corr.steeredPedestrianSafe || !corr.steeredCivilianRelativeSafe) return false;
    if (refPose === player) return corr.viable;
    const aimH = (refPose.heading ?? 0) + clamp(steerNorm, -1, 1) * maxSteer * 0.55;
    const sinA = Math.sin(aimH);
    const cosA = Math.cos(aimH);
    const spd = Math.max(0, refPose.speed ?? 0);
    const bandHalfW = worldModel.halfW + 1.05;
    const vehicleBoxes = isV2 ? situation?.vehicleBoxes : null;
    if (vehicleBoxes) {
      for (let i = 0; i < vehicleBoxes.length; i++) {
        const b = vehicleBoxes[i];
        if (b.kind !== "civilian") continue;
        const dx = b.x - refPose.x;
        const dz = b.z - refPose.z;
        const fwd = dx * sinA + dz * cosA;
        const lat = Math.abs(dx * cosA - dz * sinA);
        const civAlong = Math.max(0, (b.vx ?? 0) * sinA + (b.vz ?? 0) * cosA);
        const relClose = Math.max(0, spd + 2.0 - civAlong);
        const reqStopM = (relClose * relClose) / (2 * effDecel) + worldModel.halfL + 3.0;
        if (fwd > -0.5 && fwd <= reqStopM && lat <= bandHalfW + b.halfW) return false;
      }
    }
    return true;
  };

  const ppoNitroCorridor = getSteeredNitroCorridor(ppoAction?.steer ?? 0);
  const ppoSafeBoostCap = getSafeBoostSpeedCapMps(ppoAction?.steer ?? 0, ppoNitroCorridor);
  const allowPpoNitro = Boolean(
    nitroThreatEligible &&
      (ppoAction?.gear ?? 1) === 1 &&
      (ppoAction?.brake ?? 0) <= 0.05 &&
      (ppoAction?.throttle ?? 0) >= 0.45 &&
      ppoNitroCorridor.viable &&
      (player.speed ?? 0) <= ppoSafeBoostCap,
  );

  const cleanPpo = makeAction(
    ppoAction?.steer ?? 0,
    allowPpoNitro ? Math.max(ppoAction?.throttle ?? 0.8, 0.96) : (ppoAction?.throttle ?? 0.8),
    allowPpoNitro ? 0 : (ppoAction?.brake ?? 0),
    ppoAction?.gear ?? 1,
    allowPpoNitro ? 1 : 0,
  );

  const specs = [];
  if (headOn && !faultSuppressRearNitro) {
    const shoulderRoom = Math.max(0.6, maxLegalHalfLat - 0.25);
    const egoRoadLat = worldModel.roadCtx.egoRightFromCenterM;
    const interceptLat = egoRoadLat + headOn.interceptRightM;
    for (const side of [-1, 1]) {
      const targetLat = clamp(interceptLat + side * (worldModel.halfW + 2.8), -shoulderRoom, shoulderRoom);
      if ((targetLat - egoRoadLat) * side < 0.35) continue;
      for (const effort of [1.0, 0.58]) {
        specs.push({
          id: `interceptor-sidestep:${side}:${effort}`,
          family: "interceptor-sidestep",
          progressHeading: roadHeading,
          targetRoadCenterLat: targetLat,
          control: pose => {
            const lat = (pose.x - player.x) * roadRightX + (pose.z - player.z) * roadRightZ + egoRoadLat;
            const error = targetLat - lat;
            const headingError = angleDelta(roadHeading, pose.heading);
            const steer = clamp(1.8 * headingError + Math.atan2(3.6 * error, Math.max(3.6, Math.abs(pose.speed ?? 0))), -1, 1);
            return makeAction(steer, effort, 0, 1);
          },
        });
      }
    }
  }
  const capCruiseAction = (steer, rawThrottle, nitro, curSpd = player.speed ?? 0, boostCeil = lidarSafeCruiseMps) => {
    const effCeil = nitro ? boostCeil : lidarSafeCruiseMps;
    if (isV2 && curSpd > effCeil + 1.2) {
      return makeAction(steer, 0, capBrake(clamp((curSpd - effCeil) / 7.5, 0.14, 0.46)), 1, 0);
    }
    if (isV2 && curSpd > effCeil + 0.2) {
      return makeAction(steer, Math.min(rawThrottle, 0.26), 0, 1, 0);
    }
    const allowNitroNow = Boolean(
      !faultSuppressRearNitro && nitro && (!isV2 || !realisticDrive || curSpd <= effCeil),
    );
    return makeAction(steer, rawThrottle, 0, 1, allowNitroNow ? 1 : 0);
  };

  // 1. PPO Policy Candidates (pure continuous policy + model-guided search perturbations)
  const allowPpoDirectReverse =
    !rearClosingForbidsReverse &&
    (!isV2 ||
      tactical.tacticalMode === "ENCIRCLEMENT_BREAKOUT" ||
      worldModel.frontClearM < worldModel.halfL + 2.5);
  if (cleanPpo.gear === 1 || (allowPpoDirectReverse && (player.speed ?? 0) <= 2 && !tactical.canRequestNitro)) {
    specs.push({
      id: "ppo-direct",
      family: "ppo",
      isPurePpo: true,
      usedPpoFusion: true,
      progressHeading: roadHeading,
      control: (pose) => {
        const spd = pose.speed ?? 0;
        const corr = getSteeredNitroCorridor(cleanPpo.steer);
        const ppoCeil = cleanPpo.nitro ? getSafeBoostSpeedCapMps(cleanPpo.steer, corr) : lidarSafeCruiseMps;
        if (isV2 && spd > ppoCeil + 0.2 && cleanPpo.gear === 1 && cleanPpo.brake === 0) {
          return capCruiseAction(cleanPpo.steer, cleanPpo.throttle, 0, spd, ppoCeil);
        }
        if (cleanPpo.nitro && (!corr.viable || spd > ppoCeil)) {
          return stripNitro(cleanPpo);
        }
        return cleanPpo;
      },
    });
    if (allowPpoNitro) {
      const unboostedPpo = stripNitro(
        makeAction(ppoAction?.steer ?? 0, ppoAction?.throttle ?? 0.8, ppoAction?.brake ?? 0, 1, 0),
      );
      specs.push({
        id: "ppo-direct:clean",
        family: "ppo",
        isPurePpo: true,
        usedPpoFusion: true,
        progressHeading: roadHeading,
        control: (pose) => {
          const spd = pose.speed ?? 0;
          if (isV2 && spd > lidarSafeCruiseMps + 0.2) {
            return capCruiseAction(unboostedPpo.steer, unboostedPpo.throttle, 0, spd);
          }
          return unboostedPpo;
        },
      });
    }
  }

  const safePpoOffsetHalfLat = Math.max(0.8, roadHalfW - worldModel.halfW - 0.28);
  const ppoSteerDeltas = isV2 ? [-0.26, 0.26] : [-0.30, -0.15, 0.15, 0.30];
  for (const dSteer of ppoSteerDeltas) {
    const pertSteer = clamp(cleanPpo.steer + dSteer, -1, 1);
    const pertThrottle = Math.abs(dSteer) > 0.2 ? Math.max(cleanPpo.throttle, 0.78) : Math.max(cleanPpo.throttle, 0.88);
    const pertTargetLat = clamp(
      worldModel.roadCtx.egoRightFromCenterM + dSteer * 5.0,
      -safePpoOffsetHalfLat,
      safePpoOffsetHalfLat,
    );
    specs.push({
      id: `ppo-offset:${dSteer > 0 ? "+" : ""}${dSteer.toFixed(2)}`,
      family: "ppo-offset",
      usedPpoFusion: true,
      targetRoadCenterLat: pertTargetLat,
      progressHeading: roadHeading,
      control: (pose) => {
        const curRoadLat =
          (pose.x - worldModel.roadCtx.centerOriginX) * roadRightX +
          (pose.z - worldModel.roadCtx.centerOriginZ) * roadRightZ;
        const curLat = (pose.x - player.x) * roadRightX + (pose.z - player.z) * roadRightZ;
        const nearEdge =
          Math.abs(curRoadLat) >= safePpoOffsetHalfLat - 0.15 && curRoadLat * pertSteer > 0;
        const st =
          Math.abs(curLat) >= 2.2 || nearEdge
            ? clamp(
                1.7 * angleDelta(roadHeading, pose.heading) +
                  Math.atan((1.8 * (pertTargetLat - curRoadLat)) / Math.max(4.5, Math.abs(pose.speed ?? 0))),
                -1,
                1,
              )
            : pertSteer;
        if (isV2 && (pose.speed ?? 0) > lidarSafeCruiseMps + 1.2) {
          return makeAction(st, 0, capBrake(0.22), 1, 0);
        }
        if (isV2 && (pose.speed ?? 0) > lidarSafeCruiseMps + 0.2) {
          return makeAction(st, 0.26, 0, 1, 0);
        }
        return makeAction(st, pertThrottle, 0, 1, 0);
      },
    });
    const pertCorr = getSteeredNitroCorridor(pertSteer);
    if (nitroThreatEligible && pertCorr.viable) {
      specs.push({
        id: `ppo-offset:nitro:${dSteer > 0 ? "+" : ""}${dSteer.toFixed(2)}`,
        family: "ppo-offset",
        usedPpoFusion: true,
        targetRoadCenterLat: pertTargetLat,
        allowCurbLip: false,
        progressHeading: roadHeading,
        control: (pose) => {
          const curRoadLat =
            (pose.x - worldModel.roadCtx.centerOriginX) * roadRightX +
            (pose.z - worldModel.roadCtx.centerOriginZ) * roadRightZ;
          const curLat = (pose.x - player.x) * roadRightX + (pose.z - player.z) * roadRightZ;
          const nearEdge =
            Math.abs(curRoadLat) >= safePpoOffsetHalfLat - 0.15 && curRoadLat * pertSteer > 0;
          const st =
            Math.abs(curLat) >= 2.2 || nearEdge
              ? clamp(
                  1.75 * angleDelta(roadHeading, pose.heading) +
                    Math.atan((1.9 * (pertTargetLat - curRoadLat)) / Math.max(4.5, Math.abs(pose.speed ?? 0))),
                  -1,
                  1,
                )
              : pertSteer;
          const spd = pose.speed ?? 0;
          const stepCorr = getSteeredNitroCorridor(st);
          const boostCeil = stepCorr.viable ? getSafeBoostSpeedCapMps(st, stepCorr) : lidarSafeCruiseMps;
          if (spd > boostCeil + 1.0) {
            return makeAction(st, 0, capBrake(clamp((spd - boostCeil) / 5.5, 0.18, 0.56)), 1, 0);
          }
          if (spd > boostCeil + 0.25 && !stepCorr.viable) {
            return makeAction(st, 0.28, 0, 1, 0);
          }
          const useN = stepCorr.viable && spd <= boostCeil ? 1 : 0;
          return makeAction(st, 1.0, 0, 1, useN);
        },
      });
    }
  }

  // 1b. Model-Guided Lateral Weave Search Candidates around PPO proposal
  for (let mi = 0; mi < MODEL_SEARCH_STEER_DELTAS.length; mi++) {
    const dSteer = MODEL_SEARCH_STEER_DELTAS[mi];
    if (dSteer === 0) continue;
    const initWeaveSteer = clamp(cleanPpo.steer + dSteer, -1, 1);
    const weaveTargetLat = clamp(
      worldModel.roadCtx.egoRightFromCenterM + dSteer * 5.8,
      -maxLegalHalfLat,
      maxLegalHalfLat,
    );
    const buildModelWeaveControl = (useNitroBoost) => (pose, step) => {
      const curRoadLat =
        (pose.x - worldModel.roadCtx.centerOriginX) * roadRightX +
        (pose.z - worldModel.roadCtx.centerOriginZ) * roadRightZ;
      const latErr = weaveTargetLat - curRoadLat;
      const hErr = angleDelta(roadHeading, pose.heading);
      const st =
        step === 0
          ? initWeaveSteer
          : clamp(
              1.75 * hErr + Math.atan((2.35 * latErr) / Math.max(4.2, Math.abs(pose.speed ?? 0))),
              -1,
              1,
            );
      const spd = pose.speed ?? 0;
      const stepCorr = useNitroBoost ? getSteeredNitroCorridor(st) : noBoostCorridor;
      const boostCeil = useNitroBoost ? getSafeBoostSpeedCapMps(st, stepCorr) : lidarSafeCruiseMps;
      const ceil = useNitroBoost && stepCorr.viable ? boostCeil : lidarSafeCruiseMps;
      if (isV2 && spd > ceil + 1.0) {
        return makeAction(st, 0, capBrake(clamp((spd - ceil) / 5.5, 0.18, 0.56)), 1, 0);
      }
      if (isV2 && spd > ceil + 0.25 && !(useNitroBoost && stepCorr.viable)) {
        return makeAction(st, 0.28, 0, 1, 0);
      }
      const useN = useNitroBoost && stepCorr.viable && spd <= boostCeil ? 1 : 0;
      return makeAction(st, 1.0, 0, 1, useN);
    };
    specs.push({
      id: `model-weave:${dSteer > 0 ? "+" : ""}${dSteer.toFixed(2)}`,
      family: "model-weave",
      targetRoadCenterLat: weaveTargetLat,
      allowCurbLip: Math.abs(dSteer) >= 0.28 || tactical.allowCurbLip,
      progressHeading: roadHeading,
      control: buildModelWeaveControl(false),
    });
    if (nitroThreatEligible && getSteeredNitroCorridor(initWeaveSteer).viable) {
      specs.push({
        id: `model-weave:nitro:${dSteer > 0 ? "+" : ""}${dSteer.toFixed(2)}`,
        family: "model-weave",
        targetRoadCenterLat: weaveTargetLat,
        allowCurbLip: Math.abs(dSteer) >= 0.28 || tactical.allowCurbLip,
        progressHeading: roadHeading,
        control: buildModelWeaveControl(true),
      });
    }
  }

  // 2. Open Sprint Candidates (Nitro + unboosted road-aligned & straight sprint)
  const buildSprintControl = (useNitro) => (pose) => {
    const curRoadLat = worldModel.roadCtx.egoRightFromCenterM +
      (pose.x - player.x) * roadRightX +
      (pose.z - player.z) * roadRightZ;
    const targetRoadLat = clamp(worldModel.roadCtx.egoRightFromCenterM, -(roadHalfW - worldModel.halfW - 0.35), roadHalfW - worldModel.halfW - 0.35);
    const latErr = targetRoadLat - curRoadLat;
    const headingErr = angleDelta(roadHeading, pose.heading);
    const steer = clamp(1.65 * headingErr + Math.atan((1.35 * latErr) / Math.max(5.0, Math.abs(pose.speed))), -1, 1);
    const spd = pose.speed ?? 0;
    const stepCorr = getSteeredNitroCorridor(steer);
    const sprintBoostLimit =
      useNitro && nitroThreatEligible && stepCorr.viable
        ? getSafeBoostSpeedCapMps(steer, stepCorr)
        : lidarSafeCruiseMps - 1.2;
    const ceil = Math.max(lidarSafeCruiseMps, sprintBoostLimit);
    if (isV2 && spd > ceil + 1.2) {
      return makeAction(steer, 0, capBrake(clamp((spd - ceil) / 7.5, 0.14, 0.44)), 1, 0);
    }
    if (isV2 && spd > ceil + 0.2) {
      return makeAction(steer, 0.28, 0, 1, 0);
    }
    const nitro =
      useNitro &&
      !faultSuppressRearNitro &&
      stepCorr.viable &&
      spd <= sprintBoostLimit
        ? 1
        : 0;
    return makeAction(steer, 1.0, 0, 1, nitro);
  };

  if (nitroThreatEligible || tactical.canRequestNitro || worldModel.openCorridorClearM >= 32) {
    specs.push({
      id: "sprint-road-nitro",
      family: "open-sprint",
      progressHeading: roadHeading,
      control: buildSprintControl(Boolean(nitroThreatEligible || tactical.canRequestNitro)),
    });
  }
  specs.push({
    id: "sprint-road-clean",
    family: "open-sprint",
    progressHeading: roadHeading,
    control: buildSprintControl(false),
  });
  specs.push({
    id: "sprint-ego-straight",
    family: "open-sprint",
    progressHeading: player.heading ?? roadHeading,
    control: (pose) => {
      const spd = pose.speed ?? 0;
      const zeroCorr = getSteeredNitroCorridor(0);
      const zeroBoostCap = getSafeBoostSpeedCapMps(0, zeroCorr);
      const useZeroNitro = Boolean(nitroThreatEligible && zeroCorr.viable && spd <= zeroBoostCap);
      const ceil = useZeroNitro ? Math.max(lidarSafeCruiseMps, zeroBoostCap) : lidarSafeCruiseMps;
      if (isV2 && spd > ceil + 1.2) {
        return makeAction(0, 0, capBrake(clamp((spd - ceil) / 7.5, 0.14, 0.44)), 1, 0);
      }
      if (isV2 && spd > ceil + 0.2 && !useZeroNitro) {
        return makeAction(0, 0.28, 0, 1, 0);
      }
      return makeAction(0, 1.0, 0, 1, useZeroNitro ? 1 : 0);
    },
  });

  // 3. Sustained S-Curve Gap-Threading Candidates (12 lateral offsets in world road coordinates)
  const centerOriginX = worldModel.roadCtx.centerOriginX;
  const centerOriginZ = worldModel.roadCtx.centerOriginZ;
  const egoFwdOrigin =
    (player.x - centerOriginX) * roadSin + (player.z - centerOriginZ) * roadCos;

  const makeSCurveSpec = (
    dLat,
    rawSpeedCapMps = 36,
    idSuffix = "",
    absoluteTarget = null,
    crossGain = 2.10,
    useNitroBoost = false,
  ) => {
    const baseSpeedCapMps = isV2 ? Math.min(rawSpeedCapMps, lidarSafeCruiseMps) : rawSpeedCapMps;
    const targetRoadCenterLat = clamp(
      absoluteTarget ?? worldModel.roadCtx.egoRightFromCenterM + dLat,
      -maxLegalHalfLat,
      maxLegalHalfLat,
    );
    return {
      id: `s-curve:${dLat >= 0 ? "+" : ""}${dLat.toFixed(1)}${idSuffix}`,
      family: "s-curve",
      targetRoadCenterLat,
      allowCurbLip: Math.abs(dLat) >= 2.0 || tactical.allowCurbLip,
      progressHeading: roadHeading,
      control: (pose) => {
        const curRoadLat = (pose.x - centerOriginX) * roadRightX + (pose.z - centerOriginZ) * roadRightZ;
        const latErr = targetRoadCenterLat - curRoadLat;
        const headingErr = angleDelta(roadHeading, pose.heading);
        const kHeading = 1.75;
        const steer = clamp(
          kHeading * headingErr + Math.atan((crossGain * latErr) / Math.max(4.0, Math.abs(pose.speed))),
          -1,
          1,
        );
        const spd = pose.speed ?? 0;
        const stepCorr = getSteeredNitroCorridor(steer);
        const boostCap = getSafeBoostSpeedCapMps(steer, stepCorr);
        const speedCapMps =
          useNitroBoost && nitroThreatEligible && stepCorr.viable
            ? Math.max(Math.min(baseSpeedCapMps, boostCap), boostCap)
            : baseSpeedCapMps;
        let throttle = 1.0;
        let brake = 0;
        if (spd > speedCapMps + 1.0) {
          throttle = 0;
          const capped = clamp((spd - speedCapMps) / 4.8, 0.20, 0.68);
          brake = rawSpeedCapMps >= 28 ? capBrake(capped) : capped;
        } else if (spd > speedCapMps + 0.35 && !(useNitroBoost && stepCorr.viable)) {
          throttle = 0.28;
        }
        const nitro =
          !faultSuppressRearNitro &&
          brake === 0 &&
          (useNitroBoost
            ? nitroThreatEligible && stepCorr.viable && spd <= boostCap
            : tactical.canRequestNitro &&
              Math.abs(latErr) <= 1.2 &&
              stepCorr.viable &&
              spd <= boostCap)
            ? 1
            : 0;
        return makeAction(steer, throttle, brake, 1, nitro);
      },
    };
  };

  const openSCurveCapMps = Math.max(36, player.maxSpeed ?? 36);
  const sCurveOffsets = isV2
    ? (worldModel.bestGapOffsetM && ![-3.4, -2.0, -0.9, 0.9, 2.0, 3.4].some(v => Math.abs(v - worldModel.bestGapOffsetM) < 0.35)
        ? [-3.4, -2.0, -0.9, 0.9, 2.0, 3.4, worldModel.bestGapOffsetM]
        : [-3.4, -2.0, -0.9, 0.9, 2.0, 3.4])
    : S_CURVE_OFFSETS_M;
  for (const dLat of sCurveOffsets) {
    specs.push(makeSCurveSpec(dLat, openSCurveCapMps));
    if (nitroThreatEligible) {
      specs.push(makeSCurveSpec(dLat, openSCurveCapMps, ":nitro", null, 2.20, true));
    }
  }
  if (worldModel.directLaneClearM <= 18 && Math.abs(player.speed) < 14) {
    for (const offset of [-3.2, 3.2]) {
      specs.push(makeSCurveSpec(offset, 13.5, ":early-shift", null, 3.6));
      if (nitroThreatEligible) {
        specs.push(makeSCurveSpec(offset, 28.0, ":early-shift-nitro", null, 3.6, true));
      }
    }
  }
  if (state.corridor?.road === worldModel.roadCtx.road && state.corridor.untilTick > obsWorld.tick) {
    const target = state.corridor.lateralM;
    specs.push(makeSCurveSpec(target - worldModel.roadCtx.egoRightFromCenterM, openSCurveCapMps, ":held", target));
    if (nitroThreatEligible) {
      specs.push(makeSCurveSpec(target - worldModel.roadCtx.egoRightFromCenterM, openSCurveCapMps, ":held-nitro", target, 2.15, true));
    }
  }
  if (!(forbidRearRamSlowdown && (player.speed ?? 0) > 12.0)) {
    for (const dLat of [-3.4, -1.8, 0, 1.8, 3.4]) {
      specs.push(makeSCurveSpec(dLat, 13.0, ":controlled"));
    }
  }
  if (isV2 && tactical.tacticalMode === "PEDESTRIAN_SAFE_BYPASS") {
    for (const dLat of [-3.6, -2.4, 2.4, 3.6]) {
      specs.push(makeSCurveSpec(dLat, 10.5, ":ped-safe", null, 2.4));
    }
  }
  if (
    isV2 &&
    !forbidRearRamSlowdown &&
    (player.speed ?? 0) >= 9.5 &&
    (worldModel.hasDirectPedHazard || worldModel.directLaneClearM < 30 || worldModel.frontClearM < 26)
  ) {
    for (const dLat of [-3.8, -2.6, 2.6, 3.8]) {
      const targetLat = clamp(
        worldModel.roadCtx.egoRightFromCenterM + dLat,
        -maxLegalHalfLat,
        maxLegalHalfLat,
      );
      specs.push({
        id: `trail-dodge:${dLat > 0 ? "+" : ""}${dLat.toFixed(1)}`,
        family: "s-curve",
        targetRoadCenterLat: targetLat,
        allowCurbLip: true,
        progressHeading: roadHeading,
        control: (pose, step) => {
          const curRoadLat =
            (pose.x - centerOriginX) * roadRightX + (pose.z - centerOriginZ) * roadRightZ;
          const latErr = targetLat - curRoadLat;
          const hErr = angleDelta(roadHeading, pose.heading);
          const steer = clamp(
            1.80 * hErr + Math.atan((2.85 * latErr) / Math.max(4.0, Math.abs(pose.speed))),
            -1,
            1,
          );
          if (step < 10 && (pose.speed ?? 0) > 8.5) {
            return makeAction(steer, 0, 0.52, 1, 0);
          }
          return capCruiseAction(steer, 0.90, 0, pose.speed ?? 0);
        },
      });
    }
  }
  const hsEvadeClearTriggerM = highSpeedMode ? Math.max(36, remainingStopM + 14) : 36;
  if (
    isV2 &&
    (player.speed ?? 0) >= 11.0 &&
    (worldModel.hasDirectPedHazard ||
      tactical.nitroSuppressedByCivilian ||
      worldModel.directLaneClearM < hsEvadeClearTriggerM ||
      worldModel.frontClearM < 30)
  ) {
    for (const dLat of [-3.8, -2.2, 2.2, 3.8]) {
      const targetLat = clamp(
        worldModel.roadCtx.egoRightFromCenterM + dLat,
        -maxLegalHalfLat,
        maxLegalHalfLat,
      );
      specs.push({
        id: `high-speed-evade:${dLat > 0 ? "+" : ""}${dLat.toFixed(1)}`,
        family: "s-curve",
        targetRoadCenterLat: targetLat,
        allowCurbLip: true,
        progressHeading: roadHeading,
        control: (pose) => {
          const curRoadLat =
            (pose.x - centerOriginX) * roadRightX + (pose.z - centerOriginZ) * roadRightZ;
          const latErr = targetLat - curRoadLat;
          const hErr = angleDelta(roadHeading, pose.heading);
          const spd = pose.speed ?? 0;
          const steer = clamp(
            1.80 * hErr + Math.atan((2.85 * latErr) / Math.max(4.2, Math.abs(spd))),
            -1,
            1,
          );
          if (spd > 14.0 || Math.abs(latErr) > 0.85) {
            const cornerBrakeCap = realisticDrive && Math.abs(steer) > 0.22 ? 0.64 : 0.90;
            return makeAction(steer, 0, spd > 19.5 ? cornerBrakeCap : Math.min(0.68, cornerBrakeCap), 1, 0);
          }
          return makeAction(steer, 0.78, 0, 1, 0);
        },
      });
    }
  }

  // 3a. 7-Station DP Multi-Stage Labyrinth Trajectory Candidates (labyrinth-chain) in v2-full
  if (isV2 && situation?.labyrinthPath?.waypoints?.length >= 2) {
    const wps = situation.labyrinthPath.waypoints;
    const egoPushedOffRoad = worldModel.roads.length > 0 && !pointOnRoad(player, worldModel.roads, -1.05);
    const egoLatStart = egoPushedOffRoad
      ? clamp(worldModel.roadCtx.egoRightFromCenterM, -maxLegalHalfLat, maxLegalHalfLat)
      : worldModel.roadCtx.egoRightFromCenterM;
    const sampleLabyrinthLat = (fwdM) => {
      if (fwdM <= 0) return clamp(egoLatStart, -maxLegalHalfLat, maxLegalHalfLat);
      if (fwdM <= wps[0].fwdM) {
        const u = clamp(fwdM / Math.max(1.0, wps[0].fwdM), 0, 1);
        const su = u * u * (3 - 2 * u);
        return clamp(egoLatStart + (wps[0].latM - egoLatStart) * su, -maxLegalHalfLat, maxLegalHalfLat);
      }
      for (let wi = 1; wi < wps.length; wi++) {
        if (fwdM <= wps[wi].fwdM) {
          const prev = wps[wi - 1];
          const cur = wps[wi];
          const u = clamp((fwdM - prev.fwdM) / Math.max(1.0, cur.fwdM - prev.fwdM), 0, 1);
          const su = u * u * (3 - 2 * u);
          return clamp(prev.latM + (cur.latM - prev.latM) * su, -maxLegalHalfLat, maxLegalHalfLat);
        }
      }
      return clamp(wps[wps.length - 1].latM, -maxLegalHalfLat, maxLegalHalfLat);
    };

    const tightChicaneLook = Boolean(tactical.effectiveChicane?.active || worldModel.isEncircledPocket);
    const buildLabyrinthControl = (speedCap, allowLabNitro = false) => (pose) => {
      const fwdAlongRoad =
        (pose.x - centerOriginX) * roadSin +
        (pose.z - centerOriginZ) * roadCos -
        egoFwdOrigin;
      const curRoadLat =
        (pose.x - centerOriginX) * roadRightX + (pose.z - centerOriginZ) * roadRightZ;
      const absSpd = Math.abs(pose.speed ?? 0);
      const lookDist = tightChicaneLook
        ? clamp(7.5 + absSpd * 0.20, 7.5, 9.5)
        : clamp(4.2 + absSpd * 0.42, 4.2, 10.2);
      const fNear = Math.max(0, fwdAlongRoad + (tightChicaneLook ? 2.0 : 1.1));
      const fLook = Math.max(fNear + (tightChicaneLook ? 4.5 : 3.0), fwdAlongRoad + lookDist);
      const nearLat = sampleLabyrinthLat(fNear);
      const lookLat = sampleLabyrinthLat(fLook);
      const lookX = centerOriginX + roadSin * (egoFwdOrigin + fLook) + roadRightX * lookLat;
      const lookZ = centerOriginZ + roadCos * (egoFwdOrigin + fLook) + roadRightZ * lookLat;
      const dxL = lookX - pose.x;
      const dzL = lookZ - pose.z;
      const distL = Math.max(3.4, Math.hypot(dxL, dzL));
      const ppAlpha = angleDelta(Math.atan2(dxL, dzL), pose.heading);
      const ppSteer = Math.atan2(2 * wheelbase * Math.sin(ppAlpha), distL) / maxSteer;
      const tangentH = roadHeading + Math.atan2(lookLat - nearLat, Math.max(2.8, fLook - fNear));
      const stanleySteer =
        1.55 * angleDelta(tangentH, pose.heading) +
        Math.atan((2.40 * (nearLat - curRoadLat)) / Math.max(3.8, absSpd));
      const steer = clamp(0.55 * ppSteer + 0.45 * stanleySteer, -1, 1);

      const spd = pose.speed ?? 0;
      const stepCorr = getSteeredNitroCorridor(steer);
      const boostCap = getSafeBoostSpeedCapMps(steer, stepCorr);
      const effCap =
        allowLabNitro && nitroThreatEligible && stepCorr.viable
          ? boostCap
          : allowLabNitro
            ? lidarSafeCruiseMps
            : forbidRearRamSlowdown && speedCap >= 17.0
              ? Math.min(lidarSafeCruiseMps, Math.max(speedCap, boostCap))
              : speedCap;
      let throttle = 1.0;
      let brake = 0;
      if (spd > effCap + 1.0) {
        throttle = 0;
        brake = clamp((spd - effCap) / 5.5, 0.18, 0.60);
      } else if (spd > effCap + 0.30 && !(allowLabNitro && stepCorr.viable)) {
        throttle = 0.30;
      }
      const useLabNitro =
        allowLabNitro &&
        nitroThreatEligible &&
        brake === 0 &&
        stepCorr.viable &&
        spd <= boostCap
          ? 1
          : 0;
      return makeAction(steer, throttle, brake, 1, useLabNitro);
    };

    if (nitroThreatEligible) {
      specs.push({
        id: "labyrinth-chain:nitro",
        family: "labyrinth-chain",
        allowCurbLip: true,
        progressHeading: roadHeading,
        control: buildLabyrinthControl(26.0, true),
      });
    }
    for (let si = 0; si < LABYRINTH_SPEED_CAPS_MPS.length; si++) {
      const speedCap = LABYRINTH_SPEED_CAPS_MPS[si];
      if (forbidRearRamSlowdown && (player.speed ?? 0) > 10.5 && speedCap < 13.0) continue;
      specs.push({
        id: `labyrinth-chain:${speedCap.toFixed(1)}`,
        family: "labyrinth-chain",
        allowCurbLip: true,
        progressHeading: roadHeading,
        control: buildLabyrinthControl(speedCap, false),
      });
    }
  }

  // 3a-ii. Direct Visual Ray-Gap Candidates (ray-gap) across [-110° .. +110°] open sectors
  if (isV2 && Array.isArray(worldModel.openVisualSectors) && worldModel.openVisualSectors.length > 0) {
    const startOffRoadRayM =
      worldModel.roads.length > 0 && !pointOnRoad(player, worldModel.roads, -1.05)
        ? offRoadDistanceM(player, worldModel.roads)
        : 0;
    for (let vi = 0; vi < worldModel.openVisualSectors.length; vi++) {
      const sec = worldModel.openVisualSectors[vi];
      const sectorHeading = sec.sectorHeading;
      const secSin = Math.sin(sectorHeading);
      const secCos = Math.cos(sectorHeading);
      const targetX = sec.targetX;
      const targetZ = sec.targetZ;
      if (
        startOffRoadRayM > 0 &&
        offRoadDistanceM(
          { x: player.x + secSin * 4.0, z: player.z + secCos * 4.0 },
          worldModel.roads,
        ) > startOffRoadRayM
      ) {
        continue;
      }
      if (
        player.vehicleModel === "king-long-microbus" &&
        state.stalledScans < 2 &&
        worldModel.frontClearM >= 11.5 &&
        !worldModel.isEncircledPocket &&
        Math.abs(angleDelta(sectorHeading, roadHeading)) > 0.52 &&
        !isPointOnDrivingAsphalt(targetX, targetZ, worldModel.drivingRoads, 0.35)
      ) {
        continue;
      }
      const relDeg = Math.round((sec.relAngleRad * 180) / Math.PI);
      const landedCtx = findCurrentRoadContext(
        { ...player, x: targetX, z: targetZ, heading: sectorHeading },
        worldModel.drivingRoads,
      );
      const hasLandedRoad = Boolean(landedCtx.road);
      const landedHeading = landedCtx.roadHeading;
      const landedRightX = Math.cos(landedHeading);
      const landedRightZ = -Math.sin(landedHeading);
      const landedOriginX = landedCtx.centerOriginX;
      const landedOriginZ = landedCtx.centerOriginZ;
      const landedSafeHalfW = Math.max(0.5, landedCtx.roadWidthM * 0.5 - worldModel.halfW - 0.35);

      const buildRayGapControl = (speedCapMps, allowRayNitro = false) => (pose) => {
        const advM = (pose.x - player.x) * secSin + (pose.z - player.z) * secCos;
        const dxT = targetX - pose.x;
        const dzT = targetZ - pose.z;
        const distT = Math.hypot(dxT, dzT);
        const absSpd = Math.abs(pose.speed ?? 0);
        let steer = 0;
        let alphaErr = 0;
        if (advM < 14.5 && distT > 4.2) {
          const aimH = Math.atan2(dxT, dzT);
          alphaErr = angleDelta(aimH, pose.heading);
          const L = Math.max(3.8, Math.min(11.0, absSpd * 0.52 + 3.6));
          steer = clamp(Math.atan2(2 * wheelbase * Math.sin(alphaErr), L) / maxSteer, -1, 1);
        } else if (hasLandedRoad && Math.abs(angleDelta(landedHeading, pose.heading)) < 0.88) {
          const hErr = angleDelta(landedHeading, pose.heading);
          alphaErr = hErr;
          const curLat = (pose.x - landedOriginX) * landedRightX + (pose.z - landedOriginZ) * landedRightZ;
          const tgtLat = clamp(curLat, -landedSafeHalfW, landedSafeHalfW);
          const latErr = tgtLat - curLat;
          steer = clamp(
            1.68 * hErr + Math.atan((1.95 * latErr) / Math.max(4.2, absSpd)),
            -1,
            1,
          );
        } else {
          alphaErr = angleDelta(sectorHeading, pose.heading);
          steer = clamp(1.65 * alphaErr, -1, 1);
        }
        const spd = pose.speed ?? 0;
        const stepCorr = getSteeredNitroCorridor(steer);
        const boostCap = getSafeBoostSpeedCapMps(steer, stepCorr);
        const effRayCap =
          allowRayNitro && nitroThreatEligible && stepCorr.viable
            ? boostCap
            : Math.min(speedCapMps, lidarSafeCruiseMps);
        const turnSpeedLimit =
          Math.abs(alphaErr) > 0.55 ? Math.min(effRayCap, Math.max(7.2, Math.sqrt(gripLat * 5.8))) : effRayCap;
        let throttle = 1.0;
        let brake = 0;
        if (spd > turnSpeedLimit + 1.1) {
          throttle = 0;
          brake = clamp((spd - turnSpeedLimit) / 6.0, 0.16, 0.56);
        } else if (spd > turnSpeedLimit + 0.35 && !(allowRayNitro && stepCorr.viable)) {
          throttle = 0.32;
        }
        const nitro =
          allowRayNitro &&
          nitroThreatEligible &&
          brake === 0 &&
          sec.minRayM >= 12.5 &&
          stepCorr.viable &&
          spd <= boostCap
            ? 1
            : 0;
        return makeAction(steer, throttle, brake, 1, nitro);
      };

      if ((nitroThreatEligible || tactical.canBreakoutNitro) && sec.minRayM >= 12.5) {
        specs.push({
          id: `ray-gap:nitro:${relDeg >= 0 ? "+" : ""}${relDeg}deg`,
          family: "ray-gap",
          allowCurbLip: true,
          progressHeading: sectorHeading,
          control: buildRayGapControl(34.0, true),
        });
      }
      specs.push({
        id: `ray-gap:sprint:${relDeg >= 0 ? "+" : ""}${relDeg}deg`,
        family: "ray-gap",
        allowCurbLip: true,
        progressHeading: sectorHeading,
        control: buildRayGapControl(Math.min(34.0, lidarSafeCruiseMps), false),
      });
      specs.push({
        id: `ray-gap:ctrl:${relDeg >= 0 ? "+" : ""}${relDeg}deg`,
        family: "ray-gap",
        allowCurbLip: true,
        progressHeading: sectorHeading,
        control: buildRayGapControl(11.5),
      });

      if (
        worldModel.roads.length > 0 &&
        worldModel.roadCtx.road &&
        Math.abs(angleDelta(sectorHeading, roadHeading)) <= 0.78 &&
        !pointOnRoad({ x: targetX, z: targetZ }, worldModel.roads, -0.35)
      ) {
        const curSafeHalfW = Math.max(0.5, roadHalfW - worldModel.halfW - 0.30);
        const clampedFwd =
          (targetX - centerOriginX) * roadSin + (targetZ - centerOriginZ) * roadCos;
        const clampedLat = clamp(
          (targetX - centerOriginX) * roadRightX + (targetZ - centerOriginZ) * roadRightZ,
          -curSafeHalfW,
          curSafeHalfW,
        );
        const streetTargetX = centerOriginX + roadSin * clampedFwd + roadRightX * clampedLat;
        const streetTargetZ = centerOriginZ + roadCos * clampedFwd + roadRightZ * clampedLat;
        const buildStreetRayGapControl = (speedCapMps) => (pose) => {
          const advM = (pose.x - player.x) * secSin + (pose.z - player.z) * secCos;
          const absSpd = Math.abs(pose.speed ?? 0);
          let steer = 0;
          let alphaErr = 0;
          if (advM < 7.5) {
            const aimX = player.x + secSin * 9.0;
            const aimZ = player.z + secCos * 9.0;
            const aimH = Math.atan2(aimX - pose.x, aimZ - pose.z);
            alphaErr = angleDelta(aimH, pose.heading);
            const L = Math.max(3.6, Math.min(9.0, absSpd * 0.45 + 3.4));
            steer = clamp(Math.atan2(2 * wheelbase * Math.sin(alphaErr), L) / maxSteer, -1, 1);
          } else {
            const dxS = streetTargetX - pose.x;
            const dzS = streetTargetZ - pose.z;
            const distS = Math.hypot(dxS, dzS);
            const hErr = angleDelta(roadHeading, pose.heading);
            alphaErr = distS > 5.0 ? angleDelta(Math.atan2(dxS, dzS), pose.heading) : hErr;
            const curLat = (pose.x - centerOriginX) * roadRightX + (pose.z - centerOriginZ) * roadRightZ;
            const tgtLat = clamp(curLat, -curSafeHalfW, curSafeHalfW);
            const latErr = tgtLat - curLat;
            steer = clamp(
              1.72 * hErr + Math.atan((2.15 * latErr) / Math.max(4.0, absSpd)),
              -1,
              1,
            );
          }
          const spd = pose.speed ?? 0;
          const turnSpeedLimit =
            Math.abs(alphaErr) > 0.50 ? Math.min(speedCapMps, Math.max(7.2, Math.sqrt(gripLat * 5.8))) : speedCapMps;
          let throttle = 1.0;
          let brake = 0;
          if (spd > turnSpeedLimit + 1.5) {
            throttle = 0;
            brake = clamp((spd - turnSpeedLimit) / 7.0, 0.14, 0.52);
          } else if (spd > turnSpeedLimit + 0.4) {
            throttle = 0.35;
          }
          return makeAction(steer, throttle, brake, 1, 0);
        };
        specs.push({
          id: `ray-gap:street:${relDeg >= 0 ? "+" : ""}${relDeg}deg`,
          family: "ray-gap",
          allowCurbLip: true,
          progressHeading: roadHeading,
          control: buildStreetRayGapControl(12.5),
        });
      }
    }
  }

  // 3b. 2-Stage Double-Inflection Chicane Candidates (s-chicane) in v2-full
  if (isV2 && (tactical.effectiveChicane?.active || worldModel.directLaneClearM < 28)) {
    const cpActive = tactical.effectiveChicane?.active ? tactical.effectiveChicane : null;
    const useLockedChicaneAxis = Boolean(
      cpActive && cpActive.tightGate2Margin && worldModel.inInitialSiegePocket,
    );
    const chRoadH = useLockedChicaneAxis ? cpActive.roadHeading : roadHeading;
    const chSin = Math.sin(chRoadH);
    const chCos = Math.cos(chRoadH);
    const chRightX = Math.cos(chRoadH);
    const chRightZ = -Math.sin(chRoadH);
    const chOriginX = useLockedChicaneAxis ? cpActive.centerOriginX : centerOriginX;
    const chOriginZ = useLockedChicaneAxis ? cpActive.centerOriginZ : centerOriginZ;
    const chEgoFwd0 = useLockedChicaneAxis
      ? (player.x - chOriginX) * chSin + (player.z - chOriginZ) * chCos
      : egoFwdOrigin;

    const buildChicaneSpec = (
      id,
      lat1Raw,
      lat2Raw,
      switchStartFwdM,
      transitionSpanM,
      speedCapMps,
      crossGain,
      allowChicaneNitro = false,
    ) => {
      const lat1 = clamp(lat1Raw, -maxLegalHalfLat, maxLegalHalfLat);
      const lat2 = clamp(lat2Raw, -maxLegalHalfLat, maxLegalHalfLat);
      return {
        id,
        family: "s-chicane",
        stage1LatM: lat1,
        stage2LatM: lat2,
        allowCurbLip: true,
        progressHeading: chRoadH,
        control: (pose) => {
          const fwdAlongRoad =
            (pose.x - chOriginX) * chSin +
            (pose.z - chOriginZ) * chCos -
            chEgoFwd0;
          const curRoadLat =
            (pose.x - chOriginX) * chRightX + (pose.z - chOriginZ) * chRightZ;
          const blend = clamp((fwdAlongRoad - switchStartFwdM) / Math.max(2.2, transitionSpanM), 0, 1);
          const smoothBlend = blend * blend * (3 - 2 * blend);
          const targetLat = lat1 + (lat2 - lat1) * smoothBlend;
          const slopeHeadingOffset =
            blend > 0.02 && blend < 0.98
              ? Math.atan2((lat2 - lat1) * 0.80, Math.max(4.8, transitionSpanM + 1.8))
              : 0;
          const desiredHeading = chRoadH + slopeHeadingOffset;
          const latErr = targetLat - curRoadLat;
          const headingErr = angleDelta(desiredHeading, pose.heading);
          const steer = clamp(
            1.85 * headingErr + Math.atan((crossGain * latErr) / Math.max(4.0, Math.abs(pose.speed))),
            -1,
            1,
          );
          const spd = pose.speed ?? 0;
          const stepCorr = getSteeredNitroCorridor(steer);
          const boostCap = getSafeBoostSpeedCapMps(steer, stepCorr);
          const effCap =
            allowChicaneNitro && nitroThreatEligible && stepCorr.viable
              ? boostCap
              : Math.min(speedCapMps, lidarSafeCruiseMps);
          let throttle = 1.0;
          let brake = 0;
          if (spd > effCap + 1.1) {
            throttle = 0;
            brake = clamp((spd - effCap) / 6.0, 0.16, 0.52);
          } else if (spd > effCap + 0.35 && !(allowChicaneNitro && stepCorr.viable)) {
            throttle = 0.32;
          }
          const chicaneNitro =
            allowChicaneNitro &&
            nitroThreatEligible &&
            brake === 0 &&
            stepCorr.viable &&
            spd <= boostCap
              ? 1
              : 0;
          return makeAction(steer, throttle, brake, 1, chicaneNitro);
        },
      };
    };

    const worldSwBase = cpActive
      ? useLockedChicaneAxis
        ? Math.max(4.5, (cpActive.origGate1FwdM ?? cpActive.gate1FwdM) - 2.0)
        : Math.max(4.2, (cpActive.origGate1FwdM ?? cpActive.gate1FwdM) - 2.6)
      : 7.8;
    const activeSwBase = cpActive ? worldSwBase - (cpActive.advM ?? 0) : 7.8;
    const activeSpan = cpActive
      ? Math.max(
          5.2,
          Math.min(
            useLockedChicaneAxis ? 8.6 : 8.8,
            (cpActive.gate2FwdM - cpActive.gate1FwdM) * (useLockedChicaneAxis ? 0.64 : 0.68),
          ),
        )
      : 5.8;

    if (cpActive) {
      const cp = cpActive;
      const span = activeSpan;
      const swBase = activeSwBase;
      if (nitroThreatEligible) {
        specs.push(
          buildChicaneSpec(
            "s-chicane:plan-nitro",
            cp.gate1LatM,
            cp.gate2LatM,
            swBase,
            span,
            26.0,
            3.05,
            true,
          ),
        );
      }
      specs.push(
        buildChicaneSpec(
          "s-chicane:plan-fast",
          cp.gate1LatM,
          cp.gate2LatM,
          swBase,
          span,
          forbidRearRamSlowdown ? Math.max(18.5, (player.speed ?? 0) + 2.0) : 14.6,
          3.05,
          false,
        ),
        buildChicaneSpec(
          "s-chicane:plan-mid",
          cp.gate1LatM,
          cp.gate2LatM,
          swBase + 0.6,
          span,
          forbidRearRamSlowdown ? Math.max(16.0, (player.speed ?? 0) + 0.8) : 12.8,
          3.15,
          false,
        ),
      );
      if (!(forbidRearRamSlowdown && (player.speed ?? 0) > 10.5)) {
        specs.push(
          buildChicaneSpec(
            "s-chicane:plan-controlled",
            cp.gate1LatM,
            cp.gate2LatM,
            swBase - 0.6,
            span,
            10.8,
            3.25,
            false,
          ),
        );
      }
      if (!forbidRearRamSlowdown) {
        specs.push(
          buildChicaneSpec(
            "s-chicane:plan-trailbrake",
            cp.gate1LatM,
            cp.gate2LatM,
            swBase - 0.4,
            span,
            8.8,
            3.35,
            false,
          ),
        );
      }
    }

    for (let di = 0; di < CHICANE_DOUBLETS_M.length; di++) {
      const [g1, g2] = CHICANE_DOUBLETS_M[di];
      if (nitroThreatEligible) {
        specs.push(
          buildChicaneSpec(
            `s-chicane:doublet:nitro:${g1 > 0 ? "+" : ""}${g1.toFixed(1)}->${g2 > 0 ? "+" : ""}${g2.toFixed(1)}`,
            g1,
            g2,
            cpActive ? activeSwBase : 8.2,
            cpActive ? activeSpan : 5.6,
            26.0,
            3.10,
            true,
          ),
        );
      }
      specs.push(
        buildChicaneSpec(
          `s-chicane:doublet:${g1 > 0 ? "+" : ""}${g1.toFixed(1)}->${g2 > 0 ? "+" : ""}${g2.toFixed(1)}`,
          g1,
          g2,
          cpActive ? activeSwBase : 8.2,
          cpActive ? activeSpan : 5.6,
          forbidRearRamSlowdown ? Math.max(18.5, (player.speed ?? 0) + 2.0) : 14.2,
          3.10,
          false,
        ),
      );
      if (tactical.tacticalMode === "CHICANE_WEAVE" && !forbidRearRamSlowdown) {
        specs.push(
          buildChicaneSpec(
            `s-chicane:doublet-slow:${g1 > 0 ? "+" : ""}${g1.toFixed(1)}->${g2 > 0 ? "+" : ""}${g2.toFixed(1)}`,
            g1,
            g2,
            cpActive ? activeSwBase - 0.5 : 7.4,
            cpActive ? activeSpan : 5.4,
            8.8,
            3.25,
            false,
          ),
        );
      }
    }
  }

  // 3c. Timed Slip-Gap / Pincer-Feather Rollouts (slip-timing) in v2-full
  if (
    isV2 &&
    (situation?.slipWindow?.active || worldModel.directLaneClearM < 32 || worldModel.isEncircledPocket)
  ) {
    for (let oi = 0; oi < SLIP_TIMING_OFFSETS_M.length; oi++) {
      const dLat = SLIP_TIMING_OFFSETS_M[oi];
      const targetLat = clamp(
        worldModel.roadCtx.egoRightFromCenterM + dLat,
        -maxLegalHalfLat,
        maxLegalHalfLat,
      );
      specs.push({
        id: `slip-feather:${dLat > 0 ? "+" : ""}${dLat.toFixed(1)}`,
        family: "slip-timing",
        targetRoadCenterLat: targetLat,
        allowCurbLip: true,
        progressHeading: roadHeading,
        control: (pose, step) => {
          const curRoadLat =
            (pose.x - centerOriginX) * roadRightX + (pose.z - centerOriginZ) * roadRightZ;
          const stageLat = step < 6 ? worldModel.roadCtx.egoRightFromCenterM + dLat * 0.55 : targetLat;
          const latErr = clamp(stageLat, -maxLegalHalfLat, maxLegalHalfLat) - curRoadLat;
          const hErr = angleDelta(roadHeading, pose.heading);
          const steer = clamp(
            1.75 * hErr + Math.atan((2.30 * latErr) / Math.max(4.0, Math.abs(pose.speed))),
            -1,
            1,
          );
          if (step < 6 && (pose.speed ?? 0) >= 4.2 && !forbidRearRamSlowdown) {
            return makeAction(steer, 0.20, 0, 1, 0);
          }
          return capCruiseAction(steer, 1.0, 0, pose.speed ?? 0);
        },
      });
      if (nitroThreatEligible) {
        specs.push({
          id: `slip-feather:nitro:${dLat > 0 ? "+" : ""}${dLat.toFixed(1)}`,
          family: "slip-timing",
          targetRoadCenterLat: targetLat,
          allowCurbLip: true,
          progressHeading: roadHeading,
          control: (pose, step) => {
            const curRoadLat =
              (pose.x - centerOriginX) * roadRightX + (pose.z - centerOriginZ) * roadRightZ;
            const stageLat = step < 5 ? worldModel.roadCtx.egoRightFromCenterM + dLat * 0.65 : targetLat;
            const latErr = clamp(stageLat, -maxLegalHalfLat, maxLegalHalfLat) - curRoadLat;
            const hErr = angleDelta(roadHeading, pose.heading);
            const steer = clamp(
              1.75 * hErr + Math.atan((2.35 * latErr) / Math.max(4.0, Math.abs(pose.speed))),
              -1,
              1,
            );
            const spd = pose.speed ?? 0;
            const stepCorr = getSteeredNitroCorridor(steer);
            const boostCap = stepCorr.viable ? getSafeBoostSpeedCapMps(steer, stepCorr) : lidarSafeCruiseMps;
            if (spd > boostCap + 1.0) {
              return makeAction(steer, 0, capBrake(clamp((spd - boostCap) / 5.2, 0.18, 0.60)), 1, 0);
            }
            if (spd > boostCap + 0.25 && !stepCorr.viable) {
              return makeAction(steer, 0.28, 0, 1, 0);
            }
            const useN = stepCorr.viable && spd <= boostCap ? 1 : 0;
            return makeAction(steer, 1.0, 0, 1, useN);
          },
        });
      }

      if (
        !forbidRearRamSlowdown &&
        (player.speed ?? 0) >= 6.0 &&
        (situation?.slipWindow?.active || worldModel.frontClearM < 19) &&
        (situation?.threatTtc?.rearClosingTtcS == null || situation.threatTtc.rearClosingTtcS > 2.8)
      ) {
        specs.push({
          id: `slip-tap:${dLat > 0 ? "+" : ""}${dLat.toFixed(1)}`,
          family: "slip-timing",
          targetRoadCenterLat: targetLat,
          allowCurbLip: true,
          progressHeading: roadHeading,
          control: (pose, step) => {
            const curRoadLat =
              (pose.x - centerOriginX) * roadRightX + (pose.z - centerOriginZ) * roadRightZ;
            const stageLat = step < 6 ? worldModel.roadCtx.egoRightFromCenterM + dLat * 0.45 : targetLat;
            const latErr = clamp(stageLat, -maxLegalHalfLat, maxLegalHalfLat) - curRoadLat;
            const hErr = angleDelta(roadHeading, pose.heading);
            const steer = clamp(
              1.75 * hErr + Math.atan((2.20 * latErr) / Math.max(4.0, Math.abs(pose.speed))),
              -1,
              1,
            );
            if (step < 6) {
              return makeAction(steer, 0, 0.30, 1, 0);
            }
            return makeAction(steer, 1.0, 0, 1, 0);
          },
        });
      }
    }
  }

  // 3d. Brake-Turn-Then-Punch Chicane Candidates (only at moderate speed when no fast rear rammer is closing!)
  if (
    isV2 &&
    !forbidRearRamSlowdown &&
    tactical.tacticalMode === "CHICANE_WEAVE" &&
    (player.speed ?? 0) > 5.0 &&
    (player.speed ?? 0) <= 11.5 &&
    tactical.effectiveChicane?.active &&
    (situation?.threatTtc?.rearClosingTtcS === null || situation.threatTtc.rearClosingTtcS > 3.2)
  ) {
    for (const turnLat of [-3.8, -2.5, 2.5, 3.8]) {
      const targetLat = clamp(
        worldModel.roadCtx.egoRightFromCenterM + turnLat,
        -maxLegalHalfLat,
        maxLegalHalfLat,
      );
      specs.push({
        id: `chicane-brake-turn:${turnLat > 0 ? "+" : ""}${turnLat.toFixed(1)}`,
        family: "s-chicane",
        targetRoadCenterLat: targetLat,
        allowCurbLip: true,
        progressHeading: roadHeading,
        control: (pose, step) => {
          const curRoadLat =
            (pose.x - centerOriginX) * roadRightX + (pose.z - centerOriginZ) * roadRightZ;
          const latErr = targetLat - curRoadLat;
          const hErr = angleDelta(roadHeading, pose.heading);
          const steer = clamp(
            1.75 * hErr + Math.atan((3.10 * latErr) / Math.max(3.8, Math.abs(pose.speed))),
            -1,
            1,
          );
          if (step < 7 && (pose.speed ?? 0) > 5.2) {
            return makeAction(steer, 0, 0.72, 1, 0);
          }
          return makeAction(steer, 1.0, 0, 1, 0);
        },
      });
    }
  }

  // 4. Cross-Road Turn Candidates (intersecting roads within 28m ahead + rearCrossBranches during turnaround + A* route guide)
  const buildCrossTurnControl = (br, allowReverseStop = false, allowTurnNitro = false) => (pose) => {
    if (allowReverseStop && (pose.speed ?? 0) < -0.08) {
      const toTargetDist0 = Math.hypot(br.targetX - pose.x, br.targetZ - pose.z);
      const aimH0 = toTargetDist0 > 4.5 ? Math.atan2(br.targetX - pose.x, br.targetZ - pose.z) : br.branchHeading;
      const fwdSt0 = clamp(angleDelta(aimH0, pose.heading) / (maxSteer * 0.72), -1, 1);
      return makeAction(clamp(-fwdSt0, -1, 1), 0, 0.90, 1, 0);
    }
    const dxHit = br.hitX - pose.x;
    const dzHit = br.hitZ - pose.z;
    const fwdToHit = dxHit * Math.sin(roadHeading) + dzHit * Math.cos(roadHeading);
    const fwdAlongRoad =
      (pose.x - centerOriginX) * roadSin +
      (pose.z - centerOriginZ) * roadCos -
      egoFwdOrigin;
    if (!allowReverseStop && fwdToHit > 7.5) {
      const curRoadLat = (pose.x - centerOriginX) * roadRightX + (pose.z - centerOriginZ) * roadRightZ;
      const useGate1Prep =
        isV2 &&
        tactical.effectiveChicane?.active &&
        tactical.effectiveChicane.gate1FwdM > 2.5 &&
        fwdAlongRoad < tactical.effectiveChicane.gate1FwdM;
      const prepLat = useGate1Prep
        ? clamp(tactical.effectiveChicane.gate1LatM, -maxLegalHalfLat, maxLegalHalfLat)
        : clamp(-br.turnSign * 1.8, -maxLegalHalfLat, maxLegalHalfLat);
      const latErr = prepLat - curRoadLat;
      const hErr = angleDelta(roadHeading, pose.heading);
      const prepSteer = clamp(1.65 * hErr + Math.atan((2.1 * latErr) / Math.max(4.0, Math.abs(pose.speed))), -1, 1);
      const prepCorr = allowTurnNitro ? getSteeredNitroCorridor(prepSteer) : null;
      const usePrepNitro =
        allowTurnNitro &&
        nitroThreatEligible &&
        fwdToHit >= 13.5 &&
        prepCorr.viable &&
        (pose.speed ?? 0) <= prepCorr.maxSafeBoostSpeedMps
          ? 1
          : 0;
      return makeAction(prepSteer, 1.0, 0, 1, usePrepNitro);
    }
    const turnRadiusM = Math.max(6.5, (worldModel.roadCtx.roadWidthM + br.widthM) * 0.45);
    const apexSpeedMps = Math.max(8.5, Math.sqrt(gripLat * turnRadiusM));
    const toTargetDist = Math.hypot(br.targetX - pose.x, br.targetZ - pose.z);
    const aimHeading =
      toTargetDist > 4.5
        ? Math.atan2(br.targetX - pose.x, br.targetZ - pose.z)
        : br.branchHeading;
    const err = angleDelta(aimHeading, pose.heading);
    const lookahead = Math.max(4.2, Math.min(11.0, Math.abs(pose.speed) * 0.6 + 3.2));
    const steer = clamp(Math.atan2(2 * wheelbase * Math.sin(err), lookahead) / maxSteer, -1, 1);
    const spd = pose.speed ?? 0;
    if (Math.abs(err) > 0.35 && spd > apexSpeedMps + 1.8) {
      return makeAction(steer, 0, clamp((spd - apexSpeedMps) / 7.0, 0.15, 0.65), 1, 0);
    }
    const throttle = Math.abs(err) > 0.45 && spd > apexSpeedMps - 0.5 ? 0.55 : 1.0;
    const turnCorr = allowTurnNitro && throttle >= 0.85 ? getSteeredNitroCorridor(steer) : null;
    const useTurnNitro =
      allowTurnNitro &&
      nitroThreatEligible &&
      Math.abs(err) <= 0.38 &&
      throttle >= 0.85 &&
      turnCorr?.viable &&
      spd <= turnCorr.maxSafeBoostSpeedMps
        ? 1
        : 0;
    return makeAction(steer, throttle, 0, 1, useTurnNitro);
  };

  const seenCrossBranchKeys = new Set();
  for (let bi = 0; bi < Math.min(4, worldModel.crossBranches.length); bi++) {
    const br = worldModel.crossBranches[bi];
    const brKey = `${br.roadId}:${br.turnSign > 0 ? "L" : "R"}`;
    seenCrossBranchKeys.add(brKey);
    specs.push({
      id: `cross-turn:${brKey}`,
      family: "cross-turn",
      branch: br,
      allowCurbLip: true,
      progressHeading: br.branchHeading,
      control: buildCrossTurnControl(br, false, false),
    });
    if (nitroThreatEligible) {
      specs.push({
        id: `cross-turn:nitro:${brKey}`,
        family: "cross-turn",
        branch: br,
        allowCurbLip: true,
        progressHeading: br.branchHeading,
        control: buildCrossTurnControl(br, false, true),
      });
    }
  }

  if (
    isV2 &&
    Array.isArray(worldModel.rearCrossBranches) &&
    (state.sealedTrap || state.jTurnCommit?.fromSealedBarricade || situation?.forwardCorridorSealed)
  ) {
    const trapRefH = state.sealedTrap?.sealedHeading ?? state.jTurnCommit?.sealedHeading ?? roadHeading;
    const turnedFromSealed = Math.abs(angleDelta(player.heading ?? 0, trapRefH));
    if (turnedFromSealed >= 0.70) {
      for (let bi = 0; bi < Math.min(4, worldModel.rearCrossBranches.length); bi++) {
        const rb = worldModel.rearCrossBranches[bi];
        if (rb.armSealed) continue;
        if ((rb.sectorMinRayM < 8.5 && (rb.armPassableM ?? 0) < 22) || rb.openDistanceM < 20) continue;
        const rbKey = `${rb.roadId}:${rb.turnSign > 0 ? "L" : "R"}`;
        if (seenCrossBranchKeys.has(rbKey)) continue;
        seenCrossBranchKeys.add(rbKey);
        specs.push({
          id: `cross-turn:rear:${rbKey}`,
          family: "cross-turn",
          branch: rb,
          allowCurbLip: true,
          progressHeading: rb.branchHeading,
          control: buildCrossTurnControl(rb, true),
        });
      }
    }
  }

  if (options.routeAction && tactical.tacticalMode !== "OPEN_SPRINT") {
    const rAct = makeAction(
      options.routeAction.steer,
      options.routeAction.throttle,
      options.routeAction.brake,
      1,
      0,
    );
    specs.push({
      id: "route-guide",
      family: "route",
      allowCurbLip: false,
      progressHeading: options.routeTargetHeading ?? roadHeading,
      control: (pose, step) => (step < 8 ? rAct : makeAction(rAct.steer * 0.55, Math.max(0.7, rAct.throttle), 0, 1, 0)),
    });
  }

  // 5. Reverse J-Turn & 3-Point Forward Whip-Turn Candidates (v2-full)
  if (isV2) {
    const sealedTrap = state.sealedTrap;
    if (rearClosingForbidsReverse && !sealedTrap && state.jTurnCommit && (player.speed ?? 0) >= -0.15) {
      state.jTurnCommit = null;
    }
    const rearPushedSlow =
      !sealedTrap &&
      (player.speed ?? 0) < 1.8 &&
      worldModel.rearClearM < worldModel.halfL + 1.2 &&
      worldModel.bestRearSectorM < worldModel.halfL + 2.2;
    const allowV2JTurn =
      Boolean(sealedTrap) ||
      (!rearClosingForbidsReverse &&
        ((player.speed ?? 0) > -0.85 || Boolean(state.jTurnCommit)) &&
        ((Boolean(state.jTurnCommit) && !rearPushedSlow) ||
          (!rearPushedSlow &&
            worldModel.bestRearSectorM >= 3.6 &&
            (obsWorld.tick >= state.jTurnCooldownUntilTick ||
              (state.stalledScans >= 2 && worldModel.frontClearM < 4.5 && worldModel.bestRearSectorM >= 4.8)) &&
            (Boolean(situation?.forwardCorridorSealed) ||
              tactical.tacticalMode === "ENCIRCLEMENT_BREAKOUT" ||
              (worldModel.frontClearM < 9.5 && Math.abs(player.speed ?? 0) < 5.0)))));

    if (allowV2JTurn) {
      const trapHeading = sealedTrap?.sealedHeading ?? roadHeading;
      const turnedFromTrapRad = Math.abs(angleDelta(player.heading ?? 0, trapHeading));
      const tightTurnMaxSpeed = Math.max(5.2, Math.sqrt(gripLat * 4.6));

      const resolveJTurnExitHeading = (revSteer) => {
        if (Array.isArray(worldModel.rearCrossBranches) && Math.abs(revSteer) > 0.2) {
          const desiredTurnSign = -Math.sign(revSteer);
          for (let bi = 0; bi < worldModel.rearCrossBranches.length; bi++) {
            const rb = worldModel.rearCrossBranches[bi];
            if (rb.armSealed) continue;
            const rbOpen = rb.sectorMinRayM >= 8.5 || ((rb.armPassableM ?? 0) >= 22 && (rb.sectorMaxRayM ?? 0) >= 13.5);
            if (rbOpen && Math.abs(angleDelta(rb.branchHeading, trapHeading)) > 0.45) {
              if (Math.sign(angleDelta(rb.branchHeading, trapHeading)) === desiredTurnSign) {
                return rb.branchHeading;
              }
            }
          }
        }
        return (
          sealedTrap?.exitHeading ??
          tactical.escapeHeading ??
          situation?.jTurnExitHeading ??
          sealedTrap?.oppositeHeading ??
          situation?.oppositeRoadHeading ??
          worldModel.widestSectorHeading
        );
      };

      // Phase 3 Forward Whip-Turn / Tight-Grip U-Turn Escape Candidates
      const rearWaveClose =
        worldModel.rearClearM < 6.5 ||
        (situation?.threatTtc?.rearClosingTtcS !== null &&
          situation?.threatTtc?.rearClosingTtcS !== undefined &&
          situation.threatTtc.rearClosingTtcS < 1.8);
      if (
        (sealedTrap || state.jTurnCommit) &&
        ((sealedTrap?.hasReversed && turnedFromTrapRad >= 0.42) ||
          (turnedFromTrapRad >= 0.48 && rearWaveClose) ||
          turnedFromTrapRad >= 0.70 ||
          worldModel.bestRearSectorM < 3.2)
      ) {
        const uTurnHeadings = [];
        const oppH = sealedTrap?.oppositeHeading ?? Math.atan2(-Math.sin(trapHeading), -Math.cos(trapHeading));
        if (sealedTrap?.exitHeading !== undefined && Math.abs(angleDelta(sealedTrap.exitHeading, oppH)) > 0.18) {
          uTurnHeadings.push({
            id: "trap-exit",
            heading: sealedTrap.exitHeading,
            targetX: sealedTrap.branchTargetX ?? null,
            targetZ: sealedTrap.branchTargetZ ?? null,
          });
        }
        uTurnHeadings.push({ id: "opposite", heading: oppH, targetX: null, targetZ: null });
        if (Array.isArray(worldModel.rearCrossBranches)) {
          for (let bi = 0; bi < Math.min(3, worldModel.rearCrossBranches.length); bi++) {
            const rb = worldModel.rearCrossBranches[bi];
            if (rb.armSealed) continue;
            if (rb.sectorMinRayM < 8.0 && (rb.armPassableM ?? 0) < 22) continue;
            if (Math.abs(angleDelta(rb.branchHeading, trapHeading)) < 0.45) continue;
            uTurnHeadings.push({
              id: rb.roadId,
              heading: rb.branchHeading,
              targetX: rb.targetX,
              targetZ: rb.targetZ,
            });
          }
        }
        const egoPushedOffUturn = worldModel.roads.length > 0 && !pointOnRoad(player, worldModel.roads, -1.05);
        for (let ui = 0; ui < uTurnHeadings.length; ui++) {
          const ut = uTurnHeadings[ui];
          const utRightX = Math.cos(ut.heading);
          const utRightZ = -Math.sin(ut.heading);
          const utSafeHalfW = Math.max(0.5, roadHalfW - worldModel.halfW - 0.30);
          // True stunt J-turn kinematics: while still rolling backward (pose.speed < -0.08), hold opposite steer + brake=1
          // so yaw continues in the SAME direction while stopping, then whip full forward steer once speed >= -0.08!
          specs.push({
            id: `u-turn-escape:${ut.id}:grip`,
            family: "u-turn-escape",
            allowCurbLip: true,
            progressHeading: ut.heading,
            control: (pose) => {
              const aimH =
                ut.targetX !== null && Math.hypot(ut.targetX - pose.x, ut.targetZ - pose.z) > 6.5
                  ? Math.atan2(ut.targetX - pose.x, ut.targetZ - pose.z)
                  : ut.heading;
              const hErr = angleDelta(aimH, pose.heading);
              const absErr = Math.abs(hErr);
              let latPull = 0;
              if (egoPushedOffUturn && ut.targetX === null && absErr < 0.85) {
                const curUtLat = (pose.x - centerOriginX) * utRightX + (pose.z - centerOriginZ) * utRightZ;
                if (Math.abs(curUtLat) > utSafeHalfW) {
                  const latErr = clamp(curUtLat, -utSafeHalfW, utSafeHalfW) - curUtLat;
                  latPull = Math.atan((1.85 * latErr) / Math.max(3.5, Math.abs(pose.speed ?? 0)));
                }
              }
              const wheelNorm = (pose.steer ?? 0) / Math.max(0.35, maxSteer);
              const rawSteer = hErr / (maxSteer * 0.72) + latPull - (absErr < 0.42 ? 0.34 * wheelNorm : 0);
              const fwdSteer = clamp(rawSteer, -1, 1);
              const stopRevBrake = player.vehicleModel === "king-long-microbus" ? 0.88 : 0.72;
              if ((pose.speed ?? 0) < -0.08) {
                const preUnwindSteer =
                  (pose.speed ?? 0) >= -1.35
                    ? clamp(hErr / (maxSteer * 0.65), -1, 1)
                    : clamp(-fwdSteer, -1, 1);
                return makeAction(preUnwindSteer, 0, stopRevBrake, 1, 0);
              }
              if (absErr > 0.48 && (pose.speed ?? 0) > tightTurnMaxSpeed) {
                return makeAction(fwdSteer, 0.18, 0, 1, 0);
              }
              const canBoost =
                !worldModel.onAsphaltPedCaution &&
                !tactical.nitroSuppressedByCivilian &&
                absErr <= 0.30 &&
                Math.abs(fwdSteer) <= 0.32 &&
                (player.nitroCharge ?? 1) >= NITRO_SPEC.minEngageCharge;
              return makeAction(fwdSteer, 1.0, 0, 1, canBoost ? 1 : 0);
            },
          });
          specs.push({
            id: `u-turn-escape:${ut.id}:power`,
            family: "u-turn-escape",
            allowCurbLip: true,
            progressHeading: ut.heading,
            control: (pose) => {
              const aimH =
                ut.targetX !== null && Math.hypot(ut.targetX - pose.x, ut.targetZ - pose.z) > 6.5
                  ? Math.atan2(ut.targetX - pose.x, ut.targetZ - pose.z)
                  : ut.heading;
              const hErr = angleDelta(aimH, pose.heading);
              const absErr = Math.abs(hErr);
              let latPull = 0;
              if (egoPushedOffUturn && ut.targetX === null && absErr < 0.85) {
                const curUtLat = (pose.x - centerOriginX) * utRightX + (pose.z - centerOriginZ) * utRightZ;
                if (Math.abs(curUtLat) > utSafeHalfW) {
                  const latErr = clamp(curUtLat, -utSafeHalfW, utSafeHalfW) - curUtLat;
                  latPull = Math.atan((1.85 * latErr) / Math.max(3.5, Math.abs(pose.speed ?? 0)));
                }
              }
              const wheelNorm = (pose.steer ?? 0) / Math.max(0.35, maxSteer);
              const fwdSteer = clamp(
                hErr / (maxSteer * 0.78) + latPull - (absErr < 0.42 ? 0.34 * wheelNorm : 0),
                -1,
                1,
              );
              const stopRevBrake = player.vehicleModel === "king-long-microbus" ? 0.88 : 0.72;
              if ((pose.speed ?? 0) < -0.08) {
                const preUnwindSteer =
                  (pose.speed ?? 0) >= -1.35
                    ? clamp(hErr / (maxSteer * 0.65), -1, 1)
                    : clamp(-fwdSteer, -1, 1);
                return makeAction(preUnwindSteer, 0, stopRevBrake, 1, 0);
              }
              const canBoost =
                !worldModel.onAsphaltPedCaution &&
                !tactical.nitroSuppressedByCivilian &&
                absErr <= 0.28 &&
                Math.abs(fwdSteer) <= 0.30 &&
                (player.nitroCharge ?? 1) >= NITRO_SPEC.minEngageCharge;
              return makeAction(fwdSteer, 1.0, 0, 1, canBoost ? 1 : 0);
            },
          });
        }
      }

      // Phase 1 & 2 Curb-Offset Brake-to-Reverse J-Turn:
      // Pulls laterally out of the center rammer lane + pre-rotates 25-35 deg WHILE braking to 0,
      // reverses briefly (0.55-0.80s, -2.2 m/s, zero rear-rammer collision!) to pass 65 deg, then whips forward!
      const allowForwardDecelToJTurn =
        (player.speed ?? 0) > 2.2 && state.stalledScans < 2;
      for (const revSign of [-1, 1]) {
        const exitHeading = resolveJTurnExitHeading(revSign);
        const brakeHookSteer = clamp(-revSign * 0.92, -1, 1);
        if (allowForwardDecelToJTurn) {
          specs.push({
            id: `curb-offset-jturn:brake:${revSign > 0 ? "+" : "-"}`,
            family: "reverse-j-turn",
            revSteer: revSign,
            allowCurbLip: true,
            progressHeading: exitHeading,
            control: (pose, step) => {
              if ((pose.speed ?? 0) > 0.08) {
                return makeAction(brakeHookSteer, 0, 0.88, 1, 0);
              }
              const hErr = angleDelta(exitHeading, pose.heading);
              const turnedNow = Math.abs(angleDelta(pose.heading, trapHeading));
              if (step < 22 && Math.abs(hErr) > 0.35 && turnedNow < 1.15) {
                if ((pose.speed ?? 0) < -2.15) return makeAction(revSign, 0, 0.45, -1, 0);
                return makeAction(revSign, 1.0, 0, -1, 0);
              }
              const fwdSteer = clamp(hErr / (maxSteer * 0.72), -1, 1);
              if ((pose.speed ?? 0) < -0.08) return makeAction(revSign, 0, 1.0, 1, 0);
              if (Math.abs(hErr) > 0.45 && (pose.speed ?? 0) > tightTurnMaxSpeed) {
                return makeAction(fwdSteer, 0.18, 0, 1, 0);
              }
              return makeAction(fwdSteer, 1.0, 0, 1, 0);
            },
          });
        } else if ((player.speed ?? 0) <= 1.6 && turnedFromTrapRad < 1.55) {
          for (const maxTurnRad of [0.78, 1.15]) {
            if (turnedFromTrapRad >= maxTurnRad - 0.18) continue;
            if (Math.abs(angleDelta(exitHeading, player.heading ?? 0)) <= 0.42) continue;
            specs.push({
              id: `curb-offset-jturn:rev:${revSign > 0 ? "+" : "-"}:${maxTurnRad.toFixed(2)}`,
              family: "reverse-j-turn",
              revSteer: revSign,
              allowCurbLip: true,
              progressHeading: exitHeading,
              control: (pose, step) => {
                const hErr = angleDelta(exitHeading, pose.heading);
                const turnedNow = Math.abs(angleDelta(pose.heading, trapHeading));
                if (step < 14 && Math.abs(hErr) > 0.34 && turnedNow < maxTurnRad) {
                  if ((pose.speed ?? 0) < -2.15) return makeAction(revSign, 0, 0.45, -1, 0);
                  return makeAction(revSign, 1.0, 0, -1, 0);
                }
                const fwdSteer = clamp(hErr / (maxSteer * 0.72), -1, 1);
                if ((pose.speed ?? 0) < -0.08) return makeAction(revSign, 0, 1.0, 1, 0);
                if (Math.abs(hErr) > 0.45 && (pose.speed ?? 0) > tightTurnMaxSpeed) {
                  return makeAction(fwdSteer, 0.18, 0, 1, 0);
                }
                return makeAction(fwdSteer, 1.0, 0, 1, 0);
              },
            });
          }
        }
      }

      // Phase 2b Controlled-speed general reverse-arc (-2.15 m/s shield-friendly cap)
      if ((player.speed ?? 0) <= 1.6 && turnedFromTrapRad < 1.65) {
        for (const revSteer of REVERSE_J_TURN_STEERS_V2) {
          const exitHeading = resolveJTurnExitHeading(revSteer);
          if (Math.abs(angleDelta(exitHeading, player.heading ?? 0)) <= 0.42) continue;
          for (const revSteps of [8, 15]) {
            specs.push({
              id: `reverse-j-turn:${revSteer.toFixed(2)}:${revSteps}`,
              family: "reverse-j-turn",
              revSteer,
              allowCurbLip: true,
              progressHeading: exitHeading,
              control: (pose, step) => {
                const hErr = angleDelta(exitHeading, pose.heading);
                if (step < revSteps && Math.abs(hErr) > 0.32) {
                  if ((pose.speed ?? 0) < -2.15) {
                    return makeAction(revSteer, 0, 0.45, -1, 0);
                  }
                  return makeAction(revSteer, 1.0, 0, -1, 0);
                }
                const absErr = Math.abs(hErr);
                const fwdSteer = clamp(hErr / (maxSteer * 0.72), -1, 1);
                if ((pose.speed ?? 0) < -0.08) {
                  return makeAction(revSteer, 0, 1.0, 1, 0);
                }
                if (absErr > 0.45 && (pose.speed ?? 0) > tightTurnMaxSpeed) {
                  return makeAction(fwdSteer, 0.18, 0, 1, 0);
                }
                const canBoostOut =
                  !worldModel.onAsphaltPedCaution &&
                  absErr <= 0.22 &&
                  Math.abs(fwdSteer) <= 0.22 &&
                  (player.nitroCharge ?? 1) >= NITRO_SPEC.minEngageCharge;
                return makeAction(fwdSteer, 1.0, 0, 1, canBoostOut ? 1 : 0);
              },
            });
          }
        }
      }

      // Phase 1 Smooth Brake-to-Reverse-Arc-to-Forward-Sprint candidates whenever forward speed > 2.2 m/s
      if (allowForwardDecelToJTurn) {
        for (const revSteer of REVERSE_J_TURN_STEERS_V2) {
          const exitHeading = resolveJTurnExitHeading(revSteer);
          const prepBrakeSteer = clamp(-revSteer * 0.28, -0.32, 0.32);
          specs.push({
            id: `reverse-brake-pivot:${revSteer.toFixed(2)}`,
            family: "reverse-j-turn",
            revSteer,
            allowCurbLip: true,
            progressHeading: exitHeading,
            control: (pose, step) => {
              if ((pose.speed ?? 0) > 0.08) {
                return makeAction(step === 0 ? prepBrakeSteer : 0, 0, 1.0, 1, 0);
              }
              const hErr = angleDelta(exitHeading, pose.heading);
              if (step < 26 && Math.abs(hErr) > 0.32) {
                return makeAction(revSteer, 1.0, 0, -1, 0);
              }
              return makeAction(clamp(hErr / (maxSteer * 0.75), -1, 1), 1.0, 0, 1, 0);
            },
          });
        }
      }
    }
  } else if (Math.abs(player.speed ?? 0) < 7.5 || state.jTurnCommit) {
    const reverseSteps = Math.round(0.8 / ROLLOUT_DT); // 16 steps = 0.80s
    for (const revSteer of REVERSE_J_TURN_STEERS_V1) {
      specs.push({
        id: `reverse-j-turn:${revSteer.toFixed(1)}`,
        family: "reverse-j-turn",
        allowCurbLip: true,
        progressHeading: worldModel.widestSectorHeading,
        control: (pose, step) => {
          if (step < reverseSteps) {
            const effRevSteer = (pose.speed ?? 0) > 1.8 ? 0 : revSteer;
            return makeAction(effRevSteer, 1.0, 0, -1, 0);
          }
          const hErr = angleDelta(worldModel.widestSectorHeading, pose.heading);
          const fwdSteer = clamp(hErr / maxSteer, -1, 1);
          const canBoostOut =
            !worldModel.onAsphaltPedCaution &&
            Math.abs(fwdSteer) <= 0.25 &&
            (player.nitroCharge ?? 1) >= NITRO_SPEC.minEngageCharge;
          return makeAction(fwdSteer, 1.0, 0, 1, canBoostOut ? 1 : 0);
        },
      });
    }
    if ((player.speed ?? 0) > 0.15) {
      for (const revSteer of [-0.8, 0, 0.8]) {
        specs.push({
          id: `reverse-brake-pivot:${revSteer.toFixed(1)}`,
          family: "reverse-j-turn",
          allowCurbLip: true,
          progressHeading: worldModel.widestSectorHeading,
          control: (pose, step) => {
            if ((pose.speed ?? 0) > 0.08) {
              return makeAction(0, 0, 1.0, -1, 0);
            }
            if (step < 20) {
              return makeAction(revSteer, 1.0, 0, -1, 0);
            }
            const hErr = angleDelta(worldModel.widestSectorHeading, pose.heading);
            return makeAction(clamp(hErr / maxSteer, -1, 1), 1.0, 0, 1, 0);
          },
        });
      }
    }
  }

  const rawEvaluated = [];
  // Choose distinct first controls before the expensive plant simulation. Keep a representative
  // for each escape family and each side; do not exhaust dozens of nearly identical drive pedals.
  const complicated = Boolean(
    situation?.forwardCorridorSealed ||
    tactical.tacticalMode === "ENCIRCLEMENT_BREAKOUT" ||
    state.jTurnCommit ||
    (worldModel.inInitialSiegePocket && Math.abs(player.speed ?? 0) < 5.5),
  );
  const previewSteps = complicated ? 20 : 14;
  let candidates = specs;
  if (isV2 && specs.length > 10) {
    const buckets = new Map();
    const nearBlocker = Math.min(worldModel.frontClearM, worldModel.directLaneClearM) < 25;
    const recommendedSteer = options.nominalSteer ?? cleanPpo.steer;
    for (const spec of specs) {
      const first = spec.control(player, 0, ROLLOUT_DT);
      const drive = first.brake === 0 && first.throttle >= 0.48;
      const boost = (first.nitro ?? 0) >= 0.5;
      const side = Math.abs(first.steer) < 0.09 ? 0 : Math.sign(first.steer);
      let priority = drive ? 5 : 0;
      if (first.gear === -1) priority += complicated ? 5 : -9;
      if (boost && nitroThreatEligible) priority += 6;
      if (spec.isPurePpo) priority += 19;
      if (spec.family === "interceptor-sidestep") priority += 25;
      if (spec.family === "route" || spec.family === "open-sprint") priority += nearBlocker ? 1 : 8;
      if (spec.family === "labyrinth-chain" || spec.family === "s-chicane") priority += tactical.effectiveChicane?.active ? 9 : 3;
      if (spec.family === "cross-turn" && (nearBlocker || tactical.tacticalMode === "LOS_EVASIVE_TURN")) priority += 5;
      if (spec.family === "ray-gap" && nearBlocker) priority += 6;
      if (spec.family === "model-weave") priority += 2;
      if (spec.targetRoadCenterLat !== undefined && Number.isFinite(worldModel.bestGapOffsetM)) {
        const lat = spec.targetRoadCenterLat - worldModel.roadCtx.egoRightFromCenterM;
        priority -= Math.min(4, Math.abs(lat - worldModel.bestGapOffsetM) * 0.8);
      }
      priority -= Math.abs(first.steer - recommendedSteer) * (nearBlocker ? 2 : 5);
      const key = `${spec.family}:${first.gear}:${side}:${boost ? 1 : 0}:${drive ? 1 : 0}`;
      const ranked = { spec, priority };
      const previous = buckets.get(key);
      if (!previous || priority > previous.priority) buckets.set(key, ranked);
    }
    const ranked = [...buckets.values()].sort((a, b) => b.priority - a.priority);
    candidates = ranked.slice(0, complicated ? 12 : headOn ? 9 : nearBlocker ? 8 : 6).map(row => row.spec);
  }
  for (let cIdx = 0; cIdx < candidates.length; cIdx++) {
    const spec = candidates[cIdx];
    const steps = spec.family === "reverse-j-turn" || spec.family === "u-turn-escape"
      ? ROLLOUT_STEPS
      : (cIdx < 6 ? previewSteps : Math.min(previewSteps, 14));
    const res = evaluateRolloutCandidate(obsWorld, worldModel, tactical, cleanPpo, state, spec, situation, steps);
    if (res) rawEvaluated.push(res);
  }
  rawEvaluated.sort((a, b) => b.score - a.score);

  const playerPushedPastCurbLip = Boolean(
    worldModel.roads.length > 0 && !pointOnRoad(player, worldModel.roads, -1.05),
  );
  const poseStalled = isV2 && Boolean(worldModel.poseStalled);
  const atRecoverySpeed = threshold => Math.abs(player.speed ?? 0) < threshold || poseStalled;
  const startPlayerOffRoadM = playerPushedPastCurbLip ? offRoadDistanceM(player, worldModel.roads) : 0;
  const inwardRoadHeading = playerPushedPastCurbLip ? curbRecoveryHeading(player, worldModel.roads) : null;
  const recoveryTurnGain = pose => inwardRoadHeading === null ? 0 :
    Math.abs(angleDelta(inwardRoadHeading, player.heading)) - Math.abs(angleDelta(inwardRoadHeading, pose.heading));
  const actionKeepsOrRecoversRoad = (candAction) => {
    if (!candAction || worldModel.roads.length === 0 || !playerPushedPastCurbLip) return true;
    let pose = initRolloutPoseScratch(player, _rollPoseA, _rollPoseB);
    let altBuf = _rollPoseB;
    let recovered = false;
    let prevOffM = startPlayerOffRoadM;
    for (let step = 0; step < 18; step++) {
      const nextPose = stepKinematicRolloutPose(pose, altBuf, candAction);
      altBuf = pose === nextPose ? altBuf : pose;
      pose = nextPose;
      const sup = checkPoseSupport(pose, worldModel.roads, worldModel.effectiveCurb, true);
      if (sup.supported) {
        recovered = true;
        break;
      }
      const curOffM = offRoadDistanceM(pose, worldModel.roads);
      if (curOffM > startPlayerOffRoadM + 0.95) return false;
      prevOffM = curOffM;
    }
    if (!recovered && (candAction.throttle ?? 0) > 0 && prevOffM >= startPlayerOffRoadM - 0.02 && recoveryTurnGain(pose) < 0.06) {
      return false;
    }
    return true;
  };

  const isStepBoxClearOfPedAndCiv = (candAction, horizonS = 0.45, relaxRoadForUnpin = false, extraCivGapM = 0) => {
    if (!candAction) return false;
    const steps = Math.max(1, Math.round(horizonS / ROLLOUT_DT));
    let pose = initRolloutPoseScratch(player, _rollPoseA, _rollPoseB);
    let altBuf = _rollPoseB;
    const startSupported =
      checkPoseSupport(player, worldModel.roads, worldModel.effectiveCurb, true).supported ||
      (relaxRoadForUnpin && worldModel.roads.length > 0 && pointOnRoad(player, worldModel.roads, -1.65));
    const startStepOffM = !startSupported && worldModel.roads.length > 0 ? offRoadDistanceM(player, worldModel.roads) : 0;
    let recoveredSupport = startSupported;
    let turnedStepIn = false;
    let prevOffM = startStepOffM;
    const vehicleBoxes = isV2 ? situation?.vehicleBoxes : null;
    const { halfW, halfL, roads, drivingRoads, effectiveCurb, nearStatics, fusedTracks, rayObstacles, cvPedestrianZones } =
      worldModel;
    const egoSpan = halfW + halfL + 0.5;

    for (let step = 0; step < steps; step++) {
      const t = (step + 1) * ROLLOUT_DT;
      const nextPose = stepKinematicRolloutPose(pose, altBuf, candAction);
      altBuf = pose === nextPose ? altBuf : pose;
      pose = nextPose;

      const sup = checkPoseSupport(pose, roads, effectiveCurb, true);
      const unpinSup = sup.supported || (relaxRoadForUnpin && roads.length > 0 && pointOnRoad(pose, roads, -1.65));
      if (unpinSup) {
        recoveredSupport = true;
        prevOffM = 0;
      } else if (recoveredSupport) {
        return false;
      } else {
        const curOffM = offRoadDistanceM(pose, roads);
        if (curOffM > startStepOffM + (relaxRoadForUnpin ? 0.95 : 0.42)) return false;
        if (!relaxRoadForUnpin) {
          if (curOffM < prevOffM - 0.01) turnedStepIn = true;
          if (turnedStepIn && curOffM > prevOffM + 1e-4) return false;
        }
        prevOffM = curOffM;
      }
      const poseOnDrivingAsphalt =
        (sup.onAsphalt && (!drivingRoads?.length || bodyOnRoad(pose, drivingRoads))) ||
        (player.vehicleModel === "king-long-microbus" &&
          Boolean(drivingRoads?.length && pointOnRoad(pose, drivingRoads, 0.35)));

      for (let si = 0; si < nearStatics.length; si++) {
        const st = nearStatics[si];
        const reach = ((st.width ?? 4) + (st.length ?? 4)) * 0.5 + egoSpan;
        if (Math.abs(pose.x - st.x) > reach || Math.abs(pose.z - st.z) > reach) continue;
        if (intrudesStatic(player, pose, st, 0.12)) return false;
      }

      if (vehicleBoxes) {
        for (let bi = 0; bi < vehicleBoxes.length; bi++) {
          const box = vehicleBoxes[bi];
          if (box.kind !== "civilian") continue;
          const bx = box.x + box.vx * t;
          const bz = box.z + box.vz * t;
          if (Math.abs(bx - pose.x) > 8.5 || Math.abs(bz - pose.z) > 8.5) continue;
          const gap = orientedVehicleGap(pose, halfW, halfL, bx, bz, box.sin, box.cos, box.halfW, box.halfL);
          const minReq = (candAction.gear === 1 && Math.abs(candAction.steer) > 0.2 && candAction.steer * box.rightM > 0.08 ? 0.34 : 0.26) + extraCivGapM;
          const escapingCloseCiv = box.startGap < minReq && gap >= box.startGap - 0.004 && gap >= 0.05;
          if (!escapingCloseCiv && gap < minReq) return false;
        }
      }

      for (let ti = 0; ti < fusedTracks.length; ti++) {
        const tr = fusedTracks[ti];
        if (tr.kind !== "pedestrian" && tr.kind !== "civilian") continue;
        const px = tr.x + tr.vx * t;
        const pz = tr.z + tr.vz * t;
        if (Math.abs(px - pose.x) > 7.5 || Math.abs(pz - pose.z) > 7.5) continue;
        const gap = boxGapToPoint(pose, px, pz, halfW, halfL);
        if (tr.kind === "pedestrian") {
          const reqM = poseOnDrivingAsphalt && !tr.onAsphalt ? 0.38 : 1.05;
          const flankPedSafe =
            candAction.gear === 1 &&
            tr.forwardM < halfL - 0.28 &&
            Math.abs(tr.rightM) > halfW + 0.08 &&
            tr.startGap >= 0.10 &&
            candAction.steer * tr.rightM <= 0.02 &&
            (gap >= tr.startGap + (t <= 0.30 ? -0.006 : 0.01) ||
              (candAction.steer * tr.rightM <= -0.15 && gap >= 0.45));
          const escapingPed =
            flankPedSafe || (tr.startGap < reqM && gap >= tr.startGap - 0.004 && gap >= 0.35);
          if (!escapingPed && gap < reqM) return false;
        } else {
          const minReq = (candAction.gear === 1 && Math.abs(candAction.steer) > 0.2 && candAction.steer * tr.rightM > 0.08 ? 0.34 : 0.26) + extraCivGapM;
          const escapingCiv = tr.startGap < minReq && gap >= tr.startGap - 0.004 && gap >= 0.06;
          if (!escapingCiv && gap < minReq) return false;
        }
      }

      for (let ri = 0; ri < rayObstacles.length; ri++) {
        const ro = rayObstacles[ri];
        if (ro.kind !== "pedestrian" && ro.kind !== "civilian") continue;
        const px = ro.x + ro.vx * t;
        const pz = ro.z + ro.vz * t;
        if (Math.abs(px - pose.x) > 7.5 || Math.abs(pz - pose.z) > 7.5) continue;
        const gap = boxGapToPoint(pose, px, pz, halfW, halfL);
        if (ro.kind === "pedestrian") {
          const reqM = poseOnDrivingAsphalt && !ro.onAsphalt ? 0.38 : 1.05;
          const flankPedRaySafe =
            candAction.gear === 1 &&
            ro.forwardM < halfL - 0.28 &&
            Math.abs(ro.rightM) > halfW + 0.08 &&
            ro.startGap >= 0.10 &&
            candAction.steer * ro.rightM <= 0.02 &&
            (gap >= ro.startGap + (t <= 0.30 ? -0.006 : 0.01) ||
              (candAction.steer * ro.rightM <= -0.15 && gap >= 0.45));
          const escapingPed =
            flankPedRaySafe || (ro.startGap < reqM && gap >= ro.startGap - 0.004 && gap >= 0.35);
          if (!escapingPed && gap < reqM) return false;
        } else {
          const minReq = (candAction.gear === 1 && Math.abs(candAction.steer) > 0.2 && candAction.steer * ro.rightM > 0.08 ? 0.32 : 0.24) + extraCivGapM;
          const escapingCiv = ro.startGap < minReq && gap >= ro.startGap - 0.004 && gap >= 0.05;
          if (!escapingCiv && gap < minReq) return false;
        }
      }

      for (let ci = 0; ci < cvPedestrianZones.length; ci++) {
        const cz = cvPedestrianZones[ci];
        if (Math.abs(cz.secondsAhead - t) > 0.45) continue;
        if (boxGapToPoint(pose, cz.x, cz.z, halfW, halfL) < 1.15) return false;
      }
    }
    return true;
  };

  // Shield-admit top ranked candidates lazily with exact guardFrameCache key alignment + 2-side veto short-circuit.
  const shieldBucketVerdicts = new Map();
  let shieldMissCount = 0;
  let firstMissSteer = null;
  let forwardDriveVetoed = false;
  const actionShieldBucketKey = (act, allowLip) =>
    `${act.gear}:${(act.nitro ?? 0) >= 0.5 ? 1 : 0}:${Math.round((act.steer ?? 0) * 16)}:${Math.round((act.throttle ?? 0) * 6)}:${Math.round((act.brake ?? 0) * 6)}:${allowLip ? 1 : 0}`;
  const verifyWithShield = (cand, maxMisses = 2) => {
    if (!cand) return null;
    if (cand._shieldChecked !== undefined) return cand._shieldOk ? cand : null;
    if (forwardDriveVetoed && cand.firstAction.gear === 1 && (cand.firstAction.brake ?? 0) === 0) {
      cand._shieldChecked = true;
      cand._shieldOk = false;
      return null;
    }
    const allowLip = Boolean(cand.allowCurbLip);
    const bKey = actionShieldBucketKey(cand.firstAction, allowLip);
    if (shieldBucketVerdicts.get(bKey) === false) {
      cand._shieldChecked = true;
      cand._shieldOk = false;
      return null;
    }
    if (shieldMissCount >= maxMisses && (!cand.isPurePpo || shieldMissCount >= maxMisses + 1)) return null;
    // After 1 forward miss, only spend the 2nd check on a genuinely distinct steering side (>= 0.22 rad apart).
    if (
      shieldMissCount >= 1 &&
      firstMissSteer !== null &&
      cand.firstAction.gear === 1 &&
      (cand.firstAction.brake ?? 0) < 0.15 &&
      Math.abs((cand.firstAction.steer ?? 0) - firstMissSteer) < 0.22
    ) {
      return null;
    }
    const eligiblePoliceUnpin =
      isV2 &&
      state.stalledScans >= 2 &&
      atRecoverySpeed(1.8) &&
      cand.firstAction.throttle > 0 &&
      !isActionWedged(state, cand.firstAction, obsWorld.tick);
    // Use exact opts (without verdictOnly) so guardFrameCache caches cleanAct for boosted twin & downstream callers!
    const opts = allowLip ? { allowCurbLip: true } : null;
    const cleanAct = stripNitro(cand.firstAction);
    const cleanBKey = actionShieldBucketKey(cleanAct, allowLip);
    if (shieldBucketVerdicts.get(cleanBKey) === false) {
      shieldBucketVerdicts.set(bKey, false);
      cand._shieldChecked = true;
      cand._shieldOk = false;
      return null;
    }
    let v = guardDispatchAction(obsWorld, cleanAct, opts);
    if (!v.reason && (cand.firstAction.nitro ?? 0) >= 0.5) {
      v = guardDispatchAction(obsWorld, cand.firstAction, opts);
    }
    if (
      v.reason === "police" &&
      eligiblePoliceUnpin &&
      isStepBoxClearOfPedAndCiv(cand.firstAction, 0.45)
    ) {
      const vu = guardDispatchAction(obsWorld, cand.firstAction, {
        allowCurbLip: true,
        allowPoliceUnpin: true,
      });
      if (!vu.reason) {
        v = vu;
        cand.allowCurbLip = true;
        cand.allowPoliceUnpin = true;
      }
    }
    cand._shieldChecked = true;
    // A stripped burst has a different trajectory; rank an evaluated clean alternative instead.
    cand._shieldOk = !v.reason && (!(cand.firstAction.nitro >= 0.5) || v.action.nitro >= 0.5);
    if (cand._shieldOk) {
      cand.firstAction = v.action;
    } else {
      shieldBucketVerdicts.set(bKey, false);
      if (v.reason) {
        shieldMissCount++;
        shieldBucketVerdicts.set(cleanBKey, false);
        if (cand.firstAction.gear === 1 && (cand.firstAction.brake ?? 0) === 0) {
          if (firstMissSteer === null) firstMissSteer = cand.firstAction.steer ?? 0;
          else if (shieldMissCount >= 2 && (player.speed ?? 0) >= 1.8) forwardDriveVetoed = true;
        }
      }
    }
    return cand._shieldOk ? cand : null;
  };

  let rawPurePpoCandidate = null;
  for (let i = 0; i < rawEvaluated.length; i++) {
    const c = rawEvaluated[i];
    if (c.isPurePpo && !isActionWedged(state, c.firstAction, obsWorld.tick)) {
      rawPurePpoCandidate = c;
      break;
    }
  }

  const primaryMaxMisses = (player.speed ?? 0) >= 3.5 && !complicated ? 1 : 2;
  let bestOverallResult = null;
  let bestForwardResult = null;
  for (let i = 0; i < rawEvaluated.length; i++) {
    const c = rawEvaluated[i];
    if (isV2 && isActionWedged(state, c.firstAction, obsWorld.tick)) continue;
    if (bestOverallResult && bestForwardResult) break;
    if (!bestOverallResult) {
      if (verifyWithShield(c, primaryMaxMisses)) {
        bestOverallResult = c;
        if (c.family !== "reverse-j-turn") bestForwardResult = c;
      }
    } else if (!bestForwardResult && c.family !== "reverse-j-turn") {
      if (verifyWithShield(c, primaryMaxMisses)) bestForwardResult = c;
    }
  }
  if (!bestOverallResult && shieldMissCount >= primaryMaxMisses && (player.speed ?? 0) >= 3.5 && !complicated && rawEvaluated.length >= 2) {
    forwardDriveVetoed = true;
  }
  if (isV2 && bestOverallResult && !bestOverallResult.modelPreserved &&
      bestOverallResult.firstAction.gear === 1 && bestOverallResult.firstAction.brake === 0 && !state.sealedTrap) {
    const scoreFloor = bestOverallResult.score - Math.max(2, 0.08 * Math.abs(bestOverallResult.score));
    let mpShieldChecks = 0;
    for (const candidate of rawEvaluated) {
      if (candidate.score < scoreFloor) break;
      if (!candidate.modelPreserved || candidate.firstAction.gear !== 1 || candidate.firstAction.brake !== 0 ||
          candidate.impactCount !== 0 || candidate.sandwichRisk >= 0.15 ||
          candidate.minObstacleClearanceM < Math.max(0.55, bestOverallResult.minObstacleClearanceM - 0.4) ||
          isActionWedged(state, candidate.firstAction, obsWorld.tick)) continue;
      if (++mpShieldChecks > 1) break;
      if (verifyWithShield(candidate, primaryMaxMisses + 1)) {
        bestOverallResult = bestForwardResult = candidate;
        break;
      }
    }
  }
  if (
    isV2 &&
    bestOverallResult?.family === "reverse-j-turn" &&
    bestForwardResult &&
    !situation?.forwardCorridorSealed &&
    !state.sealedTrap &&
    !state.jTurnCommit &&
    bestForwardResult.forwardOrEscapeDisplacementM >= 1.5 &&
    bestForwardResult.openHorizonRayM >= 12.0
  ) {
    bestOverallResult = bestForwardResult;
  }

  // v2-full Shield-Verified State Controllers & Short-Horizon Gauntlet Fallback:
  // 1) Sealed-Barricade Adaptive K-Turn / J-Turn Controller (guarantees crisp Brake -> Reverse Pivot -> Forward Turnout!)
  if (isV2 && state.sealedTrap) {
    const st = state.sealedTrap;
    const revSign = st.revSign || 1;
    const signedTurn = angleDelta(player.heading ?? 0, st.sealedHeading);
    const turned = Math.max(0, signedTurn * -revSign);
    const hasBranchTarget = st.branchHitX !== null && st.branchHitX !== undefined;
    const fwdPastHitM = hasBranchTarget
      ? (player.x - st.branchHitX) * Math.sin(st.sealedHeading) +
        (player.z - st.branchHitZ) * Math.cos(st.sealedHeading)
      : 0;
    const guardOpts = { allowCurbLip: true };
    const rearThreatClose =
      worldModel.rearClearM < 6.5 ||
      (situation?.threatTtc?.rearClosingTtcS !== null &&
        situation?.threatTtc?.rearClosingTtcS !== undefined &&
        situation.threatTtc.rearClosingTtcS < 1.8);

    // Once backed into the intersection mouth (or aligned with exitHeading), allow shield-verified forward rollouts!
    const exitTargetH = st.exitHeading ?? st.oppositeHeading;
    const curExitErr = angleDelta(exitTargetH, player.heading ?? 0);
    const absCurExitErr = Math.abs(curExitErr);
    const inBranchMouth = !hasBranchTarget || fwdPastHitM <= 2.8 || turned >= 1.05;
    const rolloutMatchesExit = Boolean(
      bestForwardResult &&
        (bestForwardResult.family === "cross-turn" ||
          bestForwardResult.family === "ray-gap" ||
          bestForwardResult.family === "u-turn-escape" ||
          (turned >= 1.12 &&
            absCurExitErr <= 0.38 &&
            worldModel.frontClearM >= 15.0 &&
            (bestForwardResult.targetRoadCenterLat === undefined ||
              bestForwardResult.targetRoadCenterLat * -revSign <= 1.4) &&
            Math.abs(angleDelta(bestForwardResult.endPose.heading, exitTargetH)) <= 0.38)),
    );
    const rolloutTurnoutReady = Boolean(
      inBranchMouth &&
        (turned >= 0.82 || (st.phase === "fwd-uturn" && turned >= 0.65)) &&
        rolloutMatchesExit &&
        bestForwardResult.forwardOrEscapeDisplacementM >= 1.5 &&
        bestForwardResult.openHorizonRayM >= 10.0 &&
        Math.abs(angleDelta(bestForwardResult.endPose.heading, st.sealedHeading)) >= 0.85,
    );

    if (rolloutTurnoutReady) {
      st.phase = "fwd-uturn";
      tactical.tacticalMode = "ENCIRCLEMENT_BREAKOUT";
      tactical.tacticalScores.ENCIRCLEMENT_BREAKOUT = 0.99;
      tactical.allowCurbLip = true;
      bestOverallResult = bestForwardResult;
    } else {
      let kAct = null;
      let usedSealedPoliceUnpin = false;
      const enterNextRevCycle = () => {
        st.phase = "rev-pivot";
        st.kTurnCycle = (st.kTurnCycle ?? 0) + 1;
        st.cycleStartTurned = turned;
        st.cycleStartX = player.x;
        st.cycleStartZ = player.z;
      };

      if (st.phase === "brake") {
        if ((player.speed ?? 0) <= 0.12) {
          st.phase = "rev-pivot";
          st.cycleStartTurned = turned;
          st.cycleStartX = player.x;
          st.cycleStartZ = player.z;
        } else {
          // Use friction-circle trail-braking first so -revSign * 0.95 actually yaws 0.30-0.45 rad while stopping!
          const baseBrake = player.vehicleModel === "king-long-microbus" ? 0.76 : 0.62;
          for (const brk of [baseBrake, 0.85, 1.0]) {
            const candBrk = makeAction(-revSign * 0.95, 0, brk, 1, 0);
            const g = guardDispatchAction(obsWorld, candBrk, guardOpts);
            if (!g.reason) {
              kAct = brk < 1.0 ? candBrk : g.action;
              break;
            }
          }
          if (!kAct) {
            kAct = guardDispatchAction(obsWorld, makeAction(-revSign * 0.95, 0, 1.0, 1, 0), guardOpts).action;
          }
        }
      }

      if (st.phase === "rev-pivot") {
        const isLongChassis = (player.length ?? 4.2) > 4.5;
        const kCycle = st.kTurnCycle ?? 0;
        let pivotDone = false;
        if (kCycle === 0) {
          const minPureUturnRad = isLongChassis ? 1.10 : 0.98;
          pivotDone = hasBranchTarget
            ? (turned >= 0.96 && fwdPastHitM <= 2.9) ||
              turned >= 1.15 ||
              absCurExitErr <= 0.42 ||
              (turned >= 0.56 && fwdPastHitM <= 3.5 && rearThreatClose)
            : turned >= minPureUturnRad || absCurExitErr <= 0.42 || (turned >= 0.58 && rearThreatClose);
        } else {
          const revCycleDist = Math.hypot(
            player.x - (st.cycleStartX ?? player.x),
            player.z - (st.cycleStartZ ?? player.z),
          );
          const revCycleYaw = Math.max(0, turned - (st.cycleStartTurned ?? 0));
          pivotDone =
            (absCurExitErr <= 0.40 && worldModel.frontClearM >= 8.5) ||
            (turned >= 1.42 && worldModel.frontClearM >= 9.0) ||
            revCycleYaw >= 0.36 ||
            (revCycleDist >= 2.2 && revCycleYaw >= 0.18) ||
            (rearThreatClose && revCycleDist >= 0.85);
        }
        if (pivotDone) {
          st.phase = "fwd-uturn";
        } else if ((player.speed ?? 0) > 0.35) {
          const gBrk = guardDispatchAction(obsWorld, makeAction(-revSign * 0.95, 0, 0.85, 1, 0), guardOpts);
          kAct = !gBrk.reason
            ? makeAction(-revSign * 0.95, 0, 0.85, 1, 0)
            : guardDispatchAction(obsWorld, makeAction(-revSign * 0.95, 0, 1.0, 1, 0), guardOpts).action;
        } else {
          let foundRev = null;
          const maxRevSpd = worldModel.rearClearM >= 9.0 ? -2.95 : -2.20;
          for (const thr of [0.92, 0.52, 0.22]) {
            if ((player.speed ?? 0) <= maxRevSpd && thr > 0) continue;
            const rawRev = makeAction(revSign, thr, 0, -1, 0);
            if (!actionKeepsOrRecoversRoad(rawRev)) continue;
            const g = guardDispatchAction(obsWorld, rawRev, guardOpts);
            if (!g.reason) {
              foundRev = g.action;
              break;
            }
          }
          if (!foundRev && (player.speed ?? 0) <= maxRevSpd) {
            const coastRev = makeAction(revSign, 0, 0, -1, 0);
            if (actionKeepsOrRecoversRoad(coastRev)) {
              const g = guardDispatchAction(obsWorld, coastRev, guardOpts);
              if (!g.reason) foundRev = coastRev;
            }
          }
          if (!foundRev && atRecoverySpeed(1.8)) {
            for (const thr of [0.65, 0.35]) {
              const rawRev = makeAction(revSign, thr, 0, -1, 0);
              if (!isStepBoxClearOfPedAndCiv(rawRev, 0.45)) continue;
              const gu = guardDispatchAction(obsWorld, rawRev, { allowCurbLip: true, allowPoliceUnpin: true });
              if (!gu.reason) {
                foundRev = gu.action;
                usedSealedPoliceUnpin = true;
                break;
              }
            }
          }
          if (foundRev) {
            kAct = foundRev;
            st.hasReversed = true;
          } else {
            st.phase = "fwd-uturn";
          }
        }
      }

      if (st.phase === "fwd-uturn") {
        const needSecondKTurnCycle =
          (player.speed ?? 0) >= -0.08 &&
          absCurExitErr > 0.40 &&
          turned < 1.38 &&
          worldModel.frontClearM < 5.3 &&
          worldModel.rearClearM >= worldModel.halfL + 1.6 &&
          (st.kTurnCycle ?? 0) < 3;
        if (needSecondKTurnCycle && (player.speed ?? 0) <= 0.35) {
          enterNextRevCycle();
          let kRev2 = null;
          for (const rSt of [revSign, revSign * 0.75]) {
            const rawRev = makeAction(rSt, 0.88, 0, -1, 0);
            if (isActionWedged(state, rawRev, obsWorld.tick)) continue;
            const gr = guardDispatchAction(obsWorld, rawRev, guardOpts);
            if (!gr.reason) {
              kRev2 = gr.action;
              break;
            }
          }
          if (kRev2) kAct = kRev2;
        } else if (needSecondKTurnCycle) {
          const preRevBrk = makeAction(-revSign * 0.95, 0, 0.82, 1, 0);
          const gp = guardDispatchAction(obsWorld, preRevBrk, guardOpts);
          kAct = !gp.reason
            ? preRevBrk
            : guardDispatchAction(obsWorld, makeAction(-revSign * 0.95, 0, 1.0, 1, 0), guardOpts).action;
        } else if ((player.speed ?? 0) < -0.08) {
          // Pre-unwind front wheels toward forward turn during the final low-speed tail of reverse braking!
          const remExitErr = angleDelta(exitTargetH, player.heading ?? 0);
          const stopSteer =
            (player.speed ?? 0) >= -1.35
              ? clamp(remExitErr / (maxSteer * 0.65), -1, 1)
              : remExitErr * -revSign <= 0.18
                ? clamp(-remExitErr / (maxSteer * 0.85), -0.65, 0.65)
                : revSign;
          const gStop = guardDispatchAction(obsWorld, makeAction(stopSteer, 0, 0.88, 1, 0), guardOpts);
          kAct = !gStop.reason
            ? makeAction(stopSteer, 0, 0.88, 1, 0)
            : guardDispatchAction(obsWorld, makeAction(stopSteer, 0, 1.0, 1, 0), guardOpts).action;
        } else {
          const exitErr = angleDelta(exitTargetH, player.heading ?? 0);
          const absErr = Math.abs(exitErr);
          const wheelNormNow = (player.steer ?? 0) / Math.max(0.35, maxSteer);
          const aimSteer = clamp(
            exitErr / (maxSteer * 0.72) - (absErr < 0.42 ? 0.34 * wheelNormNow : 0),
            -1,
            1,
          );
          const alignedSprint = absErr <= 0.40 && worldModel.frontClearM >= 13.0;
          const canNitroSprint =
            alignedSprint &&
            absErr <= 0.30 &&
            worldModel.frontClearM >= 20.0 &&
            !worldModel.onAsphaltPedCaution &&
            !tactical.nitroSuppressedByCivilian &&
            (player.nitroCharge ?? 1) >= NITRO_SPEC.minEngageCharge;
          const primaryThr = alignedSprint ? 1.0 : (player.speed ?? 0) > 5.5 ? 0.25 : 0.95;
          const fwdSteerCands =
            absErr <= 0.48
              ? [
                  aimSteer,
                  0,
                  revSign * 0.22,
                  -revSign * 0.22,
                  revSign * 0.45,
                  -revSign * 0.45,
                  revSign * 0.72,
                  -revSign * 0.72,
                ]
              : turned < 1.38
                ? [-revSign, -revSign * 0.85, aimSteer, -revSign * 0.60, -revSign * 0.35, 0, revSign * 0.25]
                : [aimSteer, -revSign, -revSign * 0.75, -revSign * 0.50, 0, revSign * 0.28];
          let foundFwd = null;
          for (const thr of [primaryThr, 0.52, 0.25]) {
            for (const stCand of fwdSteerCands) {
              const useNitro = canNitroSprint && thr >= 0.99 && Math.abs(stCand) <= 0.28 ? 1 : 0;
              const rawCand = makeAction(stCand, thr, 0, 1, useNitro);
              if (isActionWedged(state, rawCand, obsWorld.tick)) continue;
              if (!actionKeepsOrRecoversRoad(rawCand)) continue;
              let g = guardDispatchAction(obsWorld, rawCand, guardOpts);
              if (g.reason && useNitro) {
                g = guardDispatchAction(obsWorld, makeAction(stCand, thr, 0, 1, 0), guardOpts);
              }
              if (!g.reason) {
                foundFwd = g.action;
                break;
              }
            }
            if (foundFwd) break;
          }
          if (!foundFwd && atRecoverySpeed(1.8)) {
            for (const stCand of fwdSteerCands) {
              const rawFwd = makeAction(stCand, 0.88, 0, 1, 0);
              if (isActionWedged(state, rawFwd, obsWorld.tick)) continue;
              if (!isStepBoxClearOfPedAndCiv(rawFwd, 0.45)) continue;
              const gu = guardDispatchAction(obsWorld, rawFwd, { allowCurbLip: true, allowPoliceUnpin: true });
              if (!gu.reason) {
                foundFwd = gu.action;
                usedSealedPoliceUnpin = true;
                break;
              }
            }
          }
          if (foundFwd) {
            kAct = foundFwd;
          } else if (absErr <= 0.45 && worldModel.frontClearM >= 13.0 && (player.speed ?? 0) >= 2.2) {
            // Already aligned with open exit road at speed: release sealedTrap so full kinodynamic evasion takes over!
            state.sealedTrap = null;
          } else if ((player.speed ?? 0) >= 1.4) {
            const trailSteer = absErr <= 0.45 ? aimSteer : -revSign;
            const trailTurn = makeAction(trailSteer, 0, 0.56, 1, 0);
            const gt = guardDispatchAction(obsWorld, trailTurn, guardOpts);
            kAct = !gt.reason
              ? trailTurn
              : guardDispatchAction(obsWorld, makeAction(trailSteer * 0.85, 0, 1.0, 1, 0), guardOpts).action;
          } else {
            enterNextRevCycle();
            let kRev = null;
            for (const rSt of [revSign, revSign * 0.75]) {
              const rawRev = makeAction(rSt, 0.88, 0, -1, 0);
              if (isActionWedged(state, rawRev, obsWorld.tick)) continue;
              const gr = guardDispatchAction(obsWorld, rawRev, guardOpts);
              if (!gr.reason) {
                kRev = gr.action;
                break;
              }
              if (atRecoverySpeed(1.8) && isStepBoxClearOfPedAndCiv(rawRev, 0.45)) {
                const gru = guardDispatchAction(obsWorld, rawRev, { allowCurbLip: true, allowPoliceUnpin: true });
                if (!gru.reason) {
                  kRev = gru.action;
                  usedSealedPoliceUnpin = true;
                  break;
                }
              }
            }
            kAct = kRev;
          }
        }
      }

      if (kAct) {
        if (kAct.gear === -1 || (player.speed ?? 0) < -0.5) st.hasReversed = true;
        tactical.tacticalMode = "ENCIRCLEMENT_BREAKOUT";
        tactical.tacticalScores.ENCIRCLEMENT_BREAKOUT = 0.99;
        tactical.allowCurbLip = true;
        bestOverallResult = {
          id: `sealed-kturn:${st.phase}`,
          family: kAct.gear === -1 ? "reverse-j-turn" : "u-turn-escape",
          isPurePpo: false,
          revSteer: revSign,
          allowCurbLip: true,
          allowPoliceUnpin: usedSealedPoliceUnpin,
          firstAction: kAct,
          endPose: { x: player.x, z: player.z, heading: player.heading, speed: player.speed },
          forwardOrEscapeDisplacementM: Number(turned.toFixed(3)),
          displacementFromPocketOriginM: 0,
          terminalSpeedMps: Math.abs(player.speed ?? 0),
          minObstacleClearanceM: 1.5,
          minOnAsphaltPedClearM: null,
          openHorizonRayM: worldModel.frontClearM,
          ppoAgreementBonus: 0,
          score: 120.0,
        };
      }
    }
  }

  // 2) Short-Horizon (0.50s = 10 steps) Shield-Verified Gauntlet Fallback when 1.5s horizon is overcrowded
  const highSpeedAllLongFailed = rawEvaluated.length === 0 && (player.speed ?? 0) >= 5.5;
  const shortMaxMisses = highSpeedAllLongFailed ? 1 : (player.speed ?? 0) >= 8.5 ? 2 : 3;
  const shortMaxCands = highSpeedAllLongFailed ? 4 : 6;
  if (isV2 && !bestOverallResult && !forwardDriveVetoed && shieldMissCount < shortMaxMisses) {
    const shortEvaluated = [];
    const seenShortBuckets = new Set();
    const shortSource = candidates.length >= 8 ? candidates : specs;
    for (let i = 0; i < shortSource.length && shortEvaluated.length < shortMaxCands; i++) {
      const sp = shortSource[i];
      if (sp.family === "reverse-j-turn" && tactical.tacticalMode !== "ENCIRCLEMENT_BREAKOUT") continue;
      const firstPreview = sp.control(player, 0, ROLLOUT_DT);
      const bKey = actionShieldBucketKey(firstPreview, Boolean(sp.allowCurbLip || tactical.allowCurbLip));
      if (shieldBucketVerdicts.get(bKey) === false || seenShortBuckets.has(bKey)) continue;
      seenShortBuckets.add(bKey);
      const res = evaluateRolloutCandidate(
        obsWorld,
        worldModel,
        tactical,
        cleanPpo,
        state,
        sp,
        situation,
        10,
      );
      if (res) shortEvaluated.push(res);
    }
    shortEvaluated.sort((a, b) => b.score - a.score);
    for (let i = 0; i < shortEvaluated.length && !forwardDriveVetoed && shieldMissCount < shortMaxMisses; i++) {
      const sc = shortEvaluated[i];
      if (isActionWedged(state, sc.firstAction, obsWorld.tick)) continue;
      if (sc.firstAction.brake > 0 && Math.abs(player.speed ?? 0) < 2.2) continue;
      if (verifyWithShield(sc, shortMaxMisses) && !(sc.firstAction.brake > 0 && Math.abs(player.speed ?? 0) < 2.2)) {
        bestOverallResult = sc;
        if (sc.family !== "reverse-j-turn") bestForwardResult = sc;
        break;
      }
      if (highSpeedAllLongFailed && shieldMissCount >= 1) {
        forwardDriveVetoed = true;
        break;
      }
    }
    if (highSpeedAllLongFailed && !bestOverallResult) {
      forwardDriveVetoed = true;
    }
  }

  // 2b) Fast Pre-Screened Kinematic-Barrier Dodge when moving fast and 10-step rollout was overcrowded
  if (isV2 && !bestOverallResult && !forwardDriveVetoed && shieldMissCount < 2 && (player.speed ?? 0) >= 1.8) {
    const baseDodgeSteer = clamp(cleanPpo.steer ?? 0, -1, 1);
    const baseDodgeThr = clamp(cleanPpo.throttle ?? 0.75, 0.38, 1);
    const dodgeOffsets = [0, -0.22, 0.22, -0.48, 0.48, -0.78, 0.78];
    let dodgeAction = null;
    let dodgeIntervened = false;
    for (let di = 0; di < dodgeOffsets.length && shieldMissCount < 2; di++) {
      const st = clamp(baseDodgeSteer + dodgeOffsets[di], -1, 1);
      if (shieldMissCount === 1 && firstMissSteer !== null && Math.abs(st - firstMissSteer) < 0.22) continue;
      const cand = makeAction(st, baseDodgeThr, 0, 1, 0);
      const bKey = actionShieldBucketKey(cand, true);
      if (shieldBucketVerdicts.get(bKey) === false) continue;
      if (!isStepBoxClearOfPedAndCiv(cand, 1.0, false, 0.3)) {
        shieldBucketVerdicts.set(bKey, false);
        continue;
      }
      const chk = guardDispatchAction(obsWorld, cand, { allowCurbLip: true });
      if (!chk.reason && chk.action.gear === 1 && (chk.action.throttle ?? 0) >= 0.35 && (chk.action.brake ?? 0) === 0) {
        dodgeAction = chk.action;
        dodgeIntervened = di > 0;
        break;
      }
      shieldBucketVerdicts.set(bKey, false);
      shieldMissCount++;
      if (firstMissSteer === null) firstMissSteer = st;
      else if (shieldMissCount >= 2) forwardDriveVetoed = true;
    }
    if (dodgeAction) {
      bestOverallResult = {
        id: "kinematic-barrier-dodge",
        family: "s-curve",
        isPurePpo: false,
        modelPreserved: !dodgeIntervened && preservesPpoSteering(dodgeAction, ppoAction),
        allowCurbLip: true,
        firstAction: dodgeAction,
        endPose: { x: player.x, z: player.z, heading: player.heading, speed: player.speed },
        forwardOrEscapeDisplacementM: 2.0,
        displacementFromPocketOriginM: 0,
        terminalSpeedMps: Math.max(0, player.speed ?? 0),
        minObstacleClearanceM: 0.45,
        minOnAsphaltPedClearM: null,
        openHorizonRayM: worldModel.frontClearM,
        ppoAgreementBonus: 0,
        score: 18.0,
      };
      bestForwardResult = bestOverallResult;
    }
  }

  // Nose-out curb pocket: a creeping body whose nose points away from the carriageway and that has less
  // lateral room than a forward turn back onto the road axis needs. Forward motion only digs deeper;
  // reversing while yawing toward the road axis is the way back onto the asphalt.
  const curbPocketRevSteer = isV2 ? detectCurbPocketRevSteer(player, worldModel) : 0;

  // Expire unpinCommit once vehicle achieves real escape velocity or finishes committed reverse clearance
  if (isV2 && state.unpinCommit) {
    const uc = state.unpinCommit;
    const ucAgeTicks = obsWorld.tick - uc.startedTick;
    const pocketReverseLeg = uc.gear === -1 && curbPocketRevSteer !== 0;
    if (ucAgeTicks > 96 || uc.scansRemaining <= 0 || (!pocketReverseLeg && !atRecoverySpeed(2.8))) {
      state.unpinCommit = null;
    } else if (uc.gear === -1) {
      const backedM = Math.hypot(player.x - uc.startX, player.z - uc.startZ);
      const yawedRad = Math.abs(angleDelta(player.heading ?? 0, uc.startHeading));
      const cleanForwardReady = Boolean(
        bestForwardResult &&
          bestForwardResult.forwardOrEscapeDisplacementM >= 3.8 &&
          bestForwardResult.openHorizonRayM >= 12.5,
      );
      if (
        worldModel.rearClearM < worldModel.halfL + 0.75 ||
        (!pocketReverseLeg &&
          (backedM >= 2.8 || yawedRad >= 0.48) &&
          (cleanForwardReady || worldModel.frontClearM >= 12.0))
      ) {
        state.unpinCommit = null;
      }
    }
  }

  // 3) Direct Shield-Verified Emergency Unpin Sweep when genuinely stalled (< 1.8 m/s for >= 2 scans, or trapped in a < 3.2m police pocket >= 8 scans)
  const activeRevUnpinCommit = Boolean(isV2 && state.unpinCommit?.gear === -1);
  const trappedInPocketBox = Boolean(
    isV2 &&
      state.anchorStallScans >= 8 &&
      atRecoverySpeed(1.5) &&
      (!bestOverallResult || bestOverallResult.firstAction.brake > 0 ||
        (bestOverallResult.forwardOrEscapeDisplacementM < 1.0 && bestOverallResult.openHorizonRayM < 12.0)),
  );
  const effStalledScans = Math.max(state.stalledScans, state.anchorStallScans ?? 0);
  const curbPocketNoseOut = curbPocketRevSteer !== 0;
  if (
    isV2 &&
    (activeRevUnpinCommit ||
      curbPocketNoseOut ||
      ((!bestOverallResult || trappedInPocketBox) &&
        (atRecoverySpeed(1.8) || effStalledScans >= 5) &&
        effStalledScans >= 2))
  ) {
    const guardOpts = { allowCurbLip: true };
    const unpinCycle = Math.floor(Math.max(0, effStalledScans - 2) / 8) % 3;
    const hasDirectFrontPedBlocker =
      worldModel.fusedTracks.some(
        (tr) =>
          tr.kind === "pedestrian" &&
          tr.forwardM >= worldModel.halfL - 0.28 &&
          tr.forwardM <= 8.5 &&
          Math.abs(tr.rightM) <= worldModel.halfW + 1.15,
      ) ||
      worldModel.rayObstacles.some(
        (ro) =>
          ro.kind === "pedestrian" &&
          ro.forwardM >= worldModel.halfL - 0.28 &&
          ro.forwardM <= 8.5 &&
          Math.abs(ro.rightM) <= worldModel.halfW + 1.15,
      );
    const closePedFront = Boolean(
      worldModel.cvBrakeActive ||
        hasDirectFrontPedBlocker ||
        (worldModel.nearestOnAsphaltPed &&
          worldModel.nearestOnAsphaltPed.forwardM >= -(worldModel.halfL * 0.25) &&
          worldModel.nearestOnAsphaltPed.forwardM <= 8.5 &&
          (worldModel.nearestOnAsphaltPed.forwardM >= worldModel.halfL - 0.28
            ? Math.abs(worldModel.nearestOnAsphaltPed.rightM) <= worldModel.halfW + 1.85
            : Math.abs(worldModel.nearestOnAsphaltPed.rightM) <= worldModel.halfW + 0.55)),
    );
    const empiricallyNosePinned =
      (state.fwdFailScans ?? 0) >= 4 &&
      atRecoverySpeed(0.75) &&
      worldModel.rearClearM >= worldModel.halfL + 0.95;
    const perpendicularFacingCurb =
      Math.abs(worldModel.roadCtx.roadHeadingDelta) > 0.78 &&
      worldModel.frontClearM < 8.5 &&
      worldModel.rearClearM >= worldModel.halfL + 1.2 &&
      worldModel.bestRearSectorM > worldModel.frontClearM + 2.0;
    const nosePinnedByBlocker =
      empiricallyNosePinned ||
      perpendicularFacingCurb ||
      (worldModel.frontClearM < worldModel.halfL + 1.35 &&
        (worldModel.bestRearSectorM >= worldModel.halfL + 1.8 || (state.fwdFailScans ?? 0) >= 2) &&
        worldModel.rearClearM >= worldModel.halfL + 1.1);
    const frontOpenForLaunch = worldModel.frontClearM >= 14.0 && !closePedFront && !empiricallyNosePinned;
    // Scans of forward launches that never moved the car outweigh the ray-cast belief that the front is open.
    const forwardDeadlocked =
      (state.fwdFailScans ?? 0) >= FORWARD_DEADLOCK_SCANS && ((player.speed ?? 0) < 0.55 || poseStalled);
    const rearPinnedWithOpenFront =
      !empiricallyNosePinned &&
      !forwardDeadlocked &&
      worldModel.rearClearM < worldModel.halfL + 0.95 &&
      worldModel.frontClearM >= worldModel.halfL + 3.5;
    const frontClearlySuperiorToRear =
      !curbPocketNoseOut &&
      !forwardDeadlocked &&
      (rearPinnedWithOpenFront ||
        (!nosePinnedByBlocker &&
          !closePedFront &&
          !state.jTurnCommit &&
          !state.sealedTrap &&
          (worldModel.frontClearM >= 14.0 || worldModel.openCorridorClearM >= 14.0) &&
          worldModel.rearClearM < 7.5));
    const episodeTicksNow = (obsWorld.tick ?? 0) - (obsWorld.pursuit?.startedTick ?? 0);
    const stalledAllowRevUnpin =
      episodeTicksNow > 90 &&
      (state.fwdFailScans ?? 0) >= 4 &&
      atRecoverySpeed(0.55) &&
      !((nitroUrgency?.rearClosingSpeedMps ?? 0) > 3.2 && (nitroUrgency?.rearPursuerGapM ?? 0) > 2.5);
    const effRearClosingBlocksRev =
      rearClosingForbidsReverse &&
      !activeRevUnpinCommit &&
      !stalledAllowRevUnpin &&
      !(empiricallyNosePinned && (state.fwdFailScans ?? 0) >= 4);
    if ((frontClearlySuperiorToRear || effRearClosingBlocksRev) && state.unpinCommit?.gear === -1) {
      state.unpinCommit = null;
    }
    const revGearBlocked =
      (state.revFailScans ?? 0) >= 3 || frontClearlySuperiorToRear || effRearClosingBlocksRev;
    const holdFwdUnpin = Boolean(
      state.unpinCommit?.gear === 1 && !nosePinnedByBlocker && !closePedFront && !curbPocketNoseOut,
    );
    const preferRev =
      !revGearBlocked &&
      !holdFwdUnpin &&
      (activeRevUnpinCommit ||
        curbPocketNoseOut ||
        (Boolean(state.jTurnCommit) &&
          (state.jTurnCommit.fromSealedBarricade || state.jTurnCommit.fromGoalRetreat || !frontOpenForLaunch) &&
          worldModel.rearClearM >= worldModel.halfL + 1.1) ||
        (closePedFront && worldModel.frontClearM < 12.0 && worldModel.rearClearM >= worldModel.halfL + 1.35) ||
        nosePinnedByBlocker ||
        (worldModel.frontClearM < 4.2 &&
          worldModel.rearClearM >= worldModel.halfL + 1.2 &&
          worldModel.bestRearSectorM > worldModel.frontClearM + 2.2) ||
        (unpinCycle === 2 &&
          !frontOpenForLaunch &&
          worldModel.rearClearM >= worldModel.halfL + 1.4 &&
          worldModel.bestRearSectorM >= 4.2 &&
          (player.speed ?? 0) <= 0.55));
    const revPrimary = curbPocketNoseOut
      ? curbPocketRevSteer
      : Math.sign(worldModel.bestRearRevSteer ?? (worldModel.rearLeftClearM >= worldModel.rearRightClearM ? -1 : 1)) || -1;
    const bestVisSector = worldModel.openVisualSectors?.[0] ?? null;
    const visAimSteer = bestVisSector
      ? clamp(bestVisSector.relAngleRad / Math.max(0.35, maxSteer), -1, 1)
      : null;
    const nearCurbEdge =
      Math.abs(worldModel.roadCtx.egoRightFromCenterM) >
      Math.max(1.2, roadHalfW - worldModel.halfW - 0.35);
    const inwardRoadSign = -Math.sign(worldModel.roadCtx.egoRightFromCenterM);
    const baseFwdSign =
      nearCurbEdge && inwardRoadSign !== 0
        ? inwardRoadSign
        : bestVisSector && Math.abs(bestVisSector.relAngleRad) >= 0.08
          ? Math.sign(bestVisSector.relAngleRad)
          : worldModel.frontRightClearSum >= worldModel.frontLeftClearSum
            ? 1
            : -1;
    const fwdPrimary =
      nearCurbEdge && inwardRoadSign !== 0
        ? inwardRoadSign
        : unpinCycle === 1
          ? -baseFwdSign
          : baseFwdSign;
    const revSteers = curbPocketNoseOut
      ? [revPrimary, revPrimary * 0.65, revPrimary * 0.3, 0]
      : [revPrimary, -revPrimary, revPrimary * 0.65, -revPrimary * 0.65, 0];
    const baseFwdSteers =
      worldModel.frontClearM >= 9.0 && (!bestVisSector || Math.abs(bestVisSector.relAngleRad) < 0.20)
        ? [0, fwdPrimary * 0.35, -fwdPrimary * 0.35, fwdPrimary * 0.70, -fwdPrimary * 0.70, fwdPrimary * 1.0, -fwdPrimary * 1.0]
        : worldModel.frontClearM < worldModel.halfL + 2.2
          ? [fwdPrimary * 1.0, -fwdPrimary * 1.0, fwdPrimary * 0.65, -fwdPrimary * 0.65, 0]
          : [fwdPrimary * 0.85, fwdPrimary * 1.0, -fwdPrimary * 0.85, -fwdPrimary * 1.0, fwdPrimary * 0.50, -fwdPrimary * 0.50, 0];
    const fwdSteers =
      visAimSteer !== null && (!nearCurbEdge || visAimSteer * inwardRoadSign >= -0.05)
        ? [visAimSteer, ...baseFwdSteers]
        : baseFwdSteers;
    const pedCrossingOpenRoad =
      closePedFront &&
      !hasDirectFrontPedBlocker &&
      (worldModel.frontClearM >= 12.0 || worldModel.rearClearM < 5.5);
    const gearOrder = preferRev
      ? [-1, 1]
      : revGearBlocked ||
          pedCrossingOpenRoad ||
          (!poseStalled && (player.speed ?? 0) >= 1.1 && worldModel.frontClearM >= worldModel.halfL + 2.5 && !closePedFront)
        ? [1]
        : [1, -1];
    const forbidRearPushBrake =
      (player.speed ?? 0) < 1.8 &&
      worldModel.rearClearM < worldModel.halfL + 1.2 &&
      worldModel.bestRearSectorM < 4.8;
    let unpinAct = null;
    let unpinGear = 1;
    let usedPoliceUnpin = false;

    // Front+Rear Parallel Sandwich K-Turn Wiggle (only when genuinely pinned < 1.35m both front & back; 7-scan 0.7s legs!)
    const commit = state.unpinCommit;
    if (commit && (commit.gear === 1 ? !nosePinnedByBlocker : !revGearBlocked)) {
      const retained = makeAction(commit.steer, 0.9, 0, commit.gear);
      const committedOpts = { allowCurbLip: true, allowPoliceUnpin: Boolean(commit.allowPoliceUnpin) };
      if (!isActionWedged(state, retained, obsWorld.tick) && actionKeepsOrRecoversRoad(retained) &&
          isStepBoxClearOfPedAndCiv(retained, 0.45, committedOpts.allowPoliceUnpin)) {
        const checked = guardDispatchAction(obsWorld, retained, committedOpts);
        if (!checked.reason) {
          unpinAct = checked.action;
          unpinGear = commit.gear;
          usedPoliceUnpin = committedOpts.allowPoliceUnpin;
        }
      }
    }
    const inFrontRearSandwich =
      !faultSuppressRearNitro &&
      effStalledScans >= 3 &&
      !closePedFront &&
      worldModel.frontClearM < worldModel.halfL + 1.35 &&
      worldModel.rearClearM < worldModel.halfL + 1.35;
    if (!unpinAct && inFrontRearSandwich) {
      const openSideSign =
        bestVisSector && Math.abs(bestVisSector.relAngleRad) >= 0.08
          ? Math.sign(bestVisSector.relAngleRad)
          : (worldModel.frontRightClearSum >= worldModel.frontLeftClearSum ? 1 : -1);
      const wigglePhaseFwd = Math.floor((effStalledScans - 3) / 7) % 2 === 1;
        const wGear = wigglePhaseFwd || revGearBlocked ? 1 : -1;
      const wSteer = wigglePhaseFwd ? openSideSign : -openSideSign;
      const wOpts = { allowCurbLip: true, allowPoliceUnpin: true };
      for (const stTry of [wSteer, wSteer * 0.75, -wSteer]) {
        const rawWiggle = makeAction(stTry, 1.0, 0, wGear, 0);
        if (isActionWedged(state, rawWiggle, obsWorld.tick)) continue;
        if (!isStepBoxClearOfPedAndCiv(rawWiggle, 0.45, true)) continue;
        const wc = guardDispatchAction(obsWorld, rawWiggle, wOpts);
        if (!wc.reason) {
          unpinAct = wc.action;
          unpinGear = wGear;
          usedPoliceUnpin = true;
          break;
        }
      }
    }

    const tryStandardPass1 = () => {
      let skippedWedged = false;
      let passMisses = 0;
      const maxPassMisses = atRecoverySpeed(1.8) ? 4 : 2;
      const throttles = atRecoverySpeed(1.8) ? [0.90, 0.45] : [0.75, 0.25];
      for (const ignoreWedge of [false, true]) {
        if (ignoreWedge && !skippedWedged) break;
        for (const g of gearOrder) {
          const steers = g === -1 ? revSteers : fwdSteers;
          for (const thr of throttles) {
            for (const st of steers) {
              if (passMisses >= maxPassMisses) return;
              const rawCand = makeAction(st, thr, 0, g, 0);
              const wedged = isActionWedged(state, rawCand, obsWorld.tick);
              if (!ignoreWedge && wedged) {
                skippedWedged = true;
                continue;
              }
              if (ignoreWedge && !wedged) continue;
              const bKey = actionShieldBucketKey(rawCand, true);
              if (shieldBucketVerdicts.get(bKey) === false) continue;
              if (!actionKeepsOrRecoversRoad(rawCand)) {
                shieldBucketVerdicts.set(bKey, false);
                continue;
              }
              if (!isStepBoxClearOfPedAndCiv(rawCand, g === 1 && closePedFront ? 0.75 : 0.45)) {
                shieldBucketVerdicts.set(bKey, false);
                continue;
              }
              const chk = guardDispatchAction(obsWorld, rawCand, guardOpts);
              if (!chk.reason && !(forbidRearPushBrake && chk.action.gear === 1 && chk.action.throttle === 0 && chk.action.brake >= 0.99)) {
                unpinAct = chk.action;
                unpinGear = g;
                return;
              }
              if (chk.reason) {
                shieldBucketVerdicts.set(bKey, false);
                passMisses++;
              }
            }
          }
        }
      }
    };

    if (!unpinAct && !trappedInPocketBox) {
      tryStandardPass1();
    }
    if (!unpinAct && atRecoverySpeed(1.5) && effStalledScans >= 2) {
      const unpinPoliceOpts = { allowCurbLip: true, allowPoliceUnpin: true };
      const fullFwdUnpinSteers = [
        fwdPrimary,
        -fwdPrimary,
        fwdPrimary * 0.65,
        -fwdPrimary * 0.65,
        fwdPrimary * 0.35,
        -fwdPrimary * 0.35,
        0,
      ];
      const preferStraightRev =
        worldModel.rearClearM >= 8.0 &&
        ((state.revFailScans ?? 0) >= 1 ||
          Math.min(worldModel.leftFlankClearM ?? 99, worldModel.rightFlankClearM ?? 99) < worldModel.halfW + 0.95);
      const fullRevUnpinSteers = preferStraightRev
        ? [0, revPrimary * 0.35, -revPrimary * 0.35, revPrimary * 0.65, -revPrimary * 0.65, revPrimary, -revPrimary]
        : [revPrimary, -revPrimary, revPrimary * 0.65, -revPrimary * 0.65, revPrimary * 0.35, -revPrimary * 0.35, 0];
      const unpinGears = preferRev ? [-1, 1] : revGearBlocked || pedCrossingOpenRoad ? [1] : [1, -1];
      let skippedPoliceWedged = false;
      let policeUnpinMisses = 0;
      const unpinBucketRejects = new Set();
      for (const ignoreWedge of [false, true]) {
        if (unpinAct || policeUnpinMisses >= 5) break;
        if (ignoreWedge && !skippedPoliceWedged) break;
        for (const ug of unpinGears) {
          const gSteers = ug === -1 ? fullRevUnpinSteers : fullFwdUnpinSteers;
          for (const thr of [0.95, 0.45]) {
            for (const st of gSteers) {
              if (policeUnpinMisses >= 5) break;
              const rawCand = makeAction(st, thr, 0, ug, 0);
              const wedged = isActionWedged(state, rawCand, obsWorld.tick);
              if (!ignoreWedge && wedged) {
                skippedPoliceWedged = true;
                continue;
              }
              if (ignoreWedge && !wedged) continue;
              const ubKey = actionShieldBucketKey(rawCand, true);
              if (unpinBucketRejects.has(ubKey)) continue;
              if (!isStepBoxClearOfPedAndCiv(rawCand, 0.45, true)) {
                unpinBucketRejects.add(ubKey);
                continue;
              }
              const chk = guardDispatchAction(obsWorld, rawCand, unpinPoliceOpts);
              if (!chk.reason) {
                unpinAct = chk.action;
                unpinGear = ug;
                usedPoliceUnpin = true;
                break;
              }
              unpinBucketRejects.add(ubKey);
              policeUnpinMisses++;
            }
            if (unpinAct || policeUnpinMisses >= 5) break;
          }
          if (unpinAct || policeUnpinMisses >= 5) break;
        }
      }
    }
    if (!unpinAct && trappedInPocketBox) {
      tryStandardPass1();
    }
    let shortMicroRevUnpin = false;
    if (
      !unpinAct &&
      effStalledScans >= 6 &&
      atRecoverySpeed(0.45) &&
      !revGearBlocked
    ) {
      const microRevOpts = { allowCurbLip: true, allowPoliceUnpin: true };
      const microRevSteers = [revPrimary, -revPrimary, revPrimary * 0.65, -revPrimary * 0.65, 0];
      let microMisses = 0;
      for (const thr of [0.85, 0.55]) {
        for (const st of microRevSteers) {
          if (microMisses >= 3) break;
          const rawCand = makeAction(st, thr, 0, -1, 0);
          if (!isStepBoxClearOfPedAndCiv(rawCand, 0.45)) continue;
          const chk = guardDispatchAction(obsWorld, rawCand, microRevOpts);
          if (!chk.reason) {
            unpinAct = chk.action;
            unpinGear = -1;
            usedPoliceUnpin = true;
            shortMicroRevUnpin = true;
            break;
          }
          microMisses++;
        }
        if (unpinAct || microMisses >= 3) break;
      }
    }
    if (unpinAct) {
      if (unpinGear === 1 && !faultSuppressRearNitro && unpinAct.throttle >= 0.45) {
        const unpinNitroDec = decideTacticalNitro(
          obsWorld,
          worldModel,
          situation,
          unpinAct,
          state,
          { vehicleBoxes: isV2 ? situation?.vehicleBoxes : null },
        );
        if (unpinNitroDec.nitro === 1) {
          const chkBoost = guardDispatchAction(
            obsWorld,
            unpinNitroDec.actionWithNitro,
            usedPoliceUnpin ? { allowCurbLip: true, allowPoliceUnpin: true } : guardOpts,
          );
          if (!chkBoost.reason && (chkBoost.action.nitro ?? 0) >= 0.5) {
            unpinAct = chkBoost.action;
          }
        }
      }
      if (!state.unpinCommit || state.unpinCommit.gear !== unpinGear) {
        state.unpinCommit = {
          gear: unpinGear,
          steer: unpinAct.steer,
          allowPoliceUnpin: usedPoliceUnpin,
          startX: player.x,
          startZ: player.z,
          startHeading: player.heading ?? 0,
          startedTick: obsWorld.tick,
          scansRemaining: unpinGear === -1 ? (shortMicroRevUnpin ? 4 : 14) : 5,
        };
      } else {
        state.unpinCommit.steer = unpinAct.steer;
        state.unpinCommit.scansRemaining--;
      }
      if (unpinGear === -1) {
        tactical.tacticalMode = "ENCIRCLEMENT_BREAKOUT";
        tactical.tacticalScores.ENCIRCLEMENT_BREAKOUT = 0.99;
      }
      tactical.allowCurbLip = true;
      let predicted = initRolloutPoseScratch(player, _rollPoseA, _rollPoseB);
      let spare = _rollPoseB;
      for (let ticks = 0; ticks < PURSUIT_SCAN_TICKS; ticks += ROLLOUT_TICKS_PER_STEP) {
        const next = stepKinematicRolloutPose(predicted, spare, unpinAct);
        spare = predicted === next ? spare : predicted;
        predicted = next;
      }
      const endPose = { x: predicted.x, z: predicted.z, heading: predicted.heading, speed: predicted.speed };
      const prefixDisplacementM = Math.hypot(endPose.x - player.x, endPose.z - player.z);
      bestOverallResult = {
        id: `emergency-unpin:${unpinGear === -1 ? "rev" : "fwd"}`,
        family: unpinGear === -1 ? "reverse-j-turn" : "s-curve",
        isPurePpo: false,
        revSteer: unpinGear === -1 ? unpinAct.steer : undefined,
        allowCurbLip: true,
        allowPoliceUnpin: usedPoliceUnpin,
        firstAction: unpinAct,
        endPose: Number.isFinite(tactical.escapeHeading) ? endPose
          : { x: player.x, z: player.z, heading: player.heading, speed: player.speed },
        predictedEndPose: endPose,
        horizonSeconds: PURSUIT_SCAN_TICKS * STEP,
        forwardOrEscapeDisplacementM: Number.isFinite(tactical.escapeHeading) ? prefixDisplacementM : 2.5,
        displacementFromPocketOriginM: Number.isFinite(tactical.escapeHeading)
          ? Math.hypot(endPose.x - state.pocketOrigin.x, endPose.z - state.pocketOrigin.z) : 2.5,
        terminalSpeedMps: Number.isFinite(tactical.escapeHeading) ? Math.abs(endPose.speed) : Math.abs(player.speed ?? 0),
        minObstacleClearanceM: Number.isFinite(tactical.escapeHeading) ? null : 0.4,
        minOnAsphaltPedClearM: null,
        openHorizonRayM: unpinGear === -1 ? worldModel.bestRearSectorM : worldModel.frontClearM,
        ppoAgreementBonus: 0,
        score: 25.0,
      };
      if (unpinGear === 1) bestForwardResult = bestOverallResult;
    }
  }

  const evaluated = rawEvaluated;

  // If all forward/S-curve rollouts collided or stalled (< 2.2m displacement) at low/moderate speed,
  // elevate ENCIRCLEMENT_BREAKOUT if a Reverse J-Turn candidate succeeded!
  const fallbackJTurnMaxSpeed = isV2 && situation?.forwardCorridorSealed ? 11.5 : 7.5;
  const forwardInadequate =
    !bestForwardResult ||
    (isV2
      ? bestForwardResult.forwardOrEscapeDisplacementM < 0.85 &&
        bestForwardResult.openHorizonRayM < 10.5
      : bestForwardResult.forwardOrEscapeDisplacementM < 2.2);
  if (
    !rearClosingForbidsReverse &&
    !(isV2 && state.sealedTrap) &&
    (!isV2 || obsWorld.tick >= state.jTurnCooldownUntilTick) &&
    forwardInadequate &&
    Math.abs(player.speed ?? 0) < fallbackJTurnMaxSpeed
  ) {
    const rawJTurns = rawEvaluated.filter(
      (c) => c.family === "reverse-j-turn" && (!isV2 || !isActionWedged(state, c.firstAction, obsWorld.tick)),
    );
    let bestJTurn = null;
    for (let i = 0; i < rawJTurns.length; i++) {
      if (verifyWithShield(rawJTurns[i])) {
        bestJTurn = rawJTurns[i];
        break;
      }
    }
    if (bestJTurn) {
      tactical.tacticalMode = "ENCIRCLEMENT_BREAKOUT";
      tactical.tacticalScores.ENCIRCLEMENT_BREAKOUT = Math.max(
        tactical.tacticalScores.ENCIRCLEMENT_BREAKOUT,
        0.99,
      );
      tactical.allowCurbLip = true;
      bestOverallResult = bestJTurn;
    }
  }

  if (
    bestOverallResult?.targetRoadCenterLat !== undefined &&
    tactical.tacticalMode !== "OPEN_SPRINT" &&
    tactical.tacticalMode !== "CHICANE_WEAVE"
  ) {
    state.corridor = {
      road: worldModel.roadCtx.road,
      lateralM: bestOverallResult.targetRoadCenterLat,
      untilTick: obsWorld.tick + 18,
    };
  }

  // Manage WeakMap Reverse J-Turn scan commitment & sealedTrap direction lock
  if (bestOverallResult?.family === "reverse-j-turn") {
    const revSteerVal = bestOverallResult.revSteer ?? bestOverallResult.firstAction.steer;
    const revSign = Math.sign(revSteerVal);
    if (state.sealedTrap) {
      if (revSign !== 0 && !state.sealedTrap.revSteerSign) {
        state.sealedTrap.revSteerSign = revSign;
      }
      if (bestOverallResult.firstAction.gear === -1 || (player.speed ?? 0) < -0.5) {
        state.sealedTrap.hasReversed = true;
      }
    }
    if (!state.jTurnCommit) {
      const fromSealed = Boolean(isV2 && (situation?.forwardCorridorSealed || state.sealedTrap));
      const fromGoalRetreat = isV2 && Number.isFinite(tactical.escapeHeading);
      const reverseYaw = (player.spec?.reverseSpeed ?? VEHICLE.reverseSpeed) *
        Math.abs(Math.tan(player.spec?.maxSteer ?? VEHICLE.maxSteer)) /
        (player.spec?.wheelbase ?? VEHICLE.wheelbase);
      const goalScans = Math.min(60, Math.max(22, Math.ceil(1.15 / Math.max(0.1, reverseYaw) /
        (PURSUIT_SCAN_TICKS * STEP)) + 6));
      state.jTurnCommit = {
        steer: bestOverallResult.firstAction.steer,
        revSteerSign: revSign || 1,
        fromSealedBarricade: fromSealed,
        fromGoalRetreat,
        sealedHeading: state.sealedTrap?.sealedHeading ?? roadHeading,
        targetHeading: tactical.escapeHeading ?? situation?.jTurnExitHeading ?? worldModel.widestSectorHeading,
        scansRemaining: fromGoalRetreat ? goalScans : fromSealed ? 22 : 6,
        scansElapsed: 1,
        startedTick: obsWorld.tick,
      };
    } else {
      state.jTurnCommit.steer = bestOverallResult.firstAction.steer;
      state.jTurnCommit.scansRemaining--;
      state.jTurnCommit.scansElapsed++;
    }
  } else if (state.jTurnCommit) {
    state.jTurnCommit = null;
    state.jTurnCooldownUntilTick = obsWorld.tick + Math.round(1.4 / STEP);
  }

  // PPO Policy Fusion: verify purePpoCandidate lazily ONLY when bestOverallResult is eligible to fuse with it!
  let purePpoResult = bestOverallResult?.isPurePpo ? bestOverallResult : null;
  if (
    !purePpoResult &&
    bestOverallResult &&
    rawPurePpoCandidate &&
    rawPurePpoCandidate.family === "ppo" &&
    (rawPurePpoCandidate.modelPreserved ||
      ((rawPurePpoCandidate.impactCount ?? 0) === 0 && (rawPurePpoCandidate.sandwichRisk ?? 0) < 0.15)) &&
    bestOverallResult.family !== "reverse-j-turn" &&
    bestOverallResult.family !== "s-chicane" &&
    bestOverallResult.family !== "labyrinth-chain" &&
    bestOverallResult.family !== "ray-gap" &&
    rawPurePpoCandidate.firstAction.gear === bestOverallResult.firstAction.gear &&
    rawPurePpoCandidate.firstAction.brake === 0 &&
    Math.abs(rawPurePpoCandidate.firstAction.steer - bestOverallResult.firstAction.steer) < 0.12 &&
    (bestOverallResult.score <= 0
      ? rawPurePpoCandidate.score >= bestOverallResult.score - 1.2
      : rawPurePpoCandidate.score >= bestOverallResult.score * 0.92)
  ) {
    purePpoResult = verifyWithShield(rawPurePpoCandidate, shieldMissCount + 1);
  }
  let selectedAction = bestOverallResult?.firstAction ?? null;
  let usedPpoFusion = Boolean(bestOverallResult?.isPurePpo);
  if (
    bestOverallResult &&
    !bestOverallResult.isPurePpo &&
    purePpoResult &&
    purePpoResult.family === "ppo" &&
    (purePpoResult.modelPreserved ||
      ((purePpoResult.impactCount ?? 0) === 0 && (purePpoResult.sandwichRisk ?? 0) < 0.15)) &&
    bestOverallResult.family !== "reverse-j-turn" &&
    bestOverallResult.family !== "s-chicane" &&
    bestOverallResult.family !== "labyrinth-chain" &&
    bestOverallResult.family !== "ray-gap" &&
    purePpoResult.firstAction.gear === bestOverallResult.firstAction.gear &&
    purePpoResult.firstAction.brake === 0 &&
    Math.abs(purePpoResult.firstAction.steer - bestOverallResult.firstAction.steer) < 0.12 &&
    (bestOverallResult.score <= 0
      ? purePpoResult.score >= bestOverallResult.score - 1.2
      : purePpoResult.score >= bestOverallResult.score * 0.92)
  ) {
    const blendedSteer = 0.8 * purePpoResult.firstAction.steer + 0.2 * bestOverallResult.firstAction.steer;
    const blendBoostCap = getSafeBoostSpeedCapMps(blendedSteer);
    const wantBlendNitro =
      !faultSuppressRearNitro &&
      (player.speed ?? 0) <= blendBoostCap &&
      ((purePpoResult.firstAction.nitro ?? 0) >= 0.5 ||
        ((bestOverallResult.firstAction.nitro ?? 0) >= 0.5 && getSteeredNitroCorridor(blendedSteer).viable));
    const blended = makeAction(
      blendedSteer,
      wantBlendNitro
        ? Math.max(0.96, purePpoResult.firstAction.throttle)
        : 0.8 * purePpoResult.firstAction.throttle + 0.2 * bestOverallResult.firstAction.throttle,
      0,
      purePpoResult.firstAction.gear,
      wantBlendNitro ? 1 : 0,
    );
    const checkBlend = guardDispatchAction(
      obsWorld,
      blended,
      bestOverallResult.allowCurbLip ? { allowCurbLip: true } : null,
    );
    if (!checkBlend.reason) {
      selectedAction = checkBlend.action;
      usedPpoFusion = true;
    } else {
      selectedAction = purePpoResult.firstAction;
      usedPpoFusion = true;
    }
  }

  if (faultSuppressRearNitro && selectedAction) {
    selectedAction = stripNitro(selectedAction);
  }
  const modelPreserved = Boolean(
    (bestOverallResult?.modelPreserved || (usedPpoFusion && purePpoResult?.modelPreserved)) &&
      preservesPpoSteering(selectedAction, ppoAction),
  );

  return {
    selectedAction,
    usedPpoFusion,
    modelPreserved,
    bestTrajectory: bestOverallResult,
    bestForwardTrajectory: bestForwardResult,
    purePpoTrajectory: purePpoResult,
    candidateCount: candidates.length,
    feasibleCount: evaluated.length,
  };
}

/**
 * Top-level Hybrid Escape Planner entry point combining:
 * Layer 1 (10 Hz Sensor + CV World Model) +
 * Layer 1.5 (Spatiotemporal Environment Recognition: OBBs, corridor slices, sealed barricades, 2-stage chicanes, TTC) +
 * Layer 2 (6-Mode Tactical Decision Model) +
 * Layer 3 (Kinodynamic Trajectory Search + PPO Fusion).
 */
export function planHybridEscape(obsWorld, ppoAction, options = {}) {
  const scan = requireDispatchScan(obsWorld);
  const state = getPlannerState(obsWorld);
  const recognitionMode = options?.recognitionMode === "v1-legacy" ? "v1-legacy" : "v2-full";
  const isV2 = recognitionMode === "v2-full";
  const { player, tick } = obsWorld;
  const ppoCacheKey = `${ppoAction?.steer}:${ppoAction?.throttle}:${ppoAction?.brake}:${ppoAction?.gear}:${ppoAction?.nitro ?? 0}`;
  const optCacheKey = `${recognitionMode}:${options?.escapeHeading ?? ""}:${options?.nominalSteer ?? ""}:${options?.routeAction?.steer ?? ""}:${options?.routeCurveSpeedMps ?? ""}`;
  if (
    state._cachedHybridResult &&
    state._cachedHybridTick === tick &&
    state._cachedHybridScan === scan &&
    state._cachedHybridPx === player.x &&
    state._cachedHybridPz === player.z &&
    state._cachedHybridPh === player.heading &&
    state._cachedHybridPs === player.speed &&
    state._cachedHybridVisual === obsWorld.visualState &&
    state._cachedHybridPpoKey === ppoCacheKey &&
    state._cachedHybridOptKey === optCacheKey
  ) {
    return state._cachedHybridResult;
  }
  const episodeTick = tick - (obsWorld.pursuit?.startedTick ?? 0);
  const poseStalled = isV2 && isPursuitPoseStalled(obsWorld, scan);

  if (tick > state.lastTick) {
    const movedSinceScanM = state.prevScanPose
      ? Math.hypot(player.x - state.prevScanPose.x, player.z - state.prevScanPose.z)
      : 1.0;
    if ((Math.abs(player.speed ?? 0) < 1.2 || (isV2 && movedSinceScanM < 0.18)) && episodeTick > 24) {
      state.stalledScans++;
    } else if (Math.abs(player.speed ?? 0) >= 2.5 && (!isV2 || movedSinceScanM >= 0.35)) {
      state.stalledScans = 0;
    }

    if (isV2 && episodeTick > 36) {
      const anchorDist = state.stallAnchor
        ? Math.hypot(player.x - state.stallAnchor.x, player.z - state.stallAnchor.z)
        : 0;
      if (anchorDist >= 3.2 || (!poseStalled && Math.abs(player.speed ?? 0) >= 2.6)) {
        state.stallAnchor = { x: player.x, z: player.z };
        state.anchorStallScans = 0;
      } else if (Math.abs(player.speed ?? 0) < 1.6 || poseStalled) {
        state.anchorStallScans = (state.anchorStallScans ?? 0) + 1;
      }
    }

    if (isV2 && episodeTick > 24 && state.prevScanPose && state.lastAction) {
      const movedM = movedSinceScanM;
      const turnedRad = Math.abs(angleDelta(player.heading ?? 0, state.prevScanPose.heading));
      const prevSpeed = state.prevScanPose.speed ?? 0;
      const curSpeed = player.speed ?? 0;
      const signedSpeedGain = (curSpeed - prevSpeed) * (state.lastAction.gear === -1 ? -1 : 1);
      const activeGearLaunch =
        (signedSpeedGain >= 0.18 && movedM >= 0.015 && !poseStalled) || (movedM >= 0.22 && Math.abs(curSpeed) >= 1.2);
      if (movedM >= 1.2) {
        state.wedgeCounts = {};
        state.wedgedUntilTick = {};
        state.revFailScans = 0;
        state.fwdFailScans = 0;
      } else if ((state.lastAction.throttle ?? 0) >= 0.18 && (state.lastAction.brake ?? 0) === 0) {
        if (state.lastAction.gear === -1) {
          if (movedM < 0.09 && turnedRad < 0.028 && !activeGearLaunch) {
            state.revFailScans = (state.revFailScans ?? 0) + 1;
            state.revFailTick = tick;
            state.revBlockedRearM = state.lastRearClearM ?? 0;
            if (state.revFailScans >= 2 && state.unpinCommit?.gear === -1) {
              state.unpinCommit = null;
            }
          } else if (movedM >= 0.24 || activeGearLaunch) {
            state.revFailScans = 0;
            if (movedM >= 0.35) state.fwdFailScans = 0;
          }
        } else {
          if ((movedM < 0.16 && Math.abs(curSpeed) < 0.55 && turnedRad < 0.035 && !activeGearLaunch) ||
              (movedM < 0.09 && turnedRad < 0.028 && !activeGearLaunch)) {
            state.fwdFailScans = (state.fwdFailScans ?? 0) + 1;
            if (state.fwdFailScans >= 2 && state.unpinCommit?.gear === 1) {
              state.unpinCommit = null;
            }
          } else if (movedM >= 0.28 || activeGearLaunch) {
            state.fwdFailScans = 0;
            state.revFailScans = 0;
          }
        }
        const wKey = wedgeBucketKey(state.lastAction);
        if (wKey) {
          if (movedM < 0.09 && turnedRad < 0.028 && !activeGearLaunch) {
            const cnt = (state.wedgeCounts[wKey] ?? 0) + 1;
            state.wedgeCounts[wKey] = cnt;
            if (cnt >= 2) {
              state.wedgedUntilTick[wKey] = tick + Math.round(1.5 / STEP);
              if (state.jTurnCommit && state.lastAction.gear === -1) {
                state.jTurnCommit = null;
              }
              if (state.unpinCommit && state.unpinCommit.gear === state.lastAction.gear) {
                state.unpinCommit = null;
              }
            }
          } else if (movedM >= 0.28 || turnedRad >= 0.07 || activeGearLaunch) {
            state.wedgeCounts[wKey] = 0;
          }
        }
      } else if (
        (!state.lastAction || state.lastAction.gear === 1) &&
        movedM < 0.09 &&
        turnedRad < 0.028 &&
        Math.abs(curSpeed) < 0.45
      ) {
        state.fwdFailScans = (state.fwdFailScans ?? 0) + 1;
        if (state.fwdFailScans >= 2 && state.unpinCommit?.gear === 1) {
          state.unpinCommit = null;
        }
      }
    } else if (isV2 && episodeTick > 24 && state.prevScanPose && !state.lastAction) {
      if (movedSinceScanM < 0.09 && Math.abs(player.speed ?? 0) < 0.45) {
        state.fwdFailScans = (state.fwdFailScans ?? 0) + 1;
      }
    }
    state.prevScanPose = {
      x: player.x,
      z: player.z,
      heading: player.heading ?? 0,
      speed: player.speed ?? 0,
    };
    const curHealth = player.health ?? 260;
    if (curHealth < (state.prevHealth ?? curHealth) - 0.05) {
      state.recentHullHitTick = tick;
    }
    state.prevHealth = curHealth;
  }

  const worldModel = buildFusedEscapeWorldModel(obsWorld, scan, state);
  worldModel.poseStalled = poseStalled;
  state.lastRearClearM = worldModel.rearClearM;
  state.lastFrontClearM = worldModel.frontClearM;
  if (isV2) {
    const forwardPinnedSwitchToRev =
      (state.fwdFailScans ?? 0) >= 2 &&
      (worldModel.frontClearM < worldModel.halfL + 1.35 || (state.fwdFailScans ?? 0) >= 4) &&
      worldModel.rearClearM >= worldModel.halfL + 0.95;
    if (forwardPinnedSwitchToRev && state.unpinCommit?.gear === 1) {
      state.unpinCommit = null;
    }
    if (
      (state.revFailScans ?? 0) > 0 &&
      ((tick - (state.revFailTick ?? -9999)) >= 54 ||
        (worldModel.rearClearM >= worldModel.halfL + (forwardPinnedSwitchToRev ? 0.95 : 1.35) &&
          worldModel.rearClearM >= (state.revBlockedRearM ?? 0) + 0.65))
    ) {
      state.revFailScans = 0;
      for (const wk of Object.keys(state.wedgedUntilTick ?? {})) {
        if (wk.startsWith("-1:")) delete state.wedgedUntilTick[wk];
      }
      for (const wk of Object.keys(state.wedgeCounts ?? {})) {
        if (wk.startsWith("-1:")) state.wedgeCounts[wk] = 0;
      }
    }
  }
  const rawSituation = recognizeEnvironmentSituation(obsWorld, worldModel, { recognitionMode });
  const tactical = selectTacticalEscapeDecision(obsWorld, worldModel, state, rawSituation, {
    recognitionMode,
  });
  if (isV2 && obsWorld.pursuit?.crazy && !obsWorld.pursuit?.survive &&
      Number.isFinite(options.escapeHeading)) {
    tactical.escapeHeading = options.escapeHeading;
    if (Math.cos(angleDelta(options.escapeHeading, player.heading ?? 0)) < 0 &&
        worldModel.rearClearM >= worldModel.halfL + 3 &&
        tactical.tacticalMode !== "PEDESTRIAN_SAFE_BYPASS" && tactical.tacticalMode !== "CHICANE_WEAVE") {
      tactical.tacticalMode = "ENCIRCLEMENT_BREAKOUT";
      tactical.tacticalScores.ENCIRCLEMENT_BREAKOUT = Math.max(tactical.tacticalScores.ENCIRCLEMENT_BREAKOUT,
        tactical.tacticalScores.OPEN_SPRINT);
      tactical.canRequestNitro = false;
      tactical.allowCurbLip = true;
    }
  }
  if (Math.abs(player.speed ?? 0) < 1) state.slowSinceTick ??= tick;
  else state.slowSinceTick = null;
  // Pinned between bodies the speed reading stays high while the car does not move at all.
  const jammed = poseStalled && Math.abs(player.speed ?? 0) >= 1.8 && episodeTick > 24;
  // The kinodynamic search owns every ordinary decision, including a short yield. A displacement unpin only
  // replaces it for a car that has made no progress for ~0.5 s and that the search cannot move on its own;
  // the search's emergency unpin is not an open trajectory.
  const searchResult = searchKinodynamicEscapeRollouts(
    obsWorld,
    worldModel,
    tactical,
    ppoAction,
    state,
    { ...options, recognitionMode },
    rawSituation,
  );
  const searchTrajectoryId = searchResult.bestTrajectory?.id;
  const searchHasCertifiedUnpin = Boolean(
    searchResult.selectedAction &&
      typeof searchTrajectoryId === "string" &&
      searchTrajectoryId.startsWith("emergency-unpin"),
  );
  const searchOpen = Boolean(
    searchResult.selectedAction && searchResult.bestTrajectory && !searchHasCertifiedUnpin,
  );
  const stalledScans = state.stalledScans ?? 0;
  const wedged = isV2 && (jammed || stalledScans >= 5);
  let unpin = null;
  let ranDisplacementUnpin = false;
  if (
    wedged &&
    !(searchOpen && !jammed && stalledScans < 6) &&
    !(searchHasCertifiedUnpin && !jammed && stalledScans < 8)
  ) {
    ranDisplacementUnpin = true;
    unpin = findDisplacementUnpin(obsWorld, worldModel, state, rawSituation, options.nominalSteer ?? 0, jammed);
  } else {
    state.displacementUnpin = null;
  }
  const search = unpin ? {
    selectedAction: unpin.action,
    bestTrajectory: {
      id: `displacement-unpin:${unpin.action.gear === -1 ? "rev" : "fwd"}`,
      family: "displacement-unpin",
      allowCurbLip: true,
      allowPoliceUnpin: true,
      endPose: unpin.endPose,
      forwardOrEscapeDisplacementM: unpin.progress,
      terminalSpeedMps: Math.abs(unpin.endPose.speed),
      score: unpin.score,
      horizonSeconds: 11 * ROLLOUT_DT,
    },
  } : searchResult;

  let appliedAction = search.selectedAction;
  let reason = null;
  let maneuver = "hybrid-ppo-cruise";

  if (appliedAction) {
    if (appliedAction.gear === -1) {
      reason = "PREDICTIVE_REVERSE_ESCAPE";
      maneuver = "encirclement-j-turn-breakout";
    } else if (unpin) {
      reason = "PREDICTIVE_EVADE_LANE";
      maneuver = "displacement-unpin";
    } else if (tactical.tacticalMode === "ENCIRCLEMENT_BREAKOUT" && appliedAction.brake > 0) {
      reason = "PREDICTIVE_TRAFFIC_BRAKE";
      maneuver = "sealed-barricade-decel-to-j-turn";
    } else if (search.bestTrajectory?.family === "interceptor-sidestep") {
      reason = "PREDICTIVE_EVADE_LANE";
      maneuver = "interceptor-sidestep";
    } else if (search.bestTrajectory?.family === "labyrinth-chain") {
      reason = "PREDICTIVE_EVADE_LANE";
      maneuver = "multi-stage-labyrinth-weave";
    } else if (
      tactical.tacticalMode === "CHICANE_WEAVE" ||
      search.bestTrajectory?.family === "s-chicane"
    ) {
      reason = "PREDICTIVE_EVADE_LANE";
      maneuver = "two-stage-chicane-weave";
    } else if (search.bestTrajectory?.family === "ray-gap") {
      reason = "PREDICTIVE_EVADE_LANE";
      maneuver = "visual-ray-gap-escape";
    } else if (search.bestTrajectory?.family === "slip-timing") {
      reason = appliedAction.brake > 0 ? "PREDICTIVE_TRAFFIC_BRAKE" : "PREDICTIVE_EVADE_LANE";
      maneuver = "timed-slip-gap-escape";
    } else if (tactical.tacticalMode === "OPEN_SPRINT") {
      reason = null;
      maneuver = search.usedPpoFusion ? "ppo-open-sprint" : "hybrid-open-sprint";
    } else if (tactical.tacticalMode === "PEDESTRIAN_SAFE_BYPASS") {
      reason = Math.abs(appliedAction.steer) > 0.08 ? "PREDICTIVE_EVADE_LANE" : null;
      maneuver = "pedestrian-safe-bypass";
    } else if (tactical.tacticalMode === "LOS_EVASIVE_TURN") {
      reason = "PREDICTIVE_EVADE_LANE";
      maneuver = "los-evasive-turn";
    } else if (Math.abs(appliedAction.steer - (options.nominalSteer ?? 0)) > 0.10) {
      reason = "PREDICTIVE_EVADE_LANE";
      maneuver = "s-curve-gap-thread";
    } else if (search.usedPpoFusion) {
      reason = null;
      maneuver = "ppo-policy-fusion";
    }
  }

  state.lastTick = tick;
  state.lastTacticalMode = tactical.tacticalMode;

  const bestSummary = search.bestTrajectory
    ? {
        id: search.bestTrajectory.id,
        family: search.bestTrajectory.family,
        score: search.bestTrajectory.score,
        displacementM: Math.hypot((search.bestTrajectory.predictedEndPose ?? search.bestTrajectory.endPose).x - player.x,
          (search.bestTrajectory.predictedEndPose ?? search.bestTrajectory.endPose).z - player.z),
        progressScoreM: search.bestTrajectory.forwardOrEscapeDisplacementM,
        horizonSeconds: search.bestTrajectory.horizonSeconds ?? ROLLOUT_STEPS * ROLLOUT_DT,
        pocketExitGainM: search.bestTrajectory.displacementFromPocketOriginM,
        terminalSpeedMps: search.bestTrajectory.predictedEndPose
          ? Math.abs(search.bestTrajectory.predictedEndPose.speed) : search.bestTrajectory.terminalSpeedMps,
        minClearanceM: search.bestTrajectory.predictedEndPose ? null : search.bestTrajectory.minObstacleClearanceM,
        openHorizonRayM: search.bestTrajectory.openHorizonRayM,
        usedPpoFusion: search.usedPpoFusion,
        modelPreserved: Boolean(search.bestTrajectory.modelPreserved),
        candidateCount: search.candidateCount,
        feasibleCount: search.feasibleCount,
        proposedAction: search.selectedAction ? { ...search.selectedAction } : null,
      }
    : null;

  const situation = {
    recognitionMode: rawSituation.recognitionMode,
    recognizedHazard:
      state.sealedTrap && rawSituation.recognizedHazard === "open-corridor"
        ? "sealed-barricade"
        : rawSituation.recognizedHazard,
    forwardCorridorSealed: Boolean(
      rawSituation.forwardCorridorSealed || state.sealedTrap || state.jTurnCommit?.fromSealedBarricade,
    ),
    sealDistanceM: rawSituation.sealDistanceM,
    branchBeforeSeal: rawSituation.branchBeforeSeal,
    chicanePlan: tactical.effectiveChicane ?? rawSituation.chicanePlan,
    labyrinthPath: rawSituation.labyrinthPath,
    multiGateBlockage: rawSituation.multiGateBlockage,
    threatTtc: rawSituation.threatTtc,
    slipWindow: rawSituation.slipWindow,
    vehicleBoxCount: rawSituation.vehicleBoxCount,
    corridorSlices: rawSituation.corridorSlices,
  };

  const finalNitroAudit = appliedAction
    ? decideTacticalNitro(obsWorld, worldModel, rawSituation, appliedAction, state, {
        vehicleBoxes: isV2 ? rawSituation?.vehicleBoxes : null,
        urgency: tactical.nitroUrgency,
      })
    : null;
  const directionalPedNitroSuppressed = Boolean(finalNitroAudit?.corridor?.suppressedByPedestrian);
  const steeredCivilianBlocked = Boolean(finalNitroAudit?.corridor?.suppressedByCivilian);
  let nitroReason = finalNitroAudit?.reason ?? null;
  if (finalNitroAudit?.nitro === 1) {
    if (!(appliedAction.nitro >= 0.5) || appliedAction.throttle !== finalNitroAudit.actionWithNitro.throttle) {
      const checked = guardDispatchAction(obsWorld, finalNitroAudit.actionWithNitro, {
        allowCurbLip: Boolean(search.bestTrajectory?.allowCurbLip ?? tactical.allowCurbLip),
        allowPoliceUnpin: Boolean(search.bestTrajectory?.allowPoliceUnpin),
      });
      if (!checked.reason && checked.action.nitro >= 0.5) appliedAction = checked.action;
      else {
        appliedAction = stripNitro(appliedAction);
        nitroReason = checked.reason ?? "shield-withheld-nitro";
      }
    }
  } else if (appliedAction?.nitro >= 0.5) {
    appliedAction = stripNitro(appliedAction);
  }
  state.lastAction = appliedAction;

  const hybridOut = {
    plannerId: isV2 ? HYBRID_ESCAPE_PLANNER_V2 : HYBRID_ESCAPE_PLANNER_ID,
    recognitionMode,
    recognizedHazard: situation.recognizedHazard,
    situation,
    feasible: Boolean(appliedAction),
    action: appliedAction,
    ppoAction,
    modelPreserved: preservesPpoSteering(appliedAction, ppoAction),
    nitroUrgency: tactical.nitroUrgency,
    nitroReason,
    tacticalMode: tactical.tacticalMode,
    tacticalScores: tactical.tacticalScores,
    allowCurbLip: Boolean(search.bestTrajectory?.allowCurbLip ?? tactical.allowCurbLip),
    allowPoliceUnpin: Boolean(search.bestTrajectory?.allowPoliceUnpin),
    nitroSuppressedByPedestrian: directionalPedNitroSuppressed,
    nitroSuppressedByCivilian: steeredCivilianBlocked,
    nitroSuppressedBySteeredCivilian: steeredCivilianBlocked,
    reason,
    maneuver,
    searchBestTrajectory: bestSummary,
    cameraForecast: worldModel.cameraForecast,
    worldModel,
    _ranDisplacementUnpin: ranDisplacementUnpin,
  };
  state._cachedHybridTick = tick;
  state._cachedHybridScan = scan;
  state._cachedHybridPx = player.x;
  state._cachedHybridPz = player.z;
  state._cachedHybridPh = player.heading;
  state._cachedHybridPs = player.speed;
  state._cachedHybridVisual = obsWorld.visualState;
  state._cachedHybridPpoKey = ppoCacheKey;
  state._cachedHybridOptKey = optCacheKey;
  state._cachedHybridResult = hybridOut;
  return hybridOut;
}
