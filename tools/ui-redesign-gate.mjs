#!/usr/bin/env node
import { spawn } from "node:child_process";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { compareSequences, COVERAGE_POLICY } from "./lib/ui-redesign-audit.mjs";

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const DESKTOP = ["1920x1080", "1600x900", "1280x720"];
const MOBILE = ["844x390", "390x844"];
const PF = ["pf-exploration", "pf-selection"];
const DRIVING = ["manual", "self-driving", "cairo-traffic", "emergency"];
const CHASE = ["chase", "ai-survive"];
const STATES = [...DRIVING, ...CHASE, ...PF, "decision", "neural-net", "director", "settings"];
const ASSETS = ["index.html", "game.bundle.js", "game.styles.css"];
const REQUIRED_TOGGLES = ["#cityTools > summary", "#vehicleSpeedHudToggle", "#neuralNetBtn", "#settingsBtn",
  "#directorViewBtn", "#inspectorBtn", "#emergencyHudOptions > summary", "#pfHudDetails > summary"];
const FAULTS = ["drop-control", "sim-perturb"];
const LIMITS = { mobileCaptures: 20, ticks: 40, reductionPct: 30, fpsRatio: 0.8, longTaskAllowanceMs: 250,
  repeatRelativeSpread: 0.25, contextWindowDifferenceMs: 1500 };
const out = resolve(process.env.PROVE_IT_OUTPUT_DIR ?? join(ROOT, ".runtime-proof", "ui-redesign-dev", "gate"));
const file = join(out, "ui-redesign-gate.json");
const finite = (n) => Number.isFinite(n);
const mean = (values) => values.length ? values.reduce((a, b) => a + b, 0) / values.length : null;
const median = (values) => {
  const sorted = values.toSorted((a, b) => a - b);
  if (!sorted.length) return null;
  const i = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[i] : (sorted[i - 1] + sorted[i]) / 2;
};
const ids = (states, views) => views.flatMap((view) => states.map((state) => `${state}__${view}`));
const hasCapture = (shot) => shot?.status === "captured" &&
  (shot.evidence === "live" || PF.includes(shot.state) && shot.evidence === "replay");

async function reportFrom(file, variant) {
  const report = JSON.parse((await readFile(file, "utf8")).replace(/^\uFEFF/, ""));
  if (report.schema !== "ui-redesign-browser-v1" || report.variant !== variant || !report.completed ||
      typeof report.captures !== "object" || report.captures === null) {
    throw new Error(`Not a completed ${variant} report: ${file}`);
  }
  return report;
}

function run(script, args, env) {
  return new Promise((ok, fail) => {
    const child = spawn(process.execPath, [join(ROOT, "tools", script), ...args],
      { cwd: ROOT, env, stdio: "inherit", windowsHide: true });
    child.once("error", fail);
    child.once("exit", (code, signal) =>
      code === 0 ? ok() : fail(new Error(`${script} exited ${code ?? signal}`)));
  });
}

function assets(after) {
  const checks = ASSETS.map((file) => {
    const hashes = {
      start: after.assets?.start?.[file] ?? null,
      desktop: after.browser?.desktop?.assets?.[file]?.sha256 ?? null,
      mobile: after.browser?.mobile?.assets?.[file]?.sha256 ?? null,
      end: after.assets?.end?.[file] ?? null,
    };
    const missing = Object.keys(hashes).filter((key) => !/^[0-9a-f]{64}$/i.test(hashes[key] ?? ""));
    const drift = new Set(Object.values(hashes).filter(Boolean)).size > 1;
    return { file, hashes, missing, drift };
  });
  return { passed: checks.every((check) => !check.missing.length && !check.drift), checks };
}

function coverage(before, after, scope) {
  const pairs = ids(scope, DESKTOP).map((id) => {
    const a = before.captures[id], b = after.captures[id];
    const valid = (shot) => hasCapture(shot) && shot.coverage?.policy === COVERAGE_POLICY &&
      finite(shot.coverage.fraction) && shot.coverage.fraction >= 0 && shot.coverage.fraction <= 1;
    const matched = valid(a) && valid(b) && a.evidence === b.evidence;
    return { id, matched, before: a?.coverage?.fraction ?? null, after: b?.coverage?.fraction ?? null,
      beforePolicy: a?.coverage?.policy ?? null, afterPolicy: b?.coverage?.policy ?? null,
      beforeEvidence: a?.evidence ?? null, afterEvidence: b?.evidence ?? null };
  });
  const matched = pairs.filter((pair) => pair.matched);
  const a = mean(matched.map((pair) => pair.before));
  const b = mean(matched.map((pair) => pair.after));
  const reductionPct = a > 0 && b !== null ? 100 * (a - b) / a : null;
  return { passed: matched.length === pairs.length && reductionPct !== null && reductionPct >= LIMITS.reductionPct,
    expectedPairs: pairs.length, matchedPairs: matched.length, beforeMeanFraction: a, afterMeanFraction: b,
    reductionPct, thresholdPct: LIMITS.reductionPct, policy: COVERAGE_POLICY, pairs };
}

