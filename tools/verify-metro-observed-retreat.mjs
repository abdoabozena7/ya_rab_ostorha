import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { join } from "node:path";

const [url, variant] = process.argv.slice(2);
const target = new URL(url);
assert.ok(target.protocol === "http:" && target.hostname === "127.0.0.1", "Pass an owned City loopback URL");
const output = process.env.PROVE_IT_OUTPUT_DIR;
assert.ok(output, "Set PROVE_IT_OUTPUT_DIR to a fresh evidence directory");
const incumbent = variant === "--incumbent";
const policyHash = createHash("sha256").update(await readFile(
  new URL("../public/threejs/pako-chase-ppo.json", import.meta.url))).digest("hex");
const { chromium } = createRequire(import.meta.url)(process.env.PLAYWRIGHT_MODULE || "playwright");
const browser = await chromium.launch({ headless: false, args: ["--force-device-scale-factor=1"] });
const report = { incumbent, fixture: "Two stationary patrols cross the nose in the original Metro, with all ambient actors, original physics and frozen PPO", policyHash, errors: [] };
let page;
const id = name => page.locator(`#${name}`);
const frames = () => page.evaluate(() => new Promise(resolve =>
  requestAnimationFrame(() => requestAnimationFrame(() => requestAnimationFrame(resolve)))));
const image = name => page.screenshot({ path: join(output, `retreat-${name}.png`), animations: "disabled" });

async function openIncident(mode) {
  if (page) await page.close();
  page = await browser.newPage({ viewport: mode === "person" ? { width: 540, height: 900 } : { width: 1280, height: 800 } });
  page.on("pageerror", error => report.errors.push(error.message));
  page.on("response", response => {
    if (response.status() >= 400 && new URL(response.url()).pathname !== "/favicon.ico")
      report.errors.push(`${response.status()} ${response.url()}`);
  });
  await page.goto(url);
  const ready = () => page.waitForFunction(() => window.sim?.defaultChaseReady && window.sim.view.actorDiagnostics().ready);
  await ready();
  await page.evaluate(({ incumbent, mode }) => {
    const sim = window.sim;
    sim.reset({ ...sim.world.config, terrainProfile: "cairo-surfaces-v1",
      densityProfile: undefined, traffic: 68, pedestrians: 190 });
    sim.pause(true);
    const { world, view } = sim;
    const place = (actor, pose) => {
      Object.assign(actor, pose);
      if (actor.previous) Object.assign(actor.previous, pose);
    };
    const scan = (run) => {
      world.actorIndex = new world.actorIndex.constructor(world.actors);
      run.gta.scan = run.gta.scanner.sample(world);
    };
    const witness = window.retreatWitness = {
      world, view, player: world.player, ambient: [...world.actors], place, samples: [],
    };
    const command = world.command;
    world.command = function (event, ...rest) {
      if (event.type !== "street-pursuit-start") return command.call(this, event, ...rest);
      world.command = command;
      const start = incumbent ? { ...event, config: { ...event.config, routeMemory: "observed-corridor-memory-v1" } } : event;
      const result = command.call(this, start, ...rest);
      const { player, pursuit } = world;
      place(player, { speed: .55 });
      witness.origin = { x: player.x, z: player.z, heading: player.heading };
      witness.blockers = [...pursuit.patrols].slice(0, 2).map((car, i) => {
        place(car, { x: player.x + 4.6, z: player.z + (i ? 2.5 : -2.5),
          heading: i * Math.PI, speed: 0, health: 0, aiState: "WRECKED", wreckUntilTick: world.tick + 900 });
        return car.id;
      });
      if (mode === "person") {
        const person = world.actors.find(actor => actor.id === "person-175");
        command.call(world, { type: "pedestrian-motion", id: person.id, mode: "stop" });
        place(person, { x: player.x - 3.65, z: player.z, speed: 0 });
      }
      pursuit.gta.scanner = new pursuit.gta.scanner.constructor();
      scan(pursuit);
      witness.opening = { front: pursuit.gta.scan.rays[0], rear: pursuit.gta.scan.rays[36], tick: world.tick };
      queueMicrotask(() => sim.pause(true));
      return result;
    };
  }, { incumbent, mode });
  await ready();
  await id("pakoBtn").click();
  assert.equal(await id("pursuitLevel").inputValue(), "5");
  await id("pursuitRunBtn").click();
  await page.waitForFunction(() => window.sim.paused && window.sim.world.pursuit?.phase === "running");
  const opening = await page.evaluate(() => {
    const { world, view } = window.sim;
    const w = window.retreatWitness, r = world.pursuit;
    return { ...w.opening, policy: r.frozenDriver.sha256, version: r.gta.config.routeMemory,
      sameCity: w.world === world && w.view === view && w.player === world.player &&
        w.ambient.every(actor => world.actors.includes(actor)),
      people: world.capacity.pedestrians, cars: world.capacity.traffic, model: world.player.vehicleModel };
  });
  assert.equal(opening.policy, policyHash);
  assert.equal(opening.version, incumbent ? "observed-corridor-memory-v1" : "observed-corridor-memory-v2");
  assert.ok(opening.sameCity && opening.people === 190 && opening.cars === 68 && opening.model === "king-long-microbus");
  assert.equal(opening.front.kind, "police");
  assert.equal(opening.rear.kind, mode === "person" ? "pedestrian" : "none");
  return opening;
}

