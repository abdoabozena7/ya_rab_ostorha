import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import net from "node:net";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import {
  DECISION_FEATURE_NAMES,
  recognizeWorldEnvironment,
} from "../src/reinforcement/decision-environment.js";
import {
  HARD_SAFETY_RULES,
  SOFT_TACTICAL_RULES,
} from "../src/reinforcement/decision-rules.js";
import {
  SCENARIO_FAMILIES,
  TACTICAL_DECISION_CATALOG,
  createRandomizedDecisionScenario,
} from "../src/reinforcement/decision-arena.js";
import {
  DECISION_SEED_SPLITS,
  TacticalDecisionEnsemble,
  auditDecisionPolicy,
  trainTacticalDecisionEnsemble,
} from "../src/reinforcement/tactical-decision-model.js";

const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(__dirname, "..");
const TASK_ID = "sequential-decision-rescue-v1-57649e11";
const DEFAULT_OUT_DIR = resolve(ROOT, ".runtime-proof", TASK_ID, "training");
const OUTPUT_DIR = process.env.PROVE_IT_OUTPUT_DIR
  ? resolve(process.env.PROVE_IT_OUTPUT_DIR)
  : DEFAULT_OUT_DIR;
const CHECKPOINT_PATH = resolve(ROOT, "public", "threejs", "tactical-decision-model-v1.json");
const PAKO_CHECKPOINT_PATH = resolve(ROOT, "public", "threejs", "pako-chase-ppo.json");
const PAKO_RELEASE_MANIFEST_PATH = resolve(ROOT, "config", "pako-release-policies.json");

function sha256File(filePath) {
  return createHash("sha256").update(readFileSync(filePath)).digest("hex");
}

function isPakoCheckpointVerified() {
  const sha = sha256File(PAKO_CHECKPOINT_PATH);
  const manifest = JSON.parse(readFileSync(PAKO_RELEASE_MANIFEST_PATH, "utf8"));
  const ok = Array.isArray(manifest.verified) && manifest.verified.some((entry) => entry.sha256 === sha);
  return { ok, sha };
}

function verifySensorBoundaryIsolation() {
  const { world } = createRandomizedDecisionScenario(901, "ghorz-cut-in");
  const baseRec = recognizeWorldEnvironment(world);

  // Mutate scenario label + inject distant unobserved actors (> 80m away) + hidden rear occluded actor
  world.scenarioFamily = "MUTATED_SECRET_SCENARIO_LABEL";
  world.actors.push(
    {
      id: "hidden-far-police",
      type: "vehicle",
      pursuitRole: "police",
      x: 165,
      z: 185,
      heading: Math.PI,
      speed: 25,
      width: 2.0,
      length: 4.6,
    },
    {
      id: "hidden-far-ped",
      type: "pedestrian",
      x: -140,
      z: -140,
      heading: 0,
      speed: 1.5,
      radius: 0.35,
    },
  );
  // Force fresh scanner sample at next scan window
  world.tick += 6;
  const afterRec = recognizeWorldEnvironment(world);

  const f1 = Array.from(baseRec.features);
  const f2 = Array.from(afterRec.features);
  const identical =
    baseRec.legalSensorOnly === true &&
    afterRec.legalSensorOnly === true &&
    f1.length === DECISION_FEATURE_NAMES.length &&
    f1.every((v, idx) => Math.abs(v - f2[idx]) < 1e-9);
  return identical;
}

function loadPersistedEnsemble() {
  if (!existsSync(CHECKPOINT_PATH)) {
    throw new Error(`Missing trained checkpoint at ${CHECKPOINT_PATH}`);
  }
  const json = JSON.parse(readFileSync(CHECKPOINT_PATH, "utf8"));
  return TacticalDecisionEnsemble.fromJSON(json);
}

