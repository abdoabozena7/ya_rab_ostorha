import assert from "node:assert/strict";
import test from "node:test";
import { createCityTerrain, sampleVehicleSurface } from "../src/core/city-surfaces.js";
import { STEP } from "../src/core/config.js";
import { applySafetyShield, CITY_CRUISE_STRATEGY, getUnifiedDriverResults } from "../src/core/driver/index.js";
import { HORIZON_S } from "../src/core/driver/perception.js";
import { overlaps } from "../src/core/geometry.js";
import { SpatialIndex } from "../src/core/spatial-index.js";
import { integrateVehicle } from "../src/core/vehicle.js";
import { KING_LONG_MICROBUS_ID } from "../src/core/vehicle-spec.js";
import { World } from "../src/core/world.js";

function metro(integrity) {
  const world = new World({ cityVersion: 5, traffic: 0, pedestrians: 0,
    chaos: 0, terrainProfile: "flat", seed: "king-long-vehicle-verification" }, "metro");
  if (integrity) world.config.cityIntegrity = "city-integrity-v1";
  else delete world.config.cityIntegrity;
  return world;
}

function stoppedCarMetro(integrity) {
  const world = metro(integrity);
  const ego = world.player;
  assert.equal(world.command({ type: "destination", place: world.district.showcaseRoutes[0].goal }), true);
  const x = ego.x + 100;
  const z = ego.path.find((p) => p.x > x).z;
  const blocker = world.makeVehicle("stopped-sedan", "sedan", { x, z, heading: ego.heading });
  Object.assign(blocker, { speed: 0, maxSpeed: 0, path: [] });
  world.actors.push(blocker);
  world.actorIndex = new SpatialIndex(world.actors);
  return { world, ego, blocker };
}

function drivePastStopped(integrity) {
  const { world, ego, blocker } = stoppedCarMetro(integrity);
  world.policyActionOverride = 0; // Select the 35% action throughout.
  const result = { ticks: 0, maxRequestedMps: 0, maxAppliedMps: 0, maxSpeedMps: 0,
    maxCandidateM: 0, contactTicks: 0, shifted: false };
  while (result.ticks < 3200 && ego.x < blocker.x + 6) {
    world.step();
    result.ticks++;
    const { requestedMps, finalMps } = ego.districtSources;
    result.maxRequestedMps = Math.max(result.maxRequestedMps, requestedMps);
    result.maxAppliedMps = Math.max(result.maxAppliedMps, finalMps);
    result.maxSpeedMps = Math.max(result.maxSpeedMps, ego.speed);
    result.shifted ||= ego.reason === "evasive-shift";
    result.contactTicks += Number(overlaps(ego, blocker));
    for (const candidate of getUnifiedDriverResults(ego) ?? [])
      result.maxCandidateM = Math.max(result.maxCandidateM, candidate.travelled);
    if (result.ticks === 240) result.clear = { x: ego.x, z: ego.z, speed: ego.speed, finalMps, reason: ego.reason };
  }
  result.passedByM = ego.x - blocker.x;
  result.impacts = ego.vehicle.damage.impactCount;
  return result;
}

test("audit #10: Metro sidesteps a stopped car without outrunning the selected 35% policy", (t) => {
  const legacy = drivePastStopped(false);
  const current = drivePastStopped(true);
  const ceilingMps = (50 / 3.6) * 0.35;
  t.diagnostic(JSON.stringify({ ceilingMps, legacy, current }));
  assert.ok(Math.abs(legacy.maxAppliedMps - 10.227777777777758) < 0.01, "legacy accepted-motion counterexample");
  assert.deepEqual(current.clear, legacy.clear);
  assert.equal(current.clear.reason, "driving");
  assert.ok(current.clear.speed > 4, "clear-road control moves at the selected speed");
  assert.ok(current.maxCandidateM <= ceilingMps * HORIZON_S + 1e-8, "even avoidance rollouts respect the ceiling");
  assert.ok(current.maxRequestedMps <= ceilingMps + 1e-8 && current.maxAppliedMps <= ceilingMps + 1e-8);
  assert.ok(current.maxSpeedMps <= ceilingMps + 1e-8);
  assert.ok(current.shifted && current.passedByM >= 6, "the capped sidestep actually gets past the stopped sedan");
  assert.equal(current.contactTicks, 0);
  assert.equal(current.impacts, 0);

  const { world, ego, blocker } = stoppedCarMetro(true);
  world.policyActionOverride = 3;
  while (world.tick < 1200 && !(ego.reason === "evasive-shift" && ego.speed > 8 && Math.abs(ego.z - blocker.z) > 1))
    world.step();
  assert.ok(world.tick < 1200, "started a fast sidestep before selecting the stricter policy");
  const beforeMps = ego.speed;
  world.policyActionOverride = 0;
  world.step();
  const { requestedMps, finalMps } = ego.districtSources;
  t.diagnostic(JSON.stringify({ beforeMps, requestedMps, finalMps, afterMps: ego.speed }));
  assert.ok(requestedMps <= ceilingMps && finalMps <= ceilingMps, "a stricter cap applies before speed slews down");
  assert.ok(ego.speed < beforeMps && ego.speed > ceilingMps, "the actual vehicle brakes rather than teleporting to the cap");
});

