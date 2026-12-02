import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { freezePursuitPolicy } from "../src/reinforcement/pursuit-ppo.js";
import {
  admitMetroHoldout, admitMetroReleaseSplit, inspectMetroReleaseReceipt, publicMetroReleaseProfile, runPublicMetroChase,
  scoreMetroReleaseRows,
} from "../tools/evaluate-metro-pursuit.mjs";
import { metroVisionIdentity, scoreMetroVisionPairs } from "../tools/verify-metro-audit-models.mjs";

const hash = bytes => createHash("sha256").update(bytes).digest("hex");
const root = new URL("../", import.meta.url);
const digest = n => String(n).repeat(64);

test("audit #7", async () => {
  const cases = [1, 3, 5].flatMap(level => Array.from({ length: 36 }, (_, i) =>
    ({ level, density: i < 12 ? "dense" : "standard", seed: `fixture-never-held-out-${level}-${i}` })));
  const fakeSplit = { schema: 1, mode: "metro-full-holdout", cases: cases.map((entry, i) =>
    ({ ...entry, seed: `metro-holdout:${i.toString(16).padStart(32, "0")}` })) };
  assert.equal(admitMetroHoldout(fakeSplit).length, 108);
  const fakeManifest = Buffer.from(JSON.stringify(fakeSplit));
  const fakeCustody = Buffer.from(JSON.stringify({ sha256: { manifest: hash(fakeManifest) } }));
  assert.throws(() => admitMetroReleaseSplit(fakeManifest, fakeCustody), /independently frozen/);
  assert.throws(() => admitMetroReleaseSplit(), /independently frozen/);

  const profile = await publicMetroReleaseProfile(), population = profile.population;
  const hitCutoffs = { candidate: { 1: 7, 3: 22, 5: 11 },
    incumbent: { 1: 8, 3: 17, 5: 9 }, plannerOnly: { 1: 8, 3: 15, 5: 10 } };
  const rows = cases.flatMap((entry, i) => Object.entries(hitCutoffs).map(([arm, byLevel]) => {
    const qualified = (i % 36) < byLevel[entry.level];
    return { ...entry, arm, metrics: { seed: entry.seed, ticks: 111, decisions: 19, distanceM: 44,
      phase: qualified ? "escaped" : "timeout", pursuitQualified: qualified,
      digest: digest("a"), initialSha256: digest(i % 10), collisions: 0, pedestrianImpacts: 0,
      nearMisses: 0, ambientCollisions: 0, ambientPedestrianImpacts: 0,
      population: { initial: population, last: population, retained: true } } };
  }));
  const score = scoreMetroReleaseRows(cases, rows, population);
  assert.equal(score.thresholdsMet, true);
  assert.deepEqual(score.cleanCounts, { candidate: 40, incumbent: 34, plannerOnly: 33 });
  assert.equal(score.cleanGain, 6 / 108);

  const oneMoreContact = structuredClone(rows);
  oneMoreContact[0].metrics.collisions = 1;
  assert.equal(scoreMetroReleaseRows(cases, oneMoreContact, population).collisionFreeGainMet, false);
  const unqualified = structuredClone(rows);
  unqualified.find(row => row.level === 3 && row.arm === "candidate").metrics.pursuitQualified = false;
  assert.equal(scoreMetroReleaseRows(cases, unqualified, population).escapeThresholdsMet, false);
  const level5Miss = structuredClone(rows);
  level5Miss.find(row => row.level === 5 && row.arm === "candidate").metrics.pursuitQualified = false;
  assert.equal(scoreMetroReleaseRows(cases, level5Miss, population).escapeThresholdsMet, false);
  assert.throws(() => scoreMetroReleaseRows(cases, rows.slice(1), population), /missing paired/);
  const unmatched = structuredClone(rows);
  unmatched[1].metrics.initialSha256 = digest("b");
  assert.throws(() => scoreMetroReleaseRows(cases, unmatched, population), /same opening/);

  const context = { source: { sha256: digest("a") }, candidate: { sha256: digest("b") },
    incumbent: { sha256: digest("c") }, profile };
  const episodeBytes = Buffer.from(rows.map(row => JSON.stringify(row) + "\n").join(""));
  const fixture = { schema: "metro-v5-chase-release-v1", sourceStable: true,
    context, episodesSha256: hash(episodeBytes), score };
  assert.equal(inspectMetroReleaseReceipt(fixture, episodeBytes, context, cases).thresholdsMet, true);
  assert.throws(() => inspectMetroReleaseReceipt({ ...fixture, sourceStable: false }, episodeBytes, context, cases), /stale/);
  assert.throws(() => inspectMetroReleaseReceipt(fixture, episodeBytes, {
    ...context, candidate: { sha256: digest("e") },
  }, cases), /stale/);
  assert.throws(() => inspectMetroReleaseReceipt(fixture, episodeBytes, {
    ...context, profile: { ...profile, vehicle: "jetour-t2" },
  }, cases), /stale/);
  assert.throws(() => inspectMetroReleaseReceipt(fixture, Buffer.concat([episodeBytes, Buffer.from("\n")]), context, cases),
    /episode bytes/);
  const worseBytes = Buffer.from(oneMoreContact.map(row => JSON.stringify(row) + "\n").join(""));
  assert.throws(() => inspectMetroReleaseReceipt({ ...fixture, episodesSha256: hash(worseBytes) }, worseBytes, context, cases),
    /recomputed paired score/);

  const incumbent = freezePursuitPolicy(JSON.parse(await readFile(new URL("public/threejs/pako-chase-ppo.json", root))));
  const entry = { level: 3, seed: "metro-audit-dev-smoke" };
  const actual = [incumbent, null].map(policy => runPublicMetroChase(entry, profile, policy, .1));
  assert.equal(actual[0].initialSha256, actual[1].initialSha256);
  for (const episode of actual) {
    assert.equal(episode.ticks, 6);
    assert.ok(episode.decisions > 0 && episode.population.retained);
    assert.deepEqual(episode.population.last, { traffic: 128, pedestrians: 280 });
  }
});

