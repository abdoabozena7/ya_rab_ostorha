import test from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../", import.meta.url));

test("domain folders separate reinforcement and computer_vision cleanly without duplicate src/rl", async () => {
  assert.equal(existsSync(join(root, "src", "reinforcement", "pursuit-ppo.js")), true);
  assert.equal(existsSync(join(root, "src", "reinforcement", "gta-pursuit-env.js")), true);
  assert.equal(existsSync(join(root, "src", "reinforcement", "policy.js")), true);
  assert.equal(existsSync(join(root, "src", "reinforcement", "pack-driving.js")), true);
  assert.equal(existsSync(join(root, "src", "reinforcement", "neural-telemetry.js")), true);
  assert.equal(existsSync(join(root, "src", "rl")), false, "legacy src/rl folder must be moved to src/reinforcement");

  assert.equal(existsSync(join(root, "src", "computer_vision", "visual-prediction.js")), true);
  assert.equal(existsSync(join(root, "src", "computer_vision", "visual-speed-policy.js")), true);
  assert.equal(existsSync(join(root, "src", "computer_vision", "vision-scenarios.js")), true);
  assert.equal(existsSync(join(root, "src", "computer_vision", "body-path-evidence.js")), true);
  assert.equal(existsSync(join(root, "src", "computer_vision", "camera-readback.js")), true);
  assert.equal(existsSync(join(root, "src", "computer_vision", "camera-evidence.js")), true);
  assert.equal(existsSync(join(root, "src", "computer_vision", "vision-telemetry.js")), true);
  assert.equal(existsSync(join(root, "src", "computer_vision", "role-contract.js")), true);
  assert.equal(existsSync(join(root, "src", "reinforcement", "role-contract.js")), true);

  assert.equal(existsSync(join(root, "backend", "reinforcement", "contracts.py")), true);
  assert.equal(existsSync(join(root, "backend", "reinforcement", "training_service.py")), true);
  assert.equal(existsSync(join(root, "backend", "computer_vision", "contracts.py")), true);
  assert.equal(existsSync(join(root, "backend", "computer_vision", "detector.py")), true);
  assert.equal(existsSync(join(root, "backend", "computer_vision", "focus_fusion.py")), true);
  assert.equal(existsSync(join(root, "backend", "computer_vision", "worker.py")), true);
  assert.equal(existsSync(join(root, "backend", "computer_vision", "transport.py")), true);
  assert.equal(existsSync(join(root, "backend", "computer_vision", "service.py")), true);
  assert.equal(existsSync(join(root, "backend", "carla")), false, "unused CARLA backend must be removed");
  assert.equal(existsSync(join(root, "backend", "gta")), false, "unused GTA backend must be removed");
});

test("PPO neural telemetry reproduces exact real forward-pass activations, linear heads, and synaptic flux conservation", async () => {
  const { freezePursuitPolicy, PursuitPpo } = await import("../src/reinforcement/pursuit-ppo.js");
  const { buildPpoNetworkFrame } = await import("../src/reinforcement/neural-telemetry.js");
  const raw = JSON.parse(await readFile(join(root, "public", "threejs", "pako-chase-ppo.json"), "utf8"));
  const frozen = freezePursuitPolicy(raw);
  const trainable = new PursuitPpo(null, raw);
  const inputLen = trainable.layout.INPUT;
  const obs = new Float32Array(inputLen);
  for (let i = 0; i < inputLen; i++) {
    obs[i] = Math.sin(i * 0.37) * 0.65;
  }

  const expectedHidden = new Float64Array(24);
  const expectedPreHidden = new Float64Array(24);
  for (let h = 0; h < 24; h++) {
    let sum = raw.weights[trainable.layout.HIDDEN_BIAS + h];
    for (let j = 0; j < inputLen; j++) {
      sum += obs[j] * raw.weights[h * inputLen + j];
    }
    expectedPreHidden[h] = sum;
    expectedHidden[h] = Math.tanh(sum);
  }
  const expectedOut = new Float64Array(4);
  for (let head = 0; head < 4; head++) {
    let sum = raw.weights[trainable.layout.OUTPUT_BIAS + head];
    for (let h = 0; h < 24; h++) {
      sum += expectedHidden[h] * raw.weights[trainable.layout.OUTPUT_WEIGHTS + head * 24 + h];
    }
    expectedOut[head] = sum;
  }

  const frame = buildPpoNetworkFrame({ policy: frozen, obs, mode: "active-control" });
  assert.equal(frame.kind, "ppo");
  assert.equal(frame.layers.length, 4);
  const [inputLayer, hiddenLayer, headLayer, outputLayer] = frame.layers;
  assert.equal(inputLayer.nodes.length, 20);
  assert.equal(hiddenLayer.nodes.length, 24);
  assert.equal(headLayer.nodes.length, 4);
  assert.ok(outputLayer.nodes.length >= 8);

  for (let h = 0; h < 24; h++) {
    assert.ok(Math.abs(hiddenLayer.nodes[h].rawValue - expectedHidden[h]) < 1e-9, `hidden[${h}] mismatch`);
    const incomingFlux = frame.edges
      .filter((edge) => edge.fromLayer === 0 && edge.toIndex === h)
      .reduce((acc, edge) => acc + edge.flux, 0);
    const reconstructedPre = hiddenLayer.nodes[h].bias + incomingFlux;
    assert.ok(
      Math.abs(reconstructedPre - expectedPreHidden[h]) < 1e-9,
      `exact synaptic flux conservation failed at hidden[${h}]: ${reconstructedPre} vs ${expectedPreHidden[h]}`,
    );
  }

  for (let head = 0; head < 4; head++) {
    assert.ok(Math.abs(headLayer.nodes[head].rawValue - expectedOut[head]) < 1e-9, `head[${head}] mismatch`);
    const incomingHeadFlux = frame.edges
      .filter((edge) => edge.fromLayer === 1 && edge.toIndex === head)
      .reduce((acc, edge) => acc + edge.flux, 0);
    assert.ok(
      Math.abs(headLayer.nodes[head].bias + incomingHeadFlux - expectedOut[head]) < 1e-9,
      `exact head flux conservation failed at head[${head}]`,
    );
  }
});

