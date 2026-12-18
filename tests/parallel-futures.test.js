import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

import { STEP } from "../src/core/config.js";
import { METRO_DENSE_CITY } from "../src/core/unified-city.js";
import { integrateVehicle, seedVehicleMotion } from "../src/core/vehicle.js";
import { World } from "../src/core/world.js";
import {
  createPeacefulControlScenario,
  createStandaloneEmergencyScenario,
  evaluateEmergencyEpisodeOutcome,
  getEmergencyScenarioHumanCommand,
  stepStandaloneEmergencyScenario,
} from "../src/core/emergency-scenario-library.js";
import { OBSERVATION_PROVENANCE, RECOVERY_STRATEGY_CATALOG } from "../src/reinforcement/emergency-contracts.js";
import {
  cloneStrategyContext,
  computeEmergencyStrategyCommand,
  createSequenceStrategy,
  createStrategyContext,
  prefixFeasibilityCheck,
  rolloutCandidateStrategy,
} from "../src/reinforcement/emergency-decision-candidates.js";
import {
  createIntegratedEmergencyController,
  setDefaultEmergencyModels,
  wrapMirrorEquivariantPolicy,
} from "../src/reinforcement/emergency-integrated-controller.js";
import { createParallelFuturesCandidate } from "../src/reinforcement/parallel-futures.js";
import {
  getLiveParallelFuturesFeed,
  startLiveEmergencyScenario,
  stopLiveEmergencyScenario,
} from "../src/reinforcement/emergency-live-session.js";
import * as voiEngine from "../src/reinforcement/parallel-futures-search-voi.js";
import * as cemEngine from "../src/reinforcement/parallel-futures-search-cem.js";
import * as treeEngine from "../src/reinforcement/parallel-futures-search-tree.js";
import * as fixedEngine from "../src/reinforcement/parallel-futures-search-fixed.js";
import { EmergencyTemporalActorCritic } from "../src/reinforcement/emergency-temporal-ppo.js";
import { LearnedResidualWorldModel } from "../src/reinforcement/emergency-world-state.js";
import {
  PF_TRACE_SCHEMA,
  classifyCandidateVerdict,
  uncertaintyLabel,
  validatePlanningTrace,
} from "../src/reinforcement/parallel-futures-contracts.js";
import {
  annotateContingency,
  assessSituationComplexity,
  branchFutures,
  catalogFuture,
  combineProposalPrior,
  computeExplorationBudget,
  coverageIndices,
  createFuturesEvaluator,
  finalizeParallelFuturesDecision,
  resolvePfConfig,
  selectFuture,
  sequenceFuture,
  temporalPolicyGuidance,
  variantFuture,
} from "../src/reinforcement/parallel-futures-core.js";

const ppo = EmergencyTemporalActorCritic.fromJSON(JSON.parse(readFileSync(new URL("../public/threejs/emergency-intervention-ppo-v1.json", import.meta.url), "utf8")));
const wm = LearnedResidualWorldModel.fromJSON(JSON.parse(readFileSync(new URL("../public/threejs/emergency-world-model-v1.json", import.meta.url), "utf8")));
setDefaultEmergencyModels({ temporalPolicy: ppo, residualWorldModel: wm });

const idx = (id) => RECOVERY_STRATEGY_CATALOG.findIndex((s) => s.id === id);
const BRAKE = idx("EMERGENCY_BRAKING");
const LEFT = idx("VERIFIED_ESCAPE_LEFT_MOMENTUM");
const DECEL = idx("CONTROLLED_DECELERATION");

/** Real estimated snapshots captured from the standalone scenario pipeline (legal sensors only). */
function captureFrames(family, seed, { maxTicks = 700 } = {}) {
  const world = family === "peaceful" ? createPeacefulControlScenario(seed) : createStandaloneEmergencyScenario(family, seed);
  const ctrl = createIntegratedEmergencyController({ systemId: "selected-multistep-decision-model", recordTrace: false });
  const frames = { calm: null, critical: null };
  let ticks = 0;
  while (!evaluateEmergencyEpisodeOutcome(world).done && ticks < maxTicks) {
    const out = ctrl.step(world, getEmergencyScenarioHumanCommand(world));
    const ws = out.estimatedWorldState;
    if (ws && !frames.calm && ticks > 12 && out.fsmState === "MANUAL_DRIVING") frames.calm = ws;
    if (ws && !frames.critical && ["CRITICAL_HAZARD", "AUTONOMOUS_INTERVENTION"].includes(out.fsmState)) frames.critical = ws;
    stepStandaloneEmergencyScenario(world, out.appliedCommand);
    ticks++;
  }
  return frames;
}

