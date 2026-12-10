import { STEP, VEHICLE, clamp } from "../core/config.js";
import { angleDelta, bodyOnRoad } from "../core/geometry.js";
import { SpatialIndex } from "../core/spatial-index.js";
import { seedVehicleMotion } from "../core/vehicle.js";
import { KING_LONG_MICROBUS_ID, playerVehicleDimensions } from "../core/vehicle-spec.js";
import { PURSUIT_SCAN_TICKS, PursuitScanner } from "../signal_processing/pursuit-scanner.js";
import {
  FOLLOWUP_PHASE_CATALOG,
  TACTICAL_DECISION_CATALOG,
  computeSequentialStageCommand,
  evaluateDecisionCounterfactuals,
} from "./decision-arena.js";
import { recognizeWorldEnvironment } from "./decision-environment.js";
import { TacticalDecisionEnsemble } from "./tactical-decision-model.js";

export const SEQUENTIAL_COPILOT_PROFILE = "sequential-rescue-v1";

const STAGE_TICKS = 46; // 0.77 s per stage -> 2.30 s across 3 causal stages (138 ticks)
const TOTAL_PLAN_TICKS = STAGE_TICKS * 3;

const coPilotWorldStates = new WeakMap();
const highwayFollowerStates = new WeakMap();
const stagedEncounterSnapshots = new WeakMap();

let sharedTrainedEnsemble = null;

export function setSharedSequentialDecisionEnsemble(ensemble) {
  if (ensemble && typeof ensemble.predict === "function") {
    sharedTrainedEnsemble = ensemble;
  }
}

export function getSharedSequentialDecisionEnsemble() {
  if (!sharedTrainedEnsemble) {
    sharedTrainedEnsemble = new TacticalDecisionEnsemble(2026);
  }
  return sharedTrainedEnsemble;
}

function getOrCreateCoPilotState(world) {
  let st = coPilotWorldStates.get(world);
  if (!st) {
    st = {
      scanner: new PursuitScanner({ flexibleCadence: true, egoCompensated: true }),
      lastScanTick: -999,
      lastRecognized: null,
      active: false,
      hasLaunched: false,
      mode: "sequential-copilot", // or "aeb-reflex" during paired negative comparison
      startTick: 0,
      elapsedTicks: 0,
      stageIndex: 0,
      visitedStages: [],
      sequence: null,
      decision: null,
      phase2: null,
      phase3: null,
      specialistId: null,
      ctx: null,
      initialSpeedMps: 0,
      startX: 0,
      startZ: 0,
      refHeading: 0,
      anyCollision: false,
      rearCollision: false,
      frontCollision: false,
      rescuesCompleted: 0,
    };
    coPilotWorldStates.set(world, st);
  }
  return st;
}

/**
 * Realistic human-reaction trailing vehicle controller (0.55 s perception-reaction delay
 * followed by 6.8 m/s^2 emergency braking) for high-speed highway encounter vehicles in World.
 */
export function getHighwayFollowerCommand(world, actor) {
  const followerMap = highwayFollowerStates.get(world);
  if (!followerMap) return null;
  const fState = followerMap.get(actor);
  if (!fState) return null;

  if (fState.role === "lead" || fState.role === "flank") {
    return {
      steer: 0,
      targetSpeed: fState.cruiseSpeedMps,
      chaosPipeline: "direct",
      reason: "highway-flow",
      blockedBy: null,
    };
  }

  // Fast trailing highway vehicle behind player
  const player = world.player;
  const refSin = Math.sin(fState.roadHeading);
  const refCos = Math.cos(fState.roadHeading);
  const dx = player.x - actor.x;
  const dz = player.z - actor.z;
  const fwdSep = dx * refSin + dz * refCos - ((player.length ?? 4.2) + (actor.length ?? 4.4)) * 0.5;
  const latSep = Math.abs(dx * refCos - dz * refSin);
  const inSameLane = latSep <= ((player.width ?? 1.9) + (actor.width ?? 1.9)) * 0.5 + 0.35 && fwdSep > -1.2;

  const playerPrevSpd = player.previous?.speed ?? player.speed ?? 0;
  const playerAccel = ((player.speed ?? 0) - playerPrevSpd) / STEP;
  const relClose = (actor.speed ?? 0) - Math.max(0, player.speed ?? 0);
  const ttc = relClose > 0.2 ? Math.max(0, fwdSep) / relClose : 99;

  if (inSameLane && (playerAccel < -2.0 || ttc < 1.85 || fwdSep < 7.5)) {
    fState.alertTimerS += STEP;
  }

  if (inSameLane && fState.alertTimerS >= 0.55) {
    return {
      steer: 0,
      targetSpeed: 0,
      decelerationMps2: 6.8,
      chaosPipeline: "direct",
      reason: "highway-follower-brake",
      blockedBy: player.id,
    };
  }

  return {
    steer: 0,
    targetSpeed: fState.cruiseSpeedMps,
    chaosPipeline: "direct",
    reason: "highway-fast-cruise",
    blockedBy: null,
  };
}

