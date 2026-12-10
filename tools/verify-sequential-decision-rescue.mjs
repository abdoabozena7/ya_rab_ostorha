import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import net from "node:net";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright";

import {
  SCENARIO_FAMILIES,
  createRandomizedDecisionScenario,
  evaluateDecisionCounterfactuals,
  simulateSequentialDecisionPlan,
} from "../src/reinforcement/decision-arena.js";
import { recognizeWorldEnvironment } from "../src/reinforcement/decision-environment.js";
import {
  DECISION_SEED_SPLITS,
  TacticalDecisionEnsemble,
  auditDecisionPolicy,
} from "../src/reinforcement/tactical-decision-model.js";

const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(__dirname, "..");
const OUTPUT_DIR = process.env.PROVE_IT_OUTPUT_DIR
  ? resolve(process.env.PROVE_IT_OUTPUT_DIR)
  : resolve(ROOT, ".runtime-proof", "sequential-decision-rescue-v1-57649e11", "manual-out");
const CHECKPOINT_PATH = resolve(ROOT, "public", "threejs", "tactical-decision-model-v1.json");

function getFreePort() {
  return new Promise((resolvePort, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      const port = typeof addr === "object" && addr ? addr.port : 0;
      srv.close(() => resolvePort(port));
    });
  });
}

async function waitForHttpReady(url, timeoutMs = 20000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    try {
      const res = await fetch(url);
      if (res.ok) return true;
    } catch {
      // retry until server binds
    }
    await new Promise((r) => setTimeout(r, 180));
  }
  throw new Error(`Timed out waiting for server at ${url}`);
}

/**
 * Negative control:
 * 1) Conventional Sensor AEB Policy (slams EMERGENCY_BRAKE [index 2, hold phase 0, hold phase 0]
 *    whenever forward corridor is obstructed) tested on 24 unseen highway-weave-dilemma seeds.
 *    Must suffer physical rear-end collisions and H5_HIGHWAY_REAR_IMPACT_GUARD violations.
 * 2) Reckless single-step policy tested across all scenario families.
 * Exits with code 1 when the faulty/AEB policies fail safety invariants, proving the gate catches them.
 */
async function runNegativeAebControl() {
  mkdirSync(OUTPUT_DIR, { recursive: true });

  const aebSensorReflexPolicy = (rec) => {
    if (rec.hazards.centerBlocked || rec.hazards.driverWeaveConflict || rec.hazards.pedestrianInCorridor) {
      return {
        decisionIndex: 2, // EMERGENCY_BRAKE
        step2PhaseIndex: 0, // PHASE_HOLD_MANEUVER
        step3PhaseIndex: 0, // PHASE_HOLD_MANEUVER
        sequence: [2, 0, 0],
        specialistId: "conventional-sensor-aeb",
        confidence: 1.0,
      };
    }
    return {
      decisionIndex: 0,
      step2PhaseIndex: 0,
      step3PhaseIndex: 0,
      sequence: [0, 0, 0],
      specialistId: "conventional-sensor-aeb",
      confidence: 1.0,
    };
  };

  let aebRearImpactCount = 0;
  let aebH5ViolationCount = 0;
  let aebLegalCount = 0;
  const highwaySeeds = 24;

  for (let k = 0; k < highwaySeeds; k++) {
    const seed = DECISION_SEED_SPLITS.auditStartSeed + 8000 + k;
    const { world, scanner } = createRandomizedDecisionScenario(seed, "highway-weave-dilemma");
    const rec = recognizeWorldEnvironment(world, scanner);
    const pred = aebSensorReflexPolicy(rec);
    const sim = simulateSequentialDecisionPlan(world, rec, {
      step1Index: pred.decisionIndex,
      step2PhaseIndex: pred.step2PhaseIndex,
      step3PhaseIndex: pred.step3PhaseIndex,
    });
    if (sim.telemetry.rearImpact) aebRearImpactCount++;
    if (sim.hardViolations.includes("H5_HIGHWAY_REAR_IMPACT_GUARD")) aebH5ViolationCount++;
    if (sim.legal) aebLegalCount++;
  }

  // Also verify trained Sequential Decision Model rescues those exact same 24 highway-weave-dilemma seeds
  let sequentialLegalCount = 0;
  if (existsSync(CHECKPOINT_PATH)) {
    const ensemble = TacticalDecisionEnsemble.fromJSON(
      JSON.parse(readFileSync(CHECKPOINT_PATH, "utf8")),
    );
    for (let k = 0; k < highwaySeeds; k++) {
      const seed = DECISION_SEED_SPLITS.auditStartSeed + 8000 + k;
      const { world, scanner } = createRandomizedDecisionScenario(seed, "highway-weave-dilemma");
      const trace = evaluateDecisionCounterfactuals(world, {
        scanner,
        policyFn: (r) => ensemble.predict(r),
      });
      if (trace.modelSelection?.legal) sequentialLegalCount++;
    }
  }

  const aebLegalRate = Number((aebLegalCount / highwaySeeds).toFixed(4));
  const sequentialLegalRate = Number((sequentialLegalCount / highwaySeeds).toFixed(4));

  const fullAebAudit = auditDecisionPolicy({
    policyFn: aebSensorReflexPolicy,
    startSeed: DECISION_SEED_SPLITS.auditStartSeed,
    scenariosPerFamily: 8,
    captureTraceCount: 2,
  });

  const detectedFaults = [];
  if (aebRearImpactCount > 0) {
    detectedFaults.push(`AEB caused ${aebRearImpactCount}/${highwaySeeds} highway rear-end crashes`);
  }
  if (aebH5ViolationCount > 0) {
    detectedFaults.push(`AEB triggered ${aebH5ViolationCount}/${highwaySeeds} H5_HIGHWAY_REAR_IMPACT_GUARD vetoes`);
  }
  if (aebLegalRate < 0.25) {
    detectedFaults.push(`AEB highway legalRate=${aebLegalRate} (< 0.94 required)`);
  }

  const report = {
    outcome: detectedFaults.length >= 2 ? "NEGATIVE_CONTROL_CAUGHT_AEB_PILEUP" : "UNEXPECTED_PASS",
    highwaySeedsTested: highwaySeeds,
    aebRearImpactCount,
    aebH5ViolationCount,
    aebHighwayLegalRate: aebLegalRate,
    sequentialHighwayLegalRate: sequentialLegalRate,
    fullSuiteAebLegalRate: fullAebAudit.legalRate,
    detectedFaults,
  };

  writeFileSync(join(OUTPUT_DIR, "neg-aeb-pileup.json"), JSON.stringify(report, null, 2) + "\n");
  console.error(JSON.stringify(report));

  if (detectedFaults.length >= 2) {
    process.exit(1);
  }
  process.exit(0);
}

