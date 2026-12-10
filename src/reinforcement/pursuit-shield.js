import { STEP, VEHICLE, clamp } from "../core/config.js";
import { angleDelta, bodyOnRoad, isDiagonalRoad, pointOnRoad, roadFrame, sweepSafe } from "../core/geometry.js";
import { METRO_CITY_CURBS, isPoseSupportedWithCurbs, sweepSafeWithCurbs } from "../core/pako-curb.js";
import { clearVehicleMotion, integrateVehicle, vehicleProbe, vehicleProbeInto } from "../core/vehicle.js";
import { HIGH_TEMPO_CHASE_PROFILE, RELENTLESS_RAM_PURSUIT, integrateGtaSlip } from "../core/pursuit-gta.js";
import {
  createPursuitCommandScratch,
  getCachedNitroBoostSpec,
  nitroBoostLimits,
  pursuitCommandInto,
} from "../core/pursuit-controls.js";
import { KING_LONG_MICROBUS_ID } from "../core/vehicle-spec.js";
import {
  PURSUIT_SCAN_RAYS,
  PURSUIT_SCAN_RANGE_M,
  PURSUIT_SCAN_TICKS,
  PURSUIT_TRACK_TTL_S,
  forecastPursuitSurface,
} from "../signal_processing/pursuit-scanner.js";
import {
  BARRIER_MARGINS_M,
  BARRIER_PROFILES,
  buildBarrierObstacles,
  evaluateBrakingBarrier,
  evaluateTrajectoryBarrier,
  curbRecoveryHeading,
  isPursuitPoseStalled,
} from "./relative-kinematics.js";

const ASPHALT_WEAVE_PROFILE = "asphalt-weave-v1";
const isAsphaltWeave = world => world?.pursuit?.gta?.config?.chaseWeavingProfile === ASPHALT_WEAVE_PROFILE;
const strippedCurbCache = new WeakMap();
const _shieldPoseA = {};
const _shieldPoseB = {};
const _barrierPoseA = {};
const _barrierPoseB = {};
const _barrierPoses = Array.from({ length: 48 }, () => ({ x: 0, z: 0, heading: 0, speed: 0, slip: 0 }));
const _shieldCmdScratch = createPursuitCommandScratch();
const _shieldBrakeActScratch = { steer: 0, throttle: 0, brake: 1, gear: 1 };
const scanOrigins = new WeakMap();
const barrierObstacleCache = new WeakMap();
const guardFrameCache = new WeakMap();
const emergencyPicks = new WeakMap();

// A scan is expressed in the ego frame at its sample instant. Recover that pose from the
// first look at the frame (exact on a fresh tick) so aged frames are not re-anchored to the
// pose the vehicle has since driven to.
function scanOriginPose(world, scan) {
  const { player, tick } = world;
  const age = Math.max(0, (tick ?? scan.tick) - scan.tick);
  const known = scanOrigins.get(scan);
  if (known && age > 0) return known;
  const speed = Number.isFinite(player.speed) ? player.speed : 0;
  const slip = Number.isFinite(player.gtaSlipMps) ? player.gtaSlipMps : 0;
  let x = player.x;
  let z = player.z;
  let heading = player.heading ?? 0;
  if (age > 0) {
    const dt = age * STEP;
    const wheelbase = player.spec?.wheelbase ?? VEHICLE.wheelbase;
    const yawRate = (speed * Math.tan(player.steer ?? 0)) / wheelbase + (player.gtaYawRate ?? 0);
    const prevHeading = heading - yawRate * dt;
    const mid = (heading + prevHeading) / 2;
    x -= (Math.sin(mid) * speed + Math.cos(mid) * slip) * dt;
    z -= (Math.cos(mid) * speed - Math.sin(mid) * slip) * dt;
    heading = prevHeading;
  }
  if (known && known.x === x && known.z === z && known.heading === heading && known.speed === speed && known.slip === slip) return known;
  const origin = { x, z, heading, speed, slip };
  scanOrigins.set(scan, origin);
  return origin;
}

// Vehicle surface velocities read from a single frame are unreliable (the visible face, and with it
// the track centre, jumps between frames). The track's own position history is not: associate each
// fresh civilian track with the nearest earlier one and fit a line through the last second.
const CIV_HISTORY_S = 1.0;
const CIV_MIN_SPAN_S = 0.25;
const CIV_FIT_RMS_M = 0.9;
const CIV_GATE_BASE_M = 2.5;
const CIV_GATE_DRIFT_MPS = 6;
const CIV_FORGET_S = 0.8;
const BARRIER_STATIC_ROAD_MARGIN_M = -0.8;
// A pedestrian standing at the carriageway edge is a Nitro hazard exactly as one on it.
const NITRO_PED_EDGE_MARGIN_M = -0.9;
const civilianMotionMemory = new WeakMap();
const civilianMotionByScan = new WeakMap();

function fitCivilianMotion(entry) {
  const samples = entry.samples;
  const n = samples.length;
  entry.fit = false;
  if (n < 3 || samples[n - 1].t - samples[0].t < CIV_MIN_SPAN_S) return;
  let mt = 0, mx = 0, mz = 0;
  for (let i = 0; i < n; i++) {
    mt += samples[i].t;
    mx += samples[i].x;
    mz += samples[i].z;
  }
  mt /= n;
  mx /= n;
  mz /= n;
  let stt = 0, stx = 0, stz = 0;
  for (let i = 0; i < n; i++) {
    const dt = samples[i].t - mt;
    stt += dt * dt;
    stx += dt * (samples[i].x - mx);
    stz += dt * (samples[i].z - mz);
  }
  if (stt <= 1e-9) return;
  const vx = stx / stt;
  const vz = stz / stt;
  let sse = 0;
  for (let i = 0; i < n; i++) {
    const dt = samples[i].t - mt;
    sse += (samples[i].x - (mx + vx * dt)) ** 2 + (samples[i].z - (mz + vz * dt)) ** 2;
  }
  if (Math.sqrt(sse / n) > CIV_FIT_RMS_M) return;
  entry.vx = vx;
  entry.vz = vz;
  entry.fit = true;
}

// Position-history velocity per scan track index (null where no trustworthy history exists yet).
function civilianTrackMotion(world, scan, origin) {
  let motion = civilianMotionByScan.get(scan);
  if (motion) return motion;
  motion = new Array(scan.tracks.length).fill(null);
  civilianMotionByScan.set(scan, motion);
  const key = world.pursuit?.gta;
  if (!key || typeof key !== "object") return motion;
  let memory = civilianMotionMemory.get(key);
  if (!memory || scan.tick < memory.tick) {
    memory = { tick: scan.tick, entries: [] };
    civilianMotionMemory.set(key, memory);
  }
  const sinH = Math.sin(origin.heading);
  const cosH = Math.cos(origin.heading);
  const claimed = new Set();
  const nowS = scan.tick * STEP;
  for (let i = 0; i < scan.tracks.length; i++) {
    const track = scan.tracks[i];
    if (track.kind !== "civilian" || track.ageS !== 0) continue;
    const x = Number.isFinite(track.observedXM) ? track.observedXM : origin.x + track.rightM * cosH + track.forwardM * sinH;
    const z = Number.isFinite(track.observedZM) ? track.observedZM : origin.z - track.rightM * sinH + track.forwardM * cosH;
    let match = null;
    let matchD = Infinity;
    for (const entry of memory.entries) {
      if (claimed.has(entry)) continue;
      const dt = nowS - entry.samples[entry.samples.length - 1].t;
      if (dt <= 0) continue;
      const last = entry.samples[entry.samples.length - 1];
      const d = Math.hypot(x - (last.x + (entry.fit ? entry.vx * dt : 0)), z - (last.z + (entry.fit ? entry.vz * dt : 0)));
      if (d < matchD && d <= CIV_GATE_BASE_M + CIV_GATE_DRIFT_MPS * dt) {
        match = entry;
        matchD = d;
      }
    }
    if (!match) {
      match = { samples: [], vx: 0, vz: 0, fit: false };
      memory.entries.push(match);
    }
    claimed.add(match);
    match.samples.push({ t: nowS, x, z });
    while (match.samples.length > 2 && match.samples[0].t < nowS - CIV_HISTORY_S) match.samples.shift();
    fitCivilianMotion(match);
    if (match.fit) motion[i] = { vx: match.vx, vz: match.vz };
  }
  memory.entries = memory.entries
    .filter((entry) => nowS - entry.samples[entry.samples.length - 1].t <= CIV_FORGET_S)
    .slice(-24);
  memory.tick = scan.tick;
  return motion;
}

function resetShieldPose(target, otherBuf, startProbe, player) {
  vehicleProbeInto(startProbe, startProbe.speed, target);
  vehicleProbeInto(startProbe, startProbe.speed, otherBuf);
  target.gtaSlipMps = player.gtaSlipMps;
  target.gtaYawRate = player.gtaYawRate;
  otherBuf.gtaSlipMps = player.gtaSlipMps;
  otherBuf.gtaYawRate = player.gtaYawRate;
  clearVehicleMotion(target);
  clearVehicleMotion(otherBuf);
  return target;
}

function effectiveShieldCurb(rawCurb, asphaltWeave) {
  if (!asphaltWeave || !rawCurb || typeof rawCurb !== "object") return rawCurb;
  if (!Array.isArray(rawCurb.courtyards) || rawCurb.courtyards.length === 0) return rawCurb;
  let stripped = strippedCurbCache.get(rawCurb);
  if (!stripped) {
    stripped = Object.freeze({ ...rawCurb, courtyards: Object.freeze([]) });
    strippedCurbCache.set(rawCurb, stripped);
  }
  return stripped;
}

function nearestRoadHeadingForShield(pose, roads) {
  if (!roads?.length) return null;
  let bestHeading = null;
  let bestCost = Infinity;
  const px = pose.x;
  const pz = pose.z;
  const pHeading = pose.heading;
  for (let i = 0; i < roads.length; i++) {
    const r = roads[i];
    if (!r || r.parkingBay || r.supportApron) continue;
    const frame = roadFrame(r);
    const revH = Math.atan2(-frame.ux, -frame.uz);
    const dFwd = Math.abs(angleDelta(frame.heading, pHeading));
    const dRev = Math.abs(angleDelta(revH, pHeading));
    const angErr = dFwd <= dRev ? dFwd : dRev;
    if (angErr > 1.15) continue;
    let along, absLateral;
    if (r.axis === "z") {
      along = pz;
      absLateral = Math.abs(r.fixed - px);
    } else if (r.axis === "x") {
      along = px;
      absLateral = Math.abs(pz - r.fixed);
    } else {
      const dx = px - r.x1;
      const dz = pz - r.z1;
      along = dx * r.ux + dz * r.uz;
      absLateral = Math.abs(dx * -r.uz + dz * r.ux);
    }
    const hw = (r.width ?? 8) * 0.5;
    const alongEx = along < frame.minAlong ? frame.minAlong - along
      : along > frame.maxAlong ? along - frame.maxAlong : 0;
    if (alongEx > hw + 2.0) continue;
    const latEx = absLateral > hw ? absLateral - hw : 0;
    if (latEx > 3.2) continue;
    const cost = angErr * 6.0 + latEx * 1.5 + alongEx * 0.5;
    if (cost < bestCost) {
      bestCost = cost;
      bestHeading = dFwd <= dRev ? frame.heading : revH;
    }
  }
  return bestHeading;
}

const kinds = new Set(["static", "civilian", "pedestrian", "police"]);
const verifiedFrames = new WeakSet();
const trafficHistory = new WeakMap();
const angleStep = Math.PI * 2 / PURSUIT_SCAN_RAYS;
const LOCAL_NITRO_SPEC = Object.freeze({
  speedMultiplier: 1.34,
  accelMultiplier: 1.72,
  maxBoostSpeedMps: 38.5,
  minEngageCharge: 0.18,
});

function stripNitro(action) {
  if (!action || !Object.prototype.hasOwnProperty.call(action, "nitro")) return action;
  const { steer, throttle, brake, gear } = action;
  return { steer, throttle, brake, gear };
}

function defineVerdictAction(verdict, getter) {
  Object.defineProperty(verdict, "action", {
    enumerable: true,
    configurable: true,
    get() {
      const action = getter();
      Object.defineProperty(verdict, "action", { value: action, enumerable: true, writable: true, configurable: true });
      return action;
    },
  });
  return verdict;
}

// A veto whose braking action is only worked out when somebody reads it. The pose it was derived
// for is captured: a stale read (after the world moved on) degrades to plain full braking.
function lazyStopVerdict(world, reason, clean, compute) {
  const { player, tick } = world;
  const { x, z, heading, speed } = player;
  return defineVerdictAction({ reason }, () =>
    world.tick === tick && player.x === x && player.z === z && player.heading === heading && player.speed === speed
      ? compute()
      : { ...clean, throttle: 0, brake: 1 });
}

// Independent copy of a (possibly lazy) verdict: the cached original is never handed out.
function cloneVerdict(verdict) {
  const copy = {};
  for (const key of Object.keys(verdict)) if (key !== "action") copy[key] = verdict[key];
  return defineVerdictAction(copy, () => ({ ...verdict.action }));
}

const _base4Scratch = { steer: 0, throttle: 0, brake: 0, gear: 1 };

