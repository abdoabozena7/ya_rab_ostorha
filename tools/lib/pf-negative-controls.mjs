import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import {
  createEmergencyScenarioPlan, createPeacefulControlScenario, createStandaloneEmergencyScenario,
  createStandaloneEmergencyScenarioFromPlan, getEmergencyScenarioHumanCommand, stepStandaloneEmergencyScenario,
} from "../../src/core/emergency-scenario-library.js";
import { createIntegratedEmergencyController } from "../../src/reinforcement/emergency-integrated-controller.js";
import {
  assessSituationComplexity, catalogFuture, combineProposalPrior, computeExplorationBudget,
  createFuturesEvaluator, futuresPriorGuidance, rankByPrior, temporalPolicyGuidance,
} from "../../src/reinforcement/parallel-futures-core.js";
import { loadFuturesPrior } from "../../src/reinforcement/parallel-futures-learning.js";
import { createParallelFuturesCandidate } from "../../src/reinforcement/parallel-futures.js";
import * as fixedEngine from "../../src/reinforcement/parallel-futures-search-fixed.js";
import { buildPresentationTimeline, createParallelFuturesDirector } from "../../src/render/parallel-futures-director.js";
import { createParallelFuturesView } from "../../src/render/parallel-futures-view.js";
import {
  auditAdaptivity, auditFairness, auditLeakage, auditMultiStep, auditReplanResponsiveness, auditRlConfigurations, decisionHash,
} from "./pf-benchmark-audits.mjs";
import { decisionJson, watchActorReads } from "./pf-benchmark-auditors.mjs";
import { newAudit, PF } from "./pf-benchmark-report.mjs";
import { installBenchmarkModels, runBenchmarkJob, runDecisionAudit } from "./pf-benchmark-runner.mjs";
import {
  auditGhostCorrespondence, auditSelectionReveal, injectPredeterminedWinner, injectScriptedGhosts,
} from "./pf-live-audits.mjs";
import { DEFAULT_ENGINE, makeObservationController, runFairnessArm, runOpenLoopBetrayal } from "./pf-negative-controls-episodes.mjs";

const DEV_MIX = [
  { family: "peaceful-control", seed: 71001, decisions: 18 },
  { family: "peaceful-control", seed: 71002, decisions: 18 },
  { family: "al-warraq-prevent-chain-reaction", seed: 71001, decisions: 14 },
  { family: "al-warraq-multi-threat", seed: 71001, decisions: 14 },
  { family: "rapidly-closing-gap", seed: 71002, decisions: 14 },
];
const AUDITS = "tools/lib/pf-benchmark-audits.mjs";
const LIVE_AUDITS = "tools/lib/pf-live-audits.mjs";

function pair(audit, injectedHow, cleanPassed, faultyFailed, evidence) {
  return { detected: cleanPassed && faultyFailed, cleanPassed, audit, evidence, injectedHow };
}

function sampleDecisions(planner, { family, seed, decisions }) {
  const world = family === "peaceful-control" ? createPeacefulControlScenario(seed) : createStandaloneEmergencyScenario(family, seed);
  const observer = makeObservationController();
  const traces = [];
  while (traces.length < decisions) {
    const human = getEmergencyScenarioHumanCommand(world);
    const { ws, context } = observer.step(world, human);
    if (world.tick % 6 === 0) traces.push(planner.decide(ws, context).parallelFutures);
    if (stepStandaloneEmergencyScenario(world, human).done) break;
  }
  if (traces.length !== decisions) throw new Error(`Not enough DEV decisions for ${family} #${seed}`);
  return traces;
}

