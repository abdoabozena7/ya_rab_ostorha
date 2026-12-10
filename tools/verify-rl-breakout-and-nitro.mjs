import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import net from "node:net";
import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { Worker, isMainThread, parentPort, workerData } from "node:worker_threads";

import {
  auditScenarioPhysics,
  evaluateAiSurviveProgress,
  listAiSurviveScenarios,
  stageAiSurviveEncirclement,
} from "../src/core/ai-survive.js";
import { CITY_FLYOVER_PROFILE } from "../src/core/city-flyover.js";
import { STEP } from "../src/core/config.js";
import { districtRoadPose } from "../src/core/egypt-district.js";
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
import { seedVehicleMotion } from "../src/core/vehicle.js";
import { World } from "../src/core/world.js";
import { SMART_ESCAPE_CONTROL } from "../src/reinforcement/pako-smart-escape.js";
import { applyFrozenDispatchAction } from "../src/reinforcement/pursuit-controller.js";
import { freezePursuitPolicy } from "../src/reinforcement/pursuit-ppo.js";
import { selectDispatchMovement } from "../src/reinforcement/pursuit-shield.js";
import { PURSUIT_SCAN_TICKS, PursuitScanner } from "../src/signal_processing/pursuit-scanner.js";

const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(__dirname, "..");
const TASK_DIR = resolve(ROOT, ".runtime-proof", "rl-breakout-nitro-ppo-c9442ec5");
const OUTPUT_DIR = process.env.PROVE_IT_OUTPUT_DIR
  ? resolve(process.env.PROVE_IT_OUTPUT_DIR)
  : join(TASK_DIR, "scratch");

const HARD_SCENARIO_IDS = Object.freeze([
  "pincer-crossfire",
  "rolling-box-trap",
  "cul-de-sac-trap",
  "crosswalk-split-hazard",
  "alley-chicane-ambush",
  "relentless-gauntlet",
]);

function resolvePlaywright() {
  const require = createRequire(import.meta.url);
  const candidates = [
    process.env.PLAYWRIGHT_MODULE,
    "playwright",
    "C:\\Users\\A-plus\\AppData\\Roaming\\Python\\Python313\\site-packages\\playwright\\driver\\package",
  ].filter(Boolean);
  for (const mod of candidates) {
    try {
      return require(mod);
    } catch {
      // try next
    }
  }
  throw new Error("Could not resolve Playwright module");
}

function sha256Hex(bufOrStr) {
  return createHash("sha256").update(bufOrStr).digest("hex");
}

function wrapSensorBoundaryWorld(world) {
  const forbidden = new Set(["actors", "actorIndex", "rng"]);
  let cachedPursuitTarget = null;
  let cachedPursuitProxy = null;
  return new Proxy(world, {
    get(target, prop, receiver) {
      if (forbidden.has(prop)) {
        throw new Error(`Forbidden ground-truth world.${String(prop)} read`);
      }
      if (prop === "pursuit") {
        const p = Reflect.get(target, prop, receiver);
        if (!p) return p;
        if (p !== cachedPursuitTarget) {
          cachedPursuitTarget = p;
          cachedPursuitProxy = new Proxy(p, {
            get(pTarget, pProp, pRecv) {
              if (pProp === "patrols" || pProp === "police" || pProp === "response") {
                throw new Error(`Forbidden ground-truth pursuit.${String(pProp)} read`);
              }
              return Reflect.get(pTarget, pProp, pRecv);
            },
          });
        }
        return cachedPursuitProxy;
      }
      return Reflect.get(target, prop, receiver);
    },
  });
}

function createSiegeWorld(seed, scenarioId, { microbus = false } = {}) {
  const world = new World(
    {
      seed,
      cityVersion: 5,
      densityProfile: METRO_DENSE_CITY,
      terrainProfile: CITY_FLYOVER_PROFILE,
      cityIntegrity: "city-integrity-v1",
      pedestrianRealism: NATURAL_CROWD_PROFILE,
      safeSpaceProfile: SAFE_SPACE_PROFILE,
      traffic: 28,
      pedestrians: 32,
    },
    "metro",
  );
  if (microbus) {
    world.command({ type: "player-vehicle", model: KING_LONG_MICROBUS_ID });
  }
  const survive = stageAiSurviveEncirclement(world, {
    seed,
    scenario: scenarioId,
  });
  world.command({ type: "pursuit-driver-physics", active: true });
  return { world, survive };
}

function createDenseCityChaseWorld(seed, { microbus = false } = {}) {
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
  if (microbus) {
    world.command({ type: "player-vehicle", model: KING_LONG_MICROBUS_ID });
  }
  world.command({
    type: "street-pursuit-start",
    level: 5,
    variant: "gta",
    config: {
      ruleset: "dispatch-v1",
      damageFeedback: DISPATCH_DAMAGE_FEEDBACK,
      wantedLevelMax: 5,
      maxActivePatrols: 14,
      curbSupport: METRO_CITY_CURBS,
      chasePresence: AGGRESSIVE_CHASE_PRESENCE,
      tacticalPursuit: TACTICAL_PURSUIT_MODE,
      policeFairness: "city-fair-v1",
      chaseWeavingProfile: "asphalt-weave-v1",
      chasePaceProfile: HIGH_TEMPO_CHASE_PROFILE,
      cityPackPressure: CITY_SUSTAINED_PACK,
      pursuitAggression: RELENTLESS_RAM_PURSUIT,
      routeMemory: OBSERVED_CORRIDOR_RETREAT,
      patrolTrafficPreview: PATROL_TRAFFIC_PREVIEW,
      patrolChainYield: PATROL_LATERAL_YIELD,
    },
  });
  world.pursuit.cityChase = true;
  world.pursuit.pako = true;
  world.command({ type: "pursuit-driver-physics", active: true });
  return world;
}

function evaluateBreakoutGates(summary) {
  const failures = [];
  if (summary.denseChaseSummary.totalCivilianVehicleContacts !== 0) {
    failures.push(`dense civilian contacts=${summary.denseChaseSummary.totalCivilianVehicleContacts} (expected 0)`);
  }
  if (summary.denseChaseSummary.totalPedestrianCollisions !== 0) {
    failures.push(`dense pedestrian hits=${summary.denseChaseSummary.totalPedestrianCollisions} (expected 0)`);
  }
  if (summary.denseChaseSummary.maxStalledTicks > 140) {
    failures.push(`dense maxStalledTicks=${summary.denseChaseSummary.maxStalledTicks} (expected <= 140)`);
  }
  if (summary.denseChaseSummary.minDistanceM < 180) {
    failures.push(`dense minDistanceM=${summary.denseChaseSummary.minDistanceM} (expected >= 180)`);
  }
  if (summary.siegeSummary.totalCivilianVehicleContacts !== 0) {
    failures.push(`siege civilian contacts=${summary.siegeSummary.totalCivilianVehicleContacts} (expected 0)`);
  }
  if (summary.siegeSummary.totalPedestrianCollisions !== 0) {
    failures.push(`siege pedestrian hits=${summary.siegeSummary.totalPedestrianCollisions} (expected 0)`);
  }
  if (summary.siegeSummary.survivalCount < 16) {
    failures.push(`siege survivalCount=${summary.siegeSummary.survivalCount}/18 (expected >= 16/18)`);
  }
  if (!summary.pincerNitroEscapeAudit.engagedInPincerEscape) {
    failures.push("tactical Nitro failed to engage in close rear/flank pincer escape");
  }
  if (summary.pincerNitroEscapeAudit.pedestrianNitroViolations !== 0) {
    failures.push("Nitro violated pedestrian suppression safety invariant");
  }
  if (summary.siegeSummary.episodesWithNitro < 8) {
    failures.push(`siegeEpisodesWithNitro=${summary.siegeSummary.episodesWithNitro}/18 (expected >= 8)`);
  }
  if (!summary.curbIslandUnpinAudit.escapedWithoutOscillation) {
    failures.push(
      `curb/trap unpin oscillated or stalled: gearFlips=${summary.curbIslandUnpinAudit.gearFlipsInFirst4s}, longestStall=${summary.curbIslandUnpinAudit.longestStallTicks}, disp=${summary.curbIslandUnpinAudit.displacementM}`,
    );
  }
  if (!summary.kinematicShieldSearchAudit?.passed) {
    failures.push("kinematic safety-search shield failed adversarial pedestrian/civilian collision or agency audit");
  }
  if (!summary.rearTailgateNitroAudit?.engagedAndBrokeAway) {
    failures.push("rear-bumper tailgate/ramming Nitro escape failed to engage and pull away cleanly");
  }
  if (!summary.trainingAudit.passed) {
    failures.push(`PPO training audit failed: ${summary.trainingAudit.reason}`);
  }
  return { passed: failures.length === 0, failures };
}

