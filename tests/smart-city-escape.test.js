import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { STEP } from "../src/core/config.js";
import { distance, overlaps, roadProject } from "../src/core/geometry.js";
import { World } from "../src/core/world.js";
import { spawnCrowdAhead } from "../src/core/pursuit-world.js";
import { updatePursuitResponse } from "../src/core/pursuit-response.js";
import { refreshTacticalPatrolSpecs, DISPATCH_DAMAGE_FEEDBACK, HIGH_TEMPO_CHASE_PROFILE,
  PATROL_TRAFFIC_PREVIEW } from "../src/core/pursuit-gta.js";
import { METRO_CITY_CURBS } from "../src/core/pako-curb.js";
import { AGGRESSIVE_CHASE_PRESENCE } from "../src/core/pako-aggressive-police.js";
import { CITY_SUSTAINED_PACK, TACTICAL_PURSUIT_MODE } from "../src/core/pako-tactical-police.js";
import { METRO_CRAZY_ASSAULT } from "../src/core/metro-crazy.js";
import { METRO_DENSE_CITY } from "../src/core/unified-city.js";
import { PATROL_LATERAL_YIELD } from "../src/core/pako-patrol-yield.js";
import { KING_LONG_MICROBUS_ID, LIVE_MANUAL_DRIVE_PROFILE } from "../src/core/vehicle-spec.js";
import { PursuitScanner } from "../src/signal_processing/pursuit-scanner.js";
import { planSmartEscapeAction, selectSensorEscapeGoal, SMART_ESCAPE_CONTROL } from "../src/reinforcement/pako-smart-escape.js";
import { applyFrozenDispatchAction } from "../src/reinforcement/pursuit-controller.js";
import { buildFusedEscapeWorldModel } from "../src/reinforcement/hybrid-escape-planner.js";
import { runSmartEscapeTrial } from "../src/reinforcement/smart-escape-trials.js";
import { smartEscapeCurriculum, SMART_ESCAPE_SCENARIOS } from "../src/reinforcement/smart-escape-curriculum.js";
import { pursuitStageVariants } from "../src/reinforcement/pursuit-rollouts.js";
import { freezePursuitPolicy } from "../src/reinforcement/pursuit-ppo.js";

const config = { ruleset: "dispatch-v1", tacticalPursuit: "gta-tactical-v1",
  policeFairness: "city-fair-v1", surveillanceZones: [], maxActivePatrols: 4 };
const forward = { steer: 0, throttle: .8, brake: 0, gear: 1 };
const city = seed => new World({ seed, cityVersion: 5, traffic: 0, pedestrians: 0 }, "metro");
function chase(world, options = {}) {
  world.command({ type: "street-pursuit-start", variant: "gta", level: 1,
    config: { ...config, ...options } }, false);
}

test("recorded frozen actuator physics replay identically without a live driver object", () => {
  for (const microbus of [false, true]) {
    const world = new World({ seed: "frozen-physics-history", cityVersion: 5,
      cityIntegrity: "city-integrity-v1", manualDriveProfile: LIVE_MANUAL_DRIVE_PROFILE,
      terrainProfile: "flat", traffic: 0, pedestrians: 0 }, "metro");
    if (microbus) world.command({ type: "player-vehicle", model: KING_LONG_MICROBUS_ID });
    world.command({ type: "street-pursuit-start", level: 1, variant: "gta",
      config: { ...config, maxActivePatrols: 0, chasePaceProfile: HIGH_TEMPO_CHASE_PROFILE } });
    world.command({ type: "pursuit-driver-physics", active: true });
    world.pursuit.frozenDriver = { status: "active" };
    for (const [action, ticks] of [
      [{ steer: 0, throttle: 0.6, brake: 0, gear: 1 }, 60],
      [{ steer: 0, throttle: 0, brake: 0, gear: 1 }, 12],
      [{ steer: 0, throttle: 0, brake: 1, gear: 1 }, 60],
      [{ steer: 0, throttle: 0.6, brake: 0, gear: -1 }, 60],
    ]) {
      world.command({ type: "pursuit-drive", action });
      for (let tick = 0; tick < ticks; tick++) world.step();
      const replayed = World.fromReplay(world.replay());
      assert.deepEqual(replayed.state().player, world.state().player,
        `${microbus ? "Microbus" : "SUV"} ${action.gear === -1 ? "reverse" : "forward/coast/brake"}`);
    }
    world.pursuit.frozenDriver.status = "manual";
    world.command({ type: "pursuit-driver-physics", active: false });
    world.command({ type: "pursuit-drive", action: { steer: 0, throttle: 0.8, brake: 0, gear: -1 } });
    for (let tick = 0; tick < 90; tick++) world.step();
    assert.deepEqual(World.fromReplay(world.replay()).state().player, world.state().player,
      "Manual takeover must keep its distinct physics and replay it");
  }
});

