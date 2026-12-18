import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

import {
  createPeacefulControlScenario,
  createStandaloneEmergencyScenario,
  evaluateEmergencyEpisodeOutcome,
  getEmergencyScenarioHumanCommand,
  stepStandaloneEmergencyScenario,
} from "../src/core/emergency-scenario-library.js";
import { RECOVERY_STRATEGY_CATALOG } from "../src/reinforcement/emergency-contracts.js";
import { TemporalObservationWindow } from "../src/reinforcement/emergency-decision-candidates.js";
import { createIntegratedEmergencyController, setDefaultEmergencyModels } from "../src/reinforcement/emergency-integrated-controller.js";
import { EmergencyTemporalActorCritic } from "../src/reinforcement/emergency-temporal-ppo.js";
import { LearnedResidualWorldModel } from "../src/reinforcement/emergency-world-state.js";
import { PF_STOP_REASONS, validatePlanningTrace } from "../src/reinforcement/parallel-futures-contracts.js";
import {
  STRATEGY_COUNT,
  assessSituationComplexity,
  catalogFuture,
  combineProposalPrior,
  computeExplorationBudget,
  createFuturesEvaluator,
  futuresPriorGuidance,
  resolvePfConfig,
  selectFuture,
  temporalPolicyGuidance,
} from "../src/reinforcement/parallel-futures-core.js";
import { createParallelFuturesCandidate } from "../src/reinforcement/parallel-futures.js";
import * as tree from "../src/reinforcement/parallel-futures-search-tree.js";

const ppo = EmergencyTemporalActorCritic.fromJSON(JSON.parse(readFileSync(new URL("../public/threejs/emergency-intervention-ppo-v1.json", import.meta.url), "utf8")));
const wm = LearnedResidualWorldModel.fromJSON(JSON.parse(readFileSync(new URL("../public/threejs/emergency-world-model-v1.json", import.meta.url), "utf8")));
setDefaultEmergencyModels({ temporalPolicy: ppo, residualWorldModel: wm });

const INTERVENTION_STATES = ["CRITICAL_HAZARD", "AUTONOMOUS_INTERVENTION", "ACTIVE_RECOVERY"];

/** Real estimated snapshots (legal sensors only) captured from the standalone scenario pipeline. */
function captureFrames(family, seed, { maxTicks = 700, every = 30, max = 8 } = {}) {
  const world = family === "peaceful" ? createPeacefulControlScenario(seed) : createStandaloneEmergencyScenario(family, seed);
  const ctrl = createIntegratedEmergencyController({ systemId: "selected-multistep-decision-model", recordTrace: false });
  const out = { calm: null, critical: [] };
  let ticks = 0;
  while (!evaluateEmergencyEpisodeOutcome(world).done && ticks < maxTicks) {
    const o = ctrl.step(world, getEmergencyScenarioHumanCommand(world));
    const ws = o.estimatedWorldState;
    if (ws && !out.calm && ticks > 12 && o.fsmState === "MANUAL_DRIVING") out.calm = ws;
    if (ws && INTERVENTION_STATES.includes(o.fsmState) && ticks % every === 0 && out.critical.length < max) out.critical.push(ws);
    stepStandaloneEmergencyScenario(world, o.appliedCommand);
    ticks++;
  }
  return out;
}

const peaceful = captureFrames("peaceful", 58001, { maxTicks: 120 });
const multiThreat = captureFrames("al-warraq-multi-threat", 71001);
const closingGap = captureFrames("rapidly-closing-gap", 71002);
const squeeze = captureFrames("front-and-rear-squeeze", 71001, { every: 15, max: 8 });
const CALM = peaceful.calm;
const HARD_FRAMES = [...multiThreat.critical.slice(0, 3), ...closingGap.critical.slice(0, 3)];
const ALL_CRITICAL = [...multiThreat.critical, ...closingGap.critical];
const SQUEEZE_FRAMES = squeeze.critical;