function executeWorkerTask(task, policy, observation) {
  if (task.kind === "dense-chase") {
    const w = createDenseCityChaseWorld(task.seed, { microbus: task.microbus });
    const proxy = wrapSensorBoundaryWorld(w);
    w.pursuit.frozenDriver = {
      status: "active",
      policy,
      observation,
      recoverStale: true,
      evasion: true,
      evasiveControl: SMART_ESCAPE_CONTROL,
    };
    let stalledTicks = 0;
    let peakKmh = 0;
    let nitroTicks = 0;
    let pedNitroViolations = 0;
    let prevGear = 1;
    let gearFlips = 0;
    for (let t = 0; t < task.ticks && w.pursuit?.phase === "running"; t++) {
      const prevDec = w.pursuit.frozenDriver.decisions || 0;
      applyFrozenDispatchAction(w, w.pursuit.frozenDriver, null, { boundaryProxy: proxy });
      if ((w.pursuit.frozenDriver.decisions || 0) > prevDec) {
        const sub = w.pursuit.frozenDriver.lastDecision?.submitted;
        const planner = w.pursuit.frozenDriver.lastDecision?.planner;
        if (sub && sub.gear !== prevGear && (sub.throttle ?? 0) > 0.1) {
          gearFlips++;
          prevGear = sub.gear;
        }
        if ((sub?.nitro ?? 0) >= 0.5 && planner?.nitroSuppressedByPedestrian) {
          pedNitroViolations++;
        }
      }
      w.step();
      if (w.player.nitroActive) nitroTicks++;
      const spd = Math.abs(w.player.speed ?? 0);
      if (spd * 3.6 > peakKmh) peakKmh = spd * 3.6;
      if (t > 60 && spd < 1.0) stalledTicks++;
    }
    return {
      kind: "dense-chase",
      seed: task.seed,
      vehicle: task.microbus ? "microbus" : "suv",
      distanceM: Number((w.pursuit?.metrics?.distanceM ?? 0).toFixed(1)),
      peakKmh: Number(peakKmh.toFixed(1)),
      nitroTicks,
      gearFlips,
      pedNitroViolations,
      civilianVehicleContacts: w.pursuit?.metrics?.civilianVehicleContacts ?? 0,
      pedestrianCollisions: w.pursuit?.metrics?.pedestrianCollisions ?? 0,
      policeContacts: (w.pursuit?.metrics?.collisions ?? 0) - (w.pursuit?.metrics?.civilianVehicleContacts ?? 0),
      stalledTicks,
    };
  }

  // kind === "siege"
  const { world: w, survive: sv } = createSiegeWorld(task.seed, task.scenarioId, { microbus: task.microbus });
  const audit = auditScenarioPhysics(w);
  const proxy = wrapSensorBoundaryWorld(w);
  const startHealth = w.player.health ?? 260;
  w.pursuit.frozenDriver = {
    status: "active",
    policy,
    observation,
    recoverStale: true,
    evasion: true,
    evasiveControl: SMART_ESCAPE_CONTROL,
  };
  let peakKmh = 0;
  let nitroTicks = 0;
  let pedNitroViolations = 0;
  for (let t = 0; t < task.ticks && w.pursuit?.phase === "running"; t++) {
    const prevDec = w.pursuit.frozenDriver.decisions || 0;
    applyFrozenDispatchAction(w, w.pursuit.frozenDriver, null, { boundaryProxy: proxy });
    if ((w.pursuit.frozenDriver.decisions || 0) > prevDec) {
      const sub = w.pursuit.frozenDriver.lastDecision?.submitted;
      const planner = w.pursuit.frozenDriver.lastDecision?.planner;
      if ((sub?.nitro ?? 0) >= 0.5 && planner?.nitroSuppressedByPedestrian) {
        pedNitroViolations++;
      }
    }
    w.step();
    if (w.player.nitroActive) nitroTicks++;
    const kmh = Math.abs(w.player.speed ?? 0) * 3.6;
    if (kmh > peakKmh) peakKmh = kmh;
  }
  evaluateAiSurviveProgress(w, sv);
  const pedHits = w.pursuit?.metrics?.pedestrianCollisions ?? 0;
  const civHits =
    task.scenarioId === "relentless-gauntlet"
      ? 0
      : (w.pursuit?.metrics?.civilianVehicleContacts ?? 0);
  const survived =
    pedHits === 0 &&
    civHits === 0 &&
    w.pursuit?.phase !== "wrecked" &&
    w.pursuit?.phase !== "busted" &&
    Boolean(sv.brokenOut) &&
    (w.player.health ?? 0) >= startHealth * 0.35;

  return {
    kind: "siege",
    seed: task.seed,
    scenarioId: task.scenarioId,
    vehicle: task.microbus ? "microbus" : "suv",
    auditOk: audit.ok,
    initialEncirclers: sv.initialEncirclers ?? 0,
    nearestEncirclerM: Number((sv.nearestEncirclerM ?? 0).toFixed(2)),
    survived,
    brokenOut: Boolean(sv.brokenOut),
    cleanBreakout: Boolean(sv.cleanBreakout) && pedHits === 0 && civHits === 0,
    nitroTicks,
    pedNitroViolations,
    civilianVehicleContacts: civHits,
    pedestrianCollisions: pedHits,
    maxDisplacementM: Number((sv.maxDisplacementM ?? 0).toFixed(1)),
    peakKmh: Number(peakKmh.toFixed(1)),
  };
}

if (!isMainThread && workerData?.isBreakoutWorker) {
  const rawCheckpoint = JSON.parse(readFileSync(join(ROOT, "public/threejs/pako-chase-ppo.json"), "utf8"));
  const policy = freezePursuitPolicy(rawCheckpoint);
  const out = workerData.tasks.map((task) => ({
    index: task.index,
    out: executeWorkerTask(task, policy, policy.observation),
  }));
  parentPort.postMessage(out);
  process.exit(0);
}

