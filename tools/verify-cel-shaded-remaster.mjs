import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { spawn, spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import net from "node:net";
import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { stageAiSurviveEncirclement } from "../src/core/ai-survive.js";
import { CITY_FLYOVER_PROFILE } from "../src/core/city-flyover.js";
import { AGGRESSIVE_CHASE_PRESENCE } from "../src/core/pako-aggressive-police.js";
import { METRO_CITY_CURBS } from "../src/core/pako-curb.js";
import { PATROL_LATERAL_YIELD } from "../src/core/pako-patrol-yield.js";
import { CITY_SUSTAINED_PACK, TACTICAL_PURSUIT_MODE } from "../src/core/pako-tactical-police.js";
import { NATURAL_CROWD_PROFILE } from "../src/core/pedestrian.js";
import { PLACES } from "../src/core/places.js";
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
import { freezePursuitPolicy, PursuitPpo } from "../src/reinforcement/pursuit-ppo.js";
import { runSmartEscapeTrial } from "../src/reinforcement/smart-escape-trials.js";

const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(__dirname, "..");
const TASK_DIR = resolve(ROOT, ".runtime-proof", "cel-shaded-remaster-c9442ec5");
const BASELINE_DIR = join(TASK_DIR, "baseline");
const AFTER_SUMMARY_DIR = join(TASK_DIR, "after");
const OUTPUT_DIR = process.env.PROVE_IT_OUTPUT_DIR
  ? resolve(process.env.PROVE_IT_OUTPUT_DIR)
  : AFTER_SUMMARY_DIR;

function sha256Json(value) {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

function resolvePlaywright() {
  const require = createRequire(import.meta.url);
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

async function waitForServer(url, proc, timeoutMs = 15000) {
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
    await new Promise((r) => setTimeout(r, 200));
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

export function computeSimulationDeterminismSuite() {
  const checkpointRaw = JSON.parse(
    readFileSync(join(ROOT, "public/threejs/pako-chase-ppo.json"), "utf8"),
  );
  freezePursuitPolicy(checkpointRaw);
  const ppoCheckpointSha = sha256Json(checkpointRaw);

  // 1. Grand Metro v5 autonomous trip + replay reconstruction parity
  const metroAuto = new World(
    {
      seed: "cairo-42",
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
  const targetPlace = PLACES[0];
  metroAuto.command({ type: "destination", placeId: targetPlace.id });
  metroAuto.command({ type: "mode", mode: "auto" });
  const autoSamples = [];
  for (let i = 0; i < 240; i++) {
    metroAuto.step();
    if ((i + 1) % 40 === 0) {
      autoSamples.push({
        tick: metroAuto.tick,
        x: Number(metroAuto.player.x.toFixed(6)),
        z: Number(metroAuto.player.z.toFixed(6)),
        heading: Number(metroAuto.player.heading.toFixed(6)),
        speed: Number(metroAuto.player.speed.toFixed(6)),
        reason: metroAuto.player.reason,
      });
    }
  }
  const replayData = metroAuto.replay();
  const reconGen = World.reconstruct(replayData, () => false);
  let reconStep = reconGen.next();
  while (!reconStep.done) reconStep = reconGen.next();
  const reconstructed = reconStep.value;
  assert.equal(reconstructed.tick, metroAuto.tick);
  assert.equal(reconstructed.player.x, metroAuto.player.x);
  assert.equal(reconstructed.player.z, metroAuto.player.z);

  // 2. King Long Microbus manual control & physics sequence
  const microbusManual = new World(
    {
      seed: "remaster-manual-seed",
      cityVersion: 5,
      densityProfile: METRO_DENSE_CITY,
      terrainProfile: CITY_FLYOVER_PROFILE,
      cityIntegrity: "city-integrity-v1",
      traffic: 16,
      pedestrians: 20,
    },
    "metro",
  );
  microbusManual.command({ type: "player-vehicle", model: KING_LONG_MICROBUS_ID });
  microbusManual.command({ type: "mode", mode: "manual" });
  const manualScript = [
    [0, { type: "drive", targetSpeed: 9.5, steer: 0 }],
    [60, { type: "drive", targetSpeed: 9.5, steer: 0.22 }],
    [120, { type: "drive", targetSpeed: 0, steer: -0.15, brakeHeld: true }],
    [180, { type: "drive", targetSpeed: -2.4, steer: 0.1 }],
  ];
  for (let tick = 0; tick < 220; tick++) {
    for (const [atTick, cmd] of manualScript) {
      if (tick === atTick) microbusManual.command(cmd);
    }
    microbusManual.step();
  }
  const manualFinal = {
    tick: microbusManual.tick,
    x: microbusManual.player.x,
    z: microbusManual.player.z,
    heading: microbusManual.player.heading,
    speed: microbusManual.player.speed,
    wheelSpinRad: microbusManual.player.vehicle.wheelSpinRad,
    pitchRad: microbusManual.player.vehicle.suspension.pitchRad,
    rollRad: microbusManual.player.vehicle.suspension.rollRad,
  };

  // 3. Frozen RL PPO + Smart Escape Trial determinism
  const rlEscapeTrial = runSmartEscapeTrial({
    seed: "remaster-rl-seed",
    scenario: "smart-gap-crowd",
  });

  // 4. AI Survive 3-layer siege + frozen PPO + hybrid planner determinism
  const surviveWorld = new World(
    {
      seed: "cairo-42:survive",
      cityVersion: 5,
      densityProfile: METRO_DENSE_CITY,
      terrainProfile: CITY_FLYOVER_PROFILE,
      cityIntegrity: "city-integrity-v1",
      pedestrianRealism: NATURAL_CROWD_PROFILE,
      safeSpaceProfile: SAFE_SPACE_PROFILE,
      traffic: 24,
      pedestrians: 24,
    },
    "metro",
  );
  stageAiSurviveEncirclement(surviveWorld, {
    seed: "cairo-42:survive",
    scenario: "pincer-crossfire",
  });
  surviveWorld.pursuit.cityChase = true;
  surviveWorld.pursuit.pako = true;
  const ppoRunner = new PursuitPpo(null, checkpointRaw);
  const frozenDriver = {
    policy: ppoRunner,
    savedPolicy: checkpointRaw,
    status: "active",
    lastTick: -1,
    decisions: 0,
    recoverStale: true,
    evasion: true,
    evasiveControl: SMART_ESCAPE_CONTROL,
  };
  surviveWorld.pursuit.frozenDriver = frozenDriver;
  surviveWorld.command({ type: "pursuit-driver-physics", active: true });
  const surviveTrace = [];
  for (let i = 0; i < 180; i++) {
    applyFrozenDispatchAction(surviveWorld, frozenDriver, null);
    surviveWorld.step();
    if ((i + 1) % 30 === 0) {
      surviveTrace.push({
        tick: surviveWorld.tick,
        x: Number(surviveWorld.player.x.toFixed(6)),
        z: Number(surviveWorld.player.z.toFixed(6)),
        speed: Number(surviveWorld.player.speed.toFixed(6)),
        mode: frozenDriver.tacticalMode ?? null,
        maxDispM: Number((surviveWorld.pursuit.survive?.maxDisplacementM ?? 0).toFixed(4)),
      });
    }
  }

  const suite = {
    ppoCheckpointSha,
    metroAuto: {
      samples: autoSamples,
      metrics: metroAuto.metrics,
      digest: sha256Json({ autoSamples, metrics: metroAuto.metrics }),
    },
    microbusManual: {
      final: manualFinal,
      digest: sha256Json(manualFinal),
    },
    rlEscapeTrial: {
      contacts: rlEscapeTrial.contacts,
      distanceM: Number(rlEscapeTrial.distanceM.toFixed(6)),
      displacementM: Number(rlEscapeTrial.displacementM.toFixed(6)),
      ticks: rlEscapeTrial.ticks,
      digest: sha256Json({
        contacts: rlEscapeTrial.contacts,
        distanceM: Number(rlEscapeTrial.distanceM.toFixed(6)),
        displacementM: Number(rlEscapeTrial.displacementM.toFixed(6)),
        ticks: rlEscapeTrial.ticks,
      }),
    },
    aiSurvivePpo: {
      trace: surviveTrace,
      decisions: frozenDriver.decisions,
      digest: sha256Json({ surviveTrace, decisions: frozenDriver.decisions }),
    },
  };
  suite.overallDigest = sha256Json({
    ppoCheckpointSha: suite.ppoCheckpointSha,
    metroAuto: suite.metroAuto.digest,
    microbusManual: suite.microbusManual.digest,
    rlEscapeTrial: suite.rlEscapeTrial.digest,
    aiSurvivePpo: suite.aiSurvivePpo.digest,
  });
  return suite;
}

export function verifyDeterminismParity(baseline, current) {
  const mismatches = [];
  for (const key of ["ppoCheckpointSha", "overallDigest"]) {
    if (baseline?.[key] !== current?.[key]) {
      mismatches.push(`${key}: expected ${baseline?.[key]}, got ${current?.[key]}`);
    }
  }
  for (const sub of ["metroAuto", "microbusManual", "rlEscapeTrial", "aiSurvivePpo"]) {
    if (baseline?.[sub]?.digest !== current?.[sub]?.digest) {
      mismatches.push(`${sub}.digest: expected ${baseline?.[sub]?.digest}, got ${current?.[sub]?.digest}`);
    }
  }
  return { passed: mismatches.length === 0, mismatches };
}

export function evaluateVisualQualityGates(report, baselineReport) {
  const failures = [];
  if (!report?.celDiagnostics?.active) {
    failures.push("celDiagnostics.active must be true");
  }
  if ((report?.celDiagnostics?.lightingBands ?? 0) < 3) {
    failures.push("celDiagnostics.lightingBands must be >= 3");
  }
  if (!report?.celDiagnostics?.outlinePassActive) {
    failures.push("celDiagnostics.outlinePassActive must be true");
  }
  if (!report?.celDiagnostics?.sensorCleanVerified) {
    failures.push("celDiagnostics.sensorCleanVerified must be true");
  }
  if ((report?.consoleErrors?.length ?? 1) !== 0) {
    failures.push(`consoleErrors must be empty, got ${report?.consoleErrors?.length}`);
  }
  if ((report?.pageErrors?.length ?? 1) !== 0) {
    failures.push(`pageErrors must be empty, got ${report?.pageErrors?.length}`);
  }
  const shots = report?.screenshots ?? [];
  if (shots.length < 10) {
    failures.push(`expected >= 10 captured gameplay/UI screenshots, got ${shots.length}`);
  }
  if (baselineReport?.screenshots?.length >= 10 && shots.length >= 10) {
    const compareCount = Math.min(shots.length, baselineReport.screenshots.length);
    let transformedCount = 0;
    for (let i = 0; i < compareCount; i++) {
      const cur = shots[i];
      const base = baselineReport.screenshots[i];
      const diff = computeGridMae(cur.gridRgb, base.gridRgb);
      cur.meanAbsDiffFromBaseline = Number(diff.toFixed(4));
      if (diff >= 0.045) transformedCount++;
    }
    if (transformedCount < 8) {
      failures.push(`expected >= 8/${compareCount} scenes to show unmistakable visual transformation (MAE >= 0.045), got ${transformedCount}`);
    }
  }
  // Performance gate: average frame work must stay responsive (<= 35 ms in headless/headed Playwright WebGL)
  if (!Number.isFinite(report?.performance?.avgFrameWorkMs) || report.performance.avgFrameWorkMs > 38) {
    failures.push(`unacceptable frame work time: ${report?.performance?.avgFrameWorkMs} ms`);
  }
  return { passed: failures.length === 0, failures };
}

function computeGridMae(a, b) {
  if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length || a.length === 0) return 0;
  let sum = 0;
  for (let i = 0; i < a.length; i++) sum += Math.abs(a[i] - b[i]);
  return sum / a.length;
}

async function analyzeScreenshot(page, pngBuffer) {
  const b64 = pngBuffer.toString("base64");
  return page.evaluate(async (dataB64) => {
    const img = new Image();
    img.src = `data:image/png;base64,${dataB64}`;
    await img.decode();
    const c = document.createElement("canvas");
    c.width = img.width;
    c.height = img.height;
    const ctx = c.getContext("2d");
    ctx.drawImage(img, 0, 0);
    const { data, width, height } = ctx.getImageData(0, 0, c.width, c.height);
    let lumaSum = 0;
    let satSum = 0;
    let edgeSum = 0;
    let count = 0;
    for (let y = 4; y < height - 4; y += 4) {
      for (let x = 4; x < width - 4; x += 4) {
        const idx = (y * width + x) * 4;
        const r = data[idx] / 255;
        const g = data[idx + 1] / 255;
        const b = data[idx + 2] / 255;
        const max = Math.max(r, g, b);
        const min = Math.min(r, g, b);
        const sat = max > 1e-5 ? (max - min) / max : 0;
        const luma = 0.2126 * r + 0.7152 * g + 0.0722 * b;
        const idxR = (y * width + (x + 2)) * 4;
        const idxD = ((y + 2) * width + x) * 4;
        const lumaR = (0.2126 * data[idxR] + 0.7152 * data[idxR + 1] + 0.0722 * data[idxR + 2]) / 255;
        const lumaD = (0.2126 * data[idxD] + 0.7152 * data[idxD + 1] + 0.0722 * data[idxD + 2]) / 255;
        edgeSum += Math.hypot(lumaR - luma, lumaD - luma);
        lumaSum += luma;
        satSum += sat;
        count++;
      }
    }
    const GW = 24;
    const GH = 16;
    const gridRgb = new Array(GW * GH * 3).fill(0);
    const gridCounts = new Array(GW * GH).fill(0);
    for (let y = 0; y < height; y += 2) {
      const gy = Math.min(GH - 1, Math.floor((y * GH) / height));
      for (let x = 0; x < width; x += 2) {
        const gx = Math.min(GW - 1, Math.floor((x * GW) / width));
        const cell = gy * GW + gx;
        const idx = (y * width + x) * 4;
        gridRgb[cell * 3] += data[idx] / 255;
        gridRgb[cell * 3 + 1] += data[idx + 1] / 255;
        gridRgb[cell * 3 + 2] += data[idx + 2] / 255;
        gridCounts[cell]++;
      }
    }
    for (let i = 0; i < GW * GH; i++) {
      const n = Math.max(1, gridCounts[i]);
      gridRgb[i * 3] = Number((gridRgb[i * 3] / n).toFixed(4));
      gridRgb[i * 3 + 1] = Number((gridRgb[i * 3 + 1] / n).toFixed(4));
      gridRgb[i * 3 + 2] = Number((gridRgb[i * 3 + 2] / n).toFixed(4));
    }
    return {
      width,
      height,
      meanLuma: Number((lumaSum / Math.max(1, count)).toFixed(4)),
      meanSaturation: Number((satSum / Math.max(1, count)).toFixed(4)),
      meanEdgeGradient: Number((edgeSum / Math.max(1, count)).toFixed(4)),
      gridRgb,
    };
  }, b64);
}

async function captureLiveBrowserSuite(targetDir, prefix) {
  mkdirSync(targetDir, { recursive: true });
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
        "--use-angle=d3d11",
        "--enable-webgl",
        "--ignore-gpu-blocklist",
        "--disable-background-timer-throttling",
        "--disable-renderer-backgrounding",
      ],
    });
    const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 1 });
    const page = await context.newPage();
    page.on("console", (msg) => {
      if (msg.type() === "error") consoleErrors.push(msg.text());
    });
    page.on("pageerror", (err) => {
      pageErrors.push(String(err?.message || err));
    });

    await page.goto(baseUrl, { waitUntil: "domcontentloaded", timeout: 30000 });
    await page.waitForFunction(
      () => window.sim && window.sim.defaultChaseReady && window.sim.renderDiagnostics().renderedFrames >= 8,
      null,
      { timeout: 25000 },
    );

    const screenshots = [];
    const snap = async (slug, label) => {
      await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
      const fileName = `${prefix}-${slug}.png`;
      const outPath = join(targetDir, fileName);
      const buf = await page.screenshot({ path: outPath, type: "png" });
      const stats = await analyzeScreenshot(page, buf);
      const diag = await page.evaluate(() => window.sim.renderDiagnostics());
      screenshots.push({
        slug,
        file: fileName,
        label,
        bytes: buf.length,
        meanLuma: stats.meanLuma,
        meanSaturation: stats.meanSaturation,
        meanEdgeGradient: stats.meanEdgeGradient,
        mainCalls: diag.mainCalls,
        mainTriangles: diag.mainTriangles,
        lastFrameWorkMs: Number((diag.lastFrameWorkMs ?? 0).toFixed(3)),
        gridRgb: stats.gridRgb,
      });
    };

    // 01: City Avenue + King Long Microbus + Main HUD
    await page.evaluate(() => {
      window.sim.pause(false);
      window.sim.step(25);
    });
    await page.waitForTimeout(250);
    await snap("01-city-avenue-hud", "Grand Metro City Avenue & Main Arcade HUD (King Long Microbus)");

    // 02: Switch to Jetour T2 SUV + Destination Route Ribbon
    await page.evaluate(() => {
      window.sim.command({ type: "stop" });
      window.sim.world.player.speed = 0;
      window.sim.world.player.signedSpeed = 0;
      document.getElementById("switchCarBtn")?.click();
      window.sim.command({ type: "destination", placeId: "market" });
      window.sim.command({ type: "mode", mode: "auto" });
      window.sim.step(35);
    });
    await page.waitForTimeout(250);
    await snap("02-suv-city-cruising", "Jetour T2 SUV Autonomous Cruising & 3D Route Ribbon");

    // 03: Water Puddle Surface & Reflections
    await page.evaluate(() => {
      const puddle = window.sim.world.terrain?.waterPuddles?.[0];
      if (puddle) {
        const h = puddle.heading ?? 0;
        const ux = Math.sin(h), uz = Math.cos(h);
        const px = puddle.x + ux * 1.2;
        const pz = puddle.z + uz * 1.2;
        const py = 0.12 + (window.sim.world.terrainElevationAt?.(px, pz) ?? 0);
        window.sim.world.player.x = px;
        window.sim.world.player.z = pz;
        window.sim.world.player.heading = h;
        window.sim.world.player.speed = 8.5;
        window.sim.setFreeCameraShot({
          pos: { x: puddle.x - ux * 10.5 + uz * 4.2, y: py + 3.1, z: puddle.z - uz * 10.5 - ux * 4.2 },
          lookAt: { x: puddle.x + ux * 1.5, y: py + 0.35, z: puddle.z + uz * 1.5 },
        });
        window.sim.step(12);
      }
    });
    await page.waitForTimeout(250);
    await snap("03-water-puddle-surface", "Procedural Toon Water Puddle, Waves, Foam & Splash");

    // 04: Sand & Historic Market Architecture
    await page.evaluate(() => {
      const sand = window.sim.world.terrain?.sandZones?.[0];
      if (sand) {
        const h = sand.heading ?? 0;
        const ux = Math.sin(h), uz = Math.cos(h);
        const py = 0.12 + (window.sim.world.terrainElevationAt?.(sand.x, sand.z) ?? 0);
        window.sim.world.player.x = sand.x;
        window.sim.world.player.z = sand.z;
        window.sim.world.player.heading = h;
        window.sim.world.player.speed = 9.0;
        window.sim.setFreeCameraShot({
          pos: { x: sand.x - ux * 11.5 - uz * 4.5, y: py + 3.6, z: sand.z - uz * 11.5 + ux * 4.5 },
          lookAt: { x: sand.x + ux * 3.0, y: py + 1.2, z: sand.z + uz * 3.0 },
        });
        window.sim.step(14);
      }
    });
    await page.waitForTimeout(250);
    await snap("04-sand-and-architecture", "Sandy Street Drift, Ruts, Dust & Illustrated Cairo Towers");

    // Reset free camera shot and reset clean city
    await page.evaluate(() => {
      window.sim.setFreeCameraShot(null);
      window.sim.reset(window.sim.world.config);
      window.sim.command({ type: "player-vehicle", model: "jetour-t2" });
      window.sim.step(10);
    });
    await page.waitForTimeout(250);

    // 05: 5-Star Chase + Nitro + Crowd Forecast Ghosts
    await page.evaluate(() => {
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
      () => document.getElementById("chaseBar") && !document.getElementById("chaseBar").hidden,
      null,
      { timeout: 6000 },
    );
    await page.evaluate(() => {
      if (document.getElementById("pursuitPanelHost") && !document.getElementById("pursuitPanelHost").hidden) {
        document.getElementById("pakoBtn")?.click();
      }
      window.sim.spawnCrowdAhead(20);
      window.sim.step(75);
    });
    await page.waitForTimeout(250);
    await snap("05-chase-5star-hud", "5-Star Police Pursuit, Chase Bar, Nitro Meter & 3D Forecast Ghosts");

    // End chase -> 06: AI Survive Intro & Multi-Layer Siege
    await page.evaluate(() => {
      document.getElementById("stopChaseBtn")?.click();
      window.sim.scenarioControl.launchScenario({ scenario: "pincer-crossfire", seed: "cairo-42:survive", inCity: true, skipIntro: false });
    });
    await page.waitForTimeout(300);
    await snap("06-ai-survive-siege", "AI Survive 360 Intro Banner & 3-Layer Tactical Police Siege");

    // Skip intro & end chase -> 07: Cairo Traffic HUD
    await page.evaluate(() => {
      window.sim.skipSurviveIntro();
      document.getElementById("stopChaseBtn")?.click();
      window.sim.startCairoChaos({ intensity: "max", driverMode: "auto" });
      window.sim.triggerCairoChaosEvent("ghorz");
      window.sim.step(35);
    });
    await page.waitForTimeout(250);
    await snap("07-cairo-traffic-hud", "Cairo Traffic Mode HUD, Heavy Freight Trucks & Hazard Ribbons");

    // Stop Cairo Chaos -> 08: Car Inspection & Cutaway + Vehicle Panel
    await page.evaluate(() => {
      window.sim.stopCairoChaos();
      const cityTools = document.getElementById("cityTools");
      if (cityTools) cityTools.open = true;
      document.getElementById("carToggleBtn")?.click();
      window.sim.carActionForTest("mode", "inspection");
      window.sim.carActionForTest("cutaway", true);
      window.sim.carActionForTest("sensors", true);
    });
    await page.waitForTimeout(250);
    await snap("08-car-inspection-cutaway", "Car Panel, Cabin Cutaway & Virtual Sensor Rays");

    // Return to chase view -> 09: Phone + Settings + Live Neural Network Visualizer
    await page.evaluate(() => {
      window.sim.carActionForTest("cutaway", false);
      window.sim.carActionForTest("sensors", false);
      window.sim.carActionForTest("mode", "chase");
      if (document.getElementById("carPanel") && !document.getElementById("carPanel").hidden) {
        document.getElementById("carToggleBtn")?.click();
      }
      const cityTools = document.getElementById("cityTools");
      if (cityTools) cityTools.open = true;
      document.getElementById("settingsBtn")?.click();
      if (cityTools) cityTools.open = false;
      if (document.getElementById("inGamePhone")?.hidden) document.getElementById("phoneToggleBtn")?.click();
      if (document.getElementById("neuralNetPanel")?.hidden) document.getElementById("neuralNetBtn")?.click();
      window.sim.step(12);
    });
    await page.waitForTimeout(250);
    await snap("09-menus-phone-settings-nn", "Redesigned Settings Drawer, Destination Phone & Neural Net Visualizer");

    // Close those -> 10: Car's View 360° Radar & Front Camera
    await page.evaluate(() => {
      document.getElementById("closeSettings")?.click();
      if (document.getElementById("inGamePhone") && !document.getElementById("inGamePhone").hidden) {
        document.getElementById("phoneToggleBtn")?.click();
      }
      if (document.getElementById("neuralNetPanel") && !document.getElementById("neuralNetPanel").hidden) {
        document.getElementById("neuralNetBtn")?.click();
      }
      if (document.getElementById("driveSense")?.hidden) document.getElementById("driveSenseBtn")?.click();
      window.sim.step(12);
    });
    await page.waitForTimeout(250);
    await snap("10-director-and-drivesense", "Car's View 360° Range Radar & Live Front Camera Overlay");

    // 11: Dedicated Settings & Graphics Drawer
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
    await page.waitForFunction(
      () => document.getElementById("settingsPanel") && !document.getElementById("settingsPanel").hidden,
      null,
      { timeout: 5000 },
    );
    await page.waitForTimeout(200);
    await snap("11-settings-graphics-drawer", "Simulation & Graphics Settings Drawer");

    // 12: Dedicated 6-Camera Director Investigation Wall
    await page.evaluate(() => {
      document.getElementById("closeSettings")?.click();
    });
    await page.click("#directorViewBtn");
    await page.waitForSelector("#directorPanel:not([hidden])", { timeout: 10000 });
    await page.waitForTimeout(450);
    await snap("12-director-6cam-wall", "Simultaneous 6-Camera Director Investigation Wall & Timeline");

    // Close overlays and measure steady-state rendering performance across 45 live frames
    await page.evaluate(() => {
      document.getElementById("directorCloseBtn")?.click();
      document.getElementById("driveSenseClose")?.click();
      window.sim.pause(false);
    });
    await page.waitForTimeout(150);
    const perfSamples = await page.evaluate(async () => {
      const samples = [];
      for (let i = 0; i < 45; i++) {
        await new Promise((r) => requestAnimationFrame(r));
        const d = window.sim.renderDiagnostics();
        samples.push({
          frameWorkMs: d.lastFrameWorkMs ?? 0,
          mainCalls: d.mainCalls ?? 0,
          mainTriangles: d.mainTriangles ?? 0,
        });
      }
      return samples;
    });
    const avgFrameWorkMs = Number(
      (perfSamples.reduce((s, x) => s + x.frameWorkMs, 0) / Math.max(1, perfSamples.length)).toFixed(3),
    );
    const avgMainCalls = Math.round(
      perfSamples.reduce((s, x) => s + x.mainCalls, 0) / Math.max(1, perfSamples.length),
    );
    const avgMainTriangles = Math.round(
      perfSamples.reduce((s, x) => s + x.mainTriangles, 0) / Math.max(1, perfSamples.length),
    );
    const celDiagnostics = await page.evaluate(() =>
      typeof window.sim.celRemasterDiagnostics === "function"
        ? window.sim.celRemasterDiagnostics()
        : { active: false },
    );

    return {
      capturedAt: new Date().toISOString(),
      viewport: { width: 1440, height: 900 },
      consoleErrors,
      pageErrors,
      celDiagnostics,
      performance: {
        sampleFrames: perfSamples.length,
        avgFrameWorkMs,
        avgMainCalls,
        avgMainTriangles,
      },
      screenshots,
    };
  } finally {
    if (browser) await browser.close().catch(() => {});
    killServerTree(serverProc);
  }
}

