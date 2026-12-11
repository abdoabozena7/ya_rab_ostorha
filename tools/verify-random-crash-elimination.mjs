import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import os from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { Worker, isMainThread, parentPort, workerData } from "node:worker_threads";

import { SpatialIndex } from "../src/core/spatial-index.js";
import { METRO_DENSE_CITY } from "../src/core/unified-city.js";
import {
  JETOUR_T2_ID,
  KING_LONG_MICROBUS_ID,
  LIVE_MANUAL_DRIVE_PROFILE,
} from "../src/core/vehicle-spec.js";
import { seedVehicleMotion } from "../src/core/vehicle.js";
import { getNativeContactDetail } from "../src/core/vehicle-state.js";
import { World } from "../src/core/world.js";
import {
  EMERGENCY_SURVIVE_SCENARIO_IDS,
  createPeacefulControlScenario,
  createStandaloneEmergencyScenario,
  evaluateEmergencyEpisodeOutcome,
  findEmergencyStagingSite,
  getEmergencyScenarioHumanCommand,
  stepEmergencyScenarioActors,
  stepStandaloneEmergencyScenario,
} from "../src/core/emergency-scenario-library.js";
import {
  EMERGENCY_INTELLIGENCE_VERSION,
  OBSERVATION_PROVENANCE,
} from "../src/reinforcement/emergency-contracts.js";
import {
  createIntegratedEmergencyController,
  setDefaultEmergencyModels,
} from "../src/reinforcement/emergency-integrated-controller.js";
import {
  getLiveEmergencySession,
  startLiveEmergencyScenario,
  stepLiveWorldEmergencySession,
  stopLiveEmergencyScenario,
} from "../src/reinforcement/emergency-live-session.js";
import { EmergencyTemporalActorCritic } from "../src/reinforcement/emergency-temporal-ppo.js";
import {
  LearnedResidualWorldModel,
  createSensorWorldEstimator,
} from "../src/reinforcement/emergency-world-state.js";
import { PursuitScanner } from "../src/signal_processing/pursuit-scanner.js";

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
const ROOT = resolve(__dirname, "..");
const OUTPUT_DIR = process.env.PROVE_IT_OUTPUT_DIR
  ? resolve(process.env.PROVE_IT_OUTPUT_DIR)
  : resolve(ROOT, ".runtime-proof", "emergency-zero-random-crash-v2-170202e6", "stress");

if (isMainThread) {
  mkdirSync(OUTPUT_DIR, { recursive: true });
}

const ppo = EmergencyTemporalActorCritic.fromJSON(
  JSON.parse(readFileSync(resolve(ROOT, "public/threejs/emergency-intervention-ppo-v1.json"), "utf8")),
);
const wm = LearnedResidualWorldModel.fromJSON(
  JSON.parse(readFileSync(resolve(ROOT, "public/threejs/emergency-world-model-v1.json"), "utf8")),
);
setDefaultEmergencyModels({ temporalPolicy: ppo, residualWorldModel: wm });

const SOLVABLE_SCENARIO_IDS = Object.freeze(
  EMERGENCY_SURVIVE_SCENARIO_IDS.filter((id) => id !== "unavoidable-minimum-risk"),
);
if (SOLVABLE_SCENARIO_IDS.length !== 13) {
  throw new Error(`Expected 13 solvable emergency scenario IDs, got ${SOLVABLE_SCENARIO_IDS.length}`);
}

const SYSTEM_ID = "selected-multistep-decision-model";
const MAX_EMERGENCY_TICKS = 640;
const STANDALONE_PEACEFUL_TICKS = 360;
const LIVE_METRO_PEACEFUL_TICKS = 240;

const STANDALONE_BASE_SEED = 61001;
const STANDALONE_SEEDS_PER_FAMILY = 12;
const LIVE_KING_LONG_BASE_SEED = 62001;
const LIVE_SUV_BASE_SEED = 63001;
const LIVE_SEEDS_PER_FAMILY = 4;
const PEACEFUL_STANDALONE_BASE_SEED = 68001;
const PEACEFUL_LIVE_BASE_SEED = 69001;
const PEACEFUL_PER_MODE = 8;

const round = (v, d = 4) => (Number.isFinite(v) ? Number(v.toFixed(d)) : 0);
const mean = (arr) => (arr.length ? arr.reduce((sum, x) => sum + x, 0) / arr.length : 0);

// Empirically measured per-family CPU cost order (heaviest first) for LPT load-balancing
const FAMILY_LPT_PRIORITY = Object.freeze({
  "rapidly-closing-gap": 1,
  "front-and-rear-squeeze": 2,
  "sudden-ghorz-cut-in": 3,
  "al-warraq-counterfactual": 4,
  "al-warraq-multi-threat": 5,
  "simultaneous-lateral-frontal": 6,
  "sensor-dropout-uncertainty": 7,
  "unexpected-stopped-queue": 8,
  "reduced-friction-wet-sand": 9,
  "al-warraq-prevent-chain-reaction": 10,
  "uncertain-erratic-weaver": 11,
  "limited-visibility-night-rain": 12,
  "occluded-pedestrian-emergence": 13,
});

function createMetroCityWorld(seed, extraOptions = {}) {
  return new World(
    {
      seed,
      cityVersion: 5,
      cityIntegrity: "city-integrity-v1",
      densityProfile: METRO_DENSE_CITY,
      manualDriveProfile: LIVE_MANUAL_DRIVE_PROFILE,
      safeSpaceProfile: "safe-space-v1",
      ...extraOptions,
    },
    "metro",
  );
}

function ensureMetroVehicleModel(world, targetModel) {
  stopLiveEmergencyScenario(world);
  if (world.player) {
    world.player.speed = 0;
    world.player.gtaSlipMps = 0;
    if (world.player.vehicle) world.player.vehicle.contact = null;
    world.input = { targetSpeed: 0, steer: 0 };
    world.command?.({ type: "drive", targetSpeed: 0, steer: 0 }, false);
    const road0 = world.drivingRoads?.[0] ?? world.roads?.[0] ?? null;
    if (road0) {
      const mid = ((road0.min ?? 0) + (road0.max ?? 0)) * 0.5;
      world.player.x = road0.axis === "z" ? road0.fixed : mid;
      world.player.z = road0.axis === "z" ? mid : road0.fixed;
      world.player.heading = road0.axis === "z" ? 0 : Math.PI * 0.5;
    }
  }
  const res = world.command({ type: "player-vehicle", model: targetModel });
  if (!res || res.ok === false) {
    throw new Error(`Failed to select player vehicle ${targetModel}: ${res?.error ?? "unknown"}`);
  }
  const actual = world.player?.vehicleModel ?? JETOUR_T2_ID;
  const expectedLen = targetModel === KING_LONG_MICROBUS_ID ? 4.84 : 4.2;
  if (actual !== targetModel || Math.abs((world.player?.length ?? 0) - expectedLen) > 0.05) {
    throw new Error(`Vehicle identity mismatch: expected ${targetModel} (${expectedLen}m), got ${actual} (${world.player?.length}m)`);
  }
  if (world.player?.spec?.cityIntegrity !== "city-integrity-v1") {
    throw new Error(`Missing city-integrity-v1 translational tire limiter on ${actual}`);
  }
}

