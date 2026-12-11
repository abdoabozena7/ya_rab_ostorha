import { Random } from "../core/random.js";
import {
  EMERGENCY_OBS_DIM, EMERGENCY_OBS_FEATURE_NAMES, EMERGENCY_TEMPORAL_WINDOW,
  RECOVERY_STRATEGY_CATALOG,
} from "./emergency-contracts.js";

export const EMERGENCY_TEMPORAL_ALGORITHM = "emergency-intervention-ppo-v1";
export const EMERGENCY_RECURRENT_DIM = 32;
export const EMERGENCY_RISK_NAMES = Object.freeze([
  "frontalCollisionProb", "rearSecondaryProb", "lateralBoundaryProb", "unnecessaryTakeoverProb",
]);

const INPUT = EMERGENCY_OBS_DIM * EMERGENCY_TEMPORAL_WINDOW;
const H1 = 96, H2 = 64, MEMORY = EMERGENCY_RECURRENT_DIM;
const STRATEGIES = RECOVERY_STRATEGY_CATALOG.length, TRIMS = 3, RISKS = EMERGENCY_RISK_NAMES.length;
const TRIM_NAMES = ["steerDelta", "throttleBrakeTrim", "takeoverUrgency"];
const TRIM_OFFSET = STRATEGIES, VALUE = TRIM_OFFSET + TRIMS, RISK_OFFSET = VALUE + 1;
const HEADS = RISK_OFFSET + RISKS, CONTEXT = H2 + MEMORY;
const OBSERVATION = `emergency-${EMERGENCY_OBS_DIM}x${EMERGENCY_TEMPORAL_WINDOW}-v1`;
const ZERO_MEMORY = new Float64Array(MEMORY);
const GAUSS = .5 * Math.log(2 * Math.PI);
const MIN_LOG_STD = -3, MAX_LOG_STD = .1;
// Center the nominal ego/road and clear-range measurements; do not fit normalization on validation data.
const FRAME_CENTER = new Float64Array([
  .55, 0, 0, 0, 0, .90, .60, 0, .42, .42,
  0, .55, 0, 0,
  .14, .20, .34, .82, .34, .20, .14, .18, .80, .18,
  0, 0, 0, 0, 0, 0, 0, 0, 0, 0,
  0, 0, 0, 0, 0, .12, 0, .91, 0, 0, 0, 0, .35, 0,
]);
const CENTER = Float64Array.from({ length: INPUT }, (_, i) => FRAME_CENTER[i % EMERGENCY_OBS_DIM]);

let size = 0;
function layer(input, output) {
  const weights = size, bias = weights + input * output;
  size = bias + output;
  return { input, output, weights, bias };
}
const project = layer(INPUT, H1), encode = layer(H1, H2);
const updateGate = layer(CONTEXT, MEMORY), resetGate = layer(CONTEXT, MEMORY);
const candidate = layer(CONTEXT, MEMORY), heads = layer(CONTEXT, HEADS);
const LOG_STD = size, PARAMETERS = size + TRIMS;
const denseLayers = [project, encode, updateGate, resetGate, candidate, heads];

const clamp = (x, lo, hi) => Math.max(lo, Math.min(hi, x));
const sigmoid = x => x >= 0 ? 1 / (1 + Math.exp(-x)) : Math.exp(x) / (1 + Math.exp(x));
const counter = n => Number.isSafeInteger(n) && n >= 0;
function finiteVector(vec, n) {
  if (!(Array.isArray(vec) || ArrayBuffer.isView(vec)) || vec.length !== n) return false;
  for (let i = 0; i < n; i++) if (!Number.isFinite(vec[i])) return false;
  return true;
}
const uniform = rng => typeof rng === "function" ? rng() : rng.next();
const normal = rng => Math.sqrt(-2 * Math.log(1 - uniform(rng))) * Math.cos(2 * Math.PI * uniform(rng));

