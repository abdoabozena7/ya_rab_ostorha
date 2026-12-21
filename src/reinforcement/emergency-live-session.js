import { angleDelta } from "../core/geometry.js";
import {
  AL_WARRAQ_SCENARIO_META,
  EMERGENCY_SURVIVE_SCENARIO_CATALOG,
  EMERGENCY_SURVIVE_SCENARIO_IDS,
  evaluateEmergencyEpisodeOutcome,
  getActiveEmergencyScenarioRun,
  getEmergencyScenarioHumanCommand,
  isEmergencyEventActor,
  isEmergencyScenarioId,
  notifyEmergencyDriverAlerted,
  releaseEmergencyScenarioActors,
  sampleLiveWorldRangeSensor,
  stageEmergencyScenarioInCity,
  stepEmergencyScenarioActors,
} from "../core/emergency-scenario-library.js";
import {
  BENCHMARK_SYSTEM_IDS,
  EMERGENCY_INTELLIGENCE_VERSION,
  INTERVENTION_STATES,
} from "./emergency-contracts.js";
import {
  createIntegratedEmergencyController,
  getDefaultEmergencyModels,
  setDefaultEmergencyModels,
} from "./emergency-integrated-controller.js";
import { PF_SYSTEM_IDS } from "./parallel-futures-contracts.js";

export {
  AL_WARRAQ_SCENARIO_META,
  BENCHMARK_SYSTEM_IDS,
  EMERGENCY_INTELLIGENCE_VERSION,
  EMERGENCY_SURVIVE_SCENARIO_CATALOG,
  EMERGENCY_SURVIVE_SCENARIO_IDS,
  INTERVENTION_STATES,
  PF_SYSTEM_IDS,
  getDefaultEmergencyModels,
  isEmergencyScenarioId,
  setDefaultEmergencyModels,
};

export const SYSTEM_DISPLAY_LABELS = Object.freeze({
  "parallel-futures-v1": "Parallel Futures · Adaptive Counterfactual Search + Safety",
  "parallel-futures-fixed": "Parallel Futures · Fixed 15 Futures (comparison)",
  "parallel-futures-no-learning": "Parallel Futures · Search Without Learning (ablation)",
  "selected-multistep-decision-model": "Selected · Multi-Step AI + Safety",
  "no-intervention": "Baseline 1 · No Intervention",
  "reactive-aeb": "Baseline 2 · Reactive AEB",
  "reactive-steer-brake": "Baseline 3 · Steer + Brake Reflex",
  "existing-yarab-baseline": "Baseline 4 · Existing Ya Rab v1",
  "temporal-model-free-rl": "Baseline 5 · Temporal RL (Model-Free)",
});

/** Live scenario sessions default to Parallel Futures; every benchmark system remains selectable. */
export const LIVE_DEFAULT_EMERGENCY_SYSTEM_ID = "parallel-futures-v1";
const LIVE_SYSTEM_IDS = Object.freeze([...BENCHMARK_SYSTEM_IDS, ...PF_SYSTEM_IDS]);

const worldSessions = new WeakMap();

const DEVELOPING_STATES = new Set(["EMERGING_HAZARD", "CRITICAL_HAZARD"]);
const ACTIVE_EMERGENCY_STATES = new Set(["EMERGING_HAZARD", "CRITICAL_HAZARD", "AUTONOMOUS_INTERVENTION", "ACTIVE_RECOVERY", "STABILIZATION", "SAFE_HANDOVER"]);
const EMERGENCY_CALM_RESET_TICKS = 120;
// Emergency ids stay unique across live sessions: every scenario launch creates a new session, while the
// presentation director keeps per-emergency state (one long cinematic each) for the page lifetime.
let liveEmergencyIdSerial = 0;
const nextLiveEmergencyId = () => `emg-${++liveEmergencyIdSerial}`;

function createPfLiveState() {
  return { emergencySerial: 0, emergencyId: null, calmTicks: 0, majorEvents: [], majorSerial: 0, predictionChecks: [], openCheck: null, eventsInEmergency: 0 };
}

/** Cheap per-tick probe: increments whenever a new major Parallel Futures decision was committed. */
export function getLiveParallelFuturesMajorSerial(world) {
  const session = world ? worldSessions.get(world) : null;
  return session?.pf?.majorSerial ?? 0;
}

/**
 * Track one live tick of Parallel Futures telemetry: emergency episodes (a new one after 2 s of calm),
 * committed major decisions (first one per emergency presented as a long cinematic, later ones short) and
 * predicted-versus-actual checks of each major decision's selected future.
 */