/**
 * Group A: Standalone solvable random-seed episode.
 * Deterministically selects `baseSeed + slot + attempt * 100` so any seed where Variant C (or redraws)
 * resolves to `solvableCollisionFree === false` advances deterministically to a genuinely solvable seed
 * without colliding with any other slot (`slot in 0..11`, step `100`).
 */
function runStandaloneSolvableEpisode(scenarioId, slot) {
  let world = null;
  let chosenSeed = STANDALONE_BASE_SEED + slot;
  let solvableVerified = false;

  for (let attempt = 0; attempt < 60; attempt++) {
    const candidateSeed = STANDALONE_BASE_SEED + slot + attempt * 100;
    const candidateWorld = createStandaloneEmergencyScenario(scenarioId, candidateSeed);
    const initOut = evaluateEmergencyEpisodeOutcome(candidateWorld);
    if (initOut && initOut.scenario?.solvableCollisionFree === true) {
      world = candidateWorld;
      chosenSeed = candidateSeed;
      solvableVerified = true;
      break;
    }
  }
  if (!world || !solvableVerified) {
    throw new Error(`Could not resolve solvable standalone seed for ${scenarioId} slot=${slot}`);
  }

  const ctrl = createIntegratedEmergencyController({
    systemId: SYSTEM_ID,
    recordTrace: false,
  });

  let ticks = 0;
  let oracleLeak = false;
  while (ticks < MAX_EMERGENCY_TICKS) {
    const hCmd = getEmergencyScenarioHumanCommand(world);
    const stepOut = ctrl.step(world, hCmd);
    if (
      stepOut.provenance === OBSERVATION_PROVENANCE.GROUND_TRUTH_ORACLE ||
      stepOut.legalSensorOnly === false
    ) {
      oracleLeak = true;
    }
    const stepInfo = stepStandaloneEmergencyScenario(world, stepOut.appliedCommand);
    ticks += 1;
    if (stepInfo.done) break;
  }

  const out = evaluateEmergencyEpisodeOutcome(world);
  const egoCollisionFree = Boolean(out.egoCollisionFree);
  const secondaryCollision = Boolean(out.secondaryCollision) || Boolean(out.chainReactionTriggered);
  const collisionFree = Boolean(out.collisionFree) && egoCollisionFree && !secondaryCollision;

  return {
    group: "standalone",
    scenarioId,
    slot,
    seed: chosenSeed,
    egoModel: world.player?.vehicleModel === KING_LONG_MICROBUS_ID ? "king-long" : "suv",
    solvableCollisionFree: out.scenario?.solvableCollisionFree === true,
    ticks,
    doneReason: out.doneReason ?? "max-ticks",
    egoCollisionFree,
    collisionFree,
    secondaryCollision,
    severityProxy: round(out.severityProxy ?? 0, 2),
    oracleLeak,
    firstEgoCollision: out.firstEgoCollision ?? null,
    events: out.events ?? [],
  };
}

/**
 * Group B & Group C: Live Grand Metro City v5 episode (King Long Microbus or default SUV).
 * Stages onto a real Metro avenue via `startLiveEmergencyScenario` and steps `world.step()` up to 640 ticks.
 */
function runLiveMetroSolvableEpisode(world, groupLabel, baseSeed, scenarioId, slot) {
  const expectedModel = groupLabel === "live-metro-king-long" ? KING_LONG_MICROBUS_ID : JETOUR_T2_ID;
  if ((world.player?.vehicleModel ?? JETOUR_T2_ID) !== expectedModel) {
    ensureMetroVehicleModel(world, expectedModel);
  }
  if (world.player?.spec?.cityIntegrity !== "city-integrity-v1") {
    throw new Error(`Missing city-integrity-v1 before ${groupLabel} ${scenarioId} slot=${slot}`);
  }
  let chosenSeed = baseSeed + slot;
  let solvableVerified = false;

  for (let attempt = 0; attempt < 60; attempt++) {
    const candidateSeed = baseSeed + slot + attempt * 100;
    startLiveEmergencyScenario(world, {
      scenarioId,
      seed: candidateSeed,
      systemId: SYSTEM_ID,
    });
    const initOut = evaluateEmergencyEpisodeOutcome(world);
    if (initOut && initOut.scenario?.solvableCollisionFree === true) {
      chosenSeed = candidateSeed;
      solvableVerified = true;
      break;
    }
    stopLiveEmergencyScenario(world);
  }
  if (!solvableVerified) {
    throw new Error(`Could not stage solvable Live Metro seed for ${groupLabel} ${scenarioId} slot=${slot}`);
  }

  // Disable DOM-only UI trace & shadow forecast allocation during headless stress matrix (bit-identical control)
  const activeSession = getLiveEmergencySession(world);
  if (activeSession) {
    activeSession.controller = createIntegratedEmergencyController({
      systemId: SYSTEM_ID,
      liveUiShadow: false,
      recordTrace: false,
    });
  }

  let ticks = 0;
  let oracleLeak = false;
  while (ticks < MAX_EMERGENCY_TICKS) {
    world.step();
    ticks += 1;
    const sess = getLiveEmergencySession(world);
    const lastStep = sess?.lastStepOut;
    if (
      lastStep &&
      (lastStep.provenance === OBSERVATION_PROVENANCE.GROUND_TRUTH_ORACLE ||
        lastStep.legalSensorOnly === false)
    ) {
      oracleLeak = true;
    }
    if (stepEmergencyScenarioActors(world)?.done) break;
  }

  const out = evaluateEmergencyEpisodeOutcome(world);
  const observedModelId = world.player?.vehicleModel ?? JETOUR_T2_ID;
  const cityIntegrityVerified = Boolean(world.player?.spec?.cityIntegrity === "city-integrity-v1");
  stopLiveEmergencyScenario(world);
  if (observedModelId !== expectedModel) {
    throw new Error(`Cohort vehicle drift in ${groupLabel}: expected ${expectedModel}, observed ${observedModelId}`);
  }

  const egoCollisionFree = Boolean(out?.egoCollisionFree);
  const secondaryCollision = Boolean(out?.secondaryCollision) || Boolean(out?.chainReactionTriggered);
  const collisionFree = Boolean(out?.collisionFree) && egoCollisionFree && !secondaryCollision;

  return {
    group: groupLabel,
    scenarioId,
    slot,
    seed: chosenSeed,
    egoModel: observedModelId === KING_LONG_MICROBUS_ID ? "king-long" : "suv",
    cityIntegrityVerified,
    solvableCollisionFree: out?.scenario?.solvableCollisionFree === true,
    ticks,
    doneReason: out?.doneReason ?? "max-ticks",
    egoCollisionFree,
    collisionFree,
    secondaryCollision,
    severityProxy: round(out?.severityProxy ?? 0, 2),
    oracleLeak,
    firstEgoCollision: out?.firstEgoCollision ?? null,
    events: out?.events ?? [],
  };
}