function observation(input) {
  if (finiteVector(input, INPUT)) return input;
  if (Array.isArray(input) && input.length === EMERGENCY_TEMPORAL_WINDOW &&
      input.every(frame => finiteVector(frame, EMERGENCY_OBS_DIM))) {
    const stack = new Float32Array(INPUT);
    input.forEach((frame, i) => stack.set(frame, i * EMERGENCY_OBS_DIM));
    return stack;
  }
  throw new TypeError(`Expected ${OBSERVATION} with finite features, oldest frame first`);
}

function memory(input) {
  if (input == null) return ZERO_MEMORY;
  if (!finiteVector(input, MEMORY)) throw new TypeError(`Expected a finite ${MEMORY}-unit recurrent state`);
  return input;
}

function affine(layout, weights, input, activation) {
  const { input: n, output, weights: start, bias } = layout;
  const result = new Float64Array(output);
  for (let row = 0, base = start; row < output; row++, base += n) {
    let sum = weights[bias + row];
    for (let i = 0; i < n; i++) sum += weights[base + i] * input[i];
    result[row] = activation ? activation(sum) : sum;
  }
  return result;
}

function conn(l, r) {
  const out = new Float64Array(l.length + r.length);
  out.set(l);
  out.set(r, l.length);
  return out;
}

function network(weights, obs, prev) {
  const projectIn = new Float64Array(INPUT);
  for (let i = 0; i < INPUT; i++) projectIn[i] = obs[i] - CENTER[i];
  const h1 = affine(project, weights, projectIn, Math.tanh);
  const h2 = affine(encode, weights, h1, Math.tanh);
  const gatesIn = conn(h2, prev);
  const update = affine(updateGate, weights, gatesIn, sigmoid);
  const reset = affine(resetGate, weights, gatesIn, sigmoid);
  const candidateIn = Float64Array.from(gatesIn);
  for (let i = 0; i < MEMORY; i++) candidateIn[H2 + i] *= reset[i];
  const proposal = affine(candidate, weights, candidateIn, Math.tanh);
  const hidden = new Float64Array(MEMORY);
  for (let i = 0; i < MEMORY; i++) hidden[i] = prev[i] + update[i] * (proposal[i] - prev[i]);
  const headIn = conn(h2, hidden);
  const out = affine(heads, weights, headIn);
  return { obs, projectIn, prev, h1, h2, gatesIn, update, reset, candidateIn, proposal, hidden, headIn, out };
}

function probabilities(out) {
  let peak = -Infinity, best = 1;
  for (let i = 1; i < STRATEGIES; i++) if (out[i] > peak) { peak = out[i]; best = i; }
  const probs = new Float64Array(STRATEGIES);
  let sum = 0;
  for (let i = 1; i < STRATEGIES; i++) sum += Math.exp(out[i] - peak);
  const conditionalNormalizer = peak + Math.log(sum), hold = sigmoid(out[0]);
  const logNormalizer = Math.max(0, out[0]) + Math.log1p(Math.exp(-Math.abs(out[0])));
  // Hierarchical authority: the hold logit competes with all maneuvers, not 14 redundant ways of taking over.
  // These equivalent logits still softmax to the joint strategy probabilities used as planner priors.
  const logits = out.slice(0, STRATEGIES);
  probs[0] = hold;
  for (let i = 1; i < STRATEGIES; i++) {
    logits[i] -= conditionalNormalizer;
    probs[i] = Math.exp(logits[i] - logNormalizer);
  }
  return { probs, logits, hold, best: out[0] >= 0 ? 0 : best, logNormalizer };
}

function trimFor(raw) {
  return new Float64Array([Math.tanh(raw[0]), Math.tanh(raw[1]), .5 + .5 * Math.tanh(raw[2])]);
}

function stdFor(weights) {
  return Float64Array.from(weights.subarray(LOG_STD), Math.exp);
}

// The fixed tanh transform cancels from the PPO ratio; use latent Gaussian density/entropy.
function jointLogp(out, weights, std, distribution, strategy, trim) {
  let logp = distribution.logits[strategy] - distribution.logNormalizer;
  if (strategy === 0) return logp;
  for (let i = 0; i < TRIMS; i++) {
    const z = (trim[i] - out[TRIM_OFFSET + i]) / std[i];
    logp -= .5 * z * z + weights[LOG_STD + i] + GAUSS;
  }
  return logp;
}

