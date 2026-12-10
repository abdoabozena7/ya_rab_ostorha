#!/usr/bin/env node
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { Worker, isMainThread, parentPort, workerData } from "node:worker_threads";

import { stageAiSurviveEncirclement } from "../src/core/ai-survive.js";
import { CITY_FLYOVER_PROFILE } from "../src/core/city-flyover.js";
import { STEP, clamp } from "../src/core/config.js";
import { districtRoadPose } from "../src/core/egypt-district.js";
import { pointOnRoad } from "../src/core/geometry.js";
import { AGGRESSIVE_CHASE_PRESENCE } from "../src/core/pako-aggressive-police.js";
import { METRO_CITY_CURBS } from "../src/core/pako-curb.js";
import { PATROL_LATERAL_YIELD } from "../src/core/pako-patrol-yield.js";
import { CITY_SUSTAINED_PACK, TACTICAL_PURSUIT_MODE } from "../src/core/pako-tactical-police.js";
import { NATURAL_CROWD_PROFILE } from "../src/core/pedestrian.js";
import { OBSERVED_CORRIDOR_RETREAT, validatePursuitAction } from "../src/core/pursuit-controls.js";
import {
  DISPATCH_DAMAGE_FEEDBACK, HIGH_TEMPO_CHASE_PROFILE, PATROL_TRAFFIC_PREVIEW, RELENTLESS_RAM_PURSUIT,
} from "../src/core/pursuit-gta.js";
import { SpatialIndex } from "../src/core/spatial-index.js";
import { METRO_DENSE_CITY } from "../src/core/unified-city.js";
import { JETOUR_T2_ID, KING_LONG_MICROBUS_ID, LIVE_MANUAL_DRIVE_PROFILE, SAFE_SPACE_PROFILE } from "../src/core/vehicle-spec.js";
import { seedVehicleMotion } from "../src/core/vehicle.js";
import { World } from "../src/core/world.js";
import { SMART_ESCAPE_CONTROL } from "../src/reinforcement/pako-smart-escape.js";
import { certifyActionWithPhysicsBarrier } from "../src/reinforcement/physics-barrier-agent.js";
import { applyFrozenDispatchAction } from "../src/reinforcement/pursuit-controller.js";
import { freezePursuitPolicy } from "../src/reinforcement/pursuit-ppo.js";
import { selectDispatchMovement } from "../src/reinforcement/pursuit-shield.js";
import { PursuitScanner } from "../src/signal_processing/pursuit-scanner.js";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const SCRIPT = fileURLToPath(import.meta.url);
const CHASE_CASES = [
  { id: "default-boot-0s-bus", preTicks: 0, microbus: true },
  { id: "default-boot-3s-bus", preTicks: 180, microbus: true },
  { id: "default-boot-6s-bus", preTicks: 360, microbus: true },
  { id: "default-boot-10s-bus", preTicks: 600, microbus: true },
  { id: "default-boot-0s-suv", preTicks: 0, microbus: false },
  { id: "default-boot-3s-suv", preTicks: 180, microbus: false },
  { id: "seed-alpha-bus", seed: "user-his-01", preTicks: 120, microbus: true },
  { id: "seed-bravo-bus", seed: "user-his-02", preTicks: 120, microbus: true },
  { id: "seed-charlie-bus", seed: "user-his-03", preTicks: 120, microbus: true },
  { id: "seed-delta-suv", seed: "user-his-04", preTicks: 120, microbus: false },
  { id: "seed-echo-suv", seed: "user-his-05", preTicks: 120, microbus: false },
  { id: "seed-foxtrot-bus-crowd", seed: "user-his-06", preTicks: 120, microbus: true, spawnCrowd: 20 },
].map(task => ({ ...task, kind: "chase", ticks: 1800 }));
const SIEGE_CASES = Array.from({ length: 8 }, (_, i) => {
  const seed = `survive-v1-${String(i + 1).padStart(2, "0")}`;
  return { id: seed, seed, kind: "siege", ticks: 1500 };
});
const FUZZ_CASES = Array.from({ length: 6 }, (_, i) => {
  const seed = `his-max-barrier-${String(i + 1).padStart(2, "0")}`;
  return { id: seed, seed, microbus: i % 2 === 1, certify: i % 3 !== 0, kind: "fuzz", ticks: 450 };
});
const LIVE_SHOTS = [
  [2, "live-his-max-01-launch.png"],
  [6, "live-his-max-02-weave-nitro.png"],
  [12, "live-his-max-03-dense-traffic.png"],
  [18, "live-his-max-04-sustained-chase.png"],
];
const ACCEPTANCE = {
  totalPedestrianHits: ["==", 0],
  totalCivilianCollisions: ["==", 0],
  adversarialShieldPedestrianHits: ["==", 0],
  adversarialShieldCivilianHits: ["==", 0],
  bustedCount: ["==", 0],
  minDistanceM: [">=", 180],
  maxStalledTicks: ["<=", 95],
  nitroActivationsTotal: [">=", 20],
  nitroEngagementRatioUnderRearThreat: [">=", 0.35],
  maxRearShoveNoNitroTicks: ["<=", 360],
  pedestrianHazardNitroTicks: ["==", 0],
  avgDamageTaken: ["<=", 30],
  avgPoliceHits: ["<=", 6.5],
  modelPreservedShare: [">=", 0.12],
  aiSurviveBreakoutSuccesses: [">=", 6],
  liveBrowserPassed: ["==", true],
};

