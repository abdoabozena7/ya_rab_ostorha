#!/usr/bin/env node
/**
 * Parallel Futures live-browser verifier.
 *
 *   node tools/verify-parallel-futures-live-browser.mjs        (sealed command, no arguments)
 *
 * Drives the REAL game page (standalone Three.js server, live Metro City) in Chromium and proves, from live
 * telemetry only, the "Parallel Futures" cinematic decision presentation:
 *   - the player drives with real keyboard events (trusted key events, tick-stamped) into a developing emergency;
 *   - the World freezes at the decision tick (sim tick constant, actors static) while the camera moves;
 *   - translucent hypothetical ego vehicles emerge from the recorded planning trace and travel along the trace's
 *     predicted trajectories (position error <= 0.6 m); rejected and uncertain futures are shown;
 *   - the selected future is revealed only after the verdict beat; rejected futures dissolve; the chosen one
 *     reintegrates; time restores; the actual AI executes the selected program (authority > 0) and replans;
 *   - fairness (presentation on vs off: identical per-tick World hashes), compact mode, sensor-clean front camera
 *     frame, no physical ghost actors, the six original AI Survive scenarios, City population preserved.
 *
 * Nothing is injected: the page is only observed through its window.sim diagnostics and driven by real keyboard
 * input (and the real Pause/Resume button). Every boolean is computed from recorded telemetry by the pure audits
 * in tools/lib/pf-live-audits.mjs; the audits are also run on deliberately corrupted copies of the recorded data
 * (negative controls) and must detect every fault.
 *
 * Which scenario/key schedule is demonstrated is found at run time, from a fixed ordered candidate list: each
 * candidate is probed in real time with the presentation off (same real key events, same observer; a key press is
 * made while the game is briefly paused at an exact tick so that probe and demonstration see the same World), and
 * the first candidate whose first major decision trace judges >= 1 rejected and >= 1 uncertain future, whose human
 * control lasts >= 2 s and that has a slow-motion lead is demonstrated on a freshly loaded page. Nothing about the
 * planner's weights, candidate counts or ids is assumed.
 *
 * Output (PROVE_IT_OUTPUT_DIR, default .runtime-proof/pf-live-browser-dev/): pf-live-browser.json, PNG screenshots
 * of the distinct phases and a WebM video of the final demonstration. Exit code 0 when the run completed (checks
 * may still have failed), non-zero only on a crash.
 *
 * Development switches (not used by the sealed command): PF_LIVE_HEADLESS=1, PF_LIVE_CANDIDATES="scenario:seed:keyScript,..."
 * (skips the probes), PF_LIVE_NO_PROBE=1, PF_LIVE_MAX_ATTEMPTS=n, PF_LIVE_SKIP="fairness,compact", PF_LIVE_BUDGET_S=n,
 * PF_LIVE_VERBOSE=1 (probe and exact-key timing lines).
 */
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import net from "node:net";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright";
import { validatePlanningTrace } from "../src/reinforcement/parallel-futures-contracts.js";
import * as audits from "./lib/pf-live-audits.mjs";
import * as pg from "./lib/pf-live-page.mjs";
import { inspectWebm } from "./lib/pf-live-video.mjs";

const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(__dirname, "..");
const OUT = resolve(process.env.PROVE_IT_OUTPUT_DIR || join(ROOT, ".runtime-proof", "pf-live-browser-dev"));
const T_START = Date.now();
const BUDGET_S = Number(process.env.PF_LIVE_BUDGET_S ?? 840);
const MAX_ATTEMPTS = Number(process.env.PF_LIVE_MAX_ATTEMPTS ?? 4);
const SKIP = new Set((process.env.PF_LIVE_SKIP ?? "").split(",").map((s) => s.trim()).filter(Boolean));
const SYSTEM_ID = "parallel-futures-v1";
const ORIGINAL_SIX = ["pincer-crossfire", "rolling-box-trap", "cul-de-sac-trap", "crosswalk-split-hazard", "alley-chicane-ambush", "relentless-gauntlet"];
const TICKS_PER_S = 60;

/**
 * Fixed, ordered demo candidates (scenario, seed, real key script). Which candidate gives a first decision trace
 * with >= 1 rejected AND >= 1 uncertain future depends on the planner (engine, prior weights), so it is found at
 * run time: every candidate is first PROBED in real time with the presentation off (same City, same real key
 * events, same observer), and the demonstration runs the first probe-approved candidate on a freshly loaded page.
 * The structure that makes "uncertain-erratic-weaver" seed pf-live-01 the base scenario does not depend on the
 * planner (see STRUCTURE_NOTES): it is the only scanned emergency in which the human keeps control for >= 2 s
 * before the AI takes authority, and pressing the throttle at tick N >= 16 gives an early hazard that resolves
 * itself followed by the real emergency about N + 115 ticks later, with a slow-motion lead before the decision.
 */
const DEFAULT_CANDIDATES = [24, 18, 30, 21, 16, 26, 20, 28, 22, 32].map((n) => ({
  id: `erratic-weaver-01-throttle-${n}`, scenarioId: "uncertain-erratic-weaver", seed: "pf-live-01", keyScript: `throttle@${n}`,
}));

/**
 * Development-time facts about the catalog (FSM timelines of the staged emergencies, measured by stepping the
 * paused scenario with the key pressed for real). They are structural - independent of the decision engine and
 * of the prior weights - and informational only: nothing below is checked or assumed at run time; the run's own
 * evidence is the probes and the live demonstration.
 */
const STRUCTURE_NOTES = {
  weaverSeed01KeyTickToTimeline: [
    { keyTick: 0, note: "no early hazard; RISK_MONITORING ~85, EMERGING_HAZARD ~87, AI authority ~117 (1.95 s of human control)" },
    { keyTick: "2-13", note: "no early hazard; EMERGING_HAZARD ~121-127, AI authority 3 ticks later (~2.0 s of human control, ~3-tick slow-motion lead)" },
    { keyTick: ">= 16", note: "an early hazard (tick 15 to N+35) that resolves itself, then EMERGING_HAZARD ~N+115 and AI authority 3 ticks later (> 2.3 s of human control, ~20-tick slow-motion lead)" },
  ],
  otherScenarios: "all 14 emergency scenarios of the catalog were scanned (seed pf-live-01, throttle at tick 0 or 6): al-warraq A/B/C, front-and-rear squeeze, ghorz cut-in, lateral-frontal, stopped queue, closing gap, wet sand, sensor dropout and minimum risk leave manual driving at tick 1-49 (<= 0.8 s of human control); night-rain seeds 01-08: AI authority at tick 70-106 (<= 1.8 s); weaver seeds 02-10: AI authority no later than tick ~92 (< 1.55 s); occluded-pedestrian seeds 01-03: EMERGING_HAZARD at tick 127-175 but the AI never takes authority and no decision is committed",
};

/**
 * Real key events scheduled by World tick relative to the tick at which the scenario is resumed. An event with
 * `at: 0` and `paused: true` is a real key press made while the staged scenario is still paused (the player
 * holds the throttle, then presses Resume), so its effective tick is exactly 0 - independent of wall-clock jitter.
 * "throttle@N" presses W at tick N (jittered by the page's wall-clock tick rate).
 */
function keyScript(name) {
  const fixed = {
    "hold-throttle": [{ at: 0, paused: true, action: "down", code: "KeyW" }],
    "tap-then-throttle": [
      { at: 1, action: "down", code: "KeyA" },
      { at: 3, action: "up", code: "KeyA" },
      { at: 6, action: "down", code: "KeyW" },
    ],
    "brake-then-throttle": [
      { at: 6, action: "down", code: "Space" },
      { at: 24, action: "up", code: "Space" },
      { at: 44, action: "down", code: "KeyW" },
    ],
  };
  if (fixed[name]) return fixed[name];
  const m = /^throttle@(\d+)$/.exec(name ?? "");
  if (m) return [{ at: Number(m[1]), action: "down", code: "KeyW", exact: true }];
  return null;
}

const candidates = (() => {
  const spec = process.env.PF_LIVE_CANDIDATES;
  if (!spec) return DEFAULT_CANDIDATES;
  return spec.split(",").map((s, i) => {
    const [scenarioId, seed, keyScript] = s.trim().split(":");
    return { id: `env-${i + 1}`, scenarioId, seed, keyScript: keyScript || "hold-throttle" };
  });
})();

// ---------------------------------------------------------------------------------------------------------
// small utilities
// ---------------------------------------------------------------------------------------------------------
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const elapsedS = () => (Date.now() - T_START) / 1000;
const log = (...args) => console.log(`[${elapsedS().toFixed(1).padStart(6)}s]`, ...args);
const round = (v, d = 3) => (Number.isFinite(v) ? Math.round(v * 10 ** d) / 10 ** d : v);
const errMsg = (e) => String(e?.stack ?? e?.message ?? e).split("\n").slice(0, 4).join(" | ");

function getFreePort() {
  return new Promise((res, rej) => {
    const srv = net.createServer();
    srv.listen(0, "127.0.0.1", () => {
      const { port } = srv.address();
      srv.close(() => res(port));
    });
    srv.on("error", rej);
  });
}

async function waitForServer(url, timeoutMs = 60000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      if ((await fetch(`${url}/api/health`)).ok) return true;
    } catch {
      // retry
    }
    await sleep(250);
  }
  throw new Error(`Timed out waiting for the Three.js server at ${url}`);
}

function fileInfo(path) {
  return existsSync(path) ? { path, bytes: statSync(path).size } : { path, bytes: 0 };
}

// ---------------------------------------------------------------------------------------------------------
// which browser bundle ran: SHA-256 of the checked-in assets (on disk, as served, as loaded by the page)
// ---------------------------------------------------------------------------------------------------------
const sha256 = (buf) => createHash("sha256").update(buf).digest("hex");
const BUNDLE_FILES = [
  "public/threejs/game.bundle.js",
  "public/threejs/game.styles.css",
  "public/threejs/pursuit-lab-worker.bundle.js",
  "public/threejs/parallel-futures-prior-v1.json",
  "index.html",
];
const servedByPage = new Map();

function hashBundlesOnDisk() {
  return BUNDLE_FILES.map((rel) => {
    const p = join(ROOT, rel);
    if (!existsSync(p)) return { path: rel, present: false };
    const buf = readFileSync(p);
    return { path: rel, present: true, bytes: buf.length, sha256: sha256(buf), modified: statSync(p).mtime.toISOString() };
  });
}

/** SHA-256 of every same-origin script/style/data response the page actually loads (what the browser ran). */
function trackServedAssets(page, origin) {
  page.on("response", (resp) => {
    void (async () => {
      try {
        const u = new URL(resp.url());
        if (u.origin !== origin || resp.status() !== 200) return;
        if (!/\.(?:js|mjs|css|json|html)$/i.test(u.pathname) && u.pathname !== "/") return;
        const body = await resp.body();
        servedByPage.set(u.pathname, { path: u.pathname, bytes: body.length, sha256: sha256(body) });
      } catch {
        // the body is no longer available (redirect, aborted request): the direct fetch below covers the main files
      }
    })();
  });
}

async function hashBundlesAsServed(baseUrl) {
  const out = [];
  for (const rel of BUNDLE_FILES) {
    const urlPath = rel === "index.html" ? "/" : `/${rel}`;
    try {
      const res = await fetch(`${baseUrl}${urlPath}`);
      const buf = Buffer.from(await res.arrayBuffer());
      out.push({ path: rel, url: urlPath, status: res.status, bytes: buf.length, sha256: sha256(buf) });
    } catch (e) {
      out.push({ path: rel, url: urlPath, error: errMsg(e) });
    }
  }
  return out;
}

