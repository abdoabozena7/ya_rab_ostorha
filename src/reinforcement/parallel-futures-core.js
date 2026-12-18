/**
 * Parallel Futures core kit (parallel-futures-v1).
 *
 * Shared, deterministic building blocks for the competing adaptive search engines:
 *  - situation complexity and exploration budget (futures, depth, modelled planning latency);
 *  - learned guidance: temporal GRU actor-critic prior / value / trims and the optional Futures Prior
 *    Network (expert iteration), combined into one proposal prior;
 *  - candidate futures: catalogue programs, parameterised variants and multi-segment sequences
 *    (plant-level `family: "sequence"` programs, executed identically in prediction and control);
 *  - evaluation on the real plant against the predictive world model, prefix feasibility pruning,
 *    per-scenario risk statistics (prediction uncertainty) and contingency values;
 *  - selection through the emergency planner's tiered objective, the uniform decision record and the
 *    replayable planning trace (parallel-futures-contracts.js).
 *
 * Every future is an isolated rollout from ONE estimated snapshot (legal sensors + odometry + map);
 * nothing here touches World actors. Search engines decide which futures to evaluate and when to stop.
 */

import { clamp } from "../core/config.js";
import { angleDelta } from "../core/geometry.js";
import { OBSERVATION_PROVENANCE, RECOVERY_STRATEGY_CATALOG } from "./emergency-contracts.js";
import {
  DEFAULT_STEP_DT,
  EMERGENCY_BRAKING_STRATEGY_INDEX,
  HUMAN_CONTINUE_STRATEGY,
  MAINTAIN_STRATEGY_INDEX,
  MINIMUM_RISK_STRATEGY_INDEX,
  PHASE_BOUNDS_S,
  REVERSE_STRATEGY_INDEX,
  SEQUENCE_FAMILY,
  STRATEGY_COUNT,
  STRATEGY_INTRUSIVENESS,
  createSequenceStrategy,
  decisionFromPlan,
  invokeTemporalPolicy,
  mappedPolicyContext,
  prefixFeasibilityCheck,
  projectObservationAtTail,
  resolveStrategy,
  rolloutCandidateStrategy,
  selectBestRollout,
  strategySelectionScore,
} from "./emergency-decision-candidates.js";
import {
  PARALLEL_FUTURES_VERSION,
  PF_TRACE_SAMPLE_S,
  PF_TRACE_SCHEMA,
  PF_UNCERTAINTY_THRESHOLDS,
  classifyCandidateVerdict,
  pfRound,
  uncertaintyLabel,
} from "./parallel-futures-contracts.js";

const isNum = Number.isFinite;
const fin = (v, d = 0) => (isNum(v) ? v : d);
const sat01 = (v) => (isNum(v) ? (v < 0 ? 0 : v > 1 ? 1 : v) : 0);

export const PF_ARCHITECTURE_ID = "parallel-futures-adaptive";

/**
 * Defaults. Budget levels and the modelled cost were calibrated on development seeds only
 * (71001-71999); evaluation seeds never tune them. `fixedFutures` switches to fixed-count ablations.
 */
export const PF_DEFAULT_CONFIG = Object.freeze({
  predictor: "learned",
  maxAlternateParticipants: 4,
  // Modelled planning cost (deterministic; reported next to measured wall time). Calibrated on development
  // frames: ~0.22 ms + 0.06 ms per tracked participant/occlusion zone per full rollout, plus the GRU
  // guidance, selection, no-intervention counterfactual bookkeeping and trace construction overhead. A critic
  // tail value runs the mirror-equivariant GRU twice (~0.75 ms; regression over sequential decisions gave
  // ~3.2-3.5 rollout units per value call); `valueCallReserve` calls are kept inside the deadline.
  costModel: Object.freeze({ overheadMs: 2.2, rolloutBaseMs: 0.22, rolloutPerParticipantMs: 0.06, prefixMs: 0.05, valueMs: 0.75 }),
  valueCallReserve: 3,
  deadlineMs: 1000 / 60,
  budgets: Object.freeze({
    simple: Object.freeze({ min: 2, initial: 3, max: 5 }),
    moderate: Object.freeze({ min: 3, initial: 5, max: 12 }),
    complex: Object.freeze({ min: 6, initial: 8, max: 22 }),
    extreme: Object.freeze({ min: 8, initial: 10, max: 30 }),
  }),
  uncertaintyBonusFutures: 4,
  diversityBonusFutures: 2,
  branching: Object.freeze({ minSpread: PF_UNCERTAINTY_THRESHOLDS.uncertainSpread, branchTimesS: Object.freeze([0.45, 0.65]), maxBranchesPerTrunk: 3 }),
  prefixHorizonS: 0.6,
  fixedFutures: null,
  learning: Object.freeze({ useRlPrior: true, useLearnedPrior: true, useValue: true, useDepthHead: true, selectionTerms: true }),
  priorWeight: 0.03,
  // The prior is a selection tie-breaker, never a risk override: the penalty is capped at priorWeight * priorLogCap.
  priorLogCap: 1,
  // Weight of the PPO policy prior in the proposal mixture when the Futures Prior Network is loaded. The
  // network already receives the PPO probabilities as input features; on development seeds its own prior
  // matched the large-budget reference better than the 0.4/0.6 mixture (see docs/PARALLEL_FUTURES.md).
  rlPriorMix: 0,
  valueWeight: 0.05,
  traceParticipantCandidates: 6,
  traceParticipantsPerCandidate: 6,
  // Optional periodic re-observation of a committed Parallel Futures plan (s); null keeps trigger-only replanning.
  // 0.25 s (4 Hz) re-plans from the latest legal estimate so that a betrayed promise is answered without
  // waiting for an imminent-violation trigger; calibrated on development seeds only.
  periodicReplanS: 0.25,
});

export function resolvePfConfig(overrides = {}) {
  const base = PF_DEFAULT_CONFIG;
  return {
    ...base,
    ...overrides,
    costModel: { ...base.costModel, ...(overrides.costModel ?? {}) },
    budgets: { ...base.budgets, ...(overrides.budgets ?? {}) },
    branching: { ...base.branching, ...(overrides.branching ?? {}) },
    learning: { ...base.learning, ...(overrides.learning ?? {}) },
  };
}

// ----------------------------------------------------------------------------------------------
// Situation complexity and budget
// ----------------------------------------------------------------------------------------------

const DIRECTION_OF_INDEX = Object.freeze(
  RECOVERY_STRATEGY_CATALOG.map((s) => {
    if (s.family === "reverse") return "reverse";
    if (s.family === "minimum-risk") return "min-risk";
    const lat = s.lateralOffsetM ?? 0;
    if (lat > 0.2) return "left";
    if (lat < -0.2) return "right";
    if (s.family === "brake") return "brake";
    if (s.family === "decelerate") return "decelerate";
    return "maintain";
  }),
);

/** Coarse manoeuvre direction class of a strategy or sequence (used for coverage and diversity). */
export function directionClass(strategyRef) {
  const s = resolveStrategy(strategyRef);
  if (!s) return "maintain";
  if (s.family === SEQUENCE_FAMILY) {
    const lat = s.lateralOffsetM ?? 0;
    if (lat > 0.2) return "left";
    if (lat < -0.2) return "right";
    const last = s.segments[s.segments.length - 1].strategy;
    return DIRECTION_OF_INDEX[last.index] ?? "maintain";
  }
  if (Number.isInteger(s.index) && s.index >= 0 && s.variantOf == null && s.lateralOffsetM === RECOVERY_STRATEGY_CATALOG[s.index]?.lateralOffsetM) {
    return DIRECTION_OF_INDEX[s.index];
  }
  const lat = s.lateralOffsetM ?? 0;
  if (lat > 0.2) return "left";
  if (lat < -0.2) return "right";
  return DIRECTION_OF_INDEX[s.variantOf ?? s.index] ?? "maintain";
}

function corridorMap(ws) {
  const m = Object.create(null);
  for (const c of ws.corridors ?? []) m[c.id] = c;
  return m;
}

/**
 * Deterministic complexity assessment of an estimated snapshot (no actor access).
 * score in [0, 1]; level simple | moderate | complex | extreme.
 */
