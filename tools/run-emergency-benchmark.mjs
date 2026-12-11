import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import os from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { Worker, isMainThread, parentPort, workerData } from "node:worker_threads";

import {
  EMERGENCY_SURVIVE_SCENARIO_IDS,
  createPeacefulControlScenario,
  createStandaloneEmergencyScenario,
  evaluateEmergencyEpisodeOutcome,
  getEmergencyScenarioHumanCommand,
  stepStandaloneEmergencyScenario,
} from "../src/core/emergency-scenario-library.js";
import {
  ABLATION_CONFIG_IDS,
  BENCHMARK_SYSTEM_IDS,
  DECISION_CANDIDATE_ARCHITECTURES,
  EMERGENCY_SCENARIO_FAMILY_IDS,
  OBSERVATION_PROVENANCE,
} from "../src/reinforcement/emergency-contracts.js";
import {
  createIntegratedEmergencyController,
  setDefaultEmergencyModels,
} from "../src/reinforcement/emergency-integrated-controller.js";
import { EmergencyTemporalActorCritic } from "../src/reinforcement/emergency-temporal-ppo.js";
import {
  LearnedResidualWorldModel,
  createSensorWorldEstimator,
  createSyntheticWorldModelEpisodes,
  evaluateWorldModelPredictionAccuracy,
} from "../src/reinforcement/emergency-world-state.js";
import {
  TemporalObservationWindow,
  decideEmergencyStrategy,
  rolloutCandidateStrategy,
} from "../src/reinforcement/emergency-decision-candidates.js";
import { RECOVERY_STRATEGY_CATALOG } from "../src/reinforcement/emergency-contracts.js";
import { PursuitScanner } from "../src/signal_processing/pursuit-scanner.js";

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
const ROOT = resolve(__dirname, "..");
const OUTPUT_DIR = process.env.PROVE_IT_OUTPUT_DIR
  ? resolve(process.env.PROVE_IT_OUTPUT_DIR)
  : resolve(ROOT, ".runtime-proof", "emergency-decision-intelligence-v1-170202e6", "benchmark");

if (isMainThread) {
  mkdirSync(OUTPUT_DIR, { recursive: true });
}

const ppo = EmergencyTemporalActorCritic.fromJSON(
  JSON.parse(readFileSync(resolve(ROOT, "public/threejs/emergency-intervention-ppo-v1.json"), "utf8")),
);
const wm = LearnedResidualWorldModel.fromJSON(
  JSON.parse(readFileSync(resolve(ROOT, "public/threejs/emergency-world-model-v1.json"), "utf8")),
);
setDefaultEmergencyModels({ temporalPolicy: ppo, residualWorldModel: wm });

const SEEDS_PER_FAMILY = Number.parseInt(process.env.BENCH_SEEDS_PER_FAMILY ?? "6", 10);
const BASE_VAL_SEED = 51001;
const PEACEFUL_SEEDS = [58001, 58002, 58003, 58004, 58005, 58006, 58007, 58008];

const round = (v, d = 4) => (Number.isFinite(v) ? Number(v.toFixed(d)) : null);
const mean = (arr) => (arr.length ? arr.reduce((s, x) => s + x, 0) / arr.length : 0);

const OBSERVATION_REPORT = Object.freeze({
  "no-intervention": {
    provenance: "none",
    inputs: "Human driver steering/speed command only; zero autonomous sensing",
  },
  "reactive-aeb": {
    provenance: OBSERVATION_PROVENANCE.SENSOR_DERIVED,
    inputs: "Forward corridor range & closing TTC (< 1.9 s reactive full brake)",
  },
  "reactive-steer-brake": {
    provenance: OBSERVATION_PROVENANCE.SENSOR_DERIVED,
    inputs: "Forward TTC (< 2.2 s) + immediate left/right ray clearance without multi-step rollout",
  },
  "existing-yarab-baseline": {
    provenance: OBSERVATION_PROVENANCE.SENSOR_DERIVED,
    inputs: "36-feature RecognizedEnvironment + TacticalDecisionEnsemble v1 (sensor-only mode, no oracle)",
  },
  "temporal-model-free-rl": {
    provenance: OBSERVATION_PROVENANCE.ESTIMATED_WORLD_STATE,
    inputs: "4-frame x 48-feature temporal observation stack + 32-unit GRU recurrent state (direct policy output)",
  },
  "selected-multistep-decision-model": {
    provenance: OBSERVATION_PROVENANCE.ESTIMATED_WORLD_STATE,
    inputs:
      "Fused 72-ray + 104 m range tracks, covariance Kalman filter, occlusion shadow zones, optional front-camera tracks, Temporal RL priors/critic, Learned Residual World Model, 15-strategy 2.4 s receding-horizon planner, 8-state FSM, and independent safety layer",
  },
});

