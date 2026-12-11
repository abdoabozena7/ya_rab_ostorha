const LOGICAL_WIDTH = 520;
const LOGICAL_HEIGHT = 540;
const VALID_TABS = Object.freeze(["ppo", "q-policy", "cv-vision", "emergency-gru"]);
const TAB_SPECS = Object.freeze([
  { id: "ppo", label: "RL · PPO Network" },
  { id: "q-policy", label: "RL · Q-Policy" },
  { id: "cv-vision", label: "CV · Vision Net" },
  { id: "emergency-gru", label: "Emergency · GRU" },
]);
const COL_X = Object.freeze([132, 214, 294, 366]);
const FONT_CONDENSED_BOLD =
  '700 13.5px "Bahnschrift SemiCondensed", "Bahnschrift", "DIN Condensed", "Franklin Gothic Medium", "Segoe UI", sans-serif';
const FONT_CONDENSED_REG =
  '600 13px "Bahnschrift SemiCondensed", "Bahnschrift", "DIN Condensed", "Segoe UI", sans-serif';
const FONT_HEADER =
  '700 14px "Bahnschrift SemiCondensed", "Bahnschrift", "DIN Condensed", "Franklin Gothic Medium", "Segoe UI", sans-serif';
const FONT_MONO_BOLD = '700 12.5px "Cascadia Mono", Consolas, monospace';
const FONT_MONO_REG = '600 12px "Cascadia Mono", Consolas, monospace';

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

function resolvePpoHeadCount(frame) {
  const meta = frame?.meta;
  if (Number.isFinite(meta?.headCount) && meta.headCount > 0) return meta.headCount;
  const layers = frame?.layers;
  if (!Array.isArray(layers)) return 4;
  const namedHeads = layers.find((layer) => layer?.id === "heads" || /^Heads\b/i.test(layer?.title ?? ""));
  if (namedHeads?.nodes?.length > 0) return namedHeads.nodes.length;
  if (layers[3]?.id !== "output" && layers[3]?.nodes?.length > 0 && layers[3].nodes.length <= 6) {
    return layers[3].nodes.length;
  }
  if (layers[2]?.nodes?.length > 0 && layers[2]?.id !== "output") return layers[2].nodes.length;
  return 4;
}

