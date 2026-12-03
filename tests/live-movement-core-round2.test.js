import assert from "node:assert/strict";
import test from "node:test";
import { advanceCityEncounters } from "../src/core/city-encounters.js";
import { CITY_FLYOVER_PROFILE } from "../src/core/city-flyover.js";
import { SURFACE_SPECS } from "../src/core/city-surfaces.js";
import { STEP } from "../src/core/config.js";
import { planDistrictRoute } from "../src/core/district-navigation.js";
import { bodyOnRoad, overlaps, pointOnRoad } from "../src/core/geometry.js";
import { METRO_CITY_CURBS, acceptCurbPose, markManualCurbPose, surveyMetroCurb } from "../src/core/pako-curb.js";
import { TACTICAL_PURSUIT_MODE } from "../src/core/pako-tactical-police.js";
import { createPedestrian } from "../src/core/pedestrian.js";
import { pursuitCommand } from "../src/core/pursuit-controls.js";
import { SpatialIndex } from "../src/core/spatial-index.js";
import {
  getStreetChaosHazardTrajectories,
  streetChaosSnapshot,
  triggerStreetChaosEvent,
} from "../src/core/street-chaos.js";
import { safeSpeed } from "../src/core/traffic-control.js";
import { METRO_DENSE_CITY } from "../src/core/unified-city.js";
import {
  JETOUR_T2_ID,
  KING_LONG_MICROBUS,
  KING_LONG_MICROBUS_ID,
  LIVE_MANUAL_DRIVE_PROFILE,
  PLAYER_VEHICLE,
} from "../src/core/vehicle-spec.js";
import { advanceVehicleState, createVehicleState } from "../src/core/vehicle-state.js";
import { integrateVehicle } from "../src/core/vehicle.js";
import { World } from "../src/core/world.js";
import { planSmartEscapeAction } from "../src/reinforcement/pako-smart-escape.js";

function makeLiveMetro(extra = {}) {
  return new World(
    {
      seed: "round2-core-test",
      cityVersion: 5,
      terrainProfile: CITY_FLYOVER_PROFILE,
      cityIntegrity: "city-integrity-v1",
      manualDriveProfile: LIVE_MANUAL_DRIVE_PROFILE,
      traffic: 0,
      pedestrians: 0,
      ...extra,
    },
    "metro",
  );
}

