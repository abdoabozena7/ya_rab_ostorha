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
import { rolloutCandidateStrategy } from "../src/reinforcement/emergency-decision-candidates.js";
import {
  createIntegratedEmergencyController,
  setDefaultEmergencyModels,
} from "../src/reinforcement/emergency-integrated-controller.js";
import { EmergencyTemporalActorCritic } from "../src/reinforcement/emergency-temporal-ppo.js";
import { LearnedResidualWorldModel } from "../src/reinforcement/emergency-world-state.js";
import {
  PF_CANDIDATE_ORIGINS,
  PF_STOP_REASONS,
  validatePlanningTrace,
} from "../src/reinforcement/parallel-futures-contracts.js";
import { STRATEGY_COUNT, actionSequenceOf, resolvePfConfig } from "../src/reinforcement/parallel-futures-core.js";
import { createParallelFuturesCandidate } from "../src/reinforcement/parallel-futures.js";
import * as voi from "../src/reinforcement/parallel-futures-search-voi.js";

const ppo = EmergencyTemporalActorCritic.fromJSON(JSON.parse(readFileSync(new URL("../public/threejs/emergency-intervention-ppo-v1.json", import.meta.url), "utf8")));
const wm = LearnedResidualWorldModel.fromJSON(JSON.parse(readFileSync(new URL("../public/threejs/emergency-world-model-v1.json", import.meta.url), "utf8")));
setDefaultEmergencyModels({ temporalPolicy: ppo, residualWorldModel: wm });

const LOG_OPS = new Set(["propose", "prefix", "prune", "evaluate", "branch", "refine", "stop"]);
const LEARNING_OFF = { learning: { useRlPrior: false, useLearnedPrior: false, useValue: false, useDepthHead: false } };

/** Real estimated snapshots captured from the standalone scenario pipeline (legal sensors only). */
function captureFrames(family, seed, { maxTicks = 700, every = 15 } = {}) {
  const world = family === "peaceful" ? createPeacefulControlScenario(seed) : createStandaloneEmergencyScenario(family, seed);
  const ctrl = createIntegratedEmergencyController({ systemId: "selected-multistep-decision-model", recordTrace: false });
  const frames = { calm: null, critical: null, list: [] };
  let ticks = 0;
  while (!evaluateEmergencyEpisodeOutcome(world).done && ticks < maxTicks) {
    const out = ctrl.step(world, getEmergencyScenarioHumanCommand(world));
    const ws = out.estimatedWorldState;
    if (ws && !frames.calm && ticks > 12 && out.fsmState === "MANUAL_DRIVING") frames.calm = ws;
    if (ws && !frames.critical && ["CRITICAL_HAZARD", "AUTONOMOUS_INTERVENTION"].includes(out.fsmState)) frames.critical = ws;
    if (ws && ["CRITICAL_HAZARD", "AUTONOMOUS_INTERVENTION", "ACTIVE_RECOVERY"].includes(out.fsmState) && ticks % every === 0) frames.list.push(ws);
    stepStandaloneEmergencyScenario(world, out.appliedCommand);
    ticks++;
  }
  return frames;
}

const multiThreat = captureFrames("al-warraq-multi-threat", 71001);
const closingGap = captureFrames("rapidly-closing-gap", 71002);
const weaver = captureFrames("uncertain-erratic-weaver", 71001);
const peaceful = captureFrames("peaceful", 58001, { maxTicks: 120 });
const snapshots = [multiThreat.critical, closingGap.critical, weaver.critical, ...multiThreat.list.slice(0, 4), ...closingGap.list.slice(0, 4), ...weaver.list.slice(0, 6)].filter(Boolean);

const freshContext = (extra = {}) => ({ temporalPolicy: ppo, residualModel: wm, ...extra });
const search = (ws, config = {}, ctx = {}) => voi.searchFutures(ws, freshContext(ctx), resolvePfConfig(config));
const evaluatedOf = (res) => res.futures.filter((f) => f.status === "evaluated");

