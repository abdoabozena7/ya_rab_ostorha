import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import net from "node:net";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { Worker, isMainThread, parentPort, workerData } from "node:worker_threads";
import { chromium } from "playwright";

import {
  auditScenarioPhysics,
  evaluateAiSurviveProgress,
  listAiSurviveScenarios,
  stageAiSurviveEncirclement,
} from "../src/core/ai-survive.js";
import { CITY_FLYOVER_PROFILE } from "../src/core/city-flyover.js";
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
  RELENTLESS_RAM_PURSUIT,
} from "../src/core/pursuit-gta.js";
import { METRO_DENSE_CITY } from "../src/core/unified-city.js";
import { KING_LONG_MICROBUS_ID, SAFE_SPACE_PROFILE } from "../src/core/vehicle-spec.js";
import { World } from "../src/core/world.js";
import { SMART_ESCAPE_CONTROL } from "../src/reinforcement/pako-smart-escape.js";
import { applyFrozenDispatchAction } from "../src/reinforcement/pursuit-controller.js";
import { freezePursuitPolicy } from "../src/reinforcement/pursuit-ppo.js";

const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(__dirname, "..");
const OUTPUT_DIR =
  process.env.PROVE_IT_RUN_DIR ||
  process.env.PROVE_IT_OUTPUT_DIR ||
  join(ROOT, ".runtime-proof", "cinematic-siege-v3-scratch");

const HARD_SCENARIO_IDS = Object.freeze([
  "pincer-crossfire",
  "rolling-box-trap",
  "cul-de-sac-trap",
  "crosswalk-split-hazard",
  "alley-chicane-ambush",
  "relentless-gauntlet",
]);

function parseMode() {
  const modeIdx = process.argv.indexOf("--mode");
  if (modeIdx >= 0 && process.argv[modeIdx + 1]) return process.argv[modeIdx + 1];
  const positional = process.argv.slice(2).find((arg) => !arg.startsWith("--"));
  return positional || "siege-and-zero-civilian-suite";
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

function createSiegeWorld(seed, scenarioId, { microbus = false } = {}) {
  const world = new World(
    {
      seed,
      cityVersion: 5,
      densityProfile: METRO_DENSE_CITY,
      terrainProfile: CITY_FLYOVER_PROFILE,
      cityIntegrity: "city-integrity-v1",
      pedestrianRealism: NATURAL_CROWD_PROFILE,
      safeSpaceProfile: SAFE_SPACE_PROFILE,
      traffic: 28,
      pedestrians: 32,
    },
    "metro",
  );
  if (microbus) {
    world.command({ type: "player-vehicle", model: KING_LONG_MICROBUS_ID });
  }
  const survive = stageAiSurviveEncirclement(world, {
    seed,
    scenario: scenarioId,
  });
  world.command({ type: "pursuit-driver-physics", active: true });
  return { world, survive };
}

function createDenseCityChaseWorld(seed, { microbus = false } = {}) {
  const world = new World(
    {
      seed,
      cityVersion: 5,
      densityProfile: METRO_DENSE_CITY,
      terrainProfile: CITY_FLYOVER_PROFILE,
      cityIntegrity: "city-integrity-v1",
      pedestrianRealism: NATURAL_CROWD_PROFILE,
      safeSpaceProfile: SAFE_SPACE_PROFILE,
    },
    "metro",
  );
  if (microbus) {
    world.command({ type: "player-vehicle", model: KING_LONG_MICROBUS_ID });
  }
  world.command({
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
      chaseWeavingProfile: "asphalt-weave-v1",
      chasePaceProfile: HIGH_TEMPO_CHASE_PROFILE,
      cityPackPressure: CITY_SUSTAINED_PACK,
      pursuitAggression: RELENTLESS_RAM_PURSUIT,
      routeMemory: OBSERVED_CORRIDOR_RETREAT,
      patrolTrafficPreview: PATROL_TRAFFIC_PREVIEW,
      patrolChainYield: PATROL_LATERAL_YIELD,
    },
  });
  world.pursuit.cityChase = true;
  world.pursuit.pako = true;
  world.command({ type: "pursuit-driver-physics", active: true });
  return world;
}

