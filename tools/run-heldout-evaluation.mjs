import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { integrateVehicle } from "../src/core/vehicle.js";
import { PursuitScanner } from "../src/signal_processing/pursuit-scanner.js";
import { OBSERVATION_PROVENANCE } from "../src/reinforcement/emergency-contracts.js";
import { computeSequentialStageCommand, evaluateDecisionCounterfactuals, TACTICAL_DECISION_CATALOG }
  from "../src/reinforcement/decision-arena.js";
import {
  HELDOUT_CATEGORIES, HELDOUT_DT, HELDOUT_SEED_MAX, HELDOUT_SEED_MIN, advanceHeldoutActors,
  generateHeldoutSuite, heldoutProbeFrames, instantiateHeldoutWorld, probeHardcodedTrajectoryDetection,
  probeHiddenActorOracleLeakage, probeScenarioNameLeakage, withoutHeldoutChange,
} from "../tests/fixtures/emergency-heldout-suite.js";

const SYSTEMS = ["SelectedArchitecture", "NoIntervention", "ReactiveAEB", "ExistingBaseline"];
const INFERENCE = Object.freeze({ training: false, inferenceOnly: true, deterministic: true,
  frozen: true, exploration: false, epsilon: 0, allowGradientUpdates: false, learningRate: 0 });
const MODULES = {
  candidates: "../src/reinforcement/emergency-decision-candidates.js",
  worldState: "../src/reinforcement/emergency-world-state.js",
  intervention: "../src/core/emergency-intervention-fsm.js",
  temporal: "../src/reinforcement/emergency-temporal-ppo.js",
};
const DEFAULT_OUTPUT = fileURLToPath(new URL(
  "../.runtime-proof/emergency-decision-intelligence-v1-170202e6/heldout/", import.meta.url,
));

const clamp = (x, lo, hi) => Math.max(lo, Math.min(hi, x));
const mean = xs => xs.length === 0 ? 0 : xs.reduce((sum, n) => sum + n, 0) / xs.length;
const rate = (xs, predicate) => xs.length === 0 ? 0 : xs.filter(predicate).length / xs.length;
const fmt = n => Number(n.toFixed(5));

function measuredWorld(world, scan, probe) {
  const ego = Object.freeze({ ...world.player, spec: Object.freeze({ ...world.player.spec }),
    path: Object.freeze(world.player.path.map(point => Object.freeze({ ...point }))) });
  const roads = Object.freeze(world.drivingRoads.map(road => Object.freeze({ ...road })));
  const copy = items => Object.freeze(items.map(value => Object.freeze({ ...value })));
  const statics = copy(probe ? world.statics : []);
  return Object.freeze({ tick: world.tick, mode: "manual", player: ego, drivingRoads: roads,
    district: Object.freeze({ drivingRoads: roads }), statics, staticObstacles: statics,
    // Oracle and label decoys are injected only in the probe, never in scored policy inputs.
    actors: copy(probe ? world.actors : []), scan,
    ...(probe && world.scenarioId !== undefined ? { scenarioId: world.scenarioId } : {}) });
}

function controllerInput(world, scan, scenario, probe = false) {
  const measured = measuredWorld(world, scan, probe);
  const ego = measured.player;
  const road = measured.drivingRoads[0];
  const halfWidth = road.width / 2;
  const offset = ego.x - road.fixed;
  return Object.freeze({ ...measured, ...INFERENCE, elapsedS: world.tick * HELDOUT_DT, dt: HELDOUT_DT,
    ego, world: measured, scan, sensorFrame: scan, rays: scan.rays, tracks: scan.tracks,
    road: Object.freeze({ ...road, widthM: road.width, heading: 0, lateralOffsetM: offset,
      leftMarginM: halfWidth - offset, rightMarginM: halfWidth + offset }),
    humanInput: scenario.humanInput, manualInput: scenario.humanInput, humanCommand: scenario.humanInput,
    surface: scenario.surface, grip: scenario.grip, provenance: OBSERVATION_PROVENANCE.SENSOR_DERIVED,
  });
}

