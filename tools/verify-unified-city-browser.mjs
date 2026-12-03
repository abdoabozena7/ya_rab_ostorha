import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { parseArgs } from "node:util";
import { clickCityTool } from "./city-tool-button.mjs";

const expectedProfile = {
  environment: "metro",
  district: "unified-city-v5",
  seed: "cairo-42",
  version: 5,
  densityProfile: "cairo-dense-v1",
  terrainProfile: "cairo-flyover-v2",
  cityIntegrity: "city-integrity-v1",
  capacity: { traffic: 128, pedestrians: 280 },
  population: { traffic: 128, pedestrians: 280, parked: 122 },
};
const { values } = parseArgs({ options: {
  "city-driver": { type: "string", default: "sensors-only" },
  "negative-control": { type: "string" },
  "arrival-timeout": { type: "string", default: "480" },
  headed: { type: "boolean" },
  software: { type: "boolean" },
  camera: { type: "boolean" },
} });
const { PROVE_IT_OUTPUT_DIR: output, THREEJS_URL: base } = process.env;
assert.ok(output && base, "Run this check through python scripts/verify_unified_city.py");
const origin = new URL(base);
assert.ok(origin.protocol === "http:" && origin.hostname === "127.0.0.1" &&
  origin.port && origin.href === `${origin.origin}/`, "Only the owned loopback origin is supported");
const driver = values["city-driver"], control = values["negative-control"];
const arrivalTimeout = Number(values["arrival-timeout"]) * 1000;
assert.ok(["sensors-only", "vision-first"].includes(driver));
assert.ok(control === undefined || control === "wrong-profile");
assert.ok(Number.isFinite(arrivalTimeout) && arrivalTimeout > 0);

const timeout = 45_000;
const viewport = values.software ? { width: 1100, height: 760 } : { width: 1365, height: 900 };
const releaseTicks = { drive: 331, brake: 406, roadworksRequest: 577, clearRequest: 747 };
const errors = new Set();
const report = { schemaVersion: 1, passed: false, mode: control ?? "live-journey",
  cityDriver: driver, expectedProfile, screenshots: [], visionStarts: [], stage: "launch" };
let browser, page;

const hash = value => createHash("sha256").update(value).digest("hex");
const saveReport = () => writeFile(join(output, "unified-browser.json"), JSON.stringify(report, null, 2) + "\n");
const wait = async (fn, value, limit = timeout) => {
  const handle = await page.waitForFunction(fn, value, { timeout: limit });
  try { return await handle.jsonValue(); }
  finally { await handle.dispose(); }
};
const shot = async name => {
  await page.screenshot({ path: join(output, name), timeout });
  report.screenshots.push(name);
};
const openSettings = () => clickCityTool(page, "settingsBtn");
const closeSettings = () => page.locator("#closeSettings").click();
const togglePause = () => page.locator("#pauseBtn").click();
const atPausedTick = tick => page.evaluate(tick => {
  const sim = window.sim;
  if (!sim.paused || sim.world.tick > tick)
    throw new Error(`Missed scheduled input at ${tick} (World tick ${sim.world.tick})`);
  sim.step(tick - sim.world.tick);
  if (sim.world.tick !== tick) throw new Error(`World did not reach scheduled input tick ${tick}`);
}, tick);
const assertProfile = profile => assert.deepEqual(profile, expectedProfile, "Shipped Metro profile mismatch");
const profile = () => page.evaluate(() => {
  const { world } = window.sim;
  const { seed, cityVersion: version, densityProfile, terrainProfile, cityIntegrity } = world.config;
  return { environment: world.environment, district: world.district?.id,
    seed, version, densityProfile, terrainProfile, cityIntegrity, capacity: world.capacity,
    population: {
      traffic: world.actors.filter(a => a.type === "vehicle" && a !== world.player).length,
      pedestrians: world.actors.filter(a => a.type === "pedestrian").length,
      parked: world.statics.filter(a => a.kind === "parked-vehicle").length,
    } };
});

