import * as THREE from "three";
import { roadRect } from "../core/geometry.js";
import {
  CAIRO_ROAD_BY_ID, CAIRO_ROADS_AR, fnv1a32, mulberry32, resolveCairoDistrict,
} from "../core/cairo-districts.js";
import { collectGrandUrbanInfillSites } from "./egypt-streets.js";

/**
 * Authentic Egyptian street storytelling for the Grand Metro City: sagging overhead cable bundles, warm festoon bulb
 * strings and laundry lines over narrow streets, enamel street-name plates at junction corners, prefab sidewalk
 * clusters (ahwa with seated patrons, shisha coals and a flickering TV, baladi bakery with an oven mouth and queue,
 * tyre workshop, 24h pharmacy cross, kiosk) and three neighbourhood-mosque minarets glowing mosque-green. Everything
 * is merged into <= 6 draw calls, stays outside every carriageway/crosswalk/static body, is visual-only and is hidden
 * in clean sensor passes.
 */
export const STORYTELLING_LIMITS = Object.freeze({ maxDrawCalls: 8, maxTriangles: 32000, maxAnchors: 128 });

// Group caps add up to 29,500 triangles, so the 32,000 limit can never be exceeded.
const CAPS = { plates: 800, props: 16800, cables: 7000, bulbs: 1600, glow: 2400, flicker: 900 };
const hash = (value) => fnv1a32(value);
const rngFor = (seed) => mulberry32(fnv1a32(seed));
const unit = (n) => {
  let s = Math.imul((n + 1) | 0, 0x9e3779b1) ^ 0x85ebca6b;
  s = Math.imul(s ^ (s >>> 15), 0x2c1b3c6d);
  s = Math.imul(s ^ (s >>> 12), 0x297a2d39);
  return ((s ^ (s >>> 15)) >>> 0) / 4294967296;
};
const DISTRICT_PRIORITY = {
  "historic-quarter": 1, "talaat-corridor": 0.9, "tahrir-plaza": 0.9, "khan-bazaar": 0.85,
  "citadel-approach": 0.85, "ramses-approach": 0.5, "qasr-west": 0.35, "garden-south": 0.3,
};
const ALL_DISTRICTS = Object.keys(DISTRICT_PRIORITY);
const CLUSTERS = [
  { id: "pharmacy", count: 14, size: [1.0, 0.3], districts: ALL_DISTRICTS },
  { id: "ahwa", count: 18, size: [3.6, 1.25],
    districts: ["historic-quarter", "khan-bazaar", "citadel-approach", "ramses-approach", "talaat-corridor", "tahrir-plaza"] },
  { id: "bakery", count: 12, size: [3.0, 1.2],
    districts: ["historic-quarter", "khan-bazaar", "citadel-approach", "ramses-approach", "garden-south"] },
  { id: "workshop", count: 14, size: [3.4, 1.1],
    districts: ["citadel-approach", "ramses-approach", "khan-bazaar", "historic-quarter"] },
  { id: "kiosk", count: 18, size: [1.9, 1.2], districts: ALL_DISTRICTS },
];
// Lit emitters exported through practicalAnchors for the wet-road reflection streaks (widthM = lit emitter width).
const LIT = {
  pharmacy: { colorHex: 0x1fe078, intensity: 1.8, widthM: 2.0, y: 3.2 },
  bakery: { colorHex: 0xff9638, intensity: 1.65, widthM: 2.4, y: 1.3 },
  ahwa: { colorHex: 0xffb454, intensity: 1.15, widthM: 3.6, y: 1.8 },
  kiosk: { colorHex: 0xffe2a8, intensity: 0.95, widthM: 1.6, y: 1.4 },
};
const MOSQUE_GLOW = 0x1ee070;
const CABLE_COLOR = 0x3a404a;
// Three neighbourhood mosques (jami') with their minarets: id, Arabic name, search target, district(s), height.
const MINARETS = [
  { id: "haret-el-nour", nameAr: "جامع الحارة", target: [40, 26], districts: ["historic-quarter"], heightM: 38 },
  { id: "khan-el-khalili", nameAr: "جامع الخان", target: [170, 20], districts: ["khan-bazaar"], heightM: 46 },
  { id: "el-herafieen", nameAr: "جامع الحرفيين", target: [385, -172], districts: ["citadel-approach", "ramses-approach"], heightM: 42 },
];
const PLASTIC = [0xd8d6cf, 0x2f6b45, 0xa33a32, 0x2b5f9e];
const KIOSK_PAINT = [0x23406b, 0x1d6b3a, 0x2c6e9a, 0x6b3a1f];
const ROBE = [0xe8e2d0, 0xcfc7b0, 0x8a8f96, 0x6b5a46, 0x2f3a46];
const JACKET = [0x1f2429, 0x2b3a2e, 0x2a3550, 0x4a3b2c, 0x5a2f2a];
const TROUSER = [0x2b2e33, 0x39332d, 0x232a3a];
const SKIN = [0xc99a73, 0xb98660, 0xa8734f, 0x8f5f40];
const HAIR = [0x1b1613, 0x2a211b, 0x888888, 0xd9d4c4];
const LAUNDRY = [0xf1ece0, 0x5a7fa8, 0xb8473a, 0xe0b84a, 0x4d8a6a, 0xd98fa0, 0x9aa0a6];
const PLATE_STYLE = {
  "enamel-blue": { bg: 0x1f4f8f, text: "#f6f6f2", latin: "#dfe8f5", size: [1.0, 0.34] },
  "enamel-blue-small": { bg: 0x1f4f8f, text: "#f6f6f2", latin: "#dfe8f5", size: [0.8, 0.27] },
  "enamel-green": { bg: 0x1b6b45, text: "#f6f6f2", latin: "#dfe8f5", size: [1.0, 0.34] },
  "alley-painted": { bg: 0xe8e2d2, text: "#1a2a4a", latin: "#1a2a4a", size: [0.8, 0.27] },
};
const PLATE_TILE = { width: 256, height: 96, columns: 8, atlasWidth: 2048, atlasHeight: 512 };
const FACES = [
  [[-1, -1, 1], [1, -1, 1], [1, 1, 1], [-1, 1, 1]],
  [[1, -1, -1], [-1, -1, -1], [-1, 1, -1], [1, 1, -1]],
  [[1, -1, 1], [1, -1, -1], [1, 1, -1], [1, 1, 1]],
  [[-1, -1, -1], [-1, -1, 1], [-1, 1, 1], [-1, 1, -1]],
  [[-1, 1, 1], [1, 1, 1], [1, 1, -1], [-1, 1, -1]],
  [[-1, -1, -1], [1, -1, -1], [1, -1, 1], [-1, -1, 1]],
];
const V = (x, y, z) => new THREE.Vector3(x, y, z);

class Soup {
  constructor(cap) { this.cap = cap; this.position = []; this.normal = []; this.color = []; this.uv = []; }
  get triangles() { return this.position.length / 9; }
  has(room) { return this.triangles + room <= this.cap; }
  tri(a, b, c, color, uv = null) {
    const n = new THREE.Vector3().subVectors(b, a).cross(new THREE.Vector3().subVectors(c, a)).normalize();
    const col = new THREE.Color(color);
    [a, b, c].forEach((p, i) => {
      this.position.push(p.x, p.y, p.z);
      this.normal.push(n.x, n.y, n.z);
      this.color.push(col.r, col.g, col.b);
      this.uv.push(uv ? uv[i * 2] : 0, uv ? uv[i * 2 + 1] : 0);
    });
  }
  quad(a, b, c, d, color, uv = null) {
    this.tri(a, b, c, color, uv && [uv[0], uv[1], uv[2], uv[3], uv[4], uv[5]]);
    this.tri(a, c, d, color, uv && [uv[0], uv[1], uv[4], uv[5], uv[6], uv[7]]);
  }
  geometry() {
    const geometry = new THREE.BufferGeometry();
    geometry.setAttribute("position", new THREE.Float32BufferAttribute(this.position, 3));
    geometry.setAttribute("normal", new THREE.Float32BufferAttribute(this.normal, 3));
    geometry.setAttribute("color", new THREE.Float32BufferAttribute(this.color, 3));
    geometry.setAttribute("uv", new THREE.Float32BufferAttribute(this.uv, 2));
    geometry.computeBoundingSphere();
    return geometry;
  }
}

