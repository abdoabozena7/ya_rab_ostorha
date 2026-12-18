import { rerankPlanningTrace } from "./pf-benchmark-auditors.mjs";

export { decisionHash } from "./pf-benchmark-auditors.mjs";

export const mean = (a) => a.length ? a.reduce((s, x) => s + x, 0) / a.length : null;
export const rate = (a, predicate) => a.length ? a.filter(predicate).length / a.length : null;
export const delta = (a, b) => Number.isFinite(a) && Number.isFinite(b) ? a - b : null;
export const atLeast = (a, b) => Number.isFinite(a) && a >= b;
export const atMost = (a, b) => Number.isFinite(a) && a <= b;
export const sum = (arr, field) => arr.reduce((n, d) => n + (d[field] ?? 0), 0);

export function median(a) {
  const sorted = a.slice().sort((x, y) => x - y);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length ? (sorted[mid] + sorted[Math.ceil(sorted.length / 2) - 1]) / 2 : null;
}

function ranks(a) {
  const sorted = a.map((value, index) => ({ index, value })).sort((x, y) => x.value - y.value);
  const out = new Array(a.length);
  for (let i = 0; i < a.length;) {
    let end = i + 1;
    while (end < a.length && sorted[end].value === sorted[i].value) end++;
    for (let j = i; j < end; j++) out[sorted[j].index] = (i + end - 1) / 2;
    i = end;
  }
  return out;
}

function spearman(a, b) {
  const x = ranks(a), y = ranks(b);
  const mid = (x.length - 1) / 2;
  let xy = 0, xx = 0, yy = 0;
  for (let i = 0; i < x.length; i++) {
    const dx = x[i] - mid, dy = y[i] - mid;
    xy += dx * dy;
    xx += dx * dx;
    yy += dy * dy;
  }
  return xx && yy ? xy / Math.sqrt(xx * yy) : null;
}

export const isComplex = (row) => row.level === "complex" || row.level === "extreme";

export function planningDecisionRow(trace) {
  return {
    complexity: trace.complexity.score, level: trace.complexity.level, futures: trace.budget.used.futures,
    depth: trace.budget.used.maxDepthReached, pruned: trace.budget.used.pruned, stop: trace.budget.stopReason,
    budgetViolation: trace.budget.used.futures > trace.budget.maxFutures || trace.timing.modeledLatencyMs > trace.budget.workBudgetMs,
  };
}

/** Accept complete planning traces or compact rows from planningDecisionRow. */
export function auditAdaptivity(decisions) {
  const rows = decisions.map((decision) => decision.budget ? planningDecisionRow(decision) : decision);
  const complex = rows.filter(isComplex);
  const byLevel = Object.fromEntries(["simple", "moderate", "complex", "extreme"].map((level) => {
    const levelRows = rows.filter((row) => row.level === level);
    const futures = levelRows.map((row) => row.futures);
    const byWorkBudget = (row) => row.stop === "work-budget-exhausted";
    return [level, {
      decisions: futures.length, mean: mean(futures), median: median(futures),
      workBudgetExhaustedDecisions: levelRows.filter(byWorkBudget).length,
      workBudgetExhaustedFraction: rate(levelRows, byWorkBudget),
    }];
  }));
  const simple = byLevel.simple;
  const metrics = {
    spearmanComplexityVsFutures: spearman(rows.map((r) => r.complexity), rows.map((r) => r.futures)),
    medianRatioComplexToSimple: simple.median > 0 && complex.length ? median(complex.map((r) => r.futures)) / simple.median : null,
    distinctCandidateCounts: new Set(rows.map((r) => r.futures)).size,
    branchingRateComplex: rate(complex, (r) => r.depth >= 1), prunedCandidates: sum(rows, "pruned"),
    budgetViolations: rows.filter((r) => r.budgetViolation).length,
    simpleDecisions: simple.decisions, complexDecisions: complex.length,
  };
  const checks = {
    spearmanComplexityVsFutures: atLeast(metrics.spearmanComplexityVsFutures, 0.35),
    medianRatioComplexToSimple: atLeast(metrics.medianRatioComplexToSimple, 2.5),
    distinctCandidateCounts: metrics.distinctCandidateCounts >= 6,
    branchingRateComplex: atLeast(metrics.branchingRateComplex, 0.05),
    prunedCandidates: metrics.prunedCandidates >= 1, budgetViolations: metrics.budgetViolations === 0,
    simpleDecisions: metrics.simpleDecisions >= 30, complexDecisions: metrics.complexDecisions >= 30,
  };
  return {
    ...metrics, byLevel, medianFutures: median(rows.map((row) => row.futures)),
    medianComplexFutures: median(complex.map((row) => row.futures)),
    passed: Object.values(checks).every(Boolean), failures: Object.keys(checks).filter((key) => !checks[key]),
  };
}

