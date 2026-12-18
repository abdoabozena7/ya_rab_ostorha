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
import { rolloutCandidateStrategy } from "../src/reinforcement/emergency-decision-candidates.js";
import {
  createIntegratedEmergencyController,
  setDefaultEmergencyModels,
} from "../src/reinforcement/emergency-integrated-controller.js";
import { EmergencyTemporalActorCritic } from "../src/reinforcement/emergency-temporal-ppo.js";
import { LearnedResidualWorldModel } from "../src/reinforcement/emergency-world-state.js";
import { createParallelFuturesCandidate } from "../src/reinforcement/parallel-futures.js";
import { PF_STOP_REASONS, validatePlanningTrace } from "../src/reinforcement/parallel-futures-contracts.js";
import { resolvePfConfig } from "../src/reinforcement/parallel-futures-core.js";
import * as cem from "../src/reinforcement/parallel-futures-search-cem.js";

const load = (name) => JSON.parse(readFileSync(new URL(`../public/threejs/${name}.json`, import.meta.url), "utf8"));
const ppo = EmergencyTemporalActorCritic.fromJSON(load("emergency-intervention-ppo-v1"));
const residualModel = LearnedResidualWorldModel.fromJSON(load("emergency-world-model-v1"));
setDefaultEmergencyModels({ temporalPolicy: ppo, residualWorldModel: residualModel });

function frame(family, seed, take) {
  const world = family === "peaceful" ? createPeacefulControlScenario(seed) : createStandaloneEmergencyScenario(family, seed);
  const ctrl = createIntegratedEmergencyController({ systemId: "selected-multistep-decision-model", recordTrace: false });
  for (let tick = 0; tick < 700 && !evaluateEmergencyEpisodeOutcome(world).done; tick++) {
    const out = ctrl.step(world, getEmergencyScenarioHumanCommand(world));
    if (out.estimatedWorldState && take(out, tick)) return out.estimatedWorldState;
    stepStandaloneEmergencyScenario(world, out.appliedCommand);
  }
  assert.fail(`No estimated frame captured for ${family}/${seed}`);
}

const calm = frame("peaceful", 58001, (out, tick) => tick >= 15 && out.fsmState === "MANUAL_DRIVING");
const crisis = frame("al-warraq-multi-threat", 71001, (out) => out.fsmState === "CRITICAL_HAZARD");

const context = { residualModel, temporalPolicy: ppo };
const noLearning = { useRlPrior: false, useLearnedPrior: false, useValue: false, useDepthHead: false };

function assertBudget(result) {
  const { evaluator, budget, futures, searchLog, stopReason } = result;
  assert.ok(evaluator.usedFutures >= budget.minFutures && evaluator.usedFutures <= budget.maxFutures);
  assert.ok(evaluator.modeledLatencyMs + budget.modeledRolloutMs <= budget.workBudgetMs + 1e-9, "reserve the no-intervention rollout");
  assert.equal(evaluator.usedFutures, futures.filter((f) => f.status === "evaluated").length);
  assert.ok(futures.length <= 40 && searchLog.length <= 200);
  assert.equal(new Set(futures.map((f) => f.id)).size, futures.length);
  assert.ok(futures.every((f) => f.id));
  assert.ok(PF_STOP_REASONS.includes(stopReason));
}

test("CEM samples repeatable bounded programs and honors the fixed-count ablation", () => {
  const evaluations = 28;
  const config = resolvePfConfig({ fixedFutures: evaluations });
  const a = cem.searchFutures(crisis, context, config);
  const b = cem.searchFutures(crisis, context, config);
  assertBudget(a);
  assert.equal(a.evaluator.usedFutures, evaluations);
  assert.ok(a.futures.every((f) => f.origin !== "branch" && f.status === "evaluated"));
  const fingerprint = (r) => r.futures.map((f) => [f.id, f.origin, f.strategy, f.params, f.rollout.cumulativeRisk, f.rollout.hardViolations]);
  assert.deepEqual(fingerprint(a), fingerprint(b));
  assert.deepEqual(a.searchLog, b.searchLog);
  assert.ok(a.searchLog.filter((step) => step.op === "refine").length >= 2, "subsequent populations are fitted to earlier elites");
  const sequences = a.futures.filter((f) => f.strategy.family === "sequence");
  assert.ok(sequences.length >= 2);
  assert.ok(new Set(sequences.map((f) => f.strategy.segments[1].startS)).size >= 2);
  const curb = 1.18 + 0.9 * Math.max(0, 1 - crisis.surface.gripFactor);
  for (const f of sequences) {
    const [head, tail] = f.strategy.segments;
    assert.equal(head.startS, 0);
    assert.ok(tail.startS >= 0.3 && tail.startS <= 1.1);
    assert.ok(tail.strategy.lateralOffsetM <= Math.max(0, crisis.road.leftMarginM - curb));
    assert.ok(tail.strategy.lateralOffsetM >= -Math.max(0, crisis.road.rightMarginM - curb));
    assert.ok(f.rollout.horizonS >= 2);
  }
});

