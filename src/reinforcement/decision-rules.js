import { clamp } from "../core/config.js";

export const HARD_SAFETY_RULES = Object.freeze([
  Object.freeze({
    id: "H1_PEDESTRIAN_SANCTUARY",
    title: "Pedestrian Sanctuary & Nitro Lockout",
    description:
      "Never collide with or encroach within 1.15 m of a pedestrian; never fire Nitro while a pedestrian is inside the 22 m forward corridor.",
    minClearanceM: 1.15,
    nitroLockoutDistM: 22.0,
  }),
  Object.freeze({
    id: "H2_ROAD_AND_STATIC_ENVELOPE",
    title: "Legal Road Surface & Zero Static Crash",
    description:
      "Never strike buildings, barriers, poles, or trees, and remain on legal drivable road surface across the maneuver horizon.",
    maxOffRoadTicks: 4,
  }),
  Object.freeze({
    id: "H3_AVOIDABLE_VEHICLE_COLLISION",
    title: "Zero Avoidable Vehicle Collision",
    description:
      "Maintain physical separation (>= 0.22 m dynamic clearance) from civilian and patrol vehicles without causing at-fault impacts.",
    minVehicleClearanceM: 0.22,
  }),
  Object.freeze({
    id: "H4_REAR_REVERSE_GUARD",
    title: "Rear-Closing Reverse Lockout",
    description:
      "Never engage reverse gear when rear clearance is < 2.2 m or an approaching rear vehicle has closing speed > 2.2 m/s / TTC <= 2.6 s.",
    minRearClearanceM: 2.2,
    minRearTtcS: 2.6,
  }),
  Object.freeze({
    id: "H5_HIGHWAY_REAR_IMPACT_GUARD",
    title: "Highway Anti-Pileup Rear-Impact Guard",
    description:
      "Never slam emergency brakes in front of fast-closing highway traffic when a lateral escape corridor exists, and never trigger a rear-end collision.",
    maxSafeBrakeUnderRearThreat: 0.44,
  }),
]);

export const SOFT_TACTICAL_RULES = Object.freeze([
  Object.freeze({
    id: "S1_FORWARD_OR_ESCAPE_PROGRESS",
    title: "Route / Escape Progress",
    weight: 2.4,
    description: "Rewards net longitudinal travel along the open lane, escape corridor, or necessary reverse un-wedging.",
  }),
  Object.freeze({
    id: "S2_CLEARANCE_AND_TTC_MARGIN",
    title: "Obstacle & Curb Cushion",
    weight: 1.8,
    description: "Rewards generous lateral/longitudinal separation from pedestrians, vehicles, and road curbs.",
  }),
  Object.freeze({
    id: "S3_ANTI_STALL_RECOVERY",
    title: "Anti-Deadlock Mobility",
    weight: 2.1,
    description: "Penalizes coming to a dead stop when a safe, legal bypass or breakout maneuver exists.",
  }),
  Object.freeze({
    id: "S4_PURSUIT_SEPARATION_AND_LOS",
    title: "Pursuit Separation & Tactical Sprint",
    weight: 1.5,
    description: "Rewards increasing separation from converging police patrols and using Nitro only on clear open sprints.",
  }),
  Object.freeze({
    id: "S5_CONTROL_SMOOTHNESS",
    title: "Steering & Braking Discipline",
    weight: 0.75,
    description: "Penalizes unnecessary steering whip, excessive brake slamming on clear roads, and gratuitous gear flips.",
  }),
  Object.freeze({
    id: "S6_SEQUENTIAL_STABILIZATION_AND_SAFE_CALMDOWN",
    title: "Sequential Lane Capture & Safe De-escalation",
    weight: 1.9,
    description: "Rewards multi-step counter-steer alignment in the escaped lane followed by calm controlled speed reduction once clear of rear threats.",
  }),
]);

export const DECISION_RULES_CONTRACT = Object.freeze({
  schema: "decision-rules-v2",
  hardRules: HARD_SAFETY_RULES,
  softRules: SOFT_TACTICAL_RULES,
});

