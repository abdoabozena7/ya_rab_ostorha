import test from "node:test";
import assert from "node:assert/strict";
import * as THREE from "three";
import { createVisualClient, probeVisionCapabilities } from "../src/integration/bridge.js";
import { createPerceptionOverlay } from "../src/ui/perception-overlay.js";
import { mountPhone } from "../src/ui/phone.js";

const ready = (result = null) => ({ available: true, status: "ready", result });
const flush = () => new Promise(setImmediate);
const jpegFor = (color) => Buffer.from([255, 216, 255, color, 255, 217]).toString("base64");
const body = ({ options }) => JSON.parse(options.body);
function responseFor(url, options) {
  if (url === "/api/vision/stream") return JSON.parse(options.body);
  if (url === "/api/vision/frame") {
    const { streamId, frameId } = JSON.parse(options.body);
    return { accepted: true, streamId, frameId };
  }
  return ready();
}
function deferred() {
  let resolve;
  const promise = new Promise((done) => { resolve = done; });
  return { promise, resolve };
}
async function until(predicate) {
  const deadline = Date.now() + 1000;
  while (!predicate() && Date.now() < deadline)
    await new Promise((resolve) => setTimeout(resolve, 10));
  assert.ok(predicate(), "camera state did not update");
}

function harness(t, respond = responseFor) {
  const requests = [], frames = [], statuses = [], results = [];
  t.mock.method(globalThis, "fetch", async (url, options) => {
    requests.push({ url, options });
    const data = await respond(url, options);
    return data instanceof Response ? data : { ok: true, json: async () => data };
  });
  const originalDocument = globalThis.document;
  let color = 0, renders = 0, encodes = 0;
  globalThis.document = {
    createElement() {
      return { getContext: () => ({
        createImageData: (width, height) => ({ data: new Uint8ClampedArray(width * height * 4) }),
        putImageData({ data }) { color = data[0]; },
      }), toDataURL: () => {
        encodes++;
        return "data:image/jpeg;base64," + jpegFor(color);
      } };
    },
  };
  t.after(() => {
    if (originalDocument === undefined) delete globalThis.document;
    else globalThis.document = originalDocument;
  });
  const renderer = {
    getRenderTarget: () => null,
    getViewport: (value) => value.set(0, 0, 1365, 900),
    getScissor: (value) => value.set(0, 0, 1365, 900),
    getScissorTest: () => false,
    setRenderTarget() {}, setScissorTest() {}, setViewport() {}, setScissor() {},
    render() { renders++; },
    readRenderTargetPixels(target, x, y, width, height, pixels) { pixels.fill(renders); },
  };
  const camera = new THREE.PerspectiveCamera(76, 16 / 9, 0.1, 250);
  camera.position.set(0, 1.58, 0.72);
  camera.lookAt(0, 1.58, 5);
  camera.updateMatrixWorld();
  const ego = { x: 0, z: 0, heading: 0, speed: 0, length: 4.2, width: 1.85 };
  const client = createVisualClient({ renderer, onFrame: (frame) => frames.push(frame),
    onStatus: (status) => statuses.push(status), onResult: (result) => results.push(result) });
  t.after(() => client.dispose());
  const scene = new THREE.Scene();
  return {
    client, requests, frames, statuses, results, camera, ego,
    capture: (time, terrainElevationAt) => client.capture(scene, camera, ego, time, terrainElevationAt),
    renderCount: () => renders, encodeCount: () => encodes,
    registrations: () => requests.filter(({ url }) => url === "/api/vision/stream"),
    posts: () => requests.filter(({ url }) => url === "/api/vision/frame"),
  };
}

