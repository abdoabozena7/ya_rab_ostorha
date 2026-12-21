import test from "node:test";
import assert from "node:assert/strict";
import { OrthographicCamera, PerspectiveCamera, Scene } from "three";
import {
  PF_TRACE_SCHEMA, PARALLEL_FUTURES_VERSION, PF_RISK_KEYS, validatePlanningTrace,
} from "../src/reinforcement/parallel-futures-contracts.js";
import {
  buildPresentationTimeline, presentationFrameAt, createParallelFuturesDirector,
} from "../src/render/parallel-futures-director.js";
import {
  CITY_CLEAR_CINEMATIC_GRADE, createCinematicPost, evaluateCinematicGradePixel,
} from "../src/render/cinematic-post.js";
import { createParallelFuturesAudio } from "../src/ui/parallel-futures-audio.js";
import { describeParallelFuturesFrame } from "../src/ui/parallel-futures-hud.js";
import { PursuitAudio } from "../src/ui/pursuit-audio.js";

// Synthetic test fixture, not a live engine result. The selected ID and collection order
// intentionally differ from the actual evaluation order.
function fixture(traceId = "test-first-plan") {
  const ego = { x: 8, z: 12, heading: 0, speed: 9 };
  const make = (id, evaluationOrder, verdict, lateral, parentId = null) => ({
    id, parentId, depth: parentId ? 1 : 0, origin: parentId ? "branch" : "coverage",
    status: "evaluated", verdict, evaluationOrder,
    segments: [{ strategyId: id, startS: 0, endS: 2 }],
    evaluation: {
      horizonS: 2, score: 11 - evaluationOrder, cumulativeRisk: .31, cvar90Risk: .42,
      risks: Object.fromEntries(PF_RISK_KEYS.map(k => [k, .1])),
      hardViolations: verdict === "rejected" ? ["collision"] : [],
      rejectionReasons: verdict === "rejected" ? ["vehicle contact"] : [],
      softViolations: [], uncertainty: { label: verdict === "uncertain" ? "highly-uncertain" : "certain" },
    },
    predictedEgo: Array.from({ length: 21 }, (_, i) =>
      ({ t: i / 10, x: ego.x + lateral * i / 20, z: ego.z + i * .8, heading: lateral * .02, speed: 8, segment: 0 })),
    predictedCollision: verdict === "rejected" ? { t: 1.4, x: 7.3, z: 23.2 } : null,
    predictedParticipants: [{ trackId: "test-track", branches: [{ id: "test-crossing", points: [
      { t: 0, x: 10, z: 18 }, { t: 2, x: 5, z: 18 },
    ] }] }],
  });
  return {
    schema: PF_TRACE_SCHEMA, version: PARALLEL_FUTURES_VERSION, traceId,
    tick: 40, tS: 40 / 60, legalSensorOnly: true,
    timing: { planningWallMs: 2.3, modeledLatencyMs: 8, deadlineMs: 16.67 },
    initialState: { ego, participants: [] },
    complexity: { score: .76, level: "complex" },
    budget: { maxFutures: 5, used: { futures: 4 }, stopReason: "voi-converged" },
    selectedId: "branch",
    candidates: [
      make("branch", 2, "selected", -3, "uncertain"),
      make("rejected", 0, "rejected", -1),
      { id: "prefix", parentId: "uncertain", depth: 1, origin: "branch", status: "pruned-prefix",
        verdict: "pruned", pruneReason: "test blocked prefix", segments: [{ strategyId: "test-branch", startS: 0, endS: 2 }] },
      make("uncertain", 1, "uncertain", 6),
      make("accepted", 3, "accepted", 2),
    ],
  };
}

function major(trace, first = false) {
  return { traceId: trace.traceId, tick: trace.tick, kind: first ? "long" : "short",
    reason: first ? "initial-commit" : "strategy-switch", trace };
}

function feed(...majorEvents) {
  return {
    active: true, emergencyId: "test-emergency", tick: 40, fsmState: "CRITICAL_HAZARD",
    developing: true, authority: .7, hazardLevel: .8,
    latestTrace: majorEvents.at(-1)?.trace ?? null, majorEvents,
  };
}

