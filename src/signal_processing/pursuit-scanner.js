import { STEP } from "../core/config.js";
import { getVehicleMounts, mountToWorld } from "../core/vehicle-spec.js";

export const PURSUIT_SCAN_RAYS = 72;
export const PURSUIT_SCAN_RANGE_M = 48;
export const PURSUIT_LONG_RANGE_M = 104;
export const PURSUIT_SCAN_TICKS = 6;
export const PURSUIT_TRACK_TTL_S = .5;

const RAY_STEP = 2 * Math.PI / PURSUIT_SCAN_RAYS;
const PED_RAYS_PER_PRIMARY = 10;
const PED_RAYS = PURSUIT_SCAN_RAYS * PED_RAYS_PER_PRIMARY;
const PED_RAY_STEP = RAY_STEP / PED_RAYS_PER_PRIMARY;
const TRACK_TTL_TICKS = Math.round(PURSUIT_TRACK_TTL_S / STEP);
const MAX_TTC_S = 6;
const EPS = 1e-9;
const BOUND_EPS = 1e-7;
const zeroSmall = n => Math.abs(n) < EPS ? 0 : n;
const BIN_COUNT = 144;
const BIN_SCALE = BIN_COUNT / (2 * Math.PI);
const wrapBin = i => i < 0 ? i + BIN_COUNT : i >= BIN_COUNT ? i - BIN_COUNT : i;
const sector = angle => Math.floor(angle * BIN_SCALE + .5);
const direction = angle => {
  const right = zeroSmall(Math.sin(angle)), forward = zeroSmall(Math.cos(angle));
  return { right, forward, bin: wrapBin(sector(Math.atan2(right, forward))) };
};
const beams = Array.from({ length: PURSUIT_SCAN_RAYS }, (_, i) => direction(i * RAY_STEP));
const pedBeams = Array.from({ length: PED_RAYS }, (_, i) =>
  i % PED_RAYS_PER_PRIMARY ? direction(i * PED_RAY_STEP) : beams[i / PED_RAYS_PER_PRIMARY]);
const kinds = ["none", "civilian", "pedestrian", "police", "static"];
const CIVILIAN = 1, PEDESTRIAN = 2, POLICE = 3, STATIC = 4;
const actorScratch = [], staticScratch = [];
const seenStatics = new Set();
const nearBodies = (index, point, radius, scratch) => typeof index.nearInto === "function"
  ? index.nearInto(point, radius, scratch)
  : index.near(point, radius);

class ShapeArena {
  constructor() {
    this.count = 0;
    this.capacity = 0;
    this.binCounts = new Uint32Array(BIN_COUNT);
    this.pedRays = new Uint8Array(PED_RAYS);
    this.pedHits = new Array(PED_RAYS);
    this.grow(1024);
  }

  grow(capacity) {
    for (const name of ["right", "forward", "radius", "w", "l", "cos", "sin", "x", "z"]) {
      const values = new Float64Array(capacity);
      if (this.capacity) values.set(this[name]);
      this[name] = values;
    }
    const kind = new Uint8Array(capacity);
    if (this.capacity) kind.set(this.kind);
    this.kind = kind;
    this.capacity = capacity;
    this.binShapes = null;
  }

