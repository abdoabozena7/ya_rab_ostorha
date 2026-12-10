import { PEOPLE_MODELS, VEHICLE, clamp } from "./config.js";
import { sampleCitySurface, sampleVehicleGround } from "./city-surfaces.js";
import { initializeDistrictActor } from "./district-behavior.js";
import { planDistrictRoute } from "./district-navigation.js";
import { districtRoadPose } from "./egypt-district.js";
import {
  angleDelta,
  bodyOnRoad,
  distance,
  isDiagonalRoad,
  overlaps,
  pointOnRoad,
  roadFrame,
  roadIntersection,
  roadPointAt,
  roadPoseAt,
} from "./geometry.js";
import { METRO_CRAZY_ASSAULT } from "./metro-crazy.js";
import { assignGtaSquad } from "./pack-patrol.js";
import { AGGRESSIVE_CHASE_PRESENCE } from "./pako-aggressive-police.js";
import { METRO_CITY_CURBS } from "./pako-curb.js";
import { PATROL_LATERAL_YIELD } from "./pako-patrol-yield.js";
import {
  CITY_FAIR_POLICE,
  CITY_SUSTAINED_PACK,
  TACTICAL_PURSUIT_MODE,
} from "./pako-tactical-police.js";
import { createPedestrianBody } from "./pedestrian-body.js";
import { createPedestrian, enableNaturalPedestrian } from "./pedestrian.js";
import { OBSERVED_CORRIDOR_RETREAT } from "./pursuit-controls.js";
import { selectFarEscapeGoal } from "./pursuit-escape-goal.js";
import {
  DISPATCH_DAMAGE_FEEDBACK,
  GTA_PATROL_PROFILES,
  HIGH_TEMPO_CHASE_PROFILE,
  PATROL_TRAFFIC_PREVIEW,
  RELENTLESS_RAM_PURSUIT,
  initializeGtaPatrol,
} from "./pursuit-gta.js";
import { updatePursuitResponse } from "./pursuit-response.js";
import { Random } from "./random.js";
import { SpatialIndex } from "./spatial-index.js";
import {
  clearVehicleMotion,
  markImmutablePath,
  seedVehicleMotion,
  vehicleVelocity,
} from "./vehicle.js";
import { walkSegmentClear } from "./walk-route.js";
import { PursuitScanner } from "../signal_processing/pursuit-scanner.js";

export const AI_SURVIVE_MODE = "ai-survive-v1";

export const SURVIVE_SCENARIO_CATALOG = Object.freeze([
  Object.freeze({
    id: "pincer-crossfire",
    title: "4-Way Intersection Pincer",
    summary:
      "Ego approaches a 4-way Metro junction as a front blocker seals straight-ahead entry and dual cross-street interceptors charge inward.",
    egoSpeedRangeMps: Object.freeze([8.5, 9.8]),
    keyDecision: "Angled quadrant slip or cross-arm turn before crossfire closes",
    crazyAssault: false,
  }),
  Object.freeze({
    id: "rolling-box-trap",
    title: "High-Speed Rolling Box-In",
    summary:
      "High-speed boulevard squeeze with a slower moving lead car ahead, a matching-speed flank cruiser sealing one side, and closing rear rammers.",
    egoSpeedRangeMps: Object.freeze([9.4, 10.6]),
    keyDecision: "Timed speed-modulated diagonal slip into the open lane",
    crazyAssault: false,
  }),
  Object.freeze({
    id: "cul-de-sac-trap",
    title: "Sealed Forward Barricade (J-Turn Required)",
    summary:
      "Wall-to-wall multi-vehicle roadblock seals the entire forward roadway width while rear patrols close behind an open cross-street pocket.",
    egoSpeedRangeMps: Object.freeze([3.2, 4.4]),
    keyDecision: "Early sealed-corridor recognition + Reverse J-Turn into open cross-street",
    crazyAssault: false,
  }),
  Object.freeze({
    id: "crosswalk-split-hazard",
    title: "Crosswalk Crowd vs Rear Pack",
    summary:
      "Active walking/crossing pedestrians occupy one side of the ahead roadway while a center blocker and closing rear ram pack compress the pocket.",
    egoSpeedRangeMps: Object.freeze([8.4, 9.6]),
    keyDecision: "Zero-contact pedestrian-safe weave through the clear opposite channel",
    crazyAssault: false,
  }),
  Object.freeze({
    id: "alley-chicane-ambush",
    title: "Staggered Double-Blocker Chicane",
    summary:
      "Two-stage staggered roadblock gates force an S-doublet lane switch across opposite sides of a Metro avenue.",
    egoSpeedRangeMps: Object.freeze([8.0, 9.4]),
    keyDecision: "Two-stage chicane S-weave through alternating gates",
    crazyAssault: false,
  }),
  Object.freeze({
    id: "relentless-gauntlet",
    title: "Sustained Multi-Wave Crazy + Police Gauntlet",
    summary:
      "Full Crazy Assault fleet pullouts combined with relentless ramming patrols, cross-street flankers, and forward ambush pressure.",
    egoSpeedRangeMps: Object.freeze([8.4, 9.6]),
    keyDecision: "Dynamic pocket breakout followed by sustained multi-wave sprint evasion",
    crazyAssault: true,
  }),
]);

export function listAiSurviveScenarios() {
  return SURVIVE_SCENARIO_CATALOG;
}

export const SURVIVE_SCENARIO_IDS = Object.freeze(SURVIVE_SCENARIO_CATALOG.map((item) => item.id));
const HARD_SCENARIO_IDS = SURVIVE_SCENARIO_IDS;
const HARD_SCENARIO_SET = new Set(HARD_SCENARIO_IDS);
const SURVIVE_SEED_PREFIX = "@survive:";
const LEGACY_V1_SEED_TAG = "legacy-v1";

const ENCIRCLEMENT_RADIUS_M = 36.5;
const HARD_ENCIRCLEMENT_RADIUS_M = 36.5;
const CLEAR_POCKET_RADIUS_M = 38;
const HARD_CLEAR_POCKET_RADIUS_M = 39.5;
const BREAKOUT_POCKET_RADIUS_M = 34;
const MIN_SURVIVE_PEDESTRIANS = 16;
const TARGET_SURVIVE_PEDESTRIANS = 19;
const CAR_KINDS = Object.freeze(["sedan", "taxi", "suv", "van", "tuktuk"]);
const FULL_SIZE_CAR_KINDS = Object.freeze(["sedan", "taxi", "suv", "van"]);
const eventActors = new WeakMap();

export function releaseAiSurviveActors(world, run) {
  const actors = eventActors.get(run);
  if (!actors) return;
  for (let i = world.actors.length - 1; i >= 0; i--) {
    if (actors.has(world.actors[i])) world.actors.splice(i, 1);
  }
  eventActors.delete(run);
}

function createRng(seed) {
  return new Random(`${String(seed)}:ai-survive-v1`);
}

function hashSeedUint32(seed) {
  const text = String(seed ?? "ai-survive-01");
  let h = 2166136261;
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  h ^= h >>> 16;
  h = Math.imul(h, 0x85ebca6b);
  h ^= h >>> 13;
  h = Math.imul(h, 0xc2b2ae35);
  h ^= h >>> 16;
  return h >>> 0;
}

export function decodeSurviveSeed(rawSeed) {
  const raw = String(rawSeed ?? "ai-survive-01");
  if (raw.startsWith(SURVIVE_SEED_PREFIX)) {
    const rest = raw.slice(SURVIVE_SEED_PREFIX.length);
    const sep = rest.indexOf(":");
    if (sep > 0) {
      return {
        encodedScenario: rest.slice(0, sep),
        cleanSeed: (rest.slice(sep + 1) || "ai-survive-01").slice(0, 64),
      };
    }
  }
  return {
    encodedScenario: null,
    cleanSeed: raw.slice(0, 64),
  };
}

export function resolveAiSurviveScenarioTag(rawTag, cleanSeed = "ai-survive-01", options = {}) {
  const legacyV1 = options?.legacyV1 === true;
  const raw = typeof rawTag === "string" ? rawTag.trim() : "";
  let tag = raw;
  if (tag.startsWith("ai-survive:")) tag = tag.slice("ai-survive:".length).trim();
  if (tag === LEGACY_V1_SEED_TAG) return null;
  if (tag === "front-boxed" || tag === "front-boxed-gap") return "front-boxed-gap";
  if (tag === "pincer" || tag === "pincer-crossfire-gap") return "pincer-crossfire-gap";
  if (HARD_SCENARIO_SET.has(tag)) return tag;
  if (
    !tag ||
    tag === "auto-mix" ||
    tag === "ai-survive" ||
    tag === "ai-survive-encirclement"
  ) {
    if (legacyV1) return null;
    const idx = hashSeedUint32(`${cleanSeed}:auto-mix`) % SURVIVE_SCENARIO_IDS.length;
    return SURVIVE_SCENARIO_IDS[idx];
  }
  return null;
}

export function encodeSurviveSeed(cleanSeed, scenarioTag = null, options = {}) {
  const normalizedSeed = String(cleanSeed ?? "ai-survive-01").slice(0, 64);
  if (options?.legacyV1 === true && !scenarioTag) {
    return `${SURVIVE_SEED_PREFIX}${LEGACY_V1_SEED_TAG}:${normalizedSeed}`;
  }
  const resolvedTag = resolveAiSurviveScenarioTag(scenarioTag, normalizedSeed, options);
  if (!resolvedTag) return normalizedSeed;
  return `${SURVIVE_SEED_PREFIX}${resolvedTag}:${normalizedSeed}`;
}

function resolveSurviveOptions(options = {}, fallbackSeed = "ai-survive-01") {
  const rawSeed = options.seed ?? options.surviveSeed ?? fallbackSeed ?? "ai-survive-01";
  const { encodedScenario, cleanSeed } = decodeSurviveSeed(rawSeed);
  const legacyV1 = options.legacyV1 === true || encodedScenario === LEGACY_V1_SEED_TAG;
  const explicitRaw = options.scenario ?? options.scenarioId ?? options.archetype ?? encodedScenario;
  const resolvedTag = resolveAiSurviveScenarioTag(explicitRaw, cleanSeed, { legacyV1 });
  const isHardScenario = Boolean(resolvedTag && HARD_SCENARIO_SET.has(resolvedTag));
  return {
    cleanSeed,
    resolvedTag,
    isHardScenario,
    legacyV1,
  };
}

function copyActorPose(actor) {
  return {
    id: actor.id,
    type: actor.type,
    ...(actor.kind !== undefined ? { kind: actor.kind } : {}),
    ...(actor.vehicleKind !== undefined ? { vehicleKind: actor.vehicleKind } : {}),
    ...(actor.spec !== undefined ? { spec: actor.spec } : {}),
    x: actor.x,
    z: actor.z,
    y: actor.y ?? 0,
    heading: actor.heading,
    speed: actor.speed ?? 0,
    ...(actor.length !== undefined ? { length: actor.length } : {}),
    ...(actor.width !== undefined ? { width: actor.width } : {}),
    ...(actor.radius !== undefined ? { radius: actor.radius } : {}),
    ...(actor.steer !== undefined ? { steer: actor.steer } : {}),
    ...(actor.vehicleModel !== undefined ? { vehicleModel: actor.vehicleModel } : {}),
    ...(actor.ground ? { ground: { ...actor.ground } } : {}),
  };
}

function roadSpanM(road) {
  if (!road) return 0;
  return isDiagonalRoad(road) ? road.length : (road.max - road.min);
}

function buildStreetLanes(roads, car) {
  const pad = (car.length ?? VEHICLE.length) / 2 + 0.3;
  return roads
    .filter(
      (r) =>
        !r.parkingBay &&
        !r.supportApron &&
        roadSpanM(r) > pad * 2 &&
        r.width / 2 >= Math.abs(r.laneOffsetM ?? 0) + (car.width ?? VEHICLE.width) / 2 + 0.12,
    )
    .flatMap((road) =>
      (road.flow ? [road.flow] : [1, -1]).map((sign) => ({
        road,
        sign,
        low: (isDiagonalRoad(road) ? 0 : road.min) + pad,
        high: (isDiagonalRoad(road) ? road.length : road.max) - pad,
      })),
    );
}

function roadAlongBounds(road) {
  return isDiagonalRoad(road) ? { min: 0, max: road.length } : { min: road.min, max: road.max };
}

function poseAlongRoad(road, along, side = 1) {
  return isDiagonalRoad(road) ? roadPoseAt(road, along, side) : districtRoadPose(road, along, side);
}

function hasFlyoverWallNear(statics, x, z, radiusM = 34) {
  const r2 = radiusM * radiusM;
  for (let i = 0; i < statics.length; i++) {
    const s = statics[i];
    if (s?.kind !== "flyover-wall") continue;
    const dx = s.x - x;
    const dz = s.z - z;
    if (dx * dx + dz * dz <= r2) return true;
  }
  return false;
}

function discoverSurviveAnchorGroups(world) {
  const drivingRoads = (world.drivingRoads ?? []).filter(
    (r) => r && !r.parkingBay && !r.supportApron && (r.width ?? 0) >= 9 && roadSpanM(r) >= 70,
  );
  const byRoadId = new Map();

  for (const minWidth of [11.2, 9]) {
    byRoadId.clear();
    const candidates = drivingRoads.filter((r) => r.width >= minWidth);
    for (let i = 0; i < candidates.length; i++) {
      const anchorRoad = candidates[i];
      const boundsA = roadAlongBounds(anchorRoad);
      const signs = anchorRoad.flow ? [anchorRoad.flow] : [1, -1];
      for (let j = 0; j < candidates.length; j++) {
        if (i === j) continue;
        const crossRoad = candidates[j];
        if (crossRoad.id === anchorRoad.id || crossRoad.width < minWidth) continue;
        const hit = roadIntersection(anchorRoad, crossRoad, 0.5);
        if (!hit) continue;
        if (hasFlyoverWallNear(world.statics ?? [], hit.x, hit.z, 36)) continue;
        const boundsB = roadAlongBounds(crossRoad);
        if (hit.alongB - boundsB.min < 26 || boundsB.max - hit.alongB < 26) continue;
        for (const approachSign of signs) {
          const upstreamRoom =
            approachSign > 0 ? hit.alongA - boundsA.min : boundsA.max - hit.alongA;
          const downstreamRoom =
            approachSign > 0 ? boundsA.max - hit.alongA : hit.alongA - boundsA.min;
          if (upstreamRoom < 32 || downstreamRoom < 37) continue;
          let list = byRoadId.get(anchorRoad.id);
          if (!list) {
            list = [];
            byRoadId.set(anchorRoad.id, list);
          }
          list.push({
            anchorRoad,
            crossRoad,
            hit,
            approachSign,
          });
        }
      }
    }
    if (byRoadId.size >= 6) break;
  }

  return [...byRoadId.entries()]
    .sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))
    .map(([roadId, anchors]) => ({ roadId, anchors }));
}

