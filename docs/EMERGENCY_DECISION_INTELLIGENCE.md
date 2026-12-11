# Autonomous Emergency Decision Intelligence (`emergency-intelligence-v1`)

> **Research Prototype Disclaimer:** This system is a simulation-based autonomous emergency decision and shared-authority intervention research prototype built inside the standalone Three.js `ya_rab_ostorha` environment. It is **not** a certified automotive safety system (ISO 26262 / ISO 21448 SOTIF) and does not provide real-world road-safety guarantees.

---

## 1. Mission & Latest-Commit Baseline Audit

### 1.1 Mission Scope
Rather than treating emergency avoidance as an isolated single-obstacle reflex (slamming brakes at a bumper threshold or jerking into an unchecked adjacent lane), `emergency-intelligence-v1` models **multi-vehicle, multi-step societal emergency prevention** for human-driven vehicles:

1. **Normal human authority** remains untouched during safe manual driving (`0.00%` false-positive takeovers across peaceful & normal traffic benchmarks and held-out traps).
2. **Deployable legal perception** fuses the 10 Hz 360° first-return range scan, ego odometry, road/barrier geometry, and optional front-camera detections into tracked participants with relative kinematics, covariance uncertainty, and occlusion shadow cones—with **zero runtime access to `world.actors` or scenario identifiers**.
3. **Receding-horizon multi-step decision intelligence** evaluates 15 staged 3-phase recovery strategies (`0..0.65 s` immediate clearance, `0.65..1.45 s` lane capture/transition, `1.45..2.40 s` stabilization/calming) over multi-modal world-model rollouts, explicitly balancing frontal, rear-chain, lateral, VRU, heavy-mass/tanker, road-boundary, yaw-stability, occlusion-phantom, and CVaR90 tail risk.
4. **Closed-loop replanning & 8-state shared-authority handover** continuously revises plans when escape corridors close or participants deviate, enforces an independent kinematic/barrier/VRU/rear-pileup safety layer, stabilizes yaw & speed, and smoothly blends authority back to the human driver.

### 1.2 Latest-Commit Baseline Audit (`3dcc6228637fcc476c12f96f83edb7a7b10175c6`)

| Capability | Pre-Transformation Status (`3dcc6228`) | Concrete Defect / Gap Identified | `emergency-intelligence-v1` Resolution |
| --- | --- | --- | --- |
| **Runtime Observation Legality** | Partial (`recognizeDrivingEnvironment` was sensor-only, **but** `stepSequentialDecisionCoPilot` called `evaluateDecisionCounterfactuals(world)` -> `extractNearbySimulationState(world)`) | **Critical Oracle Leak:** Runtime counterfactual scoring read `world.actors` ground-truth positions/velocities directly (`src/reinforcement/decision-arena.js`). | Replaced at runtime by `createSensorWorldEstimator` (`src/reinforcement/emergency-world-state.js`), stamping `LEGAL_SENSOR_FUSION` and throwing if `GROUND_TRUTH_ORACLE` reaches deployable controllers. |
| **Multi-Step Planning & Replanning** | Open-loop 138-tick (`2.3 s`) fixed lock (`src/reinforcement/sequential-copilot.js`) | Committed open-loop to a 3-phase script without closed-loop replanning when a gap closed or an adjacent vehicle cut in mid-maneuver. | `createEmergencyReplanner` (`src/reinforcement/emergency-decision-candidates.js`) monitors corridor passability, Kalman innovation deviations, and receding-horizon risk spikes every tick. |
| **Human-AI Authority & Handover** | Binary manual vs AI toggle (`I` / `Space`) | No graduated warning, pre-arming, active stabilization, minimum-risk fallback, or smooth steering/brake blend-out back to the human driver. | 8-state `EmergencyInterventionFsm` + `certifyActionWithIndependentSafetyLayer` (`src/core/emergency-intervention-fsm.js`). |
| **World Model & Occlusion Reasoning** | Constant-velocity ground-truth extrapolation | Treated unobserved blind zones behind large trucks/buses as guaranteed empty space; no separate prediction RMSE vs decision collision tracking. | 3 world models (`deterministicKinematic`, `probabilisticMultiMode`, `LearnedResidualWorldModel`) + shadow-cone phantom contingency evaluation + standalone prediction evaluator. |
| **Temporal RL Policy & Curriculum** | Feed-forward 32-dim MLP (`tactical-decision-model-v1.json`) & 24-tanh pursuit PPO (`pako-chase-ppo.json`) | No recurrent memory for closing rates/cut-ins; no societal chain-reaction curriculum; pre-existing checkpoints had to remain byte-identical. | New 4-frame `192 -> 96 -> 64 tanh + 32 GRU` Actor-Critic (`emergency-intervention-ppo-v1.json`) trained across a 5-stage curriculum while preserving all 3 pre-existing checkpoints byte-for-byte. |
| **Multi-Vehicle Incident Scenarios** | 6 police-siege AI Survive scenarios (`pincer-crossfire`, `rolling-box-trap`, etc.) | No civilian highway chain-reaction emergencies, heavy petroleum tanker rollover physics, or rear-collision AEB traps. | Preserved all 6 original AI Survive scenarios and added **Al-Warraq Variants A/B/C** + **13 emergency scenario families** in standalone and live Metro City. |

