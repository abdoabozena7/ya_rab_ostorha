import { clamp } from "../core/config.js";
import { angleDelta, bodyOnRoad } from "../core/geometry.js";
import { laneFrame } from "../core/lane-geometry.js";
import { KING_LONG_MICROBUS_ID, playerVehicleDimensions } from "../core/vehicle-spec.js";
import {
  PURSUIT_LONG_RANGE_M,
  PURSUIT_SCAN_RANGE_M,
  PURSUIT_SCAN_RAYS,
  PursuitScanner,
} from "../signal_processing/pursuit-scanner.js";

const TWO_PI = Math.PI * 2;
const RAY_STEP_RAD = TWO_PI / PURSUIT_SCAN_RAYS;

/**
 * Coordinate note (matches integrateVehicle & PursuitScanner):
 * - Ego forward is (sin(heading), cos(heading)).
 * - Positive steering (`steer > 0`, A / Left key) yaws toward positive `rightM` / positive `lat`
 *   (screen-left on the chase camera).
 * - Negative steering (`steer < 0`, D / Right key) yaws toward negative `rightM` / negative `lat`
 *   (screen-right on the chase camera).
 */
export const DECISION_CORRIDOR_DEFS = Object.freeze([
  Object.freeze({ id: "HARD_LEFT", group: "forward", centerDeg: 42, halfSpanDeg: 13, steerHint: 0.68 }),
  Object.freeze({ id: "MID_LEFT", group: "forward", centerDeg: 25, halfSpanDeg: 10, steerHint: 0.42 }),
  Object.freeze({ id: "SLIGHT_LEFT", group: "forward", centerDeg: 11, halfSpanDeg: 8, steerHint: 0.2 }),
  Object.freeze({ id: "CENTER", group: "forward", centerDeg: 0, halfSpanDeg: 7.5, steerHint: 0 }),
  Object.freeze({ id: "SLIGHT_RIGHT", group: "forward", centerDeg: -11, halfSpanDeg: 8, steerHint: -0.2 }),
  Object.freeze({ id: "MID_RIGHT", group: "forward", centerDeg: -25, halfSpanDeg: 10, steerHint: -0.42 }),
  Object.freeze({ id: "HARD_RIGHT", group: "forward", centerDeg: -42, halfSpanDeg: 13, steerHint: -0.68 }),
  Object.freeze({ id: "REAR_LEFT", group: "rear", centerDeg: 148, halfSpanDeg: 20, steerHint: 0.55 }),
  Object.freeze({ id: "REAR_CENTER", group: "rear", centerDeg: 180, halfSpanDeg: 18, steerHint: 0 }),
  Object.freeze({ id: "REAR_RIGHT", group: "rear", centerDeg: -148, halfSpanDeg: 20, steerHint: -0.55 }),
]);

export const SITUATION_ARCHETYPES = Object.freeze([
  "CLEAR_CRUISE",
  "PEDESTRIAN_CROSSING",
  "HIGHWAY_WEAVE_DILEMMA",
  "CUT_IN_HAZARD",
  "LANE_OBSTRUCTION",
  "GAP_THREAD_REQUIRED",
  "SEALED_BARRICADE_REVERSE",
  "PINCER_ESCAPE",
  "CURB_RECOVERY",
]);

export const DECISION_FEATURE_NAMES = Object.freeze([
  "ego_speed_norm",
  "ego_reverse_norm",
  "ego_steer",
  "ego_nitro_charge",
  "ego_is_microbus",
  "road_on_surface",
  "road_width_norm",
  "road_lat_offset_norm",
  "road_left_curb_margin_norm",
  "road_right_curb_margin_norm",
  "road_heading_error_norm",
  "route_delta_sin",
  "route_delta_cos",
  "corridor_hard_left_free",
  "corridor_mid_left_free",
  "corridor_slight_left_free",
  "corridor_center_free",
  "corridor_slight_right_free",
  "corridor_mid_right_free",
  "corridor_hard_right_free",
  "long_range_center_free",
  "rear_left_free",
  "rear_center_free",
  "rear_right_free",
  "pedestrian_urgency",
  "pedestrian_side_bias",
  "cut_in_urgency",
  "cut_in_side_bias",
  "rear_closing_urgency",
  "police_pressure",
  "police_side_bias",
  "forward_sealed_flag",
  "driver_requested_steer",
  "driver_weave_conflict",
  "highway_rear_brake_risk",
  "best_escape_rear_clear",
]);

const defaultWorldScanners = new WeakMap();

function degToRad(deg) {
  return (deg * Math.PI) / 180;
}

function wrapSignedRad(rad) {
  return Math.atan2(Math.sin(rad), Math.cos(rad));
}

