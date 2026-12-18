/**
 * Page-side helpers for tools/verify-parallel-futures-live-browser.mjs.
 *
 * Every `page*` function below is serialised by Playwright and evaluated inside the game page, so each one must
 * be fully self-contained (no references to module scope). They only READ the game through its public
 * `window.sim` diagnostics hooks (plus read-only DOM/WebGL reads); they never move the car or any actor, never
 * change the World and never write to the presentation layer. The only state they add is an observer buffer
 * (`window.__pfv`) filled from requestAnimationFrame callbacks and key listeners.
 */

/** Installs the observer buffers and the trusted-key logger (idempotent). */
export function pageInstall(config = {}) {
  if (window.__pfv) return { installed: false };
  const sim = window.sim;
  const pfv = {
    config,
    keyLog: [],
    samples: [],
    frameLog: [],
    snapshots: [],
    execLog: [],
    commitLog: [],
    seenCommits: {},
    traces: {},
    newTraces: [],
    captures: {},
    captureMetas: [],
    capDone: {},
    canvasShots: [],
    canvasDone: {},
    sampler: { running: false, seq: 0, frame: 0, lastActorSnapWall: -1e9, lastExecTick: -1, droppedSamples: 0, lastFeedFrame: -1e9, sawFreeze: false, restoredTick: null },
  };
  window.__pfv = pfv;
  const logKey = (type) => (event) => {
    let feed = null;
    try {
      feed = sim.parallelFutures.feed();
    } catch {
      feed = null;
    }
    pfv.keyLog.push({
      type,
      code: event.code,
      trusted: event.isTrusted,
      repeat: event.repeat,
      wallMs: performance.now(),
      tick: sim.world.tick,
      fsm: feed?.fsmState ?? null,
      authority: feed?.authority ?? 0,
      speed: sim.world.player.speed,
      activeElement: document.activeElement?.tagName ?? null,
    });
  };
  addEventListener("keydown", logKey("down"), true);
  addEventListener("keyup", logKey("up"), true);
  return { installed: true };
}

/**
 * Starts the per-frame observer: a light frame log for every rendered frame (tick, presentation timing, FSM state,
 * authority, hazard flags, speed), full ghost/frame diagnostics while the presentation is active, frozen-actor
 * snapshots, the engine's execution/commit/trace records and the scheduled same-frame sensor-preview captures.
 */