test("1. LIVE_MANUAL_DRIVE_PROFILE spec contract, coasting vs Space brakeHeld, D/N/R gear states, Chase coasting, and reverse speed clamps", () => {
  assert.equal(LIVE_MANUAL_DRIVE_PROFILE, "live-manual-v1");

  // Unprofiled World remains free of manualDriveProfile
  const unprofiled = new World({ cityVersion: 5, traffic: 0, pedestrians: 0 }, "metro");
  assert.equal(Object.hasOwn(unprofiled.config, "manualDriveProfile"), false);
  assert.equal(unprofiled.player.spec.manualDriveProfile, undefined);
  assert.equal(Object.hasOwn(unprofiled.player, "vehicleModel"), false);

  const world = makeLiveMetro();
  assert.equal(world.config.manualDriveProfile, LIVE_MANUAL_DRIVE_PROFILE);
  assert.equal(world.player.spec.manualDriveProfile, LIVE_MANUAL_DRIVE_PROFILE);
  assert.equal(world.player.spec.liveManualReverseSpeed, 4.0);
  assert.equal(Object.hasOwn(world.player, "vehicleModel"), false);

  // Switch to Microbus and back: spec preserves manualDriveProfile & liveManualReverseSpeed
  assert.deepEqual(world.command({ type: "player-vehicle", model: KING_LONG_MICROBUS_ID }), {
    ok: true,
    changed: true,
  });
  assert.equal(world.player.spec.manualDriveProfile, LIVE_MANUAL_DRIVE_PROFILE);
  assert.equal(world.player.spec.liveManualReverseSpeed, 3.2);

  // Accelerate Microbus on Tahrir Boulevard, then compare coasting vs Space brakeHeld
  world.command({ type: "drive", targetSpeed: world.player.maxSpeed, steer: 0 });
  for (let i = 0; i < 210; i++) world.step();
  const cruiseSpeed = world.player.speed;
  assert.ok(cruiseSpeed * 3.6 > 41, `expected manual Microbus > 41 km/h on avenue, got ${cruiseSpeed * 3.6}`);
  assert.equal(world.player.vehicle.controls.gear, "D");
  assert.equal(world.player.vehicle.controls.brake, 0);
  assert.equal(world.player.reason, "driving");

  // Coast for 36 ticks (0.6 s): brake light stays 0, gentle aerodynamic/rolling decel
  world.command({ type: "drive", targetSpeed: 0, steer: 0, coasting: true });
  for (let i = 0; i < 36; i++) {
    world.step();
    assert.equal(world.player.vehicle.controls.brake, 0);
    assert.equal(world.player.vehicle.controls.throttle, 0);
  }
  const afterCoastSpeed = world.player.speed;
  const coastDecel = (cruiseSpeed - afterCoastSpeed) / (36 * STEP);
  assert.ok(coastDecel > 0.8 && coastDecel < 3.0, `expected realistic coast decel, got ${coastDecel}`);
  assert.equal(world.player.reason, "coasting");

  // Space emergency brake: brake=1 while slowing AND stays brake=1 at 0 km/h with gear="N"
  world.command({ type: "drive", targetSpeed: 0, steer: 0, brakeHeld: true });
  world.step();
  assert.equal(world.player.reason, "braking");
  assert.equal(world.player.vehicle.controls.brake, 1);
  const beforeBrakeSpeed = world.player.speed;
  for (let i = 0; i < 35; i++) world.step();
  const spaceDecel = (beforeBrakeSpeed - world.player.speed) / (35 * STEP);
  assert.ok(spaceDecel > 4.2, `expected full braking decel > 4.2 m/s^2, got ${spaceDecel}`);
  for (let i = 0; i < 90; i++) world.step();
  assert.equal(world.player.speed, 0);
  assert.equal(world.player.vehicle.controls.brake, 1, "standing brake lamps stay lit while Space is held");
  assert.equal(world.player.vehicle.controls.gear, "N");
  assert.equal(world.player.reason, "idle");

  // Reverse speed clamp: Microbus reaches -3.2 m/s (instead of -1.95 m/s) with gear="R" and reason="reversing"
  world.command({ type: "drive", targetSpeed: -5, steer: 0 });
  for (let i = 0; i < 150; i++) world.step();
  assert.ok(Math.abs(world.player.speed - -3.2) < 0.05, `expected Microbus -3.2 m/s reverse, got ${world.player.speed}`);
  assert.equal(world.player.vehicle.controls.gear, "R");
  assert.equal(world.player.reason, "reversing");

  // Stop, switch to SUV, verify -4.0 m/s reverse clamp and exact replay snapshot parity
  world.command({ type: "drive", targetSpeed: 0, steer: 0, brakeHeld: true });
  for (let i = 0; i < 90; i++) world.step();
  world.command({ type: "stop" });
  assert.deepEqual(world.command({ type: "player-vehicle", model: JETOUR_T2_ID }), {
    ok: true,
    changed: true,
  });
  assert.equal(Object.hasOwn(world.player, "vehicleModel"), false);
  world.command({ type: "drive", targetSpeed: -6, steer: 0 });
  for (let i = 0; i < 150; i++) world.step();
  assert.ok(Math.abs(world.player.speed - -4.0) < 0.05, `expected SUV -4.0 m/s reverse, got ${world.player.speed}`);
  assert.deepEqual(World.fromReplay(world.replay()).snapshot(), world.snapshot());

  // Chase coasting via pursuitCommand: manual coastingDrag uses coasting:true, AI/unprofiled keeps legacy 0.18*dt
  const chaseCoastCmd = pursuitCommand(
    { speed: 16, maxSpeed: 32, spec: { manualDriveProfile: LIVE_MANUAL_DRIVE_PROFILE, realisticDynamics: true } },
    { steer: 0, throttle: 0, brake: 0, gear: 1 },
    STEP,
    { coastingDrag: true, manualDrive: true },
  );
  assert.deepEqual(chaseCoastCmd, { steer: 0, targetSpeed: 0, coasting: true, manualDrive: true });
  const aiCoastCmd = pursuitCommand(
    { speed: 16, maxSpeed: 32, spec: { manualDriveProfile: LIVE_MANUAL_DRIVE_PROFILE, realisticDynamics: true } },
    { steer: 0, throttle: 0, brake: 0, gear: 1 },
    STEP,
  );
  assert.equal(aiCoastCmd.coasting, undefined, "RL PPO / AI pursuitCommand must never leak manual coastingDrag");
  const legacyCoastCmd = pursuitCommand(
    { speed: 16, maxSpeed: 32, spec: { realisticDynamics: true } },
    { steer: 0, throttle: 0, brake: 0, gear: 1 },
    STEP,
  );
  assert.equal(legacyCoastCmd.coasting, undefined);
  assert.ok(Math.abs(legacyCoastCmd.targetSpeed - (16 - 0.18 * STEP)) < 1e-12);

  // Direct advanceVehicleState action.gear === -1 and action.brake > 0.05 at rest
  const basePose = {
    type: "vehicle",
    x: 0,
    z: 0,
    heading: 0,
    speed: 0,
    steer: 0,
    length: PLAYER_VEHICLE.lengthM,
    width: PLAYER_VEHICLE.widthM,
    vehicle: createVehicleState(),
  };
  const revAtRest = advanceVehicleState(
    basePose,
    basePose,
    { targetSpeed: 0, steer: 0, action: { steer: 0, throttle: 0.4, brake: 0, gear: -1 } },
    STEP,
  );
  assert.equal(revAtRest.controls.gear, "R");
  const spaceInChaseAtRest = advanceVehicleState(
    basePose,
    basePose,
    { targetSpeed: 0, steer: 0, action: { steer: 0, throttle: 0, brake: 1, gear: 1 } },
    STEP,
  );
  assert.equal(spaceInChaseAtRest.controls.brake, 1);
  assert.equal(spaceInChaseAtRest.controls.gear, "N");
});