test("an aged sensor return stays at its observed world position as the ego moves", () => {
  const world = city("aged-return-odometry");
  chase(world, { maxActivePatrols: 0 });
  const observedX = world.player.x + 10;
  const observedZ = world.player.z - 2;
  const scan = { ...world.pursuit.gta.scan, tracks: [{
    trackId: 1, kind: "civilian", rightM: 2, forwardM: 10,
    rightMps: 0, forwardMps: 0, ageS: 0.1, motionKnown: false, ttcS: null,
    observedXM: observedX, observedZM: observedZ,
  }] };
  world.player.x += 3;
  const model = buildFusedEscapeWorldModel(world, scan);
  const obstacle = model.fusedTracks[0];
  assert.equal(obstacle.x, observedX, "Uncertain history is not an obstacle moving along with the ego");
  assert.equal(obstacle.z, observedZ);
  assert.ok(Math.abs(obstacle.forwardM - 7) < 1e-9);
  assert.ok(Math.abs(obstacle.rightM - 2) < 1e-9);
});

test("the fused model distinguishes unresolved surface motion from a verified velocity fit", () => {
  const world = city("motion-fit-readiness");
  chase(world, { maxActivePatrols: 0 });
  const car = { id: "measured", type: "vehicle", x: world.player.x + 10,
    z: world.player.z - 1.5, heading: world.player.heading, width: 1.3, length: 2, speed: 1 };
  world.actors.push(car);
  const scanner = new PursuitScanner();
  scanner.sample(world);
  world.tick = 6;
  car.x += 0.1;
  const pending = scanner.sample(world);
  assert.equal(pending.tracks[0].motionKnown, true, "Two returns provide relative surface displacement");
  assert.equal(buildFusedEscapeWorldModel(world, pending).fusedTracks[0].motionKnown, false,
    "An unresolved world-velocity fit must not be reported as known stationary traffic");
  world.tick = 12;
  car.x += 0.1;
  const ready = buildFusedEscapeWorldModel(world, scanner.sample(world)).fusedTracks[0];
  assert.equal(ready.motionKnown, true);
  assert.ok(Math.abs(ready.vx - 1) < 1e-8);
});

test("Crazy Mode escape goals account for the observed attacking fleet, not only police", () => {
  function goal(crazy) {
    const world = new World({ seed: "fleet-goal-awareness", cityVersion: 5,
      densityProfile: METRO_DENSE_CITY, traffic: 0, pedestrians: 0 }, "metro");
    world.command({ type: "street-pursuit-start", variant: "gta", level: 5, config: {
      ...config, maxActivePatrols: 0, cityPackPressure: CITY_SUSTAINED_PACK, curbSupport: METRO_CITY_CURBS,
      ...(crazy ? { crazyMode: METRO_CRAZY_ASSAULT } : {}),
    } });
    const tracks = [
      { kind: "police", ageS: 0, rightM: 0, forwardM: -20, motionKnown: false, rightMps: 0, forwardMps: 0 },
      { kind: "civilian", ageS: 0, rightM: 0, forwardM: 6, motionKnown: true,
        rightMps: 0, forwardMps: -5, ttcS: 1.2 },
    ];
    const scan = { ...world.pursuit.gta.scan, tracks };
    return { player: world.player, selected: selectSensorEscapeGoal(world, scan) };
  }
  const ordinary = goal(false);
  assert.ok(ordinary.selected.x > ordinary.player.x + 80,
    "Ordinary civilian traffic is not reclassified as a pursuer");
  const fleet = goal(true);
  assert.ok(fleet.selected.x < fleet.player.x - 60,
    "A close observed fleet attacker ahead must not leave the goal pointing toward it");
  assert.equal(fleet.selected.observedThreats, 2);
});