export function assessSituationComplexity(worldState) {
  const hz = worldState.hazards ?? {};
  const ego = worldState.ego;
  const road = worldState.road ?? {};
  const parts = worldState.participants ?? [];
  const byId = corridorMap(worldState);
  let interacting = 0;
  let multiModal = 0;
  let vru = 0;
  let heavy = 0;
  let posStdSum = 0;
  for (const p of parts) {
    const fwd = fin(p.relForwardM);
    const right = fin(p.relRightM);
    const near = Math.abs(fwd) < 45 && Math.abs(right) < 9;
    const closing = fin(p.ttcS, 6) < 6;
    if (!(near && (closing || (Math.abs(fwd) < 30 && Math.abs(right) < 6)))) continue;
    interacting++;
    posStdSum += fin(p.positionStdM, 0.3);
    if (p.kind === "pedestrian" || p.isVru) vru++;
    if (p.isHeavyVehicle) heavy++;
    // Adjacent moving vehicles and in-path leads have plausible alternative behaviours (cut-in / brake).
    const moving = fin(p.speed) > 1.5;
    if (p.kind !== "pedestrian" && moving && ((Math.abs(right) > 1.4 && Math.abs(right) < 6.5) || (fwd > 2 && Math.abs(right) <= 1.6))) multiModal++;
  }
  const occlusion = (worldState.occlusionZones ?? []).filter((z) => fin(z.phantomEntryProb) >= 0.12).length;
  const hazardFlags = [
    fin(hz.frontTtcS, 6) < 3.5,
    fin(hz.rearTtcS, 6) < 3.0,
    Boolean(hz.cutInThreat),
    Boolean(hz.vruInPath),
    Boolean(hz.centerBlocked),
    fin(hz.heavyVehicleProximity) > 0.4,
    occlusion > 0,
    Boolean(hz.driverWeaveConflict),
    Boolean(hz.curbPinched),
    Boolean(hz.pincerActive),
    Boolean(hz.allForwardSealed),
    fin(hz.rearLaneClosingMps) > 2.0,
  ];
  const hazardCount = hazardFlags.reduce((n, f) => n + (f ? 1 : 0), 0);
  const minTtc = Math.min(
    fin(hz.frontTtcS, 6),
    fin(hz.rearTtcS, 6) * 1.2,
    hz.cutInThreat ? fin(hz.cutInTtcS, 6) : 6,
    hz.driverWeaveConflict ? fin(hz.driverProjectedTtcS, 6) : 6,
    6,
  );
  const urgency = sat01((3.2 - minTtc) / 2.6);
  const sensorUnc = fin(worldState.sensorHealth?.overallUncertainty);
  const trackUnc = interacting ? sat01(posStdSum / interacting / 1.5) : 0;
  const uncertainty = sat01(Math.max(sensorUnc, trackUnc, worldState.sensorHealth?.dropoutActive ? 0.6 : 0, occlusion ? 0.35 : 0));
  const modeAmbiguity = interacting ? sat01(multiModal / Math.max(2, interacting)) : 0;
  let feasibleDirections = 1; // braking in lane is always physically available
  const curb = 1.18 + 0.9 * Math.max(0, 1 - Math.min(1, fin(worldState.surface?.gripFactor, 1)));
  const leftRoom = road.known ? fin(road.leftMarginM) - curb : 6;
  const rightRoom = road.known ? fin(road.rightMarginM) - curb : 6;
  if (leftRoom > 1.6 && (byId.SLIGHT_LEFT?.passable || byId.MID_LEFT?.passable || byId.HARD_LEFT?.passable)) feasibleDirections++;
  if (rightRoom > 1.6 && (byId.SLIGHT_RIGHT?.passable || byId.MID_RIGHT?.passable || byId.HARD_RIGHT?.passable)) feasibleDirections++;
  if (byId.CENTER?.passable) feasibleDirections++;
  const diversity = sat01((feasibleDirections - 1) / 3);
  const score = sat01(
    0.3 * Math.min(1, hazardCount / 4) +
      0.18 * Math.min(1, interacting / 6) +
      0.17 * uncertainty +
      0.15 * modeAmbiguity +
      0.1 * diversity +
      0.1 * urgency,
  );
  const level = score < 0.2 ? "simple" : score < 0.4 ? "moderate" : score < 0.62 ? "complex" : "extreme";
  return {
    score: pfRound(score, 4),
    level,
    hazardCount,
    interactingParticipants: interacting,
    vruCount: vru,
    heavyCount: heavy,
    occludedZones: occlusion,
    urgency: pfRound(urgency, 4),
    minTtcS: pfRound(minTtc, 3),
    timeAvailableS: pfRound(minTtc, 3),
    uncertainty: pfRound(uncertainty, 4),
    modeAmbiguity: pfRound(modeAmbiguity, 4),
    feasibleDirections,
    diversity: pfRound(diversity, 4),
    participantCount: parts.length,
  };
}

/** Deterministic modelled cost (ms) of one full rollout for this snapshot. */
export function modeledRolloutMs(worldState, config = PF_DEFAULT_CONFIG) {
  const n = Math.min(12, (worldState.participants ?? []).length + (worldState.occlusionZones ?? []).length);
  return config.costModel.rolloutBaseMs + config.costModel.rolloutPerParticipantMs * n;
}

/**
 * Exploration budget for one decision: futures to evaluate (min / initial / max), maximum branching
 * depth and the modelled-latency budget that keeps planning inside the decision deadline.
 * Complexity, uncertainty and action diversity raise the cap; the per-tick deadline (available
 * computation) bounds it; urgency is returned as `satisficeRisk` for the engines' stopping rules — under
 * time pressure an acceptable plan is enough, with time to spare the search keeps improving quality.
 */
export function computeExplorationBudget(complexity, worldState, config = PF_DEFAULT_CONFIG) {
  const perRollout = modeledRolloutMs(worldState, config);
  const reserveMs = config.costModel.overheadMs + perRollout; // overhead + the no-intervention counterfactual
  const deadlineMs = isNum(config.availableComputeMs) ? Math.min(config.deadlineMs, config.availableComputeMs) : config.deadlineMs;
  const valueReserveMs = config.learning?.useValue === false ? 0 : Math.max(0, fin(config.valueCallReserve, 0)) * config.costModel.valueMs;
  const affordable = Math.max(2, Math.floor((deadlineMs - reserveMs - valueReserveMs) / perRollout));
  const satisficeRisk = 0.02 + 0.1 * sat01(complexity.urgency);
  if (Number.isInteger(config.fixedFutures) && config.fixedFutures > 0) {
    const n = config.fixedFutures;
    return {
      fixed: true,
      minFutures: n,
      initialFutures: n,
      maxFutures: n,
      maxDepth: 1,
      branchingAllowed: false,
      deadlineMs,
      // Fixed-count comparison: room for exactly n evaluations (each with a prefix check and a value call).
      workBudgetMs: Math.max(deadlineMs, reserveMs + n * (perRollout + config.costModel.prefixMs + config.costModel.valueMs)),
      modeledRolloutMs: perRollout,
      affordableFutures: affordable,
      satisficeRisk,
    };
  }
  const base = config.budgets[complexity.level] ?? config.budgets.moderate;
  let max = base.max;
  if (complexity.uncertainty > 0.35 || complexity.modeAmbiguity > 0.3) max += config.uncertaintyBonusFutures;
  if (complexity.diversity >= 0.66) max += config.diversityBonusFutures;
  // Available computation always bounds the budget, including the minimum (never plan past the deadline).
  max = Math.min(Math.max(base.min, max), affordable);
  const initial = Math.min(base.initial, max);
  const branchingAllowed =
    (complexity.level === "complex" || complexity.level === "extreme") &&
    (complexity.modeAmbiguity > 0.2 || complexity.uncertainty > 0.3 || complexity.hazardCount >= 3) &&
    max >= base.min + 3;
  return {
    fixed: false,
    minFutures: Math.min(base.min, max),
    initialFutures: initial,
    maxFutures: max,
    maxDepth: branchingAllowed ? 2 : 1,
    branchingAllowed,
    deadlineMs,
    workBudgetMs: deadlineMs,
    modeledRolloutMs: perRollout,
    affordableFutures: affordable,
    satisficeRisk,
  };
}

