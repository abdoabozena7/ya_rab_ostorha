import { STEP, VEHICLE, clamp } from "./config.js";
import { createCrazyParking, endCrazyParking, launchCrazyParking } from "./crazy-fleet-parking.js";
import { planDistrictRoute } from "./district-navigation.js";
import { angleDelta, bodyOnRoad, distance, pointOnRoad, roadFrame, roadIntersection, roadPointAt, roadPoseAt, roadProject }
  from "./geometry.js";
import { jogToward } from "./pedestrian.js";
import { followPath, markImmutablePath } from "./vehicle.js";
import { walkSegmentClear } from "./walk-route.js";

export const METRO_CRAZY_MODE = "metro-crazy-v1";
export const METRO_CRAZY_FLEET = "metro-crazy-v2";

const walkGraphs = new WeakMap();
const resumeTicks = new WeakMap();
const REPLAN_STRIDE = 4;

function roadAt(roads, pose, aligned) {
  let best = null, score = Infinity;
  for (const road of roads) {
    const along = roadProject(road, pose);
    const offEnd = Math.max(0, road.min - along.along, along.along - road.max);
    const yaw = aligned ? Math.abs(Math.sin(angleDelta(pose.heading, roadFrame(road).heading))) : 0;
    const cost = Math.hypot(along.absLateral, offEnd) + 10 * yaw;
    if (cost < score) { best = road; score = cost; }
  }
  return best;
}

function walkGraph(roads) {
  const cached = walkGraphs.get(roads);
  if (cached) return cached;
  const points = [], byRoad = new Map(), byPosition = new Map();
  function nodeAt(p) {
    const key = `${Math.round(p.x * 10)},${Math.round(p.z * 10)}`;
    if (!byPosition.has(key)) {
      byPosition.set(key, points.length);
      points.push({ ...p, edges: [] });
    }
    return byPosition.get(key);
  }
  for (const road of roads) byRoad.set(road, [
    nodeAt(roadPointAt(road, road.min)), nodeAt(roadPointAt(road, road.max)),
  ]);
  for (let i = 0; i < roads.length; i++) for (let j = i + 1; j < roads.length; j++) {
    const hit = roadIntersection(roads[i], roads[j], .3);
    if (!hit) continue;
    const id = nodeAt(hit);
    byRoad.get(roads[i]).push(id);
    byRoad.get(roads[j]).push(id);
  }
  for (const [road, raw] of byRoad) {
    const ids = [...new Set(raw)].sort((a, b) => roadProject(road, points[a]).along - roadProject(road, points[b]).along);
    byRoad.set(road, ids);
    for (let i = 1; i < ids.length; i++) {
      const a = ids[i - 1], b = ids[i], span = distance(points[a], points[b]);
      points[a].edges.push({ id: b, span });
      points[b].edges.push({ id: a, span });
    }
  }
  const graph = { points, byRoad };
  walkGraphs.set(roads, graph);
  return graph;
}

// One route field serves every runner. Only the local approach is planned per body.
function walkingCosts(graph, road, target) {
  const { points, byRoad } = graph;
  const cost = new Float64Array(points.length).fill(Infinity);
  const seen = new Uint8Array(points.length);
  const along = roadProject(road, target).along, ids = byRoad.get(road);
  let hi = ids.findIndex(id => roadProject(road, points[id]).along >= along);
  if (hi < 0) hi = ids.length - 1;
  for (let i = Math.max(0, hi - 1); i <= hi; i++) cost[ids[i]] = distance(points[ids[i]], target);
  for (let iteration = 0; iteration < points.length; iteration++) {
    let best = -1;
    for (let i = 0; i < points.length; i++) {
      if (!seen[i] && Number.isFinite(cost[i]) && (best < 0 || cost[i] < cost[best])) best = i;
    }
    if (best < 0) break;
    seen[best] = 1;
    for (const { id, span } of points[best].edges) cost[id] = Math.min(cost[id], cost[best] + span);
  }
  return cost;
}