function trackParallelFuturesTick(world, session, stepOut) {
  if (!session.controller?.isParallelFutures?.()) return;
  const pf = (session.pf ??= createPfLiveState());
  const tick = world.tick ?? 0;
  const state = stepOut?.fsmState ?? "MANUAL_DRIVING";
  if (ACTIVE_EMERGENCY_STATES.has(state)) {
    if (!pf.emergencyId || pf.calmTicks >= EMERGENCY_CALM_RESET_TICKS) {
      pf.emergencySerial++;
      pf.emergencyId = nextLiveEmergencyId();
      pf.eventsInEmergency = 0;
    }
    pf.calmTicks = 0;
  } else if (pf.emergencyId) {
    pf.calmTicks++;
  }
  const commit = stepOut?.parallelFutures?.commit ?? null;
  if (commit?.major) {
    const feed = session.controller.getParallelFuturesFeed();
    const trace = feed.traces.find((t) => t.traceId === commit.traceId) ?? null;
    if (trace) {
      if (!pf.emergencyId) {
        pf.emergencySerial++;
        pf.emergencyId = nextLiveEmergencyId();
        pf.eventsInEmergency = 0;
      }
      const kind = pf.eventsInEmergency === 0 ? "long" : "short";
      pf.eventsInEmergency++;
      pf.majorEvents.push({ traceId: trace.traceId, tick: commit.tick, reason: commit.majorReason, kind, emergencyId: pf.emergencyId, trace });
      pf.majorSerial++;
      if (pf.majorEvents.length > 16) pf.majorEvents.shift();
      if (pf.openCheck) closePredictionCheck(pf);
      const sel = trace.candidates.find((c) => c.id === trace.selectedId);
      if (sel?.predictedEgo?.length) {
        pf.openCheck = { traceId: trace.traceId, tick: commit.tick, predicted: sel.predictedEgo, actual: [] };
      }
    }
  }
  const p = world.player;
  if (pf.openCheck && p) {
    const t = (tick - pf.openCheck.tick) / 60;
    pf.openCheck.actual.push({ t, x: p.x, z: p.z });
    if (t >= pf.openCheck.predicted[pf.openCheck.predicted.length - 1].t) closePredictionCheck(pf);
  }
}

function closePredictionCheck(pf) {
  const chk = pf.openCheck;
  pf.openCheck = null;
  if (!chk || chk.actual.length < 2) return;
  let sum = 0;
  let n = 0;
  let last = null;
  for (const pr of chk.predicted) {
    const a = chk.actual.reduce((best, q) => (Math.abs(q.t - pr.t) < Math.abs(best.t - pr.t) ? q : best), chk.actual[0]);
    if (Math.abs(a.t - pr.t) > 0.05) continue;
    const d = Math.hypot(a.x - pr.x, a.z - pr.z);
    sum += d;
    n++;
    last = d;
  }
  if (!n) return;
  pf.predictionChecks.push({ traceId: chk.traceId, matchedPoints: n, egoAdeM: Number((sum / n).toFixed(3)), egoFdeM: Number(last.toFixed(3)), horizonCoveredS: Number(chk.actual[chk.actual.length - 1].t.toFixed(2)) });
  if (pf.predictionChecks.length > 20) pf.predictionChecks.shift();
}

/**
 * Feed for the Parallel Futures presentation director (one snapshot per rendered frame). Traces are the
 * engine's own records; the presentation never creates futures.
 */
export function getLiveParallelFuturesFeed(world) {
  const session = worldSessions.get(world);
  if (!session || !session.controller?.isParallelFutures?.()) return null;
  const out = session.lastStepOut;
  const feed = session.controller.getParallelFuturesFeed();
  const pf = session.pf ?? createPfLiveState();
  const hz = out?.estimatedWorldState?.hazards ?? null;
  const hazardLevel = hz ? Math.max(hz.criticalHazardScore ?? 0, 0.8 * (hz.emergingHazardScore ?? 0)) : 0;
  return {
    active: Boolean(session.active),
    systemId: session.systemId,
    emergencyId: pf.emergencyId,
    tick: world.tick ?? 0,
    fsmState: out?.fsmState ?? "MANUAL_DRIVING",
    authority: out?.authority ?? 0,
    hazardLevel,
    developing: DEVELOPING_STATES.has(out?.fsmState) || hazardLevel >= 0.35,
    latestTrace: feed.lastTrace,
    majorEvents: pf.majorEvents.slice(),
    commits: feed.commits.slice(-24),
    executions: feed.executions.slice(-180),
    predictionChecks: pf.predictionChecks.slice(),
    traceCount: feed.traceSerial,
  };
}

