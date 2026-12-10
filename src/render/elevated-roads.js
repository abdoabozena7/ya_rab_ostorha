import * as THREE from "three";
import { mergeGeometries } from "three/addons/utils/BufferGeometryUtils.js";
import { isDiagonalRoad, overlaps, pointOnRoad, roadFrame } from "../core/geometry.js";
import { avenueCrossings } from "../core/district-behavior.js";
import { addFlyoverHeight, FLYOVER_WALL, flyoverWallHeightAt } from "../core/city-flyover.js";
import { PLAYER_VEHICLE } from "../core/vehicle-spec.js";
import { CEL_PALETTE } from "./cel-art-direction.js";
import { applyCelMaterial } from "./cel-shader.js";

export const ROAD_TOP_OFFSET_M = 0.115;
export const ROAD_BOTTOM_OFFSET_M = 0.055;
export const PAVEMENT_TOP_OFFSET_M = 0.07;
export const PAVEMENT_SIDEWALK_MARGIN_M = 2.5;
export const MARKING_TOP_OFFSET_M = 0.1205;
export const RETAINING_BASE_Y_M = -0.06;
export const RETAINING_MIN_ELEV_M = 1.15;
export const ROAD_TILE_METRES = 2.5;
export const PAVEMENT_TILE_METRES = 1.8;

const CITY_V4_SURFACE_BASE = Object.freeze({
  road: 0xe8e4dc,
  pavement: CEL_PALETTE.sidewalkWarmSandstone,
  retaining: CEL_PALETTE.retainingWallTerracotta,
});

function evalCompiledHills(hills, x, z) {
  if (!Array.isArray(hills) || !hills.length || !Number.isFinite(x) || !Number.isFinite(z)) {
    return 0;
  }
  let elevationM = 0;
  for (let i = 0; i < hills.length; i++) {
    const hill = hills[i];
    const dx = x - hill.x;
    if (hill.boundX !== undefined && (dx <= -hill.boundX || dx >= hill.boundX)) continue;
    const dz = z - hill.z;
    if (hill.boundZ !== undefined && (dz <= -hill.boundZ || dz >= hill.boundZ)) continue;
    const cos = hill.cos ?? Math.cos(hill.angle ?? 0);
    const sin = hill.sin ?? Math.sin(hill.angle ?? 0);
    const invRx2 = hill.invRx2 ?? 1 / Math.max(1, (hill.rx ?? 50) ** 2);
    const invRz2 = hill.invRz2 ?? 1 / Math.max(1, (hill.rz ?? 50) ** 2);
    const lx = dx * cos + dz * sin;
    const lz = -dx * sin + dz * cos;
    const u = lx * lx * invRx2 + lz * lz * invRz2;
    if (u < 1) {
      const om = 1 - u;
      elevationM += (hill.heightM ?? 0) * om * om * om;
    }
  }
  return elevationM > 0 ? elevationM : 0;
}

export function resolveElevationFn(worldOrFn, options = {}) {
  const candidate =
    (typeof options?.elevationAt === "function" && options.elevationAt) ||
    (typeof worldOrFn === "function" && worldOrFn) ||
    (typeof worldOrFn?.terrainElevationAt === "function" &&
      ((x, z) => worldOrFn.terrainElevationAt(x, z))) ||
    (typeof worldOrFn?.elevationAt === "function" &&
      ((x, z) => worldOrFn.elevationAt(x, z))) ||
    (typeof worldOrFn?.groundElevationAt === "function" &&
      ((x, z) => worldOrFn.groundElevationAt(x, z))) ||
    (typeof worldOrFn?.terrainElevation === "function" &&
      ((x, z) => worldOrFn.terrainElevation(x, z))) ||
    (typeof worldOrFn?.terrain?.elevationAt === "function" &&
      ((x, z) => worldOrFn.terrain.elevationAt(x, z))) ||
    (typeof worldOrFn?.citySurfaces?.elevationAt === "function" &&
      ((x, z) => worldOrFn.citySurfaces.elevationAt(x, z))) ||
    (typeof worldOrFn?.city?.elevationAt === "function" &&
      ((x, z) => worldOrFn.city.elevationAt(x, z))) ||
    null;
  if (candidate) {
    return (x, z) => {
      const v = candidate(x, z);
      return Number.isFinite(v) ? v : 0;
    };
  }
  const terrainHills =
    options?.terrain?.hills ??
    worldOrFn?.terrain?.hills ??
    worldOrFn?.cityTerrain?.hills ??
    worldOrFn?.citySurfaces?.hills ??
    null;
  if (Array.isArray(terrainHills) && terrainHills.length > 0) {
    return (x, z) => evalCompiledHills(terrainHills, x, z);
  }
  return () => 0;
}

function extractRoadBasis(road) {
  if (isDiagonalRoad(road)) {
    const x2 = road.x2 ?? road.x1 + (road.ux ?? 0) * (road.length ?? 0);
    const z2 = road.z2 ?? road.z1 + (road.uz ?? 1) * (road.length ?? 0);
    const dx = x2 - road.x1;
    const dz = z2 - road.z1;
    const rawLen = road.length ?? Math.hypot(dx, dz);
    const length = Number.isFinite(rawLen) && rawLen > 0 ? rawLen : 0;
    let ux = road.ux ?? (length > 0 ? dx / length : 0);
    let uz = road.uz ?? (length > 0 ? dz / length : 1);
    const norm = Math.hypot(ux, uz) || 1;
    ux /= norm;
    uz /= norm;
    return {
      x1: road.x1,
      z1: road.z1,
      ux,
      uz,
      vx: uz,
      vz: -ux,
      length,
      heading: road.heading ?? Math.atan2(ux, uz),
      sOrigin: 0,
    };
  }
  if (road.axis === "z") {
    return {
      x1: road.fixed,
      z1: road.min,
      ux: 0,
      uz: 1,
      vx: 1,
      vz: 0,
      length: Math.max(0, road.max - road.min),
      heading: 0,
      sOrigin: road.min,
    };
  }
  return {
    x1: road.min,
    z1: road.fixed,
    ux: 1,
    uz: 0,
    vx: 0,
    vz: -1,
    length: Math.max(0, road.max - road.min),
    heading: Math.PI / 2,
    sOrigin: road.min,
  };
}

function pointOnDiagRoadLocal(p, road, margin = 0) {
  const basis = extractRoadBasis(road);
  const h = road.width / 2 - margin;
  if (h <= 0) return false;
  const dx = p.x - basis.x1;
  const dz = p.z - basis.z1;
  const along = dx * basis.ux + dz * basis.uz;
  if (along < -h || along > basis.length + h) return false;
  return Math.abs(dx * basis.vx + dz * basis.vz) <= h;
}

function pointOnAnyRoad(p, roads, margin = 0) {
  for (let i = 0; i < roads.length; i++) {
    const road = roads[i];
    if (isDiagonalRoad(road)) {
      if (pointOnRoad(p, [road], margin) || pointOnDiagRoadLocal(p, road, margin)) {
        return true;
      }
    } else if (pointOnRoad(p, [road], margin)) {
      return true;
    }
  }
  return false;
}

function diagAvenueCrossings(road, candidateRoads, allRoads = candidateRoads) {
  if (road.zone !== "avenue" || road.parkingBay) return [];
  const { length, ux, uz } = extractRoadBasis(road);
  const otherDriving = (candidateRoads ?? []).filter(
    (other) => other !== road && !other.parkingBay && !other.supportApron,
  );
  const blockers = (allRoads ?? []).filter(
    (other) => other !== road && (!other.parkingBay || other.supportApron),
  );
  const raw = [];
  for (const other of otherDriving) {
    const f = isDiagonalRoad(other)
      ? extractRoadBasis(other)
      : roadFrame(other);
    const det = -ux * f.uz + uz * f.ux;
    if (Math.abs(det) < 0.12) continue;
    const dx = f.x1 - road.x1;
    const dz = f.z1 - road.z1;
    const t = (-f.uz * dx + f.ux * dz) / det;
    const u = (-uz * dx + ux * dz) / det;
    if (
      t < -other.width / 2 ||
      t > length + other.width / 2 ||
      u < -road.width / 2 ||
      u > f.length + road.width / 2
    ) {
      continue;
    }
    const offset = Math.max(
      11.5,
      (other.width / 2 + (road.width / 2) * Math.abs(ux * f.ux + uz * f.uz)) /
        Math.abs(det) +
        2.4,
    );
    raw.push(t - offset, t + offset);
  }
  raw.sort((a, b) => a - b);
  const crossings = [];
  for (const along of raw) {
    if (along <= 8 || along >= length - 8) continue;
    if (crossings.some((prev) => Math.abs(prev - along) < 4.5)) continue;
    const p = { x: road.x1 + ux * along, z: road.z1 + uz * along };
    if (pointOnAnyRoad(p, blockers, -1.0)) continue;
    crossings.push(along);
  }
  return crossings;
}

