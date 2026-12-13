import { STEP, VEHICLE, clamp } from "../core/config.js";
import { planDistrictRoute } from "../core/district-navigation.js";
import { SOLID_PROP_KINDS } from "../core/driver/perception.js";
import { angleDelta, bodyOnRoad, distance, overlaps, pointOnRoad, roadFrame, roadPoseAt, roadProject } from "../core/geometry.js";
import { METRO_CITY_CURBS, isPoseSupportedWithCurbs } from "../core/pako-curb.js";
import { CITY_PACK_PRESSURE, isSustainedCityPack } from "../core/pako-tactical-police.js";
import { OBSERVED_CORRIDOR_MEMORY, OBSERVED_CORRIDOR_RETREAT, pursuitCommand } from "../core/pursuit-controls.js";
import { integrateVehicle, vehicleProbe } from "../core/vehicle.js";
import { CLEARANCE_ROUTE_CONTEXT, dispatchRouteGuide } from "./pursuit-route-context.js";
import { forecastPursuitSurface, PURSUIT_LONG_RANGE_M, PURSUIT_SCAN_RAYS, PURSUIT_SCAN_TICKS }
  from "../signal_processing/pursuit-scanner.js";
import {
  cityPursuitRolloutPose, planPakoEvasiveAction, stepCityPursuitPose, usesCityPursuitRollout,
} from "./pako-evasive-control.js";
import { findDisplacementUnpin, planHybridEscape } from "./hybrid-escape-planner.js";
import { HIGH_TEMPO_CHASE_PROFILE } from "../core/pursuit-gta.js";
import { guardDispatchAction, isCertifiedPursuit, requireDispatchScan } from "./pursuit-shield.js";
import { ObservedCorridorMemory } from "./observed-corridor-memory.js";
import { decideTacticalNitro } from "./tactical-nitro-agent.js";
import { samplePursuitOdometry } from "./relative-kinematics.js";
import { headOnLaneScore, preservesPpoSteering, selectHeadOnInterceptor, shouldForbidReverseUnderRearClosing } from "./model-guided-search.js";

export const SMART_ESCAPE_CONTROL = "pako-smart-escape-v3";
const memories = new WeakMap();
const manualMemories = new WeakMap();
const RAY_STEP = (Math.PI * 2) / PURSUIT_SCAN_RAYS;
const RETREAT_SETBACK_M = 5;

function stripNitro(action) {
  if (!action || !Object.prototype.hasOwnProperty.call(action, "nitro")) return action;
  return { steer: action.steer, throttle: action.throttle, brake: action.brake, gear: action.gear };
}

function initRolloutPose(player) {
  if (usesCityPursuitRollout(player.spec)) return cityPursuitRolloutPose(player);
  return {
    ...vehicleProbe(player, player.speed),
    spec: player.spec,
    maxSpeed: player.maxSpeed,
    gtaSlipMps: player.gtaSlipMps ?? 0,
    gtaYawRate: player.gtaYawRate ?? 0,
  };
}

function stepPoseWithSlip(pose, action, dt) {
  if (usesCityPursuitRollout(pose.spec))
    return stepCityPursuitPose(pose, action, Math.round(dt / STEP));

  const next = { ...pose, ...integrateVehicle(pose, pursuitCommand(pose, action, dt), dt) };
  const slip0 = pose.gtaSlipMps ?? 0;
  const yaw0 = pose.gtaYawRate ?? 0;
  if (Math.abs(slip0) > 1e-4 || Math.abs(yaw0) > 1e-4) {
    const slip = slip0 * Math.exp(-3.8 * dt);
    const yaw = yaw0 * Math.exp(-3 * dt);
    const avgSlip = (slip0 + slip) * 0.5;
    const avgYaw = (yaw0 + yaw) * 0.5;
    next.x += Math.cos(next.heading) * avgSlip * dt;
    next.z -= Math.sin(next.heading) * avgSlip * dt;
    next.heading += avgYaw * dt;
    next.gtaSlipMps = slip;
    next.gtaYawRate = yaw;
  } else {
    next.gtaSlipMps = 0;
    next.gtaYawRate = 0;
  }
  return next;
}

function rolloutInterval(player, seconds) {
  return usesCityPursuitRollout(player.spec) ? Math.round(seconds / STEP) * STEP : seconds;
}

const _sightRoadProbe = { type: "vehicle", x: 0, z: 0, heading: 0, width: 1.85, length: 4.2 };
const _routeStaticScratch = [];
const declaredGoalPosesCache = new WeakMap();

function computeSightSpeedCap(player, frontSightM) {
  const braking = Math.max(4.0, player.spec?.braking ?? VEHICLE.braking);
  const maxSpeed = player.maxSpeed ?? 28;
  const highSpeedMode = maxSpeed > 33 || Math.abs(player.speed ?? 0) > 30;
  const tReact = highSpeedMode ? Math.max(0.33, braking < 7.0 ? 0.36 : 0.33) : (braking < 5.5 ? 0.44 : braking < 7.0 ? 0.34 : 0.31);
  const marginM = highSpeedMode ? Math.max(5.5, (player.length ?? 4.2) + 3.5) : (braking < 5.5 ? 5.5 : braking < 7.0 ? 5.0 : 4.0);
  const visM = Math.max(8.0, Math.min(frontSightM, PURSUIT_LONG_RANGE_M) - marginM);
  const gripBound = highSpeedMode && Number.isFinite(player.spec?.tireGripMps2)
    ? Math.min(braking, player.spec.tireGripMps2 * 0.90)
    : braking;
  const effBrake = braking < 5.5 ? gripBound * 0.85 : braking < 7.0 ? gripBound * 0.92 : (highSpeedMode ? gripBound * 0.94 : gripBound);
  const cap = Math.sqrt(2 * effBrake * visM + (effBrake * tReact) ** 2) - effBrake * tReact;
  return Math.min(maxSpeed, Math.max(10.0, cap));
}

function isPointOnDrivingAsphalt(px, pz, drivingRoads) {
  if (!drivingRoads || !drivingRoads.length) return true;
  return pointOnRoad({ x: px, z: pz }, drivingRoads, -0.05);
}

function probeBodyOnRoadAt(player, x, z, heading, roads) {
  _sightRoadProbe.x = x;
  _sightRoadProbe.z = z;
  _sightRoadProbe.heading = heading;
  _sightRoadProbe.width = player.width ?? VEHICLE.width;
  _sightRoadProbe.length = player.length ?? VEHICLE.length;
  return bodyOnRoad(_sightRoadProbe, roads);
}

export function directionalSightM(scan, player, steer = 0, drivingRoads = null) {
  if (!scan?.rays?.length) return 48;
  const halfW = (player.width ?? VEHICLE.width) / 2;
  const maxSteer = player.spec?.maxSteer ?? VEHICLE.maxSteer;
  const wheelbase = Math.max(1.5, player.spec?.wheelbase ?? VEHICLE.wheelbase);
  const speed = Math.max(0, player.speed ?? 0);
  const heading = player.heading ?? 0;
  const sinEgo = Math.sin(heading);
  const cosEgo = Math.cos(heading);
  const egoOnAsphalt = Boolean(drivingRoads?.length && pointOnRoad(player, drivingRoads, 0));
  const straightAhead20OnRoad = egoOnAsphalt && probeBodyOnRoadAt(
    player,
    player.x + sinEgo * 18,
    player.z + cosEgo * 18,
    heading,
    drivingRoads,
  );
  const nRays = scan.rays.length;
  const absSteer = Math.abs(steer);
  const sign = Math.sign(steer);
  const rawCurvature = absSteer > 1e-3 ? Math.abs(Math.tan(steer * maxSteer)) / wheelbase : 0;
  const steerLagM = Math.max(2.0, speed * 0.22);
  const maxShiftM = absSteer < 0.22 ? 0 : clamp(absSteer * 9.2, 0, 4.2);

  let sightM = absSteer <= 0.16 && scan.longRangeForward ? (scan.longRangeForward.maxRangeM ?? PURSUIT_LONG_RANGE_M) : 48;
  if (absSteer <= 0.16 && scan.longRangeForward?.beams?.length) {
    for (const beam of scan.longRangeForward.beams) {
      if (!beam || beam.kind === "none") continue;
      const bRight = beam.offsetRightM ?? 0;
      const bFwd = beam.forwardM ?? beam.rangeM;
      if (beam.kind === "pedestrian" && egoOnAsphalt && Math.abs(bRight) > halfW + 0.35) {
        const bx = player.x + bRight * cosEgo + bFwd * sinEgo;
        const bz = player.z - bRight * sinEgo + bFwd * cosEgo;
        if (!isPointOnDrivingAsphalt(bx, bz, drivingRoads)) continue;
      }
      if (bFwd < sightM) sightM = bFwd;
    }
    if (egoOnAsphalt && sightM > 48) {
      let probeSin = sinEgo;
      let probeCos = cosEgo;
      let probeHeading = heading;
      if ((player.maxSpeed ?? 28) > 33 && drivingRoads?.length) {
        for (let ri = 0; ri < drivingRoads.length; ri++) {
          const r = drivingRoads[ri];
          if (!r || r.parkingBay || r.supportApron) continue;
          const proj = roadProject(r, player);
          const f = roadFrame(r);
          if (proj.absLateral <= (r.width ?? 8) * 0.5 && proj.along >= f.minAlong - 2 && proj.along <= f.maxAlong + 2) {
            const revH = Math.atan2(-f.ux, -f.uz);
            const rH = Math.abs(angleDelta(f.heading, heading)) <= Math.abs(angleDelta(revH, heading)) ? f.heading : revH;
            if (Math.abs(angleDelta(rH, heading)) <= 0.16) {
              probeHeading = rH;
              probeSin = Math.sin(rH);
              probeCos = Math.cos(rH);
              break;
            }
          }
        }
      }
      let roadAheadCapM = 48;
      for (let d = 52; d <= sightM; d += 8) {
        if (!probeBodyOnRoadAt(player, player.x + probeSin * d, player.z + probeCos * d, probeHeading, drivingRoads)) break;
        roadAheadCapM = d;
      }
      sightM = Math.min(sightM, roadAheadCapM);
    }
  }
  const centerAtForward = forwardM => {
    if (maxShiftM <= 0) return 0;
    const fEff = Math.max(0, forwardM - steerLagM);
    const shift = Math.min(maxShiftM, 0.5 * rawCurvature * fEff * fEff);
    return sign * shift;
  };

  for (let i = 0; i < nRays; i++) {
    const ray = scan.rays[i];
    if (!ray || ray.kind === "none") continue;
    const angle = i * RAY_STEP;
    const rightM = ray.rangeM * Math.sin(angle);
    const forwardM = ray.rangeM * Math.cos(angle);
    if (forwardM <= 0) continue;
    const laneCenter = centerAtForward(forwardM);
    const bandHalf = Math.max(halfW + 1.0, forwardM * 0.048);
    if (Math.abs(rightM - laneCenter) > bandHalf) continue;
    if (ray.kind === "pedestrian" && egoOnAsphalt && Math.abs(rightM - laneCenter) > halfW + 0.38) {
      const wx = player.x + rightM * cosEgo + forwardM * sinEgo;
      const wz = player.z - rightM * sinEgo + forwardM * cosEgo;
      if ((straightAhead20OnRoad || absSteer > 0.12) && !isPointOnDrivingAsphalt(wx, wz, drivingRoads)) {
        continue;
      }
    }
    if (ray.rangeM < sightM) sightM = ray.rangeM;
  }

  if (Array.isArray(scan.tracks)) {
    for (const t of scan.tracks) {
      if (t.ageS > 0.3 || t.forwardM <= 0) continue;
      const laneCenter = centerAtForward(t.forwardM);
      const bandHalf = halfW + 1.0;
      if (Math.abs(t.rightM - laneCenter) > bandHalf) continue;
      if (t.kind === "pedestrian" && egoOnAsphalt && Math.abs(t.rightM - laneCenter) > halfW + 0.38) {
        const wx = player.x + t.rightM * cosEgo + t.forwardM * sinEgo;
        const wz = player.z - t.rightM * sinEgo + t.forwardM * cosEgo;
        if (!isPointOnDrivingAsphalt(wx, wz, drivingRoads)) continue;
      }
      const worldFwdMps = t.motionKnown ? t.forwardMps + speed : 0;
      const effForwardM = worldFwdMps < -1.0
        ? Math.max(6.0, t.forwardM + worldFwdMps * 0.95)
        : t.forwardM;
      if (effForwardM < sightM) sightM = effForwardM;
    }
  }

  return sightM;
}

function measuredThreats(scan, ego, includeFleet = false) {
  const sin = Math.sin(ego.heading), cos = Math.cos(ego.heading);
  return scan.tracks.filter(t => (t.kind === "police" || (includeFleet && t.kind === "civilian")) &&
    t.ageS <= .3).map(t => ({
    x: ego.x + t.rightM * cos + t.forwardM * sin,
    z: ego.z - t.rightM * sin + t.forwardM * cos,
    rightM: t.rightM,
    forwardM: t.forwardM,
  }));
}

function forwardPoliceBlocker(scan) {
  return scan?.tracks
    ?.filter(t => t.kind === "police" && t.ageS <= .3 &&
      t.forwardM > 8 && t.forwardM < 65 && Math.abs(t.rightM) < 6)
    .sort((a, b) => a.forwardM - b.forwardM)[0] ?? null;
}

function escapeCorridorBlocker(world, scan) {
  const { player } = world;
  if (world.pursuit?.crazy) {
    const fleetBlocker = scan.tracks.filter(t => t.kind === "civilian" && t.ageS === 0 &&
      t.forwardM > 0 && t.forwardM < 38 &&
      Math.abs(t.rightM) <= player.width / 2 + 2.4 + t.forwardM * .35 &&
      ((t.motionKnown && t.forwardMps < -Math.max(1.6, player.speed * .24)) ||
        (!t.motionKnown && Math.hypot(t.rightM, t.forwardM) < 8)))
      .sort((a, b) => a.forwardM - b.forwardM)[0];
    if (fleetBlocker) return fleetBlocker;
  }
  if (!isSustainedCityPack(world.pursuit)) {
    return player.vehicleModel === "king-long-microbus" ? null : forwardPoliceBlocker(scan);
  }
  return scan.tracks.filter(t => t.kind === "police" && t.ageS === 0 &&
    t.forwardM > 8 && t.forwardM < 38 && Math.abs(t.rightM) <= player.width / 2 + 2.4 &&
    t.motionKnown && t.forwardMps < -Math.max(1.6, player.speed * .24))
    .sort((a, b) => a.forwardM - b.forwardM)[0] ?? null;
}

function getDeclaredEscapeGoalPoses(district, player) {
  const drivingRoads = district.drivingRoads ?? [];
  // The destination may use the declared map, never the live collision overlay.
  const statics = district.statics ?? [];
  const pWidth = player.width ?? VEHICLE.width;
  const pLength = player.length ?? VEHICLE.length;
  const cacheKey = `${pWidth}:${pLength}:${drivingRoads.length}:${district.roads?.length ?? 0}:${statics.length}`;
  let byShape = declaredGoalPosesCache.get(district);
  if (byShape) {
    const hit = byShape.get(cacheKey);
    if (hit) return hit;
  } else {
    byShape = new Map();
    declaredGoalPosesCache.set(district, byShape);
  }
  const probe = { type: "vehicle", x: 0, z: 0, heading: 0, width: pWidth, length: pLength };
  const validPoses = [];
  const reachPad = (pWidth + pLength) * 0.5 + 0.6;
  for (const road of drivingRoads) {
    if (road.parkingBay || road.supportApron) continue;
    const frame = roadFrame(road);
    for (const fraction of [.2, .5, .8]) for (const sign of road.flow ? [road.flow] : [1, -1]) {
      const pose = roadPoseAt(road, frame.minAlong + frame.length * fraction, sign);
      probe.x = pose.x;
      probe.z = pose.z;
      probe.heading = pose.heading;
      if (!bodyOnRoad(probe, district.roads)) continue;
      let blocked = false;
      for (let si = 0; si < statics.length; si++) {
        const s = statics[si];
        const halfSpan = ((s.width ?? 4) + (s.length ?? 4)) * 0.5 + reachPad;
        if (Math.abs(s.x - pose.x) > halfSpan || Math.abs(s.z - pose.z) > halfSpan) continue;
        if (overlaps(probe, s, .4)) {
          blocked = true;
          break;
        }
      }
      if (blocked) continue;
      validPoses.push({ x: pose.x, z: pose.z, heading: pose.heading, roadId: road.id, roadWidth: road.width });
    }
  }
  if (byShape.size >= 8) byShape.clear();
  byShape.set(cacheKey, validPoses);
  return validPoses;
}

export function selectSensorEscapeGoal(world, scan, previous = null, pocket = null) {
  const { player, district } = world;
  if (!district) return null;
  const fleet = Boolean(world.pursuit?.crazy);
  const threats = measuredThreats(scan, player, fleet);
  let awayX = 0, awayZ = 0;
  for (const threat of threats) {
    const d = Math.max(5, distance(player, threat));
    awayX += (player.x - threat.x) / (d * d);
    awayZ += (player.z - threat.z) / (d * d);
  }
  const blocker = escapeCorridorBlocker(world, scan);
  const norm = Math.hypot(awayX, awayZ);
  let hx = norm > .001 ? awayX / norm : Math.sin(player.heading);
  let hz = norm > .001 ? awayZ / norm : Math.cos(player.heading);
  if (blocker && (!fleet || blocker.kind === "police")) {
    const turnSide = Math.abs(blocker.rightM) > 0.8 ? -Math.sign(blocker.rightM) : 1;
    hx = Math.cos(player.heading) * turnSide;
    hz = -Math.sin(player.heading) * turnSide;
  }
  const candidates = [];
  const drivingRoads = district.drivingRoads ?? [];
  const mixWidths = world.config?.densityProfile && isSustainedCityPack(world.pursuit);
  const onLocalRoad = mixWidths && drivingRoads.some(road => {
    const point = roadProject(road, player);
    return road.width <= 7.5 && point.absLateral < road.width / 2 &&
      point.along > road.min + 3 && point.along < road.max - 3;
  });
  const sinP = Math.sin(player.heading);
  const cosP = Math.cos(player.heading);
  const validPoses = getDeclaredEscapeGoalPoses(district, player);
  for (let pi = 0; pi < validPoses.length; pi++) {
    const pose = validPoses[pi];
    const d = distance(player, pose);
    const local = mixWidths && !onLocalRoad && pose.roadWidth >= player.width + 1.5 && pose.roadWidth <= 7.5;
    if (d < (local ? 40 : 80) || d > 480 || previous && distance(previous, pose) < 35) continue;
    const dx = pose.x - player.x, dz = pose.z - player.z;
    const advance = dx * hx + dz * hz;
    const headingDelta = Math.abs(angleDelta(pose.heading, player.heading));
    const headingCost = headingDelta * 8;
    const egoForward = dx * sinP + dz * cosP;
    const corridorTurnScore = blocker && egoForward > 20
      ? headingDelta < 0.48 ? -180 : headingDelta > 0.78 && headingDelta < 2.36 ? 82 : 0
      : 0;
    candidates.push({ x: pose.x, z: pose.z, heading: pose.heading, roadId: pose.roadId,
      score: (local ? advance * 1.15 - Math.abs(d - 95) * 1.25 + 170
        : advance * 1.6 - Math.abs(d - 190) * 1.9 + (onLocalRoad && pose.roadWidth >= 10 ? 28 : 0)) -
        headingCost + corridorTurnScore });
  }
  candidates.sort((a, b) => b.score - a.score);
  const observed = world.pursuit?.gta?.config?.cityPackPressure === CITY_PACK_PRESSURE || isSustainedCityPack(world.pursuit)
    ? collectObstacleModel(player, scan, drivingRoads) : null;
  let best = null, bestScore = -Infinity, routesCompared = 0;
  const maxRoutes = world.pursuit?.survive ? 3 : (mixWidths ? 8 : 5);
  for (let ci = 0; ci < Math.min(24, candidates.length); ci++) {
    const candidate = candidates[ci];
    if (candidate.score <= bestScore || routesCompared >= maxRoutes) break;
    const path = planDistrictRoute(district, player, candidate);
    if (path.length < 2 || distance(path.at(-1), candidate) > 8) continue;
    let lengthM = 0;
    for (let i = 1; i < path.length; i++) lengthM += distance(path[i - 1], path[i]);
    if (lengthM > distance(player, candidate) * 3 + 50) continue;
    const cost = (mixWidths ? Math.max(0, lengthM - distance(player, candidate)) * 1.3 : 0) +
      (observed ? observedRouteCost(player, path, observed) : 0) +
      (pocket ? failedPrefixCost(path, pocket) : 0);
    routesCompared++;
    const score = candidate.score - cost;
    if (score <= bestScore) continue;
    bestScore = score;
    best = { x: candidate.x, z: candidate.z, heading: candidate.heading,
      roadId: candidate.roadId, id: `sensor-escape:${world.tick}:${candidate.roadId}`,
      sensorPlanned: true, selectedTick: world.tick, routeLengthM: lengthM,
      observedThreats: threats.length };
    if (!cost) break;
  }
  return best && Object.freeze(best);
}

