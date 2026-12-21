/**
 * Presentation shell for the context-aware HUD. Everything here is derived from game state passed in by
 * main.js; the shell never changes simulation, control or sensor state. It only decides which existing UI
 * surfaces are emphasised (Driving / Cinematic / AI Studio), labels states for humans and wires two
 * compact disclosure controls (vehicle-speed popover and AI Studio section rail).
 */

export const UI_CONTEXTS = Object.freeze(["driving", "cinematic", "studio"]);

/** Cinematic presentation outranks AI Studio, which outranks ordinary driving. */
export function deriveUiContext({ cinematic = false, studio = false } = {}) {
  if (cinematic) return "cinematic";
  if (studio) return "studio";
  return "driving";
}

export const EMERGENCY_STATE_LABELS = Object.freeze({
  MANUAL_DRIVING: "Driver in control",
  RISK_MONITORING: "Monitoring risk",
  EMERGING_HAZARD: "Hazard developing",
  CRITICAL_HAZARD: "Critical hazard",
  AUTONOMOUS_INTERVENTION: "AI intervening",
  ACTIVE_RECOVERY: "AI recovering",
  STABILIZATION: "Stabilizing",
  SAFE_HANDOVER: "Handing back control",
});

export function emergencyStateLabel(state) {
  return EMERGENCY_STATE_LABELS[state] ?? humanizeIdentifier(state);
}

/** "MAINTAIN_STABLE_TRAJECTORY" -> "Maintain stable trajectory"; unknown/empty ids stay readable. */
export function humanizeIdentifier(id) {
  const text = String(id ?? "").trim();
  if (!text) return "";
  const words = text.replace(/([a-z])([A-Z])/g, "$1 $2").split(/[_\-\s]+/).filter(Boolean);
  const sentence = words.map((w) => w.toLowerCase()).join(" ");
  return sentence.charAt(0).toUpperCase() + sentence.slice(1);
}

/**
 * Measured outcome of a running emergency episode (never a prediction). Without an outcome record the
 * result is explicitly pending.
 */
export function emergencyOutcomeLabel(outcome) {
  if (!outcome) return { text: "Outcome pending", tone: "neutral" };
  if (outcome.chainReactionTriggered) return { text: "Chain reaction", tone: "danger" };
  if (outcome.collisionFree === false) return { text: "Contact", tone: "danger" };
  if (outcome.done && outcome.safeRecovery) return { text: "Recovered · no contact", tone: "ok" };
  if (outcome.done) return { text: "Ended · no contact", tone: "ok" };
  return { text: "No contact so far", tone: "neutral" };
}

/** Compact top-right mode chip derived from the real driving state. */
export function describeMode(state = {}) {
  const {
    environment = "metro", pursuing = false, survive = false, crazy = false, cairo = false,
    emergency = null, auto = false, rlActive = false, paused = false, packLab = false,
  } = state;
  let label;
  let tone;
  if (emergency) {
    label = emergencyStateLabel(emergency);
    // Red only for the critical hazard itself; amber while risk develops; teal while the AI acts or recovers.
    tone = emergency === "CRITICAL_HAZARD" ? "danger"
      : emergency === "RISK_MONITORING" || emergency === "EMERGING_HAZARD" ? "caution"
      : emergency === "MANUAL_DRIVING" ? "neutral" : "ai";
  } else if (pursuing) {
    label = survive ? "AI Survive" : crazy ? "Crazy Mode" : packLab ? "Pursuit lab" : "Chase";
    if (rlActive) label += " · RL AI";
    tone = "chase";
  } else if (cairo) {
    label = auto ? "Cairo Traffic · AI" : "Cairo Traffic";
    tone = auto ? "ai" : "neutral";
  } else if (environment !== "metro" && environment !== "city") {
    label = { lab: "Test lab", vehicle: "Vehicle bay", vision: "Vision lab", egypt: "District", pursuit: "Pursuit lab" }[environment] ?? "Lab";
    tone = "neutral";
  } else {
    label = auto ? "Self driving" : "Manual";
    tone = auto ? "ai" : "neutral";
  }
  if (paused) label += " · Paused";
  return { label, tone };
}

function setText(el, text) {
  if (el && el.textContent !== text) el.textContent = text;
}

function setAttr(el, name, value) {
  if (el && el.getAttribute(name) !== value) el.setAttribute(name, value);
}

