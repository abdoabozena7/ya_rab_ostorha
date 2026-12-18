/**
 * Parallel Futures engine "voi": value-of-information best-first search with contingency branching.
 *
 * Built on the shared kit (parallel-futures-core.js); explores complete multi-step recovery programs
 * from ONE estimated snapshot and leaves selection, decision record and trace to the facade.
 *
 *  1. Initial batch (budget.initialFutures): warm-start continuity of the committed plan, the proposal
 *     prior's best program (temporal GRU PPO prior, plus the Futures Prior Network when present), one
 *     program per feasible manoeuvre direction (best prior first), the actor-critic's own continuous trim,
 *     then the remaining prior mass.
 *  2. Best-first loop: every pending proposal gets a probability of being free of hard violations and a
 *     heavy-tailed (Laplace) predictive distribution of its selection key from a small surrogate
 *     calibrated on development seeds: proposal prior, evidence of evaluated catalogue programs of the
 *     same direction, parent evidence for refinements / continuations, exact feasibility gates and prefix
 *     checks. The proposal with the largest expected improvement over the incumbent is evaluated next.
 *  3. Value of information: after budget.minFutures the search stops ("voi-converged") once the best
 *     expected improvement, weighted by the stakes (incumbent risk relative to budget.satisficeRisk), no
 *     longer pays for one more rollout. The cost rises with urgency (budget.satisficeRisk) and the
 *     modelled rollout cost and falls when the learned deep-search head asks for more search. An accepted,
 *     certain incumbent whose CVaR is within budget.satisficeRisk stops on a relaxed test. Without any
 *     hard-violation-free plan the search never stops early: it explores to the budget.
 *  4. When the incumbent is unsatisfying: local refinements (lateral target, steering and braking
 *     scales; a second step continues an improving one) and multi-segment programs (brake or decelerate
 *     first, then capture the freer lane).
 *  5. Contingency branching: a promising future whose risk differs strongly across the world model's
 *     scenarios (spread >= config.branching.minSpread) is split after a branch time into continuations;
 *     the group is valued with annotateContingency.
 *  6. Pruning only once a hard-violation-free incumbent exists: exact feasibility gates (the rollout's own
 *     infeasible-strategy rules) and the exact prefix check (pruneIfDominated) on weak proposals.
 *  RL: prior-ordered proposals, the actor-critic trim, critic tail values of the most promising futures
 *  (evaluator.tailValue) and the optional deep-search probability; with all learning disabled the
 *  uniform prior still drives the same search (non-learned planning baseline).
 *
 * Deterministic (no random numbers; ties broken by proposal order). Reads only the snapshot and the
 * decision context; never mutates the snapshot.
 */

import { RECOVERY_STRATEGY_CATALOG } from "./emergency-contracts.js";
import { SEQUENCE_FAMILY, STRATEGY_INTRUSIVENESS } from "./emergency-decision-candidates.js";
import {
  DIRECTION_OF_INDEX,
  EMERGENCY_BRAKING_STRATEGY_INDEX,
  MAINTAIN_STRATEGY_INDEX,
  REVERSE_STRATEGY_INDEX,
  STRATEGY_COUNT,
  annotateContingency,
  assessSituationComplexity,
  branchFutures,
  catalogFuture,
  combineProposalPrior,
  computeExplorationBudget,
  coverageIndices,
  createFuturesEvaluator,
  directionClass,
  futuresPriorGuidance,
  rankByPrior,
  resolvePfConfig,
  selectionPriorPenalty,
  sequenceFuture,
  temporalPolicyGuidance,
  variantFuture,
} from "./parallel-futures-core.js";

export const ENGINE_ID = "voi";

const CATALOG = RECOVERY_STRATEGY_CATALOG;
const DECEL_INDEX = CATALOG.findIndex((s) => s.id === "CONTROLLED_DECELERATION");
const BRAKE_INDEX = EMERGENCY_BRAKING_STRATEGY_INDEX;
/** Selection-tier gaps of the surrogate loss (accepted < soft-only < hard violation). */
const HARD_PENALTY = 2;
const SOFT_PENALTY = 0.5;
/** Priority bonus of initial-batch proposals: ordering only, never part of the value of information. */
const BATCH_BONUS = 0.05;
/** A trunk is promising when its loss is within this margin of the incumbent's. */
const PROMISING_MARGIN = 0.2;
/** Clamp-loss above which the rollout declares a lateral program infeasible (createStrategyContext). */
const CLAMP_INFEASIBLE = 0.62;
/**
 * Effect of a local refinement on its parent program, calibrated on development seed 71001 (128 decisions,
 * all 14 families): change of the risk part (0.5 risk + 0.5 CVaR) when the parent is free of hard
 * violations as Laplace(mu, b) (b matched to the 90th percentile of |change|). Most local changes are tiny
 * (median |change| <= 0.02) with occasional large effects; narrowing the lateral target helps most often.
 * Hard-violation transitions were re-measured on this engine's own searches (dev seeds 71001-71003):
 * a variant of a violating parent was free in 0.4 % of 757 cases, of a free parent in 94.7 % of 563.
 */
const REFINEMENT_EFFECT = Object.freeze({
  "lat-": Object.freeze({ mu: 0.005, b: 0.06, repair: 0.01, breaks: 0.04 }),
  "lat+": Object.freeze({ mu: 0.03, b: 0.04, repair: 0.006, breaks: 0.08 }),
  "brake+": Object.freeze({ mu: 0, b: 0.021, repair: 0.003, breaks: 0.03 }),
  "brake-": Object.freeze({ mu: 0.003, b: 0.018, repair: 0.002, breaks: 0.04 }),
  "steer+brake+": Object.freeze({ mu: 0, b: 0.018, repair: 0.002, breaks: 0.03 }),
  "steer-": Object.freeze({ mu: 0, b: 0.009, repair: 0.002, breaks: 0.03 }),
  "steer+": Object.freeze({ mu: 0.003, b: 0.005, repair: 0.001, breaks: 0.03 }),
  trim: Object.freeze({ mu: 0, b: 0.02, repair: 0.003, breaks: 0.04 }),
  step2: Object.freeze({ mu: -0.005, b: 0.02, repair: 0.005, breaks: 0.05 }),
});
/**
 * P(free of hard violations) of a "brake/decelerate first, then capture" program given its head and tail
 * catalogue programs (F free, H violating, U not evaluated), measured on dev seeds 71001-71003 (3,000+
 * sequence evaluations). When every evaluated program violates (unavoidable situations) the rate fell
 * to 0.2 %, so it is scaled by SEQUENCE_ALL_HARD_FACTOR there.
 */
