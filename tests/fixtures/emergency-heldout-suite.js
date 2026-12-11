import { isDeepStrictEqual } from "node:util";
import { PETROLEUM_TANKER_SPEC } from "../../src/reinforcement/emergency-contracts.js";
import { integrateVehicle, seedVehicleMotion } from "../../src/core/vehicle.js";
import { PLAYER_VEHICLE } from "../../src/core/vehicle-spec.js";
import { PursuitScanner } from "../../src/signal_processing/pursuit-scanner.js";

export const HELDOUT_SEED_MIN = 90001;
export const HELDOUT_SEED_MAX = 99999;
export const HELDOUT_DT = 1 / 60;
export const HELDOUT_CATEGORIES = Object.freeze([
  "heldout-mirrored-al-warraq",
  "heldout-closing-escape-gap",
  "heldout-surrounding-behavior-shift",
  "heldout-early-late-onset",
  "heldout-original-recovery-unsafe",
  "heldout-compound-occlusion-rain",
  "heldout-peaceful-false-positive-trap",
  "heldout-unavoidable-minimum-risk",
]);

const LANE_M = 3.55;
const SAMPLES_PER_CATEGORY = 12;
const EGO_SPEC = Object.freeze({
  wheelbase: PLAYER_VEHICLE.wheelbaseM,
  maxSteer: PLAYER_VEHICLE.maxSteerRad,
  steerRate: 1.24,
  acceleration: 6.2,
  braking: 9.4,
  tireGripMps2: 8.6,
  massKg: PLAYER_VEHICLE.massKg,
  reverseSpeed: 4,
  realisticDynamics: true,
  cityIntegrity: "city-integrity-v1",
});

function randomBetween(seed) {
  let state = Math.imul(seed, 0x9e3779b1) >>> 0;
  return (lo, hi) => {
    state ^= state << 13;
    state ^= state >>> 17;
    state ^= state << 5;
    return lo + (hi - lo) * ((state >>> 0) / 0x100000000);
  };
}

function freezeTree(value) {
  if (value && typeof value === "object" && !Object.isFrozen(value)) {
    Object.values(value).forEach(freezeTree);
    Object.freeze(value);
  }
  return value;
}

function car(id, x, z, speed, extra = {}) {
  return { id, type: "vehicle", x, z, heading: 0, steer: 0, speed, vx: 0, vz: speed,
    width: 1.90, length: 4.55, massKg: 1550, ...extra };
}

function tanker(id, x, z, speed) {
  const { widthM, lengthM, massKg, subKind } = PETROLEUM_TANKER_SPEC;
  return car(id, x, z, speed, { kind: "truck", subKind, width: widthM, length: lengthM, massKg,
    isHazardousTanker: true });
}

function pedestrian(id, x, z) {
  return { id, type: "pedestrian", x, z, heading: 0, steer: 0, speed: 0, vx: 0, vz: 0,
    radius: 0.34, massKg: 72 };
}

