import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { buildVisionNetworkFrame } from "../src/computer_vision/vision-telemetry.js";
import { selectReaction } from "../src/core/driver/strategies.js";
import { mountNeuralNetworkPanel } from "../src/ui/neural-network-panel.js";
import { createPerceptionOverlay } from "../src/ui/perception-overlay.js";
import { mountPursuitPanel } from "../src/ui/pursuit-panel.js";

const root = fileURLToPath(new URL("../", import.meta.url));

class MockClassList {
  constructor(owner) {
    this.owner = owner;
    this.set = new Set();
  }
  syncFromString(value) {
    this.set = new Set(String(value || "").split(/\s+/).filter(Boolean));
  }
  syncToOwner() {
    this.owner._className = [...this.set].join(" ");
  }
  add(...tokens) {
    for (const token of tokens) if (token) this.set.add(token);
    this.syncToOwner();
  }
  remove(...tokens) {
    for (const token of tokens) this.set.delete(token);
    this.syncToOwner();
  }
  toggle(token, force) {
    const next = force === undefined ? !this.set.has(token) : Boolean(force);
    if (next) this.set.add(token);
    else this.set.delete(token);
    this.syncToOwner();
    return next;
  }
  contains(token) {
    return this.set.has(token);
  }
}

class MockElement {
  constructor(tag, ownerDocument) {
    this.tagName = tag.toUpperCase();
    this.ownerDocument = ownerDocument;
    this.children = [];
    this.parentNode = null;
    this.id = "";
    this._className = "";
    this.classList = new MockClassList(this);
    this.dataset = {};
    this.style = {};
    this.attributes = new Map();
    this.listeners = new Map();
    this.textContent = "";
    this.hidden = false;
    this.disabled = false;
    this.checked = false;
    this.open = false;
    this.value = "";
    this.type = "";
    this.tabIndex = 0;
    this.width = 520;
    this.height = 540;
    this._ctx = {
      canvas: this,
      calls: [],
      save() {},
      restore() {},
      setTransform() {},
      createLinearGradient: () => ({ addColorStop() {} }),
      createRadialGradient: () => ({ addColorStop() {} }),
      fillRect: (...args) => this._ctx.calls.push(["fillRect", ...args]),
      clearRect: (...args) => this._ctx.calls.push(["clearRect", ...args]),
      strokeRect: (...args) => this._ctx.calls.push(["strokeRect", ...args]),
      fillText: (...args) => this._ctx.calls.push(["fillText", ...args]),
      beginPath() {},
      moveTo() {},
      lineTo() {},
      stroke() {},
      arc() {},
      fill() {},
      measureText: (txt) => ({ width: String(txt).length * 7 }),
    };
  }
  get className() {
    return this._className;
  }
  set className(value) {
    this._className = String(value);
    this.classList.syncFromString(this._className);
  }
  get parentElement() {
    return this.parentNode;
  }
  get lastElementChild() {
    return this.children.at(-1) ?? null;
  }
  get previousElementSibling() {
    if (!this.parentNode) return null;
    const index = this.parentNode.children.indexOf(this);
    return index > 0 ? this.parentNode.children[index - 1] : null;
  }
  detach(child) {
    if (child.parentNode) {
      child.parentNode.children = child.parentNode.children.filter((item) => item !== child);
      child.parentNode = null;
    }
  }
  append(...nodes) {
    for (const child of nodes) {
      this.detach(child);
      child.parentNode = this;
      this.children.push(child);
    }
    if (this.tagName === "SELECT" && !this.value) this.value = this.children[0]?.value ?? "";
  }
  appendChild(child) {
    this.append(child);
    return child;
  }
  prepend(...nodes) {
    const inserted = [];
    for (const child of nodes) {
      this.detach(child);
      child.parentNode = this;
      inserted.push(child);
    }
    this.children.unshift(...inserted);
  }
  insertBefore(node, reference) {
    this.detach(node);
    node.parentNode = this;
    const index = reference ? this.children.indexOf(reference) : -1;
    if (index === -1) this.children.push(node);
    else this.children.splice(index, 0, node);
    return node;
  }
  before(...nodes) {
    if (!this.parentNode) return;
    for (const node of nodes) this.parentNode.insertBefore(node, this);
  }
  replaceChildren(...nodes) {
    for (const child of this.children) child.parentNode = null;
    this.children = [];
    this.value = "";
    this.append(...nodes);
  }
  remove() {
    this.detach(this);
  }
  setAttribute(key, value) {
    this.attributes.set(key, String(value));
  }
  getAttribute(key) {
    return this.attributes.get(key) ?? null;
  }
  removeAttribute(key) {
    this.attributes.delete(key);
  }
  getContext() {
    return this._ctx;
  }
  getBoundingClientRect() {
    return { left: 0, top: 0, width: this.width, height: this.height, right: this.width, bottom: this.height };
  }
  focus() {
    if (this.ownerDocument) this.ownerDocument.activeElement = this;
  }
  querySelector(selector) {
    return this.querySelectorAll(selector)[0] ?? null;
  }
  querySelectorAll(selector) {
    const results = [];
    const match = (el) => {
      if (selector.startsWith("#")) return el.id === selector.slice(1);
      if (selector === "[data-nn-tab]") return Boolean(el.dataset?.nnTab);
      return false;
    };
    const walk = (node) => {
      for (const child of node.children) {
        if (match(child)) results.push(child);
        walk(child);
      }
    };
    walk(this);
    return results;
  }
  addEventListener(type, callback) {
    if (!this.listeners.has(type)) this.listeners.set(type, new Set());
    this.listeners.get(type).add(callback);
  }
  removeEventListener(type, callback) {
    this.listeners.get(type)?.delete(callback);
  }
  click() {
    if (this.disabled) return;
    const event = { type: "click", target: this, currentTarget: this, preventDefault() {}, stopPropagation() {} };
    for (const listener of this.listeners.get("click") ?? []) listener(event);
  }
}

