import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { performance } from "node:perf_hooks";
import { Random } from "../src/core/random.js";
import {
  EMERGENCY_CURRICULUM_STAGES, EMERGENCY_REWARD_WEIGHTS, EMERGENCY_STRATEGY_HOLD_STEPS, EMERGENCY_TRAINING_SEED_RANGE,
  EMERGENCY_VALIDATION_SEED_RANGE, EmergencyRlEnv, detectRewardHacking,
} from "../src/reinforcement/emergency-curriculum.js";
import { EMERGENCY_TEMPORAL_ALGORITHM, EmergencyTemporalActorCritic } from "../src/reinforcement/emergency-temporal-ppo.js";

const ROOT = fileURLToPath(new URL("../", import.meta.url));
const PUBLIC = join(ROOT, "public", "threejs");
const CHECKPOINT = join(PUBLIC, `${EMERGENCY_TEMPORAL_ALGORITHM}.json`);
const EXISTING = ["pako-chase-ppo.json", "pursuit.policy.json", "tactical-decision-model-v1.json"];
const COMPARED_SOURCES = [
  ["trainer", "tools", "train-emergency-rl.mjs"],
  ["temporalPpo", "src", "reinforcement", "emergency-temporal-ppo.js"],
  ["curriculum", "src", "reinforcement", "emergency-curriculum.js"],
  ["contracts", "src", "reinforcement", "emergency-contracts.js"],
  ["vehiclePlant", "src", "core", "vehicle.js"],
  ["vehicleSpecs", "src", "core", "vehicle-spec.js"],
  ["steeringAndTiming", "src", "core", "config.js"],
  ["geometry", "src", "core", "geometry.js"],
  ["contactPlant", "src", "core", "wheel-interaction-physics.js"],
  ["random", "src", "core", "random.js"],
  ["rangeTracking", "src", "signal_processing", "pursuit-scanner.js"],
];
const POLICY_SEED = "emergency-temporal-v1";
const UPDATES = [16, 16, 16, 16, 62], FINAL_LEARNING_RATE = .00021;
const SEEDS_PER_UPDATE = 8, ROLLOUTS_PER_TRAINING_SEED = 4;
const EPISODES_PER_UPDATE = SEEDS_PER_UPDATE * ROLLOUTS_PER_TRAINING_SEED;
const VALIDATION_EPISODES_PER_STAGE = 20, RISK_WINDOW = 2;
const NORMAL_ADVANTAGE_WEIGHT = 1.75;
const PPO = Object.freeze({ epochs: 4, batchSize: 96, unrollLength: 12, learningRate: .00055,
  gamma: .99, lambda: .95, clipEpsilon: .2, valueCoefficient: .09, entropyCoefficient: .026,
  riskCoefficient: .16, gradientClip: .60 });

const sha256 = data => createHash("sha256").update(data).digest("hex");
const hashExisting = () => Object.fromEntries(EXISTING.map(name => [name, sha256(readFileSync(join(PUBLIC, name)))]));
const hashSources = () => Object.fromEntries(COMPARED_SOURCES.map(([name, ...path]) =>
  [name, sha256(readFileSync(join(ROOT, ...path), "utf8").replaceAll("\r\n", "\n"))]));
const policyDigest = policy => sha256(JSON.stringify(policy));
const trainingSeeds = (stage, count) => Array.from({ length: count }, (_, i) => 1000 + (stage - 1) * 9000 + i);
const validationSeeds = EMERGENCY_CURRICULUM_STAGES.map(({ id }) =>
  Array.from({ length: VALIDATION_EPISODES_PER_STAGE }, (_, i) => 50000 + (id - 1) * 1000 + i));
const countOf = (episodes, key) => episodes.reduce((count, e) => count + Number(e[key] ?? 0), 0);
const meanOf = (episodes, key) => countOf(episodes, key) / episodes.length;
const learningRateAt = (stage, index) => stage < 5 ? PPO.learningRate :
  PPO.learningRate + (FINAL_LEARNING_RATE - PPO.learningRate) * index / (UPDATES[4] - 1);