function readDrive() {
  const { world, paused } = window.sim;
  const { x, z, speed, heading, reason, blockedBy, wait } = world.player;
  return { tick: world.tick, x, z, speed, heading, reason, blockedBy, wait, paused,
    mode: world.mode, distanceM: world.metrics.distance, completedTrips: world.metrics.completedTrips,
    destination: world.destination?.id ?? null, pathLength: world.player.path.length };
}

async function wrongProfile() {
  await openSettings();
  const settings = page.locator("#settingsForm");
  // Set the native slider values and submit the real settings form.
  await settings.evaluate(form => {
    for (const [name, value] of [["traffic", "28"], ["pedestrians", "32"]]) {
      const input = form.elements[name];
      input.value = value;
      input.dispatchEvent(new Event("input", { bubbles: true }));
    }
  });
  await settings.getByRole("button", { name: "Start with these settings", exact: true }).click();
  await wait(() => window.sim.world !== window.__cityRelease.world && window.sim.view.actorDiagnostics().ready);
  report.control = { injectedVia: "City settings form", observedProfile: await profile(), rejected: false };
  assert.deepEqual(report.control.observedProfile.capacity, { traffic: 28, pedestrians: 32 });
  assert.deepEqual(report.control.observedProfile.population, { traffic: 28, pedestrians: 32, parked: 122 });
  assert.throws(() => assertProfile(report.control.observedProfile), {
    code: "ERR_ASSERTION", message: /Shipped Metro profile mismatch/,
  });
  report.control.rejected = true;
  await closeSettings();
  await shot("city-wrong-profile.png");
}

async function manualAndPause() {
  report.stage = "manual";
  await atPausedTick(releaseTicks.drive);
  const before = await page.evaluate(readDrive);
  assert.equal(before.mode, "manual");
  await page.keyboard.down("w");
  try {
    await wait(tick => window.sim.world.events.some(e => e.tick === tick &&
      e.command.type === "drive" && e.command.targetSpeed > 0), before.tick);
    await atPausedTick(releaseTicks.brake);
    report.manual = { before, after: await page.evaluate(readDrive), input: "KeyW" };
  } finally { await page.keyboard.up("w"); }
  assert.ok(report.manual.after.speed > 0 &&
    Math.hypot(report.manual.after.x - before.x, report.manual.after.z - before.z) >= 1);
  await wait(tick => window.sim.world.events.some(e => e.tick === tick &&
    e.command.type === "drive" && e.command.targetSpeed === 0), releaseTicks.brake);
  await shot("city-manual.png");

  report.stage = "pause";
  await togglePause();
  await wait(tick => !window.sim.paused && window.sim.world.tick > tick + 2, releaseTicks.brake);
  assert.equal(await page.locator("#pauseBtn").textContent(), "Pause");
  const resumed = await page.evaluate(readDrive);
  await togglePause();
  const frozen = await page.evaluate(readDrive);
  assert.equal(await page.locator("#pauseBtn").textContent(), "Resume");
  assert.equal(frozen.paused, true);
  const frame = await page.evaluate(() => window.sim.renderDiagnostics().renderedFrames);
  const laterFrame = await wait(start => {
    const now = window.sim.renderDiagnostics().renderedFrames;
    return now >= start + 3 && now;
  }, frame);
  const later = await page.evaluate(readDrive);
  report.pause = { resumed, frozen, later, renderedDuringPause: laterFrame - frame };
  assert.deepEqual(later, frozen, "Pause must freeze the live driving state across rendered frames");
  await shot("city-paused.png");
}

