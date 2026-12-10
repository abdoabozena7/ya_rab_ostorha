import { DIRECTOR_CAMERA_SPECS } from "../render/director-cameras.js";

const CLOSE_SVG = `<svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" aria-hidden="true"><path d="M4 4l8 8M12 4l-8 8"/></svg>`;
const PLAY_SVG = `<svg width="12" height="12" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linejoin="round" aria-hidden="true"><path d="M5 3.5l7.5 4.5L5 12.5V3.5z"/></svg>`;
const PAUSE_SVG = `<svg width="12" height="12" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" aria-hidden="true"><path d="M5.5 3.5v9M10.5 3.5v9"/></svg>`;
const MINUS_SVG = `<svg width="10" height="10" viewBox="0 0 12 12" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" aria-hidden="true"><path d="M2.5 6h7"/></svg>`;
const PLUS_SVG = `<svg width="10" height="10" viewBox="0 0 12 12" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" aria-hidden="true"><path d="M6 2.5v7M2.5 6h7"/></svg>`;

const SPEED_PRESETS = [
  { value: -2, label: "-2×" },
  { value: -1, label: "-1×" },
  { value: -0.5, label: "-0.5×" },
  { value: -0.25, label: "-0.25×" },
  { value: 0.1, label: "0.1×" },
  { value: 0.25, label: "0.25×" },
  { value: 0.5, label: "0.5×" },
  { value: 1, label: "1×" },
  { value: 2, label: "2×" },
];

function formatClearance(meters, bearing) {
  if (meters === null || meters === undefined || !Number.isFinite(meters)) return "Clear (>48 m)";
  return `${meters.toFixed(2)} m${bearing ? ` · ${bearing}` : ""}`;
}

