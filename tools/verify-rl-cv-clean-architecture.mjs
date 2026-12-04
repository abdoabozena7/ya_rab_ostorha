import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import net from "node:net";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright";

const ROOT = fileURLToPath(new URL("../", import.meta.url));
const OUTPUT_DIR = resolve(process.env.PROVE_IT_OUTPUT_DIR ?? join(ROOT, "output", "rl-cv-verify"));

function sha256(bytes) {
  return createHash("sha256").update(bytes).digest("hex");
}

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

async function runNegativeControl() {
  await mkdir(OUTPUT_DIR, { recursive: true });
  const pyCheck = spawnSync(
    "python",
    [
      "-S",
      "-c",
      [
        "import json, sys, tempfile; from pathlib import Path",
        "from backend.computer_vision.contracts import validate_frame",
        "from backend.reinforcement.contracts import verify_ppo_checkpoint",
        "bad_frame = {'streamId':'s1','frameId':1,'simulationTimeS':0.1,'imageJpegBase64':'abc','camera':{},'ego':{},'actors':[{'x':1}]}",
        "cv_rejected = False",
        "try: validate_frame(bad_frame)",
        "except ValueError as e: cv_rejected = 'actors' in str(e)",
        "tmp = Path(tempfile.mktemp(suffix='.json'))",
        "tmp.write_text(json.dumps({'observation':'dispatch-route-v2','weights':[0.0]}), encoding='utf-8')",
        "rl_status = verify_ppo_checkpoint(tmp)",
        "tmp.unlink(missing_ok=True)",
        "print(json.dumps({'cvGroundTruthRejected': cv_rejected, 'tamperedPpoStatus': rl_status}))",
      ].join("\n"),
    ],
    { cwd: ROOT, encoding: "utf8", timeout: 20_000 },
  );
  assert.equal(pyCheck.status, 0, `Python negative probe failed cleanly: ${pyCheck.stderr}`);
  const pyResult = JSON.parse(pyCheck.stdout.trim());

  const { freezePursuitPolicy } = await import("../src/reinforcement/pursuit-ppo.js");
  const { createDistrictSpeedState, decideDistrictVisualSpeed } = await import(
    "../src/computer_vision/visual-speed-policy.js"
  );

  let jsPpoRejected = false;
  try {
    freezePursuitPolicy({ schema: 1, algorithm: "metro-dispatch-ppo-v2", observation: "dispatch-route-v2", weights: [NaN] });
  } catch {
    jsPpoRejected = true;
  }

  let jsCvRejected = false;
  try {
    decideDistrictVisualSpeed({
      visual: { source: "world-actors-cheat", available: true, status: "ready", streamId: "s1", frameId: 1, ageMs: 0, forecasts: [] },
      ego: { x: 0, z: 0, headingRad: 0, speedMps: 5, lengthM: 4.5, widthM: 1.8 },
      requestedSpeedMps: 8,
      nowS: 1,
      visionRequired: true,
      previousState: createDistrictSpeedState(),
    });
  } catch {
    jsCvRejected = true;
  }

  const faultDetected =
    pyResult.cvGroundTruthRejected === true &&
    pyResult.tamperedPpoStatus === "unapproved" &&
    jsPpoRejected === true &&
    jsCvRejected === true;

  const report = {
    mode: "negative-control",
    fault_detected: faultDetected,
    checks: {
      ...pyResult,
      jsPpoRejected,
      jsCvRejected,
    },
  };
  await writeFile(join(OUTPUT_DIR, "negative-control.json"), JSON.stringify(report, null, 2) + "\n", "utf8");
  console.log(JSON.stringify(report));
  process.exit(faultDetected ? 1 : 0);
}

