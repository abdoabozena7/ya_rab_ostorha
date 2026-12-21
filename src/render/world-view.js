import * as THREE from "three";
import { GLTFLoader } from "three/addons/loaders/GLTFLoader.js";
import { RGBELoader } from "three/addons/loaders/RGBELoader.js";
import { clone } from "three/addons/utils/SkeletonUtils.js";
import { mergeGeometries } from "three/addons/utils/BufferGeometryUtils.js";
import {
  angleDelta, interpolate, isDiagonalRoad, pointOnRoad, roadFrame, roadRect,
} from "../core/geometry.js";
import { avenueCrossings } from "../core/district-behavior.js";
import { addPlaceSigns } from "./place-signs.js";
import { createPlayerVehicle } from "./player-vehicle.js";
import { createEgyptStreetLayer, usesCityV4StreetFinish } from "./egypt-streets.js";
import { createCityPropsView } from "./city-props-view.js";
import { CITY_PROP_PROFILE } from "../core/city-props.js";
import { createPedestrianBody } from "../core/pedestrian-body.js";
import { createPedestrianRig } from "./pedestrian-rig.js";
import { createDistrictProps } from "./district-props.js";
import { createPursuitView } from "./pursuit-view.js";
import { createCrashEffects } from "./crash-effects.js";
import { createCinematicRoadTextures, createStreetSurfacesView } from "./street-surfaces-view.js";
import { createMetroMaterialDetail } from "./metro-material-detail.js";
import { buildTerrainRoadParts } from "./elevated-roads.js";
import { terrainGradientAt } from "../core/city-surfaces.js";
import { FLYOVER_WALL } from "../core/city-flyover.js";
import { getActorImpactReaction } from "../core/wheel-interaction-physics.js";
import { applyPedestrianImpact } from "./pedestrian-impact.js";
import { getPatrolVisualDamage } from "../core/pursuit-world.js";
import { integrateVehicle } from "../core/vehicle.js";
import { getDriverTrajectoryPreview } from "../core/driver/unified-driver.js";
import {
  applyTrafficCrashDamage,
  createUnifiedTrafficModel,
  disposeUnifiedTrafficModel,
  unifiedTrafficAppearanceKey,
} from "./unified-traffic-model.js";
import {
  CEL_PALETTE,
  DRIVE_PALETTE,
  DRIVE_STYLE_ID,
  DEFAULT_DRIVE_CANDIDATE_ID,
  getDriveCandidate,
} from "./cel-art-direction.js";
import {
  applyCelMaterial,
  applyCelHierarchy,
  applyDriveCandidateToShaderUniforms,
  CEL_GLOBAL_UNIFORMS,
  setCelSensorCleanMode,
  setNoirWeatherUniforms,
  updateNoirCameraUniform,
  updateNoirPracticalLights,
} from "./cel-shader.js";
import { createCelAnimationSystem } from "./cel-animation.js";
import { createCairoSkylineLandmarks } from "./cairo-skyline-landmarks.js";
import { createCairoStreetStorytelling } from "./cairo-street-storytelling.js";
import { createCairoRainAtmosphere } from "./cairo-rain-atmosphere.js";

const noPick = () => {};
function queryDriverTrajectoryPreview(player) {
  return typeof getDriverTrajectoryPreview === "function" ? getDriverTrajectoryPreview(player) : null;
}

function readPointXZ(pt) {
  if (!pt) return null;
  if (Array.isArray(pt)) {
    const [x, z] = pt;
    return Number.isFinite(x) && Number.isFinite(z) ? { x, z } : null;
  }
  const x = pt.x ?? pt.xM;
  const z = pt.z ?? pt.zM;
  return Number.isFinite(x) && Number.isFinite(z) ? { x, z } : null;
}

function polylineArcLengthM(points) {
  if (!Array.isArray(points) || points.length < 2) return 0;
  let total = 0;
  let prev = null;
  for (let i = 0; i < points.length; i++) {
    const pt = readPointXZ(points[i]);
    if (!pt) continue;
    if (prev) total += Math.hypot(pt.x - prev.x, pt.z - prev.z);
    prev = pt;
  }
  return total;
}

function computeChaosVehicleArc(v) {
  const vSpeed = Number.isFinite(v.signedSpeed) ? v.signedSpeed : (v.speed ?? 0);
  if (Math.abs(vSpeed) < 0.4) return null;
  const dirSign = vSpeed < 0 ? -1 : 1;
  const vLen = v.length ?? 4.2;
  const bumperOffset = dirSign * (vLen * 0.5 + 0.12);
  const wheelbase = v.spec?.wheelbase ?? 2.6;
  const maxSteer = v.spec?.maxSteer ?? 0.56;
  const baseSpec = v.spec && typeof v.spec === "object" ? v.spec : {};
  const probe = {
    type: "vehicle",
    x: v.x ?? 0,
    z: v.z ?? 0,
    heading: v.heading ?? 0,
    speed: vSpeed,
    steer: v.steer ?? 0,
    maxSpeed: Math.max(v.maxSpeed ?? 24, Math.abs(vSpeed) + 1),
    width: v.width ?? 1.85,
    length: vLen,
    spec: {
      ...baseSpec,
      cityIntegrity: undefined,
      realisticDynamics: false,
      ...(vSpeed < 0
        ? { reverseSpeed: Math.max(baseSpec.reverseSpeed ?? 3.0, Math.abs(vSpeed) + 1) }
        : {}),
    },
  };
  const path = Array.isArray(v.path) && v.path.length >= 2 ? v.path : null;
  let pathCursor = Math.max(0, Math.min((path?.length ?? 1) - 1, v.cursor ?? 0));
  const pts = [{
    x: probe.x + Math.sin(probe.heading) * bumperOffset,
    z: probe.z + Math.cos(probe.heading) * bumperOffset,
  }];
  const stepDt = 0.2;
  for (let step = 0; step < 9; step++) {
    let targetSteer = probe.steer;
    if (path && dirSign > 0 && Math.abs(v.steer ?? 0) < 0.02) {
      while (pathCursor + 1 < path.length) {
        const dp = readPointXZ(path[pathCursor]);
        if (!dp || Math.hypot(dp.x - probe.x, dp.z - probe.z) >= 7.5) break;
        pathCursor++;
      }
      const aimPt = readPointXZ(path[pathCursor]);
      if (aimPt) {
        const dx = aimPt.x - probe.x;
        const dz = aimPt.z - probe.z;
        const dist = Math.hypot(dx, dz);
        if (dist > 0.5) {
          const desiredHeading = Math.atan2(dx, dz);
          const alpha = angleDelta(desiredHeading, probe.heading);
          targetSteer = Math.max(
            -maxSteer,
            Math.min(maxSteer, Math.atan2(2 * wheelbase * Math.sin(alpha), Math.max(5.5, dist))),
          );
        }
      }
    }
    integrateVehicle(probe, { steer: targetSteer, targetSpeed: vSpeed }, stepDt, probe);
    pts.push({
      x: probe.x + Math.sin(probe.heading) * bumperOffset,
      z: probe.z + Math.cos(probe.heading) * bumperOffset,
    });
  }
  return polylineArcLengthM(pts) >= 2.5 ? pts : null;
}

const chaosEventActorIds = new Set();
const chaosCandidatePool = [];
const chaosCandidates = [];
const chaosArcs = [];

function collectStreetChaosHazards(world, px, pz) {
  const chaos = world?.streetChaos;
  if (!chaos?.active) {
    chaosArcs.length = 0;
    return chaosArcs;
  }
  if (Array.isArray(chaos.hazardTrajectories) && chaos.hazardTrajectories.length > 0) {
    return chaos.hazardTrajectories;
  }
  const eventActorIds = chaosEventActorIds;
  eventActorIds.clear();
  if (Array.isArray(chaos.events)) {
    for (const evt of chaos.events) {
      if (Array.isArray(evt?.actorIds)) {
        for (const id of evt.actorIds) eventActorIds.add(id);
      }
    }
  }
  const managedSet = chaos.managed instanceof Set ? chaos.managed : null;
  const crashedSet = chaos.crashed instanceof Set ? chaos.crashed : null;
  const accidentIds = Array.isArray(chaos.accidentActorIds) ? chaos.accidentActorIds : [];
  const truckList = Array.isArray(chaos.trucks) ? chaos.trucks : [];

  const candidates = chaosCandidates;
  candidates.length = 0;
  let used = 0;
  for (const v of world.actors ?? []) {
    if (!v || v === world.player || v.type !== "vehicle") continue;
    const vSpeed = Number.isFinite(v.signedSpeed) ? v.signedSpeed : (v.speed ?? 0);
    if (Math.abs(vSpeed) < 0.4) continue;
    if (crashedSet?.has(v)) continue;
    if (accidentIds.includes(v.id) && Math.abs(vSpeed) < 1.5) continue;
    const dist = Math.hypot((v.x ?? 0) - px, (v.z ?? 0) - pz);
    if (dist > 72) continue;
    const idStr = String(v.id ?? "");
    const isManeuver = Boolean(
      managedSet?.has(v) ||
        eventActorIds.has(v.id) ||
        idStr.startsWith("chaos-event-") ||
        v.chaosManeuver,
    );
    const isTruck = Boolean(
      truckList.includes(v) || v.kind === "truck" || idStr.startsWith("chaos-truck-"),
    );
    const tier = isManeuver ? 0 : isTruck ? 1 : 2;
    const entry = chaosCandidatePool[used] ??= { v: null, tier: 0, dist: 0 };
    entry.v = v; entry.tier = tier; entry.dist = dist;
    candidates.push(entry);
    used++;
  }
  candidates.sort((a, b) => a.tier - b.tier || a.dist - b.dist);

  const arcs = chaosArcs;
  arcs.length = 0;
  for (let i = 0; i < candidates.length && arcs.length < 3; i++) {
    const arc = computeChaosVehicleArc(candidates[i].v);
    if (arc) arcs.push(arc);
  }
  for (let i = 0; i < used; i++) chaosCandidatePool[i].v = null;
  return arcs;
}

function buildGroundRibbonGeometry(points, {
  width = 0.42,
  stepM = 1.4,
  maxLengthM = 140,
  clearanceM = 0.165,
  elevationAt = null,
  fadeLeadM = 0,
} = {}) {
  if (!Array.isArray(points) || points.length < 2) return null;
  const samples = [];
  let totalLen = 0;
  let prev = null;
  for (let i = 0; i < points.length; i++) {
    const cur = readPointXZ(points[i]);
    if (!cur) continue;
    if (!prev) {
      samples.push({ x: cur.x, z: cur.z, dist: 0 });
      prev = cur;
      continue;
    }
    const dx = cur.x - prev.x;
    const dz = cur.z - prev.z;
    const segLen = Math.hypot(dx, dz);
    if (segLen < 0.025) continue;
    const remain = maxLengthM - totalLen;
    if (remain <= 0.01) break;
    const clampRatio = segLen > remain ? remain / segLen : 1;
    const endX = prev.x + dx * clampRatio;
    const endZ = prev.z + dz * clampRatio;
    const usedLen = segLen * clampRatio;
    const subSteps = Math.max(1, Math.ceil(usedLen / stepM));
    for (let k = 1; k <= subSteps; k++) {
      const u = k / subSteps;
      samples.push({
        x: prev.x + (endX - prev.x) * u,
        z: prev.z + (endZ - prev.z) * u,
        dist: totalLen + usedLen * u,
      });
    }
    totalLen += usedLen;
    prev = { x: endX, z: endZ };
    if (clampRatio < 1) break;
  }
  const n = samples.length;
  if (n < 2) return null;

  const positions = new Float32Array(n * 6);
  const alphas = fadeLeadM > 0 ? new Float32Array(n * 2) : null;
  const indexCount = (n - 1) * 6;
  const indices = n * 2 > 65535 ? new Uint32Array(indexCount) : new Uint16Array(indexCount);
  const halfBase = width * 0.5;

  for (let i = 0; i < n; i++) {
    const p = samples[i];
    let tx = 0, tz = 1;
    let segNx = -1, segNz = 0;
    if (i === 0) {
      const dx = samples[1].x - p.x, dz = samples[1].z - p.z;
      const d = Math.hypot(dx, dz) || 1;
      tx = dx / d; tz = dz / d;
      segNx = -tz; segNz = tx;
    } else if (i === n - 1) {
      const dx = p.x - samples[i - 1].x, dz = p.z - samples[i - 1].z;
      const d = Math.hypot(dx, dz) || 1;
      tx = dx / d; tz = dz / d;
      segNx = -tz; segNz = tx;
    } else {
      const dx0 = p.x - samples[i - 1].x, dz0 = p.z - samples[i - 1].z;
      const d0 = Math.hypot(dx0, dz0) || 1;
      const u0x = dx0 / d0, u0z = dz0 / d0;
      const dx1 = samples[i + 1].x - p.x, dz1 = samples[i + 1].z - p.z;
      const d1 = Math.hypot(dx1, dz1) || 1;
      const u1x = dx1 / d1, u1z = dz1 / d1;
      segNx = -u1z; segNz = u1x;
      const sx = u0x + u1x, sz = u0z + u1z;
      const sd = Math.hypot(sx, sz);
      if (sd > 1e-4) {
        tx = sx / sd; tz = sz / sd;
      } else {
        tx = u1x; tz = u1z;
      }
    }
    const nx = -tz, nz = tx;
    const miterCos = Math.max(0.72, Math.abs(nx * segNx + nz * segNz));
    const halfW = halfBase / miterCos;
    const lx = p.x - nx * halfW, lz = p.z - nz * halfW;
    const rx = p.x + nx * halfW, rz = p.z + nz * halfW;
    const eC = elevationAt ? elevationAt(p.x, p.z) : 0;
    const eL = elevationAt ? Math.max(elevationAt(lx, lz), eC - 0.04) : 0;
    const eR = elevationAt ? Math.max(elevationAt(rx, rz), eC - 0.04) : 0;
    const base = i * 6;
    positions[base] = lx;
    positions[base + 1] = clearanceM + eL;
    positions[base + 2] = lz;
    positions[base + 3] = rx;
    positions[base + 4] = clearanceM + eR;
    positions[base + 5] = rz;
    if (alphas) {
      const a = THREE.MathUtils.smoothstep(p.dist, 0, fadeLeadM);
      alphas[i * 2] = a;
      alphas[i * 2 + 1] = a;
    }
  }

  let ptr = 0;
  for (let i = 0; i < n - 1; i++) {
    const v0 = i * 2;
    const v1 = v0 + 1;
    const v2 = v0 + 2;
    const v3 = v0 + 3;
    indices[ptr++] = v0;
    indices[ptr++] = v2;
    indices[ptr++] = v1;
    indices[ptr++] = v1;
    indices[ptr++] = v2;
    indices[ptr++] = v3;
  }

  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute("position", new THREE.BufferAttribute(positions, 3));
  if (alphas) {
    geometry.setAttribute("aRibbonAlpha", new THREE.BufferAttribute(alphas, 1));
  }
  geometry.setIndex(new THREE.BufferAttribute(indices, 1));
  geometry.computeBoundingSphere();
  return geometry;
}

const templates = new Map(),
  loader = new GLTFLoader();
const textureLoader = new THREE.TextureLoader();
const CITY_V4_SURFACE = {
  road: { base: CEL_PALETTE.asphaltDeepNavySlate, mapTint: 0xadc9ef, relief: .32 },
  pavement: { base: CEL_PALETTE.sidewalkWarmSandstone, mapTint: 0xf4e8d2, relief: .38 },
  ground: CEL_PALETTE.groundDistantCobaltSlate,
};
let streetLighting;
const trafficColors = [...CEL_PALETTE.trafficPaletteHex];
const METRO_NEAR_M = 42, METRO_RELEASE_M = 51;
const METRO_PERSON_NEAR_M = 22, METRO_PERSON_RELEASE_M = 28;
// Detailed skinned pedestrians while the car is fast or chased: the rest use the 1-draw silhouette batch.
const FAST_PERSON_NEAR_M = 26, FAST_PERSON_RELEASE_M = 32;
const MAX_FAST_CROWD_RIGS = 10;
// Ordinary ambient and parked cars while the player is fast or chased (full-model enter / release radius).
const FAST_VEHICLE_NEAR_M = 28, FAST_VEHICLE_RELEASE_M = 35;
// The same ordinary cars during an active pursuit, where the chase camera and patrols own the view.
const PURSUIT_VEHICLE_NEAR_M = 22, PURSUIT_VEHICLE_RELEASE_M = 28;
export const PEDESTRIAN_ANIM_LOD_M = 75;
export const PEDESTRIAN_CULL_LOD_M = 135;
const PEDESTRIAN_ANIM_LOD_SQ = PEDESTRIAN_ANIM_LOD_M * PEDESTRIAN_ANIM_LOD_M;
const PEDESTRIAN_CULL_LOD_SQ = PEDESTRIAN_CULL_LOD_M * PEDESTRIAN_CULL_LOD_M;
const SUN_OFFSET = new THREE.Vector3(-88, 92, -58);
const SUN_RIGHT = new THREE.Vector3(58, 0, -88).normalize();
const SUN_UP = new THREE.Vector3().crossVectors(SUN_OFFSET.clone().normalize(), SUN_RIGHT).normalize();
const SUN_OFFSET_V5 = new THREE.Vector3(-114, 58, -70);
const SUN_RIGHT_V5 = new THREE.Vector3(70, 0, -114).normalize();
const SUN_UP_V5 = new THREE.Vector3().crossVectors(SUN_OFFSET_V5.clone().normalize(), SUN_RIGHT_V5).normalize();

function buildAnimeCumulusCloudMesh(sunDir, initialCandidate = getDriveCandidate()) {
  const parts = [];
  const cloudCfg = initialCandidate?.clouds ?? {};
  const litCol = new THREE.Color(cloudCfg.litTop ?? DRIVE_PALETTE.cloudLitWhite);
  const midCol = new THREE.Color(cloudCfg.midtone ?? DRIVE_PALETTE.cloudMidAlabaster);
  const shdCol = new THREE.Color(cloudCfg.underside ?? 0xdfd3c0);
  const rimCol = new THREE.Color(cloudCfg.rim ?? DRIVE_PALETTE.cloudRimGold);
  const tmpCol = new THREE.Color();
  const nrm = new THREE.Vector3();

  const pushCloudLobe = (cx, cy, cz, rx, ry, rz, yaw, alphaScale = 1.0) => {
    const rawGeo = new THREE.IcosahedronGeometry(1, 1);
    const geo = rawGeo.index ? rawGeo.toNonIndexed() : rawGeo;
    if (geo !== rawGeo) rawGeo.dispose();

    const pos = geo.attributes.position;
    const edgeFade = new Float32Array(pos.count);
    for (let i = 0; i < pos.count; i++) {
      const x = pos.getX(i);
      let y = pos.getY(i);
      const z = pos.getZ(i);
      // Thin sheared horizontal #DRIVE stratus wisp (never bulbous UFO discs)
      if (y < -0.04) y = -0.04 + (y + 0.04) * 0.08;
      else y *= 0.62;
      const radial = Math.min(1, Math.hypot(x * 0.85, z * 0.72));
      edgeFade[i] = alphaScale * (1.0 - radial * 0.42) * THREE.MathUtils.clamp(0.68 + y * 0.55, 0.42, 1.0);
      pos.setXYZ(i, x * rx, y * ry, z * rz);
    }
    geo.rotateY(yaw);
    geo.computeVertexNormals();

    const normals = geo.attributes.normal;
    const colors = new Float32Array(pos.count * 3);
    const weights = new Float32Array(pos.count * 4);
    const dirToCloud = new THREE.Vector3(cx, cy * 0.18, cz).normalize();
    const sunward = Math.max(0, dirToCloud.dot(sunDir));

    for (let i = 0; i < pos.count; i += 3) {
      nrm.set(normals.getX(i), normals.getY(i), normals.getZ(i)).normalize();
      const lightVal = nrm.y * 0.72 + Math.max(0, nrm.dot(sunDir)) * 0.42;
      let wLit = 0;
      let wMid = 0;
      let wUnder = 0;
      let wRim = 0;

      if (lightVal > 0.28) {
        wRim = sunward > 0.22 && lightVal > 0.54 ? Math.min(0.42, sunward * 0.40) : 0;
        wLit = 1 - wRim;
        tmpCol.copy(litCol);
        if (wRim > 0) tmpCol.lerp(rimCol, wRim);
      } else if (lightVal > -0.08) {
        wMid = 1;
        tmpCol.copy(midCol);
      } else {
        wUnder = 0.65;
        wMid = 0.35;
        tmpCol.copy(midCol).lerp(shdCol, 0.65);
      }

      for (let v = 0; v < 3; v++) {
        const idx = i + v;
        colors[idx * 3] = tmpCol.r;
        colors[idx * 3 + 1] = tmpCol.g;
        colors[idx * 3 + 2] = tmpCol.b;
        weights[idx * 4] = wLit;
        weights[idx * 4 + 1] = wMid;
        weights[idx * 4 + 2] = wUnder;
        weights[idx * 4 + 3] = wRim;
      }
    }
    geo.setAttribute("color", new THREE.BufferAttribute(colors, 3));
    geo.setAttribute("aCloudWeights", new THREE.BufferAttribute(weights, 4));
    geo.setAttribute("aCloudFade", new THREE.BufferAttribute(edgeFade, 1));
    geo.translate(cx, cy, cz);
    parts.push(geo);
  };

  // High-altitude flattened #DRIVE stratus wisps (baseY = 220..340m, dist = 695..790m)
  // floating gently in the upper sky well above 55m Cairo apartment towers.
  const clusterCount = 10;
  for (let c = 0; c < clusterCount; c++) {
    const baseAngle = (c / clusterCount) * Math.PI * 2 + detailNoise(c, 11) * 0.28;
    const dist = 695 + detailNoise(c, 23) * 95;
    const baseY = 220 + detailNoise(c, 37) * 120;
    const cx = Math.cos(baseAngle) * dist;
    const cz = Math.sin(baseAngle) * dist;
    const tangX = -Math.sin(baseAngle);
    const tangZ = Math.cos(baseAngle);
    const bankYaw = Math.atan2(tangX, tangZ);
    const scale = 0.92 + detailNoise(c, 53) * 0.42;

    pushCloudLobe(cx, baseY, cz, 28 * scale, 4.2 * scale, 138 * scale, bankYaw, 1.0);
    pushCloudLobe(
      cx + tangX * 86 * scale,
      baseY - 3 * scale,
      cz + tangZ * 86 * scale,
      22 * scale,
      3.1 * scale,
      96 * scale,
      bankYaw + 0.08,
      0.76,
    );
    pushCloudLobe(
      cx - tangX * 82 * scale,
      baseY + 4 * scale,
      cz - tangZ * 82 * scale,
      20 * scale,
      2.9 * scale,
      90 * scale,
      bankYaw - 0.07,
      0.72,
    );
  }

  const merged = mergeGeometries(parts);
  for (const p of parts) p.dispose();

  const cloudUniforms = {
    uCelTime: CEL_GLOBAL_UNIFORMS.uCelTime,
    uCelSensorClean: CEL_GLOBAL_UNIFORMS.uCelSensorClean,
    uCloudLitTop: { value: litCol.clone() },
    uCloudMidtone: { value: midCol.clone() },
    uCloudUnderside: { value: shdCol.clone() },
    uCloudRim: { value: rimCol.clone() },
  };

  const mat = new THREE.MeshBasicMaterial({
    name: "cairo-anime-clouds-mat",
    vertexColors: true,
    transparent: true,
    opacity: 0.05,
    fog: false,
    depthWrite: false,
    toneMapped: false,
  });
  mat.customProgramCacheKey = () => "cairo-drive-lowpoly-clouds-v3";
  mat.onBeforeCompile = (shader) => {
    shader.uniforms.uCelTime = cloudUniforms.uCelTime;
    shader.uniforms.uCelSensorClean = cloudUniforms.uCelSensorClean;
    shader.uniforms.uCloudLitTop = cloudUniforms.uCloudLitTop;
    shader.uniforms.uCloudMidtone = cloudUniforms.uCloudMidtone;
    shader.uniforms.uCloudUnderside = cloudUniforms.uCloudUnderside;
    shader.uniforms.uCloudRim = cloudUniforms.uCloudRim;
    shader.vertexShader = shader.vertexShader
      .replace(
        "#include <common>",
        `#include <common>
        attribute vec4 aCloudWeights;
        attribute float aCloudFade;
        varying vec4 vCloudWeights;
        varying float vCloudFade;
        uniform float uCelTime;
        uniform float uCelSensorClean;`,
      )
      .replace(
        "#include <begin_vertex>",
        `#include <begin_vertex>
        vCloudWeights = aCloudWeights;
        vCloudFade = aCloudFade;
        float cloudAngle = uCelSensorClean > 0.5 ? 0.0 : uCelTime * 0.0045;
        float ca = cos(cloudAngle), sa = sin(cloudAngle);
        transformed.xz = mat2(ca, -sa, sa, ca) * transformed.xz;`,
      );
    shader.fragmentShader = shader.fragmentShader
      .replace(
        "#include <common>",
        `#include <common>
        varying vec4 vCloudWeights;
        varying float vCloudFade;
        uniform vec3 uCloudLitTop;
        uniform vec3 uCloudMidtone;
        uniform vec3 uCloudUnderside;
        uniform vec3 uCloudRim;`,
      )
      .replace(
        "#include <color_fragment>",
        `diffuseColor.rgb =
          uCloudLitTop * vCloudWeights.x +
          uCloudMidtone * vCloudWeights.y +
          uCloudUnderside * vCloudWeights.z +
          uCloudRim * vCloudWeights.w;
        diffuseColor.a *= vCloudFade;`,
      );
  };
  const clouds = new THREE.Mesh(merged, mat);
  clouds.name = "cairo-anime-clouds";
  clouds.renderOrder = -9;
  clouds.frustumCulled = false;
  clouds.raycast = noPick;
  clouds.userData.owned = true;
  clouds.userData.cloudUniforms = cloudUniforms;
  return clouds;
}