function sampleBasisElev(basis, s, t, elev) {
  const x = basis.x1 + basis.ux * s + basis.vx * t;
  const z = basis.z1 + basis.uz * s + basis.vz * t;
  return elev(x, z);
}

function maxMidSagitta(basis, s0, s1, halfW, elev) {
  const sm = 0.5 * (s0 + s1);
  let maxErr = 0;
  for (const t of [-halfW, 0, halfW]) {
    const e0 = sampleBasisElev(basis, s0, t, elev);
    const e1 = sampleBasisElev(basis, s1, t, elev);
    const em = sampleBasisElev(basis, sm, t, elev);
    const err = Math.abs(em - 0.5 * (e0 + e1));
    if (err > maxErr) maxErr = err;
  }
  return maxErr;
}

function buildAdaptiveSGrid(basis, sMin, sMax, halfW, elev, options) {
  const totalSpan = Math.max(0.01, sMax - sMin);
  const flatStepM = Math.max(6, options?.flatStepM ?? 18);
  const slopedStepM = Math.max(2, options?.slopedStepM ?? 5.0);
  const sagittaTolM = Math.max(0.002, options?.sagittaTolM ?? 0.007);
  const probeCount = Math.max(1, Math.ceil(totalSpan / slopedStepM));
  const probes = new Float64Array(probeCount + 1);
  for (let k = 0; k <= probeCount; k++) {
    probes[k] = k === probeCount ? sMax : sMin + (totalSpan * k) / probeCount;
  }

  const stationElevated = new Uint8Array(probeCount + 1);
  let anyTerrain = false;
  let minElev = Infinity;
  let maxElev = -Infinity;

  for (let k = 0; k <= probeCount; k++) {
    const s = probes[k];
    const eL = sampleBasisElev(basis, s, -halfW, elev);
    const eC = sampleBasisElev(basis, s, 0, elev);
    const eR = sampleBasisElev(basis, s, halfW, elev);
    minElev = Math.min(minElev, eL, eC, eR);
    maxElev = Math.max(maxElev, eL, eC, eR);
    if (Math.abs(eL) > 1e-5 || Math.abs(eC) > 1e-5 || Math.abs(eR) > 1e-5) {
      stationElevated[k] = 1;
      anyTerrain = true;
    }
  }

  const intervalActive = new Uint8Array(probeCount);
  for (let k = 0; k < probeCount; k++) {
    if (stationElevated[k] || stationElevated[k + 1]) {
      intervalActive[k] = 1;
      continue;
    }
    const sm = 0.5 * (probes[k] + probes[k + 1]);
    const eL = sampleBasisElev(basis, sm, -halfW, elev);
    const eC = sampleBasisElev(basis, sm, 0, elev);
    const eR = sampleBasisElev(basis, sm, halfW, elev);
    minElev = Math.min(minElev, eL, eC, eR);
    maxElev = Math.max(maxElev, eL, eC, eR);
    if (Math.abs(eL) > 1e-5 || Math.abs(eC) > 1e-5 || Math.abs(eR) > 1e-5) {
      intervalActive[k] = 1;
      anyTerrain = true;
    }
  }

  if (!anyTerrain) {
    const flatCount = Math.max(1, Math.ceil(totalSpan / flatStepM));
    const sValues = new Float64Array(flatCount + 1);
    for (let i = 0; i <= flatCount; i++) {
      sValues[i] = i === flatCount ? sMax : sMin + (totalSpan * i) / flatCount;
    }
    return { sValues, anyTerrain: false, minElev: 0, maxElev: 0 };
  }

  const expanded = new Uint8Array(probeCount);
  for (let k = 0; k < probeCount; k++) {
    if (
      intervalActive[k] ||
      (k > 0 && intervalActive[k - 1]) ||
      (k + 1 < probeCount && intervalActive[k + 1])
    ) {
      expanded[k] = 1;
    }
  }

  const sList = [sMin];
  const pushRefined = (a, b, depth) => {
    const span = b - a;
    if (depth < 2 && span > 2.1 && maxMidSagitta(basis, a, b, halfW, elev) > sagittaTolM) {
      const mid = 0.5 * (a + b);
      pushRefined(a, mid, depth + 1);
      pushRefined(mid, b, depth + 1);
      return;
    }
    sList.push(b);
  };

  let k = 0;
  while (k < probeCount) {
    if (!expanded[k]) {
      const startS = probes[k];
      let endK = k + 1;
      while (
        endK < probeCount &&
        !expanded[endK] &&
        probes[endK + 1] - startS <= flatStepM + 1e-6
      ) {
        endK++;
      }
      sList.push(probes[endK]);
      k = endK;
    } else {
      pushRefined(probes[k], probes[k + 1], 0);
      k++;
    }
  }

  return {
    sValues: Float64Array.from(sList),
    anyTerrain: true,
    minElev,
    maxElev,
  };
}

function buildTValues(halfW, strips) {
  const count = Math.max(1, strips);
  const tValues = new Float64Array(count + 1);
  const width = halfW * 2;
  for (let j = 0; j <= count; j++) {
    tValues[j] = j === count ? halfW : -halfW + (width * j) / count;
  }
  return tValues;
}

function flyoverGrid(road, basis, sValues, tValues, flyover) {
  if (road !== flyover?.road && road !== flyover?.lowerRoad) return { sValues, tValues };
  const ordered = values => Float64Array.from([...values].sort((a, b) => a - b));
  if (road === flyover?.lowerRoad && tValues.at(-1) > road.width / 2) {
    // Keep an elevated sidewalk sample outside the lower asphalt from
    // interpolating a false rise across its outer lane.
    const halfRoad = road.width / 2;
    return { sValues, tValues: ordered(new Set([...tValues, -halfRoad, halfRoad])) };
  }
  if (road !== flyover?.road) return { sValues, tValues };
  const sections = new Set(sValues);
  const start = flyover.min - basis.sOrigin, end = flyover.max - basis.sOrigin;
  for (let s = start; s < end; s += 1.5) sections.add(s);
  sections.add(end);
  const lanes = new Set(tValues);
  const edge = flyover.halfDeck + flyover.edgeM, width = tValues.at(-1);
  for (const w of [flyover.halfDeck, edge]) if (w < width) {
    lanes.add(-w);
    lanes.add(w);
  }
  return { sValues: ordered(sections), tValues: ordered(lanes) };
}

function createIndexBuffer(indices, vertexCount) {
  const ArrayCtor = vertexCount > 65535 ? Uint32Array : Uint16Array;
  return new THREE.BufferAttribute(ArrayCtor.from(indices), 1);
}

