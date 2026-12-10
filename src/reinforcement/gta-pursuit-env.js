import { STEP, clamp } from "../core/config.js";
import {
  AI_SURVIVE_MODE,
  buildAiSurvivePursuitConfig,
} from "../core/ai-survive.js";
import { CITY_FLYOVER_PROFILE } from "../core/city-flyover.js";
import { NATURAL_CROWD_PROFILE } from "../core/pedestrian.js";
import { METRO_DENSE_CITY } from "../core/unified-city.js";
import { GTA_AI_STATES, GTA_MAX_SPEED, GTA_PIN_SECONDS, GTA_UNIT_TYPES, HIGH_TEMPO_CHASE_PROFILE, gtaLocal,
  gtaVelocity, resolveGtaChaseConfig } from "../core/pursuit-gta.js";
import { getVehicleMounts, PLAYER_VEHICLE, SAFE_SPACE_PROFILE } from "../core/vehicle-spec.js";
import { World } from "../core/world.js";
import { bodyOnRoad, distance, overlaps, roadFrame } from "../core/geometry.js";
import { updatePursuitResponse } from "../core/pursuit-response.js";
import { SpatialIndex } from "../core/spatial-index.js";
import { PURSUIT_STOP, validatePursuitAction } from "../core/pursuit-controls.js";
import { isAiSurviveScenarioId } from "./ai-survive-scenarios.js";
import { selectDispatchMovement, requireDispatchScan } from "./pursuit-shield.js";
import { planDispatchEvasion } from "./pursuit-evasion.js";
import { PAKO_EVASIVE_CONTROL, planPakoEvasiveAction } from "./pako-evasive-control.js";
import { SMART_ESCAPE_CONTROL, planSmartEscapeAction } from "./pako-smart-escape.js";
import { MEASURED_QUEUE_CORRIDOR, MEASURED_QUEUE_DETOUR, planMeasuredQueueCorridor, planMeasuredQueueDetour }
  from "./pako-measured-detour.js";
import { finishPursuitDecision, observePursuitDecision, startPursuitDecision } from "./pursuit-diagnostics.js";
import { stagePursuitLabScenario } from "./pursuit-lab-scenarios.js";
import { CLEARANCE_CORRIDOR, CLEARANCE_ROUTE_CONTEXT, LEGACY_ROUTE_CONTEXT, ROUTE_NAVIGATION_FIELDS,
  sampleRouteNavigation } from "./pursuit-route-context.js";
import { PursuitScanner, PURSUIT_SCAN_RAYS, PURSUIT_SCAN_RANGE_M, PURSUIT_SCAN_TICKS, PURSUIT_TRACK_TTL_S }
  from "../signal_processing/pursuit-scanner.js";
import { SENSOR_MAX_M } from "../signal_processing/range-sensors.js";

export { GtaChaseConfig } from "../core/pursuit-gta.js";

const K = 8, M = 4;
const UNIT_TYPES = Object.freeze([...GTA_UNIT_TYPES, "wrecked"]);
const mounts = getVehicleMounts();
const egoFields = Object.freeze(["speed", "steer", "lateralSlip", "yawRate", "health", "wanted", "pinned", "lineOfSight", "cooldown"]);
const rayFields = Object.freeze(mounts.ranges.concat(mounts.auxiliary).map(mount => mount.id));
const patrolFields = Object.freeze(["dx", "dy", "dvx", "dvy", "headingSin", "headingCos", "health",
  ...UNIT_TYPES, "fsmState"]);
const hazardFields = Object.freeze(["dx", "dy", "relativeSpeed", "footprintRadius"]);
const rayOffset = egoFields.length, patrolOffset = rayOffset + rayFields.length;
const hazardOffset = patrolOffset + K * patrolFields.length;
const scales = Object.freeze({ speedMps: GTA_MAX_SPEED, steerRad: PLAYER_VEHICLE.maxSteerRad,
  slipMps: 11, yawRadS: 4, offsetM: 65, relativeSpeedMps: 60, radiusM: 5, rayM: SENSOR_MAX_M });
const block = (offset, count, fields) => Object.freeze({ offset, count, stride: fields.length, fields });

export const GTA_OBSERVATION_SCHEMA = Object.freeze({
  source: "virtual/privileged simulation state", dtype: "Float32Array",
  frame: "ego-local: x right, y forward", length: hazardOffset + M * hazardFields.length,
  ego: block(0, 1, egoFields), rays: block(rayOffset, 1, rayFields),
  patrols: block(patrolOffset, K, patrolFields), hazards: block(hazardOffset, M, hazardFields),
  scales, fsmStates: GTA_AI_STATES,
  fsmEncoding: "(zero-based index + 1) / state count; 0 is padding",
});

const scanKinds = Object.freeze(["static", "civilian", "pedestrian", "police"]);
const scanEgo = Object.freeze(["speed", "steer", "lateralSlip", "yawRate", "health", "frameAge"]);
const scanRays = Object.freeze(["range", ...scanKinds]);
const scanTracks = Object.freeze(["present", ...scanKinds, "right", "forward", "rightMps", "forwardMps",
  "age", "motionKnown", "ttcKnown", "ttc"]);
