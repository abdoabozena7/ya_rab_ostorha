// Boxes come only from Python's JPEG pixel detector, never World.actors.
function hasFrameIdentity(frame) {
  return typeof frame?.streamId === "string" && frame.streamId.length > 0 &&
    Number.isSafeInteger(frame.frameId) && frame.frameId >= 0;
}

export function isExactCameraFrame(displayed, result) {
  return hasFrameIdentity(displayed) && displayed.streamId === result?.streamId &&
    displayed.frameId === result.frameId;
}

export function createPerceptionOverlay({ canvas, status }) {
  const context = canvas.getContext("2d");
  const rawStatus = "Raw camera preview · no exact-frame observations";
  let visible = true;
  let latest = null;
  let displayed = null;
  let painted;
  let busy = false;
  let external = false;

  function draw() {
    const result = visible && isExactCameraFrame(displayed, latest) ? latest : null;
    if (result === painted) return;
    painted = result;
    if (result) {
      if (canvas.width !== result.width) canvas.width = result.width;
      if (canvas.height !== result.height) canvas.height = result.height;
    }
    context.clearRect(0, 0, canvas.width, canvas.height);
    if (!result) {
      if (latest) status.textContent = rawStatus;
      return;
    }
    status.textContent = `${result.model?.id ?? "Camera CV"} · ${result.detections.length} observed objects · ${result.latencyMs.toFixed(1)} ms`;
    for (const detection of result.detections) {
      const [x1, y1, x2, y2] = detection.box;
      const color = detection.label === "person" ? "#f0a830" : "#38b29a";
      context.strokeStyle = color;
      context.lineWidth = 2.25;
      context.strokeRect(x1, y1, x2 - x1, y2 - y1);
      const label = `${detection.label} ${Math.round(detection.confidence * 100)}%`;
      context.font = '700 12px "Bahnschrift", "Segoe UI", system-ui, sans-serif';
      const width = context.measureText(label).width + 10;
      context.fillStyle = "rgba(24, 21, 18, 0.90)";
      context.fillRect(x1, Math.max(0, y1 - 20), width, 20);
      context.fillStyle = color;
      context.fillText(label, x1 + 5, Math.max(15, y1 - 5));
    }
  }

  async function poll() {
    if (!visible || busy || external) return;
    busy = true;
    try {
      const response = await fetch("/api/detections", { cache: "no-store" });
      if (!response.ok) throw new Error("API unavailable");
      const data = await response.json();
      if (external) return;
      if (!data.available) {
        status.textContent =
          data.status === "disabled" ? "Pixel detector off" : "Pixel detector not installed";
      } else if (data.status === "error") {
        status.textContent = "Pixel detector error";
      } else {
        // The legacy endpoint has no browser stream identity and cannot label the live inset.
        status.textContent = rawStatus;
      }
    } catch {
      if (!external) status.textContent = "Pixel detection unavailable";
    } finally {
      busy = false;
    }
  }

  function setViewport({ x, y, width, height }) {
    canvas.style.left = `${x}px`;
    canvas.style.bottom = `${y}px`;
    canvas.style.width = `${width}px`;
    canvas.style.height = `${height}px`;
  }

  function setVisible(value) {
    visible = value;
    canvas.hidden = !value;
    if (!visible) displayed = null;
    draw();
  }
  function setDisplayedFrame(frame) {
    const identified = visible && hasFrameIdentity(frame);
    if (identified && isExactCameraFrame(displayed, frame)) return;
    if (!identified && !displayed) return;
    displayed = identified ? { streamId: frame.streamId, frameId: frame.frameId } : null;
    draw();
  }
  function setExternal(result) {
    external = true;
    latest = result;
    if (!result) status.textContent = "Camera observations unavailable";
    else if (!visible || !isExactCameraFrame(displayed, result)) status.textContent = rawStatus;
    draw();
  }

  draw();
  setInterval(poll, 500);
  poll();
  return {
    setViewport,
    setVisible,
    setDisplayedFrame,
    setExternal,
    draw,
    get latest() {
      return latest;
    },
  };
}
