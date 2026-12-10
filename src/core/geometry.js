import { KING_LONG_MICROBUS, PLAYER_VEHICLE, playerVehicleDimensions } from "./vehicle-spec.js";

const EPS = 1e-7;
export const CITY_INTEGRITY_V1 = "city-integrity-v1";
export const CIRCULAR_CONTACT_TOLERANCE_M = 1e-7;
// The index is approximate; cache hits always compare the exact heading.
const TRIG_MASK = 127;
const trigHeading = new Float64Array(TRIG_MASK + 2).fill(NaN);
const trigSin = new Float64Array(TRIG_MASK + 2);
const trigCos = new Float64Array(TRIG_MASK + 2);
trigHeading[0] = 0;
trigCos[0] = 1;

function rememberHeading(heading) {
  const bucket = heading === 0 ? 0 : 1 + (((heading * 16384) | 0) & TRIG_MASK);
  if (heading !== 0 && trigHeading[bucket] !== heading) {
    trigHeading[bucket] = heading;
    trigSin[bucket] = Math.sin(heading);
    trigCos[bucket] = Math.cos(heading);
  }
  return bucket;
}

export const distance = (a, b) => {
  const dx = a.x - b.x, dz = a.z - b.z;
  return dx === 0 && dz === 0 ? 0 : Math.hypot(dx, dz);
};
export const angleDelta = (a, b) =>
  Math.atan2(Math.sin(a - b), Math.cos(a - b));
export function corners(body, gap = 0, out = [{ x: 0, z: 0 }, { x: 0, z: 0 }, { x: 0, z: 0 }, { x: 0, z: 0 }]) {
  const heading = body.heading ?? 0;
  const i = rememberHeading(heading);
  const s = heading === 0 ? heading : trigSin[i], c = trigCos[i];
  const l = (body.length ?? 0) / 2 + gap, w = (body.width ?? 0) / 2 + gap;
  const cw = c * w, sw = -s * w, sl = s * l, cl = c * l;
  const x = body.x, z = body.z;
  out[0].x = x - cw - sl; out[0].z = z - sw - cl;
  out[1].x = x + cw - sl; out[1].z = z + sw - cl;
  out[2].x = x + cw + sl; out[2].z = z + sw + cl;
  out[3].x = x - cw + sl; out[3].z = z - sw + cl;
  return out;
}

function rectangleVertexToEdgeGap(vertices, edges, best) {
  let conservativeBestSq = best * best * 1.000000000000004 + 1e-12;
  for (let i = 0; i < 4; i++) {
    const { x: px, z: pz } = vertices[i];
    for (let j = 0; j < 4; j++) {
      const { x: ax, z: az } = edges[j];
      const { x: bx, z: bz } = edges[(j + 1) & 3];
      const vx = bx - ax, vz = bz - az;
      const lenSq = vx * vx + vz * vz;
      let dx = px - ax, dz = pz - az;
      if (!(lenSq <= 1e-12)) {
        const t = Math.max(0, Math.min(1, (dx * vx + dz * vz) / lenSq));
        dx = px - (ax + t * vx);
        dz = pz - (az + t * vz);
      }
      // Only reject obvious non-winners; compute the original exact gap at ties.
      if (dx * dx + dz * dz > conservativeBestSq) continue;
      const gap = Math.hypot(dx, dz);
      if (gap < best) {
        best = gap;
        conservativeBestSq = best * best * 1.000000000000004 + 1e-12;
      }
    }
  }
  return best;
}

// For disjoint rectangles, the closest perimeter points include a vertex of at least one rectangle.
export function rectanglePerimeterGapM(a, b) {
  return rectangleVertexToEdgeGap(b, a, rectangleVertexToEdgeGap(a, b, Infinity));
}

const usesTyreContact = body => body.spec?.cityIntegrity === CITY_INTEGRITY_V1;

function frontSteerAngles(body, dimensions) {
  const max = dimensions.maxSteerRad;
  const steer = Math.max(-max, Math.min(max, body.steer ?? 0));
  if (Math.abs(steer) < 1e-10) return [0, 0];
  // The same inner and outer Ackermann angles as the running-gear state.
  const { wheelbaseM, trackM } = dimensions;
  const radius = wheelbaseM / Math.tan(Math.abs(steer));
  const inner = Math.atan(wheelbaseM / (radius - trackM / 2));
  const outer = Math.atan(wheelbaseM / (radius + trackM / 2));
  return steer > 0 ? [outer, inner] : [-inner, -outer];
}

function tyreOutline(width, radius, section) {
  const near = section.map(([across, radial]) => [width * across, radius * radial]);
  const far = near.slice().reverse();
  return [
    ...near.map(([x, z]) => [-x, -z]), ...far.map(([x, z]) => [x, -z]),
    ...near, ...far.map(([x, z]) => [-x, z]),
  ];
}

// Plan silhouettes include the rounded shoulders and tread at any spin angle.
const SUV_TYRE = tyreOutline(.25, PLAYER_VEHICLE.wheelRadiusM, [[.5, .955], [.36, 1.005]]);
const MICROBUS_TYRE = tyreOutline(KING_LONG_MICROBUS.wheelWidthM, KING_LONG_MICROBUS.wheelRadiusM,
  [[.5, .78], [.47, .92], [.38, .985], [.27, 1]]);
const SUV_TYRE_RAD_M = Math.hypot(0.125, PLAYER_VEHICLE.wheelRadiusM * 1.005) + 0.02;
const MICROBUS_TYRE_RAD_M = Math.hypot(KING_LONG_MICROBUS.wheelWidthM * 0.5, KING_LONG_MICROBUS.wheelRadiusM * 1.005) + 0.02;

const _tyreSlotBuffers = [
  [
    Array.from({ length: 16 }, () => ({ x: 0, z: 0 })),
    Array.from({ length: 16 }, () => ({ x: 0, z: 0 })),
  ],
  [
    Array.from({ length: 16 }, () => ({ x: 0, z: 0 })),
    Array.from({ length: 16 }, () => ({ x: 0, z: 0 })),
  ],
];
const _tyreSlotResults = [
  { count: 0, p0: null, p1: null, len: 0 },
  { count: 0, p0: null, p1: null, len: 0 },
];
const _cornersScratchA = [{ x: 0, z: 0 }, { x: 0, z: 0 }, { x: 0, z: 0 }, { x: 0, z: 0 }];
const _cornersScratchB = [{ x: 0, z: 0 }, { x: 0, z: 0 }, { x: 0, z: 0 }, { x: 0, z: 0 }];

function fillCornersPad(body, gap, out) {
  const h = body.heading ?? 0;
  const s = h === 0 ? 0 : Math.sin(h), c = h === 0 ? 1 : Math.cos(h);
  const l = (body.length ?? 0) / 2 + gap, w = (body.width ?? 0) / 2 + gap;
  const cw = c * w, sw = s * w, sl = s * l, cl = c * l;
  const x = body.x, z = body.z;
  out[0].x = x - cw - sl; out[0].z = z + sw - cl;
  out[1].x = x + cw - sl; out[1].z = z - sw - cl;
  out[2].x = x + cw + sl; out[2].z = z - sw + cl;
  out[3].x = x - cw + sl; out[3].z = z + sw + cl;
  return out;
}

