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
import {
  EMERGENCY_INTELLIGENCE_VERSION,
  EMERGENCY_SCENARIO_FAMILY_IDS,
  INTERVENTION_STATES,
} from "../src/reinforcement/emergency-contracts.js";
import {
  createIntegratedEmergencyController,
  setDefaultEmergencyModels,
} from "../src/reinforcement/emergency-integrated-controller.js";
import {
  buildEmergencyGruNetworkFrame,
  getLiveEmergencyDiagnostics,
  getLiveEmergencySession,
  replayLiveEmergencyWithSystem,
  startLiveEmergencyScenario,
  stepLiveWorldEmergencySession,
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

test("physical vehicle speed controller preserves unprofiled 1x defaults, isolates scope, and 104m legal range-rate lookahead detects high-speed hazards", () => {
  const unprofiled = new World({ seed: "stock-speed-default", traffic: 8, pedestrians: 6 }, "metro");
  assert.equal(unprofiled.getVehicleSpeedControl().scale, 1);
  const basePlayerMax = unprofiled.player.maxSpeed;
  const baseAmb = unprofiled.actors.find((a) => a !== unprofiled.player && a.type === "vehicle");
  const baseAmbMax = baseAmb.maxSpeed;

  unprofiled.setVehicleSpeedControl({ scale: 2.2, scope: "player" });
  assert.equal(unprofiled.getVehicleSpeedControl().simTimeScale, 1);
  assert.ok(unprofiled.player.maxSpeed > basePlayerMax * 2.0, "Player maxSpeed must scale physically");
  assert.ok(Math.abs(baseAmb.maxSpeed - baseAmbMax) < 1e-6, "Player-only scope must leave ambient traffic maxSpeed unchanged");
  assert.equal(baseAmb.spec, null, "Player-only scope must leave default ambient spec null");

  unprofiled.command({ type: "vehicle-speed-control", scale: 2.2, scope: "all" });
  assert.ok(baseAmb.maxSpeed > baseAmbMax * 2.0, "All-vehicles scope must scale ambient vehicle maxSpeed");
  assert.ok((baseAmb.spec?.acceleration ?? 0) > 4.2, "All-vehicles scope must scale ambient vehicle acceleration");

  unprofiled.command({ type: "vehicle-speed-control", scale: 2.2, scope: "player" });
  assert.equal(baseAmb.spec, null, "Switching back to player scope must restore original ambient spec");

  // Cairo Traffic (street-chaos) classSpec + maxSpeed preservation across speed scale & scope transitions
  const wChaos = new World({ seed: "cairo-chaos-speed-spec", cityVersion: 5, traffic: 8, pedestrians: 4 }, "metro");
  wChaos.command({ type: "street-chaos-start" });
  const chaosSedan = wChaos.actors.find((a) => a !== wChaos.player && a.type === "vehicle" && a.kind === "sedan" && a.spec);
  assert.ok(chaosSedan?.spec?.braking > 0 && chaosSedan?.spec?.massKg > 0, "Cairo Traffic sedan must carry full classSpec");
  const origChaosSpec = { ...chaosSedan.spec };
  const origChaosMax = chaosSedan.maxSpeed;
  wChaos.command({ type: "vehicle-speed-control", scale: 2.4, scope: "all" });
  assert.ok(chaosSedan.maxSpeed > origChaosMax * 2.2, "Cairo Traffic sedan maxSpeed must scale under 2.4x all");
  assert.equal(chaosSedan.spec.braking, origChaosSpec.braking, "Cairo Traffic sedan braking must be preserved while scaled");
  assert.equal(chaosSedan.spec.massKg, origChaosSpec.massKg, "Cairo Traffic sedan massKg must be preserved while scaled");
  wChaos.command({ type: "vehicle-speed-control", scale: 1.0, scope: "player" });
  assert.deepEqual(chaosSedan.spec, origChaosSpec, "Restoring player scope must preserve full Cairo Traffic classSpec");
  assert.ok(Math.abs(chaosSedan.maxSpeed - origChaosMax) < 1e-6, "Restoring player scope must restore Cairo Traffic maxSpeed");

  // Cairo Traffic event-spawned vehicle (`lane-change`) while 2.4x all is active -> reset to 1.0x player
  const wChaosSpawn = new World({ seed: "cairo-spawn-check", cityVersion: 5, traffic: 0, pedestrians: 0 }, "metro");
  wChaosSpawn.command({ type: "vehicle-speed-control", scale: 2.4, scope: "all" });
  wChaosSpawn.command({ type: "street-chaos-start", driverMode: "manual" });
  wChaosSpawn.command({ type: "street-chaos-event", kind: "lane-change" });
  const spawnedEvtCar = wChaosSpawn.actors.find((a) => String(a.id).startsWith("chaos-event-"));
  assert.ok(spawnedEvtCar, "street-chaos lane-change event must spawn an event vehicle");
  const expectedUnscaledEvtMax = (wChaosSpawn.config.speedLimit / 3.6) * 1.12;
  assert.ok(Math.abs(spawnedEvtCar.maxSpeed - expectedUnscaledEvtMax * 2.4) < 1e-4, "Event-spawned vehicle must scale by 2.4x under all scope");
  wChaosSpawn.command({ type: "vehicle-speed-control", scale: 1.0, scope: "player" });
  assert.ok(Math.abs(spawnedEvtCar.maxSpeed - expectedUnscaledEvtMax) < 1e-4, "Event-spawned vehicle must restore exact unscaled maxSpeed under player scope");
  assert.ok(spawnedEvtCar.spec?.braking > 0 && spawnedEvtCar.spec?.massKg > 0, "Event-spawned vehicle must retain full classSpec");

  // Mid-run AND same-tick (2.4x -> 1.0x -> 2.4x) speed transition replay fidelity
  const wLive = new World({ seed: "midrun-speed-replay", traffic: 6, pedestrians: 4 }, "metro");
  wLive.command({ type: "vehicle-speed-control", scale: 2.4, scope: "all" });
  wLive.command({ type: "drive", targetSpeed: 30, steer: 0 });
  for (let t = 0; t < 24; t++) wLive.step();
  // Same-tick 1.0x -> 2.4x clamps current drive targetSpeed at 1.0x before raising ceiling back to 2.4x
  wLive.command({ type: "vehicle-speed-control", scale: 1.0, scope: "all" });
  wLive.command({ type: "vehicle-speed-control", scale: 2.4, scope: "all" });
  for (let t = 0; t < 48; t++) wLive.step();
  const wRec = World.fromReplay(wLive.replay());
  assert.deepEqual(wRec.snapshot(), wLive.snapshot(), "Same-tick speed transitions must replay with identical snapshot");

  // Outer live-session shortcut (stepLiveWorldEmergencySession):
  // 1) Prove genuine calm-cache hit on tick 1, then separately test heading, dropout, and scan-age invalidation!
  const liveHeadingWorld = {
    tick: 0,
    mode: "manual",
    config: { emergencyIntelligenceProfile: EMERGENCY_INTELLIGENCE_VERSION, seed: "heading-only-live" },
    player: {
      id: "player",
      type: "vehicle",
      x: 3.8,
      z: 0,
      heading: 0,
      speed: 18,
      steer: 0,
      width: 1.85,
      length: 4.2,
      spec: { braking: 7.4, tireGripMps2: 8.0, maxSteer: 0.56, wheelbase: 2.65, steerRate: 2.65, acceleration: 4.2 },
    },
    actors: [],
    roads: [{ id: "r-live-hdg", axis: "z", fixed: 0, min: -100, max: 400, width: 14 }],
    drivingRoads: [{ id: "r-live-hdg", axis: "z", fixed: 0, min: -100, max: 400, width: 14 }],
    district: { drivingRoads: [{ id: "r-live-hdg", axis: "z", fixed: 0, min: -100, max: 400, width: 14 }] },
    statics: [],
  };
  liveHeadingWorld.actors = [liveHeadingWorld.player];
  const manualKeepCmd = { steer: 0, targetSpeed: 18, maxSpeed: 22, reason: "manual-drive" };
  const liveCmd0 = stepLiveWorldEmergencySession(liveHeadingWorld, liveHeadingWorld.player, manualKeepCmd);
  assert.equal(liveCmd0.reason, "manual-drive");
  const outRefTick0 = getLiveEmergencySession(liveHeadingWorld)?.lastStepOut;
  assert.equal(outRefTick0?.estimatedWorldState?.tick, 0);

  // Genuine calm-cache hit on tick 1 (unchanged straight pose -> lastStepOut reference is NOT recomputed!)
  liveHeadingWorld.tick = 1;
  liveHeadingWorld.player.z = 0.30;
  const liveCmdCalmHit = stepLiveWorldEmergencySession(liveHeadingWorld, liveHeadingWorld.player, manualKeepCmd);
  assert.equal(liveCmdCalmHit, manualKeepCmd, "Calm subtick must return manualKeepCmd fast-path");
  assert.equal(getLiveEmergencySession(liveHeadingWorld)?.lastStepOut, outRefTick0, "Calm subtick must hit outer calm cache without re-running controller");

  // Scan-age invalidation (>= 6 ticks since last scan must bypass outer calm cache and re-sample)
  liveHeadingWorld.tick = 6;
  liveHeadingWorld.player.z = 1.80;
  stepLiveWorldEmergencySession(liveHeadingWorld, liveHeadingWorld.player, manualKeepCmd);
  const outRefTick6 = getLiveEmergencySession(liveHeadingWorld)?.lastStepOut;
  assert.notEqual(outRefTick6, outRefTick0, "Scan age >= 6 ticks must invalidate outer calm cache");
  assert.equal(outRefTick6?.estimatedWorldState?.tick, 6);

  // Sensor dropout invalidation on tick 7 (must bypass outer calm cache when dropoutActive is flagged)
  outRefTick6.estimatedWorldState.sensorHealth.dropoutActive = true;
  liveHeadingWorld.tick = 7;
  liveHeadingWorld.player.z = 2.10;
  stepLiveWorldEmergencySession(liveHeadingWorld, liveHeadingWorld.player, manualKeepCmd);
  const outRefTick7 = getLiveEmergencySession(liveHeadingWorld)?.lastStepOut;
  assert.notEqual(outRefTick7, outRefTick6, "dropoutActive must invalidate outer calm cache");

  // Heading-only invalidation on tick 8 (pure heading jump 0 -> 0.30 rad on fresh tick-7 cache hit window!)
  assert.equal(outRefTick7?.fsmState, "MANUAL_DRIVING");
  liveHeadingWorld.tick = 8;
  liveHeadingWorld.player.heading = 0.30;
  const liveCmdHdg = stepLiveWorldEmergencySession(liveHeadingWorld, liveHeadingWorld.player, manualKeepCmd);
  const liveSessAfterHdg = getLiveEmergencySession(liveHeadingWorld);
  assert.notEqual(liveSessAfterHdg?.lastStepOut, outRefTick7, "Heading-only jump must invalidate outer calm cache");
  assert.notEqual(liveSessAfterHdg?.lastStepOut?.fsmState, "MANUAL_DRIVING", "Heading-only jump must transition FSM out of MANUAL_DRIVING");
  assert.ok((liveSessAfterHdg?.lastStepOut?.authority ?? 0) > 0 && liveCmdHdg !== manualKeepCmd, "Outer live session must engage emergency authority on heading jump");

  // Passive calm-cache must invalidate on stalled scan age (>= 6 ticks) or road-boundary pose drift
  const passiveCtrl = createIntegratedEmergencyController({
    systemId: "selected-multistep-decision-model",
    passiveMonitoringMode: true,
    recordTrace: false,
  });
  const freshCtrl = createIntegratedEmergencyController({
    systemId: "selected-multistep-decision-model",
    passiveMonitoringMode: true,
    recordTrace: false,
  });
  const calmRoad = { id: "r-calm", axis: "z", fixed: 0, min: -100, max: 400, width: 14 };
  const calmPlayer = {
    id: "player",
    type: "vehicle",
    x: 0,
    z: 0,
    heading: 0,
    speed: 18,
    steer: 0,
    width: 1.85,
    length: 4.2,
    spec: { braking: 7.4, tireGripMps2: 8.0, maxSteer: 0.56, wheelbase: 2.65, steerRate: 2.65, acceleration: 4.2 },
  };
  const calmRays = Array.from({ length: 72 }, () => ({ rangeM: 48, kind: "none", hit: false }));
  const calmScan0 = { tick: 0, rangeM: 48, rays: calmRays, tracks: [] };
  const calmWorld = {
    tick: 0,
    mode: "manual",
    player: calmPlayer,
    drivingRoads: [calmRoad],
    district: { drivingRoads: [calmRoad] },
    statics: [],
    sensorScan: calmScan0,
  };
  const step0 = passiveCtrl.step(calmWorld, { steer: 0, targetSpeed: 18 });
  assert.equal(step0.fsmState, "MANUAL_DRIVING");
  // Advance to tick 120 with stalled tick-0 scan and ego drifted near road boundary (x = 6.2 m on 7.0 m half-width)
  calmWorld.tick = 120;
  calmPlayer.x = 6.2;
  calmPlayer.heading = 0.22;
  const cachedStaleOut = passiveCtrl.step(calmWorld, { steer: 0, targetSpeed: 18 });
  const freshStaleOut = freshCtrl.step(calmWorld, { steer: 0, targetSpeed: 18 });
  assert.equal(
    cachedStaleOut.estimatedWorldState.sensorHealth?.dropoutActive,
    true,
    "Stalled 2.0s scan must invalidate passive calm cache and flag dropoutActive",
  );
  assert.equal(cachedStaleOut.fsmState, freshStaleOut.fsmState, "Passive controller must match fresh controller on stalled-scan hazard");
  assert.ok(cachedStaleOut.authority > 0 && cachedStaleOut.authority === freshStaleOut.authority, "Passive controller must ramp authority identically to fresh controller");

  // High-speed 33 m/s (118.8 km/h) stopped obstacle at 68 m (> 48 m short radial scan, within 104 m longRangeForward)
  const scanner = new PursuitScanner({ flexibleCadence: true, egoCompensated: true });
  const est = createSensorWorldEstimator();
  const egoHs = {
    id: "player",
    type: "vehicle",
    x: 0,
    z: 0,
    heading: 0,
    speed: 33,
    steer: 0,
    width: 1.85,
    length: 4.2,
    spec: { braking: 7.4, tireGripMps2: 8.0, maxSteer: 0.56 },
  };
  const stopped68 = {
    id: "stopped-68m",
    type: "vehicle",
    kind: "sedan",
    x: 0,
    z: 68,
    heading: 0,
    speed: 0,
    vx: 0,
    vz: 0,
    width: 1.85,
    length: 4.4,
  };
  const wHs = {
    tick: 0,
    player: egoHs,
    actors: [egoHs, stopped68],
    roads: [{ id: "r0", axis: "z", fixed: 0, min: -100, max: 300, width: 14 }],
    statics: [],
  };
  const scan0 = scanner.sample(wHs);
  wHs.tick = 6;
  egoHs.z = 33 * 0.1;
  const scan6 = scanner.sample(wHs);
  const proxyNoActors = new Proxy(wHs, {
    get(target, prop, receiver) {
      if (prop === "actors" || prop === "actorIndex") throw new Error("FORBIDDEN_ACTORS");
      return Reflect.get(target, prop, receiver);
    },
  });
  est.estimate(proxyNoActors, { scan: scan0 });
  const wsHs = est.estimate(proxyNoActors, { scan: scan6 });
  const centerCorridor = wsHs.corridors.find((c) => c.id === "CENTER");
  assert.equal(wsHs.legalSensorOnly, true);
  assert.ok(centerCorridor.freeDistanceM > 50 && centerCorridor.freeDistanceM < 70, `104 m longRangeForward must resolve 68 m obstacle beyond 48 m short scan (freeDistanceM=${centerCorridor.freeDistanceM})`);
  assert.ok(wsHs.hazards.frontTtcS < 2.6, `104 m longRangeForward lookahead must flag 68 m stopped vehicle at 33 m/s (frontTtcS=${wsHs.hazards.frontTtcS})`);
});


