import { isCrowdAheadPedestrian, nextWalk, pedestrianMotion } from "./pedestrian.js";
import { createPedestrianBody, setPedestrianMotionMode } from "./pedestrian-body.js";
import { safeSpeed } from "./traffic-control.js";
import {
  updateJunctions,
  junctionGroups,
  insideJunction,
} from "./junctions.js";
import {
  STEP,
  VERSION,
  VEHICLE,
  PEOPLE_MODELS,
  settings,
  districtOptions,
  clamp,
} from "./config.js";
import { Random } from "./random.js";
import {
  angleDelta,
  distance,
  bodyOnRoad,
  overlaps,
  pointOnRoad,
  sweepSafe,
} from "./geometry.js";
import {
  createRoadGraph,
  planNavigation,
  junctionPressure,
  LANE_OFFSET,
} from "./navigation.js";
import {
  integrateVehicle,
  followPath,
  markImmutablePath,
  resolveVehicleContact,
  copyVehicleMotion,
  clearVehicleMotion,
  vehicleProbeInto,
  createVehicleProbeScratch,
  vehicleVelocity,
} from "./vehicle.js";
import { createVehicleState, advanceVehicleState } from "./vehicle-state.js";
import {
  JETOUR_T2_ID,
  KING_LONG_MICROBUS,
  KING_LONG_MICROBUS_ID,
  LIVE_MANUAL_DRIVE_PROFILE,
  PLAYER_VEHICLE,
  SAFE_SPACE_PROFILE,
  playerVehicleDimensions,
} from "./vehicle-spec.js";
import { roadLayout } from "./roads.js";
import { cityFootprints } from "./scenery.js";
import { SpatialIndex, acquireWorldActorIndex, acquireWorldReservedIndex } from "./spatial-index.js";
import { CITY_PROP_PROFILE, registerCityProps, recordCityPropImpact } from "./city-props.js";
import { triggerScenario, updateScenarios } from "./scenarios.js";
import { parkingBays, planArrival } from "./arrival.js";
import { policySpeed, validatePolicy } from "../reinforcement/policy.js";
import { trafficQueueStats } from "./queue-metrics.js";
import { signalSpeedLimit } from "./signals.js";
import {
  LEGACY_VISUAL_TRACKER_VERSION, VISUAL_TRACKER_VERSION, VisualCrossingPredictor,
} from "../computer_vision/visual-prediction.js";
import { createVisionScenario, advanceVisionActor } from "../computer_vision/vision-scenarios.js";
import { createEgyptDistrict } from "./egypt-district.js";
import {
  createUnifiedCity,
  GRAND_CITY_DENSE_DEFAULTS,
  GRAND_CITY_POPULATION_DEFAULTS,
  GRAND_CITY_POPULATION_LIMITS,
  METRO_DENSE_CITY,
  METRO_POPULATION_LIMITS,
  RUSH_CITY_POPULATION_DEFAULTS,
  RUSH_CITY_POPULATION_LIMITS,
} from "./unified-city.js";
import { advanceCityEncounters, capCityEncounter, createCityEncounters } from "./city-encounters.js";
import { planDistrictRoute } from "./district-navigation.js";
import {
  createDistrictBehaviorState, initializeDistrictActor, nextDistrictWalk,
  createWalkTargetQuery, stepDistrictPedestrian, updateDistrictTraffic, districtTrafficCommand,
  districtBehaviorDiagnostics, isPackPursuit, planDistrictTrafficTrip, usesRushPace,
} from "./district-behavior.js";
import { createDistrictCase, advanceDistrictCase } from "./district-scenarios.js";
import { createPursuitState, populatePursuit, stepPursuit, pursuitSnapshot,
  beginStreetPursuit, endStreetPursuit, startPackDrill, stepPackReview,
  recordActorVisualCrash, spawnCrowdAhead, getCrowdAheadCount, syncPursuitStatus } from "./pursuit-world.js";
import {
  beginStreetChaos, continueStreetChaosTruck, endStreetChaos, setStreetChaosDriver, stepStreetChaos, streetChaosActorNeedsCommand,
  streetChaosSnapshot, streetChaosTrafficCommand, triggerStreetChaosEvent,
} from "./street-chaos.js";
import { METRO_CRAZY_ASSAULT, crazyPedestrianMotion, crazyTrafficResumeDue, crazyVehicleCommand } from "./metro-crazy.js";
import { stepCrazyParkingReturns } from "./crazy-fleet-parking.js";
import { defensiveAutoCommand } from "./defensive-driver.js";
import { CITY_CRUISE_STRATEGY } from "./driver/strategies.js";
import { stepUnifiedDriver } from "./driver/unified-driver.js";
import {
  SEQUENTIAL_COPILOT_PROFILE,
  getHighwayFollowerCommand,
  recordHighwayFollowerGuardImpact,
  stepSequentialDecisionCoPilot,
} from "../reinforcement/sequential-copilot.js";
import { getActiveEmergencyScenarioRun, stepEmergencyScenarioActors } from "./emergency-scenario-library.js";
import {
  EMERGENCY_INTELLIGENCE_VERSION,
  getLiveEmergencySession,
  stepLiveWorldEmergencySession,
} from "../reinforcement/emergency-live-session.js";
import {
  METRO_CITY_CURBS,
  acceptCurbPose,
  isPoseSupportedWithCurbs,
  markManualCurbPose,
  surveyMetroCurb,
  sweepSafeWithCurbs,
} from "./pako-curb.js";
import {
  WHEEL_SCRUB_MODE,
  computeWheelWorldPositions,
  computeCurbWheelScrub,
  consumeActorPendingLongDv,
  getActorImpactReaction,
  recordActorImpactReaction,
  stepActorImpactReaction,
} from "./wheel-interaction-physics.js";
import {
  createCityTerrain, sampleCitySurface, sampleVehicleGround, sampleVehicleSurface, terrainElevationAt,
} from "./city-surfaces.js";
import { CITY_FLYOVER_PROFILE, FLYOVER_WALL, flyoverWalls } from "./city-flyover.js";
import { canEndSurvival, isCityHunt, isSurvival, survivalGhostPair } from "./pursuit-survival.js";
import { createPackLearner, starterPackPolicy, validatePackPolicy } from "../reinforcement/pack-driving.js";
import {
  PURSUIT_STOP,
  buildNitroBoostPose,
  isNitroEngaged,
  nitroBoostLimits,
  pursuitCommand,
  setActorSpeedControlInfo,
  stepNitroTank,
  validatePursuitAction,
} from "./pursuit-controls.js";
import {
  patrolSpeedScaleFactor,
  setGtaSpeedControlMeta,
  syncGtaPursuitSpeedControl,
} from "./pursuit-gta.js";
import {
  observePursuit, selectPursuitRoute, selectStreetPursuitRoute,
  createArcadeLearner, decidePursuit, validatePursuitPolicy, PURSUIT_DECISION_TICKS,
} from "./pursuit-policy.js";
import {
  createDistrictSpeedState, decideDistrictVisualSpeed, mappedDistrictSpeed,
  composeDistrictSpeed, attributeDistrictApplied,
} from "../computer_vision/visual-speed-policy.js";
import {
  measureVehicleSensors,
  RangeSignalProcessor,
} from "../signal_processing/range-sensors.js";

export const LAB_ROADS = [
  ...[-20, 20].map((fixed) => ({
    axis: "z",
    fixed,
    min: -40,
    max: 40,
    width: 10,
  })),
  ...[-40, 0, 40].map((fixed) => ({
    axis: "x",
    fixed,
    min: -20,
    max: 20,
    width: 10,
  })),
];
const vehicleStart = { x: 20 - LANE_OFFSET, z: -25, heading: 0 };
export const VEHICLE_TEST_BARRIER = Object.freeze({
  id: "vehicle-impact-barrier",
  type: "static",
  kind: "barrier",
  x: vehicleStart.x,
  z: -8.6,
  heading: 0,
  width: 3.6,
  length: 0.8,
  height: 0.9,
});
const carKinds = ["sedan", "taxi", "suv", "van", "tuktuk", "tuktuk"];
const CITY_INTEGRITY_V1 = "city-integrity-v1";
const pose = (road, along, side = 1, offset = LANE_OFFSET) =>
  road.axis === "z"
    ? {
        x: road.fixed - side * offset,
        z: along,
        heading: side === 1 ? 0 : Math.PI,
      }
    : {
        x: along,
        z: road.fixed + side * offset,
        heading: side === 1 ? Math.PI / 2 : -Math.PI / 2,
      };
const copyPose = (a) => ({
  id: a.id,
  type: a.type,
  kind: a.kind,
  vehicleKind: a.vehicleKind,
  spec: a.spec,
  x: a.x,
  z: a.z,
  heading: a.heading,
  speed: a.speed,
  length: a.length,
  width: a.width,
  radius: a.radius,
  ...(a.spec?.cityIntegrity === CITY_INTEGRITY_V1 ? {
    steer: a.steer, vehicleModel: a.vehicleModel, giantScale: a.giantScale,
  } : {}),
  ...(a.ground ? { ground: a.ground, y: a.y ?? 0 } : {}),
});
const stepPreviousPoses = new WeakSet();
const legacyStepPoses = new WeakMap();

function copyStepPoseInto(a, out) {
  out.id = a.id;
  out.type = a.type;
  out.kind = a.kind;
  out.vehicleKind = a.vehicleKind;
  out.spec = a.spec;
  out.x = a.x;
  out.z = a.z;
  out.heading = a.heading;
  out.speed = a.speed;
  out.length = a.length;
  out.width = a.width;
  out.radius = a.radius;
  if (a.spec?.cityIntegrity === CITY_INTEGRITY_V1) {
    out.steer = a.steer;
    out.vehicleModel = a.vehicleModel;
    out.giantScale = a.giantScale;
  } else if (Object.hasOwn(out, "steer")) {
    delete out.steer;
    delete out.vehicleModel;
    delete out.giantScale;
  }
  if (a.ground) {
    out.ground = a.ground;
    out.y = a.y ?? 0;
  } else if (Object.hasOwn(out, "ground")) {
    delete out.ground;
    delete out.y;
  }
  return out;
}

function saveStepPreviousPose(actor) {
  if (stepPreviousPoses.has(actor.previous)) {
    copyStepPoseInto(actor, actor.previous);
  } else {
    actor.previous = copyPose(actor);
    stepPreviousPoses.add(actor.previous);
  }
}

function freezePath(path) {
  if (Array.isArray(path) && !Object.isFrozen(path)) {
    markImmutablePath(path);
  }
}

const manualControlMap = new WeakMap();
const driveNitroMap = new WeakMap();
const pinnedActors = new WeakMap();
const vehicleSpeedControlMap = new WeakMap();
const actorBaseMaxSpeedMap = new WeakMap();
const actorBaseSpecMap = new WeakMap();
const actorTerrainMap = new WeakMap();
const distantStaticClearCache = new WeakMap();
const distantWorldVehicleCmdCache = new WeakMap();
const distantPedClearUntilMap = new WeakMap();
const vehicleSingleRoadCache = new WeakMap();
const worldRoadGridCache = new WeakMap();
const worldMovedPosePool = new WeakMap();
const worldWalkTargetPool = new WeakMap();
const _emptyArray = Object.freeze([]);
const _reservedNearScratch = [];
const _contactStaticsScratch = [], _guardNearbyScratch = [], _nonTouchingScratch = [];
const _safetyActorsScratch = [], _safetyPedsScratch = [], _safetyStaticsScratch = [];
const assaultProbe = createVehicleProbeScratch();
const assaultSlow = { steer: 0, targetSpeed: 0, decelerationMps2: 0 };
const assaultTrial = { steer: 0, targetSpeed: 0 };
const assaultPedProbe = { type: "pedestrian", radius: 0.34, x: 0, z: 0 };
const assaultFractions = [0, 0.5, 1];
const _staticClearProbe = { type: "pedestrian", x: 0, z: 0, radius: 0 };
const _pedStartProbe = { type: "pedestrian", x: 0, z: 0, radius: 0 };
const _pedEndProbe = { type: "pedestrian", x: 0, z: 0, radius: 0 };
const _pedGuardDraft = {
  id: undefined, type: "pedestrian", radius: undefined, width: undefined, length: undefined,
  x: 0, z: 0, heading: 0, speed: 0, turnRateRadS: 0, steer: undefined,
};
const coarsePursuitPedPoses = new WeakMap();
const previewWorldPoses = new WeakMap();
const worldGuardClear = Object.freeze({ safe: true });

function coarsePursuitPedPose(actor, resting, x, z, heading, speed, accel, turn) {
  let poses = coarsePursuitPedPoses.get(actor);
  if (!poses) coarsePursuitPedPoses.set(actor, poses = {
    moving: { id: null, type: "pedestrian", kind: null, x: 0, z: 0, heading: 0, speed: 0, radius: 0,
      accelerationMps2: 0, turnRateRadS: 0 },
    resting: { id: null, type: "pedestrian", kind: null, x: 0, z: 0, heading: 0, speed: 0, radius: 0,
      pause: 0, accelerationMps2: 0, turnRateRadS: 0 },
  });
  const next = resting ? poses.resting : poses.moving;
  next.id = actor.id;
  next.type = actor.type;
  next.kind = actor.kind;
  next.x = x; next.z = z; next.heading = heading; next.speed = speed;
  next.radius = actor.radius;
  next.accelerationMps2 = accel;
  next.turnRateRadS = turn;
  // Contact and commit can extend these drafts. Restore the original key presence.
  if (Object.hasOwn(next, "reason")) delete next.reason;
  if (Object.hasOwn(next, "blockedBy")) delete next.blockedBy;
  if (Object.hasOwn(next, "motionTimeS")) delete next.motionTimeS;
  if (resting) next.pause = (actor.pause ?? 0) > 0 ? Math.max(0, actor.pause - STEP) : 0;
  return next;
}

function seedPreviewWorldPose(source, actor = source) {
  let draft = previewWorldPoses.get(actor);
  if (!draft) previewWorldPoses.set(actor, draft = { ...source });
  else {
    for (const key in draft) if (!Object.hasOwn(source, key)) delete draft[key];
    for (const key in source) if (Object.hasOwn(source, key)) draft[key] = source[key];
    clearVehicleMotion(draft);
  }
  return draft;
}

const _shovedPose = {
  id: undefined, type: undefined, kind: undefined, vehicleKind: undefined,
  x: 0, z: 0, heading: 0, length: 0, width: 0, radius: undefined,
  steer: undefined, spec: undefined, vehicleModel: undefined, giantScale: undefined,
};

function collisionPoseInto(pose) {
  const out = _shovedPose;
  out.id = pose.id;
  out.type = pose.type;
  out.kind = pose.kind;
  out.vehicleKind = pose.vehicleKind;
  out.length = pose.length;
  out.width = pose.width;
  out.radius = pose.radius;
  out.steer = pose.steer;
  out.spec = pose.spec;
  out.vehicleModel = pose.vehicleModel;
  out.giantScale = pose.giantScale;
  out.x = pose.x;
  out.z = pose.z;
  out.heading = pose.heading;
  return out;
}
const _stoppedVehiclesScratch = [];
const _stepNearbyScratch = [];
function limitStepNearby(count) {
  if (count === 0) return _emptyArray;
  _stepNearbyScratch.length = count;
  return _stepNearbyScratch;
}

const _walkTargetNearScratch = [];
const _stepCtx = {
  nowS: 0,
  cityIntegrity: false,
  singleRoadMargin: 0,
  ownMotion: null,
  chaosOn: false,
  metroV5: false,
  ambientMetroV5: false,
  playerStartX: 0,
  playerStartZ: 0,
  targetBlocker: undefined,
  reserved: null,
  movedPosePool: null,
  movedPoseIdx: 0,
};

function queryPooledWalkTargetBlocker(world, actors, target) {
  let state = worldWalkTargetPool.get(world);
  if (!state) {
    state = { tick: -1, entries: [], pool: [], maxRadius: 0, index: new SpatialIndex([], 12) };
    worldWalkTargetPool.set(world, state);
  }
  if (state.tick !== world.tick) {
    state.tick = world.tick;
    const entries = state.entries;
    const objPool = state.pool;
    entries.length = 0;
    let maxRadius = 0;
    let count = 0;
    for (let order = 0, len = actors.length; order < len; order++) {
      const actor = actors[order];
      if (actor.type !== "vehicle" || !(Math.abs(actor.speed) < 0.8)) continue;
      const r = Math.hypot(actor.length, actor.width) * 0.5;
      if (r > maxRadius) maxRadius = r;
      let item = objPool[count];
      if (!item) {
        item = { x: 0, z: 0, actor: null, order: 0 };
        objPool.push(item);
      }
      item.x = actor.x;
      item.z = actor.z;
      item.actor = actor;
      item.order = order;
      entries.push(item);
      count++;
    }
    state.maxRadius = maxRadius;
    state.index.rebuild(entries, { trackSnapshot: false });
  }
  const reach = target.radius + state.maxRadius + 0.12;
  if (!Number.isFinite(reach) || !Number.isFinite(target.x) || !Number.isFinite(target.z)) {
    for (let i = 0; i < actors.length; i++) {
      const a = actors[i];
      if (a.type === "vehicle" && Math.abs(a.speed) < 0.8 && overlaps(target, a, 0.12)) return a;
    }
    return undefined;
  }
  const cands = state.index.nearInto(target, reach, _walkTargetNearScratch);
  let first = undefined;
  for (let i = 0, len = cands.length; i < len; i++) {
    const cand = cands[i];
    if ((!first || cand.order < first.order) && overlaps(target, cand.actor, 0.12)) {
      first = cand;
    }
  }
  return first?.actor;
}
const _ambientVehicleNextScratch = Object.assign(createVehicleProbeScratch(), {
  id: "", kind: undefined, vehicleKind: undefined, giantScale: undefined,
  reason: undefined, blockedBy: null, districtSources: undefined,
});

function acquireMovedPose(pool, index) {
  if (index < pool.length) return pool[index];
  const obj = {
    id: "",
    type: "",
    kind: undefined,
    vehicleKind: undefined,
    spec: null,
    x: 0,
    z: 0,
    heading: 0,
    speed: 0,
    length: undefined,
    width: undefined,
    radius: undefined,
    steer: undefined,
    vehicleModel: undefined,
    giantScale: undefined,
  };
  pool.push(obj);
  return obj;
}

function seedAmbientVehicleScratch(actor) {
  const dst = _ambientVehicleNextScratch;
  dst.id = actor.id;
  dst.type = actor.type;
  dst.kind = actor.kind;
  dst.vehicleKind = actor.vehicleKind;
  dst.spec = actor.spec;
  dst.x = actor.x;
  dst.z = actor.z;
  dst.heading = actor.heading;
  dst.speed = actor.speed;
  dst.steer = actor.steer;
  dst.maxSpeed = actor.maxSpeed;
  dst.length = actor.length;
  dst.width = actor.width;
  dst.radius = actor.radius;
  dst.vehicleModel = actor.vehicleModel;
  dst.giantScale = actor.giantScale;
  dst.arcadeSlip = actor.arcadeSlip;
  dst.realisticDynamics = actor.realisticDynamics;
  dst.wheelInteractionPhysics = actor.wheelInteractionPhysics;
  dst.chaseSlipRad = actor.chaseSlipRad;
  dst.reason = actor.reason;
  dst.blockedBy = actor.blockedBy;
  dst.districtSources = actor.districtSources;
  return dst;
}

export function setPinnedActorId(world, actorId) {
  if (!world || typeof world !== "object") return null;
  const normalized = typeof actorId === "string" && actorId.length > 0 ? actorId : null;
  if (normalized) pinnedActors.set(world, normalized);
  else pinnedActors.delete(world);
  return normalized;
}

export function getPinnedActorId(world) {
  return world && typeof world === "object" ? pinnedActors.get(world) ?? null : null;
}

export function getActorTerrain(actor) {
  return actor && typeof actor === "object" ? actorTerrainMap.get(actor) ?? null : null;
}

const isPlayerVehicleModel = (model) => model === JETOUR_T2_ID || model === KING_LONG_MICROBUS_ID;

function manualDriveReason(actor, cmd) {
  const targetSpeed = Number(cmd?.targetSpeed) || 0;
  const speed = actor?.speed ?? 0;
  if (targetSpeed < -0.05 || (!cmd?.coasting && !cmd?.brakeHeld && speed < -0.05)) return "reversing";
  if (cmd?.coasting && Math.abs(speed) > 0.08) return "coasting";
  if (cmd?.brakeHeld && Math.abs(speed) > 0.05) return "braking";
  if (speed < -0.05) return "reversing";
  if (Math.abs(targetSpeed) > 0.05) return "driving";
  return "idle";
}

function cityPlayerSpec(config, model) {
  const integrity = config.cityIntegrity === CITY_INTEGRITY_V1 ? { cityIntegrity: config.cityIntegrity } : {};
  const isLiveManual = config.manualDriveProfile === LIVE_MANUAL_DRIVE_PROFILE;
  const liveManual = isLiveManual
    ? {
        manualDriveProfile: LIVE_MANUAL_DRIVE_PROFILE,
        liveManualReverseSpeed: model === KING_LONG_MICROBUS_ID ? 3.2 : 4.0,
        liveManualAcceleration: model === KING_LONG_MICROBUS_ID ? 3.8 : 4.2,
      }
    : {};
  if (model === KING_LONG_MICROBUS_ID) {
    const van = KING_LONG_MICROBUS;
    return {
      wheelbase: van.wheelbaseM, maxSteer: van.maxSteerRad, steerRate: van.steerRateRadS,
      acceleration: van.accelerationMps2,
      braking: van.brakingMps2, reverseSpeed: van.reverseSpeedMps,
      realisticDynamics: true, tireGripMps2: van.tireGripMps2,
      contactResponse: "inelastic-slide-v1", massKg: van.massKg,
      ...(config.interactionProfile === WHEEL_SCRUB_MODE ? { wheelInteractionPhysics: WHEEL_SCRUB_MODE } : {}),
      ...integrity,
      ...liveManual,
    };
  }
  return {
    wheelbase: PLAYER_VEHICLE.wheelbaseM,
    maxSteer: PLAYER_VEHICLE.maxSteerRad,
    ...(config.vehicleDynamics === "city-realism-v1" ? {
      realisticDynamics: true, tireGripMps2: 8,
      contactResponse: "inelastic-slide-v1", massKg: PLAYER_VEHICLE.massKg,
      ...(config.interactionProfile === WHEEL_SCRUB_MODE ? { wheelInteractionPhysics: WHEEL_SCRUB_MODE } : {}),
    } : {}),
    ...integrity,
    ...liveManual,
  };
}

function contactStatics(world, point, reach) {
  return world.config.cityIntegrity === CITY_INTEGRITY_V1
    ? world.staticIndex.nearFootprintsInto(point, reach, _contactStaticsScratch)
    : world.staticIndex.nearInto(point, 11, _contactStaticsScratch);
}

function cachedContactStatics(world, actor, key, radius, pad) {
  let entry = distantStaticClearCache.get(key);
  if (entry && entry.staticIndex === world.staticIndex &&
      !((actor.x - entry.x) ** 2 + (actor.z - entry.z) ** 2 > 1.44)) return entry;
  if (!entry) {
    entry = { staticIndex: null, x: 0, z: 0, statics: [] };
    distantStaticClearCache.set(key, entry);
  }
  const probe = _staticClearProbe;
  probe.x = actor.x;
  probe.z = actor.z;
  probe.radius = radius;
  const cand = contactStatics(world, actor, probe.radius + pad);
  const close = entry.statics;
  let count = 0;
  for (let i = 0; i < cand.length; i++) {
    if (overlaps(probe, cand[i], pad)) close[count++] = cand[i];
  }
  close.length = count;
  entry.staticIndex = world.staticIndex;
  entry.x = actor.x;
  entry.z = actor.z;
  return entry;
}

const surfacePriority = { asphalt: 0, cobble: 1, sand: 2, water: 3 };

function sampleWorldVehicleSurface(world, pose, out) {
  const { terrain } = world;
  const surface = sampleVehicleSurface(terrain, pose, out);
  if (world.config.cityIntegrity !== CITY_INTEGRITY_V1) return surface;
  const wheelSamples = surface.wheelSamples ??= {};
  let dominant = null;
  let waterDepthM = 0, sandDepthM = 0;
  let rollingDrag = 0, hydroDrag = 0, roughness = 0, frequency = 0;
  for (const [wheel, { x, z }] of Object.entries(computeWheelWorldPositions(pose))) {
    const sample = sampleCitySurface(terrain, x, z, pose.heading, wheelSamples[wheel] ??= {});
    if (!dominant || surfacePriority[sample.surfaceKind] > surfacePriority[dominant.surfaceKind])
      dominant = sample;
    waterDepthM = Math.max(waterDepthM, sample.waterDepthM);
    sandDepthM = Math.max(sandDepthM, sample.sandDepthM);
    rollingDrag += sample.rollingDragMps2;
    hydroDrag += sample.hydroDragCoeff;
    roughness += sample.roughnessAmp;
    frequency += sample.roughnessFreq;
  }
  const { frontLeft, frontRight, rearLeft, rearRight } = wheelSamples;
  const axleGrip = (left, right) => {
    const a = left.gripMultiplier, b = right.gripMultiplier;
    // Reserve part of the axle's grip for stability when its tyres disagree.
    return (a + b) / 2 - Math.abs(a - b) / 4;
  };
  return Object.assign(surface, {
    surfaceKind: dominant.surfaceKind,
    zoneId: dominant.zoneId,
    gripMultiplier: (axleGrip(frontLeft, frontRight) + axleGrip(rearLeft, rearRight)) / 2,
    waterDepthM,
    sandDepthM,
    rollingDragMps2: rollingDrag / 4,
    hydroDragCoeff: hydroDrag / 4,
    roughnessAmp: roughness / 4,
    roughnessFreq: frequency / 4,
  });
}