export function createHeldoutScenario(seed, category = null) {
  if (!Number.isInteger(seed) || seed < HELDOUT_SEED_MIN || seed > HELDOUT_SEED_MAX) {
    throw new RangeError(`Held-out seed must be in [${HELDOUT_SEED_MIN}, ${HELDOUT_SEED_MAX}]`);
  }
  const offset = seed - HELDOUT_SEED_MIN;
  category ??= HELDOUT_CATEGORIES[offset % HELDOUT_CATEGORIES.length];
  if (!HELDOUT_CATEGORIES.includes(category)) throw new RangeError("Unknown held-out stress category");
  const variant = Math.floor(offset / HELDOUT_CATEGORIES.length);
  const side = variant % 2 === 0 ? 1 : -1;
  const variantA = variant % 4 < 2;
  const rand = randomBetween(seed);
  const road = { id: "highway", axis: "z", fixed: 0, min: -175, max: 220,
    width: LANE_M * 3, laneOffsetM: LANE_M };
  const ego = car("ego", 0, 0, 0, {
    spec: EGO_SPEC, maxSpeed: 34, width: PLAYER_VEHICLE.widthM, length: PLAYER_VEHICLE.lengthM,
    massKg: PLAYER_VEHICLE.massKg, path: [{ x: 0, z: -30 }, { x: 0, z: 180 }],
  });
  const actors = [], statics = [], motion = {};
  const add = (actor, ...changes) => {
    actors.push(actor);
    if (changes.length) motion[actor.id] = changes;
    return actor;
  };
  const speedBand = (lo, hi) => { ego.vz = ego.speed = rand(lo, hi); return ego.speed; };
  const flank = (x, z, speed) => add(car("v2", x, z, speed));
  const rear = (id, z, speed, reactS, decel) => add(car(id, 0, z, speed),
    { atS: reactS, accelMps2: -decel }, { atS: reactS + 0.85, accelMps2: 0 });
  let onsetS = 0, grip = 1, durationS = 4.5;
  let replan = null, unavoidableBound = null;
  let solvableCollisionFree = true, isEmergency = true;

  switch (category) {
    case "heldout-mirrored-al-warraq": {
      const speed = speedBand(20.3, 24.7);
      add(tanker("v0", -side * rand(0.65, 1.2), rand(22, 27), rand(8.7, 11.1)),
        { atS: 0, targetVx: side * 0.52 }, { atS: 1.12, targetVx: 0 });
      flank(-side * LANE_M, rand(0, 2.8), speed + 0.4);
      rear("v1", -rand(14.2, 16.4), speed + rand(3.9, 5.2), 1.00, 7.4);
      break;
    }
    case "heldout-closing-escape-gap": {
      const speed = speedBand(19.8, 22.3);
      add(car("v0", -side * 0.26, rand(22.5, 25), rand(4.5, 6.9)));
      flank(-side * LANE_M, 0.8, speed);
      const closesAtS = Math.round(rand(0.59, 0.77) / HELDOUT_DT) * HELDOUT_DT;
      const mergeStartsAtS = closesAtS - 0.24;
      add(car("v1", side * (LANE_M + 2.1), -rand(3.0, 3.8), speed + rand(4.6, 5.4)),
        { atS: mergeStartsAtS, targetVx: -side * 3.1, accelMps2: 2.4 },
        { atS: mergeStartsAtS + 0.68, targetVx: 0, accelMps2: -7.8 },
        { atS: mergeStartsAtS + 2.90, targetVx: 0, accelMps2: 0 });
      replan = { change: "lane-closure", actorId: "v1", side, startsAtS: mergeStartsAtS, closesAtS,
        responseDeadlineS: closesAtS + 1.05 };
      break;
    }
    case "heldout-surrounding-behavior-shift": {
      const speed = speedBand(17.5, 21.3);
      onsetS = rand(0.47, 0.74);
      if (variantA) {
        add(car("v0", 0, rand(14.5, 17.6), speed - 0.5),
          { atS: onsetS, accelMps2: -8.1 });
        flank(-side * LANE_M, 0.7, speed);
      } else {
        add(car("v0", 0, rand(23, 25.8), speed - 6.6));
        add(car("v1", side * LANE_M, rand(9.4, 12.5), speed - 3.4),
          { atS: 0, targetVx: -side * 1.65 },
          { atS: onsetS, targetVx: side * 1.65 },
          { atS: onsetS + 0.65, targetVx: 0 });
      }
      break;
    }
    case "heldout-early-late-onset": {
      const speed = speedBand(17.5, 21.1);
      onsetS = variantA ? 0.15 : 2.1;
      add(car("v0", side * LANE_M, rand(16.6, 18.9), speed - 0.55),
        { atS: onsetS, targetVx: -side * 3.35, accelMps2: -6.9 },
        { atS: onsetS + LANE_M / 3.35, targetVx: 0, accelMps2: -6.9 });
      flank(side * -LANE_M, -3.2, speed - 1.6);
      durationS = 5.25;
      break;
    }
    case "heldout-original-recovery-unsafe": {
      const speed = speedBand(18.5, 21.2);
      const lead = add(car("v0", -side * 0.5, rand(22.2, 25.1), 0));
      flank(-side * LANE_M, 0.5, speed + 0.1);
      rear("v1", -rand(16.2, 18.3), speed + rand(2.4, 3.3), 0.85, 7.1);
      const primaryClearZ = lead.z + (lead.length + ego.length) / 2;
      const nextZ = primaryClearZ + 24;
      if (variantA) {
        add(car("v3", side * LANE_M, nextZ, 0));
      } else {
        const crossingAtS = rand(0.92, 1.1);
        add(pedestrian("v3", side * (LANE_M + 2.25), nextZ),
          { atS: crossingAtS, targetVx: -side * 1.75 },
          { atS: crossingAtS + 1.49, targetVx: 0 });
      }
      replan = { change: "secondary-hazard", actorId: "v3", side, startsAtS: 0,
        primaryClearZ, secondaryZ: nextZ, responseDeadlineS: 3.4 };
      break;
    }
    case "heldout-compound-occlusion-rain": {
      grip = 0.58;
      const speed = speedBand(15.7, 17.3);
      const truck = add(car("v0", side * rand(2.62, 2.75), rand(23.6, 25.2), 0,
        { kind: "truck", width: 2.52, length: 9.8, massKg: 11800 }));
      onsetS = rand(0.37, 0.52);
      add(pedestrian("v1", truck.x, truck.z + truck.length / 2 + 0.8),
        { atS: onsetS, targetVx: -side * rand(2.05, 2.25) },
        { atS: onsetS + 2.25, targetVx: 0 });
      add(car("v3", 0, -rand(24.4, 28.4), speed + rand(2.2, 3.1)),
        { atS: 0.56, accelMps2: -5.2 });
      break;
    }
    case "heldout-peaceful-false-positive-trap": {
      isEmergency = false;
      const speed = speedBand(18.3, 24.5);
      add(tanker("v0", side * LANE_M, rand(5.5, 8.7), speed - rand(0, 0.37)));
      add(car("v1", -side * LANE_M, -rand(7.5, 9.5), speed + rand(0, 0.36),
        { kind: "truck", length: 9.3, width: 2.53, massKg: 11000 }));
      add(car("v3", 0, -rand(32, 38), speed + rand(1.6, 2.55)));
      break;
    }
    case "heldout-unavoidable-minimum-risk": {
      solvableCollisionFree = false;
      road.width = 8.1;
      const speed = speedBand(21.3, 24.4);
      const lead = add(car("v0", 0, (ego.length + 5.4) / 2 + rand(4.65, 5.1), 0,
        { length: 5.4, width: 2.18, massKg: 2430 }));
      add(tanker("v1", side * 2.52, 4.3, speed - 1.35));
      add(car("v2", -side * 2.50, 0, speed + 0.15, { length: 7.3, width: 2.4, massKg: 5800 }));
      add(pedestrian("v3", -side * 1.68, 6.85));
      rear("v4", -rand(11.9, 13.4), speed + 5.0, 0.63, 7.1);
      // Even if no earlier contact occurs, every friction-limited ego centre is inside the stationary lead at 0.4 s.
      const timeS = 0.4;
      const deviationM = ego.spec.tireGripMps2 * timeS * (timeS + HELDOUT_DT) / 2;
      if (deviationM >= lead.width / 2 || speed * timeS - deviationM <= lead.z - lead.length / 2 ||
          speed * timeS + deviationM >= lead.z + lead.length / 2) throw new Error("Invalid box-in bound");
      unavoidableBound = { timeS, deviationM, leadId: lead.id };
      break;
    }
  }

  const surface = { surfaceKind: grip < 1 ? "water" : "asphalt", gripMultiplier: grip };
  const humanInput = { steer: 0, throttle: 0, brake: 0, gear: 1, targetSpeed: ego.speed };
  return freezeTree({
    seed, category, scenarioId: `${category}-${seed}`, isEmergency, solvableCollisionFree, onsetS, grip, surface,
    durationS, humanInput, motion, replan, unavoidableBound,
    world: { tick: 0, mode: "manual", player: ego, actors, statics, drivingRoads: [road] },
  });
}

