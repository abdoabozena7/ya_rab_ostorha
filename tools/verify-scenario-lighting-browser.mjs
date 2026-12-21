// Live browser check for the Al-Warraq "Prevent the Chain Reaction" scenario lighting.
// Usage: node tools/verify-scenario-lighting-browser.mjs  (writes to PROVE_IT_OUTPUT_DIR or output/warraq-lighting/verify)
import { spawn } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import net from "node:net";
import { join, resolve } from "node:path";
import { chromium } from "playwright";

const ROOT = resolve(import.meta.dirname, "..");
const OUT = process.env.PROVE_IT_OUTPUT_DIR
  ? resolve(process.env.PROVE_IT_OUTPUT_DIR)
  : resolve(ROOT, "output", "warraq-lighting", "verify");
mkdirSync(OUT, { recursive: true });

const WARRAQ = "al-warraq-prevent-chain-reaction";
const SEED = "warraq-light-01";
const STORAGE_KEY = "ya-rab-ostorha:scenario-lighting-v1";

const port = await new Promise((res, rej) => {
  const srv = net.createServer();
  srv.listen(0, "127.0.0.1", () => { const p = srv.address().port; srv.close(() => res(p)); });
  srv.on("error", rej);
});
const baseUrl = `http://127.0.0.1:${port}`;
const server = spawn("python", ["-m", "backend.threejs.server", "--host", "127.0.0.1", "--port", String(port)],
  { cwd: ROOT, stdio: "ignore" });

const checks = {};
const record = (name, pass, detail) => { checks[name] = { pass: Boolean(pass), ...detail }; };
const near = (a, b, eps = 0.05) => Number.isFinite(a) && Math.abs(a - b) <= eps;

async function frameMetrics(page, name) {
  const buf = await page.screenshot({ path: join(OUT, `${name}.png`) });
  return page.evaluate(async (b64) => {
    const img = new Image();
    img.src = `data:image/png;base64,${b64}`;
    await img.decode();
    const c = document.createElement("canvas");
    c.width = img.width; c.height = img.height;
    const g = c.getContext("2d");
    g.drawImage(img, 0, 0);
    // Central street area, clear of the HUD strips and corner widgets.
    const x0 = Math.round(img.width * 0.2), y0 = Math.round(img.height * 0.25);
    const d = g.getImageData(x0, y0, Math.round(img.width * 0.5), Math.round(img.height * 0.5)).data;
    let sum = 0, dark = 0, n = 0;
    for (let i = 0; i < d.length; i += 4) {
      const l = 0.2126 * d[i] + 0.7152 * d[i + 1] + 0.0722 * d[i + 2];
      sum += l; if (l < 60) dark++; n++;
    }
    return { meanLuma: Number((sum / n).toFixed(2)), darkFraction: Number((dark / n).toFixed(4)) };
  }, buf.toString("base64"));
}

const lightingDiag = (page) => page.evaluate(() => window.sim.scenarioLighting.diagnostics());
const settle = (page, ms = 1200) => page.waitForTimeout(ms);

async function openLightingPanel(page) {
  await page.locator("#emergencyLightingOptions > summary").click({ timeout: 10000 });
}

async function bootPage(context) {
  const page = await context.newPage();
  page.setDefaultTimeout(90000);
  page.on("pageerror", (err) => pageErrors.push(String(err?.message ?? err)));
  await page.goto(baseUrl, { waitUntil: "domcontentloaded" });
  await page.waitForFunction(() => Boolean(window.sim?.emergencyIntelligence && window.sim?.emergencyModelsReady), null, { timeout: 180000 });
  await page.waitForFunction(() => window.sim?.startupDiagnostics?.phase === "ready", null, { timeout: 240000 });
  return page;
}

async function runToDone(page, scenarioId) {
  return page.evaluate(({ scenarioId, seed }) => {
    const ei = window.sim.emergencyIntelligence;
    ei.resetMetro();
    ei.startScenario({ scenarioId, seed, systemId: "selected-multistep-decision-model", paused: true });
    for (let i = 0; i < 700; i++) {
      if (ei.diagnostics()?.outcome?.done) break;
      ei.stepTicks(1);
    }
    const d = ei.diagnostics();
    return {
      outcome: d?.outcome ?? null,
      replanCount: d?.replanCount ?? null,
      traceFrameCount: d?.traceFrameCount ?? null,
      fsmStateTicks: d?.fsmSummary?.stateTicks ?? null,
      selectedStrategyId: d?.selectedStrategyId ?? null,
    };
  }, { scenarioId, seed: SEED });
}

