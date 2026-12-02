import assert from "node:assert/strict";
import test from "node:test";
import { advanceCityEncounters } from "../src/core/city-encounters.js";
import { sampleCitySurface } from "../src/core/city-surfaces.js";
import { STEP } from "../src/core/config.js";
import { distance, overlaps, sweepSafe } from "../src/core/geometry.js";
import { createPedestrian, isCrowdAheadPedestrian, registerCrowdAheadRoute } from "../src/core/pedestrian.js";
import { getPatrolVisualDamage } from "../src/core/pursuit-world.js";
import { SpatialIndex } from "../src/core/spatial-index.js";
import { followPath, integrateVehicle } from "../src/core/vehicle.js";
import { KING_LONG_MICROBUS_ID } from "../src/core/vehicle-spec.js";
import { LEGACY_VISUAL_TRACKER_VERSION, VISUAL_TRACKER_VERSION } from "../src/computer_vision/visual-prediction.js";
import { computeWheelWorldPositions, getActorImpactReaction } from "../src/core/wheel-interaction-physics.js";
import { World } from "../src/core/world.js";

const cityIntegrity = "city-integrity-v1";
const east = Math.PI / 2;
const city = (options = {}) => new World({
  cityVersion: 5, seed: "cairo-42", traffic: 0, pedestrians: 0, chaos: 0,
  cityPropProfile: "none", cityIntegrity, ...options,
}, "metro");
const place = (world, id) => world.district.places.find((goal) => goal.id === id);
const bounds = (id, x, z, width, length, heading = 0) => ({
  id, x, z, width, length, heading, type: "static",
});
const setStatics = (world, statics) => {
  world.statics = statics;
  world.staticIndex = new SpatialIndex(statics);
};
const addStatic = (world, body) => setStatics(world, [...world.statics, body]);
function steps(world, ticks) {
  for (let i = 0; i < ticks; i++) world.step();
}

test("audit #2 normal World guards a long rotated building and ordinary statics", (t) => {
  const start = { x: -510.429, z: 137.245, heading: 2.301476, speed: 12 };
  const blocked = city();
  const building = blocked.statics.find((body) => body.id === "qasr-diagonal-grand-n-0");
  Object.assign(blocked.player, start);
  const proposed = integrateVehicle(blocked.player, { targetSpeed: 12, steer: 0 }, STEP);
  assert.ok(distance(start, building) > 21 && !overlaps(blocked.player, building));
  assert.ok(overlaps(proposed, building), "control confirms the unguarded proposal enters the footprint");
  assert.ok(!blocked.staticIndex.near(start, 11).includes(building));

  const clear = city();
  Object.assign(clear.player, start);
  setStatics(clear, clear.statics.filter((body) => body.id !== building.id));
  for (const world of [blocked, clear]) {
    world.command({ type: "drive", targetSpeed: 12, steer: 0 });
    world.step();
  }
  t.diagnostic(`building approach: guarded ${distance(start, blocked.player)} m / open ${distance(start, clear.player)} m`);
  assert.ok(!overlaps(blocked.player, building), "the accepted pose must stay out of the rotated building");
  assert.ok(distance(start, clear.player) > 0.18);
  assert.ok(distance(start, blocked.player) < distance(start, clear.player));

  const small = city();
  const { player } = small;
  const wall = bounds("small-wall", player.x + player.length / 2 + 0.24, player.z, 3, 0.32, east);
  addStatic(small, wall);
  player.speed = 12;
  small.command({ type: "drive", targetSpeed: 12, steer: 0 });
  small.step();
  assert.equal(player.vehicle.contact?.hitId, wall.id);
  assert.ok(!overlaps(player, wall));
});

function routeMeetsObstacle(player, path, obstacle) {
  let heading = player.heading;
  for (let i = 1; i < path.length; i++) {
    const nextHeading = Math.atan2(path[i].x - path[i - 1].x, path[i].z - path[i - 1].z);
    if (!sweepSafe({ ...player, ...path[i - 1], heading }, { ...player, ...path[i], heading: nextHeading }, [obstacle]).safe)
      return true;
    heading = nextHeading;
  }
  return false;
}