const SEQUENCE_FREE_RATE = Object.freeze({
  FF: 0.92, FH: 0.27, FU: 0.43,
  HF: 0.45, HH: 0.07, HU: 0.02,
  UF: 0.5, UH: 0.05, UU: 0.3,
});
const SEQUENCE_ALL_HARD_FACTOR = 0.1;
const GEOMETRIC_VIOLATIONS = new Set(["leaves-drivable-road", "static-impact", "infeasible-strategy"]);
/** Contingency continuations: free in 80.5 % of 473 cases after a free trunk, 2.8 % after a violating one. */
const BRANCH_FREE_RATE = Object.freeze({ free: 0.8, hard: 0.03 });
/**
 * Different catalogue programs of the same direction (same calibration): Laplace scale of the risk-part
 * difference to an evaluated sibling (|difference| median 0.096, p90 0.27) and 92 % agreement on hard
 * violations.
 */
const CLASS_SCALE = 0.13;
const CLASS_EVIDENCE_LOGIT = 2;
const PRIOR_FREE_LOGIT = 0.2;
const VOI_COST_FACTOR = 0.15;
const SATISFICE_VOI_FACTOR = 0.25;
const MAX_STAKES = 4;
const MAX_TRACE_FUTURES = 40;
const MAX_LOG = 200;
const MAX_ITERATIONS = 240;
/** Lateral programs used as the capture segment of "brake/decelerate first" sequences, per side. */
const SEQUENCE_TAILS = Object.freeze({ left: Object.freeze([5, 3]), right: Object.freeze([6, 4]) });

const isNum = Number.isFinite;
const clamp = (v, lo, hi) => (v < lo ? lo : v > hi ? hi : v);
const sigmoid = (x) => 1 / (1 + Math.exp(-x));
const logit = (p) => Math.log(p / (1 - p));
const fmt = (v, d = 3) => (isNum(v) ? v.toFixed(d) : "-");

/**
 * E[max(0, c - X)] for X ~ Laplace(m, b). Outcome differences between programs are heavy-tailed
 * (calibration above), so the surrogate uses Laplace rather than Gaussian predictive distributions.
 */
function laplaceLower(c, m, b) {
  const d = c - m;
  return d <= 0 ? 0.5 * b * Math.exp(d / b) : d + 0.5 * b * Math.exp(-d / b);
}
/** E[max(0, a - max(X, f))]: improvement below `a`, bounded by the floor `f`. */
function truncatedImprovement(a, f, m, b) {
  return a > f ? Math.max(0, laplaceLower(a, m, b) - laplaceLower(f, m, b)) : 0;
}

const INDEX_META = Object.freeze(
  CATALOG.map((s) => {
    const lat = s.lateralOffsetM ?? 0;
    return Object.freeze({
      lateral: Math.abs(lat) > 0.2,
      brakes: (s.phase1?.brake ?? 0) > 0.05 || (s.phase2?.brake ?? 0) > 0.05 || (s.phase3?.brake ?? 0) > 0.05,
    });
  }),
);

function intrusivenessOf(s) {
  if (s.family !== SEQUENCE_FAMILY) return STRATEGY_INTRUSIVENESS[s.family] ?? 0.05;
  let m = 0;
  for (const seg of s.segments) m = Math.max(m, STRATEGY_INTRUSIVENESS[seg.strategy.family] ?? 0.05);
  return m;
}

/** Selection-score correction of sequences used by selectFuture (segment intrusiveness). */
function sequenceAdjustOf(s) {
  return s.family === SEQUENCE_FAMILY ? intrusivenessOf(s) - (STRATEGY_INTRUSIVENESS[SEQUENCE_FAMILY] ?? 0.05) : 0;
}

function speedDropOf(s) {
  const last = s.family === SEQUENCE_FAMILY ? s.segments[s.segments.length - 1].strategy : s;
  if (last.family === "brake" || last.family === "reverse") return 1;
  if (last.family === "minimum-risk") return 0.8;
  const sf = last.phase3?.speedFactor;
  return isNum(sf) ? clamp(1 - sf, 0, 1) : 0;
}

/** Catalogue index whose prior the selection uses for a strategy (selectFuture convention). */
function priorIndexOf(s) {
  return s.family === SEQUENCE_FAMILY ? s.primaryIndex : (s.variantOf ?? s.index);
}

function verdictOf(f) {
  const r = f.rollout;
  if (r.hardViolations.length) return `rejected:${r.hardViolations[0]}`;
  if (!r.accepted) return `soft:${r.softViolations[0] ?? "violation"}`;
  return (f.scenarioStats?.spread ?? 0) >= 0.25 ? "accepted-uncertain" : "accepted";
}

class VoiSearch {
  constructor(ws, context, cfg, complexity, budget, guidance, evaluator) {
    this.ws = ws;
    this.cfg = cfg;
    this.cx = complexity;
    this.budget = budget;
    this.gru = guidance.gru;
    this.learned = guidance.learned;
    this.ev = evaluator;
    const probs = guidance.prior.probs;
    this.probs = probs;
    this.priorActive = guidance.prior.source !== "uniform";
    let pMax = 0;
    for (let i = 0; i < probs.length; i++) if (probs[i] > pMax) pMax = probs[i];
    this.pMax = pMax;
    this.priorOrigin = guidance.prior.source === "gru-ppo" ? "rl-prior" : this.priorActive ? "learned-prior" : "coverage";
    this.useValue = cfg.learning.useValue !== false && Boolean(guidance.gru?.pc?.policy);
    this.dsp = cfg.learning.useDepthHead !== false && isNum(guidance.learned?.deepSearchProb) ? guidance.learned.deepSearchProb : null;
    const prev = context.previousStrategyIndex;
    this.prevIndex = Number.isInteger(prev) && prev >= 0 && prev < STRATEGY_COUNT ? prev : null;
    this.perRollout = budget.modeledRolloutMs;
    this.speedTerm = ws.ego.speed > 5;
    // Exact feasibility gates: the same rules make rolloutCandidateStrategy report "infeasible-strategy".
    const road = ws.road ?? {};
    const grip = clamp(ws.surface?.gripFactor ?? ws.ego.gripFactor ?? 1, 0.3, 1.2);
    const curb = 1.18 + 0.9 * Math.max(0, 1 - Math.min(1, grip));
    this.leftClamp = road.known ? Math.max(0.35, road.leftMarginM - curb) : 6.5;
    this.rightClamp = road.known ? Math.max(0.35, road.rightMarginM - curb) : 6.5;
    const hz = ws.hazards ?? {};
    const centerFree = (ws.corridors ?? []).find((c) => c.id === "CENTER")?.freeDistanceM ?? 99;
    this.reverseInfeasible = ws.ego.speed > 4.2 || Boolean(hz.forbidReverse) || !(hz.allForwardSealed || centerFree < 9);
    // Geometry that can make a 0.6 s prefix check conclusive (see prefixWorthwhile).
    const reach = Math.max(0, ws.ego.speed) * 0.6 + 6;
    this.mappedUnknownRoad = !road.known && (ws.map?.roads?.length ?? 0) > 0;
    this.staticNearby = false;
    for (const st of ws.map?.statics ?? ws.staticObstacles ?? []) {
      if (Math.hypot(fin(st.x) - ws.ego.x, fin(st.z) - ws.ego.z) <= reach + fin(st.halfExtent, 4)) {
        this.staticNearby = true;
        break;
      }
    }
    this.trackNearby = false;
    for (const q of ws.participants ?? []) {
      if (fin(q.confidence) < 0.6 || fin(q.positionStdM, 1) > 0.8 || q.observed === false) continue;
      if (Math.hypot(fin(q.relForwardM), fin(q.relRightM)) <= reach + 0.6 * Math.abs(fin(q.speed)) + 4) {
        this.trackNearby = true;
        break;
      }
    }
    // Value-of-information cost of one more rollout (selection-score units).
    const costScale = clamp(this.perRollout / 0.5, 0.6, 1.8);
    const dspFactor = this.dsp === null ? 1 : 1.6 - 1.2 * this.dsp;
    this.tau = VOI_COST_FACTOR * budget.satisficeRisk * costScale * dspFactor;
    // Surrogate confidence shrinks with prediction uncertainty and multi-modal participants.
    this.shrink = clamp(1 - 0.35 * complexity.uncertainty - 0.25 * complexity.modeAmbiguity, 0.45, 1);
    this.maxTrunks = this.dsp !== null && this.dsp >= 0.6 ? 2 : complexity.level === "extreme" ? 2 : 1;
    this.proposals = [];
    this.pool = [];
    this.evaluated = [];
    this.futures = [];
    this.keys = new Set();
    this.catalog = new Array(STRATEGY_COUNT);
    this.initialBatch = [];
    this.log = [];
    this.seq = 0;
    this.classStats = new Map();
    this.inc = null;
    this.incKey = Infinity;
    this.incHard = false;
    this.incAccepted = false;
    this.nEval = 0;
    this.nFree = 0;
    this.meanRiskFree = 0;
    this.incRiskPart = 1;
    this._pred = new Float64Array(3);
    this.hardMean = HARD_PENALTY + 1;
    this.hardSd = 0.2;
    this.vMean = 0;
    this.vRange = 0;
    this.maxEi = 0;
    this.valueCalls = 0;
    this.branchedTrunks = 0;
    this.sequencesProposed = false;
  }