// ----------------------------------------------------------------------------------------------
// Learned guidance (RL)
// ----------------------------------------------------------------------------------------------

function entropyOf(p) {
  if (!p) return null;
  let h = 0;
  for (let i = 0; i < p.length; i++) if (p[i] > 0) h -= p[i] * Math.log(p[i]);
  return h;
}

/**
 * Temporal GRU actor-critic guidance for this decision (called once per decision; the recurrent memory
 * advances once per control tick exactly as in the hybrid planners).
 */
export function temporalPolicyGuidance(worldState, context = {}) {
  if (!context.temporalPolicy) return { available: false, probs: null, value: null, trims: null, topIndex: null, entropy: null, pc: null };
  const pc = mappedPolicyContext(worldState, context);
  const probs = pc.current?.probs ? Float64Array.from(pc.current.probs) : null;
  let top = null;
  if (probs) {
    top = 0;
    for (let i = 1; i < probs.length; i++) if (probs[i] > probs[top]) top = i;
  }
  return {
    available: Boolean(pc.current),
    probs,
    value: isNum(pc.current?.value) ? pc.current.value : null,
    trims: pc.current?.continuousTrim ?? null,
    topIndex: top,
    entropy: entropyOf(probs),
    pc,
  };
}

export const PF_PRIOR_FEATURE_DIM = 48 + 12 + STRATEGY_COUNT + 1;

/** Input features of the Futures Prior Network (shared by training and inference). */
export function buildFuturesPriorFeatures(worldState, complexity, gru, out = new Float32Array(PF_PRIOR_FEATURE_DIM)) {
  out.fill(0);
  const obs = worldState.observationVector;
  if (obs) for (let i = 0; i < 48 && i < obs.length; i++) out[i] = clamp(fin(obs[i]), -1, 1);
  let o = 48;
  out[o++] = complexity.score;
  out[o++] = Math.min(1, complexity.hazardCount / 6);
  out[o++] = Math.min(1, complexity.interactingParticipants / 8);
  out[o++] = Math.min(1, complexity.vruCount / 3);
  out[o++] = Math.min(1, complexity.heavyCount / 2);
  out[o++] = Math.min(1, complexity.occludedZones / 3);
  out[o++] = complexity.urgency;
  out[o++] = Math.min(1, complexity.timeAvailableS / 6);
  out[o++] = complexity.uncertainty;
  out[o++] = complexity.modeAmbiguity;
  out[o++] = complexity.diversity;
  out[o++] = Math.min(1, complexity.participantCount / 12);
  for (let i = 0; i < STRATEGY_COUNT; i++) out[o++] = gru?.probs ? gru.probs[i] : 1 / STRATEGY_COUNT;
  out[o++] = gru?.value !== null && gru?.value !== undefined ? clamp(gru.value / 50, -1, 1) : 0;
  return out;
}

/** Futures Prior Network guidance: { probs, value, deepSearchProb } or null when unavailable/disabled. */
export function futuresPriorGuidance(worldState, complexity, gru, context = {}, config = PF_DEFAULT_CONFIG) {
  const net = context.futuresPrior;
  if (!net || config.learning.useLearnedPrior === false || typeof net.infer !== "function") return null;
  const res = net.infer(buildFuturesPriorFeatures(worldState, complexity, gru));
  if (!res || !res.probs || res.probs.length !== STRATEGY_COUNT) return null;
  return {
    probs: Float64Array.from(res.probs),
    value: isNum(res.value) ? res.value : null,
    deepSearchProb: isNum(res.deepSearchProb) ? sat01(res.deepSearchProb) : null,
    source: net.id ?? "futures-prior-net",
  };
}

/**
 * Proposal prior over the 15 catalogue strategies. Uniform when every learned component is disabled
 * (the non-learned planning baseline). With the Futures Prior Network loaded its distribution leads
 * (blended with `rlPriorMix` of the PPO policy prior); without it the PPO policy prior is used alone.
 */
export function combineProposalPrior(gru, learned, config = PF_DEFAULT_CONFIG) {
  const useLearned = config.learning.useLearnedPrior !== false && learned?.probs;
  const mix = useLearned ? clamp(fin(config.rlPriorMix, 0), 0, 1) : 1;
  const useRl = config.learning.useRlPrior !== false && gru?.probs && mix > 0;
  const out = new Float64Array(STRATEGY_COUNT);
  if (!useRl && !useLearned) {
    out.fill(1 / STRATEGY_COUNT);
    return { probs: out, source: "uniform", entropy: entropyOf(out) };
  }
  const wRl = useRl ? (useLearned ? mix : 1) : 0;
  const wL = useLearned ? 1 - wRl : 0;
  let sum = 0;
  for (let i = 0; i < STRATEGY_COUNT; i++) {
    out[i] = 0.02 / STRATEGY_COUNT + wRl * (useRl ? gru.probs[i] : 0) + wL * (useLearned ? learned.probs[i] : 0);
    sum += out[i];
  }
  for (let i = 0; i < STRATEGY_COUNT; i++) out[i] /= sum;
  return { probs: out, source: useRl && useLearned ? "gru+futures-prior" : useRl ? "gru-ppo" : "futures-prior", entropy: entropyOf(out) };
}

// ----------------------------------------------------------------------------------------------
// Candidate futures
// ----------------------------------------------------------------------------------------------

let _seqCounter = 0;

/** Internal future record; engines create them through these helpers only. */
export function createFuture(strategy, meta = {}) {
  const s = resolveStrategy(strategy);
  if (!s) throw new TypeError(`Unknown strategy for future: ${String(strategy)}`);
  return {
    id: meta.id ?? null,
    parentId: meta.parentId ?? null,
    depth: meta.depth ?? (meta.parentId ? 1 : 0),
    origin: meta.origin ?? "coverage",
    strategy: s,
    params: meta.params ? { ...meta.params } : {},
    prior: isNum(meta.prior) ? meta.prior : null,
    priority: isNum(meta.priority) ? meta.priority : 0,
    status: "pending",
    pruneReason: null,
    evaluationOrder: null,
    rollout: null,
    prefix: null,
    rlValue: null,
    contingency: null,
    branchTimeS: isNum(meta.branchTimeS) ? meta.branchTimeS : null,
    note: meta.note ?? null,
  };
}

/** Catalogue strategy (complete 3-phase recovery program). */
export function catalogFuture(index, meta = {}) {
  return createFuture(RECOVERY_STRATEGY_CATALOG[index], meta);
}

/**
 * Parameterised variant of a catalogue program: lateral target shift (m) and/or controller scales.
 * Lateral shifts keep the target on the same side and inside the road (the plant clamps further).
 */
export function variantFuture(index, { lateralDeltaM = 0, steerScale = 1, brakeScale = 1 } = {}, meta = {}) {
  const base = RECOVERY_STRATEGY_CATALOG[index];
  const lat = fin(base.lateralOffsetM);
  const side = Math.sign(lat);
  const newLat = Math.abs(lat) > 0.2 ? side * Math.max(0.8, Math.abs(lat) + side * side * lateralDeltaM) : lat;
  const tag = `${lateralDeltaM ? `lat${lateralDeltaM > 0 ? "+" : ""}${pfRound(lateralDeltaM, 2)}` : ""}${steerScale !== 1 ? `s${pfRound(steerScale, 2)}` : ""}${brakeScale !== 1 ? `b${pfRound(brakeScale, 2)}` : ""}` || "base";
  const strategy = { ...base, lateralOffsetM: newLat, variantOf: base.index, id: `${base.id}~${tag}` };
  const params = {};
  if (steerScale !== 1) params.steerScale = steerScale;
  if (brakeScale !== 1) params.brakeScale = brakeScale;
  return createFuture(strategy, { origin: "refine", ...meta, params: { ...params, ...(meta.params ?? {}) } });
}

/** Multi-segment program: [{ index|strategy, startS, params }] (first startS must be 0). */
export function sequenceFuture(segments, meta = {}) {
  const strategy = createSequenceStrategy(
    segments.map((s) => ({ strategy: s.strategy ?? RECOVERY_STRATEGY_CATALOG[s.index], startS: s.startS, params: s.params ?? {} })),
    { id: meta.programId },
  );
  return createFuture(strategy, { origin: "sample", ...meta });
}

