import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { createRequire } from "node:module";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";

const [url, variant] = process.argv.slice(2);
const target = new URL(url);
assert.ok(target.protocol === "http:" && target.hostname === "127.0.0.1", "Pass an owned City loopback URL");
const output = process.env.PROVE_IT_OUTPUT_DIR;
assert.ok(output, "Set PROVE_IT_OUTPUT_DIR to a fresh evidence path");
const incumbent = variant === "--incumbent";
const policyHash = createHash("sha256").update(await readFile(
  new URL("../public/threejs/pako-chase-ppo.json", import.meta.url))).digest("hex");
const { chromium } = createRequire(import.meta.url)(process.env.PLAYWRIGHT_MODULE || "playwright");
const browser = await chromium.launch({ headless: false, args: ["--force-device-scale-factor=1"] });
const report = { incumbent, environment: "headed foreground Chromium; original Metro City", errors: [] };
const page = await browser.newPage({ viewport: { width: 1280, height: 800 }, deviceScaleFactor: 1 });
page.setDefaultTimeout(28000);
page.on("pageerror", error => report.errors.push(error.message));
page.on("response", response => {
  const path = new URL(response.url()).pathname;
  if (response.status() >= 400 && path !== "/favicon.ico") report.errors.push(`${response.status()} ${response.url()}`);
});
const id = key => page.locator(`#${key}`);
const wait = (fn, value) => page.waitForFunction(fn, value, { timeout: 29000 });
const frames = () => page.evaluate(() => new Promise(resolve =>
  requestAnimationFrame(() => requestAnimationFrame(() => requestAnimationFrame(resolve)))));
const shot = name => page.screenshot({ path: join(output, `fleet-${name}.png`), animations: "disabled" });

function stepTo(target) {
  return page.evaluate(async target => {
    const sim = window.sim, { world, view } = sim;
    const run = world.pursuit, w = window.fleetWitness;
    const step = world.step;
    world.step = function (...args) {
      const observed = step.apply(this, args);
      if (run.phase === "running") w.sample();
      return observed;
    };
    try {
      while (run.phase === "running" && world.tick - run.startedTick < target) {
        sim.step(Math.min(6, target - (world.tick - run.startedTick)));
      }
    } finally {
      world.step = step;
    }
    await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    const close = [], local = [], tuk = [];
    for (const [actorId, entry] of w.moved) {
      if (entry.site.vehicleKind === "tuktuk") tuk.push(actorId);
      if (entry.startRange <= 75) local.push(actorId);
      if (entry.startRange <= 75 && entry.maxDistance < 14) {
        const prop = view.metroParked.find(prop => prop.site.id === actorId);
        close.push({ id: actorId, ghost: Boolean(prop?.origSite || prop?.root),
          inMotionRender: Boolean(view.roots.get(actorId)?.root.visible) });
      }
    }
    return {
      version: run.gta.config.crazyMode, actual: (world.tick - run.startedTick) / 60, phase: run.phase,
      actorAssignments: run.crazy?.cars.size ?? 0, runners: run.crazy?.people.size ?? 0,
      parkedEligible: run.crazy?.parking?.slots.size ?? 0, launched: run.crazy?.parking?.released ?? 0,
      parkedMoved: w.moved.size, parkedTuktuksMoved: tuk.length, nearbyDepartures: local.length, closeRender: close,
      behindCars: w.closing.size, behindParked: [...w.closing].filter(car => w.parked.has(car)).length,
      behindTuktuks: [...w.closing].filter(car => w.tuktukIds.has(car)).length,
      continuousTailCars: w.continuous.size, tailIds: [...w.continuous],
      fastestCivilianMps: w.fastest, maxParkedStepM: w.maxStep, wrongIdentity: [...w.invalid],
      duplicate: [...w.duplicates], routedWitnesses: [...w.moved].slice(0, 10).map(([id, entry]) =>
        ({ id, kind: entry.site.vehicleKind, startRangeM: entry.startRange,
          maxDistanceM: entry.maxDistance, releasedAtS: entry.releasedAt / 60 })),
      acceptedMotionM: run.metrics.distanceM, contacts: run.metrics.collisions,
      personContacts: run.metrics.pedestrianCollisions, civilianContacts: run.metrics.civilianVehicleContacts,
      driver: run.frozenDriver?.status, policy: run.frozenDriver?.sha256,
    };
  }, Math.round(target * 60));
}