function fixtureVision() {
  const stimulusSha256 = digest("a");
  const trial = { id: "fixture-left", seed: "fixture-not-a-holdout", kind: "cross-left",
    population: "public", stimulusSha256, sampleTicks: [0, 1], durationTicks: 4 };
  const trace = (arm, i) => ({
    tick: i, atMs: i * 50, targetInLane: i >= 3, speedMps: i <= (arm === "camera" ? 1 : 2) ? 5 : 4.5,
    bumperClearanceM: i === 4 ? (arm === "camera" ? 4 : 3) : 5,
    appliedBrake: i === (arm === "camera" ? 1 : 2) ? .8 : 0,
    guardWouldBrake: arm === "guard" && i === 2,
    source: i === (arm === "camera" ? 1 : 2) ? arm : "none",
    ...(arm === "camera" && i === 1 ? { streamId: "fixture", frameId: 1, boxIndex: 0 } : {}),
  });
  const [camera, sensors] = ["camera", "guard"].map(arm => ({
    openingSha256: digest("b"), stimulusSha256, population: { traffic: 128, pedestrians: 280 },
    targetId: "person-control", trace: Array.from({ length: 5 }, (_, i) => trace(arm, i)),
  }));
  const person = { label: "person", actorId: "person-control", box: [80, 95, 102, 150] };
  const frames = [0, 1].map(tick => ({
    tick, streamId: "fixture", frameId: tick + 1, capturedMs: tick * 50, jpegSha256: digest(tick),
    truth: [person], results: {},
  }));
  const result = ({ streamId, frameId, jpegSha256, capturedMs }, ms, detections) =>
    ({ streamId, frameId, jpegSha256, publishedMs: capturedMs + ms, detections });
  const hit = { label: "person", box: person.box, confidence: .9 };
  frames[0].results = {
    selected: result(frames[0], 24, [hit, { ...hit, confidence: .5 }]),
    comparison: null,
  };
  frames[1].results = { selected: null, comparison: result(frames[1], 52, [hit]) };
  camera.frames = frames;
  return {
    manifest: { schema: "metro-vision-frozen-v1", origin: "synthetic", cases: [trial] },
    recording: { schema: "metro-vision-pairs-v1", origin: "synthetic", cases: [
      { id: trial.id, seed: trial.seed, arms: { "camera-first": camera, "sensors-only": sensors } },
    ] },
  };
}

