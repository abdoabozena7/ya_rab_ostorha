import * as THREE from "three";
import { CITY_PROP_PROFILE, cityPropVisualState } from "../core/city-props.js";
import {
  isDiagonalRoad,
  overlaps,
  pointOnRoad,
  roadFrame,
  roadIntersection,
  roadPointAt,
} from "../core/geometry.js";
import { SpatialIndex } from "../core/spatial-index.js";
import { CEL_PALETTE } from "./cel-art-direction.js";
import { applyCelMaterial } from "./cel-shader.js";

function pushOrientedTri(positions, colors, a, b, c, ox, oy, oz) {
  const abx = b[0] - a[0], aby = b[1] - a[1], abz = b[2] - a[2];
  const acx = c[0] - a[0], acy = c[1] - a[1], acz = c[2] - a[2];
  const nx = aby * acz - abz * acy;
  const ny = abz * acx - abx * acz;
  const nz = abx * acy - aby * acx;
  const flip = nx * ox + ny * oy + nz * oz < 0;
  const v1 = flip ? c : b;
  const v2 = flip ? b : c;
  for (const v of [a, v1, v2]) {
    positions.push(v[0], v[1], v[2]);
    colors.push(v[3].r, v[3].g, v[3].b);
  }
}

function finalizeVertexColorGeometry(positions, colors) {
  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute("position", new THREE.Float32BufferAttribute(positions, 3));
  geometry.setAttribute("color", new THREE.Float32BufferAttribute(colors, 3));
  geometry.computeVertexNormals();
  geometry.computeBoundingBox();
  geometry.computeBoundingSphere();
  return geometry;
}

function addTaperedLimb(positions, colors, p0, p1, r0, r1, sides, colBottom, colTop, phase = 0) {
  const dx = p1[0] - p0[0], dy = p1[1] - p0[1], dz = p1[2] - p0[2];
  const len = Math.hypot(dx, dy, dz) || 1;
  const tx = dx / len, ty = dy / len, tz = dz / len;
  // Orthonormal basis perpendicular to limb axis
  let ux = -tz, uy = 0, uz = tx;
  if (Math.hypot(ux, uy, uz) < 1e-3) { ux = 1; uy = 0; uz = 0; }
  const uLen = Math.hypot(ux, uy, uz);
  ux /= uLen; uy /= uLen; uz /= uLen;
  const vx = ty * uz - tz * uy, vy = tz * ux - tx * uz, vz = tx * uy - ty * ux;

  const ring0 = [], ring1 = [];
  for (let i = 0; i < sides; i++) {
    const a0 = phase + (i * Math.PI * 2) / sides;
    const c0 = Math.cos(a0), s0 = Math.sin(a0);
    const ox = ux * c0 + vx * s0, oy = uy * c0 + vy * s0, oz = uz * c0 + vz * s0;
    ring0.push([p0[0] + ox * r0, p0[1] + oy * r0, p0[2] + oz * r0, colBottom, ox, oy, oz]);
    ring1.push([p1[0] + ox * r1, p1[1] + oy * r1, p1[2] + oz * r1, colTop, ox, oy, oz]);
  }
  for (let i = 0; i < sides; i++) {
    const next = (i + 1) % sides;
    const a0 = ring0[i], a1 = ring0[next], b0 = ring1[i], b1 = ring1[next];
    const ox = a0[4] + a1[4], oy = a0[5] + a1[5], oz = a0[6] + a1[6];
    pushOrientedTri(positions, colors, a0, a1, b1, ox, oy, oz);
    pushOrientedTri(positions, colors, a0, b1, b0, ox, oy, oz);
  }
}

function createDatePalmLowerTrunkGeometry() {
  const positions = [], colors = [];
  const barkLight = new THREE.Color(0x6e503b);
  const barkDark = new THREE.Color(0x553c2b);
  const barkMid = new THREE.Color(0x614633);
  const tiers = 7, sides = 7;
  const y0 = 0.06, y1 = 2.35;
  for (let t = 0; t < tiers; t++) {
    const f0 = t / tiers, f1 = (t + 1) / tiers, fm = (t + 0.55) / tiers;
    const yb = y0 + (y1 - y0) * f0;
    const ym = y0 + (y1 - y0) * fm;
    const yt = y0 + (y1 - y0) * f1;
    // Subtle natural organic bow that brings the joint back near x=0 at y=2.35
    const xb = 0.045 * Math.sin(f0 * Math.PI);
    const xm = 0.045 * Math.sin(fm * Math.PI);
    const xt = 0.045 * Math.sin(f1 * Math.PI);
    const rb = (0.225 * (1 - f0) + 0.148 * f0) * 0.94;
    const rm = (0.225 * (1 - fm) + 0.148 * fm) * 1.07; // diamond leaf-scar ridge
    const rt = (0.225 * (1 - f1) + 0.148 * f1) * (t === tiers - 1 ? 1.0 : 0.93);
    const phaseA = (t % 2) * (Math.PI / sides);
    const phaseB = phaseA + Math.PI / (sides * 2);
    addTaperedLimb(positions, colors, [xb, yb, 0], [xm, ym, 0], rb, rm, sides, barkDark, barkLight, phaseA);
    addTaperedLimb(positions, colors, [xm, ym, 0], [xt, yt, 0], rm, rt, sides, barkLight, barkMid, phaseB);
  }
  return finalizeVertexColorGeometry(positions, colors);
}