/**
 * Contingency continuations of a trunk program: keep the trunk's first `branchTimeS` seconds and then
 * continue with each continuation strategy. All futures still start from the same snapshot.
 */
export function branchFutures(trunk, branchTimeS, continuationIndices, meta = {}) {
  const trunkStrategy = trunk.strategy;
  const head = trunkStrategy.family === SEQUENCE_FAMILY ? trunkStrategy.segments[0].strategy : trunkStrategy;
  const headParams = trunkStrategy.family === SEQUENCE_FAMILY ? trunkStrategy.segments[0].params : trunk.params;
  const out = [];
  for (const idx of continuationIndices) {
    const cont = RECOVERY_STRATEGY_CATALOG[idx];
    if (!cont) continue;
    try {
      const f = sequenceFuture(
        [
          { strategy: head, startS: 0, params: headParams },
          { strategy: cont, startS: branchTimeS, params: {} },
        ],
        { origin: "branch", parentId: trunk.id, depth: (trunk.depth ?? 0) + 1, branchTimeS, ...meta },
      );
      out.push(f);
    } catch {
      // invalid combination (e.g. sequence of sequences) is simply not proposed
    }
  }
  return out;
}

/** Stable short id for a new future within one search. */
export function assignFutureId(future, state) {
  if (future.id) return future.id;
  state.nextId = (state.nextId ?? 0) + 1;
  future.id = future.parentId ? `${future.parentId}.${state.nextId}` : `F${String(state.nextId).padStart(2, "0")}`;
  return future.id;
}

// ----------------------------------------------------------------------------------------------
// Evaluation
// ----------------------------------------------------------------------------------------------

function scenarioStatistics(rollout) {
  const risk = rollout?._scenarioRisk;
  const w = rollout?._scenarioWeights;
  const pred = rollout?._pred;
  if (!risk || !w || !pred) return { std: 0, min: rollout?.cumulativeRisk ?? 0, max: rollout?.cumulativeRisk ?? 0, spread: 0, count: 0, worstScenarioId: null, contactInSomeScenario: false };
  let mean = 0;
  let wSum = 0;
  let min = Infinity;
  let max = -Infinity;
  let worst = null;
  let count = 0;
  for (let s = 0; s < risk.length; s++) {
    if (pred.scenarios[s]?.phantom) continue;
    count++;
    mean += w[s] * risk[s];
    wSum += w[s];
    if (risk[s] < min) min = risk[s];
    if (risk[s] > max) {
      max = risk[s];
      worst = pred.scenarios[s]?.id ?? null;
    }
  }
  if (!count) return { std: 0, min: rollout.cumulativeRisk, max: rollout.cumulativeRisk, spread: 0, count: 0, worstScenarioId: null, contactInSomeScenario: false };
  mean /= Math.max(1e-9, wSum);
  let varSum = 0;
  for (let s = 0; s < risk.length; s++) {
    if (pred.scenarios[s]?.phantom) continue;
    varSum += w[s] * (risk[s] - mean) ** 2;
  }
  const std = Math.sqrt(varSum / Math.max(1e-9, wSum));
  return {
    std,
    min,
    max,
    spread: max - min,
    count,
    worstScenarioId: worst,
    // A likely alternative scenario predicts (near) contact while the nominal one does not.
    contactInSomeScenario: max >= 0.85 && rollout.hardViolations.length === 0,
  };
}

/**
 * Evaluator bound to one snapshot. Engines call evaluate()/prefix() and read the incumbent.
 * All accounting (futures, prefix checks, modelled latency) is deterministic.
 */
export function createFuturesEvaluator(worldState, context = {}, config = PF_DEFAULT_CONFIG, budget = null) {
  const perRollout = modeledRolloutMs(worldState, config);
  const evalOptions = {
    predictor: config.predictor === "learned" && context.residualModel ? "learned" : "probabilistic",
    residualModel: config.predictor === "learned" ? (context.residualModel ?? null) : null,
    includeTrajectory: true,
    predictorOptions: { maxAlternateParticipants: config.maxAlternateParticipants },
    allowGroundTruthOracle: context.allowGroundTruthOracle === true,
  };
  const scoreOpts = { egoSpeedMps: worldState.ego.speed, previousStrategyIndex: context.previousStrategyIndex };
  const state = {
    evaluated: [],
    order: 0,
    prefixChecks: 0,
    valueCalls: 0,
    modeledMs: config.costModel.overheadMs,
    incumbent: null,
    incumbentScore: Infinity,
    humanContinue: null,
    nextId: 0,
  };
  const ev = {
    worldState,
    config,
    budget,
    evalOptions,
    state,
    get usedFutures() {
      return state.evaluated.length;
    },
    get modeledLatencyMs() {
      return state.modeledMs;
    },
    get incumbent() {
      return state.incumbent;
    },
    /** True when no further full evaluation fits the futures or modelled-latency budget. */
    exhausted() {
      if (!budget) return false;
      const reserve = state.humanContinue ? 0 : perRollout; // the no-intervention counterfactual still to come
      return state.evaluated.length >= budget.maxFutures || state.modeledMs + perRollout + reserve > budget.workBudgetMs + 1e-9;
    },
    assignId(future) {
      return assignFutureId(future, state);
    },
    /** Full plant + world-model evaluation of one future. */
    evaluate(future) {
      if (future.status === "evaluated") return future.rollout;
      if (budget && state.evaluated.length >= budget.maxFutures) throw new Error("Parallel Futures budget exceeded");
      assignFutureId(future, state);
      const r = rolloutCandidateStrategy(worldState, future.strategy, { ...evalOptions, params: future.params });
      r.params = future.params;
      future.rollout = r;
      future.status = "evaluated";
      future.evaluationOrder = state.order++;
      future.scenarioStats = scenarioStatistics(r);
      state.evaluated.push(future);
      state.modeledMs += perRollout;
      const score = strategySelectionScore(r, scoreOpts);
      future.baseScore = score;
      const better =
        !state.incumbent ||
        (r.hardViolations.length === 0 && state.incumbent.rollout.hardViolations.length > 0) ||
        ((r.hardViolations.length === 0) === (state.incumbent.rollout.hardViolations.length === 0) && score < state.incumbentScore);
      if (better) {
        state.incumbent = future;
        state.incumbentScore = score;
      }
      return r;
    },
    /** Cheap ego-only prefix check (static impact, road departure, certain early overlap). */
    prefix(future) {
      assignFutureId(future, state);
      state.prefixChecks++;
      state.modeledMs += config.costModel.prefixMs;
      future.prefix = prefixFeasibilityCheck(worldState, future.strategy, { params: future.params, horizonS: config.prefixHorizonS });
      return future.prefix;
    },
    /**
     * Dominance pruning: only once an incumbent without hard violations exists can a future whose
     * prefix already guarantees a hard violation never be selected (tiered objective). With
     * `allowLikely`, a confident constant-velocity early overlap is also pruned (labelled as dominated).
     */
    pruneIfDominated(future, { allowLikely = false } = {}) {
      if (!future.prefix) this.prefix(future);
      const p = future.prefix;
      const safeIncumbent = state.incumbent && state.incumbent.rollout.hardViolations.length === 0;
      if (!safeIncumbent) return false;
      if (p.guaranteedHardViolation) {
        future.status = "pruned-prefix";
        future.pruneReason = `prefix-${p.reasons.filter((r) => r !== "constant-velocity-early-overlap").join("+")}`;
        return true;
      }
      if (allowLikely && p.likelyHardViolation) {
        future.status = "pruned-dominated";
        future.pruneReason = `prefix-constant-velocity-overlap-${p.overlapTrackId}`;
        return true;
      }
      return false;
    },
    markDominated(future, reason) {
      assignFutureId(future, state);
      future.status = "pruned-dominated";
      future.pruneReason = reason;
    },
    /** Counterfactual of not intervening (driver continues); separate from candidate futures. */
    humanContinue() {
      if (!state.humanContinue) {
        state.humanContinue = rolloutCandidateStrategy(worldState, HUMAN_CONTINUE_STRATEGY, { ...evalOptions, includeTrajectory: true });
        state.modeledMs += perRollout;
      }
      return state.humanContinue;
    },
    /**
     * RL critic value at the rollout tail (long-term recovery value beyond the horizon). Charged against the
     * work budget (skipped when it no longer fits) and evaluated without touching the policy's recurrent state.
     */
    tailValue(future, gru) {
      if (!gru?.pc?.policy || !future.rollout || config.learning.useValue === false) return null;
      if (future.rlValue !== null) return future.rlValue;
      if (budget && state.modeledMs + config.costModel.valueMs > budget.workBudgetMs + 1e-9) return null;
      state.valueCalls++;
      state.modeledMs += config.costModel.valueMs;
      const win = gru.pc.window;
      const flat = Float32Array.from(win.flatten());
      const dim = worldState.observationVector.length;
      const tail = projectObservationAtTail(worldState, future.rollout);
      flat.set(tail, flat.length - dim);
      const hiddenState = gru.pc.current?.hiddenState ?? null;
      const policy = gru.pc.policy;
      const statelessPolicy = typeof policy.evaluateStateless === "function"
        ? { weights: policy.weights, forward: (stack, h) => policy.evaluateStateless(stack, h) }
        : policy;
      const res = invokeTemporalPolicy(statelessPolicy, flat, tail, { worldState, context, tail: true, hiddenState });
      future.rlValue = res && isNum(res.value) ? res.value : null;
      return future.rlValue;
    },
  };
  return ev;
}