function rayBearingRad(index) {
  return wrapSignedRad(index * RAY_STEP_RAD);
}

function blockerSeverity(kind) {
  switch (kind) {
    case "pedestrian":
      return 4;
    case "police":
      return 3;
    case "static":
      return 2;
    case "civilian":
      return 1;
    default:
      return 0;
  }
}

function evaluateCorridors(scan, halfW, halfL, roadInfo) {
  const rays = Array.isArray(scan?.rays) ? scan.rays : [];
  const tracks = Array.isArray(scan?.tracks) ? scan.tracks : [];
  const corridors = [];

  for (let cIdx = 0; cIdx < DECISION_CORRIDOR_DEFS.length; cIdx++) {
    const def = DECISION_CORRIDOR_DEFS[cIdx];
    const centerRad = degToRad(def.centerDeg);
    const halfSpanRad = degToRad(def.halfSpanDeg);
    let freeM = PURSUIT_SCAN_RANGE_M;
    let blockerKind = "none";
    let closingTtcS = 6.0;

    for (let i = 0; i < rays.length; i++) {
      const bearing = rayBearingRad(i);
      const diff = Math.abs(angleDelta(bearing, centerRad));
      if (diff > halfSpanRad + 1e-6) continue;
      const hit = rays[i];
      if (!hit) continue;
      const rangeM = Number.isFinite(hit.rangeM) ? hit.rangeM : PURSUIT_SCAN_RANGE_M;
      const netM = Math.max(0, rangeM - halfL * 0.85);
      if (
        netM < freeM - 0.15 ||
        (Math.abs(netM - freeM) <= 0.15 && blockerSeverity(hit.kind) > blockerSeverity(blockerKind))
      ) {
        freeM = netM;
        blockerKind = hit.kind ?? "none";
      }
    }

    for (let tIdx = 0; tIdx < tracks.length; tIdx++) {
      const tr = tracks[tIdx];
      if (!tr || (tr.ageS ?? 0) > 0.25) continue;
      const bearing = Math.atan2(tr.rightM ?? 0, tr.forwardM ?? 0);
      if (Math.abs(angleDelta(bearing, centerRad)) > halfSpanRad + 0.08) continue;
      const distM = Math.max(0, (tr.rangeM ?? Math.hypot(tr.rightM ?? 0, tr.forwardM ?? 0)) - halfL * 0.85);
      if (distM < freeM) {
        freeM = distM;
        blockerKind = tr.kind ?? blockerKind;
      }
      if (Number.isFinite(tr.ttcS) && tr.ttcS < closingTtcS) {
        closingTtcS = Math.max(0.05, tr.ttcS);
      }
    }

    // Bound angled forward corridors by legal curb margin when road geometry is known
    if (def.group === "forward" && roadInfo.onRoad && Math.abs(def.centerDeg) >= 9) {
      const sinAbs = Math.max(0.16, Math.abs(Math.sin(centerRad)));
      const sideMarginM = def.centerDeg > 0 ? roadInfo.steerLeftMarginM : roadInfo.steerRightMarginM;
      const curbReachM = Math.max(0, (sideMarginM + 0.35) / sinAbs);
      if (curbReachM < freeM) {
        freeM = curbReachM;
        if (curbReachM < 5.5) blockerKind = "curb";
      }
    }

    const minPassDistM = def.group === "forward" ? Math.max(6.2, halfW * 3.1) : 4.2;
    const passable =
      freeM >= minPassDistM &&
      !(blockerKind === "pedestrian" && freeM < 11.5) &&
      closingTtcS >= 1.05;

    corridors.push({
      id: def.id,
      group: def.group,
      centerDeg: def.centerDeg,
      steerHint: def.steerHint,
      freeDistanceM: Number(freeM.toFixed(2)),
      closingTtcS: Number(closingTtcS.toFixed(2)),
      blockerKind,
      passable,
    });
  }

  return corridors;
}

/**
 * Pure legal-sensor environment recognizer.
 * Consumes ONLY ego kinematics, 10 Hz first-return scan + velocity-fitted tracks,
 * static road geometry, and optional paired camera evidence.
 * Never reads unobserved world.actors or scenario labels.
 */
