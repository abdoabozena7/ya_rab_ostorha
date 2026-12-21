// Live browser check: "+20 Pedestrians Ahead" inside the Al-Warraq "Prevent the Chain Reaction" scenario.
// Usage: node tools/verify-scenario-crowd-browser.mjs  (writes to PROVE_IT_OUTPUT_DIR or output/warraq-crowd/verify)
import { spawn } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import net from "node:net";
import { join, resolve } from "node:path";
import { chromium } from "playwright";

const ROOT = resolve(import.meta.dirname, "..");
const OUT = process.env.PROVE_IT_OUTPUT_DIR
  ? resolve(process.env.PROVE_IT_OUTPUT_DIR)
  : resolve(ROOT, "output", "warraq-crowd", "verify");
mkdirSync(OUT, { recursive: true });

const WARRAQ = "al-warraq-prevent-chain-reaction";
const SEEDS = ["warraq-crowd-01", "warraq-crowd-02", "warraq-crowd-03", "warraq-crowd-04", "warraq-crowd-05"];

const port = await new Promise((res, rej) => {
  const srv = net.createServer();
  srv.listen(0, "127.0.0.1", () => { const p = srv.address().port; srv.close(() => res(p)); });
  srv.on("error", rej);
});
const baseUrl = `http://127.0.0.1:${port}`;
const server = spawn("python", ["-m", "backend.threejs.server", "--host", "127.0.0.1", "--port", String(port)],
  { cwd: ROOT, stdio: "ignore" });

const checks = {};
const record = (name, pass, detail = {}) => { checks[name] = { pass: Boolean(pass), ...detail }; };
const pageErrors = [];
let browser = null;

// Steps a paused scenario to its horizon while measuring ego clearance to the added crowd and reading the decision trace.
async function runWithCrowd(page, { seed, systemId, spawnCrowd, initialWeaveInput = true }) {
  await page.evaluate(({ id, seed, systemId, initialWeaveInput }) => {
    const ei = window.sim.emergencyIntelligence;
    ei.resetMetro();
    ei.startScenario({ scenarioId: id, seed, systemId, paused: true, initialWeaveInput });
  }, { id: WARRAQ, seed, systemId, initialWeaveInput });
  let spawn = null;
  if (spawnCrowd) {
    await page.click("#emergencyCrowdBtn");
    spawn = await page.evaluate(() => window.sim.world.lastCrowdSpawn ?? null);
  }
  const label = spawnCrowd ? await page.textContent("#emergencyCrowdBtn") : null;
  return page.evaluate(({ ids, label, spawn }) => {
    const ei = window.sim.emergencyIntelligence;
    const w = window.sim.world;
    const idSet = new Set(ids);
    let minGap = Infinity;
    for (let i = 0; i < 700; i++) {
      if (ei.diagnostics()?.outcome?.done) break;
      ei.stepTicks(1);
      const p = w.player, s = Math.sin(p.heading), c = Math.cos(p.heading);
      for (const a of w.actors) {
        if (!idSet.has(a.id)) continue;
        const dx = a.x - p.x, dz = a.z - p.z;
        const gf = Math.max(0, Math.abs(dx * s + dz * c) - p.length / 2);
        const gl = Math.max(0, Math.abs(dx * c - dz * s) - p.width / 2);
        minGap = Math.min(minGap, Math.hypot(gf, gl) - (a.radius ?? 0.35));
      }
    }
    const d = ei.diagnostics();
    const frames = window.sim.world && d ? d.traceFrameCount : 0;
    let pedFrames = 0, maxPedTracks = 0, maxCandidateVruRisk = 0, selectedVruRiskMax = 0;
    for (let i = 0; i < frames; i++) {
      const f = ei.scrubTraceFrame(i);
      const peds = (f?.participants ?? []).filter((p) => p.kind === "pedestrian").length;
      if (peds > 0) pedFrames++;
      maxPedTracks = Math.max(maxPedTracks, peds);
      for (const cand of f?.candidates ?? []) maxCandidateVruRisk = Math.max(maxCandidateVruRisk, cand?.vruRisk ?? cand?.risk?.vruRisk ?? 0);
      selectedVruRiskMax = Math.max(selectedVruRiskMax, f?.selectedCandidate?.vruRisk ?? 0);
    }
    ei.scrubTraceFrame(-1);
    return {
      spawned: spawn?.spawned ?? 0, label, crowdAheadCount: w.crowdAheadCount ?? 0,
      minGapM: Number.isFinite(minGap) ? Number(minGap.toFixed(2)) : null,
      pedestrianContacts: d?.pedestrianContacts ?? null, outcomeText: document.getElementById("emergencyHudOutcome")?.textContent ?? null,
      outcome: d?.outcome ? { done: d.outcome.done, collisionFree: d.outcome.collisionFree, chain: d.outcome.chainReactionTriggered } : null,
      replans: d?.replanCount ?? null, traceFrames: frames, pedFrames, maxPedTracks,
      maxCandidateVruRisk: Number(maxCandidateVruRisk.toFixed(3)), selectedVruRiskMax: Number(selectedVruRiskMax.toFixed(3)),
    };
  }, { ids: spawn?.ids ?? [], label, spawn });
}