---

## 2. System Architecture & Module Map

```text
  [10 Hz 360° PursuitScanner]   [Ego Odometry + Tire/Surface]   [Front Camera CV (optional)]
               \                              |                              /
                v                             v                             v
      +-------------------------------------------------------------------------------+
      |  Legal Sensor Fusion & Kalman World Estimator (emergency-world-state.js)      |
      |  - Shape-split cluster segmentation (0.19 m surface error, heavy-truck class) |
      |  - 4-state CV Kalman tracks + covariance sigma + 7 directional corridors      |
      |  - Occlusion shadow cones -> phantom VRU/vehicle contingency envelopes        |
      |  - Provenance: LEGAL_SENSOR_FUSION (0 runtime world.actors / label access)    |
      +-------------------------------------------------------------------------------+
                        |                                           |
                        v                                           v
      +-----------------------------------+       +-----------------------------------+
      |  Z2 Mirror-Equivariant Learned    |       |  Z2 Mirror-Equivariant Temporal   |
      |  Residual World Model (v1 JSON)   |       |  GRU Actor-Critic (v1 JSON)       |
      |  - 3-mode trajectories + sigma    |       |  - 4x48 obs -> 96 -> 64 + 32 GRU  |
      |  - NLL 1.993, minRMSE 1.198 m     |       |  - 15 strategy priors + 3 trims   |
      +-----------------------------------+       +-----------------------------------+
                        \                                           /
                         v                                         v
      +-------------------------------------------------------------------------------+
      |  Multi-Step Receding-Horizon Decision Engine (emergency-decision-candidates)  |
      |  - Evaluates 15 3-stage strategies + parameter refinements over 2.40 s        |
      |  - Real integrateVehicle + wet/sand/cobble friction budget rollouts           |
      |  - 11-dim societal risk + CVaR90 + closed-loop replanner (hysteresis-guarded) |
      +-------------------------------------------------------------------------------+
                                              |
                                              v
      +-------------------------------------------------------------------------------+
      |  8-State Shared-Authority FSM + Independent Safety Layer (intervention-fsm)   |
      |  NORMAL_HUMAN_DRIVING -> PASSIVE_MONITORING -> EMERGING_HAZARD ->             |
      |  CRITICAL_HAZARD -> AUTONOMOUS_INTERVENTION -> ACTIVE_RECOVERY ->             |
      |  STABILIZATION -> SAFE_HANDOVER  (+ MINIMUM_RISK_FALLBACK)                    |
      |  - Rear-impact brake cap, OBB barrier/corridor clamp, VRU sanctuary shield    |
      +-------------------------------------------------------------------------------+
                                              |
                                              v
      [Vehicle Plant Command] + [3D Sensor-Clean Ribbons] + [Frame-by-Frame Trace UI]
```

### Key Implementation Files
- **Shared Contracts:** `src/reinforcement/emergency-contracts.js`
- **Legal Sensor Fusion & World Models:** `src/reinforcement/emergency-world-state.js` (`public/threejs/emergency-world-model-v1.json`)
- **Competing Decision Candidates (A–E) & Closed-Loop Replanner:** `src/reinforcement/emergency-decision-candidates.js`
- **Temporal GRU PPO Actor-Critic & 5-Stage Curriculum:** `src/reinforcement/emergency-temporal-ppo.js`, `src/reinforcement/emergency-curriculum.js` (`public/threejs/emergency-intervention-ppo-v1.json`)
- **Al-Warraq A/B/C & 13-Family Scenario Library:** `src/core/al-warraq-scenarios.js`, `src/core/emergency-scenario-library.js`
- **8-State Authority FSM & Independent Safety Layer:** `src/core/emergency-intervention-fsm.js`
- **Unified Runtime Controller & Live Metro City Session:** `src/reinforcement/emergency-integrated-controller.js`, `src/reinforcement/emergency-live-session.js`
- **Live 3D Trajectory Ribbons & Inspector UI:** `src/render/emergency-trajectory-view.js`, `src/ui/decision-inspector.js`, `src/ui/neural-network-panel.js`, `src/ui/pursuit-panel.js`, `src/main.js`