// Advance a private pose with the same actuator the live City step uses: a Nitro request is
// both commanded and integrated with the boosted plant, never replaced by an implicit stop.
function stepShieldPoseInto(pose, action, dt, out) {
  _base4Scratch.steer = action.steer;
  _base4Scratch.throttle = action.throttle;
  _base4Scratch.brake = action.brake;
  _base4Scratch.gear = action.gear;
  const boosted = (action?.nitro ?? 0) >= 0.5 && action.brake === 0 && action.gear === 1 && action.throttle > 0;
  if (!boosted) {
    return integrateVehicle(pose, pursuitCommandInto(pose, _base4Scratch, dt, null, _shieldCmdScratch), dt, out);
  }
  const origSpec = pose.spec;
  const origMaxSpeed = pose.maxSpeed;
  const limits = nitroBoostLimits(pose);
  pose.spec = getCachedNitroBoostSpec(
    origSpec ?? VEHICLE,
    limits.accelMultiplier,
    pose.vehicleModel === KING_LONG_MICROBUS_ID,
  );
  pose.maxSpeed = limits.maxSpeed;
  const next = integrateVehicle(pose, pursuitCommandInto(pose, _base4Scratch, dt, null, _shieldCmdScratch), dt, out);
  pose.spec = origSpec;
  pose.maxSpeed = origMaxSpeed;
  return next;
}

function hasPedestrianNitroHazard(world, scan, reach, steerNorm = 0) {
  if (world?.pursuit?.frozenDriver?._faultIgnorePedestrianCollisionOnly) return false;
  const { player, visualState } = world;
  const asphaltWeave = isAsphaltWeave(world);
  const halfW = (player.width ?? 1.85) * 0.5;
  const halfL = (player.length ?? 4.2) * 0.5;
  const clampedSteer = clamp(Number.isFinite(steerNorm) ? steerNorm : 0, -1, 1);
  const drivingRoads = world.drivingRoads ?? world.district?.drivingRoads ?? world.roads ?? null;
  const egoOnAsphalt = Boolean(drivingRoads?.length && bodyOnRoad(player, drivingRoads));
  const inHazardZone = (right, forward) => {
    if (!Number.isFinite(right) || !Number.isFinite(forward)) return false;
    if (!asphaltWeave) {
      if (Math.hypot(right, forward) <= Math.max(14.0, reach + 4)) return true;
      return (
        forward >= -1.0 &&
        forward <= 42.0 &&
        Math.abs(right) <= halfW + 4.8 + Math.max(0, forward) * 0.16
      );
    }
    // In live asphalt-weave pursuits, pedestrians strictly behind the rear bumper
    // cannot be struck by forward Nitro acceleration (separation strictly increases).
    if (forward < -(halfL + 1.35)) return false;
    if (Math.hypot(right, forward) <= halfW + 3.2) return true;
    if (forward < -1.2 || forward > 42.0) return false;
    const fwdPos = Math.max(0, forward);
    // Far pedestrians matter only where the car can actually be a few metres sideways by then.
    const curveShift = clampedSteer * Math.min(0.20 * fwdPos, 4.0);
    const steeredBand = halfW + 2.6 + fwdPos * 0.07;
    const straightBand = halfW + 2.4 + fwdPos * 0.05;
    return Math.abs(right - curveShift) <= steeredBand || Math.abs(right) <= straightBand;
  };

  for (let i = 0; i < scan.rays.length; i++) {
    const ray = scan.rays[i];
    if (ray.kind !== "pedestrian") continue;
    const angle = i * angleStep;
    const right = ray.rangeM * Math.sin(angle);
    const forward = ray.rangeM * Math.cos(angle);
    if (
      egoOnAsphalt &&
      Math.hypot(right, forward) > halfW + 1.15 &&
      isPedestrianOffAsphalt(player, right, forward, 0, 0, drivingRoads, NITRO_PED_EDGE_MARGIN_M)
    ) {
      continue;
    }
    if (inHazardZone(right, forward)) return true;
  }
  for (const track of scan.tracks) {
    if (track.kind !== "pedestrian") continue;
    const freshMotion = track.motionKnown && track.ageS === 0;
    const vx = freshMotion ? track.rightMps + (player.gtaSlipMps ?? 0) : 0;
    const vz = freshMotion ? track.forwardMps + (player.speed ?? 0) : 0;
    if (
      egoOnAsphalt &&
      Math.hypot(track.rightM, track.forwardM) > halfW + 1.15 &&
      isPedestrianOffAsphalt(player, track.rightM, track.forwardM, vx, vz, drivingRoads, NITRO_PED_EDGE_MARGIN_M)
    ) {
      continue;
    }
    if (inHazardZone(track.rightM, track.forwardM)) return true;
    if (freshMotion) {
      if (Math.hypot(vx, vz) <= 5.5) {
        for (const t of [0.4, 0.9, 1.4]) {
          if (inHazardZone(track.rightM + vx * t, track.forwardM + vz * t)) return true;
        }
      }
    }
  }
  if (visualState && visualState.available !== false) {
    if (visualState.decision?.available === true && visualState.decision.brake === true) return true;
    const c0 = Math.cos(player.heading ?? 0);
    const s0 = Math.sin(player.heading ?? 0);
    const worldPtOffAsphalt = (wx, wz) =>
      egoOnAsphalt &&
      Math.hypot(wx - player.x, wz - player.z) > halfW + 1.25 &&
      !pointOnRoad({ x: wx, z: wz }, drivingRoads, NITRO_PED_EDGE_MARGIN_M);
    if (Array.isArray(visualState.forecasts)) {
      for (const item of visualState.forecasts) {
        if (!item || (item.label && item.label !== "person") || item.qualified === false) continue;
        if (Array.isArray(item.points)) {
          for (const pt of item.points) {
            if ((pt?.secondsAhead ?? 0) > 1.6 + 1e-6) continue;
            const wx = pt?.x ?? pt?.xM;
            const wz = pt?.z ?? pt?.zM;
            if (Number.isFinite(wx) && Number.isFinite(wz)) {
              if (worldPtOffAsphalt(wx, wz)) continue;
              const dx = wx - player.x, dz = wz - player.z;
              if (inHazardZone(dx * c0 - dz * s0, dx * s0 + dz * c0)) return true;
            } else if (inHazardZone(pt?.rightM, pt?.forwardM)) return true;
          }
        }
        const wx = item.x ?? item.xM, wz = item.z ?? item.zM;
        if (Number.isFinite(wx) && Number.isFinite(wz)) {
          if (!worldPtOffAsphalt(wx, wz)) {
            const dx = wx - player.x, dz = wz - player.z;
            if (inHazardZone(dx * c0 - dz * s0, dx * s0 + dz * c0)) return true;
          }
        } else if (inHazardZone(item.lateralM ?? item.rightM, item.longitudinalM ?? item.forwardM)) {
          return true;
        }
      }
    }
    if (Array.isArray(visualState.tracks)) {
      for (const tr of visualState.tracks) {
        if (!tr || (tr.label && tr.label !== "person")) continue;
        const wx = tr.position?.x ?? tr.x ?? tr.xM;
        const wz = tr.position?.z ?? tr.z ?? tr.zM;
        if (Number.isFinite(wx) && Number.isFinite(wz)) {
          if (worldPtOffAsphalt(wx, wz)) continue;
          const dx = wx - player.x, dz = wz - player.z;
          if (inHazardZone(dx * c0 - dz * s0, dx * s0 + dz * c0)) return true;
        } else if (inHazardZone(tr.lateralM ?? tr.rightM, tr.longitudinalM ?? tr.forwardM)) {
          return true;
        }
      }
    }
  }
  return false;
}

// A vehicle just ahead of a boosted car blinds the scan to everything behind it, and Nitro cannot
// gain anything against it. Live pursuits keep Nitro off while the lane is blocked this close.
const NITRO_BLIND_REACH_M = 8;
const NITRO_BLIND_BAND_M = 0.85;

function isNitroLaneBlinded(world, scan, steer) {
  const { player } = world;
  const band = (player.width ?? 1.85) * 0.5 + NITRO_BLIND_BAND_M;
  const steerRad = steer * (player.spec?.maxSteer ?? VEHICLE.maxSteer);
  const curvature = Math.abs(steer) >= 0.18
    ? Math.tan(0.75 * steerRad + 0.25 * (player.steer ?? 0)) / (player.spec?.wheelbase ?? VEHICLE.wheelbase)
    : 0;
  const blocksPath = (right, forward) => forward >= 0.5 && forward <= NITRO_BLIND_REACH_M &&
    Math.abs(right - 0.5 * curvature * forward * forward) <= band;
  for (let i = 0; i < scan.rays.length; i++) {
    const ray = scan.rays[i];
    if (ray.kind !== "civilian" && ray.kind !== "police") continue;
    const angle = i * angleStep;
    const forward = ray.rangeM * Math.cos(angle);
    if (blocksPath(ray.rangeM * Math.sin(angle), forward)) return true;
  }
  for (const track of scan.tracks) {
    if (track.kind !== "civilian" && track.kind !== "police") continue;
    if (blocksPath(track.rightM, track.forwardM)) return true;
  }
  return false;
}

export function requireDispatchScan({ pursuit, tick }) {
  const scan = pursuit?.gta?.scan;
  const ageTicks = tick - scan?.tick;
  if (!scan || !Number.isSafeInteger(scan.tick) || scan.tick < 0 ||
      !Number.isInteger(ageTicks) || ageTicks < 0 || ageTicks >= PURSUIT_SCAN_TICKS)
    throw Object.assign(new Error("Pursuit brake guard needs a current scan"), { code: "STALE_OBSERVATION" });
  if (!verifiedFrames.has(scan)) {
    if (!Object.isFrozen(scan) || !Array.isArray(scan.rays) || !Object.isFrozen(scan.rays) ||
        scan.rays.length !== PURSUIT_SCAN_RAYS || !Array.isArray(scan.tracks) || !Object.isFrozen(scan.tracks) ||
        scan.rays.some(ray => !ray || !Object.isFrozen(ray) ||
          (ray.kind !== "none" && !kinds.has(ray.kind)) ||
          !Number.isFinite(ray.rangeM) || ray.rangeM < 0 || ray.rangeM > PURSUIT_SCAN_RANGE_M) ||
        scan.tracks.some(track => !track || !Object.isFrozen(track) || !kinds.has(track.kind) ||
          ![track.rightM, track.forwardM, track.rightMps, track.forwardMps, track.ageS].every(Number.isFinite) ||
          track.ageS < 0 || track.ageS > PURSUIT_TRACK_TTL_S || typeof track.motionKnown !== "boolean" ||
          (track.ttcS !== null && (!Number.isFinite(track.ttcS) || track.ttcS < 0))))
      throw new Error("Malformed pursuit scan");
    verifiedFrames.add(scan);
  }
  return scan;
}

function nearObservedSegment(point, frame) {
  for (let i = 0; i < frame.length; i++) {
    const a = frame[i], b = frame[(i + 1) % frame.length];
    if (!a || !b) continue;
    const dx = b.x - a.x, dz = b.z - a.z, length = Math.hypot(dx, dz);
    if (length < .02 || length > .9) continue;
    const t = ((point.x - a.x) * dx + (point.z - a.z) * dz) / (length * length);
    if (t >= -.14 / length && t <= 1 + .14 / length &&
        Math.hypot(a.x + t * dx - point.x, a.z + t * dz - point.z) <= .075) return true;
  }
  return false;
}

function measuredLoadingTraffic(world, scan) {
  if (world.tick !== scan.tick) return null;
  const { player, pursuit } = world;
  const histKey = pursuit?.gta ?? pursuit;
  const old = trafficHistory.get(histKey);
  if (old?.tick === scan.tick) return old;
  const frames = old?.tick === scan.tick - PURSUIT_SCAN_TICKS ? old.frames.slice(-2) : [];
  const points = scan.rays.map((ray, i) => {
    if (ray.kind !== "civilian" || ray.rangeM > 14) return null;
    const heading = player.heading + i * angleStep;
    return { x: player.x + Math.sin(heading) * ray.rangeM, z: player.z + Math.cos(heading) * ray.rangeM };
  });
  // Compare returns in a common odometry frame, not changing ray indices or
  // simulator vehicle centers. A changing or occluded face stays uncertain.
  const current = { tick: scan.tick, frames: [...frames, points], stable: i => {
    const point = points[i];
    return Boolean(point && frames.length === 2 && frames.every(frame => nearObservedSegment(point, frame)));
  } };
  trafficHistory.set(histKey, current);
  return current;
}

function pointToBoxDistance(px, pz, box) {
  const dx = px - box.x, dz = pz - box.z;
  const c = Math.cos(box.heading ?? 0), s = Math.sin(box.heading ?? 0);
  const right = Math.abs(dx * c - dz * s) - box.width / 2;
  const forward = Math.abs(dx * s + dz * c) - box.length / 2;
  if (right <= 0 && forward <= 0) return Math.max(right, forward);
  return Math.hypot(Math.max(0, right), Math.max(0, forward));
}