export function pageSamplerStart(options = {}) {
  const pfv = window.__pfv;
  const sim = window.sim;
  const pf = sim.parallelFutures;
  const s = pfv.sampler;
  if (s.running) return false;
  s.running = true;
  s.lastExecTick = -1;
  s.lastFeedFrame = -1e9;
  s.lastActorSnapWall = -1e9;
  s.droppedSamples = 0;
  s.sawFreeze = false;
  s.restoredTick = null;
  pfv.samples.length = 0;
  pfv.frameLog.length = 0;
  pfv.keyLog.length = 0;
  pfv.snapshots.length = 0;
  pfv.execLog.length = 0;
  pfv.commitLog.length = 0;
  pfv.seenCommits = {};
  pfv.newTraces.length = 0;
  pfv.traces = {};
  pfv.captures = {};
  pfv.captureMetas.length = 0;
  pfv.capDone = {};
  pfv.canvasShots = [];
  pfv.canvasDone = {};
  const schedule = options.captures ?? [];
  const canvasSchedule = options.canvasShots ?? [];
  const actorEveryMs = options.actorSnapshotEveryMs ?? 1100;
  const maxSamples = options.maxSamples ?? 9000;
  const snapshotActors = (label, wallMs, tick, clockMs) => {
    const actors = {};
    for (const a of sim.world.actors) actors[String(a.id)] = [a.x, a.z, a.heading ?? 0, a.speed ?? 0];
    pfv.snapshots.push({ label, wallMs, tick, clockMs, actors });
  };
  const mergeFeed = (feed) => {
    for (const e of feed.executions) {
      if (e.tick > s.lastExecTick) {
        pfv.execLog.push(e);
        s.lastExecTick = e.tick;
      }
    }
    for (const c of feed.commits) {
      const key = `${c.traceId}@${c.tick}`;
      if (pfv.seenCommits[key]) continue;
      pfv.seenCommits[key] = true;
      pfv.commitLog.push({ ...c });
    }
    for (const m of feed.majorEvents) {
      if (pfv.traces[m.traceId]) continue;
      const record = { traceId: m.traceId, tick: m.tick, reason: m.reason, kind: m.kind, emergencyId: m.emergencyId ?? feed.emergencyId, trace: m.trace };
      pfv.traces[m.traceId] = true;
      pfv.newTraces.push(record);
    }
  };
  // Same-frame capture of the front sensor preview render target and a down-sampled copy of the main canvas.
  const capture = (label, wallMs, frame, pres) => {
    const canvas = document.querySelector("canvas.scene");
    const w = 320;
    const h = 180;
    const scratch = (pfv.scratch ??= document.createElement("canvas"));
    scratch.width = w;
    scratch.height = h;
    const ctx = scratch.getContext("2d", { willReadFrequently: true });
    ctx.drawImage(canvas, 0, 0, w, h);
    const main = Uint8ClampedArray.from(ctx.getImageData(0, 0, w, h).data);
    const preview = sim.readCameraPreviewPixels();
    const rd = sim.renderDiagnostics();
    let nonBlack = 0;
    for (let i = 0; i < preview.pixels.length; i++) if ((i & 3) !== 3 && preview.pixels[i] > 8) nonBlack++;
    const meta = {
      label,
      tick: sim.world.tick,
      wallMs,
      phase: frame?.active ? frame.phase : "idle",
      simScale: pres.simScale,
      visibleGhosts: frame?.active ? frame.candidates.filter((c) => c.visible).length : 0,
      frontPreviewRenders: rd.frontPreviewRenders,
      renderedFrames: rd.renderedFrames,
      previewWidth: preview.width,
      previewHeight: preview.height,
      previewNonBlack: nonBlack,
    };
    pfv.captures[label] = { meta, main, preview: Uint8Array.from(preview.pixels) };
    pfv.captureMetas.push(meta);
  };
  const loop = () => {
    if (!s.running) return;
    requestAnimationFrame(loop);
    s.frame++;
    const wallMs = performance.now();
    const world = sim.world;
    const pres = pf.presentation();
    const frame = pf.frame();
    const feed = pf.feed();
    const active = Boolean(frame?.active);
    pfv.frameLog.push([
      wallMs, world.tick, pres.clockMs, pres.simScale, pres.visualScale, active ? frame.phase : "idle", active ? 1 : 0,
      feed?.fsmState ?? null, feed?.authority ?? 0, feed?.developing ? 1 : 0, feed?.hazardLevel ?? 0, world.player.speed,
    ]);
    if (feed && s.frame - s.lastFeedFrame >= (options.feedEveryFrames ?? 8)) {
      s.lastFeedFrame = s.frame;
      mergeFeed(feed);
    }
    if (pres.simScale === 0 && active) s.sawFreeze = true;
    else if (s.sawFreeze && !active && s.restoredTick === null) s.restoredTick = world.tick;
    if (pres.simScale === 0 && active && wallMs - s.lastActorSnapWall >= actorEveryMs) {
      s.lastActorSnapWall = wallMs;
      snapshotActors("frozen", wallMs, world.tick, pres.clockMs);
    }
    for (const c of schedule) {
      if (pfv.capDone[c.label]) continue;
      const due = c.afterRestoreTicks !== undefined
        ? s.restoredTick !== null && world.tick >= s.restoredTick + c.afterRestoreTicks
        : active && frame.phase === c.phase && frame.phaseProgress >= c.minProgress && pres.simScale === 0;
      if (due) {
        pfv.capDone[c.label] = true;
        capture(c.label, wallMs, frame, pres);
      }
    }
    // Same-frame PNG of the WebGL canvas for each presented phase (exactly in that phase, whatever the poll latency).
    // toBlob snapshots the drawing buffer synchronously and encodes off the main thread.
    for (const c of canvasSchedule) {
      if (pfv.canvasDone[c.label]) continue;
      if (active && frame.traceId && frame.phase === c.phase && frame.phaseProgress >= c.minProgress) {
        pfv.canvasDone[c.label] = true;
        const canvas = document.querySelector("canvas.scene");
        const entry = {
          label: c.label,
          phase: frame.phase,
          phaseProgress: frame.phaseProgress,
          traceId: frame.traceId,
          tick: world.tick,
          simScale: pres.simScale,
          visibleGhosts: frame.candidates.filter((x) => x.visible).length,
          width: canvas.width,
          height: canvas.height,
          dataUrl: null,
        };
        pfv.canvasShots.push(entry);
        canvas.toBlob((blob) => {
          const reader = new FileReader();
          reader.onload = () => {
            entry.dataUrl = String(reader.result);
          };
          reader.readAsDataURL(blob);
        }, "image/png");
      }
    }
    if (!active) return;
    if (pfv.samples.length >= maxSamples) {
      s.droppedSamples++;
      return;
    }
    const view = pf.view();
    const ghostStates = {};
    for (const [id, st] of Object.entries(view.ghostStates ?? {})) {
      ghostStates[id] = {
        drawn: st.drawn, verdict: st.verdict, shownVerdict: st.shownVerdict, revealed: st.revealed, selected: st.selected,
        opacity: st.opacity, effectiveOpacity: st.effectiveOpacity, dissolve: st.dissolve, highlight: st.highlight,
        solidity: st.solidity, travelT: st.travelT, trajectory: st.trajectory, colorHex: st.colorHex,
      };
    }
    pfv.samples.push({
      seq: s.seq++,
      wallMs,
      tick: world.tick,
      clockMs: pres.clockMs,
      simScale: pres.simScale,
      visualScale: pres.visualScale,
      cameraOverride: pres.cameraOverride,
      camera: [pres.camera.x, pres.camera.y, pres.camera.z, pres.camera.fov],
      ego: { x: world.player.x, z: world.player.z, heading: world.player.heading, speed: world.player.speed },
      frame: {
        active: frame.active, mode: frame.mode, phase: frame.phase, phaseProgress: frame.phaseProgress,
        cinematicTimeS: frame.cinematicTimeS, traceId: frame.traceId, freezeAmount: frame.freezeAmount,
        egoHighlight: frame.egoHighlight, reintegrate: frame.reintegrate, selectedId: frame.selectedId,
        candidates: frame.candidates.map((c) => ({
          id: c.id, visible: c.visible, travelT: c.travelT, opacity: c.opacity, dissolve: c.dissolve,
          revealVerdict: c.revealVerdict, highlight: c.highlight,
        })),
      },
      ghostWorldPositions: view.ghostWorldPositions,
      ghostRenderedPositions: view.ghostRenderedPositions,
      ghostStates,
      visibleGhosts: view.visibleGhosts,
      silhouetteSource: view.silhouetteSource,
      silhouetteKind: view.silhouetteKind,
    });
  };
  requestAnimationFrame(loop);
  return true;
}

