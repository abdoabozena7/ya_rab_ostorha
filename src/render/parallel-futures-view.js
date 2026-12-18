/**
 * Parallel Futures ghost renderer (overlay pass).
 *
 * Draws the emergency intelligence's candidate futures as translucent versions of the player's real
 * vehicle travelling along the ACTUAL candidate trajectories recorded in a `parallel-futures-trace-v1`
 * planning trace. Nothing here invents candidates, positions or verdicts: every ghost maps 1:1 to a trace
 * candidate id and is placed by interpolating that candidate's `predictedEgo`; verdict colours stay neutral
 * until the director reveals them; the selected future solidifies only once `frame.selectedId` is set.
 *
 * The overlay `scene` is intentionally NOT part of the world view scene. The host renders it once per
 * frame AFTER the cinematic post pass (renderer.autoClear = false, same camera, canvas target) and passes
 * the post scene target's depth texture through `setDepthSource` so ghosts behind real geometry collapse
 * to a faint x-ray outline. Clean sensor passes and reflections never see it.
 */
import * as THREE from "three";
import { mergeGeometries } from "three/addons/utils/BufferGeometryUtils.js";
import {
  PF_TRACE_SAMPLE_S,
  classifyCandidateVerdict,
  validatePlanningTrace,
} from "../reinforcement/parallel-futures-contracts.js";
import { CEL_GLOBAL_UNIFORMS } from "./cel-shader.js";
import { createKingLongModel } from "./king-long-model.js";
import { createSuvModel } from "./suv-model.js";

export const PF_VIEW_VERSION = "parallel-futures-view-v1";

export const PF_VIEW_LIMITS = Object.freeze({
  maxGhosts: 64,
  maxReactions: 64,
  maxMarkers: 512,
  maxInstances: 200,
  maxTrailSamples: 128,
});

const MAX_GHOSTS = PF_VIEW_LIMITS.maxGhosts;
const MAX_REACTIONS = PF_VIEW_LIMITS.maxReactions;
const MAX_MARKERS = PF_VIEW_LIMITS.maxMarkers;
const MAX_INSTANCES = PF_VIEW_LIMITS.maxInstances;
const MAX_TRAIL_SAMPLES = PF_VIEW_LIMITS.maxTrailSamples;
const MAX_TRAIL_CENTRES = (MAX_TRAIL_SAMPLES - 1) * 2 + 1;
const MAX_TRAIL_VERTS = MAX_GHOSTS * MAX_TRAIL_CENTRES * 2;
const MAX_TRAIL_INDICES = MAX_GHOSTS * (MAX_TRAIL_CENTRES - 1) * 6;
const TRIANGLE_BUDGET = 640000;
const GROUND_LIFT_M = 0.12; // the real vehicle rests this far above `elevationAt`
const TRAIL_LIFT_M = 0.17;
const ECHO_LAGS_S = Object.freeze([0.3, 0.62]);
const ECHO_GAIN = Object.freeze([0.26, 0.12]);
const DENSITY_GAIN = 0.55; // overlapping ghosts share one alpha budget instead of blowing out to white
const STATIC_REACTION_M = 0.4;
const MAX_GHOST_PITCH = 0.28;
const SPARK_COUNT = 7;
const SPARK_STRIDE = 8;
const AURA_SCALE = 1.035;
const EPS = 1e-6;

/** Display-referred palette (the overlay is drawn after tone mapping and grading). */
export const PF_PALETTE = Object.freeze({
  exploring: "#f6efe2", // warm ivory
  exploringRim: "#8fd0c4", // faint teal fresnel while a future is still being explored
  accepted: "#38b29a", // wayfinding sage
  uncertain: "#f0a830", // rally amber
  rejected: "#dc3c32", // brake crimson
  rejectedEmber: "#e85d2a", // ember orange the rejected edge dissolves into
  selected: "#ffe9b8", // ivory gold
  pruned: "#8a8f99", // slate
  unexplored: "#8a8f99",
  aura: "#f8ebcf", // ego aura rim
  reaction: "#a9c6d8", // pale slate for predicted surrounding actors
  reactionVru: "#f4dba6",
  collision: "#dc3c32",
});

export function hexToRgb(hex, out = [0, 0, 0]) {
  const v = parseInt(String(hex).replace("#", ""), 16);
  out[0] = ((v >> 16) & 255) / 255;
  out[1] = ((v >> 8) & 255) / 255;
  out[2] = (v & 255) / 255;
  return out;
}

const RGB = Object.freeze(Object.fromEntries(Object.entries(PF_PALETTE).map(([k, v]) => [k, Object.freeze(hexToRgb(v))])));

const finiteOr = (v, d) => (Number.isFinite(v) ? v : d);

const TAU = Math.PI * 2;

export function wrapAngle(a) {
  let r = (a + Math.PI) % TAU;
  if (r < 0) r += TAU;
  return r - Math.PI;
}

/** Shortest-arc interpolation between two headings (radians). */
export function lerpAngle(a, b, t) {
  return a + wrapAngle(b - a) * t;
}

const FLAT_STRIDE = 6; // t, x, z, heading, speed, segment

/**
 * Flattens recorded samples into one Float64Array. The per-frame sampler then reads typed-array data only, so it
 * is allocation-free and independent of the object shapes a producer happened to use. A missing heading is
 * resolved from the direction of motion.
 */
function flattenTrack(points) {
  const n = points.length;
  const data = new Float64Array(n * FLAT_STRIDE);
  for (let i = 0; i < n; i++) {
    const p = points[i];
    const o = i * FLAT_STRIDE;
    data[o] = p.t;
    data[o + 1] = p.x;
    data[o + 2] = p.z;
    data[o + 3] = Number.isFinite(p.heading) ? p.heading : NaN;
    data[o + 4] = Number.isFinite(p.speed) ? p.speed : 0;
    data[o + 5] = Number.isFinite(p.segment) ? p.segment : 0;
  }
  for (let i = 0; i < n; i++) {
    const o = i * FLAT_STRIDE;
    if (data[o + 3] === data[o + 3]) continue;
    const a = (i > 0 ? i - 1 : 0) * FLAT_STRIDE;
    const b = (i < n - 1 ? i + 1 : n - 1) * FLAT_STRIDE;
    const dx = data[b + 1] - data[a + 1];
    const dz = data[b + 2] - data[a + 2];
    data[o + 3] = dx * dx + dz * dz > 1e-6 ? Math.atan2(dx, dz) : i > 0 ? data[o - FLAT_STRIDE + 3] : 0;
  }
  return data;
}

/**
 * Time interpolation shared by the public samplers and the per-frame path. The query time is read from
 * `out.query` and every result is written to `out`, so no numeric argument or return value crosses a call
 * boundary (V8 boxes those into heap numbers). With ground tracks supplied it also interpolates `out.gy`/`out.pitch`.
 */
function sampleFlat(data, out, gyTrack, pitchTrack) {
  const n = (data.length / FLAT_STRIDE) | 0;
  const t0 = data[0];
  const tN = data[(n - 1) * FLAT_STRIDE];
  let tt = out.query;
  tt = tt >= t0 ? (tt <= tN ? tt : tN) : t0; // NaN and undefined fall back to the start
  let i = 0;
  if (n > 1) {
    i = Math.floor((tt - t0) / PF_TRACE_SAMPLE_S + 1e-9);
    i = i < 0 ? 0 : i > n - 2 ? n - 2 : i;
    if (!(data[i * FLAT_STRIDE] <= tt + 1e-9 && tt <= data[(i + 1) * FLAT_STRIDE] + 1e-9)) {
      let lo = 0;
      let hi = n - 1;
      while (hi - lo > 1) {
        const mid = (lo + hi) >> 1;
        if (data[mid * FLAT_STRIDE] <= tt) lo = mid;
        else hi = mid;
      }
      i = lo;
    }
  }
  const j = n > 1 ? i + 1 : i;
  const oa = i * FLAT_STRIDE;
  const ob = j * FLAT_STRIDE;
  const span = data[ob] - data[oa];
  let f = span > 1e-9 ? (tt - data[oa]) / span : 0;
  f = f > 0 ? (f < 1 ? f : 1) : 0;
  out.t = tt;
  out.x = data[oa + 1] + (data[ob + 1] - data[oa + 1]) * f;
  out.z = data[oa + 2] + (data[ob + 2] - data[oa + 2]) * f;
  let dh = data[ob + 3] - data[oa + 3];
  dh -= TAU * Math.floor((dh + Math.PI) / TAU);
  out.heading = data[oa + 3] + dh * f;
  out.speed = data[oa + 4] + (data[ob + 4] - data[oa + 4]) * f;
  out.segment = data[oa + 5];
  out.index = i;
  out.fraction = f;
  if (gyTrack !== null) {
    out.gy = gyTrack[i] + (gyTrack[j] - gyTrack[i]) * f;
    out.pitch = pitchTrack !== null ? pitchTrack[i] + (pitchTrack[j] - pitchTrack[i]) * f : 0;
  }
  return out;
}

/**
 * Linear interpolation of a candidate's recorded ego trajectory (heading takes the short arc).
 * `t` is clamped to the recorded range. Returns `out` (or a fresh object), or null for an empty trajectory.
 */
export function samplePredictedEgo(predictedEgo, t, out = {}) {
  if (!(predictedEgo?.length > 0)) return null;
  out.query = t;
  return sampleFlat(flattenTrack(predictedEgo), out, null, null);
}

/** Same interpolation for a predicted participant branch (`points: [{ t, x, z, heading }]`). */
export function samplePredictedPoints(points, t, out = {}) {
  return samplePredictedEgo(points, t, out);
}

// ---------------------------------------------------------------------------------------------------
// Presentation states (pure)
// ---------------------------------------------------------------------------------------------------

const VERDICT_STYLE = Object.freeze({
  exploring: { color: "exploring", teal: 1, shimmer: 0, echo: 0.7, scan: 1, ember: 0, rim: 1.0 },
  accepted: { color: "accepted", teal: 0, shimmer: 0, echo: 0.5, scan: 0, ember: 0, rim: 1.0 },
  uncertain: { color: "uncertain", teal: 0, shimmer: 0.6, echo: 1.0, scan: 0, ember: 0.18, rim: 1.05 },
  rejected: { color: "rejected", teal: 0, shimmer: 0, echo: 0.35, scan: 0, ember: 1, rim: 1.1 },
  pruned: { color: "pruned", teal: 0, shimmer: 0, echo: 0, scan: 0, ember: 0, rim: 0.7 },
  unexplored: { color: "unexplored", teal: 0, shimmer: 0, echo: 0, scan: 0, ember: 0, rim: 0.6 },
  selected: { color: "selected", teal: 0, shimmer: 0, echo: 0.5, scan: 0, ember: 0, rim: 1.25 },
});

const PROFILE_COMPACT = Object.freeze({ echo: 0, embers: false, reactions: 0.7, aura: 0.6, halo: 0.6, trailPx: 2.0, scan: 0.5, contactGlow: 0.6 });
const PROFILE_CINEMATIC = Object.freeze({ echo: 1, embers: true, reactions: 1, aura: 1, halo: 1, trailPx: 3.0, scan: 1, contactGlow: 1 });

/** Scalar presentation tuning per director mode (shared frozen objects; safe to call every frame). */
export function modeProfile(mode) {
  return mode === "compact" ? PROFILE_COMPACT : PROFILE_CINEMATIC;
}

/** Verdict of a candidate from its own evaluation; never the trace's `selected` override. */
export function evaluationVerdict(candidate) {
  return classifyCandidateVerdict(candidate, null);
}

/** The verdict a ghost may display once revealed: the trace's own verdict, with `selected` resolved to its evaluation. */
function displayVerdict(candidate) {
  const recorded = candidate?.verdict;
  if (recorded === "selected" || !Object.hasOwn(VERDICT_STYLE, recorded)) return evaluationVerdict(candidate);
  return recorded;
}

/**
 * Core of ghostVisualState writing into `out` (no allocation). `context`: { selectedId, mode,
 * revealBlend (0..1 colour transition progress, defaults to 0/1 by reveal), reducedMotion }.
 * `selected` follows `context.selectedId` (the director sets it only once the selection is revealed); when a
 * caller supplies no context at all, the trace's `selected` verdict counts once `revealVerdict` is true.
 */
function fillGhostState(out, candidate, fc, context, verdict) {
  const selected = context.selectedId !== undefined
    ? context.selectedId !== null && candidate.id === context.selectedId
    : candidate.verdict === "selected" && fc.revealVerdict === true;
  const revealed = selected || fc.revealVerdict === true;
  const shown = selected ? "selected" : revealed ? verdict : "exploring";
  const style = VERDICT_STYLE[shown];
  const profile = context.profile ?? modeProfile(context.mode);
  // Inline clamps (NaN and undefined fall to the default): helper calls with numeric arguments would box them.
  let dissolve = fc.dissolve;
  dissolve = dissolve > 0 ? (dissolve < 1 ? dissolve : 1) : 0;
  let emerge = fc.emerge;
  emerge = emerge >= 0 ? (emerge < 1 ? emerge : 1) : 1;
  let highlight = fc.highlight;
  highlight = highlight > 0 ? (highlight < 1 ? highlight : 1) : 0;
  const solidity = selected ? highlight * highlight * (3 - 2 * highlight) : 0;
  let opacity = fc.opacity;
  opacity = fc.visible === false ? 0 : opacity > 0 ? (opacity < 1 ? opacity : 1) : 0;
  let melt = (dissolve - 0.78) / 0.22;
  melt = melt > 0 ? (melt < 1 ? melt : 1) : 0;
  opacity *= 1 - melt * melt * (3 - 2 * melt);
  if (selected) opacity *= 0.85 + 0.15 * solidity;
  if (shown === "pruned") opacity *= 0.9;
  let blend = context.revealBlend;
  blend = blend >= 0 ? (blend < 1 ? blend : 1) : blend < 0 ? 0 : revealed ? 1 : 0;
  const quiet = context.reducedMotion === true;
  const neutral = RGB.exploring;
  const target = RGB[style.color];
  out.id = candidate.id;
  out.verdict = verdict;
  out.shown = shown;
  out.revealed = revealed;
  out.selected = selected;
  out.colorHex = PF_PALETTE[style.color];
  out.color = out.colorHex;
  out.r = neutral[0] + (target[0] - neutral[0]) * blend;
  out.g = neutral[1] + (target[1] - neutral[1]) * blend;
  out.b = neutral[2] + (target[2] - neutral[2]) * blend;
  out.tr = target[0];
  out.tg = target[1];
  out.tb = target[2];
  out.emberHex = PF_PALETTE.rejectedEmber;
  out.opacity = opacity;
  out.solidity = solidity;
  out.coverage = opacity * (0.15 + 0.51 * solidity);
  out.dissolve = dissolve;
  out.highlight = highlight;
  out.emerge = emerge;
  out.shimmer = style.shimmer * (0.55 + 0.45 * highlight) * (quiet ? 0.35 : 1) * blend;
  out.tealMix = style.teal * (1 - blend);
  out.rim = style.rim * (0.85 + 0.35 * highlight);
  out.ember = style.ember;
  out.scan = style.scan * profile.scan * (quiet ? 0 : 1) * (1 - blend);
  out.echo = style.echo * profile.echo * (shown === "selected" ? 1 - 0.85 * solidity : 1);
  out.flash = revealed && !selected && blend > 0 && blend < 1 ? 0.55 * Math.sin(Math.PI * blend) : 0;
  out.drawn = opacity > 0.004 && emerge > 0.001;
  return out;
}