const freshContext = (extra = {}) => ({ temporalPolicy: ppo, residualModel: wm, observationWindow: new TemporalObservationWindow(), ...extra });
const search = (ws, config = resolvePfConfig(), extra = {}) => tree.searchFutures(ws, freshContext(extra), config);
const evaluatedOf = (res) => res.futures.filter((f) => f.status === "evaluated");

/** Everything an engine decides, without the (large) rollouts. */
function project(res) {
  return {
    stop: res.stopReason,
    used: res.evaluator.usedFutures,
    modeledMs: Number(res.evaluator.modeledLatencyMs.toFixed(9)),
    log: res.searchLog,
    futures: res.futures.map((f) => [
      f.id,
      f.parentId,
      f.status,
      f.origin,
      f.depth,
      f.strategy.id,
      f.branchTimeS,
      f.rollout ? f.rollout.cumulativeRisk : null,
      f.pruneReason,
      f.contingency ? f.contingency.expectedRisk : null,
    ]),
  };
}

/** Snapshot proxy: any read of actor / world internals throws (the engine may only use the legal estimate). */
function legalOnly(value) {
  if (value === null || typeof value !== "object" || ArrayBuffer.isView(value) || value instanceof Map || value instanceof Set) return value;
  return new Proxy(value, {
    get(target, prop, receiver) {
      if (prop === "actors" || prop === "actorIndex" || prop === "world") throw new Error(`illegal read of ${String(prop)}`);
      const v = Reflect.get(target, prop, receiver);
      const d = Reflect.getOwnPropertyDescriptor(target, prop);
      if (d && d.configurable === false && d.writable === false) return v;
      return legalOnly(v);
    },
    has(target, prop) {
      if (prop === "actors" || prop === "actorIndex") throw new Error(`illegal probe of ${String(prop)}`);
      return Reflect.has(target, prop);
    },
  });
}

test("the tree engine plugs into the facade and produces valid replayable traces", () => {
  assert.equal(tree.ENGINE_ID, "tree");
  for (const ws of [CALM, ...HARD_FRAMES.slice(0, 3)]) {
    const traces = [];
    const candidate = createParallelFuturesCandidate(tree, { onTrace: (t) => traces.push(t) });
    const decision = candidate.decide(ws, freshContext());
    assert.equal(traces.length, 1);
    const trace = traces[0];
    const v = validatePlanningTrace(trace);
    assert.ok(v.ok, v.errors.join("\n"));
    assert.equal(trace.engine, "tree");
    assert.ok(PF_STOP_REASONS.includes(trace.budget.stopReason), trace.budget.stopReason);
    assert.equal(trace.candidates.filter((c) => c.verdict === "selected").length, 1);
    assert.ok(decision.command && Number.isFinite(decision.command.steer));
    assert.ok(trace.searchLog.length > 0 && trace.searchLog.length <= 200);
    assert.equal(trace.searchLog[trace.searchLog.length - 1].op, "stop");
  }
});

test("the search is deterministic: same inputs give identical futures, log and decision", () => {
  for (const ws of [CALM, HARD_FRAMES[0], HARD_FRAMES[HARD_FRAMES.length - 1]]) {
    const a = search(ws);
    const b = search(ws);
    assert.deepEqual(project(a), project(b));
    const selA = selectFuture(a.evaluator, a.futures, a.guidance);
    const selB = selectFuture(b.evaluator, b.futures, b.guidance);
    assert.equal(selA.selectedFuture.id, selB.selectedFuture.id);
    assert.equal(selA.tier, selB.tier);
  }
});