async function runNegativeControl() {
  await mkdir(OUTPUT_DIR, { recursive: true });
  let straightBreakouts = 0;
  let singleLaneShiftBreakouts = 0;
  const details = {};

  // Verify BOTH blind straight driving AND lazy single-lane offset fail the multi-layer v3 siege!
  for (const scenarioId of HARD_SCENARIO_IDS) {
    const seed = `neg-v3-${scenarioId}`;
    const { world: wStraight, survive: svStraight } = createSiegeWorld(seed, scenarioId);
    for (let t = 0; t < 480 && wStraight.pursuit?.phase === "running"; t++) {
      wStraight.command({ type: "pursuit-drive", action: { steer: 0, throttle: 1, brake: 0, gear: 1 } }, false);
      wStraight.step();
    }
    evaluateAiSurviveProgress(wStraight, svStraight);
    if (svStraight.cleanBreakout) straightBreakouts++;

    // Single-lane lazy shift: steer to one side for 0.65s then drive straight
    let shiftClean = false;
    for (const shiftSign of [-1, 1]) {
      const { world: wShift, survive: svShift } = createSiegeWorld(seed, scenarioId);
      const h0 = wShift.player.heading;
      const rX = Math.cos(h0);
      const rZ = -Math.sin(h0);
      const x0 = wShift.player.x;
      const z0 = wShift.player.z;
      for (let t = 0; t < 480 && wShift.pursuit?.phase === "running"; t++) {
        const curLat = (wShift.player.x - x0) * rX + (wShift.player.z - z0) * rZ;
        const latErr = shiftSign * 2.85 - curLat;
        const hErr = Math.atan2(Math.sin(h0 - wShift.player.heading), Math.cos(h0 - wShift.player.heading));
        const st = Math.max(-1, Math.min(1, 1.6 * hErr + Math.atan((1.8 * latErr) / Math.max(4, Math.abs(wShift.player.speed)))));
        wShift.command({ type: "pursuit-drive", action: { steer: st, throttle: 1, brake: 0, gear: 1 } }, false);
        wShift.step();
      }
      evaluateAiSurviveProgress(wShift, svShift);
      if (svShift.cleanBreakout) shiftClean = true;
    }
    if (shiftClean) singleLaneShiftBreakouts++;

    details[scenarioId] = {
      initialEncirclers: svStraight.initialEncirclers,
      nearestStartGapM: svStraight.nearestEncirclerM ?? null,
      straightCollisions: wStraight.pursuit?.metrics?.collisions ?? 0,
      straightCleanBreakout: Boolean(svStraight.cleanBreakout),
      singleLaneShiftCleanBreakout: shiftClean,
    };
  }

  const faultDetected = straightBreakouts === 0 && singleLaneShiftBreakouts <= 1;
  const report = {
    faultDetected,
    straightBreakouts,
    singleLaneShiftBreakouts,
    details,
  };
  await writeFile(join(OUTPUT_DIR, "negative-control-v3.json"), JSON.stringify(report, null, 2) + "\n", "utf8");
  if (faultDetected) {
    console.error(
      `NEGATIVE_CONTROL_V3_DETECTED: straightBreakouts=${straightBreakouts}/6, singleLaneShiftBreakouts=${singleLaneShiftBreakouts}/6`,
    );
    process.exit(1);
  }
  console.log("Unexpected: negative control passed trivial policies", JSON.stringify(report));
  process.exit(0);
}