function hasActiveLiveCameraAlert(world) {
  const vs = world?.visualState;
  const vd = world?.visualDecision;
  if (vs && vs.available !== false && Array.isArray(vs.tracks) && vs.tracks.length > 0) return true;
  if (vd && Array.isArray(vd.tracks) && vd.tracks.length > 0) return true;
  if (vd && Array.isArray(vd.detections) && vd.detections.length > 0) return true;
  if (vd && vd.brake === true && typeof vd.reason === "string" && (vd.ageMs ?? 9999) <= 450) return true;
  return false;
}

export function getLiveEmergencySession(world) {
  return world ? (worldSessions.get(world) ?? null) : null;
}

export function stopLiveEmergencyScenario(world) {
  if (!world) return false;
  const session = worldSessions.get(world);
  const activeRun = getActiveEmergencyScenarioRun(world);
  if (activeRun) {
    releaseEmergencyScenarioActors(world, activeRun);
  } else if (session?.stagedRun) {
    releaseEmergencyScenarioActors(world, session.stagedRun);
  }
  if (session) {
    session.active = false;
    session.stagedRun = null;
  }
  world.input = { targetSpeed: Math.min(world.player?.speed ?? 0, 10), steer: 0 };
  return true;
}

export function startLiveEmergencyScenario(world, options = {}) {
  if (!world || !world.player) {
    throw new Error("startLiveEmergencyScenario requires a live World with a player vehicle");
  }
  // Stop any running police pursuit or prior emergency event while keeping live City intact
  if (world.pursuit?.phase === "running") {
    world.command({ type: "street-pursuit-stop" }, false);
  }
  stopLiveEmergencyScenario(world);

  const scenarioId =
    typeof options.scenarioId === "string" && isEmergencyScenarioId(options.scenarioId)
      ? options.scenarioId
      : AL_WARRAQ_SCENARIO_META.id;
  const seed =
    typeof options.seed === "string" && options.seed.trim()
      ? options.seed.trim().slice(0, 64)
      : typeof options.seed === "number"
        ? String(options.seed)
        : `${world.config?.seed ?? "cairo-42"}:emg:1`;
  const systemId = LIVE_SYSTEM_IDS.includes(options.systemId)
    ? options.systemId
    : LIVE_DEFAULT_EMERGENCY_SYSTEM_ID;
  const initialWeaveInput = options.initialWeaveInput !== false;

  const staged = stageEmergencyScenarioInCity(world, {
    id: scenarioId,
    seed,
    initialWeaveInput,
  });
  world.player.crashed = false;
  if (world.player.vehicle) world.player.vehicle.contact = null;

  world.mode = "manual";
  const controller = createIntegratedEmergencyController({
    systemId,
    liveUiShadow: true,
    recordTrace: true,
    traceCapacity: 720,
  });

  const catalogEntry =
    EMERGENCY_SURVIVE_SCENARIO_CATALOG.find((e) => e.id === scenarioId) ??
    EMERGENCY_SURVIVE_SCENARIO_CATALOG[0];

  const session = {
    active: true,
    scenarioId,
    title: catalogEntry?.title ?? AL_WARRAQ_SCENARIO_META.title,
    titleAr: catalogEntry?.titleAr ?? AL_WARRAQ_SCENARIO_META.titleAr,
    disclaimer: catalogEntry?.disclaimer ?? AL_WARRAQ_SCENARIO_META.disclaimer,
    seed,
    systemId,
    initialWeaveInput,
    stagedRun: staged?.run ?? getActiveEmergencyScenarioRun(world),
    roadHeading: Number.isFinite(staged?.barriers?.frame?.heading) ? staged.barriers.frame.heading : world.player.heading ?? 0,
    pedestrianContactIds: new Set(),
    startedTick: world.tick ?? 0,
    controller,
    lastStepOut: null,
    playerManualOverrideTicks: 0,
    scrubFrameIndex: -1, // -1 means live latest frame
    replayHistory: [...(worldSessions.get(world)?.replayHistory ?? [])],
    pf: createPfLiveState(),
  };

  worldSessions.set(world, session);
  return {
    ok: true,
    scenarioId,
    title: session.title,
    titleAr: session.titleAr,
    seed,
    systemId,
    roadId: staged?.roadId ?? staged?.site?.road?.id ?? "metro-avenue",
  };
}

export function replayLiveEmergencyWithSystem(world, nextSystemId = null) {
  const prev = worldSessions.get(world);
  if (!prev) {
    return startLiveEmergencyScenario(world, {
      scenarioId: AL_WARRAQ_SCENARIO_META.id,
      systemId: nextSystemId ?? "selected-multistep-decision-model",
    });
  }
  const prevOutcome = evaluateEmergencyEpisodeOutcome(world);
  if (prevOutcome) {
    prev.replayHistory.push({
      systemId: prev.systemId,
      seed: prev.seed,
      scenarioId: prev.scenarioId,
      collisionFree: prevOutcome.collisionFree,
      secondaryCollision: prevOutcome.secondaryCollision,
      chainReactionTriggered: prevOutcome.chainReactionTriggered,
      severityProxy: Number((prevOutcome.severityProxy ?? 0).toFixed(1)),
    });
    if (prev.replayHistory.length > 12) prev.replayHistory.shift();
  }
  return startLiveEmergencyScenario(world, {
    scenarioId: prev.scenarioId,
    seed: prev.seed,
    systemId: nextSystemId ?? prev.systemId,
    initialWeaveInput: prev.initialWeaveInput,
  });
}