function digest(res) {
  return {
    stopReason: res.stopReason,
    futures: res.futures.map((f) => [f.id, f.parentId, f.depth, f.origin, f.strategy.id, f.status, f.evaluationOrder, f.pruneReason, f.rollout ? f.rollout.cumulativeRisk : null, f.rlValue]),
    log: res.searchLog.map((e) => [e.step, e.op, e.candidateId, e.detail]),
  };
}

/** Deep read-only view of a snapshot that throws on any access to simulator actors or on mutation. */
function legalOnly(obj, seen = new WeakMap()) {
  if (obj === null || typeof obj !== "object" || ArrayBuffer.isView(obj) || obj instanceof Map || obj instanceof Set) return obj;
  if (seen.has(obj)) return seen.get(obj);
  const proxy = new Proxy(obj, {
    get(target, key, receiver) {
      if (key === "actors" || key === "actorIndex") throw new Error(`illegal snapshot access: ${String(key)}`);
      const value = Reflect.get(target, key, receiver);
      const desc = Object.getOwnPropertyDescriptor(target, key);
      if (desc && !desc.configurable && !desc.writable) return value;
      return legalOnly(value, seen);
    },
    set(target, key) {
      throw new Error(`snapshot mutation: ${String(key)}`);
    },
    defineProperty(target, key) {
      throw new Error(`snapshot mutation: ${String(key)}`);
    },
    deleteProperty(target, key) {
      throw new Error(`snapshot mutation: ${String(key)}`);
    },
  });
  seen.set(obj, proxy);
  return proxy;
}

function decideWithTrace(ws, { config = {}, context = {} } = {}) {
  let trace = null;
  const cand = createParallelFuturesCandidate(voi, { config, onTrace: (t) => (trace = t) });
  const decision = cand.decide(ws, freshContext(context));
  return { decision, trace };
}

test("voi engine exports its id and keeps the shared engine contract", () => {
  assert.equal(voi.ENGINE_ID, "voi");
  const res = search(multiThreat.critical);
  for (const key of ["futures", "stopReason", "searchLog", "evaluator", "complexity", "budget", "guidance"]) assert.ok(key in res, key);
  assert.ok(PF_STOP_REASONS.includes(res.stopReason), res.stopReason);
  assert.ok(res.guidance.prior && res.guidance.gru);
  assert.ok(res.futures.length <= 40, `futures list ${res.futures.length} <= 40`);
  assert.ok(res.searchLog.length <= 200);
  for (const e of res.searchLog) assert.ok(LOG_OPS.has(e.op), `log op ${e.op}`);
});

test("search is deterministic: identical futures, order, statuses, values, log and stop reason", () => {
  for (const ws of [multiThreat.critical, closingGap.critical, weaver.list[2] ?? weaver.critical]) {
    const a = search(ws);
    const b = search(ws);
    assert.deepEqual(digest(b), digest(a));
  }
  const d1 = decideWithTrace(closingGap.critical);
  const d2 = decideWithTrace(closingGap.critical);
  assert.equal(d2.trace.selectedId, d1.trace.selectedId);
  assert.deepEqual(d2.trace.candidates.map((c) => [c.id, c.status, c.verdict]), d1.trace.candidates.map((c) => [c.id, c.status, c.verdict]));
});

test("budget: never more than maxFutures, never past the modelled work budget, and >= minFutures", () => {
  for (const config of [{}, { availableComputeMs: 7 }]) {
    for (const ws of snapshots) {
      const res = search(ws, config);
      const used = evaluatedOf(res).length;
      assert.equal(used, res.evaluator.usedFutures);
      assert.ok(used <= res.budget.maxFutures, `${used} <= ${res.budget.maxFutures}`);
      // minFutures holds unless the modelled work budget (tight available compute) ran out first.
      if (res.stopReason !== "work-budget-exhausted") assert.ok(used >= res.budget.minFutures, `${used} >= min ${res.budget.minFutures}`);
      else assert.ok(res.evaluator.exhausted());
      // The no-intervention counterfactual the facade still evaluates must fit as well.
      assert.ok(res.evaluator.modeledLatencyMs + res.budget.modeledRolloutMs <= res.budget.workBudgetMs + 1e-9, "modelled latency within the work budget");
      if (res.stopReason === "budget-exhausted") assert.equal(used, res.budget.maxFutures);
    }
  }
});