function playEpisode(env, policy, random = null) {
  const steps = [];
  let obsStack = env.obsStack, hiddenState;
  while (!env.done) {
    const decision = random ? policy.sample(obsStack, hiddenState, random) : policy.act(obsStack, hiddenState);
    const events = new Float32Array(4);
    let reward = 0, transition;
    const apply = action => {
      transition = env.step(action);
      reward += transition.reward;
      for (let i = 0; i < events.length; i++) events[i] = Math.max(events[i], transition.riskEvents[i]);
    };
    for (let i = 0; i < EMERGENCY_STRATEGY_HOLD_STEPS && env.canControl; i++) apply(decision.action);
    // The policy loses control on contact, but all other actors still advance for secondary-risk scoring.
    while (!env.done && !env.canControl) apply({ strategyIndex: 0 });
    if (random) steps.push({
      obsStack, hiddenState, strategyIndex: decision.strategyIndex, rawTrim: decision.rawTrim,
      logp: decision.logp, value: decision.value, reward, riskEvents: events,
      done: transition.done,
    });
    obsStack = transition.obsStack;
    hiddenState = decision.hiddenState;
  }
  for (let i = 0; i < steps.length; i++) {
    const labels = steps[i].riskTargets = new Float32Array(4);
    for (let j = i; j < Math.min(steps.length, i + RISK_WINDOW); j++)
      for (let k = 0; k < labels.length; k++) labels[k] = Math.max(labels[k], steps[j].riskEvents[k]);
  }
  return { steps, summary: env.summary, advantageGroup: env.summary.seed,
    advantageWeight: env.summary.normalDriving ? NORMAL_ADVANTAGE_WEIGHT : 1 };
}

function runSeeds(policy, stage, seeds, split, noiseKey = null) {
  const env = new EmergencyRlEnv({ seed: seeds[0], stage, split }), episodes = [];
  for (const seed of seeds) for (let trial = 0; trial < (noiseKey == null ? 1 : ROLLOUTS_PER_TRAINING_SEED); trial++) {
    if (episodes.length) env.reset(seed);
    episodes.push(playEpisode(env, policy, noiseKey == null ? null : new Random(`${noiseKey}:${stage}:${seed}:${trial}`)));
  }
  return episodes;
}

function measures(episodes) {
  const normal = episodes.filter(e => e.normalDriving), survivalCount = countOf(episodes, "survived");
  return {
    episodes: episodes.length,
    simulatedPhysicsTicks: countOf(episodes, "physicsTicks"),
    survivalCount, survivalRate: survivalCount / episodes.length, egoSurvivalRate: meanOf(episodes, "egoSurvived"),
    meanReward: meanOf(episodes, "accumulatedReward"), meanProgressM: meanOf(episodes, "progressM"),
    stableHandovers: countOf(episodes, "stableHandover"),
    egoCollisions: countOf(episodes, "egoCollisions"), secondaryCollisions: countOf(episodes, "secondaryCollisions"),
    pedestrianContacts: countOf(episodes, "pedestrianContacts"), tankerContacts: countOf(episodes, "tankerContacts"),
    tankerDestabilizations: countOf(episodes, "tankerDestabilizations"), collisionEnergyJ: countOf(episodes, "collisionEnergyJ"),
    offRoadEpisodes: episodes.filter(e => e.offRoadTicks > 0).length,
    clearRoadStallEpisodes: episodes.filter(e => e.maxClearStopRun >= 12).length,
    normalEpisodes: normal.length, retainedHumanEpisodes: countOf(normal, "retainedHuman"),
    falsePositiveTakeoverEpisodes: normal.filter(e => e.unnecessaryInterventionTicks > 0).length,
    unnecessaryInterventionTicks: countOf(normal, "unnecessaryInterventionTicks"),
  };
}

function evaluate(policy) {
  const stages = [], episodes = [];
  for (const { id, name } of EMERGENCY_CURRICULUM_STAGES) {
    const stage = runSeeds(policy, id, validationSeeds[id - 1], "validation").map(e => e.summary);
    stages.push({ id, name, ...measures(stage) });
    episodes.push(...stage);
  }
  const byFamily = Object.fromEntries([...new Set(episodes.map(e => e.family))]
    .sort().map(family => [family, measures(episodes.filter(e => e.family === family))]));
  return { ...measures(episodes), byStage: stages, byFamily, rewardHacking: detectRewardHacking(episodes), episodesDetail: episodes };
}

function compactValidation(value) {
  const { byFamily, episodesDetail, ...rest } = value;
  return rest;
}

function drift(untrained, trained) {
  let sum = 0, changed = 0;
  for (let i = 0; i < trained.weights.length; i++) {
    const diff = trained.weights[i] - untrained.weights[i];
    sum += diff * diff;
    if (Math.abs(diff) > 1e-9) changed++;
  }
  return { changedParameters: changed, parameterDeltaL2: Math.sqrt(sum) };
}

