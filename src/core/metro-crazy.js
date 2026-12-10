import { STEP, VEHICLE, clamp } from "./config.js";
import { createCrazyParking, endCrazyParking, launchCrazyParking } from "./crazy-fleet-parking.js";
import { planDistrictRoute } from "./district-navigation.js";
import { angleDelta, bodyOnRoad, distance, overlaps, pointOnRoad, roadFrame, roadIntersection, roadPointAt, roadPoseAt, roadProject }
  from "./geometry.js";
import { isPoseSupportedWithCurbs } from "./pako-curb.js";
import { jogToward } from "./pedestrian.js";
import { followPath, integrateVehicle, markImmutablePath, vehicleProbe } from "./vehicle.js";
import { walkSegmentClear } from "./walk-route.js";

export const METRO_CRAZY_MODE = "metro-crazy-v1";
export const METRO_CRAZY_FLEET = "metro-crazy-v2";
export const METRO_CRAZY_ASSAULT = "metro-crazy-v3";

export function isCrazyMode(value) {
  const mode = typeof value === "string"
    ? value
    : value?.crazy?.mode ?? value?.gta?.config?.crazyMode ?? value?.crazyMode ?? null;
  return mode === METRO_CRAZY_MODE || mode === METRO_CRAZY_FLEET || mode === METRO_CRAZY_ASSAULT;
}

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
  const assault = state.mode === METRO_CRAZY_ASSAULT;
  state.road = roadAt(world.drivingRoads, player, true);
  const { road } = state, frame = roadFrame(road), position = roadProject(road, player);
  const forward = Math.cos(angleDelta(player.heading, frame.heading)) * (player.speed < -.8 ? -1 : 1);
  state.side = forward < 0 ? -1 : 1;
  const leadM = assault
    ? (Math.abs(player.speed) < .6 ? 0 : Math.min(Math.abs(player.speed), 18) * .45)
    : 13 + Math.min(Math.abs(player.speed), 12) * 1.15;
  state.along = clamp(position.along + state.side * leadM, road.min + 3, road.max - 3);
  state.target = roadPointAt(road, state.along);
  state.costs = walkingCosts(state.graph, road, state.target);
  if (state.parking && ((assault && state.tailRoads.length === 0) || player.speed >= .6) &&
      position.absLateral <= road.width / 2 + .6) {
    const previous = state.tailRoads.at(-1);
    if (!previous || previous.road !== road || Math.abs(previous.along - position.along) >= 5) {
      state.tailRoads.push({ road, side: state.side, along: position.along,
        offset: position.leftOffset, x: player.x, z: player.z, tick: world.tick });
      while (state.tailRoads.length > 12) state.tailRoads.shift();
    }
  }
}

export function beginCrazyPressure(world, run) {
  const mode = run.gta?.config.crazyMode;
  if (!mode) return;
  const state = {
    mode,
    cars: new Map(), people: new Map(), targetTick: -1,
    graph: walkGraph(world.drivingRoads), actorCount: -1, plans: 0, lastPlanTick: -1,
  };
  if (mode === METRO_CRAZY_FLEET || mode === METRO_CRAZY_ASSAULT) {
    state.parking = createCrazyParking(world);
    state.tailRoads = [];
  }
  run.crazy = state;
  registerActors(world, run, state);
}