function stepTo(targetTick) {
  return page.evaluate(targetTick => {
    const sim = window.sim, w = window.retreatWitness;
    const { world } = sim, { player, pursuit: run } = world;
    while (run.phase === "running" && world.tick - run.startedTick < targetTick) {
      sim.step(Math.min(6, targetTick - (world.tick - run.startedTick)));
      const d = run.frozenDriver.lastDecision, cue = d?.planner?.recovery;
      const dx = player.x - w.origin.x, dz = player.z - w.origin.z;
      w.samples.push({ tick: world.tick - run.startedTick, dx, dz, speed: player.speed,
        scanTick: run.gta.scan.tick, rear: run.gta.scan.rays[36].kind,
        gear: d?.submitted.gear, throttle: d?.submitted.throttle, brake: d?.submitted.brake, state: cue?.state,
        kind: cue?.kind, pathPoints: cue?.path.length, seenPoints: cue?.blockers.length, travelledPoints: cue?.travelled.length,
        nitro: player.nitroActive, maneuver: d?.planner?.maneuver });
    }
    return w.samples.at(-1);
  }, targetTick);
}

async function summary(opening) {
  return { opening, ...await page.evaluate(() => {
    const w = window.retreatWitness, run = w.world.pursuit;
    let setbackBeforeTurnM = 0, forwardAfterRetreat = false, firstForwardTick = null, maxSetbackM = 0;
    let closestPocketOnExitM = Infinity;
    for (const row of w.samples) {
      maxSetbackM = Math.max(maxSetbackM, -row.dx);
      if (firstForwardTick === null) {
        if (setbackBeforeTurnM >= 2 && row.gear === 1 && row.throttle > .1) firstForwardTick = row.tick;
        else if (row.tick <= 300 && row.speed < -.2) setbackBeforeTurnM = Math.max(setbackBeforeTurnM, -row.dx);
      }
      if (firstForwardTick !== null && row.speed > 1.4 && Math.abs(row.dz) >= 2.5 && Math.hypot(row.dx, row.dz) >= 3)
        forwardAfterRetreat = true;
      if (firstForwardTick !== null && row.tick - firstForwardTick <= 150)
        closestPocketOnExitM = Math.min(closestPocketOnExitM, Math.hypot(row.dx, row.dz));
    }
    return { setbackBeforeTurnM, firstForwardTick, forwardAfterRetreat, maxSetbackM, closestPocketOnExitM,
      contacts: run.metrics.collisions, personContacts: run.metrics.pedestrianCollisions,
      civilianContacts: run.metrics.civilianVehicleContacts, driver: run.frozenDriver.status,
      samples: w.samples, phase: run.phase };
  }) };
}

async function observeRenderedPath() {
  await frames();
  const bounds = await page.evaluate(() => {
    const group = window.sim.view.scene.getObjectByName("pursuit-recovery-evidence");
    const footprint = group?.getObjectByName("checked-reverse-footprint");
    const hits = group?.getObjectByName("observed-obstacle-returns");
    const trail = group?.getObjectByName("accepted-recovery-trail");
    return { footprint: footprint?.geometry.drawRange.count ?? 0, hits: hits?.geometry.drawRange.count ?? 0,
      trail: trail?.geometry.drawRange.count ?? 0 };
  });
  return bounds;
}

async function checkMountedPixels() {
  await id("cameraBtn").click();
  const unchanged = {};
  for (const direction of ["front", "rear"]) {
    await page.evaluate(direction => window.sim.setSensorCamera(direction), direction);
    await frames();
    unchanged[direction] = await page.evaluate(async () => {
      const sim = window.sim, d = sim.world.pursuit.frozenDriver.lastDecision, cue = d.planner.recovery;
      const afterPaint = () => new Promise(resolve => requestAnimationFrame(() =>
        requestAnimationFrame(() => requestAnimationFrame(resolve))));
      const before = sim.readCameraPreviewPixels();
      d.planner.recovery = null;
      try {
        await afterPaint();
        const after = sim.readCameraPreviewPixels();
        return sim.renderDiagnostics().previewActive && before.pixels.some(value => value > 0) &&
          before.width === after.width && before.height === after.height &&
          before.pixels.every((value, i) => value === after.pixels[i]);
      } finally {
        d.planner.recovery = cue;
      }
    });
  }
  await id("cameraBtn").click();
  return unchanged;
}