const multiThreat = captureFrames("al-warraq-multi-threat", 71001);
const closingGap = captureFrames("rapidly-closing-gap", 71002);
const peaceful = captureFrames("peaceful", 58001, { maxTicks: 120 });

test("sequence strategies validate their segments and expose a directional index", () => {
  assert.throws(() => createSequenceStrategy([{ strategy: BRAKE, startS: 0 }]), /at least two segments/);
  assert.throws(() => createSequenceStrategy([{ strategy: BRAKE, startS: 0 }, { strategy: LEFT, startS: 0 }]), /increase/);
  const seq = createSequenceStrategy([{ strategy: BRAKE, startS: 0 }, { strategy: LEFT, startS: 0.65 }]);
  assert.equal(seq.family, "sequence");
  assert.equal(seq.index, LEFT, "direction-defining segment is the lateral escape");
  assert.equal(seq.primaryIndex, BRAKE);
  assert.ok(seq.lateralOffsetM > 3);
  assert.throws(() => createSequenceStrategy([{ strategy: seq, startS: 0 }, { strategy: LEFT, startS: 1 }]), /Invalid sequence segment/);
});

test("a brake-then-capture program brakes straight first and then captures the left lane on the real plant", () => {
  const ws = multiThreat.critical;
  assert.ok(ws, "critical frame captured");
  const seq = createSequenceStrategy([{ strategy: BRAKE, startS: 0 }, { strategy: LEFT, startS: 0.65 }]);
  const r = rolloutCandidateStrategy(ws, seq, { predictor: "learned", residualModel: wm });
  const roll = r._roll;
  const ctx = roll.ctx;
  const shiftAt = (k) => (roll.ego.x[k] - ctx.startX) * ctx.refCos - (roll.ego.z[k] - ctx.startZ) * ctx.refSin;
  const k065 = Math.round(0.6 / roll.dt);
  assert.ok(roll.ego.speed[k065] < ws.ego.speed - 1.5, "first segment decelerates");
  assert.ok(Math.abs(shiftAt(k065)) < 0.6, `first segment holds the lane (shift ${shiftAt(k065).toFixed(2)})`);
  assert.ok(shiftAt(roll.H) > 1.2, `second segment moves left (shift ${shiftAt(roll.H).toFixed(2)})`);
  assert.equal(r.strategyDef, seq);
  assert.ok(r._scenarioRisk.length >= 1 && r._scenarioWeights.length === r._scenarioRisk.length);
  const wSum = Array.from(r._scenarioWeights).reduce((s, v) => s + v, 0);
  assert.ok(Math.abs(wSum - 1) < 1e-6, "scenario weights normalised");
});

test("the same sequence program executed tick by tick at 60 Hz follows its 20 Hz prediction", () => {
  const ws = multiThreat.critical;
  const seq = createSequenceStrategy([{ strategy: DECEL, startS: 0 }, { strategy: LEFT, startS: 0.5 }]);
  const pred = rolloutCandidateStrategy(ws, seq, { predictor: "probabilistic" })._roll;
  const ctx = createStrategyContext(ws, seq);
  const e = ws.ego;
  const body = { x: e.x, z: e.z, heading: e.heading, speed: e.speed, steer: e.steerRad, maxSpeed: e.maxSpeedMps, spec: e.spec, type: "vehicle", width: e.width, length: e.length };
  seedVehicleMotion(body);
  const steps = Math.round(2.0 / STEP);
  for (let i = 0; i < steps; i++) {
    const probe = { ...body };
    const cmd = computeEmergencyStrategyCommand(seq, ctx, probe, STEP, i * STEP);
    integrateVehicle(body, { ...cmd }, STEP, body);
  }
  const kPred = Math.round(2.0 / pred.dt);
  const err = Math.hypot(body.x - pred.ego.x[kPred], body.z - pred.ego.z[kPred]);
  assert.ok(err < 0.9, `execution vs prediction endpoint error ${err.toFixed(3)} m`);
});