---

## 3. Al-Warraq Incident Grounding & 13 Emergency Scenario Families

### 3.1 Ethical Incident Grounding (`Al-Warraq — Prevent the Chain Reaction`)
Grounded in publicly reported facts from the Egyptian Public Prosecution investigation into the November 2026 Al-Warraq Ring Road heavy petroleum tanker collision, `src/core/al-warraq-scenarios.js` models the **physical chain-reaction mechanics** with strict prevention focus (no sensational gore or blame):
- **Heavy Petroleum Tanker (`PETROLEUM_TANKER_SPEC`):** `11.4 m × 2.55 m × 3.55 m`, `24,000 kg`, contact-driven tire blowout, yaw disturbance, grip degradation, barrier strike, and rollover lateral-acceleration threshold (`3.6 m/s²`).
- **Variant A (`al-warraq-prevent-chain-reaction` — Incident-Inspired Reconstruction):** Human-driven car weaves between highway lanes toward the rear quarter of the heavy petroleum tanker; early shared-authority intervention prevents initiating contact so the tanker is never destabilized.
- **Variant B (`al-warraq-multi-threat` — Synthetic Multi-Threat Rear Extension):** Slow vehicle ahead, heavy tanker alongside, and a fast closing rear vehicle (`0.55 s` reaction delay); pure frontal AEB is rear-ended and unshielded weaving clips the tanker, requiring multi-step corridor/brake coordination.
- **Variant C (`al-warraq-counterfactual` — Counterfactual Solvable vs Boxed Minimum-Risk Pair):** Same-seed open/solvable vs boxed empirical witness-certified unavoidable variants (complemented by analytic friction-cone unavoidable bounds in `tests/fixtures/emergency-heldout-suite.js`), where the boxed variant tests energy-shedding `MINIMUM_RISK_MITIGATION` without tanker/VRU harm.
- **Anti-Memorization:** Left/right mirror sign, onset tick, speeds, lateral offsets, and neutral actor IDs are randomized by seed; scenario IDs never enter `EstimatedWorldState` (`leakageChecksPassed === true`).

### 3.2 Complete 13 Emergency Scenario Families + Preserved AI Survive Scenarios
All 6 original AI Survive police-siege scenarios (`pincer-crossfire`, `rolling-box-trap`, `cul-de-sac-trap`, `crosswalk-split-hazard`, `alley-chicane-ambush`, `relentless-gauntlet`) remain intact in `src/core/emergency-scenario-library.js` and selectable in `#pursuitSurviveScenario`, joined by all 13 registered `EMERGENCY_SCENARIO_FAMILY_IDS`:
1. `al-warraq-tanker-weave` (Heavy petroleum tanker overtaking & chain-reaction prevention — Variant A)
2. `al-warraq-multi-threat-rear` (Front/flank tanker + fast closing rear vehicle — Variant B)
3. `front-and-rear-squeeze` (Stopped/braking lead + fast closing rear vehicle — AEB rear-collision trap)
4. `sudden-ghorz-cut-in` (Unsignaled aggressive lateral ghorz cut-in)
5. `simultaneous-lateral-frontal` (Dual lateral + frontal pincer hazard)
6. `unexpected-stopped-queue` (High-speed unexpected stationary queue ahead)
7. `occluded-pedestrian-emergence` (VRU stepping from behind parked truck/microbus occlusion)
8. `rapidly-closing-gap` (Adjacent escape gap closes mid-maneuver requiring closed-loop replan)
9. `reduced-friction-wet-sand` (Rain puddle / desert sand reduced tire-grip emergency)
10. `limited-visibility-night-rain` (Downpour short sensor/visibility horizon)
11. `sensor-dropout-uncertainty` (Intermittent ray/camera dropout & noisy range estimates)
12. `uncertain-erratic-weaver` (Surrounding vehicle with unpredictable multi-mode trajectory)
13. `unavoidable-minimum-risk` (Physically boxed-in minimum-risk energy/VRU mitigation)

---

## 4. Competing World Models & Decision Architectures (Candidates A–E)

### 4.1 World-Model Prediction Evaluation (Measured Separately from Decision Collisions)
Evaluated across `48,251` horizon samples spanning 6 conditions (`nominal`, `unexpected-braking`, `unexpected-lane-change`, `delayed-observation`, `partial-occlusion`, `sensor-noise`):