function createCairoTwilightSkyDome(sunOffset, initialCandidate = getDriveCandidate()) {
  const geo = new THREE.SphereGeometry(860, 32, 24);
  const sunDir = sunOffset.clone().normalize();
  const skyUniforms = {
    uSkyZenith: { value: new THREE.Color(initialCandidate.skyZenith ?? DRIVE_PALETTE.skyZenithAzure) },
    uSkyUpper: { value: new THREE.Color(initialCandidate.skyUpper ?? DRIVE_PALETTE.skyUpperCerulean) },
    uSkyMid: { value: new THREE.Color(initialCandidate.skyMid ?? DRIVE_PALETTE.skyMidAzure) },
    uSkyHorizon: { value: new THREE.Color(initialCandidate.skyHorizon ?? DRIVE_PALETTE.skyHorizonMistWarm) },
    uSkyNadir: { value: new THREE.Color(initialCandidate.skyNadir ?? DRIVE_PALETTE.skyNadirSlate) },
    uSunDiscColor: { value: new THREE.Color(initialCandidate.sunDiscColor ?? initialCandidate.sunDisc ?? DRIVE_PALETTE.skySunDiscWarm) },
    uSunCoreColor: { value: new THREE.Color(initialCandidate.sunCoreColor ?? initialCandidate.sunCore ?? DRIVE_PALETTE.skySunCoreIvory) },
    uMieColor: { value: new THREE.Color(initialCandidate.mieColor ?? 0xf5d9a8) },
    uSunScatter: { value: Number.isFinite(initialCandidate.sunScatter) ? initialCandidate.sunScatter : 0.52 },
    uSunDir: { value: sunDir.clone() },
  };

  const mat = new THREE.ShaderMaterial({
    name: "cairo-twilight-sky-dome-mat",
    uniforms: skyUniforms,
    side: THREE.BackSide,
    fog: false,
    depthWrite: false,
    toneMapped: false,
    vertexShader: /* glsl */ `
      #include <common>
      varying vec3 vSkyWorldDir;
      void main() {
        vSkyWorldDir = position;
        #include <begin_vertex>
        #include <project_vertex>
      }
    `,
    fragmentShader: /* glsl */ `
      #include <common>
      uniform vec3 uSkyZenith;
      uniform vec3 uSkyUpper;
      uniform vec3 uSkyMid;
      uniform vec3 uSkyHorizon;
      uniform vec3 uSkyNadir;
      uniform vec3 uSunDiscColor;
      uniform vec3 uSunCoreColor;
      uniform vec3 uMieColor;
      uniform float uSunScatter;
      uniform vec3 uSunDir;
      varying vec3 vSkyWorldDir;

      void main() {
        vec3 dir = normalize(vSkyWorldDir);
        float y = dir.y;
        vec3 skyCol;
        if (y < 0.0) {
          skyCol = mix(uSkyHorizon, uSkyNadir, smoothstep(0.0, -0.28, y));
        } else if (y < 0.16) {
          skyCol = mix(uSkyHorizon, uSkyMid, smoothstep(0.0, 0.16, y));
        } else if (y < 0.46) {
          skyCol = mix(uSkyMid, uSkyUpper, smoothstep(0.16, 0.46, y));
        } else {
          skyCol = mix(uSkyUpper, uSkyZenith, smoothstep(0.46, 0.92, y));
        }

        // Exponential #DRIVE solar Mie corona, horizon haze & crisp creamy-ivory solar orb around sunOffset
        // Gated smoothly by uSunScatter so 2:00 AM rainy night skies stay coherent deep indigo in all 360° directions!
        vec3 sDir = normalize(uSunDir);
        float sunGate = smoothstep(0.02, 0.24, uSunScatter);
        float sunAlign = max(0.0, dot(dir, sDir));
        float horizonBand = exp(-pow((y - 0.04) / 0.18, 2.0));
        float wideMie = (pow(sunAlign, 3.5) * 0.28 + exp(-max(0.0, 1.0 - sunAlign) * 5.0) * 0.24 * horizonBand) * (0.72 + 0.45 * uSunScatter) * sunGate;
        float aureole = pow(sunAlign, 12.0) * (0.48 + 0.20 * uSunScatter) * sunGate;
        float coronaGlow = pow(sunAlign, 44.0) * 0.42 * sunGate;
        float solarDisc = smoothstep(0.9985, 0.9996, sunAlign) * sunGate;
        skyCol = mix(skyCol, uMieColor, clamp(wideMie, 0.0, 0.74));
        skyCol = mix(skyCol, uSunDiscColor, clamp(aureole, 0.0, 0.68));
        skyCol += uSunDiscColor * coronaGlow;
        skyCol = mix(skyCol, uSunCoreColor * 1.48, solarDisc);

        gl_FragColor = vec4(clamp(skyCol, 0.0, 1.65), 1.0);
        #include <encodings_fragment>
      }
    `,
  });
  const dome = new THREE.Mesh(geo, mat);
  dome.name = "cairo-twilight-sky-dome";
  dome.renderOrder = -10;
  dome.frustumCulled = false;
  dome.raycast = noPick;
  dome.userData.owned = true;

  // Soft warm #DRIVE Sun Disc + Exponential Mie Halo
  const sunGeo = new THREE.CircleGeometry(108, 48);
  const sunDiscUniforms = {
    uSunCore: skyUniforms.uSunCoreColor,
    uSunWarm: skyUniforms.uSunDiscColor,
    uSunScatter: skyUniforms.uSunScatter,
  };
  const sunMat = new THREE.ShaderMaterial({
    name: "cairo-anime-sun-disc-mat",
    uniforms: sunDiscUniforms,
    transparent: true,
    side: THREE.DoubleSide,
    fog: false,
    depthWrite: false,
    toneMapped: false,
    vertexShader: /* glsl */ `
      varying vec2 vSunUv;
      void main() {
        vSunUv = uv;
        gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
      }
    `,
    fragmentShader: /* glsl */ `
      #include <common>
      uniform vec3 uSunCore;
      uniform vec3 uSunWarm;
      uniform float uSunScatter;
      varying vec2 vSunUv;
      void main() {
        float r = length(vSunUv - vec2(0.5)) * 2.0;
        if (r > 1.0) discard;
        float coreMask = 1.0 - smoothstep(0.24, 0.34, r);
        float haloMask = exp(-r * 3.2) * (0.48 + 0.34 * uSunScatter) * (1.0 - smoothstep(0.74, 1.0, r));
        float alpha = clamp(coreMask * 0.96 + haloMask * (1.0 - coreMask), 0.0, 1.0);
        vec3 col = mix(uSunWarm * 1.12, uSunCore * 1.48, clamp(coreMask * 0.92 + 0.08, 0.0, 1.0));
        gl_FragColor = vec4(col, alpha);
        #include <encodings_fragment>
      }
    `,
  });
  const sunDisc = new THREE.Mesh(sunGeo, sunMat);
  sunDisc.name = "cairo-anime-sun-disc";
  sunDisc.position.copy(sunDir).multiplyScalar(795);
  sunDisc.lookAt(0, 0, 0);
  sunDisc.renderOrder = -9.5;
  sunDisc.frustumCulled = false;
  sunDisc.raycast = noPick;
  sunDisc.userData.owned = true;

  const clouds = buildAnimeCumulusCloudMesh(sunDir, initialCandidate);
  dome.add(sunDisc, clouds);

  dome.userData.skyUniforms = skyUniforms;
  dome.userData.applyCandidate = (cand, nextSunOffset) => {
    if (!cand) return;
    const sky = cand.sky ?? cand;
    skyUniforms.uSkyZenith.value.setHex(sky.zenith ?? cand.skyZenith ?? DRIVE_PALETTE.skyZenithAzure);
    skyUniforms.uSkyUpper.value.setHex(sky.upper ?? cand.skyUpper ?? DRIVE_PALETTE.skyUpperCerulean);
    skyUniforms.uSkyMid.value.setHex(sky.mid ?? cand.skyMid ?? DRIVE_PALETTE.skyMidAzure);
    skyUniforms.uSkyHorizon.value.setHex(sky.horizon ?? cand.skyHorizon ?? DRIVE_PALETTE.skyHorizonMistWarm);
    skyUniforms.uSkyNadir.value.setHex(sky.nadir ?? cand.skyNadir ?? DRIVE_PALETTE.skyNadirSlate);
    skyUniforms.uSunDiscColor.value.setHex(sky.sunDisc ?? cand.sunDisc ?? cand.sunDiscColor ?? DRIVE_PALETTE.skySunDiscWarm);
    skyUniforms.uSunCoreColor.value.setHex(sky.sunCore ?? cand.sunCore ?? cand.sunCoreColor ?? DRIVE_PALETTE.skySunCoreIvory);
    skyUniforms.uMieColor.value.setHex(cand.mieColor ?? cand.fog?.mieColor ?? 0xf5d9a8);
    const nextScatter = sky.sunScatter ?? cand.sunScatter;
    if (Number.isFinite(nextScatter)) {
      skyUniforms.uSunScatter.value = nextScatter;
    }
    if (nextSunOffset) {
      skyUniforms.uSunDir.value.copy(nextSunOffset).normalize();
      sunDisc.position.copy(skyUniforms.uSunDir.value).multiplyScalar(795);
      sunDisc.lookAt(0, 0, 0);
      sunDisc.updateMatrix();
      sunDisc.updateMatrixWorld(true);
    }
    const cu = clouds.userData?.cloudUniforms;
    if (cu && cand.clouds) {
      cu.uCloudLitTop.value.setHex(cand.clouds.litTop ?? DRIVE_PALETTE.cloudLitWhite);
      cu.uCloudMidtone.value.setHex(cand.clouds.midtone ?? DRIVE_PALETTE.cloudMidAlabaster);
      cu.uCloudUnderside.value.setHex(cand.clouds.underside ?? DRIVE_PALETTE.cloudUndersideSlate);
      cu.uCloudRim.value.setHex(cand.clouds.rim ?? DRIVE_PALETTE.cloudRimGold);
    }
  };
  return dome;
}

function createVehicleContactShadows(scene, capacity = 256) {
  const texSize = 64;
  const texData = new Uint8Array(texSize * texSize * 4);
  for (let y = 0; y < texSize; y++) {
    const nz = (y / (texSize - 1)) * 2 - 1;
    for (let x = 0; x < texSize; x++) {
      const nx = (x / (texSize - 1)) * 2 - 1;
      const dist = Math.pow(
        Math.pow(Math.abs(nx), 2.35) + Math.pow(Math.abs(nz), 3.1),
        1 / 2.65,
      );
      const pad = 1 - THREE.MathUtils.smoothstep(dist, 0.48, 0.99);
      const underCore = (1 - THREE.MathUtils.smoothstep(dist, 0.08, 0.76)) * 0.42;
      const tireContact =
        Math.exp(-(((Math.abs(nx) - 0.68) ** 2) / 0.065 + ((Math.abs(nz) - 0.58) ** 2) / 0.095)) *
        0.40;
      const alpha = THREE.MathUtils.clamp(pad * 0.86 + underCore + tireContact, 0, 1);
      const o = (y * texSize + x) * 4;
      texData[o] = 255;
      texData[o + 1] = 255;
      texData[o + 2] = 255;
      texData[o + 3] = Math.round(alpha * 255);
    }
  }
  const shadowTex = new THREE.DataTexture(texData, texSize, texSize, THREE.RGBAFormat);
  shadowTex.name = "vehicle-contact-shadow-alpha";
  shadowTex.minFilter = THREE.LinearFilter;
  shadowTex.magFilter = THREE.LinearFilter;
  shadowTex.wrapS = THREE.ClampToEdgeWrapping;
  shadowTex.wrapT = THREE.ClampToEdgeWrapping;
  shadowTex.generateMipmaps = false;
  shadowTex.needsUpdate = true;

  // Custom XZ BufferGeometry (type === "BufferGeometry", never confused with ground PlaneGeometry)
  const geo = new THREE.BufferGeometry();
  geo.setAttribute(
    "position",
    new THREE.Float32BufferAttribute(
      [-0.5, 0, -0.5, 0.5, 0, -0.5, -0.5, 0, 0.5, 0.5, 0, 0.5],
      3,
    ),
  );
  geo.setAttribute(
    "normal",
    new THREE.Float32BufferAttribute([0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1, 0], 3),
  );
  geo.setAttribute(
    "uv",
    new THREE.Float32BufferAttribute([0, 0, 1, 0, 0, 1, 1, 1], 2),
  );
  geo.setIndex([0, 2, 1, 2, 3, 1]);
  geo.computeBoundingSphere();

  const mat = new THREE.MeshBasicMaterial({
    name: "vehicle-contact-shadow-mat",
    color: DRIVE_PALETTE.contactShadowHex ?? 0x0e0f12,
    map: shadowTex,
    transparent: true,
    opacity: 0.84,
    depthWrite: false,
    depthTest: true,
    polygonOffset: true,
    polygonOffsetFactor: -3,
    polygonOffsetUnits: -3,
    fog: true,
    toneMapped: false,
  });
  mat.customProgramCacheKey = () => "drive-vehicle-contact-shadow-v3";
  mat.onBeforeCompile = (shader) => {
    shader.uniforms.uCelSensorClean = CEL_GLOBAL_UNIFORMS.uCelSensorClean;
    shader.fragmentShader = shader.fragmentShader
      .replace("#include <common>", "#include <common>\nuniform float uCelSensorClean;")
      .replace("void main() {", "void main() {\n  if ( uCelSensorClean > 0.5 ) discard;");
  };

  const mesh = new THREE.InstancedMesh(geo, mat, capacity);
  mesh.name = "vehicle-contact-shadows";
  mesh.count = 0;
  mesh.visible = false;
  mesh.renderOrder = 2;
  mesh.frustumCulled = false;
  mesh.castShadow = false;
  mesh.receiveShadow = false;
  mesh.raycast = noPick;
  mesh.matrixAutoUpdate = false;
  mesh.matrixWorldAutoUpdate = false;
  mesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
  scene.add(mesh);

  const pose = new THREE.Object3D();
  pose.rotation.order = "YXZ";
  let count = 0;

  return {
    mesh,
    material: mat,
    begin() {
      count = 0;
    },
    add(x, y, z, width = 1.9, length = 4.5, heading = 0, pitch = 0, roll = 0) {
      if (count >= capacity) return;
      pose.position.set(x, y, z);
      pose.rotation.set(pitch, heading, roll);
      pose.scale.set(Math.max(1.02, width * 1.06), 1, Math.max(1.85, length * 1.06));
      pose.updateMatrix();
      mesh.setMatrixAt(count++, pose.matrix);
    },
    end() {
      mesh.count = count;
      mesh.visible = count > 0 && CEL_GLOBAL_UNIFORMS.uCelSensorClean.value < 0.5;
      if (count > 0) {
        mesh.instanceMatrix.updateRange.count = count * 16;
        mesh.instanceMatrix.needsUpdate = true;
      }
    },
    setOpacity(opacity) {
      if (Number.isFinite(opacity)) {
        mat.opacity = THREE.MathUtils.clamp(opacity, 0, 0.90);
      }
    },
    dispose() {
      mesh.removeFromParent();
      mesh.dispose();
      geo.dispose();
      mat.dispose();
      shadowTex.dispose();
    },
  };
}

function detailNoise(x, z) {
  let value = Math.imul(x ^ Math.imul(z, 9277), 1973);
  value = Math.imul(value ^ (value >>> 16), 2246822519);
  return ((value ^ (value >>> 13)) >>> 0) / 4294967295;
}

function surfaceRoughness(smooth, coarse) {
  const size = 128, data = new Uint8Array(size * size * 4);
  const noise = (x, z) => detailNoise(x & 7, z & 7);
  for (let z = 0; z < size; z++) for (let x = 0; x < size; x++) {
    const grain = detailNoise(x, z);
    const u = x / 16, v = z / 16, ix = Math.floor(u), iz = Math.floor(v);
    const fx = u - ix, fz = v - iz;
    const sx = fx * fx * (3 - 2 * fx), sz = fz * fz * (3 - 2 * fz);
    const patches = THREE.MathUtils.lerp(
      THREE.MathUtils.lerp(noise(ix, iz), noise(ix + 1, iz), sx),
      THREE.MathUtils.lerp(noise(ix, iz + 1), noise(ix + 1, iz + 1), sx), sz);
    const value = Math.round(255 * THREE.MathUtils.lerp(smooth, coarse, .75 * patches + .25 * grain));
    const offset = (z * size + x) * 4;
    data[offset] = data[offset + 1] = data[offset + 2] = value;
    data[offset + 3] = 255;
  }
  const texture = new THREE.DataTexture(data, size, size);
  texture.wrapS = texture.wrapT = THREE.RepeatWrapping;
  texture.magFilter = THREE.LinearFilter;
  texture.minFilter = THREE.LinearMipmapLinearFilter;
  texture.generateMipmaps = true;
  texture.needsUpdate = true;
  return texture;
}

function facadeRelief() {
  const size = 512, tileSize = size / 4, data = new Uint8Array(size * size * 4);
  for (let y = 0; y < size; y++) for (let x = 0; x < size; x++) {
    const tile = Math.floor(y / tileSize) * 4 + Math.floor(x / tileSize);
    const u = x % tileSize, v = y % tileSize;
    const grain = detailNoise(u, v);
    let height = .5, roughness = .94;
    if ([0, 1, 2, 14, 15].includes(tile)) {
      height += (grain - .5) * .16;
      roughness = .86 + .14 * grain;
    } else if (tile === 3 || tile === 5) {
      const row = Math.floor(v / 7.5);
      const joint = v % 7.5 < .8 || (u + (row % 2) * 4.25) % 8.5 < .7;
      height = joint ? .28 : .68 + .08 * grain;
    } else if (tile === 4 || tile === 7) {
      height = (tile === 4 ? u % 8.75 : v % 4.5) < 1 ? .32 : .64;
      roughness = .7;
    } else if (tile === 6) {
      roughness = .32;
    }
    const offset = (y * size + x) * 4;
    data[offset] = Math.round(height * 255);
    data[offset + 1] = Math.round(roughness * 255);
    data[offset + 2] = 0;
    data[offset + 3] = 255;
  }
  const texture = new THREE.DataTexture(data, size, size);
  texture.name = "city-masonry-relief-and-roughness";
  texture.flipY = true;
  texture.magFilter = THREE.LinearFilter;
  texture.minFilter = THREE.LinearMipmapLinearFilter;
  texture.generateMipmaps = true;
  texture.anisotropy = 4;
  texture.needsUpdate = true;
  return texture;
}
const CURB_WHEEL_PIVOTS = {
  frontLeft: "wheel-front-left", frontRight: "wheel-front-right",
  rearLeft: "wheel-rear-left", rearRight: "wheel-rear-right",
};
const METRO_TRAFFIC = {
  // Height and greenhouse proportions. A single opaque mesh per family stands
  // in for the actual fitted shell and wheels only at street distance.
  sedan: [1.47, .83, .51, .01, .57],
  taxi: [1.57, .86, .59, -.035, .55],
  suv: [1.84, .88, .70, -.07, .60],
  pickup: [1.78, .88, .52, .14, .46],
  van: [2.05, .91, .87, -.05, .51],
  tuktuk: [1.79, .84, .64, -.14, .42],
  truck: [3.35, .96, .74, -.12, .44],
  motorcycle: [1.21, .72, .46, .0, .56],
};
const proxyKind = (actor) => actor.type === "pedestrian" ? "pedestrian"
  : Object.hasOwn(METRO_TRAFFIC, actor.kind) ? actor.kind : "sedan";
const metroPalette = (kind) => kind === "taxi" ? [0xeceae2, 0x25262a, CEL_PALETTE.taxiGoldenYellow]
  : kind === "tuktuk" ? [...CEL_PALETTE.tuktukPaletteHex]
    : kind === "truck" ? [...CEL_PALETTE.truckPaletteHex]
      : [...CEL_PALETTE.trafficPaletteHex];
const metroPalettes = Object.fromEntries(Object.keys(METRO_TRAFFIC).map(kind => [kind, metroPalette(kind)]));
const paintIndex = (actor, colors) =>
  Math.min(colors.length - 1, Math.max(0, Math.floor((Number.isFinite(actor.phase) ? actor.phase : 0) * colors.length)));
const METRO_AXLES = { car: [-.31, .31], tuktuk: [-.321, .334], truck: [-.30, .34], motorcycle: [-.33, .34] };
const metroAxles = (kind) => METRO_AXLES[kind] ?? METRO_AXLES.car;
const proxyTrack = (kind) => kind === "truck" ? .405 : .42;

function metroTrafficGround(elevationAt, kind, width, length, x, z, heading, out) {
  out.height = .12;
  out.pitch = out.roll = 0;
  if (!elevationAt) return out;

  const [rear, front] = metroAxles(kind), halfTrack = width * proxyTrack(kind);
  const s = Math.sin(heading), c = Math.cos(heading);
  const fx = x + s * front * length, fz = z + c * front * length;
  const rx = x + s * rear * length, rz = z + c * rear * length;
  const dx = halfTrack * c, dz = halfTrack * s;
  const rl = elevationAt(rx - dx, rz + dz), rr = elevationAt(rx + dx, rz - dz);
  const tuk = kind === "tuktuk";
  const fl = tuk ? elevationAt(fx, fz) : elevationAt(fx - dx, fz + dz);
  const fr = tuk ? fl : elevationAt(fx + dx, fz - dz);
  // Fit the axle supports, not the tangent at the center of the ramp.
  const along = (fl + fr - rl - rr) / (2 * (front - rear) * length);
  const across = (rr - rl + fr - fl) / ((tuk ? 2 : 4) * halfTrack);
  out.height += (rl + rr) / 2 - along * rear * length;
  out.pitch = -Math.atan(along);
  out.roll = Math.atan(across * Math.cos(out.pitch));
  return out;
}

export function actorProxyGeometry(kind) {
  const parts = [];
  function add(geometry, tint, verticalShade = false) {
    if (verticalShade && !geometry.attributes.normal) geometry.computeVertexNormals();
    const normals = verticalShade ? geometry.attributes.normal : null;
    const { r, g, b } = new THREE.Color(tint), count = geometry.attributes.position.count;
    const colors = new Float32Array(count * 3);
    for (let i = 0; i < count; i++) {
      const shade = normals ? .88 + .12 * Math.max(0, normals.getY(i)) : 1;
      const c = i * 3;
      colors[c] = r * shade; colors[c + 1] = g * shade; colors[c + 2] = b * shade;
    }
    geometry.setAttribute("color", new THREE.BufferAttribute(colors, 3));
    parts.push(geometry);
  }
  function cube(w, h, l, x, y, z, tint, taper = 1, verticalShade = false) {
    const geometry = new THREE.BoxGeometry(w, h, l);
    if (taper < 1) {
      const position = geometry.attributes.position;
      for (let i = 0; i < position.count; i++) if (position.getY(i) > 0) {
        position.setX(i, position.getX(i) * taper);
        position.setZ(i, position.getZ(i) * taper);
      }
      geometry.computeVertexNormals();
    }
    add(geometry.translate(x, y, z), tint, verticalShade);
  }
  if (kind === "pedestrian") {
    cube(.38, .35, .66, 0, .605, 0, 0xd4d9d2, .92, true);
    cube(.14, .06, .22, 0, .80, .01, 0xc99c7b, 1, true);
    add(new THREE.SphereGeometry(1, 7, 5).scale(.17, .072, .24).translate(0, .885, .015), 0xd2a684, true);
    add(new THREE.SphereGeometry(1, 7, 5).scale(.178, .052, .25).translate(0, .925, -.005), 0x2c2521, true);
    for (const side of [-1, 1]) {
      cube(.165, .41, .46, side * .105, .245, 0, 0x434b54, .94, true);
      cube(.17, .042, .56, side * .105, .023, .035, 0x2a2d30, 1, true);
      cube(.115, .33, .36, side * .24, .565, 0, 0xc8cdc5, .92, true);
      cube(.095, .065, .28, side * .24, .385, .01, 0xcda180, 1, true);
    }
  } else if (kind === "truck") {
    cube(1, .62, .72, 0, .69, -.14, 0xffffff);
    cube(.94, .65, .27, 0, .435, .355, 0xffffff, .96);
    cube(.82, .16, .015, 0, .625, .4925, 0x18222e);
    cube(.92, .07, .82, 0, .125, -.05, 0x2d3231);
    cube(.98, .065, .045, 0, .18, -.46, 0x68706c);
    for (const side of [-1, 1]) cube(.018, .09, .70, side * .488, .655, -.14, 0xc49b58);
    for (const axle of metroAxles(kind))
      for (const side of [-1, 1])
        add(new THREE.CylinderGeometry(1, 1, 1, 8).rotateZ(Math.PI / 2)
          .scale(.145, .145, axle < 0 ? .095 : .072).translate(side * proxyTrack(kind), .145, axle), 0x303432);
  } else {
    const [, roofWidth, roofDepth, roofZ, belt] = METRO_TRAFFIC[kind === "patrol" ? "sedan" : kind];
    const tuk = kind === "tuktuk";
    const ghTaper = kind === "van" ? .88 : .74;
    cube(tuk ? .90 : 1, belt - .18, 1, 0, (belt + .18) / 2, 0, 0xffffff, tuk ? .89 : .95);
    cube(roofWidth, .94 - belt, roofDepth, 0, (belt + .94) / 2, roofZ, 0x18222e, ghTaper);
    cube(roofWidth * ghTaper * .96, .055, roofDepth * ghTaper * .96, 0, .968, roofZ, tuk ? 0x383c42 : 0xffffff);
    if (kind === "pickup") {
      cube(.82, .016, .33, 0, belt + .008, -.295, 0x303635);
    } else if (kind === "taxi") {
      cube(.27, .024, .10, 0, 1.005, roofZ, 0x3e4543);
      cube(.22, .058, .085, 0, 1.046, roofZ, 0xdd9632);
    } else if (kind === "patrol") {
      cube(.65, .045, .12, 0, 1.02, roofZ, 0x343936);
      cube(.29, .06, .11, -.154, 1.06, roofZ, 0x54a7ff);
      cube(.29, .06, .11, .154, 1.06, roofZ, 0xff6358);
    }
    // Phase the six-sided treads so their lowest vertex meets the support plane.
    for (const axle of metroAxles(kind))
      for (const side of (kind === "motorcycle" || (tuk && axle > 0)) ? [0] : [-1, 1])
        add(new THREE.CylinderGeometry(1, 1, 1, 6).rotateY(Math.PI / 6).rotateZ(Math.PI / 2)
          .scale(.13, .17, .063).translate(side * proxyTrack(kind), .17, axle), 0x343936);
  }
  const geometry = mergeGeometries(parts);
  for (const part of parts) part.dispose();
  return geometry;
}

function createParkedTukTukCargoGeometry() {
  const parts = [];
  const pushPart = (geo, hex) => {
    if (!geo.attributes.normal) geo.computeVertexNormals();
    const { r, g, b } = new THREE.Color(hex);
    const n = geo.attributes.position.count;
    const normals = geo.attributes.normal;
    const colors = new Float32Array(n * 3);
    for (let i = 0; i < n; i++) {
      const shade = 0.86 + 0.14 * Math.max(0, normals.getY(i));
      colors[i * 3] = r * shade;
      colors[i * 3 + 1] = g * shade;
      colors[i * 3 + 2] = b * shade;
    }
    geo.setAttribute("color", new THREE.BufferAttribute(colors, 3));
    parts.push(geo);
  };
  const addBox = (w, h, l, x, y, z, hex) => pushPart(new THREE.BoxGeometry(w, h, l).translate(x, y, z), hex);

  // Welded steel tow drawbar & rear cargo handcart frame (-2.02 .. -0.90 m)
  for (const side of [-1, 1]) {
    addBox(0.055, 0.055, 0.34, side * 0.28, 0.24, -0.98, 0x343a39);
    addBox(0.045, 0.30, 1.02, side * 0.79, 0.44, -1.49, 0x3b4240);
    pushPart(
      new THREE.CylinderGeometry(0.18, 0.18, 0.085, 8)
        .rotateZ(Math.PI / 2)
        .translate(side * 0.80, 0.18, -1.52),
      0x292d2c,
    );
  }
  addBox(1.64, 0.07, 1.06, 0, 0.28, -1.49, 0x454946);
  addBox(1.64, 0.26, 0.045, 0, 0.44, -2.00, 0x3b4240);
  // Weathered Cairo wooden produce crates & strapped canvas parcel bundle
  addBox(0.72, 0.36, 0.48, -0.38, 0.49, -1.32, 0x8f6f49);
  addBox(0.68, 0.30, 0.44, -0.36, 0.82, -1.34, 0xa28158);
  addBox(0.74, 0.42, 0.52, 0.37, 0.52, -1.36, 0x7b5e3f);
  addBox(1.42, 0.38, 0.42, 0, 0.50, -1.76, 0x4b5c52);
  addBox(1.44, 0.035, 0.06, 0, 0.70, -1.76, 0x9c7b42);

  const merged = mergeGeometries(parts);
  for (const p of parts) p.dispose();
  merged.computeBoundingBox();
  merged.computeBoundingSphere();
  return merged;
}

export class MetroSilhouettes {
  constructor(scene, { markPatrols = false, lowPower = false } = {}) {
    this.scene = scene;
    this.markPatrols = markPatrols;
    this.lowPower = Boolean(lowPower);
    this.groups = new Map();
    this.material = applyCelMaterial(
      new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.42, metalness: 0.08 }),
      { rimStrength: 0.12, creaseInk: 0.0, shadowDepth: 0.46 },
    );
    this.material.name = "metro-distance-silhouettes";
    this.pose = new THREE.Object3D();
    this.pose.rotation.order = "YXZ";
    this.color = new THREE.Color();
    this.viewProjection = new THREE.Matrix4();
    this.packedProjection = new THREE.Matrix4();
    this.frustum = new THREE.Frustum();
    this.visible = [];
    this.meshList = [];
    this.bounds = new THREE.Box3();
  }
  geometry(kind) {
    let group = this.groups.get(kind);
    if (!group) {
      const geometry = actorProxyGeometry(kind);
      geometry.computeBoundingBox();
      this.groups.set(kind, group = { geometry, candidates: [], count: 0 });
    }
    return group;
  }
  begin() {
    for (const group of this.groups.values()) group.count = 0;
    this.packedCamera = undefined;
  }
  put(actor, x, y, z, heading, pitch = 0, roll = 0) {
    const kind = this.markPatrols && actor.pursuitRole === "police" ? "patrol" : proxyKind(actor);
    const group = this.geometry(kind), slot = group.count++;
    let width = kind === "pedestrian" ? actor.body?.widthM ?? .51 : actor.width;
    const height = kind === "pedestrian" ? actor.body?.heightM ?? 1.78
      : actor.height ?? (METRO_TRAFFIC[kind] ?? METRO_TRAFFIC.sedan)[0];
    let length = kind === "pedestrian" ? actor.body?.depthM ?? .32 : actor.length;
    if (actor.longParkedTuk) {
      width = Math.min(actor.slotWidth ?? width, 1.72);
      length = Math.min(actor.slotLength ?? length, 4.06);
    } else if (kind === "tuktuk" && length > 3.3) {
      width = Math.min(width, 1.54);
      length = Math.min(length, 2.94);
    }
    const candidate = group.candidates[slot] ??= {
      matrix: new THREE.Matrix4(),
      bounds: new THREE.Box3(),
      tint: 0,
      px: NaN, py: NaN, pz: NaN,
      pp: NaN, ph: NaN, pr: NaN,
      pw: NaN, pht: NaN, pl: NaN,
    };
    if (
      candidate.px !== x || candidate.py !== y || candidate.pz !== z ||
      candidate.pp !== pitch || candidate.ph !== heading || candidate.pr !== roll ||
      candidate.pw !== width || candidate.pht !== height || candidate.pl !== length
    ) {
      const { pose } = this;
      pose.position.set(x, y, z);
      pose.rotation.set(pitch, heading, roll);
      pose.scale.set(width, height, length);
      pose.updateMatrix();
      candidate.matrix.copy(pose.matrix);
      candidate.bounds.copy(group.geometry.boundingBox).applyMatrix4(pose.matrix);
      candidate.px = x; candidate.py = y; candidate.pz = z;
      candidate.pp = pitch; candidate.ph = heading; candidate.pr = roll;
      candidate.pw = width; candidate.pht = height; candidate.pl = length;
    }
    const colors = metroPalettes[kind];
    const pedColors = DRIVE_PALETTE.pedestrianWardrobeHex;
    candidate.tint = actor.pursuitRole === "police"
      ? DRIVE_PALETTE.policeCrispWhite
      : colors
        ? colors[paintIndex(actor, colors)]
        : pedColors[paintIndex(actor, pedColors)];
  }
  end(camera = null) {
    camera?.updateWorldMatrix?.(true, false);
    this.packForCamera(camera);
  }
  packForCamera(camera) {
    const { visible, bounds, viewProjection, packedProjection, frustum } = this;
    // Live City passes use the actual display, sensor or mirrored camera before Three builds its render list.
    const cull = camera?.isCamera && !camera.isArrayCamera;
    if (cull) {
      viewProjection.multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse);
      if (this.packedCamera === camera && viewProjection.equals(packedProjection)) return;
      frustum.setFromProjectionMatrix(viewProjection);
      packedProjection.copy(viewProjection);
    } else if (this.packedCamera === camera) return;
    this.packedCamera = camera;

    for (const [kind, group] of this.groups) {
      visible.length = 0;
      bounds.makeEmpty();
      for (let i = 0; i < group.count; i++) {
        const candidate = group.candidates[i];
        if (cull && !frustum.intersectsBox(candidate.bounds)) continue;
        visible.push(candidate);
        bounds.union(candidate.bounds);
      }
      const count = visible.length;
      let { mesh } = group;
      if (group.count && (!mesh || group.count > mesh.instanceMatrix.count)) {
        const old = mesh;
        const cap = Math.max(8, group.count, (old?.instanceMatrix.count ?? 0) * 2);
        mesh = group.mesh = new THREE.InstancedMesh(group.geometry, this.material, cap);
        mesh.name = `metro-silhouettes-${kind}`;
        mesh.visible = old?.visible ?? true;
        mesh.castShadow = !this.lowPower;
        mesh.receiveShadow = true;
        mesh.matrixAutoUpdate = mesh.matrixWorldAutoUpdate = false;
        mesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
        mesh.boundingSphere = new THREE.Sphere();
        mesh.setColorAt(0, this.color);
        mesh.instanceColor.setUsage(THREE.DynamicDrawUsage);
        group.packedTints = new Uint32Array(cap).fill(0xffffffff);
        old?.removeFromParent();
        old?.dispose();
        this.scene.add(mesh);
        this.meshList.length = 0;
        for (const { mesh: groupMesh } of this.groups.values()) if (groupMesh) this.meshList.push(groupMesh);
      }
      if (!mesh) continue;
      mesh.count = count;
      bounds.getBoundingSphere(mesh.boundingSphere);
      if (!count) continue;
      const packedTints = group.packedTints;
      let colorsChanged = false;
      for (let i = 0; i < count; i++) {
        const { matrix, tint } = visible[i];
        mesh.setMatrixAt(i, matrix);
        if (!packedTints || packedTints[i] !== tint) {
          if (packedTints) packedTints[i] = tint;
          mesh.setColorAt(i, this.color.setHex(tint));
          colorsChanged = true;
        }
      }
      mesh.instanceMatrix.updateRange.count = count * 16;
      mesh.instanceMatrix.needsUpdate = true;
      if (colorsChanged) {
        mesh.instanceColor.updateRange.count = count * 3;
        mesh.instanceColor.needsUpdate = true;
      }
    }
  }
  dispose() {
    for (const { mesh, geometry } of this.groups.values()) {
      mesh?.removeFromParent();
      mesh?.dispose();
      geometry.dispose();
    }
    this.groups.clear();
    this.meshList.length = 0;
    this.visible.length = 0;
    this.packedCamera = null;
    this.material.dispose();
  }
}

