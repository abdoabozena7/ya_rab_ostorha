import { STEP, PEOPLE_MODELS, clamp } from "./config.js";
import { CITY_INTEGRITY_V1, distance, angleDelta, pointOnRoad, roadPointAt, roadProject, roadRect } from "./geometry.js";
import { canLeaveWalkMargin, walkingWaypoint, walkSegmentBlocker } from "./walk-route.js";
import { createPedestrianBody } from "./pedestrian-body.js";
export const NATURAL_CROWD_PROFILE = "natural-crowd-v1";
const WALK_TURNS = [0, -0.5, 0.5, -1, 1, -1.6, 1.6, -2.2, 2.2, Math.PI];
const NATURAL_WALK_TURNS = [
  0,
  -0.16, 0.16,
  -0.32, 0.32,
  -0.50, 0.50,
  -0.72, 0.72,
  -0.98, 0.98,
  -1.28, 1.28,
  -1.65, 1.65,
  -2.1, 2.1,
  Math.PI,
];
const pose = (road, along, side, offset) => roadPointAt(road, along, side * offset);
const FAR_PED_LOD_DIST_SQ = 95 * 95;
const ROAD_GRID_CELL = 40;
const EMPTY_ROADS = Object.freeze([]);
const roadSpatialGridCache = new WeakMap();
const distantPedNearbyCache = new WeakMap();
const pedStaticNearbyCache = new WeakMap();
const distantPedLodCache = new WeakMap();
const crowdAheadRouteMap = new WeakMap();
const naturalPedStateMap = new WeakMap();

function hashNaturalIdentity(person, body) {
  const b = body ?? person?.body;
  const s = `${person?.id ?? ""}:${(b?.heightM ?? 1.75).toFixed(4)}:${(b?.widthM ?? 0.5).toFixed(4)}:${(person?.phase ?? 0.5).toFixed(4)}`;
  let h = 2166136261;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  h ^= h >>> 16;
  h = Math.imul(h, 0x85ebca6b);
  h ^= h >>> 13;
  h = Math.imul(h, 0xc2b2ae35);
  h ^= h >>> 16;
  return h >>> 0;
}

function getNaturalPedState(person, body = person?.body) {
  const key = body ?? person;
  if (!key || typeof key !== "object") {
    return {
      enabled: false,
      paceMultiplier: 1,
      stridePhase: 0,
      strideFreq: 1.8,
      lastTurnSign: 0,
      socialBiasRad: 0,
      lastTick: -1,
      escapeCurbTarget: null,
      escapeUntilTick: -1,
    };
  }
  let state = naturalPedStateMap.get(key);
  if (!state) {
    const h = hashNaturalIdentity(person, body);
    const u1 = (h & 0xffff) / 65535;
    const u2 = ((h >>> 16) & 0xffff) / 65535;
    const shaped = 0.5 + 0.5 * Math.sin((u1 - 0.5) * Math.PI);
    const inheritedEnabled = Boolean(body && person && key === body && naturalPedStateMap.get(person)?.enabled);
    state = {
      enabled: inheritedEnabled,
      paceMultiplier: 0.84 + 0.36 * shaped,
      stridePhase: u2 * Math.PI * 2,
      strideFreq: 1.55 + u1 * 0.65,
      lastTurnSign: 0,
      socialBiasRad: 0,
      lastTick: -1,
      escapeCurbTarget: null,
      escapeUntilTick: -1,
    };
    naturalPedStateMap.set(key, state);
  }
  return state;
}

export function enableNaturalPedestrian(person) {
  if (!person || typeof person !== "object") return person;
  const state = getNaturalPedState(person, person.body);
  state.enabled = true;
  return person;
}

export function isNaturalCrowd(worldOrConfig, person = null) {
  if (
    worldOrConfig?.config?.pedestrianRealism === NATURAL_CROWD_PROFILE ||
    worldOrConfig?.pedestrianRealism === NATURAL_CROWD_PROFILE
  ) {
    return true;
  }
  if (!person || typeof person !== "object") return false;
  const key = person.body ?? person;
  if (naturalPedStateMap.get(key)?.enabled) return true;
  if (person.body && naturalPedStateMap.get(person)?.enabled) {
    const state = getNaturalPedState(person, person.body);
    state.enabled = true;
    return true;
  }
  return false;
}

function stepBoundedHeading(currentHeading, targetHeading, maxTurnRateRadS = 3.0, dt = STEP, maxStepRad = 0.16) {
  const cur = Number.isFinite(currentHeading) ? currentHeading : 0;
  const tgt = Number.isFinite(targetHeading) ? targetHeading : cur;
  const limit = Math.min(Math.max(0.005, (maxTurnRateRadS ?? 3.0) * dt), maxStepRad);
  return cur + clamp(angleDelta(tgt, cur), -limit, limit);
}

function localRoadsNear(roads, p) {
  if (!Array.isArray(roads) || roads.length <= 16) return roads;
  let grid = roadSpatialGridCache.get(roads);
  if (!grid || grid.len !== roads.length) {
    const map = new Map();
    for (let i = 0; i < roads.length; i++) {
      const r = roads[i];
      if (!r) continue;
      const rect = roadRect(r, -4);
      const x0 = Math.floor(rect.minX / ROAD_GRID_CELL);
      const x1 = Math.floor(rect.maxX / ROAD_GRID_CELL);
      const z0 = Math.floor(rect.minZ / ROAD_GRID_CELL);
      const z1 = Math.floor(rect.maxZ / ROAD_GRID_CELL);
      for (let cx = x0; cx <= x1; cx++) {
        for (let cz = z0; cz <= z1; cz++) {
          const key = (cx << 16) ^ (cz & 0xffff);
          let bucket = map.get(key);
          if (!bucket) {
            bucket = [];
            map.set(key, bucket);
          }
          bucket.push(r);
        }
      }
    }
    grid = { len: roads.length, map };
    roadSpatialGridCache.set(roads, grid);
  }
  const cx = Math.floor(p.x / ROAD_GRID_CELL);
  const cz = Math.floor(p.z / ROAD_GRID_CELL);
  return grid.map.get((cx << 16) ^ (cz & 0xffff)) ?? EMPTY_ROADS;
}

function hashPedestrianStride(id) {
  const s = String(id ?? "");
  let h = 2166136261;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h & 3;
}