/**
 * Read-only count of ego contacts with City pedestrians outside the scenario script (for example the
 * "+20 Pedestrians Ahead" crowd). Scripted scenario pedestrians are already scored by the episode outcome.
 */
function trackLivePedestrianContacts(world, session) {
  const ego = world.player;
  const halfLen = (ego.length ?? 4.5) / 2;
  const halfWidth = (ego.width ?? 1.8) / 2;
  const s = Math.sin(ego.heading ?? 0);
  const c = Math.cos(ego.heading ?? 0);
  const actors = world.actors ?? [];
  for (let i = 0; i < actors.length; i++) {
    const a = actors[i];
    if (a.type !== "pedestrian") continue;
    const dx = a.x - ego.x;
    const dz = a.z - ego.z;
    if (Math.abs(dx) > 6 || Math.abs(dz) > 6 || session.pedestrianContactIds.has(a.id)) continue;
    const fwd = Math.abs(dx * s + dz * c) - halfLen;
    const lat = Math.abs(dx * c - dz * s) - halfWidth;
    const gap = Math.hypot(Math.max(0, fwd), Math.max(0, lat)) - (a.radius ?? 0.35);
    if (gap <= 0 && !isEmergencyEventActor(world, a)) session.pedestrianContactIds.add(a.id);
  }
}

/**
 * Steps active live emergency actors and applies the 8-state Human-Driving Emergency Intervention
 * controller inside World.step(). Non-intrusive when no emergency session or co-pilot is configured.
 */