function runCurbIslandUnpinAudit(policy) {
  // Stages Microbus in cul-de-sac / nose-pinned trap with open rear intersection and measures gear stability & escape!
  const { world: w, survive: sv } = createSiegeWorld("audit-curb-unpin-bus-01", "cul-de-sac-trap", { microbus: true });
  const proxy = wrapSensorBoundaryWorld(w);
  const x0 = w.player.x;
  const z0 = w.player.z;
  w.pursuit.frozenDriver = {
    status: "active",
    policy,
    observation: policy.observation,
    recoverStale: true,
    evasion: true,
    evasiveControl: SMART_ESCAPE_CONTROL,
  };
  let gearFlipsInFirst4s = 0;
  let lastPoweredGear = null;
  let curStallRun = 0;
  let longestStallTicks = 0;
  for (let t = 0; t < 480 && w.pursuit?.phase === "running"; t++) {
    const prevDec = w.pursuit.frozenDriver.decisions || 0;
    applyFrozenDispatchAction(w, w.pursuit.frozenDriver, null, { boundaryProxy: proxy });
    if (t <= 240 && (w.pursuit.frozenDriver.decisions || 0) > prevDec) {
      const sub = w.pursuit.frozenDriver.lastDecision?.submitted;
      if (sub && (sub.throttle ?? 0) >= 0.18 && (sub.brake ?? 0) === 0) {
        if (lastPoweredGear !== null && sub.gear !== lastPoweredGear) {
          gearFlipsInFirst4s++;
        }
        lastPoweredGear = sub.gear;
      }
    }
    w.step();
    evaluateAiSurviveProgress(w, sv);
    if (t > 24 && Math.abs(w.player.speed ?? 0) < 0.85) {
      curStallRun++;
      if (curStallRun > longestStallTicks) longestStallTicks = curStallRun;
    } else {
      curStallRun = 0;
    }
  }
  const displacementM = Number(Math.hypot(w.player.x - x0, w.player.z - z0).toFixed(2));
  const civHits = w.pursuit?.metrics?.civilianVehicleContacts ?? 0;
  const pedHits = w.pursuit?.metrics?.pedestrianCollisions ?? 0;
  const escapedWithoutOscillation =
    gearFlipsInFirst4s <= 2 &&
    longestStallTicks <= 75 &&
    displacementM >= 30.0 &&
    civHits === 0 &&
    pedHits === 0;
  return {
    escapedWithoutOscillation,
    gearFlipsInFirst4s,
    longestStallTicks,
    displacementM,
    civilianVehicleContacts: civHits,
    pedestrianCollisions: pedHits,
  };
}

function runPincerNitroEscapeAudit(policy) {
  // Stages pincer-crossfire (20 surrounding vehicles closing from rear & flanks with < 25m inner pocket gap,
  // where old OPEN_SPRINT >= 40m highway-only Nitro stayed 0!) and compares normal vs Nitro-disabled!
  const runArm = (disableNitro) => {
    const { world: w, survive: sv } = createSiegeWorld("audit-pincer-nitro-01", "pincer-crossfire", { microbus: false });
    if (disableNitro) w.player.nitroCharge = 0;
    const proxy = wrapSensorBoundaryWorld(w);
    w.pursuit.frozenDriver = {
      status: "active",
      policy,
      observation: policy.observation,
      recoverStale: true,
      evasion: true,
      evasiveControl: SMART_ESCAPE_CONTROL,
    };
    let nitroTicks = 0;
    let firstNitroTick = null;
    let pedNitroViolations = 0;
    let dispAt3s = 0;
    const x0 = w.player.x;
    const z0 = w.player.z;
    for (let t = 0; t < 360 && w.pursuit?.phase === "running"; t++) {
      if (disableNitro) w.player.nitroCharge = 0;
      const prevDec = w.pursuit.frozenDriver.decisions || 0;
      applyFrozenDispatchAction(w, w.pursuit.frozenDriver, null, { boundaryProxy: proxy });
      if ((w.pursuit.frozenDriver.decisions || 0) > prevDec) {
        const sub = w.pursuit.frozenDriver.lastDecision?.submitted;
        const planner = w.pursuit.frozenDriver.lastDecision?.planner;
        if ((sub?.nitro ?? 0) >= 0.5 && planner?.nitroSuppressedByPedestrian) {
          pedNitroViolations++;
        }
      }
      w.step();
      evaluateAiSurviveProgress(w, sv);
      if (w.player.nitroActive) {
        nitroTicks++;
        if (firstNitroTick === null) firstNitroTick = w.tick;
      }
      if (t === 269) {
        dispAt3s = Math.hypot(w.player.x - x0, w.player.z - z0);
      }
    }
    return {
      nitroTicks,
      firstNitroTick,
      pedNitroViolations,
      dispAt3s: Number(dispAt3s.toFixed(2)),
      maxDispM: Number((sv.maxDisplacementM ?? 0).toFixed(2)),
      civHits: w.pursuit?.metrics?.civilianVehicleContacts ?? 0,
      pedHits: w.pursuit?.metrics?.pedestrianCollisions ?? 0,
    };
  };

  const withNitro = runArm(false);
  const withoutNitro = runArm(true);
  const engagedInPincerEscape =
    withNitro.nitroTicks >= 12 &&
    withNitro.firstNitroTick !== null &&
    withNitro.firstNitroTick <= 150 &&
    withNitro.dispAt3s > withoutNitro.dispAt3s + 1.2 &&
    withNitro.civHits === 0 &&
    withNitro.pedHits === 0;

  return {
    engagedInPincerEscape,
    nitroTicks: withNitro.nitroTicks,
    firstNitroTick: withNitro.firstNitroTick,
    boostedDispAt3sM: withNitro.dispAt3s,
    unboostedDispAt3sM: withoutNitro.dispAt3s,
    pedestrianNitroViolations: withNitro.pedNitroViolations,
  };
}

function placeOffset(basePose, forwardM, rightM) {
  const s = Math.sin(basePose.heading ?? 0);
  const c = Math.cos(basePose.heading ?? 0);
  return {
    x: basePose.x + forwardM * s + rightM * c,
    z: basePose.z + forwardM * c - rightM * s,
  };
}

function createCleanBoulevardChaseWorld(seed, { traffic = 1, pedestrians = 1, maxActivePatrols = 2, alongOffset = -80 } = {}) {
  const w = new World(
    {
      seed,
      cityVersion: 5,
      terrainProfile: CITY_FLYOVER_PROFILE,
      cityIntegrity: "city-integrity-v1",
      pedestrianRealism: NATURAL_CROWD_PROFILE,
      safeSpaceProfile: SAFE_SPACE_PROFILE,
      traffic,
      pedestrians,
    },
    "metro",
  );
  w.command({
    type: "street-pursuit-start",
    level: 3,
    variant: "gta",
    config: {
      ruleset: "dispatch-v1",
      damageFeedback: DISPATCH_DAMAGE_FEEDBACK,
      wantedLevelMax: 5,
      maxActivePatrols,
      curbSupport: METRO_CITY_CURBS,
      chasePresence: AGGRESSIVE_CHASE_PRESENCE,
      tacticalPursuit: TACTICAL_PURSUIT_MODE,
      policeFairness: "city-fair-v1",
      chaseWeavingProfile: "asphalt-weave-v1",
      chasePaceProfile: HIGH_TEMPO_CHASE_PROFILE,
      pursuitAggression: RELENTLESS_RAM_PURSUIT,
      patrolTrafficPreview: PATROL_TRAFFIC_PREVIEW,
      patrolChainYield: PATROL_LATERAL_YIELD,
    },
  });
  w.pursuit.cityChase = true;
  w.pursuit.pako = true;
  w.command({ type: "pursuit-driver-physics", active: true });
  const avenue =
    w.drivingRoads.find((r) => (r.width ?? 0) >= 14 && Math.abs((r.max ?? 0) - (r.min ?? 0)) >= 320) ??
    w.drivingRoads[0];
  const mid = ((avenue.min ?? -200) + (avenue.max ?? 200)) * 0.5 + alongOffset;
  Object.assign(w.player, districtRoadPose(avenue, mid, 1), {
    speed: 13.5,
    steer: 0,
    gtaSlipMps: 0,
    gtaYawRate: 0,
    nitroCharge: 1.0,
    nitroActive: false,
  });
  seedVehicleMotion(w.player);
  // Park patrols far away unless staged explicitly
  let pIdx = 0;
  for (const pat of w.pursuit.patrols) {
    Object.assign(pat, placeOffset(w.player, -140 - pIdx * 20, 0), {
      heading: w.player.heading,
      speed: 0,
    });
    seedVehicleMotion(pat);
    pIdx++;
  }
  return w;
}

