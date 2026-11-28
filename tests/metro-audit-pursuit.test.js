import assert from "node:assert/strict";
import test from "node:test";
import { CITY_FLYOVER_PROFILE } from "../src/core/city-flyover.js";
import { angleDelta, distance } from "../src/core/geometry.js";
import { METRO_CRAZY_FLEET } from "../src/core/metro-crazy.js";
import { AGGRESSIVE_CHASE_PRESENCE } from "../src/core/pako-aggressive-police.js";
import { METRO_CITY_CURBS } from "../src/core/pako-curb.js";
import { CITY_FAIR_POLICE, CITY_SUSTAINED_PACK, TACTICAL_PURSUIT_MODE } from "../src/core/pako-tactical-police.js";
import { DISPATCH_DAMAGE_FEEDBACK } from "../src/core/pursuit-gta.js";
import { updatePursuitResponse } from "../src/core/pursuit-response.js";
import { SpatialIndex } from "../src/core/spatial-index.js";
import { METRO_DENSE_CITY } from "../src/core/unified-city.js";
import { World } from "../src/core/world.js";

const city = ({ legacy = false, ...config } = {}) => new World({
  cityVersion: 5, traffic: 0, pedestrians: 0,
  ...(legacy ? {} : { cityIntegrity: "city-integrity-v1" }),
  ...config,
}, "metro");
const sustain = {
  chasePresence: AGGRESSIVE_CHASE_PRESENCE, tacticalPursuit: TACTICAL_PURSUIT_MODE,
  policeFairness: CITY_FAIR_POLICE, cityPackPressure: CITY_SUSTAINED_PACK,
};
const forward = { steer: 0, throttle: .6, brake: 0, gear: 1 };
const start = (world, config, level = 1) => world.command({
  type: "street-pursuit-start", level, variant: "gta",
  config: { ruleset: "dispatch-v1", maxActivePatrols: 0, enableRoadblocks: false, ...config },
});
const drive = (world, action = forward) => {
  world.command({ type: "pursuit-drive", action });
  world.step();
};

function hitWall(offset, legacy = false) {
  const world = city({ legacy });
  const { player } = world;
  const wall = {
    id: "audit-long-wall", type: "static", kind: "wall", width: 12, length: .25, height: 2,
    x: player.x + player.length / 2 + .24, z: player.z - offset, heading: Math.PI / 2,
  };
  world.statics.push(wall);
  world.staticIndex = new SpatialIndex(world.statics);
  start(world, { damageFeedback: DISPATCH_DAMAGE_FEEDBACK });
  player.speed = 14;
  drive(world);
  assert.equal(player.vehicle.contact?.hitId, wall.id);
  assert.equal(player.vehicle.damage.lastImpact?.side, "front");
  return player.vehicle.damage;
}

test("audit #21 localizes damage to the struck patch regardless of wall center", () => {
  const leftCenter = hitWall(-4), rightCenter = hitWall(4);
  assert.equal(leftCenter.lastImpact.energyJ, rightCenter.lastImpact.energyJ);
  assert.deepEqual(leftCenter.parts, rightCenter.parts, "the same full bumper face takes the same damage");
  assert.deepEqual(leftCenter.lastImpact, rightCenter.lastImpact);
  assert.ok(Math.abs(leftCenter.lastImpact.lateralOffsetM) < 1e-8);
  assert.equal(leftCenter.parts.mirrorLeft.damage, 0);
  assert.equal(leftCenter.parts.mirrorRight.damage, 0);

  // With the same 12 m wall, contact can instead land at a real endpoint.
  const leftCorner = hitWall(-6.6), rightCorner = hitWall(6.6);
  assert.ok(leftCorner.lastImpact.lateralOffsetM < -.6);
  assert.ok(rightCorner.lastImpact.lateralOffsetM > .6);
  assert.equal(leftCorner.parts.mirrorLeft.detached, true);
  assert.equal(leftCorner.parts.mirrorRight.detached, false);
  assert.equal(rightCorner.parts.mirrorLeft.detached, false);
  assert.equal(rightCorner.parts.mirrorRight.detached, true);

  const oldLeft = hitWall(-4, true), oldRight = hitWall(4, true);
  assert.equal(oldLeft.parts.mirrorLeft.detached, true, "unversioned damage retains its original outcome");
  assert.equal(oldRight.parts.mirrorRight.detached, true);
});

function expiredWreckFixture(legacy) {
  const world = city({ legacy });
  start(world, { ...sustain, maxActivePatrols: 4 }, 5);
  const { player, pursuit } = world;
  const [watcher, ...wrecks] = pursuit.patrols;
  assert.equal(wrecks.length, 3);
  world.tick = pursuit.startedTick + 240;
  for (const [i, wreck] of wrecks.entries()) Object.assign(wreck, {
    x: player.x + 8 + i * 10, z: player.z, heading: Math.PI / 2, speed: 0,
    aiState: "WRECKED", health: 0, wreckUntilTick: world.tick - 1,
  });
  Object.assign(watcher, { x: player.x - 22, z: player.z, heading: -Math.PI / 2, speed: 0 });
  return { world, player, pursuit, watcher, wrecks };
}