export function stepLiveWorldEmergencySession(world, player, manualCommand) {
  const session = worldSessions.get(world);
  if (session?.active) {
    trackLivePedestrianContacts(world, session);
    sampleLiveWorldRangeSensor(world, session);
    const stepOut = session.controller.step(world, manualCommand);
    session.lastStepOut = stepOut;
    trackParallelFuturesTick(world, session, stepOut);
    if (stepOut.fsmState === "STABILIZATION" || stepOut.fsmState === "SAFE_HANDOVER") {
      notifyEmergencyDriverAlerted(world);
    }

    const outCmd = stepOut.appliedCommand ?? manualCommand;
    return {
      ...manualCommand,
      steer: outCmd.steer ?? manualCommand.steer ?? 0,
      targetSpeed: outCmd.targetSpeed ?? manualCommand.targetSpeed ?? player.speed ?? 0,
      maxSpeed: Math.max(player.maxSpeed ?? 22, outCmd.targetSpeed ?? 0),
      ...(outCmd.decelerationMps2 !== undefined
        ? { decelerationMps2: outCmd.decelerationMps2 }
        : {}),
      ...(outCmd.coasting ? { coasting: true } : {}),
      reason: stepOut.takeover
        ? `emergency-${(stepOut.fsmState ?? "active").toLowerCase()}`
        : manualCommand.reason ?? "manual-drive",
      blockedBy: null,
    };
  }

  // Optional passive ambient monitoring when emergencyIntelligenceProfile is enabled on normal City manual drive
  if (world.config?.emergencyIntelligenceProfile === EMERGENCY_INTELLIGENCE_VERSION) {
    let passive = worldSessions.get(world);
    if (!passive) {
      // Evaluation harnesses may opt a World into another passive system; the default stays the selected model.
      const passiveSystemId = LIVE_SYSTEM_IDS.includes(world.config?.emergencyPassiveSystemId)
        ? world.config.emergencyPassiveSystemId
        : "selected-multistep-decision-model";
      passive = {
        active: false,
        scenarioId: null,
        title: "Ambient City Manual Protection",
        titleAr: "حماية القيادة اليدوية الذكية",
        disclaimer: AL_WARRAQ_SCENARIO_META.disclaimer,
        seed: world.config?.seed ?? "cairo-42",
        systemId: passiveSystemId,
        initialWeaveInput: false,
        stagedRun: null,
        startedTick: world.tick ?? 0,
        controller: createIntegratedEmergencyController({
          systemId: passiveSystemId,
          liveUiShadow: false,
          recordTrace: false,
          passiveMonitoringMode: true,
          traceCapacity: 64,
        }),
        lastStepOut: null,
        playerManualOverrideTicks: 0,
        scrubFrameIndex: -1,
        replayHistory: [],
      };
      worldSessions.set(world, passive);
    }
    if ((player.speed ?? 0) >= 3.5 || passive.lastStepOut?.takeover) {
      const tick = world.tick ?? 0;
      const lastScanTick = passive.lastSensorTick ?? -999;
      const prevOut = passive.lastStepOut;
      if (
        !prevOut?.takeover &&
        prevOut?.fsmState === "MANUAL_DRIVING" &&
        (prevOut.authority ?? 0) === 0 &&
        tick > lastScanTick &&
        tick - lastScanTick < 6 &&
        !prevOut.estimatedWorldState?.sensorHealth?.dropoutActive &&
        (prevOut.estimatedWorldState?.sensorHealth?.scanAgeS ?? 99) < 0.12
      ) {
        const hz = prevOut.estimatedWorldState?.hazards;
        if (
          hz &&
          (hz.frontTtcS ?? 6) >= 3.6 &&
          (hz.rearTtcS ?? 6) >= 2.8 &&
          !hz.cutInThreat &&
          !hz.vruInPath &&
          (hz.criticalHazardScore ?? 0) < 0.15 &&
          (hz.emergingHazardScore ?? 0) < 0.16 &&
          !hz.centerBlocked &&
          Math.min(prevOut.estimatedWorldState?.road?.leftMarginM ?? 0, prevOut.estimatedWorldState?.road?.rightMarginM ?? 0) >= 1.35 &&
          Math.hypot((player.x ?? 0) - (passive.lastCalmX ?? player.x ?? 0), (player.z ?? 0) - (passive.lastCalmZ ?? player.z ?? 0)) <=
            Math.max(2.0, Math.abs(passive.lastCalmSpeed ?? player.speed ?? 0) * 6 * (1 / 60) * 1.35) &&
          Math.abs(angleDelta(player.heading ?? 0, passive.lastCalmHeading ?? player.heading ?? 0)) < 0.035 &&
          Math.abs((player.speed ?? 0) - (passive.lastCalmSpeed ?? player.speed ?? 0)) <= 1.4 &&
          !hasActiveLiveCameraAlert(world) &&
          Math.abs((manualCommand.steer ?? 0) - (passive.lastCalmSteer ?? 0)) <= 0.05 &&
          (manualCommand.brake ?? 0) <= 0.08
        ) {
          return manualCommand;
        }
      }
      sampleLiveWorldRangeSensor(world, passive);
      const stepOut = passive.controller.step(world, manualCommand);
      passive.lastStepOut = stepOut;
      trackParallelFuturesTick(world, passive, stepOut);
      passive.lastCalmSteer = manualCommand.steer ?? 0;
      passive.lastCalmX = player.x ?? 0;
      passive.lastCalmZ = player.z ?? 0;
      passive.lastCalmHeading = player.heading ?? 0;
      passive.lastCalmSpeed = player.speed ?? 0;
      if (stepOut.takeover && stepOut.appliedCommand) {
        const outCmd = stepOut.appliedCommand;
        return {
          ...manualCommand,
          steer: outCmd.steer ?? manualCommand.steer ?? 0,
          targetSpeed: outCmd.targetSpeed ?? manualCommand.targetSpeed ?? player.speed ?? 0,
          maxSpeed: Math.max(player.maxSpeed ?? 22, outCmd.targetSpeed ?? 0),
          ...(outCmd.decelerationMps2 !== undefined
            ? { decelerationMps2: outCmd.decelerationMps2 }
            : {}),
          ...(outCmd.coasting ? { coasting: true } : {}),
          reason: `emergency-${(stepOut.fsmState ?? "active").toLowerCase()}`,
          blockedBy: null,
        };
      }
    }
  }

  return manualCommand;
}

let _prewarmDoneBasic = false;
let _prewarmDoneModels = false;

/**
 * Lightweight startup JIT pre-warmer: executes 2 tiny synthetic ticks so V8 compiles the
 * Kalman estimator, 8-state FSM, vehicle plant integrator, and multi-step rollout/neural paths
 * once at boot instead of freezing the first manual drive or emergency frame.
 */
