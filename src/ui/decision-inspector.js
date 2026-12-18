import { distance } from "../core/geometry.js";
import {
  policyAction,
  policyObservation,
  SPEED_ACTIONS,
} from "../reinforcement/policy.js";
import { evaluateDecisionCounterfactuals } from "../reinforcement/decision-arena.js";
import {
  DECISION_SEED_SPLITS,
  TacticalDecisionEnsemble,
  auditDecisionPolicy,
} from "../reinforcement/tactical-decision-model.js";
import {
  getSequentialCoPilotDiagnostics,
  stageLiveHighwayWeaveDilemma,
} from "../reinforcement/sequential-copilot.js";
import {
  getLiveEmergencyDiagnostics,
  getLiveParallelFuturesFeed,
  setLiveEmergencyTraceScrubIndex,
} from "../reinforcement/emergency-live-session.js";
import { maneuverNames } from "./parallel-futures-hud.js";

const $ = (id) => document.getElementById(id);
const readable = value => typeof value === "string" ? value.replace(/[-_]/g, " ").toLowerCase() : null;
const noReport = "None reported";
const differs = (a, b) => ["steer", "throttle", "brake", "gear", "nitro"]
  .some(field => (a[field] ?? 0) !== (b[field] ?? 0));

function frozenControl(driver) {
  if (driver.status === "fault")
    return { controller: "Safety hold", decision: "PPO stopped", intervention: "Controller fault brake" };
  if (driver.status === "waiting-for-scan")
    return { controller: "Safety hold", decision: "PPO waiting for a fresh scan", intervention: "Stale scan brake" };
  if (driver.status !== "active") return null;
  if (!driver.policy)
    return { controller: "PPO unavailable", decision: "No loaded PPO checkpoint for this run" };
  const { lastDecision: latest } = driver;
  if (latest?.source !== "policy" || latest.status !== "active" || !latest.requested || !latest.submitted)
    return { controller: "Frozen PPO · awaiting decision", decision: "Awaiting current PPO decision" };

  const { requested, submitted, planner, shieldReason, cameraBrake } = latest;
  const guard = shieldReason ? `Dispatch guard report: ${readable(shieldReason)}` : null;
  const camera = cameraBrake ? `Camera brake: ${readable(cameraBrake.reason) ?? "crossing forecast"}` : null;
  const nitro = planner?.nitroSuppressedByPedestrian && (requested.nitro ?? 0) > (submitted.nitro ?? 0)
    ? "Pedestrian nitro hold" : null;
  const rawMode = planner?.decisionMode ?? planner?.tacticalMode ?? null;
  const modeText = readable(rawMode);
  const hazardText = readable(planner?.recognizedHazard ?? driver.recognizedHazard);
  const reasonText = readable(planner?.reason ?? planner?.maneuver);
  const cvForecastCount = Number.isFinite(planner?.cvForecastCount)
    ? planner.cvForecastCount
    : Number.isFinite(planner?.cameraForecast?.zones)
      ? planner.cameraForecast.zones
      : 0;
  return {
    controller: "Frozen PPO",
    decision: differs(requested, submitted) ? "PPO request modified before submission" : "PPO request submitted unchanged",
    planner: planner ? [
      planner.controller === "hybrid-escape-v1" || (planner.controller === "pako-smart-escape-v3" && Boolean(rawMode))
        ? "Hybrid RL+Search+Decision"
        : planner.controller === "pako-smart-escape-v3"
          ? "Smart escape"
          : "Pursuit planner",
      hazardText && hazardText !== modeText && hazardText !== reasonText ? hazardText : null,
      modeText && modeText !== reasonText ? modeText : null,
      reasonText,
      cvForecastCount > 0 ? `${cvForecastCount} cv forecasts` : null,
      planner.action && differs(requested, planner.action) ? "proposed change" : null,
      planner.guardReason && planner.guardReason !== shieldReason
        ? `Proposal guard: ${readable(planner.guardReason)}` : null,
    ].filter(Boolean).join(" · ") : null,
    intervention: [guard, camera, nitro].filter(Boolean).join(" · ") || null,
  };
}

