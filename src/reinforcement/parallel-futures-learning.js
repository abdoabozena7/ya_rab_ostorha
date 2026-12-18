/**
 * Futures Prior Network (FPN) — the learned component of Parallel Futures (requirement R03).
 *
 * A small mirror-symmetrised MLP trained by expert iteration (tools/train-parallel-futures.mjs): a
 * large-budget reference search labels the planning snapshots that the closed-loop controller actually
 * visits, the network learns from those labels, guides the next round of tight-budget searches (DAgger
 * state aggregation) and is retrained. Inputs are `buildFuturesPriorFeatures(worldState, complexity, gru)`
 * (48 legal observation features, 12 situation-complexity features, the GRU actor-critic's 15 strategy
 * probabilities and its state value). Outputs, consumed by `futuresPriorGuidance()` in
 * parallel-futures-core.js:
 *  - `probs`: proposal prior over the 15 RECOVERY_STRATEGY_CATALOG programs (which futures to explore first);
 *  - `value`: expected discounted closed-loop outcome from this snapshot (Monte-Carlo return target;
 *    about +1 for a safe recovery, negative when collisions follow);
 *  - `deepSearchProb`: probability that a shallow prior-ordered search would materially miss the reference
 *    decision, i.e. that the situation needs deeper exploration.
 *
 * Exact reflection equivariance: outputs are averaged over the snapshot and its left/right mirror
 * (observation map and strategy swap identical to the integrated controller's equivariant GRU wrapper).
 * Inference is deterministic and allocation-free apart from the returned arrays.
 *
 * Browser-safe: no `node:` imports. `loadFuturesPriorFromFile` and `futuresPriorSha256` reach Node built-ins
 * only through `globalThis.process.getBuiltinModule` and are unavailable (throw / null) in a browser.
 */

import { PF_PRIOR_FEATURE_DIM, STRATEGY_COUNT } from "./parallel-futures-core.js";

export const FUTURES_PRIOR_SCHEMA = "parallel-futures-prior-v1";
export const FUTURES_PRIOR_ARCHITECTURE = "fpn-mirror-mlp-v1";
export const FPN_OBS_DIM = 48;
export const FPN_VALUE_OUTPUT = STRATEGY_COUNT;
export const FPN_DEEP_OUTPUT = STRATEGY_COUNT + 1;
export const FPN_OUTPUT_DIM = STRATEGY_COUNT + 2;

/** Left/right reflection of the 48-d observation frame and of the strategy catalogue. */
export const FPN_MIRROR = Object.freeze({
  negateObs: Object.freeze([2, 3, 7, 10, 35, 47]),
  swapObs: Object.freeze([
    Object.freeze([8, 9]),
    Object.freeze([14, 20]),
    Object.freeze([15, 19]),
    Object.freeze([16, 18]),
    Object.freeze([21, 23]),
    Object.freeze([29, 31]),
    Object.freeze([30, 32]),
    Object.freeze([36, 37]),
  ]),
  swapStrategies: Object.freeze([
    Object.freeze([3, 4]),
    Object.freeze([5, 6]),
    Object.freeze([7, 8]),
    Object.freeze([9, 10]),
    Object.freeze([11, 12]),
  ]),
});

const GRU_PROBS_OFFSET = FPN_OBS_DIM + 12;

export const FPN_MIRROR_STRATEGY = Object.freeze(
  Array.from({ length: STRATEGY_COUNT }, (_, i) => {
    for (const [a, b] of FPN_MIRROR.swapStrategies) {
      if (i === a) return b;
      if (i === b) return a;
    }
    return i;
  }),
);

/** Mirror a feature vector (observation reflected, complexity unchanged, GRU prior permuted). */
export function mirrorFuturesPriorFeatures(x, out = new Float64Array(PF_PRIOR_FEATURE_DIM)) {
  for (let i = 0; i < PF_PRIOR_FEATURE_DIM; i++) out[i] = x[i];
  for (const k of FPN_MIRROR.negateObs) out[k] = -x[k];
  for (const [a, b] of FPN_MIRROR.swapObs) {
    out[a] = x[b];
    out[b] = x[a];
  }
  for (let i = 0; i < STRATEGY_COUNT; i++) out[GRU_PROBS_OFFSET + i] = x[GRU_PROBS_OFFSET + FPN_MIRROR_STRATEGY[i]];
  return out;
}