/**
 * Colour / opacity / dissolve parameters of one candidate given its trace record and the director's
 * per-frame entry. Before `revealVerdict` the ghost is neutral (exploring ivory) and the trace's own verdict
 * is never shown. Selection counts only through `context.selectedId` (the director sets `frame.selectedId`
 * once the selection is revealed); without a context the trace's `selected` verdict applies after `revealVerdict`.
 */
export function ghostVisualState(candidate, frameCandidate, context = {}) {
  return fillGhostState({}, candidate, frameCandidate ?? {}, context, displayVerdict(candidate));
}

/**
 * Where a branch candidate splits from its parent's trail. Prefers the explicit boundary (first segment
 * starting after 0, or the first differing segment) and the geometric divergence of the recorded
 * trajectories, whichever is later, so the split appears where the ghosts visibly separate.
 */
export function computeBranchOrigin(candidate, parent, options = {}) {
  const coincidentM = options.coincidentM ?? 0.06;
  const ego = candidate?.predictedEgo;
  const parentEgo = parent?.predictedEgo;
  const result = {
    timeS: 0, x: NaN, z: NaN, heading: 0, source: "root", parentId: parent?.id ?? null,
    segmentTimeS: null, geometricTimeS: null,
  };
  const anchor = parentEgo?.length ? parentEgo : ego;
  if (!parent || !(candidate?.depth > 0)) {
    if (anchor?.length) {
      result.x = anchor[0].x;
      result.z = anchor[0].z;
      result.heading = finiteOr(anchor[0].heading, 0);
    }
    return result;
  }
  const segments = candidate.segments ?? [];
  const parentSegments = parent.segments ?? [];
  let segmentTime = null;
  let source = "root";
  if (segments.length && segments[0].startS > 0.05) {
    segmentTime = segments[0].startS;
    source = "segment-start";
  } else {
    for (let k = 0; k < segments.length; k++) {
      const a = segments[k];
      const b = parentSegments[k];
      if (!b || a.strategyId !== b.strategyId || Math.abs(finiteOr(a.lateralTargetM, 0) - finiteOr(b.lateralTargetM, 0)) > 1e-6 ||
        Math.abs(a.startS - b.startS) > 1e-6 || Math.abs(a.endS - b.endS) > 1e-6) {
        if (k > 0) {
          segmentTime = a.startS;
          source = "segment-divergence";
        }
        break;
      }
    }
  }
  let geometric = null;
  if (ego?.length > 1 && parentEgo?.length > 1) {
    const tMax = Math.min(ego[ego.length - 1].t, parentEgo[parentEgo.length - 1].t);
    const parentFlat = flattenTrack(parentEgo);
    const scratch = { query: 0 };
    let lastCoincident = 0;
    let separated = false;
    for (let i = 0; i < ego.length && ego[i].t <= tMax + 1e-9; i++) {
      scratch.query = ego[i].t;
      sampleFlat(parentFlat, scratch, null, null);
      if (Math.hypot(ego[i].x - scratch.x, ego[i].z - scratch.z) <= coincidentM) lastCoincident = i;
      else separated = true;
    }
    if (separated) geometric = ego[lastCoincident].t;
  }
  result.segmentTimeS = segmentTime;
  result.geometricTimeS = geometric;
  if (geometric !== null && (segmentTime === null || geometric >= segmentTime - 0.05)) {
    result.timeS = geometric;
    result.source = "geometric-divergence";
  } else if (segmentTime !== null) {
    result.timeS = segmentTime;
    result.source = source;
  }
  if (anchor?.length) {
    const p = samplePredictedEgo(anchor, result.timeS, {});
    result.x = p.x;
    result.z = p.z;
    result.heading = p.heading;
  }
  return result;
}

/** Fills `out` from `out.travelT` / `out.since` (no numeric arguments, so the per-frame call stays allocation-free). */
function fillFlare(col, out) {
  const contact = Boolean(col) && Number.isFinite(col.t) && out.travelT >= col.t - 1e-4;
  out.active = contact;
  if (!contact) {
    out.ringProgress = 0; out.ringRadius = 0; out.ringAlpha = 0; out.burstProgress = 0; out.burstAlpha = 0; out.burstScale = 0; out.residual = 0;
    return;
  }
  let since = out.since;
  since = since > 0 ? since : 0;
  let ring = since / 0.95;
  ring = ring < 1 ? ring : 1;
  let burst = since / 0.5;
  burst = burst < 1 ? burst : 1;
  let scar = (since - 0.55) / 0.55;
  scar = scar > 0 ? (scar < 1 ? scar : 1) : 0;
  out.ringProgress = ring;
  out.ringRadius = 0.5 + 2.9 * (1 - (1 - ring) * (1 - ring));
  out.ringAlpha = ring >= 1 ? 0 : (1 - ring) ** 1.4 * 0.9;
  out.burstProgress = burst;
  out.burstAlpha = burst >= 1 ? 0 : (1 - burst) ** 1.6;
  out.burstScale = 0.6 + 1.8 * (1 - (1 - burst) * (1 - burst));
  out.residual = 0.38 * scar * scar * (3 - 2 * scar);
}

/** Restrained impact flare progress for a predicted collision, from the time since it was first shown. */
export function collisionFlareState(predictedCollision, travelT, sinceS, out = {}) {
  out.travelT = travelT;
  out.since = sinceS;
  fillFlare(predictedCollision, out);
  return out;
}

/** Footprint + silhouette family of a predicted participant: vertical capsule for VRUs, rounded boxes otherwise. */
export function participantShape(participant, out = {}) {
  const kind = String(participant?.kind ?? "").toLowerCase();
  const vru = participant?.isVru === true || /ped|person|walker|child|runner|cycl|bike|scooter|moto/.test(kind);
  const heavy = participant?.isHeavy === true || /bus|truck|lorry|van|trailer/.test(kind);
  const width = Math.max(0.3, finiteOr(participant?.width, vru ? 0.55 : 1.85));
  const length = Math.max(0.3, finiteOr(participant?.length, vru ? 0.5 : 4.4));
  out.width = width;
  out.length = length;
  out.height = vru ? (/cycl|bike|scooter|moto/.test(kind) ? 1.55 : 1.75) : heavy ? Math.max(2.9, width * 1.25) : 1.5;
  out.morph = vru ? 0 : heavy ? 2 : 1;
  out.vru = vru;
  return out;
}

const shapeCache = new WeakMap();

/** participantShape memoised per recorded participant object (traces are immutable once recorded). */
function shapeOf(participant) {
  let shape = shapeCache.get(participant);
  if (!shape) {
    shape = participantShape(participant, {});
    shapeCache.set(participant, shape);
  }
  return shape;
}

// ---------------------------------------------------------------------------------------------------
// Vehicle silhouette built from the REAL player vehicle models
// ---------------------------------------------------------------------------------------------------

export const VEHICLE_SILHOUETTE_KINDS = Object.freeze(["suv", "king-long"]);

const SILHOUETTE_SPECS = Object.freeze({
  suv: {
    source: "createSuvModel",
    create: () => createSuvModel({}),
    shell: /clearcoat paint|anthracite (rigid )?cladding|upright glazing/i,
    trimNames: /pillar|window-header|windshield-header|rear-window-header|roof-rail|roof-foot/,
    wheel: /-tire$/,
  },
  "king-long": {
    source: "createKingLongModel",
    create: () => createKingLongModel({}),
    shell: /solid white enamel|hatch white enamel|smoke front side glass|passenger privacy glass|smoke windshield|dark hatch glass/i,
    trimNames: /(?!)/,
    wheel: /-tire$/,
  },
});

const SILHOUETTE_EXCLUDED_NAMES = /^cockpit-|^sensor-|^range-|mirror|steering|seat|bench|dash|headliner/;
const MIN_SILHOUETTE_PART_M = 0.1;

function visibleInHierarchy(object) {
  for (let o = object; o; o = o.parent) if (o.visible === false) return false;
  return true;
}

function insideWheel(object) {
  for (let o = object.parent; o; o = o.parent) if (/^wheel-/.test(o.name)) return true;
  return false;
}

function flipWinding(geometry) {
  for (const name of ["position", "normal"]) {
    const a = geometry.getAttribute(name);
    const arr = a.array;
    const stride = a.itemSize;
    for (let v = 0; v + 2 < a.count; v += 3) {
      for (let k = 0; k < stride; k++) {
        const i1 = (v + 1) * stride + k;
        const i2 = (v + 2) * stride + k;
        const tmp = arr[i1];
        arr[i1] = arr[i2];
        arr[i2] = tmp;
      }
    }
  }
}

/** Exterior shell meshes: body panels, glazing, trim and the tyres/rims of a real vehicle model. */
function selectSilhouetteMeshes(model, spec) {
  model.root.updateMatrixWorld(true);
  const box = new THREE.Box3();
  const size = new THREE.Vector3();
  const picked = [];
  model.root.traverse((object) => {
    if (!object.isMesh || !object.geometry?.getAttribute("position") || !visibleInHierarchy(object)) return;
    if (insideWheel(object)) {
      if (spec.wheel.test(object.name)) picked.push(object);
      return;
    }
    if (SILHOUETTE_EXCLUDED_NAMES.test(object.name)) return;
    if (!spec.shell.test(object.material?.name ?? "") && !spec.trimNames.test(object.name)) return;
    box.setFromObject(object).getSize(size);
    if (Math.max(size.x, size.y, size.z) < MIN_SILHOUETTE_PART_M) return;
    picked.push(object);
  });
  return picked;
}

function bakeMeshGeometry(mesh) {
  const source = mesh.geometry;
  const geometry = source.index ? source.toNonIndexed() : source.clone();
  for (const name of Object.keys(geometry.attributes)) {
    if (name !== "position" && name !== "normal") geometry.deleteAttribute(name);
  }
  geometry.clearGroups();
  if (!geometry.getAttribute("normal")) geometry.computeVertexNormals();
  geometry.applyMatrix4(mesh.matrixWorld);
  if (mesh.matrixWorld.determinant() < 0) flipWinding(geometry);
  return geometry;
}

function disposeModelResources(model) {
  for (const group of Object.values(model.resources ?? {})) for (const resource of group) resource.dispose();
}

/**
 * Builds the merged (position + normal, non-indexed) ghost silhouette from the real vehicle model with
 * world-relative transforms baked in (vehicle root at the origin, +Z forward, y = 0 on the road).
 * The temporary model's own GPU-side resources are disposed afterwards.
 */
export function buildVehicleSilhouette(kind) {
  const spec = SILHOUETTE_SPECS[kind];
  if (!spec) throw new Error(`unknown vehicle silhouette "${kind}" (expected ${VEHICLE_SILHOUETTE_KINDS.join(" | ")})`);
  const model = spec.create();
  try {
    const meshes = selectSilhouetteMeshes(model, spec);
    const parts = meshes.map(bakeMeshGeometry);
    const geometry = mergeGeometries(parts, false);
    for (const part of parts) part.dispose();
    if (!geometry) throw new Error(`silhouette merge failed for "${kind}"`);
    geometry.computeBoundingBox();
    const { min, max } = geometry.boundingBox;
    return {
      kind,
      source: spec.source,
      geometry,
      triangles: geometry.getAttribute("position").count / 3,
      partCount: meshes.length,
      partNames: meshes.map((m) => m.name),
      bounds: { min: min.toArray(), max: max.toArray() },
      lengthM: max.z - min.z,
      widthM: max.x - min.x,
      heightM: max.y - min.y,
    };
  } finally {
    disposeModelResources(model);
  }
}

const silhouetteCache = new Map();

function acquireSilhouette(kind) {
  let entry = silhouetteCache.get(kind);
  if (!entry) {
    entry = { ...buildVehicleSilhouette(kind), refs: 0 };
    silhouetteCache.set(kind, entry);
  }
  entry.refs++;
  return entry;
}

function releaseSilhouette(kind) {
  const entry = silhouetteCache.get(kind);
  if (!entry) return;
  entry.refs--;
  if (entry.refs <= 0) {
    entry.geometry.dispose();
    silhouetteCache.delete(kind);
  }
}

// ---------------------------------------------------------------------------------------------------
// Shaders (display-referred; the overlay is drawn after tone mapping / grading, premultiplied alpha)
// ---------------------------------------------------------------------------------------------------

const GLSL_COMMON = /* glsl */ `
float pfHash13(vec3 p3) {
  p3 = fract(p3 * 0.1031);
  p3 += dot(p3, p3.zyx + 31.32);
  return fract((p3.x + p3.y) * p3.z);
}
float pfNoise3(vec3 x) {
  vec3 i = floor(x);
  vec3 f = fract(x);
  f = f * f * (3.0 - 2.0 * f);
  float n000 = pfHash13(i);
  float n100 = pfHash13(i + vec3(1.0, 0.0, 0.0));
  float n010 = pfHash13(i + vec3(0.0, 1.0, 0.0));
  float n110 = pfHash13(i + vec3(1.0, 1.0, 0.0));
  float n001 = pfHash13(i + vec3(0.0, 0.0, 1.0));
  float n101 = pfHash13(i + vec3(1.0, 0.0, 1.0));
  float n011 = pfHash13(i + vec3(0.0, 1.0, 1.0));
  float n111 = pfHash13(i + vec3(1.0, 1.0, 1.0));
  return mix(mix(mix(n000, n100, f.x), mix(n010, n110, f.x), f.y),
             mix(mix(n001, n101, f.x), mix(n011, n111, f.x), f.y), f.z);
}
`;

// Fragment-only: manual depth test against the post scene target's depth texture.
const GLSL_DEPTH = /* glsl */ `
precision highp sampler2D;
uniform sampler2D uDepthTex;
uniform float uHasDepth;
uniform vec4 uDepthParams;
uniform vec4 uViewport;
float pfSceneLinearDepth(vec2 uv) {
  float d = texture2D(uDepthTex, uv).x;
  if (d >= 0.99999) return 1.0e9;
  if (uDepthParams.z > 0.5) return mix(uDepthParams.x, uDepthParams.y, d);
  float zNdc = d * 2.0 - 1.0;
  float denom = max(uDepthParams.y + uDepthParams.x - zNdc * (uDepthParams.y - uDepthParams.x), 1.0e-5);
  return (2.0 * uDepthParams.x * uDepthParams.y) / denom;
}
float pfOcclusion(float viewZ, float bias) {
  if (uHasDepth < 0.5) return 0.0;
  vec2 uv = (gl_FragCoord.xy - uViewport.xy) / max(uViewport.zw, vec2(1.0));
  float scene = pfSceneLinearDepth(uv);
  float soft = 0.14 + 0.006 * viewZ;
  return smoothstep(bias, bias + soft, viewZ - scene);
}
`;

const GHOST_VARYINGS = /* glsl */ `
varying vec3 vWorldPos;
varying vec3 vWorldN;
varying vec3 vViewPos;
varying vec3 vViewDirW;
varying vec3 vLocal;
varying vec4 vColor;
varying vec4 vFx;
varying vec4 vFx2;
varying vec4 vFx3;
`;

