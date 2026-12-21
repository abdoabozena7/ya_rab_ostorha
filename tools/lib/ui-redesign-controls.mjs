import { setTimeout as sleep } from "node:timers/promises";
import { action, animationFrames, clickControl, closeDetails, errorText, measureWindow, reveal, visible } from "./ui-redesign-browser.mjs";
import { compareSequences } from "./ui-redesign-audit.mjs";
import { INTERVENTION, resetCity, startEmergency, TOOLS, waitFor } from "./ui-redesign-journeys.mjs";

const speed = () => window.sim.vehicleSpeed.get();
const emergency = () => {
  const d = window.sim.emergencyIntelligence.diagnostics();
  return { active: Boolean(d?.active), system: d?.systemId, seed: d?.seed, replays: d?.replayHistory?.length ?? 0 };
};
const chaos = () => {
  const c = window.sim.cairoChaosState();
  return { active: Boolean(c?.active), driver: c?.driverMode, intensity: c?.intensity, request: c?.request ?? null };
};
const mode = () => window.sim.world.mode;
const atmosphere = () => ({
  id: window.sim.egyptNoirDiagnostics().activeCandidate,
  daylight: document.querySelector("#daylightToggleBtn")?.getAttribute("aria-pressed") ?? null,
});
const city = () => window.sim.world.environment;
const select = (value) => (loc) => loc.selectOption(value);
const close = async (page, selector, trigger) => {
  if (await visible(page, selector)) await action(page, trigger);
  await closeDetails(page, TOOLS);
};
const PANELS = [
  ["phone", "#phoneToggleBtn", "#inGamePhone"],
  ["car-sense", "#driveSenseBtn", "#driveSense"],
  ["neural-net", "#neuralNetBtn", "#neuralNetPanel", "#neuralNetClose"],
  ["director", "#directorViewBtn", "#directorPanel", "#directorCloseBtn"],
  ["settings", "#settingsBtn", "#settingsPanel", "#closeSettings"],
  ["inspector", "#inspectorBtn", "#inspectorPanel", "#closeInspector"],
  ["car", "#carToggleBtn", "#carPanel", "#carCloseBtn"],
  ["people", "#peopleToggleBtn", "#peoplePanel", "#peopleCloseBtn"],
  ["camera-screen", "#cameraScreenToggleBtn", "#cameraScreen", "#cameraScreenCloseBtn"],
  ["experiments", "#streetPursuitBtn", "#pursuitPanelHost"],
  ["chase-menu", "#pakoBtn", "#pursuitPanelHost"],
];
const KEY_PANELS = [["KeyP", "#inGamePhone", "#phoneToggleBtn"],
  ["KeyU", "#neuralNetPanel", "#neuralNetClose"], ["KeyM", "#directorPanel", "#directorCloseBtn"]];
async function observeUntil(item, observe, oracle, dispatchedAt, timeout, dispatch) {
  item.oracleTimeoutMs = timeout;
  const timer = new AbortController();
  const expired = sleep(timeout, { timedOut: true }, { signal: timer.signal });
  try {
    while (true) {
      const observed = await Promise.race([observe().then((after) => ({ after })), expired]);
      if (observed.timedOut) break;
      item.after = observed.after;
      if (oracle(item.after, item.before)) {
        item.actionable = true;
        item.status = "passed";
        item.handlerLatencyMs = Math.round(performance.now() - dispatchedAt);
        return;
      }
      if ((await Promise.race([sleep(100, {}), expired])).timedOut) break;
    }
    item.status = "failed";
    item.reason = dispatch ? `Trusted click could not be confirmed: ${dispatch}` : "observable outcome did not occur before the oracle timeout";
  } finally { timer.abort(); }
}