const scanTrackOffset = scanEgo.length + PURSUIT_SCAN_RAYS * scanRays.length;
const scanTrackCount = 16;
const QUALIFIED_REWARD = "qualified-progress-v2";
const PRACTICE_REWARD = "maneuver-practice-v1";
export const CLEAN_ESCAPE_REWARD = "clean-escape-v1";
export const SMOOTH_SMART_ESCAPE_REWARD = "smooth-smart-escape-v3";

function dispatchCommandAction(action) {
  if (!action?.nitro) return action;
  try {
    return validatePursuitAction(action);
  } catch {
    const { steer, throttle, brake, gear } = action;
    return { steer, throttle, brake, gear };
  }
}

function validateStepInputAction(action) {
  if (
    action &&
    Object.getPrototypeOf(action) === Object.prototype &&
    Object.keys(action).length === 5 &&
    Object.prototype.hasOwnProperty.call(action, "nitro")
  ) {
    if (!Number.isFinite(action.nitro) || action.nitro < 0 || action.nitro > 1) {
      throw new RangeError("Pursuit action nitro must be a finite number in [0, 1]");
    }
    const base = validatePursuitAction({
      steer: action.steer,
      throttle: action.throttle,
      brake: action.brake,
      gear: action.gear,
    });
    return action.nitro >= 0.5 ? { ...base, nitro: action.nitro } : base;
  }
  return validatePursuitAction(action);
}

export const DISPATCH_OBSERVATION_SCHEMA = Object.freeze({
  version: "dispatch-scan-v3", source: "virtual first-return geometry", dtype: "Float32Array",
  frame: "ego-local: x right, y forward; ray 0 forward, increasing clockwise",
  length: scanTrackOffset + scanTrackCount * scanTracks.length,
  ego: block(0, 1, scanEgo), rays: block(scanEgo.length, PURSUIT_SCAN_RAYS, scanRays),
  tracks: block(scanTrackOffset, scanTrackCount, scanTracks),
  scales: Object.freeze({ ...scales, offsetM: PURSUIT_SCAN_RANGE_M, rayM: PURSUIT_SCAN_RANGE_M,
    sampleTicks: PURSUIT_SCAN_TICKS, ageS: PURSUIT_TRACK_TTL_S, ttcS: 6 }),
});

export const ROUTE_OBSERVATION_SCHEMA = Object.freeze({
  ...DISPATCH_OBSERVATION_SCHEMA, version: LEGACY_ROUTE_CONTEXT,
  source: "virtual first-return geometry and public static Metro route cues",
  length: DISPATCH_OBSERVATION_SCHEMA.length + ROUTE_NAVIGATION_FIELDS.length,
  navigation: block(DISPATCH_OBSERVATION_SCHEMA.length, 1, ROUTE_NAVIGATION_FIELDS),
});

export const CLEARANCE_ROUTE_OBSERVATION_SCHEMA = Object.freeze({
  ...ROUTE_OBSERVATION_SCHEMA, version: CLEARANCE_ROUTE_CONTEXT,
  source: "virtual first-return geometry and public static Metro clearance-route cues",
});
const dispatchSchemas = new Map([DISPATCH_OBSERVATION_SCHEMA, ROUTE_OBSERVATION_SCHEMA,
  CLEARANCE_ROUTE_OBSERVATION_SCHEMA].map(schema => [schema.version, schema]));

const signed = (n, scale) => clamp(n / scale, -1, 1);
const unit = (n, scale) => clamp(n / scale, 0, 1);
const distanceSquared = (a, b) => (a.x - b.x) ** 2 + (a.z - b.z) ** 2;
const nearest = (bodies, ego) => bodies.sort((a, b) => distanceSquared(a, ego) - distanceSquared(b, ego));

export function getDispatchObservation(world, version = DISPATCH_OBSERVATION_SCHEMA.version, routeMode) {
  const { player, sensors, pursuit, tick } = world;
  if (pursuit?.gta?.config.ruleset !== "dispatch-v1" || !pursuit.gta.scan)
    throw new Error("Dispatch observation requires a sampled dispatch-v1 chase");
  const scan = requireDispatchScan(world);
  const schema = dispatchSchemas.get(version);
  if (!schema) throw new RangeError("Unknown dispatch observation version");
  if (routeMode !== undefined && (routeMode !== CLEARANCE_CORRIDOR || version !== CLEARANCE_ROUTE_CONTEXT))
    throw new RangeError("Clearance corridor requires the Metro v2 route observation");
  const { ego, rays, tracks, scales: s, length } = schema;
  const obs = new Float32Array(length);
  obs.set([
    signed(player.speed, s.speedMps), signed(player.steer, s.steerRad),
    signed(player.gtaSlipMps, s.slipMps), signed(sensors.imu.yawRateRadS, s.yawRadS),
    // Wanted decay is scored using hidden separation, so it remains UI/metrics only.
    unit(player.health, player.maxHealth),
    unit(tick - scan.tick, s.sampleTicks),
  ], ego.offset);
  for (const [i, ray] of scan.rays.entries()) {
    const offset = rays.offset + i * rays.stride;
    obs[offset] = unit(ray.rangeM, s.rayM);
    const kind = scanKinds.indexOf(ray.kind);
    if (kind >= 0) obs[offset + 1 + kind] = 1;
  }
  for (const [i, track] of scan.tracks.slice(0, tracks.count).entries()) {
    const ttcKnown = Number.isFinite(track.ttcS);
    obs.set([
      1, ...scanKinds.map(kind => Number(track.kind === kind)),
      signed(track.rightM, s.offsetM), signed(track.forwardM, s.offsetM),
      signed(track.rightMps, s.relativeSpeedMps), signed(track.forwardMps, s.relativeSpeedMps),
      unit(track.ageS, s.ageS), Number(track.motionKnown), Number(ttcKnown),
      ttcKnown ? unit(track.ttcS, s.ttcS) : 0,
    ], tracks.offset + i * tracks.stride);
  }
  if (schema.navigation) obs.set(sampleRouteNavigation(world, version, routeMode), schema.navigation.offset);
  if (!obs.every(Number.isFinite)) throw new Error("Nonfinite dispatch observation");
  return obs;
}

