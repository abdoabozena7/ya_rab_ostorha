import assert from "node:assert/strict";
import test from "node:test";
import { angleDelta, bodyOnRoad, distance, overlaps, roadFrame, roadProject } from "../src/core/geometry.js";
import { stageAiSurviveEncirclement } from "../src/core/ai-survive.js";
import { NATURAL_CROWD_PROFILE } from "../src/core/pedestrian.js";
import { METRO_CRAZY_FLEET, METRO_CRAZY_MODE } from "../src/core/metro-crazy.js";
import { AGGRESSIVE_CHASE_PRESENCE } from "../src/core/pako-aggressive-police.js";
import { METRO_CITY_CURBS } from "../src/core/pako-curb.js";
import { CITY_FAIR_POLICE, CITY_SUSTAINED_PACK, TACTICAL_PURSUIT_MODE } from "../src/core/pako-tactical-police.js";
import { SpatialIndex } from "../src/core/spatial-index.js";
import { METRO_DENSE_CITY } from "../src/core/unified-city.js";
import { World } from "../src/core/world.js";
import { selectSensorEscapeGoal } from "../src/reinforcement/pako-smart-escape.js";

const config = {
  ruleset: "dispatch-v1", chasePresence: AGGRESSIVE_CHASE_PRESENCE, cityPackPressure: CITY_SUSTAINED_PACK,
  tacticalPursuit: TACTICAL_PURSUIT_MODE, policeFairness: CITY_FAIR_POLICE, curbSupport: METRO_CITY_CURBS,
  maxActivePatrols: 0,
};
const start = (world, config) => world.command({ type: "street-pursuit-start", level: 5, variant: "gta", config });
const cityIntegrity = "city-integrity-v1";

test("AI Survive stages a moving, solid pocket in Metro and replays its start and cleanup", () => {
  const world = new World({ seed: "survive-alpha-01", cityVersion: 5, densityProfile: METRO_DENSE_CITY,
    cityIntegrity, pedestrianRealism: NATURAL_CROWD_PROFILE, traffic: 20, pedestrians: 24 }, "metro");
  const original = [...world.actors], { district, roads, player } = world;
  const survive = stageAiSurviveEncirclement(world, { seed: "survive-alpha-01" });
  const { pursuit: run } = world;
  assert.ok(survive.initialEncirclers >= 8);
  assert.ok(survive.escapeGapWidthM > player.width + 0.35 && survive.escapeGapWidthM < 4);
  const patrols = [...run.patrols];
  assert.ok(patrols.filter(actor => actor.gtaRoadblock).length >= 2);
  assert.ok(patrols.filter(actor => actor.speed > 2 && distance(actor, player) < 25).length >= 2);
  for (const actor of patrols) {
    assert.ok(bodyOnRoad(actor, roads));
    assert.ok(!world.actors.some(other => other !== actor && overlaps(actor, other)));
  }
  const poses = new Map(patrols.map(unit => [unit, { x: unit.x, z: unit.z }]));
  for (let tick = 0; tick < 24; tick++) world.step();
  assert.ok(patrols.filter(unit => distance(unit, poses.get(unit)) > 1).length >= 2);
  assert.deepEqual(World.fromReplay(world.replay()).snapshot(), world.snapshot());
  world.command({ type: "street-pursuit-stop" });
  assert.equal(world.district, district);
  assert.equal(world.roads, roads);
  assert.equal(world.player, player);
  assert.deepEqual(world.actors, original);
});

