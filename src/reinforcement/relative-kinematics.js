import { STEP, VEHICLE, clamp } from "../core/config.js";
import { angleDelta, roadFrame, roadPointAt, roadProject } from "../core/geometry.js";
import {
  KING_LONG_MICROBUS,
  KING_LONG_MICROBUS_ID,
  playerVehicleDimensions,
} from "../core/vehicle-spec.js";
import { PURSUIT_SCAN_RAYS, PURSUIT_SCAN_TICKS, forecastPursuitSurface } from "../signal_processing/pursuit-scanner.js";

const SCAN_ANGLE_STEP = (Math.PI * 2) / PURSUIT_SCAN_RAYS;
const pursuitOdometry = new WeakMap();

export function samplePursuitOdometry(world, scan = world.pursuit?.gta?.scan) {
  const { player, tick } = world;
  const key = world.pursuit?.gta ?? player;
  const previous = pursuitOdometry.get(key);
  if (scan?.tick !== tick || previous?.tick === tick) return previous;
  const elapsed = previous ? tick - previous.tick : 0;
  const contiguous = elapsed > 0 && elapsed <= 2 * PURSUIT_SCAN_TICKS;
  const speedMps = contiguous ? Math.hypot(player.x - previous.x, player.z - previous.z) / (elapsed * STEP) : null;
  const lowDisplacementTicks = speedMps !== null && speedMps < 1.1 ? previous.lowDisplacementTicks + elapsed : 0;
  const sample = { x: player.x, z: player.z, tick, speedMps, lowDisplacementTicks };
  pursuitOdometry.set(key, sample);
  return sample;
}

export function isPursuitPoseStalled(world, scan) {
  return (samplePursuitOdometry(world, scan)?.lowDisplacementTicks ?? 0) >= 2 * PURSUIT_SCAN_TICKS;
}

export function curbRecoveryHeading(pose, roads) {
  let heading = null;
  let closestM = Infinity;
  for (const road of roads) {
    if (!road || road.parkingBay || road.supportApron) continue;
    const frame = roadFrame(road);
    const { along, leftOffset } = roadProject(road, pose);
    const roadAlong = clamp(along, frame.minAlong, frame.maxAlong);
    const halfWidth = (road.width ?? 8) / 2;
    const edgeDistM = Math.hypot(along - roadAlong, Math.max(0, Math.abs(leftOffset) - halfWidth));
    if (edgeDistM >= closestM) continue;
    const target = roadPointAt(road, roadAlong);
    if (Math.hypot(target.x - pose.x, target.z - pose.z) < 0.05) continue;
    closestM = edgeDistM;
    heading = Math.atan2(target.x - pose.x, target.z - pose.z);
  }
  return heading;
}

export function resolveVehicleKinematicSpec(player) {
  const p = player ?? {};
  const dims = playerVehicleDimensions(p);
  const scale = Number.isFinite(p.giantScale) && p.giantScale > 0 ? p.giantScale : 1;
  const isMicrobus = p.vehicleModel === KING_LONG_MICROBUS_ID;
  const width = Number.isFinite(p.width) && p.width > 0 ? p.width : dims.widthM * scale;
  const length = Number.isFinite(p.length) && p.length > 0 ? p.length : dims.lengthM * scale;
  const wheelbase =
    Number.isFinite(p.spec?.wheelbase) && p.spec.wheelbase > 0
      ? p.spec.wheelbase
      : (dims.wheelbaseM ?? VEHICLE.wheelbase) * scale;
  const maxSteer =
    Number.isFinite(p.spec?.maxSteer) && p.spec.maxSteer > 0
      ? p.spec.maxSteer
      : dims.maxSteerRad ?? VEHICLE.maxSteer;
  const acceleration =
    Number.isFinite(p.spec?.acceleration) && p.spec.acceleration > 0
      ? p.spec.acceleration
      : isMicrobus
        ? KING_LONG_MICROBUS.chaseAccelerationMps2
        : VEHICLE.acceleration;
  const braking =
    Number.isFinite(p.spec?.braking) && p.spec.braking > 0
      ? p.spec.braking
      : dims.brakingMps2 ?? VEHICLE.braking;
  const gripAccel =
    Number.isFinite(p.spec?.tireGripMps2) && p.spec.tireGripMps2 > 0
      ? p.spec.tireGripMps2
      : isMicrobus
        ? 9.2
        : 9.6;
  const nitroMultiplier = isMicrobus ? KING_LONG_MICROBUS.nitroAccelerationMultiplier : 1.72;
  return {
    width,
    length,
    halfW: width * 0.5,
    halfL: length * 0.5,
    wheelbase,
    maxSteer,
    acceleration,
    braking,
    gripAccel,
    nitroMultiplier,
    isMicrobus,
  };
}

export function computeBiDirectionalStoppingEnvelope(player, candidateAction, reactionS = 0.287) {
  const spec = resolveVehicleKinematicSpec(player);
  const v0 = Number.isFinite(player?.speed) ? player.speed : 0;
  const absV0 = Math.abs(v0);
  const gear = candidateAction?.gear === -1 ? -1 : 1;
  const throttle = clamp(candidateAction?.throttle ?? 0, 0, 1);
  const brake = clamp(candidateAction?.brake ?? 0, 0, 1);
  const steer = clamp(candidateAction?.steer ?? 0, -1, 1);
  const boosted =
    (candidateAction?.nitro ?? 0) >= 0.5 && brake === 0 && gear === 1 && throttle > 0.2;
  const effAccel = spec.acceleration * (boosted ? spec.nitroMultiplier : 1) * throttle;
  const primaryDir = absV0 > 0.08 ? Math.sign(v0) : gear;

  const postReactionSpeedMps =
    brake > 0
      ? Math.max(0, absV0 - spec.braking * brake * reactionS)
      : v0 * gear >= 0
        ? Math.min(boosted ? 38.5 : 34.0, absV0 + effAccel * reactionS)
        : absV0;
  const primaryReachM =
    spec.halfL +
    0.65 +
    0.5 * (absV0 + postReactionSpeedMps) * reactionS +
    (postReactionSpeedMps * postReactionSpeedMps) / (2 * spec.braking);

  const oppositeBounceTransition =
    absV0 > 0.04 && v0 * gear < 0 && brake < 0.5 && throttle > 0.05;
  let hasOppositeLaunchLobe = false;
  let launchDir = gear;
  let launchReachM = 0;
  let oppositeSlideM = primaryReachM;
  let zeroCrossS = Infinity;

  if (oppositeBounceTransition) {
    const oppDecel = Math.max(4.5, spec.braking * 0.85 + effAccel * 0.65);
    zeroCrossS = absV0 / oppDecel;
    oppositeSlideM = spec.halfL + 0.50 + (absV0 * absV0) / (2 * oppDecel);
    if (zeroCrossS < reactionS + 0.08) {
      hasOppositeLaunchLobe = true;
      const remS = Math.max(0.09, reactionS + 0.08 - zeroCrossS);
      const vLaunch = Math.min(boosted ? 38.5 : 28.0, effAccel * remS);
      launchReachM =
        spec.halfL +
        0.65 +
        0.5 * vLaunch * remS +
        (vLaunch * vLaunch) / (2 * spec.braking);
    }
  }

  const curvature = Math.tan(Math.abs(steer) * spec.maxSteer) / Math.max(1.8, spec.wheelbase);
  const aLong = brake > 0 ? spec.braking * brake : effAccel;
  const refSpeed = Math.max(absV0, postReactionSpeedMps);
  const aLat = refSpeed * refSpeed * curvature;
  const frictionCircleRatio = Math.hypot(aLong * 0.65, aLat) / Math.max(5.5, spec.gripAccel);
  const lateralSwayM = Math.abs(player?.gtaSlipMps ?? 0) * reactionS;

  return {
    primaryDir,
    primaryReachM,
    hasOppositeLaunchLobe,
    launchDir,
    launchReachM,
    oppositeSlideM,
    zeroCrossS,
    postReactionSpeedMps,
    lateralSwayM,
    frictionCircleRatio,
    boosted,
  };
}