/** Expected-over-scenarios minimum risk of a contingency group (trunk prefix + continuations). */
export function contingencyRisk(members) {
  const valid = members.filter((m) => m.rollout?._scenarioRisk && m.rollout?._scenarioWeights);
  if (valid.length < 2) return null;
  const ref = valid[0].rollout;
  const n = ref._scenarioRisk.length;
  if (valid.some((m) => m.rollout._scenarioRisk.length !== n)) return null;
  let expected = 0;
  const mins = new Float64Array(n);
  const chooser = new Array(n);
  for (let s = 0; s < n; s++) {
    let best = Infinity;
    let who = null;
    for (const m of valid) {
      const r = m.rollout._scenarioRisk[s];
      if (r < best) {
        best = r;
        who = m.id;
      }
    }
    mins[s] = best;
    chooser[s] = who;
    expected += ref._scenarioWeights[s] * best;
  }
  return { expectedRisk: expected, perScenarioMin: mins, chooser };
}

// ----------------------------------------------------------------------------------------------
// Selection
// ----------------------------------------------------------------------------------------------

function sequenceIntrusiveness(strategy) {
  if (strategy?.family !== SEQUENCE_FAMILY) return null;
  let m = 0;
  for (const seg of strategy.segments) m = Math.max(m, STRATEGY_INTRUSIVENESS[seg.strategy.family] ?? 0.05);
  return m;
}

/**
 * Selection-time prior penalty of catalogue index `idx` (0 for the most probable program). Bounded by
 * priorWeight * priorLogCap so that a confident learned prior only breaks near-ties in risk. With
 * `learning.selectionTerms === false` learned guidance steers exploration only (risk-only selection).
 */
export function selectionPriorPenalty(probs, pMax, idx, config = PF_DEFAULT_CONFIG) {
  if (config.learning?.selectionTerms === false) return 0;
  const logRatio = Math.log(pMax / Math.max(probs[idx], 1e-3));
  return config.priorWeight * (isNum(config.priorLogCap) ? Math.min(config.priorLogCap, logRatio) : logRatio);
}

/**
 * Tiered selection over evaluated futures (accepted -> soft-only -> minimum harm), using the emergency
 * planner's objective plus RL prior/value guidance and contingency values.
 */
export function selectFuture(evaluator, futures, guidance = {}, options = {}) {
  const config = evaluator.config;
  const evaluated = futures.filter((f) => f.status === "evaluated");
  if (!evaluated.length) throw new Error("Parallel Futures selection needs at least one evaluated future");
  const prior = guidance.prior?.probs ?? null;
  const pMax = prior ? Math.max(...prior) : 1;
  const priorActive = prior && guidance.prior.source !== "uniform";
  const values = new Map();
  for (const f of evaluated) if (isNum(f.rlValue)) values.set(f.id, f.rlValue);
  let vMean = 0;
  let vRange = 0;
  if (values.size > 1) {
    const vals = [...values.values()];
    vMean = vals.reduce((s, v) => s + v, 0) / vals.length;
    vRange = Math.max(...vals) - Math.min(...vals);
  }
  const byRollout = new Map(evaluated.map((f) => [f.rollout, f]));
  const adjust = (r) => {
    const f = byRollout.get(r);
    const parts = { sequence: 0, prior: 0, value: 0, contingency: 0 };
    const seqIntr = sequenceIntrusiveness(r.strategyDef);
    if (seqIntr !== null) parts.sequence = seqIntr - (STRATEGY_INTRUSIVENESS[SEQUENCE_FAMILY] ?? 0.05);
    const idx = r.strategyDef?.family === SEQUENCE_FAMILY ? r.strategyDef.primaryIndex : (r.variantOf ?? r.strategyIndex);
    if (priorActive && idx >= 0 && idx < prior.length) parts.prior = selectionPriorPenalty(prior, pMax, idx, config);
    const v = f ? values.get(f.id) : null;
    if (isNum(v) && vRange > 1e-6 && config.learning.selectionTerms !== false) parts.value = -config.valueWeight * clamp(((v - vMean) / vRange) * 2, -1, 1);
    if (f?.contingency && isNum(f.contingency.expectedRisk)) {
      // A trunk that can still choose its continuation after observing which mode occurs
      parts.contingency = 0.5 * (f.contingency.expectedRisk - r.cumulativeRisk) + 0.5 * (f.contingency.cvar90 - r.cvar90Risk);
    }
    if (f) f.scoreParts = parts;
    return parts.sequence + parts.prior + parts.value + parts.contingency;
  };
  const rollouts = evaluated.map((f) => f.rollout);
  const sel = selectBestRollout(rollouts, {
    egoSpeedMps: evaluator.worldState.ego.speed,
    previousStrategyIndex: options.previousStrategyIndex,
    scoreAdjust: adjust,
  });
  const scoreOf = new Map(sel.ranking.map((x) => [x.r, x.score]));
  for (const f of evaluated) f.score = scoreOf.get(f.rollout) ?? f.baseScore;
  const selected = byRollout.get(sel.selected);
  const selectionContext = {
    previousStrategyIndex: Number.isInteger(options.previousStrategyIndex) ? options.previousStrategyIndex : null,
    egoSpeedMps: evaluator.worldState.ego.speed,
    priorActive: Boolean(priorActive),
    selectionTerms: config.learning.selectionTerms !== false,
    priorProbs: prior ? Array.from(prior, (p) => pfRound(p, 6)) : null,
    priorWeight: config.priorWeight,
    priorLogCap: isNum(config.priorLogCap) ? config.priorLogCap : null,
    valueWeight: config.valueWeight,
    valueMean: vMean,
    valueRange: vRange,
  };
  return { ...sel, selectedFuture: selected, scoreOf, selectionContext };
}

/** CVaR90 of a per-scenario risk vector over the likely (non-phantom) scenarios. */
export function scenarioCvar90(riskVec, weights, scenarios) {
  const vals = [];
  const ws = [];
  for (let s = 0; s < riskVec.length; s++) {
    if (scenarios?.[s]?.phantom) continue;
    vals.push(riskVec[s]);
    ws.push(weights[s]);
  }
  if (!vals.length) return 0;
  const idx = vals.map((_, i) => i).sort((a, b) => vals[b] - vals[a]);
  let remaining = 0.1;
  let acc = 0;
  for (const i of idx) {
    if (remaining <= 1e-12) break;
    const take = Math.min(ws[i], remaining);
    acc += take * vals[i];
    remaining -= take;
  }
  return acc / Math.max(1e-9, 0.1 - remaining);
}