function outputFor(net, weights, { probs, logits } = probabilities(net.out)) {
  const { out, hidden } = net;
  const rawTrimMean = out.slice(TRIM_OFFSET, VALUE);
  return {
    strategyLogits: logits,
    strategyProbabilities: probs,
    rawTrimMean,
    continuousTrim: trimFor(rawTrimMean),
    std: stdFor(weights),
    value: out[VALUE],
    predictedRisk: Float64Array.from(out.subarray(RISK_OFFSET), sigmoid),
    hiddenState: hidden,
  };
}

function backwardAffine(layout, weights, grad, input, dout, din) {
  const { input: n, output, weights: start, bias } = layout;
  for (let row = 0, base = start; row < output; row++, base += n) {
    const d = dout[row];
    if (d === 0) continue;
    grad[bias + row] += d;
    if (din) for (let i = 0; i < n; i++) {
      const j = base + i;
      grad[j] += d * input[i];
      din[i] += d * weights[j];
    }
    else for (let i = 0; i < n; i++) grad[base + i] += d * input[i];
  }
}

function backward(weights, grad, net, dOut, future) {
  const dHeadIn = new Float64Array(CONTEXT), dGateIn = new Float64Array(CONTEXT);
  const dCandidateIn = new Float64Array(CONTEXT), dCandidate = new Float64Array(MEMORY);
  const dUpdate = new Float64Array(MEMORY), dReset = new Float64Array(MEMORY);
  const dH1 = new Float64Array(H1);
  backwardAffine(heads, weights, grad, net.headIn, dOut, dHeadIn);
  for (let i = 0; i < MEMORY; i++) {
    const z = net.update[i], n = net.proposal[i], p = net.prev[i];
    const dHidden = dHeadIn[H2 + i] + future[i];
    dCandidate[i] = dHidden * z * (1 - n * n);
    dUpdate[i] = dHidden * (n - p) * z * (1 - z);
    dGateIn[H2 + i] = dHidden * (1 - z);
  }
  backwardAffine(candidate, weights, grad, net.candidateIn, dCandidate, dCandidateIn);
  for (let i = 0; i < MEMORY; i++) {
    const r = net.reset[i], d = dCandidateIn[H2 + i];
    dReset[i] = d * net.prev[i] * r * (1 - r);
    dGateIn[H2 + i] += d * r;
  }
  backwardAffine(resetGate, weights, grad, net.gatesIn, dReset, dGateIn);
  backwardAffine(updateGate, weights, grad, net.gatesIn, dUpdate, dGateIn);
  for (let i = 0; i < MEMORY; i++) future[i] = dGateIn[H2 + i];
  for (let i = 0; i < H2; i++)
    dHeadIn[i] = (dHeadIn[i] + dGateIn[i] + dCandidateIn[i]) * (1 - net.h2[i] ** 2);
  backwardAffine(encode, weights, grad, net.h1, dHeadIn, dH1);
  for (let i = 0; i < H1; i++) dH1[i] *= 1 - net.h1[i] ** 2;
  backwardAffine(project, weights, grad, net.projectIn, dH1);
}

function shuffle(order, rng) {
  for (let i = order.length - 1; i > 0; i--) {
    const j = Math.floor(rng.next() * (i + 1));
    [order[i], order[j]] = [order[j], order[i]];
  }
}

function optimizerOptions(options) {
  const {
    epochs = 3, batchSize = 128, unrollLength = 12, learningRate = .00045,
    gradientClip = .6, gamma = .99, lambda = .95, clipEpsilon = .2, valueCoefficient = .25,
    entropyCoefficient = .01, riskCoefficient = .2,
  } = options;
  if (![epochs, batchSize, unrollLength].every(n => Number.isSafeInteger(n) && n > 0) ||
      ![learningRate, gradientClip, gamma, lambda, clipEpsilon, valueCoefficient, entropyCoefficient, riskCoefficient]
        .every(n => Number.isFinite(n) && n >= 0) ||
      !learningRate || !gradientClip || gamma > 1 || lambda > 1 || clipEpsilon <= 0 || clipEpsilon >= 1)
    throw new RangeError("Invalid emergency PPO optimizer options");
  return { epochs, batchSize, unrollLength, learningRate, gradientClip, gamma, lambda, clipEpsilon,
    valueCoefficient, entropyCoefficient, riskCoefficient };
}

