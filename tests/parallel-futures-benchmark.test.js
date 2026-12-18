import assert from "node:assert/strict";
import { before, test } from "node:test";
import {
  createStandaloneEmergencyScenario, getEmergencyScenarioEvaluationMeta, getEmergencyScenarioHumanCommand,
  stepStandaloneEmergencyScenario,
} from "../src/core/emergency-scenario-library.js";
import {
  certifyParallelFuturesBetrayal, createParallelFuturesBetrayalScenario, PF_BETRAYAL_FAMILIES,
} from "../src/core/parallel-futures-scenarios.js";
import { createIntegratedEmergencyController } from "../src/reinforcement/emergency-integrated-controller.js";
import {
  auditFirstExecution, rerankPlanningTrace, watchActorReads, withExecutionCapture,
} from "../tools/lib/pf-benchmark-auditors.mjs";
import {
  auditBetrayalContinuation, auditExecutionCorrespondence, auditFairness, auditLeakage, auditMultiStep,
  auditReferenceAgreement, auditReplanResponsiveness, auditRlConfigurations, auditRlContribution,
  auditSelectionConsistency, auditUnavoidableFallback,
} from "../tools/lib/pf-benchmark-audits.mjs";

let traces, commitEvidence;

before(() => {
  const world = createStandaloneEmergencyScenario("al-warraq-prevent-chain-reaction", 72001);
  const ctrl = createIntegratedEmergencyController({ systemId: "parallel-futures-v1", recordTrace: false });
  const feed = ctrl.getParallelFuturesFeed();
  traces = [];
  withExecutionCapture((capture) => {
    for (let tick = 0; tick < 138; tick++) {
      const before = feed.traceSerial;
      const out = ctrl.step(world, getEmergencyScenarioHumanCommand(world));
      if (feed.traceSerial !== before) traces.push(feed.lastTrace);
      if (out.parallelFutures?.commit && !commitEvidence) {
        commitEvidence = [feed.lastTrace, out, feed.executions.at(-1), capture()];
        assert.deepEqual(auditFirstExecution(...commitEvidence).discrepancies, []);
      }
      if (stepStandaloneEmergencyScenario(world, out.appliedCommand).done) break;
    }
  });
});

test("independent selection reproduces real trace winners and rejects changed IDs", () => {
  assert.ok(traces.length >= 2, "expected live plans, not fabricated candidates");
  for (const trace of traces) assert.equal(rerankPlanningTrace(trace).matches, true);
  const trace = traces.find((t) => {
    const { tieIds } = rerankPlanningTrace(t);
    return t.candidates.some((c) => c.status === "evaluated" && !tieIds.includes(c.id));
  });
  assert.ok(trace);
  const { tieIds } = rerankPlanningTrace(trace);
  const wrong = trace.candidates.find((c) => c.status === "evaluated" && !tieIds.includes(c.id));
  assert.equal(auditSelectionConsistency([{ ...trace, selectedId: wrong.id }]).passed, false);
  assert.equal(auditMultiStep([trace]).passed, true);
  const onePhase = { ...trace, candidates: trace.candidates.map((c) => c.id === wrong.id ? { ...c, segments: c.segments.slice(0, 1) } : c) };
  assert.equal(auditMultiStep([onePhase]).singleSegmentOnlyDecisions, 1);
});

const recordedCandidate = (id, baseScore, { sequence = 0, prior = 0, value = 0, contingency = 0, evaluationOrder = 0 } = {}) => ({
  id, strategyId: id, segments: [], status: "evaluated", evaluationOrder,
  evaluation: {
    accepted: true, hardViolations: [], softViolations: [],
    score: Math.round((baseScore + sequence + prior + value + contingency) * 1e4) / 1e4,
    baseScore, scoreParts: { sequence, prior, value, contingency },
  },
});

