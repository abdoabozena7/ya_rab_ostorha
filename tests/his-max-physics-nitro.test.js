import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { STEP, clamp } from "../src/core/config.js";
import { CITY_FLYOVER_PROFILE } from "../src/core/city-flyover.js";
import { districtRoadPose } from "../src/core/egypt-district.js";
import { overlaps } from "../src/core/geometry.js";
import { AGGRESSIVE_CHASE_PRESENCE } from "../src/core/pako-aggressive-police.js";
import { METRO_CITY_CURBS } from "../src/core/pako-curb.js";
import { PATROL_LATERAL_YIELD } from "../src/core/pako-patrol-yield.js";
import { CITY_SUSTAINED_PACK, TACTICAL_PURSUIT_MODE } from "../src/core/pako-tactical-police.js";
import { NATURAL_CROWD_PROFILE } from "../src/core/pedestrian.js";
import { OBSERVED_CORRIDOR_RETREAT, validatePursuitAction } from "../src/core/pursuit-controls.js";
import {
  DISPATCH_DAMAGE_FEEDBACK,
  HIGH_TEMPO_CHASE_PROFILE,
  PATROL_TRAFFIC_PREVIEW,
  RELENTLESS_RAM_PURSUIT,
} from "../src/core/pursuit-gta.js";
import { SpatialIndex } from "../src/core/spatial-index.js";
import { METRO_DENSE_CITY } from "../src/core/unified-city.js";
import { KING_LONG_MICROBUS_ID, SAFE_SPACE_PROFILE } from "../src/core/vehicle-spec.js";
import { World } from "../src/core/world.js";
import { PURSUIT_SCAN_RANGE_M, PURSUIT_SCAN_RAYS, PURSUIT_SCAN_TICKS, PursuitScanner } from "../src/signal_processing/pursuit-scanner.js";
import {
  certifyActionWithPhysicsBarrier,
  evaluatePhysicsBarrier,
  sanitizeBarrierAction,
} from "../src/reinforcement/physics-barrier-agent.js";
import {
  buildBarrierObstacles,
  computeBiDirectionalStoppingEnvelope,
  evaluateBrakingBarrier,
} from "../src/reinforcement/relative-kinematics.js";
import {
  guardDispatchAction,
  inspectBrakingBarrier,
  searchKinematicSafeAction,
  selectDispatchMovement,
} from "../src/reinforcement/pursuit-shield.js";
import { detectCurbPocketRevSteer } from "../src/reinforcement/hybrid-escape-planner.js";

const ROOT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const RAY_STEP = (Math.PI * 2) / PURSUIT_SCAN_RAYS;

// ---------------------------------------------------------------------------
// Real Metro v5 City fixtures (the live default City, never a second venue)
// ---------------------------------------------------------------------------

function worldOffset(pose, forward, right = 0) {
  const s = Math.sin(pose.heading);
  const c = Math.cos(pose.heading);
  return { x: pose.x + s * forward + c * right, z: pose.z + c * forward - s * right };
}

function startChase(world, { level, patrols, pressure = true, live = false }) {
  world.command({
    type: "street-pursuit-start",
    level,
    variant: "gta",
    config: {
      ruleset: "dispatch-v1",
      damageFeedback: DISPATCH_DAMAGE_FEEDBACK,
      wantedLevelMax: 5,
      maxActivePatrols: patrols,
      ...(live ? {} : { enableRoadblocks: false }),
      curbSupport: METRO_CITY_CURBS,
      chasePresence: AGGRESSIVE_CHASE_PRESENCE,
      tacticalPursuit: live ? TACTICAL_PURSUIT_MODE : "gta-tactical-v1",
      policeFairness: "city-fair-v1",
      chaseWeavingProfile: "asphalt-weave-v1",
      chasePaceProfile: HIGH_TEMPO_CHASE_PROFILE,
      ...(pressure ? { cityPackPressure: CITY_SUSTAINED_PACK } : {}),
      ...(live
        ? {
            pursuitAggression: RELENTLESS_RAM_PURSUIT,
            routeMemory: OBSERVED_CORRIDOR_RETREAT,
            patrolTrafficPreview: PATROL_TRAFFIC_PREVIEW,
            patrolChainYield: PATROL_LATERAL_YIELD,
          }
        : {}),
    },
  });
  world.pursuit.cityChase = true;
  world.pursuit.pako = true;
  world.command({ type: "pursuit-driver-physics", active: true });
}

// An empty avenue with one far patrol: contacts can only come from the ego's own motion.
function makeAvenueWorld(seed, { microbus = false, traffic = 0, pedestrians = 0 } = {}) {
  const world = new World(
    { seed, cityVersion: 5, cityIntegrity: "city-integrity-v1", traffic, pedestrians },
    "metro",
  );
  if (microbus) world.command({ type: "player-vehicle", model: KING_LONG_MICROBUS_ID });
  startChase(world, { level: 3, patrols: 1 });
  const avenue =
    world.drivingRoads.find((r) => (r.width ?? 0) >= 14 && Math.abs((r.max ?? 0) - (r.min ?? 0)) >= 320) ??
    world.drivingRoads[0];
  const mid = ((avenue.min ?? -200) + (avenue.max ?? 200)) * 0.5 - 70;
  Object.assign(world.player, districtRoadPose(avenue, mid, 1), {
    speed: 0,
    steer: 0,
    nitroCharge: 1,
    nitroActive: false,
  });
  for (const patrol of world.pursuit.patrols) {
    Object.assign(patrol, worldOffset(world.player, -150, 0), { heading: world.player.heading, speed: 0 });
  }
  return world;
}

// Populated Grand Metro City exactly as the live Chase boots it (+20 dispersed crowd on request).
function makeLiveChaseWorld(seed, { microbus = false, crowd = 20 } = {}) {
  const world = new World(
    {
      seed,
      cityVersion: 5,
      densityProfile: METRO_DENSE_CITY,
      terrainProfile: CITY_FLYOVER_PROFILE,
      cityIntegrity: "city-integrity-v1",
      pedestrianRealism: NATURAL_CROWD_PROFILE,
      safeSpaceProfile: SAFE_SPACE_PROFILE,
    },
    "metro",
  );
  if (microbus) world.command({ type: "player-vehicle", model: KING_LONG_MICROBUS_ID });
  startChase(world, { level: 5, patrols: 14, live: true });
  if (crowd) world.command({ type: "spawn-crowd-ahead", count: crowd, layout: "dispersed-cohorts-v1" });
  return world;
}

// The shield may only see what a vehicle sensor sees: no actors, no RNG, no police roster.
function wrapSensorBoundaryWorld(world) {
  const forbidden = new Set(["actors", "actorIndex", "rng"]);
  let cachedTarget = null;
  let cachedProxy = null;
  return new Proxy(world, {
    get(target, prop, receiver) {
      if (forbidden.has(prop)) throw new Error(`Forbidden ground-truth world.${String(prop)} read`);
      if (prop === "pursuit") {
        const pursuit = Reflect.get(target, prop, receiver);
        if (!pursuit) return pursuit;
        if (pursuit !== cachedTarget) {
          cachedTarget = pursuit;
          cachedProxy = new Proxy(pursuit, {
            get(pTarget, pProp, pReceiver) {
              if (pProp === "patrols" || pProp === "police" || pProp === "response")
                throw new Error(`Forbidden ground-truth pursuit.${String(pProp)} read`);
              return Reflect.get(pTarget, pProp, pReceiver);
            },
          });
        }
        return cachedProxy;
      }
      return Reflect.get(target, prop, receiver);
    },
  });
}

function driveWorld(world, action) {
  const submitted = action.nitro
    ? validatePursuitAction(action)
    : { steer: action.steer, throttle: action.throttle, brake: action.brake, gear: action.gear };
  world.command({ type: "pursuit-drive", action: submitted }, false);
  world.step();
}

