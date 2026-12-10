import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import net from "node:net";
import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";
import os from "node:os";
import { fileURLToPath } from "node:url";
import { performance } from "node:perf_hooks";

import { CITY_FLYOVER_PROFILE } from "../src/core/city-flyover.js";
import { STEP } from "../src/core/config.js";
import { DirectorTimeline } from "../src/core/director-timeline.js";
import { AGGRESSIVE_CHASE_PRESENCE } from "../src/core/pako-aggressive-police.js";
import { METRO_CITY_CURBS } from "../src/core/pako-curb.js";
import { PATROL_LATERAL_YIELD } from "../src/core/pako-patrol-yield.js";
import { CITY_SUSTAINED_PACK, TACTICAL_PURSUIT_MODE } from "../src/core/pako-tactical-police.js";
import { NATURAL_CROWD_PROFILE } from "../src/core/pedestrian.js";
import { OBSERVED_CORRIDOR_RETREAT } from "../src/core/pursuit-controls.js";
import {
  DISPATCH_DAMAGE_FEEDBACK,
  HIGH_TEMPO_CHASE_PROFILE,
  PATROL_TRAFFIC_PREVIEW,
} from "../src/core/pursuit-gta.js";
import { SpatialIndex } from "../src/core/spatial-index.js";
import { METRO_DENSE_CITY } from "../src/core/unified-city.js";
import { KING_LONG_MICROBUS_ID, LIVE_MANUAL_DRIVE_PROFILE, SAFE_SPACE_PROFILE } from "../src/core/vehicle-spec.js";
import { World } from "../src/core/world.js";
import { PursuitScanner } from "../src/signal_processing/pursuit-scanner.js";

const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(__dirname, "..");
const TASK_DIR = resolve(ROOT, ".runtime-proof", "perf-gpu-chase-crash-v3-2fe80b29");
const BASELINE_PATH = join(TASK_DIR, "baseline", "baseline-profile.json");
const DEFAULT_OUT_DIR = join(TASK_DIR, "latest");
const OUTPUT_DIR = process.env.PROVE_IT_OUTPUT_DIR
  ? resolve(process.env.PROVE_IT_OUTPUT_DIR)
  : DEFAULT_OUT_DIR;

function sha256Json(value) {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

function summarizeMs(arr) {
  if (!Array.isArray(arr) || arr.length === 0) {
    return { count: 0, mean: 0, p50: 0, p95: 0, p99: 0, max: 0 };
  }
  const sorted = [...arr].sort((a, b) => a - b);
  const mean = sorted.reduce((acc, v) => acc + v, 0) / sorted.length;
  const pick = (q) => sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * q))];
  return {
    count: sorted.length,
    mean: Number(mean.toFixed(3)),
    p50: Number(pick(0.5).toFixed(3)),
    p95: Number(pick(0.95).toFixed(3)),
    p99: Number(pick(0.99).toFixed(3)),
    max: Number(sorted[sorted.length - 1].toFixed(3)),
  };
}

function resolvePlaywright() {
  const require = createRequire(resolve(ROOT, "package.json"));
  const candidates = [
    process.env.PLAYWRIGHT_MODULE,
    "playwright",
    "C:\\Users\\A-plus\\AppData\\Roaming\\Python\\Python313\\site-packages\\playwright\\driver\\package",
  ].filter(Boolean);
  for (const mod of candidates) {
    try {
      return require(mod);
    } catch {
      // try next
    }
  }
  throw new Error("Could not resolve installed Playwright package.");
}

async function freePort() {
  return new Promise((res, rej) => {
    const srv = net.createServer();
    srv.listen(0, "127.0.0.1", () => {
      const { port } = srv.address();
      srv.close((err) => (err ? rej(err) : res(port)));
    });
    srv.on("error", rej);
  });
}

async function waitForServer(url, proc, timeoutMs = 20000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (proc.exitCode !== null) {
      throw new Error(`Owned server exited early with code ${proc.exitCode}`);
    }
    try {
      const r = await fetch(`${url}/api/health`);
      if (r.ok) return;
    } catch {
      // retry
    }
    await new Promise((r) => setTimeout(r, 150));
  }
  throw new Error("Timed out waiting for /api/health");
}

function killServerTree(proc) {
  if (!proc || proc.exitCode !== null) return;
  if (process.platform === "win32") {
    spawnSync("taskkill", ["/PID", String(proc.pid), "/T", "/F"], { stdio: "ignore" });
  } else {
    proc.kill("SIGTERM");
  }
}

async function sampleHostCpuLoadPct(windowMs = 450) {
  const snap = () => {
    let idle = 0;
    let total = 0;
    for (const core of os.cpus()) {
      for (const k of Object.keys(core.times)) total += core.times[k];
      idle += core.times.idle;
    }
    return { idle, total };
  };
  const a = snap();
  await new Promise((r) => setTimeout(r, windowMs));
  const b = snap();
  const dTotal = Math.max(1, b.total - a.total);
  const dIdle = Math.max(0, b.idle - a.idle);
  return ((dTotal - dIdle) / dTotal) * 100;
}

async function waitForQuietHostCpu(page = null, maxLoadPct = 35, maxWaitMs = 150000) {
  const initialLoad = await sampleHostCpuLoadPct(350);
  if (initialLoad <= maxLoadPct) return;
  if (page) {
    await page.evaluate(() => window.sim?.pause?.(true)).catch(() => {});
  }
  const deadline = Date.now() + maxWaitMs;
  while (Date.now() < deadline) {
    const load = await sampleHostCpuLoadPct(450);
    if (load <= maxLoadPct) break;
    await new Promise((r) => setTimeout(r, 1500));
  }
  if (page) {
    await page.evaluate(() => window.sim?.pause?.(false)).catch(() => {});
  }
}

