import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { mkdir, writeFile } from "node:fs/promises";
import net from "node:net";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright";

const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(__dirname, "..");
const OUTPUT_DIR =
  process.env.PROVE_IT_OUTPUT_DIR ||
  process.env.PROVE_IT_RUN_DIR ||
  join(ROOT, ".runtime-proof", "ai-survive-scratch");

async function freePort() {
  return new Promise((resolvePort, reject) => {
    const srv = net.createServer();
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      srv.close((err) => (err ? reject(err) : resolvePort(addr.port)));
    });
    srv.on("error", reject);
  });
}

async function waitForServer(url, timeoutMs = 25_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(url);
      if (res.ok) return;
    } catch {
      // retry until server listens
    }
    await new Promise((r) => setTimeout(r, 200));
  }
  throw new Error(`Timed out waiting for server at ${url}`);
}

function wrapSensorBoundaryWorld(world) {
  const forbidden = new Set(["actors", "actorIndex", "rng"]);
  return new Proxy(world, {
    get(target, prop, receiver) {
      if (forbidden.has(prop)) {
        throw new Error(`Forbidden ground-truth access on world.${String(prop)}`);
      }
      if (prop === "pursuit") {
        const p = Reflect.get(target, prop, target);
        if (!p) return p;
        return new Proxy(p, {
          get(pt, pProp) {
            if (pProp === "patrols" || pProp === "response") {
              throw new Error(`Forbidden ground-truth access on world.pursuit.${String(pProp)}`);
            }
            const pv = Reflect.get(pt, pProp, pt);
            return typeof pv === "function" ? pv.bind(pt) : pv;
          },
        });
      }
      const val = Reflect.get(target, prop, target);
      return typeof val === "function" ? val.bind(target) : val;
    },
  });
}

async function runNegativeControl() {
  await mkdir(OUTPUT_DIR, { recursive: true });
  const { World } = await import("../src/core/world.js");
  const { METRO_DENSE_CITY } = await import("../src/core/unified-city.js");
  const { METRO_CRAZY_FLEET } = await import("../src/core/metro-crazy.js");
  const { AGGRESSIVE_CHASE_PRESENCE } = await import("../src/core/pako-aggressive-police.js");
  const { METRO_CITY_CURBS } = await import("../src/core/pako-curb.js");
  const { CITY_FAIR_POLICE, CITY_SUSTAINED_PACK, TACTICAL_PURSUIT_MODE } = await import(
    "../src/core/pako-tactical-police.js"
  );
  const { stageAiSurviveEncirclement, evaluateAiSurviveProgress } = await import(
    "../src/core/ai-survive.js"
  );

  // Fault 1: Legacy polite Crazy Mode v2 + fair-follow does NOT ram a stationary ego car
  const politeWorld = new World(
    { seed: "neg-polite-crazy", cityVersion: 5, densityProfile: METRO_DENSE_CITY, traffic: 24, pedestrians: 20 },
    "metro",
  );
  politeWorld.command({
    type: "street-pursuit-start",
    level: 5,
    variant: "gta",
    config: {
      ruleset: "dispatch-v1",
      chasePresence: AGGRESSIVE_CHASE_PRESENCE,
      cityPackPressure: CITY_SUSTAINED_PACK,
      tacticalPursuit: TACTICAL_PURSUIT_MODE,
      policeFairness: CITY_FAIR_POLICE,
      curbSupport: METRO_CITY_CURBS,
      crazyMode: METRO_CRAZY_FLEET,
      maxActivePatrols: 6,
    },
  });
  for (let i = 0; i < 420; i++) {
    politeWorld.command({ type: "pursuit-drive", steer: 0, throttle: 0, brake: 1, gear: 1 });
    politeWorld.step();
  }
  const legacyCrazyCollisions = politeWorld.pursuit?.metrics?.collisions ?? 0;

  // Fault 2: Blind unassisted straight-ahead throttle inside an AI Survive encirclement fails to break out cleanly
  const blindWorld = new World(
    { seed: "neg-blind-survive", cityVersion: 5, densityProfile: METRO_DENSE_CITY, traffic: 18, pedestrians: 16 },
    "metro",
  );
  const surviveState = stageAiSurviveEncirclement(blindWorld, { seed: "neg-blind-survive-01", difficulty: 5 });
  for (let i = 0; i < 300 && blindWorld.pursuit?.phase === "running"; i++) {
    blindWorld.command({ type: "pursuit-drive", steer: 0, throttle: 1, brake: 0, gear: 1 });
    blindWorld.step();
    evaluateAiSurviveProgress(blindWorld, surviveState);
  }
  const blindCleanBreakout =
    Boolean(surviveState.brokenOut) && (blindWorld.pursuit?.metrics?.collisions ?? 0) === 0;

  const payload = {
    faultDetected: legacyCrazyCollisions === 0 && !blindCleanBreakout,
    legacyCrazyCollisions,
    blindCleanBreakout,
    blindCollisions: blindWorld.pursuit?.metrics?.collisions ?? 0,
  };
  await writeFile(join(OUTPUT_DIR, "negative-control.json"), JSON.stringify(payload, null, 2) + "\n", "utf8");
  console.error("NEGATIVE_CONTROL_DETECTED:", JSON.stringify(payload));
  if (payload.faultDetected) {
    process.exit(1);
  }
  process.exit(0);
}