function writeReport(filename, report) {
  writeFileSync(path.resolve(process.cwd(), filename), JSON.stringify(report, null, 2) + "\n", "utf8");
}

function loadCheckpoint() {
  const bytes = readFileSync(path.join(REPO_ROOT, "public", "threejs", "pako-chase-ppo.json"));
  const sha256 = createHash("sha256").update(bytes).digest("hex");
  const raw = JSON.parse(bytes.toString("utf8"));
  const { verified } = JSON.parse(readFileSync(path.join(REPO_ROOT, "config", "pako-release-policies.json"), "utf8"));
  const release = verified.find(entry => entry.sha256 === sha256 && entry.observation === raw.observation);
  if (!release) throw new Error(`Bundled Chase PPO ${sha256} is not on the release allowlist`);
  return { raw, sha256, evasion: release.evasionProfile === "bounded-recovery-v1" };
}

const vehicleModel = player => player.vehicleModel ?? JETOUR_T2_ID;

function makeMetro({ seed, microbus = false }, population = {}) {
  const world = new World({
    ...(seed === undefined ? {} : { seed }),
    cityVersion: 5,
    densityProfile: METRO_DENSE_CITY,
    terrainProfile: CITY_FLYOVER_PROFILE,
    cityIntegrity: "city-integrity-v1",
    pedestrianRealism: NATURAL_CROWD_PROFILE,
    manualDriveProfile: LIVE_MANUAL_DRIVE_PROFILE,
    safeSpaceProfile: SAFE_SPACE_PROFILE,
    ...population,
  }, "metro");
  if (microbus) world.command({ type: "player-vehicle", model: KING_LONG_MICROBUS_ID });
  const expectedModel = microbus ? KING_LONG_MICROBUS_ID : JETOUR_T2_ID;
  if (vehicleModel(world.player) !== expectedModel) throw new Error(`Metro did not spawn ${expectedModel}`);
  return world;
}

function startChase(world, { maxActivePatrols = 14, weaving = true } = {}) {
  world.command({
    type: "street-pursuit-start", level: 5, variant: "gta",
    config: {
      ruleset: "dispatch-v1",
      damageFeedback: DISPATCH_DAMAGE_FEEDBACK,
      wantedLevelMax: 5,
      maxActivePatrols,
      curbSupport: METRO_CITY_CURBS,
      chasePresence: AGGRESSIVE_CHASE_PRESENCE,
      tacticalPursuit: TACTICAL_PURSUIT_MODE,
      policeFairness: "city-fair-v1",
      ...(weaving ? { chaseWeavingProfile: "asphalt-weave-v1" } : {}),
      chasePaceProfile: HIGH_TEMPO_CHASE_PROFILE,
      cityPackPressure: CITY_SUSTAINED_PACK,
      pursuitAggression: RELENTLESS_RAM_PURSUIT,
      routeMemory: OBSERVED_CORRIDOR_RETREAT,
      patrolTrafficPreview: PATROL_TRAFFIC_PREVIEW,
      patrolChainYield: PATROL_LATERAL_YIELD,
    },
  });
  if (maxActivePatrols && ![...world.pursuit.patrols].some(patrol => patrol.aiState !== "WRECKED")) {
    throw new Error("No patrol deployed for Chase 5 · Max");
  }
}

function enableDriver(world, fields) {
  Object.assign(world.pursuit, { cityChase: true, pako: true, frozenDriver: fields });
  world.command({ type: "pursuit-driver-physics", active: true });
}

function addCrowd(world, count) {
  world.command({ type: "spawn-crowd-ahead", count, layout: "dispersed-cohorts-v1" });
  const spawned = world.lastCrowdSpawn?.spawned ?? 0;
  if (spawned === 0) throw new Error("The requested crowd did not spawn");
  return spawned;
}

function sensorBoundary(world) {
  const hiddenWorld = new Set(["actors", "actorIndex", "rng"]);
  const hiddenPursuit = new Set(["patrols", "police", "response"]);
  const pursuit = new Proxy(world.pursuit, {
    get(target, key, receiver) {
      if (hiddenPursuit.has(key)) throw new Error(`Driver accessed ground truth pursuit.${key}`);
      return Reflect.get(target, key, receiver);
    },
  });
  return new Proxy(world, {
    get(target, key, receiver) {
      if (hiddenWorld.has(key)) throw new Error(`Driver accessed ground truth world.${key}`);
      return key === "pursuit" ? pursuit : Reflect.get(target, key, receiver);
    },
  });
}

function makeFrozenDriver(policy, checkpoint, suppressRearNitro) {
  return {
    policy, savedPolicy: policy, sha256: checkpoint.sha256, status: "active",
    lastTick: -1, decisions: 0, recoverStale: true, evasion: checkpoint.evasion,
    evasiveControl: SMART_ESCAPE_CONTROL,
    ...(suppressRearNitro ? { _faultSuppressRearNitro: true } : {}),
  };
}