function gitHead() {
  try {
    const r = spawnSync("git", ["rev-parse", "--short", "HEAD"], { cwd: ROOT, encoding: "utf8", timeout: 10000 });
    return r.status === 0 ? r.stdout.trim() : null;
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------------------------------------
// browser / page
// ---------------------------------------------------------------------------------------------------------
const GPU_ARGS = [
  "--use-angle=d3d11",
  "--force_high_performance_gpu",
  "--enable-webgl",
  "--ignore-gpu-blocklist",
  "--mute-audio",
  "--disable-renderer-backgrounding",
  "--disable-backgrounding-occluded-windows",
  "--disable-background-timer-throttling",
  "--disable-features=CalculateNativeWinOcclusion",
];

async function launchBrowser(headed) {
  const args = headed ? GPU_ARGS : ["--use-gl=angle", ...GPU_ARGS];
  return chromium.launch({ headless: !headed, args });
}

const READY = () => Boolean(window.sim?.emergencyIntelligence && window.sim?.emergencyModelsReady && window.sim?.parallelFutures && window.sim?.world);

async function openPage(browser, baseUrl, sink) {
  const context = await browser.newContext({ viewport: { width: 1280, height: 720 }, deviceScaleFactor: 1 });
  const page = await context.newPage();
  page.setDefaultTimeout(120000);
  trackServedAssets(page, new URL(baseUrl).origin);
  page.on("pageerror", (e) => sink.push({ kind: "pageerror", message: String(e?.message ?? e).slice(0, 400) }));
  page.on("console", (m) => {
    if (m.type() === "error") sink.push({ kind: "console.error", message: m.text().slice(0, 400) });
  });
  page.on("crash", () => sink.push({ kind: "crash", message: "page crashed" }));
  const t0 = Date.now();
  await page.goto(baseUrl, { waitUntil: "domcontentloaded" });
  await page.waitForFunction(READY, null, { timeout: 480000 });
  await page.evaluate(pg.pageInstall, {});
  await sleep(800);
  return { context, page, loadMs: Date.now() - t0 };
}

async function reloadPage(page) {
  const t0 = Date.now();
  await page.reload({ waitUntil: "domcontentloaded" });
  await page.waitForFunction(READY, null, { timeout: 480000 });
  await page.evaluate(pg.pageInstall, {});
  await sleep(800);
  return Date.now() - t0;
}

async function measureFps(page, ms = 3000) {
  const a = await page.evaluate(() => window.sim.fastFrameMetrics().renderedFrames);
  const t0 = Date.now();
  await sleep(ms);
  const b = await page.evaluate(() => window.sim.fastFrameMetrics().renderedFrames);
  return round((b - a) / ((Date.now() - t0) / 1000), 1);
}

/** Frame rate right after load can be depressed by shader prewarm/model uploads: sample until it settles. */
async function settledFps(page, { tries = 8, ms = 2500 } = {}) {
  let best = 0;
  const samples = [];
  for (let i = 0; i < tries; i++) {
    const fps = await measureFps(page, ms);
    samples.push(fps);
    best = Math.max(best, fps);
    if (fps >= 12) break;
  }
  return { fps: best, samples };
}

async function environmentInfo(page, headed, fps, loadMs) {
  const rd = await page.evaluate(() => {
    const d = window.sim.renderDiagnostics();
    return {
      renderer: d.renderer, backend: d.backend, graphicsAdapter: d.graphicsAdapter, gpuTier: d.gpuTier,
      width: d.width, height: d.height, pixelRatio: d.pixelRatio,
    };
  });
  const ua = await page.evaluate(() => navigator.userAgent);
  return { headed, idleFps: fps, loadMs, viewport: { width: 1280, height: 720 }, ...rd, userAgent: ua };
}

// ---------------------------------------------------------------------------------------------------------
// screenshots: CDP capture (optimised for speed, falls back to Playwright's screenshot)
// ---------------------------------------------------------------------------------------------------------
const cdpSessions = new WeakMap();

async function shot(page, dir, name) {
  mkdirSync(dir, { recursive: true });
  const file = join(dir, `${name}.png`);
  const t0 = Date.now();
  let method = "cdp Page.captureScreenshot (optimizeForSpeed)";
  try {
    let cdp = cdpSessions.get(page);
    if (!cdp) {
      cdp = await page.context().newCDPSession(page);
      cdpSessions.set(page, cdp);
    }
    const { data } = await cdp.send("Page.captureScreenshot", { format: "png", optimizeForSpeed: true, fromSurface: true });
    writeFileSync(file, Buffer.from(data, "base64"));
  } catch (e) {
    cdpSessions.delete(page);
    method = `page.screenshot (cdp failed: ${errMsg(e).slice(0, 80)})`;
    await page.screenshot({ path: file, type: "png", timeout: 60000 });
  }
  return { name, file, bytes: statSync(file).size, ms: Date.now() - t0, method };
}

// ---------------------------------------------------------------------------------------------------------
// 1. the six original AI Survive scenarios (real UI)
// ---------------------------------------------------------------------------------------------------------
async function checkOriginalSix(page, dir) {
  const res = { ok: false, error: null };
  try {
    await page.click("#pakoBtn");
    await page.waitForSelector("#pursuitSurviveScenario", { state: "visible", timeout: 30000 });
    const options = await page.$$eval("#pursuitSurviveScenario option", (opts) => opts.map((o) => ({ value: o.value, text: o.textContent.trim() })));
    const present = ORIGINAL_SIX.filter((id) => options.some((o) => o.value === id));
    const surviveButtonVisible = await page.isVisible("#pursuitSurviveBtn").catch(() => false);
    await page.selectOption("#pursuitSurviveScenario", "relentless-gauntlet");
    await page.evaluate(() => document.activeElement?.blur?.());
    const s = await shot(page, dir, "01-ai-survive-original-scenarios");
    await page.click("#pakoBtn");
    await sleep(300);
    const expanded = await page.getAttribute("#pakoBtn", "aria-expanded").catch(() => null);
    Object.assign(res, {
      ok: true,
      method: "opened the Chase panel (#pakoBtn) and read the option values of #pursuitSurviveScenario in the real UI",
      optionCount: options.length,
      originalSixPresent: present.length,
      presentIds: present,
      missing: ORIGINAL_SIX.filter((id) => !present.includes(id)),
      surviveButtonVisible,
      emergencyScenarioOptions: options.map((o) => o.value).filter((v) => v && !ORIGINAL_SIX.includes(v)),
      panelClosedAfterwards: expanded === "false",
      screenshot: s,
    });
  } catch (e) {
    res.error = errMsg(e);
  }
  return res;
}

// ---------------------------------------------------------------------------------------------------------
// 2. final demonstration
// ---------------------------------------------------------------------------------------------------------
function newAcc() {
  return { samples: [], snapshots: [], keyLog: [], execLog: [], commitLog: [], traces: new Map(), droppedSamples: 0, frameLog: [], captureMetas: [] };
}

async function drainInto(page, acc) {
  const d = await page.evaluate(pg.pageDrain);
  for (const s of d.samples) acc.samples.push(s);
  for (const s of d.snapshots) acc.snapshots.push(s);
  for (const k of d.keyLog) acc.keyLog.push(k);
  for (const e of d.execLog) acc.execLog.push(e);
  for (const c of d.commitLog) acc.commitLog.push(c);
  for (const t of d.traces) acc.traces.set(t.traceId, t);
  for (const row of d.frameLog) {
    acc.frameLog.push({
      wallMs: row[0], tick: row[1], clockMs: row[2], simScale: row[3], visualScale: row[4], phase: row[5], active: row[6] === 1,
      fsm: row[7], authority: row[8], developing: row[9] === 1, hazard: row[10], speed: row[11],
    });
  }
  for (const m of d.captureMetas) acc.captureMetas.push(m);
  acc.droppedSamples = d.droppedSamples;
}

/** Per-tick FSM/authority timeline derived from the per-frame log (a frame may cover one or two ticks). */
function ticksFromFrameLog(frameLog) {
  const out = [];
  let last = -1;
  for (const f of frameLog) {
    if (f.fsm === null || f.tick === last) continue;
    last = f.tick;
    out.push({ tick: f.tick, fsm: f.fsm, authority: f.authority });
  }
  return out;
}

/**
 * Page screenshots (CDP, with the HUD caption) of the presentation phases, taken by the monitor loop when it
 * sees the phase at `minProgress`. The loop's poll latency (~0.2 s while the cinematic renders) is longer than the
 * shortest phases, so every shot records the phase before and after the capture, and each phase also has a
 * same-frame canvas PNG (CANVAS_SHOTS) as a fallback.
 */
const PHASE_SHOTS = [
  { phase: "slowing", name: "04-slowing", minProgress: 0.5 },
  { phase: "freezing", name: "05-freezing", minProgress: 0.1 },
  { phase: "separation", name: "06-separation", minProgress: 0.3 },
  { phase: "emergence", name: "07-emergence", minProgress: 0.35 },
  { phase: "exploration", name: "08-exploration", minProgress: 0.5 },
  { phase: "verdicts", name: "09-verdicts", minProgress: 0.45 },
  { phase: "selection", name: "10-selection", minProgress: 0.4 },
  { phase: "dissolve", name: "11-dissolve", minProgress: 0.1 },
  { phase: "reintegration", name: "12-reintegration", minProgress: 0.25 },
  { phase: "restoring", name: "13-restoring", minProgress: 0.25 },
];
const CANVAS_SHOTS = PHASE_SHOTS.filter((p) => p.phase !== "slowing").map((p) => ({ label: p.name, phase: p.phase, minProgress: Math.max(0.35, p.minProgress) }));
/**
 * Same-frame, same-World-tick front-preview captures (taken inside the page right after the frame is rendered)
 * while the overlay shows different amounts of futures, plus a control after time restore.
 */
const CAPTURE_SCHEDULE = [
  { label: "frozen-separation", phase: "separation", minProgress: 0.7 },
  { phase: "emergence", label: "frozen-emergence", minProgress: 0.8 },
  { label: "frozen-exploration", phase: "exploration", minProgress: 0.7 },
  { label: "frozen-verdicts", phase: "verdicts", minProgress: 0.7 },
  { label: "frozen-reintegration", phase: "reintegration", minProgress: 0.6 },
  { label: "after-restore", afterRestoreTicks: 45 },
];

/** Ticks before the target at which an exact key press pauses the game and single-steps the rest. */
const EXACT_LEAD_TICKS = 8;

/**
 * Clicks a real button with a trusted mouse click at its centre (CDP mouse events). Playwright's own click first
 * waits until the element is "stable", which takes 15-20 s while the game renders under load; when another element
 * covers the button the DOM click() is used instead. Returns how the button was clicked.
 */
async function clickRealButton(page, selector) {
  const target = await page.evaluate((sel) => {
    const el = document.querySelector(sel);
    if (!el) return null;
    const r = el.getBoundingClientRect();
    const x = r.left + r.width / 2;
    const y = r.top + r.height / 2;
    const top = document.elementFromPoint(x, y);
    return { x, y, visible: r.width > 0 && r.height > 0, hit: top === el || el.contains(top) };
  }, selector);
  if (target?.visible && target.hit) {
    await page.mouse.click(target.x, target.y);
    return "trusted mouse click on the button";
  }
  await page.evaluate((sel) => document.querySelector(sel).click(), selector);
  return "DOM click() on the button (it is covered or hidden)";
}

/** Resume with the real Pause/Resume button. */
async function resumeGame(page) {
  const how = await clickRealButton(page, "#pauseBtn");
  await page.evaluate(() => document.activeElement?.blur?.());
  return how;
}

async function runKeyScript(page, t0Tick, script, dispatched, held) {
  for (const ev of script) {
    if (ev.paused) continue; // pressed before the resume (see demoAttempt)
    const target = t0Tick + ev.at;
    if (ev.exact) {
      // The browser round trip of a key press takes a variable number of ticks, which changes the trace the planner
      // produces (and the verdict mix it judges). The game is therefore paused a few ticks before the target, stepped
      // to exactly the target tick, the REAL key event is sent while it is paused and the game is resumed with the
      // real button: the key reaches the World at exactly this tick, so probe and demonstration agree tick for tick.
      const approach = await page.evaluate(pg.pageWaitForTick, { target: target - EXACT_LEAD_TICKS, timeoutMs: 30000 });
      if (approach.timedOut) break;
      const t = Date.now();
      const at = await page.evaluate(pg.pagePauseAndStepTo, { target });
      const tPaused = Date.now() - t;
      if (ev.action === "down") {
        await page.keyboard.down(ev.code);
        held.add(ev.code);
      } else {
        await page.keyboard.up(ev.code);
        held.delete(ev.code);
      }
      const tKey = Date.now() - t;
      await sleep(180); // frames keep running while paused: the game reads the key before any tick runs
      await resumeGame(page);
      dispatched.push({ code: ev.code, action: ev.action, plannedTick: target, tickAtDispatch: at.tick, exact: true, overshootTicks: at.overshoot, steppedTicks: at.steppedTicks, pausedMs: Date.now() - t });
      if (process.env.PF_LIVE_VERBOSE === "1") log(`exact key ${ev.action} ${ev.code} at tick ${at.tick} (paused ${tPaused} ms, key sent ${tKey} ms, resumed ${Date.now() - t} ms)`);
      continue;
    }
    const reached = await page.evaluate(pg.pageWaitForTick, { target, timeoutMs: 30000 });
    if (reached.timedOut) break;
    const t = Date.now();
    if (ev.action === "down") {
      await page.keyboard.down(ev.code);
      held.add(ev.code);
    } else {
      await page.keyboard.up(ev.code);
      held.delete(ev.code);
    }
    dispatched.push({ code: ev.code, action: ev.action, plannedTick: target, tickAtDispatch: reached.tick, dispatchMs: Date.now() - t });
  }
}

/** Overlay failures are console.error-class events: fold them into the run-wide error sink. */
async function collectOverlayFailures(page, sink, label) {
  try {
    const failures = await page.evaluate(() => window.sim.parallelFutures.overlayFailures());
    for (const [message, count] of Object.entries(failures)) sink.push({ kind: "overlayFailure", message: `${label}: ${message} (x${count})` });
    return failures;
  } catch {
    return null;
  }
}

async function demoAttempt({ page, candidate, attemptNo, dir, videoPath, deadlineMs, sink, abortOnCriterion = false }) {
  mkdirSync(dir, { recursive: true });
  const att = {
    attemptNo,
    candidate,
    dir,
    startedAtS: round(elapsedS(), 1),
    shots: [],
    dispatched: [],
    series: [],
    acc: newAcc(),
    notes: [],
    captures: [],
    video: { path: videoPath, error: null },
  };
  const held = new Set();
  const script = keyScript(candidate.keyScript);
  if (!script) throw new Error(`unknown key script ${candidate.keyScript}`);

  // Fresh deterministic Metro City (paused), then stage the emergency in it. The human drives: no scripted weave.
  await page.evaluate(() => {
    const sim = window.sim;
    sim.emergencyIntelligence.resetMetro();
    sim.parallelFutures.setMode("cinematic");
    return true;
  });
  await page.evaluate(() => {
    // Frames only: the per-tick World hashes are needed for the fairness runs, not for the demonstration, and the
    // recorder's per-tick diagnostics would slow the live simulation. FSM/authority per tick come from the observer.
    window.sim.parallelFutures.startRecording({ maxFrames: 60000, maxTicks: 0 });
    return true;
  });
  att.censusBefore = await page.evaluate(pg.pageActorCensus, "ambient-before-launch");
  await page.evaluate(pg.pageSamplerStart, { actorSnapshotEveryMs: 1100, feedEveryFrames: 8, captures: CAPTURE_SCHEDULE, canvasShots: CANVAS_SHOTS });
  att.launch = await page.evaluate(
    (c) => window.sim.emergencyIntelligence.startScenario({ scenarioId: c.scenarioId, seed: c.seed, systemId: "parallel-futures-v1", paused: true, initialWeaveInput: false }),
    candidate,
  );
  if (!att.launch?.ok) throw new Error(`startScenario failed: ${JSON.stringify(att.launch)}`);
  att.censusStart = await page.evaluate(pg.pageActorCensus, "scenario-start");
  await sleep(500); // frames render the staged scene (paused) and the emergency HUD
  att.entryDiag = await page.evaluate(() => {
    const d = window.sim.emergencyIntelligence.diagnostics();
    return { active: d?.active, fsmState: d?.fsmState, authority: d?.authority, takeover: d?.takeover, systemId: d?.systemId, scenarioId: d?.scenarioId, tick: window.sim.world.tick, speed: window.sim.world.player.speed, vehicleModel: window.sim.world.player.vehicleModel ?? null };
  });
  att.hudEntry = await page.evaluate(pg.pageHudState);
  await page.evaluate(() => document.activeElement?.blur?.());

  // Video of the demonstration: start before the first (paused) frame is shown.
  try {
    await page.screencast.start({ path: videoPath, size: { width: 1280, height: 720 } });
    att.video.started = true;
  } catch (e) {
    att.video.error = errMsg(e);
  }
  att.shots.push(await shot(page, dir, "02-manual-entry"));

  // Resume with the real Pause/Resume button; the key script then drives by tick.
  const t0Tick = await page.evaluate(() => window.sim.world.tick);
  att.t0Tick = t0Tick;
  for (const ev of script.filter((e) => e.paused)) {
    // A real key press while the staged scenario is still paused: the game reads the keyboard every frame, so the
    // throttle is already commanded when the first tick runs (effective tick 0, no wall-clock jitter).
    await page.keyboard.down(ev.code);
    held.add(ev.code);
    att.dispatched.push({ code: ev.code, action: ev.action, plannedTick: t0Tick, tickAtDispatch: await page.evaluate(() => window.sim.world.tick), reason: "pressed while the scenario was paused" });
  }
  if (script.some((e) => e.paused)) await sleep(250);
  att.resumeMethod = await clickRealButton(page, "#pauseBtn");
  await page.evaluate(() => document.activeElement?.blur?.());
  att.resumedAtMs = Date.now();
  const lastScriptTick = Math.max(0, ...script.filter((e) => !e.paused).map((e) => e.at));
  const keyPromise = runKeyScript(page, t0Tick, script, att.dispatched, held).catch((e) => {
    att.notes.push(`key script error: ${errMsg(e)}`);
  });

  // ----- monitor loop -----
  const st = {
    taken: new Set(),
    longSeen: false,
    longTraceId: null,
    sawRestoring: false,
    longDone: false,
    freezeTick: null,
    presentedChecked: false,
    drainAt: 0,
    wReleased: false,
    shotDriving: false,
    shotExecuting: false,
    shotReplan: false,
    lastPhase: "idle",
    slowCycle: 0,
    firstTraceVerdicts: null,
    rejectedByCriterion: false,
    stopReason: null,
  };
  att.polls = [];
  const hardEnd = Math.min(Date.now() + 240000, deadlineMs);
  while (Date.now() < hardEnd) {
    let s;
    try {
      s = await page.evaluate(pg.pageStatus);
    } catch (e) {
      att.notes.push(`status poll failed: ${errMsg(e)}`);
      break;
    }
    att.polls.push({ wallMs: s.wallMs, tick: s.tick, phase: s.phase, simScale: s.simScale });
    if (att.polls.length > 20000) att.polls.splice(0, 5000);
    if (s.phase === "slowing" && st.lastPhase !== "slowing") st.slowCycle++;
    st.lastPhase = s.phase;
    if (s.simScale === 0 && st.freezeTick === null && s.phase !== "idle") st.freezeTick = s.tick;
    if (s.simScale === 0 && s.traceId && st.longTraceId === null) st.longTraceId = s.traceId;
    // The candidate-selection rule (the brief): the first major decision trace must judge >= 1 rejected and
    // >= 1 uncertain future. A candidate that misses it is rejected right away (the next one is tried on a fresh page).
    if (s.simScale === 0 && s.traceId && st.firstTraceVerdicts === null && s.presentedVerdicts) {
      st.firstTraceVerdicts = s.presentedVerdicts;
      if (abortOnCriterion && !(s.presentedVerdicts.uncertain >= 1 && s.presentedVerdicts.rejected >= 1)) {
        st.rejectedByCriterion = true;
        st.stopReason = "selection criterion not met: the first presented trace has no rejected and/or no uncertain future";
        break;
      }
    }
    if (s.longCinematics >= 1) st.longSeen = true;
    if (s.phase === "restoring" && st.longTraceId !== null && s.traceId === st.longTraceId) st.sawRestoring = true;
    // The long cinematic is over as soon as its restore ended: the director may go idle for less than a poll
    // interval when later (periodic) decisions queue another presentation, so "idle" is not required.
    if (st.longSeen && st.sawRestoring && !st.longDone && !(s.phase === "restoring" && s.traceId === st.longTraceId)) {
      st.longDone = true;
      st.restoredAtTick = s.tick;
    }
    // release the throttle once the AI holds authority (the human lets go)
    if (s.authority > 0 && held.has("KeyW") && !st.wReleased) {
      await page.keyboard.up("KeyW");
      held.delete("KeyW");
      st.wReleased = true;
      att.dispatched.push({ code: "KeyW", action: "up", plannedTick: null, tickAtDispatch: s.tick, dispatchMs: 0, reason: "AI authority > 0" });
    }
    // phase screenshots belong to the first (long) cinematic only: its lead, or frames of its own trace
    const inLong = !st.longDone && s.mode === "cinematic" && s.phase !== "idle" &&
      ((st.longTraceId === null && s.phase === "slowing") || (st.longTraceId !== null && s.traceId === st.longTraceId));
    if (s.phase === "idle" && !st.shotDriving && !st.longSeen && s.authority === 0 && !s.developing && s.tick >= t0Tick + lastScriptTick + 6 && att.dispatched.length >= script.length) {
      st.shotDriving = true;
      att.shots.push(await shot(page, dir, "03-manual-driving"));
      continue;
    }
    if (inLong) {
      for (const p of PHASE_SHOTS) {
        // A hazard that resolves also starts (and cancels) a lead: the lead right before the freeze is a later cycle.
        const name = p.phase === "slowing" && st.slowCycle > 1 ? "04b-slowing-before-freeze" : p.name;
        const key = `${name}@${p.phase === "slowing" ? st.slowCycle : 0}`;
        if (s.phase === p.phase && s.phaseProgress >= p.minProgress && !st.taken.has(key)) {
          st.taken.add(key);
          const sh = await shot(page, dir, name);
          const after = await page.evaluate(pg.pageStatus);
          sh.phase = p.phase;
          sh.phaseBefore = s.phase;
          sh.phaseAfter = after.phase;
          sh.tickBefore = s.tick;
          sh.tickAfter = after.tick;
          sh.visibleFuturesBefore = s.visibleFutures;
          sh.slowCycle = p.phase === "slowing" ? st.slowCycle : undefined;
          att.shots.push(sh);
          break;
        }
      }
      if (!st.presentedChecked && s.phase === "exploration" && s.phaseProgress > 0.3) {
        st.presentedChecked = true;
        att.presentedCheck = await page.evaluate(pg.pagePresentedTraceCheck);
        att.hudFrozen = await page.evaluate(pg.pageHudState);
        att.sceneAudit = await page.evaluate(pg.pageSceneAudit);
      }
    }
    if (st.longDone) {
      const ticksSince = s.tick - st.restoredAtTick;
      if (!st.shotExecuting && ticksSince >= 30 && s.authority > 0) {
        st.shotExecuting = true;
        att.shots.push(await shot(page, dir, "14-ai-executing"));
        continue;
      }
      if (!st.shotReplan && s.phase !== "idle" && ticksSince >= 4) {
        st.shotReplan = true;
        const sh = await shot(page, dir, "15-replan-echo");
        sh.phaseBefore = s.phase;
        att.shots.push(sh);
        continue;
      }
    }
    // Draining moves every buffered sample over the debugging protocol (heavy while the overlay renders): not
    // while the presented trace is on screen, so the monitor keeps polling fast enough to catch the short phases.
    const presenting = inLong && Boolean(s.traceId) && s.phase !== "restoring";
    if (Date.now() - st.drainAt > 700 && !presenting) {
      await drainInto(page, att.acc);
      st.drainAt = Date.now();
      if (st.longDone) {
        const ticksSince = s.tick - st.restoredAtTick;
        const replanned = att.acc.commitLog.some((c) => c.tick > (st.freezeTick ?? Infinity));
        if (replanned && ticksSince >= 150 && (s.phase === "idle" || ticksSince >= 300)) {
          st.stopReason = "replan observed after restore";
          break;
        }
        if (ticksSince >= 700) {
          st.stopReason = "timeout waiting for a replan after restore";
          break;
        }
      } else if (!st.longSeen) {
        const o = await page.evaluate(pg.pageStatus, { withOutcome: true });
        if (o.outcomeDone) {
          st.stopReason = "scenario ended before any cinematic";
          break;
        }
      }
      if (st.freezeTick !== null && !st.longSeen && s.phase === "idle") {
        st.stopReason = "a freeze ended without a long cinematic";
        break;
      }
    }
    await sleep(16);
  }
  if (!st.stopReason) st.stopReason = Date.now() >= hardEnd ? "attempt deadline" : "poll loop ended";
  await Promise.race([keyPromise, sleep(4000)]);
  for (const code of [...held]) {
    await page.keyboard.up(code).catch(() => {});
    held.delete(code);
  }
  if (st.rejectedByCriterion) {
    // Not the demonstration: keep what was recorded, account for console errors, stop the recorder and the video.
    await drainInto(page, att.acc);
    await page.evaluate(pg.pageSamplerStop);
    att.overlayFailures = await collectOverlayFailures(page, sink, `demo attempt ${attemptNo} (rejected by the selection rule)`);
    att.rec = await page.evaluate(() => {
      window.sim.pause(true);
      return window.sim.parallelFutures.stopRecording();
    });
    try {
      if (att.video.started) await page.screencast.stop();
    } catch (e) {
      att.video.error = att.video.error ?? errMsg(e);
    }
    att.tickLog = ticksFromFrameLog(att.acc.frameLog);
    att.stopReason = st.stopReason;
    att.rejectedByCriterion = { traceId: st.longTraceId, freezeTick: st.freezeTick, firstTraceVerdicts: st.firstTraceVerdicts };
    att.endedAtS = round(elapsedS(), 1);
    return att;
  }
  await drainInto(page, att.acc);
  await page.evaluate(pg.pageSamplerStop);
  await sleep(150);
  await drainInto(page, att.acc);
  att.canvasShots = [];
  for (const c of await page.evaluate(pg.pageTakeCanvasShots)) {
    const { dataUrl, ...meta } = c;
    const file = join(dir, `${c.label}-canvas.png`);
    writeFileSync(file, Buffer.from(dataUrl.split(",")[1], "base64"));
    att.canvasShots.push({ ...meta, file, bytes: statSync(file).size });
  }
  att.director = await page.evaluate(pg.pageDirectorDiag);
  att.feed = await page.evaluate(pg.pageFeedSummary);
  att.hudEnd = await page.evaluate(pg.pageHudState);
  att.overlayFailures = await collectOverlayFailures(page, sink, `demo attempt ${attemptNo}`);
  att.endStatus = await page.evaluate(pg.pageStatus, { withOutcome: true });
  att.censusEnd = await page.evaluate(pg.pageActorCensus, "end-of-demo-before-stop");
  att.rec = await page.evaluate(() => {
    window.sim.pause(true);
    return window.sim.parallelFutures.stopRecording();
  });
  att.tickLog = ticksFromFrameLog(att.acc.frameLog);
  att.series = att.acc.frameLog;
  // The emergency ends: its own actors are released, the ambient City must be as it was before the launch.
  await page.evaluate(() => window.sim.emergencyIntelligence.stopScenario());
  att.censusAfter = await page.evaluate(pg.pageActorCensus, "ambient-after-emergency");
  // pair the same-frame preview captures
  att.captures = att.acc.captureMetas;
  const labels = att.captures.map((c) => c.label);
  att.comparisons = [];
  for (let i = 0; i < labels.length; i++) {
    for (let j = i + 1; j < labels.length; j++) {
      const r = await page.evaluate(pg.pageCompare, { a: labels[i], b: labels[j] });
      if (r) {
        att.comparisons.push({
          a: r.a, b: r.b,
          sameWorldTick: r.metaA.tick === r.metaB.tick,
          ghostsA: r.metaA.visibleGhosts, ghostsB: r.metaB.visibleGhosts,
          tickA: r.metaA.tick, tickB: r.metaB.tick,
          rendersA: r.metaA.frontPreviewRenders, rendersB: r.metaB.frontPreviewRenders,
          maxAbsDiff: r.preview.maxAbsDiff, meanAbsDiff: r.preview.meanAbsDiff,
          differingPixels: r.preview.differingChannels, significantChannels: r.preview.significantChannels, pixels: r.preview.channels,
          mainMeanAbsDiff: r.main.meanAbsDiff, mainMaxAbsDiff: r.main.maxAbsDiff,
        });
      }
    }
  }
  try {
    if (att.video.started) await page.screencast.stop();
  } catch (e) {
    att.video.error = att.video.error ?? errMsg(e);
  }
  att.video.file = fileInfo(videoPath);
  att.stopReason = st.stopReason;
  att.freezeTickObserved = st.freezeTick;
  att.endedAtS = round(elapsedS(), 1);
  return att;
}

// ---------------------------------------------------------------------------------------------------------
// analysis of one demo attempt (all booleans come from the audits over recorded telemetry)
// ---------------------------------------------------------------------------------------------------------
const MANUAL_STATES = ["MANUAL_DRIVING", "RISK_MONITORING"];
// States in which the human still holds full control (authority 0): the AI only monitors / resists gently.
const HUMAN_CONTROL_STATES = ["MANUAL_DRIVING", "RISK_MONITORING", "EMERGING_HAZARD"];

/** The director's phase history of the long cinematic: the first idle-delimited cycle that contains the freeze. */
function firstCyclePhases(history) {
  const cycles = [];
  let cur = null;
  for (const h of history ?? []) {
    if (h.phase === "idle") {
      if (cur) cycles.push(cur);
      cur = null;
      continue;
    }
    cur ??= [];
    cur.push({ phase: h.phase, atMs: round(h.atMs, 1), simTick: h.simTick });
  }
  if (cur) cycles.push(cur);
  return cycles.find((c) => c.some((p) => p.phase === "freezing")) ?? cycles[0] ?? [];
}

function groupRuns(values) {
  const out = [];
  for (const v of values) if (out[out.length - 1] !== v) out.push(v);
  return out;
}

const DRIVING_KEYS = ["KeyW", "KeyA", "KeyS", "KeyD", "ArrowUp", "ArrowDown", "ArrowLeft", "ArrowRight", "Space"];
const THROTTLE_KEYS = ["KeyW", "ArrowUp"];
/** Human control (authority 0) from the moment the scenario runs until the AI takes over. */
const MANUAL_MIN_S = 2.0;
/** The keyboard is the human's control for at least this long before the AI takes over (first key to takeover). */
const KEYS_MIN_S = 1.8;
/** The player's first key press comes within this many ticks (0.67 s) of the scenario running. */
const FIRST_KEY_MAX_TICKS = 40;
/** FSM MANUAL_DRIVING while the player holds the keys, in ticks (1 s). */
const STRICT_MANUAL_MIN_TICKS = 60;

/**
 * Real keyboard driving before the AI takes over. Pure function of plain recorded data:
 * keyLog (in-page, trusted key events with tick/FSM/authority), ticks (per-tick FSM timeline: fsm, authority),
 * series (per-frame log with speed), dispatched (Node-side key dispatch log) and resumeTick (the World tick at
 * which the paused scenario was resumed).
 *
 * The emergency that makes the AI take over starts at the first tick of the last contiguous run of hazard
 * states (EMERGING_HAZARD / CRITICAL_HAZARD / ...) that ends at the takeover; an earlier, self-resolving
 * hazard (the FSM returns to MANUAL_DRIVING) does not count as that emergency.
 */
function analyzeManual({ keyLog, ticks, series, dispatched, resumeTick }) {
  const trustedDowns = keyLog.filter((k) => k.type === "down" && k.trusted === true && DRIVING_KEYS.includes(k.code));
  const firstDown = trustedDowns[0] ?? null;
  const takeoverIdx = ticks.findIndex((t) => t.authority > 0);
  const takeover = takeoverIdx >= 0 ? ticks[takeoverIdx] : null;
  let crisisIdx = takeoverIdx;
  while (crisisIdx > 0 && !MANUAL_STATES.includes(ticks[crisisIdx - 1].fsm)) crisisIdx--;
  const crisis = takeover ? ticks[crisisIdx] : null;
  const earlierHazards = [];
  let run = null;
  for (const t of ticks) {
    if (takeover && t.tick >= crisis.tick) break;
    if (!MANUAL_STATES.includes(t.fsm)) {
      run ??= { fromTick: t.tick, toTick: t.tick, fsm: t.fsm };
      run.toTick = t.tick;
    } else if (run) {
      earlierHazards.push(run);
      run = null;
    }
  }
  if (run) earlierHazards.push(run);
  const interval = takeover ? ticks.filter((t) => t.tick >= resumeTick && t.tick < takeover.tick) : [];
  const allHuman = interval.length > 0 && interval.every((t) => t.authority === 0 && HUMAN_CONTROL_STATES.includes(t.fsm));
  const heldInterval = firstDown && takeover ? interval.filter((t) => t.tick >= firstDown.tick) : [];
  // Ticks per FSM state from tick spans (a rendered frame may cover two ticks, and ticks stepped while the game is
  // paused for an exact key press are not rendered): each logged entry holds its state until the next entry.
  const spanTicks = (entries, pred) => {
    let n = 0;
    for (let i = 0; i < entries.length; i++) {
      if (!pred(entries[i])) continue;
      const next = entries[i + 1]?.tick ?? takeover?.tick ?? entries[i].tick + 1;
      n += Math.max(1, next - entries[i].tick);
    }
    return n;
  };
  const strictTicks = spanTicks(interval, (t) => t.fsm === "MANUAL_DRIVING");
  const strictHeldTicks = spanTicks(heldInterval, (t) => t.fsm === "MANUAL_DRIVING");
  const riskTicks = spanTicks(interval, (t) => t.fsm === "RISK_MONITORING");
  const hazardTicks = spanTicks(interval, (t) => t.fsm === "EMERGING_HAZARD");
  const fromResumeS = takeover ? (takeover.tick - resumeTick) / TICKS_PER_S : 0;
  const fromFirstKeyS = firstDown && takeover ? (takeover.tick - firstDown.tick) / TICKS_PER_S : 0;
  const keyLatencyTicks = firstDown ? firstDown.tick - resumeTick : null;
  const speedSeries = series.filter((s) => firstDown && crisis && s.tick >= firstDown.tick && s.tick < crisis.tick);
  const speed0 = firstDown?.speed ?? null;
  const speedChange = speedSeries.length && speed0 !== null ? Math.max(...speedSeries.map((s) => Math.abs(s.speed - speed0))) : 0;
  const codes = [...new Set(trustedDowns.map((k) => k.code))];
  const trustedEvents = keyLog.filter((k) => k.trusted === true).length;
  const fsmAtFirstKey = firstDown ? { fsm: firstDown.fsm, authority: firstDown.authority, tick: firstDown.tick } : null;
  const ok = Boolean(
    firstDown && codes.some((c) => THROTTLE_KEYS.includes(c)) &&
    keyLatencyTicks <= FIRST_KEY_MAX_TICKS &&
    fsmAtFirstKey.authority === 0 && HUMAN_CONTROL_STATES.includes(fsmAtFirstKey.fsm) &&
    strictHeldTicks >= STRICT_MANUAL_MIN_TICKS &&
    allHuman && fromResumeS >= MANUAL_MIN_S && fromFirstKeyS >= KEYS_MIN_S && speedChange >= 0.5,
  );
  return {
    ok,
    method: "trusted (isTrusted) keydown/keyup events logged inside the page with the World tick, FSM state and authority at each event; human control = from the tick the paused scenario is resumed until the first tick with authority > 0 (per-frame observer log), during which authority stays 0 and the FSM stays in MANUAL_DRIVING / RISK_MONITORING / EMERGING_HAZARD; the speed change is measured between the first key press and the start of the emergency that ends in the AI takeover",
    criteria: {
      humanControlFromResumeMinS: MANUAL_MIN_S, keysBeforeTakeoverMinS: KEYS_MIN_S, firstKeyWithinTicks: FIRST_KEY_MAX_TICKS,
      manualDrivingTicksWhileKeysHeldMin: STRICT_MANUAL_MIN_TICKS, speedChangeBeforeEmergencyMinMps: 0.5,
    },
    resumeTick,
    trustedDrivingKeyDownEvents: trustedDowns.length,
    trustedKeyEvents: trustedEvents,
    untrustedKeyEvents: keyLog.length - trustedEvents,
    keyCodesPressed: codes,
    firstKeyTick: firstDown?.tick ?? null,
    firstKeyLatencyTicks: keyLatencyTicks,
    fsmAtFirstKey,
    emergencyStartTick: crisis?.tick ?? null,
    emergencyStartState: crisis ? { fsm: crisis.fsm, authority: crisis.authority } : null,
    earlierSelfResolvedHazards: earlierHazards,
    firstAuthorityTick: takeover?.tick ?? null,
    humanControlFromResumeS: round(fromResumeS, 3),
    humanControlFromFirstKeyS: round(fromFirstKeyS, 3),
    manualControlS: round(fromResumeS, 3),
    strictManualDrivingTicks: strictTicks,
    strictManualDrivingS: round(strictTicks / TICKS_PER_S, 3),
    manualDrivingTicksWhileKeysHeld: strictHeldTicks,
    riskMonitoringTicks: riskTicks,
    hazardDevelopingWhileHumanInControlTicks: hazardTicks,
    authorityZeroThroughout: allHuman,
    speedAtFirstKeyMps: speed0 === null ? null : round(speed0, 3),
    maxSpeedChangeBeforeEmergencyMps: round(speedChange, 3),
    nodeDispatchedKeyEvents: dispatched.map((d) => ({ code: d.code, action: d.action, plannedTick: d.plannedTick, tickAtDispatch: d.tickAtDispatch, reason: d.reason ?? null, ...(d.exact ? { exact: true, steppedTicks: d.steppedTicks, overshootTicks: d.overshootTicks, pausedMs: d.pausedMs } : {}) })),
    inPageKeyLog: keyLog.map((k) => ({ type: k.type, code: k.code, trusted: k.trusted, tick: k.tick, fsm: k.fsm, authority: k.authority, speed: round(k.speed, 3), activeElement: k.activeElement })),
    keysReleasedWhenAIHeldAuthority: dispatched.some((d) => d.reason === "AI authority > 0"),
  };
}

function ghostRows(trace, samples, limit = 14) {
  const rows = [];
  const phases = ["emergence", "exploration", "verdicts", "selection", "dissolve", "reintegration"];
  for (const phase of phases) {
    const inPhase = samples.filter((s) => s.frame?.phase === phase && Object.keys(s.ghostWorldPositions ?? {}).length);
    if (!inPhase.length) continue;
    for (const s of [inPhase[Math.floor(inPhase.length / 3)], inPhase[Math.floor((2 * inPhase.length) / 3)]]) {
      if (!s) continue;
      const id = Object.keys(s.ghostWorldPositions)[0];
      const pos = s.ghostWorldPositions[id];
      const cand = trace.candidates.find((c) => c.id === id);
      const exp = cand ? audits.interpolateTrajectory(cand.predictedEgo, pos.t) : null;
      rows.push({
        phase, tick: s.tick, ghostId: id, travelT: round(pos.t, 3),
        ghost: { x: round(pos.x, 3), z: round(pos.z, 3) }, trace: exp ? { x: round(exp.x, 3), z: round(exp.z, 3) } : null,
        errorM: exp ? round(Math.hypot(pos.x - exp.x, pos.z - exp.z), 5) : null,
      });
      if (rows.length >= limit) return rows;
    }
  }
  return rows;
}

function analyzeDemo(att) {
  const rec = att.rec;
  const frames = rec.frames;
  const samples = att.acc.samples;
  const out = { notes: [], failures: [] };
  const fail = (m) => out.failures.push(m);

  // The presented long cinematic: the first freeze of the run.
  const firstFrozen = frames.find((f) => f.simScale === 0 && f.active !== false) ?? null;
  const longTraceId = firstFrozen?.traceId ?? null;
  const record = longTraceId ? att.acc.traces.get(longTraceId) ?? null : null;
  const trace = record?.trace ?? null;
  out.longTraceId = longTraceId;
  out.longTrace = trace
    ? {
        traceId: trace.traceId, tick: trace.tick, tS: trace.tS, reason: record.reason, kind: record.kind, emergencyId: record.emergencyId,
        engine: trace.engine, candidates: trace.candidates.length, evaluated: trace.budget?.used?.futures, selectedId: trace.selectedId,
        verdictCounts: audits.traceVerdictCounts(trace), complexity: trace.complexity, stopReason: trace.budget?.stopReason,
        timing: trace.timing, selectedStrategyId: trace.candidates.find((c) => c.id === trace.selectedId)?.strategyId ?? null,
        schema: validatePlanningTrace(trace),
      }
    : null;
  if (!trace) {
    fail("no long cinematic: the engine trace of the first freeze was not recorded");
    out.finalDemo = {};
    return out;
  }
  const longFrames = frames.filter((f) => f.traceId === longTraceId);
  const longSamples = samples.filter((s) => s.frame?.traceId === longTraceId);
  const freezeAudit = audits.auditFreeze({ frames: longFrames });
  const freezeTick = freezeAudit.freezes[0]?.ticks?.[0] ?? null;
  const firstFrameIdx = frames.indexOf(longFrames[0]);
  const lastFrozenIdx = (() => {
    let last = -1;
    longFrames.forEach((f) => {
      if (f.simScale === 0) last = frames.indexOf(f);
    });
    return last;
  })();
  const nextFreezeIdx = frames.findIndex((f, i) => i > lastFrozenIdx && f.simScale === 0 && f.active !== false);
  const afterFrames = frames.slice(firstFrameIdx, nextFreezeIdx > 0 ? nextFreezeIdx : frames.length);

  const slow = audits.auditSlowMotion({ frames });
  const restore = audits.auditTimeRestore({ frames: afterFrames });
  const historyPhases = firstCyclePhases(att.director?.phaseHistory);
  const phaseSeqHistory = audits.auditPhaseSequence({ phases: historyPhases.map((p) => p.phase) });
  const frameCycle = groupRuns(frames.slice(0, nextFreezeIdx > 0 ? nextFreezeIdx : frames.length).filter((f) => f.active !== false).map((f) => f.phase));
  const phaseSeqFrames = audits.auditPhaseSequence({ phases: frameCycle, required: audits.LONG_PHASE_ORDER.filter((p) => p !== "slowing") });
  const frozenSnaps = att.acc.snapshots.filter((s) => s.label === "frozen" && s.tick === freezeTick);
  const actorsAudit = audits.auditFrozenActors({ snapshots: frozenSnaps });
  const ghostAudit = audits.auditGhostCorrespondence({ trace, samples: longSamples });
  const allEngineTraces = [...att.acc.traces.values()].map((r) => r.trace);
  const ghostAuditAll = audits.auditGhostCorrespondence({ traces: allEngineTraces, samples: samples.filter((s) => s.frame?.traceId) });
  const verdicts = audits.auditVerdictsShown({ trace, samples: longSamples });
  const reveal = audits.auditSelectionReveal({ trace, frames: longSamples });
  const dissolve = audits.auditDissolveReintegration({ trace, samples: longSamples });
  const commit = att.acc.commitLog.find((c) => c.traceId === longTraceId) ?? null;
  const execution = audits.auditExecutionFollowsSelected({ trace, commit, executions: att.acc.execLog, commits: att.acc.commitLog });
  const manual = analyzeManual({ keyLog: att.acc.keyLog, ticks: att.tickLog, series: att.series, dispatched: att.dispatched, resumeTick: att.t0Tick });
  const replans = att.acc.commitLog.filter((c) => freezeTick !== null && c.tick > freezeTick);
  const majorReplans = replans.filter((c) => c.major);
  // The engine also re-observes its plan on a timer ("periodic-reobserve"); those commits are reported but the
  // proof of "replans when conditions change" needs a trigger-driven or major replan.
  const isPeriodic = (c) => /periodic/i.test(`${c.reason ?? ""} ${c.replanReason ?? ""} ${c.majorReason ?? ""}`);
  const triggerReplans = replans.filter((c) => !isPeriodic(c));
  const replanBreakdown = {
    total: replans.length,
    triggerDriven: triggerReplans.length,
    periodic: replans.length - triggerReplans.length,
    major: majorReplans.length,
    byReason: replans.reduce((m, c) => ({ ...m, [c.reason ?? "unknown"]: (m[c.reason ?? "unknown"] ?? 0) + 1 }), {}),
    commitsBeforeTheFreeze: att.acc.commitLog.filter((c) => freezeTick === null || c.tick <= freezeTick).length,
  };
  const longCounts = Object.values(att.director?.longCinematicsByEmergency ?? {});
  const longCinematicsPerEmergency = longCounts.length ? Math.max(...longCounts) : 0;
  const overlay = audits.auditOverlayDrawn({ frames });
  const preview = audits.auditSensorClean({ comparisons: att.comparisons, mainCanvasDiffers: att.comparisons.some((c) => c.sameWorldTick && c.ghostsA !== c.ghostsB && c.mainMeanAbsDiff > 0.3) });
  const previewReRendered = att.comparisons.some((c) => c.sameWorldTick && c.rendersA !== c.rendersB);
  const previewHasContent = att.captures.length > 0 && att.captures.every((c) => c.previewNonBlack > 0.05 * c.previewWidth * c.previewHeight * 3);
  const sceneClean = Boolean(att.sceneAudit && att.sceneAudit.overlayNamedNodesInViewScene.length === 0);
  const idsAudit = audits.auditActorIds({
    snapshots: [
      { label: "scenario-start", tick: att.censusStart?.tick, ids: att.censusStart?.ids ?? [] },
      ...frozenSnaps.map((s, i) => ({ label: `frozen-${i}`, tick: s.tick, ids: Object.keys(s.actors) })),
      { label: "end-of-demo", tick: att.censusEnd?.tick, ids: att.censusEnd?.ids ?? [] },
    ],
  });
  const presented = att.presentedCheck ?? null;

  out.audits = { freezeAudit, slow, restore, phaseSeqHistory, phaseSeqFrames, actorsAudit, ghostAudit, ghostAuditAll, verdicts, reveal, dissolve, execution, overlay, preview, idsAudit };
  out.manual = manual;
  out.historyPhases = historyPhases;
  out.freezeTick = freezeTick;
  out.commit = commit;
  out.replans = replans;
  out.replanBreakdown = replanBreakdown;
  out.previewReRendered = previewReRendered;
  out.previewHasContent = previewHasContent;
  out.sceneClean = sceneClean;
  out.presented = presented;

  const finalDemo = {
    manualKeyboardInputUsed: manual.ok,
    slowMotionObserved: slow.passed,
    freezeObserved: freezeAudit.freezeObserved,
    simTickConstantDuringFreeze: freezeAudit.simTickConstantDuringFreeze,
    frozenActorsStatic: actorsAudit.passed,
    cameraMovedDuringFreeze: freezeAudit.cameraMovedDuringFreeze,
    ghostsMatchTrace: ghostAudit.passed && ghostAuditAll.passed && Boolean(presented?.sameObjectAsEngineRecord || presented?.jsonEqualToEngineRecord),
    maxGhostPositionErrorM: Math.max(ghostAudit.maxErrorM ?? Infinity, ghostAuditAll.maxErrorM ?? Infinity),
    rejectedShown: verdicts.rejectedShown,
    uncertainShown: verdicts.uncertainShown,
    selectedRevealedAfterVerdicts: reveal.passed,
    dissolveObserved: dissolve.dissolveObserved,
    reintegrationObserved: dissolve.reintegrationObserved && dissolve.passed,
    timeRestored: restore.passed,
    aiExecutedSelected: execution.passed,
    replanEventsAfterRestore: replans.length,
    triggerDrivenReplansAfterRestore: triggerReplans.length,
    majorReplansAfterRestore: majorReplans.length,
    longCinematicsPerEmergency,
  };
  out.finalDemo = finalDemo;
  out.phaseOrder = phaseSeqHistory.passed && phaseSeqFrames.passed;
  out.ghostRows = ghostRows(trace, longSamples);
  return out;
}

const DEMO_BOOLEANS = [
  "manualKeyboardInputUsed", "slowMotionObserved", "freezeObserved", "simTickConstantDuringFreeze", "frozenActorsStatic",
  "cameraMovedDuringFreeze", "ghostsMatchTrace", "selectedRevealedAfterVerdicts", "dissolveObserved", "reintegrationObserved",
  "timeRestored", "aiExecutedSelected",
];

function demoFailures(analysis) {
  const f = [];
  const d = analysis.finalDemo ?? {};
  for (const k of DEMO_BOOLEANS) if (d[k] !== true) f.push(`finalDemo.${k} is not true`);
  if (!(d.maxGhostPositionErrorM <= 0.6)) f.push(`finalDemo.maxGhostPositionErrorM ${d.maxGhostPositionErrorM} > 0.6`);
  if (!(d.rejectedShown >= 1)) f.push("finalDemo.rejectedShown < 1");
  if (!(d.uncertainShown >= 1)) f.push("finalDemo.uncertainShown < 1");
  if (!(d.replanEventsAfterRestore >= 1)) f.push("finalDemo.replanEventsAfterRestore < 1");
  if (!(d.triggerDrivenReplansAfterRestore >= 1 || d.majorReplansAfterRestore >= 1)) f.push("after the restore the engine only re-observed on its timer: no trigger-driven or major replan");
  if (analysis.audits?.overlay && !analysis.audits.overlay.passed) f.push(`overlay rendering: ${analysis.audits.overlay.failures.join("; ")}`);
  if (!(d.longCinematicsPerEmergency <= 1 && d.longCinematicsPerEmergency >= 1)) f.push(`finalDemo.longCinematicsPerEmergency = ${d.longCinematicsPerEmergency} (need exactly one long cinematic)`);
  if (analysis.phaseOrder !== true) f.push("the ordered phase sequence was not observed");
  if (analysis.longTrace && !analysis.longTrace.schema.ok) f.push(`the presented trace fails schema validation: ${analysis.longTrace.schema.errors.slice(0, 3).join("; ")}`);
  return [...analysis.failures, ...f];
}

/** Consecutive runs of (FSM state, AI authority > 0) over the per-tick observer timeline. */
function fsmRuns(tickLog) {
  const runs = [];
  for (const t of tickLog) {
    const ai = t.authority > 0;
    const last = runs[runs.length - 1];
    if (last && last.fsm === t.fsm && last.ai === ai) last.toTick = t.tick;
    else runs.push({ fsm: t.fsm, ai, fromTick: t.tick, toTick: t.tick });
  }
  return runs;
}

/** Compact record of one demo attempt (kept for failed attempts so that failed evidence is preserved). */
function attemptDigest(r) {
  const att = r.att;
  const a = r.analysis;
  return {
    summary: r.summary,
    failures: r.failures,
    fsmRuns: fsmRuns(att.tickLog ?? []),
    keysInPage: att.acc.keyLog.map((k) => ({ type: k.type, code: k.code, trusted: k.trusted, tick: k.tick, fsm: k.fsm, authority: k.authority })),
    keysDispatchedByNode: att.dispatched,
    commits: att.acc.commitLog.slice(0, 80).map((c) => ({ traceId: c.traceId, tick: c.tick, reason: c.reason, major: c.major, majorReason: c.majorReason, strategyId: c.strategyId })),
    presentedTraces: [...att.acc.traces.values()].map((t) => ({
      traceId: t.traceId, tick: t.tick, reason: t.reason, kind: t.kind, emergencyId: t.emergencyId, engine: t.trace.engine,
      selectedId: t.trace.selectedId, verdicts: audits.traceVerdictCounts(t.trace), rl: t.trace.rl ?? null,
    })),
    director: att.director,
    stopReason: att.stopReason,
    manual: a?.manual,
    slowMotion: a?.audits?.slow,
    freezeTick: a?.freezeTick,
    replanBreakdown: a?.replanBreakdown,
    finalDemo: a?.finalDemo,
    longTrace: a?.longTrace,
  };
}

// ---------------------------------------------------------------------------------------------------------
// candidate search: every candidate is probed in real time with the presentation OFF (nothing is shown, the
// director is not consumed) with the same real key events and the same observer as the demonstration
// ---------------------------------------------------------------------------------------------------------
/** The slow-motion lead is the stretch of "developing" ticks that ends at the first major decision. */
const PROBE_LEAD_MIN_TICKS = 8;

function leadTicksBefore(frameLog, decisionTick) {
  if (!Number.isInteger(decisionTick)) return 0;
  let i = frameLog.length - 1;
  while (i >= 0 && frameLog[i].tick > decisionTick) i--;
  if (i < 0 || !frameLog[i].developing) return 0;
  let start = frameLog[i].tick;
  while (i >= 0 && frameLog[i].developing) {
    start = frameLog[i].tick;
    i--;
  }
  return decisionTick - start;
}

async function probeCandidate(page, candidate, sink) {
  const res = { candidate, ok: false, reasons: [], firstKeyTick: null, firstMajor: null, manual: null, leadTicks: null, wallS: null, timingS: {} };
  const t0 = Date.now();
  const lap = (name) => {
    res.timingS[name] = round((Date.now() - t0) / 1000, 1);
    if (process.env.PF_LIVE_VERBOSE === "1") log(`probe ${candidate.id}: ${name} at ${res.timingS[name]} s`);
  };
  const script = keyScript(candidate.keyScript);
  const held = new Set();
  const dispatched = [];
  const acc = newAcc();
  if (!script) {
    res.reasons.push(`unknown key script ${candidate.keyScript}`);
    return res;
  }
  await page.evaluate(() => {
    window.sim.emergencyIntelligence.resetMetro();
    window.sim.parallelFutures.setMode("off");
  });
  lap("cityReset");
  await page.evaluate(pg.pageSamplerStart, { actorSnapshotEveryMs: 1e12, feedEveryFrames: 4, captures: [], canvasShots: [] });
  const launch = await page.evaluate(
    (c) => window.sim.emergencyIntelligence.startScenario({ scenarioId: c.scenarioId, seed: c.seed, systemId: "parallel-futures-v1", paused: true, initialWeaveInput: false }),
    candidate,
  );
  if (!launch?.ok) throw new Error(`startScenario failed: ${JSON.stringify(launch)}`);
  lap("scenarioStaged");
  await page.evaluate(() => document.activeElement?.blur?.());
  const t0Tick = await page.evaluate(() => window.sim.world.tick);
  for (const ev of script.filter((e) => e.paused)) {
    await page.keyboard.down(ev.code);
    held.add(ev.code);
    dispatched.push({ code: ev.code, action: ev.action, plannedTick: t0Tick, tickAtDispatch: t0Tick, reason: "pressed while the scenario was paused" });
  }
  if (script.some((e) => e.paused)) await sleep(250);
  await clickRealButton(page, "#pauseBtn");
  await page.evaluate(() => document.activeElement?.blur?.());
  lap("resumed");
  const keyPromise = runKeyScript(page, t0Tick, script, dispatched, held).catch(() => {});
  const deadline = Date.now() + 90000;
  let first = null;
  let ruleOk = null;
  while (Date.now() < deadline) {
    await sleep(60);
    await drainInto(page, acc);
    first = [...acc.traces.values()].sort((a, b) => a.tick - b.tick)[0] ?? null;
    if (first && ruleOk === null) {
      lap("firstDecision");
      const v = audits.traceVerdictCounts(first.trace);
      ruleOk = v.uncertain >= 1 && v.rejected >= 1;
    }
    // A trace that misses the selection rule settles the probe at once; otherwise run on until the AI holds
    // authority so that the human-control interval and the slow-motion lead can be measured.
    if (first && ruleOk === false) break;
    const last = acc.frameLog[acc.frameLog.length - 1];
    if (!last) continue;
    if (first && (last.authority > 0 || last.tick > first.tick + 30)) break;
    if (last.tick > t0Tick + 420) break;
  }
  await Promise.race([keyPromise, sleep(1500)]);
  for (const code of [...held]) {
    await page.keyboard.up(code).catch(() => {});
    held.delete(code);
  }
  await drainInto(page, acc);
  await page.evaluate(pg.pageSamplerStop);
  await collectOverlayFailures(page, sink, `probe ${candidate.id}`);
  await page.evaluate(() => {
    window.sim.pause(true);
    window.sim.emergencyIntelligence.stopScenario();
  });
  lap("stopped");

  const ticks = ticksFromFrameLog(acc.frameLog);
  const manual = analyzeManual({ keyLog: acc.keyLog, ticks, series: acc.frameLog, dispatched, resumeTick: t0Tick });
  res.firstKeyTick = manual.firstKeyTick;
  res.manual = {
    ok: manual.ok, firstKeyTick: manual.firstKeyTick, firstAuthorityTick: manual.firstAuthorityTick, humanControlFromResumeS: manual.humanControlFromResumeS,
    humanControlFromFirstKeyS: manual.humanControlFromFirstKeyS, strictManualDrivingS: manual.strictManualDrivingS,
  };
  if (first) {
    res.firstMajor = { traceId: first.traceId, tick: first.tick, reason: first.reason, engine: first.trace.engine, selectedId: first.trace.selectedId, verdicts: audits.traceVerdictCounts(first.trace) };
    res.leadTicks = leadTicksBefore(acc.frameLog, first.tick);
  }
  if (!first) res.reasons.push("no major decision before the end of the probe");
  else if (!(res.firstMajor.verdicts.uncertain >= 1 && res.firstMajor.verdicts.rejected >= 1)) {
    res.reasons.push(`first major trace verdicts ${JSON.stringify(res.firstMajor.verdicts)} lack a rejected and/or an uncertain future`);
  }
  if (!manual.ok) res.reasons.push(`human-control criteria not met (${manual.humanControlFromResumeS} s from resume, ${manual.humanControlFromFirstKeyS} s from the first key)`);
  if (first && res.leadTicks < PROBE_LEAD_MIN_TICKS) res.reasons.push(`slow-motion lead of only ${res.leadTicks} tick(s) before the first decision`);
  res.ok = res.reasons.length === 0;
  res.wallS = round((Date.now() - t0) / 1000, 1);
  return res;
}

async function probeCandidates(page, list, sink, { wantApproved = 1, maxProbes = 10, giveUpAfterS = 380 } = {}) {
  const out = [];
  let approved = 0;
  for (const c of list) {
    if (out.length >= maxProbes || approved >= wantApproved || elapsedS() > giveUpAfterS) break;
    let r;
    try {
      r = await probeCandidate(page, c, sink);
    } catch (e) {
      r = { candidate: c, ok: false, reasons: [`probe crashed: ${errMsg(e)}`] };
      await page.evaluate(() => {
        try {
          window.sim.pause(true);
        } catch {
          // ignore
        }
      }).catch(() => {});
    }
    out.push(r);
    if (r.ok) approved++;
    log(`probe ${c.id}: ${r.ok ? "approved" : `rejected - ${r.reasons.join("; ")}`}${r.firstMajor ? ` (first decision tick ${r.firstMajor.tick}, verdicts ${JSON.stringify(r.firstMajor.verdicts)}, lead ${r.leadTicks} ticks)` : ""}`);
  }
  return out;
}

// ---------------------------------------------------------------------------------------------------------
// 3. fairness and compact mode
// ---------------------------------------------------------------------------------------------------------
async function recordedRun(page, { mode, scenarioId, seed, targetTicks, compactEchoes = 0, timeoutMs = 240000 }) {
  // One evaluate: fresh City, presentation mode, recorder, scenario (scripted human drift, runs immediately).
  const start = await page.evaluate(
    ({ mode, scenarioId, seed }) => {
      const sim = window.sim;
      sim.emergencyIntelligence.resetMetro();
      sim.parallelFutures.setMode(mode);
      sim.parallelFutures.startRecording({ maxFrames: 60000, maxTicks: 60000 });
      return sim.emergencyIntelligence.startScenario({ scenarioId, seed, systemId: "parallel-futures-v1", paused: false, initialWeaveInput: true });
    },
    { mode, scenarioId, seed },
  );
  if (!start?.ok) throw new Error(`startScenario failed: ${JSON.stringify(start)}`);
  const t0 = Date.now();
  let progress = null;
  while (Date.now() - t0 < timeoutMs) {
    progress = await page.evaluate(() => ({ rec: window.sim.parallelFutures.peekRecording(), echoes: window.sim.parallelFutures.director().compactEchoes, phase: window.sim.parallelFutures.director().phase }));
    if ((progress.rec?.ticks ?? 0) >= targetTicks && progress.echoes >= compactEchoes && progress.phase === "idle") break;
    await sleep(300);
  }
  const rec = await page.evaluate(() => {
    window.sim.pause(true);
    const r = window.sim.parallelFutures.stopRecording();
    return { startedTick: r.startedTick, frames: r.frames, ticks: r.ticks, director: window.sim.parallelFutures.director() };
  });
  return { start, rec, wallMs: Date.now() - t0, timedOut: Date.now() - t0 >= timeoutMs };
}

async function runFairness(page, sink) {
  const scenarioId = "rapidly-closing-gap";
  const seed = "pf-smoke-01";
  const targetTicks = 360;
  const res = { method: "two same-seed runs, each started in ONE page.evaluate: resetMetro(); setMode(m); startRecording(); startScenario({paused:false}); m = cinematic then off; per-tick World hashes (tick + all actors' x,z,heading,speed) compared over the common tick range", scenarioId, seed, targetTicks };
  const on = await recordedRun(page, { mode: "cinematic", scenarioId, seed, targetTicks });
  await collectOverlayFailures(page, sink, "fairness cinematic run");
  const off = await recordedRun(page, { mode: "off", scenarioId, seed, targetTicks });
  const audit = audits.auditFairnessHashes({ on: on.rec, off: off.rec, minTicks: 300 });
  const frozen = on.rec.frames.filter((f) => f.simScale === 0 && f.active !== false);
  res.audit = audit;
  res.identical = audit.passed;
  res.ticksCompared = audit.ticksCompared;
  res.presentationOn = { ticks: on.rec.ticks.length, frames: on.rec.frames.length, frozenFrames: frozen.length, frozenTicks: audit.presentationOnFrozenTicks, phasesSeen: groupRuns(on.rec.frames.filter((f) => f.active !== false).map((f) => f.phase)).slice(0, 40), director: { longByEmergency: on.rec.director.longCinematicsByEmergency, short: on.rec.director.shortCinematics, compact: on.rec.director.compactEchoes }, wallMs: on.wallMs, timedOut: on.timedOut };
  res.presentationOff = { ticks: off.rec.ticks.length, frames: off.rec.frames.length, frozenFrames: audit.presentationOffFrozenFrames, phasesSeen: groupRuns(off.rec.frames.filter((f) => f.active !== false).map((f) => f.phase)), wallMs: off.wallMs, timedOut: off.timedOut };
  res.cinematicRunReallyFroze = frozen.length >= 10;
  res.sampleHashes = on.rec.ticks.filter((t, i) => i % 80 === 0).map((t) => ({ tick: t.tick, on: t.hash, off: off.rec.ticks.find((o) => o.tick === t.tick)?.hash ?? null, fsm: t.fsm, authority: t.authority }));
  res.firstMismatch = audit.firstMismatch;
  res.__runs = { on, off };
  return res;
}

async function runCompact(page, sink) {
  const run = await recordedRun(page, { mode: "compact", scenarioId: "rapidly-closing-gap", seed: "pf-smoke-01", targetTicks: 240, compactEchoes: 1 });
  await collectOverlayFailures(page, sink, "compact run");
  const audit = audits.auditCompactMode({ frames: run.rec.frames });
  const phases = groupRuns(run.rec.frames.filter((f) => f.active !== false).map((f) => f.phase));
  return {
    method: "setMode('compact') in the live City, scripted human drift emergency; verification recorder frames: phase 'compact' with simScale 1 while the World tick advances, no frozen frame",
    audit,
    simAdvancedDuringVisualization: audit.passed,
    compactFrames: audit.compactFrames,
    ticksAdvancedDuringCompact: audit.ticksAdvancedDuringCompact,
    firstCompactTick: audit.firstCompactTick,
    lastCompactTick: audit.lastCompactTick,
    frozenFrames: audit.frozenFrames,
    phasesSeen: phases.slice(0, 20),
    compactEchoes: run.rec.director.compactEchoes,
    shortCinematics: run.rec.director.shortCinematics,
    longByEmergency: run.rec.director.longCinematicsByEmergency,
    totalTicks: run.rec.ticks.length,
    __run: run,
  };
}

/** Screenshot of a compact echo on screen (the World keeps running): separate short run, mode compact. */
async function compactScreenshot(page, dir) {
  await page.evaluate(() => {
    const sim = window.sim;
    sim.emergencyIntelligence.resetMetro();
    sim.parallelFutures.setMode("compact");
    sim.emergencyIntelligence.startScenario({ scenarioId: "rapidly-closing-gap", seed: "pf-smoke-01", systemId: "parallel-futures-v1", paused: false, initialWeaveInput: true });
  });
  const t0 = Date.now();
  while (Date.now() - t0 < 60000) {
    const s = await page.evaluate(pg.pageStatus);
    if (s.phase === "compact" && s.phaseProgress > 0.45) {
      const sh = await shot(page, dir, "16-compact-mode-echo");
      const after = await page.evaluate(pg.pageStatus);
      sh.phaseBefore = s.phase;
      sh.phaseAfter = after.phase;
      sh.tickBefore = s.tick;
      sh.tickAfter = after.tick;
      sh.simScale = s.simScale;
      await page.evaluate(() => window.sim.pause(true));
      return sh;
    }
    await sleep(25);
  }
  await page.evaluate(() => window.sim.pause(true));
  return null;
}

// ---------------------------------------------------------------------------------------------------------
// 4. negative controls: the audits must detect injected faults in the real recorded data
// ---------------------------------------------------------------------------------------------------------
function negativeControls(chosen, fairness, compact) {
  const a = chosen.analysis;
  const att = chosen.att;
  const trace = att.acc.traces.get(a.longTraceId).trace;
  const longSamples = att.acc.samples.filter((s) => s.frame?.traceId === a.longTraceId);
  const longFrames = att.rec.frames.filter((f) => f.traceId === a.longTraceId);
  const controls = {};
  const record = (name, fault, result, expectFailure) => {
    controls[name] = { fault, expectedAuditToFail: expectFailure, auditPassed: result.passed, detected: result.passed === false, failures: (result.failures ?? []).slice(0, 4), maxErrorM: result.maxErrorM ?? undefined };
  };
  record("scripted-ghost-positions", "ghost positions replaced by an unrelated path 1.5 m off the trace", audits.auditGhostCorrespondence({ trace, samples: audits.injectScriptedGhosts(longSamples, { mode: "positions", offsetM: 1.5 }) }), true);
  record("scripted-ghost-ids", "ghost ids that are not candidates of the presented trace", audits.auditGhostCorrespondence({ trace, samples: audits.injectScriptedGhosts(longSamples, { mode: "ids" }) }), true);
  record("predetermined-winner", "the presentation reveals/highlights another candidate than trace.selectedId", audits.auditSelectionReveal({ trace, frames: audits.injectPredeterminedWinner(longSamples, trace) }), true);
  record("early-winner-reveal", "the winner is revealed before the verdict beat", audits.auditSelectionReveal({ trace, frames: audits.injectPredeterminedWinner(longSamples, trace, { early: true }) }), true);
  const driftFrames = JSON.parse(JSON.stringify(longFrames));
  const frozenIdx = driftFrames.map((f, i) => (f.simScale === 0 ? i : -1)).filter((i) => i >= 0);
  for (const i of frozenIdx.slice(Math.floor(frozenIdx.length / 2))) driftFrames[i].tick += 1;
  record("world-ticks-while-frozen", "the World tick advances by one in the second half of the freeze", audits.auditFreeze({ frames: driftFrames }), true);
  const staticCamera = JSON.parse(JSON.stringify(longFrames));
  for (const f of staticCamera) f.camera = [...longFrames[0].camera];
  record("static-camera", "the camera pose never changes during the freeze", audits.auditFreeze({ frames: staticCamera }), true);
  const noSlow = att.rec.frames.map((f) => (f.simScale > 0 && f.simScale < 1 ? { ...f, simScale: 1, visualScale: 1 } : f));
  record("no-slow-motion", "the World runs at full speed right up to the freeze (no slow-motion frame)", audits.auditSlowMotion({ frames: noSlow }), true);
  const noOverlay = att.rec.frames.map((f) => ({ ...f, overlayDrawn: false }));
  record("overlay-never-drawn", "futures are presented but the renderer never draws the overlay", audits.auditOverlayDrawn({ frames: noOverlay }), true);
  const flat = JSON.parse(JSON.stringify(longSamples));
  for (const s of flat) for (const g of Object.values(s.ghostStates ?? {})) g.dissolve = 0;
  record("rejected-never-dissolve", "rejected ghosts never dissolve", audits.auditDissolveReintegration({ trace, samples: flat }), true);
  const manualInput = { keyLog: att.acc.keyLog, ticks: att.tickLog, series: att.series, dispatched: att.dispatched, resumeTick: att.t0Tick };
  const synthetic = analyzeManual({ ...manualInput, keyLog: att.acc.keyLog.map((k) => ({ ...k, trusted: false })) });
  record("synthetic-key-events", "key events that are not trusted browser input (dispatched from script)", { passed: synthetic.ok }, true);
  const noKeys = analyzeManual({ ...manualInput, keyLog: [] });
  record("no-keyboard-input", "the run contains no key events at all", { passed: noKeys.ok }, true);
  const aiFromStart = analyzeManual({ ...manualInput, ticks: att.tickLog.map((t) => ({ ...t, authority: 0.5, fsm: "AUTONOMOUS_INTERVENTION" })) });
  record("ai-drives-from-the-start", "the AI holds authority from the first tick (no manual phase)", { passed: aiFromStart.ok }, true);
  const shortManual = analyzeManual({ ...manualInput, ticks: att.tickLog.map((t) => (t.tick >= att.t0Tick + 60 ? { ...t, authority: 0.5, fsm: "AUTONOMOUS_INTERVENTION" } : t)) });
  record("manual-phase-shorter-than-2s", "the AI takes authority after only one second of human control", { passed: shortManual.ok }, true);
  if (fairness?.__runs) {
    const on = fairness.__runs.on.rec;
    const off = fairness.__runs.off.rec;
    const flipped = { ...on, ticks: on.ticks.map((t, i) => (i === Math.floor(on.ticks.length / 2) ? { ...t, hash: "deadbeef" } : t)) };
    record("fairness-one-hash-differs", "one per-tick World hash differs between the presentation-on and -off runs", audits.auditFairnessHashes({ on: flipped, off, minTicks: 300 }), true);
    const vacuous = { ...on, frames: on.frames.map((f) => ({ ...f, simScale: 1 })) };
    record("fairness-vacuous-no-freeze", "the presentation-on run never freezes", audits.auditFairnessHashes({ on: vacuous, off, minTicks: 300 }), true);
  }
  if (compact?.__run) {
    const frames = compact.__run.rec.frames;
    const frozenCompact = frames.map((f) => (f.phase === "compact" ? { ...f, simScale: 0, tick: frames.find((g) => g.phase === "compact")?.tick ?? f.tick } : f));
    record("compact-freezes-the-world", "compact mode freezes the World (simScale 0, constant tick)", audits.auditCompactMode({ frames: frozenCompact }), true);
  }
  const leakComparisons = att.comparisons.map((c) => (c.sameWorldTick ? { ...c, meanAbsDiff: c.meanAbsDiff + 5, maxAbsDiff: 255, significantChannels: Math.round(0.02 * c.pixels) } : c));
  record("ghosts-leak-into-sensor-preview", "ghost pixels appear in the front sensor preview", audits.auditSensorClean({ comparisons: leakComparisons, mainCanvasDiffers: true }), true);
  const allDetected = Object.values(controls).every((c) => c.detected === true);
  return { allDetected, faultsInjected: Object.keys(controls).length, controls };
}

// ---------------------------------------------------------------------------------------------------------
// main
// ---------------------------------------------------------------------------------------------------------
async function main() {
  mkdirSync(OUT, { recursive: true });
  // Remove artifacts of a previous run of this verifier (only files that match the names it writes: the output
  // directory may be shared with other commands).
  const OWN_FILE = /^(?:\d\d[a-z]?-[a-z0-9-]+\.png|parallel-futures-live-demo\.webm|pf-live-browser\.json|pf-live-demo-telemetry\.json)$/;
  for (const f of readdirSync(OUT)) {
    if (OWN_FILE.test(f)) rmSync(join(OUT, f), { force: true });
  }
  rmSync(join(OUT, "failed-attempts"), { recursive: true, force: true });
  rmSync(join(OUT, "_attempts"), { recursive: true, force: true });
  const report = {
    outcome: "PF_LIVE_BROWSER_FAILED",
    failures: [],
    consoleErrors: 0,
    schema: "pf-live-browser-v1",
    generatedAt: new Date().toISOString(),
    command: "node tools/verify-parallel-futures-live-browser.mjs",
    outputDir: OUT,
    notes: [],
    finalDemo: {},
    fairness: {},
    compactMode: {},
    sensorClean: {},
    preservation: {},
  };
  const consoleSink = [];
  const bundleBefore = hashBundlesOnDisk();
  let server = null;
  let browser = null;
  let context = null;
  const fail = (m) => {
    report.failures.push(m);
    log("FAIL:", m);
  };
  const attemptsLog = [];
  try {
    const port = await getFreePort();
    const baseUrl = `http://127.0.0.1:${port}`;
    server = spawn(process.env.PYTHON || "python", ["-m", "backend.threejs.server", "--host", "127.0.0.1", "--port", String(port)], { cwd: ROOT, stdio: ["ignore", "pipe", "pipe"] });
    server.on("error", (e) => log("server error", e.message));
    await waitForServer(baseUrl);
    log("server ready", baseUrl);

    // ---- browser: headed on the GPU first, headless ANGLE as the fallback ----
    let headed = process.env.PF_LIVE_HEADLESS !== "1";
    let opened = null;
    let fps = 0;
    let fpsSamples = [];
    for (const mode of headed ? [true, false] : [false]) {
      try {
        browser = await launchBrowser(mode);
        opened = await openPage(browser, baseUrl, consoleSink);
        const settled = await settledFps(opened.page);
        fps = settled.fps;
        fpsSamples = settled.samples;
        headed = mode;
        if (mode && fps < 4) {
          log(`headed browser renders only ${fps} fps (${fpsSamples.join(", ")}); falling back to headless`);
          await browser.close().catch(() => {});
          browser = null;
          opened = null;
          continue;
        }
        break;
      } catch (e) {
        log(`browser start (${mode ? "headed" : "headless"}) failed: ${errMsg(e)}`);
        await browser?.close().catch(() => {});
        browser = null;
        opened = null;
      }
    }
    if (!opened) throw new Error("no browser could load the game page");
    context = opened.context;
    const page = opened.page;
    report.environment = await environmentInfo(page, headed, fps, opened.loadMs);
    report.environment.fpsSamples = fpsSamples;
    log("page ready", JSON.stringify({ headed, fps, loadMs: opened.loadMs, adapter: report.environment.graphicsAdapter }));

    // ---- original six AI Survive scenarios (real UI) ----
    const six = await checkOriginalSix(page, OUT);
    log("original six", six.originalSixPresent, six.error ?? "");

    // ---- candidate search: probe the fixed candidate list in real time with the presentation off ----
    let probes = [];
    let demoCandidates = candidates;
    let reloadMs = 0;
    if (!process.env.PF_LIVE_CANDIDATES && process.env.PF_LIVE_NO_PROBE !== "1") {
      log("probing candidates (presentation off, real key events)");
      probes = await probeCandidates(page, candidates, consoleSink);
      const approved = new Set(probes.filter((p) => p.ok).map((p) => p.candidate.id));
      demoCandidates = [...candidates.filter((c) => approved.has(c.id)), ...candidates.filter((c) => !approved.has(c.id))];
      // The probes made the director see this emergency id's decisions: a fresh page gives the demonstration its
      // own long cinematic and slow-motion lead.
      reloadMs = await reloadPage(page);
      log(`page reloaded after the probes (${reloadMs} ms); demonstration order: ${demoCandidates.map((c) => c.id).join(", ")}`);
    }

    // ---- final demonstration: probe-approved candidates first, each on a freshly loaded page ----
    const results = [];
    let chosen = null;
    for (let k = 0; k < Math.min(MAX_ATTEMPTS, demoCandidates.length); k++) {
      if (k > 0) {
        if (elapsedS() > BUDGET_S * 0.55) {
          log("time budget: no further demo attempts");
          break;
        }
        reloadMs = await reloadPage(page);
        log(`page reloaded for attempt ${k + 1} (${reloadMs} ms)`);
      }
      const candidate = demoCandidates[k];
      const dir = join(OUT, "_attempts", `attempt-${k + 1}`);
      rmSync(dir, { recursive: true, force: true });
      mkdirSync(dir, { recursive: true });
      const videoPath = join(dir, "demo.webm");
      log(`demo attempt ${k + 1}: ${candidate.scenarioId} seed ${candidate.seed} keys ${candidate.keyScript}`);
      let att = null;
      let analysis = null;
      let error = null;
      try {
        // Candidates that miss the selection rule are rejected as soon as their first trace is known, except when the
        // probes approved nothing (then the first candidate is run to the end so that its evidence is reported) and
        // for the last candidate (always run to the end).
        const abortAllowed = probes.length === 0 || probes.some((p) => p.ok);
        att = await demoAttempt({ page, candidate, attemptNo: k + 1, dir, videoPath, deadlineMs: T_START + BUDGET_S * 1000 * 0.7, sink: consoleSink, abortOnCriterion: abortAllowed && k < Math.min(MAX_ATTEMPTS, demoCandidates.length) - 1 });
        analysis = att.rejectedByCriterion ? null : analyzeDemo(att);
      } catch (e) {
        error = errMsg(e);
        log("attempt error:", error);
        await page.screencast.stop().catch(() => {});
        await page.evaluate(() => { try { window.sim.pause(true); } catch { /* ignore */ } }).catch(() => {});
      }
      const rejected = Boolean(att?.rejectedByCriterion);
      const failures = rejected
        ? [`candidate rejected by the selection rule (first major trace needs >= 1 rejected and >= 1 uncertain future): ${JSON.stringify(att.rejectedByCriterion.firstTraceVerdicts)}`]
        : analysis ? demoFailures(analysis) : [`attempt crashed: ${error}`];
      const summary = {
        attempt: k + 1, candidate, error, failedChecks: failures,
        passed: Boolean(analysis) && failures.length === 0,
        rejectedBySelectionRule: rejected,
        firstTraceVerdicts: rejected ? att.rejectedByCriterion.firstTraceVerdicts : analysis?.longTrace?.verdictCounts ?? null,
        manualControlS: analysis?.manual?.manualControlS ?? null,
        strictManualDrivingS: analysis?.manual?.strictManualDrivingS ?? null,
        stopReason: att?.stopReason ?? null,
        startedAtS: att?.startedAtS ?? null,
        endedAtS: att?.endedAtS ?? null,
      };
      attemptsLog.push(summary);
      results.push({ att, analysis, failures, summary });
      log(`attempt ${k + 1} ${summary.passed ? "PASSED" : "did not pass"}: ${failures.slice(0, 5).join(" | ")}`);
      if (summary.passed) {
        chosen = results[results.length - 1];
        break;
      }
    }
    if (!chosen) {
      // best effort: the attempt with the most satisfied demo checks (earliest on ties)
      const scored = results.filter((r) => r.analysis).sort((x, y) => x.failures.length - y.failures.length);
      chosen = scored[0] ?? null;
      if (chosen) fail(`no demo attempt satisfied every check; reporting the best attempt (${chosen.summary.attempt})`);
    }

    // ---- publish the chosen attempt's artifacts ----
    const publishedShots = [];
    if (six.screenshot) publishedShots.push({ name: six.screenshot.name, bytes: six.screenshot.bytes, kind: "page screenshot" });
    let video = { file: null, bytes: 0, error: "no demonstration video" };
    if (chosen?.att) {
      // a name taken twice (a second lead cycle) keeps the later capture
      const byName = new Map();
      for (const s of chosen.att.shots) byName.set(s.name, s);
      for (const s of byName.values()) {
        const dest = join(OUT, `${s.name}.png`);
        copyFileSync(s.file, dest);
        const inPhase = s.phase ? s.phaseBefore === s.phase && s.phaseAfter === s.phase : null;
        publishedShots.push({
          name: s.name, bytes: statSync(dest).size, kind: "page screenshot (CDP, with HUD)", captureMs: s.ms, phase: s.phase ?? null,
          phaseBefore: s.phaseBefore ?? null, phaseAfter: s.phaseAfter ?? null, tickBefore: s.tickBefore ?? null, tickAfter: s.tickAfter ?? null,
          visibleFuturesBefore: s.visibleFuturesBefore ?? null, capturedWithinPhase: inPhase,
        });
      }
      // Same-frame canvas PNGs stand in for phases the polling screenshot missed (short phases) or straddled.
      for (const c of chosen.att.canvasShots ?? []) {
        const cdp = byName.get(c.label);
        const cdpInPhase = cdp && cdp.phaseBefore === c.phase && cdp.phaseAfter === c.phase;
        if (cdpInPhase) continue;
        const dest = join(OUT, `${c.label}-canvas.png`);
        copyFileSync(c.file, dest);
        publishedShots.push({
          name: `${c.label}-canvas`, bytes: statSync(dest).size, kind: "same-frame WebGL canvas PNG (no HTML overlay)", phase: c.phase,
          phaseProgress: round(c.phaseProgress, 3), tick: c.tick, simScale: c.simScale, visibleFutures: c.visibleGhosts, traceId: c.traceId,
          capturedWithinPhase: true, replaces: cdp ? `${c.label} (phase ${cdp.phaseBefore} -> ${cdp.phaseAfter})` : `${c.label} (not captured by the poll loop)`,
        });
      }
      const destVideo = join(OUT, "parallel-futures-live-demo.webm");
      if (existsSync(chosen.att.video.path)) copyFileSync(chosen.att.video.path, destVideo);
      video = { file: "parallel-futures-live-demo.webm", bytes: fileInfo(destVideo).bytes, error: chosen.att.video.error, method: "Playwright page.screencast (WebM) started before the paused scenario entry and stopped after the AI executed and replanned" };
      log("inspecting the demo video");
      video.check = await inspectWebm(destVideo);
      log("video", video.check.decodable ? `${video.check.width}x${video.check.height} ${video.check.durationS}s` : `not decodable: ${video.check.error}`);
    }
    // Failed attempts: keep their screenshots (never the videos) and a telemetry digest under failed-attempts/.
    for (const r of results) {
      if (r === chosen || !r.att) continue;
      const keep = join(OUT, "failed-attempts", `attempt-${r.summary.attempt}`);
      mkdirSync(keep, { recursive: true });
      for (const s of r.att.shots) if (existsSync(s.file)) copyFileSync(s.file, join(keep, `${s.name}.png`));
      writeFileSync(join(keep, "attempt-digest.json"), JSON.stringify(attemptDigest(r), null, 1));
    }

    // ---- fairness ----
    let fairness = {};
    if (!SKIP.has("fairness")) {
      try {
        log("fairness: presentation cinematic vs off");
        fairness = await runFairness(page, consoleSink);
        log("fairness", fairness.identical, fairness.ticksCompared);
      } catch (e) {
        fairness = { identical: false, error: errMsg(e) };
        fail(`fairness crashed: ${fairness.error}`);
      }
    }

    // ---- compact mode ----
    let compact = {};
    if (!SKIP.has("compact")) {
      try {
        log("compact mode");
        compact = await runCompact(page, consoleSink);
        const cs = await compactScreenshot(page, OUT);
        if (cs) {
          compact.screenshot = { name: cs.name, bytes: cs.bytes, phaseBefore: cs.phaseBefore, phaseAfter: cs.phaseAfter, simScale: cs.simScale };
          publishedShots.push({ name: cs.name, bytes: cs.bytes, kind: "page screenshot (CDP, with HUD)", phaseBefore: cs.phaseBefore, phaseAfter: cs.phaseAfter });
        }
        await collectOverlayFailures(page, consoleSink, "compact screenshot run");
        log("compact", compact.simAdvancedDuringVisualization, compact.compactFrames);
      } catch (e) {
        compact = { simAdvancedDuringVisualization: false, error: errMsg(e) };
        fail(`compact mode crashed: ${compact.error}`);
      }
    }
    await page.evaluate(() => {
      window.sim.pause(true);
      window.sim.parallelFutures.setMode("cinematic");
    }).catch(() => {});

    // ---- assemble the report ----
    const a = chosen?.analysis ?? null;
    const att = chosen?.att ?? null;
    report.demoSelection = {
      method: "fixed ordered candidate list; every candidate is first probed in real time with the presentation off (same real key events and observer; nothing is shown), the demonstration runs the probe-approved candidates in order, each on a freshly loaded page (the director keeps per-emergency state for the page lifetime); the first attempt that satisfies every demo check is final",
      candidateList: candidates,
      probeCriteria: {
        firstMajorTrace: ">= 1 rejected and >= 1 uncertain future (the brief's selection rule)",
        humanControl: "the analyzeManual criteria (>= 2.0 s from the scenario resume, >= 1.9 s from the first trusted key, authority 0 throughout)",
        slowMotionLeadMinTicks: PROBE_LEAD_MIN_TICKS,
      },
      probes: probes.map((p) => ({ candidateId: p.candidate.id, keyScript: p.candidate.keyScript, ok: p.ok, reasons: p.reasons, firstKeyTick: p.firstKeyTick, firstMajor: p.firstMajor, leadTicks: p.leadTicks, manual: p.manual, wallS: p.wallS, timingS: p.timingS })),
      demonstrationOrder: demoCandidates.map((c) => c.id),
      attempts: attemptsLog,
      chosenAttempt: chosen?.summary.attempt ?? null,
      chosenCandidate: chosen?.summary.candidate ?? null,
      chosenProbe: (() => {
        const p = probes.find((x) => x.candidate.id === chosen?.summary.candidate?.id);
        const live = chosen?.analysis?.longTrace;
        if (!p?.firstMajor || !live) return null;
        return {
          probeFirstKeyTick: p.firstKeyTick, liveFirstKeyTick: chosen.analysis.manual?.firstKeyTick ?? null,
          probeDecisionTick: p.firstMajor.tick, liveDecisionTick: live.tick,
          probeVerdicts: p.firstMajor.verdicts, liveVerdicts: live.verdictCounts,
          liveReproducedProbe: p.firstMajor.tick === live.tick && JSON.stringify(p.firstMajor.verdicts) === JSON.stringify(live.verdictCounts) && p.firstMajor.selectedId === live.selectedId,
        };
      })(),
      firstTraceCriterion: "first presented (long) decision trace judges >= 1 rejected and >= 1 uncertain future",
      structureNotes: STRUCTURE_NOTES,
    };
    report.originalScenarios = six;
    if (a && att) {
      report.finalDemo = {
        scenario: { scenarioId: att.candidate.scenarioId, seed: att.candidate.seed, systemId: att.entryDiag?.systemId ?? SYSTEM_ID, keyScript: att.candidate.keyScript, initialWeaveInput: false, playerVehicleModel: att.entryDiag?.vehicleModel ?? null, ghostSilhouetteWhileGhostsVisible: [...new Set(att.acc.samples.filter((x) => x.visibleGhosts > 0).map((x) => `${x.silhouetteSource}/${x.silhouetteKind}`))], city: "default live Metro City (resetMetro), ambient traffic and pedestrians kept" },
        ...a.finalDemo,
        evidence: {
          manualDriving: a.manual,
          fsmTimeline: fsmRuns(att.tickLog),
          presentedTraceSummaries: [...att.acc.traces.values()].map((t) => ({ traceId: t.traceId, tick: t.tick, reason: t.reason, kind: t.kind, engine: t.trace.engine, selectedId: t.trace.selectedId, rl: t.trace.rl ?? null })),
          hudEntry: att.hudEntry,
          hudWhileFrozen: att.hudFrozen ?? null,
          hudEnd: att.hudEnd,
          entryState: att.entryDiag,
          launch: att.launch,
          longTrace: a.longTrace,
          presentedTraceIsEngineRecord: a.presented,
          phaseTimeline: a.historyPhases,
          phaseOrderObserved: a.phaseOrder,
          directorEnd: { longCinematicsByEmergency: att.director.longCinematicsByEmergency, shortCinematics: att.director.shortCinematics, compactEchoes: att.director.compactEchoes, staleEventsDropped: att.director.staleEventsDropped, cinematicDurationS: att.director.cinematicDurationS },
          freeze: a.audits.freezeAudit,
          freezeTick: a.freezeTick,
          slowMotion: a.audits.slow,
          timeRestore: a.audits.restore,
          frozenActors: a.audits.actorsAudit,
          ghostCorrespondenceLongTrace: a.audits.ghostAudit,
          ghostCorrespondenceAllPresentedTraces: a.audits.ghostAuditAll,
          ghostPositionSamples: a.ghostRows,
          verdictsShown: a.audits.verdicts,
          selectionReveal: a.audits.reveal,
          dissolveReintegration: a.audits.dissolve,
          execution: a.audits.execution,
          commit: a.commit,
          replanBreakdown: a.replanBreakdown,
          replans: a.replans.slice(0, 40).map((c) => ({ traceId: c.traceId, tick: c.tick, reason: c.reason, strategyId: c.strategyId, major: c.major, majorReason: c.majorReason })),
          commitsTotal: att.acc.commitLog.length,
          overlayRendering: a.audits.overlay,
          predictionChecks: att.feed?.predictionChecks ?? [],
          overlayFailures: att.overlayFailures,
          droppedSamples: att.acc.droppedSamples,
          recorderFrames: att.rec.frames.length,
          observerFrameLogFrames: att.acc.frameLog.length,
          observerTicksWithFsm: att.tickLog.length,
          samplerSamples: att.acc.samples.length,
          stopReason: att.stopReason,
          video: video,
          screenshots: publishedShots,
        },
      };
      report.sensorClean = {
        method: "front sensor preview render target (window.sim.readCameraPreviewPixels) captured in the same frame as a down-sampled copy of the main canvas, at ONE frozen World tick while the overlay shows 0, ~12, verdict-coloured and 1 futures (separation / exploration / verdicts / reintegration phases); a control capture after time restore (different World state) must differ; plus the overlay scene (parallel-futures-overlay) must not be part of window.sim.view.scene",
        visionFrameUnaffected: a.audits.preview.passed && a.previewReRendered && a.previewHasContent && a.sceneClean,
        previewReRenderedBetweenCaptures: a.previewReRendered,
        previewHasContent: a.previewHasContent,
        overlaySceneNotInViewScene: a.sceneClean,
        sceneAudit: att.sceneAudit ?? null,
        captures: att.captures,
        comparisons: att.comparisons,
        audit: a.audits.preview,
      };
      report.preservation = {
        method: "actor ids/counts: scenario start vs every frozen snapshot vs end of demo (no ghost-like ids, no add/remove); ambient City census right after resetMetro() vs after the emergency ended (stopScenario releases only the event's own actors)",
        originalSixSurviveScenariosPresent: six.originalSixPresent ?? 0,
        originalSixDetails: { ids: ORIGINAL_SIX, present: six.presentIds ?? [], missing: six.missing ?? ORIGINAL_SIX, emergencyScenarioOptions: six.emergencyScenarioOptions ?? [] },
        noPhysicalGhostActors: a.audits.idsAudit.passed,
        actorIds: a.audits.idsAudit,
      };
    } else {
      report.preservation = { originalSixSurviveScenariosPresent: six.originalSixPresent ?? 0, noPhysicalGhostActors: false, cityPopulationPreserved: false };
      report.sensorClean = { visionFrameUnaffected: false };
    }
    report.fairness = { ...fairness };
    delete report.fairness.__runs;
    const compactPublished = { ...compact };
    delete compactPublished.__run;
    report.compactMode = compactPublished;

    // ---- population: ambient City census before the launch vs after the emergency ended ----
    if (att) {
      const aud = audits.auditPopulation({ before: att.censusBefore, after: att.censusAfter });
      report.preservation.cityPopulationPreserved = aud.passed;
      report.preservation.population = {
        method: "census of world.actors right after resetMetro() (before the launch) vs after the demo's emergency ended (stopScenario() releases only the event's own actors); ids and per-type counts must be equal",
        audit: aud,
        eventActorsAddedAtLaunch: (att.censusStart?.total ?? 0) - (att.censusBefore?.total ?? 0),
        actorCountAtLaunch: att.censusStart?.total ?? null,
        actorCountEndOfDemo: att.censusEnd?.total ?? null,
      };
    } else {
      report.preservation.cityPopulationPreserved = false;
      report.preservation.population = { error: "no demonstration" };
    }

    // ---- negative controls ----
    if (chosen?.analysis && chosen.analysis.longTrace) {
      try {
        report.negativeControls = negativeControls(chosen, fairness, compact);
        log("negative controls", report.negativeControls.allDetected, report.negativeControls.faultsInjected);
      } catch (e) {
        report.negativeControls = { allDetected: false, error: errMsg(e) };
        fail(`negative controls crashed: ${report.negativeControls.error}`);
      }
    } else {
      report.negativeControls = { allDetected: false, error: "no demo analysis" };
    }

    // ---- console errors (whole run: pageerror + console.error + overlay failures of every phase) ----
    report.consoleErrors = consoleSink.length;
    report.consoleErrorMessages = consoleSink.map((c) => `${c.kind}: ${c.message}`).slice(0, 20);

    // ---- which bundle ran ----
    const bundleAfter = hashBundlesOnDisk();
    const bundleServed = await hashBundlesAsServed(baseUrl);
    const sameHashes = (x, y) => x.length === y.length && x.every((b, i) => b.sha256 === y[i].sha256 && b.present === y[i].present);
    report.bundle = {
      note: "SHA-256 of the checked-in browser assets this run used: on disk before and after the run, as served by this run's own server, and as loaded by the page (response bodies)",
      gitHead: gitHead(),
      onDiskBeforeRun: bundleBefore,
      onDiskAfterRun: bundleAfter,
      servedByServer: bundleServed,
      loadedByPage: [...servedByPage.values()].sort((x, y) => x.path.localeCompare(y.path)),
      unchangedDuringRun: sameHashes(bundleBefore, bundleAfter),
      servedMatchesDisk: bundleServed.every((s, i) => !bundleAfter[i].present || s.sha256 === bundleAfter[i].sha256),
    };
    for (const rel of ["public/threejs/game.bundle.js"]) {
      const loaded = servedByPage.get(`/${rel}`);
      const disk = bundleAfter.find((b) => b.path === rel);
      report.bundle.pageRanTheOnDiskGameBundle = Boolean(loaded && disk?.present && loaded.sha256 === disk.sha256);
    }

    // ---- screenshots count / sizes ----
    const pngs = readdirSync(OUT).filter((f) => f.endsWith(".png") && OWN_FILE.test(f)).map((f) => ({ file: f, bytes: statSync(join(OUT, f)).size }));
    report.artifacts = { screenshots: pngs, video };

    // ---- verdict ----
    const d = report.finalDemo;
    if (!chosen?.analysis) fail("no demonstration was analysed");
    else for (const m of chosen.failures) fail(m);
    if (report.consoleErrors !== 0) fail(`consoleErrors = ${report.consoleErrors}`);
    if (!report.bundle.unchangedDuringRun) fail("a browser asset changed on disk during the run (results cannot be attributed to one bundle; rerun)");
    if (!report.bundle.servedMatchesDisk) fail("the bundle served by the run's server differs from the file on disk");
    if (report.bundle.pageRanTheOnDiskGameBundle === false) report.notes.push("the page's loaded game.bundle.js body could not be matched to the on-disk file (the served hash above is authoritative)");
    if (fairness.identical !== true) fail("fairness.identical is not true");
    if (compact.simAdvancedDuringVisualization !== true) fail("compactMode.simAdvancedDuringVisualization is not true");
    if (report.sensorClean.visionFrameUnaffected !== true) fail("sensorClean.visionFrameUnaffected is not true");
    if (report.preservation.noPhysicalGhostActors !== true) fail("preservation.noPhysicalGhostActors is not true");
    if (report.preservation.originalSixSurviveScenariosPresent !== 6) fail(`preservation.originalSixSurviveScenariosPresent = ${report.preservation.originalSixSurviveScenariosPresent}`);
    if (report.preservation.cityPopulationPreserved !== true) fail("preservation.cityPopulationPreserved is not true");
    if (report.negativeControls?.allDetected !== true) fail("a negative control was not detected by its audit");
    if (pngs.filter((p) => p.bytes >= 20000).length < 8) fail(`only ${pngs.filter((p) => p.bytes >= 20000).length} screenshots >= 20 KB`);
    if (!(video.bytes >= 100000)) fail(`demo video is ${video.bytes} bytes (< 100000)`);
    if (video.check?.ran) {
      const vc = video.check;
      if (!vc.decodable) fail(`the demo video cannot be decoded: ${vc.error ?? "too few frames"}`);
      else {
        if (!(vc.width >= 1280 && vc.height >= 720)) fail(`demo video is ${vc.width}x${vc.height} (< 1280x720)`);
        if (!(vc.durationS >= 8)) fail(`demo video lasts ${vc.durationS} s (< 8 s)`);
        if (vc.blankSamples > 0) fail(`${vc.blankSamples} sampled video frame(s) are blank`);
        if (!(vc.changingFraction >= 0.7)) fail(`only ${(vc.changingFraction * 100).toFixed(0)} % of the sampled video frames differ from the previous sample`);
      }
    } else if (chosen?.att) report.notes.push(`video decode check did not run: ${video.check?.error ?? "not attempted"}`);
    void d;
    report.outcome = report.failures.length === 0 ? "PF_LIVE_BROWSER_VERIFIED" : "PF_LIVE_BROWSER_FAILED";
    report.durationS = round(elapsedS(), 1);

    // telemetry detail file
    if (att && a) {
      const decimate = (arr, n) => arr.filter((_, i) => i % n === 0);
      writeFileSync(
        join(OUT, "pf-live-demo-telemetry.json"),
        JSON.stringify({
          note: "decimated raw telemetry of the final demonstration (recorder frames every 4th, ticks every 2nd; all samples of the long cinematic every 5th)",
          candidate: att.candidate,
          phaseHistory: att.director.phaseHistory,
          recorderFrames: decimate(att.rec.frames, 4),
          observerTicks: decimate(att.tickLog, 2),
          observerFrameLog: decimate(att.series, 3),
          monitorPolls: decimate(att.polls, 3),
          keyLogInPage: att.acc.keyLog,
          keyDispatchedByNode: att.dispatched,
          commits: att.acc.commitLog,
          executions: att.acc.execLog.slice(0, 400),
          samples: decimate(att.acc.samples.filter((s) => s.frame?.traceId === a.longTraceId), 5),
        }),
      );
    }
    writeFileSync(join(OUT, "pf-live-browser.json"), JSON.stringify(report, null, 2) + "\n");
    log("OUTCOME", report.outcome, report.failures.length ? `\n  - ${report.failures.join("\n  - ")}` : "");
  } catch (e) {
    report.failures.push(`crash: ${errMsg(e)}`);
    report.outcome = "PF_LIVE_BROWSER_FAILED";
    report.consoleErrors = consoleSink.length;
    report.attemptsBeforeCrash = attemptsLog;
    try {
      writeFileSync(join(OUT, "pf-live-browser.json"), JSON.stringify(report, null, 2) + "\n");
    } catch {
      // nothing more to do
    }
    console.error(e);
    process.exitCode = 1;
  } finally {
    try {
      await context?.close();
    } catch {
      // ignore
    }
    try {
      await browser?.close();
    } catch {
      // ignore
    }
    try {
      server?.kill();
    } catch {
      // ignore
    }
    try {
      rmSync(join(OUT, "_attempts"), { recursive: true, force: true });
    } catch {
      // ignore
    }
  }
}

await main();
