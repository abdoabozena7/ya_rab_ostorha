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
const expectedPolicy = createHash("sha256").update(await readFile(
  new URL("../public/threejs/pako-chase-ppo.json", import.meta.url))).digest("hex");
const { chromium } = createRequire(import.meta.url)(process.env.PLAYWRIGHT_MODULE || "playwright");
const browser = await chromium.launch({ headless: false, args: ["--force-device-scale-factor=1"] });
const legacy = variant === "--v1";
const report = { engine: "headed live City, deterministic fixed-step sampling", legacy, errors: [], samples: [] };

try {
  const page = await browser.newPage({ viewport: { width: 1280, height: 900 }, deviceScaleFactor: 1 });
  page.setDefaultTimeout(25000);
  page.on("pageerror", error => report.errors.push(error.message));
  page.on("response", response => {
    if (response.status() >= 400 && new URL(response.url()).pathname !== "/favicon.ico")
      report.errors.push(`${response.status()} ${response.url()}`);
  });
  const wait = (fn, value) => page.waitForFunction(fn, value, { timeout: 30000 });
  const id = name => page.locator(`#${name}`);
  const health = await page.request.get(new URL("/api/health", target).href);
  assert.equal((await health.json()).externalSimulator, false);
  await page.goto(url);
  await wait(() => window.sim?.defaultChaseReady && window.sim.view.actorDiagnostics().ready);
  await page.evaluate(legacy => {
    const sim = window.sim;
    sim.reset({ ...sim.world.config, terrainProfile: "cairo-surfaces-v1",
      densityProfile: undefined, traffic: 68, pedestrians: 190 });
    sim.pause(true);
    const { world, view } = sim;
    window.sustainedWitness = {
      world, view, player: world.player, actors: [...world.actors],
      patrolIds: new Set(), observedTraffic: new Set(), observedPeople: new Set(), approachSectors: new Set(),
      turns: 0, acceptedReverseS: 0, fastest: 0, maxPatrolStep: 0, twoSectorS: 0, turn: 0, turnDistance: 0,
    };
    if (!legacy) return;
    const command = world.command;
    world.command = function (event, ...rest) {
      return command.call(this, event.type === "street-pursuit-start"
        ? { ...event, config: { ...event.config, cityPackPressure: "metro-pack-pressure-v1",
          routeMemory: "observed-corridor-memory-v1" } } : event, ...rest);
    };
  }, legacy);
  await wait(() => window.sim.view.actorDiagnostics().ready);
  await id("pakoBtn").click();
  assert.equal(await id("pursuitLevel").inputValue(), "5", "Grand City Chase should open at Max");
  await id("pursuitRunBtn").click();
  await wait(() => window.sim.world.pursuit?.phase === "running");
  await page.evaluate(() => window.sim.pause(true));
  await id("chaseCamBtn").click();
  assert.equal(await page.evaluate(() => window.sim.chaseCameraStyle), "chasing");
  report.opening = await page.evaluate(() => {
    const { world, view } = window.sim, witness = window.sustainedWitness;
    for (const unit of world.pursuit.patrols) witness.patrolIds.add(unit.id);
    return {
      profile: world.pursuit.gta.config.cityPackPressure, vehicle: world.player.vehicleModel,
      sameCity: world === witness.world && view === witness.view && world.player === witness.player,
      traffic: world.capacity.traffic, people: world.capacity.pedestrians,
      checkpoint: world.pursuit.frozenDriver?.sha256, patrols: world.pursuit.patrols.size,
    };
  });
  assert.equal(report.opening.profile, legacy ? "metro-pack-pressure-v1" : "metro-pack-pressure-v2");
  assert.equal(report.opening.checkpoint, expectedPolicy);
  assert.ok(report.opening.sameCity && report.opening.traffic === 68 && report.opening.people === 190 &&
    report.opening.patrols >= 12);

  const sample = end => page.evaluate(async end => {
    const sim = window.sim, { world, view } = sim, s = world.pursuit, ego = world.player;
    const witness = window.sustainedWitness;
    const gap = u => Math.hypot(u.x - ego.x, u.z - ego.z);
    const angleDelta = (a, b) => Math.atan2(Math.sin(a - b), Math.cos(a - b));
    const sampleEnd = s.startedTick + end * 60;
    while (s.phase === "running" && world.tick < sampleEnd) {
      sim.step(Math.min(6, sampleEnd - world.tick));
      const sectors = new Set();
      for (const unit of s.patrols) {
        witness.patrolIds.add(unit.id);
        const displacement = Math.hypot(unit.x - unit.previous.x, unit.z - unit.previous.z);
        witness.maxPatrolStep = Math.max(witness.maxPatrolStep, displacement);
        witness.fastest = Math.max(witness.fastest, displacement * 60);
        if (unit.aiState !== "WRECKED" && displacement > 2 / 60 && gap(unit) <= 45) {
          const a = angleDelta(Math.atan2(unit.x - ego.x, unit.z - ego.z), ego.heading);
          const sector = Math.abs(a) <= .76 ? "ahead" : Math.abs(a) >= 2.37 ? "behind" : "side";
          sectors.add(sector);
          witness.approachSectors.add(sector);
        }
      }
      if (sectors.size >= 2) witness.twoSectorS += .1;
      const travelled = Math.hypot(ego.x - ego.previous.x, ego.z - ego.previous.z);
      if (sectors.size && travelled > .02) {
        witness.turn += angleDelta(ego.heading, ego.previous.heading) * 6;
        witness.turnDistance += travelled * 6;
        if (Math.abs(witness.turn) > .52 && witness.turnDistance >= 4) {
          witness.turns++;
          witness.turn = witness.turnDistance = 0;
        }
      } else {
        witness.turn = witness.turnDistance = 0;
      }
      if (ego.speed < -.8 && travelled > .013) witness.acceptedReverseS += .1;
      for (const actor of world.actorIndex.near(ego, 45)) {
        if (actor === ego || gap(actor) > 45 || s.patrols.has(actor)) continue;
        if (actor.type === "pedestrian") witness.observedPeople.add(actor.id);
        if (actor.type === "vehicle") witness.observedTraffic.add(actor.id);
      }
    }

    await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    const { cameraViewProjection: m, cameraPosition: eye, mainCalls } = sim.renderDiagnostics();
    const visible = [];
    for (const unit of s.patrols) {
      if (unit.aiState === "WRECKED" || gap(unit) > 52) continue;
      const record = view.roots.get(unit.id);
      if (!record?.root.visible || !record.visual || mainCalls <= 0) continue;
      const { x, y, z } = record.root.position;
      const h = y + unit.height * .7;
      const w = m[3] * x + m[7] * h + m[11] * z + m[15];
      if (w <= 1 || Math.abs((m[0] * x + m[4] * h + m[8] * z + m[12]) / w) > .96 ||
          Math.abs((m[1] * x + m[5] * h + m[9] * z + m[13]) / w) > .94) continue;
      const mid = { x: (x + eye[0]) / 2, z: (z + eye[2]) / 2 };
      const blocked = world.staticIndex.near(mid, 45 + Math.hypot(x - eye[0], z - eye[2]) / 2).some(site => {
        if (!(site.width > 0 && site.length > 0 && site.height > 0) || site.kind === "place-sign") return false;
        const c = Math.cos(site.heading ?? 0), s = Math.sin(site.heading ?? 0);
        const sx = eye[0] - site.x, sz = eye[2] - site.z, dx = x - eye[0], dz = z - eye[2];
        const floor = (site.y ?? .12) + (world.terrainElevationAt?.(site.x, site.z) ?? 0);
        const axes = [
          [sx * c - sz * s, dx * c - dz * s, -site.width / 2, site.width / 2],
          [sx * s + sz * c, dx * s + dz * c, -site.length / 2, site.length / 2],
          [eye[1], h - eye[1], floor, floor + site.height],
        ];
        let enter = 0, leave = .98;
        for (const [start, extent, lo, hi] of axes) {
          if (Math.abs(extent) < 1e-8) {
            if (start < lo || start > hi) return false;
            continue;
          }
          const a = (lo - start) / extent, b = (hi - start) / extent;
          enter = Math.max(enter, Math.min(a, b));
          leave = Math.min(leave, Math.max(a, b));
          if (enter > leave) return false;
        }
        return true;
      });
      if (!blocked) visible.push({ id: unit.id, gap: gap(unit), speedMps: unit.speed, heading: unit.heading });
    }
    return {
      t: (world.tick - s.startedTick) / 60, visible, phase: s.phase, speedMps: ego.speed,
      x: ego.x, z: ego.z, heading: ego.heading, travelled: s.metrics.distanceM,
      near: [...s.patrols].filter(unit => unit.aiState !== "WRECKED" && gap(unit) < 45).length,
      onRadio: [...s.patrols].filter(unit => unit.aiState === "RADIO_SUPPORT").length,
      arrivals: s.gta.pressure?.arrivals ?? 0, playerContacts: s.metrics.collisions,
      driverManeuver: s.frozenDriver?.lastDecision?.planner?.maneuver ?? null,
    };
  }, end);

  for (let t = .5; t <= 75; t += .5) {
    const row = await sample(t);
    report.samples.push(row);
    if ([6, 25, 40, 52, 60, 65, 70, 75].includes(t) || row.phase !== "running")
      await page.screenshot({ path: join(output, `chase-${t}s.png`), animations: "disabled" });
    if (row.phase !== "running") break;
  }
  const actual = await page.evaluate(() => {
    const { world } = window.sim, s = world.pursuit, t = window.sustainedWitness;
    return {
      seconds: (world.tick - s.startedTick) / 60, phase: s.phase, fastestPatrolMps: t.fastest,
      maxPatrolStepM: t.maxPatrolStep, approachSectors: t.approachSectors.size, sectors: [...t.approachSectors],
      distinctPatrolIds: t.patrolIds.size, twoSectorSeconds: t.twoSectorS,
      acceptedTurns: t.turns, reverseSeconds: t.acceptedReverseS, distanceM: s.metrics.distanceM,
      pedestrianContacts: s.metrics.pedestrianCollisions, civilianContacts: s.metrics.civilianVehicleContacts,
      contacts: s.metrics.collisions, ambientContacts: s.metrics.trafficCollisions,
      driver: s.frozenDriver?.status, decisions: s.frozenDriver?.decisions, arrivals: s.gta.pressure?.arrivals ?? 0,
      peopleSeenNear: t.observedPeople.size, trafficSeenNear: t.observedTraffic.size,
    };
  });
  const late = report.samples.filter(row => row.t >= 25 && row.t <= 65);
  let blank = 0, longestBlank = 0;
  for (const row of late) {
    blank = row.visible.length ? 0 : blank + .5;
    longestBlank = Math.max(longestBlank, blank);
  }
  report.run = {
    ...actual, lateBlankSeconds: longestBlank,
    lateVisibleFraction: late.filter(row => row.visible.length > 0).length / Math.max(1, late.length),
    lateTwoVisibleFraction: late.filter(row => row.visible.length > 1).length / Math.max(1, late.length),
  };
  assert.ok(actual.seconds >= 65 && report.run.lateVisibleFraction >= .65 &&
    report.run.lateTwoVisibleFraction >= .30 && longestBlank <= 10,
    `Late Chase did not sustain visible multi-car pressure: ${JSON.stringify(report.run)}`);
  assert.ok(actual.approachSectors >= 3 && actual.twoSectorSeconds >= 6 && actual.fastestPatrolMps > 25,
    `Patrols did not approach with physical pressure: ${JSON.stringify(report.run)}`);
  assert.ok(actual.acceptedTurns >= 4 && actual.distanceM >= 150 && actual.peopleSeenNear >= 15 && actual.trafficSeenNear >= 8,
    `The drive did not make physical maneuvers amid traffic and people: ${JSON.stringify(report.run)}`);
  assert.ok(actual.arrivals > 0 && actual.maxPatrolStepM < .85, "Backup must drive in with new IDs instead of teleporting");
  assert.equal(actual.pedestrianContacts, 0);
  assert.equal(actual.driver, "active");
  assert.ok(actual.decisions >= 600);
  await id("stopChaseBtn").click();
  report.sameCityOnStop = await page.evaluate(() => {
    const { world, view } = window.sim, t = window.sustainedWitness;
    return world === t.world && view === t.view && world.player === t.player &&
      world.pursuit.phase === "stopped" && t.actors.every(actor => world.actors.includes(actor));
  });
  assert.equal(report.sameCityOnStop, true);
  await id("pursuitLevel").selectOption("4");
  await id("pakoDriverManual").click();
  await id("pursuitRunBtn").click();
  await wait(() => window.sim.world.pursuit?.phase === "running");
  await page.evaluate(() => window.sim.pause(true));
  report.retry = await page.evaluate(() => {
    const { world, view } = window.sim, t = window.sustainedWitness;
    const { pursuit: run } = world;
    return world === t.world && view === t.view && run.level === 4 && !run.frozenDriver &&
      [...run.patrols].every(unit => !t.patrolIds.has(unit.id)) && t.actors.every(actor => world.actors.includes(actor));
  });
  assert.equal(report.retry, true);
  await id("stopChaseBtn").click();
  assert.deepEqual(report.errors, []);
} finally {
  await browser.close();
  await writeFile(join(output, "sustained-chase.json"), `${JSON.stringify(report, null, 2)}\n`);
}