test("cloned sequence contexts never mutate the live plan context", () => {
  const ws = multiThreat.critical;
  const seq = createSequenceStrategy([{ strategy: BRAKE, startS: 0 }, { strategy: LEFT, startS: 0.65 }]);
  const live = createStrategyContext(ws, seq);
  const before = JSON.stringify(live.seq.subs.map((s) => [s.v0, s.normSteer, s.holdM ?? null, s.targets]));
  const clone = cloneStrategyContext(live, ws, 0.3);
  rolloutCandidateStrategy(ws, seq, { ctx: clone, predictor: "probabilistic", includeTrajectory: false });
  const after = JSON.stringify(live.seq.subs.map((s) => [s.v0, s.normSteer, s.holdM ?? null, s.targets]));
  assert.equal(after, before);
  assert.equal(live.seq.active, -1);
});

test("prefix feasibility check is exact: a guaranteed prefix violation always reappears in the full evaluation", () => {
  const ws = multiThreat.critical;
  const hold = prefixFeasibilityCheck(ws, BRAKE);
  assert.equal(hold.guaranteedHardViolation, false, "braking in lane on the real road is not pruned");
  // Synthetic narrow road around the same snapshot so that wide manoeuvres must leave it.
  const h = ws.ego.heading;
  const alongZ = Math.abs(Math.cos(h)) >= Math.abs(Math.sin(h));
  const narrow = alongZ
    ? { id: "unit-narrow", axis: "z", fixed: ws.ego.x, min: ws.ego.z - 200, max: ws.ego.z + 200, width: 2.6 }
    : { id: "unit-narrow", axis: "x", fixed: ws.ego.z, min: ws.ego.x - 200, max: ws.ego.x + 200, width: 2.6 };
  const narrowWs = { ...ws, road: { ...ws.road, known: false }, map: { ...(ws.map ?? {}), roads: [narrow] } };
  let triggered = 0;
  for (let i = 0; i < RECOVERY_STRATEGY_CATALOG.length; i++) {
    const p = prefixFeasibilityCheck(narrowWs, i, { horizonS: 0.6 });
    if (!p.guaranteedHardViolation) continue;
    triggered++;
    const full = rolloutCandidateStrategy(narrowWs, i, { predictor: "probabilistic", includeTrajectory: false });
    for (const reason of p.reasons.filter((r) => r !== "constant-velocity-early-overlap")) {
      assert.ok(full.hardViolations.includes(reason), `${RECOVERY_STRATEGY_CATALOG[i].id}: ${reason} must reappear (${full.hardViolations})`);
    }
  }
  assert.ok(triggered >= 1, "at least one manoeuvre provably leaves the narrow road within the prefix");
});

test("complexity separates calm cruising from a multi-threat emergency and the budget adapts", () => {
  const calm = assessSituationComplexity(peaceful.calm);
  const hard = assessSituationComplexity(multiThreat.critical);
  assert.equal(calm.level, "simple");
  assert.ok(["complex", "extreme"].includes(hard.level), `critical level ${hard.level}`);
  assert.ok(hard.score > calm.score + 0.3, `critical ${hard.score} > calm ${calm.score}`);
  const cfg = resolvePfConfig();
  const bCalm = computeExplorationBudget(calm, peaceful.calm, cfg);
  const bHard = computeExplorationBudget(hard, multiThreat.critical, cfg);
  assert.ok(bHard.maxFutures >= bCalm.maxFutures);
  assert.ok(bHard.maxFutures <= bHard.affordableFutures);
  const fixed = computeExplorationBudget(hard, multiThreat.critical, resolvePfConfig({ fixedFutures: 7 }));
  assert.deepEqual([fixed.minFutures, fixed.initialFutures, fixed.maxFutures, fixed.fixed], [7, 7, 7, true]);
});

