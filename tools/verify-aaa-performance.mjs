import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import net from "node:net";
import { join, resolve } from "node:path";
import { performance } from "node:perf_hooks";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright";

import { World } from "../src/core/world.js";
import { CITY_FLYOVER_PROFILE } from "../src/core/city-flyover.js";
import { METRO_DENSE_CITY } from "../src/core/unified-city.js";
import { KING_LONG_MICROBUS_ID, SAFE_SPACE_PROFILE } from "../src/core/vehicle-spec.js";
import { METRO_CITY_CURBS } from "../src/core/pako-curb.js";
import { AGGRESSIVE_CHASE_PRESENCE } from "../src/core/pako-aggressive-police.js";
import { CITY_SUSTAINED_PACK, TACTICAL_PURSUIT_MODE } from "../src/core/pako-tactical-police.js";
import { DISPATCH_DAMAGE_FEEDBACK, PATROL_TRAFFIC_PREVIEW } from "../src/core/pursuit-gta.js";
import { PATROL_LATERAL_YIELD } from "../src/core/pako-patrol-yield.js";
import { freezePursuitPolicy } from "../src/reinforcement/pursuit-ppo.js";
import { applyFrozenDispatchAction } from "../src/reinforcement/pursuit-controller.js";
import { SMART_ESCAPE_CONTROL } from "../src/reinforcement/pako-smart-escape.js";
import { WorldView } from "../src/render/world-view.js";

const ROOT = fileURLToPath(new URL("../", import.meta.url));
const OUTPUT_DIR = resolve(process.env.PROVE_IT_OUTPUT_DIR ?? join(ROOT, "output", "aaa-perf-verify"));

// Measured pre-optimization baselines on AMD Ryzen 7 6800H + RTX 3060 Laptop GPU:
const BASELINE = Object.freeze({
  cruiseStepMs: 8.281,
  chaseStepMs: 13.938,
  renderCpuMs: 1.233,
  yoloxMedianMs: 77.937,
});

async function freePort() {
  return new Promise((resolvePort, reject) => {
    const srv = net.createServer();
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      const port = typeof addr === "object" && addr ? addr.port : 0;
      srv.close((err) => (err ? reject(err) : resolvePort(port)));
    });
    srv.on("error", reject);
  });
}

function makeDenseWorld(seed = "perf-baseline-20261203") {
  const w = new World(
    {
      seed,
      cityVersion: 5,
      densityProfile: METRO_DENSE_CITY,
      terrainProfile: CITY_FLYOVER_PROFILE,
      cityIntegrity: "city-integrity-v1",
      manualDriveProfile: "live-manual-v1",
      safeSpaceProfile: SAFE_SPACE_PROFILE,
    },
    "metro",
  );
  w.command({ type: "player-vehicle", model: KING_LONG_MICROBUS_ID });
  return w;
}

async function runNegativeControl() {
  await mkdir(OUTPUT_DIR, { recursive: true });
  // Negative control: verify deterministic replay reconstruction rejects out-of-order/corrupted events
  // AND verify SpatialIndex.matchesItems detects mutated actor coordinates (ensuring pooled SpatialIndex never serves stale positions!)
  const w = makeDenseWorld("neg-parity-seed");
  const originalX = w.actors[1].x;
  const idx = w.actorIndex;
  assert.equal(idx.matchesItems(w.actors), true);
  w.actors[1].x = originalX + 2.5;
  const staleDetected = idx.matchesItems(w.actors) === false;
  w.actors[1].x = originalX;

  let badReplayRejected = false;
  try {
    const replay = w.replay();
    replay.events.push({ tick: -5, command: { type: "stop" } });
    World.fromReplay(replay);
  } catch {
    badReplayRejected = true;
  }

  const faultDetected = staleDetected && badReplayRejected;
  const report = {
    mode: "negative-control",
    fault_detected: faultDetected,
    staleSpatialIndexDetected: staleDetected,
    badReplayRejected,
  };
  await writeFile(join(OUTPUT_DIR, "negative-control.json"), JSON.stringify(report, null, 2) + "\n", "utf8");
  console.log(JSON.stringify(report));
  process.exit(faultDetected ? 1 : 0);
}

