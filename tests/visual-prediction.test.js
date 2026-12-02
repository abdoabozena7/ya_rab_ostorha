import test from "node:test";
import assert from "node:assert/strict";
import * as THREE from "three";
import {
  LEGACY_VISUAL_TRACKER_VERSION, VisualCrossingPredictor, decideVisualBrake,
} from "../src/computer_vision/visual-prediction.js";
import { decideDistrictVisualSpeed } from "../src/computer_vision/visual-speed-policy.js";
import { integrateVehicle } from "../src/core/vehicle.js";

// These are independent geometric fixtures, not detector/model acceptance.
const STREAM = "unit-camera-stream";
const near = (a, b, epsilon = 1e-7) =>
  assert.ok(Math.abs(a - b) <= epsilon, `${a} differs from ${b}`);
const egoAt = (t = 0, speed = 4.5) => ({
  x: 0, z: -22 + speed * t, headingRad: 0, speedMps: speed, lengthM: 4.2, widthM: 1.85,
});
function cameraAt(ego) {
  return {
    width: 640, height: 360, fovYDeg: 76,
    position: {
      x: ego.x + Math.sin(ego.headingRad) * 0.72,
      y: 1.58, z: ego.z + Math.cos(ego.headingRad) * 0.72,
    },
    headingRad: ego.headingRad, groundY: 0.12,
  };
}
function physicalBox(position, camera) {
  const dx = position.x - camera.position.x, dz = position.z - camera.position.z;
  const depth = dx * Math.sin(camera.headingRad) + dz * Math.cos(camera.headingRad);
  const imageRight = -dx * Math.cos(camera.headingRad) + dz * Math.sin(camera.headingRad);
  const f = camera.height / (2 * Math.tan(camera.fovYDeg * Math.PI / 360));
  const u = camera.width / 2 + f * imageRight / depth;
  const foot = camera.height / 2 + f * (camera.position.y - camera.groundY) / depth;
  return [u - f * 0.25 / depth, foot - f * 1.72 / depth, u + f * 0.25 / depth, foot];
}
function frame(t, frameId, positions, ego = egoAt(t), label = "person") {
  const camera = cameraAt(ego);
  return {
    streamId: STREAM, frameId, simulationTimeS: t, camera, ego,
    width: 640, height: 360, latencyMs: 42,
    model: {
      id: "unit-physical-box-fixture", method: "synthetic-geometry",
      provider: "unit-only", weightsSha256: null,
    },
    status: "ready",
    detections: positions.map((position) => ({
      box: physicalBox(position, camera), label, confidence: 0.98,
    })),
  };
}
function predictor(trackerVersion) {
  const p = new VisualCrossingPredictor({ trackerVersion });
  p.reset(STREAM);
  return p;
}
function sequence(positionAt, { count = 9, step = 0.1, label = "person", speed = 4.5 } = {}) {
  const p = predictor();
  let state;
  for (let i = 0; i < count; i++) {
    const t = i * step;
    p.observe(frame(t, i, [positionAt(t)], egoAt(t, speed), label));
    state = p.snapshot(t, egoAt(t, speed));
  }
  return { p, state };
}
function assertFinite(value) {
  if (typeof value === "number") assert.ok(Number.isFinite(value));
  else if (value && typeof value === "object") Object.values(value).forEach(assertFinite);
}

test("audit #8: crossing the centerline is not clearance before ego arrival", (t) => {
  const nowS = 0.3, speedMps = 8, arrivalS = 0.59, clearanceS = 1.02;
  const ego = { ...egoAt(nowS, speedMps), z: 0 };
  const laneHalf = ego.widthM / 2 + 0.35;
  const sample = (times, { lateralM = laneHalf - clearanceS, forwardM = arrivalS * speedMps,
    trackerVersion } = {}) => {
    const p = predictor(trackerVersion);
    times.forEach((timeS, i) => p.observe(frame(timeS, i,
      [{ x: lateralM + timeS - nowS, z: forwardM }],
      { ...ego, z: (timeS - nowS) * speedMps })));
    return p.snapshot(nowS, ego);
  };
  const supported = sample([0, 0.1, 0.2, nowS]);
  const twoPoints = sample([0.1, nowS]);
  const passed = sample([0, 0.1, 0.2, nowS], { lateralM: 1.8 });
  const late = sample([0, 0.1, 0.2, nowS], { forwardM: 16 });
  const archived = sample([0, 0.1, 0.2, nowS], { trackerVersion: LEGACY_VISUAL_TRACKER_VERSION });
  const choose = (visual, cityLead, trackerVersion) => decideDistrictVisualSpeed({
    visual, ego, nowS, requestedSpeedMps: speedMps, visionRequired: true, cityLead, trackerVersion,
  });
  const track = supported.tracks[0], forecast = supported.forecasts[0];
  assert.ok(track.position.x > 0 && track.velocity.x > 0);
  near(track.position.z / speedMps, arrivalS);
  near((laneHalf - track.position.x) / track.velocity.x, clearanceS);
  t.diagnostic(JSON.stringify({ arrivalS, clearanceS, forecast: forecast.reason,
    qualified: choose(supported, true).state, twoPoints: choose(twoPoints, true).state,
    passed: choose(passed, true).state, late: choose(late, true).state }));
  assert.equal(supported.decision.brake, true);
  assert.equal(forecast.crossingTimeS, 0);
  assert.ok(forecast.lateralOccupancyS[0] === 0 && forecast.lateralOccupancyS[1] > arrivalS);
  assert.equal(twoPoints.decision.brake, false, "two points cannot qualify a hard stop");
  assert.equal(archived.decision.reason, "moving-away-from-lane");
  for (const cityLead of [false, true]) {
    assert.equal(choose(supported, cityLead).state, "stop");
    assert.equal(choose(archived, cityLead, LEGACY_VISUAL_TRACKER_VERSION).state, "clear");
    const slow = choose(twoPoints, cityLead);
    assert.equal(slow.state, "slow");
    assert.ok(slow.targetSpeedMps > 0 && slow.targetSpeedMps < speedMps);
    for (const clear of [passed, late]) {
      assert.equal(clear.decision.brake, false);
      assert.equal(choose(clear, cityLead).state, "clear");
      assert.equal(choose(clear, cityLead).targetSpeedMps, null);
    }
  }
});