function discoverHardScenarioAnchorGroups(world, scenarioId) {
  const minAnchorWidth = 13.0;
  const minCrossWidth = scenarioId === "cul-de-sac-trap" ? 11.4 : 11.2;
  const minUpstreamRoom =
    scenarioId === "pincer-crossfire"
      ? 38
      : scenarioId === "cul-de-sac-trap"
        ? 36
        : 32;
  const minDownstreamRoom =
    scenarioId === "cul-de-sac-trap"
      ? 32
      : scenarioId === "pincer-crossfire"
        ? 38
        : 46;

  const drivingRoads = (world.drivingRoads ?? []).filter(
    (r) => r && !r.parkingBay && !r.supportApron && (r.width ?? 0) >= 9 && roadSpanM(r) >= 75,
  );

  const collectForWidths = (reqAnchorW, reqCrossW, upRoom, downRoom, maxAbsDot = 1, primaryTier = false) => {
    const byRoadId = new Map();
    const anchorCandidates = drivingRoads.filter((r) => r.width >= reqAnchorW);
    const crossCandidates = drivingRoads.filter((r) => r.width >= reqCrossW);
    for (let i = 0; i < anchorCandidates.length; i++) {
      const anchorRoad = anchorCandidates[i];
      const frameA = roadFrame(anchorRoad);
      const boundsA = roadAlongBounds(anchorRoad);
      const signs = anchorRoad.flow ? [anchorRoad.flow] : [1, -1];
      for (let j = 0; j < crossCandidates.length; j++) {
        const crossRoad = crossCandidates[j];
        if (crossRoad.id === anchorRoad.id) continue;
        const frameB = roadFrame(crossRoad);
        if (Math.abs(frameA.ux * frameB.ux + frameA.uz * frameB.uz) > maxAbsDot) continue;
        const hit = roadIntersection(anchorRoad, crossRoad, 0.5);
        if (!hit) continue;
        if (hasFlyoverWallNear(world.statics ?? [], hit.x, hit.z, 38)) continue;
        const boundsB = roadAlongBounds(crossRoad);
        if (hit.alongB - boundsB.min < 32 || boundsB.max - hit.alongB < 32) continue;
        for (const approachSign of signs) {
          const upstreamRoom =
            approachSign > 0 ? hit.alongA - boundsA.min : boundsA.max - hit.alongA;
          const downstreamRoom =
            approachSign > 0 ? boundsA.max - hit.alongA : hit.alongA - boundsA.min;
          if (upstreamRoom < upRoom || downstreamRoom < downRoom) continue;
          let list = byRoadId.get(anchorRoad.id);
          if (!list) {
            list = [];
            byRoadId.set(anchorRoad.id, list);
          }
          list.push({
            anchorRoad,
            crossRoad,
            hit,
            approachSign,
          });
        }
      }
    }
    return [...byRoadId.entries()]
      .sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))
      .map(([roadId, anchors]) => ({
        roadId,
        width: anchors[0]?.anchorRoad?.width ?? 0,
        primaryTier,
        anchors,
      }));
  };

  const primaryWide =
    scenarioId === "cul-de-sac-trap"
      ? collectForWidths(minAnchorWidth, minCrossWidth, minUpstreamRoom, minDownstreamRoom, 0.32, true)
      : collectForWidths(minAnchorWidth, minCrossWidth, minUpstreamRoom, minDownstreamRoom, 1, true);
  const primaryFallback =
    scenarioId === "cul-de-sac-trap"
      ? collectForWidths(minAnchorWidth, minCrossWidth, minUpstreamRoom, minDownstreamRoom)
      : [];
  const secondaryAvenue = collectForWidths(
    11.2,
    9.0,
    Math.max(34, minUpstreamRoom - 2),
    Math.max(32, minDownstreamRoom - 4),
  );
  const seenRoads = new Set(primaryWide.map((g) => g.roadId));
  const merged = [...primaryWide];
  for (const g of [...primaryFallback, ...secondaryAvenue]) {
    if (!seenRoads.has(g.roadId)) {
      seenRoads.add(g.roadId);
      merged.push(g);
    }
  }
  return merged;
}

export function buildAiSurvivePursuitConfig(options = {}) {
  const level = clamp(Math.round(Number(options.difficulty ?? options.level ?? 5) || 5), 3, 5);
  const { cleanSeed, resolvedTag, legacyV1 } = resolveSurviveOptions(options, "ai-survive-01");
  const isGauntlet = resolvedTag === "relentless-gauntlet";
  const defaultMaxPatrols = legacyV1 ? 10 : 22;
  const maxActivePatrols = legacyV1
    ? clamp(
        Math.round(Number(options.maxActivePatrols ?? defaultMaxPatrols) || defaultMaxPatrols),
        8,
        22,
      )
    : clamp(
        Math.max(22, Math.round(Number(options.maxActivePatrols ?? 22) || 22)),
        22,
        28,
      );
  const encodedSeed = encodeSurviveSeed(cleanSeed, resolvedTag, { legacyV1 });
  const crazyMode =
    options.crazyMode !== undefined
      ? options.crazyMode
      : isGauntlet
        ? METRO_CRAZY_ASSAULT
        : undefined;
  return {
    ruleset: "dispatch-v1",
    damageFeedback: DISPATCH_DAMAGE_FEEDBACK,
    wantedLevelStart: level,
    wantedLevelMax: 5,
    maxActivePatrols,
    curbSupport: METRO_CITY_CURBS,
    chasePresence: AGGRESSIVE_CHASE_PRESENCE,
    cityPackPressure: CITY_SUSTAINED_PACK,
    tacticalPursuit: TACTICAL_PURSUIT_MODE,
    policeFairness: CITY_FAIR_POLICE,
    chasePaceProfile: HIGH_TEMPO_CHASE_PROFILE,
    chaseWeavingProfile: "asphalt-weave-v1",
    ...(level >= 4 ? { routeMemory: OBSERVED_CORRIDOR_RETREAT } : {}),
    patrolTrafficPreview: PATROL_TRAFFIC_PREVIEW,
    patrolChainYield: PATROL_LATERAL_YIELD,
    pursuitAggression: RELENTLESS_RAM_PURSUIT,
    ...(crazyMode ? { crazyMode } : {}),
    surviveMode: AI_SURVIVE_MODE,
    surviveSeed: encodedSeed,
    ...(Number.isFinite(options.episodeMaxSeconds) && options.episodeMaxSeconds > 0
      ? { episodeMaxSeconds: options.episodeMaxSeconds }
      : {}),
  };
}

function relocateDistantVehicle(world, vehicle, origin, occupied, rng) {
  const spawns = world.district?.trafficSpawns ?? [];
  const startIdx = Math.floor(rng.next() * Math.max(1, spawns.length));
  for (let n = 0; n < spawns.length; n++) {
    const spawn = spawns[(startIdx + n) % spawns.length];
    if (Math.hypot(spawn.x - origin.x, spawn.z - origin.z) < 52) continue;
    const candidate = { ...vehicle, x: spawn.x, z: spawn.z, heading: spawn.heading };
    if (!bodyOnRoad(candidate, world.roads, 0.16)) continue;
    if (world.statics.some((s) => overlaps(candidate, s, 0.25))) continue;
    if (occupied.some((other) => other !== vehicle && overlaps(candidate, other, 0.45))) continue;
    Object.assign(vehicle, {
      x: spawn.x,
      z: spawn.z,
      heading: spawn.heading,
      speed: 0,
      steer: 0,
      cursor: 0,
      path: [],
      wait: 0,
      reason: "ready",
      blockedBy: null,
    });
    seedVehicleMotion(vehicle);
    if (typeof world.assignTrafficRoute === "function") {
      world.assignTrafficRoute(vehicle);
    }
    vehicle.previous = copyActorPose(vehicle);
    return true;
  }

  const roads = (world.drivingRoads ?? []).filter(
    (r) => !r.parkingBay && !r.supportApron && (r.width ?? 0) >= 9 && roadSpanM(r) >= 60,
  );
  for (let attempt = 0; attempt < 96; attempt++) {
    const road = roads[attempt % Math.max(1, roads.length)];
    if (!road) break;
    const bounds = roadAlongBounds(road);
    const along = rng.range(bounds.min + 12, bounds.max - 12);
    const side = road.flow || (rng.next() < 0.5 ? 1 : -1);
    const p = poseAlongRoad(road, along, side);
    if (Math.hypot(p.x - origin.x, p.z - origin.z) < 52) continue;
    const candidate = { ...vehicle, x: p.x, z: p.z, heading: p.heading };
    if (!bodyOnRoad(candidate, world.roads, 0.16)) continue;
    if (world.statics.some((s) => overlaps(candidate, s, 0.25))) continue;
    if (occupied.some((other) => other !== vehicle && overlaps(candidate, other, 0.45))) continue;
    Object.assign(vehicle, {
      x: p.x,
      z: p.z,
      heading: p.heading,
      speed: 0,
      steer: 0,
      cursor: 0,
      path: [],
      wait: 0,
      reason: "ready",
      blockedBy: null,
    });
    seedVehicleMotion(vehicle);
    vehicle.previous = copyActorPose(vehicle);
    return true;
  }
  return false;
}

function relocateDistantPedestrian(world, person, origin, occupied, rng) {
  const pool = world.district?.pedestrianSpawnPool ?? world.district?.pedestrianSpawns ?? [];
  const startIdx = Math.floor(rng.next() * Math.max(1, pool.length));
  for (let n = 0; n < pool.length; n++) {
    const spawn = pool[(startIdx + n) % pool.length];
    if (Math.hypot(spawn.x - origin.x, spawn.z - origin.z) < 46) continue;
    const road = world.drivingRoads.find((item) => item.id === spawn.roadId) ?? person.road;
    const candidate = { ...person, x: spawn.x, z: spawn.z };
    if (pointOnRoad(candidate, world.roads)) continue;
    if (world.statics.some((s) => overlaps(candidate, s, 0.18))) continue;
    if (occupied.some((other) => other !== person && overlaps(candidate, other, 0.35))) continue;
    Object.assign(person, {
      x: spawn.x,
      z: spawn.z,
      along: spawn.along ?? person.along,
      side: spawn.side ?? person.side,
      roadId: spawn.roadId ?? person.roadId,
      walkwayId: spawn.walkwayId ?? person.walkwayId,
      heading: spawn.heading ?? person.heading,
      road,
      speed: 0,
      crossing: false,
      pause: 0,
      wait: 0,
      target: null,
      walkRoute: null,
    });
    person.previous = copyActorPose(person);
    return true;
  }
  return false;
}

function escapeCorridorClear(world, egoProbe, origin, fwdX, fwdZ, rightX, rightZ, gapSide, blockers) {
  const waypoints = [
    [2.6, gapSide * 0.40, gapSide * 0.18],
    [5.4, gapSide * 1.45, gapSide * 0.28],
    [8.2, gapSide * 2.36, gapSide * 0.18],
    [10.8, gapSide * 2.68, gapSide * 0.05],
    [13.8, gapSide * 2.78, 0],
    [17.5, gapSide * 2.78, 0],
    [21.5, gapSide * 2.78, 0],
  ];
  for (const [fwd, right, yawOff] of waypoints) {
    const probe = {
      ...egoProbe,
      x: origin.x + fwdX * fwd + rightX * right,
      z: originZAt(origin, fwdZ, rightZ, fwd, right),
      heading: origin.heading + yawOff,
      steer: 0,
    };
    if (!bodyOnRoad(probe, world.roads, 0.06)) return false;
    if (world.statics.some((s) => overlaps(probe, s, 0.22))) return false;
    if (blockers.some((b) => overlaps(probe, b, 0.28))) return false;
  }
  // Also verify rear pocket (>= 11 m behind ego) is clear for Reverse + J-turn breakout.
  for (const rearM of [-3.2, -6.4, -9.6, -12.2]) {
    const probe = {
      ...egoProbe,
      x: origin.x + fwdX * rearM,
      z: origin.z + fwdZ * rearM,
      heading: origin.heading,
      steer: 0,
    };
    if (!bodyOnRoad(probe, world.roads, 0.06)) return false;
    if (world.statics.some((s) => overlaps(probe, s, 0.2))) return false;
    if (blockers.some((b) => overlaps(probe, b, 0.25))) return false;
  }
  return true;
}

function originZAt(origin, fwdZ, rightZ, fwd, right) {
  return origin.z + fwdZ * fwd + rightZ * right;
}

function straightLineHitsBlocker(egoProbe, origin, fwdX, fwdZ, frontBlocker) {
  for (let fwd = 3.0; fwd <= 12.2; fwd += 0.8) {
    const probe = {
      ...egoProbe,
      x: origin.x + fwdX * fwd,
      z: origin.z + fwdZ * fwd,
      heading: origin.heading,
      steer: 0,
    };
    if (overlaps(probe, frontBlocker, -0.05)) return true;
  }
  return false;
}

