import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { action, animationFrames, closeDetails, errorText, resize, screenshot, visible } from "./ui-redesign-browser.mjs";
import { auditUi, GROUPS } from "./ui-redesign-audit.mjs";

export const PF_SCENARIO = { scenarioId: "uncertain-erratic-weaver", seed: "pf-live-01",
  systemId: "parallel-futures-v1", initialWeaveInput: false, paused: true };
export const INTERVENTION = { scenarioId: "rapidly-closing-gap", seed: "ui-redesign-01",
  systemId: "selected-multistep-decision-model", initialWeaveInput: true, paused: true };
export const TOOLS = "#cityTools";
export const PF_STATES = { exploration: "pf-exploration", selection: "pf-selection" };
const INTERVENTION_LIMIT = 180;
const SURVIVE = "relentless-gauntlet";

export async function waitFor(page, fn, arg, timeout = 20_000) {
  const handle = await page.waitForFunction(fn, arg, { timeout });
  try { return await handle.jsonValue(); } finally { await handle.dispose(); }
}

export async function resetCity(page) {
  await page.evaluate(() => {
    const sim = window.sim;
    if (sim.world.environment !== "metro") throw new Error("Return to the City before resetting");
    // Every journey starts from the vehicle the page loaded with, so an earlier control test cannot leak state.
    window.__uiInitialVehicle ??= sim.world.player.vehicleModel ?? null;
    if ((sim.world.player.vehicleModel ?? null) !== window.__uiInitialVehicle && window.__uiInitialVehicle) {
      sim.carAction("player-vehicle", window.__uiInitialVehicle);
    }
    sim.parallelFutures.setMode("off");
    sim.emergencyIntelligence.resetMetro();
    sim.setChaseCameraStyle("follow");
  });
}

export async function startEmergency(page, options, mode = "off") {
  const result = await page.evaluate(({ opts, pfMode }) => {
    const sim = window.sim;
    sim.parallelFutures.setMode(pfMode);
    return sim.emergencyIntelligence.startScenario(opts);
  }, { opts: options, pfMode: mode });
  if (!result?.ok) throw new Error(`Emergency scenario did not start: ${JSON.stringify(result)}`);
  return result;
}

export async function startChase(page, survive = false) {
  await waitFor(page, () => window.sim.defaultChaseReady, null, 120_000);
  // Chase toggles its panel; open it only when closed (identical precondition for both builds).
  if (await page.locator("#pakoBtn").getAttribute("aria-expanded") !== "true") await action(page, "#pakoBtn");
  if (survive) await action(page, "#pursuitSurviveScenario", (loc) => loc.selectOption(SURVIVE));
  const start = survive ? "#pursuitSurviveBtn" : "#pursuitRunBtn";
  // The start buttons stay disabled until the shipped chase checkpoint is attached to the panel.
  await waitFor(page, (sel) => document.querySelector(sel)?.disabled === false, start, 120_000);
  await action(page, start);
  await closeDetails(page, TOOLS);
  await waitFor(page, (expectSurvive) => {
    const sim = window.sim;
    const run = sim.world.pursuit;
    return run?.phase === "running" && (expectSurvive ? Boolean(run.survive) : run.cityChase && !run.survive);
  }, survive);
  if (survive) await waitFor(page, () => !window.sim.surviveIntro?.active, null, 45_000);
}

export async function startSelfDriving(page) {
  let method = "self-driving button";
  let toolbarError;
  let revealSteps;
  const route = () => window.sim.world.mode === "auto" && window.sim.world.destination && window.sim.world.player.path.length;
  try {
    revealSteps = await action(page, "#selfDrivingBtn");
    await waitFor(page, route, null, 2500).catch(() => {});
  }
  catch (e) { toolbarError = errorText(e); }
  await closeDetails(page, TOOLS);
  if (!await page.evaluate(route)) {
    method = "phone destination";
    await action(page, "#phoneToggleBtn");
    for (let i = 0; i < Math.min(5, await page.locator("#phonePlaces button").count()); i++) {
      await action(page, `#phonePlaces button:nth-of-type(${i + 1})`);
      if (await page.evaluate(route)) break;
    }
    if (await visible(page, "#inGamePhone")) await action(page, "#phoneToggleBtn");
    await closeDetails(page, TOOLS);
  }
  await waitFor(page, route);
  await page.evaluate(() => window.sim.pause(false));
  return { navigation: { method, toolbarError, revealSteps } };
}