function registerActors(world, run, state) {
  if (state.actorCount === world.actors.length) return;
  const assault = state.mode === METRO_CRAZY_ASSAULT;
  const count = world.actors.length;
  for (let i = 0; i < count; i++) {
    const a = world.actors[i];
    if (a === world.player || run.patrols.has(a)) continue;
    if (a.type === "vehicle" && !state.cars.has(a)) {
      const slot = state.parking?.slots.get(a.id);
      const mergedPath = slot?.actor === a ? a.path : null;
      const entry = { home: a.path, homeCursor: a.cursor, x: a.x, z: a.z, next: world.tick,
        index: i, chasePath: mergedPath, target: null, tries: 0, reverseUntilTick: -1 };
      if (state.parking) {
        entry.pullout = mergedPath;
        entry.pulloutStartTick = mergedPath ? world.tick : -1;
        entry.curbPullout = Boolean(mergedPath && (!slot.site.roadId || slot.usedCurb));
        entry.failed = 0;
        entry.normalSpec = a.spec;
        entry.normalPace = a.maxSpeed;
        const compact = a.kind === "tuktuk", heavy = ["van", "pickup", "truck"].includes(a.kind);
        if (assault) {
          a.maxSpeed = compact ? 24 : heavy ? 27 : 32.5;
          a.spec = {
            ...a.spec,
            acceleration: compact ? 6.2 : heavy ? 5.8 : 8.4,
            braking: compact ? 9.5 : 11.2,
            steerRate: compact ? 2.6 : heavy ? 1.9 : 2.55,
          };
          if (mergedPath) entry.next = world.tick + 16;
        } else {
          a.maxSpeed = compact ? 20 : heavy ? 23.5 : 27.5;
          a.spec = { ...a.spec, acceleration: compact ? 4.1 : heavy ? 3.9 : 5.3,
            braking: compact ? 7 : 8.2, steerRate: compact ? 2 : 1.65 };
          if (mergedPath) entry.next = world.tick + 72;
        }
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
  const assault = state.mode === METRO_CRAZY_ASSAULT;
  if (state.parking) launchCrazyParking(world, run, state.parking);
  registerActors(world, run, state);
  if (tick >= state.targetTick) {
    updateTarget(world, state);
    state.targetTick = tick + (assault ? 6 : 26);
  }
  if (assault) {
    if (state.lastPlanTick === tick) return;
    let next = null, best = Infinity;
    for (const [a, entry] of state.cars) {
      if (entry.next > tick) continue;
      if (entry.pullout && tick < entry.pulloutStartTick + 16) continue;
      const distSq = (a.x - world.player.x) ** 2 + (a.z - world.player.z) ** 2;
      const hasValidRoute = Boolean(
        entry.chasePath &&
          a.path === entry.chasePath &&
          a.cursor + 12 < entry.chasePath.length &&
          entry.target &&
          distance(entry.target, state.target) < 8,
      );
      const within110 = distSq <= 110 * 110;
      const tier = within110
        ? (!entry.chasePath ? 0 : !hasValidRoute ? 20000 : 90000)
        : (!entry.chasePath ? 220000 : 320000);
      const score = tier + distSq + (entry.tries & 3) * 12;
      if (score < best) { next = a; best = score; }
    }
    if (!next) return;
    const entry = state.cars.get(next);
    if (entry.chasePath && next.path === entry.chasePath &&
        next.cursor + 12 < entry.chasePath.length &&
        entry.target && distance(entry.target, state.target) < 6.5) {
      entry.next = tick + 16;
      return;
    }
    const { road } = state;
    const playerProj = roadProject(road, world.player);
    const lane = road.flow || ((entry.tries + entry.index) % 3 === 1 ? -state.side : state.side);
    const offset = ((entry.index % 3) - 1) * 2.2;
    const leadAlong = clamp((world.player.speed ?? 0) * 0.85, -4, 22);
    const along = clamp(playerProj.along + state.side * (leadAlong + offset), road.min + 3.5, road.max - 3.5);
    const goal = { ...roadPoseAt(road, along, lane), roadId: road.id };
    const path = planDistrictRoute(world.district, next, goal);
    state.lastPlanTick = tick;
    state.plans++;
    entry.next = tick + (path.length > 2 ? 24 : 12);
    entry.tries++;
    entry.failed = path.length > 2 ? 0 : entry.failed + 1;
    if (path.length <= 2) return;
    for (const point of path) Object.freeze(point);
    Object.freeze(path);
    markImmutablePath(path);
    entry.chasePath = next.path = path;
    entry.target = state.target;
    next.cursor = 0;
    return;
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

const ASSAULT_STEER_OFFSETS = Object.freeze([0, -0.18, 0.18, -0.34, 0.34]);

function isAssaultPoseSupported(world, pose) {
  if (bodyOnRoad(pose, world.roads, 0.18)) return true;
  const curb = world.pursuit?.gta?.curb;
  return Boolean(curb && isPoseSupportedWithCurbs(curb, world.roads, pose));
}

export function assaultDirectIntercept(world, actor, state = world.pursuit?.crazy, entry = null) {
  if (state?.mode !== METRO_CRAZY_ASSAULT) return null;
  const player = world.player;
  if (!player || actor === player) return null;
  const dx0 = player.x - actor.x, dz0 = player.z - actor.z;
  const rangeSq = dx0 * dx0 + dz0 * dz0;
  if (rangeSq > 90 * 90) return null;
  const range = Math.sqrt(rangeSq);
  const maxSteer = actor.spec?.maxSteer ?? VEHICLE.maxSteer;

  if (entry) {
    if (world.tick < entry.reverseUntilTick) {
      const revSteer = entry.reverseSteer ?? 0;
      const probe = vehicleProbe(actor, -4.5);
      integrateVehicle(probe, { steer: revSteer, targetSpeed: -5.2 }, 0.16, probe);
      const nearBackActors = world.actorIndex.near(actor, 6.5);
      const nearBackStatics = world.staticIndex.near(actor, (world.staticIndex.maxHalfDiag || 24) + 6);
      const safeBack = isAssaultPoseSupported(world, probe) &&
        !nearBackActors.some(a => a !== actor && overlaps(probe, a, a.type === "pedestrian" ? 1.1 : 0.18)) &&
        !nearBackStatics.some(s => overlaps(probe, s, 0.18));
      if (safeBack) {
        return { steer: revSteer, targetSpeed: -5.2, reason: "crazy-assault-regroup" };
      }
      entry.reverseUntilTick = -1;
    } else if ((actor.wait ?? 0) >= 0.36 && Math.abs(actor.speed ?? 0) < 0.45 && range < 9.5) {
      entry.reverseUntilTick = world.tick + 14;
      entry.reverseSteer = clamp(((entry.index % 2 ? 1 : -1) * 0.28), -maxSteer, maxSteer);
      return { steer: entry.reverseSteer, targetSpeed: -5.2, reason: "crazy-assault-regroup" };
    }
  }

  const pSpeed = player.speed ?? 0;
  const pVx = Number.isFinite(player.vx) ? player.vx : Math.sin(player.heading ?? 0) * pSpeed;
  const pVz = Number.isFinite(player.vz) ? player.vz : Math.cos(player.heading ?? 0) * pSpeed;
  let leadS = 0;
  if (Math.abs(pSpeed) >= 0.8) {
    const closingSpeed = Math.max(12, (actor.speed ?? 14) + Math.abs(pSpeed) * 0.55);
    leadS = clamp((range / closingSpeed) * 0.68, 0.25, 1.35);
  }
  const aim = {
    x: player.x + pVx * leadS,
    z: player.z + pVz * leadS,
  };

  const aimHeading = Math.atan2(aim.x - actor.x, aim.z - actor.z);
  const yawErr = angleDelta(aimHeading, actor.heading ?? 0);
  if (Math.abs(yawErr) > (range < 14 ? 1.62 : 1.32)) return null;

  // Never shove the player directly into a pedestrian standing on the far side of impact.
  if (range < 24) {
    const invR = range > 1e-4 ? 1 / range : 0;
    const pushX = dx0 * invR, pushZ = dz0 * invR;
    const pedsNearPlayer = world.actorIndex.near(player, 7.2);
    for (let i = 0; i < pedsNearPlayer.length; i++) {
      const ped = pedsNearPlayer[i];
      if (ped.type !== "pedestrian") continue;
      const pdx = ped.x - player.x, pdz = ped.z - player.z;
      const alongPush = pdx * pushX + pdz * pushZ;
      const latPush = Math.abs(pdx * pushZ - pdz * pushX);
      if (alongPush > -0.8 && alongPush < 6.2 && latPush < (player.width ?? VEHICLE.width) * 0.5 + 1.35) {
        return { steer: clamp(yawErr, -maxSteer, maxSteer), targetSpeed: 0, reason: "pedestrian-yield", blockedBy: ped.id };
      }
    }
  }

  const horizon = Math.min(range, 34);
  const dt = 0.14;
  const steps = Math.max(3, Math.min(10, Math.ceil(horizon / Math.max(3.2, Math.max(actor.speed ?? 0, 14) * dt))));
  const nearStatics = world.staticIndex.near(actor, horizon + (world.staticIndex.maxHalfDiag || 24) + 5);
  const nearActors = world.actorIndex.near(actor, horizon + 8);
  const wheelbase = actor.spec?.wheelbase ?? VEHICLE.wheelbase;

  for (let oIdx = 0; oIdx < ASSAULT_STEER_OFFSETS.length; oIdx++) {
    const offset = ASSAULT_STEER_OFFSETS[oIdx];
    const probe = vehicleProbe(actor, Math.max(actor.speed ?? 0, 11));
    probe.maxSpeed = actor.maxSpeed;
    let clear = true;
    let firstSteer = 0;

    for (let s = 1; s <= steps; s++) {
      const curAimH = Math.atan2(aim.x - probe.x, aim.z - probe.z);
      const curDist = Math.hypot(aim.x - probe.x, aim.z - probe.z);
      const curErr = angleDelta(curAimH, probe.heading);
      const baseSteer = curDist < 7.5
        ? clamp(curErr * 1.2, -maxSteer, maxSteer)
        : clamp(Math.atan2(2 * wheelbase * Math.sin(curErr), Math.max(2.2, Math.min(curDist, 11))), -maxSteer, maxSteer);
      const cmdSteer = clamp(baseSteer + (s <= 4 ? offset : 0), -maxSteer, maxSteer);
      if (s === 1) firstSteer = cmdSteer;

      integrateVehicle(probe, { steer: cmdSteer, targetSpeed: actor.maxSpeed }, dt, probe);
      if (!isAssaultPoseSupported(world, probe)) {
        clear = false;
        break;
      }
      for (let k = 0; k < nearStatics.length; k++) {
        if (overlaps(probe, nearStatics[k], 0.14)) {
          clear = false;
          break;
        }
      }
      if (!clear) break;

      const t = s * dt;
      for (let k = 0; k < nearActors.length; k++) {
        const other = nearActors[k];
        if (!other || other === actor || other === player) continue;
        if (other.type === "pedestrian") {
          const pedNext = {
            type: "pedestrian",
            radius: other.radius ?? 0.34,
            x: other.x + Math.sin(other.heading ?? 0) * (other.speed ?? 0) * t,
            z: other.z + Math.cos(other.heading ?? 0) * (other.speed ?? 0) * t,
          };
          if (overlaps(probe, other, 1.05) || overlaps(probe, pedNext, 1.05)) {
            clear = false;
            break;
          }
        } else if (curDist > 5.5 && s <= 5 && overlaps(probe, other, 0.10)) {
          clear = false;
          break;
        }
      }
      if (!clear) break;
      if (overlaps(probe, player, 0.05)) break;
    }

    if (clear) {
      const curvature = Math.abs(Math.tan(firstSteer)) / wheelbase;
      const turnCap = range > 11 && Math.abs(yawErr) > 0.55
        ? Math.max(14, Math.sqrt(10.5 / Math.max(0.01, curvature)))
        : actor.maxSpeed;
      return {
        steer: firstSteer,
        targetSpeed: Math.min(actor.maxSpeed, turnCap),
        reason: "crazy-assault-ram",
      };
    }
  }
  return null;
}

export function crazyVehicleCommand(world, actor) {
  const state = world.pursuit.crazy;
  const entry = state?.cars.get(actor);
  const assault = state?.mode === METRO_CRAZY_ASSAULT;
  if (state?.parking && entry) {
    if (entry.pullout) {
      const path = entry.pullout, command = followPath(actor, path, actor.cursor, false, 32);
      actor.cursor = command.cursor;
      const minRem = assault ? 3.0 : 2.2;
      const minEndDist = assault ? 2.8 : 2.1;
      const pulloutCap = assault ? 14.5 : 7.2;
      const timedOut = assault && world.tick >= (entry.pulloutStartTick ?? 0) + 38 && isAssaultPoseSupported(world, actor);
      if (!timedOut &&
          ((command.remaining > minRem && distance(actor, path.at(-1)) > minEndDist) ||
            (entry.curbPullout && !(assault ? isAssaultPoseSupported(world, actor) : bodyOnRoad(actor, world.roads))))) {
        const wheelbase = actor.spec?.wheelbase ?? VEHICLE.wheelbase;
        const curvature = Math.abs(Math.tan(command.steer)) / wheelbase;
        const pulloutSpeed = assault
          ? Math.min(pulloutCap, actor.maxSpeed, Math.sqrt(9.0 / Math.max(0.01, curvature)))
          : Math.min(command.targetSpeed, pulloutCap);
        return { ...command, targetSpeed: pulloutSpeed, reason: "crazy-pullout" };
      }
      entry.pullout = null;
      entry.curbPullout = false;
      entry.next = world.tick;
    }
    if (assault) {
      const ramCmd = assaultDirectIntercept(world, actor, state, entry);
      if (ramCmd) {
        entry.tracked = true;
        return ramCmd;
      }
    } else {
      const tail = followPlayerLane(world, actor, state, entry);
      if (tail) {
        entry.tracked = true;
        return tail;
      }
    }
  } else if (assault && entry) {
    const ramCmd = assaultDirectIntercept(world, actor, state, entry);
    if (ramCmd) {
      entry.tracked = true;
      return ramCmd;
    }
  }
  if (!entry?.chasePath || actor.path !== entry.chasePath) return null;
  const command = followPath(actor, entry.chasePath, actor.cursor, false, 32);
  actor.cursor = command.cursor;
  if (assault) {
    const wheelbase = actor.spec?.wheelbase ?? VEHICLE.wheelbase;
    const curvature = Math.abs(Math.tan(command.steer)) / wheelbase;
    const curveSpeed = Math.sqrt(9.2 / Math.max(0.006, curvature));
    return {
      ...command,
      targetSpeed: Math.min(actor.maxSpeed, Math.max(command.targetSpeed * 1.45, Math.min(actor.maxSpeed, curveSpeed))),
      reason: "crazy-pursuit",
    };
  }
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

function assaultRunnerWaypoint(world, state, person, entry) {
  const nearbyStatics = world.staticIndex.near(person, 36);
  const ownRoad = roadAt(world.drivingRoads, person, false);
  if (!ownRoad) return person;
  const ownProj = roadProject(ownRoad, person);
  const sideSign = ownProj.leftOffset >= 0 ? 1 : -1;
  const curbBand = ownRoad.width / 2 + 1.45 + (entry.index % 3) * 0.42;
  const onDrivingAsphalt = pointOnRoad(person, world.drivingRoads, 0.12);

  if (onDrivingAsphalt) {
    for (const sgn of [sideSign, -sideSign]) {
      for (const dAlong of [0, 2.5, -2.5, 5, -5]) {
        const exitPt = roadPointAt(
          ownRoad,
          clamp(ownProj.along + dAlong, ownRoad.min + 1.5, ownRoad.max - 1.5),
          sgn * curbBand,
        );
        if (pointOnRoad(exitPt, world.drivingRoads, 0.08)) continue;
        if (distance(exitPt, world.player) < 4.8) continue;
        if (walkSegmentClear(person, person, exitPt, nearbyStatics, .18, true)) return exitPt;
      }
    }
  }

  const targetProj = roadProject(ownRoad, state.target ?? world.player);
  const desiredAlong = clamp(
    targetProj.along + ((entry.index % 7) - 3) * 2.4,
    ownRoad.min + 2.5,
    ownRoad.max - 2.5,
  );
  const step = clamp(desiredAlong - ownProj.along, -9, 9);
  for (const frac of [1, 0.55, 0.25]) {
    const cand = roadPointAt(
      ownRoad,
      clamp(ownProj.along + step * frac, ownRoad.min + 2, ownRoad.max - 2),
      sideSign * curbBand,
    );
    const mid = { x: (person.x + cand.x) * 0.5, z: (person.z + cand.z) * 0.5 };
    if (pointOnRoad(cand, world.drivingRoads, 0.08) || pointOnRoad(mid, world.drivingRoads, 0.08)) continue;
    if (distance(cand, world.player) < 5.0) continue;
    if (walkSegmentClear(person, person, cand, nearbyStatics, .19, true)) return cand;
  }

  const fallback = person.walkRoute?.find(
    point => distance(person, point) > 1.2 && !pointOnRoad(point, world.drivingRoads, 0.08),
  );
  if (fallback && distance(fallback, world.player) >= 4.8) return fallback;
  if (person.target && !pointOnRoad(person.target, world.roads) && distance(person.target, world.player) >= 4.8) {
    return person.target;
  }
  return { x: person.x, z: person.z };
}

export function crazyPedestrianMotion(world, person) {
  const state = world.pursuit.crazy;
  const entry = state?.people.get(person);
  if (!entry) return null;
  const assault = state.mode === METRO_CRAZY_ASSAULT;
  if (!entry.waypoint || world.tick >= entry.next) {
    entry.waypoint = assault
      ? assaultRunnerWaypoint(world, state, person, entry)
      : runnerWaypoint(world, state, person, entry);
    entry.next = world.tick + (assault ? 12 : 18) + (entry.index & 7);
    entry.motion.until = -1;
  }
  const proposed = jogToward(world, person, entry.waypoint, entry.motion, entry.index);
  if (assault && proposed) {
    const wasSafeOffRoad = !pointOnRoad(person, world.drivingRoads, 0.06);
    const stepsOntoRoad = wasSafeOffRoad && pointOnRoad(proposed, world.drivingRoads, 0.06);
    const crowdsPlayer = distance(proposed, world.player) < 4.6 &&
      distance(proposed, world.player) < distance(person, world.player) - 0.002;
    if (stepsOntoRoad || crowdsPlayer) {
      const maxTurn = Math.min((person.body?.maxTurnRateRadS ?? 4.2) * STEP, 0.12);
      const lookHeading = Math.atan2(world.player.x - person.x, world.player.z - person.z);
      const nextHeading = person.heading + clamp(angleDelta(lookHeading, person.heading), -maxTurn, maxTurn);
      return {
        ...proposed,
        x: person.x,
        z: person.z,
        heading: nextHeading,
        speed: 0,
        turnRateRadS: angleDelta(nextHeading, person.heading) / STEP,
        reason: "looking",
      };
    }
  }
  return proposed;
}

export function endCrazyPressure(world, run) {
  const state = run.crazy;
  if (!state) return;
  for (const [a, entry] of state.cars) {
    if (state.parking) {
      a.spec = entry.normalSpec;
      a.maxSpeed = entry.normalPace;
    }
    if (state.mode === METRO_CRAZY_ASSAULT && a.curbSupportId && bodyOnRoad(a, world.roads)) {
      a.curbSupportId = null;
      a.y = a.supportHeightM = 0;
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

export { endCrazyPressure as stopCrazyPressure };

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
    ...(state.mode === METRO_CRAZY_ASSAULT ? { mode: state.mode } : {}),
    ...(state.parking ? { launched: state.parking.released, parked: state.parking.slots.size } : {}) };
}
