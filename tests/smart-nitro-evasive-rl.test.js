import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { STEP } from "../src/core/config.js";
import { initializeDistrictActor } from "../src/core/district-behavior.js";
import { districtRoadPose } from "../src/core/egypt-district.js";
import { overlaps, roadPoseAt } from "../src/core/geometry.js";
import { AGGRESSIVE_CHASE_PRESENCE } from "../src/core/pako-aggressive-police.js";
import { METRO_CITY_CURBS, surveyMetroCurb } from "../src/core/pako-curb.js";
import { validatePursuitAction } from "../src/core/pursuit-controls.js";
import { DISPATCH_DAMAGE_FEEDBACK, HIGH_TEMPO_CHASE_PROFILE, initializeGtaPatrol } from "../src/core/pursuit-gta.js";
import { SpatialIndex } from "../src/core/spatial-index.js";
import { World } from "../src/core/world.js";
import {
  CLEAN_ESCAPE_REWARD,
  CLEARANCE_ROUTE_OBSERVATION_SCHEMA,
  GtaPursuitEnv,
  SMOOTH_SMART_ESCAPE_REWARD,
  getDispatchObservation,
} from "../src/reinforcement/gta-pursuit-env.js";
import {
  LOCAL_NITRO_SPEC,
  PAKO_EVASIVE_CONTROL,
  evaluateNitroSafetyAndOpportunity,
  planPakoEvasiveAction,
} from "../src/reinforcement/pako-evasive-control.js";
import { applyFrozenDispatchAction } from "../src/reinforcement/pursuit-controller.js";
import { SMART_ESCAPE_CONTROL } from "../src/reinforcement/pako-smart-escape.js";
import { freezePursuitPolicy } from "../src/reinforcement/pursuit-ppo.js";
import { guardDispatchAction, searchKinematicSafeAction, selectDispatchMovement } from "../src/reinforcement/pursuit-shield.js";
import {
  PURSUIT_SCAN_RAYS,
  PURSUIT_SCAN_RANGE_M,
  PURSUIT_SCAN_TICKS,
  PursuitScanner,
} from "../src/signal_processing/pursuit-scanner.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(__dirname, "..");

function supportsFiveKeyAction() {
  try {
    validatePursuitAction({ steer: 0, throttle: 1, brake: 0, gear: 1, nitro: 1 });
    return true;
  } catch {
    return false;
  }
}

function makeFrozenScan({ tick = 0, rayOverrides = [], tracks = [] } = {}) {
  const rays = Array.from({ length: PURSUIT_SCAN_RAYS }, (_, i) => {
    const ov = rayOverrides.find((r) => r.index === i);
    return Object.freeze({
      kind: ov?.kind ?? "none",
      rangeM: ov?.rangeM ?? PURSUIT_SCAN_RANGE_M,
    });
  });
  const frozenTracks = tracks.map((tr) =>
    Object.freeze({
      kind: tr.kind ?? "civilian",
      rightM: tr.rightM ?? 0,
      forwardM: tr.forwardM ?? 20,
      rightMps: tr.rightMps ?? 0,
      forwardMps: tr.forwardMps ?? 0,
      ageS: tr.ageS ?? 0,
      motionKnown: Boolean(tr.motionKnown),
      ttcS: tr.ttcS ?? null,
    }),
  );
  return Object.freeze({
    tick,
    rays: Object.freeze(rays),
    tracks: Object.freeze(frozenTracks),
  });
}

function makeMockSensorOnlyWorld({
  speed = 13.5,
  nitroCharge = 0.85,
  nitroActive = false,
  scan = makeFrozenScan(),
  visualState = null,
  pursuitStatus = { stars: 2, unitsInContact: 1 },
  maxActivePatrols = 6,
} = {}) {
  const boulevard = Object.freeze({
    id: "mock-straight-avenue",
    axis: "z",
    fixed: 0,
    min: -120,
    max: 220,
    width: 14,
    laneOffsetM: 3.0,
    speedLimitMps: 20,
    flow: 0,
  });
  const player = {
    id: "ego-suv",
    type: "vehicle",
    x: 0,
    z: 0,
    heading: 0,
    speed,
    maxSpeed: 28,
    steer: 0,
    width: 1.85,
    length: 4.2,
    health: 100,
    maxHealth: 100,
    gtaSlipMps: 0,
    gtaYawRate: 0,
    nitroCharge,
    nitroActive,
    nitroSuppressedByPedestrian: false,
    spec: {
      wheelbase: 2.6,
      maxSteer: 0.62,
      steerRate: 2.2,
      acceleration: 6.4,
      braking: 11.5,
      reverseSpeed: 6.0,
    },
  };
  const commands = [];
  const mockWorld = {
    tick: scan.tick,
    player,
    roads: [boulevard],
    drivingRoads: [boulevard],
    statics: [],
    visualState,
    sensors: { imu: { yawRateRadS: 0 } },
    pursuit: {
      phase: "running",
      wantedLevel: pursuitStatus?.stars ?? 1,
      status: pursuitStatus,
      gta: {
        config: { ruleset: "dispatch-v1", maxActivePatrols },
        scan,
        curb: null,
      },
      get patrols() {
        throw new Error("Forbidden access to pursuit.patrols");
      },
      get police() {
        throw new Error("Forbidden access to pursuit.police");
      },
      get response() {
        throw new Error("Forbidden access to pursuit.response");
      },
    },
    get actorIndex() {
      throw new Error("Forbidden access to world.actorIndex");
    },
    command(cmd) {
      commands.push(cmd);
      return true;
    },
    commands,
  };
  // Explicitly freeze/trap world.actors so any ground-truth read immediately throws.
  Object.defineProperty(mockWorld, "actors", {
    configurable: false,
    enumerable: true,
    get() {
      throw new Error("Forbidden ground-truth access to world.actors");
    },
  });
  return mockWorld;
}

