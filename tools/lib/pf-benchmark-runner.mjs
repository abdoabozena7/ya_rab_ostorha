import { createHash } from "node:crypto";
import {
  createEmergencyScenarioPlan, createPeacefulControlScenario, createStandaloneEmergencyScenario,
  createStandaloneEmergencyScenarioFromPlan, evaluateEmergencyEpisodeOutcome, getEmergencyScenarioEvaluationMeta,
  getEmergencyScenarioHumanCommand, stepStandaloneEmergencyScenario, certifyEmergencyScenarioSolvability,
} from "../../src/core/emergency-scenario-library.js";
import {
  certifyParallelFuturesBetrayal, createParallelFuturesBetrayalScenario, createParallelFuturesBoxInScenario,
} from "../../src/core/parallel-futures-scenarios.js";
import { evaluateAiSurviveProgress, stageAiSurviveEncirclement } from "../../src/core/ai-survive.js";
import { CITY_FLYOVER_PROFILE } from "../../src/core/city-flyover.js";
import { STEP } from "../../src/core/config.js";
import { NATURAL_CROWD_PROFILE } from "../../src/core/pedestrian.js";
import { METRO_DENSE_CITY } from "../../src/core/unified-city.js";
import { SAFE_SPACE_PROFILE } from "../../src/core/vehicle-spec.js";
import { World } from "../../src/core/world.js";
import { createParallelFuturesDirector } from "../../src/render/parallel-futures-director.js";
import { EMERGENCY_INTELLIGENCE_VERSION, OBSERVATION_PROVENANCE } from "../../src/reinforcement/emergency-contracts.js";
import { CandidateE_LearnedWorldModelPlanner, NoInterventionBaseline } from "../../src/reinforcement/emergency-decision-candidates.js";
import { createIntegratedEmergencyController, setDefaultEmergencyModels } from "../../src/reinforcement/emergency-integrated-controller.js";
import { getLiveEmergencySession } from "../../src/reinforcement/emergency-live-session.js";
import { EmergencyTemporalActorCritic } from "../../src/reinforcement/emergency-temporal-ppo.js";
import { LearnedResidualWorldModel } from "../../src/reinforcement/emergency-world-state.js";
import { createFuturesEvaluator, PF_DEFAULT_CONFIG } from "../../src/reinforcement/parallel-futures-core.js";
import { PF_DEFAULT_ENGINE_ID, resolvePfEngine } from "../../src/reinforcement/parallel-futures-engines.js";
import { loadFuturesPrior } from "../../src/reinforcement/parallel-futures-learning.js";
import { createParallelFuturesCandidate } from "../../src/reinforcement/parallel-futures.js";
import { auditFirstExecution, decisionHash, decisionJson, watchActorReads, withExecutionCapture } from "./pf-benchmark-auditors.mjs";
import {
  auditBetrayalContinuation, auditFairness, auditLeakage, auditReferenceAgreement, auditReplanResponsiveness, observeBoxTrace,
} from "./pf-benchmark-audits.mjs";
import { createBetrayalRecorder } from "./pf-benchmark-betrayal.mjs";
import {
  EXISTING, FIXED, MATCHED, OFF, ORACLE, PF, TIGHT_OFF, TIGHT_ON,
  predictionConfusion, recordExecution, recordTrace, saveSample,
} from "./pf-benchmark-report.mjs";