  indexSectors() {
    const { capacity, right, forward, radius, kind, binCounts, pedRays } = this;
    const binShapes = this.binShapes ??= new Uint32Array(BIN_COUNT * capacity);
    binCounts.fill(0);
    pedRays.fill(0);
    for (let i = 0; i < this.count; i++) {
      const br = right[i], bf = forward[i];
      const pedestrian = kind[i] === PEDESTRIAN;
      const distSq = br * br + bf * bf;
      const dist = pedestrian || !Number.isFinite(distSq) ? Math.hypot(br, bf) : Math.sqrt(distSq);
      const bearing = Math.atan2(br, bf);
      const bound = radius[i];
      // Use the same tolerance as the broad-phase ray rejection, including at wrap/tangent boundaries.
      const all = dist <= bound + 1e-3;
      const coverage = pedestrian ? (bound + EPS) / dist : 0;
      const pedHalf = pedestrian ? Math.asin(Math.min(1, coverage)) : 0;
      const half = all ? 0 : pedestrian ? pedHalf : Math.asin(Math.min(1, (bound + BOUND_EPS) / dist));
      const firstBin = all ? 0 : sector(bearing - half - EPS);
      const lastBin = all ? BIN_COUNT - 1 : sector(bearing + half + EPS);
      for (let n = firstBin; n <= lastBin; n++) {
        const bin = wrapBin(n);
        binShapes[bin * capacity + binCounts[bin]++] = i;
      }
      if (!pedestrian) continue;
      // Preserve the original fine-ray coverage, regardless of which shape wins the first return.
      const first = coverage >= 1 ? 0 : Math.ceil((bearing - pedHalf) / PED_RAY_STEP - EPS);
      const last = coverage >= 1 ? PED_RAYS - 1 : Math.floor((bearing + pedHalf) / PED_RAY_STEP + EPS);
      for (let n = first; n <= last; n++) pedRays[n < 0 ? n + PED_RAYS : n] = 1;
    }
  }
}

const spatialIndexMetaCache = new WeakMap();

const STATIC_NEAR_RADIUS_CAP_M = 24;

function getStaticIndexMeta(spatialIndex) {
  let meta = spatialIndexMetaCache.get(spatialIndex);
  if (meta && meta.rebuilds === spatialIndex._rebuilds && meta.itemCount === spatialIndex.itemCount) return meta;
  if (!(spatialIndex?.cells instanceof Map) ||
      (typeof spatialIndex.nearInto !== "function" && typeof spatialIndex.near !== "function")) return null;
  const indexedSet = new Set();
  const largeStatics = [];
  let maxSmallRadius = 0;
  for (const bucket of spatialIndex.cells.values()) {
    for (let i = 0; i < bucket.length; i++) {
      const b = bucket[i];
      if (!b || indexedSet.has(b)) continue;
      indexedSet.add(b);
      const r = Math.hypot((b.width ?? 0) * 0.5, (b.length ?? 0) * 0.5);
      if (Number.isFinite(r) && r > STATIC_NEAR_RADIUS_CAP_M) {
        largeStatics.push(b);
      } else if (Number.isFinite(r) && r > maxSmallRadius) {
        maxSmallRadius = r;
      }
    }
  }
  meta = { largeStatics, maxSmallRadius, rebuilds: spatialIndex._rebuilds, itemCount: spatialIndex.itemCount };
  spatialIndexMetaCache.set(spatialIndex, meta);
  return meta;
}

function indexedSources(world) {
  const { statics, actors, staticIndex, actorIndex } = world;
  const staticMeta = Array.isArray(statics) && statics.length > 24 && staticIndex &&
    typeof staticIndex.isAppendedSuperset === "function" && staticIndex.isAppendedSuperset(statics)
    ? getStaticIndexMeta(staticIndex) : null;
  const useActors = Array.isArray(actors) && actors.length > 32 && actorIndex &&
    (typeof actorIndex.nearInto === "function" || typeof actorIndex.near === "function") &&
    typeof actorIndex.matchesItems === "function" && actorIndex.matchesItems(actors);
  return { staticMeta, useActors };
}