test("audit #9: 24 tracked vehicles cannot starve a fresh 0.98 crossing person", (t) => {
  const p = predictor(), archived = predictor(LEGACY_VISUAL_TRACKER_VERSION);
  const traffic = Array.from({ length: 24 }, (_, i) =>
    ({ x: i % 2 ? 2 : -2, z: 2 + Math.floor(i / 2) * 2 }));
  let state, firstTrackId, nearbyVehicleId;
  for (let i = 0; i <= 3; i++) {
    const nowS = i / 10, ego = egoAt(nowS);
    const result = frame(nowS, i, i % 2 ? [...traffic].reverse() : traffic, ego, "vehicle");
    result.detections.forEach((detection) => { detection.confidence = 0.99; });
    if (i > 0) result.detections.push(
      { label: "person", confidence: 0.54, box: physicalBox({ x: -0.5, z: 0 }, result.camera) },
      { label: "person", confidence: 0.98, box: physicalBox({ x: -4.8 + 0.9 * nowS, z: 0 }, result.camera) },
    );
    p.observe(result);
    archived.observe(result);
    state = p.snapshot(nowS, ego);
    assert.equal(state.detections, i ? 26 : 24);
    assert.equal(state.projectedDetections, state.detections);
    assert.equal(state.tracks.length, 24);
    if (i === 0) nearbyVehicleId = state.tracks[0].id;
    if (i === 1) firstTrackId = state.tracks.find((track) => track.label === "person")?.id;
  }
  const people = state.tracks.filter((track) => track.label === "person");
  t.diagnostic(JSON.stringify({ detections: state.detections, tracks: state.tracks.length,
    people: people.length, history: people[0]?.history.map(({ frameId }) => frameId),
    brake: state.decision.brake }));
  assert.equal(people.length, 1, "weak boxes cannot displace or masquerade as the measured person");
  const [person] = people;
  assert.equal(person.id, firstTrackId);
  assert.equal(person.confidence, 0.98);
  assert.deepEqual(person.history.map(({ frameId }) => frameId), [1, 2, 3]);
  assert.equal(state.tracks.find((track) => track.id === nearbyVehicleId)?.observations, 4,
    "make room without discarding the history of the relevant nearby vehicle");
  assert.equal(state.decision.brake, true);
  assert.equal(state.decision.trackId, person.id);
  assert.ok(archived.snapshot(0.3, egoAt(0.3)).tracks.every((track) => track.label === "vehicle"),
    "version 1 must replay the original saturated admission");
});

test("audit #11: physical camera pose matches Three and unsupported geometry preserves only raw evidence", (t) => {
  const pixelErrors = [];
  for (const [headingRad, pitchRad, rollRad] of [
    [0.63, -0.19, 0.25], [Math.PI / 2, 0.18, -0.23], [-0.4, undefined, -0.42], [0.2, 0.21],
  ]) {
    const p = predictor(), ego = { ...egoAt(), headingRad };
    const result = frame(0, 0, [], ego);
    const camera = result.camera;
    if (pitchRad !== undefined) camera.pitchRad = pitchRad;
    if (rollRad !== undefined) camera.rollRad = rollRad;
    if (pitchRad < 0) camera.geometrySupported = true;
    camera.groundY = 3.12;
    camera.position.y += 3;
    const view = new THREE.PerspectiveCamera(camera.fovYDeg, camera.width / camera.height, 0.1, 250);
    view.position.set(camera.position.x, camera.position.y, camera.position.z);
    const forward = new THREE.Vector3(Math.sin(headingRad), Math.tan(pitchRad ?? 0), Math.cos(headingRad));
    view.lookAt(view.position.clone().add(forward));
    view.rotateOnAxis(new THREE.Vector3(0, 0, -1), rollRad ?? 0);
    view.updateMatrixWorld(true);
    const right = new THREE.Vector3().crossVectors(forward, view.up).normalize();
    const target = view.position.clone().addScaledVector(forward, 16).addScaledVector(right, 3.2);
    target.y = camera.groundY;
    const pixels = (point) => {
      const { x, y } = point.clone().project(view);
      return [(x + 1) * camera.width / 2, (1 - y) * camera.height / 2];
    };
    const [u, v] = pixels(target);
    if (pitchRad < 0) assert.ok(v < camera.height / 2, "below the tilted horizon need not mean below the image midline");
    result.detections.push({ box: [u - 4, v - 20, u + 4, v], label: "person", confidence: 0.98 });
    p.observe(result);
    const [track] = p.snapshot(0, ego).tracks;
    const [u2, v2] = pixels(new THREE.Vector3(track.position.x, camera.groundY, track.position.z));
    const pixelError = Math.hypot(u - u2, v - v2);
    pixelErrors.push(pixelError);
    assert.ok(pixelError <= 1, `independent reprojection error: ${pixelError}px`);
    assertFinite(track.positionCovarianceM2);
  }
  const personAt = (timeS) => ({ x: -4.8 + 0.9 * timeS, z: 0 });
  const { p, state: before } = sequence(personAt, { count: 3 });
  assert.equal(before.decision.brake, true);
  const unsupported = frame(0.3, 3, [personAt(0.3)]);
  Object.assign(unsupported.camera, { pitchRad: 0.1, rollRad: -0.05, geometrySupported: false });
  unsupported.camera.position.y = unsupported.camera.groundY;
  assert.throws(() => predictor().observe({ ...unsupported,
    camera: { ...unsupported.camera, geometrySupported: true } }), /height above ground/);
  const original = structuredClone(unsupported);
  const receipt = p.observe(unsupported), raw = p.snapshot(0.3, unsupported.ego);
  assert.deepEqual(unsupported, original);
  assert.equal(receipt.accepted, true);
  assert.equal(raw.available, true, "raw pixels/model evidence are still fresh");
  assert.equal(raw.frameId, 3);
  assert.equal(raw.model.id, unsupported.model.id);
  assert.equal(raw.detections, 1);
  assert.equal(raw.projectedDetections, 0);
  assert.equal(raw.unprojectableDetections, 1);
  assert.deepEqual(raw.tracks, []);
  assert.deepEqual(raw.forecasts, []);
  assert.equal(raw.decision.available, false);
  assert.equal(raw.decision.brake, false);
  const input = {
    visual: raw, ego: unsupported.ego, nowS: 0.3, requestedSpeedMps: 4.5, visionRequired: true,
  };
  const degraded = decideDistrictVisualSpeed(input);
  assert.equal(degraded.state, "unavailable");
  assert.equal(degraded.available, false);
  assert.equal(degraded.reason, "camera-geometry-unsupported");
  assert.equal(degraded.targetSpeedMps, 0, "required vision uses a degraded cap, not an observed stop or clear");
  assert.equal(decideDistrictVisualSpeed({ ...input, visionRequired: false }).targetSpeedMps, null);
  let previousState = degraded.nextState;
  for (const i of [4, 5]) {
    const nowS = i / 10, ego = egoAt(nowS);
    p.observe(frame(nowS, i, [personAt(nowS)], ego));
    const recovered = p.snapshot(nowS, ego), [track] = recovered.tracks;
    assert.notEqual(track.id, before.tracks[0].id);
    assert.deepEqual(track.history.map(({ frameId }) => frameId), i === 4 ? [4] : [4, 5]);
    assert.equal(track.stopEpisode, null);
    assert.equal(recovered.decision.brake, false);
    const policy = decideDistrictVisualSpeed({
      visual: recovered, ego, nowS, requestedSpeedMps: 4.5, visionRequired: true, previousState,
    });
    assert.equal(policy.available, i === 5, "invalid geometry cannot count as a recovery frame");
    previousState = policy.nextState;
  }
  for (const [key, value] of [["pitchRad", NaN], ["rollRad", null], ["geometrySupported", "false"]]) {
    const malformed = frame(0, 0, []);
    malformed.camera[key] = value;
    assert.throws(() => predictor().observe(malformed), new RegExp(key));
  }
  t.diagnostic(JSON.stringify({ pixelErrors, rawDetections: raw.detections, projected: raw.projectedDetections,
    requiredVision: degraded.state, targetSpeedMps: degraded.targetSpeedMps }));
});