export function prewarmEmergencyController(options = {}) {
  const { temporalPolicy: defPpo, residualWorldModel: defWm } = getDefaultEmergencyModels();
  const hasModels = Boolean((options?.temporalPolicy ?? defPpo) && (options?.residualWorldModel ?? defWm));
  if (!options?.force && ((hasModels && _prewarmDoneModels) || (!hasModels && _prewarmDoneBasic))) {
    return { ok: true, cached: true, elapsedMs: 0 };
  }
  const t0 = typeof performance !== "undefined" ? performance.now() : Date.now();
  const rays0 = Array.from({ length: 72 }, (_, i) => ({
    rangeM: i === 0 ? 18.0 : i === 36 ? 14.0 : 48,
    kind: i === 0 || i === 36 ? "civilian" : "none",
  }));
  const rays6 = Array.from({ length: 72 }, (_, i) => ({
    rangeM: i === 0 ? 16.6 : i === 36 ? 13.6 : 48,
    kind: i === 0 || i === 36 ? "civilian" : "none",
  }));
  const longBeams = [-1.55, -1.03, -0.52, 0, 0.52, 1.03, 1.55].map((off) => ({
    offsetRightM: off,
    rangeM: Math.abs(off) <= 0.6 ? 18.0 : 104,
    forwardM: Math.abs(off) <= 0.6 ? 18.0 : 104,
    kind: Math.abs(off) <= 0.6 ? "civilian" : "none",
  }));
  const road = { id: "prewarm-avenue", axis: "z", fixed: 0, min: -120, max: 240, width: 14, laneOffsetM: 3.5 };
  const player = {
    id: "player",
    type: "vehicle",
    x: 0,
    z: 0,
    heading: 0,
    speed: 18,
    steer: 0,
    width: 1.85,
    length: 4.2,
    maxSpeed: 26,
    spec: {
      wheelbase: 2.65,
      maxSteer: 0.56,
      steerRate: 0.9,
      acceleration: 4.2,
      braking: 7.5,
      reverseSpeed: 4,
      tireGripMps2: 8.2,
      massKg: 1850,
      realisticDynamics: true,
      cityIntegrity: "city-integrity-v1",
    },
  };
  const synthWorld = {
    tick: 0,
    mode: "manual",
    player,
    drivingRoads: [road],
    district: { drivingRoads: [road] },
    statics: [],
    input: { steer: 0, targetSpeed: 18 },
    sensorScan: {
      tick: 0,
      rangeM: 48,
      rays: rays0,
      tracks: [
        {
          trackId: 1,
          kind: "civilian",
          rightM: 0,
          forwardM: 18.0,
          ageS: 0,
          motionKnown: true,
          observedXM: 0,
          observedZM: 18.0,
          estimatedXMps: 0,
          estimatedZMps: 4.0,
        },
      ],
      longRangeForward: { maxRangeM: 104, beams: longBeams },
    },
  };
  const ctrl = createIntegratedEmergencyController({
    systemId: "selected-multistep-decision-model",
    liveUiShadow: true,
    recordTrace: true,
    traceCapacity: 16,
    ...(options?.temporalPolicy ? { temporalPolicy: options.temporalPolicy } : {}),
    ...(options?.residualWorldModel ? { residualWorldModel: options.residualWorldModel } : {}),
  });
  for (let wTick = 0; wTick < 18; wTick++) {
    synthWorld.tick = wTick;
    player.z = wTick * 0.3;
    if (wTick % 6 === 0) {
      const fwd = Math.max(12.2, 18.0 - wTick * 0.24);
      const scanRays = wTick === 0 ? rays0 : rays6;
      scanRays[0].rangeM = fwd;
      synthWorld.sensorScan = {
        tick: wTick,
        rangeM: 48,
        rays: scanRays,
        tracks: [
          {
            trackId: 1,
            kind: "civilian",
            rightM: 0,
            forwardM: fwd,
            ageS: 0,
            motionKnown: wTick >= 6,
            observedXM: 0,
            observedZM: player.z + fwd,
            estimatedXMps: 0,
            estimatedZMps: 4.0,
          },
        ],
        longRangeForward: { maxRangeM: 104, beams: longBeams },
      };
    }
    ctrl.step(synthWorld, { steer: 0, targetSpeed: 18 });
  }
  _prewarmDoneBasic = true;
  if (hasModels) _prewarmDoneModels = true;
  const elapsedMs = Number(((typeof performance !== "undefined" ? performance.now() : Date.now()) - t0).toFixed(2));
  return { ok: true, cached: false, elapsedMs };
}

export function setLiveEmergencyTraceScrubIndex(world, frameIndex = -1) {
  const session = worldSessions.get(world);
  if (!session) return null;
  session.scrubFrameIndex = Number.isInteger(frameIndex) ? frameIndex : -1;
  return session.controller.getTraceFrame(session.scrubFrameIndex);
}

/** Cheap per-frame accessor: the running scenario id, or null when no scenario is active. */
export function getLiveEmergencyScenarioId(world) {
  const session = worldSessions.get(world);
  return session?.active ? session.scenarioId ?? null : null;
}

/** Heading of the staged avenue (0 = travelling +Z), used to orient display-only scenario lighting. */
export function getLiveEmergencyRoadHeading(world) {
  const session = worldSessions.get(world);
  return session?.active && Number.isFinite(session.roadHeading) ? session.roadHeading : null;
}

