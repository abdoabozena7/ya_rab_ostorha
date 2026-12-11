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
      |  - NLL 1.993, minRMSE 1.199 m     |       |  - 15 strategy priors + 3 trims   |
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
| **`LearnedResidualWorldModel`** (`emergency-world-model-v1.json`) | **Calibrated 3-mode residual MLP** | **`1.599`** | **`1.199`** | **`1.658`** | **`1.993`** | **`80.0%`** (`91.3%` val) |

### 4.2a Strict Identical-Stream Open-Loop Replay Comparison (Candidates A–E)
Evaluated in `tools/run-emergency-benchmark.mjs` (`identicalStreamCandidateReplay`) across `136` developing emergency frames (`8` families × `6` seeds `51201–51206`), feeding the **exact byte-identical `EstimatedWorldState` and cloned `TemporalObservationWindow` stream** (`streamDivergenceCount === 0`, `identicalStreamVerified === true`) to all 5 candidates and scoring every returned strategy on a common multi-mode rollout yardstick:

| Candidate Architecture (`136` byte-identical frames) | Accepted Safe Plan Rate | Collision-Free Rollout Rate | Mean Cumulative Risk | Mean Societal Harm | Wall-Clock Latency (`ms`, approx.) |
| --- | ---: | ---: | ---: | ---: | ---: |
| **Candidate A:** Existing Baseline (`tactical-decision-model-v1`) | `21.32%` | `22.79%` | `0.7483` | `71.665` | `~0.7` |
| **Candidate B:** Pure Temporal GRU RL (`emergency-intervention-ppo-v1`) | `40.44%` | `41.18%` | `0.6560` | `76.821` | `~0.5` |
| **Candidate C:** Explicit Multi-Step Risk Planner (Probabilistic) | `67.65%` | `69.12%` | `0.4502` | `39.995` | `~5.5` |
| **Candidate D:** Hybrid Temporal GRU RL Proposal + Multi-Step Planner | **`68.38%`** | **`69.85%`** | **`0.4235`** | **`39.865`** | `~9.6` |
| **Candidate E:** Learned Residual World-Model Multi-Step Planner | `65.44%` | `66.91%` | `0.4538` | `47.211` | `~12.4` |

### 4.2b Closed-Loop Shared-Estimator Candidate Shootout (Candidates A–E)
All 5 candidate decision architectures were also evaluated closed-loop (`48` episodes, seeds `51201–51206`) using the identical legal `EstimatedWorldState` estimator schema (where state trajectories naturally diverge after each candidate applies different closed-loop control commands):

| Candidate Architecture (`48` closed-loop episodes) | Collision-Free Rate | Ego Collision-Free | Secondary Collision Rate | Mean Severity Proxy | Safe Recovery Rate | Wall-Clock Latency (`ms`, approx.) |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| **Candidate A:** Existing Baseline (`tactical-decision-model-v1`) | `10.42%` | `10.42%` | `70.83%` | `110.78` | `4.17%` | `~0.3` |
| **Candidate B:** Pure Temporal GRU RL (`emergency-intervention-ppo-v1`) | `27.08%` | `27.08%` | `64.58%` | `70.91` | `25.00%` | `~1.1` |
| **Candidate C:** Explicit Multi-Step Risk Planner (Probabilistic) | **`83.33%`** | **`85.42%`** | **`12.50%`** | **`18.40`** | **`72.92%`** | `~4.4` |
| **Candidate D:** Hybrid Temporal GRU RL Proposal + Multi-Step Planner | `81.25%` | `83.33%` | `18.75%` | `21.12` | `62.50%` | `~4.7` |
| **Candidate E:** Learned Residual World-Model Multi-Step Planner | **`83.33%`** | `83.33%` | **`12.50%`** | `19.46` | `66.67%` | `~8.0` |