const LEGAL_SNAPSHOT = OBSERVATION_PROVENANCE.ESTIMATED_WORLD_STATE;
const ORACLE_SNAPSHOT = OBSERVATION_PROVENANCE.GROUND_TRUTH_ORACLE;
const DEFAULT_ENGINE = resolvePfEngine(PF_DEFAULT_ENGINE_ID);
const NO_LEARNING = Object.freeze({ useRlPrior: false, useLearnedPrior: false, useValue: false, useDepthHead: false });
const EXPLORATION_LEARNING = Object.freeze({ ...PF_DEFAULT_CONFIG.learning, selectionTerms: false });
export const LARGE_REFERENCE_FUTURES = 60;
const DECISION_AUDIT_TICKS = [0, 6, 18, 30, 48, 66, 84, 108, 144, 180, 240, 324];
const LEVELS = ["simple", "moderate", "complex", "extreme"];
const TIGHT_CONFIG = Object.freeze({
  budgets: Object.fromEntries(LEVELS.map((level) => [level, { min: 2, initial: 4, max: 4 }])),
  uncertaintyBonusFutures: 0,
  diversityBonusFutures: 0,
});
const REFERENCE_CONFIG = Object.freeze({
  budgets: Object.fromEntries(LEVELS.map((level) => [level, { min: 45, initial: 55, max: LARGE_REFERENCE_FUTURES }])),
  uncertaintyBonusFutures: 0, diversityBonusFutures: 0,
  deadlineMs: 1000, availableComputeMs: 1000, learning: NO_LEARNING,
});
const blockingWait = new Int32Array(new SharedArrayBuffer(4));

export function installBenchmarkModels(data) {
  const temporalPolicy = EmergencyTemporalActorCritic.fromJSON(JSON.parse(data.temporalPolicy));
  const residualWorldModel = LearnedResidualWorldModel.fromJSON(JSON.parse(data.residualWorldModel));
  const futuresPrior = data.futuresPrior === null ? null : loadFuturesPrior(JSON.parse(data.futuresPrior));
  setDefaultEmergencyModels({ temporalPolicy, residualWorldModel, futuresPrior });
  return futuresPrior;
}

function controllerOptions(system, overrides, trackExisting) {
  const opts = { systemId: system, recordTrace: false };
  if ([PF, OFF].includes(system)) opts.pfEngine = PF_DEFAULT_ENGINE_ID;
  if (system === TIGHT_ON || system === TIGHT_OFF) {
    opts.systemId = system === TIGHT_ON ? PF : OFF;
    opts.pfEngine = PF_DEFAULT_ENGINE_ID;
    opts.pfConfig = TIGHT_CONFIG;
  }
  if (system === MATCHED) {
    opts.systemId = FIXED;
    opts.pfConfig = { fixedFutures: overrides.fixedFutures };
  }
  if (system === EXISTING && trackExisting) {
    opts.candidateOverride = {
      ...CandidateE_LearnedWorldModelPlanner,
      decide(worldState, context) {
        const out = CandidateE_LearnedWorldModelPlanner.decide(worldState, context);
        trackExisting(out.evaluations?.length ?? 0);
        return out;
      },
    };
  }
  return opts;
}

function createPresentation() {
  const director = createParallelFuturesDirector({ reducedMotion: false });
  let pauses = 0, frames = 0, minPauseMs = Infinity, offered = 0, observed = 0;
  const advance = (at) => {
    director.frame(at);
    director.timeScale(at);
    director.postState(at);
    frames++;
  };
  return {
    observe(feed, world, out, commit, trace) {
      const start = performance.now();
      const major = commit?.major ? [{ traceId: commit.traceId, tick: commit.tick, reason: commit.majorReason, kind: offered++ === 0 ? "long" : "short", trace }] : [];
      director.observe({
        active: true, emergencyId: "benchmark-emergency", tick: world.tick,
        developing: out.fsmState === "EMERGING_HAZARD" || out.fsmState === "CRITICAL_HAZARD",
        majorEvents: major.filter((event) => feed.commits.some((c) => c.traceId === event.traceId)),
      }, start);
      advance(start);
      if (major.length) {
        if (director.currentTrace()?.traceId === commit.traceId) observed++;
        const before = performance.now();
        while (performance.now() - before < 50) Atomics.wait(blockingWait, 0, 0, 50 - (performance.now() - before));
        const after = performance.now();
        minPauseMs = Math.min(minPauseMs, after - before);
        pauses++;
        for (let i = 1; i <= 5; i++) advance(start + (after - start) * i / 5);
      }
    },
    summary() { return { pauses, minPauseMs: Number.isFinite(minPauseMs) ? minPauseMs : null, frames, offered, observed }; },
  };
}

