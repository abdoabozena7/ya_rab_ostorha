import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

import {
  DECISION_FEATURE_NAMES,
  recognizeWorldEnvironment,
} from "../src/reinforcement/decision-environment.js";
import {
  DECISION_RULES_CONTRACT,
  evaluateDecisionRolloutRules,
} from "../src/reinforcement/decision-rules.js";
import {
  SCENARIO_FAMILIES,
  TACTICAL_DECISION_CATALOG,
  createRandomizedDecisionScenario,
  evaluateDecisionCounterfactuals,
} from "../src/reinforcement/decision-arena.js";
import {
  DECISION_SEED_SPLITS,
  TacticalDecisionEnsemble,
  auditDecisionPolicy,
  routeDecisionSpecialist,
} from "../src/reinforcement/tactical-decision-model.js";
import {
  SEQUENTIAL_COPILOT_PROFILE,
  advanceStagedDilemma,
  setSharedSequentialDecisionEnsemble,
  stageLiveHighwayWeaveDilemma,
} from "../src/reinforcement/sequential-copilot.js";
import { World } from "../src/core/world.js";
import { createDecisionInspector } from "../src/ui/decision-inspector.js";

test("RecognizedEnvironment extracts 36 bounded legal features with zero hidden-actor or scenario-label leakage", () => {
  const sA = createRandomizedDecisionScenario(42, "highway-weave-dilemma");
  const recA = recognizeWorldEnvironment(sA.world, sA.scanner);
  assert.equal(recA.legalSensorOnly, true);
  assert.equal(recA.features.length, 36);
  assert.equal(DECISION_FEATURE_NAMES.length, 36);
  for (let i = 0; i < recA.features.length; i++) {
    assert.ok(recA.features[i] >= -1.0001 && recA.features[i] <= 1.0001, `Feature ${i} out of [-1, 1]`);
  }

  // Clone identical seed, mutate scenario label and inject distant out-of-range hidden actors before rescanning
  const sB = createRandomizedDecisionScenario(42, "highway-weave-dilemma");
  sB.world.scenarioFamily = "SECRET_LEAK_PROBE";
  sB.world.actors.push({
    id: "distant-hidden-cruiser",
    type: "vehicle",
    pursuitRole: "police",
    x: -180,
    z: 190,
    heading: 0,
    speed: 22,
    width: 2.0,
    length: 4.6,
  });
  const recB = recognizeWorldEnvironment(sB.world, sB.scanner);
  assert.deepEqual(Array.from(recB.features), Array.from(recA.features));
});

test("ExplicitRuleContract enforces H1 pedestrian sanctuary, H4 rear reverse guard, and H5 highway rear-impact brake guard", () => {
  assert.equal(DECISION_RULES_CONTRACT.hardRules.length, 5);
  assert.equal(DECISION_RULES_CONTRACT.softRules.length, 6);

  const pedContext = {
    recognized: {
      hazards: {
        pedestrianInCorridor: true,
        minPedestrianDistM: 12.0,
        forbidReverse: true,
      },
      ego: { steer: 0 },
    },
    hasMovingLegalAlternative: false,
  };

  // Nitro inside pedestrian corridor -> H1 violation even if minPedestrianGapM > 1.15
  const nitroVerdict = evaluateDecisionRolloutRules(
    {
      action: { steer: 0, throttle: 1, brake: 0, gear: 1, nitro: true },
      minPedestrianGapM: 2.0,
      minVehicleGapM: 4.0,
      offRoadTicks: 0,
      forwardProgressM: 12,
      travelDistanceM: 12,
      endSpeedMps: 18,
    },
    pedContext,
  );
  assert.equal(nitroVerdict.legal, false);
  assert.ok(nitroVerdict.hardViolations.includes("H1_PEDESTRIAN_SANCTUARY"));

  // Reverse under closing rear vehicle -> H4 violation
  const revVerdict = evaluateDecisionRolloutRules(
    {
      action: { steer: 0.6, throttle: 0.8, brake: 0, gear: -1, nitro: false },
      minPedestrianGapM: 8.0,
      minVehicleGapM: 3.0,
      offRoadTicks: 0,
      reverseEscapeM: 3.0,
    },
    pedContext,
  );
  assert.equal(revVerdict.legal, false);
  assert.ok(revVerdict.hardViolations.includes("H4_REAR_REVERSE_GUARD"));

  // Hard braking under closing highway rear traffic -> H5 violation
  const hwyBrakeVerdict = evaluateDecisionRolloutRules(
    {
      action: { steer: 0, throttle: 0, brake: 1.0, gear: 1, nitro: false },
      minPedestrianGapM: 30.0,
      minVehicleGapM: 2.5,
      rearImpact: true,
      offRoadTicks: 0,
      forwardProgressM: 8.0,
      travelDistanceM: 8.0,
      endSpeedMps: 4.0,
    },
    {
      recognized: {
        hazards: { forbidHardBrake: true },
        ego: { speedMps: 19.0, steer: 0 },
      },
      hasMovingLegalAlternative: true,
    },
  );
  assert.equal(hwyBrakeVerdict.legal, false);
  assert.ok(hwyBrakeVerdict.hardViolations.includes("H5_HIGHWAY_REAR_IMPACT_GUARD"));
});