function localVehicleRoads(roads, body) {
  if (!Array.isArray(roads) || roads.length <= 16) return roads;
  let grid = worldRoadGridCache.get(roads);
  const CELL = 48;
  if (!grid || grid.len !== roads.length) {
    const map = new Map();
    for (let i = 0; i < roads.length; i++) {
      const r = roads[i];
      if (!r) continue;
      let minX, maxX, minZ, maxZ;
      const pad = (r.width ?? 14) * 0.5 + 10;
      if (r.axis === "z") {
        minX = r.fixed - pad;
        maxX = r.fixed + pad;
        minZ = r.min - pad;
        maxZ = r.max + pad;
      } else if (r.axis === "x") {
        minX = r.min - pad;
        maxX = r.max + pad;
        minZ = r.fixed - pad;
        maxZ = r.fixed + pad;
      } else if (r.axis === "diag") {
        const rx2 = r.x2 ?? r.x1 + r.ux * r.length;
        const rz2 = r.z2 ?? r.z1 + r.uz * r.length;
        minX = Math.min(r.x1, rx2) - pad;
        maxX = Math.max(r.x1, rx2) + pad;
        minZ = Math.min(r.z1, rz2) - pad;
        maxZ = Math.max(r.z1, rz2) + pad;
      } else {
        continue;
      }
      const x0 = Math.floor(minX / CELL);
      const x1 = Math.floor(maxX / CELL);
      const z0 = Math.floor(minZ / CELL);
      const z1 = Math.floor(maxZ / CELL);
      for (let cx = x0; cx <= x1; cx++) {
        for (let cz = z0; cz <= z1; cz++) {
          const key = (cx << 16) ^ (cz & 0xffff);
          let bucket = map.get(key);
          if (!bucket) {
            bucket = [];
            map.set(key, bucket);
          }
          bucket.push(r);
        }
      }
    }
    grid = { len: roads.length, map };
    worldRoadGridCache.set(roads, grid);
  }
  const cx = Math.floor(body.x / CELL);
  const cz = Math.floor(body.z / CELL);
  return grid.map.get((cx << 16) ^ (cz & 0xffff)) ?? roads;
}

function bodyInsideSingleRoadFast(body, road, margin) {
  if (!road) return false;
  const h = (road.width ?? 0) * 0.5 - margin;
  if (h <= 0) return false;
  const heading = body.heading ?? 0;
  const s = Math.sin(heading);
  const c = Math.cos(heading);
  const hw = (body.width ?? VEHICLE.width) * 0.5;
  const hl = (body.length ?? VEHICLE.length) * 0.5;
  const cw = Math.abs(c) * hw + Math.abs(s) * hl;
  const sw = Math.abs(s) * hw + Math.abs(c) * hl;
  if (road.axis === "z") {
    return (
      body.x - cw >= road.fixed - h &&
      body.x + cw <= road.fixed + h &&
      body.z - sw >= road.min - h &&
      body.z + sw <= road.max + h
    );
  }
  if (road.axis === "x") {
    return (
      body.x - cw >= road.min - h &&
      body.x + cw <= road.max + h &&
      body.z - sw >= road.fixed - h &&
      body.z + sw <= road.fixed + h
    );
  }
  if (road.axis === "diag") {
    const ux = road.ux;
    const uz = road.uz;
    const dx = body.x - road.x1;
    const dz = body.z - road.z1;
    const along = dx * ux + dz * uz;
    const lat = Math.abs(-dx * uz + dz * ux);
    const r = Math.hypot(hw, hl);
    return along - r >= -h && along + r <= road.length + h && lat + r <= h;
  }
  return false;
}

function computeUnscaledFreePlayerMaxSpeed(world, model) {
  const dims = playerVehicleDimensions({ vehicleModel: model });
  const microbus = model === KING_LONG_MICROBUS_ID;
  const cityLimit = world.config.speedLimit / 3.6;
  return microbus ? Math.min(cityLimit, dims.maxSpeedMps) : cityLimit;
}

function computeScaledFreePlayerMaxSpeed(world, model, scale) {
  const dims = playerVehicleDimensions({ vehicleModel: model });
  const microbus = model === KING_LONG_MICROBUS_ID;
  const cityLimit = world.config.speedLimit / 3.6;
  const baseFreeMaxSpeed = microbus ? Math.min(cityLimit, dims.maxSpeedMps) : cityLimit;
  if (scale > 1.0 && world.config?.manualDriveProfile === LIVE_MANUAL_DRIVE_PROFILE) {
    return Math.max(cityLimit, microbus ? 16.5 : 19.5) * scale;
  }
  if (scale > 1.0 && world.environment === "metro") {
    return (microbus ? dims.maxSpeedMps : cityLimit) * scale;
  }
  return baseFreeMaxSpeed * scale;
}

function computeScaledPlayerSpec(baseSpec, scale, scope) {
  const accelMult = Math.max(0.5, 1 + 0.85 * (scale - 1));
  const next = { ...baseSpec };
  next.acceleration = (baseSpec.acceleration ?? VEHICLE.acceleration) * accelMult;
  if (Number.isFinite(baseSpec.liveManualAcceleration)) {
    next.liveManualAcceleration = baseSpec.liveManualAcceleration * accelMult;
  }
  if (scale > 1.0) {
    next.braking = (baseSpec.braking ?? VEHICLE.braking) * (1 + 0.38 * (scale - 1));
    if (Number.isFinite(baseSpec.tireGripMps2) || baseSpec.realisticDynamics) {
      next.tireGripMps2 = (baseSpec.tireGripMps2 ?? 8) * (1 + 0.42 * (scale - 1));
    }
  }
  next.speedControlScale = scale;
  next.speedControlScope = scope;
  return next;
}

function buildScaledDrivingRoads(baseRoads, mult) {
  if (!Array.isArray(baseRoads) || mult === 1) return baseRoads;
  return Object.freeze(
    baseRoads.map((r) =>
      Object.freeze({
        ...r,
        ...(Number.isFinite(r.speedLimitMps) ? { speedLimitMps: r.speedLimitMps * mult } : {}),
      }),
    ),
  );
}

