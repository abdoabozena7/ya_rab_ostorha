import * as THREE from "three";
import { STEP } from "../src/core/config.js";
import { sampleVehicleGround } from "../src/core/city-surfaces.js";
import { getVehicleMounts } from "../src/core/vehicle-spec.js";
import { bodyOnRoad, overlaps, roadFrame, roadPointAt, roadProject } from "../src/core/geometry.js";
import { registerCrowdAheadRoute } from "../src/core/pedestrian.js";
import { SpatialIndex } from "../src/core/spatial-index.js";
import { clearVehicleMotion } from "../src/core/vehicle.js";
import { World } from "../src/core/world.js";
import { createVisualClient } from "../src/integration/bridge.js";
import { WorldView } from "../src/render/world-view.js";

const WIDTH = 640, HEIGHT = 360, CORRIDOR_HALF_M = 1.15, FRESHNESS_MS = 750;
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const check = (condition, message) => { if (!condition) throw new Error(message); };
const sum = bytes => globalThis.crypto.subtle.digest("SHA-256", bytes).then(ab =>
  [...new Uint8Array(ab)].map(byte => byte.toString(16).padStart(2, "0")).join(""));
const hashJSON = obj => sum(new TextEncoder().encode(JSON.stringify(obj)));
const printablePose = actor => ({
  id: actor.id, type: actor.type, kind: actor.kind ?? null, x: actor.x, z: actor.z,
  heading: actor.heading ?? 0, speed: actor.speed ?? 0,
  length: actor.length ?? null, width: actor.width ?? null, radius: actor.radius ?? null,
});
const jpegBytes = text => Uint8Array.from(atob(text), char => char.charCodeAt(0));
const frameKey = (streamId, frameId) => `${streamId}/${frameId}`;
const trackFrameKey = (id, streamId, frameId) => JSON.stringify([id, streamId, frameId]);

async function jpegColorWitness(bytes) {
  const image = await createImageBitmap(new Blob([bytes], { type: "image/jpeg" }));
  try {
    check(image.width === WIDTH && image.height === HEIGHT, "Rendered JPEG has the wrong optical raster size.");
    const canvas = new OffscreenCanvas(32, 18);
    const ctx = canvas.getContext("2d", { willReadFrequently: true });
    ctx.drawImage(image, 0, 0, canvas.width, canvas.height);
    const { data } = ctx.getImageData(0, 0, canvas.width, canvas.height);
    const colors = new Set();
    let chromaticSamples = 0;
    for (let i = 0; i < data.length; i += 4) {
      const rgb = [data[i], data[i + 1], data[i + 2]];
      colors.add(rgb.join(","));
      if (Math.max(...rgb) - Math.min(...rgb) >= 3) chromaticSamples++;
    }
    return { uniqueSamples: colors.size, chromaticSamples, sampleCount: canvas.width * canvas.height };
  } finally { image.close(); }
}

function routeKnot(path, tick) {
  const end = path.findIndex(knot => knot.tick > tick);
  if (end < 0) return path.at(-1);
  const a = path[end - 1], b = path[end], mix = (tick - a.tick) / (b.tick - a.tick);
  return { forwardM: a.forwardM + (b.forwardM - a.forwardM) * mix, rightM: a.rightM + (b.rightM - a.rightM) * mix };
}

function locateBumperClearance(ego, person) {
  const sin = Math.sin(ego.heading), cos = Math.cos(ego.heading);
  const x = person.x - ego.x - sin * ego.length / 2, z = person.z - ego.z - cos * ego.length / 2;
  const side = Math.max(0, Math.abs(x * cos - z * sin) - ego.width / 2);
  return Math.hypot(side, x * sin + z * cos) - person.radius;
}

export function classifyVisionHoldoutBrake(appliedBrake, guard, sources) {
  if (!(appliedBrake > 0)) return "none";
  if (guard) return "guard";
  if (!["camera-pixels", "both"].includes(sources.appliedSource)) return "route";
  const { visual } = sources;
  return !visual?.available || visual.reason === "camera-cap-release" ? "unavailable-hold" : "camera";
}

