import { distance } from "../core/geometry.js";
import {
  policyAction,
  policyObservation,
  SPEED_ACTIONS,
} from "../reinforcement/policy.js";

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
  return {
    controller: "Frozen PPO",
    decision: differs(requested, submitted) ? "PPO request modified before submission" : "PPO request submitted unchanged",
    planner: planner ? [
      planner.controller === "pako-smart-escape-v3" ? "Smart escape" : "Pursuit planner",
      readable(planner.reason ?? planner.maneuver),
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
      <g stroke="#78a993" stroke-width="1.5" fill="none">
        <path d="M55 30 H92 M158 30 H195 M259 30 H322 V65 M55 92 H92 M158 92 H195 M259 92 H300"/>
      </g>
      <g fill="#233d33" stroke="#90cbaa" stroke-width="1.5">
        <circle cx="28" cy="30" r="18"/><circle cx="125" cy="30" r="33"/>
        <circle cx="227" cy="30" r="32"/><circle cx="28" cy="92" r="18"/>
        <circle cx="125" cy="92" r="33"/><circle cx="227" cy="92" r="32"/>
        <circle cx="322" cy="92" r="27"/>
      </g>
      <g fill="#e6f3e8" font-size="10" font-family="Arial, sans-serif" text-anchor="middle">
        <text x="28" y="33">PX</text><text x="125" y="27">Pixel</text><text x="125" y="39">detector</text>
        <text x="227" y="27">Track +</text><text x="227" y="39">predict</text>
        <text x="28" y="95">MAP</text><text x="125" y="89">A* +</text><text x="125" y="101">traffic</text>
        <text x="227" y="89">Safety</text><text x="227" y="101">guard</text><text x="322" y="95">Drive</text>
      </g>
    </svg>`;
}

export function createDecisionInspector() {
  const panel = $("inspectorPanel");
  const button = $("inspectorBtn");
  drawPipeline($("decisionGraph"));
  const note = panel.querySelector(".inspector-note");
  if (note) note.textContent =
    "The diagram shows reference paths, not the current controller. A missing camera forecast does not mean the road is clear.";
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
  function update(world, detection, { checkpointAvailable } = {}) {
    if (panel.hidden) return;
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
  return { update };
}