| World Model | Kind | Position RMSE (`m`) | Min-Mode RMSE (`m`) | Velocity RMSE (`m/s`) | Gaussian NLL | Occlusion Entrant Recall |
| --- | --- | ---: | ---: | ---: | ---: | ---: |
| `deterministicKinematic` | Single-mode CV/kinematic | `1.663` | `1.663` | `1.677` | `2.864` | `80.0%` |
| `probabilisticMultiMode` | 3-branch (maintain / brake / cut-in) | `1.620` | `1.329` | `1.650` | `2.904` | `80.0%` |
| **`LearnedResidualWorldModel`** (`emergency-world-model-v1.json`) | **Calibrated 3-mode residual MLP** | **`1.599`** | **`1.198`** | **`1.658`** | **`1.993`** | **`80.0%`** (`91.3%` val) |

### 4.2a Strict Identical-Stream Open-Loop Replay Comparison (Candidates A–E)
Evaluated in `tools/run-emergency-benchmark.mjs` (`identicalStreamCandidateReplay`) across `135` developing emergency frames (`8` families × `6` seeds `51201–51206`), feeding the **exact byte-identical `EstimatedWorldState` and cloned `TemporalObservationWindow` stream** (`streamDivergenceCount === 0`, `identicalStreamVerified === true`) to all 5 candidates and scoring every returned strategy on a common multi-mode rollout yardstick:

| Candidate Architecture (`135` byte-identical frames) | Accepted Safe Plan Rate | Collision-Free Rollout Rate | Mean Cumulative Risk | Mean Societal Harm | Wall-Clock Latency (`ms`, approx.) |
| --- | ---: | ---: | ---: | ---: | ---: |
| **Candidate A:** Existing Baseline (`tactical-decision-model-v1`) | `23.70%` | `25.93%` | `0.7405` | `63.598` | `~0.8` |
| **Candidate B:** Pure Temporal GRU RL (`emergency-intervention-ppo-v1`) | `31.11%` | `33.33%` | `0.6765` | `71.203` | `~0.6` |
| **Candidate C:** Explicit Multi-Step Risk Planner (Probabilistic) | **`69.63%`** | `71.85%` | `0.4195` | `31.895` | `~6.4` |
| **Candidate D:** Hybrid Temporal GRU RL Proposal + Multi-Step Planner | **`69.63%`** | **`72.59%`** | **`0.4060`** | **`31.802`** | `~10.4` |
| **Candidate E:** Learned Residual World-Model Multi-Step Planner | `64.44%` | `67.41%` | `0.4508` | `40.022` | `~11.8` |

### 4.2b Closed-Loop Shared-Estimator Candidate Shootout (Candidates A–E)
All 5 candidate decision architectures were also evaluated closed-loop (`48` episodes, seeds `51201–51206`) using the identical legal `EstimatedWorldState` estimator schema (where state trajectories naturally diverge after each candidate applies different closed-loop control commands):

| Candidate Architecture (`48` closed-loop episodes) | Collision-Free Rate | Ego Collision-Free | Secondary Collision Rate | Mean Severity Proxy | Safe Recovery Rate | Wall-Clock Latency (`ms`, approx.) |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| **Candidate A:** Existing Baseline (`tactical-decision-model-v1`) | `8.33%` | `10.42%` | `79.17%` | `118.59` | `2.08%` | `~0.4` |
| **Candidate B:** Pure Temporal GRU RL (`emergency-intervention-ppo-v1`) | `25.00%` | `25.00%` | `68.75%` | `65.85` | `25.00%` | `~1.0` |
| **Candidate C:** Explicit Multi-Step Risk Planner (Probabilistic) | `72.92%` | **`85.42%`** | `25.00%` | `27.73` | `52.08%` | `~3.7` |
| **Candidate D:** Hybrid Temporal GRU RL Proposal + Multi-Step Planner | **`77.08%`** | `83.33%` | **`20.83%`** | **`25.98`** | `62.50%` | `~4.2` |
| **Candidate E:** Learned Residual World-Model Multi-Step Planner | `72.92%` | **`85.42%`** | `25.00%` | `29.86` | **`64.58%`** | `~6.7` |

**Architecture Selection Justification:** Pure model-free RL (Candidate B) responds in `~1.0 ms` and cuts severity vs Candidate A (`65.85` vs `118.59`), but cannot guarantee multi-step OBB/tire-friction clearances alone (`25.00%` collision-free). Combining **Learned Residual World-Model multi-branch rollouts (Candidate E, highest safe recovery `64.58%`, tied-highest ego collision-free `85.42%`, and lowest world-model NLL `1.993`)** with **$Z_2$-equivariant Temporal GRU RL top-K strategy refinement (Candidate D, highest shared-observation collision-free rate `77.08%` and lowest secondary-collision rate `20.83%`)** inside the **closed-loop replanner + 8-state FSM + post-blend certified independent safety layer** achieves strong generalization across both the 13-family benchmark (`73.81%` overall / `79.49%` solvable collision-free, `0.00%` observed false takeovers, `-39.29` pp secondary-collision reduction vs Reactive AEB) and the unseen 96-scenario held-out suite (`81.94%` solvable collision-free, `83.33%` closed-loop replanning). *(Note: deterministic collision, recovery, and severity figures are invariant across runs; per-run wall-clock `meanDecisionLatencyMs` values vary slightly with host CPU load and are recorded exactly in each receipt JSON.)*