test("Crazy Mode routes original simulated cars and runners, and releases them in the same City", () => {
  const world = new World({ cityVersion: 5, densityProfile: METRO_DENSE_CITY, traffic: 12, pedestrians: 20 }, "metro");
  assert.throws(() => start(world, { ...config, crazyMode: "not-a-mode" }), /Crazy Mode/);
  const { player } = world, city = world.district;
  const cars = world.actors.filter(a => a.type === "vehicle" && a !== player);
  const people = world.actors.filter(a => a.type === "pedestrian");
  const initialMode = people.map(a => a.motionMode);
  const startPoses = new Map([...cars, ...people].map(a => [a, { x: a.x, z: a.z }]));
  start(world, { ...config, crazyMode: METRO_CRAZY_MODE });
  const { pursuit: run } = world;
  assert.deepEqual([...run.crazy.cars.keys()], cars);
  assert.deepEqual([...run.crazy.people.keys()], people);
  const plans = new Set(), approached = new Set(), jogged = new Set();
  for (let i = 0; i < 250; i++) {
    const before = run.crazy.plans;
    world.step();
    assert.ok(run.crazy.plans - before <= 1, "fan-out must not trigger a route-planning burst");
    for (const [car, entry] of run.crazy.cars) {
      if (entry.chasePath) plans.add(car);
      if (entry.chasePath && distance(car, player) < distance(startPoses.get(car), player) - 2) approached.add(car);
      if (car.speed > .5) assert.ok(bodyOnRoad(car, world.roads), "every moving contender retains road support");
    }
    for (const person of people) if (person.speed > 1.8 && distance(person, startPoses.get(person)) > 1.5) jogged.add(person);
  }
  assert.ok(plans.size >= 7 && approached.size >= 3, `${plans.size} routed, ${approached.size} actually approaching`);
  assert.ok(jogged.size >= 10, `${jogged.size} runners`);
  assert.equal(world.pursuit.metrics.pedestrianCollisions, 0);
  world.command({ type: "street-pursuit-stop" });
  assert.equal(world.pursuit.crazy, null);
  assert.equal(world.district, city);
  assert.equal(world.player, player);
  assert.ok([...cars, ...people].every(a => world.actors.includes(a)));
  assert.deepEqual(people.map(a => a.motionMode), initialMode);
  for (let i = 0; i < 88; i++) world.step();
  assert.ok(cars.filter(a => a.path.length > 2).length >= 8, "released participants resume ordinary trips");
  assert.deepEqual(World.fromReplay(world.replay()).snapshot(), world.snapshot());
});

test("a dense City escape can use a connected local lane without forcing the next goal to be narrow", () => {
  const world = new World({ cityVersion: 5, densityProfile: METRO_DENSE_CITY, traffic: 0, pedestrians: 0 }, "metro");
  const { player } = world;
  Object.assign(player, { x: -34.7, z: -64, heading: 0 });
  start(world, config);
  const localGoal = selectSensorEscapeGoal(world, world.pursuit.gta.scan);
  const localRoad = world.drivingRoads.find(road => road.id === localGoal?.roadId);
  assert.ok(localRoad?.width <= 7.5 && bodyOnRoad({ ...player, ...localGoal }, [localRoad]),
    `expected a legal local choice from the collector; got ${localGoal?.roadId}`);
  const sideClearance = roadProject(localRoad, localGoal).absLateral;
  assert.ok(sideClearance + player.width / 2 < localRoad.width / 2);
  assert.ok(Math.abs(Math.sin(angleDelta(localGoal.heading, roadFrame(localRoad).heading))) < .01);
  Object.assign(player, localGoal);
  const next = selectSensorEscapeGoal(world, world.pursuit.gta.scan, localGoal);
  const wide = world.drivingRoads.find(road => road.id === next?.roadId);
  assert.ok(wide?.width >= 10, `expected an available avenue after the local lane; got ${next?.roadId}`);
});

