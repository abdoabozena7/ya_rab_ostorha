import { clamp } from "../core/config.js";
import { boxGapToPoint2D, computePursuerImpactAndSandwichRisk } from "./relative-kinematics.js";

export const MODEL_SEARCH_STEER_DELTAS = Object.freeze([
  0, -0.14, 0.14, -0.28, 0.28, -0.44, 0.44, -0.62, 0.62,
]);

export function shouldForbidReverseUnderRearClosing({
  player,
  worldModel = null,
  situation = null,
  nitroUrgency = null,
  scan = null,
  faultSuppressRearNitro = false,
}) {
  if (
    faultSuppressRearNitro ||
    nitroUrgency?.suppressedByFault ||
    worldModel?.faultSuppressRearNitro
  ) {
    return false;
  }

  const halfW = worldModel?.halfW ?? (player?.width ?? 1.85) * 0.5;
  const halfL = worldModel?.halfL ?? (player?.length ?? 4.2) * 0.5;
  const speed = Number.isFinite(player?.speed) ? player.speed : 0;

  // If already actively reversing, only abort if a rear obstacle is closing hard at short range
  if (speed <= -0.35) {
    const rearGapNow = Number.isFinite(nitroUrgency?.rearPursuerGapM)
      ? nitroUrgency.rearPursuerGapM
      : Math.max(0, (worldModel?.rearClearM ?? 99) - halfL);
    return Boolean((nitroUrgency?.rearClosingSpeedMps ?? 0) > 3.2 && rearGapNow < 3.8);
  }

  if (
    ((nitroUrgency?.rearPursuerGapM ?? Infinity) <= 4.2 && speed > 0.85) ||
    (nitroUrgency?.rearClosingSpeedMps ?? 0) > 2.2 ||
    (nitroUrgency?.rearClosingTtcS !== null &&
      nitroUrgency?.rearClosingTtcS !== undefined &&
      nitroUrgency.rearClosingTtcS <= 2.8) ||
    (situation?.threatTtc?.rearClosingTtcS !== null &&
      situation?.threatTtc?.rearClosingTtcS !== undefined &&
      situation.threatTtc.rearClosingTtcS <= 2.8)
  ) {
    return true;
  }

  const heading = Number.isFinite(player?.heading) ? player.heading : 0;
  const sinEgo = Math.sin(heading);
  const cosEgo = Math.cos(heading);
  const latLimitM = halfW + 3.0;

  if (Array.isArray(worldModel?.fusedTracks)) {
    for (let i = 0; i < worldModel.fusedTracks.length; i++) {
      const tr = worldModel.fusedTracks[i];
      if (!tr || (tr.kind !== "police" && tr.kind !== "civilian") || !tr.motionKnown) continue;
      if (tr.forwardM < -18.0 || tr.forwardM > 0.4 || Math.abs(tr.rightM) > latLimitM) continue;
      const closingSpeed = (tr.vx ?? 0) * sinEgo + (tr.vz ?? 0) * cosEgo - speed;
      const rearGap = Math.max(0.05, -tr.forwardM - halfL);
      const ttcS = closingSpeed > 0.25 ? rearGap / closingSpeed : Infinity;
      if (closingSpeed > 2.2 || (closingSpeed > 1.5 && ttcS <= 2.8)) {
        return true;
      }
    }
  }

  const activeScan = scan ?? worldModel?.scan ?? null;
  if (Array.isArray(activeScan?.tracks)) {
    const px = player?.x ?? 0;
    const pz = player?.z ?? 0;
    for (let i = 0; i < activeScan.tracks.length; i++) {
      const t = activeScan.tracks[i];
      if (!t || (t.kind !== "police" && t.kind !== "civilian")) continue;
      if (!t.motionKnown || (t.ageS ?? 0) > 0.35) continue;
      const anchored =
        (t.ageS ?? 0) > 0 && Number.isFinite(t.observedXM) && Number.isFinite(t.observedZM);
      const rightM = anchored
        ? (t.observedXM - px) * cosEgo - (t.observedZM - pz) * sinEgo
        : t.rightM;
      const forwardM = anchored
        ? (t.observedXM - px) * sinEgo + (t.observedZM - pz) * cosEgo
        : t.forwardM;
      if (forwardM < -18.0 || forwardM > 0.4 || Math.abs(rightM) > latLimitM) continue;
      if ((t.ageS ?? 0) === 0 && Number.isFinite(t.forwardMps)) {
        const closingSpeed = t.forwardMps;
        const rearGap = Math.max(0.05, -forwardM - halfL);
        const ttcS = closingSpeed > 0.25 ? rearGap / closingSpeed : Infinity;
        if (closingSpeed > 2.2 || (closingSpeed > 1.5 && ttcS <= 2.8)) {
          return true;
        }
      }
    }
  }

  return false;
}

