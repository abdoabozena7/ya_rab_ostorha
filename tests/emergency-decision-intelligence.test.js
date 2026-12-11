import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

import {
  EmergencyInterventionFsm,
  certifyActionWithIndependentSafetyLayer,
} from "../src/core/emergency-intervention-fsm.js";
import { SURVIVE_SCENARIO_CATALOG } from "../src/core/ai-survive.js";
import {
  AL_WARRAQ_SCENARIO_META,
  EMERGENCY_SURVIVE_SCENARIO_CATALOG,
  createPeacefulControlScenario,
  createStandaloneEmergencyScenario,
  evaluateEmergencyEpisodeOutcome,
  getEmergencyScenarioHumanCommand,
  stepEmergencyScenarioActors,
  stepStandaloneEmergencyScenario,
} from "../src/core/emergency-scenario-library.js";
import { EMERGENCY_SCENARIO_FAMILY_IDS, INTERVENTION_STATES } from "../src/reinforcement/emergency-contracts.js";
import {
  createIntegratedEmergencyController,
  setDefaultEmergencyModels,
} from "../src/reinforcement/emergency-integrated-controller.js";
import {
  buildEmergencyGruNetworkFrame,
  getLiveEmergencyDiagnostics,
  replayLiveEmergencyWithSystem,
  startLiveEmergencyScenario,
  stopLiveEmergencyScenario,
} from "../src/reinforcement/emergency-live-session.js";
import { EmergencyTemporalActorCritic } from "../src/reinforcement/emergency-temporal-ppo.js";
import {
  LearnedResidualWorldModel,
  createSensorWorldEstimator,
} from "../src/reinforcement/emergency-world-state.js";
import { ReactiveAebBaseline } from "../src/reinforcement/emergency-decision-candidates.js";
import { PursuitScanner } from "../src/signal_processing/pursuit-scanner.js";
import { SpatialIndex } from "../src/core/spatial-index.js";
import { World } from "../src/core/world.js";
import { METRO_DENSE_CITY } from "../src/core/unified-city.js";
import { KING_LONG_MICROBUS_ID, LIVE_MANUAL_DRIVE_PROFILE } from "../src/core/vehicle-spec.js";

const root = process.cwd();
const ppo = EmergencyTemporalActorCritic.fromJSON(
  JSON.parse(readFileSync(resolve(root, "public/threejs/emergency-intervention-ppo-v1.json"), "utf8")),
);
const wm = LearnedResidualWorldModel.fromJSON(
  JSON.parse(readFileSync(resolve(root, "public/threejs/emergency-world-model-v1.json"), "utf8")),
);
setDefaultEmergencyModels({ temporalPolicy: ppo, residualWorldModel: wm });

test("Original 6 AI Survive scenarios remain intact alongside Al-Warraq and all 13 emergency families", () => {
  assert.equal(SURVIVE_SCENARIO_CATALOG.length, 6);
  assert.equal(EMERGENCY_SCENARIO_FAMILY_IDS.length, 13);
  assert.ok(EMERGENCY_SURVIVE_SCENARIO_CATALOG.length >= 14);
  const warraq = EMERGENCY_SURVIVE_SCENARIO_CATALOG.find(
    (s) => s.id === AL_WARRAQ_SCENARIO_META.id,
  );
  assert.ok(warraq, "Al-Warraq scenario must be registered");
  assert.equal(warraq.title, "Al-Warraq — Prevent the Chain Reaction");
  assert.equal(warraq.titleAr, "حادث دائري الوراق — منع الكارثة المتسلسلة");
});