export function createPedestrian(options = {}) {
  const {
    id = "person-0",
    kind = PEOPLE_MODELS[0],
    x = 0,
    z = 0,
    along = 0,
    side = 1,
    roadId = null,
    heading = 0,
    walkwayId = null,
    roadPreference = "avenue",
    road = null,
    speed = 0,
    walkSpeed = 1.35,
    phase = 0,
    reason = "walking",
    target = null,
    pause = 0,
    crossing = false,
    motionMode = "ambient",
    motionTimeS = 0,
  } = options;
  const person = {
    id,
    type: "pedestrian",
    kind,
    x,
    z,
    along,
    side,
    roadId,
    heading,
    walkwayId,
    roadPreference,
    road,
    speed,
    walkSpeed,
    phase,
    distance: 0,
    wait: 0,
    reason,
    target,
    pause,
    crossing,
    motionMode,
  };
  person.body = createPedestrianBody(person);
  person.radius = person.body.radiusM;
  person.motionTimeS = motionTimeS;
  person.accelerationMps2 = 0;
  return person;
}

export function registerCrowdAheadRoute(person, waypoints, initialIndex = 1) {
  if (!person?.body || !Array.isArray(waypoints) || waypoints.length < 2) return;
  const idx = ((initialIndex % waypoints.length) + waypoints.length) % waypoints.length;
  const wp = waypoints[idx];
  person.target = { x: wp.x, z: wp.z };
  person.crossing = Boolean(wp.crossing);
  person.pause = 0;
  if (person.walkRoute) person.walkRoute = [person.target];
  crowdAheadRouteMap.set(person.body, { waypoints, index: idx });
}

export function isCrowdAheadPedestrian(person) {
  return Boolean(person?.body && crowdAheadRouteMap.has(person.body));
}

export function advanceCrowdAheadWaypoint(person, route = person?.body ? crowdAheadRouteMap.get(person.body) : null) {
  if (!person || !route || !Array.isArray(route.waypoints) || route.waypoints.length < 2) return false;
  route.index = (route.index + 1) % route.waypoints.length;
  const wp = route.waypoints[route.index];
  person.target = { x: wp.x, z: wp.z };
  person.crossing = Boolean(wp.crossing);
  person.pause = 0;
  if (person.walkRoute) person.walkRoute = [person.target];
  return true;
}

export function nextWalk(world, person) {
  if (advanceCrowdAheadWaypoint(person)) return;
  person.walkRoute = null;
  const road = person.road;
  person.walkDirection ??= person.phase < 0.5 ? -1 : 1;
  const crossing = world.rng.next() < 0.15 + world.config.chaos * 0.3;
  if (crossing) {
    person.target = pose(
      road,
      person.along,
      -person.side,
      road.width / 2 + 1.25,
    );
    person.crossing = true;
    person.pause = world.rng.range(0.4, 1.4);
  } else {
    const pad = Math.min(6, (road.max - road.min) * 0.25);
    const min = road.min + pad,
      max = road.max - pad;
    if (
      (person.walkDirection > 0 && max - person.along < 5) ||
      (person.walkDirection < 0 && person.along - min < 5)
    )
      person.walkDirection *= -1;
    const stride = world.rng.range(18, 42);
    let next = clamp(person.along + stride * person.walkDirection, min, max);
    if (Math.abs(next - person.along) < 3) {
      person.walkDirection *= -1;
      next = clamp(person.along + stride * person.walkDirection, min, max);
    }
    person.target = pose(road, next, person.side, road.width / 2 + 1.25);
    person.crossing = false;
    person.pause = world.rng.next() < 0.1 ? world.rng.range(0.4, 1.2) : 0;
  }
}

const walkingNeighbors = [], walkingStatics = [];
const asphaltCandidates = [], curbCandidates = [], crossingCandidates = [];
const immediateClose = [], escapingClose = [];
const moveProbe = { x: 0, z: 0 };
const forwardClearProbe = { x: 0, z: 0 };
const walkingSteerProbe = { x: 0, z: 0 };
const relativeWalkEnd = { x: 0, z: 0 };
const crossingVehicle = [null];

function queryNear(index, p, radius, out) {
  return typeof index.nearInto === "function" ? index.nearInto(p, radius, out) : index.near(p, radius);
}

function closeBodies(nearby, p, out) {
  let count = 0;
  for (let i = 0; i < nearby.length; i++) {
    const body = nearby[i];
    const range = body.type === "static" ? 10 : 5;
    const dx = body.x - p.x, dz = body.z - p.z;
    if (Math.abs(dx) <= range && Math.abs(dz) <= range && Math.hypot(dx, dz) < range) out[count++] = body;
  }
  out.length = count;
  return out;
}

function nearbyBodies(world, p, allowFarCache = false) {
  const cacheKey = p.body ?? p;
  const canCache = allowFarCache || (
    (world.config?.cityVersion ?? 0) >= 5 &&
    world.environment === "metro" &&
    world.player != null &&
    (p.x - world.player.x) ** 2 + (p.z - world.player.z) ** 2 > FAR_PED_LOD_DIST_SQ
  );
  let cache = canCache ? distantPedNearbyCache.get(cacheKey) : null;
  if (cache?.until > world.tick) return cache.nearby;
  if (canCache && !cache) distantPedNearbyCache.set(cacheKey, cache = { nearby: [], until: -1 });
  const nearby = queryNear(world.actorIndex, p, 28, cache ? cache.nearby : walkingNeighbors);
  let self = nearby.indexOf(p);
  if (self < 0 && p.id) {
    for (let i = 0; i < nearby.length; i++) {
      if (nearby[i].id === p.id) { self = i; break; }
    }
  }
  let count = nearby.length;
  if (self !== -1) {
    for (let i = self + 1; i < count; i++) nearby[i - 1] = nearby[i];
    count--;
  }
  let localStatics;
  if ((world.config?.cityVersion ?? 0) >= 5 && world.environment === "metro") {
    let entry = pedStaticNearbyCache.get(cacheKey);
    if (!entry) {
      entry = { staticIndex: null, x: 0, z: 0, statics: [] };
      pedStaticNearbyCache.set(cacheKey, entry);
    }
    if (entry.staticIndex !== world.staticIndex || (p.x - entry.x) ** 2 + (p.z - entry.z) ** 2 > 4.0) {
      entry.statics = queryNear(world.staticIndex, p, 34, entry.statics);
      entry.staticIndex = world.staticIndex;
      entry.x = p.x;
      entry.z = p.z;
    }
    localStatics = entry.statics;
  } else {
    localStatics = queryNear(world.staticIndex, p, 34, walkingStatics);
  }
  for (let i = 0; i < localStatics.length; i++) nearby[count++] = localStatics[i];
  nearby.length = count;
  if (cache) {
    cache.nearby = nearby;
    cache.until = world.tick + 4;
  }
  return nearby;
}

