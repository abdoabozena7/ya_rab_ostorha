import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { createRequire } from "node:module";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { clickCityTool } from "./city-tool-button.mjs";

const [url, variant] = process.argv.slice(2);
const target = new URL(url);
assert.ok(target.protocol === "http:" && target.hostname === "127.0.0.1", "Pass an owned City loopback URL");
const output = process.env.PROVE_IT_OUTPUT_DIR;
assert.ok(output, "Set PROVE_IT_OUTPUT_DIR to a fresh evidence directory");
const legacy = variant === "--incumbent";
const { chromium } = createRequire(import.meta.url)(process.env.PLAYWRIGHT_MODULE || "playwright");
const expectedPolicy = createHash("sha256").update(await readFile(
  new URL("../public/threejs/pako-chase-ppo.json", import.meta.url))).digest("hex");
const browser = await chromium.launch({ headless: false, args: ["--force-device-scale-factor=1"] });
const report = { legacy, mode: "headed foreground Chromium; actual World and view", errors: [] };
const page = await browser.newPage({ viewport: { width: 1280, height: 800 }, deviceScaleFactor: 1 });
page.setDefaultTimeout(28000);
page.on("pageerror", error => report.errors.push(error.message));
page.on("response", response => {
  const path = new URL(response.url()).pathname;
  if (response.status() >= 400 && !["/favicon.ico", "/api/nlp/health"].includes(path))
    report.errors.push(`${response.status()} ${response.url()}`);
});
const id = key => page.locator(`#${key}`);
const wait = (fn, value) => page.waitForFunction(fn, value, { timeout: 29000 });
const shot = name => page.screenshot({ path: join(output, `city-${name}.png`), animations: "disabled" });

function foregroundTiming() {
  return page.evaluate(async () => {
    const sim = window.sim;
    const frames = [], work = [];
    const first = sim.renderDiagnostics(), opening = sim.world.tick;
    let start, previous, end;
    await new Promise(resolve => {
      function next(time) {
        start ??= time;
        if (previous !== undefined) {
          frames.push(time - previous);
          work.push(sim.renderDiagnostics().lastFrameWorkMs);
        }
        previous = end = time;
        if (time - start < 5100) requestAnimationFrame(next);
        else resolve();
      }
      requestAnimationFrame(next);
    });
    const last = sim.renderDiagnostics(), seconds = (end - start) / 1000;
    const percentile = values => values.sort((a, b) => a - b)[Math.floor((values.length - 1) * .95)];
    return { seconds, fps: (last.renderedFrames - first.renderedFrames) / seconds,
      p95GapMs: percentile(frames), p95WorkMs: percentile(work), ticksPerS: (sim.world.tick - opening) / seconds,
      draws: last.mainCalls, triangles: last.mainTriangles, renderer: last.graphicsAdapter };
  });
}

function collectOpening() {
  return page.evaluate(() => {
    const sim = window.sim, { world, view } = sim;
    const vehicles = world.actors.filter(a => a.type === "vehicle" && a !== world.player);
    const people = world.actors.filter(a => a.type === "pedestrian");
    const parked = world.statics.filter(a => a.kind === "parked-vehicle");
    const within75 = group => group.filter(a => Math.hypot(a.x - world.player.x, a.z - world.player.z) <= 75).length;
    window.metroCrazyWitness = { world, view, player: world.player, roads: world.roads, vehicles, people, parked };
    return { profile: world.config.densityProfile ?? null, traffic: vehicles.length, people: people.length,
      parked: parked.length, traffic75: within75(vehicles), people75: within75(people), parked75: within75(parked),
      narrowRoads: world.drivingRoads.filter(road => road.width <= 7.5).map(road => ({ id: road.id, width: road.width })),
      wideRoads: world.drivingRoads.filter(road => road.width >= 10).length };
  });
}