const phaseAt = (timeline, name) => timeline.phases.find(p => p.phase === name);
const longOrder = [
  "slowing", "freezing", "separation", "emergence", "exploration", "verdicts",
  "selection", "dissolve", "reintegration", "restoring",
];

test("long, short and compact timelines have ordered, contiguous beats and truthful display caps", () => {
  const trace = fixture();
  assert.deepEqual(validatePlanningTrace(trace), { ok: true, errors: [] });
  for (const [kind, order, lo, hi] of [
    ["long", longOrder, 7, 9], ["short", longOrder.slice(1), 2.3, 2.8], ["compact", ["compact"], 1.8, 2.2],
  ]) {
    const timeline = buildPresentationTimeline(trace, { kind, maxGhosts: 3 });
    assert.deepEqual(timeline.phases.map(p => p.phase), order);
    assert.ok(timeline.durationS >= lo && timeline.durationS <= hi);
    let end = 0;
    for (const phase of timeline.phases) {
      assert.equal(phase.startS, end);
      assert.ok(phase.endS > end);
      end = phase.endS;
    }
    assert.equal(end, timeline.durationS);
    assert.deepEqual(timeline.candidates.map(c => c.id), ["rejected", "uncertain", trace.selectedId]);
  }
});

test("shuffled candidates emerge in engine order; verdicts, real horizon and winner stay trace-bound", () => {
  const trace = fixture();
  const untouched = structuredClone(trace);
  const timeline = buildPresentationTimeline(trace, { kind: "long" });
  const anotherOrder = { ...trace, candidates: [...trace.candidates].reverse() };
  assert.deepEqual(buildPresentationTimeline(anotherOrder, { kind: "long" }), timeline);
  const scheduled = timeline.candidates;
  assert.deepEqual(scheduled.filter(c => !c.pruneAtS).map(c => c.id), ["rejected", "uncertain", "branch", "accepted"]);
  for (let i = 1; i < scheduled.length; i++) assert.ok(scheduled[i - 1].emergeAtS < scheduled[i].emergeAtS);
  const pruned = scheduled.find(c => c.id === "prefix");
  assert.equal(presentationFrameAt(timeline, trace, pruned.emergeAtS + .12).candidates.find(c => c.id === "prefix").visible, true);
  assert.equal(presentationFrameAt(timeline, trace, pruned.pruneAtS + .20).candidates.find(c => c.id === "prefix").visible, false);

  for (let t = 0; t < timeline.durationS; t += .027) {
    const frame = presentationFrameAt(timeline, trace, t);
    assert.equal(frame.selectedId, t < timeline.selectedRevealS ? null : "branch");
    for (const c of frame.candidates) {
      assert.ok(c.travelT >= 0 && c.travelT <= timeline.horizonS);
      if (c.id === "branch" && !frame.selectedId) assert.equal(c.revealVerdict, false);
    }
  }
  const exploring = presentationFrameAt(timeline, trace, phaseAt(timeline, "exploration").endS - .02);
  assert.ok(exploring.candidates.find(c => c.id === "branch").travelT > 1.95);
  assert.equal(exploring.candidates.find(c => c.id === "rejected").travelT, 1.4);
  const rejected = scheduled.find(c => c.id === "rejected");
  assert.equal(presentationFrameAt(timeline, trace, rejected.revealAtS + .01).candidates[0].showCollision, true);
  assert.equal(presentationFrameAt(timeline, trace, rejected.dissolveAtS + .38).candidates[0].opacity, 0);
  const selecting = presentationFrameAt(timeline, trace, phaseAt(timeline, "selection").endS - .01);
  assert.equal(selecting.selectedId, trace.selectedId);
  assert.equal(selecting.candidates.find(c => c.id === trace.selectedId).opacity, 1);
  assert.deepEqual(trace, untouched);
});