/** Privileged game geometry. Never use this as input to the RGB prediction path. */
export function getObservation(world) {
  const { player, pursuit, sensors } = world;
  if (!pursuit?.gta) throw new Error("GTA observation requires a GTA Chase");
  const obs = new Float32Array(GTA_OBSERVATION_SCHEMA.length);
  obs.set([
    signed(player.speed, scales.speedMps), signed(player.steer, scales.steerRad),
    signed(player.gtaSlipMps, scales.slipMps), signed(sensors.imu.yawRateRadS, scales.yawRadS),
    unit(player.health, player.maxHealth), unit(pursuit.wantedLevel, 5),
    unit(pursuit.metrics.capturePressureS, GTA_PIN_SECONDS),
    Number(pursuit.response.unitsInContact > 0), pursuit.response.clearProgress,
  ]);
  for (const [i, ray] of sensors.rays.entries()) obs[rayOffset + i] = unit(ray.rangeM, scales.rayM);
  const egoVelocity = gtaVelocity(player);
  const relativeVelocity = body => {
    const v = gtaVelocity(body);
    return gtaLocal({ x: egoVelocity.x, z: egoVelocity.z, heading: player.heading }, v);
  };
  const patrols = [...pursuit.patrols];
  // Keep the nearest active units first; wrecks may fill unused slots and
  // always remain eligible for the separate hazard block.
  const tracks = nearest(patrols.filter(body => body.aiState !== "WRECKED"), player)
    .concat(nearest(patrols.filter(body => body.aiState === "WRECKED"), player)).slice(0, K);
  for (const [i, body] of tracks.entries()) {
    const { right, forward } = gtaLocal(player, body), velocity = relativeVelocity(body);
    const heading = body.heading - player.heading;
    const type = body.aiState === "WRECKED" ? "wrecked" : body.unitType;
    obs.set([
      signed(right, scales.offsetM), signed(forward, scales.offsetM),
      signed(velocity.right, scales.relativeSpeedMps), signed(velocity.forward, scales.relativeSpeedMps),
      Math.sin(heading), Math.cos(heading), unit(body.health, body.maxHealth),
      ...UNIT_TYPES.map(unitType => Number(unitType === type)),
      (GTA_AI_STATES.indexOf(body.aiState) + 1) / GTA_AI_STATES.length,
    ], patrolOffset + i * patrolFields.length);
  }
  const hazards = nearest(world.actors.filter(body => body !== player &&
    (!pursuit.patrols.has(body) || body.gtaRoadblock || body.aiState === "WRECKED"))
    .concat([...pursuit.closures.keys()]), player).slice(0, M);
  for (const [i, body] of hazards.entries()) {
    const { right, forward } = gtaLocal(player, body);
    const radius = body.type === "pedestrian" ? body.radius : Math.hypot(body.length, body.width) / 2;
    obs.set([
      signed(right, scales.offsetM), signed(forward, scales.offsetM),
      signed(relativeVelocity(body).forward, scales.relativeSpeedMps), unit(radius, scales.radiusM),
    ], hazardOffset + i * hazardFields.length);
  }
  return obs;
}

function tickReward(world, moved, events) {
  let reward = .16 * STEP + .012 * moved;
  for (const event of events) {
    if (event.type === "patrol_collision") reward -= 3 * event.damageToPlayer / world.player.maxHealth;
    else if (event.type === "static_or_civilian_hit")
      reward -= 6 * event.damageToPlayer / world.player.maxHealth + (event.kind === "pedestrian" ? 2 : .1);
    else if (event.type === "near_miss") reward -= .015 * (1 - unit(event.minDist, .72));
    else if (event.type === "pinned_progress") reward -= .2 * STEP * event.ratio;
  }
  if (world.pursuit.phase === "escaped") reward += 5;
  else if (["wrecked", "busted"].includes(world.pursuit.phase)) reward -= 4;
  return reward;
}


const SMOOTH_CLEARANCE_M = 1.8, SMOOTH_POLICE_PRESSURE_M = 12;
const smoothRayDirections = Array.from({ length: PURSUIT_SCAN_RAYS }, (_, i) => {
  const angle = i * 2 * Math.PI / PURSUIT_SCAN_RAYS;
  return { right: Math.sin(angle), forward: Math.cos(angle) };
});
const smoothRoadFrames = new WeakMap();