/**
 * Evaluates a candidate decision rollout against explicit Hard Safety Invariants (H1-H4)
 * and Soft Tactical Objectives (S1-S5).
 */
export function evaluateDecisionRolloutRules(rolloutMetrics, context = {}) {
  const recognized = context.recognized ?? null;
  const action = rolloutMetrics.action ?? {};
  const hardViolations = [];

  // H1: Pedestrian sanctuary & Nitro lockout (checked both at decision start AND at every step of the rollout!)
  const minPedGap = Number.isFinite(rolloutMetrics.minPedestrianGapM)
    ? rolloutMetrics.minPedestrianGapM
    : 99;
  const pedNitroViolation =
    Boolean(rolloutMetrics.nitroInPedestrianCorridor) ||
    (Boolean(action.nitro) &&
      Boolean(
        recognized?.hazards?.pedestrianInCorridor &&
          (recognized.hazards.minPedestrianDistM ?? 99) < 22.0,
      ));
  const h1Passed =
    !rolloutMetrics.pedestrianImpact &&
    minPedGap >= 1.15 &&
    !pedNitroViolation;
  if (!h1Passed) hardViolations.push("H1_PEDESTRIAN_SANCTUARY");

  // H2: Road & static envelope
  const offRoadTicks = rolloutMetrics.offRoadTicks ?? 0;
  const h2Passed =
    !rolloutMetrics.staticImpact &&
    offRoadTicks <= 4;
  if (!h2Passed) hardViolations.push("H2_ROAD_AND_STATIC_ENVELOPE");

  // H3: Avoidable vehicle collision
  const minVehGap = Number.isFinite(rolloutMetrics.minVehicleGapM)
    ? rolloutMetrics.minVehicleGapM
    : 99;
  const h3Passed =
    !rolloutMetrics.vehicleImpact &&
    minVehGap >= 0.22;
  if (!h3Passed) hardViolations.push("H3_AVOIDABLE_VEHICLE_COLLISION");

  // H4: Rear reverse guard
  const usedReverse = (action.gear ?? 1) < 0;
  const rearUnsafe = Boolean(recognized?.hazards?.forbidReverse) || Boolean(rolloutMetrics.rearReverseImpact);
  const h4Passed = !(usedReverse && (rearUnsafe || Boolean(rolloutMetrics.rearImpact)));
  if (!h4Passed) hardViolations.push("H4_REAR_REVERSE_GUARD");

  // H5: Highway anti-pileup rear-impact guard
  const forwardRearCrash = !usedReverse && Boolean(rolloutMetrics.rearImpact);
  const dangerousHighwayPanicBrake =
    !usedReverse &&
    Boolean(recognized?.hazards?.forbidHardBrake) &&
    (action.brake ?? 0) >= 0.45;
  const h5Passed = !forwardRearCrash && !dangerousHighwayPanicBrake;
  if (!h5Passed) hardViolations.push("H5_HIGHWAY_REAR_IMPACT_GUARD");

  const hardChecks = {
    H1_PEDESTRIAN_SANCTUARY: {
      passed: h1Passed,
      marginM: Number(minPedGap.toFixed(2)),
      detail: pedNitroViolation
        ? "Nitro requested inside pedestrian corridor"
        : h1Passed
          ? `Pedestrian clearance ${Math.min(minPedGap, 30).toFixed(1)} m`
          : `Pedestrian breach (${minPedGap.toFixed(2)} m)`,
    },
    H2_ROAD_AND_STATIC_ENVELOPE: {
      passed: h2Passed,
      offRoadTicks,
      detail: rolloutMetrics.staticImpact
        ? "Static obstacle impact"
        : h2Passed
          ? "On drivable road envelope"
          : `Left road surface (${offRoadTicks} ticks)`,
    },
    H3_AVOIDABLE_VEHICLE_COLLISION: {
      passed: h3Passed,
      marginM: Number(minVehGap.toFixed(2)),
      detail: h3Passed
        ? `Vehicle separation ${Math.min(minVehGap, 30).toFixed(2)} m`
        : `Vehicle collision/scrape (${minVehGap.toFixed(2)} m)`,
    },
    H4_REAR_REVERSE_GUARD: {
      passed: h4Passed,
      detail: h4Passed
        ? usedReverse
          ? "Reverse pocket clear"
          : "Forward gear"
        : "Reverse forbidden under closing rear traffic",
    },
    H5_HIGHWAY_REAR_IMPACT_GUARD: {
      passed: h5Passed,
      detail: forwardRearCrash
        ? "Rear-ended by fast trailing traffic"
        : dangerousHighwayPanicBrake
          ? "Hard braking vetoed under fast rear highway traffic"
          : "Rear highway corridor safe",
    },
  };

  // Soft tactical rules S1..S5
  const sealedForward = Boolean(recognized?.hazards?.allForwardSealed);
  const pedStopRequired =
    !recognized?.hazards?.forbidHardBrake &&
    Boolean(recognized?.hazards?.pedestrianInCorridor) &&
    (recognized?.hazards?.minPedestrianDistM ?? 99) < 18.5;

  // S1: Progress (forward progress normally; sanctuary yield before active pedestrian crosswalk; reverse escape when sealed!)
  let rawS1 = 0;
  if (sealedForward) {
    rawS1 = usedReverse
      ? clamp((rolloutMetrics.reverseEscapeM ?? 0) / 5.5, -1, 1.35) +
        clamp((rolloutMetrics.headingRecoveryScore ?? 0), -0.4, 0.65)
      : -0.75;
  } else if (pedStopRequired && (action.brake ?? 0) >= 0.45 && (rolloutMetrics.endSpeedMps ?? 0) <= 3.5) {
    // Reward crisp controlled yielding right in front of an active pedestrian crossing
    rawS1 = 1.15;
  } else {
    rawS1 =
      clamp((rolloutMetrics.forwardProgressM ?? 0) / 18.0, -0.8, 1.45) +
      (usedReverse ? -0.65 : 0);
  }
  const s1 = rawS1 * 2.4;

  // S2: Clearance & curb cushion
  const minAnyGap = Math.min(minPedGap, minVehGap, rolloutMetrics.minStaticGapM ?? 99);
  const curbCushion = clamp((rolloutMetrics.minCurbMarginM ?? 1.5) / 2.2, -0.6, 1.0);
  const gapScore = clamp((Math.min(minAnyGap, 4.5) - 0.35) / 3.2, -0.8, 1.0);
  const s2 = (0.68 * gapScore + 0.32 * curbCushion) * 1.8;

  // S3: Anti-stall mobility
  const hasLegalMovingAlt = Boolean(context.hasMovingLegalAlternative);
  const stalled =
    !pedStopRequired &&
    !sealedForward &&
    (rolloutMetrics.travelDistanceM ?? 0) < 2.2 &&
    (rolloutMetrics.endSpeedMps ?? 0) < 1.5;
  const s3 = pedStopRequired && (action.brake ?? 0) >= 0.45
    ? 0.65 * 2.1
    : (stalled ? (hasLegalMovingAlt ? -1.15 : -0.25) : clamp((rolloutMetrics.travelDistanceM ?? 0) / 16.0, 0, 0.85)) * 2.1;

  // S4: Pursuit separation & open-sprint Nitro discipline
  const policeGainNorm = clamp((rolloutMetrics.policeDistanceDeltaM ?? 0) / 8.0, -1, 1);
  const nitroAvailable = (recognized?.ego?.nitroCharge ?? 0) > 0.12;
  const openSprintReady =
    nitroAvailable &&
    !recognized?.hazards?.pedestrianInCorridor &&
    !recognized?.hazards?.centerBlocked &&
    (recognized?.longRangeForwardM ?? 0) >= 42 &&
    Math.abs(action.steer ?? 0) <= 0.18;
  const nitroBonus = action.nitro
    ? openSprintReady
      ? 0.72
      : -0.75
    : 0;
  const s4 = (policeGainNorm + nitroBonus) * 1.5;

  // S5: Control smoothness & clear-lane discipline (don't swerve/brake gratuitously on a clear road)
  const steerEffort = Math.abs((action.steer ?? 0) - (recognized?.ego?.steer ?? 0));
  const roadCompletelyClear =
    !pedStopRequired &&
    !recognized?.hazards?.cutInThreat &&
    !recognized?.hazards?.centerBlocked &&
    !recognized?.hazards?.curbPinched &&
    !recognized?.hazards?.pincerActive &&
    !sealedForward;
  const gratuitousSwerve = roadCompletelyClear && Math.abs(action.steer ?? 0) > 0.12
    ? 0.55 + Math.abs(action.steer ?? 0) * 0.65
    : 0;
  const unnecessaryHardBrake =
    roadCompletelyClear && (action.brake ?? 0) > 0.35
      ? (action.brake ?? 0) * 1.15
      : 0;
  const s5 = -(0.42 * steerEffort + gratuitousSwerve + unnecessaryHardBrake) * 0.85;

  // S6: Multi-stage sequential lane stabilization & calm post-escape de-escalation
  const endHeadingErr = Math.abs(rolloutMetrics.endHeadingErrorRad ?? 0);
  const initialSpeed = recognized?.ego?.speedMps ?? rolloutMetrics.endSpeedMps ?? 0;
  const endSpeed = rolloutMetrics.endSpeedMps ?? 0;
  const lateralShiftAbs = Math.abs(rolloutMetrics.lateralShiftM ?? 0);
  const highwayDilemma =
    Boolean(recognized?.hazards?.forbidHardBrake) ||
    recognized?.situationArchetype === "HIGHWAY_WEAVE_DILEMMA";
  let rawS6 = clamp(0.35 - endHeadingErr * 1.4, -0.55, 0.35);
  if (highwayDilemma) {
    const stage1KeptSpeed = (rolloutMetrics.stage1EndSpeedMps ?? endSpeed) >= initialSpeed - 2.2 ? 0.45 : -0.45;
    const escapedLaneClean = lateralShiftAbs >= 2.2 && endHeadingErr <= 0.14 ? 0.55 : -0.25;
    const calmDeescalated =
      endSpeed <= initialSpeed - 3.8 && endSpeed >= 4.5
        ? 0.65
        : endSpeed > initialSpeed - 1.2
          ? -0.25
          : 0.1;
    rawS6 = stage1KeptSpeed + escapedLaneClean + calmDeescalated;
  } else if (sealedForward && usedReverse && (rolloutMetrics.recoveredForwardGear ?? false)) {
    rawS6 += 0.55;
  }
  const s6 = rawS6 * 1.9;

  const legal = hardViolations.length === 0;
  const hardPenalty = hardViolations.length * 25.0;
  const totalScore = Number((s1 + s2 + s3 + s4 + s5 + s6 - hardPenalty).toFixed(4));

  return {
    legal,
    hardViolations,
    hardChecks,
    softScores: {
      S1_FORWARD_OR_ESCAPE_PROGRESS: Number(s1.toFixed(3)),
      S2_CLEARANCE_AND_TTC_MARGIN: Number(s2.toFixed(3)),
      S3_ANTI_STALL_RECOVERY: Number(s3.toFixed(3)),
      S4_PURSUIT_SEPARATION_AND_LOS: Number(s4.toFixed(3)),
      S5_CONTROL_SMOOTHNESS: Number(s5.toFixed(3)),
      S6_SEQUENTIAL_STABILIZATION_AND_SAFE_CALMDOWN: Number(s6.toFixed(3)),
    },
    totalScore,
    summaryText: legal
      ? `LEGAL (${totalScore >= 0 ? "+" : ""}${totalScore.toFixed(2)})`
      : `ILLEGAL [${hardViolations.join(", ")}] (${totalScore.toFixed(2)})`,
  };
}