export function resolveVisionBrakeSupport({ visual, state, frameResults, trackObservations, tick, atMs }) {
  const support = { trackId: visual?.evidenceTrackId ?? null, latestFrameId: visual?.frameId ?? null };
  const unmapped = reason => ({ ...support, status: "unmapped", reason });
  if (!visual?.available || typeof visual.streamId !== "string" ||
      state?.streamId !== visual.streamId || state.frameId !== visual.frameId)
    return unmapped("visual-snapshot-mismatch");
  const track = state.tracks?.find(row => row.id === visual.evidenceTrackId);
  if (!track || !["person", "vehicle"].includes(track.label) || track.streamId !== visual.streamId ||
      !Number.isSafeInteger(track.frameId))
    return unmapped("no-exact-camera-track");
  const { label: trackLabel } = track;
  support.trackLabel = trackLabel;
  if (visual.reason !== "camera-evidence-hold" &&
      (visual.reason === "observed-vehicle-view-caution") !== (trackLabel === "vehicle"))
    return unmapped("track-class-does-not-match-visual-reason");
  const continuation = ["committed-visual-stop", "awaiting-visual-clearance"].includes(visual.reason);
  const episode = track.stopEpisode;
  if (continuation && (!episode || episode.trackId !== track.id || episode.streamId !== track.streamId ||
      !["stopping", "awaiting-clearance"].includes(episode.phase)))
    return unmapped("no-matching-stop-episode");
  const frameId = continuation ? episode.lastSupportFrameId : track.frameId;
  const simulationTimeS = continuation ? episode.lastSupportTimeS : track.lastSeenS;
  Object.assign(support, { streamId: track.streamId, frameId: frameId ?? null, trackFrameId: track.frameId,
    continuation, simulationTimeS: simulationTimeS ?? null });
  if (!Number.isSafeInteger(frameId) || frameId < 0 || frameId > track.frameId || !Number.isFinite(simulationTimeS))
    return unmapped("invalid-support-frame");
  const observed = frameId === track.frameId ? track : trackObservations.get(trackFrameKey(track.id, track.streamId, frameId));
  if (observed?.label !== trackLabel || !Array.isArray(observed.box) || observed.box.length !== 4 || !observed.box.every(Number.isFinite) ||
      Math.abs(observed.lastSeenS - simulationTimeS) > 1e-8 || !Number.isFinite(observed.lastSeenS))
    return unmapped("historical-track-box-not-retained");
  const record = frameResults.get(frameKey(track.streamId, frameId));
  if (record?.frameId !== frameId || record.streamId !== track.streamId || !Array.isArray(record.detections) ||
      Math.abs(record.simulationTimeS - simulationTimeS) > 1e-8 || !Number.isFinite(record.simulationTimeS))
    return unmapped("support-result-not-retained");
  const matchingBoxes = record.detections.flatMap((row, index) =>
    row.label === trackLabel && Array.isArray(row.box) && row.box.length === 4 &&
      row.box.every((value, i) => value === observed.box[i]) ? [index] : []);
  support.box = observed.box;
  if (matchingBoxes.length !== 1)
    return unmapped(matchingBoxes.length ? "ambiguous-support-box" : "no-unchanged-support-box");
  const { capturedMs, capturedTick, publishedMs } = record;
  if (!Number.isFinite(capturedMs) || !Number.isFinite(publishedMs) || publishedMs < capturedMs || publishedMs > atMs ||
      !Number.isSafeInteger(capturedTick) || capturedTick > tick ||
      Math.abs(capturedTick * STEP - simulationTimeS) > 1e-8 || !Number.isFinite(visual.ageMs) || visual.ageMs < 0)
    return unmapped("support-timing-mismatch");
  const wallAgeMs = atMs - capturedMs, simulationAgeMs = (tick - capturedTick) * STEP * 1000;
  Object.assign(support, { boxIndex: matchingBoxes[0], capturedTick, capturedMs, publishedMs, wallAgeMs, simulationAgeMs,
    controllerAgeMs: visual.ageMs });
  return Math.max(wallAgeMs, simulationAgeMs, visual.ageMs) >= FRESHNESS_MS
    ? { ...support, status: "stale", reason: "support-exceeds-frozen-freshness" }
    : { ...support, status: "fresh" };
}

function segmentIntersectsWall(a, b, wall, floor) {
  const project = p => [
    (p.x - wall.x) * Math.cos(wall.heading) - (p.z - wall.z) * Math.sin(wall.heading),
    (p.x - wall.x) * Math.sin(wall.heading) + (p.z - wall.z) * Math.cos(wall.heading),
    p.y - floor - wall.height / 2,
  ];
  const start = project(a), end = project(b);
  const half = [wall.width / 2, wall.length / 2, wall.height / 2];
  let low = 0, high = 1;
  for (let i = 0; i < 3; i++) {
    const delta = end[i] - start[i];
    if (Math.abs(delta) < 1e-10) {
      if (Math.abs(start[i]) > half[i]) return false;
    } else {
      const p = (-half[i] - start[i]) / delta, q = (half[i] - start[i]) / delta;
      low = Math.max(low, Math.min(p, q));
      high = Math.min(high, Math.max(p, q));
    }
  }
  return low <= high;
}

