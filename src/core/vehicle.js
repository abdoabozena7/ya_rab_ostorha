import { STEP, VEHICLE, clamp } from "./config.js";
import {
  angleDelta, corners, distance, interpolate, overlaps, tyreContactNormal, tyreSteerTravelM,
} from "./geometry.js";
import {
  KING_LONG_MICROBUS,
  KING_LONG_MICROBUS_ID,
  LIVE_MANUAL_DRIVE_PROFILE,
  playerVehicleDimensions,
} from "./vehicle-spec.js";
import {
  WHEEL_SCRUB_MODE,
  applyScrapingContactResponse,
  copyContactSlide,
  deleteContactSlide,
  getContactSlide,
  registerContactContext,
  resolveObstacleContactMechanics,
  setContactSlide,
} from "./wheel-interaction-physics.js";
const approach = (a, b, amount) => a + clamp(b - a, -amount, amount);
const fixedPathGeometry = new WeakMap();
const immutablePaths = new WeakSet();
const CITY_INTEGRITY = "city-integrity-v1";
const translationMotion = new WeakMap();
const EXP_CHASE_STEP = 1 - Math.exp(-8.5 * STEP);
let _mruMotionBody = null;
let _mruMotionEntry = null;
let _midTrigH = 0, _midTrigS = 0, _midTrigC = 1;
let _fpTrigH = 0, _fpTrigS = 0, _fpTrigC = 1;

function lookupMotionEntry(body) {
  if (body === _mruMotionBody) return _mruMotionEntry;
  const entry = translationMotion.get(body);
  if (entry !== undefined) {
    _mruMotionBody = body;
    _mruMotionEntry = entry;
  }
  return entry;
}

function getTranslationMotion(body) {
  const motion = lookupMotionEntry(body);
  // A teleport or a probe with overridden speed must seed a new velocity.
  return motion && motion.valid && motion.endX === body.x && motion.endZ === body.z &&
    motion.heading === body.heading && motion.speed === body.speed ? motion : null;
}

function setTranslationMotion(target, vx, vz, endX, endZ, heading, speed) {
  let entry = lookupMotionEntry(target);
  if (entry !== undefined) {
    entry.x = vx;
    entry.z = vz;
    entry.endX = endX;
    entry.endZ = endZ;
    entry.heading = heading;
    entry.speed = speed;
    entry.valid = true;
  } else {
    entry = {
      x: vx,
      z: vz,
      endX,
      endZ,
      heading,
      speed,
      valid: true,
    };
    translationMotion.set(target, entry);
    _mruMotionBody = target;
    _mruMotionEntry = entry;
  }
}

function invalidateTranslationMotion(body) {
  const entry = lookupMotionEntry(body);
  if (entry !== undefined) entry.valid = false;
}

function copyTranslationMotion(source, target) {
  if (source === target) return;
  const motion = getTranslationMotion(source);
  if (motion) {
    setTranslationMotion(target, motion.x, motion.z, motion.endX, motion.endZ, motion.heading, motion.speed);
  } else {
    invalidateTranslationMotion(target);
  }
}

export function copyVehicleMotion(source, target) {
  copyTranslationMotion(source, target);
  return copyContactSlide(source, target);
}

export function clearVehicleMotion(body) {
  invalidateTranslationMotion(body);
  deleteContactSlide(body);
}

export function seedVehicleMotion(body) {
  if (!body || typeof body !== "object") return body;
  deleteContactSlide(body);
  const vx = Math.sin(body.heading ?? 0) * (body.speed ?? 0);
  const vz = Math.cos(body.heading ?? 0) * (body.speed ?? 0);
  setTranslationMotion(body, vx, vz, body.x, body.z, body.heading, body.speed);
  return body;
}

export function stepProgressivePursuitSteer(currentSteer, targetSteer, speedMps, dt = STEP) {
  const cur = Number.isFinite(currentSteer) ? clamp(currentSteer, -1, 1) : 0;
  const rawTgt = Number.isFinite(targetSteer) ? clamp(targetSteer, -1, 1) : 0;
  const absSpeed = Math.abs(speedMps ?? 0);
  const speedCap = clamp(1.0 - 0.014 * Math.max(0, absSpeed - 12), 0.56, 1.0);
  const tgt = clamp(rawTgt, -speedCap, speedCap);
  const sameDirExpanding =
    tgt !== 0 && Math.abs(tgt) > Math.abs(cur) && Math.sign(tgt) === Math.sign(cur || tgt);
  const rate = sameDirExpanding ? 4.8 : 6.8;
  const next = approach(cur, tgt, rate * dt);
  return tgt === 0 && Math.abs(next) < 1e-4 ? 0 : clamp(next, -1, 1);
}

export function vehicleVelocity(body) {
  if (body.spec?.cityIntegrity === CITY_INTEGRITY) {
    const motion = getTranslationMotion(body);
    if (motion) return { x: motion.x, z: motion.z };
  }
  const s = Math.sin(body.heading ?? 0), c = Math.cos(body.heading ?? 0);
  const lateral = getContactSlide(body);
  return { x: s * (body.speed ?? 0) + c * lateral,
    z: c * (body.speed ?? 0) - s * lateral };
}

