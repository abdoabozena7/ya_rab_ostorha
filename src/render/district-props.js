import * as THREE from "three";
import { CEL_PALETTE, DRIVE_MATERIAL_PROFILES } from "./cel-art-direction.js";
import { applyCelHierarchy, applyCelMaterial } from "./cel-shader.js";

export const DISTRICT_SIGNAL_PALETTE = Object.freeze({
  housingAnthracite: 0x24272e,
  visorCharcoal: 0x1c1e24,
  postEspressoIron: 0x26211e,
  brassCollar: 0xd49c3d,
  plateIvoryEnamel: 0xf4ecdc,
  bollardOchre: CEL_PALETTE.curbTrafficOchre,
  lensRed: 0xe03b2f,
  lensAmber: 0xf0a830,
  lensGreen: 0x38b27a,
  lensOff: 0x22252b,
});

function siteSeed(id) {
  let h = 2166136261;
  for (const ch of String(id ?? "")) h = Math.imul(h ^ ch.charCodeAt(0), 16777619);
  return h >>> 0;
}

/**
 * Builds a clean low-poly Cairo street signal mast (#DRIVE aesthetic: matte espresso-iron
 * post, warm-ochre/ivory retro enamel backing rim, and crisp hooded signal lenses).
 */
export function createCairoTrafficSignalMesh({ activeLight = "green", height = 3.4 } = {}) {
  const group = new THREE.Group();
  group.name = "cairo-traffic-signal-assembly";
  const propSpec = { rimStrength: 0.08, creaseInk: 0.0, shadowDepth: 0.30 };
  const ironMat = applyCelMaterial(
    new THREE.MeshStandardMaterial({
      color: DISTRICT_SIGNAL_PALETTE.postEspressoIron,
      roughness: DRIVE_MATERIAL_PROFILES.prop.roughness,
      metalness: 0.18,
    }),
    propSpec,
  );
  const housingMat = applyCelMaterial(
    new THREE.MeshStandardMaterial({
      color: DISTRICT_SIGNAL_PALETTE.housingAnthracite,
      roughness: 0.72,
      metalness: 0.14,
    }),
    propSpec,
  );
  const brassMat = applyCelMaterial(
    new THREE.MeshStandardMaterial({
      color: DISTRICT_SIGNAL_PALETTE.brassCollar,
      roughness: 0.48,
      metalness: 0.32,
    }),
    propSpec,
  );
  const ivoryRimMat = applyCelMaterial(
    new THREE.MeshStandardMaterial({
      color: DISTRICT_SIGNAL_PALETTE.plateIvoryEnamel,
      roughness: 0.56,
      metalness: 0.06,
    }),
    propSpec,
  );

  const plinth = new THREE.Mesh(new THREE.CylinderGeometry(0.14, 0.17, 0.24, 8), ironMat);
  plinth.position.y = 0.12;
  const collar = new THREE.Mesh(new THREE.CylinderGeometry(0.11, 0.135, 0.08, 8), brassMat);
  collar.position.y = 0.28;
  const mastH = Math.max(1.8, height - 0.72);
  const mast = new THREE.Mesh(new THREE.CylinderGeometry(0.068, 0.085, mastH, 8), ironMat);
  mast.position.y = 0.32 + mastH * 0.5;
  const boxY = 0.32 + mastH + 0.18;
  const housing = new THREE.Mesh(new THREE.BoxGeometry(0.32, 0.86, 0.24), housingMat);
  housing.position.y = boxY;
  const enamelTrim = new THREE.Mesh(new THREE.BoxGeometry(0.43, 0.97, 0.018), ivoryRimMat);
  enamelTrim.position.set(0, boxY, -0.118);
  const backingPlate = new THREE.Mesh(new THREE.BoxGeometry(0.39, 0.93, 0.026), ironMat);
  backingPlate.position.set(0, boxY, -0.106);
  const finialCap = new THREE.Mesh(new THREE.BoxGeometry(0.35, 0.04, 0.26), brassMat);
  finialCap.position.set(0, boxY + 0.45, 0);
  group.add(plinth, collar, mast, housing, enamelTrim, backingPlate, finialCap);

  const specs = [
    ["red", DISTRICT_SIGNAL_PALETTE.lensRed, 0.25],
    ["amber", DISTRICT_SIGNAL_PALETTE.lensAmber, 0.0],
    ["green", DISTRICT_SIGNAL_PALETTE.lensGreen, -0.25],
  ];
  for (const [key, hex, dy] of specs) {
    const on = activeLight === key;
    const hood = new THREE.Mesh(
      new THREE.CylinderGeometry(0.095, 0.095, 0.09, 8, 1, true, -Math.PI * 0.55, Math.PI * 1.1),
      housingMat,
    );
    hood.rotation.x = Math.PI * 0.5;
    hood.position.set(0, boxY + dy + 0.015, 0.155);
    const lensMat = new THREE.MeshStandardMaterial({
      color: on ? hex : DISTRICT_SIGNAL_PALETTE.lensOff,
      emissive: on ? hex : 0x000000,
      emissiveIntensity: on ? 1.15 : 0.0,
      roughness: 0.26,
      metalness: 0.04,
    });
    const lens = new THREE.Mesh(new THREE.CylinderGeometry(0.082, 0.082, 0.03, 10), lensMat);
    lens.rotation.x = Math.PI * 0.5;
    lens.position.set(0, boxY + dy, 0.125);
    lens.name = `signal-lens-${key}`;
    group.add(hood, lens);
  }
  group.traverse((part) => {
    if (part.isMesh) part.castShadow = part.receiveShadow = true;
  });
  return group;
}

