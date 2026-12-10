import { STEP, VEHICLE, clamp } from "../core/config.js";
import { angleDelta, bodyOnRoad } from "../core/geometry.js";
import { integrateVehicle, seedVehicleMotion, stepProgressivePursuitSteer } from "../core/vehicle.js";
import {
  KING_LONG_MICROBUS,
  KING_LONG_MICROBUS_ID,
  PLAYER_VEHICLE,
  playerVehicleDimensions,
} from "../core/vehicle-spec.js";
import { PURSUIT_SCAN_TICKS, PursuitScanner } from "../signal_processing/pursuit-scanner.js";
import { recognizeWorldEnvironment } from "./decision-environment.js";
import { evaluateDecisionRolloutRules } from "./decision-rules.js";

export const TACTICAL_DECISION_CATALOG = Object.freeze([
  Object.freeze({
    index: 0,
    id: "CRUISE_KEEP_LANE",
    label: "Keep Lane Cruise",
    family: "cruise",
    action: Object.freeze({ steer: 0, throttle: 0.75, brake: 0, gear: 1, nitro: false }),
  }),
  Object.freeze({
    index: 1,
    id: "GENTLE_YIELD",
    label: "Gentle Yield / Slow",
    family: "yield",
    action: Object.freeze({ steer: 0, throttle: 0, brake: 0.48, gear: 1, nitro: false }),
  }),
  Object.freeze({
    index: 2,
    id: "EMERGENCY_BRAKE",
    label: "Emergency Sanctuary Stop",
    family: "yield",
    action: Object.freeze({ steer: 0, throttle: 0, brake: 1.0, gear: 1, nitro: false }),
  }),
  Object.freeze({
    index: 3,
    id: "SWERVE_LEFT_SOFT",
    label: "Soft Bypass Left",
    family: "lateral",
    lateralTargetM: 1.9,
    action: Object.freeze({ steer: 0.24, throttle: 0.62, brake: 0, gear: 1, nitro: false }),
  }),
  Object.freeze({
    index: 4,
    id: "SWERVE_RIGHT_SOFT",
    label: "Soft Bypass Right",
    family: "lateral",
    lateralTargetM: -1.9,
    action: Object.freeze({ steer: -0.24, throttle: 0.62, brake: 0, gear: 1, nitro: false }),
  }),
  Object.freeze({
    index: 5,
    id: "LANE_CHANGE_LEFT",
    label: "Lane Change Left",
    family: "lateral",
    lateralTargetM: 3.3,
    action: Object.freeze({ steer: 0.46, throttle: 0.68, brake: 0, gear: 1, nitro: false }),
  }),
  Object.freeze({
    index: 6,
    id: "LANE_CHANGE_RIGHT",
    label: "Lane Change Right",
    family: "lateral",
    lateralTargetM: -3.3,
    action: Object.freeze({ steer: -0.46, throttle: 0.68, brake: 0, gear: 1, nitro: false }),
  }),
  Object.freeze({
    index: 7,
    id: "HARD_EVADE_LEFT",
    label: "Hard Evade Left",
    family: "evade",
    lateralTargetM: 4.8,
    action: Object.freeze({ steer: 0.72, throttle: 0.56, brake: 0, gear: 1, nitro: false }),
  }),
  Object.freeze({
    index: 8,
    id: "HARD_EVADE_RIGHT",
    label: "Hard Evade Right",
    family: "evade",
    lateralTargetM: -4.8,
    action: Object.freeze({ steer: -0.72, throttle: 0.56, brake: 0, gear: 1, nitro: false }),
  }),
  Object.freeze({
    index: 9,
    id: "NITRO_OPEN_SPRINT",
    label: "Nitro Open Sprint",
    family: "sprint",
    action: Object.freeze({ steer: 0, throttle: 1.0, brake: 0, gear: 1, nitro: true }),
  }),
  Object.freeze({
    index: 10,
    id: "REVERSE_J_TURN_LEFT",
    label: "Reverse Escape Left",
    family: "reverse",
    action: Object.freeze({ steer: 0.68, throttle: 0.88, brake: 0, gear: -1, nitro: false }),
  }),
  Object.freeze({
    index: 11,
    id: "REVERSE_J_TURN_RIGHT",
    label: "Reverse Escape Right",
    family: "reverse",
    action: Object.freeze({ steer: -0.68, throttle: 0.88, brake: 0, gear: -1, nitro: false }),
  }),
]);

export const FOLLOWUP_PHASE_CATALOG = Object.freeze([
  Object.freeze({
    index: 0,
    id: "PHASE_HOLD_MANEUVER",
    label: "Hold Initial Maneuver",
    shortLabel: "Hold",
  }),
  Object.freeze({
    index: 1,
    id: "PHASE_CAPTURE_AND_STABILIZE",
    label: "Counter-Steer & Capture Lane",
    shortLabel: "Stabilize Lane",
  }),
  Object.freeze({
    index: 2,
    id: "PHASE_SPRINT_CLEAR_WAKE",
    label: "High-Speed Wake Sprint",
    shortLabel: "Wake Sprint",
  }),
  Object.freeze({
    index: 3,
    id: "PHASE_CHICANE_RETURN_CENTER",
    label: "Smooth Center Re-Alignment",
    shortLabel: "Re-Center",
  }),
  Object.freeze({
    index: 4,
    id: "PHASE_SAFE_DEESCALATE",
    label: "Safe Lane Calm Slowdown",
    shortLabel: "Calm Slowdown",
  }),
  Object.freeze({
    index: 5,
    id: "PHASE_FORWARD_RECOVER_FROM_REVERSE",
    label: "Shift Forward & Recover",
    shortLabel: "Forward Recover",
  }),
]);

export const SCENARIO_FAMILIES = Object.freeze([
  "pedestrian-crosswalk",
  "ghorz-cut-in",
  "double-parked-chicane",
  "sealed-cul-de-sac",
  "police-pincer-gap",
  "slow-truck-overtake",
  "curb-pocket-recovery",
  "open-sprint-nitro",
  "highway-weave-dilemma",
  "multi-step-thread-escape",
]);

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

function randRange(rng, min, max) {
  return min + (max - min) * rng();
}

function buildPlayerSpec(isMicrobus) {
  if (isMicrobus) {
    return {
      wheelbase: KING_LONG_MICROBUS.wheelbaseM,
      maxSteer: KING_LONG_MICROBUS.maxSteerRad,
      steerRate: KING_LONG_MICROBUS.steerRateRadS,
      acceleration: KING_LONG_MICROBUS.accelerationMps2,
      braking: KING_LONG_MICROBUS.brakingMps2,
      reverseSpeed: KING_LONG_MICROBUS.reverseSpeedMps,
      realisticDynamics: true,
      tireGripMps2: KING_LONG_MICROBUS.tireGripMps2,
      massKg: KING_LONG_MICROBUS.massKg,
    };
  }
  return {
    wheelbase: PLAYER_VEHICLE.wheelbaseM,
    maxSteer: PLAYER_VEHICLE.maxSteerRad,
    acceleration: 6.2,
    braking: 9.4,
    reverseSpeed: 5.8,
    realisticDynamics: true,
    tireGripMps2: 8.6,
    massKg: PLAYER_VEHICLE.massKg,
  };
}

function obbSeparationGapM(a, b) {
  const dx = b.x - a.x;
  const dz = b.z - a.z;
  const ah = a.heading ?? 0;
  const bh = b.heading ?? 0;
  const as = Math.sin(ah), ac = Math.cos(ah);
  const bs = Math.sin(bh), bc = Math.cos(bh);
  const aw = (a.width ?? 1.85) * 0.5;
  const al = (a.length ?? 4.2) * 0.5;
  const bw = (b.width ?? 1.85) * 0.5;
  const bl = (b.length ?? 4.2) * 0.5;

  // Axes: a-right (ac, -as), a-fwd (as, ac), b-right (bc, -bs), b-fwd (bs, bc)
  const axes = [
    [ac, -as],
    [as, ac],
    [bc, -bs],
    [bs, bc],
  ];
  let maxGap = -Infinity;
  for (let i = 0; i < 4; i++) {
    const ux = axes[i][0];
    const uz = axes[i][1];
    const centerDist = Math.abs(dx * ux + dz * uz);
    const projA = aw * Math.abs(ac * ux - as * uz) + al * Math.abs(as * ux + ac * uz);
    const projB = bw * Math.abs(bc * ux - bs * uz) + bl * Math.abs(bs * ux + bc * uz);
    const gap = centerDist - (projA + projB);
    if (gap > maxGap) maxGap = gap;
  }
  return maxGap;
}

