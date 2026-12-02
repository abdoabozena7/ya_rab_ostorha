import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { angleDelta, distance, overlaps } from "../src/core/geometry.js";
import { AGGRESSIVE_CHASE_PRESENCE } from "../src/core/pako-aggressive-police.js";
import { CITY_FAIR_POLICE, CITY_SUSTAINED_PACK, TACTICAL_PURSUIT_MODE } from "../src/core/pako-tactical-police.js";
import { SpatialIndex } from "../src/core/spatial-index.js";
import { METRO_DENSE_CITY } from "../src/core/unified-city.js";
import { JETOUR_T2_ID, KING_LONG_MICROBUS_ID } from "../src/core/vehicle-spec.js";
import { World } from "../src/core/world.js";
import { getDispatchObservation } from "../src/reinforcement/gta-pursuit-env.js";
import { cityPursuitRolloutPose, planPakoEvasiveAction, stepCityPursuitPose } from "../src/reinforcement/pako-evasive-control.js";
import { planSmartEscapeAction, selectSensorEscapeGoal, SMART_ESCAPE_CONTROL } from "../src/reinforcement/pako-smart-escape.js";
import { applyFrozenDispatchAction } from "../src/reinforcement/pursuit-controller.js";
import { freezePursuitPolicy } from "../src/reinforcement/pursuit-ppo.js";
import { PursuitScanner, PURSUIT_LONG_RANGE_M } from "../src/signal_processing/pursuit-scanner.js";

const cityIntegrity = "city-integrity-v1";
const models = [JETOUR_T2_ID, KING_LONG_MICROBUS_ID];
const chase = (level = 1, config = {}) => ({
  type: "street-pursuit-start", level, variant: "gta",
  config: { ruleset: "dispatch-v1", maxActivePatrols: 0, tacticalPursuit: TACTICAL_PURSUIT_MODE,
    policeFairness: CITY_FAIR_POLICE, chasePresence: AGGRESSIVE_CHASE_PRESENCE, ...config },
});
const metro = (seed, options) => new World({ seed, cityVersion: 5, traffic: 0, pedestrians: 0, ...options }, "metro");
const drive = (action) => ({ type: "pursuit-drive", action });
const scanMetro = (world) => (world.pursuit.gta.scan = new PursuitScanner().sample(world));
const poseNumbers = (p) => [p.x, p.z, p.heading, p.steer, p.speed];

test("audit #49: a real frozen planner's committed goal survives Chase and JSON replay", () => {
  const world = metro("cairo-42", { cityIntegrity, terrainProfile: "flat" });
  world.command({ type: "player-vehicle", model: KING_LONG_MICROBUS_ID });
  world.command(chase(2, { maxActivePatrols: 4 }));
  const policyFile = new URL("../public/threejs/pako-chase-ppo.json", import.meta.url);
  const driver = { policy: freezePursuitPolicy(JSON.parse(readFileSync(policyFile, "utf8"))),
    status: "active", lastTick: -1, decisions: 0, evasiveControl: SMART_ESCAPE_CONTROL };
  world.command({ type: "pursuit-driver-physics", active: true });
  for (let tick = 0; tick < 36; tick++) {
    applyFrozenDispatchAction(world, driver);
    world.step();
  }
  assert.ok(driver.decisions > 0 && world.pursuit.gta.escapeGoal?.sensorPlanned);
  assert.ok(world.events.some(e => e.command.type === "pursuit-drive" &&
    typeof e.command.pedestrianNitroHold === "boolean"));
  world.command({ ...drive(world.pursuit.manualAction), pedestrianNitroHold: true });
  world.step();
  assert.equal(world.player.vehicle.nitroSuppressedByPedestrian, true);
  world.command({ type: "street-pursuit-stop" });
  const recording = JSON.parse(JSON.stringify(world.replay()));
  const replay = World.fromReplay(recording);
  assert.deepEqual(replay.snapshot().pursuit.escapeGoal, world.snapshot().pursuit.escapeGoal);
  assert.deepEqual(replay.snapshot(), world.snapshot());
  const withoutPlannerGoal = { ...recording, events: recording.events.map(({ tick, command }) => {
    const { sensorEscapeGoal, ...priorCommand } = command;
    return { tick, command: priorCommand };
  }) };
  assert.notDeepEqual(World.fromReplay(withoutPlannerGoal).snapshot().pursuit.escapeGoal,
    world.snapshot().pursuit.escapeGoal);
});