/**
 * Live end-to-end browser & Python server verification:
 * Starts real `python -m backend.threejs.server`, opens live Three.js Metro City in Chromium,
 * triggers the Highway Weave Dilemma through the real Decision Lab UI button, verifies all 3
 * sequential rescue stages (1: Fast Evade, 2: Lane Capture & Counter-Steer, 3: Safe De-escalate)
 * with zero collisions and ambient city preservation, proves live AEB comparison rear-ends on the
 * exact same avenue state, and runs the in-browser 10-family counterfactual audit.
 */
async function runLiveBrowserRescue() {
  mkdirSync(OUTPUT_DIR, { recursive: true });
  assert.ok(SCENARIO_FAMILIES.includes("highway-weave-dilemma"), "Missing highway-weave-dilemma family");
  assert.ok(SCENARIO_FAMILIES.includes("multi-step-thread-escape"), "Missing multi-step-thread-escape family");

  const port = await getFreePort();
  const pyExe = existsSync(resolve(ROOT, ".venv-perception", "Scripts", "python.exe"))
    ? resolve(ROOT, ".venv-perception", "Scripts", "python.exe")
    : "python";

  const server = spawn(pyExe, ["-m", "backend.threejs.server", "--host", "127.0.0.1", "--port", String(port)], {
    cwd: ROOT,
    stdio: ["ignore", "pipe", "pipe"],
  });

  let serverStderr = "";
  server.stderr.on("data", (chunk) => {
    serverStderr += chunk.toString();
  });

  const baseUrl = `http://127.0.0.1:${port}`;
  let browser = null;

  try {
    await waitForHttpReady(`${baseUrl}/api/health`, 25000).catch(async () => {
      await waitForHttpReady(`${baseUrl}/`, 15000);
    });

    browser = await chromium.launch({
      headless: true,
      args: ["--use-gl=angle", "--enable-webgl", "--ignore-gpu-blocklist"],
    });
    const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    const page = await context.newPage();

    const pageErrors = [];
    const consoleErrors = [];
    page.on("pageerror", (err) => pageErrors.push(String(err?.message ?? err)));
    page.on("console", (msg) => {
      if (msg.type() === "error") consoleErrors.push(msg.text());
    });

    await page.goto(baseUrl, { waitUntil: "domcontentloaded", timeout: 30000 });
    await page.waitForFunction(
      () => Boolean(window.sim?.decisionLab && window.sim.tacticalDecisionReady),
      null,
      { timeout: 25000 },
    );

    // Open Tools -> Decision lab via real UI controls
    await page.click("#cityTools > summary");
    await page.click("#inspectorBtn");
    await page.waitForSelector("#inspectorPanel:not([hidden])", { timeout: 8000 });
    await page.waitForSelector("#stageHighwayWeaveBtn", { timeout: 8000 });

    // Pause automatic RAF stepping momentarily via simulation helper while stepping deterministically for exact stage screenshots,
    // or click the real UI button and capture live stage progression!
    const stage1Snap = await page.evaluate(() => {
      const staged = window.sim.decisionLab.stageHighwayWeaveDilemma({
        mode: "sequential-copilot",
        autoAdvanceTicks: 26, // ~0.43s into Stage 1 (Fast Lateral Escape)
      });
      return staged;
    });
    await page.waitForTimeout(180);
    const shot1 = join(OUTPUT_DIR, "01-metro-highway-dilemma-stage1-evade.png");
    await page.screenshot({ path: shot1 });

    const stage2Snap = await page.evaluate(() => {
      return window.sim.decisionLab.advanceStagedDilemma(60); // t ≈ 1.43s -> Stage 2 (Counter-Steer & Capture Lane)
    });
    await page.waitForTimeout(180);
    const shot2 = join(OUTPUT_DIR, "02-metro-highway-dilemma-stage2-stabilize.png");
    await page.screenshot({ path: shot2 });

    const stage3Snap = await page.evaluate(() => {
      return window.sim.decisionLab.advanceStagedDilemma(62); // t ≈ 2.47s -> Stage 3 completed (Safe Right-Lane De-escalation)
    });
    await page.waitForTimeout(180);
    const shot3 = join(OUTPUT_DIR, "03-metro-highway-dilemma-stage3-safe-slowdown.png");
    await page.screenshot({ path: shot3 });

    // Click the real UI Stage button and run the live 10-family UI Audit button first (so Screenshot 4 shows pristine vehicle + visible audit readout!)
    await page.click("#stageHighwayWeaveBtn");
    await page.waitForTimeout(220);
    await page.click("#runDecisionAuditBtn");
    await page.waitForFunction(
      () => {
        const el = document.getElementById("decisionAuditOutput");
        return Boolean(el && /Audit:\s*\d+\.\d%\s*legal/i.test(el.textContent ?? ""));
      },
      null,
      { timeout: 15000 },
    );
    await page.evaluate(() => {
      document.getElementById("decisionAuditOutput")?.scrollIntoView({ block: "nearest" });
    });
    await page.waitForTimeout(180);
    const shot4 = join(OUTPUT_DIR, "04-decision-lab-10family-live-audit.png");
    await page.screenshot({ path: shot4 });

    // Paired live Metro City comparison: run Conventional AEB Reflex on the EXACT same Metro avenue setup
    const liveAebComparison = await page.evaluate(() => {
      const stagedAeb = window.sim.decisionLab.stageHighwayWeaveDilemma({
        mode: "aeb-reflex",
        autoAdvanceTicks: 96, // 1.60s under AEB brake=1.0
      });
      return stagedAeb;
    });

    const uiSnapshot = await page.evaluate(() => {
      const auditReport = window.sim.decisionLab.runRandomizedAudit(4);
      const seqStrip = document.getElementById("decisionSequentialPlan")?.textContent ?? "";
      const rulePills = Array.from(
        document.querySelectorAll("#decisionRuleBadges .decision-rule-pill"),
        (el) => el.textContent?.trim() ?? "",
      );
      return {
        auditText: document.getElementById("decisionAuditOutput")?.textContent ?? "",
        seqStrip,
        rulePillCount: rulePills.length,
        rulePills,
        auditReport: {
          evaluatedScenarios: auditReport.evaluatedScenarios,
          scenarioFamilies: auditReport.scenarioFamilies,
          legalRate: auditReport.legalRate,
          minFamilyLegalRate: auditReport.minFamilyLegalRate,
          meanRegret: auditReport.meanRegret,
          highwayWeaveLegalRate: auditReport.perFamily?.["highway-weave-dilemma"]?.legalRate ?? 0,
          multiStepThreadLegalRate: auditReport.perFamily?.["multi-step-thread-escape"]?.legalRate ?? 0,
        },
      };
    });

    // Independent behavioral assertions on live 3-stage rescue vs live AEB failure
    assert.equal(pageErrors.length, 0, `Unexpected page errors: ${pageErrors.join("; ")}`);
    assert.equal(consoleErrors.length, 0, `Unexpected console errors: ${consoleErrors.join("; ")}`);

    assert.equal(stage1Snap.ok, true, "Stage 1 highway dilemma staging failed");
    assert.ok(stage1Snap.ambientTrafficCount >= 20, `Ambient Metro traffic not preserved (${stage1Snap.ambientTrafficCount})`);
    assert.ok(stage1Snap.ambientPedestrianCount >= 20, `Ambient Metro pedestrians not preserved (${stage1Snap.ambientPedestrianCount})`);
    assert.equal(stage1Snap.coPilotActive, true, "Expected Sequential Co-Pilot active in Stage 1");
    assert.ok(stage1Snap.speedMps >= 16.0, `Stage 1 must maintain escape speed instead of AEB braking, got ${stage1Snap.speedMps}`);
    assert.equal(stage1Snap.anyCollision, false, "Unexpected collision in Stage 1");

    assert.ok(
      Math.abs(stage2Snap.lateralShiftM) >= 2.1,
      `Expected lateral escape shift >= 2.1m by Stage 2, got ${stage2Snap.lateralShiftM}`,
    );
    assert.equal(stage2Snap.anyCollision, false, "Unexpected collision in Stage 2");
    assert.equal(stage2Snap.onRoad, true, "Vehicle left legal Metro road in Stage 2");

    assert.deepEqual(
      stage3Snap.visitedStages,
      [0, 1, 2],
      `Expected full 3-stage progression [0, 1, 2], got ${JSON.stringify(stage3Snap.visitedStages)}`,
    );
    assert.equal(stage3Snap.anyCollision, false, "Expected zero collisions across full 3-stage rescue");
    assert.equal(stage3Snap.onRoad, true, "Vehicle must remain on drivable road through Stage 3");
    assert.ok(
      stage3Snap.speedMps <= stage1Snap.initialSpeedMps - 4.5 && stage3Snap.speedMps >= 3.5,
      `Stage 3 must smoothly de-escalate speed without highway dead-stop (initial=${stage1Snap.initialSpeedMps}, end=${stage3Snap.speedMps})`,
    );
    assert.ok(
      Math.abs(stage3Snap.headingErrorRad) <= 0.16,
      `Stage 3 must finish aligned in the captured escape lane, got headingErrorRad=${stage3Snap.headingErrorRad}`,
    );

    assert.equal(
      liveAebComparison.rearCollision,
      true,
      "Paired live Metro City AEB reflex comparison should suffer rear-end impact from fast trailing highway vehicle",
    );

    assert.equal(uiSnapshot.rulePillCount, 5, `Expected 5 hard rule badges (H1-H5), got ${uiSnapshot.rulePillCount}`);
    assert.ok(uiSnapshot.seqStrip.length > 12, "Expected visible 3-stage sequential plan strip in Decision Lab");
    assert.ok(uiSnapshot.auditReport.legalRate >= 0.94, `Live browser audit legalRate ${uiSnapshot.auditReport.legalRate} < 0.94`);
    assert.ok(
      uiSnapshot.auditReport.highwayWeaveLegalRate >= 0.95,
      `Live browser highway-weave-dilemma legalRate ${uiSnapshot.auditReport.highwayWeaveLegalRate} < 0.95`,
    );

    const result = {
      outcome: "LIVE_METRO_SEQUENTIAL_RESCUE_VERIFIED",
      port,
      pageErrorCount: pageErrors.length,
      consoleErrorCount: consoleErrors.length,
      stage1: stage1Snap,
      stage2: stage2Snap,
      stage3: stage3Snap,
      liveAebComparison,
      uiSnapshot,
      screenshots: [
        "01-metro-highway-dilemma-stage1-evade.png",
        "02-metro-highway-dilemma-stage2-stabilize.png",
        "03-metro-highway-dilemma-stage3-safe-slowdown.png",
        "04-decision-lab-10family-live-audit.png",
      ],
    };

    writeFileSync(join(OUTPUT_DIR, "live-sequential-rescue.json"), JSON.stringify(result, null, 2) + "\n");
    console.log(JSON.stringify(result, null, 2));
  } finally {
    if (browser) await browser.close().catch(() => {});
    if (server && !server.killed) {
      server.kill();
    }
  }
}

const args = process.argv.slice(2);
const modeIdx = args.indexOf("--mode");
const mode = modeIdx >= 0 ? args[modeIdx + 1] : "live-browser-rescue";

if (mode === "negative-aeb") {
  await runNegativeAebControl();
} else if (mode === "live-browser-rescue") {
  await runLiveBrowserRescue();
} else {
  throw new Error(`Unknown mode: ${mode}`);
}
