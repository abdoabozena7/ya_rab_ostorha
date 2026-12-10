import { VEHICLE, clamp } from "../core/config.js";
import { angleDelta, bodyOnRoad, pointOnRoad } from "../core/geometry.js";
import { nitroBoostLimits } from "../core/pursuit-controls.js";
import { isCertifiedPursuit } from "./pursuit-shield.js";
import {
  KING_LONG_MICROBUS,
  KING_LONG_MICROBUS_ID,
  playerVehicleDimensions,
} from "../core/vehicle-spec.js";

export const TACTICAL_NITRO_CONFIG = Object.freeze({
  accelMultiplier: 2.65,
  maxBoostSpeedMps: 34.0,
  normalMinCharge: 0.18,
  emergencyRearMinCharge: 0.18,
  encirclementMinCharge: 0.18,
  sustainMinCharge: 0.03,
  rearShoveGapM: 2.4,
  rearTailgateGapM: 9.5,
  rearTailgateTtcS: 3.2,
  encirclementRadiusM: 17.5,
  flankClosingTtcS: 2.9,
  openSprintMinClearM: 32.0,
  rearEscapeMinClearM: 12.5,
  encirclementMinClearM: 13.5,
  sprintCorridorMinClearM: 28.0,
  lateralGripRatio: 0.92,
});

const DEFAULT_SCAN_RAYS = 72;
const DEFAULT_SCAN_RANGE_M = 48;
const SEVEN_DEG_RAD = (7.0 * Math.PI) / 180;
// A pedestrian at the carriageway edge is judged on it: one step puts them in the lane.
const PED_EDGE_MARGIN_M = -0.9;
const ARC_DT_S = 0.15;
const ARC_STEPS = 10; // 1.50s preview horizon
const arcSamples = Array.from({ length: ARC_STEPS + 1 }, (_, k) => ({ t: k * ARC_DT_S }));
const projectionScratch = { s: 0, latAbsM: 0, signedLatM: 0, tanSin: 0, tanCos: 1 };
const recentThreatMemory = new WeakMap();
const EMPTY_QUADRANTS = Object.freeze({ FL: false, FR: false, RL: false, RR: false });

export function reserveNitroTurnGrip(player, action) {
  if (!(action?.nitro >= 0.5) || player?.spec?.cityIntegrity !== "city-integrity-v1") return action;
  const spec = player.spec;
  const baseGrip = spec.tireGripMps2;
  if (!(baseGrip > 0)) return action;
  const steerRad = Math.max(Math.abs(action.steer * (spec.maxSteer ?? VEHICLE.maxSteer)), Math.abs(player.steer ?? 0));
  if (steerRad < 0.012) return action;
  const boostAccel = (spec.acceleration ?? VEHICLE.acceleration) * nitroBoostLimits(player).accelMultiplier;
  const grip = player.vehicleModel === KING_LONG_MICROBUS_ID ? baseGrip : Math.max(baseGrip, boostAccel);
  const speed = Math.max(0, player.speed ?? 0) + 0.15 * boostAccel;
  const lateralDemand = speed * speed * Math.tan(steerRad) / (spec.wheelbase ?? VEHICLE.wheelbase);
  // Full SUV boost can consume the entire friction circle, leaving zero yaw authority.
  const lateralReserve = clamp(lateralDemand, 0.30 * grip, 0.80 * grip);
  const throttleCap = Math.sqrt(grip * grip - lateralReserve * lateralReserve) / boostAccel;
  return action.throttle > throttleCap ? { ...action, throttle: throttleCap } : action;
}

function resolveEgoPlant(player, worldModel) {
  const p = player ?? {};
  const dims = playerVehicleDimensions(p);
  const isMicrobus = p.vehicleModel === KING_LONG_MICROBUS_ID;
  const scale = Number.isFinite(p.giantScale) && p.giantScale > 0 ? p.giantScale : 1;
  const width = Number.isFinite(p.width) && p.width > 0 ? p.width : dims.widthM * scale;
  const length = Number.isFinite(p.length) && p.length > 0 ? p.length : dims.lengthM * scale;
  const halfW = Number.isFinite(worldModel?.halfW) && worldModel.halfW > 0 ? worldModel.halfW : width * 0.5;
  const halfL = Number.isFinite(worldModel?.halfL) && worldModel.halfL > 0 ? worldModel.halfL : length * 0.5;
  const wheelbase =
    Number.isFinite(p.spec?.wheelbase) && p.spec.wheelbase > 0
      ? p.spec.wheelbase
      : (dims.wheelbaseM ?? VEHICLE.wheelbase) * scale;
  const maxSteer =
    Number.isFinite(p.spec?.maxSteer) && p.spec.maxSteer > 0
      ? p.spec.maxSteer
      : dims.maxSteerRad ?? VEHICLE.maxSteer;
  const accel =
    Number.isFinite(p.spec?.acceleration) && p.spec.acceleration > 0
      ? p.spec.acceleration
      : isMicrobus
        ? KING_LONG_MICROBUS.chaseAccelerationMps2
        : VEHICLE.acceleration;
  const brakingDecel =
    Number.isFinite(p.spec?.braking) && p.spec.braking > 0
      ? p.spec.braking
      : dims.brakingMps2 ?? VEHICLE.braking;
  const gripLat =
    Number.isFinite(p.spec?.tireGripMps2) && p.spec.tireGripMps2 > 0
      ? p.spec.tireGripMps2
      : isMicrobus
        ? 9.2
        : 9.6;
  const heading = Number.isFinite(p.heading) ? p.heading : 0;
  const sinEgo = Math.sin(heading);
  const cosEgo = Math.cos(heading);
  const x = Number.isFinite(p.x) ? p.x : 0;
  const z = Number.isFinite(p.z) ? p.z : 0;
  const speed = Number.isFinite(p.speed) ? p.speed : 0;
  const { accelMultiplier, maxSpeed } = nitroBoostLimits(p);
  const slipMps = Number.isFinite(p.gtaSlipMps) ? p.gtaSlipMps : 0;
  const egoVx = sinEgo * speed + cosEgo * slipMps;
  const egoVz = cosEgo * speed - sinEgo * slipMps;

  return {
    x,
    z,
    heading,
    sinEgo,
    cosEgo,
    speed,
    egoVx,
    egoVz,
    width,
    length,
    halfW,
    halfL,
    wheelbase,
    maxSteer,
    boostAccel: accel * (p.spec?.cityIntegrity === "city-integrity-v1" ? accelMultiplier : TACTICAL_NITRO_CONFIG.accelMultiplier),
    boostLimit: p.spec?.cityIntegrity === "city-integrity-v1" && Number.isFinite(p.maxSpeed)
      ? Math.min(maxSpeed, TACTICAL_NITRO_CONFIG.maxBoostSpeedMps) : TACTICAL_NITRO_CONFIG.maxBoostSpeedMps,
    brakingDecel,
    gripLat,
  };
}

function resolveObstacleKinematics(obs, ego) {
  const hasLocal = Number.isFinite(obs.rightM) && Number.isFinite(obs.forwardM);
  const hasWorld = Number.isFinite(obs.x) && Number.isFinite(obs.z);
  const hasAnchor = Number.isFinite(obs.observedXM) && Number.isFinite(obs.observedZM);
  let x = 0;
  let z = 0;
  let rightM = 0;
  let forwardM = 0;

  if (hasWorld || hasAnchor) {
    x = hasWorld ? obs.x : obs.observedXM;
    z = hasWorld ? obs.z : obs.observedZM;
    rightM = (x - ego.x) * ego.cosEgo - (z - ego.z) * ego.sinEgo;
    forwardM = (x - ego.x) * ego.sinEgo + (z - ego.z) * ego.cosEgo;
  } else if (hasLocal) {
    rightM = obs.rightM;
    forwardM = obs.forwardM;
    x = ego.x + rightM * ego.cosEgo + forwardM * ego.sinEgo;
    z = ego.z - rightM * ego.sinEgo + forwardM * ego.cosEgo;
  } else {
    return null;
  }

  let vx = 0;
  let vz = 0;
  let motionKnown = false;
  if (Number.isFinite(obs.vx) && Number.isFinite(obs.vz) && obs.motionKnown !== false) {
    vx = obs.vx;
    vz = obs.vz;
    motionKnown = Boolean(obs.motionKnown || vx !== 0 || vz !== 0);
  } else if (
    (Number.isFinite(obs.forwardMps) || Number.isFinite(obs.rightMps)) &&
    obs.motionKnown !== false
  ) {
    const relRight = Number.isFinite(obs.rightMps) ? obs.rightMps : 0;
    const relFwd = Number.isFinite(obs.forwardMps) ? obs.forwardMps : 0;
    vx = ego.egoVx + relRight * ego.cosEgo + relFwd * ego.sinEgo;
    vz = ego.egoVz - relRight * ego.sinEgo + relFwd * ego.cosEgo;
    motionKnown = Boolean(obs.motionKnown ?? true);
  } else if (Number.isFinite(obs.speedMps) && obs.speedMps > 0 && Number.isFinite(obs.heading)) {
    vx = Math.sin(obs.heading) * obs.speedMps;
    vz = Math.cos(obs.heading) * obs.speedMps;
    motionKnown = true;
  }

  const gapM = Number.isFinite(obs.startGap)
    ? Math.max(0, obs.startGap)
    : Math.hypot(
        Math.max(0, Math.abs(rightM) - ego.halfW),
        Math.max(0, Math.abs(forwardM) - ego.halfL),
      );

  return { x, z, rightM, forwardM, vx, vz, motionKnown, gapM };
}