function steeredTyresNearOther(body, otherX, otherZ, otherRadius, gap) {
  const dimensions = playerVehicleDimensions(body);
  const scale = body.giantScale ?? 1;
  const halfTrack = (dimensions.trackM * scale) * 0.5;
  const frontZ = (dimensions.wheelbaseM * 0.5 + (dimensions.axleCenterZM ?? 0)) * scale;
  const h = body.heading ?? 0;
  const i = rememberHeading(h);
  const s = trigSin[i], c = trigCos[i];
  const fx = body.x + s * frontZ, fz = body.z + c * frontZ;
  const tyreR = (dimensions === KING_LONG_MICROBUS ? MICROBUS_TYRE_RAD_M : SUV_TYRE_RAD_M) * scale;
  const reach = halfTrack + tyreR + otherRadius + Math.abs(gap) + 0.05;
  const dx = otherX - fx, dz = otherZ - fz;
  return !(dx * dx + dz * dz > reach * reach);
}

function fillSteeredTyrePolygons(body, pad, slotIdx) {
  const res = _tyreSlotResults[slotIdx];
  res.count = 0;
  const dimensions = playerVehicleDimensions(body);
  const max = dimensions.maxSteerRad;
  const rawSteer = Math.max(-max, Math.min(max, body.steer ?? 0));
  if (Math.abs(rawSteer) < 1e-10) return res;
  const { wheelbaseM, trackM } = dimensions;
  const turnRadius = wheelbaseM / Math.tan(Math.abs(rawSteer));
  const inner = Math.atan(wheelbaseM / (turnRadius - trackM / 2));
  const outer = Math.atan(wheelbaseM / (turnRadius + trackM / 2));
  const a0 = rawSteer > 0 ? outer : -inner;
  const a1 = rawSteer > 0 ? inner : -outer;

  const scale = body.giantScale ?? 1;
  const halfTrack = (trackM * scale) / 2;
  const frontZ = (wheelbaseM / 2 + (dimensions.axleCenterZM ?? 0)) * scale;
  const outline = dimensions === KING_LONG_MICROBUS ? MICROBUS_TYRE : SUV_TYRE;
  const oLen = outline.length;
  res.len = oLen;
  const h = body.heading ?? 0;
  const chassisS = Math.sin(h), chassisC = Math.cos(h);
  const halfWPad = body.width / 2 + pad;
  const halfLPad = body.length / 2 + pad;
  const bufs = _tyreSlotBuffers[slotIdx];

  for (let i = 0; i < 2; i++) {
    const steer = i === 0 ? a0 : a1;
    const sideX = i === 0 ? -halfTrack : halfTrack;
    const s = Math.sin(steer), c = Math.cos(steer);
    let contained = true;
    const polyBuf = bufs[res.count];
    for (let k = 0; k < oLen; k++) {
      const pt = outline[k];
      const ox = pt[0], oz = pt[1];
      const tx = ox * scale + Math.sign(ox) * pad;
      const tz = oz * scale + Math.sign(oz) * pad;
      const localX = sideX + c * tx + s * tz;
      const localZ = frontZ - s * tx + c * tz;
      if (Math.abs(localX) > halfWPad || Math.abs(localZ) > halfLPad) contained = false;
      const v = polyBuf[k];
      v.x = body.x + chassisC * localX + chassisS * localZ;
      v.z = body.z - chassisS * localX + chassisC * localZ;
    }
    if (!contained) {
      if (res.count === 0) res.p0 = polyBuf;
      else res.p1 = polyBuf;
      res.count++;
    }
  }
  return res;
}

function steeredTyrePolygons(body, pad = 0) {
  const dimensions = playerVehicleDimensions(body);
  const scale = body.giantScale ?? 1;
  const halfTrack = dimensions.trackM * scale / 2;
  const frontZ = (dimensions.wheelbaseM / 2 + (dimensions.axleCenterZM ?? 0)) * scale;
  const outline = dimensions === KING_LONG_MICROBUS ? MICROBUS_TYRE : SUV_TYRE;
  const chassisS = Math.sin(body.heading ?? 0), chassisC = Math.cos(body.heading ?? 0);
  const tyres = [];
  for (const [i, steer] of frontSteerAngles(body, dimensions).entries()) {
    const sideX = i === 0 ? -halfTrack : halfTrack;
    const s = Math.sin(steer), c = Math.cos(steer);
    let contained = true;
    const polygon = outline.map(([x, z]) => {
      const tx = x * scale + Math.sign(x) * pad, tz = z * scale + Math.sign(z) * pad;
      const localX = sideX + c * tx + s * tz, localZ = frontZ - s * tx + c * tz;
      if (Math.abs(localX) > body.width / 2 + pad || Math.abs(localZ) > body.length / 2 + pad)
        contained = false;
      return {
        x: body.x + chassisC * localX + chassisS * localZ,
        z: body.z - chassisS * localX + chassisC * localZ,
      };
    });
    if (!contained) tyres.push(polygon);
  }
  return tyres;
}

function hasSteeredTyres(body) {
  return body.type === "vehicle" && usesTyreContact(body) && Math.abs(body.steer ?? 0) >= 1e-10;
}

function polygonGapN(a, aLen, b, bLen) {
  let separation = -Infinity;
  for (let pass = 0; pass < 2; pass++) {
    const shape = pass === 0 ? a : b;
    const sLen = pass === 0 ? aLen : bLen;
    for (let i = 0; i < sLen; i++) {
      const from = shape[i], to = shape[i + 1 === sLen ? 0 : i + 1];
      const dx = to.x - from.x, dz = to.z - from.z, len = Math.hypot(dx, dz);
      if (len <= EPS) continue;
      const x = dz / len, z = -dx / len;
      let aMin = Infinity, aMax = -Infinity, bMin = Infinity, bMax = -Infinity;
      for (let k = 0; k < aLen; k++) {
        const p = a[k];
        const d = (p.x - from.x) * x + (p.z - from.z) * z;
        if (d < aMin) aMin = d;
        if (d > aMax) aMax = d;
      }
      for (let k = 0; k < bLen; k++) {
        const p = b[k];
        const d = (p.x - from.x) * x + (p.z - from.z) * z;
        if (d < bMin) bMin = d;
        if (d > bMax) bMax = d;
      }
      const forward = bMin - aMax, reverse = aMin - bMax;
      const gap = forward >= reverse ? forward : reverse;
      if (gap >= -EPS) return gap;
      if (gap > separation) separation = gap;
    }
  }
  return separation;
}

function tyreOverlapsCircleN(tyre, tLen, circle, gap) {
  const radius = circle.radius + gap - CIRCULAR_CONTACT_TOLERANCE_M;
  if (radius <= 0) return false;
  let inside = true;
  const cx = circle.x, cz = circle.z, r2 = radius * radius;
  for (let i = 0; i < tLen; i++) {
    const from = tyre[i], to = tyre[i + 1 === tLen ? 0 : i + 1];
    const dx = to.x - from.x, dz = to.z - from.z;
    const ox = cx - from.x, oz = cz - from.z;
    if (dx * oz < dz * ox) inside = false;
    const t = Math.max(0, Math.min(1, (ox * dx + oz * dz) / (dx * dx + dz * dz)));
    const ex = ox - t * dx, ez = oz - t * dz;
    const d2 = ex * ex + ez * ez;
    if (d2 < r2 * 0.99999998 - 1e-12) return true;
    if (!(d2 > r2 * 1.00000002 + 1e-12) && Math.hypot(ex, ez) < radius) return true;
  }
  return inside;
}