function gatherCandidates(shapes, world, sources, heading, maxRangeM, origin, corridorHalfWidthM) {
  const { player } = world;
  const ox = origin.x, oz = origin.z;
  const c = Math.cos(heading), s = Math.sin(heading);
  shapes.count = 0;
  function add(body, kind) {
    if (body === player) return;
    const circle = kind === PEDESTRIAN;
    let w = 0, l = 0, maxHalfSpan = 0;
    if (circle) {
      maxHalfSpan = body.radius;
      if (!Number.isFinite(maxHalfSpan) || !(maxHalfSpan > 0)) return;
    } else {
      w = body.width / 2;
      l = body.length / 2;
      if (!(w > 0 && l > 0) || !Number.isFinite(w) || !Number.isFinite(l)) return;
      maxHalfSpan = w + l;
    }
    const dx = body.x - ox, dz = body.z - oz;
    const coarseLimit = maxRangeM + maxHalfSpan + BOUND_EPS;
    if (!(Math.abs(dx) <= coarseLimit && Math.abs(dz) <= coarseLimit)) return;
    const radius = circle ? maxHalfSpan : Math.hypot(w, l);
    if (!Number.isFinite(radius) || !(radius > 0)) return;
    const limit = maxRangeM + radius + EPS;
    const distanceSq = dx * dx + dz * dz, limitSq = limit * limit;
    if (distanceSq > limitSq * 1.000000000001 ||
        (!(distanceSq < limitSq * .999999999999) && !(Math.hypot(dx, dz) <= limit))) return;
    const right = dx * c - dz * s, forward = dx * s + dz * c;
    if (corridorHalfWidthM !== null) {
      if (forward + radius < -EPS) return;
      if (Math.abs(right) > corridorHalfWidthM + radius + BOUND_EPS) return;
    }
    const angle = circle ? 0 : (body.heading ?? 0) - heading;
    if (!Number.isFinite(angle)) return;
    const i = shapes.count++;
    if (i === shapes.capacity) shapes.grow(i * 2);
    shapes.kind[i] = kind;
    shapes.right[i] = right;
    shapes.forward[i] = forward;
    shapes.radius[i] = radius;
    if (!circle) {
      const cos = Math.cos(angle), sin = Math.sin(angle);
      shapes.w[i] = w;
      shapes.l[i] = l;
      shapes.cos[i] = cos;
      shapes.sin[i] = sin;
      shapes.x[i] = -right * cos + forward * sin;
      shapes.z[i] = -right * sin - forward * cos;
    }
  }
  const { statics, actors, staticIndex, actorIndex } = world;
  const addActorBody = (body) => {
    if (!body) return;
    if (body.type === "pedestrian") add(body, PEDESTRIAN);
    else if (body.type === "static") add(body, STATIC);
    else if (body.type === "vehicle")
      add(body, body.pursuitRole === "police" ? POLICE : CIVILIAN);
  };

  const sMeta = sources.staticMeta;
  if (sMeta) {
    const nearStatics = nearBodies(staticIndex, origin, maxRangeM + sMeta.maxSmallRadius + 0.05, staticScratch);
    const seen = seenStatics;
    for (let i = 0; i < nearStatics.length; i++) {
      const st = nearStatics[i];
      seen.add(st);
      add(st, STATIC);
    }
    for (let i = 0; i < sMeta.largeStatics.length; i++) {
      const st = sMeta.largeStatics[i];
      if (!seen.has(st)) {
        seen.add(st);
        add(st, STATIC);
      }
    }
    const snapLen = staticIndex.snapshot.length;
    for (let i = snapLen; i < statics.length; i++) {
      const st = statics[i];
      if (!seen.has(st)) add(st, STATIC);
    }
    seen.clear();
  } else if (Array.isArray(statics)) {
    for (let i = 0; i < statics.length; i++) add(statics[i], STATIC);
  } else if (statics) {
    for (const body of statics) add(body, STATIC);
  }

  if (sources.useActors) {
    const actorPadM = Math.max(4.5, Number.isFinite(actorIndex.maxHalfDiag) ? actorIndex.maxHalfDiag : 4.5) + 0.1;
    const nearActors = nearBodies(actorIndex, origin, maxRangeM + actorPadM, actorScratch);
    for (let i = 0; i < nearActors.length; i++) addActorBody(nearActors[i]);
  } else if (Array.isArray(actors)) {
    for (let i = 0; i < actors.length; i++) addActorBody(actors[i]);
  } else if (actors) {
    for (const body of actors) addActorBody(body);
  }
  actorScratch.length = staticScratch.length = 0;
  return shapes;
}

function candidates(arena, world, sources, heading, origin = world.player) {
  gatherCandidates(arena, world, sources, heading, PURSUIT_SCAN_RANGE_M, origin, null);
  arena.indexSectors();
  return arena;
}

function circleHit(right, forward, radius, r, f) {
  const cross = right * f - forward * r;
  if (Math.abs(cross) > radius + EPS) return Infinity;
  const projection = right * r + forward * f;
  const chord = Math.sqrt(Math.max(0, radius * radius - cross * cross));
  return projection + chord < 0 ? Infinity : Math.max(0, projection - chord);
}