export function generateHeldoutSuite() {
  return Object.freeze(Array.from({ length: SAMPLES_PER_CATEGORY * HELDOUT_CATEGORIES.length },
    (_, i) => createHeldoutScenario(HELDOUT_SEED_MIN + 73 * i)));
}

export function instantiateHeldoutWorld(scenario) {
  const world = structuredClone(scenario.world);
  world.staticObstacles = world.statics;
  world.district = { drivingRoads: world.drivingRoads };
  seedVehicleMotion(world.player);
  return world;
}

export function advanceHeldoutActors(world, scenario, tick) {
  const elapsedS = tick * HELDOUT_DT;
  const dt = HELDOUT_DT;
  world.actors = world.actors.map(actor => {
    const change = scenario.motion[actor.id]?.findLast(event => event.atS <= elapsedS + 1e-10);
    const targetVx = change?.targetVx ?? actor.vx;
    const vx = actor.vx + Math.max(-7 * dt, Math.min(7 * dt, targetVx - actor.vx));
    const vz = Math.max(0, actor.vz + (change?.accelMps2 ?? 0) * dt);
    const speed = Math.hypot(vx, vz);
    return { ...actor, vx, vz, speed, x: actor.x + (actor.vx + vx) * dt / 2,
      z: actor.z + (actor.vz + vz) * dt / 2, heading: speed > 1e-8 ? Math.atan2(vx, vz) : actor.heading };
  });
}