function getScan(world, worldModel) {
  return worldModel?.scan ?? world?.pursuit?.gta?.scan ?? null;
}

function getDrivingRoads(world, worldModel) {
  return (
    worldModel?.drivingRoads ??
    world?.drivingRoads ??
    world?.district?.drivingRoads ??
    worldModel?.roads ??
    world?.roads ??
    world?.district?.roads ??
    null
  );
}

function isCrazyPursuit(world) {
  return Boolean(world?.pursuit?.crazy || world?.pursuit?.gta?.config?.crazyMode);
}

export function analyzePursuitNitroUrgency(world, worldModel, situation = null, plannerState = null) {
  const player = world?.player ?? {};
  const nitroCharge = Number.isFinite(player.nitroCharge) ? clamp(player.nitroCharge, 0, 1) : 1;
  const nitroActive = Boolean(player.nitroActive);

  if (Boolean(world?.pursuit?.frozenDriver?._faultSuppressRearNitro)) {
    return {
      suppressedByFault: true,
      activeThreat: false,
      urgencyScore: 0,
      rearShoveUrgency: 0,
      encirclementUrgency: 0,
      openBreakoutUrgency: 0,
      primaryReason: "fault-suppressed",
      rearTailgateActive: false,
      rearShoveImpactActive: false,
      rearPursuerGapM: Infinity,
      rearClosingSpeedMps: 0,
      rearClosingTtcS: null,
      encirclementActive: false,
      convergingQuadrants: 0,
      occupiedQuadrants: 0,
      quadrantThreats: EMPTY_QUADRANTS,
      openSprintActive: false,
      minChargeRequired: TACTICAL_NITRO_CONFIG.normalMinCharge,
      nitroCharge,
      hasSufficientCharge: false,
    };
  }

  const ego = resolveEgoPlant(player, worldModel);
  const scan = getScan(world, worldModel);
  const crazy = isCrazyPursuit(world);
  const tick = Number.isFinite(world?.tick) ? world.tick : 0;
  const isPursuerKind = (kind) => kind === "police" || (crazy && kind === "civilian");

  let rearPursuerGapM = Infinity;
  let rearClosingSpeedMps = 0;
  let bestRearTtcS = Infinity;
  let rearRayCloseThreat = false;
  let observedPursuers = 0;

  const qConverging = { FL: false, FR: false, RL: false, RR: false };
  const qOccupied = { FL: false, FR: false, RL: false, RR: false };

  const inspectPursuer = (raw, isRayOnly) => {
    if (!raw || !isPursuerKind(raw.kind)) return;
    const kin = resolveObstacleKinematics(raw, ego);
    if (!kin) return;
    observedPursuers++;

    const { rightM, forwardM, vx, vz, motionKnown, gapM } = kin;

    // 1) Rear Tailgate / Shove corridor check
    if (
      forwardM <= 1.5 &&
      forwardM >= -(ego.halfL + 16.5) &&
      Math.abs(rightM) <= ego.halfW + 2.85
    ) {
      if (gapM < rearPursuerGapM) rearPursuerGapM = gapM;
      if (motionKnown) {
        const pursuerForwardVel = vx * ego.sinEgo + vz * ego.cosEgo;
        const closeMps = Math.max(0, pursuerForwardVel - ego.speed);
        if (closeMps > rearClosingSpeedMps) rearClosingSpeedMps = closeMps;
        if (closeMps > 0.25) {
          const ttc = Math.max(0.05, gapM) / closeMps;
          if (ttc < bestRearTtcS) bestRearTtcS = ttc;
        }
      } else if (isRayOnly && forwardM >= -(ego.halfL + 6.5)) {
        rearRayCloseThreat = true;
      }
    }

    // 2) 4-Quadrant Multi-Angle Encirclement within 17.5m (police specifically, or crazy rammers)
    if (raw.kind === "police" || crazy) {
      const dist = Math.hypot(rightM, forwardM);
      if (dist <= TACTICAL_NITRO_CONFIG.encirclementRadiusM) {
        const qKey = forwardM >= 0 ? (rightM < 0 ? "FL" : "FR") : (rightM < 0 ? "RL" : "RR");
        qOccupied[qKey] = true;
        if (dist <= 11.5 || (!motionKnown && dist <= 15.5)) {
          qConverging[qKey] = true;
        } else if (motionKnown && dist > 0.1) {
          const relVx = vx - ego.egoVx;
          const relVz = vz - ego.egoVz;
          const relRightMps = relVx * ego.cosEgo - relVz * ego.sinEgo;
          const relFwdMps = relVx * ego.sinEgo + relVz * ego.cosEgo;
          const radialClosingMps = -(rightM * relRightMps + forwardM * relFwdMps) / dist;
          if (radialClosingMps >= 0.35) {
            qConverging[qKey] = true;
          }
        }
      }
    }
  };

  if (Array.isArray(worldModel?.fusedTracks)) {
    for (let i = 0; i < worldModel.fusedTracks.length; i++) {
      inspectPursuer(worldModel.fusedTracks[i], false);
    }
  } else if (Array.isArray(scan?.tracks)) {
    for (let i = 0; i < scan.tracks.length; i++) {
      const tr = scan.tracks[i];
      if ((tr?.ageS ?? 0) <= 0.35) inspectPursuer(tr, false);
    }
  }

  if (Array.isArray(worldModel?.rayObstacles)) {
    for (let i = 0; i < worldModel.rayObstacles.length; i++) {
      const ro = worldModel.rayObstacles[i];
      const hasTrackVel = Number.isFinite(ro?.vx) && Number.isFinite(ro?.vz) && (ro.vx !== 0 || ro.vz !== 0);
      inspectPursuer(ro, !hasTrackVel);
    }
  } else if (Array.isArray(scan?.rays)) {
    const nRays = scan.rays.length || DEFAULT_SCAN_RAYS;
    const rayStep = (Math.PI * 2) / nRays;
    for (let i = 0; i < nRays; i++) {
      const r = scan.rays[i];
      if (!r || !isPursuerKind(r.kind) || r.rangeM > 42) continue;
      const ang = i * rayStep;
      inspectPursuer(
        {
          kind: r.kind,
          rightM: r.rangeM * Math.sin(ang),
          forwardM: r.rangeM * Math.cos(ang),
          motionKnown: false,
        },
        true,
      );
    }
  }

  const sitRearTtc = situation?.threatTtc?.rearClosingTtcS;
  if (Number.isFinite(sitRearTtc) && sitRearTtc >= 0 && sitRearTtc < bestRearTtcS) {
    bestRearTtcS = sitRearTtc;
  }
  const rearClosingTtcS = Number.isFinite(bestRearTtcS) ? Number(bestRearTtcS.toFixed(3)) : null;

  const recentHitTicks = tick - (plannerState?.recentHullHitTick ?? -9999);
  const effRearClearM = Number.isFinite(worldModel?.rearClearM)
    ? worldModel.rearClearM
    : Number.isFinite(rearPursuerGapM)
      ? ego.halfL + rearPursuerGapM
      : 99;

  const rearShoveImpactActive = Boolean(
    rearPursuerGapM <= TACTICAL_NITRO_CONFIG.rearShoveGapM ||
      (recentHitTicks >= 0 && recentHitTicks <= 90 && effRearClearM <= ego.halfL + 12.0),
  );

  const rearTailgateActive = Boolean(
    rearShoveImpactActive ||
      rearRayCloseThreat ||
      rearPursuerGapM <= TACTICAL_NITRO_CONFIG.rearTailgateGapM ||
      (rearClosingTtcS !== null && rearClosingTtcS <= TACTICAL_NITRO_CONFIG.rearTailgateTtcS),
  );

  const convergingQuadrants =
    Number(qConverging.FL) + Number(qConverging.FR) + Number(qConverging.RL) + Number(qConverging.RR);
  const occupiedQuadrants =
    Number(qOccupied.FL) + Number(qOccupied.FR) + Number(qOccupied.RL) + Number(qOccupied.RR);

  const sitFlankTtc = situation?.threatTtc?.flankClosingTtcS;
  const encirclementActive = Boolean(
    worldModel?.isEncircledPocket ||
      convergingQuadrants >= 2 ||
      (Number.isFinite(sitFlankTtc) && sitFlankTtc <= TACTICAL_NITRO_CONFIG.flankClosingTtcS),
  );

  // Track recent legal pursuit contact/sightings per chase session so open sprints sustain past 48m scan range
  const memKey = world?.pursuit?.gta ?? plannerState ?? null;
  let hasRecentThreat =
    observedPursuers > 0 ||
    rearTailgateActive ||
    encirclementActive ||
    Boolean(worldModel?.inInitialSiegePocket) ||
    (recentHitTicks >= 0 && recentHitTicks <= 300) ||
    (tick - (plannerState?.prevPoliceClustersTick ?? -9999) >= 0 &&
      tick - (plannerState?.prevPoliceClustersTick ?? -9999) <= 300);

  if (memKey && typeof memKey === "object") {
    let mem = recentThreatMemory.get(memKey);
    if (!mem || tick < mem.lastTick) {
      mem = { lastTick: tick, lastThreatTick: -9999 };
      recentThreatMemory.set(memKey, mem);
    } else {
      mem.lastTick = tick;
    }
    if (hasRecentThreat) {
      mem.lastThreatTick = tick;
    } else if (tick - mem.lastThreatTick <= 360) {
      hasRecentThreat = true;
    }
  }

  const openCorridorClearM = Math.max(
    Number.isFinite(worldModel?.openCorridorClearM) ? worldModel.openCorridorClearM : 0,
    Number.isFinite(worldModel?.longRangeForwardM) &&
      Math.abs(worldModel?.roadCtx?.roadHeadingDelta ?? 0) <= 0.30
      ? worldModel.longRangeForwardM
      : 0,
  );
  const openSprintActive = Boolean(
    openCorridorClearM >= TACTICAL_NITRO_CONFIG.openSprintMinClearM && hasRecentThreat,
  );

  const reserveSprintCharge = player.spec?.cityIntegrity === "city-integrity-v1" && !rearTailgateActive && !encirclementActive;
  const minChargeRequired = reserveSprintCharge ? (nitroActive ? 0.32 : 0.50)
    : nitroActive ? TACTICAL_NITRO_CONFIG.sustainMinCharge
      : rearTailgateActive ? TACTICAL_NITRO_CONFIG.emergencyRearMinCharge
        : encirclementActive ? TACTICAL_NITRO_CONFIG.encirclementMinCharge
          : TACTICAL_NITRO_CONFIG.normalMinCharge;
  const hasSufficientCharge = nitroCharge >= minChargeRequired;

  // Continuous urgency scoring in [0, 1]
  let rearShoveUrgency = 0;
  if (rearShoveImpactActive) {
    const gapSeverity = Number.isFinite(rearPursuerGapM)
      ? clamp((2.4 - Math.min(2.4, rearPursuerGapM)) / 2.4, 0, 1)
      : 0.6;
    rearShoveUrgency = clamp(0.95 + 0.05 * gapSeverity, 0.95, 1.0);
  } else if (rearTailgateActive) {
    if (rearPursuerGapM < 8.5 || (rearClosingTtcS !== null && rearClosingTtcS <= 2.2)) {
      const gapFactor = Number.isFinite(rearPursuerGapM)
        ? clamp((8.5 - rearPursuerGapM) / 6.1, 0, 1)
        : 0;
      const ttcFactor =
        rearClosingTtcS !== null ? clamp((2.2 - rearClosingTtcS) / 1.8, 0, 1) : 0;
      rearShoveUrgency = clamp(0.80 + 0.14 * Math.max(gapFactor, ttcFactor), 0.80, 0.94);
    } else {
      const gapFactor = Number.isFinite(rearPursuerGapM)
        ? clamp((9.5 - rearPursuerGapM) / 1.0, 0, 1)
        : 0;
      const ttcFactor =
        rearClosingTtcS !== null ? clamp((3.2 - rearClosingTtcS) / 1.0, 0, 1) : 0;
      rearShoveUrgency = clamp(0.75 + 0.05 * Math.max(gapFactor, ttcFactor), 0.75, 0.80);
    }
  }

  let encirclementUrgency = 0;
  if (encirclementActive) {
    const quadFactor = clamp((Math.max(convergingQuadrants, occupiedQuadrants) - 1) / 3, 0, 1);
    const flankFactor = Number.isFinite(sitFlankTtc) ? clamp((2.9 - sitFlankTtc) / 2.2, 0, 1) : 0;
    const pocketFactor = worldModel?.isEncircledPocket ? 0.8 : 0.2;
    encirclementUrgency = clamp(
      0.70 + 0.15 * Math.max(quadFactor, flankFactor, pocketFactor),
      0.70,
      0.85,
    );
  }

  let openBreakoutUrgency = 0;
  if (openSprintActive) {
    const clearFactor = clamp((openCorridorClearM - 32.0) / 52.0, 0, 1);
    openBreakoutUrgency = clamp(0.45 + 0.20 * clearFactor, 0.45, 0.65);
  }

  const urgencyScore = Number(
    Math.max(0, rearShoveUrgency, encirclementUrgency, openBreakoutUrgency).toFixed(4),
  );
  const activeThreat = Boolean(
    rearShoveImpactActive || rearTailgateActive || encirclementActive || openSprintActive,
  );
  const primaryReason = rearShoveImpactActive
    ? "rear-shove-impact"
    : rearTailgateActive
      ? "rear-tailgate"
      : encirclementActive
        ? "encirclement"
        : openSprintActive
          ? "open-sprint"
          : "none";

  return {
    suppressedByFault: false,
    activeThreat,
    urgencyScore,
    rearShoveUrgency: Number(rearShoveUrgency.toFixed(4)),
    encirclementUrgency: Number(encirclementUrgency.toFixed(4)),
    openBreakoutUrgency: Number(openBreakoutUrgency.toFixed(4)),
    primaryReason,
    rearTailgateActive,
    rearShoveImpactActive,
    rearPursuerGapM,
    rearClosingSpeedMps: Number(rearClosingSpeedMps.toFixed(3)),
    rearClosingTtcS,
    encirclementActive,
    convergingQuadrants,
    occupiedQuadrants,
    quadrantThreats: Object.freeze({ ...qConverging }),
    openSprintActive,
    minChargeRequired,
    nitroCharge,
    hasSufficientCharge,
  };
}

