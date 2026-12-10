import { STEP, VEHICLE, clamp } from "./config.js";
import {
  CITY_INTEGRITY_V1,
  angleDelta,
  bodyOnRoad,
  distance,
  isDiagonalRoad,
  makeDiagonalRoad,
  overlaps,
  pointOnRoad,
  roadFrame,
  roadIntersection,
  roadPointAt,
  roadProject,
  sweepSafe,
} from "./geometry.js";
import { approachingWalkVehicle, isNaturalCrowd, pedestrianMotion } from "./pedestrian.js";
import { canLeaveWalkMargin, planWalk, walkSegmentBlocker, walkSegmentClear } from "./walk-route.js";
import {
  createVehicleProbeScratch, followPath, hasImmutablePathPoints, integrateVehicle, markImmutablePath, nearestPathPoint, vehicleProbeInto,
} from "./vehicle.js";
import { planDistrictRoute } from "./district-navigation.js";
import { SpatialIndex, acquireWorldActorIndex } from "./spatial-index.js";
import { LIVE_MANUAL_DRIVE_PROFILE, SAFE_SPACE_PROFILE } from "./vehicle-spec.js";

const HISTORY_LIMIT = 96;
const WALK_TARGET_GAP = 0.12;
const JUNCTION_CORRIDOR_GAP = 0.65;
const PROFILE = Object.freeze({
  cautious: { headwayS: 2.2, speedFactor: 0.88 },
  ordinary: { headwayS: 1.6, speedFactor: 1 },
  assertive: { headwayS: 1, speedFactor: 1 },
});
const HUMAN_PATTERNS = [
  "diagonal", "hesitant", "retreat", "emergence", "stationary", "parallel", "crossing",
];
const zoneGeometryCache = new WeakMap();
const adjoiningJunctionResources = new WeakMap();
const pathGeometryCache = new WeakMap();
const midBlockBypassMap = new WeakMap();
const cautiousClearanceUntilMap = new WeakMap();
const isDistrict = (world) => world.environment === "egypt" || world.environment === "metro";
const navOptionsFor = (world) => world.config?.cityIntegrity === CITY_INTEGRITY_V1
  ? { cityIntegrity: CITY_INTEGRITY_V1, mode: world.tick > 0 ? world.mode : "init", player: world.player }
  : undefined;
const now = (world) => world.tick * STEP;
const along = (walkway, point) => walkway.axis === "diag"
  ? (point.x - walkway.x1) * walkway.ux + (point.z - walkway.z1) * walkway.uz
  : point[walkway.axis === "z" ? "z" : "x"];
const walkPose = (walkway, position) => walkway.axis === "diag"
  ? { x: walkway.x1 + walkway.ux * position, z: walkway.z1 + walkway.uz * position }
  : walkway.axis === "z"
    ? { x: walkway.fixed, z: position }
    : { x: position, z: walkway.fixed };

export function avenueCrossings(road, roads) {
  if (road.zone !== "avenue") return [];
  const fa = isDiagonalRoad(road) ? roadFrame(road) : null;
  return [...new Set(roads.flatMap(other => {
    if (other === road) return [];
    if (!isDiagonalRoad(road) && !isDiagonalRoad(other)) {
      if (other.axis === road.axis ||
          road.fixed < other.min || road.fixed > other.max ||
          other.fixed < road.min || other.fixed > road.max) return [];
      const offset = other.width / 2 + 2.4;
      return [other.fixed - offset, other.fixed + offset];
    }
    const hit = roadIntersection(road, other, 0.5);
    if (!hit) return [];
    const rFrame = fa ?? roadFrame(road), oFrame = roadFrame(other);
    const sinAngle = Math.max(0.35, Math.abs(-rFrame.ux * oFrame.uz + rFrame.uz * oFrame.ux));
    const cosAngle = Math.abs(rFrame.ux * oFrame.ux + rFrame.uz * oFrame.uz);
    const offset = (other.width / 2 + (road.width / 2) * cosAngle) / sinAngle + 2.4;
    return [hit.alongA - offset, hit.alongA + offset];
  }).filter(pos => pos > road.min + 8 && pos < road.max - 8))];
}
function zoneGeometry(zone) {
  let geometry = zoneGeometryCache.get(zone);
  if (!geometry || geometry.id !== zone.id ||
      !Object.is(geometry.minX, zone.minX) || !Object.is(geometry.maxX, zone.maxX) ||
      !Object.is(geometry.minZ, zone.minZ) || !Object.is(geometry.maxZ, zone.maxZ)) {
    geometry = {
      id: zone.id, minX: zone.minX, maxX: zone.maxX, minZ: zone.minZ, maxZ: zone.maxZ,
      body: {
        id: zone.id, type: "static", heading: 0,
        x: (zone.minX + zone.maxX) / 2, z: (zone.minZ + zone.maxZ) / 2,
        width: zone.maxX - zone.minX, length: zone.maxZ - zone.minZ,
      },
    };
    zoneGeometryCache.set(zone, geometry);
  }
  return geometry;
}

function occupies(car, zone, gap = 0.12, geometry = zoneGeometry(zone)) {
  // This L1 enclosure contains both gap-expanded SAT rectangles at every yaw.
  const reach = (Math.abs(car.length) + Math.abs(car.width)) / 2 + Math.abs(gap) * 2;
  if (car.x + reach < geometry.minX || car.x - reach > geometry.maxX ||
      car.z + reach < geometry.minZ || car.z - reach > geometry.maxZ) return false;
  return overlaps(car, geometry.body, gap);
}
function outsideApproach(car, zone, range) {
  const dx = Math.max(zone.minX - car.x, 0, car.x - zone.maxX);
  const dz = Math.max(zone.minZ - car.z, 0, car.z - zone.maxZ);
  return dx > range || dz > range || Math.hypot(dx, dz) > range;
}
// Planned tangents omit the follower's turn swing; manual corridors use the plant.
const queueClearance = (world, car, zone) => 0.55 +
  (zone.kind === "junction" && car.path?.length > 1 &&
    !(car === world.player && world.mode === "manual") ? car.width : 0);

export function createDistrictBehaviorState() {
  return {
    reservations: {}, queues: {}, approaches: {}, holds: {}, observedPedestrians: {},
    nextTicket: 1, lastTick: -1,
    metrics: {
      grants: 0, releases: 0, occupiedRetentions: 0, eligibleBypasses: 0,
      exitStorageHolds: 0, entryQueueHolds: 0, peakWaitS: 0, replans: 0, reroutes: 0,
      blockingCycles: 0, peakBlockingCycles: 0,
      pedestrianDecisions: 0, acceptedPedestrianDistanceM: 0,
    },
    events: [],
  };
}

function stateFor(world) {
  return world.districtBehavior ??= createDistrictBehaviorState();
}

function event(world, actor, kind, trigger, details = {}) {
  const state = stateFor(world);
  state.events.push({
    tick: world.tick, timeS: now(world), actorId: actor?.id ?? null,
    kind, trigger, ...details,
  });
  if (state.events.length > HISTORY_LIMIT)
    state.events.splice(0, state.events.length - HISTORY_LIMIT);
}

export function initializeDistrictActor(world, actor) {
  if (!isDistrict(world) || actor.district) return actor;
  const choice = world.rng.next();
  if (actor.type === "vehicle") {
    const profile = choice < 0.28 ? "cautious" : choice < 0.8 ? "ordinary" : "assertive";
    actor.district = {
      profile, headwayS: PROFILE[profile].headwayS,
      nextLoadingDistanceM: (actor.distance ?? 0) + world.rng.range(38, 72),
      loadingDurationS: world.rng.range(0.7, 1.8),
      loadingUntilTick: null, reroutedTicket: null,
      ...(actor === world.player && (!world.districtCase || world.districtCase.allowReroute)
        ? { allowReroute: true } : {}),
    };
  } else if (actor.type === "pedestrian") {
    const pattern = HUMAN_PATTERNS[Math.min(HUMAN_PATTERNS.length - 1,
      Math.floor(choice * HUMAN_PATTERNS.length))];
    actor.district = {
      pattern, yieldAtCurb: !["diagonal", "emergence", "retreat"].includes(pattern),
      decision: 0, stage: "ready", holdAtTarget: false,
      observedDistanceM: actor.distance ?? 0,
    };
  }
  return actor;
}

function closestWalkway(world, person) {
  const walkways = world.district?.walkways ?? [];
  let closest = null, best = Infinity;
  for (const walkway of walkways) {
    const position = clamp(along(walkway, person), walkway.min, walkway.max);
    const score = distance(person, walkPose(walkway, position));
    if (score < best) {
      best = score;
      closest = walkway;
    }
  }
  return closest;
}

function clearWalkTarget(world, person, target) {
  let count = 0;
  for (const body of world.statics ?? []) walkTargetSolids[count++] = body;
  for (const actor of world.actors ?? []) if (isStoppedVehicle(actor)) walkTargetSolids[count++] = actor;
  walkTargetSolids.length = count;
  return walkSegmentClear(person, target, target, walkTargetSolids, 0.12);
}

function clearWalkLeg(world, person, target) {
  return clearWalkTarget(world, person, target) &&
    walkSegmentClear(person, person, target, world.statics ?? [], 0.12);
}

function lineConnection(a, b) {
  if (a.axis !== "diag" && b.axis !== "diag") {
    if (a.axis === b.axis) return null;
    const vertical = a.axis === "z" ? a : b, horizontal = a.axis === "x" ? a : b;
    const point = { x: vertical.fixed, z: horizontal.fixed };
    return point.z >= vertical.min && point.z <= vertical.max &&
      point.x >= horizontal.min && point.x <= horizontal.max ? point : null;
  }
  const hit = roadIntersection(a, b, 0.5);
  if (!hit) return null;
  return hit.alongA >= a.min - 0.5 && hit.alongA <= a.max + 0.5 &&
    hit.alongB >= b.min - 0.5 && hit.alongB <= b.max + 0.5
    ? { x: hit.x, z: hit.z } : null;
}

/** Targets belong to declared walklines, never a width-derived phantom sidewalk. */
export function nextDistrictWalk(world, person) {
  if (!isDistrict(world)) return false;
  initializeDistrictActor(world, person);
  const state = person.district;
  if (state.caseId) return false;
  const walkway = closestWalkway(world, person);
  if (!walkway) {
    person.target = { x: person.x, z: person.z };
    person.pause = 1;
    state.stage = "no-walkway";
    return false;
  }
  const inset = person.radius + 0.12;
  const lower = walkway.min + inset, upper = walkway.max - inset;
  if (lower > upper) return false;
  const position = clamp(along(walkway, person), lower, upper);
  person.walkDirection ??= person.phase < 0.5 ? -1 : 1;
  if (position < lower + 2) person.walkDirection = 1;
  if (position > upper - 2) person.walkDirection = -1;
  const draw = world.rng.next();
  let pattern = HUMAN_PATTERNS[Math.min(HUMAN_PATTERNS.length - 1,
    Math.floor(draw * HUMAN_PATTERNS.length))];
  const naturalCrowd = isNaturalCrowd(world, person);
  const onDrivingAsphalt =
    naturalCrowd &&
    pointOnRoad(person, world.district?.drivingRoads ?? world.roads ?? []);
  if (naturalCrowd && pattern === "hesitant") {
    pattern = "crossing";
  }
  if (onDrivingAsphalt && pattern === "stationary") {
    pattern = "parallel";
  }
  const stride = world.rng.range(6, 14);
  const holdS = world.rng.range(0.45, 1.15);
  const isCrosswalk = walkway.crosswalk === true && world.config?.cityIntegrity === CITY_INTEGRITY_V1;
  const street = world.environment === "metro"
    ? world.district.drivingRoads.find(road => road.id === walkway.roadId) : null;
  const avenue = street?.zone === "avenue";
  const crossing = avenue ? avenueCrossings(street, world.district.drivingRoads)
    .map(value => walkway.axis === "diag" ? along(walkway, roadPointAt(street, value, 0)) : value)
    .filter(value => Math.abs(value - position) < 1.6 && value >= lower && value <= upper)
    .sort((a, b) => Math.abs(a - position) - Math.abs(b - position))[0] : undefined;
  const crossPos = crossing ?? position;
  const crossOrigin = walkPose(walkway, crossPos);
  const opposite = isCrosswalk ? [] : (world.district.walkways ?? []).filter((line) => {
    if (line.roadId !== walkway.roadId || line.axis !== walkway.axis ||
        line.side === walkway.side || (avenue && crossing === undefined)) return false;
    const separated = walkway.axis === "diag"
      ? distance(walkPose(line, clamp(along(line, crossOrigin), line.min, line.max)), crossOrigin) > 0.5
      : Math.abs(line.fixed - walkway.fixed) > 0.5;
    if (!separated) return false;
    const lineAlong = walkway.axis === "diag" ? along(line, crossOrigin) : crossPos;
    return lineAlong >= line.min + inset && lineAlong <= line.max - inset;
  });
  let selected = walkway, target = null, declaredRoute = null;
  if (isCrosswalk) {
    const farEnd = Math.abs(upper - position) >= Math.abs(position - lower) ? upper : lower;
    const nearEnd = farEnd === upper ? lower : upper;
    let chosenEnd = farEnd;
    let endCandidate = walkPose(walkway, chosenEnd);
    if (!clearWalkTarget(world, person, endCandidate) && Math.abs(nearEnd - position) > 1.2) {
      const altCandidate = walkPose(walkway, nearEnd);
      if (clearWalkTarget(world, person, altCandidate)) {
        chosenEnd = nearEnd;
        endCandidate = altCandidate;
      }
    }
    person.walkDirection = chosenEnd >= position ? 1 : -1;
    selected = walkway;
    target = endCandidate;
    pattern = "crossing";
  }
  if (!target && (pattern === "emergence" || position < lower + 2 || position > upper - 2)) {
    const connections = (world.district.walkways ?? []).flatMap((line) => {
      if (line.id === walkway.id) return [];
      const joint = lineConnection(walkway, line);
      if (!joint || !clearWalkLeg(world, person, joint)) return [];
      const from = along(line, joint);
      const direction = line.max - from >= from - line.min ? 1 : -1;
      const point = walkPose(line, clamp(from + stride * direction,
        line.min + inset, line.max - inset));
      return distance(joint, point) > 0.6 && clearWalkTarget(world, person, point) &&
        walkSegmentClear(person, joint, point, world.statics ?? [], 0.12)
        ? [{ line, joint, point }] : [];
    });
    if (connections.length) {
      const connection = world.rng.pick(connections);
      selected = connection.line;
      target = connection.point;
      declaredRoute = [connection.joint, target];
    }
  }
  if (!target && !["parallel", "stationary"].includes(pattern) && opposite.length) {
    selected = world.rng.pick(opposite);
    if (avenue) pattern = "crossing";
    const shift = pattern === "diagonal" ? person.walkDirection * world.rng.range(2, 4) : 0;
    const baseSelectedAlong = walkway.axis === "diag" ? along(selected, crossOrigin) : crossPos;
    const candidate = walkPose(selected,
      clamp(baseSelectedAlong + shift, selected.min + inset, selected.max - inset));
    if (clearWalkLeg(world, person, candidate)) {
      target = candidate;
      if (avenue) declaredRoute = [walkPose(walkway, crossing), candidate];
    }
  }
  if (!target) {
    pattern = pattern === "stationary" ? pattern : "parallel";
    selected = walkway;
    // Both stride directions are legal catalogue choices; a blocked doorway
    // cannot make the walker select an obstacle corner as its destination.
    for (const multiplier of [1, -1, 0.5, -0.5]) {
      const candidate = walkPose(walkway,
        clamp(position + stride * person.walkDirection * multiplier, lower, upper));
      if (distance(person, candidate) > 0.5 && clearWalkLeg(world, person, candidate)) {
        target = candidate;
        if (multiplier < 0) person.walkDirection *= -1;
        break;
      }
    }
  }
  if (!target) {
    const candidate = walkPose(walkway, position);
    target = clearWalkTarget(world, person, candidate)
      ? candidate : { x: person.x, z: person.z };
    pattern = "stationary";
  }
  Object.assign(state, {
    pattern, walkwayId: walkway.id, targetWalkwayId: selected.id,
    decision: (state.decision ?? 0) + 1,
    stage: pattern === "emergence" ? "await-approach" : "moving",
    origin: { x: person.x, z: person.z }, destination: { ...target },
    startedTick: world.tick, startedDistanceM: person.distance ?? 0,
    holdS, reactionDone: false, holdAtTarget: false, routeConstrained: true,
    yieldAtCurb: !["diagonal", "emergence", "retreat"].includes(pattern),
  });
  person.walkRoute = declaredRoute;
  person.walkGoal = declaredRoute ? `${target.x},${target.z}` : null;
  person.walkPlanTick = world.tick;
  person.target = target;
  person.crossing = isCrosswalk ? true : (selected.axis === walkway.axis && selected.side !== walkway.side);
  person.side = walkway.side;
  person.along = position;
  const targetRoad = (world.district.drivingRoads ?? []).find((road) => road.id === selected.roadId);
  if (targetRoad) person.road = targetRoad;
  person.pause = pattern === "stationary" ? holdS + 0.8 : 0;
  if (pattern === "stationary" || pattern === "emergence") {
    state.holdUntilTick = world.tick + Math.ceil(
      (pattern === "stationary" ? holdS + 0.8 : 4) / STEP);
    if (pattern === "stationary") person.target = { x: person.x, z: person.z };
  }
  stateFor(world).metrics.pedestrianDecisions++;
  event(world, person, "walk-decision", person.distance > 0 ? "accepted-waypoint" : "authored-start", {
    pattern, walkwayId: walkway.id, targetWalkwayId: selected.id,
  });
  return true;
}