function openingGeometry({ world, player, target, wall, trial, road, toWorld, route, nominalAt }) {
  const elevation = ({ x, z }) => world.terrainElevationAt(x, z);
  const grade = (forwardM, rightM = 0) =>
    (elevation(toWorld(forwardM + .125, rightM)) - elevation(toWorld(forwardM - .125, rightM))) / .25;
  const targetForward = trial.target?.path[0].forwardM ?? 13.5;
  const targetGrades = (trial.target?.path ?? []).map(({ forwardM, rightM }) => grade(forwardM, rightM));
  const plannedTerrain = {
    egoElevationM: elevation(player), targetElevationM: target ? elevation(target) : null,
    egoGrade: grade(0), targetCorridorGrade: grade(targetForward), targetKnotGrades: targetGrades,
  };
  if (trial.terrain === "slope") {
    const deck = world.terrain.flyover;
    const egoAlong = roadProject(road, player).along;
    const targetAlong = roadProject(road, toWorld(targetForward)).along;
    const westRamp = along => along > deck.min && along < Math.min(deck.max, deck.min + deck.rampM);
    check(deck.id === "ramses-flyover" && deck.road.id === road.id && westRamp(egoAlong) && westRamp(targetAlong) &&
      [plannedTerrain.egoGrade, plannedTerrain.targetCorridorGrade].every(n => n * trial.ego.direction >= .08),
    "Physical opening or crossing is not on the frozen west flyover ramp.");
    plannedTerrain.deck = { min: deck.min, max: deck.max, rampM: deck.rampM, egoAlong, targetAlong };
  } else {
    const laneSamples = Array.from({ length: Math.floor(targetForward / .25) + 1 }, (_, index) => grade(index * .25));
    plannedTerrain.maxAbsGrade = Math.max(...[...laneSamples, ...targetGrades, grade(targetForward)].map(Math.abs));
    check(plannedTerrain.maxAbsGrade <= .005, "Frozen flat opening/target materially slopes.");
  }
  const openingGeometry = { ...plannedTerrain, targetNominal: nominalAt(0) };
  if (wall) {
    const mount = getVehicleMounts(player).camera.position;
    const camera = { ...toWorld(mount.z, -mount.x), y: elevation(player) + .12 + mount.y };
    const floor = elevation(wall) + .12;
    const foot = { x: target.x, z: target.z, y: elevation(target) + .12 };
    const head = { ...foot, y: foot.y + target.body.heightM };
    const clearsWall = route.every(point => !overlaps({ ...player, ...point }, wall, .01));
    const headRay = segmentIntersectsWall(camera, head, wall, floor);
    const footRay = segmentIntersectsWall(camera, foot, wall, floor);
    check(clearsWall && headRay && footRay, "The frozen solid wall does not occlude both opening rays clear of the ego lane.");
    openingGeometry.wallChecks = { clearsWall, headRay, footRay, floor, camera, head, foot };
  }
  return openingGeometry;
}