function worldOffset(pose, forward, right = 0) {
  const s = Math.sin(pose.heading);
  const c = Math.cos(pose.heading);
  return {
    x: pose.x + s * forward + c * right,
    z: pose.z + c * forward - s * right,
  };
}

test("1. Strict sensor-only compliance: source audit & missing/trapped world.actors execution across planner, shield, and controller", () => {
  const rlFiles = [
    "src/reinforcement/pako-evasive-control.js",
    "src/reinforcement/pursuit-shield.js",
    "src/reinforcement/pursuit-controller.js",
  ];
  for (const rel of rlFiles) {
    const src = fs.readFileSync(path.resolve(ROOT_DIR, rel), "utf8");
    for (const forbidden of [
      "world.actors",
      ".actorIndex",
      ".patrols",
      ".police",
      ".response",
      "lastSeen",
      "maxActivePatrols",
      "wantedLevel",
      "unitsInContact",
    ]) {
      assert.equal(
        src.includes(forbidden),
        false,
        `Forbidden private ground-truth token "${forbidden}" found in ${rel}`,
      );
    }
  }

  // Run with world.actors getter throwing AND on a minimal clone where "actors" property is completely absent
  const scanWithRearPolice = makeFrozenScan({
    tick: 12,
    rayOverrides: [{ index: 36, kind: "police", rangeM: 19.5 }],
    tracks: [
      {
        kind: "police",
        rightM: 0,
        forwardM: -19.5,
        rightMps: 0,
        forwardMps: 3.5,
        ageS: 0,
        motionKnown: true,
        ttcS: null,
      },
    ],
  });
  const trappedWorld = makeMockSensorOnlyWorld({ scan: scanWithRearPolice });
  const requested = { steer: 0, throttle: 0.9, brake: 0, gear: 1 };

  const planned = planPakoEvasiveAction(trappedWorld, requested);
  assert.equal(planned.action.gear, 1);
  assert.equal(planned.action.nitro, 1);

  const selected = selectDispatchMovement(trappedWorld, requested, planPakoEvasiveAction);
  assert.equal(selected.reason, null);
  assert.equal(selected.action.nitro, 1);

  const driver = {
    status: "active",
    lastTick: -1,
    decisions: 0,
    sha256: "sensor-only-test",
    evasiveControl: PAKO_EVASIVE_CONTROL,
    policy: {
      observation: "dispatch-scan-v3",
      action: (obs) => {
        assert.ok(obs instanceof Float32Array && obs.every(Number.isFinite));
        return requested;
      },
    },
  };
  applyFrozenDispatchAction(trappedWorld, driver);
  assert.equal(driver.decisions, 1);
  assert.equal(driver.lastDecision.submitted.nitro, 1);
  assert.equal(trappedWorld.player.nitroSuppressedByPedestrian, false);

  // Runtime pursuit roadblocks/closures in world.statics must NEVER have their coordinates read!
  const trappedRoadblock = new Proxy(
    { id: "street-pursuit-1-roadblock", kind: "roadblock", gtaRoadblock: true, type: "static" },
    {
      get(target, prop) {
        if (prop === "x" || prop === "z" || prop === "width" || prop === "length") {
          throw new Error(`Forbidden runtime roadblock ground-truth read: .${String(prop)}`);
        }
        return target[prop];
      },
    },
  );
  trappedWorld.statics.push(trappedRoadblock);
  trappedWorld.pursuit.closures = new Set([trappedRoadblock]);
  const plannedWithRoadblock = planPakoEvasiveAction(trappedWorld, requested);
  assert.equal(plannedWithRoadblock.action.gear, 1);

  // Also test an object with no "actors" property at all and frozen player
  const actorlessWorld = {
    tick: 12,
    player: Object.freeze({ ...trappedWorld.player }),
    roads: trappedWorld.roads,
    drivingRoads: trappedWorld.drivingRoads,
    statics: [],
    visualState: null,
    pursuit: {
      phase: "running",
      wantedLevel: 2,
      status: { stars: 2, unitsInContact: 1 },
      gta: { config: { ruleset: "dispatch-v1", maxActivePatrols: 4 }, scan: scanWithRearPolice, curb: null },
    },
  };
  assert.equal("actors" in actorlessWorld, false);
  const actorlessDec = planPakoEvasiveAction(actorlessWorld, requested);
  assert.equal(actorlessDec.action.nitro, 1);

  // Trapped pursuit.gta.config.maxActivePatrols, pursuit.status, and pursuit.wantedLevel test:
  // With empty sensor observations and trapped config/status getters, planner must NOT throw and must NOT engage Nitro!
  const emptyScan = makeFrozenScan({ tick: 18 });
  const trappedConfigWorld = makeMockSensorOnlyWorld({ scan: emptyScan });
  Object.defineProperty(trappedConfigWorld.pursuit, "status", {
    get() {
      throw new Error("Forbidden access to pursuit.status");
    },
  });
  Object.defineProperty(trappedConfigWorld.pursuit, "wantedLevel", {
    get() {
      throw new Error("Forbidden access to pursuit.wantedLevel");
    },
  });
  Object.defineProperty(trappedConfigWorld.pursuit.gta.config, "maxActivePatrols", {
    get() {
      throw new Error("Forbidden access to pursuit.gta.config.maxActivePatrols");
    },
  });
  const trappedEmptyDec = planPakoEvasiveAction(trappedConfigWorld, requested);
  assert.equal(Boolean(trappedEmptyDec.action.nitro), false, "Empty sensor scan must not engage Nitro regardless of config");

  // And with police present in scan + trapped config/status/wantedLevel, Nitro MUST engage purely from sensor scan!
  trappedConfigWorld.pursuit.gta.scan = scanWithRearPolice;
  trappedConfigWorld.tick = scanWithRearPolice.tick;
  const trappedPoliceScanDec = planPakoEvasiveAction(trappedConfigWorld, requested);
  assert.equal(trappedPoliceScanDec.action.nitro, 1);
});

