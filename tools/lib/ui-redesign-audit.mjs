export const GROUPS = {
  manual: "driving", "self-driving": "driving", chase: "driving", "cairo-traffic": "driving",
  "ai-survive": "driving", emergency: "driving", "pf-exploration": "cinematic", "pf-selection": "cinematic",
  decision: "studio", "neural-net": "studio", director: "studio", settings: "studio", training: "studio",
};
export const COVERAGE_POLICY = "painted-dom-v2-without-world-effect-layers";
export const OPTIONAL_UI = [
  "body[data-ui-context]", "#uiModeChip", "#studioRail [data-studio-target]",
  "#menuGroupDrive", "#menuGroupStudio", "#menuGroupSettings", "#vehicleSpeedHudToggle", "#vehicleSpeedPanel",
  "#pfHud [data-pf=count]", "#pfHud [data-pf=latency]", "details#pfHudDetails", "details#emergencyHudOptions",
];
const HUD_SURFACES = [
  ".topbar .brand", "#districtHudBadge", "#tripLabel", ".topbar nav", "#cityTools[open] #cityToolItems",
  "#uiModeChip", "#chaseBar", "#chaosBar", "#emergencyHudBar", ".driving-hud", "#vehicleSpeedPanel",
  "#minimap", "#mapLabel", "#cameraLabel", "footer", "#pfHud", "#loadingStatus", "#pursuitTouch",
  "#studioRail", "#surviveIntroBanner", "#pursuitPanelHost", "#settingsPanel", "#inspectorPanel",
  "#neuralNetPanel", "#directorPanel", "#inGamePhone", "#driveSense", "#carPanel", "#peoplePanel",
  "#visionPanel", "#cameraScreen",
];

