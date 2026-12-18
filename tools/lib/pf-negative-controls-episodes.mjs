import { STEP } from "../../src/core/config.js";
import {
  createStandaloneEmergencyScenario, evaluateEmergencyEpisodeOutcome, getEmergencyScenarioEvaluationMeta,
  getEmergencyScenarioHumanCommand, stepStandaloneEmergencyScenario,
} from "../../src/core/emergency-scenario-library.js";
import { createParallelFuturesBetrayalScenario } from "../../src/core/parallel-futures-scenarios.js";
import { integrateVehicle, seedVehicleMotion } from "../../src/core/vehicle.js";
import {
  NoInterventionBaseline, computeEmergencyStrategyCommand, createStrategyContext,
} from "../../src/reinforcement/emergency-decision-candidates.js";
import { OBSERVATION_PROVENANCE } from "../../src/reinforcement/emergency-contracts.js";
import { createIntegratedEmergencyController } from "../../src/reinforcement/emergency-integrated-controller.js";
import { createFuturesEvaluator } from "../../src/reinforcement/parallel-futures-core.js";
import { PF_DEFAULT_ENGINE_ID, resolvePfEngine } from "../../src/reinforcement/parallel-futures-engines.js";
import { createParallelFuturesCandidate } from "../../src/reinforcement/parallel-futures.js";
import { createParallelFuturesDirector } from "../../src/render/parallel-futures-director.js";
import { auditBetrayalContinuation, decisionHash } from "./pf-benchmark-audits.mjs";
import { withExecutionCapture } from "./pf-benchmark-auditors.mjs";
import { createBetrayalRecorder } from "./pf-benchmark-betrayal.mjs";
import { PF } from "./pf-benchmark-report.mjs";

export const DEFAULT_ENGINE = resolvePfEngine(PF_DEFAULT_ENGINE_ID);

// Use the benchmark's legal observation path while the scripted driver moves the plant.
export function makeObservationController() {
  let latestContext = null;
  const controller = createIntegratedEmergencyController({
    systemId: PF, liveUiShadow: true, recordTrace: false,
    fsmOptions: { enableSafetyLayer: false, forbidGroundTruth: true },
    candidateOverride: {
      ...NoInterventionBaseline,
      decide(ws, context) {
        latestContext = context;
        return NoInterventionBaseline.decide(ws, context);
      },
    },
  });
  return {
    step(world, human) {
      const { estimatedWorldState: ws, legalSensorOnly } = controller.step(world, human);
      if (!latestContext || ws?.provenance !== OBSERVATION_PROVENANCE.ESTIMATED_WORLD_STATE || legalSensorOnly !== true) {
        throw new Error("Negative control did not receive legal benchmark observations.");
      }
      return { ws, context: { ...latestContext, previousStrategyIndex: undefined } };
    },
  };
}

export function runFairnessArm({ family, seed, prior, mode, extraBudget }) {
  const world = createStandaloneEmergencyScenario(family, seed);
  const director = createParallelFuturesDirector({ reducedMotion: false });
  director.setMode(mode);
  let feed;
  const onTrace = (trace) => feed.onTrace(trace);
  const normal = createParallelFuturesCandidate(DEFAULT_ENGINE, { futuresPrior: prior, onTrace });
  const boosted = createParallelFuturesCandidate(DEFAULT_ENGINE, {
    futuresPrior: prior, onTrace,
    config: {
      deadlineMs: 100,
      budgets: Object.fromEntries(["simple", "moderate", "complex", "extreme"]
        .map((level) => [level, { min: 30, initial: 30, max: 30 }])),
    },
  });
  let pendingPresentationMs = null, majorTick = null, nextDecision = null;
  const controller = createIntegratedEmergencyController({
    systemId: PF, recordTrace: false,
    candidateOverride: {
      ...normal,
      decide(ws, context) {
        // Advance only the wall clock for the same scheduled planning call in all arms.
        // The extra-budget arm wrongly treats the wall-clock pause as permission for more work.
        const presenting = pendingPresentationMs !== null;
        const scale = presenting ? director.timeScale(pendingPresentationMs + 600) : 1;
        const frozen = director.isFrozen();
        const out = (extraBudget && frozen ? boosted : normal).decide(ws, context);
        if (presenting) {
          const { budget, timing } = out.parallelFutures;
          nextDecision = { tick: world.tick, scale, frozen, futures: budget.used.futures, modeledMs: timing.modeledLatencyMs };
          director.timeScale(pendingPresentationMs + 10_000);
          pendingPresentationMs = null;
        }
        return out;
      },
    },
  });
  feed = controller.getParallelFuturesFeed();

  const hashes = [];
  let completed = false;
  while (!completed && world.tick < 2400) {
    const before = feed.traceSerial;
    const out = controller.step(world, getEmergencyScenarioHumanCommand(world));
    const traces = feed.traceSerial > before ? feed.traces.slice(before - feed.traceSerial) : [];
    const commit = out.parallelFutures?.commit ?? null;
    if (commit?.major && majorTick === null) {
      majorTick = world.tick;
      pendingPresentationMs = majorTick * STEP * 1000;
      director.observe({
        active: true, emergencyId: "negative-control-fairness", tick: world.tick,
        majorEvents: [{
          traceId: commit.traceId, tick: commit.tick, reason: commit.majorReason, kind: "long", trace: feed.lastTrace,
        }],
      }, pendingPresentationMs);
    }
    const step = stepStandaloneEmergencyScenario(world, out.appliedCommand);
    completed = step.done;
    hashes.push(decisionHash({
      tick: step.tick, traces, commit, state: out.fsmState, authority: out.authority, strategy: out.strategyId,
      replan: out.replanReason, applied: out.appliedCommand, x: world.player.x, z: world.player.z, speed: world.player.speed,
    }));
  }
  return { hashes, completed, ticks: world.tick, majorTick, nextDecision };
}