  // ------------------------------------------------------------------------------------------
  // Bookkeeping
  // ------------------------------------------------------------------------------------------

  logOp(op, candidateId, detail) {
    if (this.log.length < MAX_LOG) this.log.push({ step: this.log.length, op, candidateId: candidateId ?? null, detail });
  }

  get used() {
    return this.ev.usedFutures;
  }

  canAfford(ms) {
    // The facade still evaluates the no-intervention counterfactual (one rollout) after the search.
    return this.ev.modeledLatencyMs + ms + this.perRollout <= this.budget.workBudgetMs + 1e-9;
  }

  clampLossOf(lat) {
    if (!(Math.abs(lat) > 0.2)) return 0;
    const t = clamp(lat, -this.rightClamp, this.leftClamp);
    return clamp(1 - Math.abs(t) / Math.abs(lat), 0, 1);
  }

  gateOf(s) {
    if (s.family === "reverse" && this.reverseInfeasible) return "gate-reverse-infeasible";
    let loss = this.clampLossOf(s.lateralOffsetM ?? 0);
    if (s.family === SEQUENCE_FAMILY) for (const seg of s.segments) loss = Math.max(loss, this.clampLossOf(seg.strategy.lateralOffsetM ?? 0));
    return loss > CLAMP_INFEASIBLE ? "gate-lateral-target-clamped-by-road" : null;
  }

  priorAdjOf(idx) {
    if (!this.priorActive || !(idx >= 0 && idx < STRATEGY_COUNT)) return 0;
    return selectionPriorPenalty(this.probs, this.pMax, idx, this.cfg);
  }

  /**
   * Expected selection key of a program apart from its predicted risk: intrusiveness, lateral and speed
   * terms, continuity with the committed plan and the prior term of the selection.
   */
  baseKeyOf(s) {
    let base = intrusivenessOf(s) + 0.008 * Math.min(1, Math.abs(s.lateralOffsetM ?? 0) / 5);
    if (this.speedTerm) base += 0.016 * speedDropOf(s);
    const prev = this.prevIndex;
    if (prev !== null) {
      const si = s.index;
      const vo = s.variantOf ?? null;
      if (si === prev || vo === prev) base -= 0.04;
      else {
        const a = CATALOG[prev].lateralOffsetM ?? 0;
        const b = s.family === "maintain" ? 0 : (CATALOG[vo ?? si]?.lateralOffsetM ?? 0);
        if (a * b < 0) base += 0.03;
      }
    }
    return base + this.priorAdjOf(priorIndexOf(s));
  }

  addProposal(f, kind, extra = {}) {
    const base = this.baseKeyOf(f.strategy);
    const p = {
      f,
      kind,
      seq: this.seq++,
      key: null,
      idx: extra.idx ?? priorIndexOf(f.strategy),
      cls: directionClass(f.strategy),
      prior: isNum(f.prior) ? f.prior : 1 / STRATEGY_COUNT,
      base,
      // Lowest key reachable with zero predicted risk (VOI improvement bound).
      floor: base - 0.006 - (this.useValue ? this.cfg.valueWeight : 0),
      gate: this.gateOf(f.strategy),
      parent: extra.parent ?? null,
      components: extra.components ?? null,
      spec: extra.spec ?? null,
      effect: extra.effect ?? null,
      round: extra.round ?? 0,
      bonus: 0,
      twin: null,
      children: null,
      ei: null,
      q: null,
      evaluated: false,
      hard: false,
      riskPart: 0,
      refined: false,
      branched: false,
      rechecked: false,
    };
    this.proposals.push(p);
    this.pool.push(p);
    return p;
  }

  // ------------------------------------------------------------------------------------------
  // Proposals
  // ------------------------------------------------------------------------------------------

  proposeInitial() {
    const probs = this.probs;
    for (let i = 0; i < STRATEGY_COUNT; i++) {
      this.keys.add(`c${i}`);
      this.catalog[i] = this.addProposal(catalogFuture(i, { origin: this.priorOrigin, prior: probs[i] }), "catalog", { idx: i });
    }
    const ranked = rankByPrior(probs);
    const n0 = Math.max(1, this.budget.initialFutures);
    const batch = [];
    const take = (p, origin) => {
      if (!p || p.gate || batch.includes(p) || batch.length >= n0) return;
      p.f.origin = origin;
      batch.push(p);
    };
    // Membership and order: continuity, the prior's best program, then one program per feasible direction
    // not yet represented (best prior first; a gated representative is replaced by the next program of the
    // same direction), the actor-critic's trim, then the remaining prior mass. Direction diversity comes
    // before the trim so that the first budget.minFutures evaluations never all share one manoeuvre.
    if (this.prevIndex !== null) take(this.catalog[this.prevIndex], "warm-start");
    if (this.priorActive) take(this.catalog[ranked[0]], this.priorOrigin);
    const trim = this.proposeTrim();
    const covered = new Set(batch.map((p) => p.cls));
    const coverage = [];
    for (const i of coverageIndices(this.ws, probs)) {
      let pick = this.catalog[i];
      if (pick.gate) {
        pick = null;
        for (const j of ranked) {
          if (DIRECTION_OF_INDEX[j] === DIRECTION_OF_INDEX[i] && !this.catalog[j].gate) {
            pick = this.catalog[j];
            break;
          }
        }
      }
      if (pick) coverage.push(pick);
    }
    for (const p of coverage) if (!covered.has(p.cls)) take(p, "coverage");
    if (trim) take(trim, "rl-trim");
    for (const p of coverage) take(p, "coverage");
    for (const i of ranked) take(this.catalog[i], this.priorOrigin);
    this.initialBatch = batch;
    for (const p of this.initialBatch) p.bonus = BATCH_BONUS;
    for (const p of this.catalog) if (!this.initialBatch.includes(p)) p.f.origin = this.priorOrigin;
    this.logOp(
      "propose",
      null,
      `batch ${this.initialBatch.map((p) => p.f.strategy.id).join(",")} | ${STRATEGY_COUNT} catalogue programs, prior=${this.priorActive ? this.priorOrigin : "uniform"}`,
    );
  }

