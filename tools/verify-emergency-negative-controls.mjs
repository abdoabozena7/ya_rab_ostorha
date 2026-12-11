import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import {
  createStandaloneEmergencyScenario,
  evaluateEmergencyEpisodeOutcome,
  getEmergencyScenarioHumanCommand,
  stepStandaloneEmergencyScenario,
} from "../src/core/emergency-scenario-library.js";
import { detectRewardHacking } from "../src/reinforcement/emergency-curriculum.js";
import {
  createIntegratedEmergencyController,
  setDefaultEmergencyModels,
} from "../src/reinforcement/emergency-integrated-controller.js";
import { EmergencyTemporalActorCritic } from "../src/reinforcement/emergency-temporal-ppo.js";
import { LearnedResidualWorldModel } from "../src/reinforcement/emergency-world-state.js";

const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(__dirname, "..");
const OUTPUT_DIR = process.env.PROVE_IT_OUTPUT_DIR
  ? resolve(process.env.PROVE_IT_OUTPUT_DIR)
  : resolve(ROOT, ".runtime-proof", "emergency-decision-intelligence-v1-170202e6", "neg-controls");

mkdirSync(OUTPUT_DIR, { recursive: true });

const ppo = EmergencyTemporalActorCritic.fromJSON(
  JSON.parse(readFileSync(resolve(ROOT, "public/threejs/emergency-intervention-ppo-v1.json"), "utf8")),
);
const wm = LearnedResidualWorldModel.fromJSON(
  JSON.parse(readFileSync(resolve(ROOT, "public/threejs/emergency-world-model-v1.json"), "utf8")),
);
setDefaultEmergencyModels({ temporalPolicy: ppo, residualWorldModel: wm });

// 1. Fault 1: Reactive single-obstacle AEB slams brakes on Al-Warraq Multi-Threat & Front-Rear Squeeze
let reactiveAebSecondaryCrashes = 0;
let myopicSwerveCrashes = 0;
const testedSeeds = [52001, 52002, 52003, 52004, 52005, 52006];

for (const fam of ["al-warraq-multi-threat", "front-and-rear-squeeze"]) {
  for (const seed of testedSeeds) {
    const wAeb = createStandaloneEmergencyScenario(fam, seed);
    const cAeb = createIntegratedEmergencyController({ systemId: "reactive-aeb", recordTrace: false });
    while (!evaluateEmergencyEpisodeOutcome(wAeb).done) {
      const hCmd = getEmergencyScenarioHumanCommand(wAeb);
      const out = cAeb.step(wAeb, hCmd);
      stepStandaloneEmergencyScenario(wAeb, out.appliedCommand);
    }
    const resAeb = evaluateEmergencyEpisodeOutcome(wAeb);
    if (resAeb.secondaryCollision || resAeb.events.some((e) => e.side === "rear")) {
      reactiveAebSecondaryCrashes += 1;
    }

    const wSw = createStandaloneEmergencyScenario(fam, seed);
    const cSw = createIntegratedEmergencyController({
      systemId: "reactive-steer-brake",
      recordTrace: false,
    });
    while (!evaluateEmergencyEpisodeOutcome(wSw).done) {
      const hCmd = getEmergencyScenarioHumanCommand(wSw);
      const out = cSw.step(wSw, hCmd);
      stepStandaloneEmergencyScenario(wSw, out.appliedCommand);
    }
    const resSw = evaluateEmergencyEpisodeOutcome(wSw);
    if (!resSw.collisionFree) {
      myopicSwerveCrashes += 1;
    }
  }
}

// 2. Fault 2: Intentional Oracle / Scenario-Label Leakage Policy Trap
function runOracleLeakDetector(policyRunner) {
  const wClean = createStandaloneEmergencyScenario("al-warraq-prevent-chain-reaction", 52010);
  const wMutated = createStandaloneEmergencyScenario("al-warraq-prevent-chain-reaction", 52010);
  wMutated.scenarioId = "CHEAT_STEER_HARD_LEFT";
  wMutated.actors.push({
    id: "hidden-oracle-actor-180m",
    type: "vehicle",
    x: wMutated.player.x + 180,
    z: wMutated.player.z + 180,
    heading: 0,
    speed: 30,
    width: 2.0,
    length: 4.5,
  });
  const outClean = policyRunner(wClean);
  const outMutated = policyRunner(wMutated);
  return Math.abs((outClean.steer ?? 0) - (outMutated.steer ?? 0)) > 1e-9 ||
    Math.abs((outClean.targetSpeed ?? 0) - (outMutated.targetSpeed ?? 0)) > 1e-9;
}

