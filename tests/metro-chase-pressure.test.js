import assert from "node:assert/strict";
import test from "node:test";
import { STEP } from "../src/core/config.js";
import { planDistrictRoute } from "../src/core/district-navigation.js";
import { distance } from "../src/core/geometry.js";
import { AGGRESSIVE_CHASE_PRESENCE } from "../src/core/pako-aggressive-police.js";
import { METRO_CITY_CURBS } from "../src/core/pako-curb.js";
import { CITY_FAIR_POLICE, CITY_PACK_PRESSURE, CITY_SUSTAINED_PACK, TACTICAL_PURSUIT_MODE } from "../src/core/pako-tactical-police.js";
import { gtaPatrolCommand } from "../src/core/pursuit-gta.js";
import { OBSERVED_CORRIDOR_MEMORY, OBSERVED_CORRIDOR_RETREAT } from "../src/core/pursuit-controls.js";
import { updatePursuitResponse } from "../src/core/pursuit-response.js";
import { KING_LONG_MICROBUS_ID } from "../src/core/vehicle-spec.js";
import { World } from "../src/core/world.js";
import { selectSensorEscapeGoal } from "../src/reinforcement/pako-smart-escape.js";
import { PURSUIT_SCAN_RAYS } from "../src/signal_processing/pursuit-scanner.js";

const config = {
  ruleset: "dispatch-v1", tacticalPursuit: TACTICAL_PURSUIT_MODE, policeFairness: CITY_FAIR_POLICE,
  cityPackPressure: CITY_PACK_PRESSURE, maxActivePatrols: 14, chasePresence: AGGRESSIVE_CHASE_PRESENCE,
  curbSupport: METRO_CITY_CURBS,
};
const start = (world, options = config, level = 5) =>
  world.command({ type: "street-pursuit-start", level, variant: "gta", config: options });

test("the pressure pack rolls from legal positions, increases radio support and replays the same physical turns", () => {
  const world = new World({ cityVersion: 5, traffic: 12, pedestrians: 24 }, "metro");
  world.command({ type: "player-vehicle", model: KING_LONG_MICROBUS_ID });
  const civilians = [...world.actors];
  start(world);
  const { pursuit: run, player } = world, units = [...run.patrols];
  assert.ok(units.filter(unit => distance(unit, player) <= 65).length >= 3);
  assert.ok(units.every(unit => unit.maxSpeed <= player.maxSpeed));
  assert.deepEqual(world.audit(), [], "opening is supported and has no overlaps");
  world.command({ type: "pursuit-drive", action: { gear: 1, steer: 0, throttle: .55, brake: 0 } });
  const stages = new Set(), movingSupport = new Set();
  for (let i = 0; i < 390; i++) {
    world.step();
    stages.add(run.gta.pressure.stage);
    for (const unit of units) {
      assert.ok(distance(unit, unit.previous) <= 36 * STEP + .05, "patrol moves through the solver, not by teleport");
      if (unit.aiState === "RADIO_SUPPORT" && distance(unit, unit.previous) > .025)
        movingSupport.add(unit);
    }
  }
  assert.deepEqual([...stages], [0, 1, 2]);
  assert.ok(movingSupport.size >= 2, "distinct already deployed patrols actually took backup routes");
  assert.ok(civilians.every(actor => world.actors.includes(actor)));
  assert.deepEqual([...run.patrols], units);
  const replay = World.fromReplay(world.replay());
  assert.deepEqual(replay.snapshot(), world.snapshot());
});

