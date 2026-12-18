import { PF_MAJOR_REASONS, validatePlanningTrace } from "../reinforcement/parallel-futures-contracts.js";

export const PF_PRESENTATION_PHASES = Object.freeze([
  "idle", "slowing", "freezing", "separation", "emergence", "exploration", "verdicts",
  "selection", "dissolve", "reintegration", "restoring", "compact",
]);

const SCORES = {
  long: [
    ["slowing", .45], ["freezing", .25], ["separation", .70], ["emergence", .88],
    ["exploration", 2.20], ["verdicts", 1.16], ["selection", .90], ["dissolve", .44],
    ["reintegration", .80], ["restoring", .70],
  ],
  short: [
    ["freezing", .18], ["separation", .16], ["emergence", .27], ["exploration", .70],
    ["verdicts", .36], ["selection", .31], ["dissolve", .10], ["reintegration", .23], ["restoring", .30],
  ],
  compact: [["compact", 2.05]],
};
const LEAD_SCALE = .30;
const MAX_LEAD_MS = 2200;
const SKIP_S = .32;
const ECHO_COOLDOWN_MS = 2000;
// After any freeze, time runs freely for at least this long; replans inside the window echo without freezing.
const FREEZE_REST_MS = 3500;
// A decision is only presented while the World still shows its decision moment (a few ticks of slack).
const STALE_EVENT_TICKS = 4;
const PHASE_CUES = {
  slowing: "slow-down", selection: "select", dissolve: "dissolve",
  reintegration: "reintegrate", restoring: "restore", compact: "echo",
};
const clamp = (v, lo = 0, hi = 1) => Math.min(hi, Math.max(lo, v));
const lerp = (a, b, t) => a + (b - a) * t;
const ease = t => { const p = clamp(t); return p * p * (3 - 2 * p); };
const between = (t, a, b) => ease((t - a) / (b - a));
const pulse = p => p > 0 && p < 1 ? Math.sin(Math.PI * p) ** 2 : 0;
const endPoint = c => c.status === "evaluated" ? c.predictedEgo.at(-1) : null;
const capFor = (kind, maxGhosts) => Math.min(
  kind === "long" ? Infinity : 6,
  Number.isFinite(maxGhosts) ? Math.max(1, Math.floor(maxGhosts)) : 12,
);

function isValidTrace(trace) {
  try {
    return validatePlanningTrace(trace).ok;
  } catch {
    // Imported inspector JSON may be malformed even inside fields the validator traverses.
    return false;
  }
}

function relevantCandidates(trace, kind, cap) {
  const evaluated = trace.candidates.filter(c => c.status === "evaluated")
    .sort((a, b) => a.evaluationOrder - b.evaluationOrder);
  const rejected = evaluated.filter(c => c.verdict === "rejected");
  const collisions = rejected.filter(c => c.predictedCollision);
  const uncertain = evaluated.filter(c => c.verdict === "uncertain");
  const accepted = evaluated.filter(c => c.verdict === "accepted");
  const pruned = kind !== "compact" ? trace.candidates.filter(c => c.verdict === "pruned") : [];
  const byId = new Map(evaluated.map(c => [c.id, c]));
  const selected = byId.get(trace.selectedId);
  const picks = new Set([
    selected, collisions[0] ?? rejected[0], uncertain[0], accepted[0], byId.get(selected.parentId),
    pruned[0], ...collisions, ...uncertain, ...evaluated, ...pruned,
  ].filter(Boolean));
  const order = c => c.status === "evaluated"
    ? c.evaluationOrder
    : (byId.get(c.parentId)?.evaluationOrder ?? evaluated.length) + .5;
  return [...picks].slice(0, cap).sort((a, b) => order(a) - order(b));
}

