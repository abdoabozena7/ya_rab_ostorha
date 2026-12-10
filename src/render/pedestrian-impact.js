import { Group, MathUtils, Matrix4, Vector3 } from "three";

const LEAN_TICKS = 7;
const DOWN_TICKS = 25;
const HOLD_TICKS = 105;
const END_TICKS = 132;
const ROAD_CLEARANCE_M = 0.006;
const views = new WeakMap();
const geometrySupport = new WeakMap();
const components = ["getX", "getY", "getZ", "getW"];

function supportFor(mesh) {
  const { geometry } = mesh;
  let variants = geometrySupport.get(geometry);
  if (!variants) geometrySupport.set(geometry, variants = new Map());
  const skinned = Boolean(mesh.isSkinnedMesh);
  const morphs = geometry.morphAttributes.position;
  const { position, skinIndex, skinWeight } = geometry.attributes;
  const cached = variants.get(skinned);
  if (cached?.position === position && cached.version === position.version) return cached;
  const seen = new Set(), samples = [];
  for (let i = 0; i < position.count; i++) {
    if (!morphs?.length) {
      let key = `${position.getX(i)}:${position.getY(i)}:${position.getZ(i)}`;
      if (skinned && skinIndex && skinWeight) for (const c of components) {
        const w = skinWeight[c](i);
        if (w) key += `:${skinIndex[c](i)}:${w}`;
      }
      if (seen.has(key)) continue;
      seen.add(key);
    }
    samples.push(i);
  }
  const rigidVertices = !skinned && !morphs?.length ? new Float64Array(samples.length * 3) : null;
  if (rigidVertices) for (let i = 0, k = 0; i < samples.length; i++, k += 3) {
    rigidVertices[k] = position.getX(samples[i]);
    rigidVertices[k + 1] = position.getY(samples[i]);
    rigidVertices[k + 2] = position.getZ(samples[i]);
  }
  const rest = { position, version: position.version, samples, rigidVertices, morphs: Boolean(morphs?.length) };
  variants.set(skinned, rest);
  return rest;
}

export function prewarmPedestrianImpactSupport(part) { supportFor(part); }

function meshSupport(part) {
  const rest = supportFor(part);
  return { part, rest, vertices: rest.rigidVertices ?? new Float64Array(rest.samples.length * 3),
    pose: part.isSkinnedMesh ? new Float64Array(part.skeleton.bones.length * 16).fill(NaN) : null,
    ready: Boolean(rest.rigidVertices) };
}

function updateSupport(entry, vertex, matrix) {
  const { part, pose } = entry;
  if (entry.rest.position !== part.geometry.attributes.position || entry.rest.version !== entry.rest.position.version) {
    entry.rest = supportFor(part);
    entry.vertices = entry.rest.rigidVertices ?? new Float64Array(entry.rest.samples.length * 3);
    entry.ready = Boolean(entry.rest.rigidVertices);
  }
  const { rest, vertices } = entry;
  let changed = !entry.ready || rest.morphs || (pose && part.bindMode !== "attached");
  if (pose) {
    const bones = part.skeleton.bones;
    for (let i = 0, k = 0; i < bones.length; i++) {
      const local = matrix.multiplyMatrices(part.bindMatrixInverse, bones[i].matrixWorld).elements;
      for (let j = 0; j < 16; j++, k++) {
        if (!(Math.abs(local[j] - pose[k]) < 1e-10)) { changed = true; pose[k] = local[j]; }
      }
    }
  }
  if (!changed) return;
  for (let i = 0, k = 0; i < rest.samples.length; i++, k += 3) {
    part.getVertexPosition(rest.samples[i], vertex);
    vertices[k] = vertex.x; vertices[k + 1] = vertex.y; vertices[k + 2] = vertex.z;
  }
  entry.ready = true;
}

