import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

import { build } from "esbuild";

import {
  FPN_MIRROR_STRATEGY,
  FUTURES_PRIOR_SCHEMA,
  FuturesPriorNetwork,
  futuresPriorLayout,
  futuresPriorSha256,
  loadFuturesPrior,
  loadFuturesPriorFromFile,
  mirrorFuturesPriorFeatures,
} from "../src/reinforcement/parallel-futures-learning.js";
import {
  PF_PRIOR_FEATURE_DIM,
  STRATEGY_COUNT,
  buildFuturesPriorFeatures,
  combineProposalPrior,
  futuresPriorGuidance,
  resolvePfConfig,
} from "../src/reinforcement/parallel-futures-core.js";
import { SEED_RANGES, checkSeedDisjointness } from "../tools/train-parallel-futures.mjs";

const MODULE_URL = new URL("../src/reinforcement/parallel-futures-learning.js", import.meta.url);
const CHECKPOINT_URL = new URL("../public/threejs/parallel-futures-prior-v1.json", import.meta.url);

function tinyNetwork(id = "unit-fpn") {
  const hidden = [8, 6];
  const n = futuresPriorLayout(hidden).parameterCount;
  const weights = Array.from({ length: n }, (_, i) => Math.sin(1.7 * i + 0.3) * 0.4);
  const mean = Array.from({ length: PF_PRIOR_FEATURE_DIM }, () => 0);
  const std = Array.from({ length: PF_PRIOR_FEATURE_DIM }, () => 1);
  return new FuturesPriorNetwork({ hidden, weights, normalisation: { mean, std, value: { mean: -0.2, std: 0.7 } }, id });
}

const features = (k = 1) => Float32Array.from({ length: PF_PRIOR_FEATURE_DIM }, (_, i) => Math.cos(0.37 * i * k) * 0.8);

test("toJSON/fromJSON round trip preserves parameters, identity and outputs", () => {
  const net = tinyNetwork();
  const json = JSON.parse(JSON.stringify(net.toJSON()));
  assert.equal(json.schema, FUTURES_PRIOR_SCHEMA);
  assert.equal(json.status, "trained");
  assert.equal(json.architecture.input, PF_PRIOR_FEATURE_DIM);
  const copy = FuturesPriorNetwork.fromJSON(json);
  assert.equal(copy.id, net.id);
  assert.deepEqual(Array.from(copy.weights), Array.from(net.weights));
  const x = features();
  const a = net.infer(x);
  const b = copy.infer(x);
  assert.deepEqual(Array.from(a.probs), Array.from(b.probs));
  assert.equal(a.value, b.value);
  assert.equal(a.deepSearchProb, b.deepSearchProb);
  assert.throws(() => FuturesPriorNetwork.fromJSON({ ...json, weights: json.weights.slice(1) }), /finite weights/);
  assert.throws(() => FuturesPriorNetwork.fromJSON({ ...json, architecture: { ...json.architecture, input: 75 } }), /architecture/);
});

test("infer returns a deterministic, normalised, reflection-equivariant guidance record", () => {
  const net = tinyNetwork();
  const x = features(2);
  const r = net.infer(x);
  assert.equal(r.probs.length, STRATEGY_COUNT);
  const sum = r.probs.reduce((s, p) => s + p, 0);
  assert.ok(Math.abs(sum - 1) < 1e-12, `probabilities sum to ${sum}`);
  assert.ok(r.probs.every((p) => p > 0 && p < 1));
  assert.ok(Number.isFinite(r.value));
  assert.ok(r.deepSearchProb >= 0 && r.deepSearchProb <= 1);
  const again = net.infer(Float32Array.from(x));
  assert.deepEqual(Array.from(again.probs), Array.from(r.probs));
  assert.equal(again.value, r.value);
  assert.equal(again.deepSearchProb, r.deepSearchProb);
  const m = net.infer(mirrorFuturesPriorFeatures(x));
  for (let i = 0; i < STRATEGY_COUNT; i++) assert.ok(Math.abs(m.probs[i] - r.probs[FPN_MIRROR_STRATEGY[i]]) < 1e-12, "left/right mirror swaps the strategy prior");
  assert.ok(Math.abs(m.value - r.value) < 1e-12);
  assert.throws(() => net.infer(new Float32Array(PF_PRIOR_FEATURE_DIM - 1)), /features/);
});

test("the untrained placeholder and foreign objects load as null; a corrupt trained checkpoint is refused", () => {
  assert.equal(loadFuturesPrior({ schema: FUTURES_PRIOR_SCHEMA, status: "untrained-placeholder", note: "placeholder" }), null);
  assert.equal(loadFuturesPrior(null), null);
  assert.equal(loadFuturesPrior({ schema: "something-else", status: "trained" }), null);
  const json = tinyNetwork().toJSON();
  assert.throws(() => loadFuturesPrior({ ...json, weights: json.weights.map((w, i) => (i === 3 ? Number.NaN : w)) }), /finite weights/);
});

