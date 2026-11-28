import assert from "node:assert/strict";
import test from "node:test";
import * as THREE from "three";
import { MetroSilhouettes } from "../src/render/world-view.js";
import { createMetroVisionHoldoutLabeler, decodeMetroVisionIdMask } from "../tools/metro-vision-holdout-labels.mjs";

function opaquePixels(width, height) {
  const pixels = new Uint8Array(width * height * 4);
  for (let i = 3; i < pixels.length; i += 4) pixels[i] = 255;
  return pixels;
}

function putPixel(pixels, width, height, x, y, id) {
  const offset = ((height - 1 - y) * width + x) * 4;
  pixels.set([id & 255, (id >>> 8) & 255, (id >>> 16) & 255, 255], offset);
}

test("audit #38 decodes clipped and partially visible pixels, never fully hidden or empty identities", () => {
  const identities = [null, { label: "person", actorId: "behind-wall" }, { label: "vehicle", actorId: "clipped-car" }];
  const wideId = 0x01_02_03;
  identities[wideId] = { label: "person", actorId: "high-mask-id" };
  const pixels = opaquePixels(8, 5);
  assert.deepEqual(decodeMetroVisionIdMask(pixels, 8, 5, identities), []);
  putPixel(pixels, 8, 5, 0, 0, 2);
  putPixel(pixels, 8, 5, 3, 1, 2);
  putPixel(pixels, 8, 5, 7, 4, wideId);
  assert.deepEqual(decodeMetroVisionIdMask(pixels, 8, 5, identities), [
    { label: "vehicle", actorId: "clipped-car", box: [0, 0, 4, 2] },
    { label: "person", actorId: "high-mask-id", box: [7, 4, 8, 5] },
  ]);
  putPixel(pixels, 8, 5, 4, 3, 0xff_ff_ff);
  assert.throws(() => decodeMetroVisionIdMask(pixels, 8, 5, identities), /Unknown Metro ID mask value 16777215/);
  assert.throws(() => decodeMetroVisionIdMask(new Uint8Array(8 * 5 * 4), 8, 5, identities), /Unwritten/);
  assert.throws(() => decodeMetroVisionIdMask(pixels, 641, 5, identities), /dimensions/);
});

