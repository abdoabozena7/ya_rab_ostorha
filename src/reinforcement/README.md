# Standalone Three.js Reinforcement Learning (`src/reinforcement/`)

This package implements the closed-loop Reinforcement Learning policies, tactical pursuit environment, deterministic safety shield, curriculum rollouts, and live neural network introspection, paired with `backend/reinforcement/`:

- **Domain Role & Active Model Contract**: `role-contract.js` (`metro-dispatch-ppo-v2` 14,116-parameter continuous Actor-Critic MLP in `public/threejs/pako-chase-ppo.json` + Tabular Q-Learning policies)
- **Metro Dispatch PPO & Pursuit Environment**: `pursuit-ppo.js`, `gta-pursuit-env.js`, `pursuit-controller.js`, `pursuit-shield.js`, `pursuit-evasion.js`, `pursuit-diagnostics.js`, `pursuit-route-context.js`, `observed-corridor-memory.js`
- **Tabular Q-Learning & Pack Pursuit Drills**: `policy.js`, `pack-driving.js`, `pack-drills.js`
- **Curriculum, Rollouts & Lab Worker**: `pursuit-rollouts.js`, `pursuit-session.js`, `pursuit-lab-worker.js`, `pursuit-lab-scenarios.js`, `pursuit-actor-recording.js`, `smart-escape-curriculum.js`, `smart-escape-scenarios.js`, `smart-escape-trials.js`, and observation/evasive planners (`pako-*.js`, `pursuit-pocket-scenario.js`, `pursuit-reverse-scenario.js`)
- **Read-Only Live Neural Telemetry**: `neural-telemetry.js` plus `inspectPursuitPolicy`, `forwardPursuitPolicy`, and `getLastDriverObservation` WeakMap hooks without mutating frozen policies or simulation state.

Strict SOLID / Clean-Code Boundary:
- Consumes 10 Hz first-return `PursuitScanner` range scans, ego kinematics, and static road-graph cues—never hidden line-of-sight-broken police coordinates or raw RGB camera tensors.
- Integrates Computer Vision only through the immutable `visual-prediction` crossing-brake DTO at the actuator boundary (`pursuit-controller.js`).