function updateTarget(world, state) {
  const player = world.player;
  state.road = roadAt(world.drivingRoads, player, true);
  const { road } = state, frame = roadFrame(road), position = roadProject(road, player);
  const forward = Math.cos(angleDelta(player.heading, frame.heading)) * (player.speed < -.8 ? -1 : 1);
  state.side = forward < 0 ? -1 : 1;
  state.along = clamp(position.along + state.side * (13 + Math.min(Math.abs(player.speed), 12) * 1.15),
    road.min + 3, road.max - 3);
  state.target = roadPointAt(road, state.along);
  state.costs = walkingCosts(state.graph, road, state.target);
  if (state.parking && player.speed >= .6 && position.absLateral <= road.width / 2 + .6) {
    const previous = state.tailRoads.at(-1);
    if (!previous || previous.road !== road || Math.abs(previous.along - position.along) >= 5) {
      state.tailRoads.push({ road, side: state.side, along: position.along,
        offset: position.leftOffset, x: player.x, z: player.z, tick: world.tick });
      while (state.tailRoads.length > 12) state.tailRoads.shift();
    }
  }
}

export function beginCrazyPressure(world, run) {
  if (!run.gta?.config.crazyMode) return;
  const state = {
    cars: new Map(), people: new Map(), targetTick: -1,
    graph: walkGraph(world.drivingRoads), actorCount: -1, plans: 0, lastPlanTick: -1,
  };
  if (run.gta.config.crazyMode === METRO_CRAZY_FLEET) {
    state.parking = createCrazyParking(world);
    state.tailRoads = [];
  }
  run.crazy = state;
  registerActors(world, run, state);
}

function registerActors(world, run, state) {
  if (state.actorCount === world.actors.length) return;
  const count = world.actors.length;
  for (let i = 0; i < count; i++) {
    const a = world.actors[i];
    if (a === world.player || run.patrols.has(a)) continue;
    if (a.type === "vehicle" && !state.cars.has(a)) {
      const slot = state.parking?.slots.get(a.id);
      const mergedPath = slot?.actor === a ? a.path : null;
      const entry = { home: a.path, homeCursor: a.cursor, x: a.x, z: a.z, next: world.tick,
        index: i, chasePath: mergedPath, target: null, tries: 0 };
      if (state.parking) {
        entry.pullout = mergedPath;
        entry.curbPullout = Boolean(mergedPath && !slot.site.roadId);
        entry.failed = 0;
        entry.normalSpec = a.spec;
        entry.normalPace = a.maxSpeed;
        const compact = a.kind === "tuktuk", heavy = ["van", "pickup", "truck"].includes(a.kind);
        a.maxSpeed = compact ? 20 : heavy ? 23.5 : 27.5;
        a.spec = { ...a.spec, acceleration: compact ? 4.1 : heavy ? 3.9 : 5.3,
          braking: compact ? 7 : 8.2, steerRate: compact ? 2 : 1.65 };
        if (mergedPath) entry.next = world.tick + 72;
      }
      state.cars.set(a, entry);
    } else if (a.type === "pedestrian" && !state.people.has(a))
      state.people.set(a, { index: i, next: world.tick + (i & 7), waypoint: null, motion: {} });
  }
  state.actorCount = count;
}

export function stepCrazyPressure(world) {
  const run = world.pursuit, state = run?.crazy, tick = world.tick;
  if (!state) return;
  if (state.parking) launchCrazyParking(world, run, state.parking);
  registerActors(world, run, state);
  if (tick >= state.targetTick) {
    updateTarget(world, state);
    state.targetTick = tick + 26;
  }
  if ((tick - run.startedTick) % REPLAN_STRIDE !== 0 || state.lastPlanTick === tick) return;
  const localTurn = ((tick - run.startedTick) / REPLAN_STRIDE) % 2 === 0;
  let next = null, best = Infinity;
  for (const [a, entry] of state.cars) {
    if (entry.next > tick || entry.pullout) continue;
    const playerDistance = (a.x - world.player.x) ** 2 + (a.z - world.player.z) ** 2;
    const score = (localTurn ? playerDistance : entry.index * 80) +
      (entry.chasePath ? (state.parking && localTurn ? 1800 : 16000) : 0) + entry.next;
    if (score < best) { next = a; best = score; }
  }
  if (!next) return;
  const entry = state.cars.get(next), old = entry.chasePath;
  if (old && next.cursor + 16 < old.length && entry.target && distance(entry.target, state.target) < 12) {
    entry.next = tick + 36;
    return;
  }
  const { road } = state;
  const lane = road.flow || (state.parking ? state.side
    : (entry.tries % 2 ? -1 : 1) * (entry.index % 3 === 0 ? -state.side : state.side));
  const offset = (entry.tries % 3 === 2 ? -12 : (entry.index % 5 - 2) * 3);
  const aimAlong = state.parking
    ? roadProject(road, world.player).along - state.side * (8 + entry.failed % 4 * 4)
    : state.along;
  const along = clamp(aimAlong + state.side * offset, road.min + 4, road.max - 4);
  const goal = { ...roadPoseAt(road, along, lane), roadId: road.id };
  const path = planDistrictRoute(world.district, next, goal);
  state.lastPlanTick = tick;
  state.plans++;
  entry.next = tick + (path.length > 2 ? 110 : 52);
  entry.tries++;
  if (state.parking) entry.failed = path.length > 2 ? 0 : entry.failed + 1;
  if (path.length <= 2) return;
  for (const point of path) Object.freeze(point);
  Object.freeze(path);
  markImmutablePath(path);
  entry.chasePath = next.path = path;
  entry.target = state.target;
  next.cursor = 0;
}