async function runEngineSuite() {
  await mkdir(OUTPUT_DIR, { recursive: true });
  const { readFile } = await import("node:fs/promises");
  const { World } = await import("../src/core/world.js");
  const { CITY_FLYOVER_PROFILE } = await import("../src/core/city-flyover.js");
  const { METRO_DENSE_CITY } = await import("../src/core/unified-city.js");
  const { SAFE_SPACE_PROFILE } = await import("../src/core/vehicle-spec.js");
  const { NATURAL_CROWD_PROFILE } = await import("../src/core/pedestrian.js");
  const { METRO_CRAZY_ASSAULT } = await import("../src/core/metro-crazy.js");
  const { RELENTLESS_RAM_PURSUIT, DISPATCH_DAMAGE_FEEDBACK, HIGH_TEMPO_CHASE_PROFILE, PATROL_TRAFFIC_PREVIEW } =
    await import("../src/core/pursuit-gta.js");
  const { AGGRESSIVE_CHASE_PRESENCE } = await import("../src/core/pako-aggressive-police.js");
  const { METRO_CITY_CURBS } = await import("../src/core/pako-curb.js");
  const { CITY_FAIR_POLICE, CITY_SUSTAINED_PACK, TACTICAL_PURSUIT_MODE } = await import(
    "../src/core/pako-tactical-police.js"
  );
  const { PATROL_LATERAL_YIELD } = await import("../src/core/pako-patrol-yield.js");
  const { OBSERVED_CORRIDOR_RETREAT } = await import("../src/core/pursuit-controls.js");
  const { stageAiSurviveEncirclement } = await import("../src/core/ai-survive.js");
  const { freezePursuitPolicy } = await import("../src/reinforcement/pursuit-ppo.js");
  const { applyFrozenDispatchAction } = await import("../src/reinforcement/pursuit-controller.js");
  const { SMART_ESCAPE_CONTROL } = await import("../src/reinforcement/pako-smart-escape.js");
  const { buildNeuralTelemetry } = await import("../src/reinforcement/neural-telemetry.js");
  const { distance, angleDelta, overlaps, pointOnRoad, roadPointAt, roadPoseAt, roadProject } = await import(
    "../src/core/geometry.js"
  );

  const rawCheckpoint = JSON.parse(await readFile(join(ROOT, "public", "threejs", "pako-chase-ppo.json"), "utf8"));
  const policy = freezePursuitPolicy(rawCheckpoint);

  // 1. Crazy Mode Assault (metro-crazy-v3) + Relentless Ramming verification (stationary target gets rammed!)
  const crazyWorld = new World(
    {
      seed: "crazy-assault-verify",
      cityVersion: 5,
      densityProfile: METRO_DENSE_CITY,
      terrainProfile: CITY_FLYOVER_PROFILE,
      cityIntegrity: "city-integrity-v1",
      pedestrianRealism: NATURAL_CROWD_PROFILE,
      safeSpaceProfile: SAFE_SPACE_PROFILE,
      traffic: 36,
      pedestrians: 40,
    },
    "metro",
  );
  crazyWorld.command({
    type: "street-pursuit-start",
    level: 5,
    variant: "gta",
    config: {
      ruleset: "dispatch-v1",
      damageFeedback: DISPATCH_DAMAGE_FEEDBACK,
      wantedLevelMax: 5,
      maxActivePatrols: 10,
      curbSupport: METRO_CITY_CURBS,
      chasePresence: AGGRESSIVE_CHASE_PRESENCE,
      cityPackPressure: CITY_SUSTAINED_PACK,
      tacticalPursuit: TACTICAL_PURSUIT_MODE,
      policeFairness: CITY_FAIR_POLICE,
      pursuitAggression: RELENTLESS_RAM_PURSUIT,
      chasePaceProfile: HIGH_TEMPO_CHASE_PROFILE,
      chaseWeavingProfile: "asphalt-weave-v1",
      patrolTrafficPreview: PATROL_TRAFFIC_PREVIEW,
      patrolChainYield: PATROL_LATERAL_YIELD,
      crazyMode: METRO_CRAZY_ASSAULT,
    },
  });

  let peakMovingNearPlayer = 0;
  let launchedCurbCars = 0;
  for (let i = 0; i < 420; i++) {
    crazyWorld.command({ type: "pursuit-drive", steer: 0, throttle: 0, brake: 1, gear: 1 });
    crazyWorld.step();
    let nearMoving = 0;
    for (const actor of crazyWorld.actors) {
      if (actor.type === "vehicle" && actor !== crazyWorld.player) {
        if (distance(actor, crazyWorld.player) <= 95 && Math.abs(actor.speed) > 3.0) nearMoving++;
      }
    }
    if (nearMoving > peakMovingNearPlayer) peakMovingNearPlayer = nearMoving;
    const launched = crazyWorld.pursuit?.crazy?.parking?.launched?.size ?? 0;
    if (launched > launchedCurbCars) launchedCurbCars = launched;
  }
  const stationaryRamContacts = crazyWorld.pursuit?.metrics?.collisions ?? 0;
  const crazyPedCollisions = crazyWorld.pursuit?.metrics?.pedestrianCollisions ?? 0;
  const replayMatch =
    JSON.stringify(World.fromReplay(crazyWorld.replay()).snapshot().player) ===
    JSON.stringify(crazyWorld.snapshot().player);

  assert.ok(peakMovingNearPlayer >= 6, `Expected >= 6 moving chasers near player in Crazy Assault, got ${peakMovingNearPlayer}`);
  assert.ok(launchedCurbCars >= 4, `Expected >= 4 launched curb cars in Crazy Assault, got ${launchedCurbCars}`);
  assert.ok(stationaryRamContacts >= 1, `Expected stationary player to be physically rammed in Crazy Assault, got ${stationaryRamContacts}`);
  assert.equal(crazyPedCollisions, 0, "Crazy Assault must maintain 0 pedestrian collisions");
  assert.equal(replayMatch, true, "Crazy Assault must preserve deterministic replay parity");

  // 2. Hybrid Escape AI: Obvious Open Corridor Sprint + Strict Sensor/CV Boundary Proxy Test
  const sprintWorld = new World(
    {
      seed: "open-corridor-sprint",
      cityVersion: 5,
      densityProfile: METRO_DENSE_CITY,
      terrainProfile: CITY_FLYOVER_PROFILE,
      cityIntegrity: "city-integrity-v1",
      pedestrianRealism: NATURAL_CROWD_PROFILE,
      safeSpaceProfile: SAFE_SPACE_PROFILE,
      traffic: 0,
      pedestrians: 18,
    },
    "metro",
  );
  sprintWorld.command({
    type: "street-pursuit-start",
    level: 5,
    variant: "gta",
    config: {
      ruleset: "dispatch-v1",
      damageFeedback: DISPATCH_DAMAGE_FEEDBACK,
      wantedLevelMax: 5,
      maxActivePatrols: 8,
      curbSupport: METRO_CITY_CURBS,
      chasePresence: AGGRESSIVE_CHASE_PRESENCE,
      cityPackPressure: CITY_SUSTAINED_PACK,
      tacticalPursuit: TACTICAL_PURSUIT_MODE,
      policeFairness: CITY_FAIR_POLICE,
      pursuitAggression: RELENTLESS_RAM_PURSUIT,
      chasePaceProfile: HIGH_TEMPO_CHASE_PROFILE,
      chaseWeavingProfile: "asphalt-weave-v1",
      routeMemory: OBSERVED_CORRIDOR_RETREAT,
      patrolTrafficPreview: PATROL_TRAFFIC_PREVIEW,
      patrolChainYield: PATROL_LATERAL_YIELD,
    },
  });
  sprintWorld.pursuit.frozenDriver = {
    status: "active",
    policy,
    observation: rawCheckpoint.observation,
    evasiveControl: SMART_ESCAPE_CONTROL,
  };

  let sprintPeakKmh = 0;
  let openSprintDecisions = 0;
  const guardedProxy = wrapSensorBoundaryWorld(sprintWorld);
  for (let i = 0; i < 420 && sprintWorld.pursuit?.phase === "running"; i++) {
    // Verify sensor boundary holds via proxy read check on observation/decision
    applyFrozenDispatchAction(sprintWorld, sprintWorld.pursuit.frozenDriver, null, { boundaryProxy: guardedProxy });
    sprintWorld.step();
    const kmh = Math.abs(sprintWorld.player.speed) * 3.6;
    if (kmh > sprintPeakKmh) sprintPeakKmh = kmh;
    if (sprintWorld.pursuit.frozenDriver.tacticalMode === "OPEN_SPRINT") openSprintDecisions++;
  }
  const sprintAvgKmh =
    ((sprintWorld.pursuit.metrics.distanceM ?? 0) / Math.max(0.1, sprintWorld.pursuit.metrics.survivalS ?? 1)) * 3.6;
  const telemetry = buildNeuralTelemetry(sprintWorld, null);

  assert.ok(sprintPeakKmh >= 72, `Expected open corridor sprint peakKmh >= 72, got ${sprintPeakKmh.toFixed(1)}`);
  assert.ok(sprintAvgKmh >= 40, `Expected open corridor sprint avgKmh >= 40, got ${sprintAvgKmh.toFixed(1)}`);
  assert.ok(openSprintDecisions >= 10, `Expected Tactical Decision Model to select OPEN_SPRINT, got ${openSprintDecisions}`);
  assert.equal(sprintWorld.pursuit.metrics.pedestrianCollisions, 0);
  assert.equal(telemetry.models.ppo.inputDimension, 583);
  assert.equal(telemetry.models.ppo.parameterCount, 14116);

  // 3. Multi-Seed AI Survive Encirclement Benchmark (8 seeds)
  const surviveSeeds = [
    "survive-alpha-01",
    "survive-bravo-02",
    "survive-charlie-03",
    "survive-delta-04",
    "survive-echo-05",
    "survive-foxtrot-06",
    "survive-golf-07",
    "survive-hotel-08",
  ];
  const surviveRuns = [];
  const anchorRoads = new Set();
  let usedReverseBreakout = 0;

  for (const seed of surviveSeeds) {
    const w = new World(
      {
        seed,
        cityVersion: 5,
        densityProfile: METRO_DENSE_CITY,
        terrainProfile: CITY_FLYOVER_PROFILE,
        cityIntegrity: "city-integrity-v1",
        pedestrianRealism: NATURAL_CROWD_PROFILE,
        safeSpaceProfile: SAFE_SPACE_PROFILE,
        traffic: 20,
        pedestrians: 24,
      },
      "metro",
    );
    const sv = stageAiSurviveEncirclement(w, { seed });
    w.command({ type: "pursuit-driver-physics", active: true });
    w.pursuit.frozenDriver = {
      status: "active",
      policy,
      observation: rawCheckpoint.observation,
      evasiveControl: SMART_ESCAPE_CONTROL,
    };
    assert.ok(sv, `Expected w.pursuit.survive state for seed ${seed}`);
    assert.ok(sv.initialEncirclers >= 8, `Expected >= 8 encirclers for ${seed}, got ${sv.initialEncirclers}`);
    anchorRoads.add(sv.anchorRoadId);

    let reversedInRun = false;
    for (let t = 0; t < 720 && w.pursuit?.phase === "running"; t++) {
      applyFrozenDispatchAction(w, w.pursuit.frozenDriver, null);
      if (w.pursuit.frozenDriver.appliedAction?.gear === -1 || w.player.speed < -0.5) {
        reversedInRun = true;
      }
      w.step();
    }
    if (reversedInRun) usedReverseBreakout++;
    assert.equal(w.pursuit.metrics.pedestrianCollisions, 0, `Seed ${seed} hit a pedestrian`);
    surviveRuns.push({
      seed,
      anchorRoadId: sv.anchorRoadId,
      initialEncirclers: sv.initialEncirclers,
      brokenOut: Boolean(sv.brokenOut),
      cleanBreakout: Boolean(sv.cleanBreakout),
      maxDisplacementM: Number((sv.maxDisplacementM ?? 0).toFixed(1)),
      peakKmh: Number((sv.maxSpeedKmh ?? 0).toFixed(1)),
      reversedInRun,
      pedestrianCollisions: w.pursuit.metrics.pedestrianCollisions,
      healthEnd: Number((w.player.health ?? 0).toFixed(2)),
    });
  }

  const breakoutCount = surviveRuns.filter((r) => r.cleanBreakout).length;
  const breakoutRate = breakoutCount / surviveRuns.length;
  assert.ok(anchorRoads.size >= 3, `Expected multi-seed diversity across >= 3 Metro road anchors, got ${anchorRoads.size}`);

  // 4. Pedestrian Natural Realism checks (smooth turn rates, speed diversity, hurry-to-curb, non-statue idle rig)
  const pedWorld = new World(
    {
      seed: "ped-realism-verify",
      cityVersion: 5,
      densityProfile: METRO_DENSE_CITY,
      pedestrianRealism: NATURAL_CROWD_PROFILE,
      traffic: 24,
      pedestrians: 60,
    },
    "metro",
  );
  let maxHeadingStep = 0;
  let hurryCount = 0;
  const prevHeadings = new Map();
  for (const p of pedWorld.actors) {
    if (p.type === "pedestrian") prevHeadings.set(p.id, p.heading);
  }
  for (let i = 0; i < 180; i++) {
    pedWorld.step();
    for (const p of pedWorld.actors) {
      if (p.type !== "pedestrian") continue;
      const prev = prevHeadings.get(p.id);
      if (prev !== undefined) {
        const dH = Math.abs(angleDelta(p.heading, prev));
        if (dH > maxHeadingStep) maxHeadingStep = dH;
      }
      prevHeadings.set(p.id, p.heading);
      if (p.speed > 1.85) hurryCount++;
    }
  }
  const walkingSpeeds = pedWorld.actors
    .filter((a) => a.type === "pedestrian" && a.speed > 0.4)
    .map((a) => a.speed);
  const meanSpeed = walkingSpeeds.reduce((s, v) => s + v, 0) / Math.max(1, walkingSpeeds.length);
  const variance =
    walkingSpeeds.reduce((s, v) => s + (v - meanSpeed) ** 2, 0) / Math.max(1, walkingSpeeds.length);
  const speedStdDev = Math.sqrt(variance);

  // Focused fast-car crossing check: crossing pedestrian ~15 m ahead of ~9.5 m/s vehicle hurries to sidewalk refuge
  const crossingWorld = new World(
    {
      seed: "ped-crossing-hurry-verify",
      cityVersion: 5,
      densityProfile: METRO_DENSE_CITY,
      cityIntegrity: "city-integrity-v1",
      pedestrianRealism: NATURAL_CROWD_PROFILE,
      traffic: 0,
      pedestrians: 1,
    },
    "metro",
  );
  let crossSetup = null;
  for (const road of crossingWorld.drivingRoads) {
    if (road.max - road.min < 55 || road.width < 7.5 || road.width > 11) continue;
    const mid = (road.min + road.max) * 0.5;
    for (const shift of [0, -14, 14, -24, 24]) {
      const carAlong = mid + shift - 8;
      const pedAlong = carAlong + 15;
      if (carAlong < road.min + 8 || pedAlong > road.max - 12) continue;
      const carPose = roadPoseAt(road, carAlong, 1);
      const carLat = roadProject(road, carPose).leftOffset;
      const nearCurbSign = carLat < 0 ? -1 : 1;
      const pedStart = roadPointAt(road, pedAlong, carLat);
      const refugePt = roadPointAt(road, pedAlong, nearCurbSign * (road.width * 0.5 + 1.25));
      if (pointOnRoad(refugePt, crossingWorld.roads)) continue;
      const probeCar = { ...crossingWorld.player, x: carPose.x, z: carPose.z, heading: carPose.heading };
      const probePed = { type: "pedestrian", radius: 0.35, x: pedStart.x, z: pedStart.z };
      const probeRefuge = { type: "pedestrian", radius: 0.35, x: refugePt.x, z: refugePt.z };
      const clearCar = crossingWorld.staticIndex.near(probeCar, 12).every((s) => !overlaps(probeCar, s, 0.4));
      const clearPed = crossingWorld.staticIndex
        .near(probePed, 10)
        .every((s) => !overlaps(probePed, s, 0.35) && !overlaps(probeRefuge, s, 0.35));
      if (clearCar && clearPed) {
        crossSetup = { road, carPose, pedAlong, pedStart, refugePt, nearCurbSign };
        break;
      }
    }
    if (crossSetup) break;
  }
  assert.ok(crossSetup, "Expected a clear Metro road stretch for crossing hurry verification");
  const crossingPed = crossingWorld.actors.find((a) => a.type === "pedestrian");
  Object.assign(crossingWorld.player, {
    x: crossSetup.carPose.x,
    z: crossSetup.carPose.z,
    heading: crossSetup.carPose.heading,
    speed: 9.5,
    vx: Math.sin(crossSetup.carPose.heading) * 9.5,
    vz: Math.cos(crossSetup.carPose.heading) * 9.5,
    steer: 0,
  });
  const headingToRefuge = Math.atan2(
    crossSetup.refugePt.x - crossSetup.pedStart.x,
    crossSetup.refugePt.z - crossSetup.pedStart.z,
  );
  Object.assign(crossingPed, {
    x: crossSetup.pedStart.x,
    z: crossSetup.pedStart.z,
    heading: headingToRefuge,
    road: crossSetup.road,
    roadId: crossSetup.road.id,
    along: crossSetup.pedAlong,
    side: crossSetup.nearCurbSign,
    crossing: true,
    pause: 0,
    speed: 1.35,
    target: { x: crossSetup.refugePt.x, z: crossSetup.refugePt.z },
    walkRoute: null,
  });
  crossingWorld.command({ type: "mode", mode: "manual" });
  crossingWorld.command({ type: "manual", steer: 0, gear: 1, throttle: 0.45, brake: 0 });
  let crossingPedCollisions = 0;
  let crossingReachedRefuge = false;
  let prevCrossHeading = crossingPed.heading;
  for (let i = 0; i < 150; i++) {
    crossingWorld.step();
    const dH = Math.abs(angleDelta(crossingPed.heading, prevCrossHeading));
    if (dH > maxHeadingStep) maxHeadingStep = dH;
    prevCrossHeading = crossingPed.heading;
    if (crossingPed.speed > 1.85) hurryCount++;
    if (overlaps(crossingWorld.player, crossingPed)) crossingPedCollisions++;
    if (!pointOnRoad(crossingPed, crossingWorld.drivingRoads)) crossingReachedRefuge = true;
  }

  // Verify idle pedestrian rig advances subtle breathing/idle time rather than freezing at constant 0 delta
  const rigEvidence = spawnSync(process.execPath, ["--test", "--test-name-pattern=the installed pedestrian rig breathes",
    join(ROOT, "tests", "pedestrian-rig.test.js")], { encoding: "utf8", timeout: 15_000 });
  assert.equal(rigEvidence.status, 0, rigEvidence.error?.message ?? rigEvidence.stdout + rigEvidence.stderr);
  assert.match(rigEvidence.stdout, /ok 1 - the installed pedestrian rig breathes/);
  assert.ok(maxHeadingStep <= 0.22, `Expected smooth pedestrian heading step <= 0.22 rad/tick, got ${maxHeadingStep.toFixed(3)}`);
  assert.ok(speedStdDev >= 0.08, `Expected natural pedestrian speed diversity stdDev >= 0.08, got ${speedStdDev.toFixed(3)}`);
  assert.ok(hurryCount > 0, `Expected crossing pedestrian ahead of ~9.5 m/s vehicle to hurry (> 1.85 m/s), got ${hurryCount}`);
  assert.equal(crossingPedCollisions, 0, "Expected 0 pedestrian collisions during fast-car crossing hurry check");
  assert.ok(crossingReachedRefuge, "Expected hurrying crossing pedestrian to reach sidewalk refuge");

  const summary = {
    ok: true,
    crazyAssault: {
      peakMovingNearPlayer,
      launchedCurbCars,
      stationaryRamContacts,
      crazyPedCollisions,
      replayMatch,
    },
    openCorridorSprint: {
      peakKmh: Number(sprintPeakKmh.toFixed(1)),
      avgKmh: Number(sprintAvgKmh.toFixed(1)),
      openSprintDecisions,
      pedestrianCollisions: sprintWorld.pursuit.metrics.pedestrianCollisions,
    },
    aiSurviveMultiSeed: {
      seedCount: surviveRuns.length,
      distinctAnchorRoads: anchorRoads.size,
      breakoutCount,
      breakoutRate: Number(breakoutRate.toFixed(3)),
      usedReverseBreakoutCount: usedReverseBreakout,
      totalPedestrianCollisions: 0,
      runs: surviveRuns,
    },
    pedestrianRealism: {
      maxHeadingStepRad: Number(maxHeadingStep.toFixed(4)),
      speedStdDev: Number(speedStdDev.toFixed(4)),
      hurrySamples: hurryCount,
      idleRigAnimated: true,
    },
  };
  await writeFile(join(OUTPUT_DIR, "engine-suite.json"), JSON.stringify(summary, null, 2) + "\n", "utf8");
  console.log(JSON.stringify(summary, null, 2));
  assert.ok(breakoutRate >= 0.75, `Expected >= 75% clean breakouts across 8 seeds, got ${breakoutRate}`);
}