test("2. Ramses Flyover +21.3%..+22.3% hill-start gradeability & stationary hill-hold on Microbus and SUV", () => {
  for (const model of [KING_LONG_MICROBUS_ID, JETOUR_T2_ID]) {
    const world = makeLiveMetro();
    if (model === KING_LONG_MICROBUS_ID) {
      assert.equal(world.command({ type: "player-vehicle", model }).ok, true);
    }
    // Place on steep +21.3% eastbound Ramses Flyover approach ramp at rest
    Object.assign(world.player, {
      x: 48.685,
      z: 240.633,
      heading: Math.PI / 2,
      speed: 0,
      steer: 0,
    });
    world.command({ type: "drive", targetSpeed: world.player.maxSpeed, steer: 0 });
    let minSpeed = 0;
    for (let i = 0; i < 150; i++) {
      world.step();
      if (world.player.speed < minSpeed) minSpeed = world.player.speed;
    }
    assert.ok(minSpeed >= 0, `${model} must not roll backward on hill launch (minSpeed=${minSpeed})`);
    assert.ok(world.player.x > 48.685 + 1.5, `${model} must climb > 1.5m up ramp, got dx=${world.player.x - 48.685}`);
    assert.ok(world.player.speed > 1.2, `${model} must accelerate cleanly up ramp, got speed=${world.player.speed}`);

    // Hill launch recovery even when rolling slightly backward (v0 = -0.3 m/s) without brake-ratchet freeze
    const steepSurface = { ...SURFACE_SPECS.asphalt, surfaceKind: "asphalt", gradeSin: 0.223 };
    let rollingBack = { ...world.player, speed: -0.3 };
    for (let i = 0; i < 45; i++) {
      rollingBack = integrateVehicle(rollingBack, { targetSpeed: 10, steer: 0, surface: steepSurface }, STEP);
    }
    assert.ok(rollingBack.speed > 0.3, `${model} must overcome -0.3 m/s rollback on +22.3% grade, got ${rollingBack.speed}`);

    // Stationary hill-hold on +22.3%..+28% grade holds cleanly at 0.00 m/s
    let held = { ...world.player, speed: 0 };
    for (let i = 0; i < 120; i++) {
      held = integrateVehicle(
        held,
        { targetSpeed: 0, steer: 0, surface: { ...SURFACE_SPECS.asphalt, surfaceKind: "asphalt", gradeSin: 0.28 } },
        STEP,
      );
    }
    assert.equal(held.speed, 0);
  }
});