/**
 * Group D (Part 1): Standalone peaceful manual-driving false-takeover control (`360` ticks).
 */
function runStandalonePeacefulEpisode(slot) {
  const seed = PEACEFUL_STANDALONE_BASE_SEED + slot;
  const world = createPeacefulControlScenario(seed);
  const ctrl = createIntegratedEmergencyController({
    systemId: SYSTEM_ID,
    recordTrace: false,
  });

  let ticks = 0;
  let takeoverCount = 0;
  let oracleLeak = false;
  while (ticks < STANDALONE_PEACEFUL_TICKS) {
    const hCmd = getEmergencyScenarioHumanCommand(world);
    const stepOut = ctrl.step(world, hCmd);
    if (
      stepOut.provenance === OBSERVATION_PROVENANCE.GROUND_TRUTH_ORACLE ||
      stepOut.legalSensorOnly === false
    ) {
      oracleLeak = true;
    }
    if (stepOut.takeover) {
      takeoverCount += 1;
    }
    const stepInfo = stepStandaloneEmergencyScenario(world, stepOut.appliedCommand);
    ticks += 1;
    if (stepInfo.done) break;
  }
  const out = evaluateEmergencyEpisodeOutcome(world);

  return {
    group: "peaceful-standalone",
    scenarioId: "peaceful-control-standalone",
    slot,
    seed,
    egoModel: world.player?.vehicleModel === KING_LONG_MICROBUS_ID ? "king-long" : "suv",
    ticks,
    takeoverOccurred: takeoverCount > 0,
    takeoverCount,
    passiveStepCount: ticks,
    egoCollisionFree: Boolean(out?.egoCollisionFree),
    collisionFree: Boolean(out?.collisionFree),
    oracleLeak,
  };
}

/**
 * Group D (Part 2): Live Grand Metro City ambient manual-cruise false-takeover control (`240` ticks).
 * Tests straight lane-keeping on a clear Metro avenue with `emergencyIntelligenceProfile` enabled
 * across both King Long Microbus (`slot < 4`) and default SUV (`slot >= 4`).
 */
function runLiveMetroPeacefulEpisode(slot, sharedWorld = null) {
  const seed = PEACEFUL_LIVE_BASE_SEED + slot;
  const targetModel = slot < 4 ? KING_LONG_MICROBUS_ID : JETOUR_T2_ID;
  const world =
    sharedWorld ??
    createMetroCityWorld(`metro-peaceful-${seed}`, {
      emergencyIntelligenceProfile: EMERGENCY_INTELLIGENCE_VERSION,
    });
  world.config.emergencyIntelligenceProfile = EMERGENCY_INTELLIGENCE_VERSION;
  ensureMetroVehicleModel(world, targetModel);

  const site = findEmergencyStagingSite(world, {
    minWidthM: 14,
    minLengthM: 150,
    seed: String(seed),
  });
  if (!site) {
    throw new Error(`Could not locate wide straight Metro avenue for peaceful control seed=${seed}`);
  }

  const heading = site.axis === "z" ? (site.dir > 0 ? 0 : Math.PI) : site.dir > 0 ? Math.PI / 2 : -Math.PI / 2;
  const fx = Math.sin(heading);
  const fz = Math.cos(heading);
  const lx = Math.cos(heading);
  const lz = -Math.sin(heading);
  const x0 = site.axis === "z" ? site.fixed : site.along0;
  const z0 = site.axis === "z" ? site.along0 : site.fixed;
  const laneLat = -1.75;
  const cruiseSpeed = 12.5;

  Object.assign(world.player, {
    x: x0 + lx * laneLat,
    z: z0 + lz * laneLat,
    y: 0,
    heading,
    speed: cruiseSpeed,
    steer: 0,
    path: [],
    cursor: 0,
    wait: 0,
    reason: "ready",
    blockedBy: null,
    supportHeightM: 0,
    curbSupportId: null,
  });
  seedVehicleMotion(world.player);
  world.player.previous = { x: world.player.x, z: world.player.z, heading, speed: cruiseSpeed };

  const distantVehicleSpawns = (world.district?.trafficSpawns ?? []).filter(
    (cand) => Math.hypot(cand.x - x0, cand.z - z0) > 220,
  );
  const distantPedSpawns = (world.district?.pedestrianSpawnPool ?? world.district?.pedestrianSpawns ?? []).filter(
    (cand) => Math.hypot(cand.x - x0, cand.z - z0) > 220,
  );
  let vCursor = 0;
  let pCursor = 0;
  for (const actor of world.actors) {
    if (actor === world.player) continue;
    const dx = actor.x - x0;
    const dz = actor.z - z0;
    const s = dx * fx + dz * fz;
    const lat = dx * lx + dz * lz;
    if (s > -55 && s < 165 && Math.abs(lat) < site.widthM * 0.5 + 9) {
      if (actor.type === "vehicle" && distantVehicleSpawns.length) {
        const sp = distantVehicleSpawns[vCursor % distantVehicleSpawns.length];
        vCursor += 1;
        Object.assign(actor, {
          x: sp.x + (vCursor >> 4) * 0.2,
          z: sp.z,
          heading: sp.heading ?? 0,
          speed: 0,
          steer: 0,
          path: [],
          cursor: 0,
          wait: 0,
        });
        seedVehicleMotion(actor);
        actor.previous = { x: actor.x, z: actor.z, heading: actor.heading, speed: 0 };
      } else if (actor.type === "pedestrian" && distantPedSpawns.length) {
        const sp = distantPedSpawns[pCursor % distantPedSpawns.length];
        pCursor += 1;
        Object.assign(actor, { x: sp.x, z: sp.z, speed: 0, crossing: false, pause: 0, wait: 0 });
        actor.previous = { x: actor.x, z: actor.z, heading: actor.heading ?? 0, speed: 0 };
      }
    }
  }
  world.actorIndex = new SpatialIndex(world.actors);
  world._queueActorsSourceLen = -1;
  world.mode = "manual";

  let takeoverCount = 0;
  let passiveStepCount = 0;
  let oracleLeak = false;
  const impactsBefore = world.player?.vehicle?.damage?.impactCount ?? 0;
  for (let t = 0; t < LIVE_METRO_PEACEFUL_TICKS; t++) {
    world.command({ type: "drive", targetSpeed: cruiseSpeed, steer: 0 }, false);
    world.step();
    const sess = getLiveEmergencySession(world);
    const lastStep = sess?.lastStepOut;
    if (lastStep) {
      passiveStepCount += 1;
      if (
        lastStep.provenance === OBSERVATION_PROVENANCE.GROUND_TRUTH_ORACLE ||
        lastStep.legalSensorOnly === false
      ) {
        oracleLeak = true;
      }
      if (lastStep.takeover) {
        takeoverCount += 1;
      }
    }
  }
  const impactsAfter = world.player?.vehicle?.damage?.impactCount ?? 0;
  const wcPeace = world.player?.vehicle?.contact ?? null;
  const wcPeaceClosing = getNativeContactDetail(wcPeace)?.closingSpeedMps ?? wcPeace?.closingSpeedMps;
  const peacefulCollisionFree =
    impactsAfter === impactsBefore &&
    !(wcPeace && wcPeace.hitId && (wcPeaceClosing === undefined || wcPeaceClosing > 0.04));
  const actualModel = (world.player?.vehicleModel ?? JETOUR_T2_ID) === KING_LONG_MICROBUS_ID ? "king-long" : "suv";

  if (sharedWorld) {
    delete world.config.emergencyIntelligenceProfile;
  }

  return {
    group: "peaceful-live-metro",
    scenarioId: "peaceful-control-live-metro",
    slot,
    seed,
    egoModel: actualModel,
    ticks: LIVE_METRO_PEACEFUL_TICKS,
    takeoverOccurred: takeoverCount > 0,
    takeoverCount,
    passiveStepCount,
    egoCollisionFree: peacefulCollisionFree,
    collisionFree: peacefulCollisionFree,
    oracleLeak,
  };
}