  /** The actor-critic's own continuous action (trims) applied to its preferred program. */
  proposeTrim() {
    const g = this.gru;
    if (this.cfg.learning.useRlPrior === false || !g?.available || !g.trims || !Number.isInteger(g.topIndex)) return null;
    const idx = g.topIndex;
    if (idx === MAINTAIN_STRATEGY_INDEX || idx === REVERSE_STRATEGY_INDEX) return null;
    const base = CATALOG[idx];
    const side = Math.sign((base.lateralOffsetM ?? 0) || (base.phase1?.steerBias ?? 0));
    const steerScale = clamp(1 + 0.3 * fin(g.trims[0]) * side, 0.7, 1.3);
    const brakeScale = clamp(1 + 0.4 * fin(g.trims[1]), 0.6, 1.4);
    if (Math.abs(steerScale - 1) < 1e-3 && Math.abs(brakeScale - 1) < 1e-3) return null;
    const spec = { lat: 0, steer: steerScale, brake: brakeScale };
    const key = specKey(idx, spec);
    if (this.keys.has(key)) return null;
    this.keys.add(key);
    const f = variantFuture(idx, { steerScale, brakeScale }, { origin: "rl-trim", prior: this.probs[idx] });
    const p = this.addProposal(f, "trim", { idx, spec, effect: "trim" });
    p.twin = this.catalog[idx];
    return p;
  }

  /** Local refinements around an evaluated program (lateral target, steering and braking scales). */
  proposeRefinements(base) {
    base.refined = true;
    const idx = base.idx;
    if (base.kind === "sequence" || base.kind === "branch" || !(idx >= 0) || idx === REVERSE_STRATEGY_INDEX) return 0;
    const depth = (base.f.depth ?? 0) + 1;
    if (depth > this.budget.maxDepth) return 0;
    const meta = INDEX_META[idx];
    const s0 = base.spec ?? { lat: 0, steer: 1, brake: 1 };
    const specs = [];
    if (base.kind === "variant" && base.parent) {
      // Second round: continue the step that improved on the parent.
      const ps = base.parent.spec ?? { lat: 0, steer: 1, brake: 1 };
      if (base.key < base.parent.key) {
        specs.push({ lat: s0.lat + (s0.lat - ps.lat), steer: s0.steer * (s0.steer / ps.steer), brake: s0.brake * (s0.brake / ps.brake), effect: "step2" });
      }
    } else {
      if (meta.lateral) {
        specs.push({ lat: s0.lat - 0.7, steer: s0.steer, brake: s0.brake, effect: "lat-" });
        specs.push({ lat: s0.lat + 0.7, steer: s0.steer, brake: s0.brake, effect: "lat+" });
        if (meta.brakes) specs.push({ lat: s0.lat, steer: s0.steer * 1.22, brake: s0.brake * 1.25, effect: "steer+brake+" });
        specs.push({ lat: s0.lat, steer: s0.steer * 0.85, brake: s0.brake, effect: "steer-" });
        specs.push({ lat: s0.lat, steer: s0.steer * 1.12, brake: s0.brake, effect: "steer+" });
      }
      if (meta.brakes) {
        specs.push({ lat: s0.lat, steer: s0.steer, brake: s0.brake * 1.3, effect: "brake+" });
        specs.push({ lat: s0.lat, steer: s0.steer, brake: s0.brake * 0.7, effect: "brake-" });
      }
    }
    let added = 0;
    for (const sp of specs) {
      sp.steer = clamp(sp.steer, 0.6, 1.5);
      sp.brake = clamp(sp.brake, 0.5, 1.6);
      if (!meta.lateral) sp.lat = 0;
      const key = specKey(idx, sp);
      if (this.keys.has(key) || key === specKey(idx, { lat: 0, steer: 1, brake: 1 })) continue;
      this.keys.add(key);
      const f = variantFuture(
        idx,
        { lateralDeltaM: sp.lat, steerScale: sp.steer, brakeScale: sp.brake },
        { origin: "refine", parentId: base.f.id, depth, prior: this.probs[idx], note: key },
      );
      this.addProposal(f, "variant", { idx, parent: base, spec: sp, effect: sp.effect, round: base.round + 1 });
      added++;
    }
    if (added) this.logOp("refine", base.f.id, `${added} local refinements of ${base.f.strategy.id}`);
    return added;
  }

  /** Lateral side preference: evaluated lateral outcomes first, otherwise free corridor distance. */
  sideOrder() {
    const sides = [];
    for (const side of ["left", "right"]) {
      let best = null;
      for (const p of this.evaluated) {
        if (p.cls !== side || p.kind === "sequence" || p.kind === "branch") continue;
        if (!best || p.key < best.key) best = p;
      }
      let free = 0;
      for (const c of this.ws.corridors ?? []) {
        const s = c.id === "HARD_LEFT" || c.id === "MID_LEFT" || c.id === "SLIGHT_LEFT" ? "left" : c.id === "HARD_RIGHT" || c.id === "MID_RIGHT" || c.id === "SLIGHT_RIGHT" ? "right" : null;
        if (s === side && isNum(c.freeDistanceM)) free = Math.max(free, c.freeDistanceM);
      }
      sides.push({ side, best, free });
    }
    sides.sort((a, b) => {
      if (a.best && b.best) return a.best.key - b.best.key;
      if (a.best || b.best) return a.best ? -1 : 1;
      return b.free - a.free || (a.side === "left" ? -1 : 1);
    });
    return sides;
  }