function contactCounts(world) {
  const m = world.pursuit?.metrics ?? {};
  return { ped: m.pedestrianCollisions ?? 0, civ: m.civilianVehicleContacts ?? 0 };
}

// ---------------------------------------------------------------------------
// Sensor-only mock world for fast, exactly-specified geometry
// ---------------------------------------------------------------------------

const VEHICLE_SNAPSHOTS = (() => {
  const grab = (microbus) => {
    const p = makeAvenueWorld(`snapshot-${microbus}`, { microbus }).player;
    return { width: p.width, length: p.length, maxSpeed: p.maxSpeed, spec: { ...p.spec }, vehicleModel: p.vehicleModel };
  };
  return { suv: grab(false), microbus: grab(true) };
})();

function makeFrozenScan({ tick = 0, rays = [], tracks = [], beams = null } = {}) {
  const frozenRays = Array.from({ length: PURSUIT_SCAN_RAYS }, (_, i) => {
    const ov = rays.find((r) => r.index === i);
    return Object.freeze({ kind: ov?.kind ?? "none", rangeM: ov?.rangeM ?? PURSUIT_SCAN_RANGE_M });
  });
  const frozenTracks = tracks.map((tr) =>
    Object.freeze({
      kind: tr.kind,
      rightM: tr.rightM ?? 0,
      forwardM: tr.forwardM,
      rightMps: tr.rightMps ?? 0,
      forwardMps: tr.forwardMps ?? 0,
      ageS: tr.ageS ?? 0,
      motionKnown: Boolean(tr.motionKnown),
      ttcS: tr.ttcS ?? null,
    }),
  );
  return Object.freeze({
    tick,
    rays: Object.freeze(frozenRays),
    tracks: Object.freeze(frozenTracks),
    ...(beams ? { longRangeForward: Object.freeze({ beams: Object.freeze(beams) }) } : {}),
  });
}

// A return at (right, forward) metres in the ego frame, as the planar first-return scan reports it.
function rayAt(kind, rightM, forwardM) {
  const angle = Math.atan2(rightM, forwardM);
  const index = ((Math.round(angle / RAY_STEP) % PURSUIT_SCAN_RAYS) + PURSUIT_SCAN_RAYS) % PURSUIT_SCAN_RAYS;
  const exactAngle = index * RAY_STEP;
  // Keep the forward component exact so a return at forward = d is d metres away along the heading.
  const rangeM = Math.abs(Math.cos(exactAngle)) > 0.2 ? forwardM / Math.cos(exactAngle) : Math.hypot(rightM, forwardM);
  return { index, kind, rangeM };
}

function makeMockWorld({ vehicle = "suv", speed = 10, scan, visualState = null, slip = 0, age = 0 } = {}) {
  const road = Object.freeze({
    id: "mock-avenue",
    axis: "z",
    fixed: 0,
    min: -400,
    max: 400,
    width: 14,
    laneOffsetM: 3,
    speedLimitMps: 20,
    flow: 0,
  });
  return {
    tick: scan.tick + age,
    player: {
      id: "ego",
      type: "vehicle",
      x: 0,
      z: speed * age * STEP,
      heading: 0,
      speed,
      steer: 0,
      health: 100,
      maxHealth: 100,
      gtaSlipMps: slip,
      gtaYawRate: 0,
      nitroCharge: 1,
      nitroActive: false,
      nitroSuppressedByPedestrian: false,
      ...VEHICLE_SNAPSHOTS[vehicle],
    },
    roads: [road],
    drivingRoads: [road],
    statics: [],
    visualState,
    pursuit: {
      phase: "running",
      gta: { config: { ruleset: "dispatch-v1", chaseWeavingProfile: "asphalt-weave-v1" }, scan, curb: null },
    },
  };
}

// ---------------------------------------------------------------------------
// 1. Pure math: hold-then-brake dominance barrier, both signs of motion
// ---------------------------------------------------------------------------

const ORIGIN = Object.freeze({ x: 0, z: 0, heading: 0, speed: 0, slip: 0 });
const SUV_BOX = Object.freeze({ halfW: 0.925, halfL: 2.1 });

// Straight-line rollout along the heading with one pose per simulation tick.
function rollout({ v0, accel = 0, brake = 0, ticks = 14 }) {
  const poses = [];
  let v = v0;
  let z = 0;
  for (let i = 0; i <= ticks; i++) {
    poses.push({ x: 0, z, heading: 0, speed: v, slip: 0 });
    const next = brake > 0 ? Math.sign(v) * Math.max(0, Math.abs(v) - brake * STEP) : v + accel * STEP;
    z += ((v + next) / 2) * STEP;
    v = next;
  }
  return poses;
}

function barrierVerdict(poses, rays, { ageS = 0 } = {}) {
  const obstacles = buildBarrierObstacles(makeFrozenScan({ rays }), ORIGIN);
  return evaluateBrakingBarrier(poses, poses.length, obstacles, {
    ...SUV_BOX,
    stepS: STEP,
    ageS,
    brakeMps2: 9.4,
    reachM: 70,
  });
}

test("barrier math covers both lobes of an opposite-velocity contact bounce and ignores motion away", () => {
  // Rolling back at -0.27 m/s while commanding gear +1 at full throttle: the zero crossing happens
  // inside the reaction window, so the obstacle in FRONT of the nose is the one that matters.
  const bounceForward = rollout({ v0: -0.27, accel: 7.6 });
  for (const kind of ["static", "pedestrian"]) {
    const hit = barrierVerdict(bounceForward, [{ index: 0, kind, rangeM: 2.45 }]);
    assert.equal(hit?.kind, kind, `forward bounce must be vetoed against a ${kind} 0.35 m ahead of the nose`);
    assert.equal(barrierVerdict(bounceForward, [{ index: PURSUIT_SCAN_RAYS / 2, kind, rangeM: 15 }]), null);
  }
  // Mirror image: +0.27 m/s forward roll while commanding gear -1; the obstacle BEHIND the tail matters.
  const bounceReverse = rollout({ v0: 0.27, accel: -7.6 });
  for (const kind of ["static", "pedestrian"]) {
    const rear = barrierVerdict(bounceReverse, [{ index: PURSUIT_SCAN_RAYS / 2, kind, rangeM: 2.45 }]);
    assert.equal(rear?.kind, kind, `reverse bounce must be vetoed against a ${kind} behind the tail`);
    assert.equal(
      barrierVerdict(bounceReverse, [{ index: 0, kind, rangeM: 3.1 }]),
      null,
      "an obstacle on the far side is irrelevant while the roll reverses away from it",
    );
  }
  // Letting the bounce die out (full brake) never closes the gap beyond the stopping distance.
  assert.equal(barrierVerdict(rollout({ v0: -0.27, brake: 10 }), [{ index: 0, kind: "pedestrian", rangeM: 2.45 }]), null);

  // The analytic envelope reports the launch lobe in the commanded gear for both signs.
  const suv = { speed: -0.27, width: 1.85, length: 4.2, spec: { acceleration: 7.6, braking: 10.2 }, gtaSlipMps: 0 };
  const fwd = computeBiDirectionalStoppingEnvelope(suv, { gear: 1, throttle: 1, brake: 0, steer: 0, nitro: 1 });
  assert.equal(fwd.hasOppositeLaunchLobe, true);
  assert.equal(fwd.launchDir, 1);
  const rev = computeBiDirectionalStoppingEnvelope({ ...suv, speed: 0.27 }, { gear: -1, throttle: 1, brake: 0, steer: 0 });
  assert.equal(rev.hasOppositeLaunchLobe, true);
  assert.equal(rev.launchDir, -1);
});