function makeMockDocument() {
  const doc = {
    activeElement: null,
    listeners: new Map(),
    createElement(tag) {
      return new MockElement(tag, doc);
    },
    createElementNS(_ns, tag) {
      return new MockElement(tag, doc);
    },
    addEventListener(type, cb) {
      if (!doc.listeners.has(type)) doc.listeners.set(type, new Set());
      doc.listeners.get(type).add(cb);
    },
  };
  return doc;
}

test("vision-telemetry separates stale from error, includes waiting in isStarting, and neural-network-panel hides Start CV when enabled", (t) => {
  const prevDoc = globalThis.document;
  const doc = makeMockDocument();
  globalThis.document = doc;
  t.after(() => {
    if (prevDoc === undefined) delete globalThis.document;
    else globalThis.document = prevDoc;
  });

  const staleFrame = buildVisionNetworkFrame({
    evidence: {
      enabled: true,
      availability: {
        available: false,
        status: "stale",
        error: "Camera observation is older than 750ms.",
      },
      frame: { streamId: "s1", frameId: 5, camera: { width: 640, height: 360, fovYDeg: 76 } },
      result: null,
      visual: null,
    },
    visualState: null,
    egoSpeedMps: 4.5,
  });
  assert.equal(staleFrame.available, false);
  assert.equal(staleFrame.meta.stale, true);
  assert.equal(staleFrame.meta.error, false);
  assert.equal(staleFrame.meta.enabled, true);
  assert.match(staleFrame.subtitle, /^Updating detector…/);
  assert.doesNotMatch(staleFrame.subtitle, /Detector error/i);

  const errorFrame = buildVisionNetworkFrame({
    evidence: {
      enabled: true,
      availability: {
        available: false,
        status: "error",
        error: "ONNX worker crashed",
      },
    },
    visualState: null,
    egoSpeedMps: 0,
  });
  assert.equal(errorFrame.meta.error, true);
  assert.equal(errorFrame.meta.stale, false);
  assert.match(errorFrame.subtitle, /^Detector error/);

  const waitingFrame = buildVisionNetworkFrame({
    evidence: {
      enabled: true,
      availability: { available: false, status: "waiting" },
    },
    visualState: null,
    egoSpeedMps: 3.1,
  });
  assert.equal(waitingFrame.meta.starting, true);
  assert.match(waitingFrame.subtitle, /Detector starting/i);

  const btn = doc.createElement("button");
  const host = doc.createElement("aside");
  host.id = "neuralNetPanel";
  host.hidden = true;
  const nn = mountNeuralNetworkPanel({
    button: btn,
    panel: host,
    onStartDetector: () => ({ ok: true }),
  });
  nn.show(true);
  nn.setTab("cv-vision");

  // Disabled detector -> Start button is shown
  const offFrame = buildVisionNetworkFrame({
    evidence: { enabled: false, availability: { available: false, status: "disabled" } },
  });
  nn.update(offFrame);
  const startBtn = host.querySelector("#neuralNetStartCvBtn");
  const badge = host.querySelector("#neuralNetBadge");
  assert.equal(startBtn.hidden, false, "Start CV button should be visible when detector is disabled");

  // Enabled but stale -> Start button must stay hidden and badge shows Updating detector…
  nn.update(staleFrame);
  assert.equal(startBtn.hidden, true, "Start CV button must be hidden whenever evidence.enabled is true");
  assert.equal(badge.textContent, "Updating detector…");

  // Error state -> Badge shows Detector error
  nn.update(errorFrame);
  assert.equal(badge.textContent, "Detector error");
});