export function snapshotSmoothEscapeTick(world) {
  const { x, z, health } = world.player;
  return { x, z, health, contacts: world.pursuit.metrics.collisions };
}

export function getSmoothEscapeScanCues(world) {
  const { player, pursuit, tick } = world;
  const scan = pursuit.gta?.scan;
  let minVehGapM = Infinity, minPoliceM = Infinity, minFrontClearM = PURSUIT_SCAN_RANGE_M;
  let pedestrianClear = !player.nitroSuppressedByPedestrian;
  let rear = false, left = false, right = false;
  let nearestRearM = Infinity, nearestRearRate = 0, nearestFlankM = Infinity, nearestFlankRate = 0;
  if (scan && tick >= scan.tick && tick - scan.tick < PURSUIT_SCAN_TICKS) {
    const halfW = player.width / 2, halfL = player.length / 2;
    const consider = (kind, lateral, forward, rangeM, track) => {
      // Scanner points are first returns on the other body's surface, not its center.
      const gap = Math.hypot(Math.max(0, Math.abs(lateral) - halfW), Math.max(0, Math.abs(forward) - halfL));
      if (kind === "pedestrian") {
        if (gap < 4.2 || (forward >= -halfL && forward < 34 && Math.abs(lateral) < halfW + 2.2))
          pedestrianClear = false;
        return;
      }
      minVehGapM = Math.min(minVehGapM, gap);
      if (kind !== "police") return;
      minPoliceM = Math.min(minPoliceM, rangeM);
      if (rangeM > SMOOTH_POLICE_PRESSURE_M) return;
      const fromRear = forward < -halfL / 2 && Math.abs(lateral) <= Math.max(halfW + 2, -forward * .6);
      const radialRate = track?.motionKnown && rangeM > 0
        ? (lateral * track.rightMps + forward * track.forwardMps) / rangeM : 0;
      if (fromRear) {
        rear = true;
        if (track && rangeM < nearestRearM) {
          nearestRearM = rangeM;
          nearestRearRate = radialRate;
        }
      }
      if (Math.abs(lateral) <= halfW) return;
      if (lateral < 0) left = true;
      else right = true;
      if (track && rangeM < nearestFlankM) {
        nearestFlankM = rangeM;
        nearestFlankRate = radialRate;
      }
    };
    for (const [i, ray] of scan.rays.entries()) {
      const heading = smoothRayDirections[i];
      if (ray.kind !== "none" && heading.forward >= .34) minFrontClearM = Math.min(minFrontClearM, ray.rangeM);
      if (ray.kind === "civilian" || ray.kind === "police" || ray.kind === "pedestrian")
        consider(ray.kind, ray.rangeM * heading.right, ray.rangeM * heading.forward, ray.rangeM, null);
    }
    for (const track of scan.tracks) {
      if (track.ageS > 0 || !["civilian", "police", "pedestrian"].includes(track.kind)) continue;
      const { rightM, forwardM } = track;
      consider(track.kind, rightM, forwardM, Math.hypot(rightM, forwardM), track);
    }
  }
  const encircled = left && right;
  return { minVehGapM, minPoliceM, minFrontClearM, pedestrianClear, underPressure: rear || encircled,
    opening: rear ? nearestRearRate > .15 : encircled && nearestFlankRate > .15 };
}

function smoothForwardRoadProgress(world, before) {
  const { player, drivingRoads } = world;
  const dx = player.x - before.x, dz = player.z - before.z;
  const sin = Math.sin(player.heading), cos = Math.cos(player.heading);
  if (!drivingRoads || dx * sin + dz * cos <= 0) return 0;
  let frames = smoothRoadFrames.get(drivingRoads);
  if (!frames) {
    frames = drivingRoads.filter(road => !road.parkingBay && !road.supportApron)
      .map(road => ({ ...roadFrame(road), width: road.width }));
    smoothRoadFrames.set(drivingRoads, frames);
  }
  let best = Infinity, progress = 0;
  for (const { x1, z1, ux, uz, length, width } of frames) {
    const rx = player.x - x1, rz = player.z - z1;
    const along = rx * ux + rz * uz, lateral = Math.abs(rz * ux - rx * uz);
    if (along < 0 || along > length || lateral > width / 2) continue;
    const alignment = ux * sin + uz * cos;
    const cost = (1 - Math.abs(alignment)) + lateral / width;
    if (cost >= best) continue;
    best = cost;
    progress = Math.max(0, Math.sign(alignment) * (dx * ux + dz * uz));
  }
  return progress;
}

