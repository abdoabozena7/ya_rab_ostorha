import { createHash } from "node:crypto";
import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { join, relative, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { isDeepStrictEqual, parseArgs } from "node:util";
import { CITY_FLYOVER_PROFILE } from "../src/core/city-flyover.js";
import { CITY_PROP_PROFILE } from "../src/core/city-props.js";
import { AGGRESSIVE_CHASE_PRESENCE } from "../src/core/pako-aggressive-police.js";
import { METRO_CITY_CURBS } from "../src/core/pako-curb.js";
import { PATROL_LATERAL_YIELD } from "../src/core/pako-patrol-yield.js";
import { CITY_SUSTAINED_PACK, TACTICAL_PURSUIT_MODE } from "../src/core/pako-tactical-police.js";
import { NATURAL_CROWD_PROFILE } from "../src/core/pedestrian.js";
import { OBSERVED_CORRIDOR_RETREAT, PURSUIT_STOP } from "../src/core/pursuit-controls.js";
import { DISPATCH_DAMAGE_FEEDBACK, HIGH_TEMPO_CHASE_PROFILE, PATROL_TRAFFIC_PREVIEW,
  RELENTLESS_RAM_PURSUIT } from "../src/core/pursuit-gta.js";
import { GRAND_CITY_DENSE_DEFAULTS, METRO_DENSE_CITY } from "../src/core/unified-city.js";
import { KING_LONG_MICROBUS_ID } from "../src/core/vehicle-spec.js";
import { World } from "../src/core/world.js";
import { SMART_ESCAPE_CONTROL, smartRouteAction } from "../src/reinforcement/pako-smart-escape.js";
import { applyFrozenDispatchAction } from "../src/reinforcement/pursuit-controller.js";
import { freezePursuitPolicy, PursuitPpo } from "../src/reinforcement/pursuit-ppo.js";
import { CLEARANCE_ROUTE_CONTEXT } from "../src/reinforcement/pursuit-route-context.js";
import { isDispatchIncident, runPursuitEpisode } from "../src/reinforcement/pursuit-rollouts.js";
import { PURSUIT_SCAN_TICKS } from "../src/signal_processing/pursuit-scanner.js";
import { cityRouteCurriculum, curriculum, routeCurriculum, scripted } from "./train-metro-pursuit.mjs";

const root = fileURLToPath(new URL("../", import.meta.url));
const protocolPath = "config/pursuit-rl-acceptance-protocol.json";
const allowlistPath = "config/pako-release-policies.json";
const incumbentPath = "public/threejs/pako-chase-ppo.json";
const protocolBytes = await readFile(join(root, protocolPath));
const protocol = JSON.parse(protocolBytes);
const chaseCurriculumPath = "config/pursuit-rl-city-escape-focus.json";
const chaseCurriculum = JSON.parse(await readFile(join(root, chaseCurriculumPath), "utf8"));
const surviveCurriculumPath = "config/pursuit-rl-ai-survive.json";
const surviveCurriculum = JSON.parse(await readFile(join(root, surviveCurriculumPath), "utf8"));
const knownSeeds = new Set([curriculum, routeCurriculum, cityRouteCurriculum, chaseCurriculum, surviveCurriculum]
  .flatMap(manifest => [...manifest.trainingSeeds, ...manifest.validationSeeds]));
for (const seed of surviveCurriculum.fineTuneComparisonSeeds) knownSeeds.add(seed);
const fingerprint = bytes => createHash("sha256").update(bytes).digest("hex");
const protocolSha256 = fingerprint(protocolBytes);
const benchmarkInputs = [
  protocolPath, allowlistPath, chaseCurriculumPath, surviveCurriculumPath, "config/pursuit-rl-development.json",
  "config/pursuit-rl-route-development.json", "config/pursuit-rl-city-route-development.json",
  "package.json", "package-lock.json", "tools/evaluate-metro-pursuit.mjs", "tools/train-pako-city-chase.mjs",
  "tools/train-metro-pursuit.mjs", "tools/metro-route-demonstrations.mjs",
];

async function sourceIdentity() {
  const tree = await readdir(join(root, "src"), { recursive: true, withFileTypes: true });
  const paths = benchmarkInputs.concat(tree.filter(entry => entry.isFile()).map(entry =>
    relative(root, join(entry.parentPath, entry.name)).replaceAll("\\", "/"))).sort();
  const files = Object.fromEntries(await Promise.all(paths.map(async path =>
    [path, fingerprint(await readFile(join(root, path)))])));
  return { sha256: fingerprint(JSON.stringify(files)), files };
}

const runtimeIdentity = () => ({
  node: process.version, v8: process.versions.v8, platform: process.platform, arch: process.arch,
});

function populationAudit({ traffic, pedestrians }) {
  const evidence = { initial: null, last: null, originalIds: [], samples: 0, peakPatrols: 0, retained: false };
  let original;
  return { evidence, sample(world) {
    const present = new Set(), counts = { traffic: 0, pedestrians: 0 };
    for (const actor of world.actors) {
      if (actor === world.player || world.pursuit.patrols.has(actor)) continue;
      if (actor.type === "vehicle") counts.traffic++;
      else if (actor.type === "pedestrian") counts.pedestrians++;
      else continue;
      present.add(actor);
    }
    if (!original) {
      original = new Map([...present].map(actor => [actor, { id: actor.id, type: actor.type }]));
      evidence.initial = counts;
      evidence.originalIds = [...original.values()].map(actor => actor.id).sort();
    }
    evidence.last = counts;
    evidence.samples++;
    evidence.peakPatrols = Math.max(evidence.peakPatrols, world.pursuit.patrols.size);
    const missingIds = [], changedIds = [], addedIds = [];
    for (const [actor, { id, type }] of original) {
      if (!present.has(actor)) missingIds.push(id);
      else if (actor.id !== id || actor.type !== type) changedIds.push(id);
    }
    for (const actor of present) if (!original.has(actor)) addedIds.push(actor.id);
    evidence.retained = counts.traffic === traffic && counts.pedestrians === pedestrians &&
      present.size === counts.traffic + counts.pedestrians && new Set(evidence.originalIds).size === original.size &&
      missingIds.length === 0 && changedIds.length === 0 && addedIds.length === 0;
    if (!evidence.retained) {
      evidence.mismatch = { tick: world.tick, missingIds, changedIds, addedIds };
      throw new Error(`Metro ambient population or actor identity changed at tick ${world.tick}`);
    }
  } };
}

export function admitMetroHoldout(manifest) {
  const required = protocol.levels.reduce((sum, level) => sum + level.episodes, 0);
  if (manifest?.schema !== 1 || manifest.mode !== protocol.mode || !Array.isArray(manifest.cases) || manifest.cases.length !== required)
    throw new Error(`Expected a frozen ${required}-episode Metro holdout manifest`);
  const seeds = new Set(), pattern = new RegExp(protocol.seedPattern);
  for (const row of manifest.cases) {
    if (!row || typeof row.seed !== "string" || knownSeeds.has(row.seed) || !pattern.test(row.seed) || seeds.has(row.seed))
      throw new Error("Holdout contains an invalid, repeated, or development seed");
    if (!protocol.levels.some(profile => profile.level === row.level) || !Object.hasOwn(protocol.population, row.density))
      throw new Error("Holdout case has an invalid level or population");
    seeds.add(row.seed);
  }
  for (const profile of protocol.levels) {
    const sameLevel = manifest.cases.filter(row => row.level === profile.level);
    if (sameLevel.length !== profile.episodes || sameLevel.filter(row => row.density === "dense").length !== profile.dense)
      throw new Error("Holdout does not match the predeclared level and density allocation");
  }
  return manifest.cases;
}

function interval(hits, n) {
  if (!n) return null;
  const rate = hits / n, z2 = 1.959963984540054 ** 2, denominator = 1 + z2 / n;
  const mid = (rate + z2 / (2 * n)) / denominator;
  const width = Math.sqrt((rate * (1 - rate) + z2 / (4 * n)) / n) * Math.sqrt(z2) / denominator;
  return { hits, n, rate, interval95: [Math.max(0, mid - width), Math.min(1, mid + width)] };
}

export function summarizeMetroArm(rows) {
  const failures = {};
  let escape = 0, cleanEscape = 0, contacts = 0, closePasses = 0, pedestrians = 0;
  let ambientContacts = 0, ambientPedestrianImpacts = 0;
  for (const row of rows) {
    if (row.error) {
      failures.error = (failures.error ?? 0) + 1;
      continue;
    }
    contacts += row.collisions;
    closePasses += row.nearMisses;
    pedestrians += row.pedestrianImpacts;
    ambientContacts += row.ambientCollisions ?? 0;
    ambientPedestrianImpacts += row.ambientPedestrianImpacts ?? 0;
    if (row.phase === "escaped" && row.pursuitQualified) {
      escape++;
      if (row.collisions === 0) cleanEscape++;
      else failures.escapeWithContact = (failures.escapeWithContact ?? 0) + 1;
    } else {
      const key = row.phase === "escaped" ? "unqualifiedEscape" : row.phase;
      failures[key] = (failures[key] ?? 0) + 1;
    }
  }
  return { legitimate: interval(escape, rows.length), collisionFree: interval(cleanEscape, rows.length),
    contacts, closePasses, pedestrians, ambientContacts, ambientPedestrianImpacts, failures };
}

export async function evaluateMetroPairing(checkpoint, cases, seconds, recordEpisode = () => {}) {
  const source = await sourceIdentity();
  const runtime = runtimeIdentity();
  const frozen = freezePursuitPolicy(checkpoint);
  const untrained = new PursuitPpo(checkpoint.seed, null, checkpoint.observation);
  const controllers = { frozen: frozen.action, untrained: obs => untrained.action(obs), scripted };
  const results = [];
  for (const entry of cases) {
    const profile = protocol.levels.find(row => row.level === entry.level);
    const [traffic, pedestrians] = protocol.population[entry.density];
    const stage = { observation: frozen.observation, wantedLevel: profile.level, wantedLevelMax: profile.level,
      patrols: profile.patrols, traffic, pedestrians, episodeSeconds: seconds };
    const arms = {};
    for (const [name, select] of Object.entries(controllers)) {
      const incidents = [], motion = createHash("sha256"), population = populationAudit(stage);
      try {
        const result = runPursuitEpisode(stage, entry.seed, select, false, (row, events) => {
          if (!row.slice(0, 5).every(Number.isFinite)) throw new Error("Nonfinite accepted pose");
          motion.update(JSON.stringify(row));
          for (const event of events) if (isDispatchIncident(event)) incidents.push(event);
        }, population.sample);
        arms[name] = { ...result.metrics, digest: motion.digest("hex"), incidents, population: population.evidence };
      } catch (error) {
        arms[name] = { error: error.message, digest: motion.digest("hex"), incidents, population: population.evidence };
      }
      await recordEpisode({ ...entry, arm: name, sourceSha256: source.sha256, metrics: arms[name] });
    }
    results.push({ ...entry, arms });
  }
  const levels = protocol.levels.map(profile => {
    const byLevel = results.filter(row => row.level === profile.level);
    return { level: profile.level, ...Object.fromEntries(Object.keys(controllers)
      .map(arm => [arm, summarizeMetroArm(byLevel.map(row => row.arms[arm]))])) };
  });
  const sourceAfterSha256 = (await sourceIdentity()).sha256;
  return { levels, results, provenance: { runtime, protocolSha256, source, sourceAfterSha256,
    sourceStable: source.sha256 === sourceAfterSha256 && source.files[protocolPath] === protocolSha256 } };
}

const isSha256 = value => /^[a-f0-9]{64}$/.test(value ?? "");
const releaseArms = ["candidate", "incumbent", "plannerOnly"];
const releaseSchema = "metro-v5-chase-release-v1";
const splitCustody = Object.freeze({
  manifestSha256: "35cbfa1a99c91f5cad6a78c18fc678fd71e765c5ca1379e4cdea9686f252491f",
  receiptSha256: "38dfa506920c7d96a5d17a196b7284e6d3926996459f7a0ecda187d3c0634061",
  protocolSha256: "f01a80849a7250f6a95ba5d339e6493680d46e1d472ca88d64331950b572ef2e",
});

export function admitMetroReleaseSplit(manifest, custodyReceipt) {
  if (!manifest || !custodyReceipt || fingerprint(manifest) !== splitCustody.manifestSha256 ||
      fingerprint(custodyReceipt) !== splitCustody.receiptSha256 || protocolSha256 !== splitCustody.protocolSha256)
    throw new Error("Release requires the exact independently frozen Metro manifest, custody receipt and protocol.");
  return admitMetroHoldout(JSON.parse(manifest));
}

export async function publicMetroReleaseProfile() {
  // The browser owns this startup wiring; tolerate the pre-integrity and integrity versions, not arbitrary overrides.
  const main = await readFile(join(root, "src/main.js"), "utf8");
  const boot = main.match(/metro: new World\(\{([\s\S]*?)\}, "metro"\)/)?.[1].replace(/\s+/g, "");
  const base = "cityVersion:5,densityProfile:METRO_DENSE_CITY,terrainProfile:CITY_FLYOVER_PROFILE";
  const integrity = boot === `${base},cityIntegrity:CITY_INTEGRITY` &&
    main.includes('const CITY_INTEGRITY = "city-integrity-v1"');
  const liveManual = boot === `${base},cityIntegrity:CITY_INTEGRITY,manualDriveProfile:LIVE_MANUAL_DRIVE_PROFILE` &&
    main.includes('const CITY_INTEGRITY = "city-integrity-v1"') &&
    main.includes('LIVE_MANUAL_DRIVE_PROFILE = "live-manual-v1"');
  const safeSpaceBoot = boot === `${base},cityIntegrity:CITY_INTEGRITY,manualDriveProfile:LIVE_MANUAL_DRIVE_PROFILE,safeSpaceProfile:SAFE_SPACE_PROFILE` &&
    main.includes('const CITY_INTEGRITY = "city-integrity-v1"') &&
    main.includes('LIVE_MANUAL_DRIVE_PROFILE = "live-manual-v1"') &&
    main.includes("SAFE_SPACE_PROFILE");
  const highTempoBoot = (boot === `${base},cityIntegrity:CITY_INTEGRITY,pedestrianRealism:NATURAL_CROWD_PROFILE,manualDriveProfile:LIVE_MANUAL_DRIVE_PROFILE,safeSpaceProfile:SAFE_SPACE_PROFILE` ||
    boot === `${base},cityIntegrity:CITY_INTEGRITY,pedestrianRealism:NATURAL_CROWD_PROFILE,manualDriveProfile:LIVE_MANUAL_DRIVE_PROFILE,safeSpaceProfile:SAFE_SPACE_PROFILE,decisionCoPilot:SEQUENTIAL_COPILOT_PROFILE`) &&
    main.includes('const CITY_INTEGRITY = "city-integrity-v1"') &&
    main.includes('LIVE_MANUAL_DRIVE_PROFILE = "live-manual-v1"') &&
    main.includes("chasePaceProfile: HIGH_TEMPO_CHASE_PROFILE") &&
    main.includes("pursuitAggression: RELENTLESS_RAM_PURSUIT") &&
    main.includes('chaseWeavingProfile: "asphalt-weave-v1"');
  if ((boot !== base && !integrity && !liveManual && !safeSpaceBoot && !highTempoBoot) ||
      !main.includes('worlds.metro.command({ type: "player-vehicle", model: KING_LONG_MICROBUS_ID })'))
    throw new Error("Public Metro boot profile changed; review the release adapter before scoring.");
  return {
    environment: "metro", cityVersion: 5, densityProfile: METRO_DENSE_CITY,
    terrainProfile: CITY_FLYOVER_PROFILE, cityPropProfile: CITY_PROP_PROFILE,
    ...(integrity || liveManual || safeSpaceBoot || highTempoBoot ? { cityIntegrity: "city-integrity-v1" } : {}),
    ...(liveManual || safeSpaceBoot || highTempoBoot ? { manualDriveProfile: "live-manual-v1" } : {}),
    ...(safeSpaceBoot || highTempoBoot ? { safeSpaceProfile: "safe-space-v1" } : {}),
    ...(highTempoBoot ? { pedestrianRealism: NATURAL_CROWD_PROFILE } : {}),
    vehicle: KING_LONG_MICROBUS_ID, vehicleDynamics: "city-realism-v1",
    population: GRAND_CITY_DENSE_DEFAULTS, episodeSeconds: protocol.episodeSeconds,
    chase: "standard", actuator: SMART_ESCAPE_CONTROL, evasionProfile: "bounded-recovery-v1",
    chaseRules: Object.fromEntries(protocol.levels.map(({ level }) => [level, publicChaseConfig(level, highTempoBoot)])),
    plannerOnly: "guarded-smart-route-no-ppo",
    populationAllocation: "immutable seed strata; each arm uses current public boot population",
  };
}

function publicChaseConfig(level, highTempoBoot) {
  return {
    ruleset: "dispatch-v1", damageFeedback: DISPATCH_DAMAGE_FEEDBACK, wantedLevelMax: 5,
    maxActivePatrols: 14, curbSupport: METRO_CITY_CURBS, chasePresence: AGGRESSIVE_CHASE_PRESENCE,
    tacticalPursuit: TACTICAL_PURSUIT_MODE, policeFairness: "city-fair-v1",
    ...(highTempoBoot ? { chasePaceProfile: HIGH_TEMPO_CHASE_PROFILE, chaseWeavingProfile: "asphalt-weave-v1",
      ...(level >= 4 ? { pursuitAggression: RELENTLESS_RAM_PURSUIT } : {}) } : {}),
    ...(level >= 3 ? { cityPackPressure: CITY_SUSTAINED_PACK } : {}),
    ...(level >= 4 ? { routeMemory: OBSERVED_CORRIDOR_RETREAT } : {}),
    patrolTrafficPreview: PATROL_TRAFFIC_PREVIEW, patrolChainYield: PATROL_LATERAL_YIELD,
  };
}

function pose(actor) {
  return [actor.id, actor.x, actor.z, actor.heading, actor.speed];
}

// DOM-free execution of the public standard Chase world and frozen driver, not the legacy training environment.
export function runPublicMetroChase(entry, profile, policy, seconds = profile.episodeSeconds) {
  const { seed, level } = entry;
  const { cityVersion, densityProfile, terrainProfile, cityIntegrity, pedestrianRealism,
    manualDriveProfile, safeSpaceProfile } = profile;
  const world = new World({ seed, cityVersion, densityProfile, terrainProfile, cityIntegrity,
    pedestrianRealism, manualDriveProfile, safeSpaceProfile }, "metro");
  const selected = world.command({ type: "player-vehicle", model: profile.vehicle });
  if (!selected.ok || world.player.vehicleModel !== profile.vehicle || world.config.cityIntegrity !== cityIntegrity ||
      world.config.cityPropProfile !== profile.cityPropProfile || world.config.vehicleDynamics !== profile.vehicleDynamics)
    throw new Error("World did not load the declared public Metro vehicle/profile.");
  if (!Object.hasOwn(profile.chaseRules, level)) throw new Error("Unsupported public Chase release level.");
  world.command({ type: "street-pursuit-start", level, variant: "gta",
    config: { ...profile.chaseRules[level], episodeMaxSeconds: seconds } });
  const run = world.pursuit;
  if (![...run.patrols].some(patrol => patrol.aiState !== "WRECKED"))
    throw new Error("Public Chase could not deploy a patrol at the paired opening.");
  run.cityChase = run.pako = true;
  const driver = run.frozenDriver = {
    policy: policy ?? { observation: CLEARANCE_ROUTE_CONTEXT,
      action: () => smartRouteAction(world)?.action ?? PURSUIT_STOP },
    status: "active", lastTick: -1, decisions: 0, recoverStale: true,
    evasion: profile.evasionProfile === "bounded-recovery-v1", evasiveControl: profile.actuator,
  };
  function syncActuator() {
    if (!cityIntegrity) return;
    const active = driver.status === "active";
    if (Boolean(run.frozenActuatorEnabled) !== active) {
      world.command({ type: "pursuit-driver-physics", active });
      if (Boolean(run.frozenActuatorEnabled) !== active)
        throw new Error("Public Chase actuator state was not applied.");
    }
  }
  syncActuator();
  const initialSha256 = fingerprint(JSON.stringify({
    config: world.config, pursuit: run.gta.config, actors: world.actors.map(pose),
  }));
  const population = populationAudit(profile.population);
  const motion = createHash("sha256");
  let ambientPedestrianImpacts = 0;
  population.sample(world);
  while (run.phase === "running") {
    applyFrozenDispatchAction(world, driver);
    if (driver.status === "fault") throw new Error(`Public Chase controller fault: ${driver.error}`);
    syncActuator();
    world.step();
    const playerPose = pose(world.player), incidents = run.stepEvents.filter(isDispatchIncident);
    if (!playerPose.slice(1).every(Number.isFinite)) throw new Error("Nonfinite public Chase pose.");
    ambientPedestrianImpacts += incidents.filter(event => event.type === "ambient_collision" &&
      [event.first.type, event.second.type].includes("pedestrian")).length;
    motion.update(JSON.stringify([world.tick, playerPose, run.appliedCommand, incidents]));
    if (world.tick % PURSUIT_SCAN_TICKS === 0 || run.phase !== "running") population.sample(world);
  }
  const { metrics } = run;
  return { seed, phase: run.phase, ticks: world.tick, initialSha256, digest: motion.digest("hex"),
    decisions: driver.decisions, pursuitQualified: run.response.dispatch?.escapeEligible === true,
    distanceM: metrics.distanceM, collisions: metrics.collisions, pedestrianImpacts: metrics.pedestrianCollisions,
    nearMisses: metrics.nearCollisions, ambientCollisions: metrics.trafficCollisions, ambientPedestrianImpacts,
    population: population.evidence };
}

function evaluateReleaseRows(cases, context, policies) {
  return cases.flatMap(({ seed, level, density }) => releaseArms.map(arm => {
    const entry = { seed, level, density };
    let metrics;
    try { metrics = runPublicMetroChase(entry, context.profile, policies[arm]); }
    catch (error) { metrics = { error: error.message }; }
    return { ...entry, arm, metrics };
  }));
}

export function scoreMetroReleaseRows(cases, rows, population) {
  const expected = new Map(cases.map(row => [row.seed, row]));
  const paired = new Map();
  if (rows.length !== 3 * cases.length) throw new Error("Release receipt is missing paired arm rows.");
  for (const { seed, level, density, arm, metrics } of rows) {
    const item = expected.get(seed);
    if (!item || item.level !== level || item.density !== density || !releaseArms.includes(arm))
      throw new Error("Release receipt has a different case or comparator.");
    if (!paired.has(seed)) paired.set(seed, new Map());
    if (paired.get(seed).has(arm)) throw new Error("Release receipt repeats an arm.");
    if (!(typeof metrics?.error === "string" && metrics.error.length > 0) &&
        (metrics?.seed !== seed || !["escaped", "busted", "wrecked", "timeout"].includes(metrics.phase) ||
        typeof metrics.pursuitQualified !== "boolean" || !isSha256(metrics.digest) || !isSha256(metrics.initialSha256) ||
        !["ticks", "decisions"].every(key => Number.isSafeInteger(metrics[key]) && metrics[key] > 0) ||
        !["collisions", "nearMisses", "pedestrianImpacts", "ambientCollisions", "ambientPedestrianImpacts"]
          .every(key => Number.isSafeInteger(metrics[key]) && metrics[key] >= 0) ||
        metrics.pedestrianImpacts > metrics.collisions || !Number.isFinite(metrics.distanceM) || metrics.distanceM < 0 ||
        metrics.population?.retained !== true || !isDeepStrictEqual(metrics.population.initial, population) ||
        !isDeepStrictEqual(metrics.population.last, population)))
      throw new Error("Release receipt has invalid or incomplete episode measurements.");
    paired.get(seed).set(arm, metrics);
  }
  for (const arms of paired.values()) {
    const openings = [...arms.values()].filter(row => !row.error).map(row => row.initialSha256);
    if (new Set(openings).size > 1) throw new Error("Release comparator arms did not share the same opening.");
  }
  const levels = protocol.levels.map(({ level }) => {
    const atLevel = cases.filter(row => row.level === level);
    return { level, ...Object.fromEntries(releaseArms.map(arm =>
      [arm, summarizeMetroArm(atLevel.map(({ seed }) => paired.get(seed).get(arm)))])) };
  });
  const minimumQualified = { 3: 22, 5: 11 };
  const escapeThresholdsMet = levels.every(({ level, candidate }) => !minimumQualified[level] ||
    (candidate.legitimate?.n === 36 && candidate.legitimate.hits >= minimumQualified[level]));
  const cleanCounts = Object.fromEntries(releaseArms.map(arm =>
    [arm, levels.reduce((total, row) => total + (row[arm].collisionFree?.hits ?? 0), 0)]));
  const cleanGain = cleanCounts.candidate - Math.max(cleanCounts.plannerOnly, cleanCounts.incumbent);
  const collisionFreeGainMet = cases.length === 108 && cleanGain * 100 >= 5 * cases.length;
  const errors = rows.filter(row => row.metrics.error).length;
  return { levels, minimumQualified, escapeThresholdsMet, cleanCounts, cleanGain: cleanGain / cases.length,
    collisionFreeGainMet, errors, thresholdsMet: escapeThresholdsMet && collisionFreeGainMet && errors === 0 };
}

export function inspectMetroReleaseReceipt(receipt, episodeBytes, context, cases) {
  if (receipt?.schema !== releaseSchema || receipt.sourceStable !== true || !isDeepStrictEqual(receipt.context, context))
    throw new Error("Missing or stale release receipt: checkpoint, source, runtime, custody or vehicle/profile differs.");
  if (fingerprint(episodeBytes) !== receipt.episodesSha256)
    throw new Error("Release receipt episode bytes do not match the recorded SHA-256.");
  const rows = episodeBytes.toString("utf8").trimEnd().split("\n").map(line => JSON.parse(line));
  const score = scoreMetroReleaseRows(cases, rows, context.profile.population);
  if (!isDeepStrictEqual(receipt.score, score) || !score.thresholdsMet)
    throw new Error("Release receipt's recomputed paired score does not meet the release thresholds.");
  return score;
}

const serializeRows = rows => rows.map(row => JSON.stringify(row) + "\n").join("");

async function releaseInputs(values) {
  const [candidate, incumbent, manifest, custody, allowlist] = await Promise.all([
    readFile(values.checkpoint), readFile(join(root, incumbentPath)), readFile(values.manifest),
    readFile(values.custody), readFile(join(root, allowlistPath), "utf8"),
  ]);
  if (candidate.length > 2_000_000 || fingerprint(candidate) !== values.candidateSha)
    throw new Error("Checkpoint digest does not match the frozen candidate or exceeds the browser size limit.");
  const policies = {
    candidate: freezePursuitPolicy(JSON.parse(candidate)),
    incumbent: freezePursuitPolicy(JSON.parse(incumbent)),
    plannerOnly: null,
  };
  const identity = (bytes, policy) => ({ sha256: fingerprint(bytes), algorithm: policy.algorithm,
    observation: policy.observation, updates: policy.updates, transitions: policy.transitions });
  const candidateId = identity(candidate, policies.candidate), incumbentId = identity(incumbent, policies.incumbent);
  if (!JSON.parse(allowlist).verified?.some(row => row.sha256 === incumbentId.sha256 &&
      row.observation === incumbentId.observation && row.evasionProfile === "bounded-recovery-v1"))
    throw new Error("The shipped checkpoint is not the expected allowlisted incumbent.");
  if (candidateId.sha256 === incumbentId.sha256)
    throw new Error("The shipped incumbent cannot be its own release challenger.");
  const cases = admitMetroReleaseSplit(manifest, custody);
  const source = await sourceIdentity();
  const context = { source, runtime: runtimeIdentity(), custody: splitCustody,
    profile: await publicMetroReleaseProfile(), candidate: candidateId, incumbent: incumbentId };
  return { cases, context, policies };
}

async function main() {
  const { positionals, values } = parseArgs({ allowPositionals: true, options: {
    help: { type: "boolean" }, checkpoint: { type: "string" }, candidateSha: { type: "string" },
    manifest: { type: "string" }, custody: { type: "string" }, output: { type: "string" },
    receipt: { type: "string" },
  } });
  const usage = "node tools/evaluate-metro-pursuit.mjs evaluate --checkpoint FILE --candidateSha SHA " +
    "--manifest FROZEN_FILE --custody CUSTODY_FILE --output NEW_DIRECTORY\n" +
    "Replace 'evaluate' and '--output NEW_DIRECTORY' with 'verify-release' and '--receipt DIRECTORY' " +
    "for read-only admission. No mode changes the shipped checkpoint or allowlist.";
  if (values.help) return console.log(usage);
  const [mode] = positionals;
  if (positionals.length !== 1 || !["evaluate", "verify-release"].includes(mode) ||
      ![values.checkpoint, values.manifest, values.custody].every(Boolean) || !isSha256(values.candidateSha) ||
      (mode === "evaluate" ? !values.output || values.receipt : !values.receipt || values.output))
    throw new Error(usage);
  const { cases, context, policies } = await releaseInputs(values);
  if (mode === "verify-release") {
    const [receipt, bytes] = await Promise.all([
      readFile(join(values.receipt, "summary.json"), "utf8"), readFile(join(values.receipt, "episodes.ndjson")),
    ]);
    inspectMetroReleaseReceipt(JSON.parse(receipt), bytes, context, cases);
    // Hashes of self-reported outcomes are not authenticity. Re-run the exact frozen match before admitting it.
    if (!bytes.equals(Buffer.from(serializeRows(evaluateReleaseRows(cases, context, policies)))) ||
        (await sourceIdentity()).sha256 !== context.source.sha256)
      throw new Error("Release receipt could not be reproduced on the current frozen runtime.");
    console.log(JSON.stringify({ admissible: true, candidate: context.candidate, source: context.source.sha256,
      allowlistProposal: { sha256: context.candidate.sha256, observation: context.candidate.observation,
        evasionProfile: "bounded-recovery-v1" } }, null, 2));
    return;
  }
  await mkdir(values.output);
  const rows = evaluateReleaseRows(cases, context, policies);
  const bytes = serializeRows(rows);
  await writeFile(join(values.output, "episodes.ndjson"), bytes, { flag: "wx" });
  const score = scoreMetroReleaseRows(cases, rows, context.profile.population);
  const sourceStable = (await sourceIdentity()).sha256 === context.source.sha256;
  await writeFile(join(values.output, "summary.json"), JSON.stringify({
    schema: releaseSchema, context, episodesSha256: fingerprint(bytes), score, sourceStable,
  }, null, 2) + "\n", { flag: "wx" });
  console.log(JSON.stringify({ score, sourceStable, releaseAdmitted: false }, null, 2));
  if (!score.thresholdsMet || !sourceStable) process.exitCode = 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) await main();