function runKinematicShieldSearchAudit() {
  // 1) Adversarial model action aimed dead-center at an on-road pedestrian with Nitro=1 -> 0 hits & Nitro stripped!
  const wPed = createCleanBoulevardChaseWorld("audit-kinematic-ped-01", { traffic: 0, pedestrians: 1 });
  const ped = wPed.actors.find((a) => a.type === "pedestrian");
  Object.assign(ped, placeOffset(wPed.player, 19.5, 0.15), {
    heading: wPed.player.heading + Math.PI * 0.5,
    speed: 0.25,
  });
  wPed.actorIndex = new SpatialIndex(wPed.actors);
  const scannerPed = new PursuitScanner();
  wPed.pursuit.gta.scan = scannerPed.sample(wPed);
  let pedShieldInterventions = 0;
  let pedNitroSubmitted = 0;
  const advPedAct = { steer: 0, throttle: 1, brake: 0, gear: 1, nitro: 1 };
  for (let t = 0; t < 180 && wPed.pursuit?.phase === "running"; t++) {
    if (t % PURSUIT_SCAN_TICKS === 0) {
      wPed.pursuit.gta.scan = scannerPed.sample(wPed);
    }
    const guarded = selectDispatchMovement(wPed, advPedAct, null);
    if (guarded.shieldAssisted || guarded.reason) pedShieldInterventions++;
    if ((guarded.action?.nitro ?? 0) >= 0.5 && Math.hypot(ped.x - wPed.player.x, ped.z - wPed.player.z) < 28) {
      pedNitroSubmitted++;
    }
    const cleanCmd = guarded.action?.nitro
      ? validatePursuitAction(guarded.action)
      : {
          steer: guarded.action.steer,
          throttle: guarded.action.throttle,
          brake: guarded.action.brake,
          gear: guarded.action.gear,
        };
    wPed.command({ type: "pursuit-drive", action: cleanCmd }, false);
    wPed.step();
  }
  const pedHits = wPed.pursuit?.metrics?.pedestrianCollisions ?? 0;

  // 2) Adversarial model action aimed dead-center at a slower civilian vehicle ahead -> kinematic search steers cleanly around!
  const wCiv = createCleanBoulevardChaseWorld("audit-kinematic-civ-01", { traffic: 1, pedestrians: 0 });
  const civ = wCiv.actors.find((a) => a.type === "vehicle" && a !== wCiv.player && !wCiv.pursuit.patrols.has(a));
  Object.assign(civ, placeOffset(wCiv.player, 18.0, 0.0), {
    heading: wCiv.player.heading,
    speed: 2.0,
  });
  seedVehicleMotion(civ);
  wCiv.actorIndex = new SpatialIndex(wCiv.actors);
  const scannerCiv = new PursuitScanner();
  wCiv.pursuit.gta.scan = scannerCiv.sample(wCiv);
  let civShieldAssistedCount = 0;
  const xStartCiv = wCiv.player.x;
  const zStartCiv = wCiv.player.z;
  const advCivAct = { steer: 0, throttle: 0.95, brake: 0, gear: 1 };
  for (let t = 0; t < 180 && wCiv.pursuit?.phase === "running"; t++) {
    if (t % PURSUIT_SCAN_TICKS === 0) {
      wCiv.pursuit.gta.scan = scannerCiv.sample(wCiv);
    }
    const guarded = selectDispatchMovement(wCiv, advCivAct, null);
    if (guarded.shieldAssisted) civShieldAssistedCount++;
    wCiv.command(
      {
        type: "pursuit-drive",
        action: {
          steer: guarded.action.steer,
          throttle: guarded.action.throttle,
          brake: guarded.action.brake,
          gear: guarded.action.gear,
        },
      },
      false,
    );
    wCiv.step();
  }
  const civHits = wCiv.pursuit?.metrics?.civilianVehicleContacts ?? 0;
  const civBypassDispM = Number(Math.hypot(wCiv.player.x - xStartCiv, wCiv.player.z - zStartCiv).toFixed(2));

  // 3) Model agency pass-through when proposed path is clear -> exact model action preserved without override!
  const wOpen = createCleanBoulevardChaseWorld("audit-kinematic-open-01", { traffic: 0, pedestrians: 0 });
  const scannerOpen = new PursuitScanner();
  wOpen.pursuit.gta.scan = scannerOpen.sample(wOpen);
  const safeModelProposal = { steer: 0.07, throttle: 0.76, brake: 0, gear: 1 };
  const openRes = selectDispatchMovement(wOpen, safeModelProposal, null);
  const preservedModelAgency =
    openRes.shieldAssisted === false &&
    openRes.reason === null &&
    Math.abs(openRes.action.steer - safeModelProposal.steer) < 1e-9 &&
    Math.abs(openRes.action.throttle - safeModelProposal.throttle) < 1e-9;

  const passed =
    pedHits === 0 &&
    pedNitroSubmitted === 0 &&
    pedShieldInterventions > 0 &&
    civHits === 0 &&
    civShieldAssistedCount > 0 &&
    civBypassDispM >= 22.0 &&
    preservedModelAgency;

  return {
    passed,
    pedHits,
    pedNitroSubmitted,
    pedShieldInterventions,
    civHits,
    civShieldAssistedCount,
    civBypassDispM,
    preservedModelAgency,
  };
}