function sequence(a, b) {
  const comparison = compareSequences(a, b);
  const malformed = [a, b].flatMap((run, side) => (Array.isArray(run) ? run : []).flatMap((s, i) =>
    !s || !Number.isInteger(s.tick) || typeof s.hash !== "string" ||
      i > 0 && s.tick !== run[i - 1]?.tick + 1 ? [{ side, index: i, tick: s?.tick ?? null }] : []));
  const ticks = comparison.status === "identical" ? comparison.comparedSteps - 1 : 0;
  return { ...comparison, ticks, malformed, passed: ticks >= LIMITS.ticks && !malformed.length };
}

function performanceWindows(report, condition) {
  const base = report.performance?.[condition];
  const candidates = [
    ...(Array.isArray(base) ? base : base ? [base] : []),
    ...(report.performance?.windows?.[condition] ?? []),
    ...(report.performanceRetries ?? []).flatMap((retry) => retry.windows?.[condition] ? [retry.windows[condition]] : []),
  ];
  const unique = new Map();
  for (const window of candidates) {
    const metric = condition === "driving" ? window.fps : window.longTasks?.durationMs;
    if (finite(metric) && metric >= 0 && finite(window.durationMs) && window.durationMs > 0) {
      unique.set(JSON.stringify([window.before, window.after, metric, window.durationMs]), {
        metric, durationMs: window.durationMs, actions: window.actions?.filter(({ status }) => status === "passed") ?? [],
      });
    }
  }
  return [...unique.values()];
}

function performance(before, after) {
  const driving = [before, after].map((r) => performanceWindows(r, "driving"));
  const contexts = [before, after].map((r) => performanceWindows(r, "contexts"));
  const fps = driving.map((wins) => median(wins.map(({ metric }) => metric)));
  const longTaskMs = contexts.map((wins) => median(wins.map(({ metric }) => metric)));
  const durations = contexts.map((wins) => median(wins.map(({ durationMs }) => durationMs)));
  const noisyReasons = [];
  const notes = [];
  const spread = [];
  for (const [label, windows] of [["driving", driving], ["contexts", contexts]]) {
    for (const [index, wins] of windows.entries()) {
      const variant = index ? "after" : "before";
      if (!wins.length) noisyReasons.push(`${variant} ${label} has no qualifying performance window`);
      else if (wins.length === 1) notes.push(`${variant} ${label}: one sample; repeat variability is unknown`);
      else {
        const values = wins.map(({ metric }) => metric);
        const reference = Math.max(label === "contexts" ? LIMITS.longTaskAllowanceMs : 1, median(values));
        if ((Math.max(...values) - Math.min(...values)) / reference > LIMITS.repeatRelativeSpread) {
          notes.push(`${variant} ${label} repeated values differ by more than ${LIMITS.repeatRelativeSpread * 100}%`);
          spread.push(label);
        }
      }
    }
  }
  // Repeat spread only makes the verdict unreliable when like-for-like quantiles (min, median, max of the repeated
  // windows) disagree with each other; the before and after distributions are compared quantile by quantile.
  const quantiles = (wins) => {
    const values = wins.map(({ metric }) => metric).toSorted((x, y) => x - y);
    return [values[0], median(values), values[values.length - 1]];
  };
  if (spread.includes("driving") && driving.every((w) => w.length)) {
    const [q0, q1] = driving.map(quantiles);
    const verdicts = q0.map((b, i) => q1[i] / b >= LIMITS.fpsRatio);
    if (new Set(verdicts).size > 1) noisyReasons.push("driving fps verdict differs between repeated-window quantiles");
  }
  if (spread.includes("contexts") && contexts.every((w) => w.length)) {
    const [q0, q1] = contexts.map(quantiles);
    const verdicts = q0.map((b, i) => q1[i] - b <= LIMITS.longTaskAllowanceMs);
    if (new Set(verdicts).size > 1) noisyReasons.push("context long-task verdict differs between repeated-window quantiles");
  }
  if (durations.every(finite) && Math.abs(durations[1] - durations[0]) > LIMITS.contextWindowDifferenceMs) {
    noisyReasons.push("context windows differ in duration by more than 1500 ms");
  }
  if (contexts.some((wins) => wins.length && wins.every((win) => !win.actions.length))) {
    noisyReasons.push("a context condition has no verified toggles");
  }
  const fpsRatio = fps.every(finite) && fps[0] > 0 ? fps[1] / fps[0] : null;
  const longTaskDeltaMs = longTaskMs.every(finite) ? longTaskMs[1] - longTaskMs[0] : null;
  const passed = !noisyReasons.length && fpsRatio !== null && fpsRatio >= LIMITS.fpsRatio &&
    longTaskDeltaMs !== null && longTaskDeltaMs <= LIMITS.longTaskAllowanceMs;
  return { passed, fpsRatio, longTaskDeltaMs, noisy: Boolean(noisyReasons.length), noisyReasons, notes,
    before: { drivingFps: fps[0], contextLongTaskMs: longTaskMs[0], contextDurationMs: durations[0], driving: driving[0], contexts: contexts[0] },
    after: { drivingFps: fps[1], contextLongTaskMs: longTaskMs[1], contextDurationMs: durations[1], driving: driving[1], contexts: contexts[1] },
  };
}