export async function auditUi(page, viewport) {
  return page.evaluate(({ width, height, surfaceSelectors, policy }) => {
    const cellSize = 4;
    const cols = Math.ceil(width / cellSize);
    const rows = Math.ceil(height / cellSize);
    const raster = new Uint8Array(cols * rows);
    const options = { opacityProperty: true, visibilityProperty: true };
    const visible = (el) => el.checkVisibility(options);
    const describe = (el) => el.id ? `#${el.id}` : el.classList.length
      ? `${el.localName}.${[...el.classList].slice(0, 2).join(".")}` : el.localName;
    const rect = (r) => ({ left: r.left, top: r.top, right: r.right, bottom: r.bottom });
    const area = ({ left, top, right, bottom }) => Math.max(0, right - left) * Math.max(0, bottom - top);
    const intersection = (a, b) => ({
      left: Math.max(a.left, b.left), top: Math.max(a.top, b.top),
      right: Math.min(a.right, b.right), bottom: Math.min(a.bottom, b.bottom),
    });
    const bounds = { left: 0, top: 0, right: width, bottom: height };
    const clipCache = new WeakMap();
    const styles = new WeakMap();
    const styleFor = (el) => {
      if (!styles.has(el)) styles.set(el, getComputedStyle(el));
      return styles.get(el);
    };
    function clipFor(el) {
      if (!el || el === document.documentElement || el === document.body) return bounds;
      if (clipCache.has(el)) return clipCache.get(el);
      const style = styleFor(el);
      const inherited = style.position === "fixed" ? bounds : clipFor(el.parentElement);
      const clipX = !["visible"].includes(style.overflowX) && style.display !== "inline";
      const clipY = !["visible"].includes(style.overflowY) && style.display !== "inline";
      const r = (clipX || clipY) ? el.getBoundingClientRect() : inherited;
      const clipped = intersection(inherited, {
        left: clipX ? r.left + el.clientLeft : inherited.left,
        top: clipY ? r.top + el.clientTop : inherited.top,
        right: clipX ? r.left + el.clientLeft + el.clientWidth : inherited.right,
        bottom: clipY ? r.top + el.clientTop + el.clientHeight : inherited.bottom,
      });
      clipCache.set(el, clipped);
      return clipped;
    }
    const parentClip = (el) => styleFor(el).position === "fixed" ? bounds : clipFor(el.parentElement);
    function paint(r, clip = bounds) {
      const hit = intersection(r, clip);
      if (!area(hit)) return false;
      const firstCol = Math.floor(hit.left / cellSize);
      const lastCol = Math.ceil(hit.right / cellSize);
      for (let y = Math.floor(hit.top / cellSize); y < Math.ceil(hit.bottom / cellSize); y++) {
        raster.fill(1, y * cols + firstCol, y * cols + lastCol);
      }
      return true;
    }
    const colorVisible = (value) => Boolean(value && value !== "transparent" &&
      !/(?:rgba\([^)]*,\s*0(?:\.0+)?|\/\s*0(?:\.0+)?%?)\)$/.test(value));
    const borderSides = [["Top", "top", "bottom", 1], ["Bottom", "bottom", "top", -1],
      ["Left", "left", "right", 1], ["Right", "right", "left", -1]];
    const surfaceSelector = surfaceSelectors.join(",");
    const fullViewport = (r) => r.left <= 1 && r.top <= 1 && r.right >= width - 1 && r.bottom >= height - 1;
    const hasBackground = (s) => colorVisible(s.backgroundColor) || s.backgroundImage !== "none" || s.boxShadow !== "none";
    const effectRoots = new Map();
    const clipped = [];
    const overflow = [];
    const snapshots = new Map();
    let paintedElements = 0;
    const range = document.createRange();
    for (const el of document.body.querySelectorAll("*")) {
      if (el.matches("canvas.scene,script,style,template,link,meta") ||
          (el instanceof SVGElement && el.localName !== "svg")) continue;
      if (el.parentElement && [...effectRoots.keys()].some((root) => root.contains(el))) continue;
      if (el.matches(".pursuit-strobe")) {
        const r = rect(el.getBoundingClientRect());
        effectRoots.set(el, { layer: describe(el), reason: "pursuit-strobe", pointerEvents: styleFor(el).pointerEvents,
          visible: visible(el) && area(r) > 0, mode: el.dataset.mode ?? null, rect: r });
        continue;
      }
      if (!visible(el)) continue;
      const r = rect(el.getBoundingClientRect());
      if (!area(r)) continue;
      const s = styleFor(el);
      const ownClip = parentClip(el);
      const effect = s.pointerEvents === "none" && fullViewport(intersection(r, ownClip)) &&
          !el.matches(surfaceSelector) && !el.querySelector(surfaceSelector) &&
          ((s.position === "fixed" || s.position === "absolute") || hasBackground(s));
      if (effect) {
        effectRoots.set(el, { layer: describe(el), reason: "viewport-pointer-transparent",
          pointerEvents: s.pointerEvents, visible: true, rect: r });
        continue;
      }
      const directText = [...el.childNodes].filter((n) => n.nodeType === Node.TEXT_NODE && n.data.trim());
      const isControl = el.matches("input:not([type=hidden]),select,textarea,button,progress,meter,[role=button]");
      const isSurface = el.matches(surfaceSelector);
      let paints = hasBackground(s) ||
        isControl || el.matches("svg,img,canvas,video");
      let inView = false;
      if (paints) {
        for (const box of el.getClientRects()) inView = paint(box, ownClip) || inView;
      }
      for (const [css, side, opposite, direction] of borderSides) {
        const thickness = parseFloat(s[`border${css}Width`]);
        if (!thickness || !colorVisible(s[`border${css}Color`]) || s[`border${css}Style`] === "none") continue;
        paints = true;
        inView = paint({ ...r, [opposite]: r[side] + direction * thickness }, ownClip) || inView;
      }
      if (colorVisible(s.color)) {
        for (const node of directText) {
          range.setStart(node, node.data.length - node.data.trimStart().length);
          range.setEnd(node, node.data.trimEnd().length);
          for (const textRect of range.getClientRects()) {
            paints = true;
            inView = paint(textRect, clipFor(el)) || inView;
          }
        }
      }
      if (inView) paintedElements++;
      if ((paints || isSurface) && area(intersection(r, ownClip)) < area(r) - 1) {
        const outside = [
          r.left < -1 && "left", r.top < -1 && "top", r.right > width + 1 && "right", r.bottom > height + 1 && "bottom",
        ].filter(Boolean);
        // Offscreen contents of an intentional scrolling drawer aren't viewport clipping.
        if (outside.length && (isSurface || area(intersection(r, ownClip)) > 0 ||
            el.matches("button,summary,[role=button]") && ownClip === bounds)) {
          clipped.push({ surface: describe(el), rect: r, outside });
        }
      }
      if (area(intersection(r, ownClip)) && el.clientWidth > 0 && el.scrollWidth > el.clientWidth + 1 &&
          (directText.length || el.matches("button,label,summary,[role=status],[role=button]"))) {
        overflow.push({ surface: describe(el), text: el.textContent.trim().slice(0, 130),
          scrollWidth: el.scrollWidth, clientWidth: el.clientWidth, overflowX: s.overflowX });
      }
      if (isSurface) {
        const rendered = intersection(r, ownClip);
        if (area(rendered) > 0) snapshots.set(el, rendered);
      }
    }
    let preview = null;
    const rd = window.sim.renderDiagnostics();
    const label = document.querySelector("#cameraLabel");
    if (rd.previewActive && label) {
      const r = label.getBoundingClientRect();
      if (r.width > 0) {
        preview = { left: r.left, top: r.bottom, right: r.right, bottom: r.bottom + r.width * 9 / 16 };
        paint(preview);
      }
    }
    const overlaps = [];
    const visibleSurfaces = [...snapshots];
    if (preview && area(intersection(preview, bounds))) visibleSurfaces.push([null, intersection(preview, bounds)]);
    for (const [i, [el, a]] of visibleSurfaces.entries()) {
      for (const [other, b] of visibleSurfaces.slice(i + 1)) {
        if (el && other && (el.contains(other) || other.contains(el))) continue;
        const pixelArea = area(intersection(a, b));
        if (pixelArea > 16 && pixelArea < Math.min(area(a), area(b)) - 1) {
          overlaps.push({ a: el ? describe(el) : "camera-preview", b: other ? describe(other) : "camera-preview",
            areaPx2: Math.round(pixelArea * 10) / 10 });
        }
      }
    }
    let coveredPx2 = 0;
    let coveredCells = 0;
    for (const [i, value] of raster.entries()) {
      if (!value) continue;
      coveredCells++;
      coveredPx2 += Math.min(cellSize, width - i % cols * cellSize) *
        Math.min(cellSize, height - Math.floor(i / cols) * cellSize);
    }
    return {
      viewport: { width, height, innerWidth, innerHeight, devicePixelRatio },
      context: document.body.dataset.uiContext ?? null,
      coverage: { policy, fraction: coveredPx2 / (width * height), coveredCells, totalCells: cols * rows, coveredPx2,
        cellSize, paintedElements, preview, previewActive: rd.previewActive, frontPreviewRenders: rd.frontPreviewRenders },
      audit: { surfaces: visibleSurfaces.map(([el, r]) => ({ name: el ? describe(el) : "camera-preview", rect: r })),
        overlaps, clipped, textOverflow: overflow, effectLayers: [...effectRoots.values()] },
    };
  }, { width: viewport.width, height: viewport.height, surfaceSelectors: HUD_SURFACES, policy: COVERAGE_POLICY });
}