  /** Multi-segment programs: brake or decelerate in lane first, then capture the freer lane. */
  proposeSequences() {
    this.sequencesProposed = true;
    const times = this.cfg.branching.branchTimesS?.length ? this.cfg.branching.branchTimesS : [0.45, 0.65];
    const tEarly = times[0];
    const tLate = times[times.length - 1];
    let added = 0;
    const sides = this.sideOrder();
    for (let si = 0; si < sides.length; si++) {
      const { side, best } = sides[si];
      let tailIdx = null;
      if (best && best.idx >= 0 && !CATALOG[best.idx].secondOffsetM && !best.gate) tailIdx = best.idx;
      if (tailIdx === null) {
        for (const i of SEQUENCE_TAILS[side]) {
          if (!this.catalog[i].gate) {
            tailIdx = i;
            break;
          }
        }
      }
      if (tailIdx === null) continue;
      const combos = si === 0 ? [[BRAKE_INDEX, tEarly], [BRAKE_INDEX, tLate], [DECEL_INDEX, tEarly], [DECEL_INDEX, tLate]] : [[BRAKE_INDEX, tLate], [DECEL_INDEX, tEarly]];
      const parent = best && !best.gate ? best : null;
      for (const [headIdx, t] of combos) {
        const key = `s${headIdx}@${t}>${tailIdx}`;
        if (this.keys.has(key)) continue;
        this.keys.add(key);
        const depth = parent ? (parent.f.depth ?? 0) + 1 : 0;
        const linked = parent && depth <= this.budget.maxDepth;
        let f;
        try {
          f = sequenceFuture([{ index: headIdx, startS: 0 }, { index: tailIdx, startS: t }], {
            origin: "refine",
            parentId: linked ? parent.f.id : null,
            depth: linked ? depth : 0,
            prior: Math.sqrt(this.probs[headIdx] * this.probs[tailIdx]),
            note: key,
          });
        } catch {
          continue;
        }
        const p = this.addProposal(f, "sequence", { idx: headIdx, parent: linked ? parent : null, components: [this.catalog[headIdx], this.catalog[tailIdx]] });
        if (p.gate) {
          this.pool.pop();
          this.proposals.pop();
          continue;
        }
        added++;
      }
    }
    if (added) this.logOp("refine", sides[0]?.best?.f.id ?? null, `${added} multi-segment programs (brake/decelerate, then capture the ${sides[0]?.side ?? "free"} lane)`);
    return added;
  }

  /**
   * Generate refinements / sequences when the incumbent is unsatisfying (or when forced: fixed-count
   * mode and an exhausted pool). Returns the number of new proposals.
   */
  expand(force) {
    if (!this.inc) return 0;
    if (!force && (!this.unsatisfying() || this.used < this.budget.minFutures)) return 0;
    let added = 0;
    const ranked = this.evaluated.filter((p) => p.kind !== "sequence" && p.kind !== "branch").sort((a, b) => a.key - b.key || a.seq - b.seq);
    let bases = 0;
    for (const p of ranked) {
      if (bases >= 2) break;
      if (!force && p.hard && !this.incHard) continue;
      bases++;
      if (!p.refined) added += this.proposeRefinements(p);
    }
    if (!this.sequencesProposed && (force || this.incHard || !this.incAccepted || this.incRiskPart > 2 * this.budget.satisficeRisk)) {
      added += this.proposeSequences();
    }
    if (!added && force) {
      for (const p of ranked) {
        if (!p.refined) {
          added += this.proposeRefinements(p);
          if (added) break;
        }
      }
    }
    return added;
  }

  unsatisfying() {
    if (!this.inc) return true;
    if (this.incHard || !this.incAccepted) return true;
    const st = this.inc.f.scenarioStats;
    if (st?.contactInSomeScenario || (st?.spread ?? 0) >= this.cfg.branching.minSpread) return true;
    return this.incRiskPart > this.budget.satisficeRisk;
  }

  // ------------------------------------------------------------------------------------------
  // Surrogate and value of information
  // ------------------------------------------------------------------------------------------

  keyOf(p) {
    const f = p.f;
    const r = f.rollout;
    let k = f.baseScore + sequenceAdjustOf(f.strategy) + this.priorAdjOf(priorIndexOf(f.strategy));
    if (r.hardViolations.length) k += HARD_PENALTY;
    else if (!r.accepted) k += SOFT_PENALTY;
    if (f.contingency && isNum(f.contingency.expectedRisk)) {
      k += 0.5 * (f.contingency.expectedRisk - r.cumulativeRisk) + 0.5 * (f.contingency.cvar90 - r.cvar90Risk);
    }
    if (isNum(f.rlValue) && this.vRange > 1e-6 && this.cfg.learning.selectionTerms !== false) k -= this.cfg.valueWeight * clamp(((f.rlValue - this.vMean) / this.vRange) * 2, -1, 1);
    return k;
  }

  refreshStats() {
    let vn = 0;
    let vSum = 0;
    let vMin = Infinity;
    let vMax = -Infinity;
    for (const p of this.evaluated) {
      const v = p.f.rlValue;
      if (!isNum(v)) continue;
      vn++;
      vSum += v;
      if (v < vMin) vMin = v;
      if (v > vMax) vMax = v;
    }
    this.vMean = vn > 1 ? vSum / vn : 0;
    this.vRange = vn > 1 ? vMax - vMin : 0;
    let inc = null;
    let incKey = Infinity;
    let nCat = 0;
    let nFree = 0;
    let sumR = 0;
    let nHard = 0;
    let sumH = 0;
    let sumH2 = 0;
    const cls = this.classStats;
    cls.clear();
    for (const p of this.evaluated) {
      p.key = this.keyOf(p);
      if (p.key < incKey - 1e-12) {
        inc = p;
        incKey = p.key;
      }
      if (p.hard) {
        nHard++;
        sumH += p.key;
        sumH2 += p.key * p.key;
      }
      // Direction-class evidence and base rates use independent catalogue programs only (refinements
      // and continuations are near-copies of their parents).
      if (p.kind !== "catalog") continue;
      nCat++;
      let c = cls.get(p.cls);
      if (!c) {
        c = { n: 0, free: 0, minRisk: Infinity };
        cls.set(p.cls, c);
      }
      c.n++;
      if (!p.hard) {
        nFree++;
        sumR += p.riskPart;
        c.free++;
        if (p.riskPart < c.minRisk) c.minRisk = p.riskPart;
      }
    }
    this.nEval = nCat;
    this.nFree = nFree;
    this.meanRiskFree = nFree ? sumR / nFree : 0;
    if (nHard) {
      this.hardMean = sumH / nHard;
      this.hardSd = 0.08 + (nHard > 1 ? Math.sqrt(Math.max(0, sumH2 / nHard - this.hardMean * this.hardMean)) : 0.12);
    }
    this.inc = inc;
    this.incKey = incKey;
    this.incHard = Boolean(inc && inc.hard);
    this.incAccepted = Boolean(inc && inc.f.rollout.accepted);
    this.incRiskPart = inc ? inc.riskPart : 1;
  }

  /** Evaluated program a proposal modifies (its parent, or the base program of the actor-critic trim). */
  relativeOf(p) {
    if (p.parent) return p.parent;
    return p.twin && p.twin.evaluated ? p.twin : null;
  }

