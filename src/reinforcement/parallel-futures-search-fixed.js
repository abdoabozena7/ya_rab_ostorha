/**
 * Fixed-order Parallel Futures engine — the non-adaptive comparison baseline.
 *
 * Evaluates catalogue programs in proposal-prior order and then local refinements around the best ones
 * until exactly `budget.maxFutures` futures are evaluated (with `config.fixedFutures = N` this is the
 * fixed candidate-count ablation). No value-of-information stopping, no pruning, no branching.
 */

import {
  assessSituationComplexity,
  catalogFuture,
  combineProposalPrior,
  computeExplorationBudget,
  createFuturesEvaluator,
  futuresPriorGuidance,
  rankByPrior,
  temporalPolicyGuidance,
  variantFuture,
} from "./parallel-futures-core.js";
import { RECOVERY_STRATEGY_CATALOG } from "./emergency-contracts.js";

export const ENGINE_ID = "fixed";

const REFINEMENTS = Object.freeze([
  { lateralDeltaM: -0.7 },
  { lateralDeltaM: 0.7 },
  { steerScale: 0.85 },
  { steerScale: 1.12 },
  { brakeScale: 0.7 },
  { brakeScale: 1.3 },
]);

export function searchFutures(worldState, context = {}, config) {
  const complexity = assessSituationComplexity(worldState);
  const budget = computeExplorationBudget(complexity, worldState, config);
  const gru = temporalPolicyGuidance(worldState, context);
  const learned = futuresPriorGuidance(worldState, complexity, gru, context, config);
  const prior = combineProposalPrior(gru, learned, config);
  const evaluator = createFuturesEvaluator(worldState, context, config, budget);
  const futures = [];
  const searchLog = [];
  const evaluate = (f) => {
    futures.push(f);
    evaluator.evaluate(f);
    searchLog.push({ step: searchLog.length, op: "evaluate", candidateId: f.id, detail: f.strategy.id });
  };
  for (const i of rankByPrior(prior.probs)) {
    if (evaluator.usedFutures >= budget.maxFutures) break;
    evaluate(catalogFuture(i, { origin: prior.source === "uniform" ? "coverage" : "rl-prior", prior: prior.probs[i] }));
  }
  let round = 0;
  while (evaluator.usedFutures < budget.maxFutures && round < 6) {
    const ranked = futures
      .filter((f) => f.status === "evaluated" && f.depth === 0 && Math.abs(RECOVERY_STRATEGY_CATALOG[f.strategy.index]?.lateralOffsetM ?? 0) >= 0)
      .sort((a, b) => (a.rollout.hardViolations.length - b.rollout.hardViolations.length) || (a.baseScore - b.baseScore));
    let added = 0;
    for (const base of ranked.slice(0, 3)) {
      for (const r of REFINEMENTS) {
        if (evaluator.usedFutures >= budget.maxFutures) break;
        const idx = base.strategy.index;
        if (!(idx >= 0)) continue;
        const lateral = Math.abs(RECOVERY_STRATEGY_CATALOG[idx].lateralOffsetM ?? 0) > 0.2;
        if (r.lateralDeltaM && !lateral) continue;
        const key = `${idx}:${JSON.stringify(r)}:${round}`;
        if (futures.some((f) => f.note === key)) continue;
        const scale = 1 + 0.5 * round;
        const spec = r.lateralDeltaM ? { lateralDeltaM: r.lateralDeltaM * scale } : r.steerScale ? { steerScale: 1 + (r.steerScale - 1) * scale } : { brakeScale: 1 + (r.brakeScale - 1) * scale };
        const f = variantFuture(idx, spec, { parentId: base.id, depth: 1, note: key, origin: "refine" });
        evaluate(f);
        added++;
      }
    }
    if (!added) break;
    round++;
  }
  return { futures, stopReason: "budget-exhausted", searchLog, evaluator, complexity, budget, guidance: { gru, learned, prior } };
}