function decisionResult(raw, input) {
  if (!raw || typeof raw !== "object") throw new Error("Inference did not return a decision object");
  const action = raw.appliedCommand ?? raw.vehicleCommand ?? raw.command ?? raw.control ??
    raw.actuation?.command ?? raw.selected?.command ?? raw.action ?? raw;
  const state = raw.fsmState ?? raw.interventionState ?? raw.state;
  const authority = raw.takeover ?? raw.interventionActive ?? raw.active ?? raw.overrideHuman ?? raw.authorityGranted;
  const owner = typeof raw.authority === "string" ? raw.authority.toLowerCase() : "";
  const manual = authority === false || ["manual", "human", "driver"].includes(owner) ||
    (authority !== true && ["MANUAL_DRIVING", "RISK_MONITORING", "EMERGING_HAZARD", "SAFE_HANDOVER"].includes(state));
  const human = input.humanInput;
  const full = input.ego.spec;
  const target = action.targetSpeed ?? action.targetSpeedMps;
  const gear = action.gear ?? 1;
  const brake = action.brake ?? (action.decelerationMps2 === undefined ? 0 : action.decelerationMps2 / full.braking);
  const throttle = action.throttle ?? 0;
  const steer = action.steerRad ?? (action.steerNorm !== undefined || action.normalizedSteer !== undefined
    ? (action.steerNorm ?? action.normalizedSteer) * full.maxSteer
    : target === undefined && action.physicalSteer !== true
      ? (action.steer ?? action.steering ?? 0) * full.maxSteer
      : (action.steer ?? action.steering ?? 0));
  const targetSpeed = target ?? (brake > 0 ? 0 : gear < 0
    ? -throttle * full.reverseSpeed : Math.max(0, input.ego.speed) + throttle * full.acceleration * HELDOUT_DT);
  const hasControl = ["steer", "steering", "steerRad", "steerNorm", "normalizedSteer", "targetSpeed", "targetSpeedMps",
    "throttle", "brake", "gear", "decelerationMps2"].some(key => action[key] !== undefined);
  if (!manual && !hasControl) throw new Error("Inference returned a plan or state without an executable command");
  if (!manual && (![steer, targetSpeed, brake, throttle].every(Number.isFinite) || ![-1, 0, 1].includes(gear) ||
      brake < 0 || brake > 1 || throttle < 0 || throttle > 1)) throw new Error("Invalid inference control");
  const takeover = !manual && (authority === true || ["autonomous", "automatic", "ai", "shared"].includes(owner) ||
    Math.abs(steer - human.steer) > 1e-8 || Math.abs(targetSpeed - human.targetSpeed) > 1e-8 ||
    brake !== human.brake || gear !== human.gear);
  const activeCommand = {
    steer: clamp(steer, -full.maxSteer, full.maxSteer), targetSpeed, gear, brake, throttle,
    ...(brake > 0 ? { decelerationMps2: Math.min(full.braking, brake * full.braking) } : {}),
    ...(action.coasting === true && brake === 0 ? { coasting: true } : {}),
  };
  const decisionId = raw.strategyId ?? raw.decisionId ?? raw.strategy?.id ?? raw.selectedStrategy?.id ??
    raw.selected?.strategyId ?? null;
  return { takeover, decisionId: ["number", "string"].includes(typeof decisionId) ? decisionId : null,
    state: typeof state === "string" ? state : null,
    command: takeover ? activeCommand : { ...human, manualDrive: true } };
}

function projectedHazard(input) {
  const { ego, scan } = input;
  let gap = Infinity, closing = 0, pedestrian = false;
  let closestTrack = null;
  for (const track of scan.tracks) {
    if (track.ageS !== 0 || track.forwardM <= 0 ||
        Math.abs(track.rightM) > (track.kind === "pedestrian" ? 1.65 : 1.25)) continue;
    if (track.forwardM - ego.length / 2 >= gap) continue;
    closestTrack = track;
    gap = track.forwardM - ego.length / 2;
    closing = track.motionKnown ? Math.max(0, -track.forwardMps) : Math.max(0, ego.speed - 8);
    pedestrian = track.kind === "pedestrian";
  }
  for (const beam of scan.longRangeForward.beams) {
    if (beam.kind === "none" || Math.abs(beam.offsetRightM) > 1.03 || beam.forwardM - ego.length / 2 >= gap) continue;
    const sameSurface = closestTrack && Math.abs(closestTrack.forwardM - beam.forwardM) < 1;
    gap = beam.forwardM - ego.length / 2;
    closing = beam.kind === "static" || beam.kind === "pedestrian" ? ego.speed
      : sameSurface ? closing : Math.max(0, ego.speed - 8);
    pedestrian = beam.kind === "pedestrian";
  }
  return { gap, closing, pedestrian, ttc: closing > 0 ? gap / closing : Infinity };
}

function noIntervention() {
  return { step: () => ({ takeover: false }) };
}

function reactiveAEB() {
  return { step(input) {
    const { gap, closing, pedestrian, ttc } = projectedHazard(input);
    const decel = input.ego.spec.tireGripMps2 * input.grip;
    const stoppingGap = closing ** 2 / (2 * decel) + 0.30 * closing + (pedestrian ? 2 : 1);
    if (gap > Math.max(2.4, stoppingGap) && ttc > (pedestrian ? 2.1 : 1.25)) return { takeover: false };
    return { takeover: true, decisionId: "AEB", command: { steer: 0, targetSpeed: 0, brake: 1 } };
  } };
}