test("2. Nitro engages (nitro === 1) on >= 35 m clear straightaway under pursuit pressure and preserves 4-key shape when off", () => {
  assert.equal(LOCAL_NITRO_SPEC.speedMultiplier, 1.34);
  assert.equal(LOCAL_NITRO_SPEC.accelMultiplier, 1.72);
  assert.equal(LOCAL_NITRO_SPEC.maxBoostSpeedMps, 38.5);
  assert.equal(LOCAL_NITRO_SPEC.minEngageCharge, 0.18);

  const fiveKeySupported = supportsFiveKeyAction();
  const clearPursuitScan = makeFrozenScan({
    tick: 6,
    rayOverrides: [
      { index: 0, kind: "static", rangeM: 39.0 },
      { index: 36, kind: "police", rangeM: 22.0 },
    ],
    tracks: [
      {
        kind: "police",
        rightM: -1.2,
        forwardM: -22.0,
        rightMps: 0,
        forwardMps: 4.0,
        ageS: 0,
        motionKnown: true,
        ttcS: null,
      },
    ],
  });

  // Engage when clear >= 35 m ahead, under pursuit pressure, and nitroCharge >= 0.25
  const boostWorld = makeMockSensorOnlyWorld({
    speed: 14.0,
    nitroCharge: 0.25,
    scan: clearPursuitScan,
  });
  const straightReq = { steer: 0.04, throttle: 0.88, brake: 0, gear: 1 };
  const boostDecision = planPakoEvasiveAction(boostWorld, straightReq);
  assert.equal(boostDecision.action.nitro, 1);
  assert.deepEqual(Object.keys(boostDecision.action).sort(), ["brake", "gear", "nitro", "steer", "throttle"]);
  assert.equal(boostDecision.nitroSuppressedByPedestrian, false);
  assert.equal(boostWorld.player.nitroSuppressedByPedestrian, false);
  if (fiveKeySupported) {
    assert.doesNotThrow(() => validatePursuitAction(boostDecision.action));
  }

  // Low tank (nitroCharge < 0.18 when not already active) returns exact 4-key action
  const lowTankWorld = makeMockSensorOnlyWorld({
    speed: 14.0,
    nitroCharge: 0.12,
    nitroActive: false,
    scan: clearPursuitScan,
  });
  const lowTankDec = planPakoEvasiveAction(lowTankWorld, straightReq);
  assert.equal("nitro" in lowTankDec.action, false);
  assert.deepEqual(Object.keys(lowTankDec.action).sort(), ["brake", "gear", "steer", "throttle"]);
  validatePursuitAction(lowTankDec.action);

  // Blocked at 24 m (< 30 m threshold) returns exact 4-key action without nitro
  const shortCorridorScan = makeFrozenScan({
    tick: 6,
    rayOverrides: [
      { index: 0, kind: "civilian", rangeM: 24.0 },
      { index: 36, kind: "police", rangeM: 22.0 },
    ],
  });
  const shortCorridorWorld = makeMockSensorOnlyWorld({
    speed: 14.0,
    nitroCharge: 0.9,
    scan: shortCorridorScan,
  });
  const shortCorridorDec = planPakoEvasiveAction(shortCorridorWorld, straightReq);
  assert.equal("nitro" in shortCorridorDec.action, false);

  // Shield graceful Nitro shutoff: obstacle inside boosted reach but clear of unboosted reach strips nitro before slamming brake
  const midObstacleScan = makeFrozenScan({
    tick: 6,
    rayOverrides: [{ index: 0, kind: "static", rangeM: 18.8 }],
  });
  const shieldWorld = makeMockSensorOnlyWorld({
    speed: 15.2,
    nitroCharge: 1.0,
    scan: midObstacleScan,
  });
  const guardedGraceful = guardDispatchAction(shieldWorld, {
    steer: 0,
    throttle: 1,
    brake: 0,
    gear: 1,
    nitro: 1,
  });
  assert.equal(guardedGraceful.reason, null);
  assert.equal(guardedGraceful.action.brake, 0, "shield should shut off nitro smoothly before slamming full brake");
  assert.equal("nitro" in guardedGraceful.action, false);
});

