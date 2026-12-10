import test from "node:test";
import assert from "node:assert/strict";
import * as THREE from "three";

import {
  CEL_PALETTE,
  DRIVE_PALETTE,
  CEL_UI_TOKENS,
  DRIVE_UI_TOKENS,
  DRIVE_CANDIDATES,
  getDriveCandidate,
} from "../src/render/cel-art-direction.js";
import { createSuvModel } from "../src/render/suv-model.js";
import { createKingLongModel } from "../src/render/king-long-model.js";
import { createUnifiedTrafficModel, disposeUnifiedTrafficModel } from "../src/render/unified-traffic-model.js";
import { WorldView } from "../src/render/world-view.js";
import { createUnifiedCity } from "../src/core/unified-city.js";
import { PLAYER_VEHICLE } from "../src/core/vehicle-spec.js";

test("v3 art direction exposes 3 distinct #DRIVE Cairo lighting candidates while preserving backward-compatible aliases", () => {
  assert.equal(CEL_PALETTE, DRIVE_PALETTE);
  assert.equal(CEL_UI_TOKENS, DRIVE_UI_TOKENS);
  assert.equal(DRIVE_PALETTE.suvHeroBody, 0xdce4ee);
  assert.equal(DRIVE_PALETTE.smokeComicDarkNavy, 0x383d3b);

  const requiredV3Ids = [
    "cairo-golden-drive",
    "zamalek-crisp-morning",
    "mokattam-sunset-contra",
  ];
  for (const id of requiredV3Ids) {
    assert.ok(DRIVE_CANDIDATES[id], `expected v3 candidate ${id} in DRIVE_CANDIDATES`);
    const cand = getDriveCandidate(id);
    assert.equal(cand.id, id);
    assert.ok(Array.isArray(cand.sunOffset) && cand.sunOffset.length === 3);
    const horiz = Math.hypot(cand.sunOffset[0], cand.sunOffset[2]);
    const elevDeg = (Math.atan2(cand.sunOffset[1], horiz) * 180) / Math.PI;
    assert.ok(
      elevDeg >= 13 && elevDeg <= 35,
      `expected #DRIVE low-to-mid sun elevation [13..35 deg] for ${id}, got ${elevDeg.toFixed(2)}`,
    );
  }

  // Legacy candidate lookup aliases continue resolving cleanly
  assert.ok(getDriveCandidate("clean-daylight"));
  assert.ok(getDriveCandidate("warm-golden-hour"));
  assert.ok(getDriveCandidate("balanced-warm-cool"));
});

test("Player SUV and King Long Microbus seal inner wheelhouse sightlines so opposite-side wheels never show through arches", () => {
  const suv = createSuvModel();
  suv.root.position.set(0, 0.12, 0);
  suv.root.updateMatrixWorld(true);
  try {
    // Ray through front-left wheel arch gap slightly ahead of tire center toward opposite side:
    // must hit an opaque dark inner wheelhouse/apron before x > 0.25 (never passing through to opposite wheel at x = +0.775)
    const origin = new THREE.Vector3(-1.5, 0.62, 1.56);
    const dir = new THREE.Vector3(1, -0.04, -0.18).normalize();
    const ray = new THREE.Raycaster(origin, dir, 0.05, 3.2);
    const hits = ray.intersectObject(suv.root, true).filter((h) => h.object.visible);
    assert.ok(hits.length > 0, "expected SUV wheel arch sightline to hit dark inner wheelhouse backing");
    assert.ok(
      hits[0].point.x < 0.35,
      `expected SUV wheelhouse backing to block cross-axle see-through before x=0.35, hit ${hits[0].object.name} at x=${hits[0].point.x.toFixed(3)}`,
    );
  } finally {
    for (const list of Object.values(suv.resources)) {
      for (const res of list) res.dispose();
    }
  }

  const microbus = createKingLongModel();
  microbus.root.updateMatrixWorld(true);
  try {
    const ray = new THREE.Raycaster(
      new THREE.Vector3(-1.4, 0.44, 1.38),
      new THREE.Vector3(1, 0, 0),
      0.05,
      3.0,
    );
    const hits = ray
      .intersectObject(microbus.root, true)
      .filter((h) => h.object.visible && !/-(rim|tire)$/.test(h.object.name));
    assert.ok(hits.length > 0, "expected King Long wheelhouse inner splash wall to block cross-underbody rays");
    assert.ok(hits[0].point.x < 0.25, `expected splash wall inboard of tire (<0.25), got x=${hits[0].point.x.toFixed(3)}`);
  } finally {
    microbus.dispose?.();
  }
});