export function boxGapToPoint2D(pose, px, pz, halfW, halfL) {
  const dx = px - pose.x;
  const dz = pz - pose.z;
  const s = Math.sin(pose.heading ?? 0);
  const c = Math.cos(pose.heading ?? 0);
  const right = Math.abs(dx * c - dz * s) - halfW;
  const fwd = Math.abs(dx * s + dz * c) - halfL;
  if (right <= 0 && fwd <= 0) return Math.max(right, fwd);
  return Math.hypot(Math.max(0, right), Math.max(0, fwd));
}

export function computeRelativeBodyKinematics(egoPose, body) {
  const halfW = egoPose.halfW ?? (egoPose.width ?? 1.85) * 0.5;
  const halfL = egoPose.halfL ?? (egoPose.length ?? 4.2) * 0.5;
  const s = Math.sin(egoPose.heading ?? 0);
  const c = Math.cos(egoPose.heading ?? 0);
  const egoSpeed = egoPose.speed ?? 0;
  const slip = egoPose.gtaSlipMps ?? 0;
  const egoVx = s * egoSpeed + c * slip;
  const egoVz = c * egoSpeed - s * slip;

  const dx = (body.x ?? 0) - (egoPose.x ?? 0);
  const dz = (body.z ?? 0) - (egoPose.z ?? 0);
  const relRightM = dx * c - dz * s;
  const relForwardM = dx * s + dz * c;

  const bvx = body.vx ?? 0;
  const bvz = body.vz ?? 0;
  const dvx = bvx - egoVx;
  const dvz = bvz - egoVz;
  const relVx = dvx * c - dvz * s;
  const relVz = dvx * s + dvz * c;

  const dist = Math.max(1e-4, Math.hypot(dx, dz));
  const closingSpeedMps = -((dx * dvx + dz * dvz) / dist);
  const alongClosingSpeedMps = relForwardM >= 0 ? -relVz : relVz;
  const extraPad = Number.isFinite(body.radius)
    ? body.radius
    : Math.max(body.halfW ?? 0.9, (body.halfL ?? 2.1) * 0.65);
  const obbGapM = boxGapToPoint2D(egoPose, body.x ?? 0, body.z ?? 0, halfW, halfL) - extraPad;
  const ttcS =
    closingSpeedMps > 0.15
      ? Math.max(0, obbGapM) / closingSpeedMps
      : Infinity;
  const headingDeltaRad = Number.isFinite(body.heading)
    ? angleDelta(body.heading, egoPose.heading ?? 0)
    : 0;

  return {
    relRightM,
    relForwardM,
    relVx,
    relVz,
    closingSpeedMps,
    alongClosingSpeedMps,
    obbGapM,
    ttcS,
    headingDeltaRad,
  };
}

export function computePedestrianReachableDisc(pedObs, t, sprintMarginMps = 2.15) {
  const dt = Math.max(0, t);
  const baseRadius = Number.isFinite(pedObs?.baseRadius) ? pedObs.baseRadius : 0.72;
  const vx = Number.isFinite(pedObs?.vx) ? pedObs.vx : 0;
  const vz = Number.isFinite(pedObs?.vz) ? pedObs.vz : 0;
  return {
    x: (pedObs?.x ?? 0) + vx * dt,
    z: (pedObs?.z ?? 0) + vz * dt,
    radiusM: baseRadius + sprintMarginMps * Math.min(dt, 1.15),
  };
}

export function computeSteeredArcPointClearance(
  egoPose,
  steerNorm,
  boostActive,
  relRightM,
  relForwardM,
  relVxWorld = 0,
  relVzWorld = 0,
  horizonS = 1.45,
) {
  const spec = resolveVehicleKinematicSpec(egoPose);
  const s0 = Math.sin(egoPose.heading ?? 0);
  const c0 = Math.cos(egoPose.heading ?? 0);
  const wx0 = (egoPose.x ?? 0) + relRightM * c0 + relForwardM * s0;
  const wz0 = (egoPose.z ?? 0) - relRightM * s0 + relForwardM * c0;

  let x = egoPose.x ?? 0;
  let z = egoPose.z ?? 0;
  let h = egoPose.heading ?? 0;
  let v = Math.max(0, egoPose.speed ?? 0);
  const accel = spec.acceleration * (boostActive ? spec.nitroMultiplier : 1);
  const curv = Math.tan(clamp(steerNorm, -1, 1) * spec.maxSteer) / Math.max(1.8, spec.wheelbase);

  const dt = 0.12;
  let minBoxGapM = boxGapToPoint2D({ x, z, heading: h }, wx0, wz0, spec.halfW, spec.halfL);
  const d0 = minBoxGapM;
  let minCenterDistM = Math.hypot(wx0 - x, wz0 - z);
  let closestTimeS = 0;
  let firstStepGapM = d0;

  for (let t = dt, stepIdx = 1; t <= horizonS + 1e-6; t += dt, stepIdx++) {
    v = Math.min(boostActive ? 34.0 : 26.0, v + accel * dt);
    h += v * curv * dt;
    x += Math.sin(h) * v * dt;
    z += Math.cos(h) * v * dt;
    const tx = wx0 + relVxWorld * t;
    const tz = wz0 + relVzWorld * t;
    const gap = boxGapToPoint2D({ x, z, heading: h }, tx, tz, spec.halfW, spec.halfL);
    const cd = Math.hypot(tx - x, tz - z);
    if (stepIdx === 1) firstStepGapM = gap;
    if (gap < minBoxGapM) {
      minBoxGapM = gap;
      closestTimeS = t;
    }
    if (cd < minCenterDistM) minCenterDistM = cd;
  }

  return {
    minCenterDistM,
    minBoxGapM,
    closestTimeS,
    diverging: firstStepGapM >= d0 - 0.01,
  };
}