const GHOST_ATTRIBUTES = /* glsl */ `
attribute vec4 aColor;
attribute vec4 aFx;
attribute vec4 aFx2;
attribute vec4 aFx3;
uniform vec4 uCamera;
`;

const GHOST_VERTEX_TAIL = /* glsl */ `
  vec4 world = modelMatrix * instanceMatrix * vec4(localPos, 1.0);
  mat3 im = mat3(instanceMatrix[0].xyz, instanceMatrix[1].xyz, instanceMatrix[2].xyz);
  mat3 mm = mat3(modelMatrix[0].xyz, modelMatrix[1].xyz, modelMatrix[2].xyz);
  vWorldPos = world.xyz;
  vWorldN = normalize(mm * (im * localNormal));
  vec4 mv = viewMatrix * world;
  vViewPos = mv.xyz;
  vViewDirW = uCamera.x > 0.5
    ? normalize(vec3(viewMatrix[0][2], viewMatrix[1][2], viewMatrix[2][2]))
    : normalize(cameraPosition - world.xyz);
  vColor = aColor;
  vFx = aFx;
  vFx2 = aFx2;
  vFx3 = aFx3;
  gl_Position = projectionMatrix * mv;
`;

const GHOST_VERTEX = /* glsl */ `
${GHOST_ATTRIBUTES}
${GHOST_VARYINGS}
${GLSL_COMMON}
void main() {
  float dissolve = aFx.x;
  float seed = aFx.z;
  float lift = dissolve * dissolve * (0.16 + 0.55 * pfNoise3(position * 1.35 + seed * 19.0));
  vec3 localPos = position + vec3(0.0, lift, 0.0);
  vec3 localNormal = normal;
  vLocal = position;
${GHOST_VERTEX_TAIL}
}
`;

// Predicted-participant silhouettes: a unit cube-sphere is morphed into a slim capsule (VRU) or a rounded box.
const REACTION_VERTEX = /* glsl */ `
attribute vec4 aShape;
${GHOST_ATTRIBUTES}
${GHOST_VARYINGS}
${GLSL_COMMON}
void main() {
  vec3 c = position;
  vec3 unitPos;
  vec3 unitNormal;
  if (aShape.w < 0.5) {
    vec3 dir = normalize(c);
    float cap = 0.3;
    float y = dir.y >= 0.0 ? (1.0 - cap) + dir.y * cap : cap + dir.y * cap;
    unitPos = vec3(dir.x * 0.5, y, dir.z * 0.5);
    unitNormal = dir;
  } else {
    const float R = 0.2;
    vec3 q = c * 0.5;
    vec3 inner = clamp(q, vec3(-(0.5 - R)), vec3(0.5 - R));
    vec3 dd = q - inner;
    unitNormal = normalize(dd);
    unitPos = inner + unitNormal * R;
    unitPos.y += 0.5;
    if (aShape.w < 1.5) {
      float roof = smoothstep(0.55, 1.0, unitPos.y);
      unitPos.z *= mix(1.0, 0.62, roof);
      unitPos.x *= mix(1.0, 0.88, roof);
    }
  }
  vec3 localPos = unitPos * aShape.xyz;
  vec3 localNormal = normalize(unitNormal / max(aShape.xyz, vec3(0.05)));
  float dissolve = aFx.x;
  float seed = aFx.z;
  localPos.y += dissolve * dissolve * (0.12 + 0.4 * pfNoise3(localPos * 1.35 + seed * 19.0));
  vLocal = localPos;
${GHOST_VERTEX_TAIL}
}
`;

const GHOST_FRAGMENT = /* glsl */ `
${GLSL_DEPTH}
uniform float uTime;
uniform float uVivid;
uniform float uCelSensorClean;
${GHOST_VARYINGS}
${GLSL_COMMON}
void main() {
  if (uCelSensorClean > 0.5) discard;
  float kind = vFx.w;
  bool aura = kind > 1.5;
  float dissolve = vFx.x;
  float solid = vFx.y;
  float seed = vFx.z;
  float shimmer = vFx2.x;
  float emerge = vFx2.y;
  float bias = vFx2.z;
  float tealMix = vFx2.w;
  float rimGain = vFx3.x;
  float emberMix = vFx3.y;
  float scanMix = vFx3.z;
  float flash = vFx3.w;

  float edgeGlow = 0.0;
  float emberLife = 0.0;
  if (dissolve > 0.001) {
    float n = pfNoise3(vLocal * 2.1 + seed * 13.1) * 0.82 + (1.0 - clamp(vLocal.y / 2.2, 0.0, 1.0)) * 0.18;
    float thr = dissolve * 1.14 - 0.08;
    if (n < thr) discard;
    edgeGlow = 1.0 - smoothstep(0.0, 0.10, n - thr);
    emberLife = smoothstep(0.0, 0.12, dissolve) * (1.0 - smoothstep(0.72, 1.0, dissolve));
  }
  float sweepGlow = 0.0;
  if (emerge < 0.999) {
    float cut = emerge * 2.7 - vLocal.y;
    if (cut < 0.0) discard;
    sweepGlow = 1.0 - smoothstep(0.0, 0.24, cut);
  }

  vec3 N = normalize(vWorldN);
  vec3 V = normalize(vViewDirW);
  float ndv = clamp(abs(dot(N, V)), 0.0, 1.0);
  float fres = pow(1.0 - ndv, aura ? 2.7 : 2.2);

  vec3 tint = vColor.rgb;
  vec3 rimCol = mix(tint, vec3(1.0, 0.985, 0.94), 0.28 + 0.24 * solid);
  rimCol = mix(rimCol, vec3(0.56, 0.82, 0.77), tealMix * 0.62 * smoothstep(0.08, 0.85, fres));
  float roof = 0.8 + 0.2 * smoothstep(0.0, 1.9, vLocal.y);
  vec3 body = tint * (0.78 + 0.22 * roof);
  vec3 L = normalize(vec3(0.35, 0.82, 0.45));
  float ndl = dot(N, L) * 0.5 + 0.5;
  body *= mix(1.0, 0.62 + 0.55 * ndl, solid);
  float spec = pow(max(dot(reflect(-L, N), V), 0.0), 26.0) * solid * 0.35;
  vec3 col = mix(body, rimCol, clamp(fres * 1.15, 0.0, 1.0)) + vec3(spec);
  float a = mix(0.15, 0.66, solid) + fres * 0.95 * rimGain;

  if (aura) {
    float breathe = 0.9 + 0.1 * sin(uTime * 2.2);
    a = (0.04 + fres) * breathe;
    col = mix(tint, vec3(1.0, 0.97, 0.9), 0.3) * (0.9 + 0.35 * fres);
  }
  if (shimmer > 0.001) {
    float band = sin(dot(vWorldPos, vec3(1.7, 2.6, 1.1)) * 1.9 - uTime * (2.4 + seed * 1.6) + seed * 6.2832);
    float band2 = sin(vWorldPos.y * 9.0 + uTime * 3.1 + seed * 11.0);
    a *= 1.0 + shimmer * (0.3 * band + 0.1 * band2);
    col += tint * 0.22 * shimmer * (0.5 + 0.5 * band) * (0.35 + fres);
  }
  if (scanMix > 0.001) {
    float scan = 0.5 + 0.5 * sin(vWorldPos.y * 31.0 - uTime * 1.9 + seed * 7.0 + vWorldPos.x * 0.7);
    a *= 1.0 - scanMix * 0.22 * (1.0 - scan);
  }

  float opacity = vColor.a;
  float aOut = clamp(a, 0.0, 1.0) * opacity;
  float occ = pfOcclusion(-vViewPos.z, vFx2.z);
  if (uHasDepth > 0.5) {
    float xray = (0.05 + 0.15 * fres) * (0.55 + 0.45 * opacity);
    aOut = mix(aOut, min(aOut, xray), occ);
  } else {
    aOut *= uDepthParams.w;
  }

  vec3 emberCol = mix(vec3(0.91, 0.36, 0.165), vec3(1.0, 0.74, 0.4), edgeGlow * 0.55);
  vec3 edgeCol = mix(mix(tint, vec3(1.0), 0.5), emberCol, emberMix);
  col = mix(col, edgeCol, edgeGlow);
  float glow = edgeGlow * emberLife;
  aOut = max(aOut, glow * 0.9 * (1.0 - 0.6 * occ));
  vec3 add = edgeCol * glow * (0.2 + 0.45 * emberMix);
  col = mix(col, vec3(1.0, 0.97, 0.88), sweepGlow * 0.7);
  aOut = max(aOut, sweepGlow * 0.55 * min(1.0, opacity * 1.6));
  col += tint * flash * 0.6;
  aOut = clamp(aOut + flash * 0.18 * opacity, 0.0, 1.0);
  col *= uVivid;
  if (aOut < 0.003 && glow < 0.003) discard;
  float dither = (pfHash13(vec3(gl_FragCoord.xy, uTime * 61.0)) - 0.5) / 255.0;
  gl_FragColor = vec4(col * aOut + add + vec3(dither * aOut), aOut);
}
`;

const TRAIL_VERTEX = /* glsl */ `
#define PF_SLOTS ${MAX_GHOSTS}
attribute vec4 aTrail;
attribute vec2 aDir;
uniform vec4 uSlotA[PF_SLOTS];
uniform vec4 uSlotB[PF_SLOTS];
uniform vec4 uSlotC[PF_SLOTS];
uniform vec4 uPixel;
varying vec4 vA;
varying vec4 vB;
varying vec4 vC;
varying float vT;
varying float vSide;
varying vec3 vViewPos;
void main() {
  int slot = int(aTrail.z + 0.5);
  vec4 A = uSlotA[slot];
  vA = A;
  vB = uSlotB[slot];
  vC = uSlotC[slot];
  vT = aTrail.x;
  vSide = aTrail.y;
  vec4 mv0 = viewMatrix * vec4(position, 1.0);
  float dist = uPixel.z > 0.5 ? 1.0 : max(-mv0.z, 0.1);
  float pxHalf = uPixel.y * 0.5 * uPixel.x * dist;
  float halfW = max(0.05 * vC.z, pxHalf * (0.7 + 0.3 * vC.z));
  vec3 p = position + vec3(aDir.x, 0.0, aDir.y) * aTrail.y * halfW;
  vec4 mv = viewMatrix * vec4(p, 1.0);
  vViewPos = mv.xyz;
  gl_Position = A.a <= 0.002 ? vec4(2.0, 2.0, 2.0, 1.0) : projectionMatrix * mv;
}
`;

const TRAIL_FRAGMENT = /* glsl */ `
${GLSL_DEPTH}
uniform float uVivid;
uniform float uCelSensorClean;
uniform vec4 uPixel;
varying vec4 vA;
varying vec4 vB;
varying vec4 vC;
varying float vT;
varying float vSide;
varying vec3 vViewPos;
void main() {
  if (uCelSensorClean > 0.5) discard;
  float travelT = vB.x;
  float startT = vB.y;
  float dissolve = vB.z;
  float solid = vB.w;
  float shimmer = vC.x;
  float seed = vC.y;
  if (vT > travelT || vT < startT - 0.001) discard;
  float span = max(travelT - startT, 0.25);
  float u = clamp((vT - startT) / span, 0.0, 1.0);
  float edgeGlow = 0.0;
  if (dissolve > 0.001) {
    float e = u - dissolve * 1.08;
    if (e < 0.0) discard;
    edgeGlow = 1.0 - smoothstep(0.0, 0.09, e);
  }
  float side = abs(vSide);
  float soft = 1.0 - smoothstep(0.55, 1.0, side);
  float core = 1.0 - smoothstep(0.0, 0.5, side);
  float head = exp(-(travelT - vT) * 5.0);
  float tail = mix(0.22, 1.0, smoothstep(0.0, 1.0, u));
  float a = vA.a * soft * (0.42 + 0.55 * core) * tail + vA.a * head * 0.65 * soft;
  if (shimmer > 0.001) {
    float run = 0.5 + 0.5 * sin(vT * 15.0 - uPixel.w * 5.0 + seed * 6.2832);
    a *= 1.0 - shimmer * 0.55 * (1.0 - run);
  }
  float pulse = solid * (0.5 + 0.5 * sin(vT * 9.0 - uPixel.w * 3.2)) * 0.3;
  vec3 col = mix(vA.rgb, vec3(1.0, 0.98, 0.92), 0.22 * core + head * 0.35 + pulse);
  col = mix(col, vec3(0.91, 0.36, 0.165), edgeGlow * vC.w);
  a = max(a, edgeGlow * 0.8 * vA.a);
  float occ = pfOcclusion(-vViewPos.z, 0.2);
  a = uHasDepth > 0.5 ? mix(a, a * 0.22, occ) : a * uDepthParams.w;
  a = clamp(a, 0.0, 1.0);
  if (a < 0.004) discard;
  gl_FragColor = vec4(col * uVivid * a, a * 0.9);
}
`;

const MARKER_VERTEX = /* glsl */ `
attribute vec3 iPos;
attribute vec4 iMark;
attribute vec4 iTint;
attribute vec2 iOrient;
uniform vec3 uCamRight;
uniform vec3 uCamUp;
varying vec2 vCorner;
varying vec4 vMark;
varying vec4 vTint;
varying vec3 vViewPos;
void main() {
  float type = iMark.x;
  float r = iMark.z;
  bool billboard = (type > 0.5 && type < 1.5) || (type > 4.5 && type < 5.5);
  vec3 offset;
  if (billboard) {
    offset = (uCamRight * position.x + uCamUp * position.y) * r;
  } else {
    vec3 fwd = vec3(iOrient.x, 0.0, iOrient.y);
    vec3 side = vec3(fwd.z, 0.0, -fwd.x);
    offset = (side * position.x * iTint.w + fwd * position.y) * r;
  }
  vCorner = position.xy;
  vMark = iMark;
  vTint = iTint;
  vec4 mv = viewMatrix * vec4(iPos + offset, 1.0);
  vViewPos = mv.xyz;
  gl_Position = projectionMatrix * mv;
}
`;