function failedPrefixCost(path, pocket) {
  let traveled = 0, nearest = Infinity;
  for (let i = 1; i < path.length && traveled < 35; i++) {
    traveled += distance(path[i - 1], path[i]);
    nearest = Math.min(nearest, distance(path[i], pocket));
  }
  return Math.max(0, 7 - nearest) * 18;
}

function observedMotion(track, ego) {
  if (!track.motionKnown) return { x: 0, z: 0 };
  const forecast = forecastPursuitSurface(track);
  if (forecast.status === "constant-velocity" && forecast.points.length) {
    const p = forecast.points[0];
    return { x: (p.xM - track.observedXM) / p.secondsAhead,
      z: (p.zM - track.observedZM) / p.secondsAhead };
  }
  if (track.kind !== "pedestrian" && Number.isFinite(track.observedXM) && Number.isFinite(track.observedZM)) {
    return { x: 0, z: 0 };
  }
  const right = track.rightMps + (ego.gtaSlipMps ?? 0);
  const forward = track.forwardMps + ego.speed;
  const sin = Math.sin(ego.heading), cos = Math.cos(ego.heading);
  const motion = { x: right * cos + forward * sin, z: -right * sin + forward * cos };
  return Math.hypot(motion.x, motion.z) > (track.kind === "pedestrian" ? 4.5 : 45)
    ? { x: 0, z: 0 } : motion;
}

function boxGapToPoint(pose, px, pz, halfW, halfL) {
  const dx = px - pose.x, dz = pz - pose.z;
  const c = Math.cos(pose.heading), s = Math.sin(pose.heading);
  const right = Math.abs(dx * c - dz * s) - halfW;
  const forward = Math.abs(dx * s + dz * c) - halfL;
  if (right <= 0 && forward <= 0) return Math.max(right, forward);
  return Math.hypot(Math.max(0, right), Math.max(0, forward));
}

function stepRolloutAction(baseAction, startHeading, poseHeading, t, speed = 0, laneChangeTaper = false, wideLaneTaper = false) {
  if (baseAction.gear !== 1 || Math.abs(baseAction.steer) <= 0.04) return baseAction;
  const turned = Math.abs(angleDelta(poseHeading, startHeading));
  const absSpeed = Math.abs(speed);
  if (laneChangeTaper && wideLaneTaper && absSpeed > 8.5 && Math.abs(baseAction.steer) <= 0.58) {
    const turnOutT = clamp(0.86 - absSpeed * 0.010, 0.58, 0.82);
    const turnCap = clamp(0.54 - absSpeed * 0.007, 0.34, 0.50);
    let scale = 1;
    if (t > turnOutT) scale = Math.min(scale, Math.max(0, 1 - (t - turnOutT) / 0.34));
    if (turned > turnCap) scale = Math.min(scale, Math.max(0, 1 - (turned - turnCap) / 0.20));
    if (scale >= 0.999) return baseAction;
    return { ...baseAction, steer: baseAction.steer * scale };
  }
  if (laneChangeTaper && absSpeed > 11 && Math.abs(baseAction.steer) <= 0.55) {
    const turnOutT = clamp(0.65 - absSpeed * 0.012, 0.32, 0.56);
    const turnCap = clamp(0.42 - absSpeed * 0.008, 0.20, 0.36);
    let scale = 1;
    if (t > turnOutT) scale = Math.min(scale, Math.max(0, 1 - (t - turnOutT) / 0.28));
    if (turned > turnCap) scale = Math.min(scale, Math.max(0, 1 - (turned - turnCap) / 0.16));
    if (scale >= 0.999) return baseAction;
    return { ...baseAction, steer: baseAction.steer * scale };
  }
  if (Math.abs(baseAction.steer) <= 0.12) return baseAction;
  let scale = 1;
  if (t > 0.72) scale = Math.min(scale, Math.max(0, 1 - (t - 0.72) / 0.45));
  if (turned > 0.5) scale = Math.min(scale, Math.max(0, 1 - (turned - 0.5) / 0.35));
  if (scale >= 0.999) return baseAction;
  return { ...baseAction, steer: baseAction.steer * scale };
}

function fastFrontSightM(player, scan, drivingRoads = null) {
  const sin = Math.sin(player.heading ?? 0), cos = Math.cos(player.heading ?? 0);
  const halfW = (player.width ?? VEHICLE.width) / 2;
  const egoOnAsphalt = Boolean(drivingRoads?.length && pointOnRoad(player, drivingRoads, 0));
  const straightRoadAhead = egoOnAsphalt && probeBodyOnRoadAt(
    player, player.x + sin * 18, player.z + cos * 18, player.heading ?? 0, drivingRoads,
  );
  let frontSightM = 48;
  if (scan.longRangeForward?.beams?.length && straightRoadAhead) {
    let lrSight = scan.longRangeForward.maxRangeM ?? PURSUIT_LONG_RANGE_M;
    for (const beam of scan.longRangeForward.beams) {
      if (!beam || beam.kind === "none") continue;
      const bRight = beam.offsetRightM ?? 0;
      const bFwd = beam.forwardM ?? beam.rangeM;
      if (beam.kind === "pedestrian" && Math.abs(bRight) > halfW + 0.35) {
        const bx = player.x + bRight * cos + bFwd * sin;
        const bz = player.z - bRight * sin + bFwd * cos;
        if (!isPointOnDrivingAsphalt(bx, bz, drivingRoads)) continue;
      }
      if (bFwd < lrSight) lrSight = bFwd;
    }
    let roadMaxD = 48;
    for (let d = 52; d <= lrSight; d += 8) {
      if (!probeBodyOnRoadAt(player, player.x + sin * d, player.z + cos * d, player.heading ?? 0, drivingRoads)) break;
      roadMaxD = d;
    }
    frontSightM = Math.min(lrSight, roadMaxD);
  }
  const nRays = scan.rays.length;
  for (let i = 0; i < nRays; i++) {
    const ray = scan.rays[i];
    if (ray.kind === "none" || ray.rangeM >= frontSightM) continue;
    const angle = i * RAY_STEP;
    const cosA = Math.cos(angle);
    if (cosA <= 0) continue;
    const rightM = ray.rangeM * Math.sin(angle);
    if (Math.abs(rightM) > halfW + 1.0) continue;
    const forwardM = ray.rangeM * cosA;
    if (ray.kind === "pedestrian" && egoOnAsphalt && Math.abs(rightM) > halfW + 0.42) {
      const x = player.x + rightM * cos + forwardM * sin;
      const z = player.z - rightM * sin + forwardM * cos;
      if (!isPointOnDrivingAsphalt(x, z, drivingRoads)) continue;
    }
    frontSightM = ray.rangeM;
  }
  return frontSightM;
}

function collectObstacleModel(player, scan, drivingRoads = null) {
  const sin = Math.sin(player.heading), cos = Math.cos(player.heading);
  const halfW = (player.width ?? VEHICLE.width) / 2;
  const halfL = (player.length ?? VEHICLE.length) / 2;
  const egoOnAsphalt = Boolean(drivingRoads?.length && pointOnRoad(player, drivingRoads, 0));
  const straightRoadAhead = egoOnAsphalt && probeBodyOnRoadAt(
    player,
    player.x + sin * 18,
    player.z + cos * 18,
    player.heading ?? 0,
    drivingRoads,
  );
  const tracks = [];
  const forwardRayPoints = [];
  const rearRayPoints = [];
  const policeThreats = [];
  let pedCaution = false;
  let nearestForwardPed = null;
  let nearestForwardBlocker = null;
  let frontLeftClear = 0, frontRightClear = 0;
  let frontSightM = 48;

  for (const t of scan.tracks) {
    if (t.ageS > 0.35) continue;
    const anchored = t.ageS > 0 && Number.isFinite(t.observedXM) && Number.isFinite(t.observedZM);
    const x = anchored ? t.observedXM : player.x + t.rightM * cos + t.forwardM * sin;
    const z = anchored ? t.observedZM : player.z - t.rightM * sin + t.forwardM * cos;
    const effRightM = anchored ? (x - player.x) * cos - (z - player.z) * sin : t.rightM;
    const effForwardM = anchored ? (x - player.x) * sin + (z - player.z) * cos : t.forwardM;
    const motion = observedMotion(t, player);
    const speedMps = Math.hypot(motion.x, motion.z);
    const ux = speedMps > 0.2 ? motion.x / speedMps : 0;
    const uz = speedMps > 0.2 ? motion.z / speedMps : 0;
    const lateralSpeedMps = Math.abs(motion.x * cos - motion.z * sin);
    const egoForwardMotionMps = motion.x * sin + motion.z * cos;
    const oncoming = t.kind !== "pedestrian" && t.kind !== "static" &&
      t.motionKnown && egoForwardMotionMps < -1.8;
    const startGap = boxGapToPoint(player, x, z, halfW, halfL);
    const onAsphalt = t.kind === "pedestrian"
      ? isPointOnDrivingAsphalt(x, z, drivingRoads) ||
        (speedMps > 0.22 && isPointOnDrivingAsphalt(x + motion.x * 0.9, z + motion.z * 0.9, drivingRoads))
      : true;
    const entry = {
      track: t, kind: t.kind, x, z, motion, speedMps, ux, uz, lateralSpeedMps,
      oncoming, onAsphalt, rightM: effRightM, forwardM: effForwardM, startGap,
      sinEgo: sin, cosEgo: cos,
      allowance: Math.min(0.65, t.positionAllowanceM ?? 0.15),
    };
    tracks.push(entry);
    if (t.kind === "police" && t.ageS <= 0.3) {
      policeThreats.push({ x, z, rightM: effRightM, forwardM: effForwardM });
    }
    if ((t.kind === "civilian" || t.kind === "police") && t.forwardM > 0.5 && t.forwardM <= 36 &&
        Math.abs(t.rightM) <= halfW + 1.55) {
      if (!nearestForwardBlocker || t.forwardM < nearestForwardBlocker.forwardM) {
        nearestForwardBlocker = entry;
      }
    }
    if (t.kind === "pedestrian") {
      const dist = Math.hypot(t.rightM, t.forwardM);
      if ((onAsphalt || !egoOnAsphalt || dist <= halfW + 1.15) &&
          (dist <= 18 || (t.forwardM >= -2.5 && t.forwardM <= 34 && Math.abs(t.rightM) <= halfW + 6.0))) {
        pedCaution = true;
      }
      if (onAsphalt && t.forwardM > -0.5 && t.forwardM <= 38 && Math.abs(t.rightM) <= halfW + 4.2) {
        if (!nearestForwardPed || t.forwardM < nearestForwardPed.forwardM) {
          nearestForwardPed = entry;
        }
      }
    }
  }

  if (scan.longRangeForward?.beams?.length && straightRoadAhead) {
    let lrSight = scan.longRangeForward.maxRangeM ?? PURSUIT_LONG_RANGE_M;
    for (const beam of scan.longRangeForward.beams) {
      if (!beam || beam.kind === "none") continue;
      const bRight = beam.offsetRightM ?? 0;
      const bFwd = beam.forwardM ?? beam.rangeM;
      if (beam.kind === "pedestrian" && Math.abs(bRight) > halfW + 0.35) {
        const bx = player.x + bRight * cos + bFwd * sin;
        const bz = player.z - bRight * sin + bFwd * cos;
        if (!isPointOnDrivingAsphalt(bx, bz, drivingRoads)) continue;
      }
      if (bFwd < lrSight) lrSight = bFwd;
    }
    let roadMaxD = 48;
    for (let d = 52; d <= lrSight; d += 8) {
      if (!bodyOnRoad({ ...player, x: player.x + sin * d, z: player.z + cos * d }, drivingRoads)) break;
      roadMaxD = d;
    }
    frontSightM = Math.min(lrSight, roadMaxD);
  }

  const nRays = scan.rays.length;
  for (let i = 0; i < nRays; i++) {
    const ray = scan.rays[i];
    const angle = i * RAY_STEP;
    const signedAngle = angle > Math.PI ? angle - Math.PI * 2 : angle;
    const sinA = Math.sin(angle), cosA = Math.cos(angle);
    const rightM = ray.rangeM * sinA, forwardM = ray.rangeM * cosA;
    const x = player.x + rightM * cos + forwardM * sin;
    const z = player.z - rightM * sin + forwardM * cos;
    const rayOnAsphalt = ray.kind !== "none" ? isPointOnDrivingAsphalt(x, z, drivingRoads) : true;
    const clampedRange = Math.min(ray.rangeM, 38);
    if (signedAngle > 0.18 && signedAngle < 1.25) {
      frontRightClear += ray.kind === "pedestrian" && rayOnAsphalt ? Math.min(clampedRange, 6) * 0.4 : clampedRange;
    } else if (signedAngle < -0.18 && signedAngle > -1.25) {
      frontLeftClear += ray.kind === "pedestrian" && rayOnAsphalt ? Math.min(clampedRange, 6) * 0.4 : clampedRange;
    }
    if (ray.kind === "none") continue;
    const ignoreSidewalkForFrontSight =
      ray.kind === "pedestrian" && egoOnAsphalt && !rayOnAsphalt && Math.abs(rightM) > halfW + 0.42;
    if (!ignoreSidewalkForFrontSight && forwardM > 0 && Math.abs(rightM) <= halfW + 1.0 && ray.rangeM < frontSightM) {
      frontSightM = ray.rangeM;
    }
    if ((ray.kind === "civilian" || ray.kind === "police") && forwardM > 0.5 && forwardM <= 36 &&
        Math.abs(rightM) <= halfW + 1.45) {
      if (!nearestForwardBlocker || forwardM < nearestForwardBlocker.forwardM) {
        nearestForwardBlocker = { kind: ray.kind, rightM, forwardM, x, z };
      }
    }
    if (ray.kind === "pedestrian") {
      if ((rayOnAsphalt || !egoOnAsphalt || ray.rangeM <= halfW + 1.15) &&
          (ray.rangeM <= 24 || (forwardM >= -2 && forwardM <= 34 && Math.abs(rightM) <= halfW + 5.5))) {
        pedCaution = true;
      }
      if (rayOnAsphalt && forwardM > 0 && forwardM <= 38 && Math.abs(rightM) <= halfW + 3.8) {
        if (!nearestForwardPed || forwardM < nearestForwardPed.forwardM) {
          nearestForwardPed = { kind: "pedestrian", onAsphalt: true, rightM, forwardM,
            x, z, motion: { x: 0, z: 0 } };
        }
      }
    }
    if (ray.rangeM > 40) continue;
    const pt = {
      kind: ray.kind, rightM, forwardM, rangeM: ray.rangeM, x, z,
      onAsphalt: rayOnAsphalt,
      startGap: boxGapToPoint(player, x, z, halfW, halfL),
    };
    if (forwardM >= -3.5) forwardRayPoints.push(pt);
    if (forwardM <= 0.8 && ray.rangeM <= 18) rearRayPoints.push(pt);
  }

  const corridorSightM = Math.max(
    frontSightM,
    directionalSightM(scan, player, -0.34, drivingRoads),
    directionalSightM(scan, player, 0.34, drivingRoads),
  );

  return {
    tracks, forwardRayPoints, rearRayPoints, policeThreats,
    pedCaution, nearestForwardPed, nearestForwardBlocker, frontLeftClear, frontRightClear,
    frontSightM, corridorSightM, sightSpeedCap: computeSightSpeedCap(player, frontSightM),
    halfW, halfL,
  };
}

function trackGapAtTime(pose, tr, t, halfW, halfL) {
  const px = tr.x + tr.motion.x * t;
  const pz = tr.z + tr.motion.z * t;
  let gap = boxGapToPoint(pose, px, pz, halfW, halfL);
  if (tr.kind !== "pedestrian" && tr.kind !== "static") {
    if (tr.speedMps > 1.8) {
      // The observed point can change faces as the far end of a vehicle enters the lane.
      const ext = tr.oncoming ? 2.5 : (tr.lateralSpeedMps > 1.5 ? 2.25 : 1.55);
      gap = Math.min(gap,
        boxGapToPoint(pose, px + tr.ux * ext, pz + tr.uz * ext, halfW, halfL),
        boxGapToPoint(pose, px - tr.ux * ext, pz - tr.uz * ext, halfW, halfL));
    } else if (!tr.track?.motionKnown && tr.forwardM > 0 && tr.forwardM < 24 &&
        Math.abs(tr.rightM) <= halfW + 3.2 && t > 0) {
      const closeDist = Math.min(6.5 * t, 8);
      gap = Math.min(gap,
        boxGapToPoint(pose, tr.x - tr.sinEgo * closeDist, tr.z - tr.cosEgo * closeDist, halfW, halfL));
    }
  }
  return gap;
}

function observedRouteCost(player, path, model) {
  const tracks = model.tracks.filter(t => t.kind !== "static" && t.forwardM > -3);
  if (!tracks.length) return 0;
  const pace = clamp(Math.abs(player.speed) + 3, 8, 17);
  const costs = new Float64Array(tracks.length);
  let walked = 0, sample = 4;
  for (let i = 1; i < path.length && sample <= 36; i++) {
    const a = path[i - 1], b = path[i], length = distance(a, b);
    if (length < 1e-6) continue;
    const heading = Math.atan2(b.x - a.x, b.z - a.z);
    for (; sample <= Math.min(36, walked + length); sample += 2) {
      const u = (sample - walked) / length;
      const pose = { x: a.x + u * (b.x - a.x), z: a.z + u * (b.z - a.z), heading };
      // Route ranking uses only short extrapolation of observed surfaces. The
      // local committed brake and swept contact solver still own safety.
      const time = Math.min(1.6, sample / pace);
      for (let j = 0; j < tracks.length; j++) {
        const track = tracks[j], kind = track.kind;
        const margin = (kind === "pedestrian" ? 1.65 : kind === "police" ? 3.2 : 1.35) + track.allowance;
        const gap = trackGapAtTime(pose, track, time, model.halfW, model.halfL);
        const penalty = clamp(margin - gap, 0, margin + 1) *
          (kind === "pedestrian" ? 44 : kind === "police" ? 18 : 32);
        costs[j] = Math.max(costs[j], penalty);
      }
    }
    walked += length;
  }
  return costs.reduce((total, cost) => total + cost, 0);
}

// Scanner returns are surfaces, not privileged actor centres or scripted paths.
export function predictEscapeConflict(player, scan, action, drivingRoads = null) {
  if (action.gear !== 1 || (player.speed < .4 && action.throttle <= .05)) return null;
  const speed = Math.abs(player.speed);
  const braking = Math.max(4.0, player.spec?.braking ?? VEHICLE.braking);
  const horizon = clamp(speed / braking + 1.4, 1.5, 4.5);
  const sin = Math.sin(player.heading), cos = Math.cos(player.heading);
  const halfW = (player.width ?? VEHICLE.width) / 2;
  const halfL = (player.length ?? VEHICLE.length) / 2;
  const hasDrivingRoads = Boolean(drivingRoads?.length);
  const points = scan.tracks.filter(t => t.ageS <= .3 && t.forwardM > -3).map(t => {
    const motion = observedMotion(t, player);
    const speedMps = Math.hypot(motion.x, motion.z);
    const x = player.x + t.rightM * cos + t.forwardM * sin;
    const z = player.z - t.rightM * sin + t.forwardM * cos;
    const onAsphalt = t.kind === "pedestrian" && hasDrivingRoads
      ? isPointOnDrivingAsphalt(x, z, drivingRoads) ||
        (speedMps > 0.22 && isPointOnDrivingAsphalt(x + motion.x * 0.9, z + motion.z * 0.9, drivingRoads))
      : true;
    return {
      track: t, kind: t.kind, motion, speedMps, onAsphalt,
      ux: speedMps > 0.2 ? motion.x / speedMps : 0,
      uz: speedMps > 0.2 ? motion.z / speedMps : 0,
      lateralSpeedMps: Math.abs(motion.x * cos - motion.z * sin),
      oncoming: t.kind !== "pedestrian" && t.kind !== "static" &&
        t.motionKnown && (motion.x * sin + motion.z * cos) < -1.8,
      forwardM: t.forwardM, sinEgo: sin, cosEgo: cos,
      startGap: boxGapToPoint(player, x, z, halfW, halfL),
      x, z,
    };
  });
  if (!points.length) return null;
  let pose = initRolloutPose(player);
  const cleanAction = stripNitro(action);
  for (let t = .1; t <= horizon + 1e-6; t += .1) {
    const stepAct = stepRolloutAction(cleanAction, player.heading, pose.heading, t, pose.speed);
    pose = stepPoseWithSlip(pose, stepAct, .1);
    const poseOnAsphalt = hasDrivingRoads && bodyOnRoad(pose, drivingRoads);
    for (const point of points) {
      const { track } = point;
      const gap = trackGapAtTime(pose, point, t, halfW, halfL);
      const pedOffAsphalt = track.kind === "pedestrian" && poseOnAsphalt && !point.onAsphalt &&
        !isPointOnDrivingAsphalt(point.x + point.motion.x * t, point.z + point.motion.z * t, drivingRoads);
      const margin = pedOffAsphalt
        ? 0.38
        : (track.kind === "pedestrian" ? .85 : .55) + Math.min(.65, track.positionAllowanceM ?? .15);
      if (gap < margin) {
        if (track.kind !== "pedestrian" && point.forwardM <= halfL * 0.4 &&
            gap >= point.startGap - 0.02 && gap >= 0.14) {
          continue;
        }
        if (track.kind === "pedestrian" && point.startGap < margin &&
            gap >= point.startGap + 0.03 && gap >= 0.38) {
          continue;
        }
        return { seconds: Number(t.toFixed(2)), kind: track.kind,
          trackId: track.trackId, motionKnown: track.motionKnown };
      }
    }
  }
  return null;
}