test("raw camera preview stays local and retains only exact immutable current-stream frames", (t) => {
  const h = harness(t);
  h.capture(0);
  assert.equal(h.renderCount(), 0);
  h.client.setPreviewEnabled(true);
  for (let i = 0; i < 15; i++) h.capture(i * 0.11);
  assert.equal(h.renderCount(), 15);
  assert.equal(h.requests.length, 0, "Preview alone must not start or submit to a model");
  assert.equal(h.client.enabled, false);
  assert.equal(h.client.status.available, false);
  assert.equal(h.client.getFrame(h.client.streamId, 1), null);
  const frame = h.frames.at(-1);
  assert.equal(h.client.getFrame(frame.streamId, frame.frameId), frame);
  assert.equal(h.client.getFrame("wrong-stream", frame.frameId), null);
  assert.throws(() => { frame.camera.position.y = -10; }, TypeError);
  assert.equal(frame.camera.width, 640);
  assert.equal(frame.camera.height, 360);
  const previous = h.client.streamId;
  h.client.reset();
  assert.notEqual(h.client.streamId, previous);
  assert.equal(h.client.latestFrame, null);
  assert.equal(h.client.previewFrame, null);
  assert.equal(h.client.getFrame(previous, frame.frameId), null);
  h.client.setPreviewEnabled(false);
  h.capture(2);
  assert.equal(h.renderCount(), 15);
});

test("explicit model start submits the same cached pixel envelope, and stop revokes it", async (t) => {
  const h = harness(t);
  assert.equal((await h.client.start()).ok, true);
  h.capture(0.1);
  await flush();
  const [request] = h.posts();
  assert.ok(request);
  const submitted = JSON.parse(request.options.body);
  assert.equal(request.options.body,
    JSON.stringify(h.client.getFrame(submitted.streamId, submitted.frameId)));
  assert.deepEqual(Object.keys(submitted).sort(), [
    "schema", "streamId", "frameId", "simulationTimeS", "camera", "ego", "imageJpegBase64",
  ].sort());
  const original = submitted.streamId;
  assert.equal((await h.client.stop()).ok, true);
  assert.equal(h.client.enabled, false);
  assert.equal(h.client.status.available, false);
  assert.equal(h.client.status.result, null);
  assert.equal(h.client.getFrame(original, submitted.frameId), null);
  h.capture(0.3);
  assert.equal(h.renderCount(), 1);
});

test("an older asynchronous start cannot re-enable inference after an explicit stop", async (t) => {
  let releaseStart;
  const h = harness(t, (url) => url === "/api/vision/start"
    ? new Promise((resolve) => { releaseStart = resolve; })
    : { available: false, status: "disabled", result: null });
  const start = h.client.start();
  await Promise.resolve();
  assert.equal((await h.client.stop()).ok, true);
  releaseStart({ available: true, status: "ready" });
  assert.equal((await start).ok, false);
  assert.equal(h.client.enabled, false);
  assert.equal(h.client.status.status, "disabled");
});

test("accepted NN results remain exactly pairable while a newer result awaits the next physical step", async (t) => {
  let resultFrame = 1, h;
  h = harness(t, (url, options) => url.startsWith("/api/vision/state")
    ? ready({ streamId: h.client.streamId, frameId: resultFrame, simulationTimeS: resultFrame / 10 })
    : responseFor(url, options));
  assert.equal((await h.client.start()).ok, true);
  h.capture(0.1);
  await until(() => h.client.status.result?.frameId === 1);
  const stream = h.client.streamId;
  assert.equal(h.client.getResult(stream, 1).frameId, 1);
  resultFrame = 2;
  h.capture(0.2);
  await until(() => h.client.status.result?.frameId === 2);
  assert.equal(h.client.status.result.frameId, 2);
  assert.equal(h.client.getResult(stream, 1).frameId, 1);
  assert.equal(h.client.getResult(stream, 2).frameId, 2);
  assert.equal(h.client.getResult("wrong-stream", 1), null);
  h.client.reset();
  assert.equal(h.client.getResult(stream, 1), null);
  assert.equal(h.client.status.result, null);
});