function boxHit(x, z, w, l, cos, sin, r, f, far) {
  const dx = r * cos - f * sin, dz = r * sin + f * cos;
  let near = 0;
  if (Math.abs(dx) < EPS) {
    if (Math.abs(x) > w + EPS) return Infinity;
  } else {
    const a = (-w - x) / dx, b = (w - x) / dx;
    near = Math.max(near, Math.min(a, b));
    far = Math.min(far, Math.max(a, b));
    if (near > far + EPS) return Infinity;
  }
  if (Math.abs(dz) < EPS) {
    if (Math.abs(z) > l + EPS) return Infinity;
  } else {
    const a = (-l - z) / dz, b = (l - z) / dz;
    near = Math.max(near, Math.min(a, b));
    far = Math.min(far, Math.max(a, b));
  }
  return near <= far + EPS ? near : Infinity;
}

const LONG_RANGE_CORRIDOR_OFFSETS_M = Object.freeze([-1.55, -1.03, -0.52, 0, 0.52, 1.03, 1.55]);
const NARROW_CENTER_OFFSET_M = Object.freeze([0]);
const FORWARD_UNIT_DIR = Object.freeze({ right: 0, forward: 1 });
function firstReturnAtLateralOffset(shapes, offsetRightM, maxRangeM) {
  let rangeM = maxRangeM, kind = 0;
  const { right, forward, radius, w, l, cos, sin, x, z } = shapes;
  for (let i = 0; i < shapes.count; i++) {
    const relRight = right[i] - offsetRightM;
    const bound = radius[i];
    if (Math.abs(relRight) > bound + BOUND_EPS || forward[i] - bound > rangeM + BOUND_EPS) continue;
    const bodyKind = shapes.kind[i];
    const hit = bodyKind === PEDESTRIAN
      ? circleHit(relRight, forward[i], bound, 0, 1)
      : boxHit(x[i] + offsetRightM * cos[i], z[i] + offsetRightM * sin[i], w[i], l[i], cos[i], sin[i], 0, 1, rangeM);
    if (hit > maxRangeM + EPS) continue;
    const measured = Math.min(hit, maxRangeM);
    if (measured < rangeM || (measured === rangeM && bodyKind > kind)) {
      rangeM = measured;
      kind = bodyKind;
    }
  }
  return { rangeM, kind: kinds[kind] };
}

function sampleForwardLongRange(arena, world, sources, heading) {
  const offsets = world?.pursuit?.frozenDriver?._faultNarrowCenterBeamOnly
    ? NARROW_CENTER_OFFSET_M
    : LONG_RANGE_CORRIDOR_OFFSETS_M;
  const corridorHalfWidthM = offsets.length === 1 ? 0 : 1.55;
  const shapes = gatherCandidates(arena, world, sources, heading, PURSUIT_LONG_RANGE_M + 4, world.player, corridorHalfWidthM);
  let minCorridorM = PURSUIT_LONG_RANGE_M;
  let pedestrianAheadM = null;
  const beamRanges = [];
  for (let i = 0; i < offsets.length; i++) {
    const offsetRightM = offsets[i];
    const hit = firstReturnAtLateralOffset(shapes, offsetRightM, PURSUIT_LONG_RANGE_M);
    const fwdM = hit.rangeM * FORWARD_UNIT_DIR.forward;
    beamRanges.push(Object.freeze({ offsetRightM, rangeM: hit.rangeM, forwardM: fwdM, kind: hit.kind }));
    if (hit.kind !== "none" && fwdM < minCorridorM) {
      minCorridorM = fwdM;
    }
    if (hit.kind === "pedestrian" && (pedestrianAheadM === null || fwdM < pedestrianAheadM)) {
      pedestrianAheadM = fwdM;
    }
  }
  return Object.freeze({
    maxRangeM: PURSUIT_LONG_RANGE_M,
    corridorHalfWidthM,
    minCorridorM,
    pedestrianAheadM,
    beams: Object.freeze(beamRanges),
  });
}