export async function stageVisionHoldout({ trial, profile, targetSpec, stimulusSha256 }) {
  const world = new World({ ...profile.worldOptions, seed: trial.seed }, profile.environment);
  check(world.environment === "metro" && world.config.cityVersion === 5 && world.config.seed === trial.seed,
    "Not the authored current Metro world/seed.");
  const switched = world.command({ type: "player-vehicle", model: profile.vehicleModel }, false);
  const { player } = world;
  check(switched.ok && player.vehicleModel === profile.vehicleModel, "Failed to select the frozen Metro vehicle.");
  const { ego } = trial;
  const road = world.drivingRoads.find(item => item.id === ego.roadId);
  check(road && (ego.direction === 1 || ego.direction === -1) && !road.flow,
    `Unsupported lane heading on ${ego.roadId}.`);
  const roadBasis = roadFrame(road);
  const toWorld = (forwardM, rightM = 0) => roadPointAt(road, ego.alongM + ego.direction * forwardM,
    ego.direction * ((road.laneOffsetM ?? 0) + rightM));
  const laneCoordinates = point => {
    const projected = roadProject(road, point);
    return { rightM: projected.leftOffset * ego.direction - (road.laneOffsetM ?? 0),
      forwardM: (projected.along - ego.alongM) * ego.direction };
  };
  const inLane = ({ forwardM, rightM }) => forwardM >= 0 && forwardM <= ego.pathLengthM &&
    Math.abs(rightM) <= CORRIDOR_HALF_M + 1e-9;
  const heading = Math.atan2(ego.direction * roadBasis.ux, ego.direction * roadBasis.uz);
  const start = toWorld(0);
  const route = Array.from({ length: Math.ceil(ego.pathLengthM / .5) + 1 }, (_, index) =>
    ({ ...toWorld(Math.min(index * .5, ego.pathLengthM)), roadId: road.id }));
  check(route.every(point => bodyOnRoad({ ...player, ...point, heading }, world.roads)), "Frozen ego path leaves the roadway.");
  check(ego.speedMps > 0 && ego.speedMps <= player.maxSpeed, "Invalid frozen starting/cruise speed.");
  Object.assign(player, start, { heading, steer: 0, speed: ego.speedMps, maxSpeed: ego.speedMps,
    path: route, cursor: 0, parking: null });
  clearVehicleMotion(player);
  if (world.terrain?.flyover) player.ground = sampleVehicleGround(world.terrain, player);
  player.previous = { ...start, heading, speed: player.speed, y: player.y ?? 0 };
  world.routeRevision++;
  world.command({ type: "mode", mode: "auto" }, false);

  let wall = null;
  if (trial.occluder) {
    const o = trial.occluder;
    wall = { ...toWorld(o.forwardM, o.rightM), id: o.id, type: "static", kind: "wall",
      heading: heading + o.headingOffsetRad, width: o.widthM, length: o.lengthM, height: o.heightM };
    check(!world.statics.some(site => site.id === wall.id || overlaps(site, wall)),
      "Frozen occluder intersects Metro geometry.");
    world.statics.push(wall);
    world.staticIndex = new SpatialIndex(world.statics);
  }
  let target = null;
  let proposal = null;
  let nominalAt = () => null;
  if (trial.target) {
    const { path } = trial.target;
    const spec = { ...targetSpec, ...trial.target };
    target = world.actors.findLast(actor => actor.type === "pedestrian" && actor.kind === spec.kind);
    check(target && !world.actors.some(actor => actor.id === spec.id), "The frozen target cannot replace one ambient person.");
    const head = path[0], mover = path.find(k => k.forwardM !== head.forwardM || k.rightM !== head.rightM);
    const initial = toWorld(head.forwardM, head.rightM);
    const look = mover ? toWorld(mover.forwardM, mover.rightM) : initial;
    const targetHeading = mover ? Math.atan2(look.x - initial.x, look.z - initial.z) : heading;
    Object.assign(target, initial, { id: spec.id, phase: spec.phase, road, heading: targetHeading, speed: 0, radius: spec.radiusM,
      pause: 0, wait: 0, motionMode: "stop", previous: { ...initial, heading: targetHeading, speed: 0 } });
    check(!inLane(laneCoordinates(target)), "Frozen target starts inside the declared ego corridor.");
    nominalAt = tick => {
      const { forwardM, rightM } = routeKnot(path, tick);
      return { forwardM, rightM, ...toWorld(forwardM, rightM), inLane: inLane({ forwardM, rightM }) };
    };
    // The test supplies only this actor's exogenous motion proposal; World still owns acceptance, sensors and contacts.
    registerCrowdAheadRoute(target, [initial, look]);
    const ordinary = world.pedestrianMotion;
    world.pedestrianMotion = function (person) {
      if (person !== target) return ordinary.call(this, person);
      const a = routeKnot(path, this.tick), b = routeKnot(path, this.tick + 1);
      const here = toWorld(a.forwardM, a.rightM), nominal = toWorld(b.forwardM, b.rightM);
      const dx = nominal.x - here.x, dz = nominal.z - here.z;
      const speed = Math.hypot(dx, dz) / STEP;
      check(speed <= 1.5 + 1e-8, "Frozen target proposal exceeds its declared speed bound.");
      const next = { ...person, x: person.x + dx, z: person.z + dz, speed,
        heading: speed > 1e-8 ? Math.atan2(dx, dz) : person.heading,
        reason: speed > 1e-8 ? "walking" : "stationary", motionMode: speed > 1e-8 ? "ambient" : "stop", blockedBy: null };
      proposal = { x: next.x, z: next.z, nominal, speedMps: speed };
      return next;
    };
  }
  for (const actor of [player, target, wall].filter(Boolean)) {
    check(!world.actors.some(other => other !== actor && overlaps(actor, other, .01)) &&
      !world.statics.some(other => other !== actor && overlaps(actor, other, .01)),
    `${actor.id} overlaps an existing World body at the frozen opening.`);
  }
  world.actorIndex = new SpatialIndex(world.actors);
  world.updateSensors();
  const population = { traffic: 0, pedestrians: 0 };
  for (const a of world.actors) {
    if (a === player) continue;
    if (a.type === "vehicle") population.traffic++;
    else if (a.type === "pedestrian") population.pedestrians++;
  }
  check(population.traffic === profile.worldOptions.traffic && population.pedestrians === profile.worldOptions.pedestrians,
    "Authoring changed the frozen ambient population.");
  const opening = {
    tick: world.tick, world: world.environment, config: world.config, vehicle: player.vehicleModel,
    rngState: world.rng.state, ego: printablePose(player), ground: player.ground ?? null,
    route, actors: world.actors.map(printablePose), statics: world.statics.map(site =>
      [site.id, site.kind, site.x, site.z, site.heading ?? 0, site.length ?? 0, site.width ?? 0, site.height ?? 0]),
    target: target ? { id: target.id, kind: target.kind, phase: target.phase, body: target.body } : null,
    sensorReturns: world.sensors.rays.map(ray => [ray.hitId ?? null, ray.distanceM ?? ray.distance ?? null]),
    geometry: openingGeometry({ world, player, target, wall, trial, road, toWorld, route, nominalAt }),
  };
  return { world, player, target, wall, population, opening, openingSha256: await hashJSON(opening), stimulusSha256,
    laneCoordinates, inLane, nominalAt, getProposal: () => proposal };
}