function createDatePalmUpperCrownGeometry() {
  const positions = [], colors = [];
  const barkLight = new THREE.Color(0x6e503b);
  const barkDark = new THREE.Color(0x553c2b);
  const crownShaft = new THREE.Color(0x684d35);
  const crownTop = new THREE.Color(0x4f5f3a);
  const dateGold = new THREE.Color(0xcf8c2e);
  const dateSun = new THREE.Color(0xe09f3e);
  const dateShade = new THREE.Color(0x9e641b);
  const frondUnder = new THREE.Color(0x334229);
  const frondMid = new THREE.Color(0x4f6139);
  const frondCrest = new THREE.Color(0x6d7d49);
  const drySkirtSun = new THREE.Color(0x8c6d43);
  const drySkirtShade = new THREE.Color(0x695030);
  const tmpA = new THREE.Color(), tmpB = new THREE.Color();

  // 1. Upper diamond-bark trunk continuation (-0.06..1.58 relative to 2.35*s pivot)
  const tiers = 5, sides = 7;
  for (let t = 0; t < tiers; t++) {
    const f0 = t / tiers, f1 = (t + 1) / tiers, fm = (t + 0.55) / tiers;
    const yb = -0.06 + 1.64 * f0, ym = -0.06 + 1.64 * fm, yt = -0.06 + 1.64 * f1;
    const rb = 0.148 * (1 - f0) + 0.126 * f0;
    const rm = (0.148 * (1 - fm) + 0.126 * fm) * 1.08;
    const rt = (0.148 * (1 - f1) + 0.126 * f1) * 0.94;
    const phase = (t % 2) * (Math.PI / sides);
    addTaperedLimb(positions, colors, [0, yb, 0], [0, ym, 0], rb, rm, sides, barkDark, barkLight, phase);
    addTaperedLimb(positions, colors, [0, ym, 0], [0, yt, 0], rm, rt, sides, barkLight, barkDark, phase + 0.22);
  }

  // 2. Fibrous crownshaft (1.52..1.98) + apical cap
  addTaperedLimb(positions, colors, [0, 1.52, 0], [0, 1.78, 0], 0.132, 0.235, 8, barkDark, crownShaft, 0.1);
  addTaperedLimb(positions, colors, [0, 1.78, 0], [0, 1.98, 0], 0.235, 0.155, 8, crownShaft, crownTop, 0.3);
  const apex = [0, 2.05, 0, frondMid];
  for (let i = 0; i < 8; i++) {
    const a0 = 0.3 + (i * Math.PI * 2) / 8, a1 = 0.3 + ((i + 1) * Math.PI * 2) / 8;
    const v0 = [Math.cos(a0) * 0.155, 1.98, Math.sin(a0) * 0.155, crownTop];
    const v1 = [Math.cos(a1) * 0.155, 1.98, Math.sin(a1) * 0.155, crownTop];
    pushOrientedTri(positions, colors, apex, v0, v1, 0, 1, 0);
  }

  // 3. Golden date clusters (0xcf8c2e) hanging beneath the crownshaft
  for (let d = 0; d < 4; d++) {
    const ang = d * (Math.PI * 0.5) + 0.38;
    const ca = Math.cos(ang), sa = Math.sin(ang);
    // Arched orange-gold stalk
    addTaperedLimb(positions, colors, [ca * 0.16, 1.72, sa * 0.16], [ca * 0.32, 1.62, sa * 0.32], 0.032, 0.024, 5, dateShade, dateGold);
    // Faceted 3D golden date bunch (6-sided bipyramid cluster)
    const cx = ca * 0.33, cy = 1.48, cz = sa * 0.33;
    const rx = 0.125, ry = 0.185;
    const topP = [cx, cy + ry, cz, dateSun];
    const botP = [cx, cy - ry, cz, dateShade];
    const midRing = [];
    for (let k = 0; k < 6; k++) {
      const ka = (k * Math.PI * 2) / 6 + ang;
      midRing.push([cx + Math.cos(ka) * rx, cy, cz + Math.sin(ka) * rx, dateGold]);
    }
    for (let k = 0; k < 6; k++) {
      const m0 = midRing[k], m1 = midRing[(k + 1) % 6];
      const ox = (m0[0] + m1[0]) * 0.5 - cx, oz = (m0[2] + m1[2]) * 0.5 - cz;
      pushOrientedTri(positions, colors, topP, m0, m1, ox, 0.45, oz);
      pushOrientedTri(positions, colors, botP, m1, m0, ox, -0.45, oz);
    }
  }

  // 4. Warm dry lower frond skirt (#8c6d43) drooping beneath the crownshaft + 14 fuller layered arching green fronds
  const emitFrond = (azimuth, stations, halfWidths, foldDrops, crestBias, customColors = null) => {
    const ca = Math.cos(azimuth), sa = Math.sin(azimuth);
    const px = -sa, pz = ca; // lateral wing vector
    const spinesTop = [], spinesBot = [], leftWings = [], rightWings = [];
    for (let s = 0; s < stations.length; s++) {
      const [rad, y] = stations[s];
      const hw = halfWidths[s];
      const drop = foldDrops[s];
      const t = s / (stations.length - 1);
      const topCol = customColors
        ? tmpA.copy(customColors[1]).lerp(customColors[0], Math.min(1, 0.45 + t * 0.55)).clone()
        : tmpA.copy(frondMid).lerp(frondCrest, Math.min(1, 0.25 + t * 0.65 + crestBias)).clone();
      const wingCol = customColors
        ? tmpB.copy(customColors[1]).lerp(customColors[0], Math.min(1, 0.20 + t * 0.65)).clone()
        : tmpB.copy(frondUnder).lerp(frondCrest, Math.min(1, 0.15 + t * 0.58 + crestBias * 0.7)).clone();
      const botCol = customColors
        ? customColors[1].clone()
        : tmpA.copy(frondUnder).lerp(frondMid, t * 0.28).clone();
      const sx = ca * rad, sz = sa * rad;
      const thick = 0.044 * (1 - t * 0.65);
      spinesTop.push([sx, y + thick, sz, topCol]);
      spinesBot.push([sx, y - thick * 0.8, sz, botCol]);
      leftWings.push([sx + px * hw, y - drop, sz + pz * hw, wingCol]);
      rightWings.push([sx - px * hw, y - drop, sz - pz * hw, wingCol]);
    }
    // 3 arched segments along the frond (stations 0->1, 1->2, 2->3)
    for (let s = 0; s < 3; s++) {
      const st0 = spinesTop[s], st1 = spinesTop[s + 1];
      const sb0 = spinesBot[s], sb1 = spinesBot[s + 1];
      const lw0 = leftWings[s], lw1 = leftWings[s + 1];
      const rw0 = rightWings[s], rw1 = rightWings[s + 1];
      const outX = ca * 0.25, outZ = sa * 0.25;
      if (s < 2) {
        // Upper sunlit V-folded left & right pinnae blades
        pushOrientedTri(positions, colors, st0, lw0, lw1, outX + px * 0.35, 1, outZ + pz * 0.35);
        pushOrientedTri(positions, colors, st0, lw1, st1, outX + px * 0.35, 1, outZ + pz * 0.35);
        pushOrientedTri(positions, colors, st0, rw1, rw0, outX - px * 0.35, 1, outZ - pz * 0.35);
        pushOrientedTri(positions, colors, st0, st1, rw1, outX - px * 0.35, 1, outZ - pz * 0.35);
        // Solid shaded underside V-faces (ensuring crisp hole-free directional palm shadows)
        pushOrientedTri(positions, colors, sb0, lw1, lw0, -outX, -1, -outZ);
        pushOrientedTri(positions, colors, sb0, sb1, lw1, -outX, -1, -outZ);
        pushOrientedTri(positions, colors, sb0, rw0, rw1, -outX, -1, -outZ);
        pushOrientedTri(positions, colors, sb0, rw1, sb1, -outX, -1, -outZ);
      } else {
        // Tapered pointed outer frond tip segment (station 2 -> tip 3)
        const tip = st1;
        pushOrientedTri(positions, colors, st0, lw0, tip, outX + px * 0.25, 1, outZ + pz * 0.25);
        pushOrientedTri(positions, colors, st0, tip, rw0, outX - px * 0.25, 1, outZ - pz * 0.25);
        pushOrientedTri(positions, colors, sb0, tip, lw0, -outX, -1, -outZ);
        pushOrientedTri(positions, colors, sb0, rw0, tip, -outX, -1, -outZ);
      }
    }
  };

  // Warm sun-baked dry lower frond skirt (#8c6d43) around the lower crownshaft
  const drySkirtPair = [drySkirtSun, drySkirtShade];
  for (let i = 0; i < 8; i++) {
    const az = (i * Math.PI * 2) / 8 + 0.19;
    const skirtReach = 0.78 + (i % 2) * 0.10;
    const skirtDropY = 1.12 + (i % 3) * 0.06;
    emitFrond(
      az,
      [[0.15, 1.66], [0.42, 1.58], [0.64, 1.38], [skirtReach, skirtDropY]],
      [0.10, 0.24, 0.19, 0.0],
      [0.03, 0.10, 0.08, 0.0],
      0.0,
      drySkirtPair,
    );
  }

  // Tier 1 (Lower canopy): 5 wide, full-bodied arching mature fronds
  for (let i = 0; i < 5; i++) {
    const az = (i * Math.PI * 2) / 5 + 0.07 * ((i % 2) ? 1 : -1);
    const reach = 1.90 + (i % 3) * 0.07;
    const dropTip = 1.38 + (i % 2) * 0.10;
    emitFrond(
      az,
      [[0.14, 1.78], [0.80, 2.14], [1.44, 1.92], [reach, dropTip]],
      [0.13, 0.43, 0.34, 0.0],
      [0.04, 0.16, 0.14, 0.0],
      -0.04,
    );
  }
  // Tier 2 (Mid spreading plumose crown): 5 fuller interleaved fronds
  for (let i = 0; i < 5; i++) {
    const az = ((i + 0.5) * Math.PI * 2) / 5 + 0.06 * ((i % 3) - 1);
    const reach = 1.74 + (i % 2) * 0.09;
    emitFrond(
      az,
      [[0.12, 1.88], [0.72, 2.36], [1.32, 2.28], [reach, 1.78]],
      [0.12, 0.40, 0.31, 0.0],
      [0.04, 0.15, 0.12, 0.0],
      0.09,
    );
  }
  // Tier 3 (Upper sunlit fountain crest): 4 steeper arching crown fronds (5 + 5 + 4 = 14 total green fronds)
  for (let i = 0; i < 4; i++) {
    const az = ((i + 0.25) * Math.PI * 2) / 4 + 0.08 * ((i % 2) ? 1 : -1);
    const reach = 1.44 + (i % 2) * 0.08;
    emitFrond(
      az,
      [[0.09, 1.96], [0.56, 2.54], [1.06, 2.58], [reach, 2.18]],
      [0.11, 0.35, 0.27, 0.0],
      [0.03, 0.13, 0.11, 0.0],
      0.22,
    );
  }

  return finalizeVertexColorGeometry(positions, colors);
}

