import { createHash } from "node:crypto";
import {
  EmergencyInterventionFsm,
  certifyActionWithIndependentSafetyLayer,
  commandToControl,
  rearImpactBrakeCapMps2,
} from "../../src/core/emergency-intervention-fsm.js";
import { STEP } from "../../src/core/config.js";
import { KING_LONG_MICROBUS_ID } from "../../src/core/vehicle-spec.js";
import { seedVehicleMotion } from "../../src/core/vehicle.js";
import { RECOVERY_STRATEGY_CATALOG } from "../../src/reinforcement/emergency-contracts.js";
import { computeEmergencyStrategyCommand, createStrategyContext } from "../../src/reinforcement/emergency-decision-candidates.js";

const COLLISION_REASONS = new Set([
  "vehicle-collision", "vehicle-clearance-violation", "rear-end-collision", "avoidable-secondary-rear-end",
  "vru-sanctuary-violation", "heavy-vehicle-clip", "static-impact",
]);
const MINIMUM_RISK = "MINIMUM_RISK_MITIGATION";
const catalog = new Map(RECOVERY_STRATEGY_CATALOG.map((strategy) => [strategy.id, strategy]));
const baseId = (id) => id.split("~")[0];
const SCORE_PARTS = ["sequence", "prior", "value", "contingency"];
const SELECTION_TIE = 1e-5;
const OBJECTIVE_ROUNDING_LIMIT = 0.5e-4 + (SCORE_PARTS.length + 1) * 0.5e-6 + 1e-8;
const objective = ({ evaluation: e }) => Number.isFinite(e.baseScore) && SCORE_PARTS.every((key) => Number.isFinite(e.scoreParts?.[key]))
  ? (Math.round(e.baseScore * 1e6) + SCORE_PARTS.reduce((n, key) => n + Math.round(e.scoreParts[key] * 1e6), 0)) / 1e6
  : e.score;
const overlap = ({ evaluation: e }) => e.physicalOverlap ?? (
  e.hardViolations.includes("static-impact") || e.metrics.minVehicleGapM <= 0.02 ||
  (e.harm.vru > 0 && e.metrics.minVruGapM <= 0.04)
);

function isMinimumRisk(candidate) {
  if (candidate.family !== "sequence") return baseId(candidate.strategyId) === MINIMUM_RISK;
  const directional = candidate.segments.findLast((s) => Math.abs(catalog.get(baseId(s.strategyId))?.lateralOffsetM ?? 0) > 0.2);
  return baseId((directional ?? candidate.segments.at(-1)).strategyId) === MINIMUM_RISK;
}

function compareHarm(a, b) {
  const ae = a.evaluation, be = b.evaluation;
  const vruPresence = Number(ae.harm.vru > 0) - Number(be.harm.vru > 0);
  if (vruPresence) return vruPresence;
  const overlapDifference = Number(overlap(a)) - Number(overlap(b));
  if (overlapDifference) return overlapDifference;
  if (!overlap(a)) {
    const gap = (e) => Math.min(e.metrics.minVehicleGapM, e.metrics.minStaticGapM);
    const gapGain = gap(be) - gap(ae);
    return Math.abs(gapGain) > 0.015 ? gapGain : ae.cumulativeRisk - be.cumulativeRisk;
  }
  const societal = ae.harm.societal - be.harm.societal;
  return ae.harm.vru - be.harm.vru || ae.harm.tanker - be.harm.tanker ||
    (Math.abs(societal) > 0.5 ? societal : 0) ||
    Number(isMinimumRisk(b)) - Number(isMinimumRisk(a)) || ae.cumulativeRisk - be.cumulativeRisk;
}

