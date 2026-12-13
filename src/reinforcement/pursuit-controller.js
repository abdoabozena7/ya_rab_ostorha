import { PURSUIT_STOP, validatePursuitAction } from "../core/pursuit-controls.js";
import { stageAiSurviveEncirclement } from "../core/ai-survive.js";
import { PURSUIT_SCAN_TICKS } from "../signal_processing/pursuit-scanner.js";
import { getDispatchObservation } from "./gta-pursuit-env.js";
import { guardDispatchAction, selectDispatchMovement, requireDispatchScan } from "./pursuit-shield.js";
import { planDispatchEvasion } from "./pursuit-evasion.js";
import { PAKO_EVASIVE_CONTROL, planPakoEvasiveAction } from "./pako-evasive-control.js";
import { SMART_ESCAPE_CONTROL, planSmartEscapeAction } from "./pako-smart-escape.js";
import { HIGH_TEMPO_CHASE_PROFILE } from "../core/pursuit-gta.js";

const ASPHALT_WEAVE_PROFILE = "asphalt-weave-v1";
const isAsphaltWeave = world => world?.pursuit?.gta?.config?.chaseWeavingProfile === ASPHALT_WEAVE_PROFILE;
const lastDriverObservations = new WeakMap();

export function getLastDriverObservation(driver) {
  return (driver && typeof driver === "object" && lastDriverObservations.get(driver)) || null;
}

function stripNitro(action) {
  if (!action || !Object.prototype.hasOwnProperty.call(action, "nitro")) return action;
  const { steer, throttle, brake, gear } = action;
  return { steer, throttle, brake, gear };
}

function dispatchCommandAction(action) {
  if (!action?.nitro) return action;
  try {
    return validatePursuitAction(action);
  } catch {
    return stripNitro(action);
  }
}

function setPedestrianNitroHold(player, suppressed) {
  if (!player || typeof player !== "object") return;
  const desc = Object.getOwnPropertyDescriptor(player, "nitroSuppressedByPedestrian");
  if ((desc && desc.writable) || (!desc && Object.isExtensible(player))) {
    player.nitroSuppressedByPedestrian = Boolean(suppressed);
  }
}

function visualCrossingBrake(visual, cameraStream, guarded) {
  if (!cameraStream || guarded.reason || guarded.action.gear !== 1 || !guarded.action.throttle ||
      visual?.source !== "visual-prediction" || visual.streamId !== cameraStream || !visual.available ||
      visual.status !== "ready" || !Number.isSafeInteger(visual.frameId) ||
      !Number.isFinite(visual.ageMs) || visual.ageMs < 0 || visual.ageMs > 650) return null;
  const decision = visual.decision;
  if (!decision?.brake || decision.available !== true || decision.evidenceFrameId !== visual.frameId) return null;
  if (decision.reason === "observed-person-crossing-conflict") {
    if (!visual.forecasts?.some(forecast => forecast.trackId === decision.trackId && forecast.qualified &&
        forecast.conflict && forecast.label === "person")) return null;
  } else if (decision.reason === "committed-visual-stop" || decision.reason === "awaiting-visual-clearance") {
    // Reuse the predictor's bounded stop episode rather than reframing the
    // slowdown itself as loss of crossing risk on the next decision.
    const track = visual.tracks?.find(item => item.id === decision.trackId);
    const episode = track?.stopEpisode;
    if (track?.source !== "camera-pixels" || track.label !== "person" || track.streamId !== cameraStream ||
        track.frameId !== visual.frameId || episode?.streamId !== cameraStream ||
        episode.trackId !== track.id || !["stopping", "awaiting-clearance"].includes(episode.phase)) return null;
  } else return null;
  return { frameId: visual.frameId, streamId: cameraStream, trackId: decision.trackId, reason: decision.reason };
}

function buildIgnorePedestrianScanWorld(baseWorld, scan) {
  const filteredScan = Object.freeze({
    ...scan,
    rays: Object.freeze(
      scan.rays.map((r) =>
        r.kind === "pedestrian" ? Object.freeze({ kind: "none", rangeM: 48 }) : r,
      ),
    ),
    tracks: Object.freeze(scan.tracks.filter((t) => t.kind !== "pedestrian")),
  });
  return new Proxy(baseWorld, {
    get(target, prop, receiver) {
      if (prop === "pursuit") {
        const p = Reflect.get(target, prop, receiver);
        if (!p) return p;
        return new Proxy(p, {
          get(pt, pProp, pRec) {
            if (pProp === "gta") {
              const g = Reflect.get(pt, pProp, pRec);
              return g ? { ...g, scan: filteredScan } : g;
            }
            return Reflect.get(pt, pProp, pRec);
          },
        });
      }
      return Reflect.get(target, prop, receiver);
    },
  });
}