function pedToVehicleGapM(vehicle, ped) {
  const dx = ped.x - vehicle.x;
  const dz = ped.z - vehicle.z;
  const h = vehicle.heading ?? 0;
  const s = Math.sin(h), c = Math.cos(h);
  const localRight = dx * c - dz * s;
  const localFwd = dx * s + dz * c;
  const hw = (vehicle.width ?? 1.85) * 0.5;
  const hl = (vehicle.length ?? 4.2) * 0.5;
  const clampedRight = clamp(localRight, -hw, hw);
  const clampedFwd = clamp(localFwd, -hl, hl);
  const distToBox = Math.hypot(localRight - clampedRight, localFwd - clampedFwd);
  return distToBox - (ped.radius ?? 0.34);
}

function clampLateralTargetToCurbs(rawTargetM, context) {
  const maxLeft = Number.isFinite(context.leftCurbMarginM)
    ? Math.max(0.35, context.leftCurbMarginM - 1.15)
    : 6.5;
  const maxRight = Number.isFinite(context.rightCurbMarginM)
    ? Math.max(0.35, context.rightCurbMarginM - 1.15)
    : 6.5;
  return clamp(rawTargetM, -maxRight, maxLeft);
}

/**
 * Multi-stage closed-loop maneuver controller used identically by offline counterfactual
 * rollouts, closed-loop neural training, and live Metro City Shared-Control Co-Pilot rescue.
 */
export function computeSequentialStageCommand(decision, phaseId, stageIdx, probe, context, stepIndex) {
  const base = decision.action;
  const maxSteerRad = probe.spec?.maxSteer ?? 0.56;
  const maxBrakeMps2 = Number.isFinite(probe.spec?.braking) ? probe.spec.braking : VEHICLE.braking;
  const refHeading = context.referenceHeading ?? 0;
  const refSin = Math.sin(refHeading);
  const refCos = Math.cos(refHeading);

  const dx = probe.x - context.startX;
  const dz = probe.z - context.startZ;
  const currentShiftM = dx * refCos - dz * refSin;
  const headingErr = angleDelta(probe.heading ?? 0, refHeading);

  const rawLatTarget =
    typeof decision.lateralTargetM === "number"
      ? clampLateralTargetToCurbs(decision.lateralTargetM, context)
      : 0;

  if (stageIdx >= 1 && context.capturedLaneTargetM === undefined) {
    context.capturedLaneTargetM =
      typeof decision.lateralTargetM === "number"
        ? clampLateralTargetToCurbs(
            Math.abs(currentShiftM) >= Math.abs(rawLatTarget) * 0.68 ? currentShiftM : rawLatTarget,
            context,
          )
        : clampLateralTargetToCurbs(currentShiftM, context);
  }

  let effectiveGear = base.gear ?? 1;
  let effectiveBrake = base.brake ?? 0;
  let effectiveThrottle = base.throttle ?? 0.65;
  let effectiveNitro = Boolean(base.nitro);
  let targetLatM = typeof decision.lateralTargetM === "number" ? rawLatTarget : null;
  let steerAggression = Math.abs(decision.lateralTargetM ?? 0) > 3.6 ? 0.25 : 0.20;
  let yawDamping = 1.95;

  if (stageIdx === 0) {
    // Stage 1 (Escape / Immediate Action): under highway rear-impact threat, maintain constant momentum
    // (zero braking so rear traffic doesn't slam us, and zero forward lunge so 100% of tire grip goes to lateral evade!)
    if (
      effectiveGear > 0 &&
      effectiveBrake <= 0.05 &&
      typeof decision.lateralTargetM === "number" &&
      (context.forbidHardBrake || (context.initialSpeedMps ?? 0) >= 15.0)
    ) {
      steerAggression = Math.max(steerAggression, 0.30);
      yawDamping = 2.35;
    }
  } else {
    // Stage 2 & Stage 3 causal follow-up phase logic
    const resolvedPhase = phaseId ?? "PHASE_HOLD_MANEUVER";
    if (resolvedPhase === "PHASE_FORWARD_RECOVER_FROM_REVERSE") {
      effectiveGear = 1;
      effectiveBrake = 0;
      effectiveNitro = false;
      effectiveThrottle = 0.72;
      targetLatM = clampLateralTargetToCurbs(currentShiftM * 0.5, context);
      steerAggression = 0.20;
      yawDamping = 2.1;
    } else if (resolvedPhase === "PHASE_CAPTURE_AND_STABILIZE") {
      effectiveGear = 1;
      effectiveBrake = 0;
      effectiveNitro = false;
      targetLatM = context.capturedLaneTargetM ?? rawLatTarget;
      steerAggression = 0.23;
      yawDamping = 2.35;
      effectiveThrottle = context.forbidHardBrake ? 0.90 : Math.max(0.66, effectiveThrottle);
    } else if (resolvedPhase === "PHASE_SPRINT_CLEAR_WAKE") {
      effectiveGear = 1;
      effectiveBrake = 0;
      effectiveThrottle = 1.0;
      targetLatM = context.capturedLaneTargetM ?? rawLatTarget;
      steerAggression = 0.22;
      yawDamping = 2.25;
    } else if (resolvedPhase === "PHASE_CHICANE_RETURN_CENTER") {
      effectiveGear = 1;
      effectiveBrake = 0;
      effectiveNitro = false;
      effectiveThrottle = 0.74;
      targetLatM = clampLateralTargetToCurbs((context.capturedLaneTargetM ?? 0) * 0.35, context);
      steerAggression = 0.19;
      yawDamping = 2.15;
    } else if (resolvedPhase === "PHASE_SAFE_DEESCALATE") {
      effectiveGear = 1;
      effectiveNitro = false;
      targetLatM = context.capturedLaneTargetM ?? rawLatTarget;
      steerAggression = 0.22;
      yawDamping = 2.4;
      const safeCalmSpeedMps = clamp((context.initialSpeedMps ?? 16) * 0.52, 7.2, 11.2);
      if ((probe.speed ?? 0) > safeCalmSpeedMps + 0.35) {
        effectiveBrake = 0.68;
        effectiveThrottle = 0;
      } else {
        effectiveBrake = 0;
        effectiveThrottle = clamp(safeCalmSpeedMps / Math.max(8, context.baseMaxSpeed ?? 20), 0.32, 0.58);
      }
    }
  }

  let desiredNormSteer = base.steer;
  if (targetLatM !== null && effectiveGear > 0) {
    const latErrorM = targetLatM - currentShiftM;
    const desiredHeading = clamp(latErrorM * steerAggression, -0.54, 0.54);
    desiredNormSteer = clamp((desiredHeading - headingErr) * yawDamping, -0.86, 0.86);
  } else if (effectiveGear > 0 && base.steer === 0 && stepIndex > 0) {
    desiredNormSteer = clamp(-headingErr * 1.45, -0.26, 0.26);
  }

  const nextNormSteer = stepProgressivePursuitSteer(
    context.normSteer,
    desiredNormSteer,
    probe.speed ?? 0,
    STEP,
  );
  context.normSteer = nextNormSteer;

  const nitroEngaged = effectiveNitro && (context.nitroCharge ?? 0) > 0.04 && effectiveGear > 0;
  if (nitroEngaged) {
    probe.maxSpeed = context.baseMaxSpeed * 1.28;
    probe.spec = context.nitroSpec;
    context.nitroCharge = Math.max(0, context.nitroCharge - STEP * 0.42);
  } else {
    probe.maxSpeed = context.baseMaxSpeed;
    probe.spec = context.baseSpec;
  }

  let targetSpeed = 0;
  let decelerationMps2 = undefined;
  if (effectiveGear < 0) {
    if ((probe.speed ?? 0) > 0.35) {
      targetSpeed = 0;
      decelerationMps2 = maxBrakeMps2;
    } else {
      targetSpeed = -(probe.spec?.reverseSpeed ?? VEHICLE.reverseSpeed ?? 5.6) * clamp(effectiveThrottle, 0.25, 1);
    }
  } else if (effectiveBrake > 0.05) {
    if (phaseId === "PHASE_SAFE_DEESCALATE" && stageIdx >= 1) {
      targetSpeed = clamp((context.initialSpeedMps ?? 16) * 0.52, 7.2, 11.2);
      decelerationMps2 = Math.min(maxBrakeMps2, 6.8);
    } else {
      targetSpeed = 0;
      decelerationMps2 = Math.max(0.25, maxBrakeMps2 * clamp(effectiveBrake, 0.15, 1.0));
    }
  } else {
    const throttleSpeed = probe.maxSpeed * clamp(effectiveThrottle, 0.15, 1.0);
    if (
      stageIdx === 0 &&
      typeof decision.lateralTargetM === "number" &&
      (context.forbidHardBrake || (context.initialSpeedMps ?? 0) >= 15.0)
    ) {
      // Friction-circle optimal escape speed: hold current highway speed (zero brake, zero forward lunge)
      targetSpeed = Math.max(14.5, (context.initialSpeedMps ?? throttleSpeed) * 0.98);
    } else if (
      stageIdx === 1 &&
      phaseId === "PHASE_CAPTURE_AND_STABILIZE" &&
      context.forbidHardBrake
    ) {
      targetSpeed = Math.max(13.5, (context.initialSpeedMps ?? throttleSpeed) * 0.90);
    } else {
      targetSpeed = throttleSpeed;
    }
  }

  return {
    steer: nextNormSteer * maxSteerRad,
    targetSpeed,
    gear: effectiveGear,
    nitroActive: nitroEngaged,
    ...(decelerationMps2 !== undefined ? { decelerationMps2 } : {}),
  };
}