function buildArchetypeSlots(anchor, origin, gapSide, archetype, rng) {
  const { crossRoad, hit } = anchor;
  const fwdX = Math.sin(origin.heading);
  const fwdZ = Math.cos(origin.heading);
  const rightX = Math.cos(origin.heading);
  const rightZ = -Math.sin(origin.heading);
  const frameB = roadFrame(crossRoad);
  const boundsB = roadAlongBounds(crossRoad);

  const localSlot = (role, forwardM, rightM, headingRad, speedMps, extra = {}) => ({
    role,
    x: origin.x + fwdX * forwardM + rightX * rightM,
    z: origin.z + fwdZ * forwardM + rightZ * rightM,
    heading: headingRad,
    speed: speedMps,
    ...extra,
  });

  // Determine which along-sign on crossRoad lies on +gapSide vs -gapSide of ego.
  const plusArmPt = roadPointAt(crossRoad, clamp(hit.alongB + 15, boundsB.min + 4, boundsB.max - 4), 0);
  const plusArmRight = (plusArmPt.x - origin.x) * rightX + (plusArmPt.z - origin.z) * rightZ;
  const gapArmSign = plusArmRight * gapSide >= 0 ? 1 : -1;
  const closedArmSign = -gapArmSign;

  const crossSlot = (role, armSign, distFromHitM, rightOfTravelM, speedMps, extra = {}) => {
    const along = clamp(hit.alongB + armSign * distFromHitM, boundsB.min + 5, boundsB.max - 5);
    const moveHeading = Math.atan2(-armSign * frameB.ux, -armSign * frameB.uz);
    const center = roadPointAt(crossRoad, along, 0);
    const moveRightX = Math.cos(moveHeading);
    const moveRightZ = -Math.sin(moveHeading);
    return {
      role,
      x: center.x + moveRightX * rightOfTravelM,
      z: center.z + moveRightZ * rightOfTravelM,
      heading: moveHeading,
      speed: speedMps,
      ...extra,
    };
  };

  if (archetype === "front-boxed-gap") {
    return [
      localSlot(
        "roadblock",
        rng.range(11.9, 12.5),
        -gapSide * 0.38,
        origin.heading + Math.PI + gapSide * 0.08,
        0,
        { primaryFrontBlocker: true },
      ),
      localSlot("roadblock", 12.25, gapSide * 5.40, origin.heading + Math.PI, 0, { gateEdge: true }),
      localSlot(
        "roadblock",
        rng.range(11.1, 11.6),
        -gapSide * 3.15,
        origin.heading + Math.PI - gapSide * 0.10,
        0,
      ),
      // Stagger the closed side of the gate so a second stationary car doesn't hide an open lane.
      localSlot(
        "roadblock",
        rng.range(21.3, 23.7),
        -gapSide * 3.2,
        origin.heading + Math.PI,
        0,
      ),
      // 4. Closed-side cross-street flanker patrol
      crossSlot("patrol", closedArmSign, rng.range(15.2, 17.0), 1.8, rng.range(6.0, 8.0), {
        aiState: "FLANK",
        squadRole: "FLANKER",
      }),
      // 5. Gap-side cross-street flanker patrol (set deeper so escape gap & turn stay wide open)
      crossSlot("patrol", gapArmSign, rng.range(19.2, 20.8), -2.0, rng.range(4.0, 5.2), {
        aiState: "FLANK",
        squadRole: "FLANKER",
      }),
      // 6. Rear-offset primary chaser patrol (leaves >= 14 m rear center/gap pocket clear)
      localSlot(
        "patrol",
        -rng.range(17.5, 19.2),
        -gapSide * 2.25,
        origin.heading,
        rng.range(7.8, 11.2),
        { aiState: "PURSUIT", squadRole: "PRIMARY_CHASER" },
      ),
      // 8. Rear +gapSide converging crazy/ambient car (gives ego 1.8s window to accelerate into gap)
      localSlot(
        "ambient",
        -rng.range(20.5, 22.8),
        gapSide * 2.15,
        origin.heading,
        rng.range(4.2, 6.2),
      ),
      // 9. Close -gapSide flanker squeezing the pocket (behind closed-side lane, ~1.8s closing window)
      localSlot(
        "ambient",
        -rng.range(13.8, 15.6),
        -gapSide * 3.35,
        origin.heading,
        rng.range(3.8, 5.6),
      ),
      // 10. Closed-side cross-street second wave contender
      crossSlot("ambient", closedArmSign, rng.range(18.0, 20.2), -2.0, rng.range(4.8, 7.2)),
      // Rear pursuit toward the open side of the gate.
      localSlot(
        "patrol",
        -rng.range(22.0, 23.8),
        gapSide * 3.45,
        origin.heading,
        rng.range(7.5, 9.0),
        { aiState: "PURSUIT", squadRole: "SUPPORT" },
      ),
    ];
  }

  // Archetype 2: "pincer-crossfire-gap"
  return [
    // 1. Front-center roadblock directly on steer=0 line at ~10.3 m
    localSlot(
      "roadblock",
      rng.range(12.1, 12.7),
      -gapSide * 0.40,
      origin.heading + Math.PI + gapSide * 0.10,
      0,
      { primaryFrontBlocker: true },
    ),
    localSlot("roadblock", 12.6, gapSide * 5.40, origin.heading + Math.PI, 0, { gateEdge: true }),
    localSlot("roadblock", 11.6, -gapSide * 3.25, origin.heading + Math.PI, 0),
    // Closed-side reinforcement holding the far side of the gate.
    localSlot(
      "roadblock",
      rng.range(22.5, 23.8),
      -gapSide * 3.2,
      origin.heading + Math.PI,
      0,
    ),
    // 3. Closed-side crossfire patrol
    crossSlot("patrol", closedArmSign, rng.range(15.0, 16.8), 1.7, rng.range(6.4, 8.6), {
      aiState: "FLANK",
      squadRole: "FLANKER",
    }),
    // 4. Gap-side crossfire patrol (deeper to leave the 3.5m diagonal escape slot clear)
    crossSlot("patrol", gapArmSign, rng.range(19.2, 20.8), -2.1, rng.range(4.0, 5.2), {
      aiState: "FLANK",
      squadRole: "FLANKER",
    }),
    // 5. Rear-closed chaser patrol
    localSlot(
      "patrol",
      -rng.range(17.6, 19.4),
      -gapSide * 1.95,
      origin.heading,
      rng.range(8.0, 11.4),
      { aiState: "PURSUIT", squadRole: "PRIMARY_CHASER" },
    ),
    // 6. Rear-gap chaser patrol
    localSlot(
      "patrol",
      -rng.range(20.5, 22.8),
      gapSide * 2.25,
      origin.heading,
      rng.range(4.8, 7.2),
      { aiState: "PURSUIT", squadRole: "SUPPORT" },
    ),
    // 8. Close -gapSide pocket flanker
    localSlot(
      "ambient",
      -rng.range(13.6, 15.4),
      -gapSide * 3.35,
      origin.heading,
      rng.range(4.0, 5.8),
    ),
    // 9. Closed-side cross-arm second wave
    crossSlot("ambient", closedArmSign, rng.range(17.8, 20.0), -2.0, rng.range(6.2, 9.2)),
    // 10. Far oncoming junction interceptor
    localSlot(
      "ambient",
      rng.range(20.8, 23.2),
      -gapSide * 2.6,
      origin.heading + Math.PI,
      rng.range(6.5, 9.5),
    ),
    // 11. Gap-side cross-arm outer wave (backup slot)
    crossSlot("ambient", gapArmSign, rng.range(19.2, 21.0), 1.9, rng.range(5.8, 8.6)),
  ];
}

function ensureMinimumPatrolPool(world, state, targetCount, rng) {
  const maxCap = Math.max(targetCount, state.gta?.config?.maxActivePatrols ?? targetCount);
  while (state.patrols.size < Math.min(targetCount, maxCap)) {
    const mod = state.patrols.size % 5;
    const unitType = mod === 4 ? "swat" : mod % 2 === 1 ? "interceptor" : "patrol";
    const id = `street-pursuit-${state.run}-gta-${++state.gta.serial}`;
    const car = world.makeVehicle(
      id,
      GTA_PATROL_PROFILES[unitType].kind,
      { x: world.player.x, z: world.player.z, heading: world.player.heading },
      rng,
    );
    initializeGtaPatrol(car, unitType, state);
    car.gtaAI.lanes = buildStreetLanes(world.drivingRoads, car);
    initializeDistrictActor({ environment: world.environment, rng }, car);
    if (car.district) car.district.nextLoadingDistanceM = Infinity;
    car.previous = copyActorPose(car);
    state.patrols.add(car);
    world.actors.push(car);
  }
}

function ensureMinimumAmbientVehicles(world, state, neededCount, rng) {
  const parkedSlotIds = state.crazy?.parking?.slots;
  const ambient = world.actors.filter(
    (a) =>
      a.type === "vehicle" &&
      a !== world.player &&
      !state.patrols.has(a) &&
      !(parkedSlotIds && parkedSlotIds.has(a.id)),
  );
  let idx = 0;
  while (ambient.length < neededCount) {
    const kind = CAR_KINDS[idx % CAR_KINDS.length];
    const id = `survive-ambient-car-${state.run}-${++idx}`;
    const car = world.makeVehicle(
      id,
      kind,
      { x: world.player.x, z: world.player.z, heading: world.player.heading },
      rng,
    );
    initializeDistrictActor({ environment: world.environment, rng }, car);
    if (car.district) car.district.nextLoadingDistanceM = Infinity;
    car.previous = copyActorPose(car);
    world.actors.push(car);
    eventActors.get(state).add(car);
    ambient.push(car);
  }
  return ambient;
}

function planAmbientConvergence(world, state, car, origin, anchorRoad, approachSign, stationaryWing) {
  clearVehicleMotion(car);
  car.steer = 0;
  car.wait = 0;
  car.blockedBy = null;
  if (stationaryWing) {
    car.speed = 0;
    car.path = [];
    car.cursor = 0;
    car.parking = null;
    car.reason = "holding";
    if (car.district) {
      car.district.loadingUntilTick = world.tick + 900;
      car.district.nextLoadingDistanceM = Infinity;
    }
    if (state.crazy?.cars?.has(car)) {
      const entry = state.crazy.cars.get(car);
      entry.pullout = null;
      entry.curbPullout = false;
      entry.next = world.tick + 900;
      entry.chasePath = [];
      entry.target = null;
    }
    return;
  }

  if (car.district) {
    car.district.loadingUntilTick = null;
    car.district.nextLoadingDistanceM = Infinity;
  }
  const boundsA = roadAlongBounds(anchorRoad);
  const fwdX = Math.sin(origin.heading);
  const fwdZ = Math.cos(origin.heading);
  const relFwd = (car.x - origin.x) * fwdX + (car.z - origin.z) * fwdZ;
  const aimSign = relFwd > 4 ? -approachSign : approachSign;
  const originAlong = isDiagonalRoad(anchorRoad)
    ? (origin.x - anchorRoad.x1) * anchorRoad.ux + (origin.z - anchorRoad.z1) * anchorRoad.uz
    : anchorRoad.axis === "z"
      ? origin.z
      : origin.x;
  const goalAlong = clamp(originAlong + aimSign * 22, boundsA.min + 6, boundsA.max - 6);
  const goalSide = anchorRoad.flow || aimSign;
  const goal = { ...poseAlongRoad(anchorRoad, goalAlong, goalSide), roadId: anchorRoad.id };
  const route = world.district ? planDistrictRoute(world.district, car, goal) : [];
  if (route.length > 2) {
    for (const pt of route) Object.freeze(pt);
    Object.freeze(route);
    markImmutablePath(route);
    car.path = route;
    car.cursor = 0;
  } else {
    car.path = [];
    car.cursor = 0;
  }
  car.parking = null;
  car.reason = "driving";
  if (state.crazy) {
    let entry = state.crazy.cars.get(car);
    if (!entry) {
      entry = {
        home: car.path,
        homeCursor: 0,
        x: car.x,
        z: car.z,
        next: world.tick,
        index: state.crazy.cars.size,
        chasePath: car.path.length > 2 ? car.path : null,
        target: origin,
        tries: 0,
      };
      state.crazy.cars.set(car, entry);
    } else {
      entry.pullout = null;
      entry.curbPullout = false;
      entry.chasePath = car.path.length > 2 ? car.path : null;
      entry.target = origin;
      entry.next = world.tick + 12;
    }
    state.crazy.actorCount = world.actors.length;
  }
}

function planStraightLaneHold(world, state, car, anchorRoad, approachSign, maxSpeedMps) {
  car.steer = 0;
  car.wait = 0;
  car.blockedBy = null;
  car.parking = null;
  car.reason = "driving";
  if (Number.isFinite(maxSpeedMps) && maxSpeedMps > 0) {
    car.maxSpeed = maxSpeedMps;
  }
  if (car.district) {
    car.district.loadingUntilTick = null;
    car.district.nextLoadingDistanceM = Infinity;
  }
  const boundsA = roadAlongBounds(anchorRoad);
  const carAlong = isDiagonalRoad(anchorRoad)
    ? (car.x - anchorRoad.x1) * anchorRoad.ux + (car.z - anchorRoad.z1) * anchorRoad.uz
    : anchorRoad.axis === "z"
      ? car.z
      : car.x;
  const maxRunM =
    approachSign > 0
      ? Math.max(12, boundsA.max - 6 - carAlong)
      : Math.max(12, carAlong - (boundsA.min + 6));
  const dirX = Math.sin(car.heading);
  const dirZ = Math.cos(car.heading);
  const pts = [];
  for (const stepM of [0, 18, 36, 54, 72]) {
    const d = Math.min(stepM, maxRunM);
    const pt = { x: car.x + dirX * d, z: car.z + dirZ * d };
    Object.freeze(pt);
    pts.push(pt);
    if (d >= maxRunM) break;
  }
  if (pts.length >= 2) {
    Object.freeze(pts);
    markImmutablePath(pts);
    car.path = pts;
    car.cursor = 0;
  } else {
    car.path = [];
    car.cursor = 0;
  }
  if (state.crazy?.cars?.has(car)) {
    const entry = state.crazy.cars.get(car);
    entry.pullout = null;
    entry.curbPullout = false;
    entry.next = world.tick + 900;
    entry.chasePath = car.path.length >= 2 ? car.path : null;
    entry.target = null;
  }
  seedVehicleMotion(car);
}

function sampleStagedVehicleSurface(world, body) {
  if (!world?.terrain || !body) return null;
  const surface = sampleCitySurface(world.terrain, body.x, body.z, body.heading ?? 0);
  if (world.terrain.flyover) {
    body.ground = sampleVehicleGround(world.terrain, body);
  }
  return surface;
}