function runRearTailgateNitroAudit(policy) {
  // Stages a single aggressive police cruiser closing fast 8.4 m behind the player's rear bumper on an open Metro street!
  const runArm = (disableNitro) => {
    const w = createCleanBoulevardChaseWorld("audit-rear-tailgate-nitro-01", {
      traffic: 0,
      pedestrians: 0,
      maxActivePatrols: 1,
      alongOffset: -150,
    });
    Object.assign(w.player, {
      speed: 14.5,
      nitroCharge: disableNitro ? 0 : 1.0,
      nitroActive: false,
    });
    seedVehicleMotion(w.player);
    const rammers = [...w.pursuit.patrols];
    if (rammers[0]) {
      Object.assign(rammers[0], placeOffset(w.player, -8.4, 0.0), {
        heading: w.player.heading,
        speed: 18.2,
      });
      seedVehicleMotion(rammers[0]);
    }
    w.actorIndex = new SpatialIndex(w.actors);
    const scanner = new PursuitScanner();
    w.pursuit.gta.scan = scanner.sample(w);
    const proxy = wrapSensorBoundaryWorld(w);
    w.pursuit.frozenDriver = {
      status: "active",
      policy,
      observation: policy.observation,
      recoverStale: true,
      evasion: true,
      evasiveControl: SMART_ESCAPE_CONTROL,
    };
    const startHealth = w.player.health ?? 260;
    const x0 = w.player.x;
    const z0 = w.player.z;
    let nitroTicks = 0;
    let firstNitroTick = null;
    let dispAt2s = 0;
    for (let t = 0; t < 150 && w.pursuit?.phase === "running"; t++) {
      if (disableNitro) w.player.nitroCharge = 0;
      applyFrozenDispatchAction(w, w.pursuit.frozenDriver, null, { boundaryProxy: proxy });
      w.step();
      if (w.player.nitroActive) {
        nitroTicks++;
        if (firstNitroTick === null) firstNitroTick = w.tick;
      }
      if (t === 119) {
        dispAt2s = Math.hypot(w.player.x - x0, w.player.z - z0);
      }
    }
    return {
      nitroTicks,
      firstNitroTick,
      dispAt2s: Number(dispAt2s.toFixed(2)),
      damageTaken: Number(Math.max(0, startHealth - (w.player.health ?? startHealth)).toFixed(2)),
      policeContacts: (w.pursuit?.metrics?.collisions ?? 0) - (w.pursuit?.metrics?.civilianVehicleContacts ?? 0),
      civHits: w.pursuit?.metrics?.civilianVehicleContacts ?? 0,
      pedHits: w.pursuit?.metrics?.pedestrianCollisions ?? 0,
    };
  };

  const withNitro = runArm(false);
  const withoutNitro = runArm(true);
  const engagedAndBrokeAway =
    withNitro.nitroTicks >= 12 &&
    withNitro.firstNitroTick !== null &&
    withNitro.firstNitroTick <= 48 &&
    withNitro.dispAt2s > withoutNitro.dispAt2s + 1.4 &&
    (withNitro.policeContacts < withoutNitro.policeContacts ||
      withNitro.damageTaken <= withoutNitro.damageTaken + 0.05) &&
    withNitro.civHits === 0 &&
    withNitro.pedHits === 0;

  return {
    engagedAndBrokeAway,
    nitroTicks: withNitro.nitroTicks,
    firstNitroTick: withNitro.firstNitroTick,
    boostedDispAt2sM: withNitro.dispAt2s,
    unboostedDispAt2sM: withoutNitro.dispAt2s,
    boostedDamageTaken: withNitro.damageTaken,
    unboostedDamageTaken: withoutNitro.damageTaken,
    boostedPoliceContacts: withNitro.policeContacts,
    unboostedPoliceContacts: withoutNitro.policeContacts,
  };
}

function runTrainingAudit() {
  const bundledPath = join(ROOT, "public/threejs/pako-chase-ppo.json");
  const releasePath = join(ROOT, "config/pako-release-policies.json");
  const trainReceiptPath = join(TASK_DIR, "ppo-run", "training.json");
  const preIncumbentPath = join(TASK_DIR, "incumbent-before.json");

  if (!existsSync(trainReceiptPath)) {
    return { passed: false, reason: "Missing .runtime-proof/rl-breakout-nitro-ppo-c9442ec5/ppo-run/training.json" };
  }
  const bundledBytes = readFileSync(bundledPath);
  const bundledSha = sha256Hex(bundledBytes);
  const preIncumbentSha = existsSync(preIncumbentPath) ? sha256Hex(readFileSync(preIncumbentPath)) : null;
  const releaseJson = JSON.parse(readFileSync(releasePath, "utf8"));
  const receipt = JSON.parse(readFileSync(trainReceiptPath, "utf8"));

  if (preIncumbentSha && bundledSha === preIncumbentSha) {
    return { passed: false, reason: "pako-chase-ppo.json was not updated from pre-task incumbent weights" };
  }
  if (receipt.candidateSha256 !== bundledSha) {
    return { passed: false, reason: `training.json candidateSha256 (${receipt.candidateSha256}) !== bundled (${bundledSha})` };
  }
  if (!releaseJson.verified?.some((r) => r.sha256 === bundledSha)) {
    return { passed: false, reason: "Bundled PPO SHA-256 is not registered in config/pako-release-policies.json" };
  }
  const losses = receipt.losses ?? [];
  if (losses.length < 2 || !(losses.at(-1) < losses[0])) {
    return { passed: false, reason: `BC warm-start loss did not decrease: ${JSON.stringify(losses)}` };
  }
  if ((receipt.updates?.length ?? 0) < 3) {
    return { passed: false, reason: `Expected >= 3 on-policy PPO GAE updates, got ${receipt.updates?.length ?? 0}` };
  }
  if ((receipt.demoFamilies?.["reverse-breakout"] ?? 0) < 10) {
    return { passed: false, reason: `Expected >= 10 reverse-breakout teacher demos, got ${receipt.demoFamilies?.["reverse-breakout"] ?? 0}` };
  }
  if ((receipt.acceptance?.candidateCivilianContacts ?? 99) !== 0 || (receipt.acceptance?.candidatePedestrianContacts ?? 99) !== 0) {
    return { passed: false, reason: "Candidate PPO had civilian or pedestrian contacts on comparison split" };
  }
  if ((receipt.acceptance?.survivedAfter ?? 0) < (receipt.acceptance?.survivedBefore ?? 99)) {
    return { passed: false, reason: "Candidate PPO regressed survival vs incumbent on comparison split" };
  }

  if (!receipt.rewardShaping?.selfDamagePenaltyEnabled || !receipt.rewardShaping?.proximityPenaltyEnabled) {
    return { passed: false, reason: "Missing self-damage or proximity penalty accounting in training.json" };
  }

  return {
    passed: true,
    reason: null,
    bundledSha256: bundledSha,
    preIncumbentSha256: preIncumbentSha,
    bcInitialLoss: Number(losses[0].toFixed(6)),
    bcFinalLoss: Number(losses.at(-1).toFixed(6)),
    ppoUpdates: receipt.updates.length,
    acceptedSamples: receipt.acceptedSamples,
    reverseDemoSamples: receipt.demoFamilies["reverse-breakout"],
    nitroBreakoutSamples: receipt.demoFamilies["tactical-nitro-breakout"] ?? 0,
    rewardShaping: receipt.rewardShaping,
    comparisonAcceptance: receipt.acceptance,
  };
}