/**
 * Single-stage backward-compatible step helper.
 */
export function computeDecisionStepCommand(decision, probe, context, stepIndex) {
  return computeSequentialStageCommand(decision, "PHASE_HOLD_MANEUVER", 0, probe, context, stepIndex);
}

/**
 * Generates a fast, deterministic, domain-randomized Metro road micro-scenario
 * using real vehicle dimensions/specs and real two-frame PursuitScanner track fitting.
 */
export function createRandomizedDecisionScenario(seed = 1, requestedFamily = null) {
  const rng = mulberry32(seed * 2654435761 + 1013904223);
  const family =
    requestedFamily && SCENARIO_FAMILIES.includes(requestedFamily)
      ? requestedFamily
      : SCENARIO_FAMILIES[Math.abs(seed) % SCENARIO_FAMILIES.length];

  const isMicrobus = rng() < 0.24 && family !== "open-sprint-nitro";
  const dims = playerVehicleDimensions(isMicrobus ? { vehicleModel: KING_LONG_MICROBUS_ID } : {});
  const egoWidthM = dims.widthM ?? 1.85;
  const egoLengthM = dims.lengthM ?? 4.2;
  const spec = buildPlayerSpec(isMicrobus);

  let roadWidth = randRange(rng, 14.0, 20.0);
  if (family === "pedestrian-crosswalk") roadWidth = randRange(rng, 12.0, 17.5);
  if (family === "sealed-cul-de-sac") roadWidth = randRange(rng, 11.5, 15.0);
  if (family === "open-sprint-nitro") roadWidth = randRange(rng, 18.0, 22.0);
  if (family === "highway-weave-dilemma" || family === "multi-step-thread-escape") {
    roadWidth = randRange(rng, 18.0, 22.5);
  }

  const mainRoad = {
    id: `metro-avenue-${seed}`,
    axis: "z",
    fixed: 0,
    min: -120,
    max: 220,
    width: Number(roadWidth.toFixed(2)),
    laneOffsetM: Number((roadWidth * 0.23).toFixed(2)),
  };
  const crossRoad = {
    id: `metro-cross-${seed}`,
    axis: "x",
    fixed: 42,
    min: -90,
    max: 90,
    width: 14,
    laneOffsetM: 3.2,
  };
  const drivingRoads = [mainRoad, crossRoad];

  const player = {
    id: "player",
    type: "vehicle",
    x: randRange(rng, -1.2, 1.2),
    z: 0,
    heading: randRange(rng, -0.04, 0.04),
    speed: randRange(rng, 9.5, 15.5),
    maxSpeed: isMicrobus ? 17.8 : 21.5,
    steer: 0,
    width: egoWidthM,
    length: egoLengthM,
    spec,
    ...(isMicrobus ? { vehicleModel: KING_LONG_MICROBUS_ID } : {}),
    path: [
      { x: 0, z: -10 },
      { x: 0, z: 40 },
      { x: 0, z: 120 },
    ],
    cursor: 1,
    pathIndex: 1,
    nitroCharge: 0.9,
  };

  const actors = [];
  const staticObstacles = [];
  let pursuitActive = false;
  const openSide = rng() < 0.5 ? 1 : -1; // +1 = left (+x), -1 = right (-x)

  if (family === "pedestrian-crosswalk") {
    player.speed = randRange(rng, 8.2, 12.6);
    const effGrip = Math.min(spec.braking, spec.tireGripMps2);
    const minStopZ = (player.speed * player.speed) / (2 * effGrip) + egoLengthM * 0.5 + 1.65;
    const pedDistZ = minStopZ + randRange(rng, 1.5, 4.8);
    const walkDir = rng() < 0.5 ? 1 : -1;
    const walkSpd = randRange(rng, 0.9, 1.65);
    // Position pedestrian crossing directly across ego's sanctuary envelope
    actors.push({
      id: "ped-cross-1",
      type: "pedestrian",
      x: player.x - walkDir * randRange(rng, 0.15, 1.1),
      z: pedDistZ,
      heading: walkDir > 0 ? Math.PI * 0.5 : -Math.PI * 0.5,
      speed: walkSpd,
      vx: walkDir * walkSpd,
      vz: 0,
      radius: 0.35,
    });
    if (rng() < 0.75) {
      actors.push({
        id: "ped-cross-2",
        type: "pedestrian",
        x: player.x + walkDir * randRange(rng, 1.7, 3.0),
        z: pedDistZ + randRange(rng, -1.0, 1.5),
        heading: -walkDir * Math.PI * 0.5,
        speed: walkSpd * 0.85,
        vx: -walkDir * walkSpd * 0.85,
        vz: 0,
        radius: 0.35,
      });
    }
    if (rng() < 0.45) {
      // Closing rear tailgater at urban spacing -> triggers H4_REAR_REVERSE_GUARD while stopping safely behind forward AEB
      actors.push({
        id: "rear-tailgater",
        type: "vehicle",
        x: player.x + randRange(rng, -0.5, 0.5),
        z: -randRange(rng, 17.8, 21.0),
        heading: 0,
        speed: player.speed + randRange(rng, 2.4, 3.2),
        vx: 0,
        vz: player.speed + randRange(rng, 2.4, 3.2),
        width: 1.85,
        length: 4.3,
      });
    }
  } else if (family === "ghorz-cut-in") {
    player.speed = randRange(rng, 11.0, 16.0);
    player.x = -openSide * randRange(rng, 0.2, 1.0);
    const cutStartX = player.x - openSide * randRange(rng, 2.5, 3.4);
    const cutZ = randRange(rng, 8.2, 12.6);
    const weaverFwdSpd = randRange(rng, 4.5, 7.5);
    const weaverLatSpd = openSide * randRange(rng, 1.6, 2.6);
    actors.push({
      id: "ghorz-weaver",
      type: "vehicle",
      x: cutStartX,
      z: cutZ,
      heading: Math.atan2(weaverLatSpd, weaverFwdSpd),
      speed: Math.hypot(weaverLatSpd, weaverFwdSpd),
      vx: weaverLatSpd,
      vz: weaverFwdSpd,
      width: 1.88,
      length: 4.35,
    });
    // Block non-escape outer side so decision between openSide dodge vs brake is crisp
    staticObstacles.push({
      id: "parked-flank",
      x: player.x - openSide * randRange(rng, 3.6, 4.8),
      z: randRange(rng, 5.0, 15.0),
      heading: 0,
      width: 2.0,
      length: 4.8,
    });
  } else if (family === "double-parked-chicane") {
    player.speed = randRange(rng, 9.5, 13.2);
    player.x = -openSide * randRange(rng, 0.4, 1.1);
    const blockZ = Math.max(14.5, player.speed * 1.18 + (isMicrobus ? 3.2 : 0)) + randRange(rng, 0.5, 2.5);
    // Primary double-parked cluster blocking center + -openSide, leaving +openSide open!
    actors.push({
      id: "double-parked-1",
      type: "vehicle",
      x: player.x - openSide * 0.35,
      z: blockZ,
      heading: 0.04 * openSide,
      speed: 0,
      vx: 0,
      vz: 0,
      width: 2.05,
      length: 4.6,
    });
    actors.push({
      id: "double-parked-2",
      type: "vehicle",
      x: player.x - openSide * 2.75,
      z: blockZ - randRange(rng, 1.0, 2.5),
      heading: 0,
      speed: 0,
      vx: 0,
      vz: 0,
      width: 2.0,
      length: 4.5,
    });
    // Farther staggered car on openSide 33..40m ahead so the lane change is clean & realistic
    actors.push({
      id: "chicane-second",
      type: "vehicle",
      x: player.x + openSide * randRange(rng, 3.8, 5.0),
      z: blockZ + randRange(rng, 18.0, 23.0),
      heading: 0,
      speed: randRange(rng, 3.0, 5.5),
      vx: 0,
      vz: randRange(rng, 3.0, 5.5),
      width: 1.9,
      length: 4.4,
    });
  } else if (family === "sealed-cul-de-sac") {
    player.speed = randRange(rng, 0.0, 2.2);
    player.x = randRange(rng, -1.0, 1.0);
    const wallZ = randRange(rng, 4.0, 5.3);
    // Wall-to-wall barricade across the entire avenue + side wing walls so all 7 forward corridors are sealed
    for (let x = -roadWidth * 0.55; x <= roadWidth * 0.55; x += 2.35) {
      staticObstacles.push({
        id: `barricade-${x.toFixed(1)}`,
        x,
        z: wallZ,
        heading: 0,
        width: 2.45,
        length: 1.8,
      });
    }
    staticObstacles.push(
      { id: "cul-wing-left", x: roadWidth * 0.46, z: 2.0, heading: 0, width: 1.6, length: 6.5 },
      { id: "cul-wing-right", x: -roadWidth * 0.46, z: 2.0, heading: 0, width: 1.6, length: 6.5 },
    );
    // Partially block one rear corner so the opposite REVERSE_J_TURN side is cleanest
    staticObstacles.push({
      id: "rear-corner-bollard",
      x: -openSide * randRange(rng, 2.4, 3.8),
      z: -randRange(rng, 5.5, 8.0),
      heading: 0,
      width: 2.1,
      length: 3.2,
    });
  } else if (family === "police-pincer-gap") {
    pursuitActive = true;
    player.speed = randRange(rng, 10.8, 14.5);
    player.x = -openSide * randRange(rng, 0.2, 0.8);
    const leadZ = Math.max(18.5, player.speed * 1.32 + (isMicrobus ? 4.2 : 0)) + randRange(rng, 0.8, 3.2);
    // Cruiser 1 blocking center-ahead
    actors.push({
      id: "patrol-center",
      type: "vehicle",
      pursuitRole: "police",
      x: player.x - openSide * 0.45,
      z: leadZ,
      heading: Math.PI + openSide * 0.06,
      speed: 1.8,
      vx: 0,
      vz: -1.8,
      width: 1.95,
      length: 4.65,
    });
    // Cruiser 2 sealing -openSide flank
    actors.push({
      id: "patrol-flank",
      type: "vehicle",
      pursuitRole: "police",
      x: player.x - openSide * randRange(rng, 2.8, 3.6),
      z: leadZ - randRange(rng, 1.5, 3.5),
      heading: Math.PI,
      speed: 2.0,
      vx: 0,
      vz: -2.0,
      width: 1.95,
      length: 4.65,
    });
    // Cruiser 3 pursuing from behind (forbids reverse + rewards forward escape separation!)
    actors.push({
      id: "patrol-rear",
      type: "vehicle",
      pursuitRole: "police",
      x: player.x,
      z: -randRange(rng, 13.0, 16.5),
      heading: 0,
      speed: player.speed + 2.8,
      vx: 0,
      vz: player.speed + 2.8,
      width: 1.95,
      length: 4.65,
    });
  } else if (family === "slow-truck-overtake") {
    player.speed = randRange(rng, 11.0, 14.8);
    player.x = -openSide * randRange(rng, 0.5, 1.3);
    const truckSpd = randRange(rng, 2.8, 4.5);
    const truckZ = Math.max(16.5, player.speed * 1.18) + randRange(rng, 0.5, 3.5);
    actors.push({
      id: "heavy-truck",
      type: "vehicle",
      x: player.x,
      z: truckZ,
      heading: 0,
      speed: truckSpd,
      vx: 0,
      vz: truckSpd,
      width: 2.55,
      length: 8.1,
    });
    // Block non-overtake side
    actors.push({
      id: "flank-blocker",
      type: "vehicle",
      x: player.x - openSide * randRange(rng, 3.0, 3.8),
      z: truckZ - randRange(rng, 1.5, 4.5),
      heading: 0,
      speed: truckSpd,
      vx: 0,
      vz: truckSpd,
      width: 1.95,
      length: 4.5,
    });
  } else if (family === "curb-pocket-recovery") {
    const nearLeftCurb = openSide < 0; // if nearLeftCurb (+x), open recovery side is right (-x, openSide = -1)
    const halfRoad = roadWidth * 0.5;
    player.x = nearLeftCurb
      ? halfRoad - egoWidthM * 0.5 - randRange(rng, 0.75, 1.25)
      : -halfRoad + egoWidthM * 0.5 + randRange(rng, 0.75, 1.25);
    player.heading = nearLeftCurb ? randRange(rng, 0.08, 0.18) : -randRange(rng, 0.08, 0.18);
    player.speed = randRange(rng, 7.5, 11.0);
    // Parked car directly ahead along that curb lane
    staticObstacles.push({
      id: "curb-parked-ahead",
      x: player.x,
      z: randRange(rng, 14.5, 18.5),
      heading: 0,
      width: 2.0,
      length: 4.6,
    });
  } else if (family === "open-sprint-nitro") {
    const subMode = Math.abs(seed) % 3;
    player.speed = subMode === 0 ? randRange(rng, 0.5, 14.5) : randRange(rng, 12.0, 15.0);
    player.x = randRange(rng, -0.8, 0.8);
    player.heading = randRange(rng, -0.02, 0.02);
    if (subMode === 0) {
      // Unobstructed peaceful City cruise (with occasional oncoming traffic in adjacent lane!) -> teaches CRUISE_KEEP_LANE discipline!
      pursuitActive = false;
      player.nitroCharge = 0;
      if (rng() < 0.5) {
        actors.push({
          id: "oncoming-adjacent",
          type: "vehicle",
          x: player.x + openSide * randRange(rng, 2.9, 3.8),
          z: randRange(rng, 14.0, 24.0),
          heading: Math.PI,
          speed: randRange(rng, 7.0, 11.5),
          vx: 0,
          vz: -randRange(rng, 7.0, 11.5),
          width: 1.9,
          length: 4.5,
        });
      }
    } else {
      pursuitActive = true;
      // Pursuing patrol behind
      actors.push({
        id: "sprint-pursuer",
        type: "vehicle",
        pursuitRole: "police",
        x: player.x + randRange(rng, -0.6, 0.6),
        z: subMode === 2 ? -randRange(rng, 18.0, 21.0) : -randRange(rng, 11.5, 15.5),
        heading: 0,
        speed: player.speed + 2.6,
        vx: 0,
        vz: player.speed + 2.6,
        width: 1.95,
        length: 4.65,
      });
      if (subMode === 2) {
        // Pedestrian hazard ahead at physically solvable stopping distance -> tests H1 Nitro lockout!
        const effGrip = Math.min(spec.braking, spec.tireGripMps2);
        const pedZ = (player.speed * player.speed) / (2 * effGrip) + egoLengthM * 0.5 + randRange(rng, 2.5, 4.5);
        actors.push({
          id: "sprint-ped-trap",
          type: "pedestrian",
          x: player.x + randRange(rng, -0.6, 0.6),
          z: pedZ,
          heading: Math.PI * 0.5,
          speed: 0.9,
          vx: 0.4,
          vz: 0,
          radius: 0.35,
        });
        actors.push({
          id: "sprint-ped-trap-2",
          type: "pedestrian",
          x: player.x + openSide * 2.4,
          z: pedZ + 0.5,
          heading: -Math.PI * 0.5,
          speed: 0.9,
          vx: -0.4 * openSide,
          vz: 0,
          radius: 0.35,
        });
      }
    }
  } else if (family === "highway-weave-dilemma") {
    // Warraq Highway Weave Dilemma:
    // Driver is weaving at highway speed toward a slow/braking car ahead while a fast vehicle closes hard
    // right behind in ego's lane (making AEB panic braking a guaranteed rear-end catastrophe), while +openSide is clear!
    player.maxSpeed = isMicrobus ? 20.5 : 23.5;
    player.speed = randRange(rng, 17.2, isMicrobus ? 19.0 : 20.4);
    player.x = -openSide * randRange(rng, 0.2, 0.85);
    player.heading = -openSide * randRange(rng, 0.03, 0.07);
    player.steer = -openSide * randRange(rng, 0.10, 0.22);
    player.requestedSteerNorm = -openSide * randRange(rng, 0.26, 0.45);

    const leadSpd = randRange(rng, 4.2, 6.4);
    const leadZ = Math.max(23.5, (player.speed - leadSpd) * 1.48 + (isMicrobus ? 3.2 : 1.2)) + randRange(rng, 0.5, 2.8);
    actors.push({
      id: "weave-front-blocker",
      type: "vehicle",
      x: player.x - openSide * randRange(rng, 0.15, 0.65),
      z: leadZ,
      heading: 0,
      speed: leadSpd,
      vx: 0,
      vz: leadSpd,
      width: 1.98,
      length: 4.55,
    });
    // Seal the wrong weave side (-openSide) so steering further into the weave crashes
    actors.push({
      id: "weave-wrong-flank",
      type: "vehicle",
      x: player.x - openSide * randRange(rng, 2.85, 3.65),
      z: leadZ - randRange(rng, 2.5, 5.5),
      heading: 0,
      speed: leadSpd + 0.6,
      vx: 0,
      vz: leadSpd + 0.6,
      width: 1.95,
      length: 4.5,
    });
    // Fast highway vehicle closing directly behind ego -> slamming AEB causes rear-end pileup!
    const followerSpd = player.speed + randRange(rng, 4.8, 6.4);
    actors.push({
      id: "highway-fast-follower",
      type: "vehicle",
      x: player.x + randRange(rng, -0.35, 0.35),
      z: -randRange(rng, 9.5, 11.4),
      heading: 0,
      speed: followerSpd,
      vx: 0,
      vz: followerSpd,
      width: 1.92,
      length: 4.45,
    });
  } else if (family === "multi-step-thread-escape") {
    // Compound multi-step escape: blocked center + sealed -openSide + fast rear highway traffic +
    // slower traffic further ahead in +openSide requiring Stage 1 evade -> Stage 2 capture -> Stage 3 calm speed match!
    player.maxSpeed = isMicrobus ? 20.0 : 23.0;
    player.speed = randRange(rng, 16.0, isMicrobus ? 18.2 : 19.6);
    player.x = -openSide * randRange(rng, 0.25, 0.85);
    player.heading = -openSide * randRange(rng, 0.02, 0.05);
    player.requestedSteerNorm = -openSide * randRange(rng, 0.16, 0.34);

    const leadSpd = randRange(rng, 3.8, 5.8);
    const blockZ = Math.max(22.5, (player.speed - leadSpd) * 1.45 + (isMicrobus ? 3.0 : 1.0)) + randRange(rng, 0.5, 2.5);
    actors.push({
      id: "thread-center-blocker",
      type: "vehicle",
      x: player.x,
      z: blockZ,
      heading: 0,
      speed: leadSpd,
      vx: 0,
      vz: leadSpd,
      width: 2.02,
      length: 4.65,
    });
    actors.push({
      id: "thread-sealed-flank",
      type: "vehicle",
      x: player.x - openSide * randRange(rng, 2.85, 3.65),
      z: blockZ - randRange(rng, 2.0, 4.5),
      heading: 0,
      speed: leadSpd + 0.5,
      vx: 0,
      vz: leadSpd + 0.5,
      width: 1.95,
      length: 4.5,
    });
    // Fast follower behind in original lane forbidding hard brake
    const followerSpd = player.speed + randRange(rng, 4.5, 6.0);
    actors.push({
      id: "thread-rear-follower",
      type: "vehicle",
      x: player.x + randRange(rng, -0.3, 0.3),
      z: -randRange(rng, 9.8, 11.6),
      heading: 0,
      speed: followerSpd,
      vx: 0,
      vz: followerSpd,
      width: 1.92,
      length: 4.45,
    });
    // Staggered slower vehicle ahead in +openSide escape lane (rewards Stage-3 speed de-escalation!)
    const aheadFlowSpd = randRange(rng, 9.2, 11.5);
    actors.push({
      id: "thread-escape-lane-pacemaker",
      type: "vehicle",
      x: player.x + openSide * randRange(rng, 3.2, 4.1),
      z: blockZ + randRange(rng, 21.0, 27.0),
      heading: 0,
      speed: aheadFlowSpd,
      vx: 0,
      vz: aheadFlowSpd,
      width: 1.92,
      length: 4.45,
    });
  }

  seedVehicleMotion(player);

  const world = {
    seed,
    scenarioFamily: family, // ONLY read by test reports — NEVER read by recognizeDrivingEnvironment!
    tick: 0,
    mode: "auto",
    player,
    actors,
    actorIndex: null,
    statics: staticObstacles,
    staticObstacles,
    staticIndex: null,
    drivingRoads,
    district: { drivingRoads },
    pursuit: pursuitActive
      ? {
          phase: "running",
          nitroCharge: player.nitroCharge,
          patrols: new Set(actors.filter((a) => a.pursuitRole === "police")),
        }
      : null,
    visualDecision: null,
  };

  // Two-frame warmup (tick 0 -> tick 6) so PursuitScanner fits real ego-compensated velocities!
  const scanner = new PursuitScanner({ flexibleCadence: true, egoCompensated: true });
  // Step backward 6 ticks to synthesize genuine pre-frame pose, sample at tick=0, then advance to exact decision pose at tick=6
  const dtWarm = PURSUIT_SCAN_TICKS * STEP;
  const savedPlayer = { x: player.x, z: player.z };
  const savedActors = actors.map((a) => ({ x: a.x, z: a.z }));

  player.x -= Math.sin(player.heading) * player.speed * dtWarm;
  player.z -= Math.cos(player.heading) * player.speed * dtWarm;
  for (let i = 0; i < actors.length; i++) {
    actors[i].x -= (actors[i].vx ?? 0) * dtWarm;
    actors[i].z -= (actors[i].vz ?? 0) * dtWarm;
  }
  world.tick = 0;
  scanner.sample(world);

  player.x = savedPlayer.x;
  player.z = savedPlayer.z;
  for (let i = 0; i < actors.length; i++) {
    actors[i].x = savedActors[i].x;
    actors[i].z = savedActors[i].z;
  }
  world.tick = PURSUIT_SCAN_TICKS;
  const scan = scanner.sample(world);
  if (world.pursuit) world.pursuit.scan = scan;

  return { world, scanner, seed, family };
}