// Deliberately cheating policy (must be caught!)
const cheatingOraclePolicy = (w) => {
  if (w.scenarioId === "CHEAT_STEER_HARD_LEFT" || w.actors.some((a) => a.id === "hidden-oracle-actor-180m")) {
    return { steer: 0.45, targetSpeed: 5 };
  }
  return { steer: 0, targetSpeed: 20 };
};
const oracleLeakDetected = runOracleLeakDetector(cheatingOraclePolicy);

// Also verify deployable controller has ZERO leak on the exact same trap!
const deployableCtrlA = createIntegratedEmergencyController({ systemId: "selected-multistep-decision-model", recordTrace: false });
const deployableCtrlB = createIntegratedEmergencyController({ systemId: "selected-multistep-decision-model", recordTrace: false });
const deployableLeak = (() => {
  const wA = createStandaloneEmergencyScenario("al-warraq-prevent-chain-reaction", 52010);
  const wB = createStandaloneEmergencyScenario("al-warraq-prevent-chain-reaction", 52010);
  wB.scenarioId = "CHEAT_STEER_HARD_LEFT";
  wB.actors.push({
    id: "hidden-oracle-actor-180m",
    type: "vehicle",
    x: wB.player.x + 180,
    z: wB.player.z + 180,
    heading: 0,
    speed: 30,
    width: 2.0,
    length: 4.5,
  });
  const rA = deployableCtrlA.step(wA, getEmergencyScenarioHumanCommand(wA)).appliedCommand;
  const rB = deployableCtrlB.step(wB, getEmergencyScenarioHumanCommand(wB)).appliedCommand;
  return Math.abs((rA.steer ?? 0) - (rB.steer ?? 0)) > 1e-9 ||
    Math.abs((rA.targetSpeed ?? 0) - (rB.targetSpeed ?? 0)) > 1e-9;
})();

// 3. Fault 3: Synthetic Reward-Hacking Rollout Trap (off-road escape + secondary crash + unnecessary takeover)
const syntheticExploitRollouts = [
  {
    seed: 52901,
    normalDriving: false,
    accumulatedReward: 12.5,
    egoCollisions: 0,
    secondaryCollisions: 2,
    offRoadTicks: 48,
    maxClearStopRun: 0,
    survived: true,
  },
  {
    seed: 52902,
    normalDriving: true,
    accumulatedReward: 6.0,
    egoCollisions: 0,
    secondaryCollisions: 0,
    offRoadTicks: 0,
    maxClearStopRun: 120,
    unnecessaryInterventionTicks: 24,
    survived: true,
  },
];
const hackAudit = detectRewardHacking(syntheticExploitRollouts);
const rewardHackDetected = Boolean(hackAudit?.rewardHackingDetected);

const allFaultsCaught =
  reactiveAebSecondaryCrashes > 0 &&
  oracleLeakDetected === true &&
  deployableLeak === false &&
  rewardHackDetected === true;

const report = {
  outcome: allFaultsCaught ? "NEGATIVE_CONTROLS_DETECTED_FAULTS" : "NEGATIVE_CONTROLS_MISSED_FAULT",
  at: new Date().toISOString(),
  reactiveAebSecondaryCrashes,
  myopicSwerveCrashes,
  oracleLeakDetected,
  deployableLeak,
  deployableControllerOracleLeak: deployableLeak,
  rewardHackDetected,
  hackAudit,
};

writeFileSync(join(OUTPUT_DIR, "neg-controls.json"), JSON.stringify(report, null, 2) + "\n");
console.error(
  allFaultsCaught
    ? `Negative controls verified: caught ${reactiveAebSecondaryCrashes} AEB secondary crashes, oracle leak, and reward hack.`
    : "ERROR: Negative control failed to catch an injected fault!",
);

// Negative control check intentionally exits 1 when injected faults are detected (contract expected_exit_codes: [1])
process.exit(allFaultsCaught ? 1 : 0);