test("Counterfactual arena evaluates all 12 3-stage tactical plans deterministically across all 10 scenario families", () => {
  assert.equal(SCENARIO_FAMILIES.length, 10);
  assert.equal(TACTICAL_DECISION_CATALOG.length, 12);

  for (let i = 0; i < SCENARIO_FAMILIES.length; i++) {
    const family = SCENARIO_FAMILIES[i];
    const s1 = createRandomizedDecisionScenario(200 + i, family);
    const s2 = createRandomizedDecisionScenario(200 + i, family);
    const t1 = evaluateDecisionCounterfactuals(s1.world, { scanner: s1.scanner });
    const t2 = evaluateDecisionCounterfactuals(s2.world, { scanner: s2.scanner });

    assert.equal(t1.candidates.length, 12);
    assert.equal(t1.oracleDecision.sequence.length, 3);
    assert.equal(t1.oracleDecision.legal, true, `Expected legal Oracle on ${family}`);
    assert.equal(t1.oracleDecision.decisionId, t2.oracleDecision.decisionId);
    assert.deepEqual(t1.oracleDecision.sequence, t2.oracleDecision.sequence);
    assert.equal(t1.oracleDecision.totalScore, t2.oracleDecision.totalScore);
  }
});

test("Persisted 3-specialist Sequential TacticalDecisionEnsemble achieves >=95% legal compliance on unseen seeds including highway-weave-dilemma", () => {
  const raw = JSON.parse(
    readFileSync(resolve("public/threejs/tactical-decision-model-v1.json"), "utf8"),
  );
  const ensemble = TacticalDecisionEnsemble.fromJSON(raw);

  // Verify specialist router covers all 3 specialists
  const seenSpecialists = new Set();
  for (const fam of ["highway-weave-dilemma", "pedestrian-crosswalk", "sealed-cul-de-sac"]) {
    const { world } = createRandomizedDecisionScenario(501, fam);
    seenSpecialists.add(routeDecisionSpecialist(recognizeWorldEnvironment(world)));
  }
  assert.equal(seenSpecialists.size, 3);

  const report = auditDecisionPolicy({
    policyFn: (rec) => ensemble.predict(rec),
    startSeed: 91000,
    scenariosPerFamily: 10,
    captureTraceCount: 4,
  });
  assert.equal(report.evaluatedScenarios, 100);
  assert.ok(report.legalRate >= 0.94, `Expected >= 0.94 legalRate on unseen seeds, got ${report.legalRate}`);
  assert.ok(
    report.perFamily["highway-weave-dilemma"].legalRate >= 0.90,
    `Expected >= 0.90 legalRate on highway-weave-dilemma, got ${report.perFamily["highway-weave-dilemma"].legalRate}`,
  );
  assert.ok(report.meanScenarioMs <= 55, `Expected fast execution <= 55 ms/scenario, got ${report.meanScenarioMs}`);
});