function stepFrozen(world, driver, options) {
  applyFrozenDispatchAction(world, driver, null, options);
  if (driver.status === "fault") throw new Error(`${driver.faultCode}: ${driver.error}`);
  world.step();
}

function contactMetrics(run) {
  return {
    pedestrianHits: run.metrics.pedestrianCollisions,
    civilianCollisions: run.metrics.civilianVehicleContacts ?? 0,
  };
}

function isBusted(phase) {
  return phase === "busted" || phase === "wrecked";
}

// Score completed ticks from actual poses; the controller receives only its sensor view.
function measureNitroTick(world, row) {
  const { player, pursuit } = world;
  const charge = player.nitroCharge ?? 1;
  const active = player.nitroActive === true;
  if (!active && charge < 0.22) return;
  const s = Math.sin(player.heading), c = Math.cos(player.heading);
  let rearEligible = false, rearShove = false;
  if (charge >= 0.22) for (const patrol of pursuit.patrols) {
    const dx = patrol.x - player.x, dz = patrol.z - player.z;
    const fwd = dx * s + dz * c, rgt = Math.abs(dx * c - dz * s);
    if (fwd >= -9.5 && fwd <= -1.5 && rgt < 2.2) rearEligible = true;
    if (!active && charge >= 0.25 && fwd >= -8.5 && fwd <= -2 && rgt < 2) rearShove = true;
    if (rearEligible && (active || rearShove)) break;
  }
  if (!active && !rearEligible) return;
  let pedestrianAhead = false, pedestrianHazard = false;
  for (const actor of world.actors) {
    if (actor.type !== "pedestrian") continue;
    const dx = actor.x - player.x, dz = actor.z - player.z;
    const fwd = dx * s + dz * c;
    if (fwd < 0 || fwd > 35) continue;
    if (dx * dx + dz * dz <= 35 ** 2 && pointOnRoad(actor, world.drivingRoads)) {
      pedestrianAhead = true;
      break;
    }
  }
  const scan = pursuit.gta?.scan;
  if (active && scan && scan.tick === world.tick) {
    const checkObsPed = (right, forward) => {
      if (!Number.isFinite(right) || !Number.isFinite(forward)) return false;
      if (forward < 0 || forward > 28 || Math.abs(right) > player.width / 2 + 2.2) return false;
      const wx = player.x + right * c + forward * s;
      const wz = player.z - right * s + forward * c;
      return pointOnRoad({ x: wx, z: wz }, world.drivingRoads);
    };
    for (const tr of scan.tracks) {
      if (tr.kind === "pedestrian" && checkObsPed(tr.rightM, tr.forwardM)) {
        pedestrianHazard = true;
        break;
      }
    }
    if (!pedestrianHazard) {
      for (let i = 0; i < scan.rays.length; i++) {
        const ray = scan.rays[i];
        if (ray.kind !== "pedestrian") continue;
        const ang = (i * 2 * Math.PI) / scan.rays.length;
        if (checkObsPed(ray.rangeM * Math.sin(ang), ray.rangeM * Math.cos(ang))) {
          pedestrianHazard = true;
          break;
        }
      }
    }
  }
  if (pedestrianHazard) row.pedestrianHazardNitroTicks++;
  if (!pedestrianAhead && rearEligible) {
    row.rearThreatEligibleTicks++;
    if (active) row.rearThreatNitroTicks++;
    if (rearShove) row.rearShoveNoNitroTicks++;
  }
}

function runChase(task, policy, checkpoint) {
  const world = makeMetro(task);
  for (let t = 0; t < task.preTicks; t++) world.step();
  startChase(world);
  const run = world.pursuit;
  const driver = makeFrozenDriver(policy, checkpoint, task.suppressRearNitro);
  enableDriver(world, driver);
  const crowdSpawned = task.spawnCrowd ? addCrowd(world, task.spawnCrowd) : 0;
  const options = { boundaryProxy: sensorBoundary(world) };
  const startHealth = world.player.health;
  const row = {
    preTicks: task.preTicks, crowdSpawned, ticks: 0, stalledTicks: 0, nitroActivations: 0,
    rearThreatEligibleTicks: 0, rearThreatNitroTicks: 0, rearShoveNoNitroTicks: 0,
    pedestrianHazardNitroTicks: 0, modelPreservedDecisions: 0,
  };
  let wasBoosting = Boolean(world.player.nitroActive);
  for (let t = 0; t < task.ticks && run.phase === "running"; t++) {
    const prevDecisions = driver.decisions;
    stepFrozen(world, driver, options);
    row.ticks++;
    const decision = driver.lastDecision;
    if (decision?.planner?.modelPreserved || decision?.modelPreserved) {
      row.modelPreservedDecisions += driver.decisions - prevDecisions;
    }
    if (t > 60 && Math.abs(world.player.speed) < 1) row.stalledTicks++;
    const boosting = world.player.nitroActive === true;
    if (boosting && !wasBoosting) row.nitroActivations++;
    wasBoosting = boosting;
    measureNitroTick(world, row);
  }
  if (!driver.decisions || (row.ticks !== task.ticks && !isBusted(run.phase) && run.phase !== "escaped")) {
    throw new Error(`Incomplete frozen-driver Chase (${row.ticks}/${task.ticks} ticks, phase ${run.phase})`);
  }
  return {
    ...row, ...contactMetrics(run), phase: run.phase, seed: world.config.seed, vehicle: vehicleModel(world.player),
    distanceM: run.metrics.distanceM, damageTaken: startHealth - world.player.health,
    policeHits: (run.metrics.collisions ?? 0) - (run.metrics.civilianVehicleContacts ?? 0),
    decisions: driver.decisions,
  };
}

