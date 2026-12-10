import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import net from "node:net";
import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import {
  computeSimulationDeterminismSuite,
  verifyDeterminismParity,
} from "./verify-cel-shaded-remaster.mjs";

const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(__dirname, "..");
const TASK_ID = "drive-lowpoly-remaster-v2-fb155453";
const TASK_DIR = resolve(ROOT, ".runtime-proof", TASK_ID);
const BASELINE_DIR = join(TASK_DIR, "baseline");
const CANDIDATES_DIR = join(TASK_DIR, "candidates");
const AFTER_SUMMARY_DIR = join(TASK_DIR, "after");
const DOCS_SHOWCASE_DIR = resolve(ROOT, "docs", "screenshots", "drive-lowpoly-transition");
const OUTPUT_DIR = process.env.PROVE_IT_OUTPUT_DIR
  ? resolve(process.env.PROVE_IT_OUTPUT_DIR)
  : AFTER_SUMMARY_DIR;

export const REQUIRED_CANDIDATE_IDS = Object.freeze([
  "clean-daylight",
  "warm-golden-hour",
  "balanced-warm-cool",
]);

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

export function computeGridMae(a, b) {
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
    let rSum = 0;
    let gSum = 0;
    let bSum = 0;
    let count = 0;

    // Central gameplay viewport region [20%..80% X, 16%..78% Y] excludes HUD chrome
    const vpX0 = Math.floor(width * 0.20);
    const vpX1 = Math.floor(width * 0.80);
    const vpY0 = Math.floor(height * 0.16);
    const vpY1 = Math.floor(height * 0.78);
    let vpCrushedDark = 0;
    let vpBlownWhite = 0;
    let vpEdgeSum = 0;
    let vpLumaSum = 0;
    let vpSatSum = 0;
    let vpCount = 0;

    // Horizon / sky band [16%..34% Y] vs foreground road band [58%..78% Y] for atmospheric depth & road clarity
    const skyY0 = Math.floor(height * 0.16);
    const skyY1 = Math.floor(height * 0.34);
    const roadY0 = Math.floor(height * 0.58);
    const roadY1 = Math.floor(height * 0.78);
    let skyLumaSum = 0;
    let skyCount = 0;
    let roadLumaSum = 0;
    let roadEdgeSum = 0;
    let roadCount = 0;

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
        rSum += r;
        gSum += g;
        bSum += b;
        count++;

        if (x >= vpX0 && x <= vpX1 && y >= vpY0 && y <= vpY1) {
          vpCount++;
          vpLumaSum += luma;
          vpSatSum += sat;
          vpEdgeSum += grad;
          if (luma < 0.08) vpCrushedDark++;
          if (luma > 0.985) vpBlownWhite++;
          if (y >= skyY0 && y <= skyY1) {
            skyLumaSum += luma;
            skyCount++;
          }
          if (y >= roadY0 && y <= roadY1) {
            roadLumaSum += luma;
            roadEdgeSum += grad;
            roadCount++;
          }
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
      meanR: Number((rSum / Math.max(1, count)).toFixed(4)),
      meanG: Number((gSum / Math.max(1, count)).toFixed(4)),
      meanB: Number((bSum / Math.max(1, count)).toFixed(4)),
      viewportMeanLuma: Number((vpLumaSum / Math.max(1, vpCount)).toFixed(4)),
      viewportMeanSaturation: Number((vpSatSum / Math.max(1, vpCount)).toFixed(4)),
      viewportCrushedDarkRatio: Number((vpCrushedDark / Math.max(1, vpCount)).toFixed(4)),
      viewportBlownWhiteRatio: Number((vpBlownWhite / Math.max(1, vpCount)).toFixed(4)),
      viewportEdgeNoise: Number((vpEdgeSum / Math.max(1, vpCount)).toFixed(4)),
      skyMeanLuma: Number((skyLumaSum / Math.max(1, skyCount)).toFixed(4)),
      roadMeanLuma: Number((roadLumaSum / Math.max(1, roadCount)).toFixed(4)),
      roadEdgeNoise: Number((roadEdgeSum / Math.max(1, roadCount)).toFixed(4)),
      gridRgb,
    };
  }, b64);
}

async function withLiveGamePage(fn) {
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
    const context = await browser.newContext({
      viewport: { width: 1440, height: 900 },
      deviceScaleFactor: 1,
    });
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

    return await fn({ page, consoleErrors, pageErrors, baseUrl });
  } finally {
    if (browser) {
      await browser.close().catch(() => {});
    }
    killServerTree(serverProc);
  }
}

