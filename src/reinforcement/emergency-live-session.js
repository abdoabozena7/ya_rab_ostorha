import {
  AL_WARRAQ_SCENARIO_META,
  EMERGENCY_SURVIVE_SCENARIO_CATALOG,
  EMERGENCY_SURVIVE_SCENARIO_IDS,
  evaluateEmergencyEpisodeOutcome,
  getActiveEmergencyScenarioRun,
  getEmergencyScenarioHumanCommand,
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

export {
  AL_WARRAQ_SCENARIO_META,
  BENCHMARK_SYSTEM_IDS,
  EMERGENCY_INTELLIGENCE_VERSION,
  EMERGENCY_SURVIVE_SCENARIO_CATALOG,
  EMERGENCY_SURVIVE_SCENARIO_IDS,
  INTERVENTION_STATES,
  getDefaultEmergencyModels,
  isEmergencyScenarioId,
  setDefaultEmergencyModels,
};

export const SYSTEM_DISPLAY_LABELS = Object.freeze({
  "selected-multistep-decision-model": "Selected · Multi-Step AI + Safety",
  "no-intervention": "Baseline 1 · No Intervention",
  "reactive-aeb": "Baseline 2 · Reactive AEB",
  "reactive-steer-brake": "Baseline 3 · Steer + Brake Reflex",
  "existing-yarab-baseline": "Baseline 4 · Existing Ya Rab v1",
  "temporal-model-free-rl": "Baseline 5 · Temporal RL (Model-Free)",
});

const worldSessions = new WeakMap();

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
  const systemId = BENCHMARK_SYSTEM_IDS.includes(options.systemId)
    ? options.systemId
    : "selected-multistep-decision-model";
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
    startedTick: world.tick ?? 0,
    controller,
    lastStepOut: null,
    playerManualOverrideTicks: 0,
    scrubFrameIndex: -1, // -1 means live latest frame
    replayHistory: [...(worldSessions.get(world)?.replayHistory ?? [])],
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
 * Steps active live emergency actors and applies the 8-state Human-Driving Emergency Intervention
 * controller inside World.step(). Non-intrusive when no emergency session or co-pilot is configured.
 */
export function stepLiveWorldEmergencySession(world, player, manualCommand) {
  const session = worldSessions.get(world);
  if (session?.active) {
    sampleLiveWorldRangeSensor(world, session);
    const stepOut = session.controller.step(world, manualCommand);
    session.lastStepOut = stepOut;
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
      passive = {
        active: false,
        scenarioId: null,
        title: "Ambient City Manual Protection",
        titleAr: "حماية القيادة اليدوية الذكية",
        disclaimer: AL_WARRAQ_SCENARIO_META.disclaimer,
        seed: world.config?.seed ?? "cairo-42",
        systemId: "selected-multistep-decision-model",
        initialWeaveInput: false,
        stagedRun: null,
        startedTick: world.tick ?? 0,
        controller: createIntegratedEmergencyController({
          systemId: "selected-multistep-decision-model",
          liveUiShadow: true,
          recordTrace: true,
          traceCapacity: 360,
        }),
        lastStepOut: null,
        playerManualOverrideTicks: 0,
        scrubFrameIndex: -1,
        replayHistory: [],
      };
      worldSessions.set(world, passive);
    }
    if ((player.speed ?? 0) >= 3.5 || passive.lastStepOut?.takeover) {
      sampleLiveWorldRangeSensor(world, passive);
      const stepOut = passive.controller.step(world, manualCommand);
      passive.lastStepOut = stepOut;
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

export function setLiveEmergencyTraceScrubIndex(world, frameIndex = -1) {
  const session = worldSessions.get(world);
  if (!session) return null;
  session.scrubFrameIndex = Number.isInteger(frameIndex) ? frameIndex : -1;
  return session.controller.getTraceFrame(session.scrubFrameIndex);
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