function runEpisode(world, slot, system, audit, options = {}) {
  const counts = [];
  const controller = createIntegratedEmergencyController(controllerOptions(system, options, (count) => counts.push(count)));
  const feed = controller.getParallelFuturesFeed();
  const commits = [], intervals = [];
  const responseTraces = new Map();
  const boxTraceEvidence = [];
  let executionInterval = null;
  const endInterval = (tS) => {
    if (!executionInterval) return;
    intervals.push({ ...executionInterval, endS: Math.min(tS, executionInterval.horizonEndS) });
    executionInterval = null;
  };
  const meta = getEmergencyScenarioEvaluationMeta(world);
  const { betrayalOnsetS = null, solvableCollisionFree } = meta;
  let betrayal = null;
  if (betrayalOnsetS !== null) {
    const { ws, context } = makeObservationController().step(world, getEmergencyScenarioHumanCommand(world));
    const evalOptions = system === EXISTING
      ? { predictor: "learned", residualModel: context.residualModel, predictorOptions: { maxAlternateParticipants: 4 } }
      : createFuturesEvaluator(ws, context).evalOptions;
    betrayal = createBetrayalRecorder(slot.family, slot.seed, meta, evalOptions);
  }
  const observed = { block: slot.block, job: slot.index, family: slot.family, seed: slot.seed, system };
  const clock = options.presentation ? createPresentation() : null;
  const hashes = options.hashes ? [] : null;
  let minimumRiskCommits = 0, preImpactMinimumRiskCommits = 0, illegalTicks = 0, ticks = 0, takeoverTicks = 0;
  let firstEgoContactTick = null;
  let terminal = false;
  const drive = (capture) => {
    while (!terminal && ticks < 2400) {
      const tS = world.tick * STEP;
      betrayal?.captureOnset(world);
      const before = feed.traceSerial;
      const out = controller.step(world, getEmergencyScenarioHumanCommand(world));
      const newTraces = feed.traceSerial > before ? feed.traces.slice(before - feed.traceSerial) : [];
      const commit = out.parallelFutures?.commit ?? null;
      const trace = commit ? newTraces.find((t) => t.traceId === commit.traceId) : newTraces.at(-1);
      const adaptivity = system === PF && !options.hashes;
      let observedCommit = null;
      if (out.legalSensorOnly === false) illegalTicks++;
      takeoverTicks += Number(out.takeover === true);
      for (const fresh of newTraces) {
        const row = recordTrace(audit, fresh, observed, { adaptivity, sample: adaptivity });
        counts.push(row.futures);
        if (slot.block === "unavoidable") {
          const decision = out.decisionRecord?.parallelFutures?.traceId === fresh.traceId ? out.decisionRecord : null;
          const evidence = observeBoxTrace(fresh, decision);
          boxTraceEvidence.push(evidence);
          if (evidence.perceived && evidence.minimumRisk) saveSample(audit, "unavoidable-fallback", fresh, observed);
        }
      }
      if (commit && trace?.traceId === commit.traceId) {
        const execution = feed.executions.at(-1);
        recordExecution(audit, auditFirstExecution(trace, out, execution, capture()), observed, world.tick);
        const selected = trace.candidates.find((c) => c.id === trace.selectedId);
        endInterval(tS);
        if (execution?.tick === commit.tick && execution.traceId === trace.traceId && selected?.evaluation) {
          executionInterval = {
            startS: tS, horizonEndS: tS + selected.evaluation.horizonS,
            predictedAtS: selected.predictedCollision?.t ?? null,
            untimedStaticImpact: selected.evaluation.hardViolations.includes("static-impact"),
          };
        }
        const { traceId: _traceId, ...entry } = commit;
        commits.push(entry);
        observedCommit = entry;
        if (trace.minimumRisk || trace.unavoidable) {
          minimumRiskCommits++;
          if (firstEgoContactTick === null) preImpactMinimumRiskCommits++;
          if (system === PF && solvableCollisionFree === false) saveSample(audit, "unavoidable-fallback", trace, observed);
        }
        if (system === PF && betrayalOnsetS !== null && commit.tS >= betrayalOnsetS - 1e-6)
          responseTraces.set(entry.tick, trace);
      } else if (commit) {
        recordExecution(audit, { matches: false, discrepancies: ["commit-trace-not-recorded"] }, observed, world.tick);
        const { traceId: _traceId, ...entry } = commit;
        commits.push(entry);
        observedCommit = entry;
      } else if (system === EXISTING && out.replanned && out.decisionRecord) {
        observedCommit = { tick: world.tick, tS, reason: out.replanReason, strategyId: out.decisionRecord.strategyId };
        commits.push(observedCommit);
      } else if (!out.takeover) endInterval(tS);
      betrayal?.record(world, out, observedCommit, capture?.()?.servoDt);
      clock?.observe(feed, world, out, commit, trace);
      const info = stepStandaloneEmergencyScenario(world, out.appliedCommand);
      if (info.egoCollided && firstEgoContactTick === null) firstEgoContactTick = info.tick;
      if (hashes) hashes.push(decisionHash({
        tick: info.tick, traces: newTraces, commit, state: out.fsmState, authority: out.authority, strategy: out.strategyId,
        replan: out.replanReason, applied: out.appliedCommand, x: world.player.x, z: world.player.z, speed: world.player.speed,
      }));
      terminal = info.done;
      ticks++;
    }
  };
  if (controller.isParallelFutures() || betrayal) withExecutionCapture(drive);
  else drive(null);
  endInterval(world.tick * STEP);
  const out = evaluateEmergencyEpisodeOutcome(world);
  const counterfactual = betrayal ? auditBetrayalContinuation(betrayalOnsetS, betrayal.observeContinuations()) : null;
  const observedViolation = betrayal?.firstObservedViolation() ?? null;
  const replan = betrayal ? auditReplanResponsiveness([{ betrayalOnsetS, commits, counterfactual, observedViolation }]).decisions[0] : null;
  const responseTrace = responseTraces.get(replan?.response?.tick);
  if (responseTrace) saveSample(audit, "betrayal-replan", responseTrace, observed);
  return {
    family: slot.family, seed: slot.seed, system, block: slot.block, ticks, completed: out.done === true, doneReason: out.doneReason,
    solvable: options.certification?.solvable ?? out.scenario.solvableCollisionFree,
    collisionFree: out.collisionFree, egoCollisionFree: out.egoCollisionFree,
    egoCollisionCount: out.egoCollisionCount, collisionCount: out.collisionCount,
    secondaryCollision: Boolean(out.secondaryCollision || out.chainReactionTriggered || out.events.some((event) => event.side === "rear")),
    severityProxy: out.severityProxy, safeRecovery: out.safeRecovery, boundaryViolation: out.boundaryViolation,
    minSeparationM: out.minSeparationM, takeoverTicks, illegalTicks, futures: counts, commits,
    predictedVsActual: predictionConfusion(intervals, out),
    ...(replan ? { betrayalOnsetS, ...replan, counterfactual, observedViolation, witness: options.certification } : {}),
    ...(slot.block === "unavoidable" ? { minimumRiskCommits, preImpactMinimumRiskCommits, firstEgoContactTick, boxTraceEvidence,
      certifiedUnavoidable: !options.certification.solvable,
      certification: options.certification, bound: getEmergencyScenarioEvaluationMeta(world).unavoidableBound } : {}),
    ...(hashes ? { hashes, presentation: clock?.summary() ?? null } : {}),
  };
}

