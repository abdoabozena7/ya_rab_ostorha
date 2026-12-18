/**
 * Registry of Parallel Futures search engines. The default engine was chosen by the development-seed
 * shootout (tools/pf-search-shootout.mjs, DEV seeds 71001-71006, tag t05-shootout-s6): CEM had the best
 * solvable collision-free rate (1.000 vs VOI 0.987, tree 0.974, fixed 0.935, existing 0.961) with adaptive
 * budgets (median futures simple 2 / moderate 5 / complex 9 / extreme 13). VOI and tree remain selectable
 * competitors; the fixed-order engine is the fixed-count comparison baseline.
 */
import * as cemEngine from "./parallel-futures-search-cem.js";
import * as fixedEngine from "./parallel-futures-search-fixed.js";
import * as treeEngine from "./parallel-futures-search-tree.js";
import * as voiEngine from "./parallel-futures-search-voi.js";

export const PF_ENGINES = Object.freeze({
  [cemEngine.ENGINE_ID]: cemEngine,
  [voiEngine.ENGINE_ID]: voiEngine,
  [treeEngine.ENGINE_ID]: treeEngine,
  [fixedEngine.ENGINE_ID]: fixedEngine,
});

export const PF_DEFAULT_ENGINE_ID = cemEngine.ENGINE_ID;

export function resolvePfEngine(id) {
  return PF_ENGINES[id] ?? PF_ENGINES[PF_DEFAULT_ENGINE_ID];
}