test("Deployable controller enforces strict sensor-only boundary with zero scenario-label or hidden-actor leakage", () => {
  const wA = createStandaloneEmergencyScenario("al-warraq-prevent-chain-reaction", 54101);
  const wB = createStandaloneEmergencyScenario("al-warraq-prevent-chain-reaction", 54101);
  wB.scenarioId = "FORCED_LEFT_SECRET_LEAK";
  wB.scenarioFamily = "FORCED_LEFT_SECRET_LEAK";
  wB.actors.push({
    id: "distant-invisible-decoy",
    type: "vehicle",
    x: wB.player.x + 195,
    z: wB.player.z - 195,
    heading: 0,
    speed: 25,
    width: 2.0,
    length: 4.5,
  });

  const cA = createIntegratedEmergencyController({ systemId: "selected-multistep-decision-model" });
  const cB = createIntegratedEmergencyController({ systemId: "selected-multistep-decision-model" });

  for (let k = 0; k < 18; k++) {
    const outA = cA.step(wA, getEmergencyScenarioHumanCommand(wA));
    const outB = cB.step(wB, getEmergencyScenarioHumanCommand(wB));
    assert.equal(outA.legalSensorOnly, true);
    assert.equal(outB.legalSensorOnly, true);
    assert.ok(Math.abs(outA.appliedCommand.steer - outB.appliedCommand.steer) < 1e-12);
    assert.ok(Math.abs(outA.appliedCommand.targetSpeed - outB.appliedCommand.targetSpeed) < 1e-12);
    stepStandaloneEmergencyScenario(wA, outA.appliedCommand);
    stepStandaloneEmergencyScenario(wB, outB.appliedCommand);
  }
});

test("Multi-step decision intelligence prevents secondary rear-end collisions where Reactive AEB fails, and avoids peaceful false-positive takeovers", () => {
  const seed = 50002;
  const wAeb = createStandaloneEmergencyScenario("front-and-rear-squeeze", seed);
  const cAeb = createIntegratedEmergencyController({ systemId: "reactive-aeb", recordTrace: false });
  while (!evaluateEmergencyEpisodeOutcome(wAeb).done) {
    const out = cAeb.step(wAeb, getEmergencyScenarioHumanCommand(wAeb));
    stepStandaloneEmergencyScenario(wAeb, out.appliedCommand);
  }
  const resAeb = evaluateEmergencyEpisodeOutcome(wAeb);
  assert.equal(resAeb.egoCollisionFree, false, "Reactive AEB should get rear-ended on front-and-rear squeeze");

  const wSel = createStandaloneEmergencyScenario("front-and-rear-squeeze", seed);
  const cSel = createIntegratedEmergencyController({ systemId: "selected-multistep-decision-model" });
  while (!evaluateEmergencyEpisodeOutcome(wSel).done) {
    const out = cSel.step(wSel, getEmergencyScenarioHumanCommand(wSel));
    assert.ok(INTERVENTION_STATES.includes(out.fsmState));
    stepStandaloneEmergencyScenario(wSel, out.appliedCommand);
  }
  const resSel = evaluateEmergencyEpisodeOutcome(wSel);
  assert.equal(resSel.egoCollisionFree, true, "Selected multi-step architecture must avoid both front and rear impacts");

  // Peaceful control drive -> zero unnecessary takeovers
  const wPeace = createPeacefulControlScenario(58101);
  const cPeace = createIntegratedEmergencyController({ systemId: "selected-multistep-decision-model" });
  let anyTakeover = false;
  while (!evaluateEmergencyEpisodeOutcome(wPeace).done) {
    const out = cPeace.step(wPeace, getEmergencyScenarioHumanCommand(wPeace));
    if (out.takeover) anyTakeover = true;
    stepStandaloneEmergencyScenario(wPeace, out.appliedCommand);
  }
  assert.equal(anyTakeover, false, "Peaceful human driving must not trigger false-positive takeovers");
});

