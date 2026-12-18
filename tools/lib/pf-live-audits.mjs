/**
 * Side-effect-free audits for the Parallel Futures live-browser verification.
 *
 * Every function takes plain data recorded from the page (JSON-safe objects) and returns a plain result
 * object `{ audit, passed, ... }`. Nothing here touches the DOM, the file system, the network or any global
 * state, so the same audits can run on live telemetry (tools/verify-parallel-futures-live-browser.mjs) and on
 * deliberately corrupted copies of it (offline negative controls).
 *
 * Recorded shapes (field names mirror window.sim.parallelFutures):
 *   trace     a planning trace as produced by the decision engine (feed().majorEvents[].trace):
 *             { traceId, selectedId, initialState: { ego }, candidates: [{ id, status, verdict, predictedEgo,
 *             evaluation, ... }] }
 *   frame     the director frame (window.sim.parallelFutures.frame()):
 *             { active, mode, phase, traceId, selectedId, reintegrate, candidates: [{ id, visible, travelT,
 *             opacity, dissolve, revealVerdict }] }
 *   sample    one rendered frame of the presentation:
 *             { frame, ghostWorldPositions, ghostStates, ghostRenderedPositions?, ... } where the ghost maps
 *             come from window.sim.parallelFutures.view() ({ [id]: { x, z, heading, t } } for drawn ghosts and
 *             { [id]: { drawn, shownVerdict, revealed, selected, opacity, dissolve, ... } }).
 *   timing    per-frame presentation timing (the verification recorder's frames):
 *             { phase, simScale, tick, camera: [x, y, z, fov], traceId, ... }
 *
 * Exports: auditGhostCorrespondence, auditSelectionReveal, auditVerdictsShown, auditDissolveReintegration,
 * auditPhaseSequence, auditFreeze, auditSlowMotion, auditTimeRestore, auditFrozenActors,
 * auditExecutionFollowsSelected, auditFairnessHashes, auditCompactMode, auditOverlayDrawn, auditSensorClean,
 * auditActorIds, auditPopulation; helpers interpolateTrajectory, evaluationVerdict, expectedShownVerdict,
 * traceVerdictCounts; fault injectors injectScriptedGhosts and injectPredeterminedWinner (they return corrupted
 * deep copies and never mutate their input). Every audit returns { audit, passed, failures: string[], ... } and
 * never throws on malformed data: a corrupted recording simply fails its audit.
 */

export const PF_AUDIT_VERSION = "pf-live-audits-v1";
export const DEFAULT_GHOST_TOLERANCE_M = 0.6;
/** Director phases in the order of a long cinematic. */
export const LONG_PHASE_ORDER = Object.freeze([
  "slowing", "freezing", "separation", "emergence", "exploration", "verdicts",
  "selection", "dissolve", "reintegration", "restoring",
]);
/** Phases during which the winner must not be revealed. */
export const PRE_SELECTION_PHASES = Object.freeze(["slowing", "freezing", "separation", "emergence", "exploration", "verdicts"]);
export const SHOWN_VERDICTS = Object.freeze(["accepted", "uncertain", "rejected", "pruned", "unexplored"]);

const isNum = (v) => typeof v === "number" && Number.isFinite(v);
const isObj = (v) => v !== null && typeof v === "object";
const round = (v, digits = 4) => (isNum(v) ? Math.round(v * 10 ** digits) / 10 ** digits : v);
const uniq = (list) => [...new Set(list)];

// ---------------------------------------------------------------------------------------------------
// Trace helpers
// ---------------------------------------------------------------------------------------------------

/**
 * Linear interpolation of a recorded ego trajectory ([{ t, x, z, heading? }]) with the query time clamped to
 * the recorded range (the same rule the presentation view documents). Returns null for an empty trajectory
 * or a non-finite time.
 */
export function interpolateTrajectory(points, t) {
  if (!Array.isArray(points) || points.length === 0 || !isNum(t)) return null;
  const n = points.length;
  if (n === 1) return { t: points[0].t, x: points[0].x, z: points[0].z, heading: points[0].heading ?? null };
  const t0 = points[0].t;
  const tN = points[n - 1].t;
  const tt = Math.min(tN, Math.max(t0, t));
  let lo = 0;
  let hi = n - 1;
  while (hi - lo > 1) {
    const mid = (lo + hi) >> 1;
    if (points[mid].t <= tt) lo = mid;
    else hi = mid;
  }
  const a = points[lo];
  const b = points[lo + 1];
  const span = b.t - a.t;
  const f = span > 1e-9 ? Math.min(1, Math.max(0, (tt - a.t) / span)) : 0;
  let heading = null;
  if (isNum(a.heading) && isNum(b.heading)) {
    let dh = b.heading - a.heading;
    dh -= 2 * Math.PI * Math.floor((dh + Math.PI) / (2 * Math.PI));
    heading = a.heading + dh * f;
  }
  return { t: tt, x: a.x + (b.x - a.x) * f, z: a.z + (b.z - a.z) * f, heading };
}

/** Verdict of a candidate from its own evaluation (never from presentation logic or the selection). */
export function evaluationVerdict(candidate) {
  if (!candidate) return "unexplored";
  if (candidate.status === "pruned-prefix" || candidate.status === "pruned-dominated") return "pruned";
  if (candidate.status === "unexplored" || !candidate.evaluation) return "unexplored";
  const ev = candidate.evaluation;
  if ((ev.hardViolations?.length ?? 0) > 0) return "rejected";
  const unc = ev.uncertainty?.label ?? "certain";
  if ((ev.softViolations?.length ?? 0) > 0 || unc !== "certain" || ev.uncertainty?.contactInSomeScenario === true) return "uncertain";
  return "accepted";
}

/** The verdict a revealed, non-selected ghost must display for a trace candidate. */
export function expectedShownVerdict(candidate) {
  const recorded = candidate?.verdict;
  return SHOWN_VERDICTS.includes(recorded) ? recorded : evaluationVerdict(candidate);
}

export function traceVerdictCounts(trace) {
  const counts = { accepted: 0, uncertain: 0, rejected: 0, pruned: 0, unexplored: 0, selected: 0 };
  for (const c of trace?.candidates ?? []) {
    const v = c.verdict in counts ? c.verdict : "unexplored";
    counts[v]++;
  }
  return counts;
}

/** Index lookup used by the audits: candidate id -> candidate. */
function candidateMap(trace) {
  return new Map((trace?.candidates ?? []).filter((c) => c && typeof c.id === "string").map((c) => [c.id, c]));
}

function unwrapFrame(entry) {
  if (!isObj(entry)) return null;
  return isObj(entry.frame) ? entry.frame : entry.candidates !== undefined || entry.phase !== undefined ? entry : null;
}

// ---------------------------------------------------------------------------------------------------
// (a) Ghost correspondence: every drawn ghost is a candidate of the presented trace, at the position the
//     trace's own predicted trajectory has at the ghost's travel time.
// ---------------------------------------------------------------------------------------------------

/**
 * Every drawn ghost must be a candidate of the presented trace, scheduled by the director frame (visible there)
 * and sit at the position the trace's own predicted trajectory has at the ghost's travel time.
 *
 * A ghost that is drawn while its director frame does not mark the candidate visible (a dissolved or not yet
 * emerged future that is still rendered) is a presentation/telemetry mismatch and fails the audit with no
 * tolerance: the ghost maps and the frame are read in the same animation frame, so there is no render latency
 * to absorb. Evidence for the zero tolerance: tools/verify-parallel-futures-live-browser.mjs on the real page saw
 * 0 of 2455 ghost observations over 5 presented traces (previous bundle) and 0 of 2807 over 8 presented traces
 * (rebuilt bundle, including short echo cinematics) drawn while invisible; the real director + view driven
 * offline through a whole long cinematic (tests/pf-live-audits.test.js): 0 of 2946.
 *
 * @param {object} args
 * @param {object} [args.trace]   the presented planning trace (samples of other traces are skipped)
 * @param {object[]} [args.traces] alternatively, several traces (looked up by each sample's frame.traceId)
 * @param {object[]} args.samples [{ ghostWorldPositions, ghostStates, frame, ghostRenderedPositions? }]
 * @param {number} [args.toleranceM=0.6] maximum allowed position error between drawn ghost and trace
 */