test("Q-policy and CV vision telemetry respect strict boundaries and expose real model values", async () => {
  const { starterPackPolicy } = await import("../src/reinforcement/pack-driving.js");
  const { buildQPolicyNetworkFrame } = await import("../src/reinforcement/neural-telemetry.js");
  const { buildVisionNetworkFrame } = await import("../src/computer_vision/vision-telemetry.js");

  const packPolicy = starterPackPolicy();
  const qFrame = buildQPolicyNetworkFrame({
    packCheckpoint: packPolicy,
    stateKey: "pack-v1:front:1:slow:2",
    selectedIndex: 2,
  });
  assert.equal(qFrame.kind, "q-policy");
  assert.equal(qFrame.layers.at(-1).nodes.length, 14);
  assert.equal(qFrame.layers.at(-1).nodes[2].selected, true);

  const disabledCv = buildVisionNetworkFrame({
    evidence: { enabled: false, availability: { available: false, status: "disabled" }, frame: null, result: null, visual: null },
    visualState: null,
    egoSpeedMps: 6.2,
  });
  assert.equal(disabledCv.kind, "cv-vision");
  assert.equal(disabledCv.available, false);
  assert.match(disabledCv.subtitle, /detector off|disabled|standby/i);

  const activeCv = buildVisionNetworkFrame({
    evidence: {
      enabled: true,
      availability: { available: true, status: "ready" },
      frame: { streamId: "s1", frameId: 12, simulationTimeS: 2.0, camera: { width: 640, height: 360, fovYDeg: 76, groundY: 0.12, position: { x: 0, y: 1.4, z: 1.8 } } },
      result: {
        streamId: "s1", frameId: 12, latencyMs: 28.4,
        model: { id: "YOLOX-Tiny / COCO" },
        detections: [
          { label: "person", confidence: 0.88, box: [290, 140, 330, 250] },
          { label: "vehicle", confidence: 0.76, box: [120, 150, 220, 230] },
        ],
      },
      visual: null,
    },
    visualState: {
      available: true, status: "ready", streamId: "s1", frameId: 12, ageMs: 32,
      projectedDetections: 2,
      tracks: [{ id: "t-1", label: "person", reliable: true, velocity: { x: -0.9, z: 0.1 }, uncertaintyM: 0.18 }],
      forecasts: [{ trackId: "t-1", label: "person", conflict: true, qualified: true, crossingTimeS: 1.6 }],
      decision: { available: true, brake: true, targetSpeedMps: 0, reason: "observed-person-crossing-conflict", confidence: 0.88 },
    },
    egoSpeedMps: 7.5,
  });
  assert.equal(activeCv.available, true);
  const outNodes = activeCv.layers.at(-1).nodes;
  assert.ok(outNodes.some((node) => node.selected && /brake|stop|conflict/i.test(node.label)));

  const staleOrErrorCv = buildVisionNetworkFrame({
    evidence: {
      enabled: true,
      availability: { available: false, status: "error", result: null },
      frame: null,
      result: null,
      visual: null,
    },
    visualState: { available: true, status: "ready", streamId: "s1", frameId: 12 },
    egoSpeedMps: 4.0,
  });
  assert.equal(staleOrErrorCv.available, false, "faulted/stale availability must never report live perception");
  assert.equal(staleOrErrorCv.mode, "standby");
});

test("compact <20-input PPO schemas and unloaded standby PPO frames produce finite activations", async () => {
  const { PursuitPpo } = await import("../src/reinforcement/pursuit-ppo.js");
  const { buildPpoNetworkFrame } = await import("../src/reinforcement/neural-telemetry.js");

  const compactPpo = new PursuitPpo("compact-seed", null, "pako-junction-intent-v1");
  const compactObs = new Float32Array(compactPpo.layout.INPUT);
  for (let i = 0; i < compactObs.length; i++) compactObs[i] = (i - 7) * 0.08;
  const compactFrame = buildPpoNetworkFrame({ policy: compactPpo, obs: compactObs, mode: "shadow" });
  assert.equal(compactFrame.layers[0].nodes.length, compactPpo.layout.INPUT);
  assert.ok(compactFrame.layers[0].nodes.every((n) => Number.isFinite(n.activation) && Number.isFinite(n.rawValue)));

  const standbyFrame = buildPpoNetworkFrame({ policy: null, obs: null, mode: "standby" });
  assert.equal(standbyFrame.available, false);
  assert.equal(standbyFrame.layers[1].nodes.length, 24);
});