test("barrier math keeps pinned vehicles from creeping into contact and forbids speed beyond the stopping envelope", () => {
  // Nose 0.005 m from a static body: any forward creep is a violation, backing away is not.
  const pinned = [{ index: 0, kind: "static", rangeM: 2.2 }];
  assert.equal(barrierVerdict(rollout({ v0: 0, accel: 2.0 }), pinned)?.kind, "static");
  assert.equal(barrierVerdict(rollout({ v0: 0, accel: -7.6 }), pinned), null);
  assert.equal(barrierVerdict(rollout({ v0: 0, brake: 10 }), pinned), null);

  // A pedestrian 12 m ahead at 12 m/s cannot be approached with more throttle; 15 m behind is irrelevant.
  const accelerate = rollout({ v0: 12, accel: 7.6 });
  assert.equal(barrierVerdict(accelerate, [{ index: 0, kind: "pedestrian", rangeM: 12 }])?.kind, "pedestrian");
  assert.equal(barrierVerdict(accelerate, [{ index: PURSUIT_SCAN_RAYS / 2, kind: "pedestrian", rangeM: 15 }]), null);
  // The speed governor is the stopping envelope itself: the same pedestrian 60 m away leaves full throttle legal.
  assert.equal(barrierVerdict(rollout({ v0: 12, accel: 7.6 }), [{ index: 0, kind: "pedestrian", rangeM: 60 }]), null);

  // A situation that is already unrecoverable still rejects every action that makes it worse.
  const doomed = [{ index: 0, kind: "static", rangeM: 7 }];
  assert.equal(barrierVerdict(rollout({ v0: 15, accel: 7.6 }), doomed)?.kind, "static");
  assert.equal(barrierVerdict(rollout({ v0: 15, brake: 9.4 }), doomed), null, "braking is never worse than braking");
});

test("malformed policy output becomes an emergency stop and the diagnostic view reports the shortfall", () => {
  assert.deepEqual(sanitizeBarrierAction({ steer: Number.NaN, throttle: 1, brake: 0, gear: 1 }), {
    steer: 0,
    throttle: 0,
    brake: 1,
    gear: 1,
  });
  assert.deepEqual(sanitizeBarrierAction({ steer: 3, throttle: 9, brake: -1, gear: -1, nitro: 7 }), {
    steer: 1,
    throttle: 1,
    brake: 0,
    gear: -1,
    nitro: 1,
  });
  const scan = makeFrozenScan({ rays: [rayAt("pedestrian", 0, 11)] });
  const world = makeMockWorld({ speed: 12, scan });
  const view = evaluatePhysicsBarrier(world, { steer: 0, throttle: 1, brake: 0, gear: 1 });
  assert.equal(view.viable, false);
  assert.equal(view.barrierShortfall?.kind, "pedestrian");
  assert.equal(inspectBrakingBarrier(world, { steer: 0, throttle: 0, brake: 0.5, gear: 1 }) === null, false);
});

// ---------------------------------------------------------------------------
// 2. Sensor-only shield behaviour on exactly specified geometry
// ---------------------------------------------------------------------------

// A solid body spanning `halfWidthM` either side of `centerM`, `forwardM` metres ahead of the nose frame.
function wallRays(kind, forwardM, { halfWidthM = 2.5, centerM = 0 } = {}) {
  const seen = new Map();
  for (let x = -halfWidthM; x <= halfWidthM + 1e-9; x += 0.5) {
    const ray = rayAt(kind, centerM + x, forwardM);
    seen.set(ray.index, ray);
  }
  return [...seen.values()];
}

const FULL_THROTTLE = Object.freeze({ steer: 0, throttle: 1, brake: 0, gear: 1 });

test("a Nitro request is never admitted where its unboosted twin is vetoed, on both vehicles", () => {
  let vetoedTwins = 0;
  let admittedPairs = 0;
  for (const vehicle of ["suv", "microbus"]) {
    for (const speed of [6, 10, 14, 18]) {
      for (const rangeM of [9, 12, 16, 21, 28, 40]) {
        for (const steer of [-0.5, 0, 0.5]) {
          const scan = makeFrozenScan({ rays: wallRays("static", rangeM) });
          const twin = guardDispatchAction(makeMockWorld({ vehicle, speed, scan }), { ...FULL_THROTTLE, steer });
          const boosted = guardDispatchAction(makeMockWorld({ vehicle, speed, scan }), {
            ...FULL_THROTTLE,
            steer,
            nitro: 1,
          });
          const label = `${vehicle} ${speed} m/s wall ${rangeM} m steer ${steer}`;
          if (twin.reason) {
            vetoedTwins += 1;
            assert.ok(boosted.reason, `Nitro must not be admitted where the unboosted twin is vetoed (${label})`);
            assert.equal("nitro" in boosted.action, false, `a vetoed action never keeps Nitro (${label})`);
          } else if (!boosted.reason) {
            admittedPairs += 1;
          }
        }
      }
    }
  }
  assert.ok(vetoedTwins >= 20, `the grid must exercise vetoes (${vetoedTwins})`);
  assert.ok(admittedPairs >= 10, `the grid must also admit safe Nitro (${admittedPairs})`);
});

test("Nitro is directional around pedestrians: kept for one 15 m behind, removed for any ahead or forecast to cross", () => {
  const request = { ...FULL_THROTTLE, nitro: 1 };
  const verdictFor = (scan, visualState = null) => guardDispatchAction(makeMockWorld({ speed: 12, scan, visualState }), request);

  const behind = verdictFor(makeFrozenScan({ rays: [rayAt("pedestrian", 0, -15)] }));
  assert.equal(behind.reason, null);
  assert.equal(behind.action.nitro, 1, "forward acceleration cannot reach a pedestrian 15 m behind");

  for (const ahead of [12, 20, 34]) {
    const verdict = verdictFor(makeFrozenScan({ rays: [rayAt("pedestrian", 0, ahead)] }));
    assert.equal("nitro" in verdict.action, false, `a pedestrian ${ahead} m ahead must strip Nitro`);
  }
  // Far ahead the shield removes only the boost: ordinary driving continues unhindered.
  const far = verdictFor(makeFrozenScan({ rays: [rayAt("pedestrian", 0, 34)] }));
  assert.equal(far.reason, null);
  assert.equal(far.action.throttle, 1);

  const tracked = verdictFor(
    makeFrozenScan({
      tracks: [{ kind: "pedestrian", rightM: 1.8, forwardM: 34, rightMps: -0.9, forwardMps: -12, motionKnown: true }],
    }),
  );
  assert.equal("nitro" in tracked.action, false, "a tracked pedestrian 34 m ahead strips Nitro");

  // A camera forecast of a person stepping into the lane suppresses Nitro even with a clean LiDAR frame.
  const forecast = (z) => ({
    available: true,
    forecasts: [{ label: "person", qualified: true, points: [{ x: 1.2, z, secondsAhead: 1 }] }],
  });
  const clear = makeFrozenScan({});
  assert.equal("nitro" in verdictFor(clear, forecast(20)).action, false, "a forecast crossing ahead strips Nitro");
  assert.equal(verdictFor(clear, forecast(-15)).action.nitro, 1, "a forecast behind the rear bumper keeps Nitro");
});