test("Crazy fleet starts moving the original curb cars without ghost colliders and replays the street", () => {
  const world = new World({ cityVersion: 5, densityProfile: METRO_DENSE_CITY, traffic: 12, pedestrians: 8 }, "metro");
  const parking = new Map(world.statics.filter(o => o.kind === "parked-vehicle").map(site => [site.id, site]));
  const ordinary = [...world.actors], roads = world.roads;
  const models = ordinary.filter(a => a.type === "vehicle").map(a => [a, a.spec, a.maxSpeed]);
  start(world, { ...config, crazyMode: METRO_CRAZY_FLEET });
  assert.equal(world.pursuit.crazy.parking.slots.size, parking.size);
  const moved = new Set(), tuktuks = new Set();
  for (let n = 0; n < 350; n++) {
    world.step();
    for (const actor of world.actors) {
      const site = parking.get(actor.id);
      if (!site) continue;
      assert.equal(actor.kind, site.vehicleKind);
      assert.equal(actor.width, site.width);
      assert.equal(actor.length, site.length);
      assert.ok(world.staticIndex.near(site, .01).every(body => body.id !== site.id));
      assert.ok(distance(actor, actor.previous) < .52, "must leave the curb physically, not jump into a lane");
      if (distance(actor, site) > 3) {
        moved.add(actor);
        if (actor.kind === "tuktuk") {
          assert.ok(actor.spec.wheelbase < 2);
          tuktuks.add(actor);
        }
      }
    }
  }
  assert.ok(moved.size >= 7 && tuktuks.size >= 1);
  assert.deepEqual(World.fromReplay(world.replay()).snapshot(), world.snapshot());
  world.command({ type: "street-pursuit-stop" });
  assert.equal(world.roads, roads);
  assert.deepEqual(world.actors, ordinary);
  assert.ok([...parking.values()].every(site => world.statics.includes(site)));
  assert.ok(models.every(([a, spec, maxSpeed]) => a.spec === spec && a.maxSpeed === maxSpeed));
});

test("a blocked departure stays parked and End Chase defers an occupied old slot", () => {
  const world = new World({ cityVersion: 5, densityProfile: METRO_DENSE_CITY, traffic: 0, pedestrians: 0 }, "metro");
  const sites = world.statics.filter(o => o.kind === "parked-vehicle");
  const blocked = sites.find(site => site.id === "grand-parked-tahrir-boulevard-4");
  const obstacle = { id: "temporarily-blocked-pullout", type: "static", kind: "barrier", width: 2, length: .3,
    heading: blocked.heading, x: blocked.x - 3.5, z: blocked.z };
  world.statics.push(obstacle);
  world.staticIndex = new SpatialIndex(world.statics);
  start(world, { ...config, crazyMode: METRO_CRAZY_FLEET });
  for (let i = 0; i < 600; i++) world.step();
  assert.ok(world.statics.includes(blocked));
  assert.ok(!world.actors.some(actor => actor.id === blocked.id));
  const apron = sites.find(site => site.id === "district-parked-sedan");
  const fromApron = world.actors.find(actor => actor.id === apron.id);
  assert.ok(fromApron && distance(fromApron, apron) > 3, "the surveyed apron has a physical exit past the junction");
  const used = sites.find(site => world.actors.some(actor => actor.id === site.id && distance(actor, site) > 8) &&
    world.actors.every(actor => actor === world.player || !overlaps(site, actor, .15)));
  assert.ok(used, "needs a real vacated slot well away from its departing car");
  const pose = { x: world.player.x, z: world.player.z, heading: world.player.heading };
  Object.assign(world.player, { x: used.x, z: used.z, heading: used.heading, speed: 0 });
  world.command({ type: "street-pursuit-stop" });
  assert.ok(!world.statics.includes(used));
  assert.ok(world.actors.every(a => a.id !== used.id));
  assert.equal(distance(world.player, used), 0);
  Object.assign(world.player, pose);
  for (let i = 0; i < 30; i++) world.step();
  assert.ok(world.statics.includes(used), "return the same parked collider once the berth becomes free");
});