**Architecture Selection Justification:** Pure model-free RL (Candidate B) responds in `~1.1 ms` and cuts severity vs Candidate A (`70.91` vs `110.78`), but cannot guarantee multi-step OBB/tire-friction clearances alone (`27.08%` collision-free). Combining **Learned Residual World-Model multi-branch rollouts (Candidate E, tied-highest closed-loop collision-free `83.33%`, tied-lowest secondary-collision rate `12.50%`, and lowest world-model NLL `1.993`)** with **$Z_2$-equivariant Temporal GRU RL top-K strategy refinement (Candidate D, highest identical-stream safe plan rate `68.38%` and lowest identical-stream cumulative risk `0.4235`)** inside the **closed-loop replanner + 8-state FSM + post-blend certified independent safety layer** achieves strong generalization across the 13-family benchmark (`85.71%` overall / `92.31%` solvable collision-free, `0.00%` observed false takeovers, `-48.80` pp secondary-collision reduction vs constant-velocity Reactive AEB), the unseen 96-scenario held-out suite (`94.44%` solvable collision-free, `95.83%` closed-loop replanning), and the 276-episode cross-surface random-seed stress matrix (`94.87%` standalone ego, `94.23%` Live Metro King Long, `96.15%` Live Metro SUV). *(Note: deterministic collision, recovery, and severity figures are invariant across runs; per-run wall-clock `meanDecisionLatencyMs` values vary slightly with host CPU load and are recorded exactly in each receipt JSON.)*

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
| 1. `no-intervention` (Human continues) | `3.57%` | `3.85%` | `4.76%` | `77.38%` | `108.20` | `3.57%` | `0.00%` | `~0.01` |
| 2. `reactive-aeb` (Single-obstacle AEB) | `5.95%` | `6.41%` | `7.14%` | `61.90%` | `74.55` | `5.95%` | `0.00%` | `~0.6` |
| 3. `reactive-steer-brake` (Myopic reflex) | `26.19%` | `28.21%` | `30.95%` | `40.48%` | `51.95` | `22.62%` | `0.00%` | `~0.4` |
| 4. `existing-yarab-baseline` (Sensor-legalized) | `10.71%` | `11.54%` | `11.90%` | `64.29%` | `86.89` | `4.76%` | `0.00%` | `~0.4` |
| 5. `temporal-model-free-rl` (Unshielded GRU PPO) | `5.95%` | `6.41%` | `7.14%` | `71.43%` | `89.57` | `4.76%` | `0.00%` | `~0.4` |
| 6. **`selected-multistep-decision-model`** | **`85.71%`** | **`92.31%`** | **`85.71%`** | **`13.10%`** | **`9.88`** | **`66.67%`** | **`0.00%`** | **`~7.0–8.5`** |

- **vs Legacy Baseline:** **`+75.00` percentage points** collision-free rate (`85.71%` vs `10.71%`), `-77.01` severity reduction (`9.88` vs `86.89`).
- **vs Reactive Single-Obstacle AEB:** **`+79.76` percentage points** collision-free rate (`85.71%` vs `5.95%`) and **`-48.80` percentage points fewer secondary multi-vehicle collisions** (`13.10%` vs `61.90%` under pure constant-velocity range/range-rate `linearFrontTtcS`), proving prevention of rear-end pileups under full `city-integrity-v1` translational tire-friction limits across both planner rollouts and scenario plant execution.
- **Unavoidable Severity Mitigation:** Mean unavoidable severity drops from `287.14` (`no-intervention`) and `254.45` (`reactive-aeb`) to **`120.62`** (`-57.99%` vs `no-intervention`).
- **Real-Time Budget:** `~7.0–8.5 ms` mean decision latency (`~42–51%` of a single `16.67 ms` 60 Hz frame).

### 6.2 Controlled 6-Configuration Ablation Study (`48` Identical-Seed Episodes `51401–51406`)

All 6 configurations run on the identical 8-state FSM + `city-integrity-v1` plant harness, with explicit matched comparisons (`#1 vs #2` for perception fusion, `#2 vs #3` for deterministic kinematic rollout prediction, `#3 vs #4` for multi-mode learned residual world-model + top-3 refinement, `#4 vs #5` for single-factor RL guidance toggle on `CandidateE`, and `#4 vs #6` for single-factor safety-layer activation on `CandidateE`):

| Ablation ID | Reference Pair | Collision-Free Rate | Ego Collision-Free | Secondary Collision Rate | Mean Severity | Observed False Takeovers | Wall-Clock Latency (`ms`, approx.) | Isolated Contribution |
| --- | :---: | ---: | ---: | ---: | ---: | ---: | ---: | --- |
| 1. `rl-only` | Baseline | `29.17%` | `29.17%` | `62.50%` | `48.43` | `0.00%` | `~0.9` | Raw corridor beams + ego odometry only (`rawBeamObservationOnly: true`). |
| 2. `rl-plus-perception` | vs `#1` | `29.17%` | `29.17%` | `62.50%` | `48.25` | `0.00%` | `~0.9` | Single-factor (`rawBeamObservationOnly: false`): reduces severity `-0.18`. |
| 3. `rl-plus-prediction` | vs `#2` | **`87.50%`** | **`87.50%`** | **`12.50%`** | `11.54` | `0.00%` | `~3.2` | Adds `deterministic-kinematic` receding-horizon rollouts (`refineTopK: 0`): `+58.33` pp survival, `-50.00` pp secondary crashes. |
| 4. `rl-plus-decision-model` | vs `#3` | **`87.50%`** | **`87.50%`** | **`12.50%`** | `11.25` | `0.00%` | `~5.9` | Upgrades `deterministic -> learned` 3-mode residual world model + top-3 refinement: lowers severity `-0.29`. |
| 5. `explicit-planning-no-rl` | vs `#4` | **`87.50%`** | **`87.50%`** | **`12.50%`** | `10.98` | `0.00%` | `~6.1` | Single-factor (`useRlGuidance: true -> false` on `CandidateE`; highest safe recovery `77.08%`). |
| **6. `full-architecture-with-safety`** | **vs `#4`** | **`87.50%`** | **`87.50%`** | **`12.50%`** | **`9.47`** | **`0.00%`** | **`~5.7`** | Single-factor (`useSafetyLayer: false -> true` on `CandidateE`): lowest mean severity **`9.47`** (`-1.78` vs `#4`). |

