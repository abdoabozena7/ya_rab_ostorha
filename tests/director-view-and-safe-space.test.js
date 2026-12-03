import assert from "node:assert/strict";
import test from "node:test";
import * as THREE from "three";

import { CITY_FLYOVER_PROFILE } from "../src/core/city-flyover.js";
import { STEP } from "../src/core/config.js";
import { DirectorTimeline } from "../src/core/director-timeline.js";
import {
  CAIRO_SAFE_SPACE_STRATEGY,
  CITY_CRUISE_STRATEGY,
  CITY_SAFE_SPACE_STRATEGY,
  strategyForCairoDefensive,
  strategyForCityCruise,
} from "../src/core/driver/strategies.js";
import { overlaps } from "../src/core/geometry.js";
import {
  SAFE_SPACE_PROFILE,
  measurePlayerClearance,
  surfaceGapM,
} from "../src/core/safe-space.js";
import { SpatialIndex } from "../src/core/spatial-index.js";
import { AGGRESSIVE_CHASE_PRESENCE } from "../src/core/pako-aggressive-police.js";
import { METRO_CITY_CURBS } from "../src/core/pako-curb.js";
import { PATROL_LATERAL_YIELD } from "../src/core/pako-patrol-yield.js";
import { CITY_SUSTAINED_PACK, TACTICAL_PURSUIT_MODE } from "../src/core/pako-tactical-police.js";
import { OBSERVED_CORRIDOR_RETREAT } from "../src/core/pursuit-controls.js";
import { DISPATCH_DAMAGE_FEEDBACK, PATROL_TRAFFIC_PREVIEW, resolveGtaChaseConfig } from "../src/core/pursuit-gta.js";
import { METRO_CRAZY_FLEET } from "../src/core/metro-crazy.js";
import { METRO_DENSE_CITY } from "../src/core/unified-city.js";
import { KING_LONG_MICROBUS_ID, LIVE_MANUAL_DRIVE_PROFILE } from "../src/core/vehicle-spec.js";
import { World } from "../src/core/world.js";
import { createDirectorCameras } from "../src/render/director-cameras.js";

function createMetroWorld(extra = {}) {
  return new World(
    {
      cityVersion: 5,
      traffic: 0,
      pedestrians: 0,
      chaos: 0,
      terrainProfile: "flat",
      cityIntegrity: "city-integrity-v1",
      manualDriveProfile: LIVE_MANUAL_DRIVE_PROFILE,
      seed: "director-safe-space-seed",
      ...extra,
    },
    "metro",
  );
}

test("SAFE_SPACE_PROFILE strategies widen pedestrian and vehicle clearances while keeping unprofiled defaults intact", () => {
  const legacyWorld = createMetroWorld();
  const safeWorld = createMetroWorld({ safeSpaceProfile: SAFE_SPACE_PROFILE });
  assert.equal(legacyWorld.config.safeSpaceProfile, undefined);
  assert.equal(safeWorld.config.safeSpaceProfile, SAFE_SPACE_PROFILE);

  assert.equal(strategyForCityCruise(legacyWorld), CITY_CRUISE_STRATEGY);
  assert.equal(strategyForCityCruise(safeWorld), CITY_SAFE_SPACE_STRATEGY);
  assert.equal(strategyForCairoDefensive(safeWorld), CAIRO_SAFE_SPACE_STRATEGY);

  assert.ok(CITY_SAFE_SPACE_STRATEGY.gaps.pedestrian.hard >= 1.5);
  assert.ok(CITY_SAFE_SPACE_STRATEGY.gaps.pedestrian.soft1 >= 2.1);
  assert.ok(CITY_SAFE_SPACE_STRATEGY.gaps.vehicle.hard >= 0.6);
  assert.ok(CITY_SAFE_SPACE_STRATEGY.gaps.vehicle.soft1 >= 1.15);
  assert.ok(
    CITY_SAFE_SPACE_STRATEGY.gaps.vehicle.hard > CITY_CRUISE_STRATEGY.gaps.vehicle.hard * 1.8,
    "safe-space hard vehicle gap must be substantially larger than legacy 0.30 m",
  );
  assert.ok(
    CITY_SAFE_SPACE_STRATEGY.gaps.pedestrian.hard > CITY_CRUISE_STRATEGY.gaps.pedestrian.hard + 0.3,
    "safe-space hard pedestrian gap must exceed legacy 1.15 m",
  );
});

