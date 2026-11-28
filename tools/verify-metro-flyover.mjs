import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";

const [url, arg] = process.argv.slice(2);
const target = new URL(url);
assert.ok(target.protocol === "http:" && target.hostname === "127.0.0.1", "Pass an owned City loopback URL");
const output = process.env.PROVE_IT_OUTPUT_DIR;
assert.ok(output, "Set PROVE_IT_OUTPUT_DIR to a fresh evidence path");
const incumbent = arg === "--incumbent";
const { chromium } = createRequire(import.meta.url)(process.env.PLAYWRIGHT_MODULE || "playwright");
const browser = await chromium.launch({ headless: false, args: ["--force-device-scale-factor=1"] });
const page = await browser.newPage({ viewport: { width: 1280, height: 800 }, deviceScaleFactor: 1 });
page.setDefaultTimeout(25000);
const id = key => page.locator(`#${key}`);
const report = { incumbent, environment: "headed Chromium; controlled placements in the actual Metro World", errors: [] };
page.on("pageerror", error => report.errors.push(error.message));
page.on("response", response => {
  if (response.status() >= 400 && new URL(response.url()).pathname !== "/favicon.ico")
    report.errors.push(`${response.status()} ${response.url()}`);
});
const ready = () => page.waitForFunction(() => window.sim?.defaultChaseReady && window.sim.view.actorDiagnostics().ready);

async function stage(pose, model = "king-long-microbus") {
  const start = await page.evaluate(({ pose, model, incumbent }) => {
    const sim = window.sim;
    sim.reset({ ...sim.world.config, ...(incumbent ? { terrainProfile: "cairo-surfaces-v1" } : {}),
      traffic: 0, pedestrians: 0 });
    sim.pause(true);
    const { world, view } = sim;
    if ((world.player.vehicleModel ?? "jetour-t2") !== model) {
      const selected = world.command({ type: "player-vehicle", model });
      if (!selected.ok) throw new Error(selected.error);
    }
    const { player } = world;
    Object.assign(player, pose);
    Object.assign(player.previous ??= {}, pose);
    window.flyoverWitness = { world, view, player, roads: world.roads, pose, samples: [] };
    return { x: pose.x, z: pose.z, model: player.vehicleModel ?? "jetour-t2",
      profile: world.config.terrainProfile, terrainGround: world.terrainElevationAt(player.x, player.z) };
  }, { pose, model, incumbent });
  await ready();
  return start;
}

function advance(untilX, maxTicks, impact = false) {
  return page.evaluate(({ untilX, maxTicks, impact }) => {
    const sim = window.sim, { world, view } = sim, p = world.player;
    const w = window.flyoverWitness;
    const command = { steer: 0, throttle: .65, brake: 0, gear: 1 };
    const chasing = world.pursuit?.phase === "running";
    sim.command(chasing ? { type: "pursuit-drive", action: command } : { type: "manual", ...command });
    let first = null;
    for (let i = 0; i < maxTicks && (untilX === null || p.x < untilX); i++) {
      sim.step();
      const v = p.vehicle, ground = p.ground;
      const row = { tick: world.tick, x: p.x, z: p.z, pitchRad: ground?.pitchRad ?? null,
        heightM: ground?.heightM ?? null, twistM: ground?.twistM ?? null,
        grade: v.surface?.gradeSin ?? 0, speed: p.speed, contacts: v.damage.impactCount };
      w.samples.push(row);
      if (p.vehicle.contact?.hitId && !first) {
        first = { hitId: v.contact.hitId, body: row, energyJ: v.damage.lastImpact?.energyJ ?? 0,
          closingMps: v.damage.lastImpact?.closingSpeedMps ?? 0, normal: v.contact.normal,
          sensorHits: world.sensors.rays.map(ray => ray.hitId).filter(Boolean),
          metricImpactId: world.pursuit?.metrics.impact?.actorId ?? null };
        if (impact) break;
      }
    }
    const rows = w.samples, heights = rows.map(r => r.heightM ?? 0);
    const climbM = Math.max(...heights) - Math.min(...heights);
    const maxVerticalStepM = heights.reduce((m, h, i) => i ? Math.max(m, Math.abs(h - heights[i - 1])) : m, 0);
    const supportMaxTwistM = Math.max(...rows.map(r => Math.abs(r.twistM ?? 0)));
    const final = rows.at(-1), wall = first && world.statics.find(o => o.id === first.hitId);
    const spanX = Math.abs(Math.sin(p.heading)) * p.length / 2 + Math.abs(Math.cos(p.heading)) * p.width / 2;
    const spanZ = Math.abs(Math.cos(p.heading)) * p.length / 2 + Math.abs(Math.sin(p.heading)) * p.width / 2;
    return { ...(first ?? {}), final, climbM, maxVerticalStepM, supportMaxTwistM,
      peakGrade: Math.max(...rows.map(r => r.grade)), minGrade: Math.min(...rows.map(r => r.grade)),
      maxHeightM: Math.max(...heights), contacts: final.contacts,
      noWallPenetration: !wall || (first.normal.x > .8 ? p.x + spanX <= wall.x - wall.length / 2 + 1e-5
        : p.z + spanZ <= wall.z - wall.width / 2 + 1e-5),
      movedM: Math.hypot(p.x - w.pose.x, p.z - w.pose.z),
      sameCity: w.world === world && w.view === view && w.player === p && w.roads === world.roads,
      samples: rows.filter((_, i) => i % 30 === 0 || i === rows.length - 1),
    };
  }, { untilX, maxTicks, impact });
}