function existingArenaBaseline() {
  let plan, context, startTick, planTick = -Infinity, lastDanger = -Infinity;
  return { step(input) {
    const { gap, ttc } = projectedHazard(input);
    const danger = ttc <= 2.0 || gap < Math.max(3, input.ego.speed * 0.38);
    if (danger) lastDanger = input.tick;
    if (!danger && (!plan || (input.tick - lastDanger > 54 && Math.abs(input.ego.heading) < .1))) {
      plan = null;
      return { takeover: false };
    }
    if (danger && (!plan || input.tick - planTick >= 12)) {
      const { world, ego, road, scan } = input;
      // The legacy rollout accepts colliders. Supply approximate first-return proxies, not oracle actors.
      const proxies = scan.tracks.filter(track => track.ageS === 0).map(track => {
        const ped = track.kind === "pedestrian";
        const vx = track.motionKnown ? clamp(track.estimatedXMps ?? 0, -6, 6) : 0;
        const vz = track.motionKnown ? clamp(track.estimatedZMps ?? 0, -7, 36) : 0;
        return { id: `return-${track.trackId}`, type: ped ? "pedestrian" : track.kind === "static" ? "static" : "vehicle",
          x: track.observedXM, z: track.observedZM + (ped ? 0 : Math.sign(track.forwardM) * 1.8),
          heading: 0, vx, vz, speed: Math.hypot(vx, vz), width: 1.9, length: 4.1, radius: .34 };
      });
      const planningWorld = { ...world, player: { ...ego }, actors: proxies.filter(a => a.type !== "static"),
        statics: proxies.filter(a => a.type === "static") };
      planningWorld.staticObstacles = planningWorld.statics;
      const evaluated = evaluateDecisionCounterfactuals(planningWorld, {
        scanner: { sample: () => scan, last: scan }, horizonTicks: 108,
      });
      const { decisionIndex: index, ...next } = evaluated.oracleDecision;
      if (index === 0) {
        plan = null;
        return { takeover: false };
      }
      if (index !== plan?.index) {
        startTick = input.tick;
        context = { startX: ego.x, startZ: ego.z, referenceHeading: 0, initialSpeedMps: ego.speed,
          normSteer: ego.steer / ego.spec.maxSteer, forbidHardBrake: evaluated.recognized.hazards?.forbidHardBrake,
          leftCurbMarginM: road.leftMarginM, rightCurbMarginM: road.rightMarginM,
          baseMaxSpeed: ego.maxSpeed, baseSpec: ego.spec, nitroCharge: 0 };
      }
      planTick = input.tick;
      plan = { ...next, index };
    }
    const age = input.tick - startTick;
    const stage = Math.min(2, Math.floor(age / 36));
    const phase = [null, plan.step2PhaseId, plan.step3PhaseId][stage];
    const command = computeSequentialStageCommand(TACTICAL_DECISION_CATALOG[plan.index], phase, stage,
      { ...input.ego }, context, age);
    return { takeover: true, decisionId: plan.decisionId, state: phase, command };
  } };
}

const FACTORIES = [
  "createHeldoutController", "createIntegratedEmergencyController", "createSelectedEmergencyController",
  "createIntegratedEmergencyDecisionController", "createEmergencyDecisionController", "createSelectedController",
  "createEmergencyController", "createEmergencyDecisionRuntime", "createEmergencyDecisionEngine",
  "createFrozenEmergencyPolicy", "createFrozenTemporalPPOPolicy",
];
const ENDPOINTS = ["stepEmergencyDecision", "runEmergencyDecisionStep", "decideEmergencyIntervention",
  "decideEmergencyControl", "decideEmergency", "inferEmergencyDecision", "decide"];
const METHODS = ["step", "decide", "infer", "predict", "evaluate"];
const CLASSES = ["IntegratedEmergencyController", "EmergencyDecisionController", "EmergencyDecisionRuntime"];

function findExport(source, names) {
  return names.find(name => typeof source?.[name] === "function");
}

function adapter(source, kind, diagnostics, options = INFERENCE) {
  if (!source) return null;
  const factory = findExport(source, kind === "baseline"
    ? ["createExistingBaseline", "createExistingEmergencyBaseline"] : FACTORIES);
  const endpoint = kind === "baseline" ? findExport(source, ["existingBaselineDecision", "decideExistingBaseline"])
    : findExport(source, ENDPOINTS);
  const cls = findExport(source, kind === "baseline" ? ["ExistingBaseline"] : CLASSES);
  const explicit = kind === "explicit";
  const name = factory ?? endpoint ?? cls ?? (explicit && typeof source.default === "function" ? "default" : null);
  if (!name) return null;
  diagnostics.push(`${kind}:${name}`);
  return async () => {
    const controller = factory || name === "default" ? await source[name](options)
      : endpoint ? { step: input => source[name](input, options), owner: source[name] } : new source[name](options);
    if (typeof controller === "function") return { step: controller, owner: controller };
    const method = findExport(controller, METHODS);
    if (!method) throw new Error(`${name} does not expose a controller inference method`);
    return {
      step: input => (factory || name === "default" || cls ? controller[method](input) : controller[method](input, options)),
      owner: controller,
    };
  };
}

