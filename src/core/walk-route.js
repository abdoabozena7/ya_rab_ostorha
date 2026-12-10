import { CIRCULAR_CONTACT_TOLERANCE_M, corners, distance, overlaps } from "./geometry.js";

function pointSegment(px, pz, ax, az, dx, dz, lengthSquared) {
  const t = Math.max(
    0,
    Math.min(1, ((px - ax) * dx + (pz - az) * dz) / lengthSquared),
  );
  return Math.hypot(px - ax - dx * t, pz - az - dz * t);
}

function exitsMargin(start, end, clearance, physical) {
  return clearance >= physical - CIRCULAR_CONTACT_TOLERANCE_M &&
    end > start + 1e-7 && clearance >= start - 1e-7;
}

const arrayIterator = Array.prototype[Symbol.iterator];
let blockerHeading = 0, blockerCos = 1, blockerSin = 0;

// Exact continuous segment clearance. Ordinary arrays avoid the iterator path;
// a custom iterator still controls candidate order and is closed on an early hit.
export function walkSegmentBlocker(person, a, b, obstacles, gap = 0.16, allowMarginExit = false) {
  const ax = a.x, az = a.z, bx = b.x, bz = b.z;
  const padding = person.radius + gap;
  if (Array.isArray(obstacles) && obstacles[Symbol.iterator] === arrayIterator)
    return scanBlockers(person, ax, az, bx, bz, obstacles, gap, padding, allowMarginExit, false);
  for (const item of obstacles) {
    const hit = scanBlockers(person, ax, az, bx, bz, item, gap, padding, allowMarginExit, true);
    if (hit) return hit;
  }
  return null;
}

function scanBlockers(person, ax, az, bx, bz, obstacles, gap, padding, allowMarginExit, single) {
  const dx = bx - ax, dz = bz - az, lengthSquared = dx * dx + dz * dz || 1;
  const minX = Math.min(ax, bx), maxX = Math.max(ax, bx);
  const minZ = Math.min(az, bz), maxZ = Math.max(az, bz);
  // An actor may have moved into the extra padding since the last walk step.
  // Escape that margin only along a segment that never approaches the solid.
  // An enclosure rejects distant bodies only; do not replace the strict
  // distance/slab tests or change which obstacle is considered first.
  for (let i = 0; i < (single ? 1 : obstacles.length); i++) {
    const item = single ? obstacles : obstacles[i];
    if (item.id === person.id) continue;
    const x = item.x, z = item.z;
    if (item.type === "pedestrian") {
      const clearance = person.radius + item.radius + gap;
      if (x < minX - clearance - 1e-7 || x > maxX + clearance + 1e-7 ||
          z < minZ - clearance - 1e-7 || z > maxZ + clearance + 1e-7) continue;
      const closest = pointSegment(x, z, ax, az, dx, dz, lengthSquared);
      if (closest < clearance && (!allowMarginExit || !exitsMargin(Math.hypot(ax - x, az - z),
        Math.hypot(bx - x, bz - z), closest, person.radius + item.radius))) return item;
      continue;
    }
    const hw = item.width / 2, hl = item.length / 2;
    const reach = Math.abs(hw) + Math.abs(hl) + Math.max(0, padding) + 1e-7;
    if (x < minX - reach || x > maxX + reach || z < minZ - reach || z > maxZ + reach)
      continue;
    const heading = item.heading ?? 0;
    if (!Object.is(heading, blockerHeading)) {
      blockerHeading = heading;
      blockerCos = Math.cos(heading);
      blockerSin = Math.sin(heading);
    }
    const c = blockerCos, s = blockerSin;
    const sx = (ax - x) * c - (az - z) * s, sz = (ax - x) * s + (az - z) * c;
    const ex = (bx - x) * c - (bz - z) * s, ez = (bx - x) * s + (bz - z) * c;
    const lx = ex - sx, lz = ez - sz;
    let low = 0, high = 1;
    if (Math.abs(lx) < 1e-10) {
      if (Math.abs(sx) > hw) low = 2;
    } else {
      const t1 = (-hw - sx) / lx, t2 = (hw - sx) / lx;
      low = Math.max(low, Math.min(t1, t2));
      high = Math.min(high, Math.max(t1, t2));
    }
    if (Math.abs(lz) < 1e-10) {
      if (Math.abs(sz) > hl) low = 2;
    } else {
      const t1 = (-hl - sz) / lz, t2 = (hl - sz) / lz;
      low = Math.max(low, Math.min(t1, t2));
      high = Math.min(high, Math.max(t1, t2));
    }
    if (low <= high) return item;
    const rectStart = Math.hypot(Math.max(0, Math.abs(sx) - hw), Math.max(0, Math.abs(sz) - hl));
    const rectEnd = Math.hypot(Math.max(0, Math.abs(ex) - hw), Math.max(0, Math.abs(ez) - hl));
    const localLengthSquared = lx * lx + lz * lz || 1;
    const clearance = Math.min(rectStart, rectEnd,
      pointSegment(-hw, -hl, sx, sz, lx, lz, localLengthSquared),
      pointSegment(-hw, hl, sx, sz, lx, lz, localLengthSquared),
      pointSegment(hw, -hl, sx, sz, lx, lz, localLengthSquared),
      pointSegment(hw, hl, sx, sz, lx, lz, localLengthSquared));
    if (clearance < padding - 1e-7 && (!allowMarginExit || !exitsMargin(rectStart, rectEnd, clearance, person.radius)))
      return item;
  }
  return null;
}