test("3. Manual driving junction/road-limit freedom, static/vehicle safeSpeed bypass, Pedestrian AEB, pedestrian yield/step-back, and reverse safeSpeed", () => {
  const world = makeLiveMetro({ traffic: 6, pedestrians: 0 });

  // Place player approaching an intersection with traffic: no state.holds[player.id] in manual mode
  world.command({ type: "drive", targetSpeed: world.player.maxSpeed, steer: 0 });
  for (let i = 0; i < 180; i++) {
    world.step();
    assert.equal(world.districtBehavior.holds[world.player.id], undefined);
    assert.notEqual(world.player.reason, "district-road-limit");
    assert.notEqual(world.player.reason, "district-merge");
  }

  // Static barrier in front of manual player does NOT freeze KeyW in safeSpeed "yielding"; physical contact resolves it
  const contactWorld = makeLiveMetro();
  const barrier = {
    id: "manual-freedom-barrier",
    type: "static",
    kind: "barrier",
    x: contactWorld.player.x + 5.0,
    z: contactWorld.player.z,
    heading: Math.PI / 2,
    width: 2.6,
    length: 0.6,
    height: 1.0,
  };
  contactWorld.statics.push(barrier);
  contactWorld.staticIndex = new SpatialIndex(contactWorld.statics);
  contactWorld.player.speed = 4.0;
  contactWorld.command({ type: "drive", targetSpeed: 8.0, steer: 0 });
  contactWorld.step();
  assert.notEqual(contactWorld.player.reason, "yielding", "manual player must not pre-freeze in yielding for static barriers");
  for (let i = 0; i < 80 && !contactWorld.player.vehicle.contact; i++) contactWorld.step();
  assert.equal(contactWorld.player.vehicle.contact?.hitId, barrier.id);
  assert.equal(overlaps(contactWorld.player, barrier), false);

  // Pedestrian in manual player's forward corridor triggers smooth "pedestrian-aeb" AND pedestrian steps back / pauses
  const pedWorld = makeLiveMetro();
  const walker = createPedestrian({
    id: "manual-corridor-ped",
    x: pedWorld.player.x + 5.8,
    z: pedWorld.player.z + 0.35,
    heading: 0,
    target: { x: pedWorld.player.x + 5.8, z: pedWorld.player.z - 3.5 },
    crossing: true,
    speed: 1.2,
  });
  pedWorld.actors.push(walker);
  pedWorld.actorIndex = new SpatialIndex(pedWorld.actors);
  pedWorld.player.speed = 5.5;
  pedWorld.command({ type: "drive", targetSpeed: 9.0, steer: 0 });

  let sawPedAeb = false;
  let pedReacted = false;
  for (let i = 0; i < 90; i++) {
    pedWorld.step();
    if (pedWorld.player.reason === "pedestrian-aeb") sawPedAeb = true;
    if (
      walker.district?.stage === "retreating" ||
      walker.district?.stage === "yielding-manual" ||
      walker.reason === "district-yielding-manual" ||
      walker.z > pedWorld.player.z + 0.45
    ) {
      pedReacted = true;
    }
    assert.equal(overlaps(pedWorld.player, walker), false, "manual AEB must never hit pedestrian");
  }
  assert.equal(sawPedAeb, true, "manual corridor encounter must engage pedestrian-aeb");
  assert.equal(pedReacted, true, "pedestrian must pause or step back from approaching manual bumper");

  // Reverse safeSpeed returns reason="reversing" when clear, and "pedestrian-aeb" when pedestrian is behind rear bumper
  const revWorld = makeLiveMetro();
  const clearRev = safeSpeed(revWorld, revWorld.player, { targetSpeed: -3.5, steer: 0 }, false);
  assert.equal(clearRev.reason, "reversing");
  assert.equal(clearRev.targetSpeed, -3.5);

  const rearPed = createPedestrian({
    id: "rear-bumper-ped",
    x: revWorld.player.x - 3.6,
    z: revWorld.player.z,
    heading: 0,
    target: { x: revWorld.player.x - 3.6, z: revWorld.player.z },
    speed: 0,
  });
  revWorld.actors.push(rearPed);
  revWorld.actorIndex = new SpatialIndex(revWorld.actors);
  revWorld.player.speed = -2.8;
  const blockedRev = safeSpeed(revWorld, revWorld.player, { targetSpeed: -3.5, steer: 0 }, false);
  assert.equal(blockedRev.reason, "pedestrian-aeb");
  assert.equal(blockedRev.blockedBy, rearPed.id);
  assert.ok(blockedRev.targetSpeed > -3.5 && blockedRev.targetSpeed <= 0);
});