try {
  const opening = await openIncident("clear");
  await stepTo(72);
  await frames();
  await image(incumbent ? "old-early" : "checked");
  const rendered = await observeRenderedPath();
  const caption = await id("pursuitLearning").textContent();
  if (!incumbent) {
    await stepTo(114);
    await id("chaseCamBtn").click();
    await page.waitForFunction(() => window.sim.renderDiagnostics().cameraPosition[1] > window.sim.world.player.y + 10);
    await page.evaluate(() => window.sim.pause(true));
    await frames();
    await image("checked-chasing");
  }
  const previewChecks = !incumbent ? await checkMountedPixels() : null;
  const sensorPixelsUnchanged = Boolean(previewChecks?.front && previewChecks?.rear);
  if (!incumbent) {
    await stepTo(264);
    await frames();
    await image("turning-out");
  }
  await stepTo(600);
  report.clear = { ...await summary(opening), rendered, caption, sensorPixelsUnchanged, previewChecks };
  assert.ok(report.clear.setbackBeforeTurnM >= 4.5,
    `Retreat did not gain enough room before turning forward (${report.clear.setbackBeforeTurnM} m)`);
  assert.ok(report.clear.forwardAfterRetreat && report.clear.closestPocketOnExitM >= 2.7 &&
    report.clear.personContacts === 0 && report.clear.civilianContacts === 0 &&
    report.clear.contacts === 0 && report.clear.driver === "active", "Real recovery must move around the pocket without contact");
  assert.ok(rendered.footprint >= 12 && rendered.hits >= 6 && rendered.trail >= 6 && sensorPixelsUnchanged);
  assert.match(caption, /Backing out.*Checked path/);
  await id("stopChaseBtn").click();

  const blockedOpening = await openIncident("person");
  await stepTo(84);
  await frames();
  await image("held-person");
  const blockedGeometry = await observeRenderedPath();
  const blockedCaption = await id("pursuitLearning").textContent();
  await stepTo(186);
  report.blocked = { ...await summary(blockedOpening), rendered: blockedGeometry, caption: blockedCaption };
  assert.equal(report.blocked.personContacts, 0);
  assert.ok(report.blocked.maxSetbackM < .8 && report.blocked.samples.some(row =>
    row.state === "holding" && row.kind === "pedestrian" && row.brake === 1 && row.pathPoints === 0));
  assert.ok(report.blocked.samples.every(row => !row.nitro));
  assert.equal(blockedGeometry.footprint, 0);
  assert.match(blockedCaption, /Reverse on hold.*Person in path/);

  const interruptedOpening = await openIncident("clear");
  const moving = await stepTo(77);
  assert.ok(moving.speed < -1.2 && moving.state === "reversing");
  await page.evaluate(() => {
    const { world } = window.sim, { place } = window.retreatWitness;
    const { player, pursuit } = world;
    const car = world.actors.find(actor => actor.type === "vehicle" && !pursuit.patrols.has(actor) &&
      actor !== player && Math.hypot(actor.x - player.x, actor.z - player.z) > 90);
    const bearing = player.heading;
    place(car, { x: player.x - 4.85 * Math.sin(bearing),
      z: player.z - 4.85 * Math.cos(bearing), heading: bearing - Math.PI / 2, speed: 0 });
  });
  const after = await stepTo(84);
  await frames();
  await image("held-vehicle");
  const stopped = await stepTo(120);
  report.interrupted = { ...await summary(interruptedOpening),
    heldAfterNewReturn: after.state === "holding" && after.kind === "civilian" && after.brake === 1 &&
      after.pathPoints === 0 && after.rear === "civilian" && Math.abs(stopped.speed) < .15 };
  assert.ok(report.interrupted.heldAfterNewReturn && report.interrupted.personContacts === 0 &&
    report.interrupted.civilianContacts === 0, "A fresh return must stop a moving retreat before a real collision");
  await page.evaluate(() => {
    const w = window.retreatWitness;
    const group = w.view.scene.getObjectByName("pursuit-recovery-evidence");
    w.renderedReturns = 0;
    group.getObjectByName("observed-obstacle-returns").onBeforeRender = () => { w.renderedReturns++; };
  });
  await frames();
  const renders = await page.evaluate(() => window.retreatWitness.renderedReturns);
  assert.ok(renders > 0, "Observed hazard marks must actually draw before manual takeover");
  await page.keyboard.press("i");
  const before = await page.evaluate(() => window.retreatWitness.renderedReturns);
  await frames();
  report.interrupted.manualTakeover = await page.evaluate(before => {
    const w = window.retreatWitness;
    return w.world.pursuit.frozenDriver.status === "manual" && w.renderedReturns === before;
  }, before);
  assert.equal(report.interrupted.manualTakeover, true);
  assert.doesNotMatch(await id("pursuitLearning").textContent(), /Backing out|Reverse on hold/);
  await id("stopChaseBtn").click();
  assert.deepEqual(report.errors, []);
} finally {
  await browser.close();
  await writeFile(join(output, "metro-retreat.json"), `${JSON.stringify(report, null, 2)}\n`);
}