async function verifyFilesystemAndSolidBoundaries() {
  const removedPaths = [
    ".venv",
    ".venv-learned",
    ".venv-rl",
    ".venv-trajectron",
    ".venv-perception-dml",
    ".venv-carla",
    "models",
    ".cache/segformer",
    ".cache/trajectron",
    "artifacts",
    "integrations",
    "runs",
    "legacy",
    "experiments",
    "frontend",
    "gta-live.html",
    "run_urban_chaos.py",
    "backend/carla",
    "backend/gta",
    "backend/core",
    "backend/learned",
    "backend/learning",
    "backend/rl",
    "backend/signals",
    "backend/nlp",
    "backend/threejs/detector.py",
    "backend/threejs/vision.py",
    "backend/threejs/vision_tracking.py",
    "backend/threejs/training.py",
  ];
  const lingering = removedPaths.filter((rel) => existsSync(join(ROOT, rel)));
  assert.deepEqual(lingering, [], `Unused/legacy paths must be removed: ${lingering.join(", ")}`);

  assert.equal(existsSync(join(ROOT, ".venv-perception", "Scripts", "python.exe")), true, "Active .venv-perception must remain");
  assert.equal(existsSync(join(ROOT, ".cache", "models", "cv", "yolox_tiny.onnx")), true, "Active YOLOX-Tiny ONNX must remain");
  assert.equal(existsSync(join(ROOT, "public", "threejs", "pako-chase-ppo.json")), true, "Active PPO checkpoint must remain");

  const backendEntries = (await readdir(join(ROOT, "backend")))
    .filter((name) => name !== "__pycache__")
    .sort();
  assert.deepEqual(
    backendEntries,
    ["__init__.py", "computer_vision", "reinforcement", "threejs"],
    `backend/ must contain only clean domain packages, got: ${backendEntries.join(", ")}`,
  );

  const cvFiles = (await readdir(join(ROOT, "backend", "computer_vision"))).filter((f) => f.endsWith(".py"));
  for (const file of cvFiles) {
    const text = await readFile(join(ROOT, "backend", "computer_vision", file), "utf8");
    assert.equal(/backend\.reinforcement|from \.\.reinforcement/.test(text), false, `CV module ${file} must not depend on RL`);
  }

  const rlFiles = (await readdir(join(ROOT, "backend", "reinforcement"))).filter((f) => f.endsWith(".py"));
  for (const file of rlFiles) {
    const text = await readFile(join(ROOT, "backend", "reinforcement", file), "utf8");
    assert.equal(/backend\.computer_vision|from \.\.computer_vision/.test(text), false, `RL module ${file} must not depend on CV`);
  }

  const jsCvFiles = (await readdir(join(ROOT, "src", "computer_vision"))).filter((f) => f.endsWith(".js"));
  for (const file of jsCvFiles) {
    const text = await readFile(join(ROOT, "src", "computer_vision", file), "utf8");
    assert.equal(/reinforcement\//.test(text), false, `src/computer_vision/${file} must not import reinforcement`);
    assert.equal(/world\.actors|world\.statics/.test(text), false, `src/computer_vision/${file} must not read ground-truth actors`);
  }

  const yoloxSha = sha256(await readFile(join(ROOT, ".cache", "models", "cv", "yolox_tiny.onnx")));
  assert.equal(yoloxSha, "427cc366d34e27ff7a03e2899b5e3671425c262ea2291f88bb942bc1cc70b0f7");

  const ppoSha = sha256(await readFile(join(ROOT, "public", "threejs", "pako-chase-ppo.json")));
  const allowlist = JSON.parse(await readFile(join(ROOT, "config", "pako-release-policies.json"), "utf8"));
  assert.equal(
    allowlist.verified.some((entry) => entry.sha256 === ppoSha),
    true,
    "Bundled PPO checkpoint must match release allowlist SHA-256",
  );

  return {
    backendEntries,
    cvModuleCount: cvFiles.length,
    rlModuleCount: rlFiles.length,
    yoloxSha256: yoloxSha,
    ppoSha256: ppoSha,
  };
}

async function runLiveAcceptance() {
  await mkdir(OUTPUT_DIR, { recursive: true });
  const structural = await verifyFilesystemAndSolidBoundaries();
  const port = await freePort();
  const baseUrl = `http://127.0.0.1:${port}`;
  const serverProc = spawn("python", ["-S", "-u", "-m", "backend.threejs.server", "--port", String(port)], {
    cwd: ROOT,
    stdio: ["ignore", "pipe", "pipe"],
  });
  // Drain server stdout/stderr pipes continuously so SimpleHTTPRequestHandler logging never blocks on a 64KB OS pipe!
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
        // retry until ready
      }
      await new Promise((r) => setTimeout(r, 150));
    }
    assert.equal(healthy, true, "Standalone Three.js server failed to start");

    const archRes = await fetch(`${baseUrl}/api/architecture`);
    assert.equal(archRes.status, 200, "GET /api/architecture must return 200");
    const architecture = await archRes.json();
    assert.equal(architecture.ok, true);
    assert.equal(architecture.computerVision.activeModel.id, "YOLOX-Tiny / COCO");
    assert.equal(architecture.reinforcementLearning.primaryModel.id, "metro-dispatch-ppo-v2");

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
      const page = await browser.newPage({ viewport: { width: 1366, height: 820 } });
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

      // Use Performance graphics preset in headless Chromium so 640x360 readback + YOLOX stays well inside 750ms
      await page.evaluate(() => {
        const preset = document.getElementById("graphicsPreset");
        if (preset) {
          preset.value = "performance";
          preset.dispatchEvent(new Event("change", { bubbles: true }));
        }
      });

      // Journey 1: Start Self Driving (which activates YOLOX-Tiny CV role automatically when installed) + open CV Vision Net
      await page.click("#selfDrivingBtn");
      await page.evaluate(() => window.sim.world.command({ type: "spawn-crowd-ahead", count: 20 }));
      await page.click("#neuralNetBtn");
      await page.waitForSelector("#neuralNetPanel:not([hidden])", { timeout: 5_000 });
      await page.click('[data-nn-tab="cv-vision"]');

      // Wait for real YOLOX-Tiny worker readiness and frame inference via natural real-time rAF clock
      let cvTelemetry = null;
      let lastCvSnapshot = null;
      const cvDeadline = Date.now() + 35_000;
      while (Date.now() < cvDeadline) {
        const stateSnapshot = await page.evaluate(async () => {
          for (let f = 0; f < 6; f++) {
            await new Promise(requestAnimationFrame);
          }
          const diag = window.sim.neuralNetworkDiagnostics?.() ?? null;
          return {
            panelText: document.getElementById("neuralNetPanel")?.textContent ?? "",
            visionStatus: window.sim.vision?.status?.status ?? null,
            visionError: window.sim.vision?.status?.error ?? null,
            visionStreamMatched:
              window.sim.vision?.status?.result?.streamId === window.sim.vision?.streamId &&
              Boolean(window.sim.vision?.streamId),
            visualAvailable: Boolean(window.sim.world?.visualState?.available),
            detections:
              window.sim.vision?.status?.result?.detections?.length ??
              window.sim.world?.visualState?.detections ??
              0,
            tracks: window.sim.world?.visualState?.tracks?.length ?? 0,
            diag,
          };
        });
        lastCvSnapshot = stateSnapshot;
        if (
          stateSnapshot.visionStatus === "ready" &&
          stateSnapshot.visionStreamMatched &&
          stateSnapshot.visualAvailable &&
          stateSnapshot.diag?.available === true &&
          stateSnapshot.detections > 0
        ) {
          cvTelemetry = stateSnapshot;
          break;
        }
        await page.waitForTimeout(60);
      }
      assert.ok(
        cvTelemetry,
        `Live YOLOX-Tiny CV Vision Net did not produce live frame results: ${JSON.stringify(lastCvSnapshot)}`,
      );
      const cvShot = join(OUTPUT_DIR, "01-live-cv-yolox-kalman-role.png");
      await page.screenshot({ path: cvShot });

      // Journey 2: Start live RL PPO Chase (Level 1) while CV detector stays active, and inspect RL PPO Network
      await page.click("#pakoBtn");
      await page.waitForSelector("#pursuitRunBtn", { state: "visible", timeout: 10_000 });
      await page.evaluate(() => {
        const lvl = document.getElementById("pursuitLevel");
        if (lvl) {
          lvl.value = "1";
          lvl.dispatchEvent(new Event("change", { bubbles: true }));
        }
      });
      await page.click("#pursuitRunBtn");
      await page.waitForFunction(() => window.sim.world?.pursuit?.phase === "running", null, { timeout: 10_000 });
      if (await page.evaluate(() => document.getElementById("neuralNetPanel")?.hidden)) {
        await page.click("#neuralNetBtn");
      }
      await page.click('[data-nn-tab="ppo"]');
      let rlSnapshot = null;
      const rlDeadline = Date.now() + 12_000;
      while (Date.now() < rlDeadline) {
        rlSnapshot = await page.evaluate(async () => {
          for (let i = 0; i < 6; i++) {
            await new Promise(requestAnimationFrame);
          }
          const diag = window.sim.neuralNetworkDiagnostics?.() ?? null;
          return {
            panelText: document.getElementById("neuralNetPanel")?.textContent ?? "",
            controlAuthority: diag?.controlAuthority ?? null,
            hiddenNeuronCount: diag?.hiddenNeuronCount ?? 0,
            decisions: window.sim.world?.pursuit?.frozenDriver?.decisions ?? 0,
            driverStatus: window.sim.world?.pursuit?.frozenDriver?.status ?? null,
            visionStatus: window.sim.vision?.status?.status ?? null,
            visionError: window.sim.vision?.status?.error ?? null,
            lastTransport: window.sim.vision?.transport?.slice?.(-2) ?? null,
            cvEnabledDuringChase: window.sim.vision?.status?.status === "ready",
            auditErrors: window.sim.audit().filter((entry) => !entry.startsWith("off-road:")),
          };
        });
        if (rlSnapshot.cvEnabledDuringChase && rlSnapshot.decisions > 0 && /14,116 params/i.test(rlSnapshot.panelText)) {
          break;
        }
        await page.waitForTimeout(60);
      }
      assert.match(rlSnapshot.panelText, /14,116 params/i, `Expected active 14,116-param PPO telemetry, got: ${rlSnapshot.panelText}`);
      assert.ok(
        ["active-control", "active-brake"].includes(rlSnapshot.controlAuthority),
        `Expected active RL/CV controlAuthority, got: ${rlSnapshot.controlAuthority}`,
      );
      assert.equal(rlSnapshot.hiddenNeuronCount, 24, "Expected 24 tanh hidden neurons in live PPO network");
      assert.ok(rlSnapshot.decisions > 0, "Expected RL PPO frozenDriver to execute live decisions");
      assert.equal(
        rlSnapshot.cvEnabledDuringChase,
        true,
        `Expected CV camera detector ready in Chase, got status=${rlSnapshot.visionStatus} err=${rlSnapshot.visionError} transport=${JSON.stringify(rlSnapshot.lastTransport)}`,
      );
      assert.deepEqual(rlSnapshot.auditErrors, [], `World audit errors: ${JSON.stringify(rlSnapshot.auditErrors)}`);

      const rlShot = join(OUTPUT_DIR, "02-live-rl-ppo-chase-and-cv-safety.png");
      await page.screenshot({ path: rlShot });

      assert.deepEqual(consoleErrors, [], `Unexpected browser console/page errors: ${consoleErrors.join(" | ")}`);

      const report = {
        ok: true,
        structural,
        architectureEndpoint: {
          cvModel: architecture.computerVision.activeModel.id,
          rlModel: architecture.reinforcementLearning.primaryModel.id,
        },
        liveComputerVision: cvTelemetry,
        liveReinforcementLearning: rlSnapshot,
        consoleErrorCount: consoleErrors.length,
        screenshots: ["01-live-cv-yolox-kalman-role.png", "02-live-rl-ppo-chase-and-cv-safety.png"],
      };
      await writeFile(join(OUTPUT_DIR, "rl-cv-clean-report.json"), JSON.stringify(report, null, 2) + "\n", "utf8");
      console.log(JSON.stringify(report));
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