function foregroundTiming() {
  return page.evaluate(async () => {
    const sim = window.sim, opening = sim.renderDiagnostics().renderedFrames, tick = sim.world.tick;
    const gaps = [];
    let start, previous, end;
    await new Promise(resolve => {
      function next(time) {
        start ??= time;
        if (previous !== undefined) gaps.push(time - previous);
        previous = end = time;
        if (time - start < 5100) requestAnimationFrame(next);
        else resolve();
      }
      requestAnimationFrame(next);
    });
    const rendered = sim.renderDiagnostics(), seconds = (end - start) / 1000;
    gaps.sort((a, b) => a - b);
    return { seconds, fps: (rendered.renderedFrames - opening) / seconds, ticksPerS: (sim.world.tick - tick) / seconds,
      p95GapMs: gaps[Math.floor((gaps.length - 1) * .95)], renderer: rendered.graphicsAdapter,
      draws: rendered.mainCalls, renderPixels: [rendered.width, rendered.height], phase: sim.world.pursuit.phase };
  });
}

try {
  const health = await page.request.get(new URL("/api/health", target).href);
  assert.equal((await health.json()).externalSimulator, false);
  await page.goto(url);
  await wait(() => window.sim?.defaultChaseReady && window.sim.view.actorDiagnostics().ready);
  report.opening = await page.evaluate(incumbent => {
    const { sim } = window;
    sim.reset(sim.world.config);
    sim.pause(true);
    const { world, view } = sim, player = world.player;
    const parked = new Map(world.statics.filter(o => o.kind === "parked-vehicle").map(o => [o.id, { site: o,
      x: o.x, z: o.z, startRange: Math.hypot(o.x - player.x, o.z - player.z) }]));
    const traffic = world.actors.filter(a => a.type === "vehicle" && a !== player);
    const w = window.fleetWitness = { world, view, player, roads: world.roads, original: [...world.actors], parked,
      moved: new Map(), invalid: new Set(), duplicates: new Set(), closing: new Set(), continuous: new Set(),
      streak: new Map(), fastest: 0, maxStep: 0, tuktukIds: new Set() };
    w.sample = () => {
      const run = world.pursuit;
      const sin = Math.sin(player.heading), cos = Math.cos(player.heading);
      for (const actor of world.actors) {
        if (actor.type !== "vehicle" || actor === player || run.patrols.has(actor)) continue;
        const previous = actor.previous;
        if (!previous) continue;
        const dx = actor.x - player.x, dz = actor.z - player.z;
        const d = Math.hypot(dx, dz), travelled = Math.hypot(actor.x - previous.x, actor.z - previous.z);
        const pace = travelled * 60, isTuk = actor.kind === "tuktuk";
        if (isTuk) w.tuktukIds.add(actor.id);
        w.fastest = Math.max(w.fastest, pace);
        const curb = parked.get(actor.id);
        if (curb) {
          if (world.staticIndex.near(curb, 1).some(body => body.id === actor.id)) w.duplicates.add(actor.id);
          if (actor.kind !== curb.site.vehicleKind || actor.width !== curb.site.width ||
              actor.length !== curb.site.length) w.invalid.add(actor.id);
          const displacement = Math.hypot(actor.x - curb.x, actor.z - curb.z);
          if (displacement > 3 && !w.moved.has(actor.id))
            w.moved.set(actor.id, { ...curb, maxDistance: displacement, releasedAt: world.tick - run.startedTick });
          const entry = w.moved.get(actor.id);
          if (entry) entry.maxDistance = Math.max(entry.maxDistance, displacement);
          w.maxStep = Math.max(w.maxStep, travelled);
        }
        const before = player.previous;
        if (before && d < 70 && pace > 2 && player.speed > .8 &&
            dx * sin + dz * cos < -.7 * d && Math.cos(actor.heading - player.heading) > .72) {
          const oldRange = Math.hypot(previous.x - before.x, previous.z - before.z);
          if (oldRange - d > .004) w.closing.add(actor.id);
          const last = w.streak.get(actor.id);
          const count = last?.tick === world.tick - 1 ? last.count + 1 : 1;
          if (count >= 60) w.continuous.add(actor.id);
          w.streak.set(actor.id, { tick: world.tick, count });
        } else {
          w.streak.delete(actor.id);
        }
      }
    };
    const command = world.command;
    world.command = function (event, ...rest) {
      if (event.type !== "street-pursuit-start") return command.call(this, event, ...rest);
      world.command = command;
      const result = command.call(this, incumbent
        ? { ...event, config: { ...event.config, crazyMode: "metro-crazy-v1" } } : event, ...rest);
      queueMicrotask(() => sim.pause(true));
      return result;
    };
    return { profile: world.config.densityProfile, parked: parked.size, traffic: traffic.length,
      people: world.capacity.pedestrians, model: player.vehicleModel,
      parkedTuktuks: [...parked.values()].filter(o => o.site.vehicleKind === "tuktuk").length };
  }, incumbent);
  await wait(() => window.sim.view.actorDiagnostics().ready);
  await frames();
  await shot("initial-parking");
  await id("pakoBtn").click();
  await id("pursuitCrazyBtn").click();
  await wait(() => window.sim.paused && window.sim.world.pursuit?.phase === "running");

  const release = await stepTo(5.5);
  await frames();
  await shot("pulling-out");
  report.release = release;
  if (!incumbent) {
    report.beforeTiming = await stepTo(13);
    assert.ok(release.actual >= 4 && release.launched >= 12, "Performance sample must include at least 12 real curb starts");
    await page.evaluate(() => window.sim.pause(false));
    report.performance = await foregroundTiming();
    await page.evaluate(() => window.sim.pause(true));
  }
  await id("chaseCamBtn").click();
  await wait(() => window.sim.renderDiagnostics().cameraPosition[1] > window.sim.world.player.y + 10);
  await stepTo(20);
  await frames();
  await shot("tailing");
  report.fleet = await stepTo(incumbent ? 24 : 32);
  await frames();
  if (!incumbent) await shot("late-pack");
  const f = report.fleet, o = report.opening;
  assert.ok(f.parkedEligible === o.parked && f.parkedMoved >= 60 &&
    f.parkedTuktuksMoved >= 3 && f.nearbyDepartures >= 5,
  `Crazy Mode must mobilize the real parked fleet: ${JSON.stringify(f)}`);
  assert.ok(f.actual >= 24 && f.policy === policyHash && f.driver === "active" &&
    f.actorAssignments >= 128 && f.runners === 280 && f.maxParkedStepM < .67 &&
    f.wrongIdentity.length === 0 && f.duplicate.length === 0);
  assert.ok(release.closeRender.some(car => car.inMotionRender) &&
    release.closeRender.every(car => !car.ghost), "a nearby departure must show its dynamic model but no original static ghost");
  assert.ok(f.behindCars >= 4 && f.behindParked >= 1 && f.behindTuktuks >= 1 &&
    f.continuousTailCars >= 3 && f.fastestCivilianMps > 14,
  `Actual moving cars must close and remain behind the player: ${JSON.stringify(f)}`);
  const perf = report.performance;
  assert.ok(perf.fps >= 42 && perf.p95GapMs <= 35 && perf.ticksPerS >= 45 && perf.phase === "running",
    `The live full-population fleet must retain the frame budget: ${JSON.stringify(perf)}`);
  await id("stopChaseBtn").click();
  await frames();
  report.restored = await page.evaluate(() => {
    const { world, view } = window.sim, w = window.fleetWitness;
    const parked = new Map(world.statics.filter(o => o.kind === "parked-vehicle").map(site => [site.id, site]));
    return { sameCity: w.world === world && w.view === view && w.player === world.player &&
      w.roads === world.roads && w.original.every(actor => world.actors.includes(actor)) &&
      world.pursuit.phase === "stopped" && !world.pursuit.crazy,
    parkedBack: [...parked].filter(([id, site]) => w.parked.get(id)?.site === site).length,
    lingeringMoves: world.actors.filter(actor => w.parked.has(actor.id)).length };
  });
  assert.ok(report.restored.sameCity && report.restored.parkedBack >= o.parked - 2 && report.restored.lingeringMoves === 0);
  assert.deepEqual(report.errors, []);
} finally {
  await browser.close();
  await writeFile(join(output, "crazy-fleet.json"), `${JSON.stringify(report, null, 2)}\n`);
}