async function check(page, report, key, {
  selector, observe, expected, oracle, perform = clickControl, optional = false, observeTimeout = 1500,
}) {
  const item = report.controls[key] = { selector, expected, reachable: false, actionable: false, revealSteps: [], revealCost: 0,
    handlerLatencyMs: null };
  try {
    item.before = await observe();
    const { target, reachable, steps, reason, diagnostic } = await reveal(page, selector);
    Object.assign(item, { reachable, revealSteps: steps, revealCost: steps.length, reason, diagnostic });
    if (!reachable) {
      item.status = optional && reason === "missing" ? "not-applicable" : "unreachable";
      return item;
    }
    const start = performance.now();
    let mayHaveClicked = false;
    try {
      const method = await perform(target);
      item.dispatch = typeof method === "string" ? method : "playwright";
      item.actionable = true;
    } catch (e) {
      item.dispatchError = errorText(e);
      mayHaveClicked = /performing click action|waiting for scheduled navigations/.test(String(e?.message ?? e));
    }
    item.dispatchMs = Math.round(performance.now() - start);
    if (item.dispatchError && !mayHaveClicked) {
      item.status = "failed";
      item.reason = item.dispatchError;
      return item;
    }
    await observeUntil(item, observe, oracle, start, observeTimeout, item.dispatchError);
    return item;
  } catch (e) {
    item.status = "failed";
    item.reason = errorText(e);
    return item;
  }
}

async function probePanel(page, report, key, selector, target, optional = false) {
  return check(page, report, key, {
    selector, expected: `${target} opens`, observe: () => visible(page, target),
    oracle: (after, before) => after && !before, optional, observeTimeout: key === "director" ? 60_000 : 10_000,
  });
}

async function neutralShortcut(page) {
  await closeDetails(page, TOOLS);
  if (await visible(page, "#studioCloseBtn")) await action(page, "#studioCloseBtn");
  for (const [,, panel, closer] of PANELS.filter(([, , , closer]) => closer)) {
    if (await visible(page, panel)) await action(page, closer);
  }
  if (await visible(page, "#inGamePhone")) await action(page, "#phoneToggleBtn");
  if (await visible(page, "#driveSense")) await action(page, "#driveSenseBtn");
  if (await visible(page, "#pursuitPanelHost")) {
    const trigger = page.locator('#pakoBtn[aria-expanded="true"], #streetPursuitBtn[aria-expanded="true"]').first();
    if (await trigger.count()) await action(page, `#${await trigger.getAttribute("id")}`);
  }
  if (await visible(page, "#vehicleSpeedPanel")) await action(page, "#vehicleSpeedHudToggle");
  if (await visible(page, "#stopChaseBtn")) await action(page, "#stopChaseBtn");
  await closeDetails(page, TOOLS);
  return page.evaluate(() => {
    document.activeElement?.blur?.();
    const el = document.activeElement;
    return {
      focusedTag: el?.tagName ?? null, focusedId: el?.id || null,
      editing: Boolean(el?.matches("input,select,textarea,[contenteditable=true]")),
      inSettings: Boolean(el?.closest("#settingsPanel:not([hidden])")),
      inMenu: Boolean(el?.closest("#cityTools[open]")),
      pursuing: window.sim.world.pursuit?.phase === "running",
    };
  });
}

async function checkKey(page, report, key, observe, expected, oracle, code = key) {
  const item = report.controls[key] = {
    selector: null, key: code, expected, reachable: true, actionable: false, revealSteps: [], revealCost: 0,
    handlerLatencyMs: null,
  };
  try {
    item.precondition = await neutralShortcut(page);
    if (item.precondition.editing || item.precondition.inSettings || item.precondition.inMenu ||
        (code === "KeyP" && item.precondition.pursuing)) throw new Error("Shortcut precondition not reached");
    item.before = await observe();
    const start = performance.now();
    await page.keyboard.press(code);
    item.actionable = true;
    await observeUntil(item, observe, oracle, start, code === "KeyM" ? 60_000 : 10_000);
  } catch (e) {
    item.reason = errorText(e);
    item.status = "failed";
  }
}

async function runKeyPanels(page, report, closePanel) {
  for (const [key, target, trigger] of KEY_PANELS) {
    await checkKey(page, report, key, () => visible(page, target), `${target} opens`, (after, before) => after && !before);
    await closePanel(target, trigger);
  }
}