function box(soup, cx, cy, cz, sx, sy, sz, color, yaw = 0, skip = []) {
  if (!soup.has(12)) return;
  const c = Math.cos(yaw), s = Math.sin(yaw);
  FACES.forEach((face, n) => {
    if (skip.includes(n)) return;
    const [a, b, d, e] = face.map(([x, y, z]) => {
      const lx = x * sx / 2, lz = z * sz / 2;
      return V(cx + lx * c + lz * s, cy + y * sy / 2, cz - lx * s + lz * c);
    });
    soup.quad(a, b, d, e, color);
  });
}

function cylinder(soup, cx, y0, cz, r, h, color, seg = 8) {
  if (!soup.has(seg * 3)) return;
  const top = V(cx, y0 + h, cz);
  for (let i = 0; i < seg; i++) {
    const a0 = i / seg * Math.PI * 2, a1 = (i + 1) / seg * Math.PI * 2;
    const b0 = V(cx + Math.cos(a0) * r, y0, cz + Math.sin(a0) * r), b1 = V(cx + Math.cos(a1) * r, y0, cz + Math.sin(a1) * r);
    const t0 = V(b0.x, y0 + h, b0.z), t1 = V(b1.x, y0 + h, b1.z);
    soup.quad(b1, b0, t0, t1, color);
    soup.tri(top, t1, t0, color);
  }
}

function ribbon(soup, a, b, width, color) {
  if (!soup.has(4)) return;
  const d = new THREE.Vector3().subVectors(b, a), length = d.length();
  if (length < 1e-6) return;
  const ref = Math.abs(d.y) > 0.9 * length ? V(1, 0, 0) : V(0, 1, 0);
  const s1 = new THREE.Vector3().crossVectors(d, ref).normalize().multiplyScalar(width / 2);
  const s2 = new THREE.Vector3().crossVectors(d, s1).normalize().multiplyScalar(width / 2);
  for (const s of [s1, s2]) soup.quad(a.clone().sub(s), b.clone().sub(s), b.clone().add(s), a.clone().add(s), color);
}

// Flat-faced n-gon frustum (octagonal Mamluk minaret shafts, corbels, balcony rails); optional top cap.
function frustum(soup, cx, y0, cz, r0, r1, h, seg, color, cap = false) {
  if (!soup.has(seg * 3)) return;
  const ring = (r, y, i) => {
    const a = (i + 0.5) / seg * Math.PI * 2;
    return V(cx + Math.cos(a) * r, y, cz + Math.sin(a) * r);
  };
  const top = V(cx, y0 + h, cz);
  for (let i = 0; i < seg; i++) {
    soup.quad(ring(r0, y0, i + 1), ring(r0, y0, i), ring(r1, y0 + h, i), ring(r1, y0 + h, i + 1), color);
    if (cap) soup.tri(top, ring(r1, y0 + h, i + 1), ring(r1, y0 + h, i), color);
  }
}

// Three crossed quads: a tiny emissive point (coal, tea glass, ember, bulb) visible from every direction.
function dot(soup, x, y, z, s, color) {
  if (!soup.has(6)) return;
  const h = s / 2;
  soup.quad(V(x - h, y - h, z), V(x + h, y - h, z), V(x + h, y + h, z), V(x - h, y + h, z), color);
  soup.quad(V(x, y - h, z - h), V(x, y - h, z + h), V(x, y + h, z + h), V(x, y + h, z - h), color);
  soup.quad(V(x - h, y, z + h), V(x + h, y, z + h), V(x + h, y, z - h), V(x - h, y, z - h), color);
}

// Figure-local frame: lx right, lz forward, heading `phi` (forward = (sin phi, cos phi)), identical to box() yaw.
function local(wx, wz, phi, lx, lz) {
  const c = Math.cos(phi), s = Math.sin(phi);
  return [wx + lx * c + lz * s, wz - lx * s + lz * c];
}

function pick(list, key, salt) { return list[hash(`${key}|${salt}`) % list.length]; }

// Head: skin sides plus a hair/cap quad on top (10 triangles).
function head(soup, wx, wz, phi, lx, lz, y, skin, hair) {
  const [x, z] = local(wx, wz, phi, lx, lz);
  box(soup, x, y, z, 0.2, 0.24, 0.22, skin, phi, [4, 5]);
  const c = Math.cos(phi), s = Math.sin(phi), hx = 0.105, hz = 0.115, top = y + 0.12;
  const corner = (ax, az) => V(x + ax * c + az * s, top, z - ax * s + az * c);
  soup.quad(corner(-hx, -hz), corner(hx, -hz), corner(hx, hz), corner(-hx, hz), hair);
}

// A person sitting on a chair at (wx, wz) facing `phi`: galabeya (robe) or winter jacket + trousers, ~38 triangles.
function seatedFigure(soup, ground, wx, wz, phi, key) {
  const robe = hash(`${key}|robe`) % 100 < 58, body = robe ? pick(ROBE, key, "robe") : pick(JACKET, key, "jacket");
  const trouser = pick(TROUSER, key, "trouser");
  const part = (lx, lz, y, sx, sy, sz, color, skip = [5]) => {
    const [x, z] = local(wx, wz, phi, lx, lz);
    box(soup, x, ground + y, z, sx, sy, sz, color, phi, skip);
  };
  part(0, -0.02, 0.70, 0.40, 0.52, 0.26, body);
  if (robe) {
    part(0, 0.20, 0.52, 0.42, 0.20, 0.56, body);
    part(0, 0.46, 0.26, 0.40, 0.46, 0.10, body, [4, 5]);
  } else {
    part(0, 0.22, 0.52, 0.34, 0.16, 0.46, trouser);
    part(0, 0.43, 0.22, 0.30, 0.42, 0.14, trouser, [4, 5]);
  }
  head(soup, wx, wz, phi, 0, 0.02, ground + 1.08, pick(SKIN, key, "skin"), pick(HAIR, key, "hair"));
}

// A person standing in a queue (30 triangles).
function standingFigure(soup, ground, wx, wz, phi, key) {
  const robe = hash(`${key}|robe`) % 100 < 50, body = robe ? pick(ROBE, key, "robe") : pick(JACKET, key, "jacket");
  const part = (y, sx, sy, sz, color, skip = [5]) => {
    box(soup, wx, ground + y, wz, sx, sy, sz, color, phi, skip);
  };
  if (robe) {
    part(0.39, 0.42, 0.78, 0.30, body);
    part(1.03, 0.44, 0.50, 0.28, body);
  } else {
    part(0.40, 0.32, 0.80, 0.22, pick(TROUSER, key, "trouser"));
    part(1.08, 0.44, 0.56, 0.28, body);
  }
  head(soup, wx, wz, phi, 0, 0, ground + 1.50, pick(SKIN, key, "skin"), pick(HAIR, key, "hair"));
}

// Plastic ahwa chair: seat, leg block and a backrest on the side away from `phi` (28 triangles).
function chair(soup, ground, wx, wz, phi, color) {
  box(soup, wx, ground + 0.44, wz, 0.40, 0.05, 0.40, color, phi);
  box(soup, wx, ground + 0.21, wz, 0.30, 0.42, 0.30, 0x8f9498, phi, [4, 5]);
  const [bx, bz] = local(wx, wz, phi, 0, -0.19);
  box(soup, bx, ground + 0.70, bz, 0.40, 0.42, 0.05, color, phi, [5]);
}

// Conical loudspeaker horn: a 6-sided flare from r0 at `base` to r1 at base + dir * len (open mouth, 12 triangles).
function horn(soup, base, dir, r0, r1, len, color) {
  if (!soup.has(12)) return;
  const ref = Math.abs(dir.y) > 0.9 ? V(1, 0, 0) : V(0, 1, 0);
  const u = new THREE.Vector3().crossVectors(dir, ref).normalize(), v = new THREE.Vector3().crossVectors(dir, u).normalize();
  const tip = base.clone().addScaledVector(dir, len), seg = 6;
  const ring = (centre, r, i) => {
    const a = i / seg * Math.PI * 2;
    return centre.clone().addScaledVector(u, Math.cos(a) * r).addScaledVector(v, Math.sin(a) * r);
  };
  for (let i = 0; i < seg; i++) soup.quad(ring(base, r0, i + 1), ring(base, r0, i), ring(tip, r1, i), ring(tip, r1, i + 1), color);
}