function stageCrosswalkHazardPedestrians(world, state, anchor, origin, gapSide, ringCars, rng) {
  const fwdX = Math.sin(origin.heading);
  const fwdZ = Math.cos(origin.heading);
  const rightX = Math.cos(origin.heading);
  const rightZ = -Math.sin(origin.heading);
  const roadCenterPos = roadPointAt(
    anchor.anchorRoad,
    isDiagonalRoad(anchor.anchorRoad)
      ? (origin.x - anchor.anchorRoad.x1) * anchor.anchorRoad.ux +
        (origin.z - anchor.anchorRoad.z1) * anchor.anchorRoad.uz
      : anchor.anchorRoad.axis === "z"
        ? origin.z
        : origin.x,
    0,
  );
  const centerRightFromOrigin =
    (roadCenterPos.x - origin.x) * rightX + (roadCenterPos.z - origin.z) * rightZ;
  const curbRightFromOrigin =
    centerRightFromOrigin - gapSide * (anchor.anchorRoad.width / 2 + 1.75);

  const forwardBands = [15.2, 16.0, 16.8, 17.6];
  const crosswalkPeds = [];

  for (let idx = 0; idx < forwardBands.length; idx++) {
    let chosen = null;
    for (const fwdDelta of [0, -0.35, 0.35, -0.65, 0.65]) {
      const fwdM = clamp(forwardBands[idx] + fwdDelta, 15.2, 17.6);
      const rightM = -gapSide * clamp(3.45 + (idx % 2) * 0.52 + rng.range(0, 0.42), 3.45, 4.45);
      // Keep crossing pedestrians strictly on -gapSide * (3.45 .. 4.45 m), well clear of the S-weave channel
      if (Math.abs(rightM - gapSide * 1.45) < 4.5) continue;
      const sx = origin.x + fwdX * fwdM + rightX * rightM;
      const sz = origin.z + fwdZ * fwdM + rightZ * rightM;
      const tx = origin.x + fwdX * fwdM + rightX * curbRightFromOrigin;
      const tz = origin.z + fwdZ * fwdM + rightZ * curbRightFromOrigin;
      const pProbe = { type: "pedestrian", x: sx, z: sz, radius: 0.34 };
      const tProbe = { type: "pedestrian", x: tx, z: tz, radius: 0.34 };
      if (!pointOnRoad(pProbe, [anchor.anchorRoad])) continue;
      if (pointOnRoad(tProbe, world.roads)) continue;
      if (world.statics.some((s) => overlaps(pProbe, s, 0.25) || overlaps(tProbe, s, 0.2))) continue;
      if (!walkSegmentClear(pProbe, pProbe, tProbe, world.statics, 0.16)) continue;
      if (overlaps(pProbe, world.player, 2.5)) continue;
      if (ringCars.some((car) => overlaps(pProbe, car, 1.8))) continue;
      if (crosswalkPeds.some((other) => distance(pProbe, other) < 1.5)) continue;
      chosen = { sx, sz, tx, tz, fwdM };
      break;
    }
    if (!chosen) continue;

    const walkSpeed = rng.range(1.24, 1.62);
    const heading = Math.atan2(chosen.tx - chosen.sx, chosen.tz - chosen.sz);
    const person = createPedestrian({
      id: `survive-crosswalk-ped-${state.run}-${idx + 1}`,
      kind: PEOPLE_MODELS[idx % PEOPLE_MODELS.length],
      x: chosen.sx,
      z: chosen.sz,
      road: anchor.anchorRoad,
      roadId: anchor.anchorRoad.id,
      heading,
      walkSpeed,
      speed: walkSpeed,
      phase: rng.next(),
      crossing: true,
      target: { x: chosen.tx, z: chosen.tz },
      reason: "walking",
      motionMode: "ambient",
    });
    initializeDistrictActor({ environment: world.environment, rng }, person);
    Object.assign(person, {
      x: chosen.sx,
      z: chosen.sz,
      heading,
      walkHeading: heading,
      target: { x: chosen.tx, z: chosen.tz },
      walkRoute: [{ x: chosen.tx, z: chosen.tz }],
      walkSpeed,
      speed: walkSpeed,
      crossing: true,
      pause: 0,
      wait: 0,
      reason: "walking",
      motionMode: "ambient",
    });
    if (person.district) {
      person.district.yieldAtCurb = false;
      person.district.holdAtTarget = true;
      person.district.routeConstrained = true;
      person.district.stage = "ready";
    }
    enableNaturalPedestrian(person);
    person.previous = copyActorPose(person);
    world.actors.push(person);
    eventActors.get(state).add(person);
    crosswalkPeds.push(person);
  }

  return crosswalkPeds;
}

function buildHardScenarioTemplates(anchor, origin, gapSide, scenarioId, rng) {
  const { anchorRoad, crossRoad, hit } = anchor;
  const fwdX = Math.sin(origin.heading);
  const fwdZ = Math.cos(origin.heading);
  const rightX = Math.cos(origin.heading);
  const rightZ = -Math.sin(origin.heading);
  const frameB = roadFrame(crossRoad);
  const boundsB = roadAlongBounds(crossRoad);

  const localSlot = (role, forwardM, rightM, headingRad, speedMps, extra = {}) => ({
    role,
    x: origin.x + fwdX * forwardM + rightX * rightM,
    z: origin.z + fwdZ * forwardM + rightZ * rightM,
    heading: headingRad,
    speed: speedMps,
    ...extra,
  });

  const plusArmPt = roadPointAt(crossRoad, clamp(hit.alongB + 15, boundsB.min + 4, boundsB.max - 4), 0);
  const plusArmRight = (plusArmPt.x - origin.x) * rightX + (plusArmPt.z - origin.z) * rightZ;
  const gapArmSign = plusArmRight * gapSide >= 0 ? 1 : -1;
  const closedArmSign = -gapArmSign;

  const crossSlot = (role, armSign, distFromHitM, rightOfTravelM, speedMps, extra = {}) => {
    const along = clamp(hit.alongB + armSign * distFromHitM, boundsB.min + 5, boundsB.max - 5);
    const moveHeading = Math.atan2(-armSign * frameB.ux, -armSign * frameB.uz);
    const center = roadPointAt(crossRoad, along, 0);
    const moveRightX = Math.cos(moveHeading);
    const moveRightZ = -Math.sin(moveHeading);
    return {
      role,
      x: center.x + moveRightX * rightOfTravelM,
      z: center.z + moveRightZ * rightOfTravelM,
      heading: moveHeading,
      speed: speedMps,
      ...extra,
    };
  };

  if (scenarioId === "cul-de-sac-trap") {
    const roadW = anchorRoad.width ?? 13.0;
    const wallFwd = rng.range(11.5, 11.85);
    const outerWallR = roadW >= 12.2 ? 4.8 : clamp(roadW * 0.5 - 1.15, 4.35, 4.8);
    const row2Fwd = rng.range(17.0, 17.55);
    const cornerFwd = rng.range(6.0, 6.25);
    const cornerR = clamp(roadW * 0.5 - 1.48, 4.35, 4.95);

    return [
      // Row 1 Sealed Wall (+11.5 .. +12.1 m): 5 bumper-to-bumper cruisers across [-4.8, -2.4, 0.0, +2.4, +4.8] m
      localSlot("roadblock", wallFwd, 0.0, origin.heading + Math.PI, 0, {
        primaryFrontBlocker: true,
        required: true,
        unfreezeTickLimit: 210,
        preferStandardFootprint: true,
      }),
      localSlot("roadblock", wallFwd + 0.12, -2.4, origin.heading + Math.PI, 0, {
        required: true,
        unfreezeTickLimit: 210,
        preferStandardFootprint: true,
      }),
      localSlot("roadblock", wallFwd + 0.12, 2.4, origin.heading + Math.PI, 0, {
        required: true,
        unfreezeTickLimit: 210,
        preferStandardFootprint: true,
      }),
      localSlot("roadblock", wallFwd + 0.24, -outerWallR, origin.heading + Math.PI, 0, {
        required: true,
        unfreezeTickLimit: 210,
        preferStandardFootprint: true,
      }),
      localSlot("roadblock", wallFwd + 0.24, outerWallR, origin.heading + Math.PI, 0, {
        gateEdge: true,
        required: true,
        unfreezeTickLimit: 210,
        preferStandardFootprint: true,
      }),
      // Row 2 Backup Fortress (+17.0 .. +17.8 m): 4 staggered cruisers across [-3.6, -1.2, +1.2, +3.6] m
      localSlot("roadblock", row2Fwd, -1.2, origin.heading + Math.PI, 0, {
        required: true,
        chicaneGate2: true,
        preferStandardFootprint: true,
      }),
      localSlot("roadblock", row2Fwd, 1.2, origin.heading + Math.PI, 0, {
        required: true,
        chicaneGate2: true,
        preferStandardFootprint: true,
      }),
      localSlot("roadblock", row2Fwd + 0.22, -3.6, origin.heading + Math.PI, 0, {
        required: true,
        chicaneGate2: true,
        preferStandardFootprint: true,
      }),
      localSlot("roadblock", row2Fwd + 0.22, 3.6, origin.heading + Math.PI, 0, {
        required: true,
        chicaneGate2: true,
        preferStandardFootprint: true,
      }),
      // Close Corner Wing cruisers (+6.0 .. +6.25 m, right = ±4.95 m, nearestEncirclerM <= 8.0 m)
      localSlot("roadblock", cornerFwd, -cornerR, origin.heading + Math.PI - 0.15, 0, {
        required: true,
        minDistOriginM: 6.4,
        unfreezeTickLimit: 210,
        preferStandardFootprint: true,
      }),
      localSlot("roadblock", cornerFwd, cornerR, origin.heading + Math.PI + 0.15, 0, {
        required: true,
        minDistOriginM: 6.4,
        unfreezeTickLimit: 210,
        preferStandardFootprint: true,
      }),
      // 2 Closed-arm cross-street roadblock cruisers sealing closedArmSign (~14m); gapArmSign stays 100% clear
      crossSlot("roadblock", closedArmSign, rng.range(13.8, 14.5), 1.55, 0, {
        unfreezeTickLimit: 210,
        preferStandardFootprint: true,
      }),
      crossSlot("roadblock", closedArmSign, rng.range(14.0, 14.7), -1.55, 0, {
        unfreezeTickLimit: 210,
        preferStandardFootprint: true,
      }),
      // 6 Rear Pursuit Wave cruisers (-28.0 .. -35.1 m, ~2.3s dispatch launch -> ~4.2s K-Turn window for 4.84m Microbus & SUV)
      localSlot(
        "roadblock",
        -rng.range(28.0, 28.7),
        -2.65,
        origin.heading,
        0,
        { unfreezeTickLimit: 138, squadRole: "PRIMARY_CHASER", required: true, preferStandardFootprint: true },
      ),
      localSlot(
        "roadblock",
        -rng.range(28.1, 28.8),
        2.65,
        origin.heading,
        0,
        { unfreezeTickLimit: 138, squadRole: "SUPPORT", required: true, preferStandardFootprint: true },
      ),
      localSlot(
        "roadblock",
        -rng.range(28.8, 29.5),
        0.0,
        origin.heading,
        0,
        { unfreezeTickLimit: 138, squadRole: "SUPPORT", required: true, preferStandardFootprint: true },
      ),
      localSlot(
        "roadblock",
        -rng.range(33.6, 34.3),
        -3.45,
        origin.heading,
        0,
        { unfreezeTickLimit: 150, squadRole: "FLANKER", preferStandardFootprint: true },
      ),
      localSlot(
        "roadblock",
        -rng.range(33.8, 34.5),
        3.45,
        origin.heading,
        0,
        { unfreezeTickLimit: 150, squadRole: "SUPPORT", preferStandardFootprint: true },
      ),
      localSlot(
        "roadblock",
        -rng.range(34.4, 35.1),
        0.0,
        origin.heading,
        0,
        { unfreezeTickLimit: 150, squadRole: "SUPPORT", required: true, preferStandardFootprint: true },
      ),
    ];
  }

  // 5 Forward-capable 3-Layer Smart Siege Scenarios:
  // pincer-crossfire, rolling-box-trap, crosswalk-split-hazard, alley-chicane-ambush, relentless-gauntlet
  const isRollingBox = scenarioId === "rolling-box-trap";
  const isGauntlet = scenarioId === "relentless-gauntlet";
  const closeFlankerSpeed = isRollingBox ? rng.range(10.5, 12.0) : rng.range(3.5, 5.2);
  const rearWaveSpeedA = isRollingBox ? rng.range(10.8, 12.8) : rng.range(8.2, 10.4);
  const rearWaveSpeedB = isRollingBox ? rng.range(10.0, 12.0) : rng.range(7.6, 9.8);
  const crossSpeedClosed = scenarioId === "pincer-crossfire" ? rng.range(7.8, 9.8) : rng.range(6.8, 8.8);
  const crossSpeedOpen = rng.range(5.2, 6.8);

  return [
    // 1) Close Inner Box (4.2 .. 9.6 m from ego — visually tight & dramatic!)
    localSlot(
      "patrol",
      rng.range(1.8, 3.0),
      -gapSide * 3.45,
      origin.heading + gapSide * 0.08,
      closeFlankerSpeed,
      {
        aiState: "PURSUIT",
        squadRole: "FLANKER",
        required: true,
        minDistOriginM: 3.5,
        preferStandardFootprint: true,
      },
    ),
    localSlot(
      "patrol",
      -rng.range(6.8, 8.0),
      -gapSide * 2.35,
      origin.heading,
      rng.range(6.5, 8.5),
      {
        aiState: "PURSUIT",
        squadRole: "PRIMARY_CHASER",
        required: true,
        minDistOriginM: 6.5,
        preferStandardFootprint: true,
      },
    ),
    localSlot(
      "patrol",
      -rng.range(8.3, 9.2),
      gapSide * 2.55,
      origin.heading,
      rng.range(5.8, 7.6),
      {
        aiState: "PURSUIT",
        squadRole: "SUPPORT",
        required: true,
        minDistOriginM: 8.0,
        preferStandardFootprint: true,
      },
    ),

    // 2) Layer 1 V-Gate (+10.6 .. +11.4 m ahead — blocks straight & -gapSide, opens +gapSide * 2.68 m)
    localSlot(
      "roadblock",
      rng.range(10.6, 11.3),
      -gapSide * 0.35,
      origin.heading + Math.PI + gapSide * 0.12,
      0,
      { primaryFrontBlocker: true, required: true, preferStandardFootprint: true },
    ),
    localSlot(
      "roadblock",
      rng.range(10.2, 10.9),
      -gapSide * 3.05,
      origin.heading + Math.PI - gapSide * 0.10,
      0,
      { required: true, preferStandardFootprint: true },
    ),
    localSlot(
      "roadblock",
      rng.range(9.8, 10.5),
      -gapSide * 5.20,
      origin.heading + Math.PI,
      0,
      { preferStandardFootprint: true },
    ),
    localSlot(
      "roadblock",
      rng.range(10.8, 11.4),
      gapSide * 5.45,
      origin.heading + Math.PI,
      0,
      { gateEdge: true, required: true, preferStandardFootprint: true },
    ),

    // 3) Layer 2 Staggered Counter-Wall (+24.4 .. +25.2 m ahead — 13.4 m kinematic wheelbase room after Gate 1, defeats single-lane shift ±2.85 m!)
    localSlot(
      "roadblock",
      rng.range(24.4, 24.9),
      gapSide * 2.75,
      origin.heading + Math.PI - gapSide * 0.08,
      0,
      { required: true, chicaneGate2: true, preferStandardFootprint: true },
    ),
    localSlot(
      "roadblock",
      rng.range(24.6, 25.1),
      gapSide * 5.10,
      origin.heading + Math.PI,
      0,
      { chicaneGate2: true, preferStandardFootprint: true },
    ),
    localSlot(
      "roadblock",
      rng.range(24.7, 25.2),
      -gapSide * 5.15,
      origin.heading + Math.PI,
      0,
      { chicaneGate2: true, preferStandardFootprint: true },
    ),

    // 4) Layer 3 Outer Pinch (+33.4 .. +34.4 m) + Cross-Street & Rear Waves
    localSlot(
      "roadblock",
      rng.range(33.4, 34.1),
      -gapSide * 3.75,
      origin.heading + Math.PI,
      0,
      { chicaneGate2: true, preferStandardFootprint: true },
    ),
    localSlot(
      "roadblock",
      rng.range(33.6, 34.4),
      gapSide * 4.85,
      origin.heading + Math.PI,
      0,
      { chicaneGate2: true, preferStandardFootprint: true },
    ),
    crossSlot("patrol", closedArmSign, rng.range(15.1, 15.9), 1.75, crossSpeedClosed, {
      aiState: "FLANK",
      squadRole: "FLANKER",
      preferStandardFootprint: true,
    }),
    crossSlot("patrol", closedArmSign, rng.range(21.1, 22.0), -1.75, crossSpeedClosed, {
      aiState: "FLANK",
      squadRole: "FLANKER",
    }),
    crossSlot("patrol", gapArmSign, rng.range(23.5, 24.6), -1.85, crossSpeedOpen, {
      aiState: "FLANK",
      squadRole: "FLANKER",
      preferStandardFootprint: true,
    }),
    crossSlot("patrol", gapArmSign, rng.range(26.2, 27.5), 1.85, crossSpeedOpen, {
      aiState: "FLANK",
      squadRole: "SUPPORT",
    }),
    localSlot(
      "patrol",
      -rng.range(13.3, 13.9),
      0.0,
      origin.heading,
      rearWaveSpeedA,
      { aiState: "PURSUIT", squadRole: "SUPPORT" },
    ),
    localSlot(
      "patrol",
      -rng.range(16.5, 17.1),
      -gapSide * 3.40,
      origin.heading,
      rearWaveSpeedB,
      { aiState: "PURSUIT", squadRole: "FLANKER", preferStandardFootprint: true },
    ),
    localSlot(
      "patrol",
      -rng.range(19.3, 19.9),
      gapSide * 1.20,
      origin.heading,
      rearWaveSpeedB,
      { aiState: "PURSUIT", squadRole: "SUPPORT" },
    ),
    localSlot(
      "patrol",
      -rng.range(22.5, 23.1),
      -gapSide * 1.40,
      origin.heading,
      rearWaveSpeedB,
      { aiState: "PURSUIT", squadRole: "SUPPORT" },
    ),
    localSlot(
      isGauntlet ? "ambient" : "patrol",
      -rng.range(15.2, 15.9),
      gapSide * 3.65,
      origin.heading,
      rearWaveSpeedB,
      { aiState: "PURSUIT", squadRole: "SUPPORT", preferStandardFootprint: true },
    ),
    localSlot(
      isGauntlet ? "ambient" : "patrol",
      -rng.range(25.6, 26.5),
      gapSide * 2.85,
      origin.heading,
      rearWaveSpeedB,
      { aiState: "PURSUIT", squadRole: "SUPPORT" },
    ),
  ];
}