test("3. Hard Pedestrian Zero-Nitro Safety Gate: instant PED HOLD on scan.rays (28 m), scan.tracks (34 m), and visualState (30 m) + 20-pedestrian cluster weave", () => {
  const straightReq = { steer: 0, throttle: 0.92, brake: 0, gear: 1 };

  // Case A: Pedestrian in scan.rays at 28 m ahead
  {
    const pedRayScan = makeFrozenScan({
      tick: 18,
      rayOverrides: [
        { index: 0, kind: "pedestrian", rangeM: 28.0 },
        { index: 36, kind: "police", rangeM: 20.0 },
      ],
    });
    const w = makeMockSensorOnlyWorld({ speed: 12.5, nitroCharge: 1.0, scan: pedRayScan });
    const dec = planPakoEvasiveAction(w, straightReq);
    assert.equal(Boolean(dec.action.nitro), false);
    assert.equal("nitro" in dec.action, false);
    assert.equal(dec.nitroSuppressedByPedestrian, true);
    assert.equal(w.player.nitroSuppressedByPedestrian, true);

    const shieldCheck = guardDispatchAction(w, { ...straightReq, nitro: 1 });
    assert.equal("nitro" in shieldCheck.action, false);
  }

  // Case B: Pedestrian in scan.tracks at 34 m ahead
  {
    const pedTrackScan = makeFrozenScan({
      tick: 24,
      rayOverrides: [{ index: 36, kind: "police", rangeM: 18.0 }],
      tracks: [
        {
          kind: "pedestrian",
          rightM: 1.8,
          forwardM: 34.0,
          rightMps: -0.9,
          forwardMps: -12.5,
          ageS: 0,
          motionKnown: true,
          ttcS: 2.7,
        },
      ],
    });
    const w = makeMockSensorOnlyWorld({ speed: 12.5, nitroCharge: 1.0, scan: pedTrackScan });
    const dec = planPakoEvasiveAction(w, straightReq);
    assert.equal(Boolean(dec.action.nitro), false);
    assert.equal("nitro" in dec.action, false);
    assert.equal(dec.nitroSuppressedByPedestrian, true);
    assert.equal(w.player.nitroSuppressedByPedestrian, true);
  }

  // Case C: Pedestrian in world.visualState at 30 m ahead (with completely clear LiDAR scan!)
  {
    const clearLidarWithRearCop = makeFrozenScan({
      tick: 30,
      rayOverrides: [{ index: 36, kind: "police", rangeM: 17.0 }],
    });
    const visualState = {
      source: "visual-prediction",
      available: true,
      status: "ready",
      frameId: 12,
      ageMs: 90,
      forecasts: [
        {
          label: "person",
          qualified: true,
          lateralM: -1.1,
          longitudinalM: 30.0,
          lateralSpeedMps: 0.4,
          forwardSpeedMps: 0,
        },
      ],
    };
    const w = makeMockSensorOnlyWorld({
      speed: 12.5,
      nitroCharge: 1.0,
      scan: clearLidarWithRearCop,
      visualState,
    });
    const driver = {
      status: "active",
      lastTick: -1,
      decisions: 0,
      sha256: "ped-hold-visual-test",
      evasiveControl: PAKO_EVASIVE_CONTROL,
      policy: { observation: "dispatch-scan-v3", action: () => straightReq },
    };
    applyFrozenDispatchAction(w, driver);
    assert.equal(Boolean(driver.lastDecision.submitted.nitro), false);
    assert.equal("nitro" in driver.lastDecision.submitted, false);
    assert.equal(driver.lastDecision.planner?.nitroSuppressedByPedestrian, true);
    assert.equal(w.player.nitroSuppressedByPedestrian, true);
  }

  // Case D: 20 walking pedestrians 22..42 m ahead on a live Metro street under police pursuit -> 0 hits & zero Nitro near pedestrians
  {
    const world = new World({ cityVersion: 4, seed: "twenty-peds-ahead", traffic: 0, pedestrians: 20 }, "metro");
    const curb = surveyMetroCurb(world, METRO_CITY_CURBS);
    world.command({
      type: "street-pursuit-start",
      variant: "gta",
      config: {
        ruleset: "dispatch-v1",
        maxActivePatrols: 1,
        enableRoadblocks: false,
        curbSupport: METRO_CITY_CURBS,
      },
    });
    world.pursuit.gta.curb = curb;
    const avenue = world.drivingRoads.find((r) => r.id === "tahrir-boulevard");
    Object.assign(world.player, districtRoadPose(avenue, -240, 1), {
      speed: 13.5,
      steer: 0,
      nitroCharge: 1.0,
      nitroActive: false,
    });

    // Place a trailing police patrol 22 m behind so Nitro WOULD engage if pedestrians weren't ahead
    const patrol = [...world.pursuit.patrols][0];
    if (patrol) {
      Object.assign(patrol, {
        ...worldOffset(world.player, -22.0, 0),
        heading: world.player.heading,
        speed: 13.0,
      });
    }

    // Distribute all 20 walking pedestrians 22..42 m ahead across right-half and sidewalk/corridor
    const peds = world.actors.filter((a) => a.type === "pedestrian");
    assert.equal(peds.length, 20);
    peds.forEach((p, idx) => {
      const fwd = 22.0 + (idx / 19) * 20.0;
      const right = 0.6 + (idx % 5) * 0.95;
      const pos = worldOffset(world.player, fwd, right);
      Object.assign(p, {
        x: pos.x,
        z: pos.z,
        heading: world.player.heading + (idx % 2 === 0 ? 0 : Math.PI),
        speed: 1.15,
      });
    });
    world.actorIndex = new SpatialIndex(world.actors);

    const scanner = new PursuitScanner();
    world.pursuit.gta.scan = scanner.sample(world);
    const firstDec = planPakoEvasiveAction(world, straightReq);
    assert.equal(Boolean(firstDec.action.nitro), false, "Nitro must stay 0 facing 20 pedestrians 22..42 m ahead");
    assert.equal(firstDec.nitroSuppressedByPedestrian, true);

    let active = null;
    for (let tick = 0; tick < 180; tick++) {
      if (!active || world.tick % PURSUIT_SCAN_TICKS === 0) {
        world.pursuit.gta.scan = scanner.sample(world);
        const dec = planPakoEvasiveAction(world, straightReq);
        if (dec.nitroSuppressedByPedestrian) {
          assert.equal(Boolean(dec.action.nitro), false);
        }
        active = dec.action;
      }
      world.command({ type: "pursuit-drive", action: active }, false);
      world.step();
    }
    assert.equal(world.pursuit.metrics.pedestrianCollisions, 0, "Must achieve 0 pedestrian collisions across 20-pedestrian encounter");
  }
});

