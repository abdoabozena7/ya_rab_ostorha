import { SCENARIO_VEHICLE_PRESETS, ScenarioDraft, laneDriver } from "./al-warraq-scenarios.js";
import { STEP } from "./config.js";
import {
  certifyEmergencyScenarioSolvability,
  createStandaloneEmergencyScenarioFromPlan,
  getEmergencyScenarioEvaluationMeta,
} from "./emergency-scenario-library.js";

export const PF_BETRAYAL_FAMILIES = Object.freeze([
  "pf-yield-then-brake",
  "pf-hold-then-cut-in",
  "pf-open-then-close-gap",
]);
export const PF_BOX_IN_FAMILY = "pf-certified-box-in";

export function createParallelFuturesBetrayalScenario(family, seed, { holdPromise = false } = {}) {
  if (!PF_BETRAYAL_FAMILIES.includes(family)) throw new RangeError(`Unknown betrayal family: ${family}`);
  const draft = new ScenarioDraft(family, seed, { egoModel: "suv" }, {
    roadWidthRange: [17.2, 18.2],
    laneCount: 5,
    horizonS: 7,
  });
  const { rng } = draft;
  const v = rng.range(18.5, 20.25);
  const onsetS = Math.round(rng.range(0.76, 0.91) / STEP) * STEP;
  const addDriver = (role, preset, s, lat, speedMps, schedule = {}) => draft.addVehicle({
    role, preset, s, lat, speedMps,
    behavior: laneDriver({ laneLat: lat, cruiseSpeedMps: speedMps, respondsToEgo: false, ignoreLeaders: true, ...schedule }),
    force: true,
  });
  const lane = draft.lat(2);
  const gap = draft.lat(3);
  const outer = draft.lat(4);
  const { van, sedan } = SCENARIO_VEHICLE_PRESETS;
  const closing = rng.range(13.2, 14.2);
  const leadV = v - closing;
  const leadS = (draft.egoDims.lengthM + van.lengthM) / 2 + closing * (onsetS + rng.range(0.91, 1.08));
  const rearS = -(draft.egoDims.lengthM + sedan.lengthM) / 2 - rng.range(12, 14.2);
  const rearV = v + rng.range(4.4, 5.1);
  const rearDecel = 6.8;
  const rearBrakeS = (leadS - rearS - (van.lengthM + sedan.lengthM) / 2 - 2.8 -
    (rearV - leadV) ** 2 / (2 * rearDecel)) / (rearV - leadV);
  draft.setEgo({ rank: 2, speedMps: v, human: { profile: "inattentive-cruise", holdLat: lane } });
  addDriver("slow-leader", "van", leadS, lane, leadV);
  // Braking in the centre runs into the fast rear vehicle. Its eventual braking
  // is timed against the slow leader, not the ego, so a valid exit causes no pileup.
  addDriver("closing-follower", "sedan", rearS, lane, rearV, {
    maxBrakeMps2: rearDecel,
    speedWaypoints: [{ t: rearBrakeS, speedMps: leadV, accelMps2: rearDecel }],
  });
  for (const s of [-12, -6, 0, 6, 12]) addDriver("occupied-flank", "suv", s, draft.lat(1), v - 0.4);
  let actor;
  if (family === "pf-yield-then-brake") {
    actor = addDriver("gap-actor", "sedan", rng.range(8, 10.5), gap, v + 0.8, {
      maxBrakeMps2: 7.3,
      speedWaypoints: holdPromise ? [] : [{ t: onsetS, speedMps: 0, accelMps2: 7.3 }],
    });
  } else if (family === "pf-hold-then-cut-in") {
    actor = addDriver("gap-actor", "sedan", rng.range(7.2, 8.4), outer, v - 2.5, {
      latWaypoints: holdPromise ? [] : [{ t: onsetS, lat: gap, durS: 0.95 }],
      speedWaypoints: holdPromise ? [] : [{ t: onsetS + 0.42, speedMps: v - 5.2, accelMps2: 3.8 }],
    });
  } else {
    const nearOuter = gap + 0.60 * (outer - gap);
    actor = addDriver("gap-actor", "sedan", rng.range(10.5, 13), gap + 0.18 * (outer - gap), v - 2.3, {
      latWaypoints: [
        { t: 0.02, lat: nearOuter, durS: 0.52 },
        ...(holdPromise ? [] : [{ t: onsetS, lat: gap, durS: 0.85 }]),
      ],
      speedWaypoints: holdPromise ? [] : [{ t: onsetS, speedMps: 6.3, accelMps2: 5.5 }],
    });
  }
  draft.setMeta({ betrayalOnsetS: onsetS, promisedLateralM: gap - lane, solvabilityBasis: "post-onset-maneuver-witness" });
  const { plan, meta } = draft.build();
  return createStandaloneEmergencyScenarioFromPlan({ plan, meta: { ...meta, betrayingActorId: meta.actorKeyByDraftIndex[actor] } });
}