// Keep the controller's sensor estimator, scan cadence and mirror-equivariant
// model wrappers; only the audit timeline itself is driven by the scripted human.
function makeObservationController(oracle = false) {
  let latest = null;
  const controller = createIntegratedEmergencyController({
    systemId: PF, liveUiShadow: true, recordTrace: false, oracleMode: oracle, allowGroundTruthOracle: oracle,
    fsmOptions: { enableSafetyLayer: false, forbidGroundTruth: !oracle },
    candidateOverride: {
      ...NoInterventionBaseline,
      decide(ws, context) { latest = context; return NoInterventionBaseline.decide(ws, context); },
    },
  });
  return {
    step(world, human) {
      const out = controller.step(world, human);
      if (!latest || out.estimatedWorldState?.provenance !== (oracle ? ORACLE_SNAPSHOT : LEGAL_SNAPSHOT) || out.legalSensorOnly !== !oracle)
        throw new Error("Decision audit did not receive the requested observation provenance");
      return { ws: out.estimatedWorldState, context: { ...latest, previousStrategyIndex: undefined } };
    },
  };
}

// Laboratory-only clone: directly resample PF at scan cadence with privileged
// estimates on the same standalone plant, without pretending the safety FSM
// admits an oracle in game or comparing unlike actuator arbitration.
function runOracleClone(slot, audit, prior) {
  const world = createStandaloneEmergencyScenario(slot.family, slot.seed);
  const observer = makeObservationController(true);
  const facade = createParallelFuturesCandidate(DEFAULT_ENGINE, {
    futuresPrior: prior,
    // The optional prefix check has no oracle opt-in. Make it unaffordable in
    // this separated clone; full rollout evaluations still see labelled truth.
    config: { costModel: { prefixMs: 2 * PF_DEFAULT_CONFIG.deadlineMs } },
  });
  const futures = [];
  let proposal = null, oraclePlanningTraces = 0, done = false;
  const context = { block: slot.block, job: slot.index, family: slot.family, seed: slot.seed, system: ORACLE };
  while (!done && world.tick < 2400) {
    const human = getEmergencyScenarioHumanCommand(world);
    const { ws, context: plan } = observer.step(world, human);
    if (world.tick % 6 === 0) {
      proposal = facade.decide(ws, plan);
      const trace = proposal.parallelFutures;
      futures.push(recordTrace(audit, trace, context, { oracle: true }).futures);
      oraclePlanningTraces += Number(trace.oracle && trace.provenance === ORACLE_SNAPSHOT && trace.legalSensorOnly === false);
    }
    done = stepStandaloneEmergencyScenario(world, proposal?.intervene ? proposal.command : human).done;
  }
  const o = evaluateEmergencyEpisodeOutcome(world);
  return {
    block: slot.block, episodes: [{
      family: slot.family, seed: slot.seed, system: ORACLE, ticks: world.tick, completed: done,
      solvable: o.scenario.solvableCollisionFree, collisionFree: o.collisionFree, egoCollisionFree: o.egoCollisionFree,
      secondaryCollision: Boolean(o.secondaryCollision || o.chainReactionTriggered || o.events.some((event) => event.side === "rear")),
      safeRecovery: o.safeRecovery, boundaryViolation: o.boundaryViolation, severityProxy: o.severityProxy,
      futures, oraclePlanningTraces, predictedVsActual: predictionConfusion([], o),
    }],
  };
}

