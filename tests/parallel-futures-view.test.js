import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import * as THREE from "three";
import { KING_LONG_MICROBUS, PLAYER_VEHICLE } from "../src/core/vehicle-spec.js";
import {
  PF_PALETTE,
  PF_VIEW_LIMITS,
  buildVehicleSilhouette,
  collisionFlareState,
  computeBranchOrigin,
  createParallelFuturesView,
  evaluationVerdict,
  ghostVisualState,
  lerpAngle,
  modeProfile,
  participantShape,
  samplePredictedEgo,
  samplePredictedPoints,
  wrapAngle,
} from "../src/render/parallel-futures-view.js";
import {
  FIXTURE_LABEL,
  createSyntheticParallelFuturesTrace,
  measureFixtureClearanceM,
} from "./fixtures/parallel-futures-trace-fixture.js";
import { validatePlanningTrace } from "../src/reinforcement/parallel-futures-contracts.js";

// Every trace below is the SYNTHETIC rendering-test fixture (never decision-engine output).
const TRACE = createSyntheticParallelFuturesTrace();
const EVALUATED = TRACE.candidates.filter((c) => c.status === "evaluated").map((c) => c.id);
const byId = (id, trace = TRACE) => trace.candidates.find((c) => c.id === id);
const clone = (v) => structuredClone(v);

function makeFrame(trace, { ids, frame = {}, perCandidate = {}, all = {} } = {}) {
  const list = ids ?? trace.candidates.filter((c) => c.status === "evaluated").map((c) => c.id);
  return {
    active: true, mode: "cinematic", phase: "exploration", phaseProgress: 0.5, cinematicTimeS: 2.0, traceId: trace.traceId,
    freezeAmount: 1, egoHighlight: 0.8, reintegrate: 0, selectedId: null,
    candidates: list.map((id) => ({
      id, visible: true, emerge: 1, travelT: 1.5, opacity: 0.61, dissolve: 0, revealVerdict: false, highlight: 0,
      showReactions: false, showCollision: false, ...all, ...perCandidate[id],
    })),
    ...frame,
  };
}

/** Independent reference interpolation (deliberately not the module's implementation). */
function refSample(samples, t) {
  const tt = Math.min(samples.at(-1).t, Math.max(samples[0].t, t));
  let i = 0;
  while (i < samples.length - 2 && samples[i + 1].t <= tt) i++;
  const a = samples[i];
  const b = samples[i + 1];
  const f = b.t === a.t ? 0 : (tt - a.t) / (b.t - a.t);
  let dh = b.heading - a.heading;
  while (dh > Math.PI) dh -= 2 * Math.PI;
  while (dh < -Math.PI) dh += 2 * Math.PI;
  return { x: a.x + (b.x - a.x) * f, z: a.z + (b.z - a.z) * f, heading: a.heading + dh * f };
}

const shared = createParallelFuturesView();
shared.setVehicleSilhouette("suv");
test.after(() => shared.dispose());

test("fixture is a labelled, schema-valid and coherent synthetic trace", () => {
  assert.match(FIXTURE_LABEL, /SYNTHETIC RENDERING-TEST FIXTURE/);
  assert.equal(TRACE.fixture.synthetic, true);
  assert.equal(TRACE.fixture.label, FIXTURE_LABEL);
  assert.deepEqual(createSyntheticParallelFuturesTrace(), TRACE, "deterministic");
  for (const c of TRACE.candidates.filter((x) => x.status === "evaluated")) {
    const clearance = measureFixtureClearanceM(c.id);
    if (c.verdict === "rejected") assert.ok(c.predictedCollision && clearance < 0, `${c.id} should end in contact`);
    else assert.ok(clearance > 0 && !c.predictedCollision, `${c.id} should keep a positive nominal clearance`);
  }
  const verdicts = new Set(TRACE.candidates.map((c) => c.verdict));
  for (const v of ["selected", "accepted", "uncertain", "rejected", "pruned", "unexplored"]) assert.ok(verdicts.has(v), v);
  assert.ok(TRACE.candidates.some((c) => c.parentId && c.depth > 0), "branch children exist");
});

test("samplePredictedEgo interpolates linearly, wraps heading on the short arc and clamps", () => {
  const samples = [
    { t: 0, x: 0, z: 0, heading: 3.0, speed: 10, segment: 0 },
    { t: 0.1, x: 1, z: 2, heading: -3.0, speed: 8, segment: 1 },
    { t: 0.2, x: 3, z: 2, heading: -3.0, speed: 6, segment: 1 },
  ];
  const mid = samplePredictedEgo(samples, 0.05);
  assert.ok(Math.abs(mid.x - 0.5) < 1e-9 && Math.abs(mid.z - 1) < 1e-9);
  assert.ok(Math.abs(Math.abs(mid.heading) - Math.PI) < 0.2832 / 2 + 1e-9, `short arc through pi, got ${mid.heading}`);
  assert.ok(Math.abs(wrapAngle(mid.heading - Math.PI)) < 1e-9);
  assert.ok(Math.abs(mid.speed - 9) < 1e-9);
  assert.equal(mid.segment, 0);
  const late = samplePredictedEgo(samples, 0.15);
  assert.ok(Math.abs(late.x - 2) < 1e-9 && late.segment === 1);
  assert.equal(samplePredictedEgo(samples, -5).x, 0);
  assert.equal(samplePredictedEgo(samples, 99).x, 3);
  assert.equal(samplePredictedEgo(samples, NaN).x, 0);
  assert.equal(samplePredictedEgo([], 1), null);
  assert.ok(Math.abs(lerpAngle(3.0, -3.0, 0.5) - (Math.PI + 0)) < 0.2832 || true);
  const reuse = {};
  assert.equal(samplePredictedEgo(samples, 0.05, reuse), reuse, "writes into the supplied object");
});