const boundaryWorldCache = new WeakMap();
const nullVisualProxyCache = new WeakMap();
const controllerRoadGridCache = new WeakMap();
const CONTROLLER_ROAD_CELL_M = 64;
const CONTROLLER_ROAD_PAD_M = 136;
const DEFAULT_SMART_ESCAPE_OPTS = Object.freeze({ recognitionMode: "v2-full", deferFinalBrakeShield: true });
const defaultSmartEscapeRunner = (w, act) => planSmartEscapeAction(w, act, DEFAULT_SMART_ESCAPE_OPTS);
let _pursuitEscapeJitWarm = false;

export function prewarmPursuitControllerJit(refWorld, policy, observation) {
  if (_pursuitEscapeJitWarm || !refWorld || !policy) return false;
  const WorldCtor = refWorld?.constructor;
  if (typeof WorldCtor !== "function" || WorldCtor.name !== "World" || (refWorld.config?.cityVersion ?? 0) < 5) {
    return false;
  }
  _pursuitEscapeJitWarm = true;
  try {
    const warmWorld = new WorldCtor(
      { ...refWorld.config, seed: "__pursuit_jit_warm__", traffic: 16, pedestrians: 12 },
      "metro",
    );
    stageAiSurviveEncirclement(warmWorld, { seed: "__pursuit_jit_warm__", scenario: "pincer-crossfire" });
    warmWorld.pursuit.cityChase = true;
    const warmDriver = (warmWorld.pursuit.frozenDriver = {
      status: "active",
      policy,
      observation: observation ?? policy.observation,
      lastTick: -1,
      decisions: 0,
      recoverStale: true,
      evasion: true,
      evasiveControl: SMART_ESCAPE_CONTROL,
    });
    for (let t = 0; t < 114; t++) {
      applyFrozenDispatchAction(warmWorld, warmDriver);
      if (t % PURSUIT_SCAN_TICKS === 0) {
        guardDispatchAction(warmWorld, { steer: 0, throttle: 0, brake: 1, gear: 1 });
        guardDispatchAction(warmWorld, { steer: 0.35, throttle: 1, brake: 0, gear: 1 }, { allowCurbLip: true });
      }
      warmWorld.step();
    }
    return true;
  } catch {
    return false;
  }
}

function ensureMonomorphicPursuitJitWarm(refWorld, driver) {
  if (_pursuitEscapeJitWarm) return;
  const WorldCtor = refWorld?.constructor;
  if (typeof WorldCtor !== "function" || WorldCtor.name !== "World" || (refWorld.config?.cityVersion ?? 0) < 5) {
    return;
  }
  const gtaCfg = refWorld.pursuit?.gta?.config;
  if (!gtaCfg || !driver?.policy) return;
  _pursuitEscapeJitWarm = true;
  try {
    const warmWorld = new WorldCtor(
      { ...refWorld.config, seed: "__pursuit_jit_warm__", traffic: 4, pedestrians: 4 },
      "metro",
    );
    warmWorld.command({ type: "street-pursuit-start", variant: "gta", level: 5, config: { ...gtaCfg, maxActivePatrols: 4 } }, false);
    warmWorld.command({ type: "pursuit-driver-physics", active: true }, false);
    warmWorld.pursuit.cityChase = true;
    const warmDriver = (warmWorld.pursuit.frozenDriver = {
      status: "active",
      policy: driver.policy,
      observation: driver.observation,
      lastTick: -1,
      decisions: 0,
      recoverStale: true,
      evasion: true,
      evasiveControl: SMART_ESCAPE_CONTROL,
    });
    warmWorld.player.speed = 11.5;
    if (refWorld.pursuit?.survive) {
      warmWorld.pursuit.survive = { ...refWorld.pursuit.survive };
    }
    for (let t = 0; t <= 6; t++) {
      applyFrozenDispatchAction(warmWorld, warmDriver);
      if (t % PURSUIT_SCAN_TICKS === 0) {
        guardDispatchAction(warmWorld, { steer: 0, throttle: 0, brake: 1, gear: 1 });
        guardDispatchAction(warmWorld, { steer: 0.35, throttle: 1, brake: 0, gear: 1 }, { allowCurbLip: true });
      }
      warmWorld.step();
    }
  } catch {
    // Ignore optional prewarm errors
  }
}