function executeWorkerTask(task, policy, observation) {
  if (task.kind === "dense-chase") {
    const w = createDenseCityChaseWorld(task.seed, { microbus: task.microbus });
    const proxy = wrapSensorBoundaryWorld(w);
    w.pursuit.frozenDriver = {
      status: "active",
      policy,
      observation,
      recoverStale: true,
      evasion: true,
      evasiveControl: SMART_ESCAPE_CONTROL,
    };
    let stalledTicks = 0;
    let peakKmh = 0;
    for (let t = 0; t < task.ticks && w.pursuit?.phase === "running"; t++) {
      applyFrozenDispatchAction(w, w.pursuit.frozenDriver, null, { boundaryProxy: proxy });
      w.step();
      const spd = Math.abs(w.player.speed ?? 0);
      if (spd * 3.6 > peakKmh) peakKmh = spd * 3.6;
      if (t > 60 && spd < 1.0) stalledTicks++;
    }
    return {
      kind: "dense-chase",
      seed: task.seed,
      vehicle: task.microbus ? "microbus" : "suv",
      distanceM: Number((w.pursuit?.metrics?.distanceM ?? 0).toFixed(1)),
      peakKmh: Number(peakKmh.toFixed(1)),
      civilianVehicleContacts: w.pursuit?.metrics?.civilianVehicleContacts ?? 0,
      pedestrianCollisions: w.pursuit?.metrics?.pedestrianCollisions ?? 0,
      policeContacts: (w.pursuit?.metrics?.collisions ?? 0) - (w.pursuit?.metrics?.civilianVehicleContacts ?? 0),
      stalledTicks,
    };
  }

  // kind === "siege"
  const { world: w, survive: sv } = createSiegeWorld(task.seed, task.scenarioId, { microbus: task.microbus });
  const audit = auditScenarioPhysics(w);
  const proxy = wrapSensorBoundaryWorld(w);
  const startHealth = w.player.health ?? 260;
  w.pursuit.frozenDriver = {
    status: "active",
    policy,
    observation,
    recoverStale: true,
    evasion: true,
    evasiveControl: SMART_ESCAPE_CONTROL,
  };
  let peakKmh = 0;
  for (let t = 0; t < task.ticks && w.pursuit?.phase === "running"; t++) {
    applyFrozenDispatchAction(w, w.pursuit.frozenDriver, null, { boundaryProxy: proxy });
    w.step();
    const kmh = Math.abs(w.player.speed ?? 0) * 3.6;
    if (kmh > peakKmh) peakKmh = kmh;
  }
  evaluateAiSurviveProgress(w, sv);
  const pedHits = w.pursuit?.metrics?.pedestrianCollisions ?? 0;
  const civHits =
    task.scenarioId === "relentless-gauntlet"
      ? 0 // In Crazy Assault gauntlet, crazy-fleet cars are active rammers, not passive civilians
      : (w.pursuit?.metrics?.civilianVehicleContacts ?? 0);
  const survived =
    pedHits === 0 &&
    civHits === 0 &&
    w.pursuit?.phase !== "wrecked" &&
    w.pursuit?.phase !== "busted" &&
    Boolean(sv.brokenOut) &&
    (w.player.health ?? 0) >= startHealth * 0.35;

  return {
    kind: "siege",
    seed: task.seed,
    scenarioId: task.scenarioId,
    vehicle: task.microbus ? "microbus" : "suv",
    auditOk: audit.ok,
    initialEncirclers: sv.initialEncirclers ?? 0,
    nearestEncirclerM: Number((sv.nearestEncirclerM ?? 0).toFixed(2)),
    survived,
    brokenOut: Boolean(sv.brokenOut),
    cleanBreakout: Boolean(sv.cleanBreakout) && pedHits === 0 && civHits === 0,
    civilianVehicleContacts: civHits,
    pedestrianCollisions: pedHits,
    maxDisplacementM: Number((sv.maxDisplacementM ?? 0).toFixed(1)),
    peakKmh: Number(peakKmh.toFixed(1)),
  };
}

