import * as THREE from "three";

const MAX_ID = 0xff_ff_ff;
const MAX_WIDTH = 640, MAX_HEIGHT = 360;
const channel = (id, shift) => ((id >>> shift) & 255) / 255;
const maskIdAt = (pixels, ptr) => pixels[ptr] | (pixels[ptr + 1] << 8) | (pixels[ptr + 2] << 16);
const actorLabel = actor => actor?.type === "pedestrian" ? "person"
  : actor?.type === "vehicle" || actor?.kind === "parked-vehicle" || actor?.vehicleKind ? "vehicle" : null;

function frameSize(width, height) {
  if (!Number.isInteger(width) || !Number.isInteger(height) ||
      width < 1 || height < 1 || width > MAX_WIDTH || height > MAX_HEIGHT)
    throw new RangeError(`Metro ID mask dimensions must be within ${MAX_WIDTH}×${MAX_HEIGHT}`);
}

/** Recover half-open image boxes from the actual bottom-up RGBA8 framebuffer. */
export function decodeMetroVisionIdMask(pixels, width, height, identities) {
  return measureMask(pixels, width, height, identities).labels;
}

function measureMask(pixels, width, height, identities, targetId) {
  frameSize(width, height);
  if (!(pixels instanceof Uint8Array) || pixels.length !== width * height * 4)
    throw new RangeError("Invalid Metro ID mask byte count");
  if (!Array.isArray(identities) || identities[0] !== null || identities.length > MAX_ID + 1)
    throw new RangeError("Invalid Metro ID mask identity table");
  const boxes = new Array(identities.length);
  let targetPixels = 0;
  for (let y = height - 1, ptr = 0; y >= 0; y--) {
    for (let x = 0; x < width; x++, ptr += 4) {
      if (pixels[ptr + 3] !== 255) throw new Error("Unwritten or blended Metro ID mask pixels");
      const id = maskIdAt(pixels, ptr);
      if (!id) continue;
      if (!identities[id]) throw new Error(`Unknown Metro ID mask value ${id}`);
      if (id === targetId) targetPixels++;
      let box = boxes[id];
      if (!box) boxes[id] = box = [x, y, x + 1, y + 1];
      else {
        box[0] = Math.min(box[0], x);
        box[1] = Math.min(box[1], y);
        box[2] = Math.max(box[2], x + 1);
        box[3] = Math.max(box[3], y + 1);
      }
    }
  }
  return { labels: boxes.flatMap((box, id) => [{ ...identities[id], box }]), targetPixels };
}

function weightedFootVertices(mesh) {
  const { skeleton, geometry } = mesh;
  const feet = new Set(skeleton.bones.flatMap((bone, index) => /foot|toe/i.test(bone.name) ? [index] : []));
  const indices = geometry.getAttribute("skinIndex"), weights = geometry.getAttribute("skinWeight");
  if (!indices || !weights || !feet.size) return [];
  const found = [], components = ["getX", "getY", "getZ", "getW"];
  for (let i = 0; i < indices.count; i++) {
    let weight = 0;
    for (const component of components) if (feet.has(indices[component](i))) weight += weights[component](i);
    if (weight > .5) found.push(i);
  }
  return found;
}