function bindCameraBrake(row, frame, label, reason) {
  Object.assign(row, { source: label === "vehicle" ? "camera-vehicle" : "camera", streamId: frame.streamId,
    frameId: frame.frameId, boxIndex: 0, productionSource: "camera-pixels", visualAvailable: true,
    visualAgeMs: 0, visualReason: reason, evidenceTrackId: "exact-track",
    cameraSupport: { status: "fresh", trackLabel: label, trackId: "exact-track", streamId: frame.streamId,
      frameId: frame.frameId, boxIndex: 0, box: [...frame.results.selected.detections[0].box] } });
}

function targetMask(frame, actorId, A, V, status = "visible") {
  frame.labelDiagnostics = { imageTruth: { actorId, A, V, status,
    box: V ? frame.truth.find(row => row.actorId === actorId)?.box : null } };
  if (!V) frame.truth = frame.truth.filter(row => row.actorId !== actorId);
}

function fixtureStaleVision() {
  const { manifest, recording } = fixtureVision();
  const trial = manifest.cases[0], { "camera-first": camera, "sensors-only": baseline } = recording.cases[0].arms;
  Object.assign(trial, { kind: "stale", durationTicks: 134, sampleTicks: [0, 84, 96, 132],
    cameraDelivery: { mode: "stale", delayTicks: 0, lastDeliveryTick: 84, firstScoredStaleTick: 132 } });
  const person = camera.frames[0].truth[0];
  camera.frames = trial.sampleTicks.map((tick, i) => ({ tick, frameId: i + 1, streamId: "fixture-stale",
    capturedMs: tick * 20, jpegSha256: digest(i), truth: [person], results: { selected: null, comparison: null } }));
  const fresh = camera.frames[1], { streamId, frameId, jpegSha256 } = fresh;
  fresh.results.selected = { streamId, frameId, jpegSha256, publishedMs: fresh.capturedMs + 10,
    detections: [{ label: "person", confidence: .9, box: person.box }] };
  for (const [arm, controlled] of [[camera, true], [baseline, false]]) {
    arm.trace = Array.from({ length: 135 }, (_, tick) => ({ tick, atMs: tick * 20 + 15,
      speedMps: !controlled || tick <= 84 ? 5 : tick < 121 ? 4.5 : 0,
      x: controlled ? Math.min(tick, 121) : tick, z: 5, targetInLane: tick >= 130, bumperClearanceM: 4,
      appliedBrake: 0, guardWouldBrake: false, source: "none" }));
  }
  bindCameraBrake(camera.trace[84], fresh, "person", "observed-person-crossing-conflict");
  Object.assign(camera.trace[84], { appliedBrake: 1, visualStatus: "ready", visualFrameId: frameId, visualStreamId: streamId });
  Object.assign(camera.trace[132], { source: "unavailable-hold", visualCapMps: 0, finalMps: 0,
    visualAvailable: false, visualStatus: "stale", productionSource: "camera-pixels", visualFrameId: frameId,
    visualStreamId: streamId, requestedMps: 5, behaviorMps: 5, independentGuard: { capMps: 5 }, streamId, frameId });
  return { manifest, recording, camera, fresh };
}

