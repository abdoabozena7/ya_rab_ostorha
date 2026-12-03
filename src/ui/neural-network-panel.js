const LOGICAL_WIDTH = 520;
const LOGICAL_HEIGHT = 540;
const VALID_TABS = Object.freeze(["ppo", "q-policy", "cv-vision"]);
const TAB_SPECS = Object.freeze([
  { id: "ppo", label: "RL · PPO Network" },
  { id: "q-policy", label: "RL · Q-Policy" },
  { id: "cv-vision", label: "CV · Vision Net" },
]);
const COL_X = Object.freeze([122, 208, 290, 366]);

const clamp = (value, low, high) => Math.min(high, Math.max(low, value));

function formatSigned(value, digits = 2) {
  if (!Number.isFinite(value)) return "0.00";
  if (Math.abs(value) < 0.5 * 10 ** -digits) return (0).toFixed(digits);
  return `${value > 0 ? "+" : ""}${value.toFixed(digits)}`;
}

function setText(el, nextText) {
  if (el && el.textContent !== nextText) {
    el.textContent = nextText;
  }
}

function authorityBadgeText(frame) {
  if (!frame) return { text: "Standby", state: "standby" };
  if (!frame.available) {
    if (frame.kind === "cv-vision") {
      if (frame.meta?.error) return { text: "Detector error", state: "alert" };
      if (frame.meta?.stale) return { text: "Updating detector…", state: "standby" };
      if (frame.meta?.starting) return { text: "Starting detector…", state: "standby" };
      return { text: "Detector standby", state: "standby" };
    }
    return { text: "Standby", state: "standby" };
  }
  switch (frame.mode) {
    case "active-control":
      return { text: "Active RL control", state: "active" };
    case "active-brake":
      return { text: "Visual brake active", state: "alert" };
    case "live-perception":
      return { text: "Live perception", state: "active" };
    case "manual-shadow":
      return { text: "Manual · Shadow net", state: "shadow" };
    default:
      return { text: "Shadow forward pass", state: "shadow" };
  }
}

function defaultSummaryText(frame) {
  if (!frame) return "Waiting for live telemetry frame…";
  const meta = frame.meta ?? {};
  if (frame.kind === "ppo") {
    const params = Number.isFinite(meta.parameterCount)
      ? meta.parameterCount.toLocaleString("en-US")
      : "13,708";
    const updates = Number.isFinite(meta.updates) ? `${meta.updates} upd` : "";
    const extra = meta.checkpointLabel ? ` · ${meta.checkpointLabel}` : "";
    return `${meta.inputCount ?? 567} obs → 24 tanh → 4 heads · ${params} params${updates ? ` · ${updates}` : ""}${extra} · Hover or click any neuron`;
  }
  if (frame.kind === "q-policy") {
    return `${meta.stateCount ?? 135} states × ${meta.actionCount ?? 14} maneuvers · Chosen: ${meta.selectedAction ?? "follow"} · Hover or click any node`;
  }
  if (frame.kind === "cv-vision") {
    if (!frame.available) {
      return "Pixel YOLOX-Tiny 416² FPN + Ground Kalman idle · Start detector for live activations";
    }
    return `${meta.detectionCount ?? 0} detections · ${meta.trackCount ?? 0} Kalman tracks${meta.decisionReason ? ` · ${meta.decisionReason}` : ""} · Hover or click any node`;
  }
  return "Hover or click any neuron to inspect weights and synaptic flux";
}