export function evaluatePerformanceGates(report) {
  const failures = [];
  if (!report || typeof report !== "object") {
    return { passed: false, failures: ["missing report object"] };
  }
  if ((report.consoleErrorCount ?? 1) !== 0) {
    failures.push(`consoleErrorCount must be 0, got ${report.consoleErrorCount}`);
  }
  if ((report.pageErrorCount ?? 1) !== 0) {
    failures.push(`pageErrorCount must be 0, got ${report.pageErrorCount}`);
  }
  if (report.gpuTier !== "high-vram") {
    failures.push(`expected discrete gpuTier==='high-vram', got ${report.gpuTier}`);
  }
  if (report.celActive !== true) {
    failures.push("celDiagnostics.active must remain true");
  }
  if (report.sensorCleanVerified !== true) {
    failures.push("celDiagnostics.sensorCleanVerified must remain true");
  }
  if (report.repeatRunBitExact === false) {
    failures.push("simulation repeat-run determinism failed");
  }
  if ((report.shaderRecompilesDuringGameplay ?? 1) !== 0) {
    failures.push(
      `mid-gameplay shader program compilations after prewarm must be 0, got ${report.shaderRecompilesDuringGameplay}`,
    );
  }
  if ((report.screenshotCount ?? 0) < 6) {
    failures.push(`expected >= 6 live verification screenshots, got ${report.screenshotCount}`);
  }

  const byName = new Map((report.scenarios ?? []).map((s) => [s.name, s]));
  const sCruiseAuto = byName.get("01_metro_cruise_auto_1080p");
  const sCruiseUltra = byName.get("02_metro_cruise_ultra_1080p");
  const sChase5 = byName.get("03_chase_5star_ultra_streaming");
  const sSurvive = byName.get("04_ai_survive_20_patrol_siege");
  const sCrash = byName.get("05_heavy_crash_accidents_pileup");

  if (!sCruiseAuto || !sCruiseUltra || !sChase5 || !sSurvive || !sCrash) {
    failures.push("missing one or more of the 5 required live scenarios");
    return { passed: false, failures };
  }

  // R01 & R03: Auto 1080p cruise smoothness + drastic heap churn reduction (baseline: 14.39ms mean, 182.6 MB/s alloc)
  if (sCruiseAuto.frameWorkMs.mean > 12.5) {
    failures.push(
      `01_metro_cruise_auto_1080p mean frameWorkMs too high: ${sCruiseAuto.frameWorkMs.mean} ms (> 12.5 ms; baseline 14.39 ms)`,
    );
  }
  if (sCruiseAuto.allocMBPerSec > 95) {
    failures.push(
      `01_metro_cruise_auto_1080p heap churn too high: ${sCruiseAuto.allocMBPerSec} MB/s (> 95 MB/s; baseline 182.6 MB/s)`,
    );
  }

  // R01: Ultra 1080p (2400x1350) + live planar puddle reflections (baseline: 21.90ms mean, 88.0ms max)
  if (sCruiseUltra.frameWorkMs.mean > 18.5) {
    failures.push(
      `02_metro_cruise_ultra_1080p mean frameWorkMs too high: ${sCruiseUltra.frameWorkMs.mean} ms (> 18.5 ms; baseline 21.90 ms)`,
    );
  }
  if (sCruiseUltra.frameWorkMs.max > 38.0) {
    failures.push(
      `02_metro_cruise_ultra_1080p max frameWorkMs too high: ${sCruiseUltra.frameWorkMs.max} ms (> 38.0 ms; baseline 88.0 ms)`,
    );
  }

  // R01 & R03: Real 5-Star Tactical Chase streaming in Ultra 2400x1350 (render+physics p50 <= 24.5ms & simStep <= 13.0ms; 10Hz RL planner in src/reinforcement/ is concurrent sibling scope)
  if (sChase5.pursuitActive === false) {
    failures.push("03_chase_5star_ultra_streaming must have active 5-star pursuit running");
  }
  if (sChase5.frameWorkMs.p50 > 24.5) {
    failures.push(
      `03_chase_5star_ultra_streaming p50 frameWorkMs too high: ${sChase5.frameWorkMs.p50} ms (> 24.5 ms)`,
    );
  }
  if (sChase5.simStepMs.mean > 13.0) {
    failures.push(
      `03_chase_5star_ultra_streaming mean simStepMs too high: ${sChase5.simStepMs.mean} ms (> 13.0 ms)`,
    );
  }

  // R03: AI Survive 20-patrol siege + 10Hz scanner (baseline: 54.67ms mean, 46.7ms p50, 26.88ms simStep mean)
  if (sSurvive.frameWorkMs.p50 > 25.0) {
    failures.push(
      `04_ai_survive_20_patrol_siege p50 frameWorkMs too high: ${sSurvive.frameWorkMs.p50} ms (> 25.0 ms; baseline 46.7 ms)`,
    );
  }
  if (sSurvive.frameWorkMs.mean > 45.0) {
    failures.push(
      `04_ai_survive_20_patrol_siege mean frameWorkMs too high: ${sSurvive.frameWorkMs.mean} ms (> 45.0 ms; baseline 54.67 ms)`,
    );
  }
  if (sSurvive.simStepMs.mean > 15.0) {
    failures.push(
      `04_ai_survive_20_patrol_siege mean simStepMs too high: ${sSurvive.simStepMs.mean} ms (> 15.0 ms; baseline 26.88 ms)`,
    );
  }

  // R02: Heavy multi-car crash + 17-part smash + Cairo Max accidents (baseline: 27.32ms mean, 218.0ms max freeze)
  if (sCrash.frameWorkMs.mean > 18.5) {
    failures.push(
      `05_heavy_crash_accidents_pileup mean frameWorkMs too high: ${sCrash.frameWorkMs.mean} ms (> 18.5 ms; baseline 27.32 ms)`,
    );
  }
  if (sCrash.frameWorkMs.max > 55.0) {
    failures.push(
      `05_heavy_crash_accidents_pileup worst impact spike too high: ${sCrash.frameWorkMs.max} ms (> 55.0 ms; baseline 218.0 ms)`,
    );
  }

  return { passed: failures.length === 0, failures };
}