// Mamluk-style neighbourhood-mosque minaret: square plinth, octagonal shaft, two muqarnas-corbelled balconies ringed
// in warm mosque green (0x1ee070), a cluster of four loudspeaker horns, lead-capped lantern and a gold crescent. The
// crescent tip stands exactly `height` above the ground. ~400 triangles.
function buildMinaret(soups, x, z, g, height, key) {
  const { props, glow } = soups, stone = 0xd9ccae, band = 0xc4b794, lead = 0x7b8488, gold = 0xd4af37, steel = 0xb7bcc0;
  const led = new THREE.Color(MOSQUE_GLOW).multiplyScalar(0.55).getHex();
  const plinth = Math.round(height * 0.17 * 10) / 10, y1 = height * 0.52, y2 = height * 0.77, y3 = height * 0.9;
  box(props, x, g + plinth / 2, z, 3.4, plinth, 3.4, stone);
  box(props, x, g + plinth + 0.1, z, 3.7, 0.2, 3.7, band, 0, [5]);
  frustum(props, x, g + plinth + 0.2, z, 1.58, 1.42, y1 - plinth - 0.2, 8, stone);
  const balcony = (y, r, rail) => {
    frustum(props, x, g + y, z, r * 0.58, r * 0.88, 0.5, 8, band);
    frustum(props, x, g + y + 0.5, z, r * 0.92, r, 0.2, 8, stone, true);
    frustum(props, x, g + y + 0.7, z, r, r, rail, 8, stone);
    frustum(glow, x, g + y + 0.7 + rail * 0.32, z, r + 0.05, r + 0.05, 0.16, 8, MOSQUE_GLOW);
  };
  balcony(y1, 2.5, 0.78);
  frustum(props, x, g + y1 + 1.48, z, 1.12, 0.98, y2 - y1 - 1.48, 8, stone);
  balcony(y2, 1.75, 0.65);
  frustum(props, x, g + y2 + 0.65, z, 0.84, 0.78, y3 - y2 - 0.65, 8, stone);
  frustum(props, x, g + y3, z, 1.02, 0.07, height * 0.065, 8, lead);
  // Corner LED outlines of both shaft sections.
  for (const [ya, yb, ra, rb] of [[plinth + 0.2, y1, 1.58, 1.42], [y1 + 1.48, y2, 1.12, 0.98]]) {
    for (const k of [0, 2, 4, 6]) {
      const a = (k + 0.5) / 8 * Math.PI * 2, c = Math.cos(a), s = Math.sin(a);
      ribbon(glow, V(x + c * (ra + 0.04), g + ya, z + s * (ra + 0.04)), V(x + c * (rb + 0.04), g + yb, z + s * (rb + 0.04)), 0.06, led);
    }
  }
  // Four loudspeaker horns aimed outwards along the octagon's face normals, slightly raised.
  for (let k = 0; k < 4; k++) {
    const a = (k * 90 + 22.5 + 22.5) / 180 * Math.PI, tilt = 0.17;
    const dir = V(Math.cos(a) * Math.cos(tilt), Math.sin(tilt), Math.sin(a) * Math.cos(tilt)).normalize();
    const base = V(x + Math.cos(a) * 1.0, g + y2 - 1.3, z + Math.sin(a) * 1.0);
    box(props, base.x, base.y, base.z, 0.24, 0.24, 0.24, 0x3a3f44);
    horn(props, base, dir, 0.1, 0.34, 0.9, steel);
  }
  // Gold crescent (open to the sky, plane yawed per mosque) on a short rod, finished by a needle at `height`.
  const yaw = unit(hash(key)) * Math.PI, ccx = Math.cos(yaw), ccz = -Math.sin(yaw), cy = g + height - 0.66, r = 0.52;
  const capTop = y3 + height * 0.065, rodH = Math.max(0.24, height - 1.18 - capTop + 0.12);
  box(props, x, g + capTop + rodH / 2, z, 0.1, rodH, 0.1, gold);
  let previous = null;
  for (let i = 0; i <= 8; i++) {
    const a = (50 + (260 * i) / 8) / 180 * Math.PI, point = V(x + Math.cos(a) * r * ccx, cy + Math.sin(a) * r, z + Math.cos(a) * r * ccz);
    if (previous) ribbon(props, previous, point, 0.14, gold);
    previous = point;
  }
  ribbon(props, V(x, cy + r * 0.7, z), V(x, g + height, z), 0.05, gold);
}

// ---- convex-polygon occupancy used to keep every prop clear of roads, walkways and static bodies ----------
function orientedPoly(x, z, halfW, halfL, heading) {
  const c = Math.cos(heading), s = Math.sin(heading);
  return [[-1, -1], [1, -1], [1, 1], [-1, 1]].map(([sx, sz]) => ({
    x: x + c * halfW * sx + s * halfL * sz, z: z - s * halfW * sx + c * halfL * sz,
  }));
}

function overlap(a, b) {
  for (const poly of [a, b]) {
    for (let i = 0; i < poly.length; i++) {
      const p = poly[i], q = poly[(i + 1) % poly.length];
      const nx = q.z - p.z, nz = p.x - q.x;
      let minA = Infinity, maxA = -Infinity, minB = Infinity, maxB = -Infinity;
      for (const v of a) { const d = v.x * nx + v.z * nz; if (d < minA) minA = d; if (d > maxA) maxA = d; }
      for (const v of b) { const d = v.x * nx + v.z * nz; if (d < minB) minB = d; if (d > maxB) maxB = d; }
      if (maxA <= minB + 1e-9 || maxB <= minA + 1e-9) return false;
    }
  }
  return true;
}

class Occupancy {
  constructor(cell = 24) { this.cell = cell; this.buckets = new Map(); this.items = []; }
  range(poly) {
    let minX = Infinity, maxX = -Infinity, minZ = Infinity, maxZ = -Infinity;
    for (const p of poly) {
      minX = Math.min(minX, p.x); maxX = Math.max(maxX, p.x); minZ = Math.min(minZ, p.z); maxZ = Math.max(maxZ, p.z);
    }
    return { minX, maxX, minZ, maxZ };
  }
  keys(box) {
    const keys = [];
    for (let ix = Math.floor(box.minX / this.cell); ix <= Math.floor(box.maxX / this.cell); ix++)
      for (let iz = Math.floor(box.minZ / this.cell); iz <= Math.floor(box.maxZ / this.cell); iz++) keys.push((ix + 4096) * 8192 + iz + 4096);
    return keys;
  }
  add(poly, tag = null) {
    const box = this.range(poly), id = this.items.push({ poly, tag, ...box }) - 1;
    for (const key of this.keys(box)) { const bucket = this.buckets.get(key); if (bucket) bucket.push(id); else this.buckets.set(key, [id]); }
  }
  hits(poly, ignore = null) {
    const box = this.range(poly), seen = new Set();
    for (const key of this.keys(box)) {
      for (const id of this.buckets.get(key) ?? []) {
        if (seen.has(id)) continue;
        seen.add(id);
        const item = this.items[id];
        if (ignore && item.tag === ignore) continue;
        if (item.minX >= box.maxX || item.maxX <= box.minX || item.minZ >= box.maxZ || item.maxZ <= box.minZ) continue;
        if (overlap(poly, item.poly)) return true;
      }
    }
    return false;
  }
}

function roadPolygon(road, margin) {
  if (road.axis === "diag") {
    const length = road.length ?? Math.hypot(road.x2 - road.x1, road.z2 - road.z1);
    const ux = road.ux ?? (road.x2 - road.x1) / length, uz = road.uz ?? (road.z2 - road.z1) / length;
    const h = road.width / 2 + margin, lx = uz * h, lz = -ux * h;
    const sx = road.x1 - ux * h, sz = road.z1 - uz * h, ex = road.x2 + ux * h, ez = road.z2 + uz * h;
    return [{ x: sx - lx, z: sz - lz }, { x: sx + lx, z: sz + lz }, { x: ex + lx, z: ez + lz }, { x: ex - lx, z: ez - lz }];
  }
  const r = roadRect(road, -margin);
  return [{ x: r.minX, z: r.minZ }, { x: r.maxX, z: r.minZ }, { x: r.maxX, z: r.maxZ }, { x: r.minX, z: r.maxZ }];
}