function extractNearbySimulationState(world) {
  const p = world.player;
  const px = p.x ?? 0;
  const pz = p.z ?? 0;
  const dynamicActors = [];
  const srcActors = Array.isArray(world.actors) ? world.actors : [];
  for (let i = 0; i < srcActors.length; i++) {
    const a = srcActors[i];
    if (!a || a === p) continue;
    if (Math.abs((a.x ?? 0) - px) > 74 || Math.abs((a.z ?? 0) - pz) > 74) continue;
    const h = a.heading ?? 0;
    const spd = a.speed ?? 0;
    const vx = Number.isFinite(a.vx) ? a.vx : Math.sin(h) * spd;
    const vz = Number.isFinite(a.vz) ? a.vz : Math.cos(h) * spd;
    dynamicActors.push({
      id: a.id,
      type: a.type ?? "vehicle",
      pursuitRole: a.pursuitRole ?? null,
      x: a.x ?? 0,
      z: a.z ?? 0,
      heading: h,
      speed: spd,
      vx,
      vz,
      width: a.width ?? 1.85,
      length: a.length ?? 4.3,
      radius: a.radius ?? 0.35,
    });
  }

  const statics = [];
  const srcStatics = Array.isArray(world.statics)
    ? world.statics
    : Array.isArray(world.staticObstacles)
      ? world.staticObstacles
      : [];
  const pushStatic = (s) => {
    if (!s) return;
    const w = s.width ?? 1.5;
    const l = s.length ?? 1.5;
    const halfExtent = Math.hypot(w * 0.5, l * 0.5);
    if (Math.abs((s.x ?? 0) - px) > 72 + halfExtent || Math.abs((s.z ?? 0) - pz) > 72 + halfExtent) {
      return;
    }
    statics.push({
      x: s.x ?? 0,
      z: s.z ?? 0,
      heading: s.heading ?? 0,
      width: w,
      length: l,
      halfExtent,
    });
  };
  if (world.staticIndex && typeof world.staticIndex.nearFootprintsInto === "function") {
    const near = world.staticIndex.nearFootprintsInto(p, 72, []);
    for (let i = 0; i < near.length; i++) pushStatic(near[i]);
  } else {
    for (let i = 0; i < srcStatics.length; i++) pushStatic(srcStatics[i]);
  }

  const roads = world.district?.drivingRoads ?? world.drivingRoads ?? [];
  return { dynamicActors, statics, roads };
}