const PURSUER_MAX_SEEDS = 12;
const PURSUER_MAX_STEER = 0.62;
const PURSUER_STEER_RATE = 2.45;
const PURSUER_WHEELBASE = 2.8;
const PURSUER_LAT_ACCEL = 11.6;
const PURSUER_GRIP_MPS2 = 7.0;
const PURSUER_ACCEL = 9.0;
const PURSUER_BRAKE = 11.0;
const PURSUER_VMAX_MPS = 30.0;
const PURSUER_DORMANT_MPS = 1.2;
const PURSUER_IMPACT_GAP_M = 0.9;
const PURSUER_HALF_WIDTH_M = 0.98;
const PURSUER_HALF_LENGTH_M = 2.2;
const pursuerScanCache = new WeakMap();
const pursuerSamples = Array.from({ length: 8 }, () => ({ x: 0, z: 0, heading: 0, speed: 0, sin: 0, cos: 0 }));
const pursuerSampleTimes = new Float64Array(pursuerSamples.length);
const rearGapBySample = new Float64Array(pursuerSamples.length);
const rearClosingBySample = new Float64Array(pursuerSamples.length);

function getPursuerScanSeeds(worldModel, p0, halfW, halfL) {
  const cached = pursuerScanCache.get(worldModel);
  if (cached) return cached;
  const policeSeeds = [], civSeeds = [];
  const s = Math.sin(p0.heading ?? 0), c = Math.cos(p0.heading ?? 0);
  let rearClosingTtcS = null;
  const add = (ob, ray) => {
    const police = ob.kind === "police";
    if (!police && ob.kind !== "civilian" && ob.kind !== "static") return;
    const seeds = police ? policeSeeds : civSeeds;
    if (ray) {
      const limit2 = police ? 2.6 ** 2 : 2.2 ** 2;
      for (let i = 0; i < seeds.length; i++) {
        const dx = seeds[i].x - ob.x, dz = seeds[i].z - ob.z;
        if (dx * dx + dz * dz < limit2) return;
      }
    }
    const vx = ob.vx ?? 0, vz = ob.vz ?? 0;
    const radius = police ? (ray ? 1.05 : 1.15) : ob.kind === "static" ? (ray ? 0.55 : 0.65) : (ray ? 0.95 : 1.05);
    const speed = Math.sqrt(vx * vx + vz * vz);
    const dormant = speed < PURSUER_DORMANT_MPS;
    seeds.push({ x: ob.x, z: ob.z, vx, vz, radius, speed, dormant, heading: dormant ? 0 : Math.atan2(vx, vz) });
    if (police) {
      const dx = ob.x - p0.x, dz = ob.z - p0.z;
      const fwd = dx * s + dz * c;
      const close = vx * s + vz * c - (p0.speed ?? 0);
      if (fwd <= 1.2 && fwd >= -(halfL + 20) && Math.abs(dx * c - dz * s) <= halfW + 2.8 && close > 0.35) {
        const ttc = Math.max(0.05, Math.abs(fwd) - halfL - 2.1) / close;
        if (rearClosingTtcS === null || ttc < rearClosingTtcS) rearClosingTtcS = ttc;
      }
    }
  };
  for (const track of worldModel.fusedTracks ?? []) add(track, false);
  for (const ray of worldModel.rayObstacles ?? []) add(ray, true);
  const result = { policeSeeds, civSeeds, rearClosingTtcS };
  pursuerScanCache.set(worldModel, result);
  return result;
}

function samplePursuerEgo(poses, dt, time, out) {
  const last = poses.length - 1;
  const f = time / dt;
  const a = poses[Math.min(last, Math.floor(f))];
  const h = a.heading ?? 0;
  const speed = a.speed ?? 0;
  if (f >= last) {
    const distance = (time - last * dt) * speed;
    out.x = a.x + Math.sin(h) * distance;
    out.z = a.z + Math.cos(h) * distance;
    out.heading = h;
    out.speed = speed;
  } else {
    const b = poses[Math.floor(f) + 1];
    const r = f - Math.floor(f);
    out.x = a.x + (b.x - a.x) * r;
    out.z = a.z + (b.z - a.z) * r;
    out.heading = h + angleDelta(b.heading ?? 0, h) * r;
    out.speed = speed + ((b.speed ?? 0) - speed) * r;
  }
  out.sin = Math.sin(out.heading);
  out.cos = Math.cos(out.heading);
}