async function phoneJourney() {
  report.stage = "phone";
  const goal = await page.evaluate(() => window.sim.world.district.places.find(p => p.id === "district-bakery"));
  assert.ok(goal?.name, "The original bakery must be a public Phone destination");
  await page.locator("#phoneToggleBtn").click();
  const placeButton = page.locator("#phonePlaces").getByRole("button", { name: goal.name, exact: true });
  await atPausedTick(releaseTicks.roadworksRequest);
  await placeButton.click();
  const refusal = await page.locator("#phoneStatus").textContent();
  const closures = await page.evaluate(() => window.sim.world.cityEncounters.active
    .filter(event => event.barrier && window.sim.world.statics.includes(event.barrier))
    .map(event => event.barrier.id));
  assert.ok(closures.length && refusal === "No legal route from the current heading.");
  report.firstRouteBlock = { status: refusal, tick: releaseTicks.roadworksRequest, closures };
  await atPausedTick(releaseTicks.clearRequest);
  assert.ok(await page.evaluate(ids => !window.sim.world.statics.some(body => ids.includes(body.id)), closures));
  const before = await page.evaluate(readDrive);
  await placeButton.click();
  const status = await page.locator("#phoneStatus").textContent();
  const start = await page.evaluate(readDrive);
  report.journey = { goal, before, start, phoneStatus: status };
  assert.equal(status, `Navigating to ${goal.name}.`);
  assert.equal(start.mode, "auto");
  assert.equal(start.destination, goal.id);
  assert.ok(start.pathLength > 1, "The Phone must start a legal trip");
  const accepted = await page.evaluate(tick => window.sim.world.events.findLast(e =>
    e.tick >= tick && e.command.type === "destination"), before.tick);
  assert.equal(accepted?.command.place.id, goal.id);
  report.journey.startTick = accepted.tick;
  await page.locator("#phoneToggleBtn").click();
  await togglePause();
  await saveReport();

  const deadline = performance.now() + arrivalTimeout;
  const tripStage = async stage => {
    report.stage = `phone-${stage}`;
    const observed = await wait(({ stage, driver, before, goal }) => {
      const { world, vision } = window.sim, p = world.player, run = window.__cityRelease;
      const { status, streamId } = vision;
      if (world !== run.world || world.mode !== "auto" || world.destination?.id !== goal || world.visualMode !== driver)
        return { failure: "Phone trip changed City, destination, or driver" };
      if (driver === "vision-first") {
        if (status.status === "error") return { failure: status.error ?? "Live camera worker failed" };
        const state = world.visualState;
        if (state?.available && state.streamId === streamId && state.frameId === status.result?.frameId) {
          run.vision = { streamId, frameId: state.frameId, model: status.result.model,
            sameFrame: Boolean(window.sim.cameraFrame(streamId, state.frameId)) };
        }
      }
      const arrived = world.metrics.completedTrips > before.completedTrips;
      if (stage === "arrival" && arrived) return { event: "arrived" };
      if (stage === "avenue" && world.metrics.distance >= before.distanceM + 8) {
        const road = world.drivingRoads.find(r => r.id === "tahrir-boulevard");
        if (road && p.x >= road.min && p.x <= road.max && Math.abs(p.z - road.fixed) < road.width / 2)
          return { tick: world.tick, roadId: road.id, speedMps: p.speed, distanceM: world.metrics.distance };
      }
      if (stage === "neighborhood" && p.speed >= 1) {
        const road = world.drivingRoads.find(r => {
          if (r.zone !== "neighborhood" || r.width > 6.4 || r.supportApron || r.parkingBay ||
              !["x", "z"].includes(r.axis)) return false;
          const vertical = r.axis === "z";
          const [along, cross] = vertical ? [p.z, p.x] : [p.x, p.z];
          const alignment = Math.abs(vertical ? Math.cos(p.heading) : Math.sin(p.heading));
          const halfAcross = Math.sqrt(1 - alignment * alignment) * p.length / 2 + alignment * p.width / 2;
          return alignment >= .95 && along > r.min + 4 && along < r.max - 4 &&
            Math.abs(cross - r.fixed) + halfAcross + .12 < r.width / 2;
        });
        if (road) return { tick: world.tick, roadId: road.id, width: road.width,
          speedMps: p.speed, limitMps: road.speedLimitMps, x: p.x, z: p.z, distanceM: world.metrics.distance };
      }
      if (arrived) return { failure: `Arrived without ${stage} driving evidence` };
      if (world.tick - before.tick >= 60 * 190) return { failure: "No Phone arrival within 190 simulated seconds" };
      return false;
    }, { stage, driver, before, goal: goal.id }, Math.max(1, deadline - performance.now()));
    assert.ok(!observed.failure, observed.failure);
    return observed;
  };
  report.journey.avenue = await tripStage("avenue");
  await shot("city-avenue.png");
  report.neighborhood = await tripStage("neighborhood");
  assert.ok(report.neighborhood.speedMps <= report.neighborhood.limitMps + 0.1,
    "The car must respect the local street speed limit");
  await shot("city-neighborhood.png");
  await tripStage("arrival");
  report.journey.arrived = await page.evaluate(readDrive);
  report.journey.audit = await page.evaluate(() => window.sim.audit());
  const at = report.journey.arrived;
  assert.equal(at.completedTrips, before.completedTrips + 1);
  assert.equal(at.pathLength, 0);
  assert.equal(at.reason, "arrived");
  assert.ok(Math.abs(at.speed) < .05 && Math.hypot(at.x - goal.x, at.z - goal.z) < .8);
  assert.ok(at.distanceM - before.distanceM >= 140, "The car must drive the full trip, not teleport to the bakery");
  assert.deepEqual(report.journey.audit, []);
  await wait(name => document.querySelector("#tripLabel")?.textContent === `${name} · Arrived`, goal.name);
  report.journey.vision = await page.evaluate(() => window.__cityRelease.vision ?? null);
  if (driver === "vision-first") {
    const { vision } = report.journey;
    assert.ok(report.visionStarts.length > 0 && vision?.sameFrame && vision.model?.provider === "CPUExecutionProvider" &&
      /^[0-9a-f]{64}$/.test(vision.model?.weightsSha256), "Vision-first arrival must use real matched CPU worker evidence");
  } else assert.deepEqual(report.visionStarts, [], "Sensors-only arrival must not start a detector");
  await shot("city-arrived.png");
  if (driver === "vision-first") {
    // Close the live worker only after proving arrival; its observations remain in the replay.
    report.stage = "phone-stop-detector";
    await clickCityTool(page, "cameraScreenToggleBtn");
    await page.locator("#cameraPerceptionStopBtn").click();
    await wait(() => window.sim.world.visualMode === "sensors-only" && window.sim.vision.status.status === "disabled");
    await page.locator("#cameraScreenCloseBtn").click();
  }
}