export function pageSamplerStop() {
  const pfv = window.__pfv;
  if (pfv) pfv.sampler.running = false;
  return true;
}

/** Hands over (and clears) the same-frame canvas PNGs captured by the observer (waits for pending encodes). */
export async function pageTakeCanvasShots() {
  const pfv = window.__pfv;
  const deadline = performance.now() + 8000;
  while (pfv.canvasShots.some((c) => c.dataUrl === null) && performance.now() < deadline) {
    await new Promise((r) => setTimeout(r, 50));
  }
  return pfv.canvasShots.splice(0).filter((c) => c.dataUrl !== null);
}

/** Hands over (and clears) everything the observer buffered since the last drain. */
export function pageDrain() {
  const pfv = window.__pfv;
  return {
    samples: pfv.samples.splice(0),
    frameLog: pfv.frameLog.splice(0),
    snapshots: pfv.snapshots.splice(0),
    keyLog: pfv.keyLog.splice(0),
    execLog: pfv.execLog.splice(0),
    commitLog: pfv.commitLog.splice(0),
    traces: pfv.newTraces.splice(0),
    captureMetas: pfv.captureMetas.splice(0),
    droppedSamples: pfv.sampler.droppedSamples,
  };
}

/** Light status for the Node-side monitor loop (no heavy diagnostics unless asked for). */
export function pageStatus(args) {
  const withOutcome = Boolean(args?.withOutcome);
  const sim = window.sim;
  const pf = sim.parallelFutures;
  const pres = pf.presentation();
  const frame = pf.frame();
  const feed = pf.feed();
  const dir = pf.director();
  const longs = Object.values(dir.longCinematicsByEmergency).reduce((a, b) => a + b, 0);
  const diag = withOutcome ? sim.emergencyIntelligence.diagnostics() : null;
  return {
    wallMs: performance.now(),
    tick: sim.world.tick,
    speed: sim.world.player.speed,
    phase: frame?.active ? frame.phase : "idle",
    phaseProgress: frame?.active ? frame.phaseProgress : 0,
    mode: frame?.active ? frame.mode : null,
    traceId: frame?.active ? frame.traceId : null,
    selectedId: frame?.active ? frame.selectedId : null,
    presentedVerdicts: (() => {
      const trace = frame?.active && frame.traceId ? pf.currentTrace() : null;
      if (!trace?.candidates) return null;
      const counts = { accepted: 0, uncertain: 0, rejected: 0, pruned: 0, unexplored: 0, selected: 0 };
      for (const c of trace.candidates) counts[c.verdict in counts ? c.verdict : "unexplored"]++;
      return counts;
    })(),
    visibleFutures: frame?.active ? frame.candidates.filter((c) => c.visible).length : 0,
    simScale: pres.simScale,
    cameraOverride: pres.cameraOverride,
    fsm: feed?.fsmState ?? null,
    authority: feed?.authority ?? 0,
    developing: Boolean(feed?.developing),
    active: Boolean(feed?.active),
    outcomeDone: withOutcome ? Boolean(diag?.outcome?.done) : null,
    longCinematics: longs,
    shortCinematics: dir.shortCinematics,
    compactEchoes: dir.compactEchoes,
    paused: sim.paused,
    renderedFrames: sim.fastFrameMetrics().renderedFrames,
  };
}