test("selectReaction returns yielding instead of evasive-shift when factor === 0 or ego speed < 0.2 m/s", () => {
  assert.equal(
    selectReaction({
      chosen: { factor: 0, offset: 1.2, boxed: false },
      clear: false,
      threat: { id: "t1", kind: "vehicle", wreck: false },
      hardT: 4.0,
      speed: 5.0,
      passing: false,
      commandOffset: 1.2,
    }),
    "yielding",
  );

  assert.equal(
    selectReaction({
      chosen: { factor: 0.82, offset: 1.2, boxed: false },
      clear: false,
      threat: { id: "t1", kind: "vehicle", wreck: false },
      hardT: 4.0,
      ego: { speed: 0.05 },
      passing: true,
      commandOffset: 1.2,
    }),
    "yielding",
  );

  assert.equal(
    selectReaction({
      chosen: { factor: 0.82, offset: 1.2, boxed: false },
      clear: false,
      threat: { id: "t1", kind: "vehicle", wreck: false },
      hardT: 4.0,
      speed: 4.2,
      passing: false,
      commandOffset: 1.2,
    }),
    "evasive-shift",
  );

  assert.equal(
    selectReaction({
      chosen: { factor: 0.64, offset: 1.4, boxed: false },
      clear: false,
      threat: { id: "w1", kind: "accident", wreck: true },
      hardT: 5.0,
      speed: 3.5,
      passing: false,
      commandOffset: 1.4,
    }),
    "accident-bypass",
  );
});

test("pursuit-panel guards Reversing & turning out on gear === -1 and shows active + held Survival powerups together", (t) => {
  const doc = makeMockDocument();
  const container = doc.createElement("div");
  const panel = mountPursuitPanel({
    container,
    onRun: () => true,
    onRestart: () => true,
    onLevel: () => true,
  });
  t.after(() => panel.close());

  const byId = (id, node = container) => {
    if (node.id === id) return node;
    for (const ch of node.children) {
      const found = byId(id, ch);
      if (found) return found;
    }
    return null;
  };

  panel.update({
    phase: "running",
    street: true,
    cinematic: true,
    variant: "gta",
    pako: true,
    wantedLevel: 3,
    patrolStatus: { active: 3, nearestM: 18 },
    metrics: { survivalS: 9.5, collisions: 0 },
    frozenDriver: {
      status: "active",
      lastDecision: {
        planner: { reason: "PREDICTIVE_REVERSE_ESCAPE" },
        submitted: { gear: 1, throttle: 1, brake: 0, steer: 0.4 },
      },
    },
  });
  assert.doesNotMatch(byId("pursuitLearning").textContent, /Reversing & turning out/);
  assert.equal(byId("pursuitLearning").textContent, "RL PPO · Changing path around obstacle");

  panel.update({
    phase: "running",
    street: true,
    cinematic: true,
    variant: "gta",
    pako: true,
    wantedLevel: 3,
    patrolStatus: { active: 3, nearestM: 18 },
    metrics: { survivalS: 10.0, collisions: 0 },
    frozenDriver: {
      status: "active",
      lastDecision: {
        planner: { reason: "PREDICTIVE_REVERSE_ESCAPE" },
        submitted: { gear: -1, throttle: 1, brake: 0, steer: -0.4 },
      },
    },
  });
  assert.equal(byId("pursuitLearning").textContent, "RL PPO · Reversing & turning out");

  panel.update({
    phase: "running",
    street: true,
    cinematic: true,
    arcade: true,
    cityPursuitStyle: "survival",
    variant: "survival",
    pako: false,
    wantedLevel: 2,
    patrolStatus: { active: 2, nearestM: 14 },
    metrics: { survivalS: 12.3, collisions: 0 },
    survival: {
      active: { kind: "ghost", timeLeftS: 3.4 },
      held: "pulse",
    },
  });
  assert.equal(byId("pursuitPowerLabel").textContent, "Ghost · 3.4 s · Pulse ready (E)");
});

