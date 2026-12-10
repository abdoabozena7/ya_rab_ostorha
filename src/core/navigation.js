import { angleDelta, distance, isDiagonalRoad, roadIntersection, roadPointAt } from "./geometry.js";
export const LANE_OFFSET = 1.65;
const key = (p) => `${p.x.toFixed(4)},${p.z.toFixed(4)}`;
const direction = (a, b) => Math.atan2(b.x - a.x, b.z - a.z);
export function createRoadGraph(roads) {
  const nodes = new Map();
  const hasDiagonal = roads.some(isDiagonalRoad);
  const put = (p) => {
    const k = key(p);
    if (nodes.has(k)) return nodes.get(k);
    if (hasDiagonal) {
      for (const existing of nodes.values()) {
        if (distance(existing, p) <= 0.35) return existing;
      }
    }
    const node = { ...p, key: k, edges: [] };
    nodes.set(k, node);
    return node;
  };
  for (const road of roads) {
    const values = new Set([road.min, road.max]);
    for (let n = road.min; n < road.max; n += 10) values.add(n);
    for (const other of roads) {
      if (other === road) continue;
      if (!isDiagonalRoad(road) && !isDiagonalRoad(other)) {
        if (other.axis === road.axis) continue;
        if (
          other.fixed >= road.min &&
          other.fixed <= road.max &&
          road.fixed >= other.min &&
          road.fixed <= other.max
        )
          values.add(other.fixed);
      } else {
        const hit = roadIntersection(road, other, 0.5);
        if (hit) values.add(Math.max(road.min, Math.min(road.max, hit.alongA)));
      }
    }
    let previous = null;
    for (const value of [...values].sort((a, b) => a - b)) {
      const node = put(roadPointAt(road, value, 0));
      if (previous && previous !== node) {
        previous.edges.push(node.key);
        node.edges.push(previous.key);
      }
      previous = node;
    }
  }
  for (const node of nodes.values()) node.edges = [...new Set(node.edges)];
  return nodes;
}
export function junctionPressure(groups, actors) {
  const costs = new Map();
  for (const group of groups) {
    let count = 0, longest = 0;
    for (let i = 0; i < actors.length; i++) {
      const actor = actors[i];
      if (actor.type !== "vehicle" || !actor.path?.length || actor.queuedJunction !== group.key || !(actor.wait > 2)) continue;
      count++;
      longest = Math.max(longest, actor.wait);
    }
    if (!count) continue;
    const penalty = Math.min(120, count * 5 + longest * 0.8);
    for (const node of group.members)
      costs.set(node.key, Math.max(costs.get(node.key) ?? 0, penalty));
  }
  return costs;
}
const edgeGeometryCache = new WeakMap();

function edgeGeometry(from, to) {
  let targets = edgeGeometryCache.get(from);
  if (!targets) edgeGeometryCache.set(from, targets = new WeakMap());
  let edge = targets.get(to);
  if (edge && Object.is(edge.ax, from.x) && Object.is(edge.az, from.z) &&
      Object.is(edge.bx, to.x) && Object.is(edge.bz, to.z)) return edge;
  if (!edge) targets.set(to, edge = { ax: 0, az: 0, bx: 0, bz: 0, x: 0, z: 0, heading: 0, length: 0 });
  edge.ax = from.x; edge.az = from.z;
  edge.bx = to.x; edge.bz = to.z;
  edge.x = (from.x + to.x) / 2;
  edge.z = (from.z + to.z) / 2;
  edge.heading = direction(from, to);
  edge.length = distance(from, to);
  return edge;
}

