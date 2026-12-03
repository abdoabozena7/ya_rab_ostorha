# Reinforcement Learning Backend (`backend/reinforcement/`)

`backend/reinforcement/` owns the Python-side Reinforcement Learning contracts, release-checkpoint verification, and isolated policy-training lifecycle for the standalone Three.js game. All modules use only the Python standard library so `python -S` entrypoints start without third-party dependencies.

## SOLID Module Responsibilities

- **`contracts.py` (Single Responsibility & Interface Segregation)**:
  - `verify_ppo_checkpoint(checkpoint_path=None, allowlist_path=None)`: Enforces bounded-byte reading (`MAX_CHECKPOINT_BYTES`), JSON schema validation, and SHA-256 + observation-profile allowlist matching against `config/pako-release-policies.json` (`ready`, `missing`, `unreadable`, `invalid`, `unapproved`).
  - `inspect_ppo_checkpoint(checkpoint_path=None, allowlist_path=None)`: Extracts read-only checkpoint metadata (`sha256`, `algorithm`, `observation`, `updates`, `transitions`, `parameterCount`) without executing weights.
  - `describe_rl_architecture(training_snapshot=None, *, root=ROOT)`: Publishes the canonical RL architecture manifest consumed by `GET /api/rl/status` and `GET /api/architecture`.
- **`training_service.py` (Single Responsibility & Dependency Inversion)**:
  - `PolicyTrainingService` (`TrainingJob` alias): Coordinates a single OS-file-leased (`output/policy-lab.lock`) Node.js worker (`tools/train-policy.mjs`) with injectable process/locator factories, bounded termination/kill reaping, and atomic evaluation-report matching (`trainEpisodes == episodes`).

## Relationship to Browser Runtime (`src/reinforcement/`)

- **Live Closed-Loop Execution (`src/reinforcement/`)**: Runs in the browser/WebWorker at simulation tick rate:
  - **Primary Pursuit Policy (`metro-dispatch-ppo-v2`)**: Continuous PPO Actor-Critic MLP (`583 -> 24 tanh -> 4 linear heads`, `14,116` parameters) in `src/reinforcement/pursuit-ppo.js`, consuming verified weights from `public/threejs/pako-chase-ppo.json`.
  - **Secondary Tactical & Speed Policies (`tabular-q-learning`)**: `pack-driving-q-v2` (`135 x 14` tactical maneuvers in `src/reinforcement/pack-driving.js`) and `lab-speed-v1` (`36 x 4` speed caps in `src/reinforcement/policy.js`, trained via `PolicyTrainingService`).
  - **Observation & Safety Shield**: Policies observe 10 Hz first-return `PursuitScanner` rays (`src/signal_processing/pursuit-scanner.js`), ego route clearance (`pursuit-route-context.js`), and observed corridor memory (`observed-corridor-memory.js`)—never hidden LOS police coordinates—under the deterministic guard in `pursuit-shield.js` and `pursuit-controller.js`.
- **CV-to-RL Separation**: `backend/reinforcement/` never shares simulator ground truth with `backend/computer_vision/`; camera detections cross into driving control exclusively through immutable visual-decision DTOs (`pedestrian crossing brake` and `PED SAFE Nitro hold`).