function createNileFicusLowerTrunkGeometry() {
  const positions = [], colors = [];
  const barkLight = new THREE.Color(0x6e503b);
  const barkMid = new THREE.Color(0x5e4432);
  const barkDark = new THREE.Color(0x4d3627);
  const sides = 8;
  const profile = [
    [0.05, 0.305, 0.16, barkDark],  // Flared buttress root base
    [0.34, 0.225, 0.08, barkMid],   // Lower root taper
    [0.88, 0.192, 0.03, barkLight], // Mid-lower trunk
    [1.62, 0.176, 0.02, barkMid],   // Mid-upper trunk
    [2.35, 0.164, 0.00, barkLight], // Clean joint at moving pivot y=2.35
  ];
  const rings = profile.map(([y, r, flute, col], rIdx) => {
    const ring = [];
    for (let i = 0; i < sides; i++) {
      const ang = (i * Math.PI * 2) / sides + rIdx * 0.06;
      const rad = r * (1 + flute * Math.cos(4 * ang));
      const ox = Math.cos(ang), oz = Math.sin(ang);
      ring.push([ox * rad, y, oz * rad, col, ox, oz]);
    }
    return ring;
  });
  for (let r = 0; r < rings.length - 1; r++) {
    for (let i = 0; i < sides; i++) {
      const next = (i + 1) % sides;
      const a0 = rings[r][i], a1 = rings[r][next];
      const b0 = rings[r + 1][i], b1 = rings[r + 1][next];
      pushOrientedTri(positions, colors, a0, a1, b1, a0[4] + a1[4], 0.08, a0[5] + a1[5]);
      pushOrientedTri(positions, colors, a0, b1, b0, a0[4] + a1[4], 0.08, a0[5] + a1[5]);
    }
  }
  return finalizeVertexColorGeometry(positions, colors);
}

function pushFlatFaceTri(positions, colors, p0, p1, p2, ox, oy, oz, faceColor) {
  const abx = p1[0] - p0[0], aby = p1[1] - p0[1], abz = p1[2] - p0[2];
  const acx = p2[0] - p0[0], acy = p2[1] - p0[1], acz = p2[2] - p0[2];
  const nx = aby * acz - abz * acy;
  const ny = abz * acx - abx * acz;
  const nz = abx * acy - aby * acx;
  const flip = nx * ox + ny * oy + nz * oz < 0;
  const v1 = flip ? p2 : p1;
  const v2 = flip ? p1 : p2;
  for (const v of [p0, v1, v2]) {
    positions.push(v[0], v[1], v[2]);
    colors.push(faceColor.r, faceColor.g, faceColor.b);
  }
}

// Un-subdivided 20-facet low-poly icosahedron template (IcosahedronGeometry(1, 0) equivalent — crisp angular facets!)
function buildAngularIcosahedronTemplate() {
  const t = (1 + Math.sqrt(5)) * 0.5;
  const rawVerts = [
    [-1, t, 0], [1, t, 0], [-1, -t, 0], [1, -t, 0],
    [0, -1, t], [0, 1, t], [0, -1, -t], [0, 1, -t],
    [t, 0, -1], [t, 0, 1], [-t, 0, -1], [-t, 0, 1],
  ].map(([x, y, z]) => {
    const l = Math.hypot(x, y, z);
    return [x / l, y / l, z / l];
  });
  const baseFaces = [
    [0, 11, 5], [0, 5, 1], [0, 1, 7], [0, 7, 10], [0, 10, 11],
    [1, 5, 9], [5, 11, 4], [11, 10, 2], [10, 7, 6], [7, 1, 8],
    [3, 9, 4], [3, 4, 2], [3, 2, 6], [3, 6, 8], [3, 8, 9],
    [4, 9, 5], [2, 4, 11], [6, 2, 10], [8, 6, 7], [9, 8, 1],
  ];
  return baseFaces.map(([ia, ib, ic]) => [rawVerts[ia], rawVerts[ib], rawVerts[ic]]);
}

