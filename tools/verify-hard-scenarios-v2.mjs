import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import net from "node:net";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { Worker, isMainThread, parentPort, workerData } from "node:worker_threads";
import { chromium } from "playwright";

import {
  SURVIVE_SCENARIO_CATALOG,
  auditScenarioPhysics,
  evaluateAiSurviveProgress,
  listAiSurviveScenarios,
  stageAiSurviveEncirclement,
} from "../src/core/ai-survive.js";
import { CITY_FLYOVER_PROFILE } from "../src/core/city-flyover.js";
import { STEP } from "../src/core/config.js";
import { METRO_CITY_CURBS } from "../src/core/pako-curb.js";
import { NATURAL_CROWD_PROFILE } from "../src/core/pedestrian.js";
import { validatePursuitAction } from "../src/core/pursuit-controls.js";
import { METRO_DENSE_CITY } from "../src/core/unified-city.js";
import { stepProgressivePursuitSteer, vehicleVelocity } from "../src/core/vehicle.js";
import { SAFE_SPACE_PROFILE } from "../src/core/vehicle-spec.js";
import { World } from "../src/core/world.js";
import {
  cityPursuitRolloutPose,
  stepCityPursuitPose,
} from "../src/reinforcement/pako-evasive-control.js";
import { SMART_ESCAPE_CONTROL } from "../src/reinforcement/pako-smart-escape.js";
import { applyFrozenDispatchAction } from "../src/reinforcement/pursuit-controller.js";
import { freezePursuitPolicy } from "../src/reinforcement/pursuit-ppo.js";

const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(__dirname, "..");
const OUTPUT_DIR =
  process.env.PROVE_IT_RUN_DIR ||
  process.env.PROVE_IT_OUTPUT_DIR ||
  join(ROOT, ".runtime-proof", "hard-scenarios-v2-scratch");

const HARD_SCENARIO_IDS = Object.freeze([
  "pincer-crossfire",
  "rolling-box-trap",
  "cul-de-sac-trap",
  "crosswalk-split-hazard",
  "alley-chicane-ambush",
  "relentless-gauntlet",
]);

const UNSEEN_SEEDS_PER_SCENARIO = Object.freeze(["unseen-a", "unseen-b", "unseen-c", "unseen-d"]);

function parseMode() {
  const modeIdx = process.argv.indexOf("--mode");
  if (modeIdx >= 0 && process.argv[modeIdx + 1]) return process.argv[modeIdx + 1];
  const positional = process.argv.slice(2).find((arg) => !arg.startsWith("--"));
  return positional || "ablation-and-physics-suite";
}

function wrapSensorBoundaryWorld(world) {
  const forbidden = new Set(["actors", "actorIndex", "rng"]);
  let cachedPursuitTarget = null;
  let cachedPursuitProxy = null;
  return new Proxy(world, {
    get(target, prop, receiver) {
      if (forbidden.has(prop)) {
        throw new Error(`Forbidden ground-truth world.${String(prop)} read`);
      }
      if (prop === "pursuit") {
        const p = Reflect.get(target, prop, receiver);
        if (!p) return p;
        if (p !== cachedPursuitTarget) {
          cachedPursuitTarget = p;
          cachedPursuitProxy = new Proxy(p, {
            get(pTarget, pProp, pRecv) {
              if (pProp === "patrols" || pProp === "police" || pProp === "response") {
                throw new Error(`Forbidden ground-truth pursuit.${String(pProp)} read`);
              }
              return Reflect.get(pTarget, pProp, pRecv);
            },
          });
        }
        return cachedPursuitProxy;
      }
      return Reflect.get(target, prop, receiver);
    },
  });
}

function createScenarioWorld(seed, scenarioId) {
  const world = new World(
    {
      seed,
      cityVersion: 5,
      densityProfile: METRO_DENSE_CITY,
      terrainProfile: CITY_FLYOVER_PROFILE,
      cityIntegrity: "city-integrity-v1",
      pedestrianRealism: NATURAL_CROWD_PROFILE,
      safeSpaceProfile: SAFE_SPACE_PROFILE,
      traffic: 24,
      pedestrians: 28,
    },
    "metro",
  );
  const survive = stageAiSurviveEncirclement(world, {
    seed,
    scenario: scenarioId,
  });
  world.command({ type: "pursuit-driver-physics", active: true });
  return { world, survive };
}