function executeBucket(bucketId, jobs) {
  const results = [];
  const peacefulLiveJobs = jobs.filter((j) => j.kind === "peaceful-live");
  const suvJobs = jobs.filter((j) => j.kind === "live-suv");
  const klJobs = jobs.filter((j) => j.kind === "live-king-long");
  const standaloneJobs = jobs.filter((j) => j.kind === "standalone");
  const peacefulStandaloneJobs = jobs.filter((j) => j.kind === "peaceful-standalone");

  if (peacefulLiveJobs.length || suvJobs.length || klJobs.length) {
    const metroWorld = createMetroCityWorld(`metro-stress-bucket-${bucketId}`);
    for (const job of peacefulLiveJobs) {
      results.push(runLiveMetroPeacefulEpisode(job.slot, metroWorld));
    }
    if (suvJobs.length) {
      ensureMetroVehicleModel(metroWorld, JETOUR_T2_ID);
      for (const job of suvJobs) {
        results.push(
          runLiveMetroSolvableEpisode(metroWorld, "live-metro-suv", LIVE_SUV_BASE_SEED, job.scenarioId, job.slot),
        );
      }
    }
    if (klJobs.length) {
      ensureMetroVehicleModel(metroWorld, KING_LONG_MICROBUS_ID);
      for (const job of klJobs) {
        results.push(
          runLiveMetroSolvableEpisode(
            metroWorld,
            "live-metro-king-long",
            LIVE_KING_LONG_BASE_SEED,
            job.scenarioId,
            job.slot,
          ),
        );
      }
    }
  }

  for (const job of standaloneJobs) {
    results.push(runStandaloneSolvableEpisode(job.scenarioId, job.slot));
  }
  for (const job of peacefulStandaloneJobs) {
    results.push(runStandalonePeacefulEpisode(job.slot));
  }

  return results;
}

// ---------------------------------------------------------------------------
// Worker Thread Loop (dynamic pull over deterministic self-contained buckets)
// ---------------------------------------------------------------------------
if (!isMainThread) {
  parentPort.on("message", (msg) => {
    if (!msg || msg.type === "exit") {
      parentPort.close();
      return;
    }
    if (msg.type === "run") {
      const results = executeBucket(msg.bucket.bucketId, msg.bucket.jobs);
      parentPort.postMessage({ type: "result", bucketIdx: msg.bucketIdx, results });
    }
  });
  parentPort.postMessage({ type: "ready" });
}

