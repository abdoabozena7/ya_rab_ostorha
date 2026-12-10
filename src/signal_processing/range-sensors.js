// Ten mounted virtual beams; the legacy filtered API retains its five fronts.
// Inputs are simulation geometry, not camera detections or hardware sensors.
import {
  getVehicleMounts,
  mountDirectionToWorld,
  mountToWorld,
  PLAYER_VEHICLE,
  playerVehicleDimensions,
} from "../core/vehicle-spec.js";
import { FLYOVER_WALL, flyoverWallHeightAt } from "../core/city-flyover.js";
import { sampleVehicleGround, terrainElevationAt, terrainGradientAt } from "../core/city-surfaces.js";

export const SENSOR_ANGLES_DEG = Object.freeze(
  getVehicleMounts().ranges.map((mount) => mount.angleDeg),
);
export const SENSOR_MAX_M = PLAYER_VEHICLE.maxRangeM;
const PARALLEL = 1e-9;
const TRAFFIC_HEIGHT_M = { sedan: 1.47, taxi: 1.57, suv: 1.84, van: 2.05, tuktuk: 1.79, truck: 3.35 };

function flatCircleHit(origin, ray, body) {
  const dx = body.x - origin.x;
  const dz = body.z - origin.z;
  const projection = dx * ray.x + dz * ray.z;
  const radius = body.radius;
  const sideSquared = dx * dx + dz * dz - projection * projection;
  if (sideSquared > radius * radius) return Infinity;
  const halfChord = Math.sqrt(Math.max(0, radius * radius - sideSquared));
  const near = projection - halfChord;
  return projection + halfChord < 0 ? Infinity : Math.max(0, near);
}

function boxSpan(origin, ray, body, limit = Infinity) {
  const angle = body.heading ?? 0;
  const c = Math.cos(angle);
  const s = Math.sin(angle);
  const dx = origin.x - body.x;
  const dz = origin.z - body.z;
  const x = dx * c - dz * s, z = dx * s + dz * c;
  const rx = ray.x * c - ray.z * s, rz = ray.x * s + ray.z * c;
  const w = body.width / 2, l = body.length / 2;
  let near = 0, far = limit;
  if (Math.abs(rx) < PARALLEL) {
    if (Math.abs(x) > w) return null;
  } else {
    const a = (-w - x) / rx, b = (w - x) / rx;
    near = Math.max(near, Math.min(a, b));
    far = Math.min(far, Math.max(a, b));
    if (near > far) return null;
  }
  if (Math.abs(rz) < PARALLEL) {
    if (Math.abs(z) > l) return null;
  } else {
    const a = (-l - z) / rz, b = (l - z) / rz;
    near = Math.max(near, Math.min(a, b));
    far = Math.min(far, Math.max(a, b));
    if (near > far) return null;
  }
  return [near, far];
}

function circleSpan(origin, ray, body, limit) {
  const dx = body.x - origin.x, dz = body.z - origin.z;
  const speedSq = ray.x * ray.x + ray.z * ray.z;
  const radiusSq = body.radius * body.radius;
  if (speedSq < PARALLEL ** 2)
    return dx * dx + dz * dz <= radiusSq ? [0, limit] : null;
  const projection = ray.x * dx + ray.z * dz;
  const cross = ray.x * dz - ray.z * dx;
  const discriminant = speedSq * radiusSq - cross * cross;
  if (discriminant < 0) return null;
  const halfChord = Math.sqrt(discriminant);
  const near = Math.max(0, (projection - halfChord) / speedSq);
  const far = Math.min(limit, (projection + halfChord) / speedSq);
  return near <= far ? [near, far] : null;
}

function clipAltitude(span, y, dy, bottom, top) {
  if (Math.abs(dy) < PARALLEL) return y >= bottom && y <= top ? span : null;
  const a = (bottom - y) / dy, b = (top - y) / dy;
  const near = Math.max(span[0], Math.min(a, b));
  const far = Math.min(span[1], Math.max(a, b));
  return near <= far ? [near, far] : null;
}