test("Unified traffic models include closed inner wheel wells and Police Interceptor SUVs receive authentic two-tone police livery", (t) => {
  const sedan = createUnifiedTrafficModel({ kind: "sedan", width: 1.85, length: 4.2, height: 1.46, phase: 0.2 });
  sedan.root.updateMatrixWorld(true);
  try {
    const ray = new THREE.Raycaster(
      new THREE.Vector3(1.5, 0.36, 1.48),
      new THREE.Vector3(-1, 0, -0.15).normalize(),
      0.05,
      3.2,
    );
    const hits = ray.intersectObject(sedan.root.userData.trafficShell, true);
    assert.ok(hits.length > 0, "expected sedan shell inner wheel well to block see-through arch ray");
    assert.ok(hits[0].point.x >= -0.02, `expected central chassis wheelhouse keel hit before opposite side, got x=${hits[0].point.x.toFixed(3)}`);
  } finally {
    disposeUnifiedTrafficModel(sedan.root);
  }

  const grandMap = createUnifiedCity({ dense: true, rush: true, grand: true });
  const player = {
    id: "player",
    type: "vehicle",
    kind: "suv",
    ...grandMap.playerStart,
    y: 0,
    speed: 0,
    distance: 0,
    width: PLAYER_VEHICLE.widthM,
    length: PLAYER_VEHICLE.lengthM,
    height: PLAYER_VEHICLE.heightM,
    path: [grandMap.playerStart],
  };
  const interceptor = {
    id: "patrol-suv-1",
    pursuitRole: "police",
    unitType: "interceptor",
    type: "vehicle",
    kind: "suv",
    x: player.x + 3.5,
    z: player.z - 10,
    y: 0,
    heading: 0,
    speed: 8,
    distance: 4,
    width: 1.92,
    length: 4.55,
    height: 1.78,
  };
  const world = {
    ...grandMap,
    environment: "metro",
    config: { cityVersion: 5 },
    terrain: { hills: [], waterPuddles: [], sandZones: [], cobbleZones: [] },
    terrainElevationAt: () => 0,
    actors: [player, interceptor],
    player,
    sensors: {},
    routeRevision: 0,
    tick: 1,
    pursuit: { phase: "running", response: {} },
  };
  const view = new WorldView(world);
  t.after(() => view.dispose());
  const cam = new THREE.PerspectiveCamera(62, 16 / 9, 0.1, 600);
  cam.position.set(player.x, 5.5, player.z - 16);
  cam.lookAt(player.x, 1.0, player.z);
  view.sync(1);
  view.prepareMetro([cam]);

  const patrolObj = view.scene.getObjectByName("pursuit-patrol:patrol-suv-1");
  assert.ok(patrolObj, "expected pursuit-patrol:patrol-suv-1 in scene");
  const actorRoot = view.roots.get("patrol-suv-1")?.root;
  assert.ok(actorRoot, "expected streamed patrol-suv-1 actor root");

  // Sample side door color on Interceptor SUV: must be police white/navy livery, NOT civilian yellow/orange/red!
  let foundPoliceWhite = false;
  let foundPoliceNavy = false;
  actorRoot.traverse((child) => {
    if (!child.isMesh || !child.geometry?.attributes?.color) return;
    const col = child.geometry.attributes.color;
    for (let i = 0; i < col.count; i++) {
      const r = col.getX(i), g = col.getY(i), b = col.getZ(i);
      if (r > 0.82 && g > 0.82 && b > 0.80) foundPoliceWhite = true;
      if (b > r * 1.45 && b > 0.05 && r < 0.08) foundPoliceNavy = true;
    }
  });
  assert.ok(foundPoliceWhite && foundPoliceNavy, "expected Interceptor SUV shell to carry authentic two-tone police white & navy livery");
});