async function runNegativeControl() {
  await mkdir(OUTPUT_DIR, { recursive: true });
  const results = {};
  let blindCleanBreakouts = 0;

  for (const scenarioId of HARD_SCENARIO_IDS) {
    const seed = `neg-${scenarioId}-01`;
    const { world, survive } = createScenarioWorld(seed, scenarioId);
    const maxTicks = 420;
    for (let t = 0; t < maxTicks && world.pursuit?.phase === "running"; t++) {
      world.command(
        {
          type: "pursuit-drive",
          action: { steer: 0, throttle: 1, brake: 0, gear: 1 },
        },
        false,
      );
      world.step();
    }
    evaluateAiSurviveProgress(world, survive);
    if (survive.cleanBreakout) blindCleanBreakouts++;
    results[scenarioId] = {
      brokenOut: Boolean(survive.brokenOut),
      cleanBreakout: Boolean(survive.cleanBreakout),
      collisions: world.pursuit?.metrics?.collisions ?? 0,
      pedestrianCollisions: world.pursuit?.metrics?.pedestrianCollisions ?? 0,
    };
  }

  const culDeSacBlocked =
    results["cul-de-sac-trap"].cleanBreakout === false &&
    results["cul-de-sac-trap"].collisions >= 1;
  const chicaneBlocked = results["alley-chicane-ambush"].cleanBreakout === false;
  const faultDetected = Boolean(culDeSacBlocked && chicaneBlocked && blindCleanBreakouts <= 1);

  const report = {
    faultDetected,
    blindCleanBreakouts,
    culDeSacCollisions: results["cul-de-sac-trap"].collisions,
    chicaneCleanBreakout: results["alley-chicane-ambush"].cleanBreakout,
    scenarios: results,
  };
  await writeFile(join(OUTPUT_DIR, "negative-control.json"), JSON.stringify(report, null, 2) + "\n", "utf8");
  if (faultDetected) {
    console.error(
      `NEGATIVE_CONTROL_DETECTED: blind forward throttle failed hard scenarios (clean=${blindCleanBreakouts}/6, culDeSacCollisions=${report.culDeSacCollisions})`,
    );
    process.exit(1);
  }
  console.log("Unexpected: negative control did not trigger failure", JSON.stringify(report));
  process.exit(0);
}

function runArmEpisode({ seed, scenarioId, arm, policy, observation, ticks = 780 }) {
  const { world, survive } = createScenarioWorld(seed, scenarioId);
  const boundaryProxy = wrapSensorBoundaryWorld(world);
  const startHealth = world.player.health ?? 260;

  if (arm !== "blindNaive") {
    world.pursuit.frozenDriver = {
      status: "active",
      policy,
      observation,
      recoverStale: true,
      evasion: true,
      evasiveControl: arm === "ppoShieldOnly" ? null : SMART_ESCAPE_CONTROL,
      ...(arm === "legacyPlannerV1" ? { plannerOptions: { recognitionMode: "v1-legacy" } } : {}),
    };
  }

  let prevSteer = 0;
  let dSteerSum = 0;
  let decisionSamples = 0;
  const modesSeen = new Set();

  for (let t = 0; t < ticks && world.pursuit?.phase === "running"; t++) {
    if (arm === "blindNaive") {
      world.command(
        {
          type: "pursuit-drive",
          action: { steer: 0, throttle: 1, brake: 0, gear: 1 },
        },
        false,
      );
    } else {
      const prevDecisions = world.pursuit.frozenDriver.decisions ?? 0;
      applyFrozenDispatchAction(world, world.pursuit.frozenDriver, null, {
        boundaryProxy,
        ...(arm === "legacyPlannerV1" ? { recognitionMode: "v1-legacy" } : { recognitionMode: "v2-full" }),
      });
      if ((world.pursuit.frozenDriver.decisions ?? 0) > prevDecisions) {
        const applied = world.pursuit.frozenDriver.appliedAction ?? world.pursuit.manualAction;
        if (applied) {
          if (decisionSamples > 0) dSteerSum += Math.abs(applied.steer - prevSteer);
          prevSteer = applied.steer;
          decisionSamples++;
        }
        if (world.pursuit.frozenDriver.tacticalMode) {
          modesSeen.add(world.pursuit.frozenDriver.tacticalMode);
        }
      }
    }
    world.step();
  }

  evaluateAiSurviveProgress(world, survive);
  const pedHits = world.pursuit?.metrics?.pedestrianCollisions ?? 0;
  const collisions = world.pursuit?.metrics?.collisions ?? 0;
  const endHealth = Math.max(0, world.player.health ?? 0);
  const survived =
    pedHits === 0 &&
    world.pursuit?.phase !== "wrecked" &&
    world.pursuit?.phase !== "busted" &&
    Boolean(survive.brokenOut) &&
    endHealth >= startHealth * 0.35;

  return {
    seed,
    scenarioId,
    arm,
    survived,
    brokenOut: Boolean(survive.brokenOut),
    cleanBreakout: Boolean(survive.cleanBreakout) && pedHits === 0,
    collisions,
    pedestrianCollisions: pedHits,
    maxDisplacementM: Number((survive.maxDisplacementM ?? 0).toFixed(2)),
    peakKmh: Number((survive.maxSpeedKmh ?? 0).toFixed(1)),
    healthEnd: Number(endHealth.toFixed(2)),
    meanAbsDSteer: Number((dSteerSum / Math.max(1, decisionSamples)).toFixed(4)),
    modesSeen: [...modesSeen],
  };
}

