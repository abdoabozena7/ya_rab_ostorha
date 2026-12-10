import { VEHICLE } from "./config.js";
import { overlaps } from "./geometry.js";
import {
  integrateVehicle,
  followPathSteerInto,
  preparePathGeometry,
  vehicleProbeInto,
  createVehicleProbeScratch,
} from "./vehicle.js";
import { LIVE_MANUAL_DRIVE_PROFILE, SAFE_SPACE_PROFILE } from "./vehicle-spec.js";
import { junctionLimit } from "./junctions.js";
import { signalSpeedLimit } from "./signals.js";
import { isCityHunt, survivalGhostPair } from "./pursuit-survival.js";
const distantSafeCache = new WeakMap();

const _rawNearScratch = [];
let _nearCap = 256;
let _nearBodies = new Array(_nearCap);
let _nearX = new Float64Array(_nearCap);
let _nearZ = new Float64Array(_nearCap);
let _nearReach = new Float64Array(_nearCap);
let _nearMargin = new Float64Array(_nearCap);
const _steerScratch = { steer: 0, cursor: 0 };
const _probeCommand = { steer: 0, targetSpeed: 0, arcadeDrift: undefined };
const _safeSpeedProbe = createVehicleProbeScratch();

function growNearScratch(minCap) {
  const cap = Math.max(minCap, _nearCap * 2);
  const bodies = new Array(cap);
  const nx = new Float64Array(cap);
  const nz = new Float64Array(cap);
  const nr = new Float64Array(cap);
  const nm = new Float64Array(cap);
  for (let i = 0; i < _nearCap; i++) bodies[i] = _nearBodies[i];
  nx.set(_nearX);
  nz.set(_nearZ);
  nr.set(_nearReach);
  nm.set(_nearMargin);
  _nearCap = cap;
  _nearBodies = bodies;
  _nearX = nx;
  _nearZ = nz;
  _nearReach = nr;
  _nearMargin = nm;
}

const reverseProbe = createVehicleProbeScratch();
const backwards = { steer: 0, targetSpeed: 0 };
const reverseActors = [], reverseStatics = [], reverseCandidates = [];

function query(index, point, radius, out) {
  return typeof index.nearInto === "function" ? index.nearInto(point, radius, out) : index.near(point, radius);
}

function isDanger(world, car, body, survival, manual, giant, liveManualPlayer) {
  if (body === car || (survival && survivalGhostPair(world, car, body))) return false;
  if (liveManualPlayer) return body.type === "pedestrian";
  if ((manual || giant) && (body.pursuitWreck || world.pursuit.patrols.has(body))) return false;
  return !manual || body.type !== "static";
}

function appendDangerSource(src, count, world, car, survival, manual, giant, liveManualPlayer, safeSpace, isPlayerCar, probeHalfSpan) {
  const len = src.length;
  if (count + len > _nearCap) growNearScratch(count + len);
  for (let i = 0; i < len; i++) {
    const a = src[i];
    if (!isDanger(world, car, a, survival, manual, giant, liveManualPlayer)) continue;
    const margin = !safeSpace ? 0.30 : a.type === "pedestrian" ? 0.85
      : a.type === "vehicle" ? (isPlayerCar ? 0.55 : 0.40) : 0.30;
    const aSpan = a.type === "pedestrian" ? Math.abs(a.radius) : (Math.abs(a.length) + Math.abs(a.width)) * 0.5;
    const reach = probeHalfSpan + aSpan + margin + 1e-5;
    _nearBodies[count] = a;
    _nearX[count] = a.x;
    _nearZ[count] = a.z;
    _nearReach[count] = Number.isFinite(reach) ? reach : Infinity;
    _nearMargin[count] = margin;
    count++;
  }
  return count;
}