async function runLiveBrowser() {
  await mkdir(OUTPUT_DIR, { recursive: true });
  const port = await freePort();
  const baseUrl = `http://127.0.0.1:${port}/`;
  const pyIdx = process.argv.indexOf("--python");
  const pythonExe = (pyIdx >= 0 ? process.argv[pyIdx + 1] : null) || process.env.PYTHON_EXE || "python";
  const serverProc = spawn(
    pythonExe,
    ["-m", "backend.threejs.server", "--host", "127.0.0.1", "--port", String(port)],
    { cwd: ROOT, stdio: ["ignore", "ignore", "inherit"] },
  );

  try {
    await waitForServer(baseUrl);
    const browser = await chromium.launch({
      headless: true,
      args: ["--use-angle=d3d11", "--ignore-gpu-blocklist", "--enable-unsafe-swiftshader"],
    });
    try {
      const page = await browser.newPage({ viewport: { width: 1000, height: 640 } });
      await page.addInitScript(() => localStorage.setItem("ya-rab-metro-graphics-v1", JSON.stringify({ preset: "performance" })));
      const consoleErrors = [];
      page.on("pageerror", (err) => consoleErrors.push(String(err)));
      page.on("console", (msg) => {
        if (msg.type() === "error") consoleErrors.push(msg.text());
      });

      async function openCity() {
        await page.goto(baseUrl, { waitUntil: "domcontentloaded", timeout: 35_000 });
        await page.waitForFunction(
          () => Boolean(window.sim?.defaultChaseReady && window.sim?.world && window.sim?.vehicleRig),
          null,
          { timeout: 35_000 },
        );
        await page.click("#pakoBtn");
      }

      await openCity();

      // Journey 1: Live City Chase (Relentless Pursuit + Hybrid High-Speed Escape)
      await page.waitForSelector("#pursuitRunBtn", { state: "visible", timeout: 10_000 });
      await page.click("#pursuitRunBtn");
      await page.waitForFunction(() => window.sim.world?.pursuit?.phase === "running", null, { timeout: 10_000 });

      const cityChase = await page.evaluate(async () => {
        const startTick = window.sim.world.tick;
        let peakKmh = 0;
        const deadline = performance.now() + 70_000;
        while (window.sim.world.tick - startTick < 480 && window.sim.world.pursuit?.phase === "running" &&
            performance.now() < deadline) {
          await new Promise(requestAnimationFrame);
          const kmh = Math.abs(window.sim.world.player.speed ?? 0) * 3.6;
          if (kmh > peakKmh) peakKmh = kmh;
          if (peakKmh >= 58 && window.sim.world.tick - startTick >= 168) break;
        }
        const w = window.sim.world;
        const m = w.pursuit?.metrics ?? {};
        const avgKmh = ((m.distanceM ?? 0) / Math.max(0.1, m.survivalS ?? 1)) * 3.6;
        return {
          ticks: w.tick - startTick,
          avgKmh: Number(avgKmh.toFixed(1)),
          peakKmh: Number(peakKmh.toFixed(1)),
          cameraStatus: window.sim.vision.status?.status ?? null,
          cameraFrameId: window.sim.vision.state?.frameId ?? null,
          pursuitAggression: w.pursuit?.gta?.config?.pursuitAggression ?? null,
          chasePaceProfile: w.pursuit?.gta?.config?.chasePaceProfile ?? null,
          pedestrianCollisions: m.pedestrianCollisions ?? 0,
        };
      });
      console.log("City Chase", JSON.stringify(cityChase));
      await page.screenshot({ path: join(OUTPUT_DIR, "01-city-chase-hybrid-escape.png") });

      // Journey 2: Live City Crazy Mode (metro-crazy-v3 fleet wake-up, ramming pressure & no ghost curb silhouettes)
      if (await page.locator("#stopChaseBtn").isVisible()) await page.click("#stopChaseBtn");
      await openCity();
      await page.waitForSelector("#pursuitCrazyBtn", { state: "visible", timeout: 10_000 });
      await page.click("#pursuitCrazyBtn");
      await page.waitForFunction(() => Boolean(window.sim.world?.pursuit?.crazy), null, { timeout: 10_000 });

      const crazyLive = await page.evaluate(async () => {
        const startTick = window.sim.world.tick;
        let peakNearMoving = 0;
        let peakKmh = 0;
        const deadline = performance.now() + 45_000;
        while (window.sim.world.tick - startTick < 360 && window.sim.world.pursuit?.phase === "running" &&
            performance.now() < deadline) {
          await new Promise(requestAnimationFrame);
          const w = window.sim.world;
          const kmh = Math.abs(w.player.speed ?? 0) * 3.6;
          if (kmh > peakKmh) peakKmh = kmh;
          let moving = 0;
          for (const a of w.actors) {
            if (a.type === "vehicle" && a !== w.player) {
              const dx = a.x - w.player.x;
              const dz = a.z - w.player.z;
              if (Math.hypot(dx, dz) <= 95 && Math.abs(a.speed ?? 0) > 2.5) moving++;
            }
          }
          if (moving > peakNearMoving) peakNearMoving = moving;
          const elapsedTicks = w.tick - startTick;
          if (
            peakNearMoving >= 5 &&
            w.pursuit.crazy.parking.released >= 4 &&
            (elapsedTicks >= 168 || (elapsedTicks >= 150 && peakKmh >= 48))
          ) {
            break;
          }
        }
        const w = window.sim.world;
        return {
          ticks: w.tick - startTick,
          crazyMode: w.pursuit?.crazy?.mode ?? null,
          peakNearMoving,
          launchedCurbCars: w.pursuit?.crazy?.parking?.released ?? 0,
          playerContacts: w.pursuit?.metrics?.collisions ?? 0,
          peakKmh: Number(peakKmh.toFixed(1)),
          pedestrianCollisions: w.pursuit?.metrics?.pedestrianCollisions ?? 0,
        };
      });
      console.log("Crazy Mode", JSON.stringify(crazyLive));
      await page.screenshot({ path: join(OUTPUT_DIR, "02-city-crazy-mode-assault.png") });

      // Journey 3: Live Metro City AI Survive (#pursuitSurviveBtn)
      if (await page.locator("#stopChaseBtn").isVisible()) await page.click("#stopChaseBtn");
      await openCity();
      await page.evaluate(() => {
        window.cityBeforeSurviveTest = window.sim.world;
        window.cityActorsBeforeSurviveTest = [...window.sim.world.actors];
      });
      await page.waitForSelector("#pursuitSurviveBtn", { state: "visible", timeout: 10_000 });
      await page.click("#pursuitSurviveBtn");
      await page.waitForFunction(() => Boolean(window.sim.world?.pursuit?.survive), null, { timeout: 10_000 });

      await page.screenshot({ path: join(OUTPUT_DIR, "03a-city-ai-survive-encircled-start.png") });
      const citySurvive = await page.evaluate(async () => {
        const startTick = window.sim.world.tick;
        const deadline = performance.now() + 60_000;
        while (window.sim.world.tick - startTick < 540 && window.sim.world.pursuit?.phase === "running" &&
            !window.sim.world.pursuit.survive.brokenOut && performance.now() < deadline) {
          await new Promise(requestAnimationFrame);
        }
        const w = window.sim.world;
        const sv = w.pursuit?.survive ?? {};
        return {
          sameCityPreserved: w.environment === "metro" && w === window.cityBeforeSurviveTest,
          ambientRetained: window.cityActorsBeforeSurviveTest.every(actor => w.actors.includes(actor)),
          seed: sv.seed ?? null,
          initialEncirclers: sv.initialEncirclers ?? 0,
          brokenOut: Boolean(sv.brokenOut),
          maxDisplacementM: Number((sv.maxDisplacementM ?? 0).toFixed(1)),
          peakKmh: Number((sv.maxSpeedKmh ?? 0).toFixed(1)),
          tacticalMode: w.pursuit?.frozenDriver?.tacticalMode ?? null,
          pedestrianCollisions: w.pursuit?.metrics?.pedestrianCollisions ?? 0,
        };
      });
      console.log("City AI Survive", JSON.stringify(citySurvive));
      await page.screenshot({ path: join(OUTPUT_DIR, "03b-city-ai-survive-breakout.png") });

      // Journey 4: Live Lab AI Survive previews, then return to the same City.
      if (!(await page.locator("#labBtn").isVisible())) {
        await page.click("#cityTools > summary");
      }
      await page.waitForSelector("#labBtn", { state: "visible", timeout: 10_000 });
      await page.click("#labBtn");
      await page.waitForSelector("#labAiSurviveBtn", { state: "visible", timeout: 10_000 });
      await page.click("#labAiSurviveBtn");
      await page.waitForFunction(() => Boolean(window.sim.world?.pursuit?.survive), null, { timeout: 10_000 });
      const labSeedA = await page.evaluate(async () => {
        const startTick = window.sim.world.tick;
        const deadline = performance.now() + 30_000;
        while (window.sim.world.tick - startTick < 36 && window.sim.world.pursuit?.phase === "running" &&
            performance.now() < deadline) {
          await new Promise(requestAnimationFrame);
        }
        const sv = window.sim.world.pursuit?.survive ?? {};
        return {
          seed: sv.seed,
          anchorRoadId: sv.anchorRoadId,
          initialEncirclers: sv.initialEncirclers ?? 0,
          pedestrianCount: window.sim.world.actors.filter((a) => a.type === "pedestrian").length,
        };
      });
      await page.screenshot({ path: join(OUTPUT_DIR, "04a-lab-ai-survive-seedA.png") });

      await page.click("#labAiSurviveNextSeedBtn");
      await page.waitForFunction(
        (prevSeed) => Boolean(window.sim.world?.pursuit?.survive && window.sim.world.pursuit.survive.seed !== prevSeed),
        labSeedA.seed,
        { timeout: 10_000 },
      );
      const labSeedB = await page.evaluate(async () => {
        const startTick = window.sim.world.tick;
        const deadline = performance.now() + 28_000;
        while (window.sim.world.tick - startTick < 48 && window.sim.world.pursuit?.phase === "running" &&
            performance.now() < deadline) {
          await new Promise(requestAnimationFrame);
        }
        const w = window.sim.world;
        const sv = w.pursuit?.survive ?? {};
        const stageOptions = Array.from(document.querySelectorAll("#metroPpoStage option")).map((o) => o.value);
        return {
          seed: sv.seed,
          anchorRoadId: sv.anchorRoadId,
          initialEncirclers: sv.initialEncirclers ?? 0,
          maxDisplacementM: Number((sv.maxDisplacementM ?? 0).toFixed(1)),
          pedestrianCollisions: w.pursuit?.metrics?.pedestrianCollisions ?? 0,
          hasWorkerSurviveStage: stageOptions.includes("ai-survive"),
        };
      });
      await page.screenshot({ path: join(OUTPUT_DIR, "04b-lab-ai-survive-seedB.png") });
      await page.click("#labBtn");
      await page.getByRole("button", { name: "Return to city", exact: true }).waitFor();
      await page.click("#labBtn");
      const returnedToCity = await page.evaluate(() => window.sim.world === window.cityBeforeSurviveTest);

      const report = {
        cityChase, crazyLive, citySurvive,
        labAiSurvive: { seedA: labSeedA, seedB: labSeedB, distinctSeeds: labSeedA.seed !== labSeedB.seed, returnedToCity },
        consoleErrorCount: consoleErrors.length,
      };
      await writeFile(join(OUTPUT_DIR, "live-browser.json"), JSON.stringify(report, null, 2) + "\n", "utf8");
      assert.ok(cityChase.peakKmh >= 58, `Expected live City Chase peakKmh >= 58, got ${cityChase.peakKmh}`);
      assert.ok(cityChase.avgKmh >= 28, `Expected live City Chase avgKmh >= 28, got ${cityChase.avgKmh}`);
      assert.equal(cityChase.pedestrianCollisions, 0);

      assert.equal(crazyLive.crazyMode, "metro-crazy-v3");
      assert.ok(crazyLive.peakNearMoving >= 5, `Expected Crazy Mode live moving contenders >= 5, got ${crazyLive.peakNearMoving}`);
      assert.ok(crazyLive.launchedCurbCars >= 4);
      assert.equal(crazyLive.pedestrianCollisions, 0);

      assert.equal(citySurvive.sameCityPreserved, true);
      assert.equal(citySurvive.ambientRetained, true);
      assert.ok(citySurvive.initialEncirclers >= 8, `Expected >= 8 encirclers in City AI Survive, got ${citySurvive.initialEncirclers}`);
      assert.ok(citySurvive.maxDisplacementM >= 25, `Expected City AI Survive displacement >= 25 m, got ${citySurvive.maxDisplacementM}`);
      assert.equal(citySurvive.pedestrianCollisions, 0);

      assert.notEqual(labSeedA.seed, labSeedB.seed, "Expected Lab Next Seed to produce a distinct seed");
      assert.equal(returnedToCity, true);
      assert.ok(labSeedA.initialEncirclers >= 8 && labSeedB.initialEncirclers >= 8);
      assert.ok(labSeedB.maxDisplacementM >= 3, "The second seed must advance, not merely stage a screenshot");
      assert.ok(labSeedA.pedestrianCount >= 12, `Expected >= 12 random pedestrians in Lab AI Survive, got ${labSeedA.pedestrianCount}`);
      assert.equal(labSeedB.hasWorkerSurviveStage, true);
      assert.equal(labSeedB.pedestrianCollisions, 0);
      assert.deepEqual(consoleErrors, [], `Unexpected browser errors: ${consoleErrors.join(" | ")}`);

      report.ok = true;
      await writeFile(join(OUTPUT_DIR, "live-browser.json"), JSON.stringify(report, null, 2) + "\n", "utf8");
      console.log(JSON.stringify(report, null, 2));
    } finally {
      await browser.close();
    }
  } finally {
    serverProc.kill();
  }
}

const modeIdx = process.argv.indexOf("--mode");
const positionalMode = ["negative-control", "live-browser", "engine-suite"].find((m) =>
  process.argv.slice(2).includes(m),
);
const mode = modeIdx >= 0 ? process.argv[modeIdx + 1] : (positionalMode ?? "engine-suite");
if (mode === "negative-control") {
  await runNegativeControl();
} else if (mode === "live-browser") {
  await runLiveBrowser();
} else {
  await runEngineSuite();
}