const approachingActors = [];
const walkPlanActors = [], walkPlanStatics = [], walkPlanObstacles = [];
const walkCornerActors = [], walkCornerStatics = [], walkCornerObstacles = [];
const walkTargetSolids = [];
const stoppedWalkerBoxes = [];
const walkGoalKeys = new WeakMap();
const walkTargetProbe = { type: "pedestrian", radius: 0, x: 0, z: 0 };
const walkMidpoint = { x: 0, z: 0 };
const walkerDrafts = new WeakMap();

function queryNear(index, point, radius, scratch) {
  return typeof index.nearInto === "function" ? index.nearInto(point, radius, scratch) : index.near(point, radius);
}

function copyInto(out, source) {
  for (const k in out) if (!Object.hasOwn(source, k)) delete out[k];
  for (const k in source) if (Object.hasOwn(source, k)) out[k] = source[k];
  return out;
}

function walkGoalKey(target) {
  let entry = walkGoalKeys.get(target);
  if (entry && Object.is(target.x, entry.x) && Object.is(target.z, entry.z)) return entry.key;
  if (!entry) walkGoalKeys.set(target, entry = {});
  entry.x = target.x;
  entry.z = target.z;
  return entry.key = `${target.x},${target.z}`;
}

function approachingVehicle(world, person, range = 15) {
  if (world.config?.cityIntegrity === CITY_INTEGRITY_V1) {
    const target = person.walkRoute?.[0] ?? person.target;
    const car = approachingWalkVehicle(person, target,
      world.actorIndex ? queryNear(world.actorIndex, person, range, approachingActors) : world.actors, range);
    return car ? { triggerActorId: car.id, distanceM: distance(person, car), speedMps: car.speed } : null;
  }
  let nearest = null, best = range;
  for (const car of world.actors ?? []) {
    if (car.type !== "vehicle" || car.speed < 0.35) continue;
    const dx = person.x - car.x, dz = person.z - car.z;
    if (Math.abs(dx) > best || Math.abs(dz) > best) continue;
    const d = Math.hypot(dx, dz);
    if (d >= best) continue;
    const s = Math.sin(car.heading), c = Math.cos(car.heading);
    const forward = dx * s + dz * c;
    const lateral = Math.abs(dx * c - dz * s);
    if (forward > -car.length / 2 && lateral < 7 && d < best) {
      best = d;
      nearest = car;
    }
  }
  return nearest ? { triggerActorId: nearest.id, distanceM: best, speedMps: nearest.speed } : null;
}

function copyWalker(person, reuseProposal) {
  if (!reuseProposal) {
    return {
      ...person,
      target: person.target ? { ...person.target } : { x: person.x, z: person.z },
      walkRoute: person.walkRoute?.map(point => ({ ...point })) ?? null,
      district: {
        ...person.district,
        origin: person.district?.origin ? { ...person.district.origin } : null,
        destination: person.district?.destination ? { ...person.district.destination } : null,
      },
    };
  }
  let draft = walkerDrafts.get(person);
  if (!draft) walkerDrafts.set(person, draft = { working: {}, states: [{}, {}] });
  const working = copyInto(draft.working, person);
  // A rejected movement must leave the actor's currently accepted district state untouched.
  const stateOut = person.district === draft.states[0] ? draft.states[1] : draft.states[0];
  const state = copyInto(stateOut, person.district);
  working.target = person.target || { x: person.x, z: person.z };
  working.walkRoute = person.walkRoute ?? null;
  state.origin = person.district?.origin || null;
  state.destination = person.district?.destination || null;
  working.district = state;
  return working;
}

function escapeStoppedVehicle(person, obstacles) {
  if (!person.crossing || person.speed > 0.1 ||
      walkSegmentBlocker(person, person, person.target, obstacles, 0.16)?.type !== "vehicle")
    return [];
  const desired = Math.atan2(person.target.x - person.x, person.target.z - person.z);
  for (const turn of [-0.55, 0.55, -0.95, 0.95, -1.6, 1.6, Math.PI]) {
    const heading = desired + turn;
    const waypoint = { x: person.x + Math.sin(heading) * 1.6, z: person.z + Math.cos(heading) * 1.6 };
    // At a bumper the route planner's padding can be tighter than physical
    // clearance. Take a clear first leg out of the padding, then rejoin.
    if (!walkSegmentClear(person, person, waypoint, obstacles, 0.12)) continue;
    const tail = planWalk({ ...person, ...waypoint }, person.target, obstacles);
    if (tail.length) return [waypoint, ...tail];
  }
  return [];
}

function prepareWalkRoute(world, person, sharedRoute) {
  const key = walkGoalKey(person.target);
  let obstacles = null;
  const allowMarginExit = canLeaveWalkMargin(world, person);
  if (person.walkGoal !== key || !person.walkRoute ||
      world.tick >= (person.walkPlanTick ?? 0) + 90) {
    const nearby = queryNear(world.actorIndex, person, 28, walkPlanActors);
    const statics = queryNear(world.staticIndex, person, 34, walkPlanStatics);
    obstacles = walkPlanObstacles;
    let count = 0;
    for (let i = 0; i < nearby.length; i++) {
      const actor = nearby[i];
      if (actor.id !== person.id && actor.type !== "pedestrian" && Math.abs(actor.speed ?? 0) < 0.8)
        obstacles[count++] = actor;
    }
    for (let i = 0; i < statics.length; i++) obstacles[count++] = statics[i];
    // Conservative boxes offer detour nodes; physical motion still uses circle bodies.
    let boxCount = 0;
    for (let i = 0; i < nearby.length; i++) {
      const actor = nearby[i];
      if (actor.id === person.id || actor.type !== "pedestrian" || !(actor.speed < 0.1 && actor.wait >= 1)) continue;
      const box = stoppedWalkerBoxes[boxCount++] ??= { id: null, type: "static", x: 0, z: 0, heading: 0, width: 0, length: 0 };
      box.id = actor.id;
      box.x = actor.x;
      box.z = actor.z;
      box.width = box.length = actor.radius * 2;
      obstacles[count++] = box;
    }
    obstacles.length = count;
    const first = person.walkRoute?.[0];
    if (person.walkGoal !== key || !first ||
        !walkSegmentClear(person, person, first, obstacles, 0.12, allowMarginExit)) {
      person.walkRoute = planWalk(person, person.target, obstacles, allowMarginExit);
      if (!person.walkRoute.length && world.config?.cityIntegrity === CITY_INTEGRITY_V1)
        person.walkRoute = escapeStoppedVehicle(person, obstacles);
    }
    person.walkGoal = key;
    person.walkPlanTick = world.tick;
  }
  while (person.walkRoute.length > 1 && distance(person, person.walkRoute[0]) < 0.25) {
    if (person.walkRoute === sharedRoute) person.walkRoute = sharedRoute.slice(1);
    else person.walkRoute.shift();
  }
  if (isNaturalCrowd(world, person) && person.walkRoute.length > 1 && distance(person, person.walkRoute[0]) <= 1.15) {
    let cornerObstacles = obstacles;
    if (!cornerObstacles) {
      cornerObstacles = walkCornerObstacles;
      const statics = queryNear(world.staticIndex, person, 18, walkCornerStatics);
      const actors = queryNear(world.actorIndex, person, 12, walkCornerActors);
      let count = 0;
      for (let i = 0; i < statics.length; i++) cornerObstacles[count++] = statics[i];
      for (let i = 0; i < actors.length; i++) {
        const actor = actors[i];
        if (actor.id !== person.id && actor.type !== "pedestrian" && Math.abs(actor.speed ?? 0) < 0.8)
          cornerObstacles[count++] = actor;
      }
      cornerObstacles.length = count;
    }
    const drivingRoads = world.district?.drivingRoads ?? world.roads ?? [];
    while (person.walkRoute.length > 1 && distance(person, person.walkRoute[0]) <= 1.15) {
      const nextPt = person.walkRoute[1];
      if (!walkSegmentClear(person, person, nextPt, cornerObstacles, 0.12, allowMarginExit)) break;
      if (!person.crossing && drivingRoads.length > 0 && !pointOnRoad(person, drivingRoads) && !pointOnRoad(nextPt, drivingRoads)) {
        walkMidpoint.x = (person.x + nextPt.x) * 0.5;
        walkMidpoint.z = (person.z + nextPt.z) * 0.5;
        if (pointOnRoad(walkMidpoint, drivingRoads)) break;
      }
      if (person.walkRoute === sharedRoute) person.walkRoute = sharedRoute.slice(1);
      else person.walkRoute.shift();
    }
  }
}

function isStoppedVehicle(actor) {
  return actor.type === "vehicle" && Math.abs(actor.speed) < 0.8;
}

function findWalkTargetBlocker(actors, target) {
  return actors.find(actor => isStoppedVehicle(actor) && overlaps(target, actor, WALK_TARGET_GAP));
}

// Only use this index during simultaneous proposals, before any body moves.
export function createWalkTargetQuery(actors) {
  const parked = new SpatialIndex();
  let maxRadius = 0;
  for (let order = 0; order < actors.length; order++) {
    const actor = actors[order];
    if (!isStoppedVehicle(actor)) continue;
    maxRadius = Math.max(maxRadius, Math.hypot(actor.length, actor.width) / 2);
    parked.add({ x: actor.x, z: actor.z, actor, order });
  }
  const near = [];
  return target => {
    const reach = target.radius + maxRadius + WALK_TARGET_GAP;
    if (!Number.isFinite(reach) || !Number.isFinite(target.x) || !Number.isFinite(target.z))
      return findWalkTargetBlocker(actors, target);
    let first;
    for (const candidate of parked.nearInto(target, reach, near)) {
      if ((!first || candidate.order < first.order) &&
          overlaps(target, candidate.actor, WALK_TARGET_GAP)) first = candidate;
    }
    return first?.actor;
  };
}

