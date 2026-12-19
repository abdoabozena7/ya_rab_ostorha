// Measure how long the real standalone game takes to show and settle the default Metro City.
// Starts the actual Python server, opens the page in GPU-backed Edge/Chromium with a cold profile and records
// navigation, first frame, asset/shader readiness, main-thread long tasks, post-ready hitches, a quality
// fingerprint and a screenshot. `--disable-khr=1` hides KHR_parallel_shader_compile (negative control).
import { spawn } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import net from "node:net";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright";

const ROOT = resolve(fileURLToPath(new URL("../", import.meta.url)));
const args = new Map(process.argv.slice(2).map((arg) => {
  const [key, ...rest] = arg.replace(/^--/, "").split("=");
  return [key, rest.length ? rest.join("=") : "1"];
}));
// --root serves another checkout or export of the game (for example a baseline revision) with this probe.
const SERVE_ROOT = resolve(args.get("root") ?? ROOT);
const runs = Math.max(1, Number(args.get("runs") ?? 1));
const channel = args.get("channel") ?? "msedge";
const headed = args.get("headed") === "1";
const profile = args.get("profile") === "1";
const disableKhr = args.get("disable-khr") === "1";
const outDir = resolve(args.get("out") ?? process.env.PROVE_IT_OUTPUT_DIR ?? join(ROOT, "output", "startup-profile"));
const label = args.get("label") ?? "run";
const settleTimeoutMs = Number(args.get("timeout") ?? 150000);
const observeMs = Number(args.get("observe") ?? 6000);
mkdirSync(outDir, { recursive: true });

function freePort() {
  return new Promise((res, rej) => {
    const srv = net.createServer();
    srv.listen(0, "127.0.0.1", () => {
      const { port } = srv.address();
      srv.close((err) => (err ? rej(err) : res(port)));
    });
    srv.on("error", rej);
  });
}

async function waitForServer(baseUrl, timeoutMs = 30000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const r = await fetch(`${baseUrl}/api/health`);
      if (r.ok) return;
    } catch {
      // retry
    }
    await new Promise((r) => setTimeout(r, 150));
  }
  throw new Error(`Timed out waiting for ${baseUrl}`);
}

// Runs in the page before any game script; every milestone uses the page's performance.now() clock.
function installProbe(hideKhr) {
  if (hideKhr) {
    for (const proto of [WebGL2RenderingContext.prototype, WebGLRenderingContext.prototype]) {
      const original = proto.getExtension;
      proto.getExtension = function getExtension(name) {
        return name === "KHR_parallel_shader_compile" ? null : original.call(this, name);
      };
      const supported = proto.getSupportedExtensions;
      proto.getSupportedExtensions = function getSupportedExtensions() {
        return (supported.call(this) ?? []).filter((name) => name !== "KHR_parallel_shader_compile");
      };
    }
  }
  const probe = window.__startupProbe = {
    longTasks: [], frames: [], firstSimAt: null, firstRenderAt: null, assetsReadyAt: null,
    chaseReadyAt: null, emergencyReadyAt: null, programsAtAssetsReady: null,
  };
  try {
    new PerformanceObserver((list) => {
      for (const e of list.getEntries()) probe.longTasks.push([Math.round(e.startTime), Math.round(e.duration)]);
    }).observe({ type: "longtask", buffered: true });
  } catch {
    // longtask unsupported
  }
  let last = null;
  const tick = (now) => {
    const sim = window.sim;
    if (sim && probe.firstSimAt === null) probe.firstSimAt = now;
    let metrics = null;
    try { metrics = sim?.fastFrameMetrics?.() ?? null; } catch { metrics = null; }
    if ((metrics?.renderedFrames ?? 0) > 0 && probe.firstRenderAt === null) probe.firstRenderAt = now;
    if (sim?.assetsReady && probe.assetsReadyAt === null) {
      probe.assetsReadyAt = now;
      probe.programsAtAssetsReady = metrics?.programs ?? null;
    }
    if (sim?.defaultChaseReady && probe.chaseReadyAt === null) probe.chaseReadyAt = now;
    if (sim?.emergencyModelsReady && probe.emergencyReadyAt === null) probe.emergencyReadyAt = now;
    if (last !== null) probe.frames.push([Math.round(now), Math.round((now - last) * 10) / 10]);
    last = now;
    requestAnimationFrame(tick);
  };
  requestAnimationFrame(tick);
}