export function readState() {
  const sim = window.sim;
  const world = sim.world;
  const d = sim.emergencyIntelligence.diagnostics();
  const pf = sim.parallelFutures.frame();
  const c = sim.cairoChaosState();
  const isVisible = (selector) => Boolean(document.querySelector(selector)?.checkVisibility({
    opacityProperty: true, visibilityProperty: true,
  }));
  return {
    environment: world.environment, tick: world.tick, seed: world.config.seed, mode: world.mode,
    player: { x: world.player.x, z: world.player.z, speedMps: world.player.speed, model: world.player.vehicleModel ?? null },
    destination: world.destination?.id ?? world.destination?.name ?? null, routePoints: world.player.path?.length ?? 0,
    pursuit: world.pursuit ? {
      phase: world.pursuit.phase, chase: Boolean(world.pursuit.cityChase), patrols: world.pursuit.patrols?.length ?? null,
      scenario: world.pursuit.survive?.scenarioId ?? null, seed: world.pursuit.survive?.seed ?? null,
    } : null,
    introActive: Boolean(sim.surviveIntro?.active),
    chaos: c ? { active: c.active, intensity: c.intensity, driver: c.driverMode } : null,
    emergency: d ? {
      active: d.active, scenario: d.scenarioId, seed: d.seed, authority: d.authority, fsm: d.fsmState,
      strategy: d.selectedStrategyId, system: d.systemId, traceFrames: d.traceFrameCount,
    } : null,
    pf: pf?.active ? {
      traceId: pf.traceId, mode: pf.mode, phase: pf.phase, progress: pf.phaseProgress,
      simScale: sim.parallelFutures.presentation().simScale, selectedId: pf.selectedId,
      candidateCount: pf.candidates?.length ?? 0, hudText: sim.parallelFutures.hud().text,
      ghosts: pf.candidates?.filter((candidate) => candidate.visible).length ?? 0,
      selectedVisible: Boolean(pf.candidates?.some((candidate) =>
        candidate.id === pf.selectedId && candidate.visible && candidate.revealVerdict)),
    } : null,
    ui: {
      chase: isVisible("#chaseBar"), chaos: isVisible("#chaosBar"), emergency: isVisible("#emergencyHudBar"),
      futures: isVisible("#pfHud"), decision: isVisible("#inspectorPanel"), neural: isVisible("#neuralNetPanel"),
      director: isVisible("#directorPanel"), settings: isVisible("#settingsPanel"), training: isVisible("#pakoTrain"),
      loadingStatus: document.querySelector("#loadingStatus")?.textContent?.trim().slice(0, 250) ?? null,
      pauseLabel: document.querySelector("#pauseBtn")?.textContent?.trim() ?? null,
    },
  };
}

function stateOracle(state, evidence) {
  const s = evidence.state;
  const pfOkay = (phase) => s.pf?.phase === phase && s.pf?.simScale === 0 && s.pf?.ghosts > 0;
  return {
    manual: () => s.environment === "metro" && s.mode === "manual" && s.player.speedMps > 0.25,
    "self-driving": () => s.environment === "metro" && s.mode === "auto" && Boolean(s.destination) && s.routePoints > 0,
    chase: () => s.pursuit?.phase === "running" && s.pursuit.chase && !s.pursuit.scenario,
    "cairo-traffic": () => s.chaos?.active === true,
    "ai-survive": () => s.pursuit?.phase === "running" && s.pursuit.scenario === SURVIVE && !s.introActive,
    emergency: () => s.emergency?.active === true,
    "pf-exploration": () => pfOkay("exploration"),
    "pf-selection": () => pfOkay("selection") && s.pf.selectedVisible,
    decision: () => s.ui.decision,
    "neural-net": () => s.ui.neural,
    director: () => s.ui.director,
    settings: () => s.ui.settings && s.environment === "metro",
    training: () => s.ui.settings && s.ui.training && s.environment === "lab",
  }[state]();
}

export function captureKey(state, viewport) { return `${state}__${viewport.id}`; }

export function noteCapture(report, state, viewport, status, reason, extra = {}) {
  const key = captureKey(state, viewport);
  report.captures[key] = { state, viewport: viewport.id, group: GROUPS[state],
    mobile: viewport.mobile, supplemental: state === "training", status, reason, ...extra };
}

