import * as THREE from "three";

/**
 * Distant, geographically plausible Greater Cairo skyline landmarks, kept well outside the playable road grid
 * (x <= -538 or x >= 475): the 176 m Cairo Tower on its Nile island, the Saladin Citadel and Muhammad Ali Mosque
 * on a 52 m floodlit Mokattam escarpment (minaret tips at 136 m), a cable-stayed Nile bridge, the Qasr El-Nil
 * truss bridgehead with its four bronze lions and the Nile surface itself with warm reflected shimmer.
 *
 * Presentation only: at most 6,500 triangles in 5 draw calls, no lights (night comes from emissive materials,
 * an additive uplight halo, a revolving crown beacon and 0.67 Hz aviation beacons) and hidden entirely during
 * clean sensor passes.
 */
export const SKYLINE_LIMITS = Object.freeze({ maxTriangles: 6500, maxDrawCalls: 6 });

const TOWER = { x: -690, z: 40, heightM: 176 };
const CITADEL = { x: 575, z: -210, plateauM: 52, heightM: 136 };
const PYLONS = [{ x: -640, z: 245 }, { x: -760, z: 245 }];
const BRIDGEHEAD = { x: -538, z: 188, heading: -0.8393 };
// The opaque ground plane WorldView lays under the whole city sits at y = -0.05, so the strip rides 2 cm above it
// (with a polygon offset) instead of the -0.35 m a sunken river would be hidden at.
const RIVER = Object.freeze({ x0: -860, x1: -542, z0: -420, z1: 420, y: -0.03 });
const hashUnit = (n) => {
  let s = Math.imul((n + 1) | 0, 0x9e3779b1) ^ 0x85ebca6b;
  s = Math.imul(s ^ (s >>> 15), 0x2c1b3c6d);
  s = Math.imul(s ^ (s >>> 12), 0x297a2d39);
  return ((s ^ (s >>> 15)) >>> 0) / 4294967296;
};

const V = (x, y, z) => new THREE.Vector3(x, y, z);
const FACES = [
  [[-1, -1, 1], [1, -1, 1], [1, 1, 1], [-1, 1, 1]],
  [[1, -1, -1], [-1, -1, -1], [-1, 1, -1], [1, 1, -1]],
  [[1, -1, 1], [1, -1, -1], [1, 1, -1], [1, 1, 1]],
  [[-1, -1, -1], [-1, -1, 1], [-1, 1, 1], [-1, 1, -1]],
  [[-1, 1, 1], [1, 1, 1], [1, 1, -1], [-1, 1, -1]],
  [[-1, -1, -1], [1, -1, -1], [1, -1, 1], [-1, -1, 1]],
];

class Soup {
  constructor() { this.position = []; this.normal = []; this.color = []; }
  get triangles() { return this.position.length / 9; }
  tri(a, b, c, colorA, colorB = colorA, colorC = colorA) {
    const n = new THREE.Vector3().subVectors(b, a).cross(new THREE.Vector3().subVectors(c, a)).normalize();
    const cols = [new THREE.Color(colorA), new THREE.Color(colorB), new THREE.Color(colorC)];
    for (const [i, p] of [a, b, c].entries()) {
      this.position.push(p.x, p.y, p.z);
      this.normal.push(n.x, n.y, n.z);
      this.color.push(cols[i].r, cols[i].g, cols[i].b);
    }
  }
  quad(a, b, c, d, color) { this.tri(a, b, c, color); this.tri(a, c, d, color); }
  geometry() {
    const geometry = new THREE.BufferGeometry();
    geometry.setAttribute("position", new THREE.Float32BufferAttribute(this.position, 3));
    geometry.setAttribute("normal", new THREE.Float32BufferAttribute(this.normal, 3));
    geometry.setAttribute("color", new THREE.Float32BufferAttribute(this.color, 3));
    geometry.computeBoundingSphere();
    return geometry;
  }
}