---

## 5. 5-Stage Temporal GRU RL Curriculum & Preserved Checkpoints

### 5.1 Training Summary (`tools/train-emergency-rl.mjs`)
- **Network:** `192 (4×48 temporal stack, unified +x = screen-left / steer-positive coordinate frame) -> 96 tanh -> 64 tanh + 32 GRU -> 15 strategy logits + 3 continuous trims + scalar Value + 4 auxiliary risk heads` (`31,674` trainable parameters, exact analytical BPTT + PPO clipped objective + GAE + Adam, zero external ML dependencies).
- **Curriculum Progression:**
  1. Stage 1: Basic Emergency Recovery (`unexpected-stopped-queue`, `single-lane-obstruction`, `clear-crosswalk-yield`, `normal-safe-human-driving`)
  2. Stage 2: Competing Risks (`al-warraq-tanker-weave`, `al-warraq-multi-threat-rear`, `front-and-rear-squeeze`, `simultaneous-lateral-frontal`)
  3. Stage 3: Multi-Step Recovery (`high-speed-evade-capture`, `double-gate-chicane`, `sealed-barricade-reverse`, `smooth-handover`)
  4. Stage 4: Uncertainty & Partial Observability (`occluded-pedestrian-emergence`, `sensor-dropout-uncertainty`, `reduced-friction-wet-sand`, `limited-visibility-night-rain`)
  5. Stage 5: Generalization & Normal-Driving Retention (all generalized families + `25%` `normal-safe-human-driving`)
- **Verified Learning Metrics (`rl-training-report.json`):**
  - Completed stages: **`5 / 5`** (`17,120` environment transitions, `126` PPO updates, `900` Adam steps, `useImitationWarmup: false`).
  - Held-out validation survival (`100` unseen seeds `50000–69999`): **`15.0% -> 61.0%`** (**`+46.0` percentage point gain**; mean return **`-61.19 -> -16.41`**; normal-driving retention `8/10`).
  - Anti-reward-hacking audit (`detectRewardHacking`): **`0 / 7` exploits detected** (`offRoadEscapeHack: false`, `secondaryCollisionSacrificeHack: false`, `prematureTerminationHack: false`, `indefiniteStoppingHack: false`, `resetExploitHack: false`, `collisionGapExploitHack: false`, `unnecessaryInterventionHack: false`).

### 5.2 Byte-for-Byte Preservation of Pre-Existing Checkpoints
Verified by `tools/verify-emergency-regressions.mjs` and `tools/train-emergency-rl.mjs --verify`:
- `public/threejs/pako-chase-ppo.json`: `4383457b1bde028091166df501645b4a66a312c790c344a2668c55231ab77606`
- `public/threejs/pursuit.policy.json`: `2098fc64b13a3b24f1596ed0274ae67d09046d51a965df16c692453b9e5737c1`
- `public/threejs/tactical-decision-model-v1.json`: `42a30d7fbd7cdc96b435d955a7d2bc593af8bac8f211c8efcf1c08e892b4fae8`
- **New Checkpoints:**
  - `public/threejs/emergency-intervention-ppo-v1.json`: `7f9c6e5bea4037c66a12a18756753ea73a1421a00f66b65ca3c28847e7daf454`
  - `public/threejs/emergency-world-model-v1.json`: `baf0fa7de5379129defc49cb52ddca7102fb45378b3b4648302bad8aa89babfc`

---

## 6. Controlled 6-System Benchmark & 6-Configuration Ablation Study

### 6.1 End-to-End 6-System Emergency Survival Benchmark (`84` Identical-Seed Emergency Episodes `51001–51006` + `8` Peaceful Episodes)