function createNileFicusUpperCrownGeometry() {
  const positions = [], colors = [];
  const barkCollar = new THREE.Color(0x664a37);
  const barkBough = new THREE.Color(0x523b2b);
  // Sun-baked dusty Cairo olive-sage 3-tone palette: sunlit top #6b7a48 / mid #4f5f39 / shade #313d28
  const sunFicus = new THREE.Color(0x6b7a48);
  const midFicus = new THREE.Color(0x4f5f39);
  const shadeFicus = new THREE.Color(0x313d28);

  // 1. Short trunk collar + 4 asymmetric structural boughs supporting irregular multi-clump stepped canopy pads
  addTaperedLimb(positions, colors, [0, -0.06, 0], [0, 0.32, 0], 0.164, 0.144, 7, barkCollar, barkBough);
  const boughs = [
    [[0.02, 0.22, 0.01], [0.68, 1.22, 0.36], 0.116, 0.066],
    [[-0.02, 0.24, 0.02], [-0.66, 1.38, 0.34], 0.114, 0.065],
    [[0.02, 0.22, -0.02], [0.22, 1.18, -0.66], 0.112, 0.064],
    [[-0.02, 0.26, -0.02], [-0.42, 1.54, -0.44], 0.106, 0.060],
  ];
  for (const [p0, p1, r0, r1] of boughs) {
    addTaperedLimb(positions, colors, p0, p1, r0, r1, 6, barkCollar, barkBough);
  }

  const icoTris = buildAngularIcosahedronTemplate();
  const pickThreeToneFaceColor = (pa, pb, pc, ox, oy, oz, tierBias) => {
    const abx = pb[0] - pa[0], aby = pb[1] - pa[1], abz = pb[2] - pa[2];
    const acx = pc[0] - pa[0], acy = pc[1] - pa[1], acz = pc[2] - pa[2];
    let nx = aby * acz - abz * acy;
    let ny = abz * acx - abx * acz;
    let nz = abx * acy - aby * acx;
    if (nx * ox + ny * oy + nz * oz < 0) {
      nx = -nx; ny = -ny; nz = -nz;
    }
    const nLen = Math.hypot(nx, ny, nz) || 1;
    nx /= nLen; ny /= nLen; nz /= nLen;
    const sunDot = -0.56 * nx + 0.70 * ny - 0.44 * nz;
    const score = 0.58 * ny + 0.42 * sunDot + tierBias;
    if (score > 0.22) return sunFicus;
    if (score < -0.16) return shadeFicus;
    return midFicus;
  };

  // Un-subdivided 20-face angular icosahedral Ficus volume (ry/rx >= 0.68, crisp flat facets, ZERO broccoli subdivision!)
  const addAngularIcoCanopy = (cx, cy, cz, rx, ry, rz, yaw, tierBias) => {
    const cyaw = Math.cos(yaw), syaw = Math.sin(yaw);
    const xform = ([ux, uy, uz]) => {
      const rx0 = ux * cyaw + uz * syaw;
      const rz0 = -ux * syaw + uz * cyaw;
      // Stepped Mediterranean tabular underside bevel while preserving tall ry/rx >= 0.68 3D volume
      const yProfile = uy < -0.25 ? -0.25 + (uy + 0.25) * 0.72 : uy * 1.04;
      return [cx + rx0 * rx, cy + yProfile * ry, cz + rz0 * rz];
    };
    for (const [ua, ub, uc] of icoTris) {
      const pa = xform(ua), pb = xform(ub), pc = xform(uc);
      const ox = (pa[0] + pb[0] + pc[0]) / 3 - cx;
      const oy = (pa[1] + pb[1] + pc[1]) / 3 - cy;
      const oz = (pa[2] + pb[2] + pc[2]) / 3 - cz;
      const faceCol = pickThreeToneFaceColor(pa, pb, pc, ox, oy, oz, tierBias);
      pushFlatFaceTri(positions, colors, pa, pb, pc, ox, oy, oz, faceCol);
    }
  };

  // Asymmetric stepped faceted Mediterranean crown drum for irregular multi-clump #DRIVE silhouette
  const addSteppedFacetedTier = (cx, cy, cz, rx, ry, sides, yaw, tierBias) => {
    const bot = [cx, cy - ry * 0.86, cz];
    const top = [cx, cy + ry * 0.96, cz];
    const lowerRing = [], upperRing = [];
    for (let i = 0; i < sides; i++) {
      const ang0 = yaw + (i * Math.PI * 2) / sides;
      const ang1 = ang0 + Math.PI / sides;
      const jitter = 0.88 + 0.16 * ((i * 5 + 1) % 3 === 0 ? 1 : (i % 2 === 0 ? -0.35 : 0.25));
      lowerRing.push([
        cx + Math.cos(ang0) * rx * jitter,
        cy - ry * 0.18,
        cz + Math.sin(ang0) * rx * jitter,
      ]);
      upperRing.push([
        cx + Math.cos(ang1) * rx * 0.76 * jitter,
        cy + ry * 0.48,
        cz + Math.sin(ang1) * rx * 0.76 * jitter,
      ]);
    }
    for (let i = 0; i < sides; i++) {
      const next = (i + 1) % sides;
      const l0 = lowerRing[i], l1 = lowerRing[next];
      const u0 = upperRing[i], u1 = upperRing[next];
      const emit = (a, b, c) => {
        const ox = (a[0] + b[0] + c[0]) / 3 - cx;
        const oy = (a[1] + b[1] + c[1]) / 3 - cy;
        const oz = (a[2] + b[2] + c[2]) / 3 - cz;
        const col = pickThreeToneFaceColor(a, b, c, ox, oy, oz, tierBias);
        pushFlatFaceTri(positions, colors, a, b, c, ox, oy, oz, col);
      };
      emit(bot, l1, l0);
      emit(l0, l1, u0);
      emit(l1, u1, u0);
      emit(u0, u1, top);
    }
  };

  // Irregular multi-clump stepped Cairo Ficus silhouette (6 asymmetric offset foliage pads across 3 heights)
  addAngularIcoCanopy(0.70, 1.32, 0.38, 0.80, 0.56, 0.74, 0.38, -0.07);
  addAngularIcoCanopy(-0.68, 1.48, 0.36, 0.84, 0.59, 0.78, 1.46, -0.02);
  addAngularIcoCanopy(0.24, 1.26, -0.68, 0.78, 0.55, 0.74, 2.58, -0.08);
  addAngularIcoCanopy(-0.46, 1.66, -0.48, 0.76, 0.54, 0.72, 0.94, 0.04);
  addSteppedFacetedTier(0.32, 1.78, -0.12, 0.78, 0.55, 8, 0.62, 0.07);
  addSteppedFacetedTier(-0.14, 2.10, 0.08, 0.92, 0.65, 9, 0.22, 0.15);

  return finalizeVertexColorGeometry(positions, colors);
}

function createCairoSignalPoleGeometry() {
  const positions = [], colors = [];
  const ironDark = new THREE.Color(0x20232a);
  const ironMid = new THREE.Color(0x2a2e37);
  const ochreBand = new THREE.Color(0xdca032);
  const hoodDark = new THREE.Color(0x17191f);

  const addBoxVerts = (cx, cy, cz, w, h, d, col) => {
    const hx = w * 0.5, hy = h * 0.5, hz = d * 0.5;
    const faces = [
      [[cx - hx, cy - hy, cz + hz], [cx + hx, cy - hy, cz + hz], [cx + hx, cy + hy, cz + hz], [cx - hx, cy + hy, cz + hz], 0, 0, 1],
      [[cx + hx, cy - hy, cz - hz], [cx - hx, cy - hy, cz - hz], [cx - hx, cy + hy, cz - hz], [cx + hx, cy + hy, cz - hz], 0, 0, -1],
      [[cx + hx, cy - hy, cz + hz], [cx + hx, cy - hy, cz - hz], [cx + hx, cy + hy, cz - hz], [cx + hx, cy + hy, cz + hz], 1, 0, 0],
      [[cx - hx, cy - hy, cz - hz], [cx - hx, cy - hy, cz + hz], [cx - hx, cy + hy, cz + hz], [cx - hx, cy + hy, cz - hz], -1, 0, 0],
      [[cx - hx, cy + hy, cz + hz], [cx + hx, cy + hy, cz + hz], [cx + hx, cy + hy, cz - hz], [cx - hx, cy + hy, cz - hz], 0, 1, 0],
    ];
    for (const [a, b, c, dPt, nx, ny, nz] of faces) {
      pushFlatFaceTri(positions, colors, a, b, c, nx, ny, nz, col);
      pushFlatFaceTri(positions, colors, a, c, dPt, nx, ny, nz, col);
    }
  };

  // 1. Octagonal cast-iron pedestal + alternating Cairo black-and-ochre vertical signal mast (y = 0..5.72m)
  addTaperedLimb(positions, colors, [0, 0.0, 0], [0, 0.36, 0], 0.22, 0.17, 8, ironDark, ironMid);
  const bandStops = [0.36, 1.08, 1.80, 2.52, 3.24, 3.96, 4.68, 5.56];
  for (let i = 0; i < bandStops.length - 1; i++) {
    const y0 = bandStops[i], y1 = bandStops[i + 1];
    const r0 = 0.132 - i * 0.005, r1 = 0.132 - (i + 1) * 0.005;
    const bandCol = i % 2 === 0 ? ochreBand : ironDark;
    addTaperedLimb(positions, colors, [0, y0, 0], [0, y1, 0], r0, r1, 6, bandCol, bandCol);
  }
  addTaperedLimb(positions, colors, [0, 5.56, 0], [0, 5.76, 0], 0.105, 0.04, 6, ochreBand, ochreBand);

  // 2. Cantilevered overhead mast arm extending +X (3.75m) over approaching traffic lanes + diagonal tie-rod
  addTaperedLimb(positions, colors, [0.05, 5.34, 0], [3.78, 5.42, 0], 0.088, 0.062, 6, ironMid, ironDark);
  addTaperedLimb(positions, colors, [0.06, 5.66, 0], [2.45, 5.40, 0], 0.036, 0.030, 5, ochreBand, ochreBand);
  addBoxVerts(1.15, 5.36, 0, 0.18, 0.18, 0.18, ochreBand);
  addBoxVerts(2.45, 5.39, 0, 0.16, 0.16, 0.16, ochreBand);

  // Helper to emit a 3-aspect Cairo signal backing plate + dark housing + 3 sun-visor hoods (facing -Z & +Z)
  const addSignalHeadHousing = (hx, hy, w, h, depth) => {
    addBoxVerts(hx, hy, 0, w + 0.14, h + 0.14, 0.04, ochreBand);
    addBoxVerts(hx, hy, 0, w, h, depth, ironDark);
    const stepY = h * 0.30;
    for (const k of [1, 0, -1]) {
      const ay = hy + k * stepY;
      // Projecting sun-visor hood facing oncoming drivers (-Z)
      addBoxVerts(hx, ay + 0.095, -(depth * 0.5 + 0.09), w * 0.72, 0.038, 0.18, hoodDark);
      addBoxVerts(hx - w * 0.34, ay + 0.03, -(depth * 0.5 + 0.07), 0.032, 0.13, 0.14, hoodDark);
      addBoxVerts(hx + w * 0.34, ay + 0.03, -(depth * 0.5 + 0.07), 0.032, 0.13, 0.14, hoodDark);
    }
  };

  // Overhead cantilevered 3-aspect signal head (x = 3.25m, y = 4.96m) + lower mast 3-aspect head (x = 0.24m, y = 2.96m)
  addSignalHeadHousing(3.25, 4.96, 0.48, 1.18, 0.28);
  addSignalHeadHousing(0.26, 2.96, 0.38, 0.96, 0.24);

  return finalizeVertexColorGeometry(positions, colors);
}