// CPU fixture only: use Three's actual triangles and rays for an independent depth oracle.
function rayFixture() {
  const scene = new THREE.Scene();
  scene.background = new THREE.Color(0x929186);
  const view = { scene, roots: new Map(), metroParked: [], metroFrame: 0, grandCity: true, world: { tick: 0 } };
  view.metroSilhouettes = new MetroSilhouettes(scene);
  scene.onBeforeRender = (_renderer, _scene, activeCamera) => view.metroSilhouettes.packForCamera(activeCamera);
  const camera = new THREE.OrthographicCamera(-2, 2, 2, -2, .1, 100);
  camera.updateMatrixWorld(true);
  const initialTarget = { id: "original RGB target" };
  const clearColor = new THREE.Color(0xb18466);
  let clearAlpha = .5, target = initialTarget, face = 2, mip = 1, mask;
  const renderer = {
    autoClear: false, autoClearColor: false, autoClearDepth: true, autoClearStencil: true,
    info: { autoReset: true, render: { frame: 17, calls: 7, triangles: 420 } },
    shadowMap: { enabled: true },
    getRenderTarget: () => target,
    getActiveCubeFace: () => face,
    getActiveMipmapLevel: () => mip,
    setRenderTarget(next, side = 0, level = 0) { target = next; face = side; mip = level; },
    getClearAlpha: () => clearAlpha,
    getClearColor(dst) { return dst.copy(clearColor); },
    setClearColor(color, alpha) { clearColor.set(color); clearAlpha = alpha; },
    render(activeScene, activeCamera) {
      assert.equal(activeScene, scene);
      assert.equal(activeCamera, camera);
      assert.notEqual(target, initialTarget);
      assert.ok(target.depthBuffer && target.samples === 0);
      assert.equal(clearColor.getHex(), 0);
      assert.equal(clearAlpha, 1);
      assert.equal(this.shadowMap.enabled, false);
      activeScene.updateMatrixWorld(true);
      activeScene.onBeforeRender(this, activeScene, activeCamera, target);
      const activeMeshes = [];
      activeScene.traverseVisible(node => {
        if (node.isMesh && node.layers.test(activeCamera.layers) && node.material.visible &&
            (!node.isInstancedMesh || node.count > 0)) activeMeshes.push(node);
      });
      const shaderByMaterial = new Map(activeMeshes.map(({ material }) => {
        const shader = { ...THREE.ShaderLib.basic, uniforms: {} };
        material.onBeforeCompile(shader, this);
        assert.match(shader.fragmentShader, /gl_FragColor = vec4\((uMetroMaskId|vMetroMaskId), 1.0\);/);
        return [material, shader];
      }));
      const { width, height } = target;
      mask = opaquePixels(width, height);
      const ray = new THREE.Raycaster(), point = new THREE.Vector2();
      const readColor = (hit) => {
        const shader = shaderByMaterial.get(hit.object.material);
        const encoded = shader.uniforms.uMetroMaskId?.value.toArray();
        if (hit.instanceId === undefined) return encoded;
        const base = hit.instanceId * 3;
        const rgb = hit.object.instanceColor.array.subarray(base, base + 3);
        if (encoded && rgb.some((value, i) => Math.abs(value - encoded[i]) > .00195)) return null;
        return rgb;
      };
      for (let y = 0; y < height; y++) {
        for (let x = 0; x < width; x++) {
          ray.setFromCamera(point.set(2 * (x + .5) / width - 1, 1 - 2 * (y + .5) / height), activeCamera);
          const rgb = ray.intersectObjects(activeMeshes, false).map(readColor).find(Boolean);
          if (!rgb) continue;
          putPixel(mask, width, height, x, y, Math.round(rgb[0] * 255) +
            256 * Math.round(rgb[1] * 255) + 65536 * Math.round(rgb[2] * 255));
        }
      }
      this.info.render.calls += activeMeshes.length;
    },
    readRenderTargetPixels(renderTarget, x, y, width, height, buffer) {
      assert.deepEqual([renderTarget, x, y, width, height], [target, 0, 0, target.width, target.height]);
      buffer.set(mask);
    },
  };
  function plane(x, y, z, width, height, actor, options) {
    const root = new THREE.Mesh(new THREE.PlaneGeometry(width, height), new THREE.MeshBasicMaterial(options));
    root.position.set(x, y, z);
    scene.add(root);
    if (actor) view.roots.set(actor.id, { root, actor });
    return root;
  }
  function prepare(populate = () => {}) {
    view.metroFrame++;
    view.metroSilhouettes.begin();
    populate(view.metroSilhouettes);
    view.metroSilhouettes.end(camera);
  }
  return { scene, view, camera, renderer, initialTarget, plane, prepare };
}

test("audit #38 uses foreground geometry to clip or hide actors and restores original RGB state", (t) => {
  const { scene, view, camera, renderer, initialTarget, plane, prepare } = rayFixture();
  const labeler = createMetroVisionHoldoutLabeler(renderer);
  t.after(() => labeler.dispose());
  labeler.track(view);
  const person = plane(-1.1, 0, -5, 1.6, 2, { type: "pedestrian", id: "visible" });
  plane(-1.6, 1.3, -6, .62, .4, { type: "pedestrian", id: "occluded" });
  plane(.8, .5, -7, 1.3, 1, { type: "vehicle", id: "car" });
  const wall = plane(-1.6, 0, -3, .8, 3);
  plane(.8, .5, -2, 1.3, 1, null, { transparent: true, opacity: .2, depthWrite: false });
  const originals = [person.material, wall.material, scene.background, scene.onBeforeRender];
  prepare();

  const capture = (targetActorId) => labeler.capture({ view, camera, width: 8, height: 8, targetActorId });
  assert.deepEqual(capture("visible"), [
    { label: "person", actorId: "visible", box: [2, 2, 3, 6] },
    { label: "vehicle", actorId: "car", box: [4, 2, 7, 4] },
  ]);
  const target = labeler.diagnostics().imageTruth;
  assert.deepEqual([target.status, target.A, target.V, target.visibleFraction, target.box],
    ["visible", 12, 4, 1 / 3, [2, 2, 3, 6]]);
  assert.equal(target.support.world[1], -1, "support comes from a rendered mesh vertex, not the actor origin");
  capture("occluded");
  const hidden = labeler.diagnostics().imageTruth;
  assert.deepEqual([hidden.status, hidden.A, hidden.V, hidden.visibleFraction, hidden.box, hidden.support.status],
    ["occluded", 1, 0, 0, null, "occluded"]);
  const offscreen = plane(10, 0, -6, 1, 1, { type: "pedestrian", id: "outside" });
  capture("outside");
  const outside = labeler.diagnostics().imageTruth;
  assert.deepEqual([outside.status, outside.A, outside.V, outside.support], ["out-of-frame", 0, 0, null]);
  capture(null);
  assert.equal(labeler.diagnostics().imageTruth.status, "absent");
  offscreen.visible = false;
  assert.equal(labeler.diagnostics().ignoredTranslucentMaterials, 1);
  assert.deepEqual([person.material, wall.material, scene.background, scene.onBeforeRender], originals);
  assert.deepEqual(renderer.info.render, { frame: 17, calls: 7, triangles: 420 });
  assert.equal(renderer.info.autoReset, true);
  assert.equal(renderer.shadowMap.enabled, true);
  assert.deepEqual([renderer.getRenderTarget(), renderer.getActiveCubeFace(), renderer.getActiveMipmapLevel()], [initialTarget, 2, 1]);
  assert.deepEqual([renderer.autoClear, renderer.getClearColor(new THREE.Color()).getHex(), renderer.getClearAlpha()], [false, 0xb18466, .5]);

  wall.visible = false;
  const unoccluded = capture();
  assert.deepEqual(unoccluded[0].box, [0, 2, 3, 6]);
  assert.ok(unoccluded.some(({ actorId }) => actorId === "occluded"), "removing the wall reveals the hidden person");
  for (const { root } of view.roots.values()) root.visible = false;
  assert.deepEqual(capture(), []);
});

