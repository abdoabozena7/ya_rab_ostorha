/**
 * Shared contracts for Parallel Futures (parallel-futures-v1): adaptive counterfactual multi-step
 * trajectory exploration for the emergency intelligence, and the telemetry schema that the cinematic
 * presentation replays.
 *
 * Three time domains are kept apart in every trace:
 *  - simulation time  (`tick`, `tS`): the World tick of the estimated snapshot the search started from;
 *  - planning time    (`timing.planningWallMs`, `timing.modeledLatencyMs`): real/modelled computation;
 *  - cinematic time   : never stored here; the presentation derives it from the trace when replaying.
 *
 * Hypothetical ego vehicles exist only inside these traces (isolated predictive rollouts); they are
 * never World actors. Every candidate originates from the single `initialState` snapshot.
 *
 * Research prototype: simulation-based emergency-intervention research, not a certified safety system.
 */

export const PARALLEL_FUTURES_VERSION = "parallel-futures-v1";
export const PF_TRACE_SCHEMA = "parallel-futures-trace-v1";
export const PF_SYSTEM_ID = "parallel-futures-v1";

/**
 * Integrated-controller system ids backed by Parallel Futures:
 *  - parallel-futures-v1: default adaptive engine with GRU + Futures Prior Network guidance;
 *  - parallel-futures-fixed: fixed-order engine with a fixed future count (comparison baseline);
 *  - parallel-futures-no-learning: default engine with every learned component disabled (RL ablation).
 */
export const PF_SYSTEM_IDS = Object.freeze(["parallel-futures-v1", "parallel-futures-fixed", "parallel-futures-no-learning"]);

export const PF_CANDIDATE_ORIGINS = Object.freeze([
  "rl-prior", // proposed by the temporal GRU actor-critic prior
  "rl-trim", // the actor-critic's own continuous trim applied to a strategy
  "learned-prior", // proposed by the Futures Prior Network (expert iteration)
  "coverage", // structural direction coverage (brake / left / right / maintain ...)
  "warm-start", // continuation of the previously committed plan
  "refine", // local continuous refinement around a promising candidate
  "sample", // sampling-based optimiser draw
  "branch", // contingency continuation after an uncertainty branch point
  "tree-expansion", // tree-search child
  "fallback", // minimum-risk fallback guarantee
]);

export const PF_CANDIDATE_STATUS = Object.freeze(["evaluated", "pruned-prefix", "pruned-dominated", "unexplored"]);

/** Presentation verdicts. `selected` overrides; rejected = hard violation or pruned infeasible. */
export const PF_VERDICTS = Object.freeze(["selected", "accepted", "uncertain", "rejected", "pruned", "unexplored"]);

export const PF_COMPLEXITY_LEVELS = Object.freeze(["simple", "moderate", "complex", "extreme"]);

export const PF_STOP_REASONS = Object.freeze([
  "voi-converged",
  "budget-exhausted",
  "work-budget-exhausted",
  "trivial-safe",
  "no-candidates",
  "max-iterations",
  "tree-converged",
]);

export const PF_MAJOR_REASONS = Object.freeze([
  "initial-commit",
  "strategy-switch",
  "minimum-risk-fallback",
  "committed-plan-unsafe",
]);

export const PF_RISK_KEYS = Object.freeze([
  "frontal",
  "rear",
  "lateral",
  "vru",
  "heavy",
  "boundary",
  "stability",
  "feasibility",
  "uncertainty",
  "secondary",
]);

/** Thresholds for labelling prediction uncertainty of a candidate across world-model scenarios. */
export const PF_UNCERTAINTY_THRESHOLDS = Object.freeze({
  uncertainSpread: 0.25, // max - min cumulative risk across likely scenarios
  highlyUncertainSpread: 0.5,
  uncertainStd: 0.12,
});

/** Sampling interval of trajectories stored in traces (s). */
export const PF_TRACE_SAMPLE_S = 0.1;

export function uncertaintyLabel(spread, std) {
  const s = Number.isFinite(spread) ? spread : 0;
  const d = Number.isFinite(std) ? std : 0;
  if (s >= PF_UNCERTAINTY_THRESHOLDS.highlyUncertainSpread) return "highly-uncertain";
  if (s >= PF_UNCERTAINTY_THRESHOLDS.uncertainSpread || d >= PF_UNCERTAINTY_THRESHOLDS.uncertainStd) return "uncertain";
  return "certain";
}

/**
 * Verdict of one candidate from its own evaluation (never from presentation logic).
 * - pruned / unexplored come from the search status;
 * - rejected: at least one hard violation (collision, VRU sanctuary, road departure, infeasible ...);
 * - uncertain: no hard violation but soft (occlusion-margin) violations, a contact in some likely
 *   scenario, or a large spread of risk across world-model scenarios;
 * - accepted otherwise. The selected candidate is marked separately by the selection.
 */