export function auditGhostCorrespondence({ trace = null, traces = null, samples = [], toleranceM = DEFAULT_GHOST_TOLERANCE_M } = {}) {
  const byTraceId = new Map();
  for (const t of [trace, ...(Array.isArray(traces) ? traces : [])].filter(Boolean)) byTraceId.set(t.traceId, t);
  const maps = new Map([...byTraceId].map(([id, t]) => [id, candidateMap(t)]));
  const unknownIds = new Set();
  const unscheduledIds = new Set();
  const drawnWhileInvisibleIds = new Set();
  const unusableTrajectoryIds = new Set();
  const distinctGhostIds = new Set();
  const tracesChecked = new Set();
  const errors = [];
  let samplesWithGhosts = 0;
  let ghostObservations = 0;
  let otherTraceSamples = 0;
  let missingFrameSamples = 0;
  let timeOutOfRange = 0;
  let drawnWhileInvisible = 0;
  let maxFrameTravelTDeltaS = 0;
  let renderedChecked = 0;
  let maxRenderedVsWorldM = 0;
  let worst = null;
  let headingChecked = 0;
  let maxHeadingErrorRad = 0;

  for (let si = 0; si < samples.length; si++) {
    const sample = samples[si];
    const positions = sample?.ghostWorldPositions;
    if (!isObj(positions)) continue;
    const ids = Object.keys(positions);
    if (!ids.length) continue;
    const frame = unwrapFrame(sample);
    const frameTraceId = frame?.traceId ?? null;
    if (!frame || frame.active === false) {
      missingFrameSamples++;
      for (const id of ids) unscheduledIds.add(id);
      samplesWithGhosts++;
      continue;
    }
    const sampleTrace = byTraceId.get(frameTraceId) ?? null;
    if (!sampleTrace) {
      // A frame of a trace we were not given: only an error when the caller supplied one specific trace and
      // the frame claims no trace at all (a ghost drawn without any presented trace).
      if (!frameTraceId) {
        missingFrameSamples++;
        for (const id of ids) unscheduledIds.add(id);
      } else otherTraceSamples++;
      samplesWithGhosts++;
      continue;
    }
    tracesChecked.add(sampleTrace.traceId);
    samplesWithGhosts++;
    const cands = maps.get(sampleTrace.traceId);
    const frameCands = new Map((frame.candidates ?? []).map((c) => [c.id, c]));
    const init = sampleTrace.initialState?.ego ?? null;
    for (const id of ids) {
      const pos = positions[id];
      ghostObservations++;
      distinctGhostIds.add(id);
      const cand = cands.get(id);
      if (!cand) {
        unknownIds.add(id);
        continue;
      }
      const fc = frameCands.get(id);
      if (!fc) unscheduledIds.add(id);
      else if (fc.visible !== true) {
        drawnWhileInvisible++;
        drawnWhileInvisibleIds.add(id);
      }
      const t = pos?.t;
      let expected = null;
      const usable = Array.isArray(cand.predictedEgo) && cand.predictedEgo.length >= 2;
      if (usable) expected = isNum(t) ? interpolateTrajectory(cand.predictedEgo, t) : null;
      else if (init) expected = { t: 0, x: init.x, z: init.z, heading: init.heading ?? null };
      if (!usable) unusableTrajectoryIds.add(id);
      if (!expected || !isNum(pos?.x) || !isNum(pos?.z)) {
        timeOutOfRange++;
        continue;
      }
      if (usable) {
        const tEnd = cand.predictedEgo[cand.predictedEgo.length - 1].t;
        const t0 = cand.predictedEgo[0].t;
        if (t < t0 - 1e-6 || t > tEnd + 1e-6) timeOutOfRange++;
      }
      const err = Math.hypot(pos.x - expected.x, pos.z - expected.z);
      errors.push(err);
      if (!worst || err > worst.errorM) {
        worst = {
          sampleIndex: si, id, traceId: sampleTrace.traceId, t: round(t, 4), errorM: round(err, 5),
          actual: { x: round(pos.x, 4), z: round(pos.z, 4) }, expected: { x: round(expected.x, 4), z: round(expected.z, 4) },
        };
      }
      if (fc && isNum(fc.travelT) && isNum(t)) maxFrameTravelTDeltaS = Math.max(maxFrameTravelTDeltaS, Math.abs(fc.travelT - t));
      if (isNum(pos.heading) && isNum(expected.heading)) {
        let dh = pos.heading - expected.heading;
        dh -= 2 * Math.PI * Math.floor((dh + Math.PI) / (2 * Math.PI));
        headingChecked++;
        maxHeadingErrorRad = Math.max(maxHeadingErrorRad, Math.abs(dh));
      }
      // Rendered instance position equals the trace pose except for the chosen ghost converging onto the real car.
      const rendered = sample.ghostRenderedPositions?.[id];
      const converging = (frame.reintegrate ?? 0) > 1e-3 && (sample.ghostStates?.[id]?.selected === true || frame.selectedId === id);
      if (rendered && isNum(rendered.x) && isNum(rendered.z) && !converging) {
        renderedChecked++;
        maxRenderedVsWorldM = Math.max(maxRenderedVsWorldM, Math.hypot(rendered.x - pos.x, rendered.z - pos.z));
      }
    }
  }
  const maxErrorM = errors.length ? Math.max(...errors) : null;
  const meanErrorM = errors.length ? errors.reduce((a, b) => a + b, 0) / errors.length : null;
  const failures = [];
  if (!tracesChecked.size) failures.push("no sample belonged to a given trace");
  if (!ghostObservations) failures.push("no drawn ghost observed");
  if (unknownIds.size) failures.push(`ghost ids not in the presented trace: ${[...unknownIds].join(",")}`);
  if (unscheduledIds.size) failures.push(`ghosts drawn without an active frame schedule: ${[...unscheduledIds].join(",")}`);
  if (drawnWhileInvisible) failures.push(`${drawnWhileInvisible} ghost observation(s) drawn while the director frame does not mark the candidate visible: ${[...drawnWhileInvisibleIds].join(",")}`);
  if (maxErrorM !== null && maxErrorM > toleranceM) failures.push(`max ghost position error ${round(maxErrorM, 4)} m > ${toleranceM} m`);
  if (timeOutOfRange) failures.push(`${timeOutOfRange} ghost observation(s) with a travel time outside the recorded trajectory`);
  if (maxFrameTravelTDeltaS > 0.02) failures.push(`ghost travel time differs from the director frame by ${round(maxFrameTravelTDeltaS, 4)} s`);
  if (renderedChecked && maxRenderedVsWorldM > 0.1) failures.push(`rendered ghost positions deviate ${round(maxRenderedVsWorldM, 4)} m from the trace pose`);
  return {
    audit: "ghost-correspondence",
    passed: failures.length === 0 && errors.length > 0,
    toleranceM,
    tracesChecked: [...tracesChecked],
    samplesTotal: samples.length,
    samplesWithGhosts,
    ghostObservations,
    positionsCompared: errors.length,
    otherTraceSamples,
    missingFrameSamples,
    distinctGhostIds: [...distinctGhostIds].sort(),
    maxErrorM: round(maxErrorM, 5),
    meanErrorM: round(meanErrorM, 5),
    worst,
    unknownIds: [...unknownIds],
    unscheduledIds: [...unscheduledIds],
    unusableTrajectoryIds: [...unusableTrajectoryIds],
    timeOutOfRange,
    drawnWhileInvisible,
    drawnWhileInvisibleIds: [...drawnWhileInvisibleIds],
    maxFrameTravelTDeltaS: round(maxFrameTravelTDeltaS, 6),
    headingChecked,
    maxHeadingErrorRad: round(maxHeadingErrorRad, 5),
    renderedChecked,
    maxRenderedVsWorldM: round(maxRenderedVsWorldM, 5),
    failures,
  };
}