/** Resolves once the World tick reaches `target` (checked every animation frame) or after `timeoutMs`. */
export function pageWaitForTick(args) {
  const { target, timeoutMs = 30000 } = args;
  return new Promise((resolve) => {
    const t0 = performance.now();
    const check = () => {
      const tick = window.sim.world.tick;
      if (tick >= target) resolve({ tick, timedOut: false });
      else if (performance.now() - t0 > timeoutMs) resolve({ tick, timedOut: true });
      else requestAnimationFrame(check);
    };
    check();
  });
}

/**
 * Pauses the game (the Pause button's own call) and, while the World is still before `target`, single-steps it
 * with the game's step control to exactly that tick. A key pressed while the game is paused here reaches the
 * World at exactly this tick, whatever the wall-clock timing of the browser round trip.
 */
export function pagePauseAndStepTo(args) {
  const sim = window.sim;
  const before = sim.world.tick;
  sim.pause(true);
  const missing = args.target - sim.world.tick;
  if (missing > 0) sim.step(missing);
  return { before, tick: sim.world.tick, steppedTicks: Math.max(0, missing), overshoot: Math.max(0, sim.world.tick - args.target) };
}

/** Actor id/count snapshot of the live World (read-only). */
export function pageActorCensus(label = "") {
  const world = window.sim.world;
  const ids = [];
  let vehicles = 0;
  let pedestrians = 0;
  for (const a of world.actors) {
    ids.push(String(a.id));
    if (a === world.player) continue;
    if (a.type === "vehicle") vehicles++;
    else if (a.type === "pedestrian") pedestrians++;
  }
  return { label, tick: world.tick, ids, vehicles, pedestrians, total: world.actors.length };
}