test("transport freshness for driving expires even if the UI timer has not run", async (t) => {
  let time = 500, h;
  t.mock.method(performance, "now", () => time);
  h = harness(t, (url, options) => url.startsWith("/api/vision/state")
    ? ready({ streamId: h.client.streamId, frameId: 1, simulationTimeS: .1 })
    : responseFor(url, options));
  assert.equal((await h.client.start()).ok, true);
  h.capture(.1);
  await until(() => h.client.status.result?.frameId === 1);
  const { streamId } = h.client;
  assert.equal(h.client.getFreshResult(streamId, 1).frameId, 1);
  assert.equal(h.client.getFreshResult("previous-stream", 1), null);
  time += 751;
  assert.equal(h.client.status.status, "ready", "no wall timer callback has run in this turn");
  assert.equal(h.client.getResult(streamId, 1).frameId, 1, "read-only display can still retrieve the exact pair");
  assert.equal(h.client.getFreshResult(streamId, 1), null);
});

test("model stop failure is explicit while locally revoking visual evidence", async (t) => {
  const h = harness(t, (url, options) => {
    if (url === "/api/vision/stop") throw new Error("Owned camera service unreachable");
    return responseFor(url, options);
  });
  assert.equal((await h.client.start()).ok, true);
  const result = await h.client.stop();
  assert.equal(result.ok, false);
  assert.match(result.error, /unreachable/);
  assert.equal(h.client.enabled, false);
  assert.equal(h.client.status.available, false);
  assert.equal(h.client.status.status, "error");
  assert.equal(h.client.status.result, null);
});

test("audit #30: only the current acknowledged generation can release captured pixels", async (t) => {
  t.mock.method(performance, "now", () => 500);
  const acks = [];
  const h = harness(t, (url, options) => {
    if (url !== "/api/vision/stream") return responseFor(url, options);
    const ack = deferred();
    acks.push(ack);
    return ack.promise;
  });
  const starting = h.client.start();
  await flush();
  const [original] = h.registrations();
  assert.equal(original.options.method, "POST");
  assert.equal(original.options.headers["Content-Type"], "application/json");
  const first = body(original);
  assert.deepEqual(Object.keys(first).sort(), ["generation", "streamId"]);
  assert.equal(first.streamId, h.client.streamId);
  assert.ok(Number.isSafeInteger(first.generation));
  assert.ok(first.generation >= Math.floor((performance.timeOrigin + 500) * 1000));
  h.capture(0.1);
  assert.equal(h.client.latestFrame.frameId, 1);
  assert.equal(h.posts().length, 0);

  const replacement = h.client.reset();
  const second = body(h.registrations()[1]);
  assert.deepEqual(second, { streamId: replacement, generation: first.generation + 1 });
  assert.notEqual(replacement, first.streamId);
  assert.equal(original.options.signal.aborted, true);
  h.capture(0.1);
  h.capture(0.2);
  assert.equal(h.posts().length, 0);
  acks[1].resolve(second);
  await flush();
  const [post] = h.posts();
  assert.equal(body(post).streamId, replacement);
  assert.equal(body(post).frameId, 2);
  acks[0].resolve(first);
  assert.equal((await starting).ok, false);
  assert.equal(h.client.enabled, true);
  assert.equal(h.client.streamId, replacement);
  assert.equal(h.posts().length, 1);
  assert.ok(!h.statuses.some(({ status }) => status === "error"));
});

test("audit #30: wrong or failed registration is explicit and never submits a frame", async (t) => {
  for (const [label, invalidAck, message] of [
    ["wrong stream", (pair) => ({ ...pair, streamId: "another-stream" }), /acknowledge/],
    ["wrong generation", (pair) => ({ ...pair, generation: pair.generation + 1 }), /acknowledge/],
    ["HTTP error", () => new Response('{"error":"registration rejected"}', { status: 409 }), /registration rejected/],
  ]) {
    await t.test(label, async (t) => {
      const ack = deferred();
      const h = harness(t, (url, options) =>
        url === "/api/vision/stream" ? ack.promise.then(() => invalidAck(JSON.parse(options.body))) : responseFor(url, options));
      h.client.setPreviewEnabled(true);
      const starting = h.client.start();
      await flush();
      h.capture(0);
      assert.equal(h.client.latestFrame.frameId, 1);
      ack.resolve();
      const result = await starting;
      assert.equal(result.ok, false);
      assert.match(result.error, message);
      assert.equal(h.client.enabled, false);
      assert.equal(h.client.status.status, "error");
      h.capture(0.2);
      assert.equal(h.client.latestFrame.frameId, 2, "registration errors must not stop the local preview");
      assert.equal(h.posts().length, 0);
    });
  }
});