test("the budget is respected: never evaluates when exhausted, at least minFutures, within futures and modelled latency", () => {
  for (const ws of [CALM, ...ALL_CRITICAL]) {
    const config = resolvePfConfig();
    const complexity = assessSituationComplexity(ws);
    const budget = computeExplorationBudget(complexity, ws, config);
    const gru = temporalPolicyGuidance(ws, freshContext());
    const prior = combineProposalPrior(gru, null, config);
    const real = createFuturesEvaluator(ws, freshContext(), config, budget);
    let evaluations = 0;
    let whileExhausted = 0;
    const evaluator = new Proxy(real, {
      get(target, prop) {
        if (prop === "evaluate") {
          return (f) => {
            evaluations++;
            if (target.exhausted()) whileExhausted++;
            return target.evaluate(f);
          };
        }
        const v = Reflect.get(target, prop, target);
        return typeof v === "function" ? v.bind(target) : v;
      },
    });
    const res = tree.runTreeSearch({ worldState: ws, context: freshContext(), config, complexity, budget, gru, learned: null, prior, evaluator });
    assert.equal(whileExhausted, 0, "evaluate() was called on an exhausted evaluator");
    assert.equal(evaluations, real.usedFutures);
    assert.ok(real.usedFutures >= budget.minFutures, `evaluated ${real.usedFutures} < minFutures ${budget.minFutures}`);
    assert.ok(real.usedFutures <= budget.maxFutures, `evaluated ${real.usedFutures} > maxFutures ${budget.maxFutures}`);
    real.humanContinue();
    assert.ok(real.modeledLatencyMs <= budget.workBudgetMs + 1e-9, `modelled ${real.modeledLatencyMs} > ${budget.workBudgetMs}`);
    assert.ok(res.futures.length <= 40, `${res.futures.length} listed futures`);
    assert.ok(res.searchLog.length <= 200);
    assert.ok(PF_STOP_REASONS.includes(res.stopReason));
  }
  // negative control: the spy really flags an evaluation on an exhausted evaluator
  {
    const ws = HARD_FRAMES[0];
    const config = resolvePfConfig();
    const budget = { ...computeExplorationBudget(assessSituationComplexity(ws), ws, config), maxFutures: 1 };
    const real = createFuturesEvaluator(ws, freshContext(), config, budget);
    let whileExhausted = 0;
    const spy = (f) => {
      if (real.exhausted()) whileExhausted++;
      return real.evaluate(f);
    };
    spy(catalogFuture(0));
    assert.throws(() => spy(catalogFuture(1)), /budget exceeded/);
    assert.equal(whileExhausted, 1);
  }
});

test("fixed-count mode evaluates exactly N futures: no early stop, no branching, no pruning", () => {
  for (const n of [3, 7, 20]) {
    const config = resolvePfConfig({ fixedFutures: n });
    for (const ws of [CALM, HARD_FRAMES[0]]) {
      const res = search(ws, config);
      assert.equal(res.evaluator.usedFutures, n, `fixed ${n}`);
      assert.equal(res.stopReason, "budget-exhausted");
      assert.ok(res.evaluator.exhausted());
      for (const f of res.futures) {
        assert.ok(!["branch", "tree-expansion"].includes(f.origin), `no branching in fixed mode (${f.origin})`);
        assert.ok(f.status === "evaluated" || f.status === "pending" || /^infeasible/.test(f.pruneReason ?? ""), `unexpected ${f.status} ${f.pruneReason}`);
      }
      res.evaluator.humanContinue();
      assert.ok(res.evaluator.modeledLatencyMs <= res.budget.workBudgetMs + 1e-9);
    }
  }
  const traces = [];
  const candidate = createParallelFuturesCandidate(tree, { config: { fixedFutures: 6 }, onTrace: (t) => traces.push(t) });
  candidate.decide(HARD_FRAMES[0], freshContext());
  assert.ok(validatePlanningTrace(traces[0]).ok);
  assert.equal(traces[0].budget.used.futures, 6);
  assert.equal(traces[0].budget.fixed, true);
});

