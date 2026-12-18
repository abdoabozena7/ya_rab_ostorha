import assert from "node:assert/strict";
import test from "node:test";
import { createParallelFuturesDirector } from "../src/render/parallel-futures-director.js";
import { createParallelFuturesView } from "../src/render/parallel-futures-view.js";
import { auditGhostCorrespondence, auditOverlayDrawn, auditSlowMotion } from "../tools/lib/pf-live-audits.mjs";
import { createSyntheticParallelFuturesTrace } from "./fixtures/parallel-futures-trace-fixture.js";

// ---- auditGhostCorrespondence: the director frame must schedule (visible) every drawn ghost ----

const ONE_GHOST_TRACE = { traceId: "audit-schedule-fixture", candidates: [{ id: "one", predictedEgo: [{ t: 0, x: 0, z: 0 }, { t: 1, x: 1, z: 0 }] }] };
const oneGhostSample = (candidate) => ({
  frame: { traceId: ONE_GHOST_TRACE.traceId, active: true, candidates: [candidate] },
  ghostWorldPositions: { one: { x: 0.5, z: 0, t: 0.5 } },
});

test("a ghost drawn while its director frame marks it invisible fails the audit", () => {
  const result = auditGhostCorrespondence({ trace: ONE_GHOST_TRACE, samples: [oneGhostSample({ id: "one", visible: false, travelT: 0.5 })] });
  assert.equal(result.passed, false);
  assert.equal(result.maxErrorM, 0, "the position is right: only the schedule is wrong");
  assert.equal(result.drawnWhileInvisible, 1);
  assert.deepEqual(result.drawnWhileInvisibleIds, ["one"]);
  assert.match(result.failures.join(" "), /drawn while the director frame does not mark the candidate visible/);
});

test("the same ghost passes once the frame marks it visible; a frame without a visible flag does not count as visible", () => {
  const clean = auditGhostCorrespondence({ trace: ONE_GHOST_TRACE, samples: [oneGhostSample({ id: "one", visible: true, travelT: 0.5 })] });
  assert.equal(clean.passed, true);
  assert.equal(clean.drawnWhileInvisible, 0);
  const unflagged = auditGhostCorrespondence({ trace: ONE_GHOST_TRACE, samples: [oneGhostSample({ id: "one", travelT: 0.5 })] });
  assert.equal(unflagged.passed, false);
  assert.equal(unflagged.drawnWhileInvisible, 1);
});

test("zero tolerance is safe: the real director and view never draw a ghost their frame marks invisible", () => {
  const trace = createSyntheticParallelFuturesTrace();
  const view = createParallelFuturesView();
  view.setVehicleSilhouette("suv");
  const director = createParallelFuturesDirector({ now: () => 0, maxGhosts: 12, reducedMotion: false });
  const egoPose = { x: trace.initialState.ego.x, y: 0, z: trace.initialState.ego.z, heading: trace.initialState.ego.heading };
  const event = { traceId: trace.traceId, tick: 100, reason: "initial-commit", kind: "long", emergencyId: "emg-1", trace };
  const samples = [];
  let ms = 0;
  for (let i = 0; i < 60 * 20; i++) {
    ms += 1000 / 60;
    director.observe({ active: true, emergencyId: "emg-1", tick: 100, developing: i > 6, majorEvents: i >= 30 ? [event] : [] }, ms);
    director.timeScale(ms);
    if (!director.isActive()) {
      view.clear();
      if (ms > 2000 && director.diagnostics().longCinematicsByEmergency["emg-1"] === 1) break;
      continue;
    }
    const frame = director.frame(ms);
    if (!frame.active) continue;
    view.update(director.currentTrace(), frame, { egoPose });
    const d = view.diagnostics();
    samples.push({ frame: structuredClone(frame), ghostWorldPositions: structuredClone(d.ghostWorldPositions), ghostRenderedPositions: structuredClone(d.ghostRenderedPositions) });
  }
  const phases = new Set(samples.map((s) => s.frame.phase));
  for (const phase of ["emergence", "exploration", "verdicts", "selection", "dissolve", "reintegration"]) assert.ok(phases.has(phase), `cinematic reached ${phase}`);
  const result = auditGhostCorrespondence({ trace, samples: samples.filter((s) => s.frame.traceId === trace.traceId) });
  assert.ok(result.ghostObservations > 1000, "a whole cinematic of ghost observations was audited");
  assert.equal(result.drawnWhileInvisible, 0);
  assert.deepEqual(result.failures, []);
  assert.equal(result.passed, true);
});

// ---- auditSlowMotion: only the slow-motion lead that ends at the first freeze counts ----

const timeline = (...runs) => {
  const frames = [];
  let tick = 0;
  for (const [count, scale] of runs) {
    for (let i = 0; i < count; i++) {
      if (scale > 0) tick++;
      frames.push({ tick, simScale: scale, visualScale: scale, phase: scale === 0 ? "freezing" : "slowing", active: true, clockMs: frames.length * 16 });
    }
  }
  return frames;
};

test("slow motion: an early cancelled slowdown does not stand in for the lead into the freeze", () => {
  const early = auditSlowMotion({ frames: timeline([30, 1], [20, 0.5], [30, 1], [40, 0]) });
  assert.equal(early.passed, false);
  assert.equal(early.lead, null);
  assert.equal(early.slowFrames, 20, "the early slowdown is still reported");
  const both = auditSlowMotion({ frames: timeline([30, 1], [20, 0.5], [10, 1], [25, 0.3], [40, 0]) });
  assert.equal(both.passed, true);
  assert.equal(both.lead.frames, 25);
  assert.equal(both.lead.ticksAdvanced, 24);
  assert.equal(both.segments.length, 2);
  assert.equal(auditSlowMotion({ frames: timeline([30, 1], [2, 0.5], [40, 0]) }).passed, false, "two frames are not a lead");
  assert.equal(auditSlowMotion({ frames: timeline([30, 1], [25, 0.5]) }).passed, false, "no freeze, no lead into it");
});

// ---- auditOverlayDrawn: presenting futures means the renderer drew the overlay in that frame ----

test("overlay: every frame that presents futures drew the overlay and no idle frame did", () => {
  const presenting = (drawn) => ({ active: true, visibleFutures: 6, overlayDrawn: drawn });
  const idle = (drawn) => ({ active: false, visibleFutures: 0, overlayDrawn: drawn });
  const frames = [...Array(40).fill(0).map(() => presenting(true)), ...Array(10).fill(0).map(() => idle(false))];
  assert.equal(auditOverlayDrawn({ frames }).passed, true);
  assert.equal(auditOverlayDrawn({ frames: [...frames, presenting(false)] }).passed, false);
  assert.equal(auditOverlayDrawn({ frames: [...frames, idle(true)] }).passed, false);
  assert.equal(auditOverlayDrawn({ frames: frames.slice(0, 10) }).passed, false, "too few frames to prove anything");
});