test("4. Steering smoothness (mean |dSteer| <= 0.22) and proactive early 28..36 m lane-shift & side-ram evasion with 0 collisions", () => {
  const world = new World({ cityVersion: 4, seed: "smooth-proactive-lane-shift", traffic: 0, pedestrians: 0 }, "metro");
  world.command({
    type: "street-pursuit-start",
    variant: "gta",
    config: { ruleset: "dispatch-v1", maxActivePatrols: 0, enableRoadblocks: false },
  });
  const scanner = new PursuitScanner();
  const avenue = world.drivingRoads.find((r) => r.id === "tahrir-boulevard");
  Object.assign(world.player, districtRoadPose(avenue, -250, 1), { speed: 12.5, steer: 0 });

  // Place slower/stopped civilian car 31 m ahead in ego's current lane while adjacent lane is wide open!
  const leadCar = world.makeVehicle("distant-lane-blocker", "sedan", {
    ...worldOffset(world.player, 31.0, 0),
    heading: world.player.heading,
  });
  initializeDistrictActor(world, leadCar);
  leadCar.speed = 0;
  leadCar.district.loadingUntilTick = 9999;
  leadCar.district.nextLoadingDistanceM = Infinity;
  world.actors.push(leadCar);
  world.actorIndex = new SpatialIndex(world.actors);

  // Sample two frames so freshTracks has motionKnown === true at 31 m ahead
  scanner.sample(world);
  world.tick += PURSUIT_SCAN_TICKS;
  world.pursuit.gta.scan = scanner.sample(world);

  const req = { steer: 0, throttle: 0.88, brake: 0, gear: 1 };
  const earlyDec = planPakoEvasiveAction(world, req);
  assert.equal(
    earlyDec.reason,
    "PREDICTIVE_EVADE_LANE",
    "Planner must initiate early lane-shift at 31 m instead of blind policy-direct",
  );
  assert.notEqual(earlyDec.action.steer, 0, "Expected non-zero smooth lane-shift steer at 31 m");
  assert.equal(earlyDec.action.brake, 0, "Early lane-shift at 31 m must not slam brakes");

  // Continue for 180 ticks (3.0 s) past the obstacle and measure steering smoothness + 0 collisions
  let active = earlyDec.action;
  let prevDecisionSteer = earlyDec.action.steer;
  let dSteerSum = 0;
  let decisionCount = 0;

  for (let i = 0; i < 180; i++) {
    if (i > 0 && world.tick % PURSUIT_SCAN_TICKS === 0) {
      world.pursuit.gta.scan = scanner.sample(world);
      const dec = planPakoEvasiveAction(world, req);
      dSteerSum += Math.abs(dec.action.steer - prevDecisionSteer);
      prevDecisionSteer = dec.action.steer;
      decisionCount++;
      active = dec.action;
    }
    world.command({ type: "pursuit-drive", action: active }, false);
    world.step();
    assert.equal(overlaps(world.player, leadCar), false, "Must never collide with scanned forward vehicle");
  }

  const meanAbsDSteer = dSteerSum / Math.max(1, decisionCount);
  assert.ok(
    meanAbsDSteer <= 0.22,
    `Expected smooth steering continuity (mean |dSteer| <= 0.22), got ${meanAbsDSteer.toFixed(4)}`,
  );
  assert.equal(world.pursuit.metrics.collisions, 0);

  // Also verify diagonal/lateral closing police side-ram threat triggers proactive lateral dodge away from cruiser
  const sideRamScan = makeFrozenScan({
    tick: 60,
    rayOverrides: [{ index: 12, kind: "police", rangeM: 7.2 }],
    tracks: [
      {
        kind: "police",
        rightM: 3.4,
        forwardM: 4.2,
        rightMps: -3.8,
        forwardMps: -2.2,
        ageS: 0,
        motionKnown: true,
        ttcS: 1.15,
      },
    ],
  });
  const sideRamWorld = makeMockSensorOnlyWorld({ speed: 12.0, scan: sideRamScan });
  const dodgeDec = planPakoEvasiveAction(sideRamWorld, req);
  assert.ok(dodgeDec.action.steer < 0, `Expected leftward dodge away from right-flank closing cruiser, got ${dodgeDec.action.steer}`);
});