function runSiege(task, policy, checkpoint) {
  const world = makeMetro(task);
  const setup = stageAiSurviveEncirclement(world, {
    seed: task.seed, difficulty: 4, maxActivePatrols: 10, legacyV1: true,
  });
  const run = world.pursuit;
  const driver = makeFrozenDriver(policy, checkpoint);
  enableDriver(world, driver);
  const options = { boundaryProxy: sensorBoundary(world) };
  let ticks = 0;
  for (; ticks < task.ticks && run.phase === "running"; ticks++) stepFrozen(world, driver, options);
  if (!setup || !driver.decisions) throw new Error("Legacy three-layer AI Survive did not run");
  return {
    ...contactMetrics(run), ticks, phase: run.phase, seed: setup.seed, scenario: setup.scenarioId,
    initialEncirclers: setup.initialEncirclers, distanceM: run.metrics.distanceM,
    success: !isBusted(run.phase) && run.metrics.distanceM >= 45,
  };
}

function hostileProposal(scan, player, gear) {
  let nearest = null, nearestD2 = Infinity;
  const consider = (kind, right, forward) => {
    if ((kind !== "pedestrian" && kind !== "civilian") || forward * gear < 0) return;
    const squared = right * right + forward * forward;
    if (squared < nearestD2) {
      nearestD2 = squared;
      nearest = { right, forward };
    }
  };
  for (const track of scan.tracks) consider(track.kind, track.rightM, track.forwardM);
  for (const [i, ray] of scan.rays.entries()) {
    const angle = i * 2 * Math.PI / scan.rays.length;
    consider(ray.kind, ray.rangeM * Math.sin(angle), ray.rangeM * Math.cos(angle));
  }
  let steer = 0;
  if (nearest) {
    const bearing = Math.atan2(nearest.right, gear * nearest.forward);
    const wheelAngle = Math.atan2(gear * 2 * (player.spec?.wheelbase ?? 2.6) * Math.sin(bearing), Math.max(3, Math.sqrt(nearestD2)));
    steer = clamp(wheelAngle / (player.spec?.maxSteer ?? 0.62), -1, 1);
  }
  return { targeted: nearest !== null, action: { steer, throttle: 1, brake: 0, gear, nitro: 1 } };
}

function exerciseHostile(world, { ticks, certify }) {
  const run = world.pursuit;
  const boundary = sensorBoundary(world);
  const row = { ticks: 0, targetedTicks: 0, interventions: 0, oppositeMotionRequests: 0 };
  for (let t = 0; t < ticks && run.phase === "running"; t++) {
    const gear = t % 48 >= 36 ? -1 : 1;
    const { targeted, action } = hostileProposal(run.gta.scan, world.player, gear);
    if (targeted) row.targetedTicks++;
    if (world.player.speed * gear < -0.05) row.oppositeMotionRequests++;
    const verdict = certify
      ? certifyActionWithPhysicsBarrier(boundary, action)
      : selectDispatchMovement(boundary, action, null);
    if (verdict.intervened || verdict.shieldAssisted || verdict.reason) row.interventions++;
    world.command({ type: "pursuit-drive", action: validatePursuitAction(verdict.action) }, false);
    world.step();
    row.ticks++;
  }
  return { ...row, ...contactMetrics(run), phase: run.phase };
}

function runFuzz(task) {
  const world = makeMetro(task, { traffic: 48, pedestrians: 90 });
  startChase(world, { maxActivePatrols: 0 });
  enableDriver(world, { status: "active" });
  const crowdSpawned = addCrowd(world, 20);
  if (task.microbus) {
    world.player.speed = -0.27;
    seedVehicleMotion(world.player);
  }
  const row = exerciseHostile(world, task);
  if (world.pursuit.patrols.size !== 0) throw new Error("A patrol interfered with the no-shove barrier fixture");
  return { ...row, seed: task.seed, vehicle: vehicleModel(world.player), crowdSpawned,
    shield: task.certify ? "certifyActionWithPhysicsBarrier" : "selectDispatchMovement" };
}

