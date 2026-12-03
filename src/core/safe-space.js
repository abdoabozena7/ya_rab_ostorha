import { VEHICLE } from "./config.js";
import { corners, overlaps } from "./geometry.js";
import { SAFE_SPACE_PROFILE } from "./vehicle-spec.js";

export { SAFE_SPACE_PROFILE };

export const SAFE_SPACE_THRESHOLDS = Object.freeze({
  pedestrianSafeM: 2.4,
  pedestrianCautionM: 1.5,
  vehicleSafeM: 2.2,
  vehicleCautionM: 1.1,
});

function pointToObbDistanceM(px, pz, box) {
  const heading = box.heading ?? 0;
  const s = Math.sin(heading);
  const c = Math.cos(heading);
  const dx = px - box.x;
  const dz = pz - box.z;
  const right = dx * c - dz * s;
  const forward = dx * s + dz * c;
  const hw = (box.width ?? VEHICLE.width) * 0.5;
  const hl = (box.length ?? VEHICLE.length) * 0.5;
  const ex = Math.max(0, Math.abs(right) - hw);
  const ez = Math.max(0, Math.abs(forward) - hl);
  return Math.hypot(ex, ez);
}

function pointToSegmentDistanceM(px, pz, ax, az, bx, bz) {
  const vx = bx - ax;
  const vz = bz - az;
  const lenSq = vx * vx + vz * vz;
  if (lenSq <= 1e-12) return Math.hypot(px - ax, pz - az);
  const t = Math.max(0, Math.min(1, ((px - ax) * vx + (pz - az) * vz) / lenSq));
  return Math.hypot(px - (ax + t * vx), pz - (az + t * vz));
}

function polygonEdgeDistanceM(polyA, polyB) {
  let best = Infinity;
  for (let i = 0; i < polyA.length; i++) {
    const p = polyA[i];
    for (let j = 0; j < polyB.length; j++) {
      const q1 = polyB[j];
      const q2 = polyB[(j + 1) % polyB.length];
      const d = pointToSegmentDistanceM(p.x, p.z, q1.x, q1.z, q2.x, q2.z);
      if (d < best) best = d;
    }
  }
  return best;
}

/** Exact 2D surface-to-surface clearance in metres (0 when touching or overlapping). */
export function surfaceGapM(a, b) {
  if (!a || !b) return Infinity;
  const aPed = a.type === "pedestrian";
  const bPed = b.type === "pedestrian";
  if (aPed && bPed) {
    return Math.max(0, Math.hypot(b.x - a.x, b.z - a.z) - (a.radius ?? 0.38) - (b.radius ?? 0.38));
  }
  if (aPed || bPed) {
    const ped = aPed ? a : b;
    const box = aPed ? b : a;
    if (overlaps(box, ped)) return 0;
    return Math.max(0, pointToObbDistanceM(ped.x, ped.z, box) - (ped.radius ?? 0.38));
  }
  if (overlaps(a, b)) return 0;
  const ca = corners(a);
  const cb = corners(b);
  return Math.min(polygonEdgeDistanceM(ca, cb), polygonEdgeDistanceM(cb, ca));
}

export function relativeBearingLabel(ego, other) {
  const heading = ego.heading ?? 0;
  const s = Math.sin(heading);
  const c = Math.cos(heading);
  const dx = other.x - ego.x;
  const dz = other.z - ego.z;
  const forward = dx * s + dz * c;
  const right = dx * c - dz * s;
  const ang = Math.atan2(right, forward);
  const absAng = Math.abs(ang);
  if (absAng <= Math.PI / 6) return "ahead";
  if (absAng <= Math.PI / 2) return ang > 0 ? "front-right" : "front-left";
  if (absAng <= (3 * Math.PI) / 4) return ang > 0 ? "right" : "left";
  return "rear";
}

export function measurePlayerClearance(world, radiusM = 48) {
  const player = world?.player;
  if (!player) {
    return {
      nearestPedestrianM: null,
      nearestPedestrianId: null,
      nearestPedestrianBearing: null,
      nearestVehicleM: null,
      nearestVehicleId: null,
      nearestVehicleBearing: null,
      minClearanceM: null,
      status: "safe",
    };
  }
  const candidates = world.actorIndex ? world.actorIndex.near(player, radiusM) : (world.actors ?? []);
  let nearestPedM = Infinity;
  let nearestPed = null;
  let nearestVehM = Infinity;
  let nearestVeh = null;

  for (let i = 0; i < candidates.length; i++) {
    const actor = candidates[i];
    if (!actor || actor === player || actor.id === player.id) continue;
    if (actor.hiddenByTimeline) continue;
    if (actor.type === "pedestrian") {
      const gap = surfaceGapM(player, actor);
      if (gap < nearestPedM) {
        nearestPedM = gap;
        nearestPed = actor;
      }
    } else if (actor.type === "vehicle") {
      const gap = surfaceGapM(player, actor);
      if (gap < nearestVehM) {
        nearestVehM = gap;
        nearestVeh = actor;
      }
    }
  }

  const pedM = Number.isFinite(nearestPedM) ? nearestPedM : null;
  const vehM = Number.isFinite(nearestVehM) ? nearestVehM : null;
  const minM =
    pedM !== null && vehM !== null ? Math.min(pedM, vehM) : pedM !== null ? pedM : vehM;

  let status = "safe";
  if (
    (pedM !== null && pedM < SAFE_SPACE_THRESHOLDS.pedestrianCautionM) ||
    (vehM !== null && vehM < SAFE_SPACE_THRESHOLDS.vehicleCautionM)
  ) {
    status = "close";
  } else if (
    (pedM !== null && pedM < SAFE_SPACE_THRESHOLDS.pedestrianSafeM) ||
    (vehM !== null && vehM < SAFE_SPACE_THRESHOLDS.vehicleSafeM)
  ) {
    status = "caution";
  }

  return {
    nearestPedestrianM: pedM !== null ? Math.round(pedM * 100) / 100 : null,
    nearestPedestrianId: nearestPed?.id ?? null,
    nearestPedestrianBearing: nearestPed ? relativeBearingLabel(player, nearestPed) : null,
    nearestVehicleM: vehM !== null ? Math.round(vehM * 100) / 100 : null,
    nearestVehicleId: nearestVeh?.id ?? null,
    nearestVehicleBearing: nearestVeh ? relativeBearingLabel(player, nearestVeh) : null,
    minClearanceM: minM !== null ? Math.round(minM * 100) / 100 : null,
    status,
  };
}