function move(world, p, body, heading, targetSpeed, reason, nearby, district, reuseProposal, accelOverrideMps2 = null) {
  const maxAccel = accelOverrideMps2 ?? body.maxAccelerationMps2;
  const speed = clamp(
    targetSpeed,
    Math.max(0, p.speed - body.maxDecelerationMps2 * STEP),
    p.speed + maxAccel * STEP,
  );
  const x = p.x + Math.sin(heading) * speed * STEP;
  const z = p.z + Math.cos(heading) * speed * STEP;
  const oldSpeed = p.speed;
  const turnRateRadS = angleDelta(heading, p.heading) / STEP;
  // Match World's reserved-body guard; an occupied step is the only instant stop.
  moveProbe.x = x;
  moveProbe.z = z;
  const blocker = speed > 0
    ? walkSegmentBlocker(p, p, moveProbe, nearby ?? nearbyBodies(world, p), 0.12, canLeaveWalkMargin(world, p))
    : null;
  const next = reuseProposal ? p : { ...p };
  if (!blocker) {
    next.x = x;
    next.z = z;
  }
  next.heading = heading;
  next.speed = blocker ? 0 : speed;
  next.accelerationMps2 = blocker ? -oldSpeed / STEP : (speed - oldSpeed) / STEP;
  next.turnRateRadS = turnRateRadS;
  next.reason = blocker ? "blocked" : reason;
  if (district) next.blockedBy = blocker?.id ?? null;
  return next;
}

function findNearestSidewalkRefuge(p, localRoads, threatCar, vx, vz, threatSignedLat) {
  let bestTarget = null;
  let bestScore = Infinity;
  for (let i = 0; i < localRoads.length; i++) {
    const road = localRoads[i];
    if (!road) continue;
    const proj = roadProject(road, p);
    if (proj.along < road.min - 2.5 || proj.along > road.max + 2.5 || proj.absLateral > road.width * 0.5 + 1.8) {
      continue;
    }
    const curbOffset = road.width * 0.5 + 1.25;
    const baseAlong = clamp(proj.along, road.min, road.max);
    const alongOffsets = [0, -(road.width * 0.5 + 1.8), road.width * 0.5 + 1.8];
    for (let aIdx = 0; aIdx < alongOffsets.length; aIdx++) {
      const candAlong = clamp(baseAlong + alongOffsets[aIdx], road.min, road.max);
      for (const sideSign of [1, -1]) {
        const cand = roadPointAt(road, candAlong, sideSign * curbOffset);
        if (pointOnRoad(cand, localRoads)) continue;
        const candLat = (cand.x - threatCar.x) * vz - (cand.z - threatCar.z) * vx;
        const crossesNose = Math.abs(threatSignedLat) > 0.2 && candLat * threatSignedLat < -0.1;
        const score = distance(p, cand) + (crossesNose ? 4.8 : 0) + (aIdx > 0 ? 0.6 : 0);
        if (score < bestScore) {
          bestScore = score;
          bestTarget = cand;
        }
      }
      if (bestTarget && aIdx === 0) break;
    }
  }
  if (bestTarget) return bestTarget;
  const outSign = threatSignedLat >= 0 ? 1 : -1;
  return {
    x: p.x + vz * outSign * 4.5,
    z: p.z - vx * outSign * 4.5,
  };
}

function findAsphaltVehicleThreat(world, p, localRoads) {
  const candidates = world?.actorIndex ? queryNear(world.actorIndex, p, 26, asphaltCandidates) : (world?.actors ?? EMPTY_ROADS);
  const player = world?.player;
  let bestCar = null;
  let bestTtc = 3.2;
  let bestVx = 0;
  let bestVz = 1;
  let bestSignedLat = 0;

  for (let i = 0; i <= candidates.length; i++) {
    const v = i < candidates.length ? candidates[i] : player;
    if (!v || v.type !== "vehicle" || v === p) continue;
    const rawSpeed = v.speed ?? 0;
    const absSpeed = Math.abs(rawSpeed);
    if (absSpeed <= 4.2) continue;
    const dx = p.x - v.x;
    const dz = p.z - v.z;
    if (Math.abs(dx) > 26 || Math.abs(dz) > 26 || Math.hypot(dx, dz) > 26) continue;
    const moveSign = rawSpeed >= 0 ? 1 : -1;
    const vx = Math.sin(v.heading ?? 0) * moveSign;
    const vz = Math.cos(v.heading ?? 0) * moveSign;
    const forward = dx * vx + dz * vz;
    if (forward < -1.5 || forward > 24) continue;
    const signedLat = dx * vz - dz * vx;
    const latLimit = (v.width ?? 2) * 0.5 + 2.1;
    if (Math.abs(signedLat) >= latLimit) continue;
    const ttc = Math.max(0, forward) / absSpeed;
    if (ttc < bestTtc) {
      bestTtc = ttc;
      bestCar = v;
      bestVx = vx;
      bestVz = vz;
      bestSignedLat = signedLat;
    }
  }

  if (!bestCar) return null;
  return {
    vehicle: bestCar,
    ttc: bestTtc,
    escapeTarget: findNearestSidewalkRefuge(p, localRoads, bestCar, bestVx, bestVz, bestSignedLat),
  };
}

function findCurbVehicleThreat(world, p, localRoads, curbTarget) {
  if (!localRoads || localRoads.length === 0) return null;
  const candidates = world?.actorIndex ? queryNear(world.actorIndex, p, 22, curbCandidates) : (world?.actors ?? EMPTY_ROADS);
  const player = world?.player;
  let bestCar = null;
  let bestDist = 20;

  for (let i = 0; i <= candidates.length; i++) {
    const v = i < candidates.length ? candidates[i] : player;
    if (!v || v.type !== "vehicle" || v === p) continue;
    const rawSpeed = v.speed ?? 0;
    const absSpeed = Math.abs(rawSpeed);
    if (absSpeed <= 5.5) continue;
    const dx = p.x - v.x;
    const dz = p.z - v.z;
    if (Math.abs(dx) > 20 || Math.abs(dz) > 20) continue;
    const d = Math.hypot(dx, dz);
    if (d > 20 || d >= bestDist) continue;
    const moveSign = rawSpeed >= 0 ? 1 : -1;
    const vx = Math.sin(v.heading ?? 0) * moveSign;
    const vz = Math.cos(v.heading ?? 0) * moveSign;
    const forward = dx * vx + dz * vz;
    if (forward < -2.0) continue;
    for (let rIdx = 0; rIdx < localRoads.length; rIdx++) {
      const road = localRoads[rIdx];
      if (!road) continue;
      const projV = roadProject(road, v);
      if (projV.absLateral > road.width * 0.5 + 2.4 || projV.along < road.min - 4 || projV.along > road.max + 4) {
        continue;
      }
      const projP = roadProject(road, p);
      if (projP.absLateral > road.width * 0.5 + 3.2 || projP.along < road.min - 4 || projP.along > road.max + 4) {
        continue;
      }
      const projTarget = curbTarget ? roadProject(road, curbTarget) : projP;
      const wantsRoadOrCurb =
        Boolean(p.crossing) ||
        (curbTarget && pointOnRoad(curbTarget, localRoads)) ||
        projTarget.absLateral < projP.absLateral - 0.12 ||
        projP.absLateral <= road.width * 0.5 + 2.0;
      if (!wantsRoadOrCurb) continue;
      bestDist = d;
      bestCar = v;
      break;
    }
  }
  return bestCar;
}

