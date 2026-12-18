// Futures Prior Network — expert-iteration training, evaluation and sealed verification (T06 / R03).
//
//   node tools/train-parallel-futures.mjs                 full run: collect -> label -> train, >= 2 DAgger iterations,
//                                                         writes public/threejs/parallel-futures-prior-v1.json (+ .report.json)
//   node tools/train-parallel-futures.mjs --verify        sealed acceptance check (<= 25 min): checkpoint hash, seed
//                                                         disjointness, fresh deterministic re-collection of the final
//                                                         validation states with teacher relabelling, pre-registered
//                                                         improvement rule -> pf-rl-training-verify.json
//   options: --workers N (<= 4)  --quick (small smoke run into .runtime-proof/pf-rl/quick)  --no-cache  --out DIR
//
// Expert iteration (AlphaZero-style policy improvement with DAgger state aggregation):
//   reference/teacher = the registry's default engine on the SAME estimated snapshot in fixed-count mode with a
//              large budget (30 futures), no learned components (uniform prior, no critic, no depth head) and the
//              controller's learned world model; the 15 plain catalogue programs are completed (reusing the
//              reference's own evaluations) so any prior-ordered search can be replayed exactly offline.
//   iteration 0: closed-loop episodes driven by the reference itself on training seeds; every planning snapshot
//              labelled; network trained.
//   iteration i>0: episodes driven by the registry's default Parallel Futures engine (PF_DEFAULT_ENGINE_ID) at a
//              tight budget (<= 4 futures per decision), guided by the GRU + iteration i-1 network (proposal prior
//              and deep-search head) -> on-policy states incl. the network's own mistakes, relabelled by the
//              reference, aggregated with all earlier data, retrained.
//   targets: policy = softmax over each catalogue program's best outcome over all evidence (masked by tier),
//            trained mainly through the runtime GRU+FPN mixture; value = discounted Monte-Carlo return of the
//            observed closed-loop outcome; deep-search = a shallow (k=3) prior-ordered search would materially miss
//            the reference decision under the network's own prior.
//   validation seeds 74501-74999 (never trained on); dev/eval/unseen/held-out seed ranges are never touched.
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { Worker, isMainThread, parentPort, workerData } from "node:worker_threads";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const imp = (p) => import(pathToFileURL(resolve(ROOT, p)).href);
const CHECKPOINT_PATH = resolve(ROOT, "public/threejs/parallel-futures-prior-v1.json");
const REPORT_PATH = resolve(ROOT, "public/threejs/parallel-futures-prior-v1.report.json");
const SCRATCH = resolve(ROOT, ".runtime-proof/pf-rl");
const CACHE_DIR = join(SCRATCH, "cache");
const LABEL_VERSION = "fpn-labels-v2-engine-reference";
const MAX_WORKERS = 4;

export const SEED_RANGES = Object.freeze({
  training: Object.freeze([73001, 74500]),
  validation: Object.freeze([74501, 74999]),
  forbidden: Object.freeze([
    Object.freeze({ name: "dev", range: [71001, 71999] }),
    Object.freeze({ name: "evaluation", range: [72001, 72999] }),
    Object.freeze({ name: "unseen", range: [75001, 75999] }),
    Object.freeze({ name: "held-out", range: [90001, 99999] }),
  ]),
});

const K_LIST = Object.freeze([3, 4, 6]);
const DEEP_K = 3;
const MATERIALITY = 0.03; // selection-objective units: a cheaper search "misses" when it is worse by more than this
const POLICY_TEMPERATURE = 0.015;
const LABEL_SMOOTHING = 0.02;
const GAMMA_PER_S = 0.75;
// On-policy and closed-loop ablation runs use the registry's default Parallel Futures engine at a tight
// budget (the benchmark's tight configuration: at most 4 futures per decision at every complexity level).
const TIGHT_BUDGET = Object.freeze({ min: 2, initial: 4, max: 4 });
const TIGHT_CONFIG = Object.freeze({
  budgets: Object.freeze(Object.fromEntries(["simple", "moderate", "complex", "extreme"].map((level) => [level, TIGHT_BUDGET]))),
  uncertaintyBonusFutures: 0,
  diversityBonusFutures: 0,
});

/** Engine-consistent reference decision: the default engine in fixed-count mode with a large budget, no learned
 *  components (uniform proposal prior, no critic, no depth head) and the controller's learned world model. */
export const REFERENCE = Object.freeze({ futures: 30, learning: "none (uniform prior, no critic, no depth head)", worldModel: "learned residual world model from the controller context" });

/** Pre-registered acceptance rule (fixed before the first full training run; reference revised once, see revision). */
export const PRE_REGISTERED = Object.freeze({
  evaluationSet: "on-policy validation snapshots of the final network (default engine at the tight budget guided by the runtime proposal prior, validation seeds), labelled by the reference",
  reference: "default engine (registry PF_DEFAULT_ENGINE_ID) in fixed-count mode with 30 futures, no learned components, the controller's learned world model",
  tightAgreement: "mean over k in {3,4,6} of: the facade's tiered selection (bounded prior tie-breaker) among the top-k catalogue programs in prior order equals the reference decision's catalogue program",
  futuresToReach: "mean 1-based rank of the reference decision's catalogue program in the prior order",
  margins: Object.freeze({ agreementGainPp: 3, futuresReductionPct: 10 }),
  rule: "passed = beats(final runtime proposal prior, GRU-only prior) AND beats(final runtime proposal prior, uniform prior) AND nonRegression(final network, iteration-0 network); beats(a,b) = agreement gain >= 3 pp OR >= 10 % fewer futures to reach; nonRegression = agreement >= iteration-0 - 1 pp AND futures-to-reach <= 1.02 x iteration-0",
  revision: "1) At the coordinator's request the reference decision changed from the tool's fixed-catalogue teacher (15 catalogue programs + refinements + sequences) to the engine-consistent reference above. 2) The kit's runtime proposal prior became the network alone (rlPriorMix = 0; the PPO prior is blended only when rlPriorMix > 0), so the rule's learned prior is combineProposalPrior with the default configuration. Margins and rule unchanged.",
});

/** Development history of this training protocol (kept in the report; failed or weak results included). */
const DEVELOPMENT_NOTES = Object.freeze([
  "Quick smoke runs (3 families x 2 seeds) exercised the whole pipeline; repeated with 1 vs 4 workers and no cache they gave the identical weights hash, label digests and search digests, and teacher labelling left closed-loop episodes unchanged (identical outcomes with labelling on/off).",
  "The per-sample gradient of the mirror-symmetrised loss (policy CE + runtime-mixture CE + Huber value + deep BCE) matched central finite differences (max relative error 1.5e-6).",
  "Hyperparameter study on iteration-0 TRAINING seeds only (fit < 73031, test 73031-73040; validation seeds untouched): GRU+FPN agreeTight 0.760-0.775 and futures-to-reach 2.38-2.46 across policy temperature 0.015/0.03/0.06, mixture loss on/off, 24 vs 40 epochs and 48 vs 64 hidden units, against GRU-only 0.524 / 4.87 and uniform 0.675 / 4.20; the pre-chosen base settings were kept.",
  "Hidden width 48x48 instead of 64x64: equal study accuracy, inference about 0.027 vs 0.033 ms per call (budget 0.05 ms).",
  "First full run (superseded; tool-internal prior-ordered k=3/6 tight search, kit before the coordinator's tail-value cost-model change): other agents edited emergency-integrated-controller.js and emergency-scenario-library.js while it ran (it used the start versions throughout); --verify under the edited sources reproduced its final validation set exactly (212 episodes, 5968 snapshots, max abs diff 0), and a fresh rerun reproduced its iteration-0 and iteration-1 learning-curve points exactly before it was stopped.",
  "First full run results (superseded): final GRU+FPN prior vs GRU-only +28.9 pp tight agreement and -56 % futures to reach; vs uniform +16.7 pp and -53 %; vs the iteration-0 network only +1.0 pp and -4.6 % (below the 3 pp / 10 % margin: most of the learned gain is present after iteration 0); closed-loop at 4 futures CF(solvable) 0.943 (GRU+FPN) vs 0.824 (GRU-only) vs 0.860 (uniform).",
  "After the coordinator's kit change (tail values charged to the work budget, side-effect-free critic path) the shipped run was redone on the current source; on-policy states are now visited by the registry's default engine at the benchmark's tight budget (<= 4 futures) instead of the tool's own search. A run started while the default was still 'fixed' (iteration 0 on-policy: GRU+FPN agreeTight 0.807, futures-to-reach 2.30 vs GRU-only 0.513 / 5.01 and uniform 0.645 / 4.59) was stopped when the DEV shootout made 'cem' the default; the shipped run uses 'cem'. The pre-registered gate compares against the GRU-only and uniform priors and requires non-regression against the iteration-0 network.",
  "The FPN alone ranks the teacher's choice earlier than the runtime GRU+FPN mixture (first full run, final on-policy states: futures-to-reach 2.00 vs 2.17): the fixed 0.4 GRU weight in combineProposalPrior dilutes the learned prior (kit-owned; not changed here).",
  "First run on the 'cem' default with the original objective (policy CE weight 1, temperature 0.03; network fpn-v1-it2-6e514a06b4): the pre-registered gate passed (GRU+FPN tight agreement 0.774 vs GRU-only 0.441 and uniform 0.612; futures to reach 2.38 vs 5.53 and 4.71), but on the engine itself at <= 4 futures the runtime mixture agreed with the teacher LESS often than the non-learned prior (0.587 vs 0.606; FPN alone 0.705, GRU alone 0.350; material misses 0.437 / 0.476 / 0.357 / 0.553) and closed-loop CF(solvable) was 0.917 (mixture) vs 0.912 (uniform), 0.933 (FPN alone), 0.850 (GRU alone). Diagnosis: in 47 % of decisions the mixture's top proposal was the GRU's (mean top probability 0.71, right 26 %) overriding the network's (right 57.5 %).",
  "Study on held-out TRAINING seeds (it0/it1/it2 data, last 20 % of each seed block): weighting the runtime-mixture cross-entropy over the standalone one (policy CE weight 0.25) with a sharper teacher target (temperature 0.015) raised the mixture's top-1 accuracy 0.456 -> 0.523 and cut GRU-overridden tops 0.446 -> 0.384 while keeping the network-alone quality (tight 0.798, futures to reach 2.14); mixture-only training (weight 0) degraded the network alone (2.52). Adopted for the shipped run; the pre-registered gate is unchanged.",
  "Afterwards the coordinator bounded the selection-time prior penalty (priorWeight * min(1, ln(pMax/p))) and asked for an engine-consistent reference: labels now come from the default engine at 30 futures without learned components (plus completion of the plain catalogue for exact replay) instead of the fixed-catalogue teacher, and the offline replay uses the kit's selectionPriorPenalty. All collections were relabelled; the training objective reads the runtime mixture coefficients from combineProposalPrior.",
  "Shipped next (fpn-v1-it2-12597966fa, engine-consistent reference, verified with exact reproduction): gate passed (runtime GRU+FPN 0.744 / 2.62 vs GRU-only 0.465 / 5.47, uniform 0.587 / 4.83, iteration 0 0.707 / 2.78), but on cem at <= 4 futures the 0.4/0.6 GRU+FPN mixture agreed with the reference less often than the uniform prior (0.547 vs 0.582; FPN alone 0.667, GRU alone 0.346) and closed-loop CF(solvable) was 0.922 vs 0.912 uniform, 0.927 FPN alone, 0.860 GRU alone.",
  "The coordinator then made the network alone the runtime proposal prior (rlPriorMix = 0; PPO prior blended only when rlPriorMix > 0) and enabled 4 Hz periodic replanning of committed plans (periodicReplanS 0.25, which changes the visited states). The current run retrains with the unchanged recipe on that source; the runtime-prior term of the objective now trains the network-alone prior, and the ablation adds the rlPriorMix 0.4 blend as its own arm.",
]);