/** Parameter layout of an MLP input -> hidden[0] -> ... -> FPN_OUTPUT_DIM (row-major weights, then bias). */
export function futuresPriorLayout(hidden, input = PF_PRIOR_FEATURE_DIM) {
  const sizes = [input, ...hidden, FPN_OUTPUT_DIM];
  const layers = [];
  let offset = 0;
  for (let l = 0; l + 1 < sizes.length; l++) {
    const nIn = sizes[l];
    const nOut = sizes[l + 1];
    layers.push({ nIn, nOut, w: offset, b: offset + nIn * nOut });
    offset += nIn * nOut + nOut;
  }
  return { sizes, layers, parameterCount: offset };
}

const isFiniteArray = (a, n) => (Array.isArray(a) || ArrayBuffer.isView(a)) && a.length === n && Array.prototype.every.call(a, Number.isFinite);

function softmaxInto(z, out, n) {
  let max = -Infinity;
  for (let i = 0; i < n; i++) if (z[i] > max) max = z[i];
  let sum = 0;
  for (let i = 0; i < n; i++) {
    out[i] = Math.exp(z[i] - max);
    sum += out[i];
  }
  for (let i = 0; i < n; i++) out[i] /= sum;
  return out;
}

const sigmoid = (x) => (x >= 0 ? 1 / (1 + Math.exp(-x)) : Math.exp(x) / (1 + Math.exp(x)));

export class FuturesPriorNetwork {
  /**
   * @param {{ hidden: number[], weights: ArrayLike<number>, normalisation: { mean, std, value: { mean, std } },
   *           id?: string, meta?: object }} spec
   */
  constructor(spec) {
    const hidden = Array.isArray(spec?.hidden) ? spec.hidden.map(Number) : null;
    if (!hidden || !hidden.length || hidden.some((h) => !Number.isInteger(h) || h < 1 || h > 512)) throw new TypeError("Futures Prior Network needs hidden layer sizes");
    const layout = futuresPriorLayout(hidden);
    const norm = spec.normalisation;
    if (!isFiniteArray(spec.weights, layout.parameterCount)) throw new TypeError(`Futures Prior Network expects ${layout.parameterCount} finite weights`);
    if (!norm || !isFiniteArray(norm.mean, PF_PRIOR_FEATURE_DIM) || !isFiniteArray(norm.std, PF_PRIOR_FEATURE_DIM) || Array.prototype.some.call(norm.std, (s) => !(s > 0))) {
      throw new TypeError("Futures Prior Network needs finite input normalisation (positive std)");
    }
    const vMean = Number(norm.value?.mean ?? 0);
    const vStd = Number(norm.value?.std ?? 1);
    if (!Number.isFinite(vMean) || !(vStd > 0)) throw new TypeError("Futures Prior Network needs a finite value normalisation");
    this.hidden = hidden.slice();
    this.layout = layout;
    this.weights = Float64Array.from(spec.weights);
    this.mean = Float64Array.from(norm.mean);
    this.invStd = Float64Array.from(norm.std, (s) => 1 / s);
    this.std = Float64Array.from(norm.std);
    this.valueMean = vMean;
    this.valueStd = vStd;
    this._id = typeof spec.id === "string" && spec.id ? spec.id : "futures-prior-net";
    this.meta = spec.meta ?? null;
    const widest = Math.max(...layout.sizes);
    this._xm = new Float64Array(PF_PRIOR_FEATURE_DIM);
    this._a = new Float64Array(widest);
    this._b = new Float64Array(widest);
    this._z1 = new Float64Array(FPN_OUTPUT_DIM);
    this._z2 = new Float64Array(FPN_OUTPUT_DIM);
    this._logits = new Float64Array(STRATEGY_COUNT);
  }

  get id() {
    return this._id;
  }