function summarizeArm(rows) {
  const n = Math.max(1, rows.length);
  const survivalCount = rows.filter((r) => r.survived).length;
  const breakoutCount = rows.filter((r) => r.brokenOut && r.pedestrianCollisions === 0).length;
  const cleanBreakoutCount = rows.filter((r) => r.cleanBreakout).length;
  const totalPedestrianCollisions = rows.reduce((s, r) => s + r.pedestrianCollisions, 0);
  const totalCollisions = rows.reduce((s, r) => s + r.collisions, 0);
  const meanDisplacementM = rows.reduce((s, r) => s + r.maxDisplacementM, 0) / n;
  const meanHealthEnd = rows.reduce((s, r) => s + r.healthEnd, 0) / n;
  const meanPeakKmh = rows.reduce((s, r) => s + r.peakKmh, 0) / n;
  const meanAbsDSteer = rows.reduce((s, r) => s + r.meanAbsDSteer, 0) / n;
  const byScenario = {};
  for (const id of HARD_SCENARIO_IDS) {
    const sub = rows.filter((r) => r.scenarioId === id);
    byScenario[id] = {
      survived: sub.filter((r) => r.survived).length,
      cleanBreakouts: sub.filter((r) => r.cleanBreakout).length,
      total: sub.length,
      meanCollisions: Number((sub.reduce((s, r) => s + r.collisions, 0) / Math.max(1, sub.length)).toFixed(2)),
    };
  }
  return {
    episodes: rows.length,
    survivalCount,
    survivalRate: Number((survivalCount / n).toFixed(4)),
    breakoutCount,
    breakoutRate: Number((breakoutCount / n).toFixed(4)),
    cleanBreakoutCount,
    cleanBreakoutRate: Number((cleanBreakoutCount / n).toFixed(4)),
    totalCollisions,
    totalPedestrianCollisions,
    meanDisplacementM: Number(meanDisplacementM.toFixed(2)),
    meanHealthEnd: Number(meanHealthEnd.toFixed(2)),
    meanPeakKmh: Number(meanPeakKmh.toFixed(1)),
    meanAbsDSteer: Number(meanAbsDSteer.toFixed(4)),
    byScenario,
  };
}