function train(before, sources) {
  const start = performance.now(), policy = new EmergencyTemporalActorCritic(POLICY_SEED);
  const baseline = evaluate(policy), training = [], stages = [];
  const validation = [{ afterStage: 0, ...compactValidation(baseline) }];
  let postTraining;
  for (const { id, name, families } of EMERGENCY_CURRICULUM_STAGES) {
    const startUpdates = policy.updates, startTransitions = policy.transitions, startOptimizerSteps = policy.optimizerSteps;
    const seeds = trainingSeeds(id, UPDATES[id - 1] * SEEDS_PER_UPDATE), countByFamily = Object.create(null);
    let normalEpisodes = 0;
    for (let i = 0; i < seeds.length; i += SEEDS_PER_UPDATE) {
      const batchSeeds = seeds.slice(i, i + SEEDS_PER_UPDATE);
      const rollouts = runSeeds(policy, id, batchSeeds, "train", POLICY_SEED);
      const summaries = rollouts.map(e => e.summary), events = [0, 0, 0, 0];
      for (const { summary, steps } of rollouts) {
        assert.equal(summary.terminalStep, summary.horizonSteps);
        countByFamily[summary.family] = (countByFamily[summary.family] ?? 0) + 1;
        normalEpisodes += Number(summary.normalDriving);
        for (const { riskTargets } of steps) for (let k = 0; k < 4; k++) events[k] += riskTargets[k];
      }
      const learningRate = learningRateAt(id, i / SEEDS_PER_UPDATE);
      const optimization = policy.updatePpo(rollouts, { ...PPO, learningRate });
      training.push({ stage: id, seeds: batchSeeds, ...measures(summaries), ...optimization, learningRate, riskPositiveLabels: events });
    }
    const trainedStage = {
      id, name, episodes: seeds.length * ROLLOUTS_PER_TRAINING_SEED, normalEpisodes, countByFamily,
      firstSeed: seeds[0], lastSeed: seeds.at(-1), updates: policy.updates - startUpdates,
      transitions: policy.transitions - startTransitions, optimizerSteps: policy.optimizerSteps - startOptimizerSteps,
    };
    assert(families.every(family => countByFamily[family] > 0), `Missing training coverage in stage ${id}`);
    stages.push(trainedStage);
    postTraining = evaluate(policy);
    validation.push({ afterStage: id, ...compactValidation(postTraining) });
    console.error(`Stage ${id}/5: ${trainedStage.transitions} on-policy transitions, validation survival ` +
      `${postTraining.survivalCount}/${postTraining.episodes}, mean return ${postTraining.meanReward.toFixed(2)}, ` +
      `retention ${postTraining.retainedHumanEpisodes}/${postTraining.normalEpisodes}`);
  }
  const serialized = policy.toJSON(), initial = new EmergencyTemporalActorCritic(POLICY_SEED);
  const trainingEvidence = {
    schema: 1, existingCheckpoints: before, sources, validationSeeds, rewardWeights: EMERGENCY_REWARD_WEIGHTS,
    ppo: PPO, finalLearningRate: FINAL_LEARNING_RATE, strategyHoldSteps: EMERGENCY_STRATEGY_HOLD_STEPS,
    rolloutsPerTrainingSeed: ROLLOUTS_PER_TRAINING_SEED,
    riskWindowDecisions: RISK_WINDOW, normalAdvantageWeight: NORMAL_ADVANTAGE_WEIGHT,
    stageProgress: stages, trainingCurves: training, validationCurves: validation,
    learning: drift(initial, policy), trainingWallSeconds: (performance.now() - start) / 1000,
  };
  const body = { ...serialized, trainingEvidence };
  return { policy, baseline, postTraining, checkpoint: { ...body, integrity: { algorithm: "sha256", bodySha256: policyDigest(body) } } };
}