export function recordHighwayFollowerGuardImpact(world, actor, guard, preStepSpeed = 0) {
  if (!world || !guard || guard.safe) return;
  const followerMap = highwayFollowerStates.get(world);
  if (!followerMap || !followerMap.has(actor)) return;
  if (guard.actor === world.player?.id) {
    const closingMps = Math.max(0, preStepSpeed - Math.max(0, world.player?.speed ?? 0));
    if (closingMps >= 1.5 || preStepSpeed >= 4.0) {
      const st = getOrCreateCoPilotState(world);
      st.anyCollision = true;
      st.rearCollision = true;
    }
  }
}

function checkNearbyCollisionWithPlayer(world, state) {
  const p = world.player;
  const pw = (p.width ?? 1.9) * 0.5;
  const pl = (p.length ?? 4.3) * 0.5;
  const ps = Math.sin(p.heading ?? 0);
  const pc = Math.cos(p.heading ?? 0);

  for (let i = 0; i < world.actors.length; i++) {
    const a = world.actors[i];
    if (!a || a === p || a.type === "pedestrian") continue;
    const dx = a.x - p.x;
    const dz = a.z - p.z;
    if (Math.abs(dx) > 9 || Math.abs(dz) > 9) continue;
    const localRight = dx * pc - dz * ps;
    const localFwd = dx * ps + dz * pc;
    const aw = (a.width ?? 1.9) * 0.5;
    const al = (a.length ?? 4.3) * 0.5;
    if (Math.abs(localRight) < pw + aw - 0.08 && Math.abs(localFwd) < pl + al - 0.08) {
      state.anyCollision = true;
      if (localFwd < -0.5) state.rearCollision = true;
      else state.frontCollision = true;
    }
  }
  const contactId = p.vehicle?.contact?.hitId ?? null;
  if (contactId) {
    const hitActor = world.actors.find((x) => x.id === contactId);
    state.anyCollision = true;
    if (hitActor) {
      const relFwd =
        (hitActor.x - p.x) * Math.sin(p.heading ?? 0) +
        (hitActor.z - p.z) * Math.cos(p.heading ?? 0);
      if (relFwd < -0.5) state.rearCollision = true;
      else state.frontCollision = true;
    }
  }
}