test("audit #38 keeps per-instance IDs through real Metro proxy compaction; overflow and stale slots abort", (t) => {
  const { scene, view, camera, renderer, initialTarget, prepare } = rayFixture();
  const labeler = createMetroVisionHoldoutLabeler(renderer);
  t.after(() => { labeler.dispose(); view.metroSilhouettes.dispose(); });
  labeler.track(view);
  const capture = (targetActorId) => labeler.capture({ view, camera, width: 32, height: 32, targetActorId });
  assert.throws(capture, /before preparing the frame/);
  const populate = (batch) => {
    const parked = (id) => ({ id, type: "static", kind: "sedan", vehicleKind: "sedan", width: 1.1, height: 1.3, length: 1.5 });
    batch.put(parked("outside"), 30, -.6, -9, 0);
    batch.put(parked("parked-left"), -1, -.6, -9, 0);
    batch.put({ ...parked("car-right"), type: "vehicle" }, 1, -.6, -8, 0);
  };
  prepare(populate);
  const batch = scene.getObjectByName("metro-silhouettes-sedan");
  assert.equal(batch.count, 2);
  const rgbPalette = batch.instanceColor.array.slice();
  const visible = capture("car-right");
  assert.deepEqual(visible.map(({ actorId }) => actorId), ["parked-left", "car-right"]);
  assert.ok(visible[0].box[2] < visible[1].box[0], "separate actors do not share a batch-level box");
  const isolated = labeler.diagnostics().imageTruth;
  assert.ok(isolated.A > 0 && isolated.V === isolated.A && isolated.visibleFraction === 1,
    "the target-only batch excludes a second visible instance with the same RGB material");
  assert.deepEqual(batch.instanceColor.array, rgbPalette, "scorer IDs do not remain in the RGB instance buffer");
  camera.position.x += .2;
  assert.throws(capture, /camera changed/);
  camera.position.x -= .2;
  view.world.tick++;
  assert.throws(capture, /before preparing the frame/);
  view.world.tick--;
  batch.instanceMatrix.array[12] += .125;
  assert.throws(capture, /proxy slot does not match/);
  assert.deepEqual(batch.instanceColor.array, rgbPalette);
  assert.equal(renderer.getRenderTarget(), initialTarget);
  labeler.dispose();

  const limited = createMetroVisionHoldoutLabeler(renderer, { maxActors: 1 });
  t.after(() => limited.dispose());
  limited.track(view);
  prepare(populate);
  assert.throws(() => limited.capture({ view, camera, width: 32, height: 32 }), /capacity exceeded/);
  assert.equal(renderer.getRenderTarget(), initialTarget);
  assert.deepEqual(batch.instanceColor.array, rgbPalette, "overflow must restore all original instance colors");
});
