import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import * as THREE from "three";

import { CITY_FLYOVER_PROFILE } from "../src/core/city-flyover.js";
import { METRO_DENSE_CITY } from "../src/core/unified-city.js";
import { World } from "../src/core/world.js";
import { createEgyptStreetLayer } from "../src/render/egypt-streets.js";
import { buildElevatedRoadMeshes } from "../src/render/elevated-roads.js";
import { createStreetSurfacesView } from "../src/render/street-surfaces-view.js";
import { WorldView } from "../src/render/world-view.js";
import { publicMetroReleaseProfile } from "../tools/evaluate-metro-pursuit.mjs";

const rootDir = fileURLToPath(new URL("../", import.meta.url));

function makeMetroV5World() {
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

test("createStreetSurfacesView synchronizes lamps & furniture 1:1 with world.statics, keeps compact furniture bounds, and omits duplicate static trees when cityPropProfile is active", (t) => {
  const world = makeMetroV5World();
  const scene = new THREE.Scene();
  const streetView = createStreetSurfacesView(scene, world);
  t.after(() => streetView.dispose());

  // Also advance update() with a live camera to ensure static prop InstancedMesh counts stay intact
  const cam = new THREE.PerspectiveCamera(62, 16 / 9, 0.1, 950);
  cam.position.set(world.player.x - 10, 5, world.player.z);
  cam.lookAt(world.player.x, 1, world.player.z);
  cam.updateMatrixWorld(true);
  streetView.update(world, 1 / 60, cam);

  const lampsMesh = streetView.root.getObjectByName("street-lamps-instanced");
  const furnMesh = streetView.root.getObjectByName("street-furniture-instanced");
  assert.ok(lampsMesh?.isInstancedMesh, "street-lamps-instanced must exist");
  assert.ok(furnMesh?.isInstancedMesh, "street-furniture-instanced must exist");
  assert.ok(lampsMesh.count >= 400, `expected >= 400 street lamps, got ${lampsMesh.count}`);
  assert.ok(furnMesh.count >= 300, `expected >= 300 street furniture clusters, got ${furnMesh.count}`);

  const lampStatics = world.statics.filter((s) => s.kind === "city-lamp");
  const furnStatics = world.statics.filter((s) => s.kind === "city-furniture");
  assert.equal(lampsMesh.count, lampStatics.length, "rendered lamp count matches world.statics city-lamp count");
  assert.equal(furnMesh.count, furnStatics.length, "rendered furniture count matches world.statics city-furniture count");

  const mat = new THREE.Matrix4();
  let lampMismatches = 0;
  for (let i = 0; i < lampsMesh.count; i++) {
    lampsMesh.getMatrixAt(i, mat);
    const wx = mat.elements[12];
    const wz = mat.elements[14];
    if (!lampStatics.some((s) => Math.hypot(s.x - wx, s.z - wz) <= 0.05)) lampMismatches++;
  }
  assert.equal(lampMismatches, 0, "100% of street-lamps-instanced must match world.statics within 0.05 m");

  let furnMismatches = 0;
  for (let i = 0; i < furnMesh.count; i++) {
    furnMesh.getMatrixAt(i, mat);
    const wx = mat.elements[12];
    const wz = mat.elements[14];
    if (!furnStatics.some((s) => Math.hypot(s.x - wx, s.z - wz) <= 0.05)) furnMismatches++;
  }
  assert.equal(furnMismatches, 0, "100% of street-furniture-instanced must match world.statics within 0.05 m");

  // Compact local geometry bounds inside [-0.46, +0.46] x [-0.48, +0.48]
  furnMesh.geometry.computeBoundingBox();
  const bb = furnMesh.geometry.boundingBox;
  assert.ok(
    bb.min.x >= -0.46 && bb.max.x <= 0.46 && bb.min.z >= -0.48 && bb.max.z <= 0.48,
    `furniture local XZ bounds [${bb.min.x.toFixed(3)}, ${bb.max.x.toFixed(3)}] x [${bb.min.z.toFixed(3)}, ${bb.max.z.toFixed(3)}] must fit within [-0.46, 0.46] x [-0.48, 0.48]`,
  );

  // Zero duplicate static tree trunks or canopies when cityPropProfile is active
  assert.ok(Boolean(world.config.cityPropProfile), "Metro v5 world has active cityPropProfile");
  assert.equal(streetView.root.getObjectByName("street-trees-trunks-instanced"), undefined);
  assert.equal(streetView.root.getObjectByName("street-trees-canopies-instanced"), undefined);

  // Fallback collectStreetPropPlacements ignores registered city-lamp / city-tree / city-furniture colliders
  const fallbackScene = new THREE.Scene();
  const fallbackWorld = { ...world, cityStreetProps: undefined };
  const fallbackView = createStreetSurfacesView(fallbackScene, fallbackWorld);
  t.after(() => fallbackView.dispose());
  const fbLamps = fallbackView.root.getObjectByName("street-lamps-instanced");
  const fbFurn = fallbackView.root.getObjectByName("street-furniture-instanced");
  assert.equal(fbLamps?.count, lampStatics.length);
  assert.equal(fbFurn?.count, furnStatics.length);
});

test("WorldView on Metro spawns 0 ghost traffic-signal-pole meshes and pairs long parked tuk-tuk slots with rear cargo racks", (t) => {
  const world = makeMetroV5World();
  const view = new WorldView(world, { loadAsset: () => Promise.resolve(null) });
  t.after(() => view.dispose());

  // Calling buildSignals() directly on Metro must still produce 0 signal poles
  view.buildSignals();
  let signalPoles = 0;
  view.scene.traverse((obj) => {
    if (obj.name === "traffic-signal-pole") signalPoles++;
  });
  assert.equal(signalPoles, 0);
  assert.equal(view.signals.length, 0);

  // Verify long parked tuk-tuk (length > 3.5, e.g. 4.16 m) visual occupancy matches physics box
  const longTukProp = view.metroParked.find(
    (p) => p.origSite?.vehicleKind === "tuktuk" && p.origSite.length > 3.5,
  );
  assert.ok(longTukProp, "expected at least one 4.16m parked tuk-tuk in Metro v5");
  const anchor = new THREE.Object3D();
  anchor.position.set(longTukProp.site.x, 2, longTukProp.site.z);
  view.sync(1);
  view.prepareFrame({ cameras: [anchor] });

  assert.ok(longTukProp.root, "nearby long parked tuk-tuk visual root must be acquired");
  assert.ok(
    Math.hypot(
      longTukProp.root.matrixWorld.elements[12] - longTukProp.origSite.x,
      longTukProp.root.matrixWorld.elements[14] - longTukProp.origSite.z,
    ) < 1e-3,
    "long parked tuk-tuk root stays centered at world.statics site coordinates",
  );
  const cargoRack = longTukProp.root.getObjectByName("parked-tuktuk-cargo-rack");
  assert.ok(cargoRack?.isMesh, "long parked tuk-tuk attaches rear cargo rack/handcart pairing");

  const invRoot = longTukProp.root.matrixWorld.clone().invert();
  const localBox = new THREE.Box3();
  const childBox = new THREE.Box3();
  const relMat = new THREE.Matrix4();
  longTukProp.root.traverse((part) => {
    if (!part.isMesh || !part.geometry) return;
    part.geometry.computeBoundingBox();
    relMat.multiplyMatrices(invRoot, part.matrixWorld);
    childBox.copy(part.geometry.boundingBox).applyMatrix4(relMat);
    localBox.union(childBox);
  });
  const occupiedLen = localBox.max.z - localBox.min.z;
  assert.ok(
    occupiedLen >= 3.85 && occupiedLen <= longTukProp.origSite.length + 0.05,
    `expected long parked tuk-tuk visual length in [3.85, ${longTukProp.origSite.length + 0.05}], got ${occupiedLen.toFixed(3)} m`,
  );
});

test("Hill roads emit continuous embankment retaining skirts without ghost piers and all Metro v5 building foundations ground to y <= -0.04 within <= 260,000 triangles", (t) => {
  const world = makeMetroV5World();
  const roadsBuilt = buildElevatedRoadMeshes(world);
  t.after(() => roadsBuilt.dispose());

  assert.ok(
    roadsBuilt.diagnostics.totalTriangles <= 260_000,
    `elevated-roads triangles (${roadsBuilt.diagnostics.totalTriangles}) must stay <= 260,000`,
  );
  assert.ok(roadsBuilt.retainingMesh, "expected retainingMesh on Metro v5");

  // Citadel Ridge (~x=355, z=-210, +4.4m hill) must have embankment retaining geometry away from Ramses Flyover (z=238)
  const retPos = roadsBuilt.retainingMesh.geometry.attributes.position;
  let citadelRetainingVerts = 0;
  for (let i = 0; i < retPos.count; i++) {
    const x = retPos.getX(i);
    const z = retPos.getZ(i);
    if (x > 220 && z < -40) citadelRetainingVerts++;
  }
  assert.ok(
    citadelRetainingVerts >= 16,
    `expected embankment retaining apron vertices on Citadel Ridge hill roads, got ${citadelRetainingVerts}`,
  );

  // Check building world-space min.y across all elevated buildings (both skyline proxy and resident detail)
  const layer = createEgyptStreetLayer(world, { streamDetails: true });
  t.after(() => layer.dispose());

  const hillBuildings = world.statics.filter(
    (s) => s.kind === "building" && world.terrainElevationAt(s.x, s.z) >= 1.0,
  );
  assert.ok(hillBuildings.length >= 10, `expected >= 10 elevated hill buildings, got ${hillBuildings.length}`);

  const collectMinYBySiteIndex = () => {
    const minY = new Map();
    for (const mesh of layer.root.children) {
      const siteAttr = mesh.geometry?.attributes?.siteIndex;
      const posAttr = mesh.geometry?.attributes?.position;
      if (!siteAttr || !posAttr) continue;
      for (let i = 0; i < posAttr.count; i++) {
        const sIdx = siteAttr.getX(i);
        if (sIdx < 0) continue;
        const y = posAttr.getY(i);
        const prev = minY.get(sIdx);
        if (prev === undefined || y < prev) minY.set(sIdx, y);
      }
    }
    return minY;
  };

  // 1. Distant skyline proxy state
  layer.updateResidency([{ x: -500, z: 340 }]);
  assert.ok(layer.diagnostics.triangles <= 260_000);
  const proxyMinY = collectMinYBySiteIndex();
  for (const b of hillBuildings) {
    const idx = layer.diagnostics.siteIds.indexOf(b.id);
    const bottomY = proxyMinY.get(idx);
    assert.ok(
      Number.isFinite(bottomY) && bottomY <= -0.04,
      `skyline proxy hill building ${b.id} (elev=${world.terrainElevationAt(b.x, b.z).toFixed(2)}m) floated at min.y=${bottomY}`,
    );
  }

  // 2. Resident detail state directly on Citadel Ridge & Tahrir Overpass Ramp
  for (const anchor of [
    { x: 355, z: -210 },
    { x: 24, z: -112 },
  ]) {
    layer.updateResidency([anchor]);
    assert.ok(
      layer.diagnostics.triangles <= 260_000 && layer.diagnostics.drawCalls <= 75,
      `resident budget exceeded at (${anchor.x},${anchor.z}): ${layer.diagnostics.drawCalls} draws / ${layer.diagnostics.triangles} triangles`,
    );
    const detailMinY = collectMinYBySiteIndex();
    for (const b of hillBuildings) {
      const idx = layer.diagnostics.siteIds.indexOf(b.id);
      const bottomY = detailMinY.get(idx);
      assert.ok(
        Number.isFinite(bottomY) && bottomY <= -0.04,
        `resident hill building ${b.id} floated at min.y=${bottomY}`,
      );
    }
  }
});

test("src/main.js wires chaseWeavingProfile, preserves savedCairoVisualMode, guards Cairo Start detector, falls back on detector errors, and preserves publicMetroReleaseProfile", async () => {
  const profile = await publicMetroReleaseProfile();
  assert.equal(profile.environment, "metro");
  assert.equal(profile.cityVersion, 5);

  const mainSrc = await readFile(join(rootDir, "src/main.js"), "utf8");
  assert.match(
    mainSrc,
    /chaseWeavingProfile:\s*"asphalt-weave-v1"/,
    "startCityPursuit must pass chaseWeavingProfile: \"asphalt-weave-v1\"",
  );
  assert.match(
    mainSrc,
    /const wasAlreadyActive = Boolean\(world\.streetChaos\?\.active\);[\s\S]{0,180}if \(!wasAlreadyActive\)\s*\{\s*savedCairoVisualMode = world\.visualMode;/,
    "startCairoChaos must guard savedCairoVisualMode with !wasAlreadyActive",
  );
  assert.match(
    mainSrc,
    /if \(!active\.streetChaos\?\.active\)\s*\{\s*active\.command\(\{ type: "visual-mode", mode: cityDriver \}\);\s*\}\s*else\s*\{\s*savedCairoVisualMode = "vision-first";\s*\}/,
    "cameraAction(\"start\") must avoid switching active Cairo Traffic out of sensors-only while remembering vision-first",
  );
  assert.match(
    mainSrc,
    /if \(status\.status === "error" && environment === "metro"\)[\s\S]{0,320}cityDriver = "sensors-only";[\s\S]{0,240}world\.command\(\{ type: "visual-mode", mode: "sensors-only" \}\);/,
    "visualClient onStatus must fall back to sensors-only on detector runtime error in Metro",
  );
});