/** Authoritative, DOM-free simulation. Only step() commits movement. */
export class World {
  constructor(options = {}, environment = "city") {
    const cityVersion = environment === "metro" ? options.cityVersion ?? 2 : null;
    const rush = cityVersion >= 4;
    const grand = cityVersion === 5;
    if (options.cityIntegrity !== undefined && options.cityIntegrity !== CITY_INTEGRITY_V1)
      throw new Error("Unsupported City integrity profile");
    if (environment === "metro" && options.densityProfile !== undefined &&
        (!grand || options.densityProfile !== METRO_DENSE_CITY))
      throw new Error("Unsupported Metro density profile");
    const densityProfile = grand ? options.densityProfile : undefined;
    const popDefaults = grand ? densityProfile ? GRAND_CITY_DENSE_DEFAULTS : GRAND_CITY_POPULATION_DEFAULTS
      : rush ? RUSH_CITY_POPULATION_DEFAULTS : null;
    const popLimits = grand
      ? GRAND_CITY_POPULATION_LIMITS
      : rush
        ? RUSH_CITY_POPULATION_LIMITS
        : cityVersion === 3
          ? METRO_POPULATION_LIMITS
          : null;
    this.config = settings(
      popDefaults ? { ...popDefaults, speedLimit: grand ? 52 : 48, ...options } : options,
      popLimits,
    );
    if (options.manualDriveProfile !== undefined) {
      if (options.manualDriveProfile !== LIVE_MANUAL_DRIVE_PROFILE)
        throw new Error("Unsupported manual drive profile");
      this.config.manualDriveProfile = LIVE_MANUAL_DRIVE_PROFILE;
    }
    if (options.safeSpaceProfile !== undefined) {
      if (options.safeSpaceProfile !== SAFE_SPACE_PROFILE)
        throw new Error("Unsupported safe space profile");
      this.config.safeSpaceProfile = SAFE_SPACE_PROFILE;
    }
    if (options.decisionCoPilot !== undefined) {
      if (options.decisionCoPilot !== SEQUENTIAL_COPILOT_PROFILE)
        throw new Error("Unsupported decision co-pilot profile");
      this.config.decisionCoPilot = SEQUENTIAL_COPILOT_PROFILE;
    }
    if (options.emergencyIntelligenceProfile !== undefined) {
      if (options.emergencyIntelligenceProfile !== EMERGENCY_INTELLIGENCE_VERSION)
        throw new Error("Unsupported emergency intelligence profile");
      this.config.emergencyIntelligenceProfile = EMERGENCY_INTELLIGENCE_VERSION;
    }
    if (options.pedestrianRealism !== undefined) {
      if (options.pedestrianRealism !== "natural-crowd-v1")
        throw new Error("Unsupported pedestrian realism profile");
      this.config.pedestrianRealism = "natural-crowd-v1";
    }
    if (environment === "vehicle" && options.playerVehicleModel !== undefined) {
      if (!isPlayerVehicleModel(options.playerVehicleModel))
        throw new Error("Unknown player vehicle.");
      this.config.playerVehicleModel = options.playerVehicleModel;
    }
    if (grand) {
      if (densityProfile) this.config.densityProfile = densityProfile;
      if (options.cityIntegrity) this.config.cityIntegrity = options.cityIntegrity;
      if (options.cityPropProfile !== undefined && !["none", CITY_PROP_PROFILE].includes(options.cityPropProfile))
        throw new Error("Unsupported City prop profile");
      this.config.cityPropProfile = options.cityPropProfile ?? CITY_PROP_PROFILE;
      if (options.vehicleDynamics !== undefined &&
          !["legacy", "city-realism-v1"].includes(options.vehicleDynamics))
        throw new Error("Unsupported City vehicle dynamics profile");
      if (options.terrainProfile !== undefined &&
          !["flat", "cairo-surfaces-v1", CITY_FLYOVER_PROFILE].includes(options.terrainProfile))
        throw new Error("Unsupported City terrain profile");
      if (options.interactionProfile !== undefined &&
          !["none", WHEEL_SCRUB_MODE].includes(options.interactionProfile))
        throw new Error("Unsupported City interaction profile");
      if (options.vehicleDynamics !== "legacy")
        this.config.vehicleDynamics = "city-realism-v1";
      // Negative control: false drives the rigid centre line instead of the Unified Driver.
      if (options.unifiedDriver === false) this.config.unifiedDriver = false;
      if (this.config.vehicleDynamics === "city-realism-v1" && options.terrainProfile !== "flat")
        this.config.terrainProfile = options.terrainProfile ?? "cairo-surfaces-v1";
      if (this.config.vehicleDynamics === "city-realism-v1" &&
          this.config.terrainProfile &&
          options.interactionProfile !== "none")
        this.config.interactionProfile = WHEEL_SCRUB_MODE;
    }
    this.environment = environment;
    this.pursuit = environment === "pursuit" ? createPursuitState(options) : null;
    if (this.pursuit) Object.assign(this.config, {
      pursuitLevel: this.pursuit.level, pursuitCase: this.pursuit.caseId,
      ...(this.pursuit.packLab ? { pursuitVariant: this.pursuit.variant } : {}),
    });
    if (environment === "egypt") Object.assign(this.config, districtOptions(options));
    const metroCity = environment === "metro" ? createUnifiedCity({ dense: cityVersion >= 3, rush, grand, densityProfile }) : null;
    this.district = metroCity ? { ...metroCity, metro: true } :
      environment === "egypt" ? createEgyptDistrict() : null;
    if (metroCity?.pedestrianSpawnPool)
      Object.defineProperty(this.district, "pedestrianSpawnPool", { value: metroCity.pedestrianSpawnPool });
    this.districtCase = environment === "egypt"
      ? createDistrictCase(this.district, this.config.districtCase, this.config.seed) : null;
    if (this.district) {
      if (environment === "metro") {
        if (![1, 2, 3, 4, 5].includes(cityVersion))
          throw new Error("Unsupported city layout version");
        this.config.cityVersion = cityVersion;
        if (cityVersion >= 2) this.cityEncounters = createCityEncounters(this.config);
      } else this.config.districtVersion = this.district.version;
      this.districtBehavior = createDistrictBehaviorState();
      this.districtSpeedState = createDistrictSpeedState();
    }
    const visualScene = environment === "vision"
      ? createVisionScenario(options.visionCase ?? "cross-left") : null;
    if (visualScene) this.config.visionCase = visualScene.id;
    this.visualPredictor = new VisualCrossingPredictor({
      allowLateClearance: this.district !== null,
      freshMotionSupport: this.district !== null,
      trackerVersion: options.trackerVersion,
    });
    if (this.visualPredictor.trackerVersion === VISUAL_TRACKER_VERSION)
      this.config.trackerVersion = VISUAL_TRACKER_VERSION;
    this.visualMode = environment === "metro" ? "sensors-only" : "vision-first";
    this.visualDecision = null;
    this.visionLab = visualScene ? {
      caseId: visualScene.id, phase: "ready", startedTick: null,
      goalZ: visualScene.goalZ, requestedSpeedMps: visualScene.requestedSpeedMps,
      firstVisualBrakeS: null, firstReactiveBrakeS: null,
      firstSensorTriggerS: null, firstLaneEntryS: null,
      completedAtS: null, minimumClearanceM: null,
    } : null;
    this.rng = new Random(`${this.config.seed}:${environment}`);
    this.drivingRoads =
      this.pursuit?.drivingRoads ?? this.district?.drivingRoads ?? visualScene?.roads ?? (environment === "lab" || environment === "vehicle"
        ? LAB_ROADS
        : roadLayout(100).roads);
    this.graph = createRoadGraph(this.drivingRoads);
    this.junctions = [...this.graph.values()].filter(
      (n) => n.edges.length >= 3,
    );
    // A two-edge right-angle corner is also a conflict area. The lab has
    // several at road ends; without a reservation, crossing cars can both
    // yield forever while their predicted paths intersect.
    const corners = (
      environment === "lab" || environment === "vehicle"
        ? [...this.graph.values()]
        : []
    ).filter((n) => {
      if (n.edges.length !== 2) return false;
      const a = this.graph.get(n.edges[0]),
        b = this.graph.get(n.edges[1]);
      return (
        Math.abs((a.x - n.x) * (b.z - n.z) - (a.z - n.z) * (b.x - n.x)) > 0.01
      );
    });
    this.junctionGroups = this.district || this.pursuit ? [] : junctionGroups([...this.junctions, ...corners]);
    this.parkingBays =
      environment === "city"
        ? parkingBays(this.graph, this.junctionGroups, this.drivingRoads)
        : [];
    this.roads = this.pursuit?.roads ?? this.district?.roads ?? [...this.drivingRoads, ...this.parkingBays];
    this.tick = 0;
    this.events = [];
    this.mode = "manual";
    this.policy = null;
    this.input = { targetSpeed: 0, steer: 0 };
    this.destination = null;
    this.routeRevision = 0;
    this.statics = [];
    this.actors = [];
    this.junctionOwners = new Map();
    this.statics = this.pursuit?.statics ?? this.district?.statics ?? visualScene?.statics ?? (
      environment === "city"
        ? cityFootprints(this.roads)
        : environment === "vehicle"
          ? [{ ...VEHICLE_TEST_BARRIER }]
          : []);
    this.terrain = grand && this.config.terrainProfile
      ? createCityTerrain(this.roads, { seed: this.config.seed,
        physicalFlyover: this.config.terrainProfile === CITY_FLYOVER_PROFILE,
        cityIntegrity: this.config.cityIntegrity })
      : null;
    this.terrainElevationAt = this.terrain
      ? (x, z) => terrainElevationAt(this.terrain, x, z)
      : null;
    if (this.terrain?.flyover) this.statics.push(...flyoverWalls(this.terrain.flyover));
    registerCityProps(this);
    this.staticIndex = new SpatialIndex(this.statics);
    this.curbs = grand && this.config.interactionProfile === WHEEL_SCRUB_MODE
      ? surveyMetroCurb(this, METRO_CITY_CURBS)
      : null;
    this._activeJoltActors = new Set();
    this._surfaceScratch = {};
    this._acceptedSurfaceScratch = this.config.cityIntegrity === CITY_INTEGRITY_V1 ? {} : this._surfaceScratch;
    this.metrics = {
      distance: 0,
      interventions: 0,
      completedTrips: 0,
      trafficTrips: 0,
      waitSeconds: 0,
      scenarios: 0,
      trafficStoppedOver5: 0,
      trafficStoppedOver20: 0,
      longestCurrentTrafficWait: 0,
      peakTrafficWait: 0,
      trafficBlockingCycles: 0,
    };
    this.scenario = null;
    this.vehicleTest =
      environment === "vehicle"
        ? {
            phase: "ready",
            barrierId: VEHICLE_TEST_BARRIER.id,
            maxSpeedMps: 5,
            maxTicks: 8 * 60,
            startedTick: null,
            contactTick: null,
            impact: null,
            error: null,
          }
        : null;
    const startingBay =
      environment === "city"
        ? this.parkingBays.find(
            (bay) =>
              bay.axis === "z" &&
              bay.side === -1 &&
              bay.nodeKey === "20.0000,-40.0000" &&
              bay.min <= -40 &&
              bay.max >= -40,
          )
        : null;
    if (environment === "city" && !startingBay)
      throw new Error("City starting parking bay is missing");
    this.player = this.makeVehicle("player", "sedan", this.pursuit?.playerStart ?? this.districtCase?.playerStart
      ?? this.district?.playerStart ?? visualScene?.playerStart ?? {
      // The city starts in a marked shoulder bay. An idle player in the
      // northbound lane used to block an entire traffic queue before input.
      x: startingBay?.fixed ?? 20 - LANE_OFFSET,
      z: environment === "city" ? -40 : -25,
      heading: 0,
    });
    if (this.terrain?.flyover) this.player.ground = sampleVehicleGround(this.terrain, this.player);
    this.actors.push(this.player);
    if (this.pursuit) {
      populatePursuit(this);
    } else if (this.district) {
      this.populateDistrict();
    } else if (visualScene) {
      this.actors.push(...structuredClone(visualScene.people));
      this.capacity = { traffic: 0, pedestrians: visualScene.people.length };
    } else if (environment === "vehicle")
      this.capacity = { traffic: 0, pedestrians: 0 };
    else this.populate();
    for (const actor of this.actors) {
      if (actor.type !== "pedestrian") continue;
      actor.body ??= createPedestrianBody(actor);
      if (visualScene) actor.body = { ...actor.body, heightM: 1.78, radiusM: actor.radius };
      actor.motionMode ??= "ambient";
      actor.motionTimeS = 0;
      actor.accelerationMps2 = 0;
      if (this.terrain) actorTerrainMap.set(actor, this.terrain);
    }
    this.sensorProcessor = new RangeSignalProcessor();
    if (options.vehicleSpeedScale !== undefined || options.vehicleSpeedScope !== undefined) {
      const initState = this.setVehicleSpeedControl({
        scale: options.vehicleSpeedScale ?? 1.0,
        scope: options.vehicleSpeedScope ?? "all",
      });
      this.config.vehicleSpeedScale = initState.scale;
      this.config.vehicleSpeedScope = initState.scope;
    }
    this.updateSensors();
  }
  getVehicleSpeedControl() {
    const state = vehicleSpeedControlMap.get(this);
    const scale = state ? state.scale : 1.0;
    const scope = state ? state.scope : "all";
    const maxSpeed = this.player?.maxSpeed ?? 0;
    return {
      scale,
      scope,
      playerMaxSpeedMps: Number(maxSpeed.toFixed(2)),
      playerMaxSpeedKmh: Math.round(maxSpeed * 3.6),
      simTimeScale: 1,
      stepDt: STEP,
    };
  }
  setVehicleSpeedControl(options) {
    const prev = vehicleSpeedControlMap.get(this);
    const resetDefaults =
      options === undefined ||
      (options && typeof options === "object" && options.scale === undefined && options.scope === undefined);
    const rawScale = resetDefaults
      ? 1.0
      : options?.scale !== undefined
        ? Number(options.scale)
        : (prev?.scale ?? 1.0);
    const scale = Math.round(clamp(Number.isFinite(rawScale) ? rawScale : 1.0, 0.75, 3.0) * 100) / 100;
    const rawScope = resetDefaults
      ? "all"
      : options?.scope !== undefined
        ? options.scope
        : (prev?.scope ?? "all");
    const scope = rawScope === "player" ? "player" : "all";
    let state = prev;
    if (!state) {
      state = {
        scale,
        scope,
        baseDistrictDrivingRoads: this.district?.drivingRoads ?? null,
        baseDrivingRoads: this.drivingRoads,
        roadsScale: 1,
        roadsTrafficScale: 1,
        trafficDrivingRoads: this.district?.drivingRoads ?? this.drivingRoads,
        playerDrivingRoads: this.district?.drivingRoads ?? this.drivingRoads,
        baseChaseMaxSpeed: null,
        baseChaseSpec: null,
        surviveSpecialCaps: null,
        lastEmgRun: null,
      };
      vehicleSpeedControlMap.set(this, state);
    } else {
      state.scale = scale;
      state.scope = scope;
    }
    this._applyVehicleSpeedControl(state);
    return this.getVehicleSpeedControl();
  }
  _applyVehicleSpeedControl(state = vehicleSpeedControlMap.get(this)) {
    if (!state || !this.player) return;
    const { scale: s, scope } = state;
    const sTraffic = scope === "all" ? s : 1.0;
    const model =
      this.player.vehicleModel === KING_LONG_MICROBUS_ID ? KING_LONG_MICROBUS_ID : JETOUR_T2_ID;
    setActorSpeedControlInfo(this.player, { scale: s, scope });

    if (this.district && state.baseDistrictDrivingRoads) {
      if (state.roadsTrafficScale !== sTraffic || state.roadsScale !== s) {
        state.trafficDrivingRoads = buildScaledDrivingRoads(state.baseDistrictDrivingRoads, sTraffic);
        state.playerDrivingRoads =
          s === sTraffic
            ? state.trafficDrivingRoads
            : buildScaledDrivingRoads(state.baseDistrictDrivingRoads, s);
        state.roadsTrafficScale = sTraffic;
        state.roadsScale = s;
        for (let i = 0; i < this.actors.length; i++) {
          distantWorldVehicleCmdCache.delete(this.actors[i]);
        }
      }
      this.district.drivingRoads = state.trafficDrivingRoads;
      if (!this.pursuit) {
        this.drivingRoads = state.trafficDrivingRoads;
      }
    }

    const trafficAccelMult = Math.max(0.75, 1 + (sTraffic - 1) * 0.85);
    for (let i = 0; i < this.actors.length; i++) {
      const actor = this.actors[i];
      if (!actor || actor === this.player || actor.type !== "vehicle") continue;
      if (this.pursuit?.patrols?.has(actor)) continue;
      let baseSpecEntry = actorBaseSpecMap.get(actor);
      let base = actorBaseMaxSpeedMap.get(actor);
      if (baseSpecEntry === undefined) {
        base = actor.maxSpeed;
        actorBaseMaxSpeedMap.set(actor, base);
        baseSpecEntry = {
          hadSpec: actor.spec != null,
          spec: actor.spec ? { ...actor.spec } : null,
          appliedSpec: actor.spec,
          appliedScale: 1,
        };
        actorBaseSpecMap.set(actor, baseSpecEntry);
      } else {
        // Detect external physics swaps (e.g. Cairo Traffic street-chaos classSpec / maxSpeed replacement)
        if (actor.spec !== baseSpecEntry.appliedSpec) {
          baseSpecEntry.hadSpec = actor.spec != null;
          baseSpecEntry.spec = actor.spec ? { ...actor.spec } : null;
        }
        const prevScale = baseSpecEntry.appliedScale || 1;
        if (base === undefined || Math.abs(actor.maxSpeed - base * prevScale) > 1e-6) {
          base = actor.maxSpeed / prevScale;
          actorBaseMaxSpeedMap.set(actor, base);
        }
      }
      if (this.pursuit?.survive && state.surviveSpecialCaps?.has(actor)) continue;
      actor.maxSpeed = base * sTraffic;
      if (Math.abs(sTraffic - 1.0) <= 1e-6) {
        actor.spec = baseSpecEntry.hadSpec ? { ...baseSpecEntry.spec } : null;
      } else {
        const baseAccel = baseSpecEntry.spec?.acceleration ?? VEHICLE.acceleration;
        actor.spec = {
          ...(baseSpecEntry.spec ?? {}),
          acceleration: Number((baseAccel * trafficAccelMult).toFixed(4)),
        };
      }
      baseSpecEntry.appliedSpec = actor.spec;
      baseSpecEntry.appliedScale = sTraffic;
    }

    const scaledFreeMaxSpeed = computeScaledFreePlayerMaxSpeed(this, model, s);
    const baseFreeSpec = cityPlayerSpec(this.config, model);
    const scaledFreeSpec = computeScaledPlayerSpec(baseFreeSpec, s, scope);

    if (this.pursuit?.phase === "running" && this.pursuit.gta) {
      this.pursuit.gta.normalMaxSpeed = scaledFreeMaxSpeed;
      state.baseChaseMaxSpeed ??= this.player.maxSpeed;
      state.baseChaseSpec ??= { ...this.player.spec };
      this.player.maxSpeed = state.baseChaseMaxSpeed * s;
      this.player.spec = computeScaledPlayerSpec(state.baseChaseSpec, s, scope);
      syncGtaPursuitSpeedControl(this.pursuit, this.player, { scale: s, scope });
    } else {
      const activeEmgRun = getActiveEmergencyScenarioRun(this);
      state.lastEmgRun = activeEmgRun;
      if (activeEmgRun) {
        const gripFactor = activeEmgRun.plan?.conditions?.gripFactor ?? 1;
        this.player.spec =
          gripFactor < 0.999 && Number.isFinite(scaledFreeSpec.tireGripMps2)
            ? { ...scaledFreeSpec, tireGripMps2: scaledFreeSpec.tireGripMps2 * gripFactor }
            : scaledFreeSpec;
        this.player.maxSpeed = Math.max(
          scaledFreeMaxSpeed,
          (activeEmgRun.plan?.ego?.speedMps ?? 0) + 3.5,
        );
        if (activeEmgRun.saved) {
          activeEmgRun.saved.maxSpeed = scaledFreeMaxSpeed;
          activeEmgRun.saved.spec = scaledFreeSpec;
        }
      } else {
        this.player.maxSpeed = scaledFreeMaxSpeed;
        this.player.spec = scaledFreeSpec;
      }
      if (this.pursuit?.phase === "running" && !this.pursuit.gta && this.pursuit.patrols) {
        const patrolMult = patrolSpeedScaleFactor(sTraffic);
        for (const patrol of this.pursuit.patrols) {
          let pBase = actorBaseMaxSpeedMap.get(patrol);
          if (pBase === undefined) {
            pBase = patrol.maxSpeed;
            actorBaseMaxSpeedMap.set(patrol, pBase);
          }
          patrol.maxSpeed = pBase * patrolMult;
        }
      }
    }

    if (this.mode === "manual") {
      const explicitManual = manualControlMap.get(this);
      if (explicitManual && explicitManual.throttle > 0 && explicitManual.brake === 0) {
        const preview = pursuitCommand(this.player, explicitManual, STEP);
        this.input = {
          ...this.input,
          targetSpeed: preview.targetSpeed,
          steer: preview.steer,
        };
      } else if (this.input && this.input.targetSpeed > this.player.maxSpeed) {
        this.input = { ...this.input, targetSpeed: this.player.maxSpeed };
      }
    }
  }
  setPinnedActorId(actorId) {
    return setPinnedActorId(this, actorId);
  }
  makeVehicle(id, kind, position, rng = this.rng) {
    const tuk = kind === "tuktuk";
    const initialModel =
      id === "player" &&
      this.environment === "vehicle" &&
      this.config.playerVehicleModel === KING_LONG_MICROBUS_ID
        ? KING_LONG_MICROBUS_ID
        : JETOUR_T2_ID;
    const playerDims = id === "player" ? playerVehicleDimensions({ vehicleModel: initialModel }) : PLAYER_VEHICLE;
    const playerMicrobus = initialModel === KING_LONG_MICROBUS_ID;
    const baseMaxSpeed = (this.config.speedLimit / 3.6) * (tuk ? 0.7 : 1);
    const speedCtrlState = id !== "player" ? vehicleSpeedControlMap.get(this) : null;
    const trafficMult = speedCtrlState && speedCtrlState.scope === "all" ? speedCtrlState.scale : 1;
    const trafficAccelMult = Math.max(0.75, 1 + (trafficMult - 1) * 0.85);
    const baseAmbSpec = tuk ? { wheelbase: 1.9 } : null;
    const scaledAmbSpec =
      Math.abs(trafficMult - 1.0) <= 1e-6
        ? baseAmbSpec
        : {
            ...(baseAmbSpec ?? {}),
            acceleration: Number(((baseAmbSpec?.acceleration ?? VEHICLE.acceleration) * trafficAccelMult).toFixed(4)),
          };
    const car = {
      id,
      type: "vehicle",
      kind,
      ...position,
      speed: 0,
      steer: 0,
      length: id === "player" ? playerDims.lengthM : tuk ? 2.9 : VEHICLE.length,
      width: id === "player" ? playerDims.widthM : tuk ? 1.5 : VEHICLE.width,
      spec: id === "player" ? cityPlayerSpec(this.config, initialModel) : scaledAmbSpec,
      maxSpeed: id === "player"
        ? (playerMicrobus ? Math.min(baseMaxSpeed, playerDims.maxSpeedMps) : baseMaxSpeed)
        : baseMaxSpeed * trafficMult,
      path: [],
      cursor: 0,
      distance: 0,
      wait: 0,
      reason: "ready",
      phase: rng.next(),
      reckless: id !== "player" && rng.next() < this.config.chaos,
      ...(id === "player"
        ? {
            height: playerDims.heightM,
            ...(playerMicrobus ? { vehicleModel: KING_LONG_MICROBUS_ID } : {}),
            vehicle: createVehicleState(playerMicrobus ? { vehicleModel: KING_LONG_MICROBUS_ID } : undefined),
            nitroCharge: 1,
            nitroActive: false,
            nitroIntensity: 0,
            nitroSuppressedByPedestrian: false,
            ...(this.config.vehicleDynamics === "city-realism-v1" || playerMicrobus
              ? { chaseSlipRad: 0 } : {}),
          }
        : {}),
    };
    if (speedCtrlState) {
      actorBaseMaxSpeedMap.set(car, baseMaxSpeed);
    }
    if (id !== "player") {
      actorBaseMaxSpeedMap.set(car, baseMaxSpeed);
      actorBaseSpecMap.set(car, {
        hadSpec: baseAmbSpec != null,
        spec: baseAmbSpec ? { ...baseAmbSpec } : null,
        appliedSpec: car.spec,
        appliedScale: trafficMult,
      });
    }
    return car;
  }
  get crowdAheadCount() {
    return getCrowdAheadCount(this);
  }
  setManualControl(control = {}) {
    if (this.vehicleTest?.phase === "running") return false;
    const rawThrottle = Number(control?.throttle) || 0;
    const gear = control?.gear === -1 || (control?.gear === undefined && rawThrottle < 0) ? -1 : 1;
    const throttle = clamp(Math.abs(rawThrottle), 0, 1);
    const brake = clamp(Number(control?.brake) || 0, 0, 1);
    const steer = clamp(Number(control?.steer) || 0, -1, 1);
    const nitro = clamp(Number(control?.nitro) || 0, 0, 1);
    const normalized = { steer, throttle, brake, gear, nitro };
    this.mode = "manual";
    driveNitroMap.delete(this);
    manualControlMap.set(this, normalized);
    const preview = pursuitCommand(this.player, normalized, STEP);
    this.input = {
      targetSpeed: preview.targetSpeed,
      steer: preview.steer,
      ...(preview.coasting ? { coasting: true } : {}),
      ...(this.player.spec?.manualDriveProfile === LIVE_MANUAL_DRIVE_PROFILE && brake > 0.05
        ? { brakeHeld: true }
        : {}),
    };
    if (this.pursuit?.phase === "running") {
      this.pursuit.manualAction = { ...normalized };
    }
    return true;
  }
  updateSensors(filter = true) {
    const geometry = measureVehicleSensors(this, this.player);
    const previous = this.player.previous;
    this.sensors = {
      ...(filter ? this.sensorProcessor.update(geometry.rawM) : this.sensors),
      ...geometry,
      imu: {
        source: "simulated-vehicle-state",
        positionM: { ...geometry.mounts.telemetry.position },
        headingRad: this.player.heading,
        speedMps: this.player.speed,
        yawRateRadS: previous
          ? angleDelta(this.player.heading, previous.heading) / STEP
          : 0,
        longitudinalAccelerationMps2: previous
          ? (this.player.speed - previous.speed) / STEP
          : 0,
      },
    };
  }
  free(body, gap = 1) {
    return (
      !this.actors.some((a) => overlaps(body, a, gap)) &&
      !this.statics.some((a) => overlaps(body, a, gap))
    );
  }
  populate() {
    for (
      let i = 0, attempts = 0;
      i < this.config.traffic && attempts < 3000;
      attempts++
    ) {
      const road = this.rng.pick(this.drivingRoads),
        along = this.rng.range(road.min + 7, road.max - 7),
        side = this.rng.next() < 0.5 ? -1 : 1;
      const car = this.makeVehicle(
        `traffic-${i}`,
        this.rng.pick(carKinds),
        pose(road, along, side),
      );
      if (
        distance(car, this.player) < 14 ||
        !this.free(car, 4) ||
        !bodyOnRoad(car, this.roads)
      )
        continue;
      // Start outside a junction; the first planned edge follows the lane heading.
      if (this.junctionGroups.some((j) => insideJunction(car, j, 1))) continue;
      this.assignTrafficRoute(car);
      if (!car.path.length) continue;
      this.actors.push(car);
      i++;
    }
    for (
      let i = 0, attempts = 0;
      i < this.config.pedestrians && attempts < 2500;
      attempts++
    ) {
      const road = this.rng.pick(this.drivingRoads),
        side = this.rng.next() < 0.5 ? -1 : 1;
      const along = this.rng.range(road.min + 7, road.max - 7),
        offset = road.width / 2 + 1.25;
      const p = {
        id: `person-${i}`,
        type: "pedestrian",
        kind: PEOPLE_MODELS[i % PEOPLE_MODELS.length],
        ...pose(road, along, side, offset),
        radius: 0.34,
        speed: 0,
        walkSpeed: this.rng.range(1.1, 1.65),
        phase: this.rng.next(),
        distance: 0,
        wait: 0,
        reason: "walking",
        road,
        side,
        along,
        target: null,
        pause: 0,
        crossing: false,
      };
      p.body = createPedestrianBody(p);
      p.radius = p.body.radiusM;
      p.motionMode = "ambient";
      if (!this.free(p, 0.7) || pointOnRoad(p, this.roads)) continue;
      this.nextWalk(p);
      this.actors.push(p);
      i++;
    }
    this.capacity = {
      traffic: this.actors.filter(
        (a) => a.type === "vehicle" && a !== this.player,
      ).length,
      pedestrians: this.actors.filter((a) => a.type === "pedestrian").length,
    };
  }
  populateDistrict() {
    const district = this.district;
    const encounter = this.districtCase;
    if (encounter && encounter.id !== "ambient") {
      encounter.phase = "ready";
      encounter.startedTick = null;
      encounter.firstVisualBrakeS = null;
      encounter.firstReactiveBrakeS = null;
      encounter.firstLaneEntryS = null;
      encounter.completedAtS = null;
      if (!Number.isFinite(encounter.requestedSpeedMps) || encounter.requestedSpeedMps <= 0
          || encounter.requestedSpeedMps > 8)
        throw new Error("District encounter has no bounded requested speed.");
      for (const data of encounter.traffic ?? []) {
        const car = this.makeVehicle(data.id, data.kind ?? "sedan", data);
        if (!data.goal) throw new Error(`District encounter traffic ${data.id} has no declared goal.`);
        car.path = this.planDistrictTrip(car, data.goal);
        if (!car.path.length) throw new Error(`District encounter traffic ${data.id} has no legal route.`);
        car.parking = { ...data.goal };
        car.districtTripCompleted = false;
        initializeDistrictActor(this, car);
        this.actors.push(car);
      }
      this.actors.push(...structuredClone(encounter.people ?? []));
      this.capacity = { traffic: (encounter.traffic ?? []).length, pedestrians: (encounter.people ?? []).length };
      return;
    }
    if (this.config.traffic > district.trafficSpawns.length
        || this.config.pedestrians > district.pedestrianSpawns.length)
      throw new Error("The requested population exceeds this district's registered spawn capacity.");
    for (let i = 0; i < this.config.traffic; i++) {
      const car = this.makeVehicle(`traffic-${i}`, carKinds[i % carKinds.length], district.trafficSpawns[i]);
      if (!this.free(car, 0.12) || !bodyOnRoad(car, this.roads))
        throw new Error(`District vehicle spawn ${i} is not physically clear.`);
      initializeDistrictActor(this, car);
      this.actors.push(car);
    }
    for (const car of this.actors.filter((actor) => actor !== this.player))
      if (!this.assignTrafficRoute(car)) throw new Error(`No district continuation for ${car.id}.`);
    let sparePedestrianSpawn = district.pedestrianSpawns.length;
    for (let i = 0; i < this.config.pedestrians; i++) {
      const spawn = district.pedestrianSpawns[i];
      const road = district.drivingRoads.find((item) => item.id === spawn.roadId);
      if (!road) throw new Error(`District person spawn ${i} has no registered road.`);
      const person = {
        id: `person-${i}`, type: "pedestrian", kind: PEOPLE_MODELS[i % PEOPLE_MODELS.length],
        ...spawn, road, speed: 0, walkSpeed: this.rng.range(1.1, 1.65), phase: this.rng.next(),
        distance: 0, wait: 0, reason: "walking", target: null, pause: 0, crossing: false,
        motionMode: "ambient",
      };
      person.body = createPedestrianBody(person);
      person.radius = person.body.radiusM;
      if (!this.free(person, 0.12) && this.config.cityPropProfile === CITY_PROP_PROFILE) {
        const pool = district.pedestrianSpawnPool ?? [];
        while (sparePedestrianSpawn < pool.length) {
          const replacement = pool[sparePedestrianSpawn++];
          const replacementRoad = district.drivingRoads.find(item => item.id === replacement.roadId);
          if (!replacementRoad) continue;
          const candidate = { ...person, ...replacement, road: replacementRoad };
          if (!this.free(candidate, .12)) continue;
          Object.assign(person, replacement, { road: replacementRoad });
          break;
        }
      }
      if (!this.free(person, 0.12)) throw new Error(`District person spawn ${i} is not clear.`);
      initializeDistrictActor(this, person);
      this.nextWalk(person);
      this.actors.push(person);
    }
    this.capacity = { traffic: this.config.traffic, pedestrians: this.config.pedestrians };
  }
  assignTrafficRoute(car) {
    if (this.streetChaos?.active && car.kind === "truck" && car.id.startsWith("chaos-truck-")) {
      if (continueStreetChaosTruck(this, car)) return true;
      car.path = [];
      car.cursor = 0;
      return false;
    }
    if (this.district) {
      const goals = this.district.trafficGoals;
      const start = Math.floor(this.rng.next() * goals.length);
      car.path = planDistrictTrafficTrip(this, car, start);
      freezePath(car.path);
      car.cursor = 0;
      return car.path.length > 10;
    }
    const pressure = this.trafficPressure();
    for (let trial = 0; trial < 14; trial++) {
      const goal = this.rng.pick(this.junctions);
      if (!goal || distance(car, goal) < 22) continue;
      const path = planNavigation(this.graph, car, goal, this.actors, pressure);
      if (path.length > 10) {
        const end = path.at(-1),
          before = path.at(-2),
          heading = Math.atan2(end.x - before.x, end.z - before.z);
        const canContinue = goal.edges.some((key) => {
          const next = this.graph.get(key);
          return (
            Math.abs(
              angleDelta(Math.atan2(next.x - goal.x, next.z - goal.z), heading),
            ) < 0.1
          );
        });
        if (!canContinue) continue;
        const arrivalGroup = this.junctionGroups.find((group) =>
          insideJunction(goal, group),
        );
        // NPC trips finish beyond the intersection, leaving room to select a
        // new route without changing a reservation while still inside it.
        let tail = { ...end },
          valid = true;
        while (arrivalGroup && insideJunction(tail, arrivalGroup, 3)) {
          tail = {
            x: tail.x + Math.sin(heading) * 0.65,
            z: tail.z + Math.cos(heading) * 0.65,
          };
          if (!bodyOnRoad({ ...car, ...tail, heading }, this.roads)) {
            valid = false;
            break;
          }
          path.push(tail);
        }
        if (!valid) continue;
        car.path = path;
        car.cursor = 0;
        return true;
      }
    }
    car.path = [];
    return false;
  }
  trafficPressure() {
    if (this.pressureTick !== this.tick) {
      this.pressureTick = this.tick;
      this.pressure = junctionPressure(this.junctionGroups, this.actors);
    }
    return this.pressure;
  }
  nextWalk(person) {
    return this.district ? nextDistrictWalk(this, person) : nextWalk(this, person);
  }
  selectPlayerVehicle(model, record = true) {
    if (!isPlayerVehicleModel(model)) return { ok: false, error: "Unknown player vehicle." };
    if (this.environment !== "metro") return { ok: false, error: "Vehicle selection is only available in City." };
    const { player } = this;
    if ((player.vehicleModel ?? JETOUR_T2_ID) === model) return { ok: true, changed: false };
    if (this.pursuit?.phase === "running" || this.pursuit?.reviewUntilTick)
      return { ok: false, error: "End Chase and finish any impact review before changing vehicles." };

    const cityIntegrity = this.config.cityIntegrity === CITY_INTEGRITY_V1;
    const idleTolerance = cityIntegrity ? 0.15 : 1e-4;
    const velocity = vehicleVelocity(player);
    const manual = manualControlMap.get(this);
    const busy = this.mode === "auto"
      ? (cityIntegrity ? Math.abs(player.speed) >= idleTolerance : player.path.length > 0)
      : manual ? manual.throttle > 0 && manual.brake === 0 : this.input.targetSpeed !== 0;
    if (busy || (cityIntegrity && Math.abs(player.speed) >= idleTolerance) ||
        Math.hypot(velocity.x, velocity.z, player.gtaSlipMps ?? 0) >= idleTolerance)
      return { ok: false, error: "Stop and idle the player vehicle before changing models." };

    const dimensions = playerVehicleDimensions({ vehicleModel: model });
    const footprint = { ...copyPose(player), length: dimensions.lengthM, width: dimensions.widthM };
    const candidateOnRoad = bodyOnRoad(footprint, this.roads);
    if (!candidateOnRoad && !(this.curbs && isPoseSupportedWithCurbs(this.curbs, this.roads, footprint)))
      return { ok: false, error: "Return to the roadway before changing models." };
    // At selection time check live bodies directly rather than accepting a stale index
    // or rejecting merely because the candidate is within the driving safety margin.
    if (this.statics.some((body) => overlaps(footprint, body)) ||
        this.actors.some((body) => body !== player && overlaps(footprint, body)))
      return { ok: false, error: "There is not enough clear space for the selected vehicle." };

    if (cityIntegrity) {
      player.gtaSlipMps = 0;
      player.gtaYawRate = 0;
    }

    const microbus = model === KING_LONG_MICROBUS_ID;
    const cityLimit = this.config.speedLimit / 3.6;
    Object.assign(player, {
      length: dimensions.lengthM,
      width: dimensions.widthM,
      height: dimensions.heightM,
      spec: cityPlayerSpec(this.config, model),
      maxSpeed: microbus ? Math.min(cityLimit, dimensions.maxSpeedMps) : cityLimit,
      speed: 0,
      steer: 0,
      blockedBy: null,
      nitroActive: false,
      nitroIntensity: 0,
      nitroSuppressedByPedestrian: false,
      vehicle: { ...createVehicleState({ vehicleModel: model }), nitroCharge: player.nitroCharge },
    });
    if (microbus) player.vehicleModel = model;
    else delete player.vehicleModel;
    if (!candidateOnRoad && this.curbs) {
      if (this.config?.manualDriveProfile === LIVE_MANUAL_DRIVE_PROFILE) markManualCurbPose(player);
      const curbOffsets = acceptCurbPose(this.curbs, this.roads, player);
      if (curbOffsets && player.vehicle?.suspension?.wheelOffsetsM) {
        Object.assign(player.vehicle.suspension.wheelOffsetsM, curbOffsets);
      }
    } else if (player.curbSupportId) {
      player.curbSupportId = null;
      player.y = 0;
      player.supportHeightM = 0;
    }
    if (this.terrain?.flyover) player.ground = sampleVehicleGround(this.terrain, player);
    if (player.spec.realisticDynamics) player.chaseSlipRad = 0;
    else delete player.chaseSlipRad;
    clearVehicleMotion(player);
    player.previous = copyPose(player);
    vehicleSingleRoadCache.delete(player);
    distantStaticClearCache.delete(player);
    manualControlMap.delete(this);
    driveNitroMap.delete(this);
    this.input = { targetSpeed: 0, steer: 0 };
    if (player.path.length || player.parking || this.destination) {
      player.path = [];
      player.cursor = 0;
      player.parking = null;
      this.destination = null;
      this.routeRevision++;
    }

    this.districtSpeedState = createDistrictSpeedState();
    if (this.visualPredictor.streamId !== null) this.visualPredictor.reset(this.visualPredictor.streamId);
    this.visualDecision = this.visualState = null;
    if (vehicleSpeedControlMap.has(this)) {
      this._applyVehicleSpeedControl();
    }
    this.sensorProcessor = new RangeSignalProcessor();
    this.actorIndex = new SpatialIndex(this.actors);
    this.updateSensors();
    if (record) this.events.push({ tick: this.tick, command: { type: "player-vehicle", model } });
    return { ok: true, changed: true };
  }
  _registerAmbientVehicleBaseline(actor) {
    if (!actor || actor === this.player || actor.type !== "vehicle") return;
    const unscaledMax = actor.maxSpeed;
    const hadSpec = actor.spec != null;
    const unscaledSpec = actor.spec ? { ...actor.spec } : null;
    actorBaseMaxSpeedMap.set(actor, unscaledMax);
    const speedState = vehicleSpeedControlMap.get(this);
    const sTraffic = speedState && speedState.scope === "all" ? speedState.scale : 1;
    const trafficAccelMult = Math.max(0.75, 1 + (sTraffic - 1) * 0.85);
    actor.maxSpeed = unscaledMax * sTraffic;
    if (Math.abs(sTraffic - 1.0) <= 1e-6) {
      actor.spec = hadSpec ? { ...unscaledSpec } : null;
    } else {
      const baseAccel = unscaledSpec?.acceleration ?? VEHICLE.acceleration;
      actor.spec = {
        ...(unscaledSpec ?? {}),
        acceleration: Number((baseAccel * trafficAccelMult).toFixed(4)),
      };
    }
    actorBaseSpecMap.set(actor, {
      hadSpec,
      spec: unscaledSpec,
      appliedSpec: actor.spec,
      appliedScale: sTraffic,
    });
  }
  _unscaleAmbientVehiclesForModeSwap() {
    for (let i = 0; i < this.actors.length; i++) {
      const actor = this.actors[i];
      if (!actor || actor === this.player || actor.type !== "vehicle" || this.pursuit?.patrols?.has(actor)) continue;
      const base = actorBaseMaxSpeedMap.get(actor);
      const entry = actorBaseSpecMap.get(actor);
      if (entry !== undefined) {
        if (actor.spec === entry.appliedSpec) {
          actor.spec = entry.hadSpec ? { ...entry.spec } : null;
        }
        const prevScale = entry.appliedScale || 1;
        if (base !== undefined && Math.abs(actor.maxSpeed - base * prevScale) <= 1e-6) {
          actor.maxSpeed = base;
        }
        actorBaseSpecMap.delete(actor);
      }
      if (base !== undefined) actorBaseMaxSpeedMap.delete(actor);
    }
  }
  command(command, record = true) {
    if (command.type === "vehicle-speed-control") {
      const res = this.setVehicleSpeedControl({ scale: command.scale, scope: command.scope });
      if (record) {
        const payload = { type: "vehicle-speed-control", scale: res.scale, scope: res.scope };
        this.events.push({ tick: this.tick, command: payload });
      }
      return res;
    }
    if (command.type === "player-vehicle") return this.selectPlayerVehicle(command.model, record);
    if (typeof command.type === "string" && command.type.startsWith("street-chaos-")) {
      if (this.environment !== "metro") throw new Error("Cairo Traffic is only available in City");
      let result = true;
      if (command.type === "street-chaos-start") {
        if (vehicleSpeedControlMap.has(this)) this._unscaleAmbientVehiclesForModeSwap();
        beginStreetChaos(this, command);
        if (vehicleSpeedControlMap.has(this)) this._applyVehicleSpeedControl();
        if (this.mode === "auto") {
          manualControlMap.delete(this);
          driveNitroMap.delete(this);
        }
      } else if (command.type === "street-chaos-stop") {
        if (vehicleSpeedControlMap.has(this)) this._unscaleAmbientVehiclesForModeSwap();
        endStreetChaos(this);
        if (vehicleSpeedControlMap.has(this)) this._applyVehicleSpeedControl();
        if (this.mode === "manual") {
          manualControlMap.delete(this);
          driveNitroMap.delete(this);
          this.input = { targetSpeed: 0, steer: 0 };
        }
      } else if (command.type === "street-chaos-event") {
        result = Boolean(triggerStreetChaosEvent(this, command.kind));
        if (vehicleSpeedControlMap.has(this)) this._applyVehicleSpeedControl();
      } else if (command.type === "street-chaos-driver") {
        const mode = command.mode ?? command.driverMode ?? command.driver;
        setStreetChaosDriver(this, mode);
        if (mode === "auto") {
          manualControlMap.delete(this);
          driveNitroMap.delete(this);
        } else {
          manualControlMap.delete(this);
          driveNitroMap.delete(this);
          this.input = { targetSpeed: clamp(this.player.speed, 0, this.player.maxSpeed), steer: 0 };
        }
      } else throw new Error("Unknown Cairo Traffic command");
      if (record) this.events.push({ tick: this.tick, command: structuredClone(command) });
      return result;
    }
    if (command.type === "street-pursuit-start" || command.type === "street-pursuit-stop") {
      if (this.environment !== "metro") throw new Error("Street pursuit is only available in City");
      if (command.type === "street-pursuit-start") {
        if (this.streetChaos?.active) throw new Error("End Cairo Traffic before starting Chase");
        if (this.pursuit?.phase === "running") throw new Error("A street pursuit is already running");
        const pack = isPackPursuit(command.variant);
        const training = pack && !isSurvival(command.variant);
        validatePracticeCommand(command, training || command.variant === "arcade", training);
        const resumeMode = this.mode;
        const resumeTrip = resumeMode === "auto" && Boolean(this.destination) && this.player.path.length > 1;
        const speedState = vehicleSpeedControlMap.get(this);
        if (speedState) {
          const curModel =
            this.player.vehicleModel === KING_LONG_MICROBUS_ID ? KING_LONG_MICROBUS_ID : JETOUR_T2_ID;
          this.player.maxSpeed = computeUnscaledFreePlayerMaxSpeed(this, curModel);
          this.player.spec = cityPlayerSpec(this.config, curModel);
          setActorSpeedControlInfo(this.player, null);
          if (this.district && speedState.baseDistrictDrivingRoads) {
            this.district.drivingRoads = speedState.baseDistrictDrivingRoads;
            this.drivingRoads = speedState.baseDistrictDrivingRoads;
          }
          for (let i = 0; i < this.actors.length; i++) {
            const actor = this.actors[i];
            if (!actor || actor === this.player || actor.type !== "vehicle") continue;
            const base = actorBaseMaxSpeedMap.get(actor);
            if (base !== undefined) actor.maxSpeed = base;
          }
          speedState.baseChaseMaxSpeed = null;
          speedState.baseChaseSpec = null;
          speedState.surviveSpecialCaps = null;
        }
        try {
          beginStreetPursuit(this, command.level, command.variant, command.config);
        } catch (err) {
          if (speedState) this._applyVehicleSpeedControl(speedState);
          throw err;
        }
        const { pursuit } = this;
        if (speedState) {
          if (pursuit.gta) {
            speedState.baseChaseMaxSpeed = this.player.maxSpeed;
            speedState.baseChaseSpec = { ...this.player.spec };
            setGtaSpeedControlMeta(pursuit.gta, {
              scale: speedState.scale,
              scope: speedState.scope,
              trafficScale: speedState.scope === "all" ? speedState.scale : 1,
              baseFairPatrolMaxSpeedMps: pursuit.gta.fairPatrolMaxSpeedMps,
            });
          }
          if (pursuit.survive) {
            const special = new Set();
            for (let i = 0; i < this.actors.length; i++) {
              const actor = this.actors[i];
              if (!actor || actor === this.player || actor.type !== "vehicle") continue;
              if (pursuit.patrols?.has(actor)) continue;
              const base = actorBaseMaxSpeedMap.get(actor);
              if (base !== undefined && Math.abs(actor.maxSpeed - base) > 1e-4) {
                special.add(actor);
              }
            }
            speedState.surviveSpecialCaps = special;
          }
          this._applyVehicleSpeedControl(speedState);
        }
        if (pack) this.configurePackDriver(command);
        else if (command.learn) pursuit.learner = this.arcadeLearner ??= createArcadeLearner(this.config.seed);
        pursuit.resumeMode = resumeMode;
        pursuit.resumeTrip = resumeTrip;
        const outsideStartBlock = pursuit.exits.filter(exit =>
          distance(exit, this.player) >= 30 + pursuit.level * 6);
        if (outsideStartBlock.length) pursuit.exits = outsideStartBlock;
        this.player.path = [];
        this.player.parking = null;
        this.player.cursor = 0;
        this.routeRevision++;
        this.mode = pursuit.gta ? "manual" : "auto";
      } else {
        if (this.pursuit?.phase !== "running" && !this.pursuit?.reviewUntilTick)
          throw new Error("No running street pursuit");
        if (this.pursuit.survival && !canEndSurvival(this))
          throw new Error("Move clear of the obstacle before ending Ghost mode.");
        this.pursuit.learner?.interrupt();
        endStreetPursuit(this);
        this.resumeStreetDrive();
      }
      if (record) {
        const config = this.pursuit?.gta?.config;
        const recorded = command.type === "street-pursuit-start" && config?.ruleset === "dispatch-v1"
          ? { ...command, config } : command;
        this.events.push({ tick: this.tick, command: structuredClone(recorded) });
      }
      return true;
    }
    if (command.type === "pursuit-use") {
      if (this.pursuit?.phase !== "running" || !this.pursuit.survival?.held || this.pursuit.survival.fireQueued)
        return false;
      this.pursuit.survival.fireQueued = true;
      if (record) this.events.push({ tick: this.tick, command: { type: "pursuit-use" } });
      return true;
    }
    if (command.type === "pursuit-driver-physics") {
      if (typeof command.active !== "boolean" ||
          Object.keys(command).some((key) => key !== "type" && key !== "active"))
        throw new TypeError("Pursuit driver physics requires an explicit active boolean");
      if (this.environment !== "metro" || this.pursuit?.phase !== "running")
        throw new Error("Driver physics is only available during a running City pursuit");
      this.pursuit.frozenActuatorEnabled = command.active;
      if (record) this.events.push({ tick: this.tick, command: { type: command.type, active: command.active } });
      return true;
    }
    if (["pursuit-run", "pursuit-drive", "pursuit-policy"].includes(command.type)) {
      if (!this.pursuit) throw new Error("Pursuit controls are only available in the pursuit mode");
      if (this.environment === "metro" &&
          (command.type !== "pursuit-drive" || this.pursuit.phase !== "running"))
        throw new Error("Use City street pursuit controls for this event");
      if (command.type === "pursuit-run") {
        if (this.pursuit.phase !== "ready") throw new Error("Reset the pursuit before starting a new run");
        validatePracticeCommand(command, this.pursuit.packLab, this.pursuit.packLab);
        if (this.pursuit.packLab) {
          this.configurePackDriver(command);
          startPackDrill(this);
        }
        this.pursuit.phase = "running";
      } else if (command.type === "pursuit-drive") {
        const rawAction = command.action !== undefined
          ? command.action
          : Object.hasOwn(command, "steer")
            ? {
                steer: command.steer,
                throttle: command.throttle,
                brake: command.brake,
                gear: command.gear,
                ...(Object.hasOwn(command, "nitro") ? { nitro: command.nitro } : {}),
              }
            : undefined;
        const action = validatePursuitAction(rawAction);
        const hasGoal = Object.hasOwn(command, "sensorEscapeGoal");
        const hasHold = Object.hasOwn(command, "pedestrianNitroHold");
        if (hasGoal || hasHold) {
          if (this.config.cityIntegrity !== CITY_INTEGRITY_V1 ||
              this.pursuit.gta?.config.ruleset !== "dispatch-v1")
            throw new Error("Recorded planner state requires a versioned City Dispatch run");
          if (hasHold && typeof command.pedestrianNitroHold !== "boolean")
            throw new TypeError("Recorded pedestrian nitro hold must be boolean");
          if (hasGoal)
            this.pursuit.gta.escapeGoal = validateRecordedSensorEscapeGoal(command.sensorEscapeGoal, this.tick);
          if (hasHold) this.player.nitroSuppressedByPedestrian = command.pedestrianNitroHold;
        }
        this.pursuit.manualAction = { ...action };
      } else {
        this.pursuit.policy = command.weights === null ? null : structuredClone(validatePursuitPolicy(command.weights));
        this.pursuit.nextDecisionTick = 0;
      }
      if (record) this.events.push({ tick: this.tick, command: structuredClone(command) });
      return true;
    }
    if (command.type === "district-run") {
      if (!this.districtCase || this.districtCase.id === "ambient" || this.districtCase.phase !== "ready")
        throw new Error("Select and reset a district encounter before running it.");
      const path = this.planDistrictTrip(this.player, this.districtCase.goal);
      if (!path.length) throw new Error("The district encounter goal is not reachable.");
      this.player.path = path;
      this.player.cursor = 0;
      this.player.parking = { ...this.districtCase.goal };
      this.destination = { ...this.districtCase.goal, name: "District encounter" };
      this.districtCase.phase = "running";
      this.districtCase.startedTick = this.tick;
      this.mode = "auto";
      if (record) this.events.push({ tick: this.tick, command: structuredClone(command) });
      return true;
    }
    if (command.type === "pedestrian-motion") {
      if (!["city", "lab", "egypt", "metro"].includes(this.environment)
          || (this.districtCase && this.districtCase.id !== "ambient"))
        throw new Error("Human motion controls are unavailable in fixed Vision and vehicle fixtures.");
      if (Object.keys(command).some((key) => !["type", "id", "mode"].includes(key)))
        throw new Error("Human motion accepts only a person ID and an explicit motion mode.");
      const person = this.actors.find((actor) => actor.id === command.id && actor.type === "pedestrian");
      if (!person) throw new Error("The requested person is not in this world.");
      if (!setPedestrianMotionMode(person, command.mode))
        throw new Error("Choose ambient, walk, jog or stop for an ordinary person.");
      if (record) this.events.push({ tick: this.tick, command: structuredClone(command) });
      return true;
    }
    if (command.type === "visual-observation") {
      this.visualPredictor.observe(structuredClone(command.result));
      if (record) this.events.push({ tick: this.tick, command: structuredClone(command) });
      return true;
    }
    if (command.type === "visual-reset") {
      this.visualPredictor.reset(command.streamId);
      if (record) this.events.push({ tick: this.tick, command: structuredClone(command) });
      return true;
    }
    if (command.type === "visual-mode") {
      if (!["vision-first", "sensors-only"].includes(command.mode))
        throw new Error("Unknown visual driving mode");
      this.visualMode = command.mode;
      if (record) this.events.push({ tick: this.tick, command: structuredClone(command) });
      return true;
    }
    if (command.type === "vision-run") {
      if (!this.visionLab || this.visionLab.phase !== "ready") return false;
      this.visionLab.phase = "running";
      this.visionLab.startedTick = this.tick;
      this.input = { targetSpeed: this.visionLab.requestedSpeedMps, steer: 0 };
      if (record) this.events.push({ tick: this.tick, command: structuredClone(command) });
      return true;
    }
    if (command.type === "vehicle-test") {
      if (this.environment !== "vehicle") return false;
      if (command.operation === "reset") {
        if (record)
          this.events.push({ tick: this.tick, command: structuredClone(command) });
        this.mode = "manual";
        this.input = { targetSpeed: 0, steer: 0 };
        const resetModel =
          this.player.vehicleModel === KING_LONG_MICROBUS_ID
            ? KING_LONG_MICROBUS_ID
            : JETOUR_T2_ID;
        const resetDims = playerVehicleDimensions({ vehicleModel: resetModel });
        const resetMicrobus = resetModel === KING_LONG_MICROBUS_ID;
        const baseLimit = this.config.speedLimit / 3.6;
        Object.assign(this.player, {
          x: vehicleStart.x,
          z: vehicleStart.z,
          y: 0,
          heading: vehicleStart.heading,
          length: resetDims.lengthM,
          width: resetDims.widthM,
          height: resetDims.heightM,
          speed: 0,
          steer: 0,
          path: [],
          parking: null,
          cursor: 0,
          maxSpeed: resetMicrobus ? Math.min(baseLimit, resetDims.maxSpeedMps) : baseLimit,
          spec: cityPlayerSpec(this.config, resetModel),
          vehicle: createVehicleState(resetMicrobus ? { vehicleModel: resetModel } : undefined),
          nitroCharge: 1,
          nitroActive: false,
          nitroIntensity: 0,
          nitroSuppressedByPedestrian: false,
        });
        if (resetMicrobus) {
          this.player.vehicleModel = KING_LONG_MICROBUS_ID;
          this.player.chaseSlipRad = 0;
        } else {
          delete this.player.vehicleModel;
        }
        manualControlMap.delete(this);
        driveNitroMap.delete(this);
        delete this.player.previous;
        clearVehicleMotion(this.player);
        this.destination = null;
        this.routeRevision++;
        Object.assign(this.vehicleTest, {
          phase: "ready",
          maxSpeedMps: 5,
          startedTick: null,
          contactTick: null,
          impact: null,
          error: null,
        });
        this.updateSensors();
        return true;
      }
      if (
        command.operation !== "run" ||
        this.vehicleTest.phase !== "ready"
      )
        return false;
      if (record)
        this.events.push({ tick: this.tick, command: structuredClone(command) });
      if (
        Math.abs(this.player.speed) > 0.01 ||
        Math.abs(this.player.steer) > 0.01 ||
        distance(this.player, vehicleStart) > 0.05 ||
        Math.abs(angleDelta(this.player.heading, vehicleStart.heading)) > 0.01 ||
        this.player.vehicle.damage.total > 0
      ) {
        this.vehicleTest.error = "Stop and reset the car at the marked start before running";
        return false;
      }
      const heavy = command.heavy === true;
      if (command.heavy !== undefined && typeof command.heavy !== "boolean") return false;
      this.mode = "manual";
      this.input = { targetSpeed: 0, steer: 0 };
      this.player.path = [];
      this.player.parking = null;
      this.player.cursor = 0;
      this.destination = null;
      this.routeRevision++;
      if (heavy) {
        this.player.maxSpeed = Math.max(this.player.maxSpeed, 15.5);
        this.player.spec = { ...this.player.spec, acceleration: 10.4 };
      }
      Object.assign(this.vehicleTest, {
        phase: "running",
        maxSpeedMps: heavy ? 15 : 5,
        startedTick: this.tick,
        error: null,
      });
      return true;
    }
    if (command.type === "spawn-crowd-ahead") {
      if (command.layout !== undefined && command.layout !== "dispersed-cohorts-v1")
        throw new Error("Unsupported crowd layout");
      if (["vision", "vehicle"].includes(this.environment)) return false;
      const count = clamp(
        Math.round(Number.isFinite(Number(command.count)) ? Number(command.count) : 20),
        1,
        40,
      );
      spawnCrowdAhead(this, count, { layout: command.layout });
      if (this.terrain && this.lastCrowdSpawn?.ids?.length) {
        for (const id of this.lastCrowdSpawn.ids) {
          const spawned = this.actors.find((actor) => actor.id === id);
          if (spawned) actorTerrainMap.set(spawned, this.terrain);
        }
      }
      if (record) {
        this.events.push({ tick: this.tick, command: { type: "spawn-crowd-ahead", count,
          ...(command.layout === undefined ? {} : { layout: command.layout }) } });
      }
      return true;
    }
    if (command.type === "manual") {
      if (this.vehicleTest?.phase === "running") return false;
      this.setManualControl(command);
      if (record) {
        this.events.push({ tick: this.tick, command: structuredClone(command) });
      }
      return true;
    }
    if (
      this.vehicleTest?.phase === "running" &&
      ["drive", "mode", "destination", "scenario"].includes(command.type)
    )
      return false;
    if (this.environment === "metro" && (this.pursuit?.phase === "running" || this.pursuit?.reviewUntilTick) &&
        (command.type === "destination" || (command.type === "mode" && command.mode === "auto" &&
          this.player.vehicleModel === KING_LONG_MICROBUS_ID)))
      return false;
    if (
      this.config?.manualDriveProfile === LIVE_MANUAL_DRIVE_PROFILE &&
      command.type === "mode" &&
      command.mode === "auto" &&
      this.environment === "metro" &&
      this.pursuit?.phase !== "running" &&
      (this.player.curbSupportId || !bodyOnRoad(this.player, this.roads))
    )
      return false;
    if (command.type === "policy" && command.weights)
      validatePolicy(command.weights);
    if (record)
      this.events.push({ tick: this.tick, command: structuredClone(command) });
    if (command.type === "drive") {
      const speedState = vehicleSpeedControlMap.get(this);
      if (speedState) {
        const emgRun = getActiveEmergencyScenarioRun(this);
        if (emgRun !== speedState.lastEmgRun) {
          this._applyVehicleSpeedControl(speedState);
        }
      }
      manualControlMap.delete(this);
      const rawTargetSpeed = Number(command.targetSpeed) || 0;
      const microbus = this.player.vehicleModel === KING_LONG_MICROBUS_ID;
      const clampedSteer = clamp(
        Number(command.steer) || 0,
        -(microbus ? this.player.spec.maxSteer : VEHICLE.maxSteer),
        microbus ? this.player.spec.maxSteer : VEHICLE.maxSteer,
      );
      const coasting = Boolean(command.coasting);
      const brakeHeld = Boolean(command.brakeHeld);
      if (command.nitro !== undefined) {
        const nitro = command.nitro ? clamp(Number(command.nitro) || 0, 0, 1) : 0;
        const maxSteer = this.player.spec?.maxSteer ?? VEHICLE.maxSteer;
        const action = {
          steer: clamp(clampedSteer / maxSteer, -1, 1),
          throttle: rawTargetSpeed > 0 && !coasting && !brakeHeld ? 1 : 0,
          brake: brakeHeld ? 1 : 0,
          gear: rawTargetSpeed < 0 ? -1 : 1,
          nitro,
        };
        driveNitroMap.set(this, action);
        if (this.pursuit?.phase === "running") {
          this.pursuit.manualAction = { ...action };
        }
      } else {
        driveNitroMap.delete(this);
      }
      const maxReverse = this.player.spec?.manualDriveProfile === LIVE_MANUAL_DRIVE_PROFILE
        ? (this.player.spec?.liveManualReverseSpeed ?? (microbus ? this.player.spec.reverseSpeed : 2.5))
        : (microbus ? this.player.spec.reverseSpeed : 2.5);
      this.input = {
        targetSpeed: clamp(
          rawTargetSpeed,
          -maxReverse,
          this.player.maxSpeed,
        ),
        steer: clampedSteer,
        ...(coasting ? { coasting: true } : {}),
        ...(brakeHeld ? { brakeHeld: true } : {}),
      };
    }
    if (command.type === "mode") {
      this.mode = command.mode === "auto" ? "auto" : "manual";
      if (this.mode === "auto") {
        manualControlMap.delete(this);
        driveNitroMap.delete(this);
      }
    }
    if (command.type === "policy") {
      this.policy = command.weights ? validatePolicy(command.weights) : null;
      return true;
    }
    if (command.type === "stop") {
      if (this.vehicleTest?.phase === "running") {
        this.vehicleTest.phase = "ready";
        this.vehicleTest.error = "Test stopped; reset the car before another run";
      }
      if (this.visionLab && this.visionLab.phase !== "complete") {
        this.visionLab.error = "Driver stopped this bounded test. Reset to run again.";
        if (this.player.speed === 0) this.visionLab.phase = "complete";
      }
      this.mode = "manual";
      manualControlMap.delete(this);
      driveNitroMap.delete(this);
      this.input = { targetSpeed: 0, steer: 0 };
      if (Math.abs(this.player.speed) < 1e-8) clearVehicleMotion(this.player);
      this.player.path = [];
      this.player.parking = null;
      this.player.cursor = 0;
      this.destination = null;
      this.routeRevision++;
    }
    if (command.type === "scenario") return triggerScenario(this, command.kind);
    if (
      command.type === "destination" &&
      Number.isFinite(command.place?.x) &&
      Number.isFinite(command.place?.z)
    ) {
      const arrival =
        this.environment === "city" ? planArrival(this, command.place) : null;
      const path =
        arrival?.path ??
        (this.district
          ? this.planDistrictTrip(this.player, command.place)
          : this.environment === "lab"
          ? planNavigation(this.graph, this.player, command.place, this.actors)
          : []);
      if (path.length) {
        this.destination = { ...command.place };
        if (this.district) freezePath(path);
        this.player.path = path;
        this.player.parking = this.district ? { ...command.place } : arrival?.parking ?? null;
        this.player.cursor = 0;
        this.mode = "auto";
        this.routeRevision++;
        return true;
      }
      this.player.reason = "no-route";
      return false;
    }
    return true;
  }
  // Predict vehicles in the intended corridor, rather than braking for an
  // inflated circle around everything, including traffic in the opposite lane.
  safeSpeed(car, command, usePlannedPath = true) {
    return safeSpeed(this, car, command, usePlannedPath);
  }
  /**
   * Passive emergency protection of the human-driven player for paths that own the player's physics
   * themselves (pursuits). Only active with the emergency-intelligence profile; otherwise the command is unchanged.
   */
  protectManualCommand(actor, command) {
    if (actor !== this.player || this.mode !== "manual" || this.config?.emergencyIntelligenceProfile !== EMERGENCY_INTELLIGENCE_VERSION) {
      return command;
    }
    return stepLiveWorldEmergencySession(this, actor, command);
  }
  pedestrianMotion(p) {
    return pedestrianMotion(this, p);
  }
  planDistrictTrip(body, goal) {
    const district = this.config.cityIntegrity === CITY_INTEGRITY_V1 && this.district.statics !== this.statics
      ? { ...this.district, statics: this.statics }
      : this.district;
    const options =
      this.config.cityIntegrity === CITY_INTEGRITY_V1 ||
      this.config.manualDriveProfile === LIVE_MANUAL_DRIVE_PROFILE
        ? { ...this.config, mode: this.mode, player: this.player }
        : this.config;
    return planDistrictRoute(district, body, goal, this.actors, options);
  }
  districtDrivingCommand(actor, requested, ownMotion, nowS, usePlannedPath = true) {
    const liveManualPlayer =
      this.config?.manualDriveProfile === LIVE_MANUAL_DRIVE_PROFILE &&
      actor === this.player &&
      this.mode === "manual";
    if (liveManualPlayer) initializeDistrictActor(this, actor);
    const speedState = !liveManualPlayer && actor === this.player ? vehicleSpeedControlMap.get(this) : null;
    const swapPlayerRoads = Boolean(
      speedState &&
      this.district &&
      speedState.playerDrivingRoads &&
      speedState.playerDrivingRoads !== this.district.drivingRoads,
    );
    let behavior;
    if (liveManualPlayer) {
      behavior = {
        ...requested,
        reason: requested.reason ?? manualDriveReason(actor, requested),
        blockedBy: requested.blockedBy ?? null,
      };
    } else if (swapPlayerRoads) {
      const prevRoads = this.district.drivingRoads;
      this.district.drivingRoads = speedState.playerDrivingRoads;
      try {
        behavior = capCityEncounter(this, actor, districtTrafficCommand(this, actor, requested));
      } finally {
        this.district.drivingRoads = prevRoads;
      }
    } else {
      behavior = capCityEncounter(this, actor, districtTrafficCommand(this, actor, requested));
    }
    const previousState = this.districtSpeedState;
    const predictive = actor === this.player && this.mode === "auto";
    const composed = predictive ? composeDistrictSpeed(behavior, {
      visual: decideDistrictVisualSpeed({
        visual: this.visualState, ego: ownMotion, requestedSpeedMps: Math.max(0, behavior.targetSpeed),
        nowS, visionRequired: this.visualMode === "vision-first", previousState,
        cityLead: this.config.cityVersion >= 3,
        trackerVersion: this.visualPredictor.trackerVersion,
      }),
      map: mappedDistrictSpeed({ zones: this.district.cautionZones, ego: ownMotion }),
      dt: STEP, previousState,
    }) : behavior;
    if (predictive) this.districtSpeedState = composed.nextState;
    let safe = this.safeSpeed(actor, composed, usePlannedPath);
    let manualBlockedPed = false;
    if (liveManualPlayer) {
      manualBlockedPed = Boolean(
        safe.blockedBy && this.actors.some((a) => a.id === safe.blockedBy && a.type === "pedestrian"),
      );
      if (manualBlockedPed) {
        const aebReduced = Math.abs(safe.targetSpeed) < Math.abs(composed.targetSpeed) - 0.05;
        safe = {
          ...composed,
          targetSpeed: safe.targetSpeed,
          decelerationMps2: Math.min(actor.spec?.braking ?? VEHICLE.braking, actor.spec?.braking ?? 6.2),
          reason: aebReduced ? "pedestrian-aeb" : composed.reason,
          blockedBy: safe.blockedBy,
        };
      } else {
        safe = composed;
      }
    } else if (actor === this.player && this.mode === "manual" &&
        this.statics.some(site => site.id === safe.blockedBy && (site.propImpact || site.kind === FLYOVER_WALL))) {
      safe = composed;
    }
    const command = attributeDistrictApplied({ requested, behavior, composed, safe });
    if (liveManualPlayer && manualBlockedPed && Math.abs(safe.targetSpeed) < Math.abs(composed.targetSpeed) - 0.05) {
      command.targetSpeed = safe.targetSpeed;
      command.decelerationMps2 = safe.decelerationMps2;
      command.reason = "pedestrian-aeb";
      command.blockedBy = safe.blockedBy;
      command.districtSources = {
        ...command.districtSources,
        finalMps: safe.targetSpeed,
        appliedSource: "physical-guard",
      };
      delete command.coasting;
    } else {
      if (requested.coasting) command.coasting = true;
      if (requested.brakeHeld) command.brakeHeld = true;
    }
    if (requested.brakeHeld) command.brakeHeld = true;
    if (requested.manualDrive) command.manualDrive = true;
    actor.districtSources = command.districtSources;
    if (actor === this.player && this.districtCase && this.districtCase.id !== "ambient") {
      if (safe.targetSpeed < composed.targetSpeed - 0.05 && this.districtCase.firstReactiveBrakeS === null)
        this.districtCase.firstReactiveBrakeS = nowS;
      if (["camera-pixels", "both"].includes(command.districtSources?.appliedSource)
          && command.targetSpeed === 0 && this.districtCase.firstVisualBrakeS === null)
        this.districtCase.firstVisualBrakeS = nowS;
    }
    return command;
  }
  resumeStreetDrive() {
    this.mode = this.pursuit.resumeMode;
    this.input = { targetSpeed: 0, steer: 0 };
    const speedState = vehicleSpeedControlMap.get(this);
    if (speedState) {
      speedState.baseChaseMaxSpeed = null;
      speedState.baseChaseSpec = null;
      speedState.surviveSpecialCaps = null;
      this._applyVehicleSpeedControl(speedState);
    }
    const goal = this.destination;
    const path = goal && this.pursuit.resumeTrip ? this.planDistrictTrip(this.player, goal) : [];
    this.player.path = path;
    this.player.cursor = 0;
    this.player.parking = path.length ? { ...goal } : null;
    this.pursuit.tripResumed = path.length > 0;
    this.routeRevision++;
    if (this.pursuit.resumeTrip && !path.length) this.player.reason = "no-route";
  }
  configurePackDriver(command) {
    const pursuit = this.pursuit;
    const checkpoint = command.checkpoint ?? (isCityHunt(pursuit.variant) ? starterPackPolicy() : null);
    if (command.learn) {
      pursuit.driver = "training";
      pursuit.learner = createPackLearner(this.config.seed, checkpoint, true);
    } else if (checkpoint) {
      pursuit.driver = command.checkpoint ? command.localPolicy === true ? "local-policy" : "lab-policy" : "starter";
      pursuit.learner = createPackLearner(this.config.seed, checkpoint, false);
    }
  }
  followTrafficTrip(actor) {
    if (!actor.path.length && (crazyTrafficResumeDue(actor, this.tick) ?? (this.tick % 120 === 0))) this.assignTrafficRoute(actor);
    freezePath(actor.path);
    const remCap = (this.config.cityVersion ?? 0) >= 5 ? ((actor.maxSpeed ?? 15) ** 2) / 4 + 6 : Infinity;
    let command = followPath(actor, actor.path, actor.cursor, false, remCap);
    actor.cursor = command.cursor;
    if (actor.path.length && command.remaining < 1.5) {
      this.metrics.trafficTrips++;
      this.assignTrafficRoute(actor);
      freezePath(actor.path);
      command = followPath(actor, actor.path, 0, false, remCap);
    }
    return command;
  }
  assaultCrazySafetyCommand(actor, requested) {
    const command = requested ?? { steer: 0, targetSpeed: 0 };
    const speed = command.targetSpeed ?? 0;
    const braking = actor.spec?.braking ?? VEHICLE.braking;
    const maxSteer = actor.spec?.maxSteer ?? VEHICLE.maxSteer;
    if (speed < 0) {
      const revProbe = vehicleProbeInto(actor, Math.min(-1.5, actor.speed ?? 0), assaultProbe);
      assaultTrial.steer = command.steer;
      assaultTrial.targetSpeed = speed;
      const nearActors = this.actorIndex.nearInto(actor, 6.5, _safetyActorsScratch);
      for (let step = 1; step <= 4; step++) {
        integrateVehicle(revProbe, assaultTrial, 0.10, revProbe);
        for (let i = 0; i < nearActors.length; i++) {
          const other = nearActors[i];
          if (other !== actor && other.type === "pedestrian" && overlaps(revProbe, other, 0.55)) {
            return { ...command, targetSpeed: 0, decelerationMps2: braking, reason: "pedestrian-aeb", blockedBy: other.id };
          }
        }
      }
      return command;
    }
    if (speed <= 0) return command;

    const curSpeed = Math.max(0, actor.speed ?? 0);
    const checkSpeed = Math.max(curSpeed, Math.min(speed, curSpeed + 0.16 * (actor.spec?.acceleration ?? VEHICLE.acceleration)));
    const stopReach = actor.length * 0.5 + checkSpeed * 0.16 + (checkSpeed * checkSpeed) / (2 * braking) + 3.6;
    const nearActors = this.actorIndex.nearInto(actor, stopReach + 4, _safetyActorsScratch);
    const nearPeds = _safetyPedsScratch;
    nearPeds.length = 0;
    for (let i = 0; i < nearActors.length; i++) {
      const body = nearActors[i];
      if (body && body !== actor && body.type === "pedestrian") nearPeds.push(body);
    }
    if (nearPeds.length > 0) {
      const pedProbe = vehicleProbeInto(actor, curSpeed, assaultProbe);
      const horizonS = Math.min(2.2, 0.22 + checkSpeed / braking);
      const slowCmd = assaultSlow;
      slowCmd.steer = command.steer;
      slowCmd.decelerationMps2 = braking;
      const pedPose = assaultPedProbe;
      for (let t = 0.10; t <= horizonS; t += 0.10) {
        integrateVehicle(pedProbe, t <= 0.12 ? command : slowCmd, 0.10, pedProbe);
        const lookT = Math.min(t, 1.25);
        for (let p = 0; p < nearPeds.length; p++) {
          const ped = nearPeds[p];
          if (Math.abs(ped.x - pedProbe.x) > 7.5 || Math.abs(ped.z - pedProbe.z) > 7.5) continue;
          pedPose.radius = ped.radius ?? 0.34;
          const pdx = Math.sin(ped.heading ?? 0) * (ped.speed ?? 0) * lookT;
          const pdz = Math.cos(ped.heading ?? 0) * (ped.speed ?? 0) * lookT;
          for (const frac of assaultFractions) {
            pedPose.x = ped.x + pdx * frac;
            pedPose.z = ped.z + pdz * frac;
            if (overlaps(pedProbe, pedPose, 0.55)) {
              return {
                ...command,
                targetSpeed: 0,
                decelerationMps2: braking,
                reason: "pedestrian-aeb",
                blockedBy: ped.id,
              };
            }
          }
        }
      }
    }

    const staticLook = Math.max(12, checkSpeed * 0.85);
    const nearStatics = this.staticIndex.nearInto(actor, staticLook + (this.staticIndex.maxHalfDiag || 24) + 4, _safetyStaticsScratch);
    const curb = this.pursuit?.gta?.curb;
    const supported = pose => bodyOnRoad(pose, this.roads, 0.18) ||
      (curb && isPoseSupportedWithCurbs(curb, this.roads, pose));
    const stProbe = vehicleProbeInto(actor, Math.max(curSpeed, 8), assaultProbe);
    let hitStaticAt = Infinity;
    let travelM = 0;
    for (let step = 1; step <= 6; step++) {
      const prevX = stProbe.x, prevZ = stProbe.z;
      integrateVehicle(stProbe, command, 0.13, stProbe);
      travelM += Math.hypot(stProbe.x - prevX, stProbe.z - prevZ);
      let hit = !supported(stProbe);
      if (!hit) {
        for (let s = 0; s < nearStatics.length; s++) {
          const st = nearStatics[s];
          if (!st.propImpact && overlaps(stProbe, st, 0.16)) {
            hit = true;
            break;
          }
        }
      }
      if (hit) {
        hitStaticAt = travelM;
        break;
      }
    }

    if (hitStaticAt < Infinity) {
      const offsets = [-0.22, 0.22, -0.42, 0.42, -command.steer];
      for (let o = 0; o < offsets.length; o++) {
        const altSteer = clamp(command.steer + offsets[o], -maxSteer, maxSteer);
        const altSpeed = Math.min(speed, 19);
        const altProbe = vehicleProbeInto(actor, Math.max(curSpeed, 8), assaultProbe);
        assaultTrial.steer = altSteer;
        assaultTrial.targetSpeed = altSpeed;
        let altClear = true;
        for (let step = 1; step <= 6; step++) {
          integrateVehicle(altProbe, assaultTrial, 0.13, altProbe);
          if (!supported(altProbe)) { altClear = false; break; }
          for (let s = 0; s < nearStatics.length; s++) {
            const st = nearStatics[s];
            if (!st.propImpact && overlaps(altProbe, st, 0.16)) { altClear = false; break; }
          }
          if (!altClear) break;
          for (let p = 0; p < nearPeds.length; p++) {
            if (overlaps(altProbe, nearPeds[p], 0.85)) { altClear = false; break; }
          }
          if (!altClear) break;
        }
        if (altClear) {
          return { ...command, steer: altSteer, targetSpeed: altSpeed };
        }
      }
      const safeWallSpeed = Math.sqrt(Math.max(0, (hitStaticAt - 1.2) * 2 * braking));
      if (safeWallSpeed < speed) {
        return { ...command, targetSpeed: safeWallSpeed, decelerationMps2: braking, reason: "wall-guard" };
      }
    }

    return command;
  }
  stepPursuitMode(ownMotion = null, nowS = null) {
    const pursuit = this.pursuit;
    const street = this.environment === "metro";
    const learner = pursuit.learner;
    let action = pursuit.manualAction ?? PURSUIT_STOP;
    if (this.mode === "auto") {
      if (!pursuit.decision || this.tick >= (pursuit.nextDecisionTick ?? 0)) {
        const observed = observePursuit(this);
        if (street) observed.street = true;
        if (pursuit.response) observed.cinematic = true;
        if (pursuit.variant === "arcade") observed.arcade = true;
        if (isPackPursuit(pursuit.variant)) observed.pack = true;
        if (street && usesRushPace(pursuit.variant)) observed.rush = true;
        if (this.tick >= (pursuit.nextRouteTick ?? 0)) {
          const previous = pursuit.route;
          pursuit.route = street ? selectStreetPursuitRoute(observed, this.district, previous) :
            selectPursuitRoute(observed, previous);
          if (previous?.id !== pursuit.route?.id) pursuit.routeChanges = (pursuit.routeChanges ?? 0) + 1;
          this.player.path = pursuit.route?.path ?? [];
          if (street) freezePath(this.player.path);
          this.routeRevision++;
          pursuit.nextRouteTick = this.tick + (observed.rush ? 42 : street ? 60 : 36);
        }
        pursuit.decision = decidePursuit(observed, pursuit.route, learner?.weights ?? pursuit.policy,
          learner?.choose ?? pursuit.trainingChoice);
        if (typeof pursuit.decision?.nitroSuppressedByPedestrian === "boolean") {
          this.player.nitroSuppressedByPedestrian = pursuit.decision.nitroSuppressedByPedestrian;
        }
        if (isCityHunt(pursuit.variant)) pursuit.recovery = pursuit.decision.recovery ?? null;
        learner?.record(pursuit.decision, pursuit.metrics);
        pursuit.nextDecisionTick = this.tick + PURSUIT_DECISION_TICKS;
      }
      action = pursuit.decision.action;
    } else {
      pursuit.decision = null;
      if (isCityHunt(pursuit.variant)) pursuit.recovery = null;
      learner?.interrupt();
      if (pursuit.survival && !action.brake && action.gear === 1)
        action = { ...action, throttle: 1 };
    }
    if (!street) {
      stepPursuit(this, action);
      if (pursuit.phase !== "running") learner?.finish(pursuit.metrics, pursuit.phase);
      return;
    }
    if (!usesRushPace(pursuit.variant)) this.actorIndex = acquireWorldActorIndex(this, this.actors);
    const metroV5PursuitLod = (this.config.cityVersion ?? 0) >= 5 && this.environment === "metro";
    updateDistrictTraffic(this);
    const targetBlocker = pursuit.response?.dispatch
      ? target => queryPooledWalkTargetBlocker(this, this.actors, target)
      : undefined;
    const pxPursuit = this.player?.x ?? 0;
    const pzPursuit = this.player?.z ?? 0;
    const cityIntegrity = this.config.cityIntegrity === CITY_INTEGRITY_V1;
    stepPursuit(this, action, {
      pedestrianMotion: actor => {
        if (pursuit.crazy) {
          const motion = crazyPedestrianMotion(this, actor);
          if (motion) return motion;
        }
        if (isCrowdAheadPedestrian(actor)) return pedestrianMotion(this, cityIntegrity ? { ...actor } : actor, true);
        const explicitMotionActor = cityIntegrity && Boolean(actor.motionMode && actor.motionMode !== "ambient");
        if (metroV5PursuitLod && !explicitMotionActor) {
          const distSq = (actor.x - pxPursuit) ** 2 + (actor.z - pzPursuit) ** 2;
          if (distSq > 65 * 65 && actor.motionMode !== "stop") {
            const idStr = actor.id ?? "";
            const mask = distSq > 120 * 120 ? 7 : 3;
            if (((this.tick + (idStr.charCodeAt(idStr.length - 1) || 0)) & mask) !== 0) {
              const walkRef = actor.walkRoute?.[0] ?? actor.target;
              const canAdvance = walkRef && (actor.pause ?? 0) === 0 &&
                (actor.speed > 0 || (cityIntegrity && (actor.motionMode === "jog" || actor.motionMode === "walk" ||
                  actor.reason === "walking" || actor.reason === "crossing" || actor.reason === "district-parallel"))) &&
                actor.reason !== "blocked" && (!cityIntegrity || actor.reason !== "occupied") &&
                (walkRef.x - actor.x) ** 2 + (walkRef.z - actor.z) ** 2 > 0.64;
              if (!canAdvance && actor.speed === 0) {
                return coarsePursuitPedPose(actor, true, actor.x, actor.z, actor.heading, 0, 0, 0);
              }
              if (canAdvance) {
                const body = actor.body;
                const desiredH = cityIntegrity
                  ? (actor.walkHeading ?? Math.atan2(walkRef.x - actor.x, walkRef.z - actor.z))
                  : Math.atan2(walkRef.x - actor.x, walkRef.z - actor.z);
                const maxTurn = (body?.maxTurnRateRadS ?? 4.2) * STEP;
                const nextH = actor.heading + clamp(angleDelta(desiredH, actor.heading), -maxTurn, maxTurn);
                let nextSpeed = actor.speed;
                if (cityIntegrity) {
                  const baseWalk = clamp(
                    Number.isFinite(actor.walkSpeed) ? actor.walkSpeed : (body?.walkSpeedMps ?? 1.35),
                    0, 3.2,
                  );
                  const reqSpeed = actor.motionMode === "jog"
                    ? Math.max(baseWalk, body?.jogSpeedMps ?? 2.4) : baseWalk;
                  const turnErr = Math.abs(angleDelta(desiredH, nextH));
                  const targetSpeed = reqSpeed * Math.max(0, Math.cos(turnErr)) ** 3;
                  nextSpeed = clamp(
                    targetSpeed,
                    Math.max(0, actor.speed - (body?.maxDecelerationMps2 ?? 2.4) * STEP),
                    actor.speed + (body?.maxAccelerationMps2 ?? 1.8) * STEP,
                  );
                }
                const stepM = nextSpeed * STEP;
                return coarsePursuitPedPose(actor, false,
                  actor.x + Math.sin(nextH) * stepM, actor.z + Math.cos(nextH) * stepM, nextH, nextSpeed,
                  (nextSpeed - actor.speed) / STEP, angleDelta(nextH, actor.heading) / STEP);
              }
            }
          }
        }
        return stepDistrictPedestrian(this, actor, targetBlocker, true);
      },
      vehicleCommand: (actor, requested) => {
        if (pursuit.gta && (pursuit.patrols.has(actor) ||
            (actor === this.player && (this.mode === "manual" || pursuit.frozenDriver?.status === "active"))))
          return requested;
        if (actor.pursuitRole === "police") return districtTrafficCommand(this, actor, requested);
        const command = requested ?? crazyVehicleCommand(this, actor) ?? this.followTrafficTrip(actor);
        if (pursuit.crazy?.mode === METRO_CRAZY_ASSAULT && pursuit.crazy.cars.has(actor)) {
          return this.assaultCrazySafetyCommand(actor, command);
        }
        return this.districtDrivingCommand(actor, command, ownMotion, nowS,
          actor !== this.player && command.reason !== "crazy-tail");
      },
    });
    if (pursuit.phase !== "running") {
      learner?.finish(pursuit.metrics, pursuit.phase);
      if (!pursuit.reviewUntilTick) this.resumeStreetDrive();
    }
  }
  step() {
    const speedState = vehicleSpeedControlMap.get(this);
    if (speedState && !(this.pursuit?.phase === "running" && this.pursuit.gta)) {
      const emgRun = getActiveEmergencyScenarioRun(this);
      if (emgRun !== speedState.lastEmgRun) {
        this._applyVehicleSpeedControl(speedState);
      }
    }
    if (this.pursuit?.gta && this.pursuit.phase !== "running") this.pursuit.stepEvents.length = 0;
    if (stepPackReview(this)) return;
    if (this.environment === "pursuit" && this.pursuit.phase !== "running") return;
    if (this.visionLab && this.visionLab.phase !== "running") return;
    if (this.districtCase && this.districtCase.id !== "ambient" && this.districtCase.phase !== "running") return;
    const nowS = this.tick * STEP;
    const cityIntegrity = this.config.cityIntegrity === CITY_INTEGRITY_V1;
    const singleRoadMargin = cityIntegrity ? 0.08 : 0;
    const ownMotion = {
      x: this.player.x, z: this.player.z, headingRad: this.player.heading,
      speedMps: this.player.speed, lengthM: this.player.length, widthM: this.player.width,
    };
    this.visualState = this.visualPredictor.snapshot(nowS, ownMotion);
    this.visualDecision = this.visualState.decision;
    if (this._activeJoltActors?.size) {
      let parkedDisplaced = false;
      const scrubEnabled = this.config?.interactionProfile === WHEEL_SCRUB_MODE;
      for (const jolted of this._activeJoltActors) {
        const res = stepActorImpactReaction(jolted, STEP);
        if (
          scrubEnabled &&
          jolted.kind === "parked-vehicle" &&
          res.stictionBroken &&
          (Math.abs(res.lateralPushMps) > 0.04 ||
            Math.abs(res.longitudinalPushMps) > 0.04 ||
            Math.abs(res.yawPushRadS) > 0.03)
        ) {
          // Above static breakaway (closing >= 1.35 m/s), parked vehicles skid & skew under Coulomb tire-ground friction!
          const nextH = (jolted.heading ?? 0) + res.yawPushRadS * STEP;
          const sH = Math.sin(nextH);
          const cH = Math.cos(nextH);
          const cand = collisionPoseInto(jolted);
          cand.x = jolted.x + (cH * res.lateralPushMps + sH * res.longitudinalPushMps) * STEP;
          cand.z = jolted.z + (-sH * res.lateralPushMps + cH * res.longitudinalPushMps) * STEP;
          cand.heading = nextH;
          const movesAwayOrClear =
            !overlaps(cand, this.player, 0.13) ||
            (distance(cand, this.player) >= distance(jolted, this.player) && !overlaps(cand, this.player, 0.01));
          const nearStatics = contactStatics(this, cand, Math.hypot(cand.width, cand.length) / 2);
          const clearStatics = !nearStatics.some((s) => s !== jolted && overlaps(cand, s));
          const clearActors = !this.actors.some((a) =>
            a !== this.player && overlaps(cand, a, a.type === "pedestrian" ? 0.35 : 0),
          );
          if (movesAwayOrClear && clearStatics && clearActors) {
            jolted.x = cand.x;
            jolted.z = cand.z;
            jolted.heading = cand.heading;
            parkedDisplaced = true;
          }
        }
        if (!res.active) this._activeJoltActors.delete(jolted);
      }
      if (parkedDisplaced) {
        this.staticIndex = new SpatialIndex(this.statics);
      }
    }
    stepCrazyParkingReturns(this);
    if (this.cityEncounters) advanceCityEncounters(this);
    if (this.pursuit?.phase === "running") {
      this.stepPursuitMode(ownMotion, nowS);
      return;
    }
    const chaosOn = this.streetChaos?.active === true;
    if (chaosOn) stepStreetChaos(this);
    const metroV5 = this.environment === "metro" && (this.config?.cityVersion ?? 0) >= 5;
    const ambientMetroV5 = metroV5 && !(this.districtCase && this.districtCase.id !== "ambient");
    if (this.district && (!ambientMetroV5 || (this.tick & 3) === 0)) updateDistrictTraffic(this);
    if (this.environment !== "vehicle") updateScenarios(this);
    this.actorIndex = acquireWorldActorIndex(this, this.actors);
    if (this.junctionGroups.length > 0) this.updateJunctions();
    const playerStartX = this.player.x;
    const playerStartZ = this.player.z;
    const targetBlocker = ambientMetroV5
      ? (target) => queryPooledWalkTargetBlocker(this, this.actors, target)
      : undefined;
    // Old poses are reserved until the tick ends. An accepted move can never
    // tunnel through the position another actor occupied at the start of a tick.
    let reservedInput;
    let movedPosePool = null;
    let movedPoseIdx = 0;
    if (metroV5) {
      movedPosePool = worldMovedPosePool.get(this);
      if (!movedPosePool) {
        movedPosePool = [];
        worldMovedPosePool.set(this, movedPosePool);
      }
      const pool = (this._reservedPosePool ??= []);
      const n = this.actors.length;
      while (pool.length < n) {
        pool.push({
          id: "",
          type: "",
          kind: undefined,
          vehicleKind: undefined,
          spec: null,
          x: 0,
          z: 0,
          heading: 0,
          speed: 0,
          length: undefined,
          width: undefined,
          radius: undefined,
          steer: undefined,
          vehicleModel: undefined,
          giantScale: undefined,
        });
      }
      if (pool.length > n) pool.length = n;
      for (let i = 0; i < n; i++) {
        const src = this.actors[i];
        const dst = pool[i];
        dst.id = src.id;
        dst.type = src.type;
        dst.kind = src.kind;
        dst.vehicleKind = src.vehicleKind;
        dst.spec = src.spec;
        dst.x = src.x;
        dst.z = src.z;
        dst.heading = src.heading;
        dst.speed = src.speed;
        dst.length = src.length;
        dst.width = src.width;
        dst.radius = src.radius;
        if (cityIntegrity) {
          dst.steer = src.steer;
          dst.vehicleModel = src.vehicleModel;
          dst.giantScale = src.giantScale;
        } else {
          dst.steer = undefined;
          dst.vehicleModel = undefined;
          dst.giantScale = undefined;
        }
      }
      reservedInput = pool;
    } else {
      let legacy = legacyStepPoses.get(this);
      if (!legacy) legacyStepPoses.set(this, legacy = { starting: [], moved: [] });
      reservedInput = legacy.starting;
      movedPosePool = legacy.moved;
      for (let i = 0; i < this.actors.length; i++) copyStepPoseInto(this.actors[i], reservedInput[i] ??= {});
      reservedInput.length = this.actors.length;
    }
    const reserved = acquireWorldReservedIndex(this, reservedInput);
    _stepCtx.nowS = nowS;
    _stepCtx.cityIntegrity = cityIntegrity;
    _stepCtx.singleRoadMargin = singleRoadMargin;
    _stepCtx.ownMotion = ownMotion;
    _stepCtx.chaosOn = chaosOn;
    _stepCtx.metroV5 = metroV5;
    _stepCtx.ambientMetroV5 = ambientMetroV5;
    _stepCtx.playerStartX = playerStartX;
    _stepCtx.playerStartZ = playerStartZ;
    _stepCtx.targetBlocker = targetBlocker;
    _stepCtx.reserved = reserved;
    _stepCtx.movedPosePool = movedPosePool;
    _stepCtx.movedPoseIdx = movedPoseIdx;
    const activeEmgRun = metroV5 && !chaosOn ? Boolean(getActiveEmergencyScenarioRun(this)) : false;
    for (let actorIdx = 0; actorIdx < this.actors.length; actorIdx++) {
      const actor = this.actors[actorIdx];
      if (
        activeEmgRun &&
        actor !== this.player &&
        !actor.emergencyRole &&
        ((this.tick + actorIdx) & 7) !== 0 &&
        (actor.x - playerStartX) ** 2 + (actor.z - playerStartZ) ** 2 > 140 * 140
      ) {
        if (actor.previous) {
          actor.previous.x = actor.x;
          actor.previous.z = actor.z;
          actor.previous.heading = actor.heading;
          actor.previous.speed = actor.speed;
        }
        continue;
      }
      if (actor.type === "pedestrian") {
        this._stepPedestrianActor(actor, actorIdx, _stepCtx);
      } else if (
        metroV5 &&
        actor !== this.player &&
        !chaosOn &&
        !actor.spec?.contactResponse &&
        !(this.config?.interactionProfile === WHEEL_SCRUB_MODE && this._activeJoltActors?.has(actor))
      ) {
        this._stepMetroAmbientVehicle(actor, actorIdx, _stepCtx);
      } else {
        this._stepVehicleActor(actor, actorIdx, _stepCtx);
      }
    }
    this._finishStep(metroV5);
  }
  _stepMetroAmbientVehicle(actor, actorIdx, ctx) {
    const {
      nowS,
      singleRoadMargin,
      ownMotion,
      ambientMetroV5,
      playerStartX,
      playerStartZ,
      reserved,
      movedPosePool,
    } = ctx;
    if (actor.previous) {
      actor.previous.x = actor.x;
      actor.previous.z = actor.z;
      actor.previous.heading = actor.heading;
      actor.previous.speed = actor.speed;
    } else {
      saveStepPreviousPose(actor);
    }
    const actorDistSq = ambientMetroV5
      ? (actor.x - playerStartX) ** 2 + (actor.z - playerStartZ) ** 2
      : 0;
    const strideMask = actorDistSq > 115 * 115 ? 15 : actorDistSq > 62 * 62 ? 7 : 3;
    const nonStrideTick = ambientMetroV5 && ((this.tick + actorIdx) & strideMask) !== 0;
    const cachedCarEntry =
      nonStrideTick && actorDistSq > 48 * 48 && !actor.emergencyRole
        ? distantWorldVehicleCmdCache.get(actor)
        : null;
    let next;
    if (
      cachedCarEntry &&
      this.tick - cachedCarEntry.tick <= strideMask &&
      actor.reason !== "road-boundary" &&
      actor.districtSources?.appliedSource !== "physical-guard" &&
      actor.path.length > 2
    ) {
      const appliedCommand = cachedCarEntry.cmd;
      if (actor.speed === 0 && appliedCommand.targetSpeed === 0) {
        actor.reason = appliedCommand.reason;
        actor.blockedBy = appliedCommand.blockedBy;
        actor.wait += STEP;
        return;
      }
      next = integrateVehicle(actor, appliedCommand, STEP, seedAmbientVehicleScratch(actor));
      next.reason = appliedCommand.reason;
      next.blockedBy = appliedCommand.blockedBy;
    } else {
      const remCap = ((actor.maxSpeed ?? 15) ** 2) / 4 + 6;
      if (
        !actor.path.length &&
        !(this.districtCase && this.districtCase.id !== "ambient") &&
        (crazyTrafficResumeDue(actor, this.tick) ?? (this.tick % 120 === 0))
      ) {
        this.assignTrafficRoute(actor);
      }
      if (this.district) freezePath(actor.path);
      let command = followPath(actor, actor.path, actor.cursor, false, remCap);
      actor.cursor = command.cursor;
      const parkingDistance = actor.parking ? distance(actor, actor.parking) : Infinity;
      if (
        actor.parking &&
        (!this.district || (parkingDistance < 14 && Math.abs(angleDelta(actor.heading, actor.parking.heading)) < 0.35))
      ) {
        const toStop =
          (actor.parking.x - actor.x) * Math.sin(actor.parking.heading) +
          (actor.parking.z - actor.z) * Math.cos(actor.parking.heading);
        command.targetSpeed = Math.min(
          command.targetSpeed,
          toStop < 26 ? 2.5 : actor.maxSpeed,
          Math.sqrt(Math.max(0, toStop - 0.25) * 3.2),
        );
      }
      if (
        actor.path.length &&
        (actor.parking
          ? Math.abs(actor.speed) < 0.05 &&
            parkingDistance < 0.8 &&
            (!this.district || Math.abs(angleDelta(actor.heading, actor.parking.heading)) <= 0.2)
          : command.remaining < 1.5)
      ) {
        this.metrics.trafficTrips++;
        if (this.districtCase && this.districtCase.id !== "ambient") {
          actor.path = [];
          actor.districtTripCompleted = true;
          command.targetSpeed = 0;
        } else {
          this.assignTrafficRoute(actor);
          if (this.district) freezePath(actor.path);
          command = followPath(actor, actor.path, 0, false, remCap);
        }
      }
      command = this.district
        ? this.districtDrivingCommand(actor, command, ownMotion, nowS, true)
        : this.safeSpeed(actor, command);
      if (ambientMetroV5) {
        const existing = distantWorldVehicleCmdCache.get(actor);
        if (existing) {
          existing.tick = this.tick;
          existing.cmd = command;
        } else {
          distantWorldVehicleCmdCache.set(actor, { tick: this.tick, cmd: command });
        }
      }
      next = integrateVehicle(actor, command, STEP, seedAmbientVehicleScratch(actor));
      next.reason = command.reason;
      next.blockedBy = command.blockedBy;
    }

    const stationary =
      actor.x === next.x && actor.z === next.z && actor.heading === next.heading;
    if (!stationary) {
      const aw = actor.width ?? 1.9, al = actor.length ?? 4.5;
      const selfHalfDiag = Math.sqrt((aw * aw + al * al) * 0.25);
      const stCache = cachedContactStatics(this, actor, actor, selfHalfDiag + 1.45, 0.14);
      const nearRes = reserved.nearInto(actor, 6, _reservedNearScratch);
      let nearby = _stepNearbyScratch;
      let nearbyCount = 0;
      for (let rIdx = 0; rIdx < nearRes.length; rIdx++) {
        const other = nearRes[rIdx];
        if (other.id === actor.id) continue;
        const dx = other.x - next.x;
        const dz = other.z - next.z;
        const lim = other.type === "pedestrian"
          ? selfHalfDiag + (other.radius ?? 0.38) + 0.35
          : selfHalfDiag + 3.25;
        if (Math.abs(dx) <= lim && Math.abs(dz) <= lim && dx * dx + dz * dz <= lim * lim) {
          nearby[nearbyCount++] = other;
        }
      }
      const vMinX = actor.x < next.x ? actor.x : next.x;
      const vMaxX = actor.x > next.x ? actor.x : next.x;
      const vMinZ = actor.z < next.z ? actor.z : next.z;
      const vMaxZ = actor.z > next.z ? actor.z : next.z;
      const vPadBase = (Math.abs(aw) + Math.abs(al)) * 0.5 + 0.12 + 1e-5;
      for (let sIdx = 0; sIdx < stCache.statics.length; sIdx++) {
        const st = stCache.statics[sIdx];
        const stSpan = (Math.abs(st.length ?? 0) + Math.abs(st.width ?? 0)) * 0.5 + vPadBase;
        if (
          st.x < vMinX - stSpan ||
          st.x > vMaxX + stSpan ||
          st.z < vMinZ - stSpan ||
          st.z > vMaxZ + stSpan
        ) {
          continue;
        }
        nearby[nearbyCount++] = st;
      }
      nearby = limitStepNearby(nearbyCount);
      let guardRoads = this.roads;
      let entry = vehicleSingleRoadCache.get(actor);
      if (
        entry?.road &&
        bodyInsideSingleRoadFast(actor, entry.road, singleRoadMargin) &&
        bodyInsideSingleRoadFast(next, entry.road, singleRoadMargin)
      ) {
        guardRoads = entry.arr;
      } else if (!entry || this.tick >= entry.retryTick) {
        let matched = null;
        for (let rIdx = 0; rIdx < this.drivingRoads.length; rIdx++) {
          const r = this.drivingRoads[rIdx];
          if (
            bodyInsideSingleRoadFast(actor, r, singleRoadMargin) &&
            bodyInsideSingleRoadFast(next, r, singleRoadMargin)
          ) {
            matched = { road: r, arr: [r], retryTick: 0 };
            break;
          }
        }
        if (matched) {
          vehicleSingleRoadCache.set(actor, matched);
          guardRoads = matched.arr;
        } else {
          const localRoads = localVehicleRoads(this.roads, actor);
          vehicleSingleRoadCache.set(actor, { road: null, arr: localRoads, retryTick: this.tick + 4 });
          guardRoads = localRoads;
        }
      } else if (entry?.arr) {
        guardRoads = localVehicleRoads(this.roads, actor);
      }
      if (!(guardRoads?.length === 1 && nearby.length === 0)) {
        const guard = sweepSafe(actor, next, nearby, guardRoads);
        if (!guard.safe) {
          next.x = actor.x;
          next.z = actor.z;
          next.heading = actor.heading;
          next.speed = 0;
          next.steer = next.steer ?? actor.steer;
          next.reason = guard.reason;
          next.blockedBy = guard.actor;
          if (this.district && actor.districtSources) {
            next.districtSources = {
              ...actor.districtSources,
              finalMps: 0,
              appliedSource: "physical-guard",
            };
          }
        }
      }
    }

    const moved = distance(actor, next);
    const oldPrevious = actor.previous;
    copyVehicleMotion(next, actor);
    actor.x = next.x;
    actor.z = next.z;
    actor.heading = next.heading;
    actor.speed = next.speed;
    actor.steer = next.steer;
    if (next.arcadeSlip !== undefined) actor.arcadeSlip = next.arcadeSlip;
    if (next.chaseSlipRad !== undefined) actor.chaseSlipRad = next.chaseSlipRad;
    actor.reason = next.reason;
    actor.blockedBy = next.blockedBy;
    if (next.districtSources !== undefined) actor.districtSources = next.districtSources;
    actor.previous = oldPrevious;
    actor.distance += moved;
    actor.wait = moved < 0.001 ? actor.wait + STEP : 0;
    if (moved > 0) {
      const mp = acquireMovedPose(movedPosePool, ctx.movedPoseIdx++);
      mp.id = actor.id;
      mp.type = actor.type;
      mp.kind = actor.kind;
      mp.vehicleKind = actor.vehicleKind;
      mp.spec = actor.spec;
      mp.x = actor.x;
      mp.z = actor.z;
      mp.heading = actor.heading;
      mp.speed = actor.speed;
      mp.length = actor.length;
      mp.width = actor.width;
      mp.radius = actor.radius;
      if (actor.spec?.cityIntegrity === CITY_INTEGRITY_V1) {
        mp.steer = actor.steer;
        mp.vehicleModel = actor.vehicleModel;
        mp.giantScale = actor.giantScale;
      } else {
        mp.steer = undefined;
        mp.vehicleModel = undefined;
        mp.giantScale = undefined;
      }
      reserved.add(mp);
    }
  }
  _stepPedestrianActor(actor, actorIdx, ctx) {
    const {
      cityIntegrity,
      chaosOn,
      metroV5,
      ambientMetroV5,
      playerStartX,
      playerStartZ,
      targetBlocker,
      reserved,
      movedPosePool,
    } = ctx;
    if (metroV5 && actor !== this.player && actor.previous) {
      actor.previous.x = actor.x;
      actor.previous.z = actor.z;
      actor.previous.heading = actor.heading;
      actor.previous.speed = actor.speed;
    } else {
      saveStepPreviousPose(actor);
    }
    const isExplicitMotionActor =
      cityIntegrity && Boolean(actor.motionMode && actor.motionMode !== "ambient");
    const actorDistSq = ambientMetroV5 && actor !== this.player && !isExplicitMotionActor
      ? (actor.x - playerStartX) ** 2 + (actor.z - playerStartZ) ** 2
      : 0;
    const strideMask = actorDistSq > 115 * 115 ? 31 : actorDistSq > 60 * 60 ? 15 : 3;
    const nonStrideTick = ambientMetroV5 && !isExplicitMotionActor && ((this.tick + actorIdx) & strideMask) !== 0;
    let next;
    const farPedFast =
      nonStrideTick &&
      actorDistSq > 36 * 36 &&
          !actor.emergencyRole &&
          !isCrowdAheadPedestrian(actor) &&
          actor.motionMode !== "stop";
        const canRampFromRest =
          cityIntegrity &&
          (actor.pause ?? 0) === 0 &&
          Boolean(actor.target) &&
          (actor.motionMode === "jog" || actor.motionMode === "walk" ||
            actor.reason === "walking" || actor.reason === "crossing" || actor.reason === "district-parallel");
        if (farPedFast && actor.speed === 0 && !canRampFromRest) {
          if ((actor.pause ?? 0) > 0) {
            actor.pause = Math.max(0, actor.pause - STEP);
          }
          actor.accelerationMps2 = 0;
          actor.turnRateRadS = 0;
          actor.motionTimeS = (this.tick + 1) * STEP;
          actor.wait += STEP;
          return;
        } else if (
          farPedFast &&
          (actor.speed > 0 || canRampFromRest) &&
          (actor.pause ?? 0) === 0 &&
          actor.target &&
          actor.reason !== "blocked" &&
          (!cityIntegrity || actor.reason !== "occupied")
        ) {
          const walkRef = actor.walkRoute?.[0] ?? actor.target;
          if ((walkRef.x - actor.x) ** 2 + (walkRef.z - actor.z) ** 2 > 0.64) {
            const body = actor.body;
            const desiredH = cityIntegrity
              ? (actor.walkHeading ?? Math.atan2(walkRef.x - actor.x, walkRef.z - actor.z))
              : Math.atan2(walkRef.x - actor.x, walkRef.z - actor.z);
            const maxTurn = (body?.maxTurnRateRadS ?? 4.2) * STEP;
            const nextH = actor.heading + clamp(angleDelta(desiredH, actor.heading), -maxTurn, maxTurn);
            let nextSpeed = actor.speed;
            if (cityIntegrity) {
              const baseWalk = clamp(
                Number.isFinite(actor.walkSpeed) ? actor.walkSpeed : (body?.walkSpeedMps ?? 1.35),
                0,
                3.2,
              );
              const requestedSpeed = actor.motionMode === "jog"
                ? Math.max(baseWalk, body?.jogSpeedMps ?? 2.4)
                : baseWalk;
              const turnErr = Math.abs(angleDelta(desiredH, nextH));
              const desiredSpeed = requestedSpeed * Math.max(0, Math.cos(turnErr)) ** 3;
              nextSpeed = clamp(
                desiredSpeed,
                Math.max(0, actor.speed - (body?.maxDecelerationMps2 ?? 2.4) * STEP),
                actor.speed + (body?.maxAccelerationMps2 ?? 1.8) * STEP,
              );
            }
            const stepM = nextSpeed * STEP;
            const candX = actor.x + Math.sin(nextH) * stepM;
            const candZ = actor.z + Math.cos(nextH) * stepM;
            const veryFarPed = !chaosOn && !actor.emergencyRole && actorDistSq > 50 * 50;
            if (veryFarPed && (distantPedClearUntilMap.get(actor) ?? -99) >= this.tick) {
              actor.turnRateRadS = angleDelta(nextH, actor.heading) / STEP;
              actor.accelerationMps2 = (nextSpeed - actor.speed) / STEP;
              actor.speed = nextSpeed;
              actor.heading = nextH;
              actor.x = candX;
              actor.z = candZ;
              actor.motionTimeS = (this.tick + 1) * STEP;
              actor.distance += stepM;
              actor.wait = cityIntegrity && stepM < 0.001 ? actor.wait + STEP : 0;
              return;
            }
            const cacheKey = actor.body ?? actor;
            const stCache = cachedContactStatics(this, actor, cacheKey, (actor.radius ?? 0.38) + 1.38, 0.12);
            const nearRes = reserved.nearInto(actor, chaosOn ? 6.5 : 4, _reservedNearScratch);
            const rSelf = actor.radius ?? 0.38;
            const extraFarPad = veryFarPed ? 0.12 : 0;
            let hasCloseBody = false;
            if (stCache.statics.length > 0) {
              const pedMinX = actor.x < candX ? actor.x : candX;
              const pedMaxX = actor.x > candX ? actor.x : candX;
              const pedMinZ = actor.z < candZ ? actor.z : candZ;
              const pedMaxZ = actor.z > candZ ? actor.z : candZ;
              const pedPadBase = Math.abs(rSelf) + 0.12 + extraFarPad + 1e-5;
              const candProbe = _pedEndProbe, startProbe = _pedStartProbe;
              candProbe.x = candX; candProbe.z = candZ; candProbe.radius = rSelf;
              startProbe.x = actor.x; startProbe.z = actor.z; startProbe.radius = rSelf;
              for (let sIdx = 0; sIdx < stCache.statics.length; sIdx++) {
                const st = stCache.statics[sIdx];
                const stSpan = (Math.abs(st.length ?? 0) + Math.abs(st.width ?? 0)) * 0.5 + pedPadBase;
                if (
                  st.x < pedMinX - stSpan ||
                  st.x > pedMaxX + stSpan ||
                  st.z < pedMinZ - stSpan ||
                  st.z > pedMaxZ + stSpan
                ) {
                  continue;
                }
                if (overlaps(candProbe, st, 0.12 + extraFarPad) || overlaps(startProbe, st, 0.12 + extraFarPad)) {
                  hasCloseBody = true;
                  break;
                }
              }
            }
            if (!hasCloseBody) {
              for (let rIdx = 0; rIdx < nearRes.length; rIdx++) {
                const other = nearRes[rIdx];
                if (other.id === actor.id) continue;
                const dx = other.x - candX;
                const dz = other.z - candZ;
                if (other.type === "pedestrian") {
                  const lim = rSelf + (other.radius ?? 0.38) + 0.13 + extraFarPad;
                  if (Math.abs(dx) <= lim && Math.abs(dz) <= lim && dx * dx + dz * dz <= lim * lim) {
                    hasCloseBody = true;
                    break;
                  }
                } else {
                  const vReach = (chaosOn && other.length > 5.5 ? other.length * 0.5 + 1.55 : 3.65) + extraFarPad;
                  if (Math.abs(dx) <= vReach && Math.abs(dz) <= vReach) {
                    hasCloseBody = true;
                    break;
                  }
                }
              }
            }
            if (!hasCloseBody) {
              if (veryFarPed) {
                const completelyOpen = stCache.statics.length === 0 && nearRes.length === 0;
                distantPedClearUntilMap.set(actor, this.tick + (completelyOpen ? 11 : 3));
              }
              const actualMoved = stCache.statics.length > 0
                ? Math.hypot(actor.x - candX, actor.z - candZ)
                : stepM;
              actor.turnRateRadS = angleDelta(nextH, actor.heading) / STEP;
              actor.accelerationMps2 = (nextSpeed - actor.speed) / STEP;
              actor.speed = nextSpeed;
              actor.heading = nextH;
              actor.x = candX;
              actor.z = candZ;
              actor.motionTimeS = (this.tick + 1) * STEP;
              actor.distance += actualMoved;
              actor.wait = (stCache.statics.length > 0 || cityIntegrity) && actualMoved < 0.001 ? actor.wait + STEP : 0;
              if (stCache.statics.length === 0 || actualMoved > 0) {
                const mp = acquireMovedPose(movedPosePool, ctx.movedPoseIdx++);
                mp.id = actor.id;
                mp.type = actor.type;
                mp.kind = actor.kind;
                mp.vehicleKind = actor.vehicleKind;
                mp.spec = actor.spec;
                mp.x = candX;
                mp.z = candZ;
                mp.heading = nextH;
                mp.speed = nextSpeed;
                mp.length = actor.length;
                mp.width = actor.width;
                mp.radius = actor.radius;
                mp.steer = undefined;
                mp.vehicleModel = undefined;
                mp.giantScale = undefined;
                reserved.add(mp);
              }
              return;
            }
            next = _pedGuardDraft;
            next.id = actor.id;
            next.radius = actor.radius;
            next.width = actor.width;
            next.length = actor.length;
            next.x = candX;
            next.z = candZ;
            next.heading = nextH;
            next.speed = nextSpeed;
            next.steer = actor.steer;
            next.turnRateRadS = angleDelta(nextH, actor.heading) / STEP;
          } else {
            next = stepDistrictPedestrian(this, actor, targetBlocker, true);
          }
        } else {
          next = isCrowdAheadPedestrian(actor)
            ? this.pedestrianMotion(actor)
            : this.district
              ? this.districtCase && this.districtCase.id !== "ambient"
                ? advanceDistrictCase(this, actor) : stepDistrictPedestrian(this, actor, targetBlocker, true)
              : this.visionLab
              ? advanceVisionActor(actor, STEP, {
                  timeS: (this.tick - this.visionLab.startedTick) * STEP,
                  tick: this.tick,
                })
              : this.pedestrianMotion(actor);
        }
      let nearby = _stepNearbyScratch;
      let nearbyCount = 0;
      if (metroV5) {
        const cacheKey = actor.body ?? actor;
        const stCache = cachedContactStatics(this, actor, cacheKey, (actor.radius ?? 0.38) + 1.38, 0.12);
        const nearRes = reserved.nearInto(actor, chaosOn ? 6.5 : 4, _reservedNearScratch);
        const rSelf = actor.radius ?? 0.38;
        for (let rIdx = 0; rIdx < nearRes.length; rIdx++) {
          const other = nearRes[rIdx];
          if (other.id === actor.id) continue;
          const dx = other.x - next.x;
          const dz = other.z - next.z;
          if (other.type === "pedestrian") {
            const lim = rSelf + (other.radius ?? 0.38) + 0.16;
            if (Math.abs(dx) <= lim && Math.abs(dz) <= lim && dx * dx + dz * dz <= lim * lim) {
              nearby[nearbyCount++] = other;
            }
          } else {
            const vReach = chaosOn && other.length > 5.5 ? other.length * 0.5 + 1.55 : 3.65;
            if (Math.abs(dx) <= vReach && Math.abs(dz) <= vReach) {
              nearby[nearbyCount++] = other;
            }
          }
        }
        const pedMinX = actor.x < next.x ? actor.x : next.x;
        const pedMaxX = actor.x > next.x ? actor.x : next.x;
        const pedMinZ = actor.z < next.z ? actor.z : next.z;
        const pedMaxZ = actor.z > next.z ? actor.z : next.z;
        const pedPadBase = Math.abs(rSelf) + 0.12 + 1e-5;
        for (let sIdx = 0; sIdx < stCache.statics.length; sIdx++) {
          const st = stCache.statics[sIdx];
          const stSpan = (Math.abs(st.length ?? 0) + Math.abs(st.width ?? 0)) * 0.5 + pedPadBase;
          if (
            st.x < pedMinX - stSpan ||
            st.x > pedMaxX + stSpan ||
            st.z < pedMinZ - stSpan ||
            st.z > pedMaxZ + stSpan
          ) {
            continue;
          }
          nearby[nearbyCount++] = st;
        }
      } else {
        const nearRes = reserved.nearInto(actor, 8, _reservedNearScratch);
        for (let rIdx = 0; rIdx < nearRes.length; rIdx++) {
          const a = nearRes[rIdx];
          if (a.id !== actor.id) nearby[nearbyCount++] = a;
        }
        const cStatics = contactStatics(
          this,
          actor,
          Math.hypot(actor.width, actor.length) / 2 + distance(actor, next) + 0.3,
        );
        for (let sIdx = 0; sIdx < cStatics.length; sIdx++) {
          nearby[nearbyCount++] = cStatics[sIdx];
        }
      }
      nearby = limitStepNearby(nearbyCount);
      const guard = metroV5 && nearby.length === 0
        ? worldGuardClear
        : sweepSafe(actor, next, nearby, null);
      let moved;
      if (!guard.safe) {
        moved = distance(actor, actor);
        const accel = (0 - actor.speed) / STEP;
        actor.heading = next.heading;
        actor.speed = 0;
        actor.steer = next.steer ?? actor.steer;
        actor.reason = guard.reason;
        actor.blockedBy = guard.actor;
        if (this.district && actor.districtSources)
          actor.districtSources = { ...actor.districtSources, finalMps: 0, appliedSource: "physical-guard" };
        actor.accelerationMps2 = accel;
        actor.motionTimeS = (this.tick + 1) * STEP;
      } else {
        moved = distance(actor, next);
        const accel = (next.speed - actor.speed) / STEP;
        if (next === _pedGuardDraft) {
          actor.x = next.x;
          actor.z = next.z;
          actor.heading = next.heading;
          actor.speed = next.speed;
          actor.accelerationMps2 = accel;
          actor.turnRateRadS = next.turnRateRadS;
          actor.motionTimeS = (this.tick + 1) * STEP;
        } else {
          next.accelerationMps2 = accel;
          next.motionTimeS = (this.tick + 1) * STEP;
          const oldPrevious = actor.previous;
          Object.assign(actor, next);
          actor.previous = oldPrevious;
        }
      }
      actor.distance += moved;
      actor.wait = moved < 0.001 ? actor.wait + STEP : 0;
      if (moved > 0) {
        if (metroV5) {
          const mp = acquireMovedPose(movedPosePool, ctx.movedPoseIdx++);
          mp.id = actor.id;
          mp.type = actor.type;
          mp.kind = actor.kind;
          mp.vehicleKind = actor.vehicleKind;
          mp.spec = actor.spec;
          mp.x = actor.x;
          mp.z = actor.z;
          mp.heading = actor.heading;
          mp.speed = actor.speed;
          mp.length = actor.length;
          mp.width = actor.width;
          mp.radius = actor.radius;
          mp.steer = undefined;
          mp.vehicleModel = undefined;
          mp.giantScale = undefined;
          reserved.add(mp);
        } else {
          reserved.add(copyStepPoseInto(actor, movedPosePool[ctx.movedPoseIdx++] ??= {}));
        }
      }
  }
  _stepVehicleActor(actor, actorIdx, ctx) {
    const {
      nowS,
      cityIntegrity,
      singleRoadMargin,
      ownMotion,
      chaosOn,
      metroV5,
      ambientMetroV5,
      playerStartX,
      playerStartZ,
      reserved,
      movedPosePool,
    } = ctx;
    if (metroV5 && actor !== this.player && actor.previous) {
      actor.previous.x = actor.x;
      actor.previous.z = actor.z;
      actor.previous.heading = actor.heading;
      actor.previous.speed = actor.speed;
    } else {
      saveStepPreviousPose(actor);
    }
    let next;
    let appliedCommand;
    let manualActionForNitro = null;
    let pedSuppressedNitro = false;
    let contact = null;
    let commitImpact;
    const actorDistSq = ambientMetroV5 && actor !== this.player
      ? (actor.x - playerStartX) ** 2 + (actor.z - playerStartZ) ** 2
      : 0;
    const strideMask = actorDistSq > 135 * 135 ? 15 : actorDistSq > 80 * 80 ? 7 : 3;
    const nonStrideTick = ambientMetroV5 && ((this.tick + actorIdx) & strideMask) !== 0;
    let controlledTest =
      actor === this.player && this.vehicleTest?.phase === "running";
    if (
      controlledTest &&
      this.tick - this.vehicleTest.startedTick >= this.vehicleTest.maxTicks
    ) {
      this.vehicleTest.phase = "ready";
      this.vehicleTest.error = "Contact was not reached within the bounded test; reset the car";
      this.input = { targetSpeed: 0, steer: 0 };
      controlledTest = false;
    }
    const physicalBarrier =
      actor === this.player &&
      this.environment === "vehicle" &&
      (controlledTest || this.vehicleTest.phase === "contact");
    {
        const useAmbientScratch =
          metroV5 &&
          actor !== this.player &&
          actor.type === "vehicle" &&
          !actor.spec?.contactResponse &&
          !(this.config?.interactionProfile === WHEEL_SCRUB_MODE && this._activeJoltActors?.has(actor));
        const cachedCarEntry =
          nonStrideTick && actor !== this.player && actorDistSq > 95 * 95 &&
          !(chaosOn && streetChaosActorNeedsCommand(this, actor))
            ? distantWorldVehicleCmdCache.get(actor)
            : null;
        if (
          cachedCarEntry &&
          this.tick - cachedCarEntry.tick <= strideMask &&
          actor.reason !== "road-boundary" &&
          actor.districtSources?.appliedSource !== "physical-guard" &&
          actor.path.length > 2
        ) {
          appliedCommand = cachedCarEntry.cmd;
          if (actor.speed === 0 && appliedCommand.targetSpeed === 0) {
            actor.reason = appliedCommand.reason;
            actor.blockedBy = appliedCommand.blockedBy;
            actor.wait += STEP;
            return;
          }
          next = useAmbientScratch
            ? integrateVehicle(actor, appliedCommand, STEP, seedAmbientVehicleScratch(actor))
            : integrateVehicle(actor, appliedCommand, STEP, seedPreviewWorldPose(actor));
          next.reason = appliedCommand.reason;
          next.blockedBy = appliedCommand.blockedBy;
        } else {
        let command;
        const remCap = metroV5 && actor !== this.player
          ? ((actor.maxSpeed ?? 15) ** 2) / 4 + 6
          : Infinity;
        if (controlledTest)
          command = {
            targetSpeed: this.vehicleTest.maxSpeedMps,
            steer: 0,
            reason: "vehicle-test",
            blockedBy: null,
          };
        else if (actor === this.player && this.mode === "manual") {
          const explicitManual = manualControlMap.get(this);
          const driveNitro = driveNitroMap.get(this);
          if (explicitManual) {
            manualActionForNitro = explicitManual;
            const liveManual = this.config?.manualDriveProfile === LIVE_MANUAL_DRIVE_PROFILE;
            command = pursuitCommand(
              actor,
              explicitManual,
              STEP,
              liveManual ? { coastingDrag: true, manualDrive: true } : null,
            );
            if (liveManual && explicitManual.brake > 0.05) {
              command = { ...command, brakeHeld: true };
            }
          } else if (driveNitro) {
            manualActionForNitro = driveNitro;
            if ((driveNitro.nitro ?? 0) >= 0.5 && isNitroEngaged(actor, driveNitro) && this.input.targetSpeed > 0) {
              const boost = nitroBoostLimits(actor);
              command = {
                ...this.input,
                targetSpeed: boost.maxSpeed,
                steer: this.input.steer,
                ...boost,
              };
            } else {
              command = { ...this.input };
            }
          } else {
            command = { ...this.input };
          }
          if (this.config?.manualDriveProfile === LIVE_MANUAL_DRIVE_PROFILE) {
            command.reason = manualDriveReason(actor, command);
            command.manualDrive = true;
          }
        } else {
          if (
            !actor.path.length &&
            actor !== this.player &&
            !(this.districtCase && this.districtCase.id !== "ambient") &&
            (crazyTrafficResumeDue(actor, this.tick) ?? (this.tick % 120 === 0))
          )
            this.assignTrafficRoute(actor);
          if (this.district) freezePath(actor.path);
          command = followPath(actor, actor.path, actor.cursor, false, remCap);
          actor.cursor = command.cursor;
          const parkingDistance = actor.parking ? distance(actor, actor.parking) : Infinity;
          // Remaining is measured from the tracked rear axle plus the body-to-path offset.
          const finalApproach = !cityIntegrity || actor !== this.player ||
            command.remaining <= parkingDistance + actor.spec.wheelbase + 1;
          if (actor.parking && finalApproach && (!this.district || (parkingDistance < 14
              && Math.abs(angleDelta(actor.heading, actor.parking.heading)) < 0.35))) {
            const toStop =
              (actor.parking.x - actor.x) * Math.sin(actor.parking.heading) +
              (actor.parking.z - actor.z) * Math.cos(actor.parking.heading);
            command.targetSpeed = Math.min(
              command.targetSpeed,
              toStop < 26 ? 2.5 : actor.maxSpeed,
              Math.sqrt(Math.max(0, toStop - 0.25) * 3.2),
            );
          }
          if (
            actor.path.length &&
            (actor.parking
              ? finalApproach && Math.abs(actor.speed) < 0.05 &&
                parkingDistance < 0.8 &&
                (!this.district || Math.abs(angleDelta(actor.heading, actor.parking.heading)) <= 0.2)
              : command.remaining < 1.5)
          ) {
            if (actor === this.player) {
              actor.path = [];
              this.metrics.completedTrips++;
              this.routeRevision++;
              command.targetSpeed = 0;
              actor.reason = "arrived";
            } else {
              this.metrics.trafficTrips++;
              if (this.districtCase && this.districtCase.id !== "ambient") {
                actor.path = [];
                actor.districtTripCompleted = true;
                command.targetSpeed = 0;
              } else {
                this.assignTrafficRoute(actor);
                if (this.district) freezePath(actor.path);
                command = followPath(actor, actor.path, 0, false, remCap);
              }
            }
          }
        }
        const preTargetSpeed = actor === this.player ? command.targetSpeed : undefined;
        const preMaxSpeed = actor === this.player ? command.maxSpeed : undefined;
        const preAccelMult = actor === this.player ? command.accelMultiplier : undefined;
        if (
          actor === this.player &&
          this.mode === "auto" &&
          command.targetSpeed > 0
        )
          command.targetSpeed = policySpeed(this, actor, command.targetSpeed);
        if (actor === this.player && this.districtCase && this.districtCase.id !== "ambient")
          command.targetSpeed = this.districtCase.error ? 0
            : Math.min(command.targetSpeed, this.districtCase.requestedSpeedMps);
        let usePlannedPath = !(cityIntegrity && actor === this.player && this.mode === "manual");
        let chaosPipeline;
        if (chaosOn && actor.type === "vehicle") {
          if (actor === this.player) {
            if (this.mode === "auto" && !controlledTest) {
              const defensive = defensiveAutoCommand(this, actor, command,
                { disableDefensiveAvoidance: this.streetChaos.disableDefensiveAvoidance === true });
              command = {
                ...command, steer: defensive.steer, targetSpeed: defensive.targetSpeed,
                reason: defensive.reason, blockedBy: defensive.blockedBy,
                ...(defensive.cursor === undefined ? {} : { cursor: defensive.cursor }),
              };
              usePlannedPath = defensive.usePlannedPath !== false;
            }
          } else {
            command = streetChaosTrafficCommand(this, actor, command);
            if (command.chaosPipeline !== undefined || command.usePlannedPath !== undefined) {
              const { chaosPipeline: pipeline, usePlannedPath: planned, ...rest } = command;
              chaosPipeline = pipeline;
              usePlannedPath = planned !== false;
              command = rest;
            }
          }
        } else if (
          metroV5 && !this.pursuit && actor === this.player && this.mode === "auto" && !controlledTest &&
          this.config?.vehicleDynamics === "city-realism-v1" && this.config.unifiedDriver !== false &&
          !(this.districtCase && this.districtCase.id !== "ambient") && actor.path.length > 1
        ) {
          const pSpeedState = vehicleSpeedControlMap.get(this);
          const swapUnifiedRoads = Boolean(
            pSpeedState &&
            this.district &&
            pSpeedState.playerDrivingRoads &&
            pSpeedState.playerDrivingRoads !== this.district.drivingRoads,
          );
          let unified;
          if (swapUnifiedRoads) {
            const prevRoads = this.district.drivingRoads;
            this.district.drivingRoads = pSpeedState.playerDrivingRoads;
            try {
              unified = stepUnifiedDriver(this, actor, command, CITY_CRUISE_STRATEGY);
            } finally {
              this.district.drivingRoads = prevRoads;
            }
          } else {
            unified = stepUnifiedDriver(this, actor, command, CITY_CRUISE_STRATEGY);
          }
          if (this.district) freezePath(actor.path);
          command = {
            ...command, steer: unified.steer, targetSpeed: unified.targetSpeed,
            reason: unified.reason, blockedBy: unified.blockedBy,
          };
          usePlannedPath = unified.usePlannedPath !== false;
        }
        const highwayFollowerCmd =
          actor !== this.player && this.config?.decisionCoPilot === SEQUENTIAL_COPILOT_PROFILE
            ? getHighwayFollowerCommand(this, actor)
            : null;
        if (highwayFollowerCmd) {
          command = highwayFollowerCmd;
          chaosPipeline = "direct";
          usePlannedPath = false;
        }
        if (actor === this.player && getLiveEmergencySession(this)?.active) {
          chaosPipeline = "direct";
          usePlannedPath = false;
        }
        if (this.district) {
          if (chaosPipeline === "direct") command = { ...command, reason: command.reason ?? "driving", blockedBy: command.blockedBy ?? null };
          else if (chaosPipeline === "safe") command = this.safeSpeed(actor, command, false);
          else command = this.districtDrivingCommand(actor, command, ownMotion, nowS, usePlannedPath);
        }
        else {
        const predictedBrake = !controlledTest && actor === this.player
          && this.visualMode === "vision-first"
          && this.visualDecision?.available === true
          && this.visualDecision.brake === true;
        const reactiveCommand = controlledTest ? command : this.safeSpeed(actor, command);
        if (actor === this.player && this.visionLab
            && reactiveCommand.targetSpeed < command.targetSpeed - 0.1
            && this.visionLab.firstReactiveBrakeS === null)
          this.visionLab.firstReactiveBrakeS = nowS;
        const appliedVisualBrake = predictedBrake && reactiveCommand.targetSpeed > 0;
        command = appliedVisualBrake
          ? { ...reactiveCommand, targetSpeed: 0, reason: "visual-prediction" }
          : reactiveCommand;
        if (appliedVisualBrake && this.visionLab?.firstVisualBrakeS === null)
          this.visionLab.firstVisualBrakeS = nowS;
        }
        if (
          actor === this.player &&
          this.mode === "manual" &&
          !controlledTest &&
          (getLiveEmergencySession(this)?.active ||
            this.config?.emergencyIntelligenceProfile === EMERGENCY_INTELLIGENCE_VERSION)
        ) {
          command = stepLiveWorldEmergencySession(this, actor, command);
        } else if (
          actor === this.player &&
          this.mode === "manual" &&
          !controlledTest &&
          !this.pursuit &&
          this.config?.decisionCoPilot === SEQUENTIAL_COPILOT_PROFILE
        ) {
          command = stepSequentialDecisionCoPilot(this, actor, command);
        }
        if (actor === this.player && preAccelMult > 1) {
          const blockedPed = command.blockedBy && this.actors.some(
            (b) => b.id === command.blockedBy && b.type === "pedestrian",
          );
          if (blockedPed) {
            pedSuppressedNitro = true;
            if (command.maxSpeed !== undefined || command.accelMultiplier !== undefined) {
              const { maxSpeed: _m, accelMultiplier: _a, ...rest } = command;
              command = rest;
            }
          } else if (command.targetSpeed > 0) {
            const appliedSrc = command.districtSources?.appliedSource;
            const safetyBraked = Boolean(
              appliedSrc === "reactive-safety" ||
              appliedSrc === "camera-pixels" ||
              appliedSrc === "both" ||
              command.reason === "visual-prediction" ||
              (command.blockedBy && (
                this.actors.some((b) => b.id === command.blockedBy) ||
                this.statics.some((s) => s.id === command.blockedBy)
              )),
            );
            command = {
              ...command,
              targetSpeed: safetyBraked ? command.targetSpeed : preTargetSpeed,
              maxSpeed: preMaxSpeed,
              accelMultiplier: preAccelMult,
            };
          }
        }
        if (this.terrain && actor === this.player) {
          const surface = sampleWorldVehicleSurface(this, actor, this._surfaceScratch);
          command = { ...command, surface };
        }
        appliedCommand = command;
        if (ambientMetroV5 && actor !== this.player) {
          const existing = distantWorldVehicleCmdCache.get(actor);
          if (existing) {
            existing.tick = this.tick;
            existing.cmd = command;
          } else {
            distantWorldVehicleCmdCache.set(actor, { tick: this.tick, cmd: command });
          }
        }
        const nitroPose = actor === this.player && !pedSuppressedNitro
          ? buildNitroBoostPose(actor, command, copyVehicleMotion)
          : null;
        next = useAmbientScratch
          ? integrateVehicle(actor, command, STEP, seedAmbientVehicleScratch(actor))
          : integrateVehicle(nitroPose ?? actor, command, STEP, seedPreviewWorldPose(nitroPose ?? actor, actor));
        if (nitroPose) {
          next.maxSpeed = actor.maxSpeed;
          next.spec = actor.spec;
        }
        next.reason =
          actor === this.player &&
          !actor.path.length &&
          this.destination &&
          this.metrics.completedTrips
            ? "arrived"
            : command.reason;
        next.blockedBy = command.blockedBy;
        }
      }
      if (physicalBarrier) {
        const barrier = this.statics.find(
          (body) => body.id === this.vehicleTest.barrierId,
        );
        if (barrier) {
          contact = resolveVehicleContact(actor, next, barrier, STEP);
          if (contact) next = contact.body;
        }
      }
      const stationaryAmbientVehicle =
        metroV5 &&
        actor !== this.player &&
        actor.type === "vehicle" &&
        actor.x === next.x &&
        actor.z === next.z &&
        actor.heading === next.heading;
      let nearby = _stepNearbyScratch;
      let nearbyCount = 0;
      if (
        stationaryAmbientVehicle &&
        !actor.spec?.contactResponse &&
        !(this.config?.interactionProfile === WHEEL_SCRUB_MODE && this._activeJoltActors?.has(actor))
      ) {
        nearby = _emptyArray;
      } else if (metroV5 && actor.type === "pedestrian") {
        const cacheKey = actor.body ?? actor;
        const stCache = cachedContactStatics(this, actor, cacheKey, (actor.radius ?? 0.38) + 1.38, 0.12);
        const nearRes = reserved.nearInto(actor, chaosOn ? 6.5 : 4, _reservedNearScratch);
        const rSelf = actor.radius ?? 0.38;
        for (let rIdx = 0; rIdx < nearRes.length; rIdx++) {
          const other = nearRes[rIdx];
          if (other.id === actor.id) continue;
          const dx = other.x - next.x;
          const dz = other.z - next.z;
          if (other.type === "pedestrian") {
            const lim = rSelf + (other.radius ?? 0.38) + 0.16;
            if (Math.abs(dx) <= lim && Math.abs(dz) <= lim && dx * dx + dz * dz <= lim * lim) {
              nearby[nearbyCount++] = other;
            }
          } else {
            const vReach = chaosOn && other.length > 5.5 ? other.length * 0.5 + 1.55 : 3.65;
            if (Math.abs(dx) <= vReach && Math.abs(dz) <= vReach) {
              nearby[nearbyCount++] = other;
            }
          }
        }
        const pedMinX = actor.x < next.x ? actor.x : next.x;
        const pedMaxX = actor.x > next.x ? actor.x : next.x;
        const pedMinZ = actor.z < next.z ? actor.z : next.z;
        const pedMaxZ = actor.z > next.z ? actor.z : next.z;
        const pedPadBase = Math.abs(rSelf) + 0.12 + 1e-5;
        for (let sIdx = 0; sIdx < stCache.statics.length; sIdx++) {
          const st = stCache.statics[sIdx];
          const stSpan = (Math.abs(st.length ?? 0) + Math.abs(st.width ?? 0)) * 0.5 + pedPadBase;
          if (
            st.x < pedMinX - stSpan ||
            st.x > pedMaxX + stSpan ||
            st.z < pedMinZ - stSpan ||
            st.z > pedMaxZ + stSpan
          ) {
            continue;
          }
          nearby[nearbyCount++] = st;
        }
      } else if (metroV5 && actor !== this.player && actor.type === "vehicle") {
        const aw = actor.width ?? 1.9, al = actor.length ?? 4.5;
        const selfHalfDiag = Math.sqrt((aw * aw + al * al) * 0.25);
        const stCache = cachedContactStatics(this, actor, actor, selfHalfDiag + 1.45, 0.14);
        const nearRes = reserved.nearInto(actor, chaosOn ? Math.max(8, selfHalfDiag + 6) : 6, _reservedNearScratch);
        for (let rIdx = 0; rIdx < nearRes.length; rIdx++) {
          const other = nearRes[rIdx];
          if (other.id === actor.id) continue;
          const dx = other.x - next.x;
          const dz = other.z - next.z;
          const lim = other.type === "pedestrian"
            ? selfHalfDiag + (other.radius ?? 0.38) + 0.35
            : chaosOn
              ? selfHalfDiag + Math.max(3.25, Math.hypot(other.width ?? 1.9, other.length ?? 4.5) * 0.5 + 0.5)
              : selfHalfDiag + 3.25;
          if (Math.abs(dx) <= lim && Math.abs(dz) <= lim && dx * dx + dz * dz <= lim * lim) {
            nearby[nearbyCount++] = other;
          }
        }
        const vMinX = actor.x < next.x ? actor.x : next.x;
        const vMaxX = actor.x > next.x ? actor.x : next.x;
        const vMinZ = actor.z < next.z ? actor.z : next.z;
        const vMaxZ = actor.z > next.z ? actor.z : next.z;
        const vPadBase = (Math.abs(aw) + Math.abs(al)) * 0.5 + 0.12 + 1e-5;
        for (let sIdx = 0; sIdx < stCache.statics.length; sIdx++) {
          const st = stCache.statics[sIdx];
          const stSpan = (Math.abs(st.length ?? 0) + Math.abs(st.width ?? 0)) * 0.5 + vPadBase;
          if (
            st.x < vMinX - stSpan ||
            st.x > vMaxX + stSpan ||
            st.z < vMinZ - stSpan ||
            st.z > vMaxZ + stSpan
          ) {
            continue;
          }
          nearby[nearbyCount++] = st;
        }
      } else {
        const nearRes = reserved.nearInto(actor, 8, _reservedNearScratch);
        for (let rIdx = 0; rIdx < nearRes.length; rIdx++) {
          const a = nearRes[rIdx];
          if (a.id === actor.id) continue;
          if (physicalBarrier && a.id === this.vehicleTest.barrierId) continue;
          nearby[nearbyCount++] = a;
        }
        const cStatics = contactStatics(
          this,
          actor,
          Math.hypot(actor.width, actor.length) / 2 + distance(actor, next) + 0.3,
        );
        for (let sIdx = 0; sIdx < cStatics.length; sIdx++) {
          const s = cStatics[sIdx];
          if (physicalBarrier && s.id === this.vehicleTest.barrierId) continue;
          nearby[nearbyCount++] = s;
        }
      }
      nearby = limitStepNearby(nearbyCount);
      if (actor === this.player && actor.spec?.contactResponse === "inelastic-slide-v1") {
        let firstFraction = Infinity;
        let hitObstacle = null;
        for (const obstacle of nearby) {
          if (obstacle.type === "pedestrian") continue;
          const candidate = resolveVehicleContact(actor, next, obstacle, STEP);
          if (candidate) {
            if (candidate.contactFraction < firstFraction) {
              firstFraction = candidate.contactFraction;
              contact = candidate;
              hitObstacle = obstacle;
            }
          }
        }
        if (contact) {
          next = contact.body;
          const previousHitId = actor.vehicle?.contact?.hitId;
          const liveObstacle =
            hitObstacle && hitObstacle.type !== "static"
              ? this.actors.find((a) => a.id === hitObstacle.id) ?? hitObstacle
              : hitObstacle;
          commitImpact = () => {
            recordCityPropImpact(this, liveObstacle, contact);
            if (!liveObstacle || (liveObstacle.type !== "vehicle" && liveObstacle.kind !== "parked-vehicle")) return;
            // contact.normal points from player toward liveObstacle (direction of push ON liveObstacle)
            const tSlipSign = Math.sign(contact.scraping?.tangentialSlipSignedMps ?? 1) || 1;
            const tx = contact.normal.z * tSlipSign;
            const tz = -contact.normal.x * tSlipSign;
            recordActorImpactReaction(liveObstacle, {
              normalX: contact.normal.x,
              normalZ: contact.normal.z,
              closingSpeedMps: contact.closingSpeedMps,
              tangentialSpeedMps: contact.scraping?.tangentialSpeedMps ?? 0,
              tangentialDirX: tx,
              tangentialDirZ: tz,
              sharedImpulse: contact.sharedImpulse ?? null,
              contactX: contact.scraping?.worldX ?? next.x,
              contactZ: contact.scraping?.worldZ ?? next.z,
              egoMassKg: playerVehicleDimensions(actor).massKg,
              tick: this.tick,
            });
            this._activeJoltActors?.add(liveObstacle);
            if ((contact.closingSpeedMps >= 1.2 || (contact.scraping?.tangentialSpeedMps ?? 0) >= 3.2) &&
                previousHitId !== contact.hitId) {
              recordActorVisualCrash(
                liveObstacle,
                hitObstacle,
                next,
                Math.max(contact.closingSpeedMps, (contact.scraping?.tangentialSpeedMps ?? 0) * 0.35),
              );
            }
          };
          if (!cityIntegrity) {
            commitImpact();
            commitImpact = null;
          }
        }
      }
      let filteredNearby = nearby;
      if (contact !== null || (actor.type !== "pedestrian" && (!metroV5 || actor === this.player || actor.spec?.contactResponse))) {
        filteredNearby = _guardNearbyScratch;
        filteredNearby.length = 0;
        for (const a of nearby) {
          if (a.id === contact?.hitId) continue;
          if (actor.spec?.contactResponse === "inelastic-slide-v1" && a.type !== "pedestrian" &&
              overlaps(actor, a, .12) && distance(next, a) > distance(actor, a) + 1e-10 &&
              !overlaps(next, a)) continue;
          if (
            actor.spec?.contactResponse === "inelastic-slide-v1" &&
            actor.spec?.wheelInteractionPhysics === WHEEL_SCRUB_MODE &&
            a.type !== "pedestrian" &&
            (overlaps(actor, a, 0.12) || (this.mode === "manual" && overlaps(next, a, 0.12))) &&
            !overlaps(actor, a) &&
            !overlaps(next, a) &&
            resolveVehicleContact(actor, next, a, STEP) === null
          ) {
            continue;
          }
          const latched = actor.spec?.contactResponse === "inelastic-slide-v1"
            ? actor.vehicle?.contact : null;
          if (a.id === latched?.hitId && latched.normal &&
              (next.x - actor.x) * latched.normal.x + (next.z - actor.z) * latched.normal.z <= 1e-10 &&
              !overlaps(next, a)) continue;
          filteredNearby.push(a);
        }
      }
      const allowCityCurb = Boolean(actor === this.player && this.curbs && this.mode === "manual" && !physicalBarrier);
      let guardRoads = actor.type === "vehicle" ? this.roads : null;
      if (metroV5 && !stationaryAmbientVehicle && actor !== this.player && actor.type === "vehicle") {
        let entry = vehicleSingleRoadCache.get(actor);
        if (entry?.road && bodyInsideSingleRoadFast(actor, entry.road, singleRoadMargin) &&
            bodyInsideSingleRoadFast(next, entry.road, singleRoadMargin)) {
          guardRoads = entry.arr;
        } else if (!entry || this.tick >= entry.retryTick) {
          let matched = null;
          for (let rIdx = 0; rIdx < this.drivingRoads.length; rIdx++) {
            const r = this.drivingRoads[rIdx];
            if (bodyInsideSingleRoadFast(actor, r, singleRoadMargin) && bodyInsideSingleRoadFast(next, r, singleRoadMargin)) {
              matched = { road: r, arr: [r], retryTick: 0 };
              break;
            }
          }
          if (matched) {
            vehicleSingleRoadCache.set(actor, matched);
            guardRoads = matched.arr;
          } else {
            const localRoads = localVehicleRoads(this.roads, actor);
            vehicleSingleRoadCache.set(actor, { road: null, arr: localRoads, retryTick: this.tick + 4 });
            guardRoads = localRoads;
          }
        } else if (entry?.arr) {
          guardRoads = localVehicleRoads(this.roads, actor);
        }
      }
      const guard =
        stationaryAmbientVehicle ||
        (metroV5 && actor.type === "pedestrian" && filteredNearby.length === 0) ||
        (metroV5 && actor !== this.player && actor.type === "vehicle" && guardRoads?.length === 1 && filteredNearby.length === 0)
          ? worldGuardClear
          : allowCityCurb
            ? sweepSafeWithCurbs(actor, next, filteredNearby, this.roads, this.curbs)
            : sweepSafe(
                actor,
                next,
                filteredNearby,
                guardRoads,
              );
      if (!guard.safe) {
        if (actor !== this.player && this.config?.decisionCoPilot === SEQUENTIAL_COPILOT_PROFILE) {
          recordHighwayFollowerGuardImpact(this, actor, guard, actor.speed ?? 0);
        }
        contact = null;
        // Stopping is the sole fallback. No positional correction or in-place yaw.
        if (next === _ambientVehicleNextScratch) {
          next.x = actor.x;
          next.z = actor.z;
          next.heading = actor.heading;
          next.speed = 0;
          next.steer = next.steer ?? actor.steer;
          next.reason = guard.reason;
          next.blockedBy = guard.actor;
        } else {
          next = {
            ...actor,
            heading: actor.type === "pedestrian" ? next.heading : actor.heading,
            speed: 0,
            steer: next.steer ?? actor.steer,
            reason: guard.reason,
            blockedBy: guard.actor,
          };
        }
        if (actor === this.player && actor.reason !== guard.reason)
          this.metrics.interventions++;
        if (this.district && actor.districtSources)
          next.districtSources = { ...actor.districtSources, finalMps: 0, appliedSource: "physical-guard" };
      }
      if (
        actor !== this.player &&
        actor.type === "vehicle" &&
        this.config?.interactionProfile === WHEEL_SCRUB_MODE &&
        (!metroV5 || this._activeJoltActors?.has(actor))
      ) {
        const rx = getActorImpactReaction(actor);
        const instantDv = consumeActorPendingLongDv(actor);
        if (
          rx.active &&
          (Math.abs(instantDv) > 1e-5 ||
            Math.abs(rx.lateralPushMps) > 1e-4 ||
            Math.abs(rx.longitudinalPushMps) > 1e-4 ||
            Math.abs(rx.yawPushRadS) > 1e-4)
        ) {
          const basePose = guard.safe ? next : actor;
          const shovedHeading = basePose.heading + rx.yawPushRadS * STEP;
          const shS = Math.sin(shovedHeading);
          const shC = Math.cos(shovedHeading);
          const nextSpeedVal = clamp(
            (instantDv !== 0 ? (actor.speed ?? basePose.speed) + instantDv : basePose.speed),
            -Math.max(4, (actor.maxSpeed ?? 16) * 0.35),
            Math.max(actor.maxSpeed ?? 16, Math.abs(actor.speed ?? 0)) * 1.25,
          );
          const shovedCandidate = collisionPoseInto(basePose);
          shovedCandidate.x = basePose.x + shC * rx.lateralPushMps * STEP + shS * rx.longitudinalPushMps * STEP;
          shovedCandidate.z = basePose.z - shS * rx.lateralPushMps * STEP + shC * rx.longitudinalPushMps * STEP;
          shovedCandidate.heading = shovedHeading;
          const nonTouchingNearby = _nonTouchingScratch;
          nonTouchingNearby.length = 0;
          for (const a of filteredNearby) if (!overlaps(actor, a, 0.12)) nonTouchingNearby.push(a);
          const zeroGapClear = !filteredNearby.some((a) =>
            overlaps(shovedCandidate, a, a.type === "pedestrian" ? 0.35 : 0),
          ) && !overlaps(shovedCandidate, this.player);
          if (
            zeroGapClear &&
            (!this.roads?.length || bodyOnRoad(shovedCandidate, this.roads)) &&
            sweepSafe(actor, shovedCandidate, nonTouchingNearby, this.roads).safe
          ) {
            // Accepted poses retain the source state; rejected probes never need a full copy.
            next = { ...basePose, x: shovedCandidate.x, z: shovedCandidate.z, heading: shovedHeading, speed: nextSpeedVal };
          }
        }
      }
      if (actor === this.player) {
        let terrainOffsets = null;
        let curbScrub = null;
        if (allowCityCurb && guard.safe) {
          if (this.config?.manualDriveProfile === LIVE_MANUAL_DRIVE_PROFILE) markManualCurbPose(next);
          terrainOffsets = acceptCurbPose(this.curbs, this.roads, next);
          curbScrub = computeCurbWheelScrub(actor, next, this.curbs, this.roads, STEP, {
            applyDeflection: !contact,
          });
          if (curbScrub.active && curbScrub.adjustedPose !== next) {
            const scrubGuard = sweepSafeWithCurbs(actor, curbScrub.adjustedPose, filteredNearby, this.roads, this.curbs);
            if (scrubGuard.safe) {
              next = curbScrub.adjustedPose;
              if (this.config?.manualDriveProfile === LIVE_MANUAL_DRIVE_PROFILE) markManualCurbPose(next);
              terrainOffsets = acceptCurbPose(this.curbs, this.roads, next);
            }
          }
        } else if (actor.curbSupportId && this.pursuit?.phase !== "running") {
          next.y = next.supportHeightM = 0;
          next.curbSupportId = null;
        }
        if (cityIntegrity && next.steer !== actor.steer) {
          // A stopped chassis can still sweep a steerable tyre into a nearby solid.
          const withoutSteering = collisionPoseInto(next);
          withoutSteering.steer = actor.steer;
          if (nearby.some(body => overlaps(next, body) && !overlaps(withoutSteering, body)))
            next.steer = actor.steer;
        }
        const latchedId = actor.vehicle?.contact?.hitId;
        const latchedObstacle = latchedId ? nearby.find(a => a.id === latchedId) : null;
        // Keep numerical zero-gap scraping in one episode; leaving the actual
        // footprint (including a 2 mm contact band) permits a later new impact.
        const contactSeparated = actor.spec?.contactResponse === "inelastic-slide-v1" &&
          latchedId != null && contact?.hitId !== latchedId &&
          (!latchedObstacle || !overlaps(next, latchedObstacle, .002));
        const playerSurface = this.terrain
          ? sampleWorldVehicleSurface(this, next, this._acceptedSurfaceScratch)
          : null;
        if (this.terrain?.flyover) next.ground = playerSurface.ground;
        const needNitroStep = Boolean(
          manualActionForNitro ||
          actor.nitroCharge < 1 ||
          actor.nitroActive ||
          actor.nitroIntensity > 0,
        );
        if (needNitroStep && !controlledTest) {
          const baseSuppressed = Boolean(actor.nitroSuppressedByPedestrian);
          const stepSuppressed = Boolean(baseSuppressed || pedSuppressedNitro);
          next.nitroCharge = Number.isFinite(actor.nitroCharge) ? actor.nitroCharge : 1;
          next.nitroActive = Boolean(actor.nitroActive);
          next.nitroIntensity = Number.isFinite(actor.nitroIntensity) ? actor.nitroIntensity : 0;
          next.nitroSuppressedByPedestrian = stepSuppressed;
          const pinnedStationary =
            !guard.safe ||
            Boolean(contact) ||
            (Math.abs(next.speed) <= 0.15 && Math.abs(appliedCommand?.targetSpeed ?? 1) <= 0.05) ||
            (Math.abs(next.speed) <= 0.005 && Math.abs(actor.speed) <= 0.005);
          const actionToStep = pinnedStationary
            ? { ...(manualActionForNitro ?? PURSUIT_STOP), nitro: 0, throttle: 0, brake: 1 }
            : (manualActionForNitro ?? PURSUIT_STOP);
          stepNitroTank(next, actionToStep, STEP);
          next.nitroSuppressedByPedestrian = stepSuppressed;
        } else {
          next.nitroCharge = Number.isFinite(actor.nitroCharge) ? actor.nitroCharge : 1;
          next.nitroActive = false;
          next.nitroIntensity = Number.isFinite(actor.nitroIntensity) ? actor.nitroIntensity : 0;
          next.nitroSuppressedByPedestrian = Boolean(actor.nitroSuppressedByPedestrian);
        }
        next.vehicle = advanceVehicleState(actor, next, appliedCommand, STEP, {
          tick: this.tick,
          contact,
          contactSeparated,
          surface: playerSurface,
          curbScrub,
          scraping: contact?.scraping ?? null,
          driverCommand: this.mode === "manual" && !controlledTest
            ? (manualActionForNitro && actor.spec?.manualDriveProfile === LIVE_MANUAL_DRIVE_PROFILE
              ? { ...this.input, action: manualActionForNitro }
              : this.input)
            : null,
        });
        if (playerSurface?.wheelSamples) {
          for (const [wheel, sample] of Object.entries(playerSurface.wheelSamples))
            next.vehicle.interaction.wheels[wheel].surfaceKind = sample.surfaceKind;
        }
        if (terrainOffsets) {
          const suspension = next.vehicle.suspension;
          const { wheelOffsetsM } = suspension;
          suspension.terrainOffsetsM = terrainOffsets;
          const limit = playerVehicleDimensions(actor).suspensionTravelM;
          for (const wheel of Object.keys(terrainOffsets))
            wheelOffsetsM[wheel] = clamp(wheelOffsetsM[wheel] + terrainOffsets[wheel], -limit, limit);
        }
        if (contact && physicalBarrier) {
          this.vehicleTest.phase = "contact";
          this.vehicleTest.contactTick = this.tick;
          this.vehicleTest.impact = {
            ...next.vehicle.damage.lastImpact,
            hitId: contact.hitId,
          };
          this.input = { targetSpeed: 0, steer: 0 };
        }
      }
      const moved = distance(actor, next);
      if (actor.type === "pedestrian") {
        next.accelerationMps2 = (next.speed - actor.speed) / STEP;
        next.motionTimeS = (this.tick + 1) * STEP;
      }
      const oldPrevious = actor.previous;
      if (actor.type !== "pedestrian") copyVehicleMotion(next, actor);
      if (next === _ambientVehicleNextScratch) {
        actor.x = next.x;
        actor.z = next.z;
        actor.heading = next.heading;
        actor.speed = next.speed;
        actor.steer = next.steer;
        if (next.arcadeSlip !== undefined) actor.arcadeSlip = next.arcadeSlip;
        if (next.chaseSlipRad !== undefined) actor.chaseSlipRad = next.chaseSlipRad;
        actor.reason = next.reason;
        actor.blockedBy = next.blockedBy;
        if (next.districtSources !== undefined) actor.districtSources = next.districtSources;
        actor.previous = oldPrevious;
        actor.distance += moved;
        actor.wait = moved < 0.001 ? actor.wait + STEP : 0;
      } else {
        Object.assign(actor, next);
        actor.previous = oldPrevious;
        actor.distance += moved;
        actor.wait = moved < 0.001 ? actor.wait + STEP : 0;
      }
      if (contact) commitImpact?.();
      if (moved > 0) {
        if (metroV5) {
          const mp = acquireMovedPose(movedPosePool, ctx.movedPoseIdx++);
          mp.id = actor.id;
          mp.type = actor.type;
          mp.kind = actor.kind;
          mp.vehicleKind = actor.vehicleKind;
          mp.spec = actor.spec;
          mp.x = actor.x;
          mp.z = actor.z;
          mp.heading = actor.heading;
          mp.speed = actor.speed;
          mp.length = actor.length;
          mp.width = actor.width;
          mp.radius = actor.radius;
          if (actor.spec?.cityIntegrity === CITY_INTEGRITY_V1) {
            mp.steer = actor.steer;
            mp.vehicleModel = actor.vehicleModel;
            mp.giantScale = actor.giantScale;
          } else {
            mp.steer = undefined;
            mp.vehicleModel = undefined;
            mp.giantScale = undefined;
          }
          reserved.add(mp);
        } else {
          reserved.add(copyStepPoseInto(actor, movedPosePool[ctx.movedPoseIdx++] ??= {}));
        }
      }
      if (actor === this.player) {
        this.metrics.distance += moved;
        if (moved < 0.001 && this.mode === "auto" && actor.path.length)
          this.metrics.waitSeconds += STEP;
      }
  }
  _finishStep(metroV5) {
    this.updateSensors(this.tick % 6 === 0);
    const hasSignals = this.junctionGroups.length > 0;
    if (metroV5 && !hasSignals) {
      if (this._queueActorsSourceLen !== this.actors.length) {
        this._queueVehicleActors = this.actors.filter((a) => a.type === "vehicle");
        this._queueActorsSourceLen = this.actors.length;
      }
      const qv = this._queueVehicleActors;
      let over5 = 0;
      let over20 = 0;
      let maxWait = 0;
      _stoppedVehiclesScratch.length = 0;
      for (let qIdx = 0, qLen = qv.length; qIdx < qLen; qIdx++) {
        const va = qv[qIdx];
        if (va.id === "player") continue;
        const w = va.wait;
        if (w > maxWait) maxWait = w;
        if (va.speed < 0.15 && w >= 5) {
          over5++;
          if (w >= 20) over20++;
          _stoppedVehiclesScratch.push(va);
        }
      }
      this.metrics.trafficStoppedOver5 = over5;
      this.metrics.trafficStoppedOver20 = over20;
      this.metrics.longestCurrentTrafficWait = maxWait;
      this.metrics.trafficBlockingCycles =
        over5 >= 2 ? trafficQueueStats(_stoppedVehiclesScratch).trafficBlockingCycles : 0;
    } else {
      let queueActors = this.actors;
      if (metroV5) {
        if (this._queueActorsSourceLen !== this.actors.length) {
          this._queueVehicleActors = this.actors.filter((a) => a.type === "vehicle");
          this._queueActorsSourceLen = this.actors.length;
        }
        queueActors = this._queueVehicleActors;
      }
      Object.assign(
        this.metrics,
        trafficQueueStats(
          queueActors,
          hasSignals ? (actor) => signalSpeedLimit(this, actor) === Infinity : () => true,
        ),
      );
    }
    this.metrics.peakTrafficWait = Math.max(
      this.metrics.peakTrafficWait,
      this.metrics.longestCurrentTrafficWait,
    );
    this.tick++;
    stepEmergencyScenarioActors(this);
    if (this.pursuit) syncPursuitStatus(this);
    if (this.districtCase && this.districtCase.id !== "ambient") {
      const state = this.districtCase;
      const elapsedS = (this.tick - state.startedTick) * STEP;
      const start = state.playerStart;
      if (state.firstLaneEntryS === null && this.actors.some((actor) =>
        actor.type === "pedestrian" && Math.abs(
          (actor.x - start.x) * Math.cos(start.heading) -
          (actor.z - start.z) * Math.sin(start.heading)) <= this.player.width / 2 + actor.radius))
        state.firstLaneEntryS = elapsedS;
      if (this.destination && !this.player.path.length && this.player.speed === 0
          && distance(this.player, state.goal) <= 0.8
          && this.actors.every((actor) => actor.type !== "vehicle" || actor === this.player || actor.districtTripCompleted)) {
        state.phase = "complete";
        state.completedAtS = elapsedS;
      }
      if (elapsedS > 90 && state.phase !== "complete") {
        state.error = "The district encounter did not reach its declared goal.";
        this.input = { targetSpeed: 0, steer: 0 };
      }
    }
    if (this.visionLab) {
      const state = this.visionLab;
      const timeS = this.tick * STEP;
      if (state.firstSensorTriggerS === null && this.sensors.rawM.some((range) => range <= 5))
        state.firstSensorTriggerS = timeS;
      if (state.firstLaneEntryS === null && this.actors.some((actor) =>
        actor.type === "pedestrian" && Math.abs(actor.x) < this.player.width / 2 + actor.radius))
        state.firstLaneEntryS = timeS;
      if (timeS >= 24 && this.player.z < state.goalZ)
        state.error = "The bounded case timed out before reaching its goal.";
      if (this.player.z >= state.goalZ || state.error)
        this.input = { targetSpeed: 0, steer: 0 };
      if ((this.player.z >= state.goalZ || state.error) && this.player.speed === 0) {
        state.phase = "complete";
        state.completedAtS = timeS;
      }
    }
  }
  updateJunctions() {
    return updateJunctions(this);
  }
  audit() {
    const errors = [];
    const ghost = this.pursuit?.survival?.active?.kind === "ghost";
    for (let i = 0; i < this.actors.length; i++) {
      const actor = this.actors[i];
      if (
        ![actor.x, actor.z, actor.heading, actor.speed].every(Number.isFinite)
      )
        errors.push(`non-finite:${actor.id}`);
      if (actor.type === "vehicle" && !bodyOnRoad(actor, this.roads))
        errors.push(`off-road:${actor.id}`);
      for (const other of [...this.actors.slice(i + 1), ...this.statics])
        if (!(ghost && survivalGhostPair(this, actor, other)) && overlaps(actor, other))
          errors.push(`overlap:${actor.id}:${other.id}`);
    }
    return errors;
  }
  state() {
    const crowdAheadCount = getCrowdAheadCount(this);
    if (this.pursuit) syncPursuitStatus(this);
    return {
      tick: this.tick,
      mode: this.mode,
      environment: this.environment,
      crowdAheadCount,
      lastCrowdSpawn: this.lastCrowdSpawn ?? null,
      player: {
        id: this.player.id,
        type: this.player.type,
        ...(this.player.vehicleModel === KING_LONG_MICROBUS_ID ? { vehicleModel: this.player.vehicleModel } : {}),
        x: this.player.x,
        z: this.player.z,
        y: this.player.y ?? 0,
        heading: this.player.heading,
        speed: this.player.speed,
        steer: this.player.steer ?? 0,
        maxSpeed: this.player.maxSpeed,
        nitroCharge: this.player.nitroCharge,
        nitroActive: this.player.nitroActive,
        nitroIntensity: this.player.nitroIntensity,
        nitroSuppressedByPedestrian: this.player.nitroSuppressedByPedestrian,
        vehicle: this.player.vehicle ? structuredClone(this.player.vehicle) : null,
      },
      pursuit: this.pursuit
        ? {
            ...pursuitSnapshot(this),
            status: { ...this.pursuit.status },
          }
        : null,
      ...(this.streetChaos ? { streetChaos: streetChaosSnapshot(this) } : {}),
    };
  }
  snapshot() {
    return {
      version: VERSION,
      environment: this.environment,
      config: this.config,
      tick: this.tick,
      mode: this.mode,
      policy: this.policy?.id ?? null,
      destination: this.destination,
      rng: this.rng.state,
      metrics: { ...this.metrics },
      scenario: this.scenario,
      vehicleTest: this.vehicleTest ? structuredClone(this.vehicleTest) : null,
      sensors: this.sensors,
      visualMode: this.visualMode,
      visualState: this.visualState ? structuredClone(this.visualState) : null,
      visionLab: this.visionLab ? structuredClone(this.visionLab) : null,
      ...(this.pursuit ? { pursuit: pursuitSnapshot(this) } : {}),
      ...(this.cityEncounters ? { cityEncounters: {
        nextTick: this.cityEncounters.nextTick, rng: this.cityEncounters.rng.state,
        events: this.cityEncounters.events.map(event => ({ ...event })),
      } } : {}),
      ...(this.district ? {
        district: { id: this.district.id, version: this.district.version,
          case: this.districtCase ? structuredClone(this.districtCase) : null,
          speedState: structuredClone(this.districtSpeedState),
          behavior: districtBehaviorDiagnostics(this) },
      } : {}),
      statics: this.statics.map((a) => ({ ...a })),
      actors: this.actors.map((a) => ({
        id: a.id,
        type: a.type,
        ...(a.vehicleModel === KING_LONG_MICROBUS_ID ? { vehicleModel: a.vehicleModel } : {}),
        x: a.x,
        z: a.z,
        heading: a.heading,
        speed: a.speed,
        steer: a.steer ?? 0,
        distance: a.distance,
        reason: a.reason,
        cursor: a.cursor ?? 0,
        ...(a.ground ? { ground: { ...a.ground } } : {}),
        ...(this.pursuit && a.pursuitRole ? { pursuitRole: a.pursuitRole, policeTactic: a.policeTactic } : {}),
        ...(a.vehicle ? { vehicle: structuredClone(a.vehicle) } : {}),
        ...(this.district && a.districtSources ? { districtSources: structuredClone(a.districtSources) } : {}),
        ...(a.type === "pedestrian" ? {
          body: structuredClone(a.body), motionMode: a.motionMode,
          accelerationMps2: a.accelerationMps2, motionTimeS: a.motionTimeS,
          ...(a.impact ? { impact: { ...a.impact } } : {}),
        } : {}),
      })),
    };
  }