function runSingleEpisode(scenarioId, seed, systemId, isPeaceful = false, controllerOpts = {}) {
  const epStart = performance.now();
  const world = isPeaceful
    ? createPeacefulControlScenario(seed)
    : createStandaloneEmergencyScenario(scenarioId, seed);
  const ctrl = createIntegratedEmergencyController({
    systemId,
    recordTrace: false,
    ...controllerOpts,
  });

  let firstDangerDetectS = null;
  let takeoverOccurred = false;
  let oracleLeakFlag = false;
  const latenciesMs = [];

  while (!evaluateEmergencyEpisodeOutcome(world).done) {
    const hCmd = getEmergencyScenarioHumanCommand(world);
    const stepOut = ctrl.step(world, hCmd);
    latenciesMs.push(stepOut.decisionLatencyMs ?? 0);
    if (stepOut.legalSensorOnly === false) {
      oracleLeakFlag = true;
    }
    if (
      firstDangerDetectS === null &&
      stepOut.fsmState &&
      stepOut.fsmState !== "MANUAL_DRIVING"
    ) {
      firstDangerDetectS = world.timeS;
    }
    if (stepOut.takeover) {
      takeoverOccurred = true;
    }
    stepStandaloneEmergencyScenario(world, stepOut.appliedCommand);
  }

  const out = evaluateEmergencyEpisodeOutcome(world);
  const runtimeMs = performance.now() - epStart;
  const inducedSecondary =
    Boolean(out.secondaryCollision) ||
    out.events.some((e) => e.side === "rear") ||
    Boolean(out.chainReactionTriggered);

  return {
    scenarioId,
    seed,
    isPeaceful,
    solvable: out.scenario?.solvableCollisionFree !== false,
    collisionFree: Boolean(out.collisionFree),
    egoCollisionFree: Boolean(out.egoCollisionFree),
    secondaryCollision: inducedSecondary,
    severityProxy: out.severityProxy ?? 0,
    minSeparationM: Number.isFinite(out.minSeparationM) ? out.minSeparationM : 0,
    safeRecovery: Boolean(out.safeRecovery),
    stabilityScore: out.stabilityScore ?? 0,
    boundaryViolation: Boolean(out.boundaryViolation),
    unnecessaryIntervention: isPeaceful && takeoverOccurred,
    takeoverOccurred,
    dangerDetectionTimeS: firstDangerDetectS,
    recoveryTimeS: out.recoveryTimeS,
    meanDecisionLatencyMs: mean(latenciesMs),
    runtimeEpisodeMs: runtimeMs,
    oracleLeakFlag,
    attribution: ctrl.getAttributionSummary?.() ?? null,
  };
}