export const FULL_PLAN = Object.freeze({
  iterations: [
    { iteration: 0, from: 73001, perFamily: 40, peaceful: 3 },
    { iteration: 1, from: 73201, perFamily: 30, peaceful: 2 },
    { iteration: 2, from: 73401, perFamily: 30, peaceful: 2 },
  ],
  validation: { from: 74501, perFamily: 15, peaceful: 2 },
  hyper: { hidden: [48, 48], epochs: 24, batch: 128, lrMax: 2e-3, lrMin: 1e-4, weightDecay: 1e-4, clip: 5, wPolicy: 0.25, wMixture: 1, wValue: 0.5, wDeep: 0.5, relabelEpochs: [8, 16], stdFloor: 0.1 },
});

const QUICK_PLAN = Object.freeze({
  families: ["al-warraq-multi-threat", "rapidly-closing-gap", "front-and-rear-squeeze"],
  iterations: [
    { iteration: 0, from: 73001, perFamily: 2, peaceful: 1 },
    { iteration: 1, from: 73201, perFamily: 2, peaceful: 0 },
  ],
  validation: { from: 74501, perFamily: 2, peaceful: 0 },
  hyper: { hidden: [48, 48], epochs: 4, batch: 64, lrMax: 2e-3, lrMin: 1e-4, weightDecay: 1e-4, clip: 5, wPolicy: 1, wMixture: 1, wValue: 0.5, wDeep: 0.5, relabelEpochs: [2], stdFloor: 0.1 },
});

const SOURCE_FILES = Object.freeze([
  "src/reinforcement/parallel-futures-core.js",
  "src/reinforcement/parallel-futures.js",
  "src/reinforcement/parallel-futures-contracts.js",
  "src/reinforcement/parallel-futures-learning.js",
  "src/reinforcement/emergency-decision-candidates.js",
  "src/reinforcement/emergency-integrated-controller.js",
  "src/reinforcement/emergency-world-state.js",
  "src/reinforcement/emergency-temporal-ppo.js",
  "src/reinforcement/emergency-contracts.js",
  "src/core/emergency-scenario-library.js",
  "src/reinforcement/parallel-futures-engines.js",
  "public/threejs/emergency-intervention-ppo-v1.json",
  "public/threejs/emergency-world-model-v1.json",
]);

// Proposal-prior ablation arms. "runtime" is the deployed default configuration (every learned component on;
// with the kit default rlPriorMix = 0 the proposal prior is the Futures Prior Network alone); "uniform" is the
// non-learned planning baseline; "gru" is the GRU actor-critic alone (prior + tail value); "gruFpn40" blends
// the PPO prior into the network's prior with rlPriorMix = 0.4.
const LEARNING_FLAGS = Object.freeze({
  uniform: { useRlPrior: false, useLearnedPrior: false, useValue: false, useDepthHead: false },
  gru: { useRlPrior: true, useLearnedPrior: false, useValue: true, useDepthHead: false },
});
const PRIOR_ARMS = Object.freeze({
  uniform: Object.freeze({ learning: LEARNING_FLAGS.uniform, usesNetwork: false }),
  gru: Object.freeze({ learning: LEARNING_FLAGS.gru, usesNetwork: false }),
  runtime: Object.freeze({ usesNetwork: true }),
  gruFpn40: Object.freeze({ rlPriorMix: 0.4, usesNetwork: true }),
});
const ARM_NAMES = Object.freeze(Object.keys(PRIOR_ARMS));
/** Parallel Futures overrides of one ablation arm (merged over `base`). */
function armOverrides(mode, base = {}) {
  const arm = PRIOR_ARMS[mode];
  if (!arm) throw new Error(`Unknown proposal-prior arm ${mode}`);
  return { ...base, ...(arm.learning ? { learning: arm.learning } : {}), ...(arm.rlPriorMix !== undefined ? { rlPriorMix: arm.rlPriorMix } : {}) };
}

const sha256 = (s) => createHash("sha256").update(s).digest("hex");
const mean = (a) => (a.length ? a.reduce((s, x) => s + x, 0) / a.length : 0);
const r6 = (v) => (Number.isFinite(v) ? Math.round(v * 1e6) / 1e6 : v);

function parseArgs(argv) {
  const out = { verify: false, quick: false, collectOnly: false, workers: MAX_WORKERS, cache: true, out: null, dir: null };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--verify") out.verify = true;
    else if (a === "--quick") out.quick = true;
    else if (a === "--collect-only") out.collectOnly = true;
    else if (a === "--no-cache") out.cache = false;
    else if (a === "--workers") out.workers = Number(argv[++i]);
    else if (a === "--out") out.out = argv[++i];
    else if (a === "--dir") out.dir = argv[++i];
  }
  out.workers = Math.max(1, Math.min(MAX_WORKERS, Number.isFinite(out.workers) ? Math.floor(out.workers) : MAX_WORKERS));
  return out;
}

/** Hashes of every source that shapes labels and episodes (plus the engine module used on-policy). */
export function sourceFingerprint(engineId = null) {
  const files = {};
  const list = engineId ? [...SOURCE_FILES, `src/reinforcement/parallel-futures-search-${engineId}.js`] : SOURCE_FILES;
  for (const f of list) {
    const p = resolve(ROOT, f);
    files[f] = existsSync(p) ? sha256(readFileSync(p)) : null;
  }
  return { files, digest: sha256(JSON.stringify(files)) };
}

// =============================================================================================
// Worker: closed-loop episodes with teacher labelling
// =============================================================================================