async function runLab(page, report, { previews = false } = {}) {
  const observe = () => page.evaluate(city);
  const labButton = (key, before, after) => check(page, report, key, {
    selector: "#labBtn", observe, expected: `${before} becomes ${after}`,
    oracle: (a, b) => a === after && b === before, observeTimeout: 30_000,
  });
  if (previews) {
    await labButton("lab", "metro", "lab");
    await closeDetails(page, TOOLS);
    await check(page, report, "lab-survive-preview", {
      selector: "#labAiSurviveBtn", observe, expected: "Lab opens a separate survival preview",
      oracle: (after, before) => before === "lab" && after === "survive-preview", observeTimeout: 8000,
    });
    await check(page, report, "lab-next-seed", {
      selector: "#labAiSurviveNextSeedBtn", expected: "preview uses a fresh survival seed",
      observe: () => page.evaluate(() => window.sim.world.pursuit?.survive?.seed ?? null),
      oracle: (after, before) => Boolean(after) && after !== before, observeTimeout: 8000,
    });
    if (await visible(page, "#settingsPanel")) await action(page, "#closeSettings");
    if (await observe() === "survive-preview") {
      await action(page, "#labBtn");
      await waitFor(page, () => window.sim.world.environment === "lab", null, 8000);
    }
  } else await labButton("lab", "metro", "lab");
  // Vision opens its own environment, so test Return before visiting Vision.
  await labButton("lab-return", "lab", "metro");
  await closeDetails(page, TOOLS);
  if (!previews) return;
  if (await observe() === "metro") {
    await action(page, "#labBtn");
    await waitFor(page, () => window.sim.world.environment === "lab", null, 8000);
  }
  await probePanel(page, report, "vision-lab", "#visionToggleBtn", "#visionPanel");
  if (await observe() === "vision" && await visible(page, "#visionReturnBtn")) {
    await action(page, "#visionReturnBtn");
    await waitFor(page, () => window.sim.world.environment === "metro", null, 8000);
  }
  if (await observe() !== "metro") await action(page, "#labBtn");
}

export async function probeFocusedControls(session, report, scope) {
  const { page } = session;
  for (const [key, selector, target, closer] of PANELS.filter(([key]) =>
    scope === "drop-control" ? key === "settings" : ["car-sense", "director", "settings"].includes(key))) {
    await probePanel(page, report, key, selector, target);
    if (scope !== "drop-control") await close(page, target, closer ?? selector);
  }
  if (scope === "drop-control") return;
  await runKeyPanels(page, report, (target, trigger) => close(page, target, trigger));
  await runLab(page, report);
}

export async function testPfSkip(page, report) {
  await check(page, report, "pf-skip", {
    selector: "#pfSkipBtn", expected: "director reports a skipped active presentation",
    observe: () => page.evaluate(() => {
      const { phase, skipped } = window.sim.parallelFutures.director();
      return { phase, skipped };
    }),
    oracle: (after, before) => before.phase !== "idle" && before.skipped === false && after.skipped === true,
  });
}

