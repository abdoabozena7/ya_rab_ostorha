import { clamp } from "../core/config.js";
import { RECOVERY_STRATEGY_CATALOG as CATALOG } from "./emergency-contracts.js";
import { DEFAULT_HORIZON_S, selectBestRollout } from "./emergency-decision-candidates.js";
import {
  DIRECTION_OF_INDEX,
  EMERGENCY_BRAKING_STRATEGY_INDEX as BRAKE,
  MAINTAIN_STRATEGY_INDEX as MAINTAIN,
  MINIMUM_RISK_STRATEGY_INDEX as MINIMUM_RISK,
  REVERSE_STRATEGY_INDEX as REVERSE,
  annotateContingency,
  assessSituationComplexity,
  branchFutures,
  catalogFuture,
  combineProposalPrior,
  computeExplorationBudget,
  coverageIndices,
  createFuturesEvaluator,
  directionClass,
  futuresPriorGuidance,
  rankByPrior,
  selectFuture,
  sequenceFuture,
  temporalPolicyGuidance,
  variantFuture,
} from "./parallel-futures-core.js";

export const ENGINE_ID = "cem";

const indexOf = (id) => CATALOG.findIndex((s) => s.id === id);
const DECEL = indexOf("CONTROLLED_DECELERATION");
const WAIT_LEFT = indexOf("STAGED_DELAYED_BYPASS_LEFT");
const WAIT_RIGHT = indexOf("STAGED_DELAYED_BYPASS_RIGHT");
const COMBINED_LEFT = indexOf("COMBINED_BRAKE_STEER_LEFT");
const COMBINED_RIGHT = indexOf("COMBINED_BRAKE_STEER_RIGHT");
const COMBINED = [COMBINED_LEFT, COMBINED_RIGHT];
const MOMENTUM = [indexOf("VERIFIED_ESCAPE_LEFT_MOMENTUM"), indexOf("VERIFIED_ESCAPE_RIGHT_MOMENTUM")];
const HEADS = [MAINTAIN, DECEL, BRAKE, WAIT_LEFT, WAIT_RIGHT, MINIMUM_RISK];
const STRATIFIED_BATCH = { simple: 2, moderate: 5, complex: 8, extreme: 10 };
const MAX_ROUNDS = { simple: 2, moderate: 3, complex: 4, extreme: 5 };
const LEARNED_LEAD_ANCHORS = 3;
// Switch time, lateral shift magnitude, tail brake/steer scale, head brake scale.
const SIGMA = [0.22, 1.15, 0.23, 0.18, 0.25];
const MIN_SIGMA = [0.06, 0.18, 0.07, 0.05, 0.08];
const isNum = Number.isFinite;

function sampler({ tick, ego }) {
  let state = tick | 0;
  for (const v of [ego.x, ego.z, ego.heading]) {
    state = Math.imul(state ^ Math.round(v * 1e4), 0x9e3779b1);
    state ^= state >>> 16;
  }
  if (!state) state = 0x6d2b79f5;
  return () => {
    state ^= state << 13;
    state ^= state >>> 17;
    state ^= state << 5;
    return (state >>> 0) / 4294967296;
  };
}

function draw(modes, random) {
  let u = random();
  for (const m of modes) {
    u -= m.p;
    if (u < 0) return m;
  }
  return modes[modes.length - 1];
}

function roadBounds({ road, surface, ego }) {
  const grip = clamp(surface?.gripFactor ?? ego.gripFactor ?? 1, 0.3, 1.2);
  const curb = 1.18 + 0.90 * Math.max(0, 1 - grip);
  return road?.known
    ? [Math.max(0, road.leftMarginM - curb), Math.max(0, road.rightMarginM - curb)]
    : [6.5, 6.5];
}

const roomFor = (index, bounds) => bounds[(CATALOG[index].lateralOffsetM ?? 0) < 0 ? 1 : 0];

