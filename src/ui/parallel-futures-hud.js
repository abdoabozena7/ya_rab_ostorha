/**
 * Parallel Futures caption and controls. Everything shown here is read from the recorded planning trace
 * and the director's presentation frame; the HUD never invents futures, counts or timings.
 *
 * Three time domains are labelled separately: the simulation clock held at the decision tick, the
 * planning time the search actually spent (modelled against its real-time deadline), and the cinematic
 * time used to replay that search for a human viewer.
 */

export const PF_PRESENTATION_MODES = Object.freeze(["cinematic", "compact", "off"]);

const PHASE_LABELS = Object.freeze({
  idle: "",
  slowing: "Hazard developing · slowing time",
  freezing: "Time frozen at the decision moment",
  separation: "Possible futures separating",
  emergence: "Futures emerging from one shared moment",
  exploration: "Exploring futures",
  verdicts: "Judging each future",
  selection: "Future selected",
  dissolve: "Rejected futures dissolve",
  reintegration: "Chosen future rejoins reality",
  restoring: "Time resumes",
  compact: "Futures explored (compact)",
});

const VERDICT_ORDER = Object.freeze(["accepted", "uncertain", "rejected", "pruned"]);
const VERDICT_LABELS = Object.freeze({ accepted: "safe", uncertain: "uncertain", rejected: "rejected", pruned: "pruned" });

const fmtMs = (v) => (Number.isFinite(v) ? (v >= 10 ? v.toFixed(1) : v.toFixed(2)) : "–");

/** Distinct consecutive maneuvers of a recorded action sequence (each maneuver spans several phases). */
export function maneuverNames(candidate) {
  const names = [];
  for (const seg of candidate?.segments ?? []) {
    const name = String(seg.label ?? "").split(" · ")[0] || seg.strategyId;
    if (names[names.length - 1] !== name) names.push(name);
  }
  return names;
}

export function phaseLabel(phase) {
  return PHASE_LABELS[phase] ?? "";
}

/** Pure caption model (tested without a DOM). */
export function describeParallelFuturesFrame(frame, trace, { replay = false } = {}) {
  if (!frame?.active) return null;
  const phase = frame.phase ?? "idle";
  const out = {
    phase,
    phaseText: replay ? `Recorded decision replay · ${phaseLabel(phase) || "planning trace"}` : phaseLabel(phase),
    stats: "",
    timing: "",
    tally: "",
    complexity: "",
    selected: "",
    // Structured values for the compact cinematic indicator; null until the recorded trace provides them.
    explored: null,
    latencyMs: null,
    deadlineMs: null,
    counts: { accepted: 0, uncertain: 0, rejected: 0, pruned: 0 },
    choice: "",
  };
  if (!trace) return out;
  const evaluated = trace.candidates.filter((c) => c.status === "evaluated");
  const maxDepth = evaluated.reduce((m, c) => Math.max(m, c.depth ?? 0), 0);
  const maxManeuvers = evaluated.reduce((m, c) => Math.max(m, maneuverNames(c).length), 0);
  const maxPhases = evaluated.reduce((m, c) => Math.max(m, c.segments?.length ?? 0), 0);
  const shown = (frame.candidates ?? []).filter((c) => c.visible).length;
  const explored = trace.budget?.used?.futures ?? evaluated.length;
  const pruned = trace.candidates.filter((c) => c.verdict === "pruned").length;
  out.explored = explored;
  out.stats = `${explored} future${explored === 1 ? "" : "s"} explored` +
    (pruned ? ` · ${pruned} pruned early` : "") +
    ` · sequences up to ${maxManeuvers} maneuver${maxManeuvers === 1 ? "" : "s"} (${maxPhases} phases)` +
    (maxDepth > 0 ? ` · branched ${maxDepth} level${maxDepth === 1 ? "" : "s"}` : "") +
    (shown ? ` · ${shown} on screen` : "");
  const timing = trace.timing ?? {};
  out.latencyMs = Number.isFinite(timing.modeledLatencyMs) ? timing.modeledLatencyMs : null;
  out.deadlineMs = Number.isFinite(timing.deadlineMs) ? timing.deadlineMs : null;
  const simText = Number.isFinite(trace.tS) ? trace.tS.toFixed(2) : "–";
  out.timing = `${phase === "compact" ? `Decided at sim ${simText} s` : `Sim clock held at ${simText} s`} · ` +
    `modelled planning ${fmtMs(timing.modeledLatencyMs)} ms of a ${fmtMs(timing.deadlineMs)} ms deadline` +
    (Number.isFinite(timing.planningWallMs) ? ` (measured ${fmtMs(timing.planningWallMs)} ms)` : "") + " · " +
    `replayed over ${(frame.cinematicTimeS ?? 0).toFixed(1)} s`;
  const counts = out.counts;
  const byId = new Map(trace.candidates.map((c) => [c.id, c]));
  for (const fc of frame.candidates ?? []) {
    if (!fc.revealVerdict) continue;
    const verdict = byId.get(fc.id)?.verdict;
    if (verdict in counts) counts[verdict]++;
  }
  out.tally = VERDICT_ORDER.filter((v) => counts[v] > 0).map((v) => `${counts[v]} ${VERDICT_LABELS[v]}`).join(" · ");
  if (trace.complexity) out.complexity = `${trace.complexity.level} scene · ${trace.complexity.score.toFixed(2)}`;
  if (frame.selectedId) {
    const sel = byId.get(frame.selectedId);
    const names = maneuverNames(sel);
    out.choice = names.length ? names.join(" → ") : frame.selectedId;
    out.selected = `Chosen: ${out.choice}`;
  }
  return out;
}