async function captureTenCanonicalViews(page, screenshotDir, prefix) {
  mkdirSync(screenshotDir, { recursive: true });
  const screenshots = [];

  const snap = async (slug, label) => {
    await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
    const fileName = `${prefix}-${slug}.png`;
    const outPath = join(screenshotDir, fileName);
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
      meanR: stats.meanR,
      meanG: stats.meanG,
      meanB: stats.meanB,
      viewportMeanLuma: stats.viewportMeanLuma,
      viewportMeanSaturation: stats.viewportMeanSaturation,
      viewportCrushedDarkRatio: stats.viewportCrushedDarkRatio,
      viewportBlownWhiteRatio: stats.viewportBlownWhiteRatio,
      viewportEdgeNoise: stats.viewportEdgeNoise,
      skyMeanLuma: stats.skyMeanLuma,
      roadMeanLuma: stats.roadMeanLuma,
      roadEdgeNoise: stats.roadEdgeNoise,
      mainCalls: diag.mainCalls,
      mainTriangles: diag.mainTriangles,
      lastFrameWorkMs: Number((diag.lastFrameWorkMs ?? 0).toFixed(3)),
      gridRgb: stats.gridRgb,
    });
  };

  // Pause first and let any in-flight initial vision frame settle before deterministic seed reset
  await page.evaluate(() => {
    window.sim.pause(true);
  });
  await page.waitForTimeout(240);
  await page.evaluate(() => {
    window.sim.setFreeCameraShot(null);
    window.sim.reset({ ...window.sim.world.config, seed: "cairo-42" });
    window.sim.pause(true);
    window.sim.step(24);
  });
  await page.waitForTimeout(220);

  // 01: Dense urban traffic (King Long Microbus + Cairo avenue traffic + HUD)
  await snap("01-dense-urban-traffic", "Dense Urban Traffic & King Long Microbus on Cairo Avenue");

  // 02: Close-up vehicle hero view (Sculpted Jetour T2 SUV 3/4 front-quarter close-up)
  await page.evaluate(() => {
    window.sim.command({ type: "stop" });
    window.sim.world.player.speed = 0;
    window.sim.world.player.signedSpeed = 0;
    window.sim.command({ type: "player-vehicle", model: "jetour-t2" });
    window.sim.step(6);
    const p = window.sim.world.player;
    const h = p.heading ?? 0;
    const ux = Math.sin(h), uz = Math.cos(h);
    const rx = uz, rz = -ux;
    const py = 0.12 + (window.sim.world.terrainElevationAt?.(p.x, p.z) ?? 0);
    window.sim.setFreeCameraShot({
      pos: { x: p.x + ux * 4.9 + rx * 3.1, y: py + 1.55, z: p.z + uz * 4.9 + rz * 3.1 },
      lookAt: { x: p.x - ux * 0.2, y: py + 0.88, z: p.z - uz * 0.2 },
    });
  });
  await page.waitForTimeout(220);
  await snap("02-closeup-vehicle-hero", "Close-Up 3/4 Hero View of Sculpted Low-Poly SUV & Surrounding Traffic");

  // 03: Overhead city view (Miniature Cairo urban block, rooftops, roads & palm avenues)
  await page.evaluate(() => {
    const p = window.sim.world.player;
    const py = 0.12 + (window.sim.world.terrainElevationAt?.(p.x, p.z) ?? 0);
    window.sim.setFreeCameraShot({
      pos: { x: p.x - 42, y: py + 58, z: p.z - 54 },
      lookAt: { x: p.x + 18, y: py + 2.0, z: p.z + 32 },
    });
  });
  await page.waitForTimeout(220);
  await snap("03-overhead-city-view", "Overhead Miniature Cairo City View, Architecture, Rooftops & Road Hierarchy");

  // 04: Intersections & traffic signals
  await page.evaluate(() => {
    window.sim.setFreeCameraShot(null);
    const firstPlaceBtn = document.querySelector("#phonePlaces button");
    if (firstPlaceBtn) firstPlaceBtn.click();
    else window.sim.command({ type: "destination", placeId: "market" });
    window.sim.command({ type: "mode", mode: "auto" });
    window.sim.step(52);
    const p = window.sim.world.player;
    const h = p.heading ?? 0;
    const ux = Math.sin(h), uz = Math.cos(h);
    const py = 0.12 + (window.sim.world.terrainElevationAt?.(p.x, p.z) ?? 0);
    window.sim.setFreeCameraShot({
      pos: { x: p.x - ux * 13.5 + uz * 5.2, y: py + 5.8, z: p.z - uz * 13.5 - ux * 5.2 },
      lookAt: { x: p.x + ux * 18.0, y: py + 1.4, z: p.z + uz * 18.0 },
    });
  });
  await page.waitForTimeout(220);
  await snap("04-intersection-and-signals", "Cairo Multi-Avenue Intersection, Crosswalks, Curbs, Storefronts & Signals");

  // 05: Self-driving mode (Follow camera + 3D route ribbon + Front RGB camera inset)
  await page.evaluate(() => {
    window.sim.setFreeCameraShot(null);
    window.sim.step(24);
  });
  await page.waitForTimeout(220);
  await snap("05-self-driving-mode", "Self-Driving Mode with Route Ribbon, Avoidance Arc & Clean Front RGB Camera");

  // 06: Pedestrian-heavy street (+20 Pedestrians Ahead & crosswalk readability)
  await page.evaluate(() => {
    window.sim.pause(false);
    if (document.getElementById("pursuitPanelHost")?.hidden) {
      document.getElementById("pakoBtn")?.click();
    }
  });
  await page.waitForTimeout(180);
  await page.evaluate(() => {
    const levelSel = document.getElementById("pursuitLevel");
    if (levelSel) {
      levelSel.value = "3";
      levelSel.dispatchEvent(new Event("change", { bubbles: true }));
    }
  });
  await page.waitForTimeout(140);
  await page.evaluate(() => {
    document.getElementById("pursuitRunBtn")?.click();
  });
  await page.waitForFunction(
    () => document.getElementById("chaseBar") && !document.getElementById("chaseBar").hidden,
    null,
    { timeout: 6000 },
  );
  await page.evaluate(() => {
    window.sim.pause(true);
    if (document.getElementById("pursuitPanelHost") && !document.getElementById("pursuitPanelHost").hidden) {
      document.getElementById("pakoBtn")?.click();
    }
    window.sim.spawnCrowdAhead(20);
    window.sim.step(38);
  });
  await page.waitForTimeout(220);
  await snap("06-pedestrian-heavy-street", "Pedestrian-Heavy Street with +20 Crowd, Crosswalk Contrast & Forecast Ghosts");

  // 07: Police pursuit 5-star action + Nitro
  await page.evaluate(() => {
    document.getElementById("stopChaseBtn")?.click();
    window.sim.pause(false);
  });
  await page.waitForTimeout(220);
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
  await page.waitForTimeout(140);
  await page.evaluate(() => {
    document.getElementById("pursuitRunBtn")?.click();
  });
  await page.waitForFunction(
    () => document.getElementById("chaseBar") && !document.getElementById("chaseBar").hidden,
    null,
    { timeout: 6000 },
  );
  await page.evaluate(() => {
    window.sim.pause(true);
    if (document.getElementById("pursuitPanelHost") && !document.getElementById("pursuitPanelHost").hidden) {
      document.getElementById("pakoBtn")?.click();
    }
    window.sim.step(82);
  });
  await page.waitForTimeout(220);
  await snap("07-police-pursuit-5star", "5-Star Police Pursuit with Egyptian Cruisers, Lightbars, Chase HUD & Dust/Smoke");

  // 08: AI Survive 20-vehicle siege
  await page.evaluate(() => {
    document.getElementById("stopChaseBtn")?.click();
    window.sim.scenarioControl.launchScenario({
      scenario: "pincer-crossfire",
      seed: "cairo-42:survive",
      inCity: true,
      skipIntro: false,
    });
  });
  await page.waitForTimeout(280);
  await snap("08-ai-survive-siege", "AI Survive 360 Intro & 20-Vehicle Tactical Police Siege");

  // Cleanly end chase at compact viewport (verifies HUD pointer hit-target stays unobstructed)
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

  // 09: Director View 6-Camera Wall
  await page.click("#directorViewBtn");
  await page.waitForSelector("#directorPanel:not([hidden])", { timeout: 10000 });
  await page.waitForTimeout(420);
  await snap("09-director-view", "Director View 6-Camera Wall, Optical Zooms & Timeline Scrubber");

  // 10: Neural Network & Technical Interfaces (Phone + PPO Synaptic Graph + Car's View)
  await page.evaluate(() => {
    if (document.getElementById("directorPanel") && !document.getElementById("directorPanel").hidden) {
      document.getElementById("directorViewBtn")?.click();
    }
    if (document.getElementById("inGamePhone")?.hidden) document.getElementById("phoneToggleBtn")?.click();
    if (document.getElementById("neuralNetPanel")?.hidden) document.getElementById("neuralNetBtn")?.click();
    window.sim.step(12);
  });
  await page.waitForTimeout(240);
  await snap("10-neural-net-and-tech-ui", "Live Neural Network Graph, Destination Phone & Automotive Instrument UI");

  // Close overlays and measure steady-state rendering performance across 50 live frames
  await page.evaluate(() => {
    if (document.getElementById("inGamePhone") && !document.getElementById("inGamePhone").hidden) {
      document.getElementById("phoneToggleBtn")?.click();
    }
    if (document.getElementById("neuralNetPanel") && !document.getElementById("neuralNetPanel").hidden) {
      document.getElementById("neuralNetBtn")?.click();
    }
    window.sim.pause(false);
  });
  const perfSamples = await page.evaluate(async () => {
    const workMs = [];
    const calls = [];
    const tris = [];
    for (let i = 0; i < 50; i++) {
      await new Promise((r) => requestAnimationFrame(r));
      const d = window.sim.renderDiagnostics();
      workMs.push(d.lastFrameWorkMs ?? 0);
      calls.push(d.mainCalls ?? 0);
      tris.push(d.mainTriangles ?? 0);
    }
    const avg = (arr) => arr.reduce((a, b) => a + b, 0) / Math.max(1, arr.length);
    const sorted = [...workMs].sort((a, b) => a - b);
    const p95 = sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * 0.95))] ?? 0;
    return {
      avgFrameWorkMs: Number(avg(workMs).toFixed(3)),
      p95FrameWorkMs: Number(p95.toFixed(3)),
      avgMainCalls: Math.round(avg(calls)),
      avgMainTriangles: Math.round(avg(tris)),
    };
  });

  // Ensure front sensor capture runs cleanly and verify real sensor framebuffer RGB pixels & overlay isolation
  await page.evaluate(() => {
    if (document.getElementById("driveSense")?.hidden) document.getElementById("driveSenseBtn")?.click();
  });
  await page.waitForTimeout(260);
  const visualDiag = await page.evaluate(() => {
    const driveDiag = typeof window.sim.driveVisualDiagnostics === "function"
      ? window.sim.driveVisualDiagnostics()
      : null;
    const celDiag = typeof window.sim.celRemasterDiagnostics === "function"
      ? window.sim.celRemasterDiagnostics()
      : null;
    const overlayProbe = typeof window.sim.routeAndTrajectoryDiagnostics === "function"
      ? window.sim.routeAndTrajectoryDiagnostics()
      : null;
    const preview = typeof window.sim.readCameraPreviewPixels === "function"
      ? window.sim.readCameraPreviewPixels()
      : null;
    let sensorPixelsValid = false;
    if (preview && preview.pixels && preview.pixels.length >= 16) {
      let minL = 255, maxL = 0, nonZero = 0;
      for (let i = 0; i < preview.pixels.length; i += 64) {
        const l = (preview.pixels[i] + preview.pixels[i + 1] + preview.pixels[i + 2]) / 3;
        if (l > 1) nonZero++;
        if (l < minL) minL = l;
        if (l > maxL) maxL = l;
      }
      sensorPixelsValid = nonZero > 10 && maxL - minL >= 12;
    }
    if (driveDiag) {
      driveDiag.sensorCleanVerified = Boolean(
        driveDiag.sensorCleanVerified &&
        overlayProbe?.sensorOverlaysClean &&
        sensorPixelsValid,
      );
      driveDiag.sensorFramebufferVerified = sensorPixelsValid;
    }
    return { driveDiag, celDiag };
  });

  return { screenshots, performance: perfSamples, visualDiag };
}