function instrumentWorld(stage) {
  const { world, player, target, laneCoordinates, inLane, nominalAt } = stage;
  const original = world.districtDrivingCommand;
  const trackObservations = new Map();
  let shadow = null;
  world.districtDrivingCommand = function (actor, requested, ownMotion, nowS, usePlannedPath) {
    const applied = original.call(this, actor, requested, ownMotion, nowS, usePlannedPath);
    if (actor === player) {
      const sources = applied.districtSources;
      const withoutCamera = { ...requested,
        targetSpeed: Math.min(sources.behaviorMps, sources.map?.targetSpeedMps ?? Infinity) };
      const independent = this.safeSpeed(actor, withoutCamera, usePlannedPath);
      shadow = { capMps: independent.targetSpeed, obstacleId: independent.blockedBy ?? null,
        reason: independent.reason, brakes: independent.targetSpeed < Math.min(player.speed, withoutCamera.targetSpeed) - .05 };
    }
    return applied;
  };
  return function measure(tick, atMs, frameResults, staleWitness, step = true) {
    const corridor = target && laneCoordinates(target);
    const previousImpact = player.vehicle.damage?.impactCount ?? 0;
    const sample = { tick, atMs, speedMps: player.speed, x: player.x, z: player.z, heading: player.heading,
      targetPose: target ? printablePose(target) : null, corridor, nominal: nominalAt(tick),
      targetInLane: corridor !== null && inLane(corridor),
      bumperClearanceM: target ? locateBumperClearance(player, target) : null,
      appliedBrake: 0, guardWouldBrake: false, source: "none" };
    if (!step) return sample;
    shadow = null;
    world.step();
    check(world.tick === tick + 1 && shadow, "The current World/actuator did not execute exactly one fixed tick.");
    const sources = player.districtSources ?? {};
    const visual = sources.visual, state = world.visualState;
    for (const track of state?.tracks ?? []) {
      if (["person", "vehicle"].includes(track.label)) {
        const key = trackFrameKey(track.id, track.streamId, track.frameId);
        if (!trackObservations.has(key)) trackObservations.set(key, track);
      }
    }
    const appliedBrake = player.vehicle.controls.brake;
    const impact = player.vehicle.damage?.impactCount ?? 0;
    const contact = impact > previousImpact;
    const guard = shadow.brakes || sources.appliedSource === "physical-guard" || contact;
    Object.assign(sample, { appliedBrake, guardWouldBrake: guard, requestedMps: sources.requestedMps,
      behaviorMps: sources.behaviorMps, finalMps: sources.finalMps, independentGuard: shadow,
      productionSource: sources.appliedSource, playerReason: player.reason, blockedBy: player.blockedBy ?? null,
      visualAgeMs: visual?.ageMs ?? null, visualReason: visual?.reason ?? null, visualAvailable: visual?.available ?? false,
      visualStatus: state?.status ?? null, visualCapMps: visual?.targetSpeedMps ?? null,
      visualFrameId: visual?.frameId ?? null, visualStreamId: visual?.streamId ?? null,
      evidenceTrackId: visual?.evidenceTrackId ?? null,
      composedMps: sources.composedMps, contact: contact ? player.vehicle.damage.lastImpact : null,
      targetProposal: target ? stage.getProposal() : null,
      targetAccepted: target ? printablePose(target) : null, targetBlockedBy: target?.blockedBy ?? null });
    sample.source = classifyVisionHoldoutBrake(appliedBrake, guard, sources);
    if (staleWitness && !guard && visual?.available === false && state?.status === "stale" &&
        state.frameId === staleWitness.frameId && state.streamId === staleWitness.streamId &&
        visual.targetSpeedMps === 0 && sources.finalMps === 0 && sources.behaviorMps > 0 && shadow.capMps > 0 &&
        ["camera-pixels", "both"].includes(sources.appliedSource) &&
        (sample.source === "unavailable-hold" || (sample.speedMps === 0 && player.speed === 0 &&
          player.x === sample.x && player.z === sample.z))) {
      Object.assign(sample, { source: "unavailable-hold", streamId: staleWitness.streamId, frameId: staleWitness.frameId });
      return sample;
    }
    if (sample.source !== "camera") return sample;
    const support = sample.cameraSupport = resolveVisionBrakeSupport({ visual, state, frameResults, trackObservations, tick, atMs });
    if (support.status === "fresh")
      Object.assign(sample, { source: support.trackLabel === "vehicle" ? "camera-vehicle" : "camera",
        streamId: support.streamId, frameId: support.frameId, boxIndex: support.boxIndex });
    else if (support.status === "stale")
      sample.source = "unavailable-hold"; // Keep an expired continuation distinct from a native absence-control witness.
    return sample;
  };
}