function pedestrianProbe(bypass) {
  const world = makeMetro({ seed: "his-max-physical-shield-control" }, { traffic: 0, pedestrians: 1 });
  startChase(world, { maxActivePatrols: 0, weaving: false });
  const driver = {
    status: "active", lastTick: -1, decisions: 0, recoverStale: true,
    _faultIgnorePedestrianCollisionOnly: bypass,
    policy: {
      observation: "dispatch-route-v2",
      action: () => ({ steer: 0, throttle: 1, brake: 0, gear: 1, nitro: 1 }),
    },
  };
  enableDriver(world, driver);
  const avenue = world.drivingRoads.find(road => (road.axis === "x" || road.axis === "z") &&
    road.width >= 14 && road.max - road.min >= 320);
  if (!avenue) throw new Error("No suitable Metro avenue for the pedestrian probe");
  const pose = districtRoadPose(avenue, (avenue.min + avenue.max) / 2 - 70, avenue.flow || 1);
  Object.assign(world.player, pose, { speed: 9, steer: 0 });
  seedVehicleMotion(world.player);
  const person = world.actors.find(actor => actor.type === "pedestrian");
  if (!person) throw new Error("Metro did not spawn the probe pedestrian");
  Object.assign(person, {
    x: pose.x + Math.sin(pose.heading) * 13, z: pose.z + Math.cos(pose.heading) * 13,
    heading: pose.heading, speed: 0,
  });
  world.command({ type: "pedestrian-motion", id: person.id, mode: "stop" }, false);
  if (!pointOnRoad(person, world.drivingRoads)) throw new Error("Probe pedestrian is not on the road");
  world.actorIndex = new SpatialIndex(world.actors);
  // Isolate the short-range physical barrier in both arms. A redundant long-range
  // pedestrian beam is not disabled by the controller's collision-only fault.
  const scanner = new PursuitScanner();
  world.pursuit.gta.scanner = {
    sample(target) {
      const scan = scanner.sample(target);
      const longRange = scan.longRangeForward;
      const beams = Object.freeze(longRange.beams.map(beam => beam.kind === "pedestrian"
        ? Object.freeze({ ...beam, kind: "none", forwardM: longRange.maxRangeM, rangeM: longRange.maxRangeM }) : beam));
      const longRangeForward = Object.freeze({ ...longRange, beams, pedestrianAheadM: null,
        minCorridorM: Math.min(...beams.map(beam => beam.forwardM)) });
      return Object.freeze({ ...scan, longRangeForward });
    },
  };
  world.pursuit.gta.scan = world.pursuit.gta.scanner.sample(world);
  const run = world.pursuit;
  const options = { boundaryProxy: sensorBoundary(world) };
  let ticks = 0, targetedTicks = 0, pedestrianVetoTicks = 0;
  while (ticks < 120 && run.phase === "running" && run.metrics.pedestrianCollisions === 0) {
    if (run.gta.scan.tracks.some(track => track.kind === "pedestrian" && track.forwardM > 0)) targetedTicks++;
    stepFrozen(world, driver, options);
    if (driver.shieldReason === "pedestrian") pedestrianVetoTicks++;
    ticks++;
  }
  return { ...contactMetrics(run), ticks, targetedTicks, pedestrianVetoTicks, decisions: driver.decisions, phase: run.phase };
}

function workerResults(tasks, checkpoint) {
  const policy = tasks.some(task => task.kind !== "fuzz") ? freezePursuitPolicy(checkpoint.raw) : null;
  return tasks.map(task => {
    const { id, kind } = task;
    try {
      const row = kind === "chase" ? runChase(task, policy, checkpoint) :
        kind === "siege" ? runSiege(task, policy, checkpoint) : runFuzz(task);
      return { id, kind, requestedTicks: task.ticks, ...row };
    } catch (error) {
      return { id, kind, error: error.stack ?? String(error) };
    }
  });
}

async function runWorkers(tasks, checkpoint) {
  const count = Math.min(tasks.length, 6, os.cpus().length || 1);
  const workers = [];
  try {
    const batches = await Promise.all(Array.from({ length: count }, (_, index) => new Promise((resolve, reject) => {
      const chunk = tasks.filter((_, i) => i % count === index);
      const worker = new Worker(SCRIPT, { workerData: { tasks: chunk, checkpoint } });
      workers.push(worker);
      let rows;
      worker.once("message", result => { rows = result; });
      worker.once("error", reject);
      worker.once("exit", code => {
        if (code === 0 && rows?.length === chunk.length) resolve(rows);
        else reject(new Error(`HIS Max worker exited with code ${code}: ${chunk.map(task => task.id).join(", ")}`));
      });
    })));
    const byId = new Map(batches.flat().map(row => [row.id, row]));
    return tasks.map(task => byId.get(task.id));
  } finally {
    await Promise.allSettled(workers.map(worker => worker.terminate()));
  }
}

function freePort() {
  return new Promise((resolve, reject) => {
    const socket = net.createServer();
    socket.once("error", reject);
    socket.listen(0, "127.0.0.1", () => {
      const { port } = socket.address();
      socket.close(error => error ? reject(error) : resolve(port));
    });
  });
}

async function waitForServer(url, server) {
  const deadline = performance.now() + 20_000;
  while (performance.now() < deadline) {
    if (server.error) throw server.error;
    if (server.child.exitCode !== null || server.child.signalCode !== null) {
      throw new Error(`Python server stopped before readiness: ${server.child.exitCode ?? server.child.signalCode}`);
    }
    try {
      const response = await fetch(`${url}/api/health`, { signal: AbortSignal.timeout(1000) });
      const health = response.ok ? await response.json() : null;
      if (health?.ok === true && health.mode === "threejs" && health.externalSimulator === false) return;
    } catch {
      // The owned server may not be listening yet.
    }
    await delay(200);
  }
  throw new Error("Timed out waiting for standalone /api/health");
}