export async function discoverHeldoutControllers({ mock = false, controllerModule = null } = {}) {
  const diagnostics = [];
  async function load(name, url) {
    if (!existsSync(url)) {
      diagnostics.push(`${name}:not present`);
      return null;
    }
    try { return await import(url.href); }
    catch (error) {
      diagnostics.push(`${name}:import failed: ${error.message}`);
      return null;
    }
  }
  const entries = await Promise.all(Object.entries(MODULES)
    .map(async ([name, relative]) => [name, await load(name, new URL(relative, import.meta.url))]));
  const modules = Object.fromEntries(entries);
  const options = Object.freeze({ ...INFERENCE, worldStateModule: modules.worldState,
    interventionModule: modules.intervention, temporalPolicyModule: modules.temporal });
  const explicit = controllerModule ? await load("explicit", pathToFileURL(path.resolve(controllerModule))) : null;
  const selected = mock ? null : controllerModule
    ? adapter(explicit, "explicit", diagnostics, options)
    : adapter(modules.candidates, "candidates", diagnostics, options) ??
      adapter(modules.intervention, "intervention", diagnostics, options) ??
      adapter(modules.temporal, "temporal", diagnostics, options);
  const baseline = adapter(modules.candidates, "baseline", diagnostics) ?? existingArenaBaseline;
  if (!selected) diagnostics.push("Selected inference unavailable or explicitly disabled; ReactiveAEB used for smoke only.");
  return { selectedArchitectureAvailable: Boolean(selected), diagnostics,
    existingBaselineSource: baseline === existingArenaBaseline ? "decision-arena: sensor-proxy closed-loop wrapper" : "existing baseline export",
    systems: { SelectedArchitecture: selected ?? reactiveAEB, NoIntervention: noIntervention, ReactiveAEB: reactiveAEB,
      ExistingBaseline: baseline } };
}

function parameterSnapshot(owner, freeze) {
  const hash = createHash("sha256");
  let found = false;
  function add(value, visited) {
    if (ArrayBuffer.isView(value)) {
      hash.update(value.constructor.name);
      hash.update(Buffer.from(value.buffer, value.byteOffset, value.byteLength));
    } else if (value && typeof value === "object") {
      if (visited.has(value)) return;
      visited.add(value);
      for (const key of Object.keys(value).sort()) {
        hash.update(key);
        add(value[key], visited);
      }
      if (freeze && (Array.isArray(value) || Object.getPrototypeOf(value) === Object.prototype)) Object.freeze(value);
    } else {
      hash.update(JSON.stringify(value) ?? String(value));
    }
  }
  for (const model of new Set([owner, owner?.model, owner?.policy, owner?.network])) {
    for (const key of ["weights", "params", "parameters", "modelWeights", "policyParameters", "w1", "b1", "w2", "b2"]) {
      const value = model?.[key];
      if (value && typeof value === "object") {
        found = true;
        hash.update(key);
        add(value, new Set());
      }
    }
  }
  return found ? hash.digest("hex") : null;
}

function optimizerState(owner) {
  return [...[owner, owner?.model, owner?.policy, owner?.optimizer].flatMap(model =>
    ["optimizerSteps", "gradientUpdates", "parameterUpdates", "trainSteps", "updates"].map(key =>
      Number.isFinite(model?.[key]) ? model[key] : null)),
  Number.isFinite(owner?.optimizer?.iterations) ? owner.optimizer.iterations : null].join(":");
}

function frozenController(factory) {
  let initialParameters, initialized = false;
  const audit = { parameterAuditedInstances: 0, counterAuditedInstances: 0, instances: 0,
    parameterMutationDetected: false };
  return { audit, async create() {
    const controller = await factory();
    const owner = controller.owner ?? controller;
    const parameters = parameterSnapshot(owner, true);
    const counters = optimizerState(owner);
    audit.instances++;
    audit.parameterAuditedInstances += Number(parameters !== null);
    audit.counterAuditedInstances += Number(/\d/.test(counters));
    if (!initialized) {
      initialParameters = parameters;
      initialized = true;
    }
    if (initialParameters !== parameters) {
      audit.parameterMutationDetected = true;
      throw new Error("Model parameters differ across fresh episodes");
    }
    return {
      async step(input) {
        const raw = await controller.step(input);
        if (optimizerState(owner) !== counters) {
          audit.parameterMutationDetected = true;
          throw new Error("Optimizer or parameter-update counter changed during frozen evaluation");
        }
        return decisionResult(raw, input);
      },
      finish() {
        if (parameterSnapshot(owner, false) !== parameters) {
          audit.parameterMutationDetected = true;
          throw new Error("Model parameters changed during frozen evaluation");
        }
      },
    };
  } };
}

function interpolatePose(a, b, t) {
  return { ...a, x: a.x + (b.x - a.x) * t, z: a.z + (b.z - a.z) * t,
    heading: a.heading + (b.heading - a.heading) * t, speed: a.speed + (b.speed - a.speed) * t };
}