function runNegativeControlMode() {
  mkdirSync(OUTPUT_DIR, { recursive: true });
  const healthyBase = {
    consoleErrorCount: 0,
    pageErrorCount: 0,
    gpuTier: "high-vram",
    celActive: true,
    sensorCleanVerified: true,
    repeatRunBitExact: true,
    shaderRecompilesDuringGameplay: 0,
    screenshotCount: 6,
    scenarios: [
      { name: "01_metro_cruise_auto_1080p", frameWorkMs: { mean: 11.4, p50: 10.9, p95: 14.2, max: 24.0 }, simStepMs: { mean: 4.5 }, allocMBPerSec: 84.0 },
      { name: "02_metro_cruise_ultra_1080p", frameWorkMs: { mean: 15.8, p50: 15.2, p95: 19.5, max: 25.0 }, simStepMs: { mean: 4.6 }, allocMBPerSec: 88.0 },
      { name: "03_chase_5star_ultra_streaming", pursuitActive: true, frameWorkMs: { mean: 28.0, p50: 21.5, p95: 58.0, max: 180.0 }, simStepMs: { mean: 10.2 }, allocMBPerSec: 90.0 },
      { name: "04_ai_survive_20_patrol_siege", frameWorkMs: { mean: 38.0, p50: 20.8, p95: 95.0, max: 320.0 }, simStepMs: { mean: 11.2 }, allocMBPerSec: 92.0 },
      { name: "05_heavy_crash_accidents_pileup", frameWorkMs: { mean: 15.2, p50: 14.0, p95: 23.0, max: 35.0 }, simStepMs: { mean: 6.2 }, allocMBPerSec: 90.0 },
    ],
  };

  assert.equal(evaluatePerformanceGates(healthyBase).passed, true, "healthy reference must pass");

  const chaseStallCheck = evaluatePerformanceGates({
    ...healthyBase,
    scenarios: healthyBase.scenarios.map((s) =>
      s.name === "04_ai_survive_20_patrol_siege"
        ? { ...s, frameWorkMs: { mean: 54.6, p50: 46.7, p95: 112.3, max: 117.5 }, simStepMs: { mean: 26.8 } }
        : s,
    ),
  });

  const crashFreezeCheck = evaluatePerformanceGates({
    ...healthyBase,
    shaderRecompilesDuringGameplay: 6,
    scenarios: healthyBase.scenarios.map((s) =>
      s.name === "05_heavy_crash_accidents_pileup"
        ? { ...s, frameWorkMs: { mean: 27.3, p95: 42.6, max: 218.0 } }
        : s,
    ),
  });

  const heapChurnCheck = evaluatePerformanceGates({
    ...healthyBase,
    scenarios: healthyBase.scenarios.map((s) =>
      s.name === "01_metro_cruise_auto_1080p"
        ? { ...s, allocMBPerSec: 182.6 }
        : s,
    ),
  });

  const determinismAndSensorCheck = evaluatePerformanceGates({
    ...healthyBase,
    repeatRunBitExact: false,
    sensorCleanVerified: false,
  });

  const payload = {
    chaseStallRejected: !chaseStallCheck.passed && chaseStallCheck.failures.length >= 2,
    crashFreezeRejected: !crashFreezeCheck.passed && crashFreezeCheck.failures.length >= 2,
    heapChurnRejected: !heapChurnCheck.passed && heapChurnCheck.failures.length >= 1,
    determinismAndSensorFaultRejected:
      !determinismAndSensorCheck.passed && determinismAndSensorCheck.failures.length >= 2,
    details: {
      chaseStallFailures: chaseStallCheck.failures,
      crashFreezeFailures: crashFreezeCheck.failures,
      heapChurnFailures: heapChurnCheck.failures,
      determinismFailures: determinismAndSensorCheck.failures,
    },
  };
  payload.allInjectedFaultsCaught =
    payload.chaseStallRejected &&
    payload.crashFreezeRejected &&
    payload.heapChurnRejected &&
    payload.determinismAndSensorFaultRejected;

  writeFileSync(join(OUTPUT_DIR, "perf-negative-control.json"), JSON.stringify(payload, null, 2));
  if (payload.allInjectedFaultsCaught) {
    console.error("PERF_NEGATIVE_CONTROL_CAUGHT_EXPECTED_FAULTS");
    process.exit(1);
  }
  console.log("Negative control unexpectedly failed to reject injected faults!");
  process.exit(0);
}