export function runDecisionAudit(slot, audit, prior, { warmup = false, latency = false } = {}) {
  const world = slot.family === "peaceful-control" ? createPeacefulControlScenario(slot.seed) : createStandaloneEmergencyScenario(slot.family, slot.seed);
  const integrated = makeObservationController();
  const tightIntegrated = latency || warmup ? null : makeObservationController();
  // Independent recurrent state for each arm, along the same sensor timeline.
  const explorationObservers = tightIntegrated ? [makeObservationController(), makeObservationController()] : [];
  let observedProbabilities = null;
  const measuredPrior = prior && tightIntegrated ? {
    id: prior.id,
    infer(...args) {
      const prediction = prior.infer(...args);
      observedProbabilities = prediction?.probs ? Array.from(prediction.probs) : null;
      return prediction;
    },
  } : prior;
  const learned = createParallelFuturesCandidate(DEFAULT_ENGINE, { futuresPrior: measuredPrior });
  const off = createParallelFuturesCandidate(DEFAULT_ENGINE, { config: { learning: NO_LEARNING } });
  const tightLearned = createParallelFuturesCandidate(DEFAULT_ENGINE, { futuresPrior: measuredPrior, config: TIGHT_CONFIG });
  const tightOff = createParallelFuturesCandidate(DEFAULT_ENGINE, { config: { ...TIGHT_CONFIG, learning: NO_LEARNING } });
  const exploration = createParallelFuturesCandidate(DEFAULT_ENGINE, { futuresPrior: measuredPrior, config: { learning: EXPLORATION_LEARNING } });
  const tightExploration = createParallelFuturesCandidate(DEFAULT_ENGINE, {
    futuresPrior: measuredPrior, config: { ...TIGHT_CONFIG, learning: EXPLORATION_LEARNING },
  });
  const reference = createParallelFuturesCandidate(DEFAULT_ENGINE, { config: REFERENCE_CONFIG });
  const observed = { block: slot.block, job: slot.index, family: slot.family, seed: slot.seed };
  const rl = [], times = [];
  const wanted = slot.quick ? DECISION_AUDIT_TICKS.slice(0, 8) : DECISION_AUDIT_TICKS;
  for (let tick = 0; tick <= wanted.at(-1); tick++) {
    const human = getEmergencyScenarioHumanCommand(world);
    const { ws, context } = integrated.step(world, human);
    const tightCtx = tightIntegrated?.step(world, human).context;
    const [explorationCtx, tightExplorationCtx] = explorationObservers.map((observer) => observer.step(world, human).context);
    if (wanted.includes(tick)) {
      observedProbabilities = null;
      const start = performance.now();
      const onTrace = learned.decide(ws, context).parallelFutures;
      const wallMs = performance.now() - start;
      const fullPrior = observedProbabilities;
      recordTrace(audit, onTrace, { ...observed, system: PF }, { adaptivity: !latency && !warmup, sample: !latency && !warmup });
      if (latency) times.push(wallMs);
      if (tightCtx) {
        const measure = (planner, armContext) => {
          observedProbabilities = null;
          const trace = planner.decide(ws, { ...armContext, residualModel: context.residualModel }).parallelFutures;
          return { trace, probabilities: observedProbabilities };
        };
        const unguided = { ...context, temporalPolicy: null, futuresPrior: null };
        const offTrace = off.decide(ws, unguided).parallelFutures;
        const tightDeployed = measure(tightLearned, tightCtx);
        const tightOffTrace = tightOff.decide(ws, unguided).parallelFutures;
        const refTrace = reference.decide(ws, unguided).parallelFutures;
        const fullExplore = measure(exploration, explorationCtx);
        const tightExplore = measure(tightExploration, tightExplorationCtx);
        for (const [system, trace] of [
          [OFF, offTrace], [TIGHT_ON, tightDeployed.trace], [TIGHT_OFF, tightOffTrace], ["unassisted-default-reference", refTrace],
          ["exploration-only", fullExplore.trace], ["exploration-only-tight-4", tightExplore.trace],
        ])
          recordTrace(audit, trace, { ...observed, system });
        const [fullOff, tightWithout] = [offTrace, tightOffTrace].map((trace) => auditReferenceAgreement(trace, refTrace));
        const riskOnly = (trace) => trace.candidates.every((candidate) => candidate.status !== "evaluated" ||
          (candidate.evaluation?.scoreParts?.prior === 0 && candidate.evaluation?.scoreParts?.value === 0));
        const priorEvidence = ({ trace, probabilities }) => ({
          rl: trace.rl, probabilities, selectionTerms: trace.selectionContext?.selectionTerms, riskOnly: riskOnly(trace),
        });
        const pair = (full, tight) => {
          const [fullOn, tightOn] = [full.trace, tight.trace].map((trace) => auditReferenceAgreement(trace, refTrace));
          return {
            referenceFutures: refTrace.budget.used.futures,
            referenceWorkBudgetExhausted: refTrace.budget.stopReason === "work-budget-exhausted" || !refTrace.timing.deadlineMet,
            firstOn: fullOn.firstEvaluation, firstOff: fullOff.firstEvaluation,
            fullOnAgrees: fullOn.agrees, fullOffAgrees: fullOff.agrees, tightOnAgrees: tightOn.agrees, tightOffAgrees: tightWithout.agrees,
            fullOnExact: fullOn.exactProgram, fullOffExact: fullOff.exactProgram, tightOnExact: tightOn.exactProgram, tightOffExact: tightWithout.exactProgram,
            fullOnRegret: fullOn.regret, fullOffRegret: fullOff.regret, tightOnRegret: tightOn.regret, tightOffRegret: tightWithout.regret,
            onPriors: [priorEvidence(full), priorEvidence(tight)], offPriors: [offTrace.rl, tightOffTrace.rl],
          };
        };
        rl.push({
          deployed: pair({ trace: onTrace, probabilities: fullPrior }, tightDeployed),
          explorationOnly: pair(fullExplore, tightExplore),
          unassistedRiskOnly: [offTrace, tightOffTrace, refTrace].every(riskOnly),
        });
      }
    }
    if (stepStandaloneEmergencyScenario(world, human).done) break;
  }
  return { block: slot.block, rl, times };
}

