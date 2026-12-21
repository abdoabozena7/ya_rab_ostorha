#!/usr/bin/env node
import { execFileSync } from "node:child_process";
import { mkdir, readFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { ASSET_NAMES, errorText, fingerprintAssets, launchBrowser, openPage, pageInventory,
  readBaseline, resize, startServer, writeJson } from "./lib/ui-redesign-browser.mjs";
import { COVERAGE_POLICY, GROUPS, OPTIONAL_UI, summarizeCoverage } from "./lib/ui-redesign-audit.mjs";
import { captureJourneys, skipCaptures, waitFor } from "./lib/ui-redesign-journeys.mjs";
import { probeControls, probeFocusedControls, probeInvariance, probePerformance, testPfSkip } from "./lib/ui-redesign-controls.mjs";

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const DEFAULT_BASELINE = String.raw`C:\Users\A-plus\.copilot\session-state\8b6c293e-363d-407e-b861-829184e09a22\files\baseline-assets`;
const view = (width, height, mobile = false) => ({ id: `${width}x${height}`, width, height, mobile });
const desktop = [view(1920, 1080), view(1600, 900), view(1280, 720)];
const mobile = [view(844, 390, true), view(390, 844, true)];
const states = Object.keys(GROUPS);
const args = process.argv.slice(2);
const variant = args[1];
if (args.length !== 2 || args[0] !== "--variant" || !["before", "after"].includes(variant)) {
  console.error("Usage: node tools\\verify-ui-redesign-browser.mjs --variant before|after");
  process.exit(2);
}
const skip = new Set((process.env.UI_SKIP ?? "").split(",").map((part) => part.trim()).filter(Boolean));
const focus = process.env.UI_FOCUS === "instrument";
const fault = process.env.UI_GATE_FAULT ?? null;
if (fault && (variant !== "after" || !["drop-control", "sim-perturb"].includes(fault))) {
  throw new Error("UI_GATE_FAULT is only supported for after: drop-control | sim-perturb");
}
const faultOnly = Boolean(fault && process.env.UI_GATE_ONLY_FAULT_JOURNEYS === "1");
const out = resolve(process.env.PROVE_IT_OUTPUT_DIR ?? join(ROOT, ".runtime-proof", "ui-redesign-dev", variant));
const file = join(out, `ui-redesign-${variant}.json`);
const retryPerf = process.env.UI_RETRY_PERF === "1";
const priorReport = retryPerf ? JSON.parse((await readFile(file, "utf8")).replace(/^\uFEFF/, "")) : null;
if (priorReport && (priorReport.variant !== variant || !priorReport.completed || priorReport.schema !== "ui-redesign-browser-v1")) {
  throw new Error("UI_RETRY_PERF needs a completed report for this variant in the output directory.");
}
const headed = process.env.PW_HEADED === "1";
const report = {
  schema: "ui-redesign-browser-v1", variant, startedAt: new Date().toISOString(), startedMs: Date.now(),
  command: `node tools\\verify-ui-redesign-browser.mjs --variant ${variant}`,
  outputDir: out, headed, skip: [...skip], focus, fault, faultOnly, viewports: [...desktop, ...mobile], sources: {},
  assets: { start: null, end: null, drift: [] },
  browser: {}, inventory: null, journeys: [], futuresAttempts: [], captures: {},
  controls: {}, invariance: null, performance: {}, errors: [], findings: [],
  methods: {
    capture: "Same real interactions per variant; some live states are held at a reported public Pause checkpoint for comparable resize captures.",
    coverage: "Union on a 4 CSS-px grid of painted DOM rectangles, clipped to viewport/scroll containers. Text uses range boxes; borders use strips. Shadows use element bounds. WebGL preview is estimated below the camera label. No scene canvas or world lighting effects; excluded effects are listed in audit.effectLayers.",
    coveragePolicy: COVERAGE_POLICY,
    audit: "Visible named HUD surfaces; excludes containment; intersection must exceed 16 CSS px².",
    performance: "Rendered frame deltas / browser wall time; longtask totals in ms; CDP LayoutDuration and RecalcStyleDuration are seconds.",
  },
};

async function section(name, session, fn) {
  const started = Date.now();
  try {
    if (skip.has(name)) report.findings.push(`UI_SKIP=${name}: not run.`);
    else await fn();
  } catch (e) {
    if (session.info.crashed || session.page.isClosed()) throw e;
    report.findings.push(`${name}: ${errorText(e)}`);
  } finally {
    console.log(`[${variant}] ${name} finished in ${((Date.now() - started) / 1000).toFixed(1)} s`);
  }
}

await mkdir(out, { recursive: true });
// Playwright creates its own short-lived Chromium profiles. Keep them in this run's evidence root.
process.env.TMP = process.env.TEMP = process.env.TMPDIR = out;
try {
  report.sources.workingHead = execFileSync("git", ["rev-parse", "HEAD"], { cwd: ROOT, encoding: "utf8", windowsHide: true }).trim();
} catch (e) {
  report.findings.push(`Could not read working tree HEAD: ${errorText(e)}`);
}
let server;
let browser;
let baseline;
async function recordAssetSnapshot(where) {
  try { report.assets[where] = await fingerprintAssets(server.url, baseline); }
  catch (e) { report.findings.push(`${where} asset fingerprint incomplete: ${errorText(e)}`); }
}
async function applyFault(page) {
  if (fault !== "drop-control") return;
  const removed = await page.evaluate(() => {
    const control = document.querySelector("#settingsBtn");
    control?.remove();
    return Boolean(control);
  });
  (report.faultEvents ??= []).push({ selector: "#settingsBtn", removed });
}
try {
  baseline = variant === "before" ? await readBaseline(resolve(process.env.UI_BASELINE_DIR ?? DEFAULT_BASELINE)) : null;
  if (baseline) report.sources.baseline = { directory: baseline.dir, commit: baseline.commit };
  server = await startServer(ROOT);
  console.log(`[${variant}] server health ready at ${server.url}`);
  await recordAssetSnapshot("start");
  browser = await launchBrowser(headed);
  const session = await openPage(browser, server.url, desktop.at(-1), false, baseline, report);
  console.log(`[${variant}] desktop READY in ${(session.info.loadMs / 1000).toFixed(1)} s`);
  if (!priorReport) await applyFault(session.page);
  if (priorReport) {
    for (const name of ["index.html", "game.styles.css", "game.bundle.js"]) {
      const earlier = priorReport.browser.desktop.assets[name]?.sha256;
      if (!earlier || session.info.assets[name]?.sha256 !== earlier) {
        throw new Error(`Cannot retry performance against different ${name} bytes; run the whole variant again.`);
      }
    }
    await section("perf", session, () => probePerformance(session, report, { fresh: true }));
    await session.context.close();
  } else {
    report.inventory = await pageInventory(session.page, OPTIONAL_UI);
    if (variant === "after") {
      for (const [selector, matches] of Object.entries(report.inventory.optional)) {
        if (!matches) report.findings.push(`Redesign UI not present at READY: ${selector}`);
      }
      const beforeFile = resolve(process.env.UI_BEFORE_REPORT ??
        join(ROOT, ".runtime-proof", "ui-redesign-dev", "before", "ui-redesign-before.json"));
      try {
        const before = JSON.parse((await readFile(beforeFile, "utf8")).replace(/^\uFEFF/, ""));
        if (before.variant !== "before" || !Array.isArray(before.inventory?.ids)) throw new Error("baseline inventory is invalid");
        const beforeIds = new Set(before.inventory.ids);
        const afterIds = new Set(report.inventory.ids);
        report.inventory.comparison = {
          beforeFile, missing: [...beforeIds].filter((id) => !afterIds.has(id)),
          added: [...afterIds].filter((id) => !beforeIds.has(id)),
        };
      } catch (e) {
        report.findings.push(`Before ID inventory not available during this run; compare the two reports later. ${errorText(e)}`);
      }
    }
    await waitFor(session.page, () => window.sim.fastFrameMetrics().renderedFrames > 4);
    if (faultOnly) {
      if (fault === "drop-control") await section("fault-control", session, () => probeFocusedControls(session, report, fault));
      else await section("fault-invariance", session, () => probeInvariance(session, report, false, fault));
    } else if (focus) {
      await section("focused-controls", session, () => probeFocusedControls(session, report, "instrument"));
    } else {
      const runControls = skip.has("parity") ? null : (page) => testPfSkip(page, report);
      await captureJourneys(session, desktop, report, out, skip, runControls);
      await resize(session, desktop.at(-1));
      await section("parity", session, () => probeControls(session, report));
      if (!report.controls["pf-skip"]) report.controls["pf-skip"] = {
        selector: "#pfSkipBtn", status: skip.has("pf") || skip.has("parity") ? "skipped" : "unreachable",
        reason: skip.has("pf") || skip.has("parity") ? "disabled by UI_SKIP" : "no verified active presentation",
      };
      await section("invariance", session, () => probeInvariance(session, report, skip.has("pf"), fault));
      await section("perf", session, () => probePerformance(session, report));
    }
    await session.context.close();
    if (skip.has("mobile") || faultOnly) skipCaptures(report, mobile, states, faultOnly ? "fault-only run" : "UI_SKIP=mobile");
    else {
      let mobileSession;
      try {
        mobileSession = await openPage(browser, server.url, mobile[0], true, baseline, report);
        console.log(`[${variant}] mobile READY in ${(mobileSession.info.loadMs / 1000).toFixed(1)} s`);
        await applyFault(mobileSession.page);
        await waitFor(mobileSession.page, () => window.sim.fastFrameMetrics().renderedFrames > 4);
        await captureJourneys(mobileSession, mobile, report, out, skip, null, focus);
      } catch (e) {
        if (report.browser.mobile?.crashed || !browser.isConnected()) throw e;
        const reason = `Mobile journey interrupted: ${errorText(e)}`;
        report.findings.push(reason);
        skipCaptures(report, mobile, states, reason);
      } finally { await mobileSession?.context.close().catch(() => {}); }
    }
  }
  report.completed = true;
} catch (e) {
  report.completed = false;
  report.crash = { reason: errorText(e), serverLog: server?.log() ?? null };
  console.error(`[${variant}] ${report.crash.reason}`);
  process.exitCode = 1;
} finally {
  await browser?.close().catch(() => {});
  if (server) await recordAssetSnapshot("end");
  await server?.stop().catch(() => {});
  skipCaptures(report, [...desktop, ...mobile], states, faultOnly ? "fault-only run" : focus ? "focused instrument run" :
    report.completed ? "state was not reached in the run" : "run interrupted");
  for (const file of ASSET_NAMES) {
    const hashes = { start: report.assets.start?.[file] ?? null, desktop: report.browser.desktop?.assets[file]?.sha256 ?? null,
      mobile: report.browser.mobile?.assets[file]?.sha256 ?? null, end: report.assets.end?.[file] ?? null };
    if (new Set(Object.values(hashes).filter(Boolean)).size > 1) {
      report.assets.drift.push({ file, hashes });
      report.findings.push(`Concurrent source change: ${file} differed across start, browser loads, or end.`);
    }
  }
  report.coverageSummary = summarizeCoverage(report.captures);
  report.elapsedMs = Date.now() - report.startedMs;
  report.generatedAt = new Date().toISOString();
  report.totals = {
    captured: Object.values(report.captures).filter((shot) => shot.status === "captured" && !shot.supplemental).length,
    desktop: Object.values(report.captures).filter((shot) => !shot.mobile && shot.status === "captured" && !shot.supplemental).length,
    mobile: Object.values(report.captures).filter((shot) => shot.mobile && shot.status === "captured" && !shot.supplemental).length,
    replay: Object.values(report.captures).filter((shot) => shot.evidence === "replay").length,
    controlFailures: Object.values(report.controls).filter((control) => ["unreachable", "failed"].includes(control.status)).length,
  };
  if (priorReport) {
    const retries = priorReport.performanceRetries ??= [];
    retries.push({
      startedAt: report.startedAt, elapsedMs: report.elapsedMs, browser: report.browser.desktop ?? null,
      windows: report.performance, findings: report.findings, errors: report.errors, crash: report.crash ?? null,
      command: `$env:UI_RETRY_PERF='1'; ${report.command}`,
    });
    if (report.completed) Object.assign(priorReport.performance, report.performance);
    await writeJson(file, priorReport);
    console.log(`[${variant}] retried performance (${Object.keys(report.performance).join(", ") || "no windows"}) in ${
      (report.elapsedMs / 1000).toFixed(1)} s: ${file}`);
  } else {
    await writeJson(file, report);
    console.log(`[${variant}] ${report.totals.desktop}/36 desktop, ${report.totals.mobile}/24 mobile; ${report.totals.replay} replay. ${
      (report.elapsedMs / 1000).toFixed(1)} s: ${file}`);
  }
}