async function workerMain() {
  const lib = await imp("src/core/emergency-scenario-library.js");
  const ic = await imp("src/reinforcement/emergency-integrated-controller.js");
  const ppoM = await imp("src/reinforcement/emergency-temporal-ppo.js");
  const wsM = await imp("src/reinforcement/emergency-world-state.js");
  const pf = await imp("src/reinforcement/parallel-futures.js");
  const core = await imp("src/reinforcement/parallel-futures-core.js");
  const cand = await imp("src/reinforcement/emergency-decision-candidates.js");
  const learning = await imp("src/reinforcement/parallel-futures-learning.js");
  const registry = await imp("src/reinforcement/parallel-futures-engines.js");
  const ppo = ppoM.EmergencyTemporalActorCritic.fromJSON(JSON.parse(readFileSync(resolve(ROOT, "public/threejs/emergency-intervention-ppo-v1.json"), "utf8")));
  const wm = wsM.LearnedResidualWorldModel.fromJSON(JSON.parse(readFileSync(resolve(ROOT, "public/threejs/emergency-world-model-v1.json"), "utf8")));
  ic.setDefaultEmergencyModels({ temporalPolicy: ppo, residualWorldModel: wm, futuresPrior: null });

  const { RECOVERY_STRATEGY_CATALOG } = await imp("src/reinforcement/emergency-contracts.js");
  const N = core.STRATEGY_COUNT;
  const TEACHER_CFG = core.resolvePfConfig({ learning: LEARNING_FLAGS.uniform });
  const REF_CFG = core.resolvePfConfig({ fixedFutures: REFERENCE.futures, learning: LEARNING_FLAGS.uniform });
  const nets = new Map();
  const netFor = (spec) => {
    if (!spec) return null;
    if (!nets.has(spec.id)) nets.set(spec.id, learning.FuturesPriorNetwork.fromJSON(spec.json));
    return nets.get(spec.id);
  };

  function summarize(f) {
    const r = f.rollout;
    const s = f.strategy;
    const seq = s.family === cand.SEQUENCE_FAMILY;
    let seqAdj = 0;
    if (seq) {
      let m = 0;
      for (const seg of s.segments) m = Math.max(m, cand.STRATEGY_INTRUSIVENESS[seg.strategy.family] ?? 0.05);
      seqAdj = m - (cand.STRATEGY_INTRUSIVENESS[cand.SEQUENCE_FAMILY] ?? 0.05);
    }
    return {
      cat: seq ? s.primaryIndex : (r.variantOf ?? r.strategyIndex),
      seqAdj,
      origin: f.origin,
      strategyIndex: r.strategyIndex,
      variantOf: r.variantOf,
      family: r.family,
      accepted: r.accepted,
      hardViolations: r.hardViolations.slice(),
      softViolations: r.softViolations.slice(),
      rejectionReasons: r.rejectionReasons.slice(),
      rejectionReason: r.rejectionReason,
      cumulativeRisk: r.cumulativeRisk,
      cvar90Risk: r.cvar90Risk,
      metrics: { lateralShiftM: r.metrics.lateralShiftM, endSpeedMps: r.metrics.endSpeedMps, minVehicleGapM: r.metrics.minVehicleGapM, minStaticGapM: r.metrics.minStaticGapM },
      harm: { vru: r.harm.vru, tanker: r.harm.tanker, societal: r.harm.societal },
      physicalOverlap: Boolean(r.physicalOverlap),
      unavoidableCollision: Boolean(r.unavoidableCollision),
    };
  }
  const copy = (s) => ({ ...s, hardViolations: s.hardViolations.slice(), softViolations: s.softViolations.slice(), rejectionReasons: s.rejectionReasons.slice() });

  const isPlainCatalogue = (f) => f.strategy === RECOVERY_STRATEGY_CATALOG[f.strategy.index] && !Object.keys(f.params ?? {}).length;

  /**
   * Engine-consistent reference on one snapshot: the default engine in fixed-count mode with a large budget,
   * no learned components (uniform prior, no critic, no depth head) and the controller's learned world model.
   * It never touches the GRU (temporalPolicy is withheld). The 15 plain catalogue programs are completed
   * (reusing the reference's own evaluations) so that any prior-ordered search can be replayed exactly.
   */
  function referenceSearch(ws, ctx, engineId) {
    const inner = registry.PF_ENGINES[engineId];
    if (!inner) throw new Error(`Unknown Parallel Futures engine ${engineId}`);
    const res = inner.searchFutures(ws, { ...ctx, temporalPolicy: null, futuresPrior: null }, REF_CFG);
    const evaluated = res.futures.filter((f) => f.status === "evaluated");
    const sums = evaluated.map(summarize);
    const plain = new Array(N).fill(null);
    evaluated.forEach((f, i) => {
      if (isPlainCatalogue(f) && !plain[f.strategy.index]) plain[f.strategy.index] = sums[i];
    });
    const ev = core.createFuturesEvaluator(ws, ctx, TEACHER_CFG, null);
    let completed = 0;
    for (let i = 0; i < N; i++) {
      if (plain[i]) continue;
      const f = core.catalogFuture(i, { origin: "coverage" });
      ev.evaluate(f);
      plain[i] = summarize(f);
      completed++;
    }
    const sel = core.selectFuture(res.evaluator, res.futures, res.guidance, { previousStrategyIndex: ctx.previousStrategyIndex });
    return { res, sums, plain, completed, selected: sel.selectedFuture, tier: sel.tier };
  }

  /** Labels: the reference decision plus per-catalogue-program outcomes over all evidence (reference + catalogue). */
  function teacherLabels(ws, ctx, ref) {
    const prev = Number.isInteger(ctx.previousStrategyIndex) && ctx.previousStrategyIndex >= 0 ? ctx.previousStrategyIndex : undefined;
    const opts = { egoSpeedMps: ws.ego.speed, previousStrategyIndex: prev };
    const selOpts = { ...opts, scoreAdjust: (r) => r.seqAdj };
    const fromRef = new Set(ref.sums);
    const union = [...ref.sums, ...ref.plain.filter((s) => !fromRef.has(s))].map((s, uid) => ({ ...s, uid }));
    const best = cand.selectBestRollout(union.map(copy), selOpts);
    const reps = new Array(N);
    const tiers = new Array(N);
    const scores = new Array(N);
    let infeasible = 0;
    for (let c = 0; c < N; c++) {
      const group = union.filter((s) => s.cat === c);
      const g = cand.selectBestRollout(group.map(copy), selOpts);
      reps[c] = union[g.selected.uid];
      tiers[c] = g.tier;
      scores[c] = r6(cand.strategySelectionScore(g.selected, opts) + g.selected.seqAdj);
      if (g.selected.hardViolations.includes("infeasible-strategy")) infeasible |= 1 << c;
    }
    const pos = new Array(N).fill(N - 1);
    let remaining = reps.slice();
    for (let p = 0; remaining.length; p++) {
      const r = cand.selectBestRollout(remaining.map(copy), selOpts);
      const c = r.selected.cat;
      pos[c] = p;
      remaining = remaining.filter((s) => s.cat !== c);
    }
    const uSel = best.selected.cat;
    if (pos[uSel] !== 0) {
      const old = pos[uSel];
      for (let c = 0; c < N; c++) if (pos[c] < old) pos[c]++;
      pos[uSel] = 0;
    }
    const refSum = summarize(ref.selected);
    const catBest = cand.selectBestRollout(ref.plain.map(copy), opts);
    return {
      // reference decision (default engine, large budget)
      sel: refSum.cat,
      tier: ref.tier,
      score: r6(cand.strategySelectionScore(ref.selected.rollout, opts) + refSum.seqAdj),
      origin: ref.selected.origin,
      program: ref.selected.strategy.id,
      plainSel: isPlainCatalogue(ref.selected) ? 1 : 0,
      nFutures: ref.res.evaluator.usedFutures,
      completedCatalogue: ref.completed,
      // per-catalogue-program outcome over all evidence (policy targets)
      uSel,
      uTier: best.tier,
      tiers,
      scores,
      pos,
      inf: infeasible,
      catSel: catBest.selected.strategyIndex,
      catTier: catBest.tier,
      catScore: r6(cand.strategySelectionScore(catBest.selected, opts)),
      // the 15 plain catalogue programs, for exact offline replay of any prior-ordered search
      cat: ref.plain.map((s) => [
        s.accepted ? 1 : 0,
        s.hardViolations,
        s.softViolations,
        s.cumulativeRisk,
        s.cvar90Risk,
        s.metrics.lateralShiftM,
        s.metrics.endSpeedMps,
        s.metrics.minVehicleGapM,
        s.metrics.minStaticGapM,
        s.harm.vru,
        s.harm.tanker,
        s.harm.societal,
        s.physicalOverlap ? 1 : 0,
        s.unavoidableCollision ? 1 : 0,
      ]),
      prev: prev ?? -1,
      v0: ws.ego.speed,
    };
  }
  const b64 = (ta) => Buffer.from(ta.buffer, ta.byteOffset, ta.byteLength).toString("base64");

  function eventReward(e) {
    if (e.kind === "vru" && e.egoInvolved) return -2.5;
    if (e.egoInvolved) return -(1 + Math.min(1, Math.max(0, (e.closingSpeedMps ?? 0) / 15)));
    return -0.6;
  }

  function encodeSample(ws, complexity, gru, lab, simTime) {
    const x = core.buildFuturesPriorFeatures(ws, complexity, gru);
    return {
      t: simTime,
      tick: ws.tick,
      lvl: complexity.level,
      cx: complexity.score,
      x: b64(x),
      g: gru?.probs ? b64(Float64Array.from(gru.probs)) : null,
      gv: Number.isFinite(gru?.value) ? gru.value : null,
      ...lab,
    };
  }

  function cloneWindow(win) {
    const c = new cand.TemporalObservationWindow(win.size);
    c.frames = win.frames.map((f) => Float32Array.from(f));
    c.lastTick = win.lastTick;
    c.hiddenPrev = win.hiddenPrev;
    c.hiddenCur = win.hiddenCur;
    c.hiddenTick = win.hiddenTick;
    return c;
  }

  /** Replays this tick's GRU guidance without touching the controller's recurrent state; critic tail values
   *  go through the wrapper's side-effect-free path exactly as in the real search. */
  function replayPolicy(gru, real) {
    const cur = gru?.pc?.current;
    if (!cur?.probs || !real || typeof real.evaluateStateless !== "function") return null;
    const raw = { strategyProbabilities: Float64Array.from(cur.probs), value: cur.value, hiddenState: cur.hiddenState ?? null, continuousTrim: cur.continuousTrim ?? null };
    return { weights: real.weights, forward: () => raw, evaluateStateless: (stack, h) => real.evaluateStateless(stack, h) };
  }

  /**
   * Counterfactual tight-budget searches of the SAME engine on the same snapshot with each proposal-prior arm
   * (uniform / GRU / FPN / GRU+FPN): selected catalogue program, tier, objective score and futures used.
   */
  function engineCounterfactuals(ws, ctx, res, inner, net) {
    if (!(ctx.observationWindow instanceof cand.TemporalObservationWindow)) return null;
    const replay = replayPolicy(res.guidance?.gru, ctx.temporalPolicy);
    if (!replay) return null;
    const prev = Number.isInteger(ctx.previousStrategyIndex) && ctx.previousStrategyIndex >= 0 ? ctx.previousStrategyIndex : undefined;
    const opts = { egoSpeedMps: ws.ego.speed, previousStrategyIndex: prev };
    const out = {};
    for (const mode of ARM_NAMES) {
      const cfg = core.resolvePfConfig(armOverrides(mode, TIGHT_CONFIG));
      const cctx = { ...ctx, observationWindow: cloneWindow(ctx.observationWindow), temporalPolicy: replay, futuresPrior: PRIOR_ARMS[mode].usesNetwork ? net : null };
      const r = inner.searchFutures(ws, cctx, cfg);
      const sel = core.selectFuture(r.evaluator, r.futures, r.guidance, { previousStrategyIndex: ctx.previousStrategyIndex });
      const f = sel.selectedFuture;
      const sum = summarize(f);
      out[mode] = [sum.cat, sel.tier, r6(cand.strategySelectionScore(f.rollout, opts) + sum.seqAdj), r.evaluator.usedFutures, f.strategy.id];
    }
    return out;
  }

  function runJob(job) {
    const net = netFor(job.net);
    const priorMode = job.priorMode ?? (net ? "runtime" : "gru");
    const samples = [];
    const decisions = [];
    let simTime = 0;
    let pendingSample = null;
    let engine;
    let config;
    if (job.controller === "teacher") {
      // The reference (default engine, large budget, no learned components) drives the car: iteration 0 and the
      // fixed validation states. The tick's single GRU call is made here only to record the network features.
      config = REF_CFG;
      engine = {
        ENGINE_ID: `${job.engineId}-reference`,
        searchFutures(ws, ctx) {
          const gru = core.temporalPolicyGuidance(ws, ctx);
          const ref = referenceSearch(ws, ctx, job.engineId);
          if (job.label) samples.push(encodeSample(ws, ref.res.complexity, gru, teacherLabels(ws, ctx, ref), simTime));
          decisions.push({ futures: ref.res.evaluator.usedFutures, dsp: null });
          return { ...ref.res, guidance: { ...ref.res.guidance, gru } };
        },
      };
    } else {
      // The registry engine at a tight budget, guided by the given prior (on-policy states / ablations).
      const inner = registry.PF_ENGINES[job.engineId];
      if (!inner) throw new Error(`Unknown Parallel Futures engine ${job.engineId}`);
      config = core.resolvePfConfig(armOverrides(priorMode, TIGHT_CONFIG));
      engine = {
        ENGINE_ID: inner.ENGINE_ID,
        searchFutures(ws, ctx, cfg) {
          // Reference first (pure rollouts, GRU withheld), then the engine makes this tick's single GRU call.
          const lab = job.label ? teacherLabels(ws, ctx, referenceSearch(ws, ctx, job.engineId)) : null;
          const res = inner.searchFutures(ws, ctx, cfg);
          if (lab) {
            const sample = encodeSample(ws, res.complexity, res.guidance?.gru ?? null, lab, simTime);
            if (job.counterfactual) sample.cf = engineCounterfactuals(ws, ctx, res, inner, net);
            samples.push(sample);
            pendingSample = sample;
          }
          const dsp = res.guidance?.learned?.deepSearchProb;
          decisions.push({ futures: res.evaluator.usedFutures, dsp: Number.isFinite(dsp) ? dsp : null });
          return res;
        },
      };
    }
    // The facade's real selection for the snapshot just labelled (self-check of the counterfactual replay).
    const onTrace = (trace) => {
      if (!pendingSample) return;
      if (pendingSample.cf) pendingSample.cf.actual = trace.candidates.find((c) => c.id === trace.selectedId)?.strategyId ?? null;
      pendingSample = null;
    };
    const candidateOverride = pf.createParallelFuturesCandidate(engine, { config, futuresPrior: PRIOR_ARMS[priorMode]?.usesNetwork ? net : null, onTrace });
    let error = null;
    let ticks = 0;
    let world = null;
    try {
      world = job.family === "peaceful" ? lib.createPeacefulControlScenario(job.seed) : lib.createStandaloneEmergencyScenario(job.family, job.seed);
      const ctrl = ic.createIntegratedEmergencyController({ systemId: "selected-multistep-decision-model", recordTrace: false, candidateOverride });
      while (!lib.evaluateEmergencyEpisodeOutcome(world).done && ticks < 2400) {
        simTime = Number.isFinite(world.timeS) ? world.timeS : ticks * (world.dt ?? 1 / 60);
        const out = ctrl.step(world, lib.getEmergencyScenarioHumanCommand(world));
        lib.stepStandaloneEmergencyScenario(world, out.appliedCommand);
        ticks++;
      }
    } catch (e) {
      error = String(e?.stack ?? e).slice(0, 1500);
    }
    const o = world ? lib.evaluateEmergencyEpisodeOutcome(world) : null;
    if (o) {
      const events = o.events.slice().sort((a, b) => a.tS - b.tS);
      const rT = o.safeRecovery ? 1 : o.collisionFree ? 0.4 : 0;
      for (const s of samples) {
        let g = 0;
        for (const e of events) if (e.tS >= s.t - 1e-9) g += GAMMA_PER_S ** (e.tS - s.t) * eventReward(e);
        g += GAMMA_PER_S ** Math.max(0, o.tS - s.t) * rT;
        s.ret = r6(g);
      }
    }
    return {
      family: job.family,
      seed: job.seed,
      controller: job.controller,
      priorMode,
      error,
      ticks,
      solvable: o ? o.scenario?.solvableCollisionFree !== false : null,
      collisionFree: o ? Boolean(o.collisionFree) : false,
      secondaryCollision: o ? Boolean(o.secondaryCollision) || o.events.some((e) => e.side === "rear") || Boolean(o.chainReactionTriggered) : false,
      severityProxy: o?.severityProxy ?? 0,
      safeRecovery: o ? Boolean(o.safeRecovery) : false,
      decisions: decisions.length,
      futuresMean: decisions.length ? decisions.reduce((s, d) => s + d.futures, 0) / decisions.length : 0,
      deepSearchProbMean: decisions.some((d) => d.dsp !== null) ? mean(decisions.filter((d) => d.dsp !== null).map((d) => d.dsp)) : null,
      samples,
    };
  }

  parentPort.on("message", (m) => {
    if (m.type !== "job") return;
    let result;
    try {
      result = runJob(m.job);
    } catch (e) {
      result = { family: m.job.family, seed: m.job.seed, error: String(e?.stack ?? e).slice(0, 1500), samples: [], decisions: 0 };
    }
    parentPort.postMessage({ type: "result", id: m.id, result });
  });
  parentPort.postMessage({ type: "ready" });
}