export function safeSpeed(world, car, command, usePlannedPath = true) {
  const district = world.environment === "egypt" || world.environment === "metro";
  const safeSpace = world.config?.safeSpaceProfile === SAFE_SPACE_PROFILE;
  const liveManualProfile = world.config?.manualDriveProfile === LIVE_MANUAL_DRIVE_PROFILE;
  const liveManualPlayer =
    liveManualProfile && car === world.player && world.mode === "manual" && !world.pursuit;
  let speed = command.targetSpeed,
    reason = district
      ? command.reason ?? (speed > 0 ? "driving" : speed < 0 ? "reversing" : "idle")
      : speed > 0 ? "driving" : speed < 0 ? "reversing" : "idle",
    blockedBy = district ? command.blockedBy ?? null : null;
  const softStop = district && speed === 0 && car.speed > 0 &&
    Number.isFinite(command.decelerationMps2) &&
    command.decelerationMps2 > 0 && command.decelerationMps2 < VEHICLE.braking;
  const survival = world.pursuit?.phase === "running" ? world.pursuit.survival : null;
  const manual = survival && car === world.player && world.mode === "manual" && speed >= 0;
  const giant = survival?.active?.kind === "giant" && car === world.player && speed >= 0;
  if (speed < 0 && car === world.player && world.pursuit?.phase === "running" && isCityHunt(world.pursuit.variant)) {
    const probe = vehicleProbeInto(car, -Math.max(1.2, -car.speed), reverseProbe);
    const horizon = 1.1 + probe.speed ** 2 / (2 * VEHICLE.braking);
    const actors = query(world.actorIndex, car, horizon + 6, reverseActors);
    const statics = query(world.staticIndex, car, horizon + 14, reverseStatics);
    const bodies = reverseCandidates;
    let count = 0;
    for (let i = 0; i < actors.length; i++) {
      const body = actors[i];
      if (isDanger(world, car, body, survival, manual, giant, liveManualPlayer)) bodies[count++] = body;
    }
    for (let i = 0; i < statics.length; i++) {
      const body = statics[i];
      if (isDanger(world, car, body, survival, manual, giant, liveManualPlayer)) bodies[count++] = body;
    }
    bodies.length = count;
    backwards.steer = command.steer;
    backwards.targetSpeed = probe.speed;
    for (let travel = 0; travel < horizon;) {
      const { x, z } = probe;
      integrateVehicle(probe, backwards, .10, probe);
      travel += Math.hypot(probe.x - x, probe.z - z);
      let blocker;
      for (let i = 0; i < bodies.length; i++) {
        const body = bodies[i];
        if (overlaps(probe, body, .12) && !overlaps(car, body) &&
            Math.hypot(probe.x - body.x, probe.z - body.z) < Math.hypot(car.x - body.x, car.z - body.z)) {
          blocker = body;
          break;
        }
      }
      if (blocker) {
        return { ...command, targetSpeed: -Math.min(-speed, Math.sqrt(7 * Math.max(0, travel - .45))),
          reason: "yielding", blockedBy: blocker.id };
      }
    }
    return { ...command, reason: command.reason ?? "reversing" };
  }
  if (speed < 0) {
    if (liveManualProfile && world.actorIndex) {
      const probe = vehicleProbeInto(car, -Math.max(1.2, Math.abs(car.speed ?? 0)), reverseProbe);
      const brakingRate = car.spec?.braking ?? VEHICLE.braking;
      const reversePad = safeSpace ? 2.4 : 1.1;
      const horizon = Math.max(safeSpace ? 4.2 : 2.5, reversePad + probe.speed ** 2 / (2 * brakingRate) + Math.abs(car.speed ?? 0) * 0.35);
      const nearby = query(world.actorIndex, car, horizon + 6, reverseActors);
      const peds = reverseCandidates;
      let count = 0;
      for (let i = 0; i < nearby.length; i++) {
        const body = nearby[i];
        if (body !== car && body.type === "pedestrian") peds[count++] = body;
      }
      peds.length = count;
      if (count > 0) {
        backwards.steer = command.steer;
        backwards.targetSpeed = probe.speed;
        const pedRevMargin = safeSpace ? 0.85 : 0.3;
        const pedRevStandoff = safeSpace ? 1.85 : 0.5;
        let travel = 0;
        for (let i = 0; i < 48 && travel < horizon; i++) {
          const { x, z } = probe;
          integrateVehicle(probe, backwards, 0.10, probe);
          travel += Math.hypot(probe.x - x, probe.z - z);
          let blocker;
          for (let j = 0; j < peds.length; j++) {
            const ped = peds[j];
            if (overlaps(probe, ped, pedRevMargin) && (!overlaps(car, ped, 0.05) ||
                Math.hypot(probe.x - ped.x, probe.z - ped.z) < Math.hypot(car.x - ped.x, car.z - ped.z))) {
              blocker = ped;
              break;
            }
          }
          if (blocker) {
            const limit = Math.sqrt(Math.max(0, travel - pedRevStandoff) * 2 * 3.5);
            if (limit < -speed - 0.05) {
              return {
                ...command,
                targetSpeed: -limit,
                decelerationMps2: Math.min(brakingRate, car.spec?.braking ?? 6.2),
                reason: "pedestrian-aeb",
                blockedBy: blocker.id,
              };
            }
            break;
          }
        }
      }
    }
    return { ...command, reason: "reversing" };
  }
  let physicalStop = false;
  if (speed <= 0 && !softStop) return { ...command, reason };
  const distantV5Traffic = (world.config?.cityVersion ?? 0) >= 5 &&
    world.pursuit?.gta?.config?.tacticalPursuit === "gta-tactical-v1" &&
    car !== world.player && !world.pursuit.patrols.has(car) &&
    (car.x - world.player.x) ** 2 + (car.z - world.player.z) ** 2 > 7225;
  let distantEntry;
  if (distantV5Traffic) {
    distantEntry = distantSafeCache.get(car);
    if (distantEntry && distantEntry.until > world.tick && Math.abs(distantEntry.req - speed) < 0.4) {
      return {
        ...command,
        targetSpeed: Math.min(speed, distantEntry.speed),
        reason: distantEntry.reason,
        blockedBy: distantEntry.blockedBy,
      };
    }
  }
  const horizonBase = safeSpace ? 8.2 : 5;
  const horizonExtra = safeSpace ? 4.2 : 2;
  const horizon = Math.max(
    horizonBase,
    (car.speed * car.speed) / (2 * VEHICLE.braking) + car.speed * 0.55 + horizonExtra,
  );
  const isPlayerCar = car === world.player;
  const probeHalfSpan = (Math.abs(car.length) + Math.abs(car.width)) * 0.5;
  const nearActors = query(world.actorIndex, car, horizon + 8, _rawNearScratch);
  let nearCount = appendDangerSource(nearActors, 0, world, car, survival, manual, giant,
    liveManualPlayer, safeSpace, isPlayerCar, probeHalfSpan);
  if (!liveManualPlayer) {
    const nearStatics = query(world.staticIndex, car, horizon + 10, _rawNearScratch);
    nearCount = appendDangerSource(nearStatics, nearCount, world, car, survival, manual, giant,
      liveManualPlayer, safeSpace, isPlayerCar, probeHalfSpan);
  }
  if (nearCount > 0) {
    const probe = vehicleProbeInto(car, Math.max(1.2, Math.abs(car.speed)), _safeSpeedProbe);
    let travelled = 0;
    let probeCursor = car.cursor;
    _probeCommand.steer = 0;
    _probeCommand.targetSpeed = 0;
    _probeCommand.arcadeDrift = command.arcadeDrift;
    const maxProbeSteps = safeSpace ? 58 : 45;
    const followPlanned = Boolean(usePlannedPath && car.path.length);
    const fixedPath = followPlanned ? preparePathGeometry(car.path) : null;
    for (let i = 0; i < maxProbeSteps && travelled < horizon; i++) {
      let predSteer;
      if (followPlanned) {
        followPathSteerInto(probe, car.path, probeCursor, _steerScratch, fixedPath);
        probeCursor = _steerScratch.cursor;
        predSteer = _steerScratch.steer;
      } else {
        probeCursor = command.cursor ?? probeCursor;
        predSteer = command.steer;
      }
      const x = probe.x, z = probe.z;
      _probeCommand.steer = predSteer;
      _probeCommand.targetSpeed = probe.speed;
      integrateVehicle(probe, _probeCommand, 0.16, probe);
      travelled += Math.hypot(x - probe.x, z - probe.z);
      const px = probe.x, pz = probe.z;
      let blocker = null;
      for (let k = 0; k < nearCount; k++) {
        const reach = _nearReach[k];
        if (Math.abs(px - _nearX[k]) > reach || Math.abs(pz - _nearZ[k]) > reach) continue;
        const a = _nearBodies[k];
        if (overlaps(probe, a, _nearMargin[k])) {
          blocker = a;
          break;
        }
      }
      if (blocker) {
        const standoffM = !safeSpace
          ? 0.5
          : blocker.type === "pedestrian"
            ? (isPlayerCar ? 2.55 : 1.90)
            : blocker.type === "vehicle"
              ? (isPlayerCar ? 2.45 : 1.55)
              : 0.50;
        const limit = Math.sqrt(Math.max(0, travelled - standoffM) * 2 * 3.5);
        const softStoppingDistance = softStop
          ? car.speed ** 2 / (2 * command.decelerationMps2) + car.speed * 0.16 + standoffM : 0;
        if (!district || limit < speed || (softStop && travelled <= softStoppingDistance)) {
          speed = Math.min(speed, limit);
          reason = liveManualPlayer && blocker.type === "pedestrian" ? "pedestrian-aeb" : "yielding";
          blockedBy = blocker.id;
          physicalStop = softStop;
        }
        break;
      }
    }
  }
  if (!liveManualPlayer) {
    const junction = junctionLimit(world, car);
    if (junction.limit < speed || (softStop && junction.limit < car.speed)) {
      speed = Math.min(speed, junction.limit);
      reason = "junction";
      blockedBy = junction.blockedBy;
      physicalStop = softStop;
    }
    // A stopped car relinquishes its junction reservation at a red light.
    const signalCap = signalSpeedLimit(world, car);
    if (
      signalCap < speed ||
      (signalCap < Infinity && reason === "junction" && speed < 0.15) ||
      (softStop && signalCap < car.speed)
    ) {
      speed = Math.min(speed, signalCap);
      reason = "red-light";
      blockedBy = null;
      physicalStop = softStop;
    }
  }
  if (distantV5Traffic) {
    const nextUntil = world.tick + (reason === "driving" ? 4 : 1);
    if (distantEntry) {
      distantEntry.until = nextUntil;
      distantEntry.req = command.targetSpeed;
      distantEntry.speed = speed;
      distantEntry.reason = reason;
      distantEntry.blockedBy = blockedBy;
    } else {
      distantSafeCache.set(car, {
        until: nextUntil,
        req: command.targetSpeed,
        speed,
        reason,
        blockedBy,
      });
    }
  }
  const result = { ...command, targetSpeed: speed, reason, blockedBy };
  if (liveManualPlayer && reason === "pedestrian-aeb" && speed < command.targetSpeed - 0.05) {
    const brakingRate = car.spec?.braking ?? VEHICLE.braking;
    result.decelerationMps2 = Math.min(brakingRate, car.spec?.braking ?? 6.2);
    delete result.coasting;
    return result;
  }
  if (district && (speed < command.targetSpeed || physicalStop))
    delete result.decelerationMps2;
  return result;
}