export function recognizeDrivingEnvironment({
  player,
  scan = null,
  roads = null,
  worldForLaneOnly = null,
  routeTarget = null,
  pursuitActive = false,
  nitroCharge = 0,
  visualDecision = null,
  driverIntent = null,
} = {}) {
  const dims = playerVehicleDimensions(player ?? {});
  const widthM = dims.widthM ?? dims.width ?? player?.width ?? 1.85;
  const lengthM = dims.lengthM ?? dims.length ?? player?.length ?? 4.2;
  const halfW = widthM * 0.5;
  const halfL = lengthM * 0.5;
  const speedMps = Number.isFinite(player?.speed) ? player.speed : 0;
  const maxSpeedMps = Math.max(8, Number.isFinite(player?.maxSpeed) ? player?.maxSpeed : 22);
  const maxSteerRad = Math.max(0.25, Number.isFinite(player?.spec?.maxSteer) ? player.spec.maxSteer : 0.56);
  const rawSteer = Number.isFinite(player?.steer) ? player.steer : 0;
  const steer = clamp(Math.abs(rawSteer) <= maxSteerRad + 0.02 && player?.spec?.maxSteer ? rawSteer / maxSteerRad : rawSteer, -1, 1);
  const requestedSteerNorm = Number.isFinite(driverIntent?.steerNorm)
    ? clamp(driverIntent.steerNorm, -1, 1)
    : Number.isFinite(player?.requestedSteerNorm)
      ? clamp(player.requestedSteerNorm, -1, 1)
      : steer;
  const heading = Number.isFinite(player?.heading) ? player.heading : 0;
  const isMicrobus = player?.vehicleModel === KING_LONG_MICROBUS_ID;

  const roadArray = Array.isArray(roads)
    ? roads
    : worldForLaneOnly?.district?.drivingRoads ?? worldForLaneOnly?.drivingRoads ?? [];
  const onRoad = roadArray.length > 0 ? bodyOnRoad(player, roadArray, 0.05) : true;
  const frame = worldForLaneOnly
    ? laneFrame(worldForLaneOnly, player, { maxPsi: 1.35 })
    : roadArray.length > 0
      ? laneFrame({ drivingRoads: roadArray }, player, { maxPsi: 1.35 })
      : null;

  const roadWidthM = frame?.road?.width ?? 12.0;
  const roadHalfW = frame?.halfW ?? roadWidthM * 0.5;
  const latM = frame ? frame.lat : 0;
  const steerLeftMarginM = clamp(roadHalfW - latM - halfW, -2, 24);
  const steerRightMarginM = clamp(roadHalfW + latM - halfW, -2, 24);
  const headingErrorRad = frame ? frame.psi : 0;

  let routeDeltaRad = 0;
  if (routeTarget && Number.isFinite(routeTarget.x) && Number.isFinite(routeTarget.z)) {
    const desired = Math.atan2(routeTarget.x - (player?.x ?? 0), routeTarget.z - (player?.z ?? 0));
    routeDeltaRad = angleDelta(desired, heading);
  } else if (frame) {
    routeDeltaRad = angleDelta(frame.laneHeading, heading);
  }

  const roadInfo = {
    onRoad,
    roadWidthM: Number(roadWidthM.toFixed(2)),
    lateralOffsetM: Number(latM.toFixed(2)),
    steerLeftMarginM: Number(steerLeftMarginM.toFixed(2)),
    steerRightMarginM: Number(steerRightMarginM.toFixed(2)),
    headingErrorRad: Number(headingErrorRad.toFixed(3)),
    routeDeltaRad: Number(routeDeltaRad.toFixed(3)),
  };

  const corridors = evaluateCorridors(scan, halfW, halfL, roadInfo);
  const byId = Object.fromEntries(corridors.map((c) => [c.id, c]));
  const forwardCorridors = corridors.filter((c) => c.group === "forward");

  // Analyze legal tracks + rays for structured hazards
  const tracks = Array.isArray(scan?.tracks) ? scan.tracks : [];
  const rays = Array.isArray(scan?.rays) ? scan.rays : [];

  let minPedDistM = PURSUIT_SCAN_RANGE_M;
  let minPedTtcS = 6.0;
  let pedSideAccumulator = 0;
  let pedInForwardBox = false;

  let cutInTtcS = 6.0;
  let cutInSide = 0;
  let cutInThreat = false;

  let rearClearM = Math.min(
    byId.REAR_LEFT.freeDistanceM,
    byId.REAR_CENTER.freeDistanceM,
    byId.REAR_RIGHT.freeDistanceM,
  );
  let rearClosingSpeedMps = 0;
  let rearClosingTtcS = 6.0;
  let rearLaneGapM = byId.REAR_CENTER.freeDistanceM;
  let rearLaneClosingMps = 0;
  let rearBrakeMinGapM = 99;

  let policeVisibleCount = 0;
  let nearestPoliceDistM = PURSUIT_SCAN_RANGE_M;
  let policeLeftThreat = 0;
  let policeRightThreat = 0;

  for (let i = 0; i < rays.length; i++) {
    const r = rays[i];
    if (!r || r.kind === "none") continue;
    const b = rayBearingRad(i);
    const fwd = Math.cos(b) * r.rangeM;
    const right = Math.sin(b) * r.rangeM;
    if (r.kind === "pedestrian" && fwd > -1.0 && fwd < 26 && Math.abs(right) <= halfW + 3.8) {
      const net = Math.max(0, r.rangeM - halfL);
      if (net < minPedDistM) minPedDistM = net;
      if (fwd > 0 && Math.abs(right) <= halfW + 2.5 && net < 18) {
        pedInForwardBox = true;
        pedSideAccumulator += Math.sign(right || 0.01) * (1 / Math.max(1, net));
        const egoTtc = speedMps > 0.4 ? net / speedMps : 6.0;
        if (egoTtc < minPedTtcS) minPedTtcS = egoTtc;
      }
    }
    if (r.kind === "police") {
      if (r.rangeM < nearestPoliceDistM) nearestPoliceDistM = r.rangeM;
      if (right >= 0) policeLeftThreat = Math.max(policeLeftThreat, 1 - r.rangeM / PURSUIT_SCAN_RANGE_M);
      else policeRightThreat = Math.max(policeRightThreat, 1 - r.rangeM / PURSUIT_SCAN_RANGE_M);
    }
  }

  for (let i = 0; i < tracks.length; i++) {
    const tr = tracks[i];
    if (!tr || (tr.ageS ?? 0) > 0.3) continue;
    const fwd = tr.forwardM ?? 0;
    const right = tr.rightM ?? 0;
    const dist = Math.max(0, (tr.rangeM ?? Math.hypot(right, fwd)) - halfL * 0.85);

    if (tr.kind === "pedestrian") {
      if (dist < minPedDistM) minPedDistM = dist;
      const closingRight = tr.motionKnown && Number.isFinite(tr.rightMps)
        ? right + tr.rightMps * 1.4
        : right;
      const entersLane =
        Math.abs(right) <= halfW + 2.6 ||
        Math.abs(closingRight) <= halfW + 2.2 ||
        (right * closingRight <= 0 && fwd > -0.5 && fwd < 24);
      if (fwd > -0.8 && fwd < 25 && entersLane) {
        pedInForwardBox = true;
        const relClose = Math.max(
          speedMps - (tr.motionKnown && Number.isFinite(tr.forwardMps) ? speedMps + tr.forwardMps : 0),
          speedMps,
          0.5,
        );
        const ttc = Math.min(tr.ttcS ?? 6.0, Math.max(0.05, fwd - halfL) / relClose);
        if (ttc < minPedTtcS) minPedTtcS = ttc;
        pedSideAccumulator += Math.sign(right || 0.01) * (1 / Math.max(1, dist));
      }
    } else if (tr.kind === "civilian" || tr.kind === "police") {
      if (tr.kind === "police") {
        policeVisibleCount++;
        if (dist < nearestPoliceDistM) nearestPoliceDistM = dist;
        if (right >= 0) policeLeftThreat = Math.max(policeLeftThreat, 1 - dist / PURSUIT_SCAN_RANGE_M);
        else policeRightThreat = Math.max(policeRightThreat, 1 - dist / PURSUIT_SCAN_RANGE_M);
      }

      // Detect genuine lateral weaver / ghorz cut-in entering our forward path (requires real inward lateral velocity)
      if (fwd > 0.5 && fwd < 24 && Math.abs(right) <= halfW + 4.8 && tr.motionKnown) {
        const rightVel = Number.isFinite(tr.rightMps) ? tr.rightMps : 0;
        const movingInward = Math.abs(rightVel) >= 0.85 && right * rightVel < -0.45;
        if (movingInward) {
          const latTtc = Math.abs(rightVel) > 0.35 ? Math.max(0.1, (Math.abs(right) - halfW) / Math.abs(rightVel)) : 3.5;
          const fwdTtc = (tr.forwardMps ?? 0) < -0.3 ? Math.max(0.1, (fwd - halfL) / -(tr.forwardMps ?? -0.3)) : 3.5;
          const combinedTtc = Math.min(latTtc, fwdTtc, tr.ttcS ?? 6.0);
          if (combinedTtc <= 3.0 && combinedTtc < cutInTtcS) {
            cutInThreat = true;
            cutInTtcS = combinedTtc;
            cutInSide = Math.sign(right || 0.01);
          }
        }
      }

      // Rear closing check for H4_REAR_REVERSE_GUARD and H5_HIGHWAY_REAR_IMPACT_GUARD
      if (fwd < 0.2 && fwd > -26 && Math.abs(right) <= halfW + 2.8) {
        const rearGap = Math.max(0.05, -fwd - halfL);
        if (rearGap < rearClearM) rearClearM = rearGap;
        if (tr.motionKnown && Number.isFinite(tr.forwardMps) && tr.forwardMps > 0.25) {
          const closeSpd = tr.forwardMps;
          const rTtc = rearGap / closeSpd;
          if (closeSpd > rearClosingSpeedMps) rearClosingSpeedMps = closeSpd;
          if (rTtc < rearClosingTtcS) rearClosingTtcS = rTtc;
        }
        // Same-lane longitudinal wake check: would emergency braking cause a rear-end crash?
        if (Math.abs(right) <= halfW + 1.35) {
          if (rearGap < rearLaneGapM) rearLaneGapM = rearGap;
          const relClose = tr.motionKnown && Number.isFinite(tr.forwardMps) ? tr.forwardMps : 0;
          if (relClose > rearLaneClosingMps) rearLaneClosingMps = relClose;
          if (speedMps > 2.0 && tr.motionKnown && Number.isFinite(tr.forwardMps)) {
            const vRear = Math.max(0, speedMps + tr.forwardMps);
            const egoStopT = Math.min(1.6, speedMps / 9.0);
            const egoDist = speedMps * egoStopT - 0.5 * 9.0 * egoStopT * egoStopT;
            const reactT = 0.55;
            const brakeWindowT = Math.max(0, 1.6 - reactT);
            const rearStopT = Math.min(brakeWindowT, vRear / 6.8);
            const rearDist = vRear * reactT + (vRear * rearStopT - 0.5 * 6.8 * rearStopT * rearStopT);
            const netBrakeGap = rearGap + egoDist - rearDist;
            if (netBrakeGap < rearBrakeMinGapM) rearBrakeMinGapM = netBrakeGap;
          }
        }
      }
    }
  }

  // Incorporate paired camera visual evidence when legally fresh
  if (visualDecision && typeof visualDecision.reason === "string" && (visualDecision.ageMs ?? 9999) <= 450) {
    if (/person|pedestrian/i.test(visualDecision.reason)) {
      pedInForwardBox = true;
      minPedTtcS = Math.min(minPedTtcS, 1.6);
    }
  }

  const longRangeFreeM = clamp(
    scan?.longRangeForward?.minCorridorM ?? byId.CENTER.freeDistanceM,
    0,
    PURSUIT_LONG_RANGE_M,
  );
  if (
    scan?.longRangeForward?.pedestrianAheadM != null &&
    scan.longRangeForward.pedestrianAheadM < 26
  ) {
    pedInForwardBox = true;
    minPedDistM = Math.min(minPedDistM, Math.max(0, scan.longRangeForward.pedestrianAheadM - halfL));
  }

  const passableForward = forwardCorridors.filter((c) => c.passable);
  let bestForward = forwardCorridors[3]; // CENTER default
  for (let i = 0; i < forwardCorridors.length; i++) {
    const c = forwardCorridors[i];
    const score = c.freeDistanceM - Math.abs(c.centerDeg) * 0.16 + (c.passable ? 12 : 0);
    const bestScore =
      bestForward.freeDistanceM - Math.abs(bestForward.centerDeg) * 0.16 + (bestForward.passable ? 12 : 0);
    if (score > bestScore) bestForward = c;
  }

  // Also account for ultra-short rear headway (< 0.65 s at >= 15 m/s) seen directly on REAR_CENTER range return
  if (
    speedMps >= 15.0 &&
    (byId.REAR_CENTER.blockerKind === "civilian" || byId.REAR_CENTER.blockerKind === "police") &&
    byId.REAR_CENTER.freeDistanceM < 12.5
  ) {
    rearLaneGapM = Math.min(rearLaneGapM, byId.REAR_CENTER.freeDistanceM);
    const assumedRearSpd = speedMps + Math.max(0, rearLaneClosingMps);
    const egoStopT = Math.min(1.6, speedMps / 9.0);
    const egoDist = speedMps * egoStopT - 0.5 * 9.0 * egoStopT * egoStopT;
    const reactT = 0.55;
    const brakeWindowT = Math.max(0, 1.6 - reactT);
    const rearStopT = Math.min(brakeWindowT, assumedRearSpd / 6.8);
    const rearDist =
      assumedRearSpd * reactT + (assumedRearSpd * rearStopT - 0.5 * 6.8 * rearStopT * rearStopT);
    const headwayBrakeGap = rearLaneGapM + egoDist - rearDist;
    if (headwayBrakeGap < rearBrakeMinGapM) rearBrakeMinGapM = headwayBrakeGap;
  }

  const dynamicSafeCenterM = Math.max(15.5, Math.max(0, speedMps) * 1.42);
  const centerBlocked = !byId.CENTER.passable || byId.CENTER.freeDistanceM < dynamicSafeCenterM;
  const allForwardSealed =
    passableForward.length === 0 &&
    forwardCorridors.every((c) => c.freeDistanceM < 6.8);
  const forbidReverse =
    rearClearM < 2.2 ||
    rearClosingSpeedMps > 2.2 ||
    rearClosingTtcS <= 2.6;

  // Evaluate lateral escape corridors (left vs right) and their rear merge safety
  const leftEscapeFreeM = Math.max(byId.SLIGHT_LEFT.freeDistanceM, byId.MID_LEFT.freeDistanceM);
  const rightEscapeFreeM = Math.max(byId.SLIGHT_RIGHT.freeDistanceM, byId.MID_RIGHT.freeDistanceM);
  const leftEscapePassable =
    (byId.SLIGHT_LEFT.passable || byId.MID_LEFT.passable || byId.HARD_LEFT.passable) &&
    byId.REAR_LEFT.freeDistanceM >= 6.5;
  const rightEscapePassable =
    (byId.SLIGHT_RIGHT.passable || byId.MID_RIGHT.passable || byId.HARD_RIGHT.passable) &&
    byId.REAR_RIGHT.freeDistanceM >= 6.5;
  const hasLateralEscape = leftEscapePassable || rightEscapePassable;
  const escapeSide =
    rightEscapePassable && (!leftEscapePassable || rightEscapeFreeM >= leftEscapeFreeM - 1.5)
      ? -1
      : leftEscapePassable
        ? 1
        : 0;
  const bestEscapeRearClearM =
    escapeSide < 0
      ? byId.REAR_RIGHT.freeDistanceM
      : escapeSide > 0
        ? byId.REAR_LEFT.freeDistanceM
        : Math.max(byId.REAR_LEFT.freeDistanceM, byId.REAR_RIGHT.freeDistanceM);

  // Driver steering weave conflict: human steering points into a closing/blocked forward corridor
  let intendedCorridor = byId.CENTER;
  if (requestedSteerNorm > 0.34) intendedCorridor = byId.MID_LEFT;
  else if (requestedSteerNorm > 0.12) intendedCorridor = byId.SLIGHT_LEFT;
  else if (requestedSteerNorm < -0.34) intendedCorridor = byId.MID_RIGHT;
  else if (requestedSteerNorm < -0.12) intendedCorridor = byId.SLIGHT_RIGHT;
  const intendedFreeM = Math.min(
    intendedCorridor.freeDistanceM,
    Math.abs(requestedSteerNorm) <= 0.28 ? byId.CENTER.freeDistanceM : intendedCorridor.freeDistanceM,
  );
  const driverProjectedTtcS = speedMps > 1.0 ? intendedFreeM / speedMps : 6.0;
  const driverWeaveConflict =
    speedMps >= 8.5 &&
    (!intendedCorridor.passable || driverProjectedTtcS <= 1.65 || (centerBlocked && Math.abs(requestedSteerNorm) <= 0.22));

  // Highway rear-impact braking risk (Warraq anti-pileup condition):
  // High-speed driving + close/closing follower in ego's lane where hard braking causes rear-end collision,
  // while a pedestrian-safe lateral escape corridor exists.
  const pedForcesFullStop =
    pedInForwardBox && minPedDistM < 15.0 && !leftEscapePassable && !rightEscapePassable;
  const highwayRearBrakeRisk =
    speedMps >= 14.5
      ? clamp(
          Math.max(
            rearBrakeMinGapM < 2.5 ? (2.5 - rearBrakeMinGapM) / 5.5 : 0,
            rearLaneGapM < 14.0 && rearLaneClosingMps > 1.8
              ? (rearLaneClosingMps / 7.5) * (1 - rearLaneGapM / 18.0)
              : 0,
          ),
          0,
          1,
        )
      : 0;
  const forbidHardBrake =
    speedMps >= 15.0 &&
    hasLateralEscape &&
    !pedForcesFullStop &&
    (rearBrakeMinGapM <= 0.45 || (rearLaneGapM <= 13.5 && rearLaneClosingMps >= 2.8));

  const pincerActive =
    (pursuitActive || policeVisibleCount >= 2) &&
    policeVisibleCount >= 2 &&
    nearestPoliceDistM < 24 &&
    policeLeftThreat > 0.22 &&
    policeRightThreat > 0.22;
  const curbPinched =
    !onRoad ||
    steerLeftMarginM < 1.35 ||
    steerRightMarginM < 1.35 ||
    Math.abs(headingErrorRad) > 0.28;

  let situationArchetype = "CLEAR_CRUISE";
  if (allForwardSealed) {
    situationArchetype = "SEALED_BARRICADE_REVERSE";
  } else if (pedInForwardBox && (minPedDistM < 16 || minPedTtcS < 2.8)) {
    situationArchetype = "PEDESTRIAN_CROSSING";
  } else if (forbidHardBrake && (centerBlocked || driverWeaveConflict || cutInThreat)) {
    situationArchetype = "HIGHWAY_WEAVE_DILEMMA";
  } else if (pincerActive) {
    situationArchetype = "PINCER_ESCAPE";
  } else if (cutInThreat && cutInTtcS <= 2.4) {
    situationArchetype = "CUT_IN_HAZARD";
  } else if (curbPinched && centerBlocked) {
    situationArchetype = "CURB_RECOVERY";
  } else if (centerBlocked && passableForward.length <= 2 && passableForward.length >= 1) {
    situationArchetype = "GAP_THREAD_REQUIRED";
  } else if (centerBlocked || driverWeaveConflict) {
    situationArchetype = "LANE_OBSTRUCTION";
  }

  const pedUrgency = pedInForwardBox
    ? clamp(1 - Math.min(minPedDistM / 22, minPedTtcS / 3.5), 0, 1)
    : 0;
  const pedSideBias = clamp(pedSideAccumulator, -1, 1);
  const cutInUrgency = cutInThreat ? clamp(1 - cutInTtcS / 3.2, 0, 1) : 0;
  const rearUrgency = clamp(
    Math.max(rearClosingSpeedMps / 12, rearClosingTtcS < 5.5 ? 1 - rearClosingTtcS / 5.5 : 0, rearClearM < 4 ? 1 - rearClearM / 4 : 0),
    0,
    1,
  );
  const policePressure = clamp(
    (policeVisibleCount > 0 ? 0.35 : 0) + (1 - Math.min(nearestPoliceDistM, PURSUIT_SCAN_RANGE_M) / PURSUIT_SCAN_RANGE_M) * 0.65,
    0,
    1,
  );
  const policeSideBias = clamp(policeLeftThreat - policeRightThreat, -1, 1);

  const features = new Float64Array(DECISION_FEATURE_NAMES.length);
  features[0] = clamp(Math.max(0, speedMps) / maxSpeedMps, 0, 1);
  features[1] = clamp(Math.max(0, -speedMps) / 6.0, 0, 1);
  features[2] = steer;
  features[3] = clamp(nitroCharge ?? 0, 0, 1);
  features[4] = isMicrobus ? 1 : 0;
  features[5] = onRoad ? 1 : -1;
  features[6] = clamp(roadWidthM / 24.0, 0, 1);
  features[7] = clamp(latM / Math.max(2, roadHalfW), -1, 1);
  features[8] = clamp(steerLeftMarginM / 10.0, -1, 1);
  features[9] = clamp(steerRightMarginM / 10.0, -1, 1);
  features[10] = clamp(headingErrorRad / (Math.PI * 0.5), -1, 1);
  features[11] = Math.sin(routeDeltaRad);
  features[12] = Math.cos(routeDeltaRad);
  features[13] = clamp(byId.HARD_LEFT.freeDistanceM / PURSUIT_SCAN_RANGE_M, 0, 1);
  features[14] = clamp(byId.MID_LEFT.freeDistanceM / PURSUIT_SCAN_RANGE_M, 0, 1);
  features[15] = clamp(byId.SLIGHT_LEFT.freeDistanceM / PURSUIT_SCAN_RANGE_M, 0, 1);
  features[16] = clamp(byId.CENTER.freeDistanceM / PURSUIT_SCAN_RANGE_M, 0, 1);
  features[17] = clamp(byId.SLIGHT_RIGHT.freeDistanceM / PURSUIT_SCAN_RANGE_M, 0, 1);
  features[18] = clamp(byId.MID_RIGHT.freeDistanceM / PURSUIT_SCAN_RANGE_M, 0, 1);
  features[19] = clamp(byId.HARD_RIGHT.freeDistanceM / PURSUIT_SCAN_RANGE_M, 0, 1);
  features[20] = clamp(longRangeFreeM / PURSUIT_LONG_RANGE_M, 0, 1);
  features[21] = clamp(byId.REAR_LEFT.freeDistanceM / PURSUIT_SCAN_RANGE_M, 0, 1);
  features[22] = clamp(byId.REAR_CENTER.freeDistanceM / PURSUIT_SCAN_RANGE_M, 0, 1);
  features[23] = clamp(byId.REAR_RIGHT.freeDistanceM / PURSUIT_SCAN_RANGE_M, 0, 1);
  features[24] = pedUrgency;
  features[25] = pedSideBias;
  features[26] = cutInUrgency;
  features[27] = clamp(cutInSide, -1, 1);
  features[28] = rearUrgency;
  features[29] = policePressure;
  features[30] = policeSideBias;
  features[31] = allForwardSealed ? 1 : -1;
  features[32] = requestedSteerNorm;
  features[33] = driverWeaveConflict ? clamp(1 - driverProjectedTtcS / 2.2, 0.25, 1) : 0;
  features[34] = highwayRearBrakeRisk;
  features[35] = clamp(bestEscapeRearClearM / PURSUIT_SCAN_RANGE_M, 0, 1);

  return {
    schema: "recognized-environment-v2",
    legalSensorOnly: true,
    situationArchetype,
    ego: {
      speedMps: Number(speedMps.toFixed(2)),
      maxSpeedMps: Number(maxSpeedMps.toFixed(2)),
      steer: Number(steer.toFixed(3)),
      requestedSteer: Number(requestedSteerNorm.toFixed(3)),
      nitroCharge: Number(clamp(nitroCharge ?? 0, 0, 1).toFixed(3)),
      widthM,
      lengthM,
      isMicrobus,
    },
    road: roadInfo,
    corridors,
    bestForwardCorridorId: bestForward.id,
    bestForwardFreeM: bestForward.freeDistanceM,
    longRangeForwardM: Number(longRangeFreeM.toFixed(2)),
    hazards: {
      pedestrianInCorridor: pedInForwardBox,
      minPedestrianDistM: Number(minPedDistM.toFixed(2)),
      minPedestrianTtcS: Number(minPedTtcS.toFixed(2)),
      pedestrianSideBias: Number(pedSideBias.toFixed(2)),
      cutInThreat,
      cutInTtcS: Number(cutInTtcS.toFixed(2)),
      cutInSide,
      centerBlocked,
      allForwardSealed,
      rearClearM: Number(rearClearM.toFixed(2)),
      rearClosingSpeedMps: Number(rearClosingSpeedMps.toFixed(2)),
      rearClosingTtcS: Number(rearClosingTtcS.toFixed(2)),
      rearLaneGapM: Number(rearLaneGapM.toFixed(2)),
      rearLaneClosingMps: Number(rearLaneClosingMps.toFixed(2)),
      rearBrakeMinGapM: Number(Math.min(99, rearBrakeMinGapM).toFixed(2)),
      forbidReverse,
      forbidHardBrake,
      highwayRearBrakeRisk: Number(highwayRearBrakeRisk.toFixed(3)),
      driverWeaveConflict,
      driverProjectedTtcS: Number(driverProjectedTtcS.toFixed(2)),
      hasLateralEscape,
      escapeSide,
      policeVisibleCount,
      nearestPoliceDistM: Number(nearestPoliceDistM.toFixed(2)),
      pincerActive,
      curbPinched,
    },
    features,
  };
}

