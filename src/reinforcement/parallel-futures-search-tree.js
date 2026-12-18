/**
 * Parallel Futures engine "tree": prior-guided tree search (PUCT with progressive widening).
 *
 * The root is the ONE estimated snapshot. Depth-1 nodes are first-segment choices: the 15 catalogue programs
 * (each one a complete three-phase recovery program whose first phase is the immediate action). Their
 * children are parameterised refinements and depth-2 continuations: another catalogue program that takes
 * over at a branch time (`config.branching.branchTimesS`), i.e. a multi-segment sequence. Expanding a node
 * means one full rollout of its complete program on the real vehicle plant against the predictive world
 * model — one evaluated future; unexpanded depth falls back to the program's own default continuation.
 *
 *  - Selection: PUCT, `-J + c * P * sqrt(N) / (1 + n)`. `J` mirrors the facade's own selection objective
 *    (tiered accepted -> soft-only -> minimum harm, plus the RL prior penalty, the RL tail value and the
 *    contingency terms), so the tree optimises exactly what the final selection ranks. `P` is the proposal
 *    prior (GRU PPO prior, plus the Futures Prior Network when present), flattened for exploration and
 *    boosted for the previously committed strategy. An unvisited child starts from the incumbent's value
 *    shifted by its known prior handicap and by how unsatisfying the incumbent is (first-play urgency).
 *    Progressive widening admits more depth-1 children as visits, situation complexity and the learned
 *    deep-search need grow; unrepresented direction classes get a coverage bonus.
 *  - Stopping adapts. A bound proves that no unexpanded program can beat an accepted incumbent: its future
 *    cannot score below zero risk plus the least intrusiveness plus the prior penalty the selection adds.
 *    Otherwise a satisficing rule uses `budget.satisficeRisk` once the initial batch is evaluated; complex or
 *    uncertain situations keep searching up to the budget. In fixed-count mode exactly `budget.maxFutures`
 *    futures are evaluated in widening order (no early stop, pruning or branching).
 *  - Contingency: under an accepted depth-1 node whose scenario-risk spread is large, continuations are
 *    expanded at one branch time and the group (trunk plus the continuations that are the best response in
 *    some likely scenario) is annotated; the trunk executes first and the controller re-decides at the branch
 *    time. When no hard-violation-free future exists, hard nodes whose impact comes after the branch time get
 *    "rescue" continuations (not annotated: they are not a response to uncertainty).
 *  - Pruning: exact plant feasibility gates, exact prefix dominance (and, labelled, a confident
 *    constant-velocity early overlap) once a safe incumbent exists, and the logged selection-objective bound.
 *
 * Deterministic: no randomness and no clock; every tie breaks by proposal order. Reads only the estimated
 * snapshot and the decision context.
 */

import { RECOVERY_STRATEGY_CATALOG } from "./emergency-contracts.js";
import { SEQUENCE_FAMILY, STRATEGY_INTRUSIVENESS } from "./emergency-decision-candidates.js";
import {
  DIRECTION_OF_INDEX,
  REVERSE_STRATEGY_INDEX,
  STRATEGY_COUNT,
  annotateContingency,
  assessSituationComplexity,
  branchFutures,
  catalogFuture,
  combineProposalPrior,
  computeExplorationBudget,
  createFuturesEvaluator,
  futuresPriorGuidance,
  selectionPriorPenalty,
  temporalPolicyGuidance,
  variantFuture,
} from "./parallel-futures-core.js";

export const ENGINE_ID = "tree";

const isNum = Number.isFinite;
const clamp = (v, lo, hi) => (v < lo ? lo : v > hi ? hi : v);
const SEQUENCE_INTRUSIVENESS = STRATEGY_INTRUSIVENESS[SEQUENCE_FAMILY] ?? 0.05;
const CONTINUITY_CREDIT = 0.04;
const MAX_FUTURES_LISTED = 40;
// Rescue statistics measured on DEV frames (hard head + continuation -> hard-violation-free sequence): a
// continuation cannot help once the head has hit before the branch time; it rescues in about 8 % of the pairs
// when the head's impact comes 0.8 s or more after the branch time, in 2 % at 0.3-0.8 s; hard braking is the
// best continuation (about 2.5x the average pair, other programs about 0.8x).
const RESCUE_MIN_GAP_S = 0.3;
const rescueProbability = (gapS) => (gapS >= 0.8 ? 0.084 : gapS >= RESCUE_MIN_GAP_S ? 0.02 : 0);