  replay() {
    return {
      version: VERSION,
      environment: this.environment,
      config: this.config,
      totalTicks: this.tick,
      events: structuredClone(this.events),
    };
  }
  static *reconstruct(data, shouldYield) {
    if (
      data?.version !== VERSION ||
      !["city", "lab", "vehicle", "vision", "egypt", "pursuit", "metro"].includes(data.environment) ||
      !Number.isSafeInteger(data.totalTicks) ||
      data.totalTicks < 0 ||
      data.totalTicks > 60 * 60 * 24 ||
      !Array.isArray(data.events)
    )
      throw new Error("Unsupported replay");
    let lastTick = -1;
    for (const event of data.events) {
      if (
        !Number.isSafeInteger(event.tick) ||
        event.tick < 0 ||
        event.tick < lastTick ||
        event.tick > data.totalTicks ||
        ![
          "drive",
          "mode",
          "destination",
          "scenario",
          "stop",
          "policy",
          "visual-observation",
          "visual-reset",
          "visual-mode",
          "vision-run",
          "vehicle-test",
          "player-vehicle",
          "pedestrian-motion",
          "district-run",
          "pursuit-run",
          "pursuit-drive",
          "pursuit-driver-physics",
          "pursuit-use",
          "pursuit-policy",
          "street-pursuit-start",
          "street-pursuit-stop",
          "spawn-crowd-ahead",
          "street-chaos-start",
          "street-chaos-stop",
          "street-chaos-event",
          "street-chaos-driver",
          "vehicle-speed-control",
          "manual",
        ].includes(event.command?.type) ||
        (event.command.type === "vehicle-test" &&
          (data.environment !== "vehicle" ||
            !["run", "reset"].includes(event.command.operation) ||
            (event.command.heavy !== undefined && typeof event.command.heavy !== "boolean"))) ||
        (event.command.type === "player-vehicle" &&
          (data.environment !== "metro" || !isPlayerVehicleModel(event.command.model))) ||
        (event.command.type === "pursuit-driver-physics" &&
          (data.environment !== "metro" || typeof event.command.active !== "boolean"))
      )
        throw new Error("Invalid replay event");
      lastTick = event.tick;
    }
    const options = {
      ...data.config,
      trackerVersion: data.config?.trackerVersion === undefined ? LEGACY_VISUAL_TRACKER_VERSION : data.config.trackerVersion,
      ...(data.environment === "metro" && data.config?.cityVersion === 5
        ? {
          ...(data.config.vehicleDynamics === undefined ? { vehicleDynamics: "legacy" } : {}),
          ...(data.config.terrainProfile === undefined ? { terrainProfile: "flat" } : {}),
          ...(data.config.interactionProfile === undefined ? { interactionProfile: "none" } : {}),
          ...(data.config.cityPropProfile === undefined ? { cityPropProfile: "none" } : {}),
        } : {}),
    };
    const world = new World(options, data.environment);
    const applyCommand = ({ command }) => {
      const result = world.command(command);
      if (command.type === "player-vehicle" && !result.changed)
        throw new Error(`Invalid replay vehicle swap: ${result.error ?? "model was already selected"}`);
    };
    let index = 0;
    while (world.tick < data.totalTicks) {
      while (
        index < data.events.length &&
        data.events[index].tick === world.tick
      )
        applyCommand(data.events[index++]);
      const beforeTick = world.tick;
      world.step();
      if (world.tick === beforeTick)
        throw new Error("Replay cannot advance a stopped scene without its recorded run event");
      if (world.tick % 120 === 0 || shouldYield?.()) yield world;
    }
    while (index < data.events.length && data.events[index].tick === world.tick)
      applyCommand(data.events[index++]);
    return world;
  }
  static fromReplay(data) {
    const steps = World.reconstruct(data);
    let result = steps.next();
    while (!result.done) result = steps.next();
    return result.value;
  }
}

