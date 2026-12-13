import * as THREE from "three";
import { CEL_PALETTE } from "./cel-art-direction.js";
import { CEL_GLOBAL_UNIFORMS } from "./cel-shader.js";

const SIGNAL_ORANGE_HEX = 0xe85d2a;
const RALLY_AMBER_HEX = CEL_PALETTE.egoTrajectoryAmber ?? 0xf0a830;
const WAYFINDING_SAGE_HEX = CEL_PALETTE.routeWayfindingSage ?? 0x38b29a;
const WARM_IVORY_HEX = 0xf6efe2;
const SKID_MATTE_RUBBER_HEX = 0x23252a;

const colors = {
  giant: RALLY_AMBER_HEX,
  ghost: WAYFINDING_SAGE_HEX,
  mine: SIGNAL_ORANGE_HEX,
  pulse: WAYFINDING_SAGE_HEX,
};
const burstAccents = [
  WARM_IVORY_HEX,
  RALLY_AMBER_HEX,
  SIGNAL_ORANGE_HEX,
  CEL_PALETTE.sparkGold ?? 0xffcf56,
];
const driveSmokeTones = [
  0xeae3d7,
  CEL_PALETTE.smokeComicLight ?? 0xe2dcd2,
  0x6e6a64,
  0x4a4845,
  CEL_PALETTE.smokeComicDarkNavy ?? 0x383d3b,
];
const noRaycast = () => {};
const reduced = typeof matchMedia === "function" ? matchMedia("(prefers-reduced-motion: reduce)") : null;
const pose = new THREE.Object3D();
const tint = new THREE.Color();
const band = new THREE.Vector3();

function createArcadeStarStreakGeometry() {
  const positions = [];
  const pushTri = (a, b, c) => {
    positions.push(a[0], a[1], a[2], b[0], b[1], b[2], c[0], c[1], c[2]);
  };
  const headZ = 0.55;
  const midZ = 0.12;
  const tailZ = -0.55;
  const r = 0.52;
  for (const [pPos, pNeg] of [
    [[r, 0, midZ], [-r, 0, midZ]],
    [[0, r, midZ], [0, -r, midZ]],
  ]) {
    const tip = [0, 0, headZ];
    const center = [0, 0, midZ];
    const tail = [0, 0, tailZ];
    pushTri(tip, pPos, center);
    pushTri(tip, center, pPos);
    pushTri(tip, center, pNeg);
    pushTri(tip, pNeg, center);
    pushTri(center, pPos, tail);
    pushTri(center, tail, pPos);
    pushTri(center, tail, pNeg);
    pushTri(center, pNeg, tail);
  }
  const geo = new THREE.BufferGeometry();
  geo.setAttribute("position", new THREE.Float32BufferAttribute(positions, 3));
  geo.computeVertexNormals();
  return geo;
}

function withSensorCleanDiscard(material, key) {
  material.customProgramCacheKey = () => key;
  material.onBeforeCompile = (shader) => {
    shader.uniforms.uCelSensorClean = CEL_GLOBAL_UNIFORMS.uCelSensorClean;
    shader.fragmentShader = shader.fragmentShader
      .replace("#include <common>", "#include <common>\nuniform float uCelSensorClean;")
      .replace("void main() {", "void main() {\n  if (uCelSensorClean > 0.5) discard;");
  };
  return material;
}

