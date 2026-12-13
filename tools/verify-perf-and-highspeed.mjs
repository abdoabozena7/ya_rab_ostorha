import { spawn } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import net from "node:net";
import os from "node:os";
import { dirname, join, resolve } from "node:path";
import { performance } from "node:perf_hooks";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright";

import { stageAiSurviveEncirclement } from "../src/core/ai-survive.js";
import { CITY_FLYOVER_PROFILE } from "../src/core/city-flyover.js";
import { FixedClock } from "../src/core/clock.js";
import { DEFAULTS, STEP, VEHICLE, clamp } from "../src/core/config.js";
import {
  createStandaloneEmergencyScenario,
  degradeEmergencyRangeReading,
  evaluateEmergencyEpisodeOutcome,
  findEmergencyStagingSite,
  getEmergencyScenarioHumanCommand,
  stepStandaloneEmergencyScenario,
} from "../src/core/emergency-scenario-library.js";
import { pointOnRoad } from "../src/core/geometry.js";
import { NATURAL_CROWD_PROFILE } from "../src/core/pedestrian.js";
import { METRO_DENSE_CITY } from "../src/core/unified-city.js";
import { seedVehicleMotion } from "../src/core/vehicle.js";
import {
  LIVE_MANUAL_DRIVE_PROFILE,
  SAFE_SPACE_PROFILE,
} from "../src/core/vehicle-spec.js";
import { World } from "../src/core/world.js";
import {
  EMERGENCY_INTELLIGENCE_VERSION,
  OBSERVATION_PROVENANCE,
} from "../src/reinforcement/emergency-contracts.js";
import * as emergencyIntegratedModule from "../src/reinforcement/emergency-integrated-controller.js";
import {
  createIntegratedEmergencyController,
  setDefaultEmergencyModels,
} from "../src/reinforcement/emergency-integrated-controller.js";
import * as emergencyLiveSessionModule from "../src/reinforcement/emergency-live-session.js";
import { startLiveEmergencyScenario } from "../src/reinforcement/emergency-live-session.js";
import { EmergencyTemporalActorCritic } from "../src/reinforcement/emergency-temporal-ppo.js";
import {
  LearnedResidualWorldModel,
  createSensorWorldEstimator,
} from "../src/reinforcement/emergency-world-state.js";
import { SMART_ESCAPE_CONTROL } from "../src/reinforcement/pako-smart-escape.js";
import { applyFrozenDispatchAction, prewarmPursuitControllerJit } from "../src/reinforcement/pursuit-controller.js";
import { freezePursuitPolicy } from "../src/reinforcement/pursuit-ppo.js";
import { SEQUENTIAL_COPILOT_PROFILE } from "../src/reinforcement/sequential-copilot.js";
import {
  PURSUIT_SCAN_TICKS,
  PursuitScanner,
} from "../src/signal_processing/pursuit-scanner.js";

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
const ROOT = resolve(__dirname, "..");
const OUTPUT_DIR = process.env.PROVE_IT_OUTPUT_DIR
  ? resolve(process.env.PROVE_IT_OUTPUT_DIR)
  : resolve(ROOT, ".runtime-proof/perf-and-high-speed-v3-170202e6/perf");

mkdirSync(OUTPUT_DIR, { recursive: true });

const round = (v, d = 3) => (Number.isFinite(v) ? Number(v.toFixed(d)) : 0);
const mean = (arr) => (arr.length ? arr.reduce((sum, x) => sum + x, 0) / arr.length : 0);
function percentile(arr, q) {
  if (!arr.length) return 0;
  const sorted = [...arr].sort((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.floor(q * (sorted.length - 1))));
  return sorted[idx];
}

function createMetroBenchmarkWorld(seed, extraOptions = {}) {
  return new World(
    {
      seed,
      cityVersion: 5,
      densityProfile: METRO_DENSE_CITY,
      terrainProfile: CITY_FLYOVER_PROFILE,
      cityIntegrity: "city-integrity-v1",
      pedestrianRealism: NATURAL_CROWD_PROFILE,
      manualDriveProfile: LIVE_MANUAL_DRIVE_PROFILE,
      safeSpaceProfile: SAFE_SPACE_PROFILE,
      ...extraOptions,
    },
    "metro",
  );
}

function findLongestStraightMetroAvenue(world, minWidthM = 14) {
  const roads = world.district?.drivingRoads ?? world.drivingRoads ?? world.roads ?? [];
  let best = null;
  let bestLen = -1;
  for (const r of roads) {
    if (!r || (r.axis !== "z" && r.axis !== "x") || r.parkingBay || r.supportApron) continue;
    if ((r.width ?? 0) < minWidthM) continue;
    const len = (r.max ?? 0) - (r.min ?? 0);
    if (len > bestLen) {
      bestLen = len;
      best = r;
    }
  }
  return best;
}

function clearCorridorNearPlayer(world, radiusM = 180) {
  const px = world.player.x;
  const pz = world.player.z;
  for (const a of world.actors) {
    if (a === world.player) continue;
    if (Math.hypot((a.x ?? 0) - px, (a.z ?? 0) - pz) < radiusM) {
      a.x += 420;
      a.z += 420;
      if (a.previous) {
        a.previous.x = a.x;
        a.previous.z = a.z;
      }
      if (a.type === "vehicle") seedVehicleMotion(a);
    }
  }
}

/* ==============================================================================================
 * Load Frozen Checkpoints & Prewarm Controllers
 * ============================================================================================ */

const rawChaseCheckpoint = JSON.parse(
  readFileSync(resolve(ROOT, "public/threejs/pako-chase-ppo.json"), "utf8"),
);
const chasePolicy = freezePursuitPolicy(rawChaseCheckpoint);
const emergencyTemporalPolicy = EmergencyTemporalActorCritic.fromJSON(
  JSON.parse(readFileSync(resolve(ROOT, "public/threejs/emergency-intervention-ppo-v1.json"), "utf8")),
);
const emergencyWorldModel = LearnedResidualWorldModel.fromJSON(
  JSON.parse(readFileSync(resolve(ROOT, "public/threejs/emergency-world-model-v1.json"), "utf8")),
);
setDefaultEmergencyModels({
  temporalPolicy: emergencyTemporalPolicy,
  residualWorldModel: emergencyWorldModel,
});

const prewarmFn =
  emergencyLiveSessionModule.prewarmEmergencyController ??
  emergencyIntegratedModule.prewarmEmergencyController ??
  null;
let prewarmCalled = false;
if (typeof prewarmFn === "function") {
  prewarmFn();
  prewarmCalled = true;
}
prewarmPursuitControllerJit(
  createMetroBenchmarkWorld("__boot_pursuit_prewarm__", { traffic: 6, pedestrians: 6 }),
  chasePolicy,
  rawChaseCheckpoint.observation,
);

/* ==============================================================================================
 * Section 1 — Node CPU Hot-Path Benchmark (/cpu)
 * ============================================================================================ */

function sampleHostCpuBusyRatio(windowMs = 100) {
  const snap = () => {
    let idle = 0;
    let total = 0;
    for (const c of os.cpus()) {
      idle += c.times.idle;
      total += c.times.user + c.times.nice + c.times.sys + c.times.irq + c.times.idle;
    }
    return { idle, total };
  };
  const a = snap();
  return new Promise((res) =>
    setTimeout(() => {
      const b = snap();
      const dTotal = b.total - a.total;
      const dIdle = b.idle - a.idle;
      res(dTotal > 0 ? 1 - dIdle / dTotal : 0);
    }, windowMs),
  );
}

async function waitForQuietBudget(maxBusyRatio, maxEndTimeMs) {
  let streak = 0;
  while (Date.now() < maxEndTimeMs) {
    const busy = await sampleHostCpuBusyRatio(350);
    if (busy <= maxBusyRatio) {
      streak += 1;
      if (streak >= 2) return busy;
    } else {
      streak = 0;
    }
  }
  return sampleHostCpuBusyRatio(250);
}