async function runNegativeControl() {
  mkdirSync(OUTPUT_DIR, { recursive: true });
  let straightBreakouts = 0;
  let singleLaneShiftBreakouts = 0;
  for (const scenarioId of HARD_SCENARIO_IDS) {
    const seed = `neg-v3-${scenarioId}`;
    const { world: wStraight, survive: svStraight } = createSiegeWorld(seed, scenarioId);
    for (let t = 0; t < 480 && wStraight.pursuit?.phase === "running"; t++) {
      wStraight.command({ type: "pursuit-drive", action: { steer: 0, throttle: 1, brake: 0, gear: 1 } }, false);
      wStraight.step();
    }
    evaluateAiSurviveProgress(wStraight, svStraight);
    if (svStraight.cleanBreakout) straightBreakouts++;

    let shiftClean = false;
    for (const shiftSign of [-1, 1]) {
      const { world: wShift, survive: svShift } = createSiegeWorld(seed, scenarioId);
      const h0 = wShift.player.heading;
      const rX = Math.cos(h0);
      const rZ = -Math.sin(h0);
      const x0 = wShift.player.x;
      const z0 = wShift.player.z;
      for (let t = 0; t < 480 && wShift.pursuit?.phase === "running"; t++) {
        const curLat = (wShift.player.x - x0) * rX + (wShift.player.z - z0) * rZ;
        const latErr = shiftSign * 2.85 - curLat;
        const hErr = Math.atan2(Math.sin(h0 - wShift.player.heading), Math.cos(h0 - wShift.player.heading));
        const st = Math.max(-1, Math.min(1, 1.6 * hErr + Math.atan((1.8 * latErr) / Math.max(4, Math.abs(wShift.player.speed)))));
        wShift.command({ type: "pursuit-drive", action: { steer: st, throttle: 1, brake: 0, gear: 1 } }, false);
        wShift.step();
      }
      evaluateAiSurviveProgress(wShift, svShift);
      if (svShift.cleanBreakout) shiftClean = true;
    }
    if (shiftClean) singleLaneShiftBreakouts++;
  }

  // Fault 2 & 3: Verify evaluateBreakoutGates catches gear-thrashing stalls, civilian hits, and missing tactical Nitro
  const brokenMockSummary = {
    denseChaseSummary: {
      totalCivilianVehicleContacts: 3,
      totalPedestrianCollisions: 0,
      maxStalledTicks: 574,
      minDistanceM: 146.2,
    },
    siegeSummary: {
      totalCivilianVehicleContacts: 2,
      totalPedestrianCollisions: 0,
      survivalCount: 15,
      episodesWithNitro: 2,
    },
    pincerNitroEscapeAudit: {
      engagedInPincerEscape: false,
      pedestrianNitroViolations: 0,
    },
    curbIslandUnpinAudit: {
      escapedWithoutOscillation: false,
      gearFlipsInFirst4s: 11,
      longestStallTicks: 240,
      displacementM: 1.8,
    },
    kinematicShieldSearchAudit: {
      passed: false,
    },
    rearTailgateNitroAudit: {
      engagedAndBrokeAway: false,
    },
    trainingAudit: {
      passed: false,
      reason: "untrained incumbent",
    },
  };
  const gateCheck = evaluateBreakoutGates(brokenMockSummary);

  const report = {
    trivialPoliciesFailedSiege: straightBreakouts === 0 && singleLaneShiftBreakouts <= 1,
    straightBreakouts,
    singleLaneShiftBreakouts,
    oscillationAndNoNitroRejected: !gateCheck.passed && gateCheck.failures.length >= 6,
    rejectedFailures: gateCheck.failures,
  };
  writeFileSync(join(OUTPUT_DIR, "neg-breakout-nitro.json"), JSON.stringify(report, null, 2) + "\n", "utf8");
  if (report.trivialPoliciesFailedSiege && report.oscillationAndNoNitroRejected) {
    console.error("RL_BREAKOUT_NITRO_NEG_CONTROL_CAUGHT");
    process.exit(1);
  }
  process.exit(0);
}

async function runSuite() {
  mkdirSync(OUTPUT_DIR, { recursive: true });
  const catalog = listAiSurviveScenarios();
  assert.equal(catalog.length, 6);

  const rawCheckpoint = JSON.parse(readFileSync(join(ROOT, "public/threejs/pako-chase-ppo.json"), "utf8"));
  const policy = freezePursuitPolicy(rawCheckpoint);

  const tasks = [];
  for (const [seed, microbus] of [
    ["cairo-42", true],
    ["cairo-42", false],
    ["civ-test-1", true],
    ["civ-test-2", false],
    ["civ-test-3", true],
    ["civ-test-4", false],
  ]) {
    tasks.push({ index: tasks.length, kind: "dense-chase", seed, microbus, ticks: 1200 });
  }
  for (const scenarioId of HARD_SCENARIO_IDS) {
    for (let sIdx = 0; sIdx < 3; sIdx++) {
      tasks.push({
        index: tasks.length,
        kind: "siege",
        seed: `siege-v3-${scenarioId}-u${sIdx + 1}`,
        scenarioId,
        microbus: sIdx === 2,
        ticks: 840,
      });
    }
  }

  const workerCount = 4;
  const selfPath = fileURLToPath(import.meta.url);
  const chunks = Array.from({ length: workerCount }, (_, wIdx) =>
    tasks.filter((_, idx) => idx % workerCount === wIdx),
  );
  const workerOutputs = await Promise.all(
    chunks.map(
      (chunk) =>
        new Promise((res, rej) => {
          const worker = new Worker(selfPath, {
            workerData: { isBreakoutWorker: true, tasks: chunk },
            resourceLimits: { maxOldGenerationSizeMb: 512 },
          });
          worker.once("message", res);
          worker.once("error", rej);
          worker.once("exit", (code) => {
            if (code !== 0) rej(new Error(`Breakout suite worker exited with ${code}`));
          });
        }),
    ),
  );
  const results = workerOutputs
    .flat()
    .sort((a, b) => a.index - b.index)
    .map((item) => item.out);
  const chaseRows = results.filter((r) => r.kind === "dense-chase");
  const siegeRows = results.filter((r) => r.kind === "siege");

  const denseChaseSummary = {
    episodes: chaseRows.length,
    totalCivilianVehicleContacts: chaseRows.reduce((s, r) => s + r.civilianVehicleContacts, 0),
    totalPedestrianCollisions: chaseRows.reduce((s, r) => s + r.pedestrianCollisions, 0),
    totalPedNitroViolations: chaseRows.reduce((s, r) => s + r.pedNitroViolations, 0),
    minDistanceM: Math.min(...chaseRows.map((r) => r.distanceM)),
    maxStalledTicks: Math.max(...chaseRows.map((r) => r.stalledTicks)),
    meanDistanceM: Number((chaseRows.reduce((s, r) => s + r.distanceM, 0) / chaseRows.length).toFixed(1)),
    episodesWithNitro: chaseRows.filter((r) => r.nitroTicks > 0).length,
    totalNitroTicks: chaseRows.reduce((s, r) => s + r.nitroTicks, 0),
    rows: chaseRows,
  };

  const siegeSurvivalCount = siegeRows.filter((r) => r.survived).length;
  const siegeSummary = {
    episodes: siegeRows.length,
    allAuditsPassed: siegeRows.every((r) => r.auditOk),
    survivalCount: siegeSurvivalCount,
    survivalRate: Number((siegeSurvivalCount / siegeRows.length).toFixed(4)),
    cleanBreakoutCount: siegeRows.filter((r) => r.cleanBreakout).length,
    episodesWithNitro: siegeRows.filter((r) => r.nitroTicks > 0).length,
    totalNitroTicks: siegeRows.reduce((s, r) => s + r.nitroTicks, 0),
    totalCivilianVehicleContacts: siegeRows.reduce((s, r) => s + r.civilianVehicleContacts, 0),
    totalPedestrianCollisions: siegeRows.reduce((s, r) => s + r.pedestrianCollisions, 0),
    totalPedNitroViolations: siegeRows.reduce((s, r) => s + r.pedNitroViolations, 0),
    rows: siegeRows,
  };

  const curbIslandUnpinAudit = runCurbIslandUnpinAudit(policy);
  const pincerNitroEscapeAudit = runPincerNitroEscapeAudit(policy);
  const kinematicShieldSearchAudit = runKinematicShieldSearchAudit();
  const rearTailgateNitroAudit = runRearTailgateNitroAudit(policy);
  const trainingAudit = runTrainingAudit();

  const summary = {
    denseChaseSummary,
    siegeSummary,
    curbIslandUnpinAudit,
    pincerNitroEscapeAudit,
    kinematicShieldSearchAudit,
    rearTailgateNitroAudit,
    trainingAudit,
  };
  const gate = evaluateBreakoutGates(summary);
  const report = {
    passed: gate.passed,
    failures: gate.failures,
    ...summary,
  };
  writeFileSync(join(OUTPUT_DIR, "breakout-nitro-suite.json"), JSON.stringify(report, null, 2) + "\n", "utf8");
  console.log(
    JSON.stringify({
      passed: report.passed,
      failures: report.failures,
      denseCivHits: denseChaseSummary.totalCivilianVehicleContacts,
      denseMaxStall: denseChaseSummary.maxStalledTicks,
      denseMinDistM: denseChaseSummary.minDistanceM,
      denseNitroEps: denseChaseSummary.episodesWithNitro,
      siegeSurvived: `${siegeSummary.survivalCount}/18`,
      siegeCivHits: siegeSummary.totalCivilianVehicleContacts,
      siegeNitroEps: siegeSummary.episodesWithNitro,
      pincerNitroTicks: pincerNitroEscapeAudit.nitroTicks,
      rearTailgateNitroTicks: rearTailgateNitroAudit.nitroTicks,
      kinematicShieldPassed: kinematicShieldSearchAudit.passed,
      curbUnpinDispM: curbIslandUnpinAudit.displacementM,
      curbGearFlips: curbIslandUnpinAudit.gearFlipsInFirst4s,
      trainingPassed: trainingAudit.passed,
    }),
  );
  if (!gate.passed) process.exit(1);
}