// ---------------------------------------------------------------------------------------------------
// (b) Selection reveal: the presentation reveals/highlights exactly trace.selectedId, and only after the
//     verdict beat; verdict colours are the trace's own verdicts.
// ---------------------------------------------------------------------------------------------------

/**
 * @param {object} args
 * @param {object} args.trace   the presented planning trace
 * @param {object[]} args.frames chronological frames of the presentation. Each entry is a director frame or a
 *   sample wrapper `{ frame, ghostStates }` (ghostStates = view().ghostStates).
 */
export function auditSelectionReveal({ trace, frames = [] } = {}) {
  const violations = [];
  const cands = candidateMap(trace);
  const selectedId = trace?.selectedId ?? null;
  const selectedCandidate = selectedId ? cands.get(selectedId) ?? null : null;
  const entries = [];
  for (let i = 0; i < frames.length; i++) {
    const frame = unwrapFrame(frames[i]);
    if (!frame || frame.active === false || frame.traceId !== trace?.traceId) continue;
    entries.push({ i, frame, ghostStates: frames[i]?.ghostStates ?? frames[i]?.view?.ghostStates ?? null });
  }
  const cinematic = (f) => f.phase !== "compact";
  // First frame at which each judged (accepted / uncertain / rejected, non-selected) candidate shows its verdict.
  const firstReveal = new Map();
  let firstSelectedPos = -1;
  let wrongWinnerFrames = 0;
  let earlyRevealFrames = 0;
  let ghostWrongWinner = 0;
  let verdictMismatches = 0;
  let selectedGhostSolid = false;
  let selectedFrames = 0;
  let revealedGhostObservations = 0;
  for (let p = 0; p < entries.length; p++) {
    const { i, frame, ghostStates } = entries[p];
    const sel = frame.selectedId ?? null;
    if (sel !== null) {
      selectedFrames++;
      if (sel !== selectedId) {
        wrongWinnerFrames++;
        if (violations.length < 20) violations.push({ kind: "wrong-winner", frameIndex: i, phase: frame.phase, shown: sel, expected: selectedId });
      } else if (firstSelectedPos < 0) firstSelectedPos = p;
      if (cinematic(frame)) {
        const preSelection = PRE_SELECTION_PHASES.includes(frame.phase);
        const unrevealed = (frame.candidates ?? []).filter((c) => {
          const cand = cands.get(c.id);
          return c.visible !== false && cand && c.id !== selectedId && ["accepted", "uncertain", "rejected"].includes(cand.verdict) && c.revealVerdict !== true;
        });
        if (preSelection || unrevealed.length) {
          earlyRevealFrames++;
          if (violations.length < 20) {
            violations.push({ kind: "early-reveal", frameIndex: i, phase: frame.phase, shown: sel, unrevealedVerdicts: unrevealed.map((c) => c.id) });
          }
        }
      }
    }
    for (const c of frame.candidates ?? []) {
      const cand = cands.get(c.id);
      if (!cand || c.id === selectedId || !["accepted", "uncertain", "rejected"].includes(cand.verdict)) continue;
      if (c.revealVerdict === true && !firstReveal.has(c.id)) firstReveal.set(c.id, p);
    }
    if (isObj(ghostStates)) {
      for (const [id, gs] of Object.entries(ghostStates)) {
        const cand = cands.get(id);
        if (!cand || gs?.drawn === false) continue;
        if ((gs.selected === true || (isNum(gs.solidity) && gs.solidity > 0.05)) && id !== selectedId) {
          ghostWrongWinner++;
          if (violations.length < 20) violations.push({ kind: "ghost-highlights-other-candidate", frameIndex: i, phase: frame.phase, id, expected: selectedId });
        }
        if (id === selectedId && gs.selected === true && (gs.solidity ?? 0) > 0.5) selectedGhostSolid = true;
        if (gs.revealed === true && gs.selected !== true) {
          revealedGhostObservations++;
          const want = expectedShownVerdict(cand);
          if (gs.shownVerdict !== want) {
            verdictMismatches++;
            if (violations.length < 20) violations.push({ kind: "verdict-mismatch", frameIndex: i, id, shown: gs.shownVerdict, expected: want });
          }
        }
        if (gs.revealed !== true && gs.selected !== true && gs.shownVerdict !== undefined && gs.shownVerdict !== "exploring") {
          verdictMismatches++;
          if (violations.length < 20) violations.push({ kind: "verdict-shown-before-reveal", frameIndex: i, id, shown: gs.shownVerdict });
        }
      }
    }
  }
  const revealPositions = [...firstReveal.values()];
  const lastVerdictRevealPos = revealPositions.length ? Math.max(...revealPositions) : -1;
  const verdictBeatObserved = revealPositions.length >= 1;
  const verdictsPrecedeSelection = firstSelectedPos >= 0 && verdictBeatObserved && lastVerdictRevealPos < firstSelectedPos;
  if (verdictBeatObserved && firstSelectedPos >= 0 && !verdictsPrecedeSelection) {
    violations.push({ kind: "selection-before-verdicts", firstSelectedFrame: entries[firstSelectedPos]?.i, lastVerdictRevealFrame: entries[lastVerdictRevealPos]?.i });
  }
  const evalOrder = (c) => (isNum(c?.evaluationOrder) ? c.evaluationOrder : null);
  const firstCandidate = (trace?.candidates ?? [])[0] ?? null;
  const failures = [];
  if (!entries.length) failures.push("no frame of the presented trace");
  if (!selectedCandidate) failures.push("trace.selectedId does not reference a candidate");
  if (firstSelectedPos < 0) failures.push("the trace's selected candidate was never revealed");
  if (!verdictBeatObserved) failures.push("no candidate verdict was revealed before the end of the presentation");
  if (wrongWinnerFrames) failures.push(`${wrongWinnerFrames} frame(s) reveal a candidate other than trace.selectedId`);
  if (ghostWrongWinner) failures.push(`${ghostWrongWinner} ghost state(s) highlight a candidate other than trace.selectedId`);
  if (earlyRevealFrames) failures.push(`${earlyRevealFrames} frame(s) reveal the winner before the verdict beat finished`);
  if (verdictBeatObserved && firstSelectedPos >= 0 && !verdictsPrecedeSelection) failures.push("selection revealed before the last verdict");
  if (verdictMismatches) failures.push(`${verdictMismatches} ghost verdict(s) differ from the trace candidate's own verdict`);
  return {
    audit: "selection-reveal",
    passed: failures.length === 0,
    traceId: trace?.traceId ?? null,
    expectedSelectedId: selectedId,
    framesChecked: entries.length,
    framesWithSelection: selectedFrames,
    firstSelectedFrame: firstSelectedPos >= 0 ? entries[firstSelectedPos].i : null,
    firstSelectedPhase: firstSelectedPos >= 0 ? entries[firstSelectedPos].frame.phase : null,
    lastVerdictRevealFrame: lastVerdictRevealPos >= 0 ? entries[lastVerdictRevealPos].i : null,
    verdictsRevealedBeforeSelection: revealPositions.filter((p) => firstSelectedPos < 0 || p < firstSelectedPos).length,
    verdictsPrecedeSelection,
    selectedGhostSolidified: selectedGhostSolid,
    wrongWinnerFrames,
    earlyRevealFrames,
    ghostWrongWinner,
    verdictMismatches,
    revealedGhostObservations,
    // The "always highlights the first candidate" fault is only distinguishable when the winner is not first.
    discriminating: Boolean(selectedCandidate && firstCandidate && firstCandidate.id !== selectedId && evalOrder(selectedCandidate) !== 0),
    selectedIndexInTrace: selectedCandidate ? (trace.candidates ?? []).indexOf(selectedCandidate) : null,
    selectedEvaluationOrder: evalOrder(selectedCandidate),
    violations,
    failures,
  };
}