async function runCandidateExperiment(targetDir) {
  mkdirSync(targetDir, { recursive: true });
  return withLiveGamePage(async ({ page, consoleErrors, pageErrors }) => {
    const supported = await page.evaluate(
      () => typeof window.sim.setVisualCandidate === "function" && typeof window.sim.listVisualCandidates === "function",
    );
    if (!supported) {
      throw new Error("window.sim.setVisualCandidate / listVisualCandidates is not implemented yet.");
    }
    const initialDefaultCandidate = await page.evaluate(() =>
      typeof window.sim.getVisualCandidate === "function" ? window.sim.getVisualCandidate() : null,
    );
    const listedCandidates = await page.evaluate(() => window.sim.listVisualCandidates());
    const candidateResults = [];

    for (const candidateId of REQUIRED_CANDIDATE_IDS) {
      const candDir = join(targetDir, candidateId);
      mkdirSync(candDir, { recursive: true });

      // Identical deterministic seed, tick, and camera positions for every candidate!
      await page.evaluate((cid) => {
        window.sim.setFreeCameraShot(null);
        window.sim.reset({ ...window.sim.world.config, seed: "cairo-42" });
        window.sim.command({ type: "player-vehicle", model: "jetour-t2" });
        window.sim.command({ type: "destination", placeId: "market" });
        window.sim.command({ type: "mode", mode: "auto" });
        window.sim.pause(true);
        window.sim.step(36);
        window.sim.setVisualCandidate(cid);
      }, candidateId);
      await page.waitForTimeout(200);

      const scenes = [];
      const captureCandScene = async (slug, label, setupFn) => {
        if (setupFn) {
          await page.evaluate(setupFn);
          await page.waitForTimeout(180);
        }
        await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
        const file = `${candidateId}-${slug}.png`;
        const buf = await page.screenshot({ path: join(candDir, file), type: "png" });
        const stats = await analyzeScreenshot(page, buf);
        const diag = await page.evaluate(() => window.sim.renderDiagnostics());
        scenes.push({
          slug,
          file,
          label,
          ...stats,
          mainCalls: diag.mainCalls,
          mainTriangles: diag.mainTriangles,
          lastFrameWorkMs: Number((diag.lastFrameWorkMs ?? 0).toFixed(3)),
        });
      };

      await captureCandScene("01-avenue-cruising", "Avenue Cruising & Cairo Architecture", () => {
        window.sim.setFreeCameraShot(null);
      });

      await captureCandScene("02-vehicle-closeup", "Hero SUV & Traffic Silhouette Readability", () => {
        const p = window.sim.world.player;
        const h = p.heading ?? 0;
        const ux = Math.sin(h), uz = Math.cos(h);
        const rx = uz, rz = -ux;
        const py = 0.12 + (window.sim.world.terrainElevationAt?.(p.x, p.z) ?? 0);
        window.sim.setFreeCameraShot({
          pos: { x: p.x + ux * 5.0 + rx * 3.2, y: py + 1.6, z: p.z + uz * 5.0 + rz * 3.2 },
          lookAt: { x: p.x - ux * 0.2, y: py + 0.85, z: p.z - uz * 0.2 },
        });
      });

      await captureCandScene("03-overhead-corridor", "Overhead Intersection, Shadow & Road Readability", () => {
        const p = window.sim.world.player;
        const py = 0.12 + (window.sim.world.terrainElevationAt?.(p.x, p.z) ?? 0);
        window.sim.setFreeCameraShot({
          pos: { x: p.x - 28, y: py + 38, z: p.z - 34 },
          lookAt: { x: p.x + 10, y: py + 1.2, z: p.z + 18 },
        });
      });

      // Measure 30 live frames on this candidate
      const perf = await page.evaluate(async () => {
        window.sim.setFreeCameraShot(null);
        window.sim.pause(false);
        const ms = [];
        for (let i = 0; i < 30; i++) {
          await new Promise((r) => requestAnimationFrame(r));
          ms.push(window.sim.renderDiagnostics().lastFrameWorkMs ?? 0);
        }
        window.sim.pause(true);
        return Number((ms.reduce((a, b) => a + b, 0) / ms.length).toFixed(3));
      });

      // Compute composite objective #DRIVE readability & atmosphere score
      const avgCrushed = scenes.reduce((s, x) => s + x.viewportCrushedDarkRatio, 0) / scenes.length;
      const avgBlown = scenes.reduce((s, x) => s + x.viewportBlownWhiteRatio, 0) / scenes.length;
      const avgRoadNoise = scenes.reduce((s, x) => s + x.roadEdgeNoise, 0) / scenes.length;
      const avgAtmosDepth = scenes.reduce((s, x) => s + Math.max(0, x.skyMeanLuma - x.roadMeanLuma), 0) / scenes.length;
      const avgSat = scenes.reduce((s, x) => s + x.viewportMeanSaturation, 0) / scenes.length;
      const orangeCastPenalty = scenes.reduce((s, x) => s + Math.max(0, (x.meanR - x.meanB) - 0.16), 0) / scenes.length;

      // Balanced saturation (~0.28..0.38), clean calm road, zero crushed/blown regions, clear atmospheric depth, zero orange wash
      const satBalanceScore = 1 - Math.min(1, Math.abs(avgSat - 0.31) * 2.4);
      const readabilityScore = Number((
        0.28 * satBalanceScore +
        0.24 * (1 - Math.min(1, avgRoadNoise * 8.5)) +
        0.20 * (1 - Math.min(1, (avgCrushed + avgBlown) * 14)) +
        0.16 * Math.min(1, avgAtmosDepth / 0.28) +
        0.12 * (1 - Math.min(1, orangeCastPenalty * 5.0))
      ).toFixed(4));

      candidateResults.push({
        id: candidateId,
        avgFrameWorkMs: perf,
        avgCrushedDarkRatio: Number(avgCrushed.toFixed(4)),
        avgBlownWhiteRatio: Number(avgBlown.toFixed(4)),
        avgRoadEdgeNoise: Number(avgRoadNoise.toFixed(4)),
        avgAtmosphericDepthDelta: Number(avgAtmosDepth.toFixed(4)),
        avgViewportSaturation: Number(avgSat.toFixed(4)),
        orangeCastPenalty: Number(orangeCastPenalty.toFixed(4)),
        compositeScore: readabilityScore,
        scenes: scenes.map(({ gridRgb, ...rest }) => rest),
        _grids: scenes.map((s) => s.gridRgb),
      });
    }

    // Compute pairwise visual distinctness between the 3 candidates
    const pairwiseMae = {};
    for (let i = 0; i < candidateResults.length; i++) {
      for (let j = i + 1; j < candidateResults.length; j++) {
        const a = candidateResults[i];
        const b = candidateResults[j];
        let maeSum = 0;
        for (let k = 0; k < a._grids.length; k++) {
          maeSum += computeGridMae(a._grids[k], b._grids[k]);
        }
        pairwiseMae[`${a.id}__vs__${b.id}`] = Number((maeSum / a._grids.length).toFixed(4));
      }
    }
    for (const c of candidateResults) delete c._grids;

    const ranked = [...candidateResults].sort((a, b) => b.compositeScore - a.compositeScore);
    if (initialDefaultCandidate) {
      await page.evaluate((cid) => window.sim.setVisualCandidate(cid), initialDefaultCandidate);
    }
    const defaultCandidate = await page.evaluate(() =>
      typeof window.sim.getVisualCandidate === "function" ? window.sim.getVisualCandidate() : null,
    );

    const report = {
      generatedAt: new Date().toISOString(),
      listedCandidates,
      defaultCandidate,
      recommendedWinner: ranked[0]?.id ?? null,
      pairwiseMae,
      candidates: candidateResults,
      consoleErrors,
      pageErrors,
    };
    writeFileSync(join(targetDir, "candidates-comparison.json"), JSON.stringify(report, null, 2) + "\n");
    return report;
  });
}