/** Attach contingency values to every member of a trunk group (trunk + branch continuations). */
export function annotateContingency(members) {
  const c = contingencyRisk(members);
  if (!c) return null;
  const ref = members.find((m) => m.rollout)?.rollout;
  const cvar = scenarioCvar90(c.perScenarioMin, ref._scenarioWeights, ref._pred?.scenarios);
  const branchTimeS = members.find((m) => isNum(m.branchTimeS))?.branchTimeS ?? null;
  const info = { expectedRisk: c.expectedRisk, cvar90: cvar, chooser: c.chooser, members: members.map((m) => m.id), branchTimeS };
  for (const m of members) if (m.status === "evaluated") m.contingency = info;
  return info;
}

// ----------------------------------------------------------------------------------------------
// Decision record and planning trace
// ----------------------------------------------------------------------------------------------

const PHASE_NAMES = ["immediate", "capture", "stabilize"];

function describePhase(strategy, phaseIndex) {
  const ph = phaseIndex === 0 ? strategy.phase1 : phaseIndex === 1 ? strategy.phase2 : strategy.phase3;
  if (!ph) return strategy.label;
  if (phaseIndex === 0) {
    const steer = fin(ph.steerBias);
    const parts = [];
    if (ph.gear === -1) parts.push("reverse");
    if (fin(ph.brake) > 0.05) parts.push(`brake ${Math.round(100 * ph.brake)}%`);
    else if (fin(ph.throttle) > 0.05) parts.push(`throttle ${Math.round(100 * ph.throttle)}%`);
    if (Math.abs(steer) > 0.02) parts.push(`steer ${steer > 0 ? "left" : "right"} ${Math.abs(steer).toFixed(2)}`);
    return parts.join(" + ") || "hold";
  }
  const speed = isNum(ph.speedFactor) ? ` @${Math.round(100 * ph.speedFactor)}% speed` : "";
  return `${ph.mode ?? "hold"}${speed}${fin(ph.brake) > 0.05 ? ` brake ${Math.round(100 * ph.brake)}%` : ""}`;
}

/** Flattened, human-readable action sequence of a program over [0, horizonS]. */
export function actionSequenceOf(strategy, horizonS) {
  const out = [];
  const pushPhases = (s, t0, t1, lateralTargetM, params) => {
    const bounds = [0, PHASE_BOUNDS_S[0], PHASE_BOUNDS_S[1], Infinity];
    for (let p = 0; p < 3; p++) {
      const a = t0 + bounds[p];
      const b = Math.min(t1, t0 + bounds[p + 1]);
      if (b <= a + 1e-6) continue;
      out.push({
        strategyId: s.id,
        label: `${s.label} · ${PHASE_NAMES[p]}: ${describePhase(s, p)}`,
        family: s.family,
        phase: PHASE_NAMES[p],
        startS: pfRound(a, 3),
        endS: pfRound(b, 3),
        lateralTargetM: pfRound(lateralTargetM, 2),
        steerScale: pfRound(fin(params?.steerScale, 1), 3),
        brakeScale: pfRound(fin(params?.brakeScale, 1), 3),
      });
    }
  };
  if (strategy.family === SEQUENCE_FAMILY) {
    const segs = strategy.segments;
    for (let i = 0; i < segs.length; i++) {
      const t0 = segs[i].startS;
      const t1 = i + 1 < segs.length ? segs[i + 1].startS : horizonS;
      if (t1 <= t0) continue;
      const lat = isNum(segs[i].strategy.secondOffsetM) ? segs[i].strategy.secondOffsetM : fin(segs[i].strategy.lateralOffsetM);
      pushPhases(segs[i].strategy, t0, t1, lat, segs[i].params);
    }
  } else {
    pushPhases(strategy, 0, horizonS, fin(strategy.lateralOffsetM), null);
  }
  return out;
}

function segmentIndexAt(actions, t) {
  let idx = 0;
  for (let i = 0; i < actions.length; i++) if (t + 1e-9 >= actions[i].startS) idx = i;
  return idx;
}

function sampleTrajectory(rollout, actions) {
  const roll = rollout._roll;
  if (!roll) return [];
  const stride = Math.max(1, Math.round(PF_TRACE_SAMPLE_S / roll.dt));
  const out = [];
  for (let k = 0; k <= roll.H; k += stride) {
    const t = k * roll.dt;
    out.push({
      t: pfRound(t, 3),
      x: pfRound(roll.ego.x[k], 3),
      z: pfRound(roll.ego.z[k], 3),
      heading: pfRound(roll.ego.heading[k], 4),
      speed: pfRound(roll.ego.speed[k], 3),
      segment: segmentIndexAt(actions, t),
    });
  }
  if ((roll.H % stride) !== 0) {
    const k = roll.H;
    const t = k * roll.dt;
    out.push({ t: pfRound(t, 3), x: pfRound(roll.ego.x[k], 3), z: pfRound(roll.ego.z[k], 3), heading: pfRound(roll.ego.heading[k], 4), speed: pfRound(roll.ego.speed[k], 3), segment: segmentIndexAt(actions, t) });
  }
  return out;
}

function predictedParticipantsOf(rollout, egoX, egoZ, limit = 8) {
  const pred = rollout._pred;
  if (!pred) return null;
  const dt = pred.stepDt;
  const H = pred.horizonSteps;
  const stride = Math.max(1, Math.round(0.2 / dt));
  const parts = pred.participants
    .map((p) => ({ p, d: Math.hypot(p.branches[0].x[0] - egoX, p.branches[0].z[0] - egoZ) }))
    .sort((a, b) => a.d - b.d)
    .slice(0, limit);
  return parts.map(({ p }) => ({
    trackId: String(p.trackId),
    kind: p.kind,
    width: pfRound(p.width ?? 1.9, 2),
    length: pfRound(p.length ?? 4.5, 2),
    isVru: Boolean(p.isVru),
    isHeavy: Boolean(p.isHeavy),
    branches: p.branches
      .filter((br) => !br.phantom)
      .map((br) => {
        const pts = [];
        for (let k = 0; k <= H; k += stride) pts.push({ t: pfRound(k * dt, 3), x: pfRound(br.x[k], 2), z: pfRound(br.z[k], 2), heading: pfRound(br.heading?.[k] ?? 0, 3) });
        if (H % stride !== 0) pts.push({ t: pfRound(H * dt, 3), x: pfRound(br.x[H], 2), z: pfRound(br.z[H], 2), heading: pfRound(br.heading?.[H] ?? 0, 3) });
        return { id: String(br.id ?? "keep"), weight: pfRound(br.weight ?? 1, 3), altType: br.altType ?? null, points: pts, sigmaEndM: pfRound(br.sigma ? br.sigma[H] : 0.5, 2) };
      }),
  }));
}

function predictedCollisionOf(rollout) {
  const impacts = rollout?.harm?.impacts ?? [];
  if (!impacts.length || !rollout._roll) return null;
  let first = impacts[0];
  for (const im of impacts) if ((im.step ?? 999) < (first.step ?? 999)) first = im;
  const roll = rollout._roll;
  const k = Math.min(roll.H, Math.max(0, first.step ?? 0));
  let px = roll.ego.x[k];
  let pz = roll.ego.z[k];
  const part = rollout._pred?.participants.find((p) => p.trackId === first.trackId);
  if (part) {
    px = (px + part.branches[0].x[k]) * 0.5;
    pz = (pz + part.branches[0].z[k]) * 0.5;
  }
  return { t: pfRound(k * roll.dt, 3), x: pfRound(px, 2), z: pfRound(pz, 2), trackId: String(first.trackId), role: first.role ?? "front", relSpeedMps: pfRound(first.relSpeedMps ?? 0, 2) };
}