test("no observation, reset and no projected track never claim an available crossing decision", () => {
  const p = predictor();
  assert.equal(p.snapshot(0, egoAt()).decision.available, false);
  p.observe(frame(0, 0, []));
  const empty = p.snapshot(0, egoAt());
  assert.equal(empty.available, true, "an actual empty frame is still a received camera frame");
  assert.equal(empty.decision.available, false, "no track is not proof of a clear road");
  assert.equal(empty.decision.brake, false);
  p.reset("other-stream");
  const reset = p.snapshot(0, egoAt());
  assert.equal(reset.frameId, null);
  assert.equal(reset.model, null);
  assert.deepEqual(reset.tracks, []);
  assert.equal(reset.available, false);
});

for (const headingRad of [0, Math.PI / 2, 0.63]) {
test(`bottom-center inversion agrees with actual Three.js lookAt at heading ${headingRad}`, () => {
  const p = predictor();
  const ego = { ...egoAt(), x: 3, z: -14, headingRad };
  const camera = cameraAt(ego);
  const target = { x: 3 + Math.sin(headingRad) * 20 - Math.cos(headingRad) * 3.2,
    z: -14 + Math.cos(headingRad) * 20 + Math.sin(headingRad) * 3.2 };
  const view = new THREE.PerspectiveCamera(76, 640 / 360, 0.1, 250);
  view.position.set(camera.position.x, camera.position.y, camera.position.z);
  view.lookAt(view.position.clone().add(new THREE.Vector3(Math.sin(headingRad), 0, Math.cos(headingRad))));
  view.updateMatrixWorld(true);
  const foot = new THREE.Vector3(target.x, 0.12, target.z).project(view);
  const box = [(foot.x + 1) * 320 - 4, (1 - foot.y) * 180 - 20,
    (foot.x + 1) * 320 + 4, (1 - foot.y) * 180];
  const result = frame(0, 0, [], ego);
  result.detections.push({ box, label: "person", confidence: 0.98 });
  p.observe(result);
  const projected = p.snapshot(0, ego).tracks[0].position;
  near(projected.x, target.x);
  near(projected.z, target.z);
});
}

test("own translating/rotating camera odometry does not manufacture a moving pedestrian", () => {
  const p = predictor();
  const physical = { x: -3.1, z: 2 };
  for (let i = 0; i < 10; i++) {
    const t = i * 0.1;
    const ego = { ...egoAt(t), x: 0.15 * t, headingRad: 0.025 * t };
    p.observe(frame(t, i, [physical], ego));
  }
  const result = p.snapshot(0.9, egoAt(0.9));
  assert.equal(result.tracks.length, 1);
  near(result.tracks[0].position.x, physical.x);
  near(result.tracks[0].position.z, physical.z);
  near(result.tracks[0].velocity.x, 0);
  near(result.tracks[0].velocity.z, 0);
  assert.equal(result.decision.brake, false);
});

for (const side of [-1, 1]) {
  test(`observed crossing from ${side < 0 ? "left" : "right"} forecasts physical lane/time conflict`, () => {
    const { state } = sequence((t) => ({ x: side * (4.8 - 0.9 * t), z: 0 }));
    const physicalLaneEntryS = (4.8 - (1.85 / 2 + 0.35)) / 0.9;
    assert.equal(state.decision.brake, true);
    assert.equal(state.decision.source, "visual-prediction");
    assert.equal(state.decision.targetSpeedMps, 0);
    assert.equal(state.decision.evidenceFrameId, 8);
    near(state.decision.crossingTimeS, physicalLaneEntryS - 0.8);
    assert.ok(state.decision.crossingTimeS >= 0.3);
    near(state.tracks[0].velocity.x, -side * 0.9);
    near(state.tracks[0].velocity.z, 0);
    assert.ok(state.forecasts[0].conflict);
    assertFinite(state);
  });
}

test("three actual observations and at least 0.2 seconds are both necessary", () => {
  const p = predictor();
  for (const [i, t] of [0, 0.05, 0.1].entries())
    p.observe(frame(t, i, [{ x: -4.8 + 0.9 * t, z: 0 }]));
  assert.equal(p.snapshot(0.1, egoAt(0.1)).decision.brake, false);
  p.observe(frame(0.2, 3, [{ x: -4.62, z: 0 }]));
  assert.equal(p.snapshot(0.2, egoAt(0.2)).decision.brake, true);
  const two = sequence((t) => ({ x: -4.8 + t * 0.9, z: 0 }), { count: 2, step: 0.3 });
  assert.equal(two.state.decision.brake, false);
});

for (const [label, scores] of [
  ["person", [0.326, 0.337, 0.63]],
  ["motion", [0.5, 0.64, 0.8]],
]) {
  test(`mixed-confidence ${label} points cannot bootstrap actionable history from one qualified sample`, (t) => {
    const p = predictor();
    for (let i = 0; i < scores.length; i++) {
      const timeS = i * 0.1;
      const result = frame(timeS, i, [{ x: -4.8 + 0.9 * timeS, z: 0 }], egoAt(timeS), label);
      result.detections[0].confidence = scores[i];
      p.observe(result);
    }
    const mixed = p.snapshot(0.2, egoAt(0.2));
    t.diagnostic(JSON.stringify({ label, semanticObservations: mixed.tracks[0]?.observations,
      prematureBrake: mixed.decision.brake, confidence: mixed.decision.confidence }));
    assert.equal(mixed.decision.brake, false);
    assert.equal(mixed.tracks.length, 1);
    assert.equal(mixed.tracks[0].observations, 1);
    assert.deepEqual(mixed.tracks[0].history.map((sample) => sample.frameId), [2]);
    near(mixed.tracks[0].firstSeenS, 0.2);
    for (const i of [3, 4]) {
      const timeS = i * 0.1;
      const result = frame(timeS, i, [{ x: -4.8 + 0.9 * timeS, z: 0 }], egoAt(timeS), label);
      result.detections[0].confidence = 0.9;
      p.observe(result);
      const state = p.snapshot(timeS, egoAt(timeS));
      assert.equal(state.decision.brake, i === 4);
    }
    const qualified = p.snapshot(0.4, egoAt(0.4));
    assert.deepEqual(qualified.tracks[0].history.map((sample) => sample.frameId), [2, 3, 4]);
    assert.equal(qualified.tracks[0].observations, 3);
    near(qualified.tracks[0].spanS, 0.2);
    const originId = qualified.tracks[0].id;
    let body = { x: 0, z: egoAt(0.4).z, heading: 0, speed: 4.5, steer: 0 };
    let stoppedAtS = null, sawExpiredSupport = false;
    for (let tick = 24; tick <= 84; tick++) {
      const timeS = tick / 60;
      const ego = { ...egoAt(timeS), x: body.x, z: body.z, speedMps: body.speed };
      if (tick > 24 && tick % 6 === 0) {
        const weakClear = frame(timeS, tick / 6, [{ x: 2, z: 0 }], ego, label);
        weakClear.detections[0].confidence = label === "motion" ? 0.64 : 0.54;
        p.observe(weakClear);
      }
      const state = p.snapshot(timeS, ego), track = state.tracks[0];
      assert.equal(state.available, true, "the current raw camera packets are still fresh");
      assert.equal(state.tracks.length, 1, "weak far-side boxes cannot create semantic clearance identities");
      assert.equal(track.id, originId);
      assert.equal(track.frameId, 4);
      near(track.lastSeenS, 0.4);
      near(track.stopEpisode.lastSupportTimeS, 0.4);
      assert.notEqual(state.decision.reason, "visual-clearance-confirmed");
      assert.notEqual(track.stopEpisode.phase, "cleared");
      if (timeS > 1.15 + 1e-8) {
        sawExpiredSupport = true;
        assert.equal(state.decision.available, false);
        assert.equal(state.decision.brake, false);
        assert.ok(state.decision.ageMs > 750);
      }
      body = integrateVehicle(body, { steer: 0, targetSpeed: 0 }, 1 / 60);
      if (body.speed === 0 && stoppedAtS === null) stoppedAtS = timeS + 1 / 60;
    }
    assert.ok(stoppedAtS !== null && stoppedAtS <= 0.4 + 4.5 / 7 + 1 / 60);
    assert.ok(sawExpiredSupport);
  });
}

