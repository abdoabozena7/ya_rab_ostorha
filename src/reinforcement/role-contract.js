/**
 * Explicit Reinforcement Learning domain contract (Single Responsibility & Interface Segregation).
 *
 * Defines the primary continuous PPO Actor-Critic network, secondary Tabular Q-Learning
 * policies, ego-centric observation boundary, and deterministic safety shield contract.
 */

export const RL_PRIMARY_PPO_MODEL = Object.freeze({
  id: "metro-dispatch-ppo-v2",
  algorithm: "proximal-policy-optimization-actor-critic",
  observationSchema: "dispatch-route-v2",
  inputDimension: 583,
  hiddenUnits: 24,
  hiddenActivation: "tanh",
  outputHeads: Object.freeze(["steer", "effort", "brake", "value"]),
  parameterCount: 14116,
  checkpointPath: "public/threejs/pako-chase-ppo.json",
  allowlistPath: "config/pako-release-policies.json",
});

export const RL_SECONDARY_Q_POLICIES = Object.freeze([
  Object.freeze({
    id: "pack-driving-q-v2",
    algorithm: "tabular-q-learning",
    stateCount: 135,
    actionCount: 14,
    module: "src/reinforcement/pack-driving.js",
    role: "Discrete tactical maneuver selection for Pack/Hunt pursuit drills",
  }),
  Object.freeze({
    id: "lab-speed-v1",
    algorithm: "tabular-q-learning",
    stateCount: 36,
    actionCount: 4,
    module: "src/reinforcement/policy.js",
    role: "Longitudinal cruise-speed scaling trained via backend/reinforcement/training_service.py",
  }),
]);

export const RL_DOMAIN_ROLE = Object.freeze({
  domain: "reinforcement_learning",
  summary:
    "Closed-loop tactical pursuit evasion and maneuver/speed control from ego-centric 10 Hz range scans and road-graph route context, bounded by a deterministic physical safety shield.",
  allowedInputs: Object.freeze([
    "10 Hz first-return PursuitScanner range rays and observed tracks",
    "ego vehicle kinematics (speed, steer, slip, curb support, Nitro charge)",
    "static road-graph route clearance cues & observed corridor memory",
    "immutable CV visual-prediction crossing-brake DTO at the actuator boundary",
  ]),
  forbiddenInputs: Object.freeze([
    "unobserved police coordinates when line-of-sight contact is zero",
    "raw RGB camera tensors or Computer Vision ONNX internals",
  ]),
});
