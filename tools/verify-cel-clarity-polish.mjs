import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import net from "node:net";
import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { build as esbuild } from "esbuild";

import {
  computeSimulationDeterminismSuite,
  verifyDeterminismParity,
} from "./verify-cel-shaded-remaster.mjs";

const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(__dirname, "..");
const PREV_TASK_DIR = resolve(ROOT, ".runtime-proof", "cel-shaded-remaster-c9442ec5");
const TASK_DIR = resolve(ROOT, ".runtime-proof", "cel-clarity-polish-c9442ec5");
const PRE_POLISH_DIR = join(TASK_DIR, "pre-polish");
const POLISHED_SUMMARY_DIR = join(TASK_DIR, "polished");
const OUTPUT_DIR = process.env.PROVE_IT_OUTPUT_DIR
  ? resolve(process.env.PROVE_IT_OUTPUT_DIR)
  : POLISHED_SUMMARY_DIR;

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

function computeGridMae(a, b) {
  if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length || a.length === 0) return 0;
  let sum = 0;
  for (let i = 0; i < a.length; i++) sum += Math.abs(a[i] - b[i]);
  return sum / a.length;
}

async function analyzeClarityScreenshot(page, pngBuffer) {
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

    // Central gameplay viewport region [18%..82% X, 16%..78% Y] excludes dark HUD bars/minimap/camera inset
    const vpX0 = Math.floor(width * 0.22);
    const vpX1 = Math.floor(width * 0.80);
    const vpY0 = Math.floor(height * 0.16);
    const vpY1 = Math.floor(height * 0.78);
    let vpCrushedDark = 0;
    let vpEdgeSum = 0;
    let vpLumaSum = 0;
    let vpCount = 0;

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
        const grad = Math.hypot(lumaR - luma, lumaD - luma);

        edgeSum += grad;
        lumaSum += luma;
        satSum += sat;
        count++;

        if (x >= vpX0 && x <= vpX1 && y >= vpY0 && y <= vpY1) {
          vpCount++;
          vpLumaSum += luma;
          vpEdgeSum += grad;
          if (luma < 0.13) vpCrushedDark++;
        }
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
      viewportMeanLuma: Number((vpLumaSum / Math.max(1, vpCount)).toFixed(4)),
      viewportCrushedDarkRatio: Number((vpCrushedDark / Math.max(1, vpCount)).toFixed(4)),
      viewportEdgeNoise: Number((vpEdgeSum / Math.max(1, vpCount)).toFixed(4)),
      gridRgb,
    };
  }, b64);
}

