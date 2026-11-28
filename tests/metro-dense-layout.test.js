import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import { DEFAULTS, STEP, VEHICLE } from "../src/core/config.js";
import { planDistrictRoute } from "../src/core/district-navigation.js";
import {
  bodyOnRoad, corners, distance, overlaps, pointOnRoad, roadPointAt, roadPoseAt, roadProject, sweepSafe,
} from "../src/core/geometry.js";
import {
  createUnifiedCity, GRAND_CITY_POPULATION_LIMITS, METRO_DENSE_CITY,
} from "../src/core/unified-city.js";
import { followPath, integrateVehicle } from "../src/core/vehicle.js";
import { walkSegmentBlocker } from "../src/core/walk-route.js";
import { World } from "../src/core/world.js";

const denseGrand = { grand: true, densityProfile: METRO_DENSE_CITY };
const parkedVehicles = ({ statics }) => statics.filter(({ kind }) => kind === "parked-vehicle");
const vehicle = { type: "vehicle", width: VEHICLE.width, length: VEHICLE.length };
const nearOpening = (poses, start) => poses.filter((pose) => distance(pose, start) <= 75);

test("the opt-in density profile keeps the Grand Metro geometry and its legacy cache intact", () => {
  const legacy = createUnifiedCity({ grand: true });
  const dense = createUnifiedCity(denseGrand);
  const cached = createUnifiedCity(denseGrand);
  assert.equal(
    createHash("sha256").update(JSON.stringify(legacy)).digest("hex"),
    "6c871203bc5a36501edc023f04d24ddb61d59ae0d28f90930c91c57ed693d7b7",
  );
  assert.equal(createUnifiedCity({ grand: true }).templateRef, legacy.templateRef);
  assert.equal(legacy.roads.templateKey, "false:false:true:roads");
  assert.notEqual(dense.templateKey, legacy.templateKey);
  assert.notEqual(dense.templateRef, legacy.templateRef);
  assert.equal(cached.templateRef, dense.templateRef);
  for (const key of ["drivingRoads", "roads", "statics"]) {
    assert.notEqual(cached[key], dense[key]);
    assert.equal(cached[key].templateKey, dense[key].templateKey);
    assert.notEqual(dense[key].templateKey, legacy[key].templateKey);
  }
  for (const key of [
    "id", "cityVersion", "playerStart", "drivingRoads", "roads", "walkways",
    "places", "conflictZones", "pursuitExits", "showcaseRoutes", "trafficGoals",
  ]) assert.deepEqual(dense[key], legacy[key], key);
  assert.deepEqual(dense.statics.slice(0, legacy.statics.length), legacy.statics);
  assert.notEqual(parkedVehicles(cached).at(-1), parkedVehicles(dense).at(-1));
});

test("additional parked bodies occupy curb slots without closing lanes, mouths or walkways", (t) => {
  const city = createUnifiedCity(denseGrand);
  const parked = parkedVehicles(city);
  const added = parkedVehicles({ statics: city.statics.slice(createUnifiedCity({ grand: true }).statics.length) });
  const roads = new Map(city.drivingRoads.map((road) => [road.id, road]));
  const junctions = city.conflictZones.map((z) => ({
    id: z.id, x: (z.minX + z.maxX) / 2, z: (z.minZ + z.maxZ) / 2,
    width: z.maxX - z.minX, length: z.maxZ - z.minZ, heading: 0,
  }));
  assert.ok(parked.length >= 120 && nearOpening(parked, city.playerStart).length >= 12);
  assert.equal(new Set(parked.map(({ id }) => id)).size, parked.length);
  const wide = new Set(), collectors = new Set();
  for (const body of added) {
    const road = roads.get(body.roadId);
    assert.ok(road && body.type === "static" && bodyOnRoad(body, [road], 0.12), body.id);
    const { along, absLateral } = roadProject(road, body);
    const curbClearance = road.width / 2 - absLateral - body.width / 2;
    assert.ok(curbClearance >= 0.12 && curbClearance < 0.45, `${body.id}: must be at the curb`);
    const blocker = [...city.statics, ...junctions]
      .find((other) => other !== body && overlaps(body, other, 0.12));
    assert.equal(blocker?.id, undefined, `${body.id} overlaps a hull or junction`);
    for (const sign of [-1, 1]) {
      const start = { ...vehicle, ...roadPoseAt(road, along - sign * 5, sign) };
      const end = { ...vehicle, ...roadPoseAt(road, along + sign * 5, sign) };
      assert.ok(sweepSafe(start, end, city.statics, [road]).safe, `${body.id}: lane ${sign} is blocked`);
    }
    if (road.width >= 12) wide.add(road.id);
    if (road.width <= 11) collectors.add(road.id);
  }
  assert.ok(wide.size >= 4 && collectors.size >= 2, "parking uses avenues and narrower collectors");
  for (const line of city.walkways) {
    const start = roadPointAt(line, line.min), end = roadPointAt(line, line.max);
    const blocker = walkSegmentBlocker({ radius: 0.38 }, start, end, added, 0.12);
    assert.equal(blocker?.id, undefined, `${line.id} must not be blocked by a new parked car`);
  }
  t.diagnostic(`${added.length} additional physical curb hulls; ${wide.size} wide and ${collectors.size} narrower roads`);
});