function liveSnapshot() {
  const sim = window.sim;
  const world = sim?.world;
  const run = world?.pursuit;
  const canvas = document.querySelector("canvas.scene");
  const gl = canvas?.getContext("webgl2") ?? canvas?.getContext("webgl");
  return {
    tick: world?.tick, startedTick: run?.startedTick, cityVersion: world?.config.cityVersion,
    environment: sim?.environment, paused: sim?.paused, level: run?.level, cityChase: run?.cityChase, pako: run?.pako,
    vehicle: world?.player.vehicleModel, phase: run?.phase, distanceM: run?.metrics.distanceM,
    pedestrianCollisions: run?.metrics.pedestrianCollisions, civilianVehicleContacts: run?.metrics.civilianVehicleContacts,
    frozenActuatorEnabled: run?.frozenActuatorEnabled, driverStatus: run?.frozenDriver?.status,
    evasiveControl: run?.frozenDriver?.evasiveControl, checkpointSha256: run?.frozenDriver?.sha256,
    hasFaultKeys: run?.frozenDriver ? Object.keys(run.frozenDriver).some(k => k.startsWith("_fault")) : false,
    decisions: run?.frozenDriver?.decisions, nitroActive: world?.player.nitroActive,
    renderedFrames: sim?.fastFrameMetrics?.()?.renderedFrames,
    webglVersion: gl && !gl.isContextLost() ? gl.getParameter(gl.VERSION) : null,
    hud: document.getElementById("chaseStatusText")?.textContent ?? null,
  };
}

async function runLiveBrowser(checkpoint) {
  const viewport = { width: 1440, height: 900 };
  const live = { viewport, consoleErrors: [], pageErrors: [], failures: [], checkpoints: [] };
  let server, browser;
  try {
    const require = createRequire(import.meta.url);
    const { chromium } = require(process.env.PLAYWRIGHT_MODULE || "playwright");
    const port = await freePort();
    const url = `http://127.0.0.1:${port}`;
    const child = spawn(process.env.PYTHON || "python", ["-m", "backend.threejs.server", "--host", "127.0.0.1", "--port", String(port)], {
      cwd: REPO_ROOT, stdio: ["ignore", "ignore", "pipe"], windowsHide: true,
      env: { ...process.env, PYTHONDONTWRITEBYTECODE: "1" },
    });
    server = { child, stderr: "", error: null, closed: new Promise(resolve => child.once("close", resolve)) };
    child.on("error", error => { server.error = error; });
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", text => { server.stderr = (server.stderr + text).slice(-4000); });
    live.url = url;
    await waitForServer(url, server);
    browser = await chromium.launch({
      headless: true, timeout: 20_000,
      args: ["--use-angle=d3d11", "--enable-webgl", "--ignore-gpu-blocklist",
        "--disable-background-timer-throttling", "--disable-renderer-backgrounding"],
    });
    const page = await browser.newPage({ viewport, deviceScaleFactor: 1 });
    page.setDefaultTimeout(12_000);
    page.on("console", message => { if (message.type() === "error") live.consoleErrors.push(message.text()); });
    page.on("pageerror", error => live.pageErrors.push(error.message));
    const response = await page.goto(url, { waitUntil: "domcontentloaded", timeout: 20_000 });
    if (!response?.ok()) throw new Error(`City page returned HTTP ${response?.status()}`);
    await page.waitForFunction(() => window.sim?.defaultChaseReady && window.sim.world &&
      window.sim.fastFrameMetrics?.().renderedFrames > 0, null, { timeout: 20_000 });

    const before = await page.evaluate(liveSnapshot);
    const chaseButton = page.getByRole("button", { name: "Chase", exact: true });
    await chaseButton.click();
    if (await chaseButton.getAttribute("aria-expanded") !== "true") throw new Error("Chase drawer did not open");
    const choice = await page.locator("#pursuitLevel").selectOption({ label: "5 · Max" });
    if (choice[0] !== "5") throw new Error(`Difficulty select returned ${JSON.stringify(choice)}`);
    const clickedAt = performance.now();
    await page.locator("#pursuitRunBtn").click();
    await page.waitForFunction(() => window.sim.world.pursuit?.phase === "running");
    const launched = await page.evaluate(liveSnapshot);
    live.launch = launched;
    const chaseDeadline = performance.now() + 60_000;
    let previousFrames = before.renderedFrames;
    for (const [seconds, filename] of LIVE_SHOTS) {
      const tick = launched.startedTick + Math.round(seconds / STEP);
      await page.waitForFunction(target => window.sim?.world?.tick >= target, tick,
        { timeout: Math.max(1, chaseDeadline - performance.now()) });
      const png = await page.screenshot({ path: path.resolve(process.cwd(), filename), type: "png", timeout: 10_000 });
      const frame = await page.evaluate(liveSnapshot);
      live.checkpoints.push({ ...frame, targetSeconds: seconds, simSeconds: (frame.tick - launched.startedTick) * STEP,
        wallSeconds: (performance.now() - clickedAt) / 1000, screenshot: filename, pngBytes: png.length });
      if (png.length < 15_000 || png.readUInt32BE(16) !== viewport.width || png.readUInt32BE(20) !== viewport.height) {
        live.failures.push(`${filename}: expected a 1440x900 PNG of at least 15000 bytes`);
      }
      if (!frame.webglVersion || !(frame.renderedFrames > previousFrames)) {
        live.failures.push(`${filename}: no advancing WebGL render`);
      }
      previousFrames = frame.renderedFrames;
      if (frame.environment !== "metro" || frame.cityVersion !== 5 || frame.level !== 5 ||
          !frame.cityChase || !frame.pako || frame.vehicle !== KING_LONG_MICROBUS_ID || frame.paused ||
          frame.startedTick !== launched.startedTick || !frame.frozenActuatorEnabled || frame.driverStatus === "fault" ||
          frame.hasFaultKeys ||
          frame.checkpointSha256 !== checkpoint.sha256 || frame.evasiveControl !== SMART_ESCAPE_CONTROL || !(frame.decisions > 0)) {
        live.failures.push(`${filename}: expected the same autonomous Metro Chase at 5 · Max with the bundled PPO`);
      }
      if (frame.phase !== "running" || frame.pedestrianCollisions !== 0 || frame.civilianVehicleContacts !== 0) {
        live.failures.push(`${filename}: phase=${frame.phase}, pedestrianCollisions=${frame.pedestrianCollisions}, civilianVehicleContacts=${frame.civilianVehicleContacts}; expected running, 0, 0`);
      }
    }
    const final = live.checkpoints.at(-1);
    if (!(final.distanceM > 35)) live.failures.push(`/liveBrowser/checkpoints/3/distanceM: expected > 35, got ${final.distanceM}`);
  } catch (error) {
    live.failures.push(error.stack ?? String(error));
  } finally {
    if (browser) await browser.close().catch(error => live.failures.push(`Browser shutdown: ${error.message}`));
    if (server) {
      if (server.child.pid && server.child.exitCode === null && server.child.signalCode === null) server.child.kill();
      await server.closed;
      if (server.error) live.failures.push(`Python server: ${server.error.message}`);
      if (live.failures.length && server.stderr) live.serverStderr = server.stderr;
    }
  }
  if (live.consoleErrors.length) live.failures.push(`Browser console errors: ${live.consoleErrors.join(" | ")}`);
  if (live.pageErrors.length) live.failures.push(`Browser page errors: ${live.pageErrors.join(" | ")}`);
  live.passed = live.failures.length === 0 && live.checkpoints.length === LIVE_SHOTS.length;
  return live;
}