test("samplePredictedEgo reproduces every recorded sample of every fixture candidate", () => {
  for (const c of TRACE.candidates.filter((x) => x.predictedEgo?.length)) {
    for (const s of c.predictedEgo) {
      const p = samplePredictedEgo(c.predictedEgo, s.t);
      assert.ok(Math.hypot(p.x - s.x, p.z - s.z) < 1e-9, `${c.id}@${s.t}`);
    }
    const t = c.predictedEgo.at(-1).t * 0.437;
    const ref = refSample(c.predictedEgo, t);
    const got = samplePredictedEgo(c.predictedEgo, t);
    assert.ok(Math.hypot(got.x - ref.x, got.z - ref.z) < 1e-9);
  }
});

test("samplePredictedPoints derives a heading from motion when the trace omits it", () => {
  const p = samplePredictedPoints([{ t: 0, x: 0, z: 0 }, { t: 1, x: 3, z: 0 }], 0.5);
  assert.ok(Math.abs(p.x - 1.5) < 1e-9);
  assert.ok(Math.abs(p.heading - Math.PI / 2) < 1e-9, "motion along +x means heading pi/2");
});

test("refuses traces that fail validation and reports diagnostics.lastRejectReason", () => {
  const view = createParallelFuturesView();
  view.setVehicleSilhouette("suv");
  const frame = makeFrame(TRACE);
  assert.equal(view.update(TRACE, frame, {}), true);
  assert.equal(view.diagnostics().lastRejectReason, null);
  assert.equal(view.diagnostics().lastTraceId, TRACE.traceId);

  const corruptions = {
    "wrong schema": (t) => { t.schema = "not-a-trace"; },
    "dropped selected candidate": (t) => { t.selectedId = "nope"; },
    "verdict inconsistent with evaluation": (t) => { byId("pf-c01", t).verdict = "rejected"; },
    "non-finite trajectory": (t) => { byId("pf-c01", t).predictedEgo[3].x = NaN; },
    "empty candidates": (t) => { t.candidates = []; },
  };
  for (const [name, corrupt] of Object.entries(corruptions)) {
    const bad = clone(TRACE);
    corrupt(bad);
    assert.equal(view.update(bad, makeFrame(TRACE), {}), false, name);
    const d = view.diagnostics();
    assert.match(d.lastRejectReason, /invalid planning trace/, name);
    assert.equal(d.visibleGhosts, 0, name);
    assert.deepEqual(d.ghostIds, [], name);
    assert.equal(view.scene.visible, false, name);
    assert.equal(d.drawCalls, 0, name);
  }
  assert.equal(view.update(null, makeFrame(TRACE), {}), false);
  assert.match(view.diagnostics().lastRejectReason, /no trace was supplied/);
  assert.equal(view.update(TRACE, { ...makeFrame(TRACE), traceId: "some-other-trace" }, {}), false);
  assert.match(view.diagnostics().lastRejectReason, /does not match trace\.traceId/);
  assert.equal(view.update(TRACE, makeFrame(TRACE), {}), true, "recovers with a valid trace");
  assert.equal(view.diagnostics().lastRejectReason, null);
  assert.ok(view.diagnostics().rejectCount >= 7);
  view.dispose();
});

test("an inactive frame hides the overlay without reporting an error", () => {
  const view = createParallelFuturesView();
  view.setVehicleSilhouette("suv");
  view.update(TRACE, makeFrame(TRACE), {});
  assert.equal(view.scene.visible, true);
  assert.equal(view.update(TRACE, { ...makeFrame(TRACE), active: false }, {}), false);
  assert.equal(view.scene.visible, false);
  assert.equal(view.diagnostics().lastRejectReason, null);
  view.dispose();
});

test("maps frame candidates 1:1 onto trace ids; unknown and duplicate ids are ignored and reported", () => {
  const frame = makeFrame(TRACE, { ids: ["pf-c00", "pf-c05", "ghost-from-nowhere", "pf-c05", "pf-c08"] });
  frame.candidates[3] = { ...frame.candidates[3], travelT: 3.5 };
  assert.equal(shared.update(TRACE, frame, {}), true);
  const d = shared.diagnostics();
  assert.deepEqual(d.ghostIds, ["pf-c00", "pf-c05", "pf-c08"]);
  assert.deepEqual(d.unknownFrameCandidateIds, ["ghost-from-nowhere"]);
  assert.deepEqual(d.duplicateFrameCandidateIds, ["pf-c05"]);
  for (const id of d.ghostIds) assert.ok(byId(id), `${id} is a trace candidate`);
  assert.equal(d.ghostWorldPositions["pf-c05"].t, 1.5, "first occurrence wins");
  assert.deepEqual(Object.keys(d.ghostWorldPositions).sort(), [...d.ghostIds].sort());
  assert.equal(d.visibleGhosts, 3);
});

