import { sampleVehicleSurface } from "../city-surfaces.js";
import { STEP, VEHICLE, clamp } from "../config.js";
import { playerVehicleDimensions } from "../vehicle-spec.js";

const LEGACY_SHIELD_BRAKE_MPS2 = 6;
const SHIELD_STOP_MARGIN_M = 0.4;

function availableBraking(world, player, baseBraking) {
  const spec = player.spec;
  if (spec?.realisticDynamics !== true) return baseBraking;
  const surface = world.terrain ? sampleVehicleSurface(world.terrain, player) : null;
  const gripScale = clamp(surface?.gripMultiplier ?? 1, 0.3, 1.2);
  const grip = Number.isFinite(spec.tireGripMps2) && spec.tireGripMps2 > 0
    ? spec.tireGripMps2 : surface ? 8 : Infinity;
  // Downhill gravity reduces braking; don't rely on uphill or drag assistance.
  const downhill = -9.81 * clamp(surface?.gradeSin ?? 0, -0.35, 0);
  return Math.min(baseBraking, grip * gripScale) - downhill;
}

// The last word on a plan: nothing the planner chose may outrun the distance left before a contact it
// could not steer out of (a solid pole, a walker on the roadway, a car, or the legal road edge).
function stoppingEnvelope(world, player, strategy, plan, speed) {
  if (!strategy.enforceStoppingEnvelope || !(plan.contactT < strategy.imminentContactS)) return Infinity;
  const stopMarginM = plan.threat?.kind === "pedestrian"
    ? (strategy.shieldPedestrianStopMarginM ?? strategy.shieldStopMarginM ?? SHIELD_STOP_MARGIN_M)
    : (strategy.shieldStopMarginM ?? SHIELD_STOP_MARGIN_M);
  const room = Math.max(0, speed * plan.contactT - stopMarginM);
  if (world.config?.cityIntegrity !== "city-integrity-v1") return Math.sqrt(2 * LEGACY_SHIELD_BRAKE_MPS2 * room);
  if (room <= speed * STEP) return 0;
  const baseBraking = player.spec?.braking ?? VEHICLE.braking;
  const braking = availableBraking(world, player, baseBraking);
  if (!Number.isFinite(braking) || braking <= 0) return 0;
  // Trapezoidal integration of the final clamped step can overshoot the continuous stop by a·dt²/8.
  const budgetM = room - baseBraking * STEP ** 2 / 8;
  if (budgetM <= speed * STEP) return 0;
  // Reserve one control step at the faster of the current and admitted speeds.
  const stepSpeed = braking * STEP;
  return Math.min(Math.sqrt(2 * braking * (budgetM - speed * STEP)),
    Math.sqrt(stepSpeed ** 2 + 2 * braking * budgetM) - stepSpeed);
}

// A car passing alongside that is not drifting into the lane is never grounds for an emergency stop.
function reportedReaction(plan) {
  if (plan.reaction === "emergency-brake" && plan.threat?.passing) return "defensive-yield";
  return plan.reaction;
}

export function applySafetyShield(world, player, perception, plan, strategy) {
  const dims = playerVehicleDimensions(player);
  if (plan.transparent) {
    return {
      steer: plan.steer, targetSpeed: plan.targetSpeed, reason: plan.baseReason ?? "driving", blockedBy: null,
      usePlannedPath: true,
      defensiveState: { reaction: "cruising", enabled: true, offsetM: 0, speedFactor: 1, dims },
    };
  }
  const reaction = reportedReaction(plan);
  const speed = Math.max(player.speed ?? 0, 0);
  const targetSpeed = Math.max(0, Math.min(plan.targetSpeed, stoppingEnvelope(world, player, strategy, plan, speed)));
  const quiet = reaction === "cruising";
  return {
    steer: plan.steer,
    targetSpeed,
    reason: quiet ? plan.baseReason ?? "driving" : reaction,
    blockedBy: quiet ? null : plan.threat?.id ?? null,
    usePlannedPath: !(reaction === "evasive-shift" || reaction === "accident-bypass" || plan.shifted || plan.displacedHold),
    defensiveState: {
      reaction, enabled: true, offsetM: plan.offset, speedFactor: plan.factor,
      threatId: plan.threat?.id ?? null, threatKind: plan.threat?.kind ?? null,
      ttcS: plan.ttcS ?? null, minClearanceM: plan.minClearanceM ?? null, dims,
    },
  };
}