function createCairoSignalLensesGeometry() {
  const positions = [], colors = [];
  const redGlow = new THREE.Color(0xff3b2f);
  const amberGlow = new THREE.Color(0xffb424);
  const greenGlow = new THREE.Color(0x2fe06e);
  const dimRed = new THREE.Color(0x6e1f1b);
  const dimAmber = new THREE.Color(0x704e14);
  const dimGreen = new THREE.Color(0x185c32);

  const addDiscZ = (cx, cy, cz, rad, sides, col, normalSignZ) => {
    const center = [cx, cy, cz];
    for (let i = 0; i < sides; i++) {
      const a0 = (i * Math.PI * 2) / sides;
      const a1 = ((i + 1) * Math.PI * 2) / sides;
      const p0 = [cx + Math.cos(a0) * rad, cy + Math.sin(a0) * rad, cz];
      const p1 = [cx + Math.cos(a1) * rad, cy + Math.sin(a1) * rad, cz];
      pushFlatFaceTri(positions, colors, center, p0, p1, 0, 0, normalSignZ, col);
    }
  };

  const addThreeAspects = (hx, hy, stepY, rad, zFace, activeIdx) => {
    const offRedGlass = new THREE.Color(0x160909);
    const offAmberGlass = new THREE.Color(0x171107);
    const offGreenGlass = new THREE.Color(0x07160c);
    const frontCols = [
      activeIdx === 0 ? redGlow : offRedGlass,
      activeIdx === 1 ? amberGlow : offAmberGlass,
      activeIdx === 2 ? greenGlow : offGreenGlass,
    ];
    const rearCols = [
      activeIdx === 0 ? dimRed : offRedGlass,
      activeIdx === 1 ? dimAmber : offAmberGlass,
      activeIdx === 2 ? dimGreen : offGreenGlass,
    ];
    for (let k = 0; k < 3; k++) {
      const ay = hy + (1 - k) * stepY;
      addDiscZ(hx, ay, -zFace, rad, 8, frontCols[k], -1);
      addDiscZ(hx, ay, zFace, rad * 0.78, 6, rearCols[k], 1);
    }
  };

  addThreeAspects(3.25, 4.96, 1.18 * 0.30, 0.138, 0.148, 2);
  addThreeAspects(0.26, 2.96, 0.96 * 0.30, 0.112, 0.128, 0);

  return finalizeVertexColorGeometry(positions, colors);
}

function pointClearOfRoads(x, z, allRoads, clearanceM) {
  for (let i = 0; i < allRoads.length; i++) {
    const r = allRoads[i];
    if (!r) continue;
    if (r.supportApron) {
      const ax = r.junctionX ?? r.fixed ?? 0;
      const az = r.junctionZ ?? r.min ?? 0;
      const hw = (r.width ?? 18) * 0.5 + clearanceM;
      if (Math.abs(x - ax) <= hw && Math.abs(z - az) <= hw) return false;
      continue;
    }
    if (isDiagonalRoad(r)) {
      const f = roadFrame(r);
      const dx = x - f.x1, dz = z - f.z1;
      const along = dx * f.ux + dz * f.uz;
      const endPad = (r.width ?? 10) * 0.5 + Math.max(0, clearanceM);
      if (along >= -endPad && along <= f.length + endPad) {
        const lat = Math.abs(-dx * f.uz + dz * f.ux);
        if (lat <= (r.width ?? 10) * 0.5 + clearanceM) return false;
      }
    } else if (pointOnRoad({ x, z }, [r], -clearanceM)) {
      return false;
    }
  }
  return true;
}