function fallbackVehicle(site, geometries, materials) {
  const root = new THREE.Group();
  root.name = `${site.id}-local-loading-silhouette`;
  const palette = CEL_PALETTE.trafficPaletteHex;
  const bodyHex = site.vehicleKind === "van"
    ? CEL_PALETTE.microbusWhiteEnamel
    : palette[siteSeed(site.id) % palette.length];
  const paintSpec = { rimStrength: 0.12, creaseInk: 0.0, shadowDepth: 0.30 };
  const trimSpec = { rimStrength: 0.06, creaseInk: 0.0, shadowDepth: 0.26 };
  const paint = applyCelMaterial(
    new THREE.MeshStandardMaterial({
      color: bodyHex,
      roughness: DRIVE_MATERIAL_PROFILES.trafficSatinPaint.roughness,
      metalness: DRIVE_MATERIAL_PROFILES.trafficSatinPaint.metalness,
    }),
    paintSpec,
  );
  const glazing = applyCelMaterial(
    new THREE.MeshStandardMaterial({
      color: CEL_PALETTE.vehicleGlazingDarkSlate,
      roughness: 0.28,
      metalness: 0.08,
    }),
    trimSpec,
  );
  const tireMat = applyCelMaterial(
    new THREE.MeshStandardMaterial({
      color: CEL_PALETTE.vehicleRubberTire,
      roughness: DRIVE_MATERIAL_PROFILES.matteTrim.roughness,
      metalness: 0.04,
    }),
    trimSpec,
  );
  const trimMat = applyCelMaterial(
    new THREE.MeshStandardMaterial({
      color: DISTRICT_SIGNAL_PALETTE.postEspressoIron,
      roughness: DRIVE_MATERIAL_PROFILES.matteTrim.roughness,
      metalness: 0.08,
    }),
    trimSpec,
  );
  const lampIvoryMat = applyCelMaterial(
    new THREE.MeshStandardMaterial({
      color: DISTRICT_SIGNAL_PALETTE.plateIvoryEnamel,
      roughness: 0.36,
      metalness: 0.06,
    }),
    trimSpec,
  );
  const lampRedMat = applyCelMaterial(
    new THREE.MeshStandardMaterial({
      color: CEL_PALETTE.vehicleTaillampSignalRed,
      roughness: 0.38,
      metalness: 0.06,
    }),
    trimSpec,
  );
  materials.add(paint); materials.add(glazing); materials.add(tireMat);
  materials.add(trimMat); materials.add(lampIvoryMat); materials.add(lampRedMat);
  const add = (geometry, material, x, y, z) => {
    geometries.add(geometry);
    const mesh = new THREE.Mesh(geometry, material);
    mesh.position.set(x, y, z); mesh.castShadow = mesh.receiveShadow = true;
    root.add(mesh); return mesh;
  };
  add(new THREE.BoxGeometry(site.width, site.height * 0.42, site.length * 0.98),
    paint, 0, site.height * 0.43, 0);
  add(new THREE.BoxGeometry(site.width * 0.91, site.height * 0.51, site.length * 0.64),
    paint, 0, site.height * 0.745, -site.length * 0.035);
  add(new THREE.BoxGeometry(site.width * 0.86, site.height * 0.24, site.length * 0.65),
    glazing, 0, site.height * 0.73, -site.length * 0.035);
  for (const zSign of [-1, 1]) {
    add(new THREE.BoxGeometry(site.width * 0.96, site.height * 0.11, 0.08),
      trimMat, 0, site.height * 0.27, zSign * (site.length * 0.5 - 0.04));
  }
  add(new THREE.BoxGeometry(site.width * 0.78, site.height * 0.09, 0.04),
    lampIvoryMat, 0, site.height * 0.43, site.length * 0.5 - 0.02);
  add(new THREE.BoxGeometry(site.width * 0.78, site.height * 0.09, 0.04),
    lampRedMat, 0, site.height * 0.44, -site.length * 0.5 + 0.02);
  const radius = site.height * 0.17, thickness = 0.13;
  for (const x of [-1, 1])
    for (const z of [-1, 1]) {
      const wheel = add(new THREE.CylinderGeometry(radius, radius, thickness, 10), tireMat,
        x * (site.width / 2 - thickness / 2), radius, z * site.length * 0.31);
      wheel.rotation.z = Math.PI / 2;
    }
  return root;
}