test("4. Stationary pinned Nitro gate suppresses drain/flames when pinned at 0 km/h while preserving open-space tick-1 launch", () => {
  // Open-space launch from 0 km/h in Normal City engages Nitro on tick 1
  const openCity = makeLiveMetro();
  openCity.command({ type: "drive", targetSpeed: openCity.player.maxSpeed, steer: 0, nitro: 1 });
  openCity.step();
  assert.equal(openCity.player.nitroActive, true);
  assert.ok(openCity.player.nitroCharge < 1);

  // Pinned against barrier at 0 km/h in Normal City does NOT activate or drain Nitro
  const pinnedCity = makeLiveMetro();
  const wall = {
    id: "nitro-pin-wall",
    type: "static",
    kind: "wall",
    x: pinnedCity.player.x + pinnedCity.player.length / 2 + 0.03,
    z: pinnedCity.player.z,
    heading: Math.PI / 2,
    width: 4,
    length: 0.5,
    height: 1.5,
  };
  pinnedCity.statics.push(wall);
  pinnedCity.staticIndex = new SpatialIndex(pinnedCity.statics);
  pinnedCity.player.nitroCharge = 0.85;
  for (let i = 0; i < 30; i++) {
    pinnedCity.command({ type: "drive", targetSpeed: pinnedCity.player.maxSpeed, steer: 0, nitro: 1 });
    pinnedCity.step();
    assert.equal(pinnedCity.player.nitroActive, false, "pinned city car must never fire Nitro");
  }
  assert.ok(pinnedCity.player.nitroCharge >= 0.85, "pinned city car must not drain Nitro tank");

  // Pinned against wall at 0 km/h in Chase also suppresses Nitro while open Chase launch engages on tick 1
  const chaseCfg = {
    ruleset: "dispatch-v1",
    chasePresence: "city-chase-v1",
    tacticalPursuit: TACTICAL_PURSUIT_MODE,
    maxActivePatrols: 0,
    enableRoadblocks: false,
  };
  const openChase = makeLiveMetro();
  openChase.command({ type: "street-pursuit-start", level: 1, variant: "gta", config: chaseCfg });
  openChase.command({ type: "pursuit-drive", action: { steer: 0, throttle: 1, brake: 0, gear: 1, nitro: 1 } });
  openChase.step();
  assert.equal(openChase.player.nitroActive, true);

  const pinnedChase = makeLiveMetro();
  pinnedChase.command({ type: "street-pursuit-start", level: 1, variant: "gta", config: chaseCfg });
  const chaseWall = {
    id: "chase-pin-wall",
    type: "static",
    kind: "wall",
    x: pinnedChase.player.x + pinnedChase.player.length / 2 + 0.03,
    z: pinnedChase.player.z,
    heading: pinnedChase.player.heading,
    width: 0.5,
    length: 4,
    height: 1.5,
  };
  pinnedChase.statics.push(chaseWall);
  pinnedChase.staticIndex = new SpatialIndex(pinnedChase.statics);
  pinnedChase.player.nitroCharge = 0.8;
  for (let i = 0; i < 20; i++) {
    pinnedChase.command({ type: "pursuit-drive", action: { steer: 0, throttle: 1, brake: 0, gear: 1, nitro: 1 } });
    pinnedChase.step();
    assert.equal(pinnedChase.player.nitroActive, false, "pinned Chase car must not fire Nitro");
  }
  assert.ok(pinnedChase.player.nitroCharge >= 0.8, "pinned Chase car must not drain Nitro tank");
});