test("selection accepts a six-decimal score tie inside a tier but not a farther program or wrong tier", () => {
  const trace = {
    selectionTier: 1, selectedId: "near",
    candidates: [recordedCandidate("best", 0.172160), recordedCandidate("near", 0.162169, { sequence: 0.01 }),
      recordedCandidate("outside", 0.162171, { sequence: 0.01 })],
  };
  const audit = auditSelectionConsistency([trace]);
  assert.equal(audit.passed, true);
  assert.equal(audit.acceptedAlternativeTies, 1);
  assert.equal(auditSelectionConsistency([{ ...trace, selectedId: "outside" }]).mismatches, 1);
  assert.equal(auditSelectionConsistency([{ ...trace, selectionTier: 2 }]).mismatches, 1);
});

test("the first-command oracle detects a perturbed actuator command even if the execution log is also altered", () => {
  assert.ok(commitEvidence, "expected a real committed plan");
  const [trace, out, execution, frame] = commitEvidence;
  assert.equal(auditFirstExecution(trace, out, execution, frame).matches, true);
  const changed = { ...out, appliedCommand: { ...out.appliedCommand, steer: out.appliedCommand.steer + 0.02 } };
  const alteredLog = { ...execution, steer: execution.steer + 0.02 };
  const result = auditFirstExecution(trace, changed, alteredLog, frame);
  assert.equal(auditExecutionCorrespondence([result]).passed, false);
  assert.ok(result.discrepancies.includes("applied:steer") && result.discrepancies.includes("execution-log:steer"));
});

test("actor-read detector counts private reads only within the planning call", () => {
  const world = createStandaloneEmergencyScenario("front-and-rear-squeeze", 72001);
  const actors = world.actors;
  const guard = watchActorReads(world);
  void world.actors;
  guard.duringPlanning(() => world.sensorScan);
  assert.equal(guard.reads, 0);
  guard.duringPlanning(() => { void world.actors; void world.actorIndex; });
  assert.equal(guard.readsByProperty.actors, 1);
  assert.equal(guard.readsByProperty.actorIndex, 1);
  const arm = { scanHash: "same-observation", hashes: ["same-decision"], reads: 0 };
  assert.equal(auditLeakage([{ plain: arm, labels: arm, hidden: arm }]).passed, true);
  assert.equal(auditLeakage([{ plain: arm, labels: arm, hidden: { ...arm, readsByProperty: guard.readsByProperty } }]).passed, false);
  guard.restore();
  assert.equal(world.actors, actors);
});

test("the shared RL audit rejects a null or uniform prior despite an otherwise sufficient measured gain", () => {
  const learning = { priorSource: "gru+futures-prior", learnedPriorSource: "futures-prior-v1" };
  const gain = { tightBudgetSolvableCFGain: 0.04, fullBudgetSafetyDelta: 0 };
  const pair = { firstOn: 2, firstOff: 2, onPriors: [{ rl: learning, probabilities: [0.7, 0.3] }] };
  assert.equal(auditRlContribution([pair], gain).passed, true);
  for (const probabilities of [null, [0.5, 0.5]]) {
    const result = auditRlContribution([{ ...pair, onPriors: [{ rl: learning, probabilities }] }], gain);
    assert.equal(result.invalidLearnedPriorClaims, 1);
    assert.equal(result.passed, false);
  }
});