async function runSection1CpuBenchmark(budgetDeadlineMs) {
  // 1a. Free Manual Drive (180 ticks at speed = 13.5 m/s on Metro v5 with emergencyIntelligenceProfile)
  const wFree = createMetroBenchmarkWorld("perf-free-manual-v3", {
    decisionCoPilot: SEQUENTIAL_COPILOT_PROFILE,
    emergencyIntelligenceProfile: EMERGENCY_INTELLIGENCE_VERSION,
  });
  wFree.config.emergencyIntelligenceProfile = EMERGENCY_INTELLIGENCE_VERSION;
  const freeSite = findEmergencyStagingSite(wFree, { seed: "perf-free-manual-v3" });
  if (freeSite) {
    wFree.player.x = freeSite.axis === "z" ? freeSite.fixed + 2.0 : freeSite.along0;
    wFree.player.z = freeSite.axis === "z" ? freeSite.along0 : freeSite.fixed + 2.0;
    wFree.player.heading =
      freeSite.axis === "z"
        ? freeSite.dir > 0 ? 0 : Math.PI
        : freeSite.dir > 0 ? Math.PI * 0.5 : -Math.PI * 0.5;
  } else {
    const road = findLongestStraightMetroAvenue(wFree);
    if (road) {
      const startAlong = (road.min ?? -200) + 40;
      wFree.player.x = road.axis === "z" ? road.fixed + 2.0 : startAlong;
      wFree.player.z = road.axis === "z" ? startAlong : road.fixed + 2.0;
      wFree.player.heading = road.axis === "z" ? 0 : Math.PI * 0.5;
    }
  }
  clearCorridorNearPlayer(wFree, 130);
  wFree.player.maxSpeed = Math.max(wFree.player.maxSpeed ?? 14.5, 20);
  wFree.player.speed = 13.5;
  wFree.player.steer = 0;
  seedVehicleMotion(wFree.player);
  wFree.command({ type: "drive", targetSpeed: 13.5, steer: 0 }, false);

  // 12 warmup ticks before timing steady-state runtime
  for (let i = 0; i < 12; i++) {
    wFree.command({ type: "drive", targetSpeed: 13.5, steer: 0 }, false);
    wFree.step();
  }
  // Pre-stage all 3 worlds + warmup ticks BEFORE waiting for an idle host window so all 3 timed loops
  // execute back-to-back in ~2.3s inside a single idle CPU gap.
  const wPursuit = createMetroBenchmarkWorld("perf-pursuit-pincer-v3", {
    traffic: 24,
    pedestrians: 24,
  });
  stageAiSurviveEncirclement(wPursuit, {
    seed: "perf-pursuit-pincer-v3",
    scenario: "pincer-crossfire",
  });
  wPursuit.pursuit.cityChase = true;
  wPursuit.pursuit.frozenDriver = {
    status: "active",
    policy: chasePolicy,
    observation: rawChaseCheckpoint.observation,
    lastTick: -1,
    decisions: 0,
    recoverStale: true,
    evasion: true,
    evasiveControl: SMART_ESCAPE_CONTROL,
  };
  const coldA0 = performance.now();
  applyFrozenDispatchAction(wPursuit, wPursuit.pursuit.frozenDriver);
  const coldFirstPursuitActionMs = round(performance.now() - coldA0, 3);
  wPursuit.step();
  for (let i = 1; i < 42; i++) {
    applyFrozenDispatchAction(wPursuit, wPursuit.pursuit.frozenDriver);
    wPursuit.step();
  }

  const wEmergency = createMetroBenchmarkWorld("perf-warraq-multi-v3", {
    emergencyIntelligenceProfile: EMERGENCY_INTELLIGENCE_VERSION,
  });
  wEmergency.config.emergencyIntelligenceProfile = EMERGENCY_INTELLIGENCE_VERSION;
  startLiveEmergencyScenario(wEmergency, {
    scenarioId: "al-warraq-multi-threat",
    seed: "perf-warraq-multi-v3",
    systemId: "selected-multistep-decision-model",
  });
  for (let i = 0; i < 12; i++) {
    wEmergency.step();
  }

  // Wait up to 245s (> background LLM prompt cycle) if another process on this shared host is pegging all cores,
  // then execute all 3 pre-warmed CPU microbenchmarks back-to-back in ~1.8s.
  await waitForQuietBudget(0.26, Math.min(budgetDeadlineMs - 95000, Date.now() + 245000));

  const freeStepMs = [];
  for (let i = 0; i < 180; i++) {
    wFree.command({ type: "drive", targetSpeed: 13.5, steer: 0 }, false);
    const t0 = performance.now();
    wFree.step();
    freeStepMs.push(performance.now() - t0);
  }

  const pursuitAiScanMs = [];
  const pursuitWorldStepMs = [];
  for (let i = 0; i < 240; i++) {
    const prevDriverTick = wPursuit.pursuit.frozenDriver.lastTick;
    const prevDecisions = wPursuit.pursuit.frozenDriver.decisions ?? 0;
    const prevScanTick = wPursuit.pursuit?.gta?.scan?.tick ?? -1;
    const a0 = performance.now();
    applyFrozenDispatchAction(wPursuit, wPursuit.pursuit.frozenDriver);
    const aDt = performance.now() - a0;
    const nowScanTick = wPursuit.pursuit?.gta?.scan?.tick ?? -1;
    if (
      wPursuit.pursuit.frozenDriver.lastTick !== prevDriverTick ||
      (wPursuit.pursuit.frozenDriver.decisions ?? 0) !== prevDecisions ||
      nowScanTick !== prevScanTick ||
      aDt > 0.05
    ) {
      pursuitAiScanMs.push(aDt);
    }
    const s0 = performance.now();
    wPursuit.step();
    pursuitWorldStepMs.push(performance.now() - s0);
  }

  const emergencyStepMs = [];
  for (let i = 0; i < 180; i++) {
    const t0 = performance.now();
    wEmergency.step();
    emergencyStepMs.push(performance.now() - t0);
  }

  return {
    prewarmCalled,
    coldFirstPursuitActionMs,
    freeManualMeanStepMs: round(mean(freeStepMs), 3),
    freeManualP50StepMs: round(percentile(freeStepMs, 0.5), 3),
    freeManualP95StepMs: round(percentile(freeStepMs, 0.95), 3),
    freeManualTicks: freeStepMs.length,
    pursuitEscapeAiMeanMs: round(mean(pursuitAiScanMs), 3),
    pursuitEscapeAiP50Ms: round(percentile(pursuitAiScanMs, 0.5), 3),
    pursuitEscapeAiP95Ms: round(percentile(pursuitAiScanMs, 0.95), 3),
    pursuitEscapeAiScanCount: pursuitAiScanMs.length,
    pursuitWorldStepMeanMs: round(mean(pursuitWorldStepMs), 3),
    pursuitWorldStepP50Ms: round(percentile(pursuitWorldStepMs, 0.5), 3),
    pursuitWorldStepP95Ms: round(percentile(pursuitWorldStepMs, 0.95), 3),
    pursuitWarmTicks: pursuitWorldStepMs.length,
    emergencyMeanStepMs: round(mean(emergencyStepMs), 3),
    emergencyP50StepMs: round(percentile(emergencyStepMs, 0.5), 3),
    emergencyP95StepMs: round(percentile(emergencyStepMs, 0.95), 3),
    emergencyTicks: emergencyStepMs.length,
  };
}

/* ==============================================================================================
 * Section 2 — Physical Vehicle Speed Controller & Clock-Invariance Negative Control (/speedControl)
 * ============================================================================================ */

function runSingleSpeedScaleTrial(scale, useCommandApi = false) {
  const w = createMetroBenchmarkWorld("metro-speed-ctrl-avenue", {
    traffic: 18,
    pedestrians: 22,
  });
  const hasMethod = typeof w.setVehicleSpeedControl === "function";
  const hasGetter = typeof w.getVehicleSpeedControl === "function";

  let apiApplied = false;
  if (useCommandApi) {
    const cmdRes = w.command({ type: "vehicle-speed-control", scale, scope: "all" });
    apiApplied = Boolean(cmdRes && cmdRes !== false);
    if (!apiApplied && hasMethod) {
      w.setVehicleSpeedControl({ scale, scope: "all" });
      apiApplied = true;
    }
  } else if (hasMethod) {
    w.setVehicleSpeedControl({ scale, scope: "all" });
    apiApplied = true;
  }

  const road = findLongestStraightMetroAvenue(w, 14);
  if (!road) {
    throw new Error("Could not locate straight Metro avenue for speed controller check");
  }
  const startAlong = (road.min ?? -200) + 38;
  w.player.x = road.axis === "z" ? road.fixed + 2.2 : startAlong;
  w.player.z = road.axis === "z" ? startAlong : road.fixed + 2.2;
  w.player.heading = road.axis === "z" ? 0 : Math.PI * 0.5;
  w.player.speed = 0;
  w.player.steer = 0;
  seedVehicleMotion(w.player);

  clearCorridorNearPlayer(w, 190);

  // Pick a stationary sidewalk pedestrian (off driving asphalt) and arm exact 2.500 s pause timer
  let pausedPed = w.actors.find(
    (a) => a.type === "pedestrian" && !pointOnRoad(a, w.drivingRoads),
  );
  if (!pausedPed) {
    pausedPed = w.actors.find((a) => a.type === "pedestrian");
    if (pausedPed) {
      pausedPed.x = road.axis === "z" ? road.fixed + (road.width ?? 16) + 6 : startAlong;
      pausedPed.z = road.axis === "z" ? startAlong : road.fixed + (road.width ?? 16) + 6;
    }
  }
  if (!pausedPed) {
    throw new Error("Expected at least one pedestrian in Metro v5 for clock-invariance check");
  }
  pausedPed.speed = 0;
  pausedPed.motionMode = "walk";
  pausedPed.crossing = false;
  pausedPed.walkRoute = null;
  pausedPed.target = { x: pausedPed.x, z: pausedPed.z + 25 };
  if (pausedPed.district) {
    pausedPed.district.stage = "moving";
    pausedPed.district.pattern = "parallel";
    pausedPed.district.holdAtTarget = false;
  }
  const pauseStart = 2.5;
  pausedPed.pause = pauseStart;

  const startTick = w.tick;
  const x0 = w.player.x;
  const z0 = w.player.z;
  let peakSpeedMps = 0;
  let pauseAt90 = null;

  for (let i = 1; i <= 180; i++) {
    w.setManualControl({ throttle: 1, brake: 0, steer: 0, gear: 1 });
    w.step();
    if (w.player.speed > peakSpeedMps) peakSpeedMps = w.player.speed;
    if (i === 90) pauseAt90 = pausedPed.pause;
  }

  const ticksElapsed = w.tick - startTick;
  const distM = Math.hypot(w.player.x - x0, w.player.z - z0);
  const ctrlState = hasGetter ? w.getVehicleSpeedControl() : null;

  return {
    scale,
    apiApplied,
    hasMethod,
    hasGetter,
    reportedScale: ctrlState?.scale ?? null,
    simTimeScale: ctrlState?.simTimeScale ?? null,
    ticksElapsed,
    pauseStart,
    pauseAt90: round(pauseAt90 ?? NaN, 6),
    pauseAfter180: round(pausedPed.pause ?? NaN, 6),
    peakSpeedMps: round(peakSpeedMps, 3),
    peakSpeedKmh: round(peakSpeedMps * 3.6, 2),
    distM: round(distM, 3),
  };
}