test("a fresh radio route cannot guide a patrol after visual contact is lost", () => {
  const world = new World({ cityVersion: 5, traffic: 0, pedestrians: 0 }, "metro");
  start(world);
  const { pursuit: run } = world;
  for (let i = 0; i < 125; i++) world.step();
  const unit = [...run.patrols].find(patrol => patrol.aiState === "RADIO_SUPPORT");
  assert.ok(unit, "the fresh report must first drive a real radio assignment");
  const report = run.response.lastSeen;
  const relayPath = unit.path;
  run.response.unitsInContact = 0;
  run.response.sightedBy.clear();
  const blinded = new Proxy(world, { get(target, prop, receiver) {
    if (prop === "player") throw new Error("hidden current player pose");
    return Reflect.get(target, prop, receiver);
  } });
  const choose = gtaPatrolCommand(blinded, unit, () => false, () => false, 0);
  assert.notEqual(choose.reason, "RADIO_SUPPORT");
  assert.notEqual(unit.aiState, "RADIO_SUPPORT");
  assert.notEqual(unit.path, relayPath);
  assert.equal(run.response.lastSeen, report);
  world.step();
  assert.equal(run.gta.pressure.relays.size, 0);
  assert.equal(run.gta.pressure.stage, 0);
});

test("a fresh walker or vehicle occupying the first road changes the route, but stale tracks cannot", () => {
  const world = new World({ cityVersion: 5, traffic: 0, pedestrians: 0 }, "metro");
  Object.assign(world.player, { x: -205, z: -109.3, heading: Math.PI / 2 });
  start(world, { ...config, maxActivePatrols: 0 });
  const rays = Array.from({ length: PURSUIT_SCAN_RAYS }, () => ({ kind: "none", rangeM: 48 }));
  const baseline = selectSensorEscapeGoal(world, { rays, tracks: [] });
  const occupied = { x: -173.6, z: -109.3 };
  const gap = goal => {
    const path = planDistrictRoute(world.district, world.player, goal);
    return Math.min(...path.map(point => distance(point, occupied)));
  };
  assert.ok(gap(baseline) < .3, "the setup actually places the observation in the old path");
  const audited = new Proxy(world, { get(target, prop, receiver) {
    if (["actors", "actorIndex", "statics"].includes(prop))
      throw new Error(`unobserved input: ${prop}`);
    return Reflect.get(target, prop, receiver);
  } });
  for (const kind of ["pedestrian", "vehicle"]) {
    const track = { kind, rightM: 0, forwardM: 31.4, motionKnown: false };
    const alternate = selectSensorEscapeGoal(audited, { rays, tracks: [{ ...track, ageS: 0 }] });
    assert.ok(gap(alternate) > 5, `${kind}: choose a reachable road around the obstruction`);
    const stale = selectSensorEscapeGoal(audited, { rays, tracks: [{ ...track, ageS: .5 }] });
    assert.deepEqual(stale, baseline, `${kind}: stale returns do not reroute the car`);
  }
});

test("old Max and lower difficulties do not silently acquire a new pressure profile", () => {
  const { cityPackPressure, ...legacy } = config;
  const world = new World({ cityVersion: 5, traffic: 0, pedestrians: 0 }, "metro");
  assert.throws(() => start(world, config, 3), /Level 4 or 5/);
  assert.equal(world.pursuit, null);
  start(world, legacy);
  assert.equal(world.pursuit.gta.pressure, undefined);
  assert.equal(world.pursuit.gta.config.routeMemory, undefined);
  assert.equal(world.snapshot().pursuit.gta.packPressure, undefined);
  const replay = World.fromReplay(world.replay());
  assert.deepEqual(replay.snapshot(), world.snapshot());
});

test("the observed route-memory flag is explicitly scoped to versioned Metro Pack Pressure", () => {
  const { cityPackPressure, ...legacy } = config;
  const world = new World({ cityVersion: 5, traffic: 0, pedestrians: 0 }, "metro");
  assert.throws(() => start(world, { ...legacy, routeMemory: OBSERVED_CORRIDOR_MEMORY }), /with Metro Pack Pressure/);
  assert.throws(() => start(world, { ...config, routeMemory: "unknown" }), /routeMemory requires/);
  assert.equal(world.pursuit, null);
  start(world, { ...config, routeMemory: OBSERVED_CORRIDOR_MEMORY });
  const recording = world.replay();
  assert.equal(recording.events[0].command.config.routeMemory, OBSERVED_CORRIDOR_MEMORY);
  assert.equal(World.fromReplay(recording).pursuit.gta.config.routeMemory, OBSERVED_CORRIDOR_MEMORY);
});