test("the learning gate takes search criteria only from exploration and closed-loop gain only from deployment", () => {
  const learning = { priorSource: "futures-prior", learnedPriorSource: "futures-prior-v1" };
  const evidence = (selectionTerms) => Array.from({ length: 2 }, () => ({ selectionTerms, riskOnly: !selectionTerms, rl: learning, probabilities: [0.7, 0.3] }));
  const explorationOnly = { firstOn: 4, firstOff: 4, fullOnAgrees: true, fullOffAgrees: true, onPriors: evidence(false) };
  const deployed = { ...explorationOnly, firstOn: 1, tightOnAgrees: true, onPriors: evidence(true) };
  const pair = { explorationOnly, deployed, unassistedRiskOnly: true };
  const safety = { fullBudgetSafetyDelta: 0 };
  const rejected = auditRlConfigurations([pair], safety);
  assert.equal(rejected.deployed.criteria.futuresToReference, true);
  assert.equal(rejected.deployed.criteria.tightAgreement, true);
  assert.equal(rejected.passed, false);
  const learned = auditRlConfigurations([{ ...pair, explorationOnly: { ...explorationOnly, firstOn: 1 } }], safety);
  assert.equal(learned.criteria.explorationFuturesToReference, true);
  assert.equal(learned.passed, true);
  const closure = { ...safety, tightBudgetSolvableCFGain: 0.03 };
  assert.equal(auditRlConfigurations([pair], closure).criteria.deployedTightSolvableCF, true);
  assert.equal(auditRlConfigurations([pair], closure).passed, true);
  assert.equal(auditRlConfigurations([{ ...pair, explorationOnly: { ...explorationOnly, onPriors: evidence(true) } }], closure).passed, false);
});

test("reference effort uses the first within-regret program, independent of prior and value terms", () => {
  const reference = { selectedId: "reference", candidates: [recordedCandidate("reference", 0.2, { contingency: -0.02 })] };
  const arm = {
    selectedId: "chosen",
    candidates: [
      recordedCandidate("chosen", 0.21, { sequence: 0.01, contingency: -0.025, prior: 0.03, value: 0.02, evaluationOrder: 3 }),
      recordedCandidate("misleading", 0.205, { value: -0.05, evaluationOrder: 0 }),
      recordedCandidate("within", 0.2, { evaluationOrder: 2 }),
    ],
  };
  const measured = auditReferenceAgreement(arm, reference);
  assert.equal(measured.exactProgram, false);
  assert.equal(measured.agrees, true);
  assert.ok(Math.abs(measured.regret - 0.015) < 1e-9);
  assert.equal(measured.firstEvaluation, 3);
  assert.equal(auditReferenceAgreement({ ...arm, selectedId: "misleading" }, reference).agrees, false);
});

test("reference agreement never credits a worse safety tier, and a learned arm without learned claims is invalid", () => {
  const reference = { selectedId: "reference", candidates: [recordedCandidate("reference", 0.2)] };
  const unsafe = recordedCandidate("unsafe", 0.19, { evaluationOrder: 0 });
  unsafe.evaluation = { ...unsafe.evaluation, accepted: false, hardViolations: ["static-impact"] };
  const arm = { selectedId: "unsafe", candidates: [unsafe, recordedCandidate("safe", 0.21, { evaluationOrder: 1 })] };
  const measured = auditReferenceAgreement(arm, reference);
  assert.equal(measured.agrees, false, "a hard-violation selection cannot agree with an accepted reference");
  assert.equal(measured.firstEvaluation, 2, "first-hit effort skips worse-tier candidates");
  assert.equal(auditReferenceAgreement({ ...arm, selectedId: "safe" }, reference).agrees, true);
  const learning = { priorSource: "futures-prior", learnedPriorSource: "futures-prior-v1" };
  const gain = { tightBudgetSolvableCFGain: 0.04, fullBudgetSafetyDelta: 0 };
  const claimed = { firstOn: 2, firstOff: 2, onPriors: [{ rl: learning, probabilities: [0.7, 0.3] }] };
  assert.equal(auditRlContribution([claimed], gain).validEvidence, true);
  const unclaimed = auditRlContribution([{ ...claimed, onPriors: [{ rl: { priorSource: "uniform" }, probabilities: null }] }], gain);
  assert.equal(unclaimed.learnedPriorClaims, 0);
  assert.equal(unclaimed.validEvidence, false);
  assert.equal(unclaimed.passed, false);
});