test("feature width matches the kit and the network plugs into futuresPriorGuidance / combineProposalPrior", () => {
  const net = tinyNetwork("unit-fpn-guidance");
  const complexity = { score: 0.5, hazardCount: 3, interactingParticipants: 4, vruCount: 0, heavyCount: 1, occludedZones: 0, urgency: 0.6, timeAvailableS: 2.1, uncertainty: 0.2, modeAmbiguity: 0.3, diversity: 0.66, participantCount: 6 };
  const gruProbs = Float64Array.from({ length: STRATEGY_COUNT }, (_, i) => (i === 2 ? 0.44 : 0.04));
  const gru = { probs: gruProbs, value: 12 };
  const ws = { observationVector: Float32Array.from({ length: 48 }, (_, i) => Math.sin(i) * 0.5) };
  const x = buildFuturesPriorFeatures(ws, complexity, gru);
  assert.equal(x.length, PF_PRIOR_FEATURE_DIM);
  assert.equal(net.toJSON().architecture.input, PF_PRIOR_FEATURE_DIM);
  const cfg = resolvePfConfig();
  const learned = futuresPriorGuidance(ws, complexity, gru, { futuresPrior: net }, cfg);
  assert.equal(learned.source, "unit-fpn-guidance");
  assert.deepEqual(Array.from(learned.probs), Array.from(net.infer(x).probs));
  const mixed = combineProposalPrior(gru, learned, cfg);
  assert.equal(mixed.source, "futures-prior", "the network leads the proposal prior (it already sees the PPO probabilities)");
  assert.deepEqual(Array.from(mixed.probs, (p) => +p.toFixed(12)), Array.from(learned.probs, (p) => +((p + 0.02 / STRATEGY_COUNT) / 1.02).toFixed(12)));
  const blended = combineProposalPrior(gru, learned, resolvePfConfig({ rlPriorMix: 0.4 }));
  assert.equal(blended.source, "gru+futures-prior");
  assert.ok(Math.abs(blended.probs[2] - mixed.probs[2]) > 1e-3, "a non-zero PPO mix changes the proposal prior");
  const off = futuresPriorGuidance(ws, complexity, gru, { futuresPrior: net }, resolvePfConfig({ learning: { useLearnedPrior: false } }));
  assert.equal(off, null, "the learned-prior ablation flag disables the network");
});

test("the shipped checkpoint is trained, loads, matches its sha256 and records disjoint training seeds", () => {
  const json = JSON.parse(readFileSync(CHECKPOINT_URL, "utf8"));
  const net = loadFuturesPriorFromFile(CHECKPOINT_URL);
  assert.ok(net instanceof FuturesPriorNetwork, "shipped checkpoint must be a trained Futures Prior Network");
  assert.equal(net.id, json.id);
  const h = futuresPriorSha256(json);
  assert.equal(h.weightsSha256, json.weightsSha256);
  assert.equal(h.parametersSha256, json.parametersSha256);
  assert.ok(json.training.iterations >= 2, "at least two expert-iteration rounds");
  assert.deepEqual(json.training.seedRanges.training, SEED_RANGES.training);
  const seeds = checkSeedDisjointness(json.training.seedsUsed);
  assert.ok(seeds.ok, seeds.issues.join("; "));
  const r = net.infer(features(3));
  assert.ok(Math.abs(r.probs.reduce((s, p) => s + p, 0) - 1) < 1e-12);
  // inference is tiny: best batch well below 0.05 ms per call
  const x = features(4);
  for (let i = 0; i < 500; i++) net.infer(x);
  let best = Infinity;
  for (let b = 0; b < 7; b++) {
    const t0 = performance.now();
    for (let i = 0; i < 1000; i++) net.infer(x);
    best = Math.min(best, (performance.now() - t0) / 1000);
  }
  assert.ok(best < 0.05, `inference ${best.toFixed(4)} ms per call`);
});

test("the module is browser-safe: no node: imports and it bundles for the browser", async () => {
  const src = readFileSync(MODULE_URL, "utf8");
  assert.doesNotMatch(src, /from\s+["']node:/);
  assert.doesNotMatch(src, /import\(\s*["']node:/);
  assert.doesNotMatch(src, /\brequire\(/);
  const out = await build({ entryPoints: [MODULE_URL.pathname.replace(/^\/([A-Za-z]:)/, "$1")], bundle: true, platform: "browser", format: "esm", write: false, logLevel: "silent" });
  assert.equal(out.errors.length, 0);
  assert.doesNotMatch(out.outputFiles[0].text, /from\s*["']node:/);
});