function flyoverWallHit(deck, origin, ray, [start, end], base) {
  const clearanceAt = (t) => base + flyoverWallHeightAt(deck, origin.x + ray.x * t) -
    (origin.y + ray.y * t);
  if (clearanceAt(start) >= 0) return start;

  // The wall top is a smoothstep ramp (or flat). Split at its joins and at
  // extrema of clearance so two crossings in a single footprint cannot hide.
  const checkpoints = [end];
  if (Math.abs(ray.x) >= PARALLEL) {
    const rampEnd = Math.min(1, (deck.max - deck.min) / (2 * deck.rampM));
    for (const [edge, sign] of [[deck.min, 1], [deck.max, -1]]) {
      const add = (u) => {
        const t = (edge + sign * deck.rampM * u - origin.x) / ray.x;
        if (t > start && t < end) checkpoints.push(t);
      };
      add(0);
      add(rampEnd);
      const ratio = ray.y * deck.rampM / (6 * deck.riseM * sign * ray.x);
      if (ratio > 0 && ratio <= 0.25) {
        const offset = Math.sqrt(0.25 - ratio);
        for (const u of [0.5 - offset, 0.5 + offset]) if (u < rampEnd) add(u);
      }
    }
    checkpoints.sort((a, b) => a - b);
  }
  let low = start;
  for (const checkpoint of checkpoints) {
    const clearance = clearanceAt(checkpoint);
    if (clearance < -1e-10) {
      low = checkpoint;
      continue;
    }
    let high = checkpoint;
    while (high - low > 1e-9) {
      const mid = (low + high) / 2;
      if (clearanceAt(mid) < 0) low = mid;
      else high = mid;
    }
    return high;
  }
  return Infinity;
}

function terrainRangePose(world, car) {
  let ground = car.ground;
  if (!ground && (world.terrain || world.terrainElevationAt)) {
    const { elevationM, dhdx, dhdz } = terrainGradientAt(world.terrain, car.x, car.z);
    const s = Math.sin(car.heading ?? 0), c = Math.cos(car.heading ?? 0);
    ground = {
      heightM: world.terrainElevationAt?.(car.x, car.z) ?? elevationM,
      pitchRad: -Math.atan(dhdx * s + dhdz * c),
      rollRad: Math.atan(dhdx * c - dhdz * s),
    };
  }
  const y = world.environment === "metro" && world.pursuit?.phase !== "running" &&
    !car.curbSupportId && !car.previous?.curbSupportId ? undefined : car.y;
  if (ground === car.ground && y === car.y) return car;
  return { x: car.x, y, z: car.z, heading: car.heading, vehicleModel: car.vehicleModel, ground };
}

function heightOf(body) {
  if (Number.isFinite(body.height)) return body.height;
  if (body.type === "pedestrian") return body.body?.heightM ?? 1.78;
  if (body.type === "vehicle") {
    if (body.vehicleModel) return playerVehicleDimensions(body).heightM;
    return Object.hasOwn(TRAFFIC_HEIGHT_M, body.kind) ? TRAFFIC_HEIGHT_M[body.kind] : 1.47;
  }
  return Infinity;
}

function terrainHit(world, origin, ray, body, nearest) {
  const pedestrian = body.type === "pedestrian";
  const span = pedestrian ? circleSpan(origin, ray, body, nearest) : boxSpan(origin, ray, body, nearest);
  if (!span) return Infinity;
  const bottom = PLAYER_VEHICLE.roadHeightM + (body.y ?? 0);
  const { terrain } = world, deck = terrain?.flyover;
  if (deck && body.kind === FLYOVER_WALL) {
    const aboveBase = clipAltitude(span, origin.y, ray.y, bottom, Infinity);
    return aboveBase ? flyoverWallHit(deck, origin, ray, aboveBase, bottom) : Infinity;
  }
  const height = heightOf(body);
  if (height < 0) return Infinity;
  if (!Number.isFinite(height)) return span[0];
  // An explicit support pose can put traffic on a different level at the same x/z.
  const elevation = body.ground?.heightM ?? (deck && body.type === "vehicle"
    ? sampleVehicleGround(terrain, body).heightM
    : world.terrainElevationAt?.(body.x, body.z) ?? terrainElevationAt(terrain, body.x, body.z));
  const base = bottom + elevation;
  return clipAltitude(span, origin.y, ray.y, base, base + height)?.[0] ?? Infinity;
}

function legacyHit(terrain, origin, ray, body, nearest) {
  const deck = terrain?.flyover;
  const bottom = PLAYER_VEHICLE.roadHeightM + (body.y ?? 0);
  const bounded = Number.isFinite(body.height);
  if (!deck && bounded && (origin.y < bottom || origin.y > bottom + body.height)) return Infinity;
  const hit = body.type === "pedestrian"
    ? flatCircleHit(origin, ray, body)
    : boxSpan(origin, ray, body)?.[0] ?? Infinity;
  if (deck && hit <= nearest && bounded) {
    const wall = body.kind === FLYOVER_WALL;
    const base = wall ? PLAYER_VEHICLE.roadHeightM :
      bottom + (body.ground?.heightM ?? terrainElevationAt(terrain, body.x, body.z));
    const height = wall ? flyoverWallHeightAt(deck, origin.x + ray.x * hit) : body.height;
    if (origin.y < base || origin.y > base + height) return Infinity;
  }
  return hit;
}

const rangeActors = [], rangeStatics = [], rangeObstacles = [];
const nearBodies = (index, point, radius, scratch) => typeof index.nearInto === "function"
  ? index.nearInto(point, radius, scratch)
  : index.near(point, radius);