export function smartRouteAction(world, frontSightM = 48, precomputedGuide = undefined) {
  const { player } = world;
  const guide = precomputedGuide !== undefined
    ? precomputedGuide
    : dispatchRouteGuide(world, CLEARANCE_ROUTE_CONTEXT);
  const path = guide?.path;
  if (!path || path.length < 3) return null;
  let nearest = 0, nearestM = Infinity;
  for (let i = 0; i < path.length; i++) {
    const d = distance(player, path[i]);
    if (d < nearestM) { nearest = i; nearestM = d; }
  }
  if (nearestM > 5.5 || player.speed < -.15) return null;
  const speed = Math.max(0, player.speed);
  const maxSpeed = player.maxSpeed ?? 28;
  const highSpeedMode = maxSpeed > 33 || speed > 30;
  const lookahead = clamp(5.5 + speed * .52, 5.5, highSpeedMode ? Math.max(18, speed * 0.62) : 18);
  let target = nearest, along = 0;
  const braking = Math.max(4.0, player.spec?.braking ?? VEHICLE.braking);
  // Never cruise faster than the vehicle can stop within observed sensor sightline.
  let curveTargetSpeed = maxSpeed;
  let targetSpeed = computeSightSpeedCap(player, frontSightM);
  const gripLat = highSpeedMode
    ? Math.min(8.2, (player.spec?.tireGripMps2 ?? VEHICLE.tireGripMps2 ?? 7.5) * 0.65)
    : Math.min(5.2, (player.spec?.tireGripMps2 ?? VEHICLE.tireGripMps2 ?? 7.5) * 0.68);
  const maxRouteScanM = highSpeedMode
    ? clamp((Math.max(speed, maxSpeed) ** 2) / (2 * braking) + 24, 70, 130)
    : 70;
  const routeStatics = world.config?.densityProfile && world.staticIndex
    ? (typeof world.staticIndex.nearInto === "function"
        ? world.staticIndex.nearInto(player, 112, _routeStaticScratch)
        : world.staticIndex.near(player, 112))
    : (world.statics ?? []);
  const egoHalfSpan = ((player.width ?? VEHICLE.width) + (player.length ?? VEHICLE.length)) * 0.5 + 0.5;
  _sightRoadProbe.width = player.width ?? VEHICLE.width;
  _sightRoadProbe.length = player.length ?? VEHICLE.length;
  for (let i = nearest + 1; i < path.length && along < maxRouteScanM; i++) {
    along += distance(path[i - 1], path[i]);
    if (along < 70) {
      _sightRoadProbe.x = path[i].x;
      _sightRoadProbe.z = path[i].z;
      _sightRoadProbe.heading = Math.atan2(path[i].x - path[i - 1].x, path[i].z - path[i - 1].z);
      for (let si = 0; si < routeStatics.length; si++) {
        const body = routeStatics[si];
        const reach = ((body.width ?? 4) + (body.length ?? 4)) * 0.5 + egoHalfSpan;
        if (Math.abs(body.x - _sightRoadProbe.x) > reach || Math.abs(body.z - _sightRoadProbe.z) > reach) continue;
        if (overlaps(_sightRoadProbe, body, .3)) return null;
      }
    }
    if (along < lookahead) target = i;
    const before = path[Math.max(nearest, i - 4)], after = path[Math.min(path.length - 1, i + 4)];
    const left = distance(before, path[i]), right = distance(path[i], after);
    if (left < 1 || right < 1) continue;
    const first = Math.atan2(path[i].x - before.x, path[i].z - before.z);
    const second = Math.atan2(after.x - path[i].x, after.z - path[i].z);
    const curvature = Math.abs(angleDelta(second, first)) / ((left + right) / 2);
    const curveSpeed = Math.sqrt(gripLat / Math.max(.001, curvature));
    const approachBrake = highSpeedMode ? braking * 0.90 : braking;
    const approachCurve = Math.sqrt(curveSpeed ** 2 + 2 * approachBrake * Math.max(0, along - (highSpeedMode ? 11 : 9)));
    curveTargetSpeed = Math.min(curveTargetSpeed, approachCurve);
    targetSpeed = Math.min(targetSpeed, approachCurve);
  }
  target = Math.min(path.length - 1, Math.max(nearest + 1, target));
  const targetM = Math.max(2, distance(player, path[target]));
  const targetHeading = Math.atan2(path[target].x - player.x, path[target].z - player.z);
  const error = angleDelta(targetHeading, player.heading);
  if (Math.abs(error) > 1.35) return null;
  const steering = Math.atan2(2 * (player.spec?.wheelbase ?? VEHICLE.wheelbase) * Math.sin(error), targetM);
  const steer = clamp(steering / (player.spec?.maxSteer ?? VEHICLE.maxSteer), -1, 1);

  let throttle = 0, brake = 0;
  if (speed <= targetSpeed + 0.35) {
    throttle = speed < targetSpeed - 0.6
      ? 1
      : clamp((targetSpeed - speed + 0.35) / 2.2, 0.35, 1);
  } else if (speed > targetSpeed + 3.4) {
    const maxBrake = highSpeedMode && Math.abs(steer) < 0.25 ? 0.92 : 0.75;
    brake = clamp((speed - targetSpeed - 3.0) / 6.0, 0.12, maxBrake);
  }
  return {
    action: { steer, gear: 1, throttle, brake },
    targetSpeedMps: targetSpeed,
    curveTargetSpeedMps: curveTargetSpeed,
    targetHeading,
    remainingPathPoints: path.length - nearest,
    routeErrorM: nearestM,
  };
}

function poseSupported(world, pose) {
  const roads = world.roads ?? world.district?.roads;
  if (!roads || !roads.length) return { supported: true, onAsphalt: true };
  const onAsphalt = bodyOnRoad(pose, roads);
  if (onAsphalt) return { supported: true, onAsphalt: true };
  const curb = world.pursuit?.gta?.curb;
  if (curb?.mode === METRO_CITY_CURBS && isPoseSupportedWithCurbs(curb, roads, pose)) {
    return { supported: true, onAsphalt: false };
  }
  return { supported: false, onAsphalt: false };
}

function nominalForwardClearances(player, model, action, drivingRoads = null) {
  const { halfW, halfL } = model;
  const speed = Math.max(0, player.speed);
  const braking = Math.max(4.0, player.spec?.braking ?? VEHICLE.braking);
  const horizon = clamp(Math.max(speed, 5.5) / braking + 1.5, 1.9, 3.6);
  const hasDrivingRoads = Boolean(drivingRoads?.length);
  let pose = initRolloutPose(player);
  const clean = stripNitro(action);
  const useLaneTaper = Math.abs(clean.steer) >= 0.14 && Math.abs(clean.steer) <= 0.58;
  let minOnRoadPed = Infinity;
  let minSidewalkPed = Infinity;
  let minForwardVeh = Infinity;
  let minForwardStatic = Infinity;

  for (let t = 0.15; t <= horizon + 1e-6; t += 0.15) {
    const stepAct = stepRolloutAction(clean, player.heading, pose.heading, t, pose.speed, useLaneTaper);
    pose = stepPoseWithSlip(pose, stepAct, 0.15);
    const poseOnAsphalt = !hasDrivingRoads || bodyOnRoad(pose, drivingRoads);

    for (const tr of model.tracks) {
      if (tr.kind === "pedestrian") {
        if (tr.forwardM < -1 || tr.forwardM > 36) continue;
        const px = tr.x + tr.motion.x * t;
        const pz = tr.z + tr.motion.z * t;
        const d = boxGapToPoint(pose, px, pz, halfW, halfL);
        const onAsphalt = !hasDrivingRoads || tr.onAsphalt || isPointOnDrivingAsphalt(px, pz, drivingRoads);
        if (onAsphalt || !poseOnAsphalt) {
          if (d < minOnRoadPed) minOnRoadPed = d;
        } else if (d < minSidewalkPed) {
          minSidewalkPed = d;
        }
      } else if ((tr.kind === "civilian" || tr.kind === "police") && tr.forwardM > 0 && tr.forwardM <= 34) {
        const d = trackGapAtTime(pose, tr, t, halfW, halfL);
        if (d < minForwardVeh) minForwardVeh = d;
      } else if (tr.kind === "static" && tr.forwardM > 0 && tr.forwardM <= 26) {
        const d = boxGapToPoint(pose, tr.x, tr.z, halfW, halfL);
        if (d < minForwardStatic) minForwardStatic = d;
      }
    }

    for (const pt of model.forwardRayPoints) {
      if (pt.kind === "pedestrian") {
        if (pt.forwardM < -0.5 || pt.forwardM > 36) continue;
        const d = boxGapToPoint(pose, pt.x, pt.z, halfW, halfL);
        if (pt.onAsphalt || !poseOnAsphalt || !hasDrivingRoads) {
          if (d < minOnRoadPed) minOnRoadPed = d;
        } else if (d < minSidewalkPed) {
          minSidewalkPed = d;
        }
      } else if ((pt.kind === "civilian" || pt.kind === "police") && pt.forwardM > 0 && pt.forwardM <= 34) {
        const d = boxGapToPoint(pose, pt.x, pt.z, halfW, halfL);
        if (d < minForwardVeh) minForwardVeh = d;
      } else if (pt.kind === "static" && pt.forwardM > 0 && pt.forwardM <= 26) {
        if (hasDrivingRoads && !pt.onAsphalt && poseOnAsphalt) continue;
        const d = boxGapToPoint(pose, pt.x, pt.z, halfW, halfL);
        if (d < minForwardStatic) minForwardStatic = d;
      }
    }
  }
  return { minOnRoadPed, minSidewalkPed, minForwardVeh, minForwardStatic };
}

function nominalPedestrianClearance(player, model, action, drivingRoads = null) {
  const res = nominalForwardClearances(player, model, action, drivingRoads);
  return res.minOnRoadPed;
}

function evaluateForwardCandidate(world, scan, model, candidate, ctx) {
  if (guardDispatchAction(world, candidate, { verdictOnly: true }).reason) return null;
  if (predictEscapeConflict(world.player, scan, candidate, ctx.drivingRoads)) return null;

  const { player } = world;
  const { halfW, halfL } = model;
  const speed = Math.max(0, player.speed);
  const braking = Math.max(4.0, player.spec?.braking ?? VEHICLE.braking);
  const normalHorizon = speed < 1.4 ? 1.05 : clamp(speed / braking + 1.0, 1.45, 3.6);
  const horizon = ctx.pocketExit ? Math.max(normalHorizon, 2.1) : normalHorizon;
  const dt = rolloutInterval(player, 0.14);
  const highSpeedPad = speed > 12 ? 0.14 : 0;
  const hasDrivingRoads = Boolean(ctx.drivingRoads?.length);
  const hasTyreSweep = player.spec?.cityIntegrity === "city-integrity-v1";
  let pose = initRolloutPose(player);
  let minPed = Infinity, minSidewalkPed = Infinity, minVeh = Infinity, minStatic = Infinity;
  let curbSteps = 0, unsupportedSteps = 0;

  const wideLaneTaper = Boolean(ctx.asphaltWeave);
  for (let t = dt; t <= horizon + 1e-6; t += dt) {
    const stepAct = ctx.pocketExit ? candidate
      : stepRolloutAction(candidate, player.heading, pose.heading, t, pose.speed, true, wideLaneTaper);
    pose = stepPoseWithSlip(pose, stepAct, dt);
    if (ctx.pocketExit && distance(pose, ctx.pocketExit) < 2.7) return null;

    const sup = poseSupported(world, pose);
    if (!sup.supported) {
      unsupportedSteps++;
      if (ctx.startSupported || unsupportedSteps > 1) return null;
    } else if (!sup.onAsphalt) {
      curbSteps++;
    }
    const drivingAsphalt = sup.onAsphalt && (!hasDrivingRoads || bodyOnRoad(pose, ctx.drivingRoads));
    const tyrePad = hasTyreSweep ? 0.14 * Math.min(1, Math.abs(pose.steer ?? 0) / 0.45) : 0;

    for (const item of ctx.nearStatics ?? []) {
      const margin = item.pole ? (sup.onAsphalt ? 0.46 : 0.66) : (sup.onAsphalt ? 0.24 : 0.38);
      if (!overlaps(pose, item.body, margin)) continue;
      const movingAway = item.overlappingAtStart && distance(pose, item.body) >= item.startDistanceM + 0.04;
      if (!movingAway) return null;
    }

    for (const tr of model.tracks) {
      if (tr.forwardM < -2.5) continue;
      if (
        tr.kind === "civilian" &&
        tr.forwardM >= -(halfL + 0.4) &&
        tr.forwardM <= halfL + 1.6 &&
        Math.abs(tr.rightM) >= halfW - 0.2 &&
        tr.startGap < 0.60 &&
        candidate.steer * tr.rightM > 0.04
      ) {
        return null;
      }
      const gap = trackGapAtTime(pose, tr, t, halfW, halfL);
      const steersIntoFlank = Math.abs(tr.rightM) > 0.3 && candidate.steer * tr.rightM > 0.04;
      const pullingAway = tr.kind !== "pedestrian" && !steersIntoFlank && tr.forwardM <= halfL * 0.4 &&
        gap >= tr.startGap - 0.02 && gap >= 0.14;
      if (tr.kind === "pedestrian") {
        const px = tr.x + tr.motion.x * t;
        const pz = tr.z + tr.motion.z * t;
        const pedOnAsphalt = !hasDrivingRoads || tr.onAsphalt || isPointOnDrivingAsphalt(px, pz, ctx.drivingRoads);
        if (drivingAsphalt && !pedOnAsphalt) {
          if (gap < minSidewalkPed) minSidewalkPed = gap;
          if (gap < 0.38) return null;
        } else {
          if (gap < minPed) minPed = gap;
          const reqPed = 1.15;
          const escapingClosePed = tr.startGap < reqPed && gap >= tr.startGap + 0.03 && gap >= 0.45;
          if (!escapingClosePed && gap < reqPed) return null;
        }
      } else if (tr.kind === "static") {
        if (gap < minStatic) minStatic = gap;
        if (!pullingAway && gap < 0.48 + highSpeedPad) return null;
      } else {
        const effVehGap = gap - tyrePad;
        if (effVehGap < minVeh) minVeh = effVehGap;
        const oncomingPad = tr.oncoming ? (ctx.asphaltWeave ? 0.65 : 0.45) : 0;
        const vehMin = (tr.lateralSpeedMps > 1.5 ? 0.90 : 0.46) + highSpeedPad + oncomingPad + tr.allowance * 0.3;
        if (!pullingAway && effVehGap < vehMin) return null;
      }
    }

    for (const pt of model.forwardRayPoints) {
      const gap = boxGapToPoint(pose, pt.x, pt.z, halfW, halfL);
      const steersIntoRayFlank = Math.abs(pt.rightM ?? 0) > 0.3 && candidate.steer * (pt.rightM ?? 0) > 0.04;
      const pullingAway = pt.kind !== "pedestrian" && !steersIntoRayFlank && pt.forwardM <= halfL * 0.4 &&
        gap >= pt.startGap - 0.02 && gap >= 0.14;
      if (pt.kind === "pedestrian") {
        if (drivingAsphalt && hasDrivingRoads && !pt.onAsphalt) {
          if (gap < minSidewalkPed) minSidewalkPed = gap;
          if (gap < 0.38) return null;
        } else {
          if (gap < minPed) minPed = gap;
          const escapingClosePed = pt.startGap < 1.15 && gap >= pt.startGap + 0.03 && gap >= 0.45;
          if (!escapingClosePed && gap < 1.15) return null;
        }
      } else if (pt.kind === "static") {
        if (gap < minStatic) minStatic = gap;
        if (!pullingAway && gap < 0.44 + highSpeedPad) return null;
      } else {
        const effVehGap = gap - tyrePad;
        if (effVehGap < minVeh) minVeh = effVehGap;
        if (!pullingAway && effVehGap < 0.38 + highSpeedPad) return null;
      }
    }
  }

  const endDx = pose.x - player.x, endDz = pose.z - player.z;
  const prefSin = Math.sin(ctx.desiredHeading), prefCos = Math.cos(ctx.desiredHeading);
  const progress = endDx * prefSin + endDz * prefCos;

  let policeAwayBonus = 0;
  const { policeThreats: modelPoliceThreats } = model;
  for (const threat of modelPoliceThreats) {
    const beforeD = Math.hypot(player.x - threat.x, player.z - threat.z);
    const afterD = Math.hypot(pose.x - threat.x, pose.z - threat.z);
    if (beforeD < 35) policeAwayBonus += (afterD - beforeD) * 0.45;
  }

  const pedBerth = ctx.asphaltWeave
    ? (Number.isFinite(minPed)
      ? Math.min(minPed, 3.8) * 7.2 - (minPed < 2.6 ? (2.6 - minPed) * 16.0 : 0)
      : 27.36)
    : (Number.isFinite(minPed)
      ? Math.min(minPed, 3.6) * 5.8 - (minPed < 2.2 ? (2.2 - minPed) * 14.0 : 0)
      : 12.0);
  const sidewalkPedBerth = ctx.asphaltWeave
    ? (Number.isFinite(minSidewalkPed) ? Math.min(minSidewalkPed, 1.4) * 1.4 : 1.96)
    : 0;
  const vehBerth = ctx.asphaltWeave
    ? (Number.isFinite(minVeh)
      ? Math.min(minVeh, 3.2) * 4.5 - (minVeh < 1.1 ? (1.1 - minVeh) * 18.0 : 0)
      : 14.4)
    : (Number.isFinite(minVeh) ? Math.min(minVeh, 3.0) * 2.6 : 6.0);
  const staticBerth = Number.isFinite(minStatic) ? Math.min(minStatic, 2.5) * 2.0 : (ctx.asphaltWeave ? 5.0 : 4.0);
  const steerContinuity = -Math.abs(candidate.steer - ctx.lastSteer) * (ctx.asphaltWeave ? 2.4 : 2.6);
  const routeBias = -Math.abs(candidate.steer - ctx.nominalSteer) * (ctx.asphaltWeave ? 0.95 : 1.1);
  const sideBonus = ctx.evadeSide !== 0 && Math.abs(candidate.steer - ctx.nominalSteer) > 0.1
    ? (Math.sign(candidate.steer - ctx.nominalSteer) === ctx.evadeSide ? 2.6 : -2.6)
    : 0;
  const pedAwaySign = model.nearestForwardPed
    ? -(Math.sign(model.nearestForwardPed.rightM) || (ctx.evadeSide || (model.frontRightClear >= model.frontLeftClear ? 1 : -1)))
    : 0;
  const pedSideBonus = model.nearestForwardPed && Math.abs(candidate.steer - ctx.nominalSteer) > 0.06
    ? (Math.sign(candidate.steer - ctx.nominalSteer) === pedAwaySign ? (ctx.asphaltWeave ? 4.6 : 2.2) : (ctx.asphaltWeave ? -3.0 : -0.8))
    : 0;
  let blockerSideBonus = 0;
  if (ctx.asphaltWeave && model.nearestForwardBlocker) {
    const clearDiff = model.frontRightClear - model.frontLeftClear;
    const preferBlockerSteer = Math.abs(clearDiff) > 16
      ? Math.sign(clearDiff)
      : Math.abs(model.nearestForwardBlocker.rightM) > 0.25
        ? -Math.sign(model.nearestForwardBlocker.rightM)
        : (clearDiff >= 0 ? 1 : -1);
    const dNom = candidate.steer - ctx.nominalSteer;
    if (Math.abs(dNom) >= 0.08) {
      blockerSideBonus = Math.sign(dNom) === preferBlockerSteer ? 3.8 : -1.2;
    } else if (model.nearestForwardBlocker.forwardM < 28) {
      blockerSideBonus = -2.4;
    }
  }
  const poleHazardNearby = (ctx.nearStatics ?? []).some(item => item.pole && item.startDistanceM < 28);
  const endAsphaltBonus = poseSupported(world, pose).onAsphalt
    ? (poleHazardNearby ? 4.2 : (ctx.asphaltWeave ? 1.8 : 1.5))
    : 0;

  const lowSpeedCrawlPenalty = ctx.asphaltWeave && pose.speed < 6.5
    ? -(6.5 - Math.max(0, pose.speed)) * 2.1
    : 0;

  const score =
    pedBerth +
    sidewalkPedBerth +
    vehBerth +
    staticBerth +
    progress * (ctx.asphaltWeave ? 1.55 : 1.45) +
    policeAwayBonus +
    candidate.throttle * (ctx.asphaltWeave ? 5.8 : 4.2) +
    Math.max(0, pose.speed) * (ctx.asphaltWeave ? 0.65 : 0.35) +
    lowSpeedCrawlPenalty +
    steerContinuity +
    routeBias +
    sideBonus +
    pedSideBonus +
    blockerSideBonus +
    endAsphaltBonus -
    curbSteps * (poleHazardNearby ? 2.35 : 1.4);

  return {
    action: candidate,
    score,
    minPedClearance: minPed,
    minVehClearance: minVeh,
    minStaticClearance: minStatic,
    progress,
    travelM: Math.hypot(endDx, endDz),
    endSpeed: pose.speed,
  };
}