export function scoreSmoothEscapeTick(world, reward, state, before, beforeSteer, events = world.pursuit.stepEvents) {
  const { player, pursuit } = world;
  const damageHp = Math.max(0, before.health - player.health);
  let policeHits = 0, pedestrianHits = 0, civilianHits = 0, touch = false;
  reward.safety -= .55 * damageHp;
  for (const event of events) {
    if (event.type === "patrol_collision") {
      touch = true;
      policeHits += Number(event.fresh !== false);
      reward.safety -= 3.8;
    } else if (event.type === "static_or_civilian_hit") {
      touch = true;
      if (event.kind === "pedestrian" || event.actorType === "pedestrian") {
        pedestrianHits += Number(event.fresh !== false);
        reward.safety -= 18;
      } else if (event.actorType === "vehicle" || ["vehicle", "civilian", "parked-vehicle"].includes(event.kind)) {
        civilianHits += Number(event.fresh !== false);
        reward.safety -= 18;
      } else {
        reward.safety -= 5.5;
      }
    } else if (event.type === "near_miss") {
      reward.safety -= .20 * (1 - unit(event.minDist, .82));
    } else if (event.type === "pinned_progress") {
      reward.capture -= .25 * STEP * event.ratio;
    }
  }
  touch ||= pursuit.metrics.collisions > before.contacts;
  const clean = !touch && damageHp === 0;
  const separation = Math.min(140, distance(player, pursuit.playerStart));
  if (clean && pursuit.response.dispatch.escapeEligible)
    reward.progress += .08 * Math.max(0, separation - state.furthestM);
  state.furthestM = Math.max(state.furthestM, separation);
  if (clean && player.speed > 1.2) reward.progress += .008 * Math.min(22, player.speed) * STEP;
  const forwardRoadProgressM = clean && player.speed >= 8 ? smoothForwardRoadProgress(world, before) : 0;
  reward.progress += .12 * forwardRoadProgressM;

  const { minVehGapM, minPoliceM, minFrontClearM, pedestrianClear, underPressure, opening } = getSmoothEscapeScanCues(world);
  const proximity = minVehGapM < SMOOTH_CLEARANCE_M;
  if (proximity) reward.safety -= .35 * (SMOOTH_CLEARANCE_M - minVehGapM) / SMOOTH_CLEARANCE_M;
  if (Number.isFinite(minPoliceM) && Number.isFinite(state.prevPoliceGapM))
    reward.progress += .035 * clamp(minPoliceM - state.prevPoliceGapM, -1.5, 1.5);
  state.prevPoliceGapM = Number.isFinite(minPoliceM) ? minPoliceM : null;
  if (player.speed > 2 && minFrontClearM >= 6) reward.safety += .025 * STEP;
  else if (minFrontClearM < 2.8) reward.safety -= .08 * STEP * (2.8 - minFrontClearM);

  const nitroEscaping = clean && player.nitroActive === true && player.speed >= 12 && pedestrianClear && underPressure && opening;
  if (nitroEscaping) reward.progress += .45;
  const cmdSteer = pursuit.manualAction?.steer ?? 0;
  reward.time -= .04 * STEP;
  reward.instability -= .03 * Math.abs(player.steer - beforeSteer) +
    (.08 / PURSUIT_SCAN_TICKS) * Math.abs(cmdSteer - state.prevCmdSteer) + .012 * STEP * Math.abs(player.gtaSlipMps ?? 0);
  state.prevCmdSteer = cmdSteer;
  if (pursuit.phase === "escaped" && pursuit.response.dispatch.escapeEligible && pursuit.metrics.collisions === 0)
    reward.outcome += 15;
  else if (pursuit.phase === "busted" || pursuit.phase === "wrecked") reward.outcome -= 12;
  return { damageHp, touch, policeHits, pedestrianHits, civilianHits, proximity, nitroEscaping, forwardRoadProgressM };
}

function infoFor(world, requestedAction, events) {
  const { pursuit } = world;
  return {
    requestedAction, appliedCommand: pursuit.appliedCommand ? { ...pursuit.appliedCommand } : null,
    phase: pursuit.phase, wantedLevel: pursuit.wantedLevel, playerHealth: world.player.health,
    activePatrols: [...pursuit.patrols].filter(unit => unit.aiState !== "WRECKED").length,
    events, tick: world.tick,
    ...(pursuit.survive ? { survive: { ...pursuit.survive } } : {}),
    ...(pursuit.gta.config.ruleset === "dispatch-v1" ? {
      observationVersion: DISPATCH_OBSERVATION_SCHEMA.version, sampleTick: pursuit.gta.scan?.tick ?? null,
    } : {}),
  };
}

export class GtaPursuitEnv {
  static observationSchema = GTA_OBSERVATION_SCHEMA;

  get observationSchema() {
    return this.schema ?? GTA_OBSERVATION_SCHEMA;
  }