test("surfaceGapM and measurePlayerClearance accurately report nearest person and car surface clearances", () => {
  const world = createMetroWorld({ safeSpaceProfile: SAFE_SPACE_PROFILE, pedestrians: 1 });
  const ego = world.player;
  ego.x = 0;
  ego.z = 0;
  ego.heading = 0; // facing +Z

  const ped = world.actors.find((a) => a.type === "pedestrian");
  ped.x = 0;
  ped.z = ego.length / 2 + ped.radius + 3.25;

  const leadCar = world.makeVehicle("lead-sedan", "sedan", {
    x: 0,
    z: ego.length / 2 + 2.1 + 4.4,
    heading: 0,
  });
  leadCar.speed = 0;
  leadCar.path = [];
  world.actors.push(leadCar);
  world.actorIndex = new SpatialIndex(world.actors);

  const pedGap = surfaceGapM(ego, ped);
  const carGap = surfaceGapM(ego, leadCar);
  assert.ok(Math.abs(pedGap - 3.25) < 0.05, `expected ~3.25 m ped gap, got ${pedGap}`);
  assert.ok(Math.abs(carGap - (4.4 - (leadCar.length / 2 - 2.1))) < 0.1);

  const clearance = measurePlayerClearance(world);
  assert.equal(clearance.nearestPedestrianId, ped.id);
  assert.equal(clearance.nearestVehicleId, leadCar.id);
  assert.ok(Math.abs(clearance.nearestPedestrianM - pedGap) < 1e-6);
  assert.ok(Math.abs(clearance.nearestVehicleM - carGap) < 1e-6);
  assert.equal(clearance.nearestPedestrianBearing, "ahead");
  assert.equal(clearance.nearestVehicleBearing, "ahead");
  assert.equal(clearance.status, "safe");
});