async function routeTrial() {
  const placeId = "district-bakery";
  const name = await page.evaluate(placeId => window.sim.world.district.places.find(place => place.id === placeId).name, placeId);
  await clickCityTool(page, "settingsBtn");
  await id("cityDriver").selectOption("sensors-only");
  await id("closeSettings").click();
  await id("phoneToggleBtn").click();
  await id("phonePlaces").getByRole("button", { name, exact: true }).click();
  await wait(placeId => window.sim.world.destination?.id === placeId &&
    window.sim.world.visualMode === "sensors-only", placeId);
  if (await id("inGamePhone").isVisible()) await id("phoneToggleBtn").click();
  const state = await page.evaluate(() => {
    const { world } = window.sim;
    window.mixedRoute = { narrowM: 0, wideM: 0, otherM: 0, observed: {}, waypoints: world.player.path.length };
    return world.player.path.length;
  });
  assert.ok(state > 8, "the phone needs to accept a real City navigation path");
  let latest;
  for (let i = 0; i < 24; i++) {
    latest = await page.evaluate(() => {
      const { sim } = window, { world } = sim, { player } = world;
      const route = window.mixedRoute;
      const roadAt = p => {
        const supports = world.drivingRoads.filter(r => {
          let along, lat, align;
          if (r.axis === "diag") {
            along = (p.x - r.x1) * r.ux + (p.z - r.z1) * r.uz;
            lat = (p.z - r.z1) * r.ux - (p.x - r.x1) * r.uz;
            align = Math.cos(p.heading - r.heading);
          } else {
            along = r.axis === "z" ? p.z : p.x;
            lat = (r.axis === "z" ? p.x : p.z) - r.fixed;
            align = r.axis === "z" ? Math.cos(p.heading) : Math.sin(p.heading);
          }
          const aligned = Math.min(1, Math.abs(align)), cross = Math.sqrt(1 - aligned ** 2);
          const halfAlong = (aligned * p.length + cross * p.width) / 2;
          const halfAcross = (cross * p.length + aligned * p.width) / 2;
          return along - halfAlong >= r.min + .12 && along + halfAlong <= r.max - .12 &&
            Math.abs(lat) + halfAcross < r.width / 2 - .12;
        });
        if (supports.some(r => r.width >= 10)) return supports.find(r => r.width >= 10);
        return supports.find(r => r.width <= 7.5 &&
          Math.abs(Math.cos(p.heading - (r.axis === "diag" ? r.heading : r.axis === "x" ? Math.PI / 2 : 0))) > .9);
      };
      for (let n = 0; n < 60; n++) {
        const before = roadAt(player), x = player.x, z = player.z;
        sim.step(6);
        const after = roadAt(player), d = Math.hypot(player.x - x, player.z - z);
        if (!after || before !== after) route.otherM += d;
        else if (after.width <= 7.5) route.narrowM += d;
        else if (after.width >= 10) route.wideM += d;
        if (after && d > .03) route.observed[after.id] = after.width;
        if (route.narrowM >= 8 && route.wideM >= 12) break;
      }
      return { ...route, destination: world.destination.id, controller: world.visualMode,
        tick: world.tick, x: player.x, z: player.z, speed: player.speed,
        guard: player.reason, tripDistance: world.metrics.distance };
    });
    if (latest.narrowM >= 8 && latest.wideM >= 12) break;
  }
  return latest;
}

