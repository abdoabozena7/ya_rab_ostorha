import {
  AI_SURVIVE_MODE,
  SURVIVE_SCENARIO_CATALOG,
  SURVIVE_SCENARIO_IDS,
  encodeSurviveSeed,
  evaluateAiSurviveProgress,
  listAiSurviveScenarios,
  resolveAiSurviveScenarioTag,
  stageAiSurviveEncirclement,
} from "../core/ai-survive.js";
import { STEP } from "../core/config.js";
import { METRO_DENSE_CITY } from "../core/unified-city.js";
import { World } from "../core/world.js";
import { PURSUIT_SCAN_TICKS } from "../signal_processing/pursuit-scanner.js";
import { CLEARANCE_ROUTE_OBSERVATION_SCHEMA, GtaPursuitEnv, SMOOTH_SMART_ESCAPE_REWARD } from "./gta-pursuit-env.js";
import { SMART_ESCAPE_CONTROL } from "./pako-smart-escape.js";

export { SURVIVE_SCENARIO_CATALOG, SURVIVE_SCENARIO_IDS, listAiSurviveScenarios };

const HARD_SCENARIO_ID_SET = new Set(SURVIVE_SCENARIO_IDS);

export const AI_SURVIVE_SEEDS = Object.freeze([
  "survive-alpha-01",
  "survive-bravo-02",
  "survive-charlie-03",
  "survive-delta-04",
  "survive-echo-05",
  "survive-foxtrot-06",
  "survive-golf-07",
  "survive-hotel-08",
]);

export const AI_SURVIVE_TRAINING_SEEDS = Object.freeze([
  "survive-train-01",
  "survive-train-02",
  "survive-train-03",
  "survive-train-04",
  "survive-train-05",
  "survive-train-06",
  "survive-train-07",
  "survive-train-08",
]);

export function isAiSurviveScenarioId(id) {
  if (typeof id !== "string") return false;
  if (id === "ai-survive" || id === "ai-survive-encirclement" || id === "auto-mix") return true;
  if (HARD_SCENARIO_ID_SET.has(id)) return true;
  return id.startsWith("ai-survive:");
}

export function nextAiSurviveSeed(currentSeed = null, seeds = AI_SURVIVE_SEEDS) {
  const pool = Array.isArray(seeds) && seeds.length ? seeds : AI_SURVIVE_SEEDS;
  const idx = currentSeed ? pool.indexOf(currentSeed) : -1;
  if (idx >= 0) return pool[(idx + 1) % pool.length];
  return pool[0];
}

function parseArchetypeFromId(id, seed = "ai-survive-01", options = {}) {
  if (typeof id !== "string" && options?.legacyV1 === true) return undefined;
  const resolved = resolveAiSurviveScenarioTag(id, seed, options);
  return resolved ?? undefined;
}

export function stageAiSurviveLabCourse(world, options = {}) {
  const normalized =
    typeof options === "string" ? { seed: options } : (options ?? {});
  const legacyV1 = normalized.legacyV1 === true;
  const rawScenario = normalized.scenario ?? normalized.archetype ?? normalized.id;
  const scenarioId =
    typeof rawScenario === "string" && rawScenario.trim()
      ? rawScenario.trim()
      : legacyV1
        ? "ai-survive"
        : "auto-mix";
  const resolvedSeed = String(
    normalized.seed ?? world?.config?.seed ?? AI_SURVIVE_SEEDS[0],
  ).slice(0, 64);
  const archetypeHint =
    resolveAiSurviveScenarioTag(scenarioId, resolvedSeed, { legacyV1 }) ??
    parseArchetypeFromId(scenarioId, resolvedSeed, { legacyV1 });

  if (normalized.deferPursuitStart === true) {
    if (world.tick !== 0 || world.environment !== "metro" || world.pursuit) {
      throw new RangeError("Unknown or late Metro pursuit Lab scenario");
    }
    return Object.freeze({
      id: scenarioId,
      mode: AI_SURVIVE_MODE,
      surviveMode: AI_SURVIVE_MODE,
      allowMultiPatrol: true,
      seed: encodeSurviveSeed(resolvedSeed, archetypeHint ?? null, { legacyV1 }),
      minPedestrians: 16,
      ...(archetypeHint ? { archetypeHint, scenarioId: archetypeHint } : {}),
    });
  }

  if (world.pursuit?.phase === "running") {
    world.command({ type: "street-pursuit-stop" }, normalized.record !== false);
  }
  const survive = stageAiSurviveEncirclement(world, {
    ...normalized,
    seed: resolvedSeed,
    legacyV1,
    ...(archetypeHint ? { scenario: archetypeHint, archetype: archetypeHint } : { scenario: legacyV1 ? undefined : "auto-mix" }),
  });
  return Object.freeze({
    id: scenarioId,
    mode: AI_SURVIVE_MODE,
    surviveMode: AI_SURVIVE_MODE,
    allowMultiPatrol: true,
    seed: survive.seed,
    scenarioId: survive.scenarioId ?? survive.archetype,
    anchorRoadId: survive.anchorRoadId,
    archetype: survive.archetype,
    initialEncirclers: survive.initialEncirclers,
    nearestEncirclerM: survive.nearestEncirclerM,
    survive,
  });
}