/** Tunables (objective units). Overridable per run through `config.tree`. */
export const TREE_DEFAULTS = Object.freeze({
  cPuct: 0.2,
  priorTemperature: 2,
  warmStartBoost: 2,
  widening: Object.freeze({ base: 2, perComplexity: 6, exponent: 0.5, deepGain: 0.5 }),
  fpuAccepted: 0.03,
  fpuSlope: 0.6,
  fpuMax: 0.4,
  fpuSoft: 0.5,
  fpuHard: 1,
  childShare: 0.3,
  variantGain: 0.01,
  variantMargin: 0.08,
  variantPotential: 0,
  maxVariantsPerNode: 3,
  branchMargin: 0.25,
  rescueTrunks: 2,
  earlyBranchTtcS: 1.6,
  allowLikelyPrefix: true,
  prefixProbes: 3,
  maxValued: 5,
  valueMargin: 0.2,
  boundMargin: 0,
  diversityBonus: 0.08,
  stop: Object.freeze({ floorRisk: 0.012, cumMult: 1, cvarMult: 2 }),
  maxIterations: 120,
});

export function resolveTreeConfig(config = {}) {
  const o = config.tree ?? {};
  return {
    ...TREE_DEFAULTS,
    ...o,
    widening: { ...TREE_DEFAULTS.widening, ...(o.widening ?? {}) },
    stop: { ...TREE_DEFAULTS.stop, ...(o.stop ?? {}) },
  };
}

const tierOf = (r) => (r.hardViolations.length ? 2 : r.softViolations.length ? 1 : 0);
const riskPartOf = (r) => 0.5 * r.cumulativeRisk + 0.5 * r.cvar90Risk;

/** Ordering proxy inside the hard tier (mirrors the harm lexicography of the minimum-harm selection). */
function hardCost(r) {
  const h = r.harm;
  return (h.vru > 0 ? 0.4 : 0) + (r.physicalOverlap ? 0.25 : 0) + (h.tanker > 0 ? 0.1 : 0) + 0.15 * Math.min(1, h.societal / 60) + 0.1 * Math.min(1, r.cumulativeRisk);
}

function intrusivenessOf(strategy) {
  if (strategy.family === SEQUENCE_FAMILY) {
    let m = 0;
    for (const s of strategy.segments) m = Math.max(m, STRATEGY_INTRUSIVENESS[s.strategy.family] ?? 0.05);
    return m;
  }
  return STRATEGY_INTRUSIVENESS[strategy.family] ?? 0.05;
}

const primaryIndexOf = (strategy) => (strategy.family === SEQUENCE_FAMILY ? strategy.primaryIndex : (strategy.variantOf ?? strategy.index));

/** Exact plant gate of the reverse program (same conditions as the rollout's own feasibility check). */
function reverseGate(ws, index) {
  if (index !== REVERSE_STRATEGY_INDEX) return null;
  const hz = ws.hazards ?? {};
  if (ws.ego.speed > 4.2) return "reverse-above-speed-limit";
  if (hz.forbidReverse) return "reverse-forbidden-closing-rear-traffic";
  const centerFree = (ws.corridors ?? []).find((c) => c.id === "CENTER")?.freeDistanceM ?? 99;
  if (!(hz.allForwardSealed || centerFree < 9)) return "reverse-requires-sealed-forward-corridor";
  return null;
}

function roadRoom(ws, side) {
  const road = ws.road ?? {};
  if (!road.known) return 6.5;
  const grip = clamp(ws.surface?.gripFactor ?? ws.ego.gripFactor ?? 1, 0.3, 1.2);
  const curb = 1.18 + 0.9 * Math.max(0, 1 - Math.min(1, grip));
  return Math.max(0, (side > 0 ? road.leftMarginM : road.rightMarginM) - curb);
}

/** Parameterised refinements of a catalogue program, most often useful first (measured on DEV frames). */
function refinementSpecs(ws, index, rollout) {
  const base = RECOVERY_STRATEGY_CATALOG[index];
  const lat = base.lateralOffsetM ?? 0;
  const lateral = Math.abs(lat) > 0.2;
  const hasBrake = (base.phase1?.brake ?? 0) > 0.05 || (base.phase3?.brake ?? 0) > 0.05;
  const room = lateral ? roadRoom(ws, Math.sign(lat)) : 0;
  const lateralOk = (delta) => {
    const target = Math.abs(lat) + delta;
    return target >= 0.8 && target <= room + 0.35;
  };
  const gentle = (rollout.stabilityRisk ?? 0) > 0.1;
  const specs = [];
  if (lateral && lateralOk(-0.7)) specs.push({ lateralDeltaM: -0.7 }); // 28 % of programs improve by more than 0.02
  if (hasBrake) specs.push({ brakeScale: 1.3 }); // 15 %
  if (lateral && gentle) specs.push({ steerScale: 0.85 });
  if (lateral) specs.push({ steerScale: 1.12 });
  if (lateral && lateralOk(0.7)) specs.push({ lateralDeltaM: 0.7 });
  if (lateral && !gentle) specs.push({ steerScale: 0.85 });
  if (hasBrake) specs.push({ brakeScale: 0.7 });
  return specs;
}