test("actionable admission keeps exact existing class boundaries without hiding raw weak projections", () => {
  for (const [label, threshold] of [["person", 0.55], ["motion", 0.65]]) {
    const p = predictor();
    for (let i = 0; i < 3; i++) {
      const timeS = i * 0.1, result = frame(timeS, i, [{ x: -4.8 + 0.9 * timeS, z: 0 }], egoAt(timeS), label);
      result.detections[0].confidence = threshold + (i - 1) * 0.001;
      const before = structuredClone(result);
      const receipt = p.observe(result), state = p.snapshot(timeS, egoAt(timeS));
      assert.deepEqual(result, before);
      assert.equal(receipt.projectedDetections, 1);
      assert.equal(state.detections, 1);
      assert.equal(state.projectedDetections, 1);
      assert.equal(state.unprojectableDetections, 0);
      assert.equal(state.available, true);
      assert.equal(state.tracks.length, i === 0 ? 0 : 1);
      if (i > 0) assert.equal(state.tracks[0].observations, i);
      assert.equal(state.decision.brake, false);
    }
  }
});

test("ignored weak boxes cannot steal high-quality association and geometric counts remain raw", () => {
  const p = predictor();
  p.observe(frame(0, 0, [{ x: -4.8, z: 0 }]));
  const initialId = p.snapshot(0, egoAt()).tracks[0].id;
  const input = frame(0.1, 1, [{ x: -4.8, z: 0 }, { x: -4.71, z: 0 }]);
  input.detections[0].confidence = 0.54;
  input.detections[1].confidence = 0.9;
  input.detections.push({ label: "person", confidence: 0.99, box: [300, 100, 330, 179] });
  const before = structuredClone(input), receipt = p.observe(input);
  const state = p.snapshot(0.1, egoAt(0.1));
  assert.deepEqual(input, before);
  assert.equal(receipt.projectedDetections, 2);
  assert.equal(state.detections, 3);
  assert.equal(state.projectedDetections, 2);
  assert.equal(state.unprojectableDetections, 1);
  assert.equal(state.tracks.length, 1);
  assert.equal(state.tracks[0].id, initialId);
  assert.equal(state.tracks[0].confidence, 0.9);
  assert.deepEqual(state.tracks[0].history.map((sample) => sample.frameId), [0, 1]);
  near(state.tracks[0].position.x, -4.71);
});

test("motion remains ambiguous and a vehicle cannot become a semantic crossing person", () => {
  const move = (t) => ({ x: -4.8 + 0.9 * t, z: 0 });
  const motion = sequence(move, { label: "motion" }).state;
  assert.equal(motion.decision.brake, true);
  assert.equal(motion.tracks[0].label, "motion");
  assert.equal(motion.decision.reason, "observed-motion-crossing-conflict");
  const vehicle = sequence(move, { label: "vehicle" }).state;
  assert.equal(vehicle.decision.brake, false);
  assert.equal(vehicle.tracks[0].label, "vehicle");
});

for (const [name, position, options] of [
  ["stationary curb", () => ({ x: -4.8, z: 0 })],
  ["parallel walker", (t) => ({ x: -4.8, z: 0.9 * t })],
  ["away walker", (t) => ({ x: -4.8 - 0.9 * t, z: 0 })],
  ["different arrival time", (t) => ({ x: -4.8 + 0.9 * t, z: 0 }), { speed: 0.5 }],
]) {
  test(`${name} is a meaningful no-brake lookalike`, () => {
    const { state } = sequence(position, options);
    assert.equal(state.decision.brake, false);
    assert.equal(state.decision.targetSpeedMps, null);
  });
}

test("nearby semantic presence by itself cannot cause a predictive stop", () => {
  const { state } = sequence(() => ({ x: -1.6, z: 2 }), { speed: 0, count: 7 });
  assert.equal(state.decision.brake, false);
});

test("association is temporal and one-to-one, not array order or a supplied perfect track ID", () => {
  const p = predictor();
  p.observe(frame(0, 0, [{ x: -4.8, z: 0 }, { x: 4.8, z: 0 }]));
  const initial = p.snapshot(0, egoAt()).tracks;
  p.observe(frame(0.1, 1, [{ x: 4.71, z: 0 }, { x: -4.71, z: 0 }]));
  const tracked = p.snapshot(0.1, egoAt(0.1)).tracks;
  assert.equal(tracked.length, 2);
  assert.equal(tracked[0].id, initial[0].id);
  assert.equal(tracked[0].observations, 2);
  assert.ok(tracked[0].position.x < 0);
  assert.ok(tracked[1].position.x > 0);
});

test("multi-observation fit tolerates small pixel jitter without an unbounded derivative", () => {
  const p = predictor();
  for (let i = 0; i < 12; i++) {
    const t = i * 0.1;
    const result = frame(t, i, [{ x: -4.8 + 0.9 * t, z: 0 }]);
    const jitter = Math.sin(i * 1.7) * 0.1;
    result.detections[0].box = result.detections[0].box.map((n) => n + jitter);
    p.observe(result);
  }
  const state = p.snapshot(1.1, egoAt(1.1));
  assert.equal(state.tracks.length, 1);
  assert.ok(state.tracks[0].observations >= 3);
  near(state.tracks[0].velocity.x, 0.9, 0.12);
  assert.ok(state.tracks[0].uncertaintyM > 0);
  assert.ok(Math.hypot(...Object.values(state.tracks[0].velocity)) <= 4);
  assert.equal(state.decision.brake, true);
});

test("stationary curb jitter cannot be laundered into a confident incoming trajectory", () => {
  const p = predictor();
  for (let i = 0; i < 20; i++) {
    const t = i * 0.1;
    const result = frame(t, i, [{ x: -4.8, z: 0 }]);
    result.detections[0].box = result.detections[0].box.map((n, k) =>
      n + (k % 2 ? Math.cos(i * 1.9) : Math.sin(i * 2.3)) * 0.5);
    p.observe(result);
    assert.equal(p.snapshot(t, egoAt(t)).decision.brake, false);
  }
});

test("brief missing detections retain original evidence identity; stale data cannot grant brake or clear success", () => {
  const { p, state } = sequence((t) => ({ x: -4.8 + 0.9 * t, z: 0 }), { count: 5 });
  assert.equal(state.decision.brake, true);
  p.observe(frame(0.5, 5, []));
  const occluded = p.snapshot(0.5, egoAt(0.5));
  assert.equal(occluded.decision.brake, true);
  assert.equal(occluded.decision.evidenceFrameId, 4);
  near(occluded.decision.ageMs, 100);
  const stale = p.snapshot(1.251, egoAt(1.251));
  assert.equal(stale.status, "stale");
  assert.equal(stale.available, false);
  assert.equal(stale.decision.available, false);
  assert.equal(stale.decision.brake, false);
  assert.equal(stale.decision.targetSpeedMps, null);
});