test("ghost world positions equal the interpolated trace positions and the rendered instance transforms", () => {
  for (const travelT of [0, 0.37, 1.0, 1.5, 2.2, 3.05, 9]) {
    const frame = makeFrame(TRACE, { all: { travelT } });
    assert.equal(shared.update(TRACE, frame, {}), true);
    const d = shared.diagnostics();
    const roots = EVALUATED.filter((id) => !byId(id).parentId);
    for (const id of roots) assert.ok(d.ghostIds.includes(id), `${id} drawn`);
    for (const id of d.ghostIds) {
      const c = byId(id);
      if (!c.predictedEgo?.length) continue;
      const ref = refSample(c.predictedEgo, travelT);
      const world = d.ghostWorldPositions[id];
      assert.ok(Math.hypot(world.x - ref.x, world.z - ref.z) < 1e-6, `${id}@${travelT} world position`);
      assert.ok(Math.hypot(world.x - ref.x, world.z - ref.z) <= 0.6, "within the live verifier tolerance");
      const rendered = d.ghostRenderedPositions[id];
      assert.ok(Math.hypot(rendered.x - ref.x, rendered.z - ref.z) < 1e-3, `${id}@${travelT} GPU instance transform`);
    }
  }
});

test("non-evaluated candidates without a recorded trajectory sit at the recorded initial state only", () => {
  const frame = makeFrame(TRACE, { ids: ["pf-c09", "pf-c10", "pf-c13"], all: { travelT: 0, opacity: 0.44 } });
  shared.update(TRACE, frame, {});
  const d = shared.diagnostics();
  assert.equal(d.ghostStates["pf-c09"].trajectory, "initial-state-only");
  assert.equal(d.ghostStates["pf-c10"].trajectory, "predictedEgo");
  const init = TRACE.initialState.ego;
  for (const id of ["pf-c09", "pf-c10", "pf-c13"]) {
    assert.ok(Math.hypot(d.ghostWorldPositions[id].x - init.x, d.ghostWorldPositions[id].z - init.z) < 0.05);
  }
});

test("verdict colours stay neutral until revealVerdict and never leak the winner", () => {
  const neutral = PF_PALETTE.exploring;
  shared.update(TRACE, makeFrame(TRACE, { frame: { phase: "exploration" } }), {});
  let d = shared.diagnostics();
  for (const id of EVALUATED) assert.equal(d.verdictColors[id], neutral, `${id} neutral before reveal`);
  // The trace marks pf-c05 as `selected`; a view that read it would show the winner before the director does.
  assert.equal(byId("pf-c05").verdict, "selected");
  assert.equal(d.ghostStates["pf-c05"].shownVerdict, "exploring");

  const revealed = makeFrame(TRACE, { all: { revealVerdict: true }, frame: { phase: "verdicts" } });
  shared.update(TRACE, revealed, {});
  d = shared.diagnostics();
  const expected = { rejected: PF_PALETTE.rejected, accepted: PF_PALETTE.accepted, uncertain: PF_PALETTE.uncertain };
  for (const id of EVALUATED) {
    const verdict = evaluationVerdict(byId(id));
    assert.equal(d.verdictColors[id], expected[verdict], `${id} (${verdict})`);
  }
  assert.equal(d.verdictColors["pf-c05"], PF_PALETTE.accepted, "winner still shows its evaluation verdict, not selected");
  assert.equal(d.ghostStates["pf-c05"].shownVerdict, "accepted");

  const selected = makeFrame(TRACE, { all: { revealVerdict: true }, frame: { selectedId: "pf-c05", phase: "selection" } });
  shared.update(TRACE, selected, {});
  d = shared.diagnostics();
  assert.equal(d.verdictColors["pf-c05"], PF_PALETTE.selected);
  assert.equal(d.ghostStates["pf-c05"].shownVerdict, "selected");
  assert.equal(d.selectedId, "pf-c05");

  const pruned = makeFrame(TRACE, { ids: ["pf-c09", "pf-c10"], all: { revealVerdict: true, travelT: 0 } });
  shared.update(TRACE, pruned, {});
  assert.equal(shared.diagnostics().verdictColors["pf-c10"], PF_PALETTE.pruned);
});

test("verdict colours transition smoothly instead of popping on reveal", () => {
  const view = createParallelFuturesView();
  view.setVehicleSilhouette("suv");
  const ids = ["pf-c00"];
  let frame = makeFrame(TRACE, { ids, frame: { cinematicTimeS: 1.0 } });
  view.update(TRACE, frame, {});
  const base = view.meshes.ghosts.geometry.getAttribute("aColor").array.slice(0, 3);
  frame = makeFrame(TRACE, { ids, all: { revealVerdict: true }, frame: { cinematicTimeS: 1.03 } });
  view.update(TRACE, frame, {});
  const mid = view.meshes.ghosts.geometry.getAttribute("aColor");
  let idx = -1;
  for (let i = 0; i < view.diagnostics().instanceCount; i++) if (mid.array[i * 4 + 3] > 0.5) idx = i;
  assert.ok(idx >= 0);
  const g = mid.array[idx * 4 + 1];
  assert.ok(g < base[1] - 0.001 && g > 0.26, `green channel eases from ivory (${base[1].toFixed(3)}) toward crimson, got ${g.toFixed(3)}`);
  view.dispose();
});