// =============================================================================================
// Main thread: worker pool, collections, decoding
// =============================================================================================

async function createPool(n) {
  const workers = [];
  for (let i = 0; i < n; i++) {
    const w = new Worker(fileURLToPath(import.meta.url), { workerData: { role: "fpn-episode-worker" } });
    await new Promise((res, rej) => {
      w.once("message", (m) => (m.type === "ready" ? res() : rej(new Error(`worker init: ${JSON.stringify(m)}`))));
      w.once("error", rej);
    });
    workers.push(w);
  }
  return {
    size: n,
    async run(jobs, label) {
      const results = new Array(jobs.length);
      let next = 0;
      let done = 0;
      const t0 = performance.now();
      await Promise.all(
        workers.map(
          (w) =>
            new Promise((res, rej) => {
              const onErr = (e) => rej(e);
              const onMsg = (m) => {
                if (m.type !== "result") return;
                results[m.id] = m.result;
                done++;
                if (done % 25 === 0 || done === jobs.length) process.stderr.write(`  [${label}] ${done}/${jobs.length} episodes (${((performance.now() - t0) / 1000).toFixed(0)} s)\n`);
                feed();
              };
              const feed = () => {
                if (next >= jobs.length) {
                  w.off("message", onMsg);
                  w.off("error", onErr);
                  res();
                  return;
                }
                const id = next++;
                w.postMessage({ type: "job", id, job: jobs[id] });
              };
              w.on("message", onMsg);
              w.on("error", onErr);
              feed();
            }),
        ),
      );
      return results;
    },
    async close() {
      await Promise.all(workers.map((w) => w.terminate()));
    },
  };
}

function jobsFor(spec, families, base) {
  const jobs = [];
  for (let s = 0; s < spec.perFamily; s++) for (const family of families) jobs.push({ family, seed: spec.from + s, ...base });
  for (let s = 0; s < spec.peaceful; s++) jobs.push({ family: "peaceful", seed: spec.from + s, ...base });
  return jobs;
}

function seedListOf(spec) {
  const seeds = [];
  for (let s = 0; s < Math.max(spec.perFamily, spec.peaceful); s++) seeds.push(spec.from + s);
  return seeds;
}

async function collect(ctx, name, jobs) {
  const key = sha256(JSON.stringify({ LABEL_VERSION, fingerprint: ctx.fingerprint.digest, jobs: jobs.map((j) => ({ ...j, net: j.net ? j.net.sha : null })) }));
  const file = join(CACHE_DIR, `${name}-${key.slice(0, 16)}.json`);
  const t0 = performance.now();
  let episodes;
  let cached = false;
  if (ctx.useCache && existsSync(file)) {
    episodes = JSON.parse(readFileSync(file, "utf8")).episodes;
    cached = true;
  } else {
    episodes = await ctx.pool.run(jobs, name);
    if (ctx.useCache && !episodes.some((ep) => ep.error)) {
      mkdirSync(CACHE_DIR, { recursive: true });
      writeFileSync(file, JSON.stringify({ name, key, labelVersion: LABEL_VERSION, episodes }));
    }
  }
  const seconds = (performance.now() - t0) / 1000;
  const samples = decodeEpisodes(episodes, name);
  for (const ep of episodes) delete ep.samples;
  const errors = episodes.filter((ep) => ep.error);
  process.stderr.write(`  [${name}] ${episodes.length} episodes, ${samples.length} labelled snapshots, ${errors.length} errors, ${seconds.toFixed(1)} s${cached ? " (cache)" : ""}\n`);
  if (errors.length && ctx.strict !== false) throw new Error(`[${name}] ${errors.length} episode errors, first: ${errors[0].family}#${errors[0].seed}: ${String(errors[0].error).slice(0, 600)}`);
  return { name, key, episodes, samples, seconds: Number(seconds.toFixed(1)), cached, errors: errors.map((ep) => `${ep.family}#${ep.seed}: ${String(ep.error).split("\n")[0]}`) };
}

export function decodeEpisodes(episodes, name) {
  const samples = [];
  episodes.forEach((ep, e) => {
    for (const s of ep.samples ?? []) samples.push(decodeSample(s, name, e, ep));
  });
  return samples;
}

function fromB64(b64, Type) {
  const buf = Buffer.from(b64, "base64");
  return new Type(buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength));
}

const EMPTY = Object.freeze([]);
function decodeSample(s, coll, e, ep) {
  return {
    coll,
    e,
    fam: ep.family,
    seed: ep.seed,
    t: s.t,
    tick: s.tick,
    lvl: s.lvl,
    cx: s.cx,
    x: fromB64(s.x, Float32Array),
    g: s.g ? fromB64(s.g, Float64Array) : null,
    gv: s.gv,
    v0: s.v0,
    prev: s.prev,
    tSel: s.sel,
    tTier: s.tier,
    tScore: s.score,
    tOrigin: s.origin,
    tProgram: s.program,
    tPlain: s.plainSel === 1,
    nFut: s.nFutures,
    completedCatalogue: s.completedCatalogue,
    uSel: s.uSel,
    uTier: s.uTier,
    tiers: Int8Array.from(s.tiers),
    scores: Float64Array.from(s.scores),
    pos: Int8Array.from(s.pos),
    inf: s.inf,
    catSel: s.catSel,
    catTier: s.catTier,
    catScore: s.catScore,
    cat: s.cat.map((c) => ({
      accepted: c[0] === 1,
      hard: c[1].length ? Object.freeze(c[1].slice()) : EMPTY,
      soft: c[2].length ? Object.freeze(c[2].slice()) : EMPTY,
      num: Float64Array.from([c[3], c[4], c[5], c[6], c[7], c[8], c[9], c[10], c[11]]),
      overlap: c[12] === 1,
      unavoidable: c[13] === 1,
    })),
    ret: s.ret,
    cf: s.cf ?? null,
    deep: 0,
    target: null,
  };
}

// =============================================================================================
// Offline exact replay of prior-ordered catalogue searches and the training targets
// =============================================================================================

export function makeEvaluator(mods) {
  const { core, cand, RECOVERY_STRATEGY_CATALOG } = mods;
  const N = core.STRATEGY_COUNT;
  const FAMILY = RECOVERY_STRATEGY_CATALOG.map((s) => s.family);
  const PF_CFG = core.resolvePfConfig();
  const uniformPrior = core.combineProposalPrior(null, null, core.resolvePfConfig({ learning: LEARNING_FLAGS.uniform }));

  function summaryObj(s, i) {
    const c = s.cat[i];
    const n = c.num;
    const hard = c.hard.slice();
    const soft = c.soft.slice();
    const reasons = hard.concat(soft);
    return {
      strategyIndex: i,
      variantOf: null,
      family: FAMILY[i],
      accepted: c.accepted,
      hardViolations: hard,
      softViolations: soft,
      rejectionReasons: reasons,
      rejectionReason: reasons[0] ?? null,
      cumulativeRisk: n[0],
      cvar90Risk: n[1],
      metrics: { lateralShiftM: n[2], endSpeedMps: n[3], minVehicleGapM: n[4], minStaticGapM: n[5] },
      harm: { vru: n[6], tanker: n[7], societal: n[8] },
      physicalOverlap: c.overlap,
      unavoidableCollision: c.unavoidable,
    };
  }

  /** The facade's tiered selection (incl. its prior adjustment) among the first k programs of `order`. */
  function selectAmong(s, order, k, prior) {
    const subset = [];
    for (let j = 0; j < k && j < order.length; j++) subset.push(summaryObj(s, order[j]));
    const opts = { egoSpeedMps: s.v0, previousStrategyIndex: s.prev >= 0 ? s.prev : undefined };
    let scoreAdjust;
    if (prior.source !== "uniform") {
      let pMax = 0;
      for (let i = 0; i < N; i++) if (prior.probs[i] > pMax) pMax = prior.probs[i];
      scoreAdjust = (r) => core.selectionPriorPenalty(prior.probs, pMax, r.strategyIndex, PF_CFG);
    }
    const sel = cand.selectBestRollout(subset, { ...opts, scoreAdjust });
    return { idx: sel.selected.strategyIndex, tier: sel.tier, score: cand.strategySelectionScore(sel.selected, opts) };
  }

  function searchOutcome(s, prior) {
    const order = core.rankByPrior(prior.probs);
    const out = { reach: order.indexOf(s.tSel) + 1, idx: [], tier: [], score: [] };
    for (const k of K_LIST) {
      const r = selectAmong(s, order, k, prior);
      out.idx.push(r.idx);
      out.tier.push(r.tier);
      out.score.push(r.score);
    }
    return out;
  }

  const missOf = (s, o, j) => o.tier[j] > s.tTier || (s.tTier <= 2 && o.score[j] - s.tScore > MATERIALITY) || (s.tTier === 3 && o.idx[j] !== s.tSel);

  function policyTarget(s) {
    const t = new Float64Array(N);
    const bestTier = Number.isInteger(s.uTier) ? s.uTier : s.tTier;
    if (bestTier <= 2) {
      let min = Infinity;
      for (let i = 0; i < N; i++) if (s.tiers[i] === bestTier && s.scores[i] < min) min = s.scores[i];
      for (let i = 0; i < N; i++) t[i] = s.tiers[i] === bestTier ? Math.exp(-(s.scores[i] - min) / POLICY_TEMPERATURE) : 0;
    } else {
      for (let i = 0; i < N; i++) t[i] = s.inf & (1 << i) ? 0 : Math.exp(-s.pos[i]);
    }
    let sum = 0;
    for (let i = 0; i < N; i++) sum += t[i];
    if (!(sum > 0)) {
      t.fill(0);
      t[s.tSel] = 1;
      sum = 1;
    }
    for (let i = 0; i < N; i++) t[i] = (1 - LABEL_SMOOTHING) * (t[i] / sum) + LABEL_SMOOTHING / N;
    return t;
  }

  const gruPrior = (s) => core.combineProposalPrior(s.g ? { probs: s.g } : null, null, PF_CFG);
  const fpnPrior = (s, inf) => core.combineProposalPrior(null, { probs: inf.probs }, PF_CFG);
  // The deployed proposal prior: the kit's default configuration with both learned inputs available.
  const runtimePrior = (s, inf) => core.combineProposalPrior(s.g ? { probs: s.g } : null, { probs: inf.probs }, PF_CFG);
  const MIX40_CFG = core.resolvePfConfig({ rlPriorMix: 0.4 });
  const gruFpn40Prior = (s, inf) => core.combineProposalPrior(s.g ? { probs: s.g } : null, { probs: inf.probs }, MIX40_CFG);

  return { N, summaryObj, selectAmong, searchOutcome, missOf, policyTarget, gruPrior, fpnPrior, runtimePrior, gruFpn40Prior, uniformPrior, PF_CFG };
}