test("audit #4 fresh Downtown routes use live roadworks and recover after clearance", (t) => {
  const world = city({ traffic: 1, pedestrians: 1, chaos: 0.4 });
  const actors = world.actors.slice();
  world.actorIndex = new SpatialIndex(world.actors);
  world.player.speed = 1;
  assert.equal(world.cityEncounters.nextTick, 406);
  world.tick = 406;
  advanceCityEncounters(world);
  const active = world.cityEncounters.active.find((event) => event.barrier?.id === "metro-roadworks-1");
  assert.ok(active && world.statics.includes(active.barrier) && !world.district.statics.includes(active.barrier));
  const request = { type: "destination", place: place(world, "downtown") };
  const accepted = world.command(request);
  t.diagnostic(`active roadworks: ${accepted ? `${world.player.path.length} routed samples` : world.player.reason}`);
  if (accepted)
    assert.ok(!routeMeetsObstacle(world.player, world.player.path, active.barrier), "route must clear the swept SUV footprint");
  else {
    assert.equal(world.player.reason, "no-route");
    assert.equal(world.player.path.length, 0);
  }

  world.tick = active.endTick;
  world.player.speed = 0;
  advanceCityEncounters(world);
  assert.ok(!world.statics.includes(active.barrier));
  assert.equal(world.command(request), true);
  assert.ok(routeMeetsObstacle(world.player, world.player.path, active.barrier), "the original corridor is eligible again");
  assert.deepEqual(world.actors, actors, "planning and clearance preserve the population");
});

test("audit #14 retained Bakery route cannot steer the manual guard", (t) => {
  function run(steer, mode, retain = true) {
    const world = city({ unifiedDriver: false });
    const start = { x: -254, z: -112, heading: east };
    Object.assign(world.player, start);
    assert.equal(world.command({ type: "destination", place: place(world, "district-bakery") }), true);
    const path = world.player.path;
    const bollard = bounds("audit-bollard", -251.2, -110.5, 0.35, 0.35);
    addStatic(world, bollard);
    if (!retain) world.command({ type: "stop" });
    if (mode === "manual") {
      world.command({ type: "mode", mode });
      world.command({ type: "drive", targetSpeed: 8, steer });
    }
    steps(world, 180);
    if (retain) assert.equal(world.player.path, path);
    assert.ok(!overlaps(world.player, bollard));
    return world.player;
  }
  const manual = run(0, "manual");
  const cleared = run(0, "manual", false);
  const turning = run(-0.4, "manual");
  const auto = run(0, "auto");
  t.diagnostic(`manual ${manual.distance} m / cleared ${cleared.distance} m / turning ${turning.distance} m / auto ${auto.distance} m`);
  assert.ok(manual.distance > 10);
  assert.equal(manual.x, cleared.x, "clearing only the route must not affect straight manual intent");
  assert.equal(manual.z, cleared.z);
  assert.equal(turning.blockedBy, "audit-bollard");
  assert.ok(turning.distance < 1);
  assert.equal(auto.blockedBy, "audit-bollard", "the auto guard still obeys its route");
  assert.ok(auto.distance < 1.5);
});

test("audit #18 parking starts only on the final directed Bakery approach", (t) => {
  function routeFrom(x) {
    const world = city();
    const bakery = place(world, "district-bakery");
    Object.assign(world.player, { x, z: bakery.z, heading: bakery.heading });
    assert.equal(world.command({ type: "destination", place: bakery }), true);
    return { world, bakery };
  }
  const loop = routeFrom(6.48);
  assert.ok(followPath(loop.world.player, loop.world.player.path).remaining > 150);
  steps(loop.world, 180);
  t.diagnostic(`return loop advanced ${loop.world.player.distance} m`);
  assert.ok(loop.world.player.distance > 2);
  assert.equal(loop.world.metrics.completedTrips, 0);

  const near = routeFrom(3.3);
  steps(near.world, 1);
  assert.equal(near.world.metrics.completedTrips, 0, "nearby is not arrived when a return loop remains");

  const final = routeFrom(-5);
  steps(final.world, 450);
  assert.equal(final.world.metrics.completedTrips, 1);
  assert.equal(final.world.player.speed, 0);
  assert.ok(distance(final.world.player, final.bakery) < 0.8);

  const blocked = routeFrom(6.48).world;
  addStatic(blocked, bounds("parking-control-wall", 9.1, 1.4, 3, 0.35, east));
  steps(blocked, 180);
  assert.equal(blocked.player.blockedBy, "parking-control-wall");
  assert.ok(blocked.player.distance < 0.3);
});