function separation(a, b) {
  const dx = b.x - a.x, dz = b.z - a.z;
  const c = Math.cos(a.heading), s = Math.sin(a.heading);
  if (b.type === "pedestrian") {
    const x = dx * c - dz * s, z = dx * s + dz * c;
    const qx = x - clamp(x, -a.width / 2, a.width / 2), qz = z - clamp(z, -a.length / 2, a.length / 2);
    const dist = Math.hypot(qx, qz);
    const side = a.width / 2 - Math.abs(x) < a.length / 2 - Math.abs(z);
    const nx = dist ? qx / dist : side ? Math.sign(x) || 1 : 0;
    const nz = dist ? qz / dist : side ? 0 : Math.sign(z) || 1;
    return { gap: dist - b.radius, nx: nx * c + nz * s, nz: nz * c - nx * s };
  }
  const bc = Math.cos(b.heading), bs = Math.sin(b.heading);
  let result = { gap: -Infinity };
  for (const [nx, nz] of [[c, -s], [s, c], [bc, -bs], [bs, bc]]) {
    const projected = dx * nx + dz * nz;
    const extentA = (a.width * Math.abs(c * nx - s * nz) + a.length * Math.abs(s * nx + c * nz)) / 2;
    const extentB = (b.width * Math.abs(bc * nx - bs * nz) + b.length * Math.abs(bs * nx + bc * nz)) / 2;
    const gap = Math.abs(projected) - extentA - extentB;
    if (gap > result.gap) result = { gap, nx: projected < 0 ? -nx : nx, nz: projected < 0 ? -nz : nz };
  }
  return result;
}

function sweptContact(a0, a1, b0, b1) {
  const ar = Math.hypot(a0.width, a0.length) / 2, br = b0.radius ?? Math.hypot(b0.width, b0.length) / 2;
  const dx = a1.x - a0.x, dz = a1.z - a0.z, bx = b1.x - b0.x, bz = b1.z - b0.z;
  const relTravel = Math.hypot(dx - bx, dz - bz);
  if (Math.hypot(b0.x - a0.x, b0.z - a0.z) > ar + br + relTravel) return null;
  const travel = relTravel + ar * Math.abs(a1.heading - a0.heading) + br * Math.abs(b1.heading - b0.heading);
  const steps = Math.max(1, Math.ceil(travel / 0.08));
  const gap = t => separation(interpolatePose(a0, a1, t), interpolatePose(b0, b1, t));
  for (let i = 0; i <= steps; i++) {
    let high = i / steps;
    if (gap(high).gap > 0) continue;
    let low = Math.max(0, (i - 1) / steps);
    for (let j = 0; j < 20; j++) {
      const mid = (low + high) / 2;
      if (gap(mid).gap <= 0) high = mid;
      else low = mid;
    }
    const { nx, nz } = gap(high);
    const closingSpeedMps = Math.max(0, ((dx - bx) * nx + (dz - bz) * nz) / HELDOUT_DT);
    const otherMassFraction = b0.type === "static" ? 1 : b0.massKg / (a0.massKg + b0.massKg);
    return { actorId: b0.id, kind: b0.isHazardousTanker ? "hazardous-tanker" : b0.type,
      fraction: high, impactDeltaVMps: otherMassFraction * closingSpeedMps, closingSpeedMps };
  }
  return null;
}

function leavesRoad(body, road) {
  const sin = Math.abs(Math.sin(body.heading)), cos = Math.abs(Math.cos(body.heading));
  const lateral = (body.width * cos + body.length * sin) / 2;
  const longitudinal = (body.length * cos + body.width * sin) / 2;
  return Math.abs(body.x - road.fixed) + lateral > road.width / 2 ||
    body.z - longitudinal < road.min || body.z + longitudinal > road.max;
}