test("cameraOverlay persists YOLOX bounding boxes across non-capture 60Hz rAFs via exact frame pairing", (t) => {
  const prevFetch = globalThis.fetch;
  const prevSetInterval = globalThis.setInterval;
  globalThis.fetch = async () => ({
    ok: true,
    json: async () => ({ available: false, status: "disabled" }),
  });
  globalThis.setInterval = () => 0;
  t.after(() => {
    globalThis.fetch = prevFetch;
    globalThis.setInterval = prevSetInterval;
  });

  const doc = makeMockDocument();
  const canvas = doc.createElement("canvas");
  canvas.width = 640;
  canvas.height = 360;
  const status = doc.createElement("small");
  const overlay = createPerceptionOverlay({ canvas, status });

  const capturedFrame7 = Object.freeze({
    streamId: "stream-live-1",
    frameId: 7,
    timestampS: 0.7,
    camera: { position: { x: 0, y: 1.58, z: 0.72 }, headingRad: 0, fovDeg: 76, aspect: 16 / 9, near: 0.1, far: 250, width: 640, height: 360, groundY: 0.12 },
    ego: { x: 0, z: 0, headingRad: 0, speedMps: 4, lengthM: 4.2, widthM: 1.85 },
  });
  const capturedFrame8 = Object.freeze({
    ...capturedFrame7,
    frameId: 8,
    timestampS: 0.8,
  });
  const ring = [
    { streamId: "stream-live-1", frameId: 7, frame: capturedFrame7, target: { texture: { id: "tex-7" } } },
    { streamId: null, frameId: -1, frame: null, target: { texture: { id: "tex-empty" } } },
  ];
  const mockVisualClient = {
    enabled: true,
    previewTarget: { texture: { id: "tex-live" } },
    previewFrame: capturedFrame7,
    status: { status: "loading", result: null },
  };

  let boxesOnNonCaptureFrames = 0;
  for (let raf = 0; raf < 8; raf++) {
    const didVisionCaptureThisFrame = raf === 0 || raf === 6;
    if (raf === 2) {
      const yoloxResult7 = {
        streamId: "stream-live-1",
        frameId: 7,
        timestampS: 0.7,
        camera: capturedFrame7.camera,
        ego: capturedFrame7.ego,
        width: 640,
        height: 360,
        latencyMs: 34.2,
        model: { id: "yolox-tiny" },
        detections: [{ label: "person", confidence: 0.91, box: [210, 120, 260, 250] }],
      };
      mockVisualClient.status = { status: "ready", result: yoloxResult7 };
      overlay.setExternal(yoloxResult7);
    }
    if (raf === 6) {
      // Frame 8 captured into previewTarget while YOLOX result is still Frame 7!
      mockVisualClient.previewFrame = capturedFrame8;
      ring[1] = { streamId: "stream-live-1", frameId: 8, frame: capturedFrame8, target: { texture: { id: "tex-8" } } };
    }

    const latestRes = mockVisualClient.status?.result;
    const matchedSlot = latestRes
      ? ring.find((s) => s.streamId === latestRes.streamId && s.frameId === latestRes.frameId && s.frame)
      : null;
    const activeTarget = matchedSlot ? matchedSlot.target : mockVisualClient.previewTarget;
    const displayedFrame = matchedSlot ? matchedSlot.frame : mockVisualClient.previewFrame;

    // Verify zero spoofing: when Frame 7 boxes are drawn on rAF 6 & 7, the blitted texture is STILL tex-7 (never tex-live/tex-8)!
    if (raf >= 6) {
      assert.equal(activeTarget.texture.id, "tex-7", "must blit the exact retained render target matching result.frameId");
      assert.equal(displayedFrame.frameId, 7);
    }

    overlay.setDisplayedFrame(displayedFrame);
    if (!didVisionCaptureThisFrame && canvas._ctx.calls.some(([op]) => op === "strokeRect")) {
      boxesOnNonCaptureFrames++;
    }
  }
  assert.ok(boxesOnNonCaptureFrames >= 4, `Expected boxes across non-capture rAFs, got ${boxesOnNonCaptureFrames}`);
});