test("a clear retreat goal in Crazy Mode reaches the actual driver instead of being ignored by open sprint", () => {
  function decide(crazy) {
    const world = new World({ seed: "fleet-retreat-control", cityVersion: 5,
      cityIntegrity: "city-integrity-v1", densityProfile: METRO_DENSE_CITY,
      traffic: 0, pedestrians: 0 }, "metro");
    world.command({ type: "street-pursuit-start", variant: "gta", level: 5, config: {
      ...config, maxActivePatrols: 0, cityPackPressure: CITY_SUSTAINED_PACK, curbSupport: METRO_CITY_CURBS,
      chasePaceProfile: HIGH_TEMPO_CHASE_PROFILE, chaseWeavingProfile: "asphalt-weave-v1",
      ...(crazy ? { crazyMode: METRO_CRAZY_ASSAULT } : {}),
    } });
    world.command({ type: "pursuit-driver-physics", active: true });
    world.actors.push({ id: "observed-ahead", type: "vehicle", x: world.player.x + 14,
      z: world.player.z, heading: world.player.heading, width: 1.85, length: 4.2 });
    world.pursuit.gta.scan = new PursuitScanner().sample(world);
    const driver = world.pursuit.frozenDriver = { status: "active", evasiveControl: SMART_ESCAPE_CONTROL,
      policy: { observation: "dispatch-route-v2", action: () => forward } };
    applyFrozenDispatchAction(world, driver);
    assert.equal(driver.status, "active");
    return { player: world.player, goal: driver.lastDecision.planner.escapeDestination,
      action: driver.appliedAction };
  }
  assert.equal(decide(false).action.gear, 1, "Ordinary traffic still uses the forward City corridor");
  const fleet = decide(true);
  assert.ok(fleet.goal.x < fleet.player.x - 60, "The observed fleet produces a reachable retreat goal");
  assert.equal(fleet.action.gear, -1, "A checked rear opening must be usable before the fleet closes the box");
});

test("range tracking compensates ego translation before associating nearby vehicle surfaces", () => {
  const player = { id: "player", type: "vehicle", x: 0, z: 0, heading: 0,
    width: 1.7, length: 4.84, speed: 35 };
  const world = { tick: 0, player, statics: [], actors: [player,
    { id: "near", type: "vehicle", x: 1.5, z: 10, heading: 0, width: 1.3, length: 2 },
    { id: "far", type: "vehicle", x: 4.8, z: 14, heading: 0, width: 1.3, length: 2 },
  ] };
  const scanner = new PursuitScanner({ egoCompensated: true });
  const first = scanner.sample(world);
  assert.equal(first.tracks.length, 2, "Both independent vehicle surfaces must actually be visible");
  const near = first.tracks.find(track => Math.abs(track.observedZM - 9) < 1e-9);
  assert.ok(near);
  player.z = 3.5;
  world.tick = 6;
  const next = scanner.sample(world);
  assert.equal(next.tracks.filter(track => track.ageS === 0).length, 2);
  const sameSurface = next.tracks.find(track => track.ageS === 0 && Math.abs(track.observedZM - 9) < 1e-9);
  assert.ok(sameSurface);
  assert.equal(sameSurface.trackId, near.trackId, "Ego motion must not transfer a near surface's identity to a farther car");
  assert.equal(sameSurface.motionKnown, true);
  assert.ok(Math.abs(sameSurface.forwardMps + 35) < 1e-8,
    "Relative velocity still includes ego translation after association compensation");
});