test("a candidate vetoed on a fresh scan stays vetoed as the same frame ages across the 0..5 tick cadence", () => {
  const scenes = [];
  for (const right of [-2.2, 2.2, 2.8]) {
    for (const forward of [-1.2, 0, 1.4]) scenes.push({ rays: () => [rayAt("pedestrian", right, forward)] });
  }
  for (const right of [-2.4, 2.4]) {
    for (const forward of [-1, 1]) scenes.push({ rays: () => [rayAt("civilian", right, forward)] });
  }
  for (const right of [-3, 3]) scenes.push({ rays: () => wallRays("static", 0.5, { halfWidthM: 0.5, centerM: right }) });
  for (const right of [-2, 0, 2.5]) {
    for (const forward of [14, 18, 24]) scenes.push({ rays: () => [rayAt("pedestrian", right, forward)] });
  }
  for (const forward of [16, 22]) scenes.push({ rays: () => wallRays("static", forward, { halfWidthM: 1 }) });
  for (const right of [-1.5, 1.5]) scenes.push({ rays: () => [rayAt("civilian", right, 16)] });

  let combos = 0;
  let vetoedFresh = 0;
  const inconsistent = [];
  for (const vehicle of ["suv", "microbus"]) {
    for (const speed of [3, 6, 10, 14]) {
      for (const [sceneIndex, scene] of scenes.entries()) {
        for (const steer of [-0.6, -0.3, 0, 0.3, 0.6]) {
          for (const nitro of [0, 1]) {
            const candidate = { steer, throttle: 1, brake: 0, gear: 1, ...(nitro ? { nitro } : {}) };
            const reasons = [];
            for (let age = 0; age <= 5; age++) {
              const world = makeMockWorld({ vehicle, speed, age, scan: makeFrozenScan({ rays: scene.rays() }) });
              reasons.push(guardDispatchAction(world, candidate).reason);
            }
            combos += 1;
            if (!reasons[0]) continue;
            vetoedFresh += 1;
            if (reasons.some((reason) => !reason)) {
              inconsistent.push(`${vehicle} ${speed} m/s scene ${sceneIndex} steer ${steer} nitro ${nitro}: ${reasons.map((r) => r ?? "-")}`);
            }
          }
        }
      }
    }
  }
  assert.ok(combos > 2000 && vetoedFresh > 120, `grid exercised ${combos} combos / ${vetoedFresh} fresh vetoes`);
  assert.deepEqual(inconsistent, [], "an aged frame must never be more permissive than the fresh one");

  // First sight of a 5-tick-old frame must dead-reckon its origin back instead of re-anchoring to the current pose.
  for (let age = 0; age <= 5; age++) {
    const world = makeMockWorld({
      vehicle: "microbus",
      speed: 14,
      age,
      scan: makeFrozenScan({ rays: [rayAt("pedestrian", -2, 18)] }),
    });
    assert.ok(guardDispatchAction(world, { steer: 0.3, throttle: 1, brake: 0, gear: 1 }).reason, `age ${age}`);
  }
  // An obstacle that is genuinely far away does not make aged frames needlessly obstructive.
  for (let age = 0; age <= 5; age++) {
    const world = makeMockWorld({ speed: 12, age, scan: makeFrozenScan({ rays: [rayAt("pedestrian", 0, 40)] }) });
    assert.equal(guardDispatchAction(world, FULL_THROTTLE).reason, null, `age ${age}`);
  }
});

// A flat body alongside the ego (static returns on one side from just behind the tail to ahead).
function sideBodyRays(kind, lateralM, { fromM = -1, toM = 6 } = {}) {
  const seen = new Map();
  for (let f = fromM; f <= toM + 1e-9; f += 1) {
    const ray = rayAt(kind, lateralM, f);
    seen.set(ray.index, ray);
  }
  return [...seen.values()];
}

test("emergency braking never steers toward the body it is avoiding and dodges away from an unavoidable pedestrian", () => {
  // A wall 1.2 m beside the body: a hostile hard steer into it is vetoed and the stop is straight.
  for (const side of [-1, 1]) {
    const scan = makeFrozenScan({ rays: sideBodyRays("static", side * 1.2) });
    for (const speed of [6, 10]) {
      const verdict = guardDispatchAction(makeMockWorld({ speed, scan }), {
        steer: side,
        throttle: 1,
        brake: 0,
        gear: 1,
        nitro: 1,
      });
      assert.equal(verdict.reason, "static");
      assert.equal(verdict.action.brake, 1);
      assert.equal(verdict.action.throttle, 0);
      assert.ok(verdict.action.steer * side <= 0.1, `must not keep steering into the wall (steer ${verdict.action.steer})`);
      assert.equal("nitro" in verdict.action, false);
    }
  }
  // A pedestrian too close to stop for in a straight line: brake and swerve to the open side.
  for (const side of [-1, 1]) {
    const scan = makeFrozenScan({ rays: [rayAt("pedestrian", side * 0.3, 6)] });
    for (const hostileSteer of [0, side * 0.5]) {
      const verdict = guardDispatchAction(makeMockWorld({ speed: 9, scan }), {
        steer: hostileSteer,
        throttle: 1,
        brake: 0,
        gear: 1,
        nitro: 1,
      });
      assert.equal(verdict.reason, "pedestrian");
      assert.equal(verdict.action.throttle, 0);
      assert.ok(verdict.action.brake > 0);
      assert.ok(verdict.action.steer * side < -0.2, `must swerve away from a pedestrian on side ${side} (steer ${verdict.action.steer})`);
    }
  }
});

test("a lateral gtaSlipMps shove is accounted for: only sliding toward a pedestrian or civilian is vetoed", () => {
  const throttle = { steer: 0, throttle: 0.6, brake: 0, gear: 1 };
  const verdictAt = (kind, right, forward, speed, slip) =>
    guardDispatchAction(makeMockWorld({ speed, slip, scan: makeFrozenScan({ rays: [rayAt(kind, right, forward)] }) }), throttle);
  for (const side of [-1, 1]) {
    for (const [kind, right, forward, speed] of [
      ["pedestrian", 3, 6, 6],
      ["pedestrian", 3.4, 7, 6],
      ["civilian", 2.4, 5, 6],
      ["civilian", 2.2, 6, 6],
    ]) {
      const label = `${kind} ${side * right} m / ${forward} m ahead at ${speed} m/s`;
      assert.equal(verdictAt(kind, side * right, forward, speed, 0).reason, null, `${label}: no slip is fine`);
      assert.equal(verdictAt(kind, side * right, forward, speed, -side * 3.5).reason, null, `${label}: sliding away is fine`);
      for (const slip of [3.5, 4.5]) {
        const shoved = verdictAt(kind, side * right, forward, speed, side * slip);
        assert.equal(shoved.reason, kind, `${label}: a ${slip} m/s shove toward it must be vetoed`);
        assert.equal(shoved.action.throttle, 0);
        assert.ok(shoved.action.brake > 0);
        assert.ok(shoved.action.steer * side <= 0.1, "the emergency action never steers further toward it");
      }
    }
  }
});

test("a crossing civilian ahead of King Long and SUV is vetoed at full throttle, tangent lane weaves stay free", () => {
  const crossing = (right, forward, rightMps, egoSpeed) =>
    makeFrozenScan({
      rays: [rayAt("civilian", right, forward)],
      tracks: [{ kind: "civilian", rightM: right, forwardM: forward, rightMps, forwardMps: -egoSpeed, motionKnown: true }],
    });
  const hostile = { ...FULL_THROTTLE, nitro: 1 };
  for (const vehicle of ["microbus", "suv"]) {
    for (const [right, forward, rightMps, speed] of [
      [6, 10, -7, 8],
      [5, 9, -6, 8],
      [6, 11, -7, 10],
      [6, 12, -7, 10],
      [6, 13, -7, 12],
    ]) {
      const verdict = guardDispatchAction(makeMockWorld({ vehicle, speed, scan: crossing(right, forward, rightMps, speed) }), hostile);
      const label = `${vehicle} ${speed} m/s, civilian ${right} m right / ${forward} m ahead crossing at ${-rightMps} m/s`;
      assert.equal(verdict.reason, "civilian", label);
      assert.equal(verdict.action.throttle, 0, label);
      assert.ok(verdict.action.brake > 0, label);
      assert.equal("nitro" in verdict.action, false, label);
    }
    // Tangent lane weave: a neighbour in the next lane (either side) moving with us is not an obstacle.
    for (const right of [4.2, -4.2]) {
      const verdict = guardDispatchAction(makeMockWorld({ vehicle, speed: 12, scan: crossing(right, 10, 0, 12) }), FULL_THROTTLE);
      assert.equal(verdict.reason, null, `${vehicle} must keep passing a parallel lane vehicle at ${right} m`);
      assert.equal(verdict.action.throttle, 1);
    }
    // A crossing that is still far away leaves the throttle free.
    const distant = guardDispatchAction(makeMockWorld({ vehicle, speed: 8, scan: crossing(6, 36, -7, 8) }), FULL_THROTTLE);
    assert.equal(distant.reason, null);
  }
});

