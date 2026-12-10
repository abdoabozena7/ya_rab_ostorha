import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import net from "node:net";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright";

import { World } from "../src/core/world.js";
import { CITY_FLYOVER_PROFILE } from "../src/core/city-flyover.js";
import { METRO_DENSE_CITY } from "../src/core/unified-city.js";
import { KING_LONG_MICROBUS_ID, SAFE_SPACE_PROFILE } from "../src/core/vehicle-spec.js";
import { METRO_CITY_CURBS } from "../src/core/pako-curb.js";
import { AGGRESSIVE_CHASE_PRESENCE } from "../src/core/pako-aggressive-police.js";
import { CITY_SUSTAINED_PACK, TACTICAL_PURSUIT_MODE } from "../src/core/pako-tactical-police.js";
import {
  DISPATCH_DAMAGE_FEEDBACK,
  HIGH_TEMPO_CHASE_PROFILE,
  PATROL_TRAFFIC_PREVIEW,
} from "../src/core/pursuit-gta.js";
import { PATROL_LATERAL_YIELD } from "../src/core/pako-patrol-yield.js";
import { OBSERVED_CORRIDOR_RETREAT } from "../src/core/pursuit-controls.js";
import { PursuitScanner } from "../src/signal_processing/pursuit-scanner.js";
import { freezePursuitPolicy } from "../src/reinforcement/pursuit-ppo.js";
import { applyFrozenDispatchAction } from "../src/reinforcement/pursuit-controller.js";
import {
  assistManualChaseAction,
  planSmartEscapeAction,
  SMART_ESCAPE_CONTROL,
} from "../src/reinforcement/pako-smart-escape.js";

const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(__dirname, "..");
const OUTPUT_DIR = process.env.PROVE_IT_RUN_DIR || join(ROOT, ".runtime-proof", "chase-speed-scratch");

const BASELINE = Object.freeze({
  cairo42MicrobusAvgKmh: 5.1,
  cairo42MicrobusMaxKmh: 38.3,
  run3MicrobusCollisions: 1,
});

function makeDenseChaseWorld(seed, { microbus = true, level = 5, traffic, pedestrians } = {}) {
  const w = new World(
    {
      seed,
      cityVersion: 5,
      densityProfile: METRO_DENSE_CITY,
      terrainProfile: CITY_FLYOVER_PROFILE,
      cityIntegrity: "city-integrity-v1",
      manualDriveProfile: "live-manual-v1",
      safeSpaceProfile: SAFE_SPACE_PROFILE,
      ...(traffic !== undefined ? { traffic } : {}),
      ...(pedestrians !== undefined ? { pedestrians } : {}),
    },
    "metro",
  );
  if (microbus) w.command({ type: "player-vehicle", model: KING_LONG_MICROBUS_ID });
  w.command({
    type: "street-pursuit-start",
    level,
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
      ...(level >= 3
        ? {
            cityPackPressure: CITY_SUSTAINED_PACK,
            ...(level >= 4 ? { routeMemory: OBSERVED_CORRIDOR_RETREAT } : {}),
          }
        : {}),
      patrolTrafficPreview: PATROL_TRAFFIC_PREVIEW,
      patrolChainYield: PATROL_LATERAL_YIELD,
    },
  });
  w.pursuit.cityChase = true;
  w.pursuit.pako = true;
  return w;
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