export function computePursuerImpactAndSandwichRisk(egoPoses, dtStep, worldModel, egoDims = null) {
  let impactCount = 0, maxImpactEnergy = 0, totalImpactEnergy = 0;
  let minPursuerGapM = Infinity, minCivilianGapM = Infinity, sandwichRisk = 0;
  let rearClosingTtcS = null;
  if (egoPoses?.length && worldModel) {
    const halfW = egoDims?.halfW ?? worldModel.halfW ?? 0.95;
    const halfL = egoDims?.halfL ?? worldModel.halfL ?? 2.15;
    const seeds = getPursuerScanSeeds(worldModel, egoPoses[0], halfW, halfL);
    rearClosingTtcS = seeds.rearClosingTtcS;
    const { policeSeeds, civSeeds } = seeds;
    const rolloutS = Math.max(dtStep, (egoPoses.length - 1) * dtStep);
    for (let k = 0; k < pursuerSamples.length; k++) {
      const t = k <= 5 ? k * rolloutS / 5 : rolloutS + (k - 5) * 0.60;
      pursuerSampleTimes[k] = t;
      samplePursuerEgo(egoPoses, dtStep, t, pursuerSamples[k]);
      rearGapBySample[k] = Infinity;
      rearClosingBySample[k] = 0;
    }
    for (let pi = 0; pi < Math.min(policeSeeds.length, PURSUER_MAX_SEEDS); pi++) {
      const seed = policeSeeds[pi];
      const { dormant } = seed;
      let px = seed.x, pz = seed.z, speed = seed.speed, psi = seed.heading, steer = 0;
      let vx = dormant ? 0 : seed.vx, vz = dormant ? 0 : seed.vz;
      let hit = false;
      const vmax = Math.max(PURSUER_VMAX_MPS, speed);
      for (let k = 0; k < pursuerSamples.length; k++) {
        const p = pursuerSamples[k];
        const t = pursuerSampleTimes[k];
        const oldX = px, oldZ = pz, oldHeading = psi;
        let dx = px - p.x, dz = pz - p.z;
        let f = 1;
        let previous = p;
        if (k > 0) {
          previous = pursuerSamples[k - 1];
          const dt = t - pursuerSampleTimes[k - 1];
          if (!dormant) {
            // Keep the observed intercept velocity through the first sample. Later motion can curve toward ego.
            if (k > 1) {
              const lead = clamp(previous.speed * 0.22, -1.5, 3.5);
              const bearing = Math.atan2(previous.x + previous.sin * lead - px, previous.z + previous.cos * lead - pz);
              const cmd = clamp(0.91 * angleDelta(bearing, psi), -PURSUER_MAX_STEER, PURSUER_MAX_STEER);
              steer += clamp(cmd - steer, -PURSUER_STEER_RATE * dt, PURSUER_STEER_RATE * dt);
              const curveCap = PURSUER_GRIP_MPS2 / Math.max(speed * speed, 4);
              const curve = clamp(Math.tan(steer) / PURSUER_WHEELBASE, -curveCap, curveCap);
              const target = Math.min(vmax, Math.sqrt(PURSUER_LAT_ACCEL / Math.max(Math.abs(Math.tan(cmd) / PURSUER_WHEELBASE), 0.008)));
              const nextSpeed = speed + clamp(target - speed, -PURSUER_BRAKE * dt, PURSUER_ACCEL * dt);
              const yaw = (speed + nextSpeed) * 0.5 * curve * dt;
              const midSpeed = (speed + nextSpeed) * 0.5;
              px += Math.sin(psi + yaw * 0.5) * midSpeed * dt;
              pz += Math.cos(psi + yaw * 0.5) * midSpeed * dt;
              psi += yaw;
              speed = nextSpeed;
              vx = Math.sin(psi) * speed;
              vz = Math.cos(psi) * speed;
            } else {
              px += vx * dt;
              pz += vz * dt;
            }
          }
          // Evaluate the closest relative point in each interval rather than letting a fast closure tunnel between samples.
          const sx = oldX - previous.x, sz = oldZ - previous.z;
          dx = px - p.x;
          dz = pz - p.z;
          const ddx = dx - sx, ddz = dz - sz;
          f = clamp(-(sx * ddx + sz * ddz) / (ddx * ddx + ddz * ddz || 1), 0, 1);
          dx = sx + ddx * f;
          dz = sz + ddz * f;
        }
        if (dx * dx + dz * dz <= 64) {
          const h = f === 1 ? p.heading : previous.heading + angleDelta(p.heading, previous.heading) * f;
          const es = f === 1 ? p.sin : Math.sin(h), ec = f === 1 ? p.cos : Math.cos(h);
          const ph = oldHeading + (psi - oldHeading) * f;
          const gap = dormant
            ? boxGapSinCos(0, 0, es, ec, halfW, halfL, dx, dz) - seed.radius
            : obbGapSat(0, 0, es, ec, halfW, halfL, dx, dz, Math.sin(ph), Math.cos(ph), PURSUER_HALF_WIDTH_M, PURSUER_HALF_LENGTH_M);
          if (gap < minPursuerGapM) minPursuerGapM = gap;
          if (!hit && k > 0 && gap <= PURSUER_IMPACT_GAP_M) {
            hit = true;
            impactCount++;
            const v = previous.speed + (p.speed - previous.speed) * f;
            const energy = (vx - es * v) ** 2 + (vz - ec * v) ** 2;
            totalImpactEnergy += energy;
            if (energy > maxImpactEnergy) maxImpactEnergy = energy;
          }
        }
        const qx = px - p.x, qz = pz - p.z;
        const fwd = qx * p.sin + qz * p.cos;
        if (fwd < 0.8 && Math.abs(qx * p.cos - qz * p.sin) <= halfW + 2.4) {
          rearGapBySample[k] = Math.min(rearGapBySample[k], Math.max(0, -fwd - halfL - seed.radius));
          rearClosingBySample[k] = Math.max(rearClosingBySample[k], vx * p.sin + vz * p.cos - p.speed);
        }
      }
    }
    for (let k = 0; k <= 5; k++) {
      const p = pursuerSamples[k], t = pursuerSampleTimes[k];
      let frontGap = Infinity;
      for (let ci = 0; ci < civSeeds.length; ci++) {
        const o = civSeeds[ci];
        const dx = o.x + o.vx * t - p.x, dz = o.z + o.vz * t - p.z;
        if (dx * dx + dz * dz > 144) continue;
        const gap = boxGapSinCos(0, 0, p.sin, p.cos, halfW, halfL, dx, dz) - o.radius;
        if (gap < minCivilianGapM) minCivilianGapM = gap;
        const fwd = dx * p.sin + dz * p.cos - halfL - o.radius;
        if (fwd >= -0.4 && Math.abs(dx * p.cos - dz * p.sin) <= halfW + 1.35) frontGap = Math.min(frontGap, fwd);
      }
      if (frontGap < 7.5 && rearGapBySample[k] < 9.5) {
        const risk = (1 - Math.max(0, frontGap) / 7.5) * (1 - rearGapBySample[k] / 9.5) * (1 + rearClosingBySample[k] * 0.22);
        sandwichRisk = Math.max(sandwichRisk, Math.min(3.5, risk));
      }
    }
  }
  return {
    impactCount,
    maxImpactEnergy,
    totalImpactEnergy,
    minPursuerGapM,
    minCivilianGapM,
    minPedestrianGapM: worldModel?.nearestOnAsphaltPed
      ? Math.hypot(worldModel.nearestOnAsphaltPed.rightM, worldModel.nearestOnAsphaltPed.forwardM)
      : Infinity,
    sandwichRisk,
    rearClosingTtcS,
  };
}