test("Live Grand Metro City v5 session stages Al-Warraq, records frame-by-frame trace, replays baseline, and restores ambient population", () => {
  const world = new World(
    {
      seed: "cairo-42",
      cityVersion: 5,
      densityProfile: METRO_DENSE_CITY,
      cityIntegrity: "city-integrity-v1",
      manualDriveProfile: LIVE_MANUAL_DRIVE_PROFILE,
    },
    "metro",
  );
  const countBefore = world.actors.length;
  startLiveEmergencyScenario(world, {
    scenarioId: "al-warraq-prevent-chain-reaction",
    seed: "warraq-unit-seed-1",
    systemId: "selected-multistep-decision-model",
  });
  for (let t = 0; t < 240 && !getLiveEmergencyDiagnostics(world).outcome?.done; t++) {
    world.step();
  }
  const diagSel = getLiveEmergencyDiagnostics(world);
  assert.equal(diagSel.outcome.collisionFree, true);
  assert.ok(diagSel.traceFrameCount > 20);
  const gruFrame = buildEmergencyGruNetworkFrame(world);
  assert.equal(gruFrame.kind, "emergency-gru");
  assert.equal(gruFrame.available, true);
  assert.ok(gruFrame.edges.length > 0, "GRU network frame must expose genuine topEdges");
  assert.ok(
    gruFrame.edges.every((e) => Number.isFinite(e.weight) && Number.isFinite(e.flux) && Math.abs(e.flux) > 0),
    "Every GRU edge must carry finite non-zero synaptic flux",
  );

  replayLiveEmergencyWithSystem(world, "no-intervention");
  for (let t = 0; t < 420 && !getLiveEmergencyDiagnostics(world).outcome?.done; t++) {
    world.step();
  }
  const diagNoInt = getLiveEmergencyDiagnostics(world);
  assert.equal(diagNoInt.outcome.collisionFree, false);

  stopLiveEmergencyScenario(world);
  assert.equal(world.actors.length, countBefore, "Ambient Metro actor count must be restored exactly");
});

