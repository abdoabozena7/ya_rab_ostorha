import * as THREE from "three";
import { mergeGeometries } from "three/addons/utils/BufferGeometryUtils.js";
import { createSuvModel } from "./suv-model.js";
import { MetroSilhouettes } from "./world-view.js";
import { CEL_PALETTE } from "./cel-art-direction.js";
import {
  applyCelMaterial,
  applyCelHierarchy,
  getInvertedHullOutlineMaterial,
} from "./cel-shader.js";

const colors = Object.freeze({
  escaped: CEL_PALETTE.routeRibbonMint,
  busted: CEL_PALETTE.taxiGoldenYellow,
  wrecked: CEL_PALETTE.policeStrobeRed,
  timeout: CEL_PALETTE.egoTrajectoryCyan,
});
const DEFAULT_GHOST_COLOR = CEL_PALETTE.suvHeroBody;

export const PERSPECTIVE_GHOST_CAP = 12;

function playbackSuv() {
  const { root, resources } = createSuvModel();
  root.updateMatrixWorld(true);
  const pieces = [];
  const hsl = { h: 0, s: 0, l: 0 };
  const darkTrimRgb = [
    Math.min(1, CEL_PALETTE.shadowNavyRgb[0] * 1.65 + 0.04),
    Math.min(1, CEL_PALETTE.shadowNavyRgb[1] * 1.65 + 0.05),
    Math.min(1, CEL_PALETTE.shadowNavyRgb[2] * 1.55 + 0.08),
  ];

  root.traverseVisible((part) => {
    if (
      !part.isMesh ||
      !part.geometry?.attributes.position ||
      /interior|seat|dashboard|sensor|telemetry|pedal|label/.test(part.name) ||
      part.userData?.isCelOutline
    ) {
      return;
    }
    const mesh = part.geometry.index ? part.geometry.toNonIndexed() : part.geometry.clone();
    if (!mesh.attributes.normal) {
      mesh.computeVertexNormals();
    }
    mesh.applyMatrix4(part.matrixWorld);
    mesh.normalizeNormals();
    for (const name of Object.keys(mesh.attributes)) {
      if (name !== "position" && name !== "normal") mesh.deleteAttribute(name);
    }

    const matColor = part.material?.color ?? new THREE.Color(0xdce4ee);
    matColor.getHSL(hsl);
    const emissivePop = (part.material?.emissiveIntensity ?? 0) > 0.4;
    let r = 1;
    let g = 1;
    let b = 1;
    if (emissivePop) {
      [r, g, b] = CEL_PALETTE.highlightIvoryRgb;
    } else if (hsl.l < 0.20) {
      [r, g, b] = darkTrimRgb;
    } else if (hsl.l < 0.52) {
      const lift = Math.min(1, 0.56 + hsl.l * 0.72);
      r = lift * 0.92;
      g = lift * 0.96;
      b = Math.min(1, lift * 1.06);
    }

    const vertCount = mesh.attributes.position.count;
    const values = new Float32Array(vertCount * 3);
    for (let idx = 0; idx < vertCount; idx++) {
      const base = idx * 3;
      values[base] = r;
      values[base + 1] = g;
      values[base + 2] = b;
    }
    mesh.setAttribute("color", new THREE.BufferAttribute(values, 3));
    pieces.push(mesh);
  });

  const result = mergeGeometries(pieces);
  for (const piece of pieces) piece.dispose();
  for (const collection of Object.values(resources)) {
    for (const resource of collection) resource.dispose();
  }
  return result;
}

