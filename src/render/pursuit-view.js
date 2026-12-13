import * as THREE from "three";
import { CAIRO_ATLAS_WHITE_UV } from "./cairo-vehicle-plates.js";
import { createSurvivalEffects } from "./pursuit-survival-effects.js";
import { applyTrafficCrashDamage, prewarmTrafficCrashDamage } from "./unified-traffic-model.js";
import { DRIVE_PALETTE } from "./cel-art-direction.js";
import { applyCelMaterial, applyCelHierarchy } from "./cel-shader.js";
import { getPatrolVisualDamage } from "../core/pursuit-world.js";
import { roadRect } from "../core/geometry.js";

const ROAD_TOP = 0.115; // WorldView's shared asphalt surface.
const LIGHTBAR_HOLD_TICKS = 20; // At 60 Hz each lens pulses 1.5 times per second.
const BOUNCE_LIGHT_RANGE_M = 48;
const BOUNCE_LIGHT_HEIGHT_M = 2.35;
const PURSUIT_CEL_OPTIONS = Object.freeze({
  broadSurface: false,
  rimStrength: 0.12,
  creaseInk: 0,
  shadowDepth: 0.30,
});
const finite = Number.isFinite;
const PRISTINE_DAMAGE = Object.freeze({ front: 0, rear: 0, left: 0, right: 0, wrecked: false });
const EMPTY = Object.freeze([]);
const positive = (n) => finite(n) && n > 0;
const matte = (color, roughness = 0.82) =>
  applyCelMaterial(new THREE.MeshStandardMaterial({ color, roughness, metalness: 0.06, shadowSide: THREE.DoubleSide }), PURSUIT_CEL_OPTIONS);
const satinMetal = (color, roughness = 0.32, metalness = 0.56) =>
  applyCelMaterial(new THREE.MeshStandardMaterial({ color, roughness, metalness, shadowSide: THREE.DoubleSide }), PURSUIT_CEL_OPTIONS);
const accent = (color) => new THREE.MeshBasicMaterial({ color, toneMapped: false });

function createRadialGlowTexture() {
  const size = 64;
  if (typeof document !== "undefined") {
    const canvas = document.createElement("canvas");
    canvas.width = canvas.height = size;
    const ctx = canvas.getContext?.("2d");
    if (ctx) {
      const grad = ctx.createRadialGradient(size / 2, size / 2, 0, size / 2, size / 2, size / 2);
      grad.addColorStop(0.0, "rgba(255, 255, 255, 1.0)");
      grad.addColorStop(0.24, "rgba(255, 255, 255, 0.78)");
      grad.addColorStop(0.58, "rgba(255, 255, 255, 0.24)");
      grad.addColorStop(1.0, "rgba(255, 255, 255, 0.0)");
      ctx.fillStyle = grad;
      ctx.fillRect(0, 0, size, size);
      const tex = new THREE.CanvasTexture(canvas);
      tex.needsUpdate = true;
      return tex;
    }
  }
  const data = new Uint8Array(size * size * 4);
  const half = size / 2;
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const r = Math.hypot(x + 0.5 - half, y + 0.5 - half) / half;
      const alpha = r >= 1 ? 0 : Math.pow(1 - r * r, 2.2);
      const idx = (y * size + x) * 4;
      data[idx] = 255;
      data[idx + 1] = 255;
      data[idx + 2] = 255;
      data[idx + 3] = Math.round(alpha * 255);
    }
  }
  const tex = new THREE.DataTexture(data, size, size, THREE.RGBAFormat);
  tex.needsUpdate = true;
  return tex;
}

function doubleFlashEnvelope(u) {
  const pulse1 = Math.exp(-(((u - 0.18) / 0.14) ** 2));
  const pulse2 = Math.exp(-(((u - 0.64) / 0.15) ** 2));
  return Math.min(1, 0.36 + 0.68 * Math.max(pulse1, pulse2));
}

function bounceDistanceGain(distM) {
  if (!(distM < BOUNCE_LIGHT_RANGE_M)) return 0;
  if (distM <= 25) {
    const nearT = Math.max(0, distM / 25);
    return THREE.MathUtils.lerp(17.4, 14.5, nearT * nearT);
  }
  return 14.5 * (1 - THREE.MathUtils.smoothstep(distM, 25, BOUNCE_LIGHT_RANGE_M));
}

function patrolBank(id) {
  let parity = 0;
  for (const char of String(id)) parity ^= char.charCodeAt(0) & 1;
  return parity;
}

function reflectors() {
  const positions = [];
  for (const side of [-1, 1]) {
    for (let x = -0.43; x < 0.36; x += 0.18) {
      const z = side * 0.501;
      positions.push(
        x, -0.12, z, x + 0.09, -0.12, z, x + 0.15, 0.27, z,
        x, -0.12, z, x + 0.15, 0.27, z, x + 0.06, 0.27, z,
      );
    }
  }
  return new THREE.BufferGeometry().setAttribute(
    "position", new THREE.Float32BufferAttribute(positions, 3),
  );
}

function splitPaint(points, signedDistance) {
  const forward = [], back = [];
  for (let i = 0; i < points.length; i++) {
    const a = points[i], b = points[(i + 1) % points.length];
    const da = signedDistance(a), db = signedDistance(b);
    (da >= 0 ? forward : back).push(a);
    if ((da >= 0) === (db >= 0)) continue;
    const t = da / (da - db);
    const seam = a.map((n, k) => THREE.MathUtils.lerp(n, b[k], t));
    forward.push(seam);
    back.push(seam);
  }
  return [forward, back];
}