export function evaluateClarityQualityGates(polishedReport, prePolishStats, originalBaselineReport) {
  const failures = [];
  if (!polishedReport?.celDiagnostics?.active) {
    failures.push("celDiagnostics.active must remain true");
  }
  if ((polishedReport?.celDiagnostics?.lightingBands ?? 0) < 3) {
    failures.push("celDiagnostics.lightingBands must remain >= 3");
  }
  if (!polishedReport?.celDiagnostics?.outlinePassActive) {
    failures.push("celDiagnostics.outlinePassActive must remain true");
  }
  if (!polishedReport?.celDiagnostics?.sensorCleanVerified) {
    failures.push("celDiagnostics.sensorCleanVerified must remain true");
  }
  if ((polishedReport?.consoleErrors?.length ?? 1) !== 0) {
    failures.push(`consoleErrors must be empty, got ${polishedReport?.consoleErrors?.length}`);
  }
  if ((polishedReport?.pageErrors?.length ?? 1) !== 0) {
    failures.push(`pageErrors must be empty, got ${polishedReport?.pageErrors?.length}`);
  }

  const shots = polishedReport?.screenshots ?? [];
  if (shots.length < 12) {
    failures.push(`expected >= 12 gameplay/UI screenshots, got ${shots.length}`);
  }

  // 1. Verify cel-shaded stylized identity is preserved (unmistakably distinct from photorealistic baseline + vivid saturation)
  if (originalBaselineReport?.screenshots?.length >= 10 && shots.length >= 10) {
    let stylizedScenes = 0;
    for (let i = 0; i < 10; i++) {
      const mae = computeGridMae(shots[i].gridRgb, originalBaselineReport.screenshots[i].gridRgb);
      shots[i].maeVsOriginalRealism = Number(mae.toFixed(4));
      if (mae >= 0.05) stylizedScenes++;
    }
    if (stylizedScenes < 8) {
      failures.push(`cel-shaded style lost or reverted toward realism: only ${stylizedScenes}/10 scenes have MAE >= 0.05 vs realism baseline`);
    }
  }

  // Driving scenes 01..07 (index 0..6): verify measurable reduction in crushed dark shadows AND high-frequency surface/facade edge clutter!
  if (Array.isArray(prePolishStats) && prePolishStats.length >= 7 && shots.length >= 7) {
    let preCrushedAvg = 0;
    let postCrushedAvg = 0;
    let preEdgeAvg = 0;
    let postEdgeAvg = 0;
    let changedDrivingScenes = 0;

    for (let i = 0; i < 7; i++) {
      preCrushedAvg += prePolishStats[i].viewportCrushedDarkRatio;
      postCrushedAvg += shots[i].viewportCrushedDarkRatio;
      preEdgeAvg += prePolishStats[i].viewportEdgeNoise;
      postEdgeAvg += shots[i].viewportEdgeNoise;
      const maeVsPre = computeGridMae(shots[i].gridRgb, prePolishStats[i].gridRgb);
      shots[i].maeVsPrePolishCel = Number(maeVsPre.toFixed(4));
      if (maeVsPre >= 0.015) changedDrivingScenes++;
    }
    preCrushedAvg /= 7;
    postCrushedAvg /= 7;
    preEdgeAvg /= 7;
    postEdgeAvg /= 7;

    if (changedDrivingScenes < 6) {
      failures.push(`clarity pass produced negligible visual change on driving scenes (${changedDrivingScenes}/7 with MAE >= 0.015)`);
    }
    if (postCrushedAvg >= preCrushedAvg * 0.85 && postCrushedAvg > 0.018) {
      failures.push(
        `crushed dark viewport pixels were not meaningfully reduced (pre=${preCrushedAvg.toFixed(4)}, post=${postCrushedAvg.toFixed(4)})`,
      );
    }
    if (postEdgeAvg >= preEdgeAvg * 0.94) {
      failures.push(
        `high-frequency viewport surface/facade noise was not reduced (pre=${preEdgeAvg.toFixed(4)}, post=${postEdgeAvg.toFixed(4)})`,
      );
    }
    // Ensure vibrant anime saturation is preserved (not washed out to gray!)
    const postSatAvg = shots.slice(0, 7).reduce((s, x) => s + x.meanSaturation, 0) / 7;
    if (postSatAvg < 0.24) {
      failures.push(`scene became washed out / desaturated (avg meanSaturation=${postSatAvg.toFixed(4)} < 0.24)`);
    }
  }

  if (!Number.isFinite(polishedReport?.performance?.avgFrameWorkMs) || polishedReport.performance.avgFrameWorkMs > 35) {
    failures.push(`unacceptable frame work time: ${polishedReport?.performance?.avgFrameWorkMs} ms`);
  }

  return { passed: failures.length === 0, failures };
}

async function buildInMemoryBundles() {
  const script = { format: "iife", platform: "browser", target: "es2022" };
  const [gameRes, workerRes, cssRes] = await Promise.all([
    esbuild({
      absWorkingDir: ROOT,
      entryPoints: ["src/main.js"],
      outfile: "public/threejs/game.bundle.js",
      bundle: true,
      ...script,
      write: false,
      logLevel: "warning",
    }),
    esbuild({
      absWorkingDir: ROOT,
      entryPoints: ["src/reinforcement/pursuit-lab-worker.js"],
      outfile: "public/threejs/pursuit-lab-worker.bundle.js",
      bundle: true,
      ...script,
      write: false,
      logLevel: "warning",
    }),
    esbuild({
      absWorkingDir: ROOT,
      entryPoints: ["src/ui/styles.css"],
      outfile: "public/threejs/game.styles.css",
      bundle: true,
      write: false,
      logLevel: "warning",
    }),
  ]);
  return {
    gameJs: Buffer.from(gameRes.outputFiles[0].contents),
    workerJs: Buffer.from(workerRes.outputFiles[0].contents),
    stylesCss: Buffer.from(cssRes.outputFiles[0].contents),
  };
}