// ---------------------------------------------------------------------------------------------------
// Presentation timing audits (recorder frames: { phase, simScale, tick, camera, traceId, active, ... })
// ---------------------------------------------------------------------------------------------------

/** Compresses consecutive identical values. */
function runs(values) {
  const out = [];
  for (const v of values) if (out[out.length - 1] !== v) out.push(v);
  return out;
}

/** True when `needle` is an ordered (not necessarily contiguous) subsequence of `haystack`. */
function isSubsequence(needle, haystack) {
  let k = 0;
  for (const item of haystack) if (item === needle[k]) k++;
  return k === needle.length;
}

/** The long cinematic's phases must be observed in order (restoring last). */
export function auditPhaseSequence({ phases = [], required = LONG_PHASE_ORDER } = {}) {
  const observed = runs(phases.filter((p) => p && p !== "idle"));
  const missing = required.filter((p) => !observed.includes(p));
  const ordered = isSubsequence(required, observed);
  return {
    audit: "phase-sequence",
    passed: missing.length === 0 && ordered,
    required: [...required],
    observed,
    missing,
    ordered,
  };
}

/**
 * Freeze audit over the verification recorder's frames. A freeze is a maximal run of consecutive frames with
 * simScale == 0 (the World does not step). Within it the World tick must be constant, the display must keep
 * rendering (frames advance in wall clock) and the camera must move.
 */
export function auditFreeze({ frames = [], minFreezeFrames = 10, cameraMoveM = 0.5, cameraMoveFovDeg = 0.5 } = {}) {
  const groups = [];
  let cur = null;
  for (let i = 0; i < frames.length; i++) {
    const f = frames[i];
    const frozen = f && f.simScale === 0 && f.active !== false;
    if (frozen) {
      if (!cur) cur = { start: i, end: i, ticks: new Set(), traceIds: new Set(), phases: new Set(), cam0: f.camera ?? null, maxMoveM: 0, maxFovDeg: 0, clock0: f.clockMs ?? null, clock1: f.clockMs ?? null };
      cur.end = i;
      cur.ticks.add(f.tick);
      if (f.traceId) cur.traceIds.add(f.traceId);
      if (f.phase) cur.phases.add(f.phase);
      if (Array.isArray(f.camera) && Array.isArray(cur.cam0)) {
        cur.maxMoveM = Math.max(cur.maxMoveM, Math.hypot(f.camera[0] - cur.cam0[0], f.camera[1] - cur.cam0[1], f.camera[2] - cur.cam0[2]));
        cur.maxFovDeg = Math.max(cur.maxFovDeg, Math.abs((f.camera[3] ?? 0) - (cur.cam0[3] ?? 0)));
      }
      cur.clock1 = f.clockMs ?? cur.clock1;
    } else if (cur) {
      groups.push(cur);
      cur = null;
    }
  }
  if (cur) groups.push(cur);
  const summary = groups.map((g) => ({
    firstFrame: g.start,
    lastFrame: g.end,
    frames: g.end - g.start + 1,
    ticks: [...g.ticks],
    traceIds: [...g.traceIds],
    phases: [...g.phases],
    cameraMaxMoveM: round(g.maxMoveM, 4),
    cameraMaxFovDeltaDeg: round(g.maxFovDeg, 4),
    durationMs: isNum(g.clock0) && isNum(g.clock1) ? round(g.clock1 - g.clock0, 1) : null,
  }));
  const major = summary.filter((g) => g.frames >= minFreezeFrames);
  const tickConstant = major.length > 0 && major.every((g) => g.ticks.length === 1);
  const cameraMoved = major.length > 0 && major.some((g) => g.cameraMaxMoveM > cameraMoveM || g.cameraMaxFovDeltaDeg > cameraMoveFovDeg);
  const failures = [];
  if (!major.length) failures.push("no freeze of at least the minimum length");
  if (major.length && !tickConstant) failures.push("the World tick changed while frozen");
  if (major.length && !cameraMoved) failures.push("the camera did not move during the freeze");
  return {
    audit: "freeze",
    passed: failures.length === 0,
    freezeObserved: major.length > 0,
    simTickConstantDuringFreeze: tickConstant,
    cameraMovedDuringFreeze: cameraMoved,
    freezes: summary,
    failures,
  };
}

/**
 * Slow motion: the World runs slowed (0 < simScale < 1) while its tick advances in the frames immediately before
 * the first frozen frame. Contiguous runs of slowed frames are reported as segments; an early hazard that
 * resolves can slow time before the real decision, but only the segment that ends at the freeze (the lead)
 * decides the audit. The presentation's own (visual) time ramp is reported alongside.
 */
export function auditSlowMotion({ frames = [], minFrames = 3, maxMinScale = 0.9, joinGapFrames = 3 } = {}) {
  const firstFrozen = frames.findIndex((f) => f && f.simScale === 0 && f.active !== false);
  const limit = firstFrozen >= 0 ? firstFrozen : frames.length;
  let slow = 0;
  let minScale = 1;
  let tickAdvance = 0;
  let lastTick = null;
  let firstSlow = null;
  let lastSlow = null;
  const segments = [];
  let seg = null;
  for (let i = 0; i < limit; i++) {
    const f = frames[i];
    if (!f) continue;
    if (f.simScale > 0 && f.simScale < 1) {
      slow++;
      minScale = Math.min(minScale, f.simScale);
      if (firstSlow === null) firstSlow = i;
      lastSlow = i;
      if (lastTick !== null && f.tick > lastTick) tickAdvance += f.tick - lastTick;
      lastTick = f.tick;
      seg ??= { firstFrame: i, lastFrame: i, frames: 0, minSimScale: 1, tickFrom: f.tick, tickTo: f.tick, phases: new Set(), clock0: f.clockMs ?? null, clock1: f.clockMs ?? null };
      seg.lastFrame = i;
      seg.frames++;
      seg.minSimScale = Math.min(seg.minSimScale, f.simScale);
      seg.tickTo = f.tick;
      if (f.phase) seg.phases.add(f.phase);
      seg.clock1 = f.clockMs ?? seg.clock1;
    } else if (seg) {
      segments.push(seg);
      seg = null;
    }
  }
  if (seg) segments.push(seg);
  const lead = firstFrozen >= 0 ? segments.filter((s) => limit - 1 - s.lastFrame <= joinGapFrames).pop() ?? null : null;
  const firstVisualZero = frames.findIndex((f) => f && f.visualScale === 0 && f.active !== false);
  const visualLimit = firstVisualZero >= 0 ? firstVisualZero : frames.length;
  let visualSlow = 0;
  let visualMin = 1;
  for (let i = 0; i < visualLimit; i++) {
    const v = frames[i]?.visualScale;
    if (v > 0 && v < 1) {
      visualSlow++;
      visualMin = Math.min(visualMin, v);
    }
  }
  const failures = [];
  if (firstFrozen < 0) failures.push("no frozen frame: there is no lead into a freeze");
  else if (!lead) failures.push(`no slow-motion frame directly before the first frozen frame (${slow} slowed frame(s) earlier)`);
  else {
    if (lead.frames < minFrames) failures.push(`only ${lead.frames} slow-motion frame(s) directly before the first frozen frame`);
    if (lead.tickTo - lead.tickFrom < 1) failures.push("the World tick did not advance during the slow-motion lead");
    if (lead.minSimScale > maxMinScale) failures.push(`the slow-motion lead never went below ${maxMinScale} (min ${round(lead.minSimScale, 3)})`);
  }
  const describe = (s) => ({
    firstFrame: s.firstFrame, lastFrame: s.lastFrame, frames: s.frames, minSimScale: round(s.minSimScale, 4),
    tickFrom: s.tickFrom, tickTo: s.tickTo, ticksAdvanced: s.tickTo - s.tickFrom, phases: [...s.phases],
    presentationMs: s.clock0 !== null && s.clock1 !== null ? round(s.clock1 - s.clock0, 1) : null,
  });
  return {
    audit: "slow-motion",
    passed: failures.length === 0,
    lead: lead ? describe(lead) : null,
    slowFrames: slow,
    minSimScale: slow ? round(minScale, 4) : null,
    ticksAdvancedDuringSlow: tickAdvance,
    firstSlowFrame: firstSlow,
    lastSlowFrame: lastSlow,
    firstFrozenFrame: firstFrozen >= 0 ? firstFrozen : null,
    segments: segments.map(describe),
    visualSlowFrames: visualSlow,
    minVisualScale: visualSlow ? round(visualMin, 4) : null,
    thresholds: { minFrames, maxMinScale, joinGapFrames },
    failures,
  };
}