  reset({ seed, config, traffic, pedestrians, shield = false, scenario, observation, practiceProgress = false,
    decisionTrace = null, evasion = false, evasiveControl, queueDetour, rewardProfile, cityVersion = 4 } = {}) {
    if (![4, 5].includes(cityVersion))
      throw new RangeError("GtaPursuitEnv requires cityVersion 4 or 5");
    const options = resolveGtaChaseConfig(config);
    const wantsAiSurvive = isAiSurviveScenarioId(scenario) || options.surviveMode === AI_SURVIVE_MODE;
    if (wantsAiSurvive && (cityVersion !== 5 || options.ruleset !== "dispatch-v1" ||
        options.wantedLevelStart < 3 || options.maxActivePatrols < 8))
      throw new RangeError("AI Survive needs Metro v5 Dispatch at Level 3 or higher with at least eight units");
    const maxTraffic = cityVersion >= 5 ? 140 : 96;
    const maxPedestrians = cityVersion >= 5 ? 220 : 144;
    for (const [density, max, label] of [[traffic, maxTraffic, "traffic"], [pedestrians, maxPedestrians, "pedestrians"]])
      if (density !== undefined && (!Number.isInteger(density) || density < 0 || density > max))
        throw new RangeError(`Invalid Metro ${label} count`);
    if (typeof shield !== "boolean" || (shield && options.ruleset !== "dispatch-v1"))
      throw new TypeError("Brake shield is only available for dispatch-v1");
    if (typeof evasion !== "boolean" || (evasion && !shield))
      throw new TypeError("Predictive recovery requires the independent Dispatch brake shield");
    if (evasiveControl !== undefined && (![PAKO_EVASIVE_CONTROL, SMART_ESCAPE_CONTROL].includes(evasiveControl) || !shield))
      throw new TypeError("PAKO evasive control requires the independent Dispatch brake shield");
    if (queueDetour !== undefined && (![MEASURED_QUEUE_DETOUR, MEASURED_QUEUE_CORRIDOR].includes(queueDetour) || !shield))
      throw new TypeError("Measured queue detour requires the independent Dispatch brake shield");
    if (typeof practiceProgress !== "boolean")
      throw new TypeError("practiceProgress must be a boolean");
    if (practiceProgress && (options.ruleset !== "dispatch-v1" || options.maxActivePatrols !== 0))
      throw new TypeError("Progress practice is only available in no-patrol Dispatch drills");
    if (rewardProfile !== undefined && (
        ![CLEAN_ESCAPE_REWARD, SMOOTH_SMART_ESCAPE_REWARD].includes(rewardProfile) || !shield ||
        options.ruleset !== "dispatch-v1" || options.maxActivePatrols === 0 || practiceProgress))
      throw new TypeError("Clean escape reward profile requires a guarded Metro Dispatch pursuit with patrols");
    if (scenario !== undefined && (options.ruleset !== "dispatch-v1" ||
        (scenario === "L12" && options.maxActivePatrols < 1) ||
        (scenario === "L12-control" && options.maxActivePatrols !== 0)))
      throw new TypeError("Dispatch Lab scenario requires compatible pursuit settings");
    const schema = observation === undefined ? DISPATCH_OBSERVATION_SCHEMA : dispatchSchemas.get(observation);
    if (observation !== undefined && (options.ruleset !== "dispatch-v1" || !schema))
      throw new RangeError("Invalid observation for this pursuit ruleset");
    const effectiveTraffic = wantsAiSurvive
      ? Math.min(maxTraffic, Math.max(16, traffic ?? 20))
      : traffic;
    const effectivePedestrians = wantsAiSurvive
      ? Math.min(maxPedestrians, Math.max(16, pedestrians ?? 20))
      : pedestrians;
    const usesLivePlant = wantsAiSurvive || options.chasePaceProfile === HIGH_TEMPO_CHASE_PROFILE;
    const world = new World({ cityVersion, seed, ...(usesLivePlant ? {
      densityProfile: METRO_DENSE_CITY, terrainProfile: CITY_FLYOVER_PROFILE, cityIntegrity: "city-integrity-v1",
      pedestrianRealism: NATURAL_CROWD_PROFILE, safeSpaceProfile: SAFE_SPACE_PROFILE,
    } : {}), ...(effectiveTraffic === undefined ? {} : { traffic: effectiveTraffic }),
      ...(effectivePedestrians === undefined ? {} : { pedestrians: effectivePedestrians }) }, "metro");
    let staged = scenario === undefined ? null : stagePursuitLabScenario(world, scenario);
    if (staged?.barrierId) world.staticIndex = new SpatialIndex(world.statics);
    const runConfig = wantsAiSurvive
      ? { ...buildAiSurvivePursuitConfig({
        seed: config?.surviveSeed ?? staged?.seed ?? world.config.seed, difficulty: options.wantedLevelStart,
        maxActivePatrols: options.maxActivePatrols, episodeMaxSeconds: options.episodeMaxSeconds,
      }), ...config }
      : (staged?.zones ? { ...options, surveillanceZones: staged.zones } : options);
    if (staged?.patrolStart && options.maxActivePatrols > 1)
      throw new RangeError("A controlled tail approach supports at most one patrol");
    if (staged?.patrolStarts && options.maxActivePatrols !== staged.patrolStarts.length)
      throw new RangeError(`The lab approach fixture requires ${staged.patrolStarts.length} patrols`);
    world.command({ type: "street-pursuit-start", variant: "gta", level: options.wantedLevelStart, config: runConfig }, false);
    if (usesLivePlant && shield) world.command({ type: "pursuit-driver-physics", active: true }, false);
    if (world.pursuit.survive && staged) {
      staged = Object.freeze({
        ...staged,
        seed: world.pursuit.survive.seed,
        anchorRoadId: world.pursuit.survive.anchorRoadId,
        archetype: world.pursuit.survive.archetype,
        initialEncirclers: world.pursuit.survive.initialEncirclers,
      });
    }
    if (staged?.goal) world.pursuit.gta.publicRouteGoal = staged.goal;
    const starts = staged?.patrolStarts ?? (staged?.patrolStart ? [staged.patrolStart] : null);
    if (starts) {
      const { pursuit } = world;
      const units = [...pursuit.patrols];
      if (staged.patrolStarts && units.length !== starts.length)
        throw new Error("The lab approach could not deploy all required patrols");
      if (units.length) {
        const proposed = units.map((unit, i) => ({ ...unit, ...starts[i] }));
        const obstacles = world.statics.concat(world.actors.filter(actor => !pursuit.patrols.has(actor)));
        if (proposed.some((pose, i) => !bodyOnRoad(pose, world.drivingRoads) ||
            obstacles.some(actor => overlaps(actor, pose, .15)) ||
            proposed.slice(0, i).some(other => overlaps(other, pose, .15))))
          throw new Error("The staged patrol has no physically clear berth");
        units.forEach((unit, i) => Object.assign(unit, starts[i]));
        world.actorIndex = new SpatialIndex(world.actors);
      }
      updatePursuitResponse(world, true);
      pursuit.gta.scanner = new PursuitScanner();
      pursuit.gta.scan = pursuit.gta.scanner.sample(world);
    }
    this.world = world;
    this.schema = options.ruleset === "dispatch-v1" ? schema : GTA_OBSERVATION_SCHEMA;
    this.furthestM = 0;
    this.prevPoliceGapM = null;
    this.prevCmdSteer = 0;
    this.surviveMode = world.pursuit.survive ? AI_SURVIVE_MODE : null;
    this.survivePocketProgressM = 0;
    this.surviveBrokenOutRewarded = false;
    this.shield = shield;
    this.evasion = evasion;
    this.evasiveControl = evasiveControl;
    this.queueDetour = queueDetour;
    this.decisionTrace = decisionTrace;
    this.rewardProfile = rewardProfile ?? (practiceProgress ? PRACTICE_REWARD : QUALIFIED_REWARD);
    const info = infoFor(world, null, []);
    if (options.ruleset === "dispatch-v1") info.rewardProfile = this.rewardProfile;
    if (schema.navigation) info.observationVersion = schema.version;
    if (staged) info.scenario = staged;
    return { obs: this.getObservation(), info };
  }