function polygonGap(a, b, normal = null) {
  let separation = -Infinity;
  for (const shape of [a, b]) {
    for (let i = 0; i < shape.length; i++) {
      const from = shape[i], to = shape[(i + 1) % shape.length];
      const dx = to.x - from.x, dz = to.z - from.z, len = Math.hypot(dx, dz);
      if (len <= EPS) continue;
      const x = dz / len, z = -dx / len;
      let aMin = Infinity, aMax = -Infinity, bMin = Infinity, bMax = -Infinity;
      for (const p of a) {
        const d = (p.x - from.x) * x + (p.z - from.z) * z;
        aMin = Math.min(aMin, d); aMax = Math.max(aMax, d);
      }
      for (const p of b) {
        const d = (p.x - from.x) * x + (p.z - from.z) * z;
        bMin = Math.min(bMin, d); bMax = Math.max(bMax, d);
      }
      const forward = bMin - aMax, reverse = aMin - bMax;
      const gap = Math.max(forward, reverse);
      if (!normal && gap >= -EPS) return gap;
      if (gap > separation) {
        separation = gap;
        if (normal) {
          const sign = forward >= reverse ? 1 : -1;
          normal.x = sign * x;
          normal.z = sign * z;
        }
      }
    }
  }
  return separation;
}

function tyreOverlapsCircle(tyre, circle, gap) {
  const radius = circle.radius + gap - CIRCULAR_CONTACT_TOLERANCE_M;
  if (radius <= 0) return false;
  let inside = true;
  for (let i = 0; i < tyre.length; i++) {
    const from = tyre[i], to = tyre[(i + 1) % tyre.length];
    const dx = to.x - from.x, dz = to.z - from.z;
    const ox = circle.x - from.x, oz = circle.z - from.z;
    if (dx * oz < dz * ox) inside = false;
    const t = Math.max(0, Math.min(1, (ox * dx + oz * dz) / (dx * dx + dz * dz)));
    if (Math.hypot(ox - t * dx, oz - t * dz) < radius) return true;
  }
  return inside;
}

export function tyreSteerTravelM(before, after) {
  if (!usesTyreContact(after) || before.steer === after.steer) return 0;
  const dimensions = playerVehicleDimensions(after);
  const from = frontSteerAngles(before, dimensions), to = frontSteerAngles(after, dimensions);
  const radius = Math.hypot(dimensions.wheelRadiusM * 1.005, (dimensions.wheelWidthM ?? .25) / 2);
  return radius * (after.giantScale ?? 1) * Math.max(Math.abs(from[0] - to[0]), Math.abs(from[1] - to[1]));
}

export function tyreContactNormal(a, b) {
  if (a.type === "pedestrian" || b.type === "pedestrian") return null;
  const ta = hasSteeredTyres(a) ? steeredTyrePolygons(a) : [];
  const tb = hasSteeredTyres(b) ? steeredTyrePolygons(b) : [];
  if (!ta.length && !tb.length) return null;
  const pa = [corners(a), ...ta], pb = [corners(b), ...tb];
  const candidate = { x: 0, z: 0 };
  let closestGap = polygonGap(pa[0], pb[0], candidate), normal = null;
  // The closest pair in the union owns the contact, not the widest projection.
  for (let i = 0; i < pa.length; i++) {
    for (let j = i === 0 ? 1 : 0; j < pb.length; j++) {
      const gap = polygonGap(pa[i], pb[j], candidate);
      if (gap < closestGap) {
        closestGap = gap;
        normal = { ...candidate };
      }
    }
  }
  return normal;
}

function rectanglesOverlap(a, b, gap, dx, dz) {
  const ai = rememberHeading(a.heading ?? 0);
  const sa = trigSin[ai], ca = trigCos[ai];
  const bi = rememberHeading(b.heading ?? 0);
  const sb = trigSin[bi], cb = trigCos[bi];
  const halfGap = gap * 0.5;
  const wa = Math.abs((a.width ?? 0) * 0.5 + halfGap), la = Math.abs((a.length ?? 0) * 0.5 + halfGap);
  const wb = Math.abs((b.width ?? 0) * 0.5 + halfGap), lb = Math.abs((b.length ?? 0) * 0.5 + halfGap);
  const dot = Math.abs(sa * sb + ca * cb);
  const cross = Math.abs(sa * cb - ca * sb);
  if (Math.abs(dx * sa + dz * ca) >= la + wb * cross + lb * dot - EPS) return false;
  if (Math.abs(dx * ca - dz * sa) >= wa + wb * dot + lb * cross - EPS) return false;
  if (Math.abs(dx * sb + dz * cb) >= lb + wa * cross + la * dot - EPS) return false;
  if (Math.abs(dx * cb - dz * sb) >= wb + wa * dot + la * cross - EPS) return false;
  return true;
}

function bodyHalfDiagFast(body) {
  const l = body.length, w = body.width;
  return Math.sqrt((l * l + w * w) * 0.25);
}