function evaluate(before, after) {
  const drift = assets(after);
  const inventoryAvailable = Array.isArray(before.inventory?.ids) && Array.isArray(after.inventory?.ids) &&
    Array.isArray(after.inventory?.duplicateIds);
  const afterIds = new Set(after.inventory?.ids ?? []);
  const missingIds = inventoryAvailable ? before.inventory.ids.filter((id) => !afterIds.has(id)) : null;
  const duplicates = after.inventory?.duplicateIds ?? null;
  const expectedControls = Object.entries(before.controls ?? {}).filter(([, item]) => item.status === "passed");
  const offenders = expectedControls.flatMap(([id, earlier]) => {
    const current = after.controls?.[id];
    return current?.status === "passed" ? [] : [{
      id, selector: earlier.selector, before: earlier.status, after: current?.status ?? "not-run",
      reason: current?.reason ?? null,
    }];
  });
  const missingDesktop = ids(STATES, DESKTOP).filter((id) => !hasCapture(after.captures[id]));
  const missingMobile = ids(STATES, MOBILE).filter((id) => !hasCapture(after.captures[id]));
  const mobileCount = STATES.length * MOBILE.length - missingMobile.length;
  const nonLivePf = ids(PF, [...DESKTOP, ...MOBILE]).filter((id) => {
    const shot = after.captures[id];
    return shot?.status === "captured" && shot.evidence !== "live" || !hasCapture(shot) && DESKTOP.includes(id.split("__")[1]);
  });
  const within = sequence(after.invariance?.noUi, after.invariance?.withUi);
  const cross = sequence(before.invariance?.noUi, after.invariance?.noUi);
  const toggles = after.invariance?.toggles ?? [];
  const missedToggles = REQUIRED_TOGGLES.filter((selector) => !toggles.some((t) =>
    t.selector === selector && t.status === "passed" && t.stepsVisible?.length));
  const uiExercise = after.invariance?.uiExerciseComplete === true && !missedToggles.length;
  const drivingCoverage = coverage(before, after, DRIVING);
  const cinematicCoverage = coverage(before, after, PF);
  const overlapScope = [...ids([...DRIVING, ...CHASE, ...PF], DESKTOP),
    ...ids(["manual", "self-driving", "emergency", ...PF], MOBILE)];
  const unaudited = overlapScope.filter((id) => !Array.isArray(after.captures[id]?.audit?.overlaps));
  const overlaps = overlapScope.flatMap((id) => (after.captures[id]?.audit?.overlaps ?? []).map((finding) => ({ id, ...finding })));
  const consoleErrors = (after.errors ?? []).filter(({ kind }) => ["pageerror", "console.error", "crash"].includes(kind));
  const perf = performance(before, after);
  const gates = {
    assetsStable: drift.passed,
    noMissingIds: inventoryAvailable && !missingIds.length,
    noDuplicateIds: inventoryAvailable && !duplicates.length,
    controlParity: expectedControls.length > 0 && !offenders.length,
    statesCaptured: !missingDesktop.length && mobileCount >= LIMITS.mobileCaptures,
    pfLive: !nonLivePf.length,
    invarianceWithinAfter: within.passed,
    invarianceCrossVariant: cross.passed,
    afterUiExerciseComplete: uiExercise,
    drivingCoverageReduction: drivingCoverage.passed,
    cinematicCoverageReduction: cinematicCoverage.passed,
    noOverlaps: !overlaps.length && !unaudited.some((id) => DESKTOP.includes(id.split("__")[1]) || hasCapture(after.captures[id])),
    noConsoleErrors: Array.isArray(after.errors) && !consoleErrors.length,
    perfNoRegression: perf.passed,
  };
  const allPassed = Object.values(gates).every(Boolean);
  return { gates, allPassed, metrics: { assets: drift, missingIds, duplicateIdsAfter: duplicates,
    controlParity: { baselinePassing: expectedControls.length, offenders },
    statesCaptured: { desktop: 36 - missingDesktop.length, mobile: mobileCount, missingDesktop, missingMobile },
    pfLive: { nonLiveOrMissingDesktop: nonLivePf }, invarianceWithinAfter: within, invarianceCrossVariant: cross,
    uiExercise: { reportedComplete: after.invariance?.uiExerciseComplete ?? null, missedToggles, toggles },
    coverage: { driving: drivingCoverage, cinematic: cinematicCoverage },
    overlaps: { audited: overlapScope.length - unaudited.length, unaudited, offenders: overlaps },
    console: { count: consoleErrors.length, errors: consoleErrors }, performance: perf },
  };
}