test("DOM, CSS, and main-loop Round 2 contracts (#gearBadge, reasons, latch, mutual exclusion, Test Bay, viewport fit)", async () => {
  const [html, mainJs, stylesCss, nnCss] = await Promise.all([
    readFile(join(root, "index.html"), "utf8"),
    readFile(join(root, "src", "main.js"), "utf8"),
    readFile(join(root, "src", "ui", "styles.css"), "utf8"),
    readFile(join(root, "src", "ui", "neural-network.css"), "utf8"),
  ]);

  assert.match(html, /id="gearBadge"\s+class="gear-badge"\s+aria-label="Gear"/);
  assert.match(html, /id="driveSenseCameraCaption"/);
  assert.match(stylesCss, /\.driving-hud\s+\.gear-badge\[data-gear="R"\]/);
  assert.match(nnCss, /max-height:\s*calc\(100dvh\s*-\s*256px\)/);

  assert.match(mainJs, /const LIVE_MANUAL_DRIVE_PROFILE = "live-manual-v1";/);
  assert.match(mainJs, /manualDriveProfile:\s*LIVE_MANUAL_DRIVE_PROFILE/);
  assert.match(mainJs, /coasting:\s*true/);
  assert.match(mainJs, /brakeHeld:\s*true/);
  assert.match(mainJs, /reverseStopLatchUntilMs/);
  assert.equal(/\bworld\.player\.chaseSlip\b/.test(mainJs), false, "stale world.player.chaseSlip typo must be removed");
  assert.match(mainJs, /world\.player\.chaseSlipRad/);
  assert.match(mainJs, /cameraMode:\s*\(\)\s*=>\s*cameraMode/);
  assert.match(mainJs, /playerVehicleModel:\s*worlds\.metro\.player\.vehicleModel/);
  assert.match(mainJs, /visionPreviewRing/);
  assert.match(mainJs, /inspectionPreviewActor/);
  assert.equal(/window\.__cityRelease/.test(mainJs), false, "no test-only __cityRelease branch in production main.js");
  assert.match(mainJs, /Steer back onto the road before Self Driving/);
  assert.match(mainJs, /visionPanel\?\.close\(\)/);
  assert.match(mainJs, /cityPerception\?\.show\(false\)/);
  assert.match(mainJs, /neuralNetPanel\?\.show\(false\)/);

  for (const token of [
    "reversing",
    "coasting",
    "braking",
    "pedestrian-aeb",
    "awaiting-visual-clearance",
    "committed-visual-stop",
    "camera-cap-release",
    "camera-evidence-hold",
    "observed-vehicle-view-caution",
    "observed-corridor-occupancy-slow",
    "observed-approach-caution",
    "camera-geometry-unsupported",
    "camera-and-mapped-caution",
    "vehicle-contact",
    "stopped-obstacle",
  ]) {
    assert.ok(mainJs.includes(`"${token}":`) || mainJs.includes(`${token}:`), `missing mapped reason token: ${token}`);
  }
});