function measureBraking(world, speed) {
  const start = world.player;
  let pose = { ...start, steer: 0, speed };
  for (let tick = 0; tick < 600 && pose.speed > 0; tick++) {
    const surface = world.terrain ? sampleVehicleSurface(world.terrain, pose) : undefined;
    pose = integrateVehicle(pose, { steer: 0, targetSpeed: 0, surface }, STEP);
  }
  assert.equal(pose.speed, 0);
  return Math.hypot(pose.x - start.x, pose.z - start.z);
}

test("audit #15: the destination shield leaves stopping room for either vehicle on dry or weak grip", (t) => {
  const roomM = 7.921;
  const approachMps = 9.5;
  const plan = { steer: 0, targetSpeed: approachMps, contactT: 8.321 / approachMps, reaction: "defensive-yield" };
  const latencyM = approachMps * STEP;
  for (const model of ["suv", KING_LONG_MICROBUS_ID]) {
    const world = metro(false);
    if (model === KING_LONG_MICROBUS_ID)
      assert.deepEqual(world.command({ type: "player-vehicle", model }), { ok: true, changed: true });
    const { player } = world;
    player.speed = approachMps;
    const target = (proposal = plan) => applySafetyShield(world, player, {}, proposal, CITY_CRUISE_STRATEGY).targetSpeed;
    const oldTarget = target();
    assert.equal(oldTarget, approachMps);
    const oldStopM = measureBraking(world, oldTarget);
    const microbus = model === KING_LONG_MICROBUS_ID;
    assert.ok(Math.abs(oldStopM - (microbus ? 8.058 : 6.447)) < 0.001);
    assert.equal(oldStopM > roomM, microbus, "the same legacy decision only fails on the microbus");

    world.config.cityIntegrity = "city-integrity-v1";
    const dryTarget = target();
    const dryStopM = measureBraking(world, dryTarget);
    if (!microbus) {
      assert.ok(dryStopM + latencyM < 6.95);
      assert.equal(target({ ...plan, contactT: 7.35 / approachMps }), approachMps,
        "the dry SUV can still use its full braking capability in a tighter gap");
    }
    world.terrain = createCityTerrain([], { hills: [], sandZones: [], cobbleZones: [], waterPuddles: [{
      id: "audit-flat-water", kind: "water", shape: "ellipse", x: player.x, z: player.z,
      halfWidth: 24, halfLength: 24, depthM: 0.04,
    }] });
    const wetTarget = target();
    const wetStopM = measureBraking(world, wetTarget);
    const dryMarginM = roomM - latencyM - dryStopM;
    const wetMarginM = roomM - latencyM - wetStopM;
    t.diagnostic(JSON.stringify({ model, roomM, latencyM, oldTarget, oldStopM, dryTarget, dryMarginM, wetTarget, wetMarginM }));
    assert.ok(dryMarginM > 0 && wetMarginM > 0, "measured stops leave room after one controller step");
    if (microbus) assert.ok(dryTarget < approachMps, "dry microbus cannot admit 9.5 m/s");
    else assert.equal(dryTarget, approachMps, "dry SUV can admit 9.5 m/s");
    assert.ok(wetTarget > 0 && wetTarget < dryTarget, "weaker grip lowers the safe speed");
    assert.equal(target({ ...plan, contactT: Infinity }), approachMps, "no shield reduction with clear corridor");
  }
});