function runLeakage(slot, audit, prior) {
  const built = createEmergencyScenarioPlan(slot.family, slot.seed);
  const start = (mutation) => {
    const meta = mutation === "scenario-id" ? { ...built.meta, familyId: "unobservable-family-placeholder", variantId: "unobservable-variant-label" } : built.meta;
    const world = createStandaloneEmergencyScenarioFromPlan({ plan: built.plan, meta }, { horizonS: 4.5 });
    if (mutation === "scenario-id") {
      world.scenarioId = meta.variantId;
      world.scenarioFamily = meta.familyId;
    }
    if (mutation === "hidden-actor") {
      world.actors.push({
        id: "pf-probe-unobserved", type: "vehicle", x: world.player.x + 250, z: world.player.z - 250,
        heading: 0, width: 2.0, length: 4.8, speed: 0, vx: 0, vz: 0,
      });
    }
    const guard = watchActorReads(world);
    const hashes = [];
    const candidate = createParallelFuturesCandidate(DEFAULT_ENGINE, { futuresPrior: prior });
    const controller = createIntegratedEmergencyController({
      systemId: PF, recordTrace: false,
      candidateOverride: {
        ...candidate,
        decide(ws, context) {
          const out = guard.duringPlanning(() => candidate.decide(ws, context));
          hashes.push(decisionHash(out.parallelFutures));
          recordTrace(audit, out.parallelFutures, { block: slot.block, job: slot.index, family: slot.family, seed: slot.seed, mutation });
          return out;
        },
      },
    });
    const sensorHash = createHash("sha256");
    try {
      let done = false;
      while (!done) {
        if (world.tick % 6 === 0) sensorHash.update(decisionJson(world.sensorScan));
        const out = controller.step(world, getEmergencyScenarioHumanCommand(world));
        done = stepStandaloneEmergencyScenario(world, out.appliedCommand).done;
      }
    } finally { guard.restore(); }
    return { hashes, scanHash: sensorHash.digest("hex"), readsByProperty: guard.readsByProperty, reads: guard.reads };
  };
  const plain = start("plain"), labels = start("scenario-id"), hidden = start("hidden-actor");
  const probe = { plain, labels, hidden };
  return { family: slot.family, seed: slot.seed, ...probe, ...auditLeakage([probe]) };
}