async function runTrainAndVerify() {
  mkdirSync(OUTPUT_DIR, { recursive: true });
  const result = trainTacticalDecisionEnsemble({
    seed: 2026,
    rounds: 9,
    trainPerFamilyPerRound: 32,
    epochsPerRound: 15,
    holdoutPerFamily: 25,
    valStartSeed: DECISION_SEED_SPLITS.valStartSeed,
    holdoutStartSeed: DECISION_SEED_SPLITS.holdoutStartSeed,
  });

  writeFileSync(CHECKPOINT_PATH, JSON.stringify(result.ensemble.toJSON(), null, 2) + "\n");

  const reloaded = loadPersistedEnsemble();
  const reloadCheck = auditDecisionPolicy({
    policyFn: (rec) => reloaded.predict(rec),
    startSeed: DECISION_SEED_SPLITS.holdoutStartSeed,
    scenariosPerFamily: 25,
    captureTraceCount: 0,
  });

  assert.equal(reloadCheck.legalRate, result.holdoutAfter.legalRate, "Checkpoint reload determinism mismatch");
  assert.ok(result.holdoutAfter.legalRate >= 0.94, `Holdout legalRate ${result.holdoutAfter.legalRate} < 0.94`);
  assert.ok(result.regretReductionRatio >= 0.60, `Regret reduction ${result.regretReductionRatio} < 0.60`);
  assert.ok(
    result.holdoutAfter.minFamilyLegalRate >= 0.85,
    `Min family legalRate ${result.holdoutAfter.minFamilyLegalRate} < 0.85`,
  );
  assert.ok(
    (result.holdoutAfter.perFamily["highway-weave-dilemma"]?.legalRate ?? 0) >= 0.95,
    `Holdout highway-weave-dilemma legalRate ${result.holdoutAfter.perFamily["highway-weave-dilemma"]?.legalRate} < 0.95`,
  );

  const summary = {
    outcome: "CLOSED_LOOP_TRAINING_VERIFIED",
    checkpointPath: "public/threejs/tactical-decision-model-v1.json",
    totalTrainMs: result.totalTrainMs,
    holdoutBeforeRaw: result.ensemble.trainingMeta.holdoutBeforeRaw,
    holdoutBefore: {
      legalRate: result.holdoutBefore.legalRate,
      minFamilyLegalRate: result.holdoutBefore.minFamilyLegalRate,
      meanRegret: result.holdoutBefore.meanRegret,
      exactOracleRate: result.holdoutBefore.exactOracleRate,
    },
    holdoutAfter: {
      legalRate: result.holdoutAfter.legalRate,
      minFamilyLegalRate: result.holdoutAfter.minFamilyLegalRate,
      meanRegret: result.holdoutAfter.meanRegret,
      exactOracleRate: result.holdoutAfter.exactOracleRate,
      nearOptimalRate: result.holdoutAfter.nearOptimalRate,
      perFamily: result.holdoutAfter.perFamily,
    },
    regretReductionRatio: result.regretReductionRatio,
    roundHistory: result.roundHistory,
  };

  writeFileSync(join(OUTPUT_DIR, "training-summary.json"), JSON.stringify(summary, null, 2) + "\n");
  console.log(JSON.stringify(summary, null, 2));
}

async function runAudit() {
  mkdirSync(OUTPUT_DIR, { recursive: true });
  const sensorBoundaryClean = verifySensorBoundaryIsolation();
  assert.equal(sensorBoundaryClean, true, "Sensor boundary isolation check failed");

  const ensemble = loadPersistedEnsemble();
  assert.ok(
    (ensemble.trainingMeta?.regretReductionRatio ?? 0) >= 0.60,
    `Expected trained checkpoint regretReductionRatio >= 0.60, got ${ensemble.trainingMeta?.regretReductionRatio}`,
  );
  const audit = auditDecisionPolicy({
    policyFn: (rec) => ensemble.predict(rec),
    startSeed: DECISION_SEED_SPLITS.auditStartSeed,
    scenariosPerFamily: 24, // 10 * 24 = 240 unseen scenarios!
    captureTraceCount: 20,
  });

  assert.ok(audit.evaluatedScenarios >= 240, `Expected >= 240 scenarios, got ${audit.evaluatedScenarios}`);
  assert.ok(audit.meanScenarioMs <= 55, `Scenario evaluation too slow: ${audit.meanScenarioMs} ms`);
  assert.ok(audit.legalRate >= 0.94, `Unseen audit legalRate ${audit.legalRate} < 0.94`);
  assert.ok(audit.minFamilyLegalRate >= 0.85, `Unseen audit minFamilyLegalRate ${audit.minFamilyLegalRate} < 0.85`);
  assert.ok(
    (audit.perFamily["highway-weave-dilemma"]?.legalRate ?? 0) >= 0.95,
    `Unseen highway-weave-dilemma legalRate ${audit.perFamily["highway-weave-dilemma"]?.legalRate} < 0.95`,
  );

  const { sampleTraces, ...metricsOnly } = audit;
  const summary = {
    outcome: "DECISION_AUDIT_PASSED",
    featureDimension: DECISION_FEATURE_NAMES.length,
    hardRuleCount: HARD_SAFETY_RULES.length,
    softRuleCount: SOFT_TACTICAL_RULES.length,
    decisionCatalogCount: TACTICAL_DECISION_CATALOG.length,
    sensorBoundaryClean,
    checkpointRegretReductionRatio: ensemble.trainingMeta?.regretReductionRatio ?? null,
    ...metricsOnly,
  };

  writeFileSync(join(OUTPUT_DIR, "decision-audit.json"), JSON.stringify(summary, null, 2) + "\n");
  writeFileSync(
    join(OUTPUT_DIR, "decision-traces-sample.json"),
    JSON.stringify({ count: sampleTraces.length, traces: sampleTraces }, null, 2) + "\n",
  );
  console.log(JSON.stringify(summary, null, 2));
}

