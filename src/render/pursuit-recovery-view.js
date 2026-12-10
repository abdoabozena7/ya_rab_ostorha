import * as THREE from "three";
import { CEL_PALETTE } from "./cel-art-direction.js";
import { CEL_GLOBAL_UNIFORMS } from "./cel-shader.js";

const GROUND_CLEARANCE = .16;
const CAPACITY = 1024;
const SIGNAL_ORANGE_HEX = 0xe85d2a;
const RALLY_AMBER_HEX = CEL_PALETTE.egoTrajectoryAmber ?? 0xf0a830;
const WAYFINDING_SAGE_HEX = CEL_PALETTE.routeWayfindingSage ?? 0x38b29a;
const noPick = () => {};

function layer(group, name, color, opacity, order) {
  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute("position",
    new THREE.BufferAttribute(new Float32Array(CAPACITY * 3), 3).setUsage(THREE.DynamicDrawUsage));
  const material = new THREE.MeshBasicMaterial({
    color, opacity, transparent: true, depthWrite: false, side: THREE.DoubleSide, toneMapped: true,
    polygonOffset: true, polygonOffsetFactor: -3, polygonOffsetUnits: -3,
  });
  material.customProgramCacheKey = () => `pursuit-recovery-${name}-v1`;
  material.onBeforeCompile = (shader) => {
    shader.uniforms.uCelSensorClean = CEL_GLOBAL_UNIFORMS.uCelSensorClean;
    shader.fragmentShader = shader.fragmentShader
      .replace("#include <common>", "#include <common>\nuniform float uCelSensorClean;")
      .replace("void main() {", "void main() {\n  if (uCelSensorClean > 0.5) discard;");
  };
  const mesh = new THREE.Mesh(geometry, material);
  mesh.name = name;
  mesh.frustumCulled = false;
  mesh.renderOrder = order;
  mesh.raycast = noPick;
  group.add(mesh);
  return mesh;
}

function quad(out, a, b, c, d) {
  out.push(a, b, c, b, d, c);
}

function band(out, a, b, width) {
  const dx = b.x - a.x, dz = b.z - a.z, d = Math.hypot(dx, dz);
  if (d < .025) return;
  const x = -dz / d * width / 2, z = dx / d * width / 2;
  quad(out,
    { x: a.x + x, z: a.z + z }, { x: a.x - x, z: a.z - z },
    { x: b.x + x, z: b.z + z }, { x: b.x - x, z: b.z - z });
}

function publish(mesh, vertices, elevationAt, lift = 0) {
  const position = mesh.geometry.attributes.position;
  for (const [i, p] of vertices.entries()) {
    position.setXYZ(i, p.x, (elevationAt?.(p.x, p.z) ?? 0) + GROUND_CLEARANCE + lift, p.z);
  }
  mesh.geometry.setDrawRange(0, vertices.length);
  position.needsUpdate = true;
}

export function createPursuitRecoveryView() {
  const group = new THREE.Group();
  group.name = "pursuit-recovery-evidence";
  group.renderOrder = 5;
  group.visible = false;
  const footprint = layer(group, "checked-reverse-footprint", WAYFINDING_SAGE_HEX, .18, 5);
  const edges = layer(group, "checked-reverse-direction", RALLY_AMBER_HEX, .72, 5);
  const memory = layer(group, "accepted-recovery-trail", WAYFINDING_SAGE_HEX, .54, 5);
  const returns = layer(group, "observed-obstacle-returns", SIGNAL_ORANGE_HEX, .82, 5);
  let lastCue, prepared = false;
  return {
    group,
    update(scene, cue, player, elevationAt) {
      if (!cue) {
        lastCue = null;
        prepared = false;
        return false;
      }
      if (group.parent !== scene) scene.add(group);
      if (cue === lastCue) return prepared;
      lastCue = cue;
      const fill = [], rails = [], trail = [], hits = [];
      const markPath = path => {
        if (!Array.isArray(path)) return;
        for (let i = 1; i < path.length; i++) {
          const a = path[i - 1], b = path[i];
          const at = t => ({ x: a.x + (b.x - a.x) * t, z: a.z + (b.z - a.z) * t });
          band(trail, at(.24), at(.76), .10);
        }
      };
      markPath(cue.approach);
      markPath(cue.travelled);
      const rim = (p, side, along = 0) => {
        const c = Math.cos(p.heading), s = Math.sin(p.heading);
        return { x: p.x + c * side + s * (along - player.length / 2),
          z: p.z - s * side + c * (along - player.length / 2) };
      };
      const half = player.width / 2;
      const cuePath = Array.isArray(cue.path) ? cue.path : [];
      for (let i = 1; i < cuePath.length; i++) {
        const a = cuePath[i - 1], b = cuePath[i];
        if (Math.hypot(a.x - b.x, a.z - b.z) < .025) continue;
        const leftA = rim(a, -half), rightA = rim(a, half);
        const leftB = rim(b, -half), rightB = rim(b, half);
        quad(fill, leftA, rightA, leftB, rightB);
        band(rails, leftA, leftB, .085);
        band(rails, rightA, rightB, .085);
      }
      if (fill.length) {
        const last = cuePath.at(-1), tip = rim(last, 0);
        band(rails, rim(last, -half * .49, .48), tip, .11);
        band(rails, rim(last, half * .49, .48), tip, .11);
      }
      const marked = [];
      for (const p of Array.isArray(cue.blockers) ? cue.blockers : []) {
        if (marked.some(q => Math.hypot(p.x - q.x, p.z - q.z) < .26)) continue;
        marked.push(p);
        band(hits, { x: p.x - .13, z: p.z }, { x: p.x + .13, z: p.z }, .26);
      }
      publish(footprint, fill, elevationAt);
      publish(edges, rails, elevationAt, .012);
      publish(memory, trail, elevationAt, .024);
      publish(returns, hits, elevationAt, .034);
      prepared = fill.length + rails.length + trail.length + hits.length > 0;
      return prepared;
    },
  };
}