async function shot(name, pos, lookAt) {
  const geometry = await page.evaluate(async ({ pos, lookAt }) => {
    const sim = window.sim, { world, view } = sim, p = world.player;
    sim.setFreeCameraShot({ pos, lookAt });
    await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    const root = view.roots.get(p.id).root, walls = view.scene.getObjectByName("road-retaining-walls");
    const prev = p.previous?.ground ?? p.ground;
    const at = p.ground?.heightM;
    const expectedY = at == null ? null : .12 + at + (p.y ?? 0);
    return { pose: root.position.toArray(), pitchRad: root.rotation.x,
      supportY: at, mountY: world.sensors.mounts.telemetry.position.y,
      renderHeightMatches: expectedY !== null && Math.abs(root.position.y - expectedY) <
        .026 + Math.abs(at - prev.heightM),
      wallTriangles: walls ? walls.geometry.index.count / 3 : 0 };
  }, { pos, lookAt });
  await page.screenshot({ path: join(output, `flyover-${name}.png`), animations: "disabled" });
  return geometry;
}

try {
  const health = await page.request.get(new URL("/api/health", target).href);
  assert.equal((await health.json()).externalSimulator, false);
  await page.goto(url);
  await ready();
  report.publicCity = await page.evaluate(() => {
    const { world } = window.sim;
    return { environment: world.environment, cityVersion: world.config.cityVersion, profile: world.config.terrainProfile,
      people: world.capacity.pedestrians, cars: world.capacity.traffic, deckRoad: world.terrain?.flyover?.road.id,
      rails: world.statics.filter(o => o.kind === "flyover-wall").length };
  });
  assert.equal(report.publicCity.environment, "metro");
  assert.equal(report.publicCity.cars, 128);
  assert.equal(report.publicCity.people, 280);
  const sidePose = { x: 57, z: 239.6, heading: .55, speed: 7.2 };
  const sideStart = await stage(sidePose);
  report.side = { start: sideStart, ...await advance(null, 78, true) };
  report.side.render = await shot(incumbent ? "old-wall" : "side-contact",
    { x: 52.5, y: 7, z: 250.8 }, { x: 60, y: 3.2, z: 242.2 });
  assert.ok(report.side.hitId?.includes("ramses-flyover-wall") && report.side.energyJ > 300 &&
    report.side.noWallPenetration && report.side.movedM < 4,
  `Flyover side must deliver an actual wall impact: ${JSON.stringify(report.side)}`);
  assert.ok(report.side.render.renderHeightMatches && report.side.render.wallTriangles > 0 &&
    report.side.sensorHits.includes(report.side.hitId));

  const rampStart = await stage({ x: 28, z: 240.6, heading: Math.PI / 2, speed: 5 });
  await advance(46, 250);
  const uphill = await shot("uphill", { x: 39, y: 5.7, z: 231.5 }, { x: 49, y: 2, z: 239 });
  await advance(61, 190);
  const crest = await shot("crest", { x: 54, y: 7.3, z: 248 }, { x: 61.5, y: 3.45, z: 239 });
  report.ramp = { start: rampStart, ...await advance(88, 265), uphill, crest };
  assert.ok(report.ramp.final.x >= 88 && report.ramp.final.heightM <= .08 && report.ramp.climbM >= 2.45 &&
    report.ramp.peakGrade >= .08 && report.ramp.minGrade <= -.08 && report.ramp.contacts === 0 &&
    report.ramp.maxVerticalStepM <= .13 && report.ramp.supportMaxTwistM < .08);
  assert.ok(uphill.renderHeightMatches && uphill.pitchRad < -.08 && crest.renderHeightMatches);

  const mouthStart = await stage({ x: 31, z: 243.48, heading: Math.PI / 2, speed: 7.2 }, "jetour-t2");
  report.mouth = { start: mouthStart, ...await advance(null, 90, true) };
  report.mouth.render = await shot("entrance-contact",
    { x: 32, y: 3.7, z: 247 }, { x: 40.5, y: 1.6, z: 241.5 });
  assert.ok(report.mouth.hitId?.includes("ramses-flyover-wall") && report.mouth.energyJ > 300 &&
    report.mouth.noWallPenetration && report.mouth.final.x < 38 && report.mouth.start.model === "jetour-t2");

  const lowStart = await stage({ x: 79.4, z: 224.8, heading: Math.atan2(4, 3), speed: 6 });
  report.low = { start: lowStart, ...await advance(113, 430) };
  report.low.render = await shot("low-junction", { x: 104, y: 6.5, z: 239 }, { x: 106, y: 1, z: 246 });
  assert.ok(report.low.final.z > 248 && report.low.movedM > 28 && report.low.maxHeightM <= .35 &&
    report.low.contacts === 0 && report.low.render.renderHeightMatches);

  const chaseStart = await stage(sidePose);
  await id("pakoBtn").click();
  await id("pakoDriverManual").click();
  await page.evaluate(() => {
    const sim = window.sim, world = sim.world, command = world.command;
    world.command = function (event, ...rest) {
      if (event.type !== "street-pursuit-start") return command.call(this, event, ...rest);
      world.command = command;
      const result = command.call(this, event, ...rest);
      queueMicrotask(() => sim.pause(true));
      return result;
    };
  });
  await id("pursuitRunBtn").click();
  await page.waitForFunction(() => window.sim.paused && window.sim.world.pursuit?.phase === "running");
  report.chase = { start: chaseStart, ...await advance(null, 72, true) };
  report.chase.render = await shot("chase-contact",
    { x: 53.5, y: 7.4, z: 247 }, { x: 60, y: 3.2, z: 240.7 });
  assert.ok(report.chase.hitId?.includes("ramses-flyover-wall") && report.chase.energyJ > 300 &&
    report.chase.metricImpactId === report.chase.hitId && report.chase.noWallPenetration);
  await id("stopChaseBtn").click();
  const stopped = await page.evaluate(() => {
    const sim = window.sim, w = window.flyoverWitness;
    return sim.world === w.world && sim.view === w.view && sim.world.player === w.player &&
      sim.world.roads === w.roads && sim.world.pursuit.phase === "stopped";
  });
  report.city = { sameCity: stopped && [report.side, report.ramp, report.mouth, report.low, report.chase].every(r => r.sameCity) };
  assert.ok(report.city.sameCity && report.publicCity.deckRoad === "clot-bey-avenue");
  assert.deepEqual(report.errors, []);
} finally {
  await browser.close();
  await writeFile(join(output, "metro-flyover.json"), `${JSON.stringify(report, null, 2)}\n`);
}