async function runNegativeControl() {
  await mkdir(OUTPUT_DIR, { recursive: true });
  // 1. Verify raw unassisted straight-W driving into obstacles DOES collide (proving assistManualChaseAction is genuinely required)
  const w = makeDenseChaseWorld("neg-manual-obstacle", { microbus: true, level: 3, traffic: 0, pedestrians: 0 });
  const sinH = Math.sin(w.player.heading);
  const cosH = Math.cos(w.player.heading);
  w.actors.push({
    id: "neg-blocker-car",
    type: "vehicle",
    kind: "sedan",
    x: w.player.x + sinH * 22,
    z: w.player.z + cosH * 22,
    heading: w.player.heading,
    speed: 0,
    width: 1.85,
    length: 4.4,
    path: [],
    cursor: 0,
    previous: { x: w.player.x + sinH * 22, z: w.player.z + cosH * 22, heading: w.player.heading, speed: 0 },
  });
  for (let t = 0; t < 240 && w.pursuit.phase === "running"; t++) {
    w.command({ type: "pursuit-drive", action: { steer: 0, throttle: 1, brake: 0, gear: 1 } });
    w.step();
  }
  const rawUnguardedCollided = w.pursuit.metrics.collisions > 0;

  // 2. Verify strict sensor-only boundary: Proxy trap on world.actors, actorIndex, patrols, response
  const auditW = makeDenseChaseWorld("neg-sensor-audit", { microbus: true, level: 5 });
  auditW.pursuit.gta.scan = new PursuitScanner().sample(auditW);
  const deny = new Proxy(
    {},
    {
      get(_t, prop) {
        throw new Error(`PRIVILEGED_READ:${String(prop)}`);
      },
    },
  );
  const proxiedPursuit = new Proxy(auditW.pursuit, {
    get(target, prop) {
      if (["patrols", "response", "playerStart"].includes(String(prop))) return deny;
      return target[prop];
    },
  });
  const proxiedWorld = new Proxy(auditW, {
    get(target, prop) {
      if (["actors", "actorIndex", "rng"].includes(String(prop))) {
        throw new Error(`PRIVILEGED_WORLD_READ:${String(prop)}`);
      }
      return prop === "pursuit" ? proxiedPursuit : target[prop];
    },
  });
  let sensorBoundaryClean = false;
  try {
    planSmartEscapeAction(proxiedWorld, { steer: 0, throttle: 1, brake: 0, gear: 1 });
    assistManualChaseAction(proxiedWorld, { steer: 0, throttle: 1, brake: 0, gear: 1 });
    sensorBoundaryClean = true;
  } catch {
    sensorBoundaryClean = false;
  }

  const faultDetected = rawUnguardedCollided && sensorBoundaryClean;
  const report = {
    mode: "negative-control",
    fault_detected: faultDetected,
    rawUnguardedCollided,
    sensorBoundaryClean,
  };
  await writeFile(join(OUTPUT_DIR, "negative-control.json"), JSON.stringify(report, null, 2) + "\n", "utf8");
  console.log(JSON.stringify(report));
  process.exit(faultDetected ? 1 : 0);
}