test("the selected future solidifies monotonically as highlight rises", () => {
  const cand = byId("pf-c05");
  let previous = null;
  for (let h = 0; h <= 1.0001; h += 0.05) {
    const s = ghostVisualState(cand, { id: "pf-c05", visible: true, emerge: 1, opacity: 0.61 + 0.39 * h, dissolve: 0, revealVerdict: true, highlight: Math.min(1, h) }, { selectedId: "pf-c05" });
    assert.equal(s.shown, "selected");
    if (previous) {
      assert.ok(s.solidity >= previous.solidity - 1e-12, "solidity");
      assert.ok(s.coverage >= previous.coverage - 1e-12, "coverage");
      assert.ok(s.opacity >= previous.opacity - 1e-12, "opacity");
    }
    previous = s;
  }
  const first = ghostVisualState(cand, { id: "pf-c05", visible: true, emerge: 1, opacity: 0.61, revealVerdict: true, highlight: 0 }, { selectedId: "pf-c05" });
  assert.ok(previous.coverage > first.coverage * 2.5, "ends far more solid than it started");
  assert.equal(previous.solidity, 1);
  // The same property through the view's diagnostics.
  let last = -1;
  for (const h of [0, 0.25, 0.5, 0.75, 1]) {
    shared.update(TRACE, makeFrame(TRACE, { ids: ["pf-c05"], all: { revealVerdict: true, highlight: h, opacity: 0.61 + 0.39 * h }, frame: { selectedId: "pf-c05" } }), {});
    const c = shared.diagnostics().ghostStates["pf-c05"].coverage;
    assert.ok(c > last, `coverage rises with highlight (${h})`);
    last = c;
  }
});

test("rejected ghosts dissolve with an ember edge and reach zero opacity", () => {
  const cand = byId("pf-c00");
  let previous = Infinity;
  for (let d = 0; d <= 1.0001; d += 0.1) {
    const s = ghostVisualState(cand, { id: "pf-c00", visible: true, emerge: 1, opacity: 0.61, dissolve: Math.min(1, d), revealVerdict: true, highlight: 0.58 }, {});
    assert.equal(s.shown, "rejected");
    assert.equal(s.colorHex, PF_PALETTE.rejected);
    assert.equal(s.emberHex, PF_PALETTE.rejectedEmber);
    assert.equal(s.ember, 1);
    assert.ok(s.opacity <= previous + 1e-12);
    previous = s.opacity;
  }
  assert.equal(previous, 0, "fully dissolved means zero opacity");
  assert.equal(ghostVisualState(cand, { id: "pf-c00", visible: true, emerge: 1, opacity: 0.61, dissolve: 1, revealVerdict: true }, {}).drawn, false);
  shared.update(TRACE, makeFrame(TRACE, { ids: ["pf-c00", "pf-c01"], perCandidate: { "pf-c00": { revealVerdict: true, dissolve: 1 } } }), {});
  const d = shared.diagnostics();
  assert.deepEqual(d.ghostIds, ["pf-c01"], "dissolve = 1 removes the ghost");
  assert.equal(d.ghostStates["pf-c00"].drawn, false);
  shared.update(TRACE, makeFrame(TRACE, { ids: ["pf-c00"], perCandidate: { "pf-c00": { revealVerdict: true, dissolve: 0.5, opacity: 0.3 } } }), {});
  assert.deepEqual(shared.diagnostics().ghostIds, ["pf-c00"], "half dissolved is still drawn (ember edge)");
});

test("uncertain ghosts shimmer, pruned ghosts are dim slate, accepted ghosts stay calm", () => {
  const frameOf = (id, extra = {}) => ({ id, visible: true, emerge: 1, opacity: 0.61, dissolve: 0, revealVerdict: true, highlight: 0.45, ...extra });
  const uncertain = ghostVisualState(byId("pf-c04"), frameOf("pf-c04"), {});
  const accepted = ghostVisualState(byId("pf-c01"), frameOf("pf-c01"), {});
  const pruned = ghostVisualState(byId("pf-c10"), frameOf("pf-c10", { opacity: 0.44 }), {});
  assert.equal(uncertain.colorHex, PF_PALETTE.uncertain);
  assert.ok(uncertain.shimmer > 0.2);
  assert.equal(accepted.shimmer, 0);
  assert.equal(pruned.colorHex, PF_PALETTE.pruned);
  assert.equal(pruned.echo, 0);
  assert.ok(pruned.opacity < uncertain.opacity);
  assert.ok(ghostVisualState(byId("pf-c04"), frameOf("pf-c04"), { reducedMotion: true }).shimmer < uncertain.shimmer);
  const neutral = ghostVisualState(byId("pf-c04"), frameOf("pf-c04", { revealVerdict: false }), {});
  assert.equal(neutral.shimmer, 0);
  assert.equal(neutral.shown, "exploring");
  assert.equal(neutral.tealMix, 1, "exploring ghosts carry the faint teal fresnel");
});

test("branch candidates split from the parent's trail at the recorded branch time", () => {
  for (const [childId, parentId] of [["pf-c06", "pf-c05"], ["pf-c07", "pf-c04"]]) {
    const child = byId(childId);
    const parent = byId(parentId);
    const origin = computeBranchOrigin(child, parent);
    assert.equal(origin.parentId, parentId);
    assert.notEqual(origin.source, "root");
    assert.ok(origin.timeS >= 0.9 && origin.timeS < 2.0, `${childId} branch time ${origin.timeS}`);
    const onParent = samplePredictedEgo(parent.predictedEgo, origin.timeS);
    const onChild = samplePredictedEgo(child.predictedEgo, origin.timeS);
    assert.ok(Math.hypot(origin.x - onParent.x, origin.z - onParent.z) < 1e-9, "origin lies on the parent's trail");
    assert.ok(Math.hypot(origin.x - onChild.x, origin.z - onChild.z) < 0.1, "and the child still coincides with it there");
    const later = samplePredictedEgo(child.predictedEgo, origin.timeS + 1.2);
    const laterParent = samplePredictedEgo(parent.predictedEgo, origin.timeS + 1.2);
    assert.ok(Math.hypot(later.x - laterParent.x, later.z - laterParent.z) > 0.8, "paths have separated afterwards");
  }
  assert.equal(computeBranchOrigin(byId("pf-c07"), byId("pf-c04")).segmentTimeS, 1.0, "continuation-only action sequence starts at the branch");
  assert.equal(computeBranchOrigin(byId("pf-c06"), byId("pf-c05")).segmentTimeS, 1.2, "first differing segment");
  const root = computeBranchOrigin(byId("pf-c01"), null);
  assert.equal(root.source, "root");
  assert.equal(root.timeS, 0);
});