async function capture(session, viewport, state, report, out, meta = {}) {
  await resize(session, viewport);
  const page = session.page;
  let pre = await page.evaluate(readState);
  if (!stateOracle(state, { state: pre }) && ["decision", "neural-net", "director", "settings", "training"].includes(state)) {
    await animationFrames(page, 3);
    pre = await page.evaluate(readState);
  }
  if (!stateOracle(state, { state: pre })) {
    noteCapture(report, state, viewport, "failed", "state oracle was not satisfied before capture", { observed: pre });
    return false;
  }
  // Capture before the slower DOM audit. Live PF uses the game's Pause hook to hold the proven frame.
  const shot = await screenshot(session);
  const post = await page.evaluate(readState);
  if (!stateOracle(state, { state: post }) || pre.pf?.phase !== post.pf?.phase &&
      Object.values(PF_STATES).includes(state)) {
    noteCapture(report, state, viewport, "failed", "the target state ended during screenshot capture", { observed: pre, post });
    return false;
  }
  const { audit, coverage, viewport: layoutViewport, context } = await auditUi(page, viewport);
  const key = captureKey(state, viewport);
  const path = `${key}.png`;
  if (shot.data.length < 24 || shot.data.subarray(1, 4).toString() !== "PNG") throw new Error(`${path}: invalid PNG data`);
  const png = { width: shot.data.readUInt32BE(16), height: shot.data.readUInt32BE(20), bytes: shot.data.length, method: shot.method };
  await writeFile(join(out, path), shot.data);
  noteCapture(report, state, viewport, "captured", null, {
    evidence: pre.pf?.mode === "replay" ? "replay" : "live",
    path, observed: pre, endTick: post.tick, png, coverage, audit, layoutViewport, context, ...meta,
  });
  return true;
}

export function skipCaptures(report, viewports, states, reason) {
  for (const viewport of viewports) {
    for (const state of states) {
      if (!report.captures[captureKey(state, viewport)]) noteCapture(report, state, viewport, "skipped", reason);
    }
  }
}

async function captureGroup(session, viewports, state, report, out, run, options = {}) {
  const { page } = session;
  const start = Date.now();
  try {
    if (viewports[0].mobile) await resize(session, viewports[0]);
    const details = await run();
    await animationFrames(page, 1);
    for (const viewport of viewports) {
      try {
        await capture(session, viewport, state, report, out, details);
      } catch (e) {
        if (session.info.crashed || page.isClosed()) throw e;
        noteCapture(report, state, viewport, "failed", errorText(e));
      }
    }
  } catch (e) {
    if (session.info.crashed || page.isClosed()) throw e;
    for (const viewport of viewports) {
      if (!report.captures[captureKey(state, viewport)]) noteCapture(report, state, viewport, "failed", errorText(e));
    }
  } finally {
    await options.cleanup?.();
    report.journeys.push({ state, mobile: viewports[0].mobile, durationMs: Date.now() - start });
    const results = viewports.map((v) => report.captures[captureKey(state, v)]);
    const failure = results.find((result) => result?.status === "failed");
    console.log(`[${report.variant}] ${state} ${viewports[0].mobile ? "mobile" : "desktop"}: ${
      results.filter((result) => result?.status === "captured").length}/${viewports.length}, ${
      ((Date.now() - start) / 1000).toFixed(1)} s${failure ? ` (${failure.reason})` : ""}`);
  }
}

async function waitForPhase(page, phase, mode, pauseAtFrame, timeout) {
  return waitFor(page, ({ phase, mode, freeze }) => {
    const sim = window.sim;
    const frame = sim.parallelFutures.frame();
    if (frame?.mode !== mode || frame.phase !== phase || frame.phaseProgress < 0.08 ||
        !frame.traceId || !frame.candidates?.some((candidate) => candidate.visible) ||
        sim.parallelFutures.presentation().simScale !== 0) return false;
    if (freeze) sim.pause(true);
    return { traceId: frame.traceId, phase, mode, tick: sim.world.tick };
  }, { phase, mode, freeze: pauseAtFrame }, timeout);
}

async function pendingTrace(page) {
  return page.evaluate(() => {
    const feed = window.sim.parallelFutures.feed();
    return feed?.majorEvents?.[0]?.traceId ?? feed?.latestTrace?.traceId ?? null;
  });
}