test("evaluator enforces the futures budget, accounts modelled latency deterministically and refuses oracle snapshots", () => {
  const ws = closingGap.critical;
  const cfg = resolvePfConfig();
  const cx = assessSituationComplexity(ws);
  const budget = { ...computeExplorationBudget(cx, ws, cfg), maxFutures: 2 };
  const ev = createFuturesEvaluator(ws, { residualModel: wm }, cfg, budget);
  ev.evaluate(catalogFuture(BRAKE));
  ev.evaluate(catalogFuture(LEFT));
  assert.throws(() => ev.evaluate(catalogFuture(DECEL)), /budget exceeded/);
  assert.ok(ev.exhausted());
  const ev2 = createFuturesEvaluator(ws, { residualModel: wm }, cfg, null);
  ev2.evaluate(catalogFuture(BRAKE));
  ev2.evaluate(catalogFuture(LEFT));
  assert.equal(ev2.modeledLatencyMs, ev.modeledLatencyMs, "modelled latency depends only on the snapshot and work done");
  const oracleWs = { ...ws, provenance: OBSERVATION_PROVENANCE.GROUND_TRUTH_ORACLE };
  const ev3 = createFuturesEvaluator(oracleWs, { residualModel: wm }, cfg, null);
  assert.throws(() => ev3.evaluate(catalogFuture(BRAKE)), /Oracle world state/);
});

test("contingency value of a trunk with continuations never exceeds its best member's expected risk", () => {
  const ws = closingGap.critical;
  const cfg = resolvePfConfig();
  const ev = createFuturesEvaluator(ws, { residualModel: wm }, cfg, null);
  const trunk = catalogFuture(idx("STAGED_DELAYED_BYPASS_LEFT"), { origin: "coverage" });
  ev.evaluate(trunk);
  const kids = branchFutures(trunk, 0.65, [LEFT, BRAKE, DECEL]);
  assert.equal(kids.length, 3);
  for (const k of kids) {
    assert.equal(k.parentId, trunk.id);
    assert.equal(k.depth, 1);
    ev.evaluate(k);
  }
  const info = annotateContingency([trunk, ...kids]);
  assert.ok(info);
  const best = Math.min(...[trunk, ...kids].map((f) => f.rollout.cumulativeRisk));
  assert.ok(info.expectedRisk <= best + 1e-9, `contingency ${info.expectedRisk} <= best member ${best}`);
});

test("a finished search produces a valid replayable trace and a replanner-compatible decision", () => {
  const ws = multiThreat.critical;
  const cfg = resolvePfConfig();
  const cx = assessSituationComplexity(ws);
  const budget = computeExplorationBudget(cx, ws, cfg);
  const gru = temporalPolicyGuidance(ws, { temporalPolicy: ppo });
  const prior = combineProposalPrior(gru, null, cfg);
  const ev = createFuturesEvaluator(ws, { residualModel: wm }, cfg, budget);
  const futures = [];
  for (const i of coverageIndices(ws, prior.probs)) {
    if (ev.exhausted()) break;
    const f = catalogFuture(i, { origin: "coverage", prior: prior.probs[i] });
    futures.push(f);
    ev.evaluate(f);
  }
  const extra = variantFuture(LEFT, { lateralDeltaM: -0.7 }, { parentId: futures[0].id, depth: 1 });
  futures.push(extra);
  if (!ev.exhausted()) ev.evaluate(extra);
  else ev.assignId(extra);
  const seq = sequenceFuture([{ index: BRAKE, startS: 0 }, { index: LEFT, startS: 0.65 }], { origin: "sample" });
  futures.push(seq);
  ev.assignId(seq);
  const sel = selectFuture(ev, futures, { prior, gru });
  const { decision, trace } = finalizeParallelFuturesDecision({
    worldState: ws, evaluator: ev, futures, selection: sel, complexity: cx, budget, guidance: { prior, gru, learned: null },
    engine: "unit-test", stopReason: "budget-exhausted", planningWallMs: 1,
  });
  const v = validatePlanningTrace(trace);
  assert.ok(v.ok, v.errors.join("\n"));
  assert.equal(trace.schema, PF_TRACE_SCHEMA);
  assert.equal(trace.candidates.filter((c) => c.verdict === "selected").length, 1);
  assert.ok(trace.candidates.some((c) => c.status === "unexplored"));
  const selected = trace.candidates.find((c) => c.id === trace.selectedId);
  assert.ok(selected.segments.length >= 2, "selected future is a multi-step action sequence");
  assert.equal(decision.rollout.strategyDef.id, sel.selectedFuture.strategy.id);
  assert.ok(decision.command && Number.isFinite(decision.command.steer));
  assert.equal(decision.parallelFutures, trace);
  for (const c of trace.candidates) assert.equal(c.verdict, classifyCandidateVerdict(c, trace.selectedId));
});

