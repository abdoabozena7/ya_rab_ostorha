import { attachVoiceInput } from "../signal_processing/voice.js";

const HAS_ARABIC_RE = /[\u0600-\u06FF\u0750-\u077F\u08A0-\u08FF]/;
const ARABIC_RUN_RE =
  /([\u0600-\u06FF\u0750-\u077F\u08A0-\u08FF]+(?:[\s·\-0-9]+[\u0600-\u06FF\u0750-\u077F\u08A0-\u08FF]+)*)/g;

export function setBidiStatusText(statusEl, message) {
  if (!statusEl) return;
  const text = String(message ?? "");
  const doc = statusEl.ownerDocument ?? globalThis.document ?? null;
  if (
    !HAS_ARABIC_RE.test(text) ||
    typeof statusEl.replaceChildren !== "function" ||
    typeof doc?.createElement !== "function"
  ) {
    statusEl.textContent = text;
    return;
  }

  ARABIC_RUN_RE.lastIndex = 0;
  const parts = [];
  let cursor = 0;
  let match;
  while ((match = ARABIC_RUN_RE.exec(text)) !== null) {
    if (match.index > cursor) {
      parts.push(text.slice(cursor, match.index));
    }
    const bdi = doc.createElement("bdi");
    bdi.className = "phone-bidi";
    bdi.setAttribute?.("dir", "auto");
    bdi.textContent = match[0];
    parts.push(bdi);
    cursor = match.index + match[0].length;
  }
  if (cursor < text.length) {
    parts.push(text.slice(cursor));
  }
  statusEl.replaceChildren(...parts);
}