function summarizeProfile(cpuProfile) {
  const { nodes, samples, timeDeltas } = cpuProfile;
  const byId = new Map(nodes.map((n) => [n.id, n]));
  const parent = new Map();
  for (const n of nodes) for (const c of n.children ?? []) parent.set(c, n.id);
  const self = new Map();
  const total = new Map();
  const key = (n) => `${n.callFrame.functionName || "(anon)"} ${n.callFrame.url.split("/").pop()}:${n.callFrame.lineNumber + 1}`;
  for (let i = 0; i < samples.length; i++) {
    const dt = (timeDeltas[i + 1] ?? timeDeltas[i]) / 1000;
    const leaf = byId.get(samples[i]);
    self.set(key(leaf), (self.get(key(leaf)) ?? 0) + dt);
    const seen = new Set();
    for (let id = leaf.id; id !== undefined; id = parent.get(id)) {
      const k = key(byId.get(id));
      if (seen.has(k)) continue;
      seen.add(k);
      total.set(k, (total.get(k) ?? 0) + dt);
    }
  }
  const top = (m, n) => [...m.entries()].sort((a, b) => b[1] - a[1]).slice(0, n).map(([k, v]) => [k, Math.round(v)]);
  return { topSelfMs: top(self, 40), topTotalMs: top(total, 60) };
}

async function measureOnce(browser, baseUrl, index) {
  const context = await browser.newContext({ viewport: { width: 1600, height: 900 } });
  const page = await context.newPage();
  const errors = [];
  page.on("pageerror", (err) => errors.push(String(err?.message ?? err)));
  page.on("console", (msg) => { if (msg.type() === "error") errors.push(msg.text()); });
  page.on("response", (res) => { if (res.status() >= 400) errors.push(`HTTP ${res.status()} ${new URL(res.url()).pathname}`); });
  await page.addInitScript(installProbe, disableKhr);
  let cdp = null;
  if (profile) {
    // A same-origin first page keeps the profiler session attached through the game navigation.
    await page.goto(`${baseUrl}/api/health`);
    cdp = await context.newCDPSession(page);
    await cdp.send("Profiler.enable");
    await cdp.send("Profiler.setSamplingInterval", { interval: 500 });
    await cdp.send("Profiler.start");
  }
  await page.goto(`${baseUrl}/`, { waitUntil: "commit", timeout: settleTimeoutMs });
  let timedOut = false;
  try {
    await page.waitForFunction(() => {
      const p = window.__startupProbe;
      return p && p.assetsReadyAt !== null && p.chaseReadyAt !== null && p.emergencyReadyAt !== null;
    }, null, { timeout: settleTimeoutMs, polling: 200 });
  } catch (error) {
    if (error?.name !== "TimeoutError") throw error;
    timedOut = true;
  }
  if (!timedOut) await page.waitForTimeout(observeMs);
  let profileSummary = null;
  if (cdp) {
    const { profile: cpu } = await cdp.send("Profiler.stop");
    const name = `${label}-cpu-${index}.cpuprofile`;
    writeFileSync(join(outDir, name), JSON.stringify(cpu));
    profileSummary = { file: name, ...summarizeProfile(cpu) };
  }
  const screenshot = `${label}-${index}.png`;
  await page.screenshot({ path: join(outDir, screenshot) }).catch(() => {});
  const result = await page.evaluate((windowMs) => {
    const p = window.__startupProbe;
    const r = (v) => (v === null || v === undefined ? null : Math.round(v));
    const sim = window.sim;
    const diag = sim?.renderDiagnostics?.() ?? {};
    const startupInfo = sim?.startupDiagnostics ?? null;
    const gl = document.querySelector("canvas.scene")?.getContext("webgl2");
    const dbg = gl?.getExtension("WEBGL_debug_renderer_info");
    const ready = Math.max(p.assetsReadyAt ?? Infinity, p.chaseReadyAt ?? Infinity, p.emergencyReadyAt ?? Infinity);
    const beforeReady = p.longTasks.filter(([start]) => start < (p.assetsReadyAt ?? Infinity));
    const afterReady = p.longTasks.filter(([start]) => start >= (p.assetsReadyAt ?? Infinity));
    const windowFrames = Number.isFinite(ready) ? p.frames.filter(([t]) => t > ready && t <= ready + windowMs) : [];
    const loadingText = document.getElementById("loadingStatus")?.textContent ?? null;
    return {
      gpu: dbg ? gl.getParameter(dbg.UNMASKED_RENDERER_WEBGL) : null,
      khrParallelCompile: Boolean(gl?.getExtension("KHR_parallel_shader_compile")),
      hardwareConcurrency: navigator.hardwareConcurrency,
      firstSim: r(p.firstSimAt), firstRender: r(p.firstRenderAt), assetsReady: r(p.assetsReadyAt),
      chaseReady: r(p.chaseReadyAt), emergencyReady: r(p.emergencyReadyAt), allReady: Number.isFinite(ready) ? r(ready) : null,
      longestTaskBeforeAssetsMs: beforeReady.reduce((m, [, d]) => Math.max(m, d), 0),
      longTaskTotalBeforeAssetsMs: beforeReady.reduce((s, [, d]) => s + d, 0),
      longestTaskAfterAssetsMs: afterReady.reduce((m, [, d]) => Math.max(m, d), 0),
      longTasks: p.longTasks.filter(([, d]) => d >= 200).slice(0, 40),
      windowFrameCount: windowFrames.length,
      windowWorstFrameMs: windowFrames.reduce((m, [, dt]) => Math.max(m, dt), 0),
      windowHitchesOver100: windowFrames.filter(([, dt]) => dt > 100).length,
      programsAtAssetsReady: p.programsAtAssetsReady,
      quality: {
        programs: diag.programs, textures: diag.textures, gpuTier: diag.gpuTier, pixelRatio: diag.pixelRatio,
        canvas: [diag.width, diag.height], vramCachedCells: diag.vramCachedCells, residentGeometries: diag.residentGeometries,
        mainCalls: diag.mainCalls, mainTriangles: diag.mainTriangles, shadowPassFrames: diag.shadowPassFrames,
        renderedFrames: diag.renderedFrames, peopleRig: diag.actors?.detailedActors ?? null,
        loadingPeopleAssets: diag.actors?.loadingPeopleAssets ?? null,
      },
      startupDiagnostics: startupInfo,
      loadingText,
    };
  }, observeMs);
  await context.close();
  return { index, timedOut, screenshot, errors: errors.slice(0, 10), ...result, profile: profileSummary };
}