test("audit #27: unengaged tactical Dispatch times out instead of awarding a stationary escape", t => {
  const run = (integrity, patrolCap) => {
    const world = new World({ seed: "audit-27", cityVersion: 5, traffic: 0, pedestrians: 0,
      ...(integrity ? { cityIntegrity } : {}) }, "metro");
    world.command({ type: "street-pursuit-start", level: 1, variant: "gta", config: {
      ruleset: "dispatch-v1", tacticalPursuit: TACTICAL_PURSUIT_MODE, wantedLevelMax: 1,
      maxActivePatrols: patrolCap, npcSpeedMultiplier: .43, enableRoadblocks: false, episodeMaxSeconds: 12,
    } });
    world.command({ type: "pursuit-drive", action: { steer: 0, gear: 1, throttle: patrolCap, brake: 1 - patrolCap } });
    const { pursuit } = world, { response, metrics } = pursuit;
    const report = () => ({ tick: world.tick, phase: pursuit.phase, stars: pursuit.wantedLevel,
      escaped: metrics.escape, distanceM: metrics.distanceM, collisions: metrics.collisions,
      state: response.dispatch.state, qualified: response.dispatch.escapeEligible,
      lastReport: response.lastSeen?.tick ?? null, progress: response.clearProgress });
    let peakPatrols = pursuit.patrols.size, sightingTicks = 0, at419;
    while (world.tick < 720 && pursuit.phase === "running") {
      world.step();
      peakPatrols = Math.max(peakPatrols, pursuit.patrols.size);
      if (response.unitsInContact) sightingTicks++;
      if (world.tick === 419) at419 = report();
    }
    return { world, at419, result: { ...report(), peakPatrols, sightingTicks, event: pursuit.events.at(-1)?.kind } };
  };
  const empty = run(true, 0), qualified = run(true, 1), historical = run(false, 0);
  t.diagnostic(JSON.stringify({ at419: empty.at419, empty: empty.result,
    qualified: qualified.result, historical: historical.result }));
  assert.equal(empty.world.config.cityIntegrity, cityIntegrity);
  assert.deepEqual(empty.at419, { tick: 419, phase: "running", stars: 1, escaped: false, distanceM: 0,
    collisions: 0, state: "SEARCHING", qualified: false, lastReport: null, progress: 0 });
  assert.deepEqual(empty.result, { ...empty.at419, tick: 720, phase: "timeout", peakPatrols: 0,
    sightingTicks: 0, event: "timeout" });
  assert.deepEqual(World.fromReplay(empty.world.replay()).snapshot(), empty.world.snapshot());
  assert.equal(historical.result.tick, 419);
  assert.equal(historical.result.phase, "escaped", "unmarked historical Worlds retain their replay outcome");
  assert.equal(historical.result.qualified, false);
  assert.equal(qualified.result.phase, "escaped");
  assert.equal(qualified.result.event, "escaped");
  assert.equal(qualified.result.escaped, true);
  assert.equal(qualified.result.qualified, true);
  assert.equal(qualified.result.peakPatrols, 1);
  assert.ok(qualified.result.sightingTicks > 0 && qualified.result.lastReport > 0);
  assert.ok(qualified.result.distanceM > 100 && qualified.result.collisions === 0);
  assert.equal(qualified.result.stars, 0);
  assert.equal(qualified.result.progress, 1);
});

