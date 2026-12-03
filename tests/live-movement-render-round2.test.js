import assert from "node:assert/strict";
import test from "node:test";
import * as THREE from "three";
import { CITY_FLYOVER_PROFILE } from "../src/core/city-flyover.js";
import { beginStreetChaos, triggerStreetChaosEvent } from "../src/core/street-chaos.js";
import { METRO_DENSE_CITY } from "../src/core/unified-city.js";
import { KING_LONG_MICROBUS_ID } from "../src/core/vehicle-spec.js";
import { createVehicleState } from "../src/core/vehicle-state.js";
import { World } from "../src/core/world.js";
import { createCrashEffects } from "../src/render/crash-effects.js";
import { createEgyptStreetLayer } from "../src/render/egypt-streets.js";
import { ROAD_TOP_OFFSET_M, buildElevatedRoadMeshes } from "../src/render/elevated-roads.js";
import { createKingLongModel } from "../src/render/king-long-model.js";
import { createPlayerVehicle } from "../src/render/player-vehicle.js";
import { createPursuitCamera } from "../src/render/pursuit-camera.js";
import { WorldView } from "../src/render/world-view.js";

function makeMetroWorld() {
  return new World(
    {
      cityVersion: 5,
      densityProfile: METRO_DENSE_CITY,
      terrainProfile: CITY_FLYOVER_PROFILE,
      cityIntegrity: "city-integrity-v1",
      traffic: 8,
      pedestrians: 4,
    },
    "metro",
  );
}

test("elevated-roads keeps ramses-diagonal ground sidewalk < 0.45 m beside Ramses Flyover while preserving ~2.9 m bridge deck and <= 260,000 street triangles", (t) => {
  const world = makeMetroWorld();
  const built = buildElevatedRoadMeshes(world);
  t.after(() => built.dispose());

  assert.ok(Number.isFinite(built.diagnostics.totalTriangles));
  assert.ok(
    built.diagnostics.totalTriangles <= 260_000,
    `expected road totalTriangles <= 260,000, got ${built.diagnostics.totalTriangles}`,
  );

  // Check pavement vertices across the ground corridor south of the flyover wall (including (65.9, 228.4))
  const pavePos = built.pavementMesh.geometry.attributes.position;
  let checkedNearDiagonal = 0;
  let maxCorridorY = -Infinity;
  for (let i = 0; i < pavePos.count; i++) {
    const x = pavePos.getX(i);
    const y = pavePos.getY(i);
    const z = pavePos.getZ(i);
    if (x >= 60 && x <= 82 && z >= 224 && z <= 231.2) {
      checkedNearDiagonal++;
      if (y > maxCorridorY) maxCorridorY = y;
    }
  }
  assert.ok(checkedNearDiagonal >= 8, `expected ground sidewalk vertices near (65.9, 228.4), got ${checkedNearDiagonal}`);
  assert.ok(
    maxCorridorY < 0.45,
    `expected ramses-diagonal ground sidewalk beside flyover < 0.45 m, got ${maxCorridorY.toFixed(4)} m`,
  );

  // Downward raycast squarely onto ramses-diagonal's northwest ground sidewalk beside the flyover
  const diagRoad = world.roads.find((r) => r.id === "ramses-diagonal");
  assert.ok(diagRoad, "expected ramses-diagonal road");
  const sampleVerts = [];
  for (let i = 0; i < pavePos.count; i++) {
    const x = pavePos.getX(i), y = pavePos.getY(i), z = pavePos.getZ(i);
    if (z <= 231.2 && Math.hypot(x - 65.9, z - 228.4) < 3.5 && y > 0.04) {
      sampleVerts.push({ x, y, z });
    }
  }
  assert.ok(sampleVerts.length > 0, "expected sidewalk vertices within 3.5 m of (65.9, 228.4)");
  for (const sv of sampleVerts) {
    assert.ok(sv.y < 0.45, `expected sidewalk vertex near (65.9, 228.4) < 0.45 m, got ${sv.y}`);
  }

  // Clot Bey Avenue flyover deck crest must still rise to ~2.9 m
  const flyoverRoad = world.terrain.flyover.road;
  const crestRay = new THREE.Raycaster(
    new THREE.Vector3(60.5, 8, flyoverRoad.fixed + 2.6),
    new THREE.Vector3(0, -1, 0),
  );
  const [crestHit] = crestRay.intersectObject(built.roadMesh);
  assert.ok(crestHit, "expected flyover deck asphalt hit");
  assert.ok(
    crestHit.point.y > 2.95 &&
      Math.abs(crestHit.point.y - (world.terrainElevationAt(60.5, flyoverRoad.fixed + 2.6) + ROAD_TOP_OFFSET_M)) < 0.03,
    `expected ~3.015 m Clot Bey bridge crest, got ${crestHit.point.y.toFixed(4)} m`,
  );

  // Also verify WorldView streetSurfaces.group + createEgyptStreetLayer resident triangle budget <= 260,000
  const layer = createEgyptStreetLayer(world, { streamDetails: true });
  t.after(() => layer.dispose());
  layer.updateResidency([{ x: 65.9, z: 228.4 }]);
  assert.ok(layer.diagnostics.triangles <= 260_000);

  const view = new WorldView(world, { loadAsset: () => Promise.resolve(null) });
  t.after(() => view.dispose());
  let viewMaxSidewalkY = 0;
  view.streetSurfaces.group.traverse((obj) => {
    if (!obj.isMesh || !obj.geometry?.attributes?.position) return;
    if (/flyover|bridge|parapet|pier|retaining/i.test(obj.name || "")) return;
    const pos = obj.geometry.attributes.position;
    for (let i = 0; i < pos.count; i++) {
      const x = pos.getX(i), y = pos.getY(i), z = pos.getZ(i);
      if (x >= 60 && x <= 82 && z >= 224 && z <= 231.2 && y > viewMaxSidewalkY) {
        viewMaxSidewalkY = y;
      }
    }
  });
  assert.ok(viewMaxSidewalkY < 0.45, `WorldView streetSurfaces.group max ground sidewalk Y=${viewMaxSidewalkY}`);
  assert.ok((view.streetSurfaces.diagnostics.totalTriangles ?? 0) <= 260_000);
});