test("safe-space profile leaves >= 2.2 m stopping cushion behind a blocked vehicle and ahead of a pedestrian in manual AEB and auto", () => {
  // 1. Manual Pedestrian AEB comparison: legacy vs safe-space-v1
  function runManualTowardPedestrian(useSafeSpace) {
    const world = createMetroWorld({
      pedestrians: 1,
      ...(useSafeSpace ? { safeSpaceProfile: SAFE_SPACE_PROFILE } : {}),
    });
    const ego = world.player;
    const ped = world.actors.find((a) => a.type === "pedestrian");
    const s = Math.sin(ego.heading);
    const c = Math.cos(ego.heading);
    ped.x = ego.x + s * 22;
    ped.z = ego.z + c * 22;
    ped.speed = 0;
    ped.motionMode = "stop";
    ped.target = { x: ped.x, z: ped.z };
    world.actorIndex = new SpatialIndex(world.actors);

    world.command({ type: "drive", targetSpeed: 8.5, steer: 0 });
    for (let i = 0; i < 420; i++) {
      world.step();
      ped.speed = 0;
    }
    return {
      gapM: surfaceGapM(ego, ped),
      speed: ego.speed,
      overlap: overlaps(ego, ped),
      reason: ego.reason,
    };
  }

  const legacyPedStop = runManualTowardPedestrian(false);
  const safePedStop = runManualTowardPedestrian(true);
  assert.equal(safePedStop.overlap, false);
  assert.ok(safePedStop.speed < 0.08, `ego should come to rest, got ${safePedStop.speed}`);
  assert.ok(
    safePedStop.gapM >= 2.1,
    `safe-space pedestrian AEB stop gap (${safePedStop.gapM.toFixed(2)} m) must be >= 2.1 m`,
  );
  assert.ok(
    safePedStop.gapM > legacyPedStop.gapM + 1.2,
    `safe-space stop gap (${safePedStop.gapM.toFixed(2)} m) must exceed legacy (${legacyPedStop.gapM.toFixed(2)} m) by > 1.2 m`,
  );

  // 2. Longitudinal vehicle standoff when lateral dodge is disabled (e.g. single-lane / boxed queue)
  function runBoxedVehicleFollow(useSafeSpace) {
    const world = createMetroWorld({
      unifiedDriver: false,
      ...(useSafeSpace ? { safeSpaceProfile: SAFE_SPACE_PROFILE } : {}),
    });
    const ego = world.player;
    assert.equal(world.command({ type: "destination", place: world.district.showcaseRoutes[0].goal }), true);
    const aheadX = ego.x + 36;
    const laneZ = ego.path.find((p) => p.x > aheadX).z;
    const stoppedCar = world.makeVehicle("queued-car", "sedan", {
      x: aheadX,
      z: laneZ,
      heading: ego.heading,
    });
    stoppedCar.speed = 0;
    stoppedCar.maxSpeed = 0;
    stoppedCar.path = [];
    world.actors.push(stoppedCar);
    world.actorIndex = new SpatialIndex(world.actors);

    for (let i = 0; i < 600; i++) {
      world.step();
      stoppedCar.speed = 0;
    }
    return {
      gapM: surfaceGapM(ego, stoppedCar),
      speed: ego.speed,
      overlap: overlaps(ego, stoppedCar),
    };
  }

  const legacyCarStop = runBoxedVehicleFollow(false);
  const safeCarStop = runBoxedVehicleFollow(true);
  assert.equal(safeCarStop.overlap, false);
  assert.ok(safeCarStop.speed < 0.08);
  assert.ok(
    safeCarStop.gapM >= 2.2,
    `safe-space queued car standoff (${safeCarStop.gapM.toFixed(2)} m) must be >= 2.2 m`,
  );
  assert.ok(
    safeCarStop.gapM > legacyCarStop.gapM + 1.2,
    `safe-space car standoff (${safeCarStop.gapM.toFixed(2)} m) must exceed legacy (${legacyCarStop.gapM.toFixed(2)} m) by > 1.2 m`,
  );
});

test("safe-space profile completes a dense Metro City destination trip with wider clearances and zero impacts", () => {
  const world = new World(
    {
      cityVersion: 5,
      densityProfile: METRO_DENSE_CITY,
      terrainProfile: CITY_FLYOVER_PROFILE,
      cityIntegrity: "city-integrity-v1",
      manualDriveProfile: LIVE_MANUAL_DRIVE_PROFILE,
      safeSpaceProfile: SAFE_SPACE_PROFILE,
      traffic: 24,
      pedestrians: 36,
      chaos: 0,
      seed: "king-long-vehicle-verification",
    },
    "metro",
  );
  assert.equal(world.command({ type: "destination", place: world.district.showcaseRoutes[0].goal }), true);
  for (let i = 0; i < 6500 && !world.metrics.completedTrips; i++) {
    world.step();
  }
  assert.equal(world.metrics.completedTrips, 1, `expected completed trip, stopped at ${world.player.reason}`);
  assert.equal(world.player.vehicle.damage.impactCount, 0);
  assert.deepEqual(world.audit(), []);

  const replayed = World.fromReplay(JSON.parse(JSON.stringify(world.replay())));
  assert.equal(replayed.config.safeSpaceProfile, SAFE_SPACE_PROFILE);
  assert.deepEqual(replayed.snapshot(), world.snapshot());
});