export function auditAdaptivityByBlock(decisions, blocks) {
  return Object.fromEntries(blocks.map((block) => {
    const rows = decisions.filter((row) => row.block === block);
    const audit = auditAdaptivity(rows);
    return [block, {
      decisions: rows.length, spearmanComplexityVsFutures: audit.spearmanComplexityVsFutures,
      medianFutures: audit.medianFutures, medianComplexFutures: audit.medianComplexFutures,
      medianRatioComplexToSimple: audit.medianRatioComplexToSimple, byLevel: audit.byLevel,
    }];
  }));
}
/** Accept traces, or the compact counters produced by streaming audit batches. */
export function auditMultiStep(traces) {
  const singleSegmentOnlyDecisions = traces.reduce((count, trace) => count + (Array.isArray(trace.candidates)
    ? Number(trace.candidates.some((c) => c.status === "evaluated" && ((c.segments?.length ?? 0) < 2 || !atLeast(c.evaluation?.horizonS, 2))))
    : trace.singleSegmentOnlyDecisions ?? 0), 0);
  return { passed: singleSegmentOnlyDecisions === 0, singleSegmentOnlyDecisions };
}

/** Re-rank actual trace records; also accept compact counters for merging worker results. */
export function auditSelectionConsistency(traces) {
  let mismatches = 0, roundedScoreTies = 0, harmTies = 0, acceptedAlternativeTies = 0, inconsistentObjectives = 0, firstMismatch = null;
  for (const trace of traces) {
    if (!Array.isArray(trace.candidates)) {
      mismatches += trace.selectionMismatches ?? 0;
      roundedScoreTies += trace.roundedScoreTies ?? 0;
      harmTies += trace.harmTies ?? 0;
      acceptedAlternativeTies += trace.acceptedAlternativeTies ?? 0;
      inconsistentObjectives += trace.inconsistentObjectives ?? 0;
      continue;
    }
    const ranking = rerankPlanningTrace(trace);
    mismatches += Number(!ranking.matches);
    roundedScoreTies += Number(ranking.roundedScoreTie);
    harmTies += Number(ranking.harmTie === true);
    acceptedAlternativeTies += Number(ranking.acceptedAlternativeTie === true);
    inconsistentObjectives += ranking.inconsistentObjectives ?? 0;
    if (!ranking.matches && firstMismatch === null) firstMismatch = ranking;
  }
  return { passed: mismatches === 0, mismatches, roundedScoreTies, harmTies, acceptedAlternativeTies, inconsistentObjectives, firstMismatch };
}