function buildGhostPathRibbon(trajectory, elevAt, phaseHex, isLead = false) {
  const waypoints = [];
  if (Array.isArray(trajectory)) {
    for (const sample of trajectory) {
      if (!Array.isArray(sample) || sample.length < 3) continue;
      const x = Number(sample[1]);
      const z = Number(sample[2]);
      if (!Number.isFinite(x) || !Number.isFinite(z)) continue;
      const prev = waypoints[waypoints.length - 1];
      if (prev && Math.hypot(x - prev.x, z - prev.z) < 0.08) continue;
      const y = 0.145 + (elevAt ? elevAt(x, z) : 0) + (isLead ? 0.012 : 0);
      waypoints.push(new THREE.Vector3(x, y, z));
    }
  }

  const coreColor = new THREE.Color(phaseHex);
  if (isLead) {
    coreColor.lerp(new THREE.Color(CEL_PALETTE.skySunCoreWhite), 0.22);
  }
  const inkColor = new THREE.Color(CEL_PALETTE.inkOutlineHex);

  if (waypoints.length < 2) {
    const fallbackPoints = waypoints.length === 1 ? [waypoints[0], waypoints[0].clone()] : [];
    return new THREE.Line(
      new THREE.BufferGeometry().setFromPoints(fallbackPoints),
      new THREE.LineBasicMaterial({
        color: coreColor,
        transparent: true,
        opacity: isLead ? 0.92 : 0.78,
      }),
    );
  }

  // Stylized graphic-novel ground ribbon: crisp dark-navy ink borders framing vibrant cel core
  const halfWidth = isLead ? 0.32 : 0.23;
  const innerWidth = halfWidth * 0.68;
  const count = waypoints.length;
  const positions = new Float32Array(count * 4 * 3);
  const vertColors = new Float32Array(count * 4 * 3);
  const indices = [];
  const tangent = new THREE.Vector3();

  for (let i = 0; i < count; i++) {
    const curr = waypoints[i];
    if (i === 0) {
      tangent.subVectors(waypoints[1], curr);
    } else if (i === count - 1) {
      tangent.subVectors(curr, waypoints[i - 1]);
    } else {
      tangent.subVectors(waypoints[i + 1], waypoints[i - 1]);
    }
    tangent.y = 0;
    if (tangent.lengthSq() < 1e-6) {
      tangent.set(0, 0, 1);
    } else {
      tangent.normalize();
    }
    const perpX = -tangent.z;
    const perpZ = tangent.x;

    const offsets = [-halfWidth, -innerWidth, innerWidth, halfWidth];
    const paletteStops = [inkColor, coreColor, coreColor, inkColor];
    const fadeTail = Math.min(1, 0.55 + 0.45 * (i / Math.max(count - 1, 1)));

    for (let k = 0; k < 4; k++) {
      const vIdx = (i * 4 + k) * 3;
      positions[vIdx] = curr.x + perpX * offsets[k];
      positions[vIdx + 1] = curr.y;
      positions[vIdx + 2] = curr.z + perpZ * offsets[k];

      const stop = paletteStops[k];
      vertColors[vIdx] = stop.r * fadeTail;
      vertColors[vIdx + 1] = stop.g * fadeTail;
      vertColors[vIdx + 2] = stop.b * fadeTail;
    }

    if (i < count - 1) {
      const rowA = i * 4;
      const rowB = (i + 1) * 4;
      for (let strip = 0; strip < 3; strip++) {
        const a0 = rowA + strip;
        const a1 = rowA + strip + 1;
        const b0 = rowB + strip;
        const b1 = rowB + strip + 1;
        indices.push(a0, b0, a1, a1, b0, b1);
      }
    }
  }

  const ribbonGeo = new THREE.BufferGeometry();
  ribbonGeo.setAttribute("position", new THREE.BufferAttribute(positions, 3));
  ribbonGeo.setAttribute("color", new THREE.BufferAttribute(vertColors, 3));
  ribbonGeo.setIndex(indices);

  const ribbonMat = new THREE.MeshBasicMaterial({
    vertexColors: true,
    side: THREE.DoubleSide,
    transparent: true,
    opacity: isLead ? 0.92 : 0.78,
    depthWrite: false,
    polygonOffset: true,
    polygonOffsetFactor: -2,
    polygonOffsetUnits: -2,
  });

  const ribbonMesh = new THREE.Mesh(ribbonGeo, ribbonMat);
  ribbonMesh.name = isLead ? "pako-ghost-ribbon-lead" : "pako-ghost-ribbon";
  ribbonMesh.frustumCulled = false;
  return ribbonMesh;
}