test("DirectorTimeline records frames, reverses smoothly at variable speeds, interpolates sub-ticks, and restores exact live state", () => {
  const world = createMetroWorld({
    safeSpaceProfile: SAFE_SPACE_PROFILE,
    traffic: 4,
    pedestrians: 6,
  });
  assert.equal(world.command({ type: "destination", place: world.district.showcaseRoutes[0].goal }), true);
  const timeline = new DirectorTimeline({ maxFrames: 600 });
  timeline.record(world);

  const posesByTick = new Map();
  posesByTick.set(world.tick, { x: world.player.x, z: world.player.z, heading: world.player.heading });

  for (let i = 0; i < 180; i++) {
    world.step();
    timeline.record(world);
    posesByTick.set(world.tick, { x: world.player.x, z: world.player.z, heading: world.player.heading });
  }

  const liveSnapshotBeforeReview = world.snapshot();
  assert.equal(timeline.frameCount, 181);
  assert.equal(timeline.mode, "live");

  // Engage reverse playback at -1x for 1.0 second (60 ticks backward -> tick 120)
  timeline.reverse(-1);
  assert.equal(timeline.mode, "review");
  assert.equal(timeline.speed, -1);

  for (let i = 0; i < 60; i++) {
    timeline.advance(world, STEP);
  }
  const diagAt120 = timeline.diagnostics();
  assert.equal(Math.round(diagAt120.tick), 120);
  const expected120 = posesByTick.get(120);
  assert.ok(Math.hypot(world.player.x - expected120.x, world.player.z - expected120.z) < 0.02);

  // Slow-motion reverse at -0.25x for 20 render frames (should rewind ~5 ticks to tick 115, with smooth sub-tick interpolation)
  timeline.setSpeed(-0.25);
  for (let i = 0; i < 20; i++) {
    timeline.advance(world, STEP);
  }
  const diagAt115 = timeline.diagnostics();
  assert.ok(Math.abs(diagAt115.tick - 115) < 0.25, `expected ~115 tick, got ${diagAt115.tick}`);

  // Sub-tick midpoint check at tick 100.5
  timeline.scrubToTick(100.5);
  timeline.applyToWorld(world);
  const p100 = posesByTick.get(100);
  const p101 = posesByTick.get(101);
  const midX = (p100.x + p101.x) * 0.5;
  assert.ok(Math.abs(world.player.x - midX) < 0.02, "sub-tick scrub interpolates player X smoothly");

  // Frame-by-frame step backward and forward
  timeline.scrubToTick(90);
  timeline.stepFrames(-1);
  assert.equal(timeline.diagnostics().tick, 89);
  timeline.stepFrames(2);
  assert.equal(timeline.diagnostics().tick, 91);

  // Return to LIVE restores exact simulation state without any drift or audit error
  timeline.goLive(world);
  assert.equal(timeline.mode, "live");
  assert.deepEqual(world.snapshot(), liveSnapshotBeforeReview);
  assert.deepEqual(world.audit(), []);
});