export function rerankPlanningTrace(trace) {
  const evaluated = trace.candidates.filter((c) => c.status === "evaluated" && c.evaluation);
  if (evaluated.length === 0) return { selectedId: null, tieIds: [], tier: null, matches: false, roundedScoreTie: false };
  const hardFree = evaluated.filter((c) => c.evaluation.hardViolations.length === 0);
  const accepted = hardFree.filter((c) => c.evaluation.accepted && c.evaluation.softViolations.length === 0);
  const physical = evaluated.filter(({ evaluation: e }) => !e.hardViolations.includes("infeasible-strategy"));
  const nonCollision = physical.filter(({ evaluation: e }) => !e.hardViolations.some((reason) => COLLISION_REASONS.has(reason)));
  const tier = accepted.length ? 1 : hardFree.length ? 2 : 3;
  const pool = [accepted, hardFree, nonCollision, physical, evaluated].find((list) => list.length);
  const ordered = pool.slice().sort(tier < 3 ? (a, b) => objective(a) - objective(b) : compareHarm);
  const best = ordered[0];
  const selectedId = best.id;
  const tieIds = ordered.filter((c) => tier < 3
    ? objective(c) - objective(best) <= SELECTION_TIE + Number.EPSILON
    : compareHarm(c, best) === 0).map((c) => c.id);
  const matches = tier === trace.selectionTier && tieIds.includes(trace.selectedId);
  const inconsistentObjectives = evaluated.filter((c) => !Number.isFinite(objective(c)) || !Number.isFinite(c.evaluation.score) ||
    Math.abs(objective(c) - c.evaluation.score) > OBJECTIVE_ROUNDING_LIMIT).length;
  return {
    selectedId, tier, matches, tieIds,
    roundedScoreTie: tier < 3 && tieIds.length > 1,
    harmTie: tier === 3 && tieIds.length > 1,
    acceptedAlternativeTie: matches && trace.selectedId !== selectedId,
    inconsistentObjectives,
  };
}

// Trace serials are process-global. Keep the decision tick and referential IDs,
// but remove their unrelated process-wide allocator suffix and measured timing.
export function decisionJson(value) {
  return JSON.stringify(value, (key, field) => {
    if (["planningWallMs", "computeMs", "decisionLatencyMs"].includes(key)) return undefined;
    if (["traceId", "previousTraceId", "freshTraceId"].includes(key) && typeof field === "string")
      return field.replace(/^(pf-\d+)-\d+$/, "$1");
    return field;
  });
}

export const decisionHash = (value) => createHash("sha256").update(decisionJson(value)).digest("hex");

export function watchActorReads(world) {
  const descriptors = new Map();
  const readsByProperty = {};
  let active = 0;
  for (const key of ["actors", "actorIndex", "_actorIndex", "actorsIndex"]) {
    const original = Object.getOwnPropertyDescriptor(world, key);
    let value = world[key];
    readsByProperty[key] = 0;
    descriptors.set(key, () => {
      if (original && "value" in original) Object.defineProperty(world, key, { ...original, value });
      else if (original) Object.defineProperty(world, key, original);
      else {
        delete world[key];
        if (value !== undefined) world[key] = value;
      }
    });
    Object.defineProperty(world, key, {
      configurable: true, enumerable: original?.enumerable ?? false,
      get() {
        if (active > 0) readsByProperty[key]++;
        return original?.get ? original.get.call(this) : value;
      },
      set(next) {
        if (original?.set) original.set.call(this, next);
        else value = next;
      },
    });
  }
  return {
    readsByProperty,
    get reads() { return Object.values(readsByProperty).reduce((a, b) => a + b, 0); },
    duringPlanning(fn) {
      active++;
      try { return fn(); }
      finally { active--; }
    },
    restore() { for (const restore of descriptors.values()) restore(); },
  };
}

export const COMMAND_TOLERANCE = Object.freeze({ exact: 1e-8, logSteerRad: 0.00005, logSpeedAndDecel: 0.0005 });

function commandDifferences(expected, actual, roundedLog = false) {
  if (!expected || !actual) return ["missing-command"];
  const fields = roundedLog ? ["steer", "targetSpeed", "decelerationMps2"] : ["steer", "targetSpeed", "decelerationMps2", "gear"];
  return fields.filter((key) => {
    const a = expected[key] ?? null, b = actual[key] ?? null;
    if (a === null || b === null || key === "gear") return a !== b;
    const tolerance = (roundedLog ? key === "steer" ? COMMAND_TOLERANCE.logSteerRad : COMMAND_TOLERANCE.logSpeedAndDecel : 0) + COMMAND_TOLERANCE.exact;
    return !Number.isFinite(a) || !Number.isFinite(b) || Math.abs(a - b) > tolerance;
  });
}