test("WorldView projects reverse ego ribbon behind rear bumper in City & Chase, hides when parked, and renders Cairo Traffic manual hazard ribbons", (t) => {
  const world = makeMetroWorld();
  world.command({ type: "mode", mode: "manual" });
  const view = new WorldView(world, { loadAsset: () => Promise.resolve(null) });
  t.after(() => view.dispose());

  // Trajectory overlay mesh aliases
  assert.equal(view.trajectoryOverlays.egoMesh, view._egoArcMesh);
  assert.equal(view.trajectoryOverlays.hazardMesh, view._hazardMeshes[0]);
  assert.equal(view.trajectoryOverlays.hazardMeshes, view._hazardMeshes);

  const p = world.player;
  const egoMesh = view.trajectoryOverlays.egoMesh;

  // 1. Parked in manual mode -> egoMesh hidden (no phantom forward arc)
  p.speed = 0;
  p.signedSpeed = 0;
  p.vehicle.controls.gear = "N";
  view.sync(1);
  assert.equal(egoMesh.visible, false, "parked manual vehicle must not show phantom ego ribbon");

  const forwardDotAt = (mesh, vertPairIdx) => {
    const pos = mesh.geometry.getAttribute("position");
    const i0 = vertPairIdx * 2;
    const midX = (pos.getX(i0) + pos.getX(i0 + 1)) * 0.5 - p.x;
    const midZ = (pos.getZ(i0) + pos.getZ(i0 + 1)) * 0.5 - p.z;
    return midX * Math.sin(p.heading) + midZ * Math.cos(p.heading);
  };

  // 2. Normal City reversing (speed = -3.0 m/s, steer = 0.24)
  p.speed = -3.0;
  p.signedSpeed = undefined;
  p.steer = 0.24;
  p.vehicle.controls.gear = "R";
  view.sync(1);
  assert.equal(egoMesh.visible, true, "ego ribbon must be visible when reversing in Normal City");
  const cityStartDot = forwardDotAt(egoMesh, 0);
  const cityNextDot = forwardDotAt(egoMesh, 1);
  const cityLastIdx = egoMesh.geometry.getAttribute("position").count / 2 - 1;
  const cityTailDot = forwardDotAt(egoMesh, cityLastIdx);
  assert.ok(cityStartDot < -1.8, `expected rear-bumper start dot < -1.8, got ${cityStartDot}`);
  assert.ok(cityNextDot < cityStartDot - 0.25, `expected step 1 behind rear bumper (${cityNextDot} < ${cityStartDot})`);
  assert.ok(cityTailDot < cityStartDot - 3.5, `expected reverse ribbon tail > 3.5 m behind rear bumper, got ${cityTailDot}`);

  // 3. Chase reversing (unsigned speed = +12, signedSpeed = -12, gear = "R")
  world.pursuit = { phase: "running", patrols: new Set(), stepEvents: [] };
  p.speed = 12.0;
  p.signedSpeed = -12.0;
  p.steer = -0.2;
  p.vehicle.controls.gear = "R";
  view.sync(1);
  assert.equal(egoMesh.visible, true, "ego ribbon must be visible when reversing in Chase");
  const chaseStartDot = forwardDotAt(egoMesh, 0);
  const chaseNextDot = forwardDotAt(egoMesh, 1);
  const lastPairIdx = egoMesh.geometry.getAttribute("position").count / 2 - 1;
  const chaseTailDot = forwardDotAt(egoMesh, lastPairIdx);
  assert.ok(chaseNextDot < -0.15 && chaseNextDot < chaseStartDot, `expected Chase reverse arc behind bumper, got ${chaseNextDot}`);
  assert.ok(chaseTailDot < chaseStartDot - 10, `expected -12 m/s Chase reverse arc length > 10 m, got ${chaseStartDot - chaseTailDot}`);
  world.pursuit = null;

  // 4. Cairo Traffic Manual mode hazard ribbons + stationary wreck stub filtering
  p.speed = 0;
  p.signedSpeed = 0;
  p.vehicle.controls.gear = "D";
  beginStreetChaos(world, { intensity: "max", driverMode: "manual" });
  triggerStreetChaosEvent(world, "ghorz");
  for (let i = 0; i < 15; i++) world.step();
  view.sync(1);

  const hazMesh = view.trajectoryOverlays.hazardMesh;
  assert.equal(hazMesh.visible, true, "Cairo Traffic manual mode must render coral-amber hazard ribbons");
  assert.ok((hazMesh.geometry.getAttribute("position")?.count ?? 0) >= 6);

  // Stationary / wrecked vehicles alone must never produce tiny < 2.5 m stubs
  for (const a of world.actors) {
    if (a !== p && a.type === "vehicle") a.speed = 0;
  }
  view.sync(1);
  assert.equal(hazMesh.visible, false, "stationary vehicles must not leave tiny hazard ribbon stubs");
});