test("trace validation rejects fabricated or inconsistent presentations", () => {
  const ws = closingGap.critical;
  const cfg = resolvePfConfig();
  const cx = assessSituationComplexity(ws);
  const budget = computeExplorationBudget(cx, ws, cfg);
  const ev = createFuturesEvaluator(ws, { residualModel: wm }, cfg, budget);
  const futures = [catalogFuture(BRAKE), catalogFuture(LEFT)];
  for (const f of futures) ev.evaluate(f);
  const sel = selectFuture(ev, futures, {});
  const { trace } = finalizeParallelFuturesDecision({ worldState: ws, evaluator: ev, futures, selection: sel, complexity: cx, budget, guidance: {}, engine: "unit-test", stopReason: "budget-exhausted" });
  assert.ok(validatePlanningTrace(trace).ok);
  const moved = structuredClone(trace);
  moved.candidates[0].predictedEgo[0].x += 3;
  assert.ok(!validatePlanningTrace(moved).ok, "a future that does not start from the shared snapshot is refused");
  const twoWinners = structuredClone(trace);
  for (const c of twoWinners.candidates) c.verdict = "selected";
  assert.ok(!validatePlanningTrace(twoWinners).ok, "two selected futures are refused");
  const overBudget = structuredClone(trace);
  overBudget.budget.maxFutures = 1;
  assert.ok(!validatePlanningTrace(overBudget).ok, "budget overrun is refused");
  assert.equal(uncertaintyLabel(0.6, 0), "highly-uncertain");
  assert.equal(uncertaintyLabel(0.1, 0.02), "certain");
});

test("a confident learned prior breaks near-ties in selection but never overrides a clearly safer plan", () => {
  const evaluateAll = (ws, config) => {
    const ev = createFuturesEvaluator(ws, { residualModel: wm }, config, null);
    const futures = RECOVERY_STRATEGY_CATALOG.map((_, i) => catalogFuture(i));
    for (const f of futures) ev.evaluate(f);
    return { ev, futures };
  };
  const sharp = (index) => {
    const probs = new Float64Array(RECOVERY_STRATEGY_CATALOG.length).fill(1e-4);
    probs[index] = 1 - 1e-4 * (probs.length - 1);
    return { prior: { probs, source: "futures-prior" } };
  };
  const cfg = resolvePfConfig();
  const maxPenalty = cfg.priorWeight * cfg.priorLogCap;
  const uncappedPenalty = cfg.priorWeight * Math.log((1 - 14e-4) / 1e-3);
  const tierOf = (r) => (r.accepted ? 1 : r.hardViolations.length === 0 ? 2 : 3);
  let probed = 0;
  for (const ws of [multiThreat.critical, closingGap.critical, multiThreat.calm, closingGap.calm, peaceful.calm].filter(Boolean)) {
    const { ev, futures } = evaluateAll(ws, cfg);
    const safest = selectFuture(ev, futures, {}).selectedFuture;
    const gap = (f) => f.score - safest.score;
    const rival = futures
      .filter((f) => f !== safest && tierOf(f.rollout) === tierOf(safest.rollout) && gap(f) > maxPenalty + 1e-6 && gap(f) < uncappedPenalty - 1e-6)
      .sort((a, b) => a.score - b.score)[0];
    if (!rival) continue;
    probed++;
    const favoured = selectFuture(ev, futures, sharp(rival.strategy.index)).selectedFuture;
    assert.equal(favoured.strategy.id, safest.strategy.id, "a sharp prior on a clearly worse plan cannot win");
    assert.ok(safest.scoreParts.prior > 0 && safest.scoreParts.prior <= maxPenalty + 1e-12, "bounded prior penalty");
    // Negative control: the uncapped penalty lets the same prior override the safer plan.
    const uncapped = evaluateAll(ws, resolvePfConfig({ priorLogCap: null }));
    const overridden = selectFuture(uncapped.ev, uncapped.futures, sharp(rival.strategy.index)).selectedFuture;
    assert.equal(overridden.strategy.id, rival.strategy.id, "without the cap a confident prior overrides a clearly safer plan");
    // Exploration-only guidance (used to isolate search efficiency in the RL ablation): risk-only selection.
    const riskOnly = evaluateAll(ws, resolvePfConfig({ learning: { selectionTerms: false } }));
    const neutral = selectFuture(riskOnly.ev, riskOnly.futures, sharp(rival.strategy.index));
    assert.equal(neutral.selectedFuture.strategy.id, safest.strategy.id);
    assert.ok(riskOnly.futures.every((f) => f.scoreParts.prior === 0 && f.scoreParts.value === 0));
    assert.equal(neutral.selectionContext.selectionTerms, false);
  }
  assert.ok(probed >= 1, "at least one captured frame has a clearly worse same-tier rival");
});