function evaluationRecord(f) {
  const r = f.rollout;
  const st = f.scenarioStats ?? { std: 0, min: r.cumulativeRisk, max: r.cumulativeRisk, spread: 0, count: 0, worstScenarioId: null, contactInSomeScenario: false };
  return {
    accepted: r.accepted,
    rejectionReasons: r.rejectionReasons.slice(),
    hardViolations: r.hardViolations.slice(),
    softViolations: r.softViolations.slice(),
    cumulativeRisk: pfRound(r.cumulativeRisk, 4),
    cvar90Risk: pfRound(r.cvar90Risk, 4),
    score: pfRound(f.score ?? f.baseScore ?? 0, 4),
    // Selection objective = baseScore (risk, intrusiveness, speed loss, continuity) + scoreParts (unrounded sum).
    baseScore: isNum(f.baseScore) ? pfRound(f.baseScore, 6) : null,
    scoreParts: f.scoreParts
      ? { sequence: pfRound(f.scoreParts.sequence, 6), prior: pfRound(f.scoreParts.prior, 6), value: pfRound(f.scoreParts.value, 6), contingency: pfRound(f.scoreParts.contingency, 6) }
      : null,
    physicalOverlap: Boolean(r.physicalOverlap),
    unavoidableCollision: Boolean(r.unavoidableCollision),
    contingencyRisk: f.contingency ? pfRound(f.contingency.expectedRisk, 4) : null,
    risks: {
      frontal: r.frontalRisk,
      rear: r.rearRisk,
      lateral: r.lateralRisk,
      vru: r.vruRisk,
      heavy: r.heavyVehicleChainRisk,
      boundary: r.roadBoundaryRisk,
      stability: r.stabilityRisk,
      feasibility: r.feasibilityViolation,
      uncertainty: r.uncertaintyPenalty,
      secondary: r.secondaryCollisionRisk,
    },
    recoveryQuality: r.recoveryQuality,
    harm: { societal: r.harm.societal, vru: r.harm.vru, tanker: r.harm.tanker, egoDeltaVMps: r.harm.egoDeltaVMps },
    metrics: {
      minVehicleGapM: pfRound(Math.min(r.metrics.minVehicleGapM, 99), 3),
      minVruGapM: pfRound(Math.min(r.metrics.minVruGapM, 99), 3),
      minStaticGapM: pfRound(Math.min(r.metrics.minStaticGapM, 99), 3),
      endSpeedMps: r.metrics.endSpeedMps,
      lateralShiftM: r.metrics.lateralShiftM,
      forwardProgressM: r.metrics.forwardProgressM,
      maxLateralAccelMps2: r.metrics.maxLateralAccelMps2,
      lateralAccelUtilization: r.metrics.lateralAccelUtilization,
      offRoadSteps: r.metrics.offRoadSteps,
    },
    uncertainty: {
      label: uncertaintyLabel(st.spread, st.std),
      scenarioRiskStd: pfRound(st.std, 4),
      scenarioRiskMin: pfRound(isNum(st.min) ? st.min : 0, 4),
      scenarioRiskMax: pfRound(isNum(st.max) ? st.max : 0, 4),
      scenarioCount: st.count,
      worstScenarioId: st.worstScenarioId,
      contactInSomeScenario: Boolean(st.contactInSomeScenario),
    },
    rlValue: isNum(f.rlValue) ? pfRound(f.rlValue, 4) : null,
    predictor: r.predictor,
    horizonS: pfRound(r.horizonS, 3),
  };
}

function snapshotInitialState(ws) {
  const e = ws.ego;
  const parts = (ws.participants ?? [])
    .map((p) => ({ p, d: Math.hypot(fin(p.relForwardM), fin(p.relRightM)) }))
    .sort((a, b) => a.d - b.d)
    .slice(0, 16)
    .map(({ p }) => ({
      trackId: String(p.trackId),
      kind: p.kind,
      x: pfRound(p.x, 3),
      z: pfRound(p.z, 3),
      heading: pfRound(fin(p.heading), 4),
      speed: pfRound(fin(p.speed), 3),
      vx: pfRound(fin(p.vx), 3),
      vz: pfRound(fin(p.vz), 3),
      width: pfRound(fin(p.width, 1.9), 2),
      length: pfRound(fin(p.length, 4.5), 2),
      isVru: p.kind === "pedestrian",
      isHeavy: Boolean(p.isHeavyVehicle),
      positionStdM: pfRound(fin(p.positionStdM, 0.3), 3),
      observed: p.observed !== false,
      source: p.source ?? null,
    }));
  const hz = ws.hazards ?? {};
  return {
    ego: {
      x: pfRound(e.x, 3),
      z: pfRound(e.z, 3),
      heading: pfRound(e.heading, 4),
      speed: pfRound(e.speed, 3),
      steer: pfRound(fin(e.steer), 4),
      width: pfRound(fin(e.width, 1.85), 2),
      length: pfRound(fin(e.length, 4.2), 2),
      vehicleModel: e.isMicrobus ? "king-long-microbus" : "suv",
    },
    road: {
      known: Boolean(ws.road?.known),
      referenceHeading: pfRound(fin(ws.road?.referenceHeading, e.heading), 4),
      leftMarginM: pfRound(fin(ws.road?.leftMarginM), 3),
      rightMarginM: pfRound(fin(ws.road?.rightMarginM), 3),
      widthM: pfRound(fin(ws.road?.roadWidthM), 3),
    },
    participants: parts,
    occlusionZones: (ws.occlusionZones ?? []).slice(0, 6).map((z) => ({
      id: String(z.id),
      x: pfRound(fin(z.anchorX), 2),
      z: pfRound(fin(z.anchorZ), 2),
      phantomEntryProb: pfRound(fin(z.phantomEntryProb), 3),
    })),
    hazards: {
      frontTtcS: pfRound(fin(hz.frontTtcS, 6), 3),
      rearTtcS: pfRound(fin(hz.rearTtcS, 6), 3),
      cutInThreat: Boolean(hz.cutInThreat),
      vruInPath: Boolean(hz.vruInPath),
      centerBlocked: Boolean(hz.centerBlocked),
      criticalHazardScore: pfRound(fin(hz.criticalHazardScore), 3),
      emergingHazardScore: pfRound(fin(hz.emergingHazardScore), 3),
    },
    sensorHealth: {
      overallUncertainty: pfRound(fin(ws.sensorHealth?.overallUncertainty), 3),
      dropoutActive: Boolean(ws.sensorHealth?.dropoutActive),
      visibilityRangeM: pfRound(fin(ws.sensorHealth?.visibilityRangeM, 96), 2),
    },
  };
}

let _traceSerial = 0;

/**
 * Build the uniform decision record (compatible with the closed-loop replanner and the FSM proposer)
 * and the replayable planning trace from a finished search.
 */