function controllerReport(world) {
  const run = world.pursuit;
  if (run?.reviewUntilTick || (world.environment === "pursuit" && run?.phase !== "running"))
    return { controller: "None · pursuit not running" };
  if (world.vehicleTest?.phase === "running") return { controller: "Vehicle test script" };
  const pursuit = run?.phase === "running" ? run : null;
  const sources = world.player.districtSources;
  const camera = sources?.visual?.available === false ? "Camera evidence hold" : "Camera speed limit";
  const intervention = ({
    "physical-guard": "Physical guard (world)",
    "camera-pixels": camera,
    "static-map": "Static map speed limit",
    both: `${camera} + static map speed limit`,
    behavior: "Behavior speed limit",
  })[sources?.appliedSource];
  if (world.mode === "manual") {
    // Frozen PPO submits on the pursuit actuator channel, which World calls manual.
    const frozen = pursuit?.frozenDriver && frozenControl(pursuit.frozenDriver);
    if (frozen) return frozen;
    if (!pursuit?.frozenDriver && pursuit?.frozenActuatorEnabled)
      return { controller: "Pursuit command input", decision: "No live PPO decision available" };
    return { controller: "Manual input", intervention };
  }
  if (world.mode !== "auto") return { controller: "Unavailable" };
  if (pursuit) {
    const { decision } = pursuit;
    return {
      controller: decision?.source === "learned-tactical" ? "Tactical Q-policy + rollout"
        : decision?.source === "exploration" ? "Tactical learning"
          : decision ? "Rule pursuit planner" : "Pursuit automation · awaiting decision",
      decision: decision ? readable(decision.name ?? decision.source) : "Awaiting current pursuit decision",
      intervention,
    };
  }
  return {
    controller: world.streetChaos?.active ? "Defensive rule driving" : "Rule driving",
    decision: world.player.path.length ? "Route available" : "No active route",
    intervention,
  };
}

function speedPolicyPreview(world, car) {
  if (world.mode !== "auto" || world.pursuit?.phase === "running" || world.pursuit?.reviewUntilTick)
    return "Loaded · outside the current control path";
  if (!car.path.length) return "Loaded · no active route";
  if (world.policyActionOverride != null) return "Preview withheld · speed override configured";
  const state = policyObservation(world, car);
  const action = policyAction(world.policy, state);
  return `${(SPEED_ACTIONS[action] * 100).toFixed(0)}% cap · ${state} · not an applied reading`;
}

function routeRemaining(car) {
  if (!car.path.length) return 0;
  let total = distance(
    car,
    car.path[Math.min(car.cursor, car.path.length - 1)],
  );
  for (let i = car.cursor + 1; i < car.path.length; i++)
    total += distance(car.path[i - 1], car.path[i]);
  return total;
}

function metric(label, value) {
  const item = document.createElement("div");
  const title = document.createElement("span");
  const number = document.createElement("strong");
  title.textContent = label;
  number.textContent = value;
  item.append(title, number);
  return item;
}