function tryInterceptorSidestep(world, model, ctx, threat, committed = null) {
  const { player } = world;
  const roadHeading = committed?.roadHeading ?? (Math.abs(angleDelta(ctx.desiredHeading, player.heading)) < 0.42
    ? ctx.desiredHeading : player.heading);
  const sinH = Math.sin(roadHeading), cosH = Math.cos(roadHeading);
  const roadRight = (x, z) => x * cosH - z * sinH;
  const egoRight = roadRight(player.x, player.z);
  const dt = rolloutInterval(player, 0.10);
  const horizon = committed ? 0.7 : clamp(threat.ttc + 0.28, 0.65, 1.2);
  let best = null;
  const tryTarget = (targetRight, throttle) => {
    let pose = initRolloutPose(player);
    const poses = [{ x: pose.x, z: pose.z }];
    let firstAction = null;
    for (let k = 1; k <= Math.ceil(horizon / dt); k++) {
      const steer = clamp(1.9 * angleDelta(roadHeading, pose.heading) +
        Math.atan2(3.6 * (targetRight - roadRight(pose.x, pose.z)), Math.max(3.6, pose.speed)), -1, 1);
      const action = { steer, throttle, brake: 0, gear: 1 };
      firstAction ??= action;
      pose = stepPoseWithSlip(pose, action, dt);
      if (!poseSupported(world, pose).supported || ctx.nearStatics.some(({ body }) => overlaps(pose, body, 0.16))) return;
      for (const tr of model.tracks) {
        if (tr.kind !== "pedestrian" && tr.kind !== "civilian") continue;
        const t = k * dt;
        const gap = trackGapAtTime(pose, tr, t, model.halfW, model.halfL);
        if (gap < (tr.kind === "civilian" ? 0.65 : tr.onAsphalt ? 1.15 : 0.45)) return;
      }
      for (const pt of model.forwardRayPoints) {
        if (pt.kind !== "civilian" && pt.kind !== "pedestrian") continue;
        const min = pt.kind === "civilian" ? 0.45 : pt.onAsphalt ? 1.1 : 0.38;
        if (boxGapToPoint(pose, pt.x, pt.z, model.halfW, model.halfL) < min) return;
      }
      poses.push({ x: pose.x, z: pose.z });
    }
    const score = headOnLaneScore(threat, poses, dt, firstAction) + 0.8 * throttle -
      0.3 * Math.abs(firstAction.steer - ctx.lastSteer);
    if ((!committed && score < -8) || (best && score <= best.score)) return;
    const guard = guardDispatchAction(world, firstAction, { verdictOnly: true });
    if (!guard.reason) best = { score, action: guard.action, roadHeading, targetRight };
  };
  if (committed) {
    for (const throttle of [committed.action.throttle, 0.6, 0]) tryTarget(committed.targetRight, throttle);
  } else {
    const lateralNeed = model.halfW + 3.0;
    const interceptX = threat.x + (threat.s * threat.along + threat.c * threat.lateral) * threat.ttc;
    const interceptZ = threat.z + (threat.c * threat.along - threat.s * threat.lateral) * threat.ttc;
    const interceptRight = roadRight(interceptX, interceptZ);
    for (const side of [-1, 1]) {
      for (const fraction of [1, 0.70, 0.45]) {
        const targetRight = interceptRight + side * lateralNeed * fraction;
        if ((targetRight - egoRight) * side < 0.45) continue;
        for (const throttle of [0.92, 0.55, 0]) tryTarget(targetRight, throttle);
      }
    }
  }
  if (!best) return null;
  const audit = decideTacticalNitro(world, { headOnInterceptor: threat }, null, best.action);
  if (audit.nitro === 1) {
    const boosted = guardDispatchAction(world, audit.actionWithNitro, { verdictOnly: true });
    if (!boosted.reason && boosted.action.nitro >= 0.5) best.action = boosted.action;
  }
  best.nitro = audit;
  return best;
}

function searchPoweredEvasiveCorridor(world, scan, model, nominalSteer, ctx) {
  const { player } = world;
  const speed = Math.max(0, player.speed);
  const maxSteer = player.spec?.maxSteer ?? VEHICLE.maxSteer;
  const wheelbase = player.spec?.wheelbase ?? VEHICLE.wheelbase;
  const asphaltWeave = Boolean(ctx.asphaltWeave);
  const gripLat = asphaltWeave
    ? Math.min(6.8, (player.spec?.tireGripMps2 ?? VEHICLE.tireGripMps2 ?? 7.5) * 0.90)
    : Math.min(5.6, (player.spec?.tireGripMps2 ?? VEHICLE.tireGripMps2 ?? 7.5) * 0.74);

  const hasCurbSupport = world.pursuit?.gta?.curb?.mode === METRO_CITY_CURBS;
  const hasCrossing = model.tracks.some(
    tr => tr.kind !== "static" && tr.kind !== "pedestrian" && tr.lateralSpeedMps > 1.5 &&
      tr.forwardM > -1 && tr.forwardM < 30,
  );
  const crazy = Boolean(world.pursuit?.crazy);
  const offsets = crazy ? [0, -.18, .18, -.43, .43, -.79, .79] : speed > 14
    ? [0, -0.07, 0.07, -0.14, 0.14, -0.24, 0.24, -0.40, 0.40, -0.60, 0.60, -0.84, 0.84]
    : (!hasCurbSupport && !hasCrossing && speed > 4)
      ? [0, -0.07, 0.07, -0.14, 0.14, -0.26, 0.26, -0.42, 0.42, -0.64, 0.64, -0.86, 0.86]
      : asphaltWeave
        ? [0, -0.10, 0.10, -0.20, 0.20, -0.34, 0.34, -0.52, 0.52, -0.74, 0.74, -0.92, 0.92]
        : [0, -0.14, 0.14, -0.28, 0.28, -0.44, 0.44, -0.64, 0.64, -0.86, 0.86];
  const steers = [];
  const addSteer = s => {
    const c = clamp(s, -1, 1);
    if (!steers.some(prev => Math.abs(prev - c) < 0.035)) steers.push(c);
  };
  for (const off of offsets) addSteer(nominalSteer + off);
  addSteer(ctx.lastSteer);
  if (speed < 4) {
    addSteer(-1);
    addSteer(1);
  }

  let best = null;
  for (const steer of steers) {
    const absSteer = Math.abs(steer);
    const dirSightM = directionalSightM(scan, player, steer, ctx.drivingRoads);
    const steerSightCap = computeSightSpeedCap(player, dirSightM);
    const rawCurvature = Math.abs(Math.tan(steer * maxSteer)) / Math.max(1.5, wheelbase);
    const taperFactor = asphaltWeave
      ? (absSteer <= 0.34 ? 0.35 : absSteer <= 0.54 ? 0.60 : 0.90)
      : 1.0;
    const effCurvature = rawCurvature * taperFactor;
    const safeTurnSpeed = Math.min(
      steerSightCap,
      effCurvature > 0.005 ? Math.sqrt(gripLat / effCurvature) : (player.maxSpeed ?? 28),
    );
    let primaryThrottle = asphaltWeave
      ? (absSteer <= 0.44 ? 1.0 : absSteer <= 0.66 ? 0.85 : 0.68)
      : (absSteer <= 0.3 ? 1.0 : absSteer <= 0.6 ? 0.82 : 0.65);
    if (speed > safeTurnSpeed + 0.6) primaryThrottle = 0.22;
    if (speed > safeTurnSpeed + 1.6) primaryThrottle = 0;

    const throttles = crazy ? [primaryThrottle, speed < 2.2 ? .35 : 0] : speed < 2.2
      ? [primaryThrottle, 0.55, 0.35]
      : primaryThrottle > 0.55
        ? [primaryThrottle, 0.48, 0]
        : primaryThrottle > 0
          ? [primaryThrottle, 0]
          : [0];

    for (let ti = 0; ti < throttles.length; ti++) {
      const throttle = throttles[ti];
      const cand = { steer, gear: 1, throttle, brake: 0 };
      const evaluated = evaluateForwardCandidate(world, scan, model, cand, ctx);
      if (evaluated) {
        evaluated.safeTurnSpeed = safeTurnSpeed;
        evaluated.directionalSightM = dirSightM;
        if (!best || evaluated.score > best.score) best = evaluated;
        break;
      }
      if (ti === 0 && throttles.length > 1 && throttle > 0 && (player.speed ?? 0) >= 0.4) {
        if (guardDispatchAction(world, { steer, gear: 1, throttle: 0, brake: 0 }, { verdictOnly: true }).reason) {
          break;
        }
      }
    }
  }
  return best;
}

function chooseBestBrakingSteer(world, model, preferredSteer, lastSteer, brakeAmount, compactMode = false) {
  const { player } = world;
  const { halfW, halfL } = model;
  let flankCivSign = 0;
  for (const tr of model.tracks) {
    if (
      tr.kind === "civilian" &&
      Math.abs(tr.forwardM) <= halfL + 1.6 &&
      Math.abs(tr.rightM) > 0.25 &&
      Math.abs(tr.rightM) <= halfW + 1.95
    ) {
      flankCivSign = Math.sign(tr.rightM);
      break;
    }
  }
  const rawCandidates = compactMode
    ? [preferredSteer, lastSteer, 0, -0.32, 0.32, -0.78, 0.78]
    : [
        preferredSteer, lastSteer, 0,
        -0.08, 0.08, -0.16, 0.16, -0.30, 0.30, -0.52, 0.52, -0.80, 0.80, -1, 1,
      ];
  const candidates = [];
  for (let i = 0; i < rawCandidates.length; i++) {
    const c = clamp(rawCandidates[i], -1, 1);
    if (!candidates.some(prev => Math.abs(prev - c) < 0.04)) candidates.push(c);
  }
  const startSup = poseSupported(world, player).supported;
  const asphaltWeave = world.pursuit?.gta?.config?.chaseWeavingProfile === "asphalt-weave-v1";
  const hasTyreSweep = asphaltWeave && player.spec?.cityIntegrity === "city-integrity-v1";
  const flankBackCut = asphaltWeave ? -(halfL + 0.85) : -1;
  const realisticGrip = Boolean(asphaltWeave && player.spec?.realisticDynamics);
  const dt = rolloutInterval(player, compactMode ? 0.16 : 0.12);
  const maxBrakeSteps = compactMode ? 10 : 22;
  const maxReachM = Math.max(12, Math.abs(player.speed ?? 0) * maxBrakeSteps * dt + 10);
  const activeTracks = model.tracks.filter(tr => tr.forwardM >= flankBackCut && tr.forwardM <= maxReachM);
  const activeForwardRays = compactMode
    ? model.forwardRayPoints.filter(pt => pt.rangeM <= maxReachM)
    : model.forwardRayPoints;
  let best = null;
  let fallbackBest = null;
  for (const steer of candidates) {
    const initBrake = realisticGrip && Math.abs(steer) >= 0.14 ? Math.min(brakeAmount, 0.55) : brakeAmount;
    let pose = initRolloutPose(player);
    let minPed = Infinity, minCiv = Infinity, minOther = Infinity, unsupportedSteps = 0, supportedSteps = 0;
    for (let step = 0; step < maxBrakeSteps; step++) {
      const t = (step + 1) * dt;
      const stepBrake = step < 5 ? initBrake : brakeAmount;
      const baseAct = { steer, gear: 1, throttle: 0, brake: stepBrake };
      const act = stepRolloutAction(baseAct, player.heading, pose.heading, t, pose.speed, true, asphaltWeave);
      pose = stepPoseWithSlip(pose, act, dt);
      if (startSup && !poseSupported(world, pose).supported) {
        unsupportedSteps++;
        if (!asphaltWeave && unsupportedSteps > 1) break;
        if (asphaltWeave && step < 3 && unsupportedSteps > 1) break;
      } else {
        supportedSteps++;
      }
      const tyrePad = hasTyreSweep ? 0.16 * Math.min(1, Math.abs(pose.steer ?? 0) / 0.45) : 0;
      for (let ti = 0; ti < activeTracks.length; ti++) {
        const tr = activeTracks[ti];
        const px = tr.x + tr.motion.x * t;
        const pz = tr.z + tr.motion.z * t;
        if (Math.abs(px - pose.x) > 8.5 && Math.abs(pz - pose.z) > 8.5 &&
            Math.abs(tr.x - pose.x) > 8.5 && Math.abs(tr.z - pose.z) > 8.5) continue;
        let gap = trackGapAtTime(pose, tr, t, halfW, halfL) - tyrePad;
        if (asphaltWeave && tr.kind === "civilian" && t <= 0.36 && Math.abs(tr.forwardM) <= halfL + 1.8) {
          gap = Math.min(gap, boxGapToPoint(pose, tr.x, tr.z, halfW, halfL) - tyrePad);
        }
        if (tr.kind === "pedestrian") minPed = Math.min(minPed, gap);
        else if (asphaltWeave && tr.kind === "civilian") minCiv = Math.min(minCiv, gap);
        else minOther = Math.min(minOther, gap);
      }
      for (let ri = 0; ri < activeForwardRays.length; ri++) {
        const pt = activeForwardRays[ri];
        if (Math.abs(pt.x - pose.x) > 8.5 || Math.abs(pt.z - pose.z) > 8.5) continue;
        const gap = boxGapToPoint(pose, pt.x, pt.z, halfW, halfL) - tyrePad;
        if (pt.kind === "pedestrian") minPed = Math.min(minPed, gap);
        else if (asphaltWeave && pt.kind === "civilian") minCiv = Math.min(minCiv, gap);
        else minOther = Math.min(minOther, gap);
      }
      if (Math.abs(pose.speed) < 0.08) break;
    }
    const pedScore = Math.min(minPed, 3.0) * 6.0 - (minPed < 0.9 ? (0.9 - minPed) * 120.0 : 0);
    let score;
    if (asphaltWeave) {
      const heavyBrakePlant =
        player.vehicleModel === "king-long-microbus" ||
        (player.length ?? 4.2) > 4.5 ||
        (player.spec?.braking ?? VEHICLE.braking) < 7.2;
      const civFloor = heavyBrakePlant ? 1.28 : realisticGrip ? 1.12 : 0.88;
      const civScore = Number.isFinite(minCiv)
        ? Math.min(minCiv, heavyBrakePlant || realisticGrip ? 1.8 : 1.4) * (heavyBrakePlant || realisticGrip ? 3.0 : 2.0) -
          (minCiv < civFloor ? (civFloor - minCiv) * 440.0 : 0)
        : 0;
      const otherScore = Number.isFinite(minOther)
        ? Math.min(minOther, 1.2) * 1.0 - (minOther < 0.42 ? (0.42 - minOther) * 45.0 : 0)
        : 0;
      const urgentDodge = !heavyBrakePlant && realisticGrip && (minCiv < civFloor || minPed < 1.35);
      const flankSwipePenalty =
        flankCivSign !== 0 && steer * flankCivSign > 0.04 ? 65.0 * Math.abs(steer) : 0;
      score =
        pedScore +
        civScore +
        otherScore -
        flankSwipePenalty -
        unsupportedSteps * 4.0 -
        Math.abs(steer - lastSteer) * (urgentDodge ? 0.15 : 0.55) -
        (urgentDodge ? 0 : Math.abs(steer - preferredSteer) * 0.85);
      if (unsupportedSteps > 1) {
        const fbScore = score + supportedSteps * 1.5;
        if (!fallbackBest || fbScore > fallbackBest.score) {
          fallbackBest = { steer, brake: initBrake, score: fbScore, minPed, minCiv, minOther };
        }
        continue;
      }
    } else {
      if (unsupportedSteps > 1) continue;
      const otherScore = Math.min(minOther, 2.5) * 3.0 - (minOther < 0.40 ? (0.40 - minOther) * 65.0 : 0);
      score = pedScore + otherScore - unsupportedSteps * 4.0 - Math.abs(steer - lastSteer) * 0.35;
    }
    if (!best || score > best.score) {
      best = { steer, brake: initBrake, score, minPed, minCiv, minOther };
    }
  }
  const isMicrobusChoose = player.vehicleModel === "king-long-microbus" || (player.length ?? 4.2) > 4.5;
  if (
    asphaltWeave &&
    best &&
    fallbackBest &&
    best.score < -35 &&
    fallbackBest.score > best.score + 60 &&
    (!isMicrobusChoose || (best.minCiv < 0.35 && fallbackBest.minCiv >= 0.70))
  ) {
    return fallbackBest;
  }
  return best ?? fallbackBest ?? { steer: preferredSteer, brake: brakeAmount, score: 0, minPed: Infinity, minCiv: Infinity, minOther: Infinity };
}

function evaluateReverseCandidate(world, model, cand, evidence = null) {
  const { player } = world;
  const { halfW, halfL } = model;
  const deny = (kind, point = null) => {
    if (evidence) evidence.veto = { kind, point };
    return null;
  };
  const guard = guardDispatchAction(world, cand);
  if (guard.reason) return deny(guard.reason);
  const startSup = poseSupported(world, player).supported;
  const closures = world.pursuit?.closures;
  const roadblockBarrier = world.pursuit?.gta?.roadblock?.barrier;
  const statics = world.staticIndex?.near
    ? world.staticIndex.near(player, 14).filter(s => !isRuntimePursuitStatic(s, closures, roadblockBarrier))
    : (world.statics ?? []).filter(s => !isRuntimePursuitStatic(s, closures, roadblockBarrier) && distance(player, s) <= 14);
  const nearStatics = statics.map(s => ({
    s,
    startDist: distance(player, s),
    closeAtStart: overlaps(player, s, 0.24),
  }));
  const dt = rolloutInterval(player, 0.12);
  let pose = initRolloutPose(player);
  const addPose = () => evidence?.path.push({ x: pose.x, z: pose.z, heading: pose.heading });
  addPose();
  let minRear = Infinity, minPed = Infinity;
  for (let step = 0; step < 10; step++) {
    const t = (step + 1) * dt;
    const stepAct = step < 7 ? cand : { steer: cand.steer, gear: -1, throttle: 0, brake: 1 };
    pose = stepPoseWithSlip(pose, stepAct, dt);
    if (startSup && !poseSupported(world, pose).supported) return deny("road-clearance");
    for (const item of nearStatics) {
      if (item.closeAtStart) {
        if (overlaps(pose, item.s, 0.02) && distance(pose, item.s) < item.startDist - 0.01) return deny("road-clearance");
      } else if (overlaps(pose, item.s, 0.18)) {
        return deny("road-clearance");
      }
    }
    for (const tr of model.tracks) {
      const gap = trackGapAtTime(pose, tr, t, halfW, halfL);
      const backingAway = tr.forwardM > 0 && gap >= tr.startGap - 0.01;
      if (tr.kind === "pedestrian") {
        minPed = Math.min(minPed, gap);
        if (!(tr.forwardM > halfL * 0.8 && gap >= tr.startGap + 0.02 && gap >= 0.60) && gap < 1.20) {
          return deny(tr.kind, tr);
        }
      } else {
        minRear = Math.min(minRear, gap);
        const minReq = tr.kind === "police" ? 0.95 : 0.65;
        if (!(backingAway && gap >= Math.min(0.08, tr.startGap - 0.005)) && gap < minReq) {
          return deny(tr.kind, tr);
        }
      }
    }
    for (const pt of model.rearRayPoints) {
      const gap = boxGapToPoint(pose, pt.x, pt.z, halfW, halfL);
      const backingAway = pt.forwardM > 0 && gap >= pt.startGap - 0.01;
      if (pt.kind === "pedestrian") {
        minPed = Math.min(minPed, gap);
        if (!(pt.forwardM > halfL * 0.8 && gap >= pt.startGap + 0.02 && gap >= 0.60) && gap < 1.20) {
          return deny(pt.kind, pt);
        }
      } else {
        minRear = Math.min(minRear, gap);
        const minReq = pt.kind === "police" ? 0.85 : 0.58;
        if (!(backingAway && gap >= Math.min(0.08, pt.startGap - 0.005)) && gap < minReq) {
          return deny(pt.kind, pt);
        }
      }
    }
    addPose();
  }
  const travelM = distance(player, pose);
  return { action: cand, minRear, minPed, travelM, end: pose };
}