function roadPoint(road, along, side) {
  if (road.axis === "diag") {
    const length = road.length ?? Math.hypot(road.x2 - road.x1, road.z2 - road.z1);
    const ux = road.ux ?? (road.x2 - road.x1) / length, uz = road.uz ?? (road.z2 - road.z1) / length;
    return { x: road.x1 + ux * along, z: road.z1 + uz * along, nx: uz * side, nz: -ux * side, ux, uz, length };
  }
  return road.axis === "z"
    ? { x: road.fixed, z: along, nx: side, nz: 0, ux: 0, uz: 1, length: road.max - road.min }
    : { x: along, z: road.fixed, nx: 0, nz: side, ux: 1, uz: 0, length: road.max - road.min };
}

function drawPlateAtlas() {
  let canvas;
  if (typeof document !== "undefined" && document.createElement) canvas = document.createElement("canvas");
  else if (typeof OffscreenCanvas !== "undefined") canvas = new OffscreenCanvas(PLATE_TILE.atlasWidth, PLATE_TILE.atlasHeight);
  const ctx = canvas?.getContext("2d");
  if (!ctx) return null;
  canvas.width = PLATE_TILE.atlasWidth;
  canvas.height = PLATE_TILE.atlasHeight;
  ctx.fillStyle = "#4a4d50";
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  CAIRO_ROADS_AR.forEach((road, index) => {
    const style = PLATE_STYLE[road.plate] ?? PLATE_STYLE["enamel-blue"];
    const x = (index % PLATE_TILE.columns) * PLATE_TILE.width, y = Math.floor(index / PLATE_TILE.columns) * PLATE_TILE.height;
    const alley = road.plate === "alley-painted";
    ctx.fillStyle = alley ? "#8c8a84" : "#f2f2ee";
    ctx.fillRect(x + 2, y + 2, PLATE_TILE.width - 4, PLATE_TILE.height - 4);
    ctx.fillStyle = `#${style.bg.toString(16).padStart(6, "0")}`;
    ctx.fillRect(x + 8, y + 8, PLATE_TILE.width - 16, PLATE_TILE.height - 16);
    ctx.textAlign = "center";
    ctx.textBaseline = "middle";
    ctx.direction = "rtl";
    ctx.fillStyle = style.text;
    ctx.font = `bold ${alley ? 38 : 40}px "Segoe UI", Tahoma, "Noto Sans Arabic", Arial, sans-serif`;
    ctx.fillText(road.nameAr, x + PLATE_TILE.width / 2, y + 38 + (alley ? (index % 3) - 1 : 0), PLATE_TILE.width - 36);
    ctx.direction = "ltr";
    ctx.fillStyle = style.latin;
    ctx.font = "bold 16px Tahoma, Arial, sans-serif";
    ctx.fillText(road.translit, x + PLATE_TILE.width / 2, y + 72, PLATE_TILE.width - 36);
  });
  const texture = new THREE.CanvasTexture(canvas);
  texture.name = "cairo-street-name-plates";
  texture.colorSpace = THREE.SRGBColorSpace;
  texture.anisotropy = 4;
  return texture;
}