function readChase() {
  const { world, view } = window.sim, original = window.__cityRelease;
  const play = world.pursuit, frozen = play?.frozenDriver;
  return {
    tick: world.tick, startedTick: play?.startedTick, level: play?.level, phase: play?.phase,
    variant: play?.variant, cityChase: play?.cityChase === true,
    sameWorld: world === original.world, sameView: view === original.view,
    sameScene: view.scene === original.scene, sameRoads: world.roads === original.roads,
    samePlayer: world.player === original.player, originals: original.actors.every(a => world.actors.includes(a)),
    police: world.actors.filter(a => a.pursuitRole === "police").map(a => ({ id: a.id, distanceM: a.distance })),
    frozen: frozen ? { status: frozen.status, checkpoint: frozen.sha256, decisions: frozen.decisions,
      action: frozen.lastDecision?.submitted, error: frozen.error } : null,
    audit: world.audit(),
  };
}

function assertSameCity(evidence) {
  for (const key of ["sameWorld", "sameView", "sameScene", "sameRoads", "samePlayer", "originals"])
    assert.equal(evidence[key], true, `Chase did not retain ${key}`);
}

async function chase() {
  report.stage = "chase";
  await wait(() => window.sim.defaultChaseReady);
  await page.locator("#pakoBtn").click();
  await page.locator("#pursuitLevel").selectOption("2");
  await page.locator("#pakoDriverRl").click();
  const before = await page.evaluate(readDrive);
  await page.locator("#pursuitRunBtn").click();
  await wait(() => {
    const { world } = window.sim, run = world.pursuit;
    const error = document.querySelector("#pursuitError");
    return run?.frozenDriver?.status === "fault" || (error && !error.hidden && !!error.textContent) ||
      (run?.phase === "running" && run.frozenDriver?.decisions > 0 &&
        world.actors.some(a => a.pursuitRole === "police" && a.distance > 2));
  });
  report.pursuit = await page.evaluate(readChase);
  assertSameCity(report.pursuit);
  assert.equal(report.pursuit.phase, "running");
  assert.equal(report.pursuit.variant, "gta");
  assert.equal(report.pursuit.cityChase, true);
  assert.equal(report.pursuit.level, 2);
  assert.ok(report.pursuit.startedTick >= before.tick && report.pursuit.tick > report.pursuit.startedTick);
  assert.ok(report.pursuit.police.length > 1 && report.pursuit.police.some(a => a.distanceM > 2));
  assert.ok(report.pursuit.frozen?.status === "active" && report.pursuit.frozen.action &&
    /^[0-9a-f]{64}$/.test(report.pursuit.frozen.checkpoint), "The shipped Chase PPO must submit actions");
  assert.deepEqual(report.pursuit.audit, []);
  await togglePause();
  await shot("city-pursuit.png");

  await page.setViewportSize({ width: 900, height: 650 });
  await wait(() => document.querySelector("canvas.scene")?.clientWidth === 900);
  const hud = await page.locator("#chaseBar").boundingBox(), map = await page.locator("#minimap").boundingBox();
  report.pursuit.compactHud = { hud, map };
  assert.ok(hud && map && (hud.y + hud.height <= map.y || map.y + map.height <= hud.y ||
    hud.x + hud.width <= map.x || map.x + map.width <= hud.x), "The compact Chase HUD must not cover the map");
  await shot("city-pursuit-compact.png");
  await page.locator("#stopChaseBtn").click();
  await wait(() => window.sim.world.pursuit?.phase === "stopped" &&
    window.sim.world.actors.every(actor => actor.pursuitRole !== "police"));
  const stopped = await page.evaluate(readChase);
  assertSameCity(stopped);
  await togglePause();
  await wait(tick => window.sim.world.tick > tick + 12, stopped.tick);
  report.afterPursuit = await page.evaluate(readChase);
  assertSameCity(report.afterPursuit);
  assert.deepEqual(report.afterPursuit.police, []);
  assert.deepEqual(report.afterPursuit.audit, []);
  await page.locator("#pakoBtn").click();
  await page.setViewportSize(viewport);
}