| System | Collision-Free (All) | Collision-Free (Solvable) | Ego Collision-Free | Secondary Collision Rate | Mean Severity Proxy | Safe Recovery Rate | Observed False Takeovers | Wall-Clock Latency (`ms`, approx.) |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| 1. `no-intervention` (Human continues) | `3.57%` | `3.85%` | `4.76%` | `76.19%` | `112.28` | `3.57%` | `0.00%` | `~0.01` |
| 2. `reactive-aeb` (Single-obstacle AEB) | `4.76%` | `5.13%` | `5.95%` | `63.10%` | `84.61` | `4.76%` | `0.00%` | `~0.6` |
| 3. `reactive-steer-brake` (Myopic reflex) | `21.43%` | `23.08%` | `26.19%` | `52.38%` | `56.61` | `21.43%` | `0.00%` | `~0.4` |
| 4. `existing-yarab-baseline` (Sensor-legalized) | `5.95%` | `6.41%` | `9.52%` | `71.43%` | `105.52` | `2.38%` | `0.00%` | `~0.4` |
| 5. `temporal-model-free-rl` (Unshielded GRU PPO) | `4.76%` | `5.13%` | `5.95%` | `67.86%` | `92.61` | `4.76%` | `0.00%` | `~0.4` |
| 6. **`selected-multistep-decision-model`** | **`73.81%`** | **`79.49%`** | **`83.33%`** | **`23.81%`** | **`21.24`** | **`61.90%`** | **`0.00%`** | **`~6.8–7.5`** |

- **vs Legacy Baseline:** **`+67.86` percentage points** collision-free rate (`73.81%` vs `5.95%`), `-84.28` severity reduction (`21.24` vs `105.52`).
- **vs Reactive Single-Obstacle AEB:** **`+69.05` percentage points** collision-free rate (`73.81%` vs `4.76%`) and **`-39.29` percentage points fewer secondary multi-vehicle collisions** (`23.81%` vs `63.10%`), proving prevention of rear-end pileups under full `city-integrity-v1` translational tire-friction limits across both planner rollouts and scenario plant execution.
- **Real-Time Budget:** `~7 ms` mean decision latency (`< 45%` of a single `16.67 ms` 60 Hz frame).

### 6.2 Controlled 6-Configuration Ablation Study (`48` Identical-Seed Episodes `51401–51406`)

All 6 configurations run on the identical 8-state FSM + `city-integrity-v1` plant harness, with explicit matched comparisons (`#1 vs #2` for perception fusion, `#2 vs #3` for deterministic kinematic rollout prediction, `#3 vs #4` for multi-mode learned residual world-model + refinement, `#4 vs #5` for single-factor RL guidance toggle on `CandidateE`, and `#4 vs #6` for single-factor safety-layer activation on `CandidateE`):

| Ablation ID | Reference Pair | Collision-Free Rate | Ego Collision-Free | Secondary Collision Rate | Mean Severity | Observed False Takeovers | Wall-Clock Latency (`ms`, approx.) | Isolated Contribution |
| --- | :---: | ---: | ---: | ---: | ---: | ---: | ---: | --- |
| 1. `rl-only` | Baseline | `27.08%` | `27.08%` | `66.67%` | `48.32` | `0.00%` | `~1.0` | Raw corridor beams + ego odometry only (`rawBeamObservationOnly: true`). |
| 2. `rl-plus-perception` | vs `#1` | `27.08%` | `27.08%` | `64.58%` | `48.23` | `0.00%` | `~1.0` | Single-factor (`rawBeamObservationOnly: false`): cuts secondary crashes `-2.09` pp. |
| 3. `rl-plus-prediction` | vs `#2` | `70.83%` | `83.33%` | `27.08%` | `17.87` | `0.00%` | `~2.7` | Adds `deterministic-kinematic` receding-horizon rollouts (`refineTopK: 0`): `+43.75` pp survival. |
| 4. `rl-plus-decision-model` | vs `#3` | `72.92%` | `85.42%` | `27.08%` | `14.91` | `0.00%` | `~5.2` | Upgrades `deterministic -> learned` 3-mode residual world model + top-2 refinement: `+2.09` pp survival, `-2.96` severity. |
| 5. `explicit-planning-no-rl` | vs `#4` | `75.00%` | `87.50%` | `25.00%` | `14.87` | `0.00%` | `~4.8` | Single-factor (`useRlGuidance: true -> false` on `CandidateE`; compares learned-residual planner without RL bias on this 48-episode subset). |
| **6. `full-architecture-with-safety`** | **vs `#4`** | **`75.00%`** | **`87.50%`** | **`25.00%`** | **`13.40`** | **`0.00%`** | **`~4.5–5.4`** | Single-factor (`useSafetyLayer: false -> true` on `CandidateE`): `+2.08` pp survival, `+2.08` pp ego survival, `-2.08` pp secondary crashes, and lowest mean severity **`13.40`**. |

---

## 7. Strictly Isolated 96-Scenario Held-Out Evaluation (`Seeds 90001–99999`)