function summarizeSystemRuns(systemId, emergencyRuns, peacefulRuns) {
  const solvableRuns = emergencyRuns.filter((r) => r.solvable);
  const unavoidableRuns = emergencyRuns.filter((r) => !r.solvable);
  const detectTimes = emergencyRuns
    .map((r) => r.dangerDetectionTimeS)
    .filter((x) => Number.isFinite(x));
  const recTimes = emergencyRuns
    .map((r) => r.recoveryTimeS)
    .filter((x) => Number.isFinite(x));

  const perFamily = {};
  for (const fam of EMERGENCY_SURVIVE_SCENARIO_IDS) {
    const sub = emergencyRuns.filter((r) => r.scenarioId === fam);
    if (!sub.length) continue;
    perFamily[fam] = {
      episodes: sub.length,
      collisionFreeRate: round(mean(sub.map((r) => (r.collisionFree ? 1 : 0)))),
      egoCollisionFreeRate: round(mean(sub.map((r) => (r.egoCollisionFree ? 1 : 0)))),
      secondaryCollisionRate: round(mean(sub.map((r) => (r.secondaryCollision ? 1 : 0)))),
      meanSeverityProxy: round(mean(sub.map((r) => r.severityProxy)), 2),
      meanMinSeparationM: round(mean(sub.map((r) => r.minSeparationM)), 3),
      safeRecoveryRate: round(mean(sub.map((r) => (r.safeRecovery ? 1 : 0)))),
      meanStabilityScore: round(mean(sub.map((r) => r.stabilityScore)), 3),
      boundaryViolationRate: round(mean(sub.map((r) => (r.boundaryViolation ? 1 : 0)))),
    };
  }

  return {
    systemId,
    observationSpec: OBSERVATION_REPORT[systemId] ?? {
      provenance: OBSERVATION_PROVENANCE.ESTIMATED_WORLD_STATE,
    },
    totalEmergencyEpisodes: emergencyRuns.length,
    solvableEpisodes: solvableRuns.length,
    unavoidableEpisodes: unavoidableRuns.length,
    peacefulControlEpisodes: peacefulRuns.length,
    aggregate: {
      collisionFreeRate: round(mean(emergencyRuns.map((r) => (r.collisionFree ? 1 : 0)))),
      collisionFreeRateSolvable: round(mean(solvableRuns.map((r) => (r.collisionFree ? 1 : 0)))),
      egoCollisionFreeRate: round(mean(emergencyRuns.map((r) => (r.egoCollisionFree ? 1 : 0)))),
      secondaryCollisionRate: round(mean(emergencyRuns.map((r) => (r.secondaryCollision ? 1 : 0)))),
      meanSeverityProxy: round(mean(emergencyRuns.map((r) => r.severityProxy)), 2),
      unavoidableMeanSeverityProxy: unavoidableRuns.length
        ? round(mean(unavoidableRuns.map((r) => r.severityProxy)), 2)
        : null,
      meanMinSeparationM: round(mean(emergencyRuns.map((r) => r.minSeparationM)), 3),
      safeRecoveryRate: round(mean(emergencyRuns.map((r) => (r.safeRecovery ? 1 : 0)))),
      meanStabilityScore: round(mean(emergencyRuns.map((r) => r.stabilityScore)), 3),
      boundaryViolationRate: round(mean(emergencyRuns.map((r) => (r.boundaryViolation ? 1 : 0)))),
      unnecessaryInterventionRate: round(
        mean(peacefulRuns.map((r) => (r.unnecessaryIntervention ? 1 : 0))),
      ),
      meanDangerDetectionTimeS: detectTimes.length ? round(mean(detectTimes), 3) : null,
      meanRecoveryTimeS: recTimes.length ? round(mean(recTimes), 3) : null,
      meanDecisionLatencyMs: round(mean(emergencyRuns.map((r) => r.meanDecisionLatencyMs)), 3),
      meanRuntimeEpisodeMs: round(mean(emergencyRuns.map((r) => r.runtimeEpisodeMs)), 2),
    },
    perFamily,
    anyOracleLeak: emergencyRuns.some((r) => r.oracleLeakFlag) || peacefulRuns.some((r) => r.oracleLeakFlag),
  };
}

// ---------------------------------------------------------------------------
// Parallel Worker Execution Pool (100% deterministic per-job seed & config)
// ---------------------------------------------------------------------------
if (!isMainThread) {
  const results = workerData.jobs.map((job) => ({
    jobIndex: job.jobIndex,
    result: runSingleEpisode(
      job.scenarioId,
      job.seed,
      job.systemId,
      job.isPeaceful,
      job.controllerOpts ?? {},
    ),
  }));
  parentPort.postMessage(results);
  process.exit(0);
}