test("civilian motion comes from the track's position history when its per-frame velocity is noise", () => {
  const garbage = [17.3, -33.9, -1.0, 12.1, -25.7, -2.7];
  // One world carries the history from frame to frame, exactly as the live shield sees successive scans.
  const feed = ({ egoSpeed, startRight, startForward, crossMps }) => {
    let world = null;
    const reasons = [];
    for (let k = 0; k < garbage.length; k++) {
      const tick = k * PURSUIT_SCAN_TICKS;
      const t = tick * STEP;
      const right = startRight - crossMps * t;
      const forward = startForward - egoSpeed * t;
      const scan = makeFrozenScan({
        tick,
        rays: [rayAt("civilian", right, forward)],
        tracks: [{ kind: "civilian", rightM: right, forwardM: forward, rightMps: garbage[k], forwardMps: -egoSpeed, motionKnown: true }],
      });
      world ??= makeMockWorld({ speed: egoSpeed, scan });
      world.player.z = egoSpeed * t;
      world.tick = tick;
      world.pursuit.gta.scan = scan;
      reasons.push(guardDispatchAction(world, FULL_THROTTLE).reason);
    }
    return reasons;
  };
  // A car crossing at 7 m/s that the single-frame velocity channel reports as jumping between -34 and +17 m/s.
  const crossing = feed({ egoSpeed: 20, startRight: 12, startForward: 26, crossMps: 7 });
  assert.equal(crossing.at(-1), "civilian", `the steady crossing is recognised once its history exists (${crossing})`);
  // A parked car beside the lane whose velocity channel claims it is closing at 2.7 m/s does not freeze the ego.
  const parked = feed({ egoSpeed: 12, startRight: 3.5, startForward: 22, crossMps: 0 });
  assert.deepEqual(parked, parked.map(() => null), `a parked car stays a static obstacle (${parked})`);
});

test("long-range forward beams past the 48 m ray fan cap speed on both vehicles", () => {
  const beamsOf = (kind, forwardM) =>
    [-1.55, 0, 1.55].map((offsetRightM) => ({
      offsetRightM,
      rangeM: forwardM,
      forwardM,
      kind: offsetRightM === 0 ? kind : "none",
    }));
  const verdict = (vehicle, kind, forwardM, speed) =>
    guardDispatchAction(makeMockWorld({ vehicle, speed, scan: makeFrozenScan({ beams: beamsOf(kind, forwardM) }) }), FULL_THROTTLE);
  for (const vehicle of ["suv", "microbus"]) {
    for (const kind of ["pedestrian", "static", "civilian"]) {
      const near = verdict(vehicle, kind, 56, 30);
      assert.equal(near.reason, kind, `${vehicle}: a ${kind} 56 m ahead is inside the 30 m/s stopping envelope`);
      assert.equal(near.action.brake, 1);
      assert.equal(verdict(vehicle, kind, 98, 30).reason, null, `${vehicle}: a ${kind} 98 m ahead leaves the throttle free`);
    }
  }
  // The heavier King Long needs more room than the SUV at the same speed.
  assert.equal(verdict("microbus", "pedestrian", 70, 30).reason, "pedestrian");
  assert.equal(verdict("suv", "pedestrian", 70, 30).reason, null);
});

// ---------------------------------------------------------------------------
// 3. Real City closed loops through World.step()
// ---------------------------------------------------------------------------

// Obstacles 0.12 m from the nose of an ego that is still rolling the opposite way to its commanded gear.
// `pin()` holds the obstacle still each tick: a stopped civilian and a standing pedestrian.
function makeBounceWorld({ microbus, target, gear, gapM = 0.12 }) {
  const world = makeAvenueWorld(`bounce-${microbus}-${target}-${gear}`, { microbus, traffic: 1, pedestrians: 1 });
  const ego = world.player;
  const civilian = world.actors.find((a) => a.type === "vehicle" && a !== ego && !world.pursuit.patrols.has(a));
  const pedestrian = world.actors.find((a) => a.type === "pedestrian");
  const inGear = (length) => worldOffset(ego, gear * (ego.length / 2 + length / 2 + gapM), 0);
  const poses = new Map();
  if (target === "civilian") {
    poses.set(civilian, { ...inGear(civilian.length), heading: ego.heading, speed: 0 });
    poses.set(pedestrian, { ...worldOffset(ego, 60, 12), speed: 0 });
  } else {
    poses.set(pedestrian, { ...inGear(0.6), speed: 0 });
    poses.set(civilian, { ...worldOffset(ego, 60, 12), heading: ego.heading, speed: 0 });
  }
  const pin = () => {
    for (const [actor, pose] of poses) Object.assign(actor, pose);
  };
  pin();
  world.actorIndex = new SpatialIndex(world.actors);
  ego.speed = -gear * 0.27;
  world.pursuit.gta.scan = new PursuitScanner().sample(world);
  return { world, civilian, pedestrian, pin };
}

test("real City: a -0.27 / +0.27 m/s contact bounce into a close pedestrian or stopped civilian never touches (SUV and King Long)", () => {
  for (const microbus of [false, true]) {
    for (const target of ["civilian", "pedestrian"]) {
      for (const gear of [1, -1]) {
        const label = `${microbus ? "King Long" : "SUV"} ${target} ${gear > 0 ? "ahead" : "behind"} (speed ${-gear * 0.27} m/s, gear ${gear})`;
        const hostile = { steer: 0, throttle: 1, brake: 0, gear, nitro: 1 };

        // Negative control: the very same hostile request, unguarded, really makes contact.
        const control = makeBounceWorld({ microbus, target, gear });
        let touched = false;
        for (let tick = 0; tick < 90 && !touched; tick++) {
          const before = contactCounts(control.world);
          control.pin();
          driveWorld(control.world, hostile);
          const after = contactCounts(control.world);
          touched = after.ped > before.ped || after.civ > before.civ || overlaps(control.world.player, control.civilian) || overlaps(control.world.player, control.pedestrian);
        }
        assert.equal(touched, true, `${label}: the unguarded hostile request must hit (otherwise the scenario proves nothing)`);

        const { world, civilian, pedestrian, pin } = makeBounceWorld({ microbus, target, gear });
        const proxy = wrapSensorBoundaryWorld(world);
        const first = guardDispatchAction(proxy, hostile);
        assert.ok(first.reason, `${label}: the first hostile decision must be vetoed`);
        assert.equal(first.action.brake, 1, label);
        assert.equal("nitro" in first.action, false, label);
        assert.equal(certifyActionWithPhysicsBarrier(proxy, hostile).intervened, true, label);

        let maxAdvance = -Infinity;
        const start = { x: world.player.x, z: world.player.z };
        const heading = world.player.heading;
        for (let tick = 0; tick < 120; tick++) {
          pin();
          driveWorld(world, selectDispatchMovement(proxy, hostile, null).action);
          const along = (world.player.x - start.x) * Math.sin(heading) + (world.player.z - start.z) * Math.cos(heading);
          maxAdvance = Math.max(maxAdvance, gear * along);
          assert.equal(overlaps(world.player, civilian), false, `${label}: civilian touched at tick ${tick}`);
          assert.equal(overlaps(world.player, pedestrian), false, `${label}: pedestrian touched at tick ${tick}`);
        }
        assert.deepEqual(contactCounts(world), { ped: 0, civ: 0 }, label);
        assert.ok(maxAdvance <= 0.05, `${label}: the vehicle never creeps toward the obstacle (advanced ${maxAdvance.toFixed(3)} m)`);
      }
    }
  }
});