export function overlaps(a, b, gap = 0) {
  const dx = a.x - b.x;
  if (((dx > 1e5 && dx < 1e8) || (dx < -1e5 && dx > -1e8)) && gap < 1e4 && gap > -1e4) return false;
  const dz = a.z - b.z;
  if (((dz > 1e5 && dz < 1e8) || (dz < -1e5 && dz > -1e8)) && gap < 1e4 && gap > -1e4) return false;
  const ac = a.type === "pedestrian", bc = b.type === "pedestrian";
  // The steered tyres still fit within the chassis circumradius.
  const reach = (ac ? Math.abs(a.radius) : (Math.abs(a.length) + Math.abs(a.width)) * 0.5) +
    (bc ? Math.abs(b.radius) : (Math.abs(b.length) + Math.abs(b.width)) * 0.5) + Math.abs(gap);
  const bound = reach + EPS + reach * Number.EPSILON * 4;
  if (Math.abs(dx) > bound || Math.abs(dz) > bound) return false;
  const sep2 = dx * dx + dz * dz;
  if (sep2 > bound * bound) return false;
  const raFast = ac ? a.radius : bodyHalfDiagFast(a);
  const rbFast = bc ? b.radius : bodyHalfDiagFast(b);
  const rSumFast = raFast + rbFast + gap;
  if (rSumFast <= -1e-9 && Number.isFinite(dx) && Number.isFinite(dz)) return false;
  if (rSumFast > 0) {
    const rSum2 = rSumFast * rSumFast;
    if (sep2 > rSum2 * 1.00000004 + 1e-12) return false;
    if (ac && bc) {
      const cLim = rSumFast - CIRCULAR_CONTACT_TOLERANCE_M;
      if (cLim <= 0 && Number.isFinite(sep2)) return false;
      if (cLim > 0) {
        const cLim2 = cLim * cLim;
        if (sep2 > cLim2 * 1.00000004 + 1e-12) return false;
        if (sep2 < cLim2 * 0.99999996 - 1e-12) return true;
      }
      const separation = Math.hypot(dx, dz);
      if (separation >= rSumFast) return false;
      return separation < cLim;
    }
    if (!(sep2 < rSum2 * 0.99999996 - 1e-12)) {
      const ra = ac ? a.radius : Math.hypot(a.length, a.width) / 2;
      const rb = bc ? b.radius : Math.hypot(b.length, b.width) / 2;
      if (Math.hypot(dx, dz) >= ra + rb + gap) return false;
    }
  } else {
    const ra = ac ? a.radius : Math.hypot(a.length, a.width) / 2;
    const rb = bc ? b.radius : Math.hypot(b.length, b.width) / 2;
    const separation = Math.hypot(dx, dz);
    if (separation >= ra + rb + gap) return false;
    if (ac && bc) return separation < ra + rb + gap - CIRCULAR_CONTACT_TOLERANCE_M;
  }
  if (ac || bc) {
    const circle = ac ? a : b, rect = ac ? b : a;
    const h = rect.heading ?? 0, cdx = circle.x - rect.x, cdz = circle.z - rect.z;
    const i = rememberHeading(h);
    const sh = trigSin[i], ch = trigCos[i];
    const localX = cdx * ch - cdz * sh;
    const localZ = cdx * sh + cdz * ch;
    const ex = Math.max(0, Math.abs(localX) - rect.width / 2);
    const ez = Math.max(0, Math.abs(localZ) - rect.length / 2);
    const cLim = circle.radius + gap - CIRCULAR_CONTACT_TOLERANCE_M;
    let bodyHit;
    if (ex === 0) bodyHit = ez < cLim;
    else if (ez === 0) bodyHit = ex < cLim;
    else if (cLim <= 0 && Number.isFinite(ex) && Number.isFinite(ez)) bodyHit = false;
    else if (cLim > 0) {
      const e2 = ex * ex + ez * ez, c2 = cLim * cLim;
      if (e2 < c2 * 0.99999998 - 1e-12) bodyHit = true;
      else if (e2 > c2 * 1.00000002 + 1e-12) bodyHit = false;
      else bodyHit = Math.hypot(ex, ez) < cLim;
    } else {
      bodyHit = Math.hypot(ex, ez) < cLim;
    }
    if (bodyHit) return true;
    if (!hasSteeredTyres(rect)) return false;
    if (!steeredTyresNearOther(rect, circle.x, circle.z, Math.abs(circle.radius), gap)) return false;
    const tr = fillSteeredTyrePolygons(rect, 0, 0);
    if (tr.count === 0) return false;
    if (tyreOverlapsCircleN(tr.p0, tr.len, circle, gap)) return true;
    return tr.count > 1 && tyreOverlapsCircleN(tr.p1, tr.len, circle, gap);
  }
  if (rectanglesOverlap(a, b, gap, dx, dz)) return true;
  const hasTa = hasSteeredTyres(a) && steeredTyresNearOther(a, b.x, b.z, rbFast, gap);
  const hasTb = hasSteeredTyres(b) && steeredTyresNearOther(b, a.x, a.z, raFast, gap);
  if (!hasTa && !hasTb) return false;
  const pad = gap / 2;
  const ta = hasTa ? fillSteeredTyrePolygons(a, pad, 0) : null;
  const tb = hasTb ? fillSteeredTyrePolygons(b, pad, 1) : null;
  const ca = ta ? ta.count : 0;
  const cb = tb ? tb.count : 0;
  if (ca === 0 && cb === 0) return false;
  if (ca > 0) {
    const bodyB = fillCornersPad(b, pad, _cornersScratchB);
    if (polygonGapN(ta.p0, ta.len, bodyB, 4) < -EPS) return true;
    if (cb > 0) {
      if (polygonGapN(ta.p0, ta.len, tb.p0, tb.len) < -EPS) return true;
      if (cb > 1 && polygonGapN(ta.p0, ta.len, tb.p1, tb.len) < -EPS) return true;
    }
    if (ca > 1) {
      if (polygonGapN(ta.p1, ta.len, bodyB, 4) < -EPS) return true;
      if (cb > 0) {
        if (polygonGapN(ta.p1, ta.len, tb.p0, tb.len) < -EPS) return true;
        if (cb > 1 && polygonGapN(ta.p1, ta.len, tb.p1, tb.len) < -EPS) return true;
      }
    }
  }
  if (cb > 0) {
    const bodyA = fillCornersPad(a, pad, _cornersScratchA);
    if (polygonGapN(bodyA, 4, tb.p0, tb.len) < -EPS) return true;
    if (cb > 1 && polygonGapN(bodyA, 4, tb.p1, tb.len) < -EPS) return true;
  }
  return false;
}
export const isDiagonalRoad = (road) => road?.axis === "diag";
export function makeDiagonalRoad({
  id,
  x1,
  z1,
  x2,
  z2,
  width,
  laneOffsetM = 0,
  speedLimitMps = 9.5,
  flow = 0,
  zone = "avenue",
  marking = "center",
  sideStreet = false,
  ...extra
}) {
  const dx = x2 - x1,
    dz = z2 - z1,
    length = Math.hypot(dx, dz),
    ux = dx / length,
    uz = dz / length,
    nx = uz,
    nz = -ux,
    heading = Math.atan2(ux, uz);
  return {
    id,
    axis: "diag",
    x1,
    z1,
    x2,
    z2,
    length,
    ux,
    uz,
    nx,
    nz,
    heading,
    min: 0,
    max: length,
    fixed: 0,
    width,
    laneOffsetM,
    speedLimitMps,
    flow,
    zone,
    marking,
    sideStreet,
    ...extra,
  };
}
export function roadFrame(road) {
  if (road.axis === "z") {
    return {
      x1: road.fixed,
      z1: road.min,
      x2: road.fixed,
      z2: road.max,
      ux: 0,
      uz: 1,
      length: road.max - road.min,
      heading: 0,
      minAlong: road.min,
      maxAlong: road.max,
    };
  }
  if (road.axis === "x") {
    return {
      x1: road.min,
      z1: road.fixed,
      x2: road.max,
      z2: road.fixed,
      ux: 1,
      uz: 0,
      length: road.max - road.min,
      heading: Math.PI / 2,
      minAlong: road.min,
      maxAlong: road.max,
    };
  }
  return {
    x1: road.x1,
    z1: road.z1,
    x2: road.x2 ?? road.x1 + road.ux * road.length,
    z2: road.z2 ?? road.z1 + road.uz * road.length,
    ux: road.ux,
    uz: road.uz,
    length: road.length,
    heading: road.heading ?? Math.atan2(road.ux, road.uz),
    minAlong: 0,
    maxAlong: road.length,
  };
}
export function roadPointAt(road, along, leftOffset = 0) {
  if (road.axis === "z") return { x: leftOffset ? road.fixed - leftOffset : road.fixed, z: along };
  if (road.axis === "x") return { x: along, z: leftOffset ? road.fixed + leftOffset : road.fixed };
  return {
    x: road.x1 + along * road.ux - leftOffset * road.uz,
    z: road.z1 + along * road.uz + leftOffset * road.ux,
  };
}
export function roadProject(road, p) {
  if (road.axis === "z") {
    const leftOffset = road.fixed - p.x;
    return { along: p.z, leftOffset, absLateral: Math.abs(leftOffset) };
  }
  if (road.axis === "x") {
    const leftOffset = p.z - road.fixed;
    return { along: p.x, leftOffset, absLateral: Math.abs(leftOffset) };
  }
  const dx = p.x - road.x1,
    dz = p.z - road.z1,
    along = dx * road.ux + dz * road.uz,
    leftOffset = -dx * road.uz + dz * road.ux;
  return { along, leftOffset, absLateral: Math.abs(leftOffset) };
}
export function roadPoseAt(road, along, side = 1, customOffset = null) {
  const s = road.flow || side;
  const offset = customOffset !== null ? customOffset : s * (road.laneOffsetM ?? 0);
  const f = roadFrame(road);
  const pt = roadPointAt(road, along, offset);
  const heading = s >= 0 ? f.heading : Math.atan2(-f.ux, -f.uz);
  return { x: pt.x, z: pt.z, heading };
}
export function roadIntersection(a, b, endPad = 0.5) {
  if (!isDiagonalRoad(a) && !isDiagonalRoad(b)) {
    if (a.axis === b.axis) return null;
    const vert = a.axis === "z" ? a : b,
      horiz = a.axis === "z" ? b : a;
    if (
      vert.fixed < horiz.min - endPad ||
      vert.fixed > horiz.max + endPad ||
      horiz.fixed < vert.min - endPad ||
      horiz.fixed > vert.max + endPad
    )
      return null;
    return {
      x: vert.fixed,
      z: horiz.fixed,
      alongA: a.axis === "z" ? horiz.fixed : vert.fixed,
      alongB: b.axis === "z" ? horiz.fixed : vert.fixed,
    };
  }
  const fa = roadFrame(a),
    fb = roadFrame(b);
  const det = -fa.ux * fb.uz + fa.uz * fb.ux;
  if (Math.abs(det) < 0.08) return null;
  const dx = fb.x1 - fa.x1,
    dz = fb.z1 - fa.z1;
  const t = (-fb.uz * dx + fb.ux * dz) / det;
  const u = (-fa.uz * dx + fa.ux * dz) / det;
  if (t < -endPad || t > fa.length + endPad || u < -endPad || u > fb.length + endPad)
    return null;
  return {
    x: fa.x1 + t * fa.ux,
    z: fa.z1 + t * fa.uz,
    alongA: isDiagonalRoad(a) ? t : fa.minAlong + t,
    alongB: isDiagonalRoad(b) ? u : fb.minAlong + u,
  };
}
const frozenRoadRectCache = new WeakMap();
const roadsGridCache = new WeakMap();
const SQRT2 = Math.SQRT2;
const ROAD_GRID_CELL = 32;
const ROAD_GRID_INV = 1 / ROAD_GRID_CELL;
const MAX_INDEXED_ROAD_MARGIN = 4;
const ROAD_GRID_PAD = 7;
const EMPTY_ROAD_BUCKET = [];

