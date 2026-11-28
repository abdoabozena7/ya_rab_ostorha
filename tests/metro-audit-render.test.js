import assert from "node:assert/strict";
import test from "node:test";
import * as THREE from "three";
import { CITY_FLYOVER_PROFILE } from "../src/core/city-flyover.js";
import { METRO_DENSE_CITY } from "../src/core/unified-city.js";
import { World } from "../src/core/world.js";
import { createEgyptStreetLayer } from "../src/render/egypt-streets.js";
import { WorldView } from "../src/render/world-view.js";

const city = (densityProfile) => new World({
  cityVersion: 5, densityProfile, terrainProfile: CITY_FLYOVER_PROFILE, cityIntegrity: "city-integrity-v1",
}, "metro");
const viewOf = (world) => new WorldView(world, { loadAsset: () => Promise.resolve(null) });
const proxyMeshes = (view) => view.scene.children.filter(mesh => mesh.name.startsWith("metro-silhouettes-"));
const cameraAt = (position, target) => {
  const camera = new THREE.PerspectiveCamera(62, 1365 / 900, .1, 950);
  camera.position.copy(position);
  camera.lookAt(target);
  camera.updateMatrixWorld(true);
  return camera;
};

function proxyInstances(view, camera, byInstance) {
  const frustum = new THREE.Frustum().setFromProjectionMatrix(
    new THREE.Matrix4().multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse));
  const matrix = new THREE.Matrix4(), box = new THREE.Box3();
  const keys = [];
  for (const mesh of proxyMeshes(view)) {
    if (!mesh.visible || (!byInstance && !frustum.intersectsObject(mesh))) continue;
    mesh.geometry.computeBoundingBox();
    for (let i = 0; i < mesh.count; i++) {
      mesh.getMatrixAt(i, matrix);
      matrix.premultiply(mesh.matrixWorld);
      if (!byInstance || frustum.intersectsBox(box.copy(mesh.geometry.boundingBox).applyMatrix4(matrix))) {
        keys.push(`${mesh.name}:${matrix.elements.join(",")}`);
      }
    }
  }
  return keys.sort();
}

test("audit #40 submits every visible Metro proxy, not the global population, for each camera pass", (t) => {
  for (const profile of [undefined, METRO_DENSE_CITY]) {
    const world = city(profile), snapshot = JSON.stringify(world.snapshot());
    const view = viewOf(world);
    t.after(() => view.dispose());
    const player = view.sync(1);
    const forward = new THREE.Vector3(Math.sin(player.rotation.y), 0, Math.cos(player.rotation.y));
    const position = player.position.clone().addScaledVector(forward, -10.5).add(new THREE.Vector3(0, 5, 0));
    const target = player.position.clone().addScaledVector(forward, 5).add(new THREE.Vector3(0, 1, 0));
    const main = cameraAt(position, target);
    const reverse = cameraAt(position, position.clone().sub(target.clone().sub(position)));
    // Same residency anchor, but with no projection to compact the reference instance set.
    const anchor = new THREE.Object3D();
    anchor.position.copy(position);
    view.prepareFrame({ cameras: [anchor] });
    const unfiltered = proxyMeshes(view).reduce((sum, mesh) => sum + mesh.count, 0);
    const expected = proxyInstances(view, main, true);
    const expectedReverse = proxyInstances(view, reverse, true);
    assert.ok(expected.length >= (profile ? 135 : 70) && unfiltered >= expected.length + 50);
    assert.ok(expectedReverse.length > 10 && expectedReverse.some(key => !expected.includes(key)));

    view.prepareFrame({ cameras: [main] });
    const submitted = proxyInstances(view, main, false);
    t.diagnostic(`${profile ? "dense" : "public"}: ${submitted.length} submitted / ${expected.length} intersecting (${unfiltered} unfiltered)`);
    assert.ok(submitted.length <= 180);
    assert.equal(submitted.length, expected.length, "do not submit out-of-view cars");
    assert.ok(submitted.every((key, index) => key === expected[index]), "keep every intersecting instance");

    // Three invokes the scene callback before constructing each render list (also for reflected/sensor cameras).
    view.scene.onBeforeRender(null, view.scene, reverse);
    assert.deepEqual(proxyInstances(view, reverse, false), expectedReverse);
    view.scene.onBeforeRender(null, view.scene, main);
    assert.deepEqual(proxyInstances(view, main, false), expected);
    assert.equal(JSON.stringify(world.snapshot()), snapshot);
  }
});

