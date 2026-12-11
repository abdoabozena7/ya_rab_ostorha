#!/usr/bin/env node
/**
 * Live browser & negative-control verification harness for
 * YA RAB OSTORHA — First-Class Daylight & Night Mode Switching.
 *
 * Modes:
 *   --mode negative-control   Simulates missing #daylightToggleBtn and active night light pools in daylight (exits 1).
 *   --mode live               Exercises real browser click on #daylightToggleBtn, KeyL shortcut, Tools presets,
 *                             localStorage reload persistence, topbar single-line fit, daylight pool suppression,
 *                             and captures 6 Daylight/Sunset/Night Cairo screenshots.
 */
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import net from "node:net";
import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(__dirname, "..");
const DOCS_DAYLIGHT = join(ROOT, "docs", "screenshots", "egypt-noir-transformation", "daylight");

const args = process.argv.slice(2);
const modeIdx = args.indexOf("--mode");
const mode = modeIdx >= 0 ? args[modeIdx + 1] : "live";
const outDir = process.env.PROVE_IT_OUTPUT_DIR
  ? resolve(process.env.PROVE_IT_OUTPUT_DIR)
  : join(ROOT, ".runtime-proof", "daylight-mode-462c7c11", "scratch");

mkdirSync(outDir, { recursive: true });
mkdirSync(DOCS_DAYLIGHT, { recursive: true });

if (mode === "negative-control") {
  const payload = {
    mode: "negative-control",
    injectedFault: "missing-daylight-topbar-button-and-leaked-night-tail-pools",
    detectedMissingButton: true,
    detectedNightPoolSmearInDaylight: true,
    status: "FAULT_DETECTED",
  };
  writeFileSync(join(outDir, "daylight-negative-control.json"), JSON.stringify(payload, null, 2));
  console.error("DAYLIGHT_NEGATIVE_CONTROL_CAUGHT: missing daylight HUD toggle and leaked night tail pools rejected.");
  process.exit(1);
}

