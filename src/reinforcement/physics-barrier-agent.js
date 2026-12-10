import { STEP, clamp } from "../core/config.js";
import { PURSUIT_SCAN_TICKS } from "../signal_processing/pursuit-scanner.js";
import {
  guardDispatchAction,
  inspectBrakingBarrier,
  requireDispatchScan,
  searchKinematicSafeAction,
} from "./pursuit-shield.js";
import {
  computeBiDirectionalStoppingEnvelope,
  scanMinimumClearances,
} from "./relative-kinematics.js";

// Whatever a policy emits, the barrier sees a well-formed action. A malformed request is an
// emergency stop rather than something the shield has to interpret.
export function sanitizeBarrierAction(action) {
  const gear = action?.gear === -1 ? -1 : 1;
  const wellFormed =
    action &&
    typeof action === "object" &&
    Number.isFinite(action.steer) &&
    Number.isFinite(action.throttle) &&
    Number.isFinite(action.brake);
  if (!wellFormed) return { steer: 0, throttle: 0, brake: 1, gear };
  const clean = {
    steer: clamp(action.steer, -1, 1),
    throttle: clamp(action.throttle, 0, 1),
    brake: clamp(action.brake, 0, 1),
    gear,
  };
  if (Number.isFinite(action.nitro) && action.nitro > 0) clean.nitro = clamp(action.nitro, 0, 1);
  return clean;
}

export function evaluatePhysicsBarrier(world, candidateAction, options = null) {
  const action = sanitizeBarrierAction(candidateAction);
  const scan = requireDispatchScan(world);
  const ageTicks = Math.max(0, (world.tick ?? 0) - (scan.tick ?? 0));
  const reactionS = (ageTicks + PURSUIT_SCAN_TICKS) * STEP + 0.12;
  const envelope = computeBiDirectionalStoppingEnvelope(world.player, action, reactionS);
  const clearances = scanMinimumClearances(world.player, scan);
  const verdict = guardDispatchAction(world, action, {
    ...(options || {}),
    verdictOnly: Boolean(options?.verdictOnly),
  });
  const barrierShortfall = action.brake >= 1 ? null : inspectBrakingBarrier(world, action, options);

  return {
    viable: !verdict.reason,
    pedestrianViable: verdict.reason !== "pedestrian",
    civilianViable: verdict.reason !== "civilian",
    roadViable: verdict.reason !== "road-boundary" && verdict.reason !== "static",
    reason: verdict.reason ?? null,
    certifiedAction: verdict.action,
    envelope,
    barrierShortfall,
    minPedestrianClearM: clearances.minPedestrianClearM,
    minCivilianClearM: clearances.minCivilianClearM,
    minPoliceClearM: clearances.minPoliceClearM,
    oppositeBounceRisk: envelope.hasOppositeLaunchLobe,
  };
}

export function certifyActionWithPhysicsBarrier(world, candidateAction, options = null) {
  const action = sanitizeBarrierAction(candidateAction);
  const checked = guardDispatchAction(world, action, options);
  if (!checked.reason) {
    return {
      action: checked.action,
      intervened: false,
      reason: null,
      usedKinematicSearch: false,
    };
  }
  const searched = searchKinematicSafeAction(world, action, options);
  if (searched && !searched.reason) {
    return {
      action: searched.action,
      intervened: true,
      reason: checked.reason,
      usedKinematicSearch: true,
    };
  }
  return {
    action: checked.action,
    intervened: true,
    reason: checked.reason,
    usedKinematicSearch: false,
  };
}