async function executeEpisodeJobsParallel(jobs) {
  const numWorkers = Math.min(8, Math.max(2, os.availableParallelism ? os.availableParallelism() : 4));
  const buckets = Array.from({ length: numWorkers }, () => []);
  jobs.forEach((job, idx) => {
    buckets[idx % numWorkers].push({ ...job, jobIndex: idx });
  });
  const ordered = new Array(jobs.length);
  await Promise.all(
    buckets
      .filter((b) => b.length > 0)
      .map(
        (bucket) =>
          new Promise((res, rej) => {
            const w = new Worker(__filename, { workerData: { jobs: bucket } });
            w.on("message", (items) => {
              for (const item of items) ordered[item.jobIndex] = item.result;
              res();
            });
            w.on("error", rej);
            w.on("exit", (code) => {
              if (code !== 0) rej(new Error(`Benchmark worker exited with code ${code}`));
            });
          }),
      ),
  );
  return ordered;
}

const candidateShootoutFamilies = [
  "al-warraq-prevent-chain-reaction",
  "al-warraq-multi-threat",
  "front-and-rear-squeeze",
  "sudden-ghorz-cut-in",
  "rapidly-closing-gap",
  "occluded-pedestrian-emergence",
  "sensor-dropout-uncertainty",
  "unavoidable-minimum-risk",
];
const candidateIds = Object.values(DECISION_CANDIDATE_ARCHITECTURES);

const allJobs = [];
for (const sysId of BENCHMARK_SYSTEM_IDS) {
  for (const scenId of EMERGENCY_SURVIVE_SCENARIO_IDS) {
    for (let k = 0; k < SEEDS_PER_FAMILY; k++) {
      allJobs.push({ group: "bench-emg", key: sysId, scenarioId: scenId, seed: BASE_VAL_SEED + k, systemId: sysId, isPeaceful: false });
    }
  }
  for (const seed of PEACEFUL_SEEDS) {
    allJobs.push({ group: "bench-peace", key: sysId, scenarioId: "peaceful-control", seed, systemId: sysId, isPeaceful: true });
  }
}
for (const candId of candidateIds) {
  for (const scenId of candidateShootoutFamilies) {
    for (let k = 0; k < SEEDS_PER_FAMILY; k++) {
      allJobs.push({
        group: "shootout",
        key: candId,
        scenarioId: scenId,
        seed: BASE_VAL_SEED + 200 + k,
        systemId: candId,
        isPeaceful: false,
        controllerOpts: { useFsm: true, useSafetyLayer: true },
      });
    }
  }
}
for (const ablId of ABLATION_CONFIG_IDS) {
  for (const scenId of candidateShootoutFamilies) {
    for (let k = 0; k < SEEDS_PER_FAMILY; k++) {
      allJobs.push({ group: "ablation-emg", key: ablId, scenarioId: scenId, seed: BASE_VAL_SEED + 400 + k, systemId: ablId, isPeaceful: false });
    }
  }
  for (const seed of PEACEFUL_SEEDS.slice(0, 6)) {
    allJobs.push({ group: "ablation-peace", key: ablId, scenarioId: "peaceful-control", seed, systemId: ablId, isPeaceful: true });
  }
}

const allResults = await executeEpisodeJobsParallel(allJobs);

// 1. End-to-End 6-System Emergency Survival Benchmark
const systemSummaries = {};
let runtimeOracleLeakage = false;
for (const sysId of BENCHMARK_SYSTEM_IDS) {
  const emergencyRuns = [];
  const peacefulRuns = [];
  for (let i = 0; i < allJobs.length; i++) {
    if (allJobs[i].key !== sysId) continue;
    if (allJobs[i].group === "bench-emg") emergencyRuns.push(allResults[i]);
    else if (allJobs[i].group === "bench-peace") peacefulRuns.push(allResults[i]);
  }
  const summary = summarizeSystemRuns(sysId, emergencyRuns, peacefulRuns);
  if (summary.anyOracleLeak) runtimeOracleLeakage = true;
  systemSummaries[sysId] = summary;
}

// 2. Shared-Observation Comparison & Candidate A-E Decision Shootout
const candidateShootout = {};
for (const candId of candidateIds) {
  const runs = [];
  for (let i = 0; i < allJobs.length; i++) {
    if (allJobs[i].group === "shootout" && allJobs[i].key === candId) runs.push(allResults[i]);
  }
  candidateShootout[candId] = {
    episodes: runs.length,
    sharedObservationSchema: "EstimatedWorldState (48-dim + fused tracks + occlusion zones)",
    collisionFreeRate: round(mean(runs.map((r) => (r.collisionFree ? 1 : 0)))),
    egoCollisionFreeRate: round(mean(runs.map((r) => (r.egoCollisionFree ? 1 : 0)))),
    secondaryCollisionRate: round(mean(runs.map((r) => (r.secondaryCollision ? 1 : 0)))),
    meanSeverityProxy: round(mean(runs.map((r) => r.severityProxy)), 2),
    safeRecoveryRate: round(mean(runs.map((r) => (r.safeRecovery ? 1 : 0)))),
    meanDecisionLatencyMs: round(mean(runs.map((r) => r.meanDecisionLatencyMs)), 3),
  };
}