test("SUV and Microbus brake lamps, CHMSL, white reverse lamps, rear light pools, and sensor overlay culling behave accurately", (t) => {
  // 1. SUV lighting states
  const suvActor = {
    id: "player",
    type: "vehicle",
    x: 0,
    y: 0,
    z: 0,
    heading: 0,
    length: 4.2,
    width: 1.85,
    speed: 0,
    vehicle: createVehicleState(),
  };
  const suvRig = createPlayerVehicle(null, suvActor);
  t.after(() => suvRig.dispose());

  const suvChmsl = suvRig.root.getObjectByName("suv-chmsl");
  const suvLeftTail = suvRig.root.getObjectByName("suv-rear-lamp--1");
  const suvLeftRev = suvRig.root.getObjectByName("suv-left-reverse-light");
  const suvRightRev = suvRig.root.getObjectByName("suv-right-reverse-light");
  const suvTailPool = suvRig.root.getObjectByName("suv-tail-pool");
  assert.ok(suvChmsl && suvLeftTail && suvLeftRev && suvRightRev && suvTailPool);

  // Coasting / throttle (brake = 0, gear = "D")
  suvActor.vehicle.controls = { throttle: 0.8, brake: 0, gear: "D" };
  suvRig.update(suvActor);
  assert.equal(suvChmsl.visible, false, "SUV CHMSL must be hidden at brake = 0");
  assert.equal(suvChmsl.material.emissiveIntensity, 0);
  assert.ok(Math.abs(suvLeftTail.material.emissiveIntensity - 0.20) < 1e-6);
  assert.equal(suvLeftRev.material.emissiveIntensity, 0);
  assert.equal(suvRightRev.material.emissiveIntensity, 0);
  assert.equal(suvTailPool.visible, true);
  assert.ok(Math.abs(suvTailPool.material.opacity - 0.08) < 1e-6);

  // Braking (brake = 1, gear = "D")
  suvActor.vehicle.controls = { throttle: 0, brake: 1, gear: "D" };
  suvRig.update(suvActor);
  assert.equal(suvChmsl.visible, true, "SUV CHMSL must illuminate when braking");
  assert.ok(Math.abs(suvChmsl.material.emissiveIntensity - 1.40) < 1e-6);
  assert.ok(Math.abs(suvLeftTail.material.emissiveIntensity - 1.35) < 1e-6);
  assert.equal(suvTailPool.visible, true);
  assert.equal(suvTailPool.material.color.getHex(), 0xff2a20);

  // Reversing (brake = 0, gear = "R")
  suvActor.vehicle.controls = { throttle: 0.5, brake: 0, gear: "R" };
  suvActor.signedSpeed = -2.4;
  suvRig.update(suvActor);
  assert.equal(suvChmsl.visible, false);
  assert.equal(suvLeftRev.material.emissive.getHex(), 0xf2f7ff);
  assert.ok(Math.abs(suvLeftRev.material.emissiveIntensity - 1.35) < 1e-6);
  assert.ok(Math.abs(suvRightRev.material.emissiveIntensity - 1.35) < 1e-6);
  assert.equal(suvTailPool.visible, true);
  assert.equal(suvTailPool.material.color.getHex(), 0xf2f7ff);
  suvRig.withSensorOverlayCulling(() => {
    assert.equal(suvRig.root.getObjectByName("suv-road-light-pools").visible, false);
  });
  assert.equal(suvRig.root.getObjectByName("suv-road-light-pools").visible, true);

  // 2. Microbus lighting states
  const busActor = {
    id: "player",
    type: "player",
    x: 0,
    y: 0,
    z: 0,
    heading: 0,
    speed: 0,
    distance: 0,
    vehicleModel: KING_LONG_MICROBUS_ID,
    length: 4.84,
    width: 1.70,
    height: 2.02,
  };
  busActor.vehicle = createVehicleState(busActor);
  const busRig = createPlayerVehicle(null, busActor);
  t.after(() => busRig.dispose());

  const busHighBrake = busRig.root.getObjectByName("king-long-high-brake-lamp");
  const busLeftTail = busRig.root.getObjectByName("king-long-left-vertical-tail-light");
  const busLeftRev = busRig.root.getObjectByName("king-long-left-reverse-light");
  const busRightRev = busRig.root.getObjectByName("king-long-right-reverse-light");

  busActor.vehicle.controls = { throttle: 0.7, brake: 0, gear: "D" };
  busRig.update(busActor);
  assert.equal(busHighBrake.visible, false);
  assert.ok(Math.abs(busLeftTail.material.emissiveIntensity - 0.22) < 1e-6);
  assert.equal(busLeftRev.material.emissiveIntensity, 0);

  busActor.vehicle.controls = { throttle: 0, brake: 1, gear: "D" };
  busRig.update(busActor);
  assert.equal(busHighBrake.visible, true);
  assert.ok(Math.abs(busLeftTail.material.emissiveIntensity - 1.35) < 1e-6);

  busActor.vehicle.controls = { throttle: 0.6, brake: 0, gear: "R" };
  busActor.speed = 3.2;
  busActor.signedSpeed = -3.2;
  busRig.update(busActor);
  assert.equal(busHighBrake.visible, false);
  assert.equal(busLeftRev.material.emissive.getHex(), 0xf2f7ff);
  assert.ok(Math.abs(busLeftRev.material.emissiveIntensity - 1.35) < 1e-6);
  assert.ok(Math.abs(busRightRev.material.emissiveIntensity - 1.35) < 1e-6);
});