function beginSequentialRescuePlan(world, player, state, recognized) {
  const ensemble = getSharedSequentialDecisionEnsemble();
  const trace = evaluateDecisionCounterfactuals(world, {
    scanner: state.scanner,
    recognized,
    horizonTicks: TOTAL_PLAN_TICKS,
    policyFn: (rec) => ensemble.predict(rec),
  });

  // Certified learned selection: use model's predicted 3-step sequence when legal
  // (upgrading soft graze to full lane-change escape when highway rear threat is active and legal),
  // otherwise shield via counterfactual legal Oracle sequence.
  const sel = trace.modelSelection;
  let chosenSeq =
    sel && sel.legal
      ? sel.sequence
      : trace.oracleDecision.sequence;
  if (recognized?.hazards?.forbidHardBrake) {
    const structuredMultiStage = trace.candidates
      .filter(
        (c) =>
          c.legal &&
          Math.abs(TACTICAL_DECISION_CATALOG[c.index]?.lateralTargetM ?? 0) >= 3.0 &&
          c.sequence[1] !== 0 &&
          c.sequence[2] === 4,
      )
      .sort((a, b) => b.totalScore - a.totalScore)[0];
    if (structuredMultiStage) {
      chosenSeq = structuredMultiStage.sequence;
    } else {
      const fullLaneAlt = trace.candidates
        .filter((c) => c.legal && Math.abs(TACTICAL_DECISION_CATALOG[c.index]?.lateralTargetM ?? 0) >= 3.0)
        .sort((a, b) => b.totalScore - a.totalScore)[0];
      if (fullLaneAlt) chosenSeq = fullLaneAlt.sequence;
    }
  }

  const decision = TACTICAL_DECISION_CATALOG[chosenSeq[0]];
  const phase2 = FOLLOWUP_PHASE_CATALOG[chosenSeq[1]];
  const phase3 = FOLLOWUP_PHASE_CATALOG[chosenSeq[2]];

  const dims = playerVehicleDimensions(player);
  const isMicrobus = player.vehicleModel === KING_LONG_MICROBUS_ID;
  const baseMaxSpeed = Math.max(
    player.maxSpeed ?? 0,
    (player.speed ?? 0) * 1.06,
    isMicrobus ? 20.0 : 23.0,
  );
  const baseSpec = player.spec ?? {};
  const maxSteerRad = Math.max(0.25, baseSpec.maxSteer ?? 0.56);
  const refHeading = clamp(
    (player.heading ?? 0) - (recognized.road.headingErrorRad ?? 0),
    -Math.PI,
    Math.PI,
  );

  state.active = true;
  state.hasLaunched = true;
  state.startTick = world.tick;
  state.elapsedTicks = 0;
  state.stageIndex = 0;
  state.visitedStages = [0];
  state.sequence = [...chosenSeq];
  state.decision = decision;
  state.phase2 = phase2;
  state.phase3 = phase3;
  state.specialistId = sel?.specialistId ?? "cruise-cutin";
  state.initialSpeedMps = player.speed ?? 0;
  state.startX = player.x ?? 0;
  state.startZ = player.z ?? 0;
  state.refHeading = refHeading;
  state.ctx = {
    startX: player.x ?? 0,
    startZ: player.z ?? 0,
    referenceHeading: refHeading,
    normSteer: clamp((player.steer ?? 0) / maxSteerRad, -1, 1),
    initialSpeedMps: player.speed ?? 0,
    forbidHardBrake: Boolean(recognized?.hazards?.forbidHardBrake),
    leftCurbMarginM: recognized?.road?.steerLeftMarginM ?? 4.5,
    rightCurbMarginM: recognized?.road?.steerRightMarginM ?? 4.5,
    nitroCharge: recognized?.ego?.nitroCharge ?? 0,
    baseMaxSpeed,
    baseSpec,
    nitroSpec: baseSpec,
    widthM: dims.widthM ?? 1.85,
  };

  if (world.metrics && Number.isFinite(world.metrics.interventions)) {
    world.metrics.interventions += 1;
  }
}

/**
 * Live per-tick Shared-Control Decision Co-Pilot for Metro City manual driving.
 * Non-intrusive during safe driving; commits to a 3-stage sequential rescue
 * [Stage 1 Escape -> Stage 2 Stabilize Lane -> Stage 3 Safe Slowdown] when a fatal
 * human highway weave or rear-impact dilemma is detected via legal ego sensors.
 */