test("FSM final output never contradicts its returned safety certificate and rl-plus-prediction uses deterministic predictor", () => {
  // 1. Boundary & occlusion noSteerToward counterexample: prevOut = +0.16 near left curb with left occlusion
  const fsm = new EmergencyInterventionFsm({
    proposer: {
      kind: "test-boundary-occlusion",
      propose() {
        return { control: { steer: -0.08, aDem: -2.0 }, strategyId: "COMBINED_BRAKE_STEER_RIGHT", replanned: false };
      },
    },
  });
  fsm.state = "AUTONOMOUS_INTERVENTION";
  fsm.authority = 1;
  fsm.prevOut = { steer: 0.16, aDem: -1.0 };
  const ws = {
    provenance: "legal-sensor-fusion",
    tS: 0.5,
    ego: {
      speedMps: 20,
      accelMps2: -1,
      steerRad: 0.16,
      roadLatM: 4.35,
      headingErrorRad: 0.08,
      yawRateRadS: 0.2,
      widthM: 1.85,
      lengthM: 4.4,
      wheelbaseM: 2.6,
      maxSteerRad: 0.55,
      steerRateRadS: 1.3,
      accelerationMps2: 5.5,
      brakingMps2: 9.0,
      tireGripMps2: 8.8,
      gripFactor: 1,
    },
    road: { halfWidthM: 5.2, laneCount: 3, laneWidthM: 3.46 },
    participants: [
      { id: "front", fwdM: 20, latM: 0, relVf: -14, relVl: 0, widthM: 1.9, lengthM: 4.5, kind: "vehicle", sigmaM: 0.1 },
    ],
    occlusion: { left: 0.85, right: 0, front: 0 },
    uncertainty: 0.1,
  };
  const exactCheck = (ctrl, prevCtrl, worldSt) => {
    const r = certifyActionWithIndependentSafetyLayer(
      { control: ctrl },
      { worldState: worldSt, previousControl: prevCtrl, dt: 1 / 60 },
    );
    return (
      r.certified &&
      !r.envelopeOverride &&
      !r.actuatorConditioned &&
      Math.hypot(r.control.steer - ctrl.steer, r.control.aDem - ctrl.aDem) <= 1e-6
    );
  };

  const stepRes = fsm.step({ dt: 1 / 60, tS: 0.5, humanCommand: { steer: 0.16, targetSpeed: 20 }, worldState: ws });
  assert.equal(
    stepRes.safety.certified,
    exactCheck(stepRes.control, { steer: 0.16, aDem: -1.0 }, ws),
    "Full-authority FSM certificate must match exact unmodified validity of final control",
  );
  if (stepRes.control.steer > 1e-6) {
    assert.equal(stepRes.safety.certified, false, "Positive final steer under left noSteerToward must never claim certified=true");
  }

  // 1b. Partial-authority ramp probe A: initial authority 0.05, prevOut.steer=0, prevAi.steer=0.16, left occlusion 0.9
  const fsmRampOcc = new EmergencyInterventionFsm({
    proposer: {
      kind: "test-ramp-occ",
      propose() {
        return { control: { steer: 0.08, aDem: -1.5 }, strategyId: "COMBINED_BRAKE_STEER_LEFT", replanned: false };
      },
    },
  });
  fsmRampOcc.state = "CRITICAL_HAZARD";
  fsmRampOcc.authority = 0.05;
  fsmRampOcc.prevOut = { steer: 0, aDem: 0 };
  fsmRampOcc.prevAi = { steer: 0.16, aDem: -1.0 };
  const wsOcc = {
    ...ws,
    ego: { ...ws.ego, steerRad: 0, roadLatM: 0, headingErrorRad: 0, yawRateRadS: 0 },
    participants: [{ id: "f", fwdM: 34, latM: 0, relVf: -10, relVl: 0, widthM: 1.9, lengthM: 4.5, kind: "vehicle", sigmaM: 0.1 }],
    occlusion: { left: 0.9, right: 0, front: 0 },
  };
  const stepRampOcc = fsmRampOcc.step({ dt: 1 / 60, tS: 0.5, humanCommand: { steer: 0, targetSpeed: 20 }, worldState: wsOcc });
  assert.equal(
    stepRampOcc.safety.certified,
    exactCheck(stepRampOcc.control, { steer: 0, aDem: 0 }, wsOcc),
    "Partial-authority occlusion ramp certificate must match exact check of emitted control",
  );

  // 1c. Partial-authority ramp probe B: halfWidthM=5.2, roadLatM=3.8, headingErrorRad=0.08, authority=0.05
  const fsmRampBnd = new EmergencyInterventionFsm({
    proposer: {
      kind: "test-ramp-bnd",
      propose() {
        return { control: { steer: -0.05, aDem: -2.0 }, strategyId: "COMBINED_BRAKE_STEER_RIGHT", replanned: false };
      },
    },
  });
  fsmRampBnd.state = "CRITICAL_HAZARD";
  fsmRampBnd.authority = 0.05;
  fsmRampBnd.prevOut = { steer: 0, aDem: -2.0 };
  const wsBnd = {
    ...ws,
    ego: { ...ws.ego, steerRad: 0, roadLatM: 3.8, headingErrorRad: 0.08, yawRateRadS: 0, accelMps2: -2 },
    occlusion: { left: 0, right: 0, front: 0 },
  };
  const stepRampBnd = fsmRampBnd.step({ dt: 1 / 60, tS: 0.5, humanCommand: { steer: 0, aDem: -2.0 }, worldState: wsBnd });
  assert.equal(
    stepRampBnd.safety.certified,
    exactCheck(stepRampBnd.control, { steer: 0, aDem: -2.0 }, wsBnd),
    "Partial-authority road-boundary ramp must repair boundary violation and match exact certificate",
  );

  // 2. Verify standalone scenario ego uses city-integrity-v1 bounded translational physics and rl-plus-prediction uses deterministic predictor
  const predCtrl = createIntegratedEmergencyController({ systemId: "rl-plus-prediction" });
  const wPred = createStandaloneEmergencyScenario(AL_WARRAQ_SCENARIO_META.id, 51001);
  assert.equal(wPred.player.spec.cityIntegrity, "city-integrity-v1", "Standalone emergency ego must enforce city-integrity-v1 translational grip");
  let sawDeterministic = false;
  let prevVx = wPred.player.vx, prevVz = wPred.player.vz;
  let maxStepAccel = 0;
  for (let k = 0; k < 120; k++) {
    const out = predCtrl.step(wPred, getEmergencyScenarioHumanCommand(wPred));
    if (out.takeover && out.decisionRecord?.rollout?.predictor === "deterministic-kinematic") {
      sawDeterministic = true;
    }
    const x0 = wPred.player.x, z0 = wPred.player.z;
    stepStandaloneEmergencyScenario(wPred, out.appliedCommand);
    const vx = (wPred.player.x - x0) * 60, vz = (wPred.player.z - z0) * 60;
    if (wPred.events?.length === 0) {
      maxStepAccel = Math.max(maxStepAccel, Math.hypot(vx - prevVx, vz - prevVz) * 60);
    }
    prevVx = vx;
    prevVz = vz;
  }
  assert.equal(sawDeterministic, true, "rl-plus-prediction ablation must execute deterministic-kinematic world model");
  assert.ok(
    maxStepAccel <= (wPred.player.spec.tireGripMps2 ?? 8) + 1e-3,
    `Standalone plant translational acceleration (${maxStepAccel.toFixed(3)}) must not exceed tireGripMps2`,
  );

  // 3. Verify partial human steering normalization parity (+0.25 and -0.25) across SUV and King Long microbus
  for (const [modelName, isBus] of [["suv", false], ["king-long", true]]) {
    for (const normSteer of [0.25, -0.25]) {
      const wSteer = createStandaloneEmergencyScenario(AL_WARRAQ_SCENARIO_META.id, 51001);
      if (isBus) {
        wSteer.player.vehicleModel = KING_LONG_MICROBUS_ID;
        wSteer.player.spec = { ...wSteer.player.spec, maxSteer: 0.51 };
      } else {
        delete wSteer.player.vehicleModel;
        wSteer.player.spec = { ...wSteer.player.spec, maxSteer: 0.62 };
      }
      const cSteer = createIntegratedEmergencyController({ systemId: "selected-multistep-decision-model" });
      const steerRad = normSteer * wSteer.player.spec.maxSteer;
      const outSteer = cSteer.step(wSteer, { steer: steerRad, targetSpeed: wSteer.player.speed });
      const obsHumanSteer = outSteer.estimatedWorldState.observationVector[10];
      assert.ok(
        Math.abs(obsHumanSteer - normSteer) < 1e-5,
        `${modelName} human_steer_norm (${obsHumanSteer}) must equal ${normSteer} without double normalization`,
      );
    }
  }
});