test("5. curbSupportId cleanup after Chase, KeyI curb mode guard, sidewalk prop-gap wheel heights, and Vehicle Test Bay Microbus preservation", () => {
  // curbSupportId cleanup after Chase & KeyI mode guard on sidewalk
  const world = makeLiveMetro();
  world.command({
    type: "street-pursuit-start",
    level: 1,
    variant: "gta",
    config: { ruleset: "dispatch-v1", maxActivePatrols: 0, enableRoadblocks: false },
  });
  world.player.curbSupportId = "tahrir-boulevard:pos:1";
  world.player.y = 0.05;
  world.player.supportHeightM = 0.05;
  world.command({ type: "street-pursuit-stop" });
  assert.equal(world.player.curbSupportId, null, "curbSupportId must clear when Chase ends");
  assert.equal(world.player.y, 0);
  assert.equal(world.player.spec.manualDriveProfile, LIVE_MANUAL_DRIVE_PROFILE);

  // KeyI (mode: "auto") refuses to engage while off-road on a curb under LIVE_MANUAL_DRIVE_PROFILE
  world.player.curbSupportId = "tahrir-boulevard:pos:1";
  assert.equal(world.command({ type: "mode", mode: "auto" }), false);
  assert.equal(world.mode, "manual");
  world.player.curbSupportId = null;
  assert.equal(world.command({ type: "mode", mode: "auto" }), true);
  assert.equal(world.mode, "auto");

  // Sidewalk prop-gap wheel height stays at sidewalk surface (>=-0.06m), never sinking to -0.165m
  const propCity = makeLiveMetro({ densityProfile: METRO_DENSE_CITY, seed: "cairo-42" });
  const lamp = propCity.statics.find(
    (s) => s.kind === "city-lamp" && Math.abs(s.z - -103.45) < 1.0,
  );
  assert.ok(lamp, "expected an authored street lamp on Tahrir Boulevard sidewalk");
  // Place vehicle entirely on the sidewalk slab in the lamp's cut span (all 4 wheels off-road within [0, 2.54m) of road edge)
  const profiledPose = {
    ...propCity.player,
    x: lamp.x + 1.8,
    z: -103.85,
    heading: Math.PI / 2,
    spec: { ...propCity.player.spec, manualDriveProfile: LIVE_MANUAL_DRIVE_PROFILE },
  };
  const legacyPose = {
    ...profiledPose,
    spec: { wheelbase: PLAYER_VEHICLE.wheelbaseM, maxSteer: PLAYER_VEHICLE.maxSteerRad },
  };
  assert.equal(bodyOnRoad(profiledPose, propCity.roads), false);
  markManualCurbPose(profiledPose);
  const profOffsets = acceptCurbPose(propCity.curbs, propCity.roads, profiledPose);
  const legOffsets = acceptCurbPose(propCity.curbs, propCity.roads, legacyPose);
  assert.ok(profOffsets && legOffsets);
  assert.ok(profiledPose.y >= -0.06, `expected sidewalk support height >= -0.06m in prop-cut span, got ${profiledPose.y}`);
  for (const [wheel, dh] of Object.entries(profOffsets)) {
    assert.ok(profiledPose.y + dh >= -0.06, `expected sidewalk wheel ${wheel} >= -0.06m, got ${profiledPose.y + dh}`);
  }
  assert.ok(
    legacyPose.y < -0.15,
    `negative control confirms unprofiled prop-cut pose sank to courtyard COURT_Y - ASPHALT_Y (-0.165m), got ${legacyPose.y}`,
  );

  // Vehicle Test Bay preserves King Long Microbus across construction, run, reset, and replay
  const bay = new World(
    {
      seed: "microbus-bay",
      playerVehicleModel: KING_LONG_MICROBUS_ID,
      manualDriveProfile: LIVE_MANUAL_DRIVE_PROFILE,
    },
    "vehicle",
  );
  assert.equal(bay.player.vehicleModel, KING_LONG_MICROBUS_ID);
  assert.equal(bay.player.length, KING_LONG_MICROBUS.lengthM);
  assert.equal(bay.player.width, KING_LONG_MICROBUS.widthM);
  assert.equal(bay.player.spec.wheelbase, KING_LONG_MICROBUS.wheelbaseM);

  assert.equal(bay.command({ type: "vehicle-test", operation: "run" }), true);
  while (bay.vehicleTest.phase === "running" && bay.tick < 480) bay.step();
  assert.equal(bay.vehicleTest.phase, "contact");
  assert.equal(bay.player.vehicleModel, KING_LONG_MICROBUS_ID);

  assert.equal(bay.command({ type: "vehicle-test", operation: "reset" }), true);
  assert.equal(bay.player.vehicleModel, KING_LONG_MICROBUS_ID);
  assert.equal(bay.player.length, KING_LONG_MICROBUS.lengthM);
  assert.equal(bay.player.width, KING_LONG_MICROBUS.widthM);
  assert.equal(bay.player.spec.wheelbase, KING_LONG_MICROBUS.wheelbaseM);
  assert.deepEqual(World.fromReplay(bay.replay()).snapshot(), bay.snapshot());
});