function limitTranslation(result, x, z, prevVx, prevVz, dt, maxChange, knownEntry) {
  const vx = (result.x - x) / dt, vz = (result.z - z) / dt;
  const dvx = vx - prevVx, dvz = vz - prevVz;
  const dv2 = dvx * dvx + dvz * dvz;
  const mc2 = maxChange * maxChange;
  if (!(dv2 < mc2 * 0.99999998 - 1e-12) && Math.hypot(dvx, dvz) > maxChange) {
    const priorSpeed = Math.hypot(prevVx, prevVz);
    const speed = approach(priorSpeed, Math.hypot(vx, vz), maxChange);
    let direction = Math.atan2(vx, vz);
    if (priorSpeed > 0 && speed > 0) {
      // Prioritize achievable braking/drive speed, then spend the rest on
      // turning the velocity vector (including any change in beta or slip).
      const chord = Math.max(0, maxChange ** 2 - (speed - priorSpeed) ** 2);
      const turn = 2 * Math.asin(Math.min(1, Math.sqrt(chord / (4 * priorSpeed * speed))));
      const priorDirection = Math.atan2(prevVx, prevVz);
      direction = priorDirection + clamp(angleDelta(direction, priorDirection), -turn, turn);
    }
    result.x = x + Math.sin(direction) * speed * dt;
    result.z = z + Math.cos(direction) * speed * dt;
  }
  const nx = (result.x - x) / dt, nz = (result.z - z) / dt;
  if (knownEntry !== undefined) {
    knownEntry.x = nx;
    knownEntry.z = nz;
    knownEntry.endX = result.x;
    knownEntry.endZ = result.z;
    knownEntry.heading = result.heading;
    knownEntry.speed = result.speed;
    knownEntry.valid = true;
  } else {
    setTranslationMotion(result, nx, nz, result.x, result.z, result.heading, result.speed);
  }
}

export function markImmutablePath(path) {
  for (let i = 0; i < path.length; i++) Object.freeze(path[i]);
  Object.freeze(path);
  immutablePaths.add(path);
  return path;
}

export function hasImmutablePathPoints(path) {
  if (immutablePaths.has(path)) return true;
  if (!Object.isFrozen(path)) return false;
  // A frozen array can still contain mutable points or accessor properties.
  for (let i = 0; i < path.length; i++) {
    const entry = Object.getOwnPropertyDescriptor(path, i);
    if (!entry || !Object.hasOwn(entry, "value") || !Object.isFrozen(entry.value))
      return false;
    const x = Object.getOwnPropertyDescriptor(entry.value, "x");
    const z = Object.getOwnPropertyDescriptor(entry.value, "z");
    if (typeof x?.value !== "number" || typeof z?.value !== "number") return false;
  }
  immutablePaths.add(path);
  return true;
}

function immutablePathGeometry(path) {
  const cached = fixedPathGeometry.get(path);
  if (cached) return cached;
  if (!hasImmutablePathPoints(path)) return null;
  const lengths = new Float64Array(path.length - 1);
  const headings = new Float64Array(lengths.length);
  const bends = new Float64Array(lengths.length);
  const upcoming = [];
  for (let i = 0; i < path.length - 1; i++) {
    const dx = path[i + 1].x - path[i].x, dz = path[i + 1].z - path[i].z;
    lengths[i] = Math.hypot(dx, dz);
    headings[i] = Math.atan2(dx, dz);
  }
  for (let i = 1; i < path.length - 1; i++)
    bends[i] = Math.abs(angleDelta(headings[i], headings[i - 1])) / Math.max(.1, lengths[i - 1]);
  const geometry = { lengths, bends, upcoming };
  fixedPathGeometry.set(path, geometry);
  return geometry;
}
// These private slots keep numeric writes separate from optional field presence.
// Use this class only for probes that will not be spread or committed to actors.
class VehicleProbeScratch {
  x = NaN; z = NaN; heading = NaN; speed = NaN; steer = NaN; maxSpeed = NaN;
  spec = undefined; type = "vehicle"; length = NaN; width = NaN; radius = undefined;
  vehicleModel = undefined; realisticDynamics = undefined; wheelInteractionPhysics = undefined;
  #arcade = NaN;
  #chase = NaN;
  #arcadeOther = undefined;
  #chaseOther = undefined;
  #arcadeNumeric = false;
  #chaseNumeric = false;