function observeProxyActors(view) {
  const batch = view.metroSilhouettes;
  if (!(batch?.groups instanceof Map) || typeof batch.begin !== "function" || typeof batch.put !== "function")
    throw new Error("Metro WorldView proxy tracking needs its current silhouette batch");
  const restore = [];
  function wrap(name, handler) {
    const descriptor = Object.getOwnPropertyDescriptor(batch, name), original = batch[name];
    batch[name] = function (...args) { return handler.call(this, original, args); };
    restore.push(() => {
      if (descriptor) Object.defineProperty(batch, name, descriptor);
      else delete batch[name];
    });
  }
  const slots = new Map();
  let frame, tick, alpha;
  wrap("begin", function (original, args) {
    slots.clear();
    frame = view.metroFrame;
    tick = view.world?.tick;
    alpha = view.metroAlpha;
    return original.apply(this, args);
  });
  wrap("put", function (original, args) {
    const result = original.apply(this, args);
    if (frame !== view.metroFrame) throw new Error("Track Metro actors before preparing the frame");
    let updated = null;
    for (const group of this.groups.values()) {
      const actors = slots.get(group), count = actors?.length ?? 0;
      if (group.count === count) continue;
      if (updated || group.count !== count + 1) throw new Error("Unexpected Metro proxy submission order");
      updated = group;
      if (actors) actors.push(args[0]);
      else slots.set(group, [args[0]]);
    }
    if (!updated) throw new Error("Metro proxy submitted no instance");
    return result;
  });
  return {
    current() {
      if (frame === undefined || frame !== view.metroFrame || tick !== view.world?.tick || alpha !== view.metroAlpha)
        throw new Error("Track Metro actors before preparing the frame");
      return slots;
    },
    dispose() { for (const undo of restore.reverse()) undo(); },
  };
}

function writeProxyColors(mesh, group, actors, batch, identity, restore) {
  const { count, instanceColor, instanceMatrix } = mesh;
  if (!instanceColor || instanceColor.itemSize !== 3 || actors?.length !== group.count ||
      !(instanceMatrix?.array instanceof Float32Array))
    throw new Error(`Untracked Metro proxy draw: ${mesh.name}`);
  const rgb = instanceColor.array;
  const previous = rgb.slice(0, count * 3);
  const ids = new Set();
  restore.push(() => {
    rgb.set(previous);
    instanceColor.updateRange.offset = 0;
    instanceColor.updateRange.count = count * 3;
    instanceColor.needsUpdate = true;
  });
  let slot = 0;
  for (let i = 0; i < group.count; i++) {
    const candidate = group.candidates[i];
    if (batch.packedCamera?.isCamera && !batch.packedCamera.isArrayCamera &&
        !batch.frustum.intersectsBox(candidate.bounds)) continue;
    if (slot >= count || candidate.matrix.elements.some((value, j) =>
      Math.fround(value) !== instanceMatrix.array[slot * 16 + j]))
      throw new Error(`Metro proxy slot does not match the RGB pass: ${mesh.name}`);
    const id = identity(actors[i]);
    ids.add(id);
    rgb.set([channel(id, 0), channel(id, 8), channel(id, 16)], slot * 3);
    slot++;
  }
  if (slot !== count) throw new Error(`Metro proxy mask count does not match RGB: ${mesh.name}`);
  instanceColor.updateRange.offset = 0;
  instanceColor.updateRange.count = count * 3;
  instanceColor.needsUpdate = true;
  return ids;
}

function makeMaskMaterial(source, id, proxy) {
  if (source.isShaderMaterial || source.isRawShaderMaterial || source.transmission > 0)
    throw new Error(`Unsupported Metro ID mask surface: ${source.name || source.type}`);
  const mask = source.clone();
  const encode = { value: new THREE.Vector3(channel(id, 0), channel(id, 8), channel(id, 16)) };
  const mode = proxy ? (id ? "isolated-instance" : "instance") : id ? "actor" : "occluder";
  mask.customProgramCacheKey = () => `${source.customProgramCacheKey()}:metro-id-mask:${mode}`;
  mask.onBeforeCompile = function (shader, renderer) {
    source.onBeforeCompile.call(source, shader, renderer);
    const end = shader.fragmentShader.lastIndexOf("}");
    if (end < 0) throw new Error(`Missing Metro ID mask fragment shader: ${source.type}`);
    let rgb = "uMetroMaskId";
    let declaration = "uniform vec3 uMetroMaskId;";
    if (proxy) {
      if (!shader.vertexShader.includes("#include <color_vertex>"))
        throw new Error(`Missing Metro instance color shader: ${source.type}`);
      declaration = "varying vec3 vMetroMaskId;";
      rgb = "vMetroMaskId";
      shader.vertexShader = `${declaration}\n${shader.vertexShader.replace("#include <color_vertex>",
        "#include <color_vertex>\n vMetroMaskId = instanceColor;")}`;
      if (id) declaration += "\nuniform vec3 uMetroMaskId;";
    }
    if (!proxy || id) {
      shader.uniforms.uMetroMaskId = encode;
    }
    // Keep shader discard/alpha-test/deformation intact, but write literal IDs after color conversion.
    const rejectInvisible = id ? "#ifndef OPAQUE\n if (gl_FragColor.a <= 0.0) discard;\n #endif" : "";
    const rejectOtherInstance = id && proxy ?
      "if (any(greaterThan(abs(vMetroMaskId - uMetroMaskId), vec3(0.00195)))) discard;" : "";
    shader.fragmentShader = `${declaration}\n${shader.fragmentShader.slice(0, end)}
      ${rejectInvisible}
      ${rejectOtherInstance}
      gl_FragColor = vec4(${rgb}, 1.0);\n${shader.fragmentShader.slice(end)}`;
  };
  return mask;
}