function collectMetroSignalsAndCourtyardPalms(world) {
  if (world?.environment !== "metro") return { signals: [], courtyardPalms: [] };
  const allRoads = Array.isArray(world.roads) ? world.roads : [];
  const drivingRoads = Array.isArray(world.drivingRoads)
    ? world.drivingRoads
    : allRoads.filter((r) => r && !r.parkingBay && !r.supportApron);
  if (!drivingRoads.length) return { signals: [], courtyardPalms: [] };

  const statics = (world.statics ?? []).filter((s) => Number.isFinite(s?.x) && Number.isFinite(s?.z));
  const staticIndex = new SpatialIndex(statics, 40);
  const elevAt = (x, z) => (typeof world.terrainElevationAt === "function" ? world.terrainElevationAt(x, z) : 0);

  const clearOfStatics = (x, z, halfFootprint, pad = 0.45) => {
    const probe = { x, z, width: halfFootprint * 2, length: halfFootprint * 2, heading: 0 };
    const near = staticIndex.near(probe, 34);
    for (let i = 0; i < near.length; i++) {
      if (overlaps(probe, near[i], pad)) return false;
    }
    return true;
  };

  // 1. Major Avenue Intersection Cantilevered Cairo Traffic Signals
  const majorRoads = drivingRoads.filter((r) => r.zone === "avenue" || (r.width ?? 0) >= 10.5);
  const rawJunctions = [];
  for (let i = 0; i < majorRoads.length; i++) {
    const a = majorRoads[i];
    for (let j = i + 1; j < majorRoads.length; j++) {
      const b = majorRoads[j];
      const hit = roadIntersection(a, b, 0.5);
      if (!hit) continue;
      let cluster = rawJunctions.find((c) => Math.hypot(c.x - hit.x, c.z - hit.z) < 15.0);
      if (!cluster) {
        cluster = { x: hit.x, z: hit.z, legs: [] };
        rawJunctions.push(cluster);
      }
      if (!cluster.legs.some((l) => l.road === a)) cluster.legs.push({ road: a, along: hit.alongA, crossW: b.width ?? 12 });
      if (!cluster.legs.some((l) => l.road === b)) cluster.legs.push({ road: b, along: hit.alongB, crossW: a.width ?? 12 });
    }
  }

  const signals = [];
  const drivingOnly = drivingRoads.filter((r) => !r.parkingBay && !r.supportApron);
  for (let jIdx = 0; jIdx < rawJunctions.length; jIdx++) {
    const junc = rawJunctions[jIdx];
    let placedAtJunction = 0;
    for (let lIdx = 0; lIdx < junc.legs.length && placedAtJunction < 3; lIdx++) {
      const { road, along, crossW } = junc.legs[lIdx];
      const frame = roadFrame(road);
      for (const dirSign of [-1, 1]) {
        if (placedAtJunction >= 3) break;
        const baseBack = crossW * 0.5 + 3.6;
        for (const extraBack of [0, 3.2, 6.4]) {
          const sPole = along + dirSign * (baseBack + extraBack);
          if (sPole < frame.minAlong + 9 || sPole > frame.maxAlong - 9) continue;
          // Right-hand sidewalk relative to traffic travelling in -dirSign toward the junction:
          // roadPointAt lateral +offset is along (+uz, -ux). Traffic moving along (-dirSign * u) has right-hand side = -dirSign,
          // and we want the pole on that right-hand sidewalk with +X cantilever reaching left (-Right) over the lane!
          // Wait: in pole local space, -Z faces oncoming traffic (+dirSign * u), so pole +Z = -dirSign * u:
          // heading = atan2(-dirSign * frame.ux, -dirSign * frame.uz). Then pole +X = (cos H, -sin H) = (-dirSign * uz, dirSign * ux),
          // which points INWARD from lateral offset = +dirSign * (road.width/2 + 1.38) straight across the approaching lanes!
          const latSide = -dirSign;
          const pt = roadPointAt(road, sPole, latSide * ((road.width ?? 12) * 0.5 + 1.38));
          if (!pointClearOfRoads(pt.x, pt.z, drivingOnly, 0.55)) continue;
          if (!clearOfStatics(pt.x, pt.z, 0.55, 0.35)) continue;
          if (signals.some((prev) => Math.hypot(prev.x - pt.x, prev.z - pt.z) < 8.5)) continue;
          const heading = Math.atan2(-dirSign * frame.ux, -dirSign * frame.uz);
          signals.push({
            id: `metro-signal-${signals.length}`,
            x: pt.x,
            y: 0.07 + elevAt(pt.x, pt.z),
            z: pt.z,
            heading,
          });
          placedAtJunction++;
          break;
        }
      }
    }
  }

  // 2. Decorative Courtyard Date Palms uniformly across West, Central & East Cairo empty blocks / diagonal parcels
  const courtyardPalms = [];
  let minX = Infinity, maxX = -Infinity, minZ = Infinity, maxZ = -Infinity;
  for (let i = 0; i < drivingOnly.length; i++) {
    const f = roadFrame(drivingOnly[i]);
    minX = Math.min(minX, f.x1, f.x2);
    maxX = Math.max(maxX, f.x1, f.x2);
    minZ = Math.min(minZ, f.z1, f.z2);
    maxZ = Math.max(maxZ, f.z1, f.z2);
  }
  if (Number.isFinite(minX)) {
    const pad = 22;
    let cellSeed = 1;
    for (let gx = minX + pad; gx <= maxX - pad; gx += 34) {
      for (let gz = minZ + pad; gz <= maxZ - pad; gz += 34) {
        cellSeed = (Math.imul(cellSeed, 1664525) + 1013904223) >>> 0;
        const jx = gx + (((cellSeed & 0xff) / 255) - 0.5) * 14;
        const jz = gz + ((((cellSeed >>> 8) & 0xff) / 255) - 0.5) * 14;
        // Must sit inside an empty courtyard parcel (clear of roads/sidewalks by >= 6.8m, clear of buildings by >= 3.8m)
        if (!pointClearOfRoads(jx, jz, allRoads, 6.8)) continue;
        if (!clearOfStatics(jx, jz, 1.6, 2.2)) continue;
        // Ensure it belongs to a real street-bounded urban parcel (within 36m of a road), not open outer desert
        if (pointClearOfRoads(jx, jz, drivingOnly, 36.0)) continue;
        if (courtyardPalms.some((p) => Math.hypot(p.x - jx, p.z - jz) < 23.0)) continue;
        const scale = 0.96 + 0.24 * (((cellSeed >>> 16) & 0xff) / 255);
        const yaw = (((cellSeed >>> 24) & 0xff) / 255) * Math.PI * 2;
        courtyardPalms.push({
          id: `metro-courtyard-palm-${courtyardPalms.length}`,
          x: jx,
          y: 0.08 + elevAt(jx, jz),
          z: jz,
          scale,
          yaw,
        });
      }
    }
  }

  return { signals, courtyardPalms };
}

function treeCrownSeed(id) {
  let hash = 0x811c9dc5;
  for (let i = 0; i < id.length; i++) hash = Math.imul(hash ^ id.charCodeAt(i), 0x01000193);
  hash = Math.imul(hash ^ (hash >>> 16), 0x7feb352d);
  return (hash ^ (hash >>> 15)) >>> 0;
}