function pearson(xs, ys) {
  const n = xs.length;
  if (n < 3) return 0;
  const mx = mean(xs);
  const my = mean(ys);
  let num = 0;
  let dx = 0;
  let dy = 0;
  for (let i = 0; i < n; i++) {
    num += (xs[i] - mx) * (ys[i] - my);
    dx += (xs[i] - mx) ** 2;
    dy += (ys[i] - my) ** 2;
  }
  return dx > 0 && dy > 0 ? num / Math.sqrt(dx * dy) : 0;
}

function ranks(arr) {
  const n = arr.length;
  const idx = arr.map((v, i) => [v, i]).sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  const r = new Array(n);
  for (let i = 0; i < n; ) {
    let j = i;
    while (j + 1 < n && idx[j + 1][0] === idx[i][0]) j++;
    for (let k = i; k <= j; k++) r[idx[k][1]] = (i + j) / 2 + 1;
    i = j + 1;
  }
  return r;
}

const spearman = (xs, ys) => (xs.length < 3 ? 0 : pearson(ranks(xs), ranks(ys)));

function auc(scores, labels) {
  const pos = labels.filter((l) => l === 1).length;
  const neg = labels.length - pos;
  if (!pos || !neg) return null;
  const r = ranks(scores);
  let sum = 0;
  for (let i = 0; i < labels.length; i++) if (labels[i] === 1) sum += r[i];
  return (sum - (pos * (pos + 1)) / 2) / (pos * neg);
}

/** Search metrics of one proposal prior over a set of labelled snapshots. */
function priorMetrics(ev, samples, priorOf) {
  const agree = K_LIST.map(() => 0);
  const tierLoss = K_LIST.map(() => 0);
  const regret = K_LIST.map(() => 0);
  const reaches = [];
  let miss = 0;
  const byLevel = {};
  const perSample = [];
  for (const s of samples) {
    const o = ev.searchOutcome(s, priorOf(s));
    reaches.push(o.reach);
    (byLevel[s.lvl] ??= []).push(o.reach);
    K_LIST.forEach((k, j) => {
      if (o.idx[j] === s.tSel) agree[j]++;
      if (o.tier[j] > s.tTier) tierLoss[j]++;
      if (o.tier[j] === s.tTier && s.tTier <= 2) regret[j] += Math.max(0, o.score[j] - s.tScore);
    });
    if (ev.missOf(s, o, 0)) miss++;
    perSample.push(o.reach, ...o.idx);
  }
  const n = samples.length || 1;
  const out = { n: samples.length };
  K_LIST.forEach((k, j) => {
    out[`agree${k}`] = r6(agree[j] / n);
  });
  out.agreeTight = r6(mean(K_LIST.map((k, j) => agree[j] / n)));
  out.reachMean = r6(mean(reaches));
  out.reachMedian = reaches.length ? reaches.slice().sort((a, b) => a - b)[Math.floor((reaches.length - 1) / 2)] : 0;
  K_LIST.forEach((k, j) => {
    out[`tierLoss${k}`] = r6(tierLoss[j] / n);
    out[`regret${k}`] = r6(regret[j] / n);
  });
  out.miss3 = r6(miss / n);
  out.reachMeanByLevel = Object.fromEntries(Object.entries(byLevel).sort().map(([k, v]) => [k, r6(mean(v))]));
  return { metrics: out, perSample };
}

/** Full evaluation of a network (and the non-FPN baselines) on a labelled snapshot set. */
export function evaluateSet(ev, samples, net, extraNets = {}) {
  const infs = samples.map((s) => net.infer(s.x));
  const infOf = new Map(samples.map((s, i) => [s, infs[i]]));
  const res = {};
  const digests = {};
  const priors = {
    uniform: () => ev.uniformPrior,
    gru: (s) => ev.gruPrior(s),
    fpn: (s) => ev.fpnPrior(s, infOf.get(s)),
    runtime: (s) => ev.runtimePrior(s, infOf.get(s)),
    gruFpn40: (s) => ev.gruFpn40Prior(s, infOf.get(s)),
  };
  for (const [name, fn] of Object.entries(extraNets)) {
    const m = new Map(samples.map((s) => [s, fn.infer(s.x)]));
    priors[name] = (s) => ev.runtimePrior(s, m.get(s));
  }
  for (const [name, fn] of Object.entries(priors)) {
    const r = priorMetrics(ev, samples, fn);
    res[name] = r.metrics;
    digests[name] = sha256(JSON.stringify(r.perSample));
  }
  // value head vs Monte-Carlo returns; deep-search head vs a shallow miss under the network's own prior
  const values = infs.map((i) => i.value);
  const returns = samples.map((s) => s.ret);
  const dsp = infs.map((i) => i.deepSearchProb);
  const deepLabels = samples.map((s) => (ev.missOf(s, ev.searchOutcome(s, ev.runtimePrior(s, infOf.get(s))), 0) ? 1 : 0));
  res.value = { pearson: r6(pearson(values, returns)), spearman: r6(spearman(values, returns)), meanPred: r6(mean(values)), meanReturn: r6(mean(returns)) };
  const deepAuc = auc(dsp, deepLabels);
  res.deepSearch = { auc: deepAuc === null ? null : r6(deepAuc), positiveRate: r6(mean(deepLabels)), meanProb: r6(mean(dsp)) };
  res.n = samples.length;
  res.teacher = {
    reference: `${REFERENCE.futures}-future default-engine reference`,
    tier1Rate: r6(mean(samples.map((s) => (s.tTier === 1 ? 1 : 0)))),
    tier3Rate: r6(mean(samples.map((s) => (s.tTier === 3 ? 1 : 0)))),
    nonCatalogueSelectionRate: r6(mean(samples.map((s) => (s.tPlain ? 0 : 1)))),
    referenceMatchesBestCatalogueOutcome: r6(mean(samples.map((s) => (s.uSel === s.tSel ? 1 : 0)))),
    meanFutures: r6(mean(samples.map((s) => s.nFut))),
    meanCatalogueCompletions: r6(mean(samples.map((s) => s.completedCatalogue ?? 0))),
  };
  res.labelsDigest = sha256(JSON.stringify(samples.map((s) => [s.fam, s.seed, s.tick ?? s.t, s.tSel, s.tTier, s.tScore, s.tProgram ?? null, s.ret])));
  res.searchDigests = digests;
  const withCf = samples.filter((s) => s.cf);
  if (withCf.length) res.engineTight = engineTightMetrics(withCf);
  return res;
}

/**
 * Decision-level effect on the deployed engine: the same engine's tight-budget search replayed on each
 * snapshot with every proposal-prior arm, scored against the teacher (selection, tier, material miss).
 */
function engineTightMetrics(samples) {
  const n = samples.length;
  const out = { n };
  for (const mode of ARM_NAMES) {
    let agree = 0;
    let exact = 0;
    let tierLoss = 0;
    let miss = 0;
    let regret = 0;
    let futures = 0;
    for (const s of samples) {
      const [idx, tier, score, used, program] = s.cf[mode];
      if (idx === s.tSel) agree++;
      if (program === s.tProgram) exact++;
      if (tier > s.tTier) tierLoss++;
      if (tier > s.tTier || (s.tTier <= 2 && score - s.tScore > MATERIALITY) || (s.tTier === 3 && idx !== s.tSel)) miss++;
      if (tier === s.tTier && s.tTier <= 2) regret += Math.max(0, score - s.tScore);
      futures += used;
    }
    out[mode] = { agree: r6(agree / n), exactProgram: r6(exact / n), tierLoss: r6(tierLoss / n), materialMiss: r6(miss / n), regret: r6(regret / n), futuresPerDecision: r6(futures / n) };
  }
  const checked = samples.filter((s) => typeof s.cf.actual === "string");
  out.selfCheck = { checked: checked.length, runtimeReplayMatchesActualSelection: checked.length ? r6(mean(checked.map((s) => (s.cf.runtime[4] === s.cf.actual ? 1 : 0)))) : null };
  return out;
}

// =============================================================================================
// Training (mirror-symmetrised MLP, Adam, deterministic)
// =============================================================================================

/**
 * Coefficients of the runtime proposal mixture, read from the kit's combineProposalPrior:
 * mixture_i = a + b * gru_i + d * fpn_i (checked to be exactly linear).
 */
export function mixtureCoefficients(core) {
  const N = core.STRATEGY_COUNT;
  const cfg = core.resolvePfConfig();
  const g = new Float64Array(N);
  const p = new Float64Array(N);
  g[0] = 1;
  p[1] = 1;
  const m = core.combineProposalPrior({ probs: g }, { probs: p }, cfg).probs;
  const coef = { a: m[2], b: m[0] - m[2], d: m[1] - m[2] };
  const gr = Float64Array.from({ length: N }, (_, i) => (i * 7 + 3) % 11 + 1);
  const pr = Float64Array.from({ length: N }, (_, i) => (i * 5 + 2) % 13 + 1);
  const sg = gr.reduce((s, v) => s + v, 0);
  const sp = pr.reduce((s, v) => s + v, 0);
  for (let i = 0; i < N; i++) {
    gr[i] /= sg;
    pr[i] /= sp;
  }
  const check = core.combineProposalPrior({ probs: gr }, { probs: pr }, cfg).probs;
  for (let i = 0; i < N; i++) {
    if (Math.abs(check[i] - (coef.a + coef.b * gr[i] + coef.d * pr[i])) > 1e-12) throw new Error("combineProposalPrior is not a linear GRU/FPN mixture; update the training objective");
  }
  return coef;
}

/**
 * Per-sample loss and gradient of the mirror-symmetrised network (accumulated into `G`):
 * policy cross-entropy against the teacher target, cross-entropy of the runtime GRU+FPN mixture
 * (combineProposalPrior: a + b g + d p, default (0.02/15 + 0.4 g + 0.6 p) / 1.02), Huber value regression
 * of the normalised Monte-Carlo return and the deep-search binary cross-entropy.
 */