function addRangeObstacles(bodies, car, reach, out) {
  for (const body of bodies) {
    if (body === car || (car.id !== undefined && body.id === car.id)) continue;
    const radius = body.type === "pedestrian" ? body.radius : Math.hypot(body.width, body.length) / 2;
    if (Number.isFinite(radius) && radius > 0 && Number.isFinite(body.x) && Number.isFinite(body.z) &&
        Math.hypot(body.x - car.x, body.z - car.z) <= reach + radius) out.push(body);
  }
}

export function measureVehicleSensors(world, car) {
  // World snapshots contain raw beam geometry; unmarked replays retain it verbatim.
  const cast3D = world.config == null || world.config.cityIntegrity === "city-integrity-v1";
  const pose = cast3D ? terrainRangePose(world, car) : car;
  const beamPose = cast3D ? pose : { heading: car.heading };
  const local = getVehicleMounts(car);
  const worldMount = (mount, body = car) => ({
    ...mount,
    position: mountToWorld(body, mount.position),
  });
  const cameras = local.cameras.map((mount) => ({
    ...worldMount(mount),
    headingRad: (car.heading ?? 0) + mount.angleDeg * Math.PI / 180,
  }));
  const mounts = {
    ranges: local.ranges.map((mount) => worldMount(mount, pose)),
    auxiliary: local.auxiliary.map((mount) => worldMount(mount, pose)),
    camera: cameras[0],
    cameras,
    telemetry: worldMount(local.telemetry),
  };
  const proximityMounts = [...mounts.ranges, ...mounts.auxiliary];
  const mountReach = cast3D
    ? Math.max(...proximityMounts.map(({ position }) => Math.hypot(position.x - car.x, position.z - car.z)))
    : Math.max(...[...local.ranges, ...local.auxiliary].map(({ position }) => Math.hypot(position.x, position.z)));
  const reach = SENSOR_MAX_M + mountReach;
  const indexed = world.config?.densityProfile && world.actorIndex && world.staticIndex;
  const actors = indexed ? nearBodies(world.actorIndex, car, reach + world.actorIndex.maxHalfDiag + 1, rangeActors) : world.actors ?? [];
  const statics = indexed ? nearBodies(world.staticIndex, car, reach + world.staticIndex.maxHalfDiag, rangeStatics) : world.statics ?? [];
  const obstacles = rangeObstacles;
  obstacles.length = 0;
  addRangeObstacles(actors, car, reach, obstacles);
  addRangeObstacles(statics, car, reach, obstacles);
  const rays = proximityMounts.map((mount) => {
    const origin = { ...mount.position };
    const ray = mountDirectionToWorld(beamPose, mount.angleDeg);
    let nearest = SENSOR_MAX_M;
    let hitId = null;
    for (const body of obstacles) {
      const hit = cast3D ? terrainHit(world, origin, ray, body, nearest)
        : legacyHit(world.terrain, origin, ray, body, nearest);
      if (hit <= nearest && (hitId === null || hit < nearest)) {
        nearest = hit;
        hitId = body.id ?? null;
      }
    }
    return {
      id: mount.id,
      angleDeg: mount.angleDeg,
      origin,
      end: {
        x: origin.x + ray.x * nearest,
        y: cast3D ? origin.y + ray.y * nearest : origin.y,
        z: origin.z + ray.z * nearest,
      },
      hitId,
      rangeM: nearest,
    };
  });
  obstacles.length = rangeActors.length = rangeStatics.length = 0;
  return {
    rawM: rays.slice(0, SENSOR_ANGLES_DEG.length).map(
      (ray) => Math.round(ray.rangeM * 100) / 100,
    ),
    auxiliary: rays.slice(SENSOR_ANGLES_DEG.length),
    mounts,
    rays,
  };
}

export function measureRanges(world, car) {
  return measureVehicleSensors(world, car).rawM;
}

export class RangeSignalProcessor {
  constructor() {
    this.history = [];
    this.filtered = null;
  }

  update(raw) {
    if (
      raw.length !== SENSOR_ANGLES_DEG.length ||
      raw.some((n) => !Number.isFinite(n) || n < 0 || n > SENSOR_MAX_M)
    )
      throw new Error("Invalid proximity sample");
    this.history.push([...raw]);
    if (this.history.length > 3) this.history.shift();
    const median = raw.map(
      (_, index) =>
        [...this.history.map((sample) => sample[index])].sort((a, b) => a - b)[
          Math.floor(this.history.length / 2)
        ],
    );
    this.filtered = this.filtered
      ? median.map(
          (value, index) =>
            Math.round((this.filtered[index] * 0.55 + value * 0.45) * 100) /
            100,
        )
      : median;
    return {
      source: "simulated-geometry",
      anglesDeg: SENSOR_ANGLES_DEG,
      maxRangeM: SENSOR_MAX_M,
      rawM: [...raw],
      filteredM: [...this.filtered],
    };
  }
}