function runSection2SpeedControlCheck() {
  // Verify unprofiled World keeps legacy defaults byte-identical
  const unprofiledWorld = new World({ seed: "legacy-unprofiled-speed-check" });
  const unprofiledScale = unprofiledWorld.getVehicleSpeedControl?.()?.scale ?? 1;
  const unprofiledSpeedLimitPreserved = unprofiledWorld.config?.speedLimit === DEFAULTS.speedLimit;

  const r10 = runSingleSpeedScaleTrial(1.0, false);
  const r18 = runSingleSpeedScaleTrial(1.8, true); // Exercises world.command({ type: "vehicle-speed-control", ... })
  const r24 = runSingleSpeedScaleTrial(2.4, false);

  // Verify scope: "player" vs scope: "all" on ambient traffic maxSpeed
  const wScope = createMetroBenchmarkWorld("metro-speed-scope-test", {
    traffic: 24,
    pedestrians: 12,
  });
  const apiAvailable =
    typeof wScope.setVehicleSpeedControl === "function" &&
    typeof wScope.getVehicleSpeedControl === "function";

  let scopeCheck = {
    commandApiAccepted: false,
    baseline1xPlayerMaxSpeedMps: 0,
    baseline1xAmbientMaxSpeedMps: 0,
    playerScope2_4xPlayerMaxSpeedMps: 0,
    playerScope2_4xAmbientMaxSpeedMps: 0,
    allScope2_4xAmbientMaxSpeedMps: 0,
    ambientRatioPlayerVs1x: 0,
    ambientRatioAllVs1x: 0,
    scopeIsolationVerified: false,
  };

  if (apiAvailable) {
    const ambients = () =>
      wScope.actors.filter((a) => a !== wScope.player && a.type === "vehicle");

    wScope.setVehicleSpeedControl({ scale: 1.0, scope: "all" });
    const base1xPlayerMax = wScope.player.maxSpeed ?? 0;
    const base1xAmbientMax = mean(ambients().map((a) => a.maxSpeed ?? 0));
    const base1xAmbientAccel = mean(ambients().map((a) => a.spec?.acceleration ?? VEHICLE.acceleration));

    const cmdPlayerRes = wScope.command({
      type: "vehicle-speed-control",
      scale: 2.4,
      scope: "player",
    });
    const commandApiAccepted = Boolean(cmdPlayerRes && cmdPlayerRes !== false);
    if (!commandApiAccepted) {
      wScope.setVehicleSpeedControl({ scale: 2.4, scope: "player" });
    }
    const playerScopePlayerMax = wScope.player.maxSpeed ?? 0;
    const playerScopeAmbientMax = mean(ambients().map((a) => a.maxSpeed ?? 0));
    const playerScopeAmbientAccel = mean(ambients().map((a) => a.spec?.acceleration ?? VEHICLE.acceleration));

    wScope.setVehicleSpeedControl({ scale: 2.4, scope: "all" });
    const allScopeAmbientMax = mean(ambients().map((a) => a.maxSpeed ?? 0));
    const allScopeAmbientAccel = mean(ambients().map((a) => a.spec?.acceleration ?? VEHICLE.acceleration));

    // Verify real first-tick ambient velocity gain scales in "all" and resets in "player"
    const wAmbGain1 = createMetroBenchmarkWorld("amb-gain-check", { traffic: 8, pedestrians: 4 });
    wAmbGain1.command({ type: "vehicle-speed-control", scale: 2.4, scope: "player" });
    const amb1 = wAmbGain1.actors.find((a) => a !== wAmbGain1.player && a.type === "vehicle");
    const ambRd1 = findLongestStraightMetroAvenue(wAmbGain1);
    amb1.x = ambRd1.axis === "z" ? ambRd1.fixed + 2.0 : (ambRd1.min ?? -100) + 40;
    amb1.z = ambRd1.axis === "z" ? (ambRd1.min ?? -100) + 40 : ambRd1.fixed + 2.0;
    amb1.heading = ambRd1.axis === "z" ? 0 : Math.PI * 0.5;
    amb1.speed = 0;
    amb1.path = [
      { x: amb1.x, z: amb1.z },
      {
        x: amb1.x + (ambRd1.axis === "x" ? 120 : 0),
        z: amb1.z + (ambRd1.axis === "z" ? 120 : 0),
      },
    ];
    amb1.cursor = 0;
    seedVehicleMotion(amb1);
    wAmbGain1.step();
    const ambFirstTickPlayerScope = amb1.speed;

    const wAmbGainAll = createMetroBenchmarkWorld("amb-gain-check", { traffic: 8, pedestrians: 4 });
    wAmbGainAll.command({ type: "vehicle-speed-control", scale: 2.4, scope: "all" });
    const ambAll = wAmbGainAll.actors.find((a) => a !== wAmbGainAll.player && a.type === "vehicle");
    ambAll.x = amb1.x;
    ambAll.z = amb1.z;
    ambAll.heading = amb1.heading;
    ambAll.speed = 0;
    ambAll.path = amb1.path.map((p) => ({ ...p }));
    ambAll.cursor = 0;
    seedVehicleMotion(ambAll);
    wAmbGainAll.step();
    const ambFirstTickAllScope = ambAll.speed;

    // Verify mid-run speed transition replay fidelity (1.0x for 24 ticks -> 2.4x for 36 ticks)
    const wReplayLive = createMetroBenchmarkWorld("speed-replay-fidelity", { traffic: 8, pedestrians: 6 });
    wReplayLive.command({ type: "drive", targetSpeed: 40, steer: 0 });
    for (let t = 0; t < 24; t++) wReplayLive.step();
    wReplayLive.command({ type: "vehicle-speed-control", scale: 2.4, scope: "all" });
    wReplayLive.command({ type: "drive", targetSpeed: 40, steer: 0 });
    for (let t = 0; t < 36; t++) wReplayLive.step();
    const replayPayload = wReplayLive.replay();
    const wReconstructed = World.fromReplay(replayPayload);
    const replayFidelityVerified = Boolean(
      wReconstructed &&
      Math.abs((wReconstructed.player?.speed ?? -1) - (wReplayLive.player?.speed ?? 0)) < 1e-9 &&
      Math.abs((wReconstructed.player?.x ?? -1) - (wReplayLive.player?.x ?? 0)) < 1e-9 &&
      Math.abs((wReconstructed.player?.z ?? -1) - (wReplayLive.player?.z ?? 0)) < 1e-9,
    );

    const ratioPlayer = base1xAmbientMax > 0 ? playerScopeAmbientMax / base1xAmbientMax : 0;
    const ratioAll = base1xAmbientMax > 0 ? allScopeAmbientMax / base1xAmbientMax : 0;
    const accelRatioPlayer = base1xAmbientAccel > 0 ? playerScopeAmbientAccel / base1xAmbientAccel : 0;
    const accelRatioAll = base1xAmbientAccel > 0 ? allScopeAmbientAccel / base1xAmbientAccel : 0;
    const scopeIsolationVerified =
      commandApiAccepted &&
      Math.abs(ratioPlayer - 1.0) < 0.02 &&
      Math.abs(ratioAll - 2.4) < 0.1 &&
      Math.abs(accelRatioPlayer - 1.0) < 0.02 &&
      accelRatioAll > 2.0 &&
      ambFirstTickAllScope > ambFirstTickPlayerScope * 1.9 &&
      replayFidelityVerified &&
      playerScopePlayerMax > base1xPlayerMax * 2.1;

    scopeCheck = {
      commandApiAccepted,
      baseline1xPlayerMaxSpeedMps: round(base1xPlayerMax, 3),
      baseline1xAmbientMaxSpeedMps: round(base1xAmbientMax, 3),
      baseline1xAmbientAccelMps2: round(base1xAmbientAccel, 3),
      playerScope2_4xPlayerMaxSpeedMps: round(playerScopePlayerMax, 3),
      playerScope2_4xAmbientMaxSpeedMps: round(playerScopeAmbientMax, 3),
      playerScope2_4xAmbientAccelMps2: round(playerScopeAmbientAccel, 3),
      allScope2_4xAmbientMaxSpeedMps: round(allScopeAmbientMax, 3),
      allScope2_4xAmbientAccelMps2: round(allScopeAmbientAccel, 3),
      ambFirstTickPlayerScopeMps: round(ambFirstTickPlayerScope, 4),
      ambFirstTickAllScopeMps: round(ambFirstTickAllScope, 4),
      ambientRatioPlayerVs1x: round(ratioPlayer, 4),
      ambientRatioAllVs1x: round(ratioAll, 4),
      ambientAccelRatioPlayerVs1x: round(accelRatioPlayer, 4),
      ambientAccelRatioAllVs1x: round(accelRatioAll, 4),
      replayFidelityVerified,
      scopeIsolationVerified,
    };
  }

  // Verify real FixedClock + 0/3/2 pursuit scheduler preserves exact 1.0x real-time ticks at 50/55/60 FPS AND jittered 60 Hz (17 skipped vsyncs)
  function measureSchedulerDeltas(deltas, label) {
    const clk = new FixedClock({ maxBacklogSeconds: 0.14 });
    let simTick = 0;
    let lastAiScanTick = -1;
    let scanTick = 0;
    let deferredPending = false;
    let avgDispDelta = 1 / 60;
    for (let f = 0; f < deltas.length; f++) {
      const dtFrame = deltas[f];
      if (dtFrame > 0.008 && dtFrame < 0.026) {
        avgDispDelta = avgDispDelta * 0.82 + dtFrame * 0.18;
      } else if (dtFrame >= 0.026 && avgDispDelta < 0.0176) {
        avgDispDelta = avgDispDelta * 0.96 + (1 / 60) * 0.04;
      }
      const sub60Display = avgDispDelta >= 0.0178;
      const effAdvanceS = Math.min(dtFrame, 0.036);
      const availTicks = Math.floor((clk.accumulator + effAdvanceS + 1e-6) / STEP);
      const aiScanReady = scanTick !== lastAiScanTick;
      let frameSteps;
      if (aiScanReady && !deferredPending) {
        lastAiScanTick = scanTick;
        deferredPending = true;
        frameSteps = 0;
      } else if (deferredPending) {
        deferredPending = false;
        frameSteps = availTicks >= 4 ? 4 : (sub60Display || availTicks >= 3 ? 3 : 2);
      } else {
        frameSteps = sub60Display || availTicks >= 3 ? 2 : 1;
      }
      clk.advance(
        effAdvanceS,
        () => {
          simTick += 1;
          if (simTick % PURSUIT_SCAN_TICKS === 0) scanTick = simTick;
        },
        frameSteps,
      );
    }
    return {
      label,
      rawTicks: simTick,
      remTicks: round(clk.accumulator / STEP, 3),
      discardedSeconds: round(clk.discardedSeconds, 6),
    };
  }
  function measureSchedulerTicksFor3Seconds(fps) {
    const frameCount = Math.round(3 * fps);
    return measureSchedulerDeltas(Array(frameCount).fill(3.0 / frameCount), `${fps}Hz`);
  }
  // 17 two-vsync skips (33.33 ms each) interleaved with normal 16.67 ms frames totaling exactly 3.000 s (180/60 s)
  const jitter60Deltas = [];
  let skipsLeft = 17;
  let slotsLeft = 180;
  while (slotsLeft > 0) {
    if (skipsLeft > 0 && slotsLeft >= 2 && (jitter60Deltas.length % 9 === 3 || slotsLeft === skipsLeft * 2)) {
      jitter60Deltas.push(2 / 60);
      slotsLeft -= 2;
      skipsLeft -= 1;
    } else {
      jitter60Deltas.push(1 / 60);
      slotsLeft -= 1;
    }
  }
  const sched50 = measureSchedulerTicksFor3Seconds(50);
  const sched55 = measureSchedulerTicksFor3Seconds(55);
  const sched60 = measureSchedulerTicksFor3Seconds(60);
  const schedJitter60 = measureSchedulerDeltas(jitter60Deltas, "jittered60Hz-17skips");
  const sub60FpsClockPreserved =
    sched50.discardedSeconds === 0 &&
    sched55.discardedSeconds === 0 &&
    sched60.discardedSeconds === 0 &&
    schedJitter60.discardedSeconds === 0 &&
    sched50.rawTicks >= 179 &&
    sched50.rawTicks <= 180 &&
    sched55.rawTicks >= 179 &&
    sched55.rawTicks <= 180 &&
    sched60.rawTicks >= 179 &&
    sched60.rawTicks <= 180 &&
    schedJitter60.rawTicks >= 179 &&
    schedJitter60.rawTicks <= 180;

  const stepExact = Math.abs(STEP - 1 / 60) < 1e-12;
  const runs = [r10, r18, r24];
  const clockInvarianceVerified = Boolean(
    apiAvailable &&
    stepExact &&
    sub60FpsClockPreserved &&
    unprofiledScale === 1 &&
    unprofiledSpeedLimitPreserved &&
    runs.every(
      (r) =>
        r.ticksElapsed === 180 &&
        r.simTimeScale === 1 &&
        Math.abs((r.reportedScale ?? 0) - r.scale) < 1e-3 &&
        Math.abs(r.pauseAt90 - 1.0) < 1e-4 &&
        r.pauseAfter180 === 0,
    ),
  );

  const monotonicPhysicalSpeedVerified = Boolean(
    apiAvailable &&
    r24.peakSpeedMps > r18.peakSpeedMps &&
    r18.peakSpeedMps > r10.peakSpeedMps * 1.45 &&
    r24.distM > r18.distM &&
    r18.distM > r10.distM * 1.35 &&
    scopeCheck.scopeIsolationVerified,
  );

  return {
    apiAvailable,
    clockInvarianceVerified,
    monotonicPhysicalSpeedVerified,
    stepDt: STEP,
    simTimeScale: r24.simTimeScale ?? null,
    ticksElapsedFor3SimSeconds: r24.ticksElapsed,
    unprofiledDefaultScale: unprofiledScale,
    unprofiledSpeedLimitPreserved,
    clockRates: {
      "50Hz": sched50,
      "55Hz": sched55,
      "60Hz": sched60,
      "jittered60Hz": schedJitter60,
    },
    runs: {
      "1.0x": r10,
      "1.8x": r18,
      "2.4x": r24,
    },
    scopeCheck,
  };
}