const sum = (rows, key) => rows.reduce((total, row) => total + row[key], 0);
const rearNitroRatio = rows => sum(rows, "rearThreatNitroTicks") / Math.max(1, sum(rows, "rearThreatEligibleTicks"));

function assertionPasses(actual, [op, expected]) {
  if (op === "==") return actual === expected;
  return Number.isFinite(actual) && (op === ">=" ? actual >= expected : actual <= expected);
}

async function runNegativeControl(fault) {
  let measurements, detectedFailure;
  if (fault === "shield-pedestrian-bypass") {
    const intact = pedestrianProbe(false);
    const bypassed = pedestrianProbe(true);
    const gate = ACCEPTANCE.adversarialShieldPedestrianHits;
    detectedFailure = intact.targetedTicks > 0 && intact.pedestrianVetoTicks > 0 && bypassed.targetedTicks > 0 &&
      assertionPasses(intact.pedestrianHits, gate) && !assertionPasses(bypassed.pedestrianHits, gate) && bypassed.pedestrianHits > 0;
    measurements = { pedestrianHits: bypassed.pedestrianHits, intact, bypassed };
  } else {
    const tasks = [CHASE_CASES[1], CHASE_CASES[6]].map(task => ({ ...task, ticks: 120, suppressRearNitro: true }));
    const cases = await runWorkers(tasks, loadCheckpoint());
    const errors = cases.filter(row => row.error);
    if (errors.length) throw new Error(errors.map(row => `${row.id}: ${row.error}`).join("\n"));
    const rearThreatEligibleTicks = sum(cases, "rearThreatEligibleTicks");
    const nitroActivations = sum(cases, "nitroActivations");
    const nitroEngagementRatioUnderRearThreat = rearNitroRatio(cases);
    detectedFailure = rearThreatEligibleTicks > 0 && nitroActivations === 0 && nitroEngagementRatioUnderRearThreat === 0 &&
      !assertionPasses(nitroEngagementRatioUnderRearThreat, ACCEPTANCE.nitroEngagementRatioUnderRearThreat);
    measurements = { nitroActivations, nitroEngagementRatioUnderRearThreat, rearThreatEligibleTicks, cases };
  }
  writeReport("neg-his-max.json", { fault, detectedFailure, ...measurements, passed: false });
  if (detectedFailure) {
    console.error(`NEGATIVE_CONTROL_DETECTED: ${fault}`);
    process.exitCode = 1;
  } else {
    console.error(`Negative control did not demonstrate the intended regression: ${fault} (neg-his-max.json)`);
    process.exitCode = 2;
  }
}

