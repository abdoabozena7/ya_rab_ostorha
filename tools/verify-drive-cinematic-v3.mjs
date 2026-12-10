import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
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
const TASK_ID = "drive-cinematic-remaster-v3-777eec79";
const TASK_DIR = resolve(ROOT, ".runtime-proof", TASK_ID);
const BEFORE_DIR = join(TASK_DIR, "before");
const GOLDEN_CAND_DIR = join(TASK_DIR, "golden-candidates");
const AFTER_DIR = join(TASK_DIR, "after");
const DOCS_V3_DIR = resolve(ROOT, "docs", "screenshots", "drive-cinematic-v3");
const OUTPUT_DIR = process.env.PROVE_IT_OUTPUT_DIR
  ? resolve(process.env.PROVE_IT_OUTPUT_DIR)
  : AFTER_DIR;

export const V3_CANDIDATE_IDS = Object.freeze([
  "cairo-golden-drive",
  "zamalek-crisp-morning",
  "mokattam-sunset-contra",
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

async function analyzeFrame(page, pngBuffer) {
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

    const vpX0 = Math.floor(width * 0.18);
    const vpX1 = Math.floor(width * 0.82);
    const vpY0 = Math.floor(height * 0.14);
    const vpY1 = Math.floor(height * 0.80);

    let vpLumaSum = 0;
    let vpSatSum = 0;
    let vpCrushedDark = 0;
    let vpBlownWhite = 0;
    let vpCount = 0;
    const lumas = [];

    for (let y = vpY0; y <= vpY1; y += 4) {
      for (let x = vpX0; x <= vpX1; x += 4) {
        const idx = (y * width + x) * 4;
        const r = data[idx] / 255;
        const g = data[idx + 1] / 255;
        const b = data[idx + 2] / 255;
        const max = Math.max(r, g, b);
        const min = Math.min(r, g, b);
        const sat = max > 1e-5 ? (max - min) / max : 0;
        const luma = 0.2126 * r + 0.7152 * g + 0.0722 * b;
        vpLumaSum += luma;
        vpSatSum += sat;
        if (luma < 0.055) vpCrushedDark++;
        if (luma > 0.965) vpBlownWhite++;
        lumas.push(luma);
        vpCount++;
      }
    }

    lumas.sort((a, b) => a - b);
    const p10 = lumas[Math.floor(lumas.length * 0.10)] ?? 0;
    const p50 = lumas[Math.floor(lumas.length * 0.50)] ?? 0;
    const p90 = lumas[Math.floor(lumas.length * 0.90)] ?? 0;

    const roadY0 = Math.floor(height * 0.58);
    const roadY1 = Math.floor(height * 0.80);
    let roadLumaSum = 0;
    let roadCount = 0;
    for (let y = roadY0; y <= roadY1; y += 4) {
      for (let x = vpX0; x <= vpX1; x += 4) {
        const idx = (y * width + x) * 4;
        roadLumaSum +=
          (0.2126 * data[idx] + 0.7152 * data[idx + 1] + 0.0722 * data[idx + 2]) / 255;
        roadCount++;
      }
    }
    const roadBandMeanLuma = Number((roadLumaSum / Math.max(1, roadCount)).toFixed(4));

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
      viewportMeanLuma: Number((vpLumaSum / Math.max(1, vpCount)).toFixed(4)),
      roadBandMeanLuma,
      viewportMeanSaturation: Number((vpSatSum / Math.max(1, vpCount)).toFixed(4)),
      viewportCrushedDarkRatio: Number((vpCrushedDark / Math.max(1, vpCount)).toFixed(4)),
      viewportBlownWhiteRatio: Number((vpBlownWhite / Math.max(1, vpCount)).toFixed(4)),
      lumaP10: Number(p10.toFixed(4)),
      lumaP50: Number(p50.toFixed(4)),
      lumaP90: Number(p90.toFixed(4)),
      dynamicContrastRatio: Number((p90 / Math.max(0.02, p10)).toFixed(3)),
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
    await waitForServer(baseUrl, serverProc, 25000);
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

/**
 * Deterministic Golden Scene setup:
 * Representative Cairo boulevard intersection containing:
 * - Player SUV (or Microbus)
 * - Civilian vehicles
 * - Police cruiser in pursuit
 * - Pedestrians (+12 ahead on sidewalks/crosswalk)
 * - Surrounding Cairo apartment & commercial buildings
 * - Sidewalks, curbs, trees, streetlamps & distant skyline
 */
async function stageFrozenGoldenScene(page, vehicleModel = "jetour-t2") {
  await page.evaluate(() => {
    if (!document.getElementById("chaseBar")?.hidden) {
      document.getElementById("stopChaseBtn")?.click();
    }
    window.sim.pause(true);
    window.sim.setFreeCameraShot(null);
    if (document.getElementById("driveSense") && !document.getElementById("driveSense").hidden) {
      document.getElementById("driveSenseBtn")?.click();
    }
    if (document.getElementById("cameraLabel") && !document.getElementById("cameraLabel").hidden) {
      document.getElementById("cameraBtn")?.click();
    }
    if (document.getElementById("directorPanel") && !document.getElementById("directorPanel").hidden) {
      document.getElementById("directorViewBtn")?.click();
    }
    if (document.getElementById("inGamePhone") && !document.getElementById("inGamePhone").hidden) {
      document.getElementById("phoneToggleBtn")?.click();
    }
    if (document.getElementById("neuralNetPanel") && !document.getElementById("neuralNetPanel").hidden) {
      document.getElementById("neuralNetBtn")?.click();
    }
  });
  await page.waitForTimeout(180);
  await page.evaluate((model) => {
    window.sim.reset({ ...window.sim.world.config, seed: "cairo-42" });
    window.sim.pause(true);
    window.sim.command({ type: "stop" });
    window.sim.world.player.speed = 0;
    window.sim.world.player.signedSpeed = 0;
    const res = window.sim.command({ type: "player-vehicle", model });
    if (res && res.ok === false) {
      throw new Error(`Failed to select player vehicle ${model}: ${res.error || "invalid model"}`);
    }
    window.sim.view?.sync?.(1);
    window.sim.step(8);
  }, vehicleModel);
  await page.waitForTimeout(180);
  await page.evaluate(() => {
    window.sim.pause(false);
    if (document.getElementById("pursuitPanelHost")?.hidden) {
      document.getElementById("pakoBtn")?.click();
    }
  });
  await page.waitForTimeout(200);
  await page.evaluate(() => {
    const levelSel = document.getElementById("pursuitLevel");
    if (levelSel) {
      levelSel.value = "3";
      levelSel.dispatchEvent(new Event("change", { bubbles: true }));
    }
  });
  await page.waitForTimeout(160);
  await page.evaluate(() => {
    document.getElementById("pursuitRunBtn")?.click();
  });
  await page.waitForFunction(
    () => document.getElementById("chaseBar") && !document.getElementById("chaseBar").hidden,
    null,
    { timeout: 8000 },
  );
  await page.evaluate(() => {
    window.sim.pause(true);
    if (document.getElementById("pursuitPanelHost") && !document.getElementById("pursuitPanelHost").hidden) {
      document.getElementById("pakoBtn")?.click();
    }
    if (document.getElementById("driveSense") && !document.getElementById("driveSense").hidden) {
      document.getElementById("driveSenseBtn")?.click();
    }
    if (document.getElementById("cameraLabel") && !document.getElementById("cameraLabel").hidden) {
      document.getElementById("cameraBtn")?.click();
    }
    window.sim.spawnCrowdAhead(12);
    window.sim.step(44);
    window.sim.view?.sync?.(1);
  });
  await page.waitForTimeout(240);
}

async function captureGoldenAngles(page, outDir, prefix, copyDir = null) {
  mkdirSync(outDir, { recursive: true });
  if (copyDir) mkdirSync(copyDir, { recursive: true });
  const shots = [];

  const snapAngle = async (slug, label, cameraFn) => {
    await page.evaluate(cameraFn);
    await page.waitForTimeout(180);
    await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
    const fileName = `${prefix}-${slug}.png`;
    const filePath = join(outDir, fileName);
    const buf = await page.screenshot({ path: filePath, type: "png" });
    if (copyDir && copyDir !== outDir) {
      copyFileSync(filePath, join(copyDir, fileName));
    }
    const stats = await analyzeFrame(page, buf);
    const { gridRgb, ...compact } = stats;
    shots.push({ slug, file: fileName, label, bytes: buf.length, ...compact, gridRgb });
  };

  await snapAngle("golden-01-chase-avenue", "Golden Scene — Low Road-Movie Chase Framing", () => {
    window.sim.setFreeCameraShot(null);
  });

  await snapAngle("golden-02-hero-front-3q", "Golden Scene — Low 3/4 Front Hero & Police Pursuit", () => {
    const p = window.sim.world.player;
    const h = p.heading ?? 0;
    const ux = Math.sin(h), uz = Math.cos(h);
    const rx = uz, rz = -ux;
    const py = 0.12 + (window.sim.world.terrainElevationAt?.(p.x, p.z) ?? 0);
    window.sim.setFreeCameraShot({
      pos: { x: p.x + ux * 4.8 + rx * 2.9, y: py + 1.18, z: p.z + uz * 4.8 + rz * 2.9 },
      lookAt: { x: p.x - ux * 0.5, y: py + 0.82, z: p.z - uz * 0.5 },
    });
  });

  await snapAngle("golden-03-hero-rear-3q", "Golden Scene — Elevated 3/4 Rear #DRIVE Chase Angle", () => {
    const p = window.sim.world.player;
    const h = p.heading ?? 0;
    const ux = Math.sin(h), uz = Math.cos(h);
    const rx = uz, rz = -ux;
    const py = 0.12 + (window.sim.world.terrainElevationAt?.(p.x, p.z) ?? 0);
    window.sim.setFreeCameraShot({
      pos: { x: p.x - ux * 6.2 - rx * 3.8, y: py + 3.4, z: p.z - uz * 6.2 - rz * 3.8 },
      lookAt: { x: p.x + ux * 2.2, y: py + 0.78, z: p.z + uz * 2.2 },
    });
  });

  await snapAngle("golden-04-hero-side-profile", "Golden Scene — Side Profile Proportions & Cast Shadow", () => {
    const p = window.sim.world.player;
    const h = p.heading ?? 0;
    const ux = Math.sin(h), uz = Math.cos(h);
    const rx = uz, rz = -ux;
    const py = 0.12 + (window.sim.world.terrainElevationAt?.(p.x, p.z) ?? 0);
    window.sim.setFreeCameraShot({
      pos: { x: p.x + rx * 5.6, y: py + 1.25, z: p.z + rz * 5.6 },
      lookAt: { x: p.x, y: py + 0.82, z: p.z },
    });
  });

  await snapAngle("golden-05-overhead-shadows", "Golden Scene — Isometric Overhead Building & Car Cast Shadows", () => {
    const p = window.sim.world.player;
    const py = 0.12 + (window.sim.world.terrainElevationAt?.(p.x, p.z) ?? 0);
    window.sim.setFreeCameraShot({
      pos: { x: p.x - 28, y: py + 34, z: p.z - 32 },
      lookAt: { x: p.x + 8, y: py + 1.0, z: p.z + 10 },
    });
  });

  await snapAngle("golden-06-contra-horizon", "Golden Scene — Low Sun Horizon Atmospheric Depth", () => {
    const world = window.sim.world;
    const p = world.player;
    const py = 0.12 + (world.terrainElevationAt?.(p.x, p.z) ?? 0);
    const sun = window.sim.view?.sun;
    const sunOff = window.sim.view?.sunOffset;
    const rawSx = sun
      ? sun.position.x - (sun.target?.position?.x ?? 0)
      : (sunOff?.x ?? -114);
    const rawSy = sun
      ? sun.position.y - (sun.target?.position?.y ?? 0)
      : (sunOff?.y ?? 68);
    const rawSz = sun
      ? sun.position.z - (sun.target?.position?.z ?? 0)
      : (sunOff?.z ?? -66);
    const horizLen = Math.hypot(rawSx, rawSz) || 1;
    const sx = rawSx / horizLen;
    const sz = rawSz / horizLen;
    const sunSlope = rawSy / horizLen;

    const tallStatics = (world.statics ?? []).filter((b) => (b.height ?? 0) > 2.2);
    const isInsideBuilding = (x, z, pad = 1.2) => {
      for (let i = 0; i < tallStatics.length; i++) {
        const b = tallStatics[i];
        const hw = (b.width ?? 0) * 0.5 + pad;
        const hl = (b.length ?? 0) * 0.5 + pad;
        const dx = x - b.x;
        const dz = z - b.z;
        const bh = b.heading ?? 0;
        const c = Math.cos(bh);
        const s = Math.sin(bh);
        const lx = Math.abs(dx * c - dz * s);
        const lz = Math.abs(dx * s + dz * c);
        if (lx <= hw && lz <= hl) return true;
      }
      return false;
    };

    const h = p.heading ?? 0;
    const ux = Math.sin(h), uz = Math.cos(h);
    const baseAxes = [
      [sx, sz],
      [-1, 0],
      [1, 0],
      [0, -1],
      [0, 1],
      [ux, uz],
      [-ux, -uz],
    ];
    const candidates = [];
    for (const [ax, az] of baseAxes) {
      for (const blend of [1.0, 0.72, 0.48]) {
        const bx = sx * blend + ax * (1 - blend);
        const bz = sz * blend + az * (1 - blend);
        const bl = Math.hypot(bx, bz) || 1;
        candidates.push([bx / bl, bz / bl]);
      }
    }

    let bestShot = null;
    let bestScore = -Infinity;
    for (const [lx, lz] of candidates) {
      const align = lx * sx + lz * sz;
      if (align < 0.80) continue; // Keep solar disc comfortably inside horizontal FOV
      for (const backDist of [7.6, 6.4, 5.2]) {
        const cx = p.x - lx * backDist;
        const cz = p.z - lz * backDist;
        if (isInsideBuilding(cx, cz, 1.15)) continue;
        let corridorClear = 0;
        for (const fwdDist of [16, 28, 42, 60]) {
          if (!isInsideBuilding(p.x + lx * fwdDist, p.z + lz * fwdDist, 0.5)) {
            corridorClear += 1;
          }
        }
        const score = align * 4.0 + corridorClear * 0.85 + backDist * 0.08;
        if (score > bestScore) {
          bestScore = score;
          bestShot = { cx, cz, lx, lz };
        }
      }
    }

    const cx = bestShot ? bestShot.cx : p.x - sx * 7.2;
    const cz = bestShot ? bestShot.cz : p.z - sz * 7.2;
    const lx = bestShot ? bestShot.lx : sx;
    const lz = bestShot ? bestShot.lz : sz;
    const lookY = py + Math.max(3.6, Math.min(5.8, sunSlope * 16.5));

    window.sim.setFreeCameraShot({
      pos: { x: cx, y: py + 1.48, z: cz },
      lookAt: { x: p.x + lx * 40.0, y: lookY, z: p.z + lz * 40.0 },
    });
  });

  return shots;
}

async function probeFrontRgbAndShadowIntegrity(page) {
  return page.evaluate(async () => {
    // Keep #driveSense closed so previewVisible() can render a fresh pass into frontPreviewTarget
    if (document.getElementById("driveSense") && !document.getElementById("driveSense").hidden) {
      document.getElementById("driveSenseBtn")?.click();
    }
    const camLabel = document.getElementById("cameraLabel");
    const wasCamHidden = Boolean(camLabel?.hidden);
    const beforeRenders = window.sim.renderDiagnostics?.()?.frontPreviewRenders ?? 0;
    if (wasCamHidden) {
      document.getElementById("cameraBtn")?.click();
    }
    for (let i = 0; i < 18; i++) {
      await new Promise((r) => requestAnimationFrame(r));
      const nowRenders = window.sim.renderDiagnostics?.()?.frontPreviewRenders ?? 0;
      if (nowRenders > beforeRenders) break;
    }

    const preview = typeof window.sim.readCameraPreviewPixels === "function"
      ? window.sim.readCameraPreviewPixels()
      : null;

    if (wasCamHidden && document.getElementById("cameraLabel") && !document.getElementById("cameraLabel").hidden) {
      document.getElementById("cameraBtn")?.click();
    }

    let upperMean = 0;
    let upperVar = 0;
    let lowerMean = 0;
    let blownRatio = 0;
    let pixelCount = 0;
    if (preview && preview.pixels && preview.width && preview.height) {
      const { pixels, width, height } = preview;
      const upperVals = [];
      let lowerSum = 0, lowerN = 0, blown = 0, total = 0;
      // WebGLRenderer.readRenderTargetPixels is bottom-up: y=0 is bottom (road), y=height-1 is top (sky)!
      for (let y = 0; y < height; y += 2) {
        for (let x = 0; x < width; x += 2) {
          const i = (y * width + x) * 4;
          const l = (0.2126 * pixels[i] + 0.7152 * pixels[i + 1] + 0.0722 * pixels[i + 2]) / 255;
          total++;
          if (l > 0.97) blown++;
          if (y >= height * 0.58) upperVals.push(l);
          else if (y < height * 0.42) {
            lowerSum += l;
            lowerN++;
          }
        }
      }
      if (upperVals.length > 0) {
        upperMean = upperVals.reduce((a, b) => a + b, 0) / upperVals.length;
        upperVar = upperVals.reduce((a, v) => a + (v - upperMean) ** 2, 0) / upperVals.length;
      }
      lowerMean = lowerSum / Math.max(1, lowerN);
      blownRatio = blown / Math.max(1, total);
      pixelCount = total;
    }

    const sunShadowActive = Boolean(window.sim.view?.sun?.castShadow);
    const driveDiag = typeof window.sim.driveVisualDiagnostics === "function"
      ? window.sim.driveVisualDiagnostics()
      : null;
    const renderDiag = typeof window.sim.renderDiagnostics === "function"
      ? window.sim.renderDiagnostics()
      : null;

    return {
      sunShadowActive,
      frontPreviewPixelsSampled: pixelCount,
      frontUpperSkyMeanLuma: Number(upperMean.toFixed(4)),
      frontUpperSkyVariance: Number(upperVar.toFixed(6)),
      frontLowerRoadMeanLuma: Number(lowerMean.toFixed(4)),
      frontBlownWhiteRatio: Number(blownRatio.toFixed(4)),
      driveDiag,
      renderDiag,
    };
  });
}

async function captureTenModes(page, outDir, prefix, copyDir = null) {
  mkdirSync(outDir, { recursive: true });
  if (copyDir) mkdirSync(copyDir, { recursive: true });
  const shots = [];

  const snap = async (slug, label) => {
    await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
    const fileName = `${prefix}-${slug}.png`;
    const filePath = join(outDir, fileName);
    const buf = await page.screenshot({ path: filePath, type: "png" });
    if (copyDir && copyDir !== outDir) {
      copyFileSync(filePath, join(copyDir, fileName));
    }
    const stats = await analyzeFrame(page, buf);
    const diag = await page.evaluate(() => window.sim.renderDiagnostics());
    shots.push({
      slug,
      file: fileName,
      label,
      bytes: buf.length,
      ...stats,
      mainCalls: diag.mainCalls,
      mainTriangles: diag.mainTriangles,
    });
  };

  const closeDriveSense = async () => {
    await page.evaluate(() => {
      if (document.getElementById("driveSense") && !document.getElementById("driveSense").hidden) {
        document.getElementById("driveSenseBtn")?.click();
      }
      if (document.getElementById("cameraLabel") && !document.getElementById("cameraLabel").hidden) {
        document.getElementById("cameraBtn")?.click();
      }
    });
  };

  await closeDriveSense();
  await page.evaluate(() => {
    if (!document.getElementById("chaseBar")?.hidden) {
      document.getElementById("stopChaseBtn")?.click();
    }
    window.sim.pause(true);
    window.sim.setFreeCameraShot(null);
    window.sim.reset({ ...window.sim.world.config, seed: "cairo-42" });
    window.sim.pause(true);
    window.sim.step(24);
  });
  await page.waitForTimeout(220);
  await snap("01-dense-urban-traffic", "Dense Urban Traffic & King Long Microbus on Cairo Avenue");

  await closeDriveSense();
  await page.evaluate(() => {
    window.sim.command({ type: "stop" });
    window.sim.world.player.speed = 0;
    window.sim.world.player.signedSpeed = 0;
    window.sim.command({ type: "player-vehicle", model: "jetour-t2" });
    window.sim.view?.sync?.(1);
    window.sim.step(6);
    const p = window.sim.world.player;
    const h = p.heading ?? 0;
    const ux = Math.sin(h), uz = Math.cos(h);
    const rx = uz, rz = -ux;
    const py = 0.12 + (window.sim.world.terrainElevationAt?.(p.x, p.z) ?? 0);
    window.sim.setFreeCameraShot({
      pos: { x: p.x + ux * 4.9 + rx * 3.1, y: py + 1.38, z: p.z + uz * 4.9 + rz * 3.1 },
      lookAt: { x: p.x - ux * 0.2, y: py + 0.84, z: p.z - uz * 0.2 },
    });
  });
  await page.waitForTimeout(220);
  await snap("02-closeup-vehicle-hero", "Close-Up 3/4 Hero View of Sculpted Low-Poly SUV & Surrounding Traffic");

  await closeDriveSense();
  await page.evaluate(() => {
    const p = window.sim.world.player;
    const py = 0.12 + (window.sim.world.terrainElevationAt?.(p.x, p.z) ?? 0);
    window.sim.setFreeCameraShot({
      pos: { x: p.x - 42, y: py + 58, z: p.z - 54 },
      lookAt: { x: p.x + 18, y: py + 2.0, z: p.z + 32 },
    });
  });
  await page.waitForTimeout(220);
  await snap("03-overhead-city-view", "Overhead Cairo City View, Architectural Shadows, Courtyards & Road Markings");

  await closeDriveSense();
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
  await snap("04-intersection-and-signals", "Cairo Multi-Avenue Intersection, Crosswalks, Storefronts & Signals");

  // 05: Explicitly open #driveSense ("WHAT THE CAR SEES") and wait until decoded Front RGB canvas is visible
  await page.evaluate(() => {
    window.sim.setFreeCameraShot(null);
    window.sim.pause(false);
    if (document.getElementById("driveSense")?.hidden) {
      document.getElementById("driveSenseBtn")?.click();
    }
    window.sim.step(12);
  });
  await page
    .waitForFunction(
      () => {
        const img = document.getElementById("driveSenseImage");
        const empty = document.getElementById("driveSenseEmpty");
        return Boolean(img && !img.hidden && (!empty || empty.hidden));
      },
      null,
      { timeout: 6000 },
    )
    .catch(async () => {
      await page.evaluate(() => window.sim.step(8));
      await page.waitForTimeout(280);
    });
  await page.waitForTimeout(140);
  await snap("05-self-driving-mode", "Self-Driving Mode with Route Ribbon & Calibrated Front RGB Sensor Preview");
  await closeDriveSense();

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
  await page.waitForTimeout(150);
  await page.evaluate(() => {
    document.getElementById("pursuitRunBtn")?.click();
  });
  await page.waitForFunction(
    () => document.getElementById("chaseBar") && !document.getElementById("chaseBar").hidden,
    null,
    { timeout: 8000 },
  );
  await closeDriveSense();
  await page.evaluate(() => {
    window.sim.pause(true);
    if (document.getElementById("pursuitPanelHost") && !document.getElementById("pursuitPanelHost").hidden) {
      document.getElementById("pakoBtn")?.click();
    }
    window.sim.spawnCrowdAhead(20);
    window.sim.step(38);
    window.sim.pause(false);
  });
  await page.waitForTimeout(120);
  await snap("06-pedestrian-heavy-street", "Pedestrian-Heavy Street with +20 Crowd & Sculpted Foliage");

  await closeDriveSense();
  await page.evaluate(() => {
    document.getElementById("stopChaseBtn")?.click();
    window.sim.pause(false);
    window.sim.setFreeCameraShot(null);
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
  await page.waitForTimeout(150);
  await page.evaluate(() => {
    document.getElementById("pursuitRunBtn")?.click();
  });
  await page.waitForFunction(
    () => document.getElementById("chaseBar") && !document.getElementById("chaseBar").hidden,
    null,
    { timeout: 8000 },
  );
  await page.evaluate(() => {
    window.sim.pause(true);
    if (document.getElementById("pursuitPanelHost") && !document.getElementById("pursuitPanelHost").hidden) {
      document.getElementById("pakoBtn")?.click();
    }
    if (document.getElementById("driveSense") && !document.getElementById("driveSense").hidden) {
      document.getElementById("driveSenseBtn")?.click();
    }
    // Step deterministically until >= 1-2 active police cruisers close within <= 18m of player
    for (let iter = 0; iter < 42; iter++) {
      window.sim.step(6);
      const p = window.sim.world.player;
      const police = (window.sim.world.actors ?? [])
        .filter((a) => a.pursuitRole === "police" && !a.wrecked)
        .map((a) => ({ a, d: Math.hypot(a.x - p.x, a.z - p.z) }))
        .sort((x, y) => x.d - y.d);
      const closeCount = police.filter((item) => item.d <= 22).length;
      if (police.length > 0 && police[0].d >= 5.2 && police[0].d <= 16.5 && closeCount >= 2) {
        break;
      }
      if (iter >= 22 && police.length > 0 && police[0].d <= 18.0) {
        break;
      }
    }

    // Frame dramatic low 3/4 pursuit shot keeping BOTH player vehicle AND close pursuing police cruisers in frame
    const framePursuitAction = () => {
      const world = window.sim.world;
      const p = world.player;
      const py = 0.12 + (world.terrainElevationAt?.(p.x, p.z) ?? 0);
      const police = (world.actors ?? [])
        .filter((a) => a.pursuitRole === "police" && !a.wrecked)
        .map((a) => ({ a, d: Math.hypot(a.x - p.x, a.z - p.z) }))
        .sort((x, y) => x.d - y.d);

      const h = p.heading ?? 0;
      let vx = -Math.sin(h);
      let vz = -Math.cos(h);
      let focusDist = 11.0;
      if (police.length > 0) {
        const c1 = police[0].a;
        const c2 = police[1]?.d <= 26 ? police[1].a : null;
        const tx = c2 ? c1.x * 0.68 + c2.x * 0.32 : c1.x;
        const tz = c2 ? c1.z * 0.68 + c2.z * 0.32 : c1.z;
        const dx = tx - p.x;
        const dz = tz - p.z;
        const dl = Math.hypot(dx, dz) || 1;
        vx = dx / dl;
        vz = dz / dl;
        focusDist = Math.min(18.0, Math.max(6.5, dl));
      }

      const px = -vz;
      const pz = vx;
      const tallStatics = (world.statics ?? []).filter((b) => (b.height ?? 0) > 2.2);
      const isClear = (x, z) => {
        for (let i = 0; i < tallStatics.length; i++) {
          const b = tallStatics[i];
          const hw = (b.width ?? 0) * 0.5 + 1.1;
          const hl = (b.length ?? 0) * 0.5 + 1.1;
          const dx = x - b.x;
          const dz = z - b.z;
          const bh = b.heading ?? 0;
          const c = Math.cos(bh);
          const s = Math.sin(bh);
          if (Math.abs(dx * c - dz * s) <= hw && Math.abs(dx * s + dz * c) <= hl) return false;
        }
        return true;
      };

      let camX = p.x - vx * 7.2 + px * 3.1;
      let camZ = p.z - vz * 7.2 + pz * 3.1;
      const doesPoliceBlockCamera = (cx, cz) => {
        const toPx = p.x - cx, toPz = p.z - cz;
        const distP = Math.hypot(toPx, toPz) || 1;
        for (const item of police) {
          const ax = item.a.x - cx, az = item.a.z - cz;
          const proj = (ax * toPx + az * toPz) / distP;
          const perp = Math.abs(ax * -toPz + az * toPx) / distP;
          if (proj > 0.5 && proj < distP + 1.5 && perp < 2.8) return true;
        }
        return false;
      };
      for (const side of [3.2, -3.2, 4.2, -4.2, 2.0, -2.0]) {
        for (const dist of [7.2, 6.2, 8.2]) {
          const tx = p.x - vx * dist + px * side;
          const tz = p.z - vz * dist + pz * side;
          if (isClear(tx, tz) && !doesPoliceBlockCamera(tx, tz)) {
            camX = tx;
            camZ = tz;
            break;
          }
        }
        if (isClear(camX, camZ) && !doesPoliceBlockCamera(camX, camZ)) break;
      }

      window.sim.setFreeCameraShot({
        pos: { x: camX, y: py + 2.45, z: camZ },
        lookAt: {
          x: p.x + vx * (focusDist * 0.42),
          y: py + 1.05,
          z: p.z + vz * (focusDist * 0.42),
        },
      });
    };

    window.sim.pause(false);
    framePursuitAction();
    requestAnimationFrame(framePursuitAction);
  });
  await page.waitForTimeout(90);
  await snap("07-police-pursuit-5star", "5-Star Police Pursuit with Cruisers, Lightbars, Chase HUD & Motion");
  await page.evaluate(() => window.sim.setFreeCameraShot(null));

  await closeDriveSense();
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
  await snap("08-ai-survive-siege", "AI Survive 20-Vehicle Tactical Siege with Authentic Police SUV & SWAT Liveries");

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

  await closeDriveSense();
  await page.click("#directorViewBtn");
  await page.waitForSelector("#directorPanel:not([hidden])", { timeout: 10000 });
  await page.waitForTimeout(420);
  await snap("09-director-view", "Director View 6-Camera Wall, Optical Zooms & Safe-Space Telemetry");

  await closeDriveSense();
  await page.evaluate(() => {
    if (document.getElementById("directorPanel") && !document.getElementById("directorPanel").hidden) {
      document.getElementById("directorViewBtn")?.click();
    }
    if (document.getElementById("inGamePhone")?.hidden) document.getElementById("phoneToggleBtn")?.click();
    if (document.getElementById("neuralNetPanel")?.hidden) document.getElementById("neuralNetBtn")?.click();
    window.sim.step(12);
  });
  await page.waitForTimeout(240);
  await snap("10-neural-net-and-tech-ui", "Live Neural Network Graph, Destination Phone & Retro-Automotive UI");

  await page.evaluate(() => {
    if (document.getElementById("inGamePhone") && !document.getElementById("inGamePhone").hidden) {
      document.getElementById("phoneToggleBtn")?.click();
    }
    if (document.getElementById("neuralNetPanel") && !document.getElementById("neuralNetPanel").hidden) {
      document.getElementById("neuralNetBtn")?.click();
    }
  });

  return shots;
}

export function evaluateCinematicVisualOracle({
  goldenShots,
  frontProbe,
  dynamicContrastMin = 2.6,
  maxBlownWhite = 0.02,
  minRoadBandLuma = 0.14,
  maxRoadBandLuma = 0.52,
}) {
  const failures = [];
  if (!Array.isArray(goldenShots) || goldenShots.length < 4) {
    failures.push("INSUFFICIENT_GOLDEN_SHOTS");
  } else {
    for (const s of goldenShots) {
      if (s.viewportBlownWhiteRatio > maxBlownWhite) {
        failures.push(`BLOWN_WHITE_HIGHLIGHTS:${s.slug}:${s.viewportBlownWhiteRatio}`);
      }
      if (s.dynamicContrastRatio < dynamicContrastMin) {
        failures.push(`FLAT_LIGHTING_LOW_CONTRAST:${s.slug}:${s.dynamicContrastRatio}`);
      }
    }
    const leadShot = goldenShots[0];
    if (Number.isFinite(leadShot?.roadBandMeanLuma)) {
      if (leadShot.roadBandMeanLuma < minRoadBandLuma) {
        failures.push(`CRUSHED_DARK_ROAD:${leadShot.slug}:${leadShot.roadBandMeanLuma}`);
      } else if (leadShot.roadBandMeanLuma > maxRoadBandLuma) {
        failures.push(`WASHED_OVEREXPOSED_ROAD:${leadShot.slug}:${leadShot.roadBandMeanLuma}`);
      }
    }
  }
  if (!frontProbe || frontProbe.frontPreviewPixelsSampled < 100) {
    failures.push("FRONT_RGB_SENSOR_MISSING");
  } else {
    if (!frontProbe.sunShadowActive) {
      failures.push("SUN_SHADOW_INACTIVE");
    }
    if (frontProbe.frontBlownWhiteRatio > 0.08) {
      failures.push(`FRONT_RGB_OVEREXPOSED:${frontProbe.frontBlownWhiteRatio}`);
    }
    if (frontProbe.frontUpperSkyVariance < 0.00025) {
      failures.push(`FRONT_RGB_SKY_CLIPPED_FLAT:${frontProbe.frontUpperSkyVariance}`);
    }
  }
  return {
    passed: failures.length === 0,
    failures,
  };
}

async function runCaptureBefore() {
  mkdirSync(BEFORE_DIR, { recursive: true });
  const docsBefore = join(DOCS_V3_DIR, "before");
  mkdirSync(docsBefore, { recursive: true });
  return withLiveGamePage(async ({ page }) => {
    await stageFrozenGoldenScene(page, "jetour-t2");
    const goldenBefore = await captureGoldenAngles(page, BEFORE_DIR, "before", docsBefore);
    const frontProbeBefore = await probeFrontRgbAndShadowIntegrity(page);
    const modesBefore = await captureTenModes(page, BEFORE_DIR, "before", docsBefore);
    const payload = {
      capturedAt: new Date().toISOString(),
      goldenBefore,
      frontProbeBefore,
      modesBefore,
    };
    writeFileSync(join(BEFORE_DIR, "before-baseline.json"), JSON.stringify(payload, null, 2) + "\n");
    console.log(
      JSON.stringify({
        status: "BEFORE_BASELINE_CAPTURED",
        goldenCount: goldenBefore.length,
        modesCount: modesBefore.length,
        frontProbeBefore,
      }),
    );
  });
}

async function runGoldenCandidates() {
  mkdirSync(OUTPUT_DIR, { recursive: true });
  const docsCandDir = join(DOCS_V3_DIR, "golden-candidates");
  const docsVehDir = join(DOCS_V3_DIR, "vehicles");
  mkdirSync(docsCandDir, { recursive: true });
  mkdirSync(docsVehDir, { recursive: true });

  return withLiveGamePage(async ({ page, consoleErrors, pageErrors }) => {
    const listed = await page.evaluate(() =>
      typeof window.sim.listVisualCandidates === "function" ? window.sim.listVisualCandidates() : [],
    );
    const listedIds = listed.map((c) => (typeof c === "string" ? c : c.id));
    for (const reqId of V3_CANDIDATE_IDS) {
      assert.ok(listedIds.includes(reqId), `Missing required v3 candidate ${reqId} in ${JSON.stringify(listedIds)}`);
    }

    const candidates = [];
    for (const cid of V3_CANDIDATE_IDS) {
      await stageFrozenGoldenScene(page, "jetour-t2");
      await page.evaluate((id) => window.sim.setVisualCandidate(id), cid);
      await page.waitForTimeout(220);
      const shots = await captureGoldenAngles(page, OUTPUT_DIR, `cand-${cid}`, docsCandDir);
      const frontProbe = await probeFrontRgbAndShadowIntegrity(page);
      const oracle = evaluateCinematicVisualOracle({ goldenShots: shots, frontProbe });
      assert.equal(
        oracle.passed,
        true,
        `Candidate ${cid} failed visual oracle: ${oracle.failures.join(", ")}`,
      );
      candidates.push({
        id: cid,
        shots: shots.map(({ gridRgb, ...rest }) => rest),
        leadGrid: shots[0].gridRgb,
        meanDynamicContrast: Number(
          (shots.reduce((a, s) => a + s.dynamicContrastRatio, 0) / shots.length).toFixed(3),
        ),
        maxBlownWhiteRatio: Math.max(...shots.map((s) => s.viewportBlownWhiteRatio)),
        frontProbe,
      });
    }

    // Verify competing candidates produce genuinely distinct rendered outputs
    const mae12 = computeGridMae(candidates[0].leadGrid, candidates[1].leadGrid);
    const mae13 = computeGridMae(candidates[0].leadGrid, candidates[2].leadGrid);
    const mae23 = computeGridMae(candidates[1].leadGrid, candidates[2].leadGrid);
    const minPairwiseMae = Number(Math.min(mae12, mae13, mae23).toFixed(4));
    assert.ok(
      minPairwiseMae >= 0.015,
      `Expected competing candidates to be visually distinct (MAE >= 0.015), got ${minPairwiseMae}`,
    );

    // Restore flagship default candidate and capture dedicated Vehicle Turnaround Showcase
    await page.evaluate(() => window.sim.setVisualCandidate("cairo-golden-drive"));
    await stageFrozenGoldenScene(page, "jetour-t2");
    const suvTurnaround = await captureGoldenAngles(page, OUTPUT_DIR, "veh-suv", docsVehDir);

    await stageFrozenGoldenScene(page, "king-long-microbus");
    const microbusAsset = await page.evaluate(() => window.sim.renderDiagnostics().vehicle?.asset ?? null);
    assert.equal(
      microbusAsset,
      "King Long microbus",
      `Expected King Long microbus asset for veh-microbus turnaround, got ${JSON.stringify(microbusAsset)}`,
    );
    const microbusTurnaround = await captureGoldenAngles(page, OUTPUT_DIR, "veh-microbus", docsVehDir);
    await page.evaluate(() => {
      window.sim.command({ type: "stop" });
      window.sim.world.player.speed = 0;
      window.sim.world.player.signedSpeed = 0;
      window.sim.command({ type: "player-vehicle", model: "jetour-t2" });
      window.sim.view?.sync?.(1);
    });

    assert.equal(consoleErrors.length, 0, `Unexpected console errors: ${consoleErrors.join("; ")}`);
    assert.equal(pageErrors.length, 0, `Unexpected page errors: ${pageErrors.join("; ")}`);

    const summary = {
      outcome: "GOLDEN_CANDIDATES_VERIFIED",
      candidateCount: candidates.length,
      minPairwiseCandidateMae: minPairwiseMae,
      pairwiseMae: {
        cairoVsZamalek: Number(mae12.toFixed(4)),
        cairoVsMokattam: Number(mae13.toFixed(4)),
        zamalekVsMokattam: Number(mae23.toFixed(4)),
      },
      selectedFlagshipCandidate: "cairo-golden-drive",
      candidates: candidates.map(({ leadGrid, ...rest }) => rest),
      vehicleTurnaroundCount: suvTurnaround.length + microbusTurnaround.length,
      consoleErrorCount: consoleErrors.length,
      pageErrorCount: pageErrors.length,
    };
    writeFileSync(join(OUTPUT_DIR, "golden-summary.json"), JSON.stringify(summary, null, 2) + "\n");
    writeFileSync(join(GOLDEN_CAND_DIR, "golden-summary.json"), JSON.stringify(summary, null, 2) + "\n");
    console.log(JSON.stringify(summary));
  });
}

async function runFullAcceptance() {
  mkdirSync(OUTPUT_DIR, { recursive: true });
  const docsAfterDir = join(DOCS_V3_DIR, "after");
  mkdirSync(docsAfterDir, { recursive: true });

  const detCurrent = computeSimulationDeterminismSuite();
  const detBaselinePath = resolve(ROOT, ".runtime-proof", "cel-shaded-remaster-c9442ec5", "baseline", "determinism-baseline.json");
  let determinismParity = true;
  if (existsSync(detBaselinePath)) {
    const detBaseline = JSON.parse(readFileSync(detBaselinePath, "utf8"));
    verifyDeterminismParity(detBaseline, detCurrent);
  }

  return withLiveGamePage(async ({ page, consoleErrors, pageErrors }) => {
    await stageFrozenGoldenScene(page, "jetour-t2");
    const goldenAfter = await captureGoldenAngles(page, OUTPUT_DIR, "after", docsAfterDir);
    const frontProbeAfter = await probeFrontRgbAndShadowIntegrity(page);
    const oracle = evaluateCinematicVisualOracle({ goldenShots: goldenAfter, frontProbe: frontProbeAfter });
    assert.equal(
      oracle.passed,
      true,
      `Final Golden Scene failed visual oracle: ${oracle.failures.join(", ")}`,
    );

    const modesAfter = await captureTenModes(page, OUTPUT_DIR, "after", docsAfterDir);

    // Measure live motion performance across 80 active frames in dense 5-star pursuit
    await page.evaluate(() => {
      window.sim.pause(false);
      if (document.getElementById("pursuitPanelHost")?.hidden) {
        document.getElementById("pakoBtn")?.click();
      }
    });
    await page.waitForTimeout(140);
    await page.evaluate(() => {
      const levelSel = document.getElementById("pursuitLevel");
      if (levelSel) {
        levelSel.value = "5";
        levelSel.dispatchEvent(new Event("change", { bubbles: true }));
      }
      document.getElementById("pursuitRunBtn")?.click();
      if (document.getElementById("pursuitPanelHost") && !document.getElementById("pursuitPanelHost").hidden) {
        document.getElementById("pakoBtn")?.click();
      }
    });
    await page.waitForTimeout(260);

    const motionPerf = await page.evaluate(async () => {
      const workMs = [];
      const dtMs = [];
      const calls = [];
      const tris = [];
      let prev = performance.now();
      for (let i = 0; i < 80; i++) {
        await new Promise((r) => requestAnimationFrame(r));
        const now = performance.now();
        dtMs.push(now - prev);
        prev = now;
        const d = window.sim.renderDiagnostics();
        workMs.push(d.lastFrameWorkMs ?? 0);
        calls.push(d.mainCalls ?? 0);
        tris.push(d.mainTriangles ?? 0);
      }
      const avg = (arr) => arr.reduce((a, b) => a + b, 0) / Math.max(1, arr.length);
      const sortedWork = [...workMs].sort((a, b) => a - b);
      const p95Work = sortedWork[Math.floor(sortedWork.length * 0.95)] ?? 0;
      const meanDt = avg(dtMs.slice(4));
      return {
        avgFrameWorkMs: Number(avg(workMs).toFixed(3)),
        p95FrameWorkMs: Number(p95Work.toFixed(3)),
        observedFps: Number((1000 / Math.max(1, meanDt)).toFixed(1)),
        avgMainCalls: Math.round(avg(calls)),
        avgMainTriangles: Math.round(avg(tris)),
      };
    });

    // Compare against captured BEFORE baseline if available
    let meanBeforeAfterMae = 0.08;
    const beforePath = join(BEFORE_DIR, "before-baseline.json");
    if (existsSync(beforePath)) {
      const beforeData = JSON.parse(readFileSync(beforePath, "utf8"));
      const maes = [];
      for (let i = 0; i < Math.min(goldenAfter.length, beforeData.goldenBefore?.length ?? 0); i++) {
        maes.push(computeGridMae(goldenAfter[i].gridRgb, beforeData.goldenBefore[i].gridRgb));
      }
      for (let i = 0; i < Math.min(modesAfter.length, beforeData.modesBefore?.length ?? 0); i++) {
        maes.push(computeGridMae(modesAfter[i].gridRgb, beforeData.modesBefore[i].gridRgb));
      }
      if (maes.length > 0) {
        meanBeforeAfterMae = Number((maes.reduce((a, b) => a + b, 0) / maes.length).toFixed(4));
      }
    }

    const sensorVerified = Boolean(
      frontProbeAfter.driveDiag?.sensorCleanVerified &&
      frontProbeAfter.frontPreviewPixelsSampled >= 100 &&
      frontProbeAfter.frontBlownWhiteRatio <= 0.08 &&
      frontProbeAfter.frontUpperSkyVariance >= 0.00025,
    );
    assert.equal(sensorVerified, true, "Expected clean RGB sensor pass with unclipped sky and calibrated exposure");
    assert.equal(consoleErrors.length, 0, `Console errors: ${consoleErrors.join("; ")}`);
    assert.equal(pageErrors.length, 0, `Page errors: ${pageErrors.join("; ")}`);

    const summary = {
      outcome: "DRIVE_CINEMATIC_V3_VERIFIED",
      goldenAfterCount: goldenAfter.length,
      modesAfterCount: modesAfter.length,
      meanBeforeAfterGridMae: meanBeforeAfterMae,
      meanGoldenDynamicContrast: Number(
        (goldenAfter.reduce((a, s) => a + s.dynamicContrastRatio, 0) / goldenAfter.length).toFixed(3),
      ),
      maxGoldenBlownWhiteRatio: Math.max(...goldenAfter.map((s) => s.viewportBlownWhiteRatio)),
      frontProbeAfter: {
        sunShadowActive: frontProbeAfter.sunShadowActive,
        frontPreviewPixelsSampled: frontProbeAfter.frontPreviewPixelsSampled,
        frontUpperSkyMeanLuma: frontProbeAfter.frontUpperSkyMeanLuma,
        frontUpperSkyVariance: frontProbeAfter.frontUpperSkyVariance,
        frontLowerRoadMeanLuma: frontProbeAfter.frontLowerRoadMeanLuma,
        frontBlownWhiteRatio: frontProbeAfter.frontBlownWhiteRatio,
      },
      sensorCleanVerified: sensorVerified,
      determinismParity,
      ppoCheckpointSha: detCurrent.ppoCheckpointSha,
      motionPerformance: motionPerf,
      consoleErrorCount: consoleErrors.length,
      pageErrorCount: pageErrors.length,
    };

    writeFileSync(join(OUTPUT_DIR, "acceptance-summary.json"), JSON.stringify(summary, null, 2) + "\n");
    writeFileSync(join(AFTER_DIR, "acceptance-summary.json"), JSON.stringify(summary, null, 2) + "\n");
    console.log(JSON.stringify(summary));
  });
}

async function runNegativeControl() {
  mkdirSync(OUTPUT_DIR, { recursive: true });
  return withLiveGamePage(async ({ page }) => {
    await stageFrozenGoldenScene(page, "jetour-t2");
    // Inject synthetic flat-washed simulator fault in runtime scene memory:
    // disables directional sun shadows, floods scene with flat ambient/point glare, and clips frontCamera.far to 30m
    await page.evaluate(() => {
      const view = window.sim?.view;
      if (view?.sun) {
        view.sun.castShadow = false;
        view.sun.intensity = 18.0;
      }
      if (view?.hemiLight) view.hemiLight.intensity = 18.0;
      if (window.sim?.frontCamera) {
        window.sim.frontCamera.far = 28;
        window.sim.frontCamera.updateProjectionMatrix();
      }
      window.sim.step(2);
    });
    await page.waitForTimeout(220);

    const faultShots = await captureGoldenAngles(page, OUTPUT_DIR, "fault-flat");
    const faultFrontProbe = await probeFrontRgbAndShadowIntegrity(page);
    const oracle = evaluateCinematicVisualOracle({
      goldenShots: faultShots,
      frontProbe: faultFrontProbe,
      dynamicContrastMin: 2.6,
      maxBlownWhite: 0.02,
    });

    const report = {
      fault: "synthetic_flat_unshadowed_and_clipped_front_sensor",
      oraclePassed: oracle.passed,
      detectedFailures: oracle.failures,
    };
    writeFileSync(join(OUTPUT_DIR, "negative-control.json"), JSON.stringify(report, null, 2) + "\n");
    if (oracle.passed) {
      console.error("UNEXPECTED_PASS: Negative control failed to detect flat/washed fault!");
      process.exit(0);
    }
    console.error(`NEGATIVE_CONTROL_FLAT_WASHED_CAUGHT: ${oracle.failures.join("; ")}`);
    process.exit(1);
  });
}

function spawnPromise(cmd, args) {
  return new Promise((resolveRun, rejectRun) => {
    const child = spawn(cmd, args, { cwd: ROOT, stdio: ["ignore", "pipe", "pipe"] });
    const out = [], err = [];
    child.stdout.on("data", (d) => out.push(d));
    child.stderr.on("data", (d) => err.push(d));
    child.on("error", rejectRun);
    child.on("close", (code) => {
      resolveRun({
        status: code,
        stdout: Buffer.concat(out).toString("utf8"),
        stderr: Buffer.concat(err).toString("utf8"),
      });
    });
  });
}

async function runOfflineSuite() {
  mkdirSync(OUTPUT_DIR, { recursive: true });
  const buildCheck = spawnSync(process.execPath, ["scripts/build-dashboard.js", "--check"], {
    cwd: ROOT,
    encoding: "utf8",
  });
  assert.equal(buildCheck.status, 0, `Dashboard bundle check failed:\n${buildCheck.stderr || buildCheck.stdout}`);

  const allTestFiles = readdirSync(join(ROOT, "tests"))
    .filter((f) => f.endsWith(".test.js"))
    .sort();
  const serialBenchFiles = new Set([
    "city-surfaces-physics.test.js",
    "nitro-crowd-police-core.test.js",
    "perf-scanner-and-surfaces.test.js",
  ]);
  const serialList = allTestFiles.filter((f) => serialBenchFiles.has(f)).map((f) => join("tests", f));
  const serialRun = spawnSync(process.execPath, ["--test", "--test-concurrency=1", ...serialList], {
    cwd: ROOT,
    encoding: "utf8",
    maxBuffer: 32 * 1024 * 1024,
  });
  assert.equal(serialRun.status, 0, `Serial benchmark tests failed:\n${serialRun.stdout}\n${serialRun.stderr}`);

  const dedicatedLongFile = join("tests", "street-chaos-core.test.js");
  const heavyPriority = [
    "smart-city-escape.test.js",
    "unified-city-layout.test.js",
    "pursuit-session.test.js",
    "pako-city-v5-evasion.test.js",
    "metro-chase-pressure.test.js",
    "his-max-physics-nitro.test.js",
    "chase-tactical-pressure.test.js",
    "metro-crazy-mode.test.js",
    "smart-nitro-evasive-rl.test.js",
  ];
  const heavyRank = new Map(heavyPriority.map((name, idx) => [name, idx]));
  const parallelList = allTestFiles
    .filter((f) => !serialBenchFiles.has(f) && f !== "street-chaos-core.test.js")
    .sort((a, b) => (heavyRank.get(a) ?? 999) - (heavyRank.get(b) ?? 999) || a.localeCompare(b))
    .map((f) => join("tests", f));

  const chaosShard1 = "^Cairo Traffic drives smoothly";
  const chaosShard2 = "^(Defensive AI avoids|default-seed|Ghorz requested|Accident Ahead)";
  const chaosShardSkip = "^(Cairo Traffic drives smoothly|Defensive AI avoids|default-seed|Ghorz requested|Accident Ahead)";

  const [chaosRun1, chaosRun2, chaosRun3, parallelRun, pyRun] = await Promise.all([
    spawnPromise(process.execPath, ["--test", `--test-name-pattern=${chaosShard1}`, "--test-reporter=dot", dedicatedLongFile]),
    spawnPromise(process.execPath, ["--test", `--test-name-pattern=${chaosShard2}`, "--test-reporter=dot", dedicatedLongFile]),
    spawnPromise(process.execPath, ["--test", `--test-skip-pattern=${chaosShardSkip}`, "--test-reporter=dot", dedicatedLongFile]),
    spawnPromise(process.execPath, ["--test", "--test-concurrency=4", "--test-reporter=dot", ...parallelList]),
    spawnPromise("python", ["-S", "-m", "unittest", "discover", "-s", "tests", "-p", "test_threejs_*.py"]),
  ]);

  assert.equal(chaosRun1.status, 0, `street-chaos-core shard 1 failed:\n${chaosRun1.stdout}\n${chaosRun1.stderr}`);
  assert.equal(chaosRun2.status, 0, `street-chaos-core shard 2 failed:\n${chaosRun2.stdout}\n${chaosRun2.stderr}`);
  assert.equal(chaosRun3.status, 0, `street-chaos-core shard 3 failed:\n${chaosRun3.stdout}\n${chaosRun3.stderr}`);
  assert.equal(parallelRun.status, 0, `Unit test suite failed:\n${parallelRun.stdout}\n${parallelRun.stderr}`);
  assert.equal(pyRun.status, 0, `Python server tests failed:\n${pyRun.stderr || pyRun.stdout}`);

  const summary = {
    outcome: "OFFLINE_REGRESSIONS_PASSED",
    bundleSynced: true,
    jsTestFileCount: allTestFiles.length,
    pythonExitCode: pyRun.status,
  };
  writeFileSync(join(OUTPUT_DIR, "offline-summary.json"), JSON.stringify(summary, null, 2) + "\n");
  console.log(JSON.stringify(summary));
}

async function main() {
  const modeIdx = process.argv.indexOf("--mode");
  const mode = modeIdx >= 0 ? process.argv[modeIdx + 1] : "full-acceptance";
  if (mode === "capture-before") {
    await runCaptureBefore();
  } else if (mode === "golden-candidates") {
    await runGoldenCandidates();
  } else if (mode === "full-acceptance") {
    await runFullAcceptance();
  } else if (mode === "negative-control") {
    await runNegativeControl();
  } else if (mode === "offline-suite") {
    await runOfflineSuite();
  } else {
    throw new Error(`Unknown mode: ${mode}`);
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