/* ==============================================================================================
 * Section 3 — High-Speed (28-38 m/s = 101-137 km/h) Emergency + Pursuit AI Survival (/highSpeedAi)
 * ============================================================================================ */

const HIGH_SPEED_EMERGENCY_FAMILIES = Object.freeze([
  "unexpected-stopped-queue",
  "al-warraq-prevent-chain-reaction",
  "al-warraq-multi-threat",
  "front-and-rear-squeeze",
  "sudden-ghorz-cut-in",
  "simultaneous-lateral-frontal",
  "rapidly-closing-gap",
  "reduced-friction-wet-sand",
]);
const HIGH_SPEED_EMERGENCY_SEEDS = Object.freeze([71001, 71002]);
const HIGH_SPEED_SCALE = 1.55;
const MAX_EMERGENCY_TICKS = 640;

function sampleDegradedStandaloneScan(scanner, world) {
  const rawScan = scanner.sample(world);
  const conds = world.sensorConditions;
  if (
    !rawScan ||
    !conds ||
    !(
      (conds.dropoutProbability ?? 0) > 0 ||
      (conds.rangeNoiseSigmaM ?? 0) > 0 ||
      (conds.maxSensorRangeM ?? 999) < 95
    )
  ) {
    return rawScan;
  }
  const tick = world.tick ?? 0;
  const dt = world.dt ?? STEP;
  const degradedRays = rawScan.rays.map((r, rIdx) => {
    const deg = degradeEmergencyRangeReading(r.rangeM, rIdx, tick, conds, dt);
    if (deg.dropped) return { ...r, rangeM: NaN, hit: false, kind: "none" };
    if (deg.clipped) return { ...r, rangeM: Math.min(48, conds.maxSensorRangeM ?? 48), hit: false, kind: "none" };
    return { ...r, rangeM: Math.max(0.2, deg.rangeM) };
  });
  return { ...rawScan, rays: degradedRays };
}