export function createCairoStreetStorytelling(world, { applyMaterial } = {}) {
  const root = new THREE.Group();
  root.name = "cairo-street-storytelling";
  const finish = (material) => (typeof applyMaterial === "function" ? applyMaterial(material) ?? material : material);
  const soups = {
    cables: new Soup(CAPS.cables), bulbs: new Soup(CAPS.bulbs), plates: new Soup(CAPS.plates),
    props: new Soup(CAPS.props), glow: new Soup(CAPS.glow), flicker: new Soup(CAPS.flicker),
  };
  const roads = world?.roads ?? [];
  const driving = roads.filter((road) => !road.parkingBay && !road.supportApron && road.width >= 3);
  const aprons = roads.filter((road) => road.supportApron && Number.isFinite(road.junctionX));
  const counts = {
    cableSpans: 0, bulbStrings: 0, laundryLines: 0, plates: 0, ahwa: 0, ahwaSeatedPatrons: 0, workshop: 0, pharmacy: 0,
    bakery: 0, bakeryQueue: 0, kiosk: 0, minarets: 0, tvScreens: 0, shishaCoals: 0,
  };
  const anchors = [];
  const flicker = []; // animated emissive items: { start, floats, kind, phase }
  const obstacles = new Occupancy(24);
  const placed = new Occupancy(12);
  const elev = (x, z) => {
    const e = typeof world?.terrainElevationAt === "function" ? world.terrainElevationAt(x, z) : 0;
    return Number.isFinite(e) ? e : 0;
  };

  for (const road of roads) obstacles.add(roadPolygon(road, 0.3), "road");
  for (const line of world?.walkways ?? world?.district?.walkways ?? []) {
    if (!Number.isFinite(line.fixed) || !Number.isFinite(line.min) || !Number.isFinite(line.max)) continue;
    const hw = 0.95;
    const r = line.axis === "z"
      ? { minX: line.fixed - hw, maxX: line.fixed + hw, minZ: line.min, maxZ: line.max }
      : { minX: line.min, maxX: line.max, minZ: line.fixed - hw, maxZ: line.fixed + hw };
    obstacles.add([{ x: r.minX, z: r.minZ }, { x: r.maxX, z: r.minZ }, { x: r.maxX, z: r.maxZ }, { x: r.minX, z: r.maxZ }], "walkway");
  }
  for (const body of world?.statics ?? []) {
    if (!Number.isFinite(body.x) || !Number.isFinite(body.z)) continue;
    const width = (body.width ?? (body.radius ?? 0.4) * 2) + 0.3, length = (body.length ?? (body.radius ?? 0.4) * 2) + 0.3;
    obstacles.add(orientedPoly(body.x, body.z, width / 2, length / 2, body.heading ?? 0), body.id ?? null);
  }
  // Visual-only urban infill buildings are solid obstacles too (tagged so their own clusters may touch them). The street
  // layer sorts the roads before collecting infill, so do the same to get exactly the buildings it actually draws.
  const roadKey = (r) => r.axis === "diag"
    ? `diag:${r.x1}:${r.z1}:${r.x2}:${r.z2}:${r.width}:${r.id ?? ""}` : `${r.axis}:${r.fixed}:${r.min}:${r.max}:${r.width}`;
  let infill = [];
  try {
    infill = (world?.statics?.length ?? 0) >= 80
      ? collectGrandUrbanInfillSites(world, roads.slice().sort((a, b) => roadKey(a).localeCompare(roadKey(b), "en"))) : [];
  } catch { infill = []; }
  for (const site of infill) obstacles.add(orientedPoly(site.x, site.z, site.width / 2 + 0.3, site.length / 2 + 0.3, site.heading ?? 0), site.id);

  // 0) Neighbourhood-mosque minarets in the nearest free pocket to each target: >= 4.8 m from every carriageway and
  // >= 2.6 m from every building, so they never touch the roadway, a facade or a prop cluster.
  const minaretPads = new Occupancy(24);
  for (const road of roads) minaretPads.add(roadPolygon(road, 3.2), "road");
  const minaretList = [];
  for (const spec of MINARETS) {
    let spot = null;
    for (let ring = 0; ring <= 90 && !spot; ring += 2) {
      const steps = Math.max(1, Math.round(ring * 0.8));
      for (let k = 0; k < steps && !spot; k++) {
        const a = k / steps * Math.PI * 2, x = spec.target[0] + Math.cos(a) * ring, z = spec.target[1] + Math.sin(a) * ring;
        if (!spec.districts.includes(resolveCairoDistrict(x, z).id)) continue;
        const poly = orientedPoly(x, z, 3.6, 3.6, 0);
        if (minaretPads.hits(poly) || obstacles.hits(poly) || placed.hits(poly)) continue;
        spot = { x, z, poly };
      }
    }
    if (!spot) continue;
    placed.add(spot.poly, "minaret");
    obstacles.add(orientedPoly(spot.x, spot.z, 2.2, 2.2, 0), `minaret-${spec.id}`);
    const ground = elev(spot.x, spot.z);
    buildMinaret(soups, spot.x, spot.z, ground, spec.heightM, spec.id);
    counts.minarets++;
    minaretList.push({ id: spec.id, nameAr: spec.nameAr, x: +spot.x.toFixed(2), z: +spot.z.toFixed(2), groundY: +ground.toFixed(2),
      heightM: spec.heightM, district: resolveCairoDistrict(spot.x, spot.z).id });
  }

  // 1) Street-name plates on posts at junction corners, well clear of the junction apron.
  const plateTexture = drawPlateAtlas();
  const addPlate = (road, px, pz, nx, nz) => {
    const meta = CAIRO_ROAD_BY_ID[road.id];
    const index = CAIRO_ROADS_AR.findIndex((entry) => entry.id === road.id);
    if (!meta || index < 0 || !soups.plates.has(16)) return;
    const post = orientedPoly(px, pz, 0.2, 0.2, 0);
    if (obstacles.hits(post) || placed.hits(post)) return;
    placed.add(post, "plate");
    const style = PLATE_STYLE[meta.plate] ?? PLATE_STYLE["enamel-blue"], ground = elev(px, pz);
    const [pw, ph] = style.size, y = 2.75 + ground, tx = -nz, tz = nx, off = 0.06;
    const centre = V(px + nx * off, y, pz + nz * off);
    const a = V(centre.x - tx * pw / 2, y - ph / 2, centre.z - tz * pw / 2), b = V(centre.x + tx * pw / 2, y - ph / 2, centre.z + tz * pw / 2);
    const c = V(b.x, y + ph / 2, b.z), d = V(a.x, y + ph / 2, a.z);
    const col = index % PLATE_TILE.columns, row = Math.floor(index / PLATE_TILE.columns);
    const u0 = (col * PLATE_TILE.width + 4) / PLATE_TILE.atlasWidth, u1 = ((col + 1) * PLATE_TILE.width - 4) / PLATE_TILE.atlasWidth;
    const v1 = 1 - (row * PLATE_TILE.height + 4) / PLATE_TILE.atlasHeight, v0 = 1 - ((row + 1) * PLATE_TILE.height - 4) / PLATE_TILE.atlasHeight;
    // Looking at the plate from the approach side (outward normal), Arabic reads right to left.
    soups.plates.quad(b, a, d, c, plateTexture ? 0xffffff : style.bg, [u0, v0, u1, v0, u1, v1, u0, v1]);
    const back = (n) => V(centre.x - nx * 2 * off + n.x, n.y, centre.z - nz * 2 * off + n.z);
    soups.plates.quad(back(a.clone().sub(centre)).setY(a.y), back(b.clone().sub(centre)).setY(b.y),
      back(c.clone().sub(centre)).setY(c.y), back(d.clone().sub(centre)).setY(d.y), 0x4a4d50, [0, 0, 0, 0, 0, 0, 0, 0]);
    box(soups.props, px, 1.45 + ground, pz, 0.08, 2.9, 0.08, 0x4a4d50, 0, [4, 5]);
    counts.plates++;
  };
  const verticals = driving.filter((road) => road.axis === "z"), horizontals = driving.filter((road) => road.axis === "x");
  for (const a of verticals) {
    for (const b of horizontals) {
      if (a.fixed < b.min || a.fixed > b.max || b.fixed < a.min || b.fixed > a.max) continue;
      const rng = rngFor(`plate|${a.id}|${b.id}`);
      const reach = 10.5;
      const sa = rng() < 0.5 ? -1 : 1, sb = rng() < 0.5 ? -1 : 1, da = rng() < 0.5 ? -1 : 1, db = rng() < 0.5 ? -1 : 1;
      // Posts stand just outside the sidewalk strip (road edge + 2.85 m), clear of walkways, aprons and facades.
      addPlate(a, a.fixed + sa * (a.width / 2 + 2.85), b.fixed + da * reach, 0, da);
      addPlate(b, a.fixed + db * reach, b.fixed + sb * (b.width / 2 + 2.85), db, 0);
    }
  }

  // 2) Sidewalk clusters in front of registered and visual-only infill buildings.
  const hosts = [...(world?.statics ?? []).filter((site) => site.kind === "building"), ...infill];
  const frontage = (site) => {
    let best = null;
    for (const road of driving) {
      const length = road.axis === "diag" ? (road.length ?? Math.hypot(road.x2 - road.x1, road.z2 - road.z1)) : road.max - road.min;
      const start = road.axis === "diag" ? 0 : road.min;
      let along;
      if (road.axis === "diag") {
        const p0 = roadPoint(road, 0, 1);
        along = Math.max(0, Math.min(length, (site.x - road.x1) * p0.ux + (site.z - road.z1) * p0.uz));
      } else {
        along = Math.max(start, Math.min(start + length, road.axis === "z" ? site.z : site.x));
      }
      const p = roadPoint(road, along, 1), dx = p.x - site.x, dz = p.z - site.z, distance = Math.hypot(dx, dz);
      if (!best || distance - road.width / 2 < best.distance) best = { distance: distance - road.width / 2, nx: dx / (distance || 1), nz: dz / (distance || 1) };
    }
    return best;
  };
  const hostInfo = hosts.map((site) => {
    const front = frontage(site);
    if (!front) return null;
    const c = Math.cos(site.heading ?? 0), s = Math.sin(site.heading ?? 0);
    const half = (Math.abs(front.nx * c - front.nz * s) * site.width + Math.abs(front.nx * s + front.nz * c) * site.length) / 2;
    const span = (Math.abs(-front.nz * c - front.nx * s) * site.width + Math.abs(-front.nz * s + front.nx * c) * site.length) / 2;
    return { site, ...front, half, span, district: resolveCairoDistrict(site.x, site.z).id };
  }).filter(Boolean);
  const place = (kind) => {
    const spec = CLUSTERS.find((entry) => entry.id === kind);
    const ranked = hostInfo.filter((host) => spec.districts.includes(host.district) && host.distance < 14)
      .map((host) => ({ host, rank: hash(`${kind}|${host.site.id}`) / 4294967296 / DISTRICT_PRIORITY[host.district] }))
      .sort((a, b) => a.rank - b.rank);
    const result = [];
    for (const { host } of ranked) {
      if (result.length >= spec.count) break;
      const [w, d] = spec.size, rng = rngFor(`${kind}|slot|${host.site.id}`);
      const tx = -host.nz, tz = host.nx, room = host.span - w / 2 - 0.4;
      if (room < 0.1) continue;
      for (let attempt = 0; attempt < 3; attempt++) {
        const lateral = (rng() * 2 - 1) * room;
        const depth = kind === "pharmacy" ? 0.1 : d / 2 + 0.14;
        const ox = host.site.x + host.nx * (host.half + depth) + tx * lateral;
        const oz = host.site.z + host.nz * (host.half + depth) + tz * lateral;
        if (kind !== "pharmacy") {
          const poly = orientedPoly(ox, oz, w / 2, d / 2, Math.atan2(host.nx, host.nz));
          if (obstacles.hits(poly, host.site.id) || placed.hits(poly)) continue;
          placed.add(poly, kind);
        }
        result.push({ host, ox, oz, tx, tz, yaw: Math.atan2(host.nx, host.nz), ground: elev(ox, oz) });
        break;
      }
    }
    return result;
  };
  const at = (cluster, lx, lz) => [cluster.ox + cluster.tx * lx + cluster.host.nx * lz, cluster.oz + cluster.tz * lx + cluster.host.nz * lz];
  // Practical-light export: exact world position of the lit emitter plus its colour, intensity and lit width.
  const addAnchor = (cluster, kind, lit, extra = {}) => anchors.push({
    x: cluster.ox, y: lit.y + cluster.ground, z: cluster.oz, nx: cluster.host.nx, nz: cluster.host.nz, kind,
    colorHex: lit.colorHex, intensity: lit.intensity, widthM: lit.widthM, ...extra, district: cluster.host.district,
  });
  const prop = (cluster, lx, ly, lz, sx, sy, sz, color, soup = soups.props) => {
    const [x, z] = at(cluster, lx, lz);
    box(soup, x, ly + cluster.ground, z, sx, sy, sz, color, cluster.yaw);
  };
  // Emissive flicker items live in one vertex-coloured mesh; `kind` picks their animation in update().
  const flickerItem = (kind, build) => {
    const start = soups.flicker.color.length;
    build();
    const floats = soups.flicker.color.length - start;
    if (floats > 0) flicker.push({ start, floats, kind, phase: unit(flicker.length * 13 + 5) * Math.PI * 2 });
  };

  for (const cluster of place("ahwa")) {
    const key = cluster.host.site.id, rng = rngFor(`ahwa|${key}`), g = cluster.ground;
    const lateral = V(cluster.tx, 0, cluster.tz);
    const tables = [-0.95, 0.9];
    // Two small metal tables with a plastic chair on each side; the chairs turn towards their table.
    const slots = [];
    tables.forEach((tl, i) => {
      const [tx, tz] = at(cluster, tl, 0.05);
      box(soups.props, tx, g + 0.31, tz, 0.06, 0.62, 0.06, 0x8f9498, cluster.yaw, [4, 5]);
      box(soups.props, tx, g + 0.64, tz, 0.52, 0.04, 0.52, 0xb9b6ac, cluster.yaw);
      for (const side of [-1, 1]) slots.push({ lx: tl + side * 0.55, lz: 0.05, table: i, face: -side });
    });
    const order = [0, 3, 1, 2];
    const patrons = 2 + hash(`${key}|patrons`) % 3;
    slots.forEach((slot, n) => {
      const [sx, sz] = at(cluster, slot.lx, slot.lz), dir = lateral.clone().multiplyScalar(slot.face), phi = Math.atan2(dir.x, dir.z);
      const color = PLASTIC[Math.floor(rng() * PLASTIC.length)];
      chair(soups.props, g, sx, sz, phi, color);
      if (order.indexOf(n) < patrons) {
        seatedFigure(soups.props, g, sx, sz, phi, `${key}|patron|${n}`);
        counts.ahwaSeatedPatrons++;
      }
    });
    // Shisha with a glowing coal on the first table, tea glasses on both, a warm bulb above each.
    const [hx, hz] = at(cluster, tables[0], 0.05);
    cylinder(soups.props, hx + lateral.x * 0.12, g + 0.66, hz + lateral.z * 0.12, 0.065, 0.4, 0x3d6b7a, 6);
    box(soups.props, hx + lateral.x * 0.12, g + 1.08, hz + lateral.z * 0.12, 0.1, 0.07, 0.1, 0xb87333, cluster.yaw);
    flickerItem("coal", () => dot(soups.flicker, hx + lateral.x * 0.12, g + 1.15, hz + lateral.z * 0.12, 0.09, 0xff6a1a));
    counts.shishaCoals++;
    tables.forEach((tl, i) => {
      const [tx, tz] = at(cluster, tl, 0.05);
      flickerItem("tea", () => dot(soups.flicker, tx - lateral.x * 0.14, g + 0.71, tz - lateral.z * 0.14, 0.06, 0xffa040));
      const [bx, bz] = at(cluster, tl, 0.1);
      box(soups.glow, bx, g + 2.45, bz, 0.14, 0.18, 0.14, 0xffb454, cluster.yaw);
      box(soups.props, bx, g + 2.62, bz, 0.03, 0.2, 0.03, 0x2b2d30, cluster.yaw, [4, 5]);
      if (i === 1) flickerItem("tea", () => dot(soups.flicker, tx + lateral.x * 0.14, g + 0.71, tz + lateral.z * 0.14, 0.06, 0xffa040));
    });
    // Wall TV on a bracket above the seating: dark bezel, flickering screen facing the street.
    const tvSide = rng() < 0.5 ? -1.45 : 1.45, [tvx, tvz] = at(cluster, tvSide, -0.52);
    box(soups.props, tvx, g + 2.15, tvz, 1.0, 0.62, 0.08, 0x15171a, cluster.yaw);
    box(soups.props, tvx - cluster.host.nx * 0.28, g + 2.15, tvz - cluster.host.nz * 0.28, 0.08, 0.08, 0.5, 0x2b2d30, cluster.yaw);
    flickerItem("tv", () => {
      const [sx, sz] = at(cluster, tvSide, -0.47);
      const a = V(sx - lateral.x * 0.46, g + 1.89, sz - lateral.z * 0.46), b = V(sx + lateral.x * 0.46, g + 1.89, sz + lateral.z * 0.46);
      soups.flicker.quad(a, b, V(b.x, g + 2.38, b.z), V(a.x, g + 2.38, a.z), 0x7fb5ff);
    });
    counts.tvScreens++;
    counts.ahwa++;
    addAnchor(cluster, "ahwa", LIT.ahwa);
  }
  for (const cluster of place("bakery")) {
    const key = cluster.host.site.id, g = cluster.ground;
    // Baladi bakery: brick oven mouth glowing orange with embers, a wooden bread rack and a short queue.
    prop(cluster, -0.8, 0.9, -0.5, 1.1, 1.8, 0.4, 0x6e3a28);
    flickerItem("oven", () => {
      const [ox, oz] = at(cluster, -0.8, -0.28);
      const t = V(cluster.tx, 0, cluster.tz);
      const a = V(ox - t.x * 0.4, g + 0.7, oz - t.z * 0.4), b = V(ox + t.x * 0.4, g + 0.7, oz + t.z * 0.4);
      soups.flicker.quad(a, b, V(b.x, g + 1.25, b.z), V(a.x, g + 1.25, a.z), 0xff9638);
      for (const k of [-0.22, 0, 0.22]) dot(soups.flicker, ox + t.x * k, g + 0.72, oz + t.z * k, 0.1, 0xff6a1a);
    });
    for (const [lx, lz] of [[0.35, -0.45], [0.85, -0.45], [0.35, -0.05], [0.85, -0.05]]) prop(cluster, lx, 0.75, lz, 0.05, 1.5, 0.05, 0x7a5532);
    for (const [ly, lz] of [[0.45, 0], [1.05, 0]]) {
      prop(cluster, 0.6, ly, lz - 0.25, 0.9, 0.04, 0.5, 0x8a5e36);
      for (const lx of [0.3, 0.9]) prop(cluster, lx, ly + 0.05, lz - 0.25, 0.26, 0.05, 0.26, 0xc89a5a);
    }
    prop(cluster, 1.35, 0.17, 0.15, 0.5, 0.34, 0.36, 0x2f6b45);
    const queue = hash(`${key}|queue`) % 4;
    for (let n = 0; n < queue; n++) {
      const [qx, qz] = at(cluster, -0.8 + (n % 2 ? 0.28 : -0.05), 0.2 + n * 0.3);
      standingFigure(soups.props, g, qx, qz, Math.atan2(-cluster.host.nx, -cluster.host.nz), `${key}|queue|${n}`);
      counts.bakeryQueue++;
    }
    counts.bakery++;
    addAnchor(cluster, "bakery", LIT.bakery);
  }
  for (const cluster of place("workshop")) {
    for (const [lx, ly, lz] of [[-1.3, 0.1, 0.4], [-1.3, 0.3, 0.4], [-0.6, 0.1, 0.4], [-0.6, 0.3, 0.4]]) {
      const [x, z] = at(cluster, lx, lz);
      cylinder(soups.props, x, ly - 0.1 + cluster.ground, z, 0.32, 0.2, 0x18191b, 8);
    }
    const [dx, dz] = at(cluster, 0.5, 0.35);
    cylinder(soups.props, dx, cluster.ground, dz, 0.29, 0.88, [0x2e4f7c, 0x1d1e20, 0x6f4a33][hash(cluster.host.site.id) % 3], 8);
    prop(cluster, 1.25, 0.4, 0.4, 1.0, 0.8, 0.5, 0x6d6f70);
    prop(cluster, 1.25, 0.84, 0.4, 0.5, 0.08, 0.3, 0xa32c28);
    counts.workshop++;
    anchors.push({ x: cluster.ox, y: 1.6 + cluster.ground, z: cluster.oz, nx: cluster.host.nx, nz: cluster.host.nz, kind: "workshop",
      colorHex: 0xffd96a, intensity: 0.9, widthM: 2.2, district: cluster.host.district });
  }
  for (const cluster of place("kiosk")) {
    const paint = KIOSK_PAINT[hash(cluster.host.site.id) % KIOSK_PAINT.length];
    prop(cluster, 0, 1.15, 0.3, 1.6, 2.3, 0.95, paint);
    prop(cluster, 0, 2.34, 0.3, 1.8, 0.08, 1.1, 0x3a2a1c);
    prop(cluster, -0.2, 1.35, 0.79, 0.96, 0.56, 0.03, 0x1a1c1e);
    prop(cluster, -0.2, 1.35, 0.805, 0.86, 0.46, 0.02, LIT.kiosk.colorHex, soups.glow);
    prop(cluster, 0.55, 0.62, 0.79, 0.4, 0.9, 0.05, 0xdfe9ff, soups.glow);
    counts.kiosk++;
    addAnchor(cluster, "kiosk", LIT.kiosk);
  }
  for (const cluster of place("pharmacy")) {
    // Emerald 3D pharmacy cross bracketed to the facade at 3.4 m over a lit 2 m emerald strip.
    const [x, z] = at(cluster, 0, 0.12), g = cluster.ground;
    box(soups.glow, x, g + 3.4, z, 0.9, 0.24, 0.2, LIT.pharmacy.colorHex, cluster.yaw);
    box(soups.glow, x, g + 3.4, z, 0.24, 0.9, 0.2, LIT.pharmacy.colorHex, cluster.yaw);
    box(soups.glow, x, g + 2.86, z, LIT.pharmacy.widthM, 0.3, 0.1, LIT.pharmacy.colorHex, cluster.yaw, [4, 5]);
    box(soups.props, x, g + 2.7, z, 0.08, 0.6, 0.12, 0x4a4d50, cluster.yaw);
    counts.pharmacy++;
    addAnchor(cluster, "pharmacy", LIT.pharmacy);
  }

  // 3) Overhead span items across narrow streets (above the carriageway, never on it): sagging slate-copper cable
  // bundles everywhere; in the Haret El-Nour and Khan El-Khalili alleys a bundle, a warm festoon bulb string and a
  // laundry line alternate every 7-10 m (every 12-15 m on the wider lanes).
  const SEG = 6, spanStats = { candidates: 0, nearJunction: 0, bracketBlocked: 0 }, spanList = [];
  const noteSpan = (kind, a, b, district) => spanList.push({
    kind, district, ax: +a.x.toFixed(2), ay: +a.y.toFixed(2), az: +a.z.toFixed(2), bx: +b.x.toFixed(2), by: +b.y.toFixed(2), bz: +b.z.toFixed(2),
  });
  for (const road of driving) {
    if (road.width > 11.5) continue;
    const length = road.axis === "diag" ? (road.length ?? Math.hypot(road.x2 - road.x1, road.z2 - road.z1)) : road.max - road.min;
    const start = road.axis === "diag" ? 0 : road.min;
    const rng = rngFor(`cables|${road.id}`);
    let slot = hash(`cables|slot|${road.id}`) % 3, step = 0;
    for (let along = start + 10 + rng() * 8; along < start + length - 10; along += step) {
      const p = roadPoint(road, along, 1), district = resolveCairoDistrict(p.x, p.z).id;
      const dense = district === "historic-quarter" || district === "khan-bazaar";
      step = dense ? (road.width <= 8 ? 7 : 12) + rng() * 3 : (road.width <= 8 ? 16 : 30) + rng() * 8;
      const kind = dense ? ["bundle", "festoon", "laundry"][slot++ % 3] : "bundle";
      spanStats.candidates++;
      if (aprons.some((apron) => Math.hypot(apron.junctionX - p.x, apron.junctionZ - p.z) < (dense ? 7 : 12))) { spanStats.nearJunction++; continue; }
      const ground = elev(p.x, p.z), reach = road.width / 2 + 2.9;
      const h0 = (kind === "laundry" ? 4.9 : 5.3) + rng() * 0.9, h1 = (kind === "laundry" ? 4.9 : 5.3) + rng() * 0.9;
      const a = V(p.x - p.nx * reach, ground + h0, p.z - p.nz * reach), b = V(p.x + p.nx * reach, ground + h1, p.z + p.nz * reach);
      // Wall brackets sit on the forecourt line beyond the sidewalk, never in a carriageway or on a static body.
      if (obstacles.hits(orientedPoly(a.x, a.z, 0.25, 0.25, 0)) || obstacles.hits(orientedPoly(b.x, b.z, 0.25, 0.25, 0))) { spanStats.bracketBlocked++; continue; }
      const span = a.distanceTo(b), sag = Math.min(0.8, 0.04 * span + 0.2);
      const curve = (t, lift = 0, lateral = 0) => V(
        a.x + (b.x - a.x) * t + p.ux * lateral, a.y + (b.y - a.y) * t - sag * 4 * t * (1 - t) + lift,
        a.z + (b.z - a.z) * t + p.uz * lateral);
      if (!soups.cables.has(80)) break;
      if (kind === "bundle") {
        // Three thick strands (radius 0.032 m) in a loose bundle, the middle one riding slightly higher.
        for (const [lateral, lift] of [[-0.13, 0], [0, 0.05], [0.13, 0]]) {
          for (let k = 0; k < SEG; k++) ribbon(soups.cables, curve(k / SEG, lift, lateral), curve((k + 1) / SEG, lift, lateral), 0.064, CABLE_COLOR);
        }
        box(soups.props, a.x, a.y - 0.25, a.z, 0.3, 0.4, 0.2, 0x4a5058);
        counts.cableSpans++;
        noteSpan(kind, a, b, district);
      } else if (kind === "festoon" && soups.bulbs.has(40)) {
        const deep = (t) => curve(t, -0.18);
        for (let k = 0; k < SEG; k++) ribbon(soups.cables, deep(k / SEG), deep((k + 1) / SEG), 0.04, 0x2c3037);
        for (let k = 1; k <= 7; k++) {
          const m = deep(k / 8), tone = [0xffb15a, 0xffa757, 0xff9a3c][(k + counts.bulbStrings) % 3];
          const s = 0.1;
          soups.bulbs.quad(V(m.x - p.nx * s, m.y - 0.18, m.z - p.nz * s), V(m.x + p.nx * s, m.y - 0.18, m.z + p.nz * s),
            V(m.x + p.nx * s, m.y, m.z + p.nz * s), V(m.x - p.nx * s, m.y, m.z - p.nz * s), tone);
          soups.bulbs.quad(V(m.x - p.ux * s, m.y - 0.18, m.z - p.uz * s), V(m.x + p.ux * s, m.y - 0.18, m.z + p.uz * s),
            V(m.x + p.ux * s, m.y, m.z + p.uz * s), V(m.x - p.ux * s, m.y, m.z - p.uz * s), tone);
        }
        const mid = deep(0.5);
        anchors.push({ x: mid.x, y: mid.y, z: mid.z, nx: p.nx, nz: p.nz, kind: "alley-bulbs", colorHex: 0xff9a3c, intensity: 1.0,
          widthM: Math.min(span, 8), district });
        counts.bulbStrings++;
        noteSpan(kind, a, b, district);
      } else if (kind === "laundry" && soups.cables.has(48)) {
        // Rope with galabeyas, sheets and towels pegged along it, hanging in the plane across the alley. Cloths join the
        // overhead cable mesh so no prop geometry ever sits above a carriageway.
        for (let k = 0; k < SEG; k++) ribbon(soups.cables, curve(k / SEG, -0.1), curve((k + 1) / SEG, -0.1), 0.035, 0x9a948a);
        for (let i = 0; i < 6; i++) {
          const t = 0.13 + (0.74 * (i + unit(hash(`${road.id}|${along.toFixed(1)}|${i}`)) * 0.7)) / 6;
          const m = curve(t, -0.1), w = 0.42 + 0.3 * unit(hash(`${road.id}|${along.toFixed(0)}|w${i}`)), h = 0.55 + 0.45 * unit(i * 17 + hash(road.id));
          const color = LAUNDRY[hash(`${road.id}|${along.toFixed(1)}|c${i}`) % LAUNDRY.length];
          soups.cables.quad(V(m.x - p.nx * w / 2, m.y, m.z - p.nz * w / 2), V(m.x + p.nx * w / 2, m.y, m.z + p.nz * w / 2),
            V(m.x + p.nx * w / 2, m.y - h, m.z + p.nz * w / 2), V(m.x - p.nx * w / 2, m.y - h, m.z - p.nz * w / 2), color);
        }
        counts.laundryLines++;
        noteSpan(kind, a, b, district);
      }
    }
  }

  // Practical-light anchors: every lit pharmacy, bakery, ahwa and kiosk (exact emitter position, colour, intensity and
  // lit width) plus the workshop and festoon anchors that fit under the cap, ranked towards the dense districts.
  const LIT_KINDS = new Set(Object.keys(LIT));
  const litAnchors = anchors.filter((anchor) => LIT_KINDS.has(anchor.kind));
  const otherAnchors = anchors.filter((anchor) => !LIT_KINDS.has(anchor.kind))
    .map((anchor) => ({ anchor, rank: hash(`${anchor.kind}|${anchor.x.toFixed(1)}|${anchor.z.toFixed(1)}`) / 4294967296
      / (DISTRICT_PRIORITY[anchor.district] ?? 0.3) }))
    .sort((a, b) => a.rank - b.rank).slice(0, Math.max(0, STORYTELLING_LIMITS.maxAnchors - litAnchors.length)).map(({ anchor }) => anchor);
  const practicalAnchors = [...litAnchors, ...otherAnchors].map((anchor) => {
    const { district, ...rest } = anchor;
    return Object.freeze(rest);
  });
  const anchorKinds = {};
  for (const anchor of practicalAnchors) anchorKinds[anchor.kind] = (anchorKinds[anchor.kind] ?? 0) + 1;

  const materials = [];
  const standard = (name, extra = {}) => {
    const material = finish(new THREE.MeshStandardMaterial({ name, vertexColors: true, roughness: 0.88, metalness: 0, fog: true, ...extra }));
    materials.push(material);
    return material;
  };
  // Cables carry a faint warm emissive at night so the slate-copper catenaries stay readable against dark facades.
  const cableMaterial = standard("cairo-overhead-cables", { side: THREE.DoubleSide, roughness: 0.82, emissive: new THREE.Color(0x3a2c20), emissiveIntensity: 0 });
  const propMaterial = standard("cairo-sidewalk-props", { side: THREE.DoubleSide });
  const plateMaterial = standard("cairo-enamel-plates", {
    map: plateTexture, roughness: 0.45, metalness: 0.15, side: THREE.DoubleSide,
  });
  const bulbMaterial = new THREE.MeshBasicMaterial({ name: "cairo-alley-bulbs", vertexColors: true, side: THREE.DoubleSide, fog: true });
  const glowMaterial = new THREE.MeshBasicMaterial({ name: "cairo-storefront-glow", vertexColors: true, fog: true });
  const flickerMaterial = new THREE.MeshBasicMaterial({ name: "cairo-flicker-screens-and-coals", vertexColors: true, side: THREE.DoubleSide, fog: true });
  materials.push(bulbMaterial, glowMaterial, flickerMaterial);
  const meshes = [];
  let flickerMesh = null;
  for (const [soup, material, name] of [[soups.cables, cableMaterial, "cables"], [soups.bulbs, bulbMaterial, "bulbs"],
    [soups.plates, plateMaterial, "plates"], [soups.props, propMaterial, "props"], [soups.glow, glowMaterial, "glow"],
    [soups.flicker, flickerMaterial, "flicker"]]) {
    if (!soup.triangles) continue;
    const mesh = new THREE.Mesh(soup.geometry(), material);
    mesh.name = `cairo-storytelling-${name}`;
    mesh.castShadow = false;
    mesh.receiveShadow = name === "props";
    root.add(mesh);
    meshes.push(mesh);
    if (name === "flicker") flickerMesh = mesh;
  }
  const flickerColors = flickerMesh?.geometry.getAttribute("color").array ?? null;
  const flickerBase = flickerColors ? flickerColors.slice() : null;
  const TV_TINTS = [new THREE.Color(0x7fb5ff), new THREE.Color(0xe4ecff), new THREE.Color(0xffd9a0)];
  const diagnostics = {
    triangles: Object.values(soups).reduce((sum, soup) => sum + soup.triangles, 0), drawCalls: meshes.length,
    groups: Object.fromEntries(Object.entries(soups).map(([name, soup]) => [name, soup.triangles])),
    counts, practicalAnchors: practicalAnchors.length, anchorKinds, minarets: minaretList, spanStats, spanList,
    infillHosts: infill.length, hostCount: hostInfo.length,
    maxTriangles: STORYTELLING_LIMITS.maxTriangles, maxDrawCalls: STORYTELLING_LIMITS.maxDrawCalls,
    visual: true, visible: true, nightWeight: 1, disposed: false, plateAtlas: Boolean(plateTexture),
  };
  diagnostics.withinBudget = diagnostics.triangles <= STORYTELLING_LIMITS.maxTriangles
    && diagnostics.drawCalls <= STORYTELLING_LIMITS.maxDrawCalls;

  function update(cameraPos = null, timeS = 0, nightWeight = 1, sensorClean = false) {
    if (diagnostics.disposed) return;
    const night = Math.max(0, Math.min(1, Number.isFinite(nightWeight) ? nightWeight : 0));
    root.visible = sensorClean !== true;
    // Bare bulbs buzz slightly; pharmacy crosses and mosque rings pulse at 1 Hz; kiosks and cafes stay lit all night.
    bulbMaterial.color.setScalar(0.18 + 0.82 * night * (0.95 + 0.05 * Math.sin(timeS * 9.3)));
    glowMaterial.color.setScalar((0.3 + 0.7 * night) * (0.93 + 0.07 * Math.sin(timeS * Math.PI * 2)));
    cableMaterial.emissiveIntensity = 0.85 * night;
    flickerMaterial.color.setScalar(0.25 + 0.75 * night);
    if (flickerColors && root.visible) {
      // TVs cut between tints and flicker ~18 Hz; coals and oven mouths breathe; tea glasses glow steadily.
      flicker.forEach((item, index) => {
        let level = 1, tint = null;
        if (item.kind === "tv") {
          tint = TV_TINTS[Math.floor(unit(Math.floor(timeS * 1.6 + item.phase) + index * 5) * TV_TINTS.length)];
          level = 0.42 + 0.58 * unit(Math.floor(timeS * 18) + index * 31);
        } else if (item.kind === "coal") level = 0.7 + 0.3 * Math.sin(timeS * 3.1 + item.phase) * unit(Math.floor(timeS * 9) + index);
        else if (item.kind === "oven") level = 0.72 + 0.28 * unit(Math.floor(timeS * 12) + index * 7);
        else level = 0.88 + 0.12 * Math.sin(timeS * 2.2 + item.phase);
        for (let q = 0; q < item.floats; q += 3) {
          const o = item.start + q;
          flickerColors[o] = (tint ? tint.r : flickerBase[o]) * level;
          flickerColors[o + 1] = (tint ? tint.g : flickerBase[o + 1]) * level;
          flickerColors[o + 2] = (tint ? tint.b : flickerBase[o + 2]) * level;
        }
      });
      flickerMesh.geometry.getAttribute("color").needsUpdate = true;
    }
    Object.assign(diagnostics, { visible: root.visible, nightWeight: night, camera: cameraPos ? { x: cameraPos.x, z: cameraPos.z } : null });
  }
  update(null, 0, 0, false);

  function dispose() {
    if (diagnostics.disposed) return;
    diagnostics.disposed = true;
    root.removeFromParent();
    for (const mesh of meshes) mesh.geometry.dispose();
    for (const material of materials) material.dispose();
    plateTexture?.dispose();
    root.clear();
  }

  return { root, practicalAnchors, update, diagnostics, dispose };
}