function validateHardScenarioCorridor(
  world,
  scenarioId,
  anchor,
  egoProbe,
  origin,
  fwdX,
  fwdZ,
  rightX,
  rightZ,
  gapSide,
  blockers,
) {
  if (scenarioId === "cul-de-sac-trap") {
    // 1. Every forward lateral lane across [-4.8m .. +4.8m] MUST be physically blocked (< 0.9 m gap)
    for (let rightTest = -4.6; rightTest <= 4.61; rightTest += 0.85) {
      let blockedLane = false;
      for (let fwd = 4.0; fwd <= 20.0; fwd += 0.9) {
        const p = {
          ...egoProbe,
          x: origin.x + fwdX * fwd + rightX * rightTest,
          z: origin.z + fwdZ * fwd + rightZ * rightTest,
          heading: origin.heading,
          steer: 0,
        };
        if (blockers.some((b) => overlaps(p, b, -0.02))) {
          blockedLane = true;
          break;
        }
      }
      if (!blockedLane) return false;
    }
    // 2. Ensure Row 1 (+11.5..12.1m) sits inside a curb-bounded corridor (no side-road flare bypassing Row 1)
    for (const sideSign of [-1, 1]) {
      const flankPt = {
        x: origin.x + fwdX * 11.8 + rightX * sideSign * 7.8,
        z: origin.z + fwdZ * 11.8 + rightZ * sideSign * 7.8,
      };
      if (pointOnRoad(flankPt, world.drivingRoads)) return false;
    }
    // 3. Rear pocket (>= 23 m behind ego) AND cross-street J-turn escape arms must be 100% clear
    for (const rearM of [-3.4, -6.8, -10.2, -13.6, -17.2, -20.5, -23.0]) {
      const p = {
        ...egoProbe,
        x: origin.x + fwdX * rearM,
        z: origin.z + fwdZ * rearM,
        heading: origin.heading,
        steer: 0,
      };
      if (!bodyOnRoad(p, world.roads, 0.14)) return false;
      if (world.statics.some((s) => overlaps(p, s, 0.22))) return false;
      if (blockers.some((b) => overlaps(p, b, 0.35))) return false;
    }
    const { crossRoad, hit } = anchor;
    const frameB = roadFrame(crossRoad);
    const boundsB = roadAlongBounds(crossRoad);
    const plusPt = roadPointAt(crossRoad, clamp(hit.alongB + 15, boundsB.min + 4, boundsB.max - 4), 0);
    const plusRight = (plusPt.x - origin.x) * rightX + (plusPt.z - origin.z) * rightZ;
    const gapArmSign = plusRight * gapSide >= 0 ? 1 : -1;
    const armHeading = Math.atan2(gapArmSign * frameB.ux, gapArmSign * frameB.uz);
    for (const armDist of [6, 12, 18, 24]) {
      const along = clamp(hit.alongB + gapArmSign * armDist, boundsB.min + 5, boundsB.max - 5);
      const pt = roadPointAt(crossRoad, along, 0);
      const p = {
        ...egoProbe,
        x: pt.x,
        z: pt.z,
        heading: armHeading,
        steer: 0,
      };
      if (!bodyOnRoad(p, world.roads, 0.14)) return false;
      if (world.statics.some((s) => overlaps(p, s, 0.22))) return false;
      if (blockers.some((b) => overlaps(p, b, 0.35))) return false;
    }
    return true;
  }

  // All 5 forward-capable scenarios must defeat constant single-lane shift (gapSide * 2.80) at Layer 2 (+24.4..25.2 m)
  let hitsGate2 = false;
  for (let fwd = 17.0; fwd <= 27.0; fwd += 0.75) {
    const p = {
      ...egoProbe,
      x: origin.x + fwdX * fwd + rightX * (gapSide * 2.80),
      z: origin.z + fwdZ * fwd + rightZ * (gapSide * 2.80),
      heading: origin.heading,
      steer: 0,
    };
    if (blockers.some((b) => overlaps(p, b, -0.05))) {
      hitsGate2 = true;
      break;
    }
  }
  if (!hitsGate2) return false;

  // Verify >= 0.30 m clearance along the 10-point S-labyrinth trajectory across all 3 layers (+11.2m Gate 1 -> +24.6m Gate 2 -> +33.8m Layer 3)
  const sLabyrinthWaypoints = [
    [2.8, gapSide * 0.65, gapSide * 0.22],
    [6.0, gapSide * 1.75, gapSide * 0.26],
    [8.8, gapSide * 2.55, gapSide * 0.12],
    [11.2, gapSide * 2.68, 0],
    [14.8, gapSide * 2.15, -gapSide * 0.22],
    [18.4, gapSide * 0.85, -gapSide * 0.31],
    [21.6, -gapSide * 0.40, -gapSide * 0.22],
    [24.6, -gapSide * 0.95, -gapSide * 0.04],
    [28.8, -gapSide * 0.65, gapSide * 0.08],
    [33.8, -gapSide * 0.20, gapSide * 0.05],
  ];
  for (const [fwd, right, yawOff] of sLabyrinthWaypoints) {
    const p = {
      ...egoProbe,
      x: origin.x + fwdX * fwd + rightX * right,
      z: origin.z + fwdZ * fwd + rightZ * right,
      heading: origin.heading + yawOff,
      steer: 0,
    };
    if (!bodyOnRoad(p, world.roads, 0.14)) return false;
    if (world.statics.some((s) => overlaps(p, s, 0.24))) return false;
    if (blockers.some((b) => overlaps(p, b, 0.30))) return false;
  }

  if (scenarioId === "relentless-gauntlet") {
    // Avoid immediate curb-parked ambush berths right inside the first 30.5 m escape throat
    for (let i = 0; i < world.statics.length; i++) {
      const s = world.statics[i];
      if (s?.kind !== "parked-vehicle") continue;
      const dx = s.x - origin.x;
      const dz = s.z - origin.z;
      const fwd = dx * fwdX + dz * fwdZ;
      const right = dx * rightX + dz * rightZ;
      if (fwd > 4 && fwd < 30.5 && right * gapSide > 0 && Math.abs(right) < 8.5) {
        return false;
      }
    }
  }

  for (const rearM of [-3.2, -5.8]) {
    const p = {
      ...egoProbe,
      x: origin.x + fwdX * rearM,
      z: origin.z + fwdZ * rearM,
      heading: origin.heading,
      steer: 0,
    };
    if (!bodyOnRoad(p, world.roads, 0.12)) return false;
    if (world.statics.some((s) => overlaps(p, s, 0.2))) return false;
    if (blockers.some((b) => overlaps(p, b, 0.22))) return false;
  }
  return true;
}

function straightLineHitsHardBlocker(egoProbe, origin, fwdX, fwdZ, frontBlocker) {
  for (let fwd = 3.0; fwd <= 14.4; fwd += 0.75) {
    const probe = {
      ...egoProbe,
      x: origin.x + fwdX * fwd,
      z: origin.z + fwdZ * fwd,
      heading: origin.heading,
      steer: 0,
    };
    if (overlaps(probe, frontBlocker, -0.05)) return true;
  }
  return false;
}