/**
 * Scorer-only, not an input feature. Track before the first WorldView.prepareFrame,
 * then capture immediately after submission of the paired RGB render (not JPEG
 * completion), with the same camera and visibility/sensor-clean scope.
 * With an optional targetActorId (null for an absent target), diagnostics()
 * also reports visible pixels and an independent target-only render.
 *
 * Opaque and cutout surfaces use their original depth, sidedness, shader discard,
 * and geometry. A single ID cannot represent RGB mixtures: non-subject
 * translucent non-depth-writing effects are ignored, and coplanar ties use
 * the mask pass draw order. A transparent depth-writing object still occludes.
 */
export function createMetroVisionHoldoutLabeler(renderer, { maxActors = MAX_ID } = {}) {
  if (!Number.isInteger(maxActors) || maxActors < 1 || maxActors > MAX_ID)
    throw new RangeError("Invalid Metro ID mask capacity");
  if (!renderer?.render || !renderer.readRenderTargetPixels)
    throw new TypeError("Metro ID labeling requires a Three renderer");
  const materials = new Map();
  const invisible = new THREE.MeshBasicMaterial({ visible: false });
  const clearColor = new THREE.Color();
  const projection = new THREE.Matrix4();
  const point = new THREE.Vector4();
  const vertex = new THREE.Vector3(), supportPoint = new THREE.Vector3(), feetByMesh = new WeakMap();
  let target, pixels, tracked, view, disposed = false, capturing = false, maskFrame = -2;
  let diagnostics = null;

  function disposeMaterials() {
    for (const cache of materials.values()) for (const { material } of cache.values()) material.dispose();
    materials.clear();
  }

  function materialFor(source, id, proxy) {
    if (!source || !source.visible) return source;
    if (!id && !proxy && source.transparent && !source.depthWrite) {
      diagnostics.ignoredTranslucentMaterials++;
      return invisible;
    }
    const key = proxy ? -(id + 1) : id;
    let cache = materials.get(source);
    if (!cache) materials.set(source, cache = new Map());
    let record = cache.get(key);
    if (!record) {
      record = { material: makeMaskMaterial(source, id, proxy), version: source.version };
      cache.set(key, record);
    } else if (record.version !== source.version) {
      record.material.copy(source);
      record.material.needsUpdate = true;
      record.version = source.version;
    }
    const { material } = record;
    // Properties like depthWrite and opacity can change without rebuilding the source shader.
    for (const property of ["side", "opacity", "transparent", "visible", "depthWrite", "depthTest",
      "depthFunc", "colorWrite", "alphaTest", "polygonOffset", "polygonOffsetFactor", "polygonOffsetUnits"])
      material[property] = source[property];
    material.blending = source.transparent ? THREE.NoBlending : THREE.NormalBlending;
    return material;
  }

  function track(next) {
    if (disposed || capturing) throw new Error("Metro labeler is not ready to track a view");
    if (next === view) return;
    if (!next?.scene?.isScene || !(next?.roots instanceof Map)) throw new TypeError("Expected a Metro WorldView");
    const watch = observeProxyActors(next);
    tracked?.dispose();
    disposeMaterials();
    tracked = watch;
    view = next;
  }

  function capture({ view: current, camera, width, height, targetActorId }) {
    frameSize(width, height);
    if (disposed || capturing || !tracked || current !== view) throw new Error("Expected a tracked, idle Metro view");
    if (targetActorId !== undefined && targetActorId !== null && (typeof targetActorId !== "string" || !targetActorId))
      throw new TypeError("Invalid Metro ID mask target");
    if (!camera?.isCamera || camera.isArrayCamera || renderer.xr?.isPresenting)
      throw new Error("Metro ID mask requires the single RGB capture camera");
    const { scene, metroSilhouettes: batch } = view;
    const gl = renderer.getContext?.();
    if (scene.overrideMaterial || gl?.isContextLost?.())
      throw new Error("Metro ID mask needs the live renderer and original scene materials");
    const slots = tracked.current();
    camera.updateWorldMatrix(true, false);
    if (view.grandCity && (batch.packedCamera !== camera ||
        !projection.multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse).equals(batch.packedProjection)))
      throw new Error("Metro ID mask camera changed since the prepared RGB pass");
    if (!target) {
      target = new THREE.WebGLRenderTarget(width, height, {
        minFilter: THREE.NearestFilter, magFilter: THREE.NearestFilter, samples: 0,
        depthBuffer: true, stencilBuffer: false, generateMipmaps: false,
      });
    } else if (target.width !== width || target.height !== height) target.setSize(width, height);
    if (!pixels || pixels.length !== width * height * 4) pixels = new Uint8Array(width * height * 4);
    else pixels.fill(0);

    const restore = [], draws = [], identities = [null], codes = new Map();
    const identity = (actor) => {
      const label = actorLabel(actor), actorId = actor?.id;
      if (!label || typeof actorId !== "string" || !actorId)
        throw new Error("Visible Metro actor has no unambiguous mask identity");
      const former = codes.get(actorId);
      if (former) {
        if (identities[former].label !== label) throw new Error(`Conflicting Metro labels for ${actorId}`);
        return former;
      }
      const id = identities.length;
      if (id > maxActors) throw new RangeError("Metro ID mask actor capacity exceeded");
      identities.push({ label, actorId });
      codes.set(actorId, id);
      return id;
    };

    renderer.getClearColor(clearColor);
    const oldTarget = renderer.getRenderTarget(), oldFace = renderer.getActiveCubeFace?.() ?? 0;
    const oldLevel = renderer.getActiveMipmapLevel?.() ?? 0;
    const clearAlpha = renderer.getClearAlpha(), background = scene.background;
    const { autoClear, autoClearColor, autoClearDepth, autoClearStencil, info, shadowMap } = renderer;
    const beforeStats = info && { ...info.render }, beforeAutoReset = info?.autoReset;
    const beforeShadows = shadowMap?.enabled, beforeRender = scene.onBeforeRender;
    let prepared = false, isolate = 0, knownProxy = false, weightedSupport = false, lowestY = Infinity;
    diagnostics = { trackedActors: 0, proxyInstances: 0, ignoredTranslucentMaterials: 0, visibleActors: 0 };
    capturing = true;

    function considerSupport(mesh, matrix, parent = null) {
      const position = mesh?.geometry?.attributes.position;
      if (!mesh?.isMesh || !position) return;
      let feet;
      if (mesh.isSkinnedMesh) {
        feet = feetByMesh.get(mesh);
        if (!feet) feetByMesh.set(mesh, feet = weightedFootVertices(mesh));
      }
      if (feet?.length) {
        if (!weightedSupport) lowestY = Infinity;
        weightedSupport = true;
      } else if (weightedSupport) return;
      const count = feet?.length || position.count;
      for (let i = 0; i < count; i++) {
        mesh.getVertexPosition(feet?.length ? feet[i] : i, vertex).applyMatrix4(matrix);
        if (parent) vertex.applyMatrix4(parent);
        if (vertex.y < lowestY) {
          lowestY = vertex.y;
          supportPoint.copy(vertex);
        }
      }
    }

    function projectSupport() {
      if (!Number.isFinite(lowestY)) return null;
      point.set(supportPoint.x, supportPoint.y, supportPoint.z, 1).applyMatrix4(projection);
      const { x, y, z, w } = point;
      if (w > 0 && x >= -w && x < w && y > -w && y <= w && z >= -w && z <= w)
        return { pixel: [(1 + x / w) * width / 2, (1 - y / w) * height / 2], world: supportPoint.toArray() };
      return null;
    }

    const materialSet = (source, code, proxy) => Array.isArray(source)
      ? source.map(part => materialFor(part, code, proxy)) : materialFor(source, code, proxy);

    function prepareDraws() {
      const actorRoots = new Map(), patrols = new Map();
      for (const { actor, root } of view.roots.values()) {
        actorRoots.set(root, actor);
        if (actor?.pursuitRole === "police") patrols.set(`pursuit-patrol:${actor.id}`, actor);
      }
      for (const { root, site } of view.metroParked ?? []) if (root) {
        actorRoots.set(root, site);
      }
      const proxies = new Map();
      for (const group of batch.groups.values()) {
        if (group.mesh?.count) proxies.set(group.mesh, group);
        if (targetActorId) {
          const index = slots.get(group)?.findIndex(actor => actor.id === targetActorId) ?? -1;
          if (index >= 0) {
            knownProxy = true;
            considerSupport(group.mesh, group.candidates[index].matrix, group.mesh?.matrixWorld);
          }
        }
      }
      const skeletons = new Set();
      function walk(node, actor = null) {
        if (!node.visible) return;
        if (actorRoots.has(node)) {
          actor = actorRoots.get(node);
          if (!actorLabel(actor)) throw new Error("Visible Metro actor root is not classifiable");
        }
        if (node.name.startsWith("pursuit-patrol:")) {
          actor = patrols.get(node.name);
          if (!actor) throw new Error(`Visible Metro patrol has no actor: ${node.name}`);
        }
        const source = node.material;
        if (source && node.layers.test(camera.layers)) {
          const proxy = proxies.get(node);
          let instanceIds = null;
          if (!proxy && node.isInstancedMesh && node.count && node.name.startsWith("metro-silhouettes-"))
            throw new Error(`Visible Metro actor batch is not tracked: ${node.name}`);
          if (proxy) {
            instanceIds = writeProxyColors(node, proxy, slots.get(proxy), batch, identity, restore);
            diagnostics.proxyInstances += node.count;
          }
          const code = actor ? identity(actor) : 0;
          if (targetActorId && actor?.id === targetActorId &&
              (Array.isArray(source) ? source.some(part => part?.visible) : source.visible))
            considerSupport(node, node.matrixWorld);
          node.material = materialSet(source, code, !!proxy);
          if (targetActorId) draws.push({ node, source, code, instanceIds });
          restore.push(() => { node.material = source; });
          if (node.isSkinnedMesh && !skeletons.has(node.skeleton)) {
            const { skeleton } = node, { frame } = skeleton;
            skeletons.add(skeleton);
            restore.push(() => { skeleton.frame = frame; });
          }
        }
        for (const child of node.children) walk(child, actor);
      }
      walk(scene);
      diagnostics.trackedActors = identities.length - 1;
    }

    function readMask(id, support) {
      pixels.fill(0);
      renderer.readRenderTargetPixels(target, 0, 0, width, height, pixels);
      if (gl?.getError) {
        const error = gl.getError();
        if (error !== gl.NO_ERROR) throw new Error(`Metro ID mask WebGL draw/readback failed (${error})`);
      }
      const observed = measureMask(pixels, width, height, identities, id);
      const supportId = support && maskIdAt(pixels,
        ((height - 1 - Math.floor(support.pixel[1])) * width + Math.floor(support.pixel[0])) * 4);
      return { ...observed, coversSupport: !!id && supportId === id };
    }

    try {
      scene.background = null;
      scene.onBeforeRender = function (activeRenderer, activeScene, activeCamera, activeTarget) {
        if (prepared || activeCamera !== camera || activeScene !== scene || activeTarget !== target)
          throw new Error("Metro ID mask render did not use the paired RGB scene and camera");
        beforeRender.call(this, activeRenderer, activeScene, activeCamera, activeTarget);
        projection.multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse);
        if (!isolate) prepareDraws();
        else for (const { node, source, code, instanceIds } of draws) {
          if (isolate === code) continue;
          node.material = instanceIds?.has(isolate) ? materialSet(source, isolate, true) : invisible;
        }
        prepared = true;
      };
      if (shadowMap) shadowMap.enabled = false;
      if (info) {
        info.autoReset = false;
        info.render.frame = maskFrame--; // Keep the scorer pass out of the RGB geometry/skeleton frame cache.
      }
      renderer.autoClear = renderer.autoClearColor = renderer.autoClearDepth = true;
      renderer.autoClearStencil = false;
      renderer.setRenderTarget(target);
      renderer.setClearColor(0, 1);
      renderer.render(scene, camera);
      if (!prepared) throw new Error("Metro ID mask scene was not rendered");
      const id = codes.get(targetActorId);
      const support = projectSupport();
      const { labels, targetPixels: V, coversSupport } = readMask(id, support);
      diagnostics.visibleActors = labels.length;
      if (targetActorId !== undefined) {
        let A = 0, targetCoversSupport = false;
        if (id) {
          isolate = id;
          prepared = false;
          renderer.render(scene, camera);
          if (!prepared) throw new Error("Metro target-only mask was not rendered");
          const isolated = readMask(id, support);
          if (isolated.labels.some(({ actorId }) => actorId !== targetActorId))
            throw new Error("Another actor leaked into the Metro target-only mask");
          A = isolated.targetPixels;
          targetCoversSupport = isolated.coversSupport;
        }
        if (V > A) throw new Error("Metro visible target mask exceeds the target-only mask");
        const box = labels.find(({ actorId }) => actorId === targetActorId)?.box ?? null;
        const status = !targetActorId ? "absent"
          : !id && !knownProxy ? "unsupported"
            : !A ? "out-of-frame" : !V ? "occluded" : "visible";
        if (support) support.status = targetCoversSupport ? (coversSupport ? "visible" : "occluded") : "subpixel-edge";
        diagnostics.imageTruth = { actorId: targetActorId, A, V, visibleFraction: A ? V / A : null, box, support, status,
          ...(status === "unsupported" ? { reason: "target has no tracked drawable in the prepared view" } : {}) };
      }
      return labels;
    } finally {
      for (let i = restore.length - 1; i >= 0; i--) restore[i]();
      scene.onBeforeRender = beforeRender;
      scene.background = background;
      if (shadowMap) shadowMap.enabled = beforeShadows;
      if (info) {
        info.autoReset = beforeAutoReset;
        Object.assign(info.render, beforeStats);
      }
      Object.assign(renderer, { autoClear, autoClearColor, autoClearDepth, autoClearStencil });
      renderer.setClearColor(clearColor, clearAlpha);
      renderer.setRenderTarget(oldTarget, oldFace, oldLevel);
      capturing = false;
    }
  }

  function dispose() {
    if (capturing) throw new Error("Cannot dispose an active Metro ID mask pass");
    if (disposed) return;
    disposed = true;
    tracked?.dispose();
    tracked = view = null;
    target?.dispose();
    target = pixels = null;
    invisible.dispose();
    disposeMaterials();
  }

  return { track, capture, dispose, diagnostics: () => diagnostics && { ...diagnostics } };
}