export function createSampleTrainer(learning, net, hp, mixture = { a: 0.02 / 15 / 1.02, b: 0.4 / 1.02, d: 0.6 / 1.02 }) {
  const N = learning.FPN_MIRROR_STRATEGY.length;
  const MS = learning.FPN_MIRROR_STRATEGY;
  const VO = learning.FPN_VALUE_OUTPUT;
  const DO = learning.FPN_DEEP_OUTPUT;
  const layout = net.layout;
  const W = net.weights;
  const G = new Float64Array(W.length);
  const traceA = {};
  const traceB = {};
  const zA = new Float64Array(learning.FPN_OUTPUT_DIM);
  const zB = new Float64Array(learning.FPN_OUTPUT_DIM);
  const dzA = new Float64Array(learning.FPN_OUTPUT_DIM);
  const dzB = new Float64Array(learning.FPN_OUTPUT_DIM);
  const xmBuf = new Float64Array(layout.sizes[0]);
  const logits = new Float64Array(N);
  const p = new Float64Array(N);
  const dl = new Float64Array(N);
  const dLdp = new Float64Array(N);
  const dIn = layout.layers.map((L) => new Float64Array(L.nIn));
  const { a: MA, b: MB, d: MD } = mixture;

  function backward(trace, dz) {
    let delta = dz;
    for (let l = layout.layers.length - 1; l >= 0; l--) {
      const { nIn, nOut, w, b } = layout.layers[l];
      const input = l === 0 ? trace.x : trace.h[l - 1];
      for (let r = 0; r < nOut; r++) {
        const d = delta[r];
        if (d === 0) continue;
        G[b + r] += d;
        const base = w + r * nIn;
        for (let i = 0; i < nIn; i++) G[base + i] += d * input[i];
      }
      if (l > 0) {
        const prev = trace.h[l - 1];
        const next = dIn[l];
        next.fill(0);
        for (let r = 0; r < nOut; r++) {
          const d = delta[r];
          if (d === 0) continue;
          const base = w + r * nIn;
          for (let i = 0; i < nIn; i++) next[i] += W[base + i] * d;
        }
        for (let i = 0; i < nIn; i++) next[i] *= 1 - prev[i] * prev[i];
        delta = next;
      }
    }
  }

  /** Adds this sample's gradient into G and returns its loss terms. */
  function accumulate(s) {
    const losses = { policy: 0, mixture: 0, value: 0, deep: 0 };
    net.forwardRaw(s.x, zA, traceA);
    learning.mirrorFuturesPriorFeatures(s.x, xmBuf);
    net.forwardRaw(xmBuf, zB, traceB);
    let max = -Infinity;
    for (let i = 0; i < N; i++) {
      logits[i] = 0.5 * (zA[i] + zB[MS[i]]);
      if (logits[i] > max) max = logits[i];
    }
    let sum = 0;
    for (let i = 0; i < N; i++) {
      p[i] = Math.exp(logits[i] - max);
      sum += p[i];
    }
    for (let i = 0; i < N; i++) p[i] /= sum;
    const t = s.target;
    for (let i = 0; i < N; i++) {
      dl[i] = hp.wPolicy * (p[i] - t[i]);
      if (t[i] > 0) losses.policy -= t[i] * Math.log(Math.max(p[i], 1e-300));
    }
    if (hp.wMixture > 0) {
      let S = 0;
      for (let i = 0; i < N; i++) {
        const g = s.g ? s.g[i] : 1 / N;
        const mix = MA + MB * g + MD * p[i];
        if (t[i] > 0) losses.mixture -= t[i] * Math.log(mix);
        dLdp[i] = (-t[i] / mix) * MD;
        S += p[i] * dLdp[i];
      }
      for (let i = 0; i < N; i++) dl[i] += hp.wMixture * p[i] * (dLdp[i] - S);
    }
    const v = 0.5 * (zA[VO] + zB[VO]);
    const err = v - (s.ret - net.valueMean) / net.valueStd;
    const dv = hp.wValue * Math.max(-1, Math.min(1, err));
    losses.value = Math.abs(err) <= 1 ? 0.5 * err * err : Math.abs(err) - 0.5;
    const d = 0.5 * (zA[DO] + zB[DO]);
    const q = d >= 0 ? 1 / (1 + Math.exp(-d)) : Math.exp(d) / (1 + Math.exp(d));
    const dd = hp.wDeep * (q - s.deep);
    losses.deep = s.deep ? -Math.log(Math.max(q, 1e-300)) : -Math.log(Math.max(1 - q, 1e-300));
    dzA.fill(0);
    dzB.fill(0);
    for (let i = 0; i < N; i++) {
      dzA[i] = 0.5 * dl[i];
      dzB[MS[i]] = 0.5 * dl[i];
    }
    dzA[VO] = dzB[VO] = 0.5 * dv;
    dzA[DO] = dzB[DO] = 0.5 * dd;
    backward(traceA, dzA);
    backward(traceB, dzB);
    losses.total = hp.wPolicy * losses.policy + hp.wMixture * losses.mixture + hp.wValue * losses.value + hp.wDeep * losses.deep;
    return losses;
  }
  return { G, accumulate };
}

export function trainNetwork(mods, ev, D, iteration, labelNet, hp) {
  const { learning, core, Random } = mods;
  const dim = core.PF_PRIOR_FEATURE_DIM;
  // normalisation over the training set and its mirror image (keeps the map exactly reflection-consistent)
  const mu = new Float64Array(dim);
  const sq = new Float64Array(dim);
  const xm = new Float64Array(dim);
  for (const s of D) {
    learning.mirrorFuturesPriorFeatures(s.x, xm);
    for (let j = 0; j < dim; j++) {
      mu[j] += s.x[j] + xm[j];
      sq[j] += s.x[j] * s.x[j] + xm[j] * xm[j];
    }
  }
  const std = new Float64Array(dim);
  for (let j = 0; j < dim; j++) {
    mu[j] /= 2 * D.length;
    std[j] = Math.max(hp.stdFloor, Math.sqrt(Math.max(0, sq[j] / (2 * D.length) - mu[j] * mu[j])));
  }
  const rets = D.map((s) => s.ret);
  const vMean = mean(rets);
  const vStd = Math.max(0.05, Math.sqrt(mean(rets.map((r) => (r - vMean) ** 2))));
  for (const s of D) s.target = ev.policyTarget(s);
  const setDeep = (netOrNull) => {
    let pos = 0;
    for (const s of D) {
      const prior = netOrNull ? ev.runtimePrior(s, netOrNull.infer(s.x)) : ev.gruPrior(s);
      s.deep = ev.missOf(s, ev.searchOutcome(s, prior), 0) ? 1 : 0;
      pos += s.deep;
    }
    return pos / Math.max(1, D.length);
  };
  const deepRates = [setDeep(labelNet)];

  const layout = learning.futuresPriorLayout(hp.hidden);
  const rng = new Random(`fpn-v1:iteration-${iteration}`);
  const W0 = new Float64Array(layout.parameterCount);
  layout.layers.forEach((L, l) => {
    const gain = l === layout.layers.length - 1 ? 0.1 : 1;
    const lim = gain * Math.sqrt(6 / (L.nIn + L.nOut));
    for (let i = L.w; i < L.b; i++) W0[i] = rng.range(-lim, lim);
  });
  const net = new learning.FuturesPriorNetwork({ hidden: hp.hidden, weights: W0, normalisation: { mean: mu, std, value: { mean: vMean, std: vStd } }, id: `fpn-training-${iteration}` });
  const W = net.weights;
  const P = W.length;
  const mixture = mixtureCoefficients(core);
  const trainer = createSampleTrainer(learning, net, hp, mixture);
  const G = trainer.G;
  const m1 = new Float64Array(P);
  const m2 = new Float64Array(P);
  let step = 0;
  const order = D.map((_, i) => i);
  const log = [];
  for (let epoch = 0; epoch < hp.epochs; epoch++) {
    if (hp.relabelEpochs.includes(epoch)) deepRates.push(setDeep(net));
    const lr = hp.lrMin + 0.5 * (hp.lrMax - hp.lrMin) * (1 + Math.cos((Math.PI * epoch) / hp.epochs));
    for (let i = order.length - 1; i > 0; i--) {
      const j = Math.floor(rng.next() * (i + 1));
      const t = order[i];
      order[i] = order[j];
      order[j] = t;
    }
    const tot = { policy: 0, mixture: 0, value: 0, deep: 0 };
    for (let start = 0; start < order.length; start += hp.batch) {
      const end = Math.min(order.length, start + hp.batch);
      G.fill(0);
      for (let bi = start; bi < end; bi++) {
        const l = trainer.accumulate(D[order[bi]]);
        tot.policy += l.policy;
        tot.mixture += l.mixture;
        tot.value += l.value;
        tot.deep += l.deep;
      }
      const scale = 1 / (end - start);
      let norm2 = 0;
      for (let i = 0; i < P; i++) {
        G[i] = G[i] * scale + hp.weightDecay * W[i];
        norm2 += G[i] * G[i];
      }
      const clip = Math.min(1, hp.clip / Math.max(1e-12, Math.sqrt(norm2)));
      step++;
      const c1 = 1 / (1 - 0.9 ** step);
      const c2 = 1 / (1 - 0.999 ** step);
      for (let i = 0; i < P; i++) {
        const g = G[i] * clip;
        m1[i] = 0.9 * m1[i] + 0.1 * g;
        m2[i] = 0.999 * m2[i] + 0.001 * g * g;
        W[i] -= (lr * (m1[i] * c1)) / (Math.sqrt(m2[i] * c2) + 1e-8);
      }
    }
    const n = D.length;
    log.push({ epoch, lr: r6(lr), policyCE: r6(tot.policy / n), mixtureCE: r6(tot.mixture / n), valueHuber: r6(tot.value / n), deepBCE: r6(tot.deep / n) });
  }
  deepRates.push(setDeep(net));
  return { net, log, deepPositiveRates: deepRates.map(r6), valueNorm: { mean: r6(vMean), std: r6(vStd) }, mixture };
}
/** Freeze a trained network into its shipped form (8 significant digits) and identify it by hash. */
export function freezeNetwork(learning, net, idPrefix) {
  const json = net.toJSON();
  json.weights = json.weights.map((w) => Number(w.toPrecision(8)));
  json.normalisation.mean = json.normalisation.mean.map((w) => Number(w.toPrecision(10)));
  json.normalisation.std = json.normalisation.std.map((w) => Number(w.toPrecision(10)));
  const h = learning.futuresPriorSha256(json);
  json.id = `${idPrefix}-${h.weightsSha256.slice(0, 10)}`;
  json.weightsSha256 = h.weightsSha256;
  json.parametersSha256 = h.parametersSha256;
  const frozen = learning.FuturesPriorNetwork.fromJSON(json);
  return { json, net: frozen, spec: { id: json.id, sha: h.parametersSha256, json } };
}

function episodeSummary(episodes) {
  const solv = episodes.filter((e) => e.solvable);
  const dec = episodes.reduce((s, e) => s + (e.decisions ?? 0), 0);
  return {
    episodes: episodes.length,
    errors: episodes.filter((e) => e.error).length,
    collisionFreeSolvable: r6(mean(solv.map((e) => (e.collisionFree ? 1 : 0)))),
    collisionFreeAll: r6(mean(episodes.map((e) => (e.collisionFree ? 1 : 0)))),
    secondaryRate: r6(mean(episodes.map((e) => (e.secondaryCollision ? 1 : 0)))),
    safeRecovery: r6(mean(episodes.map((e) => (e.safeRecovery ? 1 : 0)))),
    meanSeverity: r6(mean(episodes.map((e) => e.severityProxy ?? 0))),
    decisions: dec,
    futuresPerDecision: r6(dec ? episodes.reduce((s, e) => s + (e.futuresMean ?? 0) * (e.decisions ?? 0), 0) / dec : 0),
    meanDeepSearchProb: episodes.some((e) => e.deepSearchProbMean !== null && e.deepSearchProbMean !== undefined)
      ? r6(mean(episodes.filter((e) => Number.isFinite(e.deepSearchProbMean)).map((e) => e.deepSearchProbMean)))
      : null,
  };
}

function beats(a, b) {
  const gainPp = 100 * (a.agreeTight - b.agreeTight);
  const reductionPct = b.reachMean > 0 ? 100 * (1 - a.reachMean / b.reachMean) : 0;
  return {
    agreementGainPp: r6(gainPp),
    futuresReductionPct: r6(reductionPct),
    passed: gainPp >= PRE_REGISTERED.margins.agreementGainPp - 1e-9 || reductionPct >= PRE_REGISTERED.margins.futuresReductionPct - 1e-9,
  };
}