function rendererSetup() {
  const renderer = new THREE.WebGLRenderer({ antialias: true, powerPreference: "high-performance" });
  const gl = renderer.getContext();
  const extension = gl.getExtension("WEBGL_debug_renderer_info");
  const adapter = extension ? gl.getParameter(extension.UNMASKED_RENDERER_WEBGL) : gl.getParameter(gl.RENDERER);
  const integrated = /Radeon\(TM\) Graphics|Intel|UHD|Iris|SwiftShader|Basic Render/i.test(adapter ?? "");
  Object.assign(renderer, { outputColorSpace: THREE.SRGBColorSpace, toneMapping: THREE.ACESFilmicToneMapping,
    toneMappingExposure: 1.14 });
  renderer.shadowMap.enabled = true;
  renderer.shadowMap.autoUpdate = false;
  renderer.shadowMap.type = integrated ? THREE.BasicShadowMap : THREE.PCFSoftShadowMap;
  renderer.setDrawingBufferSize(960, 540, 1);
  document.body.append(renderer.domElement);
  return { renderer, adapter, integrated };
}

function cleanFront(view, integrated, run) {
  const names = ["pursuit-lightbar-halos", ...(integrated ?
    ["pursuit-bounce-red", "pursuit-bounce-blue", "player-street-key-light", "player-street-fill-light"] : [])];
  const hidden = [view.playerRig?.root, view.route, view.crashEffects?.layer, view.streetSurfaces?.fxGroup,
    ...names.map(name => view.scene.getObjectByName(name))].filter(Boolean);
  const saved = hidden.map(node => node.visible);
  hidden.forEach(node => { node.visible = false; });
  view.streetSurfaces?.setSensorCleanMode?.(true);
  try { return run(); }
  finally {
    hidden.forEach((node, i) => { node.visible = saved[i]; });
    view.streetSurfaces?.setSensorCleanMode?.(false);
  }
}