export function scanMinimumClearances(player, scan) {
  if (!player || !scan) {
    return { minPedestrianClearM: Infinity, minCivilianClearM: Infinity, minPoliceClearM: Infinity };
  }
  const halfW = (player.width ?? 1.85) * 0.5;
  const halfL = (player.length ?? 4.2) * 0.5;
  let minPedestrianClearM = Infinity;
  let minCivilianClearM = Infinity;
  let minPoliceClearM = Infinity;

  const updateGap = (kind, rightM, forwardM) => {
    const rx = Math.max(0, Math.abs(rightM) - halfW);
    const fz = Math.max(0, Math.abs(forwardM) - halfL);
    const gap = Math.hypot(rx, fz);
    if (kind === "pedestrian" && gap < minPedestrianClearM) minPedestrianClearM = gap;
    else if (kind === "civilian" && gap < minCivilianClearM) minCivilianClearM = gap;
    else if (kind === "police" && gap < minPoliceClearM) minPoliceClearM = gap;
  };

  if (Array.isArray(scan.tracks)) {
    for (let i = 0; i < scan.tracks.length; i++) {
      const tr = scan.tracks[i];
      updateGap(tr.kind, tr.rightM, tr.forwardM);
    }
  }
  if (Array.isArray(scan.rays)) {
    for (let i = 0; i < scan.rays.length; i++) {
      const r = scan.rays[i];
      if (!r || r.kind === "none") continue;
      const a = i * SCAN_ANGLE_STEP;
      updateGap(r.kind, r.rangeM * Math.sin(a), r.rangeM * Math.cos(a));
    }
  }
  return { minPedestrianClearM, minCivilianClearM, minPoliceClearM };
}

// ---------------------------------------------------------------------------
// Policy-independent hold-then-brake dominance barrier.
//
// For a candidate action u held through the reaction window and then followed by
// full braking along the heading reached at that instant, no observed pedestrian,
// civilian vehicle or static body may end up closer than its clearance margin
// than it would under immediate full braking. Full braking removes the lateral
// tyre budget, so the stopping path is the straight line along the current
// heading; the verdict therefore does not depend on what steering the policy
// requests next and holds recursively from tick to tick.
// ---------------------------------------------------------------------------

export const BARRIER_MARGINS_M = Object.freeze({
  pedestrian: 0.6,
  pedestrianOffRoad: 0.28,
  civilian: 0.18,
  static: 0.1,
});
export const BARRIER_PED_GROWTH_MPS = 1.0;
const BARRIER_VEHICLE_GROWTH_MPS = 0.6;
const BARRIER_VEHICLE_TAIL_S = 1.2;
const BARRIER_VEHICLE_BRAKE_MPS2 = 7;
const BARRIER_GROWTH_CAP_S = 1.0;
const BARRIER_NO_APPROACH_TOL_M = 0.004;
const BARRIER_ATTRIBUTION_TOL_M = 0.01;
const BARRIER_EARLIER_S = 0.05;
const BARRIER_BRAKE_STEP_S = 0.08;
const BARRIER_BRAKE_EXTRA_M = 0.1;
// Clearance profile for the barrier: the guarantee for an untrusted action stream. Kept as a profile
// object so the margins, growth rates and braking slack travel together.
export const BARRIER_PROFILES = Object.freeze({
  strict: Object.freeze({
    id: "strict",
    margins: BARRIER_MARGINS_M,
    pedGrowth: BARRIER_PED_GROWTH_MPS,
    vehicleGrowth: BARRIER_VEHICLE_GROWTH_MPS,
    brakeExtraM: BARRIER_BRAKE_EXTRA_M,
  }),
});
const BARRIER_MAX_FORECAST_MPS = 38;
const BARRIER_RAW_VEHICLE_CAP_MPS = 12;
const BARRIER_RAW_PED_CAP_MPS = 3.5;
const BARRIER_MAX_OBSTACLES = 260;
// A moving civilian vehicle is a body, not a point: a car crossing broadside spans its whole
// length across the ego's corridor. Its measured velocity is also uncertain (a surface fit
// lags or jumps as the visible face changes), so the barrier must hold under a speed band.
const BARRIER_CIV_HALF_LENGTH_M = 2.4;
const BARRIER_CIV_HALF_WIDTH_M = 1.05;
const BARRIER_CIV_LOW_SPEED_SCALE = 0.5;
const BARRIER_CIV_HIGH_SPEED_SCALE = 1.8;
const BARRIER_CIV_HISTORY_LOW_SCALE = 0.7;
const BARRIER_CIV_HISTORY_HIGH_SCALE = 1.4;
const BARRIER_CIV_HIGH_SPEED_CAP_MPS = 14;
const BARRIER_CIV_PATH_STEP_M = 1.6;
const HALF_RAY_SIN = Math.sin(SCAN_ANGLE_STEP / 2);
const BEAM_HALF_SPACING_M = 0.26;

function boxGapSinCos(px, pz, s, c, halfW, halfL, ox, oz) {
  const dx = ox - px;
  const dz = oz - pz;
  const right = Math.abs(dx * c - dz * s) - halfW;
  const fwd = Math.abs(dx * s + dz * c) - halfL;
  if (right <= 0 && fwd <= 0) return right > fwd ? right : fwd;
  const rx = right > 0 ? right : 0;
  const fz = fwd > 0 ? fwd : 0;
  return Math.sqrt(rx * rx + fz * fz);
}

// Separating-axis clearance between the ego box and an oriented civilian box (positive: apart,
// negative: overlapping). Never larger than the true distance, so it errs on the safe side.
function obbGapSat(px, pz, s, c, halfW, halfL, ox, oz, us, uc, cw, cl) {
  const dx = ox - px;
  const dz = oz - pz;
  let best = Math.abs(dx * s + dz * c) - halfL - cw * Math.abs(uc * s - us * c) - cl * Math.abs(us * s + uc * c);
  let sep = Math.abs(dx * c - dz * s) - halfW - cw * Math.abs(uc * c + us * s) - cl * Math.abs(us * c - uc * s);
  if (sep > best) best = sep;
  sep = Math.abs(dx * us + dz * uc) - cl - halfW * Math.abs(c * us - s * uc) - halfL * Math.abs(s * us + c * uc);
  if (sep > best) best = sep;
  sep = Math.abs(dx * uc - dz * us) - cw - halfW * Math.abs(c * uc + s * us) - halfL * Math.abs(s * uc - c * us);
  return sep > best ? sep : best;
}

/**
 * Lift the legal sensor frame (first-return rays, observed tracks and the forward
 * corridor beams) into world-frame obstacles anchored at the pose where it was sampled.
 * `classifyPedestrian(x, z, vx, vz)` may return `{ margin, growth }` for road-aware margins,
 * `civilianMotion[i]` may supply a position-history velocity `{ vx, vz }` for track `i`, and
 * `relevantStatic(x, z)` may drop static returns that cannot lie in the ego's way (for example
 * facades well off the asphalt, which the road-boundary rule already keeps the ego away from).
 */