  getObservation() {
    if (!this.world) throw new Error("Reset the GTA environment before reading observations");
    return this.observationSchema === GTA_OBSERVATION_SCHEMA ? getObservation(this.world) :
      getDispatchObservation(this.world, this.observationSchema.version);
  }

  step(action, actionRepeat = 6, decisionContext = null) {
    const { world } = this;
    if (world?.pursuit.phase !== "running" || world.pursuit.survive?.brokenOut)
      throw new Error("Reset the GTA environment before stepping");
    if (!Number.isSafeInteger(actionRepeat) || actionRepeat < 1)
      throw new RangeError("actionRepeat must be a positive integer");
    const requestedAction = { ...validateStepInputAction(action) }, events = [];
    if (!this.shield) world.command({ type: "pursuit-drive", action: dispatchCommandAction(requestedAction) }, false);
    const dispatch = this.observationSchema !== GTA_OBSERVATION_SCHEMA;
    const rewardComponents = dispatch ? { progress: 0, time: 0, instability: 0, safety: 0, capture: 0, outcome: 0 } : null;
    const trace = this.decisionTrace;
    const alternate = this.evasiveControl === SMART_ESCAPE_CONTROL ? planSmartEscapeAction
      : this.evasiveControl === PAKO_EVASIVE_CONTROL ? planPakoEvasiveAction
      : this.queueDetour === MEASURED_QUEUE_CORRIDOR ? planMeasuredQueueCorridor
      : this.queueDetour ? planMeasuredQueueDetour : this.evasion ? planDispatchEvasion : null;
    let shieldTick = null, shieldReason = null, interventions = 0, pending = null, beforeRewards = null, planner = null;
    const record = () => {
      const rewards = beforeRewards && Object.fromEntries(Object.entries(rewardComponents)
        .map(([key, value]) => [key, value - beforeRewards[key]]));
      trace.append(finishPursuitDecision(world, pending, { rewardComponents: rewards }));
    };
    const shieldPlan = () => {
      if (!this.shield) return null;
      try {
        const scan = requireDispatchScan(world);
        return shieldTick === scan.tick ? null
          : { tick: scan.tick, ...selectDispatchMovement(world, requestedAction, alternate) };
      } catch (error) {
        if (pending) record();
        world.command({ type: "pursuit-drive", action: PURSUIT_STOP }, false);
        if (trace) {
          const fault = { code: error?.code === "STALE_OBSERVATION" ? error.code : "CONTROLLER_FAULT",
            message: error instanceof Error ? error.message : String(error) };
          trace.append(finishPursuitDecision(world, startPursuitDecision(world, { source: "manual", ...decisionContext,
            requested: requestedAction, submitted: PURSUIT_STOP, status: "fault", fault })));
        }
        throw error;
      }
    };
    let reward = 0;
    for (let i = 0; i < actionRepeat && world.pursuit.phase === "running" && !world.pursuit.survive?.brokenOut; i++) {
      const movement = shieldPlan();
      if (trace && pending && (movement || world.tick - pending.tick >= PURSUIT_SCAN_TICKS)) {
        record();
        pending = null;
      }
      if (movement) {
        const { action: safe, reason } = movement;
        planner = movement.planner ?? null;
        world.command({ type: "pursuit-drive", action: dispatchCommandAction(safe) }, false);
        shieldTick = movement.tick;
        shieldReason = reason;
        if (reason) interventions++;
      }
      if (trace && !pending) {
        pending = startPursuitDecision(world, { source: "manual", ...decisionContext, requested: requestedAction,
          submitted: world.pursuit.manualAction, shieldReason, planner });
        beforeRewards = rewardComponents && { ...rewardComponents };
      }
      const before = world.pursuit.metrics.distanceM;
      const beforeSteer = world.player.steer;
      const smoothBefore = this.rewardProfile === SMOOTH_SMART_ESCAPE_REWARD ? snapshotSmoothEscapeTick(world) : null;
      world.step();
      const stepEvents = world.pursuit.stepEvents;
      if (dispatch) this.scoreDispatchTick(rewardComponents, beforeSteer, stepEvents, smoothBefore);
      else reward += tickReward(world, world.pursuit.metrics.distanceM - before, stepEvents);
      for (const event of stepEvents) events.push({ ...event });
      if (pending) observePursuitDecision(world, pending);
    }
    if (pending) record();
    const { phase } = world.pursuit;
    const info = infoFor(world, requestedAction, events);
    if (trace) info.decision = trace.latest;
    if (dispatch) {
      reward = Object.values(rewardComponents).reduce((sum, component) => sum + component, 0);
      info.rewardComponents = rewardComponents;
      info.rewardProfile = this.rewardProfile;
      info.observationVersion = this.schema.version;
      if (this.shield) info.shield = { reason: shieldReason, interventions };
      if (alternate) info.planner = planner;
    }
    return {
      obs: this.getObservation(), reward,
      terminated: ["escaped", "wrecked", "busted"].includes(phase) || info.survive?.brokenOut === true,
      truncated: phase === "timeout", info,
    };
  }