function shieldOffRoadDistanceM(p, roads) {
  if (!roads?.length) return 0;
  const x = p.x, z = p.z;
  let best = Infinity;
  for (let i = 0; i < roads.length; i++) {
    const road = roads[i];
    if (!road) continue;
    const hw = (road.width ?? 8) * 0.5;
    let latOut = 0, alongOut = 0;
    if (isDiagonalRoad(road)) {
      const dx = x - road.x1, dz = z - road.z1;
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

const sweepReturnsCache = new WeakMap();

function getCachedSweepReturns(scan, player, origin, startProbe, reach, includeTraffic, cityCurbs, ignorePedCollision) {
  let byKey = sweepReturnsCache.get(scan);
  if (!byKey) {
    byKey = new Map();
    sweepReturnsCache.set(scan, byKey);
  }
  const key = `${reach}:${includeTraffic ? 1 : 0}:${cityCurbs ? 1 : 0}:${ignorePedCollision ? 1 : 0}:${player.x}:${player.z}:${player.heading}:${origin.x}:${origin.z}:${origin.heading}`;
  let cached = byKey.get(key);
  if (cached) return cached;
  const returns = [];
  const alreadyClose = [];
  const halfSin = Math.sin(angleStep / 2);
  const nowSin = Math.sin(player.heading ?? 0);
  const nowCos = Math.cos(player.heading ?? 0);
  for (let i = 0; i < scan.rays.length; i++) {
    const ray = scan.rays[i];
    if (ray.kind === "none" || (ignorePedCollision && ray.kind === "pedestrian") ||
        (ray.kind !== "static" && !includeTraffic) ||
        ray.rangeM > reach + player.length + 2) continue;
    const heading = origin.heading + i * angleStep;
    const point = {
      type: "pedestrian",
      kind: ray.kind,
      radius: (cityCurbs ? (ray.kind === "pedestrian" ? .06 : .01) : .10) + ray.rangeM * halfSin +
        (ray.kind === "static" ? 0 : cityCurbs ? (ray.kind === "pedestrian" ? .28 : .01) : .18),
      x: origin.x + Math.sin(heading) * ray.rangeM,
      z: origin.z + Math.cos(heading) * ray.rangeM,
    };
    const isFlankPed =
      cityCurbs &&
      ray.kind === "pedestrian" &&
      Math.abs((point.x - player.x) * nowSin + (point.z - player.z) * nowCos) < player.length / 2 - 0.28;
    const startBoxDist = cityCurbs && (ray.kind !== "pedestrian" || isFlankPed)
      ? pointToBoxDistance(point.x, point.z, startProbe)
      : Infinity;
    if (
      cityCurbs &&
      ((ray.kind !== "pedestrian" && startBoxDist <= point.radius + .22) ||
        (isFlankPed && startBoxDist > 0.08 && startBoxDist <= point.radius + .14))
    ) {
      alreadyClose.push({ point, startBoxDist });
    } else {
      returns.push(point);
    }
  }
  cached = { returns, alreadyClose };
  if (byKey.size >= 8) byKey.clear();
  byKey.set(key, cached);
  return cached;
}

function isPedestrianOffAsphalt(player, right, forward, vx, vz, drivingRoads, edgeMarginM = -0.05) {
  if (!drivingRoads?.length) return false;
  const c = Math.cos(player.heading ?? 0), s = Math.sin(player.heading ?? 0);
  const wx = player.x + right * c + forward * s;
  const wz = player.z - right * s + forward * c;
  if (pointOnRoad({ x: wx, z: wz }, drivingRoads, edgeMarginM)) return false;
  if (Math.hypot(vx, vz) > 0.2) {
    for (const t of [0.45, 0.9]) {
      const rx = right + vx * t, fz = forward + vz * t;
      const px = player.x + rx * c + fz * s;
      const pz = player.z - rx * s + fz * c;
      if (pointOnRoad({ x: px, z: pz }, drivingRoads, edgeMarginM)) return false;
    }
  }
  return true;
}

function stoppingSweep(world, scan, requested, reaction, reach, includeTraffic, options = null) {
  const { player } = world;
  const asphaltWeave = isAsphaltWeave(world);
  const ignorePedCollision = Boolean(world?.pursuit?.frozenDriver?._faultIgnorePedestrianCollisionOnly);
  const rawCurb = world.pursuit?.gta?.curb;
  const curb = effectiveShieldCurb(rawCurb, asphaltWeave);
  const cityCurbs = curb?.mode === METRO_CITY_CURBS;
  const strictAsphalt = Boolean(asphaltWeave && options?.strictAsphalt);
  const enforceCurbLip = Boolean(asphaltWeave && options?.enforceCurbLip);
  const curbLipInset = Number.isFinite(options?.curbLipMargin) ? options.curbLipMargin : -1.15;
  const startProbe = vehicleProbe(player, player.speed);
  const allowPoliceUnpin = options?.allowPoliceUnpin === true;
  const startCurbSupported =
    !cityCurbs || !world.roads?.length || isPoseSupportedWithCurbs(curb, world.roads, startProbe);
  const startOffRoadM = !startCurbSupported ? shieldOffRoadDistanceM(startProbe, world.roads) : 0;
  const allowCurbRecovery = !startCurbSupported &&
    (allowPoliceUnpin || options?.allowCurbLip || Math.abs(player.speed ?? 0) < 2.5);
  const inwardHeading = allowCurbRecovery ? curbRecoveryHeading(startProbe, world.roads) : null;
  const startInwardError = inwardHeading === null ? 0 : Math.abs(angleDelta(inwardHeading, startProbe.heading));
  const { returns: rawBaseReturns, alreadyClose: rawAlreadyClose } = getCachedSweepReturns(
    scan,
    player,
    scanOriginPose(world, scan),
    startProbe,
    reach,
    includeTraffic || !startCurbSupported,
    cityCurbs,
    ignorePedCollision,
  );
  let baseReturns = allowPoliceUnpin
    ? rawBaseReturns.filter(pt => pt.kind !== "police")
    : rawBaseReturns;
  let alreadyClose = allowPoliceUnpin
    ? rawAlreadyClose.filter(item => item.point.kind !== "police")
    : rawAlreadyClose;
  if (requested.gear === 1) {
    const sinP0 = Math.sin(player.heading ?? 0);
    const cosP0 = Math.cos(player.heading ?? 0);
    const rearCut = -(startProbe.length * 0.5 + 0.10);
    const rearLat = startProbe.width * 0.5 + 0.75;
    const notPureTailgater = (pt) => {
      if (pt.kind !== "police" && !(asphaltWeave && (player.speed ?? 0) >= 0.4 && pt.kind === "civilian")) return true;
      const dx = pt.x - player.x;
      const dz = pt.z - player.z;
      const fwd = dx * sinP0 + dz * cosP0;
      const rgt = Math.abs(dx * cosP0 - dz * sinP0);
      return !(fwd < rearCut && rgt <= rearLat);
    };
    baseReturns = baseReturns.filter(notPureTailgater);
    alreadyClose = alreadyClose.filter((item) => notPureTailgater(item.point));
  }
  const returns = options?.extraObstacles?.length
    ? baseReturns.concat(options.extraObstacles)
    : baseReturns;
  const brake = { ...stripNitro(requested), throttle: 0, brake: 1 };
  const delayTicks = Math.ceil(reaction / STEP);
  const brakingDecel = Math.max(4, player.spec?.braking ?? VEHICLE.braking);
  const isMicrobus = player.vehicleModel === KING_LONG_MICROBUS_ID;
  const cornerSafeBrake =
    !isMicrobus && player.spec?.realisticDynamics ? 0.58 : 1.0;
  const maxSweepTicks = Math.max(
    210,
    delayTicks + Math.ceil((Math.abs(player.speed ?? 0) + 14) / (brakingDecel * 0.58 * STEP)) + 30,
  );
  const lockedRoadH = world.roads?.length ? nearestRoadHeadingForShield(player, world.roads) : null;

  const runSweepVariant = (alignToRoadOnBrake, holdTicksAfterDelay = 0, lockStartRoad = false, coastDuringHold = false) => {
    let pose = resetShieldPose(_shieldPoseA, _shieldPoseB, startProbe, player);
    let nextBuf = _shieldPoseB;
    let recoveredCurbSupport = startCurbSupported;
    let prevOffRoadM = startOffRoadM;
    for (let ticksElapsed = 0; ticksElapsed < maxSweepTicks;) {
      const strideTicks = cityCurbs && ticksElapsed >= delayTicks + 4 ? 2 : 1;
      const dt = strideTicks * STEP;
      let action = ticksElapsed < delayTicks ? requested : brake;
      if (alignToRoadOnBrake && ticksElapsed >= delayTicks && world.roads?.length) {
        const roadH = lockStartRoad && lockedRoadH !== null ? lockedRoadH : nearestRoadHeadingForShield(pose, world.roads);
        if (roadH !== null) {
          const maxSteer = pose.spec?.maxSteer ?? VEHICLE.maxSteer;
          const wheelbase = pose.spec?.wheelbase ?? VEHICLE.wheelbase;
          const err = angleDelta(roadH, pose.heading);
          const inHold = holdTicksAfterDelay > 0 && ticksElapsed < delayTicks + holdTicksAfterDelay;
          const alignSteer = inHold
            ? requested.steer
            : clamp(Math.atan2(2 * wheelbase * Math.sin(err), 6.5) / maxSteer, -1, 1);
          const needsCornerGrip =
            (inHold && Math.abs(requested.steer) >= 0.08) || Math.abs(err) > 0.06;
          _shieldBrakeActScratch.steer = alignSteer;
          _shieldBrakeActScratch.throttle = 0;
          _shieldBrakeActScratch.brake =
            coastDuringHold && inHold ? 0 : needsCornerGrip ? cornerSafeBrake : 1;
          _shieldBrakeActScratch.gear = brake.gear;
          action = _shieldBrakeActScratch;
        }
      }
      const next = stepShieldPoseInto(pose, action, dt, nextBuf);
      for (let k = 0; k < strideTicks; k++) integrateGtaSlip(k === 0 ? pose : next, next);
      ticksElapsed += strideTicks;
      if (strictAsphalt) {
        if (!sweepSafe(pose, next, returns, world.roads).safe) return false;
        if (cityCurbs) {
          const sheddingOpposite = (player.speed ?? 0) * requested.gear < 0 && next.speed * (player.speed ?? 0) > 0;
          for (const item of alreadyClose) {
            const prevD = pointToBoxDistance(item.point.x, item.point.z, pose);
            const nextD = pointToBoxDistance(item.point.x, item.point.z, next);
            if (item.unpinPolice) {
              if (nextD < prevD - 0.006 && nextD < Math.min(0.03, item.startBoxDist) - 0.14) return false;
              continue;
            }
            if (nextD < Math.min(0, item.startBoxDist) - .003) return false;
            if (!sheddingOpposite && nextD < prevD - .005 && nextD < item.startBoxDist - .006) return false;
          }
        }
      } else if (cityCurbs) {
        if (Math.hypot(next.speed, next.gtaSlipMps ?? 0) > curb.maxPace + 1e-6 &&
            !bodyOnRoad(next, world.roads))
          return false;
        if (recoveredCurbSupport) {
          if (enforceCurbLip && world.roads?.length && !bodyOnRoad(next, world.roads) &&
              !pointOnRoad(next, world.roads, curbLipInset))
            return false;
          if (!sweepSafeWithCurbs(pose, next, returns, world.roads, curb).safe) return false;
        } else {
          if (!sweepSafe(pose, next, returns, null).safe) return false;
          if (isPoseSupportedWithCurbs(curb, world.roads, next)) {
            recoveredCurbSupport = true;
            prevOffRoadM = 0;
          } else {
            const curOffM = shieldOffRoadDistanceM(next, world.roads);
            if (allowCurbRecovery ? curOffM > startOffRoadM + 0.95
              : curOffM > startOffRoadM + 0.14 || curOffM > prevOffRoadM + 0.03) return false;
            prevOffRoadM = curOffM;
          }
        }
        const sheddingOpposite = (player.speed ?? 0) * requested.gear < 0 && next.speed * (player.speed ?? 0) > 0;
        for (const item of alreadyClose) {
          const prevD = pointToBoxDistance(item.point.x, item.point.z, pose);
          const nextD = pointToBoxDistance(item.point.x, item.point.z, next);
          if (item.unpinPolice) {
            if (nextD < prevD - 0.006 && nextD < Math.min(0.03, item.startBoxDist) - 0.14) return false;
            continue;
          }
          if (nextD < Math.min(0, item.startBoxDist) - .003) return false;
          if (!sheddingOpposite && nextD < prevD - .005 && nextD < item.startBoxDist - .006) return false;
        }
      } else if (!sweepSafe(pose, next, returns, world.roads).safe) return false;
      if (ticksElapsed >= delayTicks && Math.abs(next.speed) < .02 && Math.abs(next.gtaSlipMps) < .02) {
        const inwardHeadingGain = inwardHeading === null ? 0 : startInwardError - Math.abs(angleDelta(inwardHeading, next.heading));
        return recoveredCurbSupport || prevOffRoadM < startOffRoadM - (allowCurbRecovery ? 0.02 : 0.015) || inwardHeadingGain >= 0.06;
      }
      nextBuf = pose;
      pose = next;
    }
    return false;
  };

  if (runSweepVariant(false, 0, false, false)) return true;
  if (asphaltWeave && requested.gear === 1 && Math.abs(requested.steer) >= 0.04) {
    if (runSweepVariant(true, 0, true, false)) return true;
    if (runSweepVariant(true, 14, true, false)) return true;
    if (isMicrobus && Math.abs(requested.steer) >= 0.20 && runSweepVariant(true, 20, true, true)) return true;
    if (runSweepVariant(true, 24, true, false)) return true;
    if (runSweepVariant(true, 0, false, false)) return true;
    if (runSweepVariant(true, 14, false, false)) return true;
    if (runSweepVariant(true, 24, false, false)) return true;
    if (isMicrobus && Math.abs(requested.steer) >= 0.20 && runSweepVariant(true, 20, false, true)) return true;
  }
  _shieldBrakeActScratch.brake = 1;
  return false;
}

function chooseRoadSafeStopSteer(world, cleanBase) {
  const { player } = world;
  if (!world.roads?.length || Math.abs(player.speed ?? 0) <= 0.6) return cleanBase.steer;
  const startProbe = vehicleProbe(player, player.speed);
  const roadH = nearestRoadHeadingForShield(player, world.roads);
  const maxSteer = player.spec?.maxSteer ?? VEHICLE.maxSteer;
  const wheelbase = player.spec?.wheelbase ?? VEHICLE.wheelbase;
  const alignSteer = roadH !== null
    ? clamp(Math.atan2(2 * wheelbase * Math.sin(angleDelta(roadH, player.heading)), 6.0) / maxSteer, -1, 1)
    : 0;
  const candidates = [alignSteer, 0, cleanBase.steer, -0.35, 0.35, -0.7, 0.7];
  let bestSteer = alignSteer;
  let bestSteps = -1;
  for (let i = 0; i < candidates.length; i++) {
    const steer = candidates[i];
    _shieldBrakeActScratch.steer = steer;
    _shieldBrakeActScratch.brake = 1;
    _shieldBrakeActScratch.gear = cleanBase.gear;
    let pose = resetShieldPose(_shieldPoseA, _shieldPoseB, startProbe, player);
    pose.gtaSlipMps = player.gtaSlipMps ?? 0;
    pose.gtaYawRate = player.gtaYawRate ?? 0;
    let nextBuf = _shieldPoseB;
    let onRoadSteps = 0;
    let allOnRoad = true;
    for (let step = 0; step < 72; step++) {
      const next = integrateVehicle(
        pose,
        pursuitCommandInto(pose, _shieldBrakeActScratch, STEP, null, _shieldCmdScratch),
        STEP,
        nextBuf,
      );
      integrateGtaSlip(pose, next);
      if (!bodyOnRoad(next, world.roads)) {
        allOnRoad = false;
        break;
      }
      onRoadSteps++;
      nextBuf = pose;
      pose = next;
      if (Math.abs(pose.speed) < 0.03 && Math.abs(pose.gtaSlipMps ?? 0) < 0.03) break;
    }
    if (allOnRoad) return steer;
    if (onRoadSteps > bestSteps) {
      bestSteps = onRoadSteps;
      bestSteer = steer;
    }
  }
  return bestSteer;
}

let barrierAdmittedCurved = false;

// The static curb/road rule may be discharged by a full stopping sweep. Pedestrian and civilian
// constraints remain independently checked, including during low-speed patrol unpin maneuvers.
//
// `certified` marks a candidate that the live pursuit planner already rolled out against every
// observed body over its whole horizon and swept with a full stop. Braking in a straight line behind
// an interceptor closing at 20 m/s is itself the collision there, so that stop-everything veto is
// narrowed to what a rollout cannot promise: pedestrians and vehicles crossing the ego's path.
const CERTIFIED_CROSSING_MPS = 2.2;
// A surface-fitted velocity of a vehicle in its own lane still carries a lateral error of a few
// m/s; only a velocity that points well across the ego's axis is a crossing.
const CERTIFIED_CROSSING_SHARE = 0.5;
const certifiedGuardCache = new WeakMap();

const isCrossingMotion = (lateralMps, speedMps) =>
  Math.abs(lateralMps) >= CERTIFIED_CROSSING_MPS && Math.abs(lateralMps) >= CERTIFIED_CROSSING_SHARE * speedMps;

export function isCertifiedPursuit(world) {
  const pursuit = world?.pursuit;
  if (!pursuit?.frozenDriver?.evasiveControl) return false;
  const config = pursuit.gta?.config;
  if (!config) return false;
  let verdict = certifiedGuardCache.get(config);
  if (verdict === undefined) {
    verdict = config.chasePaceProfile === HIGH_TEMPO_CHASE_PROFILE &&
      config.pursuitAggression === RELENTLESS_RAM_PURSUIT &&
      config.chaseWeavingProfile === ASPHALT_WEAVE_PROFILE;
    certifiedGuardCache.set(config, verdict);
  }
  return verdict;
}

function brakingBarrierViolation(world, scan, origin, candidate, reaction, ageTicks, startProbe, drivingRoads, reachM, skipStatics = false, certified = false) {
  const profile = BARRIER_PROFILES.strict;
  const { player } = world;
  const halfW = (player.width ?? 1.85) / 2;
  const halfL = (player.length ?? 4.2) / 2;
  let frame = barrierObstacleCache.get(scan);
  if (!frame || frame.tick !== world.tick) {
    frame = { tick: world.tick, entries: new Map() };
    barrierObstacleCache.set(scan, frame);
  }
  const brakeMps2 = Math.max(4, player.spec?.braking ?? VEHICLE.braking) * 0.92;
  const slip = player.gtaSlipMps ?? 0;
  const key = `${player.x}:${player.z}:${player.heading}:${player.speed}:${slip}:${halfW}:${halfL}:${brakeMps2}:${skipStatics}:${certified}`;
  let entry = frame.entries.get(key);
  if (!entry) {
    const egoOnAsphalt = Boolean(drivingRoads?.length && bodyOnRoad(player, drivingRoads));
    const onCarriageway = skipStatics || certified
      ? () => false
      : egoOnAsphalt
        ? (x, z) => pointOnRoad({ x, z }, drivingRoads, BARRIER_STATIC_ROAD_MARGIN_M)
        : null;
    const offRoad = egoOnAsphalt
      ? (x, z, vx, vz) => {
          if (Math.hypot(x - player.x, z - player.z) <= halfW + 1.15) return null;
          if (pointOnRoad({ x, z }, drivingRoads, -0.05)) return null;
          if (Math.hypot(vx, vz) > 0.2) {
            for (const t of [0.45, 0.9]) {
              if (pointOnRoad({ x: x + vx * t, z: z + vz * t }, drivingRoads, -0.05)) return null;
            }
          }
          return { margin: profile.margins.pedestrianOffRoad, growth: 0 };
        }
      : null;
    let obstacles = buildBarrierObstacles(scan, origin, {
      classifyPedestrian: offRoad,
      relevantStatic: onCarriageway,
      civilianMotion: civilianTrackMotion(world, scan, origin),
      verifiedCivilianMotionOnly: certified,
      profile,
    });
    if (certified) {
      const sinH = Math.sin(origin.heading ?? 0);
      const cosH = Math.cos(origin.heading ?? 0);
      obstacles = obstacles.filter(o => o.kind === "pedestrian" ||
        (o.kind === "civilian" && o.moving && isCrossingMotion(o.vx * cosH - o.vz * sinH - slip, o.speed)));
    }
    const previewS = ageTicks * STEP + reaction + Math.abs(player.speed) / brakeMps2 + 1.2;
    let nearestVulnerableM = Infinity;
    for (const o of obstacles) {
      if (o.kind !== "pedestrian" && o.kind !== "civilian") continue;
      const dx = o.x - player.x, dz = o.z - player.z;
      // Include moving returns that can enter this neighbourhood during the stop.
      const t = o.speed > 0 ? clamp(-(dx * o.vx + dz * o.vz) / (o.speed * o.speed), 0, previewS) : 0;
      nearestVulnerableM = Math.min(nearestVulnerableM, Math.hypot(dx + o.vx * t, dz + o.vz * t) - o.hl - o.hw);
    }
    entry = { obstacles, nearestVulnerableM, baselineCache: new Map() };
    if (frame.entries.size >= 4) frame.entries.clear();
    frame.entries.set(key, entry);
  }
  const { obstacles, nearestVulnerableM, baselineCache } = entry;
  if (!obstacles.length) return null;

  const ticks = Math.min(_barrierPoses.length - 1, Math.max(1, Math.ceil(reaction / STEP)));
  let pose = resetShieldPose(_barrierPoseA, _barrierPoseB, startProbe, player);
  let nextBuf = _barrierPoseB;
  const first = _barrierPoses[0];
  first.x = pose.x;
  first.z = pose.z;
  first.heading = pose.heading;
  first.speed = pose.speed;
  first.slip = player.gtaSlipMps ?? 0;
  for (let j = 1; j <= ticks; j++) {
    const next = stepShieldPoseInto(pose, candidate, STEP, nextBuf);
    integrateGtaSlip(pose, next);
    const rec = _barrierPoses[j];
    rec.x = next.x;
    rec.z = next.z;
    rec.heading = next.heading;
    rec.speed = next.speed;
    rec.slip = next.gtaSlipMps ?? 0;
    nextBuf = pose;
    pose = next;
  }
  const params = {
    halfW,
    halfL,
    stepS: STEP,
    ageS: ageTicks * STEP,
    brakeMps2,
    reachM,
    brakeExtraM: profile.brakeExtraM,
    baselineCache,
  };
  const straight = evaluateBrakingBarrier(_barrierPoses, ticks + 1, obstacles, params);
  // Only a fresh frame may use the curved stop: an aged frame is never more permissive than a fresh one.
  if (!straight || straight.phase !== "brake" || ageTicks > 0) return straight;
  if (nearestVulnerableM > reachM - 4) return straight;
  if (!curvedStopClearsBarrier(world, candidate, ticks, obstacles, params, startProbe)) return straight;
  barrierAdmittedCurved = true;
  return null;
}

// Full braking removes the tyre's lateral budget, so straight-line stopping is the classical
// fallback; but the live fallback (chooseSafeBrakingAction) and the stopping sweep also stop along
// a curve: braking with the weave's steering held, or turning back toward the road. A weave around
// stopped traffic is admitted only differentially: straight braking under the very same plant must
// itself fall short, and a curved stop must keep every barrier clearance. Where straight braking
// would be fine under the live plant, the analytic straight-stop veto is conservative on purpose
// and is never overridden.
const CURVED_STOP_MAX_STEPS = 110;
const _contPoses = Array.from({ length: 48 + CURVED_STOP_MAX_STEPS + 2 }, () => ({ x: 0, z: 0, heading: 0, speed: 0, slip: 0, tauS: 0 }));
const _contAct = { steer: 0, throttle: 0, brake: 1, gear: 1 };

function stopTrajectoryViolation(player, candidate, holdTicks, startProbe, obstacles, params, plan) {
  let pose = resetShieldPose(_barrierPoseA, _barrierPoseB, startProbe, player);
  let nextBuf = _barrierPoseB;
  let n = 0;
  const record = (p, tauS) => {
    const rec = _contPoses[n++];
    rec.x = p.x;
    rec.z = p.z;
    rec.heading = p.heading;
    rec.speed = p.speed;
    rec.slip = p.gtaSlipMps ?? 0;
    rec.tauS = tauS;
  };
  record(pose, 0);
  for (let j = 1; j <= holdTicks; j++) {
    const next = stepShieldPoseInto(pose, candidate, STEP, nextBuf);
    integrateGtaSlip(pose, next);
    record(next, j * STEP);
    nextBuf = pose;
    pose = next;
  }
  const holdCount = n;
  let tick = holdTicks;
  for (let s = 0; s < CURVED_STOP_MAX_STEPS; s++) {
    let steer = plan.steer;
    let brake = plan.holdBrake;
    if (plan.roadH !== null && tick - holdTicks >= plan.holdAfter) {
      const err = angleDelta(plan.roadH, pose.heading);
      steer = clamp(Math.atan2(2 * plan.wheelbase * Math.sin(err), 6.5) / plan.maxSteer, -1, 1);
      brake = Math.abs(err) > 0.06 ? plan.cornerBrake : 1;
    }
    _contAct.steer = steer;
    _contAct.brake = brake;
    _contAct.gear = candidate.gear;
    const next = stepShieldPoseInto(pose, _contAct, 2 * STEP, nextBuf);
    integrateGtaSlip(pose, next);
    integrateGtaSlip(next, next);
    tick += 2;
    record(next, tick * STEP);
    nextBuf = pose;
    pose = next;
    if (Math.abs(pose.speed) < 0.05 && Math.abs(pose.gtaSlipMps ?? 0) < 0.05) break;
  }
  return evaluateTrajectoryBarrier(_contPoses, n, holdCount, obstacles, params);
}

function curvedStopClearsBarrier(world, candidate, holdTicks, obstacles, params, startProbe) {
  const { player } = world;
  const roadH = world.roads?.length ? nearestRoadHeadingForShield(player, world.roads) : null;
  const plan = {
    roadH: null,
    holdAfter: Infinity,
    steer: 0,
    holdBrake: 1,
    maxSteer: player.spec?.maxSteer ?? VEHICLE.maxSteer,
    wheelbase: player.spec?.wheelbase ?? VEHICLE.wheelbase,
    cornerBrake: player.vehicleModel !== KING_LONG_MICROBUS_ID && player.spec?.realisticDynamics ? 0.58 : 1.0,
  };
  if (!stopTrajectoryViolation(player, candidate, holdTicks, startProbe, obstacles, params, plan)) return false;
  plan.steer = candidate.steer;
  const variants = roadH === null
    ? [[Infinity, 1]]
    : [[Infinity, 1], [0, plan.cornerBrake], [14, plan.cornerBrake], [24, plan.cornerBrake], [24, 0.54]];
  for (let v = 0; v < variants.length; v++) {
    plan.roadH = v === 0 ? null : roadH;
    plan.holdAfter = variants[v][0];
    plan.holdBrake = variants[v][1];
    if (!stopTrajectoryViolation(player, candidate, holdTicks, startProbe, obstacles, params, plan)) return true;
  }
  return false;
}

function evaluateGuardCandidate(world, scan, ageTicks, evidence, candidate, options = null) {
  const { player } = world;
  const asphaltWeave = isAsphaltWeave(world);
  const speed = Math.abs(player.speed), direction = speed > .1 ? Math.sign(player.speed) : candidate.gear;
  const braking = player.spec?.braking ?? VEHICLE.braking;
  const reaction = (ageTicks + PURSUIT_SCAN_TICKS) * STEP + .12;
  const length = player.length / 2, width = player.width / 2;
  const boosted = (candidate.nitro ?? 0) >= 0.5 && candidate.brake === 0 && candidate.gear === 1 && candidate.throttle > 0;
  const baseDriveAccel = (player.spec?.acceleration ?? VEHICLE.acceleration) * candidate.throttle;
  const boostAccel = baseDriveAccel * LOCAL_NITRO_SPEC.accelMultiplier;
  const effectiveAccel = boosted ? boostAccel : baseDriveAccel;
  const postReactionSpeed = boosted
    ? Math.min(LOCAL_NITRO_SPEC.maxBoostSpeedMps, speed + boostAccel * reaction)
    : speed;
  const reach = boosted
    ? length + .65 + 0.5 * (speed + postReactionSpeed) * reaction + (postReactionSpeed * postReactionSpeed) / (2 * braking)
    : length + .65 + speed * reaction + speed * speed / (2 * braking);
  // Bi-directional bounce transition lobe: when player.speed has small opposite sign to candidate.gear
  // (e.g. -0.27 m/s bounce while commanding gear=1, throttle=0.95), zero-crossing occurs inside reaction
  // so obstacles in candidate.gear MUST also be guarded.
  const oppositeBounceLaunch =
    speed > 0.04 &&
    (player.speed ?? 0) * candidate.gear < 0 &&
    candidate.brake < 0.5 &&
    candidate.throttle > 0.05;
  const oppZeroDecel = Math.max(4.5, braking * 0.85 + effectiveAccel * 0.65);
  const zeroCrossS = oppositeBounceLaunch ? speed / oppZeroDecel : Infinity;
  const hasLaunchLobe = oppositeBounceLaunch && zeroCrossS < reaction + 0.08;
  const launchRemS = hasLaunchLobe ? Math.max(0.09, reaction + 0.08 - zeroCrossS) : 0;
  const launchSpeed = hasLaunchLobe
    ? Math.min(boosted ? LOCAL_NITRO_SPEC.maxBoostSpeedMps : 28.0, effectiveAccel * launchRemS)
    : 0;
  const launchReach = hasLaunchLobe
    ? length + .65 + 0.5 * launchSpeed * launchRemS + (launchSpeed * launchSpeed) / (2 * braking)
    : 0;
  const maxCheckReach = Math.max(reach, launchReach);
  const horizon = Math.min(3, reaction + Math.max(postReactionSpeed, launchSpeed) / braking);
  const sway = Math.abs(player.gtaSlipMps ?? 0) * reaction;
  const inside = (right, forward, pad = 0) => {
    if (Math.abs(right) > width + .27 + sway + pad) return false;
    const along = forward * direction;
    if (along >= 0 && along <= reach + pad) return true;
    if (hasLaunchLobe) {
      const alongLaunch = forward * candidate.gear;
      if (alongLaunch >= 0 && alongLaunch <= launchReach + pad) return true;
    }
    return false;
  };
  const flankDir = hasLaunchLobe ? candidate.gear : direction;
  const flankTurnSweepTrigger = (right, forward) => {
    if (!asphaltWeave || candidate.brake >= 1) return false;
    if (Math.abs(candidate.steer) < 0.06) return false;
    const along = forward * flankDir;
    if (along < -(length + 0.45) || along > maxCheckReach + 1.2) return false;
    const turnLat = Math.abs(candidate.steer) * 4.0;
    if (Math.abs(right) > width + 0.45 + sway + turnLat) return false;
    return right * candidate.steer > 0.03;
  };
  const startOnAsphalt = Boolean(asphaltWeave && world.roads?.length && bodyOnRoad(player, world.roads));
  const poseStalled = isPursuitPoseStalled(world, scan);
  const cityCurbs = world.pursuit?.gta?.curb?.mode === METRO_CITY_CURBS;
  const allowPoliceUnpin = options?.allowPoliceUnpin === true && cityCurbs && (speed < 2.8 || poseStalled);
  const curbLipMargin = allowPoliceUnpin || (!startOnAsphalt && (speed < 1.8 || poseStalled)) ? -1.65 : -1.15;
  const pureRearPatrol = (kind, right, forward) => candidate.gear === 1 && kind === "police" &&
    forward < -(length + 0.10) && Math.abs(right) <= width + 0.75;
  const startNearRoad = Boolean(asphaltWeave && world.roads?.length && pointOnRoad(player, world.roads, curbLipMargin));
  const strictAsphalt = startOnAsphalt && !options?.allowCurbLip;
  const enforceCurbLip = startNearRoad && Boolean(options?.allowCurbLip || !startOnAsphalt);
  const stop = reason => {
    const clean = stripNitro(candidate);
    if (options?.verdictOnly) {
      return { action: { ...clean, throttle: 0, brake: 1 }, reason };
    }
    // The emergency dodge search is the costliest part of a veto and most callers only need the
    // reason, so the braking action is derived on first read (and never for an unread verdict).
    return lazyStopVerdict(world, reason, clean, () => {
      if (
        asphaltWeave &&
        Math.abs(player.speed ?? 0) > 0.65 &&
        (reason === "civilian" || reason === "police" || reason === "static" || reason === "pedestrian")
      ) {
        return chooseSafeBrakingAction(world, scan, { ...clean, throttle: 0, brake: 1 });
      }
      let safeSteer = clean.steer;
      if (asphaltWeave && reason === "road-boundary") {
        if (startOnAsphalt) {
          safeSteer = chooseRoadSafeStopSteer(world, clean);
        } else if (world.roads?.length) {
          const roadH = nearestRoadHeadingForShield(player, world.roads);
          if (roadH !== null) {
            const maxSteer = player.spec?.maxSteer ?? VEHICLE.maxSteer;
            const wb = player.spec?.wheelbase ?? VEHICLE.wheelbase;
            safeSteer = clamp(Math.atan2(2 * wb * Math.sin(angleDelta(roadH, player.heading)), 6.0) / maxSteer, -1, 1);
          }
        }
      }
      return { ...clean, steer: safeSteer, throttle: 0, brake: 1 };
    });
  };
  let sweepReason = null;
  const extraSweepObstacles = [];
  const startProbeForExtra = vehicleProbe(player, player.speed);
  const ignorePedCollision = Boolean(world?.pursuit?.frozenDriver?._faultIgnorePedestrianCollisionOnly);
  const drivingRoads = world.drivingRoads ?? world.roads;
  const egoOnDrivingAsphalt = Boolean(drivingRoads?.length && bodyOnRoad(player, drivingRoads));
  const origin = scanOriginPose(world, scan);
  const c0 = Math.cos(origin.heading), s0 = Math.sin(origin.heading);
  const checkTurn = (ageTicks === 0 || asphaltWeave || allowPoliceUnpin) && world.roads &&
    (Math.abs(candidate.steer) >= .10 || cityCurbs);
  const pedestrianNear = !ignorePedCollision && scan.tracks.some(track => {
    if (track.kind !== "pedestrian" || Math.hypot(track.rightM, track.forwardM) >= reach + 4) return false;
    if (egoOnDrivingAsphalt && Math.hypot(track.rightM, track.forwardM) > width + 1.2 &&
        isPedestrianOffAsphalt(origin, track.rightM, track.forwardM, 0, 0, drivingRoads)) {
      return false;
    }
    return true;
  });
  const curvedEvasion = cityCurbs && (ageTicks === 0 || asphaltWeave || allowPoliceUnpin) && Boolean(world.roads);
  const canCurveAroundPed = curvedEvasion && candidate.gear === 1 && Math.abs(candidate.steer) >= 0.14;
  const canPassFlankPed = (right, forward) =>
    curvedEvasion &&
    candidate.gear === 1 &&
    Math.abs(forward) < length - 0.28 &&
    Math.abs(right) > width + 0.08 &&
    candidate.steer * right <= 0.02;
  const pushOnRoadPedObstacle = (right, forward, radius = 0.98, clampFlank = false) => {
    const wx = origin.x + right * c0 + forward * s0;
    const wz = origin.z - right * s0 + forward * c0;
    let effRadius = radius;
    const steeringAwayFromSidePed =
      curvedEvasion &&
      candidate.gear === 1 &&
      Math.abs(right) > width + 0.28 &&
      candidate.steer * right <= -0.12;
    if (clampFlank || steeringAwayFromSidePed) {
      const d0 = pointToBoxDistance(wx, wz, startProbeForExtra);
      const minSafePad = clampFlank ? 0.06 : 0.42;
      if (d0 > minSafePad && d0 < radius + 0.08) {
        effRadius = Math.max(minSafePad, d0 - (clampFlank ? 0.03 : 0.06));
      }
    }
    extraSweepObstacles.push({
      type: "pedestrian",
      kind: "pedestrian",
      radius: effRadius,
      x: wx,
      z: wz,
    });
  };
  const heavyVehicle =
    asphaltWeave &&
    (player.vehicleModel === KING_LONG_MICROBUS_ID || (player.length ?? 4.2) > 4.5 || braking < 7.2);
  const pushCivilianSweepPoints = (right0, forward0, vx, vz) => {
    const civH = Math.min(horizon, 1.6);
    const samples = heavyVehicle
      ? [Math.min(horizon, 0.24), civH * 0.65, civH]
      : [civH * 0.30, civH * 0.65, civH];
    for (let s = 0; s < samples.length; s++) {
      const rx = right0 + vx * samples[s];
      const fz = forward0 + vz * samples[s];
      // A heavy vehicle keeps tangent lane weaves free: its later samples only count once the
      // crossing vehicle has entered the corridor it is travelling through.
      if (heavyVehicle && s > 0 &&
          (Math.abs(rx) > width + 0.9 || fz * direction < -length || fz * direction > maxCheckReach)) continue;
      const wx = origin.x + rx * c0 + fz * s0;
      const wz = origin.z - rx * s0 + fz * c0;
      const d0 = pointToBoxDistance(wx, wz, startProbeForExtra);
      if (d0 > (heavyVehicle ? 0.16 : 0.12)) {
        extraSweepObstacles.push({
          type: "pedestrian",
          kind: "civilian",
          radius: heavyVehicle
            ? Math.min(s === 0 ? 0.28 : 0.40, d0 - 0.05)
            : Math.min(0.52, d0 - 0.04),
          x: wx,
          z: wz,
        });
      }
    }
  };
  const nearLoading = (index, vx = 0, vz = 0) => {
    const ray = scan.rays[index];
    return checkTurn && !pedestrianNear && direction === 1 && candidate.gear === 1 &&
      speed <= 8 && ray.kind === "civilian" && evidence?.stable(index) &&
      Math.abs(vz) <= .8 + ray.rangeM * .12 && Math.abs(vx) <= .7 + ray.rangeM * .55;
  };
  // A tracked crossing can enter the stopping space even when its current rays are clear of the SUV.
  for (const track of scan.tracks) {
    if (track.kind === "static" || (ignorePedCollision && track.kind === "pedestrian") ||
        (allowPoliceUnpin && track.kind === "police") || pureRearPatrol(track.kind, track.rightM, track.forwardM)) continue;
    const pedestrian = track.kind === "pedestrian";
    const freshMotion = track.motionKnown && (track.kind === "civilian" ? track.ageS <= 0.15 : track.ageS === 0);
    let vx = track.rightMps + (player.gtaSlipMps ?? 0);
    const vz = track.forwardMps + player.speed;
    if (pedestrian && freshMotion) {
      const sampleWidth = Math.hypot(track.rightM, track.forwardM) * .01;
      if (Math.abs(vx) * PURSUIT_SCAN_TICKS * STEP <= sampleWidth) vx = 0;
    }
    const isRearFollower = !pedestrian && direction * track.forwardM < 0 && direction * vz > 0;
    let pushedCivSweep = false;
    const flankPedOk = pedestrian && canPassFlankPed(track.rightM, track.forwardM);
    const pedOffAsphalt = pedestrian && (strictAsphalt || egoOnDrivingAsphalt) &&
      isPedestrianOffAsphalt(origin, track.rightM, track.forwardM, freshMotion ? vx : 0, freshMotion ? vz : 0, drivingRoads);
    const index = (Math.round(Math.atan2(track.rightM, track.forwardM) / angleStep) +
      PURSUIT_SCAN_RAYS) % PURSUIT_SCAN_RAYS;
    const admitSweep = (!pedestrian && curvedEvasion) ||
      (pedestrian && curvedEvasion && (pedOffAsphalt || canCurveAroundPed || flankPedOk)) ||
      (track.kind === "civilian" && freshMotion && nearLoading(index, vx, vz));
    if (inside(track.rightM, track.forwardM, (.18 + 1.2 * track.ageS) * Number(pedestrian || track.ageS > 0))) {
      if (!admitSweep) return stop(track.kind);
      sweepReason = track.kind;
      if (pedestrian && !pedOffAsphalt) {
        pushOnRoadPedObstacle(track.rightM, track.forwardM, 0.98, flankPedOk);
        if (freshMotion && Math.hypot(vx, vz) <= 5.0) {
          for (const frac of [0.35, 0.7, 1.0]) {
            const fNext = track.forwardM + vz * horizon * frac;
            const rNext = track.rightM + vx * horizon * frac;
            pushOnRoadPedObstacle(rNext, fNext, 0.92, flankPedOk && fNext < length - 0.28);
          }
        }
      } else if (pedestrian) {
        pushOnRoadPedObstacle(track.rightM, track.forwardM, 0.36);
      } else if (track.kind === "civilian" && freshMotion && !isRearFollower && !pushedCivSweep) {
        pushedCivSweep = true;
        pushCivilianSweepPoints(track.rightM, track.forwardM, vx, vz);
      }
    } else if (
      curvedEvasion &&
      (track.kind === "civilian" || (pedestrian && !pedOffAsphalt)) &&
      flankTurnSweepTrigger(track.rightM, track.forwardM)
    ) {
      sweepReason ??= track.kind;
      if (track.kind === "civilian") {
        const wx = origin.x + track.rightM * c0 + track.forwardM * s0;
        const wz = origin.z - track.rightM * s0 + track.forwardM * c0;
        const d0 = pointToBoxDistance(wx, wz, startProbeForExtra);
        if (d0 > 0.24) {
          extraSweepObstacles.push({
            type: "pedestrian",
            kind: "civilian",
            radius: Math.min(0.24, d0 - 0.05),
            x: wx,
            z: wz,
          });
        }
      }
    }
    if (!freshMotion) continue;
    // Let a closing follower stay a rear threat. Projecting it through the
    // SUV against a stationary origin would command braking into its path.
    if (isRearFollower) continue;
    for (const fraction of [.25, .5, .75, 1]) {
      const t = horizon * fraction;
      if (inside(track.rightM + vx * t, track.forwardM + vz * t, pedestrian ? .4 : .15)) {
        if (!admitSweep) return stop(track.kind);
        sweepReason = track.kind;
        if (pedestrian && !pedOffAsphalt) {
          const fNext = track.forwardM + vz * t;
          const rNext = track.rightM + vx * t;
          pushOnRoadPedObstacle(rNext, fNext, 0.92, flankPedOk && fNext < length - 0.28);
        } else if (track.kind === "civilian" && !pushedCivSweep) {
          pushedCivSweep = true;
          pushCivilianSweepPoints(track.rightM, track.forwardM, vx, vz);
        }
      }
    }
  }
  for (let i = 0; i < scan.rays.length; i++) {
    const { rangeM, kind } = scan.rays[i];
    if (kind === "none" || (ignorePedCollision && kind === "pedestrian") || (allowPoliceUnpin && kind === "police")) continue;
    const angle = i * angleStep;
    const right = rangeM * Math.sin(angle), forward = rangeM * Math.cos(angle);
    if (pureRearPatrol(kind, right, forward)) continue;
    if (!inside(right, forward, kind === "pedestrian" ? .2 : 0)) {
      if (
        curvedEvasion &&
        (kind === "civilian" || kind === "pedestrian") &&
        flankTurnSweepTrigger(right, forward)
      ) {
        const pedOff = kind === "pedestrian" && (strictAsphalt || egoOnDrivingAsphalt) &&
          isPedestrianOffAsphalt(origin, right, forward, 0, 0, drivingRoads);
        if (!pedOff) {
          sweepReason ??= kind;
          if (kind === "civilian" && rangeM <= 10.5) {
            const wx = origin.x + right * c0 + forward * s0;
            const wz = origin.z - right * s0 + forward * c0;
            const d0 = pointToBoxDistance(wx, wz, startProbeForExtra);
            if (d0 > 0.24) {
              extraSweepObstacles.push({
                type: "pedestrian",
                kind: "civilian",
                radius: Math.min(0.22, d0 - 0.05),
                x: wx,
                z: wz,
              });
            }
          }
        }
      }
      continue;
    }
    if (kind !== "static") {
      const flankPedRayOk = kind === "pedestrian" && canPassFlankPed(right, forward);
      const pedOffAsphalt = kind === "pedestrian" && (strictAsphalt || egoOnDrivingAsphalt) &&
        isPedestrianOffAsphalt(origin, right, forward, 0, 0, drivingRoads);
      const admitRaySweep = (kind !== "pedestrian" && curvedEvasion) ||
        (kind === "pedestrian" && curvedEvasion && (pedOffAsphalt || canCurveAroundPed || flankPedRayOk));
      if (!admitRaySweep && !nearLoading(i)) return stop(kind);
      if (kind === "pedestrian" && !pedOffAsphalt) pushOnRoadPedObstacle(right, forward, 0.98, flankPedRayOk);
      sweepReason = kind;
    } else sweepReason ??= "static";
  }
  const sweepReaction =
    cityCurbs &&
    (allowPoliceUnpin || (ageTicks === 0 && candidate.gear === -1)) &&
    (speed <= 2.2 || poseStalled) &&
    !pedestrianNear
      ? PURSUIT_SCAN_TICKS * STEP
      : reaction;
  const sweepOpts = asphaltWeave || extraSweepObstacles.length || options?.allowCurbLip || allowPoliceUnpin
    ? {
        strictAsphalt,
        enforceCurbLip,
        curbLipMargin,
        allowCurbLip: Boolean(options?.allowCurbLip),
        allowPoliceUnpin,
        extraObstacles: extraSweepObstacles,
      }
    : null;
  let swept = false;
  const sweep = includeTraffic => stoppingSweep(world, scan, candidate, sweepReaction, maxCheckReach, includeTraffic, sweepOpts);
  if (sweepReason) {
    if (!checkTurn || !sweep(sweepReason !== "static")) return stop(sweepReason);
    swept = true;
  } else if (asphaltWeave && world.roads?.length && candidate.brake < 1) {
    const needsCurveCheck = Math.abs(candidate.steer) >= 0.10 || (speed > 1.2 && candidate.throttle > 0);
    if ((strictAsphalt && needsCurveCheck) ||
        (enforceCurbLip && (Math.abs(candidate.steer) >= 0.10 || (!startOnAsphalt && speed > 0.5 && (candidate.throttle > 0 || candidate.brake < 0.5))))) {
      if (!sweep(false)) return stop("road-boundary");
      swept = true;
    }
  }
  // The hold-then-brake barrier is a policy-independent check of an untrusted action. Planner
  // look-ahead (verdictOnly) only ranks candidates that are certified again before submission.
  if ((asphaltWeave || cityCurbs) && !options?.verdictOnly) {
    barrierAdmittedCurved = false;
    // The legacy City curb controller already checks its supported, swept path against statics.
    // Its diagonal curb continuation must not be replaced by an analytic tangent line.
    const bypassStatics = (cityCurbs && !asphaltWeave) ||
      (swept && (sweepReason === "static" || options?.allowCurbLip || options?.allowPoliceUnpin));
    const certified = isCertifiedPursuit(world);
    const checkBarrier = skipStatics => brakingBarrierViolation(
      world, scan, origin, candidate, reaction, ageTicks, startProbeForExtra, drivingRoads,
      maxCheckReach + 8, skipStatics, certified,
    );
    let violation = checkBarrier(bypassStatics);
    if (violation?.kind === "static" && cityCurbs && Math.abs(candidate.steer) >= 0.10 &&
        (swept || ((options?.allowCurbLip || !asphaltWeave) && sweep(false)))) {
      violation = checkBarrier(true);
    }
    if (violation) return stop(violation.kind);
    if (barrierAdmittedCurved) return { action: candidate, reason: null, curvedStop: true };
  }
  return { action: candidate, reason: null };
}

export function guardDispatchAction(world, requested, options = null) {
  const scan = requireDispatchScan(world);
  const { player, tick } = world;
  let frame = guardFrameCache.get(scan);
  if (!frame || frame.tick !== tick || frame.player !== player || frame.x !== player.x || frame.z !== player.z ||
      frame.heading !== player.heading || frame.speed !== player.speed || frame.steer !== player.steer ||
      frame.slip !== player.gtaSlipMps || frame.yaw !== player.gtaYawRate || frame.spec !== player.spec ||
      frame.charge !== player.nitroCharge || frame.active !== player.nitroActive || frame.visual !== world.visualState ||
      frame.gta !== world.pursuit?.gta || frame.driver !== world.pursuit?.frozenDriver ||
      frame.ignorePedNitro !== world.pursuit?.frozenDriver?._faultIgnorePedestrianNitroOnly ||
      frame.ignorePedContact !== world.pursuit?.frozenDriver?._faultIgnorePedestrianCollisionOnly) {
    frame = { tick, player, x: player.x, z: player.z, heading: player.heading, speed: player.speed, steer: player.steer,
      slip: player.gtaSlipMps, yaw: player.gtaYawRate, spec: player.spec, charge: player.nitroCharge,
      active: player.nitroActive, visual: world.visualState, gta: world.pursuit?.gta, driver: world.pursuit?.frozenDriver,
      ignorePedNitro: world.pursuit?.frozenDriver?._faultIgnorePedestrianNitroOnly,
      ignorePedContact: world.pursuit?.frozenDriver?._faultIgnorePedestrianCollisionOnly,
      verdicts: new Map() };
    guardFrameCache.set(scan, frame);
  }
  const opts = Number(Boolean(options?.allowCurbLip)) | (Number(Boolean(options?.allowPoliceUnpin)) << 1) |
    (Number(Boolean(options?.verdictOnly)) << 2);
  const key = `${requested.steer}:${requested.throttle}:${requested.brake}:${requested.gear}:${requested.nitro}:${opts}`;
  const cached = frame.verdicts.get(key);
  if (cached) return cloneVerdict(cached);
  const verdict = guardDispatchCandidate(world, scan, requested, options);
  if (frame.verdicts.size >= 96) return verdict;
  frame.verdicts.set(key, verdict);
  return cloneVerdict(verdict);
}

function guardDispatchCandidate(world, scan, requested, options) {
  const { player, tick } = world;
  const ageTicks = tick - scan.tick;
  if (requested.brake === 1) {
    const clean = stripNitro(requested);
    if (isAsphaltWeave(world) && world.roads?.length && Math.abs(player.speed ?? 0) > 0.65) {
      return { action: chooseSafeBrakingAction(world, scan, clean), reason: null };
    }
    return { action: clean, reason: null };
  }

  const speed = Math.abs(player.speed ?? 0);
  const braking = player.spec?.braking ?? VEHICLE.braking;
  const reaction = (ageTicks + PURSUIT_SCAN_TICKS) * STEP + .12;
  const baseReach = (player.length ?? 4.2) / 2 + .65 + speed * reaction + speed * speed / (2 * braking);

  let candidate = requested;
  if ((candidate.nitro ?? 0) >= 0.5) {
    const minCharge = player.nitroActive ? 0.03 : LOCAL_NITRO_SPEC.minEngageCharge;
    const insufficientCharge = Number.isFinite(player.nitroCharge) && player.nitroCharge < minCharge;
    const pedHazard = !insufficientCharge && !world?.pursuit?.frozenDriver?._faultIgnorePedestrianNitroOnly &&
      (hasPedestrianNitroHazard(world, scan, baseReach, candidate.steer ?? 0) ||
        (isCertifiedPursuit(world) && isNitroLaneBlinded(world, scan, candidate.steer ?? 0)));
    if (insufficientCharge || pedHazard) {
      candidate = stripNitro(candidate);
    }
  }

  const evidence = measuredLoadingTraffic(world, scan);
  const verdict = evaluateGuardCandidate(world, scan, ageTicks, evidence, candidate, options);
  if (!verdict.reason && (candidate.nitro ?? 0) >= 0.5) {
    // A boosted request is never admitted where its unboosted twin is vetoed.
    const twin = guardDispatchAction(world, stripNitro(candidate), options);
    if (twin.reason) return twin;
  }
  if (verdict.reason && (candidate.nitro ?? 0) >= 0.5) {
    // Smoothly shut off Nitro before slamming full brake when unboosted driving is still safe.
    const unboostedVerdict = evaluateGuardCandidate(world, scan, ageTicks, evidence, stripNitro(candidate), options);
    if (
      verdict.reason === "pedestrian" &&
      world?.pursuit?.frozenDriver?._faultIgnorePedestrianNitroOnly &&
      !unboostedVerdict.reason
    ) {
      return { action: candidate, reason: null };
    }
    if (!unboostedVerdict.reason) return unboostedVerdict;
    return unboostedVerdict;
  }
  return verdict.curvedStop ? { action: verdict.action, reason: null } : verdict;
}

// Diagnostic view of the hold-then-brake dominance barrier for one candidate: the first
// attributable clearance shortfall, or null when the candidate keeps every observed body clear.
export function inspectBrakingBarrier(world, candidate, options = null) {
  const scan = requireDispatchScan(world);
  const { player, tick } = world;
  const ageTicks = tick - scan.tick;
  const reaction = (ageTicks + PURSUIT_SCAN_TICKS) * STEP + .12;
  const drivingRoads = world.drivingRoads ?? world.roads;
  return brakingBarrierViolation(
    world, scan, scanOriginPose(world, scan), candidate, reaction, ageTicks,
    vehicleProbe(player, player.speed), drivingRoads, 96,
  );
}

function chooseSafeBrakingAction(world, scan, baseAction) {
  const cleanBase = stripNitro(baseAction);
  const { player } = world;
  const asphaltWeave = isAsphaltWeave(world);
  const curb = effectiveShieldCurb(world.pursuit?.gta?.curb, asphaltWeave);
  const cityCurbs = curb?.mode === METRO_CITY_CURBS;
  if ((!cityCurbs && !asphaltWeave) || cleanBase.brake < 1 || Math.abs(player.speed) <= 0.65 || !world.roads)
    return cleanBase;

  const pedPoints = [];
  const civPoints = [];
  const polPoints = [];
  const statPoints = [];
  let flankCivRightSign = 0;
  const absSpd = Math.abs(player.speed ?? 0);
  const travelDir = (player.speed ?? 0) >= 0 ? 1 : -1;
  const heavyBrakePlant =
    asphaltWeave &&
    (player.vehicleModel === KING_LONG_MICROBUS_ID ||
      (player.length ?? 4.2) > 4.5 ||
      (player.spec?.braking ?? VEHICLE.braking) < 7.2);
  const realisticGrip = Boolean(player.spec?.realisticDynamics);
  const longStopPlant = Boolean(asphaltWeave && (heavyBrakePlant || realisticGrip));
  const pedLookRange = Math.min(42, Math.max(28, absSpd * 1.85 + 6));
  const civLookRange = longStopPlant ? Math.min(46, Math.max(28, absSpd * 1.85 + 8)) : 26;
  const civGapFloor = heavyBrakePlant ? 1.28 : realisticGrip ? 1.08 : 0.90;
  const flankBackCut = -((player.length ?? 4.2) * 0.5 + 0.85);
  const origin = scanOriginPose(world, scan);
  const c0 = Math.cos(origin.heading), s0 = Math.sin(origin.heading);
  const rayHalfSin = Math.sin(angleStep / 2);
  for (let i = 0; i < scan.rays.length; i++) {
    const ray = scan.rays[i];
    const maxRayRange = ray.kind === "pedestrian" ? pedLookRange : ray.kind === "civilian" ? civLookRange : 22;
    if (ray.rangeM > maxRayRange) continue;
    const angle = i * angleStep;
    const forwardM = ray.rangeM * Math.cos(angle);
    const h = origin.heading + angle;
    const wx = origin.x + Math.sin(h) * ray.rangeM;
    const wz = origin.z + Math.cos(h) * ray.rangeM;
    if (ray.kind === "pedestrian") {
      pedPoints.push({ x: wx, z: wz });
    } else if (ray.kind === "civilian" && forwardM >= flankBackCut) {
      civPoints.push({ x: wx, z: wz });
    } else if (ray.kind === "police" && forwardM >= flankBackCut) {
      polPoints.push({ x: wx, z: wz });
    } else if (ray.kind === "static" && forwardM * travelDir >= flankBackCut) {
      statPoints.push({ x: wx, z: wz, infl: Math.min(0.45, ray.rangeM * rayHalfSin) });
    }
  }
  for (const track of scan.tracks) {
    const anchored = track.ageS > 0 && Number.isFinite(track.observedXM) && Number.isFinite(track.observedZM);
    const wx = anchored ? track.observedXM : origin.x + track.rightM * c0 + track.forwardM * s0;
    const wz = anchored ? track.observedZM : origin.z - track.rightM * s0 + track.forwardM * c0;
    const effRightM = anchored ? (wx - origin.x) * c0 - (wz - origin.z) * s0 : track.rightM;
    const effForwardM = anchored ? (wx - origin.x) * s0 + (wz - origin.z) * c0 : track.forwardM;
    const rangeM = Math.hypot(effRightM, effForwardM);
    const maxTrackRange = track.kind === "pedestrian" ? pedLookRange : track.kind === "civilian" ? civLookRange : 22;
    if (rangeM > maxTrackRange) continue;
    if (track.kind === "pedestrian") {
      pedPoints.push({ x: wx, z: wz });
      if (track.motionKnown && track.ageS === 0) {
        const vxLocal = track.rightMps + (player.gtaSlipMps ?? 0);
        const vzLocal = track.forwardMps + player.speed;
        if (Math.hypot(vxLocal, vzLocal) <= 4.5) {
          for (const t of [.35, .7, 1.05]) {
            const rx = effRightM + vxLocal * t, fz = effForwardM + vzLocal * t;
            pedPoints.push({ x: origin.x + rx * c0 + fz * s0, z: origin.z - rx * s0 + fz * c0 });
          }
        }
      }
    } else if ((track.kind === "civilian" || track.kind === "police") && effForwardM >= flankBackCut) {
      const isCiv = track.kind === "civilian";
      if (
        isCiv &&
        Math.abs(effForwardM) <= (player.length ?? 4.2) * 0.5 + 1.6 &&
        Math.abs(effRightM) <= (player.width ?? 1.85) * 0.5 + 1.95 &&
        Math.abs(effRightM) > 0.25
      ) {
        flankCivRightSign = Math.sign(effRightM);
      }
      const targetArr = isCiv ? civPoints : polPoints;
      targetArr.push({ x: wx, z: wz });
      const freshTrack = track.motionKnown && (isCiv ? track.ageS <= 0.15 : track.ageS === 0);
      if (freshTrack) {
        let vxLocal = null;
        let vzLocal = null;
        if (Number.isFinite(track.observedXM) && Number.isFinite(track.observedZM)) {
          const surf = forecastPursuitSurface(track);
          if (surf.status === "constant-velocity" && surf.points.length > 0) {
            const p0 = surf.points[0];
            const vxW = (p0.xM - track.observedXM) / p0.secondsAhead;
            const vzW = (p0.zM - track.observedZM) / p0.secondsAhead;
            vxLocal = vxW * c0 - vzW * s0;
            vzLocal = vxW * s0 + vzW * c0;
          }
        } else {
          vxLocal = track.rightMps + (player.gtaSlipMps ?? 0);
          vzLocal = track.forwardMps + player.speed;
        }
        if (vxLocal !== null && vzLocal !== null) {
          const rearFollower = effForwardM < 0 && vzLocal > 0;
          if (!rearFollower && Math.hypot(vxLocal, vzLocal) <= 38) {
            const sampleTimes = isCiv
              ? (longStopPlant && vzLocal < -1.5 ? [.3, .65, 1.05, 1.45, 1.85] : [.3, .65, 1.0])
              : [.3, .6];
            for (const t of sampleTimes) {
              const rx = effRightM + vxLocal * t, fz = effForwardM + vzLocal * t;
              targetArr.push({ x: origin.x + rx * c0 + fz * s0, z: origin.z - rx * s0 + fz * c0 });
            }
          }
        }
      }
    }
  }
  if (!pedPoints.length && !civPoints.length && !polPoints.length && !statPoints.length) {
    if (asphaltWeave && bodyOnRoad(player, world.roads)) {
      const safeSteer = chooseRoadSafeStopSteer(world, cleanBase);
      return safeSteer === cleanBase.steer ? cleanBase : { ...cleanBase, steer: safeSteer, throttle: 0, brake: 1 };
    }
    return cleanBase;
  }

  const startOnAsphalt = asphaltWeave && bodyOnRoad(player, world.roads);
  const roadH = nearestRoadHeadingForShield(player, world.roads);
  const roadRightX = roadH !== null ? Math.cos(roadH) : 0;
  const roadRightZ = roadH !== null ? -Math.sin(roadH) : 0;
  const maxSteer = player.spec?.maxSteer ?? VEHICLE.maxSteer;
  const wheelbase = player.spec?.wheelbase ?? VEHICLE.wheelbase;
  const alignSteer = roadH !== null
    ? clamp(Math.atan2(2 * wheelbase * Math.sin(angleDelta(roadH, player.heading)), 6.0) / maxSteer, -1, 1)
    : 0;
  const curNormSteer = clamp((player.steer ?? 0) / Math.max(0.2, maxSteer), -1, 1);
  const candidates = [cleanBase.steer, alignSteer, 0, curNormSteer, -.28, .28, -.55, .55, -.9, .9];
  const memoryKey = world.pursuit?.gta && typeof world.pursuit.gta === "object" ? world.pursuit.gta : null;
  const lastPick = memoryKey ? emergencyPicks.get(memoryKey) : null;
  const committed = lastPick && world.tick >= lastPick.tick && world.tick - lastPick.tick <= 36 ? lastPick : null;
  let bestSteer = cleanBase.steer;
  let bestBrake = 1;
  let bestScore = -Infinity;
  let bestContactFree = true;
  let bestFullSteer = cleanBase.steer;
  let bestFullScore = -Infinity;
  let fallbackSteer = cleanBase.steer;
  let fallbackBrake = 1;
  let fallbackScore = -Infinity;
  let straightFullBrakeSafe = false;
  const startProbe = vehicleProbe(player, player.speed);
  const hasTyreSweep = player.spec?.cityIntegrity === "city-integrity-v1";
  const dodgeHoldSteps = absSpd > 12 ? 24 : 28;

  for (let idx = 0; idx < candidates.length; idx++) {
    const steer = candidates[idx];
    const brakeModes =
      !straightFullBrakeSafe && realisticGrip && Math.abs(steer) >= 0.12 && cleanBase.gear === 1
        ? (absSpd > 17.5 ? [1, 0.80, 0.54] : [1, 0.54])
        : [1];
    for (let bm = 0; bm < brakeModes.length; bm++) {
      const dodgeBrake = brakeModes[bm];
      let pose = resetShieldPose(_shieldPoseA, _shieldPoseB, startProbe, player);
      pose.gtaSlipMps = player.gtaSlipMps ?? 0;
      pose.gtaYawRate = player.gtaYawRate ?? 0;
      let nextBuf = _shieldPoseB;
      let minPedGap = Infinity;
      let minCivGap = Infinity;
      let minPolGap = Infinity;
      let minStatGap = Infinity;
      let supportedAll = true;
      let supportedSteps = 0;
      let unsupportedRun = 0;
      let stayedOnAsphalt = true;
      for (let ticksElapsed = 0; ticksElapsed < 144;) {
        const stride = ticksElapsed >= 16 ? 2 : 1;
        const dt = stride * STEP;
        let stepSteer = steer;
        let stepBrake = dodgeBrake;
        if (roadH !== null && Math.abs(steer) >= 0.12 && cleanBase.gear === 1) {
          const latShift = Math.abs((pose.x - player.x) * roadRightX + (pose.z - player.z) * roadRightZ);
          const hErrRoad = angleDelta(roadH, pose.heading);
          if (ticksElapsed >= dodgeHoldSteps || latShift >= 3.2 || Math.abs(hErrRoad) >= 0.44) {
            stepSteer = clamp(Math.atan2(2 * wheelbase * Math.sin(hErrRoad), 6.2) / maxSteer, -1, 1);
            if (Math.abs(hErrRoad) < 0.08) stepBrake = 1;
          }
        } else if (ticksElapsed >= dodgeHoldSteps) {
          stepBrake = 1;
        }
        _shieldBrakeActScratch.steer = stepSteer;
        _shieldBrakeActScratch.brake = stepBrake;
        _shieldBrakeActScratch.gear = cleanBase.gear;
        const next = integrateVehicle(
          pose,
          pursuitCommandInto(pose, _shieldBrakeActScratch, dt, null, _shieldCmdScratch),
          dt,
          nextBuf,
        );
        for (let k = 0; k < stride; k++) integrateGtaSlip(k === 0 ? pose : next, next);
        ticksElapsed += stride;
        const supported = cityCurbs
          ? isPoseSupportedWithCurbs(curb, world.roads, next)
          : bodyOnRoad(next, world.roads);
        if (!supported) {
          supportedAll = false;
          unsupportedRun += stride;
          if (ticksElapsed < 14 || unsupportedRun >= 14) break;
        } else {
          supportedSteps += stride;
        }
        if (startOnAsphalt && !bodyOnRoad(next, world.roads)) stayedOnAsphalt = false;
        const tyrePad = hasTyreSweep ? 0.16 * Math.min(1, Math.abs(next.steer ?? 0) / 0.45) : 0;
        for (let p = 0; p < pedPoints.length; p++) {
          const d = pointToBoxDistance(pedPoints[p].x, pedPoints[p].z, next) - tyrePad;
          if (d < minPedGap) minPedGap = d;
        }
        for (let c = 0; c < civPoints.length; c++) {
          const d = pointToBoxDistance(civPoints[c].x, civPoints[c].z, next) - tyrePad;
          if (d < minCivGap) minCivGap = d;
        }
        for (let v = 0; v < polPoints.length; v++) {
          const d = pointToBoxDistance(polPoints[v].x, polPoints[v].z, next) - tyrePad;
          if (d < minPolGap) minPolGap = d;
        }
        for (let q = 0; q < statPoints.length; q++) {
          const d = pointToBoxDistance(statPoints[q].x, statPoints[q].z, next) - tyrePad - statPoints[q].infl;
          if (d < minStatGap) minStatGap = d;
        }
        nextBuf = pose;
        pose = next;
        if (Math.abs(pose.speed) < .03 && Math.abs(pose.gtaSlipMps ?? 0) < .03) break;
      }
      _shieldBrakeActScratch.brake = 1;
      const pedScore = pedPoints.length
        ? Math.min(minPedGap, 3.2) * 6.0 - (minPedGap < 1.30 ? (1.30 - minPedGap) * 420 : 0)
        : 0;
      const civScore = civPoints.length
        ? Math.min(minCivGap, heavyBrakePlant ? 1.8 : 1.4) * (heavyBrakePlant ? 3.0 : 2.0) -
          (minCivGap < civGapFloor ? (civGapFloor - minCivGap) * 460 : 0)
        : 0;
      const polScore = polPoints.length
        ? Math.min(minPolGap, 0.95) * 0.8 - (minPolGap < 0.42 ? (0.42 - minPolGap) * 42 : 0)
        : 0;
      const statScore = statPoints.length
        ? Math.min(minStatGap, 1.2) * 2.0 - (minStatGap < 0.22 ? (0.22 - minStatGap) * 520 : 0)
        : 0;
      const urgentAvoid = minPedGap < 1.35 || minCivGap < civGapFloor || minStatGap < 0.35;
      // Under urgency the policy's request is not a preference; stay continuous with the steering
      // the vehicle is already executing so repeated emergency picks cannot oscillate.
      const steerDevCost = urgentAvoid
        ? 0.10 * Math.abs(steer - curNormSteer) + (heavyBrakePlant ? 0.65 * Math.abs(steer - curNormSteer) : 0)
        : 1.15 * Math.abs(steer - cleanBase.steer) + (roadH !== null ? 0.45 * Math.abs(steer - alignSteer) : 0);
      const trailPenalty =
        (dodgeBrake < 1 ? 0.8 : 0) +
        (flankCivRightSign !== 0 && steer * flankCivRightSign > 0.04 ? 65.0 * Math.abs(steer) : 0);
      if (!supportedAll) {
        if (supportedSteps >= 6) {
          const fbScore = pedScore + civScore + polScore + statScore + supportedSteps * 0.35 - steerDevCost - trailPenalty;
          if (fbScore > fallbackScore) {
            fallbackScore = fbScore;
            fallbackSteer = steer;
            fallbackBrake = dodgeBrake;
          }
        }
        continue;
      }
      if (idx === 0 && dodgeBrake === 1 && minPedGap >= 1.25 && minCivGap >= (heavyBrakePlant ? 1.25 : 0.92) &&
          minStatGap >= 0.22) {
        straightFullBrakeSafe = true;
        if ((!startOnAsphalt || stayedOnAsphalt) && minPolGap >= 0.48) {
          if (memoryKey) emergencyPicks.delete(memoryKey);
          return cleanBase;
        }
      }
      const asphaltBonus = startOnAsphalt && stayedOnAsphalt && minPedGap >= 1.30 && minCivGap >= 0.90 ? 2.4 : 0;
      // Commit to the previous emergency pick while the danger lasts instead of re-rolling a
      // near-tied dodge every decision.
      const commitBonus = urgentAvoid && committed && Math.abs(steer - committed.steer) <= 0.18 &&
        Math.abs(dodgeBrake - committed.brake) < 0.2 ? 24 : 0;
      const score = pedScore + civScore + polScore + statScore + asphaltBonus + commitBonus - steerDevCost - trailPenalty;
      if (dodgeBrake === 1 && score > bestFullScore) {
        bestFullScore = score;
        bestFullSteer = steer;
      }
      if (score > bestScore) {
        bestScore = score;
        bestSteer = steer;
        bestBrake = dodgeBrake;
        bestContactFree = Math.min(minPedGap, minCivGap, minStatGap) >= 0.15;
      }
    }
  }
  const useCurbEmergencyDodge =
    bestScore === -Infinity || (!heavyBrakePlant && bestScore < -35 && fallbackScore > bestScore + 60);
  let chosenSteer = useCurbEmergencyDodge ? fallbackSteer : bestSteer;
  let chosenBrake =
    (useCurbEmergencyDodge ? fallbackBrake : bestBrake) < 1 && !straightFullBrakeSafe ? 0.54 : 1;
  // A reduced-brake dodge only pays off when it actually clears everything; otherwise keep the
  // full braking authority.
  if (!useCurbEmergencyDodge && chosenBrake < 1 && !bestContactFree && bestFullScore > -Infinity) {
    chosenSteer = bestFullSteer;
    chosenBrake = 1;
  }
  if (memoryKey) emergencyPicks.set(memoryKey, { tick: world.tick, steer: chosenSteer, brake: chosenBrake });
  if (chosenSteer === cleanBase.steer && chosenBrake === cleanBase.brake) return cleanBase;
  return { ...cleanBase, steer: chosenSteer, throttle: 0, brake: chosenBrake };
}

export function searchKinematicSafeAction(world, requested, options = null) {
  const guarded = guardDispatchAction(world, requested, options);
  if (!guarded.reason) return { ...guarded, shieldAssisted: false };

  const scan = world.pursuit?.gta?.scan;
  const { player } = world;
  if (!scan || !player || requested.gear !== 1 || (requested.brake ?? 0) >= 0.85) {
    return { ...guarded, shieldAssisted: false };
  }

  const c0 = Math.cos(player.heading ?? 0);
  const s0 = Math.sin(player.heading ?? 0);
  const drivingRoads = world.drivingRoads ?? world.district?.drivingRoads ?? world.roads ?? null;
  const egoOnAsphalt = Boolean(drivingRoads?.length && bodyOnRoad(player, drivingRoads));
  const halfW = (player.width ?? 1.85) * 0.5;
  const halfL = (player.length ?? 4.2) * 0.5;
  const dynHazards = [];

  for (let i = 0; i < scan.rays.length; i++) {
    const ray = scan.rays[i];
    if ((ray.kind !== "pedestrian" && ray.kind !== "civilian") || ray.rangeM > 36) continue;
    const angle = i * angleStep;
    const rM = ray.rangeM * Math.sin(angle);
    const fM = ray.rangeM * Math.cos(angle);
    if (ray.kind === "pedestrian" && egoOnAsphalt && Math.hypot(rM, fM) > halfW + 1.15 &&
        isPedestrianOffAsphalt(player, rM, fM, 0, 0, drivingRoads)) {
      continue;
    }
    if (fM < -(halfL + 4.5)) continue;
    dynHazards.push({
      kind: ray.kind,
      x: player.x + Math.sin((player.heading ?? 0) + angle) * ray.rangeM,
      z: player.z + Math.cos((player.heading ?? 0) + angle) * ray.rangeM,
      vx: 0,
      vz: 0,
    });
  }
  for (const track of scan.tracks) {
    if ((track.kind !== "pedestrian" && track.kind !== "civilian") || Math.hypot(track.rightM, track.forwardM) > 38) continue;
    const fresh = track.motionKnown && (track.kind === "civilian" ? track.ageS <= 0.15 : track.ageS === 0);
    let vxW = 0;
    let vzW = 0;
    const anchored = track.ageS > 0 && Number.isFinite(track.observedXM) && Number.isFinite(track.observedZM);
    const wx = anchored ? track.observedXM : player.x + track.rightM * c0 + track.forwardM * s0;
    const wz = anchored ? track.observedZM : player.z - track.rightM * s0 + track.forwardM * c0;
    if (fresh) {
      if (Number.isFinite(track.observedXM) && Number.isFinite(track.observedZM)) {
        const surf = forecastPursuitSurface(track);
        if (surf.status === "constant-velocity" && surf.points.length > 0) {
          vxW = (surf.points[0].xM - track.observedXM) / surf.points[0].secondsAhead;
          vzW = (surf.points[0].zM - track.observedZM) / surf.points[0].secondsAhead;
        }
      } else {
        const vxLoc = track.rightMps + (player.gtaSlipMps ?? 0);
        const vzLoc = track.forwardMps + (player.speed ?? 0);
        vxW = vxLoc * c0 + vzLoc * s0;
        vzW = -vxLoc * s0 + vzLoc * c0;
      }
    }
    const vxLocCheck = vxW * c0 - vzW * s0;
    const vzLocCheck = vxW * s0 + vzW * c0;
    if (track.kind === "pedestrian" && egoOnAsphalt && Math.hypot(track.rightM, track.forwardM) > halfW + 1.15 &&
        isPedestrianOffAsphalt(player, track.rightM, track.forwardM, vxLocCheck, vzLocCheck, drivingRoads)) {
      continue;
    }
    if (track.forwardM < -(halfL + 4.5)) continue;
    dynHazards.push({ kind: track.kind, x: wx, z: wz, vx: vxW, vz: vzW });
  }

  const startProbe = vehicleProbe(player, player.speed);
  const kinematicClear = (candAct) => {
    if (!dynHazards.length) return true;
    let pose = resetShieldPose(_shieldPoseA, _shieldPoseB, startProbe, player);
    let nextBuf = _shieldPoseB;
    for (let step = 0; step < 10; step++) {
      const dt = 6 * STEP;
      const t = (step + 1) * dt;
      const next = stepShieldPoseInto(pose, candAct, dt, nextBuf);
      for (let k = 0; k < 6; k++) integrateGtaSlip(k === 0 ? pose : next, next);
      for (let h = 0; h < dynHazards.length; h++) {
        const hz = dynHazards[h];
        const px = hz.x + hz.vx * t;
        const pz = hz.z + hz.vz * t;
        const reqGap = hz.kind === "pedestrian" ? 1.22 : 0.58;
        if (pointToBoxDistance(px, pz, next) < reqGap) return false;
      }
      nextBuf = pose;
      pose = next;
    }
    return true;
  };

  const baseSteer = clamp(requested.steer ?? 0, -1, 1);
  const baseThrottle = clamp(requested.throttle ?? 0.75, 0.24, 1);
  const steerOffsets = [-0.10, 0.10, -0.22, 0.22, -0.36, 0.36, -0.52, 0.52, -0.72, 0.72, -0.92, 0.92];
  const throttles = baseThrottle > 0.58 ? [baseThrottle, 0.52, 0.26] : [baseThrottle, 0.26];

  for (let ti = 0; ti < throttles.length; ti++) {
    const thr = throttles[ti];
    for (let si = 0; si < steerOffsets.length; si++) {
      const st = clamp(baseSteer + steerOffsets[si], -1, 1);
      if (Math.abs(st - baseSteer) < 0.04) continue;
      const cand = { steer: st, throttle: thr, brake: 0, gear: 1 };
      const chk = guardDispatchAction(world, cand, options);
      if (!chk.reason && kinematicClear(chk.action)) {
        return {
          action: chk.action,
          reason: null,
          shieldAssisted: true,
          rawGuardReason: guarded.reason,
        };
      }
    }
  }

  if (Math.abs(player.speed ?? 0) < 0.95) {
    for (const revSteer of [-0.72, 0.72, 0]) {
      const revCand = { steer: revSteer, throttle: 0.65, brake: 0, gear: -1 };
      const chkRev = guardDispatchAction(world, revCand, options);
      if (!chkRev.reason) {
        return {
          action: chkRev.action,
          reason: null,
          shieldAssisted: true,
          rawGuardReason: guarded.reason,
        };
      }
    }
  }

  return { ...guarded, shieldAssisted: false, rawGuardReason: guarded.reason };
}

const activeScanGuardOptsCache = new WeakMap();

export function selectDispatchMovement(world, requested, alternate = null) {
  const cacheKey = world.pursuit?.gta ?? world.player;
  const scan = world.pursuit?.gta?.scan;
  if (!alternate || scan?.tick !== world.tick) {
    const cached = cacheKey ? activeScanGuardOptsCache.get(cacheKey) : null;
    const interScanOpts = cached && cached.scanTick === scan?.tick ? cached.guardOpts : null;
    if (!alternate && scan?.tick === world.tick && isAsphaltWeave(world)) {
      return searchKinematicSafeAction(world, requested, interScanOpts);
    }
    return guardDispatchAction(world, requested, interScanOpts);
  }
  // The raw policy verdict is only consulted by the legacy planners; the smart-escape controller
  // re-certifies its own action, so the policy request is not swept unless a branch needs it.
  let rawVerdict = null;
  const guardedRaw = () => (rawVerdict ??= guardDispatchAction(world, requested));
  const planner = alternate(world, requested);
  const asphaltWeave = isAsphaltWeave(world);
  const guardOpts = (planner?.allowCurbLip || planner?.allowPoliceUnpin)
    ? {
        allowCurbLip: Boolean(planner?.allowCurbLip),
        allowPoliceUnpin: Boolean(planner?.allowPoliceUnpin),
      }
    : null;
  if (cacheKey && typeof cacheKey === "object") {
    activeScanGuardOptsCache.set(cacheKey, { scanTick: scan.tick, guardOpts });
  }
  if (planner.controller === "pako-smart-escape-v3") {
    const checked = guardDispatchAction(world, planner.action, guardOpts);
    if (asphaltWeave && checked.reason && checked.action.brake === 1) {
      const safeBrake = chooseSafeBrakingAction(world, scan, checked.action);
      return { action: safeBrake, reason: checked.reason, planner: { ...planner, guardReason: checked.reason } };
    }
    return { ...checked, planner: checked.reason ? { ...planner, guardReason: checked.reason } : planner };
  }
  if (planner.reason === "PREDICTIVE_QUEUE") {
    const checked = guardDispatchAction(world, planner.action, guardOpts);
    return { ...checked, planner: checked.reason ? { ...planner, guardReason: checked.reason } : planner };
  }
  if (["PREDICTIVE_EVADE_LANE", "PREDICTIVE_CURB_BYPASS", "PREDICTIVE_REVERSE_ESCAPE"].includes(planner.reason)) {
    const checked = guardDispatchAction(world, planner.action, guardOpts);
    if (!checked.reason) return { action: checked.action, reason: null, planner };
    const safeBrake = chooseSafeBrakingAction(world, scan, { ...stripNitro(planner.action), throttle: 0, brake: 1 });
    return {
      action: safeBrake,
      reason: checked.reason,
      planner: { ...planner, reason: "PREDICTIVE_VETO", guardReason: checked.reason },
    };
  }
  if (planner.reason === "PREDICTIVE_RECOVERY") {
    const checked = guardDispatchAction(world, planner.action, guardOpts);
    if (!checked.reason) return { action: checked.action, reason: null, planner };
    return { ...guardedRaw(), planner: { ...planner, reason: "PREDICTIVE_VETO", guardReason: checked.reason } };
  }
  if (planner.reason === "PREDICTIVE_REVERSE_BLOCKED")
    return { action: stripNitro(planner.action), reason: "reverse clearance", planner };
  if (planner.reason === "SAFETY_INTERVENTION") {
    const safeBrake = chooseSafeBrakingAction(world, scan, planner.action);
    return { action: safeBrake, reason: guardedRaw().reason ?? "safety-intervention", planner };
  }
  if (!planner.reason) {
    if (asphaltWeave && guardedRaw().reason && planner.action) {
      const checkedPlanner = guardDispatchAction(world, planner.action, guardOpts);
      if (!checkedPlanner.reason) return { action: checkedPlanner.action, reason: null, planner };
    }
    if ((planner.action?.nitro ?? 0) >= 0.5 && !guardedRaw().reason) {
      const checkedNitro = guardDispatchAction(world, planner.action, guardOpts);
      if (!checkedNitro.reason) return { action: checkedNitro.action, reason: null, planner };
    }
    const guarded = guardedRaw();
    if (planner.nitroSuppressedByPedestrian) {
      return { ...guarded, action: stripNitro(guarded.action), planner };
    }
    if ((guarded.action?.nitro ?? 0) >= 0.5 && !(planner.action?.nitro >= 0.5)) {
      return { ...guarded, action: stripNitro(guarded.action) };
    }
    return guarded;
  }
  return { ...guardedRaw(), planner };
}