test("createDirectorCameras provides full 360-degree mouse-drag orbit, zoom scaling, and 6 distinct simultaneous camera matrices", () => {
  const world = createMetroWorld({ safeSpaceProfile: SAFE_SPACE_PROFILE });
  const rig = createDirectorCameras();
  const playerObj = new THREE.Group();
  playerObj.position.set(world.player.x, 0.12, world.player.z);
  playerObj.rotation.y = world.player.heading;
  playerObj.updateMatrixWorld(true);

  const mainCam = new THREE.PerspectiveCamera(62, 16 / 9, 0.1, 950);
  assert.equal(rig.orbit.userActive, false);

  // Orbit a full 360 degrees in two drags and verify continuous azimuth rotation + ground safety
  rig.dragOrbit(Math.PI, 0.22);
  assert.equal(rig.orbit.userActive, true);
  rig.updateMainOrbitCamera(mainCam, playerObj, world);
  const posHalfTurn = mainCam.position.clone();
  assert.ok(posHalfTurn.y > 0.4, "360 orbit camera stays above road elevation");

  rig.dragOrbit(Math.PI, -0.1);
  rig.updateMainOrbitCamera(mainCam, playerObj, world);
  assert.ok(
    Math.abs(rig.orbit.totalAzimuthRad - Math.PI * 2) < 1e-6,
    "drag accumulates a full 360-degree (2π rad) orbit",
  );

  const distBeforeZoom = mainCam.position.distanceTo(playerObj.position);
  rig.wheelZoom(-240); // zoom in
  rig.updateMainOrbitCamera(mainCam, playerObj, world);
  const distAfterZoom = mainCam.position.distanceTo(playerObj.position);
  assert.ok(distAfterZoom < distBeforeZoom - 0.5, "wheel zoom moves 360 camera closer to car");

  // Configure 6 simultaneous viewport tiles and verify distinct camera poses + zooms
  const tileRects = rig.cameraIds.map((id, idx) => ({
    id,
    left: (idx % 3) * 400,
    top: Math.floor(idx / 3) * 300,
    width: 400,
    height: 300,
  }));
  assert.equal(tileRects.length, 6);
  const prepared = rig.prepareCameras(playerObj, world, null, tileRects, 1200, 600);
  assert.equal(prepared.length, 6);

  const fovs = new Set(prepared.map((entry) => Math.round(entry.camera.fov)));
  assert.ok(fovs.size >= 4, `expected multiple distinct optical zoom FOVs across 6 cameras, got ${[...fovs]}`);

  for (let i = 0; i < prepared.length; i++) {
    for (let j = i + 1; j < prepared.length; j++) {
      const a = prepared[i].viewProjection;
      const b = prepared[j].viewProjection;
      const diff = a.reduce((sum, val, k) => sum + Math.abs(val - b[k]), 0);
      assert.ok(diff > 0.25, `cameras ${prepared[i].id} and ${prepared[j].id} must have distinct view-projections`);
    }
  }

  // Master zoom scales all zoomable cameras simultaneously
  const baseTeleFov = prepared.find((c) => c.id === "bumper-tele-zoom").camera.fov;
  rig.setMasterZoom(2.0);
  const zoomed = rig.prepareCameras(playerObj, world, null, tileRects, 1200, 600);
  const zoomedTeleFov = zoomed.find((c) => c.id === "bumper-tele-zoom").camera.fov;
  assert.ok(zoomedTeleFov < baseTeleFov - 2, `master zoom 2x tightens telephoto FOV (${zoomedTeleFov} < ${baseTeleFov})`);

  rig.resetOrbit();
  assert.equal(rig.orbit.userActive, false);
});