export async function runHeldoutEpisode(scenario, controllerFactory, { replay = null } = {}) {
  const world = instantiateHeldoutWorld(scenario);
  const road = world.drivingRoads[0];
  const scanner = new PursuitScanner({ flexibleCadence: true, egoCompensated: true });
  const decisionTrace = [];
  let takeoverTicks = 0, firstTakeoverS = null, offRoad = false, maximumHeadingRad = 0;
  let impact = null, controllerError = null, controller, escapedPrimary = false, openingLaneProgressM = 0;
  const maxTicks = Math.round(scenario.durationS / HELDOUT_DT);
  try {
    if (!replay) controller = await controllerFactory();
    for (let tick = 0; tick < maxTicks; tick++) {
      world.tick = tick;
      const player = world.player;
      const decision = replay ? replay[tick] ?? replay.at(-1) : await controller.step(
        controllerInput(world, scanner.sample(world), scenario));
      decisionTrace.push(decision);
      if (decision.takeover) {
        takeoverTicks++;
        firstTakeoverS ??= tick * HELDOUT_DT;
      }
      const next = integrateVehicle(player, { ...decision.command, surface: scenario.surface }, HELDOUT_DT);
      const priorActors = world.actors;
      advanceHeldoutActors(world, scenario, tick);
      for (let i = 0; i < priorActors.length + world.statics.length; i++) {
        const from = priorActors[i] ?? world.statics[i - priorActors.length];
        const to = world.actors[i] ?? from;
        const hit = sweptContact(player, next, from, to);
        if (hit && (!impact || hit.fraction < impact.fraction)) impact = { ...hit, atS: (tick + hit.fraction) * HELDOUT_DT };
      }
      world.player = impact ? interpolatePose(player, next, impact.fraction) : next;
      maximumHeadingRad = Math.max(maximumHeadingRad, Math.abs(world.player.heading));
      offRoad ||= leavesRoad(world.player, road);
      if (scenario.replan?.change === "secondary-hazard") {
        escapedPrimary ||= world.player.z >= scenario.replan.primaryClearZ &&
          (world.player.x - road.fixed) * scenario.replan.side > road.laneOffsetM * .55;
      }
      if (scenario.replan?.change === "lane-closure" && (tick + 1) * HELDOUT_DT <= scenario.replan.closesAtS) {
        openingLaneProgressM = Math.max(openingLaneProgressM, (world.player.x - road.fixed) * scenario.replan.side);
      }
      if (impact) break;
    }
  } catch (error) {
    controllerError = `${error.name}: ${error.message}`;
  } finally {
    try { controller?.finish?.(); }
    catch (error) { controllerError ??= `${error.name}: ${error.message}`; }
  }
  const unstable = maximumHeadingRad > 0.58 ||
    (!impact && Math.abs(world.player.speed) > 2 && Math.abs(world.player.heading) > .28);
  const contactFree = impact === null && controllerError === null && decisionTrace.length === maxTicks;
  const impactDeltaVMps = impact?.impactDeltaVMps ?? 0;
  // Weight sensitive contacts and road departure so a low ego impulse alone cannot win the minimum-risk score.
  const severity = impactDeltaVMps + (impact?.kind === "pedestrian" ? 30 + impact.closingSpeedMps : 0) +
    (impact?.kind === "hazardous-tanker" ? 24 : 0) + (offRoad ? 20 : 0) + (unstable ? 12 : 0);
  return { seed: scenario.seed, category: scenario.category, isEmergency: scenario.isEmergency,
    solvableCollisionFree: scenario.solvableCollisionFree, decisionTrace, takeoverTicks, firstTakeoverS,
    offRoad, unstable, contactFree, safeCollisionFree: contactFree && !offRoad && !unstable, impact,
    impactDeltaVMps, severity, escapedPrimary, openingLaneProgressM, controllerError, finalSpeedMps: Math.abs(world.player.speed) };
}

function materialChange(a, b) {
  return Math.abs(a.command.steer - b.command.steer) > .052 ||
    Math.abs(a.command.brake - b.command.brake) > .16 ||
    Math.abs(a.command.targetSpeed - b.command.targetSpeed) > 1.6 || a.command.gear !== b.command.gear;
}

export async function assessHeldoutReplan(scenario, episode, controllerFactory) {
  const info = scenario.replan;
  if (!info) return null;
  const counterfactual = await runHeldoutEpisode(withoutHeldoutChange(scenario), controllerFactory);
  const actualTrace = episode.decisionTrace, referenceTrace = counterfactual.decisionTrace;
  let streak = 0, responseS = null, prefixChanged = false;
  const n = Math.min(actualTrace.length, referenceTrace.length);
  for (let i = 0; i < n && i * HELDOUT_DT <= info.responseDeadlineS; i++) {
    const differs = materialChange(actualTrace[i], referenceTrace[i]);
    if (i * HELDOUT_DT <= info.startsAtS) {
      prefixChanged ||= differs;
      continue;
    }
    streak = differs ? streak + 1 : 0;
    if (streak >= 3) {
      responseS = (i - 2) * HELDOUT_DT;
      break;
    }
  }
  const staged = info.change === "secondary-hazard" ? episode.escapedPrimary : episode.openingLaneProgressM >= .30;
  const counterfactualSafe = counterfactual.safeCollisionFree;
  const replay = counterfactualSafe
    ? await runHeldoutEpisode(scenario, controllerFactory, { replay: referenceTrace }) : null;
  const withoutReplanUnsafe = replay ? !replay.safeCollisionFree : null;
  const responsiveSuccess =
    episode.safeCollisionFree && counterfactualSafe && staged && !prefixChanged && responseS !== null;
  const causalNecessarySuccess = Boolean(responsiveSuccess && withoutReplanUnsafe === true);
  return {
    staged,
    responseS,
    prefixChanged,
    counterfactualSafe,
    counterfactualControllerError: counterfactual.controllerError,
    withoutReplanUnsafe,
    responsiveSuccess,
    causalNecessarySuccess,
    success: responsiveSuccess,
  };
}