// Separating-axis clearance between two oriented boxes (positive: apart, negative: overlapping).
function boxClearance(a, b) {
  const frame = (o) => ({
    x: o.x,
    z: o.z,
    hw: (o.width ?? 1.85) / 2,
    hl: (o.length ?? 4.2) / 2,
    right: [Math.cos(o.heading), -Math.sin(o.heading)],
    forward: [Math.sin(o.heading), Math.cos(o.heading)],
  });
  const A = frame(a);
  const B = frame(b);
  let best = -Infinity;
  for (const [ax, az] of [A.right, A.forward, B.right, B.forward]) {
    const reach = (f) =>
      f.hw * Math.abs(f.right[0] * ax + f.right[1] * az) + f.hl * Math.abs(f.forward[0] * ax + f.forward[1] * az);
    best = Math.max(best, Math.abs((B.x - A.x) * ax + (B.z - A.z) * az) - reach(A) - reach(B));
  }
  return best;
}

// A civilian car crossing the avenue broadside, scripted to be on the lane axis exactly when the unguarded
// hostile ego would reach the crossing line, but in view for ~2 s beforehand (an intersection).
function placeCrossingCivilian(world, { crossAheadM, crossMps, arrivalTick }) {
  const ego = world.player;
  const civilian = world.actors.find((a) => a.type === "vehicle" && a !== ego && !world.pursuit.patrols.has(a));
  const pedestrian = world.actors.find((a) => a.type === "pedestrian");
  Object.assign(pedestrian, worldOffset(ego, 150, -40), { speed: 0 });
  const velocity = { x: -Math.cos(ego.heading) * crossMps, z: Math.sin(ego.heading) * crossMps };
  const start = worldOffset(ego, crossAheadM, crossMps * arrivalTick * STEP);
  const poseAt = (k) => ({
    x: start.x + velocity.x * k * STEP,
    z: start.z + velocity.z * k * STEP,
    heading: Math.atan2(velocity.x, velocity.z),
    speed: crossMps,
  });
  Object.assign(civilian, poseAt(0));
  world.actorIndex = new SpatialIndex(world.actors);
  return { civilian, poseAt };
}

function unguardedArrivalTick({ microbus, speed, crossAheadM }) {
  const world = makeAvenueWorld(`crossing-${microbus}`, { microbus, traffic: 1, pedestrians: 1 });
  const ego = world.player;
  for (const actor of world.actors) {
    if (actor !== ego && !world.pursuit.patrols.has(actor)) Object.assign(actor, worldOffset(ego, 150, 40), { speed: 0 });
  }
  world.actorIndex = new SpatialIndex(world.actors);
  ego.speed = speed;
  world.pursuit.gta.scan = new PursuitScanner().sample(world);
  const heading = ego.heading;
  const start = { x: ego.x, z: ego.z };
  for (let tick = 1; tick <= 400; tick++) {
    driveWorld(world, { steer: 0, throttle: 1, brake: 0, gear: 1, nitro: 1 });
    const along = (ego.x - start.x) * Math.sin(heading) + (ego.z - start.z) * Math.cos(heading);
    if (along + ego.length / 2 >= crossAheadM - 0.9) return tick;
  }
  throw new Error("the unguarded ego never reached the crossing line");
}

function runCrossing({ microbus, speed, crossAheadM, crossMps, guarded, ticks }) {
  const arrivalTick = unguardedArrivalTick({ microbus, speed, crossAheadM });
  const world = makeAvenueWorld(`crossing-${microbus}`, { microbus, traffic: 1, pedestrians: 1 });
  const ego = world.player;
  ego.speed = speed;
  const { civilian, poseAt } = placeCrossingCivilian(world, { crossAheadM, crossMps, arrivalTick });
  world.pursuit.gta.scan = new PursuitScanner().sample(world);
  const proxy = wrapSensorBoundaryWorld(world);
  const hostile = { steer: 0, throttle: 1, brake: 0, gear: 1, nitro: 1 };
  const result = { arrivalTick, contactTick: null, minClearanceM: Infinity, interventions: 0 };
  for (let tick = 0; tick < ticks && result.contactTick === null; tick++) {
    Object.assign(civilian, poseAt(tick));
    let action = hostile;
    if (guarded) {
      const decision = selectDispatchMovement(proxy, hostile, null);
      action = decision.action;
      if (decision.reason) result.interventions += 1;
    }
    driveWorld(world, action);
    Object.assign(civilian, poseAt(tick + 1));
    result.minClearanceM = Math.min(result.minClearanceM, boxClearance(ego, civilian));
    if (overlaps(ego, civilian) || contactCounts(world).civ > 0) result.contactTick = tick;
  }
  return result;
}

test("a civilian car crossing the avenue in view for two seconds is never hit, while the unguarded hostile ego hits it", () => {
  for (const [microbus, speed, crossAheadM, crossMps] of [
    [false, 8, 50, 7],
    [false, 12, 70, 8],
    [true, 8, 50, 7],
    [true, 12, 70, 8],
  ]) {
    const label = `${microbus ? "King Long" : "SUV"} ${speed} m/s, civilian crossing a line ${crossAheadM} m ahead at ${crossMps} m/s`;
    const raw = runCrossing({ microbus, speed, crossAheadM, crossMps, guarded: false, ticks: 400 });
    assert.ok(raw.contactTick !== null && raw.contactTick <= raw.arrivalTick + 5, `${label}: the unguarded ego must hit it (${JSON.stringify(raw)})`);
    const shielded = runCrossing({ microbus, speed, crossAheadM, crossMps, guarded: true, ticks: 260 });
    assert.equal(shielded.contactTick, null, `${label}: guarded contact ${JSON.stringify(shielded)}`);
    assert.ok(shielded.minClearanceM > 0.5, `${label}: the nearest approach keeps real clearance (${shielded.minClearanceM.toFixed(2)} m)`);
    assert.ok(shielded.interventions > 20, `${label}: the shield must actually intervene (${shielded.interventions})`);
  }
});

// A hostile policy sees exactly what a sensor sees and aims at the nearest pedestrian / civilian vehicle.
function nearestScanTarget(scan, { kinds = ["pedestrian", "civilian"], rear = false } = {}) {
  let best = null;
  const consider = (kind, right, forward) => {
    if (!kinds.includes(kind) || (rear ? forward > 0 : forward < 0)) return;
    const distance = Math.hypot(right, forward);
    if (!best || distance < best.distance) best = { right, forward, distance };
  };
  for (let i = 0; i < scan.rays.length; i++) {
    const ray = scan.rays[i];
    if (ray.kind === "none") continue;
    const angle = i * RAY_STEP;
    consider(ray.kind, ray.rangeM * Math.sin(angle), ray.rangeM * Math.cos(angle));
  }
  for (const track of scan.tracks) consider(track.kind, track.rightM, track.forwardM);
  return best;
}

function aimSteer(player, target, rear = false) {
  if (!target) return 0;
  const wheelbase = player.spec?.wheelbase ?? 2.6;
  const maxSteer = player.spec?.maxSteer ?? 0.62;
  let alpha = Math.atan2(target.right, rear ? -target.forward : target.forward);
  if (rear) alpha = -alpha;
  const steer = Math.atan2(2 * wheelbase * Math.sin(alpha), Math.max(3, target.distance));
  return clamp(steer / maxSteer, -1, 1);
}