function defaultSummaryText(frame) {
  if (!frame) return "Waiting for live telemetry frame…";
  const meta = frame.meta ?? {};
  if (frame.kind === "ppo") {
    const headCount = resolvePpoHeadCount(frame);
    const hiddenCount = Number.isFinite(meta.hiddenCount) && meta.hiddenCount > 0
      ? meta.hiddenCount
      : 24;
    const params = Number.isFinite(meta.parameterCount)
      ? meta.parameterCount.toLocaleString("en-US")
      : "14,116";
    const updates = Number.isFinite(meta.updates) ? `${meta.updates} upd` : "";
    const tactical = typeof meta.tacticalMode === "string" && meta.tacticalMode
      ? ` · ${meta.tacticalMode}`
      : "";
    const extra = meta.checkpointLabel ? ` · ${meta.checkpointLabel}` : "";
    return `${meta.inputCount ?? 583} obs → ${hiddenCount} tanh → ${headCount} heads · ${params} params${updates ? ` · ${updates}` : ""}${tactical}${extra} · Hover or click any neuron`;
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
  if (frame.kind === "emergency-gru") {
    if (!frame.available) {
      return meta.checkpointLabel ?? "Emergency 4×48 Temporal GRU Actor-Critic loading…";
    }
    return `192 temporal obs → 96→64 tanh + 32 GRU → 15 strategies + V + 4 risks · ${meta.updates ?? 126} upd · ${meta.fsmState ?? "MANUAL"} · ${meta.selectedStrategy ?? "HOLD"}`;
  }
  return "Hover or click any neuron to inspect weights and synaptic flux";
}

function computeLayerLayout(layers) {
  const bandTop = 50;
  const bandBottom = LOGICAL_HEIGHT - 16;
  const bandHeight = bandBottom - bandTop;

  return layers.map((layer, layerIndex) => {
    const nodes = layer?.nodes ?? [];
    const count = nodes.length;
    const x = COL_X[layerIndex] ?? (128 + layerIndex * 82);
    const minR = count >= 20 ? 3.2 : count >= 12 ? 3.8 : 4.8;
    const maxR = count >= 20 ? 6.4 : count >= 12 ? 7.4 : 9.0;

    if (count === 0) return [];
    if (count === 1) {
      const act = clamp(nodes[0].activation ?? 0, 0, 1);
      return [{
        x,
        y: bandTop + bandHeight * 0.5,
        r: minR + (maxR - minR) * act ** 0.72,
        maxR,
        node: nodes[0],
        layerIndex,
        nodeIndex: 0,
      }];
    }

    const maxStep = count <= 5 ? 92 : count <= 9 ? 54 : 38;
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

function edgeRankScore(edge) {
  const absFlux = Math.abs(edge?.flux ?? 0);
  const absWeight = Math.abs(edge?.weight ?? 0);
  if (absFlux <= 1e-6) return 0;
  return absFlux * (1 + 0.14 * Math.min(2.5, absWeight));
}

function resolveBucketBudgets(bucketCount) {
  // Keep total active pathways across the entire network in ~44-52 range (strictly within 40-56)
  if (bucketCount <= 0) return [];
  if (bucketCount === 1) return [46];
  if (bucketCount === 2) return [28, 20];
  if (bucketCount === 3) return [24, 14, 10];
  const base = Math.max(8, Math.floor(48 / bucketCount));
  return Array.from({ length: bucketCount }, (_, idx) => (idx === 0 ? base + 6 : base));
}

function selectEdgesForDrawing(edges, layers, focusNode) {
  const layerCount = layers.length;
  const bucketCount = Math.max(0, layerCount - 1);
  const buckets = Array.from({ length: bucketCount }, () => []);
  for (let i = 0; i < edges.length; i++) {
    const edge = edges[i];
    if (
      edge &&
      Number.isInteger(edge.fromLayer) &&
      edge.fromLayer >= 0 &&
      edge.fromLayer < bucketCount &&
      Number.isFinite(edge.flux)
    ) {
      buckets[edge.fromLayer].push(edge);
    }
  }

  if (focusNode) {
    const focusedDraw = [];
    for (let l = 0; l < bucketCount; l++) {
      const sortedDesc = buckets[l]
        .filter((e) => Math.abs(e.flux) > 1e-6)
        .sort((a, b) => edgeRankScore(b) - edgeRankScore(a));
      if (!sortedDesc.length) continue;
      const peakFlux = Math.abs(sortedDesc[0].flux);
      const refFlux = Math.max(1e-6, Math.abs(sortedDesc[Math.min(3, sortedDesc.length - 1)].flux), peakFlux * 0.35);
      const incident = [];
      const context = [];
      for (let i = 0; i < sortedDesc.length; i++) {
        const e = sortedDesc[i];
        const isConnected =
          (e.fromLayer === focusNode.layerIndex && e.fromIndex === focusNode.nodeIndex) ||
          (e.toLayer === focusNode.layerIndex && e.toIndex === focusNode.nodeIndex);
        if (isConnected) incident.push(e);
        else if (context.length < 10 && Math.abs(e.flux) / peakFlux >= 0.14) context.push(e);
      }
      for (const edge of context.reverse()) focusedDraw.push({ edge, refFlux, spotlight: "ghost" });
      for (const edge of incident.slice(0, 18).reverse()) focusedDraw.push({ edge, refFlux, spotlight: "focus" });
    }
    return focusedDraw;
  }

  // Backward-coherent pathway pruning: guarantee top 2-3 incoming edges per active head/hidden/output node
  const budgets = resolveBucketBudgets(bucketCount);
  const priorityTargets = Array.from({ length: layerCount }, () => new Set());
  const outNodes = layers[layerCount - 1]?.nodes ?? [];
  const rankedOutputs = outNodes
    .map((node, idx) => ({ idx, node, score: (node.selected ? 2 : 0) + (node.activation ?? 0) }))
    .filter((item) => item.node.selected || (item.node.activation ?? 0) > 0.05)
    .sort((a, b) => b.score - a.score)
    .slice(0, 6);
  for (const item of rankedOutputs) priorityTargets[layerCount - 1].add(item.idx);

  const perBucketChosen = Array.from({ length: bucketCount }, () => ({ active: [], ghost: [], refFlux: 1 }));
  for (let l = bucketCount - 1; l >= 0; l--) {
    const sortedDesc = buckets[l]
      .filter((e) => Math.abs(e.flux) > 1e-6)
      .sort((a, b) => edgeRankScore(b) - edgeRankScore(a));
    if (!sortedDesc.length) continue;

    const peakFlux = Math.abs(sortedDesc[0].flux);
    const refIndex = Math.min(3, sortedDesc.length - 1);
    const refFlux = Math.max(1e-6, Math.abs(sortedDesc[refIndex].flux), peakFlux * 0.35);
    const maxActive = budgets[l] ?? 16;
    const minRatio = l === 0 ? 0.09 : 0.06;

    const targetNodes = layers[l + 1]?.nodes ?? [];
    if (priorityTargets[l + 1].size === 0 || targetNodes.length <= 6) {
      const topTargetCap = targetNodes.length <= 6 ? targetNodes.length : 8;
      const activeTargets = targetNodes
        .map((node, idx) => ({ idx, act: node.selected ? 2 : (node.activation ?? 0) }))
        .filter((t) => t.act > 0.04)
        .sort((a, b) => b.act - a.act)
        .slice(0, topTargetCap);
      for (const t of activeTargets) priorityTargets[l + 1].add(t.idx);
    }

    const pickedSet = new Set();
    const activeEdges = [];
    const incomingQuota = targetNodes.length <= 6 ? 3 : 2;
    const incomingCounts = new Map();

    // Pass 1: top 2-3 incoming edges for each active target neuron/head
    for (let i = 0; i < sortedDesc.length && activeEdges.length < maxActive; i++) {
      const e = sortedDesc[i];
      if (!priorityTargets[l + 1].has(e.toIndex)) continue;
      const used = incomingCounts.get(e.toIndex) ?? 0;
      if (used >= incomingQuota) continue;
      if (used > 0 && Math.abs(e.flux) / peakFlux < minRatio * 0.65) continue;
      pickedSet.add(e);
      activeEdges.push(e);
      incomingCounts.set(e.toIndex, used + 1);
      priorityTargets[l].add(e.fromIndex);
    }

    // Pass 2: fill remaining layer budget with strongest global pathways
    for (let i = 0; i < sortedDesc.length && activeEdges.length < maxActive; i++) {
      const e = sortedDesc[i];
      if (pickedSet.has(e)) continue;
      if (activeEdges.length >= 6 && Math.abs(e.flux) / peakFlux < minRatio) continue;
      pickedSet.add(e);
      activeEdges.push(e);
      priorityTargets[l].add(e.fromIndex);
    }

    // Pass 3: keep only a few ultra-faint background structural edges (alpha <= 0.04); cull the rest
    const ghostEdges = [];
    const maxGhost = l === 0 ? 6 : 4;
    for (let i = 0; i < sortedDesc.length && ghostEdges.length < maxGhost; i++) {
      const e = sortedDesc[i];
      if (!pickedSet.has(e)) ghostEdges.push(e);
    }

    activeEdges.sort((a, b) => edgeRankScore(a) - edgeRankScore(b));
    perBucketChosen[l] = { active: activeEdges, ghost: ghostEdges, refFlux };
  }

  const drawList = [];
  for (let l = 0; l < bucketCount; l++) {
    const { active, ghost, refFlux } = perBucketChosen[l];
    for (const edge of ghost) drawList.push({ edge, refFlux, spotlight: "ghost" });
    for (const edge of active) drawList.push({ edge, refFlux, spotlight: "normal" });
  }
  return drawList;
}

function traceSynapticCurve(ctx, x0, y0, x1, y1) {
  const dx = x1 - x0;
  ctx.beginPath();
  ctx.moveTo(x0, y0);
  if (typeof ctx.bezierCurveTo === "function") {
    const ctrl = dx * 0.48;
    ctx.bezierCurveTo(x0 + ctrl, y0, x1 - ctrl, y1, x1, y1);
  } else {
    const stub = Math.min(14, Math.abs(dx) * 0.22) * Math.sign(dx || 1);
    ctx.lineTo(x0 + stub, y0);
    ctx.lineTo(x1 - stub, y1);
    ctx.lineTo(x1, y1);
  }
  ctx.stroke();
}

function drawHaloText(ctx, text, x, y, {
  font = FONT_CONDENSED_BOLD,
  color = "#ede4d3",
  align = "left",
  baseline = "middle",
  maxWidth = undefined,
  pill = false,
  pillBorder = null,
} = {}) {
  if (!text) return;
  ctx.font = font;
  ctx.textAlign = align;
  ctx.textBaseline = baseline;

  const measured = ctx.measureText(text).width;
  const drawW = maxWidth !== undefined ? Math.min(maxWidth, measured) : measured;

  if (pill) {
    const padX = 5;
    const pillH = 15.5;
    let rx = x - padX;
    if (align === "center") rx = x - drawW * 0.5 - padX;
    else if (align === "right") rx = x - drawW - padX;
    let ry = y - pillH * 0.5;
    if (baseline === "bottom") ry = y - pillH + 1;
    else if (baseline === "top") ry = y - 1;

    ctx.fillStyle = "rgba(17, 15, 13, 0.94)";
    ctx.fillRect(rx, ry, drawW + padX * 2, pillH);
    if (pillBorder) {
      ctx.strokeStyle = pillBorder;
      ctx.lineWidth = 1;
      ctx.strokeRect(rx, ry, drawW + padX * 2, pillH);
    }
  }

  if (typeof ctx.strokeText === "function") {
    ctx.lineJoin = "round";
    ctx.miterLimit = 2;
    ctx.strokeStyle = "rgba(15, 13, 11, 0.96)";
    ctx.lineWidth = 3.2;
    if (maxWidth !== undefined) ctx.strokeText(text, x, y, maxWidth);
    else ctx.strokeText(text, x, y);
  }

  ctx.fillStyle = color;
  if (maxWidth !== undefined) ctx.fillText(text, x, y, maxWidth);
  else ctx.fillText(text, x, y);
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

  // Matte warm-espresso instrument well backdrop + dedicated top column header bar
  const bg = ctx.createLinearGradient(0, 0, 0, LOGICAL_HEIGHT);
  bg.addColorStop(0, "#151311");
  bg.addColorStop(0.5, "#191714");
  bg.addColorStop(1, "#131110");
  ctx.fillStyle = bg;
  ctx.fillRect(0, 0, LOGICAL_WIDTH, LOGICAL_HEIGHT);

  ctx.fillStyle = "rgba(14, 12, 10, 0.72)";
  ctx.fillRect(0, 0, LOGICAL_WIDTH, 34);
  ctx.strokeStyle = "rgba(216, 202, 178, 0.16)";
  ctx.lineWidth = 1;
  ctx.beginPath();
  ctx.moveTo(8, 34);
  ctx.lineTo(LOGICAL_WIDTH - 8, 34);
  ctx.stroke();

  const layers = frame?.layers ?? [];
  if (!layers.length) {
    ctx.restore();
    return [];
  }

  const layout = computeLayerLayout(layers);

  // Crisp sandstone instrument axis hairlines (strictly below header bar)
  for (let l = 0; l < layers.length; l++) {
    const x = COL_X[l] ?? (128 + l * 82);
    ctx.strokeStyle = "rgba(216, 202, 178, 0.11)";
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(x, 38);
    ctx.lineTo(x, LOGICAL_HEIGHT - 10);
    ctx.stroke();
  }

  // Ranked synaptic pathways (top ~48 active Bezier traces; background capped at alpha <= 0.034)
  const edgesToDraw = selectEdgesForDrawing(frame.edges ?? [], layers, focusNode);
  ctx.lineCap = "round";
  for (let i = 0; i < edgesToDraw.length; i++) {
    const { edge, refFlux, spotlight } = edgesToDraw[i];
    const fromPos = layout[edge.fromLayer]?.[edge.fromIndex];
    const toPos = layout[edge.toLayer]?.[edge.toIndex];
    if (!fromPos || !toPos) continue;

    const norm = clamp(Math.abs(edge.flux) / refFlux, 0, 1);
    const curvedNorm = Math.pow(norm, 0.78);
    let alpha;
    let width;

    if (spotlight === "ghost") {
      alpha = clamp(0.018 + 0.016 * curvedNorm, 0.018, 0.034);
      width = 0.55;
    } else if (spotlight === "focus") {
      alpha = clamp(0.38 + 0.58 * curvedNorm, 0.38, 0.96);
      width = 0.95 + 2.20 * curvedNorm;
    } else {
      alpha = 0.18 + 0.72 * curvedNorm;
      width = 0.65 + 2.05 * curvedNorm;
    }

    if (edge.flux >= 0) {
      ctx.strokeStyle = `rgba(240, 168, 48, ${alpha.toFixed(3)})`;
    } else {
      ctx.strokeStyle = `rgba(116, 162, 214, ${alpha.toFixed(3)})`;
    }
    ctx.lineWidth = width;
    const xStart = fromPos.x + fromPos.r * 0.85;
    const xEnd = toPos.x - toPos.r * 0.85;
    traceSynapticCurve(ctx, xStart, fromPos.y, xEnd, toPos.y);
  }

  // Pass 3: Neuron node cores, warm instrument auras & Signal Orange winning output rings
  const lastLayerIdx = layers.length - 1;
  for (let l = 0; l < layout.length; l++) {
    const col = layout[l];
    const isOutput = l === lastLayerIdx;

    for (let n = 0; n < col.length; n++) {
      const item = col[n];
      const { x, y, r, node } = item;
      const act = clamp(node.activation ?? 0, 0, 1);
      const rawVal = Number.isFinite(node.rawValue) ? node.rawValue : 0;
      const isSelected = Boolean(node.selected);
      const isFocused =
        focusNode && focusNode.layerIndex === l && focusNode.nodeIndex === n;

      const isPositiveOutput = isSelected || (act > 0.08 && rawVal > 0);
      const isActiveNode = isOutput ? isPositiveOutput : act > 0.045;

      if (isActiveNode && act > 0.18) {
        const glowRadius = r * (1.70 + act * 0.50);
        const grad = ctx.createRadialGradient(x, y, r * 0.4, x, y, glowRadius);
        grad.addColorStop(0, `rgba(240, 168, 48, ${(0.11 + 0.16 * act).toFixed(3)})`);
        grad.addColorStop(1, "rgba(240, 168, 48, 0)");
        ctx.fillStyle = grad;
        ctx.beginPath();
        ctx.arc(x, y, glowRadius, 0, Math.PI * 2);
        ctx.fill();
      }

      if (isSelected) {
        const ringR = r + 3.8;
        const ringGlow = ctx.createRadialGradient(x, y, r, x, y, ringR + 3.8);
        ringGlow.addColorStop(0, "rgba(232, 93, 42, 0.28)");
        ringGlow.addColorStop(1, "rgba(232, 93, 42, 0)");
        ctx.fillStyle = ringGlow;
        ctx.beginPath();
        ctx.arc(x, y, ringR + 3.8, 0, Math.PI * 2);
        ctx.fill();

        ctx.strokeStyle = "#e85d2a";
        ctx.lineWidth = 2.2;
        ctx.beginPath();
        ctx.arc(x, y, ringR, 0, Math.PI * 2);
        ctx.stroke();
      }

      ctx.beginPath();
      ctx.arc(x, y, r, 0, Math.PI * 2);
      if (isActiveNode) {
        ctx.fillStyle = "#2b2620";
        ctx.fill();
        ctx.beginPath();
        ctx.arc(x, y, r, 0, Math.PI * 2);
        const ivoryAlpha = isOutput ? 0.98 : clamp(0.56 + act * 0.44, 0.56, 1);
        ctx.fillStyle = `rgba(246, 239, 226, ${ivoryAlpha.toFixed(3)})`;
        ctx.fill();

        if (act > 0.6 || isSelected) {
          ctx.beginPath();
          ctx.arc(x, y, r, 0, Math.PI * 2);
          ctx.strokeStyle = isSelected ? "#f0a830" : "rgba(240, 168, 48, 0.55)";
          ctx.lineWidth = 1;
          ctx.stroke();
        }
      } else {
        ctx.fillStyle = "#25211d";
        ctx.fill();
        ctx.strokeStyle = "#595044";
        ctx.lineWidth = 1;
        ctx.stroke();
      }

      if (isFocused) {
        ctx.strokeStyle = "#f6efe2";
        ctx.lineWidth = 1.7;
        ctx.beginPath();
        ctx.arc(x, y, r + (isSelected ? 6.6 : 3.2), 0, Math.PI * 2);
        ctx.stroke();
      }
    }
  }

  // Pass 4: Dedicated Top-Most Column Headers & Halo-Backed Node Labels (zero wire strike-through!)
  for (let l = 0; l < layers.length; l++) {
    const x = COL_X[l] ?? (128 + l * 82);
    const headerAlign = l === 0 ? "right" : l === lastLayerIdx ? "left" : "center";
    const headerX = l === 0 ? x + 6 : l === lastLayerIdx ? x - 6 : x;
    drawHaloText(ctx, layers[l].title ?? "", headerX, 17.5, {
      font: FONT_HEADER,
      color: "#dfd2bc",
      align: headerAlign,
      baseline: "middle",
      maxWidth: l === 0 ? 126 : l === lastLayerIdx ? 136 : 80,
    });
  }

  for (let l = 0; l < layout.length; l++) {
    const col = layout[l];
    const isOutput = l === lastLayerIdx;

    for (let n = 0; n < col.length; n++) {
      const { x, y, maxR, node } = col[n];
      const act = clamp(node.activation ?? 0, 0, 1);
      const rawVal = Number.isFinite(node.rawValue) ? node.rawValue : 0;
      const isSelected = Boolean(node.selected);
      const isFocused =
        focusNode && focusNode.layerIndex === l && focusNode.nodeIndex === n;
      const isPositiveOutput = isSelected || (act > 0.08 && rawVal > 0);
      const isActiveNode = isOutput ? isPositiveOutput : act > 0.045;

      if (l === 0) {
        const labelX = x - maxR - 8;
        drawHaloText(ctx, node.label ?? "", labelX, y, {
          font: isFocused || act > 0.22 ? FONT_CONDENSED_BOLD : FONT_CONDENSED_REG,
          color: isFocused ? "#fff8ec" : act > 0.14 ? "#f3ead9" : "#c2b39b",
          align: "right",
          baseline: "middle",
          maxWidth: Math.max(64, labelX - 6),
        });
      } else if (!isOutput && col.length <= 6) {
        const caption = node.label ?? "";
        if (caption) {
          drawHaloText(ctx, caption, x, y - maxR - 6, {
            font: FONT_CONDENSED_BOLD,
            color: isFocused ? "#fff8ec" : act > 0.12 ? "#f6efe2" : "#d8cab2",
            align: "center",
            baseline: "bottom",
            maxWidth: 74,
            pill: true,
            pillBorder: isFocused
              ? "rgba(235, 164, 56, 0.62)"
              : "rgba(216, 202, 178, 0.28)",
          });
        }
      } else if (isOutput) {
        const labelX = x + maxR + 8;
        const numDigits = Math.abs(rawVal) >= 10 ? 1 : 2;
        const valStr = formatSigned(rawVal, numDigits);
        ctx.font = isSelected ? FONT_MONO_BOLD : FONT_MONO_REG;
        const valWidth = ctx.measureText(valStr).width;
        const maxLabelW = Math.max(48, LOGICAL_WIDTH - 12 - valWidth - labelX);

        drawHaloText(ctx, valStr, LOGICAL_WIDTH - 6, y, {
          font: isSelected ? FONT_MONO_BOLD : FONT_MONO_REG,
          color: isSelected
            ? "#f7c568"
            : rawVal < -0.02
              ? "#94bef0"
              : "#cfc1aa",
          align: "right",
          baseline: "middle",
        });

        drawHaloText(ctx, node.label ?? "", labelX, y, {
          font: isSelected || isActiveNode ? FONT_CONDENSED_BOLD : FONT_CONDENSED_REG,
          color: isSelected ? "#fff8ec" : isActiveNode ? "#f3ead9" : "#c2b39b",
          align: "left",
          baseline: "middle",
          maxWidth: maxLabelW,
        });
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