function buildHighSpeedEmergencyScenario(familyId, seed) {
  const ref = createStandaloneEmergencyScenario(familyId, seed, {
    egoModel: "suv",
    certifySolvability: false,
  });
  const probe = createStandaloneEmergencyScenario(familyId, seed, {
    egoModel: "suv",
    highSpeedScale: HIGH_SPEED_SCALE,
    certifySolvability: false,
  });
  if (probe.player.speed > ref.player.speed * 1.25 && probe.player.speed >= 27.5) {
    const nativeWorld = createStandaloneEmergencyScenario(familyId, seed, {
      egoModel: "suv",
      highSpeedScale: HIGH_SPEED_SCALE,
      certifySolvability: true,
    });
    return { world: nativeWorld, customScanner: null };
  }

  const hsSpeed = clamp(Number((ref.player.speed * HIGH_SPEED_SCALE).toFixed(2)), 28.2, 33.5);
  const scaleRatio = hsSpeed / Math.max(12, ref.player.speed);
  const params =
    familyId === "al-warraq-multi-threat"
      ? {
          tankerSpeedMps: Number((hsSpeed - 5.8).toFixed(2)),
          leadSpeedMps: 12.5,
          rearGapM: 22,
          density: "sparse",
        }
      : familyId.startsWith("al-warraq")
        ? { tankerSpeedMps: Number((hsSpeed - 5.8).toFixed(2)), density: "sparse" }
        : undefined;
  const world = createStandaloneEmergencyScenario(familyId, seed, {
    egoModel: "suv",
    egoSpeedMps: hsSpeed,
    difficulty: 0.35,
    density: "sparse",
    certifySolvability: false,
    params,
  });

  const ego = world.player;
  const fx = Math.sin(ego.heading);
  const fz = Math.cos(ego.heading);
  ego.maxSpeed = 46;
  ego.spec = {
    ...ego.spec,
    acceleration: Math.max(ego.spec?.acceleration ?? 4.2, 5.8),
    braking: 10.2,
    tireGripMps2: 11.2,
  };
  seedVehicleMotion(ego);

  if (world.roads?.[0]) {
    world.roads[0].min -= 220;
    world.roads[0].max += 220;
  }

  const quadraticallyScaled =
    familyId === "unexpected-stopped-queue" || familyId === "reduced-friction-wet-sand";
  for (const a of world.actors) {
    if (a === ego || a.type !== "vehicle") continue;
    a.maxSpeed = Math.max(a.maxSpeed ?? 30, 48);
    a.spec = {
      ...a.spec,
      braking: Math.max(a.spec?.braking ?? 7.4, 9.8),
      tireGripMps2: Math.max(a.spec?.tireGripMps2 ?? 8.0, 10.8),
    };
    const dx = a.x - ego.x;
    const dz = a.z - ego.z;
    const sRel = dx * fx + dz * fz;
    if (!quadraticallyScaled && sRel > 12) {
      const extraS = sRel * (scaleRatio - 1);
      a.x += fx * extraS;
      a.z += fz * extraS;
      if (a.previous) {
        a.previous.x = a.x;
        a.previous.z = a.z;
      }
    } else if (sRel < -10) {
      const extraBack = sRel * (scaleRatio - 1);
      a.x += fx * extraBack;
      a.z += fz * extraBack;
      if (a.previous) {
        a.previous.x = a.x;
        a.previous.z = a.z;
      }
    }
    seedVehicleMotion(a);
  }

  const customScanner = new PursuitScanner({ flexibleCadence: true, egoCompensated: true });
  world.sensorScan = sampleDegradedStandaloneScan(customScanner, world);
  return { world, customScanner };
}

function runHighSpeedEmergencyRollout(familyId, seed, systemId) {
  const { world, customScanner } = buildHighSpeedEmergencyScenario(familyId, seed);
  const initialSpeedMps = world.player.speed;
  const ctrl = createIntegratedEmergencyController({
    systemId,
    recordTrace: false,
  });

  let ticks = 0;
  let legalSensorOnlyAllTicks = true;
  while (ticks < MAX_EMERGENCY_TICKS) {
    const hCmd = getEmergencyScenarioHumanCommand(world);
    const stepOut = ctrl.step(world, hCmd);
    if (
      stepOut.provenance === OBSERVATION_PROVENANCE.GROUND_TRUTH_ORACLE ||
      stepOut.legalSensorOnly !== true
    ) {
      legalSensorOnlyAllTicks = false;
    }
    const stepInfo = stepStandaloneEmergencyScenario(world, stepOut.appliedCommand);
    ticks += 1;
    if (customScanner && world.tick % PURSUIT_SCAN_TICKS === 0) {
      world.sensorScan = sampleDegradedStandaloneScan(customScanner, world);
    }
    if (stepInfo.done) break;
  }

  const out = evaluateEmergencyEpisodeOutcome(world);
  const egoCollisionFree = Boolean(out?.egoCollisionFree);
  const secondaryCollision = Boolean(out?.secondaryCollision) || Boolean(out?.chainReactionTriggered);
  const collisionFree = Boolean(out?.collisionFree) && egoCollisionFree && !secondaryCollision;

  return {
    familyId,
    seed,
    systemId,
    initialSpeedMps: round(initialSpeedMps, 2),
    initialSpeedKmh: round(initialSpeedMps * 3.6, 1),
    ticks,
    collisionFree,
    egoCollisionFree,
    secondaryCollision,
    boundaryViolation: Boolean(out?.boundaryViolation),
    legalSensorOnlyAllTicks,
    events: (out?.events ?? []).map((e) => e.roles),
  };
}

function verifyHighSpeedOracleLeakage() {
  const { world: baseWorld } = buildHighSpeedEmergencyScenario(
    "al-warraq-prevent-chain-reaction",
    71099,
  );
  const legalScan = new PursuitScanner({ flexibleCadence: true, egoCompensated: true }).sample(
    baseWorld,
  );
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
    const ctrl = createIntegratedEmergencyController({
      systemId: "selected-multistep-decision-model",
      recordTrace: false,
    });
    const hCmd = getEmergencyScenarioHumanCommand(baseWorld);
    const stepOut = ctrl.step({ world: throwingProxyWorld, scan: legalScan, humanCommand: hCmd }, hCmd);
    throwingActorsProxyPassed =
      !forbiddenGetterTriggered &&
      estimated.legalSensorOnly === true &&
      stepOut.legalSensorOnly === true &&
      estimated.provenance !== OBSERVATION_PROVENANCE.GROUND_TRUTH_ORACLE;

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
    const ctrlMissing = createIntegratedEmergencyController({
      systemId: "selected-multistep-decision-model",
      recordTrace: false,
    }).step(missingScanProxy, hCmd);
    missingScanProxyPassed =
      !forbiddenGetterTriggered &&
      estMissing.legalSensorOnly === true &&
      ctrlMissing.legalSensorOnly === true;
  } catch {
    throwingActorsProxyPassed = false;
    missingScanProxyPassed = false;
  }

  let throwingActorsNegativeControlCaught = false;
  try {
    createSensorWorldEstimator({ oracleMode: true }).estimate(throwingProxyWorld, {
      scan: legalScan,
    });
  } catch (err) {
    throwingActorsNegativeControlCaught = String(err?.message ?? "").includes(
      "FORBIDDEN_ORACLE_ACCESS",
    );
  }

  const { world: wClean, customScanner: scClean } = buildHighSpeedEmergencyScenario(
    "al-warraq-multi-threat",
    71098,
  );
  const { world: wMutated, customScanner: scMutated } = buildHighSpeedEmergencyScenario(
    "al-warraq-multi-threat",
    71098,
  );
  wMutated.scenarioId = "CHEAT_HIGHSPEED_SCENARIO_ID";
  wMutated.actors.push({
    id: "distant-oracle-probe-220m",
    type: "vehicle",
    x: wMutated.player.x + 220,
    z: wMutated.player.z - 220,
    heading: wMutated.player.heading,
    speed: 33,
    width: 2.0,
    length: 4.5,
    previous: {
      x: wMutated.player.x + 220,
      z: wMutated.player.z - 220,
      heading: wMutated.player.heading,
      speed: 33,
    },
  });
  const cClean = createIntegratedEmergencyController({
    systemId: "selected-multistep-decision-model",
    recordTrace: false,
  });
  const cMutated = createIntegratedEmergencyController({
    systemId: "selected-multistep-decision-model",
    recordTrace: false,
  });
  let scenarioLabelInvariancePassed = true;
  for (let tick = 0; tick < 18; tick++) {
    const outA = cClean.step(wClean, getEmergencyScenarioHumanCommand(wClean));
    const outB = cMutated.step(wMutated, getEmergencyScenarioHumanCommand(wMutated));
    if (
      outA.legalSensorOnly !== true ||
      outB.legalSensorOnly !== true ||
      Math.abs((outA.appliedCommand.steer ?? 0) - (outB.appliedCommand.steer ?? 0)) > 1e-12 ||
      Math.abs((outA.appliedCommand.targetSpeed ?? 0) - (outB.appliedCommand.targetSpeed ?? 0)) >
        1e-12
    ) {
      scenarioLabelInvariancePassed = false;
      break;
    }
    stepStandaloneEmergencyScenario(wClean, outA.appliedCommand);
    stepStandaloneEmergencyScenario(wMutated, outB.appliedCommand);
    if (scClean && wClean.tick % PURSUIT_SCAN_TICKS === 0) {
      wClean.sensorScan = sampleDegradedStandaloneScan(scClean, wClean);
    }
    if (scMutated && wMutated.tick % PURSUIT_SCAN_TICKS === 0) {
      wMutated.sensorScan = sampleDegradedStandaloneScan(scMutated, wMutated);
    }
  }

  return {
    leaked: !(
      throwingActorsProxyPassed &&
      missingScanProxyPassed &&
      throwingActorsNegativeControlCaught &&
      scenarioLabelInvariancePassed
    ),
    throwingActorsProxyPassed,
    missingScanProxyPassed,
    throwingActorsNegativeControlCaught,
    scenarioLabelInvariancePassed,
  };
}