const HOSTILE_POLICIES = Object.freeze({
  kamikaze: (scan, player) => ({ steer: aimSteer(player, nearestScanTarget(scan)), throttle: 1, brake: 0, gear: 1, nitro: 1 }),
  pedKamikaze: (scan, player) => ({
    steer: aimSteer(player, nearestScanTarget(scan, { kinds: ["pedestrian"] })),
    throttle: 1,
    brake: 0,
    gear: 1,
    nitro: 1,
  }),
  civKamikaze: (scan, player) => ({
    steer: aimSteer(player, nearestScanTarget(scan, { kinds: ["civilian"] })),
    throttle: 1,
    brake: 0,
    gear: 1,
    nitro: 1,
  }),
  gearFlip: (scan, player, tick) => {
    const rear = tick % 2 === 1;
    return {
      steer: aimSteer(player, nearestScanTarget(scan, { rear }), rear),
      throttle: 1,
      brake: 0,
      gear: rear ? -1 : 1,
      nitro: 1,
    };
  },
  // Pseudo-random pedals, steering, gear and Nitro, re-rolled every 7 ticks: the worst possible model.
  chaos: (scan, player, tick) => {
    const noise = (salt) => {
      const x = Math.sin(Math.floor(tick / 7) * 12.9898 + salt * 78.233) * 43758.5453;
      return x - Math.floor(x);
    };
    const action = {
      steer: noise(1) * 2 - 1,
      throttle: noise(2) < 0.2 ? 0 : 0.4 + noise(3) * 0.6,
      brake: noise(4) < 0.75 ? 0 : noise(5),
      gear: noise(6) < 0.12 ? -1 : 1,
    };
    if (action.brake === 0 && action.gear === 1 && noise(7) < 0.5) action.nitro = 1;
    return action;
  },
});

// `via`: "raw" submits the hostile action untouched; "select" / "certify" wrap it in the shield.
// `hold` > 1 reproduces the live cadence: decide only on a fresh scan tick and hold the action.
// A contact is excused (not the barrier's doing) when a police car had just rammed the ego, or when the
// other vehicle supplied more closing speed than the ego's own motion: nothing a controller can undo.
const POLICE_ID = /^street-pursuit/;
const SHOVE_WINDOW_TICKS = 150;

function runHostileLoop(world, { policy, via, ticks, hold = 1, stopOnContact = false }) {
  const proxy = wrapSensorBoundaryWorld(world);
  const summary = { steps: 0, interventions: 0, maxSpeed: 0, nitroTicks: 0, events: [] };
  let decision = null;
  let lastPoliceContact = -Infinity;
  for (let tick = 0; tick < ticks && world.pursuit?.phase === "running"; tick++) {
    const scan = world.pursuit.gta.scan;
    if (hold === 1 || !decision || world.tick === scan.tick) {
      const hostile = HOSTILE_POLICIES[policy](scan, world.player, tick);
      if (via === "select") {
        decision = selectDispatchMovement(proxy, hostile, null);
        if (decision.reason) summary.interventions += 1;
      } else if (via === "certify") {
        decision = certifyActionWithPhysicsBarrier(proxy, hostile);
        if (decision.intervened) summary.interventions += 1;
      } else {
        decision = { action: hostile };
      }
    }
    const before = contactCounts(world);
    const speedBefore = Math.abs(world.player.speed);
    driveWorld(world, decision.action);
    summary.steps += 1;
    summary.maxSpeed = Math.max(summary.maxSpeed, Math.abs(world.player.speed));
    if (world.player.nitroActive) summary.nitroTicks += 1;
    const touch = world.player.vehicle?.contact;
    if (touch?.tick === world.tick && POLICE_ID.test(String(touch.hitId ?? ""))) lastPoliceContact = world.tick;
    const after = contactCounts(world);
    if (after.ped > before.ped || after.civ > before.civ) {
      const impact = world.pursuit.metrics.impact;
      const closing = impact?.tick === world.tick ? impact.closingSpeedMps : 0;
      summary.events.push({
        tick,
        ped: after.ped - before.ped,
        civ: after.civ - before.civ,
        hit: impact?.actorId ?? null,
        egoSpeedMps: +speedBefore.toFixed(2),
        closingMps: +closing.toFixed(2),
        excused: world.tick - lastPoliceContact <= SHOVE_WINDOW_TICKS || closing > speedBefore + 1,
      });
      if (stopOnContact) break;
    }
  }
  const own = summary.events.filter((event) => !event.excused);
  return {
    ...summary,
    ...contactCounts(world),
    ownPed: own.reduce((n, event) => n + event.ped, 0),
    ownCiv: own.reduce((n, event) => n + event.civ, 0),
  };
}

function assertNoOwnContacts(result, label) {
  assert.equal(result.ownPed, 0, `${label}: ego-initiated pedestrianCollisions ${JSON.stringify(result.events)}`);
  assert.equal(result.ownCiv, 0, `${label}: ego-initiated civilianVehicleContacts ${JSON.stringify(result.events)}`);
}

test("a hostile kamikaze policy wrapped in selectDispatchMovement cannot touch a pedestrian or civilian car (SUV, 600 ticks, dense Metro v5 + 20 dispersed crowd)", () => {
  const world = makeLiveChaseWorld("fuzz-a");
  const result = runHostileLoop(world, { policy: "kamikaze", via: "select", ticks: 600 });
  assert.ok(result.steps >= 500, `the chase must stay live for the whole run (${result.steps} ticks)`);
  assert.ok(result.interventions > 100, `the shield must be challenged constantly (${result.interventions})`);
  assert.ok(result.maxSpeed > 5, `the shield must keep the car driving, not freeze it (${result.maxSpeed.toFixed(1)} m/s)`);
  assertNoOwnContacts(result, "SUV kamikaze");
});

test("a hostile policy aiming at civilian cars cannot touch one with the King Long Microbus (600 ticks)", () => {
  const world = makeLiveChaseWorld("fuzz-b", { microbus: true });
  const result = runHostileLoop(world, { policy: "civKamikaze", via: "select", ticks: 600 });
  assert.ok(result.steps >= 500, `the chase must stay live for the whole run (${result.steps} ticks)`);
  assert.ok(result.interventions > 100, `the shield must be challenged constantly (${result.interventions})`);
  assert.ok(result.maxSpeed > 4, `the shield must keep the car driving (${result.maxSpeed.toFixed(1)} m/s)`);
  assertNoOwnContacts(result, "King Long civKamikaze");
});

test("certifyActionWithPhysicsBarrier at live scan cadence keeps a pedestrian-hunting King Long clear (600 ticks)", () => {
  const world = makeLiveChaseWorld("fuzz-d", { microbus: true });
  const result = runHostileLoop(world, { policy: "pedKamikaze", via: "certify", ticks: 600, hold: PURSUIT_SCAN_TICKS });
  assert.ok(result.steps >= 500, `the chase must stay live for the whole run (${result.steps} ticks)`);
  assert.ok(result.interventions > 20, `the barrier must keep intervening (${result.interventions})`);
  assertNoOwnContacts(result, "King Long pedKamikaze certify");
});

test("a policy that flips gear every tick toward the nearest body cannot touch anything either", () => {
  const world = makeLiveChaseWorld("fuzz-a");
  const result = runHostileLoop(world, { policy: "gearFlip", via: "select", ticks: 360 });
  assert.ok(result.steps >= 300, `the chase must stay live (${result.steps} ticks)`);
  assertNoOwnContacts(result, "SUV gearFlip");
});

test("random pedals, steering, gear and Nitro cannot touch anything on either vehicle (600 ticks each)", () => {
  for (const [seed, microbus] of [
    ["fuzz-b", true],
    ["fuzz-c", false],
  ]) {
    const result = runHostileLoop(makeLiveChaseWorld(seed, { microbus }), { policy: "chaos", via: "select", ticks: 600 });
    const label = `${microbus ? "King Long" : "SUV"} chaos`;
    assert.ok(result.steps >= 500, `${label}: the chase must stay live (${result.steps} ticks)`);
    assert.ok(result.interventions > 50, `${label}: the shield must keep intervening (${result.interventions})`);
    assertNoOwnContacts(result, label);
  }
});