test("Microbus exposes pristine-zero crashParts that droop/detach on impact, hide cracks in sensor passes, and spawn pearl-white 0xf5f6f4 debris", (t) => {
  const model = createKingLongModel();
  t.after(() => {
    for (const set of Object.values(model.resources)) for (const r of set) r.dispose();
  });
  for (const key of [
    "mirrorLeft",
    "mirrorRight",
    "frontBumper",
    "rearBumper",
    "grille",
    "headlampLeft",
    "headlampRight",
    "taillampLeft",
    "taillampRight",
    "windshieldCracks",
    "hatchCracks",
  ]) {
    assert.ok(model.crashParts?.[key], `expected King Long crashParts.${key}`);
  }
  assert.equal(model.crashParts.windshieldCracks.line.visible, false);
  assert.equal(model.crashParts.hatchCracks.line.visible, false);

  const busActor = {
    id: "player",
    type: "player",
    x: 0,
    y: 0,
    z: 0,
    heading: 0,
    speed: 0,
    distance: 0,
    vehicleModel: KING_LONG_MICROBUS_ID,
    length: 4.84,
    width: 1.70,
    height: 2.02,
  };
  busActor.vehicle = createVehicleState(busActor);
  const rig = createPlayerVehicle(null, busActor);
  t.after(() => rig.dispose());

  const leftMirror = rig.root.getObjectByName("king-long-left-mirror-housing");
  const frontBumper = rig.root.getObjectByName("king-long-front-bumper-group");
  const wsCracks = rig.root.getObjectByName("king-long-windshield-cracks");
  const restMirrorWorld = leftMirror.getWorldPosition(new THREE.Vector3());

  // Medium front + left impact -> mirror droops, front bumper sags, windshield cracks appear (hidden in sensor culling)
  busActor.vehicle.damage = {
    ...busActor.vehicle.damage,
    front: 0.52,
    left: 0.45,
    total: 0.65,
    impactCount: 1,
    lastImpact: { side: "front", lateralOffsetM: -0.4, closingSpeedMps: 7.5, energyJ: 26000, tick: 10 },
  };
  rig.update(busActor);
  assert.ok(leftMirror.getWorldPosition(new THREE.Vector3()).y < restMirrorWorld.y - 0.03, "damaged left mirror must droop");
  assert.ok(frontBumper.position.y < -0.005, "damaged front bumper must sag");
  assert.equal(wsCracks.visible, true, "windshield cracks must appear on front impact");
  rig.withSensorOverlayCulling(() => {
    assert.equal(wsCracks.visible, false, "sensor pass must hide windshield crack overlay");
  });
  assert.equal(wsCracks.visible, true);

  // Heavy impact -> mirror & front bumper detach
  busActor.vehicle.damage = {
    ...busActor.vehicle.damage,
    front: 0.92,
    left: 0.85,
    total: 0.95,
    impactCount: 2,
    lastImpact: { side: "front", lateralOffsetM: -0.5, closingSpeedMps: 12, energyJ: 48000, tick: 20 },
  };
  rig.update(busActor);
  assert.equal(leftMirror.visible, false, "heavy side impact must detach mirror");
  assert.equal(frontBumper.visible, false, "heavy front impact must detach front bumper");

  // Reset restores exact pristine state
  busActor.vehicle = createVehicleState(busActor);
  rig.update(busActor);
  assert.equal(leftMirror.visible, true);
  assert.equal(frontBumper.visible, true);
  assert.equal(wsCracks.visible, false);
  assert.ok(leftMirror.getWorldPosition(new THREE.Vector3()).distanceTo(restMirrorWorld) < 1e-6);

  // Crash effects debris color: pearl white 0xf5f6f4 on Microbus, no hood-panel or spare-cover
  const scene = new THREE.Scene();
  const fx = createCrashEffects(scene);
  t.after(() => fx.dispose());
  const crashWorld = {
    environment: "metro",
    config: { cityVersion: 5 },
    tick: 12,
    actors: [],
    player: {
      x: 0,
      y: 0,
      z: 0,
      heading: 0,
      speed: 10,
      width: 1.70,
      length: 4.84,
      vehicleModel: KING_LONG_MICROBUS_ID,
      vehicle: {
        damage: {
          front: 0.85,
          rear: 0.80,
          impactCount: 1,
          lastImpact: { side: "front", closingSpeedMps: 12.5, energyJ: 50000, tick: 12 },
        },
      },
    },
  };
  fx.update(crashWorld, 1 / 60);
  const diag = fx.diagnostics();
  assert.equal(diag.lastPlayerDebrisColor, 0xf5f6f4);
  assert.ok(!diag.spawnedPartKinds.includes("hood-panel"), "Microbus must not spawn hood-panel debris");
  assert.ok(!diag.spawnedPartKinds.includes("spare-cover"), "Microbus must not spawn spare-cover debris");
  const debrisGroup = scene.getObjectByName("crash-debris-parts");
  const activeMeshes = debrisGroup.children.filter((m) => m.visible);
  assert.ok(activeMeshes.length >= 2);
  for (const m of activeMeshes) {
    assert.equal(m.material.color.getHex(), 0xf5f6f4, "Microbus debris must be pearl white 0xf5f6f4, never olive green");
  }
});