  get parameterCount() {
    return this.layout.parameterCount;
  }

  /** Raw single pass on an UNNORMALISED feature vector; writes FPN_OUTPUT_DIM outputs into `out`. */
  forwardRaw(x, out, trace = null) {
    const w = this.weights;
    const layers = this.layout.layers;
    let input = this._a;
    const m = this.mean;
    const is = this.invStd;
    const n0 = layers[0].nIn;
    if (trace) trace.x = trace.x ?? new Float64Array(n0);
    for (let i = 0; i < n0; i++) {
      const v = (x[i] - m[i]) * is[i];
      input[i] = v;
      if (trace) trace.x[i] = v;
    }
    let output = this._b;
    for (let l = 0; l < layers.length; l++) {
      const { nIn, nOut, w: wo, b: bo } = layers[l];
      const last = l === layers.length - 1;
      const dst = last ? out : output;
      for (let r = 0, base = wo; r < nOut; r++, base += nIn) {
        let s = w[bo + r];
        for (let i = 0; i < nIn; i++) s += w[base + i] * input[i];
        dst[r] = last ? s : Math.tanh(s);
      }
      if (trace && !last) {
        trace.h = trace.h ?? [];
        trace.h[l] = trace.h[l] && trace.h[l].length === nOut ? trace.h[l] : new Float64Array(nOut);
        trace.h[l].set(dst.subarray ? dst.subarray(0, nOut) : dst.slice(0, nOut));
      }
      if (!last) {
        const t = input;
        input = output;
        output = t;
      }
    }
    return out;
  }

  /**
   * Mirror-symmetrised raw outputs: policy logits (15), normalised value, deep-search logit.
   * `traces` (optional) receives the activations of both passes for training.
   */
  symmetricOutputs(features, out = new Float64Array(FPN_OUTPUT_DIM), traces = null) {
    const z1 = this.forwardRaw(features, this._z1, traces ? traces[0] : null);
    const xm = mirrorFuturesPriorFeatures(features, this._xm);
    const z2 = this.forwardRaw(xm, this._z2, traces ? traces[1] : null);
    for (let i = 0; i < STRATEGY_COUNT; i++) out[i] = 0.5 * (z1[i] + z2[FPN_MIRROR_STRATEGY[i]]);
    out[FPN_VALUE_OUTPUT] = 0.5 * (z1[FPN_VALUE_OUTPUT] + z2[FPN_VALUE_OUTPUT]);
    out[FPN_DEEP_OUTPUT] = 0.5 * (z1[FPN_DEEP_OUTPUT] + z2[FPN_DEEP_OUTPUT]);
    return out;
  }

  /**
   * Guidance for one decision. `features` = buildFuturesPriorFeatures(...) (PF_PRIOR_FEATURE_DIM numbers).
   * Returns { probs: Float64Array(15), value, deepSearchProb, logits }.
   */
  infer(features) {
    if (!features || features.length !== PF_PRIOR_FEATURE_DIM) throw new TypeError(`Futures Prior Network expects ${PF_PRIOR_FEATURE_DIM} features`);
    const out = this.symmetricOutputs(features, new Float64Array(FPN_OUTPUT_DIM));
    const logits = out.slice(0, STRATEGY_COUNT);
    const probs = softmaxInto(logits, new Float64Array(STRATEGY_COUNT), STRATEGY_COUNT);
    return {
      probs,
      value: out[FPN_VALUE_OUTPUT] * this.valueStd + this.valueMean,
      deepSearchProb: sigmoid(out[FPN_DEEP_OUTPUT]),
      logits,
    };
  }

  toJSON() {
    return {
      schema: FUTURES_PRIOR_SCHEMA,
      status: "trained",
      id: this._id,
      architecture: futuresPriorArchitecture(this.hidden),
      normalisation: { mean: Array.from(this.mean), std: Array.from(this.std), value: { mean: this.valueMean, std: this.valueStd } },
      mirror: { negateObs: FPN_MIRROR.negateObs.slice(), swapObs: FPN_MIRROR.swapObs.map((p) => p.slice()), swapStrategies: FPN_MIRROR.swapStrategies.map((p) => p.slice()) },
      weights: Array.from(this.weights),
      ...(this.meta ? { meta: this.meta } : {}),
    };
  }

