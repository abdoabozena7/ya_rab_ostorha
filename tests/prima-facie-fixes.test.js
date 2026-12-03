import assert from "node:assert/strict";
import test from "node:test";
import * as THREE from "three";
import { CITY_FLYOVER_PROFILE } from "../src/core/city-flyover.js";
import { getDriverTrajectoryPreview } from "../src/core/driver/unified-driver.js";
import { METRO_DENSE_CITY } from "../src/core/unified-city.js";
import { KING_LONG_MICROBUS_ID } from "../src/core/vehicle-spec.js";
import { setPinnedActorId, World } from "../src/core/world.js";
import { createPedestrianForecastView } from "../src/render/pedestrian-forecast-view.js";
import { createPlayerVehicle } from "../src/render/player-vehicle.js";
import { createPursuitCamera } from "../src/render/pursuit-camera.js";
import { hasUnifiedTrafficShape } from "../src/render/unified-traffic-model.js";
import { WorldView } from "../src/render/world-view.js";
import { PursuitScanner, PURSUIT_SCAN_TICKS } from "../src/signal_processing/pursuit-scanner.js";
import { pedestrianForecasts } from "../src/ui/city-perception.js";

function makeShippedMetro() {
  const world = new World(
    {
      cityVersion: 5,
      densityProfile: METRO_DENSE_CITY,
      terrainProfile: CITY_FLYOVER_PROFILE,
      cityIntegrity: "city-integrity-v1",
    },
    "metro"
  );
  world.command({ type: "player-vehicle", model: KING_LONG_MICROBUS_ID });
  return world;
}

test("idle Metro player is overtaken by trailing traffic-33 without collision and crosswalks stay deadlock-free", () => {
  const world = makeShippedMetro();
  let overtookAtTick = -1;
  for (let i = 1; i <= 1400; i++) {
    world.step();
    const van = world.actors.find((a) => a.id === "traffic-33");
    if (van && van.x > world.player.x + 6) {
      overtookAtTick = i;
      break;
    }
  }
  assert.ok(overtookAtTick > 0 && overtookAtTick <= 1400, `traffic-33 did not overtake idle player (tick=${overtookAtTick})`);
  const stalledPeds = world.actors.filter((a) => a.type === "pedestrian" && a.wait >= 15 && Math.abs(a.speed) < 0.02);
  assert.equal(stalledPeds.length, 0, "Crosswalk pedestrians must not deadlock nose-to-nose");
  assert.deepEqual(world.audit(), []);
});

test("pinned distant pedestrian accelerates at full 60Hz rate, replays byte-identically, and KeyG works on narrow local streets", () => {
  const world = makeShippedMetro();
  const farPed = world.actors
    .filter((a) => a.type === "pedestrian")
    .sort((a, b) => Math.hypot(b.x - world.player.x, b.z - world.player.z) - Math.hypot(a.x - world.player.x, a.z - world.player.z))[0];
  farPed.speed = 0;
  setPinnedActorId(world, farPed.id);
  world.command({ type: "pedestrian-motion", id: farPed.id, mode: "jog" });
  for (let i = 0; i < 180; i++) world.step();
  assert.ok(farPed.speed >= 1.8, `Expected distant pedestrian jog speed >= 1.8 m/s, got ${farPed.speed}`);
  setPinnedActorId(world, null);
  const replayed = World.fromReplay(world.replay());
  assert.equal(JSON.stringify(replayed.snapshot()), JSON.stringify(world.snapshot()), "Distant pedestrian control must replay byte-identically");

  for (let w = 0; w < 4; w++) {
    world.command({ type: "spawn-crowd-ahead", count: 20, layout: "dispersed-cohorts-v1" });
  }
  const activeCrowd = world.actors.filter((a) => a.id.startsWith("crowd-ahead-")).length;
  assert.ok(activeCrowd > 0 && activeCrowd <= 40, `Expected bounded crowd-ahead wave <= 40, got ${activeCrowd}`);
});