/**
 * Convenience legal wrapper for a live World instance:
 * samples ONLY via PursuitScanner + ego pose + static road map + paired camera forecast.
 */
export function recognizeWorldEnvironment(world, scanner = null) {
  if (!world || !world.player) return null;
  let activeScanner = scanner;
  if (!activeScanner) {
    activeScanner = defaultWorldScanners.get(world);
    if (!activeScanner) {
      activeScanner = new PursuitScanner({ flexibleCadence: true, egoCompensated: true });
      defaultWorldScanners.set(world, activeScanner);
    }
  }
  const scan =
    world.pursuit?.scan?.tick != null && Math.abs(world.tick - world.pursuit.scan.tick) <= 6
      ? world.pursuit.scan
      : activeScanner.sample(world);

  const player = world.player;
  let routeTarget = null;
  if (Array.isArray(player.path) && player.path.length > 1) {
    const idx = Math.min(player.path.length - 1, (player.pathIndex ?? 0) + 8);
    routeTarget = player.path[idx];
  }

  const pursuitActive = world.pursuit?.phase === "running";
  const nitroCharge = pursuitActive
    ? Number.isFinite(world.pursuit?.nitroCharge)
      ? world.pursuit.nitroCharge
      : Number.isFinite(player.nitroCharge)
        ? player.nitroCharge
        : 1.0
    : 0;

  const maxSteer = Math.max(0.25, Number.isFinite(player.spec?.maxSteer) ? player.spec.maxSteer : 0.56);
  const driverSteerNorm =
    world.mode === "manual" && Number.isFinite(world.input?.steer)
      ? clamp(world.input.steer / maxSteer, -1, 1)
      : Number.isFinite(player.requestedSteerNorm)
        ? clamp(player.requestedSteerNorm, -1, 1)
        : undefined;

  return recognizeDrivingEnvironment({
    player,
    scan,
    roads: world.district?.drivingRoads ?? world.drivingRoads ?? [],
    worldForLaneOnly: world,
    routeTarget,
    pursuitActive,
    nitroCharge,
    visualDecision: world.visualDecision ?? null,
    driverIntent: driverSteerNorm !== undefined ? { steerNorm: driverSteerNorm } : null,
  });
}