export function createSurvivalEffects(parent) {
  const layer = new THREE.Group();
  layer.name = "city-pursuit-effects";
  layer.raycast = noRaycast;
  parent.add(layer);
  const batches = [];
  function batch(geometry, material, count, name) {
    const mesh = new THREE.InstancedMesh(geometry, material, count);
    mesh.name = name;
    mesh.count = 0;
    mesh.frustumCulled = false;
    mesh.raycast = noRaycast;
    mesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
    pose.position.set(0, -50, 0);
    pose.rotation.set(0, 0, 0);
    pose.scale.set(0.001, 0.001, 0.001);
    pose.updateMatrix();
    mesh.setMatrixAt(0, pose.matrix);
    mesh.setColorAt(0, tint.setHex(0xffffff));
    mesh.instanceColor.setUsage(THREE.DynamicDrawUsage);
    mesh.userData.prewarmInstanceCount = 1;
    layer.add(mesh);
    batches.push(mesh);
    return mesh;
  }
  const marker = batch(
    new THREE.OctahedronGeometry(1),
    withSensorCleanDiscard(new THREE.MeshBasicMaterial({ toneMapped: true }), "surv-cel-marker"),
    16,
    "city-pickups-and-charges",
  );
  const ring = batch(
    new THREE.RingGeometry(0.82, 1, 32).rotateX(-Math.PI / 2),
    withSensorCleanDiscard(
      new THREE.MeshBasicMaterial({
        side: THREE.DoubleSide,
        toneMapped: true,
        transparent: true,
        opacity: 0.48,
        depthWrite: false,
      }),
      "surv-cel-ring",
    ),
    36,
    "city-power-rings",
  );
  const smoke = batch(
    new THREE.IcosahedronGeometry(1, 1),
    withSensorCleanDiscard(
      new THREE.MeshBasicMaterial({
        transparent: true,
        opacity: 0.62,
        depthWrite: false,
        toneMapped: true,
      }),
      "surv-cel-smoke",
    ),
    175,
    "city-wreck-smoke",
  );
  const spark = batch(
    createArcadeStarStreakGeometry(),
    withSensorCleanDiscard(
      new THREE.MeshBasicMaterial({
        toneMapped: false,
        transparent: true,
        opacity: 0.88,
        blending: THREE.AdditiveBlending,
        depthWrite: false,
      }),
      "surv-cel-spark",
    ),
    220,
    "city-contact-sparks",
  );
  const track = batch(
    new THREE.PlaneGeometry(1, 1).rotateX(-Math.PI / 2),
    withSensorCleanDiscard(
      new THREE.MeshBasicMaterial({
        depthWrite: false,
        polygonOffset: true,
        polygonOffsetFactor: -1,
        transparent: true,
        opacity: 0.34,
      }),
      "surv-cel-track",
    ),
    176,
    "city-skid-marks",
  );
  let state = null, lastTick = -1, last = null;
  const marks = [], ghostMaterials = new Map();
  function put(mesh, x, y, z, w, h, l, yaw, color) {
    if (mesh.count === mesh.instanceMatrix.count) return;
    pose.position.set(x, y, z);
    pose.rotation.set(0, yaw, 0);
    pose.scale.set(w, h, l);
    pose.updateMatrix();
    const i = mesh.count++;
    mesh.setMatrixAt(i, pose.matrix);
    mesh.setColorAt(i, tint.setHex(color));
  }
  function appearance(root, world) {
    const survival = world.pursuit?.survival, active = survival?.active?.kind;
    root.scale.setScalar(active === "giant" ? world.player.width / survival.footprint.width : 1);
    if (active === "ghost" && ghostMaterials.size === 0) {
      root.traverse(node => {
        if (!node.isMesh || !node.material) return;
        for (const material of Array.isArray(node.material) ? node.material : [node.material]) {
          if (ghostMaterials.has(material)) continue;
          ghostMaterials.set(material, [material.opacity, material.transparent, material.depthWrite]);
          material.opacity *= .47;
          material.transparent = true;
          material.depthWrite = false;
          material.needsUpdate = true;
        }
      });
    } else if (active !== "ghost" && ghostMaterials.size) restoreGhost();
  }
  function restoreGhost() {
    for (const [material, [opacity, transparent, depthWrite]] of ghostMaterials) {
      Object.assign(material, { opacity, transparent, depthWrite });
      material.needsUpdate = true;
    }
    ghostMaterials.clear();
  }
  function update(world) {
    const { pursuit, tick, player } = world, a = pursuit?.survival;
    const sensorClean = CEL_GLOBAL_UNIFORMS.uCelSensorClean.value > 0.5;
    const activeSurvival = Boolean(a && (pursuit.phase === "running" || pursuit.reviewUntilTick));
    layer.visible = activeSurvival && !sensorClean;
    if (state !== a || !activeSurvival) {
      state = a;
      marks.length = 0;
      last = null;
      lastTick = -1;
    }
    if (!layer.visible) return;
    const calm = reduced?.matches, time = tick / 60;
    for (const mesh of batches) mesh.count = 0;
    if (tick !== lastTick) {
      lastTick = tick;
      const { x, z, arcadeSlip } = player;
      if (pursuit.phase === "running" && Math.abs(arcadeSlip) > .073 && player.speed > 5) {
        if (last) {
          const length = Math.hypot(x - last.x, z - last.z);
          if (length < 1.7 && length > .08) marks.push({ x: (x + last.x) / 2, z: (z + last.z) / 2,
            yaw: Math.atan2(x - last.x, z - last.z), length, tick });
        }
        last = { x, z };
      } else last = null;
      while (marks.length > 86 || (marks[0] && marks[0].tick < tick - 220)) marks.shift();
    }
    for (const mark of marks) {
      band.set(Math.cos(mark.yaw), 0, -Math.sin(mark.yaw));
      for (const offset of [-.67, .67]) put(track, mark.x + band.x * offset, .136, mark.z + band.z * offset,
        .19, 1, mark.length + .17, mark.yaw, SKID_MATTE_RUBBER_HEX);
    }
    const p = a.pickup;
    if (p) {
      const y = 1.12 + (calm ? 0 : Math.sin(time * 4.2) * .16);
      const pulseScale = calm ? 1.18 : 1.14 + 0.10 * Math.sin(time * 5.2);
      const pickupColor = colors[p.kind] ?? RALLY_AMBER_HEX;
      put(ring, p.x, .17, p.z, pulseScale, 1, pulseScale, time * 1.1, pickupColor);
      put(ring, p.x, .175, p.z, pulseScale * 0.68, 1, pulseScale * 0.68, -time * 1.5, WARM_IVORY_HEX);
      put(marker, p.x, y, p.z, .58, .72, .58, calm ? .66 : time * 2.2, pickupColor);
      put(spark, p.x, y + .76, p.z, .20, .22, .20, calm ? Math.PI / 4 : -time * 2.8, WARM_IVORY_HEX);
    }
    for (const d of a.devices) {
      const pulse = d.kind === "pulse";
      const devColor = colors[d.kind] ?? SIGNAL_ORANGE_HEX;
      put(marker, d.x, .45, d.z, .38, .32, pulse ? 1.18 : .38, d.heading, devColor);
      if (pulse || tick >= d.armedAt) {
        const armWave = calm ? 0.72 : 0.68 + 0.12 * (0.5 + 0.5 * Math.sin(time * 7.5));
        put(ring, d.x, .16, d.z, armWave, 1, armWave, time * 1.8, devColor);
      }
    }
    if (a.active) {
      const actColor = colors[a.active.kind] ?? WAYFINDING_SAGE_HEX;
      const wScale = a.active.kind === "ghost" ? 1.28 : 1.52;
      put(ring, player.x, .154, player.z, wScale, 1, player.length * .50, player.heading, actColor);
    }
    for (const event of a.effects) {
      const age = (tick - event.tick) / 60;
      const evColor = colors[event.kind] ?? (event.type === "wreck" ? SIGNAL_ORANGE_HEX : RALLY_AMBER_HEX);
      if (event.type === "pickup" && age >= 0 && age < .34) {
        const ease = 1 - Math.pow(1 - age / 0.34, 3);
        const rad = 1.15 + ease * 2.45;
        put(ring, event.x, .157, event.z, rad, 1, rad, age * 3.2, evColor);
      }
      if (age < 0 || age > 1.3 || !["wreck", "impact", "burst"].includes(event.type)) continue;
      if (event.kind === "pedestrian-impact") continue;
      if (age < 0.34) {
        const burstEase = 1 - Math.pow(1 - age / 0.34, 3.0);
        const shockRad = (event.type === "burst" ? 1.4 : 1.05) + burstEase * (event.type === "burst" ? 3.2 : 2.2);
        put(ring, event.x, .162, event.z, shockRad, 1, shockRad, age * 2.6, evColor);
      }
      for (let i = 0; i < (calm ? 4 : 10); i++) {
        const yaw = i * 2.39996 + event.id * .61;
        const spread = age * (2.2 + (i % 5) * 1.38);
        const dx = Math.sin(yaw) * spread, dz = Math.cos(yaw) * spread;
        const size = .24 + age * .78;
        if (age < .34) {
          const width = Math.max(0.04, .22 - age * .44);
          const streakColor = colors[event.kind] ?? burstAccents[i % burstAccents.length];
          put(spark, event.x + dx, .52 + age * (8.2 - 8.8 * age), event.z + dz,
            width, width, width * 2.9, yaw, streakColor);
        }
        if (i % 2 === 0 && age >= .06) {
          const smokeHex = driveSmokeTones[(i + Math.floor(age * 6)) % driveSmokeTones.length];
          put(smoke, event.x + dx * .43 + age * .65, .60 + age * (2.45 + i * .04), event.z + dz * .43,
            size * 1.22, size * 0.98, size * 1.12, yaw + age * 1.2, smokeHex);
        }
      }
    }
    for (const mesh of batches) {
      mesh.instanceMatrix.needsUpdate = true;
      if (mesh.instanceColor) mesh.instanceColor.needsUpdate = true;
    }
  }
  function diagnostics() {
    return {
      visible: layer.visible,
      activeMarkers: marker.count,
      activeRings: ring.count,
      activeSmoke: smoke.count,
      activeSparks: spark.count,
      activeSkids: track.count,
    };
  }
  return {
    layer,
    batches,
    appearance,
    update,
    diagnostics,
    dispose() {
      restoreGhost();
      for (const mesh of batches) {
        mesh.geometry.dispose();
        mesh.material.dispose();
        mesh.dispose();
      }
      layer.removeFromParent().clear();
    },
  };
}