/** Time restore: after the last frozen frame simScale returns to 1 and the World tick advances again. */
export function auditTimeRestore({ frames = [], minTicksAfter = 5 } = {}) {
  let lastFrozen = -1;
  for (let i = 0; i < frames.length; i++) if (frames[i]?.simScale === 0 && frames[i]?.active !== false) lastFrozen = i;
  if (lastFrozen < 0) return { audit: "time-restore", passed: false, failures: ["no frozen frame"], lastFrozenFrame: null };
  const after = frames.slice(lastFrozen + 1);
  const full = after.findIndex((f) => f && f.simScale >= 0.999);
  const tickAtFreeze = frames[lastFrozen].tick;
  const tickLater = after.length ? Math.max(...after.map((f) => f.tick)) : tickAtFreeze;
  const failures = [];
  if (full < 0) failures.push("simScale never returned to 1 after the freeze");
  if (tickLater - tickAtFreeze < minTicksAfter) failures.push(`the World advanced only ${tickLater - tickAtFreeze} tick(s) after the freeze`);
  return {
    audit: "time-restore",
    passed: failures.length === 0,
    lastFrozenFrame: lastFrozen,
    frozenAtTick: tickAtFreeze,
    firstFullSpeedFrame: full >= 0 ? lastFrozen + 1 + full : null,
    ticksAdvancedAfterFreeze: tickLater - tickAtFreeze,
    restoreFrames: after.slice(0, full >= 0 ? full : after.length).filter((f) => f.simScale > 0 && f.simScale < 1).length,
    failures,
  };
}

/**
 * Actors must be static while frozen: snapshots ({ wallMs, tick, actors: { id: [x, z, heading, speed] } }) taken
 * during the same freeze at least `minSeparationMs` apart must be identical.
 */
export function auditFrozenActors({ snapshots = [], minSeparationMs = 1000, epsilon = 1e-9 } = {}) {
  let best = null;
  for (let i = 0; i < snapshots.length; i++) {
    for (let j = i + 1; j < snapshots.length; j++) {
      const a = snapshots[i];
      const b = snapshots[j];
      if (a.tick !== b.tick || !(b.wallMs - a.wallMs >= minSeparationMs)) continue;
      const idsA = Object.keys(a.actors ?? {});
      const idsB = Object.keys(b.actors ?? {});
      const sameIds = idsA.length === idsB.length && idsA.every((id) => id in b.actors);
      let maxDelta = 0;
      let compared = 0;
      for (const id of idsA) {
        const pa = a.actors[id];
        const pb = b.actors[id];
        if (!pb) continue;
        for (let k = 0; k < Math.min(pa.length, pb.length); k++) {
          if (isNum(pa[k]) && isNum(pb[k])) maxDelta = Math.max(maxDelta, Math.abs(pa[k] - pb[k]));
        }
        compared++;
      }
      const cand = { first: i, second: j, tick: a.tick, separationMs: round(b.wallMs - a.wallMs, 1), actors: compared, sameIds, maxDelta };
      if (!best || cand.separationMs > best.separationMs) best = cand;
    }
  }
  const failures = [];
  if (!best) failures.push(`no two snapshots of one freeze at least ${minSeparationMs} ms apart`);
  else {
    if (!best.sameIds) failures.push("the set of actors changed during the freeze");
    if (best.maxDelta > epsilon) failures.push(`an actor moved ${best.maxDelta} while frozen`);
    if (best.actors < 1) failures.push("no actor compared");
  }
  return { audit: "frozen-actors", passed: failures.length === 0, comparison: best, failures };
}

/**
 * Dissolve and reintegration, from per-frame samples ({ frame, ghostStates, ghostRenderedPositions, ego }).
 * Rejected futures must reach full dissolve (opacity 0) before the chosen one reintegrates; the chosen ghost
 * converges onto the real car.
 */