test("pure legacy release hysteresis is finite and cannot outlive fresh visual evidence", () => {
  const { state } = sequence((t) => ({ x: -4.8 + 0.9 * t, z: 0 }), { count: 5 });
  const track = { ...state.tracks[0], velocity: { x: 0, z: 0 }, stopEpisode: null };
  const held = decideVisualBrake({ tracks: [track], nowS: 0.5, ego: egoAt(0.5), enabled: true });
  assert.equal(held.reason, "release-hysteresis");
  assert.equal(held.brake, true);
  const released = decideVisualBrake({ tracks: [track], nowS: 0.76, ego: egoAt(0.76), enabled: true });
  assert.equal(released.brake, false);
  const stale = decideVisualBrake({ tracks: [track], nowS: 1.151, ego: egoAt(1.151), enabled: true });
  assert.equal(stale.available, false);
  assert.equal(stale.brake, false);
  assert.equal(decideVisualBrake({ tracks: state.tracks, nowS: 0.4,
    ego: egoAt(0.4), enabled: false }).available, false);
});

test("invalid/out-of-order/cross-stream observations revoke availability until a newer valid result", () => {
  const { p } = sequence((t) => ({ x: -4.8 + 0.9 * t, z: 0 }), { count: 5 });
  assert.throws(() => p.observe(frame(0.3, 3, [])), /out-of-order/);
  assert.equal(p.snapshot(0.5, egoAt(0.5)).available, false);
  p.observe(frame(0.6, 6, [{ x: -4.26, z: 0 }]));
  assert.equal(p.snapshot(0.6, egoAt(0.6)).available, true);
  assert.throws(() => p.observe({ ...frame(0.7, 7, []), streamId: "old-stream" }), /stream/);
  assert.equal(p.snapshot(0.7, egoAt(0.7)).available, false);
  p.snapshot(2, egoAt(2));
  assert.throws(() => p.observe(frame(0.8, 8, [])), /stale/);
  const slow = predictor();
  assert.throws(() => slow.observe({ ...frame(0, 0, []), latencyMs: 751 }), /stale/);
  assert.equal(slow.snapshot(0, egoAt()).available, false);
});

test("horizon, clipped-footpoint, impossible speed and nonfinite inputs cannot create a valid crossing", () => {
  const p = predictor();
  const horizon = frame(0, 0, []);
  horizon.detections = [{ box: [300, 100, 330, 179], label: "person", confidence: 1 }];
  p.observe(horizon);
  assert.equal(p.snapshot(0, egoAt()).tracks.length, 0);
  const clipped = frame(0.1, 1, []);
  clipped.detections = [{ box: [300, 220, 330, 360], label: "person", confidence: 1 }];
  p.observe(clipped);
  assert.equal(p.snapshot(0.1, egoAt(0.1)).decision.brake, false);
  const impossible = sequence((t) => ({ x: -4.8 + 15 * t, z: 0 }), { count: 4 }).state;
  assert.equal(impossible.decision.brake, false);
  const bad = frame(0.2, 2, [{ x: -4.6, z: 0 }]);
  bad.detections[0].box[3] = NaN;
  assert.throws(() => p.observe(bad), /finite/);
  assert.equal(p.snapshot(0.2, egoAt(0.2)).available, false);
});

test("explicit truth injection is rejected at result, detection, camera, ego and decision boundaries", () => {
  const mutations = [
    (r) => { r.actors = [{ id: "truth", x: 1, z: 2 }]; },
    (r) => { r.caseId = "cross-left"; },
    (r) => { r.futurePath = [{ x: 0, z: 0 }]; },
    (r) => { r.detections[0].actorId = "truth"; },
    (r) => { r.camera.hitId = "person-0"; },
    (r) => { r.ego.scenario = "cross-left"; },
    (r) => { r.model.intent = "crossing"; },
    (r) => { r.observations = [{ futurePath: [0, 1] }]; },
  ];
  for (const mutate of mutations) {
    const p = predictor();
    const data = frame(0, 0, [{ x: -4.8, z: 0 }]);
    mutate(data);
    assert.throws(() => p.observe(data), /unknown|forbidden/);
    assert.equal(p.snapshot(0, egoAt()).available, false);
  }
  const { state } = sequence((t) => ({ x: -4.8 + 0.9 * t, z: 0 }));
  assert.throws(() => decideVisualBrake({ tracks: state.tracks, nowS: 0.8,
    ego: egoAt(0.8), caseId: "cross-left" }), /unknown/);
  assert.throws(() => decideVisualBrake({ tracks: [{ ...state.tracks[0],
    futurePath: [0, 1] }], nowS: 0.8, ego: egoAt(0.8) }), /unknown/);
  assert.throws(() => decideVisualBrake({ tracks: [{ ...state.tracks[0],
    position: { ...state.tracks[0].position, actorId: "truth" } }],
  nowS: 0.8, ego: egoAt(0.8) }), /unknown/);
  const contaminatedHistory = structuredClone(state.tracks);
  contaminatedHistory[0].history[0].futurePath = [0, 1];
  assert.throws(() => decideVisualBrake({ tracks: contaminatedHistory,
    nowS: 0.8, ego: egoAt(0.8) }), /unknown/);
  const forgedCount = structuredClone(state.tracks);
  forgedCount[0].history = forgedCount[0].history.slice(0, 1);
  assert.throws(() => decideVisualBrake({ tracks: forgedCount,
    nowS: 0.8, ego: egoAt(0.8) }), /count/);
});

test("observations/snapshots do not share caller-owned mutable data and tracks stay bounded", () => {
  const p = predictor();
  const input = frame(0, 0, [{ x: -4.8, z: 0 }]);
  p.observe(input);
  input.detections[0].box[0] = 0;
  const a = p.snapshot(0, egoAt());
  a.tracks[0].position.x = 999;
  a.tracks[0].history[0].position.x = 999;
  a.model.id = "forged";
  const b = p.snapshot(0, egoAt());
  near(b.tracks[0].position.x, -4.8);
  assert.equal(b.model.id, "unit-physical-box-fixture");
  for (let i = 1; i < 40; i++)
    p.observe(frame(i * 0.1, i, [{ x: -4.8, z: 0 }]));
  assert.ok(p.snapshot(3.9, egoAt(3.9)).tracks.every((track) => track.history.length <= 12));
  const crowded = predictor();
  crowded.observe(frame(0, 0, Array.from({ length: 128 }, (_, i) =>
    ({ x: -8 + (i % 16), z: Math.floor(i / 16) * 2 }))));
  assert.ok(crowded.snapshot(0, egoAt()).tracks.length <= 24);
});

function axisNoiseSequence({
  headingRad = 0, axis = "forward", amplitude = 0.2,
  lateralStart = -4.8, lateralVelocity = 0.9, forward = 0, speed = 4.5,
} = {}) {
  const p = predictor(), jitter = [1, -1, 0, -1, 1];
  const c = Math.cos(headingRad), s = Math.sin(headingRad);
  let state, ego;
  for (let i = 0; i < jitter.length; i++) {
    const t = i * 0.1, noise = amplitude * jitter[i];
    ego = { ...egoAt(t, speed), x: s * (-22 + speed * t),
      z: c * (-22 + speed * t), headingRad };
    const lateral = lateralStart + lateralVelocity * t + (axis === "lateral" ? noise : 0);
    const along = forward + (axis === "forward" ? noise : 0);
    const result = frame(t, i, [{ x: lateral * c + along * s,
      z: -lateral * s + along * c }], ego);
    result.detections[0].confidence = 0.8;
    p.observe(result);
  }
  // This helper isolates the covariance decision, not a prior committed action.
  state = p.snapshot(0.4, ego);
  return { p, state, ego };
}