async function replay() {
  report.stage = "replay";
  await togglePause();
  assert.equal(await page.locator("#pauseBtn").textContent(), "Resume");
  const snapshot = () => page.evaluate(() => JSON.stringify(window.sim.snapshot()));
  const before = await snapshot();
  await openSettings();
  const [download] = await Promise.all([page.waitForEvent("download"), page.locator("#replayBtn").click()]);
  const file = "public-city-replay.json", replayFile = join(output, file);
  await download.saveAs(replayFile);
  const data = await readFile(replayFile);
  const { environment, config, totalTicks, events } = JSON.parse(data);
  const commandTypes = [...new Set(events.map(e => e.command.type))].sort();
  report.replay = { file, sha256: hash(data), totalTicks, eventCount: events.length, commandTypes, before: hash(before) };
  await saveReport();
  assert.equal(environment, expectedProfile.environment);
  for (const [key, expected] of [["cityVersion", expectedProfile.version], ["densityProfile", expectedProfile.densityProfile],
    ["cityIntegrity", expectedProfile.cityIntegrity], ["terrainProfile", expectedProfile.terrainProfile]])
    assert.equal(config[key], expected, `Replay must preserve ${key}`);
  assert.equal(totalTicks, JSON.parse(before).tick);
  for (const command of ["drive", "destination", "street-pursuit-start", "pursuit-drive", "street-pursuit-stop"])
    assert.ok(commandTypes.includes(command), `Replay must record ${command}`);
  await page.locator("#replayFile").setInputFiles(replayFile);
  const restore = await wait(() => {
    const text = document.querySelector("#replayProgress")?.textContent;
    return /^(Replay restored|Could not load replay)/.test(text ?? "") && text;
  }, null, 180_000);
  assert.equal(restore, "Replay restored from recorded commands.");
  assert.ok(await page.evaluate(() => window.sim.paused && window.sim.world !== window.__cityRelease.world));
  const after = await snapshot();
  report.replay.after = hash(after);
  if (report.replay.before !== report.replay.after) {
    await writeFile(join(output, "replay-live-snapshot.json"), before);
    await writeFile(join(output, "replay-restored-snapshot.json"), after);
  }
  assert.equal(report.replay.before, report.replay.after, "Imported replay did not exactly restore the live command history");
  await closeSettings();
  await shot("city-replay.png");
}