export function auditDissolveReintegration({ trace, samples = [], convergeM = 0.15 } = {}) {
  const cands = candidateMap(trace);
  const selectedId = trace?.selectedId ?? null;
  const info = new Map();
  let reintegrateMax = 0;
  let reintegrateFirstRising = null;
  let reintegrationFrames = 0;
  let nonSelectedDrawnDuringReintegration = 0;
  let selectedGap = null;
  let selectedGapAllowed = null;
  let selectedOpacityEarly = 0;
  let selectedOpacityPeak = 0;
  let selectedOpacityEnd = null;
  let lastReintegrationIdx = -1;
  for (let si = 0; si < samples.length; si++) {
    const s = samples[si];
    const frame = unwrapFrame(s);
    if (!frame || frame.active === false || frame.traceId !== trace?.traceId) continue;
    const states = s.ghostStates ?? {};
    for (const [id, gs] of Object.entries(states)) {
      const cand = cands.get(id);
      if (!cand || id === selectedId) continue;
      const rec = info.get(id) ?? { id, verdict: cand.verdict, maxDissolve: 0, peakOpacity: 0, lastDrawnSample: -1, drawn: false };
      rec.maxDissolve = Math.max(rec.maxDissolve, gs.dissolve ?? 0);
      rec.peakOpacity = Math.max(rec.peakOpacity, gs.opacity ?? 0);
      if (gs.drawn) {
        rec.lastDrawnSample = si;
        rec.drawn = true;
      }
      info.set(id, rec);
    }
    const rI = frame.reintegrate ?? 0;
    reintegrateMax = Math.max(reintegrateMax, rI);
    if (frame.phase === "reintegration") {
      reintegrationFrames++;
      lastReintegrationIdx = si;
      if (reintegrateFirstRising === null && rI > 0.02) reintegrateFirstRising = si;
      for (const [id, gs] of Object.entries(states)) if (id !== selectedId && gs?.drawn) nonSelectedDrawnDuringReintegration++;
    }
    const sg = states[selectedId];
    if (sg) {
      if (frame.phase === "exploration") selectedOpacityEarly = Math.max(selectedOpacityEarly, sg.opacity ?? 0);
      if (frame.phase === "selection" || frame.phase === "dissolve" || frame.phase === "reintegration") selectedOpacityPeak = Math.max(selectedOpacityPeak, sg.opacity ?? 0);
      if (frame.phase === "restoring" || frame.phase === "idle") selectedOpacityEnd = sg.drawn ? sg.opacity ?? 0 : 0;
    }
    if (rI >= 0.98 && sg?.drawn && s.ghostRenderedPositions?.[selectedId] && isObj(s.ego)) {
      const r = s.ghostRenderedPositions[selectedId];
      const w = s.ghostWorldPositions?.[selectedId];
      selectedGap = Math.hypot(r.x - s.ego.x, r.z - s.ego.z);
      // At reintegrate = 0.98 two percent of the way from the recorded end pose to the car remains.
      selectedGapAllowed = convergeM + 0.03 * (w ? Math.hypot(w.x - s.ego.x, w.z - s.ego.z) : 0);
    }
  }
  const judged = [...info.values()].filter((r) => ["rejected", "uncertain", "accepted"].includes(r.verdict) && r.peakOpacity > 0.05);
  const dissolved = judged.filter((r) => r.maxDissolve >= 0.99);
  const rejected = judged.filter((r) => r.verdict === "rejected");
  const rejectedDissolved = rejected.filter((r) => r.maxDissolve >= 0.99);
  const failures = [];
  if (!rejected.length) failures.push("no rejected ghost was visible");
  else if (rejectedDissolved.length !== rejected.length) failures.push(`${rejected.length - rejectedDissolved.length} rejected ghost(s) never dissolved completely`);
  if (judged.length && dissolved.length !== judged.length) failures.push(`${judged.length - dissolved.length} non-selected ghost(s) never dissolved completely`);
  if (nonSelectedDrawnDuringReintegration) failures.push("a non-selected ghost was still drawn during reintegration");
  if (reintegrationFrames < 2) failures.push("no reintegration frames");
  if (reintegrateMax < 0.98) failures.push(`reintegrate progress reached only ${round(reintegrateMax, 3)}`);
  if (selectedGap !== null && selectedGap > selectedGapAllowed) failures.push(`the chosen ghost ended ${round(selectedGap, 3)} m from the real car (allowed ${round(selectedGapAllowed, 3)} m)`);
  if (!(selectedOpacityPeak > selectedOpacityEarly)) failures.push("the chosen ghost's opacity did not rise after selection");
  return {
    audit: "dissolve-reintegration",
    passed: failures.length === 0,
    dissolveObserved: dissolved.length > 0 && rejectedDissolved.length === rejected.length,
    reintegrationObserved: reintegrationFrames >= 2 && reintegrateMax >= 0.98 && nonSelectedDrawnDuringReintegration === 0,
    judgedGhosts: judged.length,
    dissolvedGhosts: dissolved.length,
    rejectedGhosts: rejected.length,
    rejectedDissolved: rejectedDissolved.length,
    rejectedMaxDissolve: rejected.length ? round(Math.min(...rejected.map((r) => r.maxDissolve)), 4) : null,
    reintegrationFrames,
    reintegrateMax: round(reintegrateMax, 4),
    nonSelectedDrawnDuringReintegration,
    selectedOpacityDuringExploration: round(selectedOpacityEarly, 4),
    selectedOpacityPeakAfterSelection: round(selectedOpacityPeak, 4),
    selectedOpacityAfterRestore: selectedOpacityEnd === null ? null : round(selectedOpacityEnd, 4),
    chosenGhostGapToRealCarM: selectedGap === null ? null : round(selectedGap, 4),
    chosenGhostGapAllowedM: selectedGapAllowed === null ? null : round(selectedGapAllowed, 4),
    lastReintegrationSample: lastReintegrationIdx,
    failures,
  };
}

/**
 * Counts the rejected / uncertain ghosts that were really drawn with their verdict revealed, cross-checked
 * against the trace's own verdicts (never the presentation's claim alone).
 */
export function auditVerdictsShown({ trace, samples = [] } = {}) {
  const cands = candidateMap(trace);
  const shown = { accepted: new Set(), uncertain: new Set(), rejected: new Set(), pruned: new Set() };
  const claimed = { accepted: new Set(), uncertain: new Set(), rejected: new Set(), pruned: new Set() };
  for (const s of samples) {
    const frame = unwrapFrame(s);
    if (!frame || frame.active === false || frame.traceId !== trace?.traceId) continue;
    for (const [id, gs] of Object.entries(s.ghostStates ?? {})) {
      const cand = cands.get(id);
      if (!cand || gs?.drawn !== true || gs.revealed !== true || gs.selected === true) continue;
      if (gs.shownVerdict in claimed) claimed[gs.shownVerdict].add(id);
      const truth = expectedShownVerdict(cand);
      if (truth in shown && gs.shownVerdict === truth && (gs.opacity ?? 0) > 0.02) shown[truth].add(id);
    }
  }
  const counts = Object.fromEntries(Object.entries(shown).map(([k, v]) => [k, v.size]));
  return {
    audit: "verdicts-shown",
    passed: counts.rejected >= 1 && counts.uncertain >= 1,
    rejectedShown: counts.rejected,
    uncertainShown: counts.uncertain,
    acceptedShown: counts.accepted,
    prunedShown: counts.pruned,
    ids: Object.fromEntries(Object.entries(shown).map(([k, v]) => [k, [...v]])),
    claimedByPresentation: Object.fromEntries(Object.entries(claimed).map(([k, v]) => [k, v.size])),
    traceVerdicts: traceVerdictCounts(trace),
  };
}

// ---------------------------------------------------------------------------------------------------
// Execution: the actual controller runs the committed trace's selected program, then replans.
// ---------------------------------------------------------------------------------------------------

/**
 * @param {object} args
 * @param {object} args.trace       the committed trace (the one whose selected program must be executed)
 * @param {object} args.commit      its commit record { traceId, tick, selectedId, strategyId, ... }
 * @param {object[]} args.executions feed().executions (per-tick executed actions)
 * @param {object[]} [args.commits]  all commit records (the next commit ends this program's window)
 */
export function auditExecutionFollowsSelected({ trace, commit, executions = [], commits = [], minExecutions = 3, maxAdeM = 2.0 } = {}) {
  const selected = (trace?.candidates ?? []).find((c) => c.id === trace?.selectedId) ?? null;
  const nextCommit = commits.filter((c) => isNum(c.tick) && isNum(commit?.tick) && c.tick > commit.tick).sort((a, b) => a.tick - b.tick)[0] ?? null;
  const mine = executions.filter((e) => e.traceId === commit?.traceId && e.tick >= (commit?.tick ?? 0) && (!nextCommit || e.tick < nextCommit.tick));
  const withAuthority = mine.filter((e) => (e.authority ?? 0) > 0);
  const strategyMatches = mine.filter((e) => e.strategyId === selected?.strategyId || e.strategyId === commit?.strategyId);
  // Tracking: where the executed car went vs where the selected program predicted it would be.
  const dev = [];
  if (selected?.predictedEgo?.length >= 2 && isNum(trace?.tick)) {
    for (const e of mine) {
      const t = (e.tick - trace.tick) / 60;
      const p = interpolateTrajectory(selected.predictedEgo, t);
      if (p && t >= 0 && t <= selected.predictedEgo[selected.predictedEgo.length - 1].t && isNum(e.x) && isNum(e.z)) dev.push(Math.hypot(e.x - p.x, e.z - p.z));
    }
  }
  const ade = dev.length ? dev.reduce((a, b) => a + b, 0) / dev.length : null;
  const fde = dev.length ? dev[dev.length - 1] : null;
  const failures = [];
  if (!selected) failures.push("the committed trace has no selected candidate");
  if (commit && commit.selectedId !== trace?.selectedId) failures.push("the commit's selectedId differs from the trace's");
  if (mine.length < minExecutions) failures.push(`only ${mine.length} executed action(s) logged for the committed trace`);
  if (mine.length && withAuthority.length !== mine.length) failures.push("executed actions with zero authority");
  if (mine.length && strategyMatches.length / mine.length < 0.8) failures.push("executed strategy differs from the selected program");
  if (ade !== null && ade > maxAdeM) failures.push(`executed path deviates ${round(ade, 3)} m (ADE) from the selected program`);
  return {
    audit: "execution-follows-selected",
    passed: failures.length === 0,
    traceId: commit?.traceId ?? null,
    commitTick: commit?.tick ?? null,
    selectedId: trace?.selectedId ?? null,
    selectedStrategyId: selected?.strategyId ?? null,
    commitStrategyId: commit?.strategyId ?? null,
    windowEndTick: nextCommit?.tick ?? null,
    executionsInWindow: mine.length,
    executionsWithAuthority: withAuthority.length,
    minAuthority: mine.length ? Math.min(...mine.map((e) => e.authority ?? 0)) : null,
    strategyMatchRate: mine.length ? round(strategyMatches.length / mine.length, 4) : null,
    safetyOverrides: mine.filter((e) => e.safetyOverride).length,
    trackingSamples: dev.length,
    adeM: round(ade, 4),
    fdeM: round(fde, 4),
    firstExecutionTick: mine.length ? mine[0].tick : null,
    failures,
  };
}