for (const headingRad of [0, Math.PI / 2]) {
  test(`anisotropic depth noise preserves evidenced lateral conflict at yaw ${headingRad}`, () => {
    const { state } = axisNoiseSequence({ headingRad });
    assert.equal(state.decision.brake, true,
      "independent depth scatter must not be used as lateral velocity uncertainty");
    const forecast = state.forecasts[0], track = state.tracks[0];
    near(forecast.lateralSpeedMps, 0.9);
    near(forecast.forwardSpeedMps, 0);
    assert.ok(forecast.lateralVelocityUncertaintyMps < 0.1);
    assert.ok(forecast.longitudinalVelocityUncertaintyMps > 0.65);
    assert.ok(forecast.arrivalQualified);
    assert.ok(forecast.confidence >= 0.55 && forecast.confidence <= 0.8);
    // Five samples: sum(depth residual²)=.16, residual df=3, sum(centered time²)=.1.
    const expectedVelocityVariance = (0.16 / 3) / 0.1;
    near(headingRad === 0 ? track.velocityCovarianceM2S2.zz
      : track.velocityCovarianceM2S2.xx, expectedVelocityVariance);
    assertFinite(state);
  });
}

test("lateral jitter is not excused by separating depth uncertainty", () => {
  const { state } = axisNoiseSequence({ axis: "lateral" });
  assert.equal(state.decision.brake, false);
  assert.ok(state.forecasts[0].lateralVelocityUncertaintyMps > 0.65);
  for (const [lateralStart, lateralVelocity] of [[-4.8, 0], [-4.8, -0.9]]) {
    const negative = axisNoiseSequence({ lateralStart, lateralVelocity }).state;
    assert.equal(negative.decision.brake, false);
  }
  const parallel = predictor();
  for (let i = 0; i < 5; i++) {
    const t = i * 0.1;
    const result = frame(t, i, [{ x: -4.8, z: 0.9 * t + [0.2, -0.2, 0, -0.2, 0.2][i] }]);
    result.detections[0].confidence = 0.8;
    parallel.observe(result);
  }
  assert.equal(parallel.snapshot(0.4, egoAt(0.4)).decision.brake, false);
});

test("uncertain longitudinal arrival is not silently discarded or treated as a certain conflict", () => {
  const disjoint = axisNoiseSequence({ forward: -12 }).state;
  assert.equal(disjoint.decision.brake, false);
  const uncertain = axisNoiseSequence({
    lateralStart: -2.8, speed: 1, forward: -18.4,
  }).state;
  assert.equal(uncertain.tracks[0].observations, 5);
  assert.equal(uncertain.decision.brake, false);
  assert.equal(uncertain.decision.available, false);
  assert.equal(uncertain.decision.reason, "uncertain-longitudinal-arrival");
  assert.equal(uncertain.forecasts[0].arrivalQualified, false);
  assert.ok(uncertain.forecasts[0].longitudinalVelocityUncertaintyMps > 0.65);
  assert.ok(uncertain.forecasts[0].confidence > 0.55,
    "arrival uncertainty must still veto a track whose lateral evidence is confident");
});

test("projection covariance matches independent Three ray finite differences including horizontal noise", () => {
  for (const headingRad of [0, 0.63]) {
    const ego = { ...egoAt(), headingRad }, camera = cameraAt(ego);
    const actual = { x: ego.x + 20 * Math.sin(headingRad),
      z: ego.z + 20 * Math.cos(headingRad) };
    const result = frame(0, 0, [actual], ego);
    const view = new THREE.PerspectiveCamera(76, 640 / 360, 0.1, 250);
    view.position.set(camera.position.x, camera.position.y, camera.position.z);
    view.lookAt(view.position.clone().add(new THREE.Vector3(Math.sin(headingRad), 0, Math.cos(headingRad))));
    view.updateMatrixWorld(true);
    const plane = new THREE.Plane(new THREE.Vector3(0, 1, 0), -0.12);
    function ground(u, v) {
      const ray = new THREE.Raycaster();
      ray.setFromCamera(new THREE.Vector2(u / 320 - 1, 1 - v / 180), view);
      return ray.ray.intersectPlane(plane, new THREE.Vector3());
    }
    const b = result.detections[0].box, u = (b[0] + b[2]) / 2, v = b[3], epsilon = 0.001;
    const du = ground(u + epsilon, v).sub(ground(u - epsilon, v)).divideScalar(2 * epsilon);
    const dv = ground(u, v + epsilon).sub(ground(u, v - epsilon)).divideScalar(2 * epsilon);
    const expected = { xx: 0.25 * (du.x ** 2 + dv.x ** 2),
      xz: 0.25 * (du.x * du.z + dv.x * dv.z),
      zz: 0.25 * (du.z ** 2 + dv.z ** 2) };
    const p = predictor();
    p.observe(result);
    const covariance = p.snapshot(0, ego).tracks[0].positionCovarianceM2;
    for (const key of ["xx", "xz", "zz"]) near(covariance[key], expected[key], 1e-7);
    assert.ok(covariance.xx > 0 && covariance.zz > 0);
  }
});

test("covariance outputs remain copied, finite, positive-semidefinite and truth-strict", () => {
  const { p, state, ego } = axisNoiseSequence();
  for (const name of ["positionCovarianceM2", "velocityCovarianceM2S2", "regressionResidualCovarianceM2"]) {
    const matrix = state.tracks[0][name];
    assert.ok(matrix.xx >= 0 && matrix.zz >= 0);
    assert.ok(matrix.xx * matrix.zz - matrix.xz ** 2 >= -1e-10);
    const bad = structuredClone(state.tracks);
    bad[0][name].actorId = "forbidden-truth";
    assert.throws(() => decideVisualBrake({ tracks: bad, nowS: 0.4, ego }), /unknown/);
    delete bad[0][name].actorId;
    bad[0][name].xz = Math.sqrt(matrix.xx * matrix.zz) + 1;
    assert.throws(() => decideVisualBrake({ tracks: bad, nowS: 0.4, ego }), /covariance/);
  }
  state.tracks[0].positionCovarianceM2.xx = 999;
  assert.notEqual(p.snapshot(0.4, ego).tracks[0].positionCovarianceM2.xx, 999);
});