test("the scanner rebases occluded history into the current ego frame without renewing its age", () => {
  const player = { id: "player", type: "vehicle", x: 0, z: 0, heading: 0,
    width: 1.7, length: 4.84, speed: 0 };
  const world = { tick: 0, player, statics: [], actors: [player,
    { id: "observed", type: "vehicle", x: 1.5, z: 10, heading: 0, width: 1.3, length: 2 },
  ] };
  const scanner = new PursuitScanner({ egoCompensated: true });
  const observed = scanner.sample(world).tracks[0];
  Object.assign(player, { x: 1, z: 3.5, heading: Math.PI / 2 });
  world.actors = [player];
  world.tick = 6;
  const history = scanner.sample(world).tracks.find(track => track.trackId === observed.trackId);
  assert.ok(history);
  const x = player.x + history.rightM * Math.cos(player.heading) + history.forwardM * Math.sin(player.heading);
  const z = player.z - history.rightM * Math.sin(player.heading) + history.forwardM * Math.cos(player.heading);
  assert.ok(Math.hypot(x - observed.observedXM, z - observed.observedZM) < 1e-9);
  assert.equal(history.ageS, 0.1);
  assert.equal(history.motionKnown, false);
});

test("high-tempo Dispatch consumes only the active fresh camera forecast", () => {
  function decide(cameraStream, ageMs) {
    const world = city("camera-admission");
    chase(world, { maxActivePatrols: 0, curbSupport: METRO_CITY_CURBS,
      chasePaceProfile: HIGH_TEMPO_CHASE_PROFILE, chaseWeavingProfile: "asphalt-weave-v1" });
    world.visualState = { source: "visual-prediction", available: true, status: "ready",
      streamId: "current", frameId: 8, ageMs, forecasts: [{ label: "person", qualified: true,
        lateralM: 0.8, longitudinalM: 10, lateralSpeedMps: -1.6, forwardSpeedMps: 0 }] };
    const driver = { status: "active", decisions: 0, evasiveControl: SMART_ESCAPE_CONTROL,
      policy: { observation: "dispatch-route-v2", action: () => forward } };
    applyFrozenDispatchAction(world, driver, cameraStream);
    assert.equal(driver.status, "active");
    return driver.lastDecision;
  }
  const fresh = decide("current", 90);
  assert.equal(fresh.planner.cameraForecast.frameId, 8);
  assert.ok(fresh.planner.cameraForecast.zones >= 3);
  assert.equal(decide("previous", 90).planner.cameraForecast, null);
  assert.equal(decide("current", 900).planner.cameraForecast, null);
  assert.equal(decide(null, 90).planner.cameraForecast, null);
});

test("smart shield brakes before crossing/static impacts, retaining the crowd and meaningful progress on two seeds", () => {
  let oldContacts = 0, newContacts = 0;
  for (const seed of ["smart-a", "smart-b"]) for (const scenario of SMART_ESCAPE_SCENARIOS) {
    const baseline = runSmartEscapeTrial({ seed, scenario, controller: "pako-evasive-v2" });
    const smart = runSmartEscapeTrial({ seed, scenario });
    oldContacts += baseline.contacts;
    newContacts += smart.contacts;
    assert.equal(smart.contacts, 0, `${seed}/${scenario}: ${JSON.stringify(smart.contactEvents)}`);
    assert.equal(smart.originalActorsRetained, true);
    assert.equal(smart.pedestrianNitroViolations, 0);
    assert.ok(smart.distanceM > (scenario === "smart-gap-crowd" ? 20 : 50));
    assert.ok(smart.displacementM > 15);
    assert.ok(smart.decisions.some(d => d.conflict?.seconds >= .5 && d.action.brake > 0),
      "brake is actually submitted before imminent-contact range");
    assert.equal(smart.destinationCount, 1, "escape destination does not churn at scan rate");
    console.log(JSON.stringify({ seed, scenario, baselineContacts: baseline.contacts,
      smartContacts: smart.contacts, baselineDistanceM: baseline.distanceM,
      smartDistanceM: smart.distanceM, ticks: smart.ticks }));
  }
  assert.ok(oldContacts >= 4, "old controller is a collision-positive negative control");
  assert.ok(newContacts < oldContacts);
});