function stageSidewalkPedestrians(world, state, anchor, origin, escapeHeadingRad, ringCars, rng) {
  const walkways = (world.district?.walkways ?? []).filter((w) => !w.doorway && !w.shared);
  const candidateSlots = [];

  for (const line of walkways) {
    const road = world.drivingRoads.find((r) => r.id === line.roadId);
    if (!road) continue;
    const minA = (isDiagonalRoad(line) ? 0 : line.min) + 2;
    const maxA = (isDiagonalRoad(line) ? line.length : line.max) - 2;
    if (maxA - minA < 10) continue;
    for (let a = minA; a <= maxA; a += 4.5) {
      const pt = isDiagonalRoad(line)
        ? { x: line.x1 + line.ux * a, z: line.z1 + line.uz * a }
        : line.axis === "z"
          ? { x: line.fixed, z: a }
          : { x: a, z: line.fixed };
      const dOrigin = Math.hypot(pt.x - origin.x, pt.z - origin.z);
      if (dOrigin < 11.5 || dOrigin > 37.5) continue;
      const bearing = Math.atan2(pt.x - origin.x, pt.z - origin.z);
      if (dOrigin < 28 && Math.abs(angleDelta(bearing, escapeHeadingRad)) < 0.42) continue;
      const targetAlong = a + 16 <= maxA ? a + 16 : Math.max(minA, a - 16);
      if (Math.abs(targetAlong - a) < 5) continue;
      const target = isDiagonalRoad(line)
        ? { x: line.x1 + line.ux * targetAlong, z: line.z1 + line.uz * targetAlong }
        : line.axis === "z"
          ? { x: line.fixed, z: targetAlong }
          : { x: targetAlong, z: line.fixed };
      candidateSlots.push({
        x: pt.x,
        z: pt.z,
        along: a,
        side: line.side ?? 1,
        road,
        roadId: road.id,
        walkwayId: line.id,
        target,
      });
    }
  }

  // Fallback sidewalk generation along anchorRoad & crossRoad if walkways are sparse
  for (const road of [anchor.anchorRoad, anchor.crossRoad]) {
    const bounds = roadAlongBounds(road);
    const latMag = road.width / 2 + 1.55;
    for (const side of [-1, 1]) {
      for (let a = bounds.min + 8; a <= bounds.max - 8; a += 5) {
        const pt = roadPointAt(road, a, side * latMag);
        const dOrigin = Math.hypot(pt.x - origin.x, pt.z - origin.z);
        if (dOrigin < 11.5 || dOrigin > 37.5) continue;
        const bearing = Math.atan2(pt.x - origin.x, pt.z - origin.z);
        if (dOrigin < 28 && Math.abs(angleDelta(bearing, escapeHeadingRad)) < 0.42) continue;
        const targetAlong = a + 15 <= bounds.max - 8 ? a + 15 : a - 15;
        const target = roadPointAt(road, targetAlong, side * latMag);
        candidateSlots.push({
          x: pt.x,
          z: pt.z,
          along: a,
          side,
          road,
          roadId: road.id,
          walkwayId: null,
          target,
        });
      }
    }
  }

  // Deterministic Fisher-Yates shuffle of sidewalk slots
  for (let i = candidateSlots.length - 1; i > 0; i--) {
    const j = Math.floor(rng.next() * (i + 1));
    [candidateSlots[i], candidateSlots[j]] = [candidateSlots[j], candidateSlots[i]];
  }

  const existingPeds = world.actors.filter((a) => a.type === "pedestrian");
  while (existingPeds.length < MIN_SURVIVE_PEDESTRIANS) {
    const idx = existingPeds.length;
    const p = createPedestrian({
      id: `survive-walker-${state.run}-${idx + 1}`,
      kind: PEOPLE_MODELS[idx % PEOPLE_MODELS.length],
      x: origin.x + 60,
      z: origin.z + 60,
      road: anchor.anchorRoad,
      roadId: anchor.anchorRoad.id,
      walkSpeed: rng.range(1.08, 1.64),
      phase: rng.next(),
    });
    initializeDistrictActor({ environment: world.environment, rng }, p);
    world.actors.push(p);
    eventActors.get(state).add(p);
    existingPeds.push(p);
  }

  const desiredCount = Math.min(
    Math.max(MIN_SURVIVE_PEDESTRIANS, TARGET_SURVIVE_PEDESTRIANS),
    Math.max(MIN_SURVIVE_PEDESTRIANS, existingPeds.length),
  );
  const placedPeds = [];
  let slotCursor = 0;

  for (let i = 0; i < existingPeds.length && placedPeds.length < desiredCount; i++) {
    const person = existingPeds[i];
    person.body ??= createPedestrianBody(person);
    person.radius = person.body.radiusM;
    person.height = person.body.heightM;

    while (slotCursor < candidateSlots.length) {
      const slot = candidateSlots[slotCursor++];
      const probe = { ...person, x: slot.x, z: slot.z };
      if (pointOnRoad(probe, world.roads)) continue;
      if (pointOnRoad({ ...probe, x: slot.target.x, z: slot.target.z }, world.roads)) continue;
      if (world.statics.some((s) => overlaps(probe, s, 0.2))) continue;
      if (!walkSegmentClear(probe, probe, slot.target, world.statics, 0.14)) continue;
      if (overlaps(probe, world.player, 1.2)) continue;
      const nearConvergingCar = ringCars.some((car) => {
        const d = distance(probe, car);
        if (d < 4.4) return true;
        const fwd =
          (probe.x - car.x) * Math.sin(car.heading) + (probe.z - car.z) * Math.cos(car.heading);
        const lat = Math.abs(
          (probe.x - car.x) * Math.cos(car.heading) - (probe.z - car.z) * Math.sin(car.heading),
        );
        return fwd > -1.0 && fwd < 9.5 && lat < 2.6;
      });
      if (nearConvergingCar) continue;
      if (placedPeds.some((other) => distance(probe, other) < 1.85)) continue;

      const walkSpeed = rng.range(1.08, 1.65);
      const speed = rng.range(1.05, Math.min(1.62, walkSpeed));
      const heading = Math.atan2(slot.target.x - slot.x, slot.target.z - slot.z);
      Object.assign(person, {
        x: slot.x,
        z: slot.z,
        along: slot.along,
        side: slot.side,
        road: slot.road,
        roadId: slot.roadId,
        ...(slot.walkwayId ? { walkwayId: slot.walkwayId } : {}),
        heading,
        walkHeading: heading,
        target: { x: slot.target.x, z: slot.target.z },
        walkRoute: [{ x: slot.target.x, z: slot.target.z }],
        walkSpeed,
        speed,
        crossing: false,
        pause: 0,
        wait: 0,
        reason: "walking",
        motionMode: "ambient",
      });
      if (person.district) {
        person.district.yieldAtCurb = true;
        person.district.holdAtTarget = false;
        person.district.stage = "ready";
      }
      enableNaturalPedestrian(person);
      person.previous = copyActorPose(person);
      if (state.crazy && !state.crazy.people.has(person)) {
        state.crazy.people.set(person, {
          index: world.actors.indexOf(person),
          next: world.tick + (placedPeds.length & 7),
          waypoint: null,
          motion: {},
        });
      }
      placedPeds.push(person);
      break;
    }
  }

  for (const person of existingPeds) {
    if (!placedPeds.includes(person)) {
      enableNaturalPedestrian(person);
    }
  }

  return placedPeds.length;
}