function computeLayerLayout(layers) {
  const bandTop = 44;
  const bandBottom = LOGICAL_HEIGHT - 18;
  const bandHeight = bandBottom - bandTop;

  return layers.map((layer, layerIndex) => {
    const nodes = layer?.nodes ?? [];
    const count = nodes.length;
    const x = COL_X[layerIndex] ?? (120 + layerIndex * 88);
    const minR = count >= 20 ? 3.3 : count >= 12 ? 3.9 : 4.6;
    const maxR = count >= 20 ? 6.8 : count >= 12 ? 7.8 : 9.2;

    if (count === 0) return [];
    if (count === 1) {
      const act = clamp(nodes[0].activation ?? 0, 0, 1);
      return [{ x, y: bandTop + bandHeight * 0.5, r: minR + (maxR - minR) * act ** 0.72, node: nodes[0] }];
    }

    const maxStep = count <= 5 ? 74 : count <= 9 ? 50 : 38;
    const rawStep = bandHeight / (count - 1);
    const step = count >= 14 ? rawStep : Math.min(maxStep, rawStep);
    const totalSpan = step * (count - 1);
    const startY = bandTop + (bandHeight - totalSpan) * 0.5;

    return nodes.map((node, nodeIndex) => {
      const act = clamp(node.activation ?? 0, 0, 1);
      const r = minR + (maxR - minR) * Math.pow(act, 0.72);
      return {
        x,
        y: startY + nodeIndex * step,
        r,
        maxR,
        node,
        layerIndex,
        nodeIndex,
      };
    });
  });
}

function selectEdgesForDrawing(edges, layerCount, focusNode) {
  const buckets = Array.from({ length: Math.max(0, layerCount - 1) }, () => []);
  for (let i = 0; i < edges.length; i++) {
    const edge = edges[i];
    if (
      edge &&
      Number.isInteger(edge.fromLayer) &&
      edge.fromLayer >= 0 &&
      edge.fromLayer < buckets.length &&
      Number.isFinite(edge.flux)
    ) {
      buckets[edge.fromLayer].push(edge);
    }
  }

  const drawList = [];
  for (let l = 0; l < buckets.length; l++) {
    const group = buckets[l];
    if (!group.length) continue;

    const sortedDesc = group
      .filter((e) => Math.abs(e.flux) > 1e-6)
      .sort((a, b) => Math.abs(b.flux) - Math.abs(a.flux));
    if (!sortedDesc.length) continue;

    const peakFlux = Math.abs(sortedDesc[0].flux);
    const refIndex = Math.min(3, sortedDesc.length - 1);
    const refFlux = Math.max(1e-6, Math.abs(sortedDesc[refIndex].flux), peakFlux * 0.35);

    const maxVisible = l === 0 ? 132 : 96;
    const minRatio = l === 0 ? 0.045 : 0.025;

    let chosen;
    if (focusNode) {
      const incident = [];
      const context = [];
      for (let i = 0; i < sortedDesc.length; i++) {
        const e = sortedDesc[i];
        const isConnected =
          (e.fromLayer === focusNode.layerIndex && e.fromIndex === focusNode.nodeIndex) ||
          (e.toLayer === focusNode.layerIndex && e.toIndex === focusNode.nodeIndex);
        if (isConnected) incident.push(e);
        else if (context.length < 48 && Math.abs(e.flux) / peakFlux >= 0.08) context.push(e);
      }
      chosen = [
        ...context.reverse().map((edge) => ({ edge, refFlux, spotlight: "dim" })),
        ...incident.reverse().map((edge) => ({ edge, refFlux, spotlight: "focus" })),
      ];
    } else {
      const top = [];
      for (let i = 0; i < sortedDesc.length && top.length < maxVisible; i++) {
        const e = sortedDesc[i];
        if (top.length < 18 || Math.abs(e.flux) / peakFlux >= minRatio) {
          top.push(e);
        }
      }
      chosen = top.reverse().map((edge) => ({ edge, refFlux, spotlight: "normal" }));
    }

    for (const item of chosen) drawList.push(item);
  }
  return drawList;
}