test("destination and controller cannot read hidden actors, dispatch reports or police truth", () => {
  const world = city("sensor-goal");
  chase(world, { maxActivePatrols: 0 });
  const scan = new PursuitScanner().sample(world);
  world.pursuit.gta.scan = scan;
  const deny = new Proxy({}, { get() { throw new Error("privileged police truth"); } });
  const pursuit = new Proxy(world.pursuit, { get(target, prop) {
    if (["response", "patrols", "playerStart"].includes(prop)) return deny;
    return target[prop];
  } });
  const audited = new Proxy(world, { get(target, prop) {
    if (["actors", "actorIndex", "rng"].includes(prop)) throw new Error(`privileged ${String(prop)}`);
    return prop === "pursuit" ? pursuit : target[prop];
  } });
  const threatScan = { ...scan, tracks: [{ kind: "police", ageS: 0, rightM: 0, forwardM: -20 }] };
  const goal = selectSensorEscapeGoal(audited, threatScan);
  assert.ok(goal && goal.x > world.player.x + 80, "observed rear threat produces a reachable forward road destination");
  const first = planSmartEscapeAction(audited, forward);
  const again = planSmartEscapeAction(audited, forward);
  assert.equal(again.escapeDestination, first.escapeDestination);
  assert.ok(first.escapeDestination.routeLengthM > 80);
});

test("the actual shipped PPO remains contact-free through gap, crossing and static drills", () => {
  const policy = freezePursuitPolicy(JSON.parse(readFileSync(
    new URL("../public/threejs/pako-chase-ppo.json", import.meta.url), "utf8")));
  for (const scenario of SMART_ESCAPE_SCENARIOS) {
    const result = runSmartEscapeTrial({ seed: "smart-a", scenario, policy });
    assert.equal(result.actionSource, "frozen-ppo");
    assert.equal(result.contacts, 0, scenario);
    assert.ok(result.distanceM > 20, scenario);
    assert.equal(result.originalActorsRetained, true);
    assert.equal(result.pedestrianNitroViolations, 0);
  }
});

test("smart route tracking completes a legally qualified, contact-free escape in the populated City", () => {
  const result = runSmartEscapeTrial({ seed: "smart-city-a", seconds: 120,
    traffic: 48, pedestrians: 100, patrols: 14 });
  const final = result.pursuitSamples.at(-1);
  assert.equal(result.phase, "escaped");
  assert.equal(result.qualifiedEscape, true);
  assert.equal(final.dispatch.everSpotted, true);
  assert.equal(final.dispatch.state, "ESCAPED");
  assert.equal(final.unitsInContact, 0);
  assert.ok(final.nearestPatrolM >= final.dispatch.minEscapeDistanceM);
  assert.ok(Math.hypot(final.x - final.lastReportX, final.z - final.lastReportZ) >= 48);
  assert.ok(result.distanceM > 350, "tracking advances along the road instead of surviving while stopped");
  assert.equal(result.contacts, 0);
  assert.equal(result.originalActorsRetained, true);
  assert.ok(result.nitroDecisions > 0);
  assert.equal(result.pedestrianNitroViolations, 0);
});