function laneFollow(actor, road, side, lead, leadPace) {
  const frame = roadFrame(road), { along, leftOffset } = roadProject(road, actor);
  const forward = (lead.along - along) * side;
  const heading = frame.heading + (side < 0 ? Math.PI : 0);
  if (forward < 3 || forward > 105 || Math.abs(angleDelta(actor.heading, heading)) > .62 ||
      Math.abs(leftOffset) > road.width / 2 - actor.width / 2 ||
      along < road.min || along > road.max) return null;
  const nominalOffset = side * (road.laneOffsetM ?? 0);
  const lane = Math.abs(lead.offset - nominalOffset) <= 2.6 ? lead.offset : nominalOffset;
  const desiredOffset = clamp(lane, -road.width / 2 + actor.width / 2 + .55, road.width / 2 - actor.width / 2 - .55);
  const look = Math.min(forward, 5 + Math.max(0, actor.speed) * .38);
  const target = roadPointAt(road, clamp(along + side * look, road.min, road.max), desiredOffset);
  const yaw = angleDelta(Math.atan2(target.x - actor.x, target.z - actor.z), actor.heading);
  const steer = Math.atan2(2 * (actor.spec?.wheelbase ?? VEHICLE.wheelbase) * Math.sin(yaw),
    Math.max(2, distance(actor, target)));
  const gap = forward - (lead.length + actor.length) / 2;
  const buffer = 2.8 + Math.max(0, actor.speed) * .34;
  return { steer, targetSpeed: Math.min(actor.maxSpeed, Math.sqrt(leadPace ** 2 + 11 * Math.max(0, gap - buffer)),
    Math.max(0, leadPace + (gap - buffer) * 1.6)), reason: "crazy-tail" };
}

function followPlayerLane(world, actor, state, entry) {
  const { player } = world, { road, side } = state;
  if ((actor.x - player.x) ** 2 + (actor.z - player.z) ** 2 > 108 ** 2) return null;
  const projection = roadProject(road, player);
  const heading = roadFrame(road).heading + (side < 0 ? Math.PI : 0);
  const live = Math.abs(angleDelta(player.heading, heading)) < .9 &&
    projection.absLateral <= road.width / 2 + 1.6
    ? laneFollow(actor, road, side, { along: projection.along, offset: projection.leftOffset, length: player.length },
        Math.max(0, player.speed)) : null;
  if (live) return live;
  // Carry traffic along the approach after a turn, not blindly across the
  // corner to the player's current street. Release the lane when the car has entered it.
  for (let i = state.tailRoads.length - 1; i >= 0; i--) {
    const crumb = state.tailRoads[i];
    if (crumb.road === road || world.tick - crumb.tick > 360) continue;
    const tail = laneFollow(actor, crumb.road, crumb.side, { ...crumb, length: 0 }, 3.8);
    if (!tail || tail.targetSpeed < 1.8) continue;
    entry.next = Math.min(entry.next, world.tick + 14);
    return tail;
  }
  return null;
}

export function crazyVehicleCommand(world, actor) {
  const state = world.pursuit.crazy;
  const entry = state?.cars.get(actor);
  if (state?.parking && entry) {
    if (entry.pullout) {
      const path = entry.pullout, command = followPath(actor, path, actor.cursor, false, 32);
      actor.cursor = command.cursor;
      if ((command.remaining > 2.2 && distance(actor, path.at(-1)) > 2.1) ||
          (entry.curbPullout && !bodyOnRoad(actor, world.roads)))
        return { ...command, targetSpeed: Math.min(command.targetSpeed, 7.2), reason: "crazy-pullout" };
      entry.pullout = null;
      entry.curbPullout = false;
      entry.next = world.tick;
    }
    const tail = followPlayerLane(world, actor, state, entry);
    if (tail) {
      entry.tracked = true;
      return tail;
    }
  }
  if (!entry?.chasePath || actor.path !== entry.chasePath) return null;
  const command = followPath(actor, entry.chasePath, actor.cursor, false, 32);
  actor.cursor = command.cursor;
  return { ...command, targetSpeed: state.parking ? Math.min(actor.maxSpeed, command.targetSpeed * 1.18) : command.targetSpeed,
    reason: "crazy-pursuit" };
}