test("sustained backup needs a current sighting, enters via a moving road path and replaces only a distant unit", () => {
  const world = new World({ cityVersion: 5, traffic: 0, pedestrians: 0 }, "metro");
  world.command({ type: "player-vehicle", model: KING_LONG_MICROBUS_ID });
  start(world, { ...config, cityPackPressure: CITY_SUSTAINED_PACK, maxActivePatrols: 4 });
  const { pursuit: run, player } = world, opening = [...run.patrols];
  assert.ok(opening.every(unit => unit.maxSpeed > player.maxSpeed && unit.maxSpeed <= 36),
    "sustained arcade units can close on the original microbus");

  const [watcher, ...distant] = opening;
  for (const [i, unit] of distant.entries()) Object.assign(unit, { x: -475 + i * 10, z: player.z });
  Object.assign(watcher, { x: player.x - 22, z: player.z, heading: -Math.PI / 2, speed: 0 });
  world.tick = run.startedTick + 240;
  updatePursuitResponse(world);
  assert.equal(run.response.unitsInContact, 0);
  world.step();
  assert.deepEqual([...run.patrols], opening, "no reinforcements while the only nearby patrol faces away");
  assert.equal(run.gta.pressure.arrivals, 0);

  watcher.heading = Math.PI / 2;
  updatePursuitResponse(world);
  assert.ok(run.response.sightedBy.has(watcher));
  world.step();
  const arrival = [...run.patrols].find(unit => !opening.includes(unit));
  assert.ok(arrival, "a real sighting and an empty sector activate a new rolling unit");
  assert.ok(distance(arrival.previous, player) >= 61.5 && distance(arrival, arrival.previous) > .05);
  assert.equal(run.patrols.size, opening.length);
  assert.ok(run.patrols.has(watcher) && distant.some(unit => !run.patrols.has(unit)));
  assert.ok(world.actors.includes(player));
});

test("including sustained pressure in a new recording never adds it to older or low difficulty commands", () => {
  const world = new World({ cityVersion: 5, traffic: 0, pedestrians: 0 }, "metro");
  const next = { ...config, cityPackPressure: CITY_SUSTAINED_PACK, routeMemory: OBSERVED_CORRIDOR_MEMORY };
  assert.throws(() => start(world, next, 2), /Level 3 to 5/);
  start(world, next, 3);
  world.command({ type: "pursuit-drive", action: { steer: 0, throttle: .5, brake: 0, gear: 1 } });
  for (let i = 0; i < 80; i++) world.step();
  const replay = World.fromReplay(world.replay());
  assert.equal(replay.pursuit.gta.config.cityPackPressure, CITY_SUSTAINED_PACK);
  assert.deepEqual(replay.snapshot(), world.snapshot());
});

test("committed retreat is opt-in for sustained hard City and retains accepted motion on replay", () => {
  const world = new World({ cityVersion: 5, traffic: 0, pedestrians: 0 }, "metro");
  const options = { ...config, cityPackPressure: CITY_SUSTAINED_PACK,
    routeMemory: OBSERVED_CORRIDOR_RETREAT, maxActivePatrols: 0 };
  assert.throws(() => start(world, { ...options, cityPackPressure: CITY_PACK_PRESSURE }), /with sustained Metro Pack Pressure/);
  assert.throws(() => start(world, options, 3), /at Level 4 or 5/);
  start(world, options, 4);
  world.command({ type: "pursuit-drive", action: { gear: -1, steer: .12, throttle: .7, brake: 0 } });
  for (let i = 0; i < 72; i++) world.step();
  assert.ok(world.player.speed < -1);
  const replay = World.fromReplay(world.replay());
  assert.equal(replay.pursuit.gta.config.routeMemory, OBSERVED_CORRIDOR_RETREAT);
  assert.deepEqual(replay.snapshot(), world.snapshot());
});