function buildSteeredBoostTrajectory(ego, steerNorm, signedCurvature, worldModel, throttle) {
  const absSteer = Math.abs(steerNorm);
  const roadCtx = worldModel?.roadCtx;
  const alignToRoad = Boolean(
    roadCtx &&
      Math.abs(roadCtx.roadHeadingDelta ?? angleDelta(roadCtx.roadHeading ?? ego.heading, ego.heading)) <= 0.42 &&
      absSteer <= 0.52,
  );
  const baseHeading = alignToRoad ? roadCtx.roadHeading : ego.heading;
  const baseSin = Math.sin(baseHeading);
  const baseCos = Math.cos(baseHeading);
  const baseRightX = baseCos;
  const baseRightZ = -baseSin;

  let targetShiftM = steerNorm * 12.0;
  if (alignToRoad && roadCtx.road && Number.isFinite(roadCtx.roadWidthM) && absSteer <= 0.50) {
    const roadHalfW = roadCtx.roadWidthM * 0.5;
    const maxRoadLat = Math.max(2.6, roadHalfW - ego.halfW + 0.25);
    const curRoadLat = Number.isFinite(roadCtx.egoRightFromCenterM) ? roadCtx.egoRightFromCenterM : 0;
    const clampedTargetRoadLat = clamp(curRoadLat + targetShiftM, -maxRoadLat, maxRoadLat);
    const roadShift = clampedTargetRoadLat - curRoadLat;
    if (Math.abs(roadShift) >= Math.min(Math.abs(targetShiftM), 2.55)) {
      targetShiftM = roadShift;
    }
  }

  const arcBoostAccel = Math.min(
    ego.boostAccel * throttle,
    Math.max(8.5, ego.gripLat * 1.02),
  );

  const samples = arcSamples;
  let curX = ego.x;
  let curZ = ego.z;
  let curPsi = ego.heading;
  let curV = Math.max(0, ego.speed);
  let curS = 0;

  const start = samples[0];
  start.s = 0;
  start.x = curX;
  start.z = curZ;
  start.psi = curPsi;
  start.sin = ego.sinEgo;
  start.cos = ego.cosEgo;
  start.v = curV;
  start.egoRight = 0;
  start.egoForward = 0;

  for (let k = 1; k <= ARC_STEPS; k++) {
    const nextV = Math.max(curV, Math.min(ego.boostLimit, curV + arcBoostAccel * ARC_DT_S));
    const midV = 0.5 * (curV + nextV);
    const ds = midV * ARC_DT_S;

    const curShift = (curX - ego.x) * baseRightX + (curZ - ego.z) * baseRightZ;
    let stepKappa = signedCurvature;
    if (absSteer >= 0.03) {
      if (Math.abs(curShift) >= Math.abs(targetShiftM) * 0.66) {
        const latErr = targetShiftM - curShift;
        const headErr = angleDelta(baseHeading, curPsi);
        const recSteer = clamp(
          1.85 * headErr + Math.atan((2.15 * latErr) / Math.max(5.0, midV)),
          -absSteer,
          absSteer,
        );
        stepKappa = Math.tan(recSteer * ego.maxSteer) / ego.wheelbase;
      }
      const gripKappaCap = (ego.gripLat * 1.05) / Math.max(36.0, midV * midV);
      stepKappa = Math.sign(stepKappa) * Math.min(Math.abs(stepKappa), gripKappaCap);
    }

    const dPsi = stepKappa * ds;
    const midPsi = curPsi + 0.5 * dPsi;
    curX += Math.sin(midPsi) * ds;
    curZ += Math.cos(midPsi) * ds;
    curPsi += dPsi;
    curV = nextV;
    curS += ds;

    const dx0 = curX - ego.x;
    const dz0 = curZ - ego.z;
    const a = samples[k - 1], b = samples[k];
    b.s = curS;
    b.x = curX;
    b.z = curZ;
    b.psi = curPsi;
    b.sin = Math.sin(curPsi);
    b.cos = Math.cos(curPsi);
    b.v = curV;
    b.egoRight = dx0 * ego.cosEgo - dz0 * ego.sinEgo;
    b.egoForward = dx0 * ego.sinEgo + dz0 * ego.cosEgo;
    a.segDx = b.x - a.x;
    a.segDz = b.z - a.z;
    a.segDS = ds;
    a.segDPsi = dPsi;
    const lenSq = a.segDx * a.segDx + a.segDz * a.segDz;
    a.invSegLengthSq = lenSq > 1e-8 ? 1 / lenSq : 0;
  }

  return samples;
}