function twoToneShell(source, unitType = "cruiser") {
  // The procedural traffic shell is a non-indexed, flat-normal color buffer.
  // Substitute a patrol-only buffer; the residency pool keeps its exact source.
  const { position, normal, color, uv } = source.attributes;
  if (!position || !normal || !color || source.index || !source.boundingBox) return null;
  const { min, max } = source.boundingBox;
  const height = max.y - min.y, length = max.z - min.z;
  const centerZ = (max.z + min.z) / 2;
  if (!positive(height) || !positive(length)) return null;
  const read = (attribute, i) => [attribute.getX(i), attribute.getY(i), attribute.getZ(i)];
  const readUv = uv ? (i) => [uv.getX(i), uv.getY(i)] : null;
  // Find highest upward-facing painted body vertex, skipping dark TRIM roof rails (linear maxRGB < 0.05) on SUVs!
  let top = -1;
  let bestY = -Infinity;
  for (let idx = 0; idx < position.count; idx++) {
    const py = position.getY(idx);
    if (py <= min.y + height * 0.74 || normal.getY(idx) <= 0.65) continue;
    const rgb = read(color, idx);
    if (Math.max(rgb[0], rgb[1], rgb[2]) < 0.05) continue;
    if (py > bestY) {
      bestY = py;
      top = idx;
    }
  }
  if (top < 0) return null;
  const base = read(color, top);
  const colorsMatch = (a, b) =>
    Math.abs(a[0] - b[0]) < 1e-4 && Math.abs(a[1] - b[1]) < 1e-4 && Math.abs(a[2] - b[2]) < 1e-4;
  const isSwat = unitType === "swat";
  const ink = new THREE.Color(isSwat ? 0x263a56 : 0x2b4263).toArray();
  const chalk = new THREE.Color(DRIVE_PALETTE.policeCrispWhite).toArray();
  const positions = [], normals = [], colors = [], uvs = [];
  const emit = (points, n, rgb, triUvs = null) => {
    for (let i = 1; i < points.length - 1; i++) {
      const idxs = [0, i, i + 1];
      for (const k of idxs) {
        const point = points[k];
        positions.push(...point);
        normals.push(...n);
        colors.push(...rgb);
        if (readUv) {
          const u = triUvs?.[k] ?? CAIRO_ATLAS_WHITE_UV;
          uvs.push(u[0], u[1]);
        }
      }
    }
  };
  for (let i = 0; i < position.count; i += 3) {
    const points = [read(position, i), read(position, i + 1), read(position, i + 2)];
    const n = read(normal, i), rgb = read(color, i);
    if (!colorsMatch(rgb, base)) {
      emit(points, n, rgb, readUv ? [readUv(i), readUv(i + 1), readUv(i + 2)] : null); // Retain windows, roof rails, running gear, handles, plates, and lamps.
      continue;
    }
    const y = (points.reduce((sum, p) => sum + p[1], 0) / 3 - min.y) / height;
    if (isSwat) {
      // Tactical SWAT armored dark navy hull with crisp white command roof crown & upper waist band
      if (y > 0.88 && n[1] > 0.45) {
        emit(points, n, chalk);
      } else if (y >= 0.44 && y <= 0.56 && Math.abs(n[0]) > 0.5) {
        emit(points, n, chalk);
      } else {
        emit(points, n, ink);
      }
      continue;
    }
    if (y > 0.80 && n[1] > 0.45) {
      emit(points, n, chalk);
    } else if (y < 0.64 && Math.abs(n[0]) > 0.5) {
      // Angled #DRIVE interceptor seams across sheet metal doors while hood/fenders/quarters stay deep police ink.
      const z = p => (p[2] - centerZ) / length;
      const down = p => 0.55 - (p[1] - min.y) / height;
      const [inFront, front] = splitPaint(points, p => 0.22 - z(p) - 0.23 * down(p));
      const [door, quarter] = splitPaint(inFront, p => z(p) + 0.26 - 0.30 * down(p));
      emit(front, n, ink);
      emit(quarter, n, ink);
      emit(door, n, chalk);
    } else {
      emit(points, n, ink);
    }
  }
  const geom = new THREE.BufferGeometry()
    .setAttribute("position", new THREE.Float32BufferAttribute(positions, 3))
    .setAttribute("normal", new THREE.Float32BufferAttribute(normals, 3))
    .setAttribute("color", new THREE.Float32BufferAttribute(colors, 3));
  if (readUv) geom.setAttribute("uv", new THREE.Float32BufferAttribute(uvs, 2));
  return geom;
}

function diffuserProfile() {
  const outline = new THREE.Shape();
  outline.moveTo(-0.49, -0.28);
  outline.lineTo(-0.41, -0.44);
  outline.lineTo(0.41, -0.44);
  outline.lineTo(0.49, -0.28);
  outline.lineTo(0.49, 0.28);
  outline.lineTo(0.41, 0.44);
  outline.lineTo(-0.41, 0.44);
  outline.lineTo(-0.49, 0.28);
  outline.closePath();
  const profile = new THREE.ExtrudeGeometry(outline, {
    depth: 0.62, bevelSize: 0.04, bevelThickness: 0.14, bevelSegments: 1, steps: 1,
  });
  profile.rotateX(-Math.PI / 2);
  profile.center();
  const { x, y, z } = profile.boundingBox.getSize(new THREE.Vector3());
  profile.scale(1 / x, 1 / y, 1 / z);
  return profile;
}

const _patrolRoofMetricsCache = new WeakMap();