test("6. Off-route swept Hermite recovery succeeds on angled off-centerline poses while preserving unprofiled rejection and roadworks closures", () => {
  const world = makeLiveMetro({ densityProfile: METRO_DENSE_CITY, seed: "cairo-42" });
  const bakery = world.district.places.find((p) => p.id === "district-bakery");

  // Off-centerline + ~53 deg angled pose on Tahrir Boulevard
  const angledPose = {
    ...world.player,
    x: -180,
    z: -110.2,
    heading: Math.PI / 2 + 0.92,
    speed: 0,
    steer: 0,
  };

  // Without manualDriveProfile, strict attachments returns []
  const strictPlan = planDistrictRoute(world.district, angledPose, bakery, [], {
    cityIntegrity: "city-integrity-v1",
  });
  assert.deepEqual(strictPlan, []);

  // With LIVE_MANUAL_DRIVE_PROFILE, Hermite S-curve recovery builds a legal, collision-free route
  Object.assign(world.player, angledPose);
  assert.equal(world.command({ type: "destination", place: bakery }), true);
  assert.ok(world.player.path.length > 25);
  for (const pt of world.player.path) {
    assert.equal(pointOnRoad(pt, world.roads, -0.05), true);
  }
  for (let i = 0; i < 150; i++) {
    world.step();
    assert.notEqual(world.player.reason, "road-boundary");
  }
  assert.ok(world.player.distance > 4.0);

  // Active roadworks closure (tick 406 metro-roadworks-1) is 100% respected even with LIVE_MANUAL_DRIVE_PROFILE
  const rwWorld = new World(
    {
      cityVersion: 5,
      seed: "cairo-42",
      traffic: 1,
      pedestrians: 1,
      chaos: 0.4,
      cityPropProfile: "none",
      cityIntegrity: "city-integrity-v1",
      manualDriveProfile: LIVE_MANUAL_DRIVE_PROFILE,
    },
    "metro",
  );
  rwWorld.actorIndex = new SpatialIndex(rwWorld.actors);
  rwWorld.player.speed = 1;
  rwWorld.tick = 406;
  advanceCityEncounters(rwWorld);
  const activeBarrier = rwWorld.cityEncounters.active.find((e) => e.barrier?.id === "metro-roadworks-1")?.barrier;
  assert.ok(activeBarrier && rwWorld.statics.includes(activeBarrier));
  assert.equal(rwWorld.command({ type: "destination", place: rwWorld.district.places.find((p) => p.id === "downtown") }), false);
  assert.equal(rwWorld.player.reason, "no-route");
});