function buildRibbonSlabGeometry({
  basis,
  sValues,
  tValues,
  topOffset,
  bottomFn,
  elev,
  tileMetres,
  roadLocalWidth = 0,
}) {
  const nS = sValues.length;
  const nT = tValues.length;
  const topVertCount = nS * nT;
  const sideVertCount = 2 * nS;
  const capVertCount = 2 * nT;
  const totalVerts = topVertCount + 2 * sideVertCount + 2 * capVertCount;
  const totalIndices =
    6 * (nS - 1) * (nT - 1) + 12 * (nS - 1) + 12 * (nT - 1);

  const positions = new Float32Array(totalVerts * 3);
  const uvs = new Float32Array(totalVerts * 2);
  const indices =
    totalVerts > 65535
      ? new Uint32Array(totalIndices)
      : new Uint16Array(totalIndices);

  const wxGrid = new Float64Array(topVertCount);
  const wzGrid = new Float64Array(topVertCount);
  const eGrid = new Float64Array(topVertCount);
  const yTopGrid = new Float64Array(topVertCount);

  let vCursor = 0;
  let iCursor = 0;

  const writeVertex = (x, y, z, u, v) => {
    const vIdx = vCursor++;
    const p3 = vIdx * 3;
    const u2 = vIdx * 2;
    positions[p3] = x;
    positions[p3 + 1] = y;
    positions[p3 + 2] = z;
    uvs[u2] = u;
    uvs[u2 + 1] = v;
    return vIdx;
  };

  // 1. Top surface grid (isolated from vertical skirts so top normals stay pure)
  const useLocalRoadUv = roadLocalWidth > 0;
  const invRoadSpan = useLocalRoadUv ? 1 / Math.max(6, roadLocalWidth) : 0;
  for (let i = 0; i < nS; i++) {
    const s = sValues[i];
    const vLocal = s / 16.0;
    for (let j = 0; j < nT; j++) {
      const t = tValues[j];
      const idx = i * nT + j;
      const wx = basis.x1 + basis.ux * s + basis.vx * t;
      const wz = basis.z1 + basis.uz * s + basis.vz * t;
      const e = elev(wx, wz);
      const yTop = topOffset + e;
      wxGrid[idx] = wx;
      wzGrid[idx] = wz;
      eGrid[idx] = e;
      yTopGrid[idx] = yTop;
      const uTop = useLocalRoadUv ? 0.5 + t * invRoadSpan : wx / tileMetres;
      const vTop = useLocalRoadUv ? vLocal : wz / tileMetres;
      writeVertex(wx, yTop, wz, uTop, vTop);
    }
  }

  for (let i = 0; i < nS - 1; i++) {
    const row0 = i * nT;
    const row1 = (i + 1) * nT;
    for (let j = 0; j < nT - 1; j++) {
      const v00 = row0 + j;
      const v10 = row1 + j;
      const v01 = row0 + j + 1;
      const v11 = row1 + j + 1;
      indices[iCursor++] = v00;
      indices[iCursor++] = v10;
      indices[iCursor++] = v11;
      indices[iCursor++] = v00;
      indices[iCursor++] = v11;
      indices[iCursor++] = v01;
    }
  }

  // 2. Right side skirt (j = nT - 1, outward +V)
  const rightBase = vCursor;
  for (let i = 0; i < nS; i++) {
    const idx = i * nT + (nT - 1);
    const wx = wxGrid[idx];
    const wz = wzGrid[idx];
    const yTop = yTopGrid[idx];
    const yBot = bottomFn(eGrid[idx], yTop);
    const u = sValues[i] / tileMetres;
    writeVertex(wx, yTop, wz, u, yTop / tileMetres);
    writeVertex(wx, yBot, wz, u, yBot / tileMetres);
  }
  for (let i = 0; i < nS - 1; i++) {
    const top0 = rightBase + i * 2;
    const bot0 = top0 + 1;
    const top1 = top0 + 2;
    const bot1 = top0 + 3;
    indices[iCursor++] = top0;
    indices[iCursor++] = top1;
    indices[iCursor++] = bot1;
    indices[iCursor++] = top0;
    indices[iCursor++] = bot1;
    indices[iCursor++] = bot0;
  }

  // 3. Left side skirt (j = 0, outward -V)
  const leftBase = vCursor;
  for (let i = 0; i < nS; i++) {
    const idx = i * nT;
    const wx = wxGrid[idx];
    const wz = wzGrid[idx];
    const yTop = yTopGrid[idx];
    const yBot = bottomFn(eGrid[idx], yTop);
    const u = sValues[i] / tileMetres;
    writeVertex(wx, yTop, wz, u, yTop / tileMetres);
    writeVertex(wx, yBot, wz, u, yBot / tileMetres);
  }
  for (let i = 0; i < nS - 1; i++) {
    const top0 = leftBase + i * 2;
    const bot0 = top0 + 1;
    const top1 = top0 + 2;
    const bot1 = top0 + 3;
    indices[iCursor++] = top0;
    indices[iCursor++] = bot1;
    indices[iCursor++] = top1;
    indices[iCursor++] = top0;
    indices[iCursor++] = bot0;
    indices[iCursor++] = bot1;
  }

  // 4. Front end cap (i = nS - 1, outward +U)
  const frontBase = vCursor;
  for (let j = 0; j < nT; j++) {
    const idx = (nS - 1) * nT + j;
    const wx = wxGrid[idx];
    const wz = wzGrid[idx];
    const yTop = yTopGrid[idx];
    const yBot = bottomFn(eGrid[idx], yTop);
    const u = tValues[j] / tileMetres;
    writeVertex(wx, yTop, wz, u, yTop / tileMetres);
    writeVertex(wx, yBot, wz, u, yBot / tileMetres);
  }
  for (let j = 0; j < nT - 1; j++) {
    const top0 = frontBase + j * 2;
    const bot0 = top0 + 1;
    const top1 = top0 + 2;
    const bot1 = top0 + 3;
    indices[iCursor++] = top0;
    indices[iCursor++] = bot0;
    indices[iCursor++] = bot1;
    indices[iCursor++] = top0;
    indices[iCursor++] = bot1;
    indices[iCursor++] = top1;
  }

  // 5. Back end cap (i = 0, outward -U)
  const backBase = vCursor;
  for (let j = 0; j < nT; j++) {
    const idx = j;
    const wx = wxGrid[idx];
    const wz = wzGrid[idx];
    const yTop = yTopGrid[idx];
    const yBot = bottomFn(eGrid[idx], yTop);
    const u = tValues[j] / tileMetres;
    writeVertex(wx, yTop, wz, u, yTop / tileMetres);
    writeVertex(wx, yBot, wz, u, yBot / tileMetres);
  }
  for (let j = 0; j < nT - 1; j++) {
    const top0 = backBase + j * 2;
    const bot0 = top0 + 1;
    const top1 = top0 + 2;
    const bot1 = top0 + 3;
    indices[iCursor++] = top0;
    indices[iCursor++] = top1;
    indices[iCursor++] = bot1;
    indices[iCursor++] = top0;
    indices[iCursor++] = bot1;
    indices[iCursor++] = bot0;
  }

  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute("position", new THREE.BufferAttribute(positions, 3));
  geometry.setAttribute("uv", new THREE.BufferAttribute(uvs, 2));
  geometry.setIndex(new THREE.BufferAttribute(indices, 1));
  geometry.computeVertexNormals();

  return {
    geometry,
    eGrid,
    triangles: indices.length / 3,
  };
}

function findIntervalIndex(values, target) {
  let lo = 0;
  let hi = values.length - 2;
  if (target <= values[0]) return 0;
  if (target >= values[hi + 1]) return hi;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (target < values[mid]) hi = mid - 1;
    else if (target > values[mid + 1]) lo = mid + 1;
    else return mid;
  }
  return Math.max(0, Math.min(values.length - 2, lo));
}

function evaluateRoadSurfaceMeshElev(surface, x, z) {
  const { basis, halfW, sMin, sMax, sValues, tValues, eGrid } = surface;
  const dx = x - basis.x1;
  const dz = z - basis.z1;
  const s = dx * basis.ux + dz * basis.uz;
  const t = dx * basis.vx + dz * basis.vz;
  if (s < sMin - 1e-4 || s > sMax + 1e-4 || Math.abs(t) > halfW + 1e-4) {
    return null;
  }
  const sc = Math.max(sMin, Math.min(sMax, s));
  const tc = Math.max(-halfW, Math.min(halfW, t));
  const i = findIntervalIndex(sValues, sc);
  const j = findIntervalIndex(tValues, tc);
  const ds = sValues[i + 1] - sValues[i];
  const dt = tValues[j + 1] - tValues[j];
  const u = ds > 1e-9 ? (sc - sValues[i]) / ds : 0;
  const v = dt > 1e-9 ? (tc - tValues[j]) / dt : 0;

  const nT = tValues.length;
  const e00 = eGrid[i * nT + j];
  const e10 = eGrid[(i + 1) * nT + j];
  const e01 = eGrid[i * nT + j + 1];
  const e11 = eGrid[(i + 1) * nT + j + 1];

  // Exact match to the (v00, v10, v11) and (v00, v11, v01) triangulation
  if (u >= v) {
    return e00 + u * (e10 - e00) + v * (e11 - e10);
  }
  return e00 + u * (e11 - e01) + v * (e01 - e00);
}

const DRIVE_DOUBLE_AMBER_HEX = 0xddd8cb;
const DRIVE_SHOULDER_IVORY_HEX = 0xe4dfd2;