export function buildBarrierObstacles(scan, origin, options = null) {
  const obstacles = [];
  if (!scan || !origin) return obstacles;
  const ignoreCivilians = Boolean(options?.ignoreCivilians);
  const verifiedCivilianMotionOnly = Boolean(options?.verifiedCivilianMotionOnly);
  const classify = typeof options?.classifyPedestrian === "function" ? options.classifyPedestrian : null;
  const relevantStatic = typeof options?.relevantStatic === "function" ? options.relevantStatic : null;
  const heading = origin.heading ?? 0;
  const sinH = Math.sin(heading);
  const cosH = Math.cos(heading);
  const ox = origin.x ?? 0;
  const oz = origin.z ?? 0;
  const profile = options?.profile ?? BARRIER_PROFILES.strict;
  const add = (kind, x, z, vx, vz, inflM) => {
    let margin = profile.margins[kind] ?? profile.margins.static;
    let growth = 0;
    if (kind === "pedestrian") {
      growth = profile.pedGrowth;
      const cls = classify ? classify(x, z, vx, vz) : null;
      if (cls) {
        if (Number.isFinite(cls.margin)) margin = cls.margin;
        if (Number.isFinite(cls.growth)) growth = cls.growth;
      }
    } else if (kind === "civilian" && vx * vx + vz * vz > 1) {
      growth = profile.vehicleGrowth;
    }
    const speed = Math.hypot(vx, vz);
    const moving = kind === "civilian" && speed > 1;
    obstacles.push({
      kind,
      x,
      z,
      vx,
      vz,
      infl: inflM,
      margin,
      growth,
      speed,
      moving,
      ux: moving ? vx / speed : 0,
      uz: moving ? vz / speed : 0,
      hl: moving ? BARRIER_CIV_HALF_LENGTH_M : 0,
      hw: moving ? BARRIER_CIV_HALF_WIDTH_M : 0,
    });
  };

  const rays = scan.rays ?? [];
  for (let i = 0; i < rays.length; i++) {
    const ray = rays[i];
    if (!ray || ray.kind === "none" || ray.kind === "police") continue;
    if (ray.kind === "civilian" && ignoreCivilians) continue;
    const a = i * SCAN_ANGLE_STEP;
    const right = ray.rangeM * Math.sin(a);
    const fwd = ray.rangeM * Math.cos(a);
    const infl = ray.kind === "pedestrian" ? 0 : Math.min(0.45, ray.rangeM * HALF_RAY_SIN);
    const rx = ox + right * cosH + fwd * sinH;
    const rz = oz - right * sinH + fwd * cosH;
    if (ray.kind === "static" && relevantStatic && !relevantStatic(rx, rz)) continue;
    add(ray.kind, rx, rz, 0, 0, infl);
  }

  const tracks = scan.tracks ?? [];
  for (let i = 0; i < tracks.length; i++) {
    const tr = tracks[i];
    if (!tr || (tr.kind !== "pedestrian" && tr.kind !== "civilian")) continue;
    if (tr.kind === "civilian" && ignoreCivilians) continue;
    const anchored = tr.ageS > 0 && Number.isFinite(tr.observedXM) && Number.isFinite(tr.observedZM);
    const x = anchored ? tr.observedXM : ox + tr.rightM * cosH + tr.forwardM * sinH;
    const z = anchored ? tr.observedZM : oz - tr.rightM * sinH + tr.forwardM * cosH;
    let vx = 0;
    let vz = 0;
    let verifiedMotion = false;
    if (tr.ageS === 0 && tr.motionKnown) {
      let resolved = false;
      if (Number.isFinite(tr.observedXM) && Number.isFinite(tr.observedZM)) {
        const surf = forecastPursuitSurface(tr);
        if (surf.status === "constant-velocity" && surf.points.length > 0) {
          const p0 = surf.points[0];
          vx = (p0.xM - tr.observedXM) / p0.secondsAhead;
          vz = (p0.zM - tr.observedZM) / p0.secondsAhead;
          resolved = true;
          verifiedMotion = true;
        }
      }
      if (!resolved) {
        // An unverified surface fit still says something: a crossing vehicle reads as fast lateral
        // closure. Keep that direction, bounded to plausible street speeds.
        const lateral = tr.rightMps + (origin.slip ?? 0);
        const along = tr.forwardMps + (origin.speed ?? 0);
        vx = lateral * cosH + along * sinH;
        vz = -lateral * sinH + along * cosH;
        const cap = tr.kind === "pedestrian" ? BARRIER_RAW_PED_CAP_MPS : BARRIER_RAW_VEHICLE_CAP_MPS;
        const raw = Math.hypot(vx, vz);
        if (raw > cap) {
          vx *= cap / raw;
          vz *= cap / raw;
        }
      }
      if (!(Math.hypot(vx, vz) <= BARRIER_MAX_FORECAST_MPS)) {
        vx = 0;
        vz = 0;
      }
    }
    const allowance = Number.isFinite(tr.positionAllowanceM) ? Math.min(0.4, tr.positionAllowanceM) : 0;
    const trackInflM = anchored ? allowance + 1.2 * tr.ageS : 0;
    if (tr.kind === "civilian") {
      // Per-frame surface velocities of a vehicle jump by tens of m/s as its visible face changes;
      // a fit over the track's own position history is the better witness whenever one exists.
      const history = tr.ageS === 0 ? options?.civilianMotion?.[i] : null;
      if (history) {
        vx = history.vx;
        vz = history.vz;
        verifiedMotion = true;
      }
      // A single-frame surface velocity flips with the visible face; callers that must not brake on
      // that artefact keep the vehicle where it was seen until its motion is corroborated.
      if (verifiedCivilianMotionOnly && !verifiedMotion) {
        vx = 0;
        vz = 0;
      }
      const estimatedSpeed = Math.hypot(vx, vz);
      if (history && estimatedSpeed <= 1) {
        add("civilian", x, z, 0, 0, trackInflM);
        continue;
      }
      if (estimatedSpeed > 1) {
        const lowScale = history ? BARRIER_CIV_HISTORY_LOW_SCALE : BARRIER_CIV_LOW_SPEED_SCALE;
        const highScale = history ? BARRIER_CIV_HISTORY_HIGH_SCALE : BARRIER_CIV_HIGH_SPEED_SCALE;
        const scales = [1];
        if (estimatedSpeed * lowScale > 1) scales.push(lowScale);
        const high = Math.min(highScale, Math.max(1, BARRIER_CIV_HIGH_SPEED_CAP_MPS / estimatedSpeed));
        if (high > 1.05) scales.push(high);
        for (let k = 0; k < scales.length; k++) add("civilian", x, z, vx * scales[k], vz * scales[k], trackInflM);
        continue;
      }
    }
    add(tr.kind, x, z, vx, vz, trackInflM);
  }

  const beams = scan.longRangeForward?.beams;
  if (Array.isArray(beams)) {
    for (let i = 0; i < beams.length; i++) {
      const beam = beams[i];
      if (!beam || beam.kind === "none" || beam.kind === "police") continue;
      if (beam.kind === "civilian" && ignoreCivilians) continue;
      if (!Number.isFinite(beam.offsetRightM) || !Number.isFinite(beam.forwardM)) continue;
      const bx = ox + beam.offsetRightM * cosH + beam.forwardM * sinH;
      const bz = oz - beam.offsetRightM * sinH + beam.forwardM * cosH;
      if (beam.kind === "static" && relevantStatic && !relevantStatic(bx, bz)) continue;
      add(beam.kind, bx, bz, 0, 0, BEAM_HALF_SPACING_M);
    }
  }
  return obstacles.length > BARRIER_MAX_OBSTACLES ? obstacles.slice(0, BARRIER_MAX_OBSTACLES) : obstacles;
}