export async function probeControls(session, report) {
  const { page } = session;
  const ev = (fn) => () => page.evaluate(fn);
  const live = (key, selector, fn, expected, oracle, perform, observeTimeout) =>
    check(page, report, key, { selector, observe: ev(fn), expected, oracle, perform, observeTimeout });
  const panel = (key, selector, target, optional) => probePanel(page, report, key, selector, target, optional);
  const cleanup = async (fn) => {
    try { await fn(); } catch (e) { report.findings.push(`Parity setup/cleanup: ${errorText(e)}`); }
  };
  const clearPanel = (target, trigger) => cleanup(() => close(page, target, trigger));
  const original = await page.evaluate(speed);
  if (await page.evaluate(city) !== "metro") await page.evaluate(() => window.sim.activate("metro"));
  await resetCity(page);
  await panel("city-menu", "#cityTools > summary", "#cityToolItems");
  await closeDetails(page, TOOLS);
  for (const [key, selector, target, closer] of PANELS) {
    await panel(key, selector, target);
    await clearPanel(target, closer ?? selector);
  }
  await runKeyPanels(page, report, clearPanel);
  await checkKey(page, report, "KeyL", ev(atmosphere), "daylight aria-pressed flips",
    (after, before) => after.daylight !== null && after.daylight !== before.daylight);
  await live("daylight", "#daylightToggleBtn", atmosphere, "daylight aria-pressed flips",
    (after, before) => after.daylight !== null && after.daylight !== before.daylight);
  for (const id of ["zamalek-crisp-morning", "mokattam-sunset-contra", "cairo-noir-rain-2am", "cairo-golden-drive"]) {
    await closeDetails(page, TOOLS);
    await live(`atmosphere:${id}`, `[data-atmosphere-preset="${id}"]`, atmosphere, `active atmosphere is ${id}`,
      (after, before) => after.id === id && before.id !== id);
  }
  await closeDetails(page, TOOLS);

  await panel("speed-popover", "#vehicleSpeedHudToggle", "#vehicleSpeedPanel", true);
  await clearPanel("#vehicleSpeedPanel", "#vehicleSpeedHudToggle");
  for (const value of [1, 1.45, 2, 2.5]) {
    const preset = `[data-speed-preset="${value}"]`;
    await live(`speed-preset:${value}`, `.driving-hud ${preset}, #vehicleSpeedPanel ${preset}`, speed,
      `vehicle speed scale becomes ${value}`, (after, before) => after.scale === value && before.scale !== value);
    if (await visible(page, "#vehicleSpeedHudToggle") && await visible(page, "#vehicleSpeedPanel")) {
      await cleanup(() => action(page, "#vehicleSpeedHudToggle"));
    }
  }
  await live("speed-scope", "#vehicleSpeedScopeBtn", speed, "scope switches all/player without changing scale",
    (after, before) => after.scope !== before.scope && after.scale === before.scale);
  for (const [label, key, bound, edge] of [["min", "Home", 0.75, "BracketLeft"], ["max", "End", 3, "BracketRight"]]) {
    await live(`speed-slider:${label}`, "#vehicleSpeedRange", speed, `range ${key} sets scale ${bound}`,
      (after, before) => after.scale === bound && after.scale !== before.scale, (loc) => loc.press(key));
    if (await visible(page, "#vehicleSpeedPanel")) await cleanup(() => action(page, "#vehicleSpeedHudToggle"));
    else if (await visible(page, "#aiToggleBtn")) await page.locator("#aiToggleBtn").focus();
    await checkKey(page, report, `${edge}:bound`, ev(speed), `scale stays inside bound ${bound}`,
      (after, before) => after.scale === bound && before.scale === bound, edge);
  }
  await checkKey(page, report, "BracketLeft", ev(speed), "scale decreases by 0.15",
    (after, before) => Math.abs(after.scale - (before.scale - 0.15)) < 1e-8);
  await checkKey(page, report, "BracketRight", ev(speed), "scale increases by 0.15",
    (after, before) => Math.abs(after.scale - (before.scale + 0.15)) < 1e-8);
  await page.evaluate((opts) => window.sim.vehicleSpeed.set(opts), { scale: original.scale, scope: original.scope });

  await live("camera-preview", "#cameraBtn", () => window.sim.renderDiagnostics().previewActive,
    "WebGL front preview toggles", (after, before) => after !== before);
  if (report.controls["camera-preview"].actionable) await cleanup(() => action(page, "#cameraBtn"));
  await live("camera-style", "#chaseCamBtn", () => window.sim.chaseCameraStyle, "follow/chasing camera changes",
    (after, before) => ["follow", "chasing"].includes(after) && after !== before);
  await live("pause", "#pauseBtn", () => document.querySelector("#pauseBtn")?.textContent?.trim() ?? null,
    "paused Resume becomes Pause", (after, before) => before === "Resume" && after === "Pause");
  await page.evaluate(() => window.sim.pause(true));
  // Loading the other vehicle model can take several seconds on a cold cache.
  await live("switch-car", "#switchCarBtn", () => window.sim.world.player.vehicleModel ?? null,
    "stopped player changes vehicle model", (after, before) => after !== before, undefined, 20_000);
  if (report.controls["switch-car"].status === "passed") await cleanup(() => action(page, "#switchCarBtn"));
  await closeDetails(page, TOOLS);
  await live("self-driving", "#selfDrivingBtn", mode, "manual becomes auto", (after, before) => after === "auto" && before === "manual");
  await live("drive-toggle", "#aiToggleBtn", mode, "auto becomes manual", (after, before) => before === "auto" && after === "manual");

  await resetCity(page);
  await cleanup(async () => {
    // Chase toggles its panel; open it only when it is not already open (same rule for both builds).
    if (await page.locator("#pakoBtn").getAttribute("aria-expanded") !== "true") await action(page, "#pakoBtn");
    await live("chase-start", "#pursuitRunBtn", () => ({
      phase: window.sim.world.pursuit?.phase ?? null, cityChase: Boolean(window.sim.world.pursuit?.cityChase),
    }), "live City pursuit running", (after) => after.phase === "running" && after.cityChase);
    await closeDetails(page, TOOLS);
  });
  await live("chase-crowd", "#spawnCrowdAheadBtn", () => window.sim.nitroStatus().lastCrowdSpawn ?? null,
    "spawned pedestrians ahead of the actual car", (after, before) => after?.spawned > 0 && JSON.stringify(after) !== JSON.stringify(before));
  await live("chase-stop", "#stopChaseBtn", () => window.sim.world.pursuit?.phase ?? null, "ends a running chase",
    (after, before) => before === "running" && after !== "running");

  await resetCity(page);
  await cleanup(async () => {
    // Chase toggles its panel; open it only when it is not already open (same rule for both builds).
    if (await page.locator("#pakoBtn").getAttribute("aria-expanded") !== "true") await action(page, "#pakoBtn");
    await action(page, "#pursuitSurviveScenario", select("relentless-gauntlet"));
    await live("survive-start", "#pursuitSurviveBtn", () => ({
      phase: window.sim.world.pursuit?.phase ?? null, scenario: window.sim.world.pursuit?.survive?.scenarioId ?? null,
    }), "running Relentless Gauntlet siege", (after, before) => after.phase === "running" &&
      after.scenario === "relentless-gauntlet" && before.phase !== "running");
    await closeDetails(page, TOOLS);
  });
  await resetCity(page);
  await live("chaos-start", "#cairoChaosBtn", chaos, "Cairo Traffic becomes active",
    (after, before) => after.active && !before.active);
  await closeDetails(page, TOOLS);
  await live("chaos-intensity", "#chaosIntensitySelect", chaos, "active intensity becomes normal",
    (after, before) => after.active && after.intensity === "normal" && before.intensity !== "normal", select("normal"));
  await live("chaos-driver", "#chaosDriverBtn", chaos, "live driver mode changes",
    (after, before) => after.active && after.driver !== before.driver);
  for (const [id, kind] of [["Ghorz", "ghorz"], ["Lane", "lane-change"], ["Accident", "accident"]]) {
    await live(`chaos-event:${kind}`, `#chaosTrigger${id}Btn`, chaos, `engine records a new ${kind} request`,
      (after, before) => after.request?.kind === kind && after.request.id !== before.request?.id);
  }
  await live("chaos-stop", "#stopChaosBtn", chaos, "ends active Cairo Traffic",
    (after, before) => !after.active && before.active);
  await resetCity(page);
  try {
    const launch = await startEmergency(page, INTERVENTION);
    const active = await page.evaluate(emergency);
    const hud = await visible(page, "#emergencyHudBar");
    report.controls["emergency-start"] = {
      selector: null, reachable: true, actionable: Boolean(launch.ok), revealCost: 0, revealSteps: [],
      expected: "public scenario start activates the real emergency and displays its HUD",
      after: { ...active, hud }, status: active.active && hud ? "passed" : "failed",
    };
  } catch (e) {
    report.controls["emergency-start"] = { status: "failed", reason: errorText(e) };
  }
  await live("emergency-system", "#emergencyBaselineSelect", emergency, "real session changes to no-intervention",
    (after, before) => after.active && after.system === "no-intervention" && after.system !== before.system &&
      after.seed === before.seed, select("no-intervention"));
  await live("pf-presentation", "#pfPresentationMode", () => window.sim.parallelFutures.mode,
    "actual Futures mode becomes compact", (after, before) => after === "compact" && after !== before, select("compact"));
  await live("emergency-replay", "#emergencyReplayBtn", emergency, "same seed/system and an extra replay entry",
    (after, before) => after.active && after.seed === before.seed && after.system === before.system && after.replays > before.replays);
  await panel("emergency-inspect", "#emergencyTraceBtn", "#inspectorPanel");
  await page.keyboard.press("Escape");
  await live("emergency-stop", "#emergencyStopBtn", emergency, "stops active emergency diagnostics",
    (after, before) => !after.active && before.active);

  await runLab(page, report, { previews: true });
}

