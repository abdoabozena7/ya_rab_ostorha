import { PURSUIT_STOP, validatePursuitAction } from "../core/pursuit-controls.js";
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

function stabilizeBoundaryWorld(baseWorld) {
  const cachedPursuit = baseWorld.pursuit;
  if (!cachedPursuit) return baseWorld;
  return new Proxy(baseWorld, {
    get(target, prop, receiver) {
      if (prop === "pursuit") return cachedPursuit;
      return Reflect.get(target, prop, receiver);
    },
  });
}

function currentVisualWorld(world, cameraStream) {
  const visual = world.visualState;
  if (!visual || (cameraStream && visual.source === "visual-prediction" && visual.streamId === cameraStream &&
      Number.isSafeInteger(visual.frameId) && Number.isFinite(visual.ageMs) &&
      visual.ageMs >= 0 && visual.ageMs <= 650 && visual.available && visual.status === "ready")) return world;
  // Keep the accepted tracker snapshot for UI/replay; exclude it from this decision and every guard.
  return Object.create(world, { visualState: { value: null } });
}

export function applyFrozenDispatchAction(world, driver, cameraStream = null, options = {}) {
  if (driver?.status !== "active" && driver?.status !== "waiting-for-scan") return false;
  let action = null;
  const start = performance.now();
  const rawBaseWorld = options?.boundaryProxy ?? world;
  const baseWorld = options?.boundaryProxy ? stabilizeBoundaryWorld(rawBaseWorld) : rawBaseWorld;
  try {
    const scan = requireDispatchScan(baseWorld);
    if (driver.lastTick === scan.tick && driver.lastScan === scan) return false;
    const ignorePedCol = Boolean(driver._faultIgnorePedestrianCollisionOnly);
    const plannerWorld = baseWorld.pursuit?.gta?.config?.chasePaceProfile === HIGH_TEMPO_CHASE_PROFILE
      ? currentVisualWorld(baseWorld, ignorePedCol ? null : cameraStream) : baseWorld;
    const obsWorld = ignorePedCol ? buildIgnorePedestrianScanWorld(plannerWorld, scan) : plannerWorld;
    const obs = getDispatchObservation(obsWorld, driver.policy.observation);
    action = driver.policy.action(obs);
    const asphaltWeave = isAsphaltWeave(obsWorld);
    const recognitionMode = options?.recognitionMode ?? driver?.plannerOptions?.recognitionMode ?? "v2-full";
    const smartEscapeRunner = (w, act) => planSmartEscapeAction(w, act, { recognitionMode });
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
  }
}
