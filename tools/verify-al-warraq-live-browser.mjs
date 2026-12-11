import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, readdirSync, statSync, writeFileSync } from "node:fs";
import net from "node:net";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright";

const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(__dirname, "..");
const OUTPUT_DIR = process.env.PROVE_IT_OUTPUT_DIR
  ? resolve(process.env.PROVE_IT_OUTPUT_DIR)
  : resolve(ROOT, ".runtime-proof", "emergency-decision-intelligence-v1-170202e6", "live-browser");
const VIDEO_TMP_DIR = join(OUTPUT_DIR, "_video_tmp");

mkdirSync(OUTPUT_DIR, { recursive: true });
mkdirSync(VIDEO_TMP_DIR, { recursive: true });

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

async function waitForServer(url, timeoutMs = 20000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const r = await fetch(`${url}/api/health`);
      if (r.ok) return true;
    } catch {
      // retry
    }
    await new Promise((r) => setTimeout(r, 250));
  }
  throw new Error(`Timed out waiting for Three.js server at ${url}`);
}

const port = await getFreePort();
const baseUrl = `http://127.0.0.1:${port}`;
const pyExe = existsSync(resolve(ROOT, ".venv-perception/Scripts/python.exe"))
  ? resolve(ROOT, ".venv-perception/Scripts/python.exe")
  : "python";

const serverProc = spawn(
  pyExe,
  ["-m", "backend.threejs.server", "--host", "127.0.0.1", "--port", String(port)],
  { cwd: ROOT, stdio: ["ignore", "pipe", "pipe"] },
);