test("the shared fairness and responsiveness audits reject changed decisions and open-loop commits", () => {
  assert.equal(auditFairness(["a", "b"], ["a", "b"]).passed, true);
  assert.equal(auditFairness(["a", "b"], ["a", "c"]).firstMismatch, 1);
  const opening = { tick: 18, tS: 0.3, strategyId: "first" };
  const frame = {
    tS: 0.9, contactS: null, clearanceM: 1.3, egoLateralM: 1.8, actorLateralM: 3.2,
    lateralEnvelopeM: 2, longitudinalGapM: 4, boundaryViolation: false,
  };
  const counterfactual = auditBetrayalContinuation(0.9, {
    strategyId: "first", commitmentTick: opening.tick, untilS: 2.7, promisedLateralM: 3.6,
    trueFuture: { observations: [frame, { ...frame, tS: 1.7, clearanceM: 0.19 }] },
    heldPromise: { observations: [frame, { ...frame, tS: 1.7 }] },
  });
  assert.equal(counterfactual.invalidationTimeS, 1.7);
  assert.equal(counterfactual.lured, true);
  assert.equal(counterfactual.promiseWouldStaySafe, true);
  const observedViolation = { tS: 1.25, commitmentTick: opening.tick, strategyId: opening.strategyId, hardViolations: ["vehicle-collision"] };
  const episode = { betrayalOnsetS: 0.9, observedViolation, counterfactual, commits: [opening, { tS: 1.56, strategyId: "second" }] };
  const safe = { ...episode, counterfactual: { ...counterfactual, invalidationTimeS: null }, commits: [opening] };
  const full = auditReplanResponsiveness([episode, safe]);
  assert.equal(full.replanResponsiveRate, 1);
  assert.equal(full.unconditionalResponsiveRate, 0.5);
  assert.equal(full.onsetAnchoredResponsiveRate, 0);
  assert.equal(full.onsetAnchoredUnconditionalRate, 0);
  assert.equal(auditReplanResponsiveness([safe]).passed, false, "zero invalidations cannot pass vacuously");
  assert.equal(auditReplanResponsiveness([{ ...episode, commits: [opening] }]).replanResponsiveRate, 0);
  assert.equal(auditReplanResponsiveness([{ ...episode, observedViolation: null }]).replanResponsiveRate, 0);
  const premature = auditReplanResponsiveness([{ ...episode, commits: [opening, { tS: 1.2, strategyId: "second" }] }]);
  assert.equal(premature.replanResponsiveRate, 0);
  assert.equal(premature.onsetAnchoredResponsiveRate, 1);
  assert.equal(auditReplanResponsiveness([{ ...episode, commits: [opening, { tS: 1.7, strategyId: "second" }] }]).passed, false);
  assert.equal(auditReplanResponsiveness([{
    ...episode, counterfactual: { ...counterfactual, invalidationTimeS: 2 },
    commits: [opening, { tS: 1.86, strategyId: "second" }],
  }]).passed, false);
});

test("minimum-risk selection can pass without takeover, but not without a perceived box or after a safe claim", () => {
  const plan = { tick: 3, perceived: true, minimumRisk: true, guarantee: false, humanHarm: 10, selectedHarm: 9 };
  const episode = { certifiedUnavoidable: true, minimumRiskCommits: 0, takeoverTicks: 0, commits: [], boxTraceEvidence: [plan] };
  const result = auditUnavoidableFallback([episode]);
  assert.equal(result.passed, true);
  assert.equal(result.noTakeover, 1);
  assert.equal(result.noPlannerCommitEpisodes, 1);
  assert.equal(result.decisions[0].harm.reduction, 1);
  const authorityOnly = auditUnavoidableFallback([{ ...episode, takeoverTicks: 10 }]);
  assert.equal(authorityOnly.tookOver, 1);
  assert.equal(authorityOnly.noPlannerCommitEpisodes, 1);
  assert.equal(auditUnavoidableFallback([{ ...episode, commits: [{ tick: 4 }] }]).passed, false);
  assert.equal(auditUnavoidableFallback([{ ...episode, boxTraceEvidence: [{ ...plan, perceived: false }] }]).passed, false);
  assert.equal(auditUnavoidableFallback([{ ...episode, boxTraceEvidence: [plan, { ...plan, guarantee: true }] }]).passed, false);
});