export function buildPresentationTimeline(trace, { kind = "long", maxGhosts } = {}) {
  if (!Object.hasOwn(SCORES, kind) || !isValidTrace(trace)) return null;
  let durationS = 0;
  const phases = SCORES[kind].map(([phase, span]) => {
    const startS = durationS;
    durationS = Math.round((startS + span) * 1000) / 1000;
    return { phase, startS, endS: durationS };
  });
  const at = phase => phases.find(p => p.phase === phase);
  const compact = kind === "compact";
  const emergence = at("emergence") ?? at("compact");
  const verdicts = at("verdicts") ?? at("compact");
  const selectedRevealS = at("selection")?.startS ?? .70;
  const othersFadeS = at("dissolve")?.startS ?? 1.35;
  const horizonS = trace.candidates.reduce((max, c) =>
    c.status === "evaluated" ? Math.max(max, c.evaluation.horizonS) : max, 0);
  const picks = relevantCandidates(trace, kind, capFor(kind, maxGhosts));
  const stagger = (span, index, length) => span * index / Math.max(1, length - 1);
  const candidates = picks.map((c, i) => {
    const emergeAtS = emergence.startS + stagger(compact ? .45 : (emergence.endS - emergence.startS) * .68, i, picks.length);
    const revealAtS = c.id === trace.selectedId ? selectedRevealS
      : verdicts.startS + (compact ? .62 : .035) +
        stagger(compact ? .26 : (verdicts.endS - verdicts.startS) * .62, i, picks.length);
    const isPruned = c.verdict === "pruned";
    const pruneAtS = isPruned ? emergeAtS + (kind === "long" ? .19 : .10) : undefined;
    const showCollision = c.verdict === "rejected" && Boolean(c.predictedCollision);
    const dissolveAtS = isPruned ? pruneAtS : c.id === trace.selectedId ? undefined
      : c.verdict === "rejected" ? revealAtS + (kind === "long" ? .18 : .08)
        : othersFadeS + stagger(compact ? .14 : .075, i, picks.length);
    return {
      id: c.id, emergeAtS, revealAtS: pruneAtS ?? revealAtS,
      ...(dissolveAtS !== undefined ? { dissolveAtS } : {}),
      ...(isPruned ? { pruneAtS } : {}),
      showReactions: !compact && Boolean(c.predictedParticipants?.length) &&
        (c.id === trace.selectedId || c.verdict === "uncertain" || showCollision),
      showCollision,
    };
  });
  return { durationS, phases, candidates, selectedRevealS, horizonS };
}

function freezeAt(t, freezing, separation, restoring) {
  return (.32 * between(t, freezing.startS, freezing.endS) + .68 * between(t, separation.startS, separation.endS)) *
    (1 - between(t, restoring.startS, restoring.endS));
}

function emptyFrame(mode = "cinematic") {
  return {
    active: false, mode, phase: "idle", phaseProgress: 0, cinematicTimeS: 0, traceId: null,
    freezeAmount: 0, egoHighlight: 0, reintegrate: 0, selectedId: null, candidates: [],
  };
}

function sampleFrame(timeline, trace, byId, tS, extras) {
  const mode = extras.mode ?? (timeline.phases[0].phase === "compact" ? "compact" : "cinematic");
  const t = Math.max(0, tS);
  const phase = timeline.phases.find(p => t < p.endS);
  if (!phase) return emptyFrame(mode);
  const at = name => timeline.phases.find(p => p.phase === name);
  const compact = phase.phase === "compact";
  const separation = at("separation");
  const freezing = at("freezing");
  const restoring = at("restoring");
  const integration = at("reintegration");
  const phaseProgress = clamp((t - phase.startS) / (phase.endS - phase.startS));
  const freezeAmount = compact ? 0 : freezeAt(t, freezing, separation, restoring);
  const hero = compact ? 0 : between(t, separation.startS, separation.endS) *
    (1 - between(t, restoring.startS, restoring.endS));
  const reintegrate = compact ? 0 : between(t, integration.startS, integration.endS);
  const egoHighlight = hero * lerp(.68, 1, reintegrate);
  const selectedId = t >= timeline.selectedRevealS ? trace.selectedId : null;
  const exploration = at("exploration");
  const travel = (compact ? between(t, .14, 1.24) : between(t, exploration.startS, exploration.endS)) * timeline.horizonS;
  const long = at("slowing") != null;
  const candidates = timeline.candidates.flatMap(scheduled => {
    const c = byId.get(scheduled.id);
    if (!c) return [];
    const pruned = scheduled.pruneAtS !== undefined;
    const isSelected = c.id === selectedId;
    const revealVerdict = t >= scheduled.revealAtS;
    const emergeS = long ? .28 : .13;
    const emerge = between(t, scheduled.emergeAtS, scheduled.emergeAtS + emergeS);
    const dissolve = scheduled.dissolveAtS === undefined ? 0 : between(
      t, scheduled.dissolveAtS, scheduled.dissolveAtS + (pruned ? .16 : long ? .36 : compact ? .34 : .16),
    );
    const highlight = isSelected
      ? between(t, timeline.selectedRevealS, timeline.selectedRevealS + (long ? .52 : .22))
      : revealVerdict && c.verdict === "uncertain"
        ? .45 + (extras.reducedMotion ? 0 : .14 * Math.sin((t - scheduled.revealAtS) * 13))
        : revealVerdict && c.verdict === "rejected" ? .58 : 0;
    const selectionFade = compact ? 1 - between(t, 1.35, timeline.durationS)
      : 1 - between(reintegrate, .64, 1);
    const flicker = pruned && !extras.reducedMotion ? .6 + .4 * Math.abs(Math.sin(t * 43)) : 1;
    const opacity = emerge * (1 - dissolve) * flicker * (isSelected
      ? lerp(.61, compact ? .82 : 1, highlight) * selectionFade
      : pruned ? .44 : .61);
    const contactT = scheduled.showCollision && Number.isFinite(c.predictedCollision.t)
      ? c.predictedCollision.t : Infinity;
    const travelT = pruned ? 0 : Math.max(0, Math.min(travel, endPoint(c)?.t ?? 0, contactT));
    const visible = opacity > 0;
    return [{
      id: scheduled.id, visible, emerge, travelT, opacity, dissolve, revealVerdict, highlight,
      showReactions: visible && scheduled.showReactions && travelT > 0 && !isSelected,
      showCollision: visible && scheduled.showCollision && revealVerdict,
    }];
  });
  return {
    active: true, mode, phase: phase.phase, phaseProgress, cinematicTimeS: extras.cinematicTimeS ?? t,
    traceId: trace.traceId, freezeAmount, egoHighlight, reintegrate, selectedId, candidates,
  };
}