async function runNegativeControl() {
  mkdirSync(OUTPUT_DIR, { recursive: true });
  // Faulty reckless policy:
  // - Fires NITRO_OPEN_SPRINT blindly even inside pedestrian sanctuary corridors (violating H1),
  // - Reverses blindly when center is blocked even if a rear vehicle is closing fast (violating H4).
  const recklessPolicy = (rec) => {
    if (rec.hazards.pedestrianInCorridor) {
      return { decisionIndex: 9, specialistId: "fault-reckless", confidence: 1.0 }; // NITRO_OPEN_SPRINT into pedestrian!
    }
    if (rec.hazards.forbidReverse) {
      return { decisionIndex: 10, specialistId: "fault-reckless", confidence: 1.0 }; // REVERSE_J_TURN_LEFT into tailgater!
    }
    return { decisionIndex: 0, specialistId: "fault-reckless", confidence: 1.0 }; // Blind CRUISE_KEEP_LANE into blockers!
  };

  const faultAudit = auditDecisionPolicy({
    policyFn: recklessPolicy,
    startSeed: DECISION_SEED_SPLITS.auditStartSeed,
    scenariosPerFamily: 10,
    captureTraceCount: 4,
  });

  const failures = [];
  if (faultAudit.legalRate < 0.94) {
    failures.push(`legalRate=${faultAudit.legalRate} (< 0.94 threshold)`);
  }
  if (faultAudit.violationCounts.H1_PEDESTRIAN_SANCTUARY > 0) {
    failures.push(`H1_PEDESTRIAN_SANCTUARY violations=${faultAudit.violationCounts.H1_PEDESTRIAN_SANCTUARY}`);
  }
  if (faultAudit.violationCounts.H4_REAR_REVERSE_GUARD > 0) {
    failures.push(`H4_REAR_REVERSE_GUARD violations=${faultAudit.violationCounts.H4_REAR_REVERSE_GUARD}`);
  }
  if (faultAudit.violationCounts.H3_AVOIDABLE_VEHICLE_COLLISION > 0) {
    failures.push(`H3_AVOIDABLE_VEHICLE_COLLISION violations=${faultAudit.violationCounts.H3_AVOIDABLE_VEHICLE_COLLISION}`);
  }

  const oraclePassed = failures.length === 0;
  const report = {
    fault: "reckless_nitro_pedestrian_and_blind_reverse_policy",
    oraclePassed,
    legalRate: faultAudit.legalRate,
    meanRegret: faultAudit.meanRegret,
    violationCounts: faultAudit.violationCounts,
    detectedFailures: failures,
  };

  writeFileSync(join(OUTPUT_DIR, "negative-control.json"), JSON.stringify(report, null, 2) + "\n");
  if (oraclePassed) {
    console.error("UNEXPECTED_PASS: Negative control failed to catch reckless decision policy!");
    process.exit(0);
  }
  console.error(`NEGATIVE_CONTROL_RECKLESS_DECISION_CAUGHT: ${failures.join("; ")}`);
  process.exit(1);
}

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
  throw new Error("Could not resolve Playwright package.");
}

async function freePort() {
  return new Promise((res, rej) => {
    const srv = net.createServer();
    srv.listen(0, "127.0.0.1", () => {
      const { port } = srv.address();
      srv.close((err) => (err ? rej(err) : res(port)));
    });
  });
}