export function approachingWalkVehicle(person, target, candidates, range = Infinity) {
  if (!target) return null;
  const leg = distance(person, target);
  if (leg < 0.01) return null;
  const pace = clamp(person.motionMode === "jog"
    ? person.body?.jogSpeedMps ?? 2.4
    : person.walkSpeed ?? person.body?.walkSpeedMps ?? 1.35, 0.35, 3.2);
  const time = Math.min(2.2, leg / pace);
  const walkFraction = pace * time / leg;
  const endX = person.x + (target.x - person.x) * walkFraction;
  const endZ = person.z + (target.z - person.z) * walkFraction;
  let nearest = null, best = range;
  for (const car of candidates) {
    if (car.type !== "vehicle" || Math.abs(car.speed) <= 0.4) continue;
    const reach = (Math.abs(car.speed) + pace) * time +
      Math.hypot(car.width, car.length) / 2 + person.radius + 0.18;
    const dx = person.x - car.x, dz = person.z - car.z;
    if (Math.max(Math.abs(dx), Math.abs(dz)) >= Math.min(best, reach)) continue;
    const d = Math.hypot(dx, dz);
    if (d >= best || d >= reach) continue;
    // Test the actual walk leg against the moving car's body in relative
    // space; proximity or the direction the nose points is not a conflict.
    relativeWalkEnd.x = endX - Math.sin(car.heading) * car.speed * time;
    relativeWalkEnd.z = endZ - Math.cos(car.heading) * car.speed * time;
    crossingVehicle[0] = car;
    if (walkSegmentBlocker(person, person, relativeWalkEnd, crossingVehicle, 0.18, true)) {
      nearest = car;
      best = d;
    }
  }
  return nearest;
}

export function jogToward(world, person, target, steering, index) {
  const { body } = person;
  const natural = isNaturalCrowd(world, person);
  if (natural) {
    const localRoads = localRoadsNear(world.roads, person);
    const onAsphalt = localRoads.length > 0 && pointOnRoad(person, localRoads);
    if (onAsphalt) {
      const threat = findAsphaltVehicleThreat(world, person, localRoads);
      if (threat) {
        target = threat.escapeTarget;
        steering.until = -1;
      }
    } else {
      const curbCar = findCurbVehicleThreat(world, person, localRoads, target);
      if (curbCar) {
        const angleToCar = Math.atan2(curbCar.x - person.x, curbCar.z - person.z);
        const lookH = stepBoundedHeading(person.heading, angleToCar, body?.maxTurnRateRadS, STEP, 0.12);
        const { id, type, kind, x, y, z, radius } = person;
        return {
          id,
          type,
          kind,
          x,
          y,
          z,
          heading: lookH,
          speed: 0,
          radius,
          accelerationMps2: -person.speed / STEP,
          turnRateRadS: angleDelta(lookH, person.heading) / STEP,
          reason: "looking",
          blockedBy: null,
        };
      }
    }
  }
  const remaining = distance(person, target);
  if (world.tick >= (steering.until ?? -1)) {
    const local = world.actorIndex.near(person, 5).concat(world.staticIndex.near(person, 27));
    steering.nearby = local;
    const desired = Math.atan2(target.x - person.x, target.z - person.z);
    const probe = { x: 0, z: 0 };
    const range = Math.min(1.25, remaining);
    let best = Infinity;
    steering.pace = 0;
    steering.heading ??= person.heading;
    const turnFan = natural ? NATURAL_WALK_TURNS : WALK_TURNS;
    for (const turn of turnFan) {
      const heading = desired + (index % 2 ? -turn : turn);
      const score = Math.abs(turn) + .21 * Math.abs(angleDelta(heading, steering.heading));
      if (score >= best) continue;
      probe.x = person.x + Math.sin(heading) * range;
      probe.z = person.z + Math.cos(heading) * range;
      if (walkSegmentBlocker(person, person, probe, local, .12, true)) continue;
      steering.heading = heading;
      steering.pace = Math.min(body.jogSpeedMps, Math.sqrt(3.2 * Math.max(0, remaining - .55)));
      best = score;
      if (!turn) break;
    }
    const near = distance(person, world.player) < 52;
    steering.until = world.tick + (near ? 4 : 12) + (index & 3);
  }
  const heading = natural
    ? stepBoundedHeading(person.heading, steering.heading, body.maxTurnRateRadS, STEP, 0.16)
    : person.heading + clamp(angleDelta(steering.heading, person.heading),
      -body.maxTurnRateRadS * STEP, body.maxTurnRateRadS * STEP);
  const turnDiff = Math.abs(angleDelta(steering.heading, heading));
  const speedRetention = natural
    ? Math.max(0.42, Math.cos(Math.min(Math.PI * 0.42, turnDiff)))
    : Math.max(0, Math.cos(turnDiff)) ** 3;
  const { id, type, kind, x, y, z, speed, radius } = person;
  const pose = { id, type, kind, x, y, z, heading: person.heading, speed, radius };
  return move(world, pose, body, heading, steering.pace * speedRetention,
    "crazy-gather", steering.nearby, true, true);
}

function holdCurbLooking(p, lookHeading, district, reuseProposal) {
  const oldSpeed = p.speed ?? 0;
  const next = reuseProposal ? p : { ...p };
  next.heading = lookHeading;
  next.speed = 0;
  next.accelerationMps2 = -oldSpeed / STEP;
  next.turnRateRadS = angleDelta(lookHeading, p.heading) / STEP;
  next.reason = "looking";
  if (district) next.blockedBy = null;
  return next;
}

const naturalAim = { x: 0, z: 0 };
const naturalProbe = { x: 0, z: 0 };
const naturalSteering = { best: Infinity, chosen: 0, socialPaceFactor: 1 };