export function preservesPpoSteering(action, proposal) {
  return Boolean(
    action && proposal && action.gear === 1 && action.gear === proposal.gear &&
      (action.brake ?? 0) <= 0.15 && Number.isFinite(action.steer) && Number.isFinite(proposal.steer) &&
      Math.abs(action.steer - proposal.steer) <= 0.22,
  );
}

export function selectHeadOnInterceptor(player, tracks, halfW, halfL, rays = []) {
  const s = Math.sin(player.heading ?? 0), c = Math.cos(player.heading ?? 0);
  const speed = Math.max(0, player.speed ?? 0);
  const lane = halfW + 2.4;
  let threat = null;
  const inspect = (o, ray) => {
    if (o.kind !== "police" || (o.ageS ?? o.track?.ageS ?? 0) > 0.15 || o.forwardM < 4 || o.forwardM > 40) return;
    const vx = o.vx ?? o.motion?.x ?? 0, vz = o.vz ?? o.motion?.z ?? 0;
    let along = vx * s + vz * c;
    let sideSpeed = vx * c - vz * s;
    const raw = o.track;
    const observedAlong = raw?.motionKnown && raw.ageS === 0 ? raw.forwardMps + speed :
      Number.isFinite(o.rawForwardMps) ? o.rawForwardMps + speed : 0;
    if (Math.abs(along) < 2.4 && observedAlong < -3.0) {
      along = Math.max(-32, observedAlong);
      sideSpeed = (raw?.rightMps ?? o.rawRightMps ?? 0) + (player.gtaSlipMps ?? 0);
    }
    const closing = speed - along;
    const ttc = Math.max(0.05, o.forwardM - halfL - 0.9) / Math.max(0.1, closing);
    const measuredLateral = clamp(sideSpeed, -6.5, 6.5);
    const towardLane = measuredLateral * o.rightM < 0;
    const shift = towardLane ? Math.min(Math.abs(o.rightM), Math.abs(measuredLateral * ttc), 5.5) : 0;
    const interceptRightM = o.rightM - Math.sign(o.rightM) * shift;
    const lateral = (interceptRightM - o.rightM) / ttc;
    const entersLane = Math.abs(o.rightM) <= lane ||
      (Math.abs(o.rightM) <= lane + 3.8 && Math.abs(interceptRightM) <= lane && towardLane);
    // An untracked ray carries no velocity evidence. It can identify a short stationary-lane
    // closure, but never create an oncoming speed estimate of its own.
    const oncoming = along < -2.4 && (closing >= 10 || ttc <= 2.6);
    const nearRayClosure = ray && speed >= 13 && ttc <= 0.9 && Math.abs(o.rightM) <= halfW + 0.55;
    if ((!oncoming && !nearRayClosure) || !entersLane || ttc > 3.1) return;
    if (!threat || ttc < threat.ttc - 0.04) {
      threat = { x: o.x, z: o.z, rightM: o.rightM, forwardM: o.forwardM, along, lateral, closing,
        interceptRightM, ttc, s, c, halfL, halfW };
    }
  };
  for (const track of tracks ?? []) inspect(track, false);
  if (!threat) for (const ray of rays ?? []) inspect(ray, true);
  return threat;
}