// ---------------------------------------------------------------------------------------------------
// Fairness (presentation on vs off), compact mode, sensor cleanliness, preservation
// ---------------------------------------------------------------------------------------------------

/**
 * Two same-seed runs recorded with window.sim.parallelFutures.startRecording(): per-tick World hashes must be
 * identical over the common range, and the presentation-on run must really have frozen (otherwise the comparison
 * would be vacuous).
 * @param {{ ticks: {tick:number,hash:string}[], frames?: object[] }} on   presentation "cinematic"
 * @param {{ ticks: {tick:number,hash:string}[], frames?: object[] }} off  presentation "off"
 */
export function auditFairnessHashes({ on, off, minTicks = 300 } = {}) {
  const mapOf = (run) => new Map((run?.ticks ?? []).map((t) => [t.tick, t.hash]));
  const a = mapOf(on);
  const b = mapOf(off);
  const common = [...a.keys()].filter((tick) => b.has(tick)).sort((x, y) => x - y);
  let firstMismatch = null;
  let mismatches = 0;
  for (const tick of common) {
    if (a.get(tick) !== b.get(tick)) {
      mismatches++;
      if (!firstMismatch) firstMismatch = { tick, on: a.get(tick), off: b.get(tick) };
    }
  }
  const contiguous = common.length > 0 && common[common.length - 1] - common[0] + 1 === common.length;
  const frozenFrames = (on?.frames ?? []).filter((f) => f.simScale === 0 && f.active !== false);
  const frozenTicks = uniq(frozenFrames.map((f) => f.tick));
  const offFrozen = (off?.frames ?? []).filter((f) => f.simScale === 0 && f.active !== false).length;
  const failures = [];
  if (common.length < minTicks) failures.push(`only ${common.length} common tick(s) (< ${minTicks})`);
  if (!contiguous) failures.push("the common tick range is not contiguous");
  if (mismatches) failures.push(`${mismatches} per-tick World hash mismatch(es)`);
  if (frozenFrames.length < 10) failures.push("the presentation-on run never froze, so the comparison is vacuous");
  if (offFrozen) failures.push("the presentation-off run froze");
  return {
    audit: "fairness-hashes",
    passed: failures.length === 0,
    identical: common.length >= minTicks && contiguous && mismatches === 0,
    ticksCompared: common.length,
    firstTick: common[0] ?? null,
    lastTick: common[common.length - 1] ?? null,
    mismatches,
    firstMismatch,
    presentationOnFrozenFrames: frozenFrames.length,
    presentationOnFrozenTicks: frozenTicks,
    presentationOffFrozenFrames: offFrozen,
    failures,
  };
}

/** Compact mode visualises without freezing: compact frames exist, none is frozen and the tick advances. */
export function auditCompactMode({ frames = [], minCompactFrames = 5 } = {}) {
  const compact = frames.filter((f) => f && f.phase === "compact" && f.active !== false);
  const frozen = frames.filter((f) => f && f.simScale === 0 && f.active !== false).length;
  let advance = 0;
  for (let i = 1; i < compact.length; i++) if (compact[i].tick > compact[i - 1].tick) advance += compact[i].tick - compact[i - 1].tick;
  const failures = [];
  if (compact.length < minCompactFrames) failures.push(`only ${compact.length} compact frame(s)`);
  if (frozen) failures.push(`${frozen} frozen frame(s) in compact mode`);
  if (compact.length >= 2 && advance < 1) failures.push("the World tick did not advance during compact visualisation");
  if (compact.some((f) => f.simScale <= 0)) failures.push("a compact frame has simScale 0");
  return {
    audit: "compact-mode",
    passed: failures.length === 0,
    compactFrames: compact.length,
    frozenFrames: frozen,
    ticksAdvancedDuringCompact: advance,
    firstCompactTick: compact[0]?.tick ?? null,
    lastCompactTick: compact[compact.length - 1]?.tick ?? null,
    failures,
  };
}

/**
 * Overlay rendering: every recorded frame that presents futures (visibleFutures > 0) drew the overlay in that
 * very frame (recorder field overlayDrawn), and no idle frame (no active presentation) drew it. This ties
 * "ghosts are shown" to the renderer actually drawing the overlay, not just to director state.
 */
export function auditOverlayDrawn({ frames = [], minFrames = 30 } = {}) {
  const shown = frames.filter((f) => f && f.visibleFutures > 0);
  const drawn = shown.filter((f) => f.overlayDrawn === true);
  const idleDrawn = frames.filter((f) => f && f.active === false && f.overlayDrawn === true);
  const failures = [];
  if (shown.length < minFrames) failures.push(`only ${shown.length} frame(s) present futures (need ${minFrames})`);
  if (drawn.length < shown.length) failures.push(`the overlay was not drawn in ${shown.length - drawn.length} of ${shown.length} frame(s) that present futures`);
  if (idleDrawn.length) failures.push(`the overlay was drawn in ${idleDrawn.length} idle frame(s)`);
  return {
    audit: "overlay-drawn",
    passed: failures.length === 0,
    framesWithVisibleFutures: shown.length,
    overlayDrawnAmongThem: drawn.length,
    idleFramesWithOverlayDrawn: idleDrawn.length,
    totalFrames: frames.length,
    failures,
  };
}

/**
 * Sensor-clean: front-camera preview captures of one frozen World tick must be identical (within `epsilonMean`
 * mean abs difference per channel, and with at most `maxSignificantFraction` of channels differing by more than
 * 16/255) although the ghost count (and thus the main canvas) differs; a control pair taken from different
 * World states must differ clearly (so the metric can fail). A few channels may flicker (blinking lights are
 * time-dependent render state); a ghost leaking into the camera would change far more than that.
 * @param {{ comparisons: {a:string,b:string,sameWorldTick:boolean,ghostsA:number,ghostsB:number,
 *   maxAbsDiff:number,meanAbsDiff:number,significantChannels?:number,differingPixels:number,pixels:number}[], mainCanvasDiffers?: boolean }} args
 */