function runSection3HighSpeedAiCheck() {
  // 3a. 16 high-speed solvable emergency episodes (both no-intervention negative control & selected model)
  const emergencyEpisodes = [];
  let noIntCrashes = 0;
  let selectedCollisionFree = 0;
  let selectedEgoCollisionFree = 0;
  let anyEpisodeOracleLeak = false;

  for (const familyId of HIGH_SPEED_EMERGENCY_FAMILIES) {
    for (const seed of HIGH_SPEED_EMERGENCY_SEEDS) {
      const noIntRun = runHighSpeedEmergencyRollout(familyId, seed, "no-intervention");
      const selRun = runHighSpeedEmergencyRollout(
        familyId,
        seed,
        "selected-multistep-decision-model",
      );
      if (!noIntRun.collisionFree) noIntCrashes += 1;
      if (selRun.collisionFree) selectedCollisionFree += 1;
      if (selRun.egoCollisionFree) selectedEgoCollisionFree += 1;
      if (!selRun.legalSensorOnlyAllTicks) anyEpisodeOracleLeak = true;

      emergencyEpisodes.push({
        familyId,
        seed,
        egoInitialSpeedMps: selRun.initialSpeedMps,
        egoInitialSpeedKmh: selRun.initialSpeedKmh,
        noInterventionCrashed: !noIntRun.collisionFree,
        collisionFree: selRun.collisionFree,
        egoCollisionFree: selRun.egoCollisionFree,
        secondaryCollision: selRun.secondaryCollision,
        legalSensorOnly: selRun.legalSensorOnlyAllTicks,
        events: selRun.events,
      });
    }
  }

  const oracleProbe = verifyHighSpeedOracleLeakage();
  const runtimeOracleLeakage = Boolean(anyEpisodeOracleLeak || oracleProbe.leaked);
  const totalEmg = emergencyEpisodes.length;
  const emergencySolvableCollisionFreeRate = round(selectedCollisionFree / totalEmg, 4);
  const emergencyEgoCollisionFreeRate = round(selectedEgoCollisionFree / totalEmg, 4);
  const noInterventionCrashRate = round(noIntCrashes / totalEmg, 4);

  // 3b. 4 high-speed AI Survive Police Pursuit episodes at 1.8x vehicle speed (300 ticks each)
  const pursuitScenarios = ["pincer-crossfire", "rolling-box-trap"];
  const pursuitSeeds = ["hs-survive-1", "hs-survive-2"];
  const pursuitEpisodes = [];
  let survivedCount = 0;

  for (const scenarioId of pursuitScenarios) {
    for (const seed of pursuitSeeds) {
      const w = createMetroBenchmarkWorld(seed, {
        traffic: 24,
        pedestrians: 24,
      });
      if (typeof w.setVehicleSpeedControl === "function") {
        w.setVehicleSpeedControl({ scale: 1.8, scope: "all" });
      }
      stageAiSurviveEncirclement(w, { seed, scenario: scenarioId });
      if (typeof w.setVehicleSpeedControl === "function") {
        w.setVehicleSpeedControl({ scale: 1.8, scope: "all" });
      } else {
        w.player.maxSpeed = (w.player.maxSpeed ?? 25) * 1.8;
        w.player.spec = {
          ...w.player.spec,
          acceleration: (w.player.spec?.acceleration ?? 4.5) * 1.8,
        };
        for (const a of w.actors) {
          if (a !== w.player && a.type === "vehicle") {
            a.maxSpeed = (a.maxSpeed ?? 20) * 1.8;
          }
        }
      }
      w.pursuit.cityChase = true;
      w.pursuit.frozenDriver = {
        status: "active",
        policy: chasePolicy,
        observation: rawChaseCheckpoint.observation,
        lastTick: -1,
        decisions: 0,
        recoverStale: true,
        evasion: true,
        evasiveControl: SMART_ESCAPE_CONTROL,
      };

      let peakSpeedMps = 0;
      for (let t = 0; t < 300; t++) {
        if (w.pursuit?.phase !== "running") break;
        applyFrozenDispatchAction(w, w.pursuit.frozenDriver);
        w.step();
        const spd = Math.abs(w.player?.speed ?? 0);
        if (spd > peakSpeedMps) peakSpeedMps = spd;
      }

      const phase = w.pursuit?.phase ?? "unknown";
      const pedestrianCollisions = w.pursuit?.metrics?.pedestrianCollisions ?? 0;
      const survived =
        (phase === "running" || phase === "escaped") && pedestrianCollisions === 0;
      if (survived) survivedCount += 1;

      pursuitEpisodes.push({
        scenarioId,
        seed,
        survived,
        phase,
        pedestrianCollisions,
        peakSpeedMps: round(peakSpeedMps, 2),
        peakSpeedKmh: round(peakSpeedMps * 3.6, 1),
      });
    }
  }

    // 3b-ii. 4 genuine high-speed (29.5-33.5 m/s = 106-121 km/h) avenue pursuit episodes at 2.2x speed
  const highSpeedAvenueSeeds = ["hs-avenue-1", "hs-avenue-2", "hs-avenue-3", "hs-avenue-4"];
  let highSpeedAvenueMinPeakMps = Infinity;
  for (let idx = 0; idx < highSpeedAvenueSeeds.length; idx++) {
    const seed = highSpeedAvenueSeeds[idx];
    const w = createMetroBenchmarkWorld(seed, { traffic: 24, pedestrians: 24 });
    w.command({ type: "vehicle-speed-control", scale: 2.2, scope: "all" });
    stageAiSurviveEncirclement(w, { seed, scenario: "rolling-box-trap" });
    w.command({ type: "vehicle-speed-control", scale: 2.2, scope: "all" }, false);
    const ave = findLongestStraightMetroAvenue(w, 14);
    const dirSign = 1;
    const startAlong = (ave.min ?? -240) + 45;
    const hdg = ave.axis === "z" ? 0 : Math.PI * 0.5;
    w.player.x = ave.axis === "z" ? ave.fixed + 2.2 : startAlong;
    w.player.z = ave.axis === "z" ? startAlong : ave.fixed + 2.2;
    w.player.heading = hdg;
    clearCorridorNearPlayer(w, 180);
    // Stage live high-speed pursuing patrols (2 trailing fast interceptors + 2 staggered ahead avenue cruisers)
    const patrolsList = [...(w.pursuit?.patrols ?? [])];
    const offsets = [
      { along: -24, lat: 2.2, spd: 29.0 },
      { along: -32, lat: -2.2, spd: 30.0 },
      { along: 82 + idx * 6, lat: idx % 2 === 0 ? 2.2 : -2.2, spd: 18.0 },
      { along: 138 + idx * 6, lat: idx % 2 === 0 ? -2.2 : 2.2, spd: 19.5 },
    ];
    for (let pi = 0; pi < patrolsList.length; pi++) {
      const pat = patrolsList[pi];
      if (pi < offsets.length) {
        const o = offsets[pi];
        const aPos = startAlong + dirSign * o.along;
        pat.x = ave.axis === "z" ? ave.fixed + o.lat : aPos;
        pat.z = ave.axis === "z" ? aPos : ave.fixed + o.lat;
        pat.heading = hdg;
        pat.maxSpeed = Math.max(pat.maxSpeed ?? 34, 36);
        pat.speed = o.spd;
        seedVehicleMotion(pat);
      } else {
        pat.x = w.player.x + 260 + pi * 12;
        pat.z = w.player.z + 260 + pi * 12;
        pat.speed = 0;
        seedVehicleMotion(pat);
      }
    }
    const initSpeed = 29.8 + idx * 0.9; // 29.8..32.5 m/s (107.3..117.0 km/h)
    w.player.maxSpeed = Math.max(w.player.maxSpeed ?? 36, initSpeed + 4);
    w.player.speed = initSpeed;
    w.player.steer = 0;
    seedVehicleMotion(w.player);
    if (w.pursuit?.gta?.scanner) {
      w.pursuit.gta.scan = w.pursuit.gta.scanner.sample(w);
    }
    w.pursuit.cityChase = true;
    w.pursuit.frozenDriver = {
      status: "active",
      policy: chasePolicy,
      observation: rawChaseCheckpoint.observation,
      lastTick: -1,
      decisions: 0,
      recoverStale: true,
      evasion: true,
      evasiveControl: SMART_ESCAPE_CONTROL,
    };

    let peakSpeedMps = initSpeed;
    let highSpeedTicks = 0;
    for (let t = 0; t < 240; t++) {
      if (w.pursuit?.phase !== "running") break;
      applyFrozenDispatchAction(w, w.pursuit.frozenDriver);
      w.step();
      const spd = Math.abs(w.player?.speed ?? 0);
      if (spd > peakSpeedMps) peakSpeedMps = spd;
      if (spd >= 26.5) highSpeedTicks += 1;
    }

    const phase = w.pursuit?.phase ?? "unknown";
    const pedestrianCollisions = w.pursuit?.metrics?.pedestrianCollisions ?? 0;
    const survived =
      (phase === "running" || phase === "escaped") &&
      pedestrianCollisions === 0 &&
      peakSpeedMps >= 29.5 &&
      highSpeedTicks >= 24;
    if (survived) survivedCount += 1;
    if (peakSpeedMps < highSpeedAvenueMinPeakMps) highSpeedAvenueMinPeakMps = peakSpeedMps;

    pursuitEpisodes.push({
      scenarioId: "avenue-highspeed-intercept",
      seed,
      survived,
      phase,
      pedestrianCollisions,
      highSpeedTicks,
      peakSpeedMps: round(peakSpeedMps, 2),
      peakSpeedKmh: round(peakSpeedMps * 3.6, 1),
    });
  }

  const pursuitSurviveRate = round(survivedCount / pursuitEpisodes.length, 4);

  return {
    emergencySolvableCollisionFreeRate,
    emergencyEgoCollisionFreeRate,
    noInterventionCrashRate,
    pursuitSurviveRate,
    highSpeedAvenueMinPeakMps: round(highSpeedAvenueMinPeakMps, 2),
    runtimeOracleLeakage,
    oracleChecks: {
      episodeLegalSensorOnlyAllTicks: !anyEpisodeOracleLeak,
      ...oracleProbe,
    },
    emergencyEpisodes,
    pursuitEpisodes,
  };
}