function buildConformedMarking({
  roadSurface,
  allRoadSurfaces,
  sCenter,
  tCenter,
  markWidth,
  markLength,
  elev,
  cityStreetFinish,
  colorHex = null,
}) {
  const { basis, sValues, tValues } = roadSurface;
  const sStart = sCenter - markLength / 2;
  const sEnd = sCenter + markLength / 2;
  const halfW = markWidth / 2;

  const sSet = [sStart, sEnd];
  const subSegments = Math.max(4, Math.ceil(markLength / 2.2));
  for (let k = 1; k < subSegments; k++) {
    sSet.push(sStart + (markLength * k) / subSegments);
  }
  for (let i = 0; i < sValues.length; i++) {
    const sv = sValues[i];
    if (sv > sStart + 0.04 && sv < sEnd - 0.04) sSet.push(sv);
  }
  sSet.sort((a, b) => a - b);
  const markS = [sSet[0]];
  for (let i = 1; i < sSet.length; i++) {
    if (sSet[i] - markS[markS.length - 1] > 0.03) markS.push(sSet[i]);
  }
  markS[markS.length - 1] = sEnd;

  const tStart = tCenter - halfW;
  const tEnd = tCenter + halfW;
  const tSet = [tStart, tEnd];
  if (markWidth > 0.75) {
    const tSub = Math.max(2, Math.ceil(markWidth / 1.15));
    for (let k = 1; k < tSub; k++) {
      tSet.push(tStart + (markWidth * k) / tSub);
    }
    for (let j = 0; j < tValues.length; j++) {
      const tv = tValues[j];
      if (tv > tStart + 0.03 && tv < tEnd - 0.03) tSet.push(tv);
    }
    tSet.sort((a, b) => a - b);
  }
  const markT = [tSet[0]];
  for (let j = 1; j < tSet.length; j++) {
    if (tSet[j] - markT[markT.length - 1] > 0.025) markT.push(tSet[j]);
  }
  markT[markT.length - 1] = tEnd;

  const surfaceElevAt = (wx, wz) => {
    let best = elev(wx, wz);
    const own = evaluateRoadSurfaceMeshElev(roadSurface, wx, wz);
    if (own !== null && own > best) best = own;
    for (let i = 0; i < allRoadSurfaces.length; i++) {
      const other = allRoadSurfaces[i];
      if (other === roadSurface) continue;
      if (!roadSurface.isFlyoverRoad && other.isFlyoverRoad) continue;
      if (
        wx < other.minX ||
        wx > other.maxX ||
        wz < other.minZ ||
        wz > other.maxZ
      ) {
        continue;
      }
      const ov = evaluateRoadSurfaceMeshElev(other, wx, wz);
      if (ov !== null && ov > best) best = ov;
    }
    return best;
  };

  if (!cityStreetFinish) {
    const { geometry } = buildRibbonSlabGeometry({
      basis,
      sValues: Float64Array.from(markS),
      tValues: Float64Array.from(markT),
      topOffset: MARKING_TOP_OFFSET_M + 0.0025,
      bottomFn: (e) => MARKING_TOP_OFFSET_M - 0.0025 + e,
      elev: surfaceElevAt,
      tileMetres: 1.0,
    });
    return geometry;
  }

  const cx = basis.x1 + basis.ux * sCenter + basis.vx * tCenter;
  const cz = basis.z1 + basis.uz * sCenter + basis.vz * tCenter;
  const wear = (Math.abs(Math.floor(cx * 13 + cz * 17)) % 9) / 8;
  const isCrosswalkStripe = markWidth >= 0.3;
  const isAvenueCenter = !isCrosswalkStripe && roadSurface.road?.zone === "avenue";
  const baseMarkingHex =
    colorHex ??
    (isCrosswalkStripe
      ? DRIVE_SHOULDER_IVORY_HEX
      : isAvenueCenter
        ? DRIVE_DOUBLE_AMBER_HEX
        : CEL_PALETTE.laneMarkingGoldIvory);
  const baseColor = new THREE.Color(baseMarkingHex);

  const nRows = markS.length;
  const nCols = markT.length;
  const vertCount = nRows * nCols;
  const positions = new Float32Array(vertCount * 3);
  const uvs = new Float32Array(vertCount * 2);
  const colors = new Float32Array(vertCount * 3);
  const indices = new Uint16Array((nRows - 1) * (nCols - 1) * 6);

  for (let i = 0; i < nRows; i++) {
    const sVal = markS[i];
    for (let j = 0; j < nCols; j++) {
      const tVal = markT[j];
      const wx = basis.x1 + basis.ux * sVal + basis.vx * tVal;
      const wz = basis.z1 + basis.uz * sVal + basis.vz * tVal;
      const wy = MARKING_TOP_OFFSET_M + surfaceElevAt(wx, wz);
      // Subtle 0.80..0.96 longitudinal #DRIVE paint wear & wheel-track scuffing
      const waveA = 0.5 + 0.5 * Math.sin(wx * 0.21 + wz * 0.17 + wear * 3.7);
      const waveB = 0.5 + 0.5 * Math.cos(wx * 0.59 - wz * 0.51 + sVal * 0.33);
      const tireScuff = isCrosswalkStripe
        ? 0.34 *
          (Math.exp(-(((Math.abs(tVal) - 1.65) / 0.68) ** 2)) +
            Math.exp(-(((Math.abs(tVal) - 4.05) / 0.78) ** 2)))
        : 0;
      const wearMod =
        0.80 + 0.16 * Math.max(0, Math.min(1, 0.56 * waveA + 0.44 * waveB - tireScuff));
      const vIdx = i * nCols + j;
      positions[vIdx * 3] = wx;
      positions[vIdx * 3 + 1] = wy;
      positions[vIdx * 3 + 2] = wz;
      uvs[vIdx * 2] = wx;
      uvs[vIdx * 2 + 1] = wz;
      colors[vIdx * 3] = baseColor.r * wearMod;
      colors[vIdx * 3 + 1] = baseColor.g * wearMod;
      colors[vIdx * 3 + 2] = baseColor.b * wearMod;
    }
  }

  let idx = 0;
  for (let i = 0; i < nRows - 1; i++) {
    const r0 = i * nCols;
    const r1 = (i + 1) * nCols;
    for (let j = 0; j < nCols - 1; j++) {
      const v00 = r0 + j;
      const v01 = r0 + j + 1;
      const v10 = r1 + j;
      const v11 = r1 + j + 1;
      indices[idx++] = v00;
      indices[idx++] = v10;
      indices[idx++] = v11;
      indices[idx++] = v00;
      indices[idx++] = v11;
      indices[idx++] = v01;
    }
  }

  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute("position", new THREE.BufferAttribute(positions, 3));
  geometry.setAttribute("uv", new THREE.BufferAttribute(uvs, 2));
  geometry.setAttribute("color", new THREE.BufferAttribute(colors, 3));
  geometry.setIndex(new THREE.BufferAttribute(indices, 1));
  geometry.computeVertexNormals();
  return geometry;
}

function collectClearRoadMarkingSpans({
  basis,
  tProbe = 0,
  crossingsLocal,
  blockerRoads,
  endPadM = 3.2,
  crossPadM = 2.8,
  roadMarginM = -2.0,
  maxChunkM = 12.0,
}) {
  const sLo = endPadM;
  const sHi = basis.length - endPadM;
  if (sHi - sLo < 2.2) return [];

  const step = 0.5;
  const count = Math.max(2, Math.ceil((sHi - sLo) / step));
  const rawSpans = [];
  let openS = null;
  const pt = { x: 0, z: 0 };

  for (let k = 0; k <= count; k++) {
    const s = k === count ? sHi : sLo + ((sHi - sLo) * k) / count;
    let blocked = false;
    for (let c = 0; c < crossingsLocal.length; c++) {
      if (Math.abs(crossingsLocal[c] - s) < crossPadM) {
        blocked = true;
        break;
      }
    }
    if (!blocked && blockerRoads.length > 0) {
      pt.x = basis.x1 + basis.ux * s + basis.vx * tProbe;
      pt.z = basis.z1 + basis.uz * s + basis.vz * tProbe;
      if (pointOnAnyRoad(pt, blockerRoads, roadMarginM)) blocked = true;
    }
    if (!blocked) {
      if (openS === null) openS = s;
    } else if (openS !== null) {
      const prevS = k > 0 ? sLo + ((sHi - sLo) * (k - 1)) / count : openS;
      if (prevS - openS >= 2.2) rawSpans.push([openS, prevS]);
      openS = null;
    }
  }
  if (openS !== null && sHi - openS >= 2.2) {
    rawSpans.push([openS, sHi]);
  }

  const chunks = [];
  for (let i = 0; i < rawSpans.length; i++) {
    const [a, b] = rawSpans[i];
    const spanLen = b - a;
    const nChunks = Math.max(1, Math.ceil(spanLen / maxChunkM));
    for (let c = 0; c < nChunks; c++) {
      const c0 = a + (spanLen * c) / nChunks;
      const c1 = a + (spanLen * (c + 1)) / nChunks;
      if (c1 - c0 >= 1.6) chunks.push([c0, c1]);
    }
  }
  return chunks;
}