function tickSample(advance) {
  const sim = window.sim;
  const d = advance ? sim.emergencyIntelligence.stepTicks(1) : sim.emergencyIntelligence.diagnostics();
  const { tick, mode, input, player } = sim.world;
  const control = (obj) => obj ? {
    steer: obj.steer ?? null, targetSpeed: obj.targetSpeed ?? null, throttle: obj.throttle ?? null,
    brake: obj.brake ?? null, coast: obj.coasting ?? null, gear: obj.gear ?? null,
    decelerationMps2: obj.decelerationMps2 ?? null,
  } : null;
  return {
    tick, hash: sim.parallelFutures.tickHash(),
    controls: { mode, input: control(input), playerSteer: player.steer ?? null, playerReason: player.reason ?? null,
      human: control(d?.displayFrame?.humanCommand), applied: control(d?.displayFrame?.appliedCommand) },
    emergency: { fsmState: d?.fsmState ?? null, authority: d?.authority ?? null, selectedStrategyId: d?.selectedStrategyId ?? null },
  };
}

const togglePairs = [
  { selector: "#cityTools > summary", target: "#cityToolItems" },
  { selector: "#vehicleSpeedHudToggle", target: "#vehicleSpeedPanel", optional: true },
  { selector: "#neuralNetBtn", target: "#neuralNetPanel", closer: "#neuralNetClose" },
  { selector: "#settingsBtn", target: "#settingsPanel", closer: "#closeSettings" },
  { selector: "#directorViewBtn", target: "#directorPanel", closer: "#directorCloseBtn" },
  { selector: "#inspectorBtn", target: "#inspectorPanel" },
  { selector: "#emergencyHudOptions > summary", target: "#emergencyHudOptions[open]", optional: true },
  { selector: "#pfHudDetails > summary", target: "#pfHudDetails[open]", optional: true, needsPf: true },
];