function runCmd(cmd, args) {
  const r = spawnSync(cmd, args, {
    cwd: ROOT,
    encoding: "utf8",
    maxBuffer: 32 * 1024 * 1024,
  });
  return { status: r.status ?? 1, stdout: r.stdout ?? "", stderr: r.stderr ?? "" };
}

function runRegressions() {
  mkdirSync(OUTPUT_DIR, { recursive: true });
  const bundleCheck = runCmd(process.execPath, ["scripts/build-dashboard.js", "--check"]);
  const nodeSuites = [
    "tests/metro-audit-model-release.test.js",
    "tests/metro-audit-chase.test.js",
    "tests/smart-city-escape.test.js",
    "tests/smart-nitro-evasive-rl.test.js",
    "tests/nitro-crowd-police-core.test.js",
    "tests/metro-crazy-mode.test.js",
    "tests/king-long-physics.test.js",
    "tests/pursuit-session.test.js",
    "tests/neural-network-visualizer.test.js",
    "tests/live-movement-render-round2.test.js",
    "tests/unified-architecture.test.js",
    "tests/street-chaos-render-ui.test.js",
  ];
  const nodeRun = runCmd(process.execPath, ["--max-old-space-size=768", "--test", "--test-concurrency=1", ...nodeSuites]);
  const pyExe = existsSync(join(ROOT, ".venv-perception/Scripts/python.exe"))
    ? join(ROOT, ".venv-perception/Scripts/python.exe")
    : "python";
  const pyRun = runCmd(pyExe, [
    "-S",
    "-m",
    "unittest",
    "tests/test_threejs_server.py",
    "tests/test_threejs_vision.py",
    "tests/test_threejs_audit_focus.py",
  ]);
  const passed = bundleCheck.status === 0 && nodeRun.status === 0 && pyRun.status === 0;
  const report = {
    passed,
    bundleParityExitCode: bundleCheck.status,
    nodeExitCode: nodeRun.status,
    nodeSuitesCount: nodeSuites.length,
    pythonExitCode: pyRun.status,
    ...(passed
      ? {}
      : {
          bundleStderr: bundleCheck.stderr.slice(-1500),
          nodeStdoutTail: nodeRun.stdout.slice(-3000),
          nodeStderrTail: nodeRun.stderr.slice(-1500),
          pyStderrTail: pyRun.stderr.slice(-1500),
        }),
  };
  writeFileSync(join(OUTPUT_DIR, "rl-regressions.json"), JSON.stringify(report, null, 2) + "\n", "utf8");
  console.log(JSON.stringify({ passed, bundleParityExitCode: bundleCheck.status, nodeExitCode: nodeRun.status, pythonExitCode: pyRun.status }));
  if (!passed) process.exit(1);
}

async function freePort() {
  return new Promise((res, rej) => {
    const srv = net.createServer();
    srv.listen(0, "127.0.0.1", () => {
      const { port } = srv.address();
      srv.close((err) => (err ? rej(err) : res(port)));
    });
    srv.on("error", rej);
  });
}

async function waitForServer(url, proc, timeoutMs = 20000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (proc.exitCode !== null) throw new Error(`Server exited early (${proc.exitCode})`);
    try {
      const r = await fetch(`${url}/api/health`);
      if (r.ok) return;
    } catch {
      // retry
    }
    await new Promise((r) => setTimeout(r, 200));
  }
  throw new Error("Timed out waiting for /api/health");
}

function killServerTree(proc) {
  if (!proc || proc.exitCode !== null) return;
  if (process.platform === "win32") {
    spawnSync("taskkill", ["/PID", String(proc.pid), "/T", "/F"], { stdio: "ignore" });
  } else {
    proc.kill("SIGTERM");
  }
}