function buildRetainingSpanGeometry({
  basis,
  sValues,
  eGrid,
  nT,
  iStart,
  iEnd,
  pavementHalfW,
  tileMetres,
}) {
  const positions = [];
  const uvs = [];
  const indices = [];
  let vCount = 0;

  const addVert = (x, y, z, u, v) => {
    positions.push(x, y, z);
    uvs.push(u, v);
    return vCount++;
  };
  const addQuad = (a, b, c, d) => {
    indices.push(a, b, c, a, c, d);
  };

  const count = iEnd - iStart + 1;
  const rightTop = new Int32Array(count);
  const rightBot = new Int32Array(count);
  const leftTop = new Int32Array(count);
  const leftBot = new Int32Array(count);

  const topInsetW = Math.max(0.5, pavementHalfW - 0.16);
  const batterAt = (e) =>
    pavementHalfW + 0.08 + Math.min(0.34, Math.max(0, e) * 0.07);
  const topYAt = (e) =>
    Math.max(RETAINING_BASE_Y_M + 0.08, PAVEMENT_TOP_OFFSET_M + e - 0.11);

  // Right battered embankment wall (+V outward)
  for (let k = 0; k < count; k++) {
    const i = iStart + k;
    const s = sValues[i];
    const eR = eGrid[i * nT + (nT - 1)];
    const yT = topYAt(eR);
    const tB = batterAt(eR);
    const xT = basis.x1 + basis.ux * s + basis.vx * topInsetW;
    const zT = basis.z1 + basis.uz * s + basis.vz * topInsetW;
    const xB = basis.x1 + basis.ux * s + basis.vx * tB;
    const zB = basis.z1 + basis.uz * s + basis.vz * tB;
    const u = s / tileMetres;
    rightTop[k] = addVert(xT, yT, zT, u, yT / tileMetres);
    rightBot[k] = addVert(
      xB,
      RETAINING_BASE_Y_M,
      zB,
      u,
      RETAINING_BASE_Y_M / tileMetres,
    );
  }
  for (let k = 0; k < count - 1; k++) {
    addQuad(rightTop[k], rightTop[k + 1], rightBot[k + 1], rightBot[k]);
  }

  // Left battered embankment wall (-V outward)
  for (let k = 0; k < count; k++) {
    const i = iStart + k;
    const s = sValues[i];
    const eL = eGrid[i * nT];
    const yT = topYAt(eL);
    const tB = batterAt(eL);
    const xT = basis.x1 + basis.ux * s - basis.vx * topInsetW;
    const zT = basis.z1 + basis.uz * s - basis.vz * topInsetW;
    const xB = basis.x1 + basis.ux * s - basis.vx * tB;
    const zB = basis.z1 + basis.uz * s - basis.vz * tB;
    const u = s / tileMetres;
    leftTop[k] = addVert(xT, yT, zT, u, yT / tileMetres);
    leftBot[k] = addVert(
      xB,
      RETAINING_BASE_Y_M,
      zB,
      u,
      RETAINING_BASE_Y_M / tileMetres,
    );
  }
  for (let k = 0; k < count - 1; k++) {
    addQuad(leftTop[k], leftBot[k], leftBot[k + 1], leftTop[k + 1]);
  }

  // End bulkheads closing start (-U) and finish (+U) of the embankment span
  for (const [k, forward] of [
    [0, false],
    [count - 1, true],
  ]) {
    const i = iStart + k;
    const s = sValues[i];
    const eL = eGrid[i * nT];
    const eR = eGrid[i * nT + (nT - 1)];
    const yTL = topYAt(eL);
    const yTR = topYAt(eR);
    const tBL = batterAt(eL);
    const tBR = batterAt(eR);

    const lxT = basis.x1 + basis.ux * s - basis.vx * topInsetW;
    const lzT = basis.z1 + basis.uz * s - basis.vz * topInsetW;
    const rxT = basis.x1 + basis.ux * s + basis.vx * topInsetW;
    const rzT = basis.z1 + basis.uz * s + basis.vz * topInsetW;
    const lxB = basis.x1 + basis.ux * s - basis.vx * tBL;
    const lzB = basis.z1 + basis.uz * s - basis.vz * tBL;
    const rxB = basis.x1 + basis.ux * s + basis.vx * tBR;
    const rzB = basis.z1 + basis.uz * s + basis.vz * tBR;

    const vLT = addVert(lxT, yTL, lzT, -topInsetW / tileMetres, yTL / tileMetres);
    const vRT = addVert(rxT, yTR, rzT, topInsetW / tileMetres, yTR / tileMetres);
    const vLB = addVert(
      lxB,
      RETAINING_BASE_Y_M,
      lzB,
      -tBL / tileMetres,
      RETAINING_BASE_Y_M / tileMetres,
    );
    const vRB = addVert(
      rxB,
      RETAINING_BASE_Y_M,
      rzB,
      tBR / tileMetres,
      RETAINING_BASE_Y_M / tileMetres,
    );
    if (forward) addQuad(vLT, vLB, vRB, vRT);
    else addQuad(vLT, vRT, vRB, vLB);
  }

  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute(
    "position",
    new THREE.BufferAttribute(Float32Array.from(positions), 3),
  );
  geometry.setAttribute(
    "uv",
    new THREE.BufferAttribute(Float32Array.from(uvs), 2),
  );
  geometry.setIndex(createIndexBuffer(indices, vCount));
  geometry.computeVertexNormals();
  return { geometry, triangles: indices.length / 3 };
}

function buildButtressPierGeometry({
  basis,
  sCenter,
  pierLength,
  pavementHalfW,
  topElev,
  tileMetres,
}) {
  const halfLen = pierLength / 2;
  const sVals = Float64Array.from([sCenter - halfLen, sCenter + halfLen]);
  const outerW = pavementHalfW + 0.24 + Math.min(0.28, topElev * 0.06);
  const tVals = Float64Array.from([-outerW, outerW]);
  const topY = Math.max(
    RETAINING_BASE_Y_M + 0.12,
    PAVEMENT_TOP_OFFSET_M + topElev - 0.15,
  );
  return buildRibbonSlabGeometry({
    basis,
    sValues: sVals,
    tValues: tVals,
    topOffset: topY,
    bottomFn: () => RETAINING_BASE_Y_M,
    elev: () => 0,
    tileMetres,
  });
}

function computeSurfaceBounds(basis, sMin, sMax, halfW) {
  let minX = Infinity;
  let maxX = -Infinity;
  let minZ = Infinity;
  let maxZ = -Infinity;
  for (const s of [sMin, sMax]) {
    for (const t of [-halfW, halfW]) {
      const x = basis.x1 + basis.ux * s + basis.vx * t;
      const z = basis.z1 + basis.uz * s + basis.vz * t;
      if (x < minX) minX = x;
      if (x > maxX) maxX = x;
      if (z < minZ) minZ = z;
      if (z > maxZ) maxZ = z;
    }
  }
  return { minX, maxX, minZ, maxZ };
}