function selectNaturalSteeringHeading(p, waypoint, close, allowMarginExit, localRoads, onAsphalt, natState) {
  const baseDesired = Math.atan2(waypoint.x - p.x, waypoint.z - p.z);
  const fx = Math.sin(baseDesired);
  const fz = Math.cos(baseDesired);
  let plusCost = 0;
  let minusCost = 0;
  let hasPeerAhead = false;
  let closestPeerForward = Infinity;
  let closestPeerAbsLat = Infinity;
  for (let i = 0; i < close.length; i++) {
    const other = close[i];
    if (!other || other.type !== "pedestrian" || other.id === p.id) continue;
    const dx = other.x - p.x;
    const dz = other.z - p.z;
    const forward = dx * fx + dz * fz;
    if (forward <= 0.05 || forward >= 2.8) continue;
    const signedLat = dx * fz - dz * fx;
    const absLat = Math.abs(signedLat);
    if (absLat >= 0.85) continue;
    hasPeerAhead = true;
    if (forward < closestPeerForward) {
      closestPeerForward = forward;
      closestPeerAbsLat = absLat;
    }
    const w = ((2.8 - forward) / 2.8) * ((0.85 - absLat) / 0.85 + 0.35);
    if (signedLat > 0.06) plusCost += w;
    else if (signedLat < -0.06) minusCost += w;
    else plusCost += w * 0.25; // right-hand preference (-turn) tie-breaker
  }
  const passMag = hasPeerAhead && closestPeerForward < 1.65 && closestPeerAbsLat < 0.78 ? 0.52 : 0.38;
  const targetSocialBias = hasPeerAhead ? (minusCost <= plusCost + 0.02 ? -passMag : passMag) : 0;
  const biasBlend = hasPeerAhead ? 0.85 : 0.35;
  natState.socialBiasRad += (targetSocialBias - natState.socialBiasRad) * biasBlend;
  if (Math.abs(natState.socialBiasRad) < 1e-3) natState.socialBiasRad = 0;
  const desired = baseDesired + natState.socialBiasRad;

  const wpDist = distance(p, waypoint);
  const aimDist = Math.min(wpDist, 2.8);
  let aimPoint = waypoint;
  if (natState.socialBiasRad !== 0) {
    aimPoint = naturalAim;
    aimPoint.x = p.x + Math.sin(desired) * aimDist;
    aimPoint.z = p.z + Math.cos(desired) * aimDist;
  }
  const probeLength = Math.min(1.0, Math.max(0.35, wpDist));
  const previousHeading = p.walkHeading ?? p.heading;
  const probe = naturalProbe;
  const preferSidewalk =
    !onAsphalt && !p.crossing && localRoads.length > 0 && !pointOnRoad(waypoint, localRoads);

  let best = Infinity, chosen = desired;
  for (let pass = 0; pass < (preferSidewalk ? 2 : 1); pass++) {
    const avoidRoadProbe = preferSidewalk && pass === 0;
    for (let i = 0; i < NATURAL_WALK_TURNS.length; i++) {
      const turn = NATURAL_WALK_TURNS[i];
      const headingCand = desired + turn;
      probe.x = p.x + Math.sin(headingCand) * probeLength;
      probe.z = p.z + Math.cos(headingCand) * probeLength;
      if (avoidRoadProbe && pointOnRoad(probe, localRoads)) continue;
      const turnSign = Math.abs(turn) < 0.05 ? 0 : turn < 0 ? -1 : 1;
      const continuityPenalty =
        natState.lastTurnSign !== 0 && turnSign !== 0 && turnSign !== natState.lastTurnSign ? 0.045 : 0;
      const partialScore =
        distance(probe, aimPoint) +
        Math.abs(turn) * 0.075 +
        (turn > 0 ? 0.025 : 0) +
        continuityPenalty;
      if (partialScore >= best) continue;
      const score = partialScore + Math.abs(angleDelta(headingCand, previousHeading)) * 0.22;
      if (score < best && !walkSegmentBlocker(p, p, probe, close, 0.12, allowMarginExit)) {
        best = score;
        chosen = headingCand;
      }
    }
    if (best !== Infinity) break;
  }
  if (best !== Infinity) {
    p.walkHeading = chosen;
    const netTurn = angleDelta(chosen, baseDesired);
    natState.lastTurnSign = Math.abs(netTurn) < 0.06 ? 0 : netTurn < 0 ? -1 : 1;
  }
  naturalSteering.best = best;
  naturalSteering.chosen = chosen;
  naturalSteering.socialPaceFactor = hasPeerAhead && closestPeerForward < 1.55 && closestPeerAbsLat < 0.78 ? 0.82 : 1.0;
  return naturalSteering;
}

function stopPedestrian(world, p, body, lod, district, reuseProposal, reason) {
  return move(world, p, body, p.heading, 0, reason, lod?.close ?? null, district, reuseProposal);
}