function anchorOrder(world, context, prior, ranked, coverage, complexity) {
  const hz = world.hazards ?? {};
  const front = (hz.frontTtcS ?? 6) < 2.8 || hz.centerBlocked || hz.vruInPath;
  const lane = front && !hz.forbidHardBrake ? BRAKE : (front || complexity.occludedZones ? DECEL : MAINTAIN);
  const allowed = new Set(ranked);
  const order = new Map();
  const priorOrigin = prior.source === "uniform" ? "coverage" : prior.source === "futures-prior" ? "learned-prior" : "rl-prior";
  const add = (i, origin = "coverage") => {
    if (allowed.has(i) && !order.has(i)) order.set(i, { index: i, origin });
  };
  // The heuristic lane anchor goes first (so a confidently wrong proposal can still be pruned by its prefix);
  // the Futures Prior Network (expert iteration) then proposes its top three programs ahead of direction coverage.
  add(lane);
  if (prior.source === "futures-prior" || prior.source === "gru+futures-prior") {
    for (const i of ranked.slice(0, LEARNED_LEAD_ANCHORS)) add(i, priorOrigin);
  }
  add(ranked[0], priorOrigin);
  if (complexity.level === "simple") add(front ? DECEL : MAINTAIN);
  if (ranked[0] === lane) add(front ? MAINTAIN : DECEL);
  for (const i of coverage) if (Math.abs(CATALOG[i].lateralOffsetM) > 0.2) add(i);
  add(DECEL);
  if (front) for (const i of rankByPrior(prior.probs, COMBINED)) add(i);
  add(context.previousStrategyIndex, "warm-start");
  add(MAINTAIN);
  add(BRAKE);
  add(MINIMUM_RISK, "fallback");
  if (coverage.includes(REVERSE)) add(REVERSE);
  for (const i of ranked) add(i, priorOrigin);
  return [...order.values()];
}

function mixture(indices, probs, centre) {
  const sum = indices.reduce((s, i) => s + probs[i], 0);
  return indices.map((index) => {
    const p0 = 0.45 / indices.length + 0.55 * (sum > 0 ? probs[index] / sum : 1 / indices.length);
    return { index, p0, p: p0, ...centre?.(index) };
  });
}

function centres(index, bounds, switchS = 0.60) {
  return [switchS, Math.min(Math.abs(CATALOG[index].lateralOffsetM), roomFor(index, bounds)), 1, 1, 1];
}

function lateralPrimitive(index, shift, bounds) {
  const base = CATALOG[index];
  if (base.lateralOffsetM === 0) return base;
  const target = Math.sign(base.lateralOffsetM) * shift;
  const second = isNum(base.secondOffsetM) ? clamp(base.secondOffsetM, -bounds[1], bounds[0]) : undefined;
  if (target === base.lateralOffsetM && second === base.secondOffsetM) return base;
  return { ...base, lateralOffsetM: target, secondOffsetM: second, variantOf: index, id: `${base.id}~cem${target.toFixed(2)}` };
}

// Normalize only control parameters that are inert for that catalogue primitive.
function primitiveKey(strategy, params) {
  const noBrakeTrim = strategy.index === MAINTAIN || strategy.index === REVERSE;
  const steer = strategy.phase1.steerBias === 0 || strategy.index === REVERSE ? 1 : params.steerScale ?? 1;
  return `${strategy.index}/${strategy.lateralOffsetM}/${strategy.secondOffsetM ?? ""}/${steer}/${noBrakeTrim ? 1 : params.brakeScale ?? 1}`;
}

function programKey(f) {
  const segments = f.strategy.segments;
  if (!segments) return primitiveKey(f.strategy, f.params);
  return segments.map((s) => `${s.startS}:${primitiveKey(s.strategy, s.params)}`).join("|");
}

const hundredth = (v) => Math.round(v * 100) / 100;

function variant(mode, bounds, brakeScale, steerScale, shift, prior) {
  const { index } = mode;
  const offset = Math.abs(CATALOG[index].lateralOffsetM);
  const room = roomFor(index, bounds);
  const lateralDeltaM = offset > 0 && room >= 0.8 ? Math.max(0.8, shift) - offset : 0;
  const f = variantFuture(index, { lateralDeltaM, steerScale, brakeScale }, { origin: "sample", prior: prior.probs[index], priority: mode.p });
  return { f, x: [mode.mean[0], Math.min(Math.abs(f.strategy.lateralOffsetM), room), brakeScale, steerScale, 1], index, head: null };
}