/**
 * Wires the shell controls on existing markup. `onStudioTarget(buttonId)` is asked to open a studio section,
 * `onStudioClose()` closes every studio panel. Returns change-only writers for the derived presentation state.
 */
export function mountHudShell({ doc = document, onStudioTarget, onStudioClose } = {}) {
  const body = doc.body;
  const chip = doc.getElementById("uiModeChip");
  const rail = doc.getElementById("studioRail");
  const speedToggle = doc.getElementById("vehicleSpeedHudToggle");
  const speedPanel = doc.getElementById("vehicleSpeedPanel");
  const speedHud = doc.getElementById("vehicleSpeedHud");
  let context = body?.dataset.uiContext ?? "driving";

  function setSpeedPanelOpen(open) {
    if (!speedToggle || !speedPanel) return;
    speedPanel.hidden = !open;
    speedToggle.setAttribute("aria-expanded", String(open));
  }
  speedToggle?.addEventListener("click", (event) => {
    event.preventDefault();
    setSpeedPanelOpen(speedPanel.hidden);
  });
  doc.addEventListener("pointerdown", (event) => {
    if (speedPanel && !speedPanel.hidden && !speedHud?.contains(event.target)) setSpeedPanelOpen(false);
    for (const details of doc.querySelectorAll("details.mode-options[open]")) {
      if (!details.contains(event.target)) details.open = false;
    }
  }, true);
  doc.addEventListener("keydown", (event) => {
    if (event.code === "Escape" && speedPanel && !speedPanel.hidden && speedHud?.contains(event.target)) {
      setSpeedPanelOpen(false);
      speedToggle?.focus();
    }
    const options = event.code === "Escape" ? event.target.closest?.("details.mode-options[open]") : null;
    if (options) {
      options.open = false;
      options.querySelector("summary")?.focus();
    }
  });

  rail?.addEventListener("click", (event) => {
    const button = event.target.closest?.("button");
    if (!button) return;
    button.blur?.();
    if (button.id === "studioCloseBtn") {
      onStudioClose?.();
      return;
    }
    const target = button.dataset.studioTarget;
    if (target && button.getAttribute("aria-current") !== "true") onStudioTarget?.(target);
  });

  // Panels start below the variable-height top stack (mode strips), so they never collide with it.
  const stack = doc.getElementById("hudTopStack");
  const cluster = doc.querySelector(".driving-hud");
  let stackBottom = -1;
  let clusterTop = -1;
  function publishLayout() {
    const view = doc.defaultView;
    const nextStack = Math.round(stack?.getBoundingClientRect().bottom ?? 60);
    const clusterRect = cluster?.getBoundingClientRect();
    // A hidden cluster (e.g. under the Director view) reserves no space.
    const nextCluster = clusterRect?.height ? Math.round((view?.innerHeight ?? 0) - clusterRect.top) : 0;
    if (nextStack !== stackBottom) {
      stackBottom = nextStack;
      body?.style.setProperty("--hud-stack-bottom", `${nextStack}px`);
    }
    if (nextCluster !== clusterTop) {
      clusterTop = nextCluster;
      body?.style.setProperty("--hud-cluster-height", `${Math.max(0, nextCluster)}px`);
    }
  }
  const Observer = doc.defaultView?.ResizeObserver;
  if (Observer) {
    const observer = new Observer(publishLayout);
    if (stack) observer.observe(stack);
    if (cluster) observer.observe(cluster);
  }
  doc.defaultView?.addEventListener?.("resize", publishLayout);
  publishLayout();

  return {
    get context() { return context; },
    setContext(next) {
      if (!UI_CONTEXTS.includes(next) || next === context) return context;
      context = next;
      if (body) body.dataset.uiContext = next;
      if (next === "cinematic") setSpeedPanelOpen(false);
      return context;
    },
    setMode({ label, tone }) {
      setText(chip, label);
      setAttr(chip, "data-tone", tone);
    },
    /** Marks the rail section whose existing toggle currently reports an open panel. */
    setStudioActive(targetId) {
      for (const button of rail?.querySelectorAll("[data-studio-target]") ?? []) {
        setAttr(button, "aria-current", String(button.dataset.studioTarget === targetId));
      }
    },
    closeSpeedPanel: () => setSpeedPanelOpen(false),
  };
}