function matchRegisteredHull(visual, site) {
  visual.updateMatrixWorld(true);
  const bounds = new THREE.Box3().setFromObject(visual);
  const size = bounds.getSize(new THREE.Vector3());
  if (![size.x, size.y, size.z].every((n) => Number.isFinite(n) && n > 0))
    throw new Error(`Empty parked asset for ${site.id}`);
  visual.scale.multiply(new THREE.Vector3(site.width / size.x, site.height / size.y, site.length / size.z));
  visual.updateMatrixWorld(true);
  bounds.setFromObject(visual);
  const center = bounds.getCenter(new THREE.Vector3());
  visual.position.add(new THREE.Vector3(-center.x, -bounds.min.y, -center.z));
  visual.updateMatrixWorld(true);
  bounds.setFromObject(visual);
  return {
    minX: bounds.min.x, maxX: bounds.max.x, minZ: bounds.min.z, maxZ: bounds.max.z,
    widthM: bounds.max.x - bounds.min.x, lengthM: bounds.max.z - bounds.min.z,
    heightM: bounds.max.y - bounds.min.y,
    sideErrorM: Math.max(Math.abs(bounds.min.x + site.width / 2),
      Math.abs(bounds.max.x - site.width / 2), Math.abs(bounds.min.z + site.length / 2),
      Math.abs(bounds.max.z - site.length / 2)),
  };
}

/** Reuses the view's asset cache and clone/fit callbacks; never imports the view. */
export function createDistrictProps(world, { loadAsset, fit, assetFor } = {}) {
  const root = new THREE.Group();
  root.name = "egypt-registered-parked-props";
  root.userData.districtProps = true;
  const sites = world.environment === "egypt"
    ? (world.statics ?? []).filter((site) => site.kind === "parked-vehicle") : [];
  const diagnostics = {
    active: world.environment === "egypt", siteIds: sites.map((site) => site.id),
    loaded: 0, pending: sites.length, failed: [], bounds: [], disposed: false,
  };
  const geometries = new Set(), materials = new Set();
  const disposeFallback = (fallback) => {
    fallback.traverse((part) => {
      if (!part.isMesh) return;
      if (geometries.delete(part.geometry)) part.geometry.dispose();
      for (const material of Array.isArray(part.material) ? part.material : [part.material])
        if (materials.delete(material)) material.dispose();
    });
    fallback.removeFromParent();
  };
  const dispose = () => {
    if (diagnostics.disposed) return;
    diagnostics.disposed = true; root.removeFromParent(); root.clear();
    for (const geometry of geometries) geometry.dispose();
    for (const material of materials) material.dispose();
    geometries.clear(); materials.clear();
  };
  if (sites.length && (![loadAsset, fit, assetFor].every((callback) => typeof callback === "function")))
    throw new TypeError("District props require the existing asset, fit and assetFor callbacks");
  const jobs = sites.map((site) => {
    const group = new THREE.Group();
    group.name = site.id; group.userData.staticId = site.id;
    group.position.set(site.x, 0.12, site.z);
    group.rotation.y = site.heading ?? 0; root.add(group);
    const fallback = fallbackVehicle(site, geometries, materials);
    group.add(fallback);
    return Promise.resolve().then(async () => {
      const actor = { id: site.id, type: "vehicle", kind: site.vehicleKind, phase: 0 };
      const url = assetFor(actor, "egypt");
      const loaded = await loadAsset(url);
      if (diagnostics.disposed) return;
      const visual = fit(loaded.scene ?? loaded, site.width, site.length, site.height, true);
      visual.name = `${site.id}-registered-asset`;
      const measured = matchRegisteredHull(visual, site);
      if (measured.sideErrorM > 0.15) throw new Error(`Parked footprint mismatch for ${site.id}`);
      visual.traverse((part) => {
        if (part.isMesh) part.castShadow = part.receiveShadow = true;
      });
      applyCelHierarchy(visual, { rimStrength: 0.12, creaseInk: 0.0, shadowDepth: 0.30 });
      group.add(visual); disposeFallback(fallback);
      diagnostics.loaded++;
      diagnostics.bounds.push({ id: site.id, url, ...measured });
    }).catch((error) => {
      diagnostics.failed.push({ id: site.id, error: String(error.message ?? error) });
    }).finally(() => { diagnostics.pending--; });
  });
  const ready = Promise.all(jobs).then(() => diagnostics);
  return { root, diagnostics, dispose, ready };
}