export function createPakoPerspective() {
  const camera = new THREE.PerspectiveCamera(62, 1, 0.2, 430);
  const ghosts = new THREE.Group();
  const trace = new THREE.Group();
  const surroundings = new MetroSilhouettes(ghosts, { markPatrols: true });
  applyCelHierarchy(ghosts, { rimStrength: 0.28, creaseInk: 0.44, shadowDepth: 0.56 });

  // Dedicated stylized anime cel lighting rig scoped exclusively to the ghost replay group
  const replayHemiLight = new THREE.HemisphereLight(
    CEL_PALETTE.hemiSkyCyan,
    CEL_PALETTE.hemiGroundNavy,
    0.58,
  );
  replayHemiLight.name = "pako-ghost-cel-hemi";
  const replayKeyLight = new THREE.PointLight(CEL_PALETTE.sunKeyColor, 2.8, 36, 1.8);
  replayKeyLight.name = "pako-ghost-cel-key";
  const replayRimLight = new THREE.PointLight(CEL_PALETTE.rimElectricCyan, 1.4, 28, 1.8);
  replayRimLight.name = "pako-ghost-cel-rim";

  const lookAt = new THREE.Vector3();
  const behind = new THREE.Vector3();
  ghosts.name = "pako-recorded-ghosts";
  ghosts.add(trace, replayHemiLight, replayKeyLight, replayRimLight);

  let geometry;
  let previousKey = "";
  let previousView;
  let previousWidth;
  let previousHeight;
  const meshes = [];
  const outlineMat = getInvertedHullOutlineMaterial({
    thickness: 0.022,
    color: CEL_PALETTE.inkOutlineHex,
  });

  function draw(renderer, city, preview, width, height) {
    const { items, focused, actorFrame } = preview;
    if (!geometry) geometry = playbackSuv();
    while (meshes.length < items.length) {
      const material = applyCelMaterial(
        new THREE.MeshStandardMaterial({
          vertexColors: true,
          roughness: 0.34,
          metalness: 0.12,
          transparent: true,
          depthWrite: false,
        }),
        {
          rimStrength: 0.36,
          creaseInk: 0.50,
          shadowDepth: 0.58,
        },
      );
      const mesh = new THREE.Mesh(geometry, material);
      const outlineMesh = new THREE.Mesh(geometry, outlineMat);
      outlineMesh.name = "pako-ghost-cel-outline";
      outlineMesh.castShadow = false;
      outlineMesh.receiveShadow = false;
      mesh.add(outlineMesh);
      mesh.userData.celOutlineMesh = outlineMesh;
      meshes.push(mesh);
      ghosts.add(mesh);
    }

    const elevAt = city.world?.terrainElevationAt;
    const selected = [];
    for (const [i, mesh] of meshes.entries()) {
      const entry = items[i];
      mesh.visible = Boolean(entry);
      if (!entry) continue;
      const [, x, z, , heading] = entry.pose;
      const elev = elevAt ? elevAt(x, z) : 0;
      mesh.position.set(x, 0.12 + elev + (actorFrame?.rise ?? 0), z);
      mesh.rotation.y = heading;

      const phaseHex = colors[entry.phase] ?? DEFAULT_GHOST_COLOR;
      mesh.material.color.setHex(phaseHex);
      mesh.material.emissive.setHex(phaseHex);
      mesh.material.emissiveIntensity = focused ? 0.10 : 0.24;
      mesh.material.opacity = focused ? 1 : 0.42;
      if (mesh.userData.celOutlineMesh) {
        mesh.userData.celOutlineMesh.visible = Boolean(focused || i === 0);
      }
      if (mesh.material.depthWrite !== focused) {
        mesh.material.depthWrite = focused;
        mesh.material.transparent = !focused;
        mesh.material.needsUpdate = true;
      }
      selected.push({ id: entry.id, x, z, heading });
    }

    const key = items.map((entry) => `${entry.id}:${entry.phase ?? ""}`).join("|");
    if (previousKey !== key) {
      while (trace.children.length) {
        const line = trace.children[0];
        trace.remove(line);
        line.geometry.dispose();
        line.material.dispose();
      }
      for (const [idx, entry] of items.entries()) {
        const phaseHex = colors[entry.phase] ?? DEFAULT_GHOST_COLOR;
        trace.add(buildGhostPathRibbon(entry.trajectory, elevAt, phaseHex, idx === 0));
      }
      previousKey = key;
    }

    surroundings.begin();
    const recordedActors = actorFrame && { pedestrians: 0, patrols: 0, traffic: 0, examples: {} };
    if (actorFrame) {
      for (const actor of actorFrame.actors) {
        const { x, z, heading } = actor;
        const person = actor.type === "pedestrian";
        const group = person
          ? "pedestrians"
          : actor.pursuitRole === "police"
            ? "patrols"
            : "traffic";
        const vElev = !person && elevAt ? elevAt(x, z) : 0;
        surroundings.put(
          actor,
          x,
          person ? city.metroGroundHeight(x, z) : 0.12 + vElev + (actor.y ?? 0),
          z,
          heading,
        );
        recordedActors[group]++;
        recordedActors.examples[group] ??= { id: actor.id, x, z };
      }
    }
    surroundings.end();

    const lead = meshes[0].position;
    const heading = items[0].pose[4];
    behind.set(Math.sin(heading), 0, Math.cos(heading));
    lookAt.copy(lead).addScaledVector(behind, 4.4);
    lookAt.y += 0.85;

    replayKeyLight.position.set(lead.x + behind.z * 2.2, lead.y + 7.4, lead.z - behind.x * 2.2);
    replayRimLight.position.set(lead.x - behind.x * 6.5, lead.y + 3.6, lead.z - behind.z * 6.5);

    if (width !== previousWidth || height !== previousHeight) {
      previousWidth = width;
      previousHeight = height;
      camera.aspect = width / height;
      // Keep the replay car above the bottom-docked Lab panel on narrow screens.
      if (width <= 650) camera.setViewOffset(width, height, 0, 0.18 * height, width, height);
      else camera.clearViewOffset();
    }
    camera.position.copy(lead).addScaledVector(behind, -13);
    camera.position.x += behind.z * 4.2;
    camera.position.z -= behind.x * 4.2;
    camera.position.y += 6.8;
    camera.lookAt(lookAt);
    city.egyptStreets.updateResidency?.([camera.position, lead], lookAt);
    if (previousView !== city) {
      renderer.shadowMap.needsUpdate = true;
      previousView = city;
    }
    const hidden = city.scene.children.filter(
      (root) => root.visible && !city.metroPlaybackBackdrop.has(root),
    );
    for (const root of hidden) root.visible = false;
    const surfFx = city.streetSurfaces?.fxGroup;
    const surfFxVis = surfFx?.visible;
    if (surfFx) surfFx.visible = false;
    city.scene.add(ghosts);
    ghosts.updateMatrixWorld(true);
    try {
      renderer.render(city.scene, camera);
    } finally {
      city.scene.remove(ghosts);
      if (surfFx) surfFx.visible = surfFxVis;
      for (const root of hidden) root.visible = true;
    }
    return {
      source: "recorded Metro playback",
      tick: preview.tick,
      count: selected.length,
      selected,
      ...(recordedActors && { recordedActors }),
    };
  }
  return { draw };
}