function measurePatrolSourceMetrics(source, actorRoot) {
  actorRoot.updateWorldMatrix(true, true);
  const toLocal = actorRoot.matrixWorld.clone().invert();
  const bounds = new THREE.Box3();
  const pick = [];
  const painted = [];
  source.traverse((part) => {
    if (!part.isMesh || !part.visible) return;
    if (!part.geometry.boundingBox) part.geometry.computeBoundingBox();
    const matrix = new THREE.Matrix4().multiplyMatrices(toLocal, part.matrixWorld);
    bounds.union(part.geometry.boundingBox.clone().applyMatrix4(matrix));
    pick.push(part);
    if (part.material?.name === "paint") painted.push(part);
  });
  if (bounds.isEmpty()) return null;
  const size = bounds.getSize(new THREE.Vector3());
  const center = bounds.getCenter(new THREE.Vector3());
  if (!positive(size.x) || !positive(size.y) || !positive(size.z)) return null;
  const probeZ = center.z - size.z * 0.055;
  let roofTopY = bounds.max.y;
  const roofRay = new THREE.Raycaster(
    new THREE.Vector3(center.x, bounds.max.y + 0.6, probeZ).applyMatrix4(actorRoot.matrixWorld),
    new THREE.Vector3(0, -1, 0).transformDirection(actorRoot.matrixWorld).normalize(),
    0.01,
    1.4,
  );
  const roofHit = roofRay.intersectObjects(pick, false)[0];
  if (roofHit) {
    const localHitY = roofHit.point.clone().applyMatrix4(toLocal).y;
    if (localHitY > bounds.min.y + size.y * 0.72) roofTopY = localHitY;
  }
  return { bounds, size, center, roofTopY, toLocal, pick, painted };
}

function fitPatrolKit(kit, source, actorRoot, actor, style) {
  const cacheGeom = kit.liveryShell ? (kit.originalShell ?? kit.liveryShell.geometry) : null;
  let metrics = cacheGeom ? _patrolRoofMetricsCache.get(cacheGeom) : null;
  if (!metrics) {
    const measured = measurePatrolSourceMetrics(source, actorRoot);
    if (!measured) return false;
    if (cacheGeom) {
      metrics = {
        size: measured.size,
        center: measured.center,
        minY: measured.bounds.min.y,
        roofTopY: measured.roofTopY,
      };
      _patrolRoofMetricsCache.set(cacheGeom, metrics);
    } else {
      metrics = measured;
    }
  }
  const { size, center, roofTopY } = metrics;
  const width = Math.min(size.x, actor.width);
  const length = Math.min(size.z, actor.length);
  if (!positive(width) || !positive(length) || !positive(size.y)) return false;

  const rush = style === "rush", cinematic = style === "cinematic";
  const barWidth = width * (cinematic ? 0.58 : 0.68);
  const barDepth = length * (cinematic ? 0.056 : rush ? 0.095 : 0.072);
  const barHeight = size.y * (cinematic ? 0.026 : 0.055);
  const lensHeight = size.y * (cinematic ? 0.052 : rush ? 0.112 : 0.084);
  const barZ = center.z - length * 0.055;

  kit.housing.scale.set(barWidth, barHeight, barDepth);
  kit.housing.position.set(center.x, roofTopY + barHeight * 0.5, barZ);
  if (kit.centerMount) {
    kit.centerMount.scale.set(barWidth * 0.14, lensHeight * 1.18, barDepth * 1.05);
    kit.centerMount.position.set(center.x, roofTopY + barHeight + lensHeight * 0.54, barZ);
  }
  for (let i = 0; i < kit.lenses.length; i++) {
    const lens = kit.lenses[i];
    lens.scale.set(barWidth * (rush || cinematic ? 0.39 : 0.37), lensHeight,
      barDepth * (cinematic ? 0.90 : rush ? 0.88 : 0.78));
    lens.position.set(center.x + (i ? 1 : -1) * barWidth * (cinematic ? 0.275 : rush ? 0.275 : 0.28),
      roofTopY + barHeight + lensHeight * 0.5, barZ);
  }

  if (kit.liveryShell) {
    kit.stripe.visible = false;
    return true;
  }
  const { bounds, toLocal, pick, painted } = metrics;
  // Project the door stripe to the mounted mesh rather than inventing a box
  // outside its doors. Refit only when the real body replaces the fallback.
  const ray = new THREE.Raycaster();
  const origin = new THREE.Vector3();
  const direction = new THREE.Vector3();
  const stripe = [];
  const surface = (side, y, z) => {
    origin.set((side < 0 ? bounds.min.x : bounds.max.x) + 0.15 * side, y, z)
      .applyMatrix4(actorRoot.matrixWorld);
    direction.set(-side, 0, 0).transformDirection(actorRoot.matrixWorld);
    ray.set(origin, direction);
    const hit = ray.intersectObjects(painted.length ? painted : pick, false)[0];
    if (!hit) return null;
    const point = hit.point.applyMatrix4(toLocal);
    if ((point.x - center.x) * side < width * 0.3) return null;
    return [point.x + side * 0.014, point.y, point.z];
  };
  for (const side of [-1, 1]) {
    let previous;
    for (let i = 0; i <= 10; i++) {
      const z = center.z + (i / 10 - 0.5) * length * 0.54;
      const low = surface(side, bounds.min.y + size.y * 0.36, z);
      const high = surface(side, bounds.min.y + size.y * 0.445, z);
      if (previous && low && high) stripe.push(...previous[0], ...low, ...high,
        ...previous[0], ...high, ...previous[1]);
      previous = low && high ? [low, high] : null;
    }
  }
  kit.stripe.geometry.dispose();
  kit.stripe.geometry = new THREE.BufferGeometry().setAttribute(
    "position", new THREE.Float32BufferAttribute(stripe, 3),
  );
  kit.stripe.visible = stripe.length > 0;
  return true;
}

