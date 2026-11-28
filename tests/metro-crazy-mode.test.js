import assert from "node:assert/strict";
import test from "node:test";
import { angleDelta, bodyOnRoad, distance, overlaps, roadFrame, roadProject } from "../src/core/geometry.js";
import { METRO_CRAZY_FLEET, METRO_CRAZY_MODE } from "../src/core/metro-crazy.js";
import { AGGRESSIVE_CHASE_PRESENCE } from "../src/core/pako-aggressive-police.js";
import { METRO_CITY_CURBS } from "../src/core/pako-curb.js";
import { CITY_FAIR_POLICE, CITY_SUSTAINED_PACK, TACTICAL_PURSUIT_MODE } from "../src/core/pako-tactical-police.js";
import { SpatialIndex } from "../src/core/spatial-index.js";
import { METRO_DENSE_CITY } from "../src/core/unified-city.js";
import { World } from "../src/core/world.js";
import { selectSensorEscapeGoal } from "../src/rl/pako-smart-escape.js";

const config = {
  ruleset: "dispatch-v1", chasePresence: AGGRESSIVE_CHASE_PRESENCE, cityPackPressure: CITY_SUSTAINED_PACK,
  tacticalPursuit: TACTICAL_PURSUIT_MODE, policeFairness: CITY_FAIR_POLICE, curbSupport: METRO_CITY_CURBS,
  maxActivePatrols: 0,
};
const start = (world, config) => world.command({ type: "street-pursuit-start", level: 5, variant: "gta", config });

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