function projectPointOntoTrajectory(wx, wz, samples, maxExtensionM = 32.0) {
  let bestDistSq = Infinity;
  let bestS = 0;
  let bestPsi = samples[0].psi;
  let bestX = 0, bestZ = 0;
  for (let i = 0; i < samples.length - 1; i++) {
    const a = samples[i];
    const dx = wx - a.x, dz = wz - a.z;
    const u = clamp((dx * a.segDx + dz * a.segDz) * a.invSegLengthSq, 0, 1);
    const ex = dx - u * a.segDx, ez = dz - u * a.segDz;
    const dSq = ex * ex + ez * ez;
    if (dSq < bestDistSq) {
      bestDistSq = dSq;
      bestS = a.s + u * a.segDS;
      bestPsi = a.psi + u * a.segDPsi;
      bestX = ex;
      bestZ = ez;
    }
  }

  const last = samples[samples.length - 1];
  const dxLast = wx - last.x, dzLast = wz - last.z;
  const extAlong = dxLast * last.sin + dzLast * last.cos;
  if (extAlong > 0 && extAlong <= maxExtensionM) {
    const ex = dxLast - last.sin * extAlong, ez = dzLast - last.cos * extAlong;
    const dSq = ex * ex + ez * ez;
    if (dSq < bestDistSq) {
      bestDistSq = dSq;
      bestS = last.s + extAlong;
      bestPsi = last.psi;
      bestX = ex;
      bestZ = ez;
    }
  }

  const start = samples[0];
  if (bestS <= 1e-4) {
    const startFwd = (wx - start.x) * start.sin + (wz - start.z) * start.cos;
    if (startFwd < 0) bestS = startFwd;
  }
  const tanSin = Math.sin(bestPsi), tanCos = Math.cos(bestPsi);
  projectionScratch.s = bestS;
  projectionScratch.latAbsM = Math.sqrt(bestDistSq);
  projectionScratch.signedLatM = bestX * tanCos - bestZ * tanSin;
  projectionScratch.tanSin = tanSin;
  projectionScratch.tanCos = tanCos;
  return projectionScratch;
}

function interpolateArcShiftAtForward(forwardM, samples) {
  if (forwardM <= 0) return 0;
  for (let i = 0; i < samples.length - 1; i++) {
    const a = samples[i];
    const b = samples[i + 1];
    if (forwardM >= a.egoForward && forwardM <= b.egoForward && b.egoForward > a.egoForward + 1e-5) {
      const u = (forwardM - a.egoForward) / (b.egoForward - a.egoForward);
      return a.egoRight + u * (b.egoRight - a.egoRight);
    }
  }
  const last = samples[samples.length - 1];
  if (forwardM > last.egoForward) {
    const extraFwd = forwardM - last.egoForward;
    const dPsi = angleDelta(last.psi, samples[0].psi);
    return last.egoRight + extraFwd * Math.tan(clamp(dPsi, -0.55, 0.55));
  }
  return 0;
}

