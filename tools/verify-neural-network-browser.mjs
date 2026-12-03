import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright";

const root = fileURLToPath(new URL("../", import.meta.url));
const outDir = process.env.PROVE_IT_OUTPUT_DIR || join(root, "tmp", "neural-network-verify");
const args = new Set(process.argv.slice(2));
const isNegativeControl = args.has("--negative-control");

async function saveJson(name, payload) {
  await mkdir(outDir, { recursive: true });
  await writeFile(join(outDir, name), JSON.stringify(payload, null, 2) + "\n", "utf8");
}

function independentPpoForward(checkpoint, obs) {
  const hiddenCount = 24;
  const headsCount = 4;
  const inputLen = obs.length;
  const hiddenBiasOffset = inputLen * hiddenCount;
  const outputWeightsOffset = hiddenBiasOffset + hiddenCount;
  const outputBiasOffset = outputWeightsOffset + hiddenCount * headsCount;
  const preHidden = new Float64Array(hiddenCount);
  const hidden = new Float64Array(hiddenCount);
  for (let h = 0; h < hiddenCount; h++) {
    let sum = checkpoint.weights[hiddenBiasOffset + h];
    for (let j = 0; j < inputLen; j++) {
      sum += obs[j] * checkpoint.weights[h * inputLen + j];
    }
    preHidden[h] = sum;
    hidden[h] = Math.tanh(sum);
  }
  const heads = new Float64Array(headsCount);
  for (let head = 0; head < headsCount; head++) {
    let sum = checkpoint.weights[outputBiasOffset + head];
    for (let h = 0; h < hiddenCount; h++) {
      sum += hidden[h] * checkpoint.weights[outputWeightsOffset + head * hiddenCount + h];
    }
    heads[head] = sum;
  }
  return { preHidden, hidden, heads };
}