test("audit #19 actual left tyres sample the clipped water and sand edges", (t) => {
  function brakeAt(x, z, expectedKinds) {
    const world = city();
    const player = Object.assign(world.player, { x, z, heading: east, speed: 12 });
    const contacts = () => Object.fromEntries(Object.entries(computeWheelWorldPositions(player))
      .map(([wheel, point]) => [wheel, sampleCitySurface(world.terrain, point.x, point.z).surfaceKind]));
    assert.deepEqual(Object.values(contacts()), expectedKinds);
    world.command({ type: "drive", targetSpeed: 0, steer: 0 });
    world.step();
    assert.ok(distance(player, { x, z }) > 0.18, "physical guard must not cause the deceleration");
    return { player, contacts: contacts(), decel: (12 - player.speed) / STEP };
  }
  const all = (kind) => Array(4).fill(kind);
  const dry = brakeAt(-254, -112, all("asphalt"));
  for (const [kind, x, z, fullX, fullZ, depthKey] of [
    ["water", -158, -111.8, -156, -109.2, "waterDepthM"],
    ["sand", -109.5, -115.3, -108, -110.2, "sandDepthM"],
  ]) {
    const split = brakeAt(x, z, [kind, "asphalt", kind, "asphalt"]);
    const full = brakeAt(fullX, fullZ, all(kind));
    t.diagnostic(`${kind}: braking dry ${dry.decel}, split ${split.decel}, full ${full.decel} m/s²`);
    assert.ok(full.decel < split.decel && split.decel < dry.decel - 0.02);
    assert.equal(split.player.vehicle.surface.kind, kind);
    assert.ok(split.player.vehicle.surface[depthKey] > 0.02);
    for (const result of [dry, split, full]) {
      const readout = Object.fromEntries(Object.entries(result.player.vehicle.interaction.wheels)
        .map(([wheel, { surfaceKind }]) => [wheel, surfaceKind]));
      assert.deepEqual(readout, result.contacts);
    }
  }
});

test("audit #20 a vetoed ego pose cannot damage or shove the parked van", (t) => {
  function impact(veto) {
    const world = city();
    const player = world.player;
    const start = { x: player.x, z: player.z };
    player.speed = 20;
    const van = {
      ...bounds("parked-van", start.x + (player.length + 4.7) / 2 + 0.08, start.z - 0.70, 1.9, 4.7, player.heading),
      kind: "parked-vehicle",
    };
    const before = { ...van };
    addStatic(world, van);
    if (veto) {
      world.actors.push(Object.assign(createPedestrian({
        id: "veto-walker", x: start.x + 2.49, z: start.z + 1.06, motionMode: "stop",
      }), { radius: 0.25 }));
    }
    world.command({ type: "drive", targetSpeed: 0, steer: 0 });
    world.step();
    assert.deepEqual(van, before, "the impulse cannot move the van before acceptance");
    const outcome = {
      egoMoved: distance(start, player), blockedBy: player.blockedBy,
      contact: player.vehicle.contact, damage: player.vehicle.damage.lastImpact,
      vanJolt: getActorImpactReaction(van), vanDamage: getPatrolVisualDamage(van),
    };
    world.step();
    return { ...outcome, vanMoved: distance(van, before), vanTurn: van.heading - before.heading };
  }
  const vetoed = impact(true);
  const accepted = impact(false);
  t.diagnostic(`van shove: veto ${vetoed.vanMoved} m / accepted ${accepted.vanMoved} m`);
  assert.equal(vetoed.blockedBy, "veto-walker");
  assert.equal(vetoed.egoMoved, 0);
  assert.equal(vetoed.contact, null);
  assert.equal(vetoed.damage, null);
  assert.equal(vetoed.vanJolt.active, false);
  assert.equal(vetoed.vanDamage, null);
  assert.equal(vetoed.vanMoved, 0);
  assert.equal(vetoed.vanTurn, 0);
  assert.ok(accepted.egoMoved > 0 && accepted.damage?.energyJ > 0);
  assert.equal(accepted.contact?.hitId, "parked-van");
  assert.ok(accepted.vanJolt.active && accepted.vanJolt.stictionBroken);
  assert.ok(accepted.vanDamage && accepted.vanMoved > 0.05);
});