export function summarizeCoverage(captures) {
  return Object.fromEntries(["driving", "cinematic", "studio"].map((group) => {
    const shots = Object.values(captures).filter((shot) => shot.group === group && shot.status === "captured" && !shot.supplemental);
    const mean = (items) => items.length ? items.reduce((sum, item) => sum + item.coverage.fraction, 0) / items.length : null;
    return [group, { captures: shots.length, mean: mean(shots), live: shots.filter((shot) => shot.evidence === "live").length,
      byViewport: Object.fromEntries([...new Set(shots.map((shot) => shot.viewport))].map((viewport) => {
        const matching = shots.filter((shot) => shot.viewport === viewport);
        return [viewport, { count: matching.length, mean: mean(matching) }];
      })) }];
  }));
}

export function compareSequences(before, after) {
  if (!Array.isArray(before) || !Array.isArray(after) || !before.length || !after.length) {
    return { status: "unavailable", firstDivergence: null };
  }
  for (let i = 0; i < Math.max(before.length, after.length); i++) {
    if (JSON.stringify(before[i]) !== JSON.stringify(after[i])) {
      return { status: "diverged", firstDivergence: { index: i, before: before[i] ?? null, after: after[i] ?? null } };
    }
  }
  return { status: "identical", comparedSteps: before.length, firstDivergence: null };
}
