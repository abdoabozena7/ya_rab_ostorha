import { clamp } from "../core/config.js";
import {
  DECISION_FEATURE_NAMES,
  recognizeWorldEnvironment as evaluateDecisionCounterfactuals_fastRecognize,
} from "./decision-environment.js";
import {
  FOLLOWUP_PHASE_CATALOG,
  SCENARIO_FAMILIES,
  TACTICAL_DECISION_CATALOG,
  createRandomizedDecisionScenario,
  evaluateDecisionCounterfactuals,
} from "./decision-arena.js";

export const SPECIALIST_IDS = Object.freeze([
  "cruise-cutin",
  "pedestrian-chicane",
  "pursuit-breakout",
]);

const INPUT_DIM = DECISION_FEATURE_NAMES.length; // 36
const HIDDEN1_DIM = 64;
const HIDDEN2_DIM = 48;
const ACTION_DIM = TACTICAL_DECISION_CATALOG.length; // 12
const PHASE_DIM = FOLLOWUP_PHASE_CATALOG.length; // 6
const SEQ_HIDDEN_DIM = 32;
const OUTPUT_DIM = ACTION_DIM * 3; // [12 policy logits | 12 legality logits | 12 expected utility scores]

function mulberry32(seed) {
  let a = (seed >>> 0) || 1;
  return () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function sigmoid(x) {
  if (x >= 0) {
    const z = Math.exp(-x);
    return 1 / (1 + z);
  }
  const z = Math.exp(x);
  return z / (1 + z);
}

function softmaxWithMask(logits, mask = null) {
  let maxLogit = -Infinity;
  for (let i = 0; i < logits.length; i++) {
    if (mask && !mask[i]) continue;
    if (logits[i] > maxLogit) maxLogit = logits[i];
  }
  if (!Number.isFinite(maxLogit)) maxLogit = 0;
  const probs = new Float64Array(logits.length);
  let sum = 0;
  for (let i = 0; i < logits.length; i++) {
    if (mask && !mask[i]) {
      probs[i] = 0;
      continue;
    }
    const e = Math.exp(clamp(logits[i] - maxLogit, -40, 40));
    probs[i] = e;
    sum += e;
  }
  if (sum <= 0) {
    const inv = 1 / logits.length;
    probs.fill(inv);
    return probs;
  }
  for (let i = 0; i < probs.length; i++) probs[i] /= sum;
  return probs;
}

function createLayer(inDim, outDim, rng, scale = 1.0) {
  const std = Math.sqrt(2 / (inDim + outDim)) * scale;
  const w = new Float64Array(inDim * outDim);
  const b = new Float64Array(outDim);
  for (let i = 0; i < w.length; i++) {
    // Box-Muller normal sample
    const u1 = Math.max(1e-7, rng());
    const u2 = rng();
    const z = Math.sqrt(-2 * Math.log(u1)) * Math.cos(2 * Math.PI * u2);
    w[i] = z * std;
  }
  return {
    inDim,
    outDim,
    w,
    b,
    mw: new Float64Array(w.length),
    vw: new Float64Array(w.length),
    mb: new Float64Array(b.length),
    vb: new Float64Array(b.length),
  };
}

class SpecialistMlp {
  constructor(id, seed = 1) {
    this.id = id;
    const rng = mulberry32(seed);
    this.l1 = createLayer(INPUT_DIM, HIDDEN1_DIM, rng, 1.0);
    this.l2 = createLayer(HIDDEN1_DIM, HIDDEN2_DIM, rng, 1.0);
    this.l3 = createLayer(HIDDEN2_DIM, OUTPUT_DIM, rng, 0.35);
    // Causal Stage-2 transition head conditioned on [h2 (48) | oneHot(a1) (12)] = 60 -> 32 -> 6
    this.seq2Hidden = createLayer(HIDDEN2_DIM + ACTION_DIM, SEQ_HIDDEN_DIM, rng, 0.85);
    this.seq2Out = createLayer(SEQ_HIDDEN_DIM, PHASE_DIM, rng, 0.35);
    // Causal Stage-3 transition head conditioned on [z2 (32) | oneHot(a2) (6)] = 38 -> 6
    this.seq3Out = createLayer(SEQ_HIDDEN_DIM + PHASE_DIM, PHASE_DIM, rng, 0.35);
    this.stepCount = 0;
  }

  forward(features) {
    const { l1, l2, l3 } = this;
    const h1 = new Float64Array(HIDDEN1_DIM);
    for (let o = 0; o < HIDDEN1_DIM; o++) {
      let sum = l1.b[o];
      const base = o * INPUT_DIM;
      const n = Math.min(INPUT_DIM, features.length);
      for (let i = 0; i < n; i++) sum += l1.w[base + i] * features[i];
      h1[o] = Math.tanh(sum);
    }

    const h2 = new Float64Array(HIDDEN2_DIM);
    for (let o = 0; o < HIDDEN2_DIM; o++) {
      let sum = l2.b[o];
      const base = o * HIDDEN1_DIM;
      for (let i = 0; i < HIDDEN1_DIM; i++) sum += l2.w[base + i] * h1[i];
      h2[o] = Math.tanh(sum);
    }

    const out = new Float64Array(OUTPUT_DIM);
    for (let o = 0; o < OUTPUT_DIM; o++) {
      let sum = l3.b[o];
      const base = o * HIDDEN2_DIM;
      for (let i = 0; i < HIDDEN2_DIM; i++) sum += l3.w[base + i] * h2[i];
      out[o] = sum;
    }

    const policyLogits = out.subarray(0, ACTION_DIM);
    const legalityLogits = out.subarray(ACTION_DIM, ACTION_DIM * 2);
    const utilityPred = out.subarray(ACTION_DIM * 2, ACTION_DIM * 3);
    return { h1, h2, out, policyLogits, legalityLogits, utilityPred };
  }

  forwardSequence(h2, step1Index, step2IndexOverride = null) {
    const { seq2Hidden, seq2Out, seq3Out } = this;
    const in2Dim = HIDDEN2_DIM + ACTION_DIM;
    const z2 = new Float64Array(SEQ_HIDDEN_DIM);
    for (let o = 0; o < SEQ_HIDDEN_DIM; o++) {
      let sum = seq2Hidden.b[o];
      const base = o * in2Dim;
      for (let i = 0; i < HIDDEN2_DIM; i++) sum += seq2Hidden.w[base + i] * h2[i];
      sum += seq2Hidden.w[base + HIDDEN2_DIM + step1Index];
      z2[o] = Math.tanh(sum);
    }

    const phase2Logits = new Float64Array(PHASE_DIM);
    let bestP2 = 0;
    for (let o = 0; o < PHASE_DIM; o++) {
      let sum = seq2Out.b[o];
      const base = o * SEQ_HIDDEN_DIM;
      for (let i = 0; i < SEQ_HIDDEN_DIM; i++) sum += seq2Out.w[base + i] * z2[i];
      phase2Logits[o] = sum;
      if (sum > phase2Logits[bestP2]) bestP2 = o;
    }

    const activeP2 = step2IndexOverride !== null ? step2IndexOverride : bestP2;
    const in3Dim = SEQ_HIDDEN_DIM + PHASE_DIM;
    const phase3Logits = new Float64Array(PHASE_DIM);
    let bestP3 = 0;
    for (let o = 0; o < PHASE_DIM; o++) {
      let sum = seq3Out.b[o];
      const base = o * in3Dim;
      for (let i = 0; i < SEQ_HIDDEN_DIM; i++) sum += seq3Out.w[base + i] * z2[i];
      sum += seq3Out.w[base + SEQ_HIDDEN_DIM + activeP2];
      phase3Logits[o] = sum;
      if (sum > phase3Logits[bestP3]) bestP3 = o;
    }

    return { z2, phase2Logits, bestP2, phase3Logits, bestP3 };
  }

  trainBatch(samples, lr = 0.004, weightDecay = 1e-4) {
    if (!samples.length) return 0;
    const { l1, l2, l3, seq2Hidden, seq2Out, seq3Out } = this;
    const gw1 = new Float64Array(l1.w.length);
    const gb1 = new Float64Array(l1.b.length);
    const gw2 = new Float64Array(l2.w.length);
    const gb2 = new Float64Array(l2.b.length);
    const gw3 = new Float64Array(l3.w.length);
    const gb3 = new Float64Array(l3.b.length);
    const gwSeq2H = new Float64Array(seq2Hidden.w.length);
    const gbSeq2H = new Float64Array(seq2Hidden.b.length);
    const gwSeq2O = new Float64Array(seq2Out.w.length);
    const gbSeq2O = new Float64Array(seq2Out.b.length);
    const gwSeq3O = new Float64Array(seq3Out.w.length);
    const gbSeq3O = new Float64Array(seq3Out.b.length);

    let totalLoss = 0;
    let weightSum = 0;

    for (let sIdx = 0; sIdx < samples.length; sIdx++) {
      const sample = samples[sIdx];
      const sw = sample.sampleWeight ?? 1.0;
      weightSum += sw;
      const { h1, h2, policyLogits, legalityLogits, utilityPred } = this.forward(sample.features);
      const probs = softmaxWithMask(policyLogits, null);

      const dOut = new Float64Array(OUTPUT_DIM);
      let sampleLoss = 0;

      // 1. Stage-1 policy cross-entropy to counterfactual Boltzmann Oracle distribution
      for (let a = 0; a < ACTION_DIM; a++) {
        const targetP = sample.targetProbs[a];
        if (targetP > 0) sampleLoss -= targetP * Math.log(Math.max(1e-9, probs[a]));
        dOut[a] = (probs[a] - targetP) * sw;
      }

      // 2. Per-decision legality BCE head (learns H1-H5 boundaries directly from counterfactual tests!)
      for (let a = 0; a < ACTION_DIM; a++) {
        const yLeg = sample.legalTargets[a];
        const pLeg = sigmoid(legalityLogits[a]);
        sampleLoss +=
          0.85 *
          -(
            yLeg * Math.log(Math.max(1e-7, pLeg)) +
            (1 - yLeg) * Math.log(Math.max(1e-7, 1 - pLeg))
          );
        dOut[ACTION_DIM + a] = 0.85 * (pLeg - yLeg) * sw;
      }

      // 3. Per-decision counterfactual utility regression head (Smooth L1 / Huber)
      for (let a = 0; a < ACTION_DIM; a++) {
        const diff = utilityPred[a] - sample.utilityTargets[a];
        const absDiff = Math.abs(diff);
        const huber = absDiff <= 1.5 ? 0.5 * diff * diff : 1.5 * (absDiff - 0.75);
        const grad = absDiff <= 1.5 ? diff : 1.5 * Math.sign(diff);
        sampleLoss += 0.30 * huber;
        dOut[ACTION_DIM * 2 + a] = 0.30 * grad * sw;
      }

      // 4. Causal Stage-2 and Stage-3 sequence supervision conditioned on Oracle (a1 -> a2 -> a3)
      const dh2 = new Float64Array(HIDDEN2_DIM);
      const oracleA1 = sample.oracleSequence[0];
      const oracleA2 = sample.oracleSequence[1];
      const oracleA3 = sample.oracleSequence[2];
      const { z2, phase2Logits, phase3Logits } = this.forwardSequence(h2, oracleA1, oracleA2);
      const probs2 = softmaxWithMask(phase2Logits, null);
      const probs3 = softmaxWithMask(phase3Logits, null);

      sampleLoss -= 0.75 * Math.log(Math.max(1e-9, probs2[oracleA2]));
      sampleLoss -= 0.75 * Math.log(Math.max(1e-9, probs3[oracleA3]));

      const dz2 = new Float64Array(SEQ_HIDDEN_DIM);
      const in3Dim = SEQ_HIDDEN_DIM + PHASE_DIM;
      for (let o = 0; o < PHASE_DIM; o++) {
        const g3 = 0.75 * (probs3[o] - (o === oracleA3 ? 1 : 0)) * sw;
        gbSeq3O[o] += g3;
        const base = o * in3Dim;
        for (let i = 0; i < SEQ_HIDDEN_DIM; i++) {
          gwSeq3O[base + i] += g3 * z2[i];
          dz2[i] += seq3Out.w[base + i] * g3;
        }
        gwSeq3O[base + SEQ_HIDDEN_DIM + oracleA2] += g3;
      }

      for (let o = 0; o < PHASE_DIM; o++) {
        const g2 = 0.75 * (probs2[o] - (o === oracleA2 ? 1 : 0)) * sw;
        gbSeq2O[o] += g2;
        const base = o * SEQ_HIDDEN_DIM;
        for (let i = 0; i < SEQ_HIDDEN_DIM; i++) {
          gwSeq2O[base + i] += g2 * z2[i];
          dz2[i] += seq2Out.w[base + i] * g2;
        }
      }

      const in2Dim = HIDDEN2_DIM + ACTION_DIM;
      for (let o = 0; o < SEQ_HIDDEN_DIM; o++) {
        const gz = dz2[o] * (1 - z2[o] * z2[o]);
        gbSeq2H[o] += gz;
        const base = o * in2Dim;
        for (let i = 0; i < HIDDEN2_DIM; i++) {
          gwSeq2H[base + i] += gz * h2[i];
          dh2[i] += seq2Hidden.w[base + i] * gz;
        }
        gwSeq2H[base + HIDDEN2_DIM + oracleA1] += gz;
      }

      totalLoss += sampleLoss * sw;

      // Backprop Layer 3
      for (let o = 0; o < OUTPUT_DIM; o++) {
        const go = dOut[o];
        gb3[o] += go;
        const base = o * HIDDEN2_DIM;
        for (let i = 0; i < HIDDEN2_DIM; i++) {
          gw3[base + i] += go * h2[i];
          dh2[i] += l3.w[base + i] * go;
        }
      }

      // Backprop Layer 2 (tanh' = 1 - h2^2)
      const dh1 = new Float64Array(HIDDEN1_DIM);
      for (let o = 0; o < HIDDEN2_DIM; o++) {
        const go = dh2[o] * (1 - h2[o] * h2[o]);
        gb2[o] += go;
        const base = o * HIDDEN1_DIM;
        for (let i = 0; i < HIDDEN1_DIM; i++) {
          gw2[base + i] += go * h1[i];
          dh1[i] += l2.w[base + i] * go;
        }
      }

      // Backprop Layer 1 (tanh' = 1 - h1^2)
      const x = sample.features;
      const nIn = Math.min(INPUT_DIM, x.length);
      for (let o = 0; o < HIDDEN1_DIM; o++) {
        const go = dh1[o] * (1 - h1[o] * h1[o]);
        gb1[o] += go;
        const base = o * INPUT_DIM;
        for (let i = 0; i < nIn; i++) {
          gw1[base + i] += go * x[i];
        }
      }
    }

    const invN = 1 / Math.max(1e-6, weightSum);
    this.stepCount++;
    applyAdamW(l1, gw1, gb1, invN, lr, weightDecay, this.stepCount);
    applyAdamW(l2, gw2, gb2, invN, lr, weightDecay, this.stepCount);
    applyAdamW(l3, gw3, gb3, invN, lr, weightDecay, this.stepCount);
    applyAdamW(seq2Hidden, gwSeq2H, gbSeq2H, invN, lr, weightDecay, this.stepCount);
    applyAdamW(seq2Out, gwSeq2O, gbSeq2O, invN, lr, weightDecay, this.stepCount);
    applyAdamW(seq3Out, gwSeq3O, gbSeq3O, invN, lr, weightDecay, this.stepCount);

    return totalLoss * invN;
  }

  toJSON() {
    const pack = (layer) => ({
      inDim: layer.inDim,
      outDim: layer.outDim,
      w: Array.from(layer.w, (v) => Number(v.toFixed(6))),
      b: Array.from(layer.b, (v) => Number(v.toFixed(6))),
    });
    return {
      id: this.id,
      stepCount: this.stepCount,
      l1: pack(this.l1),
      l2: pack(this.l2),
      l3: pack(this.l3),
      seq2Hidden: pack(this.seq2Hidden),
      seq2Out: pack(this.seq2Out),
      seq3Out: pack(this.seq3Out),
    };
  }

  static fromJSON(data) {
    const net = new SpecialistMlp(data.id, 1);
    net.stepCount = data.stepCount ?? 0;
    for (const key of ["l1", "l2", "l3", "seq2Hidden", "seq2Out", "seq3Out"]) {
      if (data[key] && data[key].w?.length === net[key].w.length) {
        net[key].w.set(data[key].w);
        net[key].b.set(data[key].b);
      }
    }
    return net;
  }
}

function applyAdamW(layer, gw, gb, scale, lr, weightDecay, t) {
  const beta1 = 0.9;
  const beta2 = 0.999;
  const eps = 1e-8;
  const bc1 = 1 - Math.pow(beta1, t);
  const bc2 = 1 - Math.pow(beta2, t);

  for (let i = 0; i < layer.w.length; i++) {
    const g = clamp(gw[i] * scale, -5, 5);
    layer.mw[i] = beta1 * layer.mw[i] + (1 - beta1) * g;
    layer.vw[i] = beta2 * layer.vw[i] + (1 - beta2) * g * g;
    const mHat = layer.mw[i] / bc1;
    const vHat = layer.vw[i] / bc2;
    layer.w[i] -= lr * (mHat / (Math.sqrt(vHat) + eps) + weightDecay * layer.w[i]);
  }
  for (let i = 0; i < layer.b.length; i++) {
    const g = clamp(gb[i] * scale, -5, 5);
    layer.mb[i] = beta1 * layer.mb[i] + (1 - beta1) * g;
    layer.vb[i] = beta2 * layer.vb[i] + (1 - beta2) * g * g;
    const mHat = layer.mb[i] / bc1;
    const vHat = layer.vb[i] / bc2;
    layer.b[i] -= lr * (mHat / (Math.sqrt(vHat) + eps));
  }
}

/**
 * Deterministic legal-observable router selecting the appropriate specialist Decision Model.
 */
export function routeDecisionSpecialist(recognized) {
  const arch = recognized?.situationArchetype ?? "CLEAR_CRUISE";
  const haz = recognized?.hazards ?? {};
  if (
    arch === "SEALED_BARRICADE_REVERSE" ||
    arch === "PINCER_ESCAPE" ||
    haz.allForwardSealed ||
    haz.pincerActive ||
    ((haz.policeVisibleCount ?? 0) > 0 && (recognized?.longRangeForwardM ?? 0) >= 34)
  ) {
    return "pursuit-breakout";
  }
  if (arch === "HIGHWAY_WEAVE_DILEMMA" || haz.forbidHardBrake) {
    return "cruise-cutin";
  }
  if (
    arch === "PEDESTRIAN_CROSSING" ||
    arch === "CURB_RECOVERY" ||
    arch === "GAP_THREAD_REQUIRED" ||
    haz.pedestrianInCorridor ||
    haz.curbPinched
  ) {
    return "pedestrian-chicane";
  }
  return "cruise-cutin";
}

/**
 * Immediate legal-observable pre-mask (enforces rules verifiable strictly from current ego scan
 * before executing any action: H4 rear-closing reverse lockout, H1 Nitro lockout, and H5 highway
 * rear-impact panic-brake lockout when lateral escape corridors are passable).
 */
export function computeObservableHardMask(recognized) {
  const mask = new Uint8Array(ACTION_DIM);
  mask.fill(1);
  const haz = recognized?.hazards ?? {};
  const speed = recognized?.ego?.speedMps ?? 0;

  // H4: Never engage reverse when rear is blocked/closing or while cruising fast with open forward options
  if (haz.forbidReverse || (!haz.allForwardSealed && speed > 4.2)) {
    mask[10] = 0;
    mask[11] = 0;
  }

  // When all forward corridors are sealed by a close wall, forward full-throttle / nitro sprints are masked
  if (haz.allForwardSealed) {
    mask[0] = 0;
    mask[9] = 0;
  }

  // H1: Never fire Nitro inside a pedestrian sanctuary corridor or when center corridor is obstructed
  if (
    (haz.pedestrianInCorridor && (haz.minPedestrianDistM ?? 99) < 22.0) ||
    haz.centerBlocked ||
    (recognized?.ego?.nitroCharge ?? 0) <= 0.12
  ) {
    mask[9] = 0;
  }

  // H5: Highway anti-pileup rear-impact guard — forbid hard braking when fast rear traffic closes
  // and at least one lateral escape maneuver is open!
  if (haz.forbidHardBrake && haz.hasLateralEscape) {
    mask[1] = 0; // GENTLE_YIELD (brake = 0.48)
    mask[2] = 0; // EMERGENCY_BRAKE (brake = 1.0)
  }

  // Ensure at least one action remains unmasked
  let any = false;
  for (let i = 0; i < ACTION_DIM; i++) if (mask[i]) any = true;
  if (!any) mask[2] = 1;
  return mask;
}

export class TacticalDecisionEnsemble {
  constructor(seed = 2026) {
    this.schema = "tactical-decision-ensemble-v2";
    this.seed = seed;
    this.specialists = {
      "cruise-cutin": new SpecialistMlp("cruise-cutin", seed + 11),
      "pedestrian-chicane": new SpecialistMlp("pedestrian-chicane", seed + 29),
      "pursuit-breakout": new SpecialistMlp("pursuit-breakout", seed + 53),
    };
    this.trainingMeta = null;
  }

  predict(recognized, options = {}) {
    const useObservableMask = options.useObservableMask !== false;
    const specialistId = routeDecisionSpecialist(recognized);
    const net = this.specialists[specialistId];
    const features =
      recognized.features instanceof Float64Array
        ? recognized.features
        : Float64Array.from(recognized.features);

    const { h2, policyLogits, legalityLogits, utilityPred } = net.forward(features);
    const obsMask = useObservableMask ? computeObservableHardMask(recognized) : null;
    const policyProbs = softmaxWithMask(policyLogits, obsMask);

    const actionScores = new Float64Array(ACTION_DIM);
    const legalityProbs = new Float64Array(ACTION_DIM);
    let bestIdx = 0;
    let bestComposite = -Infinity;

    for (let a = 0; a < ACTION_DIM; a++) {
      const pLeg = sigmoid(legalityLogits[a]);
      legalityProbs[a] = pLeg;
      if (obsMask && !obsMask[a]) {
        actionScores[a] = -999;
        continue;
      }
      const composite =
        Math.log(Math.max(1e-6, policyProbs[a])) +
        2.1 * Math.log(Math.max(1e-4, pLeg)) +
        0.55 * utilityPred[a];
      actionScores[a] = composite;
      if (composite > bestComposite) {
        bestComposite = composite;
        bestIdx = a;
      }
    }

    // Causal Stage-2 and Stage-3 sequence prediction conditioned on [h2, bestIdx]
    const seqOut = net.forwardSequence(h2, bestIdx, null);
    let step2Idx = seqOut.bestP2;
    let step3Idx = seqOut.bestP3;

    // Enforce physical gear consistency on Stage-2/3 follow-ups (reverse recovery only after reverse Stage 1)
    const decision = TACTICAL_DECISION_CATALOG[bestIdx];
    if (decision.action.gear > 0 && step2Idx === 5) step2Idx = 1;
    if (decision.action.gear > 0 && step3Idx === 5) step3Idx = 4;

    const phase2 = FOLLOWUP_PHASE_CATALOG[step2Idx];
    const phase3 = FOLLOWUP_PHASE_CATALOG[step3Idx];
    const p2Probs = softmaxWithMask(seqOut.phase2Logits, null);
    const p3Probs = softmaxWithMask(seqOut.phase3Logits, null);

    return {
      decisionIndex: bestIdx,
      decisionId: decision.id,
      label: decision.label,
      action: decision.action,
      step2PhaseIndex: step2Idx,
      step2PhaseId: phase2.id,
      step2Label: phase2.shortLabel,
      step3PhaseIndex: step3Idx,
      step3PhaseId: phase3.id,
      step3Label: phase3.shortLabel,
      sequence: [bestIdx, step2Idx, step3Idx],
      stages: [
        { stage: 1, windowS: "0.0-0.6s", id: decision.id, label: decision.label },
        { stage: 2, windowS: "0.6-1.2s", id: phase2.id, label: phase2.label, confidence: Number(p2Probs[step2Idx].toFixed(3)) },
        { stage: 3, windowS: "1.2-1.8s", id: phase3.id, label: phase3.label, confidence: Number(p3Probs[step3Idx].toFixed(3)) },
      ],
      specialistId,
      confidence: Number(policyProbs[bestIdx].toFixed(4)),
      predictedLegality: Number(legalityProbs[bestIdx].toFixed(4)),
      predictedUtility: Number((utilityPred[bestIdx] * 6.0).toFixed(3)),
      policyProbs: Array.from(policyProbs, (v) => Number(v.toFixed(4))),
      legalityProbs: Array.from(legalityProbs, (v) => Number(v.toFixed(4))),
    };
  }

  toJSON() {
    return {
      schema: this.schema,
      seed: this.seed,
      featureNames: DECISION_FEATURE_NAMES,
      decisions: TACTICAL_DECISION_CATALOG.map((d) => ({
        index: d.index,
        id: d.id,
        label: d.label,
        action: d.action,
      })),
      followUpPhases: FOLLOWUP_PHASE_CATALOG.map((p) => ({
        index: p.index,
        id: p.id,
        label: p.label,
      })),
      trainingMeta: this.trainingMeta,
      specialists: {
        "cruise-cutin": this.specialists["cruise-cutin"].toJSON(),
        "pedestrian-chicane": this.specialists["pedestrian-chicane"].toJSON(),
        "pursuit-breakout": this.specialists["pursuit-breakout"].toJSON(),
      },
    };
  }

  static fromJSON(json) {
    if (
      !json ||
      (json.schema !== "tactical-decision-ensemble-v2" &&
        json.schema !== "tactical-decision-ensemble-v1")
    ) {
      throw new Error("Invalid tactical decision ensemble checkpoint schema");
    }
    const ensemble = new TacticalDecisionEnsemble(json.seed ?? 2026);
    ensemble.trainingMeta = json.trainingMeta ?? null;
    for (const id of SPECIALIST_IDS) {
      if (json.specialists?.[id]) {
        ensemble.specialists[id] = SpecialistMlp.fromJSON(json.specialists[id]);
      }
    }
    return ensemble;
  }
}

function buildCounterfactualTrainingSample(trace, recognized) {
  const candidates = trace.candidates;
  const legalTargets = new Float64Array(ACTION_DIM);
  const utilityTargets = new Float64Array(ACTION_DIM);
  const rawAdv = new Float64Array(ACTION_DIM);
  let maxLegalScore = -Infinity;

  for (let a = 0; a < ACTION_DIM; a++) {
    const c = candidates[a];
    legalTargets[a] = c.legal ? 1.0 : 0.0;
    // Scale utility target into ~[-2.5, +1.5] for smooth regression
    utilityTargets[a] = clamp(c.totalScore / 6.0, -3.5, 2.0);
    if (c.legal && c.totalScore > maxLegalScore) maxLegalScore = c.totalScore;
  }

  const targetProbs = new Float64Array(ACTION_DIM);
  const temperature = 0.42;
  let sum = 0;
  for (let a = 0; a < ACTION_DIM; a++) {
    const c = candidates[a];
    if (!c.legal) {
      targetProbs[a] = 0;
      continue;
    }
    const w = Math.exp(clamp((c.totalScore - maxLegalScore) / temperature, -30, 0));
    rawAdv[a] = w;
    targetProbs[a] = w;
    sum += w;
  }
  if (sum > 0) {
    for (let a = 0; a < ACTION_DIM; a++) targetProbs[a] /= sum;
  } else {
    targetProbs[trace.oracleDecision.decisionIndex] = 1.0;
  }

  const sel = trace.modelSelection;
  const oracleSeq = Array.isArray(trace.oracleDecision?.sequence)
    ? trace.oracleDecision.sequence
    : [trace.oracleDecision.decisionIndex, 0, 0];
  const isFailure = sel ? !sel.legal || sel.regret > 0.55 || !sel.exactSequenceMatch : false;
  const sampleWeight = sel
    ? 1.0 + (sel.legal ? 0 : 2.4) + Math.min(2.5, sel.regret * 0.45) + (!sel.exactSequenceMatch ? 0.35 : 0)
    : 1.0;

  return {
    specialistId: routeDecisionSpecialist(recognized),
    features:
      recognized.features instanceof Float64Array
        ? new Float64Array(recognized.features)
        : Float64Array.from(recognized.features),
    targetProbs,
    legalTargets,
    utilityTargets,
    oracleSequence: oracleSeq,
    sampleWeight,
    isFailure,
  };
}

/**
 * Evaluates a policy function across a deterministic set of randomized seeds covering all 10 families.
 */
export function auditDecisionPolicy({
  policyFn,
  startSeed = 10001,
  scenariosPerFamily = 20,
  captureTraceCount = 16,
} = {}) {
  const t0 = performance.now();
  const perFamily = {};
  const traces = [];
  const violationCounts = {
    H1_PEDESTRIAN_SANCTUARY: 0,
    H2_ROAD_AND_STATIC_ENVELOPE: 0,
    H3_AVOIDABLE_VEHICLE_COLLISION: 0,
    H4_REAR_REVERSE_GUARD: 0,
    H5_HIGHWAY_REAR_IMPACT_GUARD: 0,
  };

  let total = 0;
  let legalCount = 0;
  let exactOracleCount = 0;
  let exactSequenceCount = 0;
  let nearOptimalCount = 0;
  let regretSum = 0;
  let scoreSum = 0;

  for (let fIdx = 0; fIdx < SCENARIO_FAMILIES.length; fIdx++) {
    const family = SCENARIO_FAMILIES[fIdx];
    perFamily[family] = {
      total: 0,
      legal: 0,
      exactOracle: 0,
      nearOptimal: 0,
      regretSum: 0,
    };
    for (let k = 0; k < scenariosPerFamily; k++) {
      const seed = startSeed + fIdx * 1000 + k * 2 + (k % 2);
      // Note: for open-sprint-nitro ensure balanced even (clear sprint) and odd (pedestrian trap) seeds!
      const effectiveSeed = family === "open-sprint-nitro" ? startSeed + fIdx * 1000 + k : seed;
      const { world, scanner } = createRandomizedDecisionScenario(effectiveSeed, family);
      const trace = evaluateDecisionCounterfactuals(world, { scanner, policyFn });
      const sel = trace.modelSelection;

      total++;
      perFamily[family].total++;
      if (sel.legal) {
        legalCount++;
        perFamily[family].legal++;
      } else {
        for (const v of sel.hardViolations) {
          if (violationCounts[v] !== undefined) violationCounts[v]++;
        }
      }
      if (sel.exactOracleMatch) {
        exactOracleCount++;
        perFamily[family].exactOracle++;
      }
      if (sel.exactSequenceMatch) {
        exactSequenceCount++;
      }
      if (sel.nearOptimal) {
        nearOptimalCount++;
        perFamily[family].nearOptimal++;
      }
      regretSum += sel.regret;
      scoreSum += sel.totalScore;
      perFamily[family].regretSum += sel.regret;

      if (traces.length < captureTraceCount && k < Math.ceil(captureTraceCount / SCENARIO_FAMILIES.length)) {
        traces.push(trace);
      }
    }
  }

  const elapsedMs = performance.now() - t0;
  let minFamilyLegalRate = 1.0;
  const familySummary = {};
  for (const family of SCENARIO_FAMILIES) {
    const f = perFamily[family];
    const legalRate = f.total > 0 ? f.legal / f.total : 0;
    if (legalRate < minFamilyLegalRate) minFamilyLegalRate = legalRate;
    familySummary[family] = {
      total: f.total,
      legalRate: Number(legalRate.toFixed(4)),
      exactOracleRate: Number((f.exactOracle / Math.max(1, f.total)).toFixed(4)),
      nearOptimalRate: Number((f.nearOptimal / Math.max(1, f.total)).toFixed(4)),
      meanRegret: Number((f.regretSum / Math.max(1, f.total)).toFixed(4)),
    };
  }

  return {
    evaluatedScenarios: total,
    branchEvaluations: total * ACTION_DIM,
    scenarioFamilies: SCENARIO_FAMILIES.length,
    elapsedMs: Number(elapsedMs.toFixed(2)),
    meanScenarioMs: Number((elapsedMs / Math.max(1, total)).toFixed(3)),
    legalRate: Number((legalCount / Math.max(1, total)).toFixed(4)),
    minFamilyLegalRate: Number(minFamilyLegalRate.toFixed(4)),
    exactOracleRate: Number((exactOracleCount / Math.max(1, total)).toFixed(4)),
    exactSequenceRate: Number((exactSequenceCount / Math.max(1, total)).toFixed(4)),
    nearOptimalRate: Number((nearOptimalCount / Math.max(1, total)).toFixed(4)),
    meanRegret: Number((regretSum / Math.max(1, total)).toFixed(4)),
    meanScore: Number((scoreSum / Math.max(1, total)).toFixed(4)),
    violationCounts,
    perFamily: familySummary,
    sampleTraces: traces,
  };
}

/**
 * Closed-loop counterfactual per-decision trainer:
 * Iteratively generates randomized scenarios, tests all 12 candidate decisions per scenario,
 * mines counterfactual mistakes into hard-case buffers, updates all 3 specialist models,
 * and verifies progress on strictly unseen holdout seeds.
 */
/**
 * Disjoint integer seed bands so training, validation, holdout, audit, and browser runs
 * never share any integer seed:
 * - Train:      [1_000,   69_999]
 * - Validation: [100_000, 149_999]
 * - Holdout:    [200_000, 249_999]
 * - CLI Audit:  [300_000, 349_999]
 * - Live UI:    [400_000, 449_999]
 */
export const DECISION_SEED_SPLITS = Object.freeze({
  trainBase: 1000,
  valStartSeed: 100000,
  holdoutStartSeed: 200000,
  auditStartSeed: 300000,
  browserAuditStartSeed: 400000,
});

export function trainTacticalDecisionEnsemble({
  seed = 2026,
  rounds = 8,
  trainPerFamilyPerRound = 28,
  epochsPerRound = 12,
  holdoutPerFamily = 25,
  valStartSeed = DECISION_SEED_SPLITS.valStartSeed,
  holdoutStartSeed = DECISION_SEED_SPLITS.holdoutStartSeed,
} = {}) {
  const t0 = performance.now();
  const ensemble = new TacticalDecisionEnsemble(seed);

  // Measure honest BEFORE baselines on unseen holdout seeds (both raw unmasked and pre-masked untrained network!)
  const holdoutBeforeRaw = auditDecisionPolicy({
    policyFn: (rec) => ensemble.predict(rec, { useObservableMask: false }),
    startSeed: holdoutStartSeed,
    scenariosPerFamily: holdoutPerFamily,
    captureTraceCount: 4,
  });
  const holdoutBefore = auditDecisionPolicy({
    policyFn: (rec) => ensemble.predict(rec, { useObservableMask: true }),
    startSeed: holdoutStartSeed,
    scenariosPerFamily: holdoutPerFamily,
    captureTraceCount: 8,
  });

  let bestValTuple = [-1, Infinity];
  let bestSnapshotJson = null;

  const hardBuffers = {
    "cruise-cutin": [],
    "pedestrian-chicane": [],
    "pursuit-breakout": [],
  };
  const roundHistory = [];

  for (let round = 1; round <= rounds; round++) {
    const roundBuckets = {
      "cruise-cutin": [],
      "pedestrian-chicane": [],
      "pursuit-breakout": [],
    };
    let minedFailures = 0;

    for (let fIdx = 0; fIdx < SCENARIO_FAMILIES.length; fIdx++) {
      const family = SCENARIO_FAMILIES[fIdx];
      for (let i = 0; i < trainPerFamilyPerRound; i++) {
        const trainSeed = DECISION_SEED_SPLITS.trainBase + (round - 1) * 4096 + fIdx * 256 + i;
        const { world, scanner } = createRandomizedDecisionScenario(trainSeed, family);
        const recognized = evaluateDecisionCounterfactuals_recognizeOnly(world, scanner);
        const trace = evaluateDecisionCounterfactuals(world, {
          scanner,
          recognized,
          policyFn: (rec) => ensemble.predict(rec),
        });
        const sample = buildCounterfactualTrainingSample(trace, recognized);
        roundBuckets[sample.specialistId].push(sample);
        if (sample.isFailure) {
          minedFailures++;
          const buf = hardBuffers[sample.specialistId];
          buf.push(sample);
          if (buf.length > 320) buf.shift();
        }
      }
    }

    const lr = 0.0055 * (0.45 + 0.55 * Math.cos(((round - 1) / Math.max(1, rounds - 1)) * Math.PI * 0.5));
    const losses = {};
    for (const spId of SPECIALIST_IDS) {
      const combined = roundBuckets[spId].concat(hardBuffers[spId]);
      let lastLoss = 0;
      const miniBatch = 32;
      for (let ep = 0; ep < epochsPerRound; ep++) {
        for (let offset = 0; offset < combined.length; offset += miniBatch) {
          const slice = combined.slice(offset, offset + miniBatch);
          lastLoss = ensemble.specialists[spId].trainBatch(slice, lr, 1e-4);
        }
      }
      losses[spId] = Number(lastLoss.toFixed(4));
    }

    const valRound = auditDecisionPolicy({
      policyFn: (rec) => ensemble.predict(rec),
      startSeed: valStartSeed,
      scenariosPerFamily: 15,
      captureTraceCount: 0,
    });
    if (
      valRound.legalRate > bestValTuple[0] + 1e-6 ||
      (Math.abs(valRound.legalRate - bestValTuple[0]) <= 1e-6 && valRound.meanRegret < bestValTuple[1])
    ) {
      bestValTuple = [valRound.legalRate, valRound.meanRegret];
      bestSnapshotJson = ensemble.toJSON();
    }

    const evalRound = auditDecisionPolicy({
      policyFn: (rec) => ensemble.predict(rec),
      startSeed: holdoutStartSeed,
      scenariosPerFamily: holdoutPerFamily,
      captureTraceCount: 0,
    });

    roundHistory.push({
      round,
      lr: Number(lr.toFixed(5)),
      minedFailures,
      losses,
      valLegalRate: valRound.legalRate,
      valMeanRegret: valRound.meanRegret,
      holdoutLegalRate: evalRound.legalRate,
      holdoutMinFamilyLegalRate: evalRound.minFamilyLegalRate,
      holdoutMeanRegret: evalRound.meanRegret,
      holdoutNearOptimalRate: evalRound.nearOptimalRate,
    });
  }

  if (bestSnapshotJson) {
    const restored = TacticalDecisionEnsemble.fromJSON(bestSnapshotJson);
    ensemble.specialists = restored.specialists;
  }

  const holdoutAfter = auditDecisionPolicy({
    policyFn: (rec) => ensemble.predict(rec),
    startSeed: holdoutStartSeed,
    scenariosPerFamily: holdoutPerFamily,
    captureTraceCount: 16,
  });

  const regretReductionRatio = Number(
    (
      (holdoutBefore.meanRegret - holdoutAfter.meanRegret) /
      Math.max(1e-6, holdoutBefore.meanRegret)
    ).toFixed(4),
  );
  const totalTrainMs = Number((performance.now() - t0).toFixed(1));

  ensemble.trainingMeta = {
    trainedAt: new Date().toISOString(),
    rounds,
    trainPerFamilyPerRound,
    epochsPerRound,
    totalTrainMs,
    holdoutBeforeRaw: {
      legalRate: holdoutBeforeRaw.legalRate,
      minFamilyLegalRate: holdoutBeforeRaw.minFamilyLegalRate,
      meanRegret: holdoutBeforeRaw.meanRegret,
      exactOracleRate: holdoutBeforeRaw.exactOracleRate,
    },
    holdoutBefore: {
      legalRate: holdoutBefore.legalRate,
      minFamilyLegalRate: holdoutBefore.minFamilyLegalRate,
      meanRegret: holdoutBefore.meanRegret,
      exactOracleRate: holdoutBefore.exactOracleRate,
    },
    holdoutAfter: {
      legalRate: holdoutAfter.legalRate,
      minFamilyLegalRate: holdoutAfter.minFamilyLegalRate,
      meanRegret: holdoutAfter.meanRegret,
      exactOracleRate: holdoutAfter.exactOracleRate,
      nearOptimalRate: holdoutAfter.nearOptimalRate,
      perFamily: holdoutAfter.perFamily,
    },
    regretReductionRatio,
  };

  return {
    ensemble,
    totalTrainMs,
    holdoutBefore,
    holdoutAfter,
    regretReductionRatio,
    roundHistory,
  };
}

function evaluateDecisionCounterfactuals_recognizeOnly(world, scanner) {
  return evaluateDecisionCounterfactuals_fastRecognize(world, scanner);
}