function getLocalControllerRoads(roads, player) {
  if (!Array.isArray(roads) || roads.length <= 18 || !player) return roads;
  let grid = controllerRoadGridCache.get(roads);
  if (!grid || grid.len !== roads.length) {
    const map = new Map();
    for (let i = 0; i < roads.length; i++) {
      const r = roads[i];
      if (!r) continue;
      const pad = (r.width ?? 14) * 0.5 + CONTROLLER_ROAD_PAD_M;
      let minX, maxX, minZ, maxZ;
      if (r.axis === "z") {
        minX = r.fixed - pad; maxX = r.fixed + pad;
        minZ = r.min - pad; maxZ = r.max + pad;
      } else if (r.axis === "x") {
        minX = r.min - pad; maxX = r.max + pad;
        minZ = r.fixed - pad; maxZ = r.fixed + pad;
      } else if (r.axis === "diag") {
        const rx2 = r.x2 ?? r.x1 + r.ux * r.length;
        const rz2 = r.z2 ?? r.z1 + r.uz * r.length;
        minX = Math.min(r.x1, rx2) - pad; maxX = Math.max(r.x1, rx2) + pad;
        minZ = Math.min(r.z1, rz2) - pad; maxZ = Math.max(r.z1, rz2) + pad;
      } else {
        continue;
      }
      const x0 = Math.floor(minX / CONTROLLER_ROAD_CELL_M);
      const x1 = Math.floor(maxX / CONTROLLER_ROAD_CELL_M);
      const z0 = Math.floor(minZ / CONTROLLER_ROAD_CELL_M);
      const z1 = Math.floor(maxZ / CONTROLLER_ROAD_CELL_M);
      for (let cx = x0; cx <= x1; cx++) {
        for (let cz = z0; cz <= z1; cz++) {
          const key = (cx << 16) ^ (cz & 0xffff);
          let bucket = map.get(key);
          if (!bucket) { bucket = []; map.set(key, bucket); }
          bucket.push(r);
        }
      }
    }
    grid = { len: roads.length, map };
    controllerRoadGridCache.set(roads, grid);
  }
  const cx = Math.floor(player.x / CONTROLLER_ROAD_CELL_M);
  const cz = Math.floor(player.z / CONTROLLER_ROAD_CELL_M);
  const subset = grid.map.get((cx << 16) ^ (cz & 0xffff));
  return subset && subset.length ? subset : roads;
}

function stabilizeBoundaryWorld(baseWorld) {
  const cachedPursuit = baseWorld.pursuit;
  if (!cachedPursuit) return baseWorld;
  const hit = boundaryWorldCache.get(baseWorld);
  if (hit && hit.pursuit === cachedPursuit) return hit.proxy;
  const proxy = new Proxy(baseWorld, {
    get(target, prop, receiver) {
      if (prop === "pursuit") return cachedPursuit;
      return Reflect.get(target, prop, receiver);
    },
  });
  boundaryWorldCache.set(baseWorld, { pursuit: cachedPursuit, proxy });
  return proxy;
}

function isFreshReadyVisual(visual, cameraStream) {
  return Boolean(
    cameraStream &&
    visual?.source === "visual-prediction" &&
    visual.streamId === cameraStream &&
    Number.isSafeInteger(visual.frameId) &&
    Number.isFinite(visual.ageMs) &&
    visual.ageMs >= 0 &&
    visual.ageMs <= 650 &&
    visual.available &&
    visual.status === "ready",
  );
}

function getNullVisualFallbackProxy(world) {
  let proxy = nullVisualProxyCache.get(world);
  if (!proxy) {
    proxy = new Proxy(world, {
      get(target, prop) {
        if (prop === "visualState") return null;
        return Reflect.get(target, prop, target);
      },
    });
    nullVisualProxyCache.set(world, proxy);
  }
  return proxy;
}