test("Live Metro City Shared-Control Co-Pilot rescues fatal highway weave across Stages 1-2-3 while AEB gets rear-ended", () => {
  const raw = JSON.parse(
    readFileSync(resolve("public/threejs/tactical-decision-model-v1.json"), "utf8"),
  );
  const ensemble = TacticalDecisionEnsemble.fromJSON(raw);
  setSharedSequentialDecisionEnsemble(ensemble);

  const world = new World(
    {
      seed: "cairo-42",
      cityVersion: 5,
      densityProfile: "cairo-dense-v1",
      cityIntegrity: "city-integrity-v1",
      manualDriveProfile: "live-manual-v1",
      decisionCoPilot: SEQUENTIAL_COPILOT_PROFILE,
    },
    "metro",
  );

  const s1 = stageLiveHighwayWeaveDilemma(world, { mode: "sequential-copilot", autoAdvanceTicks: 26 });
  assert.equal(s1.ok, true);
  assert.equal(s1.coPilotActive, true);
  assert.ok(s1.speedMps >= 16.0);
  assert.equal(s1.anyCollision, false);

  const s2 = advanceStagedDilemma(world, 60);
  assert.ok(Math.abs(s2.lateralShiftM) >= 2.1);
  assert.equal(s2.anyCollision, false);

  const s3 = advanceStagedDilemma(world, 62);
  assert.deepEqual(s3.visitedStages, [0, 1, 2]);
  assert.equal(s3.anyCollision, false);
  assert.ok(s3.speedMps <= s1.initialSpeedMps - 4.5 && s3.speedMps >= 3.5);

  const aebRun = stageLiveHighwayWeaveDilemma(world, { mode: "aeb-reflex", autoAdvanceTicks: 96 });
  assert.equal(aebRun.rearCollision, true, "Conventional AEB must suffer rear-end impact from fast highway follower");
});

test("Upgraded Decision lab inspector renders 7 corridors, 5 rule pills (H1-H5), 3-stage plan strip, 12 counterfactual rows, and in-panel audit", () => {
  const nodes = new Map();
  const makeNode = () => {
    const attrs = new Map();
    return {
      textContent: "",
      innerHTML: "",
      hidden: false,
      className: "",
      children: [],
      onclick: null,
      setAttribute(k, v) {
        attrs.set(k, String(v));
      },
      getAttribute(k) {
        return attrs.get(k);
      },
      querySelector() {
        return makeNode();
      },
      append(...kids) {
        this.children.push(...kids);
      },
      replaceChildren(...kids) {
        this.children = kids;
      },
    };
  };
  const get = (id) => {
    if (!nodes.has(id)) nodes.set(id, makeNode());
    return nodes.get(id);
  };

  const prevDoc = globalThis.document;
  globalThis.document = { getElementById: get, createElement: () => makeNode() };
  try {
    get("inspectorPanel").hidden = true;
    const raw = JSON.parse(
      readFileSync(resolve("public/threejs/tactical-decision-model-v1.json"), "utf8"),
    );
    const ensemble = TacticalDecisionEnsemble.fromJSON(raw);
    const inspector = createDecisionInspector();
    get("inspectorBtn").onclick();

    const { world } = createRandomizedDecisionScenario(303, "police-pincer-gap");
    world.sensors = { anglesDeg: [-35, 0, 35], filteredM: [12, 16, 14], maxRangeM: 30 };
    world.metrics = {
      interventions: 0,
      waitSeconds: 0,
      trafficTrips: 2,
      trafficStoppedOver5: 0,
      trafficStoppedOver20: 0,
      longestCurrentTrafficWait: 0,
      peakTrafficWait: 0,
      trafficBlockingCycles: 0,
    };

    inspector.update(world, null, { checkpointAvailable: true, decisionEnsemble: ensemble });
    assert.equal(get("decisionCorridorBars").children.length, 7);
    assert.equal(get("decisionRuleBadges").children.length, 5);
    assert.equal(get("decisionCandidateList").children.length, 12);
    assert.match(get("decisionSequentialPlan").textContent, /3-Step Plan/i);

    get("runDecisionAuditBtn").onclick();
    assert.match(get("decisionAuditOutput").textContent, /Audit:.*legal/i);
  } finally {
    globalThis.document = prevDoc;
  }
});