export function buildTerrainRoadParts(
  roadsInput,
  drivingRoadsInput = null,
  elevationAtInput = null,
  optionsInput = {},
) {
  let roads = roadsInput;
  let drivingRoads = drivingRoadsInput;
  let elevationAt = elevationAtInput;
  let options = optionsInput ?? {};

  const rawOpts =
    !Array.isArray(roadsInput) && roadsInput && typeof roadsInput === "object"
      ? drivingRoadsInput && typeof drivingRoadsInput === "object" && !Array.isArray(drivingRoadsInput)
        ? drivingRoadsInput
        : optionsInput
      : typeof drivingRoadsInput === "function"
        ? elevationAtInput && typeof elevationAtInput === "object"
          ? elevationAtInput
          : optionsInput
        : optionsInput;
  const useRoadLocalUv =
    rawOpts?.roadLocalUv ??
    (!Array.isArray(roadsInput) ||
      "flyover" in (rawOpts ?? {}) ||
      "environment" in (rawOpts ?? {}));

  if (!Array.isArray(roads) && roads && typeof roads === "object") {
    const world = roads;
    options =
      drivingRoads && typeof drivingRoads === "object" && !Array.isArray(drivingRoads)
        ? drivingRoads
        : options;
    roads = world.roads ?? [];
    drivingRoads = world.drivingRoads ?? roads;
    elevationAt = resolveElevationFn(world, options);
  } else if (typeof drivingRoads === "function") {
    options =
      elevationAt && typeof elevationAt === "object" ? elevationAt : options;
    elevationAt = drivingRoads;
    drivingRoads = roads;
  }

  roads = Array.isArray(roads) ? roads : [];
  drivingRoads = Array.isArray(drivingRoads) ? drivingRoads : roads;
  const elev = resolveElevationFn(elevationAt, options);

  const metro = options.metro ?? true;
  const environment = options.environment ?? (metro ? "metro" : "city");
  const cityStreetFinish = options.cityStreetFinish ?? true;
  const retainingThresholdM =
    options.retainingThresholdM ?? RETAINING_MIN_ELEV_M;
  const flyover = options.flyover;
  const isFlyoverRoad = (road) =>
    Boolean(flyover && (road === flyover.road || (flyover.road?.id && road?.id === flyover.road.id)));
  const groundElev = flyover
    ? (x, z) => elev(x, z) - addFlyoverHeight(flyover, x, z)
    : elev;

  const pavementParts = [];
  const roadParts = [];
  const markingParts = [];
  const retainingParts = [];
  const roadSurfaces = [];

  let totalTriangles = 0;
  let roadSegments = 0;
  let pavementSegments = 0;

  // 1. Build adaptive 3D sidewalk / pavement slabs + Cairo overpass retaining walls
  for (const road of roads) {
    const roadElev = isFlyoverRoad(road) ? elev : groundElev;
    const basis = extractRoadBasis(road);
    const pavementHalfW = road.width / 2 + PAVEMENT_SIDEWALK_MARGIN_M;
    const sMin = -pavementHalfW;
    const sMax = basis.length + pavementHalfW;
    const sGrid = buildAdaptiveSGrid(
      basis,
      sMin,
      sMax,
      pavementHalfW,
      roadElev,
      options,
    );
    const lateralStrips = !sGrid.anyTerrain
      ? 1
      : pavementHalfW * 2 >= 15
        ? 4
        : 3;
    const grid = flyoverGrid(road, basis, sGrid.sValues, buildTValues(pavementHalfW, lateralStrips), flyover);

    const minBaseSkirtY = -0.08 + Math.min(0, sGrid.minElev);
    const pavementSlab = buildRibbonSlabGeometry({
      basis,
      ...grid,
      topOffset: PAVEMENT_TOP_OFFSET_M,
      bottomFn: (e) =>
        !isFlyoverRoad(road) && e >= retainingThresholdM + 0.1
          ? e - 0.24
          : Math.min(minBaseSkirtY, e - 0.16),
      elev: roadElev,
      tileMetres: PAVEMENT_TILE_METRES,
    });
    pavementParts.push(pavementSlab.geometry);
    pavementSegments += grid.sValues.length - 1;
    totalTriangles += pavementSlab.triangles;

    // Emit retaining embankment side aprons (+ flyover piers when !flyover) when rising >= 1.15 m
    if (road !== flyover?.road && !isFlyoverRoad(road) && sGrid.maxElev >= retainingThresholdM) {
      const nS = sGrid.sValues.length;
      const nT = grid.tValues.length;
      let seg = 0;
      while (seg < nS - 1) {
        const segMax = (idx) =>
          Math.max(
            pavementSlab.eGrid[idx * nT],
            pavementSlab.eGrid[idx * nT + (nT - 1)],
            pavementSlab.eGrid[(idx + 1) * nT],
            pavementSlab.eGrid[(idx + 1) * nT + (nT - 1)],
          );
        if (segMax(seg) < retainingThresholdM) {
          seg++;
          continue;
        }
        const spanStart = seg;
        while (seg + 1 < nS - 1 && segMax(seg + 1) >= retainingThresholdM) {
          seg++;
        }
        const spanEnd = seg + 1;
        const wall = buildRetainingSpanGeometry({
          basis,
          sValues: sGrid.sValues,
          eGrid: pavementSlab.eGrid,
          nT,
          iStart: spanStart,
          iEnd: spanEnd,
          pavementHalfW,
          tileMetres: PAVEMENT_TILE_METRES,
        });
        retainingParts.push(wall.geometry);
        totalTriangles += wall.triangles;

        // Concrete flyover piers spaced every ~16 m along elevated bridge stretches (skip on natural terrain hills)
        if (!flyover) {
          const sSpanStart = sGrid.sValues[spanStart];
          const sSpanEnd = sGrid.sValues[spanEnd];
          const spanLen = sSpanEnd - sSpanStart;
          if (spanLen >= 4.0) {
            const otherRoads = roads.filter((other) => other !== road);
            const pierStep = 16;
            const firstPier =
              spanLen < pierStep ? 0.5 * (sSpanStart + sSpanEnd) : sSpanStart + 6;
            for (let sp = firstPier; sp <= sSpanEnd - 2.0; sp += pierStep) {
              const eL = sampleBasisElev(basis, sp, -pavementHalfW, elev);
              const eR = sampleBasisElev(basis, sp, pavementHalfW, elev);
              const pierElev = Math.min(eL, eR);
              if (pierElev < retainingThresholdM + 0.15) continue;
              const px = basis.x1 + basis.ux * sp;
              const pz = basis.z1 + basis.uz * sp;
              if (otherRoads.length && pointOnAnyRoad({ x: px, z: pz }, otherRoads, -2.0)) {
                continue;
              }
              const pier = buildButtressPierGeometry({
                basis,
                sCenter: sp,
                pierLength: 1.35,
                pavementHalfW,
                topElev: pierElev,
                tileMetres: PAVEMENT_TILE_METRES,
              });
              retainingParts.push(pier.geometry);
              totalTriangles += pier.triangles;
              if (spanLen < pierStep) break;
            }
          }
        }
        seg++;
      }
    }
  }

  for (const wall of options.flyoverWalls ?? []) {
    const ux = flyover.frame.ux, uz = flyover.frame.uz;
    const length = wall.length;
    const basis = { x1: wall.x - ux * length / 2, z1: wall.z - uz * length / 2,
      ux, uz, vx: uz, vz: -ux };
    const count = Math.ceil(length / 1.5);
    const slab = buildRibbonSlabGeometry({
      basis,
      sValues: Float64Array.from({ length: count + 1 }, (_, i) => length * i / count),
      tValues: [-wall.width / 2, wall.width / 2],
      topOffset: PLAYER_VEHICLE.roadHeightM,
      bottomFn: () => RETAINING_BASE_Y_M,
      elev: x => flyoverWallHeightAt(flyover, x),
      tileMetres: PAVEMENT_TILE_METRES,
    });
    retainingParts.push(slab.geometry);
    totalTriangles += slab.triangles;
  }

  // 2. Build adaptive 3D asphalt road slabs (with cross-camber strips on avenues)
  for (const road of roads) {
    const roadIsFlyover = isFlyoverRoad(road);
    const roadElev = roadIsFlyover ? elev : groundElev;
    const basis = extractRoadBasis(road);
    const halfW = road.width / 2;
    const sMin = -halfW;
    const sMax = basis.length + halfW;
    const sGrid = buildAdaptiveSGrid(basis, sMin, sMax, halfW, roadElev, options);
    const lateralStrips = !sGrid.anyTerrain
      ? 1
      : road.width >= 11
        ? 3
        : road.width >= 5.5
          ? 2
          : 1;
    const grid = flyoverGrid(road, basis, sGrid.sValues, buildTValues(halfW, lateralStrips), flyover);

    const roadSlab = buildRibbonSlabGeometry({
      basis,
      ...grid,
      topOffset: ROAD_TOP_OFFSET_M,
      bottomFn: (e) => ROAD_BOTTOM_OFFSET_M + e,
      elev: roadElev,
      tileMetres: ROAD_TILE_METRES,
      roadLocalWidth: useRoadLocalUv ? road.width : 0,
    });
    roadParts.push(roadSlab.geometry);
    roadSegments += grid.sValues.length - 1;
    totalTriangles += roadSlab.triangles;

    const bounds = computeSurfaceBounds(basis, sMin, sMax, halfW);
    roadSurfaces.push({
      road,
      isFlyoverRoad: roadIsFlyover,
      basis,
      halfW,
      sMin,
      sMax,
      ...grid,
      eGrid: roadSlab.eGrid,
      ...bounds,
    });
  }

  // 3. Build slope-conformed #DRIVE lane markings, double-amber centerlines, ivory shoulders, stop bars & crosswalks
  // Process orthogonal avenues first by width, then diagonal avenues, then collectors so primary junction throats
  // claim clean crosswalk clearance and acute/multi-way intersecting roads never overlap into zebra checkerboards.
  const markingOrder = roadSurfaces
    .map((_, idx) => idx)
    .sort((ia, ib) => {
      const a = roadSurfaces[ia].road;
      const b = roadSurfaces[ib].road;
      const rankA = (a.zone === "avenue" ? 0 : 2) + (isDiagonalRoad(a) ? 1 : 0);
      const rankB = (b.zone === "avenue" ? 0 : 2) + (isDiagonalRoad(b) ? 1 : 0);
      if (rankA !== rankB) return rankA - rankB;
      return (b.width ?? 0) - (a.width ?? 0) || ia - ib;
    });
  const placedCrosswalks = [];
  const placedStopBars = [];
  const probePt = { x: 0, z: 0 };

  for (let orderIdx = 0; orderIdx < markingOrder.length; orderIdx++) {
    const rIdx = markingOrder[orderIdx];
    const roadSurface = roadSurfaces[rIdx];
    const { road, basis } = roadSurface;
    const markElev = roadSurface.isFlyoverRoad ? elev : groundElev;
    if (road.parkingBay || road.supportApron) continue;

    const isDiag = isDiagonalRoad(road);
    const rawCrossings = metro
      ? isDiag
        ? diagAvenueCrossings(road, drivingRoads, roads)
        : avenueCrossings(road, drivingRoads)
      : [];
    const candidateCrossingsLocal = (
      isDiag ? rawCrossings : rawCrossings.map((along) => along - basis.sOrigin)
    )
      .slice()
      .sort((a, b) => a - b);

    const otherDrivingBlockers = drivingRoads.filter(
      (other) =>
        other !== road &&
        !other.parkingBay &&
        !other.supportApron &&
        Boolean(isFlyoverRoad(other)) === roadSurface.isFlyoverRoad,
    );
    const otherCenterBlockers = roads.filter(
      (other) =>
        other !== road &&
        (!other.parkingBay || other.supportApron) &&
        (isDiag || other.axis !== road.axis),
    );
    const otherShoulderBlockers = roads.filter((other) => other !== road);

    const halfRoadW = road.width / 2;
    const crosswalkLateralSamples = [
      -halfRoadW + 0.65,
      -halfRoadW * 0.5,
      0,
      halfRoadW * 0.5,
      halfRoadW - 0.65,
    ];
    const isCrosswalkClearAt = (sCand, acceptedSameRoad) => {
      if (sCand <= 6.2 || sCand >= basis.length - 6.2) return false;
      for (let i = 0; i < acceptedSameRoad.length; i++) {
        if (Math.abs(acceptedSameRoad[i] - sCand) < 9.0) return false;
      }
      for (const ds of [-1.2, 0, 1.2]) {
        const sSample = sCand + ds;
        for (let k = 0; k < crosswalkLateralSamples.length; k++) {
          const tSample = crosswalkLateralSamples[k];
          probePt.x = basis.x1 + basis.ux * sSample + basis.vx * tSample;
          probePt.z = basis.z1 + basis.uz * sSample + basis.vz * tSample;
          if (pointOnAnyRoad(probePt, otherDrivingBlockers, -0.45)) return false;
        }
      }
      const candBox = {
        x: basis.x1 + basis.ux * sCand,
        z: basis.z1 + basis.uz * sCand,
        width: road.width + 0.8,
        length: 3.6,
        heading: basis.heading,
      };
      for (let i = 0; i < placedCrosswalks.length; i++) {
        const prev = placedCrosswalks[i];
        if (prev.flyover !== roadSurface.isFlyoverRoad) continue;
        if (overlaps(candBox, prev, 0.9)) return false;
      }
      return true;
    };

    const crossingsLocal = [];
    const throatCrossingsLocal = [...candidateCrossingsLocal];
    for (let cIdx = 0; cIdx < candidateCrossingsLocal.length; cIdx++) {
      const sRaw = candidateCrossingsLocal[cIdx];
      let chosenS = null;
      if (isCrosswalkClearAt(sRaw, crossingsLocal)) {
        chosenS = sRaw;
      } else {
        // At skewed/diagonal junctions, nudge the crosswalk back from the intersection throat if clear
        probePt.x = basis.x1 + basis.ux * (sRaw + 4.5);
        probePt.z = basis.z1 + basis.uz * (sRaw + 4.5);
        const plusBlocked = pointOnAnyRoad(probePt, otherDrivingBlockers, -1.5);
        probePt.x = basis.x1 + basis.ux * (sRaw - 4.5);
        probePt.z = basis.z1 + basis.uz * (sRaw - 4.5);
        const minusBlocked = pointOnAnyRoad(probePt, otherDrivingBlockers, -1.5);
        const awaySign = plusBlocked && !minusBlocked ? -1 : !plusBlocked && minusBlocked ? 1 : 0;
        const dirs = awaySign !== 0 ? [awaySign] : [-1, 1];
        for (let d = 0; d < dirs.length && chosenS === null; d++) {
          for (const stepBack of [2.6, 5.2, 7.8]) {
            const sNudged = sRaw + dirs[d] * stepBack;
            if (isCrosswalkClearAt(sNudged, crossingsLocal)) {
              chosenS = sNudged;
              break;
            }
          }
        }
      }
      if (chosenS !== null) {
        crossingsLocal.push(chosenS);
        if (Math.abs(chosenS - sRaw) > 0.5) {
          throatCrossingsLocal.push(chosenS, 0.5 * (chosenS + sRaw));
        }
        placedCrosswalks.push({
          x: basis.x1 + basis.ux * chosenS,
          z: basis.z1 + basis.uz * chosenS,
          width: road.width + 0.8,
          length: 3.6,
          heading: basis.heading,
          flyover: roadSurface.isFlyoverRoad,
        });
      }
    }
    crossingsLocal.sort((a, b) => a - b);

    // 3A. Deduplicated Zebra crosswalks + crisp #DRIVE transverse approach stop bars
    const vertical = road.axis === "z";
    for (const sCross of crossingsLocal) {
      for (
        let offset = -road.width / 2 + 0.75;
        offset < road.width / 2 - 0.3;
        offset += 0.95
      ) {
        const tCross = isDiag || vertical ? offset : -offset;
        markingParts.push(
          buildConformedMarking({
            roadSurface,
            allRoadSurfaces: roadSurfaces,
            sCenter: sCross,
            tCenter: tCross,
            markWidth: 0.46,
            markLength: 2.2,
            elev: markElev,
            cityStreetFinish,
            colorHex: DRIVE_SHOULDER_IVORY_HEX,
          }),
        );
      }

      if (cityStreetFinish && road.width >= 8.0) {
        const innerStopT = 0.32;
        const outerStopT = Math.max(innerStopT + 0.6, road.width / 2 - 0.78);
        const stopSpanW = outerStopT - innerStopT;
        const stopMidT = 0.5 * (innerStopT + outerStopT);
        for (const [sSign, tSign] of [
          [-1, 1],
          [1, -1],
        ]) {
          const sStop = sCross + sSign * 2.05;
          if (sStop <= 3.2 || sStop >= basis.length - 3.2) continue;
          // Only emit on the genuine approach side (facing away from the junction), never inside the junction throat!
          probePt.x = basis.x1 + basis.ux * (sCross - sSign * 4.8);
          probePt.z = basis.z1 + basis.uz * (sCross - sSign * 4.8);
          const oppNearJunction = pointOnAnyRoad(probePt, otherDrivingBlockers, -4.8);
          probePt.x = basis.x1 + basis.ux * (sCross + sSign * 4.8);
          probePt.z = basis.z1 + basis.uz * (sCross + sSign * 4.8);
          const sameNearJunction = pointOnAnyRoad(probePt, otherDrivingBlockers, -4.8);
          if (sameNearJunction && !oppNearJunction) continue;

          let stopBlocked = false;
          for (const tCheck of [innerStopT, stopMidT, outerStopT]) {
            probePt.x = basis.x1 + basis.ux * sStop + basis.vx * (tSign * tCheck);
            probePt.z = basis.z1 + basis.uz * sStop + basis.vz * (tSign * tCheck);
            if (
              pointOnAnyRoad(probePt, otherCenterBlockers, -1.6) ||
              pointOnAnyRoad(probePt, otherDrivingBlockers, -1.8)
            ) {
              stopBlocked = true;
              break;
            }
          }
          if (stopBlocked) continue;
          if (
            crossingsLocal.some(
              (otherS) => otherS !== sCross && Math.abs(otherS - sStop) < 3.2,
            )
          ) {
            continue;
          }
          const stopBox = {
            x: basis.x1 + basis.ux * sStop + basis.vx * (tSign * stopMidT),
            z: basis.z1 + basis.uz * sStop + basis.vz * (tSign * stopMidT),
            width: stopSpanW,
            length: 0.44,
            heading: basis.heading,
            flyover: roadSurface.isFlyoverRoad,
          };
          if (
            placedCrosswalks.some(
              (cw) =>
                cw.flyover === stopBox.flyover &&
                cw.heading !== stopBox.heading &&
                overlaps(stopBox, cw, 0.5),
            ) ||
            placedStopBars.some(
              (sb) => sb.flyover === stopBox.flyover && overlaps(stopBox, sb, 0.5),
            )
          ) {
            continue;
          }
          placedStopBars.push(stopBox);
          markingParts.push(
            buildConformedMarking({
              roadSurface,
              allRoadSurfaces: roadSurfaces,
              sCenter: sStop,
              tCenter: tSign * stopMidT,
              markWidth: stopSpanW,
              markLength: 0.36,
              elev: markElev,
              cityStreetFinish,
              colorHex: DRIVE_SHOULDER_IVORY_HEX,
            }),
          );
        }
      }
    }

    // Legacy 3D solid-box marking fallback when !cityStreetFinish
    if (!cityStreetFinish) {
      if (
        !road.sideStreet &&
        road.marking !== "none" &&
        !((environment === "egypt" || metro) && road.marking !== "center")
      ) {
        for (let s = 4; s < basis.length - 4; s += 9) {
          const p = {
            x: basis.x1 + basis.ux * s,
            z: basis.z1 + basis.uz * s,
          };
          if (
            pointOnAnyRoad(p, otherCenterBlockers, -2) ||
            crossingsLocal.some((sc) => Math.abs(sc - s) < 3.5)
          ) {
            continue;
          }
          markingParts.push(
            buildConformedMarking({
              roadSurface,
              allRoadSurfaces: roadSurfaces,
              sCenter: s,
              tCenter: 0,
              markWidth: isDiag ? 0.12 : 0.11,
              markLength: 2.8,
              elev: markElev,
              cityStreetFinish: false,
            }),
          );
        }
      }
      continue;
    }

    // 3B. Continuous parallel double-amber centerlines on avenues (or amber center dashes on narrow collectors)
    const hasCenterMark =
      !road.sideStreet &&
      road.marking !== "none" &&
      !((environment === "egypt" || metro) && road.marking !== "center");
    const isAvenueRoad = road.zone === "avenue" || (hasCenterMark && road.width >= 10.0);

    if (hasCenterMark && isAvenueRoad) {
      const centerSpans = collectClearRoadMarkingSpans({
        basis,
        tProbe: 0,
        crossingsLocal: throatCrossingsLocal,
        blockerRoads: otherCenterBlockers,
        endPadM: 3.4,
        crossPadM: 2.8,
        roadMarginM: -2.0,
        maxChunkM: 12.0,
      });
      for (let i = 0; i < centerSpans.length; i++) {
        const [s0, s1] = centerSpans[i];
        if (roadSurface.isFlyoverRoad) {
          const sMid = 0.5 * (s0 + s1);
          markingParts.push(
            buildConformedMarking({
              roadSurface,
              allRoadSurfaces: roadSurfaces,
              sCenter: sMid,
              tCenter: 0,
              markWidth: 0.13,
              markLength: s1 - s0,
              elev: markElev,
              cityStreetFinish: true,
              colorHex: DRIVE_DOUBLE_AMBER_HEX,
            }),
          );
        } else {
          for (let sd = s0 + 2.0; sd <= s1 - 1.8; sd += 8.4) {
            markingParts.push(
              buildConformedMarking({
                roadSurface,
                allRoadSurfaces: roadSurfaces,
                sCenter: sd,
                tCenter: 0,
                markWidth: 0.12,
                markLength: 3.1,
                elev: markElev,
                cityStreetFinish: true,
                colorHex: DRIVE_DOUBLE_AMBER_HEX,
              }),
            );
          }
        }
      }

      // 3C. Dashed warm-ivory lane dividers on wide multi-lane avenues
      if (road.width >= 12.0) {
        const laneDivT = 0.5 * (0.20 + (road.width / 2 - 0.68));
        for (let i = 0; i < centerSpans.length; i++) {
          const [s0, s1] = centerSpans[i];
          for (let sd = s0 + 2.2; sd <= s1 - 2.0; sd += 8.2) {
            for (const sideSign of [-1, 1]) {
              markingParts.push(
                buildConformedMarking({
                  roadSurface,
                  allRoadSurfaces: roadSurfaces,
                  sCenter: sd,
                  tCenter: sideSign * laneDivT,
                  markWidth: 0.10,
                  markLength: 2.6,
                  elev: markElev,
                  cityStreetFinish: true,
                  colorHex: DRIVE_SHOULDER_IVORY_HEX,
                }),
              );
            }
          }
        }
      }
    } else if (hasCenterMark) {
      for (let s = 4; s < basis.length - 4; s += 8.5) {
        const p = {
          x: basis.x1 + basis.ux * s,
          z: basis.z1 + basis.uz * s,
        };
        if (
          pointOnAnyRoad(p, otherCenterBlockers, -2) ||
          crossingsLocal.some((sc) => Math.abs(sc - s) < 3.2)
        ) {
          continue;
        }
        markingParts.push(
          buildConformedMarking({
            roadSurface,
            allRoadSurfaces: roadSurfaces,
            sCenter: s,
            tCenter: 0,
            markWidth: 0.11,
            markLength: 2.8,
            elev: markElev,
            cityStreetFinish: true,
            colorHex: DRIVE_DOUBLE_AMBER_HEX,
          }),
        );
      }
    }

    // 3D. Crisp #DRIVE warm-ivory shoulder edge lines near curbs
    if (!road.sideStreet && road.width >= 9.0) {
      const shoulderAbsT = road.width / 2 - 0.68;
      for (const sideSign of [-1, 1]) {
        const tShoulder = sideSign * shoulderAbsT;
        const shoulderSpans = collectClearRoadMarkingSpans({
          basis,
          tProbe: tShoulder,
          crossingsLocal: throatCrossingsLocal,
          blockerRoads: otherShoulderBlockers,
          endPadM: 3.6,
          crossPadM: 2.8,
          roadMarginM: -1.4,
          maxChunkM: 12.0,
        });
        for (let i = 0; i < shoulderSpans.length; i++) {
          const [s0, s1] = shoulderSpans[i];
          markingParts.push(
            buildConformedMarking({
              roadSurface,
              allRoadSurfaces: roadSurfaces,
              sCenter: 0.5 * (s0 + s1),
              tCenter: tShoulder,
              markWidth: 0.11,
              markLength: s1 - s0,
              elev: markElev,
              cityStreetFinish: true,
              colorHex: DRIVE_SHOULDER_IVORY_HEX,
            }),
          );
        }
      }
    }
  }

  const sampleRoadElevationAt = (x, z) => {
    let best = null;
    for (let i = 0; i < roadSurfaces.length; i++) {
      const surf = roadSurfaces[i];
      if (x < surf.minX || x > surf.maxX || z < surf.minZ || z > surf.maxZ) {
        continue;
      }
      const v = evaluateRoadSurfaceMeshElev(surf, x, z);
      if (v !== null && (best === null || v > best)) best = v;
    }
    return best ?? elev(x, z);
  };

  return {
    pavementParts,
    roadParts,
    markingParts,
    retainingParts,
    roadSurfaces,
    sampleRoadElevationAt,
    diagnostics: {
      roadCount: roads.length,
      roadSegments,
      pavementSegments,
      markingCount: markingParts.length,
      retainingCount: retainingParts.length,
      triangles: totalTriangles,
      totalTriangles,
    },
  };
}