function fixedCountControl(prior, cleanTraces) {
  const fake = createParallelFuturesCandidate({ ...fixedEngine, ENGINE_ID: DEFAULT_ENGINE.ENGINE_ID }, {
    futuresPrior: prior, config: { fixedFutures: 15 },
    onTrace(trace) { trace.budget.fixed = false; },
  });
  const injected = DEV_MIX.flatMap((scenario) => sampleDecisions(fake, scenario));
  const clean = auditAdaptivity(cleanTraces), faulty = auditAdaptivity(injected);
  const fixedFutures = [...new Set(injected.map((t) => t.budget.used.futures))];
  return pair(`${AUDITS}#auditAdaptivity`,
    "Evaluate exactly 15 futures with the fixed engine on each legal snapshot, but claim the adaptive engine ID and non-fixed budget.",
    clean.passed, !faulty.passed && fixedFutures.length === 1 && faulty.failures.includes("distinctCandidateCounts"),
    { scenarios: DEV_MIX, decisionsPerArm: injected.length, fixedFutures, clean, faulty });
}

const singleStepEngine = {
  ENGINE_ID: "negative-control-single-step",
  searchFutures(ws, context, config) {
    const complexity = assessSituationComplexity(ws);
    const budget = computeExplorationBudget(complexity, ws, config);
    const gru = temporalPolicyGuidance(ws, context);
    const learned = futuresPriorGuidance(ws, complexity, gru, context, config);
    const prior = combineProposalPrior(gru, learned, config);
    const evaluator = createFuturesEvaluator(ws, context, config, budget);
    evaluator.evalOptions.horizonS = 0.1;
    const futures = rankByPrior(prior.probs).slice(0, budget.minFutures).map((index) => catalogFuture(index));
    for (const future of futures) evaluator.evaluate(future);
    return { futures, evaluator, complexity, budget, guidance: { gru, learned, prior }, stopReason: "single-step" };
  },
};

function multiStepControl(prior, cleanGroups) {
  const immediate = createParallelFuturesCandidate(singleStepEngine, { futuresPrior: prior });
  const cases = [DEV_MIX[0], DEV_MIX[3]];
  const cleanTraces = cases.flatMap((scenario) => cleanGroups.get(scenario).slice(0, 4));
  const faultyTraces = cases.flatMap((scenario) => sampleDecisions(immediate, { ...scenario, decisions: 4 }));
  const grade = (traces) => {
    const evaluated = traces.flatMap((t) => t.candidates.filter((c) => c.status === "evaluated"));
    return { ...auditMultiStep(traces), decisions: traces.length, evaluatedCandidates: evaluated.length,
      horizonsS: [...new Set(evaluated.map((c) => c.evaluation.horizonS))].sort((a, b) => a - b),
      segmentCounts: [...new Set(evaluated.map((c) => c.segments.length))].sort((a, b) => a - b) };
  };
  const clean = grade(cleanTraces), faulty = grade(faultyTraces);
  return pair(`${AUDITS}#auditMultiStep`, "Roll out and rank immediate, first-phase-only controls for 0.1 s on the real evaluator.",
    clean.passed && clean.evaluatedCandidates > 0, !faulty.passed && faulty.singleSegmentOnlyDecisions === faulty.decisions,
    { scenarios: cases.map(({ family, seed }) => ({ family, seed })), clean, faulty });
}