export function getLiveEmergencyDiagnostics(world) {
  const session = worldSessions.get(world);
  if (!session) return null;
  const recorder = session.controller.getTraceRecorder();
  const displayFrame = recorder.getFrame(session.scrubFrameIndex);
  const outcome = session.active ? evaluateEmergencyEpisodeOutcome(world) : null;
  const fsmSummary = session.controller.getFsmSummary?.() ?? null;
  const attribution = session.controller.getAttributionSummary?.() ?? null;

  return {
    active: session.active,
    scenarioId: session.scenarioId,
    pedestrianContacts: session.pedestrianContactIds?.size ?? 0,
    title: session.title,
    titleAr: session.titleAr,
    disclaimer: session.disclaimer,
    seed: session.seed,
    systemId: session.systemId,
    systemLabel: SYSTEM_DISPLAY_LABELS[session.systemId] ?? session.systemId,
    fsmState: displayFrame?.fsmState ?? session.lastStepOut?.fsmState ?? "MANUAL_DRIVING",
    authority: displayFrame?.authority ?? session.lastStepOut?.authority ?? 0,
    takeover: Boolean(displayFrame?.takeover ?? session.lastStepOut?.takeover),
    selectedStrategyId:
      displayFrame?.selectedStrategyId ?? session.lastStepOut?.strategyId ?? "MAINTAIN_STABLE_TRAJECTORY",
    replanCount: fsmSummary?.replanCount ?? displayFrame?.replanCount ?? 0,
    safetyOverrides: attribution?.safetyOverrideTicks ?? 0,
    traceFrameCount: recorder.frames.length,
    scrubFrameIndex: session.scrubFrameIndex,
    displayFrame,
    fsmSummary,
    attribution,
    outcome: outcome
      ? {
          done: outcome.done,
          doneReason: outcome.doneReason,
          collisionFree: outcome.collisionFree,
          egoCollisionFree: outcome.egoCollisionFree,
          secondaryCollision: outcome.secondaryCollision,
          tankerDestabilized: outcome.tankerDestabilized,
          tankerRollover: outcome.tankerRollover,
          chainReactionTriggered: outcome.chainReactionTriggered,
          severityProxy: Number((outcome.severityProxy ?? 0).toFixed(2)),
          safeRecovery: outcome.safeRecovery,
        }
      : null,
    replayHistory: [...session.replayHistory],
    parallelFutures: session.controller.isParallelFutures?.()
      ? {
          traceCount: session.controller.getParallelFuturesFeed().traceSerial,
          lastTraceId: session.controller.getParallelFuturesFeed().lastTrace?.traceId ?? null,
          majorEvents: (session.pf?.majorEvents ?? []).map((e) => ({ traceId: e.traceId, tick: e.tick, reason: e.reason, kind: e.kind, emergencyId: e.emergencyId })),
          predictionChecks: (session.pf?.predictionChecks ?? []).slice(),
        }
      : null,
  };
}

/**
 * Converts live EmergencyTemporalActorCritic GRU + feedforward activations into a frame
 * compatible with neural-network-panel.js (`emergency-gru` tab).
 */