async function captureFutures(session, viewports, report, out, testSkip) {
  const { page } = session;
  const started = Date.now();
  const { exploration, selection } = PF_STATES;
  const attempt = { mobile: viewports[0].mobile, scenario: PF_SCENARIO, evidence: {}, liveFailures: [], replayFailures: [] };
  report.futuresAttempts.push(attempt);
  let stage;
  let throttle = false;
  try {
    if (viewports[0].mobile) await resize(session, viewports[0]);
    await resetCity(page);
    await startEmergency(page, PF_SCENARIO, "cinematic");
    attempt.throttleDispatch = await page.evaluate(() => {
      const sim = window.sim;
      const start = sim.world.tick;
      sim.step(24);
      return { relativeTick: sim.world.tick - start, absoluteTick: sim.world.tick, code: "KeyW" };
    });
    await animationFrames(page);
    await page.keyboard.down("KeyW");
    throttle = true;
    await animationFrames(page, 1);
    await page.evaluate(() => window.sim.pause(false));
    stage = "exploration";
    attempt.evidence.exploration = await waitForPhase(page, stage, "cinematic", true, 65_000);
    await page.keyboard.up("KeyW");
    throttle = false;
    for (const viewport of viewports) {
      await capture(session, viewport, exploration, report, out, { pausedCheckpoint: true });
    }
    stage = "selection";
    await page.evaluate(() => window.sim.pause(false));
    attempt.evidence.selection = await waitForPhase(page, stage, "cinematic", true, 22_000);
    for (const viewport of viewports) {
      await capture(session, viewport, selection, report, out, { pausedCheckpoint: true });
    }
    if (testSkip) await testSkip(page);
  } catch (e) {
    if (session.info.crashed || page.isClosed()) throw e;
    attempt.liveFailures.push({ stage: stage ?? "setup", reason: errorText(e) });
  } finally {
    if (throttle) await page.keyboard.up("KeyW").catch(() => {});
    await page.evaluate(() => window.sim.pause(true));
  }

  const needsReplay = Object.entries(PF_STATES).flatMap(([phase, state]) => viewports
    .filter((viewport) => report.captures[captureKey(state, viewport)]?.status !== "captured")
    .map((viewport) => ({ phase, state, viewport })));
  if (needsReplay.length) {
    let traceId = await pendingTrace(page);
    if (!traceId && attempt.throttleDispatch) {
      // This remains a real trace from World.step(), not a synthetic presentation fixture.
      traceId = await page.evaluate(() => {
        const sim = window.sim;
        sim.emergencyIntelligence.stepTicks(120);
        const feed = sim.parallelFutures.feed();
        return feed?.majorEvents?.[0]?.traceId ?? feed?.latestTrace?.traceId ?? null;
      });
    }
    attempt.replayTraceId = traceId;
    for (const { phase, state, viewport } of needsReplay) {
      try {
        if (!traceId) throw new Error("no recorded trace available in the staged scenario");
        await resize(session, viewport);
        const started = await page.evaluate((id) => {
          window.sim.parallelFutures.setMode("cinematic");
          return window.sim.parallelFutures.replay(id, "long");
        }, traceId);
        if (!started) throw new Error("the game rejected the replay trace");
        await waitForPhase(page, phase, "replay", false, 24_000);
        const captured = await capture(session, viewport, state, report, out, { fallback: "live phase could not be captured" });
        if (!captured) attempt.replayFailures.push({ state, viewport: viewport.id, reason: report.captures[captureKey(state, viewport)].reason });
        if (captured && testSkip && !report.controls["pf-skip"]) await testSkip(page);
      } catch (e) {
        if (session.info.crashed || page.isClosed()) throw e;
        const reason = errorText(e);
        attempt.replayFailures.push({ state, viewport: viewport.id, reason });
        noteCapture(report, state, viewport, "failed", reason);
      }
    }
  }
  await page.evaluate(() => {
    window.sim.parallelFutures.setMode("off");
    window.sim.emergencyIntelligence.stopScenario();
  });
  attempt.durationMs = Date.now() - started;
  console.log(`[${report.variant}] Parallel Futures ${attempt.mobile ? "mobile" : "desktop"}: ${
    viewports.map((v) => Object.values(PF_STATES).map((state) => report.captures[captureKey(state, v)]?.evidence ?? "missing").join("/")).join(", ")}`);
}