test("audit #41 the Qasr curb cap meets the low street lip at real mesh height", (t) => {
  const world = city(), layer = createEgyptStreetLayer(world, { streamDetails: true });
  t.after(() => layer.dispose());
  const curb = layer.root.getObjectByName("egypt-painted-curb");
  const ray = new THREE.Raycaster(new THREE.Vector3(-334, 5, -180.52), new THREE.Vector3(0, -1, 0));
  const [cap] = ray.intersectObject(curb);
  assert.ok(cap && cap.face.normal.y > .99, "a curb top triangle covers the surveyed tire contact");
  assert.equal(curb.geometry.attributes.featureIndex.getX(cap.face.a), layer.diagnostics.featureNames.indexOf("curb"));
  const physicalY = world.terrainElevationAt(-334, -180.52) + .125;
  t.diagnostic(`Qasr cap ${cap.point.y.toFixed(5)}m; physical lip ${physicalY.toFixed(5)}m`);
  assert.ok(Math.abs(cap.point.y - physicalY) < .02);
});

function bottomVertices(mesh, matrix, maxLocalY) {
  const position = mesh.geometry.attributes.position, points = [];
  for (let i = 0; i < position.count; i++) {
    if (position.getY(i) > maxLocalY) continue;
    points.push(new THREE.Vector3().fromBufferAttribute(position, i).applyMatrix4(matrix));
  }
  return points;
}

test("audit #51 near and visible proxy treads follow the Ramses flyover rather than a yaw-only plane", (t) => {
  const world = city();
  const actor = world.actors.find(actor => actor !== world.player && actor.kind === "sedan");
  const { road } = world.terrain.flyover;
  const view = viewOf(world);
  t.after(() => view.dispose());
  const minMax = (points) => {
    assert.ok(points.length >= 8, "actual tire vertices exist");
    const errors = points.map(({ x, y, z }) => y - (.115 + world.terrainElevationAt(x, z)));
    return [Math.min(...errors), Math.max(...errors)];
  };
  const target = new THREE.Vector3(), origin = new THREE.Vector3(), matrix = new THREE.Matrix4();
  for (const x of [46, 52, 57, 69, 76]) {
    Object.assign(actor, { x, z: road.fixed - 2.7, heading: Math.PI / 2, speed: 0, steer: 0, distance: 0, previous: null });
    const snapshot = JSON.stringify(world.snapshot());
    const y = world.terrainElevationAt(actor.x, actor.z);
    target.set(actor.x, y + .5, actor.z);
    view.sync(1);
    const nearCam = cameraAt(origin.set(x - 9, y + 3, actor.z), target);
    view.prepareFrame({ cameras: [nearCam] });
    const record = view.roots.get(actor.id);
    assert.equal(record.wheels.length, 4);
    const near = minMax(record.wheels.flatMap(({ part, radius }) =>
      bottomVertices(part, part.matrixWorld, -radius + 1e-5)));

    const proxyCam = cameraAt(origin.set(x - 75, y + 8, actor.z), target);
    view.prepareFrame({ cameras: [proxyCam] });
    assert.ok(!view.roots.has(actor.id));
    const mesh = proxyMeshes(view).find(mesh => mesh.name === "metro-silhouettes-sedan");
    let proxy;
    for (let i = 0; i < mesh.count; i++) {
      mesh.getMatrixAt(i, matrix);
      if (Math.hypot(matrix.elements[12] - actor.x, matrix.elements[14] - actor.z) > .001) continue;
      mesh.geometry.computeBoundingBox();
      proxy = minMax(bottomVertices(mesh, matrix, mesh.geometry.boundingBox.min.y + 1e-5));
      break;
    }
    assert.ok(proxy, "the same car remains visible after demotion to a silhouette");
    t.diagnostic(`Ramses x=${x}: near ${near.map(m => (m * 100).toFixed(2)).join(" to ")}cm, proxy ${proxy.map(m => (m * 100).toFixed(2)).join(" to ")}cm`);
    assert.ok([...near, ...proxy].every(error => Math.abs(error) <= .03), "tire contact stays within 3 cm in both tiers");
    assert.equal(JSON.stringify(world.snapshot()), snapshot);
  }
});

function sceneBuildings(layer, detailsOnly = false) {
  const indices = new Set();
  for (const mesh of layer.root.children) {
    if (detailsOnly && !/-(facades|structure)$/.test(mesh.name)) continue;
    for (const index of mesh.geometry.attributes.siteIndex.array) if (index >= 0) indices.add(index);
  }
  return indices;
}