test("5. Retrained pako-chase-ppo.json loads cleanly via freezePursuitPolicy and smooth-smart-escape-v3 reward profile works end-to-end", () => {
  const ckptPath = path.resolve(ROOT_DIR, "public/threejs/pako-chase-ppo.json");
  const rawBytes = fs.readFileSync(ckptPath);
  const sha256 = createHash("sha256").update(rawBytes).digest("hex");
  assert.match(sha256, /^[0-9a-f]{64}$/);

  const rawJson = JSON.parse(rawBytes.toString("utf8"));
  const policy = freezePursuitPolicy(rawJson);
  assert.equal(policy.algorithm, "metro-dispatch-ppo-v2");
  assert.equal(policy.observation, CLEARANCE_ROUTE_OBSERVATION_SCHEMA.version);
  assert.ok(policy.updates >= 2, `Expected retrained PPO updates >= 2, got ${policy.updates}`);

  const env = new GtaPursuitEnv();
  const { obs, info } = env.reset({
    seed: "smart-nitro-v3-env-check",
    cityVersion: 5,
    traffic: 24,
    pedestrians: 40,
    observation: CLEARANCE_ROUTE_OBSERVATION_SCHEMA.version,
    shield: true,
    evasiveControl: PAKO_EVASIVE_CONTROL,
    rewardProfile: SMOOTH_SMART_ESCAPE_REWARD,
    config: {
      ruleset: "dispatch-v1",
      wantedLevelStart: 2,
      wantedLevelMax: 3,
      maxActivePatrols: 4,
      episodeMaxSeconds: 20,
      curbSupport: METRO_CITY_CURBS,
      chasePresence: AGGRESSIVE_CHASE_PRESENCE,
    },
  });
  assert.equal(info.rewardProfile, SMOOTH_SMART_ESCAPE_REWARD);

  for (let stepIdx = 0; stepIdx < 12; stepIdx++) {
    const act = policy.action(obs);
    validatePursuitAction(act);
    assert.ok([act.steer, act.throttle, act.brake, act.gear].every(Number.isFinite));
    const stepRes = env.step(act, PURSUIT_SCAN_TICKS);
    assert.ok(Number.isFinite(stepRes.reward));
    assert.equal(stepRes.info.rewardProfile, SMOOTH_SMART_ESCAPE_REWARD);
    obs.set(stepRes.obs);
    if (stepRes.terminated || stepRes.truncated) break;
  }

  // Ensure legacy CLEAN_ESCAPE_REWARD remains intact
  const legacyEnv = new GtaPursuitEnv();
  const legacyReset = legacyEnv.reset({
    seed: "legacy-clean-escape-check",
    shield: true,
    rewardProfile: CLEAN_ESCAPE_REWARD,
    config: { ruleset: "dispatch-v1", maxActivePatrols: 2 },
  });
  assert.equal(legacyReset.info.rewardProfile, CLEAN_ESCAPE_REWARD);
});

