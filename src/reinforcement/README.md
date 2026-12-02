# Standalone Three.js Reinforcement Learning (`src/reinforcement/`)

This directory houses the standalone Three.js reinforcement learning modules refactored out of `src/rl/` and `src/core/`:

- **Metro Dispatch PPO & Pursuit Environment**: `pursuit-ppo.js`, `gta-pursuit-env.js`, `pursuit-controller.js`, `pursuit-shield.js`, `pursuit-evasion.js`, `pursuit-diagnostics.js`, `pursuit-route-context.js`, `observed-corridor-memory.js`
- **Tabular Q-Learning & Pack Pursuit Drills**: `policy.js`, `pack-driving.js`, `pack-drills.js`
- **Curriculum, Rollouts & Lab Worker**: `pursuit-rollouts.js`, `pursuit-session.js`, `pursuit-lab-worker.js`, `pursuit-lab-scenarios.js`, `pursuit-actor-recording.js`, `smart-escape-curriculum.js`, `smart-escape-scenarios.js`, `smart-escape-trials.js`, and observation/evasive planners (`pako-*.js`, `pursuit-pocket-scenario.js`, `pursuit-reverse-scenario.js`)
- **Read-Only Introspection**: `neural-telemetry.js` plus `inspectPursuitPolicy`, `forwardPursuitPolicy`, and `getLastDriverObservation` WeakMap hooks for live neural telemetry without mutating frozen policies or simulation state.