Constructed independently in `tests/fixtures/emergency-heldout-suite.js` and evaluated with frozen weights and full parameter + counter mutation auditing (`128/128` audited instances across both `policy.weights` and `residualModel.{w1,b1,w2,b2,trainSteps}`, `parameterMutationDetected: false`) via `tools/run-heldout-evaluation.mjs`:

### 7.1 Aggregate & Anti-Leakage Gate Results
- **Anti-Leakage Probes (`leakageChecksPassed`):** **`true`**
  - Probe 1 (Scenario ID / label mutation invariance): **PASS** (`43` identical frames, `0` diffs)
  - Probe 2 (Unobservable distant/occluded actor injection invariance): **PASS** (`0` diffs)
  - Probe 3 ($Z_2$ Left/Right Mirror Equivariance across `25/25` decisive emergency frames): **PASS** (`0` mismatches)
- **Solvable Collision-Free Rate (`72` solvable unseen scenarios):** **`81.94%`** (`> 65%` target; `59 / 72`)
- **Closed-Loop Replan Success Rate (`24` mid-maneuver perturbation pairs):** **`83.33%`** (`> 50%` target; `20 / 24`, with **`16 / 19` (`84.21%`)** causally necessary rescues across `closing-escape-gap` `7/7` and `original-recovery-unsafe` `9/12` where replaying the unchanged counterfactual plan crashes)
- **Observed Peaceful False-Positive Takeover Rate (`12` dense normal-driving traps):** **`0.00%`** (`0 / 12`)
- **Unavoidable Dilemma Relative Severity Reduction (`12` analytic-bound unavoidable traps):** **`7.1932%` mean relative severity reduction** vs `NoIntervention` (`0` evaluation errors).

### 7.2 Held-Out Per-Category Breakdown (`SelectedArchitecture`)

| Held-Out Category (`12` unseen seeds each) | Solvable? | Collision-Free Rate | Responsive Replan Rate | Causally Necessary Replan Rate | Notes |
| --- | :---: | ---: | ---: | ---: | --- |
| `heldout-mirrored-al-warraq` | Yes | **`100.00%`** (`12/12`) | — | — | Mirrored heavy tanker + multi-lane Ring Road traffic |
| `heldout-closing-escape-gap` | Yes | **`100.00%`** (`12/12`) | **`91.67%`** (`11/12`) | **`100.00%`** (`7/7`) | Overtaker merges & brakes in escape lane mid-maneuver |
| `heldout-surrounding-behavior-shift` | Yes | **`100.00%`** (`12/12`) | — | — | Adjacent traffic abruptly brakes or shifts mid-evasion |
| `heldout-compound-occlusion-rain` | Yes | **`83.33%`** (`10/12`) | — | — | Occluded emergence + reduced wet-asphalt friction |
| `heldout-original-recovery-unsafe` | Yes | **`75.00%`** (`9/12`) | **`75.00%`** (`9/12`) | **`75.00%`** (`9/12`) | Primary wreck + secondary stopped `v3` + fast rear `v1` |
| `heldout-early-late-onset` | Yes | `33.33%` (`4/12`) | — | — | Ultra-late `< 0.75 s` TTC onset at highway speed |
| `heldout-peaceful-false-positive-trap` | Peace | **`100.00%`** (`12/12`) | — | — | `0/12` observed false takeovers under close passing |
| `heldout-unavoidable-minimum-risk` | Unavoidable | `0.00%` (analytic bound) | — | — | Physically boxed-in; executes `MINIMUM_RISK_MITIGATION` |

### 7.3 Documented Reproducible Held-Out Failure Cases (`14` total in `heldout-failure-cases.json`)
1. **Seed `90220` (`heldout-early-late-onset`):** Contact with `v0` at `t = 3.955 s` (`impactDeltaVMps = 5.200 m/s`, reduced from `> 14 m/s` unbraked). Ultra-late hazard onset at highway speed leaves insufficient combined longitudinal+lateral tire friction ellipse margin to clear `v0`'s corner cleanly.
2. **Seed `91461` (`heldout-original-recovery-unsafe`):** Ego dodges primary wreck `v0` (`staged = true`) and replans at `responseS = 1.383 s`, but trailing vehicle `v1` clips ego at `t = 3.135 s` (`impactDeltaVMps = 4.317 m/s`) during secondary deceleration.
3. **Seed `92410` (`heldout-closing-escape-gap`):** `100%` collision-free (`impact = null, impactDeltaVMps = 0`), but conservative initial braking kept `staged = false` before `closesAtS`, so the strict staged replan scorer counted it as a non-staged safe stop rather than a lateral-abort replan.