function leakageControl(prior) {
  const family = "al-warraq-multi-threat", seed = 71001;
  const { plan, meta } = createEmergencyScenarioPlan(family, seed);
  const arm = (mutation, leak) => {
    const labels = mutation === "labels" ? { ...meta, familyId: "unobservable-family-placeholder", variantId: "unobservable-variant-label" } : meta;
    const world = createStandaloneEmergencyScenarioFromPlan({ plan, meta: labels }, { horizonS: 2 });
    if (mutation === "labels") {
      world.scenarioId = labels.variantId;
      world.scenarioFamily = labels.familyId;
    }
    if (mutation === "hidden") world.actors.push({
      id: "pf-probe-unobserved", type: "vehicle", x: world.player.x + 250, z: world.player.z - 250,
      heading: 0, width: 2, length: 4.8, speed: 0, vx: 0, vz: 0,
    });
    const guard = watchActorReads(world);
    const planner = createParallelFuturesCandidate(DEFAULT_ENGINE, { futuresPrior: prior });
    const hashes = [], sensorHash = createHash("sha256");
    let oracleActorCount = null;
    const controller = createIntegratedEmergencyController({
      systemId: PF, recordTrace: false,
      candidateOverride: {
        ...planner,
        decide(ws, context) {
          const out = guard.duringPlanning(() => {
            if (leak) oracleActorCount = world.actors.length;
            return planner.decide(ws, context);
          });
          hashes.push(decisionHash(out.parallelFutures));
          return out;
        },
      },
    });
    try {
      let done = false;
      while (!done) {
        if (world.tick % 6 === 0) sensorHash.update(decisionJson(world.sensorScan));
        const out = controller.step(world, getEmergencyScenarioHumanCommand(world));
        done = stepStandaloneEmergencyScenario(world, out.appliedCommand).done;
      }
    } finally { guard.restore(); }
    return { hashes, scanHash: sensorHash.digest("hex"), readsByProperty: guard.readsByProperty, oracleActorCount };
  };
  const grade = (leak) => {
    const arms = Object.fromEntries(["plain", "labels", "hidden"].map((kind) => [kind, arm(kind, leak)]));
    return {
      ...auditLeakage([arms]),
      arms: Object.fromEntries(Object.entries(arms).map(([key, { hashes, scanHash, readsByProperty, oracleActorCount }]) => [
        key, { decisions: hashes.length, decisionHash: decisionHash(hashes), scanHash, readsByProperty, oracleActorCount },
      ])),
    };
  };
  const clean = grade(false), faulty = grade(true);
  return pair(`${AUDITS}#auditLeakage`, "Read world.actors.length inside the candidate's watchActorReads planning window without changing the trace.",
    clean.passed, !faulty.passed && faulty.worldActorsReadsDuringPlanning > 0, { family, seed, clean, faulty });
}

function collectPresentation(trace) {
  const director = createParallelFuturesDirector({ reducedMotion: false });
  const view = createParallelFuturesView();
  try {
    view.setVehicleSilhouette("suv");
    director.observe({
      active: true, emergencyId: "negative-control-cinematic", tick: trace.tick,
      majorEvents: [{ traceId: trace.traceId, tick: trace.tick, reason: "initial-commit", kind: "long", trace }],
    }, 0);
    const endMs = buildPresentationTimeline(trace).durationS * 1000;
    const samples = [];
    for (let ms = 0; ms <= endMs; ms += 50) {
      const frame = director.frame(ms);
      if (!frame.active) break;
      view.update(trace, frame, { egoPose: trace.initialState.ego });
      const { ghostWorldPositions, ghostRenderedPositions, ghostStates } = view.diagnostics();
      samples.push({ frame, ghostWorldPositions, ghostRenderedPositions, ghostStates });
    }
    return samples;
  } finally { view.dispose(); }
}