export function renderNeuralNetworkCanvas(ctx, frame, { focusNode = null } = {}) {
  const canvas = ctx.canvas;
  const dpr = Math.min(2, Math.max(1, Math.round((globalThis.devicePixelRatio || 1) * 100) / 100));
  const targetWidth = Math.round(LOGICAL_WIDTH * dpr);
  const targetHeight = Math.round(LOGICAL_HEIGHT * dpr);
  if (canvas.width !== targetWidth || canvas.height !== targetHeight) {
    canvas.width = targetWidth;
    canvas.height = targetHeight;
  }

  ctx.save();
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);

  // Deep obsidian-slate telemetry backdrop
  const bg = ctx.createLinearGradient(0, 0, 0, LOGICAL_HEIGHT);
  bg.addColorStop(0, "#0a1012");
  bg.addColorStop(0.5, "#0d1518");
  bg.addColorStop(1, "#090f11");
  ctx.fillStyle = bg;
  ctx.fillRect(0, 0, LOGICAL_WIDTH, LOGICAL_HEIGHT);

  const layers = frame?.layers ?? [];
  if (!layers.length) {
    ctx.restore();
    return [];
  }

  const layout = computeLayerLayout(layers);

  // Subtle vertical axis hairlines & column headers
  ctx.font = "600 11.5px Tahoma, Arial, sans-serif";
  ctx.textBaseline = "middle";
  for (let l = 0; l < layers.length; l++) {
    const x = COL_X[l] ?? (120 + l * 88);
    ctx.strokeStyle = "rgba(154, 198, 186, 0.05)";
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(x, 34);
    ctx.lineTo(x, LOGICAL_HEIGHT - 12);
    ctx.stroke();

    ctx.fillStyle = "#bfd5ce";
    ctx.textAlign = "center";
    ctx.fillText(layers[l].title ?? "", x, 19, l === 0 || l === layers.length - 1 ? 92 : 76);
  }

  // Synaptic edges (excitatory emerald +w·a, inhibitory amber -w·a)
  const edgesToDraw = selectEdgesForDrawing(frame.edges ?? [], layers.length, focusNode);
  ctx.lineCap = "round";
  for (let i = 0; i < edgesToDraw.length; i++) {
    const { edge, refFlux, spotlight } = edgesToDraw[i];
    const fromPos = layout[edge.fromLayer]?.[edge.fromIndex];
    const toPos = layout[edge.toLayer]?.[edge.toIndex];
    if (!fromPos || !toPos) continue;

    const norm = clamp(Math.abs(edge.flux) / refFlux, 0, 1);
    const curvedNorm = Math.pow(norm, 0.74);
    let alpha = 0.16 + 0.72 * curvedNorm;
    let width = 0.55 + 1.95 * curvedNorm;

    if (spotlight === "dim") {
      alpha *= 0.17;
      width *= 0.75;
    } else if (spotlight === "focus") {
      alpha = clamp(0.34 + 0.62 * curvedNorm, 0.34, 0.96);
      width = 0.95 + 2.15 * curvedNorm;
    }

    if (edge.flux >= 0) {
      ctx.strokeStyle = `rgba(44, 236, 134, ${alpha.toFixed(3)})`;
    } else {
      ctx.strokeStyle = `rgba(238, 138, 52, ${alpha.toFixed(3)})`;
    }
    ctx.lineWidth = width;
    ctx.beginPath();
    ctx.moveTo(fromPos.x, fromPos.y);
    ctx.lineTo(toPos.x, toPos.y);
    ctx.stroke();
  }

  // Neuron nodes + outer glow + labels
  const lastLayerIdx = layers.length - 1;
  for (let l = 0; l < layout.length; l++) {
    const col = layout[l];
    const isOutput = l === lastLayerIdx;

    for (let n = 0; n < col.length; n++) {
      const item = col[n];
      const { x, y, r, maxR, node } = item;
      const act = clamp(node.activation ?? 0, 0, 1);
      const rawVal = Number.isFinite(node.rawValue) ? node.rawValue : 0;
      const isSelected = Boolean(node.selected);
      const isFocused =
        focusNode && focusNode.layerIndex === l && focusNode.nodeIndex === n;

      const isPositiveOutput = isSelected || (act > 0.08 && rawVal > 0);
      const isCyanActive = isOutput ? isPositiveOutput : act > 0.045;

      // Soft cyan radial bloom for active neurons
      if (isCyanActive && act > 0.1) {
        const glowRadius = r * (2.05 + act * 0.75);
        const grad = ctx.createRadialGradient(x, y, r * 0.35, x, y, glowRadius);
        grad.addColorStop(0, `rgba(62, 234, 252, ${(0.18 + 0.24 * act).toFixed(3)})`);
        grad.addColorStop(1, "rgba(62, 234, 252, 0)");
        ctx.fillStyle = grad;
        ctx.beginPath();
        ctx.arc(x, y, glowRadius, 0, Math.PI * 2);
        ctx.fill();
      }

      // Winning / Active output emerald halo ring
      if (isSelected) {
        const ringR = r + 4.2;
        const ringGlow = ctx.createRadialGradient(x, y, r, x, y, ringR + 4.5);
        ringGlow.addColorStop(0, "rgba(50, 242, 146, 0.32)");
        ringGlow.addColorStop(1, "rgba(50, 242, 146, 0)");
        ctx.fillStyle = ringGlow;
        ctx.beginPath();
        ctx.arc(x, y, ringR + 4.5, 0, Math.PI * 2);
        ctx.fill();

        ctx.strokeStyle = "#32f292";
        ctx.lineWidth = 2.3;
        ctx.beginPath();
        ctx.arc(x, y, ringR, 0, Math.PI * 2);
        ctx.stroke();
      }

      // Neuron core body
      ctx.beginPath();
      ctx.arc(x, y, r, 0, Math.PI * 2);
      if (isCyanActive) {
        ctx.fillStyle = "#143740";
        ctx.fill();
        ctx.beginPath();
        ctx.arc(x, y, r, 0, Math.PI * 2);
        const cyanAlpha = isOutput ? 0.96 : clamp(0.55 + act * 0.45, 0.58, 1);
        ctx.fillStyle = `rgba(62, 234, 252, ${cyanAlpha.toFixed(3)})`;
        ctx.fill();

        if (act > 0.55 || isSelected) {
          ctx.beginPath();
          ctx.arc(x - r * 0.22, y - r * 0.22, Math.max(1.1, r * 0.34), 0, Math.PI * 2);
          ctx.fillStyle = "rgba(210, 253, 255, 0.55)";
          ctx.fill();
        }
      } else {
        ctx.fillStyle = "#3c484d";
        ctx.fill();
        ctx.strokeStyle = "#56676e";
        ctx.lineWidth = 1;
        ctx.stroke();
      }

      if (isFocused) {
        ctx.strokeStyle = "#eefbf8";
        ctx.lineWidth = 1.6;
        ctx.beginPath();
        ctx.arc(x, y, r + (isSelected ? 7 : 3.2), 0, Math.PI * 2);
        ctx.stroke();
      }

      // Layer-specific labels & numeric readouts
      if (l === 0) {
        ctx.font = "11px Tahoma, Arial, sans-serif";
        ctx.textAlign = "right";
        ctx.textBaseline = "middle";
        ctx.fillStyle = isFocused ? "#f2fbf8" : act > 0.14 ? "#d7eae4" : "#9ab0a9";
        ctx.fillText(node.label ?? "", x - maxR - 7, y, x - maxR - 11);
      } else if (l === 2 && col.length <= 6) {
        const caption = node.label ?? "";
        if (caption) {
          ctx.font = "10px Tahoma, Arial, sans-serif";
          ctx.textAlign = "center";
          ctx.textBaseline = "bottom";
          const tw = Math.min(76, ctx.measureText(caption).width);
          const pillY = y - r - 15;
          ctx.fillStyle = "rgba(10, 16, 18, 0.82)";
          ctx.fillRect(x - tw * 0.5 - 3, pillY, tw + 6, 12);
          ctx.fillStyle = isFocused ? "#eef9f5" : "#b5cdc6";
          ctx.fillText(caption, x, y - r - 4, 76);
        }
      } else if (isOutput) {
        const labelX = x + maxR + 8;
        const numDigits = Math.abs(rawVal) >= 10 ? 1 : 2;
        const valStr = formatSigned(rawVal, numDigits);
        ctx.font = `${isSelected ? "700 " : ""}11px Consolas, "Courier New", monospace`;
        const valWidth = ctx.measureText(valStr).width;
        const maxLabelW = Math.max(44, LOGICAL_WIDTH - 12 - valWidth - labelX);

        ctx.textAlign = "right";
        ctx.textBaseline = "middle";
        ctx.fillStyle = isSelected
          ? "#5cf5a8"
          : rawVal < -0.02
            ? "#e29a5c"
            : "#9db3ac";
        ctx.fillText(valStr, LOGICAL_WIDTH - 7, y);

        ctx.font = `${isSelected ? "600 " : ""}11px Tahoma, Arial, sans-serif`;
        ctx.textAlign = "left";
        ctx.fillStyle = isSelected ? "#eef9f4" : isCyanActive ? "#cfe2dc" : "#97aba4";
        ctx.fillText(node.label ?? "", labelX, y, maxLabelW);
      }
    }
  }

  ctx.restore();
  return layout;
}