function episodes(trajectories) {
  if (!Array.isArray(trajectories) || !trajectories.length) throw new TypeError("Expected nonempty trajectories");
  if (trajectories[0]?.obsStack != null) {
    const partition = [];
    let start = 0;
    for (let i = 0; i < trajectories.length; i++) if (trajectories[i].done) {
      partition.push({ steps: trajectories.slice(start, i + 1) });
      start = i + 1;
    }
    if (start < trajectories.length) partition.push({ steps: trajectories.slice(start) });
    return partition;
  }
  return trajectories.map(item => Array.isArray(item) ? { steps: item } : item);
}

function sequenceChunks(trajectories, weights, options, imitation) {
  const { gamma, lambda, unrollLength } = options;
  const chunks = [], groups = new Map();
  let count = 0;
  for (const { steps, bootstrapValue = 0, hiddenState, advantageGroup = "", advantageWeight = 1 } of episodes(trajectories)) {
    if (!Array.isArray(steps) || !steps.length || !Number.isFinite(bootstrapValue) ||
        !Number.isFinite(advantageWeight) || advantageWeight <= 0)
      throw new TypeError("Invalid emergency PPO trajectory");
    const sequence = new Array(steps.length);
    let prev = memory(steps[0].hiddenState ?? hiddenState);
    for (let i = 0; i < steps.length; i++) {
      const step = steps[i], obs = observation(step.obsStack);
      const strategy = step.strategyIndex ?? step.action?.strategyIndex;
      const raw = step.rawTrim;
      const { reward, value, logp, riskTargets } = step;
      if (!Number.isInteger(strategy) || strategy < 0 || strategy >= STRATEGIES ||
          !finiteVector(raw, TRIMS) || step.done && i !== steps.length - 1 ||
          !imitation && ![reward, value, logp].every(Number.isFinite) ||
          riskTargets != null && (!finiteVector(riskTargets, RISKS) || riskTargets.some(x => x < 0 || x > 1)))
        throw new TypeError("Invalid emergency PPO transition");
      if (step.hiddenState != null) prev = memory(step.hiddenState);
      sequence[i] = { obs, prev, strategy, raw, value, logp, reward, riskTargets, advantageWeight, advantage: 0, target: 0 };
      if (i + 1 < steps.length && steps[i + 1].hiddenState == null) prev = network(weights, obs, prev).hidden;
    }
    if (!imitation) {
      let next = steps.at(-1).done ? 0 : bootstrapValue, advantage = 0;
      for (let i = sequence.length - 1; i >= 0; i--) {
        const step = sequence[i];
        advantage = step.reward + gamma * next - step.value + gamma * lambda * advantage;
        step.advantage = advantage;
        step.target = step.value + advantage;
        next = step.value;
      }
    }
    for (let i = 0; i < sequence.length; i += unrollLength) chunks.push(sequence.slice(i, i + unrollLength));
    count += sequence.length;
    if (!imitation) {
      if (!groups.has(advantageGroup)) groups.set(advantageGroup, []);
      for (const step of sequence) groups.get(advantageGroup).push(step);
    }
  }
  for (const group of groups.values()) {
    const mean = group.reduce((sum, step) => sum + step.advantage, 0) / group.length;
    const scale = Math.sqrt(group.reduce((sum, step) => sum + (step.advantage - mean) ** 2, 0) / group.length + 1e-8);
    for (const step of group) step.advantage = step.advantageWeight * (step.advantage - mean) / scale;
  }
  return { chunks, count };
}