  scoreAiSurviveBonus(reward) {
    const { player, pursuit } = this.world;
    const sv = pursuit?.survive;
    if (this.surviveMode !== AI_SURVIVE_MODE || !sv) return;
    if ((pursuit.metrics.pedestrianCollisions ?? 0) > 0) return;
    const disp = Math.hypot(player.x - sv.originX, player.z - sv.originZ);
    const pocketRadius = sv.pocketRadiusM ?? 30;
    const clampedPocket = Math.min(pocketRadius, disp);
    const deltaPocket = Math.max(0, clampedPocket - (this.survivePocketProgressM ?? 0));
    if (deltaPocket > 0) {
      reward.progress += (pursuit.metrics.collisions === 0 ? 0.14 : 0.06) * deltaPocket;
      this.survivePocketProgressM = clampedPocket;
    }
    if (sv.brokenOut && !this.surviveBrokenOutRewarded) {
      this.surviveBrokenOutRewarded = true;
      reward.outcome += pursuit.metrics.collisions === 0 ? 6.0 : 2.5;
    }
  }

  scoreDispatchTick(reward, beforeSteer, events, smoothBefore) {
    const { player, pursuit } = this.world;
    if (smoothBefore) {
      this.scoreAiSurviveBonus(reward);
      scoreSmoothEscapeTick(this.world, reward, this, smoothBefore, beforeSteer, events);
      return;
    }

    // Advance the watermark even before qualifying so earlier travel is never paid retroactively.
    this.scoreAiSurviveBonus(reward);
    const separation = Math.min(100, distance(player, pursuit.playerStart));
    if (this.rewardProfile === PRACTICE_REWARD || pursuit.response.dispatch.escapeEligible)
      reward.progress += .06 * Math.max(0, separation - this.furthestM);
    this.furthestM = Math.max(this.furthestM, separation);
    reward.time -= .04 * STEP;
    reward.instability -= .025 * Math.abs(player.steer - beforeSteer);
    for (const event of events) {
      if (event.type === "patrol_collision") reward.safety -= 1 + 4 * event.damageToPlayer / player.maxHealth;
      else if (event.type === "static_or_civilian_hit")
        reward.safety -= (event.kind === "pedestrian" ? 24 : 3) + 8 * event.damageToPlayer / player.maxHealth;
      else if (event.type === "ambient_collision" && this.rewardProfile !== PRACTICE_REWARD) {
        const { first, second } = event;
        const pedestrian = first.type === "pedestrian" || second.type === "pedestrian";
        const civilianVehicle = (first.type === "vehicle" && !first.patrol) ||
          (second.type === "vehicle" && !second.patrol);
        if (pedestrian || civilianVehicle) reward.safety -= (pedestrian ? 24 : 3) + 8 * event.severity;
      }
      else if (event.type === "near_miss") reward.safety -= .12 * (1 - unit(event.minDist, .72));
      else if (event.type === "pinned_progress") reward.capture -= .2 * STEP * event.ratio;
    }
    if (pursuit.phase === "escaped") {
      if (this.rewardProfile !== CLEAN_ESCAPE_REWARD ||
          (pursuit.response.dispatch.escapeEligible && pursuit.metrics.collisions === 0))
        reward.outcome += 12;
    } else if (pursuit.phase === "busted" || pursuit.phase === "wrecked") reward.outcome -= 8;
    // A time limit truncates a rollout, not the plant's return. The continuing
    // time cost already makes waiting unprofitable; the trainer bootstraps here.
  }
}