function firstReturn(shapes, { right: r, forward: f, bin }) {
  let rangeM = PURSUIT_SCAN_RANGE_M, kind = 0;
  const { right, forward, radius, w, l, cos, sin, x, z, binShapes } = shapes;
  const start = bin * shapes.capacity, end = start + shapes.binCounts[bin];
  for (let n = start; n < end; n++) {
    const i = binShapes[n];
    const bodyKind = shapes.kind[i], br = right[i], bf = forward[i], bound = radius[i];
    let hit;
    if (bodyKind === PEDESTRIAN) {
      hit = circleHit(br, bf, bound, r, f);
    } else {
      const dot = br * r + bf * f;
      if (dot + bound < -BOUND_EPS || dot - bound > rangeM + BOUND_EPS) continue;
      const perp = Math.abs(br * f - bf * r);
      if (perp > bound + BOUND_EPS) continue;
      hit = boxHit(x[i], z[i], w[i], l[i], cos[i], sin[i], r, f, rangeM);
    }
    if (hit > PURSUIT_SCAN_RANGE_M + EPS) continue;
    const measured = Math.min(hit, PURSUIT_SCAN_RANGE_M);
    if (measured < rangeM || (measured === rangeM && bodyKind > kind)) {
      rangeM = measured;
      kind = bodyKind;
    }
  }
  return { rangeM, kind: kinds[kind] };
}

const cornerBeams = Object.freeze(Object.fromEntries([["left-outer", -1], ["right-outer", 1]].map(([id, side]) =>
  [id, Array.from({ length: 12 }, (_, i) => {
    const angleRad = side * (i + 1) * RAY_STEP / 4;
    return { angleRad, ...direction(angleRad) };
  })])));

const cornerArena = new ShapeArena();

// Supplementary planar observation only; the primary scan and guard do not use it.
export function samplePursuitCornerRays(world) {
  const { tick, player } = world;
  const heading = player.heading ?? 0;
  if (!Number.isSafeInteger(tick) || tick < 0 || ![player.x, player.z, heading].every(Number.isFinite))
    throw new RangeError("Invalid pursuit corner sample");
  const c = Math.cos(heading), s = Math.sin(heading);
  const sources = indexedSources(world);
  const rays = getVehicleMounts(player).ranges.flatMap(mount => {
    const fan = cornerBeams[mount.id];
    if (!fan) return [];
    const { x, z } = mountToWorld(player, mount.position);
    const shapes = candidates(cornerArena, world, sources, heading, { x, z });
    return fan.map(beam => {
      const { rangeM, kind } = firstReturn(shapes, beam);
      return Object.freeze({ mount: mount.id, angleRad: beam.angleRad, rangeM, kind, originX: x, originZ: z,
        x: x + rangeM * (beam.right * c + beam.forward * s),
        z: z + rangeM * (beam.forward * c - beam.right * s) });
    });
  });
  return Object.freeze({ tick, rays: Object.freeze(rays) });
}

function pedestrianReturns(shapes, rays) {
  const { pedHits, pedRays } = shapes;
  for (let i = 0; i < PED_RAYS; i++) {
    if (!pedRays[i]) {
      pedHits[i] = undefined;
      continue;
    }
    const hit = i % PED_RAYS_PER_PRIMARY ? firstReturn(shapes, pedBeams[i]) : rays[i / PED_RAYS_PER_PRIMARY];
    pedHits[i] = hit.kind === "pedestrian" ? hit : null;
  }
  return pedHits;
}

// Associate contiguous surface returns, not colliders. Each representative is
// an actual ray endpoint, even when a run crosses the wrap seam.
function surfaces(rays, directions, pedestrians, tick, heading) {
  const relevant = ray => ray && ray.kind !== "none" && (ray.kind === "pedestrian") === pedestrians;
  const connected = (a, b) => relevant(a) && a.kind === b?.kind && Math.abs(a.rangeM - b.rangeM) <= 2;
  const anchors = [];
  for (let i = 0; i < rays.length; i++) {
    if (!relevant(rays[i])) continue;
    const last = anchors.length - 1;
    if (i === 0 || !connected(rays[i - 1], rays[i])) anchors.push(i);
    else if (rays[i].rangeM < rays[anchors[last]].rangeM) anchors[last] = i;
  }
  if (anchors.length > 1 && connected(rays.at(-1), rays[0])) {
    const end = anchors.pop();
    if (rays[end].rangeM < rays[anchors[0]].rangeM) anchors[0] = end;
  }
  return anchors.map(i => {
    const { kind, rangeM } = rays[i], { right, forward } = directions[i];
    return { kind, rangeM, rightM: rangeM * right, forwardM: rangeM * forward, tick, heading };
  });
}