export function auditSensorClean({ comparisons = [], mainCanvasDiffers = null, epsilonMean = 0.05, maxSignificantFraction = 0.002, controlMinMean = 1.0 } = {}) {
  const same = comparisons.filter((c) => c.sameWorldTick);
  const controls = comparisons.filter((c) => !c.sameWorldTick);
  const withGhostDelta = same.filter((c) => c.ghostsA !== c.ghostsB);
  const significantFraction = (c) => (c.pixels > 0 ? (c.significantChannels ?? c.differingPixels ?? 0) / c.pixels : 1);
  const worstMean = same.length ? Math.max(...same.map((c) => c.meanAbsDiff)) : null;
  const worstMax = same.length ? Math.max(...same.map((c) => c.maxAbsDiff)) : null;
  const worstFraction = same.length ? Math.max(...same.map(significantFraction)) : null;
  const controlMean = controls.length ? Math.max(...controls.map((c) => c.meanAbsDiff)) : null;
  const controlFraction = controls.length ? Math.max(...controls.map(significantFraction)) : null;
  const failures = [];
  if (!same.length) failures.push("no same-tick preview comparison");
  if (same.length && !withGhostDelta.length) failures.push("no comparison between a ghost-free and a ghost-filled overlay");
  if (worstMean !== null && worstMean > epsilonMean) failures.push(`preview pixels changed (mean abs diff ${round(worstMean, 4)} > ${epsilonMean})`);
  if (worstFraction !== null && worstFraction > maxSignificantFraction) failures.push(`preview pixels changed (${round(worstFraction * 100, 3)} % of the channels differ by more than 16/255 > ${maxSignificantFraction * 100} %)`);
  if (!controls.length) failures.push("no positive control (preview of a different World state)");
  else if (controlMean < controlMinMean) failures.push(`positive control did not differ (mean abs diff ${round(controlMean, 4)} < ${controlMinMean})`);
  if (mainCanvasDiffers === false) failures.push("the main canvas did not change with the overlay (nothing to compare)");
  return {
    audit: "sensor-clean",
    passed: failures.length === 0,
    visionFrameUnaffected: failures.length === 0,
    sameTickComparisons: same.length,
    comparisonsWithGhostCountDelta: withGhostDelta.length,
    worstMeanAbsDiff: round(worstMean, 5),
    worstMaxAbsDiff: worstMax,
    worstSignificantChannelFraction: round(worstFraction, 6),
    positiveControlMeanAbsDiff: round(controlMean, 5),
    positiveControlSignificantChannelFraction: round(controlFraction, 6),
    mainCanvasDiffers,
    thresholds: { epsilonMean, maxSignificantFraction, significantChannelDelta: 16, controlMinMean },
    failures,
  };
}

const GHOST_ID_LIKE = /ghost|future|hypothe|phantom|candidate|\bpf[-_:]/i;

/**
 * Preservation: the presentation adds/removes no World actor and creates no ghost-like actor.
 * @param {{ label: string, tick?: number, ids: string[] }[]} snapshots actor ids at several moments
 * @param {string[]} [eventActorIds] ids the scenario itself adds at launch (excluded from "ghost-like" checks)
 */
export function auditActorIds({ snapshots = [], reference = null } = {}) {
  const ref = new Set(reference ?? snapshots[0]?.ids ?? []);
  const changes = [];
  const ghostLike = new Set();
  for (const s of snapshots) {
    const ids = new Set(s.ids ?? []);
    const added = [...ids].filter((id) => !ref.has(id));
    const removed = [...ref].filter((id) => !ids.has(id));
    if (added.length || removed.length) changes.push({ label: s.label, tick: s.tick ?? null, added: added.slice(0, 10), removed: removed.slice(0, 10), addedCount: added.length, removedCount: removed.length });
    for (const id of ids) if (GHOST_ID_LIKE.test(String(id))) ghostLike.add(id);
  }
  const failures = [];
  if (snapshots.length < 2) failures.push("need at least two actor snapshots");
  if (changes.length) failures.push("the World's actor set changed during the presentation");
  if (ghostLike.size) failures.push(`ghost-like actor ids: ${[...ghostLike].slice(0, 5).join(",")}`);
  return {
    audit: "actor-ids",
    passed: failures.length === 0,
    snapshots: snapshots.map((s) => ({ label: s.label, tick: s.tick ?? null, count: (s.ids ?? []).length })),
    referenceCount: ref.size,
    changes,
    ghostLikeIds: [...ghostLike],
    failures,
  };
}

/** City population before launching a scenario and after it ended (ambient actors are relocated, never deleted). */
export function auditPopulation({ before, after } = {}) {
  const failures = [];
  const keys = ["vehicles", "pedestrians", "total"];
  const deltas = Object.fromEntries(keys.map((k) => [k, (after?.[k] ?? 0) - (before?.[k] ?? 0)]));
  for (const k of keys) if (deltas[k] !== 0) failures.push(`${k} changed by ${deltas[k]}`);
  const beforeIds = new Set(before?.ids ?? []);
  const missing = [...beforeIds].filter((id) => !new Set(after?.ids ?? []).has(id));
  if (beforeIds.size && missing.length) failures.push(`${missing.length} ambient actor(s) missing afterwards`);
  if (!before || !after) failures.push("population not recorded");
  return {
    audit: "population",
    passed: failures.length === 0,
    before: { vehicles: before?.vehicles ?? null, pedestrians: before?.pedestrians ?? null, total: before?.total ?? null },
    after: { vehicles: after?.vehicles ?? null, pedestrians: after?.pedestrians ?? null, total: after?.total ?? null },
    deltas,
    missingIds: missing.slice(0, 10),
    failures,
  };
}

// ---------------------------------------------------------------------------------------------------
// Fault injectors for negative controls (pure: they return corrupted copies, the input is never mutated)
// ---------------------------------------------------------------------------------------------------

const clone = (v) => JSON.parse(JSON.stringify(v));

/** Scripted ghosts: positions replaced by an unrelated path (a circle around the ego) and/or ids not in the trace. */
export function injectScriptedGhosts(samples, { mode = "positions", offsetM = 1.5 } = {}) {
  const out = clone(samples);
  for (const s of out) {
    const ids = Object.keys(s.ghostWorldPositions ?? {});
    for (const id of ids) {
      const p = s.ghostWorldPositions[id];
      if (mode === "ids") {
        s.ghostWorldPositions[`scripted-${id}`] = p;
        delete s.ghostWorldPositions[id];
        if (s.ghostStates?.[id]) {
          s.ghostStates[`scripted-${id}`] = s.ghostStates[id];
          delete s.ghostStates[id];
        }
      } else {
        const a = (p.t ?? 0) * 1.7;
        p.x += offsetM * Math.cos(a);
        p.z += offsetM * Math.sin(a);
      }
    }
  }
  return out;
}

/** Predetermined winner: the presentation reveals/highlights `winnerId` (default: the first candidate other than the true selection). */
export function injectPredeterminedWinner(frames, trace, { winnerId = null, early = false } = {}) {
  const out = clone(frames);
  const fake = winnerId ?? (trace.candidates.find((c) => c.id !== trace.selectedId && c.status === "evaluated")?.id ?? null);
  for (const entry of out) {
    const frame = unwrapFrame(entry);
    if (!frame || frame.traceId !== trace.traceId) continue;
    if (early && PRE_SELECTION_PHASES.includes(frame.phase)) frame.selectedId = trace.selectedId;
    else if (!early && frame.selectedId !== null && frame.selectedId !== undefined) frame.selectedId = fake;
    if (!early && entry.ghostStates) {
      for (const [id, gs] of Object.entries(entry.ghostStates)) {
        if (id === trace.selectedId) {
          gs.selected = false;
          gs.solidity = 0;
        } else if (id === fake && frame.selectedId === fake) {
          gs.selected = true;
          gs.solidity = 1;
        }
      }
    }
  }
  return out;
}