export function mountPhone({ onDestination, getWorld, getPlaces }) {
  const toggle = document.getElementById("phoneToggleBtn"),
    panel = document.getElementById("inGamePhone");
  const input = document.getElementById("destinationInput"),
    status = document.getElementById("phoneStatus"),
    placesHost = document.getElementById("phonePlaces");
  const form = document.getElementById("destinationForm"),
    submit = form.querySelector('button[type="submit"]');
  const modelStatus = document.getElementById("phoneModelStatus");
  const originalPlaceholder =
    input.placeholder ||
    input.getAttribute?.("placeholder") ||
    "e.g. Take me to buy groceries";
  const voice = attachVoiceInput({
    button: document.getElementById("voiceBtn"),
    input,
    form,
    status,
  });

  let upgradingBidi = false;
  function upgradeStatusBidi() {
    if (upgradingBidi || !status) return;
    if (status.querySelector?.("bdi")) return;
    const raw = status.textContent ?? "";
    if (!HAS_ARABIC_RE.test(raw)) return;
    upgradingBidi = true;
    try {
      setBidiStatusText(status, raw);
    } finally {
      upgradingBidi = false;
    }
  }

  placesHost?.addEventListener?.("click", () => {
    upgradeStatusBidi();
  });
  if (
    typeof MutationObserver === "function" &&
    typeof Node === "function" &&
    status instanceof Node
  ) {
    const observer = new MutationObserver(() => {
      upgradeStatusBidi();
    });
    observer.observe(status, { childList: true, characterData: true, subtree: true });
  }

  let history = [],
    pending = null,
    generation = 0,
    nlpReady = true;
  function applyNlpState(ready) {
    nlpReady = Boolean(ready);
    const nextPlaceholder = nlpReady
      ? originalPlaceholder
      : "NLP offline — choose a place below";
    input.disabled = !nlpReady;
    input.placeholder = nextPlaceholder;
    input.setAttribute?.("placeholder", nextPlaceholder);
    submit.disabled = !nlpReady || Boolean(pending);
    modelStatus.textContent = nlpReady
      ? "Local NLP model ready · experimental"
      : "NLP model offline. Choose a place below.";
  }
  async function health() {
    try {
      const response = await fetch("/api/nlp/health", {
        signal: AbortSignal.timeout(4000),
      });
      const data = await response.json();
      applyNlpState(response.ok && data?.ready);
    } catch {
      applyNlpState(false);
    }
  }
  toggle.addEventListener("click", () => {
    panel.hidden = !panel.hidden;
    toggle.setAttribute("aria-expanded", String(!panel.hidden));
    if (!panel.hidden) {
      upgradeStatusBidi();
      const inspectorPanel = document.getElementById("inspectorPanel");
      if (inspectorPanel) inspectorPanel.hidden = true;
      document
        .getElementById("inspectorBtn")
        ?.setAttribute("aria-expanded", "false");
      const settingsPanel = document.getElementById("settingsPanel");
      if (settingsPanel) settingsPanel.hidden = true;
      document
        .getElementById("settingsBtn")
        ?.setAttribute("aria-expanded", "false");
      if (!input.disabled) input.focus?.();
      health();
    }
  });
  document.addEventListener("keydown", (event) => {
    if (event.key === "Escape" && !panel.hidden) {
      panel.hidden = true;
      toggle.setAttribute("aria-expanded", "false");
      toggle.focus?.();
    }
  });
  function reset() {
    voice.stop();
    generation++;
    pending?.abort();
    pending = null;
    history = [];
    submit.disabled = !nlpReady;
    submit.textContent = "Send";
  }
  form.addEventListener("submit", async (event) => {
    event.preventDefault();
    const text = input.value.trim();
    if (!text || pending || input.disabled) return;
    const world = getWorld(),
      requestGeneration = generation;
    pending = new AbortController();
    const controller = pending;
    const timeout = setTimeout(() => controller.abort(), 45000);
    submit.disabled = true;
    submit.textContent = "Understanding…";
    setBidiStatusText(status, "Interpreting destination…");
    try {
      const response = await fetch("/api/intent", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        signal: controller.signal,
        body: JSON.stringify({
          text,
          environment: world.environment,
          history: history.slice(-6),
        }),
      });
      const result = await response.json();
      if (requestGeneration !== generation || world !== getWorld()) return;
      if (!response.ok)
        throw new Error(result.error ?? "Could not interpret request.");
      let reply = result.message;
      if (result.action === "navigate") {
        const place = getPlaces().find((p) => p.id === result.destination);
        if (!place) throw new Error("Destination is unavailable here.");
        reply = onDestination(place)
          ? `Navigating to ${place.name}.`
          : "No legal route from the current heading.";
      } else if (result.action === "stop") {
        world.command({ type: "stop" });
        reply = "Braking and cancelling the trip.";
      } else if (result.action === "status") {
        reply = world.destination
          ? `Destination: ${world.destination.name}. Speed: ${Math.round(Math.abs(world.player.speed) * 3.6)} km/h.`
          : "No destination selected. Tell me where to go.";
      }
      if (
        (result.action === "clarify" || result.action === "unsupported") &&
        /[؀-ۿ]/u.test(reply)
      )
        reply =
          result.action === "unsupported"
            ? "That request is outside the available destinations and driving controls."
            : "Please clarify which destination or service you need.";
      upgradingBidi = true;
      try {
        setBidiStatusText(status, reply);
      } finally {
        upgradingBidi = false;
      }
      history.push({ role: "user", text }, { role: "assistant", text: reply });
      history = history.slice(-6);
      input.value = "";
    } catch (error) {
      if (requestGeneration === generation) {
        const errMsg =
          error.name === "AbortError"
            ? "The request timed out. Choose a place or try again."
            : error.message;
        upgradingBidi = true;
        try {
          setBidiStatusText(status, errMsg);
        } finally {
          upgradingBidi = false;
        }
      }
    } finally {
      clearTimeout(timeout);
      if (requestGeneration === generation) {
        pending = null;
        submit.disabled = !nlpReady;
        submit.textContent = "Send";
      }
    }
  });
  return { reset, health };
}