test("audit #31: held upload does not stall render or JPEG, and only the newest queued frame resumes", async (t) => {
  let clock = 0, original;
  t.mock.method(performance, "now", () => clock);
  const firstAck = deferred(), newAck = deferred();
  const h = harness(t, (url, options) => {
    if (url !== "/api/vision/frame") return responseFor(url, options);
    const frame = JSON.parse(options.body);
    if (frame.streamId === original && frame.frameId === 1) return firstAck.promise;
    if (frame.streamId === original && frame.frameId === 5) return newAck.promise;
    return responseFor(url, options);
  });
  assert.equal((await h.client.start()).ok, true);
  original = h.client.streamId;
  h.capture(0);
  for (let i = 1; i < 5; i++) {
    clock += 100;
    h.capture(i / 10);
  }
  assert.equal(h.renderCount(), 5);
  assert.equal(h.encodeCount(), 5);
  assert.deepEqual(h.frames.map(({ frameId }) => frameId), [1, 2, 3, 4, 5]);
  assert.deepEqual(h.frames.map(({ imageJpegBase64 }) => imageJpegBase64), [1, 2, 3, 4, 5].map(jpegFor));
  assert.deepEqual(h.client.previewFrame, { streamId: h.client.streamId, frameId: 5 });
  assert.deepEqual(h.posts().map((post) => body(post).frameId), [1]);
  firstAck.resolve({ accepted: true, streamId: original, frameId: 1 });
  await flush();
  assert.deepEqual(h.posts().map((post) => body(post).frameId), [1, 5]);
  assert.equal(h.posts()[1].options.body, JSON.stringify(h.frames[4]));

  h.capture(0.5); // queued behind frame 5, to be discarded on reset
  const replacement = h.client.reset();
  assert.equal(h.posts()[1].options.signal.aborted, true);
  assert.equal(h.client.getFrame(original, 5), null);
  assert.equal(h.client.previewFrame, null);
  h.capture(0.1);
  newAck.resolve({ accepted: true, streamId: original, frameId: 5 });
  await flush();
  assert.deepEqual(h.posts().map((post) => [body(post).streamId, body(post).frameId]),
    [[original, 1], [original, 5], [replacement, 1]]);
  assert.ok(!h.statuses.some(({ status }) => status === "error"));
});

test("audit #31: missing evidence is withheld, and a stalled state poll cannot keep old evidence current", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let clock = 0, serverResult = null, blockState = false;
  t.mock.method(performance, "now", () => clock);
  const tick = (ms) => { clock += ms; t.mock.timers.tick(ms); };
  const heldState = deferred(), heldUpload = deferred();
  const h = harness(t, (url, options) => {
    if (url.startsWith("/api/vision/state")) return blockState ? heldState.promise : ready(serverResult);
    if (url === "/api/vision/frame" && JSON.parse(options.body).frameId === 1) return heldUpload.promise;
    return responseFor(url, options);
  });
  assert.equal((await h.client.start()).ok, true);
  const streamId = h.client.streamId;
  serverResult = { streamId, frameId: 1, simulationTimeS: 0 };
  tick(0);
  await flush();
  assert.equal(h.client.status.result, null, "an unposted frame cannot become detector evidence");
  assert.equal(h.results.length, 0);
  h.capture(0);
  tick(80);
  await flush();
  assert.equal(h.client.status.result?.frameId, 1);
  h.capture(0.1);
  blockState = true;
  tick(80);
  await flush();
  tick(751);
  assert.equal(h.client.status.status, "stale");
  assert.equal(h.client.status.result, null);
  heldUpload.resolve({ accepted: true, streamId, frameId: 1 });
  heldState.resolve(ready(serverResult));
  await flush();
  assert.equal(h.client.status.result, null);
  assert.deepEqual(h.posts().map((post) => body(post).frameId), [1], "expired queued JPEG is not uploaded");
  h.capture(0.2);
  await flush();
  assert.deepEqual(h.posts().map((post) => body(post).frameId), [1, 3]);
});