let browser = null;
try {
  await waitForServer(baseUrl);

  browser = await chromium.launch({
    headless: true,
    args: ["--use-gl=angle", "--enable-webgl", "--ignore-gpu-blocklist"],
  });
  const context = await browser.newContext({
    viewport: { width: 1440, height: 860 },
    recordVideo: { dir: VIDEO_TMP_DIR, size: { width: 1280, height: 720 } },
  });
  const page = await context.newPage();
  const consoleErrors = [];
  page.on("pageerror", (err) => consoleErrors.push(String(err?.message ?? err)));

  await page.goto(baseUrl, { waitUntil: "domcontentloaded" });
  await page.waitForFunction(
    () => Boolean(window.sim?.emergencyIntelligence && window.sim?.emergencyModelsReady),
    { timeout: 60000 },
  );

  // 1. Open Chase -> verify all 6 original AI Survive scenarios + Al-Warraq exist in the dropdown
  await page.click("#pakoBtn");
  await page.waitForSelector("#pursuitSurviveScenario", { state: "visible", timeout: 10000 });

  const scenarioOptions = await page.$$eval("#pursuitSurviveScenario option", (opts) =>
    opts.map((o) => ({ value: o.value, text: o.textContent.trim() })),
  );
  const originalSix = [
    "pincer-crossfire",
    "rolling-box-trap",
    "cul-de-sac-trap",
    "crosswalk-split-hazard",
    "alley-chicane-ambush",
    "relentless-gauntlet",
  ];
  const existingSurviveScenariosCount = originalSix.filter((id) =>
    scenarioOptions.some((o) => o.value === id),
  ).length;
  assert.equal(existingSurviveScenariosCount, 6, "All 6 original AI Survive scenarios must remain present");
  assert.ok(
    scenarioOptions.some((o) => o.value === "al-warraq-prevent-chain-reaction"),
    "Al-Warraq scenario must appear in AI Survive dropdown",
  );

  await page.selectOption("#pursuitSurviveScenario", "al-warraq-prevent-chain-reaction");
  await page.screenshot({ path: join(OUTPUT_DIR, "01-ai-survive-al-warraq-menu.png") });

  // 2. First verify clicking the real `#pursuitSurviveBtn` UI button launches Al-Warraq in manual human mode,
  // then reset to a fixed canonical seed ("warraq-browser-demo-01") so baseline replay is 100% deterministic.
  await page.click("#pursuitSurviveBtn");
  await page.waitForSelector("#emergencyHudBar", { state: "visible", timeout: 8000 });
  const uiButtonLaunchDiag = await page.evaluate(() => window.sim.emergencyIntelligence.diagnostics());
  assert.ok(uiButtonLaunchDiag?.active, "Clicking #pursuitSurviveBtn must activate live emergency scenario");

  // Stage canonical deterministic seed and immediately pause RAF before tick 1 to verify genuine initial manual authority
  const entryDiag = await page.evaluate(() => {
    window.sim.emergencyIntelligence.startScenario({
      scenarioId: "al-warraq-prevent-chain-reaction",
      seed: "warraq-browser-demo-01",
      systemId: "selected-multistep-decision-model",
    });
    return window.sim.emergencyIntelligence.diagnostics();
  });
  const manualEntryVerified = Boolean(
    uiButtonLaunchDiag?.active &&
    entryDiag?.active &&
    entryDiag?.fsmState === "MANUAL_DRIVING" &&
    (entryDiag?.authority ?? 0) === 0 &&
    entryDiag?.takeover === false,
  );
  await page.screenshot({ path: join(OUTPUT_DIR, "02-al-warraq-manual-entry.png") });

  // 3. Advance live simulation into developing emergency -> observe autonomous takeover & 3D trajectory ribbons
  await page.waitForTimeout(900);
  await page.evaluate(() => window.sim.emergencyIntelligence.stepTicks(90));
  await page.waitForTimeout(350);
  await page.screenshot({ path: join(OUTPUT_DIR, "03-al-warraq-autonomous-intervention.png") });

  // Complete scenario horizon (`done: true`) without stepping past `sim.done` into post-episode frozen actors
  await page.evaluate(() => {
    for (let i = 0; i < 680; i++) {
      if (window.sim.emergencyIntelligence.diagnostics()?.outcome?.done) break;
      window.sim.emergencyIntelligence.stepTicks(1);
    }
  });
  await page.waitForTimeout(300);
  const recoveredDiag = await page.evaluate(() => window.sim.emergencyIntelligence.diagnostics());
  const stTicks = recoveredDiag?.fsmSummary?.stateTicks ?? {};
  const visitedHandoverOrManualAfterIntervention = Boolean(
    (stTicks.AUTONOMOUS_INTERVENTION ?? 0) > 0 &&
    ((stTicks.STABILIZATION ?? 0) > 0 || (stTicks.SAFE_HANDOVER ?? 0) > 0),
  );
  const interventionPreventedCollision = Boolean(
    recoveredDiag?.outcome?.done === true &&
    recoveredDiag?.outcome?.collisionFree === true &&
    recoveredDiag?.outcome?.safeRecovery === true &&
    recoveredDiag?.outcome?.tankerDestabilized === false &&
    visitedHandoverOrManualAfterIntervention &&
    recoveredDiag?.traceFrameCount > 20,
  );

  // 4. Open Decision Lab via #emergencyTraceBtn and scrub frame-by-frame
  await page.click("#emergencyTraceBtn");
  await page.waitForSelector("#emergencyTraceSection", { state: "visible", timeout: 8000 });
  const midFrameIdx = Math.max(2, Math.floor((recoveredDiag?.traceFrameCount ?? 20) * 0.45));
  const scrubbedFrame = await page.evaluate(
    (idx) => window.sim.emergencyIntelligence.scrubTraceFrame(idx),
    midFrameIdx,
  );
  await page.waitForTimeout(250);
  const candidateRowsCount = await page.$$eval("#emgCandidateTraceList .decision-candidate-row", (els) => els.length);
  const frameLabelText = await page.textContent("#emgFrameLabel");
  const frameTraceScrubVerified = Boolean(
    scrubbedFrame &&
    candidateRowsCount >= 10 &&
    frameLabelText &&
    !frameLabelText.startsWith("Live"),
  );
  await page.screenshot({ path: join(OUTPUT_DIR, "04-decision-trace-frame-scrubber.png") });

  // Also verify Neural Net Emergency GRU tab renders cleanly
  await page.click("#neuralNetBtn");
  await page.waitForTimeout(200);
  await page.evaluate(() => {
    const tabs = [...document.querySelectorAll("#neuralNetPanel button")];
    const gruBtn = tabs.find((b) => b.textContent?.includes("Emergency"));
    gruBtn?.click();
  });
  await page.waitForTimeout(200);
  const nnDiag = await page.evaluate(() => window.sim.neuralNetworkDiagnostics());
  assert.equal(nnDiag?.activeTab, "emergency-gru", "Emergency GRU neural net tab must be active");
  assert.ok((nnDiag?.edgeCount ?? 0) > 0, "Emergency GRU neural net view must render non-empty real weighted edges");
  await page.click("#neuralNetBtn"); // close neural net panel

  // 5. Replay the exact same initial situation using No-Intervention baseline via UI select through full horizon
  await page.selectOption("#emergencyBaselineSelect", "no-intervention");
  await page.waitForTimeout(400);
  await page.evaluate(() => {
    for (let i = 0; i < 680; i++) {
      if (window.sim.emergencyIntelligence.diagnostics()?.outcome?.done) break;
      window.sim.emergencyIntelligence.stepTicks(1);
    }
  });
  await page.waitForTimeout(300);
  const noIntDiag = await page.evaluate(() => window.sim.emergencyIntelligence.diagnostics());
  const baselineReplayVerified = Boolean(
    noIntDiag?.systemId === "no-intervention" &&
    noIntDiag?.seed === "warraq-browser-demo-01" &&
    noIntDiag?.outcome?.done === true &&
    noIntDiag?.outcome?.collisionFree === false &&
    Array.isArray(noIntDiag?.replayHistory) &&
    noIntDiag.replayHistory.length >= 1,
  );
  await page.screenshot({ path: join(OUTPUT_DIR, "05-baseline-replay-no-intervention.png") });

  // 6. Verify default Metro manual protection (including across Metro reset) + deterministic multi-seed random scenarios across King Long Microbus & SUV in live browser
  const defaultMetroProfile = await page.evaluate(() => {
    const beforeReset = window.sim.emergencyIntelligence.defaultMetroProfile();
    const afterReset = window.sim.emergencyIntelligence.resetMetro();
    return beforeReset === afterReset ? afterReset : null;
  });
  const multiSeedBrowserRuns = await page.evaluate(() => {
    const cases = [
      { scenarioId: "unexpected-stopped-queue", seed: "browser-rand-kl-queue-1", model: "king-long-microbus", expectedLen: 4.84 },
      { scenarioId: "front-and-rear-squeeze", seed: "browser-rand-kl-squeeze-1", model: "king-long-microbus", expectedLen: 4.84 },
      { scenarioId: "sudden-ghorz-cut-in", seed: "browser-rand-suv-ghorz-1", model: "jetour-t2", expectedLen: 4.2 },
      { scenarioId: "al-warraq-multi-threat", seed: "browser-rand-suv-warraq-b-1", model: "jetour-t2", expectedLen: 4.2 },
    ];
    const results = [];
    for (const c of cases) {
      window.sim.emergencyIntelligence.resetMetro();
      const sw = window.sim.emergencyIntelligence.setVehicleModel(c.model);
      window.sim.emergencyIntelligence.startScenario({
        scenarioId: c.scenarioId,
        seed: c.seed,
        systemId: "selected-multistep-decision-model",
        paused: true,
      });
      for (let i = 0; i < 660; i++) {
        if (window.sim.emergencyIntelligence.diagnostics()?.outcome?.done) break;
        window.sim.emergencyIntelligence.stepTicks(1);
      }
      const d = window.sim.emergencyIntelligence.diagnostics();
      results.push({
        scenarioId: c.scenarioId,
        seed: c.seed,
        switchOk: Boolean(sw?.ok),
        vehicle: sw?.vehicleModel ?? null,
        lengthM: sw?.lengthM ?? 0,
        expectedModel: c.model,
        expectedLen: c.expectedLen,
        done: Boolean(d?.outcome?.done),
        egoCollisionFree: Boolean(d?.outcome?.egoCollisionFree),
        collisionFree: Boolean(d?.outcome?.collisionFree),
      });
    }
    return results;
  });
  await page.waitForTimeout(200);
  await page.screenshot({ path: join(OUTPUT_DIR, "06-multi-seed-random-survival.png") });
  const multiSeedRandomBrowserPass = Boolean(
    defaultMetroProfile === "emergency-decision-intelligence-v1" &&
    multiSeedBrowserRuns.length === 4 &&
    multiSeedBrowserRuns.filter((r) => r.vehicle === "king-long-microbus" && Math.abs(r.lengthM - 4.84) < 0.05).length === 2 &&
    multiSeedBrowserRuns.filter((r) => r.vehicle === "jetour-t2" && Math.abs(r.lengthM - 4.2) < 0.05).length === 2 &&
    multiSeedBrowserRuns.every((r) => r.switchOk && r.vehicle === r.expectedModel && r.done && r.egoCollisionFree && r.collisionFree),
  );

  const videoObj = page.video();
  await context.close();
  if (videoObj) {
    const rawVideoPath = await videoObj.path();
    if (rawVideoPath && existsSync(rawVideoPath)) {
      copyFileSync(rawVideoPath, join(OUTPUT_DIR, "al-warraq-live-gameplay.webm"));
    }
  } else {
    const vids = readdirSync(VIDEO_TMP_DIR).filter((f) => f.endsWith(".webm"));
    if (vids.length) {
      copyFileSync(join(VIDEO_TMP_DIR, vids[0]), join(OUTPUT_DIR, "al-warraq-live-gameplay.webm"));
    }
  }

  const videoSize = existsSync(join(OUTPUT_DIR, "al-warraq-live-gameplay.webm"))
    ? statSync(join(OUTPUT_DIR, "al-warraq-live-gameplay.webm")).size
    : 0;

  const report = {
    outcome:
      manualEntryVerified &&
      interventionPreventedCollision &&
      frameTraceScrubVerified &&
      baselineReplayVerified &&
      multiSeedRandomBrowserPass &&
      existingSurviveScenariosCount >= 6 &&
      consoleErrors.length === 0 &&
      videoSize > 15000
        ? "LIVE_AL_WARRAQ_DEMO_VERIFIED"
        : "LIVE_AL_WARRAQ_DEMO_FAILED",
    at: new Date().toISOString(),
    defaultMetroProfile,
    manualEntryVerified,
    interventionPreventedCollision,
    frameTraceScrubVerified,
    baselineReplayVerified,
    multiSeedRandomBrowserPass,
    multiSeedBrowserRuns,
    existingSurviveScenariosCount,
    candidateRowsCount,
    frameLabelText,
    neuralNetTabChecked: nnDiag?.activeTab ?? null,
    neuralNetEdgeCount: nnDiag?.edgeCount ?? 0,
    selectedOutcome: recoveredDiag?.outcome ?? null,
    noInterventionReplayOutcome: noIntDiag?.outcome ?? null,
    videoBytes: videoSize,
    consoleErrors,
  };

  writeFileSync(join(OUTPUT_DIR, "live-al-warraq-demo.json"), JSON.stringify(report, null, 2) + "\n");
  console.log(JSON.stringify(report, null, 2));
  if (report.outcome !== "LIVE_AL_WARRAQ_DEMO_VERIFIED") {
    process.exitCode = 1;
  }
} finally {
  if (browser) await browser.close().catch(() => {});
  serverProc.kill();
}