export function presentationFrameAt(timeline, trace, tS, extras = {}) {
  if (!timeline || !isValidTrace(trace) || !Number.isFinite(tS)) return emptyFrame(extras.mode);
  return sampleFrame(timeline, trace, new Map(trace.candidates.map(c => [c.id, c])), tS, extras);
}

function futureCentroid(timeline, byId) {
  const points = timeline.candidates.map(c => endPoint(byId.get(c.id))).filter(Boolean);
  if (!points.length) return null;
  const center = points.reduce((p, q) => ({ x: p.x + q.x, z: p.z + q.z }), { x: 0, z: 0 });
  center.x /= points.length;
  center.z /= points.length;
  center.spread = Math.max(...points.map(p => Math.hypot(p.x - center.x, p.z - center.z)));
  return center;
}

function projectFocus(pose, ego, aspect) {
  const dx = pose.lookAt.x - pose.position.x, dy = pose.lookAt.y - pose.position.y, dz = pose.lookAt.z - pose.position.z;
  const flat = Math.hypot(dx, dz), length = Math.hypot(flat, dy);
  if (!(flat > 1e-5)) return null;
  const fx = dx / length, fy = dy / length, fz = dz / length;
  const rx = -dz / flat, rz = dx / flat;
  const x = ego.x - pose.position.x, y = ego.y + .95 - pose.position.y, z = ego.z - pose.position.z;
  const depth = x * fx + y * fy + z * fz;
  if (!(depth > .1)) return null;
  const zoom = .5 / (depth * Math.tan(pose.fov * Math.PI / 360));
  return {
    x: clamp(.5 + (x * rx + z * rz) * zoom / aspect),
    y: clamp(.5 + (-x * rz * fy + y * (rz * fx - rx * fz) + z * rx * fy) * zoom),
  };
}