---

## 7. Strictly Isolated 96-Scenario Held-Out Evaluation (`Seeds 90001–99999`)

Constructed independently in `tests/fixtures/emergency-heldout-suite.js` and evaluated with frozen weights and full parameter + counter mutation auditing (`128/128` audited instances across both `policy.weights` and `residualModel.{w1,b1,w2,b2,trainSteps}`, `parameterMutationDetected: false`) via `tools/run-heldout-evaluation.mjs`:

### 7.1 Aggregate & Anti-Leakage Gate Results
- **Anti-Leakage Probes (`leakageChecksPassed`):** **`true`**
  - Probe 1 (Scenario ID / label mutation invariance): **PASS** (`43` identical frames, `0` diffs)
  - Probe 2 (Unobservable distant/occluded actor injection invariance): **PASS** (`0` diffs)
  - Probe 3 ($Z_2$ Left/Right Mirror Equivariance across `24/24` sampled decisive emergency frames): **PASS** (`0` mismatches)
- **Solvable Collision-Free Rate (`72` solvable unseen scenarios):** **`94.44%`** (`>= 90%` v2 contract gate; `68 / 72`, up from `81.94%` in v1)
- **Closed-Loop Replan Success Rate (`24` mid-maneuver perturbation pairs):** **`95.83%`** (`>= 83%` v2 contract gate; `23 / 24`, with **`21 / 22` (`95.45%`)** causally necessary rescues across `closing-escape-gap` `10/10` and `original-recovery-unsafe` `11/12` where replaying the unchanged counterfactual plan crashes)
- **Observed Peaceful False-Positive Takeover Rate (`12` dense normal-driving traps):** **`0.00%`** (`0 / 12`)
- **Unavoidable Dilemma Relative Severity Reduction (`12` analytic-bound unavoidable traps):** **`0.1051%` positive mean relative severity reduction** vs `NoIntervention` (`0` evaluation errors).

### 7.2 Held-Out Per-Category Breakdown (`SelectedArchitecture`)

| Held-Out Category (`12` unseen seeds each) | Solvable? | Collision-Free Rate | Responsive Replan Rate | Causally Necessary Replan Rate | Notes |
| --- | :---: | ---: | ---: | ---: | --- |
| `heldout-mirrored-al-warraq` | Yes | **`100.00%`** (`12/12`) | — | — | Mirrored heavy tanker + multi-lane Ring Road traffic |
| `heldout-closing-escape-gap` | Yes | **`100.00%`** (`12/12`) | **`100.00%`** (`12/12`) | **`100.00%`** (`10/10`) | Overtaker merges & brakes in escape lane mid-maneuver |
| `heldout-surrounding-behavior-shift` | Yes | **`100.00%`** (`12/12`) | — | — | Adjacent traffic abruptly brakes or shifts mid-evasion |
| `heldout-compound-occlusion-rain` | Yes | **`91.67%`** (`11/12`) | — | — | Occluded emergence + reduced wet-asphalt friction |
| `heldout-original-recovery-unsafe` | Yes | **`91.67%`** (`11/12`) | **`91.67%`** (`11/12`) | **`91.67%`** (`11/12`) | Primary wreck + secondary stopped `v3` + fast rear `v1` |
| `heldout-early-late-onset` | Yes | **`83.33%`** (`10/12`) | — | — | Ultra-late `< 0.75 s` TTC onset at highway speed (up from `33.33%`) |
| `heldout-peaceful-false-positive-trap` | Peace | **`100.00%`** (`12/12`) | — | — | `0/12` observed false takeovers under close passing |
| `heldout-unavoidable-minimum-risk` | Unavoidable | `0.00%` (analytic bound) | — | — | Physically boxed-in; executes `MINIMUM_RISK_MITIGATION` |

