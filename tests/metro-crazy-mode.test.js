import assert from "node:assert/strict";
import test from "node:test";
import { angleDelta, bodyOnRoad, distance, roadFrame, roadProject } from "../src/core/geometry.js";
import { METRO_CRAZY_MODE } from "../src/core/metro-crazy.js";
import { AGGRESSIVE_CHASE_PRESENCE } from "../src/core/pako-aggressive-police.js";
import { METRO_CITY_CURBS } from "../src/core/pako-curb.js";
import { CITY_FAIR_POLICE, CITY_SUSTAINED_PACK, TACTICAL_PURSUIT_MODE } from "../src/core/pako-tactical-police.js";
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