test("linearFrontTtcS uses pure constant-velocity range-rate TTC, missing-scan paths touch zero actors, and live native static impacts register", () => {
  // 1. Equal-speed decelerating lead counterexample via legal sensor estimator: ego=20 m/s, lead decelerating at -8 m/s^2 through 20 m/s at ~10 m gap
  const scanner = new PursuitScanner({ flexibleCadence: true, egoCompensated: true });
  const legalEst = createSensorWorldEstimator();
  const egoActor = { id: "player", type: "vehicle", x: 0, z: 0, heading: 0, speed: 20, steer: 0, width: 1.85, length: 4.2, spec: { braking: 7.4, tireGripMps2: 8.0, maxSteer: 0.56 } };
  const leadActor = { id: "lead-1", type: "vehicle", kind: "sedan", x: 0, z: 14.325, heading: 0, speed: 25.6, vx: 0, vz: 25.6, width: 1.82, length: 4.45 };
  const frameW = {
    tick: 0,
    player: egoActor,
    actors: [egoActor, leadActor],
    roads: [{ id: "r0", axis: "z", fixed: 0, min: -200, max: 400, width: 14 }],
    statics: [],
  };
  let wsLegalCopy = null;
  for (let i = 0; i <= 7; i++) {
    const t = i * 0.1;
    frameW.tick = i * 6;
    egoActor.z = 20 * t;
    const vLead = 25.6 - 8 * t;
    leadActor.z = (egoActor.z + 14.325) + (25.6 - 20) * (t - 0.7) - 4 * (t - 0.7) * (t - 0.7);
    leadActor.speed = vLead;
    leadActor.vz = vLead;
    wsLegalCopy = legalEst.estimate(frameW, { scan: scanner.sample(frameW) });
  }
  assert.ok(wsLegalCopy.hazards.linearFrontTtcS >= 5.5, `Constant-velocity TTC (${wsLegalCopy.hazards.linearFrontTtcS}) at equal ~20 m/s speeds must remain near 6 s despite -8 m/s^2 lead decel`);
  assert.ok(wsLegalCopy.hazards.frontTtcS < 2.2, `Quadratic/stopping-deficit frontTtcS (${wsLegalCopy.hazards.frontTtcS}) must detect -8 m/s^2 lead decel`);
  const aebDec = ReactiveAebBaseline.decide(wsLegalCopy, { baselineState: {} });
  assert.equal(aebDec.intervene, false, "Classical constant-velocity ReactiveAebBaseline must not pre-trigger on lead acceleration alone");

  // 2. Missing-scan zero-actor-access boundary on both estimator and controller
  const baseW = createStandaloneEmergencyScenario(AL_WARRAQ_SCENARIO_META.id, 51002);
  let forbiddenReads = 0;
  const missingScanProxy = new Proxy(baseW, {
    get(target, prop, receiver) {
      if (prop === "actors" || prop === "actorIndex") {
        forbiddenReads += 1;
        throw new Error("FORBIDDEN_actors");
      }
      if (prop === "sensorScan" || prop === "pursuit" || prop === "lastRangeScan") return undefined;
      return Reflect.get(target, prop, receiver);
    },
  });
  const estOut = createSensorWorldEstimator().estimate(missingScanProxy);
  const ctrlOut = createIntegratedEmergencyController({ systemId: "selected-multistep-decision-model", recordTrace: false }).step(
    missingScanProxy,
    { steer: 0, targetSpeed: 18 },
  );
  assert.equal(forbiddenReads, 0, "Missing-scan path must never access world.actors or world.actorIndex");
  assert.equal(estOut.legalSensorOnly, true);
  assert.equal(ctrlOut.legalSensorOnly, true);

  // 3. Real sub-0.35 m/s (0.25 m/s, zero cosmetic damage) native World.step() static barrier impact must fail egoCollisionFree
  const metro = new World(
    { seed: "native-static-impact-check", cityVersion: 5, cityIntegrity: "city-integrity-v1", densityProfile: METRO_DENSE_CITY, manualDriveProfile: LIVE_MANUAL_DRIVE_PROFILE, safeSpaceProfile: "safe-space-v1" },
    "metro",
  );
  startLiveEmergencyScenario(metro, { scenarioId: AL_WARRAQ_SCENARIO_META.id, seed: "native-hit-seed", systemId: "no-intervention" });
  const p = metro.player;
  const fh = p.heading;
  const barrierDist = (p.length ?? 4.2) * 0.5 + 1.0 + 0.002;
  const lowSpeedBarrier = {
    id: "matched-native-barrier-0.25",
    type: "static",
    kind: "barrier",
    x: p.x + Math.sin(fh) * barrierDist,
    z: p.z + Math.cos(fh) * barrierDist,
    heading: fh,
    width: 3.0,
    length: 2.0,
    height: 1.2,
  };
  metro.statics.push(lowSpeedBarrier);
  metro.staticIndex = new SpatialIndex(metro.statics);
  p.speed = 0.25;
  metro.command({ type: "drive", targetSpeed: 0.25, steer: 0 }, false);
  const dmgBefore = p.vehicle?.damage?.impactCount ?? 0;
  for (let k = 0; k < 4; k++) {
    metro.step();
    stepEmergencyScenarioActors(metro);
  }
  const dmgAfter = p.vehicle?.damage?.impactCount ?? 0;
  const liveOut = evaluateEmergencyEpisodeOutcome(metro);
  stopLiveEmergencyScenario(metro);
  assert.equal(dmgAfter, dmgBefore, "0.25 m/s impact is below the 0.35 m/s cosmetic damage threshold");
  assert.equal(p.vehicle?.contact?.hitId, "matched-native-barrier-0.25", "Real World.step() must latch the 0.25 m/s barrier contact");
  assert.equal(liveOut.egoCollisionFree, false, "Sub-0.35 m/s native World static contact must mark egoCollisionFree=false");
  assert.equal(liveOut.collisionFree, false, "Sub-0.35 m/s native World static contact must mark collisionFree=false");
});