  get arcadeSlip() { return this.#arcadeNumeric ? this.#arcade : this.#arcadeOther; }
  set arcadeSlip(value) {
    this.#arcadeNumeric = typeof value === "number";
    if (this.#arcadeNumeric) this.#arcade = value;
    else this.#arcadeOther = value;
  }
  get chaseSlipRad() { return this.#chaseNumeric ? this.#chase : this.#chaseOther; }
  set chaseSlipRad(value) {
    this.#chaseNumeric = typeof value === "number";
    if (this.#chaseNumeric) this.#chase = value;
    else this.#chaseOther = value;
  }
}

export function createVehicleProbeScratch() {
  return new VehicleProbeScratch();
}

// A probe needs the plant inputs and footprint, not its actor's whole route
// and history. A caller can advance this private pose in place.
export function vehicleProbeInto(body, speed, out) {
  out.x = body.x;
  out.z = body.z;
  out.heading = body.heading;
  out.speed = speed;
  out.steer = body.steer;
  out.maxSpeed = body.maxSpeed;
  out.spec = body.spec;
  out.type = body.type;
  out.length = body.length;
  out.width = body.width;
  out.radius = body.radius;
  out.vehicleModel = body.vehicleModel === KING_LONG_MICROBUS_ID ? body.vehicleModel : undefined;
  out.arcadeSlip = body.arcadeSlip ? body.arcadeSlip : undefined;
  out.realisticDynamics = body.realisticDynamics;
  out.wheelInteractionPhysics = body.wheelInteractionPhysics;
  out.chaseSlipRad = body.chaseSlipRad;
  return copyVehicleMotion(body, out);
}

export function vehicleProbe(body, speed) {
  const spec = body.spec && typeof body.spec === "object" && body.spec.wheelInteractionPhysics !== undefined
    ? body.spec
    : body.spec;
  return copyVehicleMotion(body, { x: body.x, z: body.z, heading: body.heading, speed, steer: body.steer,
    maxSpeed: body.maxSpeed, spec, type: body.type,
    length: body.length, width: body.width, radius: body.radius,
    ...(body.vehicleModel === KING_LONG_MICROBUS_ID ? { vehicleModel: body.vehicleModel } : {}),
    ...(body.arcadeSlip ? { arcadeSlip: body.arcadeSlip } : {}),
    ...(body.realisticDynamics !== undefined ? { realisticDynamics: body.realisticDynamics } : {}),
    ...(body.wheelInteractionPhysics !== undefined ? { wheelInteractionPhysics: body.wheelInteractionPhysics } : {}),
    ...(body.chaseSlipRad !== undefined ? { chaseSlipRad: body.chaseSlipRad } : {}) });
}

export function integrateVehicle(body, command, dt, out = null) {
  if (!Number.isFinite(dt) || dt < 0)
    throw new RangeError("Vehicle integration needs a nonnegative step");
  const rawSpec = body.spec;
  const realistic = rawSpec?.realisticDynamics === true;
  const specBraking = rawSpec?.braking !== undefined ? rawSpec.braking : VEHICLE.braking;
  const specSteerRate = rawSpec?.steerRate !== undefined ? rawSpec.steerRate : VEHICLE.steerRate;
  const specMaxSteer = rawSpec?.maxSteer !== undefined ? rawSpec.maxSteer : VEHICLE.maxSteer;
  const microbus = body.vehicleModel === KING_LONG_MICROBUS_ID;
  const baseReverseSpeed = rawSpec?.reverseSpeed !== undefined ? rawSpec.reverseSpeed : VEHICLE.reverseSpeed;
  const specReverseSpeed =
    rawSpec?.manualDriveProfile === LIVE_MANUAL_DRIVE_PROFILE &&
    command?.manualDrive === true
      ? (rawSpec.liveManualReverseSpeed ??
        (rawSpec.reverseSpeed !== undefined && rawSpec.reverseSpeed > 4.0
          ? rawSpec.reverseSpeed
          : (microbus ? 3.2 : 4.0)))
      : baseReverseSpeed;
  const baseAcceleration = rawSpec?.acceleration !== undefined ? rawSpec.acceleration : VEHICLE.acceleration;
  const specAcceleration =
    rawSpec?.manualDriveProfile === LIVE_MANUAL_DRIVE_PROFILE &&
    command?.manualDrive === true &&
    Number.isFinite(rawSpec.liveManualAcceleration)
      ? Math.max(baseAcceleration, rawSpec.liveManualAcceleration)
      : baseAcceleration;
  const specWheelbase = rawSpec?.wheelbase !== undefined ? rawSpec.wheelbase : VEHICLE.wheelbase;
  const specTireGrip = rawSpec?.tireGripMps2 !== undefined ? rawSpec.tireGripMps2 : VEHICLE.tireGripMps2;
  const specContactResponse = rawSpec?.contactResponse !== undefined ? rawSpec.contactResponse : VEHICLE.contactResponse;
  const explicitDeceleration =
    command.decelerationMps2 !== undefined ||
    ("decelerationMps2" in command && Object.hasOwn(command, "decelerationMps2"));
  if (explicitDeceleration && (!Number.isFinite(specBraking) || specBraking <= 0 ||
      !Number.isFinite(command.decelerationMps2) ||
      command.decelerationMps2 <= 0 || command.decelerationMps2 > specBraking))
    throw new RangeError("Explicit vehicle deceleration must be finite, positive and at most spec.braking");
  const absSpeed = Math.abs(body.speed ?? 0);
  const effectiveSteerRate = realistic && absSpeed > 11
    ? specSteerRate * clamp(1.08 - 0.011 * Math.max(0, absSpeed - 11), 0.72, 1.0)
    : specSteerRate;
  const effectiveMaxSteer = realistic && absSpeed > 11
    ? specMaxSteer * clamp(1.0 - 0.009 * Math.max(0, absSpeed - 14), 0.74, 1.0)
    : specMaxSteer;
  const steer = approach(
    body.steer ?? 0,
    clamp(Number.isFinite(command.steer) ? command.steer : 0, -effectiveMaxSteer, effectiveMaxSteer),
    effectiveSteerRate * dt,
  );
  const rawSurface = realistic && command?.surface && typeof command.surface === "object"
    ? command.surface
    : null;
  const surfaceKind = rawSurface ? (rawSurface.surfaceKind ?? rawSurface.kind ?? "asphalt") : "asphalt";
  const surfGripMult = rawSurface
    ? clamp(Number.isFinite(rawSurface.gripMultiplier) ? rawSurface.gripMultiplier : 1, 0.3, 1.2)
    : 1;
  const surfGradeSin = rawSurface
    ? clamp(Number.isFinite(rawSurface.gradeSin) ? rawSurface.gradeSin : 0, -0.35, 0.35)
    : 0;
  const surfRollingDrag = rawSurface && Number.isFinite(rawSurface.rollingDragMps2)
    ? Math.max(0, rawSurface.rollingDragMps2)
    : 0;
  const surfHydroCoeff = rawSurface && Number.isFinite(rawSurface.hydroDragCoeff)
    ? Math.max(0, rawSurface.hydroDragCoeff)
    : 0;
  const hasActiveSurface = Boolean(
    rawSurface &&
      (surfGripMult !== 1 ||
        surfGradeSin !== 0 ||
        surfRollingDrag !== 0 ||
        surfHydroCoeff !== 0 ||
        surfaceKind === "water"),
  );

  const allowSlopeOverspeed = !microbus && rawSpec?.hardSpeedCap !== true;
  const maxForwardSpeed = (body.maxSpeed ?? 13.89) * (allowSlopeOverspeed && hasActiveSurface && surfGradeSin < -0.02 ? 1.12 : 1.0);
  const requested = clamp(
    Number.isFinite(command.targetSpeed) ? command.targetSpeed : 0,
    -specReverseSpeed,
    maxForwardSpeed,
  );
  const coastingDrag = realistic &&
    command.coasting === true &&
    !explicitDeceleration &&
    Math.abs(requested) < 0.05 &&
    absSpeed > 0.2;
  const braking = explicitDeceleration
    ? command.decelerationMps2
    : coastingDrag
      ? 1.65 + 0.0018 * (body.speed ?? 0) ** 2
      : specBraking;
  const v0 = body.speed ?? 0;
  const hillLaunch = hasActiveSurface && Math.abs(v0) < 0.45 && requested * (-9.81 * surfGradeSin) < 0;
  const reversing = v0 * requested < 0 && !hillLaunch;
  const target = reversing ? 0 : requested;
  const slowing = !(hillLaunch && v0 * requested <= 0) && (Math.abs(target) < absSpeed || reversing);
  const rate = slowing ? braking : specAcceleration;
  const baseGrip = realistic
    ? Number.isFinite(specTireGrip) && specTireGrip > 0
      ? specTireGrip
      : hasActiveSurface
        ? 8
        : Infinity
    : Infinity;
  const grip = hasActiveSurface && Number.isFinite(baseGrip) ? baseGrip * surfGripMult : baseGrip;

  let speed;
  let tireLongitudinal = 0;
  if (!hasActiveSurface || dt === 0) {
    speed = approach(v0, target, Math.min(rate, grip) * dt);
    tireLongitudinal = dt > 0 ? Math.abs(speed - v0) / dt : 0;
  } else {
    const slopeAccel = -9.81 * surfGradeSin;
    const hydroDrag = surfHydroCoeff * absSpeed * absSpeed;
    if (command.coasting === true && !explicitDeceleration && Math.abs(requested) < 0.05) {
      const rollingWithGravity = slopeAccel !== 0 && v0 * slopeAccel >= 0;
      const baseCoast = rollingWithGravity
        ? 0.32 + 0.0025 * v0 * v0
        : absSpeed > 0.2
          ? 1.65 + 0.0018 * v0 * v0
          : 0.35;
      const coastDecel = baseCoast + surfRollingDrag + hydroDrag;
      if (absSpeed > 0) {
        const dragStep = approach(v0, 0, coastDecel * dt);
        if (dragStep === 0) {
          const gravExcess = Math.max(0, Math.abs(slopeAccel) - (0.32 + surfRollingDrag));
          speed = gravExcess > 0 ? Math.sign(slopeAccel) * gravExcess * dt : 0;
        } else {
          speed = dragStep + slopeAccel * dt;
        }
      } else {
        const gravExcess = Math.max(0, Math.abs(slopeAccel) - (0.32 + surfRollingDrag));
        speed = gravExcess > 0 ? Math.sign(slopeAccel) * gravExcess * dt : 0;
      }
      speed = clamp(speed, -specReverseSpeed, maxForwardSpeed);
      tireLongitudinal = 0;
    } else if (Math.abs(requested) < 1e-6) {
      const brakeCap = Math.min(braking, grip);
      const passiveAssist = Math.min(0.45, surfRollingDrag * 0.25 + hydroDrag * 0.02);
      if (absSpeed < 0.08 && Math.abs(surfGradeSin) < 0.32 && Math.abs(slopeAccel) <= brakeCap) {
        if (v0 === 0) {
          speed = 0;
        } else {
          const dir = Math.sign(v0);
          const netDecel = Math.max(0.5, brakeCap + passiveAssist - dir * slopeAccel);
          speed = approach(v0, 0, netDecel * dt);
        }
      } else if (absSpeed > 0) {
        const dir = Math.sign(v0);
        const netDecel = brakeCap + passiveAssist - dir * slopeAccel;
        if (netDecel >= 0) {
          speed = approach(v0, 0, netDecel * dt);
        } else {
          speed = clamp(v0 + dir * (-netDecel) * dt, -specReverseSpeed, maxForwardSpeed);
        }
      } else {
        const excess = Math.max(0, Math.abs(slopeAccel) - brakeCap);
        speed = excess > 0
          ? clamp(Math.sign(slopeAccel) * excess * dt, -specReverseSpeed, maxForwardSpeed)
          : 0;
      }
      tireLongitudinal = Math.min(grip, Math.abs(v0) > 0 ? Math.min(brakeCap, Math.abs(v0) / dt) : 0);
    } else if (slowing) {
      const dir = absSpeed > 0 ? Math.sign(v0) : Math.sign(requested);
      const brakeCap = Math.min(braking, grip);
      const passiveAssist = Math.min(0.45, surfRollingDrag * 0.25 + hydroDrag * 0.02);
      const netDecel = brakeCap + passiveAssist - dir * slopeAccel;
      if (netDecel >= 0) {
        speed = approach(v0, target, netDecel * dt);
      } else {
        speed = clamp(v0 + dir * (-netDecel) * dt, -specReverseSpeed, maxForwardSpeed);
      }
      tireLongitudinal = Math.min(grip, Math.min(brakeCap, Math.abs(target - v0) / dt));
    } else {
      const wantDir = Math.sign(requested);
      const minClimbNet = microbus ? 0.95 : 1.45;
      const gradeAssist = wantDir * slopeAccel < 0 && Math.abs(slopeAccel) > 1.25
        ? Math.max(0, Math.abs(slopeAccel) + minClimbNet - specAcceleration) * (1 - clamp(absSpeed / 6, 0, 1))
        : 0;
      const driveCap = Math.min(specAcceleration + gradeAssist, grip);
      const neededAccel = Math.abs(requested - v0) / dt;
      const driveDragFactor = 0.42 + 0.25 * clamp(absSpeed / 8, 0, 1);
      const resistDecel = surfRollingDrag * driveDragFactor + hydroDrag;
      const requiredDrive = Math.min(
        driveCap,
        neededAccel + resistDecel - Math.min(0, wantDir * slopeAccel),
      );
      const activeStep = v0 + wantDir * requiredDrive * dt + slopeAccel * dt;
      speed = clamp(approach(activeStep, 0, resistDecel * dt), -specReverseSpeed, maxForwardSpeed);
      tireLongitudinal = Math.min(requiredDrive, grip * 0.75);
    }
  }

  const average = (speed + v0) / 2;
  let beta, yawRate;
  if (steer === 0 && average >= 0 && Number.isFinite(average) && Number.isFinite(specWheelbase) && specWheelbase > 0) {
    beta = 0;
    yawRate = 0;
  } else {
    const tangent = Math.tan(steer);
    const rearAxleFraction = microbus ? 0.5 - KING_LONG_MICROBUS.axleCenterZM / specWheelbase : 0.5;
    beta = Math.atan(rearAxleFraction * tangent);
    yawRate = (average / specWheelbase) * Math.cos(beta) * tangent;
  }
  const rawDemandedLat = Math.abs(average * yawRate);
  let lateralBudget = Infinity;
  if (realistic && Number.isFinite(grip) && grip > 0) {
    if (tireLongitudinal === 0) {
      lateralBudget = grip;
    } else {
      lateralBudget = Math.sqrt(Math.max(0, grip * grip - tireLongitudinal * tireLongitudinal));
    }
    if (rawDemandedLat > lateralBudget) {
      const scale = lateralBudget / rawDemandedLat;
      yawRate *= scale;
      beta = Math.atan(Math.tan(beta) * scale);
    }
  }
  const drift = command.arcadeDrift === true && average > 0;
  const priorArcadeSlip = drift ? body.arcadeSlip : undefined;
  const slip = drift
    ? (priorArcadeSlip ?? 0) + (clamp(-yawRate * speed * .036, -.32, .32) - (priorArcadeSlip ?? 0)) * (1 - Math.exp(-7 * dt))
    : 0;
  let nextChaseSlip = 0;
  if (realistic) {
    const latAccel = average * yawRate;
    let targetChaseSlip = 0;
    if (!hasActiveSurface) {
      targetChaseSlip = Math.abs(latAccel) > 3.8 && average > 6
        ? clamp(-Math.sign(latAccel) * (Math.abs(latAccel) - 3.8) * 0.016, -0.14, 0.14)
        : 0;
    } else {
      const effectiveLat = Math.abs(latAccel) / surfGripMult;
      const slideOvershoot = Number.isFinite(lateralBudget) && rawDemandedLat > lateralBudget
        ? Math.min(3.6, (rawDemandedLat - lateralBudget) * Math.max(0, 1 - surfGripMult) * 0.65)
        : 0;
      const equivLat = effectiveLat + slideOvershoot;
      const slipBoost = surfaceKind === "water" ? 1.35 : 1.0;
      const maxSlip = surfaceKind === "water" ? 0.22 : surfGripMult < 0.95 ? 0.18 : 0.14;
      targetChaseSlip = equivLat > 3.8 && Math.abs(average) > 5.5 && latAccel !== 0
        ? clamp(-Math.sign(latAccel) * (equivLat - 3.8) * 0.016 * slipBoost, -maxSlip, maxSlip)
        : 0;
    }
    const prevChaseSlip = body.chaseSlipRad ?? 0;
    if (prevChaseSlip !== 0 || targetChaseSlip !== 0) {
      const alphaSlip = dt === STEP ? EXP_CHASE_STEP : 1 - Math.exp(-8.5 * dt);
      const rawChaseSlip = prevChaseSlip + (targetChaseSlip - prevChaseSlip) * alphaSlip;
      nextChaseSlip = Math.abs(rawChaseSlip) < 1e-12 ? 0 : rawChaseSlip;
    }
  }
  const middle = realistic
    ? body.heading + (yawRate * dt) / 2 + beta + slip + nextChaseSlip
    : body.heading + (yawRate * dt) / 2 + beta + slip;
  const midHeading = body.heading + yawRate * dt / 2;
  const boundedTranslation = rawSpec?.cityIntegrity === CITY_INTEGRITY && Number.isFinite(grip) && grip > 0;
  let hasPrevious = false, prevVx = 0, prevVz = 0;
  let bodyMotionEntry;
  if (boundedTranslation && dt > 0) {
    hasPrevious = true;
    bodyMotionEntry = lookupMotionEntry(body);
    const motion =
      bodyMotionEntry &&
      bodyMotionEntry.valid &&
      bodyMotionEntry.endX === body.x &&
      bodyMotionEntry.endZ === body.z &&
      bodyMotionEntry.heading === body.heading &&
      bodyMotionEntry.speed === body.speed
        ? bodyMotionEntry
        : null;
    if (motion) {
      prevVx = motion.x;
      prevVz = motion.z;
    } else {
      const bh = body.heading ?? 0;
      let s0, c0;
      if (bh === 0) {
        s0 = 0; c0 = 1;
      } else if (bh === _midTrigH) {
        s0 = _midTrigS; c0 = _midTrigC;
      } else {
        s0 = Math.sin(bh); c0 = Math.cos(bh);
        _midTrigH = bh; _midTrigS = s0; _midTrigC = c0;
      }
      const lateral = getContactSlide(body);
      prevVx = s0 * (body.speed ?? 0) + c0 * lateral;
      prevVz = c0 * (body.speed ?? 0) - s0 * lateral;
    }
  }
  const x = body.x, z = body.z;
  const result = out ?? { ...body };
  let sinMid, cosMid;
  if (middle === 0) {
    sinMid = 0; cosMid = 1;
  } else if (middle === _midTrigH) {
    sinMid = _midTrigS; cosMid = _midTrigC;
  } else {
    sinMid = Math.sin(middle); cosMid = Math.cos(middle);
    _midTrigH = middle; _midTrigS = sinMid; _midTrigC = cosMid;
  }
  result.x = x + sinMid * average * dt;
  result.z = z + cosMid * average * dt;
  result.heading = body.heading + yawRate * dt;
  result.steer = steer;
  result.speed = speed;
  if (drift || body.arcadeSlip !== undefined) result.arcadeSlip = slip;
  if (realistic) result.chaseSlipRad = nextChaseSlip;
  if (specContactResponse === "inelastic-slide-v1") {
    const oldSlide = getContactSlide(body);
    const slide = approach(oldSlide, 0, 3 * dt);
    result.x += Math.cos(midHeading) * (oldSlide + slide) * dt / 2;
    result.z -= Math.sin(midHeading) * (oldSlide + slide) * dt / 2;
    if (slide) setContactSlide(result, slide);
    else deleteContactSlide(result);
  }
  if (hasPrevious) {
    limitTranslation(
      result,
      x,
      z,
      prevVx,
      prevVz,
      dt,
      grip * dt,
      result === body ? bodyMotionEntry : undefined,
    );
  } else if (boundedTranslation) copyTranslationMotion(body, result);
  else if (out) invalidateTranslationMotion(result);
  return result;
}

/** Actual zero-gap contact is separate from the ordinary 0.12 m safety guard. */
export function resolveVehicleContact(before, proposed, obstacle, dt = STEP) {
  if (!Number.isFinite(dt) || dt <= 0)
    throw new RangeError("Contact needs a positive step");
  if (overlaps(before, obstacle)) return null;
  const scrubEnabled =
    (before.spec?.wheelInteractionPhysics ?? before.wheelInteractionPhysics) === WHEEL_SCRUB_MODE;
  const obstacleSpeed = obstacle.speed ?? 0;
  const obsVx = Number.isFinite(obstacle.vx)
    ? obstacle.vx
    : Math.sin(obstacle.heading ?? 0) * obstacleSpeed;
  const obsVz = Number.isFinite(obstacle.vz)
    ? obstacle.vz
    : Math.cos(obstacle.heading ?? 0) * obstacleSpeed;
  const obsEnd =
    scrubEnabled && obstacle.type !== "static" && (Math.abs(obsVx) > 1e-9 || Math.abs(obsVz) > 1e-9)
      ? { ...obstacle, x: obstacle.x + obsVx * dt, z: obstacle.z + obsVz * dt }
      : obstacle;
  const obsTravel = obsEnd === obstacle ? 0 : Math.hypot(obsVx * dt, obsVz * dt);
  const travel =
    distance(before, proposed) +
    Math.abs(angleDelta(proposed.heading, before.heading)) *
      Math.hypot(before.length, before.width) / 2 +
    tyreSteerTravelM(before, proposed);
  if (travel + obsTravel < 1e-10) return null;
  const obsAt = (t) => (obsEnd === obstacle ? obstacle : interpolate(obstacle, obsEnd, t));
  const steps = Math.max(1, Math.ceil((travel + obsTravel) / 0.04));
  let low = 0;
  let high = null;
  for (let i = 1; i <= steps; i++) {
    const t = i / steps;
    if (overlaps(interpolate(before, proposed, t), obsAt(t))) {
      high = t;
      low = (i - 1) / steps;
      break;
    }
  }
  if (high === null) return null;
  for (let i = 0; i < 32; i++) {
    const middle = (low + high) / 2;
    if (overlaps(interpolate(before, proposed, middle), obsAt(middle))) high = middle;
    else low = middle;
  }
  const body = interpolate(before, proposed, low);
  const touchObstacle = obsAt(low);
  const a = corners(body);
  const b = corners(touchObstacle);
  let separation = -Infinity;
  let normal;
  for (const shape of [body, touchObstacle]) {
    for (const offset of [0, Math.PI / 2]) {
      const axis = {
        x: Math.sin((shape.heading ?? 0) + offset),
        z: Math.cos((shape.heading ?? 0) + offset),
      };
      const pa = a.map((p) => p.x * axis.x + p.z * axis.z);
      const pb = b.map((p) => p.x * axis.x + p.z * axis.z);
      const forwardGap = Math.min(...pb) - Math.max(...pa);
      const reverseGap = Math.min(...pa) - Math.max(...pb);
      const gap = Math.max(forwardGap, reverseGap);
      if (gap > separation) {
        separation = gap;
        const sign = forwardGap >= reverseGap ? 1 : -1;
        normal = { x: axis.x * sign, z: axis.z * sign };
      }
    }
  }
  normal = tyreContactNormal(body, touchObstacle) ?? normal;
  const forward = normal.x * Math.sin(body.heading) + normal.z * Math.cos(body.heading);
  const right = normal.x * Math.cos(body.heading) - normal.z * Math.sin(body.heading);
  const side = Math.abs(forward) >= Math.abs(right)
    ? forward > 0 ? "front" : "rear"
    : right > 0 ? "right" : "left";
  const vx = (proposed.x - before.x) / dt - obsVx;
  const vz = (proposed.z - before.z) / dt - obsVz;
  const closingSpeedMps = Math.max(0, vx * normal.x + vz * normal.z);
  if (before.spec?.contactResponse === "inelastic-slide-v1") {
    const mass = Number.isFinite(before.spec.massKg) && before.spec.massKg > 0
      ? before.spec.massKg : playerVehicleDimensions(before).massKg;
    const contactMech = resolveObstacleContactMechanics(
      mass,
      obstacle,
      closingSpeedMps,
      scrubEnabled,
      dt,
    );
    const otherMass = contactMech.obsMassKg;
    const reducedMass = contactMech.reducedMassKg;
    const incoming = { x: (proposed.x - before.x) / dt, z: (proposed.z - before.z) / dt };
    // Unified 2-body + parked breakaway ground-stiction impulse!
    const normalDelta = contactMech.egoNormalDelta;
    const sharedNormalImpulseNs = contactMech.egoNormalImpulseNs;
    const actorNetNormalImpulseNs = contactMech.actorNetNormalImpulseNs;
    const velocity = { x: incoming.x - normal.x * normalDelta,
      z: incoming.z - normal.z * normalDelta };
    const incomingSpeed = Math.hypot(incoming.x, incoming.z);
    const maxNormalSpeed = scrubEnabled && (contactMech.obsMomentumShare > 0)
      ? Math.max(incomingSpeed, Math.hypot(velocity.x, velocity.z))
      : incomingSpeed;
    const outgoingSpeed = Math.hypot(velocity.x, velocity.z);
    if (outgoingSpeed > maxNormalSpeed && outgoingSpeed > 0) {
      velocity.x *= maxNormalSpeed / outgoingSpeed;
      velocity.z *= maxNormalSpeed / outgoingSpeed;
    }
    const remaining = dt * (1 - low);
    const slid = { ...body, x: body.x + velocity.x * remaining,
      z: body.z + velocity.z * remaining };
    const accepted = overlaps(slid, obstacle) || overlaps(slid, obsEnd) ? body : slid;
    const s = Math.sin(body.heading), c = Math.cos(body.heading);
    const response = { ...accepted, speed: velocity.x * s + velocity.z * c,
      reason: "vehicle-contact", blockedBy: obstacle.id };
    if (Math.abs(response.speed) < 1e-12) response.speed = 0;
    const slide = velocity.x * c - velocity.z * s;
    if (Math.abs(slide) > 1e-12) setContactSlide(response, slide);
    const baseResult = { body: response, hitId: obstacle.id, side, normal, closingSpeedMps,
      otherX: touchObstacle.x, otherZ: touchObstacle.z,
      energyJ: 0.5 * reducedMass * closingSpeedMps ** 2,
      sharedNormalImpulseNs,
      actorNetNormalImpulseNs,
      stictionBroken: contactMech.stictionBroken,
      egoMassKg: mass,
      otherMassKg: otherMass,
      contactFraction: low,
      proposedTravelM: distance(before, proposed),
      relativeTravelM: travel + obsTravel };
    registerContactContext(baseResult, {
      touchBody: body,
      incomingVelocity: incoming,
      baseVelocity: velocity,
      incomingSpeed: maxNormalSpeed,
      remainingDt: remaining,
    });
    if (scrubEnabled) {
      return applyScrapingContactResponse(before, baseResult, touchObstacle, dt);
    }
    return baseResult;
  }
  return {
    body: { ...body, speed: 0, reason: "vehicle-contact", blockedBy: obstacle.id },
    hitId: obstacle.id,
    side,
    normal,
    otherX: obstacle.x,
    otherZ: obstacle.z,
    closingSpeedMps,
    energyJ: 0.5 * playerVehicleDimensions(before).massKg * closingSpeedMps ** 2,
    proposedTravelM: distance(before, proposed),
  };
}
// Axis differences only reject points that cannot beat the current minimum.
// The winner and ties still use the original hypot and first-sample order.
export function nearestPathPoint(path, x, z, cursor, fallback = cursor) {
  const len = path.length;
  const start = cursor > 2 ? cursor - 2 : 0;
  const end = cursor + 18 < len ? cursor + 18 : len;
  let nearest = fallback,
    best2 = Infinity,
    bestHypot = Infinity;
  for (let i = start; i < end; i++) {
    const p = path[i];
    const dx = p.x - x, dz = p.z - z;
    const d2 = dx * dx + dz * dz;
    if (d2 < best2) {
      if (best2 < Infinity && best2 - d2 <= best2 * 1e-13 + 1e-24) {
        if (bestHypot === Infinity) {
          const bp = path[nearest];
          bestHypot = Math.hypot(bp.x - x, bp.z - z);
        }
        const d = Math.hypot(dx, dz);
        if (d < bestHypot) {
          nearest = i;
          best2 = d2;
          bestHypot = d;
        }
      } else {
        nearest = i;
        best2 = d2;
        bestHypot = Infinity;
      }
    } else if (d2 <= best2 + best2 * 1e-13 + 1e-24) {
      if (bestHypot === Infinity) {
        const bp = path[nearest];
        bestHypot = Math.hypot(bp.x - x, bp.z - z);
      }
      const d = Math.hypot(dx, dz);
      if (d < bestHypot) {
        nearest = i;
        best2 = d2;
        bestHypot = d;
      }
    }
  }
  return nearest;
}

export function preparePathGeometry(path) {
  return immutablePathGeometry(path);
}

export function followPathSteerInto(body, path, cursor = 0, out = { steer: 0, cursor: 0 }, preFixed = undefined) {
  if (path.length < 2) {
    out.steer = 0;
    out.cursor = cursor;
    return out;
  }
  const wheelbase = body.spec?.wheelbase ?? VEHICLE.wheelbase;
  const fixed = preFixed !== undefined ? preFixed : immutablePathGeometry(path);
  const axleCenterZ = body.vehicleModel === KING_LONG_MICROBUS_ID ? KING_LONG_MICROBUS.axleCenterZM : 0;
  const rearAxleDistance = wheelbase / 2 - axleCenterZ;
  const bh = body.heading;
  let sh, ch;
  if (bh === 0) {
    sh = 0; ch = 1;
  } else if (bh === _fpTrigH) {
    sh = _fpTrigS; ch = _fpTrigC;
  } else {
    sh = Math.sin(bh); ch = Math.cos(bh);
    _fpTrigH = bh; _fpTrigS = sh; _fpTrigC = ch;
  }
  const x = body.x - sh * rearAxleDistance;
  const z = body.z - ch * rearAxleDistance;
  const nearest = nearestPathPoint(path, x, z, cursor);
  let target = nearest,
    length = 0;
  const lookahead = 2 + Math.abs(body.speed ?? 0) * 0.18;
  const lastIdx = path.length - 1;
  if (fixed) {
    const lengths = fixed.lengths;
    while (target < lastIdx && length < lookahead) {
      length += lengths[target];
      target++;
    }
  } else {
    while (target < lastIdx && length < lookahead) {
      length += Math.hypot(
        path[target + 1].x - path[target].x,
        path[target + 1].z - path[target].z,
      );
      target++;
    }
  }
  const point = path[target];
  const alpha = angleDelta(
    Math.atan2(point.x - x, point.z - z),
    body.heading,
  );
  const actualDistance = Math.max(
    1,
    Math.hypot(point.x - x, point.z - z),
  );
  out.steer = Math.atan2(2 * wheelbase * Math.sin(alpha), actualDistance);
  out.cursor = nearest;
  return out;
}

export function followPath(body, path, cursor = 0, steeringOnly = false, maxRemaining = Infinity) {
  if (path.length < 2)
    return { steer: 0, targetSpeed: 0, cursor, remaining: 0 };
  const wheelbase = body.spec?.wheelbase ?? VEHICLE.wheelbase;
  const fixed = immutablePathGeometry(path);
  // Pure pursuit is derived at the rear axle, while the simulated pose is the
  // body centre. Using the centre here steers early and cuts the inner curb.
  const axleCenterZ = body.vehicleModel === KING_LONG_MICROBUS_ID ? KING_LONG_MICROBUS.axleCenterZM : 0;
  const rearAxleDistance = wheelbase / 2 - axleCenterZ;
  const bh = body.heading;
  let sh, ch;
  if (bh === 0) {
    sh = 0; ch = 1;
  } else if (bh === _fpTrigH) {
    sh = _fpTrigS; ch = _fpTrigC;
  } else {
    sh = Math.sin(bh); ch = Math.cos(bh);
    _fpTrigH = bh; _fpTrigS = sh; _fpTrigC = ch;
  }
  const x = body.x - sh * rearAxleDistance;
  const z = body.z - ch * rearAxleDistance;
  const nearest = nearestPathPoint(path, x, z, cursor);
  let target = nearest,
    length = 0;
  const lookahead = 2 + Math.abs(body.speed ?? 0) * 0.18;
  while (target < path.length - 1 && length < lookahead) {
    length += fixed ? fixed.lengths[target] : Math.hypot(
      path[target + 1].x - path[target].x,
      path[target + 1].z - path[target].z,
    );
    target++;
  }
  const point = path[target];
  const alpha = angleDelta(
    Math.atan2(point.x - x, point.z - z),
    body.heading,
  );
  const actualDistance = Math.max(
    1,
    Math.hypot(point.x - x, point.z - z),
  );
  const steer = Math.atan2(2 * wheelbase * Math.sin(alpha), actualDistance);
  if (steeringOnly) return { steer, cursor: nearest };
  let remaining = Math.hypot(
    path[nearest].x - body.x,
    path[nearest].z - body.z,
  );
  // Do not subtract prefixes: adding the same segments to this live first
  // distance in order preserves even its last bits.
  if (fixed) {
    const lengths = fixed.lengths;
    for (let i = nearest; i < lengths.length && remaining < maxRemaining; i++) remaining += lengths[i];
  } else {
    for (let i = nearest; i < path.length - 1 && remaining < maxRemaining; i++) remaining += Math.hypot(
      path[i + 1].x - path[i].x,
      path[i + 1].z - path[i].z,
    );
  }
  const curvature = Math.abs(Math.tan(steer) / VEHICLE.wheelbase);
  const curveSpeed = Math.sqrt(2.5 / Math.max(0.008, curvature));
  let upcomingSpeed = fixed?.upcoming[nearest];
  if (upcomingSpeed === undefined) {
    upcomingSpeed = Infinity;
    let along = 0;
    for (let i = nearest + 1; i < path.length - 1 && along < 14; i++) {
      const a = path[i - 1], b = path[i], c = path[i + 1];
      const segment = fixed ? fixed.lengths[i - 1] : Math.hypot(b.x - a.x, b.z - a.z);
      along += segment;
      const bend = fixed ? fixed.bends[i] :
        Math.abs(angleDelta(
          Math.atan2(c.x - b.x, c.z - b.z),
          Math.atan2(b.x - a.x, b.z - a.z),
        )) / Math.max(0.1, segment);
      if (bend > 0.03)
        upcomingSpeed = Math.min(
          upcomingSpeed,
          Math.sqrt(2.1 / bend + 2 * 2.5 * Math.max(0, along - 2)),
        );
    }
    if (fixed) fixed.upcoming[nearest] = upcomingSpeed;
  }
  return {
    steer,
    targetSpeed: Math.min(
      body.maxSpeed,
      curveSpeed,
      upcomingSpeed,
      Math.sqrt(Math.max(0, remaining - 0.6) * 4),
    ),
    cursor: nearest,
    remaining,
  };
}