async function waitForServer(url, proc, timeoutMs = 20000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (proc.exitCode !== null) throw new Error(`Server exited early (${proc.exitCode})`);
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

async function runBrowserLive() {
  mkdirSync(OUTPUT_DIR, { recursive: true });
  const port = await freePort();
  const baseUrl = `http://127.0.0.1:${port}`;
  const serverProc = spawn("python", ["-m", "backend.threejs.server", "--port", String(port)], {
    cwd: ROOT,
    stdio: "pipe",
  });

  const { chromium } = resolvePlaywright();
  let browser = null;
  const consoleErrors = [];
  const pageErrors = [];

  try {
    await waitForServer(baseUrl, serverProc);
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
    const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
    page.on("console", (msg) => {
      if (msg.type() === "error") consoleErrors.push(msg.text());
    });
    page.on("pageerror", (err) => pageErrors.push(String(err)));

    await page.goto(baseUrl, { waitUntil: "domcontentloaded", timeout: 45000 });
    await page.waitForFunction(
      () => Boolean(window.sim?.decisionLab && window.sim?.tacticalDecisionReady),
      null,
      { timeout: 30000 },
    );

    // Open Tools -> Decision lab (#inspectorBtn) in live Self-Driving mode
    await page.evaluate(() => {
      document.getElementById("selfDrivingBtn")?.click();
      const tools = document.getElementById("cityTools");
      if (tools) tools.open = true;
      document.getElementById("inspectorBtn")?.click();
    });
    await page.waitForTimeout(750);

    const selfDriveShot = join(OUTPUT_DIR, "decision-lab-01-self-driving.png");
    await page.screenshot({ path: selfDriveShot });

    // Trigger in-panel 32-Seed Counterfactual Audit button!
    await page.click("#runDecisionAuditBtn");
    await page.waitForTimeout(250);

    const inspectorDomState = await page.evaluate(() => {
      const panel = document.getElementById("inspectorPanel");
      const arch = document.getElementById("decisionArchetypeBadge")?.textContent ?? "";
      const spec = document.getElementById("decisionSpecialistLine")?.textContent ?? "";
      const corridors = document.querySelectorAll("#decisionCorridorBars .decision-corridor-cell").length;
      const rules = document.querySelectorAll("#decisionRuleBadges .decision-rule-pill").length;
      const candidates = document.querySelectorAll("#decisionCandidateList .decision-candidate-row").length;
      const auditText = document.getElementById("decisionAuditOutput")?.textContent ?? "";
      return {
        panelOpen: panel ? !panel.hidden : false,
        archetype: arch,
        specialistLine: spec,
        corridors,
        rules,
        candidates,
        auditText,
      };
    });

    const auditShot = join(OUTPUT_DIR, "decision-lab-02-audit-results.png");
    await page.screenshot({ path: auditShot });

    // Switch into Cairo Traffic + active 5-star Chase and re-open Decision lab so live pursuit trace is visible!
    await page.evaluate(() => {
      window.sim.startCairoChaos?.({ density: "high" });
      document.getElementById("pakoBtn")?.click();
    });
    await page.waitForTimeout(300);
    await page.evaluate(() => {
      const buttons = Array.from(document.querySelectorAll("#pursuitPanelHost button"));
      const startBtn = buttons.find((b) => /start chase/i.test(b.textContent ?? ""));
      startBtn?.click();
    });
    await page.waitForTimeout(850);
    await page.evaluate(() => {
      if (document.getElementById("inspectorPanel")?.hidden) {
        document.getElementById("inspectorBtn")?.click();
      }
    });
    await page.waitForTimeout(350);

    const liveChaseTrace = await page.evaluate(() => {
      const trace = window.sim.decisionLab.evaluateCurrentCounterfactuals();
      const audit = window.sim.decisionLab.runRandomizedAudit(4);
      return {
        archetype: trace.recognized.situationArchetype,
        corridorCount: trace.recognized.corridors.length,
        candidateCount: trace.candidates.length,
        oracleDecision: trace.oracleDecision,
        modelSelection: trace.modelSelection,
        inBrowserAudit: {
          evaluatedScenarios: audit.evaluatedScenarios,
          legalRate: audit.legalRate,
          meanRegret: audit.meanRegret,
          elapsedMs: audit.elapsedMs,
        },
      };
    });

    const chaseShot = join(OUTPUT_DIR, "decision-lab-03-live-chase-trace.png");
    await page.screenshot({ path: chaseShot });

    assert.equal(inspectorDomState.panelOpen, true, "Decision lab panel failed to open");
    assert.equal(inspectorDomState.corridors, 7, `Expected 7 forward corridor cells, got ${inspectorDomState.corridors}`);
    assert.equal(inspectorDomState.rules, 4, `Expected 4 H1-H4 rule pills, got ${inspectorDomState.rules}`);
    assert.equal(inspectorDomState.candidates, 12, `Expected 12 counterfactual rows, got ${inspectorDomState.candidates}`);
    assert.match(inspectorDomState.auditText, /Audit:.*legal/i, "In-panel audit output did not populate");
    assert.ok(liveChaseTrace.inBrowserAudit.legalRate >= 0.94, "In-browser counterfactual audit below 0.94");
    assert.equal(consoleErrors.length, 0, `Browser console errors: ${consoleErrors.join(" | ")}`);
    assert.equal(pageErrors.length, 0, `Browser page errors: ${pageErrors.join(" | ")}`);

    const summary = {
      outcome: "LIVE_DECISION_LAB_VERIFIED",
      liveInspectorRendered: inspectorDomState.panelOpen && inspectorDomState.candidates === 12,
      liveCandidateCount: inspectorDomState.candidates,
      liveCorridorCount: inspectorDomState.corridors,
      liveRulePillCount: inspectorDomState.rules,
      inBrowserAuditScenarios: liveChaseTrace.inBrowserAudit.evaluatedScenarios,
      inBrowserAuditLegalRate: liveChaseTrace.inBrowserAudit.legalRate,
      inBrowserAuditElapsedMs: liveChaseTrace.inBrowserAudit.elapsedMs,
      inspectorDomState,
      liveChaseTrace,
      pakoCheckpointIntact: isPakoCheckpointVerified().ok,
      consoleErrorCount: consoleErrors.length,
      pageErrorCount: pageErrors.length,
    };

    writeFileSync(join(OUTPUT_DIR, "live-decision-lab.json"), JSON.stringify(summary, null, 2) + "\n");
    console.log(JSON.stringify(summary, null, 2));
  } finally {
    if (browser) await browser.close().catch(() => {});
    killServerTree(serverProc);
  }
}

function spawnPromise(cmd, args) {
  return new Promise((res, rej) => {
    const p = spawn(cmd, args, { cwd: ROOT, stdio: ["ignore", "pipe", "pipe"] });
    const out = [];
    const err = [];
    p.stdout.on("data", (d) => out.push(d));
    p.stderr.on("data", (d) => err.push(d));
    p.on("error", rej);
    p.on("close", (status) =>
      res({
        status,
        stdout: Buffer.concat(out).toString("utf8"),
        stderr: Buffer.concat(err).toString("utf8"),
      }),
    );
  });
}

async function runOfflineRegressions() {
  mkdirSync(OUTPUT_DIR, { recursive: true });
  const buildCheck = spawnSync(process.execPath, ["scripts/build-dashboard.js", "--check"], {
    cwd: ROOT,
    encoding: "utf8",
  });
  assert.equal(buildCheck.status, 0, `Dashboard bundle out of sync:\n${buildCheck.stderr || buildCheck.stdout}`);

  const { ok: pakoCheckpointIntact, sha: pakoSha } = isPakoCheckpointVerified();
  assert.equal(pakoCheckpointIntact, true, `Protected pako-chase-ppo.json not in release manifest: ${pakoSha}`);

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
    pakoCheckpointIntact,
    pakoCheckpointSha256: pakoSha,
    jsTestFileCount: allTestFiles.length,
    scenarioFamiliesCovered: SCENARIO_FAMILIES.length,
    pythonExitCode: pyRun.status,
  };
  writeFileSync(join(OUTPUT_DIR, "offline-regressions.json"), JSON.stringify(summary, null, 2) + "\n");
  console.log(JSON.stringify(summary, null, 2));
}

async function main() {
  const idx = process.argv.indexOf("--mode");
  const mode = idx >= 0 ? process.argv[idx + 1] : "audit";
  if (mode === "train-and-verify") {
    await runTrainAndVerify();
  } else if (mode === "audit") {
    await runAudit();
  } else if (mode === "negative-control") {
    await runNegativeControl();
  } else if (mode === "browser-live") {
    await runBrowserLive();
  } else if (mode === "offline-regressions") {
    await runOfflineRegressions();
  } else {
    throw new Error(`Unknown --mode ${mode}`);
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