  /**
   * Surrogate prediction for a pending proposal: [P(free of hard violations), median selection key if
   * free, Laplace scale].
   */
  predict(p) {
    const out = this._pred;
    out[0] = 0;
    out[1] = 0;
    out[2] = 0.01;
    if (p.gate) return out;
    const pre = p.f.prefix;
    if (pre?.guaranteedHardViolation) return out;
    const cx = this.cx.score;
    const rel = this.relativeOf(p);
    let q;
    let mu;
    let b;
    if (rel && (p.kind === "variant" || p.kind === "trim")) {
      const eff = REFINEMENT_EFFECT[p.effect] ?? REFINEMENT_EFFECT.trim;
      if (rel.hard) {
        q = eff.repair;
        mu = rel.key - HARD_PENALTY;
        b = 0.12;
      } else {
        q = 1 - eff.breaks;
        mu = rel.key + eff.mu;
        b = eff.b;
      }
    } else if (rel && p.kind === "branch") {
      q = rel.hard ? BRANCH_FREE_RATE.hard : BRANCH_FREE_RATE.free;
      mu = rel.hard ? rel.key - HARD_PENALTY : rel.key;
      b = 0.08;
    } else if (p.kind === "sequence") {
      const st = (c) => (c && c.evaluated ? (c.hard ? "H" : "F") : "U");
      const [head, tail] = p.components ?? [null, null];
      q = SEQUENCE_FREE_RATE[st(head) + st(tail)] * (this.incHard ? SEQUENCE_ALL_HARD_FACTOR : 1);
      // A capture that leaves the road or is infeasible fails for geometric reasons that a delayed
      // start does not remove.
      if (tail?.evaluated && tail.hard && tail.f.rollout.hardViolations.every((h) => GEOMETRIC_VIOLATIONS.has(h))) q *= 0.1;
      let r = Infinity;
      for (const c of p.components ?? []) if (c && c.evaluated && !c.hard && c.riskPart < r) r = c.riskPart;
      mu = p.base + (isNum(r) ? r - 0.03 : this.nFree ? this.meanRiskFree : 0.06 + 0.25 * cx);
      b = 0.1;
    } else {
      let lg = logit((this.nFree + 1) / (this.nEval + 2));
      // The GRU prior ranks the eventually selected program first 3.7x more often than chance but is
      // only weakly informative about hard violations (P(free) 0.48 at rank 0-1 vs 0.37 beyond rank 4).
      if (this.priorActive) lg += PRIOR_FREE_LOGIT * clamp(Math.log(p.prior * STRATEGY_COUNT), -2.5, 2.5);
      const c = this.classStats.get(p.cls);
      if (c) lg += clamp(CLASS_EVIDENCE_LOGIT * (2 * c.free - c.n), -3.5, 3.5);
      q = sigmoid(lg * this.shrink);
      if (c && c.free) {
        mu = p.base + c.minRisk;
        b = CLASS_SCALE;
      } else {
        mu = p.base + (this.nFree ? this.meanRiskFree : 0.06 + 0.25 * cx);
        b = 0.18;
      }
    }
    if (pre?.likelyHardViolation) q *= 0.2;
    out[0] = q;
    out[1] = mu;
    out[2] = Math.max(0.003, b);
    return out;
  }

  /** Expected improvement of the incumbent's selection key from evaluating `p`. */
  eiOf(p) {
    if (!this.inc) return Infinity;
    const a = this.incKey;
    const pr = this.predict(p);
    const q = pr[0];
    p.q = q;
    let ei = 0;
    if (q > 0 && a > p.floor) ei = q * truncatedImprovement(a, p.floor, pr[1], pr[2]);
    if (this.incHard && !p.gate) {
      // Minimum-harm tier: another colliding program may still shed more energy or avoid VRU/tanker harm.
      ei += (1 - q) * 0.3 * laplaceLower(a, this.hardMean, this.hardSd);
      if (p.cls === "min-risk" || p.cls === "brake") ei += 0.02;
    }
    return ei;
  }

  /**
   * Stakes of further search: improvements matter more while the incumbent's risk is far above what is
   * acceptable to stop on under the current urgency (budget.satisficeRisk).
   */
  stakes() {
    return clamp(this.incRiskPart / Math.max(1e-3, this.budget.satisficeRisk), 1, MAX_STAKES);
  }

  pickBest(allowGated = false) {
    let best = null;
    let bestPr = -Infinity;
    let maxEi = 0;
    let w = 0;
    for (let i = 0; i < this.pool.length; i++) {
      const p = this.pool[i];
      if (p.f.status !== "pending") continue;
      this.pool[w++] = p;
      if (p.gate && !allowGated) continue;
      const ei = this.eiOf(p);
      p.ei = ei;
      if (ei > maxEi) maxEi = ei;
      const pr = p.gate ? -1 : ei + p.bonus;
      p.f.priority = isNum(pr) ? pr : 1;
      if (
        !best ||
        pr > bestPr + 1e-12 ||
        (Math.abs(pr - bestPr) <= 1e-12 && (p.prior > best.prior + 1e-12 || (Math.abs(p.prior - best.prior) <= 1e-12 && p.seq < best.seq)))
      ) {
        best = p;
        bestPr = pr;
      }
    }
    this.pool.length = w;
    this.maxEi = maxEi;
    return best;
  }

  // ------------------------------------------------------------------------------------------
  // Evaluation, RL value, pruning, branching
  // ------------------------------------------------------------------------------------------

  evaluate(p, why) {
    const f = p.f;
    if (why === "best-first" && this.incHard && p.kind === "catalog" && p.cls === "min-risk" && !this.initialBatch.includes(p)) f.origin = "fallback";
    this.ev.evaluate(f);
    p.evaluated = true;
    p.hard = f.rollout.hardViolations.length > 0;
    p.riskPart = 0.5 * f.rollout.cumulativeRisk + 0.5 * f.rollout.cvar90Risk;
    this.evaluated.push(p);
    this.futures.push(f);
    if (p.kind === "branch" && p.parent) annotateContingency([p.parent.f, ...p.parent.children.filter((c) => c.evaluated).map((c) => c.f)]);
    this.refreshStats();
    this.logOp(
      "evaluate",
      f.id,
      `${why} ${f.strategy.id} ei=${p.ei === null ? "init" : fmt(p.ei, 4)} q=${p.q === null ? "-" : fmt(p.q, 2)} risk=${fmt(f.rollout.cumulativeRisk)} spread=${fmt(f.scenarioStats?.spread ?? 0, 2)} ${verdictOf(f)}`,
    );
    this.updateValues();
    this.pruneGated();
  }

  /** Exact gates: once a hard-violation-free incumbent exists a gated program can never be selected. */
  pruneGated() {
    if (this.budget.fixed || !this.inc || this.incHard) return;
    for (const p of this.pool) {
      if (!p.gate || p.f.status !== "pending") continue;
      this.ev.markDominated(p.f, p.gate);
      this.futures.push(p.f);
      this.logOp("prune", p.f.id, `${p.f.strategy.id} ${p.gate} (exact infeasible-strategy rule)`);
    }
  }