test("audit #38", () => {
  const { manifest, recording } = fixtureVision();
  const result = scoreMetroVisionPairs(manifest, recording);
  assert.equal(result.eligibleRenderedEvidence, false);
  assert.equal(result.status, "SYNTHETIC_ONLY");
  assert.deepEqual(result.detector.selected.classes.person,
    { tp: 1, fp: 1, fn: 1, precision: .5, recall: .5, falsePositivesPerFrame: .5 });
  assert.equal(result.detector.selected.endToEndP95Ms, 24);
  assert.equal(result.detector.comparison.endToEndP95Ms, 52);
  assert.equal(result.detector.comparison.undeliveredFrames, 1);
  assert.equal(result.pairs[0].cameraLeadToActualEntryS, 2 / 60);
  assert.equal(result.pairs[0].cameraLeadVsBaselineGuardS, 1 / 60);
  assert.equal(result.pairs[0].clearanceDeltaM, 1);

  const mutate = fn => {
    const copy = structuredClone(recording), arms = copy.cases[0].arms;
    fn(arms["camera-first"], arms["sensors-only"]);
    return copy;
  };
  assert.throws(() => scoreMetroVisionPairs(manifest, mutate((a, b) => { b.openingSha256 = digest("f"); })), /same|share/);
  assert.throws(() => scoreMetroVisionPairs(manifest, mutate((a, b) => {
    b.trace.forEach(row => { row.targetInLane = false; });
  })), /Actual lane entry/);
  assert.throws(() => scoreMetroVisionPairs(manifest, mutate(a => {
    a.frames[1].results.comparison.jpegSha256 = digest("b");
  })), /exact rendered frame/);
  assert.throws(() => scoreMetroVisionPairs(manifest, mutate(a => {
    a.trace.slice(1).forEach(row => { row.atMs += 700; }); // Exactly 750 ms at the brake.
  })), /stale\/mismatched/);
  assert.throws(() => scoreMetroVisionPairs(manifest, mutate(a => {
    a.trace[1].guardWouldBrake = true;
  })), /Invalid physical trace sample/);

  const fakeCredit = scoreMetroVisionPairs(manifest, mutate(a => {
    a.frames[0].truth[0].actorId = "different-person";
  }));
  assert.equal(fakeCredit.pairs[0].cameraFirst.cameraTick, 1);
  assert.equal(fakeCredit.pairs[0].cameraLeadToActualEntryS, null);

  const maskThreshold = (A, V) => scoreMetroVisionPairs(manifest, mutate(arm => {
    targetMask(arm.frames[0], arm.targetId, A, V);
  })).pairs[0];
  const visible = maskThreshold(64, 16);
  assert.equal(visible.cameraLeadToActualEntryS, 2 / 60);
  assert.deepEqual(visible.targetVisible.visibility, { eligible: 1, occluded: 0, outOfFrame: 0,
    belowVisibilityThreshold: 0, unsupported: 0, absent: 0, missingWitness: 1 });
  assert.deepEqual(visible.targetVisible.selected, { matched: 1, missed: 0, missingResult: 0, lateResult: 0 });
  assert.deepEqual(visible.targetVisible.comparison, { matched: 0, missed: 1, missingResult: 1, lateResult: 0 });
  for (const [A, V] of [[64, 15], [65, 16]]) {
    const below = maskThreshold(A, V);
    assert.equal(below.targetVisible.visibility.belowVisibilityThreshold, 1);
    assert.equal(below.cameraFirst.cameraTick, 1);
    assert.equal(below.cameraLeadToActualEntryS, null);
  }
  const obscured = scoreMetroVisionPairs(manifest, mutate(arm => {
    targetMask(arm.frames[0], arm.targetId, 64, 0, "occluded");
    targetMask(arm.frames[1], arm.targetId, 0, 0, "out-of-frame");
  })).pairs[0];
  assert.equal(obscured.targetVisible.visibility.occluded, 1);
  assert.equal(obscured.targetVisible.visibility.outOfFrame, 1);
  assert.equal(obscured.targetVisible.visibility.eligible, 0);

  const withheldManifest = structuredClone(manifest);
  Object.assign(withheldManifest.cases[0], { kind: "missing", sampleTicks: [], withheldSampleTicks: [0, 1] });
  const withheld = mutate(arm => {
    arm.trace[1].source = "unavailable-hold";
    arm.withheldFrames = arm.frames;
    arm.frames = [];
    for (const frame of arm.withheldFrames) {
      frame.results = { selected: null, comparison: null };
      targetMask(frame, arm.targetId, 64, 16);
    }
  });
  const missing = scoreMetroVisionPairs(withheldManifest, withheld);
  assert.equal(missing.detector.selected.frames, 0);
  assert.equal(missing.pairs[0].targetVisible.visibility.eligible, 2);
  assert.equal(missing.pairs[0].targetVisible.selected.missingResult, 2);
  assert.equal(missing.pairs[0].targetVisible.selected.missed, 2);

  const vehicle = mutate(a => {
    a.frames[0].results.selected.detections[0].label = "vehicle";
    bindCameraBrake(a.trace[1], a.frames[0], "vehicle", "observed-vehicle-view-caution");
  });
  const vehiclePair = scoreMetroVisionPairs(manifest, vehicle).pairs[0];
  assert.equal(vehiclePair.cameraFirst.vehicleCameraBrakeTicks, 1);
  assert.equal(vehiclePair.cameraFirst.vehicleCameraTick, 1);
  assert.equal(vehiclePair.cameraFirst.cameraTick, null);
  assert.equal(vehiclePair.cameraLeadToActualEntryS, null);
  for (const wrongClass of [
    arm => { arm.trace[1].source = "camera"; },
    arm => { arm.trace[1].cameraSupport.trackLabel = "person"; },
    arm => { arm.frames[0].results.selected.detections[0].label = "person"; },
  ]) {
    const invalid = structuredClone(vehicle);
    wrongClass(invalid.cases[0].arms["camera-first"]);
    assert.throws(() => scoreMetroVisionPairs(manifest, invalid), /wrong detector\/track class/);
  }

  const control = fixtureStaleVision();
  const stalePair = scoreMetroVisionPairs(control.manifest, control.recording).pairs[0];
  assert.deepEqual(stalePair.cameraFirst.stalePrefix,
    { personBrakeTicks: 1, vehicleBrakeTicks: 0, firstPersonSlowTick: 84, firstVehicleSlowTick: null });
  assert.deepEqual(stalePair.cameraFirst.staleHold, { tick: 132, frameId: 2, kind: "maintained-stop" });
  assert.equal(stalePair.cameraFirst.cameraTick, null);
  assert.equal(stalePair.cameraLeadToActualEntryS, null);
  assert.equal(stalePair.cameraLeadVsBaselineGuardS, null);

  const wrongWindow = structuredClone(control.manifest);
  wrongWindow.cases[0].cameraDelivery.firstScoredStaleTick++;
  assert.throws(() => scoreMetroVisionPairs(wrongWindow, control.recording), /manifest-bound stale/);
  for (const tick of [132, 133]) {
    const lateCredit = fixtureStaleVision();
    bindCameraBrake(lateCredit.camera.trace[tick], lateCredit.fresh, "person", "observed-person-crossing-conflict");
    lateCredit.camera.trace[tick].appliedBrake = 1;
    assert.throws(() => scoreMetroVisionPairs(lateCredit.manifest, lateCredit.recording), /at or after.*cutoff/);
  }
  for (const model of ["selected", "comparison"]) {
    const deliveredLate = fixtureStaleVision();
    const frame = deliveredLate.camera.frames[2];
    frame.results[model] = { ...deliveredLate.fresh.results.selected, frameId: frame.frameId,
      jpegSha256: frame.jpegSha256, publishedMs: frame.capturedMs + 10 };
    assert.throws(() => scoreMetroVisionPairs(deliveredLate.manifest, deliveredLate.recording), /delivery cutoff/);
  }
  for (const forgedHold of [
    trace => { trace[133].x += .05; },
    trace => { trace[133].speedMps = .5; },
    trace => { trace[132].requestedMps = 0; },
    trace => { trace[132].independentGuard.capMps = 0; },
    trace => { delete trace[132].frameId; },
    trace => { delete trace[84].visualStatus; },
  ]) {
    const invalid = fixtureStaleVision();
    forgedHold(invalid.camera.trace);
    assert.throws(() => scoreMetroVisionPairs(invalid.manifest, invalid.recording), /did not exhibit a camera-unavailable hold/);
  }
  const stillBraking = fixtureStaleVision();
  Object.assign(stillBraking.camera.trace[132], { appliedBrake: 1, speedMps: 1 });
  stillBraking.camera.trace[133].speedMps = .8;
  assert.equal(scoreMetroVisionPairs(stillBraking.manifest, stillBraking.recording).pairs[0].cameraFirst.staleHold.kind,
    "applied-brake");

  const blocked = spawnSync(process.execPath, [fileURLToPath(new URL("tools/verify-metro-audit-models.mjs", root))],
    { encoding: "utf8", timeout: 15_000 });
  assert.equal(blocked.status, 2, blocked.stderr);
  assert.equal(JSON.parse(blocked.stdout).status, "BLOCKED");
  assert.equal(JSON.parse(blocked.stdout).metrics, null);
});

test("audit #39", async () => {
  const [vision, release, weight, bundled] = await Promise.all([
    metroVisionIdentity(), publicMetroReleaseProfile(),
    readFile(new URL(".cache/models/cv/yolox_tiny.onnx", root)),
    readFile(new URL("public/threejs/pako-chase-ppo.json", root)),
  ]);
  assert.equal(vision.models.selected.weightsSha256, hash(weight));
  assert.equal(vision.profile.vehicle, release.vehicle);
  assert.deepEqual(vision.profile.publicPopulation, release.population);
  const { verified } = JSON.parse(await readFile(new URL("config/pako-release-policies.json", root)));
  const incumbent = verified.find(row => row.sha256 === hash(bundled));
  assert.equal(incumbent?.observation, freezePursuitPolicy(JSON.parse(bundled)).observation);
});