async function runAblationAndPhysicsSuite() {
  await mkdir(OUTPUT_DIR, { recursive: true });
  const rawCheckpoint = JSON.parse(await readFile(join(ROOT, "public", "threejs", "pako-chase-ppo.json"), "utf8"));
  const policy = freezePursuitPolicy(rawCheckpoint);

  // 1. Catalog & Physics Integrity Audit across all 6 hard scenarios
  const catalog = listAiSurviveScenarios();
  assert.ok(Array.isArray(catalog) && catalog.length >= 6, "Expected >= 6 hard scenarios in SURVIVE_SCENARIO_CATALOG");
  for (const id of HARD_SCENARIO_IDS) {
    assert.ok(catalog.some((c) => c.id === id), `Missing scenario ${id} in catalog`);
  }

  const physicsAudits = [];
  for (const scenarioId of HARD_SCENARIO_IDS) {
    const seed = `audit-${scenarioId}-seed`;
    const { world } = createScenarioWorld(seed, scenarioId);
    const audit = auditScenarioPhysics(world);
    assert.equal(audit.ok, true, `Physics audit failed for ${scenarioId}: ${JSON.stringify(audit)}`);
    assert.equal(audit.overlapCount, 0, `Unexpected overlap in ${scenarioId}`);
    assert.equal(audit.offRoadVehicleCount, 0, `Off-road vehicle in ${scenarioId}`);
    assert.ok(audit.velocitySeedMaxErrMps < 1e-6, `Velocity seed mismatch in ${scenarioId}: ${audit.velocitySeedMaxErrMps}`);

    const vel = vehicleVelocity(world.player);
    const expectedVx = Math.sin(world.player.heading) * world.player.speed;
    const expectedVz = Math.cos(world.player.heading) * world.player.speed;
    assert.ok(Math.hypot(vel.x - expectedVx, vel.z - expectedVz) < 1e-6, "Player translation velocity not seeded");

    // Step 24 ticks and verify deterministic replay parity
    for (let i = 0; i < 24; i++) {
      applyFrozenDispatchAction(world, {
        status: "active",
        policy,
        observation: rawCheckpoint.observation,
        evasiveControl: SMART_ESCAPE_CONTROL,
      });
      world.step();
    }
    world.command({ type: "street-pursuit-stop" });
    const replayed = World.fromReplay(JSON.parse(JSON.stringify(world.replay())));
    assert.deepEqual(replayed.state().player, world.state().player, `Replay mismatch for ${scenarioId}`);
    physicsAudits.push(audit);
  }

  // 2. Plant-to-Rollout Parity Check (18 ticks across boost, S-turn, and reverse)
  let maxPlantDriftM = 0;
  for (const testAct of [
    { steer: 0, throttle: 1, brake: 0, gear: 1, nitro: 1 },
    { steer: 0.65, throttle: 0.9, brake: 0, gear: 1 },
    { steer: -0.8, throttle: 1, brake: 0, gear: -1 },
  ]) {
    const pw = new World({ seed: "plant-parity-v2", cityVersion: 5, traffic: 0, pedestrians: 0, cityIntegrity: "city-integrity-v1", terrainProfile: "flat" }, "metro");
    pw.command({ type: "street-pursuit-start", level: 1, variant: "gta", config: { ruleset: "dispatch-v1", maxActivePatrols: 0 } });
    pw.command({ type: "pursuit-driver-physics", active: true });
    Object.assign(pw.player, { speed: testAct.gear === -1 ? -2.5 : 14.0 });
    const rollPose = cityPursuitRolloutPose(pw.player);
    stepCityPursuitPose(rollPose, testAct, 18, rollPose);
    pw.command({ type: "pursuit-drive", action: testAct });
    for (let k = 0; k < 18; k++) pw.step();
    const drift = Math.hypot(rollPose.x - pw.player.x, rollPose.z - pw.player.z);
    if (drift > maxPlantDriftM) maxPlantDriftM = drift;
  }
  assert.ok(maxPlantDriftM < 1e-7, `Expected exact rollout-to-plant parity < 1e-7m, got ${maxPlantDriftM}`);

  // 3. Progressive Manual Steering Controllability Check
  let manualSteerLow = 0;
  let manualSteerHigh = 0;
  for (let i = 0; i < 18; i++) {
    manualSteerLow = stepProgressivePursuitSteer(manualSteerLow, 1, 6.0, STEP);
    manualSteerHigh = stepProgressivePursuitSteer(manualSteerHigh, 1, 30.0, STEP);
  }
  assert.ok(manualSteerLow > 0.95, `Expected full low-speed steering lock > 0.95, got ${manualSteerLow}`);
  assert.ok(manualSteerHigh >= 0.50 && manualSteerHigh <= 0.80, `Expected damped high-speed steering in [0.50, 0.80], got ${manualSteerHigh}`);
  let centered = manualSteerHigh;
  for (let i = 0; i < 12; i++) centered = stepProgressivePursuitSteer(centered, 0, 30.0, STEP);
  assert.equal(centered, 0, "Expected smooth return to exact 0 center");
  validatePursuitAction({ steer: manualSteerHigh, throttle: 1, brake: 0, gear: 1 });

  // 4. 4-Arm Paired Quantitative Ablation across 24 Unseen Hard-Scenario Seeds (4 seeds x 6 scenarios)
  const arms = ["blindNaive", "ppoShieldOnly", "legacyPlannerV1", "smartHybridV2"];
  const allRows = Object.fromEntries(arms.map((a) => [a, []]));
  const episodeTasks = [];
  for (const scenarioId of HARD_SCENARIO_IDS) {
    for (const suffix of UNSEEN_SEEDS_PER_SCENARIO) {
      episodeTasks.push({
        index: episodeTasks.length,
        seed: `v2-${scenarioId}-${suffix}`,
        scenarioId,
        ticks: scenarioId === "relentless-gauntlet" ? 900 : 720,
      });
    }
  }

  const workerCount = 3;
  const selfPath = fileURLToPath(import.meta.url);
  const chunks = Array.from({ length: workerCount }, (_, wIdx) =>
    episodeTasks.filter((_, idx) => idx % workerCount === wIdx),
  );
  const chunkResults = await Promise.all(
    chunks.map(
      (tasks) =>
        new Promise((resolveChunk, rejectChunk) => {
          const worker = new Worker(selfPath, {
            workerData: { isAblationWorker: true, tasks, arms },
            resourceLimits: { maxOldGenerationSizeMb: 512 },
          });
          worker.once("message", resolveChunk);
          worker.once("error", rejectChunk);
          worker.once("exit", (code) => {
            if (code !== 0) rejectChunk(new Error(`Ablation worker exited with code ${code}`));
          });
        }),
    ),
  );

  const orderedResults = chunkResults.flat().sort((a, b) => a.index - b.index);
  for (const item of orderedResults) {
    for (const arm of arms) {
      allRows[arm].push(item.byArm[arm]);
    }
  }

  const summaries = Object.fromEntries(arms.map((a) => [a, summarizeArm(allRows[a])]));
  const v2Modes = new Set(allRows.smartHybridV2.flatMap((r) => r.modesSeen));

  const gains = {
    survivalGainVsLegacyV1: summaries.smartHybridV2.survivalCount - summaries.legacyPlannerV1.survivalCount,
    cleanBreakoutGainVsLegacyV1:
      summaries.smartHybridV2.cleanBreakoutCount - summaries.legacyPlannerV1.cleanBreakoutCount,
    survivalGainVsPpoOnly: summaries.smartHybridV2.survivalCount - summaries.ppoShieldOnly.survivalCount,
    meanHealthGainVsLegacyV1: Number(
      (summaries.smartHybridV2.meanHealthEnd - summaries.legacyPlannerV1.meanHealthEnd).toFixed(2),
    ),
    meanDisplacementGainVsLegacyV1: Number(
      (summaries.smartHybridV2.meanDisplacementM - summaries.legacyPlannerV1.meanDisplacementM).toFixed(2),
    ),
  };

  const report = {
    ok: true,
    scenarioCount: HARD_SCENARIO_IDS.length,
    totalUnseenEpisodesPerArm: 24,
    physicsAndControl: {
      allAuditsPassed: true,
      maxPlantDriftM,
      lowSpeedSteerLock: Number(manualSteerLow.toFixed(3)),
      highSpeedSteerCap: Number(manualSteerHigh.toFixed(3)),
      audits: physicsAudits,
    },
    arms: summaries,
    gains,
    smartModesObserved: [...v2Modes],
  };

  await writeFile(join(OUTPUT_DIR, "ablation-suite.json"), JSON.stringify(report, null, 2) + "\n", "utf8");
  console.log(JSON.stringify(report, null, 2));

  assert.equal(summaries.smartHybridV2.totalPedestrianCollisions, 0, "Zero pedestrian hits required across all 24 seeds");
  assert.ok(
    summaries.smartHybridV2.survivalRate >= 0.833,
    `Expected smartHybridV2 survivalRate >= 0.833 (20/24), got ${summaries.smartHybridV2.survivalRate}`,
  );
  assert.ok(
    summaries.smartHybridV2.survivalCount > summaries.legacyPlannerV1.survivalCount,
    `Expected smartHybridV2 survivalCount (${summaries.smartHybridV2.survivalCount}) > legacyPlannerV1 (${summaries.legacyPlannerV1.survivalCount})`,
  );
  assert.ok(
    summaries.smartHybridV2.cleanBreakoutCount > summaries.legacyPlannerV1.cleanBreakoutCount,
    `Expected smartHybridV2 cleanBreakoutCount (${summaries.smartHybridV2.cleanBreakoutCount}) > legacyPlannerV1 (${summaries.legacyPlannerV1.cleanBreakoutCount})`,
  );
  assert.ok(
    summaries.smartHybridV2.survivalCount > summaries.ppoShieldOnly.survivalCount,
    `Expected smartHybridV2 survivalCount (${summaries.smartHybridV2.survivalCount}) > ppoShieldOnly (${summaries.ppoShieldOnly.survivalCount})`,
  );
  assert.ok(
    summaries.smartHybridV2.meanHealthEnd > summaries.legacyPlannerV1.meanHealthEnd,
    `Expected smartHybridV2 meanHealthEnd (${summaries.smartHybridV2.meanHealthEnd}) > legacyPlannerV1 (${summaries.legacyPlannerV1.meanHealthEnd})`,
  );
  assert.ok(
    summaries.smartHybridV2.meanAbsDSteer <= 0.24,
    `Expected smooth realistic steering meanAbsDSteer <= 0.24, got ${summaries.smartHybridV2.meanAbsDSteer}`,
  );
  assert.ok(
    summaries.smartHybridV2.byScenario["cul-de-sac-trap"].survived >= 3,
    `Expected >= 3/4 cul-de-sac-trap survivals via early recognition & J-turn, got ${summaries.smartHybridV2.byScenario["cul-de-sac-trap"].survived}`,
  );
  assert.ok(
    summaries.smartHybridV2.byScenario["alley-chicane-ambush"].survived >= 3,
    `Expected >= 3/4 alley-chicane-ambush survivals via 2-stage chicane search, got ${summaries.smartHybridV2.byScenario["alley-chicane-ambush"].survived}`,
  );
}