test("7. Cairo Traffic front-bumper hazard trajectories in manual & defensive modes, Avoided counter after maneuver completion, and Smart Escape reverse label guard", () => {
  for (const driverMode of ["manual", "auto"]) {
    const chaosWorld = makeLiveMetro({ seed: "cairo-42", traffic: 24, pedestrians: 12 });
    chaosWorld.command({ type: "street-chaos-start", intensity: "max", driverMode });
    chaosWorld.streetChaos.nextEventTick = Infinity;
    triggerStreetChaosEvent(chaosWorld, "ghorz");
    for (let i = 0; i < 30; i++) chaosWorld.step();

    const trajectories = getStreetChaosHazardTrajectories(chaosWorld, 3);
    assert.ok(trajectories.length >= 1 && trajectories.length <= 3, `expected 1..3 hazard trajectories in ${driverMode}`);
    const first = trajectories[0];
    assert.equal(first.points.length, 10);
    const hazardActor = chaosWorld.actors.find((a) => a.id === first.actorId);
    assert.ok(hazardActor);
    const halfLen = (hazardActor.length ?? 4.2) / 2;
    const expectedBumperX = hazardActor.x + Math.sin(hazardActor.heading) * (halfLen + 0.12);
    const expectedBumperZ = hazardActor.z + Math.cos(hazardActor.heading) * (halfLen + 0.12);
    assert.ok(Math.hypot(first.points[0].x - expectedBumperX, first.points[0].z - expectedBumperZ) < 1e-9);
    let len = 0;
    for (let i = 1; i < first.points.length; i++) {
      len += Math.hypot(first.points[i].x - first.points[i - 1].x, first.points[i].z - first.points[i - 1].z);
    }
    assert.ok(len >= 3.0, `expected hazard path >= 3.0m, got ${len}`);
  }

  // Avoided counter increments when a chaos vehicle passes within < 2.4m of ego and clears > 3.2m (even beyond 14m)
  const avoidWorld = makeLiveMetro({ seed: "cairo-42", traffic: 12, pedestrians: 0 });
  avoidWorld.command({ type: "street-chaos-start", intensity: "rush", driverMode: "manual" });
  avoidWorld.streetChaos.nextEventTick = Infinity;
  const truck = avoidWorld.actors.find((a) => a.id.startsWith("chaos-truck-"));
  assert.ok(truck);
  // Place truck 2.0 m laterally beside ego (< 2.4 m near-miss threshold, > 1.4 m old threshold), then clear past 15 m
  Object.assign(truck, {
    x: avoidWorld.player.x,
    z: avoidWorld.player.z - (avoidWorld.player.width + truck.width) / 2 - 2.0,
    heading: avoidWorld.player.heading,
    speed: 6,
  });
  avoidWorld.step();
  assert.equal(avoidWorld.streetChaos.nearMiss.has(truck.id), true);
  Object.assign(truck, { x: avoidWorld.player.x + 20, speed: 6 });
  avoidWorld.step();
  assert.ok(streetChaosSnapshot(avoidWorld).metrics.nearMissesAvoided >= 1);

  // pako-smart-escape never preserves "PREDICTIVE_REVERSE_ESCAPE" on a forward (gear === 1) action
  const chaseWorld = makeLiveMetro({ seed: "cairo-42" });
  chaseWorld.command({
    type: "street-pursuit-start",
    level: 2,
    variant: "gta",
    config: {
      ruleset: "dispatch-v1",
      chasePresence: "city-chase-v1",
      tacticalPursuit: TACTICAL_PURSUIT_MODE,
      maxActivePatrols: 1,
      enableRoadblocks: false,
    },
  });
  chaseWorld.player.speed = 8;
  const decision = planSmartEscapeAction(chaseWorld, { steer: 0, throttle: 0.9, brake: 0, gear: 1 });
  if (decision.action.gear !== -1) {
    assert.notEqual(decision.reason, "PREDICTIVE_REVERSE_ESCAPE");
  }
});