export function isSteeredNitroCorridorViable(
  world,
  worldModel,
  candidateSteer,
  candidateSpeedMps = null,
  urgency = null,
  options = null,
) {
  const player = world?.player ?? {};
  const ego = resolveEgoPlant(player, worldModel);
  const scan = getScan(world, worldModel);
  const drivingRoads = getDrivingRoads(world, worldModel);
  const egoOnAsphalt =
    typeof worldModel?.egoOnAsphalt === "boolean"
      ? worldModel.egoOnAsphalt
      : Boolean(drivingRoads?.length && bodyOnRoad(player, drivingRoads));

  const steerNorm = Number.isFinite(candidateSteer) ? clamp(candidateSteer, -1, 1) : 0;
  const absSteer = Math.abs(steerNorm);
  // The live relentless Chase keeps the tight pedestrian corridor its verifier measures; every other
  // pursuit keeps the wider one that holds Nitro back in crowds.
  const narrowPedBands = isCertifiedPursuit(world);
  const speed = Math.max(
    0,
    Number.isFinite(candidateSpeedMps) ? candidateSpeedMps : ego.speed,
  );

  // 1) Tire Friction-Circle & Curvature Check
  const curvature = Math.tan(absSteer * ego.maxSteer) / ego.wheelbase;
  const signedCurvature = Math.tan(steerNorm * ego.maxSteer) / ego.wheelbase;
  const { throttle } = reserveNitroTurnGrip(player, { steer: steerNorm, throttle: options?.throttle ?? 1, nitro: 1 });
  const projBoostSpeed = Math.max(speed, Math.min(ego.boostLimit, speed + ego.boostAccel * throttle * 0.28));
  const aLat = projBoostSpeed * projBoostSpeed * curvature;
  const maxLatBudget = TACTICAL_NITRO_CONFIG.lateralGripRatio * ego.gripLat;

  const gripScale = clamp(maxLatBudget / (0.92 * 9.2), 0.55, 1.04);
  let maxSteerNorm;
  if (speed < 7.5) {
    maxSteerNorm = 0.62 * Math.min(1.0, gripScale);
  } else if (speed <= 18.5) {
    maxSteerNorm = 0.48 * Math.min(1.02, gripScale);
  } else if (speed <= 22.0) {
    const u = (speed - 18.5) / 3.5;
    maxSteerNorm = (0.48 + (0.34 - 0.48) * u) * Math.min(1.02, gripScale);
  } else {
    maxSteerNorm = Math.max(
      0.14,
      0.34 * ((22.0 * 22.0) / (speed * speed)) * Math.min(1.02, gripScale),
    );
  }
  const escapePressure = urgency?.rearTailgateActive || urgency?.encirclementActive;
  // A short low-to-mid-speed escape may borrow more yaw authority. Its pedal is reduced by
  // reserveNitroTurnGrip and its full boosted stopping trajectory still has to pass the shield.
  if (escapePressure && speed < 18.5) {
    maxSteerNorm = Math.min(0.70, maxSteerNorm + clamp((18.5 - speed) * 0.016, 0, 0.12));
  }
  const frictionCircleSafe = absSteer <= 0.08 || absSteer <= maxSteerNorm + 1e-6;

  // Build steered curved Nitro trajectory over t in [0..1.50s] (dt = 0.15s)
  const samples = buildSteeredBoostTrajectory(ego, steerNorm, signedCurvature, worldModel, throttle);

  // 2) Directional Steered Pedestrian Safety Check
  const ignorePedNitro = Boolean(
    world?.pursuit?.frozenDriver?._faultIgnorePedestrianNitroOnly ||
      world?.pursuit?.frozenDriver?._faultIgnorePedestrianCollisionOnly,
  );
  const stopReachM = Math.max(
    16.0,
    (projBoostSpeed * projBoostSpeed) / (2 * ego.brakingDecel) + ego.halfL + 2.0,
  );

  let suppressedByPedestrian = false;
  let pedestrianReason = null;

  const isWorldPtOffAsphalt = (wx, wz, vx = 0, vz = 0) => {
    if (!egoOnAsphalt || !drivingRoads?.length) return false;
    if (pointOnRoad({ x: wx, z: wz }, drivingRoads, PED_EDGE_MARGIN_M)) return false;
    if ((vx !== 0 || vz !== 0) && pointOnRoad({ x: wx + vx * 0.9, z: wz + vz * 0.9 }, drivingRoads, PED_EDGE_MARGIN_M)) {
      return false;
    }
    return true;
  };

  const checkPedLocalPoint = (rightM, forwardM, reasonTag) => {
    if (!Number.isFinite(rightM) || !Number.isFinite(forwardM)) return false;
    // Strictly behind rear bumper buffer -> forward acceleration increases separation
    if (forwardM < -(ego.halfL + 1.35)) return false;
    const euclid = Math.hypot(rightM, forwardM);
    if (euclid <= ego.halfW + (narrowPedBands ? 2.9 : 3.8)) {
      suppressedByPedestrian = true;
      pedestrianReason = reasonTag;
      return true;
    }
    if (forwardM >= -1.0 && forwardM <= stopReachM + 5.5) {
      const fPos = Math.max(0, forwardM);
      const shift = interpolateArcShiftAtForward(fPos, samples);
      if (
        Math.abs(rightM - shift) <= ego.halfW + (narrowPedBands ? 2.9 : 3.8) + fPos * (narrowPedBands ? 0.07 : 0.1) ||
        Math.abs(rightM) <= ego.halfW + (narrowPedBands ? 2.4 : 3.2) + fPos * (narrowPedBands ? 0.05 : 0.08)
      ) {
        suppressedByPedestrian = true;
        pedestrianReason = reasonTag;
        return true;
      }
    }
    return false;
  };

  const inspectPedRecord = (ped, sourceTag) => {
    if (!ped || suppressedByPedestrian) return;
    const kin = resolveObstacleKinematics(ped, ego);
    if (!kin) return;
    const { x, z, rightM, forwardM, vx, vz, motionKnown } = kin;
    const euclid = Math.hypot(rightM, forwardM);
    if (egoOnAsphalt && euclid > ego.halfW + 1.15) {
      if (ped.onAsphalt === false && (!motionKnown || (vx === 0 && vz === 0))) return;
      if (drivingRoads?.length && isWorldPtOffAsphalt(x, z, vx, vz)) return;
    }
    if (checkPedLocalPoint(rightM, forwardM, sourceTag)) return;
    if (motionKnown) {
      const relVx = vx - ego.egoVx;
      const relVz = vz - ego.egoVz;
      const relRightMps = relVx * ego.cosEgo - relVz * ego.sinEgo;
      const relFwdMps = relVx * ego.sinEgo + relVz * ego.cosEgo;
      if (Math.hypot(vx, vz) <= 5.5) {
        for (const dtPred of [0.4, 0.9, 1.4]) {
          if (
            checkPedLocalPoint(
              rightM + relRightMps * dtPred,
              forwardM + relFwdMps * dtPred,
              `${sourceTag}-forecast`,
            )
          ) {
            return;
          }
        }
      }
    }
  };

  if (!ignorePedNitro) {
    if (Array.isArray(worldModel?.onAsphaltPedestrians)) {
      for (let i = 0; i < worldModel.onAsphaltPedestrians.length; i++) {
        inspectPedRecord(worldModel.onAsphaltPedestrians[i], "worldModel-onAsphaltPedestrians");
      }
    }
    if (!suppressedByPedestrian && worldModel?.nearestOnAsphaltPed) {
      inspectPedRecord(worldModel.nearestOnAsphaltPed, "worldModel-nearestPed");
    }
    if (!suppressedByPedestrian && Array.isArray(worldModel?.fusedTracks)) {
      for (let i = 0; i < worldModel.fusedTracks.length; i++) {
        const tr = worldModel.fusedTracks[i];
        if (tr?.kind === "pedestrian") inspectPedRecord(tr, "fusedTrack-pedestrian");
      }
    }
    if (!suppressedByPedestrian && Array.isArray(worldModel?.rayObstacles)) {
      for (let i = 0; i < worldModel.rayObstacles.length; i++) {
        const ro = worldModel.rayObstacles[i];
        if (ro?.kind === "pedestrian") inspectPedRecord(ro, "rayObstacle-pedestrian");
      }
    }
    if (!suppressedByPedestrian && Array.isArray(scan?.tracks)) {
      for (let i = 0; i < scan.tracks.length; i++) {
        const tr = scan.tracks[i];
        if (tr?.kind === "pedestrian" && (tr.ageS ?? 0) <= 0.5) {
          inspectPedRecord(tr, "scanTrack-pedestrian");
        }
      }
    }
    if (!suppressedByPedestrian && Array.isArray(scan?.rays)) {
      const nRays = scan.rays.length || DEFAULT_SCAN_RAYS;
      const rayStep = (Math.PI * 2) / nRays;
      for (let i = 0; i < nRays; i++) {
        const r = scan.rays[i];
        if (!r || r.kind !== "pedestrian") continue;
        const ang = i * rayStep;
        inspectPedRecord(
          {
            kind: "pedestrian",
            rightM: r.rangeM * Math.sin(ang),
            forwardM: r.rangeM * Math.cos(ang),
            motionKnown: false,
          },
          "scanRay-pedestrian",
        );
        if (suppressedByPedestrian) break;
      }
    }
    if (!suppressedByPedestrian && Array.isArray(scan?.longRangeForward?.beams)) {
      for (let i = 0; i < scan.longRangeForward.beams.length; i++) {
        const b = scan.longRangeForward.beams[i];
        if (!b || b.kind !== "pedestrian") continue;
        inspectPedRecord(
          {
            kind: "pedestrian",
            rightM: b.offsetRightM ?? 0,
            forwardM: b.forwardM ?? b.rangeM,
            motionKnown: false,
          },
          "longRange-pedestrian",
        );
        if (suppressedByPedestrian) break;
      }
    }
    const visualState = world?.visualState;
    if (!suppressedByPedestrian && visualState && visualState.available !== false) {
      if (visualState.decision?.available === true && visualState.decision.brake === true) {
        suppressedByPedestrian = true;
        pedestrianReason = "visual-decision-brake";
      }
      if (!suppressedByPedestrian && Array.isArray(visualState.forecasts)) {
        for (let i = 0; i < visualState.forecasts.length; i++) {
          const fc = visualState.forecasts[i];
          if (!fc || (fc.label && fc.label !== "person") || fc.qualified === false) continue;
          if (Array.isArray(fc.points)) {
            for (let pi = 0; pi < fc.points.length; pi++) {
              const pt = fc.points[pi];
              if ((pt?.secondsAhead ?? 0) > 1.6 + 1e-6) continue;
              const wx = pt?.x ?? pt?.xM;
              const wz = pt?.z ?? pt?.zM;
              if (Number.isFinite(wx) && Number.isFinite(wz)) {
                inspectPedRecord({ x: wx, z: wz }, "visual-forecast-pt");
              } else {
                checkPedLocalPoint(pt?.rightM ?? pt?.lateralM, pt?.forwardM ?? pt?.longitudinalM, "visual-forecast-local");
              }
              if (suppressedByPedestrian) break;
            }
          }
          if (suppressedByPedestrian) break;
          if (
            [fc.lateralM, fc.longitudinalM, fc.lateralSpeedMps, fc.forwardSpeedMps].every(Number.isFinite)
          ) {
            for (const sec of [0, 0.4, 0.8, 1.2, 1.5]) {
              const r = fc.lateralM + fc.lateralSpeedMps * sec;
              const f = fc.longitudinalM + fc.forwardSpeedMps * sec;
              const wx = ego.x + r * ego.cosEgo + f * ego.sinEgo;
              const wz = ego.z - r * ego.sinEgo + f * ego.cosEgo;
              if (egoOnAsphalt && Math.hypot(r, f) > ego.halfW + 1.15 && isWorldPtOffAsphalt(wx, wz)) {
                continue;
              }
              if (checkPedLocalPoint(r, f, "visual-forecast-vel")) break;
            }
          } else {
            const wx = fc.x ?? fc.xM;
            const wz = fc.z ?? fc.zM;
            if (Number.isFinite(wx) && Number.isFinite(wz)) {
              inspectPedRecord({ x: wx, z: wz }, "visual-forecast-pos");
            } else {
              checkPedLocalPoint(fc.lateralM ?? fc.rightM, fc.longitudinalM ?? fc.forwardM, "visual-forecast-raw");
            }
          }
          if (suppressedByPedestrian) break;
        }
      }
      if (!suppressedByPedestrian && Array.isArray(visualState.tracks)) {
        for (let i = 0; i < visualState.tracks.length; i++) {
          const tr = visualState.tracks[i];
          if (!tr || (tr.label && tr.label !== "person")) continue;
          const wx = tr.position?.x ?? tr.x ?? tr.xM;
          const wz = tr.position?.z ?? tr.z ?? tr.zM;
          if (Number.isFinite(wx) && Number.isFinite(wz)) {
            inspectPedRecord({ x: wx, z: wz }, "visual-track-pos");
          } else {
            checkPedLocalPoint(tr.lateralM ?? tr.rightM, tr.longitudinalM ?? tr.forwardM, "visual-track-local");
          }
          if (suppressedByPedestrian) break;
        }
      }
    }
  }

  // 3) Relative-Velocity Steered Civilian & Static Check along curved path
  const rearThreatActive = Boolean(
    urgency?.rearTailgateActive || urgency?.rearShoveImpactActive,
  );
  const stopMarginM = rearThreatActive ? 2.4 : 4.2;
  const vehicleBoxes =
    worldModel?.vehicleBoxes ??
    options?.vehicleBoxes ??
    options?.situation?.vehicleBoxes ??
    null;

  // Gather moving civilian tracks/boxes so unassociated side rays on the same car inherit its velocity
  const movingCivRefs = [];
  if (Array.isArray(vehicleBoxes)) {
    for (let i = 0; i < vehicleBoxes.length; i++) {
      const b = vehicleBoxes[i];
      if (b?.kind !== "civilian") continue;
      const kin = resolveObstacleKinematics(b, ego);
      if (kin && Math.hypot(kin.vx, kin.vz) >= 0.8) movingCivRefs.push(kin);
    }
  }
  if (Array.isArray(worldModel?.fusedTracks)) {
    for (let i = 0; i < worldModel.fusedTracks.length; i++) {
      const tr = worldModel.fusedTracks[i];
      if (tr?.kind !== "civilian") continue;
      const kin = resolveObstacleKinematics(tr, ego);
      if (kin && Math.hypot(kin.vx, kin.vz) >= 0.8) movingCivRefs.push(kin);
    }
  } else if (Array.isArray(scan?.tracks)) {
    for (let i = 0; i < scan.tracks.length; i++) {
      const tr = scan.tracks[i];
      if (tr?.kind !== "civilian" || (tr.ageS ?? 0) > 0.35) continue;
      const kin = resolveObstacleKinematics(tr, ego);
      if (kin && Math.hypot(kin.vx, kin.vz) >= 0.8) movingCivRefs.push(kin);
    }
  }

  let suppressedByCivilian = false;
  let suppressedByStatic = false;
  let suppressedByFrontalPolice = false;
  let dynamicCivilianTtcS = null;
  let nearestCivilianGapM = Infinity;
  let requiredCivilianStopM = 0;

  const evaluateCurvedCivilian = (obs, civHalfW, civHalfL, inheritMovingVel = false) => {
    const kin = resolveObstacleKinematics(obs, ego);
    if (!kin) return;
    let { x, z, vx, vz } = kin;
    if (inheritMovingVel && vx === 0 && vz === 0 && movingCivRefs.length > 0) {
      let bestD = 3.8;
      for (let mi = 0; mi < movingCivRefs.length; mi++) {
        const mc = movingCivRefs[mi];
        const d = Math.hypot(mc.x - x, mc.z - z);
        if (d < bestD) {
          bestD = d;
          vx = mc.vx;
          vz = mc.vz;
        }
      }
    }

    const latThreshM = ego.halfW + civHalfW + 0.48;
    const fwdTouchM = ego.halfL + civHalfL + 0.45;

    // A) Spatiotemporal curved trajectory sweep over t in [0.15..1.50s] (dt = 0.15s)
    for (let k = 1; k < samples.length; k++) {
      const sp = samples[k];
      const cx = x + vx * sp.t;
      const cz = z + vz * sp.t;
      const dx = cx - sp.x;
      const dz = cz - sp.z;
      const localFwd = dx * sp.sin + dz * sp.cos;
      const localLat = Math.abs(dx * sp.cos - dz * sp.sin);
      if (Math.abs(localFwd) < fwdTouchM && localLat < latThreshM) {
        suppressedByCivilian = true;
        const approxTtc = Math.max(0.05, sp.t - ARC_DT_S * 0.5);
        if (dynamicCivilianTtcS === null || approxTtc < dynamicCivilianTtcS) {
          dynamicCivilianTtcS = Number(approxTtc.toFixed(3));
        }
        return;
      }
    }

    // B) Curvilinear relative-velocity stopping distance along ego's steered path
    const proj = projectPointOntoTrajectory(x, z, samples, 36.0);
    if (proj.s <= -0.5 || proj.latAbsM >= latThreshM) return;

    const gapM = Math.max(0, proj.s - ego.halfL - civHalfL);
    const civAlongMps = vx * proj.tanSin + vz * proj.tanCos;
    const relCloseMps = Math.max(0, projBoostSpeed - civAlongMps);
    const reqStopM = (relCloseMps * relCloseMps) / (2 * ego.brakingDecel) + stopMarginM;

    if (gapM < nearestCivilianGapM) {
      nearestCivilianGapM = gapM;
      requiredCivilianStopM = reqStopM;
    }
    if (relCloseMps > 0.25) {
      const ttc = gapM / relCloseMps;
      if (dynamicCivilianTtcS === null || ttc < dynamicCivilianTtcS) {
        dynamicCivilianTtcS = Number(ttc.toFixed(3));
      }
    }
    if (gapM < reqStopM || gapM < 4.2) {
      suppressedByCivilian = true;
    }
  };

  if (Array.isArray(vehicleBoxes)) {
    for (let i = 0; i < vehicleBoxes.length; i++) {
      const b = vehicleBoxes[i];
      if (b?.kind === "civilian") {
        evaluateCurvedCivilian(b, b.halfW ?? 0.88, b.halfL ?? 2.05, false);
      }
    }
  }
  const evaluateFrontalPolice = (track) => {
    const kin = resolveObstacleKinematics(track, ego);
    if (!kin || kin.forwardM <= 0.4 || kin.forwardM >= 38) return;
    const proj = projectPointOntoTrajectory(kin.x, kin.z, samples, 18.0);
    if (proj.s > ego.halfL + 0.4 && proj.latAbsM < ego.halfW + 0.82) {
      const along = kin.vx * proj.tanSin + kin.vz * proj.tanCos;
      const closing = Math.max(0, projBoostSpeed - along);
      const gap = Math.max(0, proj.s - ego.halfL - 0.25);
      if (gap < 5.5 || (along < -2.0 && gap < Math.min(11.5, closing * 0.65))) {
        suppressedByFrontalPolice = true;
        return;
      }
    }
    if (!kin.motionKnown) return;
    for (const sp of samples) {
      if (sp.t > 0.90) break;
      const dx = kin.x + kin.vx * sp.t - sp.x;
      const dz = kin.z + kin.vz * sp.t - sp.z;
      if (Math.abs(dx * sp.sin + dz * sp.cos) <= ego.halfL + 0.9 &&
          Math.abs(dx * sp.cos - dz * sp.sin) <= ego.halfW + 1.0) {
        suppressedByFrontalPolice = true;
        return;
      }
    }
  };

  const tracks = worldModel?.fusedTracks ?? scan?.tracks ?? [];
  for (const tr of tracks) {
    if ((tr?.ageS ?? 0) > 0.35) continue;
    if (tr?.kind === "civilian") {
      // The scan track is anchored on a surface, not the vehicle center.
      evaluateCurvedCivilian(tr, 0.85, 0.20, false);
    } else if (tr?.kind === "police" && !suppressedByFrontalPolice) {
      evaluateFrontalPolice(tr);
    }
  }

  if (Array.isArray(worldModel?.longRangeCivilianBeams) && absSteer <= 0.12) {
    for (let i = 0; i < worldModel.longRangeCivilianBeams.length; i++) {
      const cb = worldModel.longRangeCivilianBeams[i];
      if (cb) evaluateCurvedCivilian(cb, 0.55, 0.15, true);
    }
  }

  if (Array.isArray(worldModel?.rayObstacles)) {
    const reqStaticStopM = Math.max(
      9.5,
      (projBoostSpeed * projBoostSpeed) / (2 * ego.brakingDecel) + 1.8,
    );
    for (let i = 0; i < worldModel.rayObstacles.length; i++) {
      const ro = worldModel.rayObstacles[i];
      if (!ro) continue;
      if (ro.kind === "civilian") {
        evaluateCurvedCivilian(ro, 0.48, 0.15, true);
      } else if (ro.kind === "static") {
        const kin = resolveObstacleKinematics(ro, ego);
        if (!kin || kin.forwardM <= 0.2) continue;
        // Simultaneous swept body check against static surface point
        for (let k = 1; k < samples.length; k++) {
          const sp = samples[k];
          const dx = kin.x - sp.x;
          const dz = kin.z - sp.z;
          const localFwd = dx * sp.sin + dz * sp.cos;
          const localLat = Math.abs(dx * sp.cos - dz * sp.sin);
          if (Math.abs(localFwd) < ego.halfL + 0.35 && localLat < ego.halfW + 0.28) {
            suppressedByStatic = true;
            break;
          }
        }
        if (suppressedByStatic) continue;
        const proj = projectPointOntoTrajectory(kin.x, kin.z, samples, 26.0);
        if (proj.s > 0.4 && proj.latAbsM < ego.halfW + 0.28) {
          const gapM = Math.max(0, proj.s - ego.halfL);
          if (gapM < Math.min(reqStaticStopM, 12.5)) {
            suppressedByStatic = true;
          }
        }
      }
    }
  }

  // 4) Directional Corridor Clearance (sampling scan.rays within ±7° of steered heading)
  let directionalRayClearM = null;
  if (Array.isArray(scan?.rays) && scan.rays.length > 0) {
    const nRays = scan.rays.length;
    const rayStep = (Math.PI * 2) / nRays;
    const steeredCenterRad = steerNorm * ego.maxSteer * 1.15;
    const minFanRad = Math.min(steerNorm * ego.maxSteer, steeredCenterRad) - SEVEN_DEG_RAD;
    const maxFanRad = Math.max(steerNorm * ego.maxSteer, steeredCenterRad) + SEVEN_DEG_RAD;

    let minInCorridorRayM = Infinity;
    let minAnyFanRayM = Infinity;
    let inCorridorCount = 0;

    for (let i = 0; i < nRays; i++) {
      const rawAng = i * rayStep;
      const signedAng = rawAng > Math.PI ? rawAng - Math.PI * 2 : rawAng;
      if (signedAng < minFanRad - 1e-6 || signedAng > maxFanRad + 1e-6) continue;

      const ray = scan.rays[i];
      if (!ray) continue;
      let effRangeM = Number.isFinite(ray.rangeM) ? ray.rangeM : DEFAULT_SCAN_RANGE_M;

      if (ray.kind !== "none") {
        const rRight = effRangeM * Math.sin(rawAng);
        const rFwd = effRangeM * Math.cos(rawAng);
        const wx = ego.x + rRight * ego.cosEgo + rFwd * ego.sinEgo;
        const wz = ego.z - rRight * ego.sinEgo + rFwd * ego.cosEgo;

        if (
          ray.kind === "pedestrian" &&
          egoOnAsphalt &&
          Math.hypot(rRight, rFwd) > ego.halfW + 1.15 &&
          isWorldPtOffAsphalt(wx, wz)
        ) {
          effRangeM = DEFAULT_SCAN_RANGE_M;
        } else if (ray.kind === "civilian" && movingCivRefs.length > 0) {
          let bestMc = null;
          let bestD = 4.2;
          for (let mi = 0; mi < movingCivRefs.length; mi++) {
            const mc = movingCivRefs[mi];
            const d = Math.hypot(mc.x - wx, mc.z - wz);
            if (d < bestD) {
              bestD = d;
              bestMc = mc;
            }
          }
          if (bestMc) {
            const proj = projectPointOntoTrajectory(wx, wz, samples, 36.0);
            const civAlongMps = Math.max(0, bestMc.vx * proj.tanSin + bestMc.vz * proj.tanCos);
            const relCloseMps = Math.max(0, projBoostSpeed - civAlongMps);
            const reqStopM = (relCloseMps * relCloseMps) / (2 * ego.brakingDecel) + stopMarginM;
            const gapM = Math.max(0, effRangeM - ego.halfL);
            if (civAlongMps >= 1.0 && gapM >= reqStopM && gapM >= 4.2) {
              effRangeM = Math.min(DEFAULT_SCAN_RANGE_M, effRangeM + civAlongMps * 1.65);
            }
          }
        }

        // If steering around an obstacle in the old lane, ignore grazing rays outside curved corridor
        if (absSteer >= 0.14 && ray.kind !== "pedestrian" && effRangeM < DEFAULT_SCAN_RANGE_M - 0.5) {
          const proj = projectPointOntoTrajectory(wx, wz, samples, 36.0);
          const corridorHalfBand = ego.halfW + (ray.kind === "civilian" ? 0.85 : 0.35) + 0.45;
          if (proj.latAbsM < corridorHalfBand) {
            inCorridorCount++;
            if (effRangeM < minInCorridorRayM) minInCorridorRayM = effRangeM;
          }
        } else {
          inCorridorCount++;
          if (effRangeM < minInCorridorRayM) minInCorridorRayM = effRangeM;
        }
      } else {
        inCorridorCount++;
        if (effRangeM < minInCorridorRayM) minInCorridorRayM = effRangeM;
      }

      if (effRangeM < minAnyFanRayM) minAnyFanRayM = effRangeM;
    }

    if (inCorridorCount > 0 && Number.isFinite(minInCorridorRayM)) {
      directionalRayClearM = minInCorridorRayM;
    } else if (Number.isFinite(minAnyFanRayM)) {
      directionalRayClearM = absSteer >= 0.14 ? DEFAULT_SCAN_RANGE_M : minAnyFanRayM;
    }
  }

  const wmOpenClearM = Number.isFinite(worldModel?.openCorridorClearM) ? worldModel.openCorridorClearM : 0;
  const wmGapClearM = Number.isFinite(worldModel?.bestGapCorridorClearM) ? worldModel.bestGapCorridorClearM : 0;
  const sameSideGap =
    !Number.isFinite(worldModel?.bestGapOffsetM) ||
    worldModel.bestGapOffsetM === 0 ||
    Math.sign(worldModel.bestGapOffsetM) === Math.sign(steerNorm);

  let effectiveClearM;
  if (directionalRayClearM !== null) {
    if (absSteer <= 0.14) {
      effectiveClearM =
        directionalRayClearM >= DEFAULT_SCAN_RANGE_M - 2.5
          ? Math.max(directionalRayClearM, wmOpenClearM)
          : directionalRayClearM;
    } else {
      effectiveClearM =
        directionalRayClearM >= DEFAULT_SCAN_RANGE_M - 2.5 && sameSideGap
          ? Math.max(directionalRayClearM, wmGapClearM)
          : directionalRayClearM;
    }
  } else {
    effectiveClearM =
      absSteer <= 0.14
        ? Math.max(wmOpenClearM, Number.isFinite(worldModel?.directLaneClearM) ? worldModel.directLaneClearM : 0)
        : Math.max(sameSideGap ? wmGapClearM : 0, wmOpenClearM);
  }

  const minRequiredClearM = rearThreatActive
    ? clamp(stopReachM - (16 - 9.5), 9.5, TACTICAL_NITRO_CONFIG.rearEscapeMinClearM)
    : urgency?.encirclementActive
      ? TACTICAL_NITRO_CONFIG.encirclementMinClearM
      : TACTICAL_NITRO_CONFIG.sprintCorridorMinClearM;
  const hasRequiredClearance = effectiveClearM >= minRequiredClearM;

  // 5) Road surface support sanity check when road geometry is present
  let suppressedByOffRoad = false;
  const allRoads = worldModel?.roads ?? world?.roads ?? world?.district?.roads ?? drivingRoads;
  if (egoOnAsphalt && Array.isArray(allRoads) && allRoads.length > 0) {
    const midSample = samples[Math.min(4, samples.length - 1)]; // t = 0.60s
    if (!pointOnRoad({ x: midSample.x, z: midSample.z }, allRoads, -1.25)) {
      suppressedByOffRoad = true;
    }
  }

  // 6) Dynamic Boost Speed Ceiling
  let maxSafeBoostSpeedMps;
  if (rearThreatActive && effectiveClearM >= 18.0) {
    maxSafeBoostSpeedMps = Math.min(
      TACTICAL_NITRO_CONFIG.maxBoostSpeedMps,
      Math.max(24.5, Math.sqrt(2 * ego.brakingDecel * Math.max(18.0, effectiveClearM - 3.0))),
    );
  } else if (rearThreatActive) {
    maxSafeBoostSpeedMps = Math.min(
      TACTICAL_NITRO_CONFIG.maxBoostSpeedMps,
      Math.max(20.0, Math.sqrt(2 * ego.brakingDecel * Math.max(10.0, effectiveClearM - 2.0))),
    );
  } else if (urgency?.encirclementActive) {
    maxSafeBoostSpeedMps = Math.min(
      TACTICAL_NITRO_CONFIG.maxBoostSpeedMps,
      Math.max(22.0, Math.sqrt(2 * ego.brakingDecel * Math.max(12.0, effectiveClearM - 3.0))),
    );
  } else {
    maxSafeBoostSpeedMps = Math.min(
      TACTICAL_NITRO_CONFIG.maxBoostSpeedMps,
      Math.max(22.5, Math.sqrt(2 * ego.brakingDecel * Math.max(16.0, effectiveClearM - 4.0))),
    );
  }
  const speedBelowCeiling = speed <= maxSafeBoostSpeedMps + 1e-6;

  const viable = Boolean(
    frictionCircleSafe &&
      !suppressedByPedestrian &&
      !suppressedByCivilian &&
      !suppressedByStatic &&
      !suppressedByFrontalPolice &&
      !suppressedByOffRoad &&
      hasRequiredClearance &&
      speedBelowCeiling,
  );

  const corridorReason = suppressedByPedestrian
    ? `pedestrian:${pedestrianReason}`
    : suppressedByCivilian
      ? "civilian-conflict"
      : suppressedByStatic
        ? "static-conflict"
        : suppressedByFrontalPolice
          ? "frontal-police-impact"
          : !frictionCircleSafe
            ? "friction-circle-limit"
            : !hasRequiredClearance
              ? "insufficient-clearance"
              : !speedBelowCeiling
                ? "above-boost-speed-ceiling"
                : suppressedByOffRoad
                  ? "off-road-trajectory"
                  : "viable";

  return {
    viable,
    frictionCircleSafe,
    steeredPedestrianSafe: !suppressedByPedestrian,
    steeredCivilianRelativeSafe: !suppressedByCivilian,
    curvature: Number(curvature.toFixed(5)),
    projBoostSpeedMps: Number(projBoostSpeed.toFixed(3)),
    lateralAccelMps2: Number(aLat.toFixed(3)),
    maxLateralBudgetMps2: Number(maxLatBudget.toFixed(3)),
    maxSteerNorm: Number(maxSteerNorm.toFixed(3)),
    suppressedByPedestrian,
    pedestrianReason,
    suppressedByCivilian,
    suppressedByStatic,
    suppressedByFrontalPolice,
    suppressedByOffRoad,
    dynamicCivilianTtcS,
    nearestCivilianGapM,
    requiredCivilianStopM: Number(requiredCivilianStopM.toFixed(2)),
    directionalRayClearM: directionalRayClearM !== null ? Number(directionalRayClearM.toFixed(2)) : null,
    effectiveClearM: Number(effectiveClearM.toFixed(2)),
    minRequiredClearM,
    hasRequiredClearance,
    maxSafeBoostSpeedMps: Number(maxSafeBoostSpeedMps.toFixed(2)),
    speedBelowCeiling,
    reason: corridorReason,
  };
}