test("hypothetical tail values never advance the mirror-equivariant GRU's recurrent memory", () => {
  const dim = closingGap.critical.observationVector.length;
  const windowLen = 4;
  const stack = (phase) => Float32Array.from({ length: windowLen * dim }, (_, i) => 0.6 * Math.sin(i * 0.37 + phase));
  const [a, tail, c] = [stack(0.1), stack(1.7), stack(2.9)];
  const reference = wrapMirrorEquivariantPolicy(ppo);
  const r0 = reference.forward(a, null);
  const expected = reference.forward(c, r0.hiddenState);
  const stateless = wrapMirrorEquivariantPolicy(ppo);
  const s0 = stateless.forward(a, null);
  const tailOut = stateless.evaluateStateless(tail, s0.hiddenState);
  assert.ok(Number.isFinite(tailOut.value));
  const after = stateless.forward(c, s0.hiddenState);
  assert.deepEqual(Array.from(after.strategyProbabilities), Array.from(expected.strategyProbabilities));
  assert.equal(after.value, expected.value);
  // Negative control: the stateful forward (old tail path) changes the next real step.
  const stateful = wrapMirrorEquivariantPolicy(ppo);
  const t0 = stateful.forward(a, null);
  stateful.forward(tail, t0.hiddenState);
  const corrupted = stateful.forward(c, t0.hiddenState);
  assert.notDeepEqual(Array.from(corrupted.strategyProbabilities), Array.from(expected.strategyProbabilities));
});

test("every search engine runs closed-loop in the integrated controller with valid traces", () => {
  for (const engine of [voiEngine, cemEngine, treeEngine, fixedEngine]) {
    const traces = [];
    const candidate = createParallelFuturesCandidate(engine, { onTrace: (t) => traces.push(t) });
    const world = createStandaloneEmergencyScenario("rapidly-closing-gap", 71002);
    const ctrl = createIntegratedEmergencyController({ systemId: "parallel-futures-v1", candidateOverride: candidate, recordTrace: false });
    let ticks = 0;
    while (!evaluateEmergencyEpisodeOutcome(world).done && ticks < 240) {
      const out = ctrl.step(world, getEmergencyScenarioHumanCommand(world));
      stepStandaloneEmergencyScenario(world, out.appliedCommand);
      ticks++;
    }
    assert.ok(traces.length > 0, `${engine.ENGINE_ID} planned at least once`);
    for (const t of traces) assert.deepEqual(validatePlanningTrace(t).errors, [], `${engine.ENGINE_ID} trace ${t.traceId}`);
    assert.ok(traces.every((t) => t.timing.modeledLatencyMs <= t.budget.workBudgetMs + 1e-6), `${engine.ENGINE_ID} stays in its work budget`);
    if (engine === voiEngine) assert.ok(traces.some((t) => t.budget.used.valueCalls > 0), "voi uses critic tail values");
  }
});

test("every live scenario launch opens a fresh emergency id, so its first major decision is presented as a long cinematic", () => {
  const world = new World({ seed: "pf-emergency-ids", cityVersion: 5, densityProfile: METRO_DENSE_CITY, cityIntegrity: "city-integrity-v1" }, "metro");
  const firstEvents = [];
  for (const seed of ["pf-ids-1", "pf-ids-2"]) {
    startLiveEmergencyScenario(world, { scenarioId: "al-warraq-prevent-chain-reaction", seed, systemId: "parallel-futures-v1" });
    let feed = null;
    for (let t = 0; t < 300 && !(feed?.majorEvents?.length > 0); t++) {
      world.step();
      feed = getLiveParallelFuturesFeed(world);
    }
    assert.ok(feed?.majorEvents?.length > 0, `launch ${seed} committed a major Parallel Futures decision`);
    firstEvents.push(feed.majorEvents[0]);
    stopLiveEmergencyScenario(world);
  }
  assert.deepEqual(firstEvents.map((e) => e.kind), ["long", "long"]);
  assert.notEqual(firstEvents[0].emergencyId, firstEvents[1].emergencyId, "a relaunch must not reuse the previous emergency id");
});