  /** RL critic value at the rollout tail for the most promising hard-violation-free futures. */
  updateValues() {
    if (!this.useValue) return;
    const top = this.evaluated.filter((p) => !p.hard).sort((a, b) => a.key - b.key || a.seq - b.seq);
    let changed = false;
    const reserve = this.used < this.budget.minFutures ? (this.budget.minFutures - this.used) * this.perRollout : 0;
    for (let i = 0; i < top.length && i < 3; i++) {
      const f = top[i].f;
      if (f.rlValue !== null) continue;
      if (!this.canAfford(this.cfg.costModel.valueMs + reserve)) break;
      this.ev.tailValue(f, this.gru);
      this.valueCalls++;
      changed = true;
    }
    if (changed) this.refreshStats();
  }

  isWeak(p) {
    if (p.kind === "variant" && p.parent && !p.parent.hard) return false;
    if ((p.q ?? 0.5) < 0.5) return true;
    if (this.priorActive && p.prior < 1 / STRATEGY_COUNT) return true;
    const c = this.classStats.get(p.cls);
    return Boolean(c && c.n > c.free);
  }

  /**
   * A 0.6 s prefix can only prove a violation when the geometry is tight: a lateral target near the
   * drivable edge, an unknown lane frame over mapped roads, a static obstacle within reach, or (for the
   * likely-overlap rule) a confidently tracked participant close by. On the development scenarios the
   * check never pruned outside these cases, so it is skipped there to save modelled latency.
   */
  prefixWorthwhile(p, allowLikely) {
    const s = p.f.strategy;
    let lat = s.lateralOffsetM ?? 0;
    if (s.family === SEQUENCE_FAMILY) {
      for (const seg of s.segments) if (Math.abs(seg.strategy.lateralOffsetM ?? 0) > Math.abs(lat)) lat = seg.strategy.lateralOffsetM ?? 0;
    }
    if (Math.abs(lat) > 0.2) {
      const room = lat > 0 ? this.leftClamp : this.rightClamp;
      if (Math.abs(lat) > room - 0.4 || this.mappedUnknownRoad) return true;
    }
    return this.staticNearby || (allowLikely && this.trackNearby);
  }

  /** Exact prefix dominance of weak proposals, only once a hard-violation-free incumbent exists. */
  tryPrune(p) {
    if (this.budget.fixed || !this.inc || this.incHard || p.gate) return false;
    const f = p.f;
    if (f.prefix || !this.isWeak(p)) return false;
    const allowLikely = this.incAccepted && this.inc.f.rollout.cvar90Risk <= 2 * this.budget.satisficeRisk;
    if (!this.prefixWorthwhile(p, allowLikely)) return false;
    const minLeft = Math.max(0, this.budget.minFutures - this.used);
    if (!this.canAfford(this.cfg.costModel.prefixMs + (1 + minLeft) * this.perRollout)) return false;
    const pruned = this.ev.pruneIfDominated(f, { allowLikely });
    if (pruned) {
      this.futures.push(f);
      this.logOp("prune", f.id, `${f.strategy.id} ${f.pruneReason}`);
      return true;
    }
    this.logOp("prefix", f.id, `${f.strategy.id} prefix ${f.prefix.feasible ? "feasible" : f.prefix.reasons.join("+")}`);
    return false;
  }

  /** Contingency branching of promising futures (near the incumbent's tier and key) with a large cross-scenario risk spread. */
  maybeBranch() {
    if (this.budget.fixed || !this.budget.branchingAllowed || this.branchedTrunks >= this.maxTrunks || !this.inc) return;
    const minSpread = this.cfg.branching.minSpread;
    const ranked = this.evaluated.filter((p) => !p.branched && p.kind !== "branch" && p.kind !== "sequence").sort((a, b) => a.key - b.key || a.seq - b.seq);
    for (const trunk of ranked) {
      if (trunk.key > this.incKey + PROMISING_MARGIN) break;
      if (trunk.hard && !this.incHard) continue;
      if ((trunk.f.scenarioStats?.spread ?? 0) < minSpread) continue;
      if ((trunk.f.depth ?? 0) + 1 > this.budget.maxDepth) continue;
      this.branch(trunk);
      if (this.branchedTrunks >= this.maxTrunks) return;
    }
  }

  continuationsFor(trunk, k) {
    const tCls = trunk.cls;
    const cands = [];
    for (let i = 0; i < STRATEGY_COUNT; i++) {
      if (i === trunk.idx || i === REVERSE_STRATEGY_INDEX || this.catalog[i].gate) continue;
      const cp = this.catalog[i];
      cands.push({ i, cls: DIRECTION_OF_INDEX[i], rank: cp.evaluated ? cp.key : HARD_PENALTY + 2 - cp.prior, seq: cp.seq });
    }
    cands.sort((a, b) => a.rank - b.rank || a.seq - b.seq);
    const out = [];
    const usedCls = new Set([tCls]);
    if (tCls !== "brake" && !this.catalog[BRAKE_INDEX].gate && trunk.idx !== BRAKE_INDEX) {
      out.push(BRAKE_INDEX);
      usedCls.add("brake");
    }
    for (const c of cands) {
      if (out.length >= k) break;
      if (usedCls.has(c.cls) || out.includes(c.i)) continue;
      out.push(c.i);
      usedCls.add(c.cls);
    }
    for (const c of cands) {
      if (out.length >= k) break;
      if (!out.includes(c.i)) out.push(c.i);
    }
    return out;
  }

  branch(trunk) {
    trunk.branched = true;
    const remaining = this.budget.maxFutures - this.used;
    if (remaining < 2 || this.ev.exhausted()) return;
    const maxK = this.cfg.branching.maxBranchesPerTrunk ?? 3;
    const k = Math.max(1, Math.min(maxK, remaining >= 5 ? maxK : 2, remaining));
    const times = this.cfg.branching.branchTimesS?.length ? this.cfg.branching.branchTimesS : [0.45, 0.65];
    const tb = this.cx.minTtcS < 2.2 ? times[0] : times[times.length - 1];
    const conts = this.continuationsFor(trunk, k);
    const childProps = [];
    for (const ci of conts) {
      const key = `b${trunk.seq}@${tb}>${ci}`;
      if (this.keys.has(key)) continue;
      const [f] = branchFutures(trunk.f, tb, [ci], { prior: this.probs[ci] });
      if (!f) continue;
      this.keys.add(key);
      childProps.push(this.addProposal(f, "branch", { parent: trunk }));
    }
    if (!childProps.length) return;
    trunk.children = childProps;
    this.branchedTrunks++;
    const members = [trunk.f];
    let evaluatedChildren = 0;
    for (const p of childProps) {
      if (p.gate || this.ev.exhausted()) continue;
      this.ev.evaluate(p.f);
      p.evaluated = true;
      p.hard = p.f.rollout.hardViolations.length > 0;
      p.riskPart = 0.5 * p.f.rollout.cumulativeRisk + 0.5 * p.f.rollout.cvar90Risk;
      this.evaluated.push(p);
      this.futures.push(p.f);
      members.push(p.f);
      evaluatedChildren++;
      this.logOp("evaluate", p.f.id, `branch ${p.f.strategy.id} risk=${fmt(p.f.rollout.cumulativeRisk)} spread=${fmt(p.f.scenarioStats?.spread ?? 0, 2)} ${verdictOf(p.f)}`);
    }
    const info = evaluatedChildren ? annotateContingency(members) : null;
    this.refreshStats();
    this.logOp(
      "branch",
      trunk.f.id,
      `t=${tb}s spread=${fmt(trunk.f.scenarioStats?.spread ?? 0, 2)} continuations=${conts.map((i) => CATALOG[i].id).join(",")} evaluated=${evaluatedChildren} contingencyRisk=${info ? fmt(info.expectedRisk) : "n/a"} trunkRisk=${fmt(trunk.f.rollout.cumulativeRisk)}`,
    );
    this.updateValues();
    this.pruneGated();
  }