function sampleCrazy(seconds = 0) {
  return page.evaluate(ticks => {
    const sim = window.sim, { world } = sim;
    const w = window.metroCrazyWitness, run = world.pursuit;
    const state = run?.crazy, p = world.player;
    if (!w.crowd) w.crowd = { sectors: new Set(), carsClosing: new Set(), runners: new Set(), frontRunners: new Set(),
      peakPlansPerTick: 0, maxStepM: 0 };
    const witness = w.crowd;
    const sample = () => {
      if (!run?.crazy) return;
      const sin = Math.sin(p.heading), cos = Math.cos(p.heading);
      for (const car of w.vehicles) {
        if (!state.cars.get(car)?.chasePath || !car.previous) continue;
        const dx = car.x - p.x, dz = car.z - p.z, d = Math.hypot(dx, dz);
        const stepX = car.x - car.previous.x, stepZ = car.z - car.previous.z;
        witness.maxStepM = Math.max(witness.maxStepM, Math.hypot(stepX, stepZ));
        if (d > 100 || -(dx * stepX + dz * stepZ) / Math.max(d, .1) < .02) continue;
        witness.carsClosing.add(car.id);
        const forward = dx * sin + dz * cos;
        witness.sectors.add(forward > .68 * d ? "ahead" : forward < -.68 * d ? "behind" : "side");
      }
      for (const person of w.people) {
        if (!(person.speed > 1.8) || person.reason !== "crazy-gather") continue;
        witness.runners.add(person.id);
        const dx = person.x - p.x, dz = person.z - p.z;
        const forward = dx * sin + dz * cos, right = dx * cos - dz * sin;
        if (forward > 2 && forward < 40 && Math.abs(right) <= 4.5) witness.frontRunners.add(person.id);
      }
    };
    sample();
    for (let i = 0; i < ticks && run?.phase === "running"; i++) {
      const before = state.plans;
      sim.step();
      witness.peakPlansPerTick = Math.max(witness.peakPlansPerTick, state.plans - before);
      if (world.tick % 6 === 0) sample();
    }
    return { profile: run.gta.config.crazyMode, actual: (world.tick - run.startedTick) / 60, phase: run.phase,
      peopleAssigned: state.people.size, carsAssigned: state.cars.size,
      idMatches: w.people.every(a => state.people.has(a)) && w.vehicles.every(a => state.cars.has(a)),
      routed: [...state.cars.values()].filter(entry => entry.chasePath).length,
      carsClosing: witness.carsClosing.size, sectors: [...witness.sectors], runners: witness.runners.size,
      frontRunners: witness.frontRunners.size, maxStepM: witness.maxStepM, peakPlansPerTick: witness.peakPlansPerTick,
      plans: state.plans, contacts: run.metrics.collisions, personContacts: run.metrics.pedestrianCollisions,
      civilianContacts: run.metrics.civilianVehicleContacts, driver: run.frozenDriver?.status, policy: run.frozenDriver?.sha256,
      travelled: run.metrics.distanceM, tick: world.tick };
  }, Math.round(seconds * 60));
}