const pageErrors = [];
let browser = null;
try {
  for (let i = 0; i < 120; i++) {
    try { if ((await fetch(`${baseUrl}/api/health`)).ok) break; } catch {}
    await new Promise((r) => setTimeout(r, 250));
  }
  browser = await chromium.launch({ headless: true, args: ["--use-gl=angle", "--enable-webgl", "--ignore-gpu-blocklist"] });
  const context = await browser.newContext({ viewport: { width: 1440, height: 860 } });
  let page = await bootPage(context);

  const cityBase = await lightingDiag(page);
  record("city-before-scenario-unchanged", !cityBase.activeScenarioId && cityBase.exposureScale === 1 && !cityBase.panelVisible &&
    near(cityBase.atmosphere?.sunElevationDeg, 32.2, 0.3), { cityBase: { ...cityBase, atmosphere: undefined, sunElevationDeg: cityBase.atmosphere?.sunElevationDeg, sunIntensity: cityBase.atmosphere?.sunIntensity, hemiIntensity: cityBase.atmosphere?.hemiIntensity } });

  // 1. Real UI journey: Menu -> Chase -> AI Survive scenario -> AI Survive.
  await page.click("#cityTools > summary");
  await page.click("#pakoBtn");
  await page.waitForSelector("#pursuitSurviveScenario", { state: "visible" });
  await page.selectOption("#pursuitSurviveScenario", WARRAQ);
  await page.click("#pursuitSurviveBtn");
  await page.waitForSelector("#emergencyHudBar", { state: "visible" });
  await settle(page);
  const uiLaunch = await lightingDiag(page);
  const defaults = await page.evaluate((id) => window.sim.scenarioLighting.defaults(id), WARRAQ);
  record("ui-launch-applies-scenario-lighting", uiLaunch.activeScenarioId === WARRAQ && uiLaunch.panelVisible &&
    near(uiLaunch.atmosphere?.sunElevationDeg, defaults.sunElevationDeg, 0.3) && near(uiLaunch.atmosphere?.sunIntensity, defaults.sunIntensity) &&
    near(uiLaunch.atmosphere?.hemiIntensity, defaults.ambient) && near(uiLaunch.exposureScale, defaults.exposure / 100, 1e-6),
    { sunElevationDeg: uiLaunch.atmosphere?.sunElevationDeg, sunIntensity: uiLaunch.atmosphere?.sunIntensity, hemiIntensity: uiLaunch.atmosphere?.hemiIntensity, exposureScale: uiLaunch.exposureScale, roadHeading: uiLaunch.roadHeading });
  await page.screenshot({ path: join(OUT, "01-ui-launch.png") });

  // The real-time run soon enters the Parallel Futures cinematic view; Lighting must stay reachable there.
  await page.waitForFunction(() => document.body.dataset.uiContext === "cinematic", null, { timeout: 20000 }).catch(() => {});
  const cinematicCtx = await page.evaluate(() => document.body.dataset.uiContext);
  await openLightingPanel(page).catch(() => {});
  const cinematicPanelOpen = await page.locator("#emergencyLightingOptions[open] #scenarioLighting-sunElevationDeg").isVisible();
  const optionsHidden = !(await page.locator("#emergencyHudOptions > summary").isVisible());
  await page.screenshot({ path: join(OUT, "01b-cinematic-lighting-panel.png") });
  record("lighting-reachable-during-cinematic", cinematicCtx === "cinematic" && cinematicPanelOpen && optionsHidden,
    { cinematicCtx, cinematicPanelOpen, optionsHidden });
  await page.evaluate(() => { document.getElementById("emergencyLightingOptions").open = false; });

  // 2. Same paused frame: shadow-heavy original-equivalent lighting vs the new default.
  await page.evaluate(({ id, seed }) => {
    const ei = window.sim.emergencyIntelligence;
    ei.startScenario({ scenarioId: id, seed, paused: true });
    ei.stepTicks(40);
  }, { id: WARRAQ, seed: SEED });
  const heading = (await lightingDiag(page)).roadHeading;
  // Original profile: sun offset [112, 74, -36] (azimuth -17.8 deg, elevation 32.2 deg), 3.18 sun, 0.72 sky, exposure 1.
  const originalDirection = await page.evaluate((h) => {
    const travelAz = Math.atan2(Math.cos(h), Math.sin(h)) * 180 / Math.PI;
    let rel = Math.atan2(-36, 112) * 180 / Math.PI - travelAz - 180;
    rel = ((rel + 540) % 360) - 180;
    return Math.round(rel);
  }, heading);
  await page.evaluate(({ id, rel }) => window.sim.scenarioLighting.set(id, {
    sunDirectionDeg: rel, sunElevationDeg: 32, sunIntensity: 3.18, sunWarmth: 50, ambient: 0.72, shadowLift: 0, exposure: 100,
  }), { id: WARRAQ, rel: originalDirection });
  await settle(page);
  const before = await frameMetrics(page, "02-original-equivalent");
  await page.evaluate((id) => window.sim.scenarioLighting.reset(id), WARRAQ);
  await settle(page);
  const after = await frameMetrics(page, "03-new-default");
  record("default-is-clearly-brighter", after.darkFraction < before.darkFraction * 0.5 && after.meanLuma > before.meanLuma,
    { originalDirection, before, after });

  // 3. HUD Lighting panel at scenario start (before Parallel Futures takes the cinematic view).
  await page.evaluate(({ id, seed }) => window.sim.emergencyIntelligence.startScenario({ scenarioId: id, seed, paused: true }), { id: WARRAQ, seed: SEED });
  await settle(page);
  const startDefault = await frameMetrics(page, "04a-start-default");
  await openLightingPanel(page);
  await page.waitForSelector("#scenarioLighting-sunElevationDeg", { state: "visible" });
  const setSlider = (id, value) => page.evaluate(([id, value]) => {
    const el = document.getElementById(id);
    el.value = String(value);
    el.dispatchEvent(new Event("input", { bubbles: true }));
  }, [id, value]);
  await setSlider("scenarioLighting-sunElevationDeg", 45);
  await setSlider("scenarioLighting-sunDirectionDeg", 90);
  await setSlider("scenarioLighting-sunIntensity", 4.5);
  await settle(page);
  const slid = await lightingDiag(page);
  const panelText = await page.textContent("#emergencyLightingSliders");
  record("sliders-drive-live-lighting", near(slid.atmosphere?.sunElevationDeg, 45, 0.3) && slid.settings.sunDirectionDeg === 90 &&
    near(slid.atmosphere?.sunIntensity, 4.5) && panelText.includes("45°") && panelText.includes("4.50"),
    { sunElevationDeg: slid.atmosphere?.sunElevationDeg, sunIntensity: slid.atmosphere?.sunIntensity, sunOffset: slid.sunOffset });
  await page.screenshot({ path: join(OUT, "04-panel-sliders.png") });
  await page.click("#emergencyLightingOptions > summary");
  await settle(page, 400);
  const slidMetrics = await frameMetrics(page, "04b-side-sun");
  record("side-sun-casts-more-shadow-than-default", slidMetrics.darkFraction > startDefault.darkFraction, { side: slidMetrics, defaultFrame: startDefault });

  // 4. Persistence across reload.
  const stored = await page.evaluate((key) => JSON.parse(localStorage.getItem(key) ?? "{}"), STORAGE_KEY);
  await page.close();
  page = await bootPage(context);
  await page.evaluate(({ id, seed }) => window.sim.emergencyIntelligence.startScenario({ scenarioId: id, seed, paused: true }), { id: WARRAQ, seed: SEED });
  await settle(page);
  const reloaded = await lightingDiag(page);
  record("settings-persist-after-reload", stored?.[WARRAQ]?.sunElevationDeg === 45 && reloaded.settings.sunElevationDeg === 45 &&
    near(reloaded.atmosphere?.sunElevationDeg, 45, 0.3), { stored: stored?.[WARRAQ], reloaded: reloaded.settings });

  // 5. Reset button restores defaults.
  await openLightingPanel(page);
  await page.click("#emergencyLightingReset");
  await settle(page);
  const afterReset = await lightingDiag(page);
  const sliderAfterReset = await page.inputValue("#scenarioLighting-sunElevationDeg");
  record("reset-restores-defaults", JSON.stringify(afterReset.settings) === JSON.stringify(defaults) &&
    Number(sliderAfterReset) === defaults.sunElevationDeg && near(afterReset.atmosphere?.sunElevationDeg, defaults.sunElevationDeg, 0.3),
    { settings: afterReset.settings });

  // 6. Scenario behaviour is identical under extreme lighting (display only).
  const runDefault = await runToDone(page, WARRAQ);
  await page.evaluate((id) => window.sim.scenarioLighting.set(id, {
    sunDirectionDeg: 135, sunElevationDeg: 12, sunIntensity: 0.6, ambient: 2.4, shadowLift: 100, exposure: 175, sunWarmth: 100,
  }), WARRAQ);
  const runExtreme = await runToDone(page, WARRAQ);
  await page.evaluate((id) => window.sim.scenarioLighting.reset(id), WARRAQ);
  record("scenario-outcome-unchanged", runDefault.outcome?.done === true &&
    JSON.stringify(runDefault) === JSON.stringify(runExtreme), { runDefault, runExtreme });

  // 7. Negative controls: another scenario, ending the mode, and a night profile.
  await page.evaluate(() => {
    const ei = window.sim.emergencyIntelligence;
    ei.resetMetro();
    ei.startScenario({ scenarioId: "al-warraq-multi-threat", seed: "warraq-light-b", paused: true });
  });
  await settle(page);
  const other = await lightingDiag(page);
  record("other-scenario-not-relit", other.activeScenarioId === null && other.exposureScale === 1 && !other.panelVisible &&
    near(other.atmosphere?.sunElevationDeg, cityBase.atmosphere?.sunElevationDeg, 0.01) &&
    near(other.atmosphere?.sunIntensity, cityBase.atmosphere?.sunIntensity, 1e-6), { other: { sunElevationDeg: other.atmosphere?.sunElevationDeg, sunIntensity: other.atmosphere?.sunIntensity } });

  await page.evaluate(({ id, seed }) => window.sim.emergencyIntelligence.startScenario({ scenarioId: id, seed, paused: true }), { id: WARRAQ, seed: SEED });
  await settle(page);
  const relit = await lightingDiag(page);
  await page.click("#emergencyStopBtn");
  await settle(page);
  const ended = await lightingDiag(page);
  record("end-mode-restores-city-lighting", relit.activeScenarioId === WARRAQ && ended.activeScenarioId === null &&
    !ended.panelVisible && ended.exposureScale === 1 &&
    near(ended.atmosphere?.sunElevationDeg, cityBase.atmosphere?.sunElevationDeg, 0.01) &&
    near(ended.atmosphere?.sunIntensity, cityBase.atmosphere?.sunIntensity, 1e-6) &&
    near(ended.atmosphere?.hemiIntensity, cityBase.atmosphere?.hemiIntensity, 1e-6) && ended.sunColorHex === cityBase.sunColorHex,
    { ended: { sunElevationDeg: ended.atmosphere?.sunElevationDeg, sunIntensity: ended.atmosphere?.sunIntensity, hemiIntensity: ended.atmosphere?.hemiIntensity } });
  await page.screenshot({ path: join(OUT, "05-after-end-mode.png") });

  await page.evaluate(({ id, seed }) => {
    window.sim.setVisualCandidate("cairo-noir-rain-2am");
    window.sim.emergencyIntelligence.startScenario({ scenarioId: id, seed, paused: true });
  }, { id: WARRAQ, seed: SEED });
  await settle(page);
  const night = await lightingDiag(page);
  await page.evaluate(() => window.sim.setVisualCandidate("cairo-golden-drive"));
  record("night-profile-left-untouched", night.activeScenarioId === WARRAQ && night.exposureScale === 1 &&
    (night.atmosphere?.sunIntensity ?? 9) < 1, { night: { sunIntensity: night.atmosphere?.sunIntensity, sunElevationDeg: night.atmosphere?.sunElevationDeg } });

  record("no-page-errors", pageErrors.length === 0, { pageErrors });
  await context.close();
} catch (error) {
  record("harness", false, { error: String(error?.stack ?? error) });
} finally {
  await browser?.close().catch(() => {});
  server.kill();
}

const failed = Object.entries(checks).filter(([, c]) => !c.pass).map(([k]) => k);
const report = { outcome: failed.length ? "SCENARIO_LIGHTING_FAILED" : "SCENARIO_LIGHTING_VERIFIED", failed, at: new Date().toISOString(), checks };
writeFileSync(join(OUT, "scenario-lighting-report.json"), `${JSON.stringify(report, null, 2)}\n`);
console.log(JSON.stringify(report, null, 2));
if (failed.length) process.exitCode = 1;