function box(soup, cx, cy, cz, sx, sy, sz, color, yaw = 0, skip = []) {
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

function prism(soup, cx, y0, cz, r0, r1, h, seg, color, cap = true) {
  const top = V(cx, y0 + h, cz);
  for (let i = 0; i < seg; i++) {
    const a0 = i / seg * Math.PI * 2, a1 = (i + 1) / seg * Math.PI * 2;
    const b0 = V(cx + Math.cos(a0) * r0, y0, cz + Math.sin(a0) * r0), b1 = V(cx + Math.cos(a1) * r0, y0, cz + Math.sin(a1) * r0);
    const t0 = V(cx + Math.cos(a0) * r1, y0 + h, cz + Math.sin(a0) * r1), t1 = V(cx + Math.cos(a1) * r1, y0 + h, cz + Math.sin(a1) * r1);
    soup.quad(b1, b0, t0, t1, color);
    if (cap && r1 > 0.01) soup.tri(top, t1, t0, color);
  }
}

function dome(soup, cx, y0, cz, r, ry, seg, rings, color) {
  const ringAt = (k) => {
    const phi = k / rings * Math.PI / 2;
    return { radius: r * Math.cos(phi), y: y0 + ry * Math.sin(phi) };
  };
  for (let k = 0; k < rings; k++) {
    const lo = ringAt(k), hi = ringAt(k + 1);
    for (let i = 0; i < seg; i++) {
      const a0 = i / seg * Math.PI * 2, a1 = (i + 1) / seg * Math.PI * 2;
      const b0 = V(cx + Math.cos(a0) * lo.radius, lo.y, cz + Math.sin(a0) * lo.radius);
      const b1 = V(cx + Math.cos(a1) * lo.radius, lo.y, cz + Math.sin(a1) * lo.radius);
      const t0 = V(cx + Math.cos(a0) * hi.radius, hi.y, cz + Math.sin(a0) * hi.radius);
      const t1 = V(cx + Math.cos(a1) * hi.radius, hi.y, cz + Math.sin(a1) * hi.radius);
      if (hi.radius < 0.01) soup.tri(b1, b0, t0, color); else soup.quad(b1, b0, t0, t1, color);
    }
  }
}

// Square frustum (pylon stems): footprint w0 x d0 at y0 narrowing to w1 x d1 over h.
function frustum(soup, cx, y0, cz, w0, d0, w1, d1, h, color) {
  const at = (sx, sz, y, w, d) => V(cx + sx * w / 2, y, cz + sz * d / 2);
  const ring = [[-1, -1], [1, -1], [1, 1], [-1, 1]];
  for (let i = 0; i < 4; i++) {
    const [ax, az] = ring[i], [bx, bz] = ring[(i + 1) % 4];
    soup.quad(at(bx, bz, y0, w0, d0), at(ax, az, y0, w0, d0), at(ax, az, y0 + h, w1, d1), at(bx, bz, y0 + h, w1, d1), color);
  }
  soup.quad(at(-1, 1, y0 + h, w1, d1), at(1, 1, y0 + h, w1, d1), at(1, -1, y0 + h, w1, d1), at(-1, -1, y0 + h, w1, d1), color);
}

// Two crossed quads read as a thin round member (cable, lattice rib, truss diagonal) from any side; the optional
// second width tapers it.
function ribbon(soup, a, b, width, color, width1 = width) {
  const d = new THREE.Vector3().subVectors(b, a), length = d.length();
  if (length < 1e-6) return;
  const ref = Math.abs(d.y) > 0.9 * length ? V(1, 0, 0) : V(0, 1, 0);
  const s1 = new THREE.Vector3().crossVectors(d, ref).normalize();
  const s2 = new THREE.Vector3().crossVectors(d, s1).normalize();
  for (const s of [s1, s2]) {
    soup.quad(a.clone().addScaledVector(s, -width / 2), b.clone().addScaledVector(s, -width1 / 2),
      b.clone().addScaledVector(s, width1 / 2), a.clone().addScaledVector(s, width / 2), color);
  }
}

// Flat horizontal disc (island parkland, deck tops).
function disc(soup, cx, y, cz, r, seg, color) {
  const c = V(cx, y, cz);
  for (let i = 0; i < seg; i++) {
    const a0 = i / seg * Math.PI * 2, a1 = (i + 1) / seg * Math.PI * 2;
    soup.tri(c, V(cx + Math.cos(a1) * r, y, cz + Math.sin(a1) * r), V(cx + Math.cos(a0) * r, y, cz + Math.sin(a0) * r), color);
  }
}

// Additive glow shell: `strengthAt(f)` (f = 0 at y0, 1 at y0 + h) scales the colour, so it fades to black (invisible
// when added) where it reads as spill rather than as an object.
function glowShell(soup, cx, y0, cz, r0, r1, h, bands, seg, hexBase, strengthAt) {
  const base = new THREE.Color(hexBase);
  for (let k = 0; k < bands; k++) {
    const f0 = k / bands, f1 = (k + 1) / bands, ya = y0 + h * f0, yb = y0 + h * f1;
    const rA = r0 + (r1 - r0) * f0, rB = r0 + (r1 - r0) * f1;
    const cA = base.clone().multiplyScalar(strengthAt(f0)), cB = base.clone().multiplyScalar(strengthAt(f1));
    for (let i = 0; i < seg; i++) {
      const a0 = i / seg * Math.PI * 2, a1 = (i + 1) / seg * Math.PI * 2;
      const p00 = V(cx + Math.cos(a0) * rA, ya, cz + Math.sin(a0) * rA), p01 = V(cx + Math.cos(a1) * rA, ya, cz + Math.sin(a1) * rA);
      const p10 = V(cx + Math.cos(a0) * rB, yb, cz + Math.sin(a0) * rB), p11 = V(cx + Math.cos(a1) * rB, yb, cz + Math.sin(a1) * rB);
      soup.tri(p01, p00, p10, cA, cA, cB);
      soup.tri(p01, p10, p11, cA, cB, cB);
    }
  }
}

// Vertical wall-wash: a flat quad that is bright at its foot and fades to nothing, like a floodlight raking a cliff.
function wash(soup, xFace, y0, y1, zA, zB, hex, strength) {
  const hot = new THREE.Color(hex).multiplyScalar(strength), cold = new THREE.Color(0x000000);
  soup.tri(V(xFace, y0, zA), V(xFace, y0, zB), V(xFace, y1, zB), hot, hot, cold);
  soup.tri(V(xFace, y0, zA), V(xFace, y1, zB), V(xFace, y1, zA), hot, cold, cold);
}

// Long warm glint lying on the water, bright at the emitter end and fading (while fanning outwards) with distance.
function streak(soup, xFrom, xTo, zFrom, zTo, width, y, hex, strength) {
  const hot = new THREE.Color(hex).multiplyScalar(strength), cold = new THREE.Color(0x000000);
  const far = width * 1.7;
  soup.tri(V(xFrom, y, zFrom - width / 2), V(xFrom, y, zFrom + width / 2), V(xTo, y, zTo + far / 2), hot, hot, cold);
  soup.tri(V(xFrom, y, zFrom - width / 2), V(xTo, y, zTo + far / 2), V(xTo, y, zTo - far / 2), hot, cold, cold);
}

// Short ripple dash across the view axis (soft towards both ends): a column of them reads as a broken reflection.
function dash(soup, x, z, len, thick, y, hex, strength) {
  const hot = new THREE.Color(hex).multiplyScalar(strength), cold = hot.clone().multiplyScalar(0.08);
  const c0 = V(x - thick / 2, y, z - len / 2), c1 = V(x + thick / 2, y, z - len / 2);
  const c2 = V(x + thick / 2, y, z + len / 2), c3 = V(x - thick / 2, y, z + len / 2);
  const m0 = V(x - thick / 2, y, z), m1 = V(x + thick / 2, y, z);
  soup.tri(c0, c1, m1, cold, cold, hot);
  soup.tri(c0, m1, m0, cold, hot, hot);
  soup.tri(m0, m1, c2, hot, hot, cold);
  soup.tri(m0, c2, c3, hot, cold, cold);
}

// Cairo Tower on its Gezira island: stepped granite podium, an open 20-rib diamond lattice (two counter-twisting
// families on a hyperboloid), a warm amber core glowing through it, a bright observation-deck collar, a glazed drum,
// the crown and mast, aviation beacons and a revolving crown beam. Mast tip = 176 m.
function buildTower(stone, glass, halo, beacons, anim) {
  const { x, z } = TOWER;
  prism(stone, x, 0, z, 47, 41, 1.8, 24, 0x7a7566);
  disc(stone, x, 1.84, z, 38.5, 24, 0x2f3b2b);
  prism(stone, x, 1.8, z, 27, 25, 5, 16, 0x8b8372);
  prism(stone, x, 6.8, z, 20, 18.5, 4, 16, 0x7f7869);
  const y0 = 10.8, y1 = 138, waist = 7.4, base = 15, t0 = 0.72;
  const k2 = (base * base - waist * waist) / (t0 * t0);
  const radiusAt = (y) => Math.sqrt(waist * waist + k2 * (((y - y0) / (y1 - y0)) - t0) ** 2);
  const ribs = 10, segments = 9, twist = Math.PI * 0.95;
  for (const hand of [-1, 1]) {
    for (let k = 0; k < ribs; k++) {
      let previous = null;
      for (let s = 0; s <= segments; s++) {
        const f = s / segments, y = y0 + (y1 - y0) * f, theta = 2 * Math.PI * k / ribs + hand * twist * f, r = radiusAt(y);
        const point = V(x + Math.cos(theta) * r, y, z + Math.sin(theta) * r);
        if (previous) ribbon(stone, previous.point, point, 2.0 - 0.7 * previous.f, hand < 0 ? 0xb9b4a7 : 0xaaa598, 2.0 - 0.7 * f);
        previous = { point, f };
      }
    }
  }
  for (const f of [0, 0.3, 0.6, 0.92]) {
    const y = y0 + (y1 - y0) * f, r = radiusAt(y);
    for (let i = 0; i < 12; i++) {
      const a0 = i / 12 * Math.PI * 2, a1 = (i + 1) / 12 * Math.PI * 2;
      ribbon(stone, V(x + Math.cos(a0) * r, y, z + Math.sin(a0) * r), V(x + Math.cos(a1) * r, y, z + Math.sin(a1) * r), 1.0, 0x9d988c);
    }
  }
  // Amber core and base floodlight spill read through the open diamonds.
  glowShell(halo, x, y0, z, 4.4, 3.4, y1 - y0, 6, 12, 0xffb347, (f) => 0.95 - 0.4 * f);
  glowShell(halo, x, 0, z, 20, 9, 84, 4, 16, 0xffb347, (f) => 0.42 * (1 - f) ** 1.6);
  // Observation deck: calyx, bright collar, glazed restaurant drum, upper collar, crown, mast.
  prism(stone, x, y1, z, 9.0, 14.6, 7, 16, 0xcfc9ba, false);
  prism(glass, x, 145, z, 14.8, 14.8, 3.2, 16, 0xfff0cc, false);
  prism(glass, x, 148.2, z, 12.4, 12.4, 11, 16, 0x24343c, false);
  prism(stone, x, 159.2, z, 13.4, 13.4, 2.4, 16, 0xe2dccb, false);
  prism(stone, x, 161.6, z, 13.0, 2.6, 6.4, 16, 0x7c858b);
  prism(stone, x, 168, z, 0.9, 0.15, 7.2, 8, 0x4a4d50);
  prism(halo, x, 145.4, z, 15.6, 15.6, 2.4, 16, 0xffd27a, false);
  for (let i = 0; i < 4; i++) {
    const a = i / 4 * Math.PI * 2;
    box(beacons, x + Math.cos(a) * 15.4, 146.6, z + Math.sin(a) * 15.4, 0.9, 0.9, 0.9, 0xffffff);
  }
  box(beacons, x, 175.6, z, 0.8, 0.8, 0.8, 0xffffff);
  // Revolving crown beam: 48 horizontal sectors whose brightness chases an angle that update() advances.
  anim.fan = { start: halo.color.length, sectors: 48 };
  const apex = V(x, 164.2, z), rim = 64;
  for (let i = 0; i < anim.fan.sectors; i++) {
    const a0 = i / anim.fan.sectors * Math.PI * 2, a1 = (i + 1) / anim.fan.sectors * Math.PI * 2;
    const black = new THREE.Color(0x000000);
    halo.tri(apex, V(x + Math.cos(a1) * rim, 164.2, z + Math.sin(a1) * rim), V(x + Math.cos(a0) * rim, 164.2, z + Math.sin(a0) * rim),
      black, black, black);
  }
}

// Saladin Citadel on its Mokattam escarpment: four floodlit limestone strata up to a 52 m plateau (x 530..680 at the
// foot, well east of the playable grid), the crenellated rampart, the Muhammad Ali Mosque (lead central dome,
// four semi-domes, four corner domes) and its twin Ottoman pencil minarets, whose tips stand at 136 m.
function buildCitadel(stone, halo, beacons) {
  const { x, z, plateauM: P } = CITADEL;
  const front = x - 45, back = x + 105;
  const strata = [[0, 14, 0xb9aa8c, 0, 112], [14, 28, 0x9a8d74, 5, 106], [28, 41, 0xc0b190, 10, 100], [41, P, 0xa89a7c, 15, 94]];
  strata.forEach(([ya, yb, color, setback, halfZ], tier) => {
    const xf = front + setback;
    box(stone, (xf + back) / 2, (ya + yb) / 2, z, back - xf, yb - ya, halfZ * 2, color);
    // Outcrops of uneven depth and height break each cliff face into ribs and ravines; a restrained warm
    // floodlight wash climbs every outcrop from its foot.
    const w = halfZ * 2 / 5;
    for (let i = 0; i < 5; i++) {
      const r1 = hashUnit(tier * 31 + i * 3), r2 = hashUnit(tier * 31 + i * 3 + 1);
      const out = 1 + 4.5 * r1, h = (yb - ya) * (0.84 + 0.16 * r2), dz = -halfZ + (i + 0.5) * w, span = w * (0.7 + 0.28 * r2);
      box(stone, xf - out / 2, ya + h / 2, z + dz, out, h, span, new THREE.Color(color).multiplyScalar(0.86 + 0.3 * r1).getHex(), 0, [5]);
      wash(halo, xf - out - 0.25, ya, ya + h, z + dz - span / 2, z + dz + span / 2, 0xff9a3c, 0.26);
    }
  });
  const wallX = front + 15 + 1.2;
  box(stone, wallX, P + 3.2, z, 2.4, 6.4, 188, 0xbdae91);
  box(stone, (wallX + back) / 2, P + 3.2, z - 93, back - wallX, 6.4, 2.4, 0xbdae91);
  box(stone, (wallX + back) / 2, P + 3.2, z + 93, back - wallX, 6.4, 2.4, 0xbdae91);
  for (let i = 0; i < 22; i++) box(stone, wallX, P + 7.4, z - 88 + i * 8.4, 1.5, 1.6, 3.0, 0xcbbf9f, 0, [5]);
  for (let i = 0; i < 8; i++) {
    box(stone, wallX + 8 + i * 14, P + 7.4, z - 93, 3.0, 1.6, 1.5, 0xcbbf9f, 0, [5]);
    box(stone, wallX + 8 + i * 14, P + 7.4, z + 93, 3.0, 1.6, 1.5, 0xcbbf9f, 0, [5]);
  }
  for (const dz of [-93, -45, 45, 93]) {
    prism(stone, wallX, P, z + dz, 5.2, 4.8, 12, 10, 0xbdae91);
    prism(stone, wallX, P + 12, z + dz, 5.4, 0.2, 3.5, 10, 0x7b8488);
  }
  // Muhammad Ali Mosque: hall, drum, lead central dome + four semi-domes + four corner domes, floodlit from below.
  box(stone, x, P + 2, z, 47, 4, 47, 0xd0be94);
  box(stone, x, P + 12, z, 44, 20, 44, 0xe4d1a6);
  prism(stone, x, P + 22, z, 14.6, 14.6, 12, 16, 0xe9dfc8, false);
  prism(stone, x, P + 34, z, 15.6, 15.6, 1.0, 16, 0xdccfae);
  dome(stone, x, P + 35, z, 15.4, 20, 16, 5, 0x7e868c);
  prism(stone, x, P + 55, z, 1.6, 1.1, 3, 8, 0xd9ccaa);
  box(stone, x, P + 60.5, z, 0.4, 5, 0.4, 0xd4af37);
  for (const [dx, dz] of [[19, 0], [-19, 0], [0, 19], [0, -19]]) dome(stone, x + dx, P + 22, z + dz, 7.5, 9, 10, 3, 0x7e868c);
  for (const [dx, dz] of [[19, 19], [-19, 19], [19, -19], [-19, -19]]) dome(stone, x + dx, P + 22, z + dz, 4.5, 5, 8, 2, 0x7e868c);
  wash(halo, x - 22.3, P, P + 22, z - 22, z + 22, 0xffc880, 0.3);
  glowShell(halo, x, P + 22, z, 15.1, 15.0, 12, 3, 16, 0xffc880, (f) => 0.3 * (1 - f));
  // Twin slender Ottoman pencil minarets: two balconies ringed in emerald and warm gold, lead cone, gold finial.
  for (const dz of [-20, 20]) {
    const mx = x - 20.5, mz = z + dz;
    box(stone, mx, P + 7, mz, 4.8, 14, 4.8, 0xd9cdb2);
    prism(stone, mx, P + 14, mz, 2.0, 1.75, 30, 12, 0xd9cdb2, false);
    prism(stone, mx, P + 44.9, mz, 1.7, 1.45, 17.1, 12, 0xd9cdb2, false);
    prism(stone, mx, P + 62.9, mz, 1.45, 1.2, 11.1, 12, 0xd9cdb2, false);
    for (const [y, glow] of [[P + 44, 0x19e36b], [P + 62, 0xffc65a]]) {
      prism(stone, mx, y - 1.6, mz, 1.8, 3.1, 1.6, 12, 0xcbbf9f, false);
      prism(stone, mx, y, mz, 3.1, 3.1, 0.9, 12, 0xe0d4b8);
      prism(halo, mx, y + 0.9, mz, 3.3, 3.3, 0.4, 12, glow, false);
    }
    prism(stone, mx, P + 74, mz, 1.75, 0.1, 6.5, 12, 0x7b8488);
    box(stone, mx, P + 82.2, mz, 0.3, 3.4, 0.3, 0xd4af37);
    box(beacons, mx, P + 83.7, mz, 0.6, 0.6, 0.6, 0xffffff);
  }
}

function buildNileBridge(stone, beacons) {
  for (const { x, z } of PYLONS) {
    for (const dz of [-14, 0, 14]) frustum(stone, x, 8, z + dz, 3.2, 4.0, 2.2, 2.6, 54, 0xa9a59b);
    for (const y of [38, 56]) box(stone, x, y, z, 2.4, 2, 32, 0xa9a59b);
    box(beacons, x, 63.2, z, 0.8, 0.8, 0.8, 0xffffff);
    for (const dz of [-14, 0, 14]) {
      for (const dir of [-1, 1]) {
        for (let i = 0; i < 8; i++) {
          ribbon(stone, V(x, 28 + i * 3.4, z + dz), V(x + dir * (10 + 12 * i), 8.6, z + dz), 0.28, 0xcfe6ff);
        }
      }
    }
  }
  box(stone, -700, 7, 245, 280, 2.8, 36, 0x7c776b);
}

// Nile surface: a 6 x 14 cell grid whose vertex tones carry the daylight look (night darkens it to deep indigo in
// update()), plus warm additive glints lying on it where the tower, its island embankment and the bridge reflect.
function buildRiver(water, halo, anim) {
  const { x0, x1, z0, z1, y } = RIVER, nx = 6, nz = 14;
  const at = (i, j) => V(x0 + (x1 - x0) * i / nx, y, z0 + (z1 - z0) * j / nz);
  const tone = (i, j) => {
    const k = hashUnit(i * 131 + j * 17), bank = i / nx;
    return new THREE.Color().setRGB(0.05 + 0.025 * bank + 0.012 * k, 0.17 + 0.04 * bank + 0.02 * k, 0.21 + 0.03 * bank + 0.02 * k);
  };
  for (let i = 0; i < nx; i++) {
    for (let j = 0; j < nz; j++) {
      const a = at(i, j), b = at(i + 1, j), c = at(i + 1, j + 1), d = at(i, j + 1);
      water.tri(a, d, c, tone(i, j), tone(i, j + 1), tone(i + 1, j + 1));
      water.tri(a, c, b, tone(i, j), tone(i + 1, j + 1), tone(i + 1, j));
    }
  }
  anim.shimmer = { start: halo.color.length, items: [] };
  const item = (build) => {
    const offset = halo.color.length - anim.shimmer.start;
    build();
    anim.shimmer.items.push({ offset, floats: halo.color.length - anim.shimmer.start - offset, phase: hashUnit(anim.shimmer.items.length * 7 + 3) * Math.PI * 2 });
  };
  const glint = (xFrom, xTo, zFrom, zTo, width, hex, strength) => item(() => streak(halo, xFrom, xTo, zFrom, zTo, width, y + 0.02, hex, strength));
  const ripple = (x, z, len, thick, hex, strength) => item(() => dash(halo, x, z, len, thick, y + 0.02, hex, strength));
  // The lit island embankment and glowing shaft mirror towards the Corniche as a widening column of amber ribbons
  // broken by ripple dashes.
  for (let k = 0; k < 14; k++) {
    const r1 = hashUnit(k * 3 + 1), r2 = hashUnit(k * 3 + 2), r3 = hashUnit(k * 3 + 3), xs = TOWER.x + 50 + r1 * 5;
    glint(xs, Math.min(RIVER.x1 - 3, xs + 46 + r3 * 60), TOWER.z + (r1 - 0.5) * 24, TOWER.z + (r2 - 0.5) * 42, 2 + r2 * 4, 0xffb060, 0.5 + 0.5 * r2);
  }
  for (let k = 0; k < 44; k++) {
    const r1 = hashUnit(200 + k * 2), r2 = hashUnit(201 + k * 2), t = k / 44, x = TOWER.x + 52 + t * 96;
    ripple(x, TOWER.z + (r1 - 0.5) * (14 + 54 * t), 4 + r2 * (10 + 14 * t), 0.7 + 0.9 * t, 0xffbe70, 0.55 * (1 - 0.55 * t) + 0.3 * r2);
  }
  // Pylon floodlights and deck lamps of the cable-stayed bridge.
  for (const [p, { x, z }] of PYLONS.entries()) {
    for (let k = 0; k < 6; k++) {
      const r1 = hashUnit(100 + p * 20 + k), r2 = hashUnit(101 + p * 20 + k);
      glint(x + 4, x + 34 + r1 * 38, z + (r2 - 0.5) * 24, z + (r2 - 0.5) * 40, 1.6 + r1 * 2.6, 0xffc27a, 0.42 + 0.4 * r2);
    }
  }
  for (let i = 0; i < 9; i++) {
    for (const side of [-1, 1]) ripple(-820 + i * 31, 245 + side * 22, 12 + hashUnit(300 + i) * 8, 1.4, 0xffcf8a, 0.7);
  }
  anim.shimmer.end = halo.color.length;
}

// Qasr El-Nil: steel truss bridge from the bridgehead and the four Jacquemart bronze lions facing the river.
function buildBridgehead(stone) {
  const { x, z, heading } = BRIDGEHEAD, dx = Math.sin(heading), dz = Math.cos(heading);
  const sx = -dz, sz = dx;
  const at = (u, y, v) => V(x + dx * u + sx * v, y, z + dz * u + sz * v);
  const centre = (u, y, v) => at(u, y, v);
  const first = 14, length = 130, mid = first + length / 2;
  const c = centre(mid, 3, 0);
  box(stone, c.x, 3, c.z, 14, 1.2, length, 0x4a5058, heading);
  for (const v of [-7, 7]) {
    const top = centre(mid, 7.4, v), bottom = centre(mid, 2, v);
    box(stone, top.x, 7.4, top.z, 0.7, 0.7, length, 0x4a5058, heading);
    box(stone, bottom.x, 2, bottom.z, 0.7, 0.7, length, 0x4a5058, heading);
    for (let i = 0; i <= 13; i++) {
      const u = first + i * 10;
      ribbon(stone, at(u, 2, v), at(u, 7.4, v), 0.5, 0x4a5058);
      if (i < 13) ribbon(stone, at(u, i % 2 ? 7.4 : 2, v), at(u + 10, i % 2 ? 2 : 7.4, v), 0.45, 0x4a5058);
    }
  }
  for (const v of [-8.5, 8.5]) {
    const p = centre(first, 4.5, v);
    box(stone, p.x, 4.5, p.z, 4, 9, 4, 0x8f8878, heading);
  }
  for (const u of [14, 24]) {
    for (const v of [-9, 9]) {
      const p = centre(u, 0, v);
      box(stone, p.x, 1.0, p.z, 2.2, 2, 3.4, 0x8f8878, heading);
      box(stone, p.x, 3.0, p.z, 1.2, 1.0, 2.4, 0x5b4630, heading);
      const head = centre(u + 1.5, 3.6, v);
      box(stone, head.x, 3.6, head.z, 0.9, 0.9, 0.9, 0x5b4630, heading);
      box(stone, p.x, 3.6, p.z, 1.3, 1.3, 0.8, 0x4a3724, heading);
    }
  }
}

export function createCairoSkylineLandmarks(world, { applyMaterial } = {}) {
  const root = new THREE.Group();
  root.name = "cairo-skyline-landmarks";
  const finish = (material) => (typeof applyMaterial === "function" ? applyMaterial(material) ?? material : material);
  const stone = new Soup(), glass = new Soup(), halo = new Soup(), beacons = new Soup(), water = new Soup();
  const anim = {};
  buildTower(stone, glass, halo, beacons, anim);
  buildCitadel(stone, halo, beacons);
  buildNileBridge(stone, beacons);
  buildBridgehead(stone);
  buildRiver(water, halo, anim);

  const stoneMaterial = finish(new THREE.MeshStandardMaterial({
    name: "cairo-skyline-masonry", vertexColors: true, roughness: 0.92, metalness: 0, fog: true,
    side: THREE.DoubleSide, emissive: new THREE.Color(0xffa14a), emissiveIntensity: 0,
  }));
  const glassMaterial = finish(new THREE.MeshStandardMaterial({
    name: "cairo-skyline-glass", vertexColors: true, roughness: 0.25, metalness: 0.3, fog: true,
    emissive: new THREE.Color(0xffd8a0), emissiveIntensity: 0,
  }));
  const haloMaterial = new THREE.MeshBasicMaterial({
    name: "cairo-skyline-uplight", vertexColors: true, transparent: true, blending: THREE.AdditiveBlending,
    depthWrite: false, side: THREE.DoubleSide, fog: false, polygonOffset: true, polygonOffsetFactor: -2, polygonOffsetUnits: -8,
  });
  const beaconMaterial = new THREE.MeshBasicMaterial({ name: "cairo-skyline-aviation-beacon", color: 0xff2a1a, fog: true });
  const waterMaterial = new THREE.MeshBasicMaterial({
    name: "cairo-nile-surface", vertexColors: true, fog: true, side: THREE.DoubleSide,
    polygonOffset: true, polygonOffsetFactor: -1, polygonOffsetUnits: -4,
  });
  const parts = [[stone, stoneMaterial, "masonry"], [glass, glassMaterial, "glass"],
    [halo, haloMaterial, "uplight"], [beacons, beaconMaterial, "beacons"], [water, waterMaterial, "river"]];
  const meshes = parts.map(([soup, material, name]) => {
    const mesh = new THREE.Mesh(soup.geometry(), material);
    mesh.name = `cairo-skyline-${name}`;
    mesh.frustumCulled = false;
    mesh.castShadow = mesh.receiveShadow = false;
    root.add(mesh);
    return mesh;
  });
  const [stoneMesh, glassMesh, haloMesh, beaconMesh, waterMesh] = meshes;
  const haloColors = haloMesh.geometry.getAttribute("color").array;
  const shimmerBase = haloColors.slice(anim.shimmer.start, anim.shimmer.end);

  const landmarks = [
    { id: "cairo-tower", nameAr: "برج القاهرة", x: TOWER.x, z: TOWER.z, heightM: TOWER.heightM },
    { id: "citadel-skyline", nameAr: "قلعة صلاح الدين وجامع محمد علي", x: CITADEL.x, z: CITADEL.z, heightM: CITADEL.heightM },
    { id: "nile-cable-stayed-bridge", nameAr: "محور روض الفرج", x: PYLONS[0].x, z: PYLONS[0].z, heightM: 64 },
    { id: "qasr-el-nil-bridgehead", nameAr: "كوبري قصر النيل", x: BRIDGEHEAD.x, z: BRIDGEHEAD.z, heightM: 14 },
  ];
  // Every vertex must clear the playable corridor (x in (-538, 475)); counted once at build time as evidence.
  let insideCorridor = 0, maxY = 0;
  for (const [soup] of parts) {
    for (let i = 0; i < soup.position.length; i += 3) {
      if (soup.position[i] > -538 && soup.position[i] < 475) insideCorridor++;
      if (soup.position[i + 1] > maxY) maxY = soup.position[i + 1];
    }
  }
  const diagnostics = {
    triangles: parts.reduce((sum, [soup]) => sum + soup.triangles, 0),
    drawCalls: meshes.length, pointLights: 0, maxTriangles: SKYLINE_LIMITS.maxTriangles, landmarks,
    river: { ...RIVER, triangles: water.triangles, shimmerStreaks: anim.shimmer.items.length },
    corridor: { clearOutsideX: [-538, 475], verticesInside: insideCorridor }, maxHeightM: maxY,
    visible: true, nightWeight: 1, beaconOn: false, beamAngle: 0, disposed: false,
    withinBudget: true, world: Boolean(world),
  };
  diagnostics.withinBudget = diagnostics.triangles <= SKYLINE_LIMITS.maxTriangles && diagnostics.drawCalls <= SKYLINE_LIMITS.maxDrawCalls;

  const fanColor = new THREE.Color(0xffd68a), dayWater = new THREE.Color(), nightWater = new THREE.Color(0.09, 0.04, 0.16);
  function update(timeS = 0, nightWeight = 1, sensorClean = false) {
    if (diagnostics.disposed) return;
    const night = Math.max(0, Math.min(1, Number.isFinite(nightWeight) ? nightWeight : 0));
    root.visible = sensorClean !== true;
    stoneMaterial.emissiveIntensity = 0.12 * night;
    glassMaterial.emissiveIntensity = 1.3 * night;
    haloMesh.visible = night > 0.02;
    haloMaterial.color.setScalar(night);
    waterMaterial.color.copy(dayWater.setRGB(1, 1, 1)).lerp(nightWater, night);
    // Aviation red flashes at 0.67 Hz (1.5 s period, lit for the first third), dimly visible by day.
    const on = ((timeS * 0.67) % 1 + 1) % 1 < 0.34;
    beaconMaterial.color.setHex(0xff2a1a).multiplyScalar((on ? 1 : 0.07) * (0.45 + 0.55 * night));
    // Crown beam: one revolution per 4 s with two opposite arms; each sector peaks as an arm passes it.
    const angle = ((timeS / 4) % 1 + 1) % 1 * Math.PI * 2, { sectors, start } = anim.fan;
    for (let i = 0; i < sectors; i++) {
      const lobe = Math.abs(Math.cos((i + 0.5) / sectors * Math.PI * 2 - angle)) ** 40, hot = lobe, edge = hot * 0.3;
      const o = start + i * 9;
      haloColors[o] = fanColor.r * hot; haloColors[o + 1] = fanColor.g * hot; haloColors[o + 2] = fanColor.b * hot;
      for (const q of [3, 6]) {
        haloColors[o + q] = fanColor.r * edge; haloColors[o + q + 1] = fanColor.g * edge; haloColors[o + q + 2] = fanColor.b * edge;
      }
    }
    // Water glints twinkle slowly and independently.
    for (const { offset, floats, phase } of anim.shimmer.items) {
      const k = 0.72 + 0.28 * Math.sin(timeS * 1.7 + phase);
      for (let q = 0; q < floats; q++) haloColors[anim.shimmer.start + offset + q] = shimmerBase[offset + q] * k;
    }
    haloMesh.geometry.getAttribute("color").needsUpdate = true;
    Object.assign(diagnostics, { visible: root.visible, nightWeight: night, beaconOn: on, beamAngle: angle });
  }
  update(0, 0, false);

  function dispose() {
    if (diagnostics.disposed) return;
    diagnostics.disposed = true;
    root.removeFromParent();
    for (const mesh of meshes) mesh.geometry.dispose();
    for (const [, material] of parts) material.dispose();
    root.clear();
  }

  return { root, update, diagnostics, dispose, meshes: { stoneMesh, glassMesh, haloMesh, beaconMesh, waterMesh } };
}