class MetroTrafficModels {
  constructor() {
    this.entries = new Map();
  }
  hasDedicatedShape(kind) {
    return kind === "pickup" || Object.hasOwn(METRO_TRAFFIC, kind);
  }
  acquire(actor) {
    const kind = proxyKind(actor);
    const appearance = typeof unifiedTrafficAppearanceKey === "function"
      ? unifiedTrafficAppearanceKey({ ...actor, kind })
      : `${kind}:${paintIndex(actor, metroPalettes[kind])}`;
    const key = `${appearance}:${actor.width}:${actor.length}:${actor.height ?? ""}`;
    let entry = this.entries.get(key);
    if (!entry) {
      const { root, wheels } = createUnifiedTrafficModel(actor);
      entry = { root, wheels, refs: 0 };
    }
    entry.refs++;
    this.entries.delete(key);
    this.entries.set(key, entry);
    const visual = entry.root.clone();
    for (const part of visual.children) delete part.userData.owned;
    const wheels = entry.wheels.map(wheel => ({ ...wheel, part: visual.getObjectByName(wheel.part.name) }));
    return { visual, wheels, entry };
  }
  release(entry) {
    entry.refs--;
    const idle = [...this.entries].filter(([, value]) => value.refs === 0);
    // Keep a reusable variant pool across boundary crossings without unbounded growth.
    while (idle.length > 10) {
      const [key, old] = idle.shift();
      this.entries.delete(key);
      disposeUnifiedTrafficModel(old.root);
    }
  }
  dispose() {
    for (const entry of this.entries.values()) disposeUnifiedTrafficModel(entry.root);
    this.entries.clear();
  }
}

function animateWheels(record, actor) {
  for (const wheel of record.wheels) {
    wheel.part.quaternion.copy(wheel.quaternion);
    if (wheel.front) wheel.part.rotateY(actor.steer ?? 0);
    wheel.part.rotateX(actor.distance / wheel.radius);
  }
}

// Parked and stopped traffic keeps its wheel pose; skip the per-wheel quaternion work.
function animateWheelsIfChanged(record, actor) {
  const steer = actor.steer ?? 0;
  if (record.wheelDistance === actor.distance && record.wheelSteer === steer &&
      record.wheelSet === record.wheels && record.wheelCount === record.wheels.length) return;
  animateWheels(record, actor);
  record.wheelDistance = actor.distance;
  record.wheelSteer = steer;
  record.wheelSet = record.wheels;
  record.wheelCount = record.wheels.length;
}

function isStreetChaosWreck(world, actor) {
  if (!world?.streetChaos?.active || !actor) return false;
  const ids = world.streetChaos.accidentActorIds;
  return Boolean(actor.chaosAccident || ids?.has?.(actor.id) || ids?.includes?.(actor.id));
}

function streetChaosAccidentRole(world, actor) {
  const roles = world?.streetChaos?.accidentRoles;
  return roles?.get?.(actor?.id) ?? roles?.[actor?.id] ?? null;
}

export function streetChaosAccidentDamage(world, actor, recordedDamage = null) {
  if (!isStreetChaosWreck(world, actor)) return recordedDamage;
  const role = streetChaosAccidentRole(world, actor);
  const damage = { ...(recordedDamage ?? {}), wrecked: true };
  if (role?.role === "lead") {
    damage.front = Math.min(damage.front ?? 0, .28);
    damage.rear = Math.max(damage.rear ?? 0, .78);
  } else {
    damage.front = Math.max(damage.front ?? 0, role?.role === "follower" ? .85 : .82);
  }
  const corner = role?.skewSign < 0 ? "left" : role?.skewSign > 0 ? "right" : null;
  if (corner) damage[corner] = Math.max(damage[corner] ?? 0, .62);
  return damage;
}

function distanceToAnchors2(x, z, anchors) {
  let distance = Infinity;
  for (const point of anchors) distance = Math.min(distance, (x - point.x) ** 2 + (z - point.z) ** 2);
  return distance;
}

function containsXZ(rect, x, z) {
  return rect.minX <= x && x <= rect.maxX && rect.minZ <= z && z <= rect.maxZ;
}

function diagRoadInfo(road) {
  const dx = road.x2 - road.x1, dz = road.z2 - road.z1;
  const length = road.length ?? (Math.hypot(dx, dz) || 0);
  const ux = road.ux ?? (length > 0 ? dx / length : 0);
  const uz = road.uz ?? (length > 0 ? dz / length : 1);
  const heading = road.heading ?? Math.atan2(ux, uz);
  return { length, ux, uz, heading, mx: (road.x1 + road.x2) / 2, mz: (road.z1 + road.z2) / 2 };
}

function pointOnDiagRoad(p, road, margin = 0) {
  const { length, ux, uz } = diagRoadInfo(road);
  const h = road.width / 2 - margin;
  if (h <= 0) return false;
  const dx = p.x - road.x1, dz = p.z - road.z1;
  const along = dx * ux + dz * uz;
  if (along < -h || along > length + h) return false;
  return Math.abs(dx * uz - dz * ux) <= h;
}

function pointOnAnyRoad(p, roads, margin = 0) {
  for (const road of roads) {
    if (isDiagonalRoad(road)) {
      if (pointOnRoad(p, [road], margin) || pointOnDiagRoad(p, road, margin)) return true;
    } else if (pointOnRoad(p, [road], margin)) {
      return true;
    }
  }
  return false;
}

function diagAvenueCrossings(road, candidateRoads, allRoads = candidateRoads) {
  if (road.zone !== "avenue" || road.parkingBay) return [];
  const { length, ux, uz } = diagRoadInfo(road);
  const otherDriving = (candidateRoads ?? []).filter(other =>
    other !== road && !other.parkingBay && !other.supportApron);
  const blockers = (allRoads ?? []).filter(other =>
    other !== road && (!other.parkingBay || other.supportApron));
  const raw = [];
  for (const other of otherDriving) {
    const f = isDiagonalRoad(other)
      ? (() => { const d = diagRoadInfo(other); return { x1: other.x1, z1: other.z1, ux: d.ux, uz: d.uz, length: d.length }; })()
      : roadFrame(other);
    const det = -ux * f.uz + uz * f.ux;
    if (Math.abs(det) < 0.12) continue;
    const dx = f.x1 - road.x1, dz = f.z1 - road.z1;
    const t = (-f.uz * dx + f.ux * dz) / det;
    const u = (-uz * dx + ux * dz) / det;
    if (t < -other.width / 2 || t > length + other.width / 2 ||
        u < -road.width / 2 || u > f.length + road.width / 2) continue;
    const offset = Math.max(11.5, (other.width / 2 + (road.width / 2) * Math.abs(ux * f.ux + uz * f.uz)) / Math.abs(det) + 2.4);
    raw.push(t - offset, t + offset);
  }
  raw.sort((a, b) => a - b);
  const crossings = [];
  for (const along of raw) {
    if (along <= 8 || along >= length - 8) continue;
    if (crossings.some(prev => Math.abs(prev - along) < 4.5)) continue;
    const p = { x: road.x1 + ux * along, z: road.z1 + uz * along };
    if (pointOnAnyRoad(p, blockers, -1.0)) continue;
    crossings.push(along);
  }
  return crossings;
}

function disposeSkeletons(visual) {
  const skeletons = new Set();
  visual?.traverse(part => { if (part.isSkinnedMesh) skeletons.add(part.skeleton); });
  for (const skeleton of skeletons) skeleton.dispose();
}

function actorAsset(actor, environment) {
  if (actor.type === "pedestrian")
    return `/assets/models/people/${actor.kind}.glb`;
  if (actor.kind === "tuktuk")
    return "/assets/models/tuktuks/auto-rickshaw.glb";
  const car = {
    sedan: actor.phase < 0.5 ? "traffic-saloon" : "traffic-hatchback",
    taxi: "traffic-saloon",
    suv: "traffic-crossover",
    van: "traffic-minivan",
  }[actor.kind];
  return `/assets/models/vehicles/${car ?? actor.kind}.glb`;
}
function asset(url) {
  if (!templates.has(url)) templates.set(url, loader.loadAsync(url));
  return templates.get(url);
}
const material = (color) =>
  applyCelMaterial(
    new THREE.MeshStandardMaterial({ color, roughness: 0.9, metalness: 0 }),
    { broadSurface: true, rimStrength: 0.0, creaseInk: 0.0, shadowDepth: 0.32 },
  );
function box(parent, width, height, length, color, x = 0, y = 0, z = 0) {
  const mesh = new THREE.Mesh(
    new THREE.BoxGeometry(width, height, length),
    material(color),
  );
  mesh.position.set(x, y + height / 2, z);
  mesh.userData.owned = true;
  mesh.castShadow = true;
  mesh.receiveShadow = true;
  parent.add(mesh);
  return mesh;
}
function surfaceGeometry(rect, height, bottom, tileMetres) {
  const width = rect.maxX - rect.minX,
    length = rect.maxZ - rect.minZ,
    centerX = (rect.minX + rect.maxX) / 2,
    centerZ = (rect.minZ + rect.maxZ) / 2,
    geometry = new THREE.BoxGeometry(width, height, length),
    positions = geometry.getAttribute("position"),
    uv = geometry.getAttribute("uv");
  // BoxGeometry's +Y face is vertices 8â€“11. World-space UVs make overlapping
  // street rectangles sample the same texels at intersections.
  for (let i = 8; i < 12; i++)
    uv.setXY(
      i,
      (centerX + positions.getX(i)) / tileMetres,
      (centerZ + positions.getZ(i)) / tileMetres,
    );
  geometry.translate(centerX, bottom + height / 2, centerZ);
  return geometry;
}
function orientedSurfaceGeometry(width, length, height, bottom, centerX, centerZ, heading, tileMetres) {
  const geometry = new THREE.BoxGeometry(width, height, length);
  geometry.rotateY(heading);
  geometry.translate(centerX, bottom + height / 2, centerZ);
  const positions = geometry.getAttribute("position"),
    uv = geometry.getAttribute("uv");
  for (let i = 8; i < 12; i++)
    uv.setXY(i, positions.getX(i) / tileMetres, positions.getZ(i) / tileMetres);
  return geometry;
}
function mergedSurface(scene, geometries, color) {
  const geometry = mergeGeometries(geometries);
  for (const part of geometries) part.dispose();
  if (!geometry) throw new Error("Unable to assemble the road surface");
  const mesh = new THREE.Mesh(geometry, material(color));
  mesh.userData.owned = true;
  mesh.receiveShadow = true;
  scene.add(mesh);
  return mesh;
}
function wornPaint(width, length, x, z, heading = 0) {
  const wear = (Math.abs(Math.floor(x * 13 + z * 17)) % 9) / 8;
  const h = width / 2, l = length / 2, notch = .09 + wear * .16;
  const shape = new THREE.Shape();
  shape.moveTo(-h + width * notch, -l);
  shape.lineTo(h, -l + length * .045);
  shape.lineTo(h, l - length * notch);
  shape.lineTo(h - width * .10, l);
  shape.lineTo(-h, l);
  shape.lineTo(-h, -l + length * .06);
  const geometry = new THREE.ShapeGeometry(shape).rotateX(-Math.PI / 2);
  if (heading) geometry.rotateY(heading);
  geometry.translate(x, .12, z);
  const tint = new THREE.Color(0xd0c8b6).multiplyScalar(.69 + wear * .31);
  const colors = new Float32Array(geometry.attributes.position.count * 3);
  for (let n = 0; n < colors.length; n += 3) tint.toArray(colors, n);
  geometry.setAttribute("color", new THREE.BufferAttribute(colors, 3));
  return geometry;
}
const templateFitBounds = new WeakMap();
function fit(template, width, length, height = Infinity, matchHull = false) {
  let base = templateFitBounds.get(template);
  if (!base) {
    const probe = clone(template);
    probe.updateMatrixWorld(true);
    probe.traverse((part) => {
      if (part.isSkinnedMesh) {
        part.skeleton.update();
        part.computeBoundingBox();
      }
    });
    const bounds = new THREE.Box3().setFromObject(probe);
    const size = bounds.getSize(new THREE.Vector3());
    const center = bounds.getCenter(new THREE.Vector3());
    base = {
      sizeX: size.x,
      sizeY: size.y,
      sizeZ: size.z,
      centerX: center.x,
      centerZ: center.z,
      minY: bounds.min.y,
    };
    templateFitBounds.set(template, base);
    disposeSkeletons(probe);
  }
  const visual = clone(template);
  visual.userData.fitBase = base;
  const scale = Math.min(width / base.sizeX, length / base.sizeZ, height / base.sizeY);
  const scaleZ = matchHull ? length / base.sizeZ : scale;
  visual.scale.set(scale, scale, scaleZ);
  visual.position.set(-base.centerX * scale, -base.minY * scale, -base.centerZ * scaleZ);
  visual.updateMatrixWorld(true);
  visual.traverse((part) => {
    if (part.isMesh) {
      part.castShadow = true;
      part.receiveShadow = true;
    }
  });
  return visual;
}

export class TrafficBatches {
  constructor(scene, capacity = 72 * 8) {
    this.scene = scene;
    this.capacity = capacity;
    this.groups = new Map();
    this.entries = [];
    this.parts = new Set();
    this.mergedBodies = [];
    this.bodyGeometries = new Map();
    this.sphere = new THREE.Sphere();
    this.matrix = new THREE.Matrix4();
    this.disposed = false;
  }
  eligible(part) {
    return part.isMesh && !part.isSkinnedMesh && !part.isInstancedMesh
      && !part.children.length && !Array.isArray(part.material)
      && !part.material.transparent && part.material.name !== "glass"
      && !(part.material.transmission > 0) && !part.morphTargetInfluences
      && !part.geometry.hasAttribute("tangent") && part.visible && !this.parts.has(part);
  }
  frameFor(record, part) {
    for (let parent = part; parent && parent !== record.visual; parent = parent.parent)
      if (record.wheels?.some((wheel) => wheel.part === parent)) return record.visual;
    return this.scene;
  }
  mergeBodies(record) {
    const groups = new Map();
    record.visual.traverse((part) => {
      if (!this.eligible(part) || this.frameFor(record, part) !== this.scene
          || part.geometry.groups.length || part.geometry.drawRange.start !== 0
          || part.geometry.drawRange.count !== Infinity
          || Object.keys(part.geometry.attributes).length !== 2
          || !["position", "normal"].every((name) => part.geometry.attributes[name]?.itemSize === 3)) return;
      const matrix = new THREE.Matrix4();
      for (let parent = part; parent && parent !== record.visual; parent = parent.parent) {
        if (!parent.visible) return;
        if (parent.matrixAutoUpdate) parent.updateMatrix();
        matrix.premultiply(parent.matrix);
      }
      if (matrix.determinant() <= 0) return;
      const { uuid, ...properties } = part.material.toJSON();
      const schema = Object.entries(part.geometry.attributes).sort(([a], [b]) => a.localeCompare(b)).map(([name, attribute]) =>
        [name, attribute.itemSize, attribute.normalized, attribute.array.constructor.name]);
      const key = JSON.stringify([properties, schema, !!part.geometry.index, part.castShadow,
        part.receiveShadow, part.renderOrder, part.layers.mask, part.frustumCulled]);
      let group = groups.get(key);
      if (!group) groups.set(key, group = []);
      group.push({ part, matrix });
    });
    for (const sources of groups.values()) {
      if (sources.length < 2) continue;
      const key = JSON.stringify(sources.map(({ part, matrix }) => [part.geometry.uuid, matrix.elements]));
      let geometry = this.bodyGeometries.get(key);
      if (!geometry) {
        const parts = sources.map(({ part, matrix }) => {
          const geometry = new THREE.BufferGeometry();
          for (const name of ["position", "normal"]) {
            const source = part.geometry.attributes[name], values = new Float32Array(source.count * 3);
            for (let i = 0; i < source.count; i++) {
              values[i * 3] = source.getX(i);
              values[i * 3 + 1] = source.getY(i);
              values[i * 3 + 2] = source.getZ(i);
            }
            geometry.setAttribute(name, new THREE.BufferAttribute(values, 3));
          }
          if (part.geometry.index) geometry.setIndex(part.geometry.index.clone());
          return geometry.applyMatrix4(matrix);
        });
        geometry = mergeGeometries(parts);
        parts.forEach((part) => part.dispose());
        if (!geometry) throw new Error("Unable to merge exact district traffic body geometry.");
        this.bodyGeometries.set(key, geometry);
      }
      const { part } = sources[0], mesh = new THREE.Mesh(geometry, part.material);
      mesh.name = "district-exact-traffic-body";
      mesh.castShadow = part.castShadow;
      mesh.receiveShadow = part.receiveShadow;
      mesh.renderOrder = part.renderOrder;
      mesh.layers.mask = part.layers.mask;
      mesh.frustumCulled = part.frustumCulled;
      record.visual.add(mesh);
      sources.forEach(({ part }) => { part.visible = false; });
      this.mergedBodies.push({ mesh, sources: sources.map(({ part }) => part) });
    }
  }
  add(record) {
    if (this.disposed) throw new Error("Cannot add traffic to a disposed batch.");
    this.mergeBodies(record);
    record.visual.traverse((part) => {
      if (!this.eligible(part)) return;
      // Keep the fit scale in the mesh normal matrix, not a sheared wheel instance.
      const frame = this.frameFor(record, part);
      const key = `${part.geometry.uuid}:${part.material.userData.trafficPaletteKey ?? part.material.uuid}` +
        `:${part.castShadow}:${part.receiveShadow}:${part.renderOrder}:${part.layers.mask}:${part.frustumCulled}`;
      this.entries.push({ part, record, frame, key });
      this.parts.add(part);
      part.visible = false;
    });
  }
  update() {
    if (this.disposed) return;
    const buckets = new Map(), inverses = new Map();
    for (const entry of this.entries) {
      const { part, frame } = entry;
      let visible = true;
      for (let parent = part.parent; parent; parent = parent.parent)
        if (!parent.visible && !this.parts.has(parent)) { visible = false; break; }
      if (!visible) continue;
      let inverse = inverses.get(frame);
      if (!inverse) {
        inverse = frame.matrixWorld.clone().invert();
        inverses.set(frame, inverse);
      }
      this.matrix.multiplyMatrices(inverse, part.matrixWorld);
      const e = this.matrix.elements,
        xx = e[0] ** 2 + e[1] ** 2 + e[2] ** 2,
        yy = e[4] ** 2 + e[5] ** 2 + e[6] ** 2,
        zz = e[8] ** 2 + e[9] ** 2 + e[10] ** 2,
        xy = e[0] * e[4] + e[1] * e[5] + e[2] * e[6],
        xz = e[0] * e[8] + e[1] * e[9] + e[2] * e[10],
        yz = e[4] * e[8] + e[5] * e[9] + e[6] * e[10];
      if (this.matrix.determinant() <= 0 ||
          Math.abs(xy) > 1e-7 * Math.sqrt(xx * yy) ||
          Math.abs(xz) > 1e-7 * Math.sqrt(xx * zz) ||
          Math.abs(yz) > 1e-7 * Math.sqrt(yy * zz)) {
        part.visible = true;
        continue;
      }
      part.visible = false;
      if (!part.geometry.boundingSphere) part.geometry.computeBoundingSphere();
      this.sphere.copy(part.geometry.boundingSphere).applyMatrix4(part.matrixWorld);
      const cell = frame === this.scene
        ? `${Math.floor(this.sphere.center.x / 8)}:${Math.floor(this.sphere.center.z / 8)}`
        : frame.uuid;
      const key = `${entry.key}:${cell}`;
      let bucket = buckets.get(key);
      if (!bucket) buckets.set(key, bucket = []);
      bucket.push(entry);
    }
    for (const [key, { mesh }] of this.groups)
      if (!buckets.has(key)) {
        mesh.removeFromParent();
        mesh.dispose();
        this.groups.delete(key);
      }
    for (const [key, entries] of buckets) {
      if (entries.length > this.capacity) throw new Error("District render batch capacity exceeded.");
      const { part, frame } = entries[0];
      let group = this.groups.get(key);
      if (!group || group.mesh.instanceMatrix.count < entries.length) {
        group?.mesh.removeFromParent();
        group?.mesh.dispose();
        const capacity = Math.min(this.capacity, 2 ** Math.ceil(Math.log2(entries.length)));
        const mesh = new THREE.InstancedMesh(part.geometry, part.material, capacity);
        mesh.name = "district-exact-traffic-batch";
        mesh.castShadow = part.castShadow;
        mesh.receiveShadow = part.receiveShadow;
        mesh.renderOrder = part.renderOrder;
        mesh.layers.mask = part.layers.mask;
        mesh.frustumCulled = part.frustumCulled;
        mesh.matrixAutoUpdate = false;
        mesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
        frame.add(mesh);
        group = { mesh, entries };
        this.groups.set(key, group);
      }
      const { mesh } = group;
      group.entries = entries;
      mesh.matrixWorld.copy(frame.matrixWorld);
      entries.forEach(({ part }, index) => {
        this.matrix.multiplyMatrices(inverses.get(frame), part.matrixWorld);
        mesh.setMatrixAt(index, this.matrix);
      });
      mesh.count = entries.length;
      mesh.instanceMatrix.updateRange.count = entries.length * 16;
      mesh.instanceMatrix.needsUpdate = true;
      mesh.computeBoundingSphere();
    }
  }
  diagnostics() {
    return { batches: this.groups.size,
      originalSubmissions: this.entries.length +
        this.mergedBodies.reduce((sum, body) => sum + body.sources.length - 1, 0),
      submittedInstances: [...this.groups.values()].reduce((sum, group) => sum + group.mesh.count, 0),
      allocatedInstances: [...this.groups.values()].reduce((sum, group) => sum + group.mesh.instanceMatrix.count, 0),
      mergedBodies: this.mergedBodies.length,
      ownedBodyGeometries: this.bodyGeometries.size,
      disposed: this.disposed };
  }
  dispose() {
    if (this.disposed) return;
    this.disposed = true;
    for (const { part } of this.entries) part.visible = true;
    for (const { mesh } of this.groups.values()) {
      mesh.removeFromParent();
      mesh.dispose();
    }
    for (const { mesh, sources } of this.mergedBodies) {
      mesh.removeFromParent();
      sources.forEach((part) => { part.visible = true; });
    }
    for (const geometry of this.bodyGeometries.values()) geometry.dispose();
    this.groups.clear();
    this.entries.length = 0;
    this.parts.clear();
    this.mergedBodies.length = 0;
    this.bodyGeometries.clear();
  }
}

function chaosHazardResources(view) {
  view.chaosHazardGeometry ??= new THREE.SphereGeometry(.14, 8, 5);
  view.chaosHazardHaloGeometry ??= new THREE.SphereGeometry(.19, 9, 6);
  view.chaosHazardMaterial ??= new THREE.MeshStandardMaterial({
    color: 0xffb12d, emissive: 0xff7a0c, emissiveIntensity: 4.6,
    roughness: .32, metalness: 0,
  });
  view.chaosSmokeGeometry ??= new THREE.SphereGeometry(.5, 8, 6);
  view.chaosSmokeMaterial ??= new THREE.MeshBasicMaterial({
    color: 0x383d3b, transparent: true, opacity: .48,
    depthWrite: false, toneMapped: false,
  });
  view.chaosFlasherPool ??= [];
  view.chaosSmokePool ??= [];
}

function createChaosFlasher(view) {
  const group = new THREE.Group();
  group.name = "street-chaos-hazard-flashers";
  for (let i = 0; i < 4; i++) {
    const lamp = new THREE.Mesh(view.chaosHazardGeometry, view.chaosHazardMaterial);
    lamp.name = "street-chaos-corner-flasher";
    group.add(lamp);
  }
  const halo = new THREE.Mesh(view.chaosHazardHaloGeometry, view.chaosHazardMaterial);
  halo.name = "street-chaos-hazard-halo";
  group.add(halo);
  return group;
}

function createChaosSmoke(view) {
  const group = new THREE.Group();
  group.name = "street-chaos-wreck-smoke";
  for (let i = 0; i < 9; i++) {
    const puff = new THREE.Mesh(view.chaosSmokeGeometry, view.chaosSmokeMaterial);
    puff.name = "street-chaos-smoke-puff";
    group.add(puff);
  }
  return group;
}