test("createPursuitCamera lifts >= blockerTopY + 1.45 and shortens boom when a 2.05 m van stops 2-5 m behind rear bumper", () => {
  const world = makeMetroWorld();
  for (const rearGapM of [2.5, 4.5]) {
    const cam = new THREE.PerspectiveCamera(62, 16 / 9, 0.1, 950);
    const pc = createPursuitCamera();
    const vanLength = 4.8;
    const vanZ = -(2.1 + rearGapM + vanLength * 0.5);
    const van = {
      id: "van-close",
      kind: "van",
      x: 0,
      y: 0.12,
      z: vanZ,
      heading: 0,
      width: 1.9,
      length: vanLength,
      height: 2.05,
    };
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
      trailingVehicles: [van],
    });
    const baselineCam = new THREE.PerspectiveCamera(62, 16 / 9, 0.1, 950);
    createPursuitCamera().update(baselineCam, {
      position: new THREE.Vector3(0, 0.12, 0),
      heading: 0,
      speedMps: 0,
      streetWidthM: 14,
      staticIndex: world.staticIndex,
      deltaS: 1 / 60,
      snap: true,
      cameraStyle: "follow",
      cinematicMotion: true,
      trailingVehicles: [],
    });

    const diag = pc.diagnostics();
    const blockerTopY = 0.12 + 2.05;
    assert.equal(diag.trailingVehicleAvoided, true, `expected trailing avoidance at gap=${rearGapM}m`);
    assert.ok(
      diag.eyeY >= blockerTopY + 1.45 - 1e-4,
      `expected camera eyeY >= ${(blockerTopY + 1.45).toFixed(2)} m over 2.05 m van, got ${diag.eyeY.toFixed(3)} m`,
    );
    assert.ok(
      cam.position.z > baselineCam.position.z + 2.0,
      `expected shortened follow boom (${cam.position.z.toFixed(3)} > ${(baselineCam.position.z + 2.0).toFixed(3)})`,
    );
    cam.updateMatrixWorld(true);
    const rearBumperNdc = new THREE.Vector3(0, 0.65, -2.1).project(cam);
    assert.ok(rearBumperNdc.y > -0.85 && rearBumperNdc.y < 0.5, `player rear bumper clearly framed (ndcY=${rearBumperNdc.y.toFixed(3)})`);
  }
});