/**
 * Dominance check. `poses[0..count)` is the ego trajectory under the candidate, one entry per
 * simulation tick ({ x, z, heading, speed, slip }). Returns null when every obstacle keeps its
 * clearance, or whenever a clearance shortfall is no worse than immediate full braking would
 * already leave; otherwise the first attributable violation.
 */
function prepareBarrier(poses, count, obstacles, params) {
  const n = obstacles?.length ?? 0;
  if (!n || !(count >= 1)) return null;
  const halfW = params.halfW;
  const halfL = params.halfL;
  const stepS = params.stepS ?? STEP;
  const ageS = params.ageS ?? 0;
  const brake = Math.max(3, params.brakeMps2 ?? 8);
  const reachM = Number.isFinite(params.reachM) ? params.reachM : 80;
  const cacheKey = params.baselineCache ? `${count}:${reachM}` : null;
  if (cacheKey !== null && params.baselineCache.has(cacheKey)) return params.baselineCache.get(cacheKey);
  const p0 = poses[0];
  const startX = p0.x, startZ = p0.z;

  const baseSpeed = p0.speed ?? 0;
  const baseSign = baseSpeed >= 0 ? 1 : -1;
  const baseAbs = Math.abs(baseSpeed);
  const baseStopS = baseAbs / brake;
  const baseSin = Math.sin(p0.heading ?? 0);
  const baseCos = Math.cos(p0.heading ?? 0);
  const baseSlip = p0.slip ?? 0;

  const kept = [];
  const horizonS = (count - 1) * stepS + 6;
  for (let i = 0; i < n; i++) {
    const o = obstacles[i];
    const x0 = o.x + o.vx * ageS;
    const z0 = o.z + o.vz * ageS;
    const speedO = o.speed ?? Math.hypot(o.vx, o.vz);
    if (Math.hypot(x0 - p0.x, z0 - p0.z) - o.infl - o.margin - o.hl - o.hw > reachM + halfL + speedO * horizonS) continue;
    const need0 = o.margin + o.growth * Math.min(ageS, BARRIER_GROWTH_CAP_S);
    const geom0 =
      (o.moving
        ? obbGapSat(p0.x, p0.z, baseSin, baseCos, halfW, halfL, x0, z0, o.ux, o.uz, o.hw, o.hl)
        : boxGapSinCos(p0.x, p0.z, baseSin, baseCos, halfW, halfL, x0, z0)) - o.infl;
    const already = geom0 < need0;
    kept.push({ o, already, req: already ? geom0 - BARRIER_NO_APPROACH_TOL_M : 0, tb: [undefined, undefined], gaps: null });
  }
  if (!kept.length) {
    if (cacheKey !== null) params.baselineCache.set(cacheKey, null);
    return null;
  }

  const needAt = (e, T, lat) =>
    e.already ? e.req : e.o.margin + e.o.growth * Math.min(T, BARRIER_GROWTH_CAP_S) + lat;
  // A moving civilian vehicle may keep its velocity or brake hard: it can be anywhere between
  // where it would stop and where it would arrive, so the ego must clear that whole stretch with
  // the vehicle's own body swept along it.
  const civilianReach = (o, T) => {
    const free = o.speed * T;
    const tb = Math.min(T, o.speed / BARRIER_VEHICLE_BRAKE_MPS2);
    return { free, braked: o.speed * tb - 0.5 * BARRIER_VEHICLE_BRAKE_MPS2 * tb * tb };
  };
  const gapTo = (o, T, px, pz, s, c) => {
    if (!o.moving) return boxGapSinCos(px, pz, s, c, halfW, halfL, o.x + o.vx * T, o.z + o.vz * T) - o.infl;
    const free = o.speed * T;
    const tb = Math.min(T, o.speed / BARRIER_VEHICLE_BRAKE_MPS2);
    const braked = o.speed * tb - 0.5 * BARRIER_VEHICLE_BRAKE_MPS2 * tb * tb;
    const steps = Math.min(10, Math.max(2, Math.ceil((free - braked) / BARRIER_CIV_PATH_STEP_M)));
    let best = Infinity;
    for (let k = 0; k <= steps; k++) {
      const d = braked + ((free - braked) * k) / steps;
      const g = obbGapSat(px, pz, s, c, halfW, halfL, o.x + o.ux * d, o.z + o.uz * d, o.ux, o.uz, o.hw, o.hl);
      if (g < best) best = g;
    }
    return best - o.infl;
  };
  const baselineGap = (e, tauS) => {
    const memo = cacheKey === null ? null : (e.gaps ??= new Map());
    const known = memo?.get(tauS);
    if (known !== undefined) return known;
    const t = Math.min(tauS, baseStopS);
    const along = baseSign * (baseAbs * t - 0.5 * brake * t * t);
    const drift = (baseSlip * (1 - Math.exp(-3.8 * tauS))) / 3.8;
    const gap = gapTo(
      e.o,
      ageS + tauS,
      startX + baseSin * along + baseCos * drift,
      startZ + baseCos * along - baseSin * drift,
      baseSin,
      baseCos,
    );
    memo?.set(tauS, gap);
    return gap;
  };
  // An approaching civilian vehicle keeps coming after the ego has stopped; give it a short
  // reaction horizon beyond the ego's own stopping time.
  let tailS = 0.3;
  for (let i = 0; i < kept.length; i++) {
    if (kept[i].o.kind === "civilian" && kept[i].o.growth > 0) {
      tailS = BARRIER_VEHICLE_TAIL_S;
      break;
    }
  }
  // First instant at which immediate full braking itself would fall short of the clearance.
  const baselineFirstShortfall = (e, lat) => {
    const slot = lat > 0 ? 1 : 0;
    if (e.tb[slot] !== undefined) return e.tb[slot];
    const endS = Math.min(8, (count - 1) * stepS + baseStopS + tailS + 0.3);
    let found = Infinity;
    for (let tau = 0; tau <= endS; tau += 0.04) {
      if (baselineGap(e, tau) < needAt(e, ageS + tau, lat)) {
        found = tau;
        break;
      }
    }
    e.tb[slot] = found;
    return found;
  };

  const check = (px, pz, heading, tauS, extraM) => {
    const s = Math.sin(heading);
    const c = Math.cos(heading);
    const T = ageS + tauS;
    for (let i = 0; i < kept.length; i++) {
      const e = kept[i];
      const o = e.o;
      // The brake-phase slack covers drift-model error for bodies that can move or be struck by a
      // swinging corner; a static return already carries its own clearance margin.
      const lat = e.already || o.kind === "static" ? 0 : extraM;
      const need = needAt(e, T, lat);
      if (!o.moving) {
        const dx = o.x + o.vx * T - px;
        const dz = o.z + o.vz * T - pz;
        const lim = halfL + halfW + o.infl + Math.abs(need) + lat + 0.5;
        if (dx * dx + dz * dz > lim * lim) continue;
      } else {
        const { free, braked } = civilianReach(o, T);
        const mid = (free + braked) / 2;
        const dx = o.x + o.ux * mid - px;
        const dz = o.z + o.uz * mid - pz;
        const lim = halfL + halfW + o.infl + (free - braked) / 2 + o.hl + o.hw + Math.abs(need) + lat + 0.5;
        if (dx * dx + dz * dz > lim * lim) continue;
      }
      const gap = gapTo(o, T, px, pz, s, c);
      if (gap >= need) continue;
      // Attributable only when the candidate is worse than immediate full braking: it falls short
      // while braking now would not, falls short earlier, or falls short by more.
      const baseGap = baselineGap(e, tauS);
      if (
        baseGap >= need ||
        tauS < baselineFirstShortfall(e, lat) - BARRIER_EARLIER_S ||
        gap < baseGap - BARRIER_ATTRIBUTION_TOL_M
      ) {
        return { kind: o.kind, gapM: gap, needM: need, tS: tauS, baseGapM: baseGap, x: o.x, z: o.z, vx: o.vx, vz: o.vz };
      }
    }
    return null;
  };

  const ctx = { check, tailS, brake, stepS };
  if (cacheKey !== null) params.baselineCache.set(cacheKey, ctx);
  return ctx;
}