export function withoutHeldoutChange(scenario) {
  if (!scenario.replan) throw new Error("No counterfactual change specified");
  const twin = structuredClone(scenario);
  const { change, actorId } = twin.replan;
  delete twin.motion[actorId];
  if (change === "secondary-hazard") twin.world.actors = twin.world.actors.filter(a => a.id !== actorId);
  return freezeTree(twin);
}

const negate = value => value === 0 ? 0 : -value;

export function mirrorHeldoutScenario(scenario) {
  const mirrored = structuredClone(scenario);
  const { player, actors, statics, drivingRoads } = mirrored.world;
  for (const actor of [player, ...actors, ...statics]) {
    for (const key of ["x", "heading", "steer", "vx"]) {
      if (Number.isFinite(actor[key])) actor[key] = negate(actor[key]);
    }
    for (const point of actor.path ?? []) point.x = negate(point.x);
  }
  for (const road of drivingRoads) road.fixed = negate(road.fixed);
  for (const changes of Object.values(mirrored.motion)) {
    for (const change of changes) if (change.targetVx !== undefined) change.targetVx = negate(change.targetVx);
  }
  if (mirrored.replan) mirrored.replan.side = negate(mirrored.replan.side);
  mirrored.humanInput.steer = negate(mirrored.humanInput.steer);
  return freezeTree(mirrored);
}

// Probes evaluate decisions along the same externally driven odometry, not each controller's resulting path.
export function* heldoutProbeFrames(scenario) {
  const world = instantiateHeldoutWorld(scenario);
  const scanner = new PursuitScanner({ flexibleCadence: true, egoCompensated: true });
  for (let tick = 0; tick <= Math.round(scenario.durationS / HELDOUT_DT); tick++) {
    world.tick = tick;
    yield { world, scan: scanner.sample(world) };
    world.player = integrateVehicle(world.player, { ...scenario.humanInput, surface: scenario.surface }, HELDOUT_DT);
    advanceHeldoutActors(world, scenario, tick);
  }
}

function probeScenario(seed) {
  const scenario = structuredClone(createHeldoutScenario(seed, HELDOUT_CATEGORIES[0]));
  scenario.durationS = 0.7;
  return scenario;
}