test("live timing eases down, stops, and restores; diagnostics keep sim ticks and wall duration separate", () => {
  const trace = fixture();
  const audioCues = [];
  const director = createParallelFuturesDirector({ audio: { cue: name => audioCues.push(name) } });
  director.observe(feed(), 1000);
  assert.equal(director.phase(), "slowing");
  assert.equal(director.timeScale(1000), 1);
  assert.ok(director.timeScale(1210) > .3 && director.timeScale(1210) < .8);
  assert.ok(Math.abs(director.timeScale(1450) - .3) < 1e-9);
  director.observe({ ...feed(major(trace, true)), tick: 42, latestTrace: fixture("not-the-major") }, 1450);
  assert.equal(director.frame(1450).traceId, trace.traceId);
  assert.equal(director.phase(), "freezing");
  assert.ok(director.timeScale(1575) > 0 && director.timeScale(1575) < .3);
  assert.ok(director.postState(1575).temporalDistortion > 0);
  assert.equal(director.timeScale(1701), 0);
  assert.equal(director.isFrozen(), true);
  assert.equal(director.diagnostics().frozenSinceMs, 1701);
  assert.equal(director.postState(3000).timeFreeze, 1);
  assert.equal(director.postState(3000).temporalDistortion, 0);
  const timeline = buildPresentationTimeline(trace);
  const restoreAt = 1000 + phaseAt(timeline, "restoring").startS * 1000;
  assert.equal(director.timeScale(restoreAt), 0);
  assert.ok(director.timeScale(restoreAt + 350) > .4 && director.timeScale(restoreAt + 350) < .6);
  assert.equal(director.timeScale(1000 + timeline.durationS * 1000 + 1), 1);
  assert.equal(director.isActive(), false);
  assert.equal(director.isFrozen(), false);
  const diag = director.diagnostics();
  assert.deepEqual(diag.phaseHistory.map(p => p.phase), [...longOrder, "idle"]);
  assert.ok(diag.phaseHistory.slice(1).every(p => p.simTick === 42));
  assert.ok(Math.abs(diag.cinematicDurationS - timeline.durationS) < 1e-8);
  assert.deepEqual(trace.timing, { planningWallMs: 2.3, modeledLatencyMs: 8, deadlineMs: 16.67 });
  assert.deepEqual(audioCues.slice(0, 2), ["slow-down", "freeze"]);
  assert.equal(audioCues.at(-1), "restore");
});

test("lead-in times out without a trace and does not repeatedly slow the same developing cue", () => {
  const director = createParallelFuturesDirector();
  director.observe(feed(), 0);
  assert.ok(director.timeScale(2000) < .4);
  assert.ok(director.timeScale(2350) > .3 && director.timeScale(2350) < 1);
  director.observe(feed(), 2600);
  assert.equal(director.timeScale(2600), 1);
  assert.equal(director.isActive(), false);
  director.observe(feed(major(fixture(), true)), 2700);
  assert.equal(director.frame(2700).traceId, "test-first-plan");
});

test("one long cinematic per emergency; later decisions never freeze back-to-back", () => {
  const director = createParallelFuturesDirector({ maxGhosts: 3 });
  const first = major(fixture("first"), true), second = major(fixture("second")), third = major(fixture("third"));
  const fourth = major(fixture("fourth"));
  director.observe(feed(first, second), 0);
  assert.equal(director.frame(1500).traceId, "first");
  assert.equal(director.diagnostics().displayCapped, true);
  assert.equal(director.diagnostics().displayedGhosts, 3);
  assert.equal(director.diagnostics().exploredFutures, 4);
  // Right after the long freeze ends (8150 ms) a replan is still shown, but time keeps running.
  director.observe(feed(first, second), 8400);
  assert.equal(director.frame(8400).traceId, "second");
  assert.equal(director.phase(), "compact");
  assert.equal(director.timeScale(8400), 1);
  // After time has run freely for the rest window, the next decision may freeze briefly again.
  director.observe(feed(first, second, third), 11700);
  assert.equal(director.frame(11700).traceId, "third");
  assert.equal(director.phase(), "freezing");
  director.skip(11950);
  director.observe(feed(first, second, third, fourth), 12500);
  assert.equal(director.frame(12500).traceId, "fourth");
  assert.equal(director.phase(), "compact", "a decision right after an echo does not freeze again");
  assert.equal(director.diagnostics().shortCinematics, 1);
  assert.equal(director.diagnostics().compactEchoes, 2);
  director.observe(feed(first, second, third, fourth), 16000);
  assert.equal(director.isActive(), false, "repeated feed history does not replay");
  director.observe({ ...feed(major(fixture("new-emergency"), true)), emergencyId: "other" }, 16100);
  assert.deepEqual(director.diagnostics().longCinematicsByEmergency, { "test-emergency": 1, other: 1 });
});