export function createParallelFuturesDirector({
  audio = null, now = () => performance.now(), maxGhosts = 12, reducedMotion,
} = {}) {
  const motionQuery = reducedMotion === undefined ? globalThis.matchMedia?.("(prefers-reduced-motion: reduce)") : null;
  const reducesMotion = () => Boolean(typeof reducedMotion === "function" ? reducedMotion() : reducedMotion ?? motionQuery?.matches);
  const emergencies = new Map();
  const phaseHistory = [];
  let mode = "cinematic", phase = "idle", shot = null, activeEmergencyId = null, simTick = null;
  let lastMs = -Infinity, lastTimeScale = 1, frozenSinceMs = null, focusUv = null, focusAtMs = null;
  let shortCinematics = 0, cinematicDurationS = 0, skipped = false, staleEventsDropped = 0;
  let compactEchoes = 0, lastFreezeEndMs = -Infinity;
  let displayedGhosts = 0, displayCap = 0, exploredFutures = 0, displayCapped = false;

  function setPhase(next, atMs) {
    if (phase === next) return;
    phase = next;
    phaseHistory.push({ phase, atMs, simTick });
    if (phaseHistory.length > 192) phaseHistory.shift();
  }

  function cue(name, params = {}) {
    if (name) audio?.cue?.(name, { kind: shot?.kind ?? "long", ...params });
  }

  function finish(ms, stopSound = false) {
    if (shot) cinematicDurationS = Math.max(0, (ms - shot.startedAt) * .001);
    if (shot && shot.kind !== "compact" && shot.timeline) lastFreezeEndMs = Math.max(lastFreezeEndMs, ms);
    if (stopSound) audio?.stopAll?.();
    shot = null;
    lastTimeScale = 1;
    frozenSinceMs = null;
    focusUv = null;
    focusAtMs = null;
    setPhase("idle", ms);
  }

  function timelineTime(ms) {
    if (shot.restore) return shot.restore.timelineS;
    return shot.timeline ? Math.max(0, (ms - shot.originAt) * .001) : 0;
  }

  function scaleAt(ms) {
    if (!shot) return 1;
    if (shot.mode === "replay") return 0;
    if (shot.kind === "compact") return 1;
    if (shot.restore) return lerp(shot.restore.fromScale, 1, ease((ms - shot.restore.atMs) * .001 / SKIP_S));
    if (!shot.timeline) return lerp(1, LEAD_SCALE, ease((ms - shot.startedAt) / 450));
    const t = timelineTime(ms);
    const { freezing, restoring } = shot.phases;
    if (t < freezing.startS) return lerp(shot.initialScale, LEAD_SCALE, between(t, shot.offsetS, freezing.startS));
    if (t < freezing.endS) {
      return lerp(shot.offsetS < freezing.startS ? LEAD_SCALE : shot.initialScale, 0,
        between(t, freezing.startS, freezing.endS));
    }
    return between(t, restoring.startS, restoring.endS);
  }

  function frameSample(ms) {
    if (!shot) return emptyFrame(mode === "compact" ? "compact" : "cinematic");
    const rs = shot.restore;
    const elapsed = Math.max(0, (ms - shot.startedAt) * .001);
    if (rs) {
      const progress = clamp((ms - rs.atMs) * .001 / SKIP_S), fade = ease(progress);
      return {
        ...rs.frame, active: true, phase: "restoring", phaseProgress: progress, cinematicTimeS: elapsed,
        freezeAmount: rs.frame.freezeAmount * (1 - fade), egoHighlight: rs.frame.egoHighlight * (1 - fade),
        candidates: rs.frame.candidates.map(c => ({
          ...c, opacity: c.opacity * (1 - fade), dissolve: lerp(c.dissolve, 1, fade),
          visible: c.visible && fade < 1, showCollision: false, showReactions: false,
        })),
      };
    }
    if (!shot.timeline) return {
      ...emptyFrame(shot.mode), active: true, phase: "slowing",
      phaseProgress: clamp(elapsed / .45), cinematicTimeS: elapsed,
    };
    return sampleFrame(shot.timeline, shot.trace, shot.byId, timelineTime(ms), {
      mode: shot.mode, cinematicTimeS: elapsed, reducedMotion: reducesMotion(),
    });
  }

  function distortionAt(ms) {
    if (!shot || shot.kind === "compact" || !shot.timeline) return 0;
    if (shot.restore) {
      const p = clamp((ms - shot.restore.atMs) * .001 / SKIP_S);
      return clamp(shot.restore.ripple * (1 - ease(p)) + .32 * pulse(p));
    }
    const t = timelineTime(ms), { freezing, restoring } = shot.phases;
    return .82 * pulse((t - freezing.startS) / (freezing.endS - freezing.startS)) +
      .44 * pulse((t - restoring.startS) / (restoring.endS - restoring.startS));
  }

  function startRestore(ms) {
    if (!shot || shot.restore) return;
    shot.restore = {
      atMs: ms, fromScale: scaleAt(ms), timelineS: timelineTime(ms), frame: frameSample(ms), ripple: distortionAt(ms),
    };
    setPhase("restoring", ms);
    if (shot.kind !== "compact") cue("restore");
  }

  function advance(nowMs) {
    const supplied = Number.isFinite(nowMs) ? nowMs : now();
    const ms = lastMs = Math.max(lastMs, supplied);
    if (!shot) return ms;
    if (!shot.timeline && !shot.restore && ms - shot.startedAt >= MAX_LEAD_MS) {
      startRestore(shot.startedAt + MAX_LEAD_MS);
    }
    if (shot.restore) {
      const endMs = shot.restore.atMs + SKIP_S * 1000;
      if (ms >= endMs) finish(endMs);
    } else if (shot.timeline) {
      const t = timelineTime(ms), { phases, durationS } = shot.timeline;
      const endMs = shot.originAt + durationS * 1000;
      const previousPhase = phase;
      while (shot.nextPhase < phases.length && t >= phases[shot.nextPhase].startS - 1e-9) {
        const p = phases[shot.nextPhase++];
        setPhase(p.phase, Math.max(shot.armedAt, shot.originAt + p.startS * 1000));
      }
      if (ms >= endMs) {
        finish(endMs, previousPhase !== "restoring" && shot.kind !== "compact");
      } else {
        if (phase !== previousPhase) {
          cue(phase === "freezing" ? shot.kind === "short" ? "echo" : "freeze" : PHASE_CUES[phase]);
        }
        while (shot.nextCue < shot.cues.length && shot.cues[shot.nextCue].atS <= t + 1e-9) {
          const hit = shot.cues[shot.nextCue++];
          // A hidden or stalled display must not play an entire missed sound montage at once.
          if (t - hit.atS < .14) cue(hit.name, { order: hit.order });
        }
      }
    }
    lastTimeScale = scaleAt(ms);
    if (lastTimeScale === 0) frozenSinceMs ??= ms;
    else frozenSinceMs = null;
    if (shot) cinematicDurationS = Math.max(0, (ms - shot.startedAt) * .001);
    return ms;
  }

  function begin(trace, ms, kind, presentationMode, emergencyId = null) {
    const timeline = buildPresentationTimeline(trace, { kind, maxGhosts });
    if (!timeline) return false;
    const continuingLead = shot && !shot.timeline && !shot.restore && shot.emergencyId === emergencyId;
    const startedAt = continuingLead ? shot.startedAt : ms;
    const initialScale = continuingLead ? scaleAt(ms) : 1;
    if (shot && !continuingLead) finish(ms, shot.kind !== "compact");
    const leadS = kind === "long" ? Math.min(.12, Math.max(0, .45 - (ms - startedAt) * .001)) : 0;
    const offsetS = kind === "long" ? .45 - leadS : 0;
    const byId = new Map(trace.candidates.map(c => [c.id, c]));
    const phases = Object.fromEntries(timeline.phases.map(p => [p.phase, p]));
    const cues = kind === "compact" ? [] : timeline.candidates.flatMap((c, i) => {
      const candidate = byId.get(c.id);
      const hits = [{ name: "emerge", atS: c.emergeAtS, order: candidate.evaluationOrder ?? i }];
      if (candidate.verdict === "rejected" || candidate.verdict === "uncertain") {
        hits.push({ name: candidate.verdict === "rejected" ? "reject" : "uncertain", atS: c.revealAtS, order: i });
      }
      return hits;
    }).sort((a, b) => a.atS - b.atS);
    shot = {
      kind, mode: presentationMode, emergencyId, trace, timeline, byId, phases, startedAt, initialScale, offsetS,
      armedAt: ms, originAt: ms - offsetS * 1000, nextPhase: offsetS === .45 ? 1 : 0, cues, nextCue: 0,
      centroid: futureCentroid(timeline, byId),
    };
    skipped = false;
    displayCap = capFor(kind, maxGhosts);
    displayedGhosts = timeline.candidates.length;
    exploredFutures = trace.budget.used.futures;
    displayCapped = trace.candidates.filter(c => c.status === "evaluated" || (kind !== "compact" && c.verdict === "pruned")).length > displayedGhosts;
    advance(ms);
    return true;
  }

  function observe(feed, nowMs) {
    if (Number.isInteger(feed?.tick)) simTick = feed.tick;
    const ms = advance(nowMs);
    const id = feed?.active && typeof feed.emergencyId === "string" && feed.emergencyId ? feed.emergencyId : null;
    if (activeEmergencyId !== id) {
      const old = emergencies.get(activeEmergencyId);
      if (old) old.pending = [];
      activeEmergencyId = id;
      if (shot && shot.mode !== "replay") startRestore(ms);
    }
    if (!id) return;
    if (!emergencies.has(id)) emergencies.set(id, {
      seen: new Set(), pending: [], numLong: 0, lastEchoMs: -Infinity, triedLead: false,
    });
    const eventState = emergencies.get(id);
    const isFresh = tick => !Number.isInteger(simTick) || !Number.isInteger(tick) || simTick - tick <= STALE_EVENT_TICKS;
    for (const event of feed.majorEvents ?? []) {
      if (!event || !PF_MAJOR_REASONS.includes(event.reason) ||
        !["long", "short"].includes(event.kind) || event.trace?.traceId !== event.traceId ||
        eventState.seen.has(event.traceId) || !isValidTrace(event.trace)) continue;
      eventState.seen.add(event.traceId);
      if (mode === "off" || shot?.mode === "replay") continue;
      if (!isFresh(event.tick)) {
        staleEventsDropped++;
        continue;
      }
      // The first presented decision of an emergency is the long cinematic; retain it exactly and
      // coalesce later events to the latest echo.
      const first = !eventState.numLong && !eventState.pending.some(p => p.first);
      eventState.pending = [...eventState.pending.filter(p => p.first), { first, trace: event.trace, tick: event.tick }];
    }
    if (mode === "off" || shot?.mode === "replay") return;
    const before = eventState.pending.length;
    eventState.pending = eventState.pending.filter(p => isFresh(p.tick));
    staleEventsDropped += before - eventState.pending.length;
    const pending = eventState.pending[0];
    if (pending && mode === "compact") {
      const newest = eventState.pending.at(-1);
      eventState.pending = [];
      begin(newest.trace, ms, "compact", "compact", id);
    } else if (pending?.first && !eventState.numLong &&
      (!shot || (!shot.timeline && !shot.restore) || shot.emergencyId !== id)) {
      eventState.pending.shift();
      if (begin(pending.trace, ms, "long", "cinematic", id)) eventState.numLong++;
    } else if (pending && (!shot || shot.kind === "compact") && ms - eventState.lastEchoMs >= ECHO_COOLDOWN_MS &&
      ms - lastFreezeEndMs >= FREEZE_REST_MS) {
      eventState.pending.shift();
      if (begin(pending.trace, ms, "short", "cinematic", id)) {
        eventState.lastEchoMs = ms;
        shortCinematics++;
      }
    } else if (pending && !pending.first && (!shot || shot.kind === "compact")) {
      // Inside the rest window a replan is still shown truthfully, but time keeps running.
      const newest = eventState.pending.at(-1);
      eventState.pending = [];
      if (begin(newest.trace, ms, "compact", "compact", id)) compactEchoes++;
    } else if (mode === "cinematic" && !shot && !eventState.seen.size && feed.developing && !eventState.triedLead) {
      eventState.triedLead = true;
      shot = { kind: "long", mode: "cinematic", emergencyId: id, startedAt: ms };
      setPhase("slowing", ms);
      skipped = false;
      cinematicDurationS = displayedGhosts = exploredFutures = displayCap = 0;
      displayCapped = false;
      cue("slow-down");
    } else if (!feed.developing && !eventState.seen.size) {
      eventState.triedLead = false;
      if (shot && !shot.timeline) startRestore(ms);
    }
  }

  return {
    setMode(next) {
      if (!["cinematic", "compact", "off"].includes(next) || mode === next) return mode;
      mode = next;
      for (const state of emergencies.values()) state.pending = [];
      if (shot) finish(lastMs, true);
      else if (mode === "off") audio?.stopAll?.();
      return mode;
    },
    get mode() { return mode; },
    observe,
    timeScale(nowMs) { advance(nowMs); return lastTimeScale; },
    isFrozen() { return lastTimeScale === 0; },
    isActive() { return shot !== null; },
    phase() { return phase; },
    frame(nowMs) { return frameSample(advance(nowMs)); },
    cameraPose(nowMs, egoPose, chasePose) {
      const ms = advance(nowMs);
      focusUv = null;
      focusAtMs = ms;
      if (!shot?.phases?.separation || !Number.isFinite(egoPose?.x) || !Number.isFinite(egoPose?.z)) return null;
      const y = Number.isFinite(egoPose.y) ? egoPose.y : 0;
      const ego = { x: egoPose.x, y, z: egoPose.z };
      const aspect = chasePose?.aspect > 0 ? chasePose.aspect : 16 / 9;
      const t = timelineTime(ms);
      const { separation, exploration, selection, restoring } = shot.phases;
      const release = (1 - between(t, restoring.startS, restoring.endS)) *
        (shot.restore ? 1 - ease((ms - shot.restore.atMs) * .001 / SKIP_S) : 1);
      const blend = between(t, separation.startS, separation.endS) * release;
      if (blend <= 0 || reducesMotion()) {
        if (chasePose?.position && chasePose.lookAt && chasePose.fov > 0) focusUv = projectFocus(chasePose, ego, aspect);
        return null;
      }
      const sweep = between(t, separation.startS, selection.startS);
      const dolly = between(t, selection.startS, selection.endS);
      const heading = Number.isFinite(egoPose.heading) ? egoPose.heading : shot.trace.initialState.ego.heading;
      const azimuth = heading + Math.PI + lerp(.08, .68, sweep);
      const radius = lerp(11.25, 9.40, dolly);
      const cx = (shot.centroid?.x ?? egoPose.x) - egoPose.x;
      const cz = (shot.centroid?.z ?? egoPose.z) - egoPose.z;
      const aim = lerp(.51, .16, dolly) * between(t, separation.startS, exploration.endS) *
        Math.min(1, 17 / Math.max(1, Math.hypot(cx, cz)));
      const position = {
        x: egoPose.x + Math.sin(azimuth) * radius, y: y + lerp(5.8, 5.0, dolly),
        z: egoPose.z + Math.cos(azimuth) * radius,
      };
      const lookAt = { x: egoPose.x + cx * aim, y: y + 1.05, z: egoPose.z + cz * aim };
      const spread = clamp((shot.centroid?.spread ?? 0) / 18);
      const fov = lerp(59 + 5 * spread, 51, dolly);
      const mixPoint = (from, to) => from ? {
        x: lerp(from.x, to.x, blend), y: lerp(from.y, to.y, blend), z: lerp(from.z, to.z, blend),
      } : to;
      const pose = {
        position: mixPoint(chasePose?.position, position), lookAt: mixPoint(chasePose?.lookAt, lookAt),
        fov: Number.isFinite(chasePose?.fov) ? lerp(chasePose.fov, fov, blend) : fov, blend,
      };
      pose.position.y = Math.max(y + 1.25, pose.position.y);
      focusUv = projectFocus(pose, ego, aspect);
      return pose;
    },
    postState(nowMs) {
      const ms = advance(nowMs), reduced = reducesMotion();
      const { freezing, separation, restoring } = shot?.phases ?? {};
      const fade = shot?.restore ? 1 - ease((ms - shot.restore.atMs) * .001 / SKIP_S) : 1;
      const timeFreeze = freezing
        ? freezeAt(timelineTime(ms), freezing, separation, restoring) * fade * (reduced ? .56 : 1) : 0;
      return { timeFreeze, temporalDistortion: reduced ? 0 : distortionAt(ms), focusUv: focusAtMs === ms ? focusUv : null };
    },
    replay(trace, nowMs, { kind = "long" } = {}) {
      const ms = advance(nowMs);
      return begin(trace, ms, kind, "replay");
    },
    /** The recorded planning trace currently being presented (null when idle). */
    currentTrace() {
      return shot?.trace ?? null;
    },
    skip(nowMs) {
      const ms = advance(nowMs);
      if (!shot || shot.restore) return false;
      skipped = true;
      const remainingS = shot.timeline ? shot.timeline.durationS - timelineTime(ms) : Infinity;
      if (phase !== "restoring" || remainingS > SKIP_S) startRestore(ms);
      return true;
    },
    diagnostics() {
      return {
        mode, phase, phaseHistory: phaseHistory.map(p => ({ ...p })),
        longCinematicsByEmergency: Object.fromEntries([...emergencies].map(([id, s]) => [id, s.numLong])),
        shortCinematics, currentTraceId: shot?.trace?.traceId ?? null, cinematicDurationS, lastTimeScale, frozenSinceMs, skipped,
        staleEventsDropped, compactEchoes, lastFreezeEndMs: Number.isFinite(lastFreezeEndMs) ? lastFreezeEndMs : null,
        simTick, currentTraceTick: shot?.trace?.tick ?? null,
        maxGhosts: capFor("long", maxGhosts), displayCap, displayedGhosts, exploredFutures, displayCapped,
      };
    },
  };
}