test("every future is a complete multi-step program (three-phase catalogue program, refinement or multi-segment sequence)", () => {
  const seen = new Set();
  for (const ws of [CALM, ...ALL_CRITICAL]) {
    const res = search(ws, resolvePfConfig({ branching: { minSpread: 0 } }));
    for (const f of res.futures) {
      const s = f.strategy;
      if (f.status !== "evaluated") continue;
      assert.ok(s.phase1 && s.phase2 && s.phase3, `${s.id} lacks its three phases`);
      if (s.family === "sequence") {
        assert.ok(s.segments.length >= 2, "sequence needs at least two segments");
        assert.equal(s.segments[0].startS, 0);
        for (let i = 1; i < s.segments.length; i++) assert.ok(s.segments[i].startS > s.segments[i - 1].startS);
      } else {
        assert.ok(RECOVERY_STRATEGY_CATALOG[s.variantOf ?? s.index], `${s.id} is not a catalogue program or its refinement`);
      }
      seen.add(s.family === "sequence" ? "sequence" : f.origin === "refine" || f.origin === "rl-trim" ? "refinement" : "catalogue");
    }
    const traces = [];
    createParallelFuturesCandidate(tree, { config: { branching: { minSpread: 0 } }, onTrace: (t) => traces.push(t) }).decide(ws, freshContext());
    for (const c of traces[0].candidates.filter((x) => x.status === "evaluated")) assert.ok(c.segments.length >= 2, `${c.id} is a single immediate command`);
  }
  assert.ok(seen.has("catalogue") && seen.has("sequence"), `kinds seen: ${[...seen]}`);
});

test("the engine reads only the legal estimated snapshot", () => {
  const guarded = legalOnly(HARD_FRAMES[0]);
  assert.throws(() => guarded.actors, /illegal read/);
  assert.throws(() => guarded.ego.actorIndex, /illegal read/);
  const viaGuard = search(guarded);
  const direct = search(HARD_FRAMES[0]);
  assert.deepEqual(project(viaGuard), project(direct));
  const calm = search(legalOnly(CALM));
  assert.ok(calm.evaluator.usedFutures >= 2);
});

test("the number of futures adapts to the situation: few for a calm one, many for a threatening one", () => {
  const calm = search(CALM);
  assert.equal(calm.complexity.level, "simple");
  assert.ok(calm.evaluator.usedFutures >= calm.budget.minFutures);
  assert.ok(["trivial-safe", "tree-converged"].includes(calm.stopReason), calm.stopReason);
  assert.ok(calm.evaluator.usedFutures <= 3, `calm situation used ${calm.evaluator.usedFutures} futures`);
  const used = HARD_FRAMES.map((ws) => search(ws).evaluator.usedFutures);
  assert.ok(Math.min(...used) > calm.evaluator.usedFutures, `calm ${calm.evaluator.usedFutures} vs threatening ${used}`);
  assert.ok(Math.max(...used) >= 8, `threatening frames used ${used}`);
  // the same snapshot under a tight versus a generous modelled-latency allowance explores differently
  const tight = search(HARD_FRAMES[0], resolvePfConfig({ availableComputeMs: 5 }));
  const generous = search(HARD_FRAMES[0]);
  assert.ok(tight.evaluator.usedFutures < generous.evaluator.usedFutures, `${tight.evaluator.usedFutures} vs ${generous.evaluator.usedFutures}`);
});

test("it still works with every learning component disabled (the non-learned planning baseline)", () => {
  const config = resolvePfConfig({ learning: { useRlPrior: false, useLearnedPrior: false, useValue: false, useDepthHead: false } });
  for (const ws of [CALM, HARD_FRAMES[0], HARD_FRAMES[HARD_FRAMES.length - 1]]) {
    const res = search(ws, config);
    assert.equal(res.guidance.prior.source, "uniform");
    assert.equal(res.evaluator.state.valueCalls, 0);
    assert.ok(res.evaluator.usedFutures >= res.budget.minFutures);
    assert.ok(res.evaluator.usedFutures <= res.budget.maxFutures);
    const traces = [];
    createParallelFuturesCandidate(tree, { config: { learning: config.learning }, onTrace: (t) => traces.push(t) }).decide(ws, freshContext());
    assert.ok(validatePlanningTrace(traces[0]).ok);
    assert.equal(traces[0].rl.priorSource, "uniform");
  }
});