function roadCellKey(cx, cz) {
  return (cx << 16) ^ (cz & 0xffff);
}

function buildRoadsGrid(roads) {
  const len = roads.length;
  const grid = {
    len, first: roads[0], last: roads[len - 1], immutable: Object.isFrozen(roads),
    cells: new Map(), flat: null, minCx: Infinity, maxCx: -Infinity,
    minCz: Infinity, maxCz: -Infinity, spanZ: 0,
    indices: [], marks: new Uint32Array(len), stamp: 0,
  };
  roadsGridCache.set(roads, grid);
  let cellCount = 0;
  for (let i = 0; i < len; i++) {
    const road = roads[i];
    grid.immutable &&= Object.isFrozen(road);
    if (!road || (isDiagonalRoad(road) && !(Math.abs(road.ux * road.ux + road.uz * road.uz - 1) <= EPS))) {
      grid.cells = null;
      return grid;
    }
    const r = computeRoadRect(road, 0);
    const cx0 = Math.floor((r.minX - ROAD_GRID_PAD) * ROAD_GRID_INV);
    const cx1 = Math.floor((r.maxX + ROAD_GRID_PAD) * ROAD_GRID_INV);
    const cz0 = Math.floor((r.minZ - ROAD_GRID_PAD) * ROAD_GRID_INV);
    const cz1 = Math.floor((r.maxZ + ROAD_GRID_PAD) * ROAD_GRID_INV);
    cellCount += (cx1 - cx0 + 1) * (cz1 - cz0 + 1);
    if (!(cx0 >= -32768 && cx1 < 32768 && cz0 >= -32768 && cz1 < 32768 &&
        cx0 <= cx1 && cz0 <= cz1 && cellCount <= 65536)) {
      grid.cells = null;
      return grid;
    }
    grid.minCx = Math.min(grid.minCx, cx0);
    grid.maxCx = Math.max(grid.maxCx, cx1);
    grid.minCz = Math.min(grid.minCz, cz0);
    grid.maxCz = Math.max(grid.maxCz, cz1);
    for (let cx = cx0; cx <= cx1; cx++) {
      for (let cz = cz0; cz <= cz1; cz++) {
        const key = roadCellKey(cx, cz);
        const bucket = grid.cells.get(key);
        if (bucket) bucket.push(i);
        else grid.cells.set(key, [i]);
      }
    }
  }
  const { minCx, maxCx, minCz, maxCz } = grid;
  const spanZ = grid.spanZ = maxCz - minCz + 1;
  const size = (maxCx - minCx + 1) * spanZ;
  if (size <= 65536) {
    const flat = grid.flat = new Array(size);
    for (let cx = minCx; cx <= maxCx; cx++) {
      const base = (cx - minCx) * spanZ;
      for (let cz = minCz; cz <= maxCz; cz++)
        flat[base + cz - minCz] = grid.cells.get(roadCellKey(cx, cz)) ?? EMPTY_ROAD_BUCKET;
    }
  }
  return grid;
}

function getRoadsGrid(roads) {
  let grid = roadsGridCache.get(roads);
  const len = roads.length;
  if (!grid || grid.len !== len || grid.first !== roads[0] || grid.last !== roads[len - 1]) {
    grid = buildRoadsGrid(roads);
  }
  return grid.cells === null ? null : grid;
}

function roadBucket(grid, cx, cz) {
  if (cx < grid.minCx || cx > grid.maxCx || cz < grid.minCz || cz > grid.maxCz) return EMPTY_ROAD_BUCKET;
  if (grid.flat !== null) return grid.flat[(cx - grid.minCx) * grid.spanZ + cz - grid.minCz];
  return grid.cells.get(roadCellKey(cx, cz)) ?? EMPTY_ROAD_BUCKET;
}

function roadIndicesForBody(grid, roads, bx, bz, minX, maxX, minZ, maxZ, expansion) {
  if (Math.max(bx - minX, maxX - bx, bz - minZ, maxZ - bz) + expansion <= ROAD_GRID_PAD) {
    const bucket = roadBucket(grid, Math.floor(bx * ROAD_GRID_INV), Math.floor(bz * ROAD_GRID_INV));
    return bucket;
  }
  const firstX = Math.max(grid.minCx, Math.floor(minX * ROAD_GRID_INV));
  const lastX = Math.min(grid.maxCx, Math.floor(maxX * ROAD_GRID_INV));
  const firstZ = Math.max(grid.minCz, Math.floor(minZ * ROAD_GRID_INV));
  const lastZ = Math.min(grid.maxCz, Math.floor(maxZ * ROAD_GRID_INV));
  if (firstX > lastX || firstZ > lastZ) return EMPTY_ROAD_BUCKET;
  if ((lastX - firstX + 1) * (lastZ - firstZ + 1) > roads.length) return null;
  const indices = grid.indices;
  indices.length = 0;
  if (grid.stamp === 0xffffffff) {
    grid.marks.fill(0);
    grid.stamp = 0;
  }
  const stamp = ++grid.stamp;
  for (let cx = firstX; cx <= lastX; cx++) {
    for (let cz = firstZ; cz <= lastZ; cz++) {
      const bucket = roadBucket(grid, cx, cz);
      for (let i = 0; i < bucket.length; i++) {
        const index = bucket[i];
        if (grid.marks[index] === stamp) continue;
        grid.marks[index] = stamp;
        indices.push(index);
      }
    }
  }
  indices.sort(compareRoadIndices);
  return indices;
}

const compareRoadIndices = (a, b) => a - b;