export async function captureJourneys(session, viewports, report, out, skip, testSkip, onlySelfDriving = false) {
  const { page } = session;
  const group = (name, fn, cleanup) => captureGroup(session, viewports, name, report, out, fn, { cleanup });
  if (onlySelfDriving) {
    for (const viewport of viewports) {
      await resize(session, viewport);
      if (await page.evaluate(() => window.sim.world.mode) === "auto") await action(page, "#aiToggleBtn");
      await groupSelfDriving([viewport]);
    }
    return;
  }
  async function groupSelfDriving(views = viewports) {
    return captureGroup(session, views, "self-driving", report, out, () => startSelfDriving(page));
  }
  await group("manual", async () => {
    await page.evaluate(() => window.sim.pause(false));
    const before = await page.evaluate(readState);
    await page.evaluate(() => document.activeElement?.blur?.());
    await page.keyboard.down("KeyW");
    await waitFor(page, (tick) => window.sim.world.tick > tick && window.sim.world.player.speed > 2, before.tick);
    return { input: "KeyW held through capture", initialTick: before.tick, initialSpeedMps: before.player.speedMps };
  }, () => page.keyboard.up("KeyW").catch(() => {}));
  await groupSelfDriving();
  await group("chase", async () => {
    await startChase(page);
    if (await visible(page, "#pursuitPanelHost")) await action(page, "#pakoBtn");
    await closeDetails(page, TOOLS);
  });
  await group("cairo-traffic", async () => {
    await action(page, "#cairoChaosBtn");
    await closeDetails(page, TOOLS);
    await waitFor(page, () => window.sim.cairoChaosState()?.active);
  });
  await group("ai-survive", async () => {
    await startChase(page, true);
    await waitFor(page, () => {
      const sim = window.sim;
      if (sim.surviveIntro?.active || sim.world.pursuit?.phase !== "running") return false;
      sim.pause(true);
      return true;
    });
    return { pausedCheckpoint: true };
  });
  await group("emergency", async () => {
    const launch = await startEmergency(page, INTERVENTION);
    const reached = await page.evaluate((limit) => {
      const sim = window.sim;
      let n = 0;
      let d = sim.emergencyIntelligence.diagnostics();
      while (n < limit && d?.active && !d.outcome?.done && !(d.authority > 0)) {
        d = sim.emergencyIntelligence.stepTicks(1);
        n++;
      }
      return { steppedTicks: n, authority: d?.authority ?? null };
    }, INTERVENTION_LIMIT);
    if (!await visible(page, "#emergencyHudBar")) report.findings.push("Emergency active without a visible #emergencyHudBar.");
    if (!(reached.authority > 0)) report.findings.push(`Emergency authority never became positive after ${reached.steppedTicks} ticks.`);
    return { pausedCheckpoint: true, scenario: launch.scenarioId, ...reached };
  });
  await group("decision", async () => {
    const trigger = await visible(page, "#emergencyHudBar") ? "#emergencyTraceBtn" : "#inspectorBtn";
    await action(page, trigger);
    await closeDetails(page, TOOLS);
  });
  await page.keyboard.press("Escape").catch(() => {});
  if (skip.has("pf")) skipCaptures(report, viewports, Object.values(PF_STATES), "UI_SKIP=pf");
  else await captureFutures(session, viewports, report, out, testSkip);

  await group("neural-net", async () => {
    await page.evaluate(() => window.sim.emergencyIntelligence.stopScenario());
    await action(page, "#neuralNetBtn");
    await closeDetails(page, TOOLS);
  });
  await group("director", async () => {
    if (await visible(page, "#neuralNetPanel")) await action(page, "#neuralNetClose");
    await action(page, "#directorViewBtn");
    await closeDetails(page, TOOLS);
  });
  await group("settings", async () => {
    if (await visible(page, "#directorPanel")) await action(page, "#directorCloseBtn");
    await action(page, "#settingsBtn");
    await closeDetails(page, TOOLS);
  });
  await group("training", async () => {
    if (await visible(page, "#settingsPanel")) await action(page, "#closeSettings");
    await action(page, "#pakoBtn");
    await action(page, "#pako-training");
    await closeDetails(page, TOOLS);
  });
  if (await visible(page, "#directorPanel")) await action(page, "#directorCloseBtn").catch(() => {});
  if (await visible(page, "#settingsPanel")) await action(page, "#closeSettings").catch(() => {});
  if (await page.evaluate(() => window.sim.world.environment) === "lab") await action(page, "#labBtn").catch(() => {});
  await closeDetails(page, TOOLS).catch(() => {});
}