function assembleMergedMesh(
  parts,
  color,
  { vertexColors = false, castShadow = false, roughness = 0.88, metalness = 0.01, name = "", celSpec } = {},
) {
  if (!parts.length) return null;
  const merged = mergeGeometries(parts);
  for (const part of parts) part.dispose();
  if (!merged) throw new Error(`Unable to assemble merged surface${name ? ` (${name})` : ""}`);
  const mat = applyCelMaterial(
    new THREE.MeshStandardMaterial({
      color,
      roughness,
      metalness,
      vertexColors,
    }),
    celSpec ?? { broadSurface: true, rimStrength: 0.0, creaseInk: 0.0, shadowDepth: 0.32 },
  );
  const mesh = new THREE.Mesh(merged, mat);
  if (name) mesh.name = name;
  mesh.userData.owned = true;
  mesh.receiveShadow = true;
  mesh.castShadow = castShadow;
  return mesh;
}

export function buildElevatedRoadMeshes(world, options = {}) {
  const roads = options.roads ?? world?.roads ?? [];
  const drivingRoads = options.drivingRoads ?? world?.drivingRoads ?? roads;
  const environment = options.environment ?? world?.environment ?? "metro";
  const metro = options.metro ?? environment === "metro";
  const cityStreetFinish =
    options.cityStreetFinish ??
    (environment === "metro" && (world?.config?.cityVersion ?? 5) >= 4);
  const elev = resolveElevationFn(world, options);

  const built = buildTerrainRoadParts(roads, drivingRoads, elev, {
    ...options,
    flyover: world?.terrain?.flyover,
    flyoverWalls: world?.statics?.filter(body => body.kind === FLYOVER_WALL),
    metro,
    environment,
    cityStreetFinish,
  });

  const pavementMesh = assembleMergedMesh(
    built.pavementParts,
    cityStreetFinish ? CITY_V4_SURFACE_BASE.pavement : CEL_PALETTE.sidewalkWarmSandstone,
    {
      name: "road-pavement",
      roughness: 0.85,
      metalness: 0.01,
      celSpec: { broadSurface: true, rimStrength: 0.0, creaseInk: 0.0, shadowDepth: 0.34 },
    },
  );
  const retainingMesh = assembleMergedMesh(
    built.retainingParts,
    cityStreetFinish ? CITY_V4_SURFACE_BASE.retaining : 0xc99672,
    {
      castShadow: true,
      name: "road-retaining-walls",
      roughness: 0.84,
      metalness: 0.01,
      celSpec: { broadSurface: true, rimStrength: 0.02, creaseInk: 0.0, shadowDepth: 0.38 },
    },
  );
  const roadMesh = assembleMergedMesh(
    built.roadParts,
    cityStreetFinish ? CITY_V4_SURFACE_BASE.road : CEL_PALETTE.asphaltDeepNavySlate,
    {
      name: "road-asphalt",
      roughness: 0.88,
      metalness: 0.02,
      celSpec: { broadSurface: true, rimStrength: 0.0, creaseInk: 0.0, shadowDepth: 0.30 },
    },
  );
  const markingsMesh = assembleMergedMesh(
    built.markingParts,
    cityStreetFinish ? 0xffffff : CEL_PALETTE.laneMarkingGoldIvory,
    {
      vertexColors: cityStreetFinish,
      castShadow: !cityStreetFinish,
      name: "road-markings",
      roughness: 0.82,
      metalness: 0.0,
      celSpec: { broadSurface: true, rimStrength: 0.0, creaseInk: 0.0, shadowDepth: 0.22 },
    },
  );

  const meshes = [pavementMesh, retainingMesh, roadMesh, markingsMesh].filter(
    Boolean,
  );
  if (options.scene) {
    for (const mesh of meshes) options.scene.add(mesh);
  }
  if (options.surfaces) {
    if (pavementMesh) options.surfaces.pavement?.push(pavementMesh);
    if (retainingMesh) options.surfaces.pavement?.push(retainingMesh);
    if (roadMesh) options.surfaces.road?.push(roadMesh);
  }

  let disposed = false;
  return {
    pavement: pavementMesh,
    road: roadMesh,
    markings: markingsMesh,
    retaining: retainingMesh,
    pavementMesh,
    roadMesh,
    markingsMesh,
    retainingMesh,
    meshes,
    sampleRoadElevationAt: built.sampleRoadElevationAt,
    diagnostics: built.diagnostics,
    dispose() {
      if (disposed) return;
      disposed = true;
      for (const mesh of meshes) {
        mesh.removeFromParent();
        mesh.geometry.dispose();
        mesh.material.dispose();
      }
    },
  };
}

export const createElevatedRoadMeshes = buildElevatedRoadMeshes;