/** The recurrent actor-critic's own continuous action expressed as controller scales (steer, brake). */
function trimSpec(trims, index) {
  if (!trims) return null;
  const base = RECOVERY_STRATEGY_CATALOG[index];
  const sideSign = Math.sign((base.lateralOffsetM ?? 0) || (base.phase1?.steerBias ?? 0)) || 1;
  const steerScale = clamp(1 + 0.3 * trims[0] * sideSign, 0.7, 1.3);
  const brakeScale = clamp(1 + 0.4 * trims[1], 0.6, 1.4);
  return Math.abs(steerScale - 1) < 0.03 && Math.abs(brakeScale - 1) < 0.03 ? null : { steerScale, brakeScale };
}

/**
 * Engine entry point (engine interface of parallel-futures.js).
 * @returns {{ futures, stopReason, searchLog, evaluator, complexity, budget, guidance }}
 */
export function searchFutures(worldState, context = {}, config) {
  const complexity = assessSituationComplexity(worldState);
  const budget = computeExplorationBudget(complexity, worldState, config);
  const gru = temporalPolicyGuidance(worldState, context);
  const learned = futuresPriorGuidance(worldState, complexity, gru, context, config);
  const prior = combineProposalPrior(gru, learned, config);
  const evaluator = createFuturesEvaluator(worldState, context, config, budget);
  return runTreeSearch({ worldState, context, config, complexity, budget, gru, learned, prior, evaluator });
}