### 7.3 Documented Reproducible Held-Out Failure Cases (`12` total in `heldout-failure-cases.json`: `8` analytic unavoidable + `4` solvable)
1. **Seeds `94892` & `96644` (`heldout-early-late-onset`):** Contact with `v0` at `t = 3.933 s` (`impactDeltaVMps = 5.038 m/s`) and `t = 4.278 s` (`impactDeltaVMps = 5.490 m/s`), mitigated down from `> 14 m/s` unbraked when ultra-late onset exceeds combined longitudinal+lateral tire friction ellipse margin.
2. **Seed `92045` (`heldout-original-recovery-unsafe`):** Ego dodges primary wreck `v0` (`staged = true`) and replans at `responseS = 1.283 s`, but trailing vehicle `v1` clips ego at `t = 3.227 s` (`impactDeltaVMps = 3.896 m/s`) during secondary deceleration.
3. **Seed `93286` (`heldout-compound-occlusion-rain`):** Grazing VRU contact (`impactDeltaVMps = 0.542 m/s` at `t = 1.723 s`) under simultaneous parked-vehicle occlusion emergence and wet-asphalt grip degradation.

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

# 7. Run 276-episode cross-surface random-seed stress matrix (156 standalone + 52 Live Metro King Long + 52 Live Metro SUV + 16 peaceful controls)
node tools/verify-random-crash-elimination.mjs

