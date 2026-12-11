import * as THREE from "three";
import { CEL_GLOBAL_UNIFORMS } from "./cel-shader.js";

const GROUND_LIFT_M = 0.17;
const MAX_VERTS = 4096;
const noPick = () => {};

function createSensorCleanRibbonLayer(group, name, colorHex, opacity, renderOrder) {
  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute(
    "position",
    new THREE.BufferAttribute(new Float32Array(MAX_VERTS * 3), 3).setUsage(THREE.DynamicDrawUsage),
  );
  const material = new THREE.MeshBasicMaterial({
    color: colorHex,
    opacity,
    transparent: true,
    depthWrite: false,
    side: THREE.DoubleSide,
    toneMapped: true,
    polygonOffset: true,
    polygonOffsetFactor: -4,
    polygonOffsetUnits: -4,
  });
  material.customProgramCacheKey = () => `emergency-traj-${name}-v1`;
  material.onBeforeCompile = (shader) => {
    shader.uniforms.uCelSensorClean = CEL_GLOBAL_UNIFORMS.uCelSensorClean;
    shader.fragmentShader = shader.fragmentShader
      .replace("#include <common>", "#include <common>\nuniform float uCelSensorClean;")
      .replace("void main() {", "void main() {\n  if (uCelSensorClean > 0.5) discard;");
  };
  const mesh = new THREE.Mesh(geometry, material);
  mesh.name = name;
  mesh.frustumCulled = false;
  mesh.renderOrder = renderOrder;
  mesh.raycast = noPick;
  group.add(mesh);
  return mesh;
}

function pushQuad(out, a, b, c, d) {
  if (out.length + 6 > MAX_VERTS) return;
  out.push(a, b, c, b, d, c);
}

function pushBandSegment(out, a, b, widthM) {
  const dx = b.x - a.x;
  const dz = b.z - a.z;
  const len = Math.hypot(dx, dz);
  if (len < 0.03 || out.length + 6 > MAX_VERTS) return;
  const nx = (-dz / len) * (widthM * 0.5);
  const nz = (dx / len) * (widthM * 0.5);
  pushQuad(
    out,
    { x: a.x + nx, z: a.z + nz },
    { x: a.x - nx, z: a.z - nz },
    { x: b.x + nx, z: b.z + nz },
    { x: b.x - nx, z: b.z - nz },
  );
}

function pushDashedPath(out, points, widthM, dashRatio = 0.58) {
  if (!Array.isArray(points) || points.length < 2) return;
  for (let i = 1; i < points.length; i++) {
    const a = points[i - 1];
    const b = points[i];
    const end = {
      x: a.x + (b.x - a.x) * dashRatio,
      z: a.z + (b.z - a.z) * dashRatio,
    };
    pushBandSegment(out, a, end, widthM);
  }
}

function pushSolidPath(out, points, widthM) {
  if (!Array.isArray(points) || points.length < 2) return;
  for (let i = 1; i < points.length; i++) {
    pushBandSegment(out, points[i - 1], points[i], widthM);
  }
}

function pushEllipseRing(out, cx, cz, rx, rz, ringWidthM = 0.11, segments = 12) {
  const safeRx = Math.max(0.35, Math.min(8.0, rx));
  const safeRz = Math.max(0.35, Math.min(8.0, rz));
  for (let i = 0; i < segments; i++) {
    if (i % 2 === 1) continue; // dashed uncertainty ring
    const a0 = (i / segments) * Math.PI * 2;
    const a1 = ((i + 0.78) / segments) * Math.PI * 2;
    pushBandSegment(
      out,
      { x: cx + Math.cos(a0) * safeRx, z: cz + Math.sin(a0) * safeRz },
      { x: cx + Math.cos(a1) * safeRx, z: cz + Math.sin(a1) * safeRz },
      ringWidthM,
    );
  }
}

function uploadVertices(mesh, vertices, elevationAt, extraLift = 0) {
  const attr = mesh.geometry.attributes.position;
  const count = Math.min(vertices.length, MAX_VERTS);
  for (let i = 0; i < count; i++) {
    const p = vertices[i];
    const groundY = typeof elevationAt === "function" ? (elevationAt(p.x, p.z) ?? 0) : 0;
    attr.setXYZ(i, p.x, groundY + GROUND_LIFT_M + extraLift, p.z);
  }
  mesh.geometry.setDrawRange(0, count);
  attr.needsUpdate = true;
}

/**
 * Renders live runtime Emergency Decision Intelligence overlays in Three.js:
 * - Solid ivory/gold ribbon: Actual executed vehicle trajectory
 * - Dashed emerald ribbon: Selected multi-step predicted recovery trajectory
 * - Dashed crimson/amber ribbons: Rejected / competing candidate strategies
 * - Dashed cyan paths + violet rings: Predicted surrounding traffic trajectories & uncertainty ellipses
 * Automatically discarded during clean visionCamera sensor passes via uCelSensorClean.
 */