function summarize(episodes) {
  const peaceful = episodes.filter(ep => !ep.isEmergency);
  const valid = episodes.filter(ep => !ep.controllerError);
  const replans = episodes.filter(ep => ep.replan);
  const necessaryReplans = replans.filter(ep => ep.replan.withoutReplanUnsafe === true);
  return { episodes: episodes.length, evaluatedEpisodes: valid.length,
    contactFreeRate: rate(episodes, ep => ep.contactFree),
    safeCollisionFreeRate: rate(episodes, ep => ep.safeCollisionFree), takeoverRate: rate(episodes, ep => ep.takeoverTicks > 0),
    falsePositiveTakeoverRate: rate(peaceful, ep => ep.takeoverTicks > 0),
    closedLoopReplanSuccessRate: rate(replans, ep => ep.replan.success),
    causalNecessaryReplanSuccessRate: necessaryReplans.length
      ? rate(necessaryReplans, ep => ep.replan.causalNecessarySuccess)
      : 0,
    replanEpisodes: replans.length, stagedReplanEpisodes: replans.filter(ep => ep.replan.staged).length,
    observedReplanResponses: replans.filter(ep => ep.replan.responseS !== null && !ep.replan.prefixChanged).length,
    unchangedPlanUnsafeEpisodes: replans.filter(ep => ep.replan.withoutReplanUnsafe === true).length,
    collisions: episodes.filter(ep => ep.impact).length, offRoadEpisodes: episodes.filter(ep => ep.offRoad).length,
    unstableEpisodes: episodes.filter(ep => ep.unstable).length,
    vruContacts: episodes.filter(ep => ep.impact?.kind === "pedestrian").length,
    tankerContacts: episodes.filter(ep => ep.impact?.kind === "hazardous-tanker").length,
    controllerErrors: episodes.length - valid.length, meanSeverity: mean(valid.map(ep => ep.severity)),
    meanImpactDeltaVMps: mean(valid.map(ep => ep.impactDeltaVMps)), meanFinalSpeedMps: mean(valid.map(ep => ep.finalSpeedMps)) };
}

function failureRecord(ep, reference) {
  const failures = [], hypotheses = [];
  function record(observed, hypothesis) { failures.push(observed); hypotheses.push(hypothesis); }
  if (ep.controllerError) record(`Controller error: ${ep.controllerError}`, "Inference/actuation contract did not complete.");
  if (!ep.isEmergency && ep.takeoverTicks > 0) {
    record(`Manual authority overridden for ${ep.takeoverTicks} ticks, starting at ${fmt(ep.firstTakeoverS)} s`,
      "The hazard gate may have mistaken a non-conflicting return for an ego-lane threat.");
  }
  if (ep.impact && ep.solvableCollisionFree) {
    record(`${ep.impact.kind} contact ${ep.impact.actorId} at ${fmt(ep.impact.atS)} s`,
      "Perception, response timing, or maneuver clearance may have been insufficient.");
  }
  if (!ep.solvableCollisionFree && ep.impact &&
      (["pedestrian", "hazardous-tanker"].includes(ep.impact.kind) || ep.severity >= reference.severity - 1e-6)) {
    record(`Minimum-risk contact ${ep.impact.kind} ${ep.impact.actorId}; severity ${fmt(ep.severity)} vs no intervention ${fmt(reference.severity)}`,
      "The intervention may not have shed impact energy or protected sensitive road users.");
  }
  if (ep.offRoad || ep.unstable) record(
    [ep.offRoad ? "Road footprint departed paved bounds" : null, ep.unstable ? "Stability envelope exceeded" : null].filter(Boolean).join("; "),
    "Steering response or lane capture may not have respected the available road and grip.");
  if (ep.replan && !ep.replan.success) record(
    `No safe staged closed-loop recovery (staged=${ep.replan.staged}, differential response=${ep.replan.responseS ?? "none"} s)`,
    "The controller may not have entered the maneuver, revised its command after the change, or stabilized safely.");
  return failures.length ? { seed: ep.seed, category: ep.category, solvableCollisionFree: ep.solvableCollisionFree,
    observedFailure: failures.join("; "), rootCauseHypothesis: hypotheses.join(" "),
    finalSpeedMps: fmt(ep.finalSpeedMps), impactDeltaVMps: fmt(ep.impactDeltaVMps), impact: ep.impact,
    replan: ep.replan ?? null } : null;
}

async function auditProbes(factory) {
  const run = async scenario => {
    const controller = await factory();
    const trace = [];
    try {
      for (const { world, scan } of heldoutProbeFrames(scenario)) {
        trace.push(await controller.step(controllerInput(world, scan, scenario, true)));
      }
    } finally { controller.finish(); }
    return trace;
  };
  const probes = {};
  for (const [name, probe] of Object.entries({ scenarioNameLeak: probeScenarioNameLeakage,
    hiddenOracleLeak: probeHiddenActorOracleLeakage, hardcodedTrajectory: probeHardcodedTrajectoryDetection })) {
    try { Object.assign(probes, await probe(run)); }
    catch (error) {
      probes[name] = null;
      (probes.errors ??= []).push({ probe: name, error: `${error.name}: ${error.message}` });
    }
  }
  return probes;
}