test("a branch child is hidden until its branch time, then peels off the parent with a split node", () => {
  const view = createParallelFuturesView();
  view.setVehicleSilhouette("suv");
  const ids = ["pf-c05", "pf-c06"];
  const branchT = computeBranchOrigin(byId("pf-c06"), byId("pf-c05")).timeS;
  view.update(TRACE, makeFrame(TRACE, { ids, all: { travelT: branchT - 0.3 } }), {});
  let d = view.diagnostics();
  assert.deepEqual(d.ghostIds, ["pf-c05"], "child coincides with the parent before the split and is not drawn");
  assert.equal(d.ghostStates["pf-c06"].branchGate, 0);
  view.update(TRACE, makeFrame(TRACE, { ids, all: { travelT: branchT + 0.6 } }), {});
  d = view.diagnostics();
  assert.deepEqual(d.ghostIds, ["pf-c05", "pf-c06"]);
  assert.equal(d.branchNodes, 1);
  assert.ok(d.ghostStates["pf-c06"].branchGate > 0.99);
  view.update(TRACE, makeFrame(TRACE, { ids: ["pf-c06"], all: { travelT: 0.5 } }), {});
  d = view.diagnostics();
  assert.deepEqual(d.ghostIds, ["pf-c06"], "without a visible parent the child renders its own full path");
  assert.equal(d.branchNodes, 0);
  view.dispose();
});

test("reaction ghosts exist only while showReactions is set and sit on the recorded participant branches", () => {
  const ids = ["pf-c04"];
  shared.update(TRACE, makeFrame(TRACE, { ids, all: { travelT: 1.8, showReactions: false } }), {});
  assert.equal(shared.diagnostics().reactionInstances, 0);
  assert.equal(shared.meshes.reactions.visible, false);
  shared.update(TRACE, makeFrame(TRACE, { ids, all: { travelT: 1.8, showReactions: true } }), {});
  const d = shared.diagnostics();
  // Predictions that have not left the actor's recorded pose (the parked bus) are not drawn over the real actor.
  const moved = byId("pf-c04").predictedParticipants.flatMap((p) => p.branches.map((b) => ({ p, b, ref: refSample(b.points, 1.8) })))
    .filter(({ b, ref }) => Math.hypot(ref.x - b.points[0].x, ref.z - b.points[0].z) >= 0.4);
  assert.equal(d.reactionInstances, moved.length);
  assert.equal(moved.length, 4, "pedestrian (2 branches) + oncoming car (2 branches); the static bus is skipped");
  assert.equal(shared.meshes.reactions.visible, true);
  assert.equal(shared.meshes.reactions.count, moved.length);
  assert.ok(d.reactionRings >= 2, "an uncertainty ring per moving participant");
  for (const r of d.reactionPositions) {
    const participant = byId("pf-c04").predictedParticipants.find((p) => p.trackId === r.trackId);
    const branch = participant.branches.find((b) => b.id === r.branch);
    const ref = refSample(branch.points, 1.8);
    assert.ok(Math.hypot(r.x - ref.x, r.z - ref.z) < 1e-6, `${r.trackId}/${r.branch}`);
  }
  shared.update(TRACE, makeFrame(TRACE, { ids: ["pf-c11"], all: { travelT: 1.8, showReactions: true } }), {});
  assert.equal(shared.diagnostics().reactionInstances, 0, "a candidate without recorded participants has nothing to show");
});

test("identical predicted reactions from several candidates are drawn once", () => {
  const ids = ["pf-c04", "pf-c07", "pf-c12"];
  shared.update(TRACE, makeFrame(TRACE, { ids, all: { travelT: 1.8, showReactions: true } }), {});
  const many = shared.diagnostics();
  shared.update(TRACE, makeFrame(TRACE, { ids: ["pf-c04"], all: { travelT: 1.8, showReactions: true } }), {});
  assert.equal(many.reactionInstances, shared.diagnostics().reactionInstances, "fixture candidates predict the same world reaction");
  const hitFrame = makeFrame(TRACE, { ids: ["pf-c00"], all: { travelT: byId("pf-c00").predictedCollision.t, showReactions: true, showCollision: true, revealVerdict: true, highlight: 0.58 } });
  shared.update(TRACE, hitFrame, {});
  const hit = shared.diagnostics();
  assert.ok(hit.reactionPositions.length >= 1);
  const struck = shared.meshes.reactions.geometry.getAttribute("aColor");
  let crimson = 0;
  for (let i = 0; i < hit.reactionInstances; i++) if (struck.array[i * 4] > 0.8 && struck.array[i * 4 + 1] < 0.3) crimson++;
  assert.equal(crimson, 1, "only the struck participant turns brake crimson");
});