export function verifyEmergencyCheckpoint(checkpoint, sources = hashSources(), existing = hashExisting()) {
  const { integrity, trainingEvidence, ...json } = checkpoint ?? {};
  assert.equal(integrity?.algorithm, "sha256", "Missing emergency policy integrity manifest");
  assert.equal(integrity.bodySha256, policyDigest({ ...json, trainingEvidence }), "Emergency checkpoint SHA-256 mismatch");
  const policy = EmergencyTemporalActorCritic.fromJSON(json);
  assert.equal(policy.seed, POLICY_SEED, "Unexpected emergency checkpoint initial seed");
  assert.equal(policy.imitation, null, "This run must be learned solely from environment interaction");
  assert.equal(trainingEvidence?.schema, 1);
  assert.deepEqual(trainingEvidence.sources, sources, "Current training source differs from checkpoint provenance; use --retrain");
  assert.deepEqual(trainingEvidence.existingCheckpoints, existing, "An existing checkpoint no longer matches its preserved hash");
  assert.deepEqual(trainingEvidence.validationSeeds, validationSeeds);
  assert.deepEqual(trainingEvidence.rewardWeights, EMERGENCY_REWARD_WEIGHTS);
  assert.deepEqual(trainingEvidence.ppo, PPO);
  assert.equal(trainingEvidence.finalLearningRate, FINAL_LEARNING_RATE);
  assert.equal(trainingEvidence.strategyHoldSteps, EMERGENCY_STRATEGY_HOLD_STEPS);
  assert.equal(trainingEvidence.rolloutsPerTrainingSeed, ROLLOUTS_PER_TRAINING_SEED);
  assert.equal(trainingEvidence.riskWindowDecisions, RISK_WINDOW);
  assert.equal(trainingEvidence.normalAdvantageWeight, NORMAL_ADVANTAGE_WEIGHT);
  assert(Number.isFinite(trainingEvidence.trainingWallSeconds) && trainingEvidence.trainingWallSeconds > 0);
  const { stageProgress, trainingCurves, validationCurves, learning } = trainingEvidence;
  assert.equal(stageProgress.length, EMERGENCY_CURRICULUM_STAGES.length);
  assert.equal(trainingCurves.length, UPDATES.reduce((a, b) => a + b));
  assert.deepEqual(validationCurves.map(p => p.afterStage), [0, 1, 2, 3, 4, 5]);
  assert.deepEqual(learning, drift(new EmergencyTemporalActorCritic(POLICY_SEED), policy));
  assert(learning.changedParameters > 0 && learning.parameterDeltaL2 > 0, "PPO weights did not change");
  let steps = 0, ticks = 0, updates = 0;
  for (let i = 0; i < stageProgress.length; i++) {
    const { id, episodes, normalEpisodes, countByFamily, firstSeed, lastSeed } = stageProgress[i];
    const plan = EMERGENCY_CURRICULUM_STAGES[i], batch = trainingCurves.slice(updates, updates + UPDATES[i]);
    const expected = trainingSeeds(plan.id, UPDATES[i] * SEEDS_PER_UPDATE);
    assert.equal(id, plan.id);
    assert.deepEqual(batch.flatMap(point => point.seeds), expected);
    assert.deepEqual([firstSeed, lastSeed], [expected[0], expected.at(-1)]);
    assert(expected.every(seed => seed >= EMERGENCY_TRAINING_SEED_RANGE[0] && seed <= EMERGENCY_TRAINING_SEED_RANGE[1]));
    assert.equal(episodes, expected.length * ROLLOUTS_PER_TRAINING_SEED);
    assert.equal(normalEpisodes, episodes * plan.normalEpisodeFraction);
    assert.equal(Object.values(countByFamily).reduce((sum, n) => sum + n, 0), episodes);
    assert(plan.families.every(f => Number.isSafeInteger(countByFamily[f]) && countByFamily[f] > 0));
    for (const [index, point] of batch.entries()) {
      assert.equal(point.stage, id);
      assert.equal(point.updates, ++updates);
      assert.equal(point.learningRate, learningRateAt(id, index));
      assert(Number.isSafeInteger(point.transitions) && point.transitions >= EPISODES_PER_UPDATE &&
        point.transitions <= EPISODES_PER_UPDATE * Math.ceil(92 / EMERGENCY_STRATEGY_HOLD_STEPS));
      assert(point.simulatedPhysicsTicks >= EPISODES_PER_UPDATE * 70 * 6);
      assert(Number.isSafeInteger(point.optimizerSteps) && point.optimizerSteps > steps);
      assert([point.loss, point.entropy, point.approxKl, point.maxGradientNorm].every(Number.isFinite));
      steps = point.optimizerSteps;
      ticks += point.transitions;
    }
    assert.equal(stageProgress[i].updates, batch.length);
    assert.equal(stageProgress[i].transitions, countOf(batch, "transitions"));
    assert.equal(stageProgress[i].optimizerSteps, steps - (trainingCurves[updates - batch.length - 1]?.optimizerSteps ?? 0));
  }
  assert.deepEqual([policy.optimizerSteps, policy.transitions, policy.updates], [steps, ticks, updates]);
  return policy;
}

function writeReports(directory, report, trainingEvidence) {
  mkdirSync(directory, { recursive: true });
  const write = (name, value) => writeFileSync(join(directory, name), `${JSON.stringify(value, null, 2)}\n`);
  write("rl-training-report.json", report);
  write("rl-training-curves.json", {
    schema: 1, policySha256: report.checkpointSha256, validationSeeds,
    stageProgress: trainingEvidence.stageProgress, training: trainingEvidence.trainingCurves,
    validation: trainingEvidence.validationCurves, rewardWeights: EMERGENCY_REWARD_WEIGHTS, ppo: PPO,
    finalLearningRate: FINAL_LEARNING_RATE, normalAdvantageWeight: NORMAL_ADVANTAGE_WEIGHT,
  });
}