test("audit #47 expired wrecks remain solid without spending a sustained backup slot", () => {
  const old = expiredWreckFixture(true);
  old.watcher.heading = Math.PI / 2;
  updatePursuitResponse(old.world);
  assert.deepEqual([...old.pursuit.response.sightedBy], [old.watcher]);
  old.world.step();
  assert.equal(old.pursuit.gta.pressure.arrivals, 0, "legacy dispatch retains its original capacity rule");

  const { world, player, pursuit, watcher, wrecks } = expiredWreckFixture(false);
  updatePursuitResponse(world);
  assert.equal(pursuit.response.unitsInContact, 0);
  world.step();
  assert.equal(pursuit.gta.pressure.arrivals, 0, "an empty slot must not authorize unseen backup");

  const opening = new Set(pursuit.patrols);
  watcher.heading = Math.PI / 2;
  updatePursuitResponse(world);
  assert.deepEqual([...pursuit.response.sightedBy], [watcher]);
  world.step();
  assert.equal(pursuit.gta.pressure.arrivals, 1, "verified contact and a free active slot allow backup");
  const arrival = [...pursuit.patrols].find(unit => !opening.has(unit));
  assert.ok(arrival && distance(arrival.previous, player) >= 62 && distance(arrival, arrival.previous) > .05);
  assert.ok(wrecks.every(wreck => world.actors.includes(wreck)));

  const [wreck] = wrecks;
  Object.assign(player, { x: wreck.x - (wreck.length + player.length) / 2 - .1, speed: 14 });
  drive(world);
  assert.equal(player.vehicle.contact?.hitId, wreck.id, "capacity changes must not erase the collider");
});

const smooth = value => (1 - Math.cos(Math.PI * Math.max(0, Math.min(1, value)))) / 2;
const curbTarget = x => -109.3 + 5.16 * (smooth((x + 252) / 17) - smooth((x + 224) / 17));
function curbAction(player) {
  const z = curbTarget(player.x);
  const slope = (curbTarget(player.x + .1) - z) / .1;
  const heading = Math.PI / 2 - Math.atan((z - player.z) * .45 + slope);
  return {
    steer: Math.max(-.7, Math.min(.7, angleDelta(heading, player.heading) * 1.7)),
    throttle: player.speed < 2.30 ? .8 : 0, brake: 0, gear: 1,
  };
}

const curbSample = ({ x, y, z, heading, speed, curbSupportId, reason, vehicle }) => ({
  x, y, z, heading, speed, curbSupportId, reason, contact: vehicle.contact, scraping: vehicle.interaction.scraping,
});

test("audit #49 frozen actuator mode survives JSON replay through the Crazy curb traversal", () => {
  const mode = { type: "pursuit-driver-physics", active: true };
  for (const legacy of [true, false]) {
    const world = city({ legacy, densityProfile: METRO_DENSE_CITY, terrainProfile: CITY_FLYOVER_PROFILE, seed: "pako-curb-local-dev" });
    start(world, { ...sustain, curbSupport: METRO_CITY_CURBS, crazyMode: METRO_CRAZY_FLEET }, 5);
    world.pursuit.frozenDriver = { status: "active" };
    world.command(mode);
    const trajectory = [];
    for (let i = 0; i < (legacy ? 327 : 360); i++) {
      drive(world, curbAction(world.player));
      trajectory.push(curbSample(world.player));
    }

    const recording = JSON.parse(JSON.stringify(world.replay()));
    assert.equal(Object.hasOwn(recording.config, "cityIntegrity"), !legacy);
    assert.deepEqual(recording.events.filter(event => event.command.type === mode.type), [{ tick: 0, command: mode }]);
    const replay = World.reconstruct(recording, () => true);
    const events = recording.events.filter(event => event.command.type !== mode.type);
    const unrecorded = World.reconstruct({ ...recording, events }, () => true);
    let feltManualScrub = false;
    for (const [i, expected] of trajectory.entries()) {
      const step = replay.next(), control = unrecorded.next();
      assert.equal(step.done, false);
      assert.equal(control.done, false);
      assert.deepEqual(curbSample(step.value.player), expected, `accepted state at tick ${i + 1}`);
      if (!legacy && i === 0) control.value.pursuit.frozenDriver = { status: "active" };
      const actual = curbSample(control.value.player);
      feltManualScrub ||= expected.scraping.kind === "curb" && actual.scraping.kind === "curb" &&
        expected.speed - actual.speed > .01;
    }
    const finished = replay.next(), control = unrecorded.next();
    assert.equal(finished.done, true);
    assert.equal(control.done, true);
    assert.equal(finished.value.pursuit.frozenDriver, undefined, "replay must not need a driver object");
    assert.ok(feltManualScrub, "an unrecorded actuator retains manual curb deflection");
    if (legacy) {
      assert.equal(world.player.speed.toFixed(5), "2.29733");
      assert.equal(control.value.player.speed.toFixed(5), "2.27817", "old recordings retain their original curb physics");
    }
  }
});