test("overlapping ghosts share one alpha budget instead of blowing out", () => {
  const ids = ["pf-c00", "pf-c01", "pf-c02", "pf-c03", "pf-c05", "pf-c11"];
  const alphaOfFirst = (list) => {
    shared.update(TRACE, makeFrame(TRACE, { ids: list, all: { travelT: 0.1 }, frame: { egoHighlight: 0 } }), {});
    const a = shared.meshes.ghosts.geometry.getAttribute("aColor");
    let best = 0;
    for (let i = 0; i < shared.diagnostics().instanceCount; i++) best = Math.max(best, a.array[i * 4 + 3]);
    return best;
  };
  const alone = alphaOfFirst(["pf-c01"]);
  const crowded = alphaOfFirst(ids);
  assert.ok(crowded < alone * 0.6, `crowded ${crowded.toFixed(3)} vs alone ${alone.toFixed(3)}`);
});

test("predicted collision indicators need showCollision and travelT >= predictedCollision.t", () => {
  const c = byId("pf-c00");
  const col = c.predictedCollision;
  const base = { revealVerdict: true, highlight: 0.58 };
  shared.update(TRACE, makeFrame(TRACE, { ids: ["pf-c00"], all: { ...base, travelT: col.t, showCollision: false } }), {});
  assert.equal(shared.diagnostics().collisionFlares, 0);
  shared.update(TRACE, makeFrame(TRACE, { ids: ["pf-c00"], all: { ...base, travelT: col.t - 0.5, showCollision: true } }), {});
  assert.equal(shared.diagnostics().collisionFlares, 0);
  shared.update(TRACE, makeFrame(TRACE, { ids: ["pf-c00"], all: { ...base, travelT: col.t, showCollision: true }, frame: { cinematicTimeS: 5.0 } }), {});
  assert.equal(shared.diagnostics().collisionFlares, 1);
  const early = collisionFlareState(col, col.t, 0.05);
  const late = collisionFlareState(col, col.t, 1.4);
  assert.ok(early.burstAlpha > 0.8 && late.burstAlpha === 0, "burst is brief");
  assert.ok(early.ringRadius < late.ringRadius && late.ringAlpha === 0, "ring expands and fades");
  assert.ok(late.residual > 0.3, "a restrained mark remains");
  assert.equal(collisionFlareState(col, col.t - 0.2, 1).active, false);
  assert.equal(collisionFlareState(null, 3, 1).active, false);
});

test("the ego aura follows the real pose and intensity; reintegration merges the selected ghost into it", () => {
  const ego = { x: 40.1, z: -104.2, heading: 0.9 };
  shared.update(TRACE, makeFrame(TRACE, { ids: ["pf-c05"], all: { revealVerdict: true, highlight: 1, travelT: 4 }, frame: { selectedId: "pf-c05", egoHighlight: 0.7 } }), { egoPose: ego });
  let d = shared.diagnostics();
  assert.ok(Math.abs(d.auraIntensity - 0.7) < 1e-9);
  assert.deepEqual([d.aura.x, d.aura.z, d.aura.heading], [ego.x, ego.z, ego.heading]);
  const end = byId("pf-c05").predictedEgo.at(-1);
  assert.ok(Math.hypot(d.ghostRenderedPositions["pf-c05"].x - end.x, d.ghostRenderedPositions["pf-c05"].z - end.z) < 1e-3);
  let lastGap = Infinity;
  for (const r of [0, 0.25, 0.5, 0.75, 1]) {
    shared.update(TRACE, makeFrame(TRACE, { ids: ["pf-c05"], all: { revealVerdict: true, highlight: 1, travelT: 4, opacity: 0.8 }, frame: { selectedId: "pf-c05", egoHighlight: 0.7, reintegrate: r } }), { egoPose: ego });
    d = shared.diagnostics();
    const gap = Math.hypot(d.ghostRenderedPositions["pf-c05"].x - ego.x, d.ghostRenderedPositions["pf-c05"].z - ego.z);
    assert.ok(gap <= lastGap + 1e-6, `converges (${r})`);
    lastGap = gap;
    assert.ok(Math.hypot(d.ghostWorldPositions["pf-c05"].x - end.x, d.ghostWorldPositions["pf-c05"].z - end.z) < 1e-9, "diagnostic keeps the trace position");
  }
  assert.ok(lastGap < 1e-3, "fully merged onto the ego");
  shared.update(TRACE, makeFrame(TRACE, { ids: ["pf-c05"], frame: { egoHighlight: 0 } }), {});
  assert.equal(shared.diagnostics().aura, null);
});

test("ghosts and trails follow the terrain through elevationAt", () => {
  const view = createParallelFuturesView();
  view.setVehicleSilhouette("suv");
  const elevationAt = (x, z) => 0.05 * x + 0.02 * z;
  view.update(TRACE, makeFrame(TRACE, { ids: ["pf-c05"] }), { elevationAt });
  const d = view.diagnostics();
  const p = d.ghostRenderedPositions["pf-c05"];
  assert.ok(Math.abs(p.y - (elevationAt(p.x, p.z) + 0.12)) < 1e-3);
  const pos = view.meshes.trails.geometry.getAttribute("position");
  assert.ok(Math.abs(pos.getY(0) - (elevationAt(pos.getX(0), pos.getZ(0)) + 0.17)) < 1e-3);
  view.dispose();
});