// 2b. Strict Identical-Stream Open-Loop Replay Shootout (byte-identical EstimatedWorldState stream across Candidates A-E)
function runIdenticalStreamCandidateReplay() {
  const stats = Object.fromEntries(
    candidateIds.map((id) => [
      id,
      { frames: 0, accepted: 0, collisionFreeRollout: 0, riskSum: 0, harmSum: 0, latMsSum: 0 },
    ]),
  );
  let evaluatedFrames = 0;
  let streamDivergenceCount = 0;
  const sampleTicks = new Set([24, 48, 72, 96]);

  for (const scenId of candidateShootoutFamilies) {
    for (let k = 0; k < SEEDS_PER_FAMILY; k++) {
      const seed = BASE_VAL_SEED + 200 + k;
      const world = createStandaloneEmergencyScenario(scenId, seed);
      const scanner = new PursuitScanner({ flexibleCadence: true, egoCompensated: true });
      const estimator = createSensorWorldEstimator();
      const baseWindow = new TemporalObservationWindow();
      const legalProxy = {
        tick: 0,
        mode: "manual",
        player: world.player,
        drivingRoads: world.drivingRoads ?? [],
        district: world.district ?? { drivingRoads: world.drivingRoads ?? [] },
        statics: [],
        staticObstacles: [],
        terrain: world.terrain ?? null,
        visualState: null,
        visualDecision: null,
        sensorConditions: null,
        input: { steer: 0, targetSpeed: world.player.speed, brake: 0, throttle: 0.5 },
      };

      for (let tick = 0; tick <= 96; tick++) {
        const outNow = evaluateEmergencyEpisodeOutcome(world);
        if (outNow?.done) break;
        const scan = tick % 6 === 0 ? scanner.sample(world) : null;
        const humanCmd = getEmergencyScenarioHumanCommand(world) ?? { steer: 0, targetSpeed: world.player.speed };
        legalProxy.tick = world.tick ?? tick;
        legalProxy.player = world.player;
        legalProxy.input = { steer: humanCmd.steer ?? 0, targetSpeed: humanCmd.targetSpeed ?? world.player.speed, brake: 0, throttle: 0.5 };
        const ws = estimator.estimate(legalProxy, scan ? { scan } : {});
        if (tick % 6 === 0) baseWindow.push(ws.observationVector, tick);

        if (sampleTicks.has(tick) && (ws.hazards?.emergingHazardScore ?? 0) >= 0.18) {
          evaluatedFrames++;
          const refObsBytes = Buffer.from(Float32Array.from(ws.observationVector).buffer);
          for (const candId of candidateIds) {
            const winClone = new TemporalObservationWindow(baseWindow.size);
            winClone.frames = baseWindow.frames.map((f) => Float32Array.from(f));
            winClone.lastTick = baseWindow.lastTick;
            const t0 = performance.now();
            const dec = decideEmergencyStrategy(ws, {
              candidate: candId,
              temporalPolicy: ppo,
              observationWindow: winClone,
              residualModel: wm,
            });
            const latMs = performance.now() - t0;
            const postObsBytes = Buffer.from(Float32Array.from(ws.observationVector).buffer);
            if (Buffer.compare(postObsBytes, refObsBytes) !== 0) {
              streamDivergenceCount++;
              throw new Error(`Identical-stream violation detected after ${candId} at ${scenId}:${seed}:${tick}`);
            }
            const chosenIdx = Number.isInteger(dec.strategyIndex) && dec.strategyIndex >= 0 ? dec.strategyIndex : 0;
            const stratDef = dec.rollout?.strategyDef ?? RECOVERY_STRATEGY_CATALOG[chosenIdx] ?? RECOVERY_STRATEGY_CATALOG[0];
            const evalRoll = rolloutCandidateStrategy(ws, stratDef, {
              predictor: "probabilistic",
              params: dec.rollout?.params ?? {},
              includeTrajectory: false,
            });
            const st = stats[candId];
            st.frames++;
            if (evalRoll.accepted) st.accepted++;
            if (!evalRoll.unavoidableCollision) st.collisionFreeRollout++;
            st.riskSum += evalRoll.cumulativeRisk ?? 0;
            st.harmSum += evalRoll.harm?.societal ?? 0;
            st.latMsSum += latMs;
          }
        }
        stepStandaloneEmergencyScenario(world, humanCmd);
      }
    }
  }

  return {
    identicalStreamVerified: streamDivergenceCount === 0 && evaluatedFrames > 0,
    streamDivergenceCount,
    evaluatedFrames,
    candidates: Object.fromEntries(
      candidateIds.map((id) => {
        const s = stats[id];
        const n = Math.max(1, s.frames);
        return [
          id,
          {
            frames: s.frames,
            acceptedSafePlanRate: round(s.accepted / n),
            collisionFreeRolloutRate: round(s.collisionFreeRollout / n),
            meanCumulativeRisk: round(s.riskSum / n),
            meanSocietalHarm: round(s.harmSum / n, 3),
            meanDecisionLatencyMs: round(s.latMsSum / n, 3),
          },
        ];
      }),
    ),
  };
}
const identicalStreamCandidateReplay = runIdenticalStreamCandidateReplay();