try {
  for (let i = 0; i < 120; i++) {
    try { if ((await fetch(`${baseUrl}/api/health`)).ok) break; } catch {}
    await new Promise((r) => setTimeout(r, 250));
  }
  browser = await chromium.launch({ headless: true, args: ["--use-gl=angle", "--enable-webgl", "--ignore-gpu-blocklist"] });
  const context = await browser.newContext({ viewport: { width: 1440, height: 860 } });
  const page = await context.newPage();
  page.setDefaultTimeout(90000);
  page.on("pageerror", (err) => pageErrors.push(String(err?.message ?? err)));
  await page.goto(baseUrl, { waitUntil: "domcontentloaded" });
  await page.waitForFunction(() => Boolean(window.sim?.emergencyIntelligence && window.sim?.emergencyModelsReady), null, { timeout: 180000 });
  await page.waitForFunction(() => window.sim?.startupDiagnostics?.phase === "ready", null, { timeout: 240000 });

  // 1. Real journey: Menu -> Chase -> Al-Warraq -> AI Survive, then the HUD button and the G key while it runs.
  await page.click("#cityTools > summary");
  await page.click("#pakoBtn");
  await page.waitForSelector("#pursuitSurviveScenario", { state: "visible" });
  await page.selectOption("#pursuitSurviveScenario", WARRAQ);
  await page.click("#pursuitSurviveBtn");
  await page.waitForSelector("#emergencyHudBar", { state: "visible" });
  const systemId = await page.inputValue("#emergencyBaselineSelect");
  const btn = page.locator("#emergencyCrowdBtn");
  const visibleAtLaunch = await btn.isVisible();
  const idle = (await btn.textContent())?.trim();
  await btn.click();
  const flash = (await btn.textContent())?.trim();
  const afterClick = await page.evaluate(() => ({ count: window.sim.world.crowdAheadCount, last: window.sim.world.lastCrowdSpawn?.spawned ?? 0 }));
  await page.screenshot({ path: join(OUT, "01-button-clicked.png") });
  await page.waitForTimeout(1900);
  const settledLabel = (await btn.textContent())?.trim();
  await page.keyboard.press("KeyG");
  const afterKey = await page.evaluate(() => ({ count: window.sim.world.crowdAheadCount, last: window.sim.world.lastCrowdSpawn?.spawned ?? 0 }));
  const uiCtx = await page.evaluate(() => document.body.dataset.uiContext);
  await page.waitForTimeout(1200);
  await page.screenshot({ path: join(OUT, "02-crowd-ahead-live.png") });
  record("ui-button-and-g-key-spawn-ahead", visibleAtLaunch && idle === "+20 Pedestrians Ahead" && afterClick.last === 20 &&
    afterClick.count === 20 && flash === "20 Walking Ahead!" && settledLabel === `+20 Pedestrians Ahead (${afterClick.count})` && afterKey.last > 0 &&
    afterKey.count > afterClick.count, { systemId, idle, flash, settledLabel, afterClick, afterKey, uiCtx });

  // 2. The live AI perceives and plans around the crowd on several seeds (deterministic paused stepping).
  const runs = [];
  for (const seed of SEEDS) runs.push({ seed, ...(await runWithCrowd(page, { seed, systemId, spawnCrowd: true })) });
  await page.screenshot({ path: join(OUT, "03-seed-run-end.png") });
  record("ai-tracks-pedestrians-in-its-decisions", runs.every((r) => r.spawned === 20 && r.pedFrames > 0 && r.maxPedTracks >= 3 && r.maxCandidateVruRisk > 0),
    { runs: runs.map(({ seed, spawned, pedFrames, traceFrames, maxPedTracks, maxCandidateVruRisk, selectedVruRiskMax, replans }) =>
      ({ seed, spawned, pedFrames, traceFrames, maxPedTracks, maxCandidateVruRisk, selectedVruRiskMax, replans })) });
  record("no-pedestrian-contact-and-scenario-still-solved", runs.every((r) => r.pedestrianContacts === 0 && r.minGapM > 0.3 &&
    r.outcome?.done && r.outcome.collisionFree && !r.outcome.chain && !/Pedestrian contact/.test(r.outcomeText ?? "")),
    { runs: runs.map(({ seed, minGapM, pedestrianContacts, outcome, outcomeText }) => ({ seed, minGapM, pedestrianContacts, outcome, outcomeText })) });

  // 3. Reference without the crowd (same seeds): the planner's decisions change once people are present.
  const plain = [];
  for (const seed of SEEDS) plain.push({ seed, ...(await runWithCrowd(page, { seed, systemId, spawnCrowd: false })) });
  // Ambient City pedestrians can appear in a few frames on some seeds, so compare against that baseline per seed.
  record("crowd-changes-ai-planning", runs.every((r, i) => r.pedFrames >= 2 * plain[i].pedFrames + 20) &&
    runs.some((r, i) => r.replans !== plain[i].replans),
    { replansWithCrowd: runs.map((r) => r.replans), replansWithout: plain.map((r) => r.replans),
      pedFramesWithCrowd: runs.map((r) => r.pedFrames), pedFramesWithout: plain.map((r) => r.pedFrames) });

  // 4. Negative control: a pedestrian forced onto the bonnet with no AI must be reported as a contact.
  const forced = await page.evaluate(({ id }) => {
    const ei = window.sim.emergencyIntelligence;
    ei.resetMetro();
    ei.startScenario({ scenarioId: id, seed: "warraq-crowd-01", systemId: "no-intervention", paused: true });
    window.sim.spawnCrowdAhead(20);
    const w = window.sim.world;
    const ids = new Set(w.lastCrowdSpawn?.ids ?? []);
    const victim = w.actors.find((a) => ids.has(a.id));
    const p = w.player;
    victim.x = p.x + Math.sin(p.heading) * (p.length / 2 + 0.1);
    victim.z = p.z + Math.cos(p.heading) * (p.length / 2 + 0.1);
    ei.stepTicks(3);
    return { contacts: ei.diagnostics()?.pedestrianContacts ?? 0 };
  }, { id: WARRAQ });
  await page.waitForTimeout(300);
  const forcedText = await page.textContent("#emergencyHudOutcome");
  const forcedTone = await page.getAttribute("#emergencyHudOutcome", "data-tone");
  await page.screenshot({ path: join(OUT, "04-negative-control-contact.png") });
  record("negative-control-contact-is-reported", forced.contacts >= 1 && /Pedestrian contact/.test(forcedText ?? "") && forcedTone === "danger",
    { forced, forcedText, forcedTone });

  // 5. A fresh scenario start clears the contact report.
  await page.evaluate(({ id }) => window.sim.emergencyIntelligence.startScenario({ scenarioId: id, seed: "warraq-crowd-02", paused: true }), { id: WARRAQ });
  await page.waitForTimeout(300);
  const freshText = await page.textContent("#emergencyHudOutcome");
  const freshContacts = await page.evaluate(() => window.sim.emergencyIntelligence.diagnostics()?.pedestrianContacts);
  record("new-run-clears-contact-report", freshContacts === 0 && !/Pedestrian contact/.test(freshText ?? ""), { freshText, freshContacts });

  record("no-page-errors", pageErrors.length === 0, { pageErrors });
  await context.close();
} catch (error) {
  record("harness", false, { error: String(error?.stack ?? error) });
} finally {
  await browser?.close().catch(() => {});
  server.kill();
}

const failed = Object.entries(checks).filter(([, c]) => !c.pass).map(([k]) => k);
const report = { outcome: failed.length ? "SCENARIO_CROWD_FAILED" : "SCENARIO_CROWD_VERIFIED", failed, at: new Date().toISOString(), checks };
writeFileSync(join(OUT, "scenario-crowd-report.json"), `${JSON.stringify(report, null, 2)}\n`);
console.log(JSON.stringify(report, null, 2));
if (failed.length) process.exitCode = 1;