function snapshotMatches(trace, ws) {
  const { ego, road } = trace.initialState;
  const fields = { x: 3, z: 3, speed: 3, heading: 4, steer: 4, width: 2, length: 2 };
  return trace.tick === ws.tick && Object.entries(fields).every(([key, decimals]) => nearRounded(ego[key], ws.ego[key], decimals)) &&
    road.known === Boolean(ws.road.known) &&
    ["leftMarginM", "rightMarginM"].every((key) => nearRounded(road[key], ws.road[key] ?? 0, 3)) &&
    nearRounded(road.referenceHeading, ws.road.referenceHeading ?? ws.ego.heading, 4);
}

function nearRounded(display, exact, decimals) {
  return Math.abs(display - exact) <= 0.5 * 10 ** -decimals + 1e-8;
}

function programMatches(selected, strategy) {
  const parts = strategy.segments ?? [{ strategy, startS: 0 }];
  const immediate = selected.segments.filter((segment) => segment.phase === "immediate");
  return strategy.family === selected.family && parts.length === immediate.length && parts.every((part, i) => {
    const observed = immediate[i];
    const lateral = strategy.segments ? part.strategy.secondOffsetM ?? part.strategy.lateralOffsetM : strategy.lateralOffsetM;
    return part.strategy.id === observed.strategyId && nearRounded(part.startS, observed.startS, 3) &&
      nearRounded(lateral ?? 0, observed.lateralTargetM, 2) &&
      (!strategy.segments || (
        nearRounded(part.params?.steerScale ?? 1, observed.steerScale, 3) &&
        nearRounded(part.params?.brakeScale ?? 1, observed.brakeScale, 3)
      ));
  });
}

/**
 * Capture the real transfer inputs only for commit ticks. Re-run the production
 * actuator/safety transfer in isolation, using an independently simulated proposal,
 * not the logged command or original controller's chosen steer/brake demands.
 */
export function withExecutionCapture(run) {
  const proto = EmergencyInterventionFsm.prototype;
  const step = proto.step, compute = proto.computeAi, assemble = proto.assemble;
  const lastProposal = new WeakMap();
  let frame = null;
  proto.step = function (packet) {
    const reset = this.proposer.reset;
    this.proposer.reset = (...args) => {
      lastProposal.delete(this);
      return reset?.apply(this.proposer, args);
    };
    try { return step.call(this, packet); }
    finally { this.proposer.reset = reset; }
  };
  proto.computeAi = function (ws, threats, human, humanPred, dt, tc) {
    frame = null;
    const authority = this.authority;
    const previousControl = authority >= 0.999
      ? this.prevOut ?? { steer: ws.ego.steerRad, aDem: ws.ego.accelMps2 ?? 0 }
      : this.prevAi ?? this.prevOut ?? { steer: ws.ego.steerRad, aDem: ws.ego.accelMps2 ?? 0 };
    const result = compute.call(this, ws, threats, human, humanPred, dt, tc);
    if (result?.proposal && result.source !== "stabilization-hold" && result.proposal.replanReason !== "calm-cruise") {
      const last = lastProposal.get(this);
      const servoDt = last === undefined ? STEP : Math.max(0.001, this.tS - last);
      lastProposal.set(this, this.tS);
      if (result.proposal.replanned) frame = { authority, previousControl, servoDt };
    }
    return result;
  };
  proto.assemble = function (ws, human, ai, dt, humanRaw, threats) {
    if (frame) Object.assign(frame, {
      ws, human, ai: { ...ai }, dt, humanRaw, threats,
      transfer: {
        cfg: this.cfg, authority: this.authority, prevOut: this.prevOut, steerLatch: this.steerLatch,
        brakeLatch: this.brakeLatch, metrics: { ...this.metrics },
      },
      assemble,
    });
    return assemble.call(this, ws, human, ai, dt, humanRaw, threats);
  };
  try { return run(() => frame); }
  finally {
    proto.step = step;
    proto.computeAi = compute;
    proto.assemble = assemble;
  }
}