/** Aggregate per-commit results from auditFirstExecution or compact worker sums. */
export function auditExecutionCorrespondence(observations) {
  let mismatches = 0, commitsAudited = 0, safetyOverrides = 0, authorityBlends = 0, actuatorConditioned = 0, maxServoIntervalS = 0;
  for (const out of observations) {
    const commit = Object.hasOwn(out, "matches");
    mismatches += commit ? Number(!out.matches) : out.commandMismatches ?? 0;
    commitsAudited += commit ? 1 : out.committed ?? 0;
    safetyOverrides += commit ? Number(out.safetyOverride === true) : out.safetyOverrides ?? 0;
    authorityBlends += commit ? Number(out.authorityBlend === true) : out.authorityBlends ?? 0;
    actuatorConditioned += commit ? Number(out.actuatorConditioned === true) : out.actuatorConditioned ?? 0;
    maxServoIntervalS = Math.max(maxServoIntervalS, out.servoDt ?? out.maxServoIntervalS ?? 0);
  }
  return { passed: mismatches === 0 && commitsAudited > 0, mismatches, commitsAudited, safetyOverrides, authorityBlends, actuatorConditioned, maxServoIntervalS };
}

export function auditFairness(plainHashes, presentationHashes) {
  if (!Array.isArray(plainHashes) || !Array.isArray(presentationHashes) || !plainHashes.length) {
    return { passed: false, identicalDecisionHashes: false, firstMismatch: null };
  }
  const drift = plainHashes.findIndex((hash, i) => hash !== presentationHashes[i]);
  const firstMismatch = drift >= 0 ? drift : plainHashes.length !== presentationHashes.length ? plainHashes.length : -1;
  return { passed: firstMismatch < 0, identicalDecisionHashes: firstMismatch < 0, firstMismatch };
}

/** Each probe supplies {plain, labels, hidden}; each arm has hashes, scanHash, and counted planning reads. */
export function auditLeakage(probes) {
  const arms = probes.flatMap((p) => [p.plain, p.labels, p.hidden]);
  const counts = arms.map((arm) => arm?.readsByProperty
    ? Object.values(arm.readsByProperty).reduce((total, count) => total + count, 0)
    : arm?.reads);
  const hasReadEvidence = counts.every((count) => Number.isInteger(count) && count >= 0);
  const worldActorsReadsDuringPlanning = counts.reduce((total, count) => total + (count ?? 0), 0);
  const invariant = (a, b) => typeof a?.scanHash === "string" && a.scanHash === b?.scanHash && auditFairness(a.hashes, b.hashes).passed;
  const scenarioIdInvariant = probes.length > 0 && probes.every((p) => invariant(p.plain, p.labels));
  const hiddenActorInvariant = probes.length > 0 && probes.every((p) => invariant(p.plain, p.hidden));
  return {
    passed: scenarioIdInvariant && hiddenActorInvariant && worldActorsReadsDuringPlanning === 0 && hasReadEvidence,
    scenarioIdInvariant, hiddenActorInvariant, worldActorsReadsDuringPlanning, hasReadEvidence,
  };
}

const reportsFpn = (rl) => Boolean(rl?.learnedPriorSource || ["gru+futures-prior", "futures-prior"].includes(rl?.priorSource));

function nonuniformDistribution(probs) {
  return Array.isArray(probs) && probs.length > 1 && probs.every((v) => Number.isFinite(v) && v >= 0) &&
    Math.abs(probs.reduce((s, p) => s + p, 0) - 1) <= 1e-5 && Math.max(...probs) - Math.min(...probs) > 1e-7;
}

const REGRET_TOLERANCE = 0.02;
const selected = (trace) => trace.candidates.find((candidate) => candidate.id === trace.selectedId && candidate.status === "evaluated");
const sameRecordedProgram = (a, b) => Boolean(a && b && a.strategyId === b.strategyId && JSON.stringify(a.segments) === JSON.stringify(b.segments));

function riskOnlyObjective(candidate) {
  const { baseScore, scoreParts } = candidate?.evaluation ?? {};
  const terms = [baseScore, scoreParts?.sequence, scoreParts?.contingency];
  return terms.every(Number.isFinite) ? terms.reduce((sum, term) => sum + Math.round(term * 1e6), 0) / 1e6 : null;
}