function makeSample(mode, heads, bounds, random, minSwitchS, prior, urgentRear) {
  const { index, mean, sigma, sequenceP } = mode;
  const base = CATALOG[index];
  const room = roomFor(index, bounds);
  const lateral = base.lateralOffsetM !== 0;
  const isSequence = index !== REVERSE && (!lateral || room > 0.2) && random() < sequenceP;
  const noise = (i) => mean[i] + sigma[i] * ((random() + random() + random()) * 2 - 3);
  const brakeScale = clamp(hundredth(noise(2)), 0.48, 1.45);
  const steerScale = lateral ? clamp(hundredth(noise(3)), 0.65, 1.30) : 1;
  const shift = lateral ? clamp(hundredth(noise(1)), Math.min(room, isSequence ? 0.25 : 0.8), room) : 0;
  const meta = { origin: "sample", prior: prior.probs[index], priority: mode.p };
  if (!isSequence) return variant(mode, bounds, brakeScale, steerScale, shift, prior);
  const drawnHead = draw(heads, random).index;
  // When the rear time margin is shorter than the switch plus a lane capture, start
  // opening the escape corridor now instead of holding a braking prefix in lane.
  const head = urgentRear && lateral && Math.abs(CATALOG[drawnHead].lateralOffsetM) <= 0.2
    ? COMBINED[base.lateralOffsetM > 0 ? 0 : 1]
    : drawnHead;
  const switchS = clamp(Math.round(noise(0) * 20) / 20, minSwitchS, 1.1);
  const headBrake = head === MAINTAIN ? 1 : clamp(hundredth(noise(4)), 0.45, 1.45);
  const headStrategy = lateralPrimitive(head, Math.min(Math.abs(CATALOG[head].lateralOffsetM), roomFor(head, bounds)), bounds);
  const tailStrategy = lateralPrimitive(index, shift, bounds);
  const f = sequenceFuture([
    { strategy: headStrategy, startS: 0, params: { brakeScale: headBrake } },
    { strategy: tailStrategy, startS: switchS, params: { brakeScale, steerScale } },
  ], meta);
  return { f, x: [switchS, shift, brakeScale, steerScale, headBrake], index, head };
}

/** Refit a stratified mixture so opposite lateral targets are never averaged into the same plan. */
function refit(modes, heads, elites, samples) {
  const total = elites.length * (elites.length + 1) / 2;
  const adapted = [];
  for (let i = 0; i < elites.length; i++) {
    const sample = samples.get(elites[i]);
    if (sample) adapted.push({ ...sample, w: (elites.length - i) / total });
  }
  const headTotal = adapted.reduce((s, a) => s + (heads.some((h) => h.index === a.head) ? a.w : 0), 0);
  for (const h of heads) {
    let w = 0;
    for (const a of adapted) if (a.head === h.index) w += a.w;
    h.p = headTotal > 0 ? 0.38 * h.p0 + 0.62 * w / headTotal : h.p0;
  }
  const mass = adapted.reduce((s, a) => s + a.w, 0);
  for (const m of modes) {
    const hits = adapted.filter((a) => a.index === m.index);
    const w = hits.reduce((s, a) => s + a.w, 0);
    m.p = mass > 0 ? 0.4 * m.p0 + 0.6 * w / mass : m.p0;
    if (!w) continue;
    const ws = hits.reduce((s, a) => s + (a.head === null ? 0 : a.w), 0);
    m.sequenceP = clamp(0.65 * m.sequenceP + 0.35 * ws / w, 0.30, 0.78);
    for (let j = 0; j < m.mean.length; j++) {
      const seqOnly = j === 0 || j === 4;
      const wDim = seqOnly ? ws : w;
      if (!wDim) continue;
      let mean = 0;
      for (const a of hits) if (!seqOnly || a.head !== null) mean += a.w * a.x[j] / wDim;
      let variance = 0;
      for (const a of hits) if (!seqOnly || a.head !== null) variance += a.w * (a.x[j] - mean) ** 2 / wDim;
      m.mean[j] += 0.7 * (mean - m.mean[j]);
      m.sigma[j] = clamp(0.64 * m.sigma[j] + 0.36 * Math.sqrt(variance), MIN_SIGMA[j], SIGMA[j]);
    }
  }
}