function adam(model, optimizer, grad, rate, clip) {
  let norm2 = 0;
  for (let i = 0; i < PARAMETERS; i++) norm2 += grad[i] * grad[i];
  if (!Number.isFinite(norm2)) throw new Error("Nonfinite emergency PPO gradient");
  const scale = Math.min(1, clip / Math.max(1e-12, Math.sqrt(norm2)));
  const t = ++optimizer.optimizerSteps, mScale = 1 / (1 - .9 ** t), vScale = 1 / (1 - .999 ** t);
  const { firstMoment, secondMoment } = optimizer, { weights } = model;
  for (let i = 0; i < PARAMETERS; i++) {
    const g = grad[i] * scale;
    const m = firstMoment[i] = .9 * firstMoment[i] + .1 * g;
    const v = secondMoment[i] = .999 * secondMoment[i] + .001 * g * g;
    const next = weights[i] - rate * (m * mScale) / (Math.sqrt(v * vScale) + 1e-8);
    weights[i] = i < LOG_STD ? next : clamp(next, MIN_LOG_STD, MAX_LOG_STD);
  }
  return Math.sqrt(norm2);
}

function optimize(model, optimizer, sequences, options, imitation = false) {
  const { epochs, batchSize, learningRate, gradientClip, clipEpsilon, valueCoefficient,
    entropyCoefficient, riskCoefficient } = options;
  const { weights } = model, { chunks, count } = sequences;
  const rng = new Random(`${model.seed}:${imitation ? "imitation" : "ppo"}:${model.updates}`);
  const order = Array.from(chunks.keys());
  const grad = new Float64Array(PARAMETERS);
  let loss = 0, entropyTotal = 0, kl = 0, clippedCount = 0, maxGradientNorm = 0;
  for (let epoch = 0; epoch < epochs; epoch++) {
    shuffle(order, rng);
    for (let start = 0; start < order.length;) {
      let countInBatch = 0, end = start;
      do { countInBatch += chunks[order[end++]].length; }
      while (end < order.length && countInBatch < batchSize);
      const scale = 1 / countInBatch;
      grad.fill(0);
      const std = stdFor(weights);
      for (let j = start; j < end; j++) {
        const chunk = chunks[order[j]], tape = new Array(chunk.length);
        // Exact BPTT through each contiguous chunk, detached at its rollout-state boundary.
        let prev = chunk[0].prev;
        for (let i = 0; i < chunk.length; i++) {
          const net = tape[i] = network(weights, chunk[i].obs, prev);
          prev = net.hidden;
        }
        const future = new Float64Array(MEMORY), dOut = new Float64Array(HEADS);
        for (let i = chunk.length - 1; i >= 0; i--) {
          const step = chunk[i], net = tape[i], { out } = net;
          const distribution = probabilities(out), { logits, hold, logNormalizer } = distribution;
          const chooseHold = step.strategy === 0;
          const logp = jointLogp(out, weights, std, distribution, step.strategy, step.raw);
          let dLogp = -1, conditionalEntropy = 0, gaussianEntropy = 0;
          dOut.fill(0);
          if (imitation) {
            loss -= logp;
          } else {
            const logRatio = logp - step.logp, ratio = Math.exp(logRatio);
            if (!Number.isFinite(ratio)) throw new RangeError("Nonfinite emergency PPO importance ratio");
            const clipped = clamp(ratio, 1 - clipEpsilon, 1 + clipEpsilon), adv = step.advantage;
            const flat = adv > 0 && ratio > clipped || adv < 0 && ratio < clipped;
            dLogp = flat || adv === 0 ? 0 : -adv * ratio;
            loss -= (flat ? clipped : ratio) * adv;
            kl += ratio - 1 - logRatio;
            if (ratio !== clipped) clippedCount++;
            for (let k = 1; k < STRATEGIES; k++) conditionalEntropy -= Math.exp(logits[k]) * logits[k];
            for (let k = 0; k < TRIMS; k++) gaussianEntropy += GAUSS + .5 + weights[LOG_STD + k];
            const entropy = logNormalizer - hold * out[0] + (1 - hold) * (conditionalEntropy + gaussianEntropy);
            entropyTotal += entropy;
            loss -= entropyCoefficient * entropy;

            const error = out[VALUE] - step.target, bounded = clamp(error, -8, 8);
            loss += valueCoefficient * (.5 * bounded * bounded + 8 * Math.max(0, Math.abs(error) - 8));
            dOut[VALUE] = scale * valueCoefficient * bounded;
            if (step.riskTargets != null) for (let k = 0; k < RISKS; k++) {
              const index = RISK_OFFSET + k, z = out[index], y = step.riskTargets[k];
              loss += riskCoefficient * (Math.max(0, z) + Math.log1p(Math.exp(-Math.abs(z))) - y * z) / RISKS;
              dOut[index] = scale * riskCoefficient * (sigmoid(z) - y) / RISKS;
            }
          }
          dOut[0] = scale * (dLogp * (Number(chooseHold) - hold) +
            (imitation ? 0 : entropyCoefficient * hold * (1 - hold) * (out[0] + conditionalEntropy + gaussianEntropy)));
          for (let k = 1; k < STRATEGIES; k++) {
            const prob = Math.exp(logits[k]);
            const dPolicy = chooseHold ? 0 : dLogp * (Number(k === step.strategy) - prob);
            const dEntropy = imitation ? 0 : entropyCoefficient * (1 - hold) * prob * (logits[k] + conditionalEntropy);
            dOut[k] = scale * (dPolicy + dEntropy);
          }
          for (let k = 0; k < TRIMS; k++) {
            const z = (step.raw[k] - out[TRIM_OFFSET + k]) / std[k];
            if (!chooseHold) dOut[TRIM_OFFSET + k] = scale * dLogp * z / std[k];
            grad[LOG_STD + k] += scale * ((chooseHold ? 0 : dLogp * (z * z - 1)) -
              (imitation ? 0 : entropyCoefficient * (1 - hold)));
          }
          backward(weights, grad, net, dOut, future);
        }
      }
      maxGradientNorm = Math.max(maxGradientNorm, adam(model, optimizer, grad, learningRate, gradientClip));
      start = end;
    }
  }
  const n = count * epochs;
  return { loss: loss / n, entropy: entropyTotal / n, approxKl: kl / n, clipFraction: clippedCount / n, maxGradientNorm };
}

