# Fast Counterfactual Decision Testing, Tracing & Closed-Loop Training

This document describes the **Decision Testing, Environment Recognition, Counterfactual Tracing & Specialist Decision-Model System** integrated into the standalone Three.js Metro City game (`ya_rab_ostorha`).

## 1. Why This System Exists

Full-city integration runs (`400+` ambient actors over `1,800–5,400` ticks) take seconds per seed, mix unrelated background noise into outcomes, and only reveal *that* an episode eventually crashed or stalled — never *what* the ego car recognized at the critical moment, *which explicit rule* failed, or *what would have happened* under each alternative decision from the exact same physical state.

To make testing fast, systematic, explainable, and directly usable for model training, the decision stack is structured into four tightly coupled layers:

1. **Structured Legal Environment Recognition** (`src/reinforcement/decision-environment.js`)
2. **Explicit Hard & Soft Rule Contract** (`src/reinforcement/decision-rules.js`)
3. **Fast Domain-Randomized Micro-Scenario Arena & 12-Way Counterfactual Tracer** (`src/reinforcement/decision-arena.js`)
4. **3-Specialist Tactical Decision Ensemble & Closed-Loop Counterfactual Trainer** (`src/reinforcement/tactical-decision-model.js`)

---

## 2. Strict Legal Sensor Boundary (`RecognizedEnvironment`)

`recognizeDrivingEnvironment` / `recognizeWorldEnvironment` consumes **only** legal ego observations:
- `PursuitScanner` 10 Hz first-return range rays (`72` beams + `104 m` forward long-range corridor) and ego-compensated velocity-fitted tracks,
- Ego vehicle kinematics (`speed`, `steer`, `heading`, `nitroCharge`, SUV vs. King Long dimensions),
- Static drivable road/curb geometry (`drivingRoads` / `laneFrame`),
- Fresh paired camera forecasts (`world.visualDecision`) when active.

It outputs:
- **10 Driving Corridors** (`7` forward: `HARD_LEFT`, `MID_LEFT`, `SLIGHT_LEFT`, `CENTER`, `SLIGHT_RIGHT`, `MID_RIGHT`, `HARD_RIGHT`; `3` rear: `REAR_LEFT`, `REAR_CENTER`, `REAR_RIGHT`) with free distance, closing TTC, blocker type, and passability.
- **Deterministic `situationArchetype`**: `CLEAR_CRUISE`, `PEDESTRIAN_CROSSING`, `HIGHWAY_WEAVE_DILEMMA`, `CUT_IN_HAZARD`, `LANE_OBSTRUCTION`, `GAP_THREAD_REQUIRED`, `SEALED_BARRICADE_REVERSE`, `PINCER_ESCAPE`, or `CURB_RECOVERY`.
- **`Float64Array(36)` `features`** (`DECISION_FEATURE_NAMES`, normalized to `[-1, 1]`, including `driver_requested_steer`, `driver_weave_conflict`, `highway_rear_brake_risk`, and `best_escape_rear_clear`).

Unobserved distant actors and scenario labels are never read.

---

## 3. Explicit Rules (`H1–H5` & `S1–S6`)

Every candidate 3-stage rollout is judged against named rules in `src/reinforcement/decision-rules.js`:

### Hard Safety Invariants (Lexicographic Veto)
- **`H1_PEDESTRIAN_SANCTUARY`**: `>= 1.15 m` pedestrian clearance and strict Nitro lockout whenever a pedestrian is inside the `22 m` forward corridor.
- **`H2_ROAD_AND_STATIC_ENVELOPE`**: Zero static barrier/building/pole impact and drivable road retention.
- **`H3_AVOIDABLE_VEHICLE_COLLISION`**: Zero at-fault vehicle impact and `>= 0.22 m` dynamic separation.
- **`H4_REAR_REVERSE_GUARD`**: Reverse gear locked out whenever rear clearance `< 2.2 m` or a trailing vehicle closes at `> 2.2 m/s` / `TTC <= 2.6 s`.
- **`H5_HIGHWAY_REAR_IMPACT_GUARD`**: Vetoes panic hard-braking (`EMERGENCY_BRAKE` / `GENTLE_YIELD`) on high-speed avenues/highways when fast-closing rear traffic threatens a rear-end pileup and a pedestrian-safe lateral escape corridor exists.

### Soft Tactical Objectives
- **`S1_FORWARD_OR_ESCAPE_PROGRESS`**, **`S2_CLEARANCE_AND_TTC_MARGIN`**, **`S3_ANTI_STALL_RECOVERY`**, **`S4_PURSUIT_SEPARATION_AND_LOS`**, **`S5_CONTROL_SMOOTHNESS`**, **`S6_SEQUENTIAL_STABILIZATION_AND_SAFE_CALMDOWN`**.

---

## 4. 3-Stage Sequential Counterfactual Arena & Live Shared-Control Co-Pilot

`src/reinforcement/decision-arena.js` stages **10 domain-randomized Cairo traffic, pursuit & highway dilemma scenario families** (`pedestrian-crosswalk`, `ghorz-cut-in`, `double-parked-chicane`, `sealed-cul-de-sac`, `police-pincer-gap`, `slow-truck-overtake`, `curb-pocket-recovery`, `open-sprint-nitro`, `highway-weave-dilemma`, and `multi-step-thread-escape`) on real `integrateVehicle` + `PursuitScanner` physics with realistic `0.55 s` perception-reaction trailing-vehicle braking.

Instead of a myopic 1-step reflex, `TacticalDecisionEnsemble` predicts a **causal 3-stage sequential plan** (`[Stage 1: Escape/Action -> Stage 2: Counter-Steer & Capture Lane -> Stage 3: Safe Lane Calm Slowdown]`). In live Metro City manual driving (`src/reinforcement/sequential-copilot.js`), when a driver weaves toward an obstacle with fast rear traffic closing behind, the Co-Pilot overrides the fatal weave, evades rapidly into the open corridor without braking (`Stage 1`), stabilizes parallel inside the new lane (`Stage 2`), and smoothly de-escalates speed once clear (`Stage 3`).

### Commands
- Fast 240-scenario (`10`-family, 3-stage sequential) unseen counterfactual audit:
  ```bash
  npm run test:decisions
  ```
- Closed-loop 3-stage sequential counterfactual training & checkpoint update (`public/threejs/tactical-decision-model-v1.json`):
  ```bash
  npm run train:decisions
  ```
- Live Metro City Playwright + AEB negative-control verification:
  ```bash
  node tools/verify-sequential-decision-rescue.mjs --mode live-browser-rescue
  ```
- In-game live inspection: open **Tools → Decision lab** to view the live 3-stage plan strip, `RecognizedEnvironment` corridors, `H1–H5` rule badges, all 12 counterfactual 3-stage scores, **Stage Highway Weave Rescue (Live City)**, and **Run 40-Seed Sequential Audit**.