/** Number shown in the compact indicator; an en dash when the trace does not report the value. */
export function formatHudNumber(value, digits = 0) {
  return Number.isFinite(value) ? value.toFixed(digits) : "–";
}

function setText(el, text) {
  if (el && el.textContent !== text) el.textContent = text;
}

/**
 * Mounts the HUD on existing markup:
 *   root (#pfHud) containing [data-pf=phase|stats|timing|tally|complexity|selected], a skip button and
 *   a presentation-mode <select> (cinematic / compact / off).
 */
export function mountParallelFuturesHud({ root, modeSelect = null, skipButton = null, onMode, onSkip } = {}) {
  const part = (name) => root?.querySelector?.(`[data-pf="${name}"]`) ?? null;
  const els = {
    phase: part("phase"),
    stats: part("stats"),
    timing: part("timing"),
    tally: part("tally"),
    complexity: part("complexity"),
    selected: part("selected"),
    count: part("count"),
    latency: part("latency"),
  };
  const verdictCounts = Object.fromEntries(VERDICT_ORDER.map((v) => [v, root?.querySelector?.(`[data-pf-count="${v}"]`) ?? null]));
  let shownSignature = "";
  let visible = false;
  let mode = "cinematic";

  if (modeSelect) {
    modeSelect.addEventListener("change", () => {
      const next = modeSelect.value;
      if (PF_PRESENTATION_MODES.includes(next)) onMode?.(next);
    });
  }
  if (skipButton) {
    skipButton.addEventListener("click", (event) => {
      event.preventDefault();
      onSkip?.();
      skipButton.blur?.();
    });
  }

  function setVisible(next) {
    if (!root || visible === next) return;
    visible = next;
    root.hidden = !next;
  }

  return {
    setMode(next) {
      if (!PF_PRESENTATION_MODES.includes(next)) return mode;
      mode = next;
      if (modeSelect && modeSelect.value !== next) modeSelect.value = next;
      if (next === "off") setVisible(false);
      return mode;
    },
    update({ frame = null, trace = null, replay = false } = {}) {
      const model = mode === "off" && !replay ? null : describeParallelFuturesFrame(frame, trace, { replay });
      if (!model) {
        setVisible(false);
        shownSignature = "";
        return null;
      }
      const sig = `${model.phaseText}|${model.stats}|${model.timing}|${model.tally}|${model.complexity}|${model.selected}`;
      if (sig !== shownSignature) {
        shownSignature = sig;
        setText(els.phase, model.phaseText);
        setText(els.stats, model.stats);
        setText(els.timing, model.timing);
        setText(els.tally, model.tally);
        setText(els.complexity, model.complexity);
        // The compact indicator shows the chosen maneuver sequence; the "Prediction" tag sits beside it.
        setText(els.selected, els.count ? model.choice : model.selected);
        setText(els.count, formatHudNumber(model.explored));
        setText(els.latency, formatHudNumber(model.latencyMs, model.latencyMs >= 10 ? 0 : 1));
        for (const v of VERDICT_ORDER) setText(verdictCounts[v], String(model.counts[v]));
        if (root) {
          root.dataset.phase = model.phase;
          root.dataset.mode = model.phase === "compact" ? "compact" : "cinematic";
          root.dataset.chosen = String(Boolean(model.choice));
        }
      }
      if (skipButton) {
        const canSkip = model.phase !== "compact" && model.phase !== "restoring";
        if (skipButton.hidden === canSkip) skipButton.hidden = !canSkip;
      }
      setVisible(true);
      return model;
    },
    get visible() { return visible; },
    get mode() { return mode; },
  };
}