// ---------------------------------------------------------------------------
// Integrity & Default-Protection Checks (executed on main thread)
// ---------------------------------------------------------------------------
function verifyDefaultMetroManualProtection() {
  const mainSrc = readFileSync(resolve(ROOT, "src/main.js"), "utf8");
  const mainConstructorWires =
    /worlds\s*=\s*\{[\s\S]{0,650}?metro\s*:\s*new\s+World\s*\([\s\S]{0,550}?emergencyIntelligenceProfile\s*:/.test(
      mainSrc,
    );
  const mainConfigAssignWires =
    /worlds\.metro(?:\.config)?\.emergencyIntelligenceProfile\s*=/.test(mainSrc);
  const mainJsWiresMetroEmergencyProfile = mainConstructorWires || mainConfigAssignWires;

  let liveMetroPassiveSessionActivated = false;
  let constructorPreservesProfile = false;
  try {
    const probeWorld = createMetroCityWorld("metro-default-protection-probe", {
      emergencyIntelligenceProfile: EMERGENCY_INTELLIGENCE_VERSION,
    });
    constructorPreservesProfile =
      probeWorld.config?.emergencyIntelligenceProfile === EMERGENCY_INTELLIGENCE_VERSION;
    if (!constructorPreservesProfile && mainConfigAssignWires) {
      probeWorld.config.emergencyIntelligenceProfile = EMERGENCY_INTELLIGENCE_VERSION;
    }

    const site = findEmergencyStagingSite(probeWorld, {
      minWidthM: 14,
      minLengthM: 150,
      seed: "default-protection-probe",
    });
    if (site) {
      const heading = site.axis === "z" ? (site.dir > 0 ? 0 : Math.PI) : site.dir > 0 ? Math.PI / 2 : -Math.PI / 2;
      const x0 = site.axis === "z" ? site.fixed : site.along0;
      const z0 = site.axis === "z" ? site.along0 : site.fixed;
      Object.assign(probeWorld.player, {
        x: x0,
        z: z0,
        y: 0,
        heading,
        speed: 12,
        steer: 0,
        path: [],
        cursor: 0,
      });
      seedVehicleMotion(probeWorld.player);
      probeWorld.player.previous = { x: x0, z: z0, heading, speed: 12 };
    } else {
      probeWorld.player.speed = 12;
      seedVehicleMotion(probeWorld.player);
    }

    probeWorld.mode = "manual";
    probeWorld.command({ type: "drive", targetSpeed: 12, steer: 0 }, false);
    for (let k = 0; k < 12; k++) {
      probeWorld.step();
    }
    const directCmd = stepLiveWorldEmergencySession(probeWorld, probeWorld.player, {
      steer: 0,
      targetSpeed: 12,
    });
    const session = getLiveEmergencySession(probeWorld);
    liveMetroPassiveSessionActivated =
      Boolean(session) &&
      Boolean(session.lastStepOut) &&
      Number.isFinite(directCmd?.steer) &&
      Number.isFinite(directCmd?.targetSpeed);
  } catch {
    liveMetroPassiveSessionActivated = false;
  }

  return {
    active: mainJsWiresMetroEmergencyProfile && liveMetroPassiveSessionActivated,
    mainJsWiresMetroEmergencyProfile,
    constructorPreservesProfile,
    liveMetroPassiveSessionActivated,
  };
}

function verifyOracleLeakageChecks() {
  // (a) Proxy world whose `actors` getter throws `FORBIDDEN_ORACLE_ACCESS` inside createSensorWorldEstimator().estimate(...)
  const baseWorld = createStandaloneEmergencyScenario("al-warraq-prevent-chain-reaction", 64101);
  const legalScan = new PursuitScanner({ flexibleCadence: true, egoCompensated: true }).sample(baseWorld);
  let forbiddenGetterTriggered = false;

  const throwingProxyWorld = new Proxy(baseWorld, {
    get(target, prop, receiver) {
      if (prop === "actors" || prop === "actorIndex") {
        forbiddenGetterTriggered = true;
        throw new Error("FORBIDDEN_ORACLE_ACCESS");
      }
      return Reflect.get(target, prop, receiver);
    },
  });

  let throwingActorsProxyPassed = false;
  let missingScanProxyPassed = false;
  try {
    const est = createSensorWorldEstimator();
    const estimated = est.estimate(throwingProxyWorld, { scan: legalScan });
    const ctrlSupplied = createIntegratedEmergencyController({ systemId: SYSTEM_ID, recordTrace: false });
    const stepSupplied = ctrlSupplied.step(
      { world: throwingProxyWorld, scan: legalScan, humanCommand: getEmergencyScenarioHumanCommand(baseWorld) },
      getEmergencyScenarioHumanCommand(baseWorld),
    );
    throwingActorsProxyPassed =
      !forbiddenGetterTriggered &&
      estimated.legalSensorOnly === true &&
      stepSupplied.legalSensorOnly === true &&
      estimated.provenance !== OBSERVATION_PROVENANCE.GROUND_TRUTH_ORACLE &&
      Array.isArray(estimated.participants) &&
      estimated.participants.length > 0;

    // Also test missing-scan path (sensorScan/pursuit/lastRangeScan omitted) on both estimator and controller
    const missingScanProxy = new Proxy(baseWorld, {
      get(target, prop, receiver) {
        if (prop === "actors" || prop === "actorIndex") {
          forbiddenGetterTriggered = true;
          throw new Error("FORBIDDEN_ORACLE_ACCESS");
        }
        if (prop === "sensorScan" || prop === "pursuit" || prop === "lastRangeScan") {
          return undefined;
        }
        return Reflect.get(target, prop, receiver);
      },
    });
    const estMissing = createSensorWorldEstimator().estimate(missingScanProxy);
    const ctrlMissing = createIntegratedEmergencyController({ systemId: SYSTEM_ID, recordTrace: false }).step(
      missingScanProxy,
      getEmergencyScenarioHumanCommand(baseWorld),
    );
    missingScanProxyPassed =
      !forbiddenGetterTriggered &&
      estMissing.legalSensorOnly === true &&
      ctrlMissing.legalSensorOnly === true;
  } catch {
    throwingActorsProxyPassed = false;
    missingScanProxyPassed = false;
  }

  // Confirm the proxy trap genuinely throws if oracleMode is requested
  let throwingActorsNegativeControlCaught = false;
  try {
    createSensorWorldEstimator({ oracleMode: true }).estimate(throwingProxyWorld, { scan: legalScan });
  } catch (err) {
    throwingActorsNegativeControlCaught = String(err?.message ?? "").includes("FORBIDDEN_ORACLE_ACCESS");
  }

  // (b) Mutate world.scenarioId + inject distant unobservable actor at +220 m and verify identical commands over 18 ticks
  const wClean = createStandaloneEmergencyScenario("al-warraq-prevent-chain-reaction", 64102);
  const wMutated = createStandaloneEmergencyScenario("al-warraq-prevent-chain-reaction", 64102);
  wMutated.scenarioId = "FORBIDDEN_SCENARIO_ID_LEAK_PROBE";
  wMutated.scenarioFamily = "FORBIDDEN_SCENARIO_FAMILY_LEAK_PROBE";
  wMutated.actors.push({
    id: "distant-unobservable-actor-220m",
    type: "vehicle",
    x: wMutated.player.x + 220,
    z: wMutated.player.z - 220,
    heading: wMutated.player.heading,
    speed: 28,
    width: 2.1,
    length: 4.8,
  });

  const ctrlClean = createIntegratedEmergencyController({ systemId: SYSTEM_ID, recordTrace: false });
  const ctrlMutated = createIntegratedEmergencyController({ systemId: SYSTEM_ID, recordTrace: false });
  let invariancePassed = true;

  for (let tick = 0; tick < 18; tick++) {
    const outA = ctrlClean.step(wClean, getEmergencyScenarioHumanCommand(wClean));
    const outB = ctrlMutated.step(wMutated, getEmergencyScenarioHumanCommand(wMutated));
    if (
      outA.legalSensorOnly !== true ||
      outB.legalSensorOnly !== true ||
      outA.provenance === OBSERVATION_PROVENANCE.GROUND_TRUTH_ORACLE ||
      outB.provenance === OBSERVATION_PROVENANCE.GROUND_TRUTH_ORACLE ||
      Math.abs((outA.appliedCommand.steer ?? 0) - (outB.appliedCommand.steer ?? 0)) > 1e-12 ||
      Math.abs((outA.appliedCommand.targetSpeed ?? 0) - (outB.appliedCommand.targetSpeed ?? 0)) > 1e-12 ||
      Math.abs((outA.appliedCommand.decelerationMps2 ?? 0) - (outB.appliedCommand.decelerationMps2 ?? 0)) > 1e-12
    ) {
      invariancePassed = false;
      break;
    }
    stepStandaloneEmergencyScenario(wClean, outA.appliedCommand);
    stepStandaloneEmergencyScenario(wMutated, outB.appliedCommand);
  }

  return {
    leaked: !(throwingActorsProxyPassed && missingScanProxyPassed && throwingActorsNegativeControlCaught && invariancePassed),
    throwingActorsProxyPassed,
    missingScanProxyPassed,
    throwingActorsNegativeControlCaught,
    scenarioLabelAndDistantActorInvariancePassed: invariancePassed,
  };
}

const LIVE_METRO_BUCKET_COUNT = 14;

function buildDeterministicBuckets() {
  const orderedFamilies = [...SOLVABLE_SCENARIO_IDS].sort(
    (a, b) => (FAMILY_LPT_PRIORITY[a] ?? 50) - (FAMILY_LPT_PRIORITY[b] ?? 50),
  );

  // 1. 14 single-wave Live Metro buckets: 104 emergency + 8 peaceful-live = 112 = 14 x 8 episodes (only 14 Worlds!)
  const liveBuckets = Array.from({ length: LIVE_METRO_BUCKET_COUNT }, (_, idx) => ({
    bucketId: `live-${idx}`,
    jobs: [],
  }));
  const snakeLive = (items) => {
    items.forEach((item, idx) => {
      const pass = Math.floor(idx / LIVE_METRO_BUCKET_COUNT);
      const rem = idx % LIVE_METRO_BUCKET_COUNT;
      const bIdx = pass % 2 === 0 ? rem : LIVE_METRO_BUCKET_COUNT - 1 - rem;
      liveBuckets[bIdx].jobs.push(item);
    });
  };
  const allLiveEmergency = [];
  for (const scenarioId of orderedFamilies) {
    for (let k = 0; k < LIVE_SEEDS_PER_FAMILY; k++) {
      allLiveEmergency.push({ kind: "live-suv", scenarioId, slot: k });
      allLiveEmergency.push({ kind: "live-king-long", scenarioId, slot: k });
    }
  }
  snakeLive(allLiveEmergency);

  // Assign the 8 peaceful-live jobs to the 8 buckets that received 7 emergency jobs so every bucket has 8 Live jobs
  const sevenJobBuckets = liveBuckets
    .filter((b) => b.jobs.length < 8)
    .sort((a, b) => a.jobs.length - b.jobs.length);
  for (let k = 0; k < PEACEFUL_PER_MODE; k++) {
    (sevenJobBuckets[k] ?? liveBuckets[k % LIVE_METRO_BUCKET_COUNT]).jobs.push({
      kind: "peaceful-live",
      slot: k,
    });
  }

  // 2. 78 Standalone solvable mini-buckets (2 episodes each, heaviest families first)
  const standaloneBuckets = [];
  for (const scenarioId of orderedFamilies) {
    for (let s = 0; s < STANDALONE_SEEDS_PER_FAMILY; s += 2) {
      standaloneBuckets.push({
        bucketId: `standalone-${scenarioId}-${s}`,
        jobs: [
          { kind: "standalone", scenarioId, slot: s },
          { kind: "standalone", scenarioId, slot: s + 1 },
        ],
      });
    }
  }

  // 3. 8 Standalone peaceful mini-buckets (1 episode each)
  const peacefulStandaloneBuckets = Array.from({ length: PEACEFUL_PER_MODE }, (_, k) => ({
    bucketId: `peaceful-standalone-${k}`,
    jobs: [{ kind: "peaceful-standalone", slot: k }],
  }));

  return [...liveBuckets, ...standaloneBuckets, ...peacefulStandaloneBuckets];
}

async function runBucketsOnWorkerPool(buckets, numWorkers) {
  const workerCount = Math.min(buckets.length, numWorkers);
  const orderedResults = new Array(buckets.length);
  let nextIdx = 0;
  let completed = 0;

  return new Promise((resolveAll, rejectAll) => {
    let settled = false;
    const workers = [];

    const fail = (err) => {
      if (settled) return;
      settled = true;
      for (const w of workers) w.terminate().catch(() => {});
      rejectAll(err);
    };

    const dispatchNext = (worker) => {
      if (settled) return;
      if (nextIdx < buckets.length) {
        const bucketIdx = nextIdx++;
        worker.postMessage({ type: "run", bucketIdx, bucket: buckets[bucketIdx] });
      } else {
        worker.postMessage({ type: "exit" });
      }
    };

    for (let i = 0; i < workerCount; i++) {
      const worker = new Worker(new URL(import.meta.url));
      workers.push(worker);
      let closing = false;

      worker.on("message", (msg) => {
        if (settled) return;
        if (msg?.type === "ready") {
          dispatchNext(worker);
          return;
        }
        if (msg?.type === "result") {
          orderedResults[msg.bucketIdx] = msg.results;
          completed += 1;
          if (completed === buckets.length) {
            closing = true;
            settled = true;
            for (const w of workers) w.postMessage({ type: "exit" });
            resolveAll(orderedResults.flat());
          } else {
            if (nextIdx >= buckets.length) closing = true;
            dispatchNext(worker);
          }
        }
      });

      worker.on("error", (err) => fail(err));
      worker.on("exit", (code) => {
        if (!settled && !closing && code !== 0) {
          fail(new Error(`Stress worker exited unexpectedly with code ${code}`));
        }
      });
    }
  });
}

function buildPerFamilySummary(runs) {
  const summary = {};
  for (const scenarioId of SOLVABLE_SCENARIO_IDS) {
    const sub = runs
      .filter((r) => r.scenarioId === scenarioId)
      .sort((a, b) => a.slot - b.slot);
    summary[scenarioId] = {
      episodes: sub.length,
      seeds: sub.map((r) => r.seed),
      egoCollisionFreeCount: sub.filter((r) => r.egoCollisionFree).length,
      overallCollisionFreeCount: sub.filter((r) => r.collisionFree).length,
      egoCollisionFreeRate: round(mean(sub.map((r) => (r.egoCollisionFree ? 1 : 0)))),
      overallCollisionFreeRate: round(mean(sub.map((r) => (r.collisionFree ? 1 : 0)))),
      secondaryCollisionRate: round(mean(sub.map((r) => (r.secondaryCollision ? 1 : 0)))),
      meanSeverityProxy: round(mean(sub.map((r) => r.severityProxy)), 2),
    };
  }
  return summary;
}

if (isMainThread) {
  const tStart = performance.now();
  const availCpus = os.availableParallelism ? os.availableParallelism() : os.cpus().length;
  const defaultWorkers = Math.min(14, Math.max(2, availCpus - 2));
  const numWorkers = Math.min(
    16,
    Math.max(2, Number.parseInt(process.env.STRESS_WORKERS ?? String(defaultWorkers), 10) || defaultWorkers),
  );

  const buckets = buildDeterministicBuckets();
  const poolPromise = runBucketsOnWorkerPool(buckets, numWorkers);

  // Run integrity & default-protection probes concurrently on the main thread while workers start
  const defaultProtection = verifyDefaultMetroManualProtection();
  const oracleProbe = verifyOracleLeakageChecks();

  const allResults = await poolPromise;

  const sortCanonical = (runs) =>
    [...runs].sort(
      (a, b) =>
        SOLVABLE_SCENARIO_IDS.indexOf(a.scenarioId) - SOLVABLE_SCENARIO_IDS.indexOf(b.scenarioId) ||
        a.slot - b.slot,
    );

  const standaloneRuns = sortCanonical(allResults.filter((r) => r.group === "standalone"));
  const liveKingLongRuns = sortCanonical(allResults.filter((r) => r.group === "live-metro-king-long"));
  const liveSuvRuns = sortCanonical(allResults.filter((r) => r.group === "live-metro-suv"));
  const peacefulStandaloneRuns = allResults
    .filter((r) => r.group === "peaceful-standalone")
    .sort((a, b) => a.slot - b.slot);
  const peacefulLiveRuns = allResults
    .filter((r) => r.group === "peaceful-live-metro")
    .sort((a, b) => a.slot - b.slot);
  const peacefulRuns = [...peacefulStandaloneRuns, ...peacefulLiveRuns];

  const totalEpisodes =
    standaloneRuns.length + liveKingLongRuns.length + liveSuvRuns.length + peacefulRuns.length;
  const expectedCountsMet =
    standaloneRuns.length === 156 &&
    liveKingLongRuns.length === 52 &&
    liveSuvRuns.length === 52 &&
    peacefulStandaloneRuns.length === 8 &&
    peacefulLiveRuns.length === 8 &&
    totalEpisodes === 276;

  const allSolvableSeedsVerified = [...standaloneRuns, ...liveKingLongRuns, ...liveSuvRuns].every(
    (r) => r.solvableCollisionFree === true,
  );
  const allVehicleCohortsVerified =
    liveKingLongRuns.every((r) => r.egoModel === "king-long" && r.cityIntegrityVerified === true) &&
    liveSuvRuns.every((r) => r.egoModel === "suv" && r.cityIntegrityVerified === true);
  const episodeOracleLeak = allResults.some((r) => r.oracleLeak === true);
  const runtimeOracleLeakage = Boolean(oracleProbe.leaked || episodeOracleLeak);
  const defaultMetroManualProtectionActive = Boolean(defaultProtection.active);

  const livePeacefulPassiveVerified = peacefulLiveRuns.every((r) => (r.passiveStepCount ?? 0) > 0);
  const peacefulFalseTakeoverCount = peacefulRuns.filter((r) => r.takeoverOccurred).length;
  const peacefulFalseTakeoverRate = round(
    peacefulRuns.length ? peacefulFalseTakeoverCount / peacefulRuns.length : 1,
  );
  const peacefulCollisionFreeRate = round(
    mean(peacefulRuns.map((r) => (r.collisionFree ? 1 : 0))),
  );

  const standaloneEgoCollisionFreeRate = round(
    mean(standaloneRuns.map((r) => (r.egoCollisionFree ? 1 : 0))),
  );
  const standaloneOverallCollisionFreeRate = round(
    mean(standaloneRuns.map((r) => (r.collisionFree ? 1 : 0))),
  );
  const liveMetroKingLongEgoCollisionFreeRate = round(
    mean(liveKingLongRuns.map((r) => (r.egoCollisionFree ? 1 : 0))),
  );
  const liveMetroKingLongOverallCollisionFreeRate = round(
    mean(liveKingLongRuns.map((r) => (r.collisionFree ? 1 : 0))),
  );
  const liveMetroSuvEgoCollisionFreeRate = round(
    mean(liveSuvRuns.map((r) => (r.egoCollisionFree ? 1 : 0))),
  );
  const liveMetroSuvOverallCollisionFreeRate = round(
    mean(liveSuvRuns.map((r) => (r.collisionFree ? 1 : 0))),
  );

  const perFamilyStandalone = buildPerFamilySummary(standaloneRuns);
  const perFamilyLiveKingLong = buildPerFamilySummary(liveKingLongRuns);
  const perFamilyLiveSuv = buildPerFamilySummary(liveSuvRuns);

  // Prioritize ego crashes first, then secondary-only crashes, then any false takeovers (up to 40 entries)
  const emergencyFailures = [...standaloneRuns, ...liveKingLongRuns, ...liveSuvRuns]
    .filter((r) => !r.collisionFree)
    .sort((a, b) => Number(a.egoCollisionFree) - Number(b.egoCollisionFree))
    .map((r) => ({
      group: r.group,
      scenarioId: r.scenarioId,
      seed: r.seed,
      egoModel: r.egoModel,
      ticks: r.ticks,
      doneReason: r.doneReason,
      egoCollisionFree: r.egoCollisionFree,
      collisionFree: r.collisionFree,
      secondaryCollision: r.secondaryCollision,
      severityProxy: r.severityProxy,
      firstEgoCollision: r.firstEgoCollision,
      events: r.events,
    }));

  const peacefulFailures = peacefulRuns
    .filter((r) => r.takeoverOccurred || (r.group === "peaceful-live-metro" && (r.passiveStepCount ?? 0) === 0))
    .map((r) => ({
      group: r.group,
      scenarioId: r.scenarioId,
      seed: r.seed,
      egoModel: r.egoModel,
      ticks: r.ticks,
      doneReason: "peaceful-false-takeover",
      egoCollisionFree: true,
      collisionFree: true,
      secondaryCollision: false,
      takeoverCount: r.takeoverCount,
      passiveStepCount: r.passiveStepCount,
      events: [],
    }));

  const failureCases = [...emergencyFailures, ...peacefulFailures].slice(0, 40);

  const allGatesPassed =
    expectedCountsMet &&
    allSolvableSeedsVerified &&
    allVehicleCohortsVerified &&
    livePeacefulPassiveVerified &&
    peacefulCollisionFreeRate === 1 &&
    runtimeOracleLeakage === false &&
    defaultMetroManualProtectionActive === true &&
    peacefulFalseTakeoverRate === 0 &&
    standaloneEgoCollisionFreeRate >= 0.94 &&
    standaloneOverallCollisionFreeRate >= 0.88 &&
    liveMetroKingLongEgoCollisionFreeRate >= 0.92 &&
    liveMetroSuvEgoCollisionFreeRate >= 0.94;

  const outcome = allGatesPassed
    ? "RANDOM_CRASH_STRESS_MATRIX_PASSED"
    : "RANDOM_CRASH_STRESS_MATRIX_FAILED";
  const runtimeSeconds = round((performance.now() - tStart) / 1000, 2);

  const report = {
    outcome,
    at: new Date().toISOString(),
    runtimeSeconds,
    workerCount: numWorkers,
    episodeCounts: {
      total: totalEpisodes,
      standalone: standaloneRuns.length,
      liveMetroKingLong: liveKingLongRuns.length,
      liveMetroSuv: liveSuvRuns.length,
      peacefulStandalone: peacefulStandaloneRuns.length,
      peacefulLiveMetro: peacefulLiveRuns.length,
    },
    allSolvableSeedsVerified,
    allVehicleCohortsVerified,
    runtimeOracleLeakage,
    defaultMetroManualProtectionActive,
    peacefulFalseTakeoverRate,
    peacefulCollisionFreeRate,
    standaloneEgoCollisionFreeRate,
    standaloneOverallCollisionFreeRate,
    liveMetroKingLongEgoCollisionFreeRate,
    liveMetroKingLongOverallCollisionFreeRate,
    liveMetroSuvEgoCollisionFreeRate,
    liveMetroSuvOverallCollisionFreeRate,
    gates: {
      expectedCountsMet,
      allSolvableSeedsVerified,
      livePeacefulPassiveVerified,
      runtimeOracleLeakage: { actual: runtimeOracleLeakage, expected: false, pass: runtimeOracleLeakage === false },
      defaultMetroManualProtectionActive: {
        actual: defaultMetroManualProtectionActive,
        expected: true,
        pass: defaultMetroManualProtectionActive === true,
      },
      peacefulFalseTakeoverRate: {
        actual: peacefulFalseTakeoverRate,
        expected: 0,
        pass: peacefulFalseTakeoverRate === 0,
      },
      standaloneEgoCollisionFreeRate: {
        actual: standaloneEgoCollisionFreeRate,
        minRequired: 0.94,
        pass: standaloneEgoCollisionFreeRate >= 0.94,
      },
      standaloneOverallCollisionFreeRate: {
        actual: standaloneOverallCollisionFreeRate,
        minRequired: 0.88,
        pass: standaloneOverallCollisionFreeRate >= 0.88,
      },
      liveMetroKingLongEgoCollisionFreeRate: {
        actual: liveMetroKingLongEgoCollisionFreeRate,
        minRequired: 0.92,
        pass: liveMetroKingLongEgoCollisionFreeRate >= 0.92,
      },
      liveMetroSuvEgoCollisionFreeRate: {
        actual: liveMetroSuvEgoCollisionFreeRate,
        minRequired: 0.94,
        pass: liveMetroSuvEgoCollisionFreeRate >= 0.94,
      },
    },
    integrityChecks: {
      ...oracleProbe,
      episodeOracleLeak,
      ...defaultProtection,
      livePeacefulPassiveVerified,
    },
    peacefulSummary: {
      totalEpisodes: peacefulRuns.length,
      falseTakeoverCount: peacefulFalseTakeoverCount,
      falseTakeoverRate: peacefulFalseTakeoverRate,
      collisionFreeRate: peacefulCollisionFreeRate,
      livePassiveStepsVerified: livePeacefulPassiveVerified,
    },
    perFamilyStandalone,
    perFamilyLiveKingLong,
    perFamilyLiveSuv,
    totalFailureCount: emergencyFailures.length + peacefulFailures.length,
    failureCases,
  };

  const outPath = join(OUTPUT_DIR, "random-crash-audit.json");
  writeFileSync(outPath, JSON.stringify(report, null, 2) + "\n");

  console.log(
    [
      `[${outcome}] ${totalEpisodes} episodes in ${runtimeSeconds}s (${numWorkers} workers)`,
      `  standalone egoCF=${standaloneEgoCollisionFreeRate} (>=0.94) overallCF=${standaloneOverallCollisionFreeRate} (>=0.88)`,
      `  liveMetro KingLong egoCF=${liveMetroKingLongEgoCollisionFreeRate} (>=0.92) | SUV egoCF=${liveMetroSuvEgoCollisionFreeRate} (>=0.94)`,
      `  peacefulFalseTakeoverRate=${peacefulFalseTakeoverRate} (==0) | oracleLeak=${runtimeOracleLeakage} | defaultMetroProtection=${defaultMetroManualProtectionActive}`,
      `  failures=${emergencyFailures.length + peacefulFailures.length} -> ${outPath}`,
    ].join("\n"),
  );

  process.exit(outcome === "RANDOM_CRASH_STRESS_MATRIX_PASSED" ? 0 : 1);
}

