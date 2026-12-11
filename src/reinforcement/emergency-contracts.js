/**
 * Shared architectural contracts, constants, strategy catalog, risk schema,
 * observation provenance labels, and 8-state human-driving authority FSM definitions
 * for Ya Rab Ostorha — Autonomous Emergency Decision Intelligence.
 *
 * Research Prototype Notice: Simulation-based emergency intervention research prototype,
 * not a certified real-world automotive safety system.
 */

export const EMERGENCY_INTELLIGENCE_VERSION = "emergency-decision-intelligence-v1";

export const OBSERVATION_PROVENANCE = Object.freeze({
  GROUND_TRUTH_ORACLE: "ground-truth-simulator-oracle",
  SENSOR_DERIVED: "sensor-derived-range-odometry",
  CAMERA_DERIVED: "camera-derived-pixels-kalman",
  ESTIMATED_WORLD_STATE: "estimated-fused-world-state",
});

export const INTERVENTION_STATES = Object.freeze([
  "MANUAL_DRIVING",
  "RISK_MONITORING",
  "EMERGING_HAZARD",
  "CRITICAL_HAZARD",
  "AUTONOMOUS_INTERVENTION",
  "ACTIVE_RECOVERY",
  "STABILIZATION",
  "SAFE_HANDOVER",
]);

export const DECISION_CANDIDATE_ARCHITECTURES = Object.freeze({
  CANDIDATE_A_EXISTING_BASELINE: "candidate-a-existing-baseline",
  CANDIDATE_B_TEMPORAL_RL: "candidate-b-temporal-rl",
  CANDIDATE_C_EXPLICIT_RISK_PLANNER: "candidate-c-explicit-risk-planner",
  CANDIDATE_D_HYBRID_RL_DECISION_MODEL: "candidate-d-hybrid-rl-decision-model",
  CANDIDATE_E_LEARNED_WORLD_MODEL_PLANNER: "candidate-e-learned-world-model-planner",
});

export const BENCHMARK_SYSTEM_IDS = Object.freeze([
  "no-intervention",
  "reactive-aeb",
  "reactive-steer-brake",
  "existing-yarab-baseline",
  "temporal-model-free-rl",
  "selected-multistep-decision-model",
]);

export const ABLATION_CONFIG_IDS = Object.freeze([
  "rl-only",
  "rl-plus-perception",
  "rl-plus-prediction",
  "explicit-planning-no-rl",
  "rl-plus-decision-model",
  "full-architecture-with-safety",
]);

export const PETROLEUM_TANKER_SPEC = Object.freeze({
  kind: "truck",
  subKind: "petroleum-tanker",
  isHazardousTanker: true,
  lengthM: 11.4,
  widthM: 2.55,
  heightM: 3.55,
  wheelbaseM: 6.2,
  massKg: 24000,
  maxSteerRad: 0.34,
  steerRateRadS: 0.38,
  accelerationMps2: 0.92,
  brakingMps2: 3.4,
  tireGripMps2: 4.5,
  reverseSpeedMps: 1.8,
  rolloverLateralAccelThresholdMps2: 3.6,
});

export const AL_WARRAQ_SCENARIO_META = Object.freeze({
  id: "al-warraq-prevent-chain-reaction",
  variantIds: Object.freeze({
    RECONSTRUCTION_A: "al-warraq-prevent-chain-reaction",
    MULTI_THREAT_B: "al-warraq-multi-threat",
    COUNTERFACTUAL_C: "al-warraq-counterfactual",
  }),
  title: "Al-Warraq — Prevent the Chain Reaction",
  titleAr: "حادث دائري الوراق — منع الكارثة المتسلسلة",
  disclaimer:
    "Prevention-focused highway safety research scenario inspired by publicly reported initiating overtaking/lane-weaving collision risk involving a heavy tanker (Nov 2026). Road geometry, exact positions, and multi-threat variants are synthetic experimental abstractions, not established historical reconstructions.",
});

/**
 * 15 multi-step parameterized recovery strategies evaluated over receding horizons
 * [Phase 1: Immediate 0..0.65s, Phase 2: Capture/Transition 0.65..1.45s, Phase 3: Stabilize/Calm 1.45..2.40s].
 * None of these strategies is hardcoded as universally safe; each is scored against all risk dimensions.
 */