/** Uses the ordinary articulated body's acceleration, turning and continuous guard. */
export function stepDistrictPedestrian(world, person, targetBlocker, reuseProposal = false) {
  if (!isDistrict(world)) return pedestrianMotion(world, person);
  initializeDistrictActor(world, person);
  const working = copyWalker(person, reuseProposal), state = working.district;
  const sharedRoute = person.walkRoute;
  const behavior = stateFor(world), observations = behavior.observedPedestrians;
  const acceptedDistance = Math.max(0,
    (person.distance ?? 0) - (observations[person.id] ?? person.distance ?? 0));
  behavior.metrics.acceptedPedestrianDistanceM += acceptedDistance;
  observations[person.id] = person.distance ?? 0;
  state.observedDistanceM = person.distance ?? 0;
  if (!state.caseId && !person.target) nextDistrictWalk(world, working);
  if (!state.caseId && world.tick >= (state.targetRetryTick ?? 0)) {
    const target = walkTargetProbe;
    target.radius = working.radius;
    target.x = working.target.x;
    target.z = working.target.z;
    const blocker = targetBlocker ? targetBlocker(target) : findWalkTargetBlocker(world.actors, target);
    if (blocker) {
      state.targetRetryTick = world.tick + 90;
      event(world, person, "walk-retarget", "occupied-catalog-target", { blockedBy: blocker.id });
      nextDistrictWalk(world, working);
    } else if ((world.config?.cityVersion ?? 0) >= 5 && distance(working, working.target) > 6) {
      state.targetRetryTick = world.tick + 12;
    }
  }
  const naturalCrowd = isNaturalCrowd(world, person);
  const drivingRoads = world.district?.drivingRoads ?? world.roads ?? [];
  const onDrivingRoad = naturalCrowd && drivingRoads.length > 0 && pointOnRoad(working, drivingRoads);
  const progressed = (person.distance ?? 0) - (state.startedDistanceM ?? 0);
  let vehicle, approachChecked = false;
  let hold = false;
  if (!state.caseId && state.stage === "await-approach") {
    vehicle = approachingVehicle(world, working);
    approachChecked = true;
    hold = !onDrivingRoad && !vehicle && world.tick < state.holdUntilTick;
    if (!hold) {
      state.stage = "moving";
      working.pause = 0;
      event(world, person, "emergence", vehicle ? "vehicle-approach" : "bounded-idle-release",
        vehicle ?? {});
    }
  }
  if (!state.caseId && state.pattern === "stationary" && world.tick < state.holdUntilTick) {
    if (onDrivingRoad) {
      hold = false;
      working.pause = 0;
      nextDistrictWalk(world, working);
    } else {
      hold = true;
    }
  }
  if (!state.caseId && state.pattern === "stationary" && world.tick >= state.holdUntilTick) {
    event(world, person, "resume", "bounded-curb-hold-complete");
    nextDistrictWalk(world, working);
  }
  if (!state.caseId && !state.reactionDone && progressed > 0.55 &&
      (state.pattern === "hesitant" || state.pattern === "retreat") &&
      (world.config?.cityIntegrity !== CITY_INTEGRITY_V1 ||
        (person.crossing && person.road && state.origin &&
          !pointOnRoad(state.origin, [person.road]) && pointOnRoad(person, [person.road])))) {
    if (!approachChecked) {
      vehicle = approachingVehicle(world, working);
      approachChecked = true;
    }
    if (vehicle) {
      state.reactionDone = true;
      if (naturalCrowd && state.pattern === "hesitant") {
        // Under natural-crowd-v1, never freeze mid-asphalt; retreat to origin if closer, else hurry across.
        const canRetreat =
          state.origin &&
          !pointOnRoad(state.origin, drivingRoads) &&
          distance(working, state.origin) < distance(working, working.target) * 0.85;
        if (canRetreat) {
          state.stage = "retreating";
          working.target = { ...state.origin };
          working.walkRoute = null;
          working.crossing = false;
          state.holdAtTarget = true;
        } else {
          state.stage = "moving";
        }
        working.pause = 0;
      } else {
        state.holdUntilTick = world.tick + Math.ceil(state.holdS / STEP);
        state.stage = state.pattern === "retreat" ? "retreating" : "hesitating";
        if (state.pattern === "retreat") {
          working.target = { ...state.origin };
          working.walkRoute = null;
          working.crossing = false;
          state.holdAtTarget = true;
        }
      }
      event(world, person, state.stage, "vehicle-approach-after-entry", {
        ...vehicle, acceptedProgressM: progressed,
      });
    }
  }
  if (!state.caseId && state.stage === "hesitating") {
    hold = !onDrivingRoad && world.tick < state.holdUntilTick;
    if (!hold) {
      state.stage = "moving";
      working.pause = 0;
      event(world, person, "resume", "bounded-hesitation-complete");
    }
  }
  if (!state.caseId && state.stage === "retreating" &&
      state.origin && distance(working, state.origin) < 0.3 && working.speed < 0.08) {
    state.stage = "moving";
    state.holdAtTarget = false;
    if (state.destination) working.target = { ...state.destination };
    working.walkRoute = null;
    working.crossing = true;
    event(world, person, "resume", "accepted-retreat-arrival");
  }
  if (
    !state.caseId &&
    world.config?.manualDriveProfile === LIVE_MANUAL_DRIVE_PROFILE &&
    world.mode === "manual" &&
    world.player
  ) {
    const ego = world.player;
    const egoSpeed = ego.speed ?? 0;
    const absEgoSpeed = Math.abs(egoSpeed);
    if (absEgoSpeed > 1.2) {
      const moveSign = egoSpeed >= 0 ? 1 : -1;
      const sEgo = Math.sin(ego.heading) * moveSign;
      const cEgo = Math.cos(ego.heading) * moveSign;
      const dxEgo = working.x - ego.x;
      const dzEgo = working.z - ego.z;
      const halfLen = (ego.length ?? 4.2) * 0.5;
      const halfWid = (ego.width ?? 1.85) * 0.5;
      const bumperForwardM = dxEgo * sEgo + dzEgo * cEgo - halfLen;
      const signedLatM = dxEgo * cEgo - dzEgo * sEgo;
      const absLatM = Math.abs(signedLatM);
      const centerDistM = Math.hypot(dxEgo, dzEgo);
      const corridorLimitM = halfWid + 1.1;
      if (
        bumperForwardM > -0.6 &&
        (bumperForwardM <= 7.5 || centerDistM <= 7.5) &&
        absLatM < corridorLimitM &&
        Math.max(0, bumperForwardM) / absEgoSpeed < 1.9
      ) {
        const innerBumperHalfW = halfWid + (working.radius ?? 0.38) + 0.3;
        if (absLatM < innerBumperHalfW) {
          const outSign = signedLatM >= 0 ? 1 : -1;
          const stepOutTarget = {
            x: working.x + cEgo * outSign * 1.4,
            z: working.z - sEgo * outSign * 1.4,
          };
          if (
            state.origin &&
            distance(working, state.origin) > 0.25 &&
            Math.abs((state.origin.x - ego.x) * cEgo - (state.origin.z - ego.z) * sEgo) > absLatM + 0.2
          ) {
            working.target = { ...state.origin };
            working.walkRoute = null;
            working.crossing = false;
            working.pause = 0;
            state.stage = "retreating";
            state.holdAtTarget = true;
            hold = false;
          } else if (walkSegmentClear(working, working, stepOutTarget, world.statics ?? [], 0.12, true)) {
            state.destination ??= working.target ? { ...working.target } : { ...stepOutTarget };
            state.origin = { ...stepOutTarget };
            working.target = stepOutTarget;
            working.walkRoute = [stepOutTarget];
            working.pause = 0;
            state.stage = "retreating";
            state.holdAtTarget = true;
            hold = false;
          } else if (!onDrivingRoad) {
            hold = true;
            state.stage = "yielding-manual";
            state.holdUntilTick = Math.max(state.holdUntilTick ?? 0, world.tick + Math.ceil(0.5 / STEP));
          }
        } else {
          const nextWp = working.walkRoute?.[0] ?? working.target;
          const movingInward = !nextWp ||
            Math.abs((nextWp.x - ego.x) * cEgo - (nextWp.z - ego.z) * sEgo) < absLatM + 0.05;
          if (movingInward && !onDrivingRoad) {
            hold = true;
            state.stage = "yielding-manual";
            state.holdUntilTick = Math.max(state.holdUntilTick ?? 0, world.tick + Math.ceil(0.5 / STEP));
          }
        }
      }
    }
  }
  const requestedMode = working.motionMode;
  if (onDrivingRoad && !state.caseId && requestedMode !== "stop") {
    const urgentApproach =
      (approachChecked ? vehicle : approachingVehicle(world, working, 26)) ??
      (world.player &&
      Math.abs(world.player.speed ?? 0) > 3.5 &&
      distance(working, world.player) < 26
        ? { triggerActorId: world.player.id }
        : null);
    if (urgentApproach) {
      hold = false;
      working.pause = 0;
      working.motionMode = "jog";
      if (
        state.origin &&
        !pointOnRoad(state.origin, drivingRoads) &&
        distance(working, state.origin) < distance(working, working.target) * 0.72
      ) {
        working.target = { ...state.origin };
        working.walkRoute = null;
        working.crossing = false;
      }
    }
  }
  if (hold) working.motionMode = "stop";
  if (state.routeConstrained) prepareWalkRoute(world, working, sharedRoute);
  // The pedestrian's fallback waypoint planner can also consume a route head.
  if (working.walkRoute === sharedRoute && sharedRoute?.length > 1 && distance(working, sharedRoute[0]) < 0.25)
    working.walkRoute = sharedRoute.slice();
  const proposal = pedestrianMotion(world, working, true);
  proposal.motionMode = requestedMode;
  if (naturalCrowd && Number.isFinite(person.heading) && Number.isFinite(proposal.heading)) {
    const maxStep = 0.16;
    proposal.heading = person.heading + clamp(angleDelta(proposal.heading, person.heading), -maxStep, maxStep);
    proposal.turnRateRadS = angleDelta(proposal.heading, person.heading) / STEP;
  }
  if (hold && proposal.reason !== "blocked") proposal.reason = `district-${state.stage}`;
  else if (!state.caseId && proposal.reason === "walking" && state.pattern === "parallel")
    proposal.reason = "district-parallel";
  return proposal;
}

function activeVehicle(world, car) {
  if (car === world.player && world.mode === "manual")
    return Math.abs(world.input?.targetSpeed ?? 0) > 0.01 || Math.abs(car.speed) > 0.05;
  return (car.path?.length ?? 0) > 1 || Math.abs(car.speed) > 0.05;
}

function pathGeometry(path, scratch = null) {
  let geometry = scratch ?? pathGeometryCache.get(path);
  if (geometry?.path === path && geometry.immutable) return geometry;
  const count = path.length;
  let valid = geometry?.path === path && geometry.count === count;
  for (let i = 0; valid && i < count; i++)
    valid = Object.is(path[i].x, geometry.x[i]) && Object.is(path[i].z, geometry.z[i]);
  const immutable = hasImmutablePathPoints(path);
  if (valid) {
    geometry.immutable = immutable;
    return geometry;
  }
  if (!geometry) {
    geometry = makePathGeometry(false);
    pathGeometryCache.set(path, geometry);
  }
  if (!immutable) {
    if (!geometry.x || geometry.x.length < count) {
      const capacity = Math.max(8, count, (geometry.x?.length ?? 0) * 2);
      geometry.x = new Float64Array(capacity);
      geometry.z = new Float64Array(capacity);
    }
    for (let i = 0; i < count; i++) {
      geometry.x[i] = path[i].x;
      geometry.z[i] = path[i].z;
    }
  }
  geometry.next?.fill(-2, 0, count);
  geometry.path = path;
  geometry.immutable = immutable;
  geometry.count = count;
  geometry.zones?.clear();
  return geometry;
}

function makePathGeometry(scratch) {
  return { immutable: false, count: 0, path: null, x: null, z: null,
    next: null, lengths: null, headings: null, zones: scratch ? null : new Map() };
}

function getSegment(geometry, from) {
  const { path, count, immutable, x, z } = geometry;
  if (!geometry.next || geometry.next.length < count) {
    const capacity = Math.max(8, count, (geometry.next?.length ?? 0) * 2);
    geometry.next = new Int32Array(capacity).fill(-2, 0, count);
    geometry.lengths = new Float64Array(capacity);
    geometry.headings = new Float64Array(capacity);
  }
  const next = geometry.next;
  if (next[from] !== -2) return next[from];
  const startX = immutable ? path[from].x : x[from], startZ = immutable ? path[from].z : z[from];
  for (let to = from + 1; to < count; to++) {
    const targetX = immutable ? path[to].x : x[to], targetZ = immutable ? path[to].z : z[to];
    const dx = startX - targetX, dz = startZ - targetZ;
    const length = dx === 0 && dz === 0 ? 0 : Math.hypot(dx, dz);
    if (length < 0.03) continue;
    geometry.lengths[from] = length;
    geometry.headings[from] = Math.atan2(targetX - startX, targetZ - startZ);
    return next[from] = to;
  }
  return next[from] = -1;
}

function footprintFlags(path, car, zone, geometry) {
  let cached = path.zones.get(zone);
  if (!cached || cached.geometry !== geometry) {
    cached = { geometry, shapes: [] };
    path.zones.set(zone, cached);
  }
  const variants = cached.shapes;
  for (let i = 0; i < variants.length; i++) {
    const shape = variants[i];
    if (shape.length === car.length && shape.width === car.width) return shape.flags;
  }
  if (variants.length >= 8) variants.length = 0;
  const flags = new Uint8Array(path.count);
  variants.push({ length: car.length, width: car.width, flags });
  return flags;
}

const trajectoryPools = new WeakMap();
function trajectoryPool(world) {
  let pool = trajectoryPools.get(world);
  if (!pool) trajectoryPools.set(world, pool = { paths: [], routes: [], pathCount: 0, routeCount: 0 });
  return pool;
}

function addTrajectoryPoint(path, x, z, heading, metres, from = -1) {
  const index = path.count++;
  const point = path.points[index] ??= { x: 0, z: 0, heading: 0 };
  point.x = x;
  point.z = z;
  point.heading = heading;
  path.distances[index] = metres;
  path.fromIndices[index] = from;
}

function makeTrajectory() {
  return {
    points: [], distances: [], fromIndices: [], count: 0, geometry: null, tail: -1, horizonM: 0, mode: 0,
    manual: { probe: createVehicleProbeScratch(), command: { targetSpeed: 0, steer: 0 }, step: 0, travelled: 0, maxTravelM: 0 },
    ray: { x0: 0, z0: 0, sx: 0, cz: 0, heading: 0, d: 0, maxD: 0 },
    pool: null, scratchGeometry: null,
  };
}