function validateRecordedSensorEscapeGoal(goal, tick) {
  const keys = ["id", "roadId", "x", "z", "heading", "sensorPlanned", "selectedTick", "routeLengthM", "observedThreats"];
  if (!goal || typeof goal !== "object" || Object.keys(goal).length !== keys.length ||
      !keys.every(key => Object.hasOwn(goal, key)) || goal.sensorPlanned !== true ||
      !["x", "z", "heading", "routeLengthM"].every(key => Number.isFinite(goal[key])) ||
      goal.routeLengthM <= 0 ||
      !Number.isSafeInteger(goal.selectedTick) || goal.selectedTick < 0 || goal.selectedTick > tick ||
      !Number.isSafeInteger(goal.observedThreats) || goal.observedThreats < 0 ||
      typeof goal.roadId !== "string" || !goal.roadId || goal.roadId.length > 128 ||
      goal.id !== `sensor-escape:${goal.selectedTick}:${goal.roadId}`)
    throw new TypeError("Invalid recorded sensor escape goal");
  return Object.freeze({ ...goal });
}

function validatePracticeCommand(command, canLearn, canLoad) {
  if (command.learn !== undefined && (!canLearn || typeof command.learn !== "boolean"))
    throw new TypeError("Practice needs a boolean option on a learning pursuit");
  if (command.checkpoint !== undefined) {
    if (!canLoad) throw new TypeError("A Lab checkpoint requires a pack pursuit");
    validatePackPolicy(command.checkpoint);
  }
}