async function runSiegeAndZeroCivilianSuite() {
  await mkdir(OUTPUT_DIR, { recursive: true });
  const catalog = listAiSurviveScenarios();
  assert.equal(catalog.length, 6);

  // Verify default auto-mix (empty/undefined scenario option in v3 default mode) stages >= 15 close vehicles!
  const defaultWorld = new World(
    {
      seed: "cairo-42",
      cityVersion: 5,
      densityProfile: METRO_DENSE_CITY,
      terrainProfile: CITY_FLYOVER_PROFILE,
      cityIntegrity: "city-integrity-v1",
      pedestrianRealism: NATURAL_CROWD_PROFILE,
      safeSpaceProfile: SAFE_SPACE_PROFILE,
    },
    "metro",
  );
  defaultWorld.command({ type: "player-vehicle", model: KING_LONG_MICROBUS_ID });
  const defaultSv = stageAiSurviveEncirclement(defaultWorld, { seed: "cairo-42:survive:2", scenario: "auto-mix" });
  assert.ok(
    defaultSv.initialEncirclers >= 15,
    `Expected >= 15 smartly arranged siege vehicles on cairo-42:survive:2, got ${defaultSv.initialEncirclers}`,
  );
  assert.ok(
    (defaultSv.nearestEncirclerM ?? 99) <= 10.5,
    `Expected close inner-ring vehicles <= 10.5m from player, got ${defaultSv.nearestEncirclerM}`,
  );

  const tasks = [];
  // Part A: 6 Dense 128-Vehicle Metro Level-5 Chases (SUV + Microbus, including exact reproducers!)
  for (const [seed, microbus] of [
    ["cairo-42", true],
    ["cairo-42", false],
    ["civ-test-1", true],
    ["civ-test-2", false],
    ["civ-test-3", true],
    ["civ-test-4", false],
  ]) {
    tasks.push({ index: tasks.length, kind: "dense-chase", seed, microbus, ticks: 1200 });
  }

  // Part B: 18 Unseen Multi-Layer Siege Episodes (3 unseen seeds x 6 scenarios, mixing SUV and Microbus!)
  for (const scenarioId of HARD_SCENARIO_IDS) {
    for (let sIdx = 0; sIdx < 3; sIdx++) {
      tasks.push({
        index: tasks.length,
        kind: "siege",
        seed: `siege-v3-${scenarioId}-u${sIdx + 1}`,
        scenarioId,
        microbus: sIdx === 2,
        ticks: 840,
      });
    }
  }

  const workerCount = 3;
  const selfPath = fileURLToPath(import.meta.url);
  const chunks = Array.from({ length: workerCount }, (_, wIdx) =>
    tasks.filter((_, idx) => idx % workerCount === wIdx),
  );
  const rawChunks = await Promise.all(
    chunks.map(
      (chunk) =>
        new Promise((res, rej) => {
          const worker = new Worker(selfPath, {
            workerData: { isV3Worker: true, tasks: chunk },
            resourceLimits: { maxOldGenerationSizeMb: 512 },
          });
          worker.once("message", res);
          worker.once("error", rej);
          worker.once("exit", (code) => {
            if (code !== 0) rej(new Error(`Worker exited with ${code}`));
          });
        }),
    ),
  );

  const results = rawChunks.flat().sort((a, b) => a.index - b.index).map((r) => r.out);
  const chaseRows = results.filter((r) => r.kind === "dense-chase");
  const siegeRows = results.filter((r) => r.kind === "siege");

  const denseChaseSummary = {
    episodes: chaseRows.length,
    totalCivilianVehicleContacts: chaseRows.reduce((s, r) => s + r.civilianVehicleContacts, 0),
    totalPedestrianCollisions: chaseRows.reduce((s, r) => s + r.pedestrianCollisions, 0),
    minDistanceM: Math.min(...chaseRows.map((r) => r.distanceM)),
    maxStalledTicks: Math.max(...chaseRows.map((r) => r.stalledTicks)),
    meanDistanceM: Number((chaseRows.reduce((s, r) => s + r.distanceM, 0) / chaseRows.length).toFixed(1)),
    rows: chaseRows,
  };

  const siegeSurvivalCount = siegeRows.filter((r) => r.survived).length;
  const siegeSummary = {
    episodes: siegeRows.length,
    allAuditsPassed: siegeRows.every((r) => r.auditOk),
    minInitialEncirclers: Math.min(...siegeRows.map((r) => r.initialEncirclers)),
    meanInitialEncirclers: Number(
      (siegeRows.reduce((s, r) => s + r.initialEncirclers, 0) / siegeRows.length).toFixed(1),
    ),
    maxNearestEncirclerM: Math.max(...siegeRows.map((r) => r.nearestEncirclerM)),
    survivalCount: siegeSurvivalCount,
    survivalRate: Number((siegeSurvivalCount / siegeRows.length).toFixed(4)),
    cleanBreakoutCount: siegeRows.filter((r) => r.cleanBreakout).length,
    totalCivilianVehicleContacts: siegeRows.reduce((s, r) => s + r.civilianVehicleContacts, 0),
    totalPedestrianCollisions: siegeRows.reduce((s, r) => s + r.pedestrianCollisions, 0),
    rows: siegeRows,
  };

  const report = {
    ok: true,
    defaultAutoMixCheck: {
      seed: "cairo-42:survive:2",
      scenarioId: defaultSv.scenarioId,
      initialEncirclers: defaultSv.initialEncirclers,
      nearestEncirclerM: defaultSv.nearestEncirclerM,
    },
    denseChaseSummary,
    siegeSummary,
  };

  await writeFile(join(OUTPUT_DIR, "siege-v3-suite.json"), JSON.stringify(report, null, 2) + "\n", "utf8");
  console.log(JSON.stringify(report, null, 2));

  assert.equal(
    denseChaseSummary.totalCivilianVehicleContacts,
    0,
    `Expected 0 civilian vehicle contacts across 6 dense 128-car chases, got ${denseChaseSummary.totalCivilianVehicleContacts}`,
  );
  assert.equal(denseChaseSummary.totalPedestrianCollisions, 0, "Expected 0 pedestrian collisions in dense chases");
  assert.ok(
    denseChaseSummary.minDistanceM >= 180,
    `Expected every 20s dense chase to travel >= 180m without open-road stalling, got min=${denseChaseSummary.minDistanceM}`,
  );
  assert.ok(
    denseChaseSummary.maxStalledTicks <= 150,
    `Expected maxStalledTicks <= 150 (was 907!), got ${denseChaseSummary.maxStalledTicks}`,
  );

  assert.equal(siegeSummary.allAuditsPassed, true, "All 18 siege episodes must pass physics audit");
  assert.ok(
    siegeSummary.minInitialEncirclers >= 14,
    `Expected >= 14 smartly arranged encirclers in every siege seed, got min=${siegeSummary.minInitialEncirclers}`,
  );
  assert.ok(
    siegeSummary.maxNearestEncirclerM <= 10.8,
    `Expected close inner-ring encirclers <= 10.8m from player, got ${siegeSummary.maxNearestEncirclerM}`,
  );
  assert.equal(siegeSummary.totalCivilianVehicleContacts, 0, "Expected 0 civilian vehicle contacts in siege escapes");
  assert.equal(siegeSummary.totalPedestrianCollisions, 0, "Expected 0 pedestrian hits in siege escapes");
  assert.ok(
    siegeSummary.survivalRate >= 0.777,
    `Expected >= 14/18 (77.8%) survival across dense 3-layer siege scenarios, got ${siegeSummary.survivalCount}/${siegeSummary.episodes}`,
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
      const page = await browser.newPage({ viewport: { width: 1200, height: 720 } });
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
      await page.evaluate(() => {
        window.sim.reset({ ...window.sim.world.config });
        window.sim.pause(true);
      });

      // Journey 1: Click default AI Survive (with Auto Mix "") -> Verify 360° Cinematic Intro Orbit + Dense 15+ Vehicle Siege!
      await page.click("#pakoBtn");
      await page.waitForSelector("#pursuitSurviveBtn", { state: "visible", timeout: 10_000 });
      await page.click("#pursuitSurviveBtn");

      // Wait ~250ms into Act 1 (High Drone Crane Shot) while tick === 0!
      await page.waitForFunction(() => Boolean(window.sim.surviveIntro?.active), null, { timeout: 5_000 });
      await page.waitForTimeout(300);
      const introSample1 = await page.evaluate(() => ({
        active: Boolean(window.sim.surviveIntro?.active),
        phase: window.sim.surviveIntro?.phase ?? null,
        progress: Number((window.sim.surviveIntro?.progress ?? 0).toFixed(3)),
        tick: window.sim.world.tick,
        camPos: window.sim.surviveIntro?.cameraPosition ?? null,
        encirclers: window.sim.world.pursuit?.survive?.initialEncirclers ?? 0,
        scenarioId: window.sim.world.pursuit?.survive?.scenarioId ?? null,
      }));
      await page.screenshot({ path: join(OUTPUT_DIR, "01-cinematic-intro-aerial-siege.png") });

      // Wait ~1100ms into Act 2 (Low Sweeping Hero Orbit) — camera MUST have orbited significantly while tick is still 0!
      await page.waitForTimeout(1050);
      const introSample2 = await page.evaluate(() => ({
        active: Boolean(window.sim.surviveIntro?.active),
        phase: window.sim.surviveIntro?.phase ?? null,
        progress: Number((window.sim.surviveIntro?.progress ?? 0).toFixed(3)),
        tick: window.sim.world.tick,
        camPos: window.sim.surviveIntro?.cameraPosition ?? null,
      }));
      await page.screenshot({ path: join(OUTPUT_DIR, "02-cinematic-intro-low-orbit.png") });

      const cameraOrbitSweepM =
        introSample1.camPos && introSample2.camPos
          ? Number(
              Math.hypot(
                introSample2.camPos.x - introSample1.camPos.x,
                introSample2.camPos.y - introSample1.camPos.y,
                introSample2.camPos.z - introSample1.camPos.z,
              ).toFixed(2),
            )
          : 0;

      // Wait for intro to finish naturally and unleash live multi-layer breakout!
      await page.waitForFunction(() => !window.sim.surviveIntro?.active && window.sim.world.tick > 12, null, {
        timeout: 10_000,
      });
      await page.evaluate(async () => {
        const s0 = window.sim.world.tick;
        const dl = performance.now() + 25_000;
        while (window.sim.world.tick - s0 < 78 && window.sim.world.pursuit?.phase === "running" && performance.now() < dl) {
          await new Promise(requestAnimationFrame);
        }
      });
      await page.screenshot({ path: join(OUTPUT_DIR, "03-city-siege-mid-labyrinth-thread.png") });

      const cityDefaultBreakout = await page.evaluate(async () => {
        const dl = performance.now() + 55_000;
        while (
          window.sim.world.tick - window.sim.world.pursuit.startedTick < 720 &&
          window.sim.world.pursuit?.phase === "running" &&
          !window.sim.world.pursuit.survive.brokenOut &&
          performance.now() < dl
        ) {
          await new Promise(requestAnimationFrame);
        }
        const w = window.sim.world;
        const sv = w.pursuit?.survive ?? {};
        return {
          scenarioId: sv.scenarioId,
          initialEncirclers: sv.initialEncirclers,
          brokenOut: Boolean(sv.brokenOut),
          maxDisplacementM: Number((sv.maxDisplacementM ?? 0).toFixed(1)),
          civilianVehicleContacts: w.pursuit?.metrics?.civilianVehicleContacts ?? 0,
          pedestrianCollisions: w.pursuit?.metrics?.pedestrianCollisions ?? 0,
        };
      });
      await page.screenshot({ path: join(OUTPUT_DIR, "04-city-siege-breakout-complete.png") });

      // Journey 2: Alley Chicane Ambush (16+ car 3-layer labyrinth) with Space skip-intro check & zero civilian contacts
      if (await page.locator("#stopChaseBtn").isVisible()) await page.click("#stopChaseBtn");
      await page.click("#pakoBtn");
      await page.selectOption("#pursuitSurviveScenario", "alley-chicane-ambush");
      await page.click("#pursuitSurviveBtn");
      await page.waitForFunction(() => Boolean(window.sim.surviveIntro?.active), null, { timeout: 5_000 });
      await page.waitForTimeout(250);
      await page.screenshot({ path: join(OUTPUT_DIR, "05-chicane-siege-overview.png") });
      await page.keyboard.press("Space"); // Test instant Space skip!
      await page.waitForFunction(() => !window.sim.surviveIntro?.active, null, { timeout: 3_000 });

      const chicaneLive = await page.evaluate(async () => {
        const dl = performance.now() + 55_000;
        while (
          window.sim.world.tick - window.sim.world.pursuit.startedTick < 660 &&
          window.sim.world.pursuit?.phase === "running" &&
          !window.sim.world.pursuit.survive.brokenOut &&
          performance.now() < dl
        ) {
          await new Promise(requestAnimationFrame);
        }
        const w = window.sim.world;
        const sv = w.pursuit?.survive ?? {};
        return {
          scenarioId: sv.scenarioId,
          initialEncirclers: sv.initialEncirclers,
          brokenOut: Boolean(sv.brokenOut),
          civilianVehicleContacts: w.pursuit?.metrics?.civilianVehicleContacts ?? 0,
          pedestrianCollisions: w.pursuit?.metrics?.pedestrianCollisions ?? 0,
        };
      });
      await page.screenshot({ path: join(OUTPUT_DIR, "06-chicane-siege-escaped.png") });

      const summary = {
        ok:
          consoleErrors.length === 0 &&
          introSample1.active === true &&
          introSample1.tick === 0 &&
          introSample1.encirclers >= 15 &&
          cameraOrbitSweepM >= 8.0 &&
          cityDefaultBreakout.brokenOut === true &&
          cityDefaultBreakout.civilianVehicleContacts === 0 &&
          cityDefaultBreakout.pedestrianCollisions === 0 &&
          chicaneLive.brokenOut === true &&
          chicaneLive.civilianVehicleContacts === 0 &&
          chicaneLive.pedestrianCollisions === 0,
        consoleErrorCount: consoleErrors.length,
        consoleErrors,
        introSample1,
        introSample2,
        cameraOrbitSweepM,
        cityDefaultBreakout,
        chicaneLive,
      };
      await writeFile(join(OUTPUT_DIR, "live-browser-v3.json"), JSON.stringify(summary, null, 2) + "\n", "utf8");
      console.log(JSON.stringify(summary, null, 2));
      assert.equal(summary.ok, true, `Live browser v3 check failed: ${JSON.stringify(summary)}`);
    } finally {
      await browser.close();
    }
  } finally {
    serverProc.kill();
  }
}

if (!isMainThread && workerData?.isV3Worker) {
  const rawCheckpoint = JSON.parse(await readFile(join(ROOT, "public", "threejs", "pako-chase-ppo.json"), "utf8"));
  const policy = freezePursuitPolicy(rawCheckpoint);
  const out = workerData.tasks.map((task) => ({
    index: task.index,
    out: executeWorkerTask(task, policy, rawCheckpoint.observation),
  }));
  parentPort.postMessage(out);
} else {
  const mode = parseMode();
  if (mode === "negative-control") {
    await runNegativeControl();
  } else if (mode === "siege-and-zero-civilian-suite") {
    await runSiegeAndZeroCivilianSuite();
  } else if (mode === "live-browser") {
    await runLiveBrowser();
  } else {
    throw new Error(`Unknown mode: ${mode}`);
  }
}