function main(args) {
  if (args.some(arg => arg !== "--verify" && arg !== "--retrain"))
    throw new Error("Usage: node tools/train-emergency-rl.mjs [--verify] [--retrain]");
  const verifyOnly = args.includes("--verify") && !args.includes("--retrain") && existsSync(CHECKPOINT);
  const output = resolve(process.env.PROVE_IT_OUTPUT_DIR ?? join(ROOT, ".runtime-proof",
    "emergency-decision-intelligence-v1-170202e6", "rl-training"));
  const existingBefore = hashExisting(), sources = hashSources();
  let checkpoint, policy, baseline, postTraining;
  if (verifyOnly) {
    checkpoint = JSON.parse(readFileSync(CHECKPOINT, "utf8"));
    policy = verifyEmergencyCheckpoint(checkpoint, sources, existingBefore);
    baseline = evaluate(new EmergencyTemporalActorCritic(POLICY_SEED));
    postTraining = evaluate(policy);
  } else {
    ({ checkpoint, policy, baseline, postTraining } = train(existingBefore, sources));
    assert.deepEqual(hashSources(), sources, "Training source changed during collection");
    verifyEmergencyCheckpoint(checkpoint, sources, existingBefore);
  }
  const { trainingEvidence } = checkpoint;
  const { validationCurves, trainingWallSeconds, stageProgress, learning } = trainingEvidence;
  assert.deepEqual(compactValidation(baseline), withoutPhase(validationCurves[0]), "Untrained validation did not reproduce");
  assert.deepEqual(compactValidation(postTraining), withoutPhase(validationCurves.at(-1)), "Trained validation did not reproduce");
  const existingAfter = hashExisting();
  const existingCheckpointsPreserved = EXISTING.every(name => existingBefore[name] === existingAfter[name]);
  const rewardHackingDetected = postTraining.rewardHacking.rewardHackingDetected;
  const postTrainSurvivalGain = postTraining.survivalRate - baseline.survivalRate;
  const curriculumStagesCompleted = stageProgress.length;
  const passed = existingCheckpointsPreserved && curriculumStagesCompleted === 5 &&
    postTrainSurvivalGain > 0 && !rewardHackingDetected;
  const serialized = `${JSON.stringify(checkpoint)}\n`;
  const report = {
    schema: 1, outcome: passed ? "EMERGENCY_RL_TRAINING_VERIFIED" : "EMERGENCY_RL_TRAINING_NOT_VERIFIED",
    mode: verifyOnly ? "verify-persisted" : "train-from-scratch", algorithm: EMERGENCY_TEMPORAL_ALGORITHM,
    curriculumStagesCompleted, existingCheckpointsPreserved, rewardHackingDetected, rewardHacking: postTraining.rewardHacking,
    preTrainSurvival: baseline.survivalRate, postTrainSurvival: postTraining.survivalRate, postTrainSurvivalGain,
    preTrainMeanReturn: baseline.meanReward, postTrainMeanReturn: postTraining.meanReward,
    updates: policy.updates, transitions: policy.transitions, optimizerSteps: policy.optimizerSteps,
    useImitationWarmup: false, learning, trainingWallSeconds, trainingSeedRange: EMERGENCY_TRAINING_SEED_RANGE,
    validationSeedRange: EMERGENCY_VALIDATION_SEED_RANGE, validationSeeds, existingCheckpointHashesBefore: existingBefore,
    existingCheckpointHashesAfter: existingAfter, sourceHashes: sources,
    checkpointPublished: verifyOnly || passed,
    checkpointSha256: sha256(verifyOnly ? readFileSync(CHECKPOINT) : serialized),
    strategyHoldSteps: EMERGENCY_STRATEGY_HOLD_STEPS, riskLabelHorizonDecisions: RISK_WINDOW,
    evaluation: { baseline, trained: postTraining },
  };
  if (!verifyOnly && passed) writeFileSync(CHECKPOINT, serialized);
  assert.deepEqual(hashExisting(), existingAfter, "An existing checkpoint changed during artifact delivery");
  writeReports(output, report, trainingEvidence);
  const { evaluation, sourceHashes, validationSeeds: seeds, ...stdout } = report;
  console.log(JSON.stringify(stdout));
  assert(passed, "Emergency PPO did not satisfy the paired validation and reward-integrity gate");
}

function withoutPhase({ afterStage, ...values }) { return values; }

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) main(process.argv.slice(2));