test("6. Kinematic safety-search shield assists PPO without replacing safe choices, recovers from curb-lip bumps, and fires Nitro against rear rammers", () => {
  const rawCheckpoint = JSON.parse(fs.readFileSync(path.join(ROOT_DIR, "public/threejs/pako-chase-ppo.json"), "utf8"));
  const policy = freezePursuitPolicy(rawCheckpoint);

  const makeAvenueWorld = (seed, { traffic = 0, pedestrians = 0 } = {}) => {
    const world = new World(
      {
        seed,
        cityVersion: 5,
        cityIntegrity: "city-integrity-v1",
        traffic,
        pedestrians,
      },
      "metro",
    );
    world.command({
      type: "street-pursuit-start",
      level: 3,
      variant: "gta",
      config: {
        ruleset: "dispatch-v1",
        damageFeedback: DISPATCH_DAMAGE_FEEDBACK,
        maxActivePatrols: 1,
        enableRoadblocks: false,
        curbSupport: METRO_CITY_CURBS,
        chasePresence: AGGRESSIVE_CHASE_PRESENCE,
        tacticalPursuit: "gta-tactical-v1",
        policeFairness: "city-fair-v1",
        chaseWeavingProfile: "asphalt-weave-v1",
        chasePaceProfile: HIGH_TEMPO_CHASE_PROFILE,
      },
    });
    world.pursuit.cityChase = true;
    world.pursuit.pako = true;
    world.command({ type: "pursuit-driver-physics", active: true });
    const avenue =
      world.drivingRoads.find((r) => (r.width ?? 0) >= 14 && Math.abs((r.max ?? 0) - (r.min ?? 0)) >= 320) ??
      world.drivingRoads[0];
    const mid = ((avenue.min ?? -200) + (avenue.max ?? 200)) * 0.5 - 70;
    Object.assign(world.player, districtRoadPose(avenue, mid, 1), {
      speed: 13.5,
      steer: 0,
      nitroCharge: 1.0,
      nitroActive: false,
    });
    for (const pat of world.pursuit.patrols) {
      Object.assign(pat, worldOffset(world.player, -140, 0), {
        heading: world.player.heading,
        speed: 0,
      });
    }
    return { world, avenue };
  };

  // A) Model agency preserved when path is clear
  {
    const { world } = makeAvenueWorld("shield-agency-open");
    const scanner = new PursuitScanner();
    world.pursuit.gta.scan = scanner.sample(world);
    const modelProposal = { steer: 0.09, throttle: 0.78, brake: 0, gear: 1 };
    const res = searchKinematicSafeAction(world, modelProposal);
    assert.equal(res.shieldAssisted, false);
    assert.equal(res.reason, null);
    assert.equal(res.action.steer, modelProposal.steer);
    assert.equal(res.action.throttle, modelProposal.throttle);
  }

  // B) Adversarial action into a pedestrian & civilian car is kinematically steered/braked with 0 hits
  {
    const { world } = makeAvenueWorld("shield-adv-civ-ped", { traffic: 1, pedestrians: 1 });
    const civ = world.actors.find((a) => a.type === "vehicle" && a !== world.player && !world.pursuit.patrols.has(a));
    const ped = world.actors.find((a) => a.type === "pedestrian");
    Object.assign(civ, worldOffset(world.player, 17.5, 0.0), { heading: world.player.heading, speed: 2.0 });
    Object.assign(ped, worldOffset(world.player, 34.0, -0.4), { heading: world.player.heading + Math.PI * 0.5, speed: 0.2 });
    world.actorIndex = new SpatialIndex(world.actors);
    const scanner = new PursuitScanner();
    let assisted = 0;
    for (let t = 0; t < 160 && world.pursuit?.phase === "running"; t++) {
      if (t % PURSUIT_SCAN_TICKS === 0) world.pursuit.gta.scan = scanner.sample(world);
      const guarded = selectDispatchMovement(world, { steer: 0, throttle: 1, brake: 0, gear: 1, nitro: 1 }, null);
      if (guarded.shieldAssisted || guarded.reason) assisted++;
      const act = guarded.action?.nitro
        ? validatePursuitAction(guarded.action)
        : {
            steer: guarded.action.steer,
            throttle: guarded.action.throttle,
            brake: guarded.action.brake,
            gear: guarded.action.gear,
          };
      world.command({ type: "pursuit-drive", action: act }, false);
      world.step();
    }
    assert.ok(assisted > 0);
    assert.equal(world.pursuit.metrics.pedestrianCollisions ?? 0, 0);
    assert.equal(world.pursuit.metrics.pedestrianImpacts ?? 0, 0);
    assert.equal(world.pursuit.metrics.civilianVehicleContacts ?? 0, 0);
  }

  // C) Curb-lip impact recovery: vehicle nudged partially past curb support can steer inward back onto road
  {
    const { world, avenue } = makeAvenueWorld("shield-curb-lip-recovery");
    const halfRoadW = (avenue.width ?? 14) * 0.5;
    Object.assign(world.player, worldOffset(world.player, 0, halfRoadW + 1.15), {
      speed: 0,
      steer: 0,
    });
    const scanner = new PursuitScanner();
    world.pursuit.gta.scan = scanner.sample(world);
    const inwardVerdict = guardDispatchAction(
      world,
      { steer: -0.75, throttle: 0.85, brake: 0, gear: 1 },
      { allowCurbLip: true },
    );
    assert.equal(inwardVerdict.reason, null, "inward recovery back onto road must not deadlock on road-boundary");
  }

  // D) Rear-bumper ramming / tailgater triggers tactical Nitro escape (and suppresses if pedestrian ahead)
  {
    const { world } = makeAvenueWorld("rear-tailgate-nitro-check", { traffic: 0, pedestrians: 1 });
    const ped = world.actors.find((a) => a.type === "pedestrian");
    Object.assign(ped, worldOffset(world.player, -90, 8), { speed: 0 });
    const patrol = [...world.pursuit.patrols][0];
    Object.assign(patrol, worldOffset(world.player, -7.2, 0), {
      heading: world.player.heading,
      speed: 19.5,
    });
    Object.assign(world.player, { speed: 14.5, nitroCharge: 1.0, nitroActive: false });
    world.actorIndex = new SpatialIndex(world.actors);
    const scanner = new PursuitScanner();
    world.pursuit.gta.scan = scanner.sample(world);
    world.pursuit.frozenDriver = {
      status: "active",
      policy,
      observation: policy.observation,
      recoverStale: true,
      evasion: true,
      evasiveControl: SMART_ESCAPE_CONTROL,
    };
    applyFrozenDispatchAction(world, world.pursuit.frozenDriver, null);
    assert.equal(world.pursuit.frozenDriver.lastDecision?.submitted?.nitro, 1);

    // Move pedestrian 24m ahead in lane -> Nitro must immediately suppress!
    Object.assign(ped, worldOffset(world.player, 24.0, 0.2), { speed: 0.3 });
    world.actorIndex = new SpatialIndex(world.actors);
    world.step();
    for (let k = 0; k < PURSUIT_SCAN_TICKS - 1; k++) world.step();
    world.pursuit.gta.scan = scanner.sample(world);
    applyFrozenDispatchAction(world, world.pursuit.frozenDriver, null);
    assert.equal("nitro" in (world.pursuit.frozenDriver.lastDecision?.submitted ?? {}), false);
  }
});