let result = { schema: "ui-redesign-gate-v1", startedAt: new Date().toISOString(), fault: null, thresholds: LIMITS };
try {
  const { values } = parseArgs({ options: { before: { type: "string" }, fault: { type: "string" } } });
  if (!values.before || values.fault && !FAULTS.includes(values.fault)) {
    throw new Error("Usage: node tools\\ui-redesign-gate.mjs --before <before-report.json> [--fault drop-control|sim-perturb]");
  }
  result.fault = values.fault ?? null;
  const beforePath = resolve(values.before);
  const before = await reportFrom(beforePath, "before");
  const reuse = Boolean(process.env.UI_GATE_AFTER_REPORT);
  const afterPath = reuse ? resolve(process.env.UI_GATE_AFTER_REPORT) : join(out, "after", "ui-redesign-after.json");
  if (!reuse) {
    const env = { ...process.env, PROVE_IT_OUTPUT_DIR: join(out, "after"), UI_BEFORE_REPORT: beforePath };
    delete env.UI_RETRY_PERF;
    if (values.fault) env.UI_GATE_FAULT = values.fault;
    else delete env.UI_GATE_FAULT;
    await run("verify-ui-redesign-browser.mjs", ["--variant", "after"], env);
  }
  const after = await reportFrom(afterPath, "after");
  if (values.fault && after.fault !== values.fault) throw new Error("The supplied after report does not match the requested browser fault.");
  result.fault = after.fault ?? null;
  result.inputs = { before: beforePath, after: afterPath, reusedAfter: reuse, faultOnly: Boolean(after.faultOnly) };
  await run("compare-ui-redesign.mjs", [beforePath, afterPath, "--output", out], process.env);
  Object.assign(result, evaluate(before, after), { completed: true });
  if (result.fault === "drop-control") {
    result.faultDetected = Boolean(after.faultEvents?.some(({ removed }) => removed) &&
      result.metrics.controlParity.offenders.some(({ id, after }) => id === "settings" && after === "unreachable"));
  } else if (result.fault === "sim-perturb") {
    result.faultDetected = Boolean(after.invariance?.faultCommands?.some(({ accepted }) => accepted) &&
      result.metrics.invarianceWithinAfter.status === "diverged");
  }
  console.log(`UI redesign gates: ${Object.values(result.gates).filter(Boolean).length}/${Object.keys(result.gates).length} passed`);
} catch (error) {
  Object.assign(result, { completed: false, allPassed: false, error: String(error.message ?? error) });
  console.error(result.error);
  process.exitCode = 1;
}
await mkdir(out, { recursive: true });
await writeFile(file, `${JSON.stringify({ ...result, finishedAt: new Date().toISOString() }, null, 2)}\n`);
console.log(file);