export function stepSequentialDecisionCoPilot(world, player, command) {
  const state = getOrCreateCoPilotState(world);
  checkNearbyCollisionWithPlayer(world, state);

  // Paired negative-control mode: conventional sensor AEB reflex (slams brakes straight ahead)
  if (state.mode === "aeb-reflex" && state.active) {
    state.elapsedTicks += 1;
    const maxBrake = player.spec?.braking ?? VEHICLE.braking ?? 9.2;
    return {
      ...command,
      steer: 0,
      targetSpeed: 0,
      decelerationMps2: maxBrake,
      reason: "conventional-aeb-stop",
      blockedBy: "weave-front-blocker",
    };
  }

  if (!state.active) {
    if ((player.speed ?? 0) < 12.0) return command;
    if (Math.abs(world.tick - state.lastScanTick) >= PURSUIT_SCAN_TICKS || !state.lastRecognized) {
      state.scanner.sample(world);
      state.lastScanTick = world.tick;
      state.lastRecognized = recognizeWorldEnvironment(world, state.scanner);
    }
    const rec = state.lastRecognized;
    const haz = rec?.hazards;
    const triggerHighwayDilemma =
      Boolean(haz?.forbidHardBrake) &&
      (Boolean(haz?.centerBlocked) || Boolean(haz?.driverWeaveConflict) || Boolean(haz?.cutInThreat));
    const triggerImminentWeaveCrash =
      (player.speed ?? 0) >= 15.0 &&
      Boolean(haz?.driverWeaveConflict) &&
      (haz?.driverProjectedTtcS ?? 9) <= 1.35 &&
      Boolean(haz?.hasLateralEscape);

    if (triggerHighwayDilemma || triggerImminentWeaveCrash) {
      beginSequentialRescuePlan(world, player, state, rec);
    } else {
      return command;
    }
  }

  // Execute active 3-stage sequential plan
  const stageIdx =
    state.elapsedTicks < STAGE_TICKS
      ? 0
      : state.elapsedTicks < STAGE_TICKS * 2
        ? 1
        : 2;
  state.stageIndex = stageIdx;
  if (!state.visitedStages.includes(stageIdx)) {
    state.visitedStages.push(stageIdx);
  }

  const activePhaseId =
    stageIdx === 0
      ? "STAGE1_PRIMARY"
      : stageIdx === 1
        ? state.phase2.id
        : state.phase3.id;

  const probeProxy = {
    x: player.x,
    z: player.z,
    heading: player.heading,
    speed: player.speed,
    maxSpeed: state.ctx.baseMaxSpeed,
    spec: player.spec,
  };
  const seqCmd = computeSequentialStageCommand(
    state.decision,
    activePhaseId,
    stageIdx,
    probeProxy,
    state.ctx,
    state.elapsedTicks,
  );

  state.elapsedTicks += 1;
  if (state.elapsedTicks >= TOTAL_PLAN_TICKS) {
    state.active = false;
    state.rescuesCompleted += 1;
    // Clear stale pre-rescue weave input so the vehicle remains calmly stabilized in the safe lane until fresh driver input
    const calmHoldSpeed =
      state.phase3?.id === "PHASE_SAFE_DEESCALATE"
        ? clamp((state.initialSpeedMps ?? 16) * 0.52, 7.5, 11.0)
        : Math.min(player.speed ?? 12, 13.5);
    world.input = {
      targetSpeed: calmHoldSpeed,
      steer: 0,
    };
  }

  const reasonByStage = [
    "copilot-stage1-evade",
    "copilot-stage2-stabilize",
    "copilot-stage3-deescalate",
  ];

  return {
    ...command,
    steer: seqCmd.steer,
    targetSpeed: seqCmd.targetSpeed,
    maxSpeed: Math.max(player.maxSpeed ?? 14.4, seqCmd.targetSpeed),
    ...(seqCmd.decelerationMps2 !== undefined ? { decelerationMps2: seqCmd.decelerationMps2 } : {}),
    reason: reasonByStage[stageIdx],
    blockedBy: null,
  };
}

export function getSequentialCoPilotDiagnostics(world) {
  if (!world || !world.player) return null;
  const st = getOrCreateCoPilotState(world);
  const p = world.player;
  const refSin = Math.sin(st.refHeading);
  const refCos = Math.cos(st.refHeading);
  const dx = (p.x ?? 0) - st.startX;
  const dz = (p.z ?? 0) - st.startZ;
  const lateralShiftM = st.hasLaunched ? dx * refCos - dz * refSin : 0;
  const forwardProgressM = st.hasLaunched ? dx * refSin + dz * refCos : 0;
  const headingErrorRad = st.hasLaunched ? angleDelta(p.heading ?? 0, st.refHeading) : 0;
  const roads = world.district?.drivingRoads ?? world.drivingRoads ?? [];
  const onRoad = roads.length > 0 ? bodyOnRoad(p, roads, 0.05) : true;

  return {
    active: st.active,
    mode: st.mode,
    stageIndex: st.stageIndex,
    visitedStages: [...st.visitedStages],
    sequence: st.sequence ? [...st.sequence] : null,
    stageLabels: st.decision
      ? [st.decision.label, st.phase2?.label ?? "Hold", st.phase3?.label ?? "Hold"]
      : null,
    specialistId: st.specialistId,
    initialSpeedMps: Number(st.initialSpeedMps.toFixed(2)),
    speedMps: Number((p.speed ?? 0).toFixed(2)),
    lateralShiftM: Number(lateralShiftM.toFixed(2)),
    forwardProgressM: Number(forwardProgressM.toFixed(2)),
    headingErrorRad: Number(headingErrorRad.toFixed(3)),
    onRoad,
    anyCollision: st.anyCollision,
    rearCollision: st.rearCollision,
    frontCollision: st.frontCollision,
    rescuesCompleted: st.rescuesCompleted,
    ambientTrafficCount: world.actors.filter((a) => a !== p && a.type === "vehicle").length,
    ambientPedestrianCount: world.actors.filter((a) => a.type === "pedestrian").length,
  };
}