try {
  const health = await page.request.get(new URL("/api/health", target).href);
  assert.equal((await health.json()).externalSimulator, false);
  await page.goto(url);
  await wait(() => window.sim?.defaultChaseReady && window.sim.view.actorDiagnostics().ready);
  await page.evaluate(() => window.sim.pause(true));
  if (legacy) {
    await page.evaluate(() => {
      const sim = window.sim;
      sim.reset({ ...sim.world.config, densityProfile: undefined, traffic: 68, pedestrians: 190 });
      sim.pause(true);
    });
    await wait(() => window.sim.view.actorDiagnostics().ready);
  }
  report.opening = await collectOpening();
  await shot(legacy ? "legacy-opening" : "dense-opening");
  const o = report.opening;
  assert.ok(o.traffic >= 120 && o.people >= 260 && o.parked >= 120 &&
    o.traffic75 >= 17 && o.people75 >= 16 && o.parked75 >= 12 && o.narrowRoads.length && o.wideRoads,
  `Fresh Metro must start with the actual dense street population: ${JSON.stringify(o)}`);
  if ((await id("cameraBtn").textContent()).trim() === "Hide camera") await id("cameraBtn").click();
  await page.evaluate(() => window.sim.pause(false));
  report.normal = await foregroundTiming();
  await page.evaluate(() => window.sim.pause(true));
  await id("pakoBtn").click();
  await page.evaluate(() => {
    const world = window.sim.world, command = world.command;
    world.command = function (event, ...rest) {
      if (event.type !== "street-pursuit-start") return command.call(this, event, ...rest);
      world.command = command;
      return command.call(this, { ...event, config: { ...event.config, crazyMode: "metro-crazy-v1" } }, ...rest);
    };
  });
  await id("pursuitCrazyBtn").click();
  await wait(() => window.sim.world.pursuit?.crazy && !window.sim.paused);
  const initial = await sampleCrazy();
  const performance = await foregroundTiming();
  await page.evaluate(() => window.sim.pause(true));
  await shot("crazy-live");
  await id("chaseCamBtn").click();
  await wait(() => window.sim.renderDiagnostics().cameraPosition[1] > window.sim.world.player.y + 10);
  await page.evaluate(() => window.sim.pause(true));
  const active = await sampleCrazy(8.5);
  await shot("crazy-chasing");
  report.crazy = { initial, performance, active, status: await id("pursuitScene").textContent() };
  assert.equal(active.profile, "metro-crazy-v1");
  assert.equal(active.policy, expectedPolicy);
  assert.ok(active.idMatches && active.peopleAssigned === o.people && active.carsAssigned === o.traffic);
  assert.ok(active.actual >= 12 && active.routed >= 22 && active.carsClosing >= 8 && active.sectors.length >= 2 &&
    active.runners >= 55 && active.frontRunners >= 5 && active.maxStepM < .7 && active.peakPlansPerTick <= 1 &&
    active.driver === "active", `City-wide pressure requires actual NPC movement: ${JSON.stringify(active)}`);
  assert.ok(performance.fps >= 42 && performance.p95GapMs <= 35 && performance.ticksPerS >= 45,
    `Crazy Mode did not retain the foreground frame/step budget: ${JSON.stringify(performance)}`);
  await page.keyboard.press("i");
  await wait(() => window.sim.world.pursuit?.frozenDriver?.status === "manual");
  report.crazy.manualTakeover = true;
  await id("stopChaseBtn").click();
  report.crazy.sameCityAfterStop = await page.evaluate(() => {
    const sim = window.sim, { world, view } = sim, old = window.metroCrazyWitness;
    return world === old.world && view === old.view && world.roads === old.roads && world.player === old.player &&
      world.pursuit.phase === "stopped" && !world.pursuit.crazy &&
      [...old.vehicles, ...old.people].every(a => world.actors.includes(a)) &&
      old.parked.every(a => world.statics.includes(a));
  });
  assert.equal(report.crazy.sameCityAfterStop, true);
  await page.evaluate(() => {
    const sim = window.sim;
    sim.reset(sim.world.config);
    sim.pause(true);
  });
  await wait(() => window.sim.view.actorDiagnostics().ready);
  report.route = await routeTrial();
  await shot("mixed-route-local");
  assert.ok(report.route.wideM >= 12 && report.route.narrowM >= 8,
    `The live driver must actually traverse the local lane as well as a wider street: ${JSON.stringify(report.route)}`);
  await page.setViewportSize({ width: 540, height: 900 });
  const crazyButton = id("pursuitCrazyBtn");
  if (!await crazyButton.isVisible()) await id("pakoBtn").click();
  await crazyButton.waitFor({ state: "visible" });
  const box = await crazyButton.boundingBox();
  report.mobile = { width: 540, buttonOnscreen: box.x >= 0 && box.x + box.width <= 540 &&
    box.y >= 0 && box.y + box.height <= 900 };
  assert.ok(report.mobile.buttonOnscreen && await crazyButton.isEnabled());
  await shot("crazy-control-narrow");
  assert.deepEqual(report.errors, []);
} finally {
  await browser.close();
  await writeFile(join(output, "metro-crazy.json"), `${JSON.stringify(report, null, 2)}\n`);
}