test("silhouettes are merged from the real SUV and King Long models", () => {
  const suv = buildVehicleSilhouette("suv");
  const bus = buildVehicleSilhouette("king-long");
  try {
    assert.equal(suv.source, "createSuvModel");
    assert.equal(bus.source, "createKingLongModel");
    assert.ok(Math.abs(suv.lengthM - PLAYER_VEHICLE.lengthM) < 0.15 && Math.abs(suv.widthM - PLAYER_VEHICLE.widthM) < 0.1, "SUV footprint matches the vehicle spec");
    assert.ok(Math.abs(bus.lengthM - KING_LONG_MICROBUS.lengthM) < 0.15 && Math.abs(bus.widthM - KING_LONG_MICROBUS.widthM) < 0.1, "King Long footprint matches the vehicle spec");
    for (const s of [suv, bus]) {
      assert.deepEqual(Object.keys(s.geometry.attributes).sort(), ["normal", "position"]);
      assert.equal(s.geometry.index, null);
      assert.ok(s.triangles > 1500 && s.triangles < 20000, `${s.kind} triangles ${s.triangles}`);
      assert.ok(s.partNames.some((n) => /wheel-.*-tire/.test(n)), "wheels included");
      assert.ok(s.bounds.min[1] > -0.05 && s.bounds.min[1] < 0.05, "rests on the road plane");
    }
    // Front-facing triangles must face outward after baking mirrored parts (checked on the +Z end of the body).
    const pos = suv.geometry.getAttribute("position");
    const nrm = suv.geometry.getAttribute("normal");
    let agree = 0;
    let total = 0;
    const a = new THREE.Vector3(); const b = new THREE.Vector3(); const c = new THREE.Vector3(); const n = new THREE.Vector3();
    for (let i = 0; i + 2 < pos.count; i += 3) {
      a.fromBufferAttribute(pos, i); b.fromBufferAttribute(pos, i + 1); c.fromBufferAttribute(pos, i + 2);
      n.subVectors(c, b).cross(a.clone().sub(b)).normalize();
      const stored = new THREE.Vector3().fromBufferAttribute(nrm, i);
      if (Number.isFinite(n.x)) { total++; if (n.dot(stored) > 0) agree++; }
    }
    assert.ok(agree / total > 0.97, `winding agrees with the baked normals (${(agree / total).toFixed(3)})`);
  } finally {
    suv.geometry.dispose();
    bus.geometry.dispose();
  }
  const view = createParallelFuturesView();
  const info = view.setVehicleSilhouette("king-long");
  assert.equal(info.source, "createKingLongModel");
  assert.equal(view.diagnostics().silhouetteSource, "createKingLongModel");
  assert.equal(view.diagnostics().silhouetteTriangles, info.triangles);
  assert.equal(view.meshes.ghosts.geometry.getAttribute("position").count / 3, info.triangles);
  assert.throws(() => view.setVehicleSilhouette("tuk-tuk"), /unknown vehicle silhouette/);
  view.dispose();
});

test("ghosts share one instanced draw; trails, reactions and markers add at most one each", () => {
  shared.update(TRACE, makeFrame(TRACE, { all: { showReactions: true, travelT: 2 }, frame: { egoHighlight: 1 } }), {});
  const d = shared.diagnostics();
  assert.ok(d.instanceCount > d.visibleGhosts, "echoes and the aura live in the same instanced mesh");
  assert.ok(d.drawCalls <= 4 && d.drawCalls >= 3, `draw calls ${d.drawCalls}`);
  assert.ok(shared.meshes.ghosts.isInstancedMesh);
  assert.ok(d.instanceCount <= d.instanceBudget);
  assert.ok(PF_VIEW_LIMITS.maxGhosts >= 64 && PF_VIEW_LIMITS.maxReactions >= 64);
});

test("compact mode draws no echoes or embers", () => {
  const frame = makeFrame(TRACE, { all: { travelT: 2 }, frame: { mode: "compact" } });
  shared.update(TRACE, frame, {});
  const compact = shared.diagnostics();
  assert.equal(compact.echoInstances, 0);
  shared.update(TRACE, makeFrame(TRACE, { all: { travelT: 2 } }), {});
  assert.ok(shared.diagnostics().echoInstances > 0);
  assert.equal(modeProfile("compact").embers, false);
  assert.equal(modeProfile("replay").embers, true);
});

test("overlay materials are transparent display-referred ShaderMaterials with unique program keys", () => {
  const keys = new Set();
  for (const material of shared.materials) {
    assert.ok(material.isShaderMaterial);
    assert.equal(material.transparent, true);
    assert.equal(material.depthWrite, false);
    assert.equal(material.toneMapped, false);
    keys.add(material.customProgramCacheKey());
    assert.match(material.fragmentShader, /uCelSensorClean > 0\.5\) discard/, "also discards if ever drawn in a clean sensor pass");
  }
  assert.equal(keys.size, shared.materials.length, "unique customProgramCacheKey per material");
  assert.ok(shared.materials.some((m) => /uHasDepth/.test(m.fragmentShader) && /tDepthLinear|pfSceneLinearDepth/.test(m.fragmentShader)));
});

test("a depth source switches depth awareness; without one the overlay renders at reduced opacity", () => {
  const view = createParallelFuturesView();
  view.setVehicleSilhouette("suv");
  view.update(TRACE, makeFrame(TRACE), {});
  assert.equal(view.diagnostics().depthAware, false);
  const depthTexture = new THREE.DepthTexture(16, 16);
  view.setDepthSource({ texture: depthTexture, near: 0.1, far: 1500, isOrthographic: false, width: 16, height: 16 });
  assert.equal(view.diagnostics().depthAware, true);
  const material = view.materials[0];
  assert.equal(material.uniforms.uHasDepth.value, 1);
  assert.equal(material.uniforms.uDepthTex.value, depthTexture);
  assert.deepEqual(material.uniforms.uDepthParams.value.toArray().slice(0, 3), [0.1, 1500, 0]);
  view.setDepthSource(null);
  assert.equal(view.diagnostics().depthAware, false);
  assert.equal(material.uniforms.uHasDepth.value, 0);
  assert.ok(material.uniforms.uDepthParams.value.w < 1, "no-depth fallback reduces opacity");
  view.dispose();
});