/** The search itself, on prepared guidance and evaluator (exported for offline experiments and tests). */
export function runTreeSearch(P) {
  const { worldState: ws, context, config, complexity, budget, gru, learned, prior, evaluator: ev } = P;
  const T = resolveTreeConfig(config);
  const fixed = Boolean(budget.fixed);
  const probs = prior.probs;
  const priorActive = prior.source !== "uniform";
  const prev = Number.isInteger(context.previousStrategyIndex) && context.previousStrategyIndex >= 0 ? context.previousStrategyIndex : null;
  const deep = isNum(learned?.deepSearchProb) ? learned.deepSearchProb : null;
  const perRolloutMs = budget.modeledRolloutMs;
  const valueInPlay = Boolean(gru?.pc?.policy) && config.learning.useValue !== false;
  const valueReserveMs = valueInPlay ? T.maxValued * config.costModel.valueMs : 0;
  const valueSlack = valueInPlay ? config.valueWeight : 0;
  const minSpread = config.branching.minSpread * (deep === null ? 1 : deep >= 0.6 ? 0.6 : deep <= 0.2 ? 1.2 : 1);
  const futures = [];
  const log = [];
  const logOp = (op, f, detail) => {
    if (log.length >= 199 && op !== "stop") return;
    log.push({ step: log.length, op, candidateId: f?.id ?? null, detail });
  };

  let pMax = 0;
  let topIndex = 0;
  for (let i = 0; i < STRATEGY_COUNT; i++) {
    if (probs[i] > pMax) {
      pMax = probs[i];
      topIndex = i;
    }
  }
  const penaltyOfIndex = (idx) => (priorActive && idx >= 0 && idx < STRATEGY_COUNT ? selectionPriorPenalty(probs, pMax, idx, config) : 0);

  // ---- tempered tree prior (exploration only; the selection keeps the raw prior) ------------------------
  const pt = new Float64Array(STRATEGY_COUNT);
  {
    let sum = 0;
    for (let i = 0; i < STRATEGY_COUNT; i++) {
      pt[i] = priorActive ? Math.pow(Math.max(probs[i], 1e-9), 1 / T.priorTemperature) : 1;
      if (i === prev) pt[i] *= T.warmStartBoost;
      sum += pt[i];
    }
    for (let i = 0; i < STRATEGY_COUNT; i++) pt[i] /= sum;
  }

  // ---- facade-consistent objective --------------------------------------------------------------------
  let valueMean = 0;
  let valueRange = 0;
  const refreshValueStats = () => {
    let n = 0;
    let lo = Infinity;
    let hi = -Infinity;
    let sum = 0;
    for (const f of futures) {
      if (f.status !== "evaluated" || !isNum(f.rlValue)) continue;
      n++;
      sum += f.rlValue;
      if (f.rlValue < lo) lo = f.rlValue;
      if (f.rlValue > hi) hi = f.rlValue;
    }
    valueMean = n > 1 ? sum / n : 0;
    valueRange = n > 1 ? hi - lo : 0;
  };
  /** Mirror of selectFuture's score for one future (tier cost + planner score + guidance + contingency). */
  const objective = (f, withContingency = true) => {
    const r = f.rollout;
    let j = f.baseScore;
    if (f.strategy.family === SEQUENCE_FAMILY) j += intrusivenessOf(f.strategy) - SEQUENCE_INTRUSIVENESS;
    j += penaltyOfIndex(primaryIndexOf(f.strategy));
    if (valueRange > 1e-6 && isNum(f.rlValue) && config.learning.selectionTerms !== false) j -= config.valueWeight * clamp(((f.rlValue - valueMean) / valueRange) * 2, -1, 1);
    if (withContingency && f.contingency && isNum(f.contingency.expectedRisk)) {
      j += 0.5 * (f.contingency.expectedRisk - r.cumulativeRisk) + 0.5 * (f.contingency.cvar90 - r.cvar90Risk);
    }
    const t = tierOf(r);
    return t === 0 ? j : t === 1 ? 1 + j : 2 + hardCost(r) + j;
  };

  // ---- tree state --------------------------------------------------------------------------------------
  const pool = []; // unexpanded depth-1 catalogue programs
  for (let i = 0; i < STRATEGY_COUNT; i++) pool.push({ index: i, p: pt[i], penalty: penaltyOfIndex(i), gate: reverseGate(ws, i), done: false });
  pool.sort((a, b) => b.p - a.p || a.index - b.index);
  const nodes = []; // expanded depth-1 nodes in expansion order
  let created = 0; // depth-1 children created (expanded or pruned)
  let rootVisits = 0;
  let best = null; // incumbent future by objective
  let bestJ = Infinity;
  let bestPenalty = 0;
  const classSeen = new Set(); // direction classes with an expanded representative (coverage bonus)
  const wideK = (T.widening.base + T.widening.perComplexity * complexity.score) * (deep === null ? 1 : 1 + T.widening.deepGain * (deep - 0.5) * 2);
  const wideningLimit = (n) => Math.ceil(wideK * Math.pow(n + 1, T.widening.exponent));
  const poolUndone = () => pool.reduce((k, e) => k + (e.done ? 0 : 1), 0);

  const hasSafeIncumbent = () => Boolean(ev.incumbent) && ev.incumbent.rollout.hardViolations.length === 0;
  const canEvaluate = () => {
    if (ev.exhausted()) return false;
    if (fixed) return true;
    // keep room for the RL values of the contenders once a selection-relevant (accepted / soft-only) incumbent exists
    const reserve = ev.usedFutures >= budget.minFutures && best !== null && tierOf(best.rollout) <= 1 ? valueReserveMs : 0;
    const hcReserve = ev.state.humanContinue ? 0 : perRolloutMs;
    return ev.modeledLatencyMs + perRolloutMs + hcReserve + reserve <= budget.workBudgetMs + 1e-9;
  };
  const canValue = () => ev.modeledLatencyMs + config.costModel.valueMs + (ev.state.humanContinue ? 0 : perRolloutMs) <= budget.workBudgetMs + 1e-9;

  const refreshObjective = () => {
    refreshValueStats();
    best = null;
    bestJ = Infinity;
    for (const f of futures) {
      if (f.status !== "evaluated") continue;
      f.J = objective(f);
      if (f.J < bestJ - 1e-12) {
        bestJ = f.J;
        best = f;
      }
    }
    bestPenalty = best ? penaltyOfIndex(primaryIndexOf(best.strategy)) : 0;
    for (const n of nodes) n.J = n.future.J;
  };

  const addValue = (f) => {
    if (!valueInPlay || isNum(f.rlValue) || !canValue()) return;
    ev.tailValue(f, gru);
    refreshValueStats();
  };

  const afterEvaluate = (f) => {
    refreshObjective();
    if (valueInPlay && tierOf(f.rollout) === 0 && f.J <= bestJ + T.valueMargin) {
      let valued = 0;
      for (const x of futures) if (x.status === "evaluated" && isNum(x.rlValue)) valued++;
      if (valued < T.maxValued) {
        addValue(f);
        if (best && !isNum(best.rlValue)) addValue(best);
        refreshObjective();
      }
    }
  };

  const originFor = (idx) => (idx === prev ? "warm-start" : prior.source === "uniform" ? "coverage" : learned ? "learned-prior" : "rl-prior");
  const describe = (f) => `${tierOf(f.rollout) === 0 ? "accepted" : tierOf(f.rollout) === 1 ? "soft-only" : "hard"} risk=${f.rollout.cumulativeRisk.toFixed(3)} spread=${f.scenarioStats.spread.toFixed(2)}`;

  const evaluateFuture = (f, op, label) => {
    ev.assignId(f);
    futures.push(f);
    ev.evaluate(f);
    rootVisits++;
    logOp(op, f, `${label} -> ${describe(f)}`);
  };

  /**
   * Prune before a full evaluation (only possible once a hard-violation-free incumbent exists). A prefix check
   * costs modelled time and only pays off in situations with early overlaps, so after a few clear probes it is
   * skipped until a check flags something.
   */
  let prefixTried = 0;
  let prefixFlagged = 0;
  const tryPrune = (f, mayPrune = true) => {
    if (fixed || !mayPrune || !hasSafeIncumbent() || (prefixFlagged === 0 && prefixTried >= T.prefixProbes)) return false;
    ev.assignId(f);
    futures.push(f);
    const p = ev.prefix(f);
    prefixTried++;
    if (!p.feasible) prefixFlagged++;
    logOp("prefix", f, `${p.reasons.join("+") || "clear"} (${p.horizonS.toFixed(2)} s)`);
    if (ev.pruneIfDominated(f, { allowLikely: T.allowLikelyPrefix })) {
      logOp("prune", f, f.pruneReason);
      return true;
    }
    futures.pop();
    return false;
  };

  // Programs the plant itself rejects (exact feasibility gate) are pruned before the search starts.
  for (const e of pool) {
    if (!e.gate) continue;
    e.done = true;
    const f = catalogFuture(e.index, { origin: originFor(e.index), prior: probs[e.index], priority: e.p });
    ev.markDominated(f, `infeasible-${e.gate}`);
    futures.push(f);
    logOp("prune", f, f.pruneReason);
  }

  const expandProgram = (e, score) => {
    e.done = true;
    created++;
    const f = catalogFuture(e.index, { origin: originFor(e.index), prior: probs[e.index], priority: score });
    // never prune below the minimum number of futures the pool can still supply
    if (tryPrune(f, ev.usedFutures + poolUndone() >= budget.minFutures)) return null;
    if (!canEvaluate()) {
      ev.assignId(f);
      futures.push(f);
      return "unaffordable";
    }
    ev.assignId(f);
    logOp("propose", f, `${f.strategy.id} P=${e.p.toFixed(3)} score=${score.toFixed(3)}`);
    evaluateFuture(f, "evaluate", f.strategy.id);
    classSeen.add(DIRECTION_OF_INDEX[e.index]);
    nodes.push({ index: e.index, future: f, p: e.p, N: 1, J: f.J ?? 0, children: [], mode: null, tb: null, variantsUsed: 0, variantSpecs: null });
    afterEvaluate(f);
    return f;
  };

  // ---- children of an expanded node: contingency / rescue continuations and refinements ---------------
  const branchTimes = config.branching.branchTimesS;
  const uncertaintyBranchTime = () => (complexity.minTtcS < T.earlyBranchTtcS ? branchTimes[0] : branchTimes[branchTimes.length - 1]);
  const rescueBranchTime = branchTimes[0]; // the earliest branch leaves the most room before the head's impact
  const unsafeIncumbent = () => !best || tierOf(best.rollout) === 2;
  const contCount = (n) => n.children.reduce((k, c) => k + (c.kind === "cont" ? 1 : 0), 0);

  /** Seconds between the rescue branch time and the first predicted impact of a hard node. */
  const rescueGapS = (n) => {
    const r = n.future.rollout;
    let first = Infinity;
    for (const im of r.harm.impacts ?? []) first = Math.min(first, (im.step ?? 999) * (r.dt ?? 0.05));
    return Number.isFinite(first) ? first - rescueBranchTime : 1; // hard without a predicted impact (e.g. road departure)
  };
  /** Rank among the hard nodes a continuation can still help: later impacts first. */
  const rescueRank = (n) => {
    const gap = rescueGapS(n);
    return nodes.reduce((k, m) => {
      if (m === n || tierOf(m.future.rollout) !== 2) return k;
      const g = rescueGapS(m);
      return k + (g > gap + 1e-9 || (Math.abs(g - gap) <= 1e-9 && m.future.J < n.future.J - 1e-12) ? 1 : 0);
    }, 0);
  };

  /** Which kind of continuation this node can receive, or null. */
  const branchMode = (n) => {
    if (fixed || !budget.branchingAllowed || budget.maxDepth < 2) return null;
    if (contCount(n) >= config.branching.maxBranchesPerTrunk) return null;
    if (tierOf(n.future.rollout) <= 1) {
      // uncertainty branches: a promising trunk with a large cross-scenario risk spread
      if (n.future.scenarioStats.spread < minSpread || n.future.J > bestJ + T.branchMargin) return null;
      return "uncertainty";
    }
    // rescue: no hard-violation-free future exists; only nodes that have not hit before the branch can be saved
    if (!unsafeIncumbent() || rescueGapS(n) < RESCUE_MIN_GAP_S || rescueRank(n) >= T.rescueTrunks) return null;
    return "rescue";
  };

  const estimateCont = (n, c) => {
    const rt = n.future.rollout;
    const rc = c.future.rollout;
    if (n.mode === "uncertainty") {
      if (!rt._scenarioRisk || !rc._scenarioRisk || rc._scenarioRisk.length !== rt._scenarioRisk.length) return n.future.J;
      const w = rt._scenarioWeights;
      let exp = 0;
      for (let s = 0; s < rt._scenarioRisk.length; s++) {
        let m = rt._scenarioRisk[s];
        if (rc._scenarioRisk[s] < m) m = rc._scenarioRisk[s];
        for (const k of n.children) if (k.kind === "cont" && k.future.status === "evaluated" && k.future.rollout._scenarioRisk[s] < m) m = k.future.rollout._scenarioRisk[s];
        exp += w[s] * m;
      }
      const shrink = exp / Math.max(rt.cumulativeRisk, 1e-6);
      // contingency-adjusted objective the trunk would get with this member in its group
      return objective(n.future, false) + 0.5 * (exp - rt.cumulativeRisk) + 0.5 * (rt.cvar90Risk * shrink - rt.cvar90Risk) + Math.max(0, intrusivenessOf(c.future.strategy) - intrusivenessOf(n.future.strategy));
    }
    const pi = Math.min(0.5, rescueProbability(rescueGapS(n)) * (c.future.strategy.family === "brake" ? 2.5 : 0.8));
    return pi * Math.min(0.35, n.future.J) + (1 - pi) * n.future.J;
  };

  const incumbentUnsatisfied = () => best !== null && tierOf(best.rollout) === 0 && riskPartOf(best.rollout) > budget.satisficeRisk;

  const ensureVariantSpecs = (n) => {
    if (n.variantSpecs !== null) return n.variantSpecs;
    n.variantSpecs = [];
    const trim = priorActive && n.index === topIndex ? trimSpec(gru?.trims, n.index) : null;
    if (trim) n.variantSpecs.push({ ...trim, rlTrim: true });
    for (const s of refinementSpecs(ws, n.index, n.future.rollout)) n.variantSpecs.push(s);
    return n.variantSpecs;
  };

  /** Refinements are worth their futures while the incumbent is unsatisfying and the node can still compete. */
  const refinable = (n, forced) => {
    if (n.variantsUsed >= (fixed || forced ? 99 : T.maxVariantsPerNode)) return false;
    const t = tierOf(n.future.rollout);
    let wanted = fixed || forced;
    if (!wanted && t === 0 && incumbentUnsatisfied()) {
      // a refinement may remove part of a node's own risk: does the node beat the incumbent after that?
      wanted = n.future.J - T.variantPotential * riskPartOf(n.future.rollout) <= bestJ + T.variantMargin;
    }
    if (!wanted && t > 0) wanted = n.future.J <= bestJ + 0.02;
    return wanted && ensureVariantSpecs(n).length > 0;
  };

  /** Best pending child (continuation or refinement) of a node with its estimated objective, or null. */
  const bestChild = (n, forced) => {
    let out = null;
    const mode = branchMode(n);
    if (mode) {
      n.mode = mode;
      if (n.tb === null) n.tb = mode === "uncertainty" ? uncertaintyBranchTime() : rescueBranchTime;
      const used = new Set();
      for (const c of n.children) if (c.kind === "cont") used.add(c.index);
      for (const c of nodes) {
        if (c === n || c.index === n.index || used.has(c.index) || c.index === REVERSE_STRATEGY_INDEX) continue;
        if (mode === "uncertainty" && tierOf(c.future.rollout) === 2) continue;
        const j = estimateCont(n, c);
        if (!out || j < out.j - 1e-12) out = { kind: "cont", index: c.index, j, node: n };
      }
    }
    if (refinable(n, forced)) {
      const j = n.future.J - T.variantGain;
      if (!out || j < out.j - 1e-12) out = { kind: "variant", spec: n.variantSpecs[0], j, node: n };
    }
    return out;
  };

  /**
   * Annotate the contingency group of a trunk: the trunk plus the continuations the plan would actually use.
   * The selection gives every annotated member the group's value, so a continuation that is the best response
   * in no likely scenario must not inherit it (it would be chosen with its own poor risk).
   */
  const annotateGroup = (n) => {
    const kids = n.children.filter((k) => k.kind === "cont" && k.future.status === "evaluated").map((k) => k.future);
    const first = annotateContingency([n.future, ...kids]);
    if (!first) return;
    const used = new Set(first.chooser.filter((id) => id !== null));
    const retained = kids.filter((k) => used.has(k.id));
    for (const k of kids) if (!used.has(k.id)) k.contingency = null;
    if (retained.length === kids.length) return;
    if (retained.length === 0) n.future.contingency = null;
    else annotateContingency([n.future, ...retained]);
  };

  const expandChild = (n, child, score) => {
    let f;
    if (child.kind === "cont") {
      [f] = branchFutures(n.future, n.tb, [child.index], { origin: n.mode === "uncertainty" ? "branch" : "tree-expansion", prior: probs[child.index], priority: score });
      if (!f) {
        n.children.push({ kind: "cont", index: child.index, future: { status: "pruned" } });
        return null;
      }
    } else {
      const { rlTrim, ...params } = n.variantSpecs.shift();
      n.variantsUsed++;
      f = variantFuture(n.index, params, { parentId: n.future.id, depth: (n.future.depth ?? 0) + 1, origin: rlTrim ? "rl-trim" : "refine", prior: probs[n.index], priority: score });
    }
    const entry = { kind: child.kind, index: child.index ?? n.index, future: f };
    if (tryPrune(f)) {
      n.children.push(entry);
      return null;
    }
    if (!canEvaluate()) {
      ev.assignId(f);
      futures.push(f);
      return "unaffordable";
    }
    ev.assignId(f);
    logOp("propose", f, `${child.kind} ${f.strategy.id} est=${child.j.toFixed(3)} score=${score.toFixed(3)}`);
    evaluateFuture(f, child.kind === "cont" ? "branch" : "refine", f.strategy.id);
    n.N++;
    n.children.push(entry);
    if (child.kind === "cont" && n.mode === "uncertainty") annotateGroup(n);
    afterEvaluate(f);
    return f;
  };

  // ---- selection -------------------------------------------------------------------------------------
  /** First-play value of an unexpanded program: the incumbent's, shifted by its prior handicap and optimism. */
  const newProgramEstimate = (e) => {
    if (!best) return 0;
    const t = tierOf(best.rollout);
    if (t === 0) {
      const optimism = clamp(T.fpuSlope * (riskPartOf(best.rollout) - budget.satisficeRisk), -T.fpuAccepted, T.fpuMax);
      return bestJ + (e.penalty - bestPenalty) - optimism;
    }
    return bestJ - (t === 1 ? T.fpuSoft : T.fpuHard);
  };

  const selectSlot = (forced) => {
    const sqrtN = Math.sqrt(rootVisits + 1);
    let slot = null;
    let bestScore = -Infinity;
    const allowed = Math.max(1, wideningLimit(rootVisits) - created);
    let taken = 0;
    for (const e of pool) {
      if (e.done) continue;
      if (taken++ >= allowed) break;
      const s = -newProgramEstimate(e) + T.cPuct * e.p * sqrtN + (classSeen.has(DIRECTION_OF_INDEX[e.index]) ? 0 : T.diversityBonus);
      if (s > bestScore + 1e-12) {
        bestScore = s;
        slot = { type: "new", entry: e, score: s };
      }
    }
    for (const n of nodes) {
      const c = bestChild(n, forced);
      if (!c) continue;
      const s = -c.j + (T.cPuct * n.p * T.childShare * sqrtN) / (1 + n.N);
      if (s > bestScore + 1e-12) {
        bestScore = s;
        slot = { type: "child", node: n, child: c, score: s };
      }
    }
    return slot;
  };

  // ---- stopping --------------------------------------------------------------------------------------
  /** Lower bound of the selection objective of any future of an unexpanded program (zero risk, least intrusive). */
  const programBound = (e) => (STRATEGY_INTRUSIVENESS[RECOVERY_STRATEGY_CATALOG[e.index].family] ?? 0.05) + e.penalty - (e.index === prev ? CONTINUITY_CREDIT : 0) - valueSlack;
  const dominated = (e) => programBound(e) >= bestJ + valueSlack + T.boundMargin;
  const heuristicFloor = deep === null ? budget.initialFutures : clamp(Math.round(budget.initialFutures * (0.6 + 0.8 * deep)), budget.minFutures, budget.maxFutures);
  // A confident learned deep-search need keeps refining evaluated nodes past the program bound until the floor:
  // unexpanded programs provably cannot win, but refinements can still lower the incumbent's own risk.
  const deepNeed = () => deep !== null && deep >= 0.6 && ev.usedFutures < heuristicFloor;

  const stopCheck = () => {
    const used = ev.usedFutures;
    if (used < budget.minFutures || !best || tierOf(best.rollout) !== 0) return null;
    const r = best.rollout;
    const riskPart = riskPartOf(r);
    const certain = best.scenarioStats.spread < minSpread;
    const structural = nodes.some((n) => branchMode(n) !== null);
    const label = complexity.level === "simple" && riskPart <= budget.satisficeRisk ? "trivial-safe" : "tree-converged";
    let allBounded = true;
    for (const e of pool) {
      if (!e.done && !dominated(e)) {
        allBounded = false;
        break;
      }
    }
    // exact for programs; refinements and continuations of evaluated nodes keep the search open only
    // while they can matter (an unsatisfying incumbent, or an uncertainty / rescue branch)
    if (allBounded && !structural && !nodes.some((n) => refinable(n, deepNeed()))) {
      return { reason: label, detail: `bound: ${poolUndone()} unexpanded programs cannot beat J=${bestJ.toFixed(3)}` };
    }
    if (used < heuristicFloor) return null;
    if (riskPart <= T.stop.floorRisk && certain) return { reason: label, detail: `risk floor ${riskPart.toFixed(4)}` };
    if (!certain && structural) return null;
    if (r.cumulativeRisk <= budget.satisficeRisk * T.stop.cumMult && r.cvar90Risk <= budget.satisficeRisk * T.stop.cvarMult) {
      return { reason: label, detail: `satisficed: risk ${r.cumulativeRisk.toFixed(3)} <= ${(budget.satisficeRisk * T.stop.cumMult).toFixed(3)}` };
    }
    return null;
  };

  // ---- main loop -------------------------------------------------------------------------------------
  let stopReason = null;
  let stopDetail = "";
  for (let iter = 0; iter < T.maxIterations; iter++) {
    if (!canEvaluate()) {
      stopReason = ev.usedFutures >= budget.maxFutures ? "budget-exhausted" : "work-budget-exhausted";
      break;
    }
    if (!fixed) {
      const s = stopCheck();
      if (s) {
        stopReason = s.reason;
        stopDetail = s.detail;
        break;
      }
    }
    const slot = selectSlot(ev.usedFutures < budget.minFutures || deepNeed());
    if (!slot) {
      stopReason = ev.usedFutures > 0 ? "tree-converged" : "no-candidates";
      stopDetail = "no expandable child left";
      break;
    }
    const res = slot.type === "new" ? expandProgram(slot.entry, slot.score) : expandChild(slot.node, slot.child, slot.score);
    if (res === "unaffordable") {
      stopReason = "work-budget-exhausted";
      break;
    }
  }
  if (stopReason === null) stopReason = "max-iterations";

  // ---- finish: RL values for the contenders, dominated / unexplored proposals ------------------------
  // (the minimum-harm tier ignores scores, so values only matter when a hard-violation-free future exists)
  if (valueInPlay && best && tierOf(best.rollout) <= 1) {
    const bestTier = tierOf(best.rollout);
    const ranked = futures.filter((f) => f.status === "evaluated" && tierOf(f.rollout) === bestTier).sort((a, b) => a.J - b.J);
    for (const f of ranked.slice(0, T.maxValued)) addValue(f);
    refreshObjective();
  }
  const incumbentSafe = best !== null && tierOf(best.rollout) === 0;
  for (const e of pool) {
    if (e.done) continue;
    const f = catalogFuture(e.index, { origin: originFor(e.index), prior: probs[e.index], priority: e.p });
    if (!fixed && incumbentSafe && dominated(e)) {
      ev.markDominated(f, `selection-bound: lower bound ${(programBound(e) + valueSlack).toFixed(3)} >= incumbent ${bestJ.toFixed(3)}`);
      logOp("prune", f, f.pruneReason);
    } else {
      ev.assignId(f);
    }
    futures.push(f);
  }
  if (futures.length > MAX_FUTURES_LISTED) {
    // keep every evaluated future and the highest-prior pruned / unexplored proposals
    const dropped = new Set(
      futures
        .filter((f) => f.status !== "evaluated")
        .sort((a, b) => (b.prior ?? 0) - (a.prior ?? 0))
        .slice(Math.max(0, MAX_FUTURES_LISTED - ev.usedFutures)),
    );
    for (let i = futures.length - 1; i >= 0; i--) if (dropped.has(futures[i])) futures.splice(i, 1);
  }
  logOp("stop", best, `${stopReason}${stopDetail ? ` (${stopDetail})` : ""}; ${ev.usedFutures} evaluated, modelled ${ev.modeledLatencyMs.toFixed(2)} ms`);
  return { futures, stopReason, searchLog: log, evaluator: ev, complexity, budget, guidance: { gru, learned, prior } };
}