function naturalPedestrianMotion(world, p, reuseProposal = false) {
  const district = world.environment === "egypt" || world.environment === "metro";
  const metro = world.environment === "metro";
  const body = (p.body ??= createPedestrianBody(p));
  const natState = getNaturalPedState(p, body);
  const tickNow = world?.tick;
  if (tickNow === undefined || natState.lastTick !== tickNow) {
    natState.stridePhase = (natState.stridePhase + STEP * natState.strideFreq) % (Math.PI * 2);
    if (tickNow !== undefined) natState.lastTick = tickNow;
  }

  const crowdRoute = crowdAheadRouteMap.get(body) ?? null;
  if (crowdRoute && (!p.target || distance(p, p.target) < 0.75)) {
    advanceCrowdAheadWaypoint(p, crowdRoute);
  }
  const metroLod = metro && (world.config?.cityVersion ?? 0) >= 5 && world.player != null;
  const localRoads = metroLod ? localRoadsNear(world.roads, p) : (world.roads ?? EMPTY_ROADS);
  const onAsphalt = localRoads.length > 0 && pointOnRoad(p, localRoads);

  // Urgent physical reaction on asphalt when any fast vehicle approaches (TTC < 3.2 s),
  // continuing all the way off the carriageway onto the sidewalk refuge.
  if (!onAsphalt) {
    natState.escapeCurbTarget = null;
    natState.escapeUntilTick = -1;
  } else if (p.motionMode !== "stop") {
    const threat = findAsphaltVehicleThreat(world, p, localRoads);
    if (threat) {
      natState.escapeCurbTarget = threat.escapeTarget;
      natState.escapeUntilTick = (tickNow ?? 0) + 150;
    }
    const activeEscapeTarget =
      threat?.escapeTarget ??
      (natState.escapeCurbTarget &&
      (tickNow === undefined || tickNow <= natState.escapeUntilTick) &&
      distance(p, natState.escapeCurbTarget) > 0.3
        ? natState.escapeCurbTarget
        : null);
    if (activeEscapeTarget) {
      p.pause = 0;
      const nearby = nearbyBodies(world, p, false);
      const close = closeBodies(nearby, p, escapingClose);
      const res = selectNaturalSteeringHeading(
        p,
        activeEscapeTarget,
        close,
        true,
        localRoads,
        true,
        natState,
      );
      const heading = stepBoundedHeading(
        p.heading,
        res.chosen,
        Math.max(body.maxTurnRateRadS ?? 3.0, 7.5),
        STEP,
        0.16,
      );
      const turn = Math.abs(angleDelta(res.chosen, heading));
      const fwdProbe = forwardClearProbe;
      fwdProbe.x = p.x + Math.sin(heading) * 0.55;
      fwdProbe.z = p.z + Math.cos(heading) * 0.55;
      const fwdClear = res.best !== Infinity && !walkSegmentBlocker(p, p, fwdProbe, close, 0.12, true);
      const turnRetention = fwdClear
        ? Math.max(0.42, Math.cos(Math.min(Math.PI * 0.42, turn)))
        : Math.max(0, Math.cos(turn)) ** 3;
      const hurrySpeed = Math.max(2.05, Math.min(body.jogSpeedMps ?? 2.65, 2.85));
      const targetSpeed = res.best === Infinity ? 0 : hurrySpeed * turnRetention;
      return move(
        world,
        p,
        body,
        heading,
        targetSpeed,
        "crossing",
        metroLod ? close : nearby,
        district,
        reuseProposal,
        Math.max(body.maxAccelerationMps2 ?? 2.5, 3.6),
      );
    }
  }

  const farFromPlayer =
    metroLod &&
    !onAsphalt &&
    (p.x - world.player.x) ** 2 + (p.z - world.player.z) ** 2 > FAR_PED_LOD_DIST_SQ;
  let lod = null;
  if (farFromPlayer) {
    lod = distantPedLodCache.get(body);
    if (!lod) {
      lod = {
        stride: hashPedestrianStride(p.id),
        tick: -99,
        targetHeading: p.heading ?? 0,
        targetSpeed: 0,
        close: [],
        looking: false,
        reason: "walking",
      };
      distantPedLodCache.set(body, lod);
    }
  }

  if (p.motionMode === "stop") return stopPedestrian(world, p, body, lod, district, reuseProposal, p.speed > 0 ? "stopping" : "stopped");
  if (p.pause > 0) {
    if (onAsphalt) {
      p.pause = 0;
    } else {
      if (p.speed === 0) p.pause = Math.max(0, p.pause - STEP);
      return stopPedestrian(world, p, body, lod, district, reuseProposal, "waiting");
    }
  }
  if (!p.target) {
    world.nextWalk?.(p);
    if (!p.target) return stopPedestrian(world, p, body, lod, district, reuseProposal, "waiting");
  }
  let remaining = distance(p, p.target);
  if (
    !onAsphalt &&
    !crowdRoute &&
    district &&
    p.district?.holdAtTarget &&
    remaining <
      Math.max(
        0.22,
        p.speed ** 2 / (2 * body.maxDecelerationMps2) + p.speed * STEP + 0.04,
      )
  ) {
    return stopPedestrian(world, p, body, lod, district, reuseProposal, "district-target");
  }
  if (remaining < 0.26) {
    if (crowdRoute) {
      advanceCrowdAheadWaypoint(p, crowdRoute);
    } else {
      if (p.crossing) p.side = -p.side;
      p.along = p.road ? roadProject(p.road, p).along : 0;
      world.nextWalk(p);
      if (p.pause > 0 && !onAsphalt) return stopPedestrian(world, p, body, lod, district, reuseProposal, "waiting");
    }
    remaining = distance(p, p.target);
    if (remaining < 0.22) return stopPedestrian(world, p, body, lod, district, reuseProposal, "waiting");
  }

  const curbTarget = metro && p.walkRoute?.[0] ? p.walkRoute[0] : p.target;
  // Sidewalk / curb awareness for fast vehicles (|v.speed| > 5.5 within 20 m)
  if (!onAsphalt && localRoads.length > 0) {
    const fastCurbVehicle = findCurbVehicleThreat(world, p, localRoads, curbTarget);
    if (fastCurbVehicle) {
      const angleToVeh = Math.atan2(fastCurbVehicle.x - p.x, fastCurbVehicle.z - p.z);
      const lookHeading = stepBoundedHeading(p.heading, angleToVeh, body.maxTurnRateRadS, STEP, 0.12);
      if (lod) {
        lod.tick = world.tick;
        lod.looking = true;
        lod.targetHeading = angleToVeh;
      }
      return holdCurbLooking(p, lookHeading, district, reuseProposal);
    }
  }

  if (
    farFromPlayer &&
    ((world.tick + lod.stride) & 3) !== 0 &&
    world.tick - lod.tick <= 3 &&
    remaining > 1.2 &&
    p.reason !== "blocked"
  ) {
    if (lod.looking) {
      const lookH = stepBoundedHeading(p.heading, lod.targetHeading, body.maxTurnRateRadS, STEP, 0.12);
      return holdCurbLooking(p, lookH, district, reuseProposal);
    }
    const heading = stepBoundedHeading(p.heading, lod.targetHeading, body.maxTurnRateRadS, STEP, 0.16);
    return move(
      world,
      p,
      body,
      heading,
      lod.targetSpeed,
      lod.reason,
      lod.close,
      district,
      reuseProposal,
    );
  }

  // Also check slower approaching vehicles right before stepping off curb onto asphalt
  const curbDistance = Math.max(0.001, curbTarget === p.target ? remaining : distance(p, curbTarget));
  const approach = Math.min(
    metro ? curbDistance : remaining,
    Math.max(
      1,
      p.speed ** 2 / (2 * body.maxDecelerationMps2) + p.speed * STEP + p.radius + 0.1,
    ),
  );
  if (
    localRoads.length > 0 &&
    !(district && p.district?.yieldAtCurb === false) &&
    !onAsphalt &&
    pointOnRoad(
      {
        x: p.x + ((curbTarget.x - p.x) / (metro ? curbDistance : remaining)) * approach,
        z: p.z + ((curbTarget.z - p.z) / (metro ? curbDistance : remaining)) * approach,
      },
      localRoads,
    )
  ) {
    const vehicleCandidates = metroLod && world.actorIndex
      ? queryNear(world.actorIndex, p, 86, crossingCandidates)
      : world.actors;
    const dangerCar = world.config?.cityIntegrity === CITY_INTEGRITY_V1
      ? approachingWalkVehicle(p, curbTarget, vehicleCandidates)
      : vehicleCandidates.find(
          (a) =>
            a.type === "vehicle" &&
            Math.abs(a.speed) > 0.4 &&
            distance(p, a) < Math.max(5, Math.abs(a.speed) * 2.2) &&
            (p.x - a.x) * Math.sin(a.heading) + (p.z - a.z) * Math.cos(a.heading) > -2,
        );
    if (dangerCar) {
      const angleToCar = Math.atan2(dangerCar.x - p.x, dangerCar.z - p.z);
      const lookHeading = stepBoundedHeading(p.heading, angleToCar, body.maxTurnRateRadS, STEP, 0.12);
      if (lod) {
        lod.tick = world.tick;
        lod.looking = true;
        lod.targetHeading = angleToCar;
      }
      return holdCurbLooking(p, lookHeading, district, reuseProposal);
    }
  }

  const nearby = nearbyBodies(world, p, farFromPlayer);
  const close = closeBodies(nearby, p, lod?.close ?? immediateClose);
  const hasReusableRouteHead =
    Array.isArray(p.walkRoute) && p.walkRoute.length > 0 && distance(p, p.walkRoute[0]) > 0.65;
  const waypoint = crowdRoute
    ? p.target
    : (district && p.district?.routeConstrained && hasReusableRouteHead) ||
        (metroLod && close.length === 0 && hasReusableRouteHead)
      ? p.walkRoute[0]
      : walkingWaypoint(world, p, nearby);

  let targetHeading;
  let best;
  let socialPaceFactor = 1.0;
  if (metroLod && close.length === 0 && hasReusableRouteHead) {
    best = 0;
    targetHeading = Math.atan2(waypoint.x - p.x, waypoint.z - p.z);
    natState.socialBiasRad *= 0.5;
    p.walkHeading = targetHeading;
  } else {
    const allowMarginExit = crowdRoute ? true : canLeaveWalkMargin(world, p);
    const res = selectNaturalSteeringHeading(
      p,
      waypoint,
      close,
      allowMarginExit,
      localRoads,
      onAsphalt,
      natState,
    );
    best = res.best;
    targetHeading = res.chosen;
    socialPaceFactor = res.socialPaceFactor;
  }

  const heading = stepBoundedHeading(p.heading, targetHeading, body.maxTurnRateRadS, STEP, 0.16);
  const turn = Math.abs(angleDelta(targetHeading, heading));
  const baseWalkSpeed = clamp(
    Number.isFinite(p.walkSpeed) ? p.walkSpeed : body.walkSpeedMps,
    0,
    3.2,
  );
  const diverseWalkSpeed =
    baseWalkSpeed > 0
      ? clamp(
          baseWalkSpeed * natState.paceMultiplier + Math.sin(natState.stridePhase) * 0.05,
          0.68,
          2.55,
        )
      : 0;
  const requestedSpeed = (p.motionMode === "jog"
    ? Math.max(diverseWalkSpeed, Math.min(body.jogSpeedMps ?? 2.65, 2.85))
    : diverseWalkSpeed) * socialPaceFactor;

  const allowMarginExit = crowdRoute ? true : canLeaveWalkMargin(world, p);
  const fwdProbeLen = Math.min(0.65, Math.max(0.3, distance(p, waypoint)));
  const fwdProbe = forwardClearProbe;
  fwdProbe.x = p.x + Math.sin(heading) * fwdProbeLen;
  fwdProbe.z = p.z + Math.cos(heading) * fwdProbeLen;
  const forwardClear = best !== Infinity && !walkSegmentBlocker(p, p, fwdProbe, close, 0.12, allowMarginExit);
  const speedRetention = forwardClear
    ? Math.max(0.42, Math.cos(Math.min(Math.PI * 0.42, turn)))
    : Math.max(0, Math.cos(turn)) ** 3;
  const targetSpeed = best === Infinity ? 0 : requestedSpeed * speedRetention;
  const reason = best === Infinity ? "yielding" : p.crossing ? "crossing" : "walking";
  if (lod) {
    lod.tick = world.tick;
    lod.looking = false;
    lod.targetHeading = targetHeading;
    lod.targetSpeed = targetSpeed;
    lod.close = close;
    lod.reason = reason;
  }
  return move(
    world,
    p,
    body,
    heading,
    targetSpeed,
    reason,
    metroLod ? close : nearby,
    district,
    reuseProposal,
  );
}