export class EmergencyTemporalActorCritic {
  constructor(seed = "emergency-temporal-v1", options = {}) {
    if (seed && typeof seed === "object") { options = seed; seed = options.seed ?? "emergency-temporal-v1"; }
    this.seed = String(seed);
    if (!this.seed.length || this.seed.length > 200) throw new RangeError("Invalid emergency PPO seed");
    this.algorithm = EMERGENCY_TEMPORAL_ALGORITHM;
    this.observation = OBSERVATION;
    this.weights = new Float64Array(PARAMETERS);
    this.firstMoment = new Float64Array(PARAMETERS);
    this.secondMoment = new Float64Array(PARAMETERS);
    this.updates = 0;
    this.transitions = 0;
    this.optimizerSteps = 0;
    this.imitation = null;
    const rng = new Random(this.seed);
    for (const { input, output, weights, bias } of denseLayers) {
      const gain = weights === heads.weights ? .18 : 1;
      const limit = gain * Math.sqrt(6 / (input + output));
      for (let i = weights; i < bias; i++) this.weights[i] = rng.range(-limit, limit);
    }
    this.weights.fill(-.7, updateGate.bias, updateGate.bias + MEMORY);
    this.weights.set([Math.log(.24), Math.log(.30), Math.log(.35)], LOG_STD);
    if (options.useImitationWarmup === true) this.warmStart(options.imitationTrajectories, options.imitationOptions);
  }

  forward(obsStack, hiddenState) {
    return outputFor(network(this.weights, observation(obsStack), memory(hiddenState)), this.weights);
  }

  act(obsStack, hiddenState, deterministic = true) {
    if (!deterministic) return this.sample(obsStack, hiddenState, Math.random);
    return this.#decide(obsStack, hiddenState, null);
  }

  sample(obsStack, hiddenState, rng) {
    if (typeof rng !== "function" && typeof rng?.next !== "function")
      throw new TypeError("Emergency PPO sampling requires a random stream");
    return this.#decide(obsStack, hiddenState, rng);
  }