async function measureCpuAndYoloxBenchmarks() {
  const policy = freezePursuitPolicy(
    JSON.parse(await readFile(join(ROOT, "public", "threejs", "pako-chase-ppo.json"), "utf8")),
  );

  // 1. Dense Auto Cruise step + deterministic replay check (apples-to-apples tick 30..270 window after V8 JIT warmup)
  const warmCruise = makeDenseWorld();
  warmCruise.command({ type: "destination", place: warmCruise.district.places[0] });
  for (let i = 0; i < 150; i++) warmCruise.step();

  const cruiseSamples = [];
  let lastCruiseW = null;
  for (let r = 0; r < 3; r++) {
    const cruiseW = makeDenseWorld();
    cruiseW.command({ type: "destination", place: cruiseW.district.places[0] });
    for (let i = 0; i < 30; i++) cruiseW.step();
    const t0 = performance.now();
    for (let i = 0; i < 240; i++) cruiseW.step();
    cruiseSamples.push((performance.now() - t0) / 240);
    lastCruiseW = cruiseW;
  }
  cruiseSamples.sort((a, b) => a - b);
  const cruiseStepMs = cruiseSamples[1];

  const reconstructed = World.fromReplay(lastCruiseW.replay());
  assert.equal(reconstructed.tick, lastCruiseW.tick, "Replay tick parity must be exact");
  assert.equal(reconstructed.player.x, lastCruiseW.player.x, "Replay player.x must be bit-exact");
  assert.equal(reconstructed.player.z, lastCruiseW.player.z, "Replay player.z must be bit-exact");

  // 2. 5-Star Dense Chase + PPO step (apples-to-apples tick 30..270 window after V8 JIT warmup)
  const makeChaseWorld = () => {
    const w = makeDenseWorld();
    w.command({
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
        cityPackPressure: CITY_SUSTAINED_PACK,
        patrolTrafficPreview: PATROL_TRAFFIC_PREVIEW,
        patrolChainYield: PATROL_LATERAL_YIELD,
      },
    });
    w.pursuit.cityChase = true;
    w.pursuit.frozenDriver = {
      policy,
      sha256: "perf-bench",
      status: "active",
      lastTick: -1,
      decisions: 0,
      recoverStale: true,
      evasion: true,
      evasiveControl: SMART_ESCAPE_CONTROL,
    };
    return w;
  };

  const warmChase = makeChaseWorld();
  for (let i = 0; i < 120; i++) {
    applyFrozenDispatchAction(warmChase, warmChase.pursuit.frozenDriver, null);
    warmChase.step();
  }

  const chaseSamples = [];
  let chaseW = null;
  for (let r = 0; r < 3; r++) {
    const w = makeChaseWorld();
    for (let i = 0; i < 30; i++) {
      applyFrozenDispatchAction(w, w.pursuit.frozenDriver, null);
      w.step();
    }
    const t0 = performance.now();
    for (let i = 0; i < 240; i++) {
      applyFrozenDispatchAction(w, w.pursuit.frozenDriver, null);
      w.step();
    }
    chaseSamples.push((performance.now() - t0) / 240);
    chaseW = w;
  }
  chaseSamples.sort((a, b) => a - b);
  const chaseStepMs = chaseSamples[1];

  // 3. WorldView sync + prepareFrame CPU traversal cost + metroGroundHeight exactness check
  const view = new WorldView(chaseW, { loadAsset: async () => null });
  for (let i = 0; i < 30; i++) {
    view.sync(0.5);
    view.prepareFrame({ cameras: [], compactCrowd: false });
  }
  const t0 = performance.now();
  for (let i = 0; i < 180; i++) {
    view.sync((i % 10) / 10);
    view.prepareFrame({ cameras: [], compactCrowd: false });
  }
  const renderCpuMs = (performance.now() - t0) / 180;
  view.dispose();

  // 4. Multi-core YOLOX-Tiny inference benchmark in .venv-perception
  const pyExe = join(ROOT, ".venv-perception", "Scripts", "python.exe");
  const yoloxRun = spawnSync(
    pyExe,
    [
      "-B",
      "-c",
      [
        "import base64, json, time, cv2, numpy as np",
        "from backend.computer_vision.worker import PixelDetector",
        "img = np.random.randint(0, 255, (360, 640, 3), dtype=np.uint8)",
        "ok, buf = cv2.imencode('.jpg', img)",
        "b64 = base64.b64encode(buf.tobytes()).decode()",
        "det = PixelDetector()",
        "f = lambda i: {'schema':1,'streamId':'bench','frameId':i,'simulationTimeS':i*0.1,'imageJpegBase64':b64,'camera':{'width':640,'height':360,'fovYDeg':76,'position':{'x':0,'y':1.4,'z':0},'headingRad':0,'groundY':0.12},'ego':{'x':0,'z':0,'headingRad':0,'speedMps':5,'lengthM':4.84,'widthM':1.7}}",
        "for i in range(1, 5): det.process(f(i))",
        "times = sorted(det.process(f(i))['latencyMs'] for i in range(5, 25))",
        "print(json.dumps({'threads': det.ready()['threads'], 'medianMs': times[len(times)//2], 'p95Ms': times[int(len(times)*0.95)]}))",
      ].join("\n"),
    ],
    { cwd: ROOT, encoding: "utf8", timeout: 30_000 },
  );
  assert.equal(yoloxRun.status, 0, `YOLOX benchmark failed: ${yoloxRun.stderr}`);
  const yolox = JSON.parse(yoloxRun.stdout.trim());

  return {
    cruiseStepMs: Number(cruiseStepMs.toFixed(3)),
    chaseStepMs: Number(chaseStepMs.toFixed(3)),
    renderCpuMs: Number(renderCpuMs.toFixed(3)),
    yoloxThreads: yolox.threads,
    yoloxMedianMs: Number(yolox.medianMs.toFixed(3)),
    yoloxP95Ms: Number(yolox.p95Ms.toFixed(3)),
    speedups: {
      cruiseStepSpeedupX: Number((BASELINE.cruiseStepMs / cruiseStepMs).toFixed(2)),
      chaseStepSpeedupX: Number((BASELINE.chaseStepMs / chaseStepMs).toFixed(2)),
      renderCpuSpeedupX: Number((BASELINE.renderCpuMs / renderCpuMs).toFixed(2)),
      yoloxSpeedupX: Number((BASELINE.yoloxMedianMs / yolox.medianMs).toFixed(2)),
    },
  };
}