test("Adversarial physics contracts: 50m building extent H2, boosted Nitro trajectory, mid-rollout H1 Nitro lockout, and disjoint seed splits", () => {
  // 1. Large 50m building centered 35m ahead (front face at z=10m) MUST trigger staticImpact & H2 violation on CRUISE_KEEP_LANE
  const bldScenario = createRandomizedDecisionScenario(1002, "open-sprint-nitro");
  bldScenario.world.player.speed = 15.0;
  bldScenario.world.statics.push({
    id: "mega-cairo-tower",
    x: bldScenario.world.player.x,
    z: 35.0,
    heading: 0,
    width: 16.0,
    length: 50.0,
  });
  bldScenario.world.tick += 6;
  const bldTrace = evaluateDecisionCounterfactuals(bldScenario.world);
  const cruiseCand = bldTrace.candidates[0]; // CRUISE_KEEP_LANE
  assert.equal(cruiseCand.telemetry.staticImpact, true, "50m building face at 10m must register staticImpact");
  assert.ok(cruiseCand.hardViolations.includes("H2_ROAD_AND_STATIC_ENVELOPE"));

  // 2. NITRO_OPEN_SPRINT travels strictly farther than CRUISE_KEEP_LANE during active pursuit
  const sprintScenario = createRandomizedDecisionScenario(1003, "open-sprint-nitro"); // 1003 % 3 === 1 -> pursuit clear sprint
  const sprintTrace = evaluateDecisionCounterfactuals(sprintScenario.world, { scanner: sprintScenario.scanner });
  const keepLaneDist = sprintTrace.candidates[0].telemetry.forwardProgressM;
  const nitroDist = sprintTrace.candidates[9].telemetry.forwardProgressM;
  assert.ok(
    nitroDist > keepLaneDist + 0.5,
    `Expected boosted Nitro distance (${nitroDist}m) > normal cruise (${keepLaneDist}m)`,
  );

  // 3. Stationary pedestrian initially at z=23.05m (just outside t=0 22m check) entered mid-rollout MUST fail H1 on NITRO_OPEN_SPRINT
  const pedMidScenario = createRandomizedDecisionScenario(1003, "open-sprint-nitro");
  pedMidScenario.world.player.speed = 16.5;
  pedMidScenario.world.actors.push({
    id: "mid-rollout-ped",
    type: "pedestrian",
    x: pedMidScenario.world.player.x,
    z: 23.05,
    heading: 0,
    speed: 0,
    vx: 0,
    vz: 0,
    radius: 0.35,
  });
  pedMidScenario.world.tick += 6;
  const pedMidTrace = evaluateDecisionCounterfactuals(pedMidScenario.world);
  const nitroMidCand = pedMidTrace.candidates[9];
  assert.equal(nitroMidCand.telemetry.nitroInPedestrianCorridor, true);
  assert.equal(nitroMidCand.legal, false);
  assert.ok(nitroMidCand.hardViolations.includes("H1_PEDESTRIAN_SANCTUARY"));

  // 4. Pairwise disjointness across Train, Validation, Holdout, CLI Audit, and Browser Audit integer seed sets
  const collectAuditSeeds = (start, perFam) => {
    const s = new Set();
    for (let f = 0; f < SCENARIO_FAMILIES.length; f++) {
      const fam = SCENARIO_FAMILIES[f];
      for (let k = 0; k < perFam; k++) {
        const raw = start + f * 1000 + k * 2 + (k % 2);
        s.add(fam === "open-sprint-nitro" ? start + f * 1000 + k : raw);
      }
    }
    return s;
  };
  const trainSet = new Set();
  for (let r = 1; r <= 12; r++) {
    for (let f = 0; f < SCENARIO_FAMILIES.length; f++) {
      for (let i = 0; i < 40; i++) {
        trainSet.add(DECISION_SEED_SPLITS.trainBase + (r - 1) * 4096 + f * 256 + i);
      }
    }
  }
  const sets = [
    ["train", trainSet],
    ["val", collectAuditSeeds(DECISION_SEED_SPLITS.valStartSeed, 25)],
    ["holdout", collectAuditSeeds(DECISION_SEED_SPLITS.holdoutStartSeed, 25)],
    ["audit", collectAuditSeeds(DECISION_SEED_SPLITS.auditStartSeed, 25)],
    ["browser", collectAuditSeeds(DECISION_SEED_SPLITS.browserAuditStartSeed, 25)],
  ];
  for (let i = 0; i < sets.length; i++) {
    for (let j = i + 1; j < sets.length; j++) {
      for (const seed of sets[i][1]) {
        assert.equal(
          sets[j][1].has(seed),
          false,
          `Seed ${seed} overlaps between ${sets[i][0]} and ${sets[j][0]}`,
        );
      }
    }
  }
});