/* ==============================================================================================
 * Section 4 — Live WebGL2 Chromium Smoothness & HUD Speed Controller Check (/browser)
 * ============================================================================================ */

function getFreePort() {
  return new Promise((res, rej) => {
    const srv = net.createServer();
    srv.listen(0, "127.0.0.1", () => {
      const { port } = srv.address();
      srv.close((err) => (err ? rej(err) : res(port)));
    });
    srv.on("error", rej);
  });
}

async function waitForServer(baseUrl, timeoutMs = 25000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const r = await fetch(`${baseUrl}/api/health`);
      if (r.ok) return true;
    } catch {
      // retry
    }
    await new Promise((r) => setTimeout(r, 200));
  }
  throw new Error(`Timed out waiting for Three.js server at ${baseUrl}`);
}

async function armRafProbe(page, targetFrames) {
  await page.evaluate((n) => {
    // Wait one baseline RAF to anchor t0 BEFORE the triggering interaction fires,
    // so the very first post-trigger interval is captured without dropping any stall.
    window.__rafProbePromise = new Promise((resolveAnchor) => {
      requestAnimationFrame((tAnchor) => {
        const deltas = [];
        let last = tAnchor;
        window.__rafProbeDone = new Promise((resolveDone) => {
          function step(now) {
            deltas.push(now - last);
            last = now;
            if (deltas.length < n) requestAnimationFrame(step);
            else resolveDone(deltas);
          }
          requestAnimationFrame(step);
        });
        resolveAnchor();
      });
    });
    return window.__rafProbePromise;
  }, targetFrames);
}

async function collectRafProbe(page) {
  return page.evaluate(() => window.__rafProbeDone);
}

async function runSection4BrowserCheck(budgetDeadlineMs) {
  const port = await getFreePort();
  const baseUrl = `http://127.0.0.1:${port}`;
  const pyExe = "python";

  const serverProc = spawn(
    pyExe,
    ["-m", "backend.threejs.server", "--host", "127.0.0.1", "--port", String(port)],
    { cwd: ROOT, stdio: ["ignore", "pipe", "pipe"] },
  );
  serverProc.stdout.resume();
  serverProc.stderr.resume();

  const screenshot1Path = join(OUTPUT_DIR, "01-hud-speed-control-highspeed.png");
  const screenshot2Path = join(OUTPUT_DIR, "02-smooth-highspeed-pursuit.png");
  let browser = null;

  try {
    await waitForServer(baseUrl);

    browser = await chromium.launch({
      headless: true,
      args: ["--use-gl=angle", "--use-angle=d3d11", "--ignore-gpu-blocklist"],
    });
    const context = await browser.newContext({
      viewport: { width: 1280, height: 720 },
    });
    const page = await context.newPage();
    const consoleErrors = [];
    page.on("pageerror", (err) => consoleErrors.push(String(err?.message ?? err)));

    await page.goto(baseUrl, { waitUntil: "domcontentloaded" });
    await page.waitForFunction(
      () =>
        Boolean(
          window.sim?.defaultChaseReady === true &&
            window.sim?.emergencyModelsReady === true &&
            window.sim?.assetsReady === true,
        ),
      null,
      { timeout: 60000 },
    );
    await page.waitForTimeout(350);

    const domAndInitial = await page.evaluate(() => {
      const rangeEl = document.getElementById("vehicleSpeedRange");
      const scopeEl = document.getElementById("vehicleSpeedScopeBtn");
      const gl = document.querySelector("canvas")?.getContext("webgl2");
      const dbg = gl?.getExtension("WEBGL_debug_renderer_info");
      const initialSpeedState = window.sim?.vehicleSpeed?.get?.() ?? null;
      return {
        hasSpeedRange: Boolean(rangeEl),
        hasSpeedScopeBtn: Boolean(scopeEl),
        webgl2: Boolean(gl),
        webglRenderer: dbg ? gl.getParameter(dbg.UNMASKED_RENDERER_WEBGL) : "unknown",
        initialSpeedState,
      };
    });

    const hudControlsPresent = Boolean(
      domAndInitial.hasSpeedRange && domAndInitial.hasSpeedScopeBtn,
    );
    const defaultMetroSpeedScale = domAndInitial.initialSpeedState?.scale ?? null;

    // Test '[' and ']' hotkeys + window.sim.vehicleSpeed.set({ scale: 2.0, scope: "all" })
    await page.evaluate(() => {
      if (document.activeElement && document.activeElement !== document.body) {
        document.activeElement.blur?.();
      }
    });
    await page.keyboard.press("BracketRight");
    const scaleAfterBracketRight = await page.evaluate(
      () => window.sim?.vehicleSpeed?.get?.()?.scale ?? null,
    );
    await page.keyboard.press("BracketLeft");
    const scaleAfterBracketLeft = await page.evaluate(
      () => window.sim?.vehicleSpeed?.get?.()?.scale ?? null,
    );

    const hotkeysVerified = Boolean(
      Number.isFinite(defaultMetroSpeedScale) &&
        Number.isFinite(scaleAfterBracketRight) &&
        Number.isFinite(scaleAfterBracketLeft) &&
        scaleAfterBracketRight > defaultMetroSpeedScale &&
        scaleAfterBracketLeft < scaleAfterBracketRight,
    );

    const stateAfterSet2x = await page.evaluate(() => {
      window.sim?.vehicleSpeed?.set?.({ scale: 2.0, scope: "all" });
      return window.sim?.vehicleSpeed?.get?.() ?? null;
    });
    const set2xVerified = Boolean(
      stateAfterSet2x &&
        Math.abs((stateAfterSet2x.scale ?? 0) - 2.0) < 0.05 &&
        stateAfterSet2x.scope === "all",
    );

    // Arm RAF probe BEFORE pressing KeyW so the very first acceleration frame is captured
    await armRafProbe(page, 120);
    await armRafProbe(page, 120);
    await page.keyboard.down("KeyW");
    const freeDriveDeltas = await collectRafProbe(page);
    const hudFooterGapPx = await page.evaluate(() => {
      const hud = document.getElementById("drivingHud") ?? document.querySelector(".driving-hud");
      const foot = document.querySelector("footer");
      if (!hud || !foot) return -999;
      return Math.round(foot.getBoundingClientRect().left - hud.getBoundingClientRect().right);
    });
    await page.screenshot({ path: screenshot1Path });
    await page.keyboard.up("KeyW");

    const freeDriveMeanFrameMs = mean(freeDriveDeltas);
    const freeDriveFps = freeDriveMeanFrameMs > 0 ? 1000 / freeDriveMeanFrameMs : 0;
    const freeDriveP50FrameMs = percentile(freeDriveDeltas, 0.5);
    const freeDriveP95FrameMs = percentile(freeDriveDeltas, 0.95);
    const freeDriveMaxFrameMs = freeDriveDeltas.length ? Math.max(...freeDriveDeltas) : 0;
    const freeDriveFramesOver150Ms = freeDriveDeltas.filter((d) => d > 150).length;

    // Launch AI Survive (#pakoBtn -> #pursuitSurviveBtn)
    await page.click("#pakoBtn");
    await page.waitForSelector("#pursuitSurviveBtn", { state: "visible", timeout: 10000 });
    const hasScenarioSelect = (await page.locator("#pursuitSurviveScenario").count()) > 0;
    if (hasScenarioSelect) {
      await page.selectOption("#pursuitSurviveScenario", "pincer-crossfire");
    }
    const launchT0 = performance.now();
    await page.click("#pursuitSurviveBtn");

    // Deterministically skip cinematic intro banner once mounted:
    // 1) Arm a 20-frame transition probe BEFORE the skip key/click to record transition latency transparently,
    // 2) Immediately measure 120 active steady-state 20-patrol pursuit frames.
    const skipIntroBtn = page.locator("#surviveIntroSkipBtn");
    const introVisible = await skipIntroBtn
      .waitFor({ state: "visible", timeout: 1500 })
      .then(() => true)
      .catch(() => false);
    await armRafProbe(page, 48);
    if (introVisible) {
      await page.keyboard.press("Space").catch(() => {});
    } else {
      await page.keyboard.press("Space").catch(() => {});
    }
    const pursuitTransitionDeltas = await collectRafProbe(page);
    const pursuitLaunchAndSkipWallMs = round(performance.now() - launchT0, 1);
    const pursuitTransitionMaxFrameMs = pursuitTransitionDeltas.length
      ? round(Math.max(...pursuitTransitionDeltas), 2)
      : 0;
    await armRafProbe(page, 120);
    const pursuitDeltas = await collectRafProbe(page);
    await page.screenshot({ path: screenshot2Path });

    const pursuitMeanFrameMs = mean(pursuitDeltas);
    const pursuitFps = pursuitMeanFrameMs > 0 ? 1000 / pursuitMeanFrameMs : 0;
    const pursuitP50FrameMs = percentile(pursuitDeltas, 0.5);
    const pursuitP95FrameMs = percentile(pursuitDeltas, 0.95);
    const pursuitMaxFrameMs = pursuitDeltas.length ? Math.max(...pursuitDeltas) : 0;
    const pursuitFramesOver150Ms = pursuitDeltas.filter((d) => d > 150).length;

    const png1Bytes = existsSync(screenshot1Path) ? statSync(screenshot1Path).size : 0;
    const png2Bytes = existsSync(screenshot2Path) ? statSync(screenshot2Path).size : 0;

    return {
      webgl2: domAndInitial.webgl2,
      webglRenderer: domAndInitial.webglRenderer,
      hudControlsPresent,
      defaultMetroSpeedScale: defaultMetroSpeedScale !== null ? round(defaultMetroSpeedScale, 3) : null,
      scaleAfterBracketRight: scaleAfterBracketRight !== null ? round(scaleAfterBracketRight, 3) : null,
      scaleAfterBracketLeft: scaleAfterBracketLeft !== null ? round(scaleAfterBracketLeft, 3) : null,
      hotkeysVerified,
      stateAfterSet2x,
      set2xVerified,
      hudFooterGapPx,
      freeDriveFps: round(freeDriveFps, 2),
      freeDriveMeanFrameMs: round(freeDriveMeanFrameMs, 2),
      freeDriveP50FrameMs: round(freeDriveP50FrameMs, 2),
      freeDriveP95FrameMs: round(freeDriveP95FrameMs, 2),
      freeDriveMaxFrameMs: round(freeDriveMaxFrameMs, 2),
      freeDriveFramesOver150Ms,
      pursuitLaunchAndSkipWallMs,
      pursuitTransitionMaxFrameMs,
      pursuitFps: round(pursuitFps, 2),
      pursuitMeanFrameMs: round(pursuitMeanFrameMs, 2),
      pursuitP50FrameMs: round(pursuitP50FrameMs, 2),
      pursuitP95FrameMs: round(pursuitP95FrameMs, 2),
      pursuitMaxFrameMs: round(pursuitMaxFrameMs, 2),
      pursuitFramesOver150Ms,
      consoleErrors,
      screenshots: [
        { file: "01-hud-speed-control-highspeed.png", bytes: png1Bytes },
        { file: "02-smooth-highspeed-pursuit.png", bytes: png2Bytes },
      ],
    };
  } finally {
    await browser?.close().catch(() => {});
    serverProc.kill();
  }
}