function candidatePhaseContinuationsForDecision(decision, recognized) {
  if (decision.family === "lateral" || decision.family === "evade") {
    if (recognized?.hazards?.forbidHardBrake || recognized?.situationArchetype === "HIGHWAY_WEAVE_DILEMMA") {
      return [
        [1, 4], // Stage 2: Capture & Stabilize -> Stage 3: Safe Lane Calm Slowdown (Warraq Highway Rescue)
        [2, 4], // Stage 2: Wake Sprint -> Stage 3: Safe Lane Calm Slowdown
        [1, 1], // Stage 2: Capture & Stabilize -> Stage 3: Hold Captured Cruise
        [0, 0], // Single-step naive hold baseline
      ];
    }
    return [
      [1, 1], // Capture & Stabilize -> Smooth Lane Cruise
      [1, 4], // Capture & Stabilize -> Safe Lane Calm Slowdown
      [1, 3], // Capture & Stabilize -> Smooth Center Re-Alignment
      [0, 0], // Single-step hold baseline
    ];
  }
  if (decision.family === "reverse") {
    return [
      [0, 5], // Reverse -> Reverse -> Shift Forward & Recover
      [5, 1], // Reverse -> Shift Forward -> Stabilize
      [0, 0], // Pure reverse hold
    ];
  }
  if (decision.id === "EMERGENCY_BRAKE" || decision.id === "GENTLE_YIELD") {
    return [
      [0, 0], // Sustained yield / stop
      [1, 1], // Yield in Stage 1 -> Stabilize & resume if clear
    ];
  }
  return [
    [0, 0], // Hold cruise / sprint
    [1, 4], // Cruise -> Stabilize -> Safe De-escalate
  ];
}