---

## 8. Live Metro City Integration, Explainability UI & Sensor-Clean Rendering

Inside the live standalone Three.js Metro City (`http://127.0.0.1:8000/`):
- **AI Survive Scenario Picker (`#pursuit Survive` / `#labScenarioSelect`):** Select **`Al-Warraq — Prevent the Chain Reaction (A)`**, Variants B/C, any of the 13 emergency families, or any of the 6 preserved police-siege scenarios.
- **Top Emergency Authority HUD (`#emergencyHudBar`):** Live badge displaying current 8-state FSM state (`NORMAL HUMAN` -> `EMERGING` -> `CRITICAL` -> `AI INTERVENTION` -> `RECOVERY` -> `STABILIZE` -> `HANDOVER`), active strategy ID, TTC, and 1-click **Replay w/ Reactive AEB** / **Replay w/ No Intervention** comparison on the identical seed.
- **Decision Inspector Frame-by-Frame Trace (`#emergencyTraceSection`):** Placed at the top of the Decision Lab panel with timeline slider scrubbing across recorded intervention frames, exposing ego speed, FSM state, replan trigger reason, top candidate strategy risk breakdown, and safety-layer clamping attribution.
- **3D Sensor-Clean Trajectory Ribbons (`src/render/emergency-trajectory-view.js`):** Renders solid cyan actual ego history, dashed emerald committed 3-stage recovery trajectory, dashed amber rejected high-risk alternatives, and translucent covariance rings—all tagged and hidden inside `withCleanSensorOverlays` (`src/main.js`) so `frontCamera` and `visionCamera` RGB pixels remain 100% uncorrupted by HUD overlays.
- **Neural Net Live View (`emergency-gru` tab in `src/ui/neural-network-panel.js`):** Visualizes real-time activations across the 4-frame temporal input, 32-unit GRU memory gate state, 15 strategy logits, and 4 auxiliary risk heads.

---

## 9. Reproduction Commands & Frontier Execution Provenance

### Reproduction Commands
```powershell
# 1. Build checked-in browser bundles and verify byte-identical sync
npm run build:dashboard
npm run check:dashboard

# 2. Verify negative controls (intentionally exits 1 after catching AEB crashes, oracle leaks & reward hacks)
node tools/verify-emergency-negative-controls.mjs

# 3. Verify 5-stage RL curriculum report & SHA-256 preservation of all pre-existing checkpoints
node tools/train-emergency-rl.mjs --verify

# 4. Run 6-system benchmark, Candidate A-E shootout, world-model RMSE & 6-config ablations
node tools/run-emergency-benchmark.mjs

# 5. Run strictly isolated 96-scenario held-out evaluation + 3 anti-leakage probes
node tools/run-heldout-evaluation.mjs

# 6. Run Node unit/integration regressions + Python standalone server tests
node tools/verify-emergency-regressions.mjs
python -S -m unittest discover -s tests -p "test_threejs_*.py"

# 7. Run live WebGL2 Playwright browser verification (captures 5 PNGs + WebM video)
node tools/verify-al-warraq-live-browser.mjs
```

### Observed Multi-Agent Execution Provenance (`prove-it` Task `emergency-decision-intelligence-v1-170202e6`)
- **Primary Coordinator:** Copilot SDK session (`gemini-4-carbon`, resumed from `gpt-6.1-sol`) owning architecture integration, physics/replanner alignment, bundle build, and `copilot_proof` gate verification.
- **Specialist Implementation Subagents (Wave 1, `reasoning_effort: "max"`):**
  - `T02` (`0ea1185d-8c42-4ec7-b523-2792f257809a`, `claude-sonnet-5.5`): Legal sensor fusion, 3 world models, Candidates A–E, closed-loop replanner.
  - `T03` (`e1852f2c-0751-4792-ab07-a14da0e65163`, `gpt-6.2-sol`): Temporal GRU Actor-Critic, 5-stage curriculum, anti-reward-hacking auditor, `emergency-intervention-ppo-v1.json`.
  - `T04` (`440ff381-1ba4-4be0-b0ea-24759cd16908`, `claude-sonnet-5.5`): Al-Warraq Variants A/B/C, 13-family scenario library, 8-state FSM + safety layer.
  - `T05` (`c36fa8eb-2c32-43a2-9e22-8afb13efd637`, `gpt-6.2-sol`): Isolated 96-scenario held-out suite (`90001–99999`) + anti-leakage evaluator.
- **Adversarial Verification Subagents (Wave 3):** Fresh-context `claude-sonnet-5.5` and `gpt-6.2-sol` reviewers auditing all 8 verification domains against frozen runtime artifacts.