export function classifyCandidateVerdict(candidate, selectedId = null) {
  if (selectedId !== null && candidate.id === selectedId) return "selected";
  if (candidate.status === "pruned-prefix" || candidate.status === "pruned-dominated") return "pruned";
  if (candidate.status === "unexplored" || !candidate.evaluation) return "unexplored";
  const ev = candidate.evaluation;
  if ((ev.hardViolations?.length ?? 0) > 0) return "rejected";
  const unc = ev.uncertainty?.label ?? "certain";
  if ((ev.softViolations?.length ?? 0) > 0 || unc !== "certain" || ev.uncertainty?.contactInSomeScenario === true) {
    return "uncertain";
  }
  return "accepted";
}

const isFiniteNum = (v) => typeof v === "number" && Number.isFinite(v);

function checkPoints(points, label, errors, { requireSegment = false } = {}) {
  if (!Array.isArray(points) || points.length < 2) {
    errors.push(`${label}: needs >= 2 points`);
    return;
  }
  let lastT = -Infinity;
  for (let i = 0; i < points.length; i++) {
    const p = points[i];
    if (!p || !isFiniteNum(p.t) || !isFiniteNum(p.x) || !isFiniteNum(p.z)) {
      errors.push(`${label}[${i}]: t/x/z must be finite`);
      return;
    }
    if (p.t < lastT - 1e-9) {
      errors.push(`${label}[${i}]: time must be non-decreasing`);
      return;
    }
    if (requireSegment && !Number.isInteger(p.segment)) {
      errors.push(`${label}[${i}]: segment index required`);
      return;
    }
    lastT = p.t;
  }
}

/**
 * Structural and semantic validation of a planning trace. Returns { ok, errors }.
 * The presentation must refuse to render a trace that does not validate.
 */