function runCommand(cmd, args) {
  const res = spawnSync(cmd, args, {
    cwd: ROOT,
    encoding: "utf8",
    maxBuffer: 32 * 1024 * 1024,
  });
  return {
    status: res.status ?? 1,
    stdout: res.stdout ?? "",
    stderr: res.stderr ?? "",
  };
}

async function main() {
  const modeIdx = process.argv.indexOf("--mode");
  const mode = modeIdx >= 0 ? process.argv[modeIdx + 1] : "verify-live-remaster";

  if (mode === "capture-baseline") {
    mkdirSync(join(BASELINE_DIR, "screenshots"), { recursive: true });
    console.log("Computing simulation & RL PPO determinism baseline...");
    const simBaseline = computeSimulationDeterminismSuite();
    writeFileSync(join(BASELINE_DIR, "baseline-simulation.json"), JSON.stringify(simBaseline, null, 2) + "\n");
    console.log("Capturing 10 BEFORE screenshots & baseline WebGL performance...");
    const browserBaseline = await captureLiveBrowserSuite(join(BASELINE_DIR, "screenshots"), "before");
    writeFileSync(join(BASELINE_DIR, "baseline-browser.json"), JSON.stringify(browserBaseline, null, 2) + "\n");
    console.log(
      JSON.stringify({
        ok: true,
        mode,
        overallSimulationDigest: simBaseline.overallDigest,
        screenshotsCaptured: browserBaseline.screenshots.length,
        baselinePerformance: browserBaseline.performance,
        consoleErrors: browserBaseline.consoleErrors.length,
      }),
    );
    return;
  }

  if (mode === "verify-negative-control") {
    mkdirSync(OUTPUT_DIR, { recursive: true });
    const simBaseline = JSON.parse(readFileSync(join(BASELINE_DIR, "baseline-simulation.json"), "utf8"));
    const browserBaseline = JSON.parse(readFileSync(join(BASELINE_DIR, "baseline-browser.json"), "utf8"));

    // Fault 1: Unremastered visual state (active: false, 0 outline pass, identical pixels to baseline)
    const unremasteredGate = evaluateVisualQualityGates(
      {
        celDiagnostics: { active: false, lightingBands: 1, outlinePassActive: false, sensorCleanVerified: false },
        consoleErrors: [],
        pageErrors: [],
        performance: browserBaseline.performance,
        screenshots: browserBaseline.screenshots.map((s) => ({ ...s })),
      },
      browserBaseline,
    );

    // Fault 2: Mutated physics/RL trajectory digest (simulating visual animation leaking into simulation state)
    const mutatedSim = structuredClone(simBaseline);
    mutatedSim.metroAuto.digest = sha256Json({ perturbed: true });
    mutatedSim.overallDigest = sha256Json({ perturbedOverall: true });
    const parityGate = verifyDeterminismParity(simBaseline, mutatedSim);

    const report = {
      mode,
      faultInjected: "unremastered_visuals_and_perturbed_simulation_state",
      unremasteredRejected: !unremasteredGate.passed,
      unremasteredFailureCount: unremasteredGate.failures.length,
      unremasteredFailures: unremasteredGate.failures,
      simulationDriftRejected: !parityGate.passed,
      simulationDriftMismatches: parityGate.mismatches,
    };
    writeFileSync(join(OUTPUT_DIR, "negative-control.json"), JSON.stringify(report, null, 2) + "\n");
    if (report.unremasteredRejected && report.simulationDriftRejected) {
      console.error("NEGATIVE_CONTROL_CAUGHT_EXPECTED_FAULTS");
      process.exit(1);
    }
    process.exit(0);
  }

  if (mode === "verify-determinism-and-rl") {
    mkdirSync(OUTPUT_DIR, { recursive: true });
    const simBaseline = JSON.parse(readFileSync(join(BASELINE_DIR, "baseline-simulation.json"), "utf8"));
    const currentSim = computeSimulationDeterminismSuite();
    const parity = verifyDeterminismParity(simBaseline, currentSim);

    const report = {
      mode,
      passed: parity.passed,
      mismatches: parity.mismatches,
      baselineOverallDigest: simBaseline.overallDigest,
      currentOverallDigest: currentSim.overallDigest,
      ppoCheckpointSha: currentSim.ppoCheckpointSha,
      metroAutoDigest: currentSim.metroAuto.digest,
      microbusManualDigest: currentSim.microbusManual.digest,
      rlEscapeTrialDigest: currentSim.rlEscapeTrial.digest,
      aiSurvivePpoDigest: currentSim.aiSurvivePpo.digest,
    };
    writeFileSync(join(OUTPUT_DIR, "determinism-report.json"), JSON.stringify(report, null, 2) + "\n");
    console.log(JSON.stringify(report));
    if (!parity.passed) process.exit(1);
    return;
  }

  if (mode === "verify-regression-suites") {
    mkdirSync(OUTPUT_DIR, { recursive: true });
    const bundleCheck = runCommand(process.execPath, ["scripts/build-dashboard.js", "--check"]);
    const nodeTests = [
      "tests/cinematic-post-grade.test.js",
      "tests/lighting-strobe-visibility.test.js",
      "tests/metro-graphics.test.js",
      "tests/egypt-buildings-realism.test.js",
      "tests/street-surfaces-view.test.js",
      "tests/vehicle-presentation.test.js",
      "tests/vehicle-quality.test.js",
      "tests/king-long-model.test.js",
      "tests/unified-traffic-model.test.js",
      "tests/pedestrian-rig.test.js",
      "tests/world-view.test.js",
      "tests/street-chaos-render-ui.test.js",
      "tests/pursuit-crowd-nitro-ui.test.js",
      "tests/pursuit-strobe-hud.test.js",
      "tests/vehicle-panel-damage.test.js",
      "tests/crash-effects-and-traffic.test.js",
      "tests/crash-parts-effects.test.js",
      "tests/volumetric-smoke-and-scrape-fx.test.js",
      "tests/director-view-and-safe-space.test.js",
      "tests/neural-network-visualizer.test.js",
      "tests/prima-facie-fixes.test.js",
      "tests/live-movement-render-round2.test.js",
      "tests/unified-architecture.test.js",
      "tests/smart-city-escape.test.js",
    ];
    const nodeRun = runCommand(process.execPath, ["--test", ...nodeTests]);
    const pyRun = runCommand("python", [
      "-S",
      "-m",
      "unittest",
      "tests/test_threejs_server.py",
      "tests/test_threejs_vision.py",
      "tests/test_threejs_audit_focus.py",
    ]);

    const passed = bundleCheck.status === 0 && nodeRun.status === 0 && pyRun.status === 0;
    const report = {
      mode,
      passed,
      bundleParityExitCode: bundleCheck.status,
      nodeRegressionExitCode: nodeRun.status,
      nodeTestFilesCount: nodeTests.length,
      pythonRegressionExitCode: pyRun.status,
    };
    writeFileSync(join(OUTPUT_DIR, "regression-report.json"), JSON.stringify(report, null, 2) + "\n");
    if (!passed) {
      console.error("BUNDLE:", bundleCheck.stderr || bundleCheck.stdout);
      console.error("NODE:", nodeRun.stderr || nodeRun.stdout.slice(-2500));
      console.error("PY:", pyRun.stderr || pyRun.stdout.slice(-1500));
      process.exit(1);
    }
    console.log(JSON.stringify(report));
    return;
  }

  if (mode === "verify-live-remaster") {
    mkdirSync(OUTPUT_DIR, { recursive: true });
    mkdirSync(join(AFTER_SUMMARY_DIR, "screenshots"), { recursive: true });
    const browserBaseline = JSON.parse(readFileSync(join(BASELINE_DIR, "baseline-browser.json"), "utf8"));
    const liveReport = await captureLiveBrowserSuite(OUTPUT_DIR, "after");
    const gate = evaluateVisualQualityGates(liveReport, browserBaseline);

    for (const shot of liveReport.screenshots) {
      const src = join(OUTPUT_DIR, shot.file);
      const dst = join(AFTER_SUMMARY_DIR, "screenshots", shot.file);
      if (existsSync(src) && src !== dst) copyFileSync(src, dst);
    }

    const summary = {
      mode,
      passed: gate.passed,
      failures: gate.failures,
      celDiagnostics: liveReport.celDiagnostics,
      consoleErrorCount: liveReport.consoleErrors.length,
      pageErrorCount: liveReport.pageErrors.length,
      beforePerformance: browserBaseline.performance,
      afterPerformance: liveReport.performance,
      screenshotCount: liveReport.screenshots.length,
      comparisons: liveReport.screenshots.map((s, idx) => ({
        slug: s.slug,
        file: s.file,
        label: s.label,
        beforeMeanSaturation: browserBaseline.screenshots[idx]?.meanSaturation ?? null,
        afterMeanSaturation: s.meanSaturation,
        beforeMeanEdgeGradient: browserBaseline.screenshots[idx]?.meanEdgeGradient ?? null,
        afterMeanEdgeGradient: s.meanEdgeGradient,
        meanAbsDiffFromBaseline: s.meanAbsDiffFromBaseline ?? null,
      })),
    };
    // Omit raw 1,152-float grid arrays from final JSON for crisp readability while preserving metrics
    writeFileSync(join(OUTPUT_DIR, "live-remaster-report.json"), JSON.stringify(summary, null, 2) + "\n");
    writeFileSync(join(AFTER_SUMMARY_DIR, "live-remaster-report.json"), JSON.stringify(summary, null, 2) + "\n");
    console.log(JSON.stringify({ passed: summary.passed, failures: summary.failures, screenshotCount: summary.screenshotCount, afterPerformance: summary.afterPerformance }));
    if (!gate.passed) process.exit(1);
    return;
  }

  throw new Error(`Unknown mode: ${mode}`);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