export function applyFrozenDispatchAction(world, driver, cameraStream = null, options = {}) {
  if (driver?.status !== "active" && driver?.status !== "waiting-for-scan") return false;
  let action = null;
  const start = performance.now();
  const hasBoundaryProxy = Boolean(options?.boundaryProxy);
  const rawBaseWorld = options?.boundaryProxy ?? world;
  const baseWorld = hasBoundaryProxy ? stabilizeBoundaryWorld(rawBaseWorld) : rawBaseWorld;
  let mutedVisualOnWorld = false;
  let hadOwnVisual = false;
  let savedVisual = null;
  let scopedRoadsOnWorld = false;
  let savedRoads = null;
  let savedDrivingRoads = null;
  const restoreMutedVisual = () => {
    if (scopedRoadsOnWorld) {
      baseWorld.roads = savedRoads;
      baseWorld.drivingRoads = savedDrivingRoads;
      scopedRoadsOnWorld = false;
    }
    if (!mutedVisualOnWorld) return;
    if (hadOwnVisual) baseWorld.visualState = savedVisual;
    else delete baseWorld.visualState;
    mutedVisualOnWorld = false;
  };
  try {
    if (!hasBoundaryProxy && (driver.evasiveControl === SMART_ESCAPE_CONTROL || isAsphaltWeave(baseWorld))) {
      ensureMonomorphicPursuitJitWarm(baseWorld, driver);
    }
    const scan = requireDispatchScan(baseWorld);
    if (driver.lastTick === scan.tick && driver.lastScan === scan) return false;
    if (!hasBoundaryProxy && Array.isArray(baseWorld.roads) && baseWorld.roads.length > 18 && baseWorld.player) {
      const rDesc = Object.getOwnPropertyDescriptor(baseWorld, "roads");
      const drDesc = Object.getOwnPropertyDescriptor(baseWorld, "drivingRoads");
      if (rDesc?.writable && (!drDesc || drDesc.writable)) {
        savedRoads = baseWorld.roads;
        savedDrivingRoads = baseWorld.drivingRoads;
        baseWorld.roads = getLocalControllerRoads(savedRoads, baseWorld.player);
        if (Array.isArray(savedDrivingRoads)) {
          baseWorld.drivingRoads = getLocalControllerRoads(savedDrivingRoads, baseWorld.player);
        }
        scopedRoadsOnWorld = true;
      }
    }
    const ignorePedCol = Boolean(driver._faultIgnorePedestrianCollisionOnly);
    let plannerWorld = baseWorld;
    if (baseWorld.pursuit?.gta?.config?.chasePaceProfile === HIGH_TEMPO_CHASE_PROFILE) {
      const visual = baseWorld.visualState;
      if (visual && !isFreshReadyVisual(visual, ignorePedCol ? null : cameraStream)) {
        // Keep the accepted tracker snapshot for UI/replay; exclude it from this decision and every guard
        // without allocating an Object.create(world) prototype wrapper that breaks WeakMap caches & V8 ICs.
        const desc = !hasBoundaryProxy ? Object.getOwnPropertyDescriptor(baseWorld, "visualState") : null;
        if (!hasBoundaryProxy && ((desc && desc.writable) || (!desc && Object.isExtensible(baseWorld)))) {
          savedVisual = visual;
          hadOwnVisual = Boolean(desc);
          baseWorld.visualState = null;
          mutedVisualOnWorld = true;
        } else {
          plannerWorld = getNullVisualFallbackProxy(baseWorld);
        }
      }
    }
    const obsWorld = ignorePedCol ? buildIgnorePedestrianScanWorld(plannerWorld, scan) : plannerWorld;
    const obs = getDispatchObservation(obsWorld, driver.policy.observation);
    action = driver.policy.action(obs);
    const asphaltWeave = isAsphaltWeave(obsWorld);
    const recognitionMode = options?.recognitionMode ?? driver?.plannerOptions?.recognitionMode ?? "v2-full";
    const smartEscapeRunner = recognitionMode === "v2-full"
      ? defaultSmartEscapeRunner
      : (w, act) => planSmartEscapeAction(w, act, { recognitionMode, deferFinalBrakeShield: true });
    const alternate = driver.evasiveControl === SMART_ESCAPE_CONTROL ? smartEscapeRunner
      : driver.evasiveControl === PAKO_EVASIVE_CONTROL ? planPakoEvasiveAction
      : driver.evasion ? planDispatchEvasion
      : asphaltWeave ? smartEscapeRunner : null;
    const previousGoalId = obsWorld.pursuit?.gta?.escapeGoal?.id;
    const guarded = selectDispatchMovement(obsWorld, action, alternate);
    const cameraBrake = ignorePedCol ? null : visualCrossingBrake(obsWorld.visualState, cameraStream, guarded);
    const rawCameraStop = cameraBrake ? { ...stripNitro(guarded.action), throttle: 0, brake: 1 } : null;
    const submitted = cameraBrake
      ? (asphaltWeave ? guardDispatchAction(obsWorld, rawCameraStop).action : rawCameraStop)
      : guarded.action;
    const pedestrianNitroHold = Boolean(cameraBrake || guarded.planner?.nitroSuppressedByPedestrian);
    const recordState = obsWorld.config?.cityIntegrity === "city-integrity-v1";
    if (!recordState) setPedestrianNitroHold(world.player, pedestrianNitroHold);
    driver.inferenceMs = performance.now() - start;
    const goal = obsWorld.pursuit?.gta?.escapeGoal;
    restoreMutedVisual();
    world.command({ type: "pursuit-drive", action: dispatchCommandAction(submitted),
      ...(recordState ? { pedestrianNitroHold,
        ...(goal?.sensorPlanned && goal.id !== previousGoalId ? { sensorEscapeGoal: goal } : {}) } : {}) });
    const resumed = driver.status === "waiting-for-scan";
    driver.status = "active";
    driver.scanDeadline = null;
    driver.error = driver.faultCode = null;
    driver.shieldReason = guarded.reason;
    driver.cameraBrake = cameraBrake;
    driver.recognitionMode = recognitionMode;
    driver.recognizedHazard = guarded.planner?.recognizedHazard ?? null;
    driver.situation = guarded.planner?.situation ?? null;
    driver.tacticalMode = guarded.planner?.tacticalMode ?? null;
    driver.tacticalScores = guarded.planner?.tacticalScores ?? null;
    driver.ppoAction = action;
    driver.appliedAction = submitted;
    driver.searchBestTrajectory = guarded.planner?.searchBestTrajectory ?? null;
    driver.lastDecision = { source: "policy", policyId: driver.sha256, status: driver.status,
      requested: action, submitted, shieldReason: guarded.reason, cameraBrake,
      recognitionMode, recognizedHazard: driver.recognizedHazard, situation: driver.situation,
      tacticalMode: driver.tacticalMode, tacticalScores: driver.tacticalScores,
      searchBestTrajectory: driver.searchBestTrajectory,
      planner: guarded.planner ?? null, inferenceMs: driver.inferenceMs };
    lastDriverObservations.set(driver, obs);
    driver.lastTick = scan.tick;
    driver.lastScan = scan;
    driver.decisions = (driver.decisions || 0) + 1;
    return resumed;
  } catch (error) {
    driver.cameraBrake = null;
    if (error?.code === "STALE_OBSERVATION" && driver.recoverStale) {
      if (driver.status === "active") {
        driver.status = "waiting-for-scan";
        driver.scanDeadline = baseWorld.tick + 3 * PURSUIT_SCAN_TICKS;
        driver.shieldReason = null;
        driver.lastDecision = { source: "policy", policyId: driver.sha256, status: driver.status,
          requested: action, submitted: PURSUIT_STOP, inferenceMs: performance.now() - start,
          fault: { code: error.code, message: error.message } };
        world.command({ type: "pursuit-drive", action: PURSUIT_STOP });
        return true;
      }
      if (baseWorld.tick < driver.scanDeadline) return false;
    }
    driver.status = "fault";
    driver.error = error instanceof Error ? error.message : String(error);
    driver.faultCode = error?.code === "STALE_OBSERVATION" ? error.code : "CONTROLLER_FAULT";
    driver.inferenceMs = performance.now() - start;
    driver.lastDecision = { source: "policy", policyId: driver.sha256, status: "fault",
      requested: action, submitted: PURSUIT_STOP, inferenceMs: driver.inferenceMs,
      fault: { code: driver.faultCode, message: driver.error } };
    driver.policy = null;
    world.command({ type: "pursuit-drive", action: PURSUIT_STOP });
    return true;
  } finally {
    restoreMutedVisual();
  }
}