function buildInspectorDetail(frame, layoutNode) {
  if (!frame || !layoutNode) return defaultSummaryText(frame);
  const { layerIndex, nodeIndex, node } = layoutNode;
  const layerTitle = frame.layers?.[layerIndex]?.title ?? `Layer ${layerIndex}`;
  const rawStr = formatSigned(node.rawValue ?? 0, 4);
  const biasPart = Number.isFinite(node.bias) ? ` · bias ${formatSigned(node.bias, 3)}` : "";
  const prePart = Number.isFinite(node.preActivation) ? ` · pre ${formatSigned(node.preActivation, 3)}` : "";

  const incoming = (frame.edges ?? [])
    .filter((e) => e.toLayer === layerIndex && e.toIndex === nodeIndex && Math.abs(e.flux) > 1e-4)
    .sort((a, b) => Math.abs(b.flux) - Math.abs(a.flux))
    .slice(0, 2)
    .map((e) => {
      const srcName = frame.layers?.[e.fromLayer]?.nodes?.[e.fromIndex]?.label ?? `#${e.fromIndex}`;
      return `${srcName} ${formatSigned(e.flux, 3)}`;
    });

  const incomingPart = incoming.length ? ` · Top flux: ${incoming.join(", ")}` : "";
  return `${layerTitle} · ${node.label}: val ${rawStr}${prePart}${biasPart}${incomingPart}`;
}