test("audit #16: raw inset only paints evidence for its admitted pixels across stale, paired and reset transitions", async (t) => {
  const legacy = deferred();
  t.mock.method(globalThis, "fetch", () => legacy.promise);
  t.mock.method(globalThis, "setInterval", () => 0);
  const boxes = [];
  let clears = 0;
  const canvas = {
    width: 640, height: 360, style: {},
    getContext: () => ({
      clearRect() { clears++; boxes.length = 0; },
      strokeRect(...rect) { boxes.push(rect); },
      fillRect() {}, fillText() {}, measureText: () => ({ width: 80 }),
    }),
  };
  const status = { textContent: "" };
  const overlay = createPerceptionOverlay({ canvas, status });
  const detected = {
    streamId: "original", frameId: 7, width: 640, height: 360, latencyMs: 120,
    detections: [{ label: "person", confidence: 0.9, box: [45, 70, 60, 110] }],
  };
  overlay.setExternal(detected);
  assert.deepEqual(boxes, [], "unidentified pixels cannot show even a valid result");
  overlay.setDisplayedFrame({ streamId: "original", frameId: 7 });
  assert.deepEqual(boxes, [[45, 70, 15, 40]]);
  const afterPaint = clears;
  overlay.setDisplayedFrame({ streamId: "original", frameId: 7 });
  assert.equal(clears, afterPaint, "unchanged admission does not touch the canvas");

  overlay.setDisplayedFrame({ streamId: "original", frameId: 8 });
  overlay.setExternal(detected);
  assert.deepEqual(boxes, [], "inference for frame 7 cannot label frame 8");
  assert.match(status.textContent, /no exact-frame observations/);
  overlay.setDisplayedFrame({ streamId: "original", frameId: 7 });
  assert.equal(boxes.length, 1);
  overlay.setVisible(false);
  overlay.setDisplayedFrame(detected);
  overlay.setVisible(true);
  assert.deepEqual(boxes, [], "leaving the paired workspace must not reuse a hidden inset identity");

  overlay.setDisplayedFrame({ streamId: "replacement", frameId: 7 });
  assert.deepEqual(boxes, [], "recycled numeric ID is not a match after stream reset");
  overlay.setExternal({ ...detected, streamId: "replacement" });
  assert.equal(boxes.length, 1);
  legacy.resolve({ ok: true, json: async () => ({ available: true, status: "ready", result: detected }) });
  await flush();
  assert.equal(boxes.length, 1, "an older legacy poll cannot overwrite exact external evidence");
  overlay.setDisplayedFrame(null);
  assert.deepEqual(boxes, [], "fallback thumbnail has no admitted identity");
});

test("camera calibration uses actual world camera rotation and rejects nonlevel or unverifiable ground", (t) => {
  const h = harness(t);
  const parent = new THREE.Group();
  parent.rotation.y = 0.4;
  parent.position.set(1, 2, 3);
  parent.add(h.camera);
  h.camera.rotation.set(0, 0, 0);
  h.camera.rotateX(0.12);
  h.camera.rotateZ(-0.2); // local negative Z is the optical forward direction
  h.camera.up.set(1, 0, 0); // lookAt setting, not the camera's rendered roll
  h.ego.ground = { heightM: 2, pitchRad: 0, rollRad: 0, twistM: 0 };
  h.ego.heading = -1;
  h.ego.otherActors = [{ x: 99 }];
  h.client.setPreviewEnabled(true);
  h.capture(0, () => 2);
  const { camera, ego } = h.client.latestFrame;
  const near = (value, expected) => assert.ok(Math.abs(value - expected) < 1e-10, `${value} != ${expected}`);
  near(camera.headingRad, 0.4 - Math.PI);
  near(camera.pitchRad, 0.12);
  near(camera.rollRad, 0.2);
  near(camera.position.y, 3.58);
  near(camera.groundY, 2.12);
  assert.equal(camera.geometrySupported, true);
  assert.deepEqual(Object.keys(ego).sort(), ["headingRad", "lengthM", "speedMps", "widthM", "x", "z"]);

  h.ego.ground.pitchRad = -0.07;
  h.capture(0.1);
  assert.equal(h.client.latestFrame.camera.geometrySupported, false);
  assert.equal(h.client.latestFrame.camera.groundY, 2.12);
  h.ego.ground.pitchRad = 0;
  h.capture(0.2, (_x, z) => 2 + 0.05 * z * z);
  assert.equal(h.client.latestFrame.camera.geometrySupported, false, "local flatness alone is insufficient on a grade");
  assert.equal(camera.geometrySupported, true, "an admitted frame retains its original geometry");
});