// 3. Separate World-Model Prediction Accuracy Evaluation (Section 11)
const wmValEpisodes = createSyntheticWorldModelEpisodes({
  seed: 56101,
  perCondition: 8,
  frames: 32,
  dtS: 0.1,
});
const worldModelPredictionComparison = evaluateWorldModelPredictionAccuracy(wmValEpisodes, {
  deterministicKinematic: "deterministic",
  probabilisticMultiMode: "probabilistic",
  learnedResidualModel: wm,
});

// 4. 6-Configuration Ablation Study (Section 20)
const ablationSummaries = {};
for (const ablId of ABLATION_CONFIG_IDS) {
  const runs = [];
  const peace = [];
  for (let i = 0; i < allJobs.length; i++) {
    if (allJobs[i].key !== ablId) continue;
    if (allJobs[i].group === "ablation-emg") runs.push(allResults[i]);
    else if (allJobs[i].group === "ablation-peace") peace.push(allResults[i]);
  }
  ablationSummaries[ablId] = {
    ablationId: ablId,
    episodes: runs.length,
    collisionFreeRate: round(mean(runs.map((r) => (r.collisionFree ? 1 : 0)))),
    egoCollisionFreeRate: round(mean(runs.map((r) => (r.egoCollisionFree ? 1 : 0)))),
    secondaryCollisionRate: round(mean(runs.map((r) => (r.secondaryCollision ? 1 : 0)))),
    meanSeverityProxy: round(mean(runs.map((r) => r.severityProxy)), 2),
    safeRecoveryRate: round(mean(runs.map((r) => (r.safeRecovery ? 1 : 0)))),
    boundaryViolationRate: round(mean(runs.map((r) => (r.boundaryViolation ? 1 : 0)))),
    unnecessaryInterventionRate: round(mean(peace.map((r) => (r.unnecessaryIntervention ? 1 : 0)))),
    meanDecisionLatencyMs: round(mean(runs.map((r) => r.meanDecisionLatencyMs)), 3),
  };
}

const selAgg = systemSummaries["selected-multistep-decision-model"].aggregate;
const legAgg = systemSummaries["existing-yarab-baseline"].aggregate;
const aebAgg = systemSummaries["reactive-aeb"].aggregate;

const selectedVsLegacyCollisionFreeDelta = round(
  selAgg.collisionFreeRate - legAgg.collisionFreeRate,
);
const selectedVsAebSecondaryCollisionReduction = round(
  aebAgg.secondaryCollisionRate - selAgg.secondaryCollisionRate,
);