test("fair police acquire by actual FOV/LOS and keep fixed identities and capped physical speed", () => {
  const world = city("fair-beats");
  chase(world);
  const units = [...world.pursuit.patrols], ids = units.map(p => p.id);
  const unit = units[0];
  const openingReport = world.pursuit.response.lastSeen;
  Object.assign(unit, { x: world.player.x + 10, z: world.player.z, heading: Math.PI / 2, speed: 0 });
  updatePursuitResponse(world, true);
  assert.equal(world.pursuit.response.unitsInContact, 0, "nearby SUV behind the patrol is not visual acquisition");
  assert.equal(world.pursuit.response.lastSeen, openingReport);
  unit.heading = -Math.PI / 2;
  updatePursuitResponse(world);
  assert.equal(world.pursuit.response.unitsInContact, 1);
  const report = world.pursuit.response.lastSeen;
  unit.heading = Math.PI / 2;
  world.player.x -= 2;
  updatePursuitResponse(world);
  assert.equal(world.pursuit.response.unitsInContact, 0);
  assert.equal(world.pursuit.response.lastSeen, report, "radio search keeps last observed report, not hidden current position");
  for (const level of [1, 2, 3, 4, 5]) {
    world.pursuit.wantedLevel = level;
    world.pursuit.gta.config = { ...world.pursuit.gta.config, npcSpeedMultiplier: 2 };
    refreshTacticalPatrolSpecs(world.pursuit);
    assert.ok(units.every(p => p.maxSpeed <= world.player.maxSpeed));
  }
  for (let tick = 0; tick < 180 && world.pursuit.phase === "running"; tick++) {
    const positions = units.map(p => ({ x: p.x, z: p.z }));
    world.command({ type: "pursuit-drive", action: forward }, false);
    world.step();
    assert.deepEqual([...world.pursuit.patrols].map(p => p.id), ids, "no ahead-of-player replacement");
    units.forEach((p, i) => assert.ok(distance(p, positions[i]) <= 32 * STEP + .03));
  }
  assert.ok(units.every(p => p.gtaAI.beat?.roadId));
});

test("dispersed +20 is additive, spans cohorts with a real centre gap and atomically rejects an impossible road", () => {
  const world = city("cohort-gaps");
  chase(world, { maxActivePatrols: 0 });
  const ambient = [...world.actors], first = spawnCrowdAhead(world, 20);
  assert.equal(first.spawned, 20);
  assert.equal(world.actors.length, ambient.length + 20);
  assert.ok(first.farthestForwardM - first.nearestForwardM >= 55);
  const road = world.drivingRoads.find(r => r.id === "tahrir-boulevard");
  const people = first.ids.map(id => world.actors.find(a => a.id === id));
  assert.ok(people.every(p => Math.abs(roadProject(road, p).leftOffset) >= 2.35));
  assert.ok(people.some(p => roadProject(road, p).leftOffset > 0));
  assert.ok(people.some(p => roadProject(road, p).leftOffset < 0));
  assert.ok(people.every((p, i) => people.slice(i + 1).every(q => !overlaps(p, q))));
  const second = spawnCrowdAhead(world, 20);
  assert.equal(second.spawned, 20);
  assert.equal(world.actors.length, ambient.length + 40);
  assert.ok(ambient.concat(people).every(a => world.actors.includes(a)));
  world.player.x = world.player.z = 9999;
  const before = [...world.actors], blocked = spawnCrowdAhead(world, 20);
  assert.equal(blocked.ok, false);
  assert.equal(blocked.spawned, 0);
  assert.deepEqual(world.actors, before);
});

test("a fair patrol brakes behind a stopped visible SUV and never awards an unspotted victory", () => {
  const world = city("fair-stopped-lead");
  chase(world, { maxActivePatrols: 1 });
  const unit = [...world.pursuit.patrols][0], start = { x: unit.x, z: unit.z };
  for (let tick = 0; tick < 480; tick++) {
    world.command({ type: "pursuit-drive", action: { ...forward, throttle: 0, brake: 1 } }, false);
    world.step();
  }
  assert.ok(distance(start, unit) > 20, "patrol actually approaches instead of being disabled");
  assert.equal(world.pursuit.metrics.collisions, 0, "observed stationary lead is not rear-ended");
  assert.ok(distance(unit, world.player) >= 6);
  const hidden = city("unspotted-no-victory");
  chase(hidden, { maxActivePatrols: 0 });
  for (let tick = 0; tick < 480; tick++) hidden.step();
  assert.equal(hidden.pursuit.response.lastSeen, null);
  assert.equal(hidden.pursuit.response.dispatch.escapeEligible, false);
  assert.equal(hidden.pursuit.phase, "running");
});