function stripUnsafeNitro(action) {
  if (!action || typeof action !== "object") return action;
  if (!Object.prototype.hasOwnProperty.call(action, "nitro") || (action.nitro ?? 0) === 0) {
    return action;
  }
  return {
    steer: action.steer,
    throttle: action.throttle,
    brake: action.brake,
    gear: action.gear,
  };
}

export function decideTacticalNitro(
  world,
  worldModel,
  situation,
  candidateAction,
  plannerState = null,
  options = null,
) {
  const originalCandidate = candidateAction;
  const urgency = options?.urgency ?? analyzePursuitNitroUrgency(world, worldModel, situation, plannerState);
  let boostCandidate = candidateAction;
  if (boostCandidate?.gear === 1 && (boostCandidate.brake ?? 0) === 0 && boostCandidate.throttle >= 0.55 &&
      !urgency.suppressedByFault && (urgency.rearTailgateActive || urgency.encirclementActive)) {
    boostCandidate = { ...boostCandidate, throttle: Math.max(boostCandidate.throttle, 0.96), nitro: 1 };
  }
  const steer = Number.isFinite(boostCandidate?.steer) ? boostCandidate.steer : 0;
  const corridor = isSteeredNitroCorridorViable(world, worldModel, steer, null, urgency, {
    ...(options ?? {}),
    situation,
    plannerState,
    throttle: boostCandidate?.throttle,
  });

  const gearOk = boostCandidate?.gear === 1;
  const brakeOk = (boostCandidate?.brake ?? 0) === 0;
  const throttleOk = (boostCandidate?.throttle ?? 0) > 0.2;
  const egoSpeedOk = (world?.player?.speed ?? 0) >= -0.5;

  const shouldBoost = Boolean(
    boostCandidate &&
      gearOk &&
      brakeOk &&
      throttleOk &&
      egoSpeedOk &&
      !urgency.suppressedByFault &&
      (urgency.activeThreat || Boolean(worldModel?.headOnInterceptor)) &&
      urgency.hasSufficientCharge &&
      corridor.viable,
  );

  let reason;
  if (shouldBoost) {
    reason = urgency.rearShoveImpactActive
      ? "rear-shove-escape-burst"
      : urgency.rearTailgateActive
        ? "rear-tailgate-escape-burst"
        : urgency.encirclementActive
          ? "encirclement-breakout-burst"
          : "open-corridor-sprint";
  } else if (urgency.suppressedByFault) {
    reason = "fault-suppressed";
  } else if (!boostCandidate || !gearOk) {
    reason = "non-forward-gear";
  } else if (!brakeOk) {
    reason = "braking-active";
  } else if (!throttleOk) {
    reason = "low-throttle";
  } else if (!egoSpeedOk) {
    reason = "reversing-momentum";
  } else if (corridor.suppressedByPedestrian) {
    reason = "suppressed-by-pedestrian";
  } else if (corridor.suppressedByCivilian) {
    reason = "suppressed-by-civilian";
  } else if (corridor.suppressedByStatic) {
    reason = "suppressed-by-static";
  } else if (corridor.suppressedByFrontalPolice) {
    reason = "suppressed-by-frontal-police";
  } else if (!corridor.frictionCircleSafe) {
    reason = "suppressed-by-friction-circle";
  } else if (!corridor.hasRequiredClearance) {
    reason = "insufficient-corridor-clearance";
  } else if (!corridor.speedBelowCeiling) {
    reason = "above-safe-boost-speed";
  } else if (corridor.suppressedByOffRoad) {
    reason = "suppressed-by-offroad";
  } else if (!urgency.hasSufficientCharge) {
    reason = "insufficient-nitro-charge";
  } else {
    reason = "no-active-pursuit-threat";
  }

  const actionWithNitro = shouldBoost
    ? reserveNitroTurnGrip(world?.player, {
        ...boostCandidate,
        steer: clamp(boostCandidate.steer ?? 0, -1, 1),
        throttle: clamp(boostCandidate.throttle, 0, 1),
        brake: 0,
        gear: 1,
        nitro: 1,
      })
    : stripUnsafeNitro(originalCandidate);

  return {
    nitro: shouldBoost ? 1 : 0,
    actionWithNitro,
    urgency,
    corridor,
    reason,
  };
}