test("a queued decision is dropped once the World has moved past its decision tick", () => {
  const director = createParallelFuturesDirector({ maxGhosts: 3 });
  const first = major(fixture("first"), true);
  director.observe(feed(first), 0);
  assert.equal(director.frame(100).traceId, "first");
  const late = { ...major(fixture("late")), tick: 41 };
  director.observe({ ...feed(first, late), tick: 41 }, 7000);
  assert.equal(director.frame(7000).traceId, "first", "the long cinematic is not interrupted by a later decision");
  director.observe({ ...feed(first, late), tick: 80 }, 12000);
  assert.equal(director.isActive(), false, "the late decision would now start from a stale state");
  assert.equal(director.diagnostics().staleEventsDropped, 1);
  const fresh = { ...major(fixture("fresh")), tick: 81 };
  director.observe({ ...feed(first, late, fresh), tick: 82 }, 12100);
  assert.equal(director.frame(12100).traceId, "fresh");
  assert.equal(director.phase(), "freezing");
});

test("the first decision of a new emergency replaces the previous emergency's shot immediately", () => {
  const director = createParallelFuturesDirector();
  director.observe(feed(major(fixture("a"), true)), 0);
  assert.equal(director.frame(3000).traceId, "a");
  director.observe({ ...feed(major(fixture("b"), true)), emergencyId: "next" }, 3100);
  assert.equal(director.frame(3100).traceId, "b");
  assert.deepEqual(director.diagnostics().longCinematicsByEmergency, { "test-emergency": 1, next: 1 });
});

test("the caption reports only revealed verdicts and names each maneuver once", () => {
  const trace = fixture("caption");
  trace.timing.planningWallMs = 12.34;
  const selected = trace.candidates.find(c => c.id === "branch");
  selected.segments = ["react", "commit", "settle"].map((phase, i) => ({
    strategyId: "escape-right", label: `Escape right · ${phase}: steer`, startS: i * .4, endS: i * .4 + .4,
  })).concat([{ strategyId: "brake", label: "Firm brake · react: brake", startS: 1.2, endS: 2 }]);
  const timeline = buildPresentationTimeline(trace, { kind: "long" });
  const early = describeParallelFuturesFrame(presentationFrameAt(timeline, trace, phaseAt(timeline, "exploration").startS), trace);
  assert.equal(early.tally, "1 pruned", "only the early-pruned prefix is announced before the verdict beat");
  assert.equal(early.selected, "");
  const late = describeParallelFuturesFrame(presentationFrameAt(timeline, trace, phaseAt(timeline, "selection").endS - .01), trace);
  assert.match(late.tally, /1 rejected/);
  assert.equal(late.selected, "Chosen: Escape right → Firm brake");
  assert.equal(late.choice, "Escape right → Firm brake");
  assert.equal(late.explored, 4, "the compact count is the trace's explored futures, not a constant");
  assert.equal(late.latencyMs, trace.timing.modeledLatencyMs);
  assert.equal(late.counts.rejected, 1);
  assert.equal(early.choice, "", "nothing is announced as chosen before the selection beat");
  assert.match(late.stats, /^4 futures explored · 1 pruned early · sequences up to 2 maneuvers \(4 phases\)/);
  assert.match(late.timing, /^Sim clock held at 0\.67 s · modelled planning 8\.00 ms of a 16\.7 ms deadline \(measured 12\.3 ms\) · /,
    "modelled planning time is labelled as modelled and shown next to the measured wall time");
});