test("audit #46: Crazy fleet re-admits one original berth after a blocked immediate retry", t => {
  const fleet = { ...config, crazyMode: METRO_CRAZY_FLEET };
  const occupiedAfterStop = () => {
    const world = new World({ seed: "audit-46", cityVersion: 5, cityIntegrity, densityProfile: METRO_DENSE_CITY,
      traffic: 0, pedestrians: 0 }, "metro");
    const roster = world.statics.filter(site => site.kind === "parked-vehicle");
    const berth = roster.find(site => site.id === "grand-parked-tahrir-boulevard-0");
    start(world, fleet);
    for (let i = 0; i < 600; i++) world.step();
    const oldActor = world.actors.find(actor => actor.id === berth.id);
    assert.ok(oldActor && distance(oldActor, berth) > 8, "use a physically vacated berth");
    Object.assign(world.player, { x: berth.x, z: berth.z, heading: berth.heading, speed: 0 });
    assert.ok(bodyOnRoad(world.player, world.roads));
    world.command({ type: "street-pursuit-stop" });
    return { world, berth, oldActor, originalCount: roster.length };
  };
  const assertRepresentation = (world, berth, body) => {
    const check = (items, expected) => {
      const matches = items.filter(actor => actor.id === berth.id);
      assert.equal(matches.length, expected ? 1 : 0);
      assert.equal(matches[0], expected);
    };
    const parked = body === berth ? berth : undefined, launched = body !== berth ? body : undefined;
    check(world.statics, parked);
    check(world.actors, launched);
    check(world.staticIndex.near(berth, 0), parked);
    check(world.actorIndex.snapshot, launched);
  };
  const clearBerth = (world, berth) => {
    for (let i = 0; i < 25; i++) {
      world.step();
      assert.ok(overlaps(world.player, berth, .15));
      assertRepresentation(world, berth);
    }
    world.command({ type: "manual", steer: 0, gear: 1, throttle: .65 });
    for (let i = 0; i < 180 && overlaps(world.player, berth, .15); i++) {
      world.step();
      assertRepresentation(world, berth);
    }
    assert.ok(!overlaps(world.player, berth, .15), "the ego must physically clear the berth");
    return world.tick;
  };
  const withoutRetry = occupiedAfterStop();
  assertRepresentation(withoutRetry.world, withoutRetry.berth);
  const controlClearedAt = clearBerth(withoutRetry.world, withoutRetry.berth);
  for (let i = 0; i < 25 && !withoutRetry.world.statics.includes(withoutRetry.berth); i++) withoutRetry.world.step();
  assertRepresentation(withoutRetry.world, withoutRetry.berth, withoutRetry.berth);

  const { world, berth, oldActor, originalCount } = occupiedAfterStop();
  assertRepresentation(world, berth);
  start(world, fleet);
  const parking = world.pursuit.crazy.parking, { district } = world;
  const occupiedCount = parking.slots.size;
  assert.equal(occupiedCount, originalCount - 1);
  const clearedAt = clearBerth(world, berth);
  assert.ok(!parking.slots.has(berth.id));
  while (!parking.slots.has(berth.id) && world.tick - clearedAt < 24) world.step();
  const admittedAt = world.tick, slot = parking.slots.get(berth.id);
  t.diagnostic(JSON.stringify({ berth: berth.id, controlClearedAt, withoutRetryStaticAt: withoutRetry.world.tick,
    occupiedCount, clearedAt, admittedAt, rosterAfterClear: parking.slots.size }));
  assert.equal(parking.slots.size, originalCount, "the live retry must regain the full roster without another stop");
  assert.equal(slot.site, berth);
  assertRepresentation(world, berth, slot.actor ?? berth);
  let launchedAt = slot.actor ? world.tick : null, braking = false;
  for (let i = 0; i < 240 && (!slot.actor || distance(slot.actor, berth) <= 3); i++) {
    if (!braking && distance(world.player, berth) > 9) {
      world.command({ type: "manual", steer: 0, gear: 1, throttle: 0, brake: 1 });
      braking = true;
    }
    world.step();
    if (slot.actor) launchedAt ??= world.tick;
    assertRepresentation(world, berth, slot.actor ?? berth);
  }
  assert.ok(slot.actor && slot.actor !== oldActor && distance(slot.actor, berth) > 3);
  assert.equal(world.pursuit.metrics.collisions, 0);
  t.diagnostic(JSON.stringify({ launchedAt, movedAt: world.tick, distanceM: distance(slot.actor, berth) }));
  world.command({ type: "street-pursuit-stop" });
  assertRepresentation(world, berth, berth);
  assert.equal(world.district, district);
});
