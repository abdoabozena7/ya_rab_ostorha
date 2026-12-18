/**
 * Parallel Futures facade: wraps an adaptive search engine into an emergency decision candidate that the
 * closed-loop replanner, the 8-state FSM and the independent safety layer use unchanged.
 *
 * An engine module exports `ENGINE_ID` and `searchFutures(worldState, context, config)` returning
 * `{ futures, stopReason, searchLog, evaluator, complexity, budget, guidance }` (see
 * parallel-futures-core.js). Selection, the decision record and the planning trace are produced here
 * identically for every engine, so engines compete only on how they explore.
 */

import { finalizeParallelFuturesDecision, resolvePfConfig, selectFuture } from "./parallel-futures-core.js";
import { PARALLEL_FUTURES_VERSION, pfRound } from "./parallel-futures-contracts.js";

export { PARALLEL_FUTURES_VERSION };

const now = () => (typeof performance !== "undefined" ? performance.now() : Date.now());

/**
 * @param {{ ENGINE_ID: string, searchFutures: Function }} engine
 * @param {{ config?: object, futuresPrior?: object, id?: string, onTrace?: Function }} options
 */
export function createParallelFuturesCandidate(engine, options = {}) {
  if (!engine || typeof engine.searchFutures !== "function") throw new TypeError("Parallel Futures needs an engine with searchFutures()");
  const config = resolvePfConfig(options.config ?? {});
  const id = options.id ?? `parallel-futures-${engine.ENGINE_ID}`;
  return Object.freeze({
    id,
    name: `Parallel Futures — adaptive counterfactual search (${engine.ENGINE_ID})`,
    usesRolloutSearch: true,
    engineId: engine.ENGINE_ID,
    config,
    decide(worldState, context = {}) {
      const t0 = now();
      const ctx = options.futuresPrior && !context.futuresPrior ? { ...context, futuresPrior: options.futuresPrior } : context;
      const res = engine.searchFutures(worldState, ctx, config);
      const selection = selectFuture(res.evaluator, res.futures, res.guidance, { previousStrategyIndex: context.previousStrategyIndex });
      const { decision, trace } = finalizeParallelFuturesDecision({
        worldState,
        evaluator: res.evaluator,
        futures: res.futures,
        selection,
        complexity: res.complexity,
        budget: res.budget,
        guidance: res.guidance,
        engine: engine.ENGINE_ID,
        stopReason: res.stopReason,
        searchLog: res.searchLog ?? [],
        planningWallMs: 0,
      });
      // Planning time covers search, selection, the no-intervention counterfactual and the record.
      const wall = now() - t0;
      trace.timing.planningWallMs = pfRound(wall, 3);
      decision.computeMs = pfRound(wall, 2);
      decision.candidateId = id;
      if (typeof options.onTrace === "function") options.onTrace(trace, decision);
      return decision;
    },
  });
}