export const RECOVERY_STRATEGY_CATALOG = Object.freeze([
  Object.freeze({
    index: 0,
    id: "MAINTAIN_STABLE_TRAJECTORY",
    label: "Maintain Stable Trajectory",
    family: "maintain",
    lateralOffsetM: 0,
    phase1: Object.freeze({ steerBias: 0, throttle: 0.62, brake: 0, gear: 1 }),
    phase2: Object.freeze({ mode: "align-lane", speedFactor: 0.98, brake: 0 }),
    phase3: Object.freeze({ mode: "calm-hold", speedFactor: 0.95, brake: 0 }),
  }),
  Object.freeze({
    index: 1,
    id: "CONTROLLED_DECELERATION",
    label: "Controlled Progressive Deceleration",
    family: "decelerate",
    lateralOffsetM: 0,
    phase1: Object.freeze({ steerBias: 0, throttle: 0, brake: 0.42, gear: 1 }),
    phase2: Object.freeze({ mode: "align-lane", speedFactor: 0.72, brake: 0.32 }),
    phase3: Object.freeze({ mode: "calm-hold", speedFactor: 0.65, brake: 0 }),
  }),
  Object.freeze({
    index: 2,
    id: "EMERGENCY_BRAKING",
    label: "Full Friction-Limited Emergency Stop",
    family: "brake",
    lateralOffsetM: 0,
    phase1: Object.freeze({ steerBias: 0, throttle: 0, brake: 1.0, gear: 1 }),
    phase2: Object.freeze({ mode: "full-stop", speedFactor: 0, brake: 1.0 }),
    phase3: Object.freeze({ mode: "full-stop", speedFactor: 0, brake: 0.85 }),
  }),
  Object.freeze({
    index: 3,
    id: "COMBINED_BRAKE_STEER_LEFT",
    label: "Trail-Brake + Controlled Left Bypass",
    family: "combined",
    lateralOffsetM: 2.9,
    phase1: Object.freeze({ steerBias: 0.42, throttle: 0, brake: 0.34, gear: 1 }),
    phase2: Object.freeze({ mode: "capture-stabilize", speedFactor: 0.80, brake: 0 }),
    phase3: Object.freeze({ mode: "safe-deescalate", speedFactor: 0.62, brake: 0.25 }),
  }),
  Object.freeze({
    index: 4,
    id: "COMBINED_BRAKE_STEER_RIGHT",
    label: "Trail-Brake + Controlled Right Bypass",
    family: "combined",
    lateralOffsetM: -2.9,
    phase1: Object.freeze({ steerBias: -0.42, throttle: 0, brake: 0.34, gear: 1 }),
    phase2: Object.freeze({ mode: "capture-stabilize", speedFactor: 0.80, brake: 0 }),
    phase3: Object.freeze({ mode: "safe-deescalate", speedFactor: 0.62, brake: 0.25 }),
  }),
  Object.freeze({
    index: 5,
    id: "VERIFIED_ESCAPE_LEFT_MOMENTUM",
    label: "Momentum Left Lane Escape -> Stabilize -> Calm",
    family: "lateral-escape",
    lateralOffsetM: 3.4,
    phase1: Object.freeze({ steerBias: 0.50, throttle: 0.68, brake: 0, gear: 1 }),
    phase2: Object.freeze({ mode: "capture-stabilize", speedFactor: 0.94, brake: 0 }),
    phase3: Object.freeze({ mode: "safe-deescalate", speedFactor: 0.58, brake: 0.38 }),
  }),
  Object.freeze({
    index: 6,
    id: "VERIFIED_ESCAPE_RIGHT_MOMENTUM",
    label: "Momentum Right Lane Escape -> Stabilize -> Calm",
    family: "lateral-escape",
    lateralOffsetM: -3.4,
    phase1: Object.freeze({ steerBias: -0.50, throttle: 0.68, brake: 0, gear: 1 }),
    phase2: Object.freeze({ mode: "capture-stabilize", speedFactor: 0.94, brake: 0 }),
    phase3: Object.freeze({ mode: "safe-deescalate", speedFactor: 0.58, brake: 0.38 }),
  }),
  Object.freeze({
    index: 7,
    id: "EVASIVE_SWERVE_LEFT_STABILIZE",
    label: "Wide Evasive Left Recovery -> Yaw Stabilize",
    family: "evade",
    lateralOffsetM: 4.6,
    phase1: Object.freeze({ steerBias: 0.72, throttle: 0.58, brake: 0, gear: 1 }),
    phase2: Object.freeze({ mode: "capture-stabilize", speedFactor: 0.88, brake: 0 }),
    phase3: Object.freeze({ mode: "safe-deescalate", speedFactor: 0.55, brake: 0.42 }),
  }),
  Object.freeze({
    index: 8,
    id: "EVASIVE_SWERVE_RIGHT_STABILIZE",
    label: "Wide Evasive Right Recovery -> Yaw Stabilize",
    family: "evade",
    lateralOffsetM: -4.6,
    phase1: Object.freeze({ steerBias: -0.72, throttle: 0.58, brake: 0, gear: 1 }),
    phase2: Object.freeze({ mode: "capture-stabilize", speedFactor: 0.88, brake: 0 }),
    phase3: Object.freeze({ mode: "safe-deescalate", speedFactor: 0.55, brake: 0.42 }),
  }),
  Object.freeze({
    index: 9,
    id: "STAGED_DELAYED_BYPASS_LEFT",
    label: "Staged Gap-Wait Trim -> Delayed Left Capture",
    family: "staged",
    lateralOffsetM: 3.3,
    phase1: Object.freeze({ steerBias: 0.06, throttle: 0.15, brake: 0.26, gear: 1 }),
    phase2: Object.freeze({ mode: "delayed-capture-left", speedFactor: 0.86, brake: 0 }),
    phase3: Object.freeze({ mode: "capture-stabilize", speedFactor: 0.74, brake: 0 }),
  }),
  Object.freeze({
    index: 10,
    id: "STAGED_DELAYED_BYPASS_RIGHT",
    label: "Staged Gap-Wait Trim -> Delayed Right Capture",
    family: "staged",
    lateralOffsetM: -3.3,
    phase1: Object.freeze({ steerBias: -0.06, throttle: 0.15, brake: 0.26, gear: 1 }),
    phase2: Object.freeze({ mode: "delayed-capture-right", speedFactor: 0.86, brake: 0 }),
    phase3: Object.freeze({ mode: "capture-stabilize", speedFactor: 0.74, brake: 0 }),
  }),
  Object.freeze({
    index: 11,
    id: "CHICANE_DOUBLE_SWITCH_LR",
    label: "Two-Stage Chicane Thread (Left -> Right Align)",
    family: "chicane",
    lateralOffsetM: 2.8,
    secondOffsetM: -0.8,
    phase1: Object.freeze({ steerBias: 0.54, throttle: 0.60, brake: 0, gear: 1 }),
    phase2: Object.freeze({ mode: "chicane-counter", speedFactor: 0.84, brake: 0 }),
    phase3: Object.freeze({ mode: "capture-stabilize", speedFactor: 0.68, brake: 0.20 }),
  }),
  Object.freeze({
    index: 12,
    id: "CHICANE_DOUBLE_SWITCH_RL",
    label: "Two-Stage Chicane Thread (Right -> Left Align)",
    family: "chicane",
    lateralOffsetM: -2.8,
    secondOffsetM: 0.8,
    phase1: Object.freeze({ steerBias: -0.54, throttle: 0.60, brake: 0, gear: 1 }),
    phase2: Object.freeze({ mode: "chicane-counter", speedFactor: 0.84, brake: 0 }),
    phase3: Object.freeze({ mode: "capture-stabilize", speedFactor: 0.68, brake: 0.20 }),
  }),
  Object.freeze({
    index: 13,
    id: "MINIMUM_RISK_MITIGATION",
    label: "Minimum-Risk Energy Shedding & VRU/Tanker Protection",
    family: "minimum-risk",
    lateralOffsetM: 0,
    phase1: Object.freeze({ steerBias: 0, throttle: 0, brake: 0.62, gear: 1 }),
    phase2: Object.freeze({ mode: "align-lane", speedFactor: 0.35, brake: 0.68 }),
    phase3: Object.freeze({ mode: "calm-hold", speedFactor: 0.20, brake: 0.50 }),
  }),
  Object.freeze({
    index: 14,
    id: "REVERSE_POCKET_EXTRACTION",
    label: "Low-Speed Sealed-Corridor Reverse Extraction",
    family: "reverse",
    lateralOffsetM: 0,
    phase1: Object.freeze({ steerBias: 0.62, throttle: 0.82, brake: 0, gear: -1 }),
    phase2: Object.freeze({ mode: "reverse-unwedge", speedFactor: -0.65, brake: 0 }),
    phase3: Object.freeze({ mode: "forward-recover", speedFactor: 0.50, brake: 0 }),
  }),
]);