test("dispersed crowd follows the actual avenue when the SUV yaws across its lane", () => {
  const world = new World({ cityVersion: 5, traffic: 68, pedestrians: 190 }, "metro");
  Object.assign(world.player, { x: -238.11926297164453, z: -111.1226847980722,
    heading: 1.948113263398728 });
  const original = [...world.actors];
  const result = spawnCrowdAhead(world, 20, { layout: "dispersed-cohorts-v1" });
  assert.equal(result.ok, true);
  assert.equal(result.spawned, 20);
  assert.equal(world.actors.length, original.length + 20);
  assert.ok(original.every(a => world.actors.includes(a)));
  assert.ok(result.farthestForwardM - result.nearestForwardM >= 55);
  const road = world.drivingRoads.find(r => r.id === "tahrir-boulevard");
  for (const id of result.ids) {
    const person = world.actors.find(a => a.id === id);
    assert.ok(person.x > world.player.x);
    assert.ok(Math.abs(roadProject(road, person).leftOffset) >= 2.35);
    assert.ok(!world.statics.some(s => overlaps(person, s, .18)));
    assert.ok(!world.actors.some(a => a !== person && overlaps(person, a, .18)));
  }
});

test("current Chase curriculum schedules gap, crossing and static scenarios without relabelling a learned policy", () => {
  const base = { description: "Chase", stages: [{ id: "chase-level-1", patrols: 0 }] };
  const upgraded = smartEscapeCurriculum(base);
  assert.deepEqual(pursuitStageVariants(upgraded.stages[0]).map(s => s.scenario), SMART_ESCAPE_SCENARIOS);
  assert.equal(base.stages[0].evasiveControl, undefined, "old saved curriculum is not mutated");
  assert.equal(upgraded.stages[0].evasiveControl, "pako-smart-escape-v3");
});