function isReverseBlockedByClosingRearRammer(world, model, lowSpeedTicks = 0, poseStalled = false) {
  const player = world?.player;
  if (!player || Boolean(world?.pursuit?.frozenDriver?._faultSuppressRearNitro)) return false;
  if ((model.frontSightM < model.halfL + 1.15 || lowSpeedTicks >= 36) && (Math.abs(player.speed ?? 0) < 0.85 || poseStalled)) {
    return false;
  }
  if (
    shouldForbidReverseUnderRearClosing({
      player,
      scan: world.pursuit?.gta?.scan ?? null,
      frontClearOverrideM: model.frontSightM,
      stalledScans: Math.floor(lowSpeedTicks / 6),
      faultSuppressRearNitro: false,
    })
  ) {
    return true;
  }
  const egoSpd = player.speed ?? 0;
  const latLimit = model.halfW + 2.4;
  for (let i = 0; i < model.tracks.length; i++) {
    const tr = model.tracks[i];
    if (tr.kind !== "police" && tr.kind !== "civilian") continue;
    if (!tr.track?.motionKnown) continue;
    if (tr.forwardM < -18.0 || tr.forwardM > 0.4 || Math.abs(tr.rightM) > latLimit) continue;
    const closingSpeed = tr.motion.x * tr.sinEgo + tr.motion.z * tr.cosEgo - egoSpd;
    const rearGap = Math.max(0.05, -tr.forwardM - model.halfL);
    const ttcS = closingSpeed > 0.25 ? rearGap / closingSpeed : Infinity;
    if (closingSpeed > 2.2 || (closingSpeed > 1.5 && ttcS <= 2.8)) return true;
  }
  return false;
}

function searchObservedBacktrack(world, model, target) {
  if (isReverseBlockedByClosingRearRammer(world, model)) return null;
  const { player } = world;
  const toTarget = Math.atan2(target.x - player.x, target.z - player.z);
  const error = angleDelta(toTarget, player.heading + Math.PI);
  if (Math.abs(error) > 1.1) return null;
  const targetM = distance(player, target);
  const steering = -Math.atan2(2 * (player.spec?.wheelbase ?? VEHICLE.wheelbase) * Math.sin(error),
    Math.max(2, targetM)) / (player.spec?.maxSteer ?? VEHICLE.maxSteer);
  let best = null;
  for (const offset of [0, -0.24, 0.24]) {
    const steer = clamp(steering + offset, -1, 1);
    for (const throttle of [0.78, 0.50]) {
      const evaluated = evaluateReverseCandidate(world, model, { steer, gear: -1, throttle, brake: 0 });
      if (!evaluated) continue;
      const progress = targetM - distance(evaluated.end, target);
      if (progress < 0.08) continue;
      const score = progress * 5 + Math.min(evaluated.minRear, 3) * 0.6 - Math.abs(offset);
      if (!best || score > best.score) best = { action: evaluated.action, score };
      break;
    }
  }
  return best?.action;
}

function searchReversePivot(world, model, lowSpeedTicks = 0, poseStalled = false) {
  if (isReverseBlockedByClosingRearRammer(world, model, lowSpeedTicks, poseStalled)) return null;
  const openLeft = model.frontLeftClear >= model.frontRightClear;
  const preferredSign = openLeft ? 1 : -1;
  const steerOrder = [
    preferredSign * 1.0, preferredSign * 0.70, preferredSign * 0.35, 0,
    -preferredSign * 0.35, -preferredSign * 0.70, -preferredSign * 1.0,
  ];

  let best = null;
  for (const steer of steerOrder) {
    for (const throttle of [0.78, 0.50]) {
      const evaluated = evaluateReverseCandidate(world, model, { steer, gear: -1, throttle, brake: 0 });
      if (!evaluated) continue;
      const alignBonus = Math.sign(steer) === preferredSign ? 0.9 : 0;
      const score = evaluated.travelM * 2.4 + Math.min(evaluated.minRear, 4.0) * 2.5 +
        Math.min(evaluated.minPed, 3.0) * 3.0 + alignBonus;
      if (!best || score > best.score) best = { action: evaluated.action, score };
      break;
    }
  }
  return best;
}

function usefulPocketExit(candidate) {
  return Boolean(
    candidate &&
    candidate.travelM >= 1.5 &&
    candidate.endSpeed >= 1.35 &&
    candidate.minVehClearance >= 0.50 &&
    candidate.minPedClearance >= 1.0 &&
    candidate.minStaticClearance >= 0.42,
  );
}

function rolloutActionPath(player, action, steps = 8) {
  const clean = stripNitro(action);
  const dt = rolloutInterval(player, 0.12);
  let pose = initRolloutPose(player);
  const path = [{ x: pose.x, z: pose.z, heading: pose.heading }];
  for (let i = 0; i < steps; i++) {
    pose = stepPoseWithSlip(pose, clean, dt);
    path.push({ x: pose.x, z: pose.z, heading: pose.heading });
  }
  return path;
}

function buildReverseRecoveryCue(world, model, action, approach = [], travelled = []) {
  const evidence = { path: [], veto: null };
  evaluateReverseCandidate(world, model, action, evidence);
  const path = evidence.path.length >= 2 ? evidence.path : rolloutActionPath(world.player, action, 6);
  const blockers = model.forwardRayPoints
    .filter(pt => pt.forwardM > 0 && pt.rangeM <= model.halfL + 4.8)
    .slice(0, 6);
  return {
    tick: world.tick,
    state: "reversing",
    path,
    approach: Array.isArray(approach) ? approach : [],
    travelled: Array.isArray(travelled) ? travelled : [],
    blockers,
  };
}

function planContainedRetreat(world, scan, model, memory, ctx, corridor, planned) {
  const { player, tick } = world;
  let retreat = memory.containedRetreat;
  const front = model.forwardRayPoints.filter(point => point.kind === "police" &&
    point.forwardM > 0 && point.rangeM <= model.halfL + 5.2);
  if (!retreat) {
    const pinned = front.some(point => point.rangeM <= model.halfL + 3.5 &&
      Math.abs(point.rightM) <= model.halfW + .75);
    if (!pinned || Math.abs(player.speed) > 1.65 || tick < memory.reverseCooldownUntil ||
        (planned.action.gear !== -1 && !corridor.stayedNear(player, tick))) return null;
    if (usefulPocketExit(searchPoweredEvasiveCorridor(world, scan, model, ctx.nominalSteer, ctx))) return null;
    retreat = memory.containedRetreat = {
      x: player.x, z: player.z, heading: player.heading, startedTick: tick,
      expires: tick + Math.round(4.5 / STEP),
      approach: corridor.recentApproach(player, tick), travelled: [{ x: player.x, z: player.z }], action: null,
      exit: null, lastPath: null,
      stallOrigin: { x: player.x, z: player.z }, stalledTicks: 0, lastHoldTick: tick,
    };
    memory.reverseRecovery = null;
  }

  const recordHoldStallAndCheckAbort = () => {
    const elapsed = retreat.lastHoldTick !== undefined
      ? Math.max(1, Math.min(18, tick - retreat.lastHoldTick))
      : PURSUIT_SCAN_TICKS;
    retreat.lastHoldTick = tick;
    if (!retreat.stallOrigin || distance(player, retreat.stallOrigin) >= 0.25) {
      retreat.stallOrigin = { x: player.x, z: player.z };
      retreat.stalledTicks = 0;
      return false;
    }
    retreat.stalledTicks = (retreat.stalledTicks ?? 0) + elapsed;
    if (retreat.stalledTicks >= 24) {
      memory.containedRetreat = null;
      memory.reverseCooldownUntil = tick + Math.round(2.4 / STEP);
      return true;
    }
    return false;
  };

  const setback = (retreat.x - player.x) * Math.sin(retreat.heading) +
    (retreat.z - player.z) * Math.cos(retreat.heading);
  if (!retreat.exit && distance(player, retreat.travelled.at(-1)) >= .55)
    retreat.travelled.push({ x: player.x, z: player.z });
  const cue = { tick, approach: retreat.approach, travelled: [...retreat.travelled], blockers: front };
  const hold = { steer: 0, gear: -1, throttle: 0, brake: 1 };
  if (retreat.exit || setback >= RETREAT_SETBACK_M || tick >= retreat.expires) {
    if (!retreat.exit && Math.abs(player.speed) > .35) {
      const settlingPath = retreat.lastPath?.length >= 2 ? retreat.lastPath : rolloutActionPath(player, hold, 5);
      return { action: hold, maneuver: "settling-containment-retreat",
        reason: null, recovery: { ...cue, state: "settling", path: settlingPath } };
    }

    if (!retreat.exit && setback >= RETREAT_SETBACK_M - .35) {
      retreat.exit = { x: player.x, z: player.z, until: tick + Math.round(3.2 / STEP) };
    }
    if (!retreat.exit || tick >= retreat.exit.until ||
        (distance(player, retreat.exit) >= 5.5 && distance(player, retreat) >= 3.2)) {
      memory.containedRetreat = null;
      memory.reverseCooldownUntil = tick + Math.round(.8 / STEP);
      if (retreat.exit && memory.goal) {
        corridor.pocket = { x: retreat.x, z: retreat.z, left: true, goalId: memory.goal.id, expires: tick + Math.round(9 / STEP) };
      }
      return null;
    }
    const exit = searchPoweredEvasiveCorridor(world, scan, model, ctx.lastSteer, {
      ...ctx, desiredHeading: player.heading, nominalSteer: ctx.lastSteer, pocketExit: retreat,
    }) ?? searchPoweredEvasiveCorridor(world, scan, model, ctx.nominalSteer, ctx);
    if (usefulPocketExit(exit)) {
      memory.containedRetreat = null;
      memory.reverseCooldownUntil = tick + Math.round(1.6 / STEP);
      if (memory.goal) {
        corridor.pocket = { x: retreat.x, z: retreat.z, left: true, goalId: memory.goal.id, expires: tick + Math.round(9 / STEP) };
      }
      return { action: exit.action, maneuver: "leaving-containment-pocket", reason: "PREDICTIVE_EVADE_LANE",
        recovery: { ...cue, state: "turning", path: rolloutActionPath(player, exit.action, 8) } };
    }
    if (recordHoldStallAndCheckAbort()) return null;
    return { action: { ...hold, gear: 1 }, maneuver: "holding-containment-exit", reason: "PREDICTIVE_REVERSE_BLOCKED",
      recovery: { ...cue, state: "holding", kind: "exit-clearance", path: [] } };
  }

  const evidence = { path: [], veto: null };
  const remembered = retreat.approach.at(-1);
  const target = remembered && distance(player, remembered) > 2.2 ? remembered : null;
  let action = target && searchObservedBacktrack(world, model, target);
  if (!action) action = retreat.action && evaluateReverseCandidate(world, model, retreat.action) ? retreat.action
    : searchReversePivot(world, model)?.action;
  if (action && evaluateReverseCandidate(world, model, action, evidence)) {
    retreat.action = action;
    retreat.lastPath = evidence.path;
    retreat.stallOrigin = { x: player.x, z: player.z };
    retreat.stalledTicks = 0;
    retreat.lastHoldTick = tick;
    return { action, maneuver: "committed-containment-retreat", reason: "PREDICTIVE_REVERSE_ESCAPE",
      recovery: { ...cue, state: "reversing", path: evidence.path } };
  }

  // Always check if a powered forward exit lane is open before holding at 0 km/h — even if a cruiser is ahead-left/right.
  const exit = searchPoweredEvasiveCorridor(world, scan, model, ctx.nominalSteer, ctx);
  if (usefulPocketExit(exit)) {
    memory.containedRetreat = null;
    memory.reverseCooldownUntil = tick + Math.round(1.6 / STEP);
    return { action: exit.action, maneuver: "leaving-containment-pocket", reason: "PREDICTIVE_EVADE_LANE",
      recovery: { ...cue, state: "turning", path: rolloutActionPath(player, exit.action, 8) } };
  }

  if (recordHoldStallAndCheckAbort()) return null;

  evaluateReverseCandidate(world, model, retreat.action ?? { steer: 0, gear: -1, throttle: .78, brake: 0 }, evidence);
  const kind = evidence.veto?.kind ?? "road-clearance";
  const rear = model.rearRayPoints.filter(point => point.kind === kind && point.rangeM <= 8 &&
    Math.abs(point.rightM) <= model.halfW + 2.2);
  const point = evidence.veto?.point;
  if (point && (point.track?.ageS ?? 0) === 0) rear.push(point);
  return {
    action: hold, maneuver: "holding-containment-retreat",
    reason: "PREDICTIVE_REVERSE_BLOCKED",
    recovery: { ...cue, state: "holding", kind, path: [], blockers: [...front, ...rear] },
  };
}

function coastStaysSupported(world, cand, steps = 7) {
  const { player } = world;
  if (!poseSupported(world, player).supported) return true;
  const dt = rolloutInterval(player, 0.12);
  let pose = initRolloutPose(player);
  for (let i = 0; i < steps; i++) {
    pose = stepPoseWithSlip(pose, cand, dt);
    if (!poseSupported(world, pose).supported) return false;
  }
  return true;
}

function synthesizeGuardConflict(model, guardReason, speed) {
  if (!guardReason) return null;
  let minForward = Infinity;
  for (const pt of model.forwardRayPoints) {
    if (pt.kind === guardReason && pt.forwardM > 0 && pt.rangeM < minForward) minForward = pt.rangeM;
  }
  for (const tr of model.tracks) {
    if (tr.kind === guardReason && tr.forwardM > 0 && tr.forwardM < minForward) minForward = tr.forwardM;
  }
  const seconds = Number(clamp(minForward / Math.max(2, speed), 0.2, 4.0).toFixed(2));
  return { seconds, kind: guardReason, trackId: null, motionKnown: false };
}

function smoothGasBrakeTransition(action, lastAction, speed, urgent) {
  if (!lastAction || action.gear !== lastAction.gear || action.gear !== 1) return action;
  if (action.nitro >= 0.5 && action.brake === 0 && action.throttle > 0.2) return action;
  if (lastAction.brake > 0.15 && action.throttle > 0.15 && action.brake === 0)
    return { ...stripNitro(action), throttle: 0.12, brake: 0 };
  if (!urgent && lastAction.throttle > 0.15 && action.brake > 0.15 && action.brake <= 0.45) {
    return { ...stripNitro(action), throttle: 0, brake: 0.12 };
  }
  return action;
}