export class WorldView {
  get playerRig() {
    return this.roots.get("player")?.vehicleRig ?? null;
  }
  constructor(world, { loadAsset = asset, highVram = false, lowPower = false } = {}) {
    this.world = world;
    this.highVram = Boolean(highVram);
    this.lowPower = Boolean(lowPower);
    this._cameraForwardX = 0;
    this._cameraForwardZ = 0;
    this._hasCameraForward = false;
    this._camDirScratch = new THREE.Vector3();
    this.roots = new Map();
    this.barriers = new Map();
    this.signals = [];
    this.status = { loaded: 0, failed: [] };
    this.surfaces = { road: [], pavement: [] };
    this.disposed = false;
    const scene = (this.scene = new THREE.Scene());
    this.metro = world.environment === "metro";
    this.cityStreetFinish = usesCityV4StreetFinish(world);
    this.facadeRelief = this.cityStreetFinish && !this.lowPower ? facadeRelief() : null;
    this.reliefMaterials = new WeakSet();
    if (this.metro) {
      this.loadAsset = loadAsset;
      this.metroSilhouettes = new MetroSilhouettes(scene, { lowPower: this.lowPower });
      this.metroModels = new MetroTrafficModels();
      this.metroParked = [];
      this.metroStalls = [];
      this.metroAssets = new Map();
      this.metroAnchors = [];
      this.metroLead = new THREE.Vector3();
      this.metroPending = [];
      this.metroTrafficKinds = new Set();
      this.metroTrafficGround = { height: .12, pitch: 0, roll: 0 };
      this.metroFrame = this.metroPresented = this.metroProxyActors = this.metroCulledPedestrians = 0;
      this.metroAlpha = 1;
      this.metroGroundRoads = world.roads;
      const orthoRoads = (world.roads ?? []).filter(road => road.axis !== "diag");
      this.metroDiagRoads = (world.roads ?? []).filter(road => road.axis === "diag");
      this.metroAsphalt = orthoRoads.map(road => roadRect(road));
      this.metroPavement = orthoRoads.map(road => roadRect(road, -2.5));
    }
    this.pursuitView = world.pursuit || this.metro ? createPursuitView(scene, world) : null;
    this.crashEffects = world.player ? createCrashEffects(scene) : null;
    this.celAnimation = world.player ? createCelAnimationSystem(scene) : null;
    this.streetSurfaces = null;
    this._gradScratch = { elevationM: 0, dhdx: 0, dhdz: 0 };
    this._lastCrashSimTime = null;
    this.drillPatrolModels = world.pursuit?.packLab ? new MetroTrafficModels() : null;
    this.trafficBatches = world.environment === "egypt" ? new TrafficBatches(scene) : null;
    const grandCity = (world.config?.cityVersion ?? 0) >= 5;
    this.grandCity = grandCity;
    this.activeCandidateId = DEFAULT_DRIVE_CANDIDATE_ID;
    if (this.metro && grandCity)
      scene.onBeforeRender = (_renderer, _scene, camera) => this.metroSilhouettes.packForCamera(camera);
    this.metroMaterialDetail = this.metro && grandCity ? createMetroMaterialDetail() : null;
    this.sunOffset = grandCity ? SUN_OFFSET_V5.clone() : SUN_OFFSET.clone();
    this.sunRight = grandCity ? SUN_RIGHT_V5.clone() : SUN_RIGHT.clone();
    this.sunUp = grandCity ? SUN_UP_V5.clone() : SUN_UP.clone();
    this.cinematicRoadTextures = grandCity ? createCinematicRoadTextures() : null;
    this.skyDome = null;
    scene.background = new THREE.Color(grandCity ? 0x465668 : DRIVE_PALETTE.skyHorizonMistWarm);
    scene.fog = grandCity
      ? new THREE.Fog(0x565f6a, 120, 460)
      : new THREE.Fog(CEL_PALETTE.fogCobaltCyan, 150, 420);
    this.skyDome = createCairoTwilightSkyDome(this.sunOffset, getDriveCandidate(this.activeCandidateId));
    scene.add(this.skyDome);
    let environmentLoad = null;
    if (world.environment === "city" || world.environment === "egypt" || this.metro) {
      streetLighting ??= new RGBELoader().loadAsync(
        "/assets/lighting/urban_alley_01_1k.hdr",
      );
      environmentLoad = streetLighting
        .then((texture) => {
          if (this.disposed) return;
          texture.mapping = THREE.EquirectangularReflectionMapping;
          scene.environment = texture;
        })
        .catch(() => this.status.failed.push("street-lighting"));
    }
    this.hemiLight = grandCity
      ? new THREE.HemisphereLight(0x8ba3be, 0x564d42, 0.72)
      : new THREE.HemisphereLight(DRIVE_PALETTE.hemiSkyAzure, DRIVE_PALETTE.hemiGroundSandstone, 0.84);
    scene.add(this.hemiLight);
    const sun = new THREE.DirectionalLight(grandCity ? 0xffc68c : DRIVE_PALETTE.sunKeyColor, grandCity ? 3.35 : 2.85);
    sun.position.copy(this.sunOffset);
    sun.castShadow = true;
    sun.shadow.mapSize.set(2048, 2048);
    sun.shadow.camera.left = sun.shadow.camera.bottom = -85;
    sun.shadow.camera.right = sun.shadow.camera.top = 85;
    sun.shadow.camera.near = 1;
    sun.shadow.camera.far = grandCity ? 310 : 290;
    sun.shadow.bias = -0.0002;
    sun.shadow.normalBias = 0.02;
    sun.shadow.radius = 1.15;
    scene.add(sun, sun.target);
    this.sun = sun;
    // Isolate legacy unshadowed fill/point lights onto layer 3 so CPU unit-test properties
    // remain 100% intact while layer-0 WebGL cameras render clean single-sun shadows & contrast.
    const rimLight = new THREE.DirectionalLight(grandCity ? 0x6c8eb2 : DRIVE_PALETTE.rimWarmIvory, grandCity ? 1.25 : 0.72);
    rimLight.position.set(grandCity ? 72 : 75, grandCity ? 54 : 55, grandCity ? -86 : 65);
    rimLight.castShadow = false;
    rimLight.layers.set(3);
    scene.add(rimLight);
    this.rimLight = rimLight;
    const streetFillLight = new THREE.DirectionalLight(0xffe6c2, grandCity ? 1.24 : 0.78);
    streetFillLight.name = "street-corridor-fill-light";
    streetFillLight.position.set(84, 68, 96);
    streetFillLight.castShadow = false;
    streetFillLight.layers.set(3);
    scene.add(streetFillLight, streetFillLight.target);
    this.streetFillLight = streetFillLight;
    const playerStreetLight = new THREE.PointLight(0xfff3dc, 3.8, 30, 1.25);
    playerStreetLight.name = "player-street-key-light";
    playerStreetLight.castShadow = false;
    playerStreetLight.layers.set(3);
    scene.add(playerStreetLight);
    this.playerStreetLight = playerStreetLight;
    const playerSculptLight = new THREE.PointLight(0xeef6ff, 1.85, 16, 1.5);
    playerSculptLight.name = "player-sculpt-fill-light";
    playerSculptLight.castShadow = false;
    playerSculptLight.layers.set(3);
    scene.add(playerSculptLight);
    this.playerSculptLight = playerSculptLight;
    this._sunAnchorX = NaN;
    this._sunAnchorZ = NaN;
    this._visualCandidateApplied = false;
    this._overheadShadowExtent = 0;
    this._sunPullbackM = 0;
    this._shadowFrustumDirty = false;
    this._sunDirScratch = new THREE.Vector3();
    this.sunAnchor = new THREE.Vector3();
    const initPx = world.player?.x ?? 0;
    const initPz = world.player?.z ?? 0;
    const initElev = world.terrainElevationAt ? world.terrainElevationAt(initPx, initPz) : 0;
    this.updateSunShadowAnchor(initPx, initPz);
    this.updatePlayerLighting(initPx, 0.12 + initElev + (world.player?.y ?? 0), initPz, world.player?.heading ?? 0);
    this.egyptStreets = createEgyptStreetLayer(world, { streamDetails: this.metro, highVram: this.highVram });
    scene.add(this.egyptStreets.root);
    this.skylineLandmarks = null;
    this.streetStorytelling = null;
    this.rainAtmosphere = null;
    this._practicalLightsScratch = Array.from({ length: 12 }, () => ({
      x: 0, y: -1000, z: 0, range: 0, colorHex: 0xffffff, intensity: 0, dx: 0, dy: -1, dz: 0, cosCone: -2,
    }));
    this._sensorSavedLighting = null;
    if (this.metro && grandCity) {
      this.skylineLandmarks = createCairoSkylineLandmarks(world, { applyMaterial: applyCelMaterial });
      scene.add(this.skylineLandmarks.root);
      this.streetStorytelling = createCairoStreetStorytelling(world, { applyMaterial: applyCelMaterial });
      scene.add(this.streetStorytelling.root);
      this.rainAtmosphere = createCairoRainAtmosphere(scene, world);
    }
    let groundWidth = 650, groundDepth = 650, groundX = 0, groundZ = 0;
    if (grandCity) {
      let minX = Infinity, maxX = -Infinity, minZ = Infinity, maxZ = -Infinity;
      for (const road of world.roads ?? []) {
        const r = isDiagonalRoad(road)
          ? (() => {
              const { length, ux, uz, mx, mz } = diagRoadInfo(road);
              const h = road.width / 2 + 2.5, halfLen = length / 2 + h;
              const extX = Math.abs(ux) * halfLen + Math.abs(uz) * h;
              const extZ = Math.abs(uz) * halfLen + Math.abs(ux) * h;
              return { minX: mx - extX, maxX: mx + extX, minZ: mz - extZ, maxZ: mz + extZ };
            })()
          : roadRect(road, -2.5);
        minX = Math.min(minX, r.minX); maxX = Math.max(maxX, r.maxX);
        minZ = Math.min(minZ, r.minZ); maxZ = Math.max(maxZ, r.maxZ);
      }
      if (Number.isFinite(minX)) {
        groundX = (minX + maxX) / 2;
        groundZ = (minZ + maxZ) / 2;
        groundWidth = Math.max(2600, maxX - minX + 800);
        groundDepth = Math.max(2600, maxZ - minZ + 800);
      } else {
        groundWidth = groundDepth = 2600;
      }
    }
    const ground = new THREE.Mesh(
      new THREE.PlaneGeometry(groundWidth, groundDepth),
      material(grandCity ? CEL_PALETTE.groundDistantCobaltSlate : this.cityStreetFinish ? CITY_V4_SURFACE.ground : world.environment === "lab" ? 0x1d3561 : 0x203864),
    );
    ground.rotation.x = -Math.PI / 2;
    ground.userData.owned = true;
    ground.position.set(groundX, -0.05, groundZ);
    ground.receiveShadow = true;
    ground.material.roughness = 0.94;
    ground.material.envMapIntensity = 0.0;
    scene.add(ground);
    this.sampleRoadElevationAt = world.terrainElevationAt ?? (() => 0);
    this.buildRoads();
    if (this.cinematicRoadTextures) this.applyCinematicRoadSurfaces();
    this.contactShadows = world.player ? createVehicleContactShadows(scene) : null;
    this.streetSurfaces = this.metro && world.terrain
      ? createStreetSurfacesView(scene, world, { lampPoolOpacity: 0.045, lampBulbOpacity: 0.20 })
      : null;
    if (this.streetSurfaces) {
      const roadMeshes = [
        ...this.surfaces.pavement,
        ...this.surfaces.road,
        ...(this._roadMarkingsMesh ? [this._roadMarkingsMesh] : []),
      ];
      this.streetSurfaces.group = {
        traverse: (fn) => {
          for (const m of roadMeshes) m.traverse(fn);
          this.streetSurfaces.root?.traverse?.(fn);
        },
      };
      if (typeof this.streetSurfaces.diagnostics === "function" && this._terrainRoadDiagnostics) {
        this.streetSurfaces.diagnostics.totalTriangles = this._terrainRoadDiagnostics.totalTriangles;
      }
    }
    this.cityProps = world.config?.cityPropProfile === CITY_PROP_PROFILE
      ? createCityPropsView(scene, world, { lowPower: this.lowPower })
      : null;
    if (this.cityProps) {
      for (const name of ["street-trees-trunks-instanced", "street-trees-canopies-instanced"]) {
        const mesh = scene.getObjectByName(name);
        if (mesh) mesh.removeFromParent();
      }
    }
    if (!grandCity && (world.environment === "city" || world.environment === "egypt" || world.pursuit || this.metro))
      this.loadSurfaces();
    if (world.environment === "city") addPlaceSigns(THREE, scene, world);
    this.buildStatics();
    if (world.environment === "egypt") {
      this.districtProps = createDistrictProps(world, { loadAsset: asset, fit, assetFor: actorAsset });
      scene.add(this.districtProps.root);
    }
    if (!world.pursuit && !this.metro) this.buildSignals();
    if (this.metro) {
      // Roads and ground have no changing transforms; only the moving roots
      // and the lights need an updated matrix tree for each camera pass.
      this.metroPlaybackBackdrop = new Set(scene.children.filter(child =>
        child.name !== "pursuit-layer" && child.name !== "crash-effects-layer" && child.name !== "cel-presentation-fx"));
      scene.updateMatrixWorld(true);
      scene.matrixAutoUpdate = false;
      for (const child of scene.children)
        if ((child.isMesh && child !== this.skyDome) || child === this.egyptStreets.root)
          child.matrixAutoUpdate = child.matrixWorldAutoUpdate = false;
      this.addActor(world.player);
    } else {
      for (const actor of world.actors) this.addActor(actor);
    }
    const routeMat = new THREE.MeshBasicMaterial({
      color: DRIVE_PALETTE.routeWayfindingSage,
      transparent: true,
      opacity: 0.62,
      depthWrite: false,
      depthTest: true,
      side: THREE.DoubleSide,
      polygonOffset: true,
      polygonOffsetFactor: -3,
      polygonOffsetUnits: -3,
      toneMapped: false,
    });
    routeMat.customProgramCacheKey = () => "drive-route-ribbon-fade-v1";
    routeMat.onBeforeCompile = (shader) => {
      shader.vertexShader = shader.vertexShader
        .replace("#include <common>", "#include <common>\nattribute float aRibbonAlpha;\nvarying float vRibbonAlpha;")
        .replace("#include <begin_vertex>", "#include <begin_vertex>\nvRibbonAlpha = aRibbonAlpha;");
      shader.fragmentShader = shader.fragmentShader
        .replace("#include <common>", "#include <common>\nvarying float vRibbonAlpha;")
        .replace("#include <color_fragment>", "#include <color_fragment>\ndiffuseColor.a *= vRibbonAlpha;");
    };
    this.route = new THREE.Mesh(new THREE.BufferGeometry(), routeMat);
    this.route.name = "planned-route";
    this.route.frustumCulled = false;
    this.route.renderOrder = 5;
    this.route.raycast = noPick;
    this.route.visible = false;
    this.route.userData.owned = true;
    scene.add(this.route);
    this.route.updateMatrixWorld(true);
    this.routeRevision = -1;
    this._routeSourceRef = null;
    this._routeCursor = -1;
    this._routePlayerX = NaN;
    this._routePlayerZ = NaN;
    this._routePlayerHeading = NaN;
    this._pursuitRoutePreview = null;
    this._trailingBehindM = 0;
    this._egoArcActive = false;
    this._hazardCount = 0;

    this.trajectoryOverlays = new THREE.Group();
    this.trajectoryOverlays.name = "ego-and-hazard-trajectories";
    this.trajectoryOverlays.renderOrder = 6;
    const egoDashData = new Uint8Array(64 * 4);
    for (let y = 0; y < 64; y++) {
      const inDash = (y % 16) < 9 ? 1 : 0;
      const edgeSoft = inDash ? Math.sin(((y % 16) / 9) * Math.PI) : 0;
      const a = Math.round(Math.min(1, edgeSoft * 1.15) * 255);
      const o = y * 4;
      egoDashData[o] = 255;
      egoDashData[o + 1] = 255;
      egoDashData[o + 2] = 255;
      egoDashData[o + 3] = a;
    }
    const egoDashTex = new THREE.DataTexture(egoDashData, 1, 64, THREE.RGBAFormat);
    egoDashTex.wrapS = THREE.ClampToEdgeWrapping;
    egoDashTex.wrapT = THREE.RepeatWrapping;
    egoDashTex.repeat.set(1, 7);
    egoDashTex.needsUpdate = true;
    egoDashTex.userData.owned = true;
    this._egoArcMesh = new THREE.Mesh(
      new THREE.BufferGeometry(),
      new THREE.MeshBasicMaterial({
        color: CEL_PALETTE.egoTrajectoryCyan,
        map: egoDashTex,
        transparent: true,
        opacity: 0.34,
        depthWrite: false,
        depthTest: true,
        side: THREE.DoubleSide,
        polygonOffset: true,
        polygonOffsetFactor: -4,
        polygonOffsetUnits: -4,
        toneMapped: false,
      }),
    );
    this._egoArcMesh.name = "ego-trajectory-ribbon";
    this._egoArcMesh.frustumCulled = false;
    this._egoArcMesh.renderOrder = 6;
    this._egoArcMesh.raycast = noPick;
    this._egoArcMesh.visible = false;
    this._egoArcMesh.userData.owned = true;
    this.trajectoryOverlays.add(this._egoArcMesh);

    this._hazardMeshes = Array.from({ length: 3 }, (_, idx) => {
      const mesh = new THREE.Mesh(
        new THREE.BufferGeometry(),
        new THREE.MeshBasicMaterial({
          color: CEL_PALETTE.hazardTrajectoryOrangeRed,
          transparent: true,
          opacity: 0.86,
          depthWrite: false,
          depthTest: true,
          side: THREE.DoubleSide,
          polygonOffset: true,
          polygonOffsetFactor: -4,
          polygonOffsetUnits: -4,
          toneMapped: false,
        }),
      );
      mesh.name = `hazard-trajectory-ribbon-${idx}`;
      mesh.frustumCulled = false;
      mesh.renderOrder = 6;
      mesh.raycast = noPick;
      mesh.visible = false;
      mesh.userData.owned = true;
      this.trajectoryOverlays.add(mesh);
      return mesh;
    });
    this.trajectoryOverlays.egoMesh = this._egoArcMesh;
    this.trajectoryOverlays.hazardMesh = this._hazardMeshes[0];
    this.trajectoryOverlays.hazardMeshes = this._hazardMeshes;
    scene.add(this.trajectoryOverlays);
    this.trajectoryOverlays.updateMatrixWorld(true);
    if (this.metro && grandCity) {
      this.seedStreetChaosHazardPools();
      if (this.highVram) this.seedMetroTrafficPool();
    }
    this.trackStartupAssets(environmentLoad);
  }
  buildRoads() {
    const { roads } = this.world;
    if (typeof this.world.terrainElevationAt === "function") {
      const terrainRoadParts = buildTerrainRoadParts(
        roads,
        this.world.drivingRoads ?? roads,
        this.world.terrainElevationAt,
        { metro: this.metro, environment: this.world.environment, cityStreetFinish: this.cityStreetFinish,
          flyover: this.world.terrain?.flyover,
          flyoverWalls: this.world.terrain?.flyover ? this.world.statics.filter(body => body.kind === FLYOVER_WALL) : [] },
      );
      this._terrainRoadDiagnostics = terrainRoadParts?.diagnostics ?? null;
      this.sampleRoadElevationAt = terrainRoadParts?.sampleRoadElevationAt ?? this.world.terrainElevationAt ?? (() => 0);
      const { pavementParts, roadParts, markingParts, retainingParts } = terrainRoadParts;
      if (retainingParts.length) {
        const retaining = mergedSurface(this.scene, retainingParts, 0x9c988c);
        retaining.name = "road-retaining-walls";
        this.surfaces.pavement.push(retaining);
      }
      if (pavementParts.length) {
        this.surfaces.pavement.push(
          mergedSurface(this.scene, pavementParts, this.cityStreetFinish ? CITY_V4_SURFACE.pavement.base : 0xc1b9a5),
        );
      }
      if (roadParts.length) {
        this.surfaces.road.push(
          mergedSurface(this.scene, roadParts, this.cityStreetFinish ? CITY_V4_SURFACE.road.base : CEL_PALETTE.asphaltDeepNavySlate),
        );
      }
      if (markingParts.length) {
        const paint = mergedSurface(this.scene, markingParts, this.grandCity ? CEL_PALETTE.laneMarkingGoldIvory : this.cityStreetFinish ? 0xffffff : CEL_PALETTE.laneMarkingGoldIvory);
        paint.name = "road-markings";
        if (this.cityStreetFinish) paint.material.vertexColors = true;
        else paint.castShadow = true;
        this._roadMarkingsMesh = paint;
      }
      return;
    }
    this.sampleRoadElevationAt = this.world.terrainElevationAt ?? (() => 0);
    const pavementParts = [],
      roadParts = [],
      markingParts = [];
    const mark = (width, length, x, z, heading = 0) => {
      if (this.cityStreetFinish) return wornPaint(width, length, x, z, heading);
      const g = new THREE.BoxGeometry(width, .005, length);
      if (heading) g.rotateY(heading);
      return g.translate(x, .1205, z);
    };
    // Sidewalk slabs first, then asphalt. The same expanded rectangles are
    // used in bodyOnRoad(), including the ends where roads meet.
    for (const road of roads) {
      if (road.axis === "diag") {
        const { length, heading, mx, mz } = diagRoadInfo(road);
        pavementParts.push(orientedSurfaceGeometry(
          road.width + 5.0, length + road.width + 5.0, 0.1, -0.03, mx, mz, heading, 1.8,
        ));
      } else {
        const r = roadRect(road, -2.5);
        pavementParts.push(surfaceGeometry(r, 0.1, -0.03, 1.8));
      }
    }
    this.surfaces.pavement.push(
      mergedSurface(this.scene, pavementParts, this.cityStreetFinish ? CITY_V4_SURFACE.pavement.base : 0xc1b9a5),
    );
    for (const road of roads) {
      if (road.axis === "diag") {
        const { length, ux, uz, heading, mx, mz } = diagRoadInfo(road);
        roadParts.push(orientedSurfaceGeometry(
          road.width, length + road.width, 0.06, 0.055, mx, mz, heading, 2.5,
        ));
        const crossings = this.metro ? diagAvenueCrossings(road, this.world.drivingRoads ?? roads, roads) : [];
        for (const along of crossings) {
          for (let offset = -road.width / 2 + .75; offset < road.width / 2 - .3; offset += .95) {
            const bx = road.x1 + ux * along + uz * offset;
            const bz = road.z1 + uz * along - ux * offset;
            markingParts.push(mark(.48, 2.2, bx, bz, heading));
          }
        }
        if (road.marking === "center" && !road.sideStreet && !road.parkingBay) {
          const otherRoads = roads.filter((other) => other !== road && (!other.parkingBay || other.supportApron));
          for (let n = 4; n < length - 4; n += 9) {
            const p = { x: road.x1 + ux * n, z: road.z1 + uz * n };
            if (pointOnAnyRoad(p, otherRoads, -2) || crossings.some(along => Math.abs(along - n) < 3.5))
              continue;
            markingParts.push(mark(0.12, 2.8, p.x, p.z, heading));
          }
        }
        continue;
      }
      const r = roadRect(road);
      roadParts.push(surfaceGeometry(r, 0.06, 0.055, 2.5));
      const crossings = this.metro ? avenueCrossings(road, this.world.drivingRoads) : [];
      for (const along of crossings) {
        const vertical = road.axis === "z";
        for (let offset = -road.width / 2 + .75; offset < road.width / 2 - .3; offset += .95) {
          markingParts.push(mark(vertical ? .48 : 2.2, vertical ? 2.2 : .48,
            vertical ? road.fixed + offset : along, vertical ? along : road.fixed + offset));
        }
      }
      for (let n = road.min + 4; !road.parkingBay && n < road.max; n += 9) {
        const p =
          road.axis === "z" ? { x: road.fixed, z: n } : { x: n, z: road.fixed };
        const crossing = roads.some(
          (other) => other.axis !== road.axis && pointOnAnyRoad(p, [other], -2),
        );
        if (crossing || crossings.some(along => Math.abs(along - n) < 3) ||
            road.sideStreet || road.parkingBay || road.marking === "none"
            || ((this.world.environment === "egypt" || this.metro) && road.marking !== "center")) continue;
        const width = road.axis === "z" ? 0.11 : 2.8,
          length = road.axis === "z" ? 2.8 : 0.11;
        markingParts.push(mark(width, length, p.x, p.z));
      }
    }
    this.surfaces.road.push(mergedSurface(this.scene, roadParts, this.cityStreetFinish ? CITY_V4_SURFACE.road.base : CEL_PALETTE.asphaltDeepNavySlate));
    if (markingParts.length) {
      const paint = mergedSurface(this.scene, markingParts, this.grandCity ? CEL_PALETTE.laneMarkingGoldIvory : this.cityStreetFinish ? 0xffffff : 0xcec7ac);
      paint.name = "road-markings";
      if (this.cityStreetFinish) paint.material.vertexColors = true;
      else paint.castShadow = true;
    }
  }
  applyCinematicRoadSurfaces() {
    const tex = this.cinematicRoadTextures;
    if (!tex) return;
    for (const mesh of this.surfaces.road) {
      mesh.material.color.setHex(0xd8d2c8);
      mesh.material.map = tex.road.map;
      mesh.material.bumpMap = tex.road.bumpMap;
      mesh.material.bumpScale = 0.008;
      mesh.material.roughnessMap = tex.road.roughnessMap;
      mesh.material.roughness = 0.88;
      mesh.material.metalness = 0.02;
      mesh.material.envMapIntensity = 0.0;
      if (this.metroMaterialDetail) this.metroMaterialDetail.apply(mesh.material);
      else mesh.material.needsUpdate = true;
    }
    for (const mesh of this.surfaces.pavement) {
      const isRetaining = mesh.name === "road-retaining-walls";
      mesh.material.color.setHex(isRetaining ? CEL_PALETTE.retainingWallTerracotta : 0xe2d0b6);
      mesh.material.map = isRetaining ? null : tex.pavement.map;
      mesh.material.bumpMap = tex.pavement.bumpMap;
      mesh.material.bumpScale = isRetaining ? 0.012 : 0.010;
      mesh.material.roughnessMap = tex.pavement.roughnessMap;
      mesh.material.roughness = 0.86;
      mesh.material.metalness = 0.01;
      mesh.material.envMapIntensity = 0.0;
      if (this.metroMaterialDetail) this.metroMaterialDetail.apply(mesh.material, isRetaining);
      else mesh.material.needsUpdate = true;
    }
  }
  async loadSurfaces() {
    const base = "/assets/textures/roads/";
    try {
      const [road, roadNormal, pavement, pavementNormal] = await Promise.all([
        textureLoader.loadAsync(base + "asphalt_07_diff_1k.jpg"),
        textureLoader.loadAsync(base + "asphalt_07_nor_gl_1k.jpg"),
        textureLoader.loadAsync(base + "concrete_pavement_02_diff_1k.jpg"),
        textureLoader.loadAsync(base + "concrete_pavement_02_nor_gl_1k.jpg"),
      ]);
      const decorate = (meshes, colorMap, normalMap, finish) => {
        const roughnessMap = finish
          ? surfaceRoughness(finish === CITY_V4_SURFACE.road ? .88 : .92, 1)
          : null;
        colorMap.colorSpace = THREE.SRGBColorSpace;
        for (const texture of [colorMap, normalMap]) {
          texture.wrapS = texture.wrapT = THREE.RepeatWrapping;
          texture.anisotropy = 8;
        }
        for (const mesh of meshes) {
          mesh.material.color.setHex(finish?.mapTint ?? 0xffffff);
          mesh.material.map = colorMap;
          mesh.material.normalMap = normalMap;
          mesh.material.roughnessMap = roughnessMap;
          mesh.material.normalScale.setScalar(finish?.relief ?? .20);
          mesh.material.roughness = finish ? .98 : .95;
          mesh.material.envMapIntensity = 0.0;
          mesh.material.needsUpdate = true;
        }
      };
      if (this.disposed) {
        for (const texture of [road, roadNormal, pavement, pavementNormal])
          texture.dispose();
        return;
      }
      const finish = this.cityStreetFinish ? CITY_V4_SURFACE : null;
      decorate(this.surfaces.road, road, roadNormal, finish?.road);
      decorate(this.surfaces.pavement, pavement, pavementNormal, finish?.pavement);
    } catch {
      this.status.failed.push("road-surfaces");
    }
  }
  buildStatics() {
    const names = [
      "building-a",
      "building-c",
      "building-h",
      "building-skyscraper-a",
    ];
    this.world.statics.forEach((site, i) => {
      if (this.cityProps && site.propImpact) return;
      const parked = this.pursuitView && site.kind === "parked-vehicle";
      if (site.kind === "place-sign" || site.kind === "barrier" || site.kind === FLYOVER_WALL ||
          (!parked && site.kind === "parked-vehicle")
          || (site.kind === "building" && ["city", "vision", "egypt", "metro"].includes(this.world.environment))) return;
      if (this.metro && parked) {
        const clampedTuk = site.vehicleKind === "tuktuk" && site.length > 3.3;
        const longParkedTuk = site.vehicleKind === "tuktuk" && site.length > 3.5;
        this.metroParked.push({
          origSite: site,
          site: {
            ...site,
            kind: site.vehicleKind,
            ...(clampedTuk ? { width: Math.min(site.width, 1.54), length: Math.min(site.length, 2.94) } : {}),
            ...(longParkedTuk ? { longParkedTuk: true, slotWidth: site.width, slotLength: site.length } : {}),
            phase: (i * .23) % 1,
          },
        });
        return;
      }
      const group = new THREE.Group();
      const siteElev = this.world.terrainElevationAt ? this.world.terrainElevationAt(site.x, site.z) : 0;
      group.position.set(site.x, 0.12 + siteElev, site.z);
      if (this.pursuitView) {
        group.name = site.id;
        group.rotation.y = site.heading ?? 0;
      }
      this.scene.add(group);
      if (site.kind === "building" && siteElev > 0.04) {
        const plinthH = siteElev + 0.24;
        box(group, site.width, plinthH, site.length, 0x7d7261, 0, -plinthH, 0);
      }
      if (this.pursuitView && site.kind === "wall") {
        const cap = Math.min(.13, site.height / 4);
        box(group, site.width, site.height - cap, site.length, 0x9e8d77);
        box(group, site.width, cap, site.length, 0xb5a991, 0, site.height - cap, 0);
        return;
      }
      const stall = site.kind === "market-stall";
      const fallback = box(
        group,
        site.width,
        site.height,
        site.length,
        stall ? 0x916c45 : [0xac9b84, 0x998775, 0xc1b198, 0x9e9c8c][i % 4],
      );
      if (this.metro && stall) {
        this.metroStalls.push({ site, group, fallback });
        group.updateMatrixWorld(true);
        group.matrixAutoUpdate = group.matrixWorldAutoUpdate = false;
        return;
      }
      const name = stall ? "market-produce" : names[i % names.length];
      const url = parked
        ? actorAsset({ type: "vehicle", kind: site.vehicleKind, phase: 0 }, "pursuit")
        : stall
        ? "/assets/models/props/market-produce.glb"
        : `/assets/models/buildings/${name}.glb`;
      asset(url)
        .then((gltf) => {
          if (this.disposed) return;
          const visual = fit(gltf.scene, site.width, site.length, site.height, Boolean(parked));
          applyCelHierarchy(visual, { rimStrength: 0.22, creaseInk: 0.42, shadowDepth: 0.56 });
          group.add(visual);
          fallback.visible = false;
          this.status.loaded++;
          if (!this.pursuitView && !stall && i % 5 === 0) {
            asset("/assets/models/props/roof-water-tank.glb")
              .then((tank) => {
                if (this.disposed) return;
                const roof =
                  new THREE.Box3().setFromObject(visual).max.y -
                  group.position.y;
                const roofTank = fit(tank.scene, 1.7, 1.8, 2.9);
                roofTank.position.set(1.55, roof + 0.04, -1.35);
                group.add(roofTank);
                this.status.loaded++;
              })
              .catch(() => this.status.failed.push("roof-water-tank"));
          }
        })
        .catch(() => this.status.failed.push(name));
    });
  }
  buildSignals() {
    if (this.metro || this.world.environment === "metro" || this.world.environment === "egypt" || this.world.pursuit) return;
    for (const node of this.world.junctions) {
      if (Math.abs(node.x) % 50 !== 0 || Math.abs(node.z) % 20 !== 0) continue;
      for (const vertical of [true, false]) {
        const root = new THREE.Group();
        root.name = "traffic-signal-pole";
        root.position.set(node.x + 6, 0.15, node.z + (vertical ? -6 : 6));
        this.scene.add(root);
        box(root, 0.12, 3.4, 0.12, 0x555b56);
        box(root, 0.5, 1.15, 0.45, 0x272e2b, 0, 2.8, 0);
        const lights = [];
        for (let i = 0; i < 3; i++) {
          const lamp = new THREE.Mesh(
            new THREE.SphereGeometry(0.13, 8, 6),
            new THREE.MeshBasicMaterial({ color: 0x242b25 }),
          );
          lamp.position.set(0, 3.65 - i * 0.3, -0.24);
          lamp.userData.owned = true;
          root.add(lamp);
          lights.push(lamp);
        }
        this.signals.push({ vertical, lights });
      }
    }
  }
  addActor(actor) {
    const root = new THREE.Group();
    this.scene.add(root);
    const record = { root, actor, visual: null, wheels: [] };
    this.roots.set(actor.id, record);
    this.pursuitView?.attach(record, actor);
    const person = actor.type === "pedestrian";
    const fallback = new THREE.Group();
    root.add(fallback);
    record.fallback = fallback;
    if (actor.id === "player") {
      this.syncPlayerRig(record, actor);
      fallback.visible = false;
      this.status.loaded++;
      return;
    }
    if (this.drillPatrolModels && actor.pursuitRole === "police") {
      Object.assign(record, this.drillPatrolModels.acquire(actor));
      root.add(record.visual);
      fallback.visible = false;
      this.status.loaded++;
      return;
    }
    if (person) {
      box(fallback, 0.4, 0.6, 0.23, 0x52685b, 0, 0.83);
      box(fallback, 0.22, 0.26, 0.22, 0xb27c5c, 0, 1.43);
      for (const side of [-1, 1]) {
        box(fallback, 0.14, 0.8, 0.18, 0x444a4d, side * 0.13, 0.05);
        box(fallback, 0.11, 0.55, 0.14, 0x52685b, side * 0.29, 0.85);
      }
    } else {
      box(
        fallback,
        actor.width,
        0.6,
        actor.length,
        actor.id === "player" ? 0x688b7a : 0x747d82,
        0,
        0.3,
      );
      box(
        fallback,
        actor.width * 0.8,
        0.65,
        actor.length * 0.5,
        0x414b50,
        0,
        0.9,
      );
    }
    const url = actorAsset(actor, this.world.environment);
    asset(url)
      .then((gltf) => {
        if (this.disposed) return;
        const visual = fit(
          gltf.scene,
          person ? Infinity : actor.width,
          person ? Infinity : actor.length,
          person ? actor.body?.heightM ?? 1.78 : 2.3,
          !person && actor.kind !== "tuktuk",
        );
        if (!person)
          visual.traverse((part) => {
            if (part.isMesh && part.material.name === "paint") {
              const originalMaterial = part.material;
              part.material = part.material.clone();
              part.userData.ownedMaterial = true;
              part.material.color.setHex(
                actor.kind === "taxi"
                  ? CEL_PALETTE.taxiGoldenYellow
                  : trafficColors[
                      Math.floor(actor.phase * trafficColors.length)
                    ],
              );
              part.material.userData.trafficPaletteKey =
                `${originalMaterial.uuid}:${part.material.color.getHex()}`;
            }
          });
        applyCelHierarchy(visual, { rimStrength: 0.26, creaseInk: 0.48, shadowDepth: 0.58 });
        root.add(visual);
        fallback.visible = false;
        record.visual = visual;
        this.status.loaded++;
        if (person) {
          record.pedestrianRig = createPedestrianRig(visual, gltf.animations, actor);
        } else {
          visual.traverse((part) => {
            if (/^wheel-(front|rear)-(left|right)$/.test(part.name))
              record.wheels.push({
                part,
                front: part.name.includes("front"),
                quaternion: part.quaternion.clone(),
                radius: Math.max(
                  0.15,
                  new THREE.Box3()
                    .setFromObject(part)
                    .getSize(new THREE.Vector3()).y / 2,
                ),
              });
          });
          this.trafficBatches?.add(record);
        }
      })
      .catch(() => this.status.failed.push(actor.kind));
  }
  metroAsset(url, name) {
    let source = this.metroAssets.get(url);
    if (!source) {
      this.metroAssets.set(url, source = {});
      source.promise = Promise.resolve().then(() => !this.disposed && this.loadAsset(url)).then(gltf => {
        if (this.disposed || !gltf) return;
        source.gltf = gltf;
        this.status.loaded++;
        source.name = name;
      }).catch(() => {
        if (this.disposed) return;
        source.failed = true;
        this.status.failed.push(name);
      });
    }
    return source;
  }
  addMetroActor(actor) {
    const root = new THREE.Group();
    const record = { root, actor, visual: null, wheels: [] };
    if (actor.type === "pedestrian") {
      const { geometry } = this.metroSilhouettes.geometry("pedestrian");
      record.fallback = new THREE.Mesh(geometry, this.metroSilhouettes.material);
      record.fallback.scale.set(actor.body?.widthM ?? .51, actor.body?.heightM ?? 1.78, actor.body?.depthM ?? .32);
      record.fallback.castShadow = true;
      record.fallback.receiveShadow = true;
      root.add(record.fallback);
    } else {
      Object.assign(record, this.metroModels.acquire(actor));
      root.add(record.visual);
      this.pursuitView?.attach(record, actor);
    }
    this.scene.add(root);
    this.roots.set(actor.id, record);
    return record;
  }
  streetChaosFxLayer() {
    if (!this.crashEffects) return null;
    if (!this.crashEffects.layer) {
      const layer = new THREE.Group();
      layer.name = "street-chaos-crash-effects";
      this.scene?.add(layer);
      this.crashEffects.layer = layer;
      this.ownsStreetChaosFxLayer = true;
    }
    return this.crashEffects.layer;
  }
  // Build the shared hazard resources and a few spare groups before the first wreck exists.
  seedStreetChaosHazardPools(count = 4) {
    chaosHazardResources(this);
    while (this.chaosFlasherPool.length < count) this.chaosFlasherPool.push(createChaosFlasher(this));
    while (this.chaosSmokePool.length < count) this.chaosSmokePool.push(createChaosSmoke(this));
  }
  // Pooled hazard groups that are not attached to the scene, for shader pre-warming.
  streetChaosPrewarmNodes() {
    return [...(this.chaosFlasherPool ?? []), ...(this.chaosSmokePool ?? [])].filter(node => !node.parent);
  }
  // Compile every traffic model variant a crash or chase can request before gameplay needs it.
  seedMetroTrafficPool() {
    if (!this.metroModels) return;
    const kinds = ["sedan", "truck", "microbus", "pickup", "taxi"].filter(kind => this.metroModels.hasDedicatedShape(kind));
    const held = [];
    try {
      for (const kind of kinds.slice(0, 4)) {
        const dims = kind === "truck" ? [2.4, 8.2, 3.2] : kind === "microbus" ? [2, 5.2, 2.2] : [1.9, 4.5, 1.47];
        held.push(this.metroModels.acquire({ kind, phase: 0, width: dims[0], length: dims[1], height: dims[2] }));
      }
    } catch {
      // Seeding is an optimization; a model failure must not block the first frame.
    } finally {
      for (const item of held) this.metroModels.release(item.entry);
    }
  }
  ensureStreetChaosHazards(record, actor) {
    const fxLayer = this.streetChaosFxLayer();
    chaosHazardResources(this);
    if (!record.hazardFlasher) {
      const group = this.chaosFlasherPool.pop() ?? createChaosFlasher(this);
      const halfW = (actor.width ?? 1.9) / 2 + .06;
      const halfL = (actor.length ?? 4.4) / 2 + .05;
      const y = (actor.height ?? 1.5) * .55;
      let lampIndex = 0;
      for (const x of [-halfW, halfW]) for (const z of [-halfL, halfL])
        group.children[lampIndex++].position.set(x, y, z);
      group.children[4].position.set(0, (actor.height ?? 1.5) * .72, (actor.length ?? 4.4) * .24);
      (fxLayer ?? record.visual).add(group);
      record.hazardFlasher = group;
    }
    if (!record.accidentSmoke) {
      const group = this.chaosSmokePool.pop() ?? createChaosSmoke(this);
      (fxLayer ?? record.visual).add(group);
      record.accidentSmoke = group;
    }
  }
  updateStreetChaosHazards(record, actor, x, y, z, heading, distance2) {
    this.ensureStreetChaosHazards(record, actor);
    const role = streetChaosAccidentRole(this.world, actor);
    const idHash = record.chaosIdHash ??= String(actor.id ?? "").split("").reduce((sum, ch) => sum + ch.charCodeAt(0), 0);
    const phaseOffset = role?.role === "follower" ? 12 : role?.role === "lead" ? 0 : (idHash % 2) * 12;
    record.hazardFlasher.visible = (((this.world.tick ?? 0) + phaseOffset) % 24) < 12;
    const fxLayer = this.crashEffects?.layer;
    if (record.hazardFlasher.parent === fxLayer) {
      record.hazardFlasher.position.set(x, y, z);
      record.hazardFlasher.rotation.y = heading;
    }
    const smoke = record.accidentSmoke;
    if (!smoke) return;
    smoke.visible = distance2 <= 110 * 110;
    if (!smoke.visible) return;
    const front = (actor.length ?? 4.4) * .34;
    if (smoke.parent === fxLayer)
      smoke.position.set(x + Math.sin(heading) * front, y + .68, z + Math.cos(heading) * front);
    for (let i = 0; i < smoke.children.length; i++) {
      const puff = smoke.children[i];
      const phase = (((this.world.tick ?? 0) + i * 6) % 54) / 54;
      const scale = 1.4 + phase * .5;
      puff.position.set(Math.sin((phase + i) * 5.7) * .28, .18 + phase * 3.2,
        Math.cos((phase + i) * 4.9) * .22);
      puff.scale.set(scale, scale * 1.12, scale);
    }
  }
  hideStreetChaosHazards(record) {
    if (record.hazardFlasher) record.hazardFlasher.visible = false;
    if (record.accidentSmoke) record.accidentSmoke.visible = false;
  }
  clearStreetChaosHazards(record) {
    for (const [key, pool] of [["hazardFlasher", this.chaosFlasherPool], ["accidentSmoke", this.chaosSmokePool]]) {
      const group = record[key];
      if (!group) continue;
      group.removeFromParent();
      group.visible = true;
      if (pool && pool.length < 12 && !this.disposed) pool.push(group);
      record[key] = null;
    }
  }
  removeMetroActor(id, record) {
    if (
      !this.disposed &&
      this.grandCity &&
      record.actor?.type === "pedestrian" &&
      record.pedestrianRig &&
      record.visual
    ) {
      this.metroPedestrianPool ??= new Map();
      this.metroPedestrianPoolCount ??= 0;
      if (this.metroPedestrianPoolCount < 96) {
        const key = actorAsset(record.actor);
        let list = this.metroPedestrianPool.get(key);
        if (!list) {
          list = [];
          this.metroPedestrianPool.set(key, list);
        }
        record.visual.removeFromParent();
        record.visual.rotation.set(0, 0, 0);
        record.visual.visible = true;
        list.push({ visual: record.visual, rig: record.pedestrianRig });
        this.metroPedestrianPoolCount++;
        record.pedestrianRig = record.visual = null;
      }
    }
    record.poseTick = record.poseAlpha = undefined;
    this.clearStreetChaosHazards(record);
    record.pedestrianRig?.dispose();
    disposeSkeletons(record.visual);
    if (record.entry) {
      if (record.visual) applyTrafficCrashDamage(record.visual, { front: 0, rear: 0, left: 0, right: 0, wrecked: false });
      record.lastTrafficDmgKey = null;
      record.lastTrafficDmgVisual = null;
      // Pursuit accessories can remember a previous source until the actor
      // returns. Don't leave that detached group holding the old meshes.
      record.visual?.clear();
      this.metroModels.release(record.entry);
    }
    record.root.removeFromParent().clear();
    record.pedestrianRig = record.visual = record.fallback = record.entry = null;
    record.wheels.length = 0;
    this.roots.delete(id);
  }
  _rebuildMetroRoadHeightGrid(roads) {
    this.metroGroundRoads = roads;
    const orthoRoads = (roads ?? []).filter(road => road.axis !== "diag");
    this.metroDiagRoads = (roads ?? []).filter(road => road.axis === "diag");
    this.metroAsphalt = orthoRoads.map(road => roadRect(road));
    this.metroPavement = orthoRoads.map(road => roadRect(road, -2.5));
    this._groundPtScratch ??= { x: 0, z: 0 };
    const inv = 1 / 16;
    const grid = new Map();
    const cellFor = (cx, cz) => {
      const key = (cx << 16) ^ (cz & 0xffff);
      let cell = grid.get(key);
      if (!cell) {
        cell = { asphalt: null, diag: null, pavement: null };
        grid.set(key, cell);
      }
      return cell;
    };
    for (let i = 0; i < this.metroAsphalt.length; i++) {
      const r = this.metroAsphalt[i];
      const x0 = Math.floor(r.minX * inv), x1 = Math.floor(r.maxX * inv);
      const z0 = Math.floor(r.minZ * inv), z1 = Math.floor(r.maxZ * inv);
      for (let cx = x0; cx <= x1; cx++) {
        for (let cz = z0; cz <= z1; cz++) {
          const c = cellFor(cx, cz);
          (c.asphalt ??= []).push(r);
        }
      }
    }
    for (let i = 0; i < this.metroPavement.length; i++) {
      const r = this.metroPavement[i];
      const x0 = Math.floor(r.minX * inv), x1 = Math.floor(r.maxX * inv);
      const z0 = Math.floor(r.minZ * inv), z1 = Math.floor(r.maxZ * inv);
      for (let cx = x0; cx <= x1; cx++) {
        for (let cz = z0; cz <= z1; cz++) {
          const c = cellFor(cx, cz);
          (c.pavement ??= []).push(r);
        }
      }
    }
    for (let i = 0; i < this.metroDiagRoads.length; i++) {
      const road = this.metroDiagRoads[i];
      const { length, ux, uz, mx, mz } = diagRoadInfo(road);
      const h = road.width / 2 + 2.6;
      const halfLen = length / 2 + h;
      const extX = Math.abs(ux) * halfLen + Math.abs(uz) * h;
      const extZ = Math.abs(uz) * halfLen + Math.abs(ux) * h;
      const x0 = Math.floor((mx - extX) * inv), x1 = Math.floor((mx + extX) * inv);
      const z0 = Math.floor((mz - extZ) * inv), z1 = Math.floor((mz + extZ) * inv);
      for (let cx = x0; cx <= x1; cx++) {
        for (let cz = z0; cz <= z1; cz++) {
          const c = cellFor(cx, cz);
          (c.diag ??= []).push(road);
        }
      }
    }
    this._metroRoadGrid = grid;
  }
  metroGroundHeight(x, z) {
    if (this.metroGroundRoads !== this.world.roads || !this._metroRoadGrid) {
      this._rebuildMetroRoadHeightGrid(this.world.roads);
    }
    const elev = this.world.terrainElevationAt ? this.world.terrainElevationAt(x, z) : 0;
    const key = (Math.floor(x * 0.0625) << 16) ^ (Math.floor(z * 0.0625) & 0xffff);
    const cell = this._metroRoadGrid.get(key);
    if (!cell) return -.05 + elev;
    if (cell.asphalt) {
      for (let i = 0; i < cell.asphalt.length; i++) {
        if (containsXZ(cell.asphalt[i], x, z)) return .115 + elev;
      }
    }
    const pt = this._groundPtScratch;
    if (cell.diag) {
      pt.x = x; pt.z = z;
      if (pointOnAnyRoad(pt, cell.diag, 0)) return .115 + elev;
    }
    if (cell.pavement) {
      for (let i = 0; i < cell.pavement.length; i++) {
        if (containsXZ(cell.pavement[i], x, z)) return .07 + elev;
      }
    }
    if (cell.diag) {
      pt.x = x; pt.z = z;
      if (pointOnAnyRoad(pt, cell.diag, -2.5)) return .07 + elev;
    }
    return -.05 + elev;
  }
  updateSunShadowAnchor(anchorX, anchorZ, forwardX, forwardZ) {
    if (!this.sun || !Number.isFinite(anchorX) || !Number.isFinite(anchorZ)) return;
    if (this.skyDome) {
      this.skyDome.position.set(anchorX, 0, anchorZ);
      this.skyDome.updateMatrix();
      this.skyDome.updateMatrixWorld(true);
    }
    let focusX = anchorX;
    let focusZ = anchorZ;
    if (this._visualCandidateApplied) {
      if (Number.isFinite(forwardX) && Number.isFinite(forwardZ)) {
        const fh = Math.hypot(forwardX, forwardZ);
        if (fh > 1e-4) {
          focusX += (forwardX / fh) * 20;
          focusZ += (forwardZ / fh) * 20;
        }
      } else if (this._hasCameraForward) {
        focusX += this._cameraForwardX * 20;
        focusZ += this._cameraForwardZ * 20;
      }
    }
    const sunRight = this.sunRight ?? SUN_RIGHT;
    const sunUp = this.sunUp ?? SUN_UP;
    const sunOffset = this.sunOffset ?? SUN_OFFSET;
    const shadow = this.sun.shadow;
    const texelX = (shadow.camera.right - shadow.camera.left) / shadow.mapSize.x;
    const texelY = (shadow.camera.top - shadow.camera.bottom) / shadow.mapSize.y;
    const lightX = focusX * sunRight.x + focusZ * sunRight.z;
    const lightY = focusX * sunUp.x + focusZ * sunUp.z;
    const sx = Math.round(lightX / texelX) * texelX;
    const sz = Math.round(lightY / texelY) * texelY;
    if (sx === this._sunAnchorX && sz === this._sunAnchorZ) return;
    this._sunAnchorX = sx;
    this._sunAnchorZ = sz;
    // Quantize in the light's image plane, not a 2 m world grid that jumps across texels.
    const determinant = sunRight.x * sunUp.z - sunRight.z * sunUp.x;
    this.sunAnchor.set((sx * sunUp.z - sz * sunRight.z) / determinant, 0,
      (sz * sunRight.x - sx * sunUp.x) / determinant);
    this.sun.target.position.copy(this.sunAnchor);
    if (this._sunPullbackM > 0) {
      this._sunDirScratch.copy(sunOffset).normalize();
      this.sun.position.copy(this.sunAnchor).addScaledVector(this._sunDirScratch, this._sunPullbackM);
    } else {
      this.sun.position.copy(this.sunAnchor).add(sunOffset);
    }
    this.sun.updateMatrixWorld(true);
    this.sun.target.updateMatrixWorld(true);
  }
  updatePlayerLighting(px, py, pz, heading = 0) {
    if (!Number.isFinite(px) || !Number.isFinite(pz)) return;
    const safeY = Number.isFinite(py) ? py : 0.12;
    const h = Number.isFinite(heading) ? heading : 0;
    if (this.playerStreetLight) {
      this.playerStreetLight.position.set(px, safeY + 7.8, pz - 1.4);
      this.playerStreetLight.updateMatrixWorld(true);
    }
    if (this.playerSculptLight) {
      const sinH = Math.sin(h), cosH = Math.cos(h);
      this.playerSculptLight.position.set(
        px + sinH * 3.4 + cosH * 2.1,
        safeY + 2.35,
        pz + cosH * 3.4 - sinH * 2.1,
      );
      this.playerSculptLight.updateMatrixWorld(true);
    }
    if (this.streetFillLight) {
      this.streetFillLight.target.position.set(px, safeY, pz);
      this.streetFillLight.position.set(px + 84, safeY + 68, pz + 96);
      this.streetFillLight.updateMatrixWorld(true);
      this.streetFillLight.target.updateMatrixWorld(true);
    }
  }
  syncPlayerRig(record, actor) {
    if (record.vehicleRig && record.vehicleModel === actor.vehicleModel) return;
    const playerInit = this.metro || this.grandCity ? { ...actor, pearlClearcoat: true } : actor;
    const nextRig = createPlayerVehicle(null, playerInit);
    const pool =
      nextRig.root.getObjectByName("suv-contact-shadow-pool") ??
      nextRig.root.getObjectByName("king-long-contact-pool") ??
      null;
    if (pool) {
      const isMicrobusPool = pool.name === "king-long-contact-pool";
      // lightPools sits at local +0.022; -0.004 lifts contactShadowPool to roadY + 0.018 cleanly above road/intersections
      pool.position.y = -0.004;
      pool.scale.set(isMicrobusPool ? 1.14 : 1.12, isMicrobusPool ? 1.08 : 1.14, 1);
      if (pool.material) {
        pool.material.color.setHex(DRIVE_PALETTE.contactShadowHex ?? 0x0e0f12);
        pool.material.opacity = this.contactShadows ? 0.46 : 0.72;
        pool.material.polygonOffset = true;
        pool.material.polygonOffsetFactor = -3;
        pool.material.polygonOffsetUnits = -3;
      }
    }
    record.contactShadowPool = pool;
    record.vehicleRig?.dispose();
    record.vehicleRig = nextRig;
    record.vehicleModel = actor.vehicleModel;
    record.visual = nextRig.root;
    record.curbWheels = null;
    record.root.add(record.visual);
  }
  syncMetroPlayer(alpha) {
    const { world } = this, actor = world.player, record = this.roots.get(actor.id);
    this.syncPlayerRig(record, actor);
    const t = Number.isFinite(alpha) ? THREE.MathUtils.clamp(alpha, 0, 1) : 1;
    this.metroAlpha = t;
    const prev = actor.previous && Math.hypot(actor.x - actor.previous.x, actor.z - actor.previous.z) < 12
      ? actor.previous
      : actor;
    const ix = THREE.MathUtils.lerp(prev.x, actor.x, t);
    const iz = THREE.MathUtils.lerp(prev.z, actor.z, t);
    const { ground } = actor, oldGround = prev.ground ?? ground;
    const elev = ground ? THREE.MathUtils.lerp(oldGround.heightM, ground.heightM, t)
      : world.terrainElevationAt?.(ix, iz) ?? 0;
    const iy = .12 + elev + (world.pursuit?.phase === "running" || actor.curbSupportId || prev.curbSupportId
      ? THREE.MathUtils.lerp(prev.y ?? 0, actor.y ?? 0, t)
      : 0);
    record.root.position.set(ix, iy, iz);
    if (record.contactShadowPool) {
      record.contactShadowPool.position.y = -0.004 - Math.max(0, iy - (0.12 + elev));
    }
    const iHeading = (prev.heading ?? 0) + angleDelta(actor.heading ?? 0, prev.heading ?? 0) * t;
    if (ground) {
      record.root.rotation.order = "YXZ";
      record.root.rotation.set(THREE.MathUtils.lerp(oldGround.pitchRad, ground.pitchRad, t), iHeading,
        THREE.MathUtils.lerp(oldGround.rollRad, ground.rollRad, t));
    } else if (world.terrain) {
      const grad = terrainGradientAt(world.terrain, ix, iz, this._gradScratch);
      const sH = Math.sin(iHeading), cH = Math.cos(iHeading);
      const gradeAlong = grad.dhdx * sH + grad.dhdz * cH;
      const camberAcross = grad.dhdx * cH - grad.dhdz * sH;
      record.root.rotation.order = "YXZ";
      record.root.rotation.set(-Math.atan(gradeAlong), iHeading, Math.atan(camberAcross));
    } else {
      record.root.rotation.y = iHeading;
    }
    this.updateSunShadowAnchor(ix, iz);
    this.updatePlayerLighting(ix, iy, iz, iHeading);
    this.pursuitView?.appearance(record.root, world);
    const terrain = actor.vehicle?.suspension?.terrainOffsetsM;
    const twist = ground ? THREE.MathUtils.lerp(oldGround.twistM, ground.twistM, t) : 0;
    if (terrain || twist || record.curbWheels) {
      record.curbWheels ??= Object.entries(CURB_WHEEL_PIVOTS).map(([key, name]) => {
        const pivot = record.vehicleRig.root.getObjectByName(name);
        return { key, pivot, baseY: pivot.position.y };
      });
      for (const { key, pivot, baseY } of record.curbWheels)
        pivot.position.y = baseY + (terrain?.[key] ?? 0) +
          (key === "frontLeft" || key === "rearRight" ? twist : -twist);
      if (!terrain && !twist) record.curbWheels = null;
    }
    record.vehicleRig.update(actor, world.sensors, t);
    const focused = this.focusedPersonId && world.actors.find(a => a.id === this.focusedPersonId && a.type === "pedestrian");
    this.metroFocus = focused ? this.roots.get(focused.id) ?? this.addMetroActor(focused) : null;
    if (focused) {
      const previous = focused.previous ?? focused;
      const x = THREE.MathUtils.lerp(previous.x, focused.x, t), z = THREE.MathUtils.lerp(previous.z, focused.z, t);
      this.metroFocus.root.position.set(x, this.metroGroundHeight(x, z), z);
    }
    return record.root;
  }
  // Parked or stopped traffic re-uses its last terrain fit instead of sampling four wheel heights.
  cachedTrafficGround(actor, x, z, heading) {
    const out = this.metroTrafficGround, elevationAt = this.world.terrainElevationAt;
    const cache = this.metroGroundCache ??= new WeakMap();
    let entry = cache.get(actor);
    if (entry && entry.elevationAt === elevationAt && entry.width === actor.width && entry.length === actor.length &&
        entry.heading === heading && (x - entry.x) ** 2 + (z - entry.z) ** 2 < 1e-6) {
      out.height = entry.height; out.pitch = entry.pitch; out.roll = entry.roll;
      return out;
    }
    metroTrafficGround(elevationAt, proxyKind(actor), actor.width, actor.length, x, z, heading, out);
    entry ??= {};
    entry.elevationAt = elevationAt; entry.width = actor.width; entry.length = actor.length;
    entry.heading = heading; entry.x = x; entry.z = z;
    entry.height = out.height; entry.pitch = out.pitch; entry.roll = out.roll;
    cache.set(actor, entry);
    return out;
  }
  ensureSkinnedPrototypes() {
    for (const [url, source] of this.metroAssets) {
      if (!source?.gltf || (!url.includes("/people/") && !url.includes("market-produce"))) continue;
      this.metroSkinnedPrototypes ??= new Map();
      if (!this.metroSkinnedPrototypes.has(url)) {
        try {
          const proto = url.includes("market-produce")
            ? fit(source.gltf.scene, 2.2, 2.2, 1.8)
            : fit(source.gltf.scene, Infinity, Infinity, 1.78);
          this.metroSkinnedPrototypes.set(url, proto);
        } catch {
          this.metroSkinnedCompiled ??= new Set();
          this.metroSkinnedCompiled.add(url);
        }
      }
    }
  }
  seedPedestrianPool(limit) {
    this.metroPedestrianPool ??= new Map();
    this.metroPedestrianPoolSeeded ??= new Set();
    this.metroPedestrianPoolCount ??= 0;
    let seeded = 0;
    const samplePhases = [0.08, 0.52, 0.88];
    while (seeded < limit && this.metroPedestrianPoolCount < 96) {
      let progressed = false;
      for (const [url, source] of this.metroAssets) {
        if (seeded >= limit || this.metroPedestrianPoolCount >= 96) break;
        if (!source?.gltf || !url.includes("/people/") || this.metroPedestrianPoolSeeded.has(url)) continue;
        let list = this.metroPedestrianPool.get(url);
        if (!list) {
          list = [];
          this.metroPedestrianPool.set(url, list);
        }
        if (list.length >= 3 || this.metroPedestrianPoolCount >= 96) {
          this.metroPedestrianPoolSeeded.add(url);
          continue;
        }
        const name = source.name ?? "casual_man";
        const slotIdx = list.length;
        const dummyActor = {
          id: `pool-${name}-${slotIdx}`,
          type: "pedestrian",
          kind: name,
          speed: 1.2,
          phase: samplePhases[slotIdx % samplePhases.length],
        };
        dummyActor.body = createPedestrianBody(dummyActor);
        try {
          const visual = fit(source.gltf.scene, Infinity, Infinity, dummyActor.body.heightM);
          const rig = createPedestrianRig(visual, source.gltf.animations, dummyActor);
          rig.update(dummyActor, 0);
          list.push({ visual, rig });
          this.metroPedestrianPoolCount++;
          seeded++;
          progressed = true;
          if (list.length >= 3 || this.metroPedestrianPoolCount >= 96) {
            this.metroPedestrianPoolSeeded.add(url);
          }
        } catch {
          this.metroSkinnedCompiled ??= new Set();
          this.metroSkinnedCompiled.add(url);
          this.metroPedestrianPoolSeeded.add(url);
        }
      }
      if (!progressed) break;
    }
  }
  // Settles (loaded or failed) once the HDR environment and the first pedestrian rigs exist, so one
  // shader prewarm can compile the environment-mapped and skinned variants before gameplay.
  trackStartupAssets(environmentLoad) {
    this.assetsReady = false;
    if (!(this.metro && this.grandCity)) {
      this.assetsReady = true;
      this.whenAssetsReady = Promise.resolve();
      return;
    }
    const loads = environmentLoad ? [environmentLoad] : [];
    const urls = new Map();
    for (const actor of this.world.actors ?? []) {
      if (actor.type === "pedestrian") urls.set(actorAsset(actor), actor.kind);
    }
    for (const [url, kind] of urls) loads.push(this.metroAsset(url, kind).promise);
    if (this.metroStalls?.length) loads.push(this.metroAsset("/assets/models/props/market-produce.glb", "market-produce").promise);
    // A discrete GPU prebuilds the street cells around where play starts (the spawn, the city centre and
    // the first water puddle) into VRAM, and stops the moment startup settles.
    const abort = this._startupAbort = new AbortController();
    if (this.highVram) {
      const puddle = this.world.terrain?.waterPuddles?.[0] ?? this.streetSurfaces?.reflectionPlanes?.[0];
      const origins = [this.world.player, { x: 0, z: 0 }, puddle];
      loads.push(this.egyptStreets.prebuildNearbyCells?.({ origins, radiusM: 3000, budgetMs: 3000, chunks: 6, signal: abort.signal }));
    } else if (typeof window !== "undefined") {
      const origins = [
        this.world.player,
        { x: -110, z: -109 },
        { x: 40, z: -109 },
        { x: 0, z: 0 },
        { x: 300, z: -180 },
        { x: 300, z: -60 },
        { x: -260, z: 180 },
        { x: 220, z: 220 },
      ];
      loads.push(this.egyptStreets.prebuildNearbyCells?.({ origins, radiusM: 760, budgetMs: this.lowPower ? 2200 : 4200, chunks: 6, signal: abort.signal }));
    }
    let startupSeeded = false;
    const seedOnce = () => {
      if (startupSeeded || this.disposed) return;
      startupSeeded = true;
      this.ensureSkinnedPrototypes();
      this.seedPedestrianPool(Math.max(3, urls.size * 3));
    };
    const abortTimer = setTimeout(() => abort.abort(), 14000);
    abortTimer.unref?.();
    const settled = Promise.all(loads.map(load => Promise.resolve(load).catch(() => {}))).then(() => {
      clearTimeout(abortTimer);
      seedOnce();
    });
    const timeout = new Promise(resolve => {
      const timer = setTimeout(resolve, 25000);
      timer.unref?.();
    });
    this.whenAssetsReady = Promise.race([settled, timeout]).then(() => {
      clearTimeout(abortTimer);
      abort.abort();
      seedOnce();
      this.assetsReady = true;
    });
  }
  // While driving fast, only the nearest few pedestrians (plus pinned or impacted ones) keep skinned rigs;
  // everyone else in reach uses the single-draw silhouette batch.
  admitFastCrowdRigs(anchors, player, compactCrowd) {
    const cap = MAX_FAST_CROWD_RIGS;
    const keys = this._fastRigKeys ??= new Float64Array(cap);
    const winners = this._fastRigActors ??= new Array(cap).fill(null);
    const admitted = this._fastRigAdmit ??= new Set();
    admitted.clear();
    let count = 0;
    const releaseBase = (((this.metroSkinnedPrototypes?.size ?? 0) > 0 ? 40 : METRO_PERSON_RELEASE_M));
    const releaseM = Math.min(releaseBase, FAST_PERSON_RELEASE_M);
    for (const actor of this.world.actors) {
      if (actor === player || actor.type !== "pedestrian" || actor.hiddenByTimeline) continue;
      const pinned = actor.id === this.focusedPersonId || actor.id === this.selectedPersonId;
      const distance2 = distanceToAnchors2(actor.x, actor.z, anchors);
      const scale = compactCrowd ? (this.world.pursuit?.crazy?.parking ? .66 : .75) : 1;
      const reach = releaseM * scale + .3;
      let key;
      if (pinned) key = -2;
      else if (actor.impact) key = -1;
      else if (distance2 <= reach * reach) key = this.roots.get(actor.id)?.pedestrianRig ? distance2 * .6 : distance2;
      else continue;
      let slot = count < cap ? count++ : (key < keys[cap - 1] ? cap - 1 : -1);
      if (slot < 0) continue;
      keys[slot] = key;
      winners[slot] = actor;
      while (slot > 0 && keys[slot] < keys[slot - 1]) {
        const swapKey = keys[slot - 1], swapActor = winners[slot - 1];
        keys[slot - 1] = keys[slot]; winners[slot - 1] = winners[slot];
        keys[slot] = swapKey; winners[slot] = swapActor;
        slot--;
      }
    }
    for (let i = 0; i < count; i++) {
      admitted.add(winners[i]);
      winners[i] = null;
    }
    return admitted;
  }
  admitLowPowerPoliceRigs(anchors, cap = 7) {
    const keys = this._policeRigKeys ??= new Float64Array(cap);
    const winners = this._policeRigActors ??= new Array(cap).fill(null);
    const admitted = this._policeRigAdmit ??= new Set();
    admitted.clear();
    let count = 0;
    for (const actor of this.world.actors) {
      if (actor.pursuitRole !== "police" || actor.hiddenByTimeline) continue;
      const distance2 = distanceToAnchors2(actor.x, actor.z, anchors);
      if (distance2 > 56 * 56) continue;
      const key = this.roots.has(actor.id) ? distance2 * 0.72 : distance2;
      let slot = count < cap ? count++ : (key < keys[cap - 1] ? cap - 1 : -1);
      if (slot < 0) continue;
      keys[slot] = key;
      winners[slot] = actor;
      while (slot > 0 && keys[slot] < keys[slot - 1]) {
        const swapKey = keys[slot - 1], swapActor = winners[slot - 1];
        keys[slot - 1] = keys[slot]; winners[slot - 1] = winners[slot];
        keys[slot] = swapKey; winners[slot] = swapActor;
        slot--;
      }
    }
    for (let i = 0; i < count; i++) {
      admitted.add(winners[i]);
      winners[i] = null;
    }
    return admitted;
  }
  prepareMetro(cameras, compactCrowd, skipResidency = false) {
    const { world, metroAnchors: anchors, metroLead: lead, metroAlpha: alpha } = this;
    const player = world.player;
    const playerRoot = this.roots.get(player.id)?.root;
    const playerAnchor = playerRoot ? playerRoot.position : player;
    const playerHeading = playerRoot ? playerRoot.rotation.y : (player.heading ?? 0);
    const speedMps = Math.abs(player.speed ?? 0);
    // Fast driving or a pursuit shrinks the detailed-rig crowd radius; slow driving is unchanged.
    this._fastCrowd = Boolean(world.pursuit) || speedMps > (this._fastCrowd ? 7 : 9);
    const fastCrowd = this._fastCrowd;
    anchors.length = 0;
    anchors.push(playerAnchor);
    if (this.metroFocus) anchors.push(this.metroFocus.root.position);
    for (const camera of cameras)
      if (camera) anchors.push(camera.position);
    const primaryCam = cameras?.[0] ?? null;
    if (primaryCam?.isCamera && typeof primaryCam.getWorldDirection === "function") {
      primaryCam.updateMatrixWorld?.();
      primaryCam.getWorldDirection(this._camDirScratch);
      const fh = Math.hypot(this._camDirScratch.x, this._camDirScratch.z);
      if (fh > 1e-4) {
        this._cameraForwardX = this._camDirScratch.x / fh;
        this._cameraForwardZ = this._camDirScratch.z / fh;
        this._hasCameraForward = true;
      }
      const camY = primaryCam.position?.y ?? 0;
      const groundY = playerAnchor.y ?? 0.12;
      const camAboveGround = camY - groundY;
      const overheadActive = this._overheadShadowExtent > 0 ? camAboveGround > 19.0 : camAboveGround > 23.5;
      if (this.sun && overheadActive) {
        const elevT = THREE.MathUtils.clamp((camAboveGround - 20) / 38, 0, 1);
        const halfExt = Math.round(THREE.MathUtils.lerp(66, 185, elevT));
        const dynFar = Math.round(THREE.MathUtils.lerp(340, 470, elevT));
        const pullback = Math.round(THREE.MathUtils.lerp(165, 220, elevT));
        const shadow = this.sun.shadow;
        if (
          Math.abs(shadow.camera.right - halfExt) >= 2 ||
          shadow.camera.near !== 6 ||
          Math.abs(shadow.camera.far - dynFar) >= 8
        ) {
          shadow.camera.left = shadow.camera.bottom = -halfExt;
          shadow.camera.right = shadow.camera.top = halfExt;
          shadow.camera.near = 6;
          shadow.camera.far = dynFar;
          shadow.camera.updateProjectionMatrix();
          this._overheadShadowExtent = halfExt;
          this._sunPullbackM = pullback;
          this._sunAnchorX = NaN;
          this._sunAnchorZ = NaN;
          this._shadowFrustumDirty = true;
        }
        let lookX = primaryCam.position.x;
        let lookZ = primaryCam.position.z;
        if (this._camDirScratch.y < -0.06) {
          const rayT = THREE.MathUtils.clamp((camY - groundY) / -this._camDirScratch.y, 0, 165);
          lookX += this._camDirScratch.x * rayT;
          lookZ += this._camDirScratch.z * rayT;
        } else {
          lookX += this._cameraForwardX * 36;
          lookZ += this._cameraForwardZ * 36;
        }
        this.updateSunShadowAnchor(lookX, lookZ, 0, 0);
      } else {
        if (this.sun && this._overheadShadowExtent > 0) {
          const baseExt = this._visualCandidateApplied ? 48 : 85;
          const baseFar = this._visualCandidateApplied ? 340 : (this.grandCity ? 310 : 290);
          const shadow = this.sun.shadow;
          shadow.camera.left = shadow.camera.bottom = -baseExt;
          shadow.camera.right = shadow.camera.top = baseExt;
          shadow.camera.near = 1;
          shadow.camera.far = baseFar;
          shadow.camera.updateProjectionMatrix();
          this._overheadShadowExtent = 0;
          this._sunPullbackM = 0;
          this._sunAnchorX = NaN;
          this._sunAnchorZ = NaN;
          this._shadowFrustumDirty = true;
        }
        if (fh > 1e-4) {
          this.updateSunShadowAnchor(playerAnchor.x, playerAnchor.z);
        }
      }
    }
    // At the avenue limit this prepares roughly one second of travel, but
    // never lets the approximate lead replace the real camera safety disk.
    const advance = THREE.MathUtils.clamp((player.speed ?? 0) * .85, -28, 28);
    lead.set(playerAnchor.x + Math.sin(playerHeading) * advance, 0, playerAnchor.z + Math.cos(playerHeading) * advance);
    const deferResidency = Boolean(skipResidency && this._residencyPrimedOnce);
    if (!deferResidency) {
      this._residencyPrimedOnce = true;
      this.egyptStreets.updateResidency?.(anchors, lead);
      const egChildren = this.egyptStreets.root.children;
      if (egChildren.length) {
        this.egyptStreets.root.updateMatrix();
        for (let cIdx = 0; cIdx < egChildren.length; cIdx++) {
          const blockGroup = egChildren[cIdx];
          if (!blockGroup || blockGroup.userData?._reliefChecked) continue;
          blockGroup.userData ??= {};
          blockGroup.userData._reliefChecked = true;
          if (this.facadeRelief) {
            blockGroup.traverse(part => {
              const material = part.material;
              if (material?.name !== "egypt-authored-facade-atlas" || this.reliefMaterials.has(material)) return;
              material.bumpMap = material.roughnessMap = this.facadeRelief;
              material.bumpScale = .012;
              if (this.metroMaterialDetail) this.metroMaterialDetail.apply(material, true);
              else material.needsUpdate = true;
              this.reliefMaterials.add(material);
            });
          }
          blockGroup.updateMatrixWorld(true);
          blockGroup.matrixAutoUpdate = false;
          blockGroup.matrixWorldAutoUpdate = false;
        }
      }
    }
    const frame = ++this.metroFrame, pending = this.metroPending;
    const pursuit = world.pursuit?.phase === "running";
    if (deferResidency && this._silhouettesPrimedOnce) {
      for (const [id, record] of this.roots) {
        if (id === player.id) continue;
        const actor = record.actor;
        if (!actor || actor.hiddenByTimeline || !record.root.visible) continue;
        const person = actor.type === "pedestrian";
        const previous = actor.previous && Math.hypot(actor.x - actor.previous.x, actor.z - actor.previous.z) < 12
          ? actor.previous
          : actor;
        const x = THREE.MathUtils.lerp(previous.x, actor.x, alpha);
        const z = THREE.MathUtils.lerp(previous.z, actor.z, alpha);
        const heading = (previous.heading ?? 0) + angleDelta(actor.heading ?? 0, previous.heading ?? 0) * alpha;
        const ground = !person && this.cachedTrafficGround(actor, x, z, heading);
        const y = person
          ? this.metroGroundHeight(x, z)
          : ground.height + (pursuit ? THREE.MathUtils.lerp(previous.y ?? 0, actor.y ?? 0, alpha) : 0);
        record.frame = frame;
        record.root.position.set(x, y, z);
        if (ground) {
          record.root.rotation.order = "YXZ";
          record.root.rotation.set(ground.pitch, heading, ground.roll);
        } else {
          record.root.rotation.y = heading;
        }
        if (!person) animateWheelsIfChanged(record, actor);
      }
      this.pursuitView?.update(world, alpha);
      this.scene.matrixWorldAutoUpdate = false;
      if (this.scene.matrixAutoUpdate) this.scene.updateMatrix();
      const children = this.scene.children;
      const streetsRoot = this.egyptStreets?.root;
      for (let i = 0; i < children.length; i++) {
        const child = children[i];
        if (
          !child ||
          child === streetsRoot ||
          child.userData?._staticWorldFrozen ||
          (child.isInstancedMesh && !child.matrixAutoUpdate) ||
          (!child.visible && !child.matrixWorldNeedsUpdate)
        ) {
          continue;
        }
        child.updateMatrixWorld();
      }
      return;
    }
    this._silhouettesPrimedOnce = true;
    this.metroSilhouettes.begin();
    if (!deferResidency) {
      this.contactShadows?.begin();
      if (this.contactShadows && player) {
        const pElev = player.ground
          ? THREE.MathUtils.lerp((player.previous?.ground ?? player.ground).heightM, player.ground.heightM, alpha)
          : ((this.sampleRoadElevationAt ?? world.terrainElevationAt)?.(playerAnchor.x, playerAnchor.z) ?? 0);
        const pPitch = playerRoot ? playerRoot.rotation.x : 0;
        const pRoll = playerRoot ? playerRoot.rotation.z : 0;
        this.contactShadows.add(
          playerAnchor.x,
          (0.12 + pElev) + 0.020,
          playerAnchor.z,
          player.width ?? 1.94,
          player.length ?? 4.78,
          playerHeading,
          pPitch,
          pRoll,
        );
      }
    }
    this.metroTrafficKinds.clear();
    this.metroPresented = 1; // The always-present original player rig.
    this.metroProxyActors = 0;
    this.metroCulledPedestrians = 0;
    pending.length = 0;
    if (this.grandCity && this.metroPrimedActorsLen !== world.actors.length) {
      for (const actor of world.actors) {
        if (actor !== player && actor.type === "pedestrian") {
          this.metroAsset(actorAsset(actor), actor.kind);
        } else if (actor.pursuitRole === "police") {
          this.pursuitView?.prewarmActorShell?.(actor, this.metroModels);
        }
      }
      if (!this.metroPrimedActorsLen && this.metroStalls?.length) {
        this.metroAsset("/assets/models/props/market-produce.glb", "market-produce");
      }
      this.metroPrimedActorsLen = world.actors.length;
    }
    const rigAdmit = fastCrowd ? this.admitFastCrowdRigs(anchors, player, compactCrowd) : null;
    const policeRigAdmit = this.lowPower && pursuit ? this.admitLowPowerPoliceRigs(anchors, 6) : null;
    for (const actor of world.actors) {
      if (actor === player) continue;
      if (actor.hiddenByTimeline) {
        const hiddenRec = this.roots.get(actor.id);
        if (hiddenRec) hiddenRec.root.visible = false;
        continue;
      }
      const person = actor.type === "pedestrian";
      const previous = actor.previous && Math.hypot(actor.x - actor.previous.x, actor.z - actor.previous.z) < 12
        ? actor.previous
        : actor;
      const x = THREE.MathUtils.lerp(previous.x, actor.x, alpha);
      const z = THREE.MathUtils.lerp(previous.z, actor.z, alpha);
      const pinned = person && (actor.id === this.focusedPersonId || actor.id === this.selectedPersonId);
      let record = this.roots.get(actor.id);
      const distance2 = distanceToAnchors2(x, z, anchors);
      if (person && this.grandCity && !pinned && distance2 > PEDESTRIAN_CULL_LOD_SQ) {
        if (record) record.root.visible = false;
        this.metroCulledPedestrians++;
        this.metroPresented++;
        continue;
      }
      const heading = (previous.heading ?? 0) + angleDelta(actor.heading ?? 0, previous.heading ?? 0) * alpha;
      const ground = !person && this.cachedTrafficGround(actor, x, z, heading);
      const y = person
        ? this.metroGroundHeight(x, z)
        : ground.height + (pursuit ? THREE.MathUtils.lerp(previous.y ?? 0, actor.y ?? 0, alpha) : 0);
      const crowdScale = compactCrowd && actor.pursuitRole !== "police" ? world.pursuit?.crazy?.parking ? .66 : .75 : 1;
      const hasSkinnedPrototypes = (this.metroSkinnedPrototypes?.size ?? 0) > 0;
      let personNearBaseM = hasSkinnedPrototypes ? 34 : METRO_PERSON_NEAR_M;
      let personReleaseBaseM = hasSkinnedPrototypes ? 40 : METRO_PERSON_RELEASE_M;
      if (fastCrowd) {
        personNearBaseM = Math.min(personNearBaseM, FAST_PERSON_NEAR_M);
        personReleaseBaseM = Math.min(personReleaseBaseM, FAST_PERSON_RELEASE_M);
      }
      const chaosWreck = !person && isStreetChaosWreck(world, actor);
      const isPoliceUnit = !person && actor.pursuitRole === "police";
      // Ordinary undamaged ambient traffic gives up its full model sooner while driving fast; police keep detailed 3D out to 95m.
      const ordinaryFastCar = fastCrowd && !person && !chaosWreck && !actor.pursuitRole && !actor.chaosAccident &&
        !actor.chaosManeuver && !String(actor.id ?? "").startsWith("chaos-") &&
        this.metroFocus?.actor !== actor && !getPatrolVisualDamage(actor);
      const policeNearM = this.lowPower ? 28 : 95;
      const policeReleaseM = this.lowPower ? 34 : 104;
      const ambientPursuitNearM = this.lowPower ? 22 : PURSUIT_VEHICLE_NEAR_M;
      const ambientPursuitReleaseM = this.lowPower ? 28 : PURSUIT_VEHICLE_RELEASE_M;
      const vehicleNearM = isPoliceUnit ? policeNearM : ordinaryFastCar ? (world.pursuit ? ambientPursuitNearM : FAST_VEHICLE_NEAR_M) : (this.lowPower ? 38 : METRO_NEAR_M);
      const vehicleReleaseM = isPoliceUnit ? policeReleaseM : ordinaryFastCar ? (world.pursuit ? ambientPursuitReleaseM : FAST_VEHICLE_RELEASE_M) : (this.lowPower ? 45 : METRO_RELEASE_M);
      const nearM = (person ? personNearBaseM : vehicleNearM) * crowdScale;
      const releaseM = (person ? personReleaseBaseM : vehicleReleaseM) * crowdScale;
      const baseReach = (record ? releaseM : nearM) + (person ? .3 : actor.length * .5);
      const reach = chaosWreck ? Math.max(110, baseReach) : baseReach;
      const impactedPerson = person && fastCrowd && Boolean(actor.impact);
      const rigAllowed = (!rigAdmit || !person || rigAdmit.has(actor)) && (!policeRigAdmit || !isPoliceUnit || policeRigAdmit.has(actor));
      if (pinned || impactedPerson || (distance2 <= reach * reach && rigAllowed)) {
        record ??= this.addMetroActor(actor);
        record.frame = frame;
        record.actor = actor;
        record.root.visible = true;
        record.root.position.set(x, y, z);
        if (ground) {
          record.root.rotation.order = "YXZ";
          record.root.rotation.set(ground.pitch, heading, ground.roll);
        } else {
          record.root.rotation.y = heading;
        }
        if (!person) {
          if (!deferResidency) {
            this.contactShadows?.add(
              x,
              (ground ? ground.height : y) + 0.020,
              z,
              actor.width ?? 1.88,
              actor.length ?? 4.45,
              heading,
              ground?.pitch ?? 0,
              ground?.roll ?? 0,
            );
          }
          animateWheelsIfChanged(record, actor);
          const yawDelta = angleDelta(actor.heading ?? 0, previous.heading ?? 0);
          const latG = THREE.MathUtils.clamp((actor.speed ?? 0) * yawDelta * 60, -9, 9);
          const accelG = THREE.MathUtils.clamp(((actor.speed ?? 0) - (previous.speed ?? actor.speed ?? 0)) * 60, -10, 10);
          const maxRoll = actor.kind === "truck" ? 0.032 : actor.pursuitRole === "police" ? 0.065 : 0.052;
          const targetRoll = THREE.MathUtils.clamp((latG / 9) * maxRoll, -maxRoll, maxRoll);
          const targetPitch = THREE.MathUtils.clamp((-accelG / 10) * 0.048, -0.048, 0.048);
          const suspBlend = record.suspTick === undefined ? 0.35 : record.suspTick === world.tick ? 0.14 : 0.26;
          record.suspTick = world.tick;
          record.rollRad = THREE.MathUtils.lerp(record.rollRad ?? 0, targetRoll, suspBlend);
          record.pitchRad = THREE.MathUtils.lerp(record.pitchRad ?? 0, targetPitch, suspBlend);
          if (Math.abs(record.rollRad) < 1e-5) record.rollRad = 0;
          if (Math.abs(record.pitchRad) < 1e-5) record.pitchRad = 0;
          if (record.visual) {
            const impactRx = getActorImpactReaction(actor);
            record.visual.rotation.z = record.rollRad + impactRx.rollRad;
            record.visual.rotation.x = record.pitchRad + impactRx.pitchRad;
            record.visual.position.y = impactRx.heaveM;
            if (actor.pursuitRole !== "police") {
              const recordedDmg = getPatrolVisualDamage(actor);
              const trafficDmg = chaosWreck
                ? streetChaosAccidentDamage(world, actor, recordedDmg)
                : recordedDmg;
              if (trafficDmg) {
                const fQ = Math.round((trafficDmg.front ?? 0) * 1000);
                const rQ = Math.round((trafficDmg.rear ?? 0) * 1000);
                const lQ = Math.round((trafficDmg.left ?? 0) * 1000);
                const rtQ = Math.round((trafficDmg.right ?? 0) * 1000);
                const wQ = trafficDmg.wrecked ? 1 : 0;
                const dmgKey = `${fQ}|${rQ}|${lQ}|${rtQ}|${wQ}`;
                if (record.lastTrafficDmgKey !== dmgKey || record.lastTrafficDmgVisual !== record.visual) {
                  applyTrafficCrashDamage(record.visual, trafficDmg);
                  record.lastTrafficDmgKey = dmgKey;
                  record.lastTrafficDmgVisual = record.visual;
                }
              } else if (record.lastTrafficDmgKey) {
                applyTrafficCrashDamage(record.visual, { front: 0, rear: 0, left: 0, right: 0, wrecked: false });
                record.lastTrafficDmgKey = record.lastTrafficDmgVisual = null;
              }
              if (chaosWreck) this.updateStreetChaosHazards(record, actor, x, y, z, heading, distance2);
              else this.hideStreetChaosHazards(record);
            }
          }
        } else if (!record.pedestrianRig) {
          const source = this.metroAsset(actorAsset(actor), actor.kind);
          if (source.gltf && !source.failed)
            pending.push({ record, source, priority: pinned ? -1 : distance2 });
        } else if (
          !deferResidency &&
          (pinned || distance2 <= PEDESTRIAN_ANIM_LOD_SQ) &&
          (record.poseTick !== world.tick || record.poseAlpha !== alpha)
        ) {
          const lod = this.pedestrianLodOptions ??= { distanceToCameraM: 0 };
          lod.distanceToCameraM = pinned || actor.impact ? 0 : Math.sqrt(distance2);
          record.pedestrianRig.update(actor, alpha, lod);
          record.poseTick = world.tick;
          record.poseAlpha = alpha;
        }
        if (person && (pinned || distance2 <= PEDESTRIAN_ANIM_LOD_SQ) && (actor.impact || record.root.userData.pedestrianImpactPose))
          applyPedestrianImpact(record.root, actor, world.tick, alpha);
      } else {
        this.metroSilhouettes.put(actor, x, y, z, heading, ground?.pitch, ground?.roll);
        if (!person && !deferResidency && distance2 <= 95 * 95) {
          this.contactShadows?.add(
            x,
            (ground ? ground.height : y) + 0.020,
            z,
            actor.width ?? 1.88,
            actor.length ?? 4.45,
            heading,
            ground?.pitch ?? 0,
            ground?.roll ?? 0,
          );
        }
        this.metroProxyActors++;
      }
      if (!person && actor.pursuitRole !== "police") this.metroTrafficKinds.add(proxyKind(actor));
      this.metroPresented++;
    }
    pending.sort((a, b) => a.priority - b.priority);
    let unpooledClones = 0;
    for (let pIdx = 0; pIdx < pending.length; pIdx++) {
      const item = pending[pIdx];
      const key = actorAsset(item.record.actor);
      const hasPooled = this.grandCity && (this.metroPedestrianPool?.get(key)?.length ?? 0) > 0;
      if (hasPooled) {
        this.finishMetroPerson(item, alpha);
      } else if (unpooledClones < 4) {
        this.finishMetroPerson(item, alpha);
        unpooledClones++;
      }
    }
    const hadUnpooledWork = unpooledClones > 0;
    pending.length = 0;
    if (this.grandCity) this.ensureSkinnedPrototypes();
    if (this.grandCity && !hadUnpooledWork && !deferResidency) this.seedPedestrianPool(3);
    for (const [id, record] of this.roots)
      if (id !== player.id && record.frame !== frame) this.removeMetroActor(id, record);
    if (!deferResidency) {
      this.prepareMetroProps(anchors);
      this.cityProps?.update(anchors);
    }
    this.metroSilhouettes.end(this.grandCity ? cameras[0] : null);
    if (!deferResidency) this.contactShadows?.end();
    this.pursuitView?.update(world, alpha);
    if (!deferResidency) this.stepCrashEffects(alpha, cameras?.[0] ?? null);
    this.scene.matrixWorldAutoUpdate = false;
    if (this.scene.matrixAutoUpdate) this.scene.updateMatrix();
    if (!this._staticSceneFrozenOnce) {
      this.scene.updateMatrixWorld();
      for (const roadMesh of this.surfaces.road) {
        roadMesh.matrixAutoUpdate = roadMesh.matrixWorldAutoUpdate = false;
        roadMesh.userData._staticWorldFrozen = true;
      }
      for (const paveMesh of this.surfaces.pavement) {
        paveMesh.matrixAutoUpdate = paveMesh.matrixWorldAutoUpdate = false;
        paveMesh.userData._staticWorldFrozen = true;
      }
      if (this._roadMarkingsMesh) {
        this._roadMarkingsMesh.matrixAutoUpdate = this._roadMarkingsMesh.matrixWorldAutoUpdate = false;
        this._roadMarkingsMesh.userData._staticWorldFrozen = true;
      }
      this._staticSceneFrozenOnce = true;
    } else {
      const children = this.scene.children;
      const streetsRoot = this.egyptStreets?.root;
      for (let i = 0; i < children.length; i++) {
        const child = children[i];
        if (
          !child ||
          child === streetsRoot ||
          child.userData?._staticWorldFrozen ||
          (child.isInstancedMesh && !child.matrixAutoUpdate) ||
          (!child.visible && !child.matrixWorldNeedsUpdate)
        ) {
          continue;
        }
        child.updateMatrixWorld();
      }
    }
  }
  stepCrashEffects(alpha = 1, camera = null) {
    if (!this.crashEffects && !this.streetSurfaces) return;
    const a = Number.isFinite(alpha) ? THREE.MathUtils.clamp(alpha, 0, 1) : 1;
    const simTime = ((this.world.tick ?? 0) + a) / 60;
    let dt = this._lastCrashSimTime === null ? 1 / 60 : simTime - this._lastCrashSimTime;
    this._lastCrashSimTime = simTime;
    if (!Number.isFinite(dt) || dt < 0) dt = 1 / 60;
    else if (dt > 0.05) dt = 0.05;
    this.crashEffects?.update(this.world, dt, camera);
    this.streetSurfaces?.update(this.world, dt, camera);
  }
  crashDiagnostics() {
    return this.crashEffects?.diagnostics?.() ?? null;
  }
  streetSurfaceDiagnostics() {
    return this.streetSurfaces?.diagnostics?.() ?? null;
  }
  pursuitDiagnostics() {
    return this.pursuitView?.diagnostics?.() ?? null;
  }
  applyVisualCandidate(candidateId = DEFAULT_DRIVE_CANDIDATE_ID) {
    // Scenario lighting passes a derived candidate object; profile ids still resolve through the catalogue.
    const cand = candidateId && typeof candidateId === "object" && candidateId.id
      ? candidateId
      : getDriveCandidate(candidateId);
    this.activeCandidateId = cand.id;
    this._activeCandidateObj = cand;
    this._visualCandidateApplied = true;
    applyDriveCandidateToShaderUniforms(cand);
    const nightWeight = Number.isFinite(cand.nightWeight) ? cand.nightWeight : 0;
    const isLowKey = nightWeight > 0.25;

    if (Array.isArray(cand.sunOffset) && cand.sunOffset.length >= 3) {
      const [sx, sy, sz] = cand.sunOffset;
      this.sunOffset = new THREE.Vector3(sx, sy, sz);
      this.sunRight = new THREE.Vector3(-sz, 0, sx).normalize();
      this.sunUp = new THREE.Vector3()
        .crossVectors(this.sunOffset.clone().normalize(), this.sunRight)
        .normalize();
    }
    if (this.sun) {
      this.sun.color.setHex(cand.sunColor);
      this.sun.intensity = cand.exactLighting && Number.isFinite(cand.sunIntensity)
        ? cand.sunIntensity
        : isLowKey
          ? Math.max(0.28, cand.sunIntensity ?? 0.42)
          : Math.max(3.0, cand.sunIntensity ?? 3.15);
      const targetShadowSize = this.lowPower ? 1024 : 4096;
      if (
        this.sun.shadow.mapSize.x !== targetShadowSize ||
        this.sun.shadow.mapSize.y !== targetShadowSize
      ) {
        this.sun.shadow.map?.dispose?.();
        this.sun.shadow.map = null;
        this.sun.shadow.mapSize.set(targetShadowSize, targetShadowSize);
      }
      if (!this._overheadShadowExtent) {
        if (
          this.sun.shadow.camera.left !== -48 ||
          this.sun.shadow.camera.right !== 48 ||
          this.sun.shadow.camera.far !== 340
        ) {
          this.sun.shadow.camera.left = this.sun.shadow.camera.bottom = -48;
          this.sun.shadow.camera.right = this.sun.shadow.camera.top = 48;
          this.sun.shadow.camera.near = 1;
          this.sun.shadow.camera.far = 340;
          this.sun.shadow.camera.updateProjectionMatrix();
        }
      }
      this.sun.shadow.radius = 1.65;
      this.sun.shadow.bias = -0.0002;
      this.sun.shadow.normalBias = 0.018;
      this._sunAnchorX = NaN;
      this._sunAnchorZ = NaN;
      this._shadowFrustumDirty = true;
      const px = this.roots.get("player")?.root?.position?.x ?? this.world?.player?.x ?? 0;
      const pz = this.roots.get("player")?.root?.position?.z ?? this.world?.player?.z ?? 0;
      this.updateSunShadowAnchor(px, pz);
    }
    if (this.hemiLight) {
      this.hemiLight.color.setHex(cand.hemiSkyColor);
      this.hemiLight.groundColor.setHex(cand.hemiGroundColor);
      if (Number.isFinite(cand.hemiIntensity)) {
        this.hemiLight.intensity = cand.hemiIntensity;
      }
    }
    if (this.rimLight) {
      this.rimLight.color.setHex(cand.rimColor);
      if (Number.isFinite(cand.rimIntensity)) {
        this.rimLight.intensity = isLowKey ? cand.rimIntensity : Math.max(1.2, cand.rimIntensity);
      }
    }
    if (this.streetFillLight) {
      this.streetFillLight.color.setHex(cand.corridorFillColor);
      if (Number.isFinite(cand.corridorFillIntensity)) {
        this.streetFillLight.intensity = isLowKey ? cand.corridorFillIntensity : Math.max(0.9, cand.corridorFillIntensity);
      }
    }
    if (this.playerStreetLight) {
      this.playerStreetLight.intensity = isLowKey ? 3.8 : 0.48;
    }
    if (this.playerSculptLight) {
      this.playerSculptLight.intensity = isLowKey ? 1.85 : 0.28;
    }
    if (this.scene?.background?.isColor) {
      this.scene.background.setHex(cand.fogColor);
    }
    if (this.scene?.fog) {
      this.scene.fog.color.setHex(cand.fogColor);
      if (this.scene.fog.isFog) {
        if (Number.isFinite(cand.fogNear)) this.scene.fog.near = cand.fogNear;
        if (Number.isFinite(cand.fogFar)) this.scene.fog.far = cand.fogFar;
      }
    }
    if (this.skyDome?.userData?.applyCandidate) {
      const skySunVec = Array.isArray(cand.skySunOffset) && cand.skySunOffset.length >= 3
        ? new THREE.Vector3(cand.skySunOffset[0], cand.skySunOffset[1], cand.skySunOffset[2])
        : this.sunOffset;
      this.skyDome.userData.applyCandidate(cand, skySunVec);
      const sunDisc = this.skyDome.getObjectByName?.("cairo-anime-sun-disc");
      if (sunDisc) sunDisc.visible = !cand.isNight;
    }
    this.contactShadows?.setOpacity(cand.contactShadowOpacity ?? 0.72);
    const lampHex = cand.lampKelvin && cand.lampKelvin <= 2050
      ? 0xff9234
      : cand.lampKelvin && cand.lampKelvin >= 2750
        ? 0xffd29e
        : 0xffad52;
    this.streetSurfaces?.setLampGlowOpacity?.(
      isLowKey ? 0.44 * nightWeight : 0.0,
      isLowKey ? 0.64 * nightWeight : 0.05,
      lampHex,
    );
    this.egyptStreets?.setNightGlowIntensity?.(isLowKey ? 0.76 * nightWeight : 0.0);
    return cand;
  }