function drawPipeline(container) {
  container.innerHTML = `
    <svg viewBox="0 0 360 134" role="img" aria-label="Reference paths for camera-pixel forecasting and rule-based City driving. Not a current control trace.">
      <g stroke="#2ce8ff" stroke-opacity="0.62" stroke-width="1.6" fill="none">
        <path d="M55 30 H92 M158 30 H195 M259 30 H322 V65"/>
      </g>
      <g stroke="#25f0b5" stroke-opacity="0.62" stroke-width="1.6" fill="none">
        <path d="M55 92 H92 M158 92 H195 M259 92 H295"/>
      </g>
      <g fill="#102044" stroke="#2ce8ff" stroke-width="1.5">
        <circle cx="28" cy="30" r="18"/><circle cx="125" cy="30" r="33"/><circle cx="227" cy="30" r="32"/>
      </g>
      <g fill="#102044" stroke="#25f0b5" stroke-width="1.5">
        <circle cx="28" cy="92" r="18"/><circle cx="125" cy="92" r="33"/><circle cx="227" cy="92" r="32"/>
      </g>
      <circle cx="322" cy="92" r="27" fill="#172d5e" stroke="#ffd038" stroke-width="1.75"/>
      <g fill="#f7fbff" font-size="10" font-weight="600" font-family="Segoe UI, system-ui, sans-serif" text-anchor="middle">
        <text x="28" y="33" fill="#8bf0ff">PX</text><text x="125" y="27">Pixel</text><text x="125" y="39">detector</text>
        <text x="227" y="27">Track +</text><text x="227" y="39">predict</text>
        <text x="28" y="95" fill="#96f7dc">MAP</text><text x="125" y="89">A* +</text><text x="125" y="101">traffic</text>
        <text x="227" y="89">Safety</text><text x="227" y="101">guard</text><text x="322" y="95" fill="#ffe484">Drive</text>
      </g>
    </svg>`;
}

const CORRIDOR_SHORT_LABELS = Object.freeze({
  HARD_LEFT: "HL",
  MID_LEFT: "ML",
  SLIGHT_LEFT: "SL",
  CENTER: "CTR",
  SLIGHT_RIGHT: "SR",
  MID_RIGHT: "MR",
  HARD_RIGHT: "HR",
});

const RULE_SHORT_LABELS = Object.freeze({
  H1_PEDESTRIAN_SANCTUARY: "H1 Ped Sanctuary",
  H2_ROAD_AND_STATIC_ENVELOPE: "H2 Road/Static",
  H3_AVOIDABLE_VEHICLE_COLLISION: "H3 Vehicle Sep",
  H4_REAR_REVERSE_GUARD: "H4 Rear Reverse",
  H5_HIGHWAY_REAR_IMPACT_GUARD: "H5 Rear Brake Guard",
});