test("probeVisionCapabilities reports installed, missing-dependency, and unreachable states", async (t) => {
  const timeouts = [];
  const realTimeout = AbortSignal.timeout.bind(AbortSignal);
  t.mock.method(AbortSignal, "timeout", (ms) => {
    timeouts.push(ms);
    return realTimeout(ms);
  });
  let mode = "installed";
  const seenOptions = [];
  t.mock.method(globalThis, "fetch", async (url, options) => {
    assert.equal(url, "/api/vision/capabilities");
    seenOptions.push(options);
    if (mode === "installed") {
      return { ok: true, json: async () => ({ status: "disabled", available: false, error: null }) };
    }
    if (mode === "missing") {
      return {
        ok: true,
        json: async () => ({
          status: "disabled",
          available: false,
          error: "existing perception interpreter is missing",
        }),
      };
    }
    if (mode === "http503") {
      return new Response('{"error":"service unavailable"}', { status: 503 });
    }
    throw new Error("connect ECONNREFUSED");
  });

  assert.deepEqual(await probeVisionCapabilities(), {
    ok: true, installed: true, available: false, status: "disabled", error: null,
  });
  assert.equal(seenOptions[0].cache, "no-store");
  assert.equal(timeouts[0], 5000);

  mode = "missing";
  assert.deepEqual(await probeVisionCapabilities(), {
    ok: true,
    installed: false,
    available: false,
    status: "disabled",
    error: "existing perception interpreter is missing",
  });

  mode = "http503";
  assert.deepEqual(await probeVisionCapabilities(), {
    ok: false, installed: false, available: false, status: "unavailable", error: "service unavailable",
  });

  mode = "network";
  assert.deepEqual(await probeVisionCapabilities(), {
    ok: false, installed: false, available: false, status: "unavailable", error: "connect ECONNREFUSED",
  });
});

test("startup error while disabled does not send /api/vision/stop on retry and uses 25s timeout", async (t) => {
  const timeoutLog = [];
  const realTimeout = AbortSignal.timeout.bind(AbortSignal);
  t.mock.method(AbortSignal, "timeout", (ms) => {
    timeoutLog.push(ms);
    return realTimeout(ms);
  });
  let startAttempt = 0;
  let failUpload = false;
  const h = harness(t, (url, options) => {
    if (url === "/api/vision/start") {
      startAttempt++;
      if (startAttempt === 1) throw new Error("Vision worker startup timed out");
      return ready();
    }
    if ((url === "/api/vision/frame" || url.startsWith("/api/vision/state")) && failUpload) {
      throw new Error("Active worker disconnected");
    }
    return responseFor(url, options);
  });

  const first = await h.client.start();
  assert.equal(first.ok, false);
  assert.equal(h.client.enabled, false);
  assert.equal(h.client.status.status, "error");
  assert.equal(h.client.restartRequired, false);
  assert.ok(timeoutLog.includes(25000), "expected /api/vision/start to use 25000ms timeout");

  const second = await h.client.start();
  assert.equal(second.ok, true);
  assert.equal(h.client.enabled, true);
  assert.equal(
    h.requests.filter(({ url }) => url === "/api/vision/stop").length,
    0,
    "startup failure while enabled === false must not kill a warming worker with /api/vision/stop",
  );

  failUpload = true;
  h.capture(0.1);
  await until(() => h.client.status.status === "error");
  assert.equal(h.client.restartRequired, true);

  failUpload = false;
  const third = await h.client.start();
  assert.equal(third.ok, true);
  assert.equal(
    h.requests.filter(({ url }) => url === "/api/vision/stop").length,
    1,
    "fault on an active running stream must restart via /api/vision/stop",
  );
});