async function openToggle(page, spec, settleMs = 0) {
  const { selector, target, closer, optional } = spec;
  try {
    if (optional && !await page.locator(selector).count()) return { selector, status: "not-applicable" };
    if (await visible(page, target)) await action(page, closer ?? selector);
    const steps = await action(page, selector);
    if (settleMs) {
      await waitFor(page, (target) => Boolean(document.querySelector(target)?.checkVisibility({
        opacityProperty: true, visibilityProperty: true,
      })), target, settleMs).catch(() => {});
    }
    const opened = await visible(page, target);
    const context = await page.evaluate(() => document.body.dataset.uiContext ?? null);
    return { selector, status: opened ? "opened" : "failed", opened, context, revealCost: steps.length };
  } catch (e) {
    return { selector, status: "failed", reason: errorText(e) };
  }
}

async function finishToggle(page, spec, result) {
  try {
    if (await visible(page, spec.target)) await action(page, spec.closer ?? spec.selector);
    const closed = !await visible(page, spec.target);
    await closeDetails(page, TOOLS);
    return { ...result, closed, status: result.opened ? (closed ? "passed" : "failed") : result.status };
  } catch (e) {
    return { ...result, status: "failed", reason: errorText(e) };
  }
}

async function runToggle(page, spec) {
  return finishToggle(page, spec, await openToggle(page, spec));
}