function opening(world) {
  const cars = world.actors.filter((actor) => actor !== world.player && actor.type === "vehicle");
  const walkers = world.actors.filter(({ type }) => type === "pedestrian");
  const parked = parkedVehicles(world);
  const counts = [cars, walkers, parked].map((poses) => poses.length);
  const nearby = [cars.slice(0, 128), walkers, parked]
    .map((poses) => nearOpening(poses, world.district.playerStart).length);
  return { cars, walkers, counts, nearby };
}

function assertDenseOpening({ counts, nearby }) {
  assert.ok(counts[0] >= 120 && counts[1] >= 260 && counts[2] >= 120
    && nearby[0] >= 17 && nearby[1] >= 16 && nearby[2] >= 12,
  `Opening density was ${counts.join("/")} citywide and ${nearby.join("/")} within 75 m`);
}

test("the real World opens with dense active traffic and supports every legal start at maximum capacity", (t) => {
  const incumbent = opening(new World({ cityVersion: 5 }, "metro"));
  assert.deepEqual(incumbent.counts, [68, 190, 66]);
  assert.throws(() => assertDenseOpening(incumbent), /Opening density was 68\/190\/66/);
  t.diagnostic(`incumbent rejected: ${incumbent.nearby.join("/")} within 75 m`);

  for (const capacity of [{}, { ...GRAND_CITY_POPULATION_LIMITS, seed: "dense-capacity" }]) {
    const world = new World({ cityVersion: 5, densityProfile: METRO_DENSE_CITY, ...capacity }, "metro");
    const population = opening(world);
    assertDenseOpening(population);
    assert.deepEqual(population.counts.slice(0, 2), [capacity.traffic ?? 128, capacity.pedestrians ?? 280]);
    assert.ok(population.cars.every((car) => car.path.length > 10 && bodyOnRoad(car, world.roads, 0.12)));
    assert.ok(population.walkers.every((walker, i) => walker.target
      && distance(walker, world.district.pedestrianSpawns[i]) < 1e-8));
    for (const [i, actor] of world.actors.entries()) {
      const blocker = world.statics.find((site) => overlaps(actor, site, 0.12))
        ?? world.actors.slice(i + 1).find((other) => overlaps(actor, other, 0.12));
      assert.equal(blocker?.id, undefined, `${actor.id} intersects ${blocker?.id} at startup`);
    }
    assert.deepEqual(world.audit(), []);
    const openingCars = nearOpening(population.cars.slice(0, 128), world.player)
      .map((car) => ({ car, start: { x: car.x, z: car.z } }));
    for (let tick = 0; tick < 60; tick++) world.step();
    const moving = openingCars.filter(({ car, start }) => distance(car, start) > 0.25).length;
    assert.ok(moving >= 17, `${moving} of the nearby cars actually moved`);
    t.diagnostic(`${population.counts.join("/")} citywide; ${population.nearby.join("/")} near; ${moving} nearby cars moved`);
  }
});

test("the original SUV can still drive the paved boulevard and narrow alley to the bakery", (t) => {
  const city = createUnifiedCity(denseGrand);
  const avenue = city.drivingRoads.find(({ id }) => id === city.playerStart.roadId);
  const alley = city.drivingRoads.find(({ id }) => id === "alley-west");
  const widePavement = city.roads.filter((road) => road.width > 7.5);
  assert.ok(avenue.width >= 10 && alley.width <= 7.5);
  const bakery = city.places.find(({ id }) => id === "district-bakery");
  let player = { ...vehicle, ...city.playerStart, speed: 0, steer: 0, maxSpeed: DEFAULTS.speedLimit / 3.6 };
  const path = planDistrictRoute(city, player, bakery);
  assert.ok(path.length > 10);
  let cursor = 0, wideM = 0, narrowM = 0;
  for (let tick = 0; tick < 160 / STEP && distance(player, bakery) > 0.9; tick++) {
    const command = followPath(player, path, cursor);
    cursor = command.cursor;
    command.targetSpeed = Math.min(command.targetSpeed, 8);
    const next = integrateVehicle(player, command, STEP);
    const check = sweepSafe(player, next, city.statics, city.roads);
    assert.ok(check.safe, `unaligned or blocked at tick ${tick}: ${check.reason}`);
    const travelled = distance(player, next);
    if (bodyOnRoad(next, [avenue], 0.12)) wideM += travelled;
    if (bodyOnRoad(next, [alley], 0.12) && corners(next).every((p) => !pointOnRoad(p, widePavement)))
      narrowM += travelled;
    player = next;
  }
  const remainingM = distance(player, bakery);
  assert.ok(wideM >= 12 && narrowM >= 8 && remainingM <= 0.9);
  t.diagnostic(`clear route: ${wideM.toFixed(2)} m on ${avenue.width} m pavement, ${narrowM.toFixed(2)} m on ${alley.width} m pavement`);
});