test("audit #23 City and Chase gait counters follow only accepted walking", (t) => {
  const startChase = { type: "street-pursuit-start", level: 1, variant: "gta",
    config: { ruleset: "dispatch-v1" } };
  for (const chase of [false, true]) {
    const world = city();
    if (chase) world.command(startChase);
    world.command({ type: "mode", mode: "manual" });
    world.command({ type: "spawn-crowd-ahead", count: 20 });
    const walkers = world.actors.filter(isCrowdAheadPedestrian);
    assert.equal(walkers.length, 20);
    walkers[0].speed = 0;
    world.command({ type: "pedestrian-motion", id: walkers[0].id, mode: "stop" });
    const measured = walkers.map(() => 0);
    for (let tick = 0; tick < 120; tick++) {
      const before = walkers.map(({ x, z }) => ({ x, z }));
      world.step();
      for (let i = 0; i < walkers.length; i++) measured[i] += distance(before[i], walkers[i]);
    }
    const total = measured.reduce((sum, d) => sum + d, 0);
    t.diagnostic(`${chase ? "Chase" : "City"} accepted walking ${total} m / gait ${walkers.reduce((sum, p) => sum + p.distance, 0)} m`);
    assert.ok(total > 30);
    assert.equal(walkers[0].distance, 0);
    assert.equal(measured[0], 0);
    for (let i = 0; i < walkers.length; i++) assert.ok(Math.abs(walkers[i].distance - measured[i]) < 1e-8);

    // A long thin obstacle is outside the walker's controller's centre lookup,
    // but its edge is at the current footprint. The final sweep must veto travel.
    const guard = city();
    if (chase) guard.command(startChase);
    guard.command({ type: "mode", mode: "manual" });
    const walker = createPedestrian({ id: "guarded-walker", x: -240, z: -120, heading: east, speed: 1.35 });
    const before = { x: walker.x, z: walker.z };
    registerCrowdAheadRoute(walker, [before, { x: before.x + 8, z: before.z }]);
    guard.actors.push(walker);
    const wall = bounds("walk-guard-wall", before.x + walker.radius + 45, before.z, 0.6, 90, east);
    assert.ok(!overlaps(walker, wall));
    addStatic(guard, wall);
    guard.step();
    assert.ok(!overlaps(walker, wall));
    assert.ok(distance(before, walker) < 1e-6 && walker.distance < 1e-6);
  }
});

test("audit City integrity opts in explicitly and survives vehicle swaps and replay", () => {
  assert.throws(() => city({ cityIntegrity: "next-version" }), /city integrity/i);
  const old = city({ cityIntegrity: undefined, trackerVersion: LEGACY_VISUAL_TRACKER_VERSION });
  old.command({ type: "drive", targetSpeed: 8, steer: 0 });
  steps(old, 5);
  const oldReplay = JSON.parse(JSON.stringify(old.replay()));
  assert.ok(!Object.hasOwn(oldReplay.config, "cityIntegrity"));
  assert.ok(!Object.hasOwn(oldReplay.config, "trackerVersion"));
  const restoredOld = World.fromReplay(oldReplay);
  assert.equal(restoredOld.player.spec.cityIntegrity, undefined);
  assert.equal(restoredOld.visualPredictor.trackerVersion, LEGACY_VISUAL_TRACKER_VERSION);
  assert.deepEqual(restoredOld.snapshot(), old.snapshot());

  const current = city();
  assert.equal(current.player.spec.cityIntegrity, cityIntegrity);
  assert.equal(current.command({ type: "player-vehicle", model: KING_LONG_MICROBUS_ID }).changed, true);
  assert.equal(current.player.spec.cityIntegrity, cityIntegrity);
  current.command({ type: "drive", targetSpeed: 8, steer: 0 });
  steps(current, 5);
  const replay = JSON.parse(JSON.stringify(current.replay()));
  assert.equal(replay.config.cityIntegrity, cityIntegrity);
  assert.equal(replay.config.trackerVersion, VISUAL_TRACKER_VERSION);
  const restored = World.fromReplay(replay);
  assert.equal(restored.player.spec.cityIntegrity, cityIntegrity);
  assert.equal(restored.visualPredictor.trackerVersion, VISUAL_TRACKER_VERSION);
  assert.deepEqual(restored.snapshot(), current.snapshot());
});

test("audit #49 World records and replays explicit pursuit-driver-physics transitions", () => {
  const world = city();
  const toggle = (active) => ({ type: "pursuit-driver-physics", active });
  assert.throws(() => world.command(toggle(true)), /running.*pursuit/i);
  assert.equal(world.events.length, 0);
  world.command({ type: "street-pursuit-start", level: 1, variant: "gta" });
  assert.throws(() => world.command(toggle("active")), /boolean/i);
  assert.equal(world.events.length, 1);
  world.command(toggle(true));
  assert.equal(world.pursuit.frozenActuatorEnabled, true);
  const activeReplay = JSON.parse(JSON.stringify(world.replay()));
  assert.equal(World.fromReplay(activeReplay).pursuit.frozenActuatorEnabled, true);
  activeReplay.events.at(-1).command.active = 1;
  assert.throws(() => World.fromReplay(activeReplay), /Invalid replay event/);
  world.step();
  world.command(toggle(false));
  assert.equal(world.pursuit.frozenActuatorEnabled, false);
  const replay = JSON.parse(JSON.stringify(world.replay()));
  assert.deepEqual(replay.events.slice(1), [{ tick: 0, command: toggle(true) }, { tick: 1, command: toggle(false) }]);
  const restored = World.fromReplay(replay);
  assert.equal(restored.pursuit.frozenActuatorEnabled, false);
  assert.deepEqual(restored.snapshot(), world.snapshot());
});