const MARKER_FRAGMENT = /* glsl */ `
${GLSL_DEPTH}
uniform float uVivid;
uniform float uCelSensorClean;
uniform vec4 uPixel;
varying vec2 vCorner;
varying vec4 vMark;
varying vec4 vTint;
varying vec3 vViewPos;
float pfRing(float d, float r, float w) {
  return 1.0 - smoothstep(0.0, w, abs(d - r));
}
void main() {
  if (uCelSensorClean > 0.5) discard;
  float type = vMark.x;
  float prog = vMark.y;
  float alpha = vMark.w;
  vec2 c = vCorner;
  float d = length(c);
  if (d > 1.0) discard;
  float a = 0.0;
  float glowy = 0.0;
  vec3 col = vTint.rgb;
  if (type < 0.5) {
    float glow = smoothstep(0.28, 0.66, d) * (1.0 - smoothstep(0.66, 1.0, d));
    a = glow * 0.7 + (1.0 - smoothstep(0.0, 0.5, d)) * 0.1 + pfRing(d, 0.94, 0.03) * 0.16;
  } else if (type < 1.5) {
    float ang = atan(c.y, c.x + 1.0e-5);
    float rays = pow(abs(cos(ang * 4.0 + 0.35)), 18.0) + 0.5 * pow(abs(cos(ang * 2.0 + 1.1)), 30.0);
    float core = exp(-d * d * 16.0);
    float fall = pow(1.0 - d, 1.7);
    a = core + rays * fall * 0.85;
    col = mix(col, vec3(1.0, 0.88, 0.76), core * 0.65);
    glowy = 1.0;
  } else if (type < 2.5) {
    float radius = mix(0.14, 0.95, prog);
    a = pfRing(d, radius, mix(0.07, 0.025, prog));
    glowy = 0.6;
  } else if (type < 3.5) {
    float ang = atan(c.y, c.x + 1.0e-5);
    float dash = 0.62 + 0.38 * sin(ang * 12.0 + uPixel.w * 0.9);
    a = pfRing(d, 0.92, 0.055) * 0.62 * dash + (1.0 - smoothstep(0.0, 0.92, d)) * 0.07;
  } else if (type < 4.5) {
    float pulse = pfRing(d, mix(0.25, 0.95, prog), 0.06) * (1.0 - prog);
    float node = pfRing(d, 0.32, 0.07) * 0.9 + (1.0 - smoothstep(0.0, 0.2, d)) * 0.9;
    a = max(node * (0.55 + 0.45 * (1.0 - prog)), pulse);
    glowy = 0.5;
  } else if (type < 5.5) {
    a = exp(-d * d * 7.0);
    col = mix(col, vec3(1.0, 0.84, 0.55), exp(-d * d * 18.0) * 0.8);
    glowy = 1.0;
  } else if (type < 6.5) {
    float fall = 1.0 - smoothstep(0.0, 1.0, d);
    a = fall * fall * 0.42;
  } else {
    a = pfRing(d, 0.78, 0.07) * 0.8 + (1.0 - smoothstep(0.0, 0.5, d)) * 0.16;
  }
  float occ = pfOcclusion(-vViewPos.z, 0.35);
  float vis = uHasDepth > 0.5 ? mix(1.0, 0.25, occ) : uDepthParams.w;
  a = clamp(a * alpha * vis, 0.0, 1.0);
  if (a < 0.004) discard;
  gl_FragColor = vec4(col * uVivid * a, a * (1.0 - 0.45 * glowy));
}
`;

// ---------------------------------------------------------------------------------------------------
// Geometry helpers
// ---------------------------------------------------------------------------------------------------

const CUBE_FACES = Object.freeze([
  { n: [1, 0, 0], a: [0, 1, 0], b: [0, 0, 1] },
  { n: [-1, 0, 0], a: [0, 0, 1], b: [0, 1, 0] },
  { n: [0, 1, 0], a: [0, 0, 1], b: [1, 0, 0] },
  { n: [0, -1, 0], a: [1, 0, 0], b: [0, 0, 1] },
  { n: [0, 0, 1], a: [1, 0, 0], b: [0, 1, 0] },
  { n: [0, 0, -1], a: [0, 1, 0], b: [1, 0, 0] },
]);

/** Subdivided cube surface (coordinates in [-1, 1]) the reaction shader morphs into capsules / rounded boxes. */
function createCubeSurfaceGeometry(cells = 9) {
  const side = cells + 1;
  const positions = new Float32Array(CUBE_FACES.length * side * side * 3);
  const indices = new Uint16Array(CUBE_FACES.length * cells * cells * 6);
  let v = 0;
  let k = 0;
  CUBE_FACES.forEach((face, f) => {
    const base = f * side * side;
    for (let i = 0; i < side; i++) {
      const u = Math.sin(((2 * i) / cells - 1) * Math.PI * 0.5);
      for (let j = 0; j < side; j++) {
        const w = Math.sin(((2 * j) / cells - 1) * Math.PI * 0.5);
        positions[v++] = face.n[0] + face.a[0] * u + face.b[0] * w;
        positions[v++] = face.n[1] + face.a[1] * u + face.b[1] * w;
        positions[v++] = face.n[2] + face.a[2] * u + face.b[2] * w;
      }
    }
    for (let i = 0; i < cells; i++) {
      for (let j = 0; j < cells; j++) {
        const p00 = base + i * side + j;
        const p10 = base + (i + 1) * side + j;
        const p11 = base + (i + 1) * side + j + 1;
        const p01 = base + i * side + j + 1;
        indices[k++] = p00; indices[k++] = p10; indices[k++] = p11;
        indices[k++] = p00; indices[k++] = p11; indices[k++] = p01;
      }
    }
  });
  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute("position", new THREE.BufferAttribute(positions, 3));
  geometry.setIndex(new THREE.BufferAttribute(indices, 1));
  return geometry;
}

function instancedAttribute(count, size) {
  return new THREE.InstancedBufferAttribute(new Float32Array(count * size), size).setUsage(THREE.DynamicDrawUsage);
}

function createGhostAttributes(count) {
  return {
    aColor: instancedAttribute(count, 4),
    aFx: instancedAttribute(count, 4),
    aFx2: instancedAttribute(count, 4),
    aFx3: instancedAttribute(count, 4),
  };
}

function attachAttributes(geometry, attrs) {
  for (const [name, attribute] of Object.entries(attrs)) geometry.setAttribute(name, attribute);
}

function createOverlayMaterial(name, vertexShader, fragmentShader, uniforms, side) {
  const material = new THREE.ShaderMaterial({
    name: `parallel-futures-${name}`,
    vertexShader,
    fragmentShader,
    uniforms,
    transparent: true,
    depthTest: false,
    depthWrite: false,
    premultipliedAlpha: true,
    side,
  });
  material.toneMapped = false;
  material.customProgramCacheKey = () => `parallel-futures-${name}-${PF_VIEW_VERSION}`;
  return material;
}

const noRaycast = () => {};
const hash01 = (n) => {
  const s = Math.sin(n * 12.9898 + 78.233) * 43758.5453;
  return s - Math.floor(s);
};
const stringSeed = (value) => {
  let h = 2166136261;
  const s = String(value);
  for (let i = 0; i < s.length; i++) h = Math.imul(h ^ s.charCodeAt(i), 16777619);
  return ((h >>> 0) % 100003) / 100003;
};

/** Deterministic ember parameters per candidate (birth, life, local x/z, sway phase, rise rate, height, size). */
function buildSparkTable(seed) {
  const table = new Float32Array(SPARK_COUNT * SPARK_STRIDE);
  for (let i = 0; i < SPARK_COUNT; i++) {
    const key = seed * 131.7 + i * 7.31;
    const o = i * SPARK_STRIDE;
    table[o] = hash01(key + 3.1) * 0.35;
    table[o + 1] = 0.55 + 0.45 * hash01(key + 4.7);
    table[o + 2] = (hash01(key + 1.3) - 0.5) * 1.5;
    table[o + 3] = (hash01(key + 2.9) - 0.5) * 3.4;
    table[o + 4] = hash01(key + 6.1) * 6.283;
    table[o + 5] = 0.6 + 0.9 * hash01(key + 5.3);
    table[o + 6] = 0.25 + hash01(key + 0.7) * 1.35;
    table[o + 7] = 0.07 + 0.07 * hash01(key + 8.3);
  }
  return table;
}

const _viewport = new THREE.Vector4();
// Sampler scratch objects: `query` carries the time in, the pose comes back in place.
const _poseA = { query: 0.5 };
const _poseB = { query: 0.5 };
const _poseC = { query: 0.5 };
const _flare = {};
const EMPTY = Object.freeze({});
const EMPTY_LIST = Object.freeze([]);
const EMPTY_MAP = new Map();
const EMPTY_PREP = Object.freeze({
  trace: null, candidates: undefined, candidateCount: -1, traceId: undefined, selectedId: undefined, tick: undefined,
  schema: undefined, version: undefined, ok: false, reason: null, slotById: EMPTY_MAP, hasElevation: false, skipped: EMPTY_LIST, count: 0,
});

// Reused instance descriptors. Passing one object instead of ~20 numeric arguments keeps the per-frame path
// free of heap-number boxing (V8 boxes doubles that cross a non-inlined call); numeric fields start as NaN so
// they are doubles from the start and are updated in place.
const GH = {
  kind: 0, owner: 0, x: NaN, y: NaN, z: NaN, yaw: NaN, pitch: NaN, scale: NaN, r: NaN, g: NaN, b: NaN, alpha: NaN,
  dissolve: NaN, solid: NaN, seed: NaN, shimmer: NaN, emerge: NaN, bias: NaN, teal: NaN, rim: NaN, ember: NaN, scan: NaN, flash: NaN,
};
const MK = { type: 0, x: NaN, y: NaN, z: NaN, radius: NaN, progress: NaN, alpha: NaN, r: NaN, g: NaN, b: NaN, aspect: NaN, ox: NaN, oz: NaN };
const RC = { x: NaN, y: NaN, z: NaN, yaw: NaN, pitch: 0, scale: 1, r: NaN, g: NaN, b: NaN, alpha: NaN, seed: NaN };

/** Column-major Matrix4 for rotation Y(yaw) * X(pitch), uniform scale and translation (THREE's 'YXZ' with roll 0). */
function writePoseMatrix(out, offset, d) {
  const sy = Math.sin(d.yaw);
  const cy = Math.cos(d.yaw);
  const sp = Math.sin(d.pitch);
  const cp = Math.cos(d.pitch);
  const k = d.scale;
  out[offset] = cy * k; out[offset + 1] = 0; out[offset + 2] = -sy * k; out[offset + 3] = 0;
  out[offset + 4] = sy * sp * k; out[offset + 5] = cp * k; out[offset + 6] = cy * sp * k; out[offset + 7] = 0;
  out[offset + 8] = sy * cp * k; out[offset + 9] = -sp * k; out[offset + 10] = cy * cp * k; out[offset + 11] = 0;
  out[offset + 12] = d.x; out[offset + 13] = d.y; out[offset + 14] = d.z; out[offset + 15] = 1;
}

function createSlot(index) {
  return {
    index, used: false, id: "", candidate: null, verdict: "unexplored", ego: null, trajectory: "none",
    tEnd: 0, parentSlot: -1, branch: null, seed: 0, trailStart: 0, trailVerts: 0,
    gyTrack: null, pitchTrack: null, sparks: null, flat: null, collisionGy: 0,
    fc: null, fcFrame: -1,
    vs: {
      id: "", verdict: "unexplored", shown: "exploring", revealed: false, selected: false, colorHex: PF_PALETTE.exploring, color: PF_PALETTE.exploring,
      emberHex: PF_PALETTE.rejectedEmber, r: 1, g: 1, b: 1, tr: 1, tg: 1, tb: 1, opacity: 0, solidity: 0, coverage: 0, dissolve: 0, highlight: 0,
      emerge: 0, shimmer: 0, tealMix: 0, rim: 1, ember: 0, scan: 0, echo: 0, flash: 0, drawn: false,
    },
    cr: 1, cg: 1, cb: 1, blend: 0, lastTimeS: NaN,
    travelT: 0, gate: 1, activeTrailStart: 0, effOpacity: 0, drawnMain: false, branchActive: false, share: 1,
    x: 0, y: 0, z: 0, heading: 0, speed: 0, segment: 0, gy: 0, tpitch: 0,
    rx: 0, ry: 0, rz: 0, rheading: 0, rpitch: 0, density: 0,
    flareStartS: NaN, dissolveStartS: NaN, splitStartS: NaN,
  };
}

function resetSlotTemporal(slot) {
  slot.cr = 1; slot.cg = 1; slot.cb = 1; slot.blend = 0; slot.lastTimeS = NaN;
  slot.flareStartS = NaN; slot.dissolveStartS = NaN; slot.splitStartS = NaN;
  slot.fc = null; slot.fcFrame = -1; slot.drawnMain = false;
}

/**
 * Creates the Parallel Futures overlay view. Typical host wiring (per frame, AFTER the post pass):
 *   view.setDepthSource(post.depthSource?.() ?? null);
 *   if (view.update(trace, frame, { elevationAt, camera, viewportWidth, viewportHeight, egoPose })) {
 *     renderer.autoClear = false; renderer.render(view.scene, camera);
 *   }
 */