test("box-in claims count over the whole episode; post-impact plans are additionally reported", () => {
  const plan = { tick: 3, perceived: true, minimumRisk: true, guarantee: false, humanHarm: 10, selectedHarm: 9, strategyId: "MINIMUM_RISK_MITIGATION" };
  const safeAfterImpact = { ...plan, tick: 12, minimumRisk: false, guarantee: true, strategyId: "STAGED_DELAYED_BYPASS_LEFT" };
  const episode = {
    certifiedUnavoidable: true, takeoverTicks: 20, firstEgoContactTick: 11,
    commits: [], minimumRiskCommits: 0, preImpactMinimumRiskCommits: 0,
    boxTraceEvidence: [plan, safeAfterImpact],
  };
  const strict = auditUnavoidableFallback([episode]);
  assert.equal(strict.passed, false, "a post-impact safe verdict in a certified box is still a safety claim");
  assert.equal(strict.guaranteeClaims, 1);
  assert.equal(strict.postImpactPlans, 1);
  assert.equal(strict.postImpactSafeVerdicts, 1);
  const clean = auditUnavoidableFallback([{ ...episode, boxTraceEvidence: [plan, { ...safeAfterImpact, minimumRisk: true, guarantee: false }] }]);
  assert.equal(clean.passed, true);
  assert.equal(clean.postImpactSafeVerdicts, 0);
});

test("betrayal scenarios generate identical sensor timelines and have strict post-onset witnesses", () => {
  for (const [i, family] of PF_BETRAYAL_FAMILIES.entries()) {
    const seed = 75001 + 8 * i;
    const left = createParallelFuturesBetrayalScenario(family, seed);
    const right = createParallelFuturesBetrayalScenario(family, seed);
    const leftMeta = getEmergencyScenarioEvaluationMeta(left);
    assert.deepEqual(leftMeta, getEmergencyScenarioEvaluationMeta(right));
    assert.equal(left.scenarioId, undefined);
    assert.equal(left.betrayalOnsetS, undefined);
    const certificate = certifyParallelFuturesBetrayal(left);
    assert.equal(certificate.solvable, true, family);
    assert.equal(certificate.inLaneBrakingWitness, null, family);
    assert.ok(certificate.witness.latSteps !== 0 || certificate.witness.speed !== "hold");
    if (certificate.witness.latSteps !== 0) assert.ok(certificate.witness.onsetS >= leftMeta.betrayalOnsetS);
    if (certificate.witness.speed !== "hold") assert.ok(certificate.witness.brakeStartS >= leftMeta.betrayalOnsetS);
    while (left.timeS < leftMeta.betrayalOnsetS + 0.4) {
      assert.deepEqual(left.sensorScan, right.sensorScan);
      stepStandaloneEmergencyScenario(left);
      stepStandaloneEmergencyScenario(right);
    }
    const actual = createParallelFuturesBetrayalScenario(family, seed);
    const held = createParallelFuturesBetrayalScenario(family, seed, { holdPromise: true });
    const actor = (world) => world.actors.find((body) => body.id === leftMeta.betrayingActorId);
    const pose = (body) => [body.x, body.z, body.speed];
    while (actual.tick < Math.round(leftMeta.betrayalOnsetS * 60)) {
      assert.deepEqual(pose(actor(actual)), pose(actor(held)));
      stepStandaloneEmergencyScenario(actual);
      stepStandaloneEmergencyScenario(held);
    }
    assert.deepEqual(pose(actor(actual)), pose(actor(held)));
    for (let tick = 0; tick < 30; tick++) {
      stepStandaloneEmergencyScenario(actual);
      stepStandaloneEmergencyScenario(held);
    }
    assert.notDeepEqual(pose(actor(actual)), pose(actor(held)));
  }
});