/**
 * Stages a live high-speed Warraq Highway Weave Dilemma directly on a wide Grand Metro City avenue
 * while preserving 100% of the live City map, vehicle count, and pedestrian population.
 */
export function stageLiveHighwayWeaveDilemma(world, options = {}) {
  if (!world || !world.player) return { ok: false, reason: "missing-world" };
  const roads = world.district?.drivingRoads ?? world.drivingRoads ?? [];
  // Pick a wide straight z-axis or x-axis Metro boulevard (>= 13m wide, >= 200m span) and find a static-clear stretch
  const candidateRoads = roads
    .filter((r) => r && (r.axis === "z" || r.axis === "x") && !r.parkingBay && !r.supportApron && (r.width ?? 12) >= 13 && (r.max ?? 0) - (r.min ?? 0) >= 200)
    .sort((a, b) => (b.width ?? 0) * 20 + ((b.max ?? 0) - (b.min ?? 0)) - ((a.width ?? 0) * 20 + ((a.max ?? 0) - (a.min ?? 0))));
  if (!candidateRoads.length) return { ok: false, reason: "no-wide-avenue" };

  const statics = Array.isArray(world.statics) ? world.statics : [];
  let bestRoad = candidateRoads[0];
  let alongMid = ((bestRoad.min ?? -200) + (bestRoad.max ?? 200)) * 0.5;
  let foundCleanStretch = false;
  const nearScratch = [];

  for (let rIdx = 0; rIdx < candidateRoads.length && !foundCleanStretch; rIdx++) {
    const r = candidateRoads[rIdx];
    const halfW = (r.width ?? 14) * 0.5 + 0.6;
    for (let s = (r.min ?? -300) + 70; s <= (r.max ?? 300) - 120; s += 24) {
      const cx = r.axis === "z" ? r.fixed : s;
      const cz = r.axis === "z" ? s : r.fixed;
      const localStatics =
        world.staticIndex && typeof world.staticIndex.nearFootprintsInto === "function"
          ? world.staticIndex.nearFootprintsInto({ x: cx, z: cz }, 78, nearScratch)
          : statics;
      const blockedByStatic = localStatics.some((st) => {
        if (!st) return false;
        const alongDist = r.axis === "z" ? st.z - cz : st.x - cx;
        const latDist = Math.abs(r.axis === "z" ? st.x - cx : st.z - cz);
        const latHalf = Math.max(st.width ?? 1.8, st.length ?? 1.8) * 0.5;
        return alongDist > -22 && alongDist < 75 && latDist - latHalf < halfW;
      });
      if (!blockedByStatic) {
        bestRoad = r;
        alongMid = s;
        foundCleanStretch = true;
        break;
      }
    }
  }
  const roadHeading = bestRoad.axis === "z" ? 0 : Math.PI * 0.5;
  const refSin = Math.sin(roadHeading);
  const refCos = Math.cos(roadHeading);
  // Right unit vector in world coords: (refCos, -refSin)
  const rightUx = refCos;
  const rightUz = -refSin;

  const baseCenterX = bestRoad.axis === "z" ? bestRoad.fixed : alongMid;
  const baseCenterZ = bestRoad.axis === "z" ? alongMid : bestRoad.fixed;

  const poseAt = (fwdM, rightM) => ({
    x: baseCenterX + refSin * fwdM + rightUx * rightM,
    z: baseCenterZ + refCos * fwdM + rightUz * rightM,
  });

  // Clear nearby ambient vehicles gently out of the 55m staging pocket onto far avenue segments so no pre-existing overlap occurs
  const vehicles = world.actors.filter((a) => a !== world.player && a.type === "vehicle");
  const peds = world.actors.filter((a) => a.type === "pedestrian");
  for (let i = 0; i < vehicles.length; i++) {
    const v = vehicles[i];
    if (Math.hypot(v.x - baseCenterX, v.z - baseCenterZ) < 62) {
      const safeShift = poseAt(95 + i * 9, -3.2);
      v.x = safeShift.x;
      v.z = safeShift.z;
    }
  }
  for (let i = 0; i < peds.length; i++) {
    const ped = peds[i];
    if (Math.hypot(ped.x - baseCenterX, ped.z - baseCenterZ) < 42) {
      const sidewalkShift = poseAt(55 + (i % 6) * 5, (bestRoad.width ?? 18) * 0.58);
      ped.x = sidewalkShift.x;
      ped.z = sidewalkShift.z;
    }
  }

  // Borrow 3 normal-sized ambient sedans (preserving exact world.actors length!) for lead blocker, wrong-side flank, and fast rear follower
  const sedanPool = vehicles.filter((v) => (v.length ?? 4.4) <= 4.85 && (v.width ?? 1.9) <= 2.08);
  const encounterCars = (sedanPool.length >= 3 ? sedanPool : vehicles).slice(0, 3);
  if (encounterCars.length < 3) return { ok: false, reason: "insufficient-traffic" };

  const player = world.player;
  const isMicrobus = player.vehicleModel === KING_LONG_MICROBUS_ID;
  const egoSpeed = isMicrobus ? 18.2 : 19.4;
  const openSide = -1; // Right side (-rightM) is wide open; human is weaving left (+rightM) into slower traffic!

  const egoPose = poseAt(0, 0.45); // Slightly left of center, weaving further left (+steer)
  player.x = egoPose.x;
  player.z = egoPose.z;
  player.heading = roadHeading + 0.045; // Weaving left into blocked lane!
  player.maxSpeed = Math.max(player.maxSpeed ?? 14.4, egoSpeed + 2.5);
  player.speed = egoSpeed;
  player.steer = 0.10;
  seedVehicleMotion(player);
  if (player.previous) {
    player.previous.x = player.x - refSin * egoSpeed * STEP;
    player.previous.z = player.z - refCos * egoSpeed * STEP;
    player.previous.heading = player.heading;
    player.previous.speed = egoSpeed;
  }
  if (player.vehicle?.contact) {
    player.vehicle.contact = null;
  }

  const leadCar = encounterCars[0];
  const flankCar = encounterCars[1];
  const rearCar = encounterCars[2];

  const leadSpd = 4.8;
  const leadDist = isMicrobus ? 27.5 : 26.0;
  const leadPose = poseAt(leadDist, 0.15);
  leadCar.x = leadPose.x;
  leadCar.z = leadPose.z;
  leadCar.heading = roadHeading;
  leadCar.speed = leadSpd;
  leadCar.spec = { ...(leadCar.spec ?? {}), contactResponse: "inelastic-slide-v1" };

  const flankPose = poseAt(13.5, 3.25); // Seals left side (+rightM) so right lane (-rightM) is the sole safe escape!
  flankCar.x = flankPose.x;
  flankCar.z = flankPose.z;
  flankCar.heading = roadHeading;
  flankCar.speed = leadSpd + 0.5;
  flankCar.spec = { ...(flankCar.spec ?? {}), contactResponse: "inelastic-slide-v1" };

  const followerSpd = egoSpeed + 4.8; // Fast highway follower closing behind -> AEB crashes, lateral evade clears!
  const rearPose = poseAt(-11.8, 0.45);
  rearCar.x = rearPose.x;
  rearCar.z = rearPose.z;
  rearCar.heading = roadHeading;
  rearCar.speed = followerSpd;
  rearCar.maxSpeed = Math.max(rearCar.maxSpeed ?? 22, followerSpd + 2);
  rearCar.spec = {
    ...(rearCar.spec ?? {}),
    acceleration: 7.5,
    braking: 7.2,
    contactResponse: "inelastic-slide-v1",
  };

  for (const c of encounterCars) {
    seedVehicleMotion(c);
    if (c.previous) {
      c.previous.x = c.x - refSin * c.speed * STEP;
      c.previous.z = c.z - refCos * c.speed * STEP;
      c.previous.heading = c.heading;
      c.previous.speed = c.speed;
    }
  }

  const fMap = new Map();
  fMap.set(leadCar, { role: "lead", roadHeading, cruiseSpeedMps: leadSpd, alertTimerS: 0 });
  fMap.set(flankCar, { role: "flank", roadHeading, cruiseSpeedMps: leadSpd + 0.5, alertTimerS: 0 });
  fMap.set(rearCar, { role: "follower", roadHeading, cruiseSpeedMps: followerSpd, alertTimerS: 0 });
  highwayFollowerStates.set(world, fMap);

  // Set manual left-weave input from human driver (clears any stale pursuit-style manualControlMap entry)
  const maxSteer = player.spec?.maxSteer ?? VEHICLE.maxSteer ?? 0.56;
  if (typeof world.command === "function") {
    world.command({ type: "drive", targetSpeed: egoSpeed + 1.5, steer: 0.34 * maxSteer }, false);
  } else {
    world.mode = "manual";
    world.input = {
      targetSpeed: egoSpeed + 1.5,
      steer: 0.34 * maxSteer,
    };
  }

  const st = getOrCreateCoPilotState(world);
  st.active = false;
  st.mode = options.mode === "aeb-reflex" ? "aeb-reflex" : "sequential-copilot";
  st.anyCollision = false;
  st.rearCollision = false;
  st.frontCollision = false;
  st.visitedStages = [];

  // Two-frame warmup on st.scanner (with fresh SpatialIndex) so velocity-fitted tracks measure closing rear & front speeds!
  const dtWarm = PURSUIT_SCAN_TICKS * STEP;
  const savedPos = [player, leadCar, flankCar, rearCar].map((a) => ({ a, x: a.x, z: a.z }));
  for (const item of savedPos) {
    item.a.x -= refSin * item.a.speed * dtWarm;
    item.a.z -= refCos * item.a.speed * dtWarm;
  }
  world.actorIndex = new SpatialIndex(world.actors);
  const preTick = world.tick;
  const postTick = preTick + PURSUIT_SCAN_TICKS;
  world.tick = preTick;
  st.scanner.sample(world);
  for (const item of savedPos) {
    item.a.x = item.x;
    item.a.z = item.z;
  }
  world.actorIndex = new SpatialIndex(world.actors);
  if (typeof world.updateSensors === "function") world.updateSensors(false);
  world.tick = postTick;
  st.scanner.sample(world);
  st.lastScanTick = world.tick;
  st.lastRecognized = recognizeWorldEnvironment(world, st.scanner);

  if (st.mode === "aeb-reflex") {
    st.active = true;
    st.hasLaunched = true;
    st.startTick = world.tick;
    st.elapsedTicks = 0;
    st.stageIndex = 0;
    st.visitedStages = [0];
    st.initialSpeedMps = egoSpeed;
    st.startX = player.x;
    st.startZ = player.z;
    st.refHeading = roadHeading;
  } else {
    beginSequentialRescuePlan(world, player, st, st.lastRecognized);
  }

  stagedEncounterSnapshots.set(world, { openSide, roadId: bestRoad.id });

  const advanceTicks = Number.isInteger(options.autoAdvanceTicks) ? options.autoAdvanceTicks : 0;
  for (let k = 0; k < advanceTicks; k++) {
    world.step();
  }

  const diag = getSequentialCoPilotDiagnostics(world);
  return {
    ok: true,
    roadId: bestRoad.id,
    coPilotActive: diag.active || diag.visitedStages.length > 0,
    ...diag,
  };
}

export function advanceStagedDilemma(world, ticks = 36) {
  if (!world) return null;
  const n = Math.max(1, Math.min(240, Math.round(ticks)));
  for (let k = 0; k < n; k++) {
    world.step();
  }
  const diag = getSequentialCoPilotDiagnostics(world);
  return {
    ok: true,
    coPilotActive: diag.active,
    ...diag,
  };
}