test("GTA Chase config accepts chaseWeavingProfile='asphalt-weave-v1' for 5-star City Chase & Crazy Mode, replays cleanly, and rejects invalid config fields", () => {
  const validConfig = resolveGtaChaseConfig(
    {
      ruleset: "dispatch-v1",
      damageFeedback: DISPATCH_DAMAGE_FEEDBACK,
      wantedLevelMax: 5,
      maxActivePatrols: 14,
      curbSupport: METRO_CITY_CURBS,
      chasePresence: AGGRESSIVE_CHASE_PRESENCE,
      tacticalPursuit: TACTICAL_PURSUIT_MODE,
      policeFairness: "city-fair-v1",
      chaseWeavingProfile: "asphalt-weave-v1",
      cityPackPressure: CITY_SUSTAINED_PACK,
      routeMemory: OBSERVED_CORRIDOR_RETREAT,
      patrolTrafficPreview: PATROL_TRAFFIC_PREVIEW,
      patrolChainYield: PATROL_LATERAL_YIELD,
    },
    5,
  );
  assert.equal(validConfig.chaseWeavingProfile, "asphalt-weave-v1");

  // Negative checks: invalid value, legacy ruleset, or unknown GTA chase config field must still throw TypeError
  assert.throws(
    () => resolveGtaChaseConfig({ ruleset: "dispatch-v1", chaseWeavingProfile: "bad-weave" }, 3),
    /chaseWeavingProfile/,
  );
  assert.throws(
    () => resolveGtaChaseConfig({ ruleset: "legacy", chaseWeavingProfile: "asphalt-weave-v1" }, 3),
    /chaseWeavingProfile/,
  );
  assert.throws(
    () => resolveGtaChaseConfig({ ruleset: "dispatch-v1", bogusChaseField: true }, 3),
    /Unknown GTA chase config field: bogusChaseField/,
  );

  // Full Grand Metro City v5 5-star Chase + Crazy Mode start & replay round-trip
  const world = new World(
    {
      cityVersion: 5,
      densityProfile: METRO_DENSE_CITY,
      terrainProfile: CITY_FLYOVER_PROFILE,
      cityIntegrity: "city-integrity-v1",
      manualDriveProfile: LIVE_MANUAL_DRIVE_PROFILE,
      safeSpaceProfile: SAFE_SPACE_PROFILE,
      traffic: 16,
      pedestrians: 20,
      seed: "cairo-42",
    },
    "metro",
  );
  assert.deepEqual(world.command({ type: "player-vehicle", model: KING_LONG_MICROBUS_ID }), { ok: true, changed: true });

  world.command({
    type: "street-pursuit-start",
    level: 5,
    variant: "gta",
    config: {
      ruleset: "dispatch-v1",
      damageFeedback: DISPATCH_DAMAGE_FEEDBACK,
      wantedLevelMax: 5,
      maxActivePatrols: 14,
      curbSupport: METRO_CITY_CURBS,
      chasePresence: AGGRESSIVE_CHASE_PRESENCE,
      tacticalPursuit: TACTICAL_PURSUIT_MODE,
      policeFairness: "city-fair-v1",
      chaseWeavingProfile: "asphalt-weave-v1",
      cityPackPressure: CITY_SUSTAINED_PACK,
      routeMemory: OBSERVED_CORRIDOR_RETREAT,
      patrolTrafficPreview: PATROL_TRAFFIC_PREVIEW,
      patrolChainYield: PATROL_LATERAL_YIELD,
    },
  });
  assert.equal(world.pursuit.phase, "running");
  assert.equal(world.pursuit.gta.config.chaseWeavingProfile, "asphalt-weave-v1");
  assert.ok(world.pursuit.patrols.size > 0, "expected active patrols deployed for 5-star Chase");
  for (let i = 0; i < 30; i++) world.step();
  world.command({ type: "street-pursuit-stop" });

  // Also start Crazy Mode with chaseWeavingProfile
  world.command({
    type: "street-pursuit-start",
    level: 5,
    variant: "gta",
    config: {
      ruleset: "dispatch-v1",
      damageFeedback: DISPATCH_DAMAGE_FEEDBACK,
      wantedLevelMax: 5,
      maxActivePatrols: 6,
      curbSupport: METRO_CITY_CURBS,
      chasePresence: AGGRESSIVE_CHASE_PRESENCE,
      tacticalPursuit: TACTICAL_PURSUIT_MODE,
      policeFairness: "city-fair-v1",
      chaseWeavingProfile: "asphalt-weave-v1",
      cityPackPressure: CITY_SUSTAINED_PACK,
      crazyMode: METRO_CRAZY_FLEET,
      routeMemory: OBSERVED_CORRIDOR_RETREAT,
      patrolTrafficPreview: PATROL_TRAFFIC_PREVIEW,
      patrolChainYield: PATROL_LATERAL_YIELD,
    },
  });
  assert.equal(world.pursuit.phase, "running");
  assert.ok(Boolean(world.pursuit.crazy), "Crazy Mode active");
  for (let i = 0; i < 24; i++) world.step();

  const replayed = World.fromReplay(JSON.parse(JSON.stringify(world.replay())));
  assert.equal(replayed.pursuit?.gta?.config?.chaseWeavingProfile, "asphalt-weave-v1");
  assert.deepEqual(replayed.snapshot(), world.snapshot());
});