export function validatePlanningTrace(trace) {
  const errors = [];
  if (!trace || typeof trace !== "object") return { ok: false, errors: ["trace must be an object"] };
  if (trace.schema !== PF_TRACE_SCHEMA) errors.push(`schema must be ${PF_TRACE_SCHEMA}`);
  if (trace.version !== PARALLEL_FUTURES_VERSION) errors.push(`version must be ${PARALLEL_FUTURES_VERSION}`);
  if (typeof trace.traceId !== "string" || !trace.traceId) errors.push("traceId required");
  if (!Number.isInteger(trace.tick)) errors.push("tick (simulation domain) must be an integer");
  if (!isFiniteNum(trace.tS)) errors.push("tS (simulation seconds) must be finite");
  const timing = trace.timing;
  if (!timing || !isFiniteNum(timing.planningWallMs) || !isFiniteNum(timing.modeledLatencyMs) || !isFiniteNum(timing.deadlineMs)) {
    errors.push("timing.planningWallMs / modeledLatencyMs / deadlineMs required (planning domain)");
  }
  if (trace.legalSensorOnly !== true && trace.oracle !== true) errors.push("non-oracle traces must be legalSensorOnly");
  if (trace.oracle === true && !String(trace.oracleLabel ?? "").includes("ORACLE")) errors.push("oracle traces must carry an ORACLE label");
  const init = trace.initialState;
  if (!init?.ego || !isFiniteNum(init.ego.x) || !isFiniteNum(init.ego.z) || !isFiniteNum(init.ego.heading) || !isFiniteNum(init.ego.speed)) {
    errors.push("initialState.ego pose/speed required");
  }
  if (!Array.isArray(init?.participants)) errors.push("initialState.participants must be an array");
  const cx = trace.complexity;
  if (!cx || !isFiniteNum(cx.score) || !PF_COMPLEXITY_LEVELS.includes(cx.level)) errors.push("complexity.score/level required");
  const budget = trace.budget;
  if (!budget || !Number.isInteger(budget.maxFutures) || !budget.used || !Number.isInteger(budget.used.futures)) {
    errors.push("budget.maxFutures and budget.used.futures required");
  } else {
    if (budget.used.futures > budget.maxFutures) errors.push("budget exceeded: used.futures > maxFutures");
    if (!PF_STOP_REASONS.includes(budget.stopReason)) errors.push(`budget.stopReason must be one of ${PF_STOP_REASONS.join(",")}`);
  }
  const candidates = trace.candidates;
  if (!Array.isArray(candidates) || candidates.length === 0) {
    errors.push("candidates must be a non-empty array");
    return { ok: errors.length === 0, errors };
  }
  const ids = new Set();
  const orders = new Set();
  let evaluated = 0;
  let selectedCount = 0;
  for (const c of candidates) {
    const label = `candidate ${c?.id ?? "?"}`;
    if (typeof c?.id !== "string" || !c.id) {
      errors.push("candidate id required");
      continue;
    }
    if (ids.has(c.id)) errors.push(`${label}: duplicate id`);
    ids.add(c.id);
    if (!PF_CANDIDATE_ORIGINS.includes(c.origin)) errors.push(`${label}: unknown origin ${c.origin}`);
    if (!PF_CANDIDATE_STATUS.includes(c.status)) errors.push(`${label}: unknown status ${c.status}`);
    if (!PF_VERDICTS.includes(c.verdict)) errors.push(`${label}: unknown verdict ${c.verdict}`);
    if (!Number.isInteger(c.depth) || c.depth < 0) errors.push(`${label}: depth must be a non-negative integer`);
    if (!Array.isArray(c.segments) || c.segments.length === 0) errors.push(`${label}: action sequence (segments) required`);
    else {
      let lastStart = -Infinity;
      for (const s of c.segments) {
        if (typeof s.strategyId !== "string" || !isFiniteNum(s.startS) || !isFiniteNum(s.endS) || s.endS <= s.startS) {
          errors.push(`${label}: invalid segment`);
          break;
        }
        if (s.startS < lastStart) errors.push(`${label}: segments must be ordered`);
        lastStart = s.startS;
      }
    }
    if (c.verdict === "selected") selectedCount++;
    if (c.status === "evaluated") {
      evaluated++;
      if (!Number.isInteger(c.evaluationOrder)) errors.push(`${label}: evaluated candidates need evaluationOrder`);
      else if (orders.has(c.evaluationOrder)) errors.push(`${label}: duplicate evaluationOrder`);
      else orders.add(c.evaluationOrder);
      const ev = c.evaluation;
      if (!ev) errors.push(`${label}: evaluated candidate without evaluation`);
      else {
        if (!isFiniteNum(ev.cumulativeRisk) || !isFiniteNum(ev.cvar90Risk) || !isFiniteNum(ev.score)) errors.push(`${label}: risk/score must be finite`);
        if (!ev.risks || PF_RISK_KEYS.some((k) => !isFiniteNum(ev.risks[k]))) errors.push(`${label}: all risk dimensions required`);
        if (!Array.isArray(ev.hardViolations) || !Array.isArray(ev.softViolations) || !Array.isArray(ev.rejectionReasons)) errors.push(`${label}: violation arrays required`);
        if ((ev.hardViolations?.length ?? 0) > 0 && (ev.rejectionReasons?.length ?? 0) === 0) errors.push(`${label}: rejected without reason`);
        if (!ev.uncertainty || !["certain", "uncertain", "highly-uncertain"].includes(ev.uncertainty.label)) errors.push(`${label}: uncertainty label required`);
        if (!isFiniteNum(ev.horizonS) || ev.horizonS < 2.0 - 1e-9) errors.push(`${label}: horizon must be >= 2.0 s`);
      }
      checkPoints(c.predictedEgo, `${label}.predictedEgo`, errors, { requireSegment: true });
      if (Array.isArray(c.predictedEgo) && c.predictedEgo.length && init?.ego) {
        const p0 = c.predictedEgo[0];
        if (Math.hypot(p0.x - init.ego.x, p0.z - init.ego.z) > 0.05 || Math.abs(p0.t) > 1e-9) {
          errors.push(`${label}: predicted ego trajectory must start at the shared initial state`);
        }
      }
      if (c.predictedParticipants !== null && c.predictedParticipants !== undefined) {
        if (!Array.isArray(c.predictedParticipants)) errors.push(`${label}: predictedParticipants must be an array or null`);
        else {
          for (const pp of c.predictedParticipants) {
            if (typeof pp.trackId !== "string" && typeof pp.trackId !== "number") errors.push(`${label}: participant trackId required`);
            for (const br of pp.branches ?? []) checkPoints(br.points, `${label}.participant ${pp.trackId}.${br.id}`, errors);
          }
        }
      }
    } else if (c.status === "pruned-prefix" || c.status === "pruned-dominated") {
      if (typeof c.pruneReason !== "string" || !c.pruneReason) errors.push(`${label}: pruned candidates need pruneReason`);
    }
    const expected = classifyCandidateVerdict(c, trace.selectedId);
    if (c.verdict !== expected) errors.push(`${label}: verdict ${c.verdict} inconsistent with evaluation (${expected})`);
  }
  for (const c of candidates) {
    if (c.parentId !== null && c.parentId !== undefined && !ids.has(c.parentId)) errors.push(`candidate ${c.id}: unknown parentId ${c.parentId}`);
    if ((c.parentId === null || c.parentId === undefined) && c.depth !== 0) errors.push(`candidate ${c.id}: roots must have depth 0`);
  }
  if (budget?.used && Number.isInteger(budget.used.futures) && budget.used.futures !== evaluated) {
    errors.push(`budget.used.futures (${budget.used.futures}) must equal evaluated candidates (${evaluated})`);
  }
  if (selectedCount !== 1) errors.push(`exactly one selected candidate required (found ${selectedCount})`);
  const sel = candidates.find((c) => c.id === trace.selectedId);
  if (!sel) errors.push("selectedId must reference a candidate");
  else if (sel.status !== "evaluated") errors.push("selected candidate must have been evaluated");
  if (orders.size && (Math.min(...orders) !== 0 || Math.max(...orders) !== orders.size - 1)) {
    errors.push("evaluationOrder must be a permutation of 0..n-1");
  }
  return { ok: errors.length === 0, errors };
}

/** Compact JSON-safe rounding helper shared by trace producers. */
export function pfRound(v, d = 3) {
  if (!Number.isFinite(v)) return 0;
  const f = 10 ** d;
  return Math.round(v * f) / f;
}