export function planNavigation(
  graph,
  body,
  goal,
  actors = [],
  pressure = null,
  initialTurnLimit = 0.5,
) {
  let start, end, startDistance = Infinity, endDistance = Infinity;
  for (const node of graph.values()) {
    const from = distance(node, body), to = distance(node, goal);
    if (!(startDistance < from)) { start = node; startDistance = from; }
    if (!(endDistance < to)) { end = node; endDistance = to; }
  }
  if (!start) throw new TypeError("Cannot plan a route on an empty road graph");
  if (start === end && distance(body, goal) < 5) return [];
  const heading = Number.isFinite(body.heading) ? body.heading : 0;
  const initial = { node: start, heading, parent: null, cost: 0 };
  const open = [initial],
    best = new Map();
  let found = null;
  while (open.length) {
    open.sort(
      (a, b) =>
        a.cost + distance(a.node, end) - (b.cost + distance(b.node, end)),
    );
    const current = open.shift();
    if (current.node === end && current.parent) {
      found = current;
      break;
    }
    for (const key of current.node.edges) {
      const next = graph.get(key);
      const edge = edgeGeometry(current.node, next), h = edge.heading;
      const turn = Math.abs(angleDelta(h, current.heading));
      if (turn > Math.PI * 0.75 || (!current.parent && turn > initialTurnLimit)) continue;
      let congestion = 0;
      for (let i = 0; i < actors.length; i++) {
        const actor = actors[i];
        if (actor.id !== body.id && actor.type !== "pedestrian" && distance(actor, edge) < 8) congestion++;
      }
      const cost =
        current.cost +
        edge.length * (1 + congestion * 0.8) +
        (pressure?.get(next.key) ?? 0) +
        (turn > 0.1 ? 3 : 0);
      const state = `${key}:${Math.round(h * 100)}`;
      if (cost >= (best.get(state) ?? Infinity)) continue;
      best.set(state, cost);
      open.push({ node: next, heading: h, parent: current, cost });
    }
  }
  if (!found) return [];
  const points = [];
  for (let node = found; node; node = node.parent)
    points.push({ x: node.node.x, z: node.node.z });
  return lanePath(points.reverse());
}
function appendLanePoint(path, x, z) {
  const prev = path[path.length - 1];
  if (!prev) {
    path.push({ x, z });
    return;
  }
  const dx = x - prev.x, dz = z - prev.z;
  const length = dx === 0 && dz === 0 ? 0 : Math.hypot(-dx, -dz);
  const count = Math.max(1, Math.ceil(length / 0.65));
  for (let i = 1; i <= count; i++) path.push({ x: prev.x + (dx * i) / count, z: prev.z + (dz * i) / count });
}

export function lanePath(points, offset = LANE_OFFSET) {
  if (points.length < 2) return [];
  const turns = [points[0]];
  for (let i = 1; i < points.length - 1; i++) {
    if (
      Math.abs(
        angleDelta(
          direction(points[i], points[i + 1]),
          direction(points[i - 1], points[i]),
        ),
      ) > 0.01
    )
      turns.push(points[i]);
  }
  turns.push(points.at(-1));
  const normals = [];
  for (let i = 0; i < turns.length - 1; i++) {
    const length = distance(turns[i], turns[i + 1]);
    normals.push({
      x: (turns[i + 1].x - turns[i].x) / length,
      z: (turns[i + 1].z - turns[i].z) / length,
    });
  }
  const shifted = turns.map((p, i) => {
    const a = normals[Math.max(0, i - 1)],
      b = normals[Math.min(i, normals.length - 1)];
    if (i === 0 || i === turns.length - 1) {
      return {
        x: p.x - offset * b.z,
        z: p.z + offset * b.x,
      };
    }
    const dotAB = a.x * b.x + a.z * b.z;
    const scale = Math.abs(dotAB) < 1e-6 ? 1 : 1 / Math.max(0.2, 1 + dotAB);
    return {
      x: p.x - offset * (a.z + b.z) * scale,
      z: p.z + offset * (a.x + b.x) * scale,
    };
  });
  const path = [];
  appendLanePoint(path, shifted[0].x, shifted[0].z);
  for (let i = 1; i < shifted.length - 1; i++) {
    const p = shifted[i],
      a = normals[i - 1],
      b = normals[i];
    const bend = angleDelta(Math.atan2(b.x, b.z), Math.atan2(a.x, a.z));
    const orthogonal = Math.abs(Math.abs(bend) - Math.PI / 2) < 1e-6;
    const halfTan = orthogonal ? 1 : Math.tan(Math.abs(bend) / 2);
    const maxTangent = Math.min(
      distance(shifted[i - 1], p) * 0.45,
      distance(p, shifted[i + 1]) * 0.45,
    );
    const radius = orthogonal
      ? Math.min(4.2, maxTangent)
      : Math.min(4.2, maxTangent / Math.max(0.1, halfTan));
    const tangentDist = radius * halfTan;
    const startX = p.x - a.x * tangentDist, startZ = p.z - a.z * tangentDist;
    const endX = p.x + b.x * tangentDist, endZ = p.z + b.z * tangentDist;
    const centerX = orthogonal ? startX + b.x * radius : startX + a.z * Math.sign(bend) * radius;
    const centerZ = orthogonal ? startZ + b.z * radius : startZ - a.x * Math.sign(bend) * radius;
    appendLanePoint(path, startX, startZ);
    const first = Math.atan2(startZ - centerZ, startX - centerX);
    const last = Math.atan2(endZ - centerZ, endX - centerX);
    const arc = angleDelta(last, first), steps = Math.ceil((radius * Math.abs(arc)) / 0.5);
    for (let j = 1; j <= steps; j++)
      appendLanePoint(path, centerX + Math.cos(first + (arc * j) / steps) * radius,
        centerZ + Math.sin(first + (arc * j) / steps) * radius);
  }
  const last = shifted.at(-1);
  appendLanePoint(path, last.x, last.z);
  return path;
}