function computeRoadRect(road, margin = 0) {
  if (isDiagonalRoad(road)) {
    const h = Math.max(0, road.width / 2 - margin);
    const x2 = road.x2 ?? road.x1 + road.ux * road.length,
      z2 = road.z2 ?? road.z1 + road.uz * road.length;
    const midX = (road.x1 + x2) / 2,
      midZ = (road.z1 + z2) / 2;
    const halfLen = road.length / 2 + h;
    const extX = Math.abs(road.ux) * halfLen + Math.abs(road.uz) * h;
    const extZ = Math.abs(road.uz) * halfLen + Math.abs(road.ux) * h;
    return {
      minX: midX - extX,
      maxX: midX + extX,
      minZ: midZ - extZ,
      maxZ: midZ + extZ,
    };
  }
  const h = road.width / 2 - margin;
  return road.axis === "z"
    ? {
        minX: road.fixed - h,
        maxX: road.fixed + h,
        minZ: road.min - h,
        maxZ: road.max + h,
      }
    : {
        minX: road.min - h,
        maxX: road.max + h,
        minZ: road.fixed - h,
        maxZ: road.fixed + h,
      };
}

export function roadRect(road, margin = 0) {
  if (margin === 0 && road !== null && typeof road === "object" && Object.isFrozen(road)) {
    let cached = frozenRoadRectCache.get(road);
    if (!cached) {
      cached = Object.freeze(computeRoadRect(road, 0));
      frozenRoadRectCache.set(road, cached);
    }
    return cached;
  }
  return computeRoadRect(road, margin);
}
export function pointOnRoad(p, roads, margin = 0) {
  const x = p.x, z = p.z;
  const grid = Array.isArray(roads) && roads.length > 8 && Math.abs(margin) <= MAX_INDEXED_ROAD_MARGIN &&
    Number.isFinite(x) && Number.isFinite(z) ? getRoadsGrid(roads) : null;
  if (grid) {
    const indices = roadBucket(grid, Math.floor(x * ROAD_GRID_INV), Math.floor(z * ROAD_GRID_INV));
    if (pointOnRoadList(x, z, roads, margin, indices)) return true;
    // Mutable road arrays can change in their interior without changing their identity or endpoints.
    if (grid.immutable) return false;
  }
  return pointOnRoadList(x, z, roads, margin);
}

function pointOnRoadList(x, z, roads, margin, indices = null) {
  const count = indices === null ? roads.length : indices.length;
  for (let i = 0; i < count; i++) {
    const road = roads[indices === null ? i : indices[i]];
    const h = road.width / 2 - margin;
    if (h <= 0) continue;
    if (isDiagonalRoad(road)) {
      if (Object.isFrozen(road)) {
        const r0 = roadRect(road, 0);
        const pad = margin < 0 ? -margin * SQRT2 : 0;
        if (x < r0.minX - pad || x > r0.maxX + pad || z < r0.minZ - pad || z > r0.maxZ + pad)
          continue;
      } else if (road.x2 !== undefined && road.z2 !== undefined) {
        const pad = h * SQRT2;
        const minX = (road.x1 < road.x2 ? road.x1 : road.x2) - pad;
        const maxX = (road.x1 > road.x2 ? road.x1 : road.x2) + pad;
        if (x < minX || x > maxX) continue;
        const minZ = (road.z1 < road.z2 ? road.z1 : road.z2) - pad;
        const maxZ = (road.z1 > road.z2 ? road.z1 : road.z2) + pad;
        if (z < minZ || z > maxZ) continue;
      }
      const dx = x - road.x1, dz = z - road.z1;
      const along = dx * road.ux + dz * road.uz;
      if (along < -h || along > road.length + h) continue;
      const lat = Math.abs(-dx * road.uz + dz * road.ux);
      if (lat <= h) return true;
      continue;
    }
    if (road.axis === "z") {
      if (x >= road.fixed - h && x <= road.fixed + h &&
          z >= road.min - h && z <= road.max + h) return true;
    } else if (z >= road.fixed - h && z <= road.fixed + h &&
               x >= road.min - h && x <= road.max + h) {
      return true;
    }
  }
  return false;
}
function area(poly) {
  let a = 0;
  for (let i = 0; i < poly.length; i++) {
    const p = poly[i],
      q = poly[(i + 1) % poly.length];
    a += p.x * q.z - q.x * p.z;
  }
  return Math.abs(a) / 2;
}
function split(poly, axis, value, sign) {
  const inside = [],
    outside = [];
  for (let i = 0; i < poly.length; i++) {
    const a = poly[i],
      b = poly[(i + 1) % poly.length];
    const da = (a[axis] - value) * sign,
      db = (b[axis] - value) * sign;
    (da >= 0 ? inside : outside).push(a);
    if (da >= 0 !== db >= 0) {
      const t = da / (da - db),
        p = { x: a.x + (b.x - a.x) * t, z: a.z + (b.z - a.z) * t };
      inside.push(p);
      outside.push(p);
    }
  }
  return { inside, outside };
}
function splitHalfPlane(poly, nx, nz, minVal) {
  const inside = [],
    outside = [];
  for (let i = 0; i < poly.length; i++) {
    const a = poly[i],
      b = poly[(i + 1) % poly.length];
    const da = a.x * nx + a.z * nz - minVal,
      db = b.x * nx + b.z * nz - minVal;
    (da >= 0 ? inside : outside).push(a);
    if (da >= 0 !== db >= 0) {
      const t = da / (da - db),
        p = { x: a.x + (b.x - a.x) * t, z: a.z + (b.z - a.z) * t };
      inside.push(p);
      outside.push(p);
    }
  }
  return { inside, outside };
}
function pointInRoadList(x, z, roads, indices, margin) {
  const count = indices ? indices.length : roads.length;
  for (let i = 0; i < count; i++) {
    const road = roads[indices ? indices[i] : i];
    const h = road.width / 2 - margin;
    if (h <= 0) continue;
    if (isDiagonalRoad(road)) {
      const dx = x - road.x1, dz = z - road.z1;
      const along = dx * road.ux + dz * road.uz;
      if (along < -h || along > road.length + h) continue;
      if (Math.abs(-dx * road.uz + dz * road.ux) <= h) return true;
      continue;
    }
    if (road.axis === "z") {
      if (x >= road.fixed - h && x <= road.fixed + h &&
          z >= road.min - h && z <= road.max + h) return true;
    } else if (z >= road.fixed - h && z <= road.fixed + h &&
               x >= road.min - h && x <= road.max + h) {
      return true;
    }
  }
  return false;
}

// Subtract the road rectangles from the complete oriented body polygon.
// Checking only a centre or four corners can miss a curb under the body.
export function bodyOnRoad(body, roads, margin = 0.08) {
  const bh = body.heading ?? 0;
  const i = rememberHeading(bh);
  const s = trigSin[i], c = trigCos[i];
  const length = body.length ?? 0, width = body.width ?? 0;
  const l = length / 2, w = width / 2;
  const cw = c * w, sw = s * w, cl = s * l, sl = c * l;
  const bx = body.x, bz = body.z;
  const x0 = bx - cw - cl, z0 = bz + sw - sl;
  const x1 = bx + cw - cl, z1 = bz - sw - sl;
  const x2 = bx + cw + cl, z2 = bz - sw + sl;
  const x3 = bx - cw + cl, z3 = bz + sw + sl;
  const bMinX = Math.min(x0, x1, x2, x3);
  const bMaxX = Math.max(x0, x1, x2, x3);
  const bMinZ = Math.min(z0, z1, z2, z3);
  const bMaxZ = Math.max(z0, z1, z2, z3);
  const grid = Array.isArray(roads) && roads.length > 8 && Math.abs(margin) <= MAX_INDEXED_ROAD_MARGIN &&
    Number.isFinite(bMinX) && Number.isFinite(bMaxX) && Number.isFinite(bMinZ) && Number.isFinite(bMaxZ)
    ? getRoadsGrid(roads) : null;
  const expansion = Math.max(0, 0.002 - margin) * SQRT2 + EPS;
  const indices = grid ? roadIndicesForBody(grid, roads, bx, bz, bMinX, bMaxX, bMinZ, bMaxZ, expansion) : null;
  if (clipBodyToRoads(roads, indices, margin, l, w, length * width, bMinX, bMaxX, bMinZ, bMaxZ, x0, z0, x1, z1, x2, z2, x3, z3)) return true;
  return indices !== null && !grid.immutable &&
    clipBodyToRoads(roads, null, margin, l, w, length * width, bMinX, bMaxX, bMinZ, bMaxZ, x0, z0, x1, z1, x2, z2, x3, z3);
}