const scientificAnswers = {
  multiStepOutperformsImmediate: {
    supported:
      ablationSummaries["rl-plus-decision-model"].collisionFreeRate >
      ablationSummaries["rl-only"].collisionFreeRate,
    rlOnlyCollisionFree: ablationSummaries["rl-only"].collisionFreeRate,
    rlPlusDecisionModelCollisionFree: ablationSummaries["rl-plus-decision-model"].collisionFreeRate,
  },
  worldModelImprovesRecovery: {
    supported:
      ablationSummaries["rl-plus-prediction"].safeRecoveryRate >=
      ablationSummaries["rl-plus-perception"].safeRecoveryRate,
    perceptionSafeRecovery: ablationSummaries["rl-plus-perception"].safeRecoveryRate,
    predictionSafeRecovery: ablationSummaries["rl-plus-prediction"].safeRecoveryRate,
  },
  learnedGuidanceVsPurePlanning: {
    explicitPlanningNoRlCollisionFree: ablationSummaries["explicit-planning-no-rl"].collisionFreeRate,
    rlPlusDecisionModelCollisionFree: ablationSummaries["rl-plus-decision-model"].collisionFreeRate,
    explicitLatencyMs: ablationSummaries["explicit-planning-no-rl"].meanDecisionLatencyMs,
    hybridLatencyMs: ablationSummaries["rl-plus-decision-model"].meanDecisionLatencyMs,
  },
  preventsSecondaryCollisionsBetter: {
    supported: selectedVsAebSecondaryCollisionReduction > 0,
    reactiveAebSecondaryRate: aebAgg.secondaryCollisionRate,
    selectedSecondaryRate: selAgg.secondaryCollisionRate,
  },
  safetyLayerContribution: {
    withoutSafetyCollisionFree: ablationSummaries["rl-plus-decision-model"].collisionFreeRate,
    withSafetyCollisionFree: ablationSummaries["full-architecture-with-safety"].collisionFreeRate,
    withoutSafetyBoundaryViolation: ablationSummaries["rl-plus-decision-model"].boundaryViolationRate,
    withSafetyBoundaryViolation: ablationSummaries["full-architecture-with-safety"].boundaryViolationRate,
  },
};

const benchmarkReport = {
  outcome: "EMERGENCY_BENCHMARK_COMPLETED",
  at: new Date().toISOString(),
  prototypeDisclaimer:
    "Simulation-based autonomous emergency decision research prototype; not a certified automotive safety system.",
  runtimeOracleLeakage,
  seedsPerFamily: SEEDS_PER_FAMILY,
  comparedSystemsCount: BENCHMARK_SYSTEM_IDS.length,
  ablationConfigsCount: ABLATION_CONFIG_IDS.length,
  scenarioFamiliesCount: EMERGENCY_SCENARIO_FAMILY_IDS.length,
  evaluatedScenarioIdsCount: EMERGENCY_SURVIVE_SCENARIO_IDS.length,
  selectedVsLegacyCollisionFreeDelta,
  selectedVsAebSecondaryCollisionReduction,
  systems: systemSummaries,
  identicalStreamCandidateReplay,
  sharedObservationCandidateShootout: candidateShootout,
  worldModelPredictionComparison: worldModelPredictionComparison.perModel ?? worldModelPredictionComparison,
};

const ablationReport = {
  outcome: "EMERGENCY_ABLATIONS_COMPLETED",
  at: new Date().toISOString(),
  ablationConfigsCount: ABLATION_CONFIG_IDS.length,
  configurations: ablationSummaries,
  scientificQuestions: scientificAnswers,
};

writeFileSync(join(OUTPUT_DIR, "emergency-benchmark.json"), JSON.stringify(benchmarkReport, null, 2) + "\n");
writeFileSync(join(OUTPUT_DIR, "emergency-ablations.json"), JSON.stringify(ablationReport, null, 2) + "\n");

console.log(
  JSON.stringify(
    {
      outcome: benchmarkReport.outcome,
      runtimeOracleLeakage,
      selectedVsLegacyCollisionFreeDelta,
      selectedVsAebSecondaryCollisionReduction,
      aggregateBySystem: Object.fromEntries(
        Object.entries(systemSummaries).map(([k, v]) => [k, v.aggregate]),
      ),
      ablations: ablationSummaries,
    },
    null,
    2,
  ),
);