test("fixed-count mode evaluates exactly N futures with no early stop, pruning or branching", () => {
  for (const n of [9, 24]) {
    for (const ws of [multiThreat.critical, closingGap.critical, peaceful.calm]) {
      const res = search(ws, { fixedFutures: n });
      assert.equal(res.budget.fixed, true);
      assert.equal(evaluatedOf(res).length, n, `fixed ${n}`);
      assert.equal(res.stopReason, "budget-exhausted");
      assert.ok(!res.futures.some((f) => f.origin === "branch"), "no contingency branching in fixed mode");
      assert.ok(!res.futures.some((f) => f.status.startsWith("pruned")), "no pruning in fixed mode");
    }
  }
});

test("every future is a complete multi-step program, never a single steering command", () => {
  for (const ws of snapshots.slice(0, 8)) {
    const res = search(ws);
    for (const f of res.futures) {
      const s = f.strategy;
      assert.ok(s.phase1 && s.phase2 && s.phase3, `${s.id} has three control phases`);
      if (s.family === "sequence") assert.ok(s.segments.length >= 2, `${s.id} has >= 2 segments`);
      const actions = actionSequenceOf(s, 2.4);
      assert.ok(actions.length >= 2, `${s.id} spans >= 2 action segments`);
      assert.ok(actions[actions.length - 1].endS - actions[0].startS >= 2 - 1e-9, `${s.id} covers >= 2 s`);
      if (f.status === "evaluated") assert.ok(f.rollout.horizonS >= 2 - 1e-9);
    }
  }
});

test("legal inputs only: no simulator actor access and no snapshot mutation", () => {
  for (const ws of [multiThreat.critical, closingGap.critical, weaver.critical]) {
    const before = structuredClone(ws);
    const guarded = legalOnly(ws);
    assert.throws(() => guarded.actors, /illegal snapshot access/, "the guard is active");
    const res = voi.searchFutures(guarded, freshContext(), resolvePfConfig());
    assert.ok(evaluatedOf(res).length >= res.budget.minFutures);
    const cand = createParallelFuturesCandidate(voi, {});
    const decision = cand.decide(guarded, freshContext());
    assert.ok(decision.command);
    assert.deepEqual(ws, before, "snapshot unchanged");
  }
});

test("the facade turns a voi search into a valid replayable trace and decision", () => {
  for (const ws of [multiThreat.critical, closingGap.critical, weaver.critical, peaceful.calm]) {
    const { decision, trace } = decideWithTrace(ws);
    const v = validatePlanningTrace(trace);
    assert.ok(v.ok, v.errors.join("\n"));
    assert.equal(trace.engine, "voi");
    assert.ok(PF_STOP_REASONS.includes(trace.budget.stopReason));
    assert.ok(trace.candidates.length <= 40);
    for (const c of trace.candidates) assert.ok(PF_CANDIDATE_ORIGINS.includes(c.origin), c.origin);
    const selected = trace.candidates.find((c) => c.id === trace.selectedId);
    assert.ok(selected.segments.length >= 2, "selected future is a multi-step program");
    assert.ok(trace.timing.deadlineMet, "modelled latency inside the decision deadline");
    assert.ok(decision.command && Number.isFinite(decision.command.steer));
  }
});

test("adaptive count: a simple situation stops after a few futures, complex ones explore far more", () => {
  const simple = search(peaceful.calm);
  assert.equal(simple.complexity.level, "simple");
  const nSimple = evaluatedOf(simple).length;
  assert.ok(nSimple >= simple.budget.minFutures && nSimple <= 4, `simple ${nSimple}`);
  assert.ok(["trivial-safe", "voi-converged"].includes(simple.stopReason), simple.stopReason);
  const hard = search(multiThreat.critical);
  assert.ok(["complex", "extreme"].includes(hard.complexity.level));
  const nHard = evaluatedOf(hard).length;
  assert.ok(nHard >= 2.5 * nSimple, `complex ${nHard} vs simple ${nSimple}`);
  // Without any acceptable plan the search explores to its budget.
  const counts = new Set();
  for (const ws of snapshots) {
    const res = search(ws);
    counts.add(evaluatedOf(res).length);
    const free = evaluatedOf(res).some((f) => f.rollout.hardViolations.length === 0);
    if (!free) assert.ok(["budget-exhausted", "work-budget-exhausted", "no-candidates"].includes(res.stopReason), `no acceptable plan -> ${res.stopReason}`);
  }
  assert.ok(counts.size >= 4, `distinct futures counts ${[...counts]}`);
});