/** The presentation overlay must not live inside the scene the sensor cameras render. */
export function pageSceneAudit() {
  const scene = window.sim.view.scene;
  const names = [];
  let nodes = 0;
  scene.traverse((o) => {
    nodes++;
    if (/parallel-futures|ghost|hypothetical/i.test(o.name ?? "")) names.push(o.name);
  });
  const pf = window.sim.parallelFutures.view();
  return { sceneName: scene.name, sceneNodes: nodes, overlayNamedNodesInViewScene: names, overlaySceneVisible: pf.sceneVisible, silhouetteSource: pf.silhouetteSource };
}

/** Pixel statistics between two captures (0..255 per channel; alpha excluded). */
export function pageCompare(args) {
  const { a, b } = args;
  const pfv = window.__pfv;
  const A = pfv.captures[a];
  const B = pfv.captures[b];
  if (!A || !B) return null;
  const diff = (x, y) => {
    const n = Math.min(x.length, y.length);
    let sum = 0;
    let max = 0;
    let differing = 0;
    let significant = 0;
    let count = 0;
    for (let i = 0; i < n; i++) {
      if ((i & 3) === 3) continue;
      const d = Math.abs(x[i] - y[i]);
      sum += d;
      count++;
      if (d > max) max = d;
      if (d > 0) differing++;
      if (d > 16) significant++;
    }
    return { maxAbsDiff: max, meanAbsDiff: count ? sum / count : 0, differingChannels: differing, significantChannels: significant, channels: count };
  };
  return { a, b, metaA: A.meta, metaB: B.meta, preview: diff(A.preview, B.preview), main: diff(A.main, B.main) };
}

/** Reads the emergency HUD controls the player would use (read-only). */
export function pageHudState() {
  const $ = (id) => document.getElementById(id);
  const visible = (el) => Boolean(el && !el.hidden && el.getClientRects().length);
  return {
    emergencyHudVisible: visible($("emergencyHudBar")),
    emergencyHudState: $("emergencyHudState")?.textContent ?? null,
    emergencyHudAuthority: $("emergencyHudAuthority")?.textContent ?? null,
    emergencyHudStrategy: $("emergencyHudStrategy")?.textContent ?? null,
    systemSelect: $("emergencyBaselineSelect")?.value ?? null,
    presentationSelect: $("pfPresentationMode")?.value ?? null,
    presentationMode: window.sim.parallelFutures.mode,
    pfHudVisible: visible($("pfHud")),
    pfHudText: $("pfHud")?.innerText ?? "",
    pauseButtonText: $("pauseBtn")?.textContent ?? null,
  };
}

/** Everything the final feed knows (executions/commits/traces are merged incrementally by the sampler). */
export function pageFeedSummary() {
  const pf = window.sim.parallelFutures;
  const feed = pf.feed();
  if (!feed) return null;
  return {
    tick: feed.tick,
    emergencyId: feed.emergencyId,
    fsmState: feed.fsmState,
    authority: feed.authority,
    traceCount: feed.traceCount,
    predictionChecks: feed.predictionChecks,
    commits: feed.commits,
    majorEvents: feed.majorEvents.map((m) => ({ traceId: m.traceId, tick: m.tick, reason: m.reason, kind: m.kind, emergencyId: m.emergencyId ?? feed.emergencyId })),
  };
}

/** Is the presented trace the very object the decision engine recorded (and structurally equal)? */
export function pagePresentedTraceCheck() {
  const pf = window.sim.parallelFutures;
  const presented = pf.currentTrace();
  if (!presented) return null;
  const feed = pf.feed();
  const record = feed?.majorEvents.find((m) => m.traceId === presented.traceId) ?? null;
  const fromFeed = record?.trace ?? null;
  return {
    traceId: presented.traceId,
    foundInEngineFeed: Boolean(fromFeed),
    sameObjectAsEngineRecord: fromFeed === presented,
    jsonEqualToEngineRecord: fromFeed ? JSON.stringify(fromFeed) === JSON.stringify(presented) : false,
    candidates: presented.candidates.length,
    selectedId: presented.selectedId,
    kind: record?.kind ?? null,
    reason: record?.reason ?? null,
  };
}

/** The director's full diagnostics (phase history with World ticks, long/short/compact counters). */
export function pageDirectorDiag() {
  return window.sim.parallelFutures.director();
}