export function evaluateAiSurviveBatch(policyOrRunner, seeds = AI_SURVIVE_SEEDS, options = {}) {
  const seedList = Array.isArray(seeds) && seeds.length ? seeds : AI_SURVIVE_SEEDS;
  const episodeSeconds = options.episodeSeconds ?? 18;
  const maxSteps = Math.max(1, Math.ceil(episodeSeconds / (STEP * PURSUIT_SCAN_TICKS)));
  const observation =
    policyOrRunner?.observation ??
    options.observation ??
    CLEARANCE_ROUTE_OBSERVATION_SCHEMA.version;
  const runs = [];
  const anchorRoads = new Set();

  for (let idx = 0; idx < seedList.length; idx++) {
    const seed = seedList[idx];

    if (typeof policyOrRunner === "function" && options.runner === true) {
      const world = new World(
        {
          seed,
          cityVersion: 5,
          densityProfile: METRO_DENSE_CITY,
          cityIntegrity: "city-integrity-v1",
          traffic: options.traffic ?? 20,
          pedestrians: Math.max(16, options.pedestrians ?? 20),
        },
        "metro",
      );
      const survive = stageAiSurviveEncirclement(world, {
        seed,
        difficulty: options.difficulty ?? 5,
        scenario: options.legacyV1 === true ? undefined : (options.scenario || "auto-mix"),
        legacyV1: options.legacyV1 === true,
      });
      const customOut = policyOrRunner(world, seed, idx);
      evaluateAiSurviveProgress(world, survive);
      anchorRoads.add(survive.anchorRoadId);
      runs.push({
        seed,
        anchorRoadId: survive.anchorRoadId,
        archetype: survive.archetype,
        initialEncirclers: survive.initialEncirclers,
        nearestEncirclerM: survive.nearestEncirclerM,
        brokenOut: Boolean(survive.brokenOut),
        breakoutTimeS: survive.breakoutTimeS,
        maxDisplacementM: Number((survive.maxDisplacementM ?? 0).toFixed(2)),
        maxSpeedKmh: Number((survive.maxSpeedKmh ?? 0).toFixed(2)),
        collisions: world.pursuit?.metrics?.collisions ?? 0,
        pedestrianCollisions: world.pursuit?.metrics?.pedestrianCollisions ?? 0,
        phase: world.pursuit?.phase ?? "stopped",
        ...(customOut && typeof customOut === "object" ? customOut : {}),
      });
      continue;
    }

    const env = new GtaPursuitEnv();
    let { obs } = env.reset({
      seed,
      cityVersion: 5,
      traffic: options.traffic ?? 24,
      pedestrians: Math.max(16, options.pedestrians ?? 24),
      shield: options.shield !== false,
      evasiveControl:
        options.shield === false
          ? undefined
          : (options.evasiveControl ?? SMART_ESCAPE_CONTROL),
      scenario: options.scenario && String(options.scenario).trim() ? options.scenario : "auto-mix",
      observation,
      rewardProfile:
        options.shield === false
          ? undefined
          : (options.rewardProfile ?? SMOOTH_SMART_ESCAPE_REWARD),
      config: {
        ruleset: "dispatch-v1",
        episodeMaxSeconds: episodeSeconds,
        wantedLevelStart: options.difficulty ?? 5,
        wantedLevelMax: 5,
        maxActivePatrols: options.maxActivePatrols ?? 22,
        curbSupport: "metro-city-curbs-v2",
        chasePresence: "city-chase-v1",
        tacticalPursuit: "gta-tactical-v1",
        policeFairness: "city-fair-v1",
        patrolTrafficPreview: "visible-traffic-v1",
        patrolChainYield: "indirect-pedestrian-yield-v2",
        chaseWeavingProfile: "asphalt-weave-v1",
      },
    });

    const survive = env.world.pursuit.survive;
    anchorRoads.add(survive.anchorRoadId);
    let totalReward = 0;

    for (let stepIdx = 0; stepIdx < maxSteps; stepIdx++) {
      let action;
      if (policyOrRunner && typeof policyOrRunner.action === "function") {
        action = policyOrRunner.action(obs);
      } else if (typeof policyOrRunner === "function") {
        action = policyOrRunner(obs, env, seed);
      } else {
        action = { steer: 0, throttle: 1, brake: 0, gear: 1 };
      }
      if (action?.action && typeof action.action.steer === "number") {
        action = action.action;
      }
      const stepRes = env.step(action, PURSUIT_SCAN_TICKS);
      obs = stepRes.obs;
      totalReward += stepRes.reward;
      evaluateAiSurviveProgress(env.world, survive);
      if (stepRes.terminated || stepRes.truncated) break;
    }

    const collisions = env.world.pursuit?.metrics?.collisions ?? 0;
    const pedestrianCollisions = env.world.pursuit?.metrics?.pedestrianCollisions ?? 0;
    runs.push({
      seed,
      anchorRoadId: survive.anchorRoadId,
      archetype: survive.archetype,
      initialEncirclers: survive.initialEncirclers,
      nearestEncirclerM: survive.nearestEncirclerM,
      brokenOut: Boolean(survive.brokenOut),
      cleanBreakout: Boolean(survive.brokenOut) && collisions === 0 && pedestrianCollisions === 0,
      breakoutTimeS: survive.breakoutTimeS,
      maxDisplacementM: Number((survive.maxDisplacementM ?? 0).toFixed(2)),
      maxSpeedKmh: Number((survive.maxSpeedKmh ?? 0).toFixed(2)),
      collisions,
      pedestrianCollisions,
      reward: Number(totalReward.toFixed(3)),
      phase: env.world.pursuit?.phase ?? "stopped",
    });
  }

  const breakoutCount = runs.filter((r) => r.brokenOut).length;
  const cleanBreakoutCount = runs.filter(
    (r) => r.brokenOut && r.collisions === 0 && r.pedestrianCollisions === 0,
  ).length;
  const totalCollisions = runs.reduce((s, r) => s + (r.collisions ?? 0), 0);
  const totalPedestrianCollisions = runs.reduce((s, r) => s + (r.pedestrianCollisions ?? 0), 0);
  const meanReward =
    runs.reduce((s, r) => s + (r.reward ?? 0), 0) / Math.max(1, runs.length);

  return {
    mode: AI_SURVIVE_MODE,
    seeds: [...seedList],
    seedCount: runs.length,
    distinctAnchorRoads: anchorRoads.size,
    anchorRoadIds: [...anchorRoads],
    breakoutCount,
    breakoutRate: runs.length ? breakoutCount / runs.length : 0,
    cleanBreakoutCount,
    cleanBreakoutRate: runs.length ? cleanBreakoutCount / runs.length : 0,
    totalCollisions,
    totalPedestrianCollisions,
    meanReward: Number(meanReward.toFixed(3)),
    runs,
  };
}