function impactView(root) {
  let view = views.get(root);
  if (!view) {
    view = { pivot: new Group(), vertex: new Vector3(), boneMatrix: new Matrix4(), meshes: [], byPart: new WeakMap(), children: -1 };
    views.set(root, view);
  }
  const { pivot, meshes, byPart } = view;
  if (pivot.parent !== root) root.add(pivot);
  const changed = root.children.length > 1 || pivot.children.length !== view.children;
  if (changed) {
    // Keep the visual's local transform so its gait still grounds in parent space.
    for (let i = root.children.length - 1; i >= 0; i--) {
      const child = root.children[i];
      if (child !== pivot) pivot.add(child);
    }
    meshes.length = 0;
    pivot.traverse((part) => {
      if (!part.isMesh || !part.geometry?.attributes.position) return;
      let entry = byPart.get(part);
      if (!entry) byPart.set(part, entry = meshSupport(part));
      meshes.push(entry);
    });
    view.children = pivot.children.length;
  }
  return view;
}

function clearView(root) {
  const view = views.get(root);
  if (!view) return;
  const { pivot } = view;
  while (pivot.children.length) root.add(pivot.children[0]);
  root.remove(pivot);
  view.meshes.length = 0;
  view.children = -1;
}

function groundVisual(root, view, tilt) {
  const { pivot, vertex, meshes, boneMatrix } = view;
  pivot.position.y = 0;
  root.updateWorldMatrix(true, false);
  pivot.updateMatrixWorld(true);
  const groundY = root.matrixWorld.elements[13];
  let lowY = Infinity;
  for (const entry of meshes) {
    const { part } = entry;
    let node = part;
    while (node && node !== pivot && node.visible) node = node.parent;
    if (node !== pivot) continue;
    // The pivot rotates outside the attached skeleton, so held poses keep the
    // same local support points even while tipping or recovering.
    updateSupport(entry, vertex, boneMatrix);
    const { vertices } = entry;
    const m = part.matrixWorld.elements;
    for (let i = 0; i < vertices.length; i += 3) {
      const y = m[1] * vertices[i] + m[5] * vertices[i + 1] + m[9] * vertices[i + 2] + m[13];
      if (y < lowY) lowY = y;
    }
  }
  const clearance = ROAD_CLEARANCE_M * MathUtils.smoothstep(tilt, 0, 0.25);
  pivot.position.y = Math.max(0, groundY + clearance - lowY);
  if (pivot.position.y) pivot.updateMatrixWorld(true);
  return pivot.position.y;
}

/** Tilt and ground only the displayed body after gait; leave its actor root untouched. */
export function applyPedestrianImpact(root, actor, tick, alpha = 1) {
  const impact = actor?.impact;
  const elapsed = Number.isFinite(impact?.tick)
    ? tick + (Number.isFinite(alpha) ? MathUtils.clamp(alpha, 0, 1) : 1) - impact.tick : NaN;
  const { userData } = root;
  if (!Number.isFinite(impact?.heading) || !Number.isFinite(elapsed) || elapsed < 0 || elapsed >= END_TICKS) {
    if (userData.pedestrianImpactPose) {
      clearView(root);
      delete userData.pedestrianImpactPose;
    }
    return;
  }

  const pace = MathUtils.smoothstep(Number.isFinite(impact.closingSpeedMps) ? impact.closingSpeedMps : 0, 0, 9);
  const lean = MathUtils.lerp(0.28, 0.46, pace) * MathUtils.smoothstep(elapsed, 0, LEAN_TICKS);
  const fall = MathUtils.smoothstep(elapsed, LEAN_TICKS, DOWN_TICKS);
  const release = MathUtils.smoothstep(elapsed, HOLD_TICKS, END_TICKS);
  const tilt = MathUtils.lerp(lean, MathUtils.lerp(1.38, 1.48, pace), fall) * (1 - release);
  const direction = impact.heading - root.rotation.y;
  const reach = Math.sin(tilt);
  // With yaw applied first, local pitch/roll point the tilt along the impact heading.
  const pitch = Math.atan2(reach * Math.cos(direction), Math.cos(tilt));
  const roll = -Math.asin(reach * Math.sin(direction));
  const view = impactView(root);
  view.pivot.rotation.set(pitch, 0, roll, "YXZ");
  const pose = userData.pedestrianImpactPose ??= {};
  pose.tick = impact.tick;
  pose.elapsedTicks = elapsed;
  pose.tiltRad = tilt;
  pose.groundLiftM = groundVisual(root, view, tilt);
}