function forwardPath(world, car, horizonM = 110, trial = false) {
  const pool = trajectoryPool(world);
  const path = pool.paths[pool.pathCount++] ??= makeTrajectory();
  path.pool = pool;
  path.count = 0;
  path.mode = 0;
  path.geometry = null;
  path.tail = -1;
  path.horizonM = horizonM;
  addTrajectoryPoint(path, car.x, car.z, car.heading, 0);
  if (car === world.player && world.mode === "manual") {
    path.mode = 1;
    const sign = (world.input?.targetSpeed ?? car.speed) < 0 ? -1 : 1;
    const manual = path.manual;
    const probe = vehicleProbeInto(car, sign * Math.max(1.2, Math.abs(car.speed)), manual.probe);
    manual.command.targetSpeed = probe.speed;
    manual.command.steer = world.input?.steer ?? 0;
    manual.step = manual.travelled = 0;
    manual.maxTravelM = Math.min(90, horizonM);
  } else if (car.path?.length > 1) {
    const scratch = trial ? path.scratchGeometry ??= makePathGeometry(true) : null;
    path.geometry = pathGeometry(car.path, scratch);
    const cursor = car.cursor ?? 0;
    const nearest = nearestPathPoint(car.path, car.x, car.z, cursor, Math.max(0, cursor - 2));
    for (let i = nearest; i < car.path.length && horizonM > 0; i++) {
      const x = path.geometry.immutable ? car.path[i].x : path.geometry.x[i];
      const z = path.geometry.immutable ? car.path[i].z : path.geometry.z[i];
      const dx = x - car.x, dz = z - car.z;
      if (i === nearest && dx * Math.sin(car.heading) + dz * Math.cos(car.heading) < -0.05) continue;
      const segment = dx === 0 && dz === 0 ? 0 : Math.hypot(-dx, -dz);
      if (segment < 0.03) continue;
      addTrajectoryPoint(path, x, z, Math.atan2(dx, dz), 0 + segment);
      path.tail = i;
      break;
    }
  } else {
    path.mode = 2;
    const sign = car.speed < 0 ? -1 : 1;
    const r = path.ray;
    r.x0 = car.x;
    r.z0 = car.z;
    r.sx = Math.sin(car.heading) * sign;
    r.cz = Math.cos(car.heading) * sign;
    r.heading = car.heading;
    r.d = 0.5;
    r.maxD = Math.min(90, horizonM);
  }
  return path;
}

// Extend the exact prefix once per car and tick, in the original addition order.
function extendTrajectory(path) {
  if (path.mode === 1) {
    const m = path.manual;
    if (m.step >= 500 || m.travelled >= m.maxTravelM) return false;
    const probe = m.probe;
    const x = probe.x, z = probe.z;
    m.command.targetSpeed = probe.speed;
    integrateVehicle(probe, m.command, Math.min(0.16, 0.3 / Math.abs(probe.speed)), probe);
    m.travelled += Math.hypot(x - probe.x, z - probe.z);
    m.step++;
    addTrajectoryPoint(path, probe.x, probe.z, probe.heading, m.travelled);
    return true;
  }
  if (path.mode === 2) {
    const r = path.ray;
    if (r.d > r.maxD) return false;
    const d = r.d;
    r.d += 0.5;
    addTrajectoryPoint(path, r.x0 + r.sx * d, r.z0 + r.cz * d, r.heading, d);
    return true;
  }
  const from = path.tail, geometry = path.geometry;
  if (from < 0) return false;
  const travelled = path.distances[path.count - 1];
  if (!(travelled < path.horizonM)) return false;
  const to = getSegment(geometry, from);
  if (to < 0) return false;
  const x = geometry.immutable ? geometry.path[to].x : geometry.x[to];
  const z = geometry.immutable ? geometry.path[to].z : geometry.z[to];
  addTrajectoryPoint(path, x, z, geometry.headings[from], travelled + geometry.lengths[from], from);
  path.tail = to;
  return true;
}

function trajectoryLength(path) {
  while (extendTrajectory(path)) {}
  return path.distances[path.count - 1];
}

const zonePose = { type: "vehicle", length: 0, width: 0, x: 0, z: 0, heading: 0 };

function routeThroughZone(car, zone, path, geometry = zoneGeometry(zone), approachM = Infinity) {
  let entryM = Infinity, exitedAtM = null, entryCount = 0;
  const pool = path.pool;
  const route = pool.routes[pool.routeCount] ??= {
    distanceM: 0, exitDistanceM: 0, hasExit: false, entryCount: 0, entryPath: null,
    exitIndices: [], exitCount: 0, corridor: null, corridorReady: false,
  };
  let exitCount = 0;
  const exitIndices = route.exitIndices;
  let flags = null;
  const occupied = occupies(car, zone, 0.12, geometry);
  const pose = zonePose;
  pose.type = car.type;
  pose.length = car.length;
  pose.width = car.width;
  let entered = occupied;
  if (entered) entryM = 0;
  for (let i = 0; i < path.count || extendTrajectory(path); i++) {
    const point = path.points[i], from = path.fromIndices[i];
    const alongM = path.distances[i];
    if (!entered && alongM > approachM) return null;
    if (from >= 0 && path.geometry?.zones && flags === null) flags = footprintFlags(path.geometry, car, zone, geometry);
    let inside;
    if (i === 0) inside = occupied;
    else if (from >= 0 && flags?.[from]) inside = flags[from] === 2;
    else {
      pose.x = point.x;
      pose.z = point.z;
      pose.heading = point.heading;
      inside = occupies(pose, zone, 0.12, geometry);
      if (from >= 0 && flags) flags[from] = inside ? 2 : 1;
    }
    if (inside && entryM === Infinity) {
      entryM = alongM;
      entered = true;
    }
    if (!entered) entryCount++;
    if (entered && !inside && alongM > entryM) {
      exitedAtM ??= alongM;
      exitIndices[exitCount++] = i;
      if (alongM - exitedAtM >= car.length + 0.5) break;
    }
  }
  if (!entered && entryM > approachM) return null;
  pool.routeCount++;
  route.distanceM = entryM;
  route.exitDistanceM = exitedAtM ?? Infinity;
  route.hasExit = exitedAtM !== null && exitCount > 0 &&
    path.distances[exitIndices[exitCount - 1]] - exitedAtM >= car.length + 0.35;
  route.entryCount = entryCount;
  route.entryPath = path;
  route.exitCount = exitCount;
  route.corridorReady = false;
  return route;
}

const inactiveTrafficRoute = Object.freeze({ distanceM: 0, hasExit: false, exitCount: 0, entryCount: 0 });
const corridorNeighbors = [];

function junctionCorridor(car, route) {
  if (!route?.hasExit) return null;
  if (route.corridorReady) return route.corridor;
  const { points, distances, count } = route.entryPath;
  const end = distances[route.exitIndices[route.exitCount - 1]];
  const corridor = route.corridor ??= { bodies: [], pool: [], index: new SpatialIndex([], 6) };
  const bodies = corridor.bodies;
  let i = 0;
  for (; i < count && distances[i] <= end; i++) {
    const src = points[i];
    const body = corridor.pool[i] ??= { x: 0, z: 0, heading: 0, type: "vehicle", length: 0, width: 0 };
    body.x = src.x;
    body.z = src.z;
    body.heading = src.heading;
    body.length = car.length;
    body.width = car.width;
    bodies[i] = body;
  }
  bodies.length = i;
  corridor.index.rebuild(bodies, { trackSnapshot: false });
  route.corridorReady = true;
  return corridor;
}

function clearOfCorridor(body, corridor) {
  const radius = Math.hypot(body.length, body.width) / 2 + corridor.index.maxHalfDiag + JUNCTION_CORRIDOR_GAP;
  const neighbors = corridor.index.nearInto(body, radius, corridorNeighbors);
  for (let i = 0; i < neighbors.length; i++) if (overlaps(body, neighbors[i], JUNCTION_CORRIDOR_GAP)) return false;
  return true;
}

function junctionQueueClearance(world, car, zone, route, corridors) {
  const normal = queueClearance(world, car, zone);
  if (!route || !corridors) return normal;
  const approach = route.entryPath;
  const waiting = { length: car.length, width: car.width };
  for (let i = 0; i < route.entryCount; i++) {
    const setback = route.distanceM - approach.distances[i];
    if (setback < normal - 0.35) break;
    Object.assign(waiting, approach.points[i]);
    // A diagonal exit can cross the queue's stop line outside the resource box.
    if (corridors.some(corridor => corridor && !clearOfCorridor(waiting, corridor)))
      return Math.max(normal, setback + 0.9);
  }
  return normal;
}