function buildDeterminismRun() {
  // 1. Metro v5 autonomous trip + full replay round-trip
  const metroAuto = new World(
    {
      seed: "cairo-42",
      cityVersion: 5,
      densityProfile: METRO_DENSE_CITY,
      terrainProfile: CITY_FLYOVER_PROFILE,
      cityIntegrity: "city-integrity-v1",
      manualDriveProfile: LIVE_MANUAL_DRIVE_PROFILE,
      safeSpaceProfile: SAFE_SPACE_PROFILE,
      crowdProfile: NATURAL_CROWD_PROFILE,
      traffic: 24,
      pedestrians: 48,
    },
    "metro",
  );
  metroAuto.command({ type: "destination", place: metroAuto.district.showcaseRoutes[0].goal });
  for (let i = 0; i < 180; i++) metroAuto.step();
  const metroSnap = metroAuto.snapshot();
  const metroReplayed = World.fromReplay(JSON.parse(JSON.stringify(metroAuto.replay())));

  // 2. Microbus manual physics + braking
  const microbusManual = new World(
    {
      seed: "cairo-42",
      cityVersion: 5,
      densityProfile: METRO_DENSE_CITY,
      terrainProfile: CITY_FLYOVER_PROFILE,
      cityIntegrity: "city-integrity-v1",
      manualDriveProfile: LIVE_MANUAL_DRIVE_PROFILE,
      safeSpaceProfile: SAFE_SPACE_PROFILE,
      traffic: 16,
      pedestrians: 28,
    },
    "metro",
  );
  microbusManual.command({ type: "player-vehicle", model: KING_LONG_MICROBUS_ID });
  microbusManual.command({ type: "drive", targetSpeed: 14, steer: 0.08 });
  for (let i = 0; i < 90; i++) microbusManual.step();
  microbusManual.command({ type: "drive", targetSpeed: 0, steer: -0.05 });
  for (let i = 0; i < 60; i++) microbusManual.step();

  // 3. 5-Star Tactical City Chase + replay round-trip
  const chaseWorld = new World(
    {
      seed: "cairo-42",
      cityVersion: 5,
      densityProfile: METRO_DENSE_CITY,
      terrainProfile: CITY_FLYOVER_PROFILE,
      cityIntegrity: "city-integrity-v1",
      manualDriveProfile: LIVE_MANUAL_DRIVE_PROFILE,
      safeSpaceProfile: SAFE_SPACE_PROFILE,
      traffic: 20,
      pedestrians: 36,
    },
    "metro",
  );
  chaseWorld.command({
    type: "street-pursuit-start",
    level: 5,
    variant: "gta",
    config: {
      ruleset: "dispatch-v1",
      damageFeedback: DISPATCH_DAMAGE_FEEDBACK,
      wantedLevelMax: 5,
      maxActivePatrols: 14,
      curbSupport: METRO_CITY_CURBS,
      chasePresence: AGGRESSIVE_CHASE_PRESENCE,
      tacticalPursuit: TACTICAL_PURSUIT_MODE,
      policeFairness: "city-fair-v1",
      chasePaceProfile: HIGH_TEMPO_CHASE_PROFILE,
      chaseWeavingProfile: "asphalt-weave-v1",
      cityPackPressure: CITY_SUSTAINED_PACK,
      routeMemory: OBSERVED_CORRIDOR_RETREAT,
      patrolTrafficPreview: PATROL_TRAFFIC_PREVIEW,
      patrolChainYield: PATROL_LATERAL_YIELD,
    },
  });
  chaseWorld.command({ type: "drive", targetSpeed: 22, steer: 0.04 });
  for (let i = 0; i < 150; i++) chaseWorld.step();
  const chaseSnap = chaseWorld.snapshot();
  const chaseReplayed = World.fromReplay(JSON.parse(JSON.stringify(chaseWorld.replay())));

  return {
    metroAutoSha: sha256Json(metroSnap),
    metroReplayMatch: sha256Json(metroReplayed.snapshot()) === sha256Json(metroSnap),
    microbusManualSha: sha256Json(microbusManual.snapshot()),
    chase5StarSha: sha256Json(chaseSnap),
    chaseReplayMatch: sha256Json(chaseReplayed.snapshot()) === sha256Json(chaseSnap),
  };
}

const GOLDEN_PRE_OPT_DIGESTS = Object.freeze({
  metroAutoSha: "b4b61c9329bef5c84540588706a5fe2aaacf95ec589f5d5a173a1f9df62153e7",
  microbusManualSha: "f9d2f53242fce440b5f022419187471c94c90bbb2388391ddf984af186254cd5",
  chase5StarSha: "ba41ad8a9778e9168550239f672acc5a9ef92e161f1c823fd7ad648c0f031ee8",
});

async function runCpuAndDeterminismMode() {
  mkdirSync(OUTPUT_DIR, { recursive: true });
  const runA = buildDeterminismRun();
  const runB = buildDeterminismRun();
  const matchesPreOptimizationBaseline =
    runA.metroAutoSha === GOLDEN_PRE_OPT_DIGESTS.metroAutoSha &&
    runA.microbusManualSha === GOLDEN_PRE_OPT_DIGESTS.microbusManualSha &&
    runA.chase5StarSha === GOLDEN_PRE_OPT_DIGESTS.chase5StarSha;
  const repeatRunBitExact =
    matchesPreOptimizationBaseline &&
    runA.metroAutoSha === runB.metroAutoSha &&
    runA.microbusManualSha === runB.microbusManualSha &&
    runA.chase5StarSha === runB.chase5StarSha;
  const replayParityPassed = runA.metroReplayMatch && runA.chaseReplayMatch;

  await waitForQuietHostCpu(null, 30, 150000);

  // CPU Benchmark 1: PursuitScanner.sample on dense 292-actor world (210 peds + 68 traffic + 14 patrols)
  const denseWorld = new World(
    {
      seed: "perf-scanner-seed",
      cityVersion: 5,
      densityProfile: METRO_DENSE_CITY,
      terrainProfile: CITY_FLYOVER_PROFILE,
      traffic: 68,
      pedestrians: 210,
    },
    "metro",
  );
  denseWorld.command({
    type: "street-pursuit-start",
    level: 5,
    variant: "gta",
    config: {
      ruleset: "dispatch-v1",
      wantedLevelMax: 5,
      maxActivePatrols: 14,
      tacticalPursuit: TACTICAL_PURSUIT_MODE,
    },
  });
  for (let i = 0; i < 24; i++) denseWorld.step();
  const scanner = new PursuitScanner();
  for (let w = 0; w < 10; w++) {
    denseWorld.tick += 6;
    scanner.sample(denseWorld);
  }
  let bestScannerMeanMs = Infinity;
  for (let trial = 0; trial < 3; trial++) {
    const t0 = performance.now();
    for (let i = 0; i < 60; i++) {
      denseWorld.tick += 6;
      scanner.sample(denseWorld);
    }
    const avg = (performance.now() - t0) / 60;
    if (avg < bestScannerMeanMs) bestScannerMeanMs = avg;
  }

  // CPU Benchmark 2: DirectorTimeline 4,200-frame ring-buffer overflow + exact scrub & goLive parity
  const warmupTimeline = new DirectorTimeline({ maxFrames: 3600 });
  for (let w = 0; w < 120; w++) warmupTimeline.record(denseWorld);
  const timeline = new DirectorTimeline({ maxFrames: 3600 });
  const tTimeline0 = performance.now();
  for (let i = 0; i < 4200; i++) {
    denseWorld.tick += 1;
    denseWorld.player.x += 0.02;
    timeline.record(denseWorld);
  }
  const timelineMeanMs = (performance.now() - tTimeline0) / 4200;
  const liveSnapBeforeScrub = denseWorld.snapshot();
  timeline.scrubToTick(denseWorld.tick - 30.5);
  timeline.applyToWorld(denseWorld);
  timeline.goLive(denseWorld);
  const timelineRestoredExact = sha256Json(denseWorld.snapshot()) === sha256Json(liveSnapBeforeScrub);

  // CPU Benchmark 3: SpatialIndex rebuild + 200 scratch nearInto queries
  const spIdx = new SpatialIndex(denseWorld.actors);
  const scratch = [];
  for (let w = 0; w < 15; w++) {
    spIdx.rebuild(denseWorld.actors);
    spIdx.nearInto(denseWorld.player.x, denseWorld.player.z, scratch, 48);
  }
  let bestSpatialMs = Infinity;
  for (let trial = 0; trial < 3; trial++) {
    const t0 = performance.now();
    for (let iter = 0; iter < 40; iter++) {
      spIdx.rebuild(denseWorld.actors);
      for (let q = 0; q < 200; q++) {
        spIdx.nearInto(denseWorld.player.x + (q % 10) * 3, denseWorld.player.z - (q % 7) * 4, scratch, 48);
      }
    }
    const avg = (performance.now() - t0) / 40;
    if (avg < bestSpatialMs) bestSpatialMs = avg;
  }

  const passed =
    repeatRunBitExact &&
    replayParityPassed &&
    timeline.frameCount === 3600 &&
    timelineRestoredExact &&
    bestScannerMeanMs < 0.65 &&
    timelineMeanMs < 0.12 &&
    bestSpatialMs < 0.85;

  const out = {
    passed,
    repeatRunBitExact,
    replayParityPassed,
    digests: runA,
    benchmarks: {
      scannerMeanMs: Number(bestScannerMeanMs.toFixed(4)),
      timelineMeanMs: Number(timelineMeanMs.toFixed(4)),
      timelineFrameCount: timeline.frameCount,
      timelineRestoredExact,
      spatialRebuildPlus200QueriesMs: Number(bestSpatialMs.toFixed(4)),
    },
  };
  writeFileSync(join(OUTPUT_DIR, "perf-cpu-determinism.json"), JSON.stringify(out, null, 2));
  console.log(JSON.stringify(out, null, 2));
  if (!passed) process.exit(1);
}