function feedbackRun({ side = -1, away = false, apply = true, dropAfter = Infinity, until = 8.5,
  confidenceAt = (timeS) => timeS >= 2.5 && timeS < 4.2 ? 0.4 : 0.9 } = {}) {
  const p = predictor(), rows = [];
  let body = { x: 0, z: -22, heading: 0, speed: 4.5, steer: 0, length: 4.2, width: 1.85 };
  let firstStop = null, firstRequest = null;
  for (let tick = 0; tick <= Math.round(until * 60); tick++) {
    const timeS = tick / 60;
    const ego = { x: body.x, z: body.z, headingRad: body.heading,
      speedMps: body.speed, lengthM: body.length, widthM: body.width };
    if (tick % 6 === 0) {
      const travelled = 0.9 * Math.max(0, timeS - 0.65);
      let x = side * (4.8 - travelled);
      if (away && timeS >= 3.5)
        x = side * (4.8 - 0.9 * (3.5 - 0.65) + 0.9 * (timeS - 3.5));
      const missing = timeS < 2.1 || tick === 156 || tick === 162 || timeS > dropAfter;
      const result = frame(timeS, tick / 6, missing ? [] : [{ x, z: 0 }], ego);
      for (const detection of result.detections)
        detection.confidence = confidenceAt(timeS);
      // This whole-body projection fixture cannot supply an in-image box for an off-camera person.
      result.detections = result.detections.filter(({ box }) =>
        box.every((value, i) => value >= 0 && value <= (i % 2 ? result.height : result.width)));
      p.observe(result);
    }
    const state = p.snapshot(timeS, ego);
    const cap = state.decision.available && state.decision.brake;
    if (cap && firstRequest === null) firstRequest = timeS;
    const next = integrateVehicle(body, { targetSpeed: apply && cap ? 0 : 4.5, steer: 0 }, 1 / 60);
    if (firstRequest !== null && firstStop === null && next.speed < 0.05)
      firstStop = { timeS: timeS + 1 / 60, decision: state.decision };
    rows.push({ timeS, ego, decision: state.decision, track: state.tracks[0],
      forecast: state.forecasts[0], nextSpeedMps: next.speed });
    body = next;
  }
  return { p, rows, firstRequest, firstStop };
}

for (const side of [-1, 1]) {
  test(`committed visual stop reaches actual zero before lane entry with fresh uncertainty, side ${side}`, () => {
    const run = feedbackRun({ side, until: 4.4 });
    const physicalLaneEntryS = 0.65 + (4.8 - (1.85 / 2 + 0.34)) / 0.9;
    assert.ok(run.firstStop && run.firstStop.timeS < physicalLaneEntryS,
      "an early onset is not success: the real vehicle integrator must finish the visual stop before occupancy");
    assert.ok(run.firstStop.timeS <= run.firstRequest + 4.5 / 7 + 1 / 60);
    assert.equal(run.firstStop.decision.source, "visual-prediction");
    const stopping = run.rows.filter((row) =>
      row.timeS >= run.firstRequest && row.timeS < run.firstStop.timeS - 1 / 60);
    assert.ok(stopping.every((row) => row.decision.available && row.decision.brake));
    const committed = stopping.find((row) => row.decision.reason === "committed-visual-stop" &&
      row.timeS >= 2.5);
    assert.ok(committed, "exercise continuation while fresh raw weak boxes are not admitted support");
    near(committed.track.lastSeenS, 2.4);
    near(committed.track.stopEpisode.lastSupportTimeS, 2.4);
    assert.equal(committed.track.frameId, 24);
    assert.equal(committed.track.confidence, 0.9, "score belongs to the actual last admitted frame24");
    assert.ok(committed.track.stopEpisode.originConfidence >= 0.55);
    assert.equal(committed.track.stopEpisode.originFrameId,
      stopping[0].track.stopEpisode.originFrameId);
    assert.equal(committed.decision.evidenceFrameId, committed.track.frameId);
    assert.ok(committed.decision.ageMs <= 750);
    assert.ok(stopping.some((row) => row.decision.ageMs >= 150),
      "short actually missing observations must not manufacture new frames or release the cap");
  });
}

test("a long weak-only gap cannot renew the original episode or borrow another track's clearance", () => {
  const run = feedbackRun();
  assert.ok(run.firstStop);
  const originId = run.rows.find((row) => row.timeS >= run.firstRequest).track.id;
  const weak = run.rows.filter((row) => row.timeS >= 2.5 && row.timeS < 4.2);
  assert.ok(weak.every((row) => row.track.id === originId && row.track.frameId === 24));
  assert.ok(weak.every((row) => Math.abs(row.track.stopEpisode.lastSupportTimeS - 2.4) < 1e-8));
  assert.ok(run.rows.find((row) => row.timeS >= 3.2).decision.ageMs > 750);
  assert.equal(run.rows.find((row) => row.timeS >= 3.2).decision.available, false);
  assert.equal(run.rows.some((row) => row.track?.id === originId &&
    row.decision.reason === "visual-clearance-confirmed"), false);
  assert.ok(run.rows.some((row) => row.timeS >= 4.5 && row.track && row.track.id !== originId),
    "later admitted observations after the identity gap must not masquerade as the original track");
  const reversed = feedbackRun({ away: true, until: 6 });
  assert.ok(reversed.firstStop);
  const reversedOrigin = reversed.rows.find((row) => row.timeS >= reversed.firstRequest).track.id;
  assert.equal(reversed.rows.some((row) => row.track?.id === reversedOrigin &&
    row.decision.reason === "visual-clearance-confirmed"), false);
});

test("fresh admitted same-track clearance works after a bounded weak interval without borrowing weak support", () => {
  for (const away of [false, true]) {
    const run = feedbackRun({ away, until: away ? 6 : 8.5,
      confidenceAt: (timeS) => timeS >= 2.5 && timeS < 2.9 ? 0.4 : 0.9 });
    assert.ok(run.firstStop);
    const originId = run.rows.find((row) => row.timeS >= run.firstRequest).track.id;
    const weak = run.rows.filter((row) => row.timeS >= 2.5 && row.timeS < 2.9);
    assert.ok(weak.every((row) => row.track.frameId === 24 &&
      Math.abs(row.track.lastSeenS - 2.4) < 1e-8));
    const release = run.rows.find((row) => row.decision.reason === "visual-clearance-confirmed");
    assert.ok(release && release.track.id === originId && release.timeS > run.firstStop.timeS);
    assert.ok(run.rows.filter((row) => row.timeS >= run.firstRequest && row.timeS < release.timeS)
      .every((row) => row.decision.available && row.decision.brake));
    assert.equal(release.track.stopEpisode.phase, "cleared");
    assert.ok(Math.abs(release.forecast.lateralM) -
      release.forecast.lateralPositionUncertaintyM > 1.85 / 2 + 0.35);
    assert.ok(run.rows.some((row) => row.timeS > release.timeS && row.nextSpeedMps > 0.2));
  }
});

test("stale or unseen observations cannot claim a confirmed stop continuation", () => {
  const lost = feedbackRun({ dropAfter: 2.4, until: 3.5 });
  const stale = lost.rows.find((row) => row.timeS >= 3.2);
  assert.equal(stale.decision.available, false);
  assert.equal(stale.decision.brake, false);
  assert.ok(stale.decision.ageMs > 750);
  lost.p.reset("new-unseen-stream");
  assert.deepEqual(lost.p.snapshot(0, egoAt(0)).tracks, []);
  assert.equal(lost.p.snapshot(0, egoAt(0)).decision.available, false);
  for (const position of [
    () => ({ x: -4.8, z: 0 }),
    (t) => ({ x: -4.8, z: t }),
    (t) => ({ x: -4.8 - t, z: 0 }),
  ]) {
    const state = sequence(position).state;
    assert.equal(state.decision.brake, false);
    assert.ok(state.tracks.every((track) => track.stopEpisode === null));
  }
});

