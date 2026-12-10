import { createHash } from "node:crypto";
import { lstat, mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, basename, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { Worker, isMainThread, parentPort, threadId, workerData } from "node:worker_threads";
import { stageAiSurviveEncirclement } from "../src/core/ai-survive.js";
import { CITY_FLYOVER_PROFILE } from "../src/core/city-flyover.js";
import { bodyOnRoad, overlaps, roadPoseAt } from "../src/core/geometry.js";
import { AGGRESSIVE_CHASE_PRESENCE } from "../src/core/pako-aggressive-police.js";
import { METRO_CITY_CURBS } from "../src/core/pako-curb.js";
import { PATROL_LATERAL_YIELD } from "../src/core/pako-patrol-yield.js";
import { CITY_SUSTAINED_PACK, TACTICAL_PURSUIT_MODE } from "../src/core/pako-tactical-police.js";
import { NATURAL_CROWD_PROFILE } from "../src/core/pedestrian.js";
import { OBSERVED_CORRIDOR_RETREAT } from "../src/core/pursuit-controls.js";
import {
  DISPATCH_DAMAGE_FEEDBACK, HIGH_TEMPO_CHASE_PROFILE, PATROL_TRAFFIC_PREVIEW, RELENTLESS_RAM_PURSUIT,
} from "../src/core/pursuit-gta.js";
import { Random } from "../src/core/random.js";
import { SpatialIndex } from "../src/core/spatial-index.js";
import { METRO_DENSE_CITY } from "../src/core/unified-city.js";
import { clearVehicleMotion } from "../src/core/vehicle.js";
import { JETOUR_T2_ID, KING_LONG_MICROBUS_ID, LIVE_MANUAL_DRIVE_PROFILE, SAFE_SPACE_PROFILE } from "../src/core/vehicle-spec.js";
import { World } from "../src/core/world.js";
import {
  CLEARANCE_ROUTE_OBSERVATION_SCHEMA, SMOOTH_SMART_ESCAPE_REWARD, getDispatchObservation,
  getSmoothEscapeScanCues, scoreSmoothEscapeTick, snapshotSmoothEscapeTick,
} from "../src/reinforcement/gta-pursuit-env.js";
import { SMART_ESCAPE_CONTROL } from "../src/reinforcement/pako-smart-escape.js";
import { applyFrozenDispatchAction, getLastDriverObservation } from "../src/reinforcement/pursuit-controller.js";
import { PursuitPpo, forwardPursuitPolicy, freezePursuitPolicy } from "../src/reinforcement/pursuit-ppo.js";
import { requireDispatchScan, selectDispatchMovement } from "../src/reinforcement/pursuit-shield.js";
import { PURSUIT_SCAN_TICKS } from "../src/signal_processing/pursuit-scanner.js";

const digest = (value) => createHash("sha256").update(value).digest("hex");
const readJson = async (path) => JSON.parse(await readFile(path, "utf8"));
const observation = CLEARANCE_ROUTE_OBSERVATION_SCHEMA.version;
const observationLength = CLEARANCE_ROUTE_OBSERVATION_SCHEMA.length;
const terminal = new Set(["escaped", "wrecked", "busted"]);
const pureMode = "pure-ppo+shield", smartMode = "smart-escape";
const forwardDemo = ({ gear, throttle, brake }) => gear === 1 && throttle > .1 && brake === 0;
const sum = (rows, key) => rows.reduce((total, row) => total + row[key], 0);
const rounded = (value) => Number(value.toFixed(3));
const seedLabel = (i) => String(i + 1).padStart(2, "0");
const scoreParts = () => ({ progress: 0, time: 0, instability: 0, safety: 0, capture: 0, outcome: 0 });

function stageArterialStart(world, seed, index) {
  const { player, terrain } = world;
  const rng = new Random(`${seed}:arterial-start`);
  const direction = rng.next() < .5 ? -1 : 1;
  const flyover = terrain.flyover;
  const road = index % 8 < 4 ? flyover.road : world.drivingRoads.find(({ id }) => id === "south-ring-arterial");
  const entry = road === flyover.road ? (direction > 0 ? flyover.min - 24 : flyover.max + 24) : rng.range(-340, 240);
  for (const offset of [0, 9, -9, 19, -19, 32, -32]) {
    const pose = roadPoseAt(road, entry + offset, direction);
    const probe = { ...player, ...pose };
    if (!bodyOnRoad(probe, world.drivingRoads, .12) ||
        world.statics.some((body) => overlaps(probe, body, .45)) ||
        world.actors.some((body) => body !== player && overlaps(probe, body, .9))) continue;
    Object.assign(player, pose);
    clearVehicleMotion(player);
    player.previous = { ...player.previous, ...pose };
    world.actorIndex = new SpatialIndex(world.actors);
    return road === flyover.road ? flyover.id : road.id;
  }
  throw new Error(`No clear City arterial start for ${seed}`);
}

function createEpisodeWorld({ seed, kind, scenarioId, microbus, cityIndex = 0, preTicks = 0, cruiseTicks = 0 }) {
  const world = new World({
    seed, cityVersion: 5, densityProfile: METRO_DENSE_CITY, terrainProfile: CITY_FLYOVER_PROFILE,
    cityIntegrity: "city-integrity-v1", pedestrianRealism: NATURAL_CROWD_PROFILE,
    manualDriveProfile: LIVE_MANUAL_DRIVE_PROFILE, safeSpaceProfile: SAFE_SPACE_PROFILE,
    ...(kind === "siege" ? { traffic: 28, pedestrians: 32 } : {}),
  }, "metro");
  if (microbus) world.command({ type: "player-vehicle", model: KING_LONG_MICROBUS_ID }, false);
  const vehicle = world.player.vehicleModel ?? JETOUR_T2_ID;
  if (vehicle !== (microbus ? KING_LONG_MICROBUS_ID : JETOUR_T2_ID)) throw new Error(`Unexpected ego vehicle ${vehicle}`);
  let survive = null;
  let startRoad = "tahrir-boulevard";
  for (let t = 0; t < preTicks; t++) world.step();
  if (kind === "siege") {
    survive = stageAiSurviveEncirclement(world, { seed, scenario: scenarioId, record: false });
    startRoad = survive.anchorRoadId;
  } else {
    if (cityIndex % 4 >= 2) startRoad = stageArterialStart(world, seed, cityIndex);
    if (cruiseTicks) {
      world.command({ type: "drive", targetSpeed: 15, steer: 0 }, false);
      for (let t = 0; t < cruiseTicks && !world.player.blockedBy; t++) world.step();
    }
    world.command({ type: "street-pursuit-start", level: 5, variant: "gta", config: {
      ruleset: "dispatch-v1", damageFeedback: DISPATCH_DAMAGE_FEEDBACK,
      wantedLevelMax: 5, maxActivePatrols: 14, curbSupport: METRO_CITY_CURBS,
      chasePresence: AGGRESSIVE_CHASE_PRESENCE, tacticalPursuit: TACTICAL_PURSUIT_MODE,
      policeFairness: "city-fair-v1", chaseWeavingProfile: "asphalt-weave-v1",
      chasePaceProfile: HIGH_TEMPO_CHASE_PROFILE, cityPackPressure: CITY_SUSTAINED_PACK,
      pursuitAggression: RELENTLESS_RAM_PURSUIT, routeMemory: OBSERVED_CORRIDOR_RETREAT,
      patrolTrafficPreview: PATROL_TRAFFIC_PREVIEW, patrolChainYield: PATROL_LATERAL_YIELD,
    } }, false);
  }
  const { pursuit } = world;
  if (!pursuit.patrols.size) throw new Error(`No police deployed for ${seed}`);
  pursuit.cityChase = true;
  pursuit.pako = true;
  world.command({ type: "pursuit-driver-physics", active: true }, false);
  return { world, survive, startRoad, vehicle };
}

function frontBeamClearance(scan, halfAngleSteps = 3) {
  let front = Infinity;
  for (let j = -halfAngleSteps; j <= halfAngleSteps; j++) {
    const ray = scan.rays[(j + scan.rays.length) % scan.rays.length];
    front = Math.min(front, ray.rangeM);
  }
  return front;
}

function shieldedPpoAction(world, scan, action, training) {
  // The released three-head model has no Nitro output. Only the training actuator can
  // offer Nitro here, before the same independent shield certifies the sampled action.
  if (training && forwardDemo(action) && action.throttle >= .55 && world.player.speed >= 7) {
    const cues = getSmoothEscapeScanCues(world);
    const speed = world.player.speed;
    if (cues.underPressure && cues.pedestrianClear && frontBeamClearance(scan) >= 9 + .3 * speed + speed * speed / 16) {
      action = { ...action, nitro: 1 };
    }
  }
  const guarded = selectDispatchMovement(world, action, null);
  world.command({ type: "pursuit-drive", action: guarded.action, pedestrianNitroHold: false }, false);
  return guarded;
}

function teacherSamples(decisions, repeat) {
  const samples = [], families = {};
  const firstUnclean = decisions.findIndex((row) => row.unclean);
  // Do not imitate emergency actions in the 0.5 seconds leading up to a touch.
  const end = firstUnclean < 0 ? decisions.length : Math.max(0, firstUnclean - 5);
  for (const row of decisions.slice(0, end)) {
    const { obs, action, family } = row;
    if (row.unclean || !forwardDemo(action)) continue;
    families[family] = (families[family] ?? 0) + 1;
    const repeats = Math.abs(action.steer) >= .08 ? repeat : 1;
    for (let i = 0; i < repeats; i++) samples.push({ obs, action });
  }
  return { samples, families };
}

function runEpisode(spec, { policy, collect = false, repeat = 1, learner = null, rng = null } = {}) {
  const { world, survive, startRoad, vehicle } = createEpisodeWorld(spec);
  const { pursuit, player } = world;
  const driver = !learner && spec.mode !== pureMode ? {
    status: "active", policy, observation, recoverStale: true, evasion: true,
    evasiveControl: SMART_ESCAPE_CONTROL, lastTick: -1, decisions: 0,
  } : null;
  if (driver) pursuit.frozenDriver = driver;
  const startTick = world.tick, startHealth = player.health;
  const state = { furthestM: 0, prevPoliceGapM: null, prevCmdSteer: 0 };
  const decisions = [], rollout = [], openProbes = [];
  const metrics = {
    ...spec, startRoad, vehicle, traffic: world.config.traffic, pedestrians: world.config.pedestrians,
    initialEncirclers: survive?.initialEncirclers ?? null, startSpeedMps: rounded(player.speed), score: 0, peakMps: 0, hullDamageEvents: 0,
    policeHits: 0, civilianHits: 0, pedestrianHits: 0, stalledTicks: 0, reverseTicks: 0,
    nitroActivations: 0, nitroTicks: 0, nitroSeparationSteps: 0, proximityPenaltySteps: 0, shieldAssistSteps: 0,
    forwardRoadProgressM: 0, cleanPrefixMeters: 0, stoppedTrafficDecisions: 0, oncomingPoliceDecisions: 0,
    policyDecisions: 0, reversePolicyDecisions: 0,
  };
  let pocketProgress = 0, hasTouched = false, sample = null, taught = null, blockReward = 0, scanTick = null;
  let wasBoosting = player.nitroActive === true;
  while (world.tick - startTick < spec.ticks && pursuit.phase === "running" && (!learner || !survive?.brokenOut)) {
    const scan = requireDispatchScan(world);
    if (scanTick !== scan.tick) {
      scanTick = scan.tick;
      if (sample) rollout.push({ ...sample, reward: blockReward });
      if (taught) decisions.push(taught);
      taught = null;
      blockReward = 0;
      let obs, action, applied;
      if (driver) {
        applyFrozenDispatchAction(world, driver);
        if (driver.status !== "active" || driver.lastTick !== scan.tick) throw new Error(`${spec.seed}: ${driver.error ?? driver.status}`);
        obs = getLastDriverObservation(driver);
        action = driver.lastDecision.requested;
        applied = driver.lastDecision.submitted;
        if (collect) {
          const { steer, throttle, brake, gear } = applied;
          taught = { obs, action: { steer, throttle, brake, gear }, unclean: hasTouched,
            family: driver.lastDecision.searchBestTrajectory?.family ?? "policy" };
        }
      } else {
        obs = getDispatchObservation(world, observation);
        if (learner) {
          const sampled = learner.sample(obs, rng);
          sample = { obs, raw: sampled.raw, logp: sampled.logp, value: sampled.value };
          action = sampled.action;
        } else {
          action = policy.action(obs);
        }
        const guarded = shieldedPpoAction(world, scan, action, Boolean(learner));
        if (guarded.reason || guarded.shieldAssisted) {
          metrics.shieldAssistSteps++;
          if (learner) blockReward -= guarded.reason ? .12 : .06;
        }
      }
      metrics.policyDecisions++;
      if (action.gear === -1) metrics.reversePolicyDecisions++;
      const trafficAhead = (tr) => tr.ageS === 0 && tr.motionKnown && tr.forwardM > 0 && tr.forwardM <= 35 && Math.abs(tr.rightM) < 4.5;
      if (scan.tracks.some((tr) => tr.kind === "civilian" && trafficAhead(tr) &&
          Math.hypot(tr.estimatedXMps ?? Infinity, tr.estimatedZMps ?? Infinity) < 1.5)) metrics.stoppedTrafficDecisions++;
      if (scan.tracks.some((tr) => tr.kind === "police" && trafficAhead(tr) && tr.forwardMps + player.speed < -2))
        metrics.oncomingPoliceDecisions++;
      if (collect && !hasTouched && openProbes.length < 8) {
        const clearM = frontBeamClearance(scan);
        if (clearM >= 35 && (openProbes.length === 0 || world.tick - openProbes.at(-1).tick >= 24))
          openProbes.push({ obs, tick: world.tick, seed: spec.seed, vehicle, startRoad, clearM });
      }
    }

    const before = snapshotSmoothEscapeTick(world);
    const beforeSteer = player.steer;
    world.step();
    const reward = scoreParts();
    const result = scoreSmoothEscapeTick(world, reward, state, before, beforeSteer);
    if (survive && !hasTouched && !result.touch && result.damageHp === 0) {
      const next = Math.min(survive.pocketRadiusM, Math.hypot(player.x - survive.originX, player.z - survive.originZ));
      reward.progress += .14 * Math.max(0, next - pocketProgress);
      pocketProgress = Math.max(next, pocketProgress);
      if (survive.brokenOut && metrics.breakoutTick === undefined) {
        metrics.breakoutTick = world.tick;
        reward.outcome += 6;
      }
    }
    const value = Object.values(reward).reduce((total, part) => total + part, 0);
    blockReward += value;
    metrics.score += value;
    hasTouched ||= result.touch || result.damageHp > 0;
    if (!hasTouched) metrics.cleanPrefixMeters = pursuit.metrics.distanceM;
    if (taught) taught.unclean ||= hasTouched;
    metrics.peakMps = Math.max(metrics.peakMps, player.speed);
    metrics.hullDamageEvents += Number(result.damageHp > 0);
    metrics.policeHits += result.policeHits;
    metrics.civilianHits += result.civilianHits;
    metrics.pedestrianHits += result.pedestrianHits;
    metrics.forwardRoadProgressM += result.forwardRoadProgressM;
    metrics.proximityPenaltySteps += Number(result.proximity);
    metrics.nitroSeparationSteps += Number(result.nitroEscaping);
    if (world.tick - startTick > 60 && Math.abs(player.speed) < 1) metrics.stalledTicks++;
    if (player.speed < -.25) metrics.reverseTicks++;
    const boosting = player.nitroActive === true;
    metrics.nitroTicks += Number(boosting);
    metrics.nitroActivations += Number(boosting && !wasBoosting);
    wasBoosting = boosting;
    // Keep learning safe recovery from a police bump. Pedestrian and civilian contacts end sampling.
    if (learner && (metrics.civilianHits || metrics.pedestrianHits)) break;
  }
  if (sample) {
    const stopped = metrics.civilianHits || metrics.pedestrianHits || survive?.brokenOut || terminal.has(pursuit.phase);
    const episodeBootstrap = stopped ? 0 : learner.value(getDispatchObservation(world, observation));
    rollout.push({ ...sample, reward: blockReward, episodeBootstrap });
  }
  if (taught) decisions.push(taught);
  const { samples, families } = teacherSamples(decisions, repeat);
  return { samples, families, rollout, openProbes, metrics: {
    ...metrics, ticks: world.tick - startTick, phase: pursuit.phase, totalContacts: pursuit.metrics.collisions,
    distanceM: rounded(pursuit.metrics.distanceM), score: rounded(metrics.score), peakKmh: rounded(metrics.peakMps * 3.6),
    hullDamageTaken: rounded(Math.max(0, startHealth - player.health)), cleanPrefixMeters: rounded(metrics.cleanPrefixMeters),
    forwardRoadProgressM: rounded(metrics.forwardRoadProgressM), breakout: Boolean(survive?.brokenOut),
    acceptedDecisions: samples.length,
  } };
}

async function runParallelBatch(mode, items, workerCount, extra = {}) {
  const indexed = items.map((spec, index) => ({ index, spec }));
  const count = Math.min(workerCount, indexed.length);
  const chunks = Array.from({ length: count }, (_, w) => indexed.filter((item) => item.index % count === w));
  const results = await Promise.all(chunks.map((chunk) => new Promise((resolveWorker, reject) => {
    const worker = new Worker(fileURLToPath(import.meta.url), {
      workerData: { mode, chunk, ...extra }, resourceLimits: { maxOldGenerationSizeMb: 512 },
    });
    let result;
    worker.once("message", (value) => { result = value; });
    worker.once("error", reject);
    worker.once("exit", (code) => {
      if (code || !result) reject(new Error(`${mode} worker exited with ${code} before delivering results`));
      else resolveWorker(result);
    });
  })));
  return results.flat().sort((a, b) => a.index - b.index).map(({ out }) => out);
}

function citySpecs(prefix, count, ticks) {
  return Array.from({ length: count }, (_, i) => ({
    seed: `${prefix}-${seedLabel(i)}`, kind: "city", cityIndex: i, microbus: i % 2 === 1,
    preTicks: (i % 3) * 18, ticks,
  }));
}

function siegeSpecs(hardScenarios, count, ticks) {
  return Array.from({ length: count }, (_, i) => {
    const scenarioId = hardScenarios[i % hardScenarios.length];
    return { seed: `v5-no-touch-train-${scenarioId}-${seedLabel(i)}`, kind: "siege", scenarioId,
      microbus: i % 2 === Math.floor(i / hardScenarios.length) % 2, ticks };
  });
}

function calibrateNeutralEffort(model, samples) {
  const neutral = new Float32Array(observationLength);
  const { out, hidden, layout } = forwardPursuitPolicy(model, neutral);
  const target = Math.atanh(.65);
  const delta = Math.max(0, target - out[1]);
  if (!delta) return { rawChange: 0 };
  // Fit the all-zero response without shifting effort along representative real-scan directions.
  const neutralFeatures = [...hidden, 1];
  const dot = (a, b) => a.reduce((total, value, j) => total + value * b[j], 0);
  const subtract = (features, basis) => {
    const projection = dot(features, basis);
    return features.map((x, j) => x - projection * basis[j]);
  };
  const basis = [];
  const stride = Math.max(1, Math.floor(samples.length / 96));
  for (let i = 0; i < samples.length && basis.length < 10; i += stride) {
    const encoded = [...forwardPursuitPolicy(model, samples[i].obs).hidden, 1];
    const residual = basis.reduce(subtract, encoded);
    const norm = Math.sqrt(dot(residual, residual));
    if (norm >= .5) basis.push(residual.map((x) => x / norm));
  }
  const direction = basis.reduce(subtract, neutralFeatures);
  const projectionGain = dot(neutralFeatures, direction);
  if (projectionGain < 1e-6) throw new Error("Real scans cannot distinguish the neutral effort anchor");
  direction.forEach((feature, j) => {
    const at = j === hidden.length ? layout.OUTPUT_BIAS + 1 : layout.OUTPUT_WEIGHTS + hidden.length + j;
    model.weights[at] += delta * feature / projectionGain;
    model.firstMoment[at] = 0;
    model.secondMoment[at] = 0;
  });
  return { rawChange: delta, realScanAnchors: basis.length, targetThrottle: .65 };
}

function auditForwardGear(incumbent, policy, probes) {
  if (!probes.length || new Set(probes.map((row) => row.vehicle)).size < 2)
    throw new Error("Open-road audit requires live scans from both ego vehicles");
  const audit = [{ obs: new Float32Array(observationLength), seed: "zero-neutral" }, ...probes].map(({ obs, ...context }) => {
    const inspect = (p) => {
      const { out, weights, layout, action } = forwardPursuitPolicy(p, obs);
      return { ...action, rawEffort: out[1], effortBias: weights[layout.OUTPUT_BIAS + 1] };
    };
    const after = inspect(policy);
    if (after.gear !== 1 || after.throttle <= .6 || after.effortBias <= 0 || after.rawEffort <= 0)
      throw new Error(`Saved checkpoint failed forward-gear audit on ${context.seed}: ${JSON.stringify(after)}`);
    return { ...context, before: inspect(incumbent), after };
  });
  return { inputs: observationLength, probes: audit };
}

function comparisonSummary(rows) {
  const keys = ["hullDamageTaken", "policeHits", "civilianHits", "pedestrianHits", "distanceM", "forwardRoadProgressM",
    "nitroActivations", "nitroSeparationSteps", "reverseTicks", "stalledTicks"];
  return Object.fromEntries([pureMode, smartMode].map((mode) => {
    const matches = rows.filter((row) => row.mode === mode);
    const totals = (key) => {
      const episodes = matches.map((row) => row[key]);
      return { ...Object.fromEntries(keys.map((field) => [field, rounded(sum(episodes, field))])),
        noTouchEpisodes: episodes.filter((row) => row.totalContacts === 0 && row.hullDamageTaken === 0).length,
        losses: episodes.filter((row) => ["wrecked", "busted"].includes(row.phase)).length };
    };
    const before = totals("before"), after = totals("after");
    return [mode, { pairs: matches.length, before, after, lowerDamage: after.hullDamageTaken < before.hullDamageTaken,
      fewerPoliceHits: after.policeHits < before.policeHits, noVulnerableContacts: after.civilianHits + after.pedestrianHits === 0,
      keptForwardDistance: after.forwardRoadProgressM >= .95 * before.forwardRoadProgressM &&
        after.distanceM >= .95 * before.distanceM && after.forwardRoadProgressM > 0 }];
  }));
}

function developmentCost(summary) {
  return Object.values(summary).reduce((cost, { before, after }) => cost +
    2 * Math.log((after.hullDamageTaken + 5) / (before.hullDamageTaken + 5)) +
    Math.log((after.policeHits + 1) / (before.policeHits + 1)) +
    3 * (after.civilianHits - before.civilianHits) + 10 * (after.pedestrianHits - before.pedestrianHits) +
    3 * Math.max(0, 1 - after.forwardRoadProgressM / Math.max(1, before.forwardRoadProgressM)) +
    2 * Math.max(0, 1 - after.distanceM / Math.max(1, before.distanceM)), 0);
}

async function train() {
  const { values } = parseArgs({ options: {
    ...Object.fromEntries([
      "output", "out", "incumbent", "seed", "warm-epochs", "warm-rate", "ppo-updates", "smart-repeat",
      "ppo-lr-scale", "civ-throttle-cap", "wise-alpha", "workers", "holdout-ticks",
    ].map((key) => [key, { type: "string" }])),
    "retry-staged": { type: "boolean" },
  } });
  if (Boolean(values.output) === Boolean(values.out))
    throw new Error("Usage: node tools\\train-ai-survive-ppo.mjs (--output NEW_DIRECTORY | --out CHECKPOINT.json) [--incumbent CHECKPOINT] [--workers N]");
  if (values.out && !/\.json$/i.test(values.out)) throw new Error("--out requires a .json checkpoint path");
  const candidatePath = resolve(values.out ?? join(values.output, "candidate.json"));
  const reportPath = join(dirname(candidatePath), values.out ? `${basename(candidatePath).slice(0, -5)}.training.json` : "training.json");
  const demonstrationsPath = values.output ? join(dirname(candidatePath), "demonstrations.json") : null;
  let previousReport = null;
  if (values["retry-staged"]) {
    if (!values.out) throw new Error("--retry-staged requires an explicit staged --out path");
    previousReport = await readJson(reportPath);
    if (previousReport.promoted !== false || previousReport.candidateSha256 !== digest(await readFile(candidatePath)))
      throw new Error("Cannot retry a checkpoint without its matching unpromoted training report");
  } else {
    for (const path of [candidatePath, reportPath, demonstrationsPath].filter(Boolean)) {
      if (await lstat(path).catch((error) => { if (error.code !== "ENOENT") throw error; }))
        throw new Error(`Refusing to overwrite ${path}`);
    }
  }
  const number = (key, fallback, min, max, integer = false) => {
    const value = values[key] === undefined ? fallback : Number(values[key]);
    if (!Number.isFinite(value) || value < min || value > max || (integer && !Number.isInteger(value)))
      throw new RangeError(`Invalid --${key}: ${values[key]}`);
    return value;
  };
  const modelSeed = values.seed ?? "ai-survive-ppo-v6-no-touch";
  const warmEpochs = number("warm-epochs", 4, 1, 80, true);
  const warmRate = number("warm-rate", .000075, Number.EPSILON, .001);
  const ppoUpdateCount = number("ppo-updates", 3, 1, 40, true);
  const smartRepeat = number("smart-repeat", 2, 1, 8, true);
  const ppoLrScale = number(values["ppo-lr-scale"] === undefined ? "civ-throttle-cap" : "ppo-lr-scale", 1, Number.EPSILON, 8);
  const maxWiseAlpha = number("wise-alpha", .6, .01, 1);
  const workerCount = number("workers", 6, 2, 16, true);
  const holdoutTicks = number("holdout-ticks", 720, 360, 2400, true);
  const demoTicks = 360, rolloutTicks = 300;
  const startMs = performance.now();
  const parentRawBytes = await readFile(values.incumbent ? resolve(values.incumbent) : new URL("../public/threejs/pako-chase-ppo.json", import.meta.url));
  const parent = JSON.parse(parentRawBytes.toString("utf8"));
  const incumbent = freezePursuitPolicy(parent);
  if (incumbent.observation !== observation) throw new Error(`The teacher must use ${observation}`);
  const manifest = await readJson(new URL("../config/pursuit-rl-ai-survive.json", import.meta.url));
  const { hardScenarios } = manifest;
  const trainSieges = siegeSpecs(hardScenarios, hardScenarios.length * 2, demoTicks);
  const trainCity = citySpecs("v5-no-touch-city-train", trainSieges.length, demoTicks);
  const training = trainSieges.flatMap((siege, i) => [siege, trainCity[i]]);
  const development = citySpecs("v6-no-touch-city-development", 4, 360);
  const holdout = citySpecs("v6-no-touch-city-holdout", 8, holdoutTicks);
  const reserved = [...(manifest.validationSeeds ?? []), ...development.map(({ seed }) => seed),
    ...holdout.map(({ seed }) => seed), ...(previousReport?.holdout?.map(({ seed }) => seed) ?? [])];
  const seedSplit = [...training.map(({ seed }) => seed), ...reserved];
  if (new Set(seedSplit).size !== seedSplit.length) throw new Error("Training and holdout seeds must be distinct");

  console.log(JSON.stringify({ event: "training-start", workerCount, demoEpisodes: training.length, demoTicks, rolloutTicks }));
  const demonstrations = await runParallelBatch("demonstration", training, workerCount, { parent, repeat: smartRepeat });
  const trainingSamples = demonstrations.flatMap((row) => row.samples);
  if (trainingSamples.length < 60 || trainingSamples.some(({ action }) => !forwardDemo(action)))
    throw new Error(`Warm start requires 60+ clean forward teacher actions; received ${trainingSamples.length}`);
  const kept = Object.fromEntries(["siege", "city"].map((kind) => [kind,
    demonstrations.filter((row) => row.metrics.kind === kind).reduce((n, row) => n + row.samples.length, 0)]));
  if (!kept.siege || !kept.city) throw new Error(`Both training workloads must contribute demonstrations: ${JSON.stringify(kept)}`);

  const model = new PursuitPpo(modelSeed, { ...parent, seed: modelSeed, demonstrations: 0, updates: 0, transitions: 0,
    firstMoment: Array(parent.weights.length).fill(0) }, observation);
  const losses = model.warmStart(trainingSamples, warmEpochs, warmRate);
  console.log(JSON.stringify({ event: "warm-start", warmEpochs, warmRate, kept, losses }));
  const applyAdam = model.applyAdam.bind(model);
  model.applyAdam = (grad, rate) => applyAdam(grad, rate * ppoLrScale);
  const updates = [];
  const batchPairs = Math.min(4, trainSieges.length);
  for (let update = 0; update < ppoUpdateCount; update++) {
    const schedule = Array.from({ length: batchPairs }, (_, i) => (update * batchPairs + i) % trainSieges.length)
      .flatMap((i) => [trainSieges[i], { ...trainCity[i], cruiseTicks: i % 4 >= 2 ? 108 : 0 }])
      .map((row) => ({ ...row, ticks: rolloutTicks }));
    const episodes = await runParallelBatch("rollout", schedule, workerCount, { checkpoint: model.checkpoint(), update });
    if (episodes.some((row) => !row.rollout.length)) throw new Error(`Empty on-policy episode at update ${update + 1}`);
    const result = model.update(episodes.flatMap((row) => row.rollout));
    const workerIds = [...new Set(episodes.map((row) => row.threadId))];
    const entry = { update: update + 1, ...result, workerIds, episodes: episodes.map((row) => row.metrics) };
    updates.push(entry);
    console.log(JSON.stringify({ event: "ppo-update", ...result, update: entry.update, workerIds, episodes: episodes.length }));
  }
  const trained = model.checkpoint();
  const probes = demonstrations.filter((row) => row.metrics.kind === "city").flatMap((row) => row.openProbes);
  const trials = [.25, .55, 1].map((fraction) => {
    const alpha = maxWiseAlpha * fraction;
    const mixed = new PursuitPpo(modelSeed, { ...trained,
      weights: trained.weights.map((weight, i) => (1 - alpha) * parent.weights[i] + alpha * weight) });
    const calibration = calibrateNeutralEffort(mixed, trainingSamples);
    const checkpoint = { ...mixed.checkpoint(), development: { stage: "ai-survive", curriculumSha256: digest(JSON.stringify(manifest)),
      rewardProfile: SMOOTH_SMART_ESCAPE_REWARD } };
    auditForwardGear(incumbent, freezePursuitPolicy(checkpoint), probes);
    return { alpha, calibration, checkpoint };
  });
  const forModes = (specs) => [smartMode, pureMode].flatMap((mode) => specs.map((spec) => ({ ...spec, mode })));
  const ranked = await runParallelBatch("development", forModes(development), workerCount,
    { parent, trialCheckpoints: trials.map(({ checkpoint }) => checkpoint) });
  const selection = trials.map(({ alpha }, i) => {
    const scores = comparisonSummary(ranked.map(({ before, after, mode }) => ({ before, after: after[i], mode })));
    return { index: i, alpha, cost: developmentCost(scores), scores };
  }).sort((a, b) => a.cost - b.cost || a.alpha - b.alpha);
  const { checkpoint, calibration, alpha: wiseAlpha } = trials[selection[0].index];
  console.log(JSON.stringify({ event: "development-selection", candidates: selection.map(({ alpha, cost }) => ({ alpha, cost })) }));
  const raw = JSON.stringify(checkpoint) + "\n";
  await mkdir(dirname(candidatePath), { recursive: true });
  await writeFile(candidatePath, raw, { flag: previousReport ? "w" : "wx" });
  const savedBytes = await readFile(candidatePath);
  const candidateSha256 = digest(savedBytes);
  if (candidateSha256 !== digest(raw)) throw new Error("Saved candidate differs from the trained weights");
  const forwardGear = auditForwardGear(incumbent, freezePursuitPolicy(JSON.parse(savedBytes.toString("utf8"))), probes);
  const trainingSeconds = rounded((performance.now() - startMs) / 1000);
  console.log(JSON.stringify({ event: "candidate-saved", candidateSha256, trainingSeconds, forwardProbes: forwardGear.probes.length }));

  const compareSpecs = forModes(holdout);
  const comparison = await runParallelBatch("comparison", compareSpecs, workerCount, { parent, candidatePath });
  const acceptance = comparisonSummary(comparison);
  const demoMetrics = demonstrations.map((row) => ({ ...row.metrics, families: row.families, threadId: row.threadId }));
  if (demonstrationsPath) await writeFile(demonstrationsPath, JSON.stringify(demoMetrics, null, 2) + "\n", { flag: "wx" });
  const report = { candidateSha256, parentCheckpointSha256: digest(parentRawBytes), observation,
    hyperparameters: { modelSeed, warmEpochs, warmRate, ppoUpdateCount, smartRepeat, ppoLrScale,
      effectivePpoRate: .000025 * ppoLrScale, wiseAlpha, workerCount, demoTicks, rolloutTicks, holdoutTicks,
      ppoEpochs: 4, batchSize: 32, gamma: .99, lambda: .95, clip: .2, adamStartStep: parent.optimizerSteps },
    rewardProfile: SMOOTH_SMART_ESCAPE_REWARD, trainingSeconds, totalSeconds: rounded((performance.now() - startMs) / 1000),
    training, development, selection, holdout, demonstrations: demoMetrics, acceptedSamples: trainingSamples.length, acceptedSamplesByKind: kept,
    losses, updates, transitions: checkpoint.transitions, optimizerSteps: checkpoint.optimizerSteps,
    calibration, forwardGear, comparison, acceptance, promoted: false,
    ...(previousReport ? { previousAttempt: previousReport } : {}) };
  await writeFile(reportPath, JSON.stringify(report, null, 2) + "\n", { flag: previousReport ? "w" : "wx" });
  console.log(JSON.stringify({ event: "holdout", candidatePath, reportPath, candidateSha256, acceptance, totalSeconds: report.totalSeconds }));
}

async function runWorker({ mode, chunk, parent, checkpoint, repeat, update, candidatePath, trialCheckpoints }) {
  const incumbent = parent ? freezePursuitPolicy(parent) : null;
  const candidate = candidatePath ? freezePursuitPolicy(await readJson(candidatePath)) : null;
  const trials = trialCheckpoints?.map(freezePursuitPolicy);
  const learner = checkpoint ? new PursuitPpo(checkpoint.seed, checkpoint) : null;
  return chunk.map(({ index, spec }) => {
    let out;
    if (mode === "demonstration") {
      out = { ...runEpisode(spec, { policy: incumbent, collect: true, repeat }), threadId };
    } else if (mode === "rollout") {
      const rng = new Random(`${checkpoint.seed}:${spec.seed}:update:${update}`);
      out = { ...runEpisode(spec, { learner, rng }), threadId };
    } else if (mode === "development") {
      out = { mode: spec.mode, before: runEpisode(spec, { policy: incumbent }).metrics,
        after: trials.map((policy) => runEpisode(spec, { policy }).metrics) };
    } else if (mode === "comparison") {
      out = { ...spec, before: runEpisode(spec, { policy: incumbent }).metrics,
        after: runEpisode(spec, { policy: candidate }).metrics, threadId };
    } else {
      throw new Error(`Unknown worker mode ${mode}`);
    }
    return { index, out };
  });
}

if (isMainThread) await train();
else parentPort.postMessage(await runWorker(workerData));