export function createPursuitView(scene, world) {
  const layer = new THREE.Group();
  layer.name = "pursuit-layer";
  scene.add(layer);
  let survivalEffects;

  const BEACON_CRIMSON_HEX = 0xff221c;
  const BEACON_COBALT_HEX = 0x2888ff;
  const box = new THREE.BoxGeometry(1, 1, 1);
  const warningStripes = reflectors();
  const contactCircle = new THREE.RingGeometry(1.34, 1.44, 24);
  const paints = {
    casing: matte(0x22262e, 0.68),
    centerMount: satinMetal(0xd0d6df, 0.32, 0.56),
    coolLens: accent(BEACON_COBALT_HEX),
    warmLens: accent(BEACON_CRIMSON_HEX),
    trim: new THREE.MeshBasicMaterial({ color: 0xe8ad3a, side: THREE.DoubleSide }),
    shoulder: matte(0x484c56, 0.84),
    closure: matte(0xd95f2b, 0.76),
    reflector: new THREE.MeshBasicMaterial({ color: DRIVE_PALETTE.policeCrispWhite, side: THREE.DoubleSide }),
    contact: new THREE.MeshBasicMaterial({ color: 0xe8502a, depthWrite: false }),
    gtaPatrol: matte(DRIVE_PALETTE.policeCrispWhite, 0.42),
    gtaInterceptor: matte(0x386fa4, 0.38),
    gtaSwat: matte(DRIVE_PALETTE.policeNavyLivery, 0.48),
    gtaRoadblock: matte(0xe07a2c, 0.68),
    gtaWrecked: matte(0x2c3038, 0.88),
  };
  const patrols = new Map(), barriers = new Map(), shoulders = new Map(), activePolice = new Map();
  const patrolShells = new Map();
  const staticLenses = [paints.coolLens, paints.warmLens];
  const wreckLenses = [paints.gtaWrecked, paints.gtaWrecked];
  const roadblockLenses = [paints.gtaRoadblock, paints.gtaRoadblock];
  const bounceA = {}, bounceB = {};
  const activeShoulders = new Set(), activeBarriers = new Set();
  const tiltEuler = new THREE.Euler(), tiltQuat = new THREE.Quaternion(), haloPos = new THREE.Vector3();
  const redBounceLight = new THREE.PointLight(BEACON_CRIMSON_HEX, 0, 13.5, 2.2);
  redBounceLight.name = "pursuit-bounce-red";
  redBounceLight.castShadow = false;
  const blueBounceLight = new THREE.PointLight(BEACON_COBALT_HEX, 0, 13.5, 2.2);
  blueBounceLight.name = "pursuit-bounce-blue";
  blueBounceLight.castShadow = false;
  const haloGroup = new THREE.Group();
  haloGroup.name = "pursuit-lightbar-halos";
  layer.add(haloGroup);
  if (world?.player) {
    layer.add(redBounceLight, blueBounceLight);
  }
  let rushLenses, cinematicLenses, diffuser, glowTexture = null, lastActiveHalos = 0, lastCrumpledPatrols = 0;
  function sharedGlowTexture() {
    return (glowTexture ??= createRadialGlowTexture());
  }
  function createHaloSprites(id) {
    const map = sharedGlowTexture();
    return [BEACON_COBALT_HEX, BEACON_CRIMSON_HEX].map((color, i) => {
      const mat = new THREE.SpriteMaterial({
        map,
        color,
        transparent: true,
        opacity: 0,
        blending: THREE.AdditiveBlending,
        depthWrite: false,
        toneMapped: false,
      });
      const sprite = new THREE.Sprite(mat);
      sprite.name = `pursuit-halo-${i ? "red" : "blue"}:${id}`;
      sprite.visible = false;
      haloGroup.add(sprite);
      return sprite;
    });
  }
  function rushPalette() {
    if (!rushLenses) {
      // These small opaque lenses are their own visible pixels; they light no surfaces.
      const lens = color => new THREE.MeshBasicMaterial({ color, toneMapped: false });
      rushLenses = [[lens(BEACON_COBALT_HEX), lens(0x521717)], [lens(0x143359), lens(BEACON_CRIMSON_HEX)]];
    }
    return rushLenses;
  }
  function cinematicPalette() {
    if (!cinematicLenses) {
      const blue = matte(0x143359, 0.58), red = matte(0x521717, 0.58);
      cinematicLenses = [[accent(BEACON_COBALT_HEX), red], [blue, accent(BEACON_CRIMSON_HEX)], [blue, red]];
    }
    return cinematicLenses;
  }
  const contact = new THREE.Mesh(contactCircle, paints.contact);
  contact.name = "pursuit-contact";
  contact.rotation.x = -Math.PI / 2;
  contact.visible = false;
  layer.add(contact);
  let disposed = false;

  function liveryFor(original, unitType = "cruiser") {
    const key = `${unitType}:${original.uuid}`;
    if (patrolShells.has(key)) return patrolShells.get(key);
    if (!original.boundingBox) original.computeBoundingBox();
    const paint = twoToneShell(original, unitType);
    patrolShells.set(key, paint);
    return paint;
  }

  function setPatrolShell(kit, source, actor) {
    const shell = source.userData.trafficShell ?? source.getObjectByName("traffic-shell");
    if (!shell?.isMesh) return;
    const original = shell.geometry;
    const paint = liveryFor(original, actor?.unitType || "cruiser");
    if (!paint) return;
    shell.geometry = paint;
    prewarmTrafficCrashDamage(shell);
    kit.liveryShell = shell;
    kit.originalShell = original;
  }

  function restorePatrolShell(kit) {
    if (kit.source) applyTrafficCrashDamage(kit.source, PRISTINE_DAMAGE);
    kit.damage.front = kit.damage.rear = kit.damage.left = kit.damage.right = -1;
    if (!kit.liveryShell) return;
    kit.liveryShell.geometry = kit.originalShell;
    prewarmTrafficCrashDamage(kit.liveryShell);
    kit.liveryShell = kit.originalShell = null;
  }

  function hideHalos(kit) {
    if (!kit.halos) return;
    for (const halo of kit.halos) {
      halo.visible = false;
      halo.material.opacity = 0;
    }
  }

  function removePatrol(kit) {
    restorePatrolShell(kit);
    if (kit.halos) {
      for (const halo of kit.halos) {
        halo.removeFromParent();
        halo.material.dispose();
      }
      kit.halos = null;
    }
    kit.root.removeFromParent();
    kit.stripe.geometry.dispose();
  }

  function attach(record, actor) {
    if (disposed || !record?.root || actor?.pursuitRole !== "police") return;
    const previous = patrols.get(actor.id);
    if (previous?.record === record) return;
    if (previous) removePatrol(previous);
    const root = new THREE.Group();
    root.name = `pursuit-patrol:${actor.id}`;
    root.visible = false;
    const housing = new THREE.Mesh(box, paints.casing);
    housing.name = "pursuit-lightbar-housing";
    housing.castShadow = false;
    const lenses = staticLenses.map(material => new THREE.Mesh(box, material));
    for (const [i, lens] of lenses.entries())
      lens.name = i ? "pursuit-lightbar-red" : "pursuit-lightbar-blue";
    const stripe = new THREE.Mesh(new THREE.BufferGeometry(), paints.trim);
    root.add(housing, ...lenses, stripe);
    layer.add(root);
    patrols.set(actor.id, { root, record, housing, centerMount: null, lenses, stripe, source: null, fitted: false,
      bank: patrolBank(actor.id), style: "legacy", liveryShell: null, originalShell: null, damage: { ...PRISTINE_DAMAGE, front: -1 },
      halos: world?.player ? createHaloSprites(actor.id) : null });
  }

  function syncRoads(current) {
    const roads = current.roads ?? null;
    activeShoulders.clear();
    for (const road of roads ?? EMPTY) {
      if (road.pursuitShoulder !== true || !positive(road.supportHeightM) ||
          !positive(road.width) || !finite(road.fixed) || !(road.max >= road.min)) continue;
      activeShoulders.add(road);
      let slab = shoulders.get(road);
      if (!slab) {
        const mesh = new THREE.Mesh(box, paints.shoulder);
        mesh.name = "pursuit-supported-shoulder";
        mesh.receiveShadow = true;
        layer.add(mesh);
        slab = { mesh, rect: null, axis: null, fixed: NaN, min: NaN, max: NaN, width: NaN };
        shoulders.set(road, slab);
      }
      if (slab.axis !== road.axis || slab.fixed !== road.fixed || slab.min !== road.min ||
          slab.max !== road.max || slab.width !== road.width) {
        slab.axis = road.axis; slab.fixed = road.fixed; slab.min = road.min;
        slab.max = road.max; slab.width = road.width;
        slab.rect = roadRect(road);
      }
      const r = slab.rect;
      slab.mesh.position.set((r.minX + r.maxX) / 2, ROAD_TOP + road.supportHeightM / 2,
        (r.minZ + r.maxZ) / 2);
      slab.mesh.scale.set(r.maxX - r.minX, road.supportHeightM, r.maxZ - r.minZ);
    }
    if (shoulders.size) {
      for (const [road, { mesh }] of shoulders) if (!activeShoulders.has(road)) {
        mesh.removeFromParent();
        shoulders.delete(road);
      }
    }
  }

  function syncBarriers(current) {
    const statics = current.statics ?? null;
    activeBarriers.clear();
    for (let i = 0; i < (statics?.length ?? 0); i++) {
      const site = statics[i];
      if (!site || site.kind !== "barrier" || !positive(site.width) || !positive(site.length) ||
          !finite(site.x) || !finite(site.z)) continue;
      activeBarriers.add(site.id);
      const isGtaRb = Boolean(site.gtaRoadblock);
      let root = barriers.get(site.id);
      if (!root) {
        root = new THREE.Group();
        root.name = `pursuit-barrier:${site.id}`;
        root.userData.gtaRoadblock = isGtaRb;
        const shell = new THREE.Mesh(box, isGtaRb ? paints.gtaRoadblock : paints.closure);
        shell.castShadow = shell.receiveShadow = true;
        root.add(shell, new THREE.Mesh(warningStripes, paints.reflector));
        applyCelHierarchy(root, PURSUIT_CEL_OPTIONS);
        layer.add(root);
        barriers.set(site.id, root);
      } else if (root.userData.gtaRoadblock !== isGtaRb) {
        root.userData.gtaRoadblock = isGtaRb;
        if (root.children[0]?.isMesh) {
          root.children[0].material = isGtaRb ? paints.gtaRoadblock : paints.closure;
        }
      }
      const height = positive(site.height) ? site.height : 0.65;
      const bElev = current.terrainElevationAt ? current.terrainElevationAt(site.x, site.z) : 0;
      root.position.set(site.x, ROAD_TOP + bElev + height / 2, site.z);
      root.rotation.y = site.heading ?? 0;
      root.scale.set(site.width, height, site.length);
    }
    if (barriers.size) {
      for (const [id, root] of barriers) if (!activeBarriers.has(id)) {
        root.removeFromParent();
        barriers.delete(id);
      }
    }
  }

  function syncContact(current) {
    const impact = current.pursuit?.metrics?.impact;
    const age = current.tick - impact?.tick;
    contact.visible = finite(impact?.x) && finite(impact?.z) && age >= 0 && age < 75;
    if (!contact.visible) return;
    let height = 0;
    for (const [road, { rect }] of shoulders)
      if (impact.x >= rect.minX && impact.x <= rect.maxX &&
          impact.z >= rect.minZ && impact.z <= rect.maxZ)
        height = Math.max(height, road.supportHeightM);
    const cElev = current.terrainElevationAt ? current.terrainElevationAt(impact.x, impact.z) : 0;
    contact.position.set(impact.x, ROAD_TOP + cElev + height + 0.014, impact.z);
  }

  function isPatrolWrecked(actor, current) {
    return Boolean(
      actor.pursuitWreck ||
      actor.wrecked ||
      (current.pursuit?.gta && actor.aiState === "WRECKED"),
    );
  }

  function updateBounceLights(current, tickNow, running) {
    redBounceLight.intensity = 0;
    blueBounceLight.intensity = 0;
    const player = current?.player;
    if (!running || !player) return;
    if (!redBounceLight.parent) layer.add(redBounceLight, blueBounceLight);
    const px = finite(player.x) ? player.x : 0;
    const pz = finite(player.z) ? player.z : 0;
    let near1 = null, near2 = null;
    for (const actor of current.actors ?? EMPTY) {
      if (actor.pursuitRole !== "police" || isPatrolWrecked(actor, current)) continue;
      const kit = patrols.get(actor.id);
      const resident = kit?.record?.root?.visible && kit.record.root.parent === scene
        ? kit.record.root
        : null;
      const ax = resident ? resident.position.x : actor.x;
      const az = resident ? resident.position.z : actor.z;
      const ay = resident
        ? resident.position.y
        : ROAD_TOP + (current.terrainElevationAt && finite(ax) && finite(az) ? current.terrainElevationAt(ax, az) : 0) + (actor.y ?? 0);
      const heading = resident ? resident.rotation.y : (actor.heading ?? 0);
      if (!finite(ax) || !finite(az)) continue;
      const dist = Math.hypot(ax - px, az - pz);
      if (!(dist < BOUNCE_LIGHT_RANGE_M)) continue;
      let candidate;
      if (!near1 || dist < near1.dist) {
        candidate = near1 === bounceA ? bounceB : bounceA;
        near2 = near1;
        near1 = candidate;
      } else if (!near2 || dist < near2.dist) {
        candidate = near1 === bounceA ? bounceB : bounceA;
        near2 = candidate;
      } else continue;
      candidate.x = ax; candidate.y = ay; candidate.z = az;
      candidate.heading = heading; candidate.dist = dist;
      candidate.bank = kit?.bank ?? patrolBank(actor.id);
    }
    if (!near1) return;
    const halfCycle = tickNow / LIGHTBAR_HOLD_TICKS;
    const u = halfCycle - Math.floor(halfCycle);
    const env = doubleFlashEnvelope(u);
    const side1 = (Math.floor(halfCycle) ^ near1.bank) & 1;
    const gain1 = bounceDistanceGain(near1.dist);
    if (near2) {
      const side2 = (Math.floor(halfCycle) ^ near2.bank) & 1;
      const gain2 = bounceDistanceGain(near2.dist);
      if (side1 === 1) {
        redBounceLight.position.set(near1.x, near1.y + BOUNCE_LIGHT_HEIGHT_M, near1.z);
        redBounceLight.intensity = gain1 * env;
        blueBounceLight.position.set(near2.x, near2.y + BOUNCE_LIGHT_HEIGHT_M, near2.z);
        blueBounceLight.intensity = side2 === 0 ? gain2 * env : Math.max(gain2 * 0.4, gain1 * 0.14);
      } else {
        blueBounceLight.position.set(near1.x, near1.y + BOUNCE_LIGHT_HEIGHT_M, near1.z);
        blueBounceLight.intensity = gain1 * env;
        redBounceLight.position.set(near2.x, near2.y + BOUNCE_LIGHT_HEIGHT_M, near2.z);
        redBounceLight.intensity = side2 === 1 ? gain2 * env : Math.max(gain2 * 0.4, gain1 * 0.14);
      }
    } else {
      const cosH = Math.cos(near1.heading), sinH = Math.sin(near1.heading);
      blueBounceLight.position.set(near1.x - cosH * 0.32, near1.y + BOUNCE_LIGHT_HEIGHT_M, near1.z + sinH * 0.32);
      redBounceLight.position.set(near1.x + cosH * 0.32, near1.y + BOUNCE_LIGHT_HEIGHT_M, near1.z - sinH * 0.32);
      if (side1 === 0) {
        blueBounceLight.intensity = gain1 * env;
        redBounceLight.intensity = gain1 * 0.12;
      } else {
        redBounceLight.intensity = gain1 * env;
        blueBounceLight.intensity = gain1 * 0.12;
      }
    }
    redBounceLight.updateMatrixWorld(true);
    blueBounceLight.updateMatrixWorld(true);
  }

  function update(current = world, alpha = 0) {
    if (disposed) return;
    syncRoads(current);
    syncBarriers(current);
    syncContact(current);
    survivalEffects?.update(current);
    const running = current.pursuit?.phase === "running";
    const subAlpha = finite(alpha) ? THREE.MathUtils.clamp(alpha, 0, 1) : 0;
    const tickNow = (current.tick ?? 0) + subAlpha;
    lastActiveHalos = 0;
    lastCrumpledPatrols = 0;
    updateBounceLights(current, tickNow, running);
    if (!patrols.size) return;
    const hasPlayer = Boolean(current?.player);
    const cinematic = Boolean(current.pursuit?.response);
    const rush = current.pursuit?.variant === "rush" && running;
    const style = cinematic ? "cinematic" : rush ? "rush" : "legacy";
    const halfCycle = tickNow / LIGHTBAR_HOLD_TICKS;
    const phase = Math.floor((current.tick ?? 0) / LIGHTBAR_HOLD_TICKS) & 1;
    const haloEnv = doubleFlashEnvelope(halfCycle - Math.floor(halfCycle));
    activePolice.clear();
    for (const actor of current.actors)
      if (actor.pursuitRole === "police") activePolice.set(actor.id, actor);
    for (const [id, kit] of patrols) {
      const actor = activePolice.get(id);
      if (!actor) {
        removePatrol(kit);
        patrols.delete(id);
        continue;
      }
      const { record, root } = kit;
      root.visible = false;
      if (!record.root.visible || record.root.parent !== scene) {
        hideHalos(kit);
        if (kit.source) {
          restorePatrolShell(kit);
          kit.source = null;
        }
        continue;
      }
      const source = record.visual?.visible ? record.visual : record.fallback;
      if (kit.source !== source || kit.style !== style) {
        restorePatrolShell(kit);
        kit.housing.geometry = cinematic ? (diffuser ??= diffuserProfile()) : box;
        if (kit.centerMount) kit.centerMount.geometry = kit.housing.geometry;
        for (const lens of kit.lenses) lens.geometry = kit.housing.geometry;
        kit.source = source;
        kit.style = style;
        if (source && cinematic) setPatrolShell(kit, source, actor);
        const savedRx = source ? source.rotation.x : 0;
        const savedRz = source ? source.rotation.z : 0;
        if (source && (savedRx || savedRz)) {
          source.rotation.x = 0;
          source.rotation.z = 0;
        }
        kit.fitted = Boolean(source && fitPatrolKit(kit, source, record.root, actor, style));
        if (source && (savedRx || savedRz)) {
          source.rotation.x = savedRx;
          source.rotation.z = savedRz;
          source.updateWorldMatrix(true, true);
        }
        if (!kit.fitted) restorePatrolShell(kit);
      }
      if (!kit.fitted) {
        hideHalos(kit);
        continue;
      }
      const wrecked = isPatrolWrecked(actor, current);
      if (source) {
        const hitSpec = getPatrolVisualDamage(actor);
        const healthLoss = positive(actor.maxHealth) && finite(actor.health)
          ? THREE.MathUtils.clamp((actor.maxHealth - actor.health) / actor.maxHealth, 0, 1)
          : 0;
        const q = (v) => (v <= 0.005 ? 0 : Math.round(v * 40) / 40);
        const frontDmg = q(Math.max(hitSpec?.front ?? 0, wrecked ? 0.72 : healthLoss * 0.65));
        const rearDmg = q(hitSpec?.rear ?? 0);
        const leftDmg = q(hitSpec?.left ?? 0);
        const rightDmg = q(hitSpec?.right ?? 0);
        const damage = kit.damage;
        if (damage.front !== frontDmg || damage.rear !== rearDmg || damage.left !== leftDmg ||
            damage.right !== rightDmg || damage.wrecked !== wrecked) {
          damage.front = frontDmg; damage.rear = rearDmg; damage.left = leftDmg;
          damage.right = rightDmg; damage.wrecked = wrecked;
          applyTrafficCrashDamage(source, damage);
        }
        if (frontDmg > 0.05 || rearDmg > 0.05 || leftDmg > 0.05 || rightDmg > 0.05 || wrecked) {
          lastCrumpledPatrols++;
        }
      }
      kit.housing.rotation.z = wrecked ? (kit.bank ? 0.22 : -0.22) : 0;
      if (kit.centerMount) {
        kit.centerMount.rotation.z = kit.housing.rotation.z;
        kit.centerMount.visible = !wrecked;
      }
      kit.lenses[0].rotation.z = kit.housing.rotation.z;
      kit.lenses[1].visible = !wrecked;
      const dim = wrecked || !running || current.tick % LIGHTBAR_HOLD_TICKS < 5;
      const gtaAppearance = current.pursuit?.gta ? (actor.aiState === "WRECKED" ? "wrecked"
        : actor.aiState === "ROADBLOCK" ? "roadblock" : actor.unitType) : null;
      if (root.userData.gtaAppearance !== gtaAppearance) {
        root.userData.gtaAppearance = gtaAppearance;
        const paint = gtaAppearance ? paints[`gta${gtaAppearance[0].toUpperCase()}${gtaAppearance.slice(1)}`] : null;
        kit.housing.material = paint ?? paints.casing;
        if (kit.centerMount) kit.centerMount.material = gtaAppearance === "wrecked" ? paints.gtaWrecked : paints.centerMount;
        kit.stripe.material = paint ?? paints.trim;
      }
      const lenses = gtaAppearance === "wrecked" ? wreckLenses
        : gtaAppearance === "roadblock" ? roadblockLenses
        : current.pursuit?.survival && !dim ? rushPalette()[phase ^ kit.bank]
        : cinematic ? cinematicPalette()[dim ? 2 : phase ^ kit.bank]
        : rush ? rushPalette()[phase ^ kit.bank] : staticLenses;
      if (kit.lenses[0].material !== lenses[0])
        for (let i = 0; i < lenses.length; i++) kit.lenses[i].material = lenses[i];
      root.position.copy(record.root.position);
      root.quaternion.copy(record.root.quaternion);
      if (record.rollRad || record.pitchRad) {
        tiltEuler.set(record.pitchRad || 0, 0, record.rollRad || 0);
        root.quaternion.multiply(tiltQuat.setFromEuler(tiltEuler));
      }
      root.scale.copy(record.root.scale);
      root.visible = true;

      if (hasPlayer && running && !wrecked && gtaAppearance !== "wrecked") {
        kit.halos ??= createHaloSprites(id);
        const activeSide = (phase ^ kit.bank) & 1;
        for (let i = 0; i < 2; i++) {
          const halo = kit.halos[i];
          haloPos.copy(kit.lenses[i].position)
            .multiply(root.scale)
            .applyQuaternion(root.quaternion)
            .add(root.position);
          haloPos.y += 0.06;
          halo.position.copy(haloPos);
          if (i === activeSide) {
            const s = 0.78 + 0.62 * haloEnv;
            halo.scale.set(s * 1.22, s * 0.86, 1);
            halo.material.opacity = 0.11 + 0.14 * haloEnv;
          } else {
            halo.scale.set(0.44, 0.31, 1);
            halo.material.opacity = 0.025 + 0.025 * (1 - haloEnv);
          }
          halo.visible = true;
          halo.updateMatrixWorld(true);
        }
        lastActiveHalos++;
      } else {
        hideHalos(kit);
      }
    }
  }

  function diagnostics() {
    return {
      bounceLightsActive: redBounceLight.intensity > 0 || blueBounceLight.intensity > 0,
      redIntensity: redBounceLight.intensity,
      blueIntensity: blueBounceLight.intensity,
      bounceDistance: redBounceLight.distance,
      bounceDecay: redBounceLight.decay,
      activePatrolHalos: lastActiveHalos,
      crumpledPatrols: lastCrumpledPatrols,
    };
  }

  function dispose() {
    if (disposed) return;
    disposed = true;
    redBounceLight.intensity = 0;
    blueBounceLight.intensity = 0;
    lastActiveHalos = 0;
    for (const kit of patrols.values()) removePatrol(kit);
    patrols.clear();
    for (const paint of patrolShells.values()) paint?.dispose();
    patrolShells.clear();
    activePolice.clear();
    barriers.clear();
    shoulders.clear();
    layer.removeFromParent();
    layer.clear();
    box.dispose();
    diffuser?.dispose();
    glowTexture?.dispose();
    glowTexture = null;
    warningStripes.dispose();
    contactCircle.dispose();
    for (const paint of Object.values(paints)) paint.dispose();
    survivalEffects?.dispose();
    prewarmHaloMat?.dispose();
    prewarmHaloMat = null;
    for (const pair of rushLenses ?? []) for (const lens of pair) lens.dispose();
    for (const lens of new Set(cinematicLenses?.flat())) lens.dispose();
  }

  let prewarmedDefaultShells = false;
  let prewarmHaloMat = null;
  const prewarmLiveryMaterials = new Set();
  function prewarmMaterials(targetGroup, metroModels = null) {
    if (disposed || !targetGroup) return () => {};
    survivalEffects ??= createSurvivalEffects(layer);
    const prevSurvVis = survivalEffects.layer.visible;
    const savedSurvCounts = [];
    survivalEffects.layer.visible = true;
    for (const b of survivalEffects.batches ?? EMPTY) {
      savedSurvCounts.push([b, b.count]);
      if (b.count === 0) b.count = 1;
    }
    if (metroModels?.acquire && !prewarmedDefaultShells) {
      prewarmedDefaultShells = true;
      for (const [kind, width, length, height] of [
        ["sedan", 1.9, 4.5, 1.47], ["taxi", 1.9, 4.5, 1.47], ["suv", 2.0, 4.7, 1.84],
        ["van", 2.05, 5.1, 2.05], ["pickup", 2.0, 5.0, 1.82], ["truck", 2.35, 6.2, 2.55],
      ]) prewarmActorShell({ kind, phase: 0, width, length, height }, metroModels);
    }
    // Keep prewarmHaloMat alive until pursuitView.dispose() so Three.js never evicts the compiled SpriteMaterial program!
    prewarmHaloMat ??= new THREE.SpriteMaterial({
      map: sharedGlowTexture(),
      color: 0x3b9eff,
      transparent: true,
      opacity: 0.5,
      blending: THREE.AdditiveBlending,
      depthWrite: false,
      toneMapped: false,
    });
    const haloSprite = new THREE.Sprite(prewarmHaloMat);
    targetGroup.add(haloSprite);
    const diffGeom = (diffuser ??= diffuserProfile());
    for (const mat of [
      paints.casing,
      paints.centerMount,
      paints.coolLens,
      paints.warmLens,
      paints.trim,
      paints.shoulder,
      paints.closure,
      paints.gtaPatrol,
      paints.gtaInterceptor,
      paints.gtaSwat,
      paints.gtaRoadblock,
      paints.gtaWrecked,
      ...rushPalette().flat(),
      ...new Set(cinematicPalette().flat()),
    ]) {
      const m1 = new THREE.Mesh(box, mat);
      m1.castShadow = false;
      m1.receiveShadow = false;
      const m2 = new THREE.Mesh(box, mat);
      m2.castShadow = true;
      m2.receiveShadow = true;
      const m3 = new THREE.Mesh(diffGeom, mat);
      m3.castShadow = true;
      m3.receiveShadow = true;
      targetGroup.add(m1, m2, m3);
    }
    const firstLiveryGeom = patrolShells.values().next().value ?? null;
    if (firstLiveryGeom && prewarmLiveryMaterials.size > 0) {
      for (const lMat of prewarmLiveryMaterials) {
        const lm1 = new THREE.Mesh(firstLiveryGeom, lMat);
        lm1.castShadow = false;
        lm1.receiveShadow = false;
        const lm2 = new THREE.Mesh(firstLiveryGeom, lMat);
        lm2.castShadow = true;
        lm2.receiveShadow = true;
        targetGroup.add(lm1, lm2);
      }
    }
    const refl = new THREE.Mesh(warningStripes, paints.reflector);
    const ring = new THREE.Mesh(contactCircle, paints.contact);
    targetGroup.add(refl, ring);
    return () => {
      for (const [b, cnt] of savedSurvCounts) b.count = cnt;
      if (survivalEffects) survivalEffects.layer.visible = prevSurvVis;
    };
  }

  function prewarmActorShell(actor, metroModels) {
    if (disposed || !actor || !metroModels?.acquire) return;
    try {
      const sample = metroModels.acquire(actor);
      const shell = sample?.visual?.getObjectByName?.("traffic-shell");
      if (shell?.isMesh && shell.geometry) {
        if (shell.material) prewarmLiveryMaterials.add(shell.material);
        liveryFor(shell.geometry, "cruiser");
        liveryFor(shell.geometry, "swat");
        if (!_patrolRoofMetricsCache.has(shell.geometry) && sample.visual) {
          const holder = new THREE.Group();
          holder.add(sample.visual);
          const measured = measurePatrolSourceMetrics(sample.visual, holder);
          if (measured) {
            _patrolRoofMetricsCache.set(shell.geometry, {
              size: measured.size,
              center: measured.center,
              minY: measured.bounds.min.y,
              roofTopY: measured.roofTopY,
            });
          }
          holder.remove(sample.visual);
        }
      }
      if (sample?.entry) metroModels.release(sample.entry);
    } catch {
      // ignore fallback mock models
    }
  }

  update();
  return { attach, update, dispose, diagnostics, prewarmMaterials, prewarmActorShell, appearance(root, current) {
    if (current.pursuit?.survival) survivalEffects ??= createSurvivalEffects(layer);
    survivalEffects?.appearance(root, current);
  } };
}
