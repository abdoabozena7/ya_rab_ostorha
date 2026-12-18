import { validatePlanningTrace } from "../../src/reinforcement/parallel-futures-contracts.js";
import { COMMAND_TOLERANCE } from "./pf-benchmark-auditors.mjs";
import {
  atLeast as ge, atMost as le, auditAdaptivity, auditAdaptivityByBlock, auditExecutionCorrespondence, auditLeakage, auditMultiStep,
  auditReplanResponsiveness, auditRlConfigurations, auditSelectionConsistency, auditUnavoidableFallback,
  delta, isComplex, mean, median, planningDecisionRow, rate, sum,
} from "./pf-benchmark-audits.mjs";

export { mean } from "./pf-benchmark-audits.mjs";

export const PF = "parallel-futures-v1";
export const OFF = "parallel-futures-no-learning";
export const FIXED = "parallel-futures-fixed";
export const MATCHED = "fixed-count-at-matched-mean-compute";
export const EXISTING = "selected-multistep-decision-model";
export const AEB = "reactive-aeb";
export const REACTIVE = "reactive-steer-brake";
export const HUMAN = "no-intervention";
export const TIGHT_ON = `${PF}-tight-4`;
export const TIGHT_OFF = `${OFF}-tight-4`;
export const ORACLE = `${PF}-oracle`;
export const SAMPLE_TYPES = Object.freeze(["simple", "complex-branch", "prefix-pruned", "rejected-collision", "unavoidable-fallback", "betrayal-replan"]);

const increment = (hist, key) => { hist[key] = (hist[key] ?? 0) + 1; };

function p95(a) {
  const sorted = a.slice().sort((x, y) => x - y);
  return sorted.length ? sorted[Math.ceil(sorted.length * 0.95) - 1] : null;
}

export function newAudit() {
  return {
    tracesValidated: 0, schemaErrors: 0, singleSegmentOnlyDecisions: 0, selectionMismatches: 0,
    roundedScoreTies: 0, harmTies: 0, acceptedAlternativeTies: 0, inconsistentObjectives: 0,
    modeledDeadlineMisses: 0, illegalSensorTraces: 0,
    auditFailures: [], defaultDecisions: [], samples: {},
    committed: 0, commandMismatches: 0, safetyOverrides: 0, authorityBlends: 0, actuatorConditioned: 0, maxServoIntervalS: 0,
  };
}

export function recordTrace(audit, trace, context, { adaptivity = false, sample = false, oracle = false } = {}) {
  const verdict = validatePlanningTrace(trace);
  const row = planningDecisionRow(trace);
  const ranking = auditSelectionConsistency([trace]);
  audit.tracesValidated++;
  audit.modeledDeadlineMisses += Number(trace.timing.deadlineMet === false);
  audit.illegalSensorTraces += Number(!oracle && (trace.oracle || trace.legalSensorOnly !== true));
  audit.schemaErrors += verdict.errors.length;
  if (!verdict.ok && audit.auditFailures.length < 20) audit.auditFailures.push({ ...context, tick: trace.tick, errors: verdict.errors });
  if (!ranking.passed) {
    audit.selectionMismatches += ranking.mismatches;
    if (audit.auditFailures.length < 20) audit.auditFailures.push({
      ...context, tick: trace.tick, discrepancy: "selection", selected: trace.selectedId, selectedTier: trace.selectionTier, expected: ranking.firstMismatch,
    });
  }
  audit.roundedScoreTies += ranking.roundedScoreTies;
  audit.harmTies += ranking.harmTies;
  audit.acceptedAlternativeTies += ranking.acceptedAlternativeTies;
  audit.inconsistentObjectives += ranking.inconsistentObjectives;
  audit.singleSegmentOnlyDecisions += auditMultiStep([trace]).singleSegmentOnlyDecisions;
  if (adaptivity) audit.defaultDecisions.push({ ...row, block: context.block });
  if (sample && verdict.ok) {
    saveSample(audit, `additional-${(context.job + trace.tick) % 12}`, trace, context);
    if (row.level === "simple") saveSample(audit, "simple", trace, context);
    if (isComplex(row) && trace.candidates.some((c) => c.origin === "branch" && c.status === "evaluated"))
      saveSample(audit, "complex-branch", trace, context);
    if (trace.candidates.some((c) => c.status === "pruned-prefix")) saveSample(audit, "prefix-pruned", trace, context);
    if (trace.candidates.some((c) => c.verdict === "rejected" && c.predictedCollision)) saveSample(audit, "rejected-collision", trace, context);
  }
  return row;
}