function improvementFrom(evalRes) {
  const final = evalRes.runtime;
  const vsGruOnly = beats(final, evalRes.gru);
  const vsUniform = beats(final, evalRes.uniform);
  const it0 = evalRes.iteration0;
  const vsIteration0 = it0 ? { ...beats(final, it0), nonRegression: final.agreeTight >= it0.agreeTight - 0.01 - 1e-12 && final.reachMean <= 1.02 * it0.reachMean + 1e-12 } : null;
  return {
    rule: PRE_REGISTERED.rule,
    final: { agreeTight: final.agreeTight, reachMean: final.reachMean, agree3: final.agree3, agree4: final.agree4, agree6: final.agree6 },
    gruOnly: { agreeTight: evalRes.gru.agreeTight, reachMean: evalRes.gru.reachMean },
    uniform: { agreeTight: evalRes.uniform.agreeTight, reachMean: evalRes.uniform.reachMean },
    gruFpn40: evalRes.gruFpn40 ? { agreeTight: evalRes.gruFpn40.agreeTight, reachMean: evalRes.gruFpn40.reachMean } : null,
    iteration0: it0 ? { agreeTight: it0.agreeTight, reachMean: it0.reachMean } : null,
    vsGruOnly,
    vsUniform,
    vsIteration0,
    passed: Boolean(vsGruOnly.passed && vsUniform.passed && vsIteration0?.nonRegression),
  };
}

function curvePoint(iteration, trainingSamples, onPolicy, fixed) {
  const brief = (m) => ({ agree3: m.agree3, agree4: m.agree4, agree6: m.agree6, agreeTight: m.agreeTight, reachMean: m.reachMean });
  const pick = (r) => ({
    n: r.n,
    runtime: brief(r.runtime),
    gruFpn40: brief(r.gruFpn40),
    gru: brief(r.gru),
    uniform: brief(r.uniform),
    valuePearson: r.value.pearson,
    deepSearchAuc: r.deepSearch.auc,
    engineTight: r.engineTight ? { n: r.engineTight.n, ...Object.fromEntries(ARM_NAMES.map((a) => [a, r.engineTight[a].agree])) } : null,
  });
  return { iteration, trainingSamples, onPolicy: pick(onPolicy), fixedTeacherStates: fixed ? pick(fixed) : null };
}

/** Numeric leaves of an object (stable order) for reproduction comparison. */
function numericLeaves(obj, prefix = "", out = []) {
  if (obj === null || obj === undefined) return out;
  if (typeof obj === "number") out.push([prefix, obj]);
  else if (typeof obj === "object") for (const k of Object.keys(obj).sort()) numericLeaves(obj[k], prefix ? `${prefix}.${k}` : k, out);
  return out;
}

export async function loadMods() {
  return {
    core: await imp("src/reinforcement/parallel-futures-core.js"),
    cand: await imp("src/reinforcement/emergency-decision-candidates.js"),
    learning: await imp("src/reinforcement/parallel-futures-learning.js"),
    lib: await imp("src/core/emergency-scenario-library.js"),
    Random: (await imp("src/core/random.js")).Random,
    RECOVERY_STRATEGY_CATALOG: (await imp("src/reinforcement/emergency-contracts.js")).RECOVERY_STRATEGY_CATALOG,
  };
}

function inRange(seed, [a, b]) {
  return seed >= a && seed <= b;
}

/** Seed hygiene: training/validation inside their ranges, mutually disjoint and outside every protected range. */
export function checkSeedDisjointness(seedsUsed) {
  const issues = [];
  const train = new Set(seedsUsed.training.flatMap((s) => s.seeds));
  const val = new Set(seedsUsed.validation.seeds);
  for (const s of train) if (!inRange(s, SEED_RANGES.training)) issues.push(`training seed ${s} outside ${SEED_RANGES.training.join("-")}`);
  for (const s of val) if (!inRange(s, SEED_RANGES.validation)) issues.push(`validation seed ${s} outside ${SEED_RANGES.validation.join("-")}`);
  for (const s of [...train, ...val]) for (const f of SEED_RANGES.forbidden) if (inRange(s, f.range)) issues.push(`seed ${s} inside protected ${f.name} range`);
  for (const s of train) if (val.has(s)) issues.push(`seed ${s} used for training and validation`);
  return { ok: issues.length === 0 && train.size > 0 && val.size > 0, issues, trainingSeedCount: train.size, validationSeedCount: val.size };
}

// =============================================================================================
// Training run
// =============================================================================================

async function trainMain(args) {
  const mods = await loadMods();
  const ev = makeEvaluator(mods);
  const plan = args.quick ? QUICK_PLAN : FULL_PLAN;
  // Betrayal/promise configurations are evaluation-only scenarios and never enter training or validation.
  const families = (plan.families ?? mods.lib.EMERGENCY_SURVIVE_SCENARIO_IDS.slice()).filter((id) => !/betray|promise/i.test(id));
  const outDir = args.out ? resolve(args.out) : args.quick ? join(SCRATCH, "quick") : dirname(CHECKPOINT_PATH);
  const ckptPath = args.quick || args.out ? join(outDir, "parallel-futures-prior-v1.json") : CHECKPOINT_PATH;
  const reportPath = args.quick || args.out ? join(outDir, "parallel-futures-prior-v1.report.json") : REPORT_PATH;
  mkdirSync(outDir, { recursive: true });
  const registry = await imp("src/reinforcement/parallel-futures-engines.js");
  const engineId = registry.PF_DEFAULT_ENGINE_ID;
  const fingerprint = sourceFingerprint(engineId);
  const t0 = performance.now();
  const pool = await createPool(args.workers);
  const ctx = { pool, fingerprint, useCache: args.cache };
  const tightBase = { controller: "tight", label: true, engineId };
  try {
    const valSpec = plan.validation;
    const valFixed = await collect(ctx, "val-teacher", jobsFor(valSpec, families, { controller: "teacher", label: true, engineId }));
    if (args.collectOnly) {
      const it0 = plan.iterations[0];
      await collect(ctx, "train-it0", jobsFor(it0, families, { controller: "teacher", label: true, engineId }));
      console.log(`collected validation teacher states and iteration-0 training states into ${CACHE_DIR}`);
      return;
    }
    const datasets = [];
    const iterations = [];
    const learningCurve = [];
    const frozen = [];
    let prev = null;
    for (const spec of plan.iterations) {
      const it = spec.iteration;
      const jobs = jobsFor(spec, families, it === 0 ? { controller: "teacher", label: true, engineId } : { ...tightBase, net: prev.spec, priorMode: "runtime" });
      const coll = await collect(ctx, `train-it${it}`, jobs);
      datasets.push(coll);
      const D = datasets.flatMap((c) => c.samples);
      const tTrain = performance.now();
      const trained = trainNetwork(mods, ev, D, it, prev ? prev.net : null, plan.hyper);
      const fz = freezeNetwork(mods.learning, trained.net, `fpn-v1-it${it}`);
      const trainSeconds = (performance.now() - tTrain) / 1000;
      process.stderr.write(`  [train-it${it}] ${D.length} samples, ${plan.hyper.epochs} epochs, ${trainSeconds.toFixed(1)} s, last ${JSON.stringify(trained.log.at(-1))}\n`);
      const valOn = await collect(ctx, `val-onpolicy-it${it}`, jobsFor(valSpec, families, { ...tightBase, net: fz.spec, priorMode: "runtime", counterfactual: true }));
      const evalOn = evaluateSet(ev, valOn.samples, fz.net, frozen.length ? { iteration0: frozen[0].net } : {});
      const evalFixed = evaluateSet(ev, valFixed.samples, fz.net);
      frozen.push(fz);
      iterations.push({
        iteration: it,
        networkId: fz.json.id,
        weightsSha256: fz.json.weightsSha256,
        collection: {
          name: coll.name,
          controller: it === 0 ? `reference (${engineId}, ${REFERENCE.futures} futures, no learned components) drives the car` : `registry engine '${engineId}' at the tight budget (<= ${TIGHT_BUDGET.max} futures), guided by GRU + ${prev.json.id}`,
          seeds: { from: spec.from, perFamily: spec.perFamily, peaceful: spec.peaceful },
          labelledSnapshots: coll.samples.length,
          seconds: coll.seconds,
          cached: coll.cached,
          errors: coll.errors,
          closedLoop: episodeSummary(coll.episodes),
        },
        aggregatedSamples: D.length,
        training: { seconds: r6(trainSeconds), deepPositiveRates: trained.deepPositiveRates, valueNormalisation: trained.valueNorm, runtimeMixture: trained.mixture, epochs: trained.log },
        validation: {
          onPolicy: { collection: valOn.name, seconds: valOn.seconds, errors: valOn.errors, closedLoop: episodeSummary(valOn.episodes), metrics: evalOn },
          fixedTeacherStates: { collection: valFixed.name, metrics: evalFixed },
        },
      });
      learningCurve.push(curvePoint(it, D.length, evalOn, evalFixed));
      process.stderr.write(`  [it${it}] onPolicy runtime agreeTight=${evalOn.runtime.agreeTight} reach=${evalOn.runtime.reachMean} | gru+fpn(0.4) ${evalOn.gruFpn40.agreeTight}/${evalOn.gruFpn40.reachMean} | gru ${evalOn.gru.agreeTight}/${evalOn.gru.reachMean} | uniform ${evalOn.uniform.agreeTight}/${evalOn.uniform.reachMean} | value r=${evalOn.value.pearson} deepAUC=${evalOn.deepSearch.auc}\n`);
      prev = fz;
    }
    const final = frozen.at(-1);
    const finalEval = iterations.at(-1).validation.onPolicy.metrics;
    const improvement = improvementFrom(finalEval);
    // Closed-loop tight-budget ablation on the validation seeds: the same registry engine and seeds with the
    // non-learned (uniform), GRU-only, runtime (FPN-only while rlPriorMix = 0) and GRU+FPN (rlPriorMix 0.4) priors.
    const closedLoopTight = { engineId, budget: TIGHT_BUDGET };
    for (const mode of ARM_NAMES) {
      const coll = await collect(ctx, `val-closedloop-tight-${mode}`, jobsFor(valSpec, families, { controller: "tight", label: false, engineId, priorMode: mode, net: PRIOR_ARMS[mode].usesNetwork ? final.spec : null }));
      closedLoopTight[mode] = episodeSummary(coll.episodes);
    }
    const seedsUsed = {
      training: plan.iterations.map((s) => ({ iteration: s.iteration, seeds: seedListOf(s), perFamily: s.perFamily, peaceful: s.peaceful })),
      validation: { seeds: seedListOf(valSpec), perFamily: valSpec.perFamily, peaceful: valSpec.peaceful },
    };
    const seedCheck = checkSeedDisjointness(seedsUsed);
    const fingerprintEnd = sourceFingerprint(engineId);
    const teacher = {
      description: `engine-consistent reference on the same snapshot: '${engineId}' in fixed-count mode with ${REFERENCE.futures} futures, no learned components, the controller's learned world model; facade tiered selection; the 15 plain catalogue programs completed for exact replay and per-program outcomes`,
      reference: { engineId, ...REFERENCE },
      meanFuturesPerSnapshot: iterations.at(-1).validation.onPolicy.metrics.teacher.meanFutures,
      policyTemperature: POLICY_TEMPERATURE,
      labelSmoothing: LABEL_SMOOTHING,
      materiality: MATERIALITY,
      deepSearchK: DEEP_K,
      valueReturn: { gammaPerSecond: GAMMA_PER_S, rewards: "safe recovery +1 (collision-free only +0.4) at episode end; ego collision -(1 + min(1, closing/15)); VRU contact -2.5; third-party collision -0.6" },
    };
    const iteration0Json = frozen[0].json;
    const checkpoint = {
      ...final.json,
      training: {
        algorithm: `expert iteration (large-budget search teacher; DAgger aggregation of on-policy states visited by the '${engineId}' engine at a tight budget)`,
        onPolicyEngine: engineId,
        iterations: iterations.length,
        seedRanges: { training: SEED_RANGES.training, validation: SEED_RANGES.validation, forbidden: SEED_RANGES.forbidden },
        seedsUsed,
        families,
        teacher,
        hyperparameters: plan.hyper,
        iterationMetrics: learningCurve,
        improvement,
        preRegistered: PRE_REGISTERED,
        report: "parallel-futures-prior-v1.report.json",
        createdBy: "tools/train-parallel-futures.mjs",
      },
      sourceFingerprint: fingerprintEnd.digest,
    };
    const report = {
      schema: "parallel-futures-prior-v1-report",
      checkpoint: { file: "parallel-futures-prior-v1.json", id: final.json.id, weightsSha256: final.json.weightsSha256, parametersSha256: final.json.parametersSha256 },
      quick: args.quick,
      seconds: r6((performance.now() - t0) / 1000),
      workers: args.workers,
      preRegistered: PRE_REGISTERED,
      seedRanges: SEED_RANGES,
      seedsUsed,
      seedCheck,
      families,
      teacher,
      hyperparameters: plan.hyper,
      onPolicyEngine: { engineId, source: "parallel-futures-engines.js PF_DEFAULT_ENGINE_ID at training time", tightConfig: TIGHT_CONFIG },
      kList: K_LIST,
      iterations,
      learningCurve,
      improvement,
      closedLoopTight,
      finalValidation: {
        spec: { families, validation: valSpec, base: { ...tightBase, priorMode: "runtime", counterfactual: true } },
        metrics: finalEval,
      },
      engineLevelTight: finalEval.engineTight ?? null,
      iterationNetworks: { 0: iteration0Json },
      developmentNotes: DEVELOPMENT_NOTES,
      sourceFingerprint: { start: fingerprint, end: fingerprintEnd, driftDuringTraining: fingerprint.digest !== fingerprintEnd.digest },
    };
    writeFileSync(ckptPath, `${JSON.stringify(checkpoint)}\n`);
    writeFileSync(reportPath, `${JSON.stringify(report, null, 1)}\n`);
    console.log(`checkpoint ${ckptPath} (${final.json.id})`);
    console.log(`report     ${reportPath}`);
    for (const p of learningCurve) console.log(`it${p.iteration} n=${p.trainingSamples} onPolicy runtime agreeTight=${p.onPolicy.runtime.agreeTight} reach=${p.onPolicy.runtime.reachMean} | gru+fpn(0.4) ${p.onPolicy.gruFpn40.agreeTight}/${p.onPolicy.gruFpn40.reachMean} | gru ${p.onPolicy.gru.agreeTight}/${p.onPolicy.gru.reachMean} | uniform ${p.onPolicy.uniform.agreeTight}/${p.onPolicy.uniform.reachMean} | value r=${p.onPolicy.valuePearson} deepAUC=${p.onPolicy.deepSearchAuc}`);
    console.log(`improvement: ${JSON.stringify(improvement)}`);
    console.log(`engine-level tight (${engineId}): ${JSON.stringify(finalEval.engineTight ?? null)}`);
    console.log(`closed-loop tight (${engineId}): ${JSON.stringify(closedLoopTight)}`);
    if (fingerprint.digest !== fingerprintEnd.digest) console.log("WARNING: source fingerprint changed during training");
  } finally {
    await pool.close();
  }
}