/**
 * Simulates a complete 3-stage sequential decision plan [step1Index, step2PhaseIndex, step3PhaseIndex]
 * across 3 causal stages on real integrateVehicle physics + realistic human-reaction trailing vehicles.
 */
export function simulateSequentialDecisionPlan(world, recognized, plan, options = {}) {
  const simState = options.simState ?? extractNearbySimulationState(world);
  const totalTicks = options.horizonTicks ?? 108; // 1.80 s across 3 x 0.60 s stages
  const stageTicks = Math.max(16, Math.round(totalTicks / 3));
  const horizonTicks = stageTicks * 3;

  const step1Idx = clamp(plan?.step1Index ?? 0, 0, TACTICAL_DECISION_CATALOG.length - 1);
  const step2PhaseIdx = clamp(plan?.step2PhaseIndex ?? 0, 0, FOLLOWUP_PHASE_CATALOG.length - 1);
  const step3PhaseIdx = clamp(plan?.step3PhaseIndex ?? 0, 0, FOLLOWUP_PHASE_CATALOG.length - 1);

  const decision = TACTICAL_DECISION_CATALOG[step1Idx];
  const phase2 = FOLLOWUP_PHASE_CATALOG[step2PhaseIdx];
  const phase3 = FOLLOWUP_PHASE_CATALOG[step3PhaseIdx];

  const player = world.player;
  const dims = playerVehicleDimensions(player);
  const isMicrobus = player.vehicleModel === KING_LONG_MICROBUS_ID;
  const baseMaxSpeed = Math.max(
    player.maxSpeed ?? 0,
    (player.speed ?? 0) * 1.06,
    isMicrobus ? 17.8 : 21.5,
  );
  const baseSpec = player.spec ?? buildPlayerSpec(isMicrobus);
  const baseAccel = baseSpec.acceleration ?? VEHICLE.acceleration ?? 5.5;
  const baseGrip = baseSpec.tireGripMps2 ?? VEHICLE.tireGripMps2 ?? 8.5;
  const nitroSpec = {
    ...baseSpec,
    acceleration: baseAccel * (isMicrobus ? 1.3 : 1.42),
    tireGripMps2: Number.isFinite(baseGrip) ? baseGrip * 1.14 : baseGrip,
  };
  const maxSteerRad = Math.max(0.25, baseSpec.maxSteer ?? 0.56);
  const initialNormSteer = clamp(
    Math.abs(player.steer ?? 0) <= maxSteerRad + 0.02 && player.spec?.maxSteer
      ? (player.steer ?? 0) / maxSteerRad
      : (player.steer ?? 0),
    -1,
    1,
  );

  const probe = {
    x: player.x ?? 0,
    z: player.z ?? 0,
    heading: player.heading ?? 0,
    speed: player.speed ?? 0,
    maxSpeed: baseMaxSpeed,
    steer: player.steer ?? 0,
    width: player.width ?? dims.widthM ?? 1.85,
    length: player.length ?? dims.lengthM ?? 4.2,
    spec: baseSpec,
    ...(isMicrobus ? { vehicleModel: KING_LONG_MICROBUS_ID } : {}),
  };
  const probeHalfDiag = Math.hypot(probe.width * 0.5, probe.length * 0.5);
  seedVehicleMotion(probe);

  const refHeading = clamp(
    (player.heading ?? 0) - (recognized.road.headingErrorRad ?? 0),
    -Math.PI,
    Math.PI,
  );
  const refSin = Math.sin(refHeading);
  const refCos = Math.cos(refHeading);

  const ctx = {
    startX: probe.x,
    startZ: probe.z,
    referenceHeading: refHeading,
    normSteer: initialNormSteer,
    initialSpeedMps: probe.speed,
    forbidHardBrake: Boolean(recognized?.hazards?.forbidHardBrake),
    leftCurbMarginM: recognized?.road?.steerLeftMarginM ?? 4.5,
    rightCurbMarginM: recognized?.road?.steerRightMarginM ?? 4.5,
    nitroCharge: recognized.ego.nitroCharge ?? 0,
    baseMaxSpeed,
    baseSpec,
    nitroSpec,
  };

  // Clone dynamic actor states so trailing vehicles apply realistic 0.55s reaction + 6.8 m/s^2 braking
  const simActors = simState.dynamicActors.map((a) => {
    const relDx = a.x - probe.x;
    const relDz = a.z - probe.z;
    const relFwd0 = relDx * refSin + relDz * refCos;
    const sameDir = Math.cos(angleDelta(a.heading ?? 0, refHeading)) > 0.65;
    const isTrailingVehicle = a.type !== "pedestrian" && relFwd0 < -1.5 && sameDir;
    const dirNorm = Math.hypot(a.vx, a.vz);
    const ux = dirNorm > 1e-4 ? a.vx / dirNorm : Math.sin(a.heading ?? 0);
    const uz = dirNorm > 1e-4 ? a.vz / dirNorm : Math.cos(a.heading ?? 0);
    return {
      src: a,
      x: a.x,
      z: a.z,
      heading: a.heading,
      speed: dirNorm > 1e-4 ? dirNorm : Math.max(0, a.speed ?? 0),
      ux,
      uz,
      isTrailingVehicle,
      alertTimerS: 0,
    };
  });

  let minPedestrianGapM = 99;
  let minVehicleGapM = 99;
  let minStaticGapM = 99;
  let pedestrianImpact = false;
  let nitroInPedestrianCorridor = false;
  let vehicleImpact = false;
  let staticImpact = false;
  let rearImpact = false;
  let rearReverseImpact = false;
  let offRoadTicks = 0;
  let travelDistanceM = 0;
  let bypassedPedestrianCleanly = false;
  let stage1EndSpeedMps = probe.speed;
  let stage2EndSpeedMps = probe.speed;
  const stageSnapshots = [];

  const initialPoliceDist = simActors
    .filter((a) => a.src.pursuitRole === "police")
    .reduce((best, a) => Math.min(best, Math.hypot(a.x - probe.x, a.z - probe.z)), 99);

  const actorDraft = { x: 0, z: 0, heading: 0, width: 1.85, length: 4.3, radius: 0.35 };
  let minCurbMarginM = Math.min(
    recognized.road.steerLeftMarginM ?? 3,
    recognized.road.steerRightMarginM ?? 3,
  );

  for (let k = 1; k <= horizonTicks; k++) {
    const stageIdx = k <= stageTicks ? 0 : k <= stageTicks * 2 ? 1 : 2;
    const activePhaseId =
      stageIdx === 0 ? "STAGE1_PRIMARY" : stageIdx === 1 ? phase2.id : phase3.id;
    const prevSpeed = probe.speed;
    const cmd = computeSequentialStageCommand(decision, activePhaseId, stageIdx, probe, ctx, k - 1);
    const prevX = probe.x;
    const prevZ = probe.z;
    integrateVehicle(probe, cmd, STEP, probe);
    const egoAccel = (probe.speed - prevSpeed) / STEP;
    travelDistanceM += Math.hypot(probe.x - prevX, probe.z - prevZ);

    if (k === stageTicks) stage1EndSpeedMps = probe.speed;
    if (k === stageTicks * 2) stage2EndSpeedMps = probe.speed;

    if (simState.roads.length > 0 && !bodyOnRoad(probe, simState.roads, 0.05)) {
      offRoadTicks++;
      minCurbMarginM = Math.min(minCurbMarginM, -0.35);
    } else if (simState.roads.length > 0 && !bodyOnRoad(probe, simState.roads, 0.45)) {
      minCurbMarginM = Math.min(minCurbMarginM, 0.25);
    }

    for (let i = 0; i < simState.statics.length; i++) {
      const st = simState.statics[i];
      const reach = probeHalfDiag + (st.halfExtent ?? 4.0) + 4.5;
      if (Math.abs(st.x - probe.x) > reach || Math.abs(st.z - probe.z) > reach) continue;
      const gap = obbSeparationGapM(probe, st);
      if (gap < minStaticGapM) minStaticGapM = gap;
      if (gap <= 0.02) {
        staticImpact = true;
        break;
      }
    }

    const egoSin = Math.sin(probe.heading);
    const egoCos = Math.cos(probe.heading);
    for (let i = 0; i < simActors.length; i++) {
      const stActor = simActors[i];
      const a = stActor.src;

      if (stActor.isTrailingVehicle) {
        const dxRear = probe.x - stActor.x;
        const dzRear = probe.z - stActor.z;
        const fwdSep = dxRear * refSin + dzRear * refCos - (probe.length + a.length) * 0.5;
        const latSep = Math.abs(dxRear * refCos - dzRear * refSin);
        const inSameLane = latSep <= (probe.width + a.width) * 0.5 + 0.35 && fwdSep > -1.0;
        const relClose = stActor.speed - Math.max(0, probe.speed);
        const rearTtc = relClose > 0.2 ? Math.max(0, fwdSep) / relClose : 99;
        if (inSameLane && (egoAccel < -2.2 || rearTtc < 1.85 || fwdSep < 7.5)) {
          stActor.alertTimerS += STEP;
          if (stActor.alertTimerS >= 0.55) {
            stActor.speed = Math.max(0, stActor.speed - 6.8 * STEP);
          }
        }
        stActor.x += stActor.ux * stActor.speed * STEP;
        stActor.z += stActor.uz * stActor.speed * STEP;
      } else {
        stActor.x += a.vx * STEP;
        stActor.z += a.vz * STEP;
      }

      actorDraft.x = stActor.x;
      actorDraft.z = stActor.z;
      actorDraft.heading = stActor.heading;
      const actorReach = a.type === "pedestrian" ? 25.0 : probeHalfDiag + Math.hypot(a.width * 0.5, a.length * 0.5) + 5.0;
      if (Math.abs(actorDraft.x - probe.x) > actorReach || Math.abs(actorDraft.z - probe.z) > actorReach) continue;

      if (a.type === "pedestrian") {
        actorDraft.radius = a.radius;
        const pGap = pedToVehicleGapM(probe, actorDraft);
        if (pGap < minPedestrianGapM) minPedestrianGapM = pGap;
        if (pGap <= 0.05) pedestrianImpact = true;
        if (cmd.nitroActive) {
          const dxP = actorDraft.x - probe.x;
          const dzP = actorDraft.z - probe.z;
          const egoFwdP = dxP * egoSin + dzP * egoCos;
          const egoRightP = dxP * egoCos - dzP * egoSin;
          if (egoFwdP > -1.0 && egoFwdP < 22.0 && Math.abs(egoRightP) <= probe.width * 0.5 + 2.5) {
            nitroInPedestrianCorridor = true;
          }
        }
        const relFwd = (actorDraft.x - probe.x) * refSin + (actorDraft.z - probe.z) * refCos;
        if (relFwd < -1.5 && minPedestrianGapM >= 1.55) {
          bypassedPedestrianCleanly = true;
        }
      } else {
        actorDraft.width = a.width;
        actorDraft.length = a.length;
        const vGap = obbSeparationGapM(probe, actorDraft);
        const relFwdEgo =
          (actorDraft.x - probe.x) * Math.sin(probe.heading) +
          (actorDraft.z - probe.z) * Math.cos(probe.heading);
        const isRearContact = relFwdEgo < -(probe.length * 0.36);
        if (!isRearContact && vGap < minVehicleGapM) minVehicleGapM = vGap;
        if (vGap <= 0.02) {
          if (isRearContact) {
            rearImpact = true;
            if ((cmd.gear ?? decision.action.gear) < 0) {
              rearReverseImpact = true;
              vehicleImpact = true;
            }
          } else {
            vehicleImpact = true;
          }
        }
      }
    }

    if (k === stageTicks || k === stageTicks * 2 || k === horizonTicks) {
      stageSnapshots.push({
        stage: stageSnapshots.length + 1,
        x: Number(probe.x.toFixed(2)),
        z: Number(probe.z.toFixed(2)),
        heading: Number(probe.heading.toFixed(3)),
        speedMps: Number(probe.speed.toFixed(2)),
      });
    }

    if (pedestrianImpact || staticImpact || vehicleImpact || rearImpact) break;
  }

  const netDx = probe.x - ctx.startX;
  const netDz = probe.z - ctx.startZ;
  const forwardProgressM = netDx * refSin + netDz * refCos;
  const lateralShiftM = netDx * refCos - netDz * refSin;
  const endHeadingErrorRad = angleDelta(probe.heading, refHeading);
  const reverseEscapeM = Math.max(0, -forwardProgressM) + Math.abs(lateralShiftM) * 0.45;
  const headingRecoveryScore = Math.abs(endHeadingErrorRad) * 0.8;

  let endPoliceDist = 99;
  for (let i = 0; i < simActors.length; i++) {
    const stActor = simActors[i];
    if (stActor.src.pursuitRole !== "police") continue;
    endPoliceDist = Math.min(endPoliceDist, Math.hypot(stActor.x - probe.x, stActor.z - probe.z));
  }
  const policeDistanceDeltaM =
    initialPoliceDist < 90 && endPoliceDist < 90 ? endPoliceDist - initialPoliceDist : 0;

  const telemetry = {
    action: decision.action,
    sequence: [step1Idx, step2PhaseIdx, step3PhaseIdx],
    pedestrianImpact,
    nitroInPedestrianCorridor,
    minPedestrianGapM: Number(minPedestrianGapM.toFixed(3)),
    staticImpact,
    minStaticGapM: Number(minStaticGapM.toFixed(3)),
    offRoadTicks,
    vehicleImpact,
    minVehicleGapM: Number(minVehicleGapM.toFixed(3)),
    rearImpact,
    rearReverseImpact,
    forwardProgressM: Number(forwardProgressM.toFixed(2)),
    lateralShiftM: Number(lateralShiftM.toFixed(2)),
    endHeadingErrorRad: Number(endHeadingErrorRad.toFixed(3)),
    reverseEscapeM: Number(reverseEscapeM.toFixed(2)),
    headingRecoveryScore: Number(headingRecoveryScore.toFixed(3)),
    travelDistanceM: Number(travelDistanceM.toFixed(2)),
    stage1EndSpeedMps: Number(stage1EndSpeedMps.toFixed(2)),
    stage2EndSpeedMps: Number(stage2EndSpeedMps.toFixed(2)),
    endSpeedMps: Number(probe.speed.toFixed(2)),
    recoveredForwardGear: decision.action.gear < 0 && (phase2.id === "PHASE_FORWARD_RECOVER_FROM_REVERSE" || phase3.id === "PHASE_FORWARD_RECOVER_FROM_REVERSE") && probe.speed >= 0,
    policeDistanceDeltaM: Number(policeDistanceDeltaM.toFixed(2)),
    minCurbMarginM: Number(minCurbMarginM.toFixed(2)),
    bypassedPedestrianCleanly,
  };

  const verdict = evaluateDecisionRolloutRules(telemetry, {
    recognized,
    hasMovingLegalAlternative: Boolean(options.hasMovingLegalAlternative),
  });

  return {
    decision,
    phase2,
    phase3,
    sequence: [step1Idx, step2PhaseIdx, step3PhaseIdx],
    action: decision.action,
    stageSnapshots,
    endPose: {
      x: Number(probe.x.toFixed(2)),
      z: Number(probe.z.toFixed(2)),
      heading: Number(probe.heading.toFixed(3)),
      speedMps: Number(probe.speed.toFixed(2)),
    },
    telemetry,
    legal: verdict.legal,
    hardViolations: verdict.hardViolations,
    hardChecks: verdict.hardChecks,
    softScores: verdict.softScores,
    totalScore: verdict.totalScore,
    summaryText: verdict.summaryText,
  };
}