const options = n => Array.from({ length: n }, () => ({
  index: -1, distance: Infinity, second: Infinity,
}));

function offer(best, index, distance) {
  if (distance < best.distance) {
    best.second = best.distance;
    best.distance = distance;
    best.index = index;
  } else if (distance < best.second) best.second = distance;
}

function correspond(current, previous, heading, ego, flexible = false) {
  const curLen = current.length, prevLen = previous.length;
  const from = options(curLen), to = options(prevLen);
  const aligned = new Array(prevLen);
  const egoCos = Math.cos(heading), egoSin = Math.sin(heading);
  let cachedPointHeading = NaN, cachedCos = 1, cachedSin = 0;
  for (let j = 0; j < prevLen; j++) {
    const point = previous[j];
    // Association compensates full ego odometry; velocity retains relative motion.
    if (point.heading !== cachedPointHeading) {
      cachedPointHeading = point.heading;
      const angle = heading - cachedPointHeading;
      cachedCos = Math.cos(angle);
      cachedSin = Math.sin(angle);
    }
    aligned[j] = {
      rightM: point.rightM * cachedCos - point.forwardM * cachedSin,
      forwardM: point.rightM * cachedSin + point.forwardM * cachedCos,
      associationRightM: ego ? (point.worldX - ego.x) * egoCos - (point.worldZ - ego.z) * egoSin
        : point.rightM * cachedCos - point.forwardM * cachedSin,
      associationForwardM: ego ? (point.worldX - ego.x) * egoSin + (point.worldZ - ego.z) * egoCos
        : point.rightM * cachedSin + point.forwardM * cachedCos,
    };
  }
  const baseMaxD = 75 * STEP * PURSUIT_SCAN_TICKS;
  for (let i = 0; i < curLen; i++) {
    const point = current[i];
    const spacing = point.kind === "pedestrian" ? PED_RAY_STEP : RAY_STEP;
    const defaultMaxD = baseMaxD + point.rangeM * spacing;
    const defaultCoarseMaxD = defaultMaxD + BOUND_EPS;
    for (let j = 0; j < prevLen; j++) {
      const old = previous[j];
      if (point.kind !== old.kind) continue;
      const maxD = flexible
        ? baseMaxD * Math.max(1, Math.min(3, (point.tick - old.tick) / PURSUIT_SCAN_TICKS)) + point.rangeM * spacing
        : defaultMaxD;
      const coarseMaxD = flexible ? maxD + BOUND_EPS : defaultCoarseMaxD;
      const al = aligned[j];
      const dr = point.rightM - al.associationRightM;
      const df = point.forwardM - al.associationForwardM;
      if (Math.abs(dr) > coarseMaxD || Math.abs(df) > coarseMaxD) continue;
      const d = Math.hypot(dr, df);
      // Allow rapid closure plus one beam of angular quantization, but do
      // not infer continuous motion through a missed or ambiguous match.
      if (d > maxD) continue;
      offer(from[i], j, d);
      offer(to[j], i, d);
    }
  }
  return from.map(({ index, distance, second }, i) => {
    const minMargin = flexible && current[i].kind === "pedestrian" ? .26 : .5;
    if (index < 0 || to[index].index !== i ||
        second - distance < minMargin || to[index].second - distance < minMargin) return null;
    return { index, ...aligned[index] };
  });
}

const vehicleForecastMotion = new WeakMap();
const SIN_HALF_PED_STEP = Math.sin(PED_RAY_STEP / 2);
const SIN_HALF_RAY_STEP = Math.sin(RAY_STEP / 2);