test("compact major events play a quick visualization without freezing; off ignores the live feed", () => {
  const director = createParallelFuturesDirector();
  director.setMode("compact");
  director.observe(feed(), 100);
  assert.equal(director.isActive(), false);
  const first = major(fixture(), true);
  const second = major(fixture("replacement"));
  director.observe(feed(first), 500);
  for (const t of [500, 700, 1000, 1500]) {
    assert.equal(director.frame(t).phase, "compact");
    assert.equal(director.timeScale(t), 1);
  }
  director.observe(feed(first, second), 1550);
  assert.equal(director.frame(1700).traceId, "replacement");
  assert.equal(director.timeScale(1700), 1);
  director.setMode("off");
  director.observe({ ...feed(major(fixture("off"), true)), emergencyId: "other" }, 1850);
  assert.equal(director.isActive(), false);
  assert.equal(director.timeScale(1900), 1);
});

test("corrupt traces are refused by the timeline, pure frame sampler, live feed and inspector replay", () => {
  const good = fixture();
  const bad = { ...good, selectedId: "rejected" };
  const malformed = { ...good, candidates: [null, ...good.candidates] };
  for (const trace of [bad, malformed, null]) {
    assert.equal(buildPresentationTimeline(trace), null);
    assert.equal(presentationFrameAt(buildPresentationTimeline(good), trace, 3).active, false);
    assert.equal(createParallelFuturesDirector().replay(trace, 0), false);
  }
  const director = createParallelFuturesDirector();
  director.observe({ ...feed(major(bad, true)), developing: false }, 0);
  assert.equal(director.isActive(), false);
  director.observe(feed(major(good, true)), 10);
  assert.equal(director.frame(10).traceId, good.traceId, "a malformed event cannot consume a valid replacement");
});

test("replay freezes the caller throughout presentation and skip, including compact replay", () => {
  for (const kind of ["long", "short", "compact"]) {
    const director = createParallelFuturesDirector();
    director.setMode("off");
    assert.equal(director.replay(fixture(), 1000, { kind }), true);
    assert.equal(director.frame(1000).mode, "replay");
    assert.equal(director.timeScale(1000), 0);
    director.observe({ active: false, tick: 42 }, 1850);
    assert.equal(director.isFrozen(), true);
    assert.equal(director.skip(1850), true);
    assert.equal(director.phase(), "restoring");
    assert.equal(director.timeScale(2000), 0);
    assert.equal(director.frame(2200).active, false);
    assert.equal(director.timeScale(2200), 1, "the inspector owns the pause outside the replay");
    assert.equal(director.diagnostics().skipped, true);
  }
});

test("orbit composes an elevated hero shot, hands back to chase, and respects reduced motion", () => {
  const trace = fixture();
  const ego = { ...trace.initialState.ego, y: 3 };
  const chase = { fov: 62, aspect: 16 / 9, position: { x: 8, y: 10, z: -6 }, lookAt: { x: 8, y: 4, z: 19 } };
  const director = createParallelFuturesDirector();
  director.observe(feed(major(trace, true)), 0);
  const early = director.cameraPose(1500, ego, chase), later = director.cameraPose(4100, ego, chase);
  assert.ok(early.position.y - ego.y >= 4.5 && early.position.y - ego.y <= 6.5);
  assert.ok(Math.abs(early.position.x - later.position.x) > 2);
  assert.ok(Math.hypot(later.position.x - ego.x, later.position.z - ego.z) >= 9);
  assert.ok(later.lookAt.z > ego.z, "the camera looks toward recorded endpoints");
  const before = director.postState(4100);
  assert.ok(before.focusUv.x > 0 && before.focusUv.x < 1 && before.focusUv.y > 0 && before.focusUv.y < 1);
  director.skip(4100);
  assert.deepEqual(director.cameraPose(4100, ego, chase), later, "skip starts from the in-flight camera pose");
  assert.equal(director.postState(4100).timeFreeze, before.timeFreeze);
  const retreat = director.cameraPose(4300, ego, chase);
  assert.ok(retreat.blend > 0 && retreat.blend < later.blend);
  assert.ok(director.timeScale(4300) > 0 && director.timeScale(4300) < 1);
  assert.equal(director.cameraPose(4421, ego, chase), null);
  const reduced = createParallelFuturesDirector({ reducedMotion: true });
  reduced.observe(feed(major(trace, true)), 0);
  assert.equal(reduced.cameraPose(4100, ego, chase), null);
  const state = reduced.postState(4100);
  assert.ok(state.timeFreeze > 0 && state.timeFreeze < before.timeFreeze);
  assert.equal(state.temporalDistortion, 0);
});