async function secondaryControls() {
  report.stage = "secondary-controls";
  await page.evaluate(() => { window.__postReplayCity = { world: window.sim.world, view: window.sim.view }; });
  await clickCityTool(page, "labBtn");
  await wait(() => window.sim.world.environment === "lab");
  await openSettings();
  assert.ok(await page.locator("#policyPanel").isVisible() && await page.locator("#trainPolicyBtn").isVisible());
  await closeSettings();
  await clickCityTool(page, "labBtn");
  report.labRoundTrip = await page.evaluate(() => window.sim.world === window.__postReplayCity.world &&
    window.sim.view === window.__postReplayCity.view);
  assert.ok(report.labRoundTrip);

  await clickCityTool(page, "peopleToggleBtn");
  await page.locator("#peopleMotionMode").selectOption("stop");
  await wait(() => window.sim.world.actors.find(a => a.id === window.sim.people.selectedId)?.motionMode === "stop");
  await page.locator("#peopleMotionMode").selectOption("ambient");
  await page.locator("#peopleCloseBtn").click();
  report.peopleControls = true;

  await clickCityTool(page, "cameraScreenToggleBtn");
  if (await page.evaluate(() => window.sim.paused)) await togglePause();
  await wait(() => Boolean(document.querySelector("#cameraRawCanvas")?.dataset.frameId));
  report.camera = { rawFrame: await page.locator("#cameraRawCanvas").getAttribute("data-frame-id"),
    observedAnalysis: false };
  if (values.camera) {
    await page.locator("#cameraPerceptionStartBtn").click();
    const evidence = await wait(() => {
      const { world, vision } = window.sim;
      const raw = document.querySelector("#cameraRawCanvas"), analysis = document.querySelector("#cameraAnalysisCanvas");
      if (vision.status.status === "error") return { error: vision.status.error };
      if (world.visualMode === "vision-first" && vision.status.status === "ready" && world.visualState?.available &&
          analysis?.dataset.frameId && raw?.dataset.frameId === analysis.dataset.frameId &&
          raw?.dataset.streamId === analysis.dataset.streamId)
        return { frameId: raw.dataset.frameId, streamId: raw.dataset.streamId };
      return false;
    });
    assert.ok(!evidence.error, evidence.error);
    report.camera.observedAnalysis = true;
    report.camera.matched = evidence;
    await shot("city-camera.png");
    await page.locator("#cameraPerceptionStopBtn").click();
    await wait(() => window.sim.world.visualMode === "sensors-only");
  }
  await page.locator("#cameraScreenCloseBtn").click();
}