test("CEM works on legal-only snapshots without learning, adapts, and emits a valid facade trace", () => {
  const before = structuredClone(crisis);
  const forbidden = new Set(["actors", "actorIndex"]);
  const guarded = new Proxy(crisis, {
    get(target, key, receiver) {
      assert.ok(!forbidden.has(key), `illegal snapshot field ${key}`);
      return Reflect.get(target, key, receiver);
    },
    has(target, key) {
      assert.ok(!forbidden.has(key), `illegal snapshot field ${key}`);
      return Reflect.has(target, key);
    },
  });
  assert.throws(() => guarded.actors, /illegal snapshot field actors/);
  const config = { learning: noLearning };
  const simple = cem.searchFutures(calm, context, resolvePfConfig(config));
  const complex = cem.searchFutures(guarded, context, resolvePfConfig(config));
  assertBudget(simple);
  assertBudget(complex);
  assert.equal(simple.stopReason, "trivial-safe");
  assert.ok(simple.evaluator.usedFutures < complex.evaluator.usedFutures / 2);
  assert.equal(complex.guidance.prior.source, "uniform");
  assert.equal(complex.evaluator.state.valueCalls, 0);

  const decision = createParallelFuturesCandidate(cem, { config }).decide(guarded, context);
  const trace = decision.parallelFutures;
  const validation = validatePlanningTrace(trace);
  assert.ok(validation.ok, validation.errors.join("\n"));
  assert.equal(trace.engine, "cem");
  assert.equal(trace.legalSensorOnly, true);
  assert.ok(trace.timing.deadlineMet);
  assert.ok(trace.candidates.every((f) => f.segments.length >= 2));
  assert.ok(trace.candidates.some((f) => f.family === "sequence" && f.status === "evaluated"));
  assert.ok(Number.isFinite(decision.command.steer));
  assert.deepEqual(crisis, before, "the optimizer must not alter the estimated state");

  const disconnected = structuredClone(trace);
  disconnected.candidates.find((f) => f.id === trace.selectedId).predictedEgo[0].x += 2;
  assert.ok(!validatePlanningTrace(disconnected).ok, "a trace whose winning rollout has a different origin is rejected");
});

test("CEM reserves the work budget without skipping its minimum and uses learned depth and tail value", () => {
  const wide = cem.searchFutures(crisis, context, resolvePfConfig());
  const availableComputeMs = 2.2 + (wide.budget.minFutures + 1) * wide.budget.modeledRolloutMs + 0.001;
  const narrow = cem.searchFutures(crisis, context, resolvePfConfig({ availableComputeMs }));
  assertBudget(narrow);
  assert.equal(narrow.evaluator.usedFutures, narrow.budget.minFutures);

  const probs = Array(RECOVERY_STRATEGY_CATALOG.length).fill(1 / RECOVERY_STRATEGY_CATALOG.length);
  const run = (deepSearchProb) => {
    let current = 0;
    let tails = 0;
    const temporalPolicy = (_window, { tail, observation }) => {
      if (tail) tails++;
      else current++;
      return { probs, value: observation[0] };
    };
    const futuresPrior = { infer: () => ({ probs, deepSearchProb }) };
    const result = cem.searchFutures(calm, { temporalPolicy, residualModel, futuresPrior }, resolvePfConfig());
    assert.equal(current, 1, "only the current-state policy call can advance the recurrent memory");
    assert.ok(tails > 0);
    assert.equal(result.evaluator.state.valueCalls, tails);
    assert.ok(result.futures.some((f) => Number.isFinite(f.rlValue)));
    assert.equal(result.guidance.prior.source, "futures-prior");
    return result;
  };
  assert.ok(run(0.95).evaluator.usedFutures > run(0.05).evaluator.usedFutures, "the depth head can fund another population on the same state");
});

test("CEM branches on observed scenario spread and each contingency preserves the trunk prefix", () => {
  const ws = frame("uncertain-erratic-weaver", 71001, (_out, tick) => tick === 282);
  const config = resolvePfConfig();
  const r = cem.searchFutures(ws, { residualModel }, config);
  const children = r.futures.filter((f) => f.origin === "branch" && f.status === "evaluated");
  assert.ok(children.length > 0);
  for (const f of children) {
    const trunk = r.futures.find((p) => p.id === f.parentId);
    assert.ok(trunk.scenarioStats.spread >= config.branching.minSpread);
    assert.ok(config.branching.branchTimesS.includes(f.branchTimeS));
    assert.equal(f.contingency, trunk.contingency);
    assert.ok(f.contingency.expectedRisk <= Math.min(f.rollout.cumulativeRisk, trunk.rollout.cumulativeRisk) + 1e-8);
    const k = Math.round(f.branchTimeS / f.rollout._roll.dt);
    for (const coord of ["x", "z"]) {
      assert.deepEqual(f.rollout._roll.ego[coord].slice(0, k + 1), trunk.rollout._roll.ego[coord].slice(0, k + 1));
    }
  }
});

test("CEM prunes an exact road violation without a full rollout after finding a hard-free plan", () => {
  const { x, z } = calm.ego;
  const ws = {
    ...calm,
    road: { ...calm.road, known: false },
    map: { ...calm.map, roads: [{ id: "narrow-prefix-check", axis: "z", fixed: x, min: z - 200, max: z + 200, width: 2.4 }] },
  };
  const probs = RECOVERY_STRATEGY_CATALOG.map((s) => s.id === "EVASIVE_SWERVE_LEFT_STABILIZE" ? 0.986 : 0.001);
  const futuresPrior = { infer: () => ({ probs }) };
  const r = cem.searchFutures(ws, { residualModel, futuresPrior }, resolvePfConfig());
  assertBudget(r);
  const pruned = r.futures.find((f) => f.status === "pruned-prefix");
  assert.ok(pruned);
  assert.equal(pruned.rollout, null);
  assert.equal(pruned.prefix.guaranteedHardViolation, true);
  assert.ok(r.futures[0].rollout.hardViolations.length === 0);
  const counterfactual = rolloutCandidateStrategy(ws, pruned.strategy, { predictor: "learned", residualModel, params: pruned.params });
  assert.ok(counterfactual.hardViolations.includes("leaves-drivable-road"));
  assert.ok(r.searchLog.some((s) => s.op === "prune" && s.candidateId === pruned.id));
});