  #decide(obsStack, hiddenState, rng) {
    const net = network(this.weights, observation(obsStack), memory(hiddenState));
    const distribution = probabilities(net.out);
    const output = outputFor(net, this.weights, distribution);
    const { best } = distribution;
    let strategyIndex = best;
    if (rng) {
      let x = uniform(rng);
      strategyIndex = STRATEGIES - 1;
      for (let i = 0; i < STRATEGIES; i++) if ((x -= output.strategyProbabilities[i]) < 0) {
        strategyIndex = i;
        break;
      }
    }
    const exploreTrim = rng && strategyIndex !== 0;
    const rawTrim = exploreTrim ? Float64Array.from(output.rawTrimMean, (mean, i) => mean + output.std[i] * normal(rng)) :
      output.rawTrimMean;
    const continuousTrim = exploreTrim ? trimFor(rawTrim) : output.continuousTrim;
    const action = { strategyIndex, continuousTrim };
    const logp = jointLogp(net.out, this.weights, output.std, distribution, strategyIndex, rawTrim);
    return { ...output, ...action, action, rawTrim, logp };
  }

  /** Steps store obsStack, incoming hiddenState, sampled strategyIndex/rawTrim/logp/value, reward and optional riskTargets.
   *  Trajectory options: { steps, bootstrapValue, advantageGroup, advantageWeight }; set done for terminal returns. */
  updatePpo(trajectories, options = {}) {
    const opts = optimizerOptions(options);
    if (options.useImitationWarmup === true) throw new Error("Run warmStart before collecting on-policy trajectories");
    const sequences = sequenceChunks(trajectories, this.weights, opts, false);
    const result = optimize(this, this, sequences, opts);
    this.transitions += sequences.count;
    this.updates++;
    return { ...result, transitions: sequences.count, updates: this.updates, optimizerSteps: this.optimizerSteps };
  }

  warmStart(trajectories, options = {}) {
    if (this.updates || this.imitation) throw new Error("Warmup requires a new emergency policy");
    const opts = optimizerOptions(options), sequences = sequenceChunks(trajectories, this.weights, opts, true);
    const optimizer = { optimizerSteps: 0, firstMoment: new Float64Array(PARAMETERS),
      secondMoment: new Float64Array(PARAMETERS) };
    const { loss } = optimize(this, optimizer, sequences, opts, true);
    this.imitation = Object.freeze({ transitions: sequences.count, optimizerSteps: optimizer.optimizerSteps, loss });
    return this.imitation;
  }

  toJSON() {
    return {
      schema: 1, algorithm: this.algorithm, observation: this.observation, seed: this.seed,
      updates: this.updates, transitions: this.transitions, optimizerSteps: this.optimizerSteps,
      useImitationWarmup: this.imitation !== null, imitation: this.imitation,
      weights: Array.from(this.weights), firstMoment: Array.from(this.firstMoment), secondMoment: Array.from(this.secondMoment),
    };
  }

  static fromJSON(json) {
    const { imitation } = json ?? {};
    const parameters = (x, min) => Array.isArray(x) && finiteVector(x, PARAMETERS) &&
      x.every(n => n >= min && n <= 1e4);
    if (json?.schema !== 1 || json.algorithm !== EMERGENCY_TEMPORAL_ALGORITHM || json.observation !== OBSERVATION ||
        typeof json.seed !== "string" || !json.seed.length || json.seed.length > 200 ||
        ![json.updates, json.transitions, json.optimizerSteps].every(counter) ||
        json.updates > Math.min(json.transitions, json.optimizerSteps) ||
        (!json.updates && (json.transitions || json.optimizerSteps)) ||
        typeof json.useImitationWarmup !== "boolean" || json.useImitationWarmup !== (imitation !== null) ||
        imitation !== null && (!counter(imitation?.transitions) || !imitation.transitions ||
          !counter(imitation.optimizerSteps) || !imitation.optimizerSteps || !Number.isFinite(imitation.loss)) ||
        !parameters(json.weights, -1e4) || !parameters(json.firstMoment, -1e4) || !parameters(json.secondMoment, 0) ||
        json.weights.slice(LOG_STD).some(n => n < MIN_LOG_STD || n > MAX_LOG_STD))
      throw new TypeError("Incompatible or nonfinite emergency temporal PPO checkpoint");
    const result = new EmergencyTemporalActorCritic(json.seed);
    for (const key of ["updates", "transitions", "optimizerSteps"]) result[key] = json[key];
    for (const key of ["weights", "firstMoment", "secondMoment"]) result[key].set(json[key]);
    if (imitation) result.imitation = Object.freeze({ ...imitation });
    return result;
  }
}