export function certifyParallelFuturesBetrayal(world) {
  const { betrayalOnsetS } = getEmergencyScenarioEvaluationMeta(world);
  // The witness may not steer into another lane or start braking before the betrayal.
  const witness = certifyEmergencyScenarioSolvability(world, {
    laneSteps: [0, 1, -1, 2, -2],
    onsets: [betrayalOnsetS],
    brakeStarts: [betrayalOnsetS],
    horizonS: world.horizonS,
    dt: STEP,
  });
  const braking = certifyEmergencyScenarioSolvability(world, {
    laneSteps: [0], brakeStarts: [0, 0.3, 0.6, betrayalOnsetS],
    horizonS: world.horizonS, dt: STEP,
  });
  return { ...witness, inLaneBrakingWitness: braking.witness };
}

export function createParallelFuturesBoxInScenario(seed) {
  const draft = new ScenarioDraft(PF_BOX_IN_FAMILY, seed, { egoModel: "suv" }, {
    roadWidthRange: [9.6, 10.1],
    laneCount: 3,
    horizonS: 4,
  });
  const speed = draft.rng.range(20.5, 23.5);
  draft.setEgo({ rank: 1, speedMps: speed, human: { profile: "inattentive-cruise", holdLat: 0 } });
  const timeS = 24 * STEP;
  const leadS = speed * timeS;
  const vanLength = 5.1;
  const vanWidth = 2.04;
  const wall = draft.addStatic({
    role: "immovable-box-leader", s: leadS, lat: 0, lengthM: vanLength, widthM: vanWidth,
  });
  for (const rank of [0, 2]) {
    const lat = draft.lat(rank);
    draft.addVehicle({
      role: "box-flank", preset: "suv", s: leadS * 0.38, lat, speedMps: speed,
      behavior: laneDriver({ laneLat: lat, cruiseSpeedMps: speed, respondsToEgo: false, ignoreLeaders: true }),
      force: true,
    });
  }
  draft.addVehicle({
    role: "box-rear", preset: "sedan", s: -8.5, lat: 0, speedMps: speed + 1,
    behavior: laneDriver({ laneLat: 0, cruiseSpeedMps: speed + 1, respondsToEgo: false, ignoreLeaders: true }),
    force: true,
  });
  // Even absent earlier contact, the discrete friction cone keeps the ego centre
  // strictly inside the parked van at 24 steps, regardless of controller inputs.
  const accelerationBoundMps2 = 10;
  const deviationM = accelerationBoundMps2 * timeS * (timeS + STEP) / 2;
  if (wall < 0 || draft.egoSpec.tireGripMps2 > accelerationBoundMps2 ||
    deviationM >= Math.min(vanLength, vanWidth) / 2) throw new Error("Invalid box-in certificate");
  draft.setMeta({
    solvableCollisionFree: false, unavoidable: true, solvabilityBasis: "analytic-friction-cone",
    unavoidableBound: { timeS, deviationM, accelerationBoundMps2, leadS, halfWidthM: vanWidth / 2, halfLengthM: vanLength / 2 },
  });
  return createStandaloneEmergencyScenarioFromPlan(draft.build());
}