function compareJunctionApproaches(a, b, zone, routes) {
  const routeA = routes.get(`${zone.id}:${a.id}`), routeB = routes.get(`${zone.id}:${b.id}`);
  const exitA = Math.round((routeA?.exitDistanceM ?? Infinity) * 1e6);
  const exitB = Math.round((routeB?.exitDistanceM ?? Infinity) * 1e6);
  if (exitA !== exitB) return exitA < exitB ? -1 : 1;
  return (routeA?.distanceM ?? 0) - (routeB?.distanceM ?? 0) ||
    a.x - b.x || a.z - b.z || a.heading - b.heading ||
    (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
}

const approachPose = { type: "vehicle", length: 0, width: 0, x: 0, z: 0, heading: 0 };
const approachActors = [], storageActors = [], storageStatics = [];

function approachBlocker(world, car, route, actorIndex) {
  const pose = approachPose;
  pose.length = car.length;
  pose.width = car.width;
  const reach = actorIndex ? Math.hypot(car.length, car.width) / 2 + actorIndex.maxHalfDiag + .12 : 0;
  for (let i = 0; i < route.entryCount; i++) {
    const point = route.entryPath.points[i];
    pose.x = point.x;
    pose.z = point.z;
    pose.heading = point.heading;
    const near = actorIndex ? queryNear(actorIndex, pose, reach, approachActors) : world.actors;
    for (let n = 0; n < near.length; n++) {
      const other = near[n];
      if (other !== car && (actorIndex || other.id !== car.id) && other.type === "vehicle" && overlaps(pose, other, .12))
        return other.id;
    }
  }
  return null;
}

const storagePose = { type: "vehicle", length: 0, width: 0, x: 0, z: 0, heading: 0 };

function storageBlocker(world, car, route, zone, actorIndex) {
  if (!route.hasExit) return zone.id;
  const staticIndex = actorIndex && world.staticIndex;
  const radius = Math.hypot(car.width, car.length) / 2 + .12;
  const pose = storagePose;
  pose.type = car.type;
  pose.length = car.length;
  pose.width = car.width;
  for (let pIdx = 0; pIdx < route.exitCount; pIdx++) {
    const point = route.entryPath.points[route.exitIndices[pIdx]];
    pose.x = point.x;
    pose.z = point.z;
    pose.heading = point.heading;
    if (!bodyOnRoad(pose, world.roads, 0.12)) return zone.id;
    const actors = actorIndex ? queryNear(actorIndex, pose, radius + actorIndex.maxHalfDiag, storageActors) : world.actors ?? [];
    const statics = staticIndex ? queryNear(staticIndex, pose, radius + staticIndex.maxHalfDiag, storageStatics) : world.statics ?? [];
    for (let aIdx = 0; aIdx < actors.length; aIdx++) {
      const other = actors[aIdx];
      if (other.id !== car.id && overlaps(pose, other, 0.12)) return other.id;
    }
    for (let sIdx = 0; sIdx < statics.length; sIdx++) {
      const other = statics[sIdx];
      if (overlaps(pose, other, 0.12)) return other.id;
    }
  }
  return null;
}

export function onRoadLimit(world, car) {
  let limit = Infinity, roadId = null, width = 0;
  for (const road of world.district?.drivingRoads ?? world.drivingRoads ?? []) {
    let alongM, lateralM, heading;
    if (road.axis === "z") {
      alongM = car.z;
      lateralM = road.fixed - car.x;
      heading = 0;
    } else if (road.axis === "x") {
      alongM = car.x;
      lateralM = car.z - road.fixed;
      heading = Math.PI / 2;
    } else {
      const dx = car.x - road.x1, dz = car.z - road.z1;
      alongM = dx * road.ux + dz * road.uz;
      lateralM = -dx * road.uz + dz * road.ux;
      heading = road.heading ?? Math.atan2(road.ux, road.uz);
    }
    if (alongM < road.min - 0.2 || alongM > road.max + 0.2 || Math.abs(lateralM) > road.width / 2)
      continue;
    const aligned = Math.min(Math.abs(angleDelta(car.heading, heading)),
      Math.abs(angleDelta(car.heading, heading + Math.PI))) < 0.8;
    if (!aligned) continue;
    if (Number.isFinite(road.speedLimitMps) && road.speedLimitMps < limit) {
      limit = Math.max(0, road.speedLimitMps);
      roadId = road.id;
      width = road.width;
    }
  }
  return { limit, roadId, width };
}

export function rushRoadLimit(road, police = false) {
  // Only the authored broad, high-speed avenues get an arcade pace.
  return road.width >= 12 && road.limit >= 9 ? road.limit + (police ? 5 : 3.2) : road.limit;
}

export const isPackPursuit = variant => variant === "pack" || variant === "hunt" || variant === "survival";
export const isRushPack = variant => isPackPursuit(variant) || variant === "arcade";
export const usesRushPace = variant => variant === "rush" || variant === "cinematic" || isRushPack(variant);

export function arcadePatrolLimit(road) {
  return rushRoadLimit(road) + (road.width >= 12 ? 6.5 : 4.5);
}

function blockingCycles(cars) {
  const stopped = new Map(cars.filter((car) =>
    Math.abs(car.speed) < 0.15 && car.wait >= 5).map((car) => [car.id, car]));
  const examined = new Set();
  let count = 0;
  for (const id of stopped.keys()) {
    const chain = new Set();
    let current = id;
    while (stopped.has(current) && !examined.has(current) && !chain.has(current)) {
      chain.add(current);
      current = stopped.get(current).blockedBy;
    }
    if (chain.has(current)) count++;
    for (const visited of chain) examined.add(visited);
  }
  return count;
}

function withoutQueuedDeparture(world, route) {
  const exit = route?.exitCount ? route.entryPath.points[route.exitIndices[0]] : null;
  if (!exit) return null;
  const district = world.district;
  const road = district.drivingRoads.find((item) => item.id === onRoadLimit(world, exit).roadId);
  if (!road) return null;
  const frame = roadFrame(road);
  const sign = (Math.sin(exit.heading) * frame.ux + Math.cos(exit.heading) * frame.uz) > 0 ? 1 : -1;
  if (road.flow && road.flow !== sign) return null;
  const cuts = new Set([road.min, road.max]);
  for (const other of district.drivingRoads) {
    if (other === road) continue;
    if (!isDiagonalRoad(road) && !isDiagonalRoad(other)) {
      if (other.axis !== road.axis && other.fixed >= road.min && other.fixed <= road.max &&
          road.fixed >= other.min && road.fixed <= other.max)
        cuts.add(other.fixed);
    } else {
      const hit = roadIntersection(road, other, 0.5);
      if (hit) cuts.add(Math.max(road.min, Math.min(road.max, hit.alongA)));
    }
  }
  const alongVal = roadProject(road, exit).along, sorted = [...cuts].sort((a, b) => a - b);
  const index = sorted.findIndex((value, i) => i + 1 < sorted.length &&
    alongVal >= value && alongVal <= sorted[i + 1]);
  if (index < 0) return null;
  const min = sorted[index], max = sorted[index + 1], pieces = [];
  const subPiece = (subMin, subMax, flowOverride = road.flow) => {
    if (!isDiagonalRoad(road)) return { ...road, min: subMin, max: subMax, flow: flowOverride };
    const p1 = roadPointAt(road, subMin, 0), p2 = roadPointAt(road, subMax, 0);
    return makeDiagonalRoad({ ...road, x1: p1.x, z1: p1.z, x2: p2.x, z2: p2.z, flow: flowOverride });
  };
  if (road.min < min) pieces.push(subPiece(road.min, min));
  if (!road.flow) pieces.push(subPiece(min, max, -sign));
  if (max < road.max) pieces.push(subPiece(max, road.max));
  // Restrict only this search's existing directed link; the physical map stays unchanged.
  return { ...district, drivingRoads: district.drivingRoads.flatMap((item) => item === road ? pieces : [item]) };
}

function plannedPassageVisits(car, path, zone, cursor = 0) {
  const reach = car.length / 2;
  let visits = 0, inside = false;
  for (let i = cursor; i < path.length; i++) {
    const point = path[i];
    const next = point.x >= zone.minX - reach && point.x <= zone.maxX + reach &&
      point.z >= zone.minZ - reach && point.z <= zone.maxZ + reach;
    if (next && !inside) visits++;
    inside = next;
  }
  return visits;
}

export function planDistrictTrafficTrip(world, car, start) {
  const { district, actors } = world;
  const congested = district.conflictZones.filter((zone) => zone.kind === "single-lane" &&
    actors.filter((actor) => actor !== car && actor.type === "vehicle" &&
      plannedPassageVisits(actor, actor.path ?? [], zone, actor.cursor)).length >= 2);
  const goals = district.trafficGoals;
  let fallback = [];
  const maxTrials = (world.config?.cityVersion ?? 0) >= 5 ? Math.min(goals.length, 4) : goals.length;
  for (let i = 0; i < maxTrials; i++) {
    const goal = goals[(start + i) % goals.length];
    if (distance(car, goal) < 12) continue;
    const path = planDistrictRoute(district, car, goal, actors, navOptionsFor(world));
    if (path.length <= 10) continue;
    if (!congested.some((zone) => plannedPassageVisits(car, path, zone))) return markImmutablePath(path);
    if (!fallback.length) fallback = path;
  }
  return fallback.length ? markImmutablePath(fallback) : fallback;
}

const excludedZoneProfileCache = new WeakMap();

function getExcludedSingleLaneProfile(district, zone) {
  let byZone = excludedZoneProfileCache.get(district);
  if (!byZone) {
    byZone = new Map();
    excludedZoneProfileCache.set(district, byZone);
  }
  const cacheKey = `${zone.id}:${district.drivingRoads.length}`;
  if (byZone.has(cacheKey)) return byZone.get(cacheKey);
  const roads = district.drivingRoads.filter((road) => {
    if (zone.kind !== "single-lane" || road.flow || (road.laneOffsetM ?? 0) !== 0)
      return true;
    if (isDiagonalRoad(road)) {
      return road.x1 < zone.minX || road.x1 > zone.maxX ||
        road.x2 < zone.minX || road.x2 > zone.maxX ||
        road.z1 < zone.minZ || road.z1 > zone.maxZ ||
        road.z2 < zone.minZ || road.z2 > zone.maxZ;
    }
    return road.axis === "z"
      ? road.fixed < zone.minX || road.fixed > zone.maxX ||
        road.min < zone.minZ || road.max > zone.maxZ
      : road.fixed < zone.minZ || road.fixed > zone.maxZ ||
        road.min < zone.minX || road.max > zone.maxX;
  });
  const profile = roads.length < district.drivingRoads.length
    ? { ...district, drivingRoads: roads }
    : null;
  byZone.set(cacheKey, profile);
  return profile;
}

function replanQueuedVehicle(world, car, zone, queuedRoute, waitS = 0) {
  if (car.district.caseId && !car.district.allowReroute) return false;
  // A different internal road cannot bypass an occupied atomic resource.
  // Replan for a blocked exit, not merely to spend the same wait on a longer trip.
  if (!queuedRoute || !storageBlocker(world, car, queuedRoute, zone)) return false;
  const end = car.path?.at(-1), before = car.path?.at(-2);
  const goal = car.goal ?? car.parking ?? car.district.goal ?? (end && before ? {
    x: end.x, z: end.z,
    heading: Math.atan2(end.x - before.x, end.z - before.z),
  } : null);
  if (!goal) return false;
  const remaining = car.parking ? trajectoryLength(forwardPath(world, car, Infinity)) : null;
  const district = world.district;
  const excludedProfile = zone.kind === "single-lane"
    ? getExcludedSingleLaneProfile(district, zone)
    : null;
  // Avoid the occupied single-lane link, not its registered turning support.
  // Replanning a queue is still the same trip, never a new random destination.
  const profiles = excludedProfile ? [excludedProfile, district] : [district];
  if (queuedRoute && storageBlocker(world, car, queuedRoute, zone)) {
    const alternative = withoutQueuedDeparture(world, queuedRoute);
    if (alternative) profiles.push(alternative);
  }
  for (const profile of profiles) {
    const path = planDistrictRoute(profile, car, goal, world.actors, navOptionsFor(world));
    if (path.length <= 10 || !routeChanged(car.path, path)) continue;
    // Both mouths share one lease. Circling around the alley can add a
    // second visit to the same queue, even when it avoids the narrow link.
    if (zone.kind === "single-lane" &&
        plannedPassageVisits(car, path, zone) >
          plannedPassageVisits(car, car.path, car.cursor)) continue;
    const proposed = { ...car, path, cursor: 0 };
    const trajectory = forwardPath(world, proposed, car.parking ? Infinity : 110, true);
    if (car.parking) {
      const speedBound = Math.min(car.maxSpeed ?? 0, onRoadLimit(world, car).limit);
      // A precise arrival should not buy more extra driving than its observed delay.
      if (trajectoryLength(trajectory) - remaining > Math.max(0, waitS) * speedBound + 1e-6)
        continue;
    }
    const exit = routeThroughZone(proposed, zone, trajectory);
    if (storageBlocker(world, car, exit, zone)) continue;
    car.path = markImmutablePath(path);
    car.cursor = 0;
    return true;
  }
  return false;
}

function routeChanged(before, after) {
  if (before.length <= 64 || after.length <= 64) {
    for (let i = 0; i < after.length; i += 8)
      if (!before.some((point) =>
        (point.x - after[i].x) ** 2 + (point.z - after[i].z) ** 2 <= 1))
        return true;
    return false;
  }
  const cells = new Map();
  for (let j = 0; j < before.length; j++) {
    const pt = before[j];
    const cx = Math.floor(pt.x * 0.5);
    const cz = Math.floor(pt.z * 0.5);
    const k = (cx << 16) ^ (cz & 0xffff);
    let bucket = cells.get(k);
    if (bucket) bucket.push(pt);
    else cells.set(k, [pt]);
  }
  for (let i = 0; i < after.length; i += 8) {
    const ax = after[i].x, az = after[i].z;
    const cx0 = Math.floor(ax * 0.5), cz0 = Math.floor(az * 0.5);
    let matched = false;
    for (let dx = -1; dx <= 1 && !matched; dx++) {
      const hi = (cx0 + dx) << 16;
      for (let dz = -1; dz <= 1; dz++) {
        const bucket = cells.get(hi ^ ((cz0 + dz) & 0xffff));
        if (!bucket) continue;
        for (let b = 0; b < bucket.length; b++) {
          const pt = bucket[b];
          if ((pt.x - ax) ** 2 + (pt.z - az) ** 2 <= 1) {
            matched = true;
            break;
          }
        }
        if (matched) break;
      }
    }
    if (!matched) return true;
  }
  return false;
}

function distanceInsideZone(path, zone) {
  while (extendTrajectory(path)) {}
  let total = 0;
  for (let i = 1; i < path.count; i++) {
    const a = path.points[i - 1], b = path.points[i];
    let enter = 0, leave = 1;
    for (let axis = 0; axis < 2; axis++) {
      const start = axis === 0 ? a.x : a.z, end = axis === 0 ? b.x : b.z;
      const min = axis === 0 ? zone.minX : zone.minZ, max = axis === 0 ? zone.maxX : zone.maxZ;
      const delta = end - start;
      if (Math.abs(delta) < 1e-8) {
        if (start < min || start > max) { enter = 2; break; }
      } else {
        const low = (min - start) / delta, high = (max - start) / delta;
        enter = Math.max(enter, Math.min(low, high));
        leave = Math.min(leave, Math.max(low, high));
      }
    }
    total += Math.max(0, leave - enter) * distance(a, b);
  }
  return total;
}

function divertCongestedCirculation(world, car, approachZone, approachPath) {
  const state = stateFor(world);
  if (car === world.player || car.parking || car.district.caseId ||
      occupies(car, approachZone) ||
      state.reservations[approachZone.id]?.ownerId === car.id ||
      world.tick < (car.district.nextCongestionPlanTick ?? 0)) return false;
  for (const zone of world.district.conflictZones) {
    if (zone.kind !== "single-lane") continue;
    let demand = 0;
    for (const actor of world.actors) {
      if (actor !== car && actor.type === "vehicle" &&
          (occupies(actor, zone) || state.approaches[actor.id]?.zoneId === zone.id) && ++demand >= 2) break;
    }
    const queued = (state.queues[zone.id] ?? []).some((entry) => entry.waitS > 6 &&
      state.approaches[entry.actorId]?.zoneId === zone.id);
    if (demand < 2 && !queued) continue;
    const near = routeThroughZone(car, zone, approachPath);
    if (!near.hasExit) continue;
    const roads = world.district.drivingRoads.filter((road) => {
      if (road.flow || (road.laneOffsetM ?? 0) !== 0) return true;
      const contained = isDiagonalRoad(road)
        ? road.x1 >= zone.minX && road.x1 <= zone.maxX &&
          road.x2 >= zone.minX && road.x2 <= zone.maxX &&
          road.z1 >= zone.minZ && road.z1 <= zone.maxZ &&
          road.z2 >= zone.minZ && road.z2 <= zone.maxZ
        : road.axis === "z"
          ? road.fixed >= zone.minX && road.fixed <= zone.maxX &&
            road.min >= zone.minZ && road.max <= zone.maxZ
          : road.fixed >= zone.minZ && road.fixed <= zone.maxZ &&
            road.min >= zone.minX && road.max <= zone.maxX;
      if (!contained) return true;
      for (let i = Math.trunc(Math.max(0, car.cursor - 2)) || 0; i < car.path.length; i++) {
        const proj = roadProject(road, car.path[i]);
        if (proj.along > road.min + car.length && proj.along < road.max - car.length &&
            proj.absLateral < (isDiagonalRoad(road) ? 1e-3 : 1e-4)) return false;
      }
      return true;
    });
    if (roads.length === world.district.drivingRoads.length) continue;
    if ((world.config?.cityVersion ?? 0) >= 5 && world.pursuit?.gta?.config?.tacticalPursuit === "gta-tactical-v1") {
      if (world._routePlanTick === world.tick && world._routePlanCount >= 2) return false;
      if (world._routePlanTick !== world.tick) {
        world._routePlanTick = world.tick;
        world._routePlanCount = 0;
      }
      world._routePlanCount++;
    }
    car.district.nextCongestionPlanTick = world.tick + Math.ceil(6 / STEP);
    const end = car.path.at(-1), before = car.path.at(-2);
    const goal = car.goal ?? car.district.goal ?? {
      ...end, heading: Math.atan2(end.x - before.x, end.z - before.z),
    };
    const path = planDistrictRoute({ ...world.district, drivingRoads: roads }, car, goal, world.actors, navOptionsFor(world));
    if (path.length <= 10 || !routeChanged(car.path, path)) continue;
    const proposed = { ...car, path, cursor: 0 }, future = forwardPath(world, proposed, Infinity, true);
    const exit = routeThroughZone(proposed, approachZone, future);
    if (!Number.isFinite(exit.distanceM) || storageBlocker(world, car, exit, approachZone)) continue;
    const oldTransitM = distanceInsideZone(forwardPath(world, car, Infinity), zone);
    const newTransitM = distanceInsideZone(future, zone);
    if (newTransitM + car.length >= oldTransitM) continue;
    car.path = markImmutablePath(path);
    car.cursor = 0;
    state.metrics.replans++;
    state.metrics.reroutes++;
    event(world, car, "traffic-reroute", "observed-downstream-resource-queue", {
      zoneId: approachZone.id, congestedZoneId: zone.id, oldTransitM, newTransitM,
      routeChanged: true,
    });
    return true;
  }
  return false;
}

function trafficApproach(world, car, zoneRows, paths, routes) {
  let closest = null;
  const active = activeVehicle(world, car);
  let path;
  for (const { zone, geometry } of zoneRows) {
    if ((!active || outsideApproach(car, zone, Math.max(zone.approachM, car.length + 1)
          + car.length + 3)) && !occupies(car, zone, 0.12, geometry)) continue;
    if (active && !path) {
      path = forwardPath(world, car);
      paths.set(car.id, path);
    }
    const threshold = Math.max(zone.approachM, car.length + 1, car.speed ** 2 / (2 * 3.5) + 2);
    const route = active ? routeThroughZone(car, zone, path, geometry, threshold)
      : inactiveTrafficRoute;
    if (!route) continue;
    routes.set(`${zone.id}:${car.id}`, route);
    if (!closest || route.distanceM < closest.distanceM)
      closest = { zoneId: zone.id, distanceM: route.distanceM };
  }
  return closest;
}

function trafficResources(world) {
  const zones = world.district?.conflictZones;
  if (!zones || !(world.config?.cityVersion >= 4)) return zones ?? [];
  if (adjoiningJunctionResources.has(zones)) return adjoiningJunctionResources.get(zones);
  const resources = zones.slice();
  for (let i = 0; i < resources.length; i++) {
    let a = resources[i];
    if (a.kind !== "junction") continue;
    for (let j = i + 1; j < resources.length; j++) {
      const b = resources[j];
      if (b.kind !== "junction") continue;
      const x = Math.min(a.maxX, b.maxX) - Math.max(a.minX, b.minX);
      const z = Math.min(a.maxZ, b.maxZ) - Math.max(a.minZ, b.minZ);
      // When the mouths share a car-width boundary there is no exit storage
      // between them. Individual grants can leave two turning cars nose to nose.
      if (!((x === 0 && z >= VEHICLE.length) || (z === 0 && x >= VEHICLE.length))) continue;
      a = resources[i] = { ...a, id: `${a.id}+${b.id}`, approachM: Math.max(a.approachM, b.approachM),
        minX: Math.min(a.minX, b.minX), maxX: Math.max(a.maxX, b.maxX),
        minZ: Math.min(a.minZ, b.minZ), maxZ: Math.max(a.maxZ, b.maxZ) };
      resources.splice(j--, 1);
    }
  }
  adjoiningJunctionResources.set(zones, resources);
  return resources;
}

const zoneRowGridCache = new WeakMap();
const ZONE_GRID_M = 48;

function getIndexedZoneRows(zones) {
  let cached = zoneRowGridCache.get(zones);
  if (
    cached &&
    cached.len === zones.length &&
    zones.every((z, i) => {
      const r = cached.rows[i];
      return (
        r.zone === z &&
        r.geometry.id === z.id &&
        Object.is(r.geometry.minX, z.minX) &&
        Object.is(r.geometry.maxX, z.maxX) &&
        Object.is(r.geometry.minZ, z.minZ) &&
        Object.is(r.geometry.maxZ, z.maxZ) &&
        Object.is(r.approachM, z.approachM)
      );
    })
  ) {
    return cached;
  }
  const rows = zones.map((zone) => ({ zone, geometry: zoneGeometry(zone), approachM: zone.approachM }));
  const cells = new Map();
  let maxApproachM = 18;
  for (const row of rows) {
    const { zone } = row;
    maxApproachM = Math.max(maxApproachM, zone.approachM ?? 0);
    const x0 = Math.floor(zone.minX / ZONE_GRID_M), x1 = Math.floor(zone.maxX / ZONE_GRID_M);
    const z0 = Math.floor(zone.minZ / ZONE_GRID_M), z1 = Math.floor(zone.maxZ / ZONE_GRID_M);
    for (let x = x0; x <= x1; x++) {
      for (let z = z0; z <= z1; z++) {
        const key = (x << 16) ^ (z & 0xffff);
        let bucket = cells.get(key);
        if (!bucket) cells.set(key, bucket = []);
        bucket.push(row);
      }
    }
  }
  cached = { len: zones.length, rows, cells, maxApproachM };
  zoneRowGridCache.set(zones, cached);
  return cached;
}

function nearbyZoneRowsForCar(indexed, car) {
  if (indexed.rows.length <= 18) return indexed.rows;
  const len = Math.abs(car.length ?? 4.5), wid = Math.abs(car.width ?? 2.0);
  const reach = Math.max(indexed.maxApproachM, len + 1) + len + wid + 4;
  const x0 = Math.floor((car.x - reach) / ZONE_GRID_M), x1 = Math.floor((car.x + reach) / ZONE_GRID_M);
  const z0 = Math.floor((car.z - reach) / ZONE_GRID_M), z1 = Math.floor((car.z + reach) / ZONE_GRID_M);
  const seen = new Set(), out = [];
  for (let x = x0; x <= x1; x++) {
    for (let z = z0; z <= z1; z++) {
      const bucket = indexed.cells.get((x << 16) ^ (z & 0xffff));
      if (!bucket) continue;
      for (let i = 0; i < bucket.length; i++) {
        const row = bucket[i];
        if (!seen.has(row)) {
          seen.add(row);
          out.push(row);
        }
      }
    }
  }
  return out;
}

const _dtCars = [];
const _dtById = new Map();
const _dtPaths = new Map();
const _dtRoutes = new Map();
const _dtOccupantsByZone = new Map();
const _dtApproachesByZone = new Map();
const _dtZonesById = new WeakMap();

function getZoneMap(zones) {
  let map = _dtZonesById.get(zones);
  if (!map) {
    map = new Map();
    for (let i = 0; i < zones.length; i++) map.set(zones[i].id, zones[i]);
    _dtZonesById.set(zones, map);
  }
  return map;
}

/** First-arrival tickets are per-world and never timed out while occupied. */
export function updateDistrictTraffic(world) {
  if (!isDistrict(world)) return;
  const state = stateFor(world);
  if (state.lastTick === world.tick) return;
  const crazy = world.pursuit?.crazy;
  if (crazy && (world.tick - world.pursuit.startedTick) % (crazy.parking ? 8 : 4) !== 0) return;
  if ((world.config?.cityVersion ?? 0) >= 5 &&
      world.pursuit?.gta?.config?.tacticalPursuit === "gta-tactical-v1" &&
      state.lastTick === world.tick - 1 &&
      (world.tick & 1) === 1) {
    return;
  }
  state.lastTick = world.tick;
  const trajectories = trajectoryPool(world);
  trajectories.pathCount = trajectories.routeCount = 0;
  const integrity = world.config?.cityIntegrity === CITY_INTEGRITY_V1;
  const liveManualPlayer =
    world.config?.manualDriveProfile === LIVE_MANUAL_DRIVE_PROFILE && world.mode === "manual"
      ? world.player
      : null;
  const actorIndex = world.config?.densityProfile ? acquireWorldActorIndex(world, world.actors) : null;
  state.approaches = {};
  state.holds = {};
  _dtCars.length = 0;
  _dtById.clear();
  for (let i = 0; i < world.actors.length; i++) {
    const actor = world.actors[i];
    if (actor.type === "vehicle") {
      _dtCars.push(actor);
      _dtById.set(actor.id, actor);
    }
  }
  const cars = _dtCars;
  state.metrics.blockingCycles = blockingCycles(cars);
  state.metrics.peakBlockingCycles = Math.max(
    state.metrics.peakBlockingCycles, state.metrics.blockingCycles);
  const byId = _dtById;
  _dtPaths.clear();
  _dtRoutes.clear();
  _dtOccupantsByZone.clear();
  _dtApproachesByZone.clear();
  const paths = _dtPaths;
  const routes = _dtRoutes;
  const zones = trafficResources(world);
  const zoneMap = getZoneMap(zones);
  const indexedZones = getIndexedZoneRows(zones);
  const zoneRows = indexedZones.rows;
  const occupantsByZone = _dtOccupantsByZone;
  for (let c = 0; c < cars.length; c++) {
    const car = cars[c];
    initializeDistrictActor(world, car);
    const localZoneRows = nearbyZoneRowsForCar(indexedZones, car);
    for (let i = 0; i < localZoneRows.length; i++) {
      const { zone, geometry } = localZoneRows[i];
      if (occupies(car, zone, 0.12, geometry)) {
        let list = occupantsByZone.get(zone.id);
        if (!list) occupantsByZone.set(zone.id, list = []);
        list.push(car);
      }
    }
    const closest = trafficApproach(world, car, localZoneRows, paths, routes);
    if (closest) state.approaches[car.id] = closest;
  }
  const approachesByZone = _dtApproachesByZone;
  for (let c = 0; c < cars.length; c++) {
    const car = cars[c];
    const closest = state.approaches[car.id];
    const canDivert = !world.pursuit?.crazy && !((world.config?.cityVersion ?? 0) >= 5 &&
      world.pursuit?.gta?.config?.tacticalPursuit === "gta-tactical-v1" &&
      world._routePlanTick === world.tick && world._routePlanCount >= 2);
    if (canDivert && closest && paths.has(car.id) && divertCongestedCirculation(world, car,
      zoneMap.get(closest.zoneId), paths.get(car.id))) {
      if ((world.config?.cityVersion ?? 0) >= 5 && world.pursuit?.gta?.config?.tacticalPursuit === "gta-tactical-v1") {
        if (world._routePlanTick !== world.tick) {
          world._routePlanTick = world.tick;
          world._routePlanCount = 0;
        }
        world._routePlanCount++;
      }
      paths.delete(car.id);
      const updated = trafficApproach(world, car, nearbyZoneRowsForCar(indexedZones, car), paths, routes);
      if (updated) state.approaches[car.id] = updated;
      else delete state.approaches[car.id];
    }
    const approach = state.approaches[car.id];
    if (approach) {
      const group = approachesByZone.get(approach.zoneId);
      if (group) group.push(car);
      else approachesByZone.set(approach.zoneId, [car]);
    }
  }
  for (const { zone } of zoneRows) {
    const junction = integrity && zone.kind === "junction";
    let reservation = state.reservations[zone.id];
    const occupants = occupantsByZone.get(zone.id) ?? [];
    if (reservation) {
      const owner = byId.get(reservation.ownerId);
      const occupied = owner && occupants.includes(owner);
      if (occupied) {
        reservation.entered = true;
        if (distance(owner, reservation.lastPose) > 0.08) {
          reservation.lastProgressTick = world.tick;
          reservation.lastPose = { x: owner.x, z: owner.z };
        }
        state.metrics.occupiedRetentions++;
      } else {
        const stillApproaching = owner && activeVehicle(world, owner) &&
          state.approaches[owner.id]?.zoneId === zone.id;
        const progressed = owner && distance(owner, reservation.lastPose) > 0.08;
        if (progressed) {
          reservation.lastPose = { x: owner.x, z: owner.z };
          reservation.lastProgressTick = world.tick;
        }
        if (!owner || reservation.entered || !stillApproaching ||
            world.tick - reservation.lastProgressTick > 6 / STEP) {
          event(world, owner, "resource-release",
            reservation.entered ? "whole-body-cleared" : "inactive-outside-resource",
            { zoneId: zone.id, ticket: reservation.ticket });
          delete state.reservations[zone.id];
          reservation = null;
          state.metrics.releases++;
        }
      }
    }
    // An actual occupant outranks a stale, unentered reservation, including
    // an idle manual player. No lease can make an occupied resource empty.
    if (occupants.length && (!reservation ||
        !occupants.some((car) => car.id === reservation.ownerId))) {
      const occupant = junction
        ? occupants.sort((a, b) => compareJunctionApproaches(a, b, zone, routes))[0]
        : occupants[0];
      reservation = {
        ownerId: occupant.id, ticket: state.nextTicket++,
        sinceTick: world.tick, entered: true, lastProgressTick: world.tick,
        lastPose: { x: occupant.x, z: occupant.z },
      };
      state.reservations[zone.id] = reservation;
      event(world, occupant, "resource-occupancy", "actual-body-in-resource", { zoneId: zone.id });
    }
    const previousQueue = state.queues[zone.id] ?? [];
    const queue = [];
    const arrivals = approachesByZone.get(zone.id) ?? [];
    if (junction) arrivals.sort((a, b) => compareJunctionApproaches(a, b, zone, routes));
    for (const car of arrivals) {
      if (!activeVehicle(world, car) || reservation?.ownerId === car.id) continue;
      const earlier = previousQueue.find((entry) => entry.actorId === car.id);
      const entry = earlier ?? {
        actorId: car.id, ticket: state.nextTicket++, arrivedTick: world.tick,
        startDistanceM: car.distance ?? 0,
      };
      entry.waitS = (world.tick - entry.arrivedTick) * STEP;
      entry.progressM = Math.max(0, (car.distance ?? 0) - entry.startDistanceM);
      queue.push(entry);
      if (!earlier)
        event(world, car, "resource-arrival", "actual-path-approach", {
          zoneId: zone.id, ticket: entry.ticket,
          distanceM: state.approaches[car.id].distanceM,
        });
      state.metrics.peakWaitS = Math.max(state.metrics.peakWaitS, entry.waitS);
    }
    // Cairo Traffic: the Defensive AI ego moves up the ticket queue, so ordinary FIFO ahead of it
    // cannot starve the player; a reservation owner or an occupant still always finishes first.
    const egoBonusTicks = world.streetChaos?.active && world.mode === "auto" ? Math.ceil(60 / STEP) : 0;
    const queuedAt = (entry) => entry.arrivedTick - (egoBonusTicks && entry.actorId === world.player.id ? egoBonusTicks : 0);
    queue.sort((a, b) => {
      const arrival = queuedAt(a) - queuedAt(b);
      if (!arrival && junction)
        return compareJunctionApproaches(byId.get(a.actorId), byId.get(b.actorId), zone, routes);
      if (arrival || zone.kind !== "single-lane") return arrival || a.ticket - b.ticket;
      // Simultaneous arrivals should not inherit an actor-array priority.
      const aExit = routes.get(`${zone.id}:${a.actorId}`).exitDistanceM;
      const bExit = routes.get(`${zone.id}:${b.actorId}`).exitDistanceM;
      if (Number.isFinite(aExit) && Number.isFinite(bExit)) {
        const clearance = Math.round(aExit * 1e6) - Math.round(bExit * 1e6);
        if (clearance) return clearance;
      }
      return a.ticket - b.ticket;
    });
    state.queues[zone.id] = queue;
    if (!reservation && !occupants.length && queue.length) {
      for (let index = 0; index < queue.length; index++) {
        const entry = queue[index], candidate = byId.get(entry.actorId);
        const route = routes.get(`${zone.id}:${candidate.id}`);
        let heldResource = null;
        for (const zid in state.reservations) {
          if (state.reservations[zid].ownerId === candidate.id) {
            heldResource = zid;
            break;
          }
        }
        // A follower cannot bypass the held front ticket by reserving its lane.
        const entryBlocker = heldResource ? null : approachBlocker(world, candidate, route, actorIndex);
        const blocker = heldResource ?? entryBlocker ?? storageBlocker(world, candidate, route, zone, actorIndex);
        if (blocker) {
          if (candidate !== liveManualPlayer) {
            if (entryBlocker) state.metrics.entryQueueHolds++;
            else state.metrics.exitStorageHolds++;
            state.holds[candidate.id] = {
              zoneId: zone.id, blockedBy: blocker,
              reason: entryBlocker ? "district-entry-queue" : "district-exit-storage",
              distanceM: state.approaches[candidate.id].distanceM,
              stopBeforeM: queueClearance(world, candidate, zone),
              ticket: entry.ticket, waitS: entry.waitS,
            };
          }
          continue;
        }
        queue.splice(index, 1);
        reservation = {
          ownerId: candidate.id, ticket: entry.ticket, sinceTick: world.tick,
          entered: false, lastProgressTick: world.tick,
          lastPose: { x: candidate.x, z: candidate.z },
        };
        state.reservations[zone.id] = reservation;
        state.metrics.grants++;
        if (index > 0) state.metrics.eligibleBypasses++;
        event(world, candidate, "resource-grant", "first-eligible-ticket-and-clear-exit", {
          zoneId: zone.id, ticket: entry.ticket, waitS: entry.waitS,
          skippedBlockedTickets: index, arrivedTick: entry.arrivedTick,
          exitDistanceM: route.exitDistanceM,
        });
        break;
      }
    }
    const owner = junction && reservation && queue.length ? byId.get(reservation.ownerId) : null;
    const ownerCorridor = owner && junctionCorridor(owner, routes.get(`${zone.id}:${owner.id}`));
    const corridors = ownerCorridor ? [ownerCorridor] : null;
    let admitted;
    if (ownerCorridor && world.pursuit?.phase !== "running" && !world.streetChaos?.active) {
      // The first eligible ticket owns the junction. Other legs may proceed
      // only with disjoint body corridors and real entry/exit storage; include
      // each newly admitted leg before considering the next ticket.
      for (const car of occupants)
        if (car !== owner) corridors.push(junctionCorridor(car, routes.get(`${zone.id}:${car.id}`)));
      const alreadyOwns = new Set(Object.values(state.reservations).map(lease => lease.ownerId));
      for (const { actorId } of queue) {
        const car = byId.get(actorId);
        if (occupants.includes(car) || state.holds[car.id] || alreadyOwns.has(car.id)) continue;
        const route = routes.get(`${zone.id}:${car.id}`);
        const corridor = junctionCorridor(car, route);
        if (corridor && corridors.every(other => other && corridor.bodies.every(body => clearOfCorridor(body, other))) &&
            !approachBlocker(world, car, route, actorIndex) && !storageBlocker(world, car, route, zone, actorIndex)) {
          corridors.push(corridor);
          (admitted ??= new Set()).add(car);
        }
      }
    }
    if (integrity && zone.kind === "single-lane" && reservation) {
      const activeOwner = byId.get(reservation.ownerId);
      if (activeOwner && occupants.includes(activeOwner)) {
        for (const intruder of occupants) {
          if (intruder === activeOwner || intruder === liveManualPlayer || intruder.district?.caseId || state.holds[intruder.id]) continue;
          if (onRoadLimit(world, intruder).width > 4.5 && Array.isArray(intruder.path)) {
            const c0 = Math.max(0, intruder.cursor ?? 0);
            const cEnd = Math.min(intruder.path.length, c0 + 90);
            let entersAlley = false;
            for (let k = c0; k < cEnd; k += 4) {
              if (onRoadLimit(world, intruder.path[k]).width <= 4.2) {
                entersAlley = true;
                break;
              }
            }
            if (entersAlley) {
              state.holds[intruder.id] = {
                zoneId: zone.id,
                blockedBy: reservation.ownerId,
                reason: "district-single-lane",
                distanceM: 0,
                stopBeforeM: 0.55,
                ticket: reservation.ticket + 1,
                waitS: 0,
              };
            }
          }
        }
      }
    }
    for (const entry of queue) {
      const car = byId.get(entry.actorId);
      if (car === liveManualPlayer || occupants.includes(car) || admitted?.has(car)) continue;
      const route = routes.get(`${zone.id}:${car.id}`);
      state.holds[car.id] ??= {
        zoneId: zone.id, blockedBy: reservation?.ownerId ?? zone.id,
        reason: zone.kind === "single-lane" ? "district-single-lane" : "district-merge",
        distanceM: state.approaches[car.id].distanceM,
        stopBeforeM: junctionQueueClearance(world, car, zone, route, corridors),
        ticket: entry.ticket, waitS: entry.waitS,
      };
      const grandTacticalChase =
        (world.config?.cityVersion ?? 0) >= 5 &&
        world.pursuit?.gta?.config?.tacticalPursuit === "gta-tactical-v1";
      const farAmbientInChase =
        grandTacticalChase &&
        car !== world.player &&
        !world.pursuit?.patrols?.has?.(car) &&
        (car.x - (world.player?.x ?? 0)) ** 2 + (car.z - (world.player?.z ?? 0)) ** 2 > 110 * 110;
      if (!farAmbientInChase && !world.pursuit?.crazy &&
          entry.waitS > 6 &&
          (car !== world.player || (world.mode === "auto" && car.district.allowReroute === true)) &&
          (!car.district.caseId || car.district.allowReroute) &&
          car.district.reroutedTicket !== entry.ticket && car.speed < 0.08 &&
          world.tick >= (car.district.nextReplanTick ?? 0)) {
        car.district.nextReplanTick = world.tick + Math.ceil(6 / STEP);
        const previousPath = car.path;
        if (replanQueuedVehicle(world, car, zone, route, entry.waitS)) {
          car.district.reroutedTicket = entry.ticket;
          const changed = routeChanged(previousPath, car.path);
          state.metrics.replans++;
          if (changed) state.metrics.reroutes++;
          event(world, car, changed ? "traffic-reroute" : "traffic-replan", "accepted-queue-wait", {
            zoneId: zone.id, ticket: entry.ticket, waitS: entry.waitS,
            blockedBy: state.holds[car.id].blockedBy, routeChanged: changed,
          });
        }
      }
    }
  }
  for (const car of cars) {
    const profile = car.district;
    if (car === world.player || world.pursuit?.crazy?.cars.has(car) || (profile.caseId && !profile.loadingEnabled)) continue;
    if (profile.loadingUntilTick !== null && world.tick >= profile.loadingUntilTick) {
      profile.loadingUntilTick = null;
      if (profile.loadingOnce) profile.nextLoadingDistanceM = null;
      else {
        profile.nextLoadingDistanceM = (car.distance ?? 0) + world.rng.range(38, 72);
        profile.loadingDurationS = world.rng.range(0.7, 1.8);
      }
      event(world, car, "loading-resume", "bounded-loading-complete");
    }
    if (profile.loadingUntilTick === null && Number.isFinite(profile.nextLoadingDistanceM) &&
        (car.distance ?? 0) >= profile.nextLoadingDistanceM &&
        !state.approaches[car.id] && onRoadLimit(world, car).width >= 5 &&
        !cars.some((other) => other !== car && distance(other, car) < 9)) {
      profile.loadingUntilTick = world.tick + Math.ceil(
        (profile.loadingDurationS + Math.abs(car.speed) / VEHICLE.braking) / STEP);
      event(world, car, "loading-hold", "actual-trip-distance-and-clear-road", {
        distanceM: car.distance, durationS: profile.loadingDurationS,
      });
    }
  }
}

const bypassActorQuery = [], bypassStaticQuery = [], bypassActors = [];
const bypassProbe = createVehicleProbeScratch();
const bypassCommand = { steer: 0, targetSpeed: 0 };

function constructMidBlockBypass(world, car, blocker, road) {
  const drivingRoads = world.district?.drivingRoads ?? world.drivingRoads ?? [];
  const roadObj = drivingRoads.find((r) => r.id === road.roadId);
  if (!roadObj || roadObj.width < 11 || !car.path || car.path.length < 4) return null;
  const rFrame = roadFrame(roadObj);
  const sign = (Math.sin(car.heading) * rFrame.ux + Math.cos(car.heading) * rFrame.uz) >= 0 ? 1 : -1;
  if (roadObj.flow && roadObj.flow !== sign) return null;
  const carProj = roadProject(roadObj, car);
  const blkProj = roadProject(roadObj, blocker);
  const aheadCenterM = (blkProj.along - carProj.along) * sign;
  if (aheadCenterM <= 1.2 || aheadCenterM > 22) return null;
  const wheelbase = car.spec?.wheelbase ?? VEHICLE.wheelbase;
  const rearDist = wheelbase / 2;
  const carRearAlong = carProj.along - sign * rearDist;
  const curSignedLat = sign * carProj.leftOffset;
  const blkSignedLat = sign * blkProj.leftOffset;
  const halfRoad = roadObj.width / 2;
  const maxRightLat = halfRoad - car.width / 2 - 0.35;
  const minLeftLat = roadObj.flow ? -maxRightLat : -0.35;

  let rejoinIdx = -1;
  let rejoinProj = null;
  const startCursor = Math.max(0, car.cursor ?? 0);
  for (let i = startCursor; i < car.path.length; i++) {
    const pr = roadProject(roadObj, car.path[i]);
    if (pr.absLateral > halfRoad + 0.25) break;
    const pastBlockerM = (pr.along - blkProj.along) * sign;
    if (pastBlockerM >= 16) {
      rejoinIdx = i;
      rejoinProj = pr;
      break;
    }
    if (pastBlockerM >= 10) {
      rejoinIdx = i;
      rejoinProj = pr;
    }
  }
  if (rejoinIdx < 0 || !rejoinProj) return null;

  const candidateSignedLats = [];
  for (const shiftM of [2.85, 3.05, 2.7, 3.2]) {
    const innerLat = blkSignedLat - shiftM;
    if (innerLat >= minLeftLat && innerLat <= maxRightLat) candidateSignedLats.push(innerLat);
  }
  for (const shiftM of [2.85, 3.05, 2.7, 3.2]) {
    const outerLat = blkSignedLat + shiftM;
    if (outerLat >= minLeftLat && outerLat <= maxRightLat) candidateSignedLats.push(outerLat);
  }
  if (!candidateSignedLats.length) return null;

  const candidates = world.actorIndex ? queryNear(world.actorIndex, blocker, 38, bypassActorQuery) : world.actors;
  const nearActors = bypassActors;
  let nearbyCount = 0;
  for (let i = 0; i < candidates.length; i++) {
    const actor = candidates[i];
    if (actor !== car && actor !== blocker) nearActors[nearbyCount++] = actor;
  }
  nearActors.length = nearbyCount;
  const nearStatics = world.staticIndex ? queryNear(world.staticIndex, blocker, 34, bypassStaticQuery) : (world.statics ?? []);
  const smoothstep = (u) => {
    const t = clamp(u, 0, 1);
    return t * t * (3 - 2 * t);
  };
  const s0 = carRearAlong;
  const idealRampEnd = blkProj.along - sign * (blocker.length / 2 + rearDist + 0.9);
  const rampSpan = clamp((idealRampEnd - s0) * sign, 4.8, 12.5);
  const s1 = s0 + sign * rampSpan;
  const s2 = blkProj.along + sign * (blocker.length / 2 + 2.6);
  const s3 = rejoinProj.along;
  const totalAlong = (s3 - s0) * sign;
  if (totalAlong <= rampSpan + 4) return null;
  const endSignedLat = sign * rejoinProj.leftOffset;

  for (let k = 0; k <= 4; k++) {
    const probeAlong = s0 + sign * (totalAlong * k) / 4;
    const probePt = roadPointAt(roadObj, probeAlong, sign * blkSignedLat);
    const probeBox = { type: "vehicle", x: probePt.x, z: probePt.z, heading: car.heading, width: car.width, length: car.length };
    if (world.district?.conflictZones?.some((z) => occupies(probeBox, z))) return null;
  }

  for (const targetSignedLat of candidateSignedLats) {
    // Reject if any moving vehicle in the adjacent lane is alongside or closing in.
    let laneOccupied = false;
    for (let aIdx = 0; aIdx < nearActors.length; aIdx++) {
      const other = nearActors[aIdx];
      if (other.type !== "vehicle") continue;
      const op = roadProject(roadObj, other);
      const oSignedLat = sign * op.leftOffset;
      const oRelAlong = (op.along - carProj.along) * sign;
      if (Math.abs(oSignedLat - targetSignedLat) < (car.width + other.width) / 2 + 0.45 &&
          oRelAlong > -12 && oRelAlong < totalAlong + 8) {
        laneOccupied = true;
        break;
      }
    }
    if (laneOccupied) continue;

    const sampleCount = Math.max(12, Math.ceil(totalAlong / 0.35));
    const bypassPts = [];
    for (let k = 0; k <= sampleCount; k++) {
      const dAlong = (totalAlong * k) / sampleCount;
      const aPos = s0 + sign * dAlong;
      const passS1 = (aPos - s1) * sign;
      const passS2 = (aPos - s2) * sign;
      let sLat;
      if (passS1 <= 0) {
        sLat = curSignedLat + (targetSignedLat - curSignedLat) * smoothstep(dAlong / rampSpan);
      } else if (passS2 <= 0) {
        sLat = targetSignedLat;
      } else {
        const outSpan = Math.max(2.5, (s3 - s2) * sign);
        sLat = targetSignedLat + (endSignedLat - targetSignedLat) * smoothstep(passS2 / outSpan);
      }
      const pt = roadPointAt(roadObj, aPos, sign * sLat);
      bypassPts.push({ x: pt.x, z: pt.z });
    }
    const endBypassCursor = bypassPts.length - 1;
    for (let tIdx = rejoinIdx + 1; tIdx < car.path.length; tIdx++) {
      const p = car.path[tIdx];
      bypassPts.push({ x: p.x, z: p.z });
    }

    const probe = vehicleProbeInto(car, Math.max(car.speed ?? 0, 2.4), bypassProbe);
    let pCursor = 0;
    let valid = true;
    const speedCap = Math.min(road.limit, car.maxSpeed ?? 8, 7.5);
    for (let step = 0; step < 90 && pCursor < endBypassCursor; step++) {
      const prevPose = {
        type: "vehicle", x: probe.x, z: probe.z, heading: probe.heading,
        width: car.width, length: car.length,
      };
      const fCmd = followPath(probe, bypassPts, pCursor, true);
      pCursor = fCmd.cursor ?? pCursor;
      bypassCommand.steer = fCmd.steer;
      bypassCommand.targetSpeed = Math.min(fCmd.targetSpeed, speedCap);
      integrateVehicle(probe, bypassCommand, 0.12, probe);
      if (!bodyOnRoad(probe, world.roads, 0.12) || overlaps(probe, blocker, 0.34)) {
        valid = false;
        break;
      }
      for (let sIdx = 0; sIdx < nearStatics.length; sIdx++) {
        if (overlaps(probe, nearStatics[sIdx], 0.16)) {
          valid = false;
          break;
        }
      }
      if (!valid) break;
      for (let aIdx = 0; aIdx < nearActors.length; aIdx++) {
        const other = nearActors[aIdx];
        if (overlaps(probe, other, other.type === "pedestrian" ? 0.45 : 0.34)) {
          valid = false;
          break;
        }
      }
      if (!valid || !sweepSafe(prevPose, probe, [blocker], world.roads).safe) {
        valid = false;
        break;
      }
    }
    if (valid) {
      const frozen = markImmutablePath(bypassPts);
      car.path = frozen;
      car.cursor = 0;
      return { path: frozen, endCursor: endBypassCursor };
    }
  }
  return null;
}

const commandLeads = [], commandEgoNeighbors = [];
const noTraffic = Object.freeze([]);

export function districtTrafficCommand(world, car, command) {
  if (!isDistrict(world)) return command;
  initializeDistrictActor(world, car);
  if (
    world.config?.manualDriveProfile === LIVE_MANUAL_DRIVE_PROFILE &&
    car === world.player &&
    world.mode === "manual" &&
    !world.pursuit
  ) {
    return { ...command };
  }
  const integrity = world.config?.cityIntegrity === CITY_INTEGRITY_V1;
  const safeSpace = world.config?.safeSpaceProfile === SAFE_SPACE_PROFILE;
  const result = { ...command };
  const originalSign = command.targetSpeed < 0 ? -1 : 1;
  let speed = Math.abs(command.targetSpeed);
  const cap = (limit, reason, blockedBy) => {
    if (!Number.isFinite(limit) || limit >= speed - 1e-8) return;
    speed = Math.max(0, limit);
    result.targetSpeed = originalSign * speed;
    result.reason = reason;
    result.blockedBy = blockedBy;
  };
  const road = onRoadLimit(world, car);
  const rush = world.pursuit?.phase === "running" && usesRushPace(world.pursuit.variant);
  const patrol = rush && car.pursuitRole === "police";
  const arcadePatrol = patrol && isRushPack(world.pursuit.variant);
  const survival = world.pursuit?.phase === "running" && world.pursuit.survival;
  const reversingHunt = originalSign < 0 && world.pursuit?.phase === "running" &&
    ["hunt", "survival"].includes(world.pursuit.variant) && (car === world.player || command.reason === "police-reposition");
  const response = patrol ? world.pursuit.response : null;
  const fleet = world.pursuit?.crazy?.parking && world.pursuit.crazy.cars.has(car);
  const roadCap = fleet ? Math.min(car.maxSpeed, road.width >= 10 ? road.limit * 2.45
    : road.width >= 7.5 ? road.limit + 5.5 : Number.isFinite(road.limit) ? road.limit + 1.8 : 10)
    : arcadePatrol ? arcadePatrolLimit(road)
    : rush && (patrol || car === world.player) ? rushRoadLimit(road, patrol) : road.limit;
  cap(roadCap, "district-road-limit", road.roadId);
  const hold = reversingHunt ? null : stateFor(world).holds[car.id];
  if (car !== world.player) {
    const profileCap = !patrol && !fleet
      ? (car.maxSpeed ?? speed) * (PROFILE[car.district.profile]?.speedFactor ?? 1)
      : Infinity;
    cap(profileCap, "district-profile", null);
    let bypassEntry = integrity ? midBlockBypassMap.get(car) : null;
    if (bypassEntry?.active && (car.path !== bypassEntry.path || (car.cursor ?? 0) >= bypassEntry.endCursor)) {
      bypassEntry.active = false;
    }
    const s = Math.sin(car.heading), c = Math.cos(car.heading);
    const usualHeadway = fleet ? .65 : car.district.headwayS ?? 1.6;
    const leads = world.config?.densityProfile && world.actorIndex ? queryNear(world.actorIndex, car, 42, commandLeads) : world.actors;
    let stationaryLead = null;
    let stationaryLeadGap = Infinity;
    for (const other of reversingHunt ? noTraffic : leads) {
      if (other === car || other.type !== "vehicle") continue;
      if (arcadePatrol && (other === world.player || (survival && world.pursuit.patrols.has(other)))) continue;
      if (command.reason === "accident-bypass" && world.streetChaos?.active &&
          world.streetChaos.accidentActorIds?.includes(other.id)) continue;
      if (bypassEntry?.active && bypassEntry.blockerId === other.id && Math.abs(other.speed) < 0.25) continue;
      const target = response && other === world.player;
      // Physics still clips real contact. The patrol controller may not use
      // the hidden body's heading, lane position or speed as a pace cue.
      if (target && !response.sightedBy.has(car)) continue;
      const measured = target ? response.lastSeen : other;
      const dx = measured.x - car.x, dz = measured.z - car.z;
      const halfLength = (car.length + other.length) / 2;
      const side = (car.width + other.width) / 2 + 0.18;
      // Conservative enclosure of the exact 30 m forward-following corridor.
      const reach = 30 + Math.abs(halfLength) + Math.abs(side) + 1e-7;
      if (Math.abs(dx) > reach || Math.abs(dz) > reach ||
          Math.abs(angleDelta(car.heading, measured.heading)) > 0.65) continue;
      const forward = dx * s + dz * c;
      const lateral = Math.abs(dx * c - dz * s);
      const gap = forward - halfLength;
      if (forward <= 0 || lateral > side || gap > 30) continue;
      const headway = patrol ? (other === world.player ? 0.55 : 0.95) : usualHeadway;
      const followStandoffM = safeSpace && !patrol && !fleet ? (other === world.player ? 2.8 : 2.4) : 1.5;
      cap(Math.min(
        Math.max(0, measured.speed + (gap - followStandoffM - Math.abs(car.speed) * headway) / headway),
        Math.sqrt(Math.max(0, measured.speed ** 2 + 2 * 3.5 * (gap - followStandoffM))),
      ), "district-following", other.id);
      if (integrity && !target && Math.abs(other.speed) < 0.1 && gap < stationaryLeadGap) {
        stationaryLead = other;
        stationaryLeadGap = gap;
      }
    }
    const behState = stateFor(world);
    const genuinelyStationaryBlocker = Boolean(
      stationaryLead &&
      !behState.holds[stationaryLead.id] &&
      !behState.approaches[stationaryLead.id] &&
      (stationaryLead === world.player
        ? (world.mode === "manual" && Math.abs(world.input?.targetSpeed ?? 0) < 0.05)
        : (stationaryLead.wait ?? 0) >= 18 &&
          stationaryLead.reason !== "district-following" &&
          stationaryLead.reason !== "yielding"),
    );
    if (integrity && !hold && !patrol && !fleet && !car.district.caseId && !bypassEntry?.active &&
        road.width >= 11 && result.reason === "district-following" && genuinelyStationaryBlocker &&
        result.blockedBy === stationaryLead.id && stationaryLeadGap <= 16 && Math.abs(car.speed) < 2.8) {
      const approach = behState.approaches[car.id];
      const inConflict = (approach && approach.distanceM <= stationaryLeadGap + stationaryLead.length + 8) ||
        Boolean(world.district?.conflictZones?.some((z) => occupies(car, z) || occupies(stationaryLead, z)));
      if (!inConflict) {
        const dtTicks = bypassEntry && bypassEntry.blockerId === stationaryLead.id &&
          world.tick >= bypassEntry.lastTick && world.tick - bypassEntry.lastTick <= 8
          ? Math.max(1, world.tick - bypassEntry.lastTick)
          : 1;
        const blockedS = (bypassEntry && bypassEntry.blockerId === stationaryLead.id &&
          world.tick - bypassEntry.lastTick <= 8 ? bypassEntry.blockedS : 0) + dtTicks * STEP;
        const effectiveWaitS = Math.max(car.wait ?? 0, blockedS);
        const retryTick = bypassEntry?.retryTick ?? 0;
        bypassEntry = {
          active: false, blockerId: stationaryLead.id, path: null, endCursor: 0,
          blockedS, lastTick: world.tick, retryTick,
        };
        midBlockBypassMap.set(car, bypassEntry);
        if (effectiveWaitS >= 1.6 && world.tick >= retryTick) {
          const built = constructMidBlockBypass(world, car, stationaryLead, road);
          if (built) {
            bypassEntry.active = true;
            bypassEntry.path = built.path;
            bypassEntry.endCursor = built.endCursor;
            bypassEntry.blockedS = 0;
            bypassEntry.retryTick = world.tick + 90;
            const fresh = followPath(car, car.path, 0);
            result.steer = fresh.steer;
            result.cursor = fresh.cursor;
            result.reason = command.reason ?? "driving";
            result.blockedBy = null;
            speed = Math.abs(fresh.targetSpeed);
            result.targetSpeed = originalSign * speed;
            cap(roadCap, "district-road-limit", road.roadId);
            cap(profileCap, "district-profile", null);
            for (const other of reversingHunt ? noTraffic : leads) {
              if (other === car || other === stationaryLead || other.type !== "vehicle") continue;
              const dx = other.x - car.x, dz = other.z - car.z;
              const halfLength = (car.length + other.length) / 2;
              const side = (car.width + other.width) / 2 + 0.18;
              const reach = 30 + Math.abs(halfLength) + Math.abs(side) + 1e-7;
              if (Math.abs(dx) > reach || Math.abs(dz) > reach ||
                  Math.abs(angleDelta(car.heading, other.heading)) > 0.65) continue;
              const forward = dx * s + dz * c;
              const lateral = Math.abs(dx * c - dz * s);
              const gap = forward - halfLength;
              if (forward <= 0 || lateral > side || gap > 30) continue;
              cap(Math.min(
                Math.max(0, other.speed + (gap - 1.5 - Math.abs(car.speed) * usualHeadway) / usualHeadway),
                Math.sqrt(Math.max(0, other.speed ** 2 + 2 * 3.5 * (gap - 1.5))),
              ), "district-following", other.id);
            }
          } else {
            bypassEntry.retryTick = world.tick + 30;
          }
        }
      }
    }
    if (!world.pursuit?.crazy?.cars.has(car) && car.district.loadingUntilTick !== null &&
        world.tick < car.district.loadingUntilTick)
      cap(0, "district-loading", `loading:${car.id}`);
  } else if (
    safeSpace &&
    originalSign > 0 &&
    world.mode === "auto" &&
    !rush &&
    command.reason !== "evasive-shift" &&
    command.reason !== "accident-bypass"
  ) {
    const s = Math.sin(car.heading), c = Math.cos(car.heading);
    const egoHeadwayS = 1.75;
    const egoVehStandoffM = 2.8;
    const egoPedStandoffM = 2.85;
    const nearActors = world.actorIndex ? queryNear(world.actorIndex, car, 38, commandEgoNeighbors) : world.actors;
    const canBypassStopped = world.config?.unifiedDriver !== false && (road.width ?? 0) >= 10;
    for (let i = 0; i < nearActors.length; i++) {
      const other = nearActors[i];
      if (!other || other === car) continue;
      const dx = other.x - car.x;
      const dz = other.z - car.z;
      const forward = dx * s + dz * c;
      if (forward <= 0) continue;
      const lateral = Math.abs(dx * c - dz * s);
      if (other.type === "vehicle") {
        if (Math.abs(angleDelta(car.heading, other.heading)) > 0.55) continue;
        const sideLimit = (car.width + other.width) * 0.5 + 0.35;
        if (lateral > sideLimit) continue;
        const gap = forward - (car.length + other.length) * 0.5;
        if (gap > 34) continue;
        if (canBypassStopped && Math.abs(other.speed ?? 0) < 0.25) continue;
        const leadSpeed = Math.max(0, other.speed ?? 0);
        const stopCurve = Math.sqrt(Math.max(0, leadSpeed ** 2 + 2 * 2.8 * (gap - egoVehStandoffM)));
        const targetGap = egoVehStandoffM + leadSpeed * egoHeadwayS;
        const followSpeed = leadSpeed < 0.12
          ? (gap <= egoVehStandoffM + 0.06 ? 0 : stopCurve)
          : Math.min(stopCurve, Math.max(0, leadSpeed + (gap - targetGap) / egoHeadwayS));
        cap(followSpeed, "district-following", other.id);
      } else if (other.type === "pedestrian") {
        const pedR = other.radius ?? 0.38;
        if (forward > 32 || lateral > car.width * 0.5 + pedR + 1.15) continue;
        const onOrNearRoad = other.crossing || pointOnRoad(other, world.roads, -0.5);
        if (!onOrNearRoad) continue;
        const pedGap = forward - car.length * 0.5 - pedR;
        cap(Math.sqrt(Math.max(0, 2 * 2.8 * (pedGap - egoPedStandoffM))), "yielding", other.id);
      }
    }
  }
  const cautiousUntil = integrity ? cautiousClearanceUntilMap.get(car) : undefined;
  if (cautiousUntil !== undefined) {
    if (world.tick < cautiousUntil) cap(2.4, "district-cautious-clearance", null);
    else cautiousClearanceUntilMap.delete(car);
  }
  if (hold)
    cap(Math.sqrt(Math.max(0, hold.distanceM - (hold.stopBeforeM ?? 0.55)) * 2 * 3.5),
      hold.reason, hold.blockedBy);
  return result;
}

export function districtBehaviorDiagnostics(world) {
  if (!isDistrict(world)) return null;
  const state = stateFor(world);
  return structuredClone({
    source: "world-reference", perceptionInput: false,
    tick: world.tick, reservations: state.reservations,
    queues: state.queues, approaches: state.approaches, holds: state.holds,
    metrics: state.metrics, events: state.events,
    actors: world.actors.slice(0, 170).map((actor) => ({
      id: actor.id, type: actor.type,
      profile: actor.district?.profile ?? actor.district?.pattern ?? null,
      stage: actor.district?.stage ?? null,
      acceptedDistanceM: actor.distance, speedMps: actor.speed,
      reason: actor.reason, blockedBy: actor.blockedBy ?? null,
    })),
  });
}