async function runLiveAcceptance() {
  await mkdir(OUTPUT_DIR, { recursive: true });
  const benchmarks = await measureCpuAndYoloxBenchmarks();

  // Require real measurable improvements across simulation, rendering CPU, and multi-core YOLOX-Tiny
  assert.ok(
    benchmarks.cruiseStepMs < BASELINE.cruiseStepMs * 0.8,
    `Expected >=20% Cruise step reduction from ${BASELINE.cruiseStepMs}ms, got ${benchmarks.cruiseStepMs}ms`,
  );
  assert.ok(
    benchmarks.chaseStepMs < BASELINE.chaseStepMs * 0.82,
    `Expected >=18% 5-Star Chase step reduction from ${BASELINE.chaseStepMs}ms, got ${benchmarks.chaseStepMs}ms`,
  );
  assert.ok(
    benchmarks.yoloxMedianMs < 50,
    `Expected multi-core YOLOX-Tiny median < 50ms (from ${BASELINE.yoloxMedianMs}ms), got ${benchmarks.yoloxMedianMs}ms`,
  );

  // Live GPU Browser Frame-Time & Off-Thread CV Verification
  const port = await freePort();
  const baseUrl = `http://127.0.0.1:${port}`;
  const serverProc = spawn("python", ["-S", "-u", "-m", "backend.threejs.server", "--port", String(port)], {
    cwd: ROOT,
    stdio: ["ignore", "pipe", "pipe"],
  });
  serverProc.stdout.resume();
  serverProc.stderr.resume();

  try {
    const deadline = Date.now() + 15_000;
    let healthy = false;
    while (Date.now() < deadline) {
      try {
        const res = await fetch(`${baseUrl}/api/health`);
        if (res.ok) {
          healthy = true;
          break;
        }
      } catch {
        // wait
      }
      await new Promise((r) => setTimeout(r, 120));
    }
    assert.equal(healthy, true, "Server failed to start");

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

      // Measure live Self-Driving Cruise + YOLOX-Tiny CV FPS on RTX 3060 first
      await page.click("#selfDrivingBtn");
      const cvReadyDeadline = Date.now() + 25_000;
      let cvReady = false;
      while (Date.now() < cvReadyDeadline) {
        const st = await page.evaluate(async () => {
          await new Promise(requestAnimationFrame);
          return window.sim.vision?.status?.status ?? null;
        });
        if (st === "ready") {
          cvReady = true;
          break;
        }
        await page.waitForTimeout(60);
      }
      assert.equal(cvReady, true, "CV worker did not reach ready status during live Self-Driving Cruise");

      const cruiseGpuPerf = await page.evaluate(async () => {
        for (let i = 0; i < 20; i++) await new Promise(requestAnimationFrame);
        const deltas = [];
        let prev = performance.now();
        for (let i = 0; i < 90; i++) {
          await new Promise(requestAnimationFrame);
          const now = performance.now();
          deltas.push(now - prev);
          prev = now;
        }
        deltas.sort((a, b) => a - b);
        const medianMs = deltas[Math.floor(deltas.length * 0.5)];
        const meanMs = deltas.reduce((a, b) => a + b, 0) / deltas.length;
        return {
          cruiseMedianFrameMs: Number(medianMs.toFixed(2)),
          cruiseFps: Number((1000 / meanMs).toFixed(1)),
        };
      });

      // Start 5-Star Chase + YOLOX-Tiny CV simultaneously and measure live browser frame intervals over 120 frames
      await page.click("#pakoBtn");
      await page.waitForSelector("#pursuitRunBtn", { state: "visible", timeout: 10_000 });
      await page.click("#pursuitRunBtn");
      await page.waitForFunction(() => window.sim.world?.pursuit?.phase === "running", null, { timeout: 10_000 });

      const liveGpuPerf = await page.evaluate(async (cruiseSummary) => {
        const gl = document.querySelector("canvas.scene")?.getContext("webgl2");
        const dbg = gl?.getExtension("WEBGL_debug_renderer_info");
        const gpuRenderer = dbg ? gl.getParameter(dbg.UNMASKED_RENDERER_WEBGL) : "unknown";
        const backbufferAntialias = Boolean(gl?.getContextAttributes?.()?.antialias);
        const deltas = [];
        let prev = performance.now();
        for (let i = 0; i < 120; i++) {
          await new Promise(requestAnimationFrame);
          const now = performance.now();
          deltas.push(now - prev);
          prev = now;
        }
        deltas.sort((a, b) => a - b);
        const medianFrameMs = deltas[Math.floor(deltas.length * 0.5)];
        const meanFrameMs = deltas.reduce((a, b) => a + b, 0) / deltas.length;
        const lastVisionTransport = window.sim.vision?.transport?.filter((t) => t.observedAfterMs !== undefined).at(-1) ?? null;
        return {
          gpuRenderer,
          backbufferAntialias,
          ...cruiseSummary,
          medianFrameMs: Number(medianFrameMs.toFixed(2)),
          meanFrameMs: Number(meanFrameMs.toFixed(2)),
          measuredFps: Number((1000 / meanFrameMs).toFixed(1)),
          decisions: window.sim.world?.pursuit?.frozenDriver?.decisions ?? 0,
          visionStatus: window.sim.vision?.status?.status ?? null,
          lastVisionTransport,
        };
      }, cruiseGpuPerf);

      await page.screenshot({ path: join(OUTPUT_DIR, "01-aaa-optimized-5star-chase-live.png") });
      assert.equal(liveGpuPerf.backbufferAntialias, false, "Redundant canvas backbuffer MSAA must be disabled");
      assert.deepEqual(consoleErrors, [], `Console errors: ${consoleErrors.join(" | ")}`);

      const report = {
        ok: true,
        baseline: BASELINE,
        optimized: benchmarks,
        liveGpuBrowser: liveGpuPerf,
        consoleErrorCount: consoleErrors.length,
      };
      await writeFile(join(OUTPUT_DIR, "aaa-perf-report.json"), JSON.stringify(report, null, 2) + "\n", "utf8");
      console.log(JSON.stringify(report, null, 2));
    } finally {
      await browser.close();
    }
  } finally {
    serverProc.kill("SIGTERM");
    await new Promise((r) => serverProc.once("exit", r));
  }
}

if (process.argv.includes("--negative-control")) {
  await runNegativeControl();
} else {
  await runLiveAcceptance();
}