function runnerWaypoint(world, state, person, entry) {
  const range = distance(person, state.target);
  const { road } = state;
  const across = (entry.index % 9 - 4) * Math.min(.72, road.width * .077);
  const own = roadProject(road, person), ego = roadProject(road, world.player);
  const ahead = (own.along - ego.along) * state.side;
  const interceptAlong = ahead > 4 && ahead < 62 && own.absLateral < road.width / 2 + 12
    ? own.along + state.side * ((entry.index % 5) - 1) * 1.4
    : state.along + state.side * (entry.index % 11 - 5) * 1.7;
  const intercept = roadPointAt(road, clamp(interceptAlong, road.min + 2, road.max - 2), across);
  const nearbyStatics = world.staticIndex.near(person, 43);
  if ((range < 31 || ahead > 4 && ahead < 62) && distance(person, intercept) < 27 &&
      walkSegmentClear(person, person, intercept, nearbyStatics, .22, true))
    return intercept;

  const ownRoad = roadAt(world.drivingRoads, person, false);
  const { points, byRoad } = state.graph;
  const along = roadProject(ownRoad, person).along;
  const ids = byRoad.get(ownRoad);
  let upper = ids.findIndex(id => roadProject(ownRoad, points[id]).along > along + 1.4);
  if (upper < 0) upper = ids.length;
  const nearby = ids.slice(Math.max(0, upper - 2), upper + 1);
  let next = null, best = Infinity;
  for (const id of nearby) {
    const node = points[id], alongNode = roadProject(ownRoad, node).along;
    const d = distance(person, node), score = d + state.costs[id];
    if (score >= best || !Number.isFinite(score) || d < 1.5) continue;
    const step = clamp(alongNode - along, -9, 9);
    const sameRoad = roadPointAt(ownRoad, clamp(along + step, ownRoad.min, ownRoad.max), across * .28);
    const waypoint = Math.abs(step) < 2 && d > 2 ? node : sameRoad;
    if (!walkSegmentClear(person, person, waypoint, nearbyStatics, .19, true)) continue;
    next = waypoint;
    best = score;
  }
  if (next) return next;
  // A corner or occupied verge can hide the direct approach. Continue along
  // the existing sidewalk until another street connection is in reach.
  return person.walkRoute?.find(point => distance(person, point) > 1.2) ??
    (person.target && !pointOnRoad(person.target, world.roads) ? person.target : intercept);
}

export function crazyPedestrianMotion(world, person) {
  const state = world.pursuit.crazy;
  const entry = state?.people.get(person);
  if (!entry) return null;
  if (!entry.waypoint || world.tick >= entry.next) {
    entry.waypoint = runnerWaypoint(world, state, person, entry);
    entry.next = world.tick + 18 + (entry.index & 7);
    entry.motion.until = -1;
  }
  return jogToward(world, person, entry.waypoint, entry.motion, entry.index);
}

export function endCrazyPressure(world, run) {
  const state = run.crazy;
  if (!state) return;
  for (const [a, entry] of state.cars) {
    if (state.parking) {
      a.spec = entry.normalSpec;
      a.maxSpeed = entry.normalPace;
    }
    if (!entry.tracked && a.path !== entry.chasePath) continue;
    if (Math.hypot(a.x - entry.x, a.z - entry.z) < 2) {
      a.path = entry.home;
      a.cursor = entry.homeCursor;
    } else {
      a.path = [];
      a.cursor = 0;
      resumeTicks.set(a, world.tick + 1 + entry.index % 75);
    }
  }
  if (state.parking) endCrazyParking(world, run, state.parking);
  run.crazy = null;
}

export function crazyTrafficResumeDue(actor, tick) {
  const due = resumeTicks.get(actor);
  if (due === undefined) return null;
  if (tick < due || tick % 4 !== due % 4) return false;
  resumeTicks.delete(actor);
  return true;
}

export function crazyPressureSnapshot(run) {
  const state = run?.crazy;
  if (!state) return null;
  return { cars: state.cars.size, people: state.people.size, plans: state.plans,
    ...(state.parking ? { launched: state.parking.released, parked: state.parking.slots.size } : {}) };
}