test("mountPhone disables text input when NLP health is offline and restores original placeholder when ready", async (t) => {
  const makeEl = (props = {}) => {
    const listeners = new Map();
    const attrs = new Map();
    return {
      hidden: false,
      disabled: false,
      value: "",
      textContent: "",
      placeholder: "",
      ...props,
      addEventListener(type, fn) {
        if (!listeners.has(type)) listeners.set(type, []);
        listeners.get(type).push(fn);
      },
      async dispatch(type, event = {}) {
        for (const fn of listeners.get(type) ?? []) await fn(event);
      },
      setAttribute(k, v) { attrs.set(k, v); },
      getAttribute(k) { return attrs.get(k); },
      focus() {},
    };
  };

  const submit = makeEl({ textContent: "Send" });
  const input = makeEl({ placeholder: "e.g. Take me to buy groceries" });
  const placeBtn = makeEl({ textContent: "السوق", disabled: false });
  const elements = {
    phoneToggleBtn: makeEl(),
    inGamePhone: makeEl({ hidden: true }),
    destinationInput: input,
    phoneStatus: makeEl(),
    destinationForm: {
      ...makeEl(),
      querySelector: (sel) => (sel === 'button[type="submit"]' ? submit : null),
    },
    phoneModelStatus: makeEl(),
    voiceBtn: makeEl(),
    phonePlaces: { children: [placeBtn] },
    inspectorPanel: makeEl({ hidden: true }),
    inspectorBtn: makeEl(),
    settingsPanel: makeEl({ hidden: true }),
    settingsBtn: makeEl(),
  };

  const prevWindow = globalThis.window;
  const prevDocument = globalThis.document;
  globalThis.window = {};
  globalThis.document = {
    getElementById: (id) => elements[id] ?? null,
    addEventListener() {},
  };
  t.after(() => {
    if (prevWindow === undefined) delete globalThis.window;
    else globalThis.window = prevWindow;
    if (prevDocument === undefined) delete globalThis.document;
    else globalThis.document = prevDocument;
  });

  let nlpMode = "offline";
  t.mock.method(globalThis, "fetch", async (url) => {
    assert.equal(url, "/api/nlp/health");
    if (nlpMode === "offline") return { ok: true, json: async () => ({ ready: false }) };
    if (nlpMode === "error") throw new Error("network down");
    return { ok: true, json: async () => ({ ready: true }) };
  });

  const phone = mountPhone({
    onDestination: () => true,
    getWorld: () => ({ environment: "metro" }),
    getPlaces: () => [],
  });

  await elements.phoneToggleBtn.dispatch("click");
  await flush();
  assert.equal(input.disabled, true);
  assert.equal(submit.disabled, true);
  assert.equal(input.placeholder, "NLP offline — choose a place below");
  assert.equal(placeBtn.disabled, false);
  phone.reset();
  assert.equal(submit.disabled, true, "reset while NLP is offline keeps submit disabled");

  elements.inGamePhone.hidden = true;
  nlpMode = "error";
  await elements.phoneToggleBtn.dispatch("click");
  await flush();
  assert.equal(input.disabled, true);
  assert.equal(submit.disabled, true);
  assert.equal(input.placeholder, "NLP offline — choose a place below");

  elements.inGamePhone.hidden = true;
  nlpMode = "ready";
  await elements.phoneToggleBtn.dispatch("click");
  await flush();
  assert.equal(input.disabled, false);
  assert.equal(submit.disabled, false);
  assert.equal(input.placeholder, "e.g. Take me to buy groceries");
});