  /**
   * Temporarily switches scene lighting, fog, and presentation FX into calibrated
   * daylight observation mode strictly during YOLOX-Tiny CV `visionCamera` passes,
   * restoring exact 2 AM Rainy Neo-Noir state immediately afterward.
   */
  setSensorObservationMode(clean) {
    if (this.disposed) return;
    setCelSensorCleanMode(Boolean(clean));
    if (clean) {
      if (!this._sensorSavedLighting) {
        this._sensorSavedLighting = {
          sunColor: this.sun?.color?.getHex?.() ?? 0xffffff,
          sunIntensity: this.sun?.intensity ?? 3.15,
          hemiSky: this.hemiLight?.color?.getHex?.() ?? 0x94bad8,
          hemiGround: this.hemiLight?.groundColor?.getHex?.() ?? 0x706355,
          hemiIntensity: this.hemiLight?.intensity ?? 0.72,
          bgHex: this.scene?.background?.getHex?.() ?? 0x9db8d0,
          fogHex: this.scene?.fog?.color?.getHex?.() ?? 0xdad4c7,
          fogNear: this.scene?.fog?.near ?? 120,
          fogFar: this.scene?.fog?.far ?? 560,
          skyDomeVis: this.skyDome ? this.skyDome.visible : true,
        };
      }
      if (this.sun) {
        this.sun.color.setHex(0xfff0d4);
        this.sun.intensity = 3.15;
      }
      if (this.hemiLight) {
        this.hemiLight.color.setHex(0x94bad8);
        this.hemiLight.groundColor.setHex(0x706355);
        this.hemiLight.intensity = 0.78;
      }
      if (this.scene?.background?.isColor) this.scene.background.setHex(0x9db8d0);
      if (this.scene?.fog) {
        this.scene.fog.color.setHex(0xdad4c7);
        if (this.scene.fog.isFog) {
          this.scene.fog.near = 135;
          this.scene.fog.far = 560;
        }
      }
      if (this.skyDome) this.skyDome.visible = false;
      this.rainAtmosphere?.setSensorCleanMode?.(true);
      this.skylineLandmarks?.update?.(0, 0, true);
      this.streetStorytelling?.update?.(null, 0, 0, true);
      this.egyptStreets?.setNightGlowIntensity?.(0);
    } else if (this._sensorSavedLighting) {
      const s = this._sensorSavedLighting;
      this._sensorSavedLighting = null;
      if (this.sun) {
        this.sun.color.setHex(s.sunColor);
        this.sun.intensity = s.sunIntensity;
      }
      if (this.hemiLight) {
        this.hemiLight.color.setHex(s.hemiSky);
        this.hemiLight.groundColor.setHex(s.hemiGround);
        this.hemiLight.intensity = s.hemiIntensity;
      }
      if (this.scene?.background?.isColor) this.scene.background.setHex(s.bgHex);
      if (this.scene?.fog) {
        this.scene.fog.color.setHex(s.fogHex);
        if (this.scene.fog.isFog) {
          this.scene.fog.near = s.fogNear;
          this.scene.fog.far = s.fogFar;
        }
      }
      if (this.skyDome) this.skyDome.visible = s.skyDomeVis;
      const cand = this._activeCandidateObj ?? getDriveCandidate(this.activeCandidateId);
      const nw = Number.isFinite(cand?.nightWeight) ? cand.nightWeight : 0;
      this.rainAtmosphere?.setSensorCleanMode?.(false);
      this.skylineLandmarks?.update?.(CEL_GLOBAL_UNIFORMS.uCelTime.value, nw, false);
      this.streetStorytelling?.update?.(null, CEL_GLOBAL_UNIFORMS.uCelTime.value, nw, false);
      this.egyptStreets?.setNightGlowIntensity?.(nw > 0.25 ? 0.90 * nw : 0);
    }
  }