export function auditFirstExecution(trace, out, execution, frame) {
  const discrepancies = [];
  const selected = trace.candidates.find((c) => c.id === trace.selectedId);
  const decision = out.decisionRecord;
  const ws = out.estimatedWorldState;
  const committed = out.parallelFutures?.commit;
  // The trace is rounded for presentation; bind it to the full-precision snapshot
  // and program delivered with that same commit (sequence trims can be sub-millimetre).
  if (!selected || !decision?.rollout?.strategyDef || !ws || !snapshotMatches(trace, ws) ||
    selected.strategyId !== decision.rollout.strategyDef.id || committed?.strategyId !== selected.strategyId ||
    committed?.traceId !== trace.traceId || !programMatches(selected, decision.rollout.strategyDef)) {
    return { matches: false, discrepancies: ["snapshot-or-program-binding"], safetyOverride: false };
  }
  if (!frame?.assemble) return { matches: false, discrepancies: [...discrepancies, "missing-actuator-transfer"], safetyOverride: false };
  const { ws: safetyWs, human, humanRaw, threats, dt, servoDt, authority, previousControl } = frame;
  const { ego } = ws;
  const strategy = decision.rollout.strategyDef;
  const context = createStrategyContext(ws, strategy, { params: decision.rollout.params });
  const probe = {
    x: ego.x, z: ego.z, heading: ego.heading, speed: ego.speed, steer: ego.steerRad, maxSpeed: ego.maxSpeedMps,
    spec: ego.spec, width: ego.width, length: ego.length, type: "vehicle",
    ...(ego.isMicrobus ? { vehicleModel: KING_LONG_MICROBUS_ID } : {}),
  };
  seedVehicleMotion(probe);
  const expectedProposal = computeEmergencyStrategyCommand(strategy, context, probe, servoDt, 0);
  discrepancies.push(...commandDifferences(expectedProposal, decision.command).map((field) => `proposal:${field}`));
  const control = commandToControl(expectedProposal, safetyWs.ego, dt);
  if (threats.rearFast && (threats.leftEscapeOk || threats.rightEscapeOk) && control.aDem < -1)
    control.aDem = Math.max(control.aDem, -rearImpactBrakeCapMps2(safetyWs, threats));
  const proposal = { ...frame.ai.proposal, control };
  const cert = frame.transfer.cfg.enableSafetyLayer === false ? null : certifyActionWithIndependentSafetyLayer(proposal, {
    worldState: safetyWs, previousControl, dt, threats, humanControl: human, authority,
  });
  const ai = { ...frame.ai, proposal, cert, control: cert?.control ?? control };
  const transfer = { ...frame.transfer, metrics: { ...frame.transfer.metrics } };
  const replay = frame.assemble.call(transfer, safetyWs, human, ai, dt, humanRaw, threats);
  discrepancies.push(...commandDifferences(replay.command, out.appliedCommand).map((field) => `applied:${field}`));
  if (execution?.traceId !== trace.traceId || execution?.tick !== committed.tick) discrepancies.push("execution-log-link");
  if (execution?.strategyId !== selected.strategyId) discrepancies.push("execution-log-program");
  if (execution?.safetyOverride !== Boolean(out.attribution?.safetyLayerOverrode)) discrepancies.push("execution-log-safety-attribution");
  discrepancies.push(...commandDifferences(replay.command, execution, true).map((field) => `execution-log:${field}`));
  return {
    matches: discrepancies.length === 0, discrepancies,
    servoDt,
    safetyOverride: Boolean(execution?.safetyOverride || cert?.attribution?.safetyLayerOverrode || ai.cert?.attribution?.safetyLayerOverrode),
    authorityBlend: out.authority < 0.999,
    actuatorConditioned: Boolean(cert?.actuatorConditioned || ai.cert?.actuatorConditioned),
  };
}