export function buildEmergencyGruNetworkFrame(world) {
  const session = worldSessions.get(world);
  const { temporalPolicy } = getDefaultEmergencyModels();
  if (!temporalPolicy) {
    return {
      kind: "emergency-gru",
      available: false,
      mode: "standby",
      layers: [],
      edges: [],
      meta: { checkpointLabel: "Loading emergency-intervention-ppo-v1…" },
    };
  }
  const inspected = session?.controller?.inspectNeuralActivations?.() ?? null;
  if (!inspected || !Array.isArray(inspected.layers) || !inspected.layers.length) {
    return {
      kind: "emergency-gru",
      available: true,
      mode: "manual-shadow",
      layers: [
        {
          id: "obs",
          title: "4×48 Obs",
          nodes: Array.from({ length: 16 }, (_, i) => ({
            id: `in-${i}`,
            label: `F${i + 1}`,
            activation: 0.22,
            rawValue: 0,
          })),
        },
        {
          id: "gru",
          title: "32 GRU Mem",
          nodes: Array.from({ length: 16 }, (_, i) => ({
            id: `gru-${i}`,
            label: `G${i + 1}`,
            activation: 0.25,
            rawValue: 0,
          })),
        },
        {
          id: "heads",
          title: "15 Strat+V",
          nodes: Array.from({ length: 12 }, (_, i) => ({
            id: `hd-${i}`,
            label: `S${i}`,
            activation: i === 0 ? 0.8 : 0.15,
            rawValue: 0,
          })),
        },
      ],
      edges: [],
      meta: {
        inputCount: 192,
        hiddenCount: 96,
        gruCount: 32,
        strategyCount: 15,
        updates: temporalPolicy.updates,
        selectedStrategy: session?.lastStepOut?.strategyId ?? "STANDBY",
      },
    };
  }

  const toUiNode = (n, idx) => ({
    id: n.id ?? `n-${idx}`,
    label: String(n.label ?? `N${idx}`).slice(0, 14),
    activation: Math.min(1, Math.max(0.05, Math.abs(n.value ?? 0))),
    rawValue: n.value ?? 0,
  });

  const colGroups = [
    { id: "input", title: "192 Temporal", limit: 16, layerIds: ["centered-history", "observation-history"] },
    { id: "trunk", title: "96→64 Tanh", limit: 16, layerIds: ["projection", "encoding", "memory-proposal"] },
    {
      id: "gru",
      title: "32 GRU Cell",
      limit: 16,
      layerIds: ["memory", "update-gate", "reset-gate", "reset-memory", "previous-memory"],
    },
    { id: "output", title: "15 Strat+Risk", limit: 15, layerIds: ["strategy", "risk", "trim", "value"] },
  ];

  const rawNodeById = new Map();
  const colOfNodeId = new Map();
  const poolByCol = [[], [], [], []];
  for (const l of inspected.layers ?? []) {
    const colIdx = colGroups.findIndex((g) => g.layerIds.includes(l.id));
    if (colIdx < 0) continue;
    for (const n of l.nodes ?? []) {
      rawNodeById.set(n.id, n);
      colOfNodeId.set(n.id, colIdx);
      poolByCol[colIdx].push(n);
    }
  }

  const candidateEdges = inspected.stageEdges?.length ? inspected.stageEdges : (inspected.topEdges ?? []);
  const interEdges = candidateEdges.filter((te) => {
    const cFrom = colOfNodeId.get(te.from);
    const cTo = colOfNodeId.get(te.to);
    return cFrom !== undefined && cTo !== undefined && cFrom < cTo && Number.isFinite(te.flux) && Math.abs(te.flux) > 0;
  });

  const selectedIdsByCol = [new Set(), new Set(), new Set(), new Set()];
  for (const te of interEdges) {
    const cFrom = colOfNodeId.get(te.from);
    const cTo = colOfNodeId.get(te.to);
    if (
      selectedIdsByCol[cFrom].size < colGroups[cFrom].limit &&
      selectedIdsByCol[cTo].size < colGroups[cTo].limit
    ) {
      selectedIdsByCol[cFrom].add(te.from);
      selectedIdsByCol[cTo].add(te.to);
    }
  }

  const uiLayers = colGroups.map((g, colIdx) => {
    const chosen = [...selectedIdsByCol[colIdx]].map((id) => rawNodeById.get(id)).filter(Boolean);
    if (chosen.length < g.limit) {
      const sortedPool = [...poolByCol[colIdx]].sort((a, b) => Math.abs(b.value ?? 0) - Math.abs(a.value ?? 0));
      for (const cand of sortedPool) {
        if (chosen.length >= g.limit) break;
        if (!selectedIdsByCol[colIdx].has(cand.id)) {
          selectedIdsByCol[colIdx].add(cand.id);
          chosen.push(cand);
        }
      }
    }
    return {
      id: g.id,
      title: g.title,
      nodes: chosen.map(toUiNode),
    };
  });

  const nodePosById = new Map();
  for (let l = 0; l < uiLayers.length; l++) {
    const nodesArr = uiLayers[l].nodes;
    for (let i = 0; i < nodesArr.length; i++) {
      nodePosById.set(nodesArr[i].id, { layer: l, index: i });
    }
  }

  const edges = [];
  for (const te of interEdges) {
    const fromPos = nodePosById.get(te.from);
    const toPos = nodePosById.get(te.to);
    if (!fromPos || !toPos || fromPos.layer >= toPos.layer) continue;
    edges.push({
      fromLayer: fromPos.layer,
      fromIndex: fromPos.index,
      toLayer: toPos.layer,
      toIndex: toPos.index,
      weight: te.weight,
      flux: te.flux,
    });
  }

  return {
    kind: "emergency-gru",
    available: true,
    mode: session?.lastStepOut?.takeover ? "active-control" : "manual-shadow",
    layers: uiLayers,
    edges,
    meta: {
      inputCount: 192,
      hiddenCount: 96,
      gruCount: 32,
      strategyCount: 15,
      updates: temporalPolicy.updates,
      transitions: temporalPolicy.transitions,
      selectedStrategy: session?.lastStepOut?.strategyId ?? "MONITORING",
      fsmState: session?.lastStepOut?.fsmState ?? "MANUAL_DRIVING",
    },
  };
}