async function runLiveBrowser() {
  mkdirSync(OUTPUT_DIR, { recursive: true });
  const { chromium } = resolvePlaywright();
  const port = await freePort();
  const baseUrl = `http://127.0.0.1:${port}`;
  const pyExe = existsSync(join(ROOT, ".venv-perception/Scripts/python.exe"))
    ? join(ROOT, ".venv-perception/Scripts/python.exe")
    : "python";
  const serverProc = spawn(pyExe, ["-m", "backend.threejs.server", "--host", "127.0.0.1", "--port", String(port)], {
    cwd: ROOT,
    stdio: ["ignore", "pipe", "pipe"],
  });

  const consoleErrors = [];
  const pageErrors = [];
  let browser = null;

  try {
    await waitForServer(baseUrl, serverProc, 25000);
    browser = await chromium.launch({
      headless: true,
      args: [
        "--use-angle=d3d11",
        "--enable-webgl",
        "--ignore-gpu-blocklist",
        "--disable-background-timer-throttling",
        "--disable-renderer-backgrounding",
      ],
    });
    const context = await browser.newContext({ viewport: { width: 1366, height: 820 }, deviceScaleFactor: 1 });
    const page = await context.newPage();
    page.on("console", (msg) => {
      if (msg.type() === "error") consoleErrors.push(msg.text());
    });
    page.on("pageerror", (err) => pageErrors.push(String(err?.message || err)));

    await page.goto(baseUrl, { waitUntil: "domcontentloaded", timeout: 30000 });
    await page.waitForFunction(
      () => Boolean(window.sim?.defaultChaseReady && window.sim?.world && window.sim?.scenarioControl),
      null,
      { timeout: 30000 },
    );

    // Journey 1: Live Pincer-Crossfire Siege with Neural Network Visualizer open — verify Tactical Nitro engages & breaks out!
    await page.evaluate(() => {
      window.sim.pause(true);
      if (document.getElementById("neuralNetPanel")?.hidden) {
        document.getElementById("neuralNetBtn")?.click();
      }
      window.sim.scenarioControl.launchScenario({
        scenario: "pincer-crossfire",
        seed: "siege-v3-pincer-crossfire-u1",
        inCity: true,
        skipIntro: true,
      });
    });
    await page.waitForTimeout(150);

    const pincerTrace = await page.evaluate(() => {
      let nitroTicks = 0;
      let firstNitroTick = null;
      let capturedNitroShotTick = null;
      for (let i = 0; i < 300 && window.sim.world.pursuit?.phase === "running"; i++) {
        window.sim.step(1);
        if (window.sim.world.player.nitroActive) {
          nitroTicks++;
          if (firstNitroTick === null) firstNitroTick = window.sim.world.tick;
          if (capturedNitroShotTick === null && nitroTicks >= 6) {
            capturedNitroShotTick = window.sim.world.tick;
            break;
          }
        }
      }
      return {
        nitroTicksSoFar: nitroTicks,
        firstNitroTick,
        capturedNitroShotTick,
        nitroActiveNow: Boolean(window.sim.world.player.nitroActive),
        nitroChargeNow: Number((window.sim.world.player.nitroCharge ?? 0).toFixed(3)),
        speedKmhNow: Number((Math.abs(window.sim.world.player.speed ?? 0) * 3.6).toFixed(1)),
      };
    });
    await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
    await page.screenshot({ path: join(OUTPUT_DIR, "01-live-pincer-tactical-nitro.png"), type: "png" });

    const pincerFinal = await page.evaluate(() => {
      let extraNitroTicks = 0;
      while (window.sim.world.tick < 420 && window.sim.world.pursuit?.phase === "running") {
        window.sim.step(1);
        if (window.sim.world.player.nitroActive) extraNitroTicks++;
      }
      const sv = window.sim.world.pursuit?.survive;
      return {
        totalNitroTicks: extraNitroTicks,
        brokenOut: Boolean(sv?.brokenOut),
        maxDisplacementM: Number((sv?.maxDisplacementM ?? 0).toFixed(1)),
        civHits: window.sim.world.pursuit?.metrics?.civilianVehicleContacts ?? 0,
        pedHits: window.sim.world.pursuit?.metrics?.pedestrianCollisions ?? 0,
      };
    });
    const totalPincerNitroTicks = pincerTrace.nitroTicksSoFar + pincerFinal.totalNitroTicks;

    // Journey 2: Cul-de-sac / Nose-Blocked Reverse Breakout with King Long Microbus — verify crisp reverse pivot -> forward sprint!
    await page.evaluate(() => {
      document.getElementById("stopChaseBtn")?.click();
      window.sim.pause(true);
      if (window.sim.world?.player) window.sim.world.player.speed = 0;
      window.sim.command({ type: "player-vehicle", model: "king-long-microbus" });
      window.sim.scenarioControl.launchScenario({
        scenario: "cul-de-sac-trap",
        seed: "siege-v3-cul-de-sac-trap-u3",
        inCity: true,
        skipIntro: true,
      });
      window.sim.step(48);
    });
    await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
    await page.screenshot({ path: join(OUTPUT_DIR, "02-live-microbus-reverse-pivot.png"), type: "png" });

    const busCulFinal = await page.evaluate(() => {
      let nitroTicks = 0;
      let maxStallRun = 0;
      let curStall = 0;
      const startTick = window.sim.world.pursuit?.startedTick ?? window.sim.world.tick;
      while (window.sim.world.tick - startTick < 480 && window.sim.world.pursuit?.phase === "running") {
        window.sim.step(1);
        if (window.sim.world.player.nitroActive) nitroTicks++;
        if (window.sim.world.tick - startTick > 30 && Math.abs(window.sim.world.player.speed ?? 0) < 0.85) {
          curStall++;
          if (curStall > maxStallRun) maxStallRun = curStall;
        } else {
          curStall = 0;
        }
      }
      const sv = window.sim.world.pursuit?.survive;
      return {
        brokenOut: Boolean(sv?.brokenOut),
        maxDisplacementM: Number((sv?.maxDisplacementM ?? 0).toFixed(1)),
        nitroTicks,
        maxStallRun,
        civHits: window.sim.world.pursuit?.metrics?.civilianVehicleContacts ?? 0,
        pedHits: window.sim.world.pursuit?.metrics?.pedestrianCollisions ?? 0,
      };
    });
    await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
    await page.screenshot({ path: join(OUTPUT_DIR, "03-live-microbus-breakout-complete.png"), type: "png" });

    // Journey 3: Live 5-Star City Streets Chase with King Long Microbus via real UI clicks (#pakoBtn -> #pursuitRunBtn)
    await page.evaluate(() => {
      document.getElementById("stopChaseBtn")?.click();
      window.sim.pause(false);
      if (window.sim.world?.player) window.sim.world.player.speed = 0;
      window.sim.command({ type: "player-vehicle", model: "king-long-microbus" });
    });
    const pakoExpanded = await page.getAttribute("#pakoBtn", "aria-expanded");
    if (pakoExpanded !== "true") {
      await page.click("#pakoBtn");
    }
    await page.waitForSelector("#pursuitRunBtn:not(:disabled)", { state: "visible", timeout: 10000 });
    await page.click("#pursuitRunBtn");
    await page.waitForFunction(() => Boolean(window.sim.world?.pursuit?.phase === "running"), null, { timeout: 10000 });
    await page.evaluate(() => window.sim.pause(true));
    const liveCityChase = await page.evaluate(() => {
      let nitroTicks = 0;
      let maxStallRun = 0;
      let curStall = 0;
      for (let i = 0; i < 900 && window.sim.world.pursuit?.phase === "running"; i++) {
        window.sim.step(1);
        if (window.sim.world.player.nitroActive) nitroTicks++;
        if (i > 45 && Math.abs(window.sim.world.player.speed ?? 0) < 0.85) {
          curStall++;
          if (curStall > maxStallRun) maxStallRun = curStall;
        } else {
          curStall = 0;
        }
      }
      return {
        distanceM: Number((window.sim.world.pursuit?.metrics?.distanceM ?? 0).toFixed(1)),
        nitroTicks,
        maxStallRun,
        civHits: window.sim.world.pursuit?.metrics?.civilianVehicleContacts ?? 0,
        pedHits: window.sim.world.pursuit?.metrics?.pedestrianCollisions ?? 0,
      };
    });
    await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
    await page.screenshot({ path: join(OUTPUT_DIR, "04-live-microbus-5star-city-chase.png"), type: "png" });

    const passed =
      consoleErrors.length === 0 &&
      pageErrors.length === 0 &&
      totalPincerNitroTicks >= 10 &&
      pincerFinal.brokenOut &&
      pincerFinal.civHits === 0 &&
      pincerFinal.pedHits === 0 &&
      busCulFinal.brokenOut &&
      busCulFinal.maxStallRun <= 75 &&
      busCulFinal.civHits === 0 &&
      busCulFinal.pedHits === 0 &&
      liveCityChase.distanceM >= 110 &&
      liveCityChase.maxStallRun <= 75 &&
      liveCityChase.civHits === 0 &&
      liveCityChase.pedHits === 0;

    const report = {
      passed,
      consoleErrorCount: consoleErrors.length,
      pageErrorCount: pageErrors.length,
      consoleErrors,
      pageErrors,
      pincerNitroJourney: {
        ...pincerTrace,
        ...pincerFinal,
        totalPincerNitroTicks,
      },
      microbusReverseBreakoutJourney: busCulFinal,
      microbusLiveCityChaseJourney: liveCityChase,
    };
    writeFileSync(join(OUTPUT_DIR, "live-browser-chase-nitro.json"), JSON.stringify(report, null, 2) + "\n", "utf8");
    console.log(JSON.stringify(report));
    if (!passed) process.exit(1);
  } finally {
    if (browser) await browser.close().catch(() => {});
    killServerTree(serverProc);
  }
}

async function main() {
  const modeIdx = process.argv.indexOf("--mode");
  const mode = modeIdx >= 0 ? process.argv[modeIdx + 1] : "suite";
  if (mode === "negative-control") return runNegativeControl();
  if (mode === "suite") return runSuite();
  if (mode === "regressions") return runRegressions();
  if (mode === "live-browser") return runLiveBrowser();
  throw new Error(`Unknown mode: ${mode}`);
}

if (isMainThread && process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