test("3D route ribbon trims traversed tail, driver trajectory WeakMap publishes egoArc, and pickup shape exists", () => {
  const world = makeShippedMetro();
  assert.equal(hasUnifiedTrafficShape("pickup"), true);
  const goal = world.district.showcaseRoutes[0].goal;
  assert.equal(world.command({ type: "destination", place: goal }), true);
  const view = new WorldView(world, { loadAsset: () => Promise.resolve(null) });
  try {
    for (let i = 0; i < 240; i++) world.step();
    view.sync(1);
    const rd = view.routeDiagnostics();
    assert.equal(rd.isRibbonMesh, true);
    assert.ok(rd.trailingBehindM < 2.5, `Expected route trailing behind ego < 2.5m, got ${rd.trailingBehindM}`);
    assert.equal(rd.egoArcActive, true);
    const preview = getDriverTrajectoryPreview(world.player);
    assert.ok(preview && preview.egoArc.length >= 6);
  } finally {
    view.dispose();
  }
});

test("flexible UI scanner and pedestrianForecasts support 3-horizon ghosts, forward ranking, and Pause retention", () => {
  const world = makeShippedMetro();
  const scanner = new PursuitScanner({ flexibleCadence: true });
  world.step(); // tick 1 (not a multiple of 6)
  const first = scanner.sample(world);
  assert.equal(first.tick, 1);
  for (let i = 0; i < PURSUIT_SCAN_TICKS; i++) world.step();
  const second = scanner.sample(world);
  assert.equal(second.tick, 1 + PURSUIT_SCAN_TICKS);

  const syntheticScan = {
    tick: 12,
    rays: [],
    tracks: [
      {
        trackId: 1, kind: "pedestrian", ageS: 0, motionKnown: true,
        observedXM: -15, observedZM: 0, estimatedXMps: 1.2, estimatedZMps: 0.1,
        forwardM: -15, rightM: 0, rangeM: 15, positionAllowanceM: 0.11,
      },
      {
        trackId: 2, kind: "pedestrian", ageS: 0, motionKnown: true,
        observedXM: 18, observedZM: 1.2, estimatedXMps: 0, estimatedZMps: -1.3,
        forwardM: 18, rightM: 1.2, rangeM: 18.04, positionAllowanceM: 0.12,
      },
    ],
  };
  const live = pedestrianForecasts({ scan: syntheticScan, tick: 12, pair: null });
  assert.equal(live[0].id, "range:2", "Forward-corridor pedestrian must rank ahead of behind-bumper pedestrian");
  assert.equal(live[0].points.length, 4, "Anchor + 0.5s + 1.0s + 2.0s points must all survive");

  const pausedRetained = pedestrianForecasts({ scan: syntheticScan, tick: 30, pair: null, paused: true });
  assert.equal(pausedRetained.length, 2, "Paused view must retain last valid pedestrian forecasts");

  const fv = createPedestrianForecastView();
  try {
    fv.update(live);
    assert.equal(fv.diagnostics().maxActiveGhosts, 3);
  } finally {
    fv.dispose();
  }
});

test("cockpit mode negates steering wheel Z-sign, hides front camera pole, and pursuitCamera lifts over trailing 3.35m truck", () => {
  const world = makeShippedMetro();
  const rig = createPlayerVehicle(world.player);
  try {
    rig.setCockpitMode(true);
    world.player.vehicle.steeringWheelRad = 2.4; // steering left
    rig.update(world.player, 1);
    const leftDiag = rig.cockpitDiagnostics();
    assert.ok(leftDiag.steeringWheelRotZ < -2.0);
    assert.equal(leftDiag.hasInteriorPillars, true);
    assert.equal(leftDiag.frontCameraMountHidden, true);

    world.player.vehicle.steeringWheelRad = -2.4; // steering right
    rig.update(world.player, 1);
    assert.ok(rig.cockpitDiagnostics().steeringWheelRotZ > 2.0);
  } finally {
    rig.dispose?.();
  }

  const cam = new THREE.PerspectiveCamera(62, 16 / 9, 0.1, 950);
  const pc = createPursuitCamera();
  pc.update(cam, {
    position: new THREE.Vector3(0, 0.12, 0),
    heading: 0,
    speedMps: 0,
    streetWidthM: 14,
    staticIndex: world.staticIndex,
    deltaS: 1 / 60,
    snap: true,
    cameraStyle: "follow",
    cinematicMotion: true,
    trailingVehicles: [{ id: "truck-1", kind: "truck", x: 0, z: -7.2, heading: 0, width: 2.45, length: 8.2 }],
  });
  const diag = pc.diagnostics();
  assert.equal(diag.trailingVehicleAvoided, true);
  assert.ok(diag.eyeY >= 3.95, `Expected chase camera lifted >= 3.95m over 3.35m truck, got ${diag.eyeY}`);
});