export async function runVisionHoldoutArm({ trial, profile, targetSpec, stimulusSha256, arm, selectedModel, expectedOpening }) {
  const { createMetroVisionHoldoutLabeler } = await import("./metro-vision-holdout-labels.mjs");
  const stage = await stageVisionHoldout({ trial, profile, targetSpec, stimulusSha256 });
  const { world, player, target, wall, opening, openingSha256, population } = stage;
  check(openingSha256 === expectedOpening, "Actual browser arm did not initialize to its frozen matched opening.");
  const measure = instrumentWorld(stage);
  const { renderer, integrated, adapter } = rendererSetup();
  const view = new WorldView(world);
  const labeler = createMetroVisionHoldoutLabeler(renderer);
  labeler.track(view);
  const camera = new THREE.PerspectiveCamera(76, WIDTH / HEIGHT, .1, 250);
  const shots = new Map(), frameResults = new Map(), trace = [], comparisons = [], statuses = [];
  const cameraArm = arm === "camera-first", missing = trial.stimulus === "missing", stale = trial.stimulus === "stale";
  const delivers = tick => !missing && (!stale || tick <= trial.cameraDelivery.lastDeliveryTick);
  const originalActors = new Set(world.actors);
  const errors = [];
  let lastSelected = null, before = null, ready = null, sampling = null;
  const client = createVisualClient({
    renderer,
    onStatus(status) { statuses.push({ tick: world.tick, atMs: performance.now(), status: status.status, error: status.error }); },
    onFrame(frame) {
      const shot = shots.get(frameKey(frame.streamId, frame.frameId));
      if (!shot) return;
      shot.frame = frame;
      shot.jpegPublishedMs = performance.now();
      if (cameraArm && delivers(shot.tick)) {
        const later = globalThis.__metroCompareFrame(frame).then(value => {
          shot.comparison = value.result ? { ...value.result, publishedMs: performance.now() } : null;
          shot.comparisonDispatch = value.dispatch;
        }).catch(err => { shot.comparisonError = err.message; });
        comparisons.push(later);
      }
    },
    onResult(result) {
      if (!delivers(Math.round(result.simulationTimeS / STEP)))
        return errors.push("Unwanted visual observation in the absent-camera arm.");
      if (!Object.keys(selectedModel).every(key => result.model?.[key] === selectedModel[key]))
        return errors.push("Wrong selected production model identity.");
      const key = frameKey(result.streamId, result.frameId), shot = shots.get(key);
      if (!shot?.frame || shot.frame.simulationTimeS !== result.simulationTimeS)
        return errors.push("Selected result is not bound to the exact captured JPEG.");
      const measurement = { ...result, publishedMs: performance.now(), capturedMs: shot.capturedMs, capturedTick: shot.tick };
      frameResults.set(key, measurement);
      lastSelected = measurement;
      if (cameraArm) world.command({ type: "visual-observation", result }, false);
    },
  });
  function prepare() {
    const root = view.sync(1), mount = view.playerRig?.getCameraPose("sensor");
    check(mount, "No production front camera mount.");
    root.updateMatrixWorld(true);
    camera.position.copy(root.localToWorld(new THREE.Vector3(mount.position.x, mount.position.y, mount.position.z)));
    camera.lookAt(root.localToWorld(new THREE.Vector3(mount.target.x, mount.target.y, mount.target.z)));
    view.prepareFrame({ cameras: [camera] });
  }
  async function capture(tick) {
    if (sampling) await sampling;
    prepare();
    renderer.shadowMap.needsUpdate = true;
    const shot = { tick, truth: null, frame: null, comparison: null };
    shots.set(frameKey(client.streamId, (client.previewFrame?.frameId ?? 0) + 1), shot);
    cleanFront(view, integrated, () => {
      client.capture(view.scene, camera, player, world.tick * STEP, world.terrainElevationAt);
      const stamp = client.previewFrame;
      check(stamp && shots.get(frameKey(stamp.streamId, stamp.frameId)) === shot,
        `Dedicated front capture did not submit the frozen sample tick ${tick}.`);
      const timing = client.timings.find(row => row.streamId === stamp.streamId && row.frameId === stamp.frameId);
      check(timing && timing.simulationTimeS === tick * STEP, "Dedicated front camera captured the wrong tick.");
      shot.capturedMs = timing.startedMs;
      shot.truth = labeler.capture({ view, camera, width: WIDTH, height: HEIGHT, targetActorId: target?.id ?? null });
      shot.labelDiagnostics = labeler.diagnostics();
      check(shot.labelDiagnostics?.imageTruth, "Exact renderer target-visibility witness is absent.");
    });
    sampling = (async () => {
      const start = performance.now();
      while (!shot.frame && performance.now() - start < 3000) await sleep(8);
      check(shot.frame, `No real JPEG readback for sample tick ${tick}.`);
    })();
    await sampling;
    if (delivers(tick)) {
      const key = frameKey(shot.frame.streamId, shot.frame.frameId);
      while (!frameResults.has(key) && performance.now() - shot.capturedMs < FRESHNESS_MS) await sleep(8);
    }
  }
  try {
    client.setPreviewEnabled(true);
    if (!missing) {
      const start = await client.start();
      check(start.ok, start.error ?? "Production camera worker did not start.");
      if (cameraArm) world.command({ type: "visual-reset", streamId: start.streamId }, false);
    }
    world.command({ type: "visual-mode", mode: cameraArm ? "vision-first" : "sensors-only" }, false);
    const deadline = performance.now() + 30_000;
    do {
      prepare();
      ready = view.actorDiagnostics();
      if (ready.ready && ready.pendingPeople === 0 && ready.loadingPeopleAssets === 0 && view.scene.environment) break;
      await sleep(20);
    } while (performance.now() < deadline);
    check(ready.ready && ready.pendingPeople === 0 && ready.loadingPeopleAssets === 0 && view.scene.environment &&
      !view.status.failed.length, "Current WorldView assets did not become ready.");
    cleanFront(view, integrated, () => {
      renderer.shadowMap.needsUpdate = true;
      renderer.render(view.scene, camera);
      labeler.capture({ view, camera, width: WIDTH, height: HEIGHT, targetActorId: target?.id ?? null });
    });
    before = performance.now();
    const sampleTicks = new Set(trial.sampleTicks);
    let nextAt = before;
    for (let tick = 0; tick <= trial.durationTicks; tick++) {
      if (nextAt > performance.now()) await sleep(nextAt - performance.now());
      const at = performance.now();
      if (sampleTicks.has(tick)) await capture(tick);
      const staleWitness = cameraArm && stale && tick >= trial.cameraDelivery.firstScoredStaleTick ? lastSelected : null;
      trace.push(measure(tick, performance.now(), frameResults, staleWitness, tick < trial.durationTicks));
      check(world.actors.length === originalActors.size && world.actors.every(actor => originalActors.has(actor)),
        "Current City ambient actors were not retained.");
      nextAt = Math.max(at + STEP * 1000, performance.now());
    }
    await sleep(760);
    await Promise.all(comparisons);
    if (stale && !lastSelected) errors.push("Stale control did not first admit a real selected-camera result.");
  } catch (failure) { errors.push(failure.stack ?? failure.message); }
  finally {
    await Promise.allSettled(comparisons);
    for (const [component, dispose] of [
      ["perception", async () => { if (client.enabled) check((await client.stop()).ok, "Vision stop was not acknowledged."); }],
      ["client", () => client.dispose()], ["labeler", () => labeler.dispose()], ["WorldView", () => view.dispose()],
      ["renderer", () => { renderer.dispose(); renderer.domElement.remove(); }],
    ]) {
      try { await dispose(); }
      catch (failure) { errors.push(`${component} cleanup: ${failure.message}`); }
    }
  }
  const supportIssues = trace.filter(row => row.cameraSupport && row.cameraSupport.status !== "fresh")
    .map(row => ({ tick: row.tick, ...row.cameraSupport }));
  const unmapped = supportIssues.filter(row => row.status === "unmapped");
  if (unmapped.length)
    errors.push(`Unable to attribute ${unmapped.length} camera brake ticks to an unchanged supporting observation.`);
  for (const shot of shots.values()) if (shot.comparisonError)
    errors.push(`Sample tick ${shot.tick} comparison worker: ${shot.comparisonError}`);
  const frames = await Promise.all([...shots.values()].filter(shot => shot.frame).map(async shot => {
    const { frame, tick, truth, labelDiagnostics, capturedMs, jpegPublishedMs, comparison, comparisonDispatch, comparisonError } = shot;
    const bytes = jpegBytes(frame.imageJpegBase64);
    const jpegSha256 = await sum(bytes);
    let colorWitness;
    try {
      colorWitness = await jpegColorWitness(bytes);
      check(colorWitness.uniqueSamples > 1 && colorWitness.chromaticSamples > 0, "Blank or monochrome front JPEG.");
    } catch (failure) { errors.push(`Sample tick ${tick}: ${failure.message}`); }
    const exact = value => value ? { ...value, jpegSha256 } : null;
    return { caseId: trial.id, arm, tick, streamId: frame.streamId, frameId: frame.frameId,
      jpegSha256, imageJpegBase64: frame.imageJpegBase64, truth, labelDiagnostics, colorWitness, capturedMs, jpegPublishedMs,
      transport: { camera: frame.camera, ego: frame.ego, simulationTimeS: frame.simulationTimeS, comparisonDispatch, comparisonError },
      results: { selected: exact(frameResults.get(frameKey(frame.streamId, frame.frameId))), comparison: exact(comparison) } };
  }));
  return { opening, openingSha256, stimulusSha256, population, targetId: target?.id ?? null,
    trace, frames: cameraArm && missing ? [] : frames, ...(cameraArm && missing ? { withheldFrames: frames } : {}),
    evidence: { renderer: adapter, worldTick: world.tick, simulationStepS: STEP, captureStartMs: before,
      cameraDelivery: trial.cameraDelivery, statuses, worldAudit: world.audit(), occluder: wall,
      supportIssues, errors, error: errors[0] ?? null } };
}

if (typeof window !== "undefined") {
  window.__runMetroVisionHoldoutArm = runVisionHoldoutArm;
  window.__preflightMetroVisionHoldout = async input => {
    const { opening, openingSha256, population } = await stageVisionHoldout(input);
    return { opening, openingSha256, population };
  };
}