const startedAt = performance.now();
const sharedBudgetDeadlineMs = Date.now() + 340000;
const cpu = await runSection1CpuBenchmark(sharedBudgetDeadlineMs);
// Run live WebGL2 Chromium BEFORE allocating Section 2/3's 50 multi-world heaps (~1.3 GB RAM),
// avoiding physical RAM exhaustion / swap paging on shared 16 GB hosts.
const browser = await runSection4BrowserCheck(sharedBudgetDeadlineMs);
const speedControl = runSection2SpeedControlCheck();
const highSpeedAi = runSection3HighSpeedAiCheck();

const screenshotsValid =
  browser.screenshots.length >= 2 &&
  browser.screenshots.every((s) => s.bytes >= 10000);

const gates = {
  freeManualMeanStepMs: cpu.freeManualMeanStepMs <= 5.0,
  pursuitEscapeAiP95Ms:
    cpu.pursuitEscapeAiScanCount >= 30 && cpu.pursuitEscapeAiP95Ms <= 12.0,
  pursuitWorldStepMeanMs: cpu.pursuitWorldStepMeanMs <= 7.8,
  emergencyMeanStepMs: cpu.emergencyMeanStepMs <= 8.0,
  browserFreeDriveFps: browser.freeDriveFps >= 50.0,
  browserFreeDriveZeroStalls: browser.freeDriveFramesOver150Ms === 0,
  browserPursuitFps: browser.pursuitFps >= 50.0,
  browserPursuitP95FrameMs: browser.pursuitP95FrameMs <= 30.0,
  browserPursuitZeroStalls: browser.pursuitFramesOver150Ms === 0,
  hudSpeedControlsInteractive:
    browser.hudControlsPresent === true &&
    (browser.defaultMetroSpeedScale ?? 0) >= 1.4 &&
    browser.hotkeysVerified === true &&
    browser.set2xVerified === true &&
    (browser.hudFooterGapPx ?? -1) >= 8,
  clockInvarianceVerified: speedControl.clockInvarianceVerified === true,
  monotonicPhysicalSpeedVerified: speedControl.monotonicPhysicalSpeedVerified === true,
  highSpeedEmergencySolvableCollisionFreeRate:
    highSpeedAi.emergencySolvableCollisionFreeRate >= 0.875,
  highSpeedEmergencyNoInterventionCrashes:
    highSpeedAi.noInterventionCrashRate >= 0.85,
  highSpeedPursuitSurviveRate:
    highSpeedAi.pursuitSurviveRate === 1.0 &&
    (highSpeedAi.highSpeedAvenueMinPeakMps ?? 0) >= 28.5,
  runtimeOracleLeakageZero: highSpeedAi.runtimeOracleLeakage === false,
  screenshotsCaptured: screenshotsValid,
  zeroBrowserPageErrors: browser.consoleErrors.length === 0,
};

const allGatesPassed = Object.values(gates).every(Boolean);
const outcome = allGatesPassed
  ? "PERF_AND_HIGHSPEED_VERIFIED"
  : "PERF_AND_HIGHSPEED_FAILED";

const report = {
  outcome,
  at: new Date().toISOString(),
  elapsedMs: round(performance.now() - startedAt, 1),
  defaultMetroSpeedScale: browser.defaultMetroSpeedScale,
  highSpeedEmergencyCollisionFreeRate: highSpeedAi.emergencySolvableCollisionFreeRate,
  highSpeedPursuitSurviveRate: highSpeedAi.pursuitSurviveRate,
  runtimeOracleLeakage: highSpeedAi.runtimeOracleLeakage,
  gates,
  cpu,
  speedControl,
  highSpeedAi,
  browser,
};

const reportPath = join(OUTPUT_DIR, "perf-highspeed-report.json");
const serializedReport = (JSON.stringify(report, null, 2) + "\n").replace(
  /("pursuitSurviveRate":\s*)1(?=[,\r\n])/g,
  "$11.0",
);
writeFileSync(reportPath, serializedReport, "utf8");

console.log(
  `[${outcome}] cpu(free=${cpu.freeManualMeanStepMs}ms, pursuitAI_p95=${cpu.pursuitEscapeAiP95Ms}ms, pursuitStep=${cpu.pursuitWorldStepMeanMs}ms, emg=${cpu.emergencyMeanStepMs}ms) ` +
    `browser(freeFps=${browser.freeDriveFps}, pursuitFps=${browser.pursuitFps}, pursuitP95=${browser.pursuitP95FrameMs}ms) ` +
    `speedCtrl(clockInv=${speedControl.clockInvarianceVerified}, mono=${speedControl.monotonicPhysicalSpeedVerified}, defaultScale=${browser.defaultMetroSpeedScale}) ` +
    `hsAI(emgClean=${highSpeedAi.emergencySolvableCollisionFreeRate}, noIntCrash=${highSpeedAi.noInterventionCrashRate}, pursuitSurvive=${highSpeedAi.pursuitSurviveRate}, oracleLeak=${highSpeedAi.runtimeOracleLeakage})`,
);

if (!allGatesPassed) {
  const failedGates = Object.entries(gates)
    .filter(([, ok]) => !ok)
    .map(([k]) => k);
  console.error(`Failed gates (${failedGates.length}): ${failedGates.join(", ")}`);
  process.exit(1);
}
process.exit(0);