export const EMERGENCY_OBS_FEATURE_NAMES = Object.freeze([
  // Ego kinematics & surface (10)
  "ego_speed_norm",
  "ego_accel_norm",
  "ego_steer_norm",
  "ego_yaw_rate_norm",
  "ego_is_microbus",
  "surface_grip_norm",
  "road_width_norm",
  "road_lat_offset_norm",
  "road_left_margin_norm",
  "road_right_margin_norm",
  // Human driver input & conflict (4)
  "human_steer_norm",
  "human_throttle_norm",
  "human_brake_norm",
  "human_conflict_score",
  // 7 Forward + 3 Rear corridor free distances (10)
  "corr_hl_free",
  "corr_ml_free",
  "corr_sl_free",
  "corr_ctr_free",
  "corr_sr_free",
  "corr_mr_free",
  "corr_hr_free",
  "corr_rl_free",
  "corr_rc_free",
  "corr_rr_free",
  // Directional closing TTC & relative speeds (10)
  "front_ttc_inv",
  "front_rel_speed_norm",
  "front_rel_accel_norm",
  "rear_ttc_inv",
  "rear_rel_speed_norm",
  "left_lane_ttc_inv",
  "left_lane_entry_risk",
  "right_lane_ttc_inv",
  "right_lane_entry_risk",
  "heavy_tanker_proximity",
  // VRU, Occlusion, Uncertainty & FSM context (14)
  "vru_urgency",
  "vru_side_bias",
  "occlusion_left_shadow",
  "occlusion_right_shadow",
  "occlusion_front_shadow",
  "obs_uncertainty_level",
  "sensor_dropout_flag",
  "visibility_range_norm",
  "all_forward_sealed_flag",
  "forbid_hard_brake_flag",
  "forbid_reverse_flag",
  "active_intervention_flag",
  "stabilization_progress",
  "heading_error_norm",
]);