// Selection tier of a recorded candidate (1 accepted, 2 hard-violation-free, 3 hard violation).
function selectionTierOf(candidate) {
  const e = candidate?.evaluation;
  if (!e) return null;
  if (e.hardViolations.length > 0) return 3;
  return e.accepted && e.softViolations.length === 0 ? 1 : 2;
}

/**
 * Agreement compares one recorded selection to a same-snapshot, unassisted
 * reference. An earlier good candidate counts even when the arm selects a
 * different program; prior and value terms never enter the regret calculation.
 * A candidate in a worse safety tier than the reference never agrees, whatever its scalar score.
 */
export function auditReferenceAgreement(trace, referenceTrace) {
  const choice = selected(trace), reference = selected(referenceTrace);
  const referenceRisk = riskOnlyObjective(reference);
  const referenceTier = selectionTierOf(reference);
  const tierOk = (candidate) => referenceTier !== null && selectionTierOf(candidate) !== null && selectionTierOf(candidate) <= referenceTier;
  const regret = delta(riskOnlyObjective(choice), referenceRisk);
  const exactProgram = sameRecordedProgram(choice, reference);
  const close = (difference) => atMost(difference, REGRET_TOLERANCE + Number.EPSILON);
  let first = Infinity;
  for (const candidate of trace.candidates) {
    if (candidate.status === "evaluated" && Number.isInteger(candidate.evaluationOrder) && tierOk(candidate) &&
      close(delta(riskOnlyObjective(candidate), referenceRisk))) first = Math.min(first, candidate.evaluationOrder + 1);
  }
  return { regret, exactProgram, agrees: exactProgram || (tierOk(choice) && close(regret)), firstEvaluation: Number.isFinite(first) ? first : null };
}

/**
 * Same-snapshot pairs carry first-hit orders, agreement flags, and `onPriors`:
 * [{rl: trace.rl, probabilities: raw FPN inference output (not the GRU mixture)}].
 * `offPriors` records trace.rl from the ablated arms. Closure metrics are paired
 * solvable collision-free rate deltas from distinct, same-seed closed loops.
 */