export function evaluateDriveTransitionGates({
  afterReport,
  baselineReport,
  candidateReport,
  determinismParity,
  injectedFault = null,
}) {
  const failures = [];

  const driveDiag = afterReport?.visualDiag?.driveDiag ?? null;
  const effectiveDiag = injectedFault === "outline-regression"
    ? { ...(driveDiag || {}), styleId: "anime-cel-legacy", outlinedMeshes: 48, outlinePassActive: true }
    : injectedFault === "sensor-leak"
      ? { ...(driveDiag || {}), sensorCleanVerified: false }
      : driveDiag;

  if (!determinismParity?.passed) {
    failures.push(`simulation/RL determinism parity failed: ${(determinismParity?.mismatches || []).join("; ")}`);
  }
  if (!effectiveDiag || effectiveDiag.styleId !== "drive-cinematic-lowpoly-v1") {
    failures.push(`expected driveDiag.styleId === "drive-cinematic-lowpoly-v1", got ${effectiveDiag?.styleId}`);
  }
  if ((effectiveDiag?.outlinedMeshes ?? 999) !== 0) {
    failures.push(`heavy black inverted-hull outlines must be 0, got ${effectiveDiag?.outlinedMeshes}`);
  }
  if (effectiveDiag?.outlinePassActive !== false) {
    failures.push(`screen-space graphic-novel ink outline pass must be disabled, got ${effectiveDiag?.outlinePassActive}`);
  }
  if (effectiveDiag?.sensorCleanVerified !== true) {
    failures.push("visionCamera / frontCamera sensorCleanVerified isolation was not verified");
  }
  if ((afterReport?.consoleErrors?.length ?? 1) !== 0) {
    failures.push(`consoleErrors must be empty, got ${afterReport?.consoleErrors?.length}`);
  }
  if ((afterReport?.pageErrors?.length ?? 1) !== 0) {
    failures.push(`pageErrors must be empty, got ${afterReport?.pageErrors?.length}`);
  }

  const shots = afterReport?.screenshots ?? [];
  if (shots.length < 10) {
    failures.push(`expected >= 10 canonical acceptance screenshots, got ${shots.length}`);
  }

  // Verify substantial visual transformation vs cel-shaded baseline across driving scenes (0..7)
  if (baselineReport?.screenshots?.length >= 8 && shots.length >= 8) {
    let transformedCount = 0;
    for (let i = 0; i < 8; i++) {
      const mae = computeGridMae(shots[i].gridRgb, baselineReport.screenshots[i].gridRgb);
      shots[i].maeVsCelBaseline = Number(mae.toFixed(4));
      if (mae >= 0.035) transformedCount++;
    }
    if (transformedCount < 7) {
      failures.push(`insufficient visual transformation vs cel-shaded baseline: only ${transformedCount}/8 driving scenes have MAE >= 0.035`);
    }
  } else {
    failures.push("missing pre-change cel-shaded baseline screenshots for before/after comparison");
  }

  // Verify shadow readability, non-blown highlights, and natural color balance (not orange/brown/gray filter)
  const drivingShots = shots.slice(0, 8);
  if (drivingShots.length >= 8) {
    const avgCrushed = drivingShots.reduce((s, x) => s + x.viewportCrushedDarkRatio, 0) / drivingShots.length;
    const avgSat = drivingShots.reduce((s, x) => s + x.viewportMeanSaturation, 0) / drivingShots.length;
    const avgColorCast = drivingShots.reduce((s, x) => s + Math.abs(x.meanR - x.meanB), 0) / drivingShots.length;
    if (avgCrushed > 0.045) {
      failures.push(`excessive crushed black shadows: avg viewportCrushedDarkRatio=${avgCrushed.toFixed(4)} > 0.045`);
    }
    if (avgSat < 0.14 || avgSat > 0.54) {
      failures.push(`unbalanced scene saturation: avg viewportMeanSaturation=${avgSat.toFixed(4)} outside [0.14, 0.54]`);
    }
    if (avgColorCast > 0.24) {
      failures.push(`excessive monochrome/orange color cast: avg |meanR - meanB|=${avgColorCast.toFixed(4)} > 0.24`);
    }
  }

  // Verify 3 rendering candidates were evaluated and are genuinely distinct
  if (!candidateReport || (candidateReport.candidates?.length ?? 0) < 3) {
    failures.push("mandatory 3-candidate visual comparison report is missing or incomplete");
  } else {
    for (const [pair, mae] of Object.entries(candidateReport.pairwiseMae || {})) {
      if (mae < 0.012) {
        failures.push(`rendering candidates ${pair} are not meaningfully distinct (MAE=${mae} < 0.012)`);
      }
    }
    if (!REQUIRED_CANDIDATE_IDS.includes(candidateReport.defaultCandidate)) {
      failures.push(`defaultCandidate (${candidateReport.defaultCandidate}) must be one of the 3 evaluated candidates`);
    }
  }

  const avgMs = afterReport?.performance?.avgFrameWorkMs;
  if (!Number.isFinite(avgMs) || avgMs > 30) {
    failures.push(`unacceptable frame work time: ${avgMs} ms (must be <= 30 ms)`);
  }

  return {
    passed: failures.length === 0,
    failures,
  };
}