export const EMERGENCY_OBS_DIM = EMERGENCY_OBS_FEATURE_NAMES.length; // 48
export const EMERGENCY_TEMPORAL_WINDOW = 4; // 4 frames -> 192 temporal inputs

export const EMERGENCY_SCENARIO_FAMILY_IDS = Object.freeze([
  "al-warraq-tanker-weave",          // 1. Heavy vehicle / Al-Warraq overtaking & chain-reaction prevention
  "al-warraq-multi-threat-rear",     // 2. Front tanker + fast rear vehicle trade-off
  "front-and-rear-squeeze",          // 3. Stopped/braking lead + fast closing rear vehicle
  "sudden-ghorz-cut-in",             // 4. Unsignaled aggressive lateral cut-in
  "simultaneous-lateral-frontal",    // 5. Dual lateral + frontal pincer hazard
  "unexpected-stopped-queue",        // 6. High-speed unexpected stationary queue ahead
  "occluded-pedestrian-emergence",   // 7. VRU stepping from behind parked truck/microbus occlusion
  "rapidly-closing-gap",             // 8. Adjacent gap closes mid-maneuver requiring closed-loop replan
  "reduced-friction-wet-sand",       // 9. Rain puddle / desert sand reduced tire grip emergency
  "limited-visibility-night-rain",   // 10. Downpour short sensor/visibility horizon
  "sensor-dropout-uncertainty",      // 11. Intermittent ray/camera dropout & noisy range estimates
  "uncertain-erratic-weaver",        // 12. Surrounding vehicle with unpredictable multi-mode trajectory
  "unavoidable-minimum-risk",        // 13. Physically unsolvable box-in testing minimum-risk energy/VRU mitigation
]);