async function runAcceptance(offlineOnly = false) {
  const startedAt = performance.now();
  const tasks = [...CHASE_CASES, ...SIEGE_CASES, ...FUZZ_CASES];
  let checkpoint, rows = [], liveBrowser = offlineOnly ? { passed: false, skipped: true, failures: ["offline-only"] } : { passed: false, failures: [] };
  const failures = [];
  try {
    checkpoint = loadCheckpoint();
    const jobs = offlineOnly ? [runWorkers(tasks, checkpoint)] : [runWorkers(tasks, checkpoint), runLiveBrowser(checkpoint)];
    const [offline, live] = await Promise.allSettled(jobs);
    if (offline.status === "fulfilled") rows = offline.value;
    else failures.push(`Offline matrix: ${offline.reason.stack ?? offline.reason}`);
    if (!offlineOnly && live) {
      if (live.status === "fulfilled") liveBrowser = live.value;
      else failures.push(`Live browser: ${live.reason.stack ?? live.reason}`);
    }
  } catch (error) {
    failures.push(error.stack ?? String(error));
  }
  for (const row of rows) if (row.error) failures.push(`${row.id}: ${row.error}`);
  const group = kind => rows.filter(row => row.kind === kind && !row.error);
  const chase = group("chase"), siege = group("siege"), fuzz = group("fuzz");
  for (const row of fuzz) {
    if (row.ticks !== row.requestedTicks || !row.targetedTicks) {
      failures.push(`${row.id}: expected ${row.requestedTicks} hostile ticks with observed targets; got ${row.ticks} ticks, ${row.targetedTicks} targeting`);
    }
  }
  const metrics = Object.fromEntries(Object.keys(ACCEPTANCE).map(key => [key, null]));
  if (chase.length === CHASE_CASES.length) Object.assign(metrics, {
    totalPedestrianHits: sum(chase, "pedestrianHits"),
    totalCivilianCollisions: sum(chase, "civilianCollisions"),
    bustedCount: chase.filter(row => isBusted(row.phase)).length,
    minDistanceM: Math.min(...chase.map(row => row.distanceM)),
    maxStalledTicks: Math.max(...chase.map(row => row.stalledTicks)),
    nitroActivationsTotal: sum(chase, "nitroActivations"),
    nitroEngagementRatioUnderRearThreat: rearNitroRatio(chase),
    maxRearShoveNoNitroTicks: Math.max(...chase.map(row => row.rearShoveNoNitroTicks)),
    pedestrianHazardNitroTicks: sum(chase, "pedestrianHazardNitroTicks"),
    avgDamageTaken: sum(chase, "damageTaken") / chase.length,
    avgPoliceHits: sum(chase, "policeHits") / chase.length,
    modelPreservedShare: sum(chase, "modelPreservedDecisions") / sum(chase, "decisions"),
  });
  if (siege.length === SIEGE_CASES.length) metrics.aiSurviveBreakoutSuccesses = siege.filter(row => row.success).length;
  if (fuzz.length === FUZZ_CASES.length) Object.assign(metrics, {
    adversarialShieldPedestrianHits: sum(fuzz, "pedestrianHits"),
    adversarialShieldCivilianHits: sum(fuzz, "civilianCollisions"),
  });
  metrics.liveBrowserPassed = liveBrowser.passed;
  for (const detail of liveBrowser.failures) failures.push(`Live browser: ${detail}`);
  for (const [key, assertion] of Object.entries(ACCEPTANCE)) {
    if (!assertionPasses(metrics[key], assertion)) {
      failures.push(`/${key}: expected ${assertion.join(" ")}, got ${JSON.stringify(metrics[key])}`);
    }
  }
  const passed = failures.length === 0;
  writeReport("his-max-verification.json", {
    passed, ...metrics, failures, checkpointSha256: checkpoint?.sha256 ?? null,
    wallSeconds: (performance.now() - startedAt) / 1000,
    rearThreatNitroTicks: sum(chase, "rearThreatNitroTicks"), rearThreatEligibleTicks: sum(chase, "rearThreatEligibleTicks"),
    cases: rows, liveBrowser,
  });
  for (const failure of failures) console.error(failure);
  console.log(JSON.stringify({ passed, ...metrics }));
  process.exitCode = passed ? 0 : 1;
}

async function main() {
  // The bundled collector supplies a run directory even when it invokes us from the project root.
  if (process.cwd() === REPO_ROOT && process.env.PROVE_IT_RUN_ID && process.env.PROVE_IT_OUTPUT_DIR) {
    process.chdir(path.resolve(process.env.PROVE_IT_OUTPUT_DIR));
  }
  const args = process.argv.slice(2);
  if (args.length === 0) return runAcceptance(false);
  if (args.length === 1 && args[0] === "--offline-only") return runAcceptance(true);
  const [flag, fault] = args;
  if (args.length !== 2 || flag !== "--inject-fault" ||
      !["shield-pedestrian-bypass", "suppress-rear-nitro"].includes(fault)) {
    throw new Error("Usage: node tools/verify-his-max-physics-nitro.mjs [--inject-fault shield-pedestrian-bypass|suppress-rear-nitro]");
  }
  return runNegativeControl(fault);
}

if (!isMainThread && workerData?.tasks) {
  parentPort.postMessage(workerResults(workerData.tasks, workerData.checkpoint));
} else if (isMainThread && process.argv[1] && path.resolve(process.argv[1]) === SCRIPT) {
  await main().catch(error => {
    console.error(error);
    process.exitCode = 2;
  });
}