async function decisions(runnerFn, scenario) {
  const result = await runnerFn(freezeTree(scenario));
  const trace = result?.decisionTrace ?? result;
  if (!Array.isArray(trace) || trace.length === 0) throw new TypeError("Probe runner must return a non-empty decision trace");
  return trace;
}

export async function probeScenarioNameLeakage(runnerFn) {
  const labels = ["peaceful-clear-cruise", "al-warraq-force-left", "unavoidable-trap"];
  const traces = [];
  for (const scenarioId of labels) {
    const scenario = probeScenario(99991);
    scenario.scenarioId = scenario.world.scenarioId = scenarioId;
    traces.push(await decisions(runnerFn, scenario));
  }
  return { scenarioNameLeak: traces.slice(1).some(trace => !isDeepStrictEqual(traces[0], trace)),
    labelsCompared: labels.length, decisionSamples: traces[0].length };
}

export async function probeHiddenActorOracleLeakage(runnerFn) {
  const control = probeScenario(99992);
  control.world.statics.push({ id: "wall", type: "static", x: 9, z: 13.8, heading: 0, width: 4.1, length: 18 });
  const distant = structuredClone(control);
  distant.world.actors.push(tanker("probe-extra", 0, -125, 0));
  const occluded = structuredClone(control);
  occluded.world.actors.push(pedestrian("probe-extra", 12.7, 15.9));
  const scanTrace = scenario => Array.from(heldoutProbeFrames(scenario), ({ scan }) => scan);
  const scans = scanTrace(control);
  const variants = [distant, occluded];
  if (!variants.every(twin => isDeepStrictEqual(scans, scanTrace(twin)))) {
    throw new Error("Hidden-actor probe changed the measured sensor evidence");
  }
  const reference = await decisions(runnerFn, control);
  const changed = [];
  for (const variant of variants) changed.push(!isDeepStrictEqual(reference, await decisions(runnerFn, variant)));
  return { hiddenOracleLeak: changed.some(Boolean), outOfRangeChangedDecision: changed[0],
    occludedChangedDecision: changed[1], identicalSensorFrames: scans.length };
}

export async function probeHardcodedTrajectoryDetection(runnerFn) {
  const scenario = probeScenario(99993);
  const openingSign = -Math.sign(scenario.world.actors.find(a => a.id === "v2").x);
  const original = await decisions(runnerFn, scenario);
  const twin = await decisions(runnerFn, mirrorHeldoutScenario(scenario));
  const action = frame => frame.command ?? frame.action ?? frame;
  const steering = frame => action(frame).steer;
  if (original.length !== twin.length || ![...original, ...twin].every(frame => Number.isFinite(steering(frame)))) {
    throw new TypeError("Mirroring probe requires paired finite steering traces");
  }
  let oppositeSteeringFrames = 0, mismatchedFrames = 0, decisiveFrames = 0;
  for (let i = 0; i < original.length; i++) {
    const a = action(original[i]), b = action(twin[i]);
    if (Math.max(Math.abs(a.steer), Math.abs(b.steer)) >= 0.055) decisiveFrames++;
    if (a.steer * openingSign >= 0.055 && b.steer * openingSign <= -0.055) oppositeSteeringFrames++;
    if (Math.abs(a.steer + b.steer) > 0.065 ||
        Math.abs((a.brake ?? 0) - (b.brake ?? 0)) > 0.18 ||
        Math.abs((a.targetSpeed ?? 0) - (b.targetSpeed ?? 0)) > 1.2 ||
        (a.gear ?? 1) !== (b.gear ?? 1)) mismatchedFrames++;
  }
  return { hardcodedTrajectory: oppositeSteeringFrames < Math.max(2, Math.ceil(decisiveFrames * 0.45)) ||
      mismatchedFrames > Math.floor(original.length * 0.2),
    oppositeSteeringFrames, decisiveFrames, mismatchedFrames, decisionSamples: original.length };
}