function clipBodyToRoads(roads, indices, margin, l, w, bodyArea, bMinX, bMaxX, bMinZ, bMaxZ, x0, z0, x1, z1, x2, z2, x3, z3) {
  let cornersChecked = w < 0.01 || l < 0.01;
  const cornerMargin = margin - 0.002;
  let uncovered = null;

  const count = indices ? indices.length : roads.length;
  for (let rIdx = 0; rIdx < count; rIdx++) {
    const road = roads[indices ? indices[rIdx] : rIdx];
    const h = road.width / 2 - margin;
    if (h <= 0) continue;
    if (isDiagonalRoad(road)) {
      const ux = road.ux, uz = road.uz;
      const x2r = road.x2 ?? road.x1 + ux * road.length;
      const z2r = road.z2 ?? road.z1 + uz * road.length;
      const midX = (road.x1 + x2r) * 0.5, midZ = (road.z1 + z2r) * 0.5;
      const halfLen = road.length * 0.5 + h;
      const extX = Math.abs(ux) * halfLen + Math.abs(uz) * h;
      const extZ = Math.abs(uz) * halfLen + Math.abs(ux) * h;
      if (bMaxX < midX - extX || bMinX > midX + extX ||
          bMaxZ < midZ - extZ || bMinZ > midZ + extZ) continue;

      const rx1 = road.x1, rz1 = road.z1, maxAlong = road.length + h;
      if (uncovered === null) {
        const d0x = x0 - rx1, d0z = z0 - rz1, a0 = d0x * ux + d0z * uz, l0 = -d0x * uz + d0z * ux;
        const d1x = x1 - rx1, d1z = z1 - rz1, a1 = d1x * ux + d1z * uz, l1 = -d1x * uz + d1z * ux;
        const d2x = x2 - rx1, d2z = z2 - rz1, a2 = d2x * ux + d2z * uz, l2 = -d2x * uz + d2z * ux;
        const d3x = x3 - rx1, d3z = z3 - rz1, a3 = d3x * ux + d3z * uz, l3 = -d3x * uz + d3z * ux;
        if (a0 >= -h && a0 <= maxAlong && Math.abs(l0) <= h &&
            a1 >= -h && a1 <= maxAlong && Math.abs(l1) <= h &&
            a2 >= -h && a2 <= maxAlong && Math.abs(l2) <= h &&
            a3 >= -h && a3 <= maxAlong && Math.abs(l3) <= h) return true;
        if ((a0 <= -h && a1 <= -h && a2 <= -h && a3 <= -h) ||
            (a0 >= maxAlong && a1 >= maxAlong && a2 >= maxAlong && a3 >= maxAlong) ||
            (l0 <= -h && l1 <= -h && l2 <= -h && l3 <= -h) ||
            (l0 >= h && l1 >= h && l2 >= h && l3 >= h)) continue;
        if (!cornersChecked) {
          if (!pointInRoadList(x0, z0, roads, indices, cornerMargin) ||
              !pointInRoadList(x1, z1, roads, indices, cornerMargin) ||
              !pointInRoadList(x2, z2, roads, indices, cornerMargin) ||
              !pointInRoadList(x3, z3, roads, indices, cornerMargin)) return false;
          cornersChecked = true;
        }
        uncovered = [[
          { x: x0, z: z0 }, { x: x1, z: z1 }, { x: x2, z: z2 }, { x: x3, z: z3 },
        ]];
      }

      const u0 = rx1 * ux + rz1 * uz;
      const lat0 = -rx1 * uz + rz1 * ux;
      const p0Min = u0 - h, p1Min = -(u0 + maxAlong), p2Min = lat0 - h, p3Min = -lat0 - h;
      const remaining = [];
      for (let pIdx = 0; pIdx < uncovered.length; pIdx++) {
        let polygon = uncovered[pIdx];
        let allIn = true;
        let out0 = true, out1 = true, out2 = true, out3 = true;
        for (let k = 0; k < polygon.length; k++) {
          const p = polygon[k];
          const u = p.x * ux + p.z * uz;
          const lat = -p.x * uz + p.z * ux;
          if (u < p0Min) allIn = false; else if (u > p0Min) out0 = false;
          if (-u < p1Min) allIn = false; else if (-u > p1Min) out1 = false;
          if (lat < p2Min) allIn = false; else if (lat > p2Min) out2 = false;
          if (-lat < p3Min) allIn = false; else if (-lat > p3Min) out3 = false;
        }
        if (allIn) continue;
        if (out0 || out1 || out2 || out3) {
          remaining.push(polygon);
          continue;
        }
        for (let q = 0; q < 4; q++) {
          if (polygon.length < 3) break;
          const nx = q === 0 ? ux : q === 1 ? -ux : q === 2 ? -uz : uz;
          const nz = q === 0 ? uz : q === 1 ? -uz : q === 2 ? ux : -ux;
          const minVal = q === 0 ? p0Min : q === 1 ? p1Min : q === 2 ? p2Min : p3Min;
          const parts = splitHalfPlane(polygon, nx, nz, minVal);
          if (parts.outside.length >= 3 && area(parts.outside) > EPS)
            remaining.push(parts.outside);
          polygon = parts.inside;
        }
      }
      uncovered = remaining;
      if (!uncovered.length) return true;
      continue;
    }

    const rMinX = road.axis === "z" ? road.fixed - h : road.min - h;
    const rMaxX = road.axis === "z" ? road.fixed + h : road.max + h;
    if (bMaxX < rMinX || bMinX > rMaxX) continue;
    const rMinZ = road.axis === "z" ? road.min - h : road.fixed - h;
    const rMaxZ = road.axis === "z" ? road.max + h : road.fixed + h;
    if (bMaxZ < rMinZ || bMinZ > rMaxZ) continue;

    if (uncovered === null) {
      if (bMinX >= rMinX && bMaxX <= rMaxX && bMinZ >= rMinZ && bMaxZ <= rMaxZ) return true;
      if (!cornersChecked) {
        if (!pointInRoadList(x0, z0, roads, indices, cornerMargin) ||
            !pointInRoadList(x1, z1, roads, indices, cornerMargin) ||
            !pointInRoadList(x2, z2, roads, indices, cornerMargin) ||
            !pointInRoadList(x3, z3, roads, indices, cornerMargin)) return false;
        cornersChecked = true;
      }
      uncovered = [[
        { x: x0, z: z0 }, { x: x1, z: z1 }, { x: x2, z: z2 }, { x: x3, z: z3 },
      ]];
    }

    const remaining = [];
    for (let pIdx = 0; pIdx < uncovered.length; pIdx++) {
      let polygon = uncovered[pIdx];
      let allIn = true;
      let pMinX = Infinity, pMaxX = -Infinity, pMinZ = Infinity, pMaxZ = -Infinity;
      for (let k = 0; k < polygon.length; k++) {
        const p = polygon[k];
        if (p.x < pMinX) pMinX = p.x;
        if (p.x > pMaxX) pMaxX = p.x;
        if (p.z < pMinZ) pMinZ = p.z;
        if (p.z > pMaxZ) pMaxZ = p.z;
        if (p.x < rMinX || p.x > rMaxX || p.z < rMinZ || p.z > rMaxZ) allIn = false;
      }
      if (allIn) continue;
      if (pMaxX <= rMinX || pMinX >= rMaxX || pMaxZ <= rMinZ || pMinZ >= rMaxZ) {
        remaining.push(polygon);
        continue;
      }
      for (let q = 0; q < 4; q++) {
        if (polygon.length < 3) break;
        const axis = q < 2 ? "x" : "z";
        const value = q === 0 ? rMinX : q === 1 ? rMaxX : q === 2 ? rMinZ : rMaxZ;
        const sign = (q & 1) === 0 ? 1 : -1;
        const parts = split(polygon, axis, value, sign);
        if (parts.outside.length >= 3 && area(parts.outside) > EPS)
          remaining.push(parts.outside);
        polygon = parts.inside;
      }
    }
    uncovered = remaining;
    if (!uncovered.length) return true;
  }
  if (uncovered === null) return Math.abs(bodyArea) < EPS;
  return uncovered.reduce((sum, p) => sum + area(p), 0) < EPS;
}
export function interpolate(a, b, t, pose = { ...b }) {
  pose.x = a.x + (b.x - a.x) * t;
  pose.z = a.z + (b.z - a.z) * t;
  pose.heading = (a.heading ?? 0) + angleDelta(b.heading ?? 0, a.heading ?? 0) * t;
  if (usesTyreContact(b) || usesTyreContact(pose)) {
    pose.spec = b.spec;
    pose.vehicleModel = b.vehicleModel;
    pose.giantScale = b.giantScale;
    pose.steer = (a.steer ?? 0) + ((b.steer ?? 0) - (a.steer ?? 0)) * t;
  }
  return pose;
}
const SWEEP_CLEAR = Object.freeze({ safe: true, reason: "clear" });
const SWEEP_ROAD_BOUNDARY = Object.freeze({ safe: false, reason: "road-boundary" });
const _sweepPose = {
  x: 0,
  z: 0,
  heading: 0,
  type: undefined,
  radius: undefined,
  length: undefined,
  width: undefined,
  spec: undefined,
  vehicleModel: undefined,
  giantScale: undefined,
  steer: undefined,
};
const _sweepFilteredOthers = [];