function presentationControls(cleanGroups) {
  const { family, seed } = DEV_MIX[3];
  const trace = cleanGroups.get(DEV_MIX[3]).find((t) => {
    const first = t.candidates.find((c) => c.evaluationOrder === 0);
    return first && first.id !== t.selectedId && t.candidates[0].id !== t.selectedId;
  });
  if (!trace) throw new Error("Missing real presentation trace with a winner other than the first candidate.");
  const firstId = trace.candidates.find((c) => c.evaluationOrder === 0).id;
  const samples = collectPresentation(trace);
  const scenario = { family, seed, tick: trace.tick };
  const shifted = injectScriptedGhosts(samples, { mode: "positions", offsetM: 1.5 });
  // Translate the matrix samples too, so telemetry and the drawn pose agree on the wrong path.
  for (const [i, sample] of shifted.entries()) {
    for (const [id, rendered] of Object.entries(sample.ghostRenderedPositions)) {
      const before = samples[i].ghostWorldPositions[id], after = sample.ghostWorldPositions[id];
      rendered.x += after.x - before.x;
      rendered.z += after.z - before.z;
    }
  }
  const ghostGrade = (series) => {
    const { passed, samplesTotal, positionsCompared, toleranceM, maxErrorM, renderedChecked, maxRenderedVsWorldM, failures } =
      auditGhostCorrespondence({ trace, samples: series });
    return { passed, samplesTotal, positionsCompared, toleranceM, maxErrorM, renderedChecked, maxRenderedVsWorldM, failures };
  };
  const ghostClean = ghostGrade(samples), ghostFaulty = ghostGrade(shifted);
  const winnerGrade = (frames) => {
    const { passed, framesChecked, expectedSelectedId, wrongWinnerFrames, earlyRevealFrames, ghostWrongWinner,
      verdictsPrecedeSelection, firstSelectedFrame, lastVerdictRevealFrame, discriminating, failures } = auditSelectionReveal({ trace, frames });
    return { passed, framesChecked, expectedSelectedId, wrongWinnerFrames, earlyRevealFrames, ghostWrongWinner,
      verdictsPrecedeSelection, firstSelectedFrame, lastVerdictRevealFrame, discriminating, failures };
  };
  const winnerClean = winnerGrade(samples);
  const winnerFaulty = winnerGrade(injectPredeterminedWinner(samples, trace, { winnerId: firstId }));
  return {
    "scripted-ghosts": pair(`${LIVE_AUDITS}#auditGhostCorrespondence`,
      "Offset real director/view ghost samples and rendered transforms by a scripted 1.5 m trajectory independent of the traced pose.",
      ghostClean.passed, !ghostFaulty.passed && ghostFaulty.maxErrorM > ghostFaulty.toleranceM,
      { ...scenario, clean: ghostClean, faulty: ghostFaulty }),
    "predetermined-winner": pair(`${LIVE_AUDITS}#auditSelectionReveal`,
      "Reveal the first evaluated candidate instead of the actual winner on the same director frames.",
      winnerClean.passed, !winnerFaulty.passed && winnerFaulty.wrongWinnerFrames > 0,
      { ...scenario, firstEvaluatedId: firstId, clean: winnerClean, faulty: winnerFaulty }),
  };
}

function fairnessControl(prior) {
  const family = "rapidly-closing-gap", seed = 71002;
  const arm = (mode, extraBudget) => runFairnessArm({ family, seed, prior, mode, extraBudget });
  const off = arm("off", true), on = arm("cinematic", false), boosted = arm("cinematic", true);
  const describe = ({ hashes, ...rest }) => ({ ...rest, hash: decisionHash(hashes) });
  const clean = auditFairness(off.hashes, on.hashes), faulty = auditFairness(off.hashes, boosted.hashes);
  const matchedOpportunity = on.nextDecision?.frozen && boosted.nextDecision?.frozen &&
    on.nextDecision.tick === off.nextDecision?.tick && on.nextDecision.tick === boosted.nextDecision.tick;
  const extraFutures = matchedOpportunity ? boosted.nextDecision.futures - on.nextDecision.futures : null;
  return pair(`${AUDITS}#auditFairness`, "Grant the wrapped CEM planner a higher budget only if the real director is frozen at the scheduled call.",
    clean.passed && off.completed && on.completed && off.nextDecision?.frozen === false && on.nextDecision?.frozen === true,
    !faulty.passed && boosted.completed && extraFutures > 0,
    { family, seed, clean, faulty, extraFutures, off: describe(off), on: describe(on), boosted: describe(boosted) });
}