async function captureAndAnalyzeLiveSuite(targetDir, prefix, { inMemoryBundlePreview = false } = {}) {
  mkdirSync(targetDir, { recursive: true });
  const { chromium } = resolvePlaywright();
  const memBundles = inMemoryBundlePreview ? await buildInMemoryBundles() : null;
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
    if (memBundles) {
      await page.route("**/public/threejs/game.bundle.js*", (route) =>
        route.fulfill({ status: 200, contentType: "application/javascript", body: memBundles.gameJs }),
      );
      await page.route("**/public/threejs/pursuit-lab-worker.bundle.js*", (route) =>
        route.fulfill({ status: 200, contentType: "application/javascript", body: memBundles.workerJs }),
      );
      await page.route("**/public/threejs/game.styles.css*", (route) =>
        route.fulfill({ status: 200, contentType: "text/css", body: memBundles.stylesCss }),
      );
    }
    page.on("console", (msg) => {
      if (msg.type() === "error") consoleErrors.push(msg.text());
    });
    page.on("pageerror", (err) => {
      pageErrors.push(String(err?.message || err));
    });

    // Also analyze archived pre-polish PNGs in the same browser context so metrics are 100% comparable
    const prePolishSlugs = [
      "01-city-avenue-hud",
      "02-suv-city-cruising",
      "03-water-puddle-surface",
      "04-sand-and-architecture",
      "05-chase-5star-hud",
      "06-ai-survive-siege",
      "07-cairo-traffic-hud",
      "08-car-inspection-cutaway",
      "09-menus-phone-settings-nn",
      "10-director-and-drivesense",
      "11-settings-graphics-drawer",
      "12-director-6cam-wall",
    ];
    const prePolishStats = [];

    await page.goto(baseUrl, { waitUntil: "domcontentloaded", timeout: 30000 });
    await page.waitForFunction(
      () => window.sim && window.sim.defaultChaseReady && window.sim.renderDiagnostics().renderedFrames >= 8,
      null,
      { timeout: 25000 },
    );

    for (const slug of prePolishSlugs) {
      const prePath = join(PRE_POLISH_DIR, "screenshots", `after-${slug}.png`);
      if (existsSync(prePath)) {
        const s = await analyzeClarityScreenshot(page, readFileSync(prePath));
        prePolishStats.push({ slug, ...s });
      }
    }

    const screenshots = [];
    const snap = async (slug, label) => {
      await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
      const fileName = `${prefix}-${slug}.png`;
      const outPath = join(targetDir, fileName);
      const buf = await page.screenshot({ path: outPath, type: "png" });
      const stats = await analyzeClarityScreenshot(page, buf);
      const diag = await page.evaluate(() => window.sim.renderDiagnostics());
      screenshots.push({
        slug,
        file: fileName,
        label,
        bytes: buf.length,
        meanLuma: stats.meanLuma,
        meanSaturation: stats.meanSaturation,
        meanEdgeGradient: stats.meanEdgeGradient,
        viewportMeanLuma: stats.viewportMeanLuma,
        viewportCrushedDarkRatio: stats.viewportCrushedDarkRatio,
        viewportEdgeNoise: stats.viewportEdgeNoise,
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
    await snap("04-sand-and-architecture", "Clean Sandy Street Drift, Ruts, Dust & Readable Cairo Towers");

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

    // 06: AI Survive Intro & Multi-Layer Siege
    await page.evaluate(() => {
      document.getElementById("stopChaseBtn")?.click();
      window.sim.scenarioControl.launchScenario({ scenario: "pincer-crossfire", seed: "cairo-42:survive", inCity: true, skipIntro: false });
    });
    await page.waitForTimeout(300);
    await snap("06-ai-survive-siege", "AI Survive 360 Intro Banner & Distinct Police Siege Silhouettes");

    // Verify real pointer click on #stopChaseBtn at compact 1080x680 viewport (ensuring #loadingStatus never intercepts pointer events!)
    await page.evaluate(() => window.sim.skipSurviveIntro());
    await page.setViewportSize({ width: 1080, height: 680 });
    await page.waitForTimeout(80);
    await page.click("#stopChaseBtn", { timeout: 4000 });
    await page.waitForFunction(
      () => document.getElementById("chaseBar")?.hidden === true,
      null,
      { timeout: 4000 },
    );
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.waitForTimeout(80);

    // 07: Cairo Traffic HUD
    await page.evaluate(() => {
      window.sim.startCairoChaos({ intensity: "max", driverMode: "auto" });
      window.sim.triggerCairoChaosEvent("ghorz");
      window.sim.step(35);
    });
    await page.waitForTimeout(250);
    await snap("07-cairo-traffic-hud", "Cairo Traffic Mode HUD, Heavy Freight Trucks & Hazard Ribbons");

    // 08: Car Inspection & Cutaway + Vehicle Panel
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

    // 09: Phone + Live Neural Network Visualizer
    await page.evaluate(() => {
      window.sim.carActionForTest("cutaway", false);
      window.sim.carActionForTest("sensors", false);
      window.sim.carActionForTest("mode", "chase");
      if (document.getElementById("carPanel") && !document.getElementById("carPanel").hidden) {
        document.getElementById("carToggleBtn")?.click();
      }
      if (document.getElementById("inGamePhone")?.hidden) document.getElementById("phoneToggleBtn")?.click();
      if (document.getElementById("neuralNetPanel")?.hidden) document.getElementById("neuralNetBtn")?.click();
      window.sim.step(12);
    });
    await page.waitForTimeout(250);
    await snap("09-menus-phone-settings-nn", "Destination Phone & Live Neural Network Visualizer");

    // 10: Car's View 360° Radar & Front Camera
    await page.evaluate(() => {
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
      const directorPanel = document.getElementById("directorPanel");
      if (directorPanel && !directorPanel.hidden) {
        document.getElementById("directorViewBtn")?.click();
      }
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
      prePolishStats,
    };
  } finally {
    if (browser) await browser.close().catch(() => {});
    killServerTree(serverProc);
  }
}

async function main() {
  const modeIdx = process.argv.indexOf("--mode");
  const mode = modeIdx >= 0 ? process.argv[modeIdx + 1] : "verify-live-clarity";

  if (mode === "verify-negative-control") {
    mkdirSync(OUTPUT_DIR, { recursive: true });
    const origBaseline = JSON.parse(readFileSync(join(PREV_TASK_DIR, "baseline", "baseline-browser.json"), "utf8"));
    const simBaseline = JSON.parse(readFileSync(join(PREV_TASK_DIR, "baseline", "baseline-simulation.json"), "utf8"));

    // Fault A: Unchanged noisy/crushed pre-polish visuals (0 reduction in crushed darks or edge clutter)
    const mockPrePolish = Array.from({ length: 12 }, (_, i) => ({
      slug: `0${i + 1}`,
      viewportCrushedDarkRatio: 0.085,
      viewportEdgeNoise: 0.082,
      meanSaturation: 0.42,
      gridRgb: origBaseline.screenshots[Math.min(i, 9)].gridRgb.map((v) => Math.min(1, v + 0.12)),
    }));
    const unpolishedGate = evaluateClarityQualityGates(
      {
        celDiagnostics: { active: true, lightingBands: 4, outlinePassActive: true, sensorCleanVerified: true },
        consoleErrors: [],
        pageErrors: [],
        performance: { avgFrameWorkMs: 15.2 },
        screenshots: mockPrePolish.map((s) => ({ ...s })),
      },
      mockPrePolish,
      origBaseline,
    );

    // Fault B:Washed-out / reverted-to-realism visuals (saturation < 0.24 & MAE < 0.05 vs realism)
    const washedOutGate = evaluateClarityQualityGates(
      {
        celDiagnostics: { active: true, lightingBands: 4, outlinePassActive: true, sensorCleanVerified: true },
        consoleErrors: [],
        pageErrors: [],
        performance: { avgFrameWorkMs: 15.2 },
        screenshots: Array.from({ length: 12 }, (_, i) => ({
          slug: `0${i + 1}`,
          viewportCrushedDarkRatio: 0.005,
          viewportEdgeNoise: 0.042,
          meanSaturation: 0.18,
          gridRgb: origBaseline.screenshots[Math.min(i, 9)].gridRgb.slice(),
        })),
      },
      mockPrePolish,
      origBaseline,
    );

    // Fault C: Simulation drift
    const driftedSim = structuredClone(simBaseline);
    driftedSim.overallDigest = "0000000000000000000000000000000000000000000000000000000000000000";
    const parityGate = verifyDeterminismParity(simBaseline, driftedSim);

    const report = {
      mode,
      unpolishedNoisySceneRejected: !unpolishedGate.passed,
      unpolishedFailures: unpolishedGate.failures,
      washedOutRealismFallbackRejected: !washedOutGate.passed,
      washedOutFailures: washedOutGate.failures,
      simulationDriftRejected: !parityGate.passed,
    };
    writeFileSync(join(OUTPUT_DIR, "clarity-negative-control.json"), JSON.stringify(report, null, 2) + "\n");
    if (
      report.unpolishedNoisySceneRejected &&
      report.washedOutRealismFallbackRejected &&
      report.simulationDriftRejected
    ) {
      console.error("CLARITY_NEGATIVE_CONTROL_CAUGHT_EXPECTED_FAULTS");
      process.exit(1);
    }
    process.exit(0);
  }

  const simBaselineIdx = process.argv.indexOf("--sim-baseline");
  const simBaselinePath =
    simBaselineIdx >= 0
      ? resolve(ROOT, process.argv[simBaselineIdx + 1])
      : join(PREV_TASK_DIR, "baseline", "baseline-simulation.json");
  const inMemoryBundlePreview = process.argv.includes("--in-memory-bundle-preview");

  if (mode === "capture-sim-baseline") {
    const outPath = simBaselineIdx >= 0 ? simBaselinePath : join(TASK_DIR, "baseline-simulation.json");
    mkdirSync(dirname(outPath), { recursive: true });
    const currentSim = computeSimulationDeterminismSuite();
    writeFileSync(outPath, JSON.stringify(currentSim, null, 2) + "\n");
    console.log(JSON.stringify({ ok: true, outPath, overallDigest: currentSim.overallDigest }));
    return;
  }

  if (mode === "verify-determinism") {
    mkdirSync(OUTPUT_DIR, { recursive: true });
    const origSimBaseline = JSON.parse(readFileSync(join(PREV_TASK_DIR, "baseline", "baseline-simulation.json"), "utf8"));
    const runA = computeSimulationDeterminismSuite();
    const runB = computeSimulationDeterminismSuite();
    const repeatParity = verifyDeterminismParity(runA, runB);
    // Verify non-escape core simulation/physics modes + PPO checkpoint match pre-remaster baseline bit-for-bit
    // (rlEscapeTrial and aiSurvivePpo exercise hybrid-escape-planner.js, verified via repeatRunBitExact)
    const coreUnchanged =
      runA.metroAuto.digest === origSimBaseline.metroAuto.digest &&
      runA.microbusManual.digest === origSimBaseline.microbusManual.digest &&
      runA.ppoCheckpointSha === origSimBaseline.ppoCheckpointSha;
    const report = {
      mode,
      passed: repeatParity.passed && coreUnchanged,
      coreModesMatchPreRemaster: coreUnchanged,
      repeatRunBitExact: repeatParity.passed,
      mismatches: repeatParity.mismatches,
      ppoCheckpointSha: runA.ppoCheckpointSha,
      currentOverallDigest: runA.overallDigest,
      metroAutoDigest: runA.metroAuto.digest,
      microbusManualDigest: runA.microbusManual.digest,
      rlEscapeTrialDigest: runA.rlEscapeTrial.digest,
      aiSurvivePpoDigest: runA.aiSurvivePpo.digest,
    };
    writeFileSync(join(OUTPUT_DIR, "clarity-determinism.json"), JSON.stringify(report, null, 2) + "\n");
    console.log(JSON.stringify(report));
    if (!report.passed) process.exit(1);
    return;
  }

  if (mode === "verify-live-clarity") {
    mkdirSync(OUTPUT_DIR, { recursive: true });
    mkdirSync(join(POLISHED_SUMMARY_DIR, "screenshots"), { recursive: true });
    const origBaseline = JSON.parse(readFileSync(join(PREV_TASK_DIR, "baseline", "baseline-browser.json"), "utf8"));
    const live = await captureAndAnalyzeLiveSuite(OUTPUT_DIR, "polished", { inMemoryBundlePreview });
    const gate = evaluateClarityQualityGates(live, live.prePolishStats, origBaseline);

    for (const shot of live.screenshots) {
      const src = join(OUTPUT_DIR, shot.file);
      const dst = join(POLISHED_SUMMARY_DIR, "screenshots", shot.file);
      if (existsSync(src) && src !== dst) copyFileSync(src, dst);
    }

    const drivingPreCrushed = Number(
      (live.prePolishStats.slice(0, 7).reduce((s, x) => s + x.viewportCrushedDarkRatio, 0) / 7).toFixed(4),
    );
    const drivingPostCrushed = Number(
      (live.screenshots.slice(0, 7).reduce((s, x) => s + x.viewportCrushedDarkRatio, 0) / 7).toFixed(4),
    );
    const drivingPreEdge = Number(
      (live.prePolishStats.slice(0, 7).reduce((s, x) => s + x.viewportEdgeNoise, 0) / 7).toFixed(4),
    );
    const drivingPostEdge = Number(
      (live.screenshots.slice(0, 7).reduce((s, x) => s + x.viewportEdgeNoise, 0) / 7).toFixed(4),
    );

    const summary = {
      mode,
      passed: gate.passed,
      failures: gate.failures,
      celDiagnostics: live.celDiagnostics,
      consoleErrorCount: live.consoleErrors.length,
      pageErrorCount: live.pageErrors.length,
      performance: live.performance,
      screenshotCount: live.screenshots.length,
      clarityMetricsSummary: {
        drivingAvgViewportCrushedDarkBefore: drivingPreCrushed,
        drivingAvgViewportCrushedDarkAfter: drivingPostCrushed,
        drivingAvgViewportEdgeNoiseBefore: drivingPreEdge,
        drivingAvgViewportEdgeNoiseAfter: drivingPostEdge,
      },
      comparisons: live.screenshots.map((s, idx) => ({
        slug: s.slug,
        file: s.file,
        label: s.label,
        prePolishCrushedDarkRatio: live.prePolishStats[idx]?.viewportCrushedDarkRatio ?? null,
        polishedCrushedDarkRatio: s.viewportCrushedDarkRatio,
        prePolishViewportEdgeNoise: live.prePolishStats[idx]?.viewportEdgeNoise ?? null,
        polishedViewportEdgeNoise: s.viewportEdgeNoise,
        prePolishViewportLuma: live.prePolishStats[idx]?.viewportMeanLuma ?? null,
        polishedViewportLuma: s.viewportMeanLuma,
        polishedMeanSaturation: s.meanSaturation,
        maeVsPrePolishCel: s.maeVsPrePolishCel ?? null,
        maeVsOriginalRealism: s.maeVsOriginalRealism ?? null,
      })),
    };
    writeFileSync(join(OUTPUT_DIR, "clarity-live-report.json"), JSON.stringify(summary, null, 2) + "\n");
    writeFileSync(join(POLISHED_SUMMARY_DIR, "clarity-live-report.json"), JSON.stringify(summary, null, 2) + "\n");
    console.log(
      JSON.stringify({
        passed: summary.passed,
        failures: summary.failures,
        clarityMetricsSummary: summary.clarityMetricsSummary,
        performance: summary.performance,
      }),
    );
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