try {
  const require = createRequire(import.meta.url);
  const moduleName = process.env.PLAYWRIGHT_MODULE || "playwright";
  const { chromium } = require(moduleName);
  const { version } = require(join(dirname(require.resolve(moduleName)), "package.json"));
  const args = ["--force-device-scale-factor=1", "--no-proxy-server"];
  if (values.software) args.push("--use-angle=swiftshader", "--enable-unsafe-swiftshader");
  else if (process.platform === "win32" && !values.headed) args.push("--use-gl=angle", "--use-angle=d3d11");
  browser = await chromium.launch({ headless: !values.headed, args, timeout: 75_000 });
  report.browser = { playwright: version, chromium: browser.version(), headed: Boolean(values.headed),
    rendererMode: values.software ? "swiftshader" : "browser-default", viewport };
  page = await browser.newPage({ viewport, deviceScaleFactor: 1, acceptDownloads: true });
  page.setDefaultTimeout(timeout);
  page.on("pageerror", error => errors.add(error.stack ?? error.message));
  page.on("console", message => { if (message.type() === "error") errors.add(message.text()); });
  page.on("request", request => {
    if (request.method() === "POST" && request.url() === new URL("api/vision/start", base).href)
      report.visionStarts.push(request.url());
  });
  page.on("response", response => { if (response.status() >= 400) errors.add(`${response.status()}: ${response.url()}`); });
  page.on("requestfailed", request => {
    const detail = request.failure()?.errorText;
    if (detail !== "net::ERR_ABORTED") errors.add(`${detail}: ${request.url()}`);
  });
  report.stage = "opening";
  const response = await page.goto(base, { waitUntil: "domcontentloaded", timeout: 75_000 });
  assert.ok(response?.ok(), `Standalone navigation failed: HTTP ${response?.status()}`);
  await wait(() => {
    const draw = window.sim?.renderDiagnostics();
    return draw?.actors.ready && !draw.graphicsSuspended && draw.renderedFrames >= 3 &&
      draw.mainCalls > 0 && draw.mainTriangles > 0;
  }, null, 75_000);
  report.ready = await profile();
  assertProfile(report.ready);
  report.render = await page.evaluate(() => {
    const sim = window.sim;
    const { graphicsAdapter, backend, renderedFrames, mainCalls, mainTriangles, actors } = sim.renderDiagnostics();
    const { world, view } = sim;
    window.__cityRelease = { world, view, scene: view.scene, player: world.player, roads: world.roads, actors: [...world.actors] };
    return { graphicsAdapter, backend, renderedFrames, mainCalls, mainTriangles,
      architectureSiteCount: view.egyptStreets.diagnostics.siteIds.length, trafficModels: [...new Set(actors.trafficModels)],
      playerModel: world.player.vehicleModel ?? null, assetFailures: [...view.status.failed] };
  });
  assert.ok(report.render.architectureSiteCount >= 16 && report.render.trafficModels.length >= 5);
  assert.deepEqual(report.render.assetFailures, []);
  await shot("city-opening.png");
  await saveReport();

  if (control) {
    report.stage = "wrong-profile";
    await wrongProfile();
  } else {
    // Keep input ticks independent of screenshots, host load, and browser polling.
    await page.evaluate(() => window.sim.pause(true));
    report.stage = "settings";
    await openSettings();
    assert.equal(await page.locator("#environmentSelect").count(), 0);
    assert.equal(await page.locator("#policyPanel").isVisible(), false);
    assert.equal(await page.locator("#cityDriver").inputValue(), "vision-first");
    if (driver === "sensors-only") await page.locator("#cityDriver").selectOption(driver);
    if (values.software) {
      const graphics = page.locator("#graphicsSettings");
      if (!await graphics.evaluate(details => details.open)) await graphics.locator("summary").click();
      await page.locator("#graphicsPreset").selectOption("performance");
    }
    report.graphics = await page.evaluate(() => window.sim.graphicsDiagnostics().settings);
    await closeSettings();
    await page.locator("canvas.scene").click({ position: { x: 400, y: 200 } });
    await manualAndPause();
    await phoneJourney();
    await chase();
    await replay();
    await secondaryControls();
  }
  assert.deepEqual([...errors], []);
  report.stage = "complete";
  report.passed = true;
} catch (error) {
  report.failure = error.stack ?? error.message;
  if (page) {
    report.finalPose = await page.evaluate(() => {
      const sim = window.sim;
      if (!sim?.world) return null;
      const { world, vision } = sim, { x, z, speed, reason, blockedBy, wait } = world.player;
      const status = vision.status;
      return { tick: world.tick, distanceM: world.metrics.distance, x, z, speed, reason, blockedBy, wait,
        pathLength: world.player.path.length, destination: world.destination?.id ?? null, visualMode: world.visualMode,
        vision: { status: status.status, available: status.available, error: status.error,
          lastMatched: window.__cityRelease?.vision ?? null },
        pursuitError: document.querySelector("#pursuitError")?.textContent ?? null };
    }).catch(() => null);
    await shot("city-failure.png").catch(error => { report.screenshotError = error.message; });
  }
  throw error;
} finally {
  report.errors = [...errors];
  try {
    await saveReport();
  } finally {
    await browser?.close();
  }
}