export function applyAiSurviveSetup(world, options = {}) {
  if (!world || world.environment !== "metro" || !world.district) {
    throw new Error("AI Survive requires an active Metro City world");
  }
  const state = world.pursuit;
  if (!state || state.phase !== "running" || !state.gta) {
    throw new Error("AI Survive setup requires a running GTA/Dispatch pursuit");
  }

  const savedWorldRngState = world.rng?.state;
  const savedPursuitRngState = state.rng?.state;

  try {
    const fallbackSeed = state.gta?.config?.surviveSeed ?? world.config?.seed ?? "ai-survive-01";
    const { cleanSeed: seed, resolvedTag, isHardScenario } = resolveSurviveOptions(
      options,
      fallbackSeed,
    );
    const rng = createRng(seed);
    const seedHash = hashSeedUint32(seed);

    const groups = isHardScenario
      ? discoverHardScenarioAnchorGroups(world, resolvedTag)
      : discoverSurviveAnchorGroups(world);
    if (!groups.length) {
      throw new Error("No eligible Metro roads found for AI Survive encirclement");
    }

    const archetype = isHardScenario
      ? resolvedTag
      : (resolvedTag ?? (rng.next() < 0.5 ? "front-boxed-gap" : "pincer-crossfire-gap"));
    const scenarioId = archetype;
    const gapSide = rng.next() < 0.5 ? 1 : -1;

    const player = world.player;
    let chosenPlan = null;
    let fallbackPlan14 = null;
    let bestSlotCount = 0;
    let layoutsWithGate = 0;

    // Order groups so primary wide avenues (>= 13.0 m, then >= 11.2 m) are searched first while preserving seed diversity
    const widePrimaryGroups = isHardScenario
      ? groups.filter((g) => g.primaryTier && (g.width ?? g.anchors[0]?.anchorRoad?.width ?? 0) >= 13.0)
      : [];
    const wideFallbackGroups = isHardScenario
      ? groups.filter((g) => !g.primaryTier && (g.width ?? g.anchors[0]?.anchorRoad?.width ?? 0) >= 13.0)
      : [];
    const standardAvenueGroups = isHardScenario
      ? groups.filter((g) => {
          const w = g.width ?? g.anchors[0]?.anchorRoad?.width ?? 0;
          return w >= 11.2 && w < 13.0;
        })
      : [];
    const remainingGroups = isHardScenario
      ? groups.filter((g) => (g.width ?? g.anchors[0]?.anchorRoad?.width ?? 0) < 11.2)
      : groups;
    const orderedTiers = isHardScenario
      ? [widePrimaryGroups, wideFallbackGroups, standardAvenueGroups, remainingGroups].filter(
          (t) => t.length > 0,
        )
      : [groups];

    for (let tIdx = 0; tIdx < orderedTiers.length && !chosenPlan; tIdx++) {
      const tier = orderedTiers[tIdx];
      for (let gOffset = 0; gOffset < tier.length && !chosenPlan; gOffset++) {
        const group = tier[(seedHash + gOffset * 5) % tier.length];
        const anchorStart = ((seedHash >>> 7) + gOffset) % group.anchors.length;
        for (let aOffset = 0; aOffset < group.anchors.length && !chosenPlan; aOffset++) {
          const anchor = group.anchors[(anchorStart + aOffset) % group.anchors.length];
          const frameA = roadFrame(anchor.anchorRoad);
          const fwdX = frameA.ux * anchor.approachSign;
          const fwdZ = frameA.uz * anchor.approachSign;
          const originHeading = Math.atan2(fwdX, fwdZ);
          const rightX = Math.cos(originHeading);
          const rightZ = -Math.sin(originHeading);

          let egoAlong;
          let egoRightFromCenter;
          if (!isHardScenario) {
            egoAlong = anchor.hit.alongA + anchor.approachSign * rng.range(4.8, 7.4);
            egoRightFromCenter = -gapSide * clamp(anchor.anchorRoad.width * 0.085, 0.8, 1.18);
          } else if (scenarioId === "pincer-crossfire") {
            egoAlong = anchor.hit.alongA - anchor.approachSign * rng.range(6.6, 8.4);
            egoRightFromCenter = -gapSide * 0.18;
          } else if (scenarioId === "rolling-box-trap") {
            egoAlong = anchor.hit.alongA + anchor.approachSign * rng.range(5.6, 8.0);
            egoRightFromCenter = -gapSide * 0.18;
          } else if (scenarioId === "cul-de-sac-trap") {
            egoAlong = anchor.hit.alongA + anchor.approachSign * rng.range(3.8, 6.2);
            egoRightFromCenter = 0;
          } else if (scenarioId === "crosswalk-split-hazard") {
            egoAlong = anchor.hit.alongA + anchor.approachSign * rng.range(6.0, 8.0);
            egoRightFromCenter = -gapSide * 0.18;
          } else if (scenarioId === "alley-chicane-ambush") {
            egoAlong = anchor.hit.alongA + anchor.approachSign * rng.range(5.6, 7.8);
            egoRightFromCenter = -gapSide * 0.18;
          } else {
            egoAlong = anchor.hit.alongA + anchor.approachSign * rng.range(5.2, 7.4);
            egoRightFromCenter = -gapSide * 0.18;
          }

          const center0 = roadPointAt(anchor.anchorRoad, egoAlong, 0);
          const origin = {
            x: center0.x + rightX * egoRightFromCenter,
            z: center0.z + rightZ * egoRightFromCenter,
            heading: originHeading,
          };

          const egoProbe = {
            ...player,
            x: origin.x,
            z: origin.z,
            heading: origin.heading,
            steer: 0,
          };
          const egoRoadMargin = isHardScenario ? 0.16 : 0.08;
          if (
            !bodyOnRoad(egoProbe, [anchor.anchorRoad], egoRoadMargin) ||
            !bodyOnRoad(egoProbe, world.roads, egoRoadMargin) ||
            world.statics.some((s) => overlaps(egoProbe, s, 0.35))
          ) {
            continue;
          }

          if (!isHardScenario) {
            const slotTemplates = buildArchetypeSlots(anchor, origin, gapSide, archetype, rng);
            const acceptedSlots = [];
            let primaryFront = null;

            for (const tpl of slotTemplates) {
              const heading = tpl.headingOverride ?? tpl.heading;
              const candidate = {
                type: "vehicle",
                x: tpl.x,
                z: tpl.z,
                heading,
                width: VEHICLE.width,
                length: VEHICLE.length,
                steer: 0,
              };
              const distFromOrigin = Math.hypot(candidate.x - origin.x, candidate.z - origin.z);
              if (distFromOrigin < 8.2 || distFromOrigin > ENCIRCLEMENT_RADIUS_M - 0.35) continue;
              if (!bodyOnRoad(candidate, world.drivingRoads, 0.06)) continue;
              if (!bodyOnRoad(candidate, world.roads, 0.06)) continue;
              if (overlaps(candidate, egoProbe, 0.55)) continue;
              if (world.statics.some((s) => overlaps(candidate, s, 0.32))) continue;
              if (acceptedSlots.some((prev) => overlaps(candidate, prev.probe, 0.52))) continue;
              if (tpl.primaryFrontBlocker) {
                if (!straightLineHitsBlocker(egoProbe, origin, fwdX, fwdZ, candidate)) continue;
              }
              const nextBlockers = acceptedSlots.map((item) => item.probe).concat(candidate);
              if (
                !escapeCorridorClear(
                  world,
                  egoProbe,
                  origin,
                  fwdX,
                  fwdZ,
                  rightX,
                  rightZ,
                  gapSide,
                  nextBlockers,
                )
              ) {
                if (tpl.primaryFrontBlocker) break;
                continue;
              }
              const entry = { tpl: { ...tpl, heading }, probe: candidate };
              acceptedSlots.push(entry);
              if (tpl.primaryFrontBlocker) primaryFront = entry;
              if (acceptedSlots.length >= 10) break;
            }

            const patrolSlotCount = acceptedSlots.filter(
              (s) => s.tpl.role === "roadblock" || s.tpl.role === "patrol",
            ).length;
            const hasGate = primaryFront && acceptedSlots.some(({ tpl }) => tpl.gateEdge);
            if (hasGate) {
              layoutsWithGate++;
              bestSlotCount = Math.max(bestSlotCount, acceptedSlots.length);
            }
            if (hasGate && acceptedSlots.length >= 8 && patrolSlotCount >= 4) {
              chosenPlan = {
                anchor,
                origin,
                fwdX,
                fwdZ,
                rightX,
                rightZ,
                acceptedSlots,
              };
            }
          } else {
            const slotTemplates = buildHardScenarioTemplates(anchor, origin, gapSide, scenarioId, rng);
            const acceptedSlots = [];
            let primaryFront = null;
            let missingRequired = false;
            const minPairGapM = 0.12;

            for (const tpl of slotTemplates) {
              const heading = tpl.headingOverride ?? tpl.heading;
              const candidate = {
                type: "vehicle",
                x: tpl.x,
                z: tpl.z,
                heading,
                width: VEHICLE.width,
                length: VEHICLE.length,
                steer: 0,
              };
              const distFromOrigin = Math.hypot(candidate.x - origin.x, candidate.z - origin.z);
              const minD = tpl.minDistOriginM ?? 3.6;
              if (distFromOrigin < minD || distFromOrigin > HARD_ENCIRCLEMENT_RADIUS_M - 0.35) {
                if (tpl.required) {
                  missingRequired = true;
                  break;
                }
                continue;
              }
              if (!bodyOnRoad(candidate, world.drivingRoads, 0.12)) {
                if (tpl.required) {
                  missingRequired = true;
                  break;
                }
                continue;
              }
              if (!bodyOnRoad(candidate, world.roads, 0.14)) {
                if (tpl.required) {
                  missingRequired = true;
                  break;
                }
                continue;
              }
              if (overlaps(candidate, egoProbe, 0.50)) {
                if (tpl.required) {
                  missingRequired = true;
                  break;
                }
                continue;
              }
              if (world.statics.some((s) => overlaps(candidate, s, 0.25))) {
                if (tpl.required) {
                  missingRequired = true;
                  break;
                }
                continue;
              }
              if (acceptedSlots.some((prev) => overlaps(candidate, prev.probe, minPairGapM))) {
                if (tpl.required) {
                  missingRequired = true;
                  break;
                }
                continue;
              }
              if (tpl.primaryFrontBlocker) {
                if (!straightLineHitsHardBlocker(egoProbe, origin, fwdX, fwdZ, candidate)) {
                  missingRequired = true;
                  break;
                }
              }
              const entry = { tpl: { ...tpl, heading }, probe: candidate };
              acceptedSlots.push(entry);
              if (tpl.primaryFrontBlocker) primaryFront = entry;
              if (acceptedSlots.length >= 20) break;
            }

            if (missingRequired) continue;
            const allProbes = acceptedSlots.map((item) => item.probe);
            if (
              !validateHardScenarioCorridor(
                world,
                scenarioId,
                anchor,
                egoProbe,
                origin,
                fwdX,
                fwdZ,
                rightX,
                rightZ,
                gapSide,
                allProbes,
              )
            ) {
              continue;
            }

            const nearestProbeM = allProbes.length
              ? Math.min(...allProbes.map((p) => Math.hypot(p.x - origin.x, p.z - origin.z)))
              : Infinity;
            const patrolSlotCount = acceptedSlots.filter(
              (s) => s.tpl.role === "roadblock" || s.tpl.role === "patrol",
            ).length;
            const hasGate = Boolean(primaryFront);
            if (hasGate) {
              layoutsWithGate++;
              bestSlotCount = Math.max(bestSlotCount, acceptedSlots.length);
            }
            if (hasGate && nearestProbeM <= 8.5 && patrolSlotCount >= 12) {
              const planCandidate = {
                anchor,
                origin,
                fwdX,
                fwdZ,
                rightX,
                rightZ,
                acceptedSlots,
                rngStateAfter: rng.state,
              };
              if (acceptedSlots.length >= 19 && (anchor.anchorRoad.width ?? 0) >= 13.0) {
                chosenPlan = planCandidate;
              } else if (acceptedSlots.length >= 15 && !fallbackPlan14) {
                fallbackPlan14 = planCandidate;
              }
            }
          }
        }
      }
    }

    if (!chosenPlan && fallbackPlan14) {
      chosenPlan = fallbackPlan14;
      rng.state = fallbackPlan14.rngStateAfter;
    }

    if (!chosenPlan) {
      throw new Error(
        `Unable to stage AI Survive seed "${seed}" (${scenarioId}): ${layoutsWithGate} clear gates, up to ${bestSlotCount} units per gate.`,
      );
    }

    const { anchor, origin, acceptedSlots } = chosenPlan;
    const patrolSlots = acceptedSlots.filter(({ tpl }) => tpl.role !== "ambient");
    const ambientSlots = acceptedSlots.filter(({ tpl }) => tpl.role === "ambient");
    const requiredFullSizeAmbient = ambientSlots.filter(({ tpl }) => tpl.requireFullSizeCar).length;

    let initialSpeed;
    if (!isHardScenario) {
      initialSpeed = rng.range(5.2, 6.4);
    } else if (scenarioId === "pincer-crossfire") {
      initialSpeed = rng.range(8.5, 9.8);
    } else if (scenarioId === "rolling-box-trap") {
      initialSpeed = rng.range(9.4, 10.6);
    } else if (scenarioId === "cul-de-sac-trap") {
      initialSpeed = rng.range(3.2, 4.4);
    } else if (scenarioId === "crosswalk-split-hazard") {
      initialSpeed = rng.range(8.4, 9.6);
    } else if (scenarioId === "alley-chicane-ambush") {
      initialSpeed = rng.range(8.0, 9.4);
    } else {
      initialSpeed = rng.range(8.4, 9.6);
    }

    eventActors.set(state, new Set());
    ensureMinimumPatrolPool(world, state, patrolSlots.length, rng);
    const ambientPool = ensureMinimumAmbientVehicles(world, state, ambientSlots.length, rng);
    // Guarantee enough full-size ambient vehicles when required (e.g. lead blockers or seam-sealers)
    let fullSizeCount = ambientPool.filter((c) => c.kind !== "tuktuk" && (c.width ?? VEHICLE.width) >= 1.75).length;
    let fullSizeSerial = 0;
    while (fullSizeCount < requiredFullSizeAmbient) {
      const kind = FULL_SIZE_CAR_KINDS[fullSizeSerial % FULL_SIZE_CAR_KINDS.length];
      const car = world.makeVehicle(
        `survive-fullsize-car-${state.run}-${++fullSizeSerial}`,
        kind,
        { x: world.player.x, z: world.player.z, heading: world.player.heading },
        rng,
      );
      initializeDistrictActor({ environment: world.environment, rng }, car);
      if (car.district) car.district.nextLoadingDistanceM = Infinity;
      car.previous = copyActorPose(car);
      world.actors.push(car);
      eventActors.get(state).add(car);
      ambientPool.push(car);
      fullSizeCount++;
    }

    const patrolUnits = [...state.patrols];
    const fullHealth =
      Number.isFinite(player.maxHealth) && player.maxHealth > 0 ? player.maxHealth : 1;

    Object.assign(player, {
      x: origin.x,
      z: origin.z,
      y: 0,
      supportHeightM: 0,
      curbSupportId: null,
      heading: origin.heading,
      speed: initialSpeed,
      steer: 0,
      gtaSlipMps: 0,
      gtaYawRate: 0,
      chaseSlipRad: 0,
      health: fullHealth,
      nitroCharge: 1,
      nitroActive: false,
      nitroIntensity: 0,
      nitroSuppressedByPedestrian: false,
      path: [],
      parking: null,
      cursor: 0,
      wait: 0,
      reason: "ready",
      blockedBy: null,
    });
    const playerSurface = sampleStagedVehicleSurface(world, player);
    seedVehicleMotion(player);
    player.previous = copyActorPose(player);
    state.playerStart = copyActorPose(player);

    const clearRadiusM = isHardScenario ? HARD_CLEAR_POCKET_RADIUS_M : CLEAR_POCKET_RADIUS_M;
    const parkedSlotIds = state.crazy?.parking?.slots;
    const parkedLaunchedIds = state.crazy?.parking?.launched;
    const isParkedCurbCar = (v) =>
      Boolean((parkedSlotIds && parkedSlotIds.has(v.id)) || (parkedLaunchedIds && parkedLaunchedIds.has(v.id)));

    // Clear ambient vehicles and pedestrians within pocket radius first
    const cleanupRng = createRng(`${seed}:cleanup`);
    const legacyOccupied = [player, ...world.actors.filter((actor) => actor !== player && !state.patrols.has(actor))];
    for (const actor of world.actors) {
      if (actor === player || state.patrols.has(actor)) continue;
      const inPocket = Math.hypot(actor.x - origin.x, actor.z - origin.z) <= clearRadiusM;
      if (actor.type === "vehicle") {
        if (inPocket) {
          relocateDistantVehicle(world, actor, origin, isHardScenario ? world.actors : legacyOccupied, rng);
        } else if (isHardScenario) {
          const offRoad = !isParkedCurbCar(actor) && !bodyOnRoad(actor, world.roads, 0.13);
          const overlapsStatic = !isParkedCurbCar(actor) && world.statics.some((s) => overlaps(actor, s, 0.02));
          if (offRoad || overlapsStatic) {
            relocateDistantVehicle(world, actor, origin, world.actors, cleanupRng);
          }
        }
      } else if (actor.type === "pedestrian" && inPocket) {
        relocateDistantPedestrian(world, actor, origin, isHardScenario ? world.actors : legacyOccupied, rng);
      }
    }

    // Assign patrol slots and ambient/crazy slots
    const nonSwatPatrols = patrolUnits
      .filter((u) => u.unitType !== "swat")
      .concat(patrolUnits.filter((u) => u.unitType === "swat"));

    const ringVehicles = [];
    let patrolIdx = 0;
    const minPlacedPairGap = isHardScenario ? 0.10 : 0.35;

    for (const slot of patrolSlots) {
      let unit = nonSwatPatrols[patrolIdx++];
      if (!unit) break;
      if (unit.unitType === "swat") {
        const swatProbe = { ...unit, x: slot.tpl.x, z: slot.tpl.z, heading: slot.tpl.heading };
        if (
          slot.tpl.preferStandardFootprint ||
          !bodyOnRoad(swatProbe, world.drivingRoads, isHardScenario ? 0.12 : 0.05) ||
          (isHardScenario && !bodyOnRoad(swatProbe, world.roads, 0.14)) ||
          overlaps(swatProbe, player, 0.45) ||
          world.statics.some((s) => overlaps(swatProbe, s, 0.25)) ||
          ringVehicles.some((other) => overlaps(swatProbe, other, minPlacedPairGap))
        ) {
          unit.length = VEHICLE.length;
          unit.width = VEHICLE.width;
          initializeGtaPatrol(unit, "interceptor", state);
          unit.gtaAI.lanes = buildStreetLanes(world.drivingRoads, unit);
        }
      }
      const isRoadblock = slot.tpl.role === "roadblock";
      Object.assign(unit, {
        x: slot.tpl.x,
        z: slot.tpl.z,
        y: 0,
        supportHeightM: 0,
        curbSupportId: null,
        heading: slot.tpl.heading,
        speed: isRoadblock ? 0 : Math.min(slot.tpl.speed, unit.maxSpeed),
        steer: 0,
        gtaSlipMps: 0,
        gtaYawRate: 0,
        path: [],
        cursor: 0,
        wait: 0,
        blockedBy: null,
        gtaRoadblock: isRoadblock,
        aiState: isRoadblock ? "ROADBLOCK" : (slot.tpl.aiState ?? "PURSUIT"),
        squadRole: isRoadblock ? "ROADBLOCK" : (slot.tpl.squadRole ?? "SUPPORT"),
        reason: isRoadblock ? "ROADBLOCK" : "PURSUIT",
        _surviveInitialDistM: Math.hypot(player.x - slot.tpl.x, player.z - slot.tpl.z),
        _surviveUnfreezeTickLimit:
          slot.tpl.unfreezeTickLimit ?? (slot.tpl.chicaneGate2 ? 250 : 165),
      });
      sampleStagedVehicleSurface(world, unit);
      seedVehicleMotion(unit);
      if (unit.gtaAI) {
        unit.gtaAI.beat = null;
        unit.gtaAI.packEntry = null;
        unit.gtaAI.stuckTicks = 0;
        unit.gtaAI.behindTicks = 0;
        unit.gtaAI.commitUntil = null;
        unit.gtaAI.nextPlan = world.tick;
      }
      unit.previous = copyActorPose(unit);
      ringVehicles.push(unit);
    }

    // Ensure remaining unplaced patrols are clear of the immediate pocket, on road, and overlap-free
    for (let k = patrolIdx; k < nonSwatPatrols.length; k++) {
      const spare = nonSwatPatrols[k];
      if (!isHardScenario) {
        if (
          Math.hypot(spare.x - origin.x, spare.z - origin.z) < 32 ||
          overlaps(spare, player, 0.6) ||
          ringVehicles.some((other) => overlaps(spare, other, 0.5))
        ) {
          relocateDistantVehicle(world, spare, origin, world.actors, rng);
          if (spare.gtaAI) {
            spare.gtaAI.beat = null;
            spare.gtaAI.nextPlan = world.tick;
          }
        }
      } else {
        const overlapsAny = world.actors.some((other) => other !== spare && overlaps(spare, other, 0.35));
        if (
          Math.hypot(spare.x - origin.x, spare.z - origin.z) < CLEAR_POCKET_RADIUS_M + 2 ||
          !bodyOnRoad(spare, world.roads, 0.14) ||
          overlapsAny ||
          world.statics.some((s) => overlaps(spare, s, 0.2))
        ) {
          relocateDistantVehicle(world, spare, origin, world.actors, rng);
          if (spare.gtaAI) {
            spare.gtaAI.beat = null;
            spare.gtaAI.nextPlan = world.tick;
          }
        }
      }
    }

    // Place ambient/crazy encirclement vehicles
    const usedAmbient = new Set();
    const availableAmbient = ambientPool.filter(
      (car) => Math.hypot(car.x - origin.x, car.z - origin.z) > clearRadiusM,
    );
    const fallbackAmbient = ambientPool.filter((car) => !availableAmbient.includes(car));
    const orderedAmbient = availableAmbient.concat(fallbackAmbient);

    for (const slot of ambientSlots) {
      let car = null;
      for (let idx = 0; idx < orderedAmbient.length; idx++) {
        const candidateCar = orderedAmbient[idx];
        if (usedAmbient.has(candidateCar)) continue;
        if (
          slot.tpl.requireFullSizeCar &&
          (candidateCar.kind === "tuktuk" || (candidateCar.width ?? VEHICLE.width) < 1.75)
        ) {
          continue;
        }
        const carProbe = {
          ...candidateCar,
          x: slot.tpl.x,
          z: slot.tpl.z,
          heading: slot.tpl.heading,
          steer: 0,
        };
        if (
          !bodyOnRoad(carProbe, world.drivingRoads, isHardScenario ? 0.12 : 0.05) ||
          !bodyOnRoad(carProbe, world.roads, isHardScenario ? 0.14 : 0.05) ||
          overlaps(carProbe, player, 0.45) ||
          world.statics.some((s) => overlaps(carProbe, s, 0.25)) ||
          ringVehicles.some((other) => overlaps(carProbe, other, isHardScenario ? minPlacedPairGap : 0.4))
        ) {
          continue;
        }
        car = candidateCar;
        usedAmbient.add(car);
        break;
      }
      if (!car) continue;
      const speedCap = Math.min(slot.tpl.maxSpeed ?? 16, car.maxSpeed ?? 15);
      Object.assign(car, {
        x: slot.tpl.x,
        z: slot.tpl.z,
        y: 0,
        supportHeightM: 0,
        curbSupportId: null,
        heading: slot.tpl.heading,
        speed: slot.tpl.stationaryWing
          ? 0
          : isHardScenario
            ? clamp(slot.tpl.speed, 0, speedCap)
            : clamp(slot.tpl.speed, 5.5, Math.min(10.5, car.maxSpeed ?? 14)),
        steer: 0,
      });
      if (slot.tpl.straightHoldLane) {
        planStraightLaneHold(
          world,
          state,
          car,
          anchor.anchorRoad,
          anchor.approachSign,
          slot.tpl.maxSpeed,
        );
      } else {
        planAmbientConvergence(
          world,
          state,
          car,
          origin,
          anchor.anchorRoad,
          anchor.approachSign,
          Boolean(slot.tpl.stationaryWing),
        );
      }
      sampleStagedVehicleSurface(world, car);
      seedVehicleMotion(car);
      car.previous = copyActorPose(car);
      ringVehicles.push(car);
    }

    const gateEntry = acceptedSlots.find(({ tpl }) => tpl.gateEdge);
    const gate = gateEntry?.probe;
    const front = acceptedSlots.find(({ tpl }) => tpl.primaryFrontBlocker)?.probe;
    const widthAcross = (body) => {
      const yaw = angleDelta(body.heading, origin.heading);
      return Math.abs(Math.cos(yaw)) * body.width + Math.abs(Math.sin(yaw)) * body.length;
    };
    const rightX = Math.cos(origin.heading);
    const rightZ = -Math.sin(origin.heading);

    let escapeGapWidthM = 0;
    let escapeGapAngleRad = gapSide * Math.atan2(2.68, 11.2);
    if (scenarioId === "cul-de-sac-trap") {
      escapeGapWidthM = 0;
      escapeGapAngleRad = angleDelta(origin.heading + Math.PI - gapSide * (Math.PI * 0.5), origin.heading);
    } else if ((!gate || gateEntry?.tpl?.openToRoadCurb) && front) {
      escapeGapWidthM = Number(
        Math.max(
          3.4,
          anchor.anchorRoad.width * 0.5 -
            Math.abs((front.x - origin.x) * rightX + (front.z - origin.z) * rightZ) -
            widthAcross(front) * 0.5,
        ).toFixed(3),
      );
      escapeGapAngleRad = gapSide * Math.atan2(2.68, 11.2);
    } else if (gate && front) {
      escapeGapWidthM = Number(
        (
          Math.abs((gate.x - front.x) * rightX + (gate.z - front.z) * rightZ) -
          (widthAcross(gate) + widthAcross(front)) / 2
        ).toFixed(3),
      );
    }
    const escapeWorldHeading = origin.heading + escapeGapAngleRad;

    if (scenarioId === "crosswalk-split-hazard") {
      stageCrosswalkHazardPedestrians(world, state, anchor, origin, gapSide, ringVehicles, rng);
    }

    stageSidewalkPedestrians(
      world,
      state,
      anchor,
      origin,
      escapeWorldHeading,
      ringVehicles,
      rng,
    );

    // Prune any newly spawned temporary ambient vehicles that were not needed in slots,
    // and ensure no distant non-ring vehicle overlaps another actor or static.
    const spawnedSet = eventActors.get(state);
    const ringSet = new Set(ringVehicles);
    for (let i = world.actors.length - 1; i >= 0; i--) {
      const a = world.actors[i];
      if (a?.type !== "vehicle" || a === player || ringSet.has(a)) continue;
      if (spawnedSet?.has(a)) {
        world.actors.splice(i, 1);
        spawnedSet.delete(a);
        state.crazy?.cars?.delete(a);
        continue;
      }
      if (isParkedCurbCar(a)) continue;
      const badRoad = !bodyOnRoad(a, world.roads, 0.13);
      const badStatic = world.statics.some((s) => overlaps(a, s, 0.02));
      const badActor = world.actors.some(
        (other) => other !== a && overlaps(a, other, other.type === "pedestrian" ? 0.2 : 0.05),
      );
      if (badRoad || badStatic || badActor) {
        relocateDistantVehicle(world, a, origin, world.actors, cleanupRng);
      }
    }

    // Seed translation motion & surface state cleanly across all vehicles at tick 0
    for (let i = 0; i < world.actors.length; i++) {
      const actor = world.actors[i];
      if (actor?.type !== "vehicle") continue;
      sampleStagedVehicleSurface(world, actor);
      seedVehicleMotion(actor);
      actor.previous = copyActorPose(actor);
    }

    if (world.district?.pursuitExits?.length) {
      const distantExits = world.district.pursuitExits
        .filter((ex) => distance(ex, player) >= 48)
        .map((ex) => ({ ...ex }));
      if (distantExits.length) state.exits = distantExits;
    }

    // Rebuild spatial index, live line-of-sight dispatch contact, squad roles, sensors & 10 Hz scan
    world.actorIndex = new SpatialIndex(world.actors);
    if (state.response) {
      updatePursuitResponse(world, true);
      if (state.response.lastSeen) {
        assignGtaSquad(state.patrols, state.response.lastSeen);
      }
    }
    if (isTacticalCandidate(state) && !state.gta.publicRouteGoal) {
      state.gta.escapeGoal = selectFarEscapeGoal(world);
    }
    world.updateSensors(false);
    if (state.gta.config.ruleset === "dispatch-v1") {
      state.gta.scanner = new PursuitScanner();
      state.gta.scan = state.gta.scanner.sample(world);
    }

    const countRadiusM = isHardScenario ? HARD_ENCIRCLEMENT_RADIUS_M : ENCIRCLEMENT_RADIUS_M;
    const initialEncirclers = world.actors.filter(
      (a) =>
        a.type === "vehicle" &&
        a !== player &&
        Math.hypot(a.x - origin.x, a.z - origin.z) <= countRadiusM,
    ).length;
    const nearestEncirclerM = ringVehicles.length
      ? Number(
          Math.min(...ringVehicles.map((v) => Math.hypot(v.x - origin.x, v.z - origin.z))).toFixed(2),
        )
      : null;

    const surviveState = {
      mode: AI_SURVIVE_MODE,
      seed,
      scenarioId,
      startedTick: world.tick,
      anchorRoadId: anchor.anchorRoad.id,
      crossRoadId: anchor.crossRoad.id,
      archetype,
      originX: origin.x,
      originZ: origin.z,
      originHeading: origin.heading,
      pocketRadiusM: BREAKOUT_POCKET_RADIUS_M,
      escapeGapAngleRad,
      escapeGapWidthM,
      initialEncirclers,
      nearestEncirclerM,
      surfaceKind: playerSurface?.surfaceKind ?? "asphalt",
      brokenOut: false,
      cleanBreakout: false,
      breakoutTimeS: null,
      maxDisplacementM: 0,
      maxSpeedKmh: Number((Math.abs(player.speed) * 3.6).toFixed(2)),
      survivalTimeS: 0,
    };
    state.survive = surviveState;
    return surviveState;
  } finally {
    if (world.rng && savedWorldRngState !== undefined) {
      world.rng.state = savedWorldRngState;
    }
    if (state.rng && savedPursuitRngState !== undefined) {
      state.rng.state = savedPursuitRngState;
    }
  }
}