const buildingDistance2 = (site, point) => {
  const x = point.x - site.x, z = point.z - site.z;
  const c = Math.cos(site.heading ?? 0), s = Math.sin(site.heading ?? 0);
  return Math.max(0, Math.abs(x * c - z * s) - site.width / 2) ** 2
    + Math.max(0, Math.abs(x * s + z * c) - site.length / 2) ** 2;
};

test("audit #52 resident geometry stays within the v5 budget without evicting the active footprint or skyline", (t) => {
  const world = city(METRO_DENSE_CITY), layer = createEgyptStreetLayer(world, { streamDetails: true });
  const buildings = world.statics.filter(site => site.kind === "building");
  t.after(() => layer.dispose());
  let maxDraws = 0, maxTriangles = 0, visited = 0;
  for (const point of [world.player, { x: -322, z: -312 }, { x: -334, z: -180.52 },
    { x: 60, z: 235 }, { x: 0, z: 0 }, world.player]) {
    const nearest = buildings.reduce((best, site) => buildingDistance2(site, point) < buildingDistance2(best, point) ? site : best);
    const nearestIndex = layer.diagnostics.siteIds.indexOf(nearest.id);
    for (let frame = 0; frame < 5; frame++) {
      layer.updateResidency([point], { x: point.x + 13, z: point.z });
      visited++;
      const { children } = layer.root;
      const triangleCount = children.reduce((total, mesh) => total + mesh.geometry.attributes.position.count / 3, 0);
      maxDraws = Math.max(maxDraws, children.length);
      maxTriangles = Math.max(maxTriangles, triangleCount);
      assert.ok(children.length <= 75 && triangleCount <= 260_000,
        `${point.x},${point.z}: ${children.length} draws / ${triangleCount} triangles`);
      assert.equal(layer.diagnostics.triangles, triangleCount);
      assert.equal(layer.diagnostics.drawCalls, children.length);
      assert.ok(sceneBuildings(layer, true).has(nearestIndex), `closest ${nearest.id} retains authored detail`);
      assert.equal(sceneBuildings(layer).size, buildings.length, "all building footprints retain opaque geometry");
    }
  }
  t.diagnostic(`${visited} residency updates: peak ${maxDraws} draws / ${maxTriangles} triangles, ${buildings.length} buildings covered`);
});

test("audit #52 out-of-range partial and baked prewarm buffers are canceled", (t) => {
  const world = {
    environment: "metro", config: { cityVersion: 5 }, roads: [],
    statics: Array.from({ length: 6 }, (_, index) => ({
      id: `test-imara-${index}`, kind: "building", x: 10 + index * 15, z: 5, width: 10, length: 8, height: 18,
    })),
  };
  const layer = createEgyptStreetLayer(world, { streamDetails: true });
  t.after(() => layer.dispose());
  const { diagnostics } = layer;
  const inactive = { x: 10000, z: 10000 };
  const lead = { x: -114, z: 5 }; // 119 m from the nearest footprint: prewarm ring, not resident detail.
  const baseDraws = layer.root.children.length;
  const dispose = THREE.BufferGeometry.prototype.dispose;
  let geometryDisposals = 0;
  THREE.BufferGeometry.prototype.dispose = function () {
    geometryDisposals++;
    return dispose.call(this);
  };
  t.after(() => { THREE.BufferGeometry.prototype.dispose = dispose; });
  let peak = 0;
  for (const frames of [1, 3]) {
    const canceled = diagnostics.prewarmCanceled;
    for (let i = 0; i < frames; i++) layer.updateResidency([], lead);
    assert.equal(diagnostics.prewarmJobs, 1, "only one look-ahead job is retained");
    assert.equal(diagnostics.prewarmReady, frames > 1);
    assert.ok(diagnostics.prewarmBytes > 0);
    peak = Math.max(peak, diagnostics.prewarmBytes);
    assert.equal(layer.root.children.length, baseDraws, "look-ahead geometry has not been attached");
    const disposalCount = geometryDisposals;
    layer.updateResidency([inactive]);
    assert.equal(diagnostics.prewarmJobs, 0);
    assert.equal(diagnostics.prewarmBytes, 0);
    assert.equal(diagnostics.prewarmCanceled, canceled + 1);
    assert.equal(geometryDisposals > disposalCount, frames > 1, "baked geometry is disposed; partial builders have no geometry yet");
    assert.equal(layer.root.children.length, baseDraws);
  }
  t.diagnostic(`Prewarm payload reached ${(peak / 1e6).toFixed(2)} MB; no out-of-range job or bytes remain`);
});