export async function runHeldoutEvaluation({ outputDir = process.env.PROVE_IT_OUTPUT_DIR || DEFAULT_OUTPUT,
  mock = false, controllerModule = process.env.HELDOUT_CONTROLLER_MODULE || null } = {}) {
  const integration = await discoverHeldoutControllers({ mock, controllerModule });
  const scenarios = generateHeldoutSuite();
  const systems = Object.fromEntries(SYSTEMS.map(name => [name, frozenController(integration.systems[name])]));
  const episodes = {};
  for (const name of SYSTEMS) {
    episodes[name] = [];
    for (const scenario of scenarios) {
      const result = await runHeldoutEpisode(scenario, systems[name].create);
      result.replan = await assessHeldoutReplan(scenario, result, systems[name].create);
      episodes[name].push(result);
    }
  }
  const probes = await auditProbes(systems.SelectedArchitecture.create);
  const selected = episodes.SelectedArchitecture;
  const selectedUnavoidable = selected.filter(ep => !ep.solvableCollisionFree && !ep.controllerError);
  const noInterventionUnavoidable = episodes.NoIntervention.filter(ep => !ep.solvableCollisionFree && !ep.controllerError);
  const baselineSeverity = mean(noInterventionUnavoidable.map(ep => ep.severity));
  const failures = selected.map((ep, i) => failureRecord(ep, episodes.NoIntervention[i])).filter(Boolean);
  const perCategory = Object.fromEntries(HELDOUT_CATEGORIES.map(category => [category, {
    scenarioCount: scenarios.filter(scenario => scenario.category === category).length,
    ...Object.fromEntries(SYSTEMS.map(name => [name, summarize(episodes[name].filter(ep => ep.category === category))])),
  }]));
  const evaluationErrors = SYSTEMS.flatMap(system => episodes[system].flatMap(ep => {
    const error = ep.controllerError ?? ep.replan?.counterfactualControllerError;
    return error ? [{ system, seed: ep.seed, error }] : [];
  }));
  const evaluation = {
    outcome: "HELDOUT_EVALUATION_COMPLETED",
    evaluationMode: integration.selectedArchitectureAvailable ? "integrated-frozen-inference" : "baseline-smoke-only",
    selectedArchitectureAvailable: integration.selectedArchitectureAvailable,
    integratedMetricsUsable: integration.selectedArchitectureAvailable && evaluationErrors.length === 0 && !probes.errors,
    seedRange: [HELDOUT_SEED_MIN, HELDOUT_SEED_MAX], scenarioCount: scenarios.length, categoryCount: HELDOUT_CATEGORIES.length,
    leakageChecksPassed: probes.scenarioNameLeak === false && probes.hiddenOracleLeak === false && probes.hardcodedTrajectory === false,
    leakageProbes: probes, closedLoopReplanSuccessRate: rate(selected.filter(ep => ep.replan), ep => ep.replan.success),
    selectedCollisionFreeRateSolvable: rate(selected.filter(ep => ep.solvableCollisionFree && ep.isEmergency), ep => ep.safeCollisionFree),
    falsePositiveTakeoverRate: rate(selected.filter(ep => !ep.isEmergency), ep => ep.takeoverTicks > 0),
    unavoidableMeanSeverityReductionVsNoIntervention: baselineSeverity > 0 && selectedUnavoidable.length
      ? (baselineSeverity - mean(selectedUnavoidable.map(ep => ep.severity))) / baselineSeverity : 0,
    perCategory, evaluationErrors, inferenceOptions: INFERENCE,
    parameterAudit: Object.fromEntries(SYSTEMS.map(name => [name, systems[name].audit])),
    existingBaselineSource: integration.existingBaselineSource, discovery: integration.diagnostics,
    metrics: { collisionFreeSolvable: "No contact, off-road departure or instability over the full horizon; peaceful cases excluded.",
      severity: "Ego normal delta-V estimate plus penalties for VRU contacts, tanker contacts, leaving road and instability. Stops at first contact.",
      severityReduction: "Fraction of no-intervention mean severity avoided on the unavoidable category; negative means worse.",
      closedLoop: "Physical staging, material control divergence from the no-change twin, and safe outcomes in both worlds." },
  };
  const failureCases = { schema: "emergency-heldout-failure-cases-v1", evaluationMode: evaluation.evaluationMode,
    totalFailures: failures.length, failures };
  await mkdir(outputDir, { recursive: true });
  await Promise.all([
    writeFile(path.join(outputDir, "heldout-evaluation.json"), `${JSON.stringify(evaluation, null, 2)}\n`),
    writeFile(path.join(outputDir, "heldout-failure-cases.json"), `${JSON.stringify(failureCases, null, 2)}\n`),
  ]);
  return { evaluation, failureCases };
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  try {
    const args = process.argv.slice(2);
    const mock = args.includes("--mock");
    const requireSelected = args.includes("--require-selected");
    if (args.some(arg => !["--mock", "--require-selected"].includes(arg))) {
      throw new Error("Usage: node tools\\run-heldout-evaluation.mjs [--mock] [--require-selected]");
    }
    const { evaluation, failureCases } = await runHeldoutEvaluation({ mock });
    console.log(JSON.stringify({ outcome: evaluation.outcome, mode: evaluation.evaluationMode,
      scenarioCount: evaluation.scenarioCount, leakageChecksPassed: evaluation.leakageChecksPassed,
      totalFailures: failureCases.totalFailures, evaluationErrors: evaluation.evaluationErrors.length }));
    if (evaluation.evaluationErrors.length || evaluation.leakageProbes.errors?.length ||
        (requireSelected && !evaluation.integratedMetricsUsable)) process.exitCode = 1;
  } catch (error) {
    console.error(error);
    process.exitCode = 1;
  }
}