function commandTape(out, servoDt) {
  const { estimatedWorldState: ws, decisionRecord: { rollout, activePlan } } = out;
  const { ego } = ws;
  const probe = {
    x: ego.x, z: ego.z, heading: ego.heading, speed: ego.speed, steer: ego.steerRad, maxSpeed: ego.maxSpeedMps,
    spec: ego.spec, width: ego.width, length: ego.length, type: "vehicle",
  };
  seedVehicleMotion(probe);
  const strategy = rollout.strategyDef;
  const context = createStrategyContext(ws, strategy, { params: rollout.params });
  computeEmergencyStrategyCommand(strategy, context, probe, servoDt, 0);
  const commands = [{ ...out.appliedCommand }];
  integrateVehicle(probe, out.appliedCommand, STEP, probe);
  for (let n = 1; n < Math.round(activePlan.horizonS / STEP); n++) {
    const cmd = computeEmergencyStrategyCommand(strategy, context, probe, STEP, n * STEP);
    commands.push({ ...cmd });
    integrateVehicle(probe, cmd, STEP, probe);
  }
  return commands;
}

export function runOpenLoopBetrayal(family, seed) {
  const world = createParallelFuturesBetrayalScenario(family, seed);
  const meta = getEmergencyScenarioEvaluationMeta(world);
  const controller = createIntegratedEmergencyController({ systemId: PF, recordTrace: false });
  const observer = makeObservationController();
  let observation = observer.step(world, getEmergencyScenarioHumanCommand(world));
  const recorder = createBetrayalRecorder(family, seed, meta, createFuturesEvaluator(observation.ws, observation.context).evalOptions);
  const commits = [];
  let completed = false, first = null;
  withExecutionCapture((capture) => {
    while (!completed && world.tick < 2400) {
      const human = getEmergencyScenarioHumanCommand(world);
      if (world.tick > 0) observation = observer.step(world, human);
      recorder.captureOnset(world);
      let out, commit = null;
      if (!first) {
        out = controller.step(world, human);
        commit = out.parallelFutures?.commit ?? null;
        if (commit) {
          commits.push(commit);
          first = { tick: commit.tick, strategyId: commit.strategyId, decisionRecord: out.decisionRecord,
            commands: commandTape(out, capture()?.servoDt ?? STEP) };
        }
      } else {
        // Live estimates continue for the auditor, not for the latched program.
        const index = Math.min(world.tick - first.tick, first.commands.length - 1);
        out = {
          appliedCommand: first.commands[index], estimatedWorldState: observation.ws, decisionRecord: first.decisionRecord,
          attribution: { decisionModelSelected: first.strategyId },
        };
      }
      recorder.record(world, out, commit, capture()?.servoDt);
      completed = stepStandaloneEmergencyScenario(world, out.appliedCommand).done;
    }
  });
  return {
    completed, commits, ticks: world.tick, recordedCommands: first?.commands.length ?? 0,
    egoCollisionCount: evaluateEmergencyEpisodeOutcome(world).egoCollisionCount,
    planningTraces: controller.getParallelFuturesFeed().traceSerial,
    betrayalOnsetS: meta.betrayalOnsetS, observedViolation: recorder.firstObservedViolation(),
    counterfactual: auditBetrayalContinuation(meta.betrayalOnsetS, recorder.observeContinuations()),
  };
}