export async function probeInvariance(session, report, omitPf = false, fault = null) {
  const { page } = session;
  const settings = { ...INTERVENTION, systemId: "parallel-futures-v1" };
  const sequences = [];
  const toggles = [];
  const faultCommands = [];
  const steps = 48;
  for (const withUi of [false, true]) {
    await resetCity(page);
    await startEmergency(page, settings, "off");
    const samples = [await page.evaluate(tickSample, false)];
    let active = null;
    for (let n = 1; n <= steps; n++) {
      const spec = withUi && n % 6 === 1 ? togglePairs[Math.floor(n / 6)] : null;
      if (spec) {
        let result;
        if (spec.needsPf && omitPf) result = { selector: spec.selector, status: "skipped" };
        else if (spec.needsPf && await page.locator(spec.selector).count()) {
          // A real recorded decision makes the disclosure reachable without advancing the paused World.
          const replay = await page.evaluate(() => {
            const pf = window.sim.parallelFutures;
            const feed = pf.feed();
            const id = feed?.majorEvents?.[0]?.traceId ?? feed?.latestTrace?.traceId;
            if (!id) return false;
            pf.setMode("cinematic");
            return pf.replay(id, "long");
          });
          const ready = replay && await waitFor(page, (selector) => Boolean(
            window.sim.parallelFutures.frame()?.mode === "replay" &&
            document.querySelector(selector)?.checkVisibility({ opacityProperty: true, visibilityProperty: true }),
          ), spec.selector, 15_000).catch(() => false);
          result = ready ? await openToggle(page, spec, 4000) : {
            selector: spec.selector, status: "unreachable", reason: "no recorded trace at this paused step",
          };
          if (replay && !ready) result.reason = "the recorded replay did not expose the Futures disclosure";
        } else result = await openToggle(page, spec, 4000);
        active = { spec, result, openedBeforeStep: n, stepsVisible: [] };
        if (fault === "sim-perturb") {
          const command = { type: "drive", targetSpeed: 3, steer: 0.2 };
          const accepted = await page.evaluate((cmd) => window.sim.command(cmd), command);
          faultCommands.push({ step: n, ...command, accepted });
        }
      }
      samples.push(await page.evaluate(tickSample, true));
      if (active?.result.opened && await visible(page, active.spec.target)) active.stepsVisible.push(n);
      if (active && n % 6 === 3) {
        const { spec, result, openedBeforeStep, stepsVisible } = active;
        const finished = await finishToggle(page, spec, result);
        if (spec.needsPf) await page.evaluate(() => window.sim.parallelFutures.setMode("off"));
        toggles.push({ ...finished, openedBeforeStep, closedAfterStep: n, stepsVisible });
        active = null;
      }
    }
    sequences.push(samples);
  }
  const nonAdvancing = sequences.flatMap((samples, sequence) => samples.flatMap((sample, index) =>
    index > 0 && sample.tick !== samples[index - 1].tick + 1 ? [{ sequence, index, tick: sample.tick }] : []));
  const result = nonAdvancing.length ? { status: "invalid-tick-progress", firstDivergence: nonAdvancing[0] } :
    compareSequences(sequences[0], sequences[1]);
  // Hash equality alone is not evidence that the planned disclosures were actually exercised.
  const incomplete = toggles.filter(({ status, stepsVisible }) => status !== "not-applicable" &&
    (status !== "passed" || !stepsVisible.length));
  report.invariance = {
    settings, steps, controls: "World input, player steer/reason, and the latest public trace's human/applied commands",
    noUi: sequences[0], withUi: sequences[1], toggles, result, uiExerciseComplete: !incomplete.length, faultCommands,
  };
}

export async function probePerformance(session, report, { fresh = false } = {}) {
  const { page } = session;
  if (!fresh) await resetCity(page);
  await closeDetails(page, TOOLS);
  for (const [panel, closer] of [["#directorPanel", "#directorCloseBtn"], ["#neuralNetPanel", "#neuralNetClose"],
    ["#settingsPanel", "#closeSettings"]]) {
    if (await visible(page, panel)) await action(page, closer);
  }
  await page.keyboard.press("Escape");
  await action(page, "canvas.scene");
  await page.evaluate(() => window.sim.pause(false));
  await page.keyboard.down("KeyW");
  try {
    await waitFor(page, () => window.sim.world.player.speed > 0.5, null, 35_000);
    report.performance.driving = await measureWindow(session, async () => {});
    report.performance.drivingRepeats = [await measureWindow(session, async () => {}, 3000), await measureWindow(session, async () => {}, 3000)];
  } catch (e) {
    report.findings.push(`Driving performance window not reached: ${errorText(e)}`);
  } finally { await page.keyboard.up("KeyW"); }
  await resetCity(page);
  await page.evaluate(() => window.sim.pause(false));
  await page.keyboard.down("KeyW");
  await animationFrames(page);
  await page.keyboard.up("KeyW");
  // Both builds perform the same fixed sequence (no deadline cut-off), so the long-task totals compare equal work.
  const contextSequence = async () => {
    const toggles = [];
    for (const toggle of togglePairs.filter(({ optional }) => !optional).slice(0, 5)) {
      toggles.push(await runToggle(page, toggle));
      await sleep(220);
    }
    return toggles;
  };
  // The first Director/Neural Net open compiles their 3D camera programs once per page (identical code in both
  // builds); it is recorded separately and the steady-state UI cost is measured over three repeated windows.
  report.performance.firstOpen = await measureWindow(session, contextSequence);
  report.performance.windows = { driving: report.performance.drivingRepeats ?? [], contexts: [] };
  for (let i = 0; i < 3; i++) report.performance.windows.contexts.push(await measureWindow(session, contextSequence));
  report.performance.contexts = report.performance.windows.contexts[0];
}