  static fromJSON(json) {
    if (!json || json.schema !== FUTURES_PRIOR_SCHEMA) throw new TypeError(`Expected a ${FUTURES_PRIOR_SCHEMA} checkpoint`);
    if (json.status !== "trained") throw new TypeError(`Futures prior checkpoint is not trained (status ${String(json.status)})`);
    const a = json.architecture ?? {};
    if (a.kind !== FUTURES_PRIOR_ARCHITECTURE || a.input !== PF_PRIOR_FEATURE_DIM || a.outputs?.policyLogits !== STRATEGY_COUNT) {
      throw new TypeError("Incompatible Futures Prior Network architecture");
    }
    const m = json.mirror;
    if (m && (JSON.stringify(m.negateObs) !== JSON.stringify(FPN_MIRROR.negateObs) || JSON.stringify(m.swapObs) !== JSON.stringify(FPN_MIRROR.swapObs) || JSON.stringify(m.swapStrategies) !== JSON.stringify(FPN_MIRROR.swapStrategies))) {
      throw new TypeError("Futures Prior Network mirror map differs from this build");
    }
    return new FuturesPriorNetwork({ hidden: a.hidden, weights: json.weights, normalisation: json.normalisation, id: json.id, meta: json.meta ?? null });
  }
}

export function futuresPriorArchitecture(hidden) {
  return {
    kind: FUTURES_PRIOR_ARCHITECTURE,
    input: PF_PRIOR_FEATURE_DIM,
    hidden: hidden.slice(),
    activation: "tanh",
    outputs: { policyLogits: STRATEGY_COUNT, value: 1, deepSearchLogit: 1 },
    parameterCount: futuresPriorLayout(hidden).parameterCount,
    symmetrisation: "outputs averaged over the snapshot and its left/right mirror (FPN_MIRROR)",
    featureBuilder: "buildFuturesPriorFeatures (parallel-futures-core.js): 48 observation + 12 complexity + 15 GRU prior + GRU value",
  };
}

/**
 * Load a checkpoint object. Returns null for the untrained placeholder (or any non-trained status);
 * throws for a checkpoint that claims to be trained but is incompatible or corrupt.
 */
export function loadFuturesPrior(json) {
  if (!json || typeof json !== "object" || json.schema !== FUTURES_PRIOR_SCHEMA || json.status !== "trained") return null;
  return FuturesPriorNetwork.fromJSON(json);
}

function nodeBuiltin(name) {
  const proc = globalThis.process;
  return proc && typeof proc.getBuiltinModule === "function" ? proc.getBuiltinModule(name) : null;
}

/** Node-only: read and load a checkpoint file (null for the untrained placeholder). */
export function loadFuturesPriorFromFile(path) {
  const fs = nodeBuiltin("node:fs");
  if (!fs) throw new Error("loadFuturesPriorFromFile is only available in Node.js (use fetch + loadFuturesPrior in the browser)");
  return loadFuturesPrior(JSON.parse(fs.readFileSync(path, "utf8")));
}

/** Canonical strings hashed into the checkpoint (weights only / all parameters incl. normalisation). */
export function futuresPriorCanonical(json) {
  return {
    weights: JSON.stringify(json.weights),
    parameters: JSON.stringify([json.architecture?.hidden ?? null, json.normalisation?.mean ?? null, json.normalisation?.std ?? null, json.normalisation?.value ?? null, json.weights]),
  };
}

/** Node-only sha256 of the checkpoint weights and parameters; null where node:crypto is unavailable. */
export function futuresPriorSha256(json) {
  const crypto = nodeBuiltin("node:crypto");
  if (!crypto) return null;
  const c = futuresPriorCanonical(json);
  return {
    weightsSha256: crypto.createHash("sha256").update(c.weights).digest("hex"),
    parametersSha256: crypto.createHash("sha256").update(c.parameters).digest("hex"),
  };
}