function ensurePanelDom(panel) {
  panel.classList.add("neural-net-panel");
  if (!panel.getAttribute("aria-labelledby")) {
    panel.setAttribute("aria-labelledby", "neuralNetTitle");
  }
  if (panel.querySelector("#neuralNetCanvas")) return;

  const header = document.createElement("header");
  header.className = "neural-net-head";

  const title = document.createElement("h2");
  title.id = "neuralNetTitle";
  title.textContent = "Neural network";

  const headRight = document.createElement("div");
  headRight.className = "neural-net-head-actions";

  const badge = document.createElement("span");
  badge.id = "neuralNetBadge";
  badge.className = "neural-net-badge";
  badge.dataset.state = "shadow";
  badge.textContent = "Shadow forward pass";

  const closeBtn = document.createElement("button");
  closeBtn.id = "neuralNetClose";
  closeBtn.className = "neural-net-close";
  closeBtn.type = "button";
  closeBtn.setAttribute("aria-label", "Close neural network");
  const svgNs = "http://www.w3.org/2000/svg";
  const svg = document.createElementNS(svgNs, "svg");
  svg.setAttribute("viewBox", "0 0 14 14");
  svg.setAttribute("width", "14");
  svg.setAttribute("height", "14");
  svg.setAttribute("aria-hidden", "true");
  const path = document.createElementNS(svgNs, "path");
  path.setAttribute("d", "M3 3l8 8M11 3l-8 8");
  path.setAttribute("stroke", "currentColor");
  path.setAttribute("stroke-width", "1.7");
  path.setAttribute("stroke-linecap", "round");
  svg.appendChild(path);
  closeBtn.appendChild(svg);

  headRight.append(badge, closeBtn);
  header.append(title, headRight);

  const tabBar = document.createElement("div");
  tabBar.className = "neural-net-tabs";
  tabBar.setAttribute("role", "tablist");
  tabBar.setAttribute("aria-label", "Neural network models");

  for (const spec of TAB_SPECS) {
    const tab = document.createElement("button");
    tab.type = "button";
    tab.setAttribute("role", "tab");
    tab.dataset.nnTab = spec.id;
    tab.setAttribute("aria-selected", String(spec.id === "ppo"));
    tab.tabIndex = spec.id === "ppo" ? 0 : -1;
    tab.textContent = spec.label;
    tabBar.appendChild(tab);
  }

  const subRow = document.createElement("div");
  subRow.className = "neural-net-subrow";

  const subtitle = document.createElement("p");
  subtitle.id = "neuralNetSubtitle";
  subtitle.className = "neural-net-subtitle";
  subtitle.textContent = "Shadow forward pass · Live sensors";

  const startCvBtn = document.createElement("button");
  startCvBtn.id = "neuralNetStartCvBtn";
  startCvBtn.className = "neural-net-start-cv";
  startCvBtn.type = "button";
  startCvBtn.hidden = true;
  startCvBtn.textContent = "Start detector";

  subRow.append(subtitle, startCvBtn);

  const canvasWrap = document.createElement("div");
  canvasWrap.className = "neural-net-stage";

  const canvas = document.createElement("canvas");
  canvas.id = "neuralNetCanvas";
  canvas.className = "neural-net-canvas";
  canvas.width = LOGICAL_WIDTH;
  canvas.height = LOGICAL_HEIGHT;
  canvas.setAttribute("role", "img");
  canvas.setAttribute("aria-label", "Live neural network activations and synaptic weights");
  canvasWrap.appendChild(canvas);

  const inspector = document.createElement("div");
  inspector.id = "neuralNetInspector";
  inspector.className = "neural-net-inspector";

  const hoverReadout = document.createElement("p");
  hoverReadout.id = "neuralNetHoverReadout";
  hoverReadout.className = "neural-net-readout";
  hoverReadout.textContent = "Hover or click any neuron to inspect activations and synaptic flux";
  inspector.appendChild(hoverReadout);

  const legend = document.createElement("div");
  legend.className = "neural-net-legend";
  legend.setAttribute("aria-label", "Graph legend");
  const legendItems = [
    ["excitatory", "Excitatory (+w·a)"],
    ["inhibitory", "Inhibitory (-w·a)"],
    ["neuron", "Neuron |a|"],
    ["active-output", "Active output"],
  ];
  for (const [mod, labelText] of legendItems) {
    const item = document.createElement("span");
    item.className = "neural-net-legend-item";
    const swatch = document.createElement("span");
    swatch.className = `neural-net-swatch neural-net-swatch--${mod}`;
    swatch.setAttribute("aria-hidden", "true");
    const text = document.createElement("span");
    text.textContent = labelText;
    item.append(swatch, text);
    legend.appendChild(item);
  }

  panel.replaceChildren(header, tabBar, subRow, canvasWrap, inspector, legend);
}