# 8. Run live WebGL2 Playwright browser verification (captures PNGs + WebM video + multi-seed King Long/SUV random survival)
node tools/verify-al-warraq-live-browser.mjs
```

---

## 10. Wave-2 Multi-Agent Random-Crash Elimination (`emergency-zero-random-crash-v2-170202e6`)

Following user feedback that random-seed cases in Live Grand Metro City and high-speed stops still experienced intermittent collisions, a dedicated Wave-2 multi-agent hardening cycle diagnosed and closed five root causes without introducing runtime oracle access:

1. **Default Grand Metro City Protection (`src/main.js`, `src/core/world.js`, `src/reinforcement/emergency-live-session.js`):** Enabled `emergencyIntelligenceProfile: "emergency-decision-intelligence-v1"` (`EMERGENCY_INTELLIGENCE_VERSION`) by default on `worlds.metro`, `activate("metro")`, Metro `reset()`, and `SURVIVE_PREVIEW` (preserving `World.constructor` config options and `publicMetroReleaseProfile()` release invariants), replacing the legacy open-loop `sequential-copilot.js` fallback during manual Metro driving (`>= 3.5 m/s`).
2. **Vehicle-Physics Stopping Horizon, Constant-Velocity Baseline Separation & Zero-Actor-Access Sensor Boundary (`src/reinforcement/emergency-world-state.js`, `src/reinforcement/emergency-integrated-controller.js`):** Replaced fixed `speed * 1.42` (`28.4 m` at `20 m/s`) with physics-derived `v² / (2 * max(2.5, maxBrake * 0.88)) + 0.45 * v + 3.5` (clamped to `[15.5, 46.5] m`; `~53.1 m` unclamped / `46.5 m` scan-horizon for the `King Long Microbus`, `brakingMps2 = 5.6 m/s², tireGripMps2 = 7.0 m/s², lengthM = 4.84 m`), normalized Live Metro reduced-grip `tireGripMps2` scaling into `gripFactor`, added quadratic relative-deceleration + stopping-deficit `frontTtcS` while isolating pure constant-velocity range/range-rate `linearFrontTtcS` for classical radar baselines, enforced strict zero-`world.actors` access on both supplied-scan and missing-scan paths, and added Kalman velocity covariance boost, collinear flank ray clustering, and `tLat <= 1.75 s` cut-in projection.
3. **Flank/Curb Precision, In-Lane Rear-Squeeze Sightline & Fast Replanning (`src/reinforcement/emergency-decision-candidates.js`):** Added grip-adaptive curb margins (`1.18 + 0.90 * (1 - grip)`), separated conservative `0.12/0.16 m` rollout safety cushions from physical overlap (`0.02 m` vehicle / `0.04 m` VRU), scored rear sightline-opening penalties strictly against in-lane `rearLaneClosingMps`, added long-range (`> 39.5 m`) unverified-flank pre-deceleration, Stage 0–1 urgent cut-in steering agility (`tau = 0.16`), `refineTopK = 3` symmetric continuous refinements, and `50 ms` sub-second TTC replan cadence.
4. **Urgent Authority Ramp & Native Live Collision Accounting (`src/core/emergency-intervention-fsm.js`, `src/core/emergency-scenario-library.js`):** Recognized stopping-deficit and `"lateral-cut-in"` threats in `analyzeThreats`, scaled urgent takeover ramp rate to `18.0 /s` (`tc < 1.45 s` or stopping-limit breach) while preserving exact post-blend safety-certificate consistency, and folded native `World` `inelastic-slide-v1` / `damage.impactCount` static and ambient contacts into live scenario evaluation.

### 276-Episode Cross-Surface Random-Seed Stress Matrix (`tools/verify-random-crash-elimination.mjs`)
All Live Metro cohorts run under `city-integrity-v1` translational tire-friction limits with verified vehicle identity (`52/52` `king-long-microbus` at `4.84 m` and `52/52` `jetour-t2` SUV at `4.20 m`) and pre-execution solvability eligibility advances (`baseSeed + slot + attempt * 100` when Variant C draws an intentionally boxed `solvableCollisionFree === false` configuration):

| Surface / Cohort (`Seeds 61001–69008`) | Episodes | Ego Collision-Free Rate | Overall Collision-Free Rate | Gate Target | Status |
| --- | ---: | ---: | ---: | ---: | :---: |
| **Standalone Solvable (13 families × 12 seeds)** | `156` | **`94.87%`** (`148/156`) | **`94.23%`** (`147/156`) | `>= 94%` ego / `>= 88%` overall | **PASS** |
| **Live Metro City v5 — King Long Microbus (`13 × 4`)** | `52` | **`94.23%`** (`49/52`, up from `71.15%`) | **`88.46%`** (`46/52`) | `>= 92%` ego | **PASS** |
| **Live Metro City v5 — Default SUV (`13 × 4`)** | `52` | **`96.15%`** (`50/52`) | **`90.38%`** (`47/52`) | `>= 94%` ego | **PASS** |
| **Peaceful Manual-Drive Controls (Standalone + Live Metro)** | `16` | **`100.00%`** (`16/16`) | **`100.00%`** (`16/16`) | `0.00%` false takeovers | **PASS (`0.00%`)** |

### Observed Multi-Agent Execution Provenance (`prove-it` Tasks `v1` & `v2`)
- **Primary Coordinator:** Copilot SDK session (`170202e6-5fb5-4d07-b8ef-b029cb071d0c`) owning architecture integration, cross-module reconciliation, bundle build, and `copilot_proof` gate verification.
- **Wave-1 Foundation Subagents (`emergency-decision-intelligence-v1-170202e6`):**
  - `T02` (`0ea1185d-8c42-4ec7-b523-2792f257809a`), `T03` (`e1852f2c-0751-4792-ab07-a14da0e65163`), `T04` (`440ff381-1ba4-4be0-b0ea-24759cd16908`), `T05` (`c36fa8eb-2c32-43a2-9e22-8afb13efd637`).
- **Wave-2 Random-Crash Elimination Subagents (`emergency-zero-random-crash-v2-170202e6`):**
  - `W1` `perception-kinematic-ttc-agent` (`d2cdc573-b03a-4bfe-8228-19da7fb617ff`): Vehicle-physics stopping horizon, quadratic acceleration TTC, Kalman innovation boost, collinear flank clustering, and cut-in projection (`src/reinforcement/emergency-world-state.js`).
  - `W2` `planner-evasion-precision-agent` (`25f79be1-8804-4495-b0e9-08151a2b2ef8`): Grip-adaptive curb margins, flank OBB cushions, `clampLoss` gate, cut-in agility, `refineTopK = 3`, and `50 ms` replan override (`src/reinforcement/emergency-decision-candidates.js`).
  - `W3` `fsm-authority-and-live-city-agent` (`282cbe2b-5502-4903-877e-d0ac79cca242`): Stopping-deficit/cut-in FSM threat triggers, `18.0 /s` urgent authority ramp, and default Grand Metro City `emergencyIntelligenceProfile` (`src/core/emergency-intervention-fsm.js`, `src/reinforcement/emergency-live-session.js`, `src/main.js`).
  - `W4` `stress-verifier-builder-agent` (`4f2c35ee-a0e3-4576-b6ee-03b6cef51ccd`): Deterministic 14-worker LPT-balanced 276-episode cross-surface stress verifier (`tools/verify-random-crash-elimination.mjs`).
- **Adversarial Verification Subagents:** Fresh-context `rubber-duck` reviewers auditing all verification domains against frozen runtime receipts and live browser artifacts.