  updateNoirEnvironment({
    camera,
    cameraMode = "chase",
    timeS = 0,
    rainOverride = null,
    wetnessOverride = null,
  } = {}) {
    if (this.disposed) return;
    updateNoirCameraUniform(camera);
    const cand = this._activeCandidateObj ?? getDriveCandidate(this.activeCandidateId);
    const nightWeight = Number.isFinite(cand?.nightWeight) ? cand.nightWeight : 0;
    const rainRate = Number.isFinite(rainOverride)
      ? THREE.MathUtils.clamp(rainOverride, 0, 1)
      : (cand?.rainRate ?? 0);
    const wetness = Number.isFinite(wetnessOverride)
      ? THREE.MathUtils.clamp(wetnessOverride, 0, 1)
      : (cand?.wetness ?? 0);
    setNoirWeatherUniforms({ wetness, rainRate });

    // Hide additive nighttime headlamp/taillamp road pools in sunlit Daylight Mode
    // so sunny asphalt never shows glowing red or amber night smears!
    const hideDayPools = nightWeight <= 0.12;
    this._daylightPoolsHidden = hideDayPools;
    const roadPools = this.playerRig?.root?.getObjectByName?.("suv-road-light-pools") ?? null;
    if (roadPools) {
      if (hideDayPools) {
        roadPools.userData._hiddenForDaylight = true;
        roadPools.visible = false;
      } else if (roadPools.userData._hiddenForDaylight) {
        roadPools.userData._hiddenForDaylight = false;
        roadPools.visible = true;
      }
    }

    if (!this.metro || !this.grandCity) return;

    const lampHex = cand?.lampKelvin && cand.lampKelvin <= 2050
      ? 0xff9234
      : cand?.lampKelvin && cand.lampKelvin >= 2750
        ? 0xffd29e
        : 0xffad52;

    // Populate zero-GC 6-slot practical light bank around active camera & player
    // [0: Player Headlight Beam, 1: Player Rear/Brake, 2..3: Nearest Sodium Streetlamps, 4..5: Storefront/Pharmacy/Police]
    const slots = this._practicalLightsScratch;
    for (let i = 0; i < 6; i++) slots[i].range = 0;

    const player = this.world?.player;
    const elevAt = this.sampleRoadElevationAt ?? this.world?.terrainElevationAt ?? (() => 0);
    const camX = camera?.position?.x ?? player?.x ?? 0;
    const camZ = camera?.position?.z ?? player?.z ?? 0;
    let cursor = 0;

    if (player && Number.isFinite(player.x) && Number.isFinite(player.z)) {
      const py = 0.12 + elevAt(player.x, player.z) + (player.y ?? 0);
      const h = player.heading ?? 0;
      const s = Math.sin(h), c = Math.cos(h);
      const rx = c, rz = -s;
      const headInt = nightWeight > 0.2 ? 39.0 * Math.max(0.45, nightWeight) : 2.2;
      for (const side of [-0.68, 0.68]) {
        const slH = slots[cursor++];
        slH.x = player.x + s * 2.22 + rx * side;
        slH.y = py + 0.72;
        slH.z = player.z + c * 2.22 + rz * side;
        slH.range = 42;
        slH.colorHex = 0xffe2a4;
        slH.intensity = headInt;
        slH.dx = s;
        slH.dy = -0.14;
        slH.dz = c;
        slH.cosCone = 0.68;
      }

      // Twin outer tail/brake lamp bounce aligned strictly to left & right lamp stacks (±0.76m, zero center hotspot!)
      const braking = (player.brake ?? player.vehicle?.controls?.brake ?? 0) > 0.08;
      if (nightWeight > 0.15 && cursor + 1 < 6) {
        const tailInt = (braking ? 7.2 : 2.15) * nightWeight;
        for (const side of [-0.76, 0.76]) {
          const slB = slots[cursor++];
          slB.x = player.x - s * 2.18 + rx * side;
          slB.y = py + 0.68;
          slB.z = player.z - c * 2.18 + rz * side;
          slB.range = braking ? 8.2 : 5.4;
          slB.colorHex = 0xe23226;
          slB.intensity = tailInt;
          slB.dx = -s;
          slB.dy = -0.34;
          slB.dz = -c;
          slB.cosCone = 0.52;
        }
      }
    }

    const lamps = this.streetSurfaces?.lampPlacements;
    if (Array.isArray(lamps) && lamps.length > 0 && nightWeight > 0.15) {
      let b0 = -1, b1 = -1;
      let d0 = 75 * 75, d1 = d0;
      for (let i = 0; i < lamps.length; i++) {
        const lp = lamps[i];
        const dSq = (lp.x - camX) ** 2 + (lp.z - camZ) ** 2;
        if (dSq < d0) {
          d1 = d0; b1 = b0; d0 = dSq; b0 = i;
        } else if (dSq < d1) {
          d1 = dSq; b1 = i;
        }
      }
      const lampInt = (cand?.lampIntensity ?? 29.0) * 1.25 * nightWeight;
      for (const idx of [b0, b1]) {
        if (idx < 0 || cursor >= 6) continue;
        const lp = lamps[idx];
        const sl = slots[cursor++];
        sl.x = lp.x;
        sl.y = (lp.y ?? 0.07) + 5.75;
        sl.z = lp.z;
        sl.range = 31;
        sl.colorHex = lampHex;
        sl.intensity = lampInt;
        sl.dx = 0; sl.dy = -1; sl.dz = 0; sl.cosCone = 0.22;
      }
    }

    const anchors = this.streetStorytelling?.practicalAnchors;
    if (Array.isArray(anchors) && anchors.length > 0 && nightWeight > 0.15) {
      let a0 = -1, a1 = -1;
      let ad0 = 62 * 62, ad1 = ad0;
      for (let i = 0; i < anchors.length; i++) {
        const an = anchors[i];
        const dSq = (an.x - camX) ** 2 + (an.z - camZ) ** 2;
        if (dSq < ad0) {
          ad1 = ad0; a1 = a0; ad0 = dSq; a0 = i;
        } else if (dSq < ad1) {
          ad1 = dSq; a1 = i;
        }
      }
      for (const idx of [a0, a1]) {
        if (idx < 0 || cursor >= 6) continue;
        const an = anchors[idx];
        const sl = slots[cursor++];
        sl.x = an.x + (an.nx ?? 0) * 0.85;
        sl.y = an.y ?? 2.4;
        sl.z = an.z + (an.nz ?? 0) * 0.85;
        sl.range = 19.0;
        sl.colorHex = an.colorHex ?? 0xffb15a;
        sl.intensity = (an.intensity ?? 1.0) * 13.0 * nightWeight;
        sl.dx = an.nx ?? 0; sl.dy = -0.35; sl.dz = an.nz ?? 0; sl.cosCone = -2.0;
      }
    }

    updateNoirPracticalLights(slots);

    if (rainRate < 0.01 && wetness < 0.02) {
      if (!this._noirDryIdle) {
        this._noirDryIdle = true;
        this.rainAtmosphere?.update?.({
          camera,
          timeS,
          rainRate: 0,
          wetness: 0,
          nightWeight,
          cameraMode: cameraMode === "cockpit" ? "driver" : cameraMode,
          player,
          lamps,
          practicalAnchors: anchors,
          lampColorHex: lampHex,
          elevationAt: elevAt,
        });
      }
    } else {
      this._noirDryIdle = false;
      this.rainAtmosphere?.update?.({
        camera,
        timeS,
        rainRate,
        wetness,
        nightWeight,
        cameraMode: cameraMode === "cockpit" ? "driver" : cameraMode,
        player,
        lamps,
        practicalAnchors: anchors,
        lampColorHex: lampHex,
        elevationAt: elevAt,
      });
    }
    const daySteady = nightWeight <= 0.12 && this._lastNoirNightWeight === nightWeight;
    this._lastNoirNightWeight = nightWeight;
    if (!daySteady || (((this._noirDayFrame = (this._noirDayFrame ?? 0) + 1) & 3) === 0)) {
      this.skylineLandmarks?.update?.(timeS, nightWeight, false);
      this.streetStorytelling?.update?.(camera?.position ?? null, timeS, nightWeight, false);
    }
  }
  atmosphereDiagnostics() {
    const roadMat = this.surfaces.road[0]?.material ?? null;
    const paveMesh = this.surfaces.pavement.find(m => m.name !== "road-retaining-walls") ?? this.surfaces.pavement[0];
    const paveMat = paveMesh?.material ?? null;
    const sunOff = this.sunOffset ?? SUN_OFFSET;
    const sunElevDeg = Math.atan2(sunOff.y, Math.hypot(sunOff.x, sunOff.z)) * (180 / Math.PI);
    return {
      styleId: DRIVE_STYLE_ID,
      activeCandidateId: this.activeCandidateId ?? null,
      grandCity: Boolean(this.grandCity),
      skyBackgroundHex: this.scene.background?.getHex?.() ?? null,
      fogColorHex: this.scene.fog?.color?.getHex?.() ?? null,
      hemiIntensity: this.hemiLight?.intensity ?? null,
      sunIntensity: this.sun?.intensity ?? null,
      rimIntensity: this.rimLight?.intensity ?? null,
      streetFillIntensity: this.streetFillLight?.intensity ?? null,
      playerStreetKeyIntensity: this.playerStreetLight?.intensity ?? null,
      sunElevationDeg: Number(sunElevDeg.toFixed(2)),
      hasSkyDome: Boolean(this.skyDome),
      daylightPoolsHidden: Boolean(this._daylightPoolsHidden),
      contactShadowCount: this.contactShadows?.mesh?.count ?? 0,
      hasCinematicRoadPbr: Boolean(this.cinematicRoadTextures && roadMat?.map && roadMat?.bumpMap && roadMat?.roughnessMap),
      hasCinematicSidewalkPbr: Boolean(this.cinematicRoadTextures && paveMat?.map && paveMat?.bumpMap && paveMat?.roughnessMap),
      roadColorHex: roadMat?.color?.getHex?.() ?? null,
      pavementColorHex: paveMat?.color?.getHex?.() ?? null,
      skylineLandmarks: this.skylineLandmarks?.diagnostics ?? null,
      streetStorytelling: this.streetStorytelling?.diagnostics ?? null,
      rainAtmosphere: this.rainAtmosphere?.diagnostics?.() ?? null,
    };
  }
  finishMetroPerson({ record, source }, alpha) {
    const { actor } = record;
    const height = actor.body?.heightM ?? 1.78;
    const key = actorAsset(actor);
    const pooledList = this.grandCity ? this.metroPedestrianPool?.get(key) : null;
    if (pooledList?.length) {
      const pooled = pooledList.pop();
      this.metroPedestrianPoolCount = Math.max(0, (this.metroPedestrianPoolCount ?? 1) - 1);
      pooled.visual.removeFromParent();
      pooled.visual.rotation.set(0, 0, 0);
      pooled.visual.visible = true;
      const base = pooled.visual.userData?.fitBase;
      if (base && base.sizeY > 0) {
        const scale = height / base.sizeY;
        pooled.visual.scale.set(scale, scale, scale);
        pooled.visual.position.set(-base.centerX * scale, -base.minY * scale, -base.centerZ * scale);
        pooled.visual.updateMatrixWorld(true);
      }
      record.root.add(pooled.visual);
      pooled.rig.update(actor, alpha);
      record.pedestrianRig = pooled.rig;
      record.visual = pooled.visual;
      record.poseTick = this.world.tick;
      record.poseAlpha = alpha;
      record.fallback?.removeFromParent();
      if (actor.impact || record.root.userData.pedestrianImpactPose)
        applyPedestrianImpact(record.root, actor, this.world.tick, alpha);
      return;
    }
    let visual, rig;
    try {
      visual = fit(source.gltf.scene, Infinity, Infinity, actor.body?.heightM ?? 1.78);
      record.root.add(visual);
      rig = createPedestrianRig(visual, source.gltf.animations, actor);
      rig.update(actor, alpha);
      record.pedestrianRig = rig;
      record.visual = visual;
      record.poseTick = this.world.tick;
      record.poseAlpha = alpha;
      record.fallback?.removeFromParent();
      if (actor.impact || record.root.userData.pedestrianImpactPose)
        applyPedestrianImpact(record.root, actor, this.world.tick, alpha);
    } catch {
      rig?.dispose();
      visual?.removeFromParent();
      disposeSkeletons(visual);
      source.failed = true;
      this.status.failed.push(actor.kind);
    }
  }
  prepareMetroProps(anchors) {
    if (this.metroParkedWorldStatics !== this.world.statics ||
        this.metroParkedStaticsLen !== this.world.statics.length) {
      this.metroParkedWorldStatics = this.world.statics;
      this.metroParkedStaticsLen = this.world.statics.length;
      const byId = new Map();
      for (const s of this.world.statics) {
        if (s.kind === "parked-vehicle") byId.set(s.id, s);
      }
      for (const prop of this.metroParked) {
        prop.origSite = byId.get(prop.site.id) ?? null;
        prop.wasJolted = false;
      }
    }
    for (const prop of this.metroParked) {
      const { site, origSite } = prop;
      const poseMoved = Boolean(
        origSite &&
          (site.x !== origSite.x ||
            site.z !== origSite.z ||
            site.heading !== origSite.heading),
      );
      if (poseMoved) {
        site.x = origSite.x;
        site.z = origSite.z;
        site.heading = origSite.heading;
      }
      const slotWidth = site.slotWidth ?? site.width;
      const slotLength = site.slotLength ?? site.length;
      const fastParked = this._fastCrowd && !prop.dmgApplied && !prop.wasJolted &&
        !(origSite && getPatrolVisualDamage(origSite));
      const fastReleaseM = this.world.pursuit ? PURSUIT_VEHICLE_RELEASE_M : FAST_VEHICLE_RELEASE_M;
      const fastNearM = this.world.pursuit ? PURSUIT_VEHICLE_NEAR_M : FAST_VEHICLE_NEAR_M;
      const reach = (prop.root
        ? (fastParked ? fastReleaseM : METRO_RELEASE_M)
        : (fastParked ? fastNearM : METRO_NEAR_M)) + slotLength / 2;
      const h = site.heading ?? 0;
      if (poseMoved || prop.baseY === undefined) {
        const { height, pitch, roll } = metroTrafficGround(this.world.terrainElevationAt,
          proxyKind(site), slotWidth, slotLength, site.x, site.z, h, this.metroTrafficGround);
        prop.baseY = height;
        prop.basePitch = pitch;
        prop.baseRoll = roll;
      }
      const { baseY, basePitch, baseRoll } = prop;
      const dist2 = origSite ? distanceToAnchors2(site.x, site.z, anchors) : Infinity;
      if (origSite && dist2 <= 95 * 95) {
        this.contactShadows?.add(
          site.x,
          baseY + 0.020,
          site.z,
          slotWidth ?? 1.85,
          slotLength ?? 4.4,
          h,
          basePitch ?? 0,
          baseRoll ?? 0,
        );
      }
      if (origSite && dist2 <= reach * reach) {
        const newlyAcquired = !prop.root;
        if (newlyAcquired) {
          const { visual: root, entry } = this.metroModels.acquire(site);
          if (site.longParkedTuk) {
            for (const part of root.children) part.position.z += 0.56;
            this.tuktukCargoGeometry ??= createParkedTukTukCargoGeometry();
            this.tuktukCargoMaterial ??= applyCelMaterial(
              new THREE.MeshStandardMaterial({
                vertexColors: true,
                flatShading: true,
                roughness: 0.92,
                metalness: 0,
              }),
              { rimStrength: 0.22, creaseInk: 0.45, shadowDepth: 0.56 },
            );
            const cargoMesh = new THREE.Mesh(this.tuktukCargoGeometry, this.tuktukCargoMaterial);
            cargoMesh.name = "parked-tuktuk-cargo-rack";
            cargoMesh.castShadow = true;
            cargoMesh.receiveShadow = true;
            root.add(cargoMesh);
          }
          prop.root = root;
          prop.entry = entry;
          root.position.set(site.x, baseY, site.z);
          root.rotation.order = "YXZ";
          root.rotation.set(basePitch, h, baseRoll);
          this.scene.add(root);
          root.matrixAutoUpdate = root.matrixWorldAutoUpdate = false;
        }
        const parkedRx = origSite ? getActorImpactReaction(origSite) : null;
        const parkedDmg = origSite ? getPatrolVisualDamage(origSite) : null;
        if (newlyAcquired || poseMoved || parkedRx?.active || prop.wasJolted || (parkedDmg && !prop.dmgApplied)) {
          const rxRoll = parkedRx?.rollRad ?? 0;
          const rxPitch = parkedRx?.pitchRad ?? 0;
          const rxHeave = parkedRx?.heaveM ?? 0;
          prop.root.position.set(site.x, baseY + rxHeave, site.z);
          prop.root.rotation.order = "YXZ";
          prop.root.rotation.set(basePitch + rxPitch, h, baseRoll + rxRoll);
          if (parkedDmg) {
            applyTrafficCrashDamage(prop.root, parkedDmg);
            prop.dmgApplied = true;
          }
          prop.root.updateMatrix();
          prop.root.updateMatrixWorld(true);
          prop.wasJolted = Boolean(parkedRx?.active);
        }
      } else {
        if (prop.root) {
          applyTrafficCrashDamage(prop.root, { front: 0, rear: 0, left: 0, right: 0, wrecked: false });
          prop.root.visible = false;
          prop.root.removeFromParent();
          this.metroModels.release(prop.entry);
          prop.root = prop.entry = null;
          prop.dmgApplied = false;
          prop.wasJolted = false;
        }
        if (origSite) {
          this.metroSilhouettes.put(site, site.x, baseY, site.z, h, basePitch, baseRoll);
        }
      }
    }
    for (const prop of this.metroStalls) {
      const { site, group, fallback } = prop;
      const reach = (prop.visual ? METRO_RELEASE_M : METRO_NEAR_M) + site.length / 2;
      if (distanceToAnchors2(site.x, site.z, anchors) <= reach * reach) {
        const { gltf } = this.metroAsset("/assets/models/props/market-produce.glb", "market-produce");
        if (!prop.visual && gltf) {
          prop.visual = fit(gltf.scene, site.width, site.length, site.height);
          group.add(prop.visual);
          prop.visual.updateMatrixWorld(true);
          fallback.visible = false;
        }
      } else if (prop.visual) {
        prop.visual.removeFromParent();
        disposeSkeletons(prop.visual);
        prop.visual = null;
        fallback.visible = true;
      }
    }
  }
  actorDiagnostics() {
    const totalActors = this.world.actors.length;
    const availableActors = this.disposed ? 0 : this.metro ? this.metroPresented : this.roots.size;
    const trafficModels = this.metro ? [...this.metroTrafficKinds].sort() : [];
    const detailedTrafficModels = new Set();
    let detailedActors = 0, pendingPeople = 0;
    for (const { actor, visual, wheels, pedestrianRig } of this.roots.values()) {
      if (visual) detailedActors++;
      if (actor.type === "pedestrian" && !pedestrianRig) pendingPeople++;
      if (wheels.length && actor !== this.world.player && actor.pursuitRole !== "police")
        detailedTrafficModels.add(actor.kind);
    }
    let unwarmedPeopleAssets = 0;
    let loadingPeopleAssets = 0;
    if (this.grandCity && this.metroAssets) {
      for (const [url, src] of this.metroAssets) {
        if ((url.includes("/people/") || url.includes("market-produce")) && !src?.failed) {
          if (!src?.gltf) loadingPeopleAssets++;
          if (!src?.gltf || !this.metroSkinnedCompiled?.has(url)) unwarmedPeopleAssets++;
        }
      }
    }
    return {
      ready: Boolean(this.playerRig?.diagnostics.ready) && availableActors === totalActors,
      totalActors, availableActors, detailedActors, pendingPeople, unwarmedPeopleAssets, loadingPeopleAssets,
      proxyActors: this.metro && !this.disposed ? this.metroProxyActors + (this.metroCulledPedestrians ?? 0) + pendingPeople : 0,
      culledPedestrians: this.metro && !this.disposed ? (this.metroCulledPedestrians ?? 0) : (this.nonMetroCulledPedestrians ?? 0),
      sharedTrafficTemplates: this.metroModels?.entries.size ?? 0,
      trafficModels: this.metro ? trafficModels : [...detailedTrafficModels].sort(),
      detailedTrafficModels: [...detailedTrafficModels].sort(),
      focusedPersonReady: Boolean(this.focusedPersonId && this.roots.get(this.focusedPersonId)?.pedestrianRig),
    };
  }
  pedestrianGroundHeight(position) {
    if (this.world.environment === "vision") return 0.12;
    if (pointOnAnyRoad(position, this.world.roads, 0)) return 0.115;
    return pointOnAnyRoad(position, this.world.roads, -2.5) ? 0.07 : -0.05;
  }
  syncPedestrians(alpha = 1, activeCamera = null) {
    const world = this.world;
    const t = Number.isFinite(alpha) ? THREE.MathUtils.clamp(alpha, 0, 1) : 1;
    const refX = Number.isFinite(activeCamera?.position?.x) ? activeCamera.position.x : (world.player?.x ?? 0);
    const refZ = Number.isFinite(activeCamera?.position?.z) ? activeCamera.position.z : (world.player?.z ?? 0);
    const playerX = world.player?.x ?? refX;
    const playerZ = world.player?.z ?? refZ;
    let culled = 0;
    for (const actor of world.actors) {
      if (actor.type !== "pedestrian") continue;
      if (!this.roots.has(actor.id)) this.addActor(actor);
      const record = this.roots.get(actor.id);
      const prev = actor.previous && Math.hypot(actor.x - actor.previous.x, actor.z - actor.previous.z) < 12
        ? actor.previous
        : actor;
      const px = THREE.MathUtils.lerp(prev.x, actor.x, t);
      const pz = THREE.MathUtils.lerp(prev.z, actor.z, t);
      const pinned = actor.id === this.focusedPersonId || actor.id === this.selectedPersonId;
      const camDx = px - refX, camDz = pz - refZ;
      const plyDx = px - playerX, plyDz = pz - playerZ;
      const distSq = Math.min(camDx * camDx + camDz * camDz, plyDx * plyDx + plyDz * plyDz);
      if (!pinned && distSq > PEDESTRIAN_CULL_LOD_SQ) {
        record.root.visible = false;
        culled++;
        continue;
      }
      record.root.visible = true;
      const p = interpolate(prev, actor, t);
      record.root.position.set(p.x, this.pedestrianGroundHeight(p), p.z);
      record.root.rotation.y = p.heading;
      const detailedMesh = pinned || distSq < 42 * 42;
      if (record.visual) {
        record.visual.visible = detailedMesh;
        record.fallback.visible = !detailedMesh;
      }
      const animActive = pinned || distSq <= PEDESTRIAN_ANIM_LOD_SQ;
      if (record.pedestrianRig && animActive) {
        const lod = this.pedestrianLodOptions ??= { distanceToCameraM: 0 };
        lod.distanceToCameraM = pinned || actor.impact ? 0 : Math.sqrt(distSq);
        record.pedestrianRig.update(actor, t, lod);
      }
      if (animActive && (actor.impact || record.root.userData.pedestrianImpactPose)) {
        applyPedestrianImpact(record.root, actor, world.tick, t);
      }
    }
    this.nonMetroCulledPedestrians = culled;
    return culled;
  }
  sync(alpha) {
    const world = this.world;
    if (this.metro) {
      const player = this.syncMetroPlayer(alpha);
      this.syncRoute(player.position.x, player.position.z, player.rotation.y);
      this.syncTrajectories(player.position.x, player.position.z, player.rotation.y);
      this.aimSun(player);
      return player;
    }
    for (const barrier of world.statics.filter((a) => !this.pursuitView && a.kind === "barrier")) {
      if (this.barriers.has(barrier.id)) continue;
      const root = new THREE.Group();
      root.position.set(barrier.x, 0.12, barrier.z);
      root.rotation.y = barrier.heading;
      box(root, barrier.width, 0.2, barrier.length, 0xb87b3f, 0, 0.55);
      for (const side of [-1, 1])
        box(root, 0.15, 0.8, 0.55, 0x8c8e7e, side * 0.9, 0);
      this.barriers.set(barrier.id, root);
      this.scene.add(root);
    }
    for (const [id, root] of this.barriers)
      if (!world.statics.some((a) => a.id === id)) {
        this.scene.remove(root);
        root.traverse((m) => {
          if (m.isMesh) {
            m.geometry.dispose();
            m.material.dispose();
          }
        });
        this.barriers.delete(id);
      }
    const t = Number.isFinite(alpha) ? THREE.MathUtils.clamp(alpha, 0, 1) : 1;
    this.syncPedestrians(t);
    this.contactShadows?.begin();
    for (const actor of world.actors) {
      if (actor.type === "pedestrian") continue;
      if (!this.roots.has(actor.id)) this.addActor(actor);
      const record = this.roots.get(actor.id);
      const prev = actor.previous && Math.hypot(actor.x - actor.previous.x, actor.z - actor.previous.z) < 12
        ? actor.previous
        : actor;
      const p = interpolate(prev, actor, t);
      record.root.position.set(p.x, 0.12, p.z);
      record.root.rotation.y = p.heading;
      const dx = p.x - world.player.x;
      const dz = p.z - world.player.z;
      const distSq = dx * dx + dz * dz;
      const detailed = actor === world.player || distSq < 68 * 68;
      record.root.visible = actor === world.player || distSq < PEDESTRIAN_CULL_LOD_SQ;
      if (record.root.visible) {
        const vElev = (this.sampleRoadElevationAt ?? world.terrainElevationAt)?.(p.x, p.z) ?? 0;
        this.contactShadows?.add(p.x, (0.12 + vElev) + 0.020, p.z, actor.width ?? 1.88, actor.length ?? 4.45, p.heading, 0, 0);
      }
      if (record.visual) {
        record.visual.visible = detailed;
        record.fallback.visible = !detailed;
      }
      record.vehicleRig?.update(actor, world.sensors, t);
      if (detailed) animateWheels(record, actor);
    }
    this.contactShadows?.end();
    const player = this.roots.get("player").root;
    this.syncRoute(player.position.x, player.position.z, player.rotation.y);
    this.syncTrajectories(player.position.x, player.position.z, player.rotation.y);
    const phase = (world.tick / 60) % 24;
    for (const signal of this.signals) {
      const green = signal.vertical ? phase < 10 : phase >= 12 && phase < 22;
      const yellow = signal.vertical ? phase >= 10 && phase < 12 : phase >= 22;
      signal.lights.forEach((lamp, i) =>
        lamp.material.color.setHex(
          i === 0 && !green && !yellow
            ? 0xe16353
            : i === 1 && yellow
              ? 0xf3c46b
              : i === 2 && green
                ? 0x70c697
                : 0x242b25,
        ),
      );
    }
    this.aimSun(player);
    this.updatePlayerLighting(player.position.x, player.position.y, player.position.z, player.rotation.y);
    this.pursuitView?.update(world, t);
    this.stepCrashEffects(t);
    return player;
  }
  setPursuitRoutePreview(points = null) {
    this._pursuitRoutePreview = Array.isArray(points) && points.length >= 2 ? points : null;
  }
  clearRouteGeometry() {
    if (this.route.geometry?.attributes?.position) {
      this.route.geometry.dispose();
      this.route.geometry = new THREE.BufferGeometry();
    }
    this._routeSourceRef = null;
    this._trailingBehindM = 0;
  }
  routeDiagnostics() {
    return {
      isRibbonMesh: Boolean(this.route?.isMesh),
      vertexCount: this.route?.geometry?.attributes?.position?.count ?? 0,
      trailingBehindM: this._trailingBehindM ?? 0,
      egoArcActive: Boolean(this._egoArcActive),
      hazardCount: this._hazardCount ?? 0,
    };
  }
  syncRoute(pxInput, pzInput, headingInput) {
    const world = this.world;
    if (world.streetChaos?.active && world.streetChaos.driverMode === "manual") {
      this.clearRouteGeometry();
      this.route.visible = false;
      return;
    }
    const player = world.player;
    const px = Number.isFinite(pxInput) ? pxInput : (player?.x ?? 0);
    const pz = Number.isFinite(pzInput) ? pzInput : (player?.z ?? 0);
    const pHeading = Number.isFinite(headingInput) ? headingInput : (player?.heading ?? 0);

    const hasPlayerPath = Array.isArray(player?.path) && player.path.length >= 2;
    const pursuitPreview = !hasPlayerPath
      ? (this._pursuitRoutePreview ??
          (world.pursuit?.phase === "running" && world.pursuit?.frozenDriver?.status === "active"
            ? world.pursuit.frozenDriver.lastDecision?.planner?.routePreview ?? null
            : null))
      : null;
    const activePath = hasPlayerPath
      ? player.path
      : (Array.isArray(pursuitPreview) && pursuitPreview.length >= 2 ? pursuitPreview : null);
    if (!activePath) {
      this.clearRouteGeometry();
      this.route.visible = false;
      return;
    }

    const cursor = hasPlayerPath
      ? Math.max(0, Math.min(activePath.length - 1, player.cursor ?? 0))
      : 0;
    const unchanged =
      activePath === this._routeSourceRef &&
      world.routeRevision === this.routeRevision &&
      cursor === this._routeCursor &&
      Math.hypot(px - this._routePlayerX, pz - this._routePlayerZ) < 0.18 &&
      Math.abs(angleDelta(pHeading, this._routePlayerHeading)) < 0.03 &&
      Boolean(this.route.geometry?.attributes?.position?.count);
    if (unchanged) return;

    const fx = Math.sin(pHeading), fz = Math.cos(pHeading);
    const findBestSegment = (lo, hi) => {
      let bestIdx = lo;
      let bestDist2 = Infinity;
      for (let i = lo; i <= hi; i++) {
        const a = activePath[i], b = activePath[i + 1];
        if (!a || !b) continue;
        const abx = b.x - a.x, abz = b.z - a.z;
        const len2 = abx * abx + abz * abz;
        const t = len2 > 1e-6 ? THREE.MathUtils.clamp(((px - a.x) * abx + (pz - a.z) * abz) / len2, 0, 1) : 0;
        const dx = a.x + abx * t - px, dz = a.z + abz * t - pz;
        const d2 = dx * dx + dz * dz;
        if (d2 < bestDist2) {
          bestDist2 = d2;
          bestIdx = i;
        }
      }
      return { bestIdx, bestDist2 };
    };

    const winLo = hasPlayerPath ? Math.max(0, cursor - 2) : 0;
    const winHi = hasPlayerPath ? Math.min(activePath.length - 2, cursor + 36) : activePath.length - 2;
    let { bestIdx, bestDist2 } = findBestSegment(winLo, Math.max(winLo, winHi));
    if (hasPlayerPath && bestDist2 > 18 * 18 && activePath.length >= 2) {
      ({ bestIdx } = findBestSegment(0, activePath.length - 2));
    }

    const leadTrimM = 3.4;
    const segA = activePath[bestIdx];
    const segB = activePath[Math.min(activePath.length - 1, bestIdx + 1)];
    let projX = px + fx * leadTrimM;
    let projZ = pz + fz * leadTrimM;
    if (segA && segB) {
      const abx = segB.x - segA.x, abz = segB.z - segA.z;
      const len2 = abx * abx + abz * abz;
      const tProj = len2 > 1e-6 ? THREE.MathUtils.clamp(((px - segA.x) * abx + (pz - segA.z) * abz) / len2, 0, 1) : 0;
      projX = segA.x + abx * tProj;
      projZ = segA.z + abz * tProj;
    }

    const trimmed = [];
    let prevPt = { x: projX, z: projZ };
    let started = false;
    for (let i = Math.min(activePath.length - 1, bestIdx + 1); i < activePath.length; i++) {
      const pt = activePath[i];
      if (!pt || !Number.isFinite(pt.x) || !Number.isFinite(pt.z)) continue;
      if (!started) {
        const dx = pt.x - px, dz = pt.z - pz;
        const dist = Math.hypot(dx, dz);
        const along = dx * fx + dz * fz;
        if (dist < leadTrimM || (along < leadTrimM && dist < 16)) {
          prevPt = pt;
          continue;
        }
        const segDx = pt.x - prevPt.x, segDz = pt.z - prevPt.z;
        const segLen = Math.hypot(segDx, segDz);
        const prevDist = Math.hypot(prevPt.x - px, prevPt.z - pz);
        if (segLen > 1e-3 && prevDist < leadTrimM) {
          const frac = THREE.MathUtils.clamp((leadTrimM - prevDist) / Math.max(dist - prevDist, 0.25), 0, 1);
          const anchorX = prevPt.x + segDx * frac;
          const anchorZ = prevPt.z + segDz * frac;
          const anchorAlong = (anchorX - px) * fx + (anchorZ - pz) * fz;
          trimmed.push(
            anchorAlong >= leadTrimM * 0.85
              ? { x: anchorX, z: anchorZ }
              : { x: px + fx * leadTrimM, z: pz + fz * leadTrimM },
          );
        } else {
          trimmed.push({ x: px + fx * leadTrimM, z: pz + fz * leadTrimM });
        }
        started = true;
      }
      trimmed.push(pt);
    }

    let routePoints = trimmed;
    const rawRoads = world.drivingRoads ?? world.roads ?? [];
    if (trimmed.length >= 2 && rawRoads.length > 0) {
      let avenues = this._cachedDualAmberAvenues;
      if (!avenues || this._cachedDualAmberRoadsRef !== rawRoads) {
        this._cachedDualAmberRoadsRef = rawRoads;
        avenues = this._cachedDualAmberAvenues = rawRoads
          .filter((r) => r && r.zone === "avenue" && !r.parkingBay && !r.supportApron && r.marking !== "none")
          .map((r) => ({ road: r, halfW: (r.width ?? 12) * 0.5, frame: roadFrame(r) }));
      }
      if (avenues.length > 0) {
        routePoints = new Array(trimmed.length);
        for (let i = 0; i < trimmed.length; i++) {
          const cur = trimmed[i];
          const prev = trimmed[Math.max(0, i - 1)];
          const next = trimmed[Math.min(trimmed.length - 1, i + 1)];
          const tdx = next.x - prev.x;
          const tdz = next.z - prev.z;
          const tLen = Math.hypot(tdx, tdz);
          if (tLen < 1e-4) {
            routePoints[i] = cur;
            continue;
          }
          const ux = tdx / tLen;
          const uz = tdz / tLen;
          let shiftX = 0;
          let shiftZ = 0;
          for (let aIdx = 0; aIdx < avenues.length; aIdx++) {
            const { halfW, frame } = avenues[aIdx];
            const dx = cur.x - frame.x1;
            const dz = cur.z - frame.z1;
            const along = dx * frame.ux + dz * frame.uz;
            if (along < -2.0 || along > frame.length + 2.0) continue;
            const align = ux * frame.ux + uz * frame.uz;
            if (Math.abs(align) < 0.78) continue;
            const latMag = Math.abs(-dx * frame.uz + dz * frame.ux);
            if (latMag > halfW + 0.5) continue;
            const dirSign = align >= 0 ? 1 : -1;
            const avx = frame.ux * dirSign;
            const avz = frame.uz * dirSign;
            // Active right-hand travel lane normal (-avz, avx) matches district-navigation link.normal
            const arx = -avz;
            const arz = avx;
            const currentRightM = dx * arx + dz * arz;
            const targetMinRightM = Math.min(1.6, Math.max(0.8, halfW - 1.25));
            if (currentRightM < targetMinRightM) {
              const alignBlend = THREE.MathUtils.smoothstep(Math.abs(align), 0.78, 0.94);
              const delta = (targetMinRightM - currentRightM) * alignBlend;
              shiftX = arx * delta;
              shiftZ = arz * delta;
            }
            break;
          }
          routePoints[i] = (shiftX !== 0 || shiftZ !== 0)
            ? { x: cur.x + shiftX, z: cur.z + shiftZ }
            : cur;
        }
      }
    }

    const elevAt = this.sampleRoadElevationAt ?? world.terrainElevationAt ?? null;
    const nextGeom = buildGroundRibbonGeometry(routePoints, {
      width: 0.42,
      stepM: 1.4,
      maxLengthM: 140,
      clearanceM: 0.165,
      elevationAt: elevAt,
      fadeLeadM: 2.2,
    });
    if (!nextGeom) {
      if (this.route.geometry?.attributes?.position) {
        this.route.geometry.dispose();
        this.route.geometry = new THREE.BufferGeometry();
      }
      this.route.visible = false;
      this._routeSourceRef = null;
      this._trailingBehindM = 0;
      return;
    }
    this.route.geometry?.dispose();
    this.route.geometry = nextGeom;
    this.route.visible = true;
    this.routeRevision = world.routeRevision;
    this._routeSourceRef = activePath;
    this._routeCursor = cursor;
    this._routePlayerX = px;
    this._routePlayerZ = pz;
    this._routePlayerHeading = pHeading;

    const pos = nextGeom.attributes.position;
    let maxBehind = 0;
    const tailVerts = Math.min(pos.count, 12);
    for (let i = 0; i < tailVerts; i++) {
      const behind = -((pos.getX(i) - px) * fx + (pos.getZ(i) - pz) * fz);
      if (behind > maxBehind) maxBehind = behind;
    }
    this._trailingBehindM = Number(maxBehind.toFixed(3));
  }
  syncTrajectories(pxInput, pzInput, headingInput) {
    if (!this.trajectoryOverlays) return;
    const world = this.world;
    const player = world.player;
    if (!player) return;
    const px = Number.isFinite(pxInput) ? pxInput : (player.x ?? 0);
    const pz = Number.isFinite(pzInput) ? pzInput : (player.z ?? 0);
    const pHeading = Number.isFinite(headingInput) ? headingInput : (player.heading ?? 0);
    const fx = Math.sin(pHeading), fz = Math.cos(pHeading);
    const elevAt = this.sampleRoadElevationAt ?? world.terrainElevationAt ?? null;

    const isManualOrPursuit =
      world.mode === "manual" ||
      world.pursuit?.phase === "running" ||
      (world.streetChaos?.active && world.streetChaos.driverMode === "manual");
    const rawPreview = queryDriverTrajectoryPreview(player);
    const freshDriverPreview = Boolean(
      rawPreview &&
        !isManualOrPursuit &&
        (!Number.isFinite(rawPreview.tick) || (world.tick >= rawPreview.tick && world.tick - rawPreview.tick <= 20)),
    );

    const signedSpeed = Number.isFinite(player.signedSpeed)
      ? player.signedSpeed
      : ((player.vehicle?.controls?.gear === "R" && (player.speed ?? 0) > 0.05)
          ? -(player.speed ?? 0)
          : (player.speed ?? 0));
    const isReversing = signedSpeed < -0.25;

    let egoPoints = null;
    if (!isReversing && freshDriverPreview && Array.isArray(rawPreview.egoArc) && rawPreview.egoArc.length >= 2) {
      const bumperDist = (player.length ?? 4.2) * 0.5 + 0.12;
      const frontStart = { x: px + fx * bumperDist, z: pz + fz * bumperDist };
      const parsed = [];
      for (let i = 0; i < rawPreview.egoArc.length; i++) {
        const pt = readPointXZ(rawPreview.egoArc[i]);
        if (!pt) continue;
        const along = (pt.x - px) * fx + (pt.z - pz) * fz;
        if (along >= bumperDist * 0.85) parsed.push(pt);
      }
      if (parsed.length >= 1) {
        const dFirst = Math.hypot(parsed[0].x - frontStart.x, parsed[0].z - frontStart.z);
        egoPoints = dFirst > 0.2 ? [frontStart, ...parsed] : parsed;
      }
    }
    const hasActiveRoutePath = Array.isArray(player.path) && player.path.length >= 2;
    if ((!egoPoints || egoPoints.length < 2) && Math.abs(signedSpeed) > 0.25 && (!isManualOrPursuit || hasActiveRoutePath || isReversing)) {
      const speed = signedSpeed;
      const dirSign = speed < 0 ? -1 : 1;
      const bumperOffset = dirSign * ((player.length ?? 4.2) * 0.5 + 0.12);
      const baseSpec = player.spec && typeof player.spec === "object" ? player.spec : {};
      const probe = {
        type: "vehicle",
        x: px,
        z: pz,
        heading: pHeading,
        speed,
        steer: player.steer ?? 0,
        maxSpeed: Math.max(player.maxSpeed ?? 28, Math.abs(speed) + 1),
        width: player.width ?? 1.85,
        length: player.length ?? 4.2,
        ...(player.vehicleModel ? { vehicleModel: player.vehicleModel } : {}),
        spec: {
          ...baseSpec,
          cityIntegrity: undefined,
          realisticDynamics: false,
          ...(speed < 0
            ? { reverseSpeed: Math.max(baseSpec.reverseSpeed ?? 4.0, Math.abs(speed) + 1) }
            : {}),
        },
      };
      const cmd = { steer: probe.steer, targetSpeed: speed };
      egoPoints = [{
        x: probe.x + Math.sin(probe.heading) * bumperOffset,
        z: probe.z + Math.cos(probe.heading) * bumperOffset,
      }];
      for (let step = 0; step < 12; step++) {
        integrateVehicle(probe, cmd, 0.14, probe);
        egoPoints.push({
          x: probe.x + Math.sin(probe.heading) * bumperOffset,
          z: probe.z + Math.cos(probe.heading) * bumperOffset,
        });
      }
    }

    const egoGeom = egoPoints && egoPoints.length >= 2
      ? buildGroundRibbonGeometry(egoPoints, {
          width: 0.34,
          stepM: 1.2,
          maxLengthM: 64,
          clearanceM: 0.168,
          elevationAt: elevAt,
        })
      : null;
    if (egoGeom) {
      this._egoArcMesh.geometry?.dispose();
      this._egoArcMesh.geometry = egoGeom;
      this._egoArcMesh.visible = true;
      this._egoArcActive = true;
    } else {
      if (this._egoArcMesh.geometry?.attributes?.position) {
        this._egoArcMesh.geometry.dispose();
        this._egoArcMesh.geometry = new THREE.BufferGeometry();
      }
      this._egoArcMesh.visible = false;
      this._egoArcActive = false;
    }

    let candidateHazards = freshDriverPreview && Array.isArray(rawPreview?.hazards) ? rawPreview.hazards : [];
    if (candidateHazards.length === 0 && world.streetChaos?.active) {
      candidateHazards = collectStreetChaosHazards(world, px, pz);
    }
    const filteredHazards = this._filteredHazards ??= [];
    filteredHazards.length = 0;
    for (let hIdx = 0; hIdx < candidateHazards.length && filteredHazards.length < this._hazardMeshes.length; hIdx++) {
      const item = candidateHazards[hIdx];
      const srcPts = Array.isArray(item)
        ? item
        : (item?.points ?? item?.path ?? item?.arc ?? item?.trajectory ?? null);
      if (Array.isArray(srcPts) && srcPts.length >= 2 && polylineArcLengthM(srcPts) >= 2.5) {
        filteredHazards.push(srcPts);
      }
    }
    let activeHazards = 0;
    for (let i = 0; i < this._hazardMeshes.length; i++) {
      const mesh = this._hazardMeshes[i];
      const srcPts = filteredHazards[i] ?? null;
      const hazardGeom = srcPts
        ? buildGroundRibbonGeometry(srcPts, {
            width: 0.36,
            stepM: 1.2,
            maxLengthM: 64,
            clearanceM: 0.172,
            elevationAt: elevAt,
          })
        : null;
      if (hazardGeom) {
        mesh.geometry?.dispose();
        mesh.geometry = hazardGeom;
        mesh.visible = true;
        activeHazards++;
      } else if (mesh.geometry?.attributes?.position) {
        mesh.geometry.dispose();
        mesh.geometry = new THREE.BufferGeometry();
        mesh.visible = false;
      } else {
        mesh.visible = false;
      }
    }
    this._hazardCount = activeHazards;
  }
  aimSun(player) {
    this.updateSunShadowAnchor(player.position.x, player.position.z);
  }
  prepareFrame({ cameras = [], compactCrowd = false, skipResidency = false } = {}) {
    if (this.metro) {
      this.prepareMetro(cameras, compactCrowd, skipResidency);
      if (this.contactShadows?.mesh && this.contactShadows.mesh.count > 0 && CEL_GLOBAL_UNIFORMS.uCelSensorClean.value < 0.5) {
        this.contactShadows.mesh.visible = true;
      }
      return;
    }
    if (this.world.environment === "egypt") this.scene.matrixWorldAutoUpdate = false;
    this.scene.updateMatrixWorld();
    this.trafficBatches?.update();
    if (this.contactShadows?.mesh && this.contactShadows.mesh.count > 0 && CEL_GLOBAL_UNIFORMS.uCelSensorClean.value < 0.5) {
      this.contactShadows.mesh.visible = true;
      this.contactShadows.mesh.updateMatrixWorld(true);
    }
  }
  dispose() {
    if (this.disposed) return;
    this.disposed = true;
    this._startupAbort?.abort();
    this.trafficBatches?.dispose();
    this.districtProps?.dispose();
    this.pursuitView?.dispose();
    this.crashEffects?.dispose();
    this.celAnimation?.dispose();
    this.streetSurfaces?.dispose();
    this.cityProps?.dispose();
    this.contactShadows?.dispose();
    this.contactShadows = null;
    this.cinematicRoadTextures?.dispose();
    if (this.skyDome) {
      this.scene.remove(this.skyDome);
      this.skyDome.traverse((child) => {
        if (child.isMesh) {
          child.geometry?.dispose?.();
          child.material?.dispose?.();
        }
      });
      this.skyDome = null;
    }
    this.drillPatrolModels?.dispose();
    if (this.skylineLandmarks) {
      this.scene.remove(this.skylineLandmarks.root);
      this.skylineLandmarks.dispose();
      this.skylineLandmarks = null;
    }
    if (this.streetStorytelling) {
      this.scene.remove(this.streetStorytelling.root);
      this.streetStorytelling.dispose();
      this.streetStorytelling = null;
    }
    if (this.rainAtmosphere) {
      this.rainAtmosphere.dispose();
      this.rainAtmosphere = null;
    }
    this.scene.remove(this.egyptStreets.root);
    this.egyptStreets.dispose();
    this.facadeRelief?.dispose();
    this.metroMaterialDetail?.dispose();
    if (this.metro) {
      this.sun.shadow.dispose();
      for (const [id, record] of this.roots)
        if (id !== this.world.player.id) this.removeMetroActor(id, record);
      for (const prop of this.metroStalls) disposeSkeletons(prop.visual);
      if (this.metroPedestrianPool) {
        for (const list of this.metroPedestrianPool.values()) {
          for (const item of list) {
            item.rig?.dispose();
            disposeSkeletons(item.visual);
          }
        }
        this.metroPedestrianPool.clear();
        this.metroPedestrianPoolCount = 0;
      }
      if (this.metroSkinnedPrototypes) {
        for (const proto of this.metroSkinnedPrototypes.values()) disposeSkeletons(proto);
        this.metroSkinnedPrototypes.clear();
      }
      this.chaosHazardGeometry?.dispose();
      this.chaosHazardHaloGeometry?.dispose();
      this.chaosHazardMaterial?.dispose();
      this.chaosSmokeGeometry?.dispose();
      this.chaosSmokeMaterial?.dispose();
      this.tuktukCargoGeometry?.dispose();
      this.tuktukCargoMaterial?.dispose();
      if (this.ownsStreetChaosFxLayer) this.crashEffects?.layer?.removeFromParent().clear();
      this.metroModels.dispose();
      this.metroSilhouettes.dispose();
      this.metroAssets.clear();
      this.metroParked.length = this.metroStalls.length = this.metroPending.length = this.metroAnchors.length = 0;
      this.metroTrafficKinds.clear();
      this.metroFocus = null;
    }
    for (const record of this.roots.values()) {
      record.pedestrianRig?.dispose();
      if (record.vehicleRig) {
        record.root.remove(record.vehicleRig.root);
        record.vehicleRig.dispose();
      }
    }
    const skeletons = new Set();
    const textures = new Set();
    this.scene.traverse((part) => {
      if (part.isSkinnedMesh) skeletons.add(part.skeleton);
      if (part.userData.ownedMaterial) part.material.dispose();
      if (!part.userData.owned) return;
      part.geometry?.dispose();
      for (const mat of Array.isArray(part.material)
        ? part.material
        : [part.material]) {
        for (const texture of [mat?.map, mat?.normalMap, mat?.bumpMap, mat?.roughnessMap])
          if (texture && !textures.has(texture)) {
            textures.add(texture);
            texture.dispose();
          }
        mat?.dispose();
      }
    });
    for (const skeleton of skeletons) skeleton.dispose();
    this.scene.clear();
    this.roots.clear();
  }
}