test("uncertain promising futures branch into evaluated contingency continuations", () => {
  const cfg = resolvePfConfig();
  let checked = 0;
  for (const ws of snapshots) {
    const res = voi.searchFutures(ws, freshContext(), cfg);
    const children = evaluatedOf(res).filter((f) => f.origin === "branch");
    if (!children.length) {
      // Branching only where allowed and only on spread-uncertain futures.
      if (!res.budget.branchingAllowed) assert.ok(!res.futures.some((f) => f.origin === "branch"));
      continue;
    }
    assert.ok(res.budget.branchingAllowed);
    const byId = new Map(res.futures.map((f) => [f.id, f]));
    for (const child of children) {
      const trunk = byId.get(child.parentId);
      assert.ok(trunk && trunk.status === "evaluated", "continuation of an evaluated trunk");
      assert.ok(trunk.scenarioStats.spread >= cfg.branching.minSpread, `trunk spread ${trunk.scenarioStats.spread}`);
      assert.equal(child.depth, trunk.depth + 1);
      assert.ok(child.depth <= res.budget.maxDepth);
      assert.ok(cfg.branching.branchTimesS.includes(child.branchTimeS), `branch time ${child.branchTimeS}`);
      assert.equal(child.strategy.family, "sequence");
      assert.equal(child.strategy.segments[1].startS, child.branchTimeS);
      assert.ok(trunk.contingency && child.contingency, "group valued with annotateContingency");
      assert.ok(trunk.contingency.members.includes(child.id) && trunk.contingency.members.includes(trunk.id));
      assert.ok(trunk.contingency.expectedRisk <= trunk.rollout.cumulativeRisk + 1e-4, "choosing the continuation per scenario never adds risk");
    }
    assert.ok(res.searchLog.some((e) => e.op === "branch"));
    checked++;
  }
  assert.ok(checked >= 1, "at least one captured emergency frame branches on prediction uncertainty");
});

test("pruning is exact and only happens once a hard-violation-free incumbent exists", () => {
  const ws = multiThreat.critical;
  // Synthetic narrow road around the same snapshot so that wide manoeuvres must leave it within the prefix.
  const h = ws.ego.heading;
  const alongZ = Math.abs(Math.cos(h)) >= Math.abs(Math.sin(h));
  const narrow = alongZ
    ? { id: "unit-narrow", axis: "z", fixed: ws.ego.x, min: ws.ego.z - 200, max: ws.ego.z + 200, width: 2.6 }
    : { id: "unit-narrow", axis: "x", fixed: ws.ego.z, min: ws.ego.x - 200, max: ws.ego.x + 200, width: 2.6 };
  const narrowWs = { ...ws, road: { ...ws.road, known: false }, map: { ...(ws.map ?? {}), roads: [narrow] } };
  let prunedSeen = 0;
  for (const snap of [narrowWs, ...snapshots]) {
    const res = search(snap);
    const pruned = res.futures.filter((f) => f.status.startsWith("pruned"));
    if (!pruned.length) continue;
    const firstPrune = res.searchLog.find((e) => e.op === "prune");
    const evaluatedBefore = res.searchLog.filter((e) => e.op === "evaluate" && e.step < firstPrune.step).map((e) => e.candidateId);
    const byId = new Map(res.futures.map((f) => [f.id, f]));
    assert.ok(evaluatedBefore.some((id) => byId.get(id)?.rollout.hardViolations.length === 0), "a safe incumbent preceded pruning");
    for (const f of pruned) {
      assert.ok(typeof f.pruneReason === "string" && f.pruneReason.length > 0);
      const full = rolloutCandidateStrategy(snap, f.strategy, { predictor: "probabilistic", includeTrajectory: false, params: f.params });
      if (f.status === "pruned-prefix") {
        for (const reason of f.prefix.reasons.filter((r) => r !== "constant-velocity-early-overlap")) {
          assert.ok(full.hardViolations.includes(reason), `${f.strategy.id}: ${reason} reappears in the full evaluation`);
        }
      } else if (f.pruneReason.startsWith("gate-")) {
        assert.ok(full.hardViolations.includes("infeasible-strategy"), `${f.strategy.id}: exact gate ${f.pruneReason}`);
      }
      prunedSeen++;
    }
  }
  assert.ok(prunedSeen >= 1, "at least one future pruned");
});