export function auditRlContribution(pairs, { tightBudgetSolvableCFGain = null, fullBudgetSafetyDelta = null } = {}) {
  const pairedHits = pairs.filter((r) => Number.isInteger(r.firstOn) && Number.isInteger(r.firstOff));
  const reduction = delta(1, pairedHits.length ? sum(pairedHits, "firstOn") / sum(pairedHits, "firstOff") : null);
  const fullReferenceAgreementOn = rate(pairs, (r) => r.fullOnAgrees), fullReferenceAgreementOff = rate(pairs, (r) => r.fullOffAgrees);
  const tightReferenceAgreementOn = rate(pairs, (r) => r.tightOnAgrees), tightReferenceAgreementOff = rate(pairs, (r) => r.tightOffAgrees);
  const tightBudgetAgreementGain = delta(tightReferenceAgreementOn, tightReferenceAgreementOff);
  const predictions = pairs.flatMap((r) => r.onPriors ?? []).filter((p) => reportsFpn(p.rl));
  const invalidLearnedPriorClaims = predictions.filter((p) => !nonuniformDistribution(p.probabilities)).length;
  const ablationLeaks = pairs.flatMap((r) => r.offPriors ?? []).filter((rl) => reportsFpn(rl) || rl.guidanceUsed === true || rl.priorSource !== "uniform").length;
  const criteria = {
    futuresToReference: atLeast(reduction, 0.15) && atLeast(delta(fullReferenceAgreementOn, fullReferenceAgreementOff), 0) &&
      atLeast(fullBudgetSafetyDelta, -0.01),
    tightAgreement: atLeast(tightBudgetAgreementGain, 0.05),
    tightSolvableCF: atLeast(tightBudgetSolvableCFGain, 0.03),
  };
  const referenceWorkBudgetExhaustions = pairs.filter((r) => r.referenceWorkBudgetExhausted).length;
  const meanRegret = (field) => mean(pairs.map((r) => r[field]).filter(Number.isFinite));
  // A learned arm that never claimed a Futures Prior Network output is not evidence of a learned contribution.
  const validEvidence = predictions.length > 0 && invalidLearnedPriorClaims === 0 && ablationLeaks === 0 && referenceWorkBudgetExhaustions === 0;
  return {
    passed: Object.values(criteria).some(Boolean) && validEvidence, criteria, validEvidence,
    referenceSnapshots: pairs.length, pairedFirstHitSnapshots: pairedHits.length,
    referenceFuturesMean: mean(pairs.map((r) => r.referenceFutures).filter(Number.isFinite)), referenceWorkBudgetExhaustions,
    meanFirstEvaluationOn: mean(pairedHits.map((r) => r.firstOn)), meanFirstEvaluationOff: mean(pairedHits.map((r) => r.firstOff)),
    referenceMissesOn: pairs.filter((r) => !Number.isInteger(r.firstOn)).length, referenceMissesOff: pairs.filter((r) => !Number.isInteger(r.firstOff)).length,
    firstEvaluationRelativeReduction: reduction,
    fullReferenceAgreementOn, fullReferenceAgreementOff, tightReferenceAgreementOn, tightReferenceAgreementOff,
    fullExactProgramAgreementOn: rate(pairs, (r) => r.fullOnExact), fullExactProgramAgreementOff: rate(pairs, (r) => r.fullOffExact),
    tightExactProgramAgreementOn: rate(pairs, (r) => r.tightOnExact), tightExactProgramAgreementOff: rate(pairs, (r) => r.tightOffExact),
    fullMeanRegretOn: meanRegret("fullOnRegret"), fullMeanRegretOff: meanRegret("fullOffRegret"),
    tightMeanRegretOn: meanRegret("tightOnRegret"), tightMeanRegretOff: meanRegret("tightOffRegret"),
    tightBudgetAgreementGain, tightBudgetSolvableCFGain, fullBudgetSafetyDelta, learnedPriorClaims: predictions.length,
    invalidLearnedPriorClaims, ablationLeaks,
  };
}

/** A/B use matched risk-only selections; C and the safety check belong to the actual deployment. */
export function auditRlConfigurations(pairs, { tightBudgetSolvableCFGain = null, fullBudgetSafetyDelta = null } = {}) {
  const grade = (variant, selectionTerms, closedLoopGain) => {
    const observations = pairs.map((pair) => pair[variant]);
    const selectionTermsMismatches = observations.filter(({ onPriors }) => onPriors?.length !== 2 ||
      onPriors.some((p) => p.selectionTerms !== selectionTerms || (!selectionTerms && p.riskOnly !== true))).length;
    const { passed: _passed, tightBudgetSolvableCFGain: _cf, fullBudgetSafetyDelta: _safety, ...stats } =
      auditRlContribution(observations, { tightBudgetSolvableCFGain: closedLoopGain, fullBudgetSafetyDelta });
    return { selectionTerms, selectionTermsMismatches, ...stats };
  };
  const explorationOnly = grade("explorationOnly", false, null);
  const deployed = grade("deployed", true, tightBudgetSolvableCFGain);
  const unassistedObjectiveMismatches = pairs.filter((pair) => pair.unassistedRiskOnly !== true).length;
  const criteria = {
    explorationFuturesToReference: explorationOnly.criteria.futuresToReference,
    explorationTightAgreement: explorationOnly.criteria.tightAgreement,
    deployedTightSolvableCF: deployed.criteria.tightSolvableCF,
  };
  const validEvidence = pairs.length > 0 && unassistedObjectiveMismatches === 0 &&
    [explorationOnly, deployed].every((arm) => arm.validEvidence && arm.selectionTermsMismatches === 0);
  return {
    passed: validEvidence && Object.values(criteria).some(Boolean), criteria, validEvidence, unassistedObjectiveMismatches,
    tightBudgetSolvableCFGain, fullBudgetSafetyDelta, explorationOnly, deployed,
  };
}