export function evaluateBrakingBarrier(poses, count, obstacles, params) {
  const ctx = prepareBarrier(poses, count, obstacles, params);
  if (!ctx) return null;
  const { check, tailS, brake, stepS } = ctx;
  for (let j = 1; j < count; j++) {
    const pj = poses[j];
    const hit = check(pj.x, pj.z, pj.heading, j * stepS, 0);
    if (hit) return { ...hit, phase: "hold" };
  }

  const samples = Math.min(count - 1, params.brakeSamples ?? 4);
  for (let sIdx = 1; sIdx <= samples; sIdx++) {
    const k = Math.round((sIdx * (count - 1)) / samples);
    const pk = poses[k];
    const v = pk.speed ?? 0;
    const absV = Math.abs(v);
    const slip = pk.slip ?? 0;
    if (absV < 0.05 && Math.abs(slip) < 0.05) continue;
    const stopS = absV / brake;
    const sign = v >= 0 ? 1 : -1;
    const sinK = Math.sin(pk.heading);
    const cosK = Math.cos(pk.heading);
    const tauK = k * stepS;
    const endS = stopS + tailS;
    if (!Number.isFinite(endS) || !Number.isFinite(pk.heading) || !Number.isFinite(pk.x) || !Number.isFinite(pk.z)) {
      return { kind: "pedestrian", phase: "brake", shortfallM: Infinity };
    }
    for (let t = BARRIER_BRAKE_STEP_S; ; t += BARRIER_BRAKE_STEP_S) {
      const tt = Math.min(t, stopS);
      const along = sign * (absV * tt - 0.5 * brake * tt * tt);
      const drift = (slip * (1 - Math.exp(-3.8 * t))) / 3.8;
      const hit = check(
        pk.x + sinK * along + cosK * drift,
        pk.z + cosK * along - sinK * drift,
        pk.heading,
        tauK + t,
        params.brakeExtraM ?? BARRIER_BRAKE_EXTRA_M,
      );
      if (hit) return { ...hit, phase: "brake" };
      if (t >= endS) break;
    }
  }
  return null;
}

/**
 * The same dominance rule applied to an explicit stopping trajectory: `poses[0..holdCount)` is the
 * held candidate and `poses[holdCount..count)` a braking continuation ({ x, z, heading, tauS }).
 * Lets the caller admit a curved stop (steering held, or aligning back to the road) that the
 * straight-line stop of `evaluateBrakingBarrier` would wrongly reject.
 */
export function evaluateTrajectoryBarrier(poses, count, holdCount, obstacles, params) {
  const ctx = prepareBarrier(poses, holdCount, obstacles, params);
  if (!ctx) return null;
  const { check, tailS } = ctx;
  const brakeExtraM = params.brakeExtraM ?? BARRIER_BRAKE_EXTRA_M;
  for (let j = 1; j < count; j++) {
    const pj = poses[j];
    const hold = j < holdCount;
    const hit = check(pj.x, pj.z, pj.heading, pj.tauS, hold ? 0 : brakeExtraM);
    if (hit) return { ...hit, phase: hold ? "hold" : "brake" };
  }
  const last = poses[count - 1];
  for (let t = BARRIER_BRAKE_STEP_S; t <= tailS + 1e-9; t += BARRIER_BRAKE_STEP_S) {
    const hit = check(last.x, last.z, last.heading, last.tauS + t, brakeExtraM);
    if (hit) return { ...hit, phase: "brake" };
  }
  return null;
}