export function walkSegmentClear(person, a, b, obstacles, gap = 0.16, allowMarginExit = false) {
  return walkSegmentBlocker(person, a, b, obstacles, gap, allowMarginExit) === null;
}

const planNodes = [], cornerNodes = [], costs = [], parents = [], choices = [];
const open = new Set();
const candidateCorners = [{ x: 0, z: 0 }, { x: 0, z: 0 }, { x: 0, z: 0 }, { x: 0, z: 0 }];
const planPose = { type: undefined, radius: 0, heading: 0, length: 0, width: 0, x: 0, z: 0 };
let planTarget;
const compareChoices = (a, b) => costs[a] + distance(planNodes[a], planTarget) -
  costs[b] - distance(planNodes[b], planTarget) || a - b;

export function planWalk(person, target, obstacles, allowMarginExit = false) {
  if (walkSegmentClear(person, person, target, obstacles, 0.16, allowMarginExit)) return [target];
  const nodes = planNodes;
  nodes[0] = person;
  nodes[1] = planTarget = target;
  let count = 2;
  const pose = planPose;
  pose.type = person.type;
  pose.radius = person.radius;
  pose.heading = person.heading;
  pose.length = person.length;
  pose.width = person.width;
  for (const body of obstacles) {
    if (body.type === "pedestrian") continue;
    const points = corners(body, person.radius + 0.28, candidateCorners);
    for (let i = 0; i < points.length; i++) {
      const point = points[i];
      pose.x = point.x;
      pose.z = point.z;
      if (!blockedAt(pose, obstacles, 0.16)) {
        const node = cornerNodes[count - 2] ??= { x: 0, z: 0 };
        node.x = point.x;
        node.z = point.z;
        nodes[count++] = node;
      }
    }
  }
  for (let i = 0; i < count; i++) {
    costs[i] = Infinity;
    parents[i] = -1;
  }
  open.clear();
  open.add(0);
  costs[0] = 0;
  while (open.size) {
    let used = 0;
    for (const choice of open) choices[used++] = choice;
    choices.length = used;
    choices.sort(compareChoices);
    const current = choices[0];
    open.delete(current);
    if (current === 1) {
      const route = [];
      for (let i = 1; i > 0; i = parents[i])
        route.unshift({ x: nodes[i].x, z: nodes[i].z });
      nodes[0] = nodes[1] = planTarget = null;
      return route;
    }
    for (let next = 1; next < count; next++) {
      const cost = costs[current] + distance(nodes[current], nodes[next]);
      if (
        cost >= costs[next] ||
        !walkSegmentClear(person, nodes[current], nodes[next], obstacles, 0.16, current === 0 && allowMarginExit)
      )
        continue;
      costs[next] = cost;
      parents[next] = current;
      open.add(next);
    }
  }
  nodes[0] = nodes[1] = planTarget = null;
  return [];
}