const port = await freePort();
const baseUrl = `http://127.0.0.1:${port}`;
const server = spawn("python", ["-m", "backend.threejs.server", "--host", "127.0.0.1", "--port", String(port)], {
  cwd: SERVE_ROOT, stdio: ["ignore", "pipe", "pipe"],
});
server.stdout.resume();
server.stderr.resume();
let browser = null;
const results = [];
try {
  await waitForServer(baseUrl);
  browser = await chromium.launch({
    channel: channel === "bundled" ? undefined : channel,
    headless: !headed,
    args: ["--force_high_performance_gpu", "--use-angle=d3d11", "--ignore-gpu-blocklist"],
  });
  for (let i = 0; i < runs; i++) {
    const r = await measureOnce(browser, baseUrl, i);
    results.push(r);
    console.log(JSON.stringify({ run: i, timedOut: r.timedOut, khr: r.khrParallelCompile, firstRender: r.firstRender,
      assetsReady: r.assetsReady, allReady: r.allReady, longestBefore: r.longestTaskBeforeAssetsMs,
      longestAfter: r.longestTaskAfterAssetsMs, worstWindowFrame: r.windowWorstFrameMs,
      programs: [r.programsAtAssetsReady, r.quality.programs], errors: r.errors }));
  }
} finally {
  await browser?.close().catch(() => {});
  server.kill();
}
const median = (pick) => {
  const v = results.map(pick).filter(Number.isFinite).sort((a, b) => a - b);
  return v.length ? v[Math.floor((v.length - 1) / 2)] : null;
};
const summary = {
  label, root: SERVE_ROOT, runs, channel, headed, disableKhr, gpu: results[0]?.gpu ?? null,
  khrParallelCompile: results.every((r) => r.khrParallelCompile),
  timedOutRuns: results.filter((r) => r.timedOut).length,
  pageErrors: results.reduce((s, r) => s + r.errors.filter((e) => !/status of 404|^HTTP 404 \/api\/(frame|vision\/frame)$/.test(e)).length, 0),
  median: {
    firstRender: median((r) => r.firstRender),
    assetsReady: median((r) => r.assetsReady),
    allReady: median((r) => r.allReady),
    longestTaskBeforeAssetsMs: median((r) => r.longestTaskBeforeAssetsMs),
    longTaskTotalBeforeAssetsMs: median((r) => r.longTaskTotalBeforeAssetsMs),
    longestTaskAfterAssetsMs: median((r) => r.longestTaskAfterAssetsMs),
    windowWorstFrameMs: median((r) => r.windowWorstFrameMs),
    windowHitchesOver100: median((r) => r.windowHitchesOver100),
    programs: median((r) => r.quality.programs),
    programsAddedAfterAssetsReady: median((r) => (r.quality.programs ?? 0) - (r.programsAtAssetsReady ?? 0)),
  },
  worst: {
    assetsReady: Math.max(...results.map((r) => r.assetsReady ?? Infinity)),
    longestTaskBeforeAssetsMs: Math.max(...results.map((r) => r.longestTaskBeforeAssetsMs)),
  },
  results,
};
writeFileSync(join(outDir, `${label}.json`), JSON.stringify(summary, null, 2));
console.log(JSON.stringify({ label, gpu: summary.gpu, khr: summary.khrParallelCompile, timedOutRuns: summary.timedOutRuns,
  pageErrors: summary.pageErrors, median: summary.median, out: join(outDir, `${label}.json`) }));