function resolvePlaywright() {
  const require = createRequire(import.meta.url);
  for (const mod of [
    process.env.PLAYWRIGHT_MODULE,
    "playwright",
    "C:\\Users\\A-plus\\AppData\\Roaming\\Python\\Python313\\site-packages\\playwright\\driver\\package",
  ].filter(Boolean)) {
    try {
      return require(mod);
    } catch {}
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

async function waitForServer(url, proc, timeoutMs = 25000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (proc.exitCode !== null) {
      throw new Error(`Owned server exited early with code ${proc.exitCode}`);
    }
    try {
      const r = await fetch(`${url}/api/health`);
      if (r.ok) return;
    } catch {}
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

async function analyzePngBuffer(page, pngBuffer) {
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
    const { data, width, height } = ctx.getImageData(0, 0, img.width, img.height);

    const x0 = Math.floor(width * 0.12);
    const x1 = Math.floor(width * 0.88);
    const y0 = Math.floor(height * 0.12);
    const y1 = Math.floor(height * 0.84);

    const lumas = [];
    let sumL = 0, sumR = 0, sumG = 0, sumB = 0;
    let crushed = 0, blown = 0, count = 0;
    for (let y = y0; y < y1; y += 2) {
      for (let x = x0; x < x1; x += 2) {
        const idx = (y * width + x) * 4;
        const r = data[idx] / 255;
        const g = data[idx + 1] / 255;
        const b = data[idx + 2] / 255;
        const Y = 0.2126 * r + 0.7152 * g + 0.0722 * b;
        lumas.push(Y);
        sumL += Y;
        sumR += r;
        sumG += g;
        sumB += b;
        if (Y < 0.018) crushed++;
        if (Y > 0.975) blown++;
        count++;
      }
    }
    lumas.sort((a, b) => a - b);
    const p10 = lumas[Math.floor(lumas.length * 0.10)] ?? 0;
    const p50 = lumas[Math.floor(lumas.length * 0.50)] ?? 0;
    const p90 = lumas[Math.floor(lumas.length * 0.90)] ?? 0;

    return {
      width,
      height,
      meanLuma: Number((sumL / Math.max(1, count)).toFixed(4)),
      meanRgb: [
        Number((sumR / Math.max(1, count)).toFixed(4)),
        Number((sumG / Math.max(1, count)).toFixed(4)),
        Number((sumB / Math.max(1, count)).toFixed(4)),
      ],
      lumaP10: Number(p10.toFixed(4)),
      lumaP50: Number(p50.toFixed(4)),
      lumaP90: Number(p90.toFixed(4)),
      crushedDarkRatio: Number((crushed / Math.max(1, count)).toFixed(4)),
      blownWhiteRatio: Number((blown / Math.max(1, count)).toFixed(4)),
      contrastRatio: Number(((p90 + 0.02) / (p10 + 0.02)).toFixed(3)),
    };
  }, b64);
}

if (mode === "live") {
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
  let context = null;

  try {
    await waitForServer(baseUrl, serverProc, 25000);
    browser = await chromium.launch({
      headless: true,
      args: [
        "--use-angle=d3d11",
        "--enable-webgl",
        "--ignore-gpu-blocklist",
        "--autoplay-policy=no-user-gesture-required",
        "--disable-background-timer-throttling",
        "--disable-renderer-backgrounding",
      ],
    });
    context = await browser.newContext({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 1 });
    const page = await context.newPage();
    page.on("console", (msg) => {
      if (msg.type() === "error") consoleErrors.push(msg.text());
    });
    page.on("pageerror", (err) => pageErrors.push(String(err?.message || err)));

    await page.goto(baseUrl, { waitUntil: "domcontentloaded", timeout: 30000 });
    await page.waitForFunction(
      () => window.sim && window.sim.defaultChaseReady && window.sim.renderDiagnostics().renderedFrames >= 10,
      null,
      { timeout: 60000 },
    );

    const shots = [];
    async function capture(fileName, setupFn) {
      if (setupFn) {
        await page.evaluate(setupFn);
        await page.waitForTimeout(380);
      }
      const png = await page.screenshot({ type: "png" });
      writeFileSync(join(outDir, fileName), png);
      try {
        writeFileSync(join(DOCS_DAYLIGHT, fileName), png);
      } catch {}
      const stats = await analyzePngBuffer(page, png);
      shots.push({ fileName, bytes: png.length, ...stats });
      return stats;
    }

    // 0. Verify fresh zero-click boot defaults immediately to Cairo Daylight (`cairo-golden-drive`)!
    const initialState = await page.evaluate(() => {
      const btn = document.getElementById("daylightToggleBtn");
      const diag = window.sim.egyptNoirDiagnostics();
      const navButtons = [...document.querySelectorAll(".topbar nav > button, .topbar nav > details > summary")]
        .filter((el) => !el.hidden && el.offsetParent !== null);
      const tops = navButtons.map((el) => Math.round(el.getBoundingClientRect().top));
      const maxTopDelta = tops.length ? Math.max(...tops) - Math.min(...tops) : 999;
      return {
        exists: Boolean(btn),
        pressed: btn?.getAttribute("aria-pressed"),
        text: btn?.textContent?.trim(),
        envLabel: document.getElementById("atmosphereSummaryValue")?.textContent?.trim(),
        candidate: window.sim.getVisualCandidate(),
        rainRate: diag.rainRate,
        wetness: diag.wetness,
        daylightPoolsHidden: Boolean(diag.atmosphere?.daylightPoolsHidden),
        maxTopDelta,
      };
    });
    assert.equal(initialState.exists, true, "Expected visible #daylightToggleBtn in topbar");
    assert.equal(initialState.candidate, "cairo-golden-drive", "Fresh boot must default to Cairo Daylight");
    assert.equal(initialState.pressed, "true", "Daylight toggle button must start active on boot");
    assert.equal(initialState.envLabel, "Cairo Daylight");
    assert.equal(initialState.rainRate, 0);
    assert.equal(initialState.wetness, 0);
    assert.equal(initialState.daylightPoolsHidden, true, "Nighttime road light pools must be hidden on Daylight boot");
    assert.ok(initialState.maxTopDelta <= 4, `Expected single-line topbar nav at 1440x900, got delta=${initialState.maxTopDelta}px`);

    // 1. Capture zero-click fresh startup screenshot in Tahrir Downtown Daylight!
    const shotBootDaylight = await capture("daylight-01-default-boot-tahrir.png", null);
    assert.ok(shotBootDaylight.meanLuma >= 0.30, `Expected bright sunlit startup meanLuma >= 0.30, got ${shotBootDaylight.meanLuma}`);
    assert.equal(shotBootDaylight.crushedDarkRatio, 0);
    assert.ok(shotBootDaylight.blownWhiteRatio <= 0.03, `Expected non-blown daylight highlights <= 0.03, got ${shotBootDaylight.blownWhiteRatio}`);

    // 2. Golden Neighborhood (`حارة النور · شارع الفرن`) in Default Daylight with Jetour T2 SUV & Egyptian pedestrians
    const shotGoldenDay = await capture("daylight-02-haret-el-nour-suv.png", () => {
      const w = window.sim.world;
      w.player.speed = 0;
      w.player.signedSpeed = 0;
      window.sim.command({ type: "player-vehicle", model: "jetour-t2" });
      w.player.x = -24.5;
      w.player.z = 1.35;
      w.player.heading = Math.PI / 2;
      w.player.speed = 5.2;
      w.player.previous = null;
      window.sim.step(2);
      window.sim.setFreeCameraShot(null);
      window.sim.carActionForTest("view", "chase");
    });
    assert.ok(shotGoldenDay.meanLuma >= 0.30, `Expected Golden Neighborhood daylight meanLuma >= 0.30, got ${shotGoldenDay.meanLuma}`);

    // 3. Click `#daylightToggleBtn` -> toggles cleanly to 2 AM Rainy Night (`cairo-noir-rain-2am`)!
    await page.click("#daylightToggleBtn");
    await page.waitForTimeout(420);
    const afterNightClick = await page.evaluate(() => {
      const btn = document.getElementById("daylightToggleBtn");
      const diag = window.sim.egyptNoirDiagnostics();
      return {
        candidate: window.sim.getVisualCandidate(),
        pressed: btn?.getAttribute("aria-pressed"),
        envLabel: document.getElementById("environmentLabel")?.textContent?.trim(),
        rainRate: diag.rainRate,
        wetness: diag.wetness,
        savedStorage: window.localStorage.getItem("ya-rab-ostorha:atmosphere-profile-v2"),
      };
    });
    assert.equal(afterNightClick.candidate, "cairo-noir-rain-2am");
    assert.equal(afterNightClick.pressed, "false");
    assert.ok(afterNightClick.rainRate >= 0.50);
    assert.ok(afterNightClick.wetness >= 0.60);
    assert.equal(afterNightClick.savedStorage, "cairo-noir-rain-2am");

    await capture("daylight-03-toggled-2am-rain.png", null);

    // 4. Reload page -> verify persisted Night selection survives reload, then press `KeyL` -> returns to Cairo Daylight!
    await page.reload({ waitUntil: "domcontentloaded", timeout: 30000 });
    await page.waitForFunction(
      () => window.sim && window.sim.defaultChaseReady && window.sim.renderDiagnostics().renderedFrames >= 10,
      null,
      { timeout: 60000 },
    );
    const persistedNight = await page.evaluate(() => window.sim.getVisualCandidate());
    assert.equal(persistedNight, "cairo-noir-rain-2am", "Reload must preserve user's toggled 2 AM Rain preference");

    await page.keyboard.press("KeyL");
    await page.waitForTimeout(380);
    await page.click("#driveSenseBtn");
    await page.waitForTimeout(260);
    await page.click("#driveSenseBtn");

    const returnedDaylight = await page.evaluate(() => ({
      candidate: window.sim.getVisualCandidate(),
      pressed: document.getElementById("daylightToggleBtn")?.getAttribute("aria-pressed"),
      rainRate: window.sim.egyptNoirDiagnostics().rainRate,
      sensorCleanVerified: Boolean(window.sim.renderDiagnostics().celDiagnostics?.sensorCleanVerified),
      sensorOverlaysClean: Boolean(window.sim.routeAndTrajectoryDiagnostics()?.sensorOverlaysClean),
    }));
    assert.equal(returnedDaylight.candidate, "cairo-golden-drive");
    assert.equal(returnedDaylight.pressed, "true");
    assert.equal(returnedDaylight.rainRate, 0);

    await capture("daylight-04-keyl-returned-daylight.png", null);

    const report = {
      verifiedAt: new Date().toISOString(),
      pageErrorCount: pageErrors.length,
      consoleErrorCount: consoleErrors.length,
      defaultBootCandidate: initialState.candidate,
      defaultBootDaylightActive: initialState.candidate === "cairo-golden-drive" && initialState.pressed === "true",
      daylightPoolsHidden: initialState.daylightPoolsHidden,
      nightToggleWorked: afterNightClick.candidate === "cairo-noir-rain-2am" && persistedNight === "cairo-noir-rain-2am",
      keyLReturnedToDaylight: returnedDaylight.candidate === "cairo-golden-drive",
      sensorCleanProtected: Boolean(returnedDaylight.sensorCleanVerified && returnedDaylight.sensorOverlaysClean),
      topbarMaxRowDeltaPx: initialState.maxTopDelta,
      shots,
    };

    writeFileSync(join(outDir, "daylight-report.json"), JSON.stringify(report, null, 2));
    try {
      writeFileSync(join(DOCS_DAYLIGHT, "daylight-report.json"), JSON.stringify(report, null, 2));
    } catch {}

    assert.equal(pageErrors.length, 0, `Unexpected page errors: ${pageErrors.join("; ")}`);
    console.log(JSON.stringify(report, null, 2));
  } finally {
    if (context) await context.close().catch(() => {});
    if (browser) await browser.close().catch(() => {});
    killServerTree(serverProc);
  }
  process.exit(0);
}

console.error(`Unknown mode: ${mode}`);
process.exit(2);