export function canLeaveWalkMargin(world, person) {
  return Boolean(
    (world.pursuit?.response?.dispatch || world.config?.cityIntegrity === "city-integrity-v1") &&
    person.district?.routeConstrained &&
    !person.district?.caseId,
  );
}

const waypointObstacles = [];
const waypointProbe = { type: "pedestrian", radius: 0, x: 0, z: 0 };
const waypointOffsets = [1.5, -1.5, 3, -3, 5, -5];
const goalKeys = new WeakMap();

function blockedAt(pose, obstacles, margin) {
  for (let i = 0; i < obstacles.length; i++) if (overlaps(pose, obstacles[i], margin)) return true;
  return false;
}

function goalKey(target) {
  let key = goalKeys.get(target);
  if (key && Object.is(key.x, target.x) && Object.is(key.z, target.z)) return key.value;
  if (!key) goalKeys.set(target, key = {});
  key.x = target.x;
  key.z = target.z;
  return key.value = `${target.x},${target.z}`;
}

export function walkingWaypoint(world, person, nearby) {
  const obstacles = waypointObstacles;
  let count = 0;
  for (let i = 0; i < nearby.length; i++) {
    const body = nearby[i];
    if (body.type !== "pedestrian" && (body.speed ?? 0) < 0.8) obstacles[count++] = body;
  }
  obstacles.length = count;
  // Choose another curb point without copying a pose or a rejected target on each probe.
  const target = person.target;
  let pose;
  if (person.type === "pedestrian" && target && !Object.hasOwn(target, "type")) {
    pose = waypointProbe;
    pose.radius = Object.hasOwn(target, "radius") ? target.radius : person.radius;
    pose.x = Object.hasOwn(target, "x") ? target.x : person.x;
    pose.z = Object.hasOwn(target, "z") ? target.z : person.z;
  } else {
    pose = { ...person, ...target };
  }
  if (blockedAt(pose, obstacles, 0.2)) {
    for (const offset of waypointOffsets) {
      let x = target.x, z = target.z;
      if (person.road?.axis === "diag") {
        x += person.road.ux * offset;
        z += person.road.uz * offset;
      } else if (person.road?.axis === "z") {
        z += offset;
      } else {
        x += offset;
      }
      pose.x = x;
      pose.z = z;
      if (!blockedAt(pose, obstacles, 0.3)) {
        person.target = { ...target, x, z };
        person.walkRoute = null;
        break;
      }
    }
  }
  const goal = goalKey(person.target);
  if (
    person.walkGoal !== goal ||
    !person.walkRoute ||
    world.tick >= (person.walkPlanTick ?? 0) + 90
  ) {
    const previous = person.walkRoute?.[0];
    // Keep a viable detour until its corner is reached. Replanning each frame
    // can alternate two equally short routes and trap a person beside a car.
    if (
      person.walkGoal !== goal ||
      !previous ||
      !walkSegmentClear(person, person, previous, obstacles, 0.12)
    )
      person.walkRoute = planWalk(person, person.target, obstacles);
    person.walkGoal = goal;
    person.walkPlanTick = world.tick;
  }
  while (
    person.walkRoute.length > 1 &&
    distance(person, person.walkRoute[0]) < 0.25
  )
    person.walkRoute.shift();
  return person.walkRoute[0] ?? person.target;
}