export function headOnLaneScore(threat, poses, dt, action) {
  if (!threat || poses.length < 2 || action.gear !== 1) return 0;
  const required = threat.halfW + 2.2;
  let minSeparation = Infinity, lateralAtGate = 0;
  let previousForward = threat.forwardM;
  for (let k = 1; k < poses.length; k++) {
    const t = k * dt;
    const dx = threat.x - poses[k].x, dz = threat.z - poses[k].z;
    const forward = dx * threat.s + dz * threat.c + threat.along * t;
    const lateral = dx * threat.c - dz * threat.s + clamp(threat.lateral * t, -5.5, 5.5);
    const centreFromEgo = dx * threat.c - dz * threat.s;
    // The visible face can jump across the track. Test both its current lane and the closing
    // projection so holding the wheel still is not rewarded for an interceptor's noisy motion.
    const separation = Math.min(Math.abs(lateral), Math.abs(centreFromEgo));
    if (Math.abs(forward) <= threat.halfL + 2.8 || (previousForward > 0 && forward < 0)) {
      minSeparation = Math.min(minSeparation, separation);
    }
    lateralAtGate = separation;
    previousForward = forward;
    if (forward < -threat.halfL - 2.8) break;
  }
  const clearance = Number.isFinite(minSeparation) ? minSeparation : lateralAtGate;
  if (clearance >= required) return (action.nitro ?? 0) >= 0.5 ? 35 : 27;
  return -55 + 77 * clamp(clearance / required, 0, 1);
}

export function selectApproachingLaneLead(player, worldModel) {
  const speed = Math.max(0, player.speed ?? 0);
  if (speed < 5.5 || Math.abs(worldModel.roadCtx?.roadHeadingDelta ?? 0) > 0.62) return null;
  const s = Math.sin(player.heading ?? 0);
  const c = Math.cos(player.heading ?? 0);
  let lead = null;
  for (const tr of worldModel.fusedTracks ?? []) {
    if (tr.kind !== "civilian" || tr.forwardM < 8 || tr.forwardM > 34 ||
        Math.abs(tr.rightM) > worldModel.halfW + 0.95) continue;
    const closing = speed + 2.2 - (tr.vx * s + tr.vz * c);
    if (closing < 2.8) continue;
    const ttc = (tr.forwardM - worldModel.halfL) / closing;
    if (ttc <= 5.2 && (!lead || ttc < lead.ttc)) lead = { tr, ttc, s, c };
  }
  return lead;
}

function leadLaneExposure(lead, poses, dt, halfW) {
  if (!lead || poses.length < 2) return 0;
  const { tr, ttc, s, c } = lead;
  const end = poses[poses.length - 1];
  const t = (poses.length - 1) * dt;
  const dx = tr.x + tr.vx * t - end.x;
  const dz = tr.z + tr.vz * t - end.z;
  if (dx * s + dz * c < -2.5) return 0;
  const lateralOverlap = clamp(1 - Math.abs(dx * c - dz * s) / (halfW + 1.65), 0, 1);
  return lateralOverlap * clamp(1 - (ttc - 1.2) / 5.0, 0.25, 1);
}

function predictedPursuerExposure(poses, dt, worldModel) {
  if (!worldModel || poses.length < 2) return 0;
  let exposure = 0;
  const halfW = worldModel.halfW ?? 0.95;
  const halfL = worldModel.halfL ?? 2.15;
  const previewStride = Math.max(1, Math.round(0.30 / dt));
  for (const tr of worldModel.fusedTracks ?? []) {
    if (tr.kind !== "police" || (tr.ageS ?? 0) > 0.30 || Math.hypot(tr.rightM, tr.forwardM) > 34) continue;
    const vx = tr.vx ?? 0;
    const vz = tr.vz ?? 0;
    let cumulative = 0;
    let samples = 0;
    for (let k = previewStride; k < poses.length; k += previewStride) {
      const pose = poses[k];
      const t = k * dt;
      const dx = tr.x + vx * t - pose.x;
      const dz = tr.z + vz * t - pose.z;
      const range = Math.max(0.1, Math.hypot(dx, dz));
      const poseSpeed = pose.speed ?? 0;
      const dvx = vx - poseSpeed * Math.sin(pose.heading);
      const dvz = vz - poseSpeed * Math.cos(pose.heading);
      const closing = Math.max(0, -(dx * dvx + dz * dvz) / range);
      const gap = boxGapToPoint2D(pose, pose.x + dx, pose.z + dz, halfW, halfL) - 0.8;
      const reach = 2.4 + Math.min(4.0, closing * 0.34);
      cumulative += clamp(1 - gap / reach, 0, 1.25) * (0.55 + Math.min(1.0, closing / 11));
      samples++;
    }
    if (samples) exposure = Math.max(exposure, cumulative / samples);
  }
  return exposure;
}