async function main() {
  const args = process.argv.slice(2);
  const faultIdx = args.indexOf("--inject-fault");
  const injectedFault = faultIdx >= 0 ? args[faultIdx + 1] : null;

  if (args.includes("--inject-fault")) {
    mkdirSync(OUTPUT_DIR, { recursive: true });
    const negEval = evaluateDriveTransitionGates({
      afterReport: {
        consoleErrors: [],
        pageErrors: [],
        performance: { avgFrameWorkMs: 8.5 },
        visualDiag: {
          driveDiag: {
            styleId: "drive-cinematic-lowpoly-v1",
            outlinedMeshes: 0,
            outlinePassActive: false,
            sensorCleanVerified: true,
          },
        },
        screenshots: new Array(10).fill({
          viewportCrushedDarkRatio: 0.01,
          viewportMeanSaturation: 0.28,
          meanR: 0.48,
          meanB: 0.44,
          gridRgb: new Array(24 * 16 * 3).fill(0.5),
        }),
      },
      baselineReport: {
        screenshots: new Array(10).fill({
          gridRgb: new Array(24 * 16 * 3).fill(0.3),
        }),
      },
      candidateReport: {
        defaultCandidate: "balanced-warm-cool",
        candidates: [{ id: "clean-daylight" }, { id: "warm-golden-hour" }, { id: "balanced-warm-cool" }],
        pairwiseMae: { a: 0.04, b: 0.05, c: 0.03 },
      },
      determinismParity: { passed: true, mismatches: [] },
      injectedFault,
    });
    const out = {
      injectedFault,
      detectedFailure: !negEval.passed,
      failures: negEval.failures,
    };
    writeFileSync(join(OUTPUT_DIR, "neg-drive-remaster.json"), JSON.stringify(out, null, 2) + "\n");
    console.error(`NEGATIVE_CONTROL_DETECTED: ${negEval.failures.join(" | ")}`);
    process.exit(negEval.passed ? 0 : 1);
  }

  if (args.includes("--capture-baseline")) {
    mkdirSync(BASELINE_DIR, { recursive: true });
    const baselineShotDir = join(BASELINE_DIR, "screenshots");
    const determinism = computeSimulationDeterminismSuite();
    const live = await withLiveGamePage(async ({ page, consoleErrors, pageErrors }) => {
      const res = await captureTenCanonicalViews(page, baselineShotDir, "before");
      return { ...res, consoleErrors, pageErrors };
    });
    assert.equal(live.consoleErrors.length, 0, `Baseline console errors: ${live.consoleErrors.join("; ")}`);
    assert.equal(live.pageErrors.length, 0, `Baseline page errors: ${live.pageErrors.join("; ")}`);

    const report = {
      capturedAt: new Date().toISOString(),
      stage: "cel-shaded-baseline",
      determinism,
      performance: live.performance,
      visualDiag: live.visualDiag,
      consoleErrors: live.consoleErrors,
      pageErrors: live.pageErrors,
      screenshots: live.screenshots,
    };
    writeFileSync(join(BASELINE_DIR, "baseline-report.json"), JSON.stringify(report, null, 2) + "\n");

    // Mirror baseline PNGs into docs/screenshots/drive-lowpoly-transition/before for side-by-side documentation
    const docsBefore = join(DOCS_SHOWCASE_DIR, "before");
    mkdirSync(docsBefore, { recursive: true });
    for (const s of live.screenshots) {
      copyFileSync(join(baselineShotDir, s.file), join(docsBefore, s.file));
    }
    console.log(JSON.stringify({
      status: "BASELINE_CAPTURED",
      screenshots: live.screenshots.length,
      avgFrameWorkMs: live.performance.avgFrameWorkMs,
    }, null, 2));
    return;
  }

  if (args.includes("--compare-candidates")) {
    const candReport = await runCandidateExperiment(CANDIDATES_DIR);
    const docsCand = join(DOCS_SHOWCASE_DIR, "candidates");
    mkdirSync(docsCand, { recursive: true });
    for (const cid of REQUIRED_CANDIDATE_IDS) {
      for (const s of candReport.candidates.find((c) => c.id === cid)?.scenes ?? []) {
        copyFileSync(join(CANDIDATES_DIR, cid, s.file), join(docsCand, s.file));
      }
    }
    console.log(JSON.stringify({
      status: "CANDIDATES_COMPARED",
      recommendedWinner: candReport.recommendedWinner,
      defaultCandidate: candReport.defaultCandidate,
      pairwiseMae: candReport.pairwiseMae,
    }, null, 2));
    return;
  }

  // Default: full verification pass (--verify)
  mkdirSync(OUTPUT_DIR, { recursive: true });
  const checkBuild = spawnSync(process.execPath, ["scripts/build-dashboard.js", "--check"], {
    cwd: ROOT,
    encoding: "utf8",
  });
  if (checkBuild.status !== 0) {
    throw new Error(`Dashboard bundle check failed: ${checkBuild.stderr || checkBuild.stdout}`);
  }

  const baselinePath = join(BASELINE_DIR, "baseline-report.json");
  if (!existsSync(baselinePath)) {
    throw new Error(`Missing baseline report at ${baselinePath}; run --capture-baseline first.`);
  }
  const baselineReport = JSON.parse(readFileSync(baselinePath, "utf8"));

  // Re-run simulation & RL determinism suite and compare against baseline
  const afterDeterminism = computeSimulationDeterminismSuite();
  const determinismParity = verifyDeterminismParity(baselineReport.determinism, afterDeterminism);

  // Run or load current 3-candidate comparison
  const candidateReport = await runCandidateExperiment(CANDIDATES_DIR);
  const docsCand = join(DOCS_SHOWCASE_DIR, "candidates");
  mkdirSync(docsCand, { recursive: true });
  for (const cid of REQUIRED_CANDIDATE_IDS) {
    for (const s of candidateReport.candidates.find((c) => c.id === cid)?.scenes ?? []) {
      copyFileSync(join(CANDIDATES_DIR, cid, s.file), join(docsCand, s.file));
      copyFileSync(join(CANDIDATES_DIR, cid, s.file), join(OUTPUT_DIR, s.file));
    }
  }

  // Capture all 10 canonical AFTER views
  const afterShotDir = join(OUTPUT_DIR, "screenshots");
  const liveAfter = await withLiveGamePage(async ({ page, consoleErrors, pageErrors }) => {
    const res = await captureTenCanonicalViews(page, afterShotDir, "after");
    return { ...res, consoleErrors, pageErrors };
  });

  const afterReport = {
    verifiedAt: new Date().toISOString(),
    stage: "drive-cinematic-lowpoly-after",
    performance: liveAfter.performance,
    baselinePerformance: baselineReport.performance,
    visualDiag: liveAfter.visualDiag,
    consoleErrors: liveAfter.consoleErrors,
    pageErrors: liveAfter.pageErrors,
    screenshots: liveAfter.screenshots,
  };

  const gate = evaluateDriveTransitionGates({
    afterReport,
    baselineReport,
    candidateReport,
    determinismParity,
  });

  // Copy after screenshots to OUTPUT_DIR root (for flat Prove It artifact globbing) and docs/screenshots
  const docsAfter = join(DOCS_SHOWCASE_DIR, "after");
  mkdirSync(docsAfter, { recursive: true });
  for (const s of liveAfter.screenshots) {
    copyFileSync(join(afterShotDir, s.file), join(OUTPUT_DIR, s.file));
    copyFileSync(join(afterShotDir, s.file), join(docsAfter, s.file));
  }

  const summary = {
    passed: gate.passed,
    failures: gate.failures,
    consoleErrors: liveAfter.consoleErrors,
    pageErrors: liveAfter.pageErrors,
    styleId: liveAfter.visualDiag?.driveDiag?.styleId ?? null,
    selectedCandidate: candidateReport.defaultCandidate,
    recommendedCandidate: candidateReport.recommendedWinner,
    candidatePairwiseMae: candidateReport.pairwiseMae,
    outlinedMeshes: liveAfter.visualDiag?.driveDiag?.outlinedMeshes ?? null,
    outlinePassActive: liveAfter.visualDiag?.driveDiag?.outlinePassActive ?? null,
    sensorCleanVerified: liveAfter.visualDiag?.driveDiag?.sensorCleanVerified ?? null,
    determinismParityPassed: determinismParity.passed,
    ppoCheckpointSha256: afterDeterminism.ppoCheckpointSha,
    baselineAvgFrameWorkMs: baselineReport.performance?.avgFrameWorkMs ?? null,
    afterAvgFrameWorkMs: liveAfter.performance.avgFrameWorkMs,
    afterP95FrameWorkMs: liveAfter.performance.p95FrameWorkMs,
    afterAvgMainCalls: liveAfter.performance.avgMainCalls,
    afterAvgMainTriangles: liveAfter.performance.avgMainTriangles,
    screenshotCount: liveAfter.screenshots.length,
    candidateCount: candidateReport.candidates.length,
    beforeVsAfterSceneMetrics: liveAfter.screenshots.map((s, idx) => {
      const b = baselineReport.screenshots[idx];
      return {
        slug: s.slug,
        label: s.label,
        maeVsCelBaseline: s.maeVsCelBaseline ?? null,
        beforeCrushedDark: b?.viewportCrushedDarkRatio ?? null,
        afterCrushedDark: s.viewportCrushedDarkRatio,
        beforeRoadEdgeNoise: b?.roadEdgeNoise ?? null,
        afterRoadEdgeNoise: s.roadEdgeNoise,
        beforeSaturation: b?.viewportMeanSaturation ?? null,
        afterSaturation: s.viewportMeanSaturation,
      };
    }),
    candidatesSummary: candidateReport.candidates,
  };

  writeFileSync(join(OUTPUT_DIR, "drive-remaster-verification.json"), JSON.stringify(summary, null, 2) + "\n");
  if (!gate.passed) {
    console.error(`VERIFICATION_FAILED: ${gate.failures.join(" | ")}`);
    process.exit(1);
  }
  console.log(JSON.stringify({ status: "DRIVE_REMASTER_VERIFIED", selectedCandidate: summary.selectedCandidate, afterAvgFrameWorkMs: summary.afterAvgFrameWorkMs }, null, 2));
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