function selectElites(evaluator, guidance, previousStrategyIndex) {
  const evaluated = evaluator.state.evaluated;
  const selection = selectFuture(evaluator, evaluated, guidance, { previousStrategyIndex });
  const best = selection.selectedFuture;
  const limit = Math.min(4, Math.max(2, Math.ceil(evaluated.length * 0.3)));
  const elites = [best];
  if (selection.tier === 3) {
    // The shared planner's harm ordering is not the scalar score ordering.
    const rest = evaluated.filter((f) => f !== best);
    while (rest.length && elites.length < limit) {
      const { selected } = selectBestRollout(rest.map((f) => f.rollout));
      const i = rest.findIndex((f) => f.rollout === selected);
      elites.push(rest[i]);
      rest.splice(i, 1);
    }
  } else {
    const positions = evaluated.slice().sort((a, b) => a.score - b.score || a.evaluationOrder - b.evaluationOrder);
    for (const f of positions) {
      if (elites.length >= limit) break;
      if (f !== best && (selection.tier === 1 ? f.rollout.accepted : f.rollout.hardViolations.length === 0)) elites.push(f);
    }
  }
  return elites;
}

const physicalRisk = (f) => Math.max(f.rollout.cumulativeRisk, f.rollout.cvar90Risk);

export function searchFutures(worldState, context = {}, config) {
  const complexity = assessSituationComplexity(worldState);
  const budget = computeExplorationBudget(complexity, worldState, config);
  const gru = temporalPolicyGuidance(worldState, context);
  const learned = futuresPriorGuidance(worldState, complexity, gru, context, config);
  const prior = combineProposalPrior(gru, learned, config);
  const guidance = { gru, learned, prior };
  const evaluator = createFuturesEvaluator(worldState, context, config, budget);
  const futures = [];
  const searchLog = [];
  const visited = new Map();
  const log = (op, f, detail) => {
    if (searchLog.length < (op === "stop" ? 200 : 199)) {
      searchLog.push({ step: searchLog.length, op, candidateId: f?.id ?? null, detail });
    }
  };
  const cap = Math.max(40, budget.maxFutures);
  const fits = (extra, evaluations) =>
    evaluator.modeledLatencyMs + extra + (1 + evaluations) * budget.modeledRolloutMs <= budget.workBudgetMs + 1e-9;
  const consider = (f) => {
    evaluator.assignId(f);
    futures.push(f);
    log("propose", f, f.strategy.id);
    if (evaluator.exhausted()) return false;
    const key = !budget.fixed && f.origin !== "branch" ? programKey(f) : null;
    const safeIncumbent = evaluator.incumbent?.rollout.hardViolations.length === 0;
    const needed = Math.max(1, budget.minFutures - evaluator.usedFutures);
    const equivalent = key !== null && visited.get(key);
    if (safeIncumbent && equivalent) {
      evaluator.markDominated(f, `duplicate-program-${equivalent}`);
      log("prune", f, f.pruneReason);
      return false;
    }
    if (!budget.fixed && safeIncumbent && fits(config.costModel.prefixMs, needed)) {
      const pruned = evaluator.pruneIfDominated(f);
      log("prefix", f, f.prefix.guaranteedHardViolation ? "hard-violation" : "no-exact-dominance");
      if (pruned) {
        log("prune", f, f.pruneReason);
        return false;
      }
    }
    if (evaluator.exhausted()) return false;
    evaluator.evaluate(f);
    if (key !== null) visited.set(key, f.id);
    log("evaluate", f, `${f.strategy.id} (${f.rollout.accepted ? "accepted" : "rejected"})`);
    return true;
  };

  const coverage = coverageIndices(worldState, prior.probs);
  const ranked = rankByPrior(prior.probs).filter((i) => i !== REVERSE || coverage.includes(i));
  const anchors = anchorOrder(worldState, context, prior, ranked, coverage, complexity);
  const bounds = roadBounds(worldState);
  const hz = worldState.hazards ?? {};
  const frontTtc = hz.frontTtcS ?? 6;
  const rearTtc = hz.rearTtcS ?? 6;
  const frontPressure = frontTtc < 2.8 || hz.vruInPath || hz.cutInThreat;
  const rearPressure = rearTtc < 2 || hz.forbidHardBrake;
  const urgentRear = rearTtc < Math.min(1.35, frontTtc - 0.2);
  const deep = config.learning.useDepthHead === false ? null : learned?.deepSearchProb ?? null;
  const branchTimes = config.branching.branchTimesS.filter((t) => isNum(t) && t > 0 && t < DEFAULT_HORIZON_S).sort((a, b) => a - b);
  const minSwitchS = budget.branchingAllowed && branchTimes[0] <= 1.1 ? Math.max(0.30, branchTimes[0]) : 0.30;
  const random = sampler(worldState);
  const samples = new Map();
  const valueChecked = new Set();
  let modes;
  let heads;
  let anchor = 0;
  let branchDone = false;
  let round = 0;
  let lastBest = null;
  let lastRisk = Infinity;
  let stagnant = 0;
  let stopReason = "no-candidates";
  const extraDepth = deep !== null && deep >= 0.65 ? 1 : 0;
  const branchLimit = Math.min(config.branching.maxBranchesPerTrunk, deep !== null && deep < 0.25 ? 1 : 2 + extraDepth);
  const maxRounds = MAX_ROUNDS[complexity.level] + extraDepth + (complexity.uncertainty >= 0.45 ? 1 : 0);
  const initial = Math.min(budget.maxFutures, budget.fixed
    ? STRATIFIED_BATCH[complexity.level]
    : complexity.level === "simple" ? budget.minFutures : budget.initialFutures);

  const addAnchor = () => {
    const { index, origin } = anchors[anchor++];
    const f = catalogFuture(index, { origin, prior: prior.probs[index] });
    if (consider(f)) samples.set(f, { x: centres(index, bounds), index, head: null });
  };
  const elitesWithValue = () => {
    const elites = selectElites(evaluator, guidance, context.previousStrategyIndex);
    let hasValue = false;
    if (config.learning.useValue !== false && gru.pc?.policy) {
      const need = Math.max(0, budget.minFutures - evaluator.usedFutures);
      for (const f of elites.slice(0, 3)) {
        if (valueChecked.has(f) || !fits(config.costModel.valueMs, need)) continue;
        valueChecked.add(f);
        hasValue = isNum(evaluator.tailValue(f, gru)) || hasValue;
      }
    }
    return hasValue ? selectElites(evaluator, guidance, context.previousStrategyIndex) : elites;
  };
  const branch = (elites) => {
    if (!budget.branchingAllowed || branchDone || branchLimit < 1 || evaluator.exhausted() || futures.length >= cap) return false;
    for (const trunk of elites) {
      if (trunk.scenarioStats.spread < config.branching.minSpread) continue;
      const switchS = trunk.strategy.segments?.[1]?.startS ?? Infinity;
      const available = branchTimes.filter((t) => t <= switchS + 1e-9);
      if (!available.length) continue;
      const time = complexity.urgency > 0.55 ? available[0] : available[available.length - 1];
      const trunkDir = directionClass(trunk.strategy);
      const alternates = [];
      const dirs = new Set([trunkDir]);
      const order = rearPressure ? [...rankByPrior(prior.probs, COMBINED), ...coverage, ...ranked]
        : [...elites.map((f) => f.strategy.index), ...coverage, ...ranked];
      for (const i of order) {
        if (i === trunk.strategy.index || i === REVERSE || dirs.has(DIRECTION_OF_INDEX[i])) continue;
        dirs.add(DIRECTION_OF_INDEX[i]);
        alternates.push(i);
        if (alternates.length >= Math.min(cap - futures.length, branchLimit)) break;
      }
      if (!alternates.length) continue;
      const children = branchFutures(trunk, time, alternates);
      if (!children.length) continue;
      log("branch", trunk, `scenario spread ${trunk.scenarioStats.spread.toFixed(3)} at ${time}s`);
      branchDone = true;
      for (const f of children) consider(f);
      const info = annotateContingency([trunk, ...children]);
      if (info) trunk.branchTimeS = time;
      return Boolean(info);
    }
    return false;
  };

  while (evaluator.usedFutures < initial && anchor < anchors.length && !evaluator.exhausted() && futures.length < cap) {
    addAnchor();
  }
  while (evaluator.usedFutures > 0) {
    let elites = elitesWithValue();
    if (branch(elites)) elites = elitesWithValue();
    const best = elites[0];
    const risk = physicalRisk(best);
    const enough = evaluator.usedFutures >= budget.minFutures;
    const stable = best.id === lastBest || (best.rollout.accepted && Math.abs(risk - lastRisk) < 0.005);
    stagnant = stable ? stagnant + 1 : 0;
    lastBest = best.id;
    lastRisk = risk;
    if (evaluator.usedFutures >= budget.maxFutures) { stopReason = "budget-exhausted"; break; }
    if (evaluator.exhausted()) { stopReason = "work-budget-exhausted"; break; }
    if (futures.length >= cap) break;
    if (!budget.fixed && enough) {
      const satisfices = best.rollout.accepted && risk <= budget.satisficeRisk;
      if (satisfices && (round >= extraDepth || complexity.urgency >= 0.65)) {
        stopReason = complexity.level === "simple" && round === 0 ? "trivial-safe" : "voi-converged";
        break;
      }
      if (best.rollout.accepted && stagnant >= 1 + extraDepth && risk <= budget.satisficeRisk + 0.035) {
        stopReason = "voi-converged";
        break;
      }
      if (round >= maxRounds) { stopReason = "max-iterations"; break; }
    }
    if (!modes) {
      modes = mixture(ranked, prior.probs, (i) => ({
        mean: centres(i, bounds, Math.max(0.60, minSwitchS)),
        sigma: SIGMA.slice(),
        sequenceP: 0.55,
      }));
      // When the observed forward closure is already urgent, waiting at cruise through the head
      // defeats the purpose of the recovery. The catalogue cruise program remains an explicit mode.
      const headModes = frontPressure ? [...HEADS.filter((i) => i !== MAINTAIN), ...COMBINED] : HEADS;
      heads = mixture(headModes.filter((i) => !CATALOG[i].lateralOffsetM || roomFor(i, bounds) > 0.25), prior.probs);
    }
    refit(modes, heads, elites, samples);
    round++;
    const batch = Math.max(2, Math.round(2 + 5 * complexity.score + complexity.uncertainty + (deep === null ? 0 : deep - 0.5)));
    log("refine", best, `CEM generation ${round}, ${elites.length} elites, population ${batch}`);
    const target = evaluator.usedFutures + batch;
    // Keep an unvisited catalogue mode in the population while no accepted plan is available.
    if (anchor < anchors.length && (!best.rollout.accepted || budget.fixed)) addAnchor();
    if (round === 1 && (frontPressure || urgentRear)) {
      // An axial draw in the first population covers a stronger trail-brake without waiting
      // for several random samples to reach that tail; a close rear follower calls for the opposite.
      const axis = urgentRear ? COMBINED.find((i) => DIRECTION_OF_INDEX[i] === directionClass(best.strategy))
        ?? rankByPrior(prior.probs, COMBINED).find((i) => roomFor(i, bounds) >= 0.8) : best.strategy.index;
      const mode = modes.find((m) => m.index === axis);
      const phase = CATALOG[mode?.index]?.phase1;
      if (phase?.brake > 0.05 && !evaluator.exhausted() && futures.length < cap) {
        const probe = variant(mode, bounds, urgentRear ? 0.70 : 1.30, 1, mode.mean[1], prior);
        if (consider(probe.f)) samples.set(probe.f, probe);
      }
    }
    if (round === 1 && urgentRear && frontPressure) {
      // Give each usable flank one immediate trail-brake-to-momentum draw. A lane change
      // need not finish at a stop when closing traffic is already close behind.
      for (const index of rankByPrior(prior.probs, MOMENTUM)) {
        if (evaluator.exhausted() || futures.length >= cap) break;
        const room = roomFor(index, bounds);
        if (room < 1.8) continue;
        const head = COMBINED[CATALOG[index].lateralOffsetM > 0 ? 0 : 1];
        const switchS = Math.max(0.35, minSwitchS);
        const shift = Math.min(room, Math.abs(CATALOG[index].lateralOffsetM));
        const headStrategy = lateralPrimitive(head, Math.min(shift, Math.abs(CATALOG[head].lateralOffsetM)), bounds);
        const tailStrategy = lateralPrimitive(index, shift, bounds);
        const f = sequenceFuture([
          { strategy: headStrategy, startS: 0, params: { brakeScale: 0.85 } },
          { strategy: tailStrategy, startS: switchS },
        ], { origin: "sample", prior: prior.probs[index] });
        if (consider(f)) samples.set(f, { f, x: [switchS, shift, 1, 1, 0.85], index, head });
      }
    }
    let attempts = 0;
    while (evaluator.usedFutures < target && !evaluator.exhausted() && futures.length < cap && attempts++ < 2 * batch) {
      const sample = makeSample(draw(modes, random), heads, bounds, random, minSwitchS, prior, urgentRear);
      if (consider(sample.f)) samples.set(sample.f, sample);
    }
  }
  if (!evaluator.usedFutures && evaluator.exhausted()) stopReason = "work-budget-exhausted";
  log("stop", null, stopReason);
  return { futures, stopReason, searchLog, evaluator, complexity, budget, guidance };
}