function track(point, tick, match, previous, flexible = false, ego = null) {
  const { kind } = point;
  const c = ego ? Math.cos(ego.heading ?? 0) : 1;
  const s = ego ? Math.sin(ego.heading ?? 0) : 0;
  const rightM = ego ? (point.worldX - ego.x) * c - (point.worldZ - ego.z) * s : point.rightM;
  const forwardM = ego ? (point.worldX - ego.x) * s + (point.worldZ - ego.z) * c : point.forwardM;
  const rangeM = ego ? Math.hypot(rightM, forwardM) : point.rangeM;
  const matchedOld = match !== null ? previous[match.index] : null;
  const elapsedTicks = matchedOld ? point.tick - matchedOld.tick : 0;
  const motionKnown = match !== null && tick === point.tick && (flexible
    ? elapsedTicks >= PURSUIT_SCAN_TICKS && elapsedTicks <= 3 * PURSUIT_SCAN_TICKS
    : elapsedTicks === PURSUIT_SCAN_TICKS);
  const old = motionKnown ? matchedOld : null;
  const elapsedS = (flexible && motionKnown ? elapsedTicks : PURSUIT_SCAN_TICKS) * STEP;
  let rightMps = 0, forwardMps = 0, ttcS = null;
  if (motionKnown) {
    rightMps = (rightM - match.rightM) / elapsedS;
    forwardMps = (forwardM - match.forwardM) / elapsedS;
    const closing = rangeM > 0 ? -(rightM * rightMps + forwardM * forwardMps) / rangeM : 0;
    // Radial time-to-contact at measured closure, saturated at the
    // observation horizon. It does not predict a future swept collision.
    if (closing > EPS) ttcS = Math.min(MAX_TTC_S, rangeM / closing);
  }
  const halfStepSin = kind === "pedestrian" ? SIN_HALF_PED_STEP : SIN_HALF_RAY_STEP;
  // Result is a measured surface point, not the object's center. This is a
  // quantization allowance; face changes and misassociation can exceed it.
  const positionAllowanceM = Math.max(.1, point.rangeM * halfStepSin);
  let estimatedXMps = old ? (point.worldX - old.worldX) / elapsedS : null;
  let estimatedZMps = old ? (point.worldZ - old.worldZ) / elapsedS : null;
  if (flexible && old && kind === "pedestrian") {
    const prevVel = old.pedVelocity;
    if (prevVel && Number.isFinite(prevVel.x) && Number.isFinite(prevVel.z)) {
      estimatedXMps = .55 * estimatedXMps + .45 * prevVel.x;
      estimatedZMps = .55 * estimatedZMps + .45 * prevVel.z;
    }
    point.pedVelocity = { x: estimatedXMps, z: estimatedZMps };
  }
  const result = Object.freeze({
    trackId: point.trackId, kind, rightM, forwardM, rightMps, forwardMps,
    ageS: (tick - point.tick) * STEP, motionKnown, ttcS,
    observedTick: point.tick, observedXM: point.worldX, observedZM: point.worldZ,
    estimatedXMps, estimatedZMps, positionAllowanceM,
  });
  if (old && (kind === "civilian" || kind === "police")) {
    const preceding = old.surfaceMotion;
    point.surfaceMotion = { x: estimatedXMps, z: estimatedZMps, allowanceM: positionAllowanceM };
    // A matched track can move its representative return to a different vehicle face.
    const tolerance = preceding ? Math.min(4, 1.1 + .5 * (positionAllowanceM + preceding.allowanceM) / elapsedS) : 0;
    if (preceding && Math.hypot(estimatedXMps - preceding.x, estimatedZMps - preceding.z) <= tolerance)
      vehicleForecastMotion.set(result, { x: (estimatedXMps + preceding.x) / 2, z: (estimatedZMps + preceding.z) / 2 });
  }
  return result;
}

const FORECAST_SECONDS = Object.freeze([.5, 1, 2, 3, 5]);