for (const model of models) for (const gear of [1, -1]) {
  const label = `${model} ${gear === 1 ? "forward" : "reverse"}`;
  test(`audit #22: ${label} rollout matches 12 real Metro Chase ticks`, (t) => {
    const world = metro("audit-22", { cityIntegrity, terrainProfile: "flat" });
    if (model === KING_LONG_MICROBUS_ID)
      assert.equal(world.command({ type: "player-vehicle", model }).changed, true);
    world.command(chase());
    const { player } = world;
    assert.equal(world.config.cityIntegrity, cityIntegrity);
    assert.equal(player.spec.cityIntegrity, cityIntegrity);
    Object.assign(player, { speed: gear === 1 ? 20 : -2, chaseSlipRad: 0.02 });
    const start = { ...player };
    const action = { steer: 1, throttle: 1, brake: 0, gear };
    const predicted = stepCityPursuitPose(cityPursuitRolloutPose(player), action, 12);

    if (model === JETOUR_T2_ID && gear === 1) {
      scanMetro(world);
      const { candidates } = planPakoEvasiveAction(world, { ...action, throttle: 0.1 });
      const candidate = candidates.find(c => c.feasible && c.action.gear === 1 &&
        c.action.steer === 1 && c.action.throttle === 1 && c.action.brake === 0);
      assert.ok(candidate, "Pako evaluated the powered steering action");
      assert.ok(Math.abs(angleDelta(candidate.actionHeading, predicted.heading)) < 1e-8,
        "Pako's 12-tick candidate uses the shared rollout");
    }

    world.command(drive(action));
    for (let tick = 0; tick < 12; tick++) world.step();
    assert.equal(world.tick, 12);
    assert.equal(world.pursuit.metrics.collisions, 0);
    assert.ok(gear * player.speed > 0 && distance(player, start) > 0.3, label);
    const errorM = distance(player, predicted);
    const headingErrorRad = Math.abs(angleDelta(player.heading, predicted.heading));
    t.diagnostic(`${label}: position error ${errorM.toFixed(9)} m, heading error ${headingErrorRad.toFixed(9)} rad`);
    assert.ok(errorM < 1e-8, `${label} position error: ${errorM} m`);
    assert.ok(headingErrorRad < 1e-8, `${label} heading error: ${headingErrorRad} rad`);
    assert.ok(Math.abs(player.steer - predicted.steer) < 1e-8, `${label} steering`);
    assert.ok(Math.abs(player.speed - predicted.speed) < 1e-8, `${label} speed`);
  });
}

test("audit #22: an untagged City recording keeps its historical forward-to-reverse motion", () => {
  const expected = [
    [-251.35534699795843, -109.76889105095670, 1.7313718894100711, -0.31, -0.9973333333333335],
    [-252.09707921120426, -109.48557356985124, 1.6440199063972730, -0.255, -0.49500000000000005],
  ];
  for (const [i, model] of models.entries()) {
    const initial = metro("audit-22-replay", { terrainProfile: "flat" }).replay();
    const replay = World.fromReplay({ ...initial, totalTicks: 90, events: [
      ...(model === KING_LONG_MICROBUS_ID ? [{ tick: 0, command: { type: "player-vehicle", model } }] : []),
      { tick: 0, command: chase() },
      { tick: 0, command: drive({ steer: 0.35, throttle: 0.9, brake: 0, gear: 1 }) },
      { tick: 45, command: drive({ steer: -0.5, throttle: 0.55, brake: 0, gear: -1 }) },
    ] });
    assert.equal(replay.config.cityIntegrity, undefined);
    assert.equal(replay.player.spec.cityIntegrity, undefined);
    poseNumbers(replay.player).forEach((value, j) =>
      assert.ok(Math.abs(value - expected[i][j]) < 1e-8, `${model} historical pose component ${j}`));
  }
});

test("audit #53: hidden runtime collider cannot rerank an observed goal, but a declared map collider can", (t) => {
  const world = metro("audit-53", { cityIntegrity, densityProfile: METRO_DENSE_CITY });
  world.command(chase(4, { cityPackPressure: CITY_SUSTAINED_PACK }));
  const originalScan = scanMetro(world);
  const observationBytes = () => Buffer.from(getDispatchObservation(world).buffer);
  const before = observationBytes();
  const goal = selectSensorEscapeGoal(world, originalScan);
  assert.ok(goal);

  const collider = { id: "hidden-audit-obstacle", type: "static", kind: "barrier",
    x: goal.x, z: goal.z, heading: goal.heading, width: 3, length: 5 };
  const rangeM = distance(world.player, collider);
  assert.ok(rangeM > PURSUIT_LONG_RANGE_M && overlaps({ ...world.player, ...goal }, collider));
  world.statics = [...world.statics, collider];
  world.staticIndex = new SpatialIndex(world.statics);
  const hiddenScan = scanMetro(world);
  assert.deepEqual(hiddenScan, originalScan);
  assert.deepEqual(observationBytes(), before);
  assert.deepEqual(selectSensorEscapeGoal(world, hiddenScan), goal);
  assert.deepEqual(planSmartEscapeAction(world, { steer: 0, throttle: 0.8, brake: 0, gear: 1 }).escapeDestination, goal);

  world.district = { ...world.district, statics: [...world.district.statics, collider] };
  const declared = selectSensorEscapeGoal(world, hiddenScan);
  assert.ok(declared && !overlaps({ ...world.player, ...declared }, collider, 0.4));
  assert.notDeepEqual(declared, goal);
  t.diagnostic(`identical observation bytes with collider ${rangeM.toFixed(0)} m away; goal ${goal.roadId}, declared-map alternative ${declared.roadId}`);
});