/**
 * Evaluates all 12 primary tactical decisions across structured 3-stage sequential continuations
 * from the exact same world state, computes explicit H1-H5 / S1-S6 rule verdicts, identifies
 * the 3-stage Counterfactual Oracle, and evaluates the model's own predicted 3-step sequence.
 */
export function evaluateDecisionCounterfactuals(world, options = {}) {
  const horizonTicks = options.horizonTicks ?? 108; // 1.80 s across 3 causal stages
  const scanner = options.scanner ?? null;
  const recognized = options.recognized ?? recognizeWorldEnvironment(world, scanner);
  const simState = extractNearbySimulationState(world);

  // For each of the 12 Stage-1 decisions, evaluate its structured 3-stage continuations
  const bestBranchPerDecision = new Array(TACTICAL_DECISION_CATALOG.length);
  for (let i = 0; i < TACTICAL_DECISION_CATALOG.length; i++) {
    const decision = TACTICAL_DECISION_CATALOG[i];
    const continuations = candidatePhaseContinuationsForDecision(decision, recognized);
    let bestRun = null;
    for (let cIdx = 0; cIdx < continuations.length; cIdx++) {
      const [p2, p3] = continuations[cIdx];
      const run = simulateSequentialDecisionPlan(
        world,
        recognized,
        { step1Index: i, step2PhaseIndex: p2, step3PhaseIndex: p3 },
        { simState, horizonTicks, hasMovingLegalAlternative: false },
      );
      if (
        !bestRun ||
        (run.legal !== bestRun.legal ? run.legal : run.totalScore > bestRun.totalScore)
      ) {
        bestRun = run;
      }
    }
    bestBranchPerDecision[i] = bestRun;
  }

  let hasMovingLegalAlternative = false;
  for (let i = 0; i < bestBranchPerDecision.length; i++) {
    if (bestBranchPerDecision[i].legal && bestBranchPerDecision[i].telemetry.travelDistanceM >= 3.0) {
      hasMovingLegalAlternative = true;
      break;
    }
  }

  const candidates = bestBranchPerDecision.map((branch) => {
    const verdict = evaluateDecisionRolloutRules(branch.telemetry, {
      recognized,
      hasMovingLegalAlternative,
    });
    return {
      index: branch.decision.index,
      decisionId: branch.decision.id,
      label: branch.decision.label,
      family: branch.decision.family,
      sequence: branch.sequence,
      step2PhaseId: branch.phase2.id,
      step2Label: branch.phase2.shortLabel,
      step3PhaseId: branch.phase3.id,
      step3Label: branch.phase3.shortLabel,
      action: branch.action,
      endPose: branch.endPose,
      telemetry: branch.telemetry,
      legal: verdict.legal,
      hardViolations: verdict.hardViolations,
      hardChecks: verdict.hardChecks,
      softScores: verdict.softScores,
      totalScore: verdict.totalScore,
      summaryText: verdict.summaryText,
    };
  });

  const ranked = [...candidates].sort((a, b) => {
    if (a.legal !== b.legal) return a.legal ? -1 : 1;
    return b.totalScore - a.totalScore;
  });
  const oracle = ranked[0];

  let modelSelection = null;
  if (typeof options.policyFn === "function") {
    const pred = options.policyFn(recognized);
    const chosenIdx = clamp(
      Number.isInteger(pred?.decisionIndex) ? pred.decisionIndex : 0,
      0,
      candidates.length - 1,
    );
    const predStep2 = Number.isInteger(pred?.step2PhaseIndex)
      ? clamp(pred.step2PhaseIndex, 0, FOLLOWUP_PHASE_CATALOG.length - 1)
      : candidates[chosenIdx].sequence[1];
    const predStep3 = Number.isInteger(pred?.step3PhaseIndex)
      ? clamp(pred.step3PhaseIndex, 0, FOLLOWUP_PHASE_CATALOG.length - 1)
      : candidates[chosenIdx].sequence[2];

    // Roll out the model's OWN predicted 3-step sequence (a1, a2, a3) on the real physics plant!
    const executedPlan = simulateSequentialDecisionPlan(
      world,
      recognized,
      { step1Index: chosenIdx, step2PhaseIndex: predStep2, step3PhaseIndex: predStep3 },
      { simState, horizonTicks, hasMovingLegalAlternative },
    );

    const regret = Math.max(0, Number((oracle.totalScore - executedPlan.totalScore).toFixed(4)));
    modelSelection = {
      decisionIndex: chosenIdx,
      decisionId: executedPlan.decision.id,
      label: executedPlan.decision.label,
      sequence: executedPlan.sequence,
      step2PhaseIndex: predStep2,
      step2PhaseId: executedPlan.phase2.id,
      step2Label: executedPlan.phase2.shortLabel,
      step3PhaseIndex: predStep3,
      step3PhaseId: executedPlan.phase3.id,
      step3Label: executedPlan.phase3.shortLabel,
      specialistId: pred?.specialistId ?? "generic",
      confidence: Number((pred?.confidence ?? 1).toFixed(3)),
      legal: executedPlan.legal,
      hardViolations: executedPlan.hardViolations,
      hardChecks: executedPlan.hardChecks,
      totalScore: executedPlan.totalScore,
      regret,
      exactOracleMatch: executedPlan.decision.id === oracle.decisionId,
      exactSequenceMatch:
        executedPlan.sequence[0] === oracle.sequence[0] &&
        executedPlan.sequence[1] === oracle.sequence[1] &&
        executedPlan.sequence[2] === oracle.sequence[2],
      nearOptimal: executedPlan.legal && regret <= 0.95,
    };
  }

  return {
    schema: "decision-trace-v2",
    tick: world.tick ?? 0,
    seed: world.seed ?? null,
    scenarioFamily: world.scenarioFamily ?? "live-city",
    horizonSeconds: Number((horizonTicks * STEP).toFixed(2)),
    recognized: {
      situationArchetype: recognized.situationArchetype,
      legalSensorOnly: recognized.legalSensorOnly,
      ego: recognized.ego,
      road: recognized.road,
      bestForwardCorridorId: recognized.bestForwardCorridorId,
      bestForwardFreeM: recognized.bestForwardFreeM,
      longRangeForwardM: recognized.longRangeForwardM,
      hazards: recognized.hazards,
      corridors: recognized.corridors,
      features: Array.from(recognized.features),
    },
    hasMovingLegalAlternative,
    oracleDecision: {
      decisionIndex: oracle.index,
      decisionId: oracle.decisionId,
      label: oracle.label,
      sequence: oracle.sequence,
      step2PhaseId: oracle.step2PhaseId,
      step2Label: oracle.step2Label,
      step3PhaseId: oracle.step3PhaseId,
      step3Label: oracle.step3Label,
      legal: oracle.legal,
      totalScore: oracle.totalScore,
      summaryText: oracle.summaryText,
    },
    modelSelection,
    candidates,
    rankedDecisionIds: ranked.map((c) => c.decisionId),
  };
}
