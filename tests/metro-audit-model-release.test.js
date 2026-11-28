import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { freezePursuitPolicy } from "../src/rl/pursuit-ppo.js";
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
    a.trace.slice(1).forEach(row => { row.atMs += 800; });
  })), /stale\/mismatched/);
  assert.throws(() => scoreMetroVisionPairs(manifest, mutate(a => {
    a.trace[1].guardWouldBrake = true;
  })), /Invalid physical trace sample/);

  const fakeCredit = scoreMetroVisionPairs(manifest, mutate(a => {
    a.frames[0].truth[0].actorId = "different-person";
  }));
  assert.equal(fakeCredit.pairs[0].cameraFirst.cameraTick, 1);
  assert.equal(fakeCredit.pairs[0].cameraLeadToActualEntryS, null);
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