export function evaluateTacticalDecisionPotentials({
  egoPoses = [],
  dtStep = 0.15,
  spec,
  firstAction,
  ppoAction,
  worldModel,
  approachLead = null,
  nitroUrgency = null,
  terminalSpeedMps = 0,
  faultSuppressRearNitro = false,
}) {
  const risk = computePursuerImpactAndSandwichRisk(egoPoses, dtStep, worldModel, {
    halfW: worldModel?.halfW,
    halfL: worldModel?.halfL,
  });

  const fa = firstAction ?? { steer: 0, throttle: 0, brake: 0, gear: 1 };
  const pa = ppoAction ?? { steer: 0, throttle: 0, brake: 0, gear: 1 };
  const firstEffort = fa.gear === 1 ? (fa.throttle ?? 0) - (fa.brake ?? 0) : -1;
  const ppoEffort = pa.gear === 1 ? (pa.throttle ?? 0) - (pa.brake ?? 0) : -1;
  const ppoDist =
    0.70 * Math.abs((fa.steer ?? 0) - (pa.steer ?? 0)) +
    0.30 * Math.abs(firstEffort - ppoEffort);

  const suppressedByFault = Boolean(
    faultSuppressRearNitro ||
      nitroUrgency?.suppressedByFault ||
      worldModel?.faultSuppressRearNitro,
  );

  const isModelPreserved = Boolean(
    (spec?.isPurePpo || spec?.family === "ppo-offset" || spec?.family === "model-weave") &&
      preservesPpoSteering(firstAction, ppoAction),
  );
  const headOnScore = headOnLaneScore(worldModel?.headOnInterceptor, egoPoses, dtStep, fa);
  const noPredictedImpact = suppressedByFault || (risk.impactCount === 0 && risk.sandwichRisk < 0.15);
  const ppoAssistBonus = isModelPreserved && noPredictedImpact ? 11.5 : Math.max(0, 4.2 * (1 - ppoDist));
  const civClearancePenalty =
    risk.minCivilianGapM < 0.85 ? (0.85 - Math.max(-0.2, risk.minCivilianGapM)) * 18.0 : 0;

  const leadExposure = leadLaneExposure(approachLead, egoPoses, dtStep, worldModel?.halfW ?? 0.95);
  const leadExposurePenalty = fa.gear === 1
    ? (nitroUrgency?.rearTailgateActive && !suppressedByFault ? 42.0 : 27.0) * leadExposure
    : 0;
  if (suppressedByFault) {
    return {
      risk: { ...risk, impactCount: 0, maxImpactEnergy: 0, totalImpactEnergy: 0,
        minPursuerGapM: Infinity, sandwichRisk: 0, rearClosingTtcS: null },
      isModelPreserved,
      ppoDist,
      decisionScoreDelta: ppoAssistBonus - civClearancePenalty - leadExposurePenalty,
    };
  }

  const impactPenalty = risk.impactCount * 28.0 + Math.min(90.0, risk.maxImpactEnergy * 0.32);
  const pursuitExposurePenalty = 32.0 * predictedPursuerExposure(egoPoses, dtStep, worldModel);
  const sandwichPenalty = risk.sandwichRisk * 48.0;
  const nitroEscapeBonus =
    (fa.nitro ?? 0) >= 0.5 && nitroUrgency?.activeThreat
      ? (nitroUrgency.rearTailgateActive ? 21.0 : 10.5) * (nitroUrgency.urgencyScore ?? 0) +
        Math.min(5.0, terminalSpeedMps * 0.20)
      : 0;
  const maxCorridorClearM = Math.max(
    Number.isFinite(worldModel?.openCorridorClearM) ? worldModel.openCorridorClearM : 0,
    Number.isFinite(worldModel?.bestGapCorridorClearM) ? worldModel.bestGapCorridorClearM : 0,
  );
  const routeBlockedLanePenalty =
    (spec?.id === "route-guide" || spec?.family === "route") &&
    Number.isFinite(worldModel?.directLaneClearM) &&
    worldModel.directLaneClearM < 22.0 &&
    maxCorridorClearM > worldModel.directLaneClearM + 5.0
      ? 26.0 + (nitroUrgency?.rearTailgateActive ? 14.0 : 0)
      : 0;

  const decisionScoreDelta =
    ppoAssistBonus + nitroEscapeBonus - impactPenalty - pursuitExposurePenalty -
    sandwichPenalty - civClearancePenalty - routeBlockedLanePenalty - leadExposurePenalty + headOnScore;

  return {
    risk,
    isModelPreserved,
    ppoDist,
    decisionScoreDelta,
  };
}