test("smart escape smoothly steers around an early pedestrian and avoids chatter/collisions in Level-5 City Chase", () => {
  const policy = freezePursuitPolicy(JSON.parse(readFileSync(
    new URL("../public/threejs/pako-chase-ppo.json", import.meta.url), "utf8")));
  const chaseCfg = {
    ruleset: "dispatch-v1", damageFeedback: DISPATCH_DAMAGE_FEEDBACK, wantedLevelMax: 5,
    maxActivePatrols: 14, curbSupport: METRO_CITY_CURBS, chasePresence: AGGRESSIVE_CHASE_PRESENCE,
    tacticalPursuit: TACTICAL_PURSUIT_MODE, policeFairness: "city-fair-v1",
    patrolTrafficPreview: PATROL_TRAFFIC_PREVIEW, patrolChainYield: PATROL_LATERAL_YIELD,
  };

  // 1. Early pedestrian bypass: stationary pedestrian 26m ahead on an open avenue
  const pedWorld = new World({ seed: "ped-early-evade", cityVersion: 5, traffic: 0, pedestrians: 0 }, "metro");
  pedWorld.command({ type: "street-pursuit-start", level: 1, variant: "gta",
    config: { ...chaseCfg, maxActivePatrols: 1 } }, false);
  pedWorld.pursuit.cityChase = true;
  pedWorld.pursuit.pako = true;
  const sinH = Math.sin(pedWorld.player.heading), cosH = Math.cos(pedWorld.player.heading);
  pedWorld.actors.push({
    id: "early-ped-target", type: "pedestrian", kind: "man-polo",
    x: pedWorld.player.x + sinH * 26, z: pedWorld.player.z + cosH * 26,
    heading: pedWorld.player.heading + Math.PI / 2, speed: 0, walkSpeed: 0,
    radius: 0.35, width: 0.55, length: 0.4, phase: 0, distance: 0, motionTimeS: 0,
    previous: { x: pedWorld.player.x + sinH * 26, z: pedWorld.player.z + cosH * 26, heading: 0, speed: 0 },
  });
  const pedDriver = {
    policy, sha256: "shipped", status: "active", lastTick: -1, decisions: 0,
    recoverStale: true, evasion: true, evasiveControl: SMART_ESCAPE_CONTROL,
  };
  pedWorld.pursuit.frozenDriver = pedDriver;
  let maxLateralM = 0, steeredPast = false, minSpeedAfterAccel = Infinity;
  const startX = pedWorld.player.x, startZ = pedWorld.player.z;
  for (let i = 0; i < 360 && pedWorld.pursuit.phase === "running"; i++) {
    applyFrozenDispatchAction(pedWorld, pedDriver, null);
    pedWorld.step();
    const dx = pedWorld.player.x - startX, dz = pedWorld.player.z - startZ;
    const fwd = dx * sinH + dz * cosH;
    const lat = Math.abs(dx * cosH - dz * sinH);
    if (lat > maxLateralM) maxLateralM = lat;
    if (fwd > 32) steeredPast = true;
    if (i > 90 && fwd < 36) minSpeedAfterAccel = Math.min(minSpeedAfterAccel, pedWorld.player.speed);
  }
  assert.equal(steeredPast, true, "car must steer past the early pedestrian");
  assert.equal(pedWorld.pursuit.metrics.collisions, 0);
  assert.equal(pedWorld.pursuit.metrics.pedestrianCollisions, 0);
  assert.ok(maxLateralM >= 1.2, `expected smooth lateral offset >= 1.2m, got ${maxLateralM}`);
  assert.ok(minSpeedAfterAccel >= 5.0, `expected rolling bypass speed >= 5 m/s, got ${minSpeedAfterAccel}`);

  // 2. Populated Level-5 City Chase with King Long Microbus: low chatter, high speed, zero player collisions
  const busWorld = new World({ cityVersion: 5 }, "metro");
  assert.equal(busWorld.command({ type: "player-vehicle", model: KING_LONG_MICROBUS_ID }).ok, true);
  busWorld.command({ type: "street-pursuit-start", level: 5, variant: "gta", config: chaseCfg }, false);
  busWorld.pursuit.cityChase = true;
  busWorld.pursuit.pako = true;
  const busDriver = {
    policy, sha256: "shipped", status: "active", lastTick: -1, decisions: 0,
    recoverStale: true, evasion: true, evasiveControl: SMART_ESCAPE_CONTROL,
  };
  busWorld.pursuit.frozenDriver = busDriver;
  let prevTh = 0, prevBr = 0, flips = 0, stuckTicks = 0, speedSum = 0;
  for (let i = 0; i < 1800 && busWorld.pursuit.phase === "running"; i++) {
    const before = busDriver.decisions;
    applyFrozenDispatchAction(busWorld, busDriver, null);
    if (busDriver.decisions > before) {
      const a = busDriver.lastDecision.submitted;
      if ((prevTh > 0.15 && a.brake > 0.15) || (prevBr > 0.15 && a.throttle > 0.15)) flips++;
      prevTh = a.throttle;
      prevBr = a.brake;
    }
    const spd = Math.abs(busWorld.player.speed);
    speedSum += spd;
    if (spd < 0.8 && i > 90) stuckTicks++;
    busWorld.step();
  }
  const avgSpeedMps = speedSum / Math.max(1, busWorld.tick);
  assert.equal(busWorld.pursuit.metrics.collisions, 0);
  assert.equal(busWorld.pursuit.metrics.pedestrianCollisions, 0);
  assert.ok(avgSpeedMps >= 7.5, `expected avgSpeedMps >= 7.5, got ${avgSpeedMps.toFixed(2)}`);
  assert.ok(flips <= 40, `expected gasBrakeFlips <= 40, got ${flips}`);
  assert.ok(stuckTicks <= 240, `expected stuckTicks <= 240, got ${stuckTicks}`);
});