// District walkers already tick against a private working copy.
export function pedestrianMotion(world, p, reuseProposal = false) {
  if (isNaturalCrowd(world, p)) {
    return naturalPedestrianMotion(world, p, reuseProposal);
  }
  const district = world.environment === "egypt" || world.environment === "metro";
  const metro = world.environment === "metro";
  const body = p.body ??= createPedestrianBody(p);
  const crowdRoute = crowdAheadRouteMap.get(body) ?? null;
  if (crowdRoute && (!p.target || distance(p, p.target) < 0.65)) {
    advanceCrowdAheadWaypoint(p, crowdRoute);
  }
  const metroLod = metro && (world.config?.cityVersion ?? 0) >= 5 && world.player != null;
  const farFromPlayer = metroLod &&
    (p.x - world.player.x) ** 2 + (p.z - world.player.z) ** 2 > FAR_PED_LOD_DIST_SQ;
  let lod = null;
  if (farFromPlayer) {
    lod = distantPedLodCache.get(body);
    if (!lod) {
      lod = {
        stride: hashPedestrianStride(p.id),
        tick: -99,
        targetHeading: p.heading ?? 0,
        targetSpeed: 0,
        close: [],
        looking: false,
        reason: "walking",
      };
      distantPedLodCache.set(body, lod);
    }
  }
  if (p.motionMode === "stop")
    return stopPedestrian(world, p, body, lod, district, reuseProposal, p.speed > 0 ? "stopping" : "stopped");
  if (p.pause > 0) {
    if (p.speed === 0) p.pause = Math.max(0, p.pause - STEP);
    return stopPedestrian(world, p, body, lod, district, reuseProposal, "waiting");
  }
  let remaining = distance(p, p.target);
  if (
    !crowdRoute &&
    district &&
    p.district?.holdAtTarget &&
    remaining < Math.max(
      0.22,
      p.speed ** 2 / (2 * body.maxDecelerationMps2) + p.speed * STEP + 0.04,
    )
  )
    return stopPedestrian(world, p, body, lod, district, reuseProposal, "district-target");
  if (remaining < 0.22) {
    if (crowdRoute) {
      advanceCrowdAheadWaypoint(p, crowdRoute);
    } else {
      if (p.crossing) p.side = -p.side;
      p.along = p.road ? roadProject(p.road, p).along : 0;
      world.nextWalk(p);
      if (p.pause > 0) return stopPedestrian(world, p, body, lod, district, reuseProposal, "waiting");
    }
    // A waypoint is not a stop: carry the walking motion into the next leg.
    remaining = distance(p, p.target);
    if (remaining < 0.22) return stopPedestrian(world, p, body, lod, district, reuseProposal, "waiting");
  }
  if (
    farFromPlayer &&
    ((world.tick + lod.stride) & 3) !== 0 &&
    world.tick - lod.tick <= 3 &&
    remaining > 1.2 &&
    p.reason !== "blocked"
  ) {
    if (lod.looking) return stopPedestrian(world, p, body, lod, district, reuseProposal, "looking");
    const heading =
      p.heading +
      clamp(
        angleDelta(lod.targetHeading, p.heading),
        -body.maxTurnRateRadS * STEP,
        body.maxTurnRateRadS * STEP,
      );
    return move(
      world,
      p,
      body,
      heading,
      lod.targetSpeed,
      lod.reason,
      lod.close,
      district,
      reuseProposal,
    );
  }
  // Check an approaching vehicle before entering the carriageway; once a
  // crossing has started, keep walking so the person can clear the lane.
  const curbTarget = metro && p.walkRoute?.[0] ? p.walkRoute[0] : p.target;
  const curbDistance = Math.max(0.001, curbTarget === p.target ? remaining : distance(p, curbTarget));
  const approach = Math.min(
    metro ? curbDistance : remaining,
    Math.max(
      1,
      p.speed ** 2 / (2 * body.maxDecelerationMps2) +
        p.speed * STEP + p.radius + 0.1,
    ),
  );
  const localRoads = metroLod ? localRoadsNear(world.roads, p) : world.roads;
  if (
    localRoads.length > 0 &&
    !(district && p.district?.yieldAtCurb === false) &&
    !pointOnRoad(p, localRoads) &&
    pointOnRoad(
      {
        x: p.x + (curbTarget.x - p.x) / (metro ? curbDistance : remaining) * approach,
        z: p.z + (curbTarget.z - p.z) / (metro ? curbDistance : remaining) * approach,
      },
      localRoads,
    )
  ) {
    const vehicleCandidates = metroLod && world.actorIndex
      ? queryNear(world.actorIndex, p, 86, crossingCandidates)
      : world.actors;
    const danger = world.config?.cityIntegrity === CITY_INTEGRITY_V1
      ? approachingWalkVehicle(p, curbTarget, vehicleCandidates) : vehicleCandidates.some(
      (a) =>
        a.type === "vehicle" &&
        a.speed > 0.4 &&
        distance(p, a) < Math.max(5, a.speed * 2.2) &&
        (p.x - a.x) * Math.sin(a.heading) + (p.z - a.z) * Math.cos(a.heading) >
          -2,
    );
    if (danger) {
      if (lod) {
        lod.tick = world.tick;
        lod.looking = true;
      }
      return stopPedestrian(world, p, body, lod, district, reuseProposal, "looking");
    }
  }
  const nearby = nearbyBodies(world, p, farFromPlayer);
  const close = closeBodies(nearby, p, lod?.close ?? immediateClose);
  const hasReusableRouteHead =
    Array.isArray(p.walkRoute) && p.walkRoute.length > 0 && distance(p, p.walkRoute[0]) > 0.65;
  const waypoint = crowdRoute
    ? p.target
    : (district && p.district?.routeConstrained && hasReusableRouteHead) ||
        (metroLod && close.length === 0 && hasReusableRouteHead)
      ? p.walkRoute[0]
      : walkingWaypoint(world, p, nearby);
  const desired = Math.atan2(waypoint.x - p.x, waypoint.z - p.z);
  let targetHeading = desired,
    best = Infinity;
  if (metroLod && close.length === 0 && hasReusableRouteHead) {
    best = 0;
    targetHeading = desired;
  } else {
    const probeLength = Math.min(0.95, distance(p, waypoint));
    const previousHeading = p.walkHeading ?? p.heading;
    const probe = walkingSteerProbe;
    const allowMarginExit = crowdRoute ? true : canLeaveWalkMargin(world, p);
    // Walk round personal space using a consistent right-side preference. The
    // candidate score breaks the symmetric face-to-face pedestrian deadlock.
    for (const turn of WALK_TURNS) {
      const heading = desired + turn;
      probe.x = p.x + Math.sin(heading) * probeLength;
      probe.z = p.z + Math.cos(heading) * probeLength;
      const partialScore = distance(probe, waypoint) + Math.abs(turn) * 0.08 +
        (turn > 0 ? 0.03 : 0);
      if (partialScore >= best) continue;
      const score = partialScore + Math.abs(angleDelta(heading, previousHeading)) * 0.24;
      if (score < best && !walkSegmentBlocker(p, p, probe, close, 0.12, allowMarginExit)) {
        best = score;
        targetHeading = heading;
      }
    }
  }
  if (best !== Infinity) p.walkHeading = targetHeading;
  const heading =
    p.heading +
    clamp(
      angleDelta(targetHeading, p.heading),
      -body.maxTurnRateRadS * STEP,
      body.maxTurnRateRadS * STEP,
    );
  const turn = Math.abs(angleDelta(targetHeading, heading));
  const walkingSpeed = clamp(
    Number.isFinite(p.walkSpeed) ? p.walkSpeed : body.walkSpeedMps,
    0,
    3.2,
  );
  const requestedSpeed = p.motionMode === "jog"
    ? Math.max(walkingSpeed, body.jogSpeedMps) : walkingSpeed;
  const targetSpeed =
    best === Infinity
      ? 0
      : requestedSpeed * Math.max(0, Math.cos(turn)) ** 3;
  const reason = best === Infinity ? "yielding" : p.crossing ? "crossing" : "walking";
  if (lod) {
    lod.tick = world.tick;
    lod.looking = false;
    lod.targetHeading = targetHeading;
    lod.targetSpeed = targetSpeed;
    lod.close = close;
    lod.reason = reason;
  }
  return move(
    world, p, body, heading, targetSpeed,
    reason,
    metroLod ? close : nearby,
    district,
    reuseProposal,
  );
}