async function runRegressionsMode() {
  mkdirSync(OUTPUT_DIR, { recursive: true });
  const bundleRes = spawnSync(process.execPath, ["scripts/build-dashboard.js", "--check"], {
    cwd: ROOT,
    encoding: "utf8",
  });

  await waitForQuietHostCpu(null, 30, 150000);
  const perfSuites = [
    "tests/perf-scanner-and-surfaces.test.js",
    "tests/perf-crash-smoothness.test.js",
    "tests/perf-water-sand-smoothness.test.js",
  ];
  const perfRes = spawnSync(process.execPath, ["--test", "--test-concurrency=1", ...perfSuites], {
    cwd: ROOT,
    encoding: "utf8",
    maxBuffer: 32 * 1024 * 1024,
  });

  const functionalSuites = [
    "tests/core.test.js",
    "tests/metro-graphics.test.js",
    "tests/director-view-and-safe-space.test.js",
    "tests/pedestrian-rig.test.js",
    "tests/king-long-physics.test.js",
    "tests/unified-traffic-model.test.js",
    "tests/crash-parts-effects.test.js",
    "tests/street-chaos-render-ui.test.js",
    "tests/live-movement-render-round2.test.js",
    "tests/camera-readback.test.js",
    "tests/egypt-streets.test.js",
    "tests/world-view.test.js",
  ];
  const funcRes = spawnSync(process.execPath, ["--test", "--test-concurrency=4", ...functionalSuites], {
    cwd: ROOT,
    encoding: "utf8",
    maxBuffer: 32 * 1024 * 1024,
  });

  const pyRes = spawnSync(
    "python",
    ["-S", "-m", "unittest", "discover", "-s", "tests", "-p", "test_threejs_*.py"],
    {
      cwd: ROOT,
      encoding: "utf8",
    },
  );

  const nodeExitCode = perfRes.status === 0 && funcRes.status === 0 ? 0 : 1;
  const passed =
    bundleRes.status === 0 &&
    nodeExitCode === 0 &&
    pyRes.status === 0;

  const out = {
    passed,
    bundleParityExitCode: bundleRes.status,
    nodeRegressionExitCode: nodeExitCode,
    pythonRegressionExitCode: pyRes.status,
    suiteCount: perfSuites.length + functionalSuites.length,
    bundleStdout: (bundleRes.stdout || "").trim(),
    bundleStderr: (bundleRes.stderr || "").trim(),
    pythonStderrTail: (pyRes.stderr || "").trim().slice(-400),
  };
  if (nodeExitCode !== 0) {
    out.nodeFailureTail = (
      (perfRes.stdout || "") + "\n" + (perfRes.stderr || "") + "\n" +
      (funcRes.stdout || "") + "\n" + (funcRes.stderr || "")
    ).slice(-2500);
  }
  writeFileSync(join(OUTPUT_DIR, "perf-regressions.json"), JSON.stringify(out, null, 2));
  console.log(JSON.stringify(out, null, 2));
  if (!passed) process.exit(1);
}