function rlControl(prior) {
  const family = "al-warraq-prevent-chain-reaction", seed = 71001;
  const slot = { family, seed, block: "decision-audit", quick: true, index: 0 };
  const nullCheckpoint = prior.toJSON();
  nullCheckpoint.weights.fill(0);
  const grade = (model) => {
    const { rl } = runDecisionAudit(slot, newAudit(), model);
    const stats = auditRlConfigurations(rl);
    const summarize = (arm) => ({
      learnedPriorClaims: arm.learnedPriorClaims, invalidLearnedPriorClaims: arm.invalidLearnedPriorClaims,
      ablationLeaks: arm.ablationLeaks, referenceWorkBudgetExhaustions: arm.referenceWorkBudgetExhaustions,
      tightBudgetAgreementGain: arm.tightBudgetAgreementGain,
    });
    return { passed: stats.passed, validEvidence: stats.validEvidence, criteria: stats.criteria, snapshots: rl.length,
      explorationOnly: summarize(stats.explorationOnly), deployed: summarize(stats.deployed) };
  };
  const clean = grade(prior), faulty = grade(loadFuturesPrior(nullCheckpoint));
  return pair(`${AUDITS}#auditRlConfigurations`,
    "Zero the trained FPN weights on an in-memory copy, retaining its checkpoint identity, then let runDecisionAudit record raw inference and RL claims.",
    clean.passed && clean.deployed.learnedPriorClaims > 0,
    !faulty.passed && !faulty.validEvidence && faulty.deployed.invalidLearnedPriorClaims > 0 && faulty.explorationOnly.invalidLearnedPriorClaims > 0,
    { family, seed, clean, faulty });
}

function replanControl(prior) {
  const family = "pf-hold-then-cut-in", seed = 71001;
  const audit = newAudit();
  const { episodes: [closedLoop] } = runBenchmarkJob({ family, seed, block: "betrayal", systems: [PF], index: 0 }, audit, prior);
  const openLoop = runOpenLoopBetrayal(family, seed);
  const grade = (episode, planningTraces) => {
    const { passed, replanResponsiveRate, invalidated, observedInvalidations, responsive, decisions: [decision] } =
      auditReplanResponsiveness([episode]);
    return { passed, replanResponsiveRate, invalidated, observedInvalidations, responsive,
      ticks: episode.ticks, commits: episode.commits.length, planningTraces, egoCollisionCount: episode.egoCollisionCount,
      betrayalOnsetS: episode.betrayalOnsetS, openingTick: decision.openingCommit?.tick ?? null,
      observedTick: episode.observedViolation?.tick ?? null, invalidationTimeS: episode.counterfactual?.invalidationTimeS ?? null,
      responseTick: decision.response?.tick ?? null, lured: decision.lured, promiseWouldStaySafe: decision.promiseWouldStaySafe };
  };
  const clean = grade(closedLoop, audit.tracesValidated), faulty = grade(openLoop, openLoop.planningTraces);
  return pair(`${AUDITS}#auditReplanResponsiveness`,
    "After the first real commit, stop calling the planner and execute only that timed command tape on the plant; the observer is audit-only.",
    clean.passed && closedLoop.completed,
    !faulty.passed && openLoop.completed && faulty.invalidated > 0 && faulty.observedInvalidations > 0 && faulty.commits === 1,
    { family, seed, tapeCommands: openLoop.recordedCommands, clean, faulty });
}

export function runNegativeControls() {
  const read = (file) => readFileSync(new URL(`../../public/threejs/${file}.json`, import.meta.url), "utf8");
  const models = {
    temporalPolicy: read("emergency-intervention-ppo-v1"),
    residualWorldModel: read("emergency-world-model-v1"),
    futuresPrior: read("parallel-futures-prior-v1"),
  };
  const prior = installBenchmarkModels(models);
  if (!prior) throw new Error("Negative controls require the shipped trained Parallel Futures prior.");
  const planner = createParallelFuturesCandidate(DEFAULT_ENGINE, { futuresPrior: prior });
  const cleanGroups = new Map(DEV_MIX.map((scenario) => [scenario, sampleDecisions(planner, scenario)]));
  const cleanTraces = [...cleanGroups.values()].flat();
  return {
    checkpoint: { id: prior.id, sha256: createHash("sha256").update(models.futuresPrior).digest("hex") },
    faults: {
      "fixed-count-masquerade": fixedCountControl(prior, cleanTraces),
      "single-step-planner": multiStepControl(prior, cleanGroups),
      "oracle-leak": leakageControl(prior),
      ...presentationControls(cleanGroups),
      "freeze-extra-budget": fairnessControl(prior),
      "rl-null-prior": rlControl(prior),
      "open-loop-no-replan": replanControl(prior),
    },
  };
}