export function finalizeParallelFuturesDecision({
  worldState,
  evaluator,
  futures,
  selection,
  complexity,
  budget,
  guidance,
  engine,
  stopReason,
  searchLog = [],
  planningWallMs = 0,
  extras = {},
}) {
  const humanContinue = evaluator.humanContinue();
  const selected = selection.selectedFuture;
  if (!selected.rollout.predictedTrajectory) {
    // includeTrajectory is always requested; keep the plant trajectory for the replanner/ribbons
  }
  selected.rollout.prediction = selected.rollout._pred;
  const plan = {
    selected: selected.rollout,
    ranking: selection.ranking,
    unavoidableEmergency: selection.unavoidableEmergency,
    relaxedConstraints: selection.relaxedConstraints,
    tier: selection.tier,
    rollouts: futures.filter((f) => f.status === "evaluated").map((f) => f.rollout),
    humanContinue,
    refinedFrom: selected.origin === "refine" || selected.origin === "branch" ? (selected.parentId ?? null) : null,
    computeMs: planningWallMs,
  };
  const decision = decisionFromPlan(PF_ARCHITECTURE_ID, worldState, plan, {
    candidateName: `Parallel Futures — adaptive counterfactual search (${engine})`,
    worldModel: { kind: evaluator.evalOptions.predictor, residualModelTrained: Boolean(evaluator.evalOptions.residualModel) },
    rl: {
      used: Boolean(guidance.gru?.available || guidance.learned),
      priorSource: guidance.prior?.source ?? "uniform",
      gruAvailable: Boolean(guidance.gru?.available),
      learnedPriorAvailable: Boolean(guidance.learned),
      stateValue: guidance.gru?.value ?? null,
      deepSearchProb: guidance.learned?.deepSearchProb ?? null,
    },
    ...extras,
  });
  const contingent = selected.contingency && isNum(selected.contingency.branchTimeS) ? selected.contingency.branchTimeS : null;
  decision.reconsiderAtS = contingent;
  decision.periodicReplanS = isNum(evaluator.config.periodicReplanS) ? evaluator.config.periodicReplanS : null;
  // Build the trace
  const horizon = selected.rollout.horizonS;
  const candidates = [];
  const informative = new Set();
  const evaluated = futures.filter((f) => f.status === "evaluated");
  const byScore = evaluated.slice().sort((a, b) => (a.score ?? 9) - (b.score ?? 9));
  const cap = evaluator.config.traceParticipantCandidates;
  informative.add(selected.id);
  const collided = byScore.filter((f) => f.rollout.hardViolations.length && f.rollout.harm.impacts.length);
  const spread = byScore.filter((f) => (f.scenarioStats?.spread ?? 0) >= evaluator.config.branching.minSpread);
  for (const f of collided.slice(0, 2)) if (informative.size < cap) informative.add(f.id);
  for (const f of spread.slice(0, 2)) if (informative.size < cap) informative.add(f.id);
  for (const f of byScore) {
    if (informative.size >= cap) break;
    informative.add(f.id);
  }
  const e0 = worldState.ego;
  for (const f of futures) {
    if (!f.id) continue;
    const actions = actionSequenceOf(f.strategy, horizon);
    const rec = {
      id: f.id,
      parentId: f.parentId ?? null,
      depth: f.depth ?? 0,
      origin: f.origin,
      status: f.status === "pending" ? "unexplored" : f.status,
      verdict: "unexplored",
      evaluationOrder: f.status === "evaluated" ? f.evaluationOrder : null,
      strategyId: f.strategy.id,
      label: f.strategy.label,
      family: f.strategy.family,
      direction: directionClass(f.strategy),
      segments: actions,
      branchTimeS: f.branchTimeS,
      prior: isNum(f.prior) ? pfRound(f.prior, 4) : null,
      priority: pfRound(fin(f.priority), 4),
      pruneReason: f.pruneReason ?? null,
      evaluation: f.status === "evaluated" ? evaluationRecord(f) : null,
      predictedEgo: f.status === "evaluated" ? sampleTrajectory(f.rollout, actions) : null,
      predictedCollision: f.status === "evaluated" ? predictedCollisionOf(f.rollout) : null,
      predictedParticipants:
        f.status === "evaluated" && informative.has(f.id)
          ? predictedParticipantsOf(f.rollout, e0.x, e0.z, evaluator.config.traceParticipantsPerCandidate ?? 6)
          : null,
    };
    candidates.push(rec);
  }
  for (const c of candidates) c.verdict = classifyCandidateVerdict(c, selected.id);
  const timing = {
    planningWallMs: pfRound(planningWallMs, 3),
    modeledLatencyMs: pfRound(evaluator.modeledLatencyMs, 3),
    deadlineMs: pfRound(budget.deadlineMs, 3),
    deadlineMet: evaluator.modeledLatencyMs <= budget.workBudgetMs + 1e-9,
  };
  const oracle = worldState.provenance === OBSERVATION_PROVENANCE.GROUND_TRUTH_ORACLE;
  const trace = {
    schema: PF_TRACE_SCHEMA,
    version: PARALLEL_FUTURES_VERSION,
    traceId: `pf-${worldState.tick ?? 0}-${++_traceSerial}`,
    tick: Number.isInteger(worldState.tick) ? worldState.tick : Math.round(fin(worldState.tick)),
    tS: pfRound(fin(worldState.tS), 4),
    timing,
    engine,
    provenance: worldState.provenance ?? null,
    legalSensorOnly: worldState.legalSensorOnly !== false && !oracle,
    oracle,
    oracleLabel: oracle ? "ORACLE-GROUND-TRUTH-SNAPSHOT (offline experiment, not deployable)" : null,
    initialState: snapshotInitialState(worldState),
    complexity,
    budget: {
      fixed: budget.fixed,
      minFutures: budget.minFutures,
      initialFutures: budget.initialFutures,
      maxFutures: budget.maxFutures,
      maxDepth: budget.maxDepth,
      branchingAllowed: budget.branchingAllowed,
      workBudgetMs: pfRound(budget.workBudgetMs, 3),
      used: {
        futures: evaluated.length,
        prefixChecks: evaluator.state.prefixChecks,
        valueCalls: evaluator.state.valueCalls,
        maxDepthReached: evaluated.reduce((m, f) => Math.max(m, f.depth ?? 0), 0),
        pruned: futures.filter((f) => f.status === "pruned-prefix" || f.status === "pruned-dominated").length,
        unexplored: futures.filter((f) => f.status === "pending" || f.status === "unexplored").length,
      },
      stopReason,
    },
    rl: {
      guidanceUsed: Boolean(guidance.prior && guidance.prior.source !== "uniform"),
      priorSource: guidance.prior?.source ?? "uniform",
      priorEntropy: guidance.prior?.entropy !== null && guidance.prior?.entropy !== undefined ? pfRound(guidance.prior.entropy, 4) : null,
      priorTopStrategy: guidance.prior?.probs ? RECOVERY_STRATEGY_CATALOG[topIndexOf(guidance.prior.probs)].id : null,
      gruStateValue: guidance.gru?.value !== null && guidance.gru?.value !== undefined ? pfRound(guidance.gru.value, 4) : null,
      deepSearchProb: guidance.learned?.deepSearchProb !== null && guidance.learned?.deepSearchProb !== undefined ? pfRound(guidance.learned.deepSearchProb, 4) : null,
      learnedPriorSource: guidance.learned?.source ?? null,
    },
    candidates,
    selectedId: selected.id,
    selectionTier: selection.tier,
    selectionContext: selection.selectionContext ?? null,
    unavoidable: Boolean(selection.unavoidableEmergency),
    minimumRisk: Boolean(decision.minimumRiskMitigation),
    intervene: Boolean(decision.intervene),
    interventionReason: decision.interventionReason,
    contingency: selected.contingency
      ? { branchTimeS: selected.contingency.branchTimeS, expectedRisk: pfRound(selected.contingency.expectedRisk, 4), members: selected.contingency.members.slice() }
      : null,
    noIntervention: {
      cumulativeRisk: pfRound(humanContinue.cumulativeRisk, 4),
      rejectionReasons: humanContinue.rejectionReasons.slice(),
      harm: { societal: humanContinue.harm.societal, vru: humanContinue.harm.vru, tanker: humanContinue.harm.tanker },
      predictedEgo: sampleTrajectory(humanContinue, [{ startS: 0 }]),
      predictedCollision: predictedCollisionOf(humanContinue),
    },
    searchLog: searchLog.slice(0, 400),
    major: false,
    majorReason: null,
    replan: null,
  };
  decision.parallelFutures = trace;
  return { decision, trace };
}

function topIndexOf(p) {
  let t = 0;
  for (let i = 1; i < p.length; i++) if (p[i] > p[t]) t = i;
  return t;
}

/** Order catalogue indices by prior (desc), ties by index for determinism. */
export function rankByPrior(probs, indices = null) {
  const idx = indices ? indices.slice() : Array.from({ length: STRATEGY_COUNT }, (_, i) => i);
  return idx.sort((a, b) => (probs[b] - probs[a]) || a - b);
}

/** Direction coverage set: one representative per feasible direction class, best prior first. */
export function coverageIndices(worldState, probs) {
  const classes = new Map();
  for (const i of rankByPrior(probs)) {
    const c = DIRECTION_OF_INDEX[i];
    if (c === "reverse") {
      const hz = worldState.hazards ?? {};
      const centerFree = (worldState.corridors ?? []).find((x) => x.id === "CENTER")?.freeDistanceM ?? 99;
      if (worldState.ego.speed > 4.2 || hz.forbidReverse || !(hz.allForwardSealed || centerFree < 9)) continue;
    }
    if (!classes.has(c)) classes.set(c, i);
  }
  return [...classes.values()];
}

export {
  EMERGENCY_BRAKING_STRATEGY_INDEX,
  MAINTAIN_STRATEGY_INDEX,
  MINIMUM_RISK_STRATEGY_INDEX,
  REVERSE_STRATEGY_INDEX,
  STRATEGY_COUNT,
  DIRECTION_OF_INDEX,
  DEFAULT_STEP_DT,
  angleDelta,
};