export function createEmergencyTrajectoryView() {
  const group = new THREE.Group();
  group.name = "emergency-decision-trajectories";
  group.renderOrder = 6;
  group.visible = false;

  const actualTrailMesh = createSensorCleanRibbonLayer(group, "actual-ego-trail", 0xffe484, 0.84, 6);
  const selectedPredMesh = createSensorCleanRibbonLayer(group, "selected-predicted-strategy", 0x25f0b5, 0.88, 7);
  const rejectedPredMesh = createSensorCleanRibbonLayer(group, "rejected-candidate-strategies", 0xff5a4e, 0.42, 6);
  const actorForecastMesh = createSensorCleanRibbonLayer(group, "actor-predicted-paths", 0x2ce8ff, 0.68, 6);
  const uncertaintyMesh = createSensorCleanRibbonLayer(group, "prediction-uncertainty-cones", 0xb88cff, 0.46, 6);

  return {
    group,
    clear() {
      group.visible = false;
      for (const m of [actualTrailMesh, selectedPredMesh, rejectedPredMesh, actorForecastMesh, uncertaintyMesh]) {
        m.geometry.setDrawRange(0, 0);
      }
    },
    update(scene, traceFrame, elevationAt = null) {
      if (!traceFrame || !scene) {
        group.visible = false;
        return false;
      }
      if (group.parent !== scene) {
        scene.add(group);
      }

      const actualVerts = [];
      const selectedVerts = [];
      const rejectedVerts = [];
      const actorVerts = [];
      const uncertVerts = [];

      // 1. Solid actual trajectory history (distinguished from dashed predicted trajectories)
      if (Array.isArray(traceFrame.actualHistory) && traceFrame.actualHistory.length >= 2) {
        pushSolidPath(actualVerts, traceFrame.actualHistory, 0.24);
      }

      // 2. Dashed predicted trajectory for selected strategy
      const selectedPts = traceFrame.selectedCandidate?.predictedTrajectory ?? traceFrame.selectedTrajectory ?? null;
      if (Array.isArray(selectedPts) && selectedPts.length >= 2) {
        pushDashedPath(selectedVerts, selectedPts, 0.36, 0.68);
      }

      // 3. Top competing/rejected candidates (up to 4 for visual clarity)
      const candidates = Array.isArray(traceFrame.candidates) ? traceFrame.candidates : [];
      let shownAlt = 0;
      for (let i = 0; i < candidates.length && shownAlt < 4; i++) {
        const cand = candidates[i];
        if (!cand || cand === traceFrame.selectedCandidate) continue;
        if (!Array.isArray(cand.predictedTrajectory) || cand.predictedTrajectory.length < 2) continue;
        pushDashedPath(rejectedVerts, cand.predictedTrajectory, 0.16, 0.46);
        shownAlt += 1;
      }

      // 4. Surrounding tracked participants' predicted trajectories & uncertainty ellipses
      const actorForecasts = Array.isArray(traceFrame.participantForecasts)
        ? traceFrame.participantForecasts
        : [];
      for (let i = 0; i < actorForecasts.length && i < 10; i++) {
        const af = actorForecasts[i];
        if (Array.isArray(af?.points) && af.points.length >= 2) {
          pushDashedPath(actorVerts, af.points, 0.18, 0.55);
          const tail = af.points[af.points.length - 1];
          const stdM = Number.isFinite(af.endStdM) ? af.endStdM : 1.1;
          pushEllipseRing(uncertVerts, tail.x, tail.z, stdM, stdM * 1.25, 0.10, 12);
        }
      }

      // 5. Occlusion shadow markers
      const occlusions = Array.isArray(traceFrame.occlusionZones) ? traceFrame.occlusionZones : [];
      for (let i = 0; i < occlusions.length && i < 4; i++) {
        const oz = occlusions[i];
        if (Number.isFinite(oz?.worldX) && Number.isFinite(oz?.worldZ)) {
          pushEllipseRing(uncertVerts, oz.worldX, oz.worldZ, oz.radiusM ?? 2.2, oz.radiusM ?? 2.2, 0.14, 10);
        }
      }

      uploadVertices(actualTrailMesh, actualVerts, elevationAt, 0.005);
      uploadVertices(rejectedPredMesh, rejectedVerts, elevationAt, 0.014);
      uploadVertices(actorForecastMesh, actorVerts, elevationAt, 0.020);
      uploadVertices(uncertaintyMesh, uncertVerts, elevationAt, 0.026);
      uploadVertices(selectedPredMesh, selectedVerts, elevationAt, 0.034);

      const hasAny =
        actualVerts.length +
          selectedVerts.length +
          rejectedVerts.length +
          actorVerts.length +
          uncertVerts.length >
        0;
      group.visible = hasAny;
      return hasAny;
    },
  };
}