test("the learned deep-search need modulates exploration and an unlearned prior stays optional", () => {
  const net = (deepSearchProb) => ({
    id: "unit-futures-prior",
    infer: () => ({ probs: Float64Array.from({ length: STRATEGY_COUNT }, () => 1 / STRATEGY_COUNT), value: 0, deepSearchProb }),
  });
  const frames = [...ALL_CRITICAL, CALM];
  const total = (deep) => frames.reduce((s, ws) => s + search(ws, resolvePfConfig(), { futuresPrior: net(deep) }).evaluator.usedFutures, 0);
  const shallow = total(0.02);
  const deepTotal = total(0.98);
  assert.ok(deepTotal > shallow, `deep ${deepTotal} vs shallow ${shallow}`);
  const res = search(HARD_FRAMES[0], resolvePfConfig(), { futuresPrior: net(0.7) });
  assert.equal(res.guidance.learned.deepSearchProb, 0.7);
  assert.equal(res.guidance.prior.source, "futures-prior");
  assert.equal(futuresPriorGuidance(HARD_FRAMES[0], res.complexity, res.guidance.gru, freshContext(), resolvePfConfig({ learning: { useLearnedPrior: false } })), null);
});

test("uncertainty branches share one trunk and branch time, respect the per-trunk limit and are annotated as a contingency group", () => {
  const config = resolvePfConfig({ branching: { minSpread: 0 } });
  let groups = 0;
  let annotated = 0;
  for (const ws of ALL_CRITICAL) {
    const res = search(ws, config);
    if (!res.budget.branchingAllowed) {
      assert.ok(!res.futures.some((f) => f.origin === "branch"), "no branching when the budget forbids it");
      continue;
    }
    const byParent = new Map();
    for (const f of evaluatedOf(res).filter((x) => x.origin === "branch")) {
      if (!byParent.has(f.parentId)) byParent.set(f.parentId, []);
      byParent.get(f.parentId).push(f);
    }
    for (const [parentId, kids] of byParent) {
      const trunk = res.futures.find((f) => f.id === parentId);
      assert.equal(trunk.status, "evaluated");
      assert.ok(kids.length <= config.branching.maxBranchesPerTrunk);
      assert.ok(config.branching.branchTimesS.includes(kids[0].branchTimeS));
      for (const k of kids) {
        assert.equal(k.branchTimeS, kids[0].branchTimeS, "one branch time per trunk");
        assert.equal(k.strategy.family, "sequence");
        assert.equal(k.strategy.segments[0].strategy.id, trunk.strategy.id, "the continuation keeps the trunk's first segment");
        assert.equal(k.strategy.segments[1].startS, k.branchTimeS);
        if (k.contingency) {
          assert.equal(k.contingency, trunk.contingency, "the whole group shares one contingency record");
          assert.equal(k.contingency.branchTimeS, k.branchTimeS);
          assert.ok(k.contingency.members.includes(trunk.id) && k.contingency.members.includes(k.id));
          assert.ok(k.contingency.chooser.includes(k.id), "an annotated continuation is the best response in some likely scenario");
          annotated++;
        } else if (trunk.contingency) {
          assert.ok(!trunk.contingency.members.includes(k.id), "an unused continuation is left out of the group");
        }
      }
      groups++;
    }
  }
  assert.ok(groups >= 1, "expected at least one uncertainty branch among the captured threatening frames");
  assert.ok(annotated >= 1, "expected at least one continuation that is part of an annotated contingency group");
  // negative control: with an unreachable spread threshold there are no uncertainty branches
  for (const ws of ALL_CRITICAL) {
    const res = search(ws, resolvePfConfig({ branching: { minSpread: 5 } }));
    assert.ok(!res.futures.some((f) => f.origin === "branch"));
  }
});

/**
 * Evaluates every program the engine pruned by the logged selection bound or by a prefix check on a separate
 * unbudgeted evaluator and reports the ones that would have beaten the engine's own pick.
 */