// =============================================================================================
// Verification (sealed acceptance check)
// =============================================================================================

async function verifyMain(args) {
  const t0 = performance.now();
  const outDir = process.env.PROVE_IT_OUTPUT_DIR ? resolve(process.env.PROVE_IT_OUTPUT_DIR) : join(SCRATCH, "verify");
  mkdirSync(outDir, { recursive: true });
  const mods = await loadMods();
  const ev = makeEvaluator(mods);
  const ckptPath = args.dir ? join(resolve(args.dir), "parallel-futures-prior-v1.json") : CHECKPOINT_PATH;
  const reportPath = args.dir ? join(resolve(args.dir), "parallel-futures-prior-v1.report.json") : REPORT_PATH;
  const out = { schema: "pf-rl-training-verify-v1", verified: false, checkpoint: ckptPath.replace(ROOT, "").replaceAll("\\", "/"), problems: [] };
  let pool = null;
  try {
    const ckpt = JSON.parse(readFileSync(ckptPath, "utf8"));
    const report = JSON.parse(readFileSync(reportPath, "utf8"));
    const hashes = mods.learning.futuresPriorSha256(ckpt);
    out.checkpointId = ckpt.id ?? null;
    out.checkpointSha256 = hashes;
    out.checkpointSha256Matches = Boolean(
      hashes && hashes.weightsSha256 === ckpt.weightsSha256 && hashes.parametersSha256 === ckpt.parametersSha256 && report.checkpoint?.weightsSha256 === ckpt.weightsSha256 && report.checkpoint?.parametersSha256 === ckpt.parametersSha256,
    );
    if (!out.checkpointSha256Matches) out.problems.push("checkpoint hash mismatch");
    const net = mods.learning.loadFuturesPrior(ckpt);
    if (!net) throw new Error("shipped checkpoint is the untrained placeholder");
    const it0Json = report.iterationNetworks?.[0];
    const it0Hash = it0Json ? mods.learning.futuresPriorSha256(it0Json) : null;
    const it0 = it0Json ? mods.learning.loadFuturesPrior(it0Json) : null;
    const it0Ok = Boolean(it0 && it0Hash.weightsSha256 === report.iterations?.[0]?.weightsSha256);
    if (!it0Ok) out.problems.push("iteration-0 network missing or hash mismatch");
    out.iterations = Array.isArray(report.iterations) ? report.iterations.length : 0;
    out.trainingIterationsInCheckpoint = ckpt.training?.iterations ?? null;
    if (out.iterations < 2 || out.trainingIterationsInCheckpoint !== out.iterations) out.problems.push("fewer than 2 expert-iteration rounds or checkpoint/report disagree");
    const seedCheck = checkSeedDisjointness(report.seedsUsed);
    const ckptSeedCheck = checkSeedDisjointness(ckpt.training?.seedsUsed ?? { training: [], validation: { seeds: [] } });
    const rangesOk =
      JSON.stringify(report.seedRanges) === JSON.stringify(SEED_RANGES) && JSON.stringify(ckpt.training?.seedRanges?.training) === JSON.stringify(SEED_RANGES.training) && JSON.stringify(ckpt.training?.seedRanges?.validation) === JSON.stringify(SEED_RANGES.validation);
    out.trainingSeedsDisjointFromEval = seedCheck.ok && ckptSeedCheck.ok && rangesOk && JSON.stringify(report.seedsUsed) === JSON.stringify(ckpt.training?.seedsUsed);
    out.seedCheck = { report: seedCheck, checkpoint: ckptSeedCheck, rangesMatchProtocol: rangesOk, protectedRanges: SEED_RANGES.forbidden };
    if (!out.trainingSeedsDisjointFromEval) out.problems.push("seed hygiene failed");
    // Fresh deterministic re-collection of the final on-policy validation states (no cache) + teacher relabelling.
    const spec = report.finalValidation.spec;
    out.onPolicyEngine = spec.base?.engineId ?? null;
    const fingerprint = sourceFingerprint(spec.base?.engineId ?? null);
    out.sourceFingerprintMatchesTraining = fingerprint.digest === report.sourceFingerprint?.end?.digest;
    if (!out.sourceFingerprintMatchesTraining) {
      out.sourceFilesChangedSinceTraining = Object.keys(fingerprint.files).filter((f) => fingerprint.files[f] !== report.sourceFingerprint?.end?.files?.[f]);
    }
    pool = await createPool(args.workers);
    const finalSpec = { id: ckpt.id, sha: ckpt.parametersSha256, json: ckpt };
    const coll = await collect({ pool, fingerprint, useCache: false, strict: false }, "verify-val-onpolicy", jobsFor(spec.validation, spec.families, { ...spec.base, net: finalSpec }));
    const recomputed = evaluateSet(ev, coll.samples, net, it0 ? { iteration0: it0 } : {});
    const stored = report.finalValidation.metrics;
    const a = numericLeaves(stored);
    const b = new Map(numericLeaves(recomputed));
    let maxAbsDiff = 0;
    const missing = [];
    for (const [k, v] of a) {
      if (!b.has(k)) {
        missing.push(k);
        continue;
      }
      const w = b.get(k);
      const d = Number.isNaN(v) && Number.isNaN(w) ? 0 : Math.abs(v - w);
      if (!(d <= maxAbsDiff)) maxAbsDiff = Number.isFinite(d) ? d : Infinity;
    }
    const digestsMatch = recomputed.labelsDigest === stored.labelsDigest && Object.keys(stored.searchDigests).every((k) => stored.searchDigests[k] === recomputed.searchDigests[k]);
    out.reproduced = {
      matchesReport: missing.length === 0 && maxAbsDiff <= 1e-9 && digestsMatch && recomputed.n === stored.n && coll.errors.length === 0,
      maxAbsDiff,
      comparedNumbers: a.length,
      missingNumbers: missing.slice(0, 20),
      labelsDigestMatches: recomputed.labelsDigest === stored.labelsDigest,
      searchDigestsMatch: digestsMatch,
      samples: recomputed.n,
      storedSamples: stored.n,
      episodes: coll.episodes.length,
      episodeErrors: coll.errors,
      seconds: coll.seconds,
      recomputed: { runtime: recomputed.runtime, gruFpn40: recomputed.gruFpn40, gru: recomputed.gru, uniform: recomputed.uniform, fpn: recomputed.fpn, iteration0: recomputed.iteration0, value: recomputed.value, deepSearch: recomputed.deepSearch },
    };
    if (!out.reproduced.matchesReport) out.problems.push("validation numbers not reproduced");
    out.improvement = improvementFrom(recomputed);
    if (!out.improvement.passed) out.problems.push("pre-registered improvement not met");
    out.learningCurve = report.learningCurve;
    out.closedLoopTight = report.closedLoopTight;
    out.engineLevelTight = recomputed.engineTight ?? null;
    out.preRegistered = PRE_REGISTERED;
    out.verified = Boolean(out.checkpointSha256Matches && it0Ok && out.iterations >= 2 && out.trainingIterationsInCheckpoint === out.iterations && out.trainingSeedsDisjointFromEval && out.reproduced.matchesReport && out.improvement.passed);
  } catch (e) {
    out.problems.push(String(e?.stack ?? e).slice(0, 2000));
    out.verified = false;
  } finally {
    if (pool) await pool.close();
  }
  out.seconds = r6((performance.now() - t0) / 1000);
  const file = join(outDir, "pf-rl-training-verify.json");
  writeFileSync(file, `${JSON.stringify(out, null, 2)}\n`);
  console.log(`verified=${out.verified} hash=${out.checkpointSha256Matches} iterations=${out.iterations} seedsDisjoint=${out.trainingSeedsDisjointFromEval} reproduced=${out.reproduced?.matchesReport} (maxAbsDiff=${out.reproduced?.maxAbsDiff}) improvement=${out.improvement?.passed} -> ${file}`);
  if (out.problems.length) console.log(`problems: ${out.problems.join(" | ")}`);
  process.exitCode = out.verified ? 0 : 1;
}

const isEntryPoint = isMainThread && Boolean(process.argv[1]) && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isEntryPoint) {
  const args = parseArgs(process.argv.slice(2));
  if (args.verify) await verifyMain(args);
  else await trainMain(args);
} else if (!isMainThread && workerData?.role === "fpn-episode-worker") {
  workerMain().catch((e) => parentPort.postMessage({ type: "fatal", error: String(e?.stack ?? e) }));
}