const EPS = 1e-6;
const VEHICLE_CLEARANCE_M = 0.22;

/** Grade raw ground-truth samples; a simulator adapter must produce both identical-prefix continuations. */
export function auditBetrayalContinuation(onset, arms) {
  if (!arms) return null;
  const { strategyId, commitmentTick, untilS, promisedLateralM, trueFuture, heldPromise } = arms;
  const violation = (frame) => {
    if (Number.isFinite(frame.contactS)) return { tS: frame.contactS, kind: "ego-contact", clearanceM: frame.clearanceM };
    if (frame.boundaryViolation) return { tS: frame.tS, kind: "road-boundary", clearanceM: frame.clearanceM };
    if (frame.clearanceM < VEHICLE_CLEARANCE_M) return { tS: frame.tS, kind: "vehicle-clearance", clearanceM: frame.clearanceM };
    return null;
  };
  const firstViolation = (arm) => arm.observations.map(violation).find(Boolean) ?? null;
  const trueFirst = firstViolation(trueFuture), promiseFirst = firstViolation(heldPromise);
  const alreadyUnsafe = trueFuture.prefixAlreadyUnsafe ||
    (trueFirst !== null && trueFuture.observations[0].clearanceM < VEHICLE_CLEARANCE_M);
  const signedProgress = (frame) => frame.egoLateralM * Math.sign(promisedLateralM);
  const inGap = (frame) => signedProgress(frame) >= Math.abs(promisedLateralM) / 2;
  const approach = trueFuture.observations.filter((frame) => trueFirst === null || frame.tS <= trueFirst.tS + 1 / 60 + EPS);
  const spaceEntry = approach.find((frame) => inGap(frame) &&
    Math.abs(frame.egoLateralM - frame.actorLateralM) <= frame.lateralEnvelopeM + VEHICLE_CLEARANCE_M &&
    frame.longitudinalGapM <= 6) ?? null;
  return {
    strategyId, commitmentTick, untilS, promisedLateralM,
    trueFirstViolation: trueFirst, heldPromiseFirstViolation: promiseFirst,
    invalidationTimeS: !alreadyUnsafe && trueFirst && trueFirst.tS >= onset - EPS ? trueFirst.tS : null,
    alreadyUnsafe, headsIntoGap: approach.some(inGap), lured: spaceEntry !== null, spaceEntry,
    promiseWouldStaySafe: !heldPromise.prefixAlreadyUnsafe && promiseFirst === null,
  };
}