function pruningViolations(ws, config) {
  const res = search(ws, config);
  const pruned = res.futures.filter((f) => f.status === "pruned-dominated" || f.status === "pruned-prefix");
  for (const f of pruned) assert.ok(typeof f.pruneReason === "string" && f.pruneReason.length > 0, "pruned futures carry a reason");
  const base = selectFuture(res.evaluator, res.futures, res.guidance);
  const probe = createFuturesEvaluator(ws, freshContext(), resolvePfConfig(), null);
  const clones = [];
  for (const f of pruned.filter((x) => !/^infeasible-/.test(x.pruneReason) && x.strategy.family !== "sequence" && x.strategy.variantOf == null)) {
    const clone = catalogFuture(f.strategy.index, { prior: f.prior });
    clone.id = `probe-${f.id}`;
    probe.evaluate(clone);
    clones.push({ clone, reason: f.pruneReason });
  }
  if (!clones.length) return { checked: 0, bound: 0, violations: [] };
  const union = selectFuture(res.evaluator, [...res.futures.filter((x) => x.status === "evaluated"), ...clones.map((c) => c.clone)], res.guidance);
  const slack = 2 * res.evaluator.config.valueWeight;
  const baseScore = union.scoreOf.get(base.selectedFuture.rollout);
  const violations = [];
  if (union.tier < base.tier) violations.push("a pruned program reaches a better selection tier");
  else if (union.tier === base.tier) {
    const winner = clones.find((c) => c.clone.rollout === union.selectedFuture.rollout);
    const unionBest = union.scoreOf.get(union.selectedFuture.rollout);
    if (winner && unionBest < baseScore - slack) violations.push(`${winner.clone.strategy.id} (${winner.reason}) beats the pick by ${(baseScore - unionBest).toFixed(3)}`);
  }
  return { checked: clones.length, bound: clones.filter((c) => /^selection-bound/.test(c.reason)).length, violations };
}

test("pruned programs are exactly infeasible or provably dominated: evaluating them afterwards never changes the decision", () => {
  // Bound soundness must hold for any prior penalty cap; an uncapped prior keeps the selection bound active
  // on these frames so the check is not vacuous.
  const config = resolvePfConfig({ priorLogCap: null });
  let checked = 0;
  let bound = 0;
  for (const ws of [CALM, ...ALL_CRITICAL.slice(0, 4), ...SQUEEZE_FRAMES]) {
    const gates = search(ws, config).futures.filter((f) => /^infeasible-/.test(f.pruneReason ?? ""));
    if (ws.ego.speed > 4.2) assert.ok(gates.some((f) => f.strategy.family === "reverse"), "reverse is gated above 4.2 m/s");
    const r = pruningViolations(ws, config);
    assert.deepEqual(r.violations, []);
    checked += r.checked;
    bound += r.bound;
  }
  assert.ok(checked >= 1 && bound >= 1, `pruned programs verified: ${checked} (selection bound ${bound})`);
  for (const ws of SQUEEZE_FRAMES) assert.deepEqual(pruningViolations(ws, resolvePfConfig()).violations, [], "sound with the default cap");
});

test("negative control: an unsound pruning bound is caught by the same check", () => {
  const unsound = resolvePfConfig({ tree: { boundMargin: -5 } });
  let violations = 0;
  for (const ws of SQUEEZE_FRAMES) violations += pruningViolations(ws, unsound).violations.length;
  assert.ok(violations >= 1, "pruning with a broken bound must be detected");
});

test("rescue continuations are unannotated sequences under hard-violating nodes; the previous strategy is warm-started", () => {
  let rescues = 0;
  for (const ws of ALL_CRITICAL) {
    const res = search(ws);
    for (const f of evaluatedOf(res).filter((x) => x.origin === "tree-expansion")) {
      const trunk = res.futures.find((x) => x.id === f.parentId);
      assert.ok(trunk.rollout.hardViolations.length > 0, "rescues extend hard-violating nodes only");
      assert.equal(f.strategy.family, "sequence");
      assert.equal(f.contingency, null, "a rescue is not a response to uncertainty and is not annotated");
      rescues++;
    }
  }
  assert.ok(rescues >= 1, "expected at least one rescue continuation among the captured threatening frames");
  const prev = 2; // EMERGENCY_BRAKING
  const warm = search(HARD_FRAMES[0], resolvePfConfig(), { previousStrategyIndex: prev });
  assert.ok(evaluatedOf(warm).some((f) => f.origin === "warm-start" && f.strategy.index === prev), "the previous strategy is evaluated and labelled warm-start");
});