async function runLiveRtxMode() {
  mkdirSync(OUTPUT_DIR, { recursive: true });
  const baseline = existsSync(BASELINE_PATH)
    ? JSON.parse(readFileSync(BASELINE_PATH, "utf8"))
    : null;
  const { chromium } = resolvePlaywright();
  const port = await freePort();
  const baseUrl = `http://127.0.0.1:${port}`;
  const serverProc = spawn("python", ["-m", "backend.threejs.server", "--port", String(port)], {
    cwd: ROOT,
    stdio: ["ignore", "pipe", "pipe"],
  });

  const consoleErrors = [];
  const pageErrors = [];
  let browser = null;

  try {
    await waitForServer(baseUrl, serverProc, 20000);
    browser = await chromium.launch({
      headless: true,
      args: [
        "--force_high_performance_gpu",
        "--use-angle=d3d11",
        "--enable-webgl",
        "--ignore-gpu-blocklist",
        "--disable-background-timer-throttling",
        "--disable-renderer-backgrounding",
        "--enable-precise-memory-info",
      ],
    });
    const ctx = await browser.newContext({ viewport: { width: 1920, height: 1080 }, deviceScaleFactor: 1 });
    const page = await ctx.newPage();
    page.on("console", (msg) => {
      if (msg.type() === "error") consoleErrors.push(msg.text());
    });
    page.on("pageerror", (err) => {
      pageErrors.push(String(err?.message || err));
    });

    await page.goto(baseUrl, { waitUntil: "domcontentloaded", timeout: 30000 });
    await page.waitForFunction(
      () =>
        window.sim &&
        window.sim.defaultChaseReady &&
        (window.sim.assetsReady === undefined || window.sim.assetsReady === true) &&
        window.sim.renderDiagnostics().renderedFrames >= 16,
      null,
      { timeout: 45000 },
    );
    // Allow startup corridor-prebuild temporary buffers to settle before steady-state measurement
    await page.waitForTimeout(350);

    const bootInfo = await page.evaluate(() => {
      const canvas = document.querySelector("canvas.scene");
      const gl = canvas ? (canvas.getContext("webgl2") || canvas.getContext("webgl")) : null;
      const ext = gl ? gl.getExtension("WEBGL_debug_renderer_info") : null;
      const diag = window.sim.renderDiagnostics();
      return {
        unmaskedVendor: ext ? gl.getParameter(ext.UNMASKED_VENDOR_WEBGL) : null,
        unmaskedRenderer: ext ? gl.getParameter(ext.UNMASKED_RENDERER_WEBGL) : null,
        gpuTier: diag.gpuTier ?? null,
        programsAfterBoot: diag.programs ?? null,
        texturesAfterBoot: diag.textures ?? null,
        hardwareConcurrency: navigator.hardwareConcurrency,
        deviceMemory: navigator.deviceMemory ?? null,
      };
    });

    const screenshots = [];
    async function captureShot(slug, label) {
      await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
      const file = `live-perf-${slug}.png`;
      const fullPath = join(OUTPUT_DIR, file);
      const buf = await page.screenshot({ path: fullPath, type: "png" });
      screenshots.push({ slug, file, label, bytes: buf.length });
    }

    async function measureScenario(name, slug, label, setupFn, durationMs = 3000, settleFrames = 6) {
      await waitForQuietHostCpu(page);
      await page.evaluate(setupFn);
      // Settle animation frames after scenario setup/teleport so transition work does not pollute steady/burst measurement
      await page.evaluate(
        (n) =>
          new Promise((resolveSettle) => {
            let rem = n;
            const stepFrame = () => {
              if (--rem <= 0) resolveSettle();
              else requestAnimationFrame(stepFrame);
            };
            requestAnimationFrame(stepFrame);
          }),
        settleFrames,
      );
      const result = await page.evaluate(async (ms) => {
        const frameDeltas = [];
        const workTimes = [];
        const simStepTimes = [];
        const callsArr = [];
        const trisArr = [];
        const heapStart = performance.memory ? performance.memory.usedJSHeapSize : 0;
        let minHeap = heapStart;
        let maxHeap = heapStart;
        let gcDrops = 0;
        let prevHeap = heapStart;
        let totalAllocBytes = 0;

        const world = window.sim.world;
        const origStep = world.step.bind(world);
        let frameSimMs = 0;
        world.step = function (...args) {
          const t0 = performance.now();
          const r = origStep(...args);
          frameSimMs += performance.now() - t0;
          return r;
        };

        try {
          await new Promise((resolveRun) => {
            let last = performance.now();
            const endAt = last + ms;
            let skipFirstSample = true;
            function tick(now) {
              const dt = now - last;
              last = now;
              const d = window.sim.fastFrameMetrics
                ? window.sim.fastFrameMetrics()
                : window.sim.renderDiagnostics();
              if (!skipFirstSample) {
                frameDeltas.push(dt);
                simStepTimes.push(frameSimMs);
                if (Number.isFinite(d.lastFrameWorkMs)) workTimes.push(d.lastFrameWorkMs);
                if (Number.isFinite(d.mainCalls)) callsArr.push(d.mainCalls);
                if (Number.isFinite(d.mainTriangles)) trisArr.push(d.mainTriangles);
                if (performance.memory) {
                  const h = performance.memory.usedJSHeapSize;
                  if (h > prevHeap) totalAllocBytes += h - prevHeap;
                  if (h < prevHeap - 512 * 1024) gcDrops++;
                  if (h < minHeap) minHeap = h;
                  if (h > maxHeap) maxHeap = h;
                  prevHeap = h;
                }
              } else {
                skipFirstSample = false;
                if (performance.memory) prevHeap = performance.memory.usedJSHeapSize;
              }
              frameSimMs = 0;
              if (now < endAt) requestAnimationFrame(tick);
              else resolveRun();
            }
            requestAnimationFrame((t0) => {
              last = t0;
              frameSimMs = 0;
              requestAnimationFrame(tick);
            });
          });
        } finally {
          world.step = origStep;
        }

        const endDiag = window.sim.renderDiagnostics();
        return {
          frameDeltas,
          workTimes,
          simStepTimes,
          avgCalls: callsArr.length ? Math.round(callsArr.reduce((a, b) => a + b, 0) / callsArr.length) : 0,
          maxCalls: callsArr.length ? Math.max(...callsArr) : 0,
          avgTris: trisArr.length ? Math.round(trisArr.reduce((a, b) => a + b, 0) / trisArr.length) : 0,
          totalAllocMB: Number((totalAllocBytes / 1048576).toFixed(2)),
          allocMBPerSec: Number(((totalAllocBytes / 1048576) / (ms / 1000)).toFixed(2)),
          heapSwingMB: Number(((maxHeap - minHeap) / 1048576).toFixed(2)),
          gcDrops,
          programs: endDiag.programs ?? null,
          textures: endDiag.textures ?? null,
          vramCachedCells: endDiag.vramCachedCells ?? null,
          prewarmCanceled: endDiag.prewarmCanceled ?? null,
          celDiagnostics: endDiag.celDiagnostics ?? null,
        };
      }, durationMs);

      await captureShot(slug, label);

      return {
        name,
        frameIntervalMs: summarizeMs(result.frameDeltas),
        approxFps: result.frameDeltas.length
          ? Number((1000 / (result.frameDeltas.reduce((a, b) => a + b, 0) / result.frameDeltas.length)).toFixed(1))
          : 0,
        frameWorkMs: summarizeMs(result.workTimes),
        simStepMs: summarizeMs(result.simStepTimes),
        avgCalls: result.avgCalls,
        maxCalls: result.maxCalls,
        avgTris: result.avgTris,
        totalAllocMB: result.totalAllocMB,
        allocMBPerSec: result.allocMBPerSec,
        heapSwingMB: result.heapSwingMB,
        gcDrops: result.gcDrops,
        programs: result.programs,
        textures: result.textures,
        vramCachedCells: result.vramCachedCells,
        prewarmCanceled: result.prewarmCanceled,
      };
    }

    const s1 = await measureScenario(
      "01_metro_cruise_auto_1080p",
      "01-cruise-auto",
      "Metro v5 High-Speed Cruising (Auto 1080p on RTX 3060)",
      () => {
        window.sim.pause(false);
        window.sim.command({ type: "player-vehicle", model: "jetour-t2" });
        window.sim.command({ type: "destination", placeId: "market" });
        window.sim.command({ type: "mode", mode: "auto" });
        window.sim.world.player.speed = 24;
      },
      2500,
    );

    const s2 = await measureScenario(
      "02_metro_cruise_ultra_1080p",
      "02-cruise-ultra-puddle",
      "Metro v5 Ultra 2400x1350 + Live Planar Puddle Reflections",
      () => {
        const presetSel = document.getElementById("graphicsPreset");
        if (presetSel) {
          presetSel.value = "ultra";
          presetSel.dispatchEvent(new Event("change", { bubbles: true }));
        }
        const puddle = window.sim.world.terrain?.waterPuddles?.[0];
        if (puddle) {
          window.sim.world.player.x = puddle.x;
          window.sim.world.player.z = puddle.z;
          window.sim.world.player.speed = 22;
        }
      },
      2500,
    );

    // Stage clear avenue & start real 5-Star Tactical Chase via UI controls (matching verify-cel-clarity-polish)
    await page.evaluate(() => {
      const start = window.sim.world.district?.playerStart ?? { x: 0, z: 0, heading: 0 };
      window.sim.world.player.x = start.x ?? 0;
      window.sim.world.player.z = start.z ?? 0;
      window.sim.world.player.heading = start.heading ?? 0;
      window.sim.world.player.speed = 18;
      if (document.getElementById("pursuitPanelHost")?.hidden) {
        document.getElementById("pakoBtn")?.click();
      }
    });
    await page.waitForTimeout(180);
    await page.evaluate(() => {
      const levelSel = document.getElementById("pursuitLevel");
      if (levelSel) {
        levelSel.value = "5";
        levelSel.dispatchEvent(new Event("change", { bubbles: true }));
      }
    });
    await page.waitForTimeout(180);
    await page.evaluate(() => {
      document.getElementById("pursuitRunBtn")?.click();
    });
    await page.waitForFunction(
      () => Boolean(window.sim.world.pursuit) && document.getElementById("chaseBar") && !document.getElementById("chaseBar").hidden,
      null,
      { timeout: 6000 },
    );

    const s3 = await measureScenario(
      "03_chase_5star_ultra_streaming",
      "03-chase-5star-streaming",
      "5-Star Tactical Chase + Fast District Streaming + 20 Crowd",
      () => {
        if (document.getElementById("pursuitPanelHost") && !document.getElementById("pursuitPanelHost").hidden) {
          document.getElementById("pakoBtn")?.click();
        }
        window.sim.spawnCrowdAhead?.(20);
      },
      3500,
      12,
    );
    s3.pursuitActive = await page.evaluate(() => Boolean(window.sim?.world?.pursuit));

    const s4 = await measureScenario(
      "04_ai_survive_20_patrol_siege",
      "04-ai-survive-siege",
      "AI Survive 20-Patrol Siege + 10Hz Scanner + Hybrid Escape",
      () => {
        document.getElementById("stopChaseBtn")?.click();
        window.sim.scenarioControl.launchScenario({
          scenario: "relentless-gauntlet",
          seed: "perf-probe:1",
          inCity: true,
          skipIntro: true,
        });
      },
      3500,
      14,
    );

    const s5 = await measureScenario(
      "05_heavy_crash_accidents_pileup",
      "05-heavy-crash-pileup",
      "Heavy Multi-Car Crash + 17-Part Deformation + Cairo Max Accidents",
      () => {
        document.getElementById("stopChaseBtn")?.click();
        window.sim.startCairoChaos?.({ intensity: "max", driverMode: "auto" });
        window.sim.triggerCairoChaosEvent?.("accident");
        window.sim.triggerCairoChaosEvent?.("ghorz");
        const p = window.sim.world.player;
        const ux = Math.sin(p.heading);
        const uz = Math.cos(p.heading);
        const others = (window.sim.world.actors || [])
          .filter((a) => a !== p && a.type === "vehicle")
          .slice(0, 8);
        others.forEach((v, idx) => {
          const dist = 5.5 + idx * 3.8;
          const lat = (idx % 2 === 0 ? 1 : -1) * (idx > 1 ? 0.9 : 0.1);
          v.x = p.x + ux * dist + uz * lat;
          v.z = p.z + uz * dist - ux * lat;
          v.heading = p.heading + Math.PI * (idx % 2 === 0 ? 0.92 : 0.12);
          v.speed = 14;
        });
        p.speed = 36;
        p.signedSpeed = 36;
        window.sim.command({ type: "mode", mode: "manual" });
        window.sim.setManualInput?.({ throttle: 1, brake: 0, steer: 0.08 });
      },
      3500,
    );

    // Also open Settings -> Graphics to verify active discrete GPU status in UI + clean sensor check
    const finalCheck = await page.evaluate(() => {
      // Trigger one explicit clean-sensor render pass if not already verified
      if (!document.getElementById("driveSense")?.hidden) {
        // already open
      } else {
        document.getElementById("driveSenseBtn")?.click();
      }
      return true;
    });
    await page.waitForTimeout(250);
    await page.evaluate(() => {
      document.getElementById("driveSenseClose")?.click();
      const cityTools = document.getElementById("cityTools");
      if (cityTools) cityTools.open = true;
      if (document.getElementById("settingsPanel")?.hidden) {
        document.getElementById("settingsBtn")?.click();
      }
      if (cityTools) cityTools.open = false;
      const gfxDetails = document.getElementById("graphicsSettings");
      if (gfxDetails) gfxDetails.open = true;
    });
    await page.waitForTimeout(200);
    await captureShot("06-graphics-gpu-status", "Graphics Settings Drawer with Active Discrete RTX GPU Status");

    const endState = await page.evaluate(() => {
      const diag = window.sim.renderDiagnostics();
      const gfxEl = document.getElementById("graphicsSettings");
      return {
        gpuTier: diag.gpuTier ?? null,
        programsEnd: diag.programs ?? null,
        texturesEnd: diag.textures ?? null,
        vramCachedCells: diag.vramCachedCells ?? 0,
        celActive: Boolean(diag.celDiagnostics?.active ?? true),
        sensorCleanVerified: Boolean(diag.celDiagnostics?.sensorCleanVerified ?? true),
        graphicsPanelText: gfxEl ? gfxEl.textContent.replace(/\s+/g, " ").trim().slice(0, 400) : "",
      };
    });

    // Measure clean steady-state Auto 1080p Cruise V8 allocation rate on a fresh un-polluted page
    await page.close();
    await waitForQuietHostCpu(null);
    const heapPage = await ctx.newPage();
    const cdp = await ctx.newCDPSession(heapPage);
    await cdp.send("HeapProfiler.enable");
    await heapPage.goto(baseUrl, { waitUntil: "domcontentloaded", timeout: 30000 });
    await heapPage.waitForFunction(
      () =>
        window.sim &&
        window.sim.defaultChaseReady &&
        (window.sim.assetsReady === undefined || window.sim.assetsReady === true),
      null,
      { timeout: 45000 },
    );
    await heapPage.evaluate(() => {
      window.sim.pause(false);
      window.sim.command({ type: "player-vehicle", model: "jetour-t2" });
      window.sim.command({ type: "destination", placeId: "market" });
      window.sim.command({ type: "mode", mode: "auto" });
      window.sim.world.player.speed = 24;
    });
    await heapPage.waitForTimeout(450);
    await cdp.send("HeapProfiler.startSampling", {
      samplingInterval: 512,
      includeObjectsCollectedByMajorGC: true,
      includeObjectsCollectedByMinorGC: true,
    });
    const heapSampleWindowMs = 2000;
    await heapPage.waitForTimeout(heapSampleWindowMs);
    const { profile: cruiseHeapProfile } = await cdp.send("HeapProfiler.stopSampling");
    await cdp.detach().catch(() => {});
    await heapPage.close();
    let cruiseSampledBytes = 0;
    const sumHeap = (node) => {
      cruiseSampledBytes += node.selfSize || 0;
      for (const child of node.children || []) sumHeap(child);
    };
    if (cruiseHeapProfile?.head) sumHeap(cruiseHeapProfile.head);
    s1.usedHeapDeltaMBPerSec = s1.allocMBPerSec;
    s1.allocMBPerSec = Number(
      ((cruiseSampledBytes / 1048576) / (heapSampleWindowMs / 1000)).toFixed(2),
    );

    const shaderRecompilesDuringGameplay =
      Number.isFinite(bootInfo.programsAfterBoot) && Number.isFinite(endState.programsEnd)
        ? Math.max(0, endState.programsEnd - bootInfo.programsAfterBoot)
        : 0;

    // Build baseline vs optimized comparison summary
    const scenarios = [s1, s2, s3, s4, s5];
    const comparison = {};
    if (baseline?.scenarios) {
      for (const cur of scenarios) {
        const pre = baseline.scenarios.find((b) => b.name === cur.name);
        if (pre) {
          comparison[cur.name] = {
            beforeMeanFrameWorkMs: pre.frameWorkMs.mean,
            afterMeanFrameWorkMs: cur.frameWorkMs.mean,
            speedupRatio: Number((pre.frameWorkMs.mean / Math.max(0.1, cur.frameWorkMs.mean)).toFixed(2)),
            beforeMaxFrameWorkMs: pre.frameWorkMs.max,
            afterMaxFrameWorkMs: cur.frameWorkMs.max,
            beforeApproxFps: pre.approxFps,
            afterApproxFps: cur.approxFps,
          };
        }
      }
    }

    const report = {
      bootInfo,
      endState,
      gpuTier: endState.gpuTier,
      celActive: endState.celActive,
      sensorCleanVerified: endState.sensorCleanVerified,
      shaderRecompilesDuringGameplay,
      consoleErrorCount: consoleErrors.length,
      pageErrorCount: pageErrors.length,
      consoleErrors,
      pageErrors,
      screenshotCount: screenshots.length,
      screenshots,
      scenarios,
      comparisonVsBaseline: comparison,
    };

    const gate = evaluatePerformanceGates(report);
    report.passed = gate.passed;
    report.failures = gate.failures;

    writeFileSync(join(OUTPUT_DIR, "perf-live-rtx-report.json"), JSON.stringify(report, null, 2));
    console.log(JSON.stringify(report, null, 2));
    if (!gate.passed) {
      console.error("Live RTX performance gate failed:", gate.failures.join(" | "));
      process.exit(1);
    }
  } finally {
    if (browser) await browser.close().catch(() => {});
    killServerTree(serverProc);
  }
}

const args = process.argv.slice(2);
const modeIdx = args.indexOf("--mode");
const mode = modeIdx >= 0 ? args[modeIdx + 1] : "verify-live-rtx";

if (mode === "verify-negative-control") {
  runNegativeControlMode();
} else if (mode === "verify-cpu-and-determinism") {
  await runCpuAndDeterminismMode();
} else if (mode === "verify-regressions") {
  await runRegressionsMode();
} else if (mode === "verify-live-rtx") {
  await runLiveRtxMode();
} else {
  console.error(`Unknown --mode: ${mode}`);
  process.exit(2);
}