/** Render residency never adds/removes physical props. All hulls stay in World. */
export function createCityPropsView(scene, world, options = {}) {
  const lowPower = Boolean(options?.lowPower);
  const root = new THREE.Group();
  root.name = "city-solid-reactive-props";
  scene.add(root);
  const geometries = new Set(), materials = new Set(), residents = new Map(), batches = new Map();
  const propSpec = { rimStrength: 0.08, creaseInk: 0.0, shadowDepth: 0.32 };
  const material = (color, roughness = 0.78) => {
    const m = applyCelMaterial(
      new THREE.MeshStandardMaterial({ color, roughness, flatShading: true }),
      propSpec,
    );
    materials.add(m);
    return m;
  };
  const leaf = material(0x4f5f39, 0.82);
  const stone = material(CEL_PALETTE.sidewalkWarmSandstone, 0.84);
  const cedar = material(0x9e6b43, 0.76);
  const cedarDark = material(0x6e492d, 0.80);
  const dark = material(CEL_PALETTE.facadeBalconyIronHex, 0.72);
  const espressoEnamel = material(CEL_PALETTE.shopboardEspressoHex, 0.68);
  const ochreTrim = material(CEL_PALETTE.curbTrafficOchre, 0.62);
  const canvasIvory = material(0xf4ece0, 0.82);
  const canopyMats = [
    material(CEL_PALETTE.awningPaletteHex[0], 0.80),
    material(CEL_PALETTE.awningPaletteHex[1], 0.80),
    material(CEL_PALETTE.awningPaletteHex[2], 0.80),
    material(CEL_PALETTE.awningPaletteHex[3], 0.80),
  ];
  const crateMats = [leaf, material(0xd69a38, 0.78), material(0xc45c40, 0.78)];
  const treeVertexMat = applyCelMaterial(
    new THREE.MeshStandardMaterial({
      vertexColors: true, roughness: 0.80, flatShading: true, shadowSide: THREE.DoubleSide,
    }),
    { rimStrength: 0.08, creaseInk: 0.0, shadowDepth: 0.36 },
  );
  const signalLensMat = new THREE.MeshBasicMaterial({
    name: "cairo-traffic-signal-lenses-mat",
    vertexColors: true,
    toneMapped: false,
  });
  materials.add(treeVertexMat);
  materials.add(signalLensMat);
  const box = new THREE.BoxGeometry(1, 1, 1);
  const palmLowerTrunk = createDatePalmLowerTrunkGeometry();
  const palmUpperCrown = createDatePalmUpperCrownGeometry();
  const ficusLowerTrunk = createNileFicusLowerTrunkGeometry();
  const ficusUpperCrown = createNileFicusUpperCrownGeometry();
  const signalPoleGeo = createCairoSignalPoleGeometry();
  const signalLensGeo = createCairoSignalLensesGeometry();
  const ensureBatch = (geometry, mat, castShadow = true, cap = 512) => {
    const key = `${geometry.uuid}:${mat.uuid}`;
    let batch = batches.get(key);
    if (!batch) {
      batch = new THREE.InstancedMesh(geometry, mat, cap);
      batch.name = `city-prop-batch-${batches.size}`;
      batch.count = 0;
      batch.userData.prewarmInstanceCount = 1;
      batch.frustumCulled = false;
      batch.castShadow = castShadow;
      batch.receiveShadow = castShadow;
      batch.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
      batches.set(key, batch);
      root.add(batch);
    }
    return batch;
  };
  for (const boxMat of [stone, dark, espressoEnamel, cedar, ochreTrim, cedarDark, canvasIvory, ...canopyMats, ...crateMats]) {
    ensureBatch(box, boxMat, true, 512);
  }
  for (const treeGeo of [palmLowerTrunk, palmUpperCrown, ficusLowerTrunk, ficusUpperCrown, signalPoleGeo]) {
    ensureBatch(treeGeo, treeVertexMat, true, 512);
  }
  ensureBatch(signalLensGeo, signalLensMat, false, 256);
  [box, palmLowerTrunk, palmUpperCrown, ficusLowerTrunk, ficusUpperCrown, signalPoleGeo, signalLensGeo]
    .forEach(g => geometries.add(g));
  const add = (parent, geometry, mat, x, y, z, width, height, length, castShadow = true) => {
    const mesh = new THREE.Mesh(geometry, mat);
    mesh.position.set(x, y, z);
    mesh.scale.set(width, height, length);
    mesh.castShadow = castShadow;
    mesh.receiveShadow = castShadow;
    parent.add(mesh);
    return mesh;
  };
  const buildDecorSignal = entry => {
    const group = new THREE.Group();
    group.position.set(entry.x, entry.y, entry.z);
    group.rotation.y = entry.heading;
    const poleMesh = add(group, signalPoleGeo, treeVertexMat, 0, 0, 0, 1, 1, 1, true);
    const lensMesh = add(group, signalLensGeo, signalLensMat, 0, 0, 0, 1, 1, 1, false);
    group.updateMatrix();
    group.updateMatrixWorld(true);
    return { meshes: [poleMesh, lensMesh] };
  };
  const buildDecorCourtyardPalm = entry => {
    const group = new THREE.Group();
    const s = entry.scale;
    const spread = 0.96 + 0.08 * ((entry.yaw / (Math.PI * 2)) % 1);
    const castPalmShadow = !lowPower;
    group.position.set(entry.x, entry.y, entry.z);
    const collar = add(group, box, stone, 0, 0.05 * s, 0, 1.24 * s, 0.10 * s, 1.24 * s, castPalmShadow);
    const bed = add(group, box, dark, 0, 0.068 * s, 0, 0.92 * s, 0.06 * s, 0.92 * s, castPalmShadow);
    const trunk = add(group, palmLowerTrunk, treeVertexMat, 0, 0, 0, s, s, s, castPalmShadow);
    trunk.rotation.y = entry.yaw;
    const crown = add(group, palmUpperCrown, treeVertexMat, 0, 2.35 * s, 0, s * spread, s, s * spread, castPalmShadow);
    crown.rotation.y = entry.yaw;
    group.updateMatrix();
    group.updateMatrixWorld(true);
    return { meshes: [collar, bed, trunk, crown] };
  };
  const build = site => {
    const group = new THREE.Group(), moving = new THREE.Group();
    group.name = site.id;
    group.userData.staticId = site.id;
    group.userData.cityProp = true;
    group.position.set(site.x, site.kind === "city-tree" ? site.y : .12 + (world.terrainElevationAt?.(site.x, site.z) ?? 0), site.z);
    if (site.kind === "city-tree") {
      const s = site.scale;
      const seed = treeCrownSeed(site.id);
      const isDatePalm = (seed % 2) === 0;
      const yaw = (seed >>> 8) * (2 * Math.PI / 0x1000000);
      const spread = .92 + .14 * (seed & 0xff) / 0xff;
      group.userData.treeSpecies = isDatePalm ? "date-palm" : "nile-ficus";
      add(group, box, stone, 0, .045 * s, 0, 1.12 * s, .09 * s, 1.12 * s);
      add(group, box, dark, 0, .062 * s, 0, .86 * s, .06 * s, .86 * s);
      add(group, isDatePalm ? palmLowerTrunk : ficusLowerTrunk, treeVertexMat, 0, 0, 0, s, s, s).rotation.y = yaw;
      moving.position.y = 2.35 * s;
      add(moving, isDatePalm ? palmUpperCrown : ficusUpperCrown, treeVertexMat, 0, 0, 0, s * spread, s, s * spread).rotation.y = yaw;
    } else {
      // The fixed solid counter remains full footprint even after its roof crumples.
      const seed = treeCrownSeed(site.id);
      const canopyMat = canopyMats[seed % canopyMats.length];
      group.rotation.y = site.heading ?? 0;
      add(group, box, espressoEnamel, 0, .08, 0, site.width, .16, site.length);
      add(group, box, cedar, 0, .48, 0, site.width * .97, .68, site.length * .97);
      add(group, box, ochreTrim, 0, .83, 0, site.width * .99, .04, site.length * .99);
      add(group, box, cedarDark, 0, .87, 0, site.width, .06, site.length);
      moving.position.y = .9;
      const upper = Math.max(.25, site.height - .9);
      for (const x of [-1, 1]) for (const z of [-1, 1])
        add(moving, box, dark, x * (site.width / 2 - .055), upper / 2, z * (site.length / 2 - .055), .10, upper, .10);
      // Striped vintage Cairo canvas canopy + #DRIVE espresso/ochre retro fascia valance
      const stripeCount = 5;
      const stripeW = site.width / stripeCount;
      for (let sIdx = 0; sIdx < stripeCount; sIdx++) {
        const sx = ((sIdx + 0.5) / stripeCount - 0.5) * site.width;
        const sMat = sIdx % 2 === 0 ? canopyMat : canvasIvory;
        add(moving, box, sMat, sx, upper - .07, 0, stripeW * .995, .14, site.length);
      }
      add(moving, box, espressoEnamel, 0, upper - .155, 0, site.width * .995, .045, site.length * .995);
      add(moving, box, ochreTrim, 0, upper - .185, 0, site.width * .99, .022, site.length * .99);
      for (let i = 0; i < 5; i++) {
        const cx = (i - 2) * site.width / 6;
        add(moving, box, cedarDark, cx, .045, 0, site.width / 6.6, .09, site.length * .66);
        add(moving, box, crateMats[(seed + i) % crateMats.length], cx, .115, 0, site.width / 7.2, .11, site.length * .60);
      }
    }
    group.add(moving);
    const meshes = [];
    group.traverse(part => { if (part.isMesh) meshes.push(part); });
    group.visible = false;
    root.add(group);
    return { group, moving, meshes, site, state: null };
  };
  let sites = [], statics = null, roadsRef = null, decorEntries = [];
  // Built visuals outlive their residency window so re-entering a block never rebuilds meshes.
  const built = new Map(), decorBuilt = new Map(), decorResidents = new Map(), lastAnchors = [];
  const MAX_BUILT_VISUALS = 512, ANCHOR_RECHECK_M2 = 1.5 * 1.5;
  const anchorsMoved = anchors => {
    if (lastAnchors.length !== anchors.length) return true;
    for (let i = 0; i < anchors.length; i++) {
      const a = anchors[i], l = lastAnchors[i];
      if (!a || l.missing) {
        if (!a !== l.missing) return true;
        continue;
      }
      if ((a.x - l.x) ** 2 + (a.z - l.z) ** 2 >= ANCHOR_RECHECK_M2) return true;
    }
    return false;
  };
  const rememberAnchors = anchors => {
    lastAnchors.length = anchors.length;
    for (let i = 0; i < anchors.length; i++) {
      const a = anchors[i];
      lastAnchors[i] ??= { x: 0, z: 0, missing: true };
      lastAnchors[i].missing = !a;
      if (a) { lastAnchors[i].x = a.x; lastAnchors[i].z = a.z; }
    }
  };
  const update = (anchors = [world.player]) => {
    if (world.config?.cityPropProfile !== CITY_PROP_PROFILE) return;
    let dirty = false;
    const staticsChanged = statics !== world.statics;
    const roadsChanged = roadsRef !== world.roads;
    if (staticsChanged || roadsChanged) {
      statics = world.statics;
      roadsRef = world.roads;
      // Lamp posts and bollards are drawn by the street-surface view; they only need physics here.
      sites = statics.filter(s => s.propImpact && (s.kind === "city-tree" || s.kind === "market-stall"));
      const { signals, courtyardPalms } = collectMetroSignalsAndCourtyardPalms(world);
      decorEntries = [
        ...signals.map(s => ({ ...s, decorKind: "signal" })),
        ...courtyardPalms.map(p => ({ ...p, decorKind: "palm" })),
      ];
      decorBuilt.clear();
      decorResidents.clear();
    }
    // Residency only changes when an anchor travels; the per-prop damage state is checked every call.
    if (staticsChanged || roadsChanged || anchorsMoved(anchors)) {
      rememberAnchors(anchors);
      const wanted = new Set();
      const siteEnterM = lowPower ? 82 : 180;
      const siteReleaseM = lowPower ? 98 : 205;
      for (const site of sites) {
        const reach = residents.has(site.id) ? siteReleaseM : siteEnterM;
        if (!anchors.some(a => a && (a.x - site.x) ** 2 + (a.z - site.z) ** 2 <= reach * reach)) continue;
        wanted.add(site.id);
        let visual = residents.get(site.id) ?? built.get(site.id);
        if (visual && visual.site !== site) {
          visual.group.removeFromParent();
          residents.delete(site.id);
          built.delete(site.id);
          visual = null;
        }
        if (!visual) visual = build(site);
        if (!residents.has(site.id)) {
          residents.set(site.id, visual);
          if (!visual.group.parent) root.add(visual.group);
          dirty = true;
        }
        built.delete(site.id);
        built.set(site.id, visual);
      }
      for (const [id, visual] of residents)
        if (!wanted.has(id)) {
          visual.group.removeFromParent();
          residents.delete(id);
          dirty = true;
        }
      for (const id of built.keys()) {
        if (built.size <= MAX_BUILT_VISUALS) break;
        if (!residents.has(id)) built.delete(id);
      }

      const wantedDecor = new Set();
      const decorEnterM = lowPower ? 88 : 210;
      const decorReleaseM = lowPower ? 104 : 235;
      for (const entry of decorEntries) {
        const reach = decorResidents.has(entry.id) ? decorReleaseM : decorEnterM;
        if (!anchors.some(a => a && (a.x - entry.x) ** 2 + (a.z - entry.z) ** 2 <= reach * reach)) continue;
        wantedDecor.add(entry.id);
        let dVis = decorResidents.get(entry.id) ?? decorBuilt.get(entry.id);
        if (!dVis) {
          dVis = entry.decorKind === "signal" ? buildDecorSignal(entry) : buildDecorCourtyardPalm(entry);
          decorBuilt.set(entry.id, dVis);
        }
        if (!decorResidents.has(entry.id)) {
          decorResidents.set(entry.id, dVis);
          dirty = true;
        }
      }
      for (const id of decorResidents.keys()) {
        if (!wantedDecor.has(id)) {
          decorResidents.delete(id);
          dirty = true;
        }
      }
    }
    for (const visual of residents.values()) {
      const state = cityPropVisualState(world, visual.site);
      const previous = visual.state;
      if (previous && state.damage === previous.damage &&
          state.bendX === previous.bendX && state.bendZ === previous.bendZ &&
          state.crush === previous.crush) continue;
      dirty = true;
      visual.state = state;
      visual.moving.rotation.set(state.bendX, 0, state.bendZ);
      visual.moving.scale.y = 1 - state.crush;
      visual.group.userData.impactDamage = state.damage;
      visual.group.updateMatrix();
      visual.group.updateMatrixWorld(true);
    }
    if (!dirty) return;
    for (const batch of batches.values()) batch.count = 0;
    const packVisualMeshes = meshes => {
      const minCap = Math.min(512, Math.max(64, (residents.size + decorResidents.size) * 4));
      for (const part of meshes) {
        let batch = ensureBatch(part.geometry, part.material, part.castShadow, minCap);
        if (batch.instanceMatrix.count < minCap) {
          root.remove(batch);
          batch.dispose();
          batches.delete(`${part.geometry.uuid}:${part.material.uuid}`);
          batch = ensureBatch(part.geometry, part.material, part.castShadow, minCap);
        }
        if (batch.count < batch.instanceMatrix.count) {
          batch.setMatrixAt(batch.count++, part.matrixWorld);
        }
      }
    };
    for (const visual of residents.values()) packVisualMeshes(visual.meshes);
    for (const dVis of decorResidents.values()) packVisualMeshes(dVis.meshes);
    for (const batch of batches.values()) {
      if (batch.count === 0) continue;
      batch.instanceMatrix.updateRange.offset = 0;
      batch.instanceMatrix.updateRange.count = batch.count * 16;
      batch.instanceMatrix.needsUpdate = true;
    }
  };
  return {
    root, update,
    diagnostics: () => ({ registered: sites.length, resident: residents.size, cached: built.size, drawCalls: batches.size,
      signalCount: decorEntries.filter(e => e.decorKind === "signal").length,
      courtyardPalmCount: decorEntries.filter(e => e.decorKind === "palm").length,
      impacts: sites.filter(s => s.propImpact.hits > 0).map(s => ({ id: s.id, ...s.propImpact })) }),
    dispose() {
      root.removeFromParent(); root.clear(); residents.clear(); built.clear();
      decorResidents.clear(); decorBuilt.clear(); decorEntries = []; lastAnchors.length = 0;
      for (const batch of batches.values()) batch.dispose();
      batches.clear();
      for (const g of geometries) g.dispose();
      for (const m of materials) m.dispose();
    },
  };
}