test("RL guidance shapes the search; with learning disabled the uniform-prior baseline still works", () => {
  const ws = closingGap.critical;
  const learned = search(ws);
  assert.notEqual(learned.guidance.prior.source, "uniform");
  assert.ok(learned.futures.some((f) => f.origin === "rl-prior" || f.origin === "rl-trim"), "proposals from the RL prior");
  const valued = evaluatedOf(learned).filter((f) => Number.isFinite(f.rlValue));
  assert.ok(valued.length >= 1, "critic tail values for promising futures");
  const plain = search(ws, LEARNING_OFF);
  assert.equal(plain.guidance.prior.source, "uniform");
  assert.ok(!plain.futures.some((f) => f.origin === "rl-prior" || f.origin === "rl-trim" || f.origin === "learned-prior"));
  assert.ok(evaluatedOf(plain).every((f) => f.rlValue === null), "no critic values without RL");
  assert.ok(evaluatedOf(plain).length >= plain.budget.minFutures);
  const { trace } = decideWithTrace(ws, { config: LEARNING_OFF });
  assert.ok(validatePlanningTrace(trace).ok);
  assert.equal(trace.rl.priorSource, "uniform");
});

test("warm start: the committed plan is re-evaluated first for continuity", () => {
  const ws = closingGap.critical;
  const res = search(ws, {}, { previousStrategyIndex: 9 });
  const first = evaluatedOf(res).sort((a, b) => a.evaluationOrder - b.evaluationOrder)[0];
  assert.equal(first.origin, "warm-start");
  assert.equal(first.strategy.index, 9);
});

test("the learned deep-search head modulates how much the search explores", () => {
  const uniform = new Float64Array(STRATEGY_COUNT).fill(1 / STRATEGY_COUNT);
  const stub = (deepSearchProb) => ({ id: `stub-${deepSearchProb}`, infer: () => ({ probs: uniform, value: 0, deepSearchProb }) });
  let deeper = 0;
  let total = 0;
  for (const ws of snapshots) {
    const shallow = search(ws, {}, { futuresPrior: stub(0.02) });
    const deep = search(ws, {}, { futuresPrior: stub(0.98) });
    assert.equal(deep.guidance.learned.deepSearchProb, 0.98);
    assert.ok(deep.futures.some((f) => f.origin === "learned-prior"));
    const nShallow = evaluatedOf(shallow).length;
    const nDeep = evaluatedOf(deep).length;
    // Under a binding work budget both searches spend the same compute (critic values and rollouts share it).
    const bound = (res) => ["work-budget-exhausted", "budget-exhausted"].includes(res.stopReason);
    assert.ok(nDeep >= nShallow || (bound(deep) && bound(shallow)), `deep ${nDeep} >= shallow ${nShallow} (stop ${deep.stopReason} vs ${shallow.stopReason})`);
    if (nDeep > nShallow) deeper++;
    total++;
    const tau = (res) => Number(/tau=([0-9.]+)/.exec(res.searchLog.find((e) => e.op === "stop").detail)[1]);
    assert.ok(tau(deep) < tau(shallow), "a deep-search request lowers the stopping cost");
  }
  assert.ok(deeper >= 1, `deeper search in ${deeper}/${total} snapshots`);
  // The depth head is ignored when disabled.
  const off = search(snapshots[0], { learning: { useDepthHead: false } }, { futuresPrior: stub(0.98) });
  const on = search(snapshots[0], { learning: { useDepthHead: false } }, { futuresPrior: stub(0.02) });
  assert.equal(evaluatedOf(off).length, evaluatedOf(on).length);
});