export function createParallelFuturesView(options = {}) {
  const maxGhosts = Math.max(1, Math.min(MAX_GHOSTS, Math.floor(finiteOr(options.maxGhosts, MAX_GHOSTS))));
  const scene = new THREE.Scene();
  scene.name = "parallel-futures-overlay";
  scene.visible = false;

  const depthFallback = new THREE.DataTexture(new Uint8Array([255, 255, 255, 255]), 1, 1, THREE.RGBAFormat);
  depthFallback.needsUpdate = true;
  const NO_DEPTH_OPACITY = 0.62;
  const U = {
    uTime: { value: 0 },
    uVivid: { value: 1 },
    uCelSensorClean: CEL_GLOBAL_UNIFORMS.uCelSensorClean,
    uDepthTex: { value: depthFallback },
    uHasDepth: { value: 0 },
    uDepthParams: { value: new THREE.Vector4(0.1, 1500, 0, NO_DEPTH_OPACITY) },
    uViewport: { value: new THREE.Vector4(0, 0, 1, 1) },
    uCamera: { value: new THREE.Vector4(0, 0, 0, 0) },
    uCamRight: { value: new THREE.Vector3(1, 0, 0) },
    uCamUp: { value: new THREE.Vector3(0, 1, 0) },
    uPixel: { value: new THREE.Vector4(0.001, 2.4, 0, 0) },
  };
  const slotA = new Float32Array(MAX_GHOSTS * 4);
  const slotB = new Float32Array(MAX_GHOSTS * 4);
  const slotC = new Float32Array(MAX_GHOSTS * 4);

  // Ghost bodies: ONE instanced draw for every ghost, echo and the ego aura.
  const ghostAttrs = createGhostAttributes(MAX_INSTANCES);
  const placeholder = new THREE.BufferGeometry();
  placeholder.setAttribute("position", new THREE.BufferAttribute(new Float32Array(9), 3));
  placeholder.setAttribute("normal", new THREE.BufferAttribute(new Float32Array(9), 3));
  attachAttributes(placeholder, ghostAttrs);
  const ghostMaterial = createOverlayMaterial("ghost", GHOST_VERTEX, GHOST_FRAGMENT, { ...U }, THREE.FrontSide);
  const ghostMesh = new THREE.InstancedMesh(placeholder, ghostMaterial, MAX_INSTANCES);
  ghostMesh.name = "parallel-futures-ghosts";
  ghostMesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
  ghostMesh.count = 0;
  ghostMesh.visible = false;
  ghostMesh.frustumCulled = false;
  ghostMesh.renderOrder = 40;
  ghostMesh.raycast = noRaycast;

  // Predicted environmental reactions (capsules / rounded boxes).
  const reactionAttrs = { aShape: instancedAttribute(MAX_REACTIONS, 4), ...createGhostAttributes(MAX_REACTIONS) };
  const reactionAttrList = Object.values(reactionAttrs);
  const ghostAttrList = Object.values(ghostAttrs);
  const reactionGeometry = createCubeSurfaceGeometry(9);
  attachAttributes(reactionGeometry, reactionAttrs);
  const reactionMaterial = createOverlayMaterial("reaction", REACTION_VERTEX, GHOST_FRAGMENT, { ...U }, THREE.FrontSide);
  const reactionMesh = new THREE.InstancedMesh(reactionGeometry, reactionMaterial, MAX_REACTIONS);
  reactionMesh.name = "parallel-futures-reactions";
  reactionMesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
  reactionMesh.count = 0;
  reactionMesh.visible = false;
  reactionMesh.frustumCulled = false;
  reactionMesh.renderOrder = 30;
  reactionMesh.raycast = noRaycast;

  // Spatial trails: one static-ribbon draw, per-candidate state through uniform arrays.
  const trailGeometry = new THREE.BufferGeometry();
  const tPos = new THREE.BufferAttribute(new Float32Array(MAX_TRAIL_VERTS * 3), 3).setUsage(THREE.DynamicDrawUsage);
  const tTrail = new THREE.BufferAttribute(new Float32Array(MAX_TRAIL_VERTS * 4), 4).setUsage(THREE.DynamicDrawUsage);
  const tDir = new THREE.BufferAttribute(new Float32Array(MAX_TRAIL_VERTS * 2), 2).setUsage(THREE.DynamicDrawUsage);
  const tIndex = new THREE.BufferAttribute(new Uint16Array(MAX_TRAIL_INDICES), 1).setUsage(THREE.DynamicDrawUsage);
  trailGeometry.setAttribute("position", tPos);
  trailGeometry.setAttribute("aTrail", tTrail);
  trailGeometry.setAttribute("aDir", tDir);
  trailGeometry.setIndex(tIndex);
  trailGeometry.setDrawRange(0, 0);
  const trailMaterial = createOverlayMaterial(
    "trail", TRAIL_VERTEX, TRAIL_FRAGMENT,
    { ...U, uSlotA: { value: slotA }, uSlotB: { value: slotB }, uSlotC: { value: slotC } }, THREE.DoubleSide,
  );
  const trailMesh = new THREE.Mesh(trailGeometry, trailMaterial);
  trailMesh.name = "parallel-futures-trails";
  trailMesh.visible = false;
  trailMesh.frustumCulled = false;
  trailMesh.renderOrder = 10;
  trailMesh.raycast = noRaycast;

  // Markers: ego halo, contact glows, impact flares, branch nodes, uncertainty rings, embers.
  const markerGeometry = new THREE.InstancedBufferGeometry();
  markerGeometry.setAttribute("position", new THREE.BufferAttribute(new Float32Array([-1, -1, 0, 1, -1, 0, 1, 1, 0, -1, 1, 0]), 3));
  markerGeometry.setIndex([0, 1, 2, 0, 2, 3]);
  const mPos = instancedAttribute(MAX_MARKERS, 3);
  const mMark = instancedAttribute(MAX_MARKERS, 4);
  const mTint = instancedAttribute(MAX_MARKERS, 4);
  const mOrient = instancedAttribute(MAX_MARKERS, 2);
  markerGeometry.setAttribute("iPos", mPos);
  markerGeometry.setAttribute("iMark", mMark);
  markerGeometry.setAttribute("iTint", mTint);
  markerGeometry.setAttribute("iOrient", mOrient);
  markerGeometry.instanceCount = 0;
  const markerMaterial = createOverlayMaterial("marker", MARKER_VERTEX, MARKER_FRAGMENT, { ...U }, THREE.DoubleSide);
  const markerMesh = new THREE.Mesh(markerGeometry, markerMaterial);
  markerMesh.name = "parallel-futures-markers";
  markerMesh.visible = false;
  markerMesh.frustumCulled = false;
  markerMesh.renderOrder = 20;
  markerMesh.raycast = noRaycast;

  scene.add(trailMesh, markerMesh, reactionMesh, ghostMesh);
  const meshes = [trailMesh, markerMesh, reactionMesh, ghostMesh];
  const materials = [ghostMaterial, reactionMaterial, trailMaterial, markerMaterial];

  const syncRenderUniforms = (renderer, _scene, camera) => {
    viewportSynced = true;
    renderer.getCurrentViewport(_viewport);
    U.uViewport.value.copy(_viewport);
    const ortho = camera.isOrthographicCamera === true;
    U.uCamera.value.x = ortho ? 1 : 0;
    const e = camera.matrixWorld.elements;
    U.uCamRight.value.set(e[0], e[1], e[2]);
    U.uCamUp.value.set(e[4], e[5], e[6]);
    U.uPixel.value.x = 2 / (Math.abs(camera.projectionMatrix.elements[5]) * Math.max(1, _viewport.w));
    U.uPixel.value.z = ortho ? 1 : 0;
  };
  for (const mesh of meshes) mesh.onBeforeRender = syncRenderUniforms;

  // ---- state -----------------------------------------------------------------------------------
  const slots = Array.from({ length: maxGhosts }, (_, i) => createSlot(i));
  const orderList = new Int16Array(maxGhosts);
  const posed = new Int16Array(maxGhosts);
  const drawnSlots = new Int16Array(MAX_INSTANCES);
  const drawnIds = [];
  const unknownIds = [];
  const skippedIds = [];
  const duplicateIds = [];
  const context = { selectedId: null, mode: "cinematic", profile: modeProfile("cinematic"), revealBlend: 0, reducedMotion: false };
  const diag = {
    lastRejectReason: null, lastRejectedTraceId: null, rejectCount: 0, lastTraceId: null, phase: "idle", mode: "cinematic",
    selectedId: null, frames: 0, auraIntensity: 0, aura: null, trailActive: 0, skippedByCapacity: [], depthAware: false,
    drawCalls: 0, collisionFlares: 0, branchNodes: 0, embers: 0, reactionRings: 0, reactionPositions: [],
  };
  // Per-instance bookkeeping (unsorted staging, then depth-sorted into the GPU attributes).
  const iMat = new Float32Array(MAX_INSTANCES * 16);
  const iCol = new Float32Array(MAX_INSTANCES * 4);
  const iFx = new Float32Array(MAX_INSTANCES * 4);
  const iFx2 = new Float32Array(MAX_INSTANCES * 4);
  const iFx3 = new Float32Array(MAX_INSTANCES * 4);
  const iDist = new Float32Array(MAX_INSTANCES);
  const iOwner = new Int16Array(MAX_INSTANCES);
  const iKind = new Uint8Array(MAX_INSTANCES);
  const sortOrder = new Int16Array(MAX_INSTANCES);
  const finalOwner = new Int16Array(MAX_INSTANCES);
  const finalKind = new Uint8Array(MAX_INSTANCES);
  const cx = new Float32Array(MAX_TRAIL_CENTRES);
  const cz = new Float32Array(MAX_TRAIL_CENTRES);
  const ct = new Float32Array(MAX_TRAIL_CENTRES);
  const cg = new Float32Array(MAX_TRAIL_CENTRES);
  const pick = new Int32Array(MAX_TRAIL_SAMPLES + 2);

  let disposed = false;
  let frameNo = 0;
  let silhouette = null;
  let silhouetteKind = null;
  let instanceBudget = MAX_INSTANCES;
  let hasDepth = false;
  let viewportSynced = false;
  let instCount = 0;
  let echoCount = 0;
  let reactionCount = 0;
  let markerCount = 0;
  let trailDrawn = 0;
  let trailIndexCount = 0;
  let frameSlotCount = 0;
  let drawnCount = 0;
  const lastCamera = { x: NaN, y: NaN, z: NaN };
  const auraInfo = { x: 0, z: 0, heading: 0, intensity: 0 };
  const egoCache = { has: undefined, x: NaN, z: NaN, h: NaN, gy: 0, pitch: 0 };
  let participantTracks = new WeakMap();
  let groundElevationAt = null;
  const reactionInfo = Array.from({ length: MAX_REACTIONS }, () => ({ candidateId: "", trackId: "", branch: "", x: 0, z: 0, nominal: false, hit: false }));
  let prepCache = EMPTY_PREP;

  function reject(reason, traceId) {
    diag.lastRejectReason = reason;
    diag.lastRejectedTraceId = traceId ?? null;
    diag.rejectCount++;
  }

  function ensureSilhouette(kind = silhouetteKind ?? options.vehicle ?? "suv") {
    if (silhouette && silhouetteKind === kind) return;
    const next = acquireSilhouette(kind);
    const previous = silhouette;
    const previousKind = silhouetteKind;
    const geometry = new THREE.BufferGeometry();
    geometry.setAttribute("position", next.geometry.getAttribute("position"));
    geometry.setAttribute("normal", next.geometry.getAttribute("normal"));
    attachAttributes(geometry, ghostAttrs);
    const old = ghostMesh.geometry;
    ghostMesh.geometry = geometry;
    if (old !== placeholder) old.dispose();
    silhouette = next;
    silhouetteKind = kind;
    instanceBudget = Math.max(24, Math.min(MAX_INSTANCES, Math.floor(TRIANGLE_BUDGET / Math.max(1, next.triangles))));
    if (previous) releaseSilhouette(previousKind);
  }

  // ---- trace preparation ------------------------------------------------------------------------
  function buildSlots(trace) {
    const candidates = trace.candidates;
    const init = trace.initialState.ego;
    const initialSample = [{ t: 0, x: init.x, z: init.z, heading: init.heading, speed: init.speed, segment: 0 }];
    let picks = candidates.map((_, i) => i);
    const skipped = [];
    if (picks.length > maxGhosts) {
      const priority = (c) => (c.id === trace.selectedId ? 0 : c.status === "evaluated" ? 1 + (c.evaluationOrder ?? 0) * 1e-3 : 3);
      const ranked = picks.slice().sort((a, b) => priority(candidates[a]) - priority(candidates[b]) || a - b);
      const keep = new Set(ranked.slice(0, maxGhosts));
      for (const i of picks) if (!keep.has(i)) skipped.push(candidates[i].id);
      picks = picks.filter((i) => keep.has(i));
    }
    const slotById = new Map();
    picks.forEach((candidateIndex, k) => {
      const c = candidates[candidateIndex];
      const slot = slots[k];
      resetSlotTemporal(slot);
      slot.used = true;
      slot.id = c.id;
      slot.candidate = c;
      slot.verdict = displayVerdict(c);
      slot.seed = stringSeed(c.id);
      const usable = Array.isArray(c.predictedEgo) && c.predictedEgo.length >= 2;
      slot.ego = usable ? c.predictedEgo : initialSample;
      slot.trajectory = usable ? "predictedEgo" : "initial-state-only";
      slot.tEnd = slot.ego[slot.ego.length - 1].t;
      slot.flat = flattenTrack(slot.ego);
      if (!slot.gyTrack || slot.gyTrack.length !== slot.ego.length) {
        slot.gyTrack = new Float32Array(slot.ego.length);
        slot.pitchTrack = new Float32Array(slot.ego.length);
      }
      slot.sparks = buildSparkTable(slot.seed);
      slot.parentSlot = -1;
      slot.branch = null;
      slotById.set(c.id, k);
    });
    for (let k = 0; k < picks.length; k++) {
      const slot = slots[k];
      const c = slot.candidate;
      const parentIndex = c.parentId != null ? slotById.get(c.parentId) : undefined;
      if (parentIndex === undefined) continue;
      slot.parentSlot = parentIndex;
      const parent = slots[parentIndex];
      if (c.depth > 0 && slot.trajectory === "predictedEgo" && parent.trajectory === "predictedEgo") {
        slot.branch = computeBranchOrigin(c, parent.candidate);
      }
    }
    for (let k = picks.length; k < slots.length; k++) {
      slots[k].used = false;
      slots[k].candidate = null;
      slots[k].ego = null;
      slots[k].trajectory = "none";
      slots[k].branch = null;
      slots[k].trailVerts = 0;
    }
    return { slotById, skipped, count: picks.length };
  }

  function groundHeight(elevationAt, x, z) {
    if (!elevationAt) return 0;
    const e = elevationAt(x, z);
    return Number.isFinite(e) ? e : 0;
  }

  /**
   * Samples the terrain once per recorded trajectory sample (a trace is immutable), so the per-frame path reads
   * interpolated heights instead of calling the host's elevation function. Pitch follows the path's own slope.
   */
  function computeGround(elevationAt) {
    for (const slot of slots) {
      if (!slot.used) continue;
      const samples = slot.ego;
      const n = samples.length;
      const gy = slot.gyTrack;
      const pitch = slot.pitchTrack;
      for (let i = 0; i < n; i++) gy[i] = groundHeight(elevationAt, samples[i].x, samples[i].z);
      let held = 0;
      for (let i = 0; i < n; i++) {
        const a = i > 0 ? i - 1 : 0;
        const b = i < n - 1 ? i + 1 : n - 1;
        const dx = samples[b].x - samples[a].x;
        const dz = samples[b].z - samples[a].z;
        const run = Math.sqrt(dx * dx + dz * dz);
        if (run > 0.3) {
          const p = -Math.atan2(gy[b] - gy[a], run);
          held = p > MAX_GHOST_PITCH ? MAX_GHOST_PITCH : p < -MAX_GHOST_PITCH ? -MAX_GHOST_PITCH : p;
        }
        pitch[i] = held;
      }
      const hit = slot.candidate.predictedCollision;
      slot.collisionGy = hit ? groundHeight(elevationAt, hit.x, hit.z) : 0;
      if (slot.branch) slot.branch.gy = groundHeight(elevationAt, slot.branch.x, slot.branch.z);
    }
    participantTracks = new WeakMap();
    groundElevationAt = elevationAt;
  }

  /**
   * Flattened samples plus terrain heights of a participant branch, computed once per branch the first time it
   * is shown (a trace is immutable). Heights are null while the host supplies no elevation function.
   */
  function participantTrack(points) {
    let entry = participantTracks.get(points);
    if (!entry) {
      const gy = groundElevationAt === null ? null : new Float32Array(points.length);
      if (gy !== null) for (let i = 0; i < points.length; i++) gy[i] = groundHeight(groundElevationAt, points[i].x, points[i].z);
      entry = { flat: flattenTrack(points), gy };
      participantTracks.set(points, entry);
    }
    return entry;
  }

  // Ego pose terrain lookups are cached: the world is frozen for most of a presentation.
  function egoGround(elevationAt, x, z, heading) {
    const c = egoCache;
    const has = elevationAt !== null;
    if (c.has === has && c.x === x && c.z === z && c.h === heading) return c;
    c.has = has; c.x = x; c.z = z; c.h = heading;
    if (!has) {
      c.gy = 0;
      c.pitch = 0;
      return c;
    }
    const sx = Math.sin(heading) * 1.3;
    const sz = Math.cos(heading) * 1.3;
    c.gy = groundHeight(elevationAt, x, z);
    const p = -Math.atan2(groundHeight(elevationAt, x + sx, z + sz) - groundHeight(elevationAt, x - sx, z - sz), 2.6);
    c.pitch = p > MAX_GHOST_PITCH ? MAX_GHOST_PITCH : p < -MAX_GHOST_PITCH ? -MAX_GHOST_PITCH : p;
    return c;
  }

  function buildTrails() {
    let vertex = 0;
    let index = 0;
    for (const slot of slots) {
      slot.trailVerts = 0;
      if (!slot.used || slot.trajectory !== "predictedEgo") continue;
      const samples = slot.ego;
      const gyTrack = slot.gyTrack;
      const n = samples.length;
      const stride = Math.max(1, Math.ceil((n - 1) / (MAX_TRAIL_SAMPLES - 1)));
      let m = 0;
      for (let i = 0; i < n; i += stride) pick[m++] = i;
      if (pick[m - 1] !== n - 1) pick[m++] = n - 1;
      let c = 0;
      for (let q = 0; q < m; q++) {
        const a = samples[pick[q]];
        cx[c] = a.x; cz[c] = a.z; ct[c] = a.t; cg[c] = gyTrack[pick[q]]; c++;
        if (q < m - 1) {
          // Cubic-Hermite midpoint (tangents from the recorded headings) keeps curved ribbons smooth.
          const b = samples[pick[q + 1]];
          const dx = b.x - a.x;
          const dz = b.z - a.z;
          const len = Math.sqrt(dx * dx + dz * dz);
          const headed = Number.isFinite(a.heading) && Number.isFinite(b.heading);
          cx[c] = 0.5 * (a.x + b.x) + (headed ? 0.125 * len * (Math.sin(a.heading) - Math.sin(b.heading)) : 0);
          cz[c] = 0.5 * (a.z + b.z) + (headed ? 0.125 * len * (Math.cos(a.heading) - Math.cos(b.heading)) : 0);
          ct[c] = 0.5 * (a.t + b.t);
          cg[c] = 0.5 * (gyTrack[pick[q]] + gyTrack[pick[q + 1]]);
          c++;
        }
      }
      let nx = 1;
      let nz = 0;
      const base = vertex;
      for (let i = 0; i < c; i++) {
        const a = Math.max(0, i - 1);
        const b = Math.min(c - 1, i + 1);
        const dx = cx[b] - cx[a];
        const dz = cz[b] - cz[a];
        const len = Math.sqrt(dx * dx + dz * dz);
        if (len > 1e-4) {
          nx = dz / len;
          nz = -dx / len;
        }
        const y = cg[i] + TRAIL_LIFT_M;
        for (let side = -1; side <= 1; side += 2) {
          tPos.array[vertex * 3] = cx[i];
          tPos.array[vertex * 3 + 1] = y;
          tPos.array[vertex * 3 + 2] = cz[i];
          tTrail.array[vertex * 4] = ct[i];
          tTrail.array[vertex * 4 + 1] = side;
          tTrail.array[vertex * 4 + 2] = slot.index;
          tTrail.array[vertex * 4 + 3] = 0;
          tDir.array[vertex * 2] = nx;
          tDir.array[vertex * 2 + 1] = nz;
          vertex++;
        }
      }
      for (let i = 0; i < c - 1; i++) {
        const v0 = base + i * 2;
        tIndex.array[index++] = v0; tIndex.array[index++] = v0 + 1; tIndex.array[index++] = v0 + 2;
        tIndex.array[index++] = v0 + 1; tIndex.array[index++] = v0 + 3; tIndex.array[index++] = v0 + 2;
      }
      slot.trailVerts = vertex - base;
    }
    trailIndexCount = index;
    trailGeometry.setDrawRange(0, index);
    tPos.needsUpdate = true;
    tTrail.needsUpdate = true;
    tDir.needsUpdate = true;
    tIndex.needsUpdate = true;
  }

  function prepare(trace, elevationAt) {
    const hasElevation = elevationAt !== null;
    const cache = prepCache;
    // Primitive comparisons only: no per-frame string building or allocation on the cached path.
    if (cache.trace === trace && cache.candidates === trace.candidates && cache.candidateCount === trace.candidates?.length &&
      cache.traceId === trace.traceId && cache.selectedId === trace.selectedId && cache.tick === trace.tick &&
      cache.schema === trace.schema && cache.version === trace.version) {
      if (!cache.ok) {
        diag.lastRejectReason = cache.reason;
        return null;
      }
      if (cache.hasElevation !== hasElevation) {
        // The terrain function is the world's; only its presence matters for the ground-hugging ghosts and ribbons.
        computeGround(elevationAt);
        buildTrails();
        cache.hasElevation = hasElevation;
      }
      return cache;
    }
    let result;
    try {
      result = validatePlanningTrace(trace);
    } catch (error) {
      result = { ok: false, errors: [`validator threw: ${error?.message ?? error}`] };
    }
    const next = {
      trace, candidates: trace?.candidates, candidateCount: trace?.candidates?.length, traceId: trace?.traceId,
      selectedId: trace?.selectedId, tick: trace?.tick, schema: trace?.schema, version: trace?.version,
      ok: false, reason: null, slotById: EMPTY_MAP, hasElevation, skipped: EMPTY_LIST, count: 0,
    };
    prepCache = next;
    if (!result.ok) {
      next.reason = `invalid planning trace (${result.errors.length} error${result.errors.length === 1 ? "" : "s"}): ${result.errors.slice(0, 4).join("; ")}`;
      reject(next.reason, trace?.traceId);
      return null;
    }
    const built = buildSlots(trace);
    next.ok = true;
    next.slotById = built.slotById;
    next.skipped = built.skipped;
    next.count = built.count;
    computeGround(elevationAt);
    buildTrails();
    diag.lastRejectReason = null;
    diag.lastTraceId = trace.traceId;
    diag.skippedByCapacity = built.skipped;
    return next;
  }

  // ---- per-frame helpers (descriptor in, nothing numeric crosses the call) ---------------------
  /** Stages the instance described by `GH`; returns its index or -1 when the triangle budget is spent. */
  function pushGhost() {
    if (instCount >= instanceBudget) return -1;
    const i = instCount++;
    const g = GH;
    writePoseMatrix(iMat, i * 16, g);
    iCol[i * 4] = g.r; iCol[i * 4 + 1] = g.g; iCol[i * 4 + 2] = g.b; iCol[i * 4 + 3] = g.alpha;
    iFx[i * 4] = g.dissolve; iFx[i * 4 + 1] = g.solid; iFx[i * 4 + 2] = g.seed; iFx[i * 4 + 3] = g.kind;
    iFx2[i * 4] = g.shimmer; iFx2[i * 4 + 1] = g.emerge; iFx2[i * 4 + 2] = g.bias; iFx2[i * 4 + 3] = g.teal;
    iFx3[i * 4] = g.rim; iFx3[i * 4 + 1] = g.ember; iFx3[i * 4 + 2] = g.scan; iFx3[i * 4 + 3] = g.flash;
    const dx = g.x - lastCamera.x;
    const dy = g.y - lastCamera.y;
    const dz = g.z - lastCamera.z;
    const d2 = dx * dx + dy * dy + dz * dz;
    iDist[i] = g.kind === 2 ? -1 : d2 === d2 ? d2 : 0; // the aura draws last; an unknown camera keeps submission order
    iOwner[i] = g.owner;
    iKind[i] = g.kind;
    return i;
  }

  /** Resets the ghost descriptor to its defaults before a caller fills the fields it needs. */
  function ghost(kind, owner) {
    const g = GH;
    g.kind = kind; g.owner = owner; g.scale = 1; g.pitch = 0; g.dissolve = 0; g.solid = 0; g.seed = 0; g.shimmer = 0; g.emerge = 1;
    g.bias = 0.15; g.teal = 0; g.rim = 1; g.ember = 0; g.scan = 0; g.flash = 0;
    return g;
  }

  /** Stages the marker described by `MK`. */
  function pushMarker() {
    const m = MK;
    if (markerCount >= MAX_MARKERS || !(m.alpha > 0.003)) return false;
    const i = markerCount++;
    mPos.array[i * 3] = m.x; mPos.array[i * 3 + 1] = m.y; mPos.array[i * 3 + 2] = m.z;
    mMark.array[i * 4] = m.type; mMark.array[i * 4 + 1] = m.progress; mMark.array[i * 4 + 2] = m.radius; mMark.array[i * 4 + 3] = m.alpha < 1 ? m.alpha : 1;
    mTint.array[i * 4] = m.r; mTint.array[i * 4 + 1] = m.g; mTint.array[i * 4 + 2] = m.b; mTint.array[i * 4 + 3] = m.aspect;
    mOrient.array[i * 2] = m.ox; mOrient.array[i * 2 + 1] = m.oz;
    return true;
  }

  /** Resets the marker descriptor to its defaults before a caller fills the fields it needs. */
  function marker(type) {
    MK.type = type; MK.progress = 0; MK.aspect = 1; MK.ox = 0; MK.oz = 1;
    return MK;
  }

  /** Stages the predicted-participant instance described by `RC` and `shape`. */
  function pushReaction(shape) {
    const d = RC;
    if (reactionCount >= MAX_REACTIONS || !(d.alpha > 0.003)) return false;
    const i = reactionCount++;
    writePoseMatrix(reactionMesh.instanceMatrix.array, i * 16, d);
    const sa = reactionAttrs.aShape.array;
    sa[i * 4] = shape.width; sa[i * 4 + 1] = shape.height; sa[i * 4 + 2] = shape.length; sa[i * 4 + 3] = shape.morph;
    const col = reactionAttrs.aColor.array;
    col[i * 4] = d.r; col[i * 4 + 1] = d.g; col[i * 4 + 2] = d.b; col[i * 4 + 3] = d.alpha;
    const fx = reactionAttrs.aFx.array;
    fx[i * 4] = 0; fx[i * 4 + 1] = 0; fx[i * 4 + 2] = d.seed; fx[i * 4 + 3] = 0;
    const fx2 = reactionAttrs.aFx2.array;
    fx2[i * 4] = 0; fx2[i * 4 + 1] = 1; fx2[i * 4 + 2] = 0.2; fx2[i * 4 + 3] = 0;
    const fx3 = reactionAttrs.aFx3.array;
    fx3[i * 4] = 0.9; fx3[i * 4 + 1] = 0; fx3[i * 4 + 2] = 0; fx3[i * 4 + 3] = 0;
    return true;
  }

  function beginFrame() {
    instCount = 0;
    echoCount = 0;
    reactionCount = 0;
    markerCount = 0;
    trailDrawn = 0;
    drawnCount = 0;
    frameSlotCount = 0;
    drawnIds.length = 0;
    unknownIds.length = 0;
    skippedIds.length = 0;
    duplicateIds.length = 0;
    diag.reactionPositions.length = 0;
    diag.collisionFlares = 0;
    diag.branchNodes = 0;
    diag.embers = 0;
    diag.reactionRings = 0;
    diag.aura = null;
    diag.auraIntensity = 0;
    slotA.fill(0);
    slotB.fill(0);
    slotC.fill(0);
  }

  function hideAll() {
    ghostMesh.count = 0;
    ghostMesh.visible = false;
    reactionMesh.count = 0;
    reactionMesh.visible = false;
    markerGeometry.instanceCount = 0;
    markerMesh.visible = false;
    trailMesh.visible = false;
    scene.visible = false;
    diag.drawCalls = 0;
    diag.trailActive = 0;
  }

  function finishHidden(frame) {
    diag.phase = frame?.phase ?? "idle";
    hideAll();
    return false;
  }

  function flushInstances() {
    const n = instCount;
    for (let i = 0; i < n; i++) sortOrder[i] = i;
    for (let i = 1; i < n; i++) {
      const o = sortOrder[i];
      const d = iDist[o];
      let j = i - 1;
      while (j >= 0 && iDist[sortOrder[j]] < d) {
        sortOrder[j + 1] = sortOrder[j];
        j--;
      }
      sortOrder[j + 1] = o;
    }
    const matrix = ghostMesh.instanceMatrix.array;
    const colors = ghostAttrs.aColor.array;
    const fx = ghostAttrs.aFx.array;
    const fx2 = ghostAttrs.aFx2.array;
    const fx3 = ghostAttrs.aFx3.array;
    for (let k = 0; k < n; k++) {
      const o = sortOrder[k];
      for (let c = 0; c < 16; c++) matrix[k * 16 + c] = iMat[o * 16 + c];
      for (let c = 0; c < 4; c++) {
        colors[k * 4 + c] = iCol[o * 4 + c];
        fx[k * 4 + c] = iFx[o * 4 + c];
        fx2[k * 4 + c] = iFx2[o * 4 + c];
        fx3[k * 4 + c] = iFx3[o * 4 + c];
      }
      finalOwner[k] = iOwner[o];
      finalKind[k] = iKind[o];
    }
    ghostMesh.count = n;
    ghostMesh.instanceMatrix.needsUpdate = true;
    for (let a = 0; a < ghostAttrList.length; a++) ghostAttrList[a].needsUpdate = true;
  }

  // ---- the per-frame update ---------------------------------------------------------------------
  function update(trace, frame, ctx = EMPTY) {
    if (disposed) return false;
    frameNo++;
    diag.frames++;
    beginFrame();
    if (!frame || frame.active !== true) return finishHidden(frame);
    if (!trace) {
      if (frame.traceId) reject(`frame references trace ${frame.traceId} but no trace was supplied`, frame.traceId);
      return finishHidden(frame);
    }
    const elevationAt = typeof ctx.elevationAt === "function" ? ctx.elevationAt : null;
    const trip = prepare(trace, elevationAt);
    if (!trip) return finishHidden(frame);
    if (frame.traceId != null && frame.traceId !== trace.traceId) {
      reject(`frame.traceId ${frame.traceId} does not match trace.traceId ${trace.traceId}`, trace.traceId);
      return finishHidden(frame);
    }
    diag.lastRejectReason = null;
    ensureSilhouette();

    const timeS = Number.isFinite(frame.cinematicTimeS) ? frame.cinematicTimeS : 0;
    const profile = modeProfile(frame.mode);
    const reduced = ctx.reducedMotion === true;
    let freeze = frame.freezeAmount;
    freeze = freeze > 0 ? (freeze < 1 ? freeze : 1) : 0;
    let reint = frame.reintegrate;
    reint = reint > 0 ? (reint < 1 ? reint : 1) : 0;
    const selectedId = typeof frame.selectedId === "string" ? frame.selectedId : null;
    diag.phase = frame.phase ?? "";
    diag.mode = frame.mode ?? "cinematic";
    diag.selectedId = selectedId;
    U.uTime.value = timeS;
    U.uPixel.value.y = profile.trailPx;
    U.uPixel.value.w = timeS;
    U.uVivid.value = 1 + 0.16 * freeze;
    context.selectedId = selectedId;
    context.mode = frame.mode;
    context.profile = profile;
    context.reducedMotion = reduced;
    const camera = ctx.camera;
    if (camera?.matrixWorld) {
      const e = camera.matrixWorld.elements;
      lastCamera.x = e[12]; lastCamera.y = e[13]; lastCamera.z = e[14];
    } else {
      lastCamera.x = NaN; lastCamera.y = NaN; lastCamera.z = NaN;
    }
    if (!viewportSynced && Number.isFinite(ctx.viewportWidth) && Number.isFinite(ctx.viewportHeight)) {
      U.uViewport.value.set(0, 0, ctx.viewportWidth, ctx.viewportHeight);
    }

    const initEgo = trace.initialState.ego;
    const ep = ctx.egoPose;
    const haveEgo = Boolean(ep) && Number.isFinite(ep.x) && Number.isFinite(ep.z);
    const ex = haveEgo ? ep.x : initEgo.x;
    const ez = haveEgo ? ep.z : initEgo.z;
    const eh = haveEgo && Number.isFinite(ep.heading) ? ep.heading : initEgo.heading;
    const ego = egoGround(elevationAt, ex, ez, eh);
    const ey = haveEgo && Number.isFinite(ep.y) ? ep.y : ego.gy + GROUND_LIFT_M;
    const epitch = haveEgo && Number.isFinite(ep.pitch) ? ep.pitch : ego.pitch;
    const egoGy = ego.gy;
    const bodyLength = silhouette.lengthM;
    const bodyWidth = silhouette.widthM;
    let mergeIn = (reint - 0.6) / 0.32;
    mergeIn = mergeIn > 0 ? (mergeIn < 1 ? mergeIn : 1) : 0;
    let mergeOut = (reint - 0.92) / 0.08;
    mergeOut = mergeOut > 0 ? (mergeOut < 1 ? mergeOut : 1) : 0;
    const mergePulse = mergeIn * mergeIn * (3 - 2 * mergeIn) * (1 - 0.55 * mergeOut * mergeOut * (3 - 2 * mergeOut));

    // Pass 1: map frame entries onto trace candidates (unknown ids are ignored and reported).
    const fcs = Array.isArray(frame.candidates) ? frame.candidates : EMPTY_LIST;
    let n = 0;
    for (let i = 0; i < fcs.length; i++) {
      const fc = fcs[i];
      if (!fc) continue;
      const si = trip.slotById.get(fc.id);
      if (si === undefined) {
        const id = String(fc.id);
        if (trip.skipped.length && trip.skipped.includes(fc.id)) {
          if (!skippedIds.includes(id)) skippedIds.push(id);
        } else if (!unknownIds.includes(id)) unknownIds.push(id);
        continue;
      }
      const s = slots[si];
      if (s.fcFrame === frameNo) {
        if (!duplicateIds.includes(s.id)) duplicateIds.push(s.id);
        continue;
      }
      s.fc = fc;
      s.fcFrame = frameNo;
      orderList[n++] = si;
    }
    frameSlotCount = n;

    // Pass 2a: visual states, smoothed colours and trace-sampled poses.
    for (let k = 0; k < n; k++) {
      const s = slots[orderList[k]];
      const fc = s.fc;
      const first = !Number.isFinite(s.lastTimeS);
      const dt = timeS - s.lastTimeS;
      s.lastTimeS = timeS;
      // Smoothing follows real time; a restart, a replay or a long stall snaps instead of easing.
      const ease = !first && dt > 0 && dt < 1 ? 1 - Math.exp(-dt / 0.14) : 1;
      const travel = fc.travelT;
      s.travelT = travel > 0 ? travel : 0;
      const revealedNow = (selectedId !== null && s.id === selectedId) || fc.revealVerdict === true;
      s.blend += ((revealedNow ? 1 : 0) - s.blend) * ease;
      context.revealBlend = s.blend;
      const vs = fillGhostState(s.vs, s.candidate, fc, context, s.verdict);
      const neutral = RGB.exploring;
      const dr = revealedNow ? vs.tr : neutral[0];
      const dg = revealedNow ? vs.tg : neutral[1];
      const db = revealedNow ? vs.tb : neutral[2];
      if (first) {
        s.cr = dr; s.cg = dg; s.cb = db;
      } else {
        s.cr += (dr - s.cr) * ease; s.cg += (dg - s.cg) * ease; s.cb += (db - s.cb) * ease;
      }
      vs.r = s.cr; vs.g = s.cg; vs.b = s.cb;
      _poseA.query = s.travelT;
      sampleFlat(s.flat, _poseA, s.gyTrack, s.pitchTrack);
      s.x = _poseA.x; s.z = _poseA.z; s.heading = _poseA.heading; s.speed = _poseA.speed; s.segment = _poseA.segment;
      s.gy = _poseA.gy; s.tpitch = _poseA.pitch;
      if (vs.dissolve > 0.02) {
        if (!Number.isFinite(s.dissolveStartS) || timeS < s.dissolveStartS) s.dissolveStartS = timeS;
      } else if (vs.dissolve <= 0.001) s.dissolveStartS = NaN;
    }

    // Pass 2b: branch gating needs every parent's state.
    for (let k = 0; k < n; k++) {
      const s = slots[orderList[k]];
      const parent = s.parentSlot >= 0 ? slots[s.parentSlot] : null;
      let gate = 1;
      let trailStart = 0;
      s.branchActive = false;
      if (s.branch && parent && parent.fcFrame === frameNo && parent.vs.drawn) {
        let u = (s.travelT - (s.branch.timeS - 0.04)) / 0.4;
        u = u > 0 ? (u < 1 ? u : 1) : 0;
        gate = u * u * (3 - 2 * u);
        trailStart = s.branch.timeS > 0.02 ? s.branch.timeS - 0.02 : 0;
        s.branchActive = true;
      }
      s.gate = gate;
      s.activeTrailStart = trailStart;
      s.effOpacity = s.vs.opacity * gate;
      s.drawnMain = s.vs.drawn && s.effOpacity > 0.004;
    }

    // Ego aura (the real car reads as separated from the frozen, desaturated world).
    let auraBase = frame.egoHighlight;
    auraBase = (auraBase > 0 ? (auraBase < 1 ? auraBase : 1) : 0) * profile.aura;
    if (auraBase > 0.01) {
      let auraAlpha = auraBase * (1 + 0.5 * mergePulse);
      auraAlpha = auraAlpha < 1 ? auraAlpha : 1;
      const rgb = RGB.aura;
      const a = ghost(2, -1);
      a.x = ex; a.y = ey; a.z = ez; a.yaw = eh; a.pitch = epitch; a.scale = AURA_SCALE;
      a.r = rgb[0]; a.g = rgb[1]; a.b = rgb[2]; a.alpha = auraAlpha; a.seed = 0.37; a.bias = 0.4; a.flash = 0.6 * mergePulse;
      pushGhost();
      auraInfo.x = ex; auraInfo.z = ez; auraInfo.heading = eh; auraInfo.intensity = auraAlpha;
      diag.aura = auraInfo;
      diag.auraIntensity = auraAlpha;
      const halo = marker(0);
      halo.x = ex; halo.y = egoGy + 0.07; halo.z = ez; halo.radius = bodyLength * 0.86; halo.alpha = auraBase * (0.5 + 0.4 * freeze);
      halo.r = rgb[0]; halo.g = rgb[1]; halo.b = rgb[2]; halo.aspect = (bodyWidth / bodyLength) * 1.45;
      halo.ox = Math.sin(eh); halo.oz = Math.cos(eh);
      pushMarker();
    }

    // Pass 3a: rendered poses first, so overlapping ghosts can share one alpha budget.
    let nPosed = 0;
    for (let k = 0; k < n; k++) {
      const s = slots[orderList[k]];
      if (!s.drawnMain) continue;
      const rI = s.vs.selected ? reint : 0;
      const gy = s.gy + GROUND_LIFT_M;
      if (rI > 0) {
        // Reintegration: converge from the recorded end pose onto the real car's pose.
        s.rx = s.x + (ex - s.x) * rI;
        s.rz = s.z + (ez - s.z) * rI;
        let dh = eh - s.heading;
        dh -= TAU * Math.floor((dh + Math.PI) / TAU);
        s.rheading = s.heading + dh * rI;
        s.ry = gy + (ey - gy) * rI;
        s.rpitch = s.tpitch + (epitch - s.tpitch) * rI;
      } else {
        s.rx = s.x; s.rz = s.z; s.rheading = s.heading; s.ry = gy; s.rpitch = s.tpitch;
      }
      s.density = 0;
      posed[nPosed++] = s.index;
    }
    for (let a = 0; a < nPosed; a++) {
      const sa = slots[posed[a]];
      for (let b = a + 1; b < nPosed; b++) {
        const sb = slots[posed[b]];
        const ddx = sa.rx - sb.rx;
        const ddz = sa.rz - sb.rz;
        let w = (3.2 - Math.sqrt(ddx * ddx + ddz * ddz)) / 2.4;
        w = w > 0 ? (w < 1 ? w : 1) : 0;
        w = w * w * (3 - 2 * w);
        sa.density += w;
        sb.density += w;
      }
    }
    let nDrawn = 0;
    for (let k = 0; k < nPosed; k++) {
      const s = slots[posed[k]];
      const vs = s.vs;
      const rI = vs.selected ? reint : 0;
      const crowd = 1 / (1 + DENSITY_GAIN * s.density);
      s.share = crowd + (1 - crowd) * vs.solidity;
      const g = ghost(0, s.index);
      g.x = s.rx; g.y = s.ry; g.z = s.rz; g.yaw = s.rheading; g.pitch = s.rpitch; g.scale = 1 + (AURA_SCALE - 1) * rI;
      g.r = vs.r; g.g = vs.g; g.b = vs.b; g.alpha = s.effOpacity * s.share;
      g.dissolve = vs.dissolve; g.solid = vs.solidity; g.seed = s.seed; g.shimmer = vs.shimmer; g.emerge = vs.emerge;
      // While merging into the real car the ghost must not be x-rayed by the very vehicle it is joining.
      g.bias = 0.15 + 0.5 * rI;
      g.teal = vs.tealMix; g.rim = vs.rim; g.ember = vs.ember; g.scan = vs.scan;
      g.flash = vs.flash + (vs.selected ? 0.6 * mergePulse : 0);
      if (pushGhost() < 0) {
        s.drawnMain = false;
        continue;
      }
      drawnIds.push(s.id);
      drawnSlots[nDrawn++] = s.index;
    }
    drawnCount = nDrawn;
    if (profile.echo > 0 && !reduced) {
      for (let k = 0; k < nDrawn; k++) {
        const s = slots[drawnSlots[k]];
        const vs = s.vs;
        if (s.trajectory !== "predictedEgo" || vs.echo < 0.05 || vs.dissolve > 0.5 || (vs.selected && reint > 0.01)) continue;
        for (let e = 0; e < ECHO_LAGS_S.length; e++) {
          const te = s.travelT - ECHO_LAGS_S[e] * (vs.shown === "uncertain" ? 1.35 : 1);
          if (te < s.activeTrailStart + 0.02) break;
          const alpha = s.effOpacity * s.share * ECHO_GAIN[e] * vs.echo;
          if (alpha < 0.012) break;
          _poseB.query = te;
          sampleFlat(s.flat, _poseB, s.gyTrack, s.pitchTrack);
          const g = ghost(1, s.index);
          g.x = _poseB.x; g.y = _poseB.gy + GROUND_LIFT_M; g.z = _poseB.z; g.yaw = _poseB.heading; g.pitch = _poseB.pitch;
          g.r = vs.r; g.g = vs.g; g.b = vs.b; g.alpha = alpha;
          g.dissolve = vs.dissolve; g.seed = s.seed; g.shimmer = vs.shimmer; g.emerge = vs.emerge;
          g.teal = vs.tealMix; g.rim = vs.rim * 0.8; g.ember = vs.ember;
          if (pushGhost() >= 0) echoCount++;
        }
      }
    }

    // Trails: per-candidate state into the uniform arrays.
    for (let k = 0; k < n; k++) {
      const s = slots[orderList[k]];
      const vs = s.vs;
      if (s.trailVerts === 0 || !vs.drawn) continue;
      let alpha = vs.opacity * 1.6;
      alpha = alpha < 1 ? alpha : 1;
      if (!(alpha > 0.004)) continue;
      const o = s.index * 4;
      slotA[o] = vs.r; slotA[o + 1] = vs.g; slotA[o + 2] = vs.b; slotA[o + 3] = alpha;
      slotB[o] = s.travelT; slotB[o + 1] = s.activeTrailStart; slotB[o + 2] = vs.dissolve; slotB[o + 3] = vs.solidity;
      slotC[o] = vs.shimmer; slotC[o + 1] = s.seed; slotC[o + 2] = 1 + 0.8 * vs.solidity + 0.3 * vs.highlight; slotC[o + 3] = vs.ember;
      trailDrawn++;
    }

    // Markers, in priority order (the buffer is capped): collisions, branch nodes, reaction rings/ghosts, glows, embers.
    const crimson = RGB.collision;
    for (let k = 0; k < n; k++) {
      const s = slots[orderList[k]];
      const col = s.candidate.predictedCollision;
      if (s.fc.showCollision === true && col && s.travelT >= col.t - 1e-4 && s.vs.drawn) {
        if (!Number.isFinite(s.flareStartS) || timeS < s.flareStartS) s.flareStartS = timeS;
        _flare.travelT = s.travelT;
        _flare.since = timeS - s.flareStartS;
        fillFlare(col, _flare);
        let fade = s.vs.opacity / 0.3;
        fade = fade < 1 ? fade : 1;
        const gy = s.collisionGy;
        const ring = marker(2);
        ring.x = col.x; ring.y = gy + 0.08; ring.z = col.z; ring.radius = 3.6; ring.progress = (_flare.ringRadius - 0.5) / 2.9;
        ring.alpha = _flare.ringAlpha * fade; ring.r = crimson[0]; ring.g = crimson[1]; ring.b = crimson[2];
        pushMarker();
        const burst = marker(1);
        burst.x = col.x; burst.y = gy + 0.85; burst.z = col.z; burst.radius = _flare.burstScale * 1.25; burst.progress = _flare.burstProgress;
        burst.alpha = _flare.burstAlpha * fade; burst.r = crimson[0]; burst.g = crimson[1]; burst.b = crimson[2];
        pushMarker();
        const scar = marker(7);
        scar.x = col.x; scar.y = gy + 0.07; scar.z = col.z; scar.radius = 0.95;
        scar.alpha = _flare.residual * fade; scar.r = crimson[0]; scar.g = crimson[1]; scar.b = crimson[2];
        pushMarker();
        diag.collisionFlares++;
      } else s.flareStartS = NaN;
    }
    for (let k = 0; k < n; k++) {
      const s = slots[orderList[k]];
      if (!s.branchActive || !s.vs.drawn) {
        s.splitStartS = NaN;
        continue;
      }
      const bt = s.branch.timeS;
      let reach = (s.travelT - (bt - 0.2)) / 0.22;
      reach = reach > 0 ? (reach < 1 ? reach : 1) : 0;
      reach = reach * reach * (3 - 2 * reach);
      if (s.travelT >= bt && (!Number.isFinite(s.splitStartS) || timeS < s.splitStartS)) s.splitStartS = timeS;
      else if (s.travelT < bt - 0.2) s.splitStartS = NaN;
      if (reach <= 0.01) continue;
      let progress = Number.isFinite(s.splitStartS) ? (timeS - s.splitStartS) / 0.8 : 0;
      progress = progress > 0 ? (progress < 1 ? progress : 1) : 0;
      let seen = s.vs.opacity * 1.5;
      seen = seen < 1 ? seen : 1;
      const node = marker(4);
      node.x = s.branch.x; node.y = s.branch.gy + 0.1; node.z = s.branch.z; node.radius = 0.62; node.progress = progress;
      node.alpha = 0.85 * reach * seen; node.r = s.vs.r; node.g = s.vs.g; node.b = s.vs.b;
      if (pushMarker()) diag.branchNodes++;
    }
    for (let k = 0; k < n; k++) {
      const s = slots[orderList[k]];
      if (s.fc.showReactions !== true || !s.vs.drawn) continue;
      const participants = s.candidate.predictedParticipants;
      if (!Array.isArray(participants) || participants.length === 0) continue;
      const col = s.candidate.predictedCollision;
      const hitId = s.fc.showCollision === true && col && s.travelT >= col.t - 1e-4 ? String(col.trackId) : null;
      let rise = s.travelT / 0.25;
      rise = rise < 1 ? rise : 1;
      let seen = s.vs.opacity * 1.6;
      seen = seen < 1 ? seen : 1;
      const fade = rise * rise * (3 - 2 * rise) * seen * profile.reactions;
      for (let p = 0; p < participants.length; p++) {
        const participant = participants[p];
        const branches = participant?.branches;
        if (!Array.isArray(branches) || branches.length === 0) continue;
        const shape = shapeOf(participant);
        let nominal = 0;
        let bestWeight = -1;
        for (let b = 0; b < branches.length; b++) {
          if (branches[b].altType === "nominal") {
            nominal = b;
            break;
          }
          const w = branches[b].weight;
          if (w > bestWeight) {
            bestWeight = w;
            nominal = b;
          }
        }
        const trackId = String(participant.trackId);
        const struckTrack = hitId !== null && trackId === hitId;
        for (let b = 0; b < branches.length; b++) {
          const branch = branches[b];
          if (!Array.isArray(branch.points) || branch.points.length === 0) continue;
          _poseC.query = s.travelT;
          const path = participantTrack(branch.points);
          sampleFlat(path.flat, _poseC, path.gy, null);
          const origin = branch.points[0];
          // A prediction that has not left the actor's recorded pose adds nothing: the real actor is already there.
          const odx = _poseC.x - origin.x;
          const odz = _poseC.z - origin.z;
          if (odx * odx + odz * odz < STATIC_REACTION_M * STATIC_REACTION_M) continue;
          const branchId = String(branch.id ?? b);
          // Contact is computed against the nominal prediction, so only that branch is marked as struck.
          const hit = struckTrack && b === nominal;
          let repeated = false;
          for (let r = 0; r < reactionCount; r++) {
            const q = reactionInfo[r];
            if (q.trackId === trackId && q.branch === branchId && q.hit === hit && Math.abs(q.x - _poseC.x) < 0.3 && Math.abs(q.z - _poseC.z) < 0.3) {
              repeated = true;
              break;
            }
          }
          if (repeated) continue;
          const tint = hit ? RGB.collision : shape.vru ? RGB.reactionVru : RGB.reaction;
          let weight = branch.weight;
          weight = weight >= 0 ? weight : b === nominal ? 0.7 : 0.3;
          let alpha = fade * (b === nominal ? 0.6 : 0.16 + 0.2 * weight) * (hit ? 1.3 : 1);
          alpha = alpha < 0.9 ? alpha : 0.9;
          const gy = _poseC.gy;
          RC.x = _poseC.x; RC.y = gy + GROUND_LIFT_M; RC.z = _poseC.z; RC.yaw = _poseC.heading;
          RC.r = tint[0]; RC.g = tint[1]; RC.b = tint[2]; RC.alpha = alpha; RC.seed = 0.13 * (p + 1) + 0.17 * b;
          if (!pushReaction(shape)) continue;
          const info = reactionInfo[reactionCount - 1];
          info.candidateId = s.id;
          info.trackId = trackId;
          info.branch = branchId;
          info.x = _poseC.x;
          info.z = _poseC.z;
          info.nominal = b === nominal;
          info.hit = hit;
          if (b === nominal) {
            const tEnd = branch.points[branch.points.length - 1].t;
            let sigma = branch.sigmaEndM;
            sigma = sigma >= 0 ? sigma : 0.8;
            let reachFraction = s.travelT / (tEnd > 0.5 ? tEnd : 0.5);
            reachFraction = reachFraction < 1 ? reachFraction : 1;
            const half = 0.5 * (shape.width > shape.length ? shape.width : shape.length) + 0.3;
            const spread = 2 * sigma * reachFraction;
            const ring = marker(3);
            ring.x = _poseC.x; ring.y = gy + 0.06; ring.z = _poseC.z; ring.radius = half > spread ? half : spread;
            ring.alpha = fade * 0.7; ring.r = tint[0]; ring.g = tint[1]; ring.b = tint[2];
            if (pushMarker()) diag.reactionRings++;
          }
        }
      }
    }
    for (let k = 0; k < nDrawn; k++) {
      const s = slots[drawnSlots[k]];
      const glow = marker(6);
      glow.x = s.rx; glow.y = s.gy + 0.06; glow.z = s.rz; glow.radius = bodyLength * 0.64;
      glow.alpha = 0.5 * s.effOpacity * s.share * profile.contactGlow; glow.r = s.vs.r; glow.g = s.vs.g; glow.b = s.vs.b;
      glow.aspect = (bodyWidth / bodyLength) * 1.35; glow.ox = Math.sin(s.rheading); glow.oz = Math.cos(s.rheading);
      pushMarker();
    }
    if (profile.embers && !reduced) {
      for (let k = 0; k < n; k++) {
        const s = slots[orderList[k]];
        if (!Number.isFinite(s.dissolveStartS) || s.trajectory === "none") continue;
        const tau = timeS - s.dissolveStartS;
        if (tau < 0 || tau > 1.5) continue;
        const vs = s.vs;
        const strong = vs.ember > 0.5;
        const sparks = strong ? SPARK_COUNT : 2;
        const sinH = Math.sin(s.heading);
        const cosH = Math.cos(s.heading);
        const gy = s.gy + GROUND_LIFT_M;
        const table = s.sparks;
        const emberRgb = RGB.rejectedEmber;
        for (let i = 0; i < sparks; i++) {
          const o = i * SPARK_STRIDE;
          const age = tau - table[o];
          const life = table[o + 1];
          if (age < 0 || age > life) continue;
          let fadeIn = age / 0.08;
          fadeIn = fadeIn < 1 ? fadeIn : 1;
          const spark = marker(5);
          spark.x = s.x + cosH * table[o + 2] + sinH * table[o + 3] + Math.sin(age * 5 + table[o + 4]) * 0.14;
          spark.y = gy + table[o + 6] + age * table[o + 5];
          spark.z = s.z - sinH * table[o + 2] + cosH * table[o + 3];
          spark.radius = table[o + 7];
          spark.alpha = (1 - age / life) ** 1.4 * fadeIn * fadeIn * (3 - 2 * fadeIn) * (strong ? 0.95 : 0.5);
          spark.r = strong ? emberRgb[0] : vs.r; spark.g = strong ? emberRgb[1] : vs.g; spark.b = strong ? emberRgb[2] : vs.b;
          if (pushMarker()) diag.embers++;
        }
      }
    }

    // Upload.
    flushInstances();
    reactionMesh.count = reactionCount;
    reactionMesh.instanceMatrix.needsUpdate = true;
    for (let a = 0; a < reactionAttrList.length; a++) reactionAttrList[a].needsUpdate = true;
    markerGeometry.instanceCount = markerCount;
    mPos.needsUpdate = true; mMark.needsUpdate = true; mTint.needsUpdate = true; mOrient.needsUpdate = true;
    ghostMesh.visible = instCount > 0;
    reactionMesh.visible = reactionCount > 0;
    markerMesh.visible = markerCount > 0;
    trailMesh.visible = trailDrawn > 0 && trailIndexCount > 0;
    scene.visible = ghostMesh.visible || reactionMesh.visible || markerMesh.visible || trailMesh.visible;
    diag.trailActive = trailDrawn;
    diag.depthAware = hasDepth;
    diag.drawCalls = (ghostMesh.visible ? 1 : 0) + (reactionMesh.visible ? 1 : 0) + (markerMesh.visible ? 1 : 0) + (trailMesh.visible ? 1 : 0);
    return scene.visible;
  }

  // ---- public API --------------------------------------------------------------------------------
  function setVehicleSilhouette(kind) {
    if (disposed) return null;
    if (!VEHICLE_SILHOUETTE_KINDS.includes(kind)) {
      throw new Error(`unknown vehicle silhouette "${kind}" (expected ${VEHICLE_SILHOUETTE_KINDS.join(" | ")})`);
    }
    ensureSilhouette(kind);
    return { kind, source: silhouette.source, triangles: silhouette.triangles };
  }

  function setDepthSource(source) {
    const texture = source?.texture ?? null;
    hasDepth = Boolean(texture);
    U.uHasDepth.value = hasDepth ? 1 : 0;
    U.uDepthTex.value = texture ?? depthFallback;
    const p = U.uDepthParams.value;
    p.x = finiteOr(source?.near, 0.1);
    p.y = finiteOr(source?.far, 1500);
    p.z = source?.isOrthographic ? 1 : 0;
    p.w = NO_DEPTH_OPACITY;
    diag.depthAware = hasDepth;
  }

  function clear() {
    hideAll();
    instCount = 0;
    echoCount = 0;
    reactionCount = 0;
    markerCount = 0;
    trailDrawn = 0;
    drawnCount = 0;
    frameSlotCount = 0;
    drawnIds.length = 0;
    for (const slot of slots) resetSlotTemporal(slot);
    prepCache = EMPTY_PREP;
  }

  function prewarm(renderer, camera) {
    if (disposed || !renderer?.compile) return false;
    ensureSilhouette();
    const visible = scene.visible;
    const states = meshes.map((m) => m.visible);
    scene.visible = true;
    for (const mesh of meshes) mesh.visible = true;
    renderer.compile(scene, camera);
    scene.visible = visible;
    meshes.forEach((m, i) => { m.visible = states[i]; });
    return true;
  }

  /** Draws the overlay on top of the current canvas content without clearing it (call after the post pass). */
  function render(renderer, camera) {
    if (disposed || !scene.visible) return false;
    const autoClear = renderer.autoClear;
    const target = renderer.getRenderTarget();
    renderer.autoClear = false;
    renderer.setRenderTarget(null);
    try {
      renderer.render(scene, camera);
    } finally {
      renderer.autoClear = autoClear;
      renderer.setRenderTarget(target);
    }
    return true;
  }

  function diagnostics() {
    const ghostWorldPositions = {};
    const ghostRenderedPositions = {};
    const verdictColors = {};
    const ghostStates = {};
    const matrix = ghostMesh.instanceMatrix.array;
    for (let k = 0; k < frameSlotCount; k++) {
      const s = slots[orderList[k]];
      const vs = s.vs;
      let drawn = false;
      for (let i = 0; i < drawnCount; i++) if (drawnSlots[i] === s.index) drawn = true;
      ghostStates[s.id] = {
        drawn, verdict: vs.verdict, shownVerdict: vs.shown, revealed: vs.revealed, selected: vs.selected,
        colorHex: vs.colorHex, opacity: vs.opacity, effectiveOpacity: s.effOpacity, renderedAlpha: drawn ? s.effOpacity * s.share : 0,
        coverage: vs.coverage, dissolve: vs.dissolve,
        highlight: vs.highlight, solidity: vs.solidity, emerge: vs.emerge, travelT: s.travelT, branchGate: s.gate,
        trajectory: s.trajectory, parentId: s.candidate?.parentId ?? null, branchTimeS: s.branch ? s.branch.timeS : null,
      };
      if (!drawn) continue;
      ghostWorldPositions[s.id] = { x: s.x, z: s.z, heading: s.heading, t: s.travelT };
      verdictColors[s.id] = vs.colorHex;
      for (let i = 0; i < instCount; i++) {
        if (finalOwner[i] === s.index && finalKind[i] === 0) {
          ghostRenderedPositions[s.id] = { x: matrix[i * 16 + 12], y: matrix[i * 16 + 13], z: matrix[i * 16 + 14] };
          break;
        }
      }
    }
    const reactionPositions = [];
    for (let i = 0; i < reactionCount; i++) {
      const r = reactionInfo[i];
      reactionPositions.push({ candidateId: r.candidateId, trackId: r.trackId, branch: r.branch, x: r.x, z: r.z, nominal: r.nominal, struck: r.hit });
    }
    const warnings = [];
    if (unknownIds.length) warnings.push(`ignored ${unknownIds.length} frame candidate id(s) not in the trace: ${unknownIds.join(", ")}`);
    if (duplicateIds.length) warnings.push(`ignored duplicate frame entries for: ${duplicateIds.join(", ")}`);
    if (skippedIds.length) warnings.push(`candidate(s) beyond the ${maxGhosts}-ghost capacity were not drawn: ${skippedIds.join(", ")}`);
    return {
      visibleGhosts: drawnCount,
      ghostIds: drawnIds.slice(),
      ghostWorldPositions,
      verdictColors,
      silhouetteSource: silhouette?.source ?? null,
      silhouetteTriangles: silhouette?.triangles ?? 0,
      drawCalls: diag.drawCalls,
      lastRejectReason: diag.lastRejectReason,
      lastTraceId: diag.lastTraceId,
      depthAware: hasDepth,
      // extras
      silhouetteKind,
      silhouetteParts: silhouette?.partCount ?? 0,
      ghostRenderedPositions,
      ghostStates,
      unknownFrameCandidateIds: unknownIds.slice(),
      duplicateFrameCandidateIds: duplicateIds.slice(),
      skippedByCapacity: diag.skippedByCapacity.slice(),
      skippedFrameCandidateIds: skippedIds.slice(),
      warnings,
      lastRejectedTraceId: diag.lastRejectedTraceId,
      rejectCount: diag.rejectCount,
      instanceCount: instCount,
      echoInstances: echoCount,
      instanceBudget,
      reactionInstances: reactionCount,
      reactionPositions,
      reactionRings: diag.reactionRings,
      markerCount,
      collisionFlares: diag.collisionFlares,
      branchNodes: diag.branchNodes,
      embers: diag.embers,
      trailRibbons: trailDrawn,
      aura: diag.aura ? { ...diag.aura } : null,
      auraIntensity: diag.auraIntensity,
      selectedId: diag.selectedId,
      phase: diag.phase,
      mode: diag.mode,
      frames: diag.frames,
      sceneVisible: scene.visible,
      disposed,
    };
  }

  function dispose() {
    if (disposed) return;
    disposed = true;
    hideAll();
    scene.clear();
    const old = ghostMesh.geometry;
    ghostMesh.geometry = placeholder;
    if (old !== placeholder) old.dispose();
    placeholder.dispose();
    reactionGeometry.dispose();
    trailGeometry.dispose();
    markerGeometry.dispose();
    for (const material of materials) material.dispose();
    depthFallback.dispose();
    ghostMesh.dispose?.();
    reactionMesh.dispose?.();
    if (silhouette) releaseSilhouette(silhouetteKind);
    silhouette = null;
  }

  return {
    scene,
    setVehicleSilhouette,
    setDepthSource,
    update,
    render,
    clear,
    prewarm,
    diagnostics,
    dispose,
    meshes: { ghosts: ghostMesh, reactions: reactionMesh, trails: trailMesh, markers: markerMesh },
    materials,
  };
}