export function mountNeuralNetworkPanel({
  button = null,
  panel = null,
  onOpenChange = null,
  onTabChange = null,
  onStartDetector = null,
} = {}) {
  if (!panel) {
    throw new TypeError("mountNeuralNetworkPanel requires a panel element");
  }

  ensurePanelDom(panel);

  const badge = panel.querySelector("#neuralNetBadge");
  const closeBtn = panel.querySelector("#neuralNetClose");
  const subtitle = panel.querySelector("#neuralNetSubtitle");
  const startCvBtn = panel.querySelector("#neuralNetStartCvBtn");
  const canvas = panel.querySelector("#neuralNetCanvas");
  const hoverReadout = panel.querySelector("#neuralNetHoverReadout");
  const tabButtons = Array.from(panel.querySelectorAll("[data-nn-tab]"));
  const ctx = canvas.getContext("2d");

  let activeTab = "ppo";
  let lastFrame = null;
  let currentLayout = [];
  let hoveredNode = null;
  let pinnedNode = null;
  const cachedFrames = new Map();

  if (button) {
    button.setAttribute("aria-expanded", String(!panel.hidden));
    if (panel.id) button.setAttribute("aria-controls", panel.id);
  }

  function syncTabUi() {
    for (const tabBtn of tabButtons) {
      const selected = tabBtn.dataset.nnTab === activeTab;
      tabBtn.setAttribute("aria-selected", String(selected));
      tabBtn.tabIndex = selected ? 0 : -1;
    }
  }

  function resolveFocusNode() {
    const target = pinnedNode ?? hoveredNode;
    if (!target) return null;
    const found = currentLayout[target.layerIndex]?.[target.nodeIndex];
    return found ?? null;
  }

  function redrawCurrent() {
    if (panel.hidden || !lastFrame || !ctx) return;
    const focus = resolveFocusNode();
    currentLayout = renderNeuralNetworkCanvas(ctx, lastFrame, { focusNode: focus });

    const auth = authorityBadgeText(lastFrame);
    setText(badge, auth.text);
    if (badge) badge.dataset.state = auth.state;

    setText(subtitle, lastFrame.subtitle ?? "");
    if (startCvBtn) {
      const isStarting = Boolean(lastFrame.meta?.starting);
      const isEnabled = Boolean(lastFrame.meta?.enabled);
      startCvBtn.hidden = !(
        activeTab === "cv-vision" &&
        !isEnabled &&
        !lastFrame.available &&
        !isStarting &&
        typeof onStartDetector === "function"
      );
    }

    const updatedFocus = resolveFocusNode();
    setText(hoverReadout, buildInspectorDetail(lastFrame, updatedFocus));
  }

  function show(visible) {
    const nextOpen = Boolean(visible);
    if (nextOpen === !panel.hidden) return;
    panel.hidden = !nextOpen;
    if (button) {
      button.setAttribute("aria-expanded", String(nextOpen));
    }
    if (!nextOpen) {
      hoveredNode = null;
    } else if (lastFrame) {
      redrawCurrent();
    }
    onOpenChange?.(nextOpen);
  }

  function setTab(tabId) {
    if (!VALID_TABS.includes(tabId) || tabId === activeTab) return;
    activeTab = tabId;
    hoveredNode = null;
    pinnedNode = null;
    syncTabUi();
    lastFrame = cachedFrames.get(activeTab) ?? null;
    if (lastFrame && !panel.hidden) {
      redrawCurrent();
    } else if (!panel.hidden && startCvBtn) {
      const cvCached = cachedFrames.get("cv-vision");
      startCvBtn.hidden = !(
        activeTab === "cv-vision" &&
        !cvCached?.meta?.enabled &&
        !cvCached?.available &&
        !cvCached?.meta?.starting &&
        typeof onStartDetector === "function"
      );
    }
    onTabChange?.(activeTab);
  }

  function update(frameData) {
    if (panel.hidden || !frameData) return;

    if (Array.isArray(frameData.layers) && typeof frameData.kind === "string") {
      cachedFrames.set(frameData.kind, frameData);
      if (frameData.kind === activeTab) {
        lastFrame = frameData;
        redrawCurrent();
      }
      return;
    }

    if (typeof frameData === "object") {
      const candidates = [
        ["ppo", frameData.ppo],
        ["q-policy", frameData["q-policy"] ?? frameData.qPolicy],
        ["cv-vision", frameData["cv-vision"] ?? frameData.cvVision],
      ];
      for (const [kind, item] of candidates) {
        if (item && Array.isArray(item.layers)) {
          cachedFrames.set(kind, item);
        }
      }
      const next = cachedFrames.get(activeTab);
      if (next) {
        lastFrame = next;
        redrawCurrent();
      }
    }
  }

  function hitTestPointer(event) {
    if (!currentLayout.length) return null;
    const rect = canvas.getBoundingClientRect();
    if (!rect.width || !rect.height) return null;
    const lx = ((event.clientX - rect.left) * LOGICAL_WIDTH) / rect.width;
    const ly = ((event.clientY - rect.top) * LOGICAL_HEIGHT) / rect.height;

    let best = null;
    let bestDistSq = 15 * 15;
    for (let l = 0; l < currentLayout.length; l++) {
      const col = currentLayout[l];
      for (let n = 0; n < col.length; n++) {
        const item = col[n];
        const dx = lx - item.x;
        const dy = ly - item.y;
        const dSq = dx * dx + dy * dy;
        const hitR = Math.max(11, item.r + 5);
        if (dSq <= hitR * hitR && dSq < bestDistSq) {
          bestDistSq = dSq;
          best = { layerIndex: l, nodeIndex: n };
        }
      }
    }
    return best;
  }

  if (button) {
    button.addEventListener("click", () => show(panel.hidden));
  }
  closeBtn?.addEventListener("click", () => {
    show(false);
    button?.focus();
  });

  for (let i = 0; i < tabButtons.length; i++) {
    const tabBtn = tabButtons[i];
    tabBtn.addEventListener("click", () => setTab(tabBtn.dataset.nnTab));
    tabBtn.addEventListener("keydown", (event) => {
      let nextIdx = -1;
      if (event.key === "ArrowRight") nextIdx = (i + 1) % tabButtons.length;
      else if (event.key === "ArrowLeft") nextIdx = (i - 1 + tabButtons.length) % tabButtons.length;
      else if (event.key === "Home") nextIdx = 0;
      else if (event.key === "End") nextIdx = tabButtons.length - 1;
      if (nextIdx >= 0) {
        event.preventDefault();
        event.stopPropagation();
        const targetBtn = tabButtons[nextIdx];
        targetBtn.focus();
        setTab(targetBtn.dataset.nnTab);
      }
    });
  }

  startCvBtn?.addEventListener("click", async () => {
    if (typeof onStartDetector !== "function") return;
    startCvBtn.disabled = true;
    try {
      await onStartDetector();
    } finally {
      startCvBtn.disabled = false;
    }
  });

  canvas.addEventListener("pointermove", (event) => {
    if (panel.hidden || !lastFrame) return;
    const hit = hitTestPointer(event);
    const prevKey = hoveredNode ? `${hoveredNode.layerIndex}:${hoveredNode.nodeIndex}` : "";
    const nextKey = hit ? `${hit.layerIndex}:${hit.nodeIndex}` : "";
    if (prevKey !== nextKey) {
      hoveredNode = hit;
      canvas.style.cursor = hit ? "pointer" : "default";
      redrawCurrent();
    }
  });

  canvas.addEventListener("pointerleave", () => {
    if (hoveredNode) {
      hoveredNode = null;
      canvas.style.cursor = "default";
      redrawCurrent();
    }
  });

  canvas.addEventListener("click", (event) => {
    if (panel.hidden || !lastFrame) return;
    const hit = hitTestPointer(event);
    if (
      hit &&
      pinnedNode &&
      pinnedNode.layerIndex === hit.layerIndex &&
      pinnedNode.nodeIndex === hit.nodeIndex
    ) {
      pinnedNode = null;
    } else {
      pinnedNode = hit;
    }
    redrawCurrent();
  });

  const docRef = panel.ownerDocument ?? globalThis.document ?? null;
  const onEscapeKeydown = (event) => {
    if (event.key !== "Escape" || panel.hidden || event.defaultPrevented) return;
    if (event.target?.closest?.("#cityTools[open], #settingsPanel:not([hidden]), #inGamePhone:not([hidden])")) {
      return;
    }
    event.preventDefault();
    if (pinnedNode) {
      pinnedNode = null;
      redrawCurrent();
    } else {
      show(false);
      button?.focus();
    }
    event.stopPropagation();
  };
  if (docRef?.addEventListener) {
    docRef.addEventListener("keydown", onEscapeKeydown);
  } else {
    panel.addEventListener("keydown", onEscapeKeydown);
  }

  function diagnostics() {
    return {
      open: !panel.hidden,
      activeTab,
      available: Boolean(lastFrame?.available),
      controlAuthority: lastFrame?.mode ?? null,
      inputNodeCount: lastFrame?.layers?.[0]?.nodes?.length ?? 0,
      hiddenNeuronCount: lastFrame?.layers?.[1]?.nodes?.length ?? 0,
      headNodeCount: lastFrame?.layers?.[2]?.nodes?.length ?? 0,
      outputNodeCount: lastFrame?.layers?.[3]?.nodes?.length ?? 0,
      edgeCount: lastFrame?.edges?.length ?? 0,
      hiddenSample:
        lastFrame?.layers?.[1]?.nodes?.slice(0, 8).map((n) => Number((n.rawValue ?? 0).toFixed(6))) ?? null,
      outputs:
        lastFrame?.layers?.at(-1)?.nodes?.map((n) => ({
          label: n.label,
          value: Number((n.rawValue ?? 0).toFixed(4)),
          selected: Boolean(n.selected),
        })) ?? [],
    };
  }

  return {
    get open() {
      return !panel.hidden;
    },
    get activeTab() {
      return activeTab;
    },
    show,
    setTab,
    update,
    diagnostics,
  };
}