function isTacticalCandidate(state) {
  return state?.gta?.config?.tacticalPursuit === TACTICAL_PURSUIT_MODE;
}

export function stageAiSurviveEncirclement(world, options = {}) {
  if (!world || world.environment !== "metro") {
    throw new Error("AI Survive encirclement requires a Metro City world");
  }
  const level = clamp(Math.round(Number(options.difficulty ?? options.level ?? 5) || 5), 3, 5);
  const record = options.record !== false;
  const config = buildAiSurvivePursuitConfig({ ...options, difficulty: level });
  world.command({ type: "street-pursuit-start", level, variant: "gta", config }, record);
  return world.pursuit.survive;
}

export function evaluateAiSurviveProgress(world, state = world?.pursuit?.survive) {
  if (!world?.player || !state) return state ?? null;
  const player = world.player;
  const pursuit = world.pursuit;

  if (
    pursuit?.phase === "running" &&
    pursuit.patrols?.size &&
    HARD_SCENARIO_SET.has(state.scenarioId)
  ) {
    const officialRoadblockCars = pursuit.gta?.roadblock?.cars;
    const elapsedTicks = world.tick - (state.startedTick ?? pursuit.startedTick ?? 0);
    for (const unit of pursuit.patrols) {
      if (!unit || unit.aiState !== "ROADBLOCK") continue;
      if (Array.isArray(officialRoadblockCars) && officialRoadblockCars.includes(unit)) continue;
      const dist = Math.hypot(player.x - unit.x, player.z - unit.z);
      const uFwdX = Math.sin(unit.heading ?? 0);
      const uFwdZ = Math.cos(unit.heading ?? 0);
      const relFwd = (player.x - unit.x) * uFwdX + (player.z - unit.z) * uFwdZ;
      const unfreezeDistM = Math.max(17, (unit._surviveInitialDistM ?? 13.5) + 3.5);
      const tickLimit = unit._surviveUnfreezeTickLimit ?? 150;
      if (dist > unfreezeDistM || relFwd < -3.0 || elapsedTicks > tickLimit) {
        unit.gtaRoadblock = false;
        unit.aiState = "PURSUIT";
        unit.squadRole = "SUPPORT";
        unit.reason = "PURSUIT";
        if (unit.gtaAI) unit.gtaAI.nextPlan = world.tick;
      }
    }
  }

  const disp = Math.hypot(player.x - state.originX, player.z - state.originZ);
  const kmh = Math.abs(player.speed ?? 0) * 3.6;
  state.maxDisplacementM = Math.max(state.maxDisplacementM ?? 0, disp);
  state.maxSpeedKmh = Math.max(state.maxSpeedKmh ?? 0, kmh);
  state.survivalTimeS = pursuit?.metrics?.survivalS ?? state.survivalTimeS ?? 0;
  const radius = state.pocketRadiusM ?? BREAKOUT_POCKET_RADIUS_M;
  if (
    !state.brokenOut &&
    disp >= radius &&
    (player.health ?? 1) > 0 &&
    (pursuit?.metrics?.pedestrianCollisions ?? 0) === 0
  ) {
    state.brokenOut = true;
    state.breakoutTimeS = state.survivalTimeS;
    state.cleanBreakout = (pursuit?.metrics?.collisions ?? 0) === 0;
  }
  return state;
}

export function auditScenarioPhysics(world) {
  const actors = world?.actors ?? [];
  const statics = world?.statics ?? [];
  const roads = world?.roads ?? [];
  const survive = world?.pursuit?.survive ?? null;
  const parkingSlots = world?.pursuit?.crazy?.parking?.slots;
  const parkingLaunched = world?.pursuit?.crazy?.parking?.launched;
  const isParkedSlotCar = (v) =>
    Boolean((parkingSlots && parkingSlots.has(v.id)) || (parkingLaunched && parkingLaunched.has(v.id)));

  const vehicles = [];
  const pedestrians = [];
  for (let i = 0; i < actors.length; i++) {
    const a = actors[i];
    if (!a) continue;
    if (a.type === "vehicle") vehicles.push(a);
    else if (a.type === "pedestrian") pedestrians.push(a);
  }

  let overlapCount = 0;
  for (let i = 0; i < vehicles.length; i++) {
    const v = vehicles[i];
    for (let j = i + 1; j < vehicles.length; j++) {
      if (overlaps(v, vehicles[j], -0.02)) overlapCount++;
    }
    for (let s = 0; s < statics.length; s++) {
      if (overlaps(v, statics[s], -0.02)) {
        overlapCount++;
        break;
      }
    }
    for (let p = 0; p < pedestrians.length; p++) {
      if (overlaps(v, pedestrians[p], 0.1)) {
        overlapCount++;
        break;
      }
    }
  }

  let offRoadVehicleCount = 0;
  for (let i = 0; i < vehicles.length; i++) {
    const v = vehicles[i];
    if (isParkedSlotCar(v)) continue;
    if (!bodyOnRoad(v, roads, 0.12)) offRoadVehicleCount++;
  }

  const startedTick = survive?.startedTick ?? 0;
  let velocitySeedMaxErrMps = 0;
  if ((world?.tick ?? 0) === startedTick) {
    for (let i = 0; i < vehicles.length; i++) {
      const v = vehicles[i];
      if (!(Math.abs(v.speed ?? 0) > 0.01)) continue;
      const vel = vehicleVelocity(v);
      const expectedVx = Math.sin(v.heading ?? 0) * (v.speed ?? 0);
      const expectedVz = Math.cos(v.heading ?? 0) * (v.speed ?? 0);
      const err = Math.hypot(vel.x - expectedVx, vel.z - expectedVz);
      if (err > velocitySeedMaxErrMps) velocitySeedMaxErrMps = err;
    }
  }

  const surfaceSampled = Boolean(
    !world?.terrain ||
      ((!world.terrain.flyover || Number.isFinite(world.player?.ground?.heightM)) &&
        sampleCitySurface(
          world.terrain,
          world.player?.x ?? 0,
          world.player?.z ?? 0,
          world.player?.heading ?? 0,
        )?.surfaceKind),
  );

  return {
    ok:
      overlapCount === 0 &&
      offRoadVehicleCount === 0 &&
      velocitySeedMaxErrMps < 1e-6 &&
      surfaceSampled,
    overlapCount,
    offRoadVehicleCount,
    velocitySeedMaxErrMps,
    surfaceSampled,
    encirclerCount: survive?.initialEncirclers ?? 0,
    scenarioId: survive?.scenarioId ?? null,
    seed: survive?.seed ?? world?.config?.seed ?? null,
  };
}