test("zero freeze uniforms preserve the pre-change CPU grade exactly; focus protects color and ripple samples space", () => {
  // Captured from the existing CPU reference before the freeze branch was added.
  const baseline = [
    [[.82, .78, .71], [.5, .5], {}, undefined, [.6026166467159357, .5843003686039042, .551940945348464]],
    [[.22, .7, .53], [.08, .82], { timeS: 7.25 }, undefined, [.19250642472721025, .3330188797234494, .28550063743322457]],
    [[.95, .15, .12], [.4, .29], { reducedMotion: true }, CITY_CLEAR_CINEMATIC_GRADE, [.7997613315414034, .16532602996486243, .1415845076093089]],
    [[1, .9, .7], [.98, .02], { timeS: -22.11 }, CITY_CLEAR_CINEMATIC_GRADE, [.660575218903752, .6450325726165015, .5397336871348626]],
  ];
  for (const [rgb, uv, state, config, reference] of baseline) {
    assert.deepEqual(evaluateCinematicGradePixel(rgb, uv, state, config), reference);
    assert.deepEqual(evaluateCinematicGradePixel(rgb, uv, {
      ...state, timeFreeze: 0, temporalDistortion: 0, focusUv: { x: .15, y: .8 },
      sampleScene: () => assert.fail("zero ripple must not resample"),
    }, config), reference);
  }
  const rgb = [.80, .54, .32], uv = [.27, .33];
  const chroma = c => Math.max(...c) - Math.min(...c);
  const normal = evaluateCinematicGradePixel(rgb, uv);
  const focused = evaluateCinematicGradePixel(rgb, uv, { timeFreeze: 1, focusUv: { x: .27, y: .33 } });
  const surround = evaluateCinematicGradePixel(rgb, uv, { timeFreeze: 1, focusUv: { x: .60, y: .68 } });
  assert.ok(chroma(normal) > chroma(focused) && chroma(focused) > chroma(surround));
  const sampled = [];
  assert.notDeepEqual(evaluateCinematicGradePixel(rgb, uv, {
    temporalDistortion: .8, sampleScene: ([u, v]) => {
      sampled.push([u, v]);
      return [rgb[0] + u - uv[0], rgb[1] + v - uv[1], rgb[2] + u - uv[0]];
    },
  }), normal);
  assert.equal(sampled.length, 3);
  assert.ok(sampled[1][0] > uv[0] && sampled[1][0] < sampled[0][0] && sampled[0][0] < sampled[2][0]);
});