function isRuntimePursuitStatic(body, closures, roadblockBarrier) {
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

function smoothSteerAction(world, scan, action, memory, emergency, tacticalMode = null, allowCurbLip = false) {
  if (!memory.lastAction || action.gear !== memory.lastAction.gear) return action;
  if (tacticalMode === "ENCIRCLEMENT_BREAKOUT" || tacticalMode === "CHICANE_WEAVE") {
    return action;
  }
  const elapsed = Math.max(STEP, (world.tick - memory.tick) * STEP);
  const crispInflection =
    tacticalMode === "CHICANE_WEAVE" || tacticalMode === "ENCIRCLEMENT_BREAKOUT";
  const fastTactical =
    crispInflection ||
    tacticalMode === "GAP_THREAD" ||
    tacticalMode === "LOS_EVASIVE_TURN";
  const maxRate = crispInflection
    ? 9.2
    : fastTactical
      ? 7.2
      : tacticalMode
        ? (emergency ? 6.0 : 3.2)
        : (emergency ? 4.0 : 2.4);
  const maxDelta = elapsed * maxRate;
  const steer = clamp(action.steer, memory.lastAction.steer - maxDelta, memory.lastAction.steer + maxDelta);
  if (Math.abs(steer - action.steer) < 1e-4) return action;
  if (tacticalMode === "CHICANE_WEAVE" && Math.abs(action.steer - memory.lastAction.steer) <= 0.95) {
    return action;
  }
  const smooth = { ...action, steer };
  const guardOpts = allowCurbLip ? { allowCurbLip: true } : null;
  if (smooth.brake > 0) {
    if (smooth.brake === 1) return smooth;
    return guardDispatchAction(world, smooth, guardOpts).reason ? action : smooth;
  }
  if (!predictEscapeConflict(world.player, scan, smooth)) {
    const checked = guardDispatchAction(world, smooth, guardOpts);
    if (!checked.reason && (!(action.nitro >= 0.5) || checked.action.nitro >= 0.5)) return checked.action;
  }
  return action;
}

const RAW_REAR_BOOST_REACH_M = 10.5;

// An interceptor that is already driving at the car cannot be braked away from: the shield cannot
// stop short of a body that closes faster than the car brakes. The only thing left to choose is how
// the contact lands. Full lock away from the interceptor (with light braking) turns a square
// head-on hit into a glancing one at a fraction of the normal closing speed, so inside the last
// ~second the action is picked for that, then checked by the normal shield.
const HEAD_ON_COMMIT_TTC_S = 1.1;
const HEAD_ON_MIN_TTC_S = 0.10;
const HEAD_ON_MIN_CLOSING_MPS = 10;
const HEAD_ON_PATROL_HALF_LENGTH_M = 2.6;
const HEAD_ON_COMMIT_TICKS = 30;
const HEAD_ON_MAX_EPISODE_TICKS = 54;
const HEAD_ON_COOLDOWN_TICKS = 120;

// An oncoming patrol only counts when it is in the car's lane or steering into it: one passing in
// the opposite lane closes just as fast but keeps its lateral offset.
function selectImminentHeadOn(player, scan) {
  const halfW = (player.width ?? 1.85) / 2;
  const halfL = (player.length ?? 4.2) / 2;
  let best = null;
  for (const track of scan.tracks) {
    if (track.kind !== "police" || track.ageS > 0.15 || !track.motionKnown) continue;
    if (track.forwardM < 2 || track.forwardM > 32) continue;
    const closing = -track.forwardMps;
    if (closing < HEAD_ON_MIN_CLOSING_MPS) continue;
    const laneHalfM = halfW + 1.05;
    const lateralClosing = -Math.sign(track.rightM || 1) * track.rightMps;
    if (Math.abs(track.rightM) > laneHalfM + 0.6 && lateralClosing < 1.5) continue;
    const ttc = Math.max(0.05, track.forwardM - halfL - HEAD_ON_PATROL_HALF_LENGTH_M) / closing;
    const lateral = track.rightM + track.rightMps * ttc;
    if (Math.abs(lateral) > laneHalfM + 1.2) continue;
    if (!best || ttc < best.ttc) best = { ttc, lateral, closing };
  }
  return best;
}

function planHeadOnLastMomentDodge(world, scan, hybrid, memory) {
  const { player } = world;
  const episode = memory.headOnDodge;
  const committed = episode && episode.untilTick >= world.tick ? episode : null;
  if (episode && world.tick < episode.cooldownUntil && !committed) return null;
  if (!(player.speed >= 3.0)) {
    memory.headOnDodge = null;
    return null;
  }
  const threat = selectImminentHeadOn(player, scan);
  if (!threat || threat.ttc > HEAD_ON_COMMIT_TTC_S || threat.ttc < HEAD_ON_MIN_TTC_S) {
    if (!threat || threat.ttc > HEAD_ON_COMMIT_TTC_S) memory.headOnDodge = null;
    return null;
  }
  if (committed && world.tick - committed.startTick > HEAD_ON_MAX_EPISODE_TICKS) {
    memory.headOnDodge = { ...committed, untilTick: -1, cooldownUntil: world.tick + HEAD_ON_COOLDOWN_TICKS };
    return null;
  }
  let side;
  if (committed) side = committed.side;
  else if (Math.abs(threat.lateral) >= 0.6) side = threat.lateral > 0 ? -1 : 1;
  else {
    const model = hybrid?.worldModel;
    side = model && model.frontRightClearSum < model.frontLeftClearSum ? -1 : 1;
  }
  const candidates = [
    { steer: side, throttle: 0, brake: 0.35, gear: 1 },
    { steer: side * 0.7, throttle: 0, brake: 0.35, gear: 1 },
    { steer: side, throttle: 0, brake: 0, gear: 1 },
    { steer: 0, throttle: 0, brake: 1, gear: 1 },
  ];
  for (const candidate of candidates) {
    const checked = guardDispatchAction(world, candidate);
    if (checked.reason) continue;
    memory.headOnDodge = {
      side,
      startTick: committed?.startTick ?? world.tick,
      untilTick: world.tick + HEAD_ON_COMMIT_TICKS,
      cooldownUntil: world.tick + HEAD_ON_COMMIT_TICKS + HEAD_ON_COOLDOWN_TICKS,
    };
    return checked.action;
  }
  return null;
}

// A patrol on the rear bumper (or alongside it) is exactly when a powered forward action should be
// boosted. Planner branches that reach a plain powered action without Nitro get the same audited
// upgrade the hybrid branch applies: tactical corridor check, then the shield, never a veto bypass.
function hasRearBoostThreat(world, scan) {
  const { player } = world;
  const halfW = (player.width ?? 1.85) / 2;
  const halfL = (player.length ?? 4.2) / 2;
  const reach = RAW_REAR_BOOST_REACH_M + halfL;
  const lateral = halfW + 2.5;
  for (const track of scan.tracks) {
    if (track.kind !== "police" || track.ageS > 0.35) continue;
    if (track.forwardM <= 1.0 && track.forwardM >= -reach && Math.abs(track.rightM) <= lateral) return true;
  }
  const angleStep = (Math.PI * 2) / scan.rays.length;
  for (let i = 0; i < scan.rays.length; i++) {
    const ray = scan.rays[i];
    if (ray.kind !== "police" || ray.rangeM > reach + 4) continue;
    const angle = i * angleStep;
    const forward = ray.rangeM * Math.cos(angle);
    if (forward <= 1.0 && forward >= -reach && Math.abs(ray.rangeM * Math.sin(angle)) <= lateral) return true;
  }
  return false;
}

function boostPoweredAction(world, plan) {
  const action = plan?.action;
  if (!action || action.gear !== 1 || (action.nitro ?? 0) >= 0.5) return plan;
  const { player } = world;
  const powered = action.brake === 0 && action.throttle >= 0.35;
  const coastingAtSpeed =
    action.brake === 0 &&
    action.throttle < 0.35 &&
    !plan.predictedConflict &&
    player.vehicleModel === "king-long-microbus" &&
    (world.player.speed ?? 0) >= 14.0 &&
    (plan.tacticalMode === "OPEN_SPRINT" ||
      (typeof plan.maneuver === "string" && plan.maneuver.includes("open-sprint")) ||
      plan.maneuver === "s-curve-gap-thread" ||
      plan.maneuver === "timed-slip-gap-escape");
  if (!powered && !coastingAtSpeed) return plan;
  const driver = world.pursuit?.frozenDriver;
  if (driver?._faultSuppressRearNitro || plan.nitroSuppressedByPedestrian) return plan;
  if (typeof plan.nitroReason === "string" && plan.nitroReason.startsWith("suppressed-by-")) return plan;
  if ((player.speed ?? 0) < -0.5) return plan;
  const charge = Number.isFinite(player.nitroCharge) ? player.nitroCharge : 1;
  if (charge < (player.nitroActive ? 0.03 : 0.18)) return plan;
  let scan;
  try {
    scan = requireDispatchScan(world);
  } catch {
    return plan;
  }
  if (!hasRearBoostThreat(world, scan)) return plan;
  const audit = decideTacticalNitro(world, null, plan.situation ?? null, { ...action, throttle: Math.max(action.throttle, 0.95), brake: 0 });
  if (audit.nitro !== 1) return plan;
  const guardOpts = plan.allowCurbLip || plan.allowPoliceUnpin
    ? { allowCurbLip: Boolean(plan.allowCurbLip), allowPoliceUnpin: Boolean(plan.allowPoliceUnpin) }
    : null;
  const checked = guardDispatchAction(world, audit.actionWithNitro, guardOpts);
  if (checked.reason || !((checked.action.nitro ?? 0) >= 0.5)) return plan;
  return { ...plan, action: checked.action, appliedAction: checked.action, nitroReason: "rear-threat-boost-upgrade" };
}

export function planSmartEscapeAction(world, requestedAction, options = {}) {
  const plan = planSmartEscapeActionCore(world, requestedAction, options);
  const upgraded = boostPoweredAction(world, plan);
  if (upgraded !== plan) {
    const memory = memories.get(world.pursuit?.gta ?? world.pursuit ?? world.player);
    if (memory) memory.lastAction = upgraded.action;
  }
  return upgraded;
}

function planSmartEscapeActionCore(world, requestedAction, options = {}) {
  const scan = requireDispatchScan(world);
  const { player } = world;
  const key = world.pursuit?.gta ?? world.pursuit ?? player;
  let memory = memories.get(key);
  if (!memory || world.tick < memory.tick) {
    memory = {
      tick: world.tick,
      goal: null,
      bestDistanceM: Infinity,
      progressTick: world.tick,
      lastAction: null,
      brakeUntil: -1,
      brakeHoldUntil: -1,
      brakeConflict: null,
      evadeSide: 0,
      evadeUntil: -1,
      lowSpeedTicks: 0,
      reverseRecovery: null,
      reverseCooldownUntil: -1,
      corridorBlocked: false,
    };
    memories.set(key, memory);
  }

  const dtTicks = Math.max(1, world.tick - memory.tick);
  memory.lowDisplacementTicks = samplePursuitOdometry(world, scan)?.lowDisplacementTicks ?? 0;
  const poseStalled = memory.lowDisplacementTicks >= 18;
  const episodeTick = world.tick - (world.pursuit?.startedTick ?? 0);
  if (episodeTick > 30 && Math.abs(player.speed) < 1.0) {
    memory.lowSpeedTicks += dtTicks;
  } else if (Math.abs(player.speed) >= 2.2) {
    memory.lowSpeedTicks = 0;
  }

  let corridorMemory = null;
  const routeMemory = world.pursuit?.gta?.config?.routeMemory;
  const committedRetreat = routeMemory === OBSERVED_CORRIDOR_RETREAT;
  if (routeMemory === OBSERVED_CORRIDOR_MEMORY || committedRetreat) {
    corridorMemory = memory.corridorMemory ??= new ObservedCorridorMemory();
    corridorMemory.observe(player, scan, world.tick, memory.goal?.id, memory.reverseRecovery?.startedTick);
  }
  const pocket = corridorMemory?.pocket;
  const leftFailedPrefix = pocket?.left && memory.goal?.id === pocket.goalId;
  const remaining = memory.goal ? distance(player, memory.goal) : Infinity;
  if (remaining < memory.bestDistanceM - 4) {
    memory.bestDistanceM = remaining;
    memory.progressTick = world.tick;
  }
  const isSurviveMode = Boolean(world.pursuit?.survive);
  const corridorBlocker = !isSurviveMode || !memory.goal ? escapeCorridorBlocker(world, scan) : null;
  const newlyBlockedCorridor = !isSurviveMode && Boolean(corridorBlocker) && !memory.corridorBlocked &&
    world.tick - (memory.lastGoalPlanTick ?? -99) >= 18;
  memory.corridorBlocked = Boolean(corridorBlocker);
  if (!memory.goal || remaining < 18 || newlyBlockedCorridor || leftFailedPrefix ||
      (!isSurviveMode && world.tick - memory.progressTick > Math.round(14 / STEP))) {
    if (leftFailedPrefix) pocket.left = false;
    const goal = selectSensorEscapeGoal(world, scan, memory.goal, pocket);
    memory.lastGoalPlanTick = world.tick;
    if (goal) {
      const sameGoalSpot = memory.goal && memory.goal.roadId === goal.roadId && distance(memory.goal, goal) < 14;
      if (!sameGoalSpot) memory.goal = goal;
      memory.bestDistanceM = distance(player, memory.goal);
      memory.progressTick = world.tick;
    }
  }
  if (memory.goal && world.pursuit?.gta) world.pursuit.gta.escapeGoal = memory.goal;

  const drivingRoads = world.drivingRoads ?? world.district?.drivingRoads ?? world.roads ?? world.district?.roads ?? null;
  const useHybridPlanner = Boolean(world.pursuit?.gta?.config?.chasePaceProfile === HIGH_TEMPO_CHASE_PROFILE || options?.forceHybrid);
  let _lazyModel = useHybridPlanner ? null : collectObstacleModel(player, scan, drivingRoads);
  const getModel = () => (_lazyModel ??= collectObstacleModel(player, scan, drivingRoads));
  const routeFrontSightM = _lazyModel ? _lazyModel.frontSightM : fastFrontSightM(player, scan, drivingRoads);
  const explicitGoal = world.pursuit?.gta?.publicRouteGoal ?? world.pursuit?.gta?.escapeGoal ?? null;
  const explicitGoalKey = explicitGoal ? `${explicitGoal.id ?? ""}:${explicitGoal.x}:${explicitGoal.z}:${explicitGoal.leg ?? 0}` : null;
  let curRoadId = null;
  if (drivingRoads?.length) {
    for (let ri = 0; ri < drivingRoads.length; ri++) {
      const r = drivingRoads[ri];
      if (!r || r.parkingBay || r.supportApron) continue;
      const pr = roadProject(r, player);
      if (pr.absLateral <= (r.width ?? 8) * 0.5 + 1.5 && pr.along >= r.min - 2 && pr.along <= r.max + 2) {
        curRoadId = r.id;
        break;
      }
    }
  }
  let rc = memory._routeCache;
  if (!rc || rc.goalKey !== explicitGoalKey || (curRoadId && rc.roadId && curRoadId !== rc.roadId) ||
      (player.x - rc.x) ** 2 + (player.z - rc.z) ** 2 > 14 * 14) {
    const freshGuide = dispatchRouteGuide(world, CLEARANCE_ROUTE_CONTEXT);
    const freshPreview = freshGuide?.path?.length ? freshGuide.path.slice(0, 56).map(({ x, z }) => ({ x, z })) : null;
    rc = memory._routeCache = {
      guide: freshGuide,
      routePreview: freshPreview,
      goalKey: explicitGoalKey,
      roadId: curRoadId,
      x: player.x,
      z: player.z,
      tick: world.tick,
    };
  }
  const guide = rc.guide;
  const routePreview = rc.routePreview;
  const route = smartRouteAction(world, routeFrontSightM, guide);
  const asphaltWeave = world.pursuit?.gta?.config?.chaseWeavingProfile === "asphalt-weave-v1";
  const recognitionMode = options?.recognitionMode ?? "v2-full";
  const hybrid = useHybridPlanner
    ? planHybridEscape(world, requestedAction, {
    recognitionMode,
    routeAction: route?.action ?? null,
    routeTargetHeading: route?.targetHeading ?? null,
    routeCurveSpeedMps: route?.curveTargetSpeedMps ?? null,
    routeTargetSpeedMps: route?.targetSpeedMps ?? null,
    escapeHeading: world.pursuit?.crazy && !world.pursuit?.survive && memory.goal
      ? Math.atan2(memory.goal.x - player.x, memory.goal.z - player.z) : null,
    nominalSteer: route ? route.action.steer : (requestedAction?.steer ?? 0),
  }) : null;
  const faultSuppressRearNitro = Boolean(world?.pursuit?.frozenDriver?._faultSuppressRearNitro);
  const hybridMetadata = hybrid ? {
    plannerId: hybrid.plannerId,
    recognitionMode: hybrid.recognitionMode,
    recognizedHazard: hybrid.recognizedHazard ?? null,
    situation: hybrid.situation ?? null,
    tacticalMode: hybrid.tacticalMode,
    tacticalScores: hybrid.tacticalScores,
    ppoAction: requestedAction,
    modelPreserved: false,
    nitroReason: hybrid.nitroReason,
    searchBestTrajectory: hybrid.searchBestTrajectory,
    cameraForecast: hybrid.cameraForecast,
    allowCurbLip: Boolean(hybrid.allowCurbLip),
    allowPoliceUnpin: Boolean(hybrid.allowPoliceUnpin),
  } : { modelPreserved: false };
  if (
    hybrid &&
    (hybrid.tacticalMode === "ENCIRCLEMENT_BREAKOUT" ||
      hybrid.situation?.forwardCorridorSealed ||
      hybrid.allowPoliceUnpin)
  ) {
    memory.brakeUntil = -1;
    memory.brakeHoldUntil = -1;
    memory.brakeConflict = null;
  }
  const headOnDodge = faultSuppressRearNitro || world.pursuit?.survive || !isCertifiedPursuit(world) ? null : planHeadOnLastMomentDodge(world, scan, hybrid, memory);
  if (headOnDodge) {
    memory.brakeUntil = memory.brakeHoldUntil = -1;
    memory.brakeConflict = null;
    memory.interceptorPass = null;
    memory.lastAction = headOnDodge;
    memory.tick = world.tick;
    return {
      ...hybridMetadata,
      modelPreserved: false,
      controller: SMART_ESCAPE_CONTROL,
      action: headOnDodge,
      appliedAction: headOnDodge,
      reason: "PREDICTIVE_EVADE_LANE",
      maneuver: "head-on-last-moment-dodge",
      nitroReason: "head-on-dodge",
      nitroSuppressedByPedestrian: false,
      escapeDestination: memory.goal,
      predictedConflict: null,
      routeTracking: route,
      routePreview,
    };
  }
  const pendingPass = memory.interceptorPass?.untilTick > world.tick ? memory.interceptorPass : null;
  const hybridHeadOn = hybrid?.worldModel?.headOnInterceptor;
  if (hybrid && !faultSuppressRearNitro && Math.abs(player.speed ?? 0) >= 4 &&
      (pendingPass || (hybridHeadOn?.forwardM >= 7 && hybridHeadOn.ttc <= 2.35)) &&
      !hybrid.situation?.forwardCorridorSealed && !hybrid.allowPoliceUnpin &&
      hybrid.searchBestTrajectory?.family !== "interceptor-sidestep") {
    const headOnContext = {
      desiredHeading: hybrid.worldModel.roadCtx.roadHeading,
      lastSteer: memory.lastAction?.steer ?? requestedAction.steer,
      nearStatics: hybrid.worldModel.nearStatics.map(body => ({ body })),
    };
    const pass = tryInterceptorSidestep(world, getModel(), headOnContext, hybridHeadOn, pendingPass);
    if (pass && (pendingPass || Math.abs(pass.action.steer) >= 0.18)) {
      memory.interceptorPass = { ...pass, untilTick: pendingPass?.untilTick ?? world.tick +
        Math.ceil(clamp(hybridHeadOn.ttc + 0.24, 0.4, 1.1) / STEP) };
      memory.brakeUntil = memory.brakeHoldUntil = -1;
      memory.brakeConflict = null;
      memory.lastAction = pass.action;
      memory.tick = world.tick;
      return {
        ...hybridMetadata,
        modelPreserved: preservesPpoSteering(pass.action, requestedAction),
        controller: SMART_ESCAPE_CONTROL,
        action: pass.action,
        appliedAction: pass.action,
        reason: "PREDICTIVE_EVADE_LANE",
        maneuver: "interceptor-sidestep",
        nitroReason: pass.nitro.reason,
        nitroSuppressedByPedestrian: pass.nitro.corridor.suppressedByPedestrian,
        escapeDestination: memory.goal,
        predictedConflict: null,
        routeTracking: route,
        routePreview,
      };
    }
    memory.interceptorPass = null;
  }
  if (hybrid?.feasible && hybrid.action) {
    const hybridPedSuppressed = Boolean(hybrid.nitroSuppressedByPedestrian);
    const rawHybridAct =
      faultSuppressRearNitro || hybridPedSuppressed || hybrid.nitroSuppressedBySteeredCivilian
        ? stripNitro(hybrid.action)
        : hybrid.action;
    const bestFam = hybrid.searchBestTrajectory?.family;
    const hybridAct =
      rawHybridAct.nitro >= 0.5 || bestFam === "interceptor-sidestep" || bestFam === "labyrinth-chain" || bestFam === "ray-gap" || hybrid.allowPoliceUnpin
        ? rawHybridAct
        : smoothSteerAction(
            world,
            scan,
            rawHybridAct,
            memory,
            hybrid.tacticalMode !== "OPEN_SPRINT",
            hybrid.tacticalMode,
            hybrid.allowCurbLip,
          );
    const guardOpts =
      hybrid.allowCurbLip || hybrid.allowPoliceUnpin
        ? { allowCurbLip: Boolean(hybrid.allowCurbLip), allowPoliceUnpin: Boolean(hybrid.allowPoliceUnpin) }
        : null;
    let hybridChecked = guardDispatchAction(world, hybridAct, guardOpts);
    if (hybridChecked.reason && hybridAct !== rawHybridAct) {
      const rawChecked = guardDispatchAction(world, rawHybridAct, guardOpts);
      if (!rawChecked.reason) hybridChecked = rawChecked;
    }
    if (!hybridChecked.reason) {
      const revCue =
        hybridChecked.action.gear === -1
          ? buildReverseRecoveryCue(world, getModel(), hybridChecked.action, [], [])
          : undefined;
      memory.brakeUntil = -1;
      memory.brakeHoldUntil = -1;
      memory.brakeConflict = null;
      memory.lastAction = hybridChecked.action;
      memory.tick = world.tick;
      return {
        ...hybridMetadata,
        modelPreserved: preservesPpoSteering(hybridChecked.action, requestedAction),
        nitroReason: hybridAct.nitro >= 0.5 && !(hybridChecked.action.nitro >= 0.5)
          ? "shield-withheld-nitro" : hybrid.nitroReason,
        appliedAction: hybridChecked.action,
        controller: SMART_ESCAPE_CONTROL,
        action: hybridChecked.action,
        reason: hybrid.reason,
        maneuver: hybrid.maneuver,
        nitroSuppressedByPedestrian: hybridPedSuppressed,
        escapeDestination: memory.goal,
        predictedConflict: null,
        routeTracking: route,
        routePreview,
        ...(revCue ? { recovery: revCue } : {}),
      };
    }
  }

  if (
    options?.deferFinalBrakeShield &&
    hybrid &&
    !hybrid.feasible &&
    asphaltWeave &&
    (player.speed ?? 0) >= 1.5 &&
    memory.lowSpeedTicks < 18 &&
    !poseStalled &&
    !memory.containedRetreat &&
    !corridorMemory?.retreat &&
    !memory.reverseRecovery &&
    !memory.displacementUnpin
  ) {
    const roadH = hybrid.worldModel?.roadCtx?.roadHeading;
    const maxSteer = player.spec?.maxSteer ?? VEHICLE.maxSteer;
    const wheelbase = player.spec?.wheelbase ?? VEHICLE.wheelbase;
    const nomBrakeSteer = Number.isFinite(roadH)
      ? clamp(Math.atan2(2 * wheelbase * Math.sin(angleDelta(roadH, player.heading ?? 0)), 6.0) / maxSteer, -1, 1)
      : clamp(route ? route.action.steer : (requestedAction?.steer ?? 0), -1, 1);
    const brakeOne = { steer: nomBrakeSteer, throttle: 0, brake: 1, gear: 1 };
    const fastKind = hybrid.worldModel?.hasDirectPedHazard
      ? "pedestrian"
      : (hybrid.recognizedHazard === "civilian" ? "civilian" : "police");
    const fastConflict = {
      seconds: Number(clamp((hybrid.worldModel?.frontClearM ?? 8) / Math.max(2, player.speed ?? 2), 0.2, 4.0).toFixed(2)),
      kind: fastKind,
      trackId: null,
      motionKnown: false,
    };
    memory.brakeUntil = world.tick + Math.round(0.24 / STEP);
    memory.brakeHoldUntil = Math.max(memory.brakeHoldUntil, world.tick + Math.round(0.24 / STEP));
    memory.brakeConflict = fastConflict;
    memory.lastAction = brakeOne;
    memory.tick = world.tick;
    return {
      ...hybridMetadata,
      modelPreserved: false,
      controller: SMART_ESCAPE_CONTROL,
      action: brakeOne,
      appliedAction: brakeOne,
      reason: "PREDICTIVE_TRAFFIC_BRAKE",
      maneuver: "anticipatory-yield",
      nitroReason: "braking-or-coasting",
      nitroSuppressedByPedestrian: Boolean(fastKind === "pedestrian" || hybrid.worldModel?.onAsphaltPedCaution),
      escapeDestination: memory.goal,
      predictedConflict: fastConflict,
      routeTracking: route,
      routePreview,
    };
  }

  const model = getModel();

  const planned = (world.pursuit?.crazy || hybrid) ? {
    action: requestedAction, reason: null, maneuver: "ppo-proposal",
    nitroSuppressedByPedestrian: model.pedCaution,
  } : planPakoEvasiveAction(world, requestedAction);
  const { policeThreats } = model;
  const closePolicePocket = !route && policeThreats.some(
    threat => Math.hypot(player.x - threat.x, player.z - threat.z) < 12,
  );
  const pedSuppressed = Boolean(planned.nitroSuppressedByPedestrian || model.pedCaution);

  const desiredHeading = route?.targetHeading ??
    (memory.goal ? Math.atan2(memory.goal.x - player.x, memory.goal.z - player.z) : player.heading);
  const lastSteer = memory.lastAction?.steer ?? (player.steer ?? 0) / (player.spec?.maxSteer ?? VEHICLE.maxSteer);
  const activeEvadeSide = world.tick < memory.evadeUntil ? memory.evadeSide : 0;
  const closures = world.pursuit?.closures;
  const roadblockBarrier = world.pursuit?.gta?.roadblock?.barrier;
  let _cachedNearStatics = null;
  let _cachedStartSupported = undefined;
  const getNearStatics = () => {
    if (_cachedNearStatics !== null) return _cachedNearStatics;
    const nearbyStatics = world.staticIndex?.near
      ? world.staticIndex.near(player, 54).filter(s => !isRuntimePursuitStatic(s, closures, roadblockBarrier))
      : (world.statics ?? []).filter(s => !isRuntimePursuitStatic(s, closures, roadblockBarrier) && distance(player, s) <= 54);
    _cachedNearStatics = nearbyStatics.filter(
      s => SOLID_PROP_KINDS.includes(s.kind),
    ).map(s => ({
      body: s,
      pole: true,
      startDistanceM: distance(player, s),
      overlappingAtStart: overlaps(player, s, 0.18),
    }));
    return _cachedNearStatics;
  };

  const ctx = {
    desiredHeading,
    lastSteer,
    nominalSteer: route ? route.action.steer : planned.action.steer,
    evadeSide: activeEvadeSide,
    get startSupported() {
      if (_cachedStartSupported === undefined) _cachedStartSupported = poseSupported(world, player).supported;
      return _cachedStartSupported;
    },
    get nearStatics() {
      return getNearStatics();
    },
    drivingRoads,
    asphaltWeave,
  };

  const headOn = hybrid
    ? null
    : selectHeadOnInterceptor(player, model.tracks, model.halfW, model.halfL, model.forwardRayPoints);
  const committedPass = !hybrid && memory.interceptorPass?.untilTick > world.tick ? memory.interceptorPass : null;
  const dodge = !hybrid && !faultSuppressRearNitro && (
    (committedPass && tryInterceptorSidestep(world, model, ctx, headOn, committedPass)) ||
    (headOn && player.speed >= 4 && Math.abs(headOn.rightM) <= model.halfW + 2.4 &&
      tryInterceptorSidestep(world, model, ctx, headOn))
  );
  if (dodge) {
    memory.interceptorPass = { ...dodge, untilTick: committedPass?.untilTick ?? world.tick +
      Math.ceil(clamp(headOn.ttc + 0.28, 0.4, 1.25) / STEP) };
    memory.brakeUntil = memory.brakeHoldUntil = -1;
    memory.brakeConflict = null;
    memory.lastAction = dodge.action;
    memory.tick = world.tick;
    return {
      ...hybridMetadata,
      modelPreserved: preservesPpoSteering(dodge.action, requestedAction),
      controller: SMART_ESCAPE_CONTROL,
      action: dodge.action,
      appliedAction: dodge.action,
      reason: "PREDICTIVE_EVADE_LANE",
      maneuver: "interceptor-sidestep",
      nitroReason: dodge.nitro.reason,
      nitroSuppressedByPedestrian: dodge.nitro.corridor.suppressedByPedestrian,
      escapeDestination: memory.goal,
      predictedConflict: null,
      routeTracking: route,
      routePreview,
    };
  }
  memory.interceptorPass = null;
  if (Math.abs(player.speed ?? 0) < 1) memory.slowSinceTick ??= world.tick;
  else memory.slowSinceTick = null;
  // The fallback unpin is for a body that has made no progress for ~0.5 s, not for a short yield.
  const wedgedForUnpin = (memory.lowDisplacementTicks ?? 0) >= 30 ||
    (memory.slowSinceTick !== null && world.tick - memory.slowSinceTick >= 30);
  const unpin = (!hybrid || !hybrid.feasible) && (memory.displacementUnpin || (wedgedForUnpin && !hybrid?._ranDisplacementUnpin))
    ? findDisplacementUnpin(world, hybrid?.worldModel ?? null, memory, hybrid?.situation ?? null, ctx.nominalSteer, poseStalled)
    : null;
  if (unpin) {
    memory.lastAction = unpin.action;
    memory.tick = world.tick;
    return {
      ...hybridMetadata,
      modelPreserved: preservesPpoSteering(unpin.action, requestedAction),
      controller: SMART_ESCAPE_CONTROL,
      action: unpin.action,
      appliedAction: unpin.action,
      reason: unpin.action.gear === -1 ? "PREDICTIVE_REVERSE_ESCAPE" : "PREDICTIVE_EVADE_LANE",
      maneuver: "displacement-unpin",
      allowCurbLip: true,
      allowPoliceUnpin: true,
      nitroSuppressedByPedestrian: pedSuppressed,
      escapeDestination: memory.goal,
      predictedConflict: null,
      routeTracking: route,
      routePreview,
    };
  }

  if (committedRetreat && scan.tick === world.tick) {
    const recovery = planContainedRetreat(world, scan, model, memory, ctx, corridorMemory, planned);
    const passiveHoldInHybrid = Boolean(
      hybrid &&
      recovery &&
      (recovery.maneuver === "holding-containment-retreat" || recovery.maneuver === "holding-containment-exit"),
    );
    if (passiveHoldInHybrid) {
      memory.containedRetreat = null;
      memory.reverseCooldownUntil = world.tick + Math.round(1.4 / STEP);
    } else if (recovery) {
      memory.lastAction = recovery.action;
      memory.tick = world.tick;
      return { ...planned, ...hybridMetadata, appliedAction: recovery.action, ...recovery, controller: SMART_ESCAPE_CONTROL,
        nitroSuppressedByPedestrian: pedSuppressed, escapeDestination: memory.goal,
        predictedConflict: null, routeTracking: route, routePreview };
    }
  }

  const retreat = corridorMemory?.retreat;
  if (retreat && scan.tick === world.tick && !pedSuppressed && (player.speed < 2.2 || poseStalled)) {
    const action = searchObservedBacktrack(world, model, corridorMemory.target(player));
    if (action) {
      const checked = guardDispatchAction(world, action);
      const recovery = buildReverseRecoveryCue(
        world,
        model,
        checked.action,
        corridorMemory.recentApproach?.(player, world.tick) ?? [],
        [],
      );
      memory.reverseRecovery = null;
      memory.lastAction = checked.action;
      memory.tick = world.tick;
      return {
        ...planned,
        ...hybridMetadata,
        appliedAction: checked.action,
        controller: SMART_ESCAPE_CONTROL,
        action: checked.action,
        reason: checked.reason ?? "PREDICTIVE_REVERSE_ESCAPE",
        maneuver: "observed-corridor-backtrack",
        nitroSuppressedByPedestrian: pedSuppressed,
        escapeDestination: memory.goal,
        predictedConflict: null,
        routeTracking: route,
        routePreview,
        recovery,
        recoveryStartedTick: retreat.startedTick,
      };
    }
  }

  // 1. Continue an active reverse-pivot recovery unless a clean forward exit has opened.
  if (memory.reverseRecovery) {
    const rev = memory.reverseRecovery;
    const revAge = world.tick - rev.startedTick;
    let exitForward = null;
    if (world.tick >= (rev.minExitTick ?? rev.startedTick + Math.round(0.35 / STEP))) {
      const cand = searchPoweredEvasiveCorridor(world, scan, model, ctx.nominalSteer, ctx);
      if (cand && cand.endSpeed > 1.2 && cand.travelM > 0.9 && cand.minVehClearance > 0.60 &&
          cand.minPedClearance > 1.35 && cand.minStaticClearance > 0.45) {
        exitForward = cand;
      }
    }
    let revCand = { steer: rev.steer, gear: -1, throttle: rev.throttle ?? 0.72, brake: 0 };
    let revStillSafe = Boolean(evaluateReverseCandidate(world, model, revCand));
    if (!revStillSafe && !exitForward && world.tick < rev.untilTick) {
      const altRev = searchReversePivot(world, model);
      if (altRev) {
        rev.steer = altRev.action.steer;
        rev.throttle = altRev.action.throttle;
        revCand = altRev.action;
        revStillSafe = true;
      }
    }
    if (exitForward || world.tick >= rev.untilTick || !revStillSafe) {
      memory.reverseRecovery = null;
      const cooldownS = exitForward ? 1.5 : (revAge < 18 ? 0.15 : 0.70);
      memory.reverseCooldownUntil = world.tick + Math.round(cooldownS / STEP);
      if (exitForward) {
        memory.lowSpeedTicks = 0;
        const finalAct = smoothSteerAction(world, scan, exitForward.action, memory, true, hybrid?.tacticalMode);
        const checked = guardDispatchAction(world, finalAct);
        memory.lastAction = checked.action;
        memory.tick = world.tick;
        return {
          ...planned,
          ...hybridMetadata,
          appliedAction: checked.action,
          controller: SMART_ESCAPE_CONTROL,
          action: checked.action,
          reason: checked.reason ?? "PREDICTIVE_EVADE_LANE",
          maneuver: "unstuck-forward-launch",
          nitroSuppressedByPedestrian: pedSuppressed,
          escapeDestination: memory.goal,
          predictedConflict: null,
          routeTracking: route,
          routePreview,
        };
      }
    } else {
      if (rev.travelled && distance(player, rev.travelled.at(-1)) >= 0.55) {
        rev.travelled.push({ x: player.x, z: player.z });
      }
      const revChecked = guardDispatchAction(world, revCand);
      const recovery = buildReverseRecoveryCue(
        world,
        model,
        revChecked.action,
        [],
        rev.travelled ? [...rev.travelled] : [],
      );
      memory.lastAction = revChecked.action;
      memory.tick = world.tick;
      return {
        ...planned,
        ...hybridMetadata,
        appliedAction: revChecked.action,
        controller: SMART_ESCAPE_CONTROL,
        action: revChecked.action,
        reason: "PREDICTIVE_REVERSE_ESCAPE",
        maneuver: "unstuck-reverse-pivot",
        nitroSuppressedByPedestrian: pedSuppressed,
        escapeDestination: memory.goal,
        predictedConflict: null,
        routeTracking: route,
        routePreview,
        recovery,
      };
    }
  }

  const speed = Math.max(0, player.speed);
  const braking = Math.max(4.0, player.spec?.braking ?? VEHICLE.braking);

  // 2. Build nominal forward action (prefer smooth route tracking when available).
  let nominal = stripNitro(planned.action);
  let usingRoute = false;
  if (route && planned.reason !== "PREDICTIVE_REVERSE_ESCAPE") {
    nominal = { ...route.action };
    usingRoute = true;
  }
  const nominalDirSightM = directionalSightM(scan, player, nominal.steer, drivingRoads);
  const nominalSightCap = computeSightSpeedCap(player, nominalDirSightM);
  const pincerClosePolice = policeThreats.some(
    threat =>
      (threat.forwardM <= 5.5 && Math.hypot(threat.rightM, threat.forwardM) <= 15.0) ||
      (threat.forwardM <= 0.5 && threat.forwardM >= -(model.halfL + 9.5) && Math.abs(threat.rightM) <= model.halfW + 1.85),
  );
  const reqNitroSightM = pincerClosePolice && speed <= 22.5
    ? Math.max(15.0, (speed * speed) / (2 * braking) + 5.5)
    : 28;
  const maxFallbackBoostSpd = player.vehicleModel === "king-long-microbus" ? 19.2 : 22.8;
  const hybridAlreadyVetoedForward = Boolean(
    hybrid && !hybrid.feasible && speed >= 2.2 && memory.lowSpeedTicks < 18 && !poseStalled,
  );
  const nomNitroDecision =
    !hybridAlreadyVetoedForward && nominal.gear === 1 && nominal.brake === 0 && !faultSuppressRearNitro && speed <= maxFallbackBoostSpd
      ? decideTacticalNitro(
          world,
          hybrid?.worldModel ?? null,
          hybrid?.situation ?? null,
          { ...nominal, throttle: Math.max(nominal.throttle ?? 0, 0.96), brake: 0, gear: 1 },
        )
      : null;
  const dirNomPedSuppressed = Boolean(nomNitroDecision?.corridor?.suppressedByPedestrian);
  let allowNitro =
    !hybridAlreadyVetoedForward &&
    !faultSuppressRearNitro &&
    !dirNomPedSuppressed &&
    (nomNitroDecision?.nitro === 1 ||
      (Boolean(planned.action.nitro) && !pedSuppressed && braking >= 5.6 && nominalDirSightM >= reqNitroSightM));
  if (usingRoute) {
    allowNitro =
      allowNitro &&
      route.action.brake === 0 &&
      (nomNitroDecision?.nitro === 1 ||
        ((pincerClosePolice || route.curveTargetSpeedMps >= (player.maxSpeed ?? 28) - 2.0) &&
          Math.abs(route.action.steer) < (pincerClosePolice ? 0.38 : 0.18)));
    if (allowNitro) nominal = { ...nominal, throttle: Math.max(nominal.throttle ?? 0, 0.96) };
  } else if (planned.reason === "PREDICTIVE_REVERSE_ESCAPE" && !guardDispatchAction(world, nominal).reason) {
    allowNitro = false;
  } else if (allowNitro && nomNitroDecision?.nitro === 1) {
    nominal = { ...nominal, throttle: Math.max(nominal.throttle ?? 0, 0.96) };
  }

  // Respect directional sensor sightline speed cap even when not using route tracking (except guard-verified nitro bursts).
  if (!allowNitro && nominal.gear === 1 && nominal.brake === 0 && speed > nominalSightCap + 0.8) {
    nominal = { ...nominal, throttle: speed > nominalSightCap + 1.8 ? 0 : Math.min(nominal.throttle, 0.25) };
  }

  const nominalConflict = hybridAlreadyVetoedForward
    ? null
    : (nominal.gear === 1 ? predictEscapeConflict(player, scan, nominal, drivingRoads) : null);
  const nominalGuard = hybridAlreadyVetoedForward
    ? {
        reason: model.nearestForwardPed ? "pedestrian" : (model.nearestForwardBlocker?.kind ?? "police"),
        action: { ...nominal, throttle: 0, brake: 1 },
      }
    : guardDispatchAction(world, nominal);
  const nominalClear = (!hybridAlreadyVetoedForward && nominal.gear === 1)
    ? nominalForwardClearances(player, model, nominal, drivingRoads)
    : { minOnRoadPed: Infinity, minSidewalkPed: Infinity, minForwardVeh: Infinity, minForwardStatic: Infinity };
  const pedTooClose = nominalClear.minOnRoadPed < (asphaltWeave ? 3.0 : 2.25) ||
    nominalClear.minSidewalkPed < 0.45;
  const vehAheadClose = asphaltWeave && nominalClear.minForwardVeh < 1.65;
  const wasBraking = Boolean(memory.lastAction && memory.lastAction.brake > 0.15);
  const needsCorridorSearch =
    nominal.gear !== 1 ||
    Boolean(nominalConflict) ||
    Boolean(nominalGuard.reason) ||
    pedTooClose ||
    vehAheadClose ||
    nominal.brake > 0.05 ||
    planned.reason === "SAFETY_INTERVENTION" ||
    activeEvadeSide !== 0 ||
    wasBraking ||
    (memory.lowSpeedTicks >= 18 || poseStalled);

  let action = nominal;
  let reason = nominalGuard.reason ?? (
    usingRoute
      ? null
      : (planned.reason === "PREDICTIVE_REVERSE_ESCAPE" && nominal.gear !== -1 ? null : planned.reason)
  );
  let maneuver = usingRoute ? "route-cruise" : planned.maneuver;
  let reportedConflict = nominalConflict;
  let emergencySteer = false;

  if (!needsCorridorSearch) {
    memory.brakeUntil = -1;
    memory.brakeHoldUntil = -1;
    memory.brakeConflict = null;
    if (allowNitro) action = { ...action, nitro: 1 };
    if ((action.nitro ?? 0) < 0.5) {
      action = smoothGasBrakeTransition(action, memory.lastAction, speed, false);
    }
    action = smoothSteerAction(world, scan, action, memory, false);
  } else {
    const powered = (hybrid && !hybrid.feasible)
      ? null
      : searchPoweredEvasiveCorridor(world, scan, model, ctx.nominalSteer, ctx);

    // If we are stuck at low speed and forward only offers a tiny blocked creep, break out with reverse-pivot.
    const stuckWithPoorForward =
      world.tick >= memory.reverseCooldownUntil &&
      (memory.lowSpeedTicks >= 30 || poseStalled) &&
      (!powered || powered.travelM < 0.75);
    const reverseBreakout = stuckWithPoorForward ? searchReversePivot(world, model, Math.max(memory.lowSpeedTicks, memory.lowDisplacementTicks), poseStalled) : null;

    // Brief brake-hold hysteresis only while the nominal conflict is still active and
    // the alternate powered corridor is tight; never self-extend or lock into false braking.
    const holdBrakeBriefly = Boolean(
      wasBraking &&
      powered &&
      world.tick < memory.brakeHoldUntil &&
      nominalConflict &&
      speed > 2.0 &&
      (powered.minVehClearance < 0.72 || powered.minPedClearance < 1.45),
    );

    if (reverseBreakout) {
      memory.reverseRecovery = {
        steer: reverseBreakout.action.steer,
        throttle: reverseBreakout.action.throttle,
        startedTick: world.tick,
        minExitTick: world.tick + Math.round((closePolicePocket ? 2.2 : 0.35) / STEP),
        untilTick: world.tick + Math.round((closePolicePocket ? 3.2 : 0.75) / STEP),
        travelled: [{ x: player.x, z: player.z }],
      };
      memory.brakeUntil = -1;
      memory.brakeHoldUntil = -1;
      memory.brakeConflict = null;
      action = reverseBreakout.action;
      reason = "PREDICTIVE_REVERSE_ESCAPE";
      maneuver = "unstuck-reverse-pivot";
    } else if (powered && !holdBrakeBriefly) {
      const turnOverspeed = powered.safeTurnSpeed !== undefined && speed > powered.safeTurnSpeed + 1.4;
      const tightPedSqueeze = nominalConflict?.kind === "pedestrian" &&
        powered.minPedClearance < 2.35 && speed > 8.5;
      const staticTurnInCheck = nominalConflict?.kind === "static" &&
        powered.minStaticClearance < 1.85 && speed > 11.5;
      const needTurnInBrake = Boolean(
        nominalConflict &&
        nominalConflict.seconds >= 0.5 &&
        nominalConflict.seconds <= 2.35 &&
        (turnOverspeed || tightPedSqueeze || staticTurnInCheck),
      );

      if (needTurnInBrake) {
        const excess = Math.max(0.8, speed - Math.min(powered.safeTurnSpeed ?? 8.0, speed - 0.9));
        const trailBrake = clamp(excess / 6.5, 0.13, 0.36);
        action = { steer: powered.action.steer, gear: 1, throttle: 0, brake: trailBrake };
        action = smoothGasBrakeTransition(action, memory.lastAction, speed, nominalConflict.seconds < 1.15);
        if (action.brake > 0.15) {
          memory.brakeHoldUntil = Math.max(memory.brakeHoldUntil, world.tick + Math.round(0.18 / STEP));
        }
        reason = "PREDICTIVE_TRAFFIC_BRAKE";
        maneuver = "evasive-turn-in-brake";
        emergencySteer = true;
      } else {
        action = powered.action;
        const powNitroDecision =
          !faultSuppressRearNitro && action.gear === 1 && action.brake === 0 && !pedTooClose && speed <= maxFallbackBoostSpd
            ? decideTacticalNitro(
                world,
                hybrid?.worldModel ?? null,
                hybrid?.situation ?? null,
                { ...action, throttle: Math.max(action.throttle ?? 0, hybrid ? 0.90 : 0.96), brake: 0, gear: 1 },
              )
            : null;
        const poweredDirSightM = powered.directionalSightM ?? directionalSightM(scan, player, action.steer, drivingRoads);
        const canBoostPowered =
          !faultSuppressRearNitro &&
          Boolean(planned.action.nitro) &&
          !Boolean(powNitroDecision?.corridor?.suppressedByPedestrian) &&
          braking >= 5.6 &&
          poweredDirSightM >= (pincerClosePolice && speed <= 17.5 ? 15.0 : 28);
        if (powNitroDecision?.nitro === 1) {
          action = powNitroDecision.actionWithNitro;
        } else if (
          canBoostPowered &&
          !nominalConflict &&
          !pedTooClose &&
          Math.abs(action.steer) < (pincerClosePolice ? 0.42 : 0.18) &&
          action.throttle >= 0.80 &&
          action.brake === 0
        ) {
          action = { ...action, nitro: planned.action.nitro };
        }
        if ((action.nitro ?? 0) < 0.5) {
          action = smoothGasBrakeTransition(action, memory.lastAction, speed, false);
        }
        const fallbackPlannedReason =
          planned.reason === "SAFETY_INTERVENTION" ||
          (planned.reason === "PREDICTIVE_REVERSE_ESCAPE" && action.gear !== -1)
            ? "PREDICTIVE_EVADE_LANE"
            : planned.reason;
        reason = Math.abs(action.steer - ctx.nominalSteer) > 0.10
          ? "PREDICTIVE_EVADE_LANE"
          : (usingRoute ? null : fallbackPlannedReason);
        maneuver = pedTooClose ? "early-pedestrian-bypass" : "powered-evade-corridor";
        emergencySteer = Boolean(nominalConflict || nominalGuard.reason || vehAheadClose || pedTooClose);
        memory.brakeUntil = -1;
        memory.brakeHoldUntil = -1;
        memory.brakeConflict = null;
      }

      if (Math.abs(powered.action.steer - ctx.nominalSteer) > 0.12) {
        memory.evadeSide = Math.sign(powered.action.steer - ctx.nominalSteer);
        memory.evadeUntil = world.tick + Math.round(0.55 / STEP);
      } else if (!nominalConflict && !pedTooClose) {
        memory.evadeSide = 0;
        memory.evadeUntil = -1;
      }
      action = smoothSteerAction(world, scan, action, memory, emergencySteer);
    } else if (holdBrakeBriefly) {
      const needed = speed / Math.max(0.25, nominalConflict.seconds - 0.45);
      const brake = clamp(needed / braking, 0.22, 0.75);
      action = smoothSteerAction(world, scan, { steer: powered.action.steer, gear: 1, throttle: 0, brake }, memory, true);
      reason = "PREDICTIVE_TRAFFIC_BRAKE";
      maneuver = "anticipatory-yield";
    } else {
      // No safe powered forward corridor exists (or holding brake hysteresis).
      // Try reverse-pivot if wedged, else proportional brake.
      const shouldUnstuck =
        world.tick >= memory.reverseCooldownUntil &&
        (memory.lowSpeedTicks >= 18 || poseStalled ||
          (Math.abs(player.speed) < 0.65 && memory.lowSpeedTicks >= 12));
      const reversePivot = shouldUnstuck ? searchReversePivot(world, model, Math.max(memory.lowSpeedTicks, memory.lowDisplacementTicks), poseStalled) : null;

      if (reversePivot) {
        memory.reverseRecovery = {
          steer: reversePivot.action.steer,
          throttle: reversePivot.action.throttle,
          startedTick: world.tick,
          minExitTick: world.tick + Math.round((closePolicePocket ? 2.2 : 0.35) / STEP),
          untilTick: world.tick + Math.round((closePolicePocket ? 3.2 : 0.75) / STEP),
          travelled: [{ x: player.x, z: player.z }],
        };
        memory.brakeUntil = -1;
        memory.brakeHoldUntil = -1;
        memory.brakeConflict = null;
        action = reversePivot.action;
        reason = "PREDICTIVE_REVERSE_ESCAPE";
        maneuver = "unstuck-reverse-pivot";
      } else if (planned.reason === "PREDICTIVE_REVERSE_ESCAPE" && nominal.gear === -1 && !nominalGuard.reason &&
          Boolean(searchReversePivot(world, model))) {
        memory.brakeUntil = -1;
        memory.brakeHoldUntil = -1;
        memory.brakeConflict = null;
        action = nominal;
        reason = "PREDICTIVE_REVERSE_ESCAPE";
        maneuver = planned.maneuver;
      } else {
        const planned4 = stripNitro(planned.action);
          const plannedSafeEscape =
          (memory.lowSpeedTicks >= 18 || poseStalled) &&
          planned4.brake === 0 &&
          planned4.throttle > 0.1 &&
          planned.reason !== "SAFETY_INTERVENTION" &&
          !guardDispatchAction(world, planned4).reason &&
          (planned4.gear === -1
            ? Boolean(evaluateReverseCandidate(world, model, planned4))
            : !predictEscapeConflict(player, scan, planned4, drivingRoads));
        if (plannedSafeEscape) {
          memory.brakeUntil = -1;
          memory.brakeHoldUntil = -1;
          memory.brakeConflict = null;
          action = smoothGasBrakeTransition(planned4, memory.lastAction, speed, false);
          action = smoothSteerAction(world, scan, action, memory, true);
          reason = planned.reason === "PREDICTIVE_REVERSE_ESCAPE" && action.gear !== -1
            ? "PREDICTIVE_EVADE_LANE"
            : (planned.reason ?? "PREDICTIVE_EVADE_LANE");
          maneuver = planned.maneuver ?? "evasive-fallback";
        } else {
        const guardConflict = nominalGuard.reason
          ? synthesizeGuardConflict(model, nominalGuard.reason, speed)
          : null;
        const bestConflict = nominalConflict || guardConflict;
        if (bestConflict) {
          memory.brakeUntil = world.tick + Math.round(0.24 / STEP);
          memory.brakeConflict = bestConflict;
        }
        const activeConflict = bestConflict ||
          (world.tick < memory.brakeUntil && speed > 0.35 ? memory.brakeConflict : null);
        reportedConflict = activeConflict;
        if (activeConflict) {
          const needed = speed / Math.max(0.25, activeConflict.seconds - 0.45);
          const brake = clamp(needed / braking, 0.25, 1);
          const chosenBrake = chooseBestBrakingSteer(world, model, ctx.nominalSteer, lastSteer, brake, Boolean(hybrid && !hybrid.feasible));
          const rawAppliedBrake =
            asphaltWeave &&
            Math.abs(chosenBrake.steer) >= 0.14 &&
            chosenBrake.minCiv >= 0.48 &&
            (model.pedCaution || chosenBrake.minCiv < 1.15 || chosenBrake.minPed < 1.60)
              ? (chosenBrake.brake ?? Math.min(brake, 0.55))
              : brake;
          const appliedBrake =
            asphaltWeave && Math.abs(chosenBrake.steer) >= 0.14 && speed > 10.5
              ? Math.min(rawAppliedBrake, 0.94)
              : rawAppliedBrake;
          let brakeAct = { steer: chosenBrake.steer, gear: 1, throttle: 0, brake: appliedBrake };
          brakeAct = smoothGasBrakeTransition(
            brakeAct,
            memory.lastAction,
            speed,
            activeConflict.seconds <= 1.35 || brake > 0.45,
          );
          if (brakeAct.brake > 0.15) {
            memory.brakeHoldUntil = Math.max(memory.brakeHoldUntil, world.tick + Math.round(0.24 / STEP));
          }
          action = (asphaltWeave ? (chosenBrake.minCiv < 1.35 || chosenBrake.minPed < 1.45) : (chosenBrake.minOther < 0.70 || chosenBrake.minPed < 1.10))
            ? brakeAct
            : smoothSteerAction(world, scan, brakeAct, memory, true);
          reason = "PREDICTIVE_TRAFFIC_BRAKE";
          maneuver = "anticipatory-yield";
        } else if (asphaltWeave && nominal.gear === 1 && !nominalGuard.reason && !nominalConflict &&
            nominal.brake <= 0.05 && planned.reason !== "SAFETY_INTERVENTION" &&
            nominalClear.minOnRoadPed >= 1.15 && nominalClear.minSidewalkPed >= 0.38 &&
            coastStaysSupported(world, nominal, 6)) {
          // Proactive soft-weave search found no wider adjacent lane, while nominal itself is shield-safe and conflict-free:
          // proceed smoothly along nominal at controlled throttle instead of locking into guarded-yield at 0 km/h.
          const safeModThrottle = nominalClear.minOnRoadPed < 1.8
            ? (speed < 8.0 ? Math.min(nominal.throttle, 0.55) : 0)
            : (speed < 14.0 ? Math.max(0.45, Math.min(nominal.throttle, 0.85)) : Math.min(nominal.throttle, 0.35));
          const proceedAct = { steer: nominal.steer, gear: 1, throttle: safeModThrottle, brake: 0 };
          if (!guardDispatchAction(world, proceedAct).reason && !predictEscapeConflict(player, scan, proceedAct, drivingRoads)) {
            action = smoothGasBrakeTransition(proceedAct, memory.lastAction, speed, false);
            action = smoothSteerAction(world, scan, action, memory, false);
            reason = usingRoute ? null : planned.reason;
            maneuver = usingRoute ? "route-cruise" : "controlled-corridor-cruise";
          } else {
            const coastAct = { steer: nominal.steer, gear: 1, throttle: 0, brake: 0 };
            action = smoothGasBrakeTransition(coastAct, memory.lastAction, speed, false);
            action = smoothSteerAction(world, scan, action, memory, false);
            reason = null;
            maneuver = "smooth-coast";
          }
        } else if (nominal.gear === 1 && !nominalGuard.reason && !nominalConflict && model.frontSightM > 14 &&
            coastStaysSupported(world, { steer: nominal.steer, gear: 1, throttle: 0, brake: 0 })) {
          // Corridor search rejected aggressive steers (e.g. near a tight curb), but coasting stays on-road
          // and the road ahead is clear: coast smoothly instead of triggering a false hard brake.
          const coastAct = speed > 3.5
            ? { steer: nominal.steer, gear: 1, throttle: 0, brake: 0 }
            : (planned.action.gear === 1 && !guardDispatchAction(world, stripNitro(planned.action)).reason
              ? stripNitro(planned.action)
              : { steer: nominal.steer, gear: 1, throttle: 0, brake: 0 });
          action = smoothGasBrakeTransition(coastAct, memory.lastAction, speed, false);
          action = smoothSteerAction(world, scan, action, memory, false);
          reason = null;
          maneuver = "smooth-coast";
        } else {
          const brake = speed > 0.5 ? 0.65 : 1;
          const safeSteer = chooseBestBrakingSteer(world, model, ctx.nominalSteer, lastSteer, brake, Boolean(hybrid && !hybrid.feasible)).steer;
          const closestKind = model.forwardRayPoints.reduce(
            (best, pt) => (pt.forwardM > 0 && pt.rangeM < best.rangeM ? pt : best),
            { kind: "static", rangeM: model.frontSightM },
          ).kind;
          reportedConflict = synthesizeGuardConflict(model, nominalGuard.reason ?? closestKind, speed);
          memory.brakeHoldUntil = Math.max(memory.brakeHoldUntil, world.tick + Math.round(0.24 / STEP));
          action = smoothSteerAction(world, scan, { steer: safeSteer, gear: 1, throttle: 0, brake }, memory, true);
          reason = nominalGuard.reason ?? "SAFETY_INTERVENTION";
          maneuver = "guarded-yield";
        }
        }
      }
    }
  }

  const canAuditFallbackNitro = action.gear === 1 && (action.brake ?? 0) === 0 && (action.throttle ?? 0) > 0;
  const finalFallbackNitroAudit = canAuditFallbackNitro
    ? decideTacticalNitro(
        world,
        hybrid?.worldModel ?? null,
        hybrid?.situation ?? null,
        action,
      )
    : { nitro: 0, reason: "braking-or-coasting", corridor: { viable: false, suppressedByPedestrian: Boolean(reportedConflict?.kind === "pedestrian"), suppressedByFrontalPolice: false } };
  const directionalFallbackPedSuppressed = Boolean(
    finalFallbackNitroAudit.corridor.suppressedByPedestrian,
  );
  const guardOpts = hybrid?.allowCurbLip && asphaltWeave ? { allowCurbLip: true } : null;
  let nitroReason = finalFallbackNitroAudit.reason;
  if (faultSuppressRearNitro || directionalFallbackPedSuppressed || reportedConflict?.kind === "pedestrian" ||
      finalFallbackNitroAudit.corridor.suppressedByFrontalPolice || (hybrid && !finalFallbackNitroAudit.corridor.viable)) {
    action = stripNitro(action);
  } else if (hybrid && finalFallbackNitroAudit.nitro === 1) {
    const boosted = guardDispatchAction(world, finalFallbackNitroAudit.actionWithNitro, guardOpts);
    if (!boosted.reason && boosted.action.nitro >= 0.5) action = boosted.action;
    else nitroReason = boosted.reason ?? "shield-withheld-nitro";
  }
  let checked = options?.deferFinalBrakeShield && action.brake === 1 && !((action.nitro ?? 0) >= 0.5)
    ? { action: stripNitro(action), reason: null }
    : guardDispatchAction(world, action, guardOpts);
  const vetoReason = checked.reason;
  if (vetoReason && (action.brake ?? 0) < 1) {
    // Emit brake=1 without materializing lazy chooseSafeBrakingAction twice (selectDispatchMovement runs it once).
    checked = { action: { steer: action.steer, throttle: 0, brake: 1, gear: action.gear }, reason: vetoReason };
  }
  if (action.nitro >= 0.5 && !(checked.action.nitro >= 0.5)) nitroReason = vetoReason ?? "shield-withheld-nitro";
  if (vetoReason && !reportedConflict) {
    reportedConflict = synthesizeGuardConflict(model, vetoReason, speed);
  }
  const reverseCue = checked.action.gear === -1 &&
    (maneuver === "unstuck-reverse-pivot" || reason === "PREDICTIVE_REVERSE_ESCAPE")
    ? buildReverseRecoveryCue(
        world,
        model,
        checked.action,
        [],
        memory.reverseRecovery?.travelled ? [...memory.reverseRecovery.travelled] : [],
      )
    : undefined;
  const rawFinalReason = checked.reason ?? reason;
  const finalReason = rawFinalReason === "PREDICTIVE_REVERSE_ESCAPE" && checked.action.gear !== -1
    ? "PREDICTIVE_EVADE_LANE"
    : rawFinalReason;
  memory.lastAction = checked.action;
  memory.tick = world.tick;
  return {
    ...planned,
    ...hybridMetadata,
    modelPreserved: !checked.reason && preservesPpoSteering(checked.action, requestedAction),
    nitroReason,
    appliedAction: checked.action,
    controller: SMART_ESCAPE_CONTROL,
    action: checked.action,
    reason: finalReason,
    maneuver,
    nitroSuppressedByPedestrian: directionalFallbackPedSuppressed || reportedConflict?.kind === "pedestrian",
    escapeDestination: memory.goal,
    predictedConflict: reportedConflict,
    routeTracking: route,
    routePreview,
    ...(reverseCue ? { recovery: reverseCue } : {}),
  };
}

export function assistManualChaseAction(world, rawAction) {
  if (!world?.player || !rawAction) return rawAction;
  if (world.pursuit?.phase && world.pursuit.phase !== "running") return rawAction;
  let scan;
  try {
    scan = requireDispatchScan(world);
  } catch {
    return rawAction;
  }

  if (rawAction.gear !== 1 || rawAction.brake > 0 || rawAction.throttle <= 0) {
    return guardDispatchAction(world, rawAction).action;
  }

  const { player } = world;
  const drivingRoads = world.drivingRoads ?? world.district?.drivingRoads ?? world.roads ?? world.district?.roads ?? null;
  const model = collectObstacleModel(player, scan, drivingRoads);
  const guard = guardDispatchAction(world, rawAction);
  const conflict = predictEscapeConflict(player, scan, rawAction, drivingRoads);
  const clear = nominalForwardClearances(player, model, rawAction, drivingRoads);
  const nominalPedClear = clear.minOnRoadPed;
  const hasConflict =
    Boolean(guard.reason) ||
    Boolean(conflict && conflict.seconds <= 2.0) ||
    nominalPedClear < 1.8 ||
    clear.minSidewalkPed < 0.38 ||
    clear.minForwardVeh < 1.35 ||
    clear.minForwardStatic < 0.65;

  const key = world.pursuit?.gta ?? world.pursuit ?? player;
  let mem = manualMemories.get(key);
  if (!mem || world.tick < mem.tick) {
    mem = { tick: world.tick, lastSteer: rawAction.steer, evadeSide: 0, evadeUntil: -1 };
    manualMemories.set(key, mem);
  }

  if (!hasConflict) {
    mem.lastSteer = rawAction.steer;
    mem.tick = world.tick;
    return rawAction;
  }

  const closures = world.pursuit?.closures;
  const roadblockBarrier = world.pursuit?.gta?.roadblock?.barrier;
  const nearbyStatics = world.staticIndex?.near
    ? world.staticIndex.near(player, 54).filter(s => !isRuntimePursuitStatic(s, closures, roadblockBarrier))
    : (world.statics ?? []).filter(s => !isRuntimePursuitStatic(s, closures, roadblockBarrier) && distance(player, s) <= 54);
  const nearStatics = nearbyStatics.filter(
    s => SOLID_PROP_KINDS.includes(s.kind),
  ).map(s => ({
    body: s,
    pole: true,
    startDistanceM: distance(player, s),
    overlappingAtStart: overlaps(player, s, 0.18),
  }));
  const lastSteer = mem.lastSteer ?? clamp((player.steer ?? 0) / (player.spec?.maxSteer ?? VEHICLE.maxSteer), -1, 1);
  const activeEvadeSide = world.tick < mem.evadeUntil ? mem.evadeSide : 0;
  const ctx = {
    desiredHeading: player.heading + rawAction.steer * 0.5,
    lastSteer,
    nominalSteer: rawAction.steer,
    evadeSide: activeEvadeSide,
    startSupported: poseSupported(world, player).supported,
    nearStatics,
    drivingRoads,
    asphaltWeave: true,
  };

  const powered = searchPoweredEvasiveCorridor(world, scan, model, rawAction.steer, ctx);
  if (powered) {
    let chosen = powered.action;
    const minDesiredThrottle = Math.min(1, Math.max(0.75, rawAction.throttle));
    if (chosen.throttle < minDesiredThrottle) {
      const faster = { ...chosen, throttle: minDesiredThrottle };
      if (evaluateForwardCandidate(world, scan, model, faster, ctx)) {
        chosen = faster;
      }
    }
    if ((rawAction.nitro ?? 0) >= 0.5 && !model.pedCaution && Math.abs(chosen.steer) < 0.20 && chosen.brake === 0) {
      chosen = { ...chosen, nitro: 1 };
    }
    if (Math.abs(chosen.steer - rawAction.steer) > 0.10) {
      mem.evadeSide = Math.sign(chosen.steer - rawAction.steer);
      mem.evadeUntil = world.tick + Math.round(0.55 / STEP);
    }
    const checked = guardDispatchAction(world, chosen).action;
    mem.lastSteer = checked.steer;
    mem.tick = world.tick;
    return checked;
  }

  const speed = Math.max(0, player.speed);
  const braking = Math.max(4.0, player.spec?.braking ?? VEHICLE.braking);
  const conflictSec = conflict?.seconds ?? 0.9;
  const brake = guard.reason ? 1 : clamp((speed / Math.max(0.25, conflictSec - 0.35)) / braking, 0.35, 1);
  const safeSteer = chooseBestBrakingSteer(world, model, rawAction.steer, lastSteer, brake).steer;
  const braked = guardDispatchAction(world, { steer: safeSteer, gear: 1, throttle: 0, brake }).action;
  mem.lastSteer = braked.steer;
  mem.tick = world.tick;
  return braked;
}