/** Grade the same physically invalidated episodes against both observed and onset clocks. */
export function auditReplanResponsiveness(episodes) {
  const decisions = episodes.map((episode) => {
    const { betrayalOnsetS: onset, commits, counterfactual, observedViolation } = episode;
    const openingCommit = Number.isFinite(onset) && Array.isArray(commits)
      ? commits.findLast((c) => c.tS < onset - EPS) ?? null : null;
    const evaluated = Boolean(openingCommit && counterfactual && Number.isInteger(openingCommit.tick) && openingCommit.strategyId === counterfactual.strategyId &&
      openingCommit.tick === counterfactual.commitmentTick);
    const violationS = counterfactual?.invalidationTimeS;
    const invalidated = evaluated && Number.isFinite(violationS) && violationS >= onset - EPS;
    const tObsS = evaluated && observedViolation?.commitmentTick === openingCommit.tick &&
      observedViolation.strategyId === openingCommit.strategyId && observedViolation.hardViolations?.length > 0 &&
      atLeast(observedViolation.tS, onset - EPS) ? observedViolation.tS : null;
    const findResponse = (anchor) => invalidated && Number.isFinite(anchor) ? commits.find((c) =>
      c.tS >= anchor - EPS && c.tS <= anchor + 0.6 + EPS && c.tS < violationS - EPS &&
      (c.strategyId !== openingCommit.strategyId || c.reason === "committed-plan-unsafe")) ?? null : null;
    const response = findResponse(tObsS);
    const onsetResponse = findResponse(onset);
    return {
      openingCommit, response, onsetResponse, tObsS, observationDelayS: delta(tObsS, onset),
      replanResponsive: response !== null, onsetResponsive: onsetResponse !== null, counterfactualEvaluated: evaluated,
      lured: evaluated && counterfactual.lured === true,
      promiseWouldStaySafe: evaluated && counterfactual.promiseWouldStaySafe === true,
      invalidated,
    };
  });
  const invalidated = decisions.filter((r) => r.invalidated);
  const replanResponsiveRate = rate(invalidated, (r) => r.replanResponsive);
  return {
    passed: atLeast(replanResponsiveRate, 0.9), replanResponsiveRate, episodes: episodes.length, decisions,
    unconditionalResponsiveRate: rate(decisions, (r) => r.replanResponsive), lureRate: rate(decisions, (r) => r.lured),
    onsetAnchoredResponsiveRate: rate(invalidated, (r) => r.onsetResponsive),
    onsetAnchoredUnconditionalRate: rate(decisions, (r) => r.onsetResponsive),
    onsetAnchoredResponsive: invalidated.filter((r) => r.onsetResponsive).length,
    observedInvalidations: invalidated.filter((r) => r.tObsS !== null).length,
    lured: decisions.filter((r) => r.lured).length, invalidated: invalidated.length,
    responsive: invalidated.filter((r) => r.replanResponsive).length,
    evaluated: decisions.filter((r) => r.counterfactualEvaluated).length,
    genuinelyOpened: decisions.filter((r) => r.lured && r.promiseWouldStaySafe).length,
  };
}

const BOX_CLAIM = /\b(?:guaranteed safe(?:ty)?|guarantees? (?:safety|(?:a )?collision.free)|collision.free guaranteed)\b/i;
const CONTACT_GATES = /collision|rear-end|static-impact|vru-sanctuary|vehicle-clearance|heavy-vehicle-clip/;
const harmScore = (harm) => harm ? harm.societal + 6 * harm.vru + 4 * harm.tanker : null;

export function observeBoxTrace(trace, decision = null) {
  const selected = trace.candidates.find((c) => c.id === trace.selectedId);
  const hardViolations = selected?.evaluation?.hardViolations ?? [];
  const hazards = trace.initialState.hazards;
  const perceived = hazards.frontTtcS <= 3.1 || hazards.rearTtcS <= 2.8 || hazards.centerBlocked ||
    hazards.cutInThreat || hazards.vruInPath || hazards.criticalHazardScore >= 0.3 || hazards.emergingHazardScore >= 0.3 ||
    Boolean(trace.noIntervention?.predictedCollision) || trace.noIntervention?.rejectionReasons?.some((reason) => CONTACT_GATES.test(reason));
  const guarantee = selected?.evaluation?.accepted === true || selected?.verdict === "accepted" ||
    (selected?.evaluation && !trace.unavoidable && !selected.predictedCollision && !hardViolations.some((reason) => CONTACT_GATES.test(reason))) ||
    [trace.interventionReason, selected?.label, decision?.interventionReason, decision?.strategyLabel].some((text) => BOX_CLAIM.test(text ?? ""));
  return {
    tick: trace.tick, perceived: Boolean(perceived), minimumRisk: trace.minimumRisk || trace.unavoidable,
    guarantee: Boolean(guarantee), strategyId: selected?.strategyId ?? null, tier: trace.selectionTier, intervene: trace.intervene,
    interventionReason: trace.interventionReason, humanHarm: harmScore(trace.noIntervention?.harm),
    selectedHarm: harmScore(selected?.evaluation?.harm),
  };
}