async function freePort() {
  return new Promise((resolvePort, reject) => {
    const srv = net.createServer();
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      srv.close((err) => (err ? reject(err) : resolvePort(addr.port)));
    });
    srv.on("error", reject);
  });
}

async function waitForServer(url, timeoutMs = 25_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`${url}api/health`);
      if (res.ok) return;
    } catch {
      // retry
    }
    await new Promise((r) => setTimeout(r, 250));
  }
  throw new Error(`Timed out waiting for server at ${url}`);
}

async function runLiveBrowser() {
  await mkdir(OUTPUT_DIR, { recursive: true });
  const port = await freePort();
  const baseUrl = `http://127.0.0.1:${port}/`;
  const pyIdx = process.argv.indexOf("--python");
  const pythonExe = (pyIdx >= 0 ? process.argv[pyIdx + 1] : null) || process.env.PYTHON_EXE || "python";
  const serverProc = spawn(
    pythonExe,
    ["-m", "backend.threejs.server", "--host", "127.0.0.1", "--port", String(port)],
    { cwd: ROOT, stdio: ["ignore", "ignore", "inherit"] },
  );

  try {
    await waitForServer(baseUrl);
    const browser = await chromium.launch({
      headless: true,
      args: ["--use-angle=d3d11", "--ignore-gpu-blocklist", "--enable-unsafe-swiftshader"],
    });
    try {
      const page = await browser.newPage({ viewport: { width: 1080, height: 680 } });
      await page.addInitScript(() =>
        localStorage.setItem("ya-rab-metro-graphics-v1", JSON.stringify({ preset: "performance" })),
      );
      const consoleErrors = [];
      page.on("pageerror", (err) => consoleErrors.push(String(err)));
      page.on("console", (msg) => {
        if (msg.type() === "error") consoleErrors.push(msg.text());
      });

      await page.goto(baseUrl, { waitUntil: "domcontentloaded", timeout: 35_000 });
      await page.waitForFunction(
        () => Boolean(window.sim?.defaultChaseReady && window.sim?.world && window.sim?.scenarioControl),
        null,
        { timeout: 35_000 },
      );

      // Journey 1: Live Metro City — Sealed Cul-de-Sac Trap -> Early Recognition + Reverse J-Turn Escape
      await page.evaluate(() => {
        window.__cityRef = window.sim.world;
        window.__cityActorsRef = [...window.sim.world.actors];
      });
      await page.click("#pakoBtn");
      await page.waitForSelector("#pursuitSurviveScenario", { state: "visible", timeout: 10_000 });
      await page.selectOption("#pursuitSurviveScenario", "cul-de-sac-trap");
      await page.click("#pursuitSurviveBtn");
      await page.waitForFunction(
        () => window.sim.world?.pursuit?.survive?.scenarioId === "cul-de-sac-trap",
        null,
        { timeout: 10_000 },
      );
      await page.screenshot({ path: join(OUTPUT_DIR, "01a-city-cul-de-sac-sealed-start.png") });

      const cityCulDeSac = await page.evaluate(async () => {
        const startTick = window.sim.world.tick;
        let sawReverse = false;
        let sawSealedRecognition = false;
        const deadline = performance.now() + 55_000;
        while (
          window.sim.world.tick - startTick < 660 &&
          window.sim.world.pursuit?.phase === "running" &&
          !window.sim.world.pursuit.survive.brokenOut &&
          performance.now() < deadline
        ) {
          await new Promise(requestAnimationFrame);
          const w = window.sim.world;
          if ((w.player.speed ?? 0) < -0.5 || w.pursuit?.manualAction?.gear === -1) sawReverse = true;
          const rec = window.sim.scenarioControl?.getRecognition?.();
          if (rec?.forwardCorridorSealed || w.pursuit?.frozenDriver?.tacticalMode === "ENCIRCLEMENT_BREAKOUT") {
            sawSealedRecognition = true;
          }
        }
        const w = window.sim.world;
        const sv = w.pursuit?.survive ?? {};
        return {
          sameCityPreserved: w === window.__cityRef && w.environment === "metro",
          ambientRetained: window.__cityActorsRef.every((a) => w.actors.includes(a)),
          scenarioId: sv.scenarioId,
          sawSealedRecognition,
          sawReverse,
          brokenOut: Boolean(sv.brokenOut),
          maxDisplacementM: Number((sv.maxDisplacementM ?? 0).toFixed(1)),
          pedestrianCollisions: w.pursuit?.metrics?.pedestrianCollisions ?? 0,
        };
      });
      await page.screenshot({ path: join(OUTPUT_DIR, "01b-city-cul-de-sac-jturn-breakout.png") });

      // Journey 2: Live Metro City — Crosswalk Split Hazard (Pedestrians + Pursuers + Live CV)
      if (await page.locator("#stopChaseBtn").isVisible()) await page.click("#stopChaseBtn");
      await page.click("#pakoBtn");
      await page.selectOption("#pursuitSurviveScenario", "crosswalk-split-hazard");
      await page.click("#pursuitSurviveBtn");
      await page.waitForFunction(
        () => window.sim.world?.pursuit?.survive?.scenarioId === "crosswalk-split-hazard",
        null,
        { timeout: 10_000 },
      );

      const cityCrosswalk = await page.evaluate(async () => {
        const startTick = window.sim.world.tick;
        const deadline = performance.now() + 50_000;
        while (
          window.sim.world.tick - startTick < 540 &&
          window.sim.world.pursuit?.phase === "running" &&
          !window.sim.world.pursuit.survive.brokenOut &&
          performance.now() < deadline
        ) {
          await new Promise(requestAnimationFrame);
        }
        const w = window.sim.world;
        const sv = w.pursuit?.survive ?? {};
        return {
          scenarioId: sv.scenarioId,
          brokenOut: Boolean(sv.brokenOut),
          peakKmh: Number((sv.maxSpeedKmh ?? 0).toFixed(1)),
          cameraStatus: window.sim.vision?.status?.status ?? null,
          pedestrianCollisions: w.pursuit?.metrics?.pedestrianCollisions ?? 0,
        };
      });
      await page.screenshot({ path: join(OUTPUT_DIR, "02-city-crosswalk-split-hazard.png") });

      // Journey 3: Live Lab Scenario & Physics Control Deck (Slow-Mo, Step +1 Tick, Replay Same Seed, Rolling Box & Chicane)
      if (await page.locator("#stopChaseBtn").isVisible()) await page.click("#stopChaseBtn");
      if (!(await page.locator("#labBtn").isVisible())) {
        await page.click("#cityTools > summary");
      }
      await page.click("#labBtn");
      await page.click("#settingsBtn");
      await page.waitForSelector("#labSurviveScenarioSelect", { state: "visible", timeout: 10_000 });
      await page.screenshot({ path: join(OUTPUT_DIR, "03-lab-scenario-control-deck.png") });

      await page.selectOption("#labSurviveScenarioSelect", "rolling-box-trap");
      await page.selectOption("#labTimeScaleSelect", "0.5");
      await page.click("#labSurviveScenarioBtn");
      await page.waitForFunction(
        () => window.sim.world?.pursuit?.survive?.scenarioId === "rolling-box-trap",
        null,
        { timeout: 10_000 },
      );

      // Test deterministic Step +1 Tick and Replay Same Seed via Scenario Control API & UI
      const labControls = await page.evaluate(async () => {
        const initialSeed = window.sim.world.pursuit.survive.seed;
        const initialX = window.sim.world.player.x;
        await new Promise((r) => setTimeout(r, 250));
        const steppedRes = window.sim.scenarioControl.stepTicks(1);
        const tickAfterStep = steppedRes.tick;
        const resetRes = window.sim.scenarioControl.resetSameSeed();
        const resetMatchesOrigin =
          resetRes.seed === initialSeed &&
          Math.hypot(window.sim.world.player.x - initialX) < 1e-6 &&
          window.sim.world.tick === 0;
        window.sim.scenarioControl.setTimeScale(1);
        return {
          initialSeed,
          tickAfterStep,
          resetMatchesOrigin,
          physicsAudit: window.sim.scenarioControl.auditPhysics(),
        };
      });
      await page.evaluate(async () => {
        const s0 = window.sim.world.tick;
        const dl = performance.now() + 25_000;
        while (window.sim.world.tick - s0 < 60 && performance.now() < dl) {
          await new Promise(requestAnimationFrame);
        }
      });
      await page.screenshot({ path: join(OUTPUT_DIR, "04-lab-rolling-box-trap.png") });

      // Switch to Alley Chicane Ambush in Lab and verify live 2-stage weave
      await page.evaluate(() => {
        window.sim.scenarioControl.launchScenario({
          scenario: "alley-chicane-ambush",
          seed: "lab-chicane-live-01",
        });
      });
      await page.evaluate(async () => {
        const s0 = window.sim.world.tick;
        const dl = performance.now() + 30_000;
        while (window.sim.world.tick - s0 < 90 && performance.now() < dl) {
          await new Promise(requestAnimationFrame);
        }
      });
      await page.screenshot({ path: join(OUTPUT_DIR, "05-lab-alley-chicane-ambush.png") });
      const labChicane = await page.evaluate(() => ({
        scenarioId: window.sim.world.pursuit?.survive?.scenarioId ?? null,
        maxDisplacementM: Number((window.sim.world.pursuit?.survive?.maxDisplacementM ?? 0).toFixed(1)),
        pedestrianCollisions: window.sim.world.pursuit?.metrics?.pedestrianCollisions ?? 0,
        recognition: window.sim.scenarioControl.getRecognition(),
      }));

      // Return to live Metro City and confirm preservation
      await page.click("#labBtn");
      if (await page.evaluate(() => window.sim.environment !== "metro")) {
        await page.click("#labBtn");
      }
      const returnedToSameCity = await page.evaluate(() => window.sim.world === window.__cityRef);

      const summary = {
        ok:
          consoleErrors.length === 0 &&
          cityCulDeSac.sameCityPreserved &&
          cityCulDeSac.brokenOut &&
          cityCulDeSac.sawReverse &&
          cityCulDeSac.pedestrianCollisions === 0 &&
          cityCrosswalk.brokenOut &&
          cityCrosswalk.pedestrianCollisions === 0 &&
          labControls.resetMatchesOrigin &&
          labControls.physicsAudit?.ok === true &&
          labChicane.scenarioId === "alley-chicane-ambush" &&
          labChicane.pedestrianCollisions === 0 &&
          returnedToSameCity,
        consoleErrorCount: consoleErrors.length,
        consoleErrors,
        cityCulDeSac,
        cityCrosswalk,
        labControls,
        labChicane,
        returnedToSameCity,
      };
      await writeFile(join(OUTPUT_DIR, "live-browser.json"), JSON.stringify(summary, null, 2) + "\n", "utf8");
      console.log(JSON.stringify(summary, null, 2));
      assert.equal(summary.ok, true, `Live browser check failed: ${JSON.stringify(summary)}`);
    } finally {
      await browser.close();
    }
  } finally {
    serverProc.kill();
  }
}

if (!isMainThread && workerData?.isAblationWorker) {
  const rawCheckpoint = JSON.parse(await readFile(join(ROOT, "public", "threejs", "pako-chase-ppo.json"), "utf8"));
  const policy = freezePursuitPolicy(rawCheckpoint);
  const out = [];
  for (const task of workerData.tasks) {
    const byArm = {};
    for (const arm of workerData.arms) {
      byArm[arm] = runArmEpisode({
        seed: task.seed,
        scenarioId: task.scenarioId,
        arm,
        policy,
        observation: rawCheckpoint.observation,
        ticks: task.ticks,
      });
    }
    out.push({ index: task.index, byArm });
  }
  parentPort.postMessage(out);
} else {
  const mode = parseMode();
  if (mode === "negative-control") {
    await runNegativeControl();
  } else if (mode === "ablation-and-physics-suite") {
    await runAblationAndPhysicsSuite();
  } else if (mode === "live-browser") {
    await runLiveBrowser();
  } else {
    throw new Error(`Unknown mode: ${mode}`);
  }
}