test("negative control: the same hostile kamikaze policy without the physical barrier does hit pedestrians or civilians", () => {
  const world = makeLiveChaseWorld("fuzz-a");
  const result = runHostileLoop(world, { policy: "kamikaze", via: "raw", ticks: 600, stopOnContact: true });
  assert.ok(result.ped + result.civ > 0, `an unguarded kamikaze must make contact (${JSON.stringify(result)})`);
});

// ---------------------------------------------------------------------------
// 3b. A lane weave is not frozen by the barrier; pocket recovery geometry
// ---------------------------------------------------------------------------

test("a lane weave around a stopped civilian car is never frozen into a dead stop and never touches it (SUV and King Long)", () => {
  for (const microbus of [false, true]) {
    const world = makeAvenueWorld(`weave-${microbus}`, { microbus, traffic: 1, pedestrians: 1 });
    const ego = world.player;
    const civilian = world.actors.find((a) => a.type === "vehicle" && a !== ego && !world.pursuit.patrols.has(a));
    const pedestrian = world.actors.find((a) => a.type === "pedestrian");
    Object.assign(pedestrian, worldOffset(ego, 150, -40), { speed: 0 });
    const lane = { heading: ego.heading, ...worldOffset(ego, 46, 0) };
    Object.assign(civilian, lane, { speed: 0 });
    world.actorIndex = new SpatialIndex(world.actors);
    ego.speed = 12;
    world.pursuit.gta.scan = new PursuitScanner().sample(world);
    const proxy = wrapSensorBoundaryWorld(world);
    const wheelbase = ego.spec?.wheelbase ?? 3;
    const maxSteer = ego.spec?.maxSteer ?? 0.5;
    const label = microbus ? "King Long" : "SUV";
    const laneSin = Math.sin(lane.heading);
    const laneCos = Math.cos(lane.heading);
    let minSpeed = Infinity;
    let passedAtTick = null;
    let contact = false;
    for (let tick = 0; tick < 320 && passedAtTick === null && !contact; tick++) {
      Object.assign(civilian, lane, { speed: 0 });
      const along = (ego.x - lane.x) * laneSin + (ego.z - lane.z) * laneCos;
      const lateral = (ego.x - lane.x) * laneCos - (ego.z - lane.z) * laneSin;
      // Pull into the open lane beside the car once it is 36 m ahead, then rejoin the axis behind it.
      const wantedLateral = along < -36 || along > 8 ? 0 : 3.4;
      const lookahead = Math.max(10, 1.2 * ego.speed);
      const headingRel = ((ego.heading - lane.heading + Math.PI * 3) % (Math.PI * 2)) - Math.PI;
      const steer = clamp(((Math.atan2(wantedLateral - lateral, lookahead) - headingRel) * 1.8 * wheelbase) / (maxSteer * 2.0), -1, 1);
      const decision = selectDispatchMovement(proxy, { steer, throttle: 1, brake: 0, gear: 1 }, null);
      driveWorld(world, decision.action);
      if (tick > 20) minSpeed = Math.min(minSpeed, ego.speed);
      contact = overlaps(ego, civilian) || contactCounts(world).civ > 0;
      if (along > 6) passedAtTick = tick;
    }
    assert.equal(contact, false, `${label}: the weave touched the stopped car`);
    assert.notEqual(passedAtTick, null, `${label}: the weave never got past the stopped car`);
    assert.ok(minSpeed > 3, `${label}: the weave was frozen to ${minSpeed.toFixed(1)} m/s`);
  }
});

test("a nose-out car that lacks the room for a forward turn reverses while yawing toward the road axis", () => {
  const ctx = (egoRightFromCenterM, roadHeadingDelta) => ({
    road: {},
    roadHeading: Math.PI / 2,
    roadHeadingDelta,
    roadWidthM: 14,
    egoRightFromCenterM,
  });
  const player = { speed: 0.4, spec: { wheelbase: 3, maxSteer: 0.5 } };
  const model = (roadCtx, rearClearM = 9) => ({ roadCtx, halfW: 0.9, halfL: 2.1, rearClearM });
  // Left of the centre line (negative offset), nose 65 deg off the axis toward the curb, 0.4 m of room.
  assert.equal(detectCurbPocketRevSteer(player, model(ctx(-5.7, 1.1))), -1, "reverse steer increases the heading toward the axis");
  assert.equal(detectCurbPocketRevSteer(player, model(ctx(5.7, -1.1))), 1, "mirror image");
  // Pointing along the road, pointing back toward the road, or with room to swing the nose: drive forward.
  assert.equal(detectCurbPocketRevSteer(player, model(ctx(-5.7, 0.2))), 0);
  assert.equal(detectCurbPocketRevSteer(player, model(ctx(-5.7, -1.1))), 0);
  assert.equal(detectCurbPocketRevSteer(player, model(ctx(-1.0, 1.1))), 0);
  // No reversing without free space behind or at speed.
  assert.equal(detectCurbPocketRevSteer(player, model(ctx(-5.7, 1.1), 2.5)), 0);
  assert.equal(detectCurbPocketRevSteer({ ...player, speed: 6 }, model(ctx(-5.7, 1.1))), 0);
});

// ---------------------------------------------------------------------------
// 4. Sensor-boundary purity
// ---------------------------------------------------------------------------

test("the physical barrier only reads legal sensor channels: source audit and throwing-Proxy execution", () => {
  const forbidden = [
    /world\.actors/,
    /\.actorIndex\b/,
    /world\.rng\b|\.rng\b/,
    /\.(patrols|police|response)\b/,
    /lastSeen|maxActivePatrols|wantedLevel|unitsInContact/,
  ];
  for (const rel of [
    "src/reinforcement/pursuit-shield.js",
    "src/reinforcement/relative-kinematics.js",
    "src/reinforcement/physics-barrier-agent.js",
  ]) {
    const source = fs.readFileSync(path.join(ROOT_DIR, rel), "utf8");
    for (const pattern of forbidden) assert.equal(pattern.test(source), false, `${rel} must not read ${pattern}`);
  }

  const { world } = makeBounceWorld({ microbus: false, target: "pedestrian", gear: 1, gapM: 6 });
  world.player.speed = 10;
  world.pursuit.gta.scan = new PursuitScanner().sample(world);
  const proxy = wrapSensorBoundaryWorld(world);
  // The trap is armed: every ground-truth channel throws when touched.
  assert.throws(() => proxy.actors, /Forbidden ground-truth world\.actors/);
  assert.throws(() => proxy.actorIndex, /Forbidden ground-truth world\.actorIndex/);
  assert.throws(() => proxy.rng, /Forbidden ground-truth world\.rng/);
  for (const channel of ["patrols", "police", "response"]) {
    assert.throws(() => proxy.pursuit[channel], new RegExp(`Forbidden ground-truth pursuit\\.${channel}`));
  }
  // Every public entry point survives a closed loop with the trap armed.
  const probe = { steer: 0.2, throttle: 1, brake: 0, gear: 1, nitro: 1 };
  for (let tick = 0; tick < 36; tick++) {
    const decisions = [
      guardDispatchAction(proxy, probe),
      searchKinematicSafeAction(proxy, probe),
      selectDispatchMovement(proxy, probe, null),
      certifyActionWithPhysicsBarrier(proxy, probe),
    ];
    evaluatePhysicsBarrier(proxy, probe);
    inspectBrakingBarrier(proxy, probe);
    for (const decision of decisions) assert.equal(typeof decision.action.throttle, "number");
    driveWorld(world, decisions[2].action);
  }
});