async function runLiveAcceptance() {
  await mkdir(OUTPUT_DIR, { recursive: true });
  const policy = freezePursuitPolicy(
    JSON.parse(await readFile(join(ROOT, "public", "threejs", "pako-chase-ppo.json"), "utf8")),
  );

  // 1. Multi-seed Dense Metro (128 vehicles, 280 pedestrians) 5-Star Chase speed & zero-collision benchmark
  const seeds = [
    { seed: "cairo-42", microbus: true },
    { seed: "run-2", microbus: true },
    { seed: "run-3", microbus: true },
    { seed: "cairo-42", microbus: false },
  ];
  const seedRuns = [];
  for (const cfg of seeds) {
    const w = makeDenseChaseWorld(cfg.seed, { microbus: cfg.microbus, level: 5 });
    w.pursuit.frozenDriver = {
      policy,
      sha256: "verify-chase-speed",
      status: "active",
      lastTick: -1,
      decisions: 0,
      recoverStale: true,
      evasion: true,
      evasiveControl: SMART_ESCAPE_CONTROL,
    };
    let speedSumKmh = 0;
    let peakKmh = 0;
    let maxSteerMag = 0;
    let steps = 0;
    for (let t = 0; t < 1800 && w.pursuit.phase === "running"; t++) {
      applyFrozenDispatchAction(w, w.pursuit.frozenDriver, null);
      w.step();
      steps++;
      const kmh = Math.abs(w.player.speed) * 3.6;
      speedSumKmh += kmh;
      if (kmh > peakKmh) peakKmh = kmh;
      const st = Math.abs(w.pursuit.frozenDriver.lastDecision?.submitted?.steer ?? 0);
      if (st > maxSteerMag) maxSteerMag = st;
    }
    if (cfg.seed === "cairo-42" && cfg.microbus) {
      const replayed = World.fromReplay(w.replay());
      assert.equal(replayed.tick, w.tick, "Deterministic replay tick parity failed");
      assert.equal(replayed.player.x, w.player.x, "Deterministic replay player.x parity failed");
      assert.equal(replayed.player.z, w.player.z, "Deterministic replay player.z parity failed");
    }
    const avgKmh = speedSumKmh / Math.max(1, steps);
    const entry = {
      seed: cfg.seed,
      vehicle: cfg.microbus ? "king-long-microbus" : "jetour-t2-suv",
      steps,
      phase: w.pursuit.phase,
      avgKmh: Number(avgKmh.toFixed(1)),
      peakKmh: Number(peakKmh.toFixed(1)),
      distanceM: Number(w.pursuit.metrics.distanceM.toFixed(1)),
      maxSteerMag: Number(maxSteerMag.toFixed(2)),
      collisions: w.pursuit.metrics.collisions,
      pedestrianCollisions: w.pursuit.metrics.pedestrianCollisions,
      civilianVehicleContacts: w.pursuit.metrics.civilianVehicleContacts,
    };
    seedRuns.push(entry);
    assert.equal(entry.pedestrianCollisions, 0, `Pedestrian collision on ${entry.seed} (${entry.vehicle})`);
    assert.equal(entry.civilianVehicleContacts, 0, `Civilian car collision on ${entry.seed} (${entry.vehicle})`);
    assert.equal(entry.collisions, 0, `Collision on ${entry.seed} (${entry.vehicle})`);
    assert.ok(entry.maxSteerMag >= 0.2, `Expected proactive steering deflection on ${entry.seed}, got ${entry.maxSteerMag}`);
  }

  const cairoBus = seedRuns[0];
  const meanAvgKmh = seedRuns.reduce((s, r) => s + r.avgKmh, 0) / seedRuns.length;
  assert.ok(
    cairoBus.avgKmh >= 30,
    `Expected cairo-42 microbus Chase avgSpeed >= 30 km/h (up from ${BASELINE.cairo42MicrobusAvgKmh} km/h), got ${cairoBus.avgKmh} km/h`,
  );
  assert.ok(
    cairoBus.peakKmh >= 62,
    `Expected cairo-42 microbus Chase peakSpeed >= 62 km/h, got ${cairoBus.peakKmh} km/h`,
  );
  assert.ok(
    meanAvgKmh >= 32,
    `Expected multi-seed mean Chase avgSpeed >= 32 km/h, got ${meanAvgKmh.toFixed(1)} km/h`,
  );

  // 2. Manual Hold-W Evasive Assist test: holding straight W past a pedestrian AND a stationary car
  const manualW = makeDenseChaseWorld("manual-assist-weave", { microbus: true, level: 3, traffic: 0, pedestrians: 0 });
  const sinH = Math.sin(manualW.player.heading);
  const cosH = Math.cos(manualW.player.heading);
  manualW.actors.push(
    {
      id: "assist-car-1",
      type: "vehicle",
      kind: "sedan",
      x: manualW.player.x + sinH * 24,
      z: manualW.player.z + cosH * 24,
      heading: manualW.player.heading,
      speed: 0,
      width: 1.85,
      length: 4.4,
      path: [],
      cursor: 0,
      previous: { x: manualW.player.x + sinH * 24, z: manualW.player.z + cosH * 24, heading: manualW.player.heading, speed: 0 },
    },
    {
      id: "assist-ped-1",
      type: "pedestrian",
      kind: "man-polo",
      x: manualW.player.x + sinH * 46 - cosH * 1.2,
      z: manualW.player.z + cosH * 46 + sinH * 1.2,
      heading: manualW.player.heading + Math.PI / 2,
      speed: 0,
      walkSpeed: 0,
      radius: 0.32,
      width: 0.55,
      length: 0.4,
      phase: 0,
      distance: 0,
      motionTimeS: 0,
      previous: { x: manualW.player.x + sinH * 46 - cosH * 1.2, z: manualW.player.z + cosH * 46 + sinH * 1.2, heading: 0, speed: 0 },
    },
  );
  const scanner = new PursuitScanner();
  let manualSpeedSumKmh = 0;
  let manualDeflected = false;
  for (let t = 0; t < 360 && manualW.pursuit.phase === "running"; t++) {
    if (!manualW.pursuit.gta.scan || manualW.tick - manualW.pursuit.gta.scan.tick >= 6) {
      manualW.pursuit.gta.scan = scanner.sample(manualW);
    }
    const rawW = { steer: 0, throttle: 1, brake: 0, gear: 1, nitro: 0 };
    const assisted = assistManualChaseAction(manualW, rawW);
    if (Math.abs(assisted.steer) >= 0.15) manualDeflected = true;
    manualW.command({ type: "pursuit-drive", action: assisted });
    manualW.step();
    manualSpeedSumKmh += Math.abs(manualW.player.speed) * 3.6;
  }
  const manualAssistSummary = {
    deflectedAroundObstacles: manualDeflected,
    avgKmh: Number((manualSpeedSumKmh / Math.max(1, manualW.tick)).toFixed(1)),
    distanceM: Number(manualW.pursuit.metrics.distanceM.toFixed(1)),
    collisions: manualW.pursuit.metrics.collisions,
    pedestrianCollisions: manualW.pursuit.metrics.pedestrianCollisions,
  };
  assert.equal(manualAssistSummary.deflectedAroundObstacles, true, "assistManualChaseAction must steer around obstacles");
  assert.equal(manualAssistSummary.collisions, 0, "assistManualChaseAction must avoid colliding with car and pedestrian");
  assert.equal(manualAssistSummary.pedestrianCollisions, 0);
  assert.ok(manualAssistSummary.distanceM >= 52, `Expected manual assist to pass both obstacles (>=52m), got ${manualAssistSummary.distanceM}m`);

  // 3. Live RTX 3060 Browser Full-Stack Chase + CV Verification
  const port = await freePort();
  const baseUrl = `http://127.0.0.1:${port}`;
  const serverProc = spawn("python", ["-S", "-u", "-m", "backend.threejs.server", "--port", String(port)], {
    cwd: ROOT,
    stdio: ["ignore", "pipe", "pipe"],
  });
  serverProc.stdout.resume();
  serverProc.stderr.resume();

  try {
    let healthy = false;
    const deadline = Date.now() + 15_000;
    while (Date.now() < deadline) {
      try {
        if ((await fetch(`${baseUrl}/api/health`)).ok) {
          healthy = true;
          break;
        }
      } catch {
        // wait
      }
      await new Promise((r) => setTimeout(r, 120));
    }
    assert.equal(healthy, true, "Backend server failed to start");

    const browser = await chromium.launch({
      headless: false,
      args: [
        "--force_high_performance_gpu",
        "--force-device-scale-factor=1",
        "--disable-background-timer-throttling",
        "--disable-renderer-backgrounding",
        "--disable-backgrounding-occluded-windows",
      ],
    });
    try {
      const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
      const consoleErrors = [];
      page.on("pageerror", (err) => consoleErrors.push(String(err)));
      page.on("console", (msg) => {
        if (msg.type() === "error") consoleErrors.push(msg.text());
      });

      await page.goto(baseUrl, { waitUntil: "domcontentloaded", timeout: 45_000 });
      await page.bringToFront();
      await page.waitForFunction(
        () => Boolean(window.sim?.defaultChaseReady && window.sim?.world && window.sim?.vehicleRig),
        null,
        { timeout: 45_000 },
      );

      await page.click("#pakoBtn");
      await page.waitForSelector("#pursuitRunBtn", { state: "visible", timeout: 10_000 });
      await page.click("#pursuitRunBtn");
      await page.waitForFunction(() => window.sim.world?.pursuit?.phase === "running", null, { timeout: 10_000 });

      const liveChase = await page.evaluate(async () => {
        const startTick = window.sim.world.tick;
        let peakKmh = 0;
        while (window.sim.world.tick - startTick < 900 && window.sim.world.pursuit?.phase === "running") {
          await new Promise(requestAnimationFrame);
          const kmh = Math.abs(window.sim.world.player.speed ?? 0) * 3.6;
          if (kmh > peakKmh) peakKmh = kmh;
        }
        const w = window.sim.world;
        const m = w.pursuit?.metrics ?? {};
        const avgKmh = ((m.distanceM ?? 0) / Math.max(0.1, m.survivalS ?? 1)) * 3.6;
        return {
          ticks: w.tick - startTick,
          phase: w.pursuit?.phase,
          visionStatus: window.sim.vision?.status?.status ?? null,
          avgKmh: Number(avgKmh.toFixed(1)),
          peakKmh: Number(peakKmh.toFixed(1)),
          distanceM: Number((m.distanceM ?? 0).toFixed(1)),
          collisions: m.collisions ?? 0,
          pedestrianCollisions: m.pedestrianCollisions ?? 0,
          civilianVehicleContacts: m.civilianVehicleContacts ?? 0,
          chasePaceProfile: w.pursuit?.gta?.config?.chasePaceProfile ?? null,
        };
      });

      await page.screenshot({ path: join(OUTPUT_DIR, "01-fast-clean-chase-live.png") });
      assert.equal(liveChase.chasePaceProfile, HIGH_TEMPO_CHASE_PROFILE);
      assert.equal(liveChase.pedestrianCollisions, 0, "Live browser Chase must have 0 pedestrian collisions");
      assert.equal(liveChase.civilianVehicleContacts, 0, "Live browser Chase must have 0 civilian vehicle contacts");
      assert.equal(liveChase.collisions, 0, "Live browser Chase must have 0 player collisions");
      assert.ok(
        liveChase.avgKmh >= 28,
        `Expected live browser Chase avgKmh >= 28 km/h (was 6.6 km/h), got ${liveChase.avgKmh} km/h`,
      );
      assert.ok(
        liveChase.peakKmh >= 58,
        `Expected live browser Chase peakKmh >= 58 km/h, got ${liveChase.peakKmh} km/h`,
      );
      assert.deepEqual(consoleErrors, [], `Unexpected console errors: ${consoleErrors.join(" | ")}`);

      const report = {
        ok: true,
        baseline: BASELINE,
        multiSeedDenseChase: {
          meanAvgKmh: Number(meanAvgKmh.toFixed(1)),
          speedupOverBaselineX: Number((cairoBus.avgKmh / BASELINE.cairo42MicrobusAvgKmh).toFixed(2)),
          runs: seedRuns,
        },
        manualHoldWAssist: manualAssistSummary,
        liveBrowserChase: liveChase,
        consoleErrorCount: consoleErrors.length,
      };
      await writeFile(join(OUTPUT_DIR, "chase-speed-evasion-report.json"), JSON.stringify(report, null, 2) + "\n", "utf8");
      console.log(JSON.stringify(report, null, 2));
    } finally {
      await browser.close();
    }
  } finally {
    serverProc.kill();
  }
}

if (process.argv.includes("--negative-control")) {
  await runNegativeControl();
} else {
  await runLiveAcceptance();
}