test("unobserved actuation and persistent uncertain evidence cannot renew an episode forever", () => {
  const run = feedbackRun({ apply: false, until: 3.5 });
  const expired = run.rows.find((row) => row.track?.stopEpisode?.phase === "expired");
  assert.ok(expired);
  assert.equal(expired.track.stopEpisode.expiryReason, "visual-stop-no-braking-progress");
  assert.equal(expired.track.stopEpisode.stoppedAtS, null);
  near(expired.track.stopEpisode.lastSupportTimeS, 2.4);
  const stale = run.rows.find((row) => row.timeS >= 3.2);
  assert.equal(stale.decision.available, false);
  assert.equal(stale.decision.brake, false);
  assert.ok(stale.decision.ageMs > 750);
  assert.equal(stale.track.stopEpisode.originFrameId, expired.track.stopEpisode.originFrameId);
  near(stale.track.stopEpisode.lastSupportTimeS, 2.4);
});

test("district can confirm fresh same-track clearance after an expired physical stop", () => {
  for (const allowLateClearance of [false, true]) {
    const p = new VisualCrossingPredictor({ allowLateClearance });
    p.reset(STREAM);
    let body = { x: 0, z: -22, heading: 0, speed: 4.5, length: 4.2, width: 1.85 };
    let committed = false, expired = null, cleared = null;
    for (let tick = 0; tick <= 660; tick++) {
      const t = tick / 60;
      const ego = { ...egoAt(t), z: body.z, speedMps: body.speed };
      if (tick % 6 === 0) {
        const x = t < 8 ? Math.min(0, -4.8 + 0.9 * t) : (t - 8) * 0.9;
        p.observe(frame(t, tick / 6, [{ x, z: 0 }], ego));
      }
      const snapshot = p.snapshot(t, ego);
      const episode = snapshot.tracks[0].stopEpisode;
      committed ||= snapshot.decision.brake;
      if (episode?.phase === "expired") {
        expired ??= episode;
        assert.ok(t > episode.clearanceDeadlineS && episode.stoppedAtS !== null);
      }
      if (episode?.phase === "cleared") {
        cleared = episode;
        assert.ok(t > 8, "Expiry and time spent stopped cannot clear a person still in the lane");
        break;
      }
      body = integrateVehicle(body, { steer: 0, targetSpeed: committed ? 0 : 4.5 }, 1 / 60);
    }
    assert.ok(expired, "The same observed person must keep the actual car stopped past the deadline");
    if (allowLateClearance) {
      assert.ok(cleared, "Fresh positive clearance from that same track must be usable");
      assert.equal(cleared.trackId, expired.trackId);
      assert.ok(cleared.clearFrameId > expired.lastSupportFrameId);
      assert.equal(cleared.expiryReason, expired.expiryReason);
    } else assert.equal(cleared, null);
  }
});

test("district never starts a fresh stop using a fit supported by old observations", () => {
  const ego = egoAt(0.5);
  const p = new VisualCrossingPredictor({ freshMotionSupport: true });
  p.reset(STREAM);
  const observe = (t, id) => p.observe(frame(t, id, [{ x: -4.8 + 0.9 * t, z: 0 }], ego));
  [0, 0.25, 0.5, 0.75].forEach(observe);
  const delayed = p.snapshot(1.1, ego);
  assert.equal(delayed.available, true, "The image itself is still fresh");
  assert.equal(delayed.detections, 1, "Raw measurements must remain visible");
  assert.equal(delayed.tracks[0].observations, 2);
  assert.equal(delayed.decision.brake, false);
  assert.equal(delayed.tracks[0].stopEpisode, null);
  observe(1, 4);
  const supported = p.snapshot(1.15, ego);
  assert.equal(supported.tracks[0].id, delayed.tracks[0].id, "Fitting must not reset identity");
  assert.equal(supported.decision.brake, true, "Three actual fresh samples still qualify");
  assert.ok(supported.tracks[0].history.every((p) => p.simulationTimeS >= 1.15 - 0.75));
});

test("a fresh fit does not turn a parallel person's box sway into a qualified stop", () => {
  const ego = { ...egoAt(0, 3), z: -30.675 };
  const p = new VisualCrossingPredictor({ freshMotionSupport: true });
  p.reset(STREAM);
  // Ground projections from the false-stop trace, recentered at the ego.
  const points = [
    [0, -1.7202, -20.6409], [0.1, -1.7556, -20.424], [16 / 60, -1.7392, -20.3923],
    [0.4, -1.7859, -20.0748], [31 / 60, -1.7959, -19.7724], [38 / 60, -1.8886, -19.0574],
    [0.75, -1.9355, -18.7173], [52 / 60, -1.9608, -18.3411],
    [59 / 60, -1.9122, -18.5686], [1.1, -1.7584, -19.4642],
    [73 / 60, -1.738, -19.3656],
  ];
  points.forEach(([t, x, z], id) => p.observe(frame(t, id, [{ x, z }], ego)));
  const result = p.snapshot(1.4, ego);
  assert.equal(result.tracks.length, 1, "The observed person must not disappear to make the test pass");
  assert.ok(result.tracks[0].observations >= 3);
  assert.equal(result.decision.brake, false);
  assert.equal(result.tracks[0].stopEpisode, null);
});

test("unique image continuity handles a partly occluded footpoint jumping in depth", () => {
  const boxes = [
    [27, 173 / 60, -26.225, .621, [258.5, 175.6, 274.1, 214.6]],
    [28, 179 / 60, -25.925, .591, [257.2, 176, 275, 214.6]],
    [29, 185 / 60, -25.625, .651, [260.6, 175.2, 274.8, 215.7]],
    [30, 3.2, -25.275, .616, [264.5, 174.6, 274.3, 210.1]],
  ];
  const evaluate = (freshMotionSupport, ambiguous = false) => {
    const p = new VisualCrossingPredictor({ freshMotionSupport });
    p.reset(STREAM);
    let visual;
    for (const [id, t, z, confidence, box] of boxes) {
      const ego = { ...egoAt(0, 3), x: -12, z };
      const result = frame(t, id, [], ego);
      result.detections.push({ confidence, box, label: "person" });
      if (ambiguous && id === 30)
        result.detections.push({ confidence, box: [264.6, 174.6, 274.4, 210.1], label: "person" });
      p.observe(result);
      visual = p.snapshot(t, ego);
    }
    return visual;
  };
  assert.equal(evaluate(false).tracks.length, 2, "The original ground-only association splits");
  const precise = evaluate(true);
  assert.equal(precise.tracks.length, 1);
  assert.equal(precise.tracks[0].id, "visual-1");
  assert.equal(precise.tracks[0].observations, 1, "Do not use the discontinuous depth as velocity");
  assert.equal(precise.decision.brake, false);
  assert.equal(evaluate(true, true).tracks.length, 3, "Do not borrow a match when another box competes");
});

test("stop episode evidence is copied, identity-bound and cannot enter through detector input", () => {
  const run = feedbackRun({ until: 2.5 });
  const track = run.rows.at(-1).track;
  assert.ok(track.stopEpisode);
  const forged = structuredClone(track);
  forged.stopEpisode.streamId = "other-person-stream";
  assert.throws(() => decideVisualBrake({ tracks: [forged], nowS: 2.5,
    ego: run.rows.at(-1).ego }), /identity/);
  const injected = frame(2.6, 26, [], run.rows.at(-1).ego);
  injected.stopEpisode = track.stopEpisode;
  assert.throws(() => run.p.observe(injected), /unknown/);
  track.stopEpisode.referenceEgo.x = 999;
  const current = run.p.snapshot(2.5, run.rows.at(-1).ego).tracks[0];
  assert.notEqual(current.stopEpisode.referenceEgo.x, 999);
});