export function forecastPursuitSurface(track) {
  if (track.ageS > 0) return { status: "not-observed", points: [] };
  if (track.kind !== "static" && !track.motionKnown) return { status: "motion-unresolved", points: [] };
  const stationary = track.kind === "static";
  const vehicle = track.kind === "civilian" || track.kind === "police";
  const fit = vehicle ? vehicleForecastMotion.get(track) : null;
  const vx = stationary ? 0 : vehicle ? fit?.x : track.estimatedXMps;
  const vz = stationary ? 0 : vehicle ? fit?.z : track.estimatedZMps;
  if (![vx, vz, track.observedXM, track.observedZM, track.positionAllowanceM].every(Number.isFinite))
    return { status: "motion-unresolved", points: [] };
  const points = [];
  for (const secondsAhead of FORECAST_SECONDS) {
    const allowanceM = track.positionAllowanceM + (stationary ? 0 :
      secondsAhead * Math.max(.35, track.positionAllowanceM / (STEP * PURSUIT_SCAN_TICKS)) +
      secondsAhead ** 2 * (track.kind === "pedestrian" ? .55 : 1.2));
    if (allowanceM > 9) break;
    points.push({ secondsAhead, xM: track.observedXM + vx * secondsAhead,
      zM: track.observedZM + vz * secondsAhead, allowanceM });
  }
  return { status: points.length ? "constant-velocity" : "horizon-unresolved", points };
}

/** Chase-local virtual planar geometry, independent of mounted camera/ranges. */
export class PursuitScanner {
  #world;
  #frame;
  #history = [];
  #nextTrack = 0;
  #arena = null;

  constructor(options = {}) {
    this.flexibleCadence = Boolean(options?.flexibleCadence);
    this.egoCompensated = Boolean(options?.egoCompensated);
  }

  get last() {
    return this.#frame ?? null;
  }

  sample(world) {
    const { tick, player } = world;
    if (!Number.isSafeInteger(tick) || tick < 0) throw new RangeError("Invalid pursuit sample tick");
    if (world !== this.#world || tick < this.#frame?.tick) {
      this.#world = world;
      this.#frame = undefined;
      this.#history = [];
      this.#nextTrack = 0;
    }
    if (this.#frame && tick - this.#frame.tick < PURSUIT_SCAN_TICKS) return this.#frame;
    const heading = player.heading ?? 0;
    if (![player.x, player.z, heading].every(Number.isFinite))
      throw new RangeError("Invalid pursuit sample pose");

    const flexible = this.flexibleCadence === true;
    const sources = indexedSources(world);
    const shapes = candidates(this.#arena ??= new ShapeArena(), world, sources, heading);
    const rays = Object.freeze(beams.map(beam => Object.freeze(firstReturn(shapes, beam))));
    const current = surfaces(rays, beams, false, tick, heading)
      .concat(surfaces(pedestrianReturns(shapes, rays), pedBeams, true, tick, heading))
      .sort((a, b) => a.rangeM - b.rangeM);
    const ttlTicks = flexible ? Math.max(TRACK_TTL_TICKS, 3 * PURSUIT_SCAN_TICKS + 1) : TRACK_TTL_TICKS;
    const previous = this.#history.filter(point => tick - point.tick < ttlTicks);
    const matches = correspond(current, previous, heading, this.egoCompensated ? player : null, flexible);
    const c = Math.cos(heading), s = Math.sin(heading);
    current.forEach((point, i) => {
      point.trackId = matches[i] ? previous[matches[i].index].trackId : ++this.#nextTrack;
      point.worldX = player.x + point.rightM * c + point.forwardM * s;
      point.worldZ = player.z - point.rightM * s + point.forwardM * c;
    });
    const matched = new Set(matches.flatMap(match => match ? [match.index] : []));
    const stale = previous.filter((_, i) => !matched.has(i))
      .sort((a, b) => b.tick - a.tick || a.rangeM - b.rangeM);
    const tracks = current.map((point, i) => track(point, tick, matches[i], previous, flexible));
    // Keep last measured coordinates as uncertain history, never extrapolate.
    for (const point of stale)
      tracks.push(track(point, tick, null, previous, flexible, this.egoCompensated ? player : null));
    const longRangeForward = sampleForwardLongRange(shapes, world, sources, heading);
    this.#history = current.concat(stale);
    this.#frame = Object.freeze({ tick, rays, tracks: Object.freeze(tracks), longRangeForward });
    return this.#frame;
  }
}