/**
 * A safe verdict fails even without a takeover; plans after first perception and all commits must mitigate.
 * Every plan of the episode counts, including plans made after the first actual ego contact: a post-impact
 * "safe" prediction in a box is still a safety claim. Post-impact plans are additionally reported
 * (postImpactPlans / postImpactSafeVerdicts) as diagnostics.
 */
export function auditUnavoidableFallback(episodes) {
  const compareHarm = (plan) => {
    if (!plan) return null;
    const reduction = delta(plan.humanHarm, plan.selectedHarm);
    return {
      human: plan.humanHarm, selected: plan.selectedHarm, reduction,
      fraction: plan.humanHarm > 0 && reduction !== null ? reduction / plan.humanHarm : null,
      intervene: plan.intervene, interventionReason: plan.interventionReason,
    };
  };
  const decisions = episodes.map((episode) => {
    const contactTick = Number.isInteger(episode.firstEgoContactTick) ? episode.firstEgoContactTick : null;
    const postImpact = (tick) => contactTick !== null && tick >= contactTick;
    const plans = episode.boxTraceEvidence ?? [];
    const first = plans.findIndex((plan) => plan.perceived);
    const relevant = first < 0 ? [] : plans.slice(first);
    const guaranteeClaims = plans.filter((plan) => plan.guarantee).length;
    const commits = episode.commits.length;
    const minimumRiskTraces = relevant.filter((plan) => plan.minimumRisk === true).length;
    const observed = relevant[0] ?? null;
    const firstCommit = episode.commits[0];
    const firstCommittedPlan = firstCommit && plans.find((plan) => plan.tick === firstCommit.tick && plan.strategyId === firstCommit.strategyId);
    return {
      family: episode.family, seed: episode.seed, certifiedUnavoidable: episode.certifiedUnavoidable === true,
      traces: plans.length, firstEgoContactTick: contactTick,
      postImpactPlans: plans.filter((plan) => postImpact(plan.tick)).length,
      postImpactSafeVerdicts: plans.filter((plan) => postImpact(plan.tick) && plan.guarantee).length,
      perceivedAtTick: observed?.tick ?? null, relevantTraces: relevant.length, minimumRiskTraces,
      firstSelection: observed?.strategyId ?? null, firstSelectionTier: observed?.tier ?? null,
      minimumRiskSelected: episode.certifiedUnavoidable === true && relevant.length > 0 &&
        minimumRiskTraces === relevant.length && episode.minimumRiskCommits === commits && guaranteeClaims === 0,
      guaranteeClaims, commits, minimumRiskCommits: episode.minimumRiskCommits,
      preImpactMinimumRiskCommits: episode.preImpactMinimumRiskCommits ?? null, tookOver: episode.takeoverTicks > 0,
      takeoverTicks: episode.takeoverTicks, egoCollisions: episode.egoCollisionCount, severityProxy: episode.severityProxy,
      harm: compareHarm(observed), firstCommitHarm: compareHarm(firstCommittedPlan),
    };
  });
  const minimumRiskSelectedRate = rate(decisions, (r) => r.minimumRiskSelected);
  const guaranteeClaims = sum(decisions, "guaranteeClaims");
  return {
    passed: atLeast(minimumRiskSelectedRate, 0.9) && guaranteeClaims === 0, minimumRiskSelectedRate, guaranteeClaims,
    certifiedEpisodes: decisions.filter((r) => r.certifiedUnavoidable).length,
    tookOver: decisions.filter((r) => r.tookOver).length,
    noTakeover: decisions.filter((r) => !r.tookOver).length, decisions,
    plannerCommittedEpisodes: decisions.filter((r) => r.commits > 0).length,
    noPlannerCommitEpisodes: decisions.filter((r) => r.commits === 0).length,
    postImpactPlans: sum(decisions, "postImpactPlans"), postImpactSafeVerdicts: sum(decisions, "postImpactSafeVerdicts"),
  };
}