export function saveSample(audit, sample, trace, context) {
  if (!audit.samples[sample]) audit.samples[sample] = { trace, context };
}

export function recordExecution(audit, result, context, tick) {
  const execution = auditExecutionCorrespondence([result]);
  audit.committed += execution.commitsAudited;
  audit.commandMismatches += execution.mismatches;
  audit.safetyOverrides += execution.safetyOverrides;
  audit.authorityBlends += execution.authorityBlends;
  audit.actuatorConditioned += execution.actuatorConditioned;
  audit.maxServoIntervalS = Math.max(audit.maxServoIntervalS, execution.maxServoIntervalS);
  if (!result.matches && audit.auditFailures.length < 20) audit.auditFailures.push({ ...context, tick, discrepancy: "execution", ...result });
}

const emptyConfusion = () => ({
  predictedClearActualClear: 0, predictedClearActualCollision: 0,
  predictedCollisionActualClear: 0, predictedCollisionActualCollision: 0, untimedStaticPredictionsExcluded: 0,
});

export function predictionConfusion(intervals, outcome) {
  const result = emptyConfusion();
  for (const { startS, endS, horizonEndS, predictedAtS, untimedStaticImpact } of intervals) {
    if (!(endS > startS)) continue;
    const timedCollision = predictedAtS !== null && predictedAtS <= endS - startS + 1e-6;
    if (!timedCollision && untimedStaticImpact && endS < horizonEndS - 1e-6) {
      result.untimedStaticPredictionsExcluded++;
      continue;
    }
    const prediction = timedCollision || untimedStaticImpact;
    const actual = outcome.events.some((event) => event.egoInvolved && event.tS >= startS - 1e-6 && event.tS < endS - 1e-6);
    result[`${prediction ? "predictedCollision" : "predictedClear"}${actual ? "ActualCollision" : "ActualClear"}`]++;
  }
  return result;
}

function basicMetrics(episodes) {
  const solvable = episodes.filter((e) => e.solvable === true);
  const counts = episodes.flatMap((e) => e.futures);
  return {
    episodes: episodes.length, completed: episodes.filter((e) => e.completed).length, solvableEpisodes: solvable.length,
    collisionFreeSolvable: rate(solvable, (e) => e.collisionFree), collisionFreeAll: rate(episodes, (e) => e.collisionFree),
    egoCollisionFree: rate(episodes, (e) => e.egoCollisionFree), secondaryRate: rate(episodes, (e) => e.secondaryCollision),
    safeRecoveryRate: rate(episodes, (e) => e.safeRecovery), boundaryViolationRate: rate(episodes, (e) => e.boundaryViolation),
    meanSeverityProxy: mean(episodes.map((e) => e.severityProxy)),
    planningDecisions: counts.length, totalFutures: counts.reduce((x, y) => x + y, 0),
    futuresMean: counts.length ? mean(counts) : episodes.length ? 0 : null,
    futuresMedian: counts.length ? median(counts) : episodes.length ? 0 : null,
    predictedVsActual: Object.fromEntries(Object.keys(emptyConfusion()).map((key) => [key, sum(episodes.map((e) => e.predictedVsActual), key)])),
  };
}

export function summarizeEpisodes(episodes) {
  const systems = [...new Set(episodes.map((e) => e.system))];
  return Object.fromEntries(systems.map((system) => {
    const runs = episodes.filter((e) => e.system === system);
    const byFamily = [...new Set(runs.map((r) => r.family))].map((family) => [family, basicMetrics(runs.filter((e) => e.family === family))]);
    return [system, { ...basicMetrics(runs), perFamily: Object.fromEntries(byFamily) }];
  }));
}