test("post publishes only a current valid depth pass and resets freeze state for sensor-clean bypass", () => {
  const renderer = { capabilities: { isWebGL2: true }, getContext() {}, autoClear: true, setRenderTarget() {}, render() {} };
  const post = createCinematicPost(renderer, { depthSource: true, width: 640, height: 360 });
  const scene = new Scene(), camera = new PerspectiveCamera(60, 16 / 9, .15, 850);
  assert.equal(post.getDepthSource(), null);
  post.render(scene, camera, { timeFreeze: .8, temporalDistortion: .4, focusUv: { x: .3, y: .62 } });
  assert.deepEqual(post.getDepthSource(), {
    texture: post.target.depthTexture, near: .15, far: 850, isOrthographic: false, width: 640, height: 360,
  });
  assert.equal(post.uniforms.uTimeFreeze.value, .8);
  assert.equal(post.uniforms.uTemporalDistortion.value, .4);
  assert.deepEqual(post.uniforms.uFreezeFocus.value.toArray(), [.3, .62]);
  post.render(scene, camera, { sensorClean: true, timeFreeze: .8, temporalDistortion: .4 });
  assert.equal(post.getDepthSource(), null);
  assert.equal(post.uniforms.uTimeFreeze.value, 0);
  assert.equal(post.uniforms.uTemporalDistortion.value, 0);
  post.setSize(520, 300, 2);
  assert.equal(post.getDepthSource(), null);
  post.render(scene, new OrthographicCamera(-1, 1, 1, -1, 0, 100));
  const { texture, ...depth } = post.getDepthSource();
  assert.equal(texture, post.target.depthTexture);
  assert.deepEqual(depth, { near: 0, far: 100, isOrthographic: true, width: 1040, height: 600 });
  post.dispose();
  assert.equal(post.getDepthSource(), null);
  const unsupported = createCinematicPost({ ...renderer, capabilities: { isWebGL2: false } }, { depthSource: true });
  unsupported.render(scene, camera);
  assert.equal(unsupported.getDepthSource(), null);
  unsupported.dispose();
});

test("audio calls and cancellation are safe without an unlocked AudioContext", () => {
  for (const pursuit of [undefined, new PursuitAudio()]) {
    const audio = createParallelFuturesAudio(pursuit);
    for (const name of Object.keys(audio.diagnostics().cues)) assert.equal(audio.cue(name, { order: 2 }), false);
    assert.equal(audio.diagnostics().lastCue, null);
    audio.stopAll();
    audio.setEnabled(false);
    assert.equal(audio.diagnostics().enabled, false);
    assert.equal(audio.cue("freeze"), false);
  }
});

test("cues use the pursuit buses and stop only their own sources; mute suppresses scheduling", () => {
  const pursuit = new PursuitAudio();
  const city = pursuit.cityAudio;
  const param = () => ({
    value: 0, setValueAtTime() {}, linearRampToValueAtTime() {}, exponentialRampToValueAtTime() {},
    cancelScheduledValues() {}, cancelAndHoldAtTime() {}, setTargetAtTime() {},
  });
  const nodes = [];
  const node = () => {
    const n = {
      outputs: [], stops: [], connect(out) { this.outputs.push(out); }, disconnect() {},
      start() {}, stop(t) { this.stops.push(t); }, gain: param(), frequency: param(),
    };
    nodes.push(n);
    return n;
  };
  city.context = { state: "running", currentTime: 0, createGain: node,
    createOscillator: node, createBiquadFilter: node, createBufferSource: node };
  city.master = node();
  city.fx = node();
  city.music = node();
  city.assets = { pink: {} };
  city.tone(city.fx, "sine", 0, 110, 110, 1, .1, "other-city-sound");
  const otherHit = [...city.events][0];
  const audio = createParallelFuturesAudio(pursuit);
  assert.equal(audio.cue("freeze"), true);
  assert.equal(audio.cue("emerge", { order: 2 }), true);
  assert.equal(audio.cue("emerge", { order: 3 }), false);
  assert.ok(nodes.some(n => n.outputs.includes(city.music)));
  assert.equal(audio.diagnostics().cues.emerge, 1);
  const drone = [...city.events].find(hit => hit.group === "parallel-futures-drone");
  assert.ok(drone && drone.nodes[0].stops[0] > 10);
  city.context.currentTime = 3;
  assert.equal(audio.cue("restore"), true);
  assert.ok(drone.nodes[0].stops.at(-1) < 3.4 && drone.nodes[1].stops.at(-1) < 3.4);
  audio.stopAll();
  assert.equal(otherHit.cancelled, undefined);
  assert.ok([...city.events].filter(hit => hit !== otherHit).every(hit => hit.cancelled));
  pursuit.muted = true;
  assert.equal(audio.cue("select"), false);
  assert.equal(audio.diagnostics().lastCue, "restore");
});