function runSiege(slot, audit) {
  function arm(enabled) {
    const world = new World({
      seed: slot.seed, cityVersion: 5, densityProfile: METRO_DENSE_CITY, terrainProfile: CITY_FLYOVER_PROFILE,
      cityIntegrity: "city-integrity-v1", pedestrianRealism: NATURAL_CROWD_PROFILE, safeSpaceProfile: SAFE_SPACE_PROFILE,
      traffic: 28, pedestrians: 32, ...(enabled ? { emergencyIntelligenceProfile: EMERGENCY_INTELLIGENCE_VERSION } : {}),
    }, "metro");
    if (enabled) {
      world.config.emergencyPassiveSystemId = PF;
      world.config.emergencyPursuitProtection = true;
    }
    const survive = stageAiSurviveEncirclement(world, { seed: slot.seed, scenario: slot.family });
    world.command({ type: "pursuit-driver-physics", active: true });
    const initialTick = world.tick;
    let protectionTicks = 0, takeovers = 0, previousOut = null, previousTraceSerial = 0, ticks = 0, lastCommit = null;
    const drive = (capture) => {
      for (; ticks < slot.siegeMaxTicks && world.pursuit?.phase === "running"; ticks++) {
        const steer = ticks < 18 || ticks >= 108 ? 0 : ticks < 72 ? 0.18 : -0.18;
        world.command({ type: "pursuit-drive", action: { steer, throttle: 1, brake: 0, gear: 1 } }, false);
        world.step();
        if (!enabled) continue;
        const session = getLiveEmergencySession(world), step = session?.lastStepOut;
        if (!step || step === previousOut || session.systemId !== PF) continue;
        previousOut = step;
        protectionTicks++;
        takeovers += Number(step.takeover === true);
        const feed = session.controller.getParallelFuturesFeed();
        const context = { block: slot.block, job: slot.index, family: slot.family, seed: slot.seed, system: PF };
        if (feed.traceSerial > previousTraceSerial) {
          for (const trace of feed.traces.slice(previousTraceSerial - feed.traceSerial))
            recordTrace(audit, trace, context, { adaptivity: true, sample: true });
          previousTraceSerial = feed.traceSerial;
        }
        const commit = step.parallelFutures?.commit;
        if (commit && commit.traceId !== lastCommit && feed.lastTrace?.traceId === commit.traceId) {
          lastCommit = commit.traceId;
          recordExecution(audit, auditFirstExecution(feed.lastTrace, step, feed.executions.at(-1), capture()), context, commit.tick);
        }
      }
    };
    if (enabled) withExecutionCapture(drive);
    else drive(null);
    evaluateAiSurviveProgress(world, survive);
    return {
      completed: ticks > 0 && world.tick - initialTick === ticks &&
        (world.pursuit?.phase !== "running" || ticks === slot.siegeMaxTicks),
      ticks, advancedTicks: world.tick - initialTick, phase: world.pursuit?.phase, manualMode: world.mode === "manual",
      egoCollisions: world.pursuit.metrics.collisions, cleanBreakout: survive.cleanBreakout,
      protectionTicks, takeovers, planningTraces: previousTraceSerial, passiveSystemObserved: getLiveEmergencySession(world)?.systemId ?? null,
    };
  }
  return { family: slot.family, seed: slot.seed, human: arm(false), protected: arm(true) };
}