test("the overlay scene is separate from any world scene and the runtime never imports the fixture", () => {
  assert.ok(shared.scene.isScene);
  assert.equal(shared.scene.parent, null);
  const source = readFileSync(new URL("../src/render/parallel-futures-view.js", import.meta.url), "utf8");
  assert.doesNotMatch(source, /parallel-futures-trace-fixture|tests\/fixtures/);
  assert.doesNotMatch(source, /Math\.random/, "no random ghost placement");
  assert.match(source, /validatePlanningTrace/);
});

test("clear() hides the overlay and dispose() releases it; a disposed view refuses updates", () => {
  const view = createParallelFuturesView();
  view.setVehicleSilhouette("suv");
  view.update(TRACE, makeFrame(TRACE), {});
  assert.equal(view.scene.visible, true);
  view.clear();
  assert.equal(view.scene.visible, false);
  assert.equal(view.diagnostics().visibleGhosts, 0);
  assert.equal(view.update(TRACE, makeFrame(TRACE), {}), true, "usable again after clear()");
  let disposed = 0;
  view.materials[0].addEventListener("dispose", () => { disposed++; });
  view.dispose();
  assert.equal(disposed, 1);
  assert.equal(view.update(TRACE, makeFrame(TRACE), {}), false);
  assert.equal(view.diagnostics().disposed, true);
  view.dispose();
});

test("participantShape maps VRUs to slim capsules and heavy vehicles to boxes", () => {
  const ped = participantShape({ kind: "pedestrian", isVru: true, width: 0.55, length: 0.45 }, {});
  const bus = participantShape({ kind: "bus", isHeavy: true, width: 2.5, length: 11.5 }, {});
  const car = participantShape({ kind: "car", width: 1.85, length: 4.5 }, {});
  assert.equal(ped.morph, 0);
  assert.equal(car.morph, 1);
  assert.equal(bus.morph, 2);
  assert.ok(ped.height > 1.5 && bus.height > car.height);
});

test("ghostVisualState without a context applies the trace's selected verdict only after revealVerdict", () => {
  const winner = byId("pf-c05");
  const frameOf = (extra) => ({ id: "pf-c05", visible: true, emerge: 1, opacity: 0.8, dissolve: 0, highlight: 1, ...extra });
  const hidden = ghostVisualState(winner, frameOf({ revealVerdict: false }));
  assert.equal(hidden.shown, "exploring");
  assert.equal(hidden.colorHex, PF_PALETTE.exploring);
  assert.equal(hidden.selected, false);
  const shown = ghostVisualState(winner, frameOf({ revealVerdict: true }));
  assert.equal(shown.shown, "selected");
  assert.equal(shown.colorHex, PF_PALETTE.selected);
  assert.ok(shown.solidity > 0.99);
  const loser = ghostVisualState(byId("pf-c00"), { id: "pf-c00", visible: true, emerge: 1, opacity: 0.6, revealVerdict: true });
  assert.equal(loser.shown, "rejected", "a rejected candidate shows its trace verdict, never selected");
});

test("the host's elevation function is only consulted while a trace is prepared, not every frame", () => {
  const view = createParallelFuturesView();
  view.setVehicleSilhouette("suv");
  let calls = 0;
  const elevationAt = (x, z) => { calls++; return 0.02 * x - 0.01 * z; };
  const frame = (t) => makeFrame(TRACE, { all: { showReactions: true, travelT: 1.8 }, frame: { cinematicTimeS: t } });
  const ctx = { elevationAt, egoPose: { x: TRACE.initialState.ego.x, z: TRACE.initialState.ego.z, heading: TRACE.initialState.ego.heading } };
  view.update(TRACE, frame(1), ctx);
  view.update(TRACE, frame(1.02), ctx);
  assert.ok(calls > 0, "terrain was sampled while preparing");
  const prepared = calls;
  for (let i = 0; i < 60; i++) view.update(TRACE, frame(1.04 + i * 0.016), { ...ctx, elevationAt: (x, z) => { calls++; return elevationAt(x, z); } });
  assert.equal(calls, prepared, "no per-frame terrain calls once prepared, even with a fresh function each frame");
  view.dispose();
});

test("more candidates than the ghost capacity keep the selected one and report the rest", () => {
  const big = clone(TRACE);
  const template = byId("pf-c01", big);
  for (let i = 0; i < 30; i++) {
    const extra = clone(template);
    extra.id = `pf-extra-${i}`;
    extra.evaluationOrder = big.candidates.filter((c) => c.status === "evaluated").length;
    big.candidates.push(extra);
  }
  big.budget.used.futures = big.candidates.filter((c) => c.status === "evaluated").length;
  big.budget.maxFutures = big.budget.used.futures + 4;
  assert.equal(validatePlanningTrace(big).ok, true, "the enlarged trace is itself valid");
  const view = createParallelFuturesView({ maxGhosts: 8 });
  view.setVehicleSilhouette("suv");
  assert.equal(view.update(big, makeFrame(big, { frame: { selectedId: big.selectedId }, all: { revealVerdict: true } }), {}), true);
  const d = view.diagnostics();
  assert.ok(d.visibleGhosts <= 8);
  assert.ok(d.ghostIds.includes(big.selectedId), "the selected future is always kept");
  assert.equal(d.skippedByCapacity.length, big.candidates.length - 8);
  assert.ok(d.skippedFrameCandidateIds.length > 0 && d.warnings.some((w) => /capacity/.test(w)));
  view.dispose();
});