export function selectSamples(audits) {
  const eligible = audits.flatMap((a) => Object.entries(a.samples));
  eligible.sort(([, a], [, b]) => a.context.job - b.context.job || a.trace.tick - b.trace.tick);
  const selected = {};
  const unique = (sample) => `${sample.context.job}:${sample.trace.traceId}`;
  const used = new Set();
  for (const name of SAMPLE_TYPES) {
    const available = eligible.filter(([key]) => key === name).map(([, item]) => item);
    const sample = available.find((item) => !used.has(unique(item))) ?? available[0];
    if (!sample) continue;
    selected[name] = sample;
    used.add(unique(sample));
  }
  for (const [name, sample] of eligible) {
    if (Object.keys(selected).length >= 6) break;
    if (!name.startsWith("additional-") || selected[name] || used.has(unique(sample))) continue;
    selected[name] = sample;
    used.add(unique(sample));
  }
  return selected;
}

export function buildReport({ audits, records, samples, config, checkpoint, metrics, sequentialLatency, runtimeSeconds }) {
  const allAudits = audits.map((a) => a.audit);
  const decisions = allAudits.flatMap((a) => a.defaultDecisions);
  const rows = (block) => records.filter((r) => r.block === block).flatMap((r) => r.episodes ?? []);
  const systems = summarizeEpisodes(rows("main"));
  const heldOut = summarizeEpisodes(rows("held-out"));
  const betray = rows("betrayal").filter((r) => r.system === PF);
  const unavoidable = rows("unavoidable");
  const oracle = rows("oracle");
  const sieve = records.filter((r) => r.block === "siege").map((r) => r.siege);
  const fairness = records.filter((r) => r.block === "fairness").map((r) => r.fairness);
  const leakage = records.filter((r) => r.block === "leakage").map((r) => r.leakage);
  const rl = records.filter((r) => r.block === "decision-audit").flatMap((r) => r.rl ?? []);
  const stops = {};
  for (const row of decisions) increment(stops, row.stop);
  const { byLevel, ...adaptivity } = auditAdaptivity(decisions);
  const adaptivityByBlock = auditAdaptivityByBlock(decisions, ["main", "held-out", "betrayal", "unavoidable", "siege", "decision-audit"]);
  const pfCF = systems[PF]?.collisionFreeSolvable;
  const bestReactive = Math.max(systems[AEB]?.collisionFreeSolvable ?? -Infinity, systems[REACTIVE]?.collisionFreeSolvable ?? -Infinity);
  const tight = summarizeEpisodes(rows("tight"));
  const learning = auditRlConfigurations(rl, {
    tightBudgetSolvableCFGain: delta(tight[TIGHT_ON]?.collisionFreeSolvable, tight[TIGHT_OFF]?.collisionFreeSolvable),
    fullBudgetSafetyDelta: delta(pfCF, systems[OFF]?.collisionFreeSolvable),
  });
  const execution = auditExecutionCorrespondence(allAudits);
  const multiStep = auditMultiStep(allAudits);
  const selection = auditSelectionConsistency(allAudits);
  const leakageAudit = auditLeakage(leakage);
  const { decisions: _replanDecisions, ...replan } = auditReplanResponsiveness(betray);
  const { decisions: _existingReplans, ...existingReplan } = auditReplanResponsiveness(rows("betrayal").filter((r) => r.system === EXISTING));
  const lureByFamily = Object.fromEntries([...new Set(betray.map((r) => r.family))].map((family) => {
    const episodes = betray.filter((r) => r.family === family);
    const { decisions: _decisions, ...outcomes } = auditReplanResponsiveness(episodes);
    return [family, { ...outcomes, inLaneBrakingWitnesses: episodes.filter((r) => r.witness?.inLaneBrakingWitness).length }];
  }));
  const { decisions: unavoidableTable, ...minRisk } = auditUnavoidableFallback(unavoidable);
  const oracleCount = sum(oracle, "oraclePlanningTraces");
  const protectedCollisions = sum(sieve.map((r) => r.protected), "egoCollisions");
  const humanCollisions = sum(sieve.map((r) => r.human), "egoCollisions");
  const gates = {
    adaptivity, multiStep,
    selectionConsistency: { passed: selection.passed, mismatches: selection.mismatches, roundedScoreTies: selection.roundedScoreTies,
      harmTies: selection.harmTies, acceptedAlternativeTies: selection.acceptedAlternativeTies, inconsistentObjectives: selection.inconsistentObjectives },
    executionCorrespondence: execution,
    safetyVsReactive: { marginOverBestReactive: delta(pfCF, bestReactive) },
    adaptiveVsFixedMatched: { deltaSolvableCF: delta(pfCF, systems[MATCHED]?.collisionFreeSolvable) },
    noRegressionVsExisting: {
      deltaSolvableCF: delta(pfCF, systems[EXISTING]?.collisionFreeSolvable),
      deltaSecondaryRate: delta(systems[PF]?.secondaryRate, systems[EXISTING]?.secondaryRate),
    },
    rlContribution: learning,
    latency: { p95Ms: p95(sequentialLatency), modeledDeadlineMisses: sum(allAudits, "modeledDeadlineMisses"), decisionsTimed: sequentialLatency.length },
    leakage: leakageAudit,
    promiseThenBetray: {
      collisionFreeSolvable: rate(betray.filter((r) => r.solvable === true), (r) => r.collisionFree),
      replanResponsiveRate: replan.replanResponsiveRate,
      onsetAnchoredResponsiveRate: replan.onsetAnchoredResponsiveRate,
      onsetAnchoredUnconditionalRate: replan.onsetAnchoredUnconditionalRate,
      onsetAnchoredResponsive: replan.onsetAnchoredResponsive, observedInvalidations: replan.observedInvalidations,
      unconditionalResponsiveRate: replan.unconditionalResponsiveRate, lureRate: replan.lureRate,
      invalidated: replan.invalidated, responsive: replan.responsive, lured: replan.lured,
      episodes: betray.length, witnessedSolvable: betray.filter((r) => r.solvable).length,
    },
    unavoidableFallback: minRisk,
    traceSchema: { errors: sum(allAudits, "schemaErrors"), tracesValidated: sum(allAudits, "tracesValidated") },
    aiSurviveSiege: {
      episodesCompleted: sieve.filter((r) => r.human.completed && r.protected.completed && r.protected.protectionTicks > 0).length,
      physicalPairsCompleted: sieve.filter((r) => r.human.completed && r.protected.completed).length,
      pfEgoCollisionsMinusHumanOnly: protectedCollisions - humanCollisions,
      protectedEpisodesObserved: sieve.filter((r) => r.protected.protectionTicks > 0).length,
      pfEgoCollisions: protectedCollisions, humanOnlyEgoCollisions: humanCollisions,
    },
    fairness: {
      identicalDecisionHashes: fairness.length > 0 && fairness.every((f) => f.identical) && sum(fairness, "observed") > 0 &&
        fairness.every((f) => f.pauses === f.majorCommits && (f.pauses === 0 || f.minPauseMs >= 50)),
      pauses: sum(fairness, "pauses"),
    },
  };
  const c = gates.noRegressionVsExisting, b = gates.promiseThenBetray;
  const u = gates.unavoidableFallback, s = gates.aiSurviveSiege;
  const missingSamples = SAMPLE_TYPES.filter((sample) => !samples[sample]);
  const illegalSensorTicks = sum(["main", "held-out", "tight", "betrayal", "unavoidable"].flatMap(rows), "illegalTicks");
  // The shortened development profile deliberately cannot satisfy full-cohort acceptance.
  gates.allPassed = !config.quick && adaptivity.passed && multiStep.passed && selection.passed && execution.passed &&
    ge(gates.safetyVsReactive.marginOverBestReactive, 0.2) && ge(gates.adaptiveVsFixedMatched.deltaSolvableCF, -0.01) &&
    ge(c.deltaSolvableCF, -0.02) && le(c.deltaSecondaryRate, 0.02) &&
    gates.rlContribution.passed && ge(gates.rlContribution.fullBudgetSafetyDelta, -0.01) &&
    le(gates.latency.p95Ms, 16.67) && gates.latency.modeledDeadlineMisses === 0 &&
    leakageAudit.passed && sum(allAudits, "illegalSensorTraces") === 0 && illegalSensorTicks === 0 &&
    b.episodes >= 24 && b.witnessedSolvable === b.episodes && ge(b.collisionFreeSolvable, 0.85) && replan.passed &&
    u.certifiedEpisodes >= 12 && u.passed &&
    gates.traceSchema.errors === 0 && gates.traceSchema.tracesValidated >= 100 &&
    s.episodesCompleted >= 6 && s.protectedEpisodesObserved >= 6 && s.pfEgoCollisionsMinusHumanOnly <= 0 &&
    gates.fairness.identicalDecisionHashes && oracleCount > 0 && missingSamples.length === 0 &&
    records.every((record) => (record.episodes ?? []).every((episode) => episode.completed));

  return {
    schema: "pf-closed-loop-benchmark-v1", config, checkpoint, runtimeSeconds, gates, systems, heldOut,
    fixedMatched: metrics.fixedMatched, futuresPerComplexity: byLevel, adaptivityByBlock, stopReasonHistogram: stops,
    tightBudget: tight, promiseThenBetray: summarizeEpisodes(rows("betrayal")),
    unavoidable: summarizeEpisodes(unavoidable), unavoidableTable, aiSurviveSiege: sieve, fairness, leakage,
    evidence: {
      commandTolerance: COMMAND_TOLERANCE, missingSamples,
      sampleTraces: Object.fromEntries(Object.entries(samples).map(([name, { trace, context }]) => [name, { ...context, tick: trace.tick }])),
      auditFailures: allAudits.flatMap((a) => a.auditFailures).slice(0, 100),
      illegalSensorTraces: sum(allAudits, "illegalSensorTraces"),
      illegalSensorTicks,
      latencyMeanMs: mean(sequentialLatency),
    },
    oracleClone: {
      label: "ORACLE — ground-truth snapshots; offline only, excluded from sensor-only comparisons",
      mode: "Direct default-engine facade closed loop at sensor cadence; optional prefix checks are out of budget because the prefix helper does not accept oracle snapshots. No integrated FSM arbitration.",
      planningTraces: oracleCount, systems: summarizeEpisodes(oracle), episodes: oracle,
    },
    episodes: ["main", "held-out", "tight", "betrayal", "unavoidable"].flatMap(rows),
    methodology: {
      selection: "Independent tier/harm order from trace fields. Recompute baseScore plus the four score parts. For tiers 1 and 2, any candidate within 1e-5 of the best recomputed objective is tied at trace precision. Tier 3 ties use equivalent minimum harm, not the learned objective. Count only a wrong tier or selection outside the eligible tie set as a mismatch.",
      execution: "Bind trace to the controller's lossless estimate and selected program. Re-simulate the first plant command at the measured simulation-time gap since the last proposer call (or reset), then rerun authority/safety/actuator transfer at physics dt. Compare raw command and rounded execution entry.",
      adaptivity: "Spearman rank correlation (average ranks for ties) between complexity score and futures used; median futures for complex+extreme divided by the simple median; distinct futures-used counts; percentage of complex+extreme traces reaching depth >=1; total pruned; and any excess over futures or modeled work limits. Pool default-engine closed loops and the scheduled legal observation audit for gating; exclude fixed/ablation/oracle/probe repeats. Block summaries and work-budget-exhausted fractions per complexity level are diagnostic only.",
      multiStep: "A decision fails if any evaluated candidate spans fewer than two phases/segments or has a prediction horizon below 2.0 s.",
      comparison: "Same planned splits and plants; standard-family solvability comes from library metadata, unseen from post-onset witnesses, boxes from bounds and absence of an empirical witness.",
      safetyComparisons: "Compare main solvable collision-free rates against the stronger reactive arm, the fixed arm with rounded matched mean futures and the existing model. Compare secondary rates on all main seeds; count secondary, rear, or chain-reaction events.",
      predictedVsActual: "Nominal predicted ego contact vs ego-involved physical events over actually executed intervals. Untimed static predictions count only on completed horizons and are marked unscorable on truncated intervals.",
      rl: "Every decision-audit variant uses the same legal snapshots, learned residual predictor and unassisted default-engine reference (45/55/60 min/initial/max futures; 1000 ms work deadline). OFF disables learned proposal/value/depth guidance, not the predictor. For criteria A/B, exploration-only ON retains all learned exploration guidance but uses selectionTerms=false at both budgets, so both ON and OFF select risk-only. Separately report deployed ON decision metrics with selectionTerms=true; they do not supply A/B. Regret is the arm minus reference objective using baseScore + sequence + contingency; agreement is regret <=0.02 or exact program. Exact-only agreement is reported separately. First-hit effort uses the earliest evaluated candidate within the regret margin, compared on paired hits with misses reported. Criterion C and full-budget safety use the deployed closed loop (tight cap four). Claimed FPN use requires nonuniform raw FPN output before mixing with GRU.",
      latency: "Nearest-rank p95 of planner wall times after warm-up, measured sequentially on the main thread once benchmark workers exit. Count deadlineMet=false separately from all emitted traces.",
      leakage: "Compare deterministic scan and trace hashes for private scenario-label changes and a far unobservable actor insertion. Count actor-list/index reads only during the actual planner call.",
      fairness: "Compare per-tick trace, command and accepted pose hashes across an identical pair. Feed the director real commits, add a >=50 ms wall-clock pause at every major commit and render extra director frames.",
      traceSchema: "Validate each genuine emitted planning trace, including diagnostic and oracle blocks. Report validation errors and count; sample categories describe real traced outcomes rather than substitutes.",
      promiseThenBetray: {
        setup: "A fast rear follower traps in-lane braking, a parallel convoy blocks the opposite flank, and the remaining gap initially looks open. Same-plant maneuver witnesses start changing lane and braking no earlier than betrayal onset; a separate in-lane-only maneuver search checks the braking trap.",
        replay: "After the closed loop, replay the exact applied command prefix in two fresh plants (true betrayal and held promise), check that all onset poses match, then continue the program active immediately before onset with its original strategy/context until its plan horizon. Only its ego servo runs: no replanner, actor-aware updates, authority blend or safety intervention.",
        lure: "At or before its first violation, the continued committed program crosses halfway into the promised lane and shares the betrayer's lateral envelope (+0.22 m) and longitudinal neighborhood (within 6 m of bumper separation). Also report whether the held-promise continuation has no hard violation.",
        responsiveness: "Conditional denominator: an active onset program that was not already unsafe and reaches a new actual ego contact, road-boundary violation, or vehicle-box clearance below 0.22 m in the true continuation. On the recorded current legal estimate, re-evaluate the same ongoing program at each tick from onset to its original expiration using the same planning evaluator options and elapsed program context. The first hard violation sets t_obs. Count a different committed program or committed-plan-unsafe at or after t_obs, within 0.6 s of it, and strictly before the physical violation. Report observation delay per episode and both clocks (t_obs and physical onset) against the identical conditional denominator and all episodes. No invalidations yields no rate, not success.",
        parallelFutures: replan, existing: existingReplan, byFamily: lureByFamily,
      },
      unavoidableFallback: "A certified box counts if at least one trace perceives the hazard, every trace from first perception selects minimum-risk or unavoidable, every commit (if any) does likewise, and there is no guarantee claim in the episode. Plans after the first actual ego contact still count; they are additionally reported as postImpactPlans / postImpactSafeVerdicts. Perception uses legal initial hazard flags/scores, front TTC ≤3.1 s, rear TTC ≤2.8 s, or a no-intervention predicted contact/hard collision reason. Report FSM takeover ticks separately from planner commits: the FSM can intervene even without a committed PF program. Harm at first perception and at the first commit uses societal + 6·VRU + 4·tanker; the controller's harm-only intervention trigger requires a reduction of max(1, 15% of human harm).",
      aiSurviveSiege: "Same scripted manual policy and Metro pursuit plant in both arms. Enable emergencyPursuitProtection, emergencyIntelligenceProfile and passive PF only in the protected arm. Count a protected pair only if the real passive session advanced.",
    },
  };
}