export function sweepSafe(before, after, others, roads = null) {
  const heading = before.heading ?? 0;
  const turn = angleDelta(after.heading ?? 0, heading);
  const dx = after.x - before.x, dz = after.z - before.z;
  const isPed = after.type === "pedestrian";
  const beforeHalfDiag = isPed
    ? (before.length != null || before.width != null ? Math.hypot(before.length ?? 1, before.width ?? 1) * 0.5 : Math.SQRT1_2)
    : Math.hypot(before.length ?? 1, before.width ?? 1) / 2;
  const travel =
    distance(before, after) +
    (turn === 0 ? 0 : Math.abs(turn) * beforeHalfDiag) +
    (isPed ? 0 : tyreSteerTravelM(before, after));
  const steps = Math.max(1, Math.ceil(travel / 0.12));
  const tagged = !isPed && usesTyreContact(after);
  const pose = _sweepPose;
  pose.type = after.type;
  pose.radius = after.radius;
  pose.length = after.length;
  pose.width = after.width;
  if (tagged) {
    pose.spec = after.spec;
    pose.vehicleModel = after.vehicleModel;
    pose.giantScale = after.giantScale;
  } else {
    pose.spec = undefined;
    pose.vehicleModel = undefined;
    pose.giantScale = undefined;
    pose.steer = undefined;
  }
  const beforeSteer = tagged ? (before.steer ?? 0) : 0;
  const steerDelta = tagged ? (after.steer ?? 0) - beforeSteer : 0;
  const othersLen = Array.isArray(others) ? others.length : 0;
  if (othersLen === 0 && (!others || Array.isArray(others))) {
    if (roads) {
      for (let i = 1; i <= steps; i++) {
        const t = i / steps;
        pose.x = before.x + dx * t;
        pose.z = before.z + dz * t;
        pose.heading = heading + turn * t;
        if (tagged) pose.steer = beforeSteer + steerDelta * t;
        if (!bodyOnRoad(pose, roads)) return SWEEP_ROAD_BOUNDARY;
      }
    }
    return SWEEP_CLEAR;
  }
  let candidateOthers = others;
  if (Array.isArray(others) && othersLen > 0) {
    const minX = before.x < after.x ? before.x : after.x;
    const maxX = before.x > after.x ? before.x : after.x;
    const minZ = before.z < after.z ? before.z : after.z;
    const maxZ = before.z > after.z ? before.z : after.z;
    const poseReach =
      (after.type === "pedestrian"
        ? Math.abs(after.radius)
        : (Math.abs(after.length) + Math.abs(after.width)) * 0.5) +
      0.12 +
      1e-5;
    if (Number.isFinite(minX) && Number.isFinite(maxX) && Number.isFinite(minZ) && Number.isFinite(maxZ) && Number.isFinite(poseReach)) {
      _sweepFilteredOthers.length = 0;
      for (let k = 0; k < othersLen; k++) {
        const other = others[k];
        const otherReach =
          other.type === "pedestrian"
            ? Math.abs(other.radius)
            : (Math.abs(other.length) + Math.abs(other.width)) * 0.5;
        const pad = poseReach + otherReach;
        if (
          Number.isFinite(pad) &&
          (other.x < minX - pad || other.x > maxX + pad || other.z < minZ - pad || other.z > maxZ + pad)
        ) {
          continue;
        }
        _sweepFilteredOthers.push(other);
      }
      if (_sweepFilteredOthers.length === 0) {
        if (roads) {
          for (let i = 1; i <= steps; i++) {
            const t = i / steps;
            pose.x = before.x + dx * t;
            pose.z = before.z + dz * t;
            pose.heading = heading + turn * t;
            if (tagged) pose.steer = beforeSteer + steerDelta * t;
            if (!bodyOnRoad(pose, roads)) return SWEEP_ROAD_BOUNDARY;
          }
        }
        return SWEEP_CLEAR;
      }
      candidateOthers = _sweepFilteredOthers;
    }
  }
  if (Array.isArray(candidateOthers)) {
    const cLen = candidateOthers.length;
    for (let i = 1; i <= steps; i++) {
      const t = i / steps;
      pose.x = before.x + dx * t;
      pose.z = before.z + dz * t;
      pose.heading = heading + turn * t;
      if (tagged) pose.steer = beforeSteer + steerDelta * t;
      if (roads && !bodyOnRoad(pose, roads)) return SWEEP_ROAD_BOUNDARY;
      for (let k = 0; k < cLen; k++) {
        const other = candidateOthers[k];
        if (overlaps(pose, other, 0.12)) {
          return { safe: false, reason: "occupied", actor: other.id };
        }
      }
    }
  } else {
    for (let i = 1; i <= steps; i++) {
      const t = i / steps;
      pose.x = before.x + dx * t;
      pose.z = before.z + dz * t;
      pose.heading = heading + turn * t;
      if (tagged) pose.steer = beforeSteer + steerDelta * t;
      if (roads && !bodyOnRoad(pose, roads)) return SWEEP_ROAD_BOUNDARY;
      for (const other of candidateOthers) {
        if (overlaps(pose, other, 0.12)) {
          return { safe: false, reason: "occupied", actor: other.id };
        }
      }
    }
  }
  return SWEEP_CLEAR;
}