export function createDecisionInspector() {
  const panel = $("inspectorPanel");
  const button = $("inspectorBtn");
  drawPipeline($("decisionGraph"));
  const note = panel.querySelector?.(".inspector-note") ?? null;
  if (note) note.textContent =
    "Live RecognizedEnvironment, explicit H1-H5 rules, and 12-way 3-stage sequential counterfactual trace below. Reference SVG above shows sensor/route channels.";

  let fallbackEnsemble = null;
  let activeEnsembleRef = null;
  let activeWorldRef = null;
  let lastTrace = null;
  let lastEvalWorld = null;
  let lastEvalTick = -999;
  let lastAuditReport = null;

  const getEnsemble = (passed) => {
    if (passed) {
      activeEnsembleRef = passed;
      return passed;
    }
    if (activeEnsembleRef) return activeEnsembleRef;
    if (!fallbackEnsemble) fallbackEnsemble = new TacticalDecisionEnsemble(2026);
    return fallbackEnsemble;
  };

  const stageWeaveBtn = $("stageHighwayWeaveBtn");
  const auditBtn = $("runDecisionAuditBtn");
  const auditOut = $("decisionAuditOutput");
  if (stageWeaveBtn) {
    stageWeaveBtn.onclick = () => {
      if (typeof window !== "undefined" && window.sim?.decisionLab?.stageHighwayWeaveDilemma) {
        const res = window.sim.decisionLab.stageHighwayWeaveDilemma();
        if (auditOut && res?.ok) {
          auditOut.textContent = `Staged Highway Weave Dilemma on ${res.roadId}: executing 3-stage Co-Pilot rescue…`;
        }
      } else if (activeWorldRef) {
        const res = stageLiveHighwayWeaveDilemma(activeWorldRef);
        if (auditOut && res?.ok) {
          auditOut.textContent = `Staged Highway Weave Dilemma on ${res.roadId}: executing 3-stage Co-Pilot rescue…`;
        }
      }
    };
  }
  if (auditBtn && auditOut) {
    auditBtn.onclick = () => {
      const ensemble = getEnsemble(null);
      const report = auditDecisionPolicy({
        policyFn: (rec) => ensemble.predict(rec),
        startSeed: DECISION_SEED_SPLITS.browserAuditStartSeed,
        scenariosPerFamily: 4,
        captureTraceCount: 8,
      });
      lastAuditReport = report;
      auditOut.textContent =
        `Audit: ${(report.legalRate * 100).toFixed(1)}% legal (${report.evaluatedScenarios} seeds, ${report.scenarioFamilies} families in ${report.elapsedMs.toFixed(0)} ms) · Highway weave ${((report.perFamily?.["highway-weave-dilemma"]?.legalRate ?? 0) * 100).toFixed(0)}% · Regret ${report.meanRegret.toFixed(2)}`;
    };
  }

  const toggle = (open) => {
    panel.hidden = !open;
    button.setAttribute("aria-expanded", String(open));
    if (open) {
      $("inGamePhone").hidden = true;
      $("phoneToggleBtn").setAttribute("aria-expanded", "false");
      $("settingsPanel").hidden = true;
      $("settingsBtn").setAttribute("aria-expanded", "false");
    }
  };
  button.onclick = () => toggle(panel.hidden);
  $("closeInspector").onclick = () => toggle(false);

  function renderCounterfactualLab(world, decisionEnsemble) {
    const labEl = $("decisionCounterfactualLab");
    const archEl = $("decisionArchetypeBadge");
    const specEl = $("decisionSpecialistLine");
    const seqEl = $("decisionSequentialPlan");
    const corrEl = $("decisionCorridorBars");
    const rulesEl = $("decisionRuleBadges");
    const regretEl = $("decisionRegretBadge");
    const candEl = $("decisionCandidateList");
    if (!labEl || !corrEl || !candEl || typeof corrEl.replaceChildren !== "function") return;

    const hasRealRoads =
      Array.isArray(world?.drivingRoads) || Array.isArray(world?.district?.drivingRoads);
    if (!hasRealRoads || !Number.isFinite(world?.player?.x) || !Number.isFinite(world?.player?.z)) {
      return;
    }

    const ensemble = getEnsemble(decisionEnsemble);
    const tick = world.tick ?? 0;
    if (world !== lastEvalWorld || Math.abs(tick - lastEvalTick) >= 6 || !lastTrace) {
      lastEvalWorld = world;
      lastEvalTick = tick;
      lastTrace = evaluateDecisionCounterfactuals(world, {
        horizonTicks: 90,
        policyFn: (rec) => ensemble.predict(rec),
      });
    }

    const trace = lastTrace;
    const rec = trace.recognized;
    const sel = trace.modelSelection;
    const chosenCand = trace.candidates[sel?.decisionIndex ?? 0] ?? trace.candidates[0];
    const coPilotDiag = getSequentialCoPilotDiagnostics(world);

    if (archEl) archEl.textContent = rec.situationArchetype;
    if (specEl && sel) {
      const rearTag = rec.hazards?.forbidHardBrake ? " · Rear Brake Veto!" : "";
      specEl.textContent =
        `Specialist: ${sel.specialistId} (${Math.round(sel.confidence * 100)}%) · Best: ${rec.bestForwardCorridorId} (${rec.bestForwardFreeM.toFixed(0)}m)${rearTag}`;
    }
    if (seqEl) {
      if (coPilotDiag?.active && Array.isArray(coPilotDiag.stageLabels)) {
        const idx = coPilotDiag.stageIndex ?? 0;
        seqEl.textContent =
          `ACTIVE CO-PILOT [${idx + 1}/3] · 1: ${coPilotDiag.stageLabels[0]} → 2: ${coPilotDiag.stageLabels[1]} → 3: ${coPilotDiag.stageLabels[2]}`;
        seqEl.setAttribute?.("data-active", "true");
      } else if (sel) {
        seqEl.textContent =
          `3-Step Plan · 1: ${sel.label} → 2: ${sel.step2Label ?? "Stabilize"} → 3: ${sel.step3Label ?? "Hold"}`;
        seqEl.setAttribute?.("data-active", "false");
      }
    }
    if (regretEl && sel) {
      regretEl.textContent = `Regret ${sel.regret.toFixed(2)}`;
      if (typeof regretEl.setAttribute === "function") {
        regretEl.setAttribute("data-status", sel.legal && sel.regret <= 0.85 ? "good" : "warn");
      }
    }

    const fwdCorridors = rec.corridors.filter((c) => c.group === "forward");
    corrEl.replaceChildren(
      ...fwdCorridors.map((c) => {
        const cell = document.createElement("div");
        cell.className = "decision-corridor-cell";
        cell.setAttribute?.("data-passable", String(c.passable));
        const name = document.createElement("strong");
        name.textContent = CORRIDOR_SHORT_LABELS[c.id] ?? c.id;
        const dist = document.createElement("span");
        dist.textContent = `${Math.round(c.freeDistanceM)}m`;
        cell.append(name, dist);
        return cell;
      }),
    );

    if (rulesEl && chosenCand?.hardChecks) {
      rulesEl.replaceChildren(
        ...Object.entries(RULE_SHORT_LABELS).map(([ruleId, shortLabel]) => {
          const check = chosenCand.hardChecks[ruleId];
          const pill = document.createElement("div");
          pill.className = "decision-rule-pill";
          const passed = Boolean(check?.passed);
          pill.setAttribute?.("data-pass", String(passed));
          pill.textContent = `${passed ? "PASS" : "VETO"} · ${shortLabel}`;
          return pill;
        }),
      );
    }

    candEl.replaceChildren(
      ...trace.candidates.map((c) => {
        const row = document.createElement("div");
        row.className = "decision-candidate-row";
        const isModel = sel && c.index === sel.decisionIndex;
        const isOracle = c.index === trace.oracleDecision.decisionIndex;
        row.setAttribute?.("data-selected", String(Boolean(isModel)));
        row.setAttribute?.("data-legal", String(c.legal));

        const title = document.createElement("span");
        const prefix = isModel && isOracle ? "[MODEL=ORACLE] " : isModel ? "[MODEL] " : isOracle ? "[ORACLE] " : "";
        const chainSuffix = c.step2Label && c.step3Label ? ` → ${c.step2Label} → ${c.step3Label}` : "";
        title.textContent = `${prefix}${c.label}${chainSuffix}`;

        const prog = document.createElement("span");
        prog.textContent = `${c.telemetry.forwardProgressM >= 0 ? "+" : ""}${c.telemetry.forwardProgressM.toFixed(1)}m`;

        const score = document.createElement("strong");
        score.textContent = c.legal
          ? `${c.totalScore >= 0 ? "+" : ""}${c.totalScore.toFixed(2)}`
          : `VETO (${c.hardViolations[0]?.slice(0, 2) ?? "H"})`;

        row.append(title, prog, score);
        return row;
      }),
    );
  }

  function renderEmergencyTraceLab(world) {
    const stateBadge = $("emgTraceStateBadge");
    const metaLine = $("emgTraceMetaLine");
    const slider = $("emgFrameSlider");
    const frameLabel = $("emgFrameLabel");
    const hazardsEl = $("emgHazardsReadout");
    const candListEl = $("emgCandidateTraceList");
    if (!stateBadge || !candListEl || typeof candListEl.replaceChildren !== "function") return;

    const diag = getLiveEmergencyDiagnostics(world);
    if (!diag) {
      stateBadge.textContent = "STANDBY";
      if (metaLine) metaLine.textContent = "Launch Al-Warraq in AI Survive or below to inspect multi-step trace.";
      return;
    }

    const frame = diag.displayFrame;
    stateBadge.textContent = diag.fsmState;
    const totalFrames = Math.max(0, diag.traceFrameCount);
    const activeIdx = diag.scrubFrameIndex < 0 ? Math.max(0, totalFrames - 1) : diag.scrubFrameIndex;

    if (slider) {
      slider.max = String(Math.max(0, totalFrames - 1));
      slider.value = String(activeIdx);
    }
    if (frameLabel) {
      frameLabel.textContent =
        diag.scrubFrameIndex < 0
          ? `Live (${totalFrames})`
          : `${activeIdx + 1}/${totalFrames} · ${(frame?.tS ?? 0).toFixed(2)}s`;
    }

    if (metaLine) {
      const outTag = diag.outcome
        ? diag.outcome.collisionFree
          ? " · Collision-Free"
          : diag.outcome.chainReactionTriggered
            ? " · CHAIN REACTION!"
            : ` · Impact (sev ${diag.outcome.severityProxy})`
        : "";
      metaLine.textContent =
        `${diag.systemLabel} · AI ${Math.round((diag.authority ?? 0) * 100)}% · Replans ${diag.replanCount} · Safety overrides ${diag.safetyOverrides}${outTag}`;
    }

    if (hazardsEl && frame) {
      const hz = frame.detectedHazards ?? {};
      const fTtc = Number.isFinite(hz.frontTtcS) && hz.frontTtcS < 30 ? `${hz.frontTtcS.toFixed(1)}s` : "clear";
      const rTtc = Number.isFinite(hz.rearTtcS) && hz.rearTtcS < 30 ? `${hz.rearTtcS.toFixed(1)}s` : "clear";
      const occCount = frame.occlusionZones?.length ?? 0;
      const trkCount = frame.participants?.length ?? 0;
      const uncert = Number.isFinite(frame.sensorHealth?.overallUncertainty)
        ? `σ=${frame.sensorHealth.overallUncertainty.toFixed(2)}`
        : "σ=0.10";
      hazardsEl.textContent =
        `Front TTC: ${fTtc} · Rear TTC: ${rTtc} · Tracked: ${trkCount} (${uncert}) · Occlusions: ${occCount}`;
    }

    const cands = frame?.candidates ?? [];
    candListEl.replaceChildren(
      ...cands.slice(0, 15).map((c) => {
        const row = document.createElement("div");
        row.className = "decision-candidate-row";
        const isSel = c.strategyId === frame?.selectedStrategyId;
        row.setAttribute?.("data-selected", String(isSel));
        row.setAttribute?.("data-legal", String(Boolean(c.accepted)));

        const title = document.createElement("span");
        title.textContent = `${isSel ? "[SELECTED] " : ""}${c.label ?? c.strategyId}`;

        const riskSub = document.createElement("span");
        riskSub.textContent =
          `F:${(c.frontalRisk ?? 0).toFixed(2)} R:${(c.rearRisk ?? 0).toFixed(2)} S:${(c.secondaryCollisionRisk ?? 0).toFixed(2)}`;

        const verdict = document.createElement("strong");
        verdict.textContent = c.accepted
          ? `Risk ${(c.cumulativeRisk ?? 0).toFixed(2)}`
          : `REJ (${String(c.rejectionReason ?? "unsafe").slice(0, 14)})`;

        row.append(title, riskSub, verdict);
        return row;
      }),
    );
    renderParallelFuturesDecisions(world);
  }

  let pfInspectorSignature = "";
  /** Recorded Parallel Futures major decisions; Replay re-presents the engine's own trace (never a re-plan). */
  function renderParallelFuturesDecisions(world) {
    const box = $("pfInspector");
    const list = $("pfInspectorList");
    if (!box || !list || typeof list.replaceChildren !== "function") return;
    const feed = getLiveParallelFuturesFeed(world);
    const events = feed?.majorEvents ?? [];
    box.hidden = !feed;
    const badge = $("pfInspectorBadge");
    if (badge) badge.textContent = `${feed?.traceCount ?? 0} traces · ${events.length} major`;
    const signature = events.map((e) => e.traceId).join("|");
    if (signature === pfInspectorSignature) return;
    pfInspectorSignature = signature;
    list.replaceChildren(
      ...events.slice(-8).reverse().map((event) => {
        const trace = event.trace;
        const row = document.createElement("div");
        row.className = "decision-candidate-row pf-inspector__row";
        const title = document.createElement("span");
        const selected = trace.candidates.find((c) => c.id === trace.selectedId);
        title.textContent = `t=${trace.tS.toFixed(2)}s · ${readable(event.reason)} · ${maneuverNames(selected).join(" → ")}`;
        const stats = document.createElement("span");
        stats.textContent = `${trace.budget.used.futures} futures · ${trace.complexity.level} · ${trace.timing.modeledLatencyMs.toFixed(1)} ms`;
        const replay = document.createElement("button");
        replay.type = "button";
        replay.className = "decision-audit-btn pf-inspector__replay";
        replay.textContent = "Replay";
        replay.onclick = () => {
          globalThis.dispatchEvent?.(new CustomEvent("pf:replay", { detail: { traceId: event.traceId, kind: event.kind } }));
        };
        row.append(title, stats, replay);
        return row;
      }),
    );
  }

  const prevFrameBtn = $("emgPrevFrameBtn");
  const nextFrameBtn = $("emgNextFrameBtn");
  const liveFrameBtn = $("emgLiveFrameBtn");
  const frameSlider = $("emgFrameSlider");
  const startWarraqBtn = $("emgStartAlWarraqBtn");
  const startWarraqBBtn = $("emgStartAlWarraqBBtn");

  if (prevFrameBtn) {
    prevFrameBtn.onclick = () => {
      if (!activeWorldRef) return;
      const diag = getLiveEmergencyDiagnostics(activeWorldRef);
      if (!diag || !diag.traceFrameCount) return;
      if (typeof window !== "undefined") window.sim?.emergencyIntelligence?.pauseForInspection?.();
      const cur = diag.scrubFrameIndex < 0 ? diag.traceFrameCount - 1 : diag.scrubFrameIndex;
      setLiveEmergencyTraceScrubIndex(activeWorldRef, Math.max(0, cur - 1));
      renderEmergencyTraceLab(activeWorldRef);
    };
  }
  if (nextFrameBtn) {
    nextFrameBtn.onclick = () => {
      if (!activeWorldRef) return;
      const diag = getLiveEmergencyDiagnostics(activeWorldRef);
      if (!diag || !diag.traceFrameCount) return;
      if (typeof window !== "undefined") window.sim?.emergencyIntelligence?.pauseForInspection?.();
      const cur = diag.scrubFrameIndex < 0 ? diag.traceFrameCount - 1 : diag.scrubFrameIndex;
      setLiveEmergencyTraceScrubIndex(activeWorldRef, Math.min(diag.traceFrameCount - 1, cur + 1));
      renderEmergencyTraceLab(activeWorldRef);
    };
  }
  if (liveFrameBtn) {
    liveFrameBtn.onclick = () => {
      if (!activeWorldRef) return;
      setLiveEmergencyTraceScrubIndex(activeWorldRef, -1);
      renderEmergencyTraceLab(activeWorldRef);
    };
  }
  if (frameSlider) {
    frameSlider.oninput = (e) => {
      if (!activeWorldRef) return;
      if (typeof window !== "undefined") window.sim?.emergencyIntelligence?.pauseForInspection?.();
      const idx = Number.parseInt(e.target.value, 10);
      setLiveEmergencyTraceScrubIndex(activeWorldRef, Number.isFinite(idx) ? idx : -1);
      renderEmergencyTraceLab(activeWorldRef);
    };
  }
  if (startWarraqBtn) {
    startWarraqBtn.onclick = () => {
      if (typeof window !== "undefined") {
        window.sim?.emergencyIntelligence?.startScenario?.({ scenarioId: "al-warraq-prevent-chain-reaction" });
      }
    };
  }
  if (startWarraqBBtn) {
    startWarraqBBtn.onclick = () => {
      if (typeof window !== "undefined") {
        window.sim?.emergencyIntelligence?.startScenario?.({ scenarioId: "al-warraq-multi-threat" });
      }
    };
  }

  function update(world, detection, { checkpointAvailable, decisionEnsemble } = {}) {
    activeWorldRef = world;
    if (decisionEnsemble) activeEnsembleRef = decisionEnsemble;
    if (panel.hidden) return;
    renderCounterfactualLab(world, decisionEnsemble);
    renderEmergencyTraceLab(world);
    const car = world.player;
    const nearby = world.actors.filter(
      (actor) => actor !== car && distance(actor, car) < 25,
    );
    const control = controllerReport(world);
    $("inspectorMetrics").replaceChildren(
      metric("Active controller", control.controller),
      metric("Controller decision", control.decision ?? noReport),
      metric("Planner report", control.planner ?? noReport),
      metric("Current intervention", control.intervention ?? noReport),
      ...(typeof checkpointAvailable === "boolean"
        ? [metric("PPO checkpoint", checkpointAvailable ? "Available to start Chase" : "Not loaded")] : []),
      metric("Comparison baseline", "Rule driving without a learned policy · comparison only"),
      ...(world.policy ? [metric("Q-table preview (world state)", speedPolicyPreview(world, car))] : []),
      metric("City route reference", "A* + live queue cost"),
      metric("Route remaining (world)", `${routeRemaining(car).toFixed(1)} m`),
      metric("Vehicle status (world)", car.reason ?? "ready"),
      metric("Blocking actor (world)", car.blockedBy ?? "none"),
      metric("Nearby actors (world, <25 m)", String(nearby.length)),
      metric(
        "Detector result",
        detection
          ? `${detection.detections.length} · ${detection.latencyMs} ms`
          : "No recent result",
      ),
      metric("Camera forecast", world.visualDecision?.reason ?? "No fresh visual forecast"),
      metric("Detector source", detection?.model?.id ?? "Camera model not started"),
      metric("Visual evidence age", world.visualDecision?.ageMs == null
        ? "Unavailable" : `${Math.round(world.visualDecision.ageMs)} ms`),
      metric("World safety interventions (run)", String(world.metrics.interventions)),
      metric("Player wait", `${world.metrics.waitSeconds.toFixed(1)} s`),
      metric("Completed traffic trips", String(world.metrics.trafficTrips)),
      metric(
        "Traffic stopped ≥5 s / ≥20 s",
        `${world.metrics.trafficStoppedOver5} / ${world.metrics.trafficStoppedOver20}`,
      ),
      metric(
        "Longest wait now / this run",
        `${world.metrics.longestCurrentTrafficWait.toFixed(1)} / ${world.metrics.peakTrafficWait.toFixed(1)} s`,
      ),
      metric(
        "Blocking cycles (≥5 s, no red)",
        String(world.metrics.trafficBlockingCycles),
      ),
    );
    const sensors = world.sensors;
    $("sensorReadout").replaceChildren(
      ...sensors.anglesDeg.map((angle, index) => {
        const row = document.createElement("div");
        const label = document.createElement("span");
        const bar = document.createElement("meter");
        label.textContent = `${angle > 0 ? "+" : ""}${angle}° · ${sensors.filteredM[index].toFixed(1)} m`;
        bar.min = 0;
        bar.max = sensors.maxRangeM;
        bar.value = sensors.filteredM[index];
        row.append(label, bar);
        return row;
      }),
    );
  }
  return {
    update,
    getLatestTrace: () => lastTrace,
    getLastAuditReport: () => lastAuditReport,
    runAudit: (scenariosPerFamily = 4) => {
      const ensemble = getEnsemble(null);
      lastAuditReport = auditDecisionPolicy({
        policyFn: (rec) => ensemble.predict(rec),
        startSeed: DECISION_SEED_SPLITS.browserAuditStartSeed,
        scenariosPerFamily,
        captureTraceCount: 8,
      });
      return lastAuditReport;
    },
  };
}