export function runBenchmarkJob(slot, audit, prior) {
  if (slot.block === "decision-audit") return runDecisionAudit(slot, audit, prior);
  if (slot.block === "leakage") return { block: slot.block, leakage: runLeakage(slot, audit, prior) };
  if (slot.block === "siege") return { block: slot.block, siege: runSiege(slot, audit) };
  if (slot.block === "oracle") return runOracleClone(slot, audit, prior);
  if (slot.block === "fairness") {
    const plain = runEpisode(createStandaloneEmergencyScenario(slot.family, slot.seed), slot, PF, audit, { hashes: true });
    const presented = runEpisode(createStandaloneEmergencyScenario(slot.family, slot.seed), slot, PF, audit, { hashes: true, presentation: true });
    const majorCommits = plain.commits.filter((c) => c.major).length;
    const equal = auditFairness(plain.hashes, presented.hashes);
    return { block: slot.block, fairness: {
      family: slot.family, seed: slot.seed, identical: plain.completed && presented.completed && equal.passed,
      majorCommits, firstMismatch: equal.firstMismatch, ticks: plain.ticks, plainHash: decisionHash(plain.hashes), presentationHash: decisionHash(presented.hashes),
      ...presented.presentation,
    } };
  }
  const instantiate = slot.block === "betrayal" ? () => createParallelFuturesBetrayalScenario(slot.family, slot.seed)
    : slot.block === "unavoidable" ? () => createParallelFuturesBoxInScenario(slot.seed)
      : () => createStandaloneEmergencyScenario(slot.family, slot.seed);
  const certification = slot.block === "betrayal" ? certifyParallelFuturesBetrayal(instantiate())
    : slot.block === "unavoidable" ? certifyEmergencyScenarioSolvability(instantiate(), { dt: STEP }) : null;
  return {
    block: slot.block,
    episodes: slot.systems.map((system) => runEpisode(instantiate(), slot, system, audit, { certification, fixedFutures: slot.fixedFutures })),
  };
}