export function mountDirectorPanel({
  button,
  panel,
  directorCameras,
  timeline,
  getWorld,
  onOpenChange,
  onStateChange,
}) {
  if (!button || !panel) return null;

  panel.classList.add("director-panel");
  panel.innerHTML = `
    <header class="director-header">
      <div class="director-title-group">
        <h2>Director View</h2>
        <span id="directorModePill" class="director-mode-pill" data-mode="live" title="Drag any tile to spin 360° rig · Mouse wheel to zoom lens">6 Cams Live · Drag 360° · Wheel Zoom</span>
      </div>
      <div class="director-telemetry" role="status" aria-label="Live safe-space clearance telemetry">
        <span id="directorPedMetric" class="director-metric" data-space-state="safe">
          Person space <strong id="directorPedGap">-- m</strong>
        </span>
        <span id="directorVehMetric" class="director-metric" data-space-state="safe">
          Vehicle space <strong id="directorVehGap">-- m</strong>
        </span>
        <span class="director-metric">
          Ego <strong id="directorEgoPace">0 km/h · Ready</strong>
        </span>
      </div>
      <div class="director-controls-right">
        <div class="director-layout-group" role="group" aria-label="Director camera layout">
          <button type="button" data-director-layout="grid-6" aria-pressed="true">All 6 Cams</button>
          <button type="button" data-director-layout="hero-6" aria-pressed="false">Focus + 5</button>
          <button type="button" data-director-layout="single-360" aria-pressed="false">Full 360°</button>
        </div>
        <label class="director-zoom-master" for="directorMasterZoom">
          All Zoom
          <input id="directorMasterZoom" type="range" min="0.5" max="3.5" step="0.05" value="1" />
          <output id="directorMasterZoomVal" for="directorMasterZoom">1.0×</output>
        </label>
        <button id="directorResetCamBtn" class="director-btn-compact" type="button" title="Reset 360° angle and all camera zooms">Reset 360°</button>
        <button id="directorCloseBtn" class="director-icon-btn" type="button" aria-label="Close Director View">${CLOSE_SVG}</button>
      </div>
    </header>
    <div id="directorGrid" class="director-grid" data-layout="grid-6" role="region" aria-label="Simultaneous multi-camera viewports"></div>
    <div class="director-deck" role="region" aria-label="Timeline reverse and speed controls">
      <div class="director-scrub-row">
        <span id="directorTimelineClock" class="director-timecode">LIVE · 0.0s (Tick 0)</span>
        <div class="director-scrub-track">
          <div id="directorEventMarkers" class="director-event-markers" aria-hidden="true"></div>
          <input id="directorTimelineScrub" type="range" min="0" max="1000" step="1" value="1000" aria-label="Simulation timeline scrubber" />
        </div>
        <span id="directorBufferSpan" class="director-buffer-span">Buffer 0.0s</span>
      </div>
      <div class="director-transport-row">
        <div class="director-transport-left">
          <button id="directorBack5sBtn" type="button" title="Rewind 5 seconds">-5s</button>
          <button id="directorStepBackBtn" type="button" title="Step 1 tick backward">-1f</button>
          <button id="directorPlayPauseBtn" type="button" aria-label="Pause or resume timeline">${PAUSE_SVG}<span>Pause</span></button>
          <button id="directorStepFwdBtn" type="button" title="Step 1 tick forward">+1f</button>
        </div>
        <div class="director-speed-group" role="group" aria-label="Timeline direction and playback speed">
          <span class="director-speed-label">Timeline speed</span>
          ${SPEED_PRESETS.map(
            (p) =>
              `<button type="button" data-director-speed="${p.value}" aria-pressed="${p.value === 1 ? "true" : "false"}">${p.label}</button>`,
          ).join("")}
        </div>
        <button id="directorLiveBtn" class="director-live-btn" type="button" data-live="true">LIVE</button>
      </div>
    </div>
  `;

  const gridEl = panel.querySelector("#directorGrid");
  const modePillEl = panel.querySelector("#directorModePill");
  const pedMetricEl = panel.querySelector("#directorPedMetric");
  const pedGapEl = panel.querySelector("#directorPedGap");
  const vehMetricEl = panel.querySelector("#directorVehMetric");
  const vehGapEl = panel.querySelector("#directorVehGap");
  const egoPaceEl = panel.querySelector("#directorEgoPace");
  const masterZoomInput = panel.querySelector("#directorMasterZoom");
  const masterZoomVal = panel.querySelector("#directorMasterZoomVal");
  const scrubInput = panel.querySelector("#directorTimelineScrub");
  const clockEl = panel.querySelector("#directorTimelineClock");
  const bufferSpanEl = panel.querySelector("#directorBufferSpan");
  const markersEl = panel.querySelector("#directorEventMarkers");
  const playPauseBtn = panel.querySelector("#directorPlayPauseBtn");
  const liveBtn = panel.querySelector("#directorLiveBtn");
  const layoutBtns = [...panel.querySelectorAll("[data-director-layout]")];
  const speedBtns = [...panel.querySelectorAll("[data-director-speed]")];

  const tileElements = new Map();
  const tileSpecLabels = new Map();

  for (const spec of DIRECTOR_CAMERA_SPECS) {
    const tile = document.createElement("div");
    tile.className = "director-tile";
    tile.dataset.directorCam = spec.id;
    tile.dataset.primary = String(spec.id === directorCameras.primaryCameraId);
    tile.innerHTML = `
      <div class="director-tile__top">
        <span class="director-tile__label">
          <span>${spec.label}</span>
          <span class="director-tile__spec" data-spec-readout="${spec.id}">${spec.baseFov}° · 1.0×</span>
        </span>
        <div class="director-tile__tools">
          <button type="button" data-tile-zoom="-0.25" title="Zoom out ${spec.label}" aria-label="Zoom out ${spec.label}">${MINUS_SVG}</button>
          <button type="button" data-tile-zoom="0.25" title="Zoom in ${spec.label}" aria-label="Zoom in ${spec.label}">${PLUS_SVG}</button>
          <button type="button" data-tile-focus="${spec.id}" title="Promote ${spec.label} to primary focus">Focus</button>
        </div>
      </div>
      <span class="director-tile__hint">${
        spec.interactiveOrbit
          ? "Drag mouse for 360° view · Wheel to zoom"
          : "Drag to spin 360° rig · Wheel to zoom lens"
      }</span>
    `;
    gridEl.append(tile);
    tileElements.set(spec.id, tile);
    tileSpecLabels.set(spec.id, tile.querySelector(`[data-spec-readout="${spec.id}"]`));

    // Per-tile zoom & focus buttons
    for (const zBtn of tile.querySelectorAll("[data-tile-zoom]")) {
      zBtn.addEventListener("pointerdown", (e) => e.stopPropagation());
      zBtn.addEventListener("click", (e) => {
        e.stopPropagation();
        const delta = Number(zBtn.dataset.tileZoom) || 0;
        if (spec.id === "orbit-360") {
          directorCameras.wheelZoom(-delta * 520, null);
        } else {
          directorCameras.adjustCameraZoom(spec.id, delta);
        }
        onStateChange?.();
      });
    }
    const focusBtn = tile.querySelector("[data-tile-focus]");
    focusBtn.addEventListener("pointerdown", (e) => e.stopPropagation());
    focusBtn.addEventListener("click", (e) => {
      e.stopPropagation();
      directorCameras.setPrimaryCameraId(spec.id);
      if (directorCameras.layout === "grid-6") {
        setLayout("hero-6");
      } else {
        syncPrimaryTiles();
      }
      onStateChange?.();
    });

    tile.addEventListener("dblclick", () => {
      directorCameras.setPrimaryCameraId(spec.id);
      setLayout(directorCameras.layout === "hero-6" ? "grid-6" : "hero-6");
      onStateChange?.();
    });

    // 360° pointer drag on tile
    let draggingPointerId = null;
    let lastX = 0;
    let lastY = 0;
    tile.addEventListener("pointerdown", (event) => {
      if (event.button !== 0 && event.button !== 2) return;
      if (event.target.closest("button, input")) return;
      event.preventDefault();
      draggingPointerId = event.pointerId;
      lastX = event.clientX;
      lastY = event.clientY;
      tile.setPointerCapture?.(event.pointerId);
    });
    tile.addEventListener("pointermove", (event) => {
      if (event.pointerId !== draggingPointerId) return;
      const dx = event.clientX - lastX;
      const dy = event.clientY - lastY;
      lastX = event.clientX;
      lastY = event.clientY;
      directorCameras.dragOrbit(-dx * 0.0075, dy * 0.0055);
      onStateChange?.();
    });
    for (const evType of ["pointerup", "pointercancel", "lostpointercapture"]) {
      tile.addEventListener(evType, (event) => {
        if (event.pointerId === draggingPointerId) draggingPointerId = null;
      });
    }

    // Wheel zoom on tile
    tile.addEventListener(
      "wheel",
      (event) => {
        event.preventDefault();
        directorCameras.wheelZoom(event.deltaY, spec.id);
        onStateChange?.();
      },
      { passive: false },
    );
  }

  function syncPrimaryTiles() {
    const primary = directorCameras.primaryCameraId;
    for (const [id, el] of tileElements.entries()) {
      el.dataset.primary = String(id === primary);
    }
  }

  function setLayout(nextLayout) {
    const applied = directorCameras.setLayout(nextLayout);
    gridEl.dataset.layout = applied;
    for (const btn of layoutBtns) {
      btn.setAttribute("aria-pressed", String(btn.dataset.directorLayout === applied));
    }
    syncPrimaryTiles();
  }

  for (const btn of layoutBtns) {
    btn.addEventListener("click", () => {
      setLayout(btn.dataset.directorLayout);
      onStateChange?.();
    });
  }

  masterZoomInput.addEventListener("input", () => {
    const z = directorCameras.setMasterZoom(Number(masterZoomInput.value));
    masterZoomVal.textContent = `${z.toFixed(1)}×`;
    onStateChange?.();
  });

  panel.querySelector("#directorResetCamBtn").addEventListener("click", () => {
    directorCameras.resetOrbit();
    directorCameras.resetAllZooms();
    masterZoomInput.value = "1";
    masterZoomVal.textContent = "1.0×";
    onStateChange?.();
  });

  let isOpen = false;
  function show(nextVisible) {
    const target = Boolean(nextVisible);
    if (isOpen === target) return isOpen;
    isOpen = target;
    panel.hidden = !isOpen;
    directorCameras.open = isOpen;
    button.setAttribute("aria-expanded", String(isOpen));
    document.body.toggleAttribute("data-director-open", isOpen);
    onOpenChange?.(isOpen);
    return isOpen;
  }

  button.addEventListener("click", (event) => {
    event.currentTarget?.blur?.();
    show(!isOpen);
  });

  panel.querySelector("#directorCloseBtn").addEventListener("click", () => show(false));

  // Timeline controls
  let scrubbing = false;
  scrubInput.addEventListener("pointerdown", () => {
    scrubbing = true;
  });
  addEventListener("pointerup", () => {
    scrubbing = false;
  });
  scrubInput.addEventListener("input", () => {
    const u = Number(scrubInput.value) / 1000;
    timeline.pause(getWorld());
    timeline.scrubToFraction(u, getWorld());
    onStateChange?.();
  });

  panel.querySelector("#directorBack5sBtn").addEventListener("click", () => {
    timeline.stepFrames(-300, getWorld());
    onStateChange?.();
  });
  panel.querySelector("#directorStepBackBtn").addEventListener("click", () => {
    timeline.stepFrames(-1, getWorld());
    onStateChange?.();
  });
  panel.querySelector("#directorStepFwdBtn").addEventListener("click", () => {
    timeline.stepFrames(1, getWorld());
    onStateChange?.();
  });
  playPauseBtn.addEventListener("click", () => {
    timeline.togglePlay(getWorld());
    onStateChange?.();
  });

  for (const sBtn of speedBtns) {
    sBtn.addEventListener("click", () => {
      const rate = Number(sBtn.dataset.directorSpeed);
      timeline.setSpeed(rate, getWorld());
      onStateChange?.();
    });
  }

  liveBtn.addEventListener("click", () => {
    timeline.goLive(getWorld());
    onStateChange?.();
  });

  function collectTileRects() {
    if (!isOpen) return [];
    const layout = directorCameras.layout;
    const primary = directorCameras.primaryCameraId;
    const orderedSpecs =
      layout === "single-360"
        ? DIRECTOR_CAMERA_SPECS.filter((s) => s.id === primary)
        : DIRECTOR_CAMERA_SPECS;
    const rects = [];
    for (const spec of orderedSpecs) {
      const el = tileElements.get(spec.id);
      if (!el) continue;
      const box = el.getBoundingClientRect();
      if (box.width >= 4 && box.height >= 4) {
        rects.push({
          id: spec.id,
          left: box.left,
          top: box.top,
          width: box.width,
          height: box.height,
        });
      }
    }
    return rects;
  }

  let lastMarkersKey = "";
  function update({ clearance, speedMps = 0, safetyLabel = "Ready", cameraEntries = null } = {}) {
    if (!isOpen) return;
    const tl = timeline.diagnostics();
    const isLive = tl.mode === "live";

    modePillEl.dataset.mode = tl.mode;
    modePillEl.textContent = isLive
      ? `${directorCameras.layout === "single-360" ? "360° Stage" : "6 Cams"} · Drag 360° · Live ${tl.speed.toFixed(2).replace(/\.00$/, ".0")}×`
      : `${tl.playing ? (tl.speed < 0 ? `Reversing ${tl.speed}×` : `Replay ${tl.speed}×`) : "Paused Frame"} · ${tl.offsetSeconds.toFixed(1)}s`;

    const c = clearance ?? tl.clearance;
    if (c) {
      const pedWarn = c.nearestPedestrianM !== null && c.nearestPedestrianM < 1.5
        ? "close"
        : c.nearestPedestrianM !== null && c.nearestPedestrianM < 2.4
          ? "caution"
          : "safe";
      const vehWarn = c.nearestVehicleM !== null && c.nearestVehicleM < 1.1
        ? "close"
        : c.nearestVehicleM !== null && c.nearestVehicleM < 2.2
          ? "caution"
          : "safe";
      pedMetricEl.dataset.spaceState = pedWarn;
      vehMetricEl.dataset.spaceState = vehWarn;
      pedGapEl.textContent = formatClearance(c.nearestPedestrianM, c.nearestPedestrianBearing);
      vehGapEl.textContent = formatClearance(c.nearestVehicleM, c.nearestVehicleBearing);
    }

    egoPaceEl.textContent = `${Math.round(Math.abs(speedMps) * 3.6)} km/h · ${safetyLabel}`;

    if (cameraEntries) {
      for (const entry of cameraEntries) {
        const readout = tileSpecLabels.get(entry.id);
        if (!readout) continue;
        if (entry.id === "orbit-360") {
          const az = Math.round(directorCameras.diagnostics().orbit.azimuthDeg);
          readout.textContent = `AZ ${az}° · ${Math.round(entry.fov)}° · ${entry.zoom.toFixed(1)}×`;
        } else {
          readout.textContent = `${Math.round(entry.fov)}° · ${entry.zoom.toFixed(1)}×`;
        }
      }
    }

    if (!scrubbing) {
      scrubInput.value = String(Math.round((isLive ? 1 : tl.fraction) * 1000));
    }

    const timeSec = (tl.tick / 60).toFixed(1);
    clockEl.textContent = isLive
      ? `LIVE · ${timeSec}s (Tick ${Math.round(tl.tick)})`
      : `${tl.offsetSeconds >= 0 ? "+" : ""}${tl.offsetSeconds.toFixed(2)}s · ${timeSec}s (Tick ${tl.tick.toFixed(1)})`;
    bufferSpanEl.textContent = `Window ${tl.durationSeconds.toFixed(1)}s (${tl.frameCount}f)`;

    const showResume = !isLive && !tl.playing;
    playPauseBtn.innerHTML = `${showResume ? PLAY_SVG : PAUSE_SVG}<span>${showResume ? "Play" : "Pause"}</span>`;

    for (const sBtn of speedBtns) {
      const val = Number(sBtn.dataset.directorSpeed);
      const active = Math.abs(tl.speed - val) < 0.01 && (isLive ? val > 0 : tl.playing || val === tl.speed);
      sBtn.setAttribute("aria-pressed", String(active));
    }
    liveBtn.dataset.live = String(isLive);

    const spanTicks = Math.max(1, tl.maxTick - tl.minTick);
    const mKey = `${tl.minTick}:${tl.maxTick}:${tl.events.length}`;
    if (mKey !== lastMarkersKey) {
      lastMarkersKey = mKey;
      markersEl.innerHTML = tl.events
        .filter((ev) => ev.tick >= tl.minTick && ev.tick <= tl.maxTick)
        .map((ev) => {
          const pct = Math.max(0, Math.min(100, ((ev.tick - tl.minTick) / spanTicks) * 100));
          return `<span class="director-event-tick" data-kind="${ev.kind}" style="left:${pct.toFixed(2)}%"></span>`;
        })
        .join("");
    }
  }

  return {
    get open() {
      return isOpen;
    },
    show,
    setLayout,
    collectTileRects,
    update,
  };
}