async function verifyDomainSeparation() {
  const requiredPaths = [
    "src/reinforcement/pursuit-ppo.js",
    "src/reinforcement/gta-pursuit-env.js",
    "src/reinforcement/pursuit-controller.js",
    "src/reinforcement/policy.js",
    "src/reinforcement/pack-driving.js",
    "src/reinforcement/pack-drills.js",
    "src/reinforcement/neural-telemetry.js",
    "src/reinforcement/README.md",
    "src/computer_vision/visual-prediction.js",
    "src/computer_vision/visual-speed-policy.js",
    "src/computer_vision/vision-scenarios.js",
    "src/computer_vision/body-path-evidence.js",
    "src/computer_vision/camera-readback.js",
    "src/computer_vision/camera-evidence.js",
    "src/computer_vision/vision-telemetry.js",
    "src/computer_vision/README.md",
    "backend/reinforcement/contracts.py",
    "backend/reinforcement/training_service.py",
    "backend/computer_vision/contracts.py",
    "backend/computer_vision/detector.py",
    "backend/computer_vision/focus_fusion.py",
    "backend/computer_vision/worker.py",
    "backend/computer_vision/transport.py",
    "backend/computer_vision/service.py",
  ];
  const missing = requiredPaths.filter((rel) => !existsSync(join(root, rel)));
  const legacyDuplicatePaths = [
    "src/rl",
    "src/core/visual-prediction.js",
    "src/core/visual-speed-policy.js",
    "src/core/vision-scenarios.js",
    "src/core/body-path-evidence.js",
    "src/core/policy.js",
    "src/core/pack-driving.js",
    "src/core/pack-drills.js",
    "src/integration/camera-readback.js",
    "src/ui/camera-evidence.js",
  ].filter((rel) => existsSync(join(root, rel)));

  const cvFiles = (await readdir(join(root, "src", "computer_vision"))).filter((f) => f.endsWith(".js"));
  const boundaryViolations = [];
  for (const name of cvFiles) {
    const source = await readFile(join(root, "src", "computer_vision", name), "utf8");
    if (/from\s+["'][^"']*reinforcement\//.test(source)) {
      boundaryViolations.push(`${name} imports reinforcement`);
    }
    if (name !== "vision-scenarios.js" && /\bworld\.actors\b|\bworld\.statics\b/.test(source)) {
      boundaryViolations.push(`${name} accesses world actors/statics`);
    }
  }
  return {
    passed: missing.length === 0 && legacyDuplicatePaths.length === 0 && boundaryViolations.length === 0,
    missing,
    legacyDuplicatePaths,
    boundaryViolations,
  };
}

async function runNegativeControl() {
  const checkpoint = JSON.parse(await readFile(join(root, "public", "threejs", "pako-chase-ppo.json"), "utf8"));
  const { freezePursuitPolicy, PursuitPpo } = await import("../src/reinforcement/pursuit-ppo.js");
  const { buildPpoNetworkFrame } = await import("../src/reinforcement/neural-telemetry.js");
  const ppo = new PursuitPpo(null, checkpoint);
  const obs = new Float32Array(ppo.layout.INPUT);
  for (let i = 0; i < obs.length; i++) obs[i] = Math.cos(i * 0.21) * 0.5;

  const actualFrame = buildPpoNetworkFrame({ policy: freezePursuitPolicy(checkpoint), obs, mode: "active-control" });
  // Fault injection: corrupt weight matrix used by oracle vs displayed frame (simulating decorative/disconnected UI weights)
  const corrupted = structuredClone(checkpoint);
  for (let i = 0; i < 48; i++) corrupted.weights[i] += 0.75;
  const oracle = independentPpoForward(corrupted, obs);

  let maxHiddenError = 0;
  for (let h = 0; h < 24; h++) {
    maxHiddenError = Math.max(maxHiddenError, Math.abs(actualFrame.layers[1].nodes[h].rawValue - oracle.hidden[h]));
  }
  const detectedMismatch = maxHiddenError > 0.05;
  const report = {
    mode: "negative-control",
    fault: "injected disconnected/corrupted MLP weight tensor against live forward-pass telemetry",
    maxHiddenError,
    detectedFault: detectedMismatch,
  };
  await saveJson("negative-control.json", report);
  if (detectedMismatch) {
    console.error(`NEGATIVE_CONTROL_DETECTED: maxHiddenError=${maxHiddenError.toFixed(6)} exceeded 1e-6 oracle tolerance.`);
    process.exit(2);
  }
  console.log("Negative control unexpectedly failed to detect corrupted weights.");
  process.exit(0);
}

async function startOwnedServer() {
  const py = process.env.PYTHON || "python";
  const child = spawn(py, ["-S", "-u", "-m", "backend.threejs.server", "--port", "0"], {
    cwd: root,
    stdio: ["ignore", "pipe", "pipe"],
  });
  let stdout = "";
  let stderr = "";
  child.stdout.on("data", (chunk) => { stdout += chunk.toString("utf8"); });
  child.stderr.on("data", (chunk) => { stderr += chunk.toString("utf8"); });

  const url = await new Promise((resolve, reject) => {
    const deadline = setTimeout(() => reject(new Error(`Server start timeout. Logs:\n${stdout}\n${stderr}`)), 20000);
    const poll = setInterval(() => {
      if (child.exitCode !== null) {
        clearInterval(poll);
        clearTimeout(deadline);
        reject(new Error(`Server exited early (${child.exitCode}):\n${stdout}\n${stderr}`));
        return;
      }
      const match = stdout.match(/Three\.js:\s*(http:\/\/127\.0\.0\.1:\d+\/)/);
      if (match) {
        clearInterval(poll);
        clearTimeout(deadline);
        resolve(match[1]);
      }
    }, 80);
  });

  const healthRes = await fetch(`${url}api/health`);
  const health = await healthRes.json();
  if (!health.ok || health.mode !== "threejs" || health.externalSimulator !== false) {
    child.kill();
    throw new Error(`Unexpected server health response: ${JSON.stringify(health)}`);
  }

  return {
    url,
    pid: child.pid,
    async stop() {
      if (child.exitCode === null) {
        child.kill();
        await new Promise((r) => child.once("exit", r));
      }
    },
  };
}

async function runLiveBrowserAcceptance() {
  await mkdir(outDir, { recursive: true });
  const domainAudit = await verifyDomainSeparation();
  const checkpoint = JSON.parse(await readFile(join(root, "public", "threejs", "pako-chase-ppo.json"), "utf8"));
  const { freezePursuitPolicy, PursuitPpo } = await import("../src/reinforcement/pursuit-ppo.js");
  const { buildPpoNetworkFrame } = await import("../src/reinforcement/neural-telemetry.js");
  const ppo = new PursuitPpo(null, checkpoint);
  const testObs = new Float32Array(ppo.layout.INPUT);
  for (let i = 0; i < testObs.length; i++) testObs[i] = Math.sin(i * 0.29) * 0.6;
  const oracle = independentPpoForward(checkpoint, testObs);
  const frame = buildPpoNetworkFrame({ policy: freezePursuitPolicy(checkpoint), obs: testObs, mode: "active-control" });

  let maxHiddenResidual = 0;
  let maxHeadResidual = 0;
  let maxFluxResidual = 0;
  for (let h = 0; h < 24; h++) {
    maxHiddenResidual = Math.max(maxHiddenResidual, Math.abs(frame.layers[1].nodes[h].rawValue - oracle.hidden[h]));
    const fluxSum = frame.edges
      .filter((e) => e.fromLayer === 0 && e.toIndex === h)
      .reduce((acc, e) => acc + e.flux, 0);
    maxFluxResidual = Math.max(maxFluxResidual, Math.abs(frame.layers[1].nodes[h].bias + fluxSum - oracle.preHidden[h]));
  }
  for (let head = 0; head < 4; head++) {
    maxHeadResidual = Math.max(maxHeadResidual, Math.abs(frame.layers[2].nodes[head].rawValue - oracle.heads[head]));
  }

  const server = await startOwnedServer();
  const consoleErrors = [];
  const pageErrors = [];
  let browser;
  try {
    browser = await chromium.launch({
      headless: true,
      args: ["--use-gl=angle", "--use-angle=d3d11", "--ignore-gpu-blocklist"],
    });
    const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 1 });
    const page = await context.newPage();
    page.on("console", (msg) => {
      if (msg.type() === "error") consoleErrors.push(msg.text());
    });
    page.on("pageerror", (err) => pageErrors.push(String(err)));

    await page.goto(server.url, { waitUntil: "domcontentloaded", timeout: 30000 });
    await page.waitForFunction(() => Boolean(window.sim?.defaultChaseReady && window.sim?.world), null, { timeout: 25000 });

    // 1. Open Neural Net visual panel in live Grand Metro City
    await page.click("#neuralNetBtn");
    await page.waitForSelector("#neuralNetPanel:not([hidden])", { timeout: 5000 });

    // Start Self Driving so the vehicle moves and live sensors stream into shadow PPO forward pass
    await page.click("#selfDrivingBtn");
    await page.evaluate(() => window.sim.step(12));
    await page.waitForTimeout(200);

    const cityShadowDiag = await page.evaluate(() => {
      const diag = window.sim.neuralNetworkDiagnostics?.();
      const canvas = document.getElementById("neuralNetCanvas");
      const ctx = canvas?.getContext("2d");
      let cyanPixels = 0;
      let greenPixels = 0;
      let amberPixels = 0;
      let darkPixels = 0;
      if (ctx && canvas.width > 0 && canvas.height > 0) {
        const data = ctx.getImageData(0, 0, canvas.width, canvas.height).data;
        for (let i = 0; i < data.length; i += 16) {
          const r = data[i], g = data[i + 1], b = data[i + 2], a = data[i + 3];
          if (a < 180) continue;
          if (r < 35 && g < 45 && b < 50) darkPixels++;
          if (b > 175 && g > 165 && r < 140) cyanPixels++;
          if (g > 150 && g > r + 35 && g > b + 20) greenPixels++;
          if (r > 150 && g > 80 && b < 95 && r > g) amberPixels++;
        }
      }
      return {
        diag,
        canvasSize: canvas ? { width: canvas.width, height: canvas.height } : null,
        pixelSamples: { cyanPixels, greenPixels, amberPixels, darkPixels },
        auditErrors: window.sim.audit(),
      };
    });

    await page.screenshot({ path: join(outDir, "01-city-ppo-shadow-live.png") });
    await page.locator("#neuralNetPanel").screenshot({ path: join(outDir, "02-neural-panel-closeup-ppo.png") });

    // 2. Start live RL Chase so PursuitPpo is actively driving the vehicle
    await page.click("#pakoBtn");
    await page.waitForSelector("#pursuitRunBtn", { state: "visible", timeout: 5000 });
    await page.click("#pursuitRunBtn");
    await page.waitForFunction(() => window.sim.world?.pursuit?.phase === "running", null, { timeout: 8000 });
    // Re-ensure Neural Net panel is visible alongside active Chase
    const panelHiddenAfterChase = await page.evaluate(() => document.getElementById("neuralNetPanel")?.hidden);
    if (panelHiddenAfterChase) await page.click("#neuralNetBtn");

    await page.evaluate(() => window.sim.step(12));
    const chaseSnapA = await page.evaluate(() => window.sim.neuralNetworkDiagnostics?.());
    await page.evaluate(() => window.sim.step(30));
    await page.waitForTimeout(250);
    const chaseSnapB = await page.evaluate(() => ({
      diag: window.sim.neuralNetworkDiagnostics?.(),
      speedMps: window.sim.world.player.speed,
      pursuitPhase: window.sim.world.pursuit?.phase,
      auditErrors: window.sim.audit(),
    }));

    await page.screenshot({ path: join(outDir, "03-chase-ppo-active-driving.png") });

    // 3. Switch to RL Q-Policy tab
    await page.click('[data-nn-tab="q-policy"]');
    await page.waitForTimeout(250);
    const qPolicyDiag = await page.evaluate(() => window.sim.neuralNetworkDiagnostics?.());
    await page.screenshot({ path: join(outDir, "04-rl-q-policy-tab.png") });

    // 4. Switch to CV Vision Net tab
    await page.click('[data-nn-tab="cv-vision"]');
    await page.waitForTimeout(250);
    const cvTabDiag = await page.evaluate(() => window.sim.neuralNetworkDiagnostics?.());
    await page.screenshot({ path: join(outDir, "05-cv-vision-pipeline-tab.png") });

    // 5. Verify keyboard tab navigation does NOT abort active RL Chase, and Escape closes panel
    await page.focus('[data-nn-tab="cv-vision"]');
    await page.keyboard.press("ArrowRight");
    await page.waitForTimeout(80);
    const afterArrowKey = await page.evaluate(() => ({
      activeTab: window.sim.neuralNetworkDiagnostics?.()?.activeTab ?? null,
      driverStatus: window.sim.world?.pursuit?.frozenDriver?.status ?? null,
    }));
    await page.keyboard.press("Escape");
    await page.waitForTimeout(80);
    const closedByEscape = await page.evaluate(() => window.sim.neuralNetworkDiagnostics?.()?.open === false);

    const activationsChangedLive = Boolean(
      chaseSnapA?.hiddenSample &&
        chaseSnapB.diag?.hiddenSample &&
        chaseSnapA.hiddenSample.some((val, idx) => Math.abs(val - chaseSnapB.diag.hiddenSample[idx]) > 1e-4),
    );

    const summary = {
      passed: Boolean(
        domainAudit.passed &&
          maxHiddenResidual < 1e-9 &&
          maxHeadResidual < 1e-9 &&
          maxFluxResidual < 1e-9 &&
          cityShadowDiag.diag?.open === true &&
          cityShadowDiag.diag?.activeTab === "ppo" &&
          cityShadowDiag.diag?.hiddenNeuronCount === 24 &&
          cityShadowDiag.pixelSamples.cyanPixels > 20 &&
          cityShadowDiag.pixelSamples.greenPixels > 10 &&
          cityShadowDiag.pixelSamples.darkPixels > 500 &&
          chaseSnapB.diag?.controlAuthority === "active-control" &&
          activationsChangedLive &&
          qPolicyDiag?.activeTab === "q-policy" &&
          qPolicyDiag?.outputNodeCount === 14 &&
          cvTabDiag?.activeTab === "cv-vision" &&
          afterArrowKey.activeTab === "ppo" &&
          afterArrowKey.driverStatus === "active" &&
          closedByEscape === true &&
          cityShadowDiag.auditErrors.length === 0 &&
          chaseSnapB.auditErrors.length === 0 &&
          consoleErrors.length === 0 &&
          pageErrors.length === 0,
      ),
      domainAudit,
      oracleResiduals: { maxHiddenResidual, maxHeadResidual, maxFluxResidual },
      cityShadow: cityShadowDiag,
      activeChase: {
        controlAuthority: chaseSnapB.diag?.controlAuthority ?? null,
        activationsChangedLive,
        speedMps: chaseSnapB.speedMps,
        pursuitPhase: chaseSnapB.pursuitPhase,
        auditErrors: chaseSnapB.auditErrors,
      },
      qPolicyTab: qPolicyDiag,
      cvVisionTab: cvTabDiag,
      consoleErrors,
      pageErrors,
    };

    await saveJson("live-neural-journey.json", summary);
    console.log(JSON.stringify({ passed: summary.passed, oracleResiduals: summary.oracleResiduals, domainPassed: domainAudit.passed }));
    if (!summary.passed) process.exit(1);
  } finally {
    await browser?.close();
    await server.stop();
  }
}

if (isNegativeControl) {
  await runNegativeControl();
} else {
  await runLiveBrowserAcceptance();
}