  // ------------------------------------------------------------------------------------------
  // Search loops
  // ------------------------------------------------------------------------------------------

  exhaustReason() {
    return this.used >= this.budget.maxFutures ? "budget-exhausted" : "work-budget-exhausted";
  }

  stop(reason) {
    this.logOp(
      "stop",
      this.inc?.f.id ?? null,
      `${reason} voi=${fmt(this.maxEi, 4)} stakes=${fmt(this.inc ? this.stakes() : 1, 2)} tau=${fmt(this.tau, 4)} used=${this.used}/${this.budget.maxFutures} incumbent=${this.inc ? `${this.inc.f.strategy.id} key=${fmt(this.incKey)}` : "none"}`,
    );
    return reason;
  }

  /**
   * Satisficing under urgency: an accepted, certain incumbent whose CVaR is within budget.satisficeRisk
   * stops on a relaxed value-of-information test (remaining gains are mostly comfort/intrusiveness).
   */
  satisficed() {
    if (!this.inc || !this.incAccepted) return false;
    const st = this.inc.f.scenarioStats;
    if (st?.contactInSomeScenario || (st?.spread ?? 0) >= this.cfg.branching.minSpread) return false;
    const sat = this.budget.satisficeRisk;
    return this.inc.f.rollout.cvar90Risk <= sat && this.maxEi < SATISFICE_VOI_FACTOR * sat;
  }

  run() {
    this.proposeInitial();
    return this.budget.fixed ? this.runFixed() : this.runAdaptive();
  }

  runAdaptive() {
    const b = this.budget;
    for (const p of this.initialBatch) {
      if (this.used >= b.minFutures) break;
      if (p.f.status !== "pending") continue;
      if (this.ev.exhausted()) return this.stop(this.exhaustReason());
      this.evaluate(p, "initial");
      this.maybeBranch();
    }
    for (let iter = 0; iter < MAX_ITERATIONS; iter++) {
      if (this.ev.exhausted()) return this.stop(this.exhaustReason());
      this.expand(false);
      let pick = this.pickBest();
      if (this.used >= b.minFutures && this.inc && !this.incHard) {
        if (this.satisficed()) return this.stop(this.cx.level === "simple" ? "trivial-safe" : "voi-converged");
        if (this.maxEi * this.stakes() < this.tau) return this.stop("voi-converged");
      }
      if (!pick) {
        if (this.expand(true)) pick = this.pickBest();
        if (!pick) return this.stop("no-candidates");
      }
      if (this.tryPrune(pick)) continue;
      if (pick.f.prefix?.likelyHardViolation && !pick.rechecked) {
        // The prefix check lowered its chance; re-rank before spending a rollout on it.
        pick.rechecked = true;
        continue;
      }
      this.evaluate(pick, pick.bonus > 0 ? "batch" : "best-first");
      this.maybeBranch();
    }
    return this.stop("max-iterations");
  }

  /** Fixed-count ablation: the same ordering, exactly budget.maxFutures, no early stop / branching / pruning. */
  runFixed() {
    const n = this.budget.maxFutures;
    for (const p of this.initialBatch) {
      if (this.used >= n || this.ev.exhausted()) break;
      if (p.f.status === "pending") this.evaluate(p, "initial");
    }
    for (let iter = 0; iter < MAX_ITERATIONS && this.used < n; iter++) {
      if (this.ev.exhausted()) break;
      let pick = this.pickBest(true);
      if (!pick || this.pool.length < 3) {
        if (this.expand(true)) pick = this.pickBest(true);
        if (!pick) return this.stop("no-candidates");
      }
      this.evaluate(pick, "best-first");
    }
    return this.stop(this.exhaustReason());
  }

  /** Evaluated and pruned futures in order, then the best unexplored proposals (bounded list). */
  traceFutures() {
    const out = this.futures.slice();
    const pending = this.pool.filter((p) => p.f.status === "pending");
    for (const p of pending) if (p.ei === null) p.ei = this.inc ? this.eiOf(p) : 0;
    pending.sort((a, b) => (b.ei + b.bonus) - (a.ei + a.bonus) || b.prior - a.prior || a.seq - b.seq);
    for (const p of pending) {
      if (out.length >= MAX_TRACE_FUTURES) break;
      if (p.f.parentId && !p.parent?.f.id) continue;
      p.f.priority = isNum(p.ei) ? p.ei + p.bonus : 0;
      this.ev.assignId(p.f);
      out.push(p.f);
    }
    return out;
  }
}

function fin(v, d = 0) {
  return isNum(v) ? v : d;
}

function specKey(idx, sp) {
  return `v${idx}:${sp.lat.toFixed(2)}:${sp.steer.toFixed(3)}:${sp.brake.toFixed(3)}`;
}

/**
 * @param {object} worldState legal estimated snapshot (never mutated)
 * @param {{ temporalPolicy?, observationWindow?, residualModel?, previousStrategyIndex?, futuresPrior? }} context
 * @param {object} config resolved Parallel Futures config (resolvePfConfig)
 */
export function searchFutures(worldState, context = {}, config = null) {
  const cfg = config ?? resolvePfConfig();
  const ctx = context ?? {};
  const complexity = assessSituationComplexity(worldState);
  const budget = computeExplorationBudget(complexity, worldState, cfg);
  const gru = temporalPolicyGuidance(worldState, ctx);
  const learned = futuresPriorGuidance(worldState, complexity, gru, ctx, cfg);
  const prior = combineProposalPrior(gru, learned, cfg);
  const evaluator = createFuturesEvaluator(worldState, ctx, cfg, budget);
  const search = new VoiSearch(worldState, ctx, cfg, complexity, budget, { gru, learned, prior }, evaluator);
  const stopReason = search.run();
  const futures = search.traceFutures();
  return { futures, stopReason, searchLog: search.log, evaluator, complexity, budget, guidance: { gru, learned, prior } };
}