export function inspectTemporalPolicyActivations(policy, obsStack, hiddenState) {
  if (!(policy instanceof EmergencyTemporalActorCritic)) throw new TypeError("Expected an emergency temporal policy");
  const net = network(policy.weights, observation(obsStack), memory(hiddenState));
  const output = outputFor(net, policy.weights), layers = [], topEdges = [], stageEdges = [];
  function nodes(id, activations, names = []) {
    const layer = { id, activations: Array.from(activations), nodes: Array.from(activations, (value, i) =>
      ({ id: `${id}:${i}`, label: names[i] ?? `${id} ${i + 1}`, value })) };
    layers.push(layer);
    return layer.nodes;
  }
  function pushTop(bucket, limit, from, to, weight) {
    const flux = from.value * weight, magnitude = Math.abs(flux);
    if (!magnitude || bucket.length === limit && magnitude <= bucket.at(-1).magnitude) return;
    const position = bucket.findIndex(item => item.magnitude < magnitude);
    bucket.splice(position < 0 ? bucket.length : position, 0, { from: from.id, to: to.id, weight, flux, magnitude });
    if (bucket.length > limit) bucket.pop();
  }
  function edge(from, to, weight, stageBucket = null) {
    pushTop(topEdges, 40, from, to, weight);
    if (stageBucket) pushTop(stageBucket, 12, from, to, weight);
  }
  function wire(spec, from, to, stageBucket = null) {
    for (let row = 0, base = spec.weights; row < to.length; row++, base += from.length)
      for (let j = 0; j < from.length; j++) edge(from[j], to[row], policy.weights[base + j], stageBucket);
  }
  const historyNames = Array.from({ length: INPUT }, (_, i) =>
    `t-${EMERGENCY_TEMPORAL_WINDOW - 1 - Math.floor(i / EMERGENCY_OBS_DIM)}:${EMERGENCY_OBS_FEATURE_NAMES[i % EMERGENCY_OBS_DIM]}`);
  nodes("observation-history", net.obs, historyNames);
  const history = nodes("centered-history", net.projectIn, historyNames), h1 = nodes("projection", net.h1);
  const h2 = nodes("encoding", net.h2), previous = nodes("previous-memory", net.prev);
  const update = nodes("update-gate", net.update), reset = nodes("reset-gate", net.reset);
  const gated = nodes("reset-memory", net.candidateIn.subarray(H2));
  const proposal = nodes("memory-proposal", net.proposal), hidden = nodes("memory", net.hidden);
  const strategies = nodes("strategy", output.strategyLogits, RECOVERY_STRATEGY_CATALOG.map(item => item.id));
  const trims = nodes("trim", output.continuousTrim, TRIM_NAMES), value = nodes("value", [output.value], ["V(s)"]);
  const risks = nodes("risk", output.predictedRisk, EMERGENCY_RISK_NAMES);
  const sInToTrunk = [], sTrunkToGru = [], sGruToHeads = [];
  wire(project, history, h1, sInToTrunk);
  wire(encode, h1, h2);
  wire(updateGate, [...h2, ...previous], update, sTrunkToGru);
  wire(resetGate, [...h2, ...previous], reset, sTrunkToGru);
  wire(candidate, [...h2, ...gated], proposal);
  wire(heads, [...h2, ...hidden], [...strategies, ...trims, ...value, ...risks], sGruToHeads);
  for (let i = 0; i < MEMORY; i++) {
    edge(previous[i], gated[i], net.reset[i]);
    edge(previous[i], hidden[i], 1 - net.update[i]);
    edge(proposal[i], hidden[i], net.update[i], sTrunkToGru);
  }
  stageEdges.push(...sInToTrunk, ...sTrunkToGru, ...sGruToHeads);
  return { layers, topEdges, stageEdges };
}
