import { forwardPursuitPolicy, inspectPursuitPolicy } from "./pursuit-ppo.js";
import { PACK_ACTIONS, starterPackPolicy } from "./pack-driving.js";
import { policyAction, policyObservation, SPEED_ACTIONS } from "./policy.js";
import { getLastDriverObservation } from "./pursuit-controller.js";
import { RL_DOMAIN_ROLE, RL_PRIMARY_PPO_MODEL } from "./role-contract.js";

const HIDDEN_COUNT = 24;
const HEAD_LABELS = Object.freeze(["Steer μ", "Effort μ", "Brake μ", "Value V"]);
const EGO_GROUP_LABELS = Object.freeze([
  "Ego speed",
  "Wheel steer",
  "Lateral slip",
  "Yaw rate",
  "Chassis health",
  "Scan age",
]);
const RAY_SECTOR_LABELS = Object.freeze([
  "Ray N · Front",
  "Ray NE · Front-R",
  "Ray E · Right",
  "Ray SE · Rear-R",
  "Ray S · Rear",
  "Ray SW · Rear-L",
  "Ray W · Left",
  "Ray NW · Front-L",
]);
const PACK_ACTION_LABELS = Object.freeze([
  "Follow",
  "Forward",
  "Left",
  "Right",
  "Tight L",
  "Tight R",
  "Ease",
  "Hold",
  "Rev L",
  "Rev R",
  "Reverse",
  "Creep",
  "Creep L",
  "Creep R",
]);
const PACK_KEY_PATTERN = /^pack-v1:(none|front|rear|left|right):([0-2]):(reverse|slow|moving):([0-2])$/;

const partitionCache = new WeakMap();
const clamp = (value, low, high) => Math.min(high, Math.max(low, value));

function buildFallbackPartition(inputCount) {
  const bucketCount = Math.max(1, Math.min(20, inputCount));
  const groups = [];
  for (let k = 0; k < bucketCount; k++) {
    const start = Math.floor((k * inputCount) / bucketCount);
    const end = Math.floor(((k + 1) * inputCount) / bucketCount);
    const indices = [];
    for (let j = start; j < end; j++) indices.push(j);
    groups.push(
      Object.freeze({
        id: `in-${k}`,
        label: indices.length === 1 ? `Feature ${start + 1}` : `Features ${start + 1}–${end}`,
        kind: "generic",
        indices: Int32Array.from(indices),
        rangeIndices: null,
        hazardIndices: null,
        primaryIndex: start,
      }),
    );
  }
  return Object.freeze(groups);
}

function verifyPartition(groups, inputCount) {
  const expectedCount = Math.max(1, Math.min(20, inputCount));
  if (!Array.isArray(groups) || groups.length !== expectedCount) return false;
  const seen = new Uint8Array(inputCount);
  let covered = 0;
  for (const group of groups) {
    if (!group?.indices?.length) return false;
    for (let m = 0; m < group.indices.length; m++) {
      const idx = group.indices[m];
      if (!Number.isInteger(idx) || idx < 0 || idx >= inputCount || seen[idx] !== 0) return false;
      seen[idx] = 1;
      covered++;
    }
  }
  return covered === inputCount;
}

function getInputPartition(layout) {
  const cached = partitionCache.get(layout);
  if (cached) return cached;

  const { INPUT, schema } = layout;
  let groups = null;

  if (
    schema?.ego &&
    schema?.rays &&
    schema?.tracks &&
    schema.ego.stride >= 6 &&
    schema.rays.count >= 8 &&
    schema.tracks.count >= 6
  ) {
    const draft = [];
    const assigned = new Uint8Array(INPUT);
    const claim = (list, idx) => {
      if (idx >= 0 && idx < INPUT && assigned[idx] === 0) {
        assigned[idx] = 1;
        list.push(idx);
      }
    };

    for (let e = 0; e < 6; e++) {
      const indices = [];
      claim(indices, schema.ego.offset + e);
      if (e === 5) {
        for (let extra = 6; extra < schema.ego.stride; extra++) {
          claim(indices, schema.ego.offset + extra);
        }
      }
      draft.push({
        id: `ego-${e}`,
        label: EGO_GROUP_LABELS[e],
        kind: "ego",
        indices,
        rangeIndices: null,
        hazardIndices: null,
        primaryIndex: indices[0] ?? 0,
      });
    }

    const rayCount = schema.rays.count;
    const rayStride = schema.rays.stride;
    const halfSectorOffset = Math.floor(rayCount / 16);
    const sectorIndices = Array.from({ length: 8 }, () => []);
    const sectorRanges = Array.from({ length: 8 }, () => []);
    const sectorHazards = Array.from({ length: 8 }, () => []);

    for (let r = 0; r < rayCount; r++) {
      const rotated = (r + halfSectorOffset) % rayCount;
      const sector = Math.min(7, Math.floor((rotated * 8) / rayCount));
      const base = schema.rays.offset + r * rayStride;
      for (let f = 0; f < rayStride; f++) {
        const idx = base + f;
        claim(sectorIndices[sector], idx);
        if (f === 0) sectorRanges[sector].push(idx);
        else if (f >= 2) sectorHazards[sector].push(idx);
      }
    }

    for (let s = 0; s < 8; s++) {
      draft.push({
        id: `ray-${s}`,
        label: RAY_SECTOR_LABELS[s],
        kind: "ray",
        indices: sectorIndices[s],
        rangeIndices: sectorRanges[s],
        hazardIndices: sectorHazards[s],
        primaryIndex: sectorRanges[s][0] ?? sectorIndices[s][0] ?? 0,
      });
    }

    const trackCount = schema.tracks.count;
    const trackStride = schema.tracks.stride;
    const hasNavigation = Boolean(schema.navigation && schema.navigation.stride >= 8);

    if (hasNavigation) {
      const c1 = Math.max(1, Math.floor(trackCount * 0.25));
      const c2 = Math.max(c1 + 1, Math.floor(trackCount * 0.625));
      const trackSlices = [
        { id: "tracks-near", label: `Near tracks 1–${c1}`, start: 0, end: c1 },
        { id: "tracks-mid", label: `Mid tracks ${c1 + 1}–${c2}`, start: c1, end: c2 },
        { id: "tracks-far", label: `Far tracks ${c2 + 1}–${trackCount}`, start: c2, end: trackCount },
      ];
      for (const slice of trackSlices) {
        const indices = [];
        const presentIndices = [];
        for (let t = slice.start; t < slice.end; t++) {
          const base = schema.tracks.offset + t * trackStride;
          for (let f = 0; f < trackStride; f++) {
            claim(indices, base + f);
            if (f === 0) presentIndices.push(base);
          }
        }
        draft.push({
          id: slice.id,
          label: slice.label,
          kind: "track",
          indices,
          rangeIndices: presentIndices,
          hazardIndices: null,
          primaryIndex: presentIndices[0] ?? indices[0] ?? 0,
        });
      }

      const nav = schema.navigation.offset;
      const g17 = [];
      for (const off of [0, 1, 3]) claim(g17, nav + off);
      const g18 = [];
      for (const off of [2, 4, 8]) {
        if (off < schema.navigation.stride) claim(g18, nav + off);
      }
      const g19 = [];
      for (const off of [5, 6, 7]) {
        if (off < schema.navigation.stride) claim(g19, nav + off);
      }
      for (let j = 0; j < INPUT; j++) {
        if (assigned[j] === 0) claim(g19, j);
      }

      draft.push(
        {
          id: "route-x",
          label: "Route offset X",
          kind: "route",
          indices: g17,
          rangeIndices: null,
          hazardIndices: null,
          primaryIndex: nav + 1 < INPUT ? nav + 1 : (g17[0] ?? 0),
        },
        {
          id: "route-z",
          label: "Route ahead Z",
          kind: "route",
          indices: g18,
          rangeIndices: null,
          hazardIndices: null,
          primaryIndex: nav + 2 < INPUT ? nav + 2 : (g18[0] ?? 0),
        },
        {
          id: "route-heading",
          label: "Route heading/curve",
          kind: "route",
          indices: g19,
          rangeIndices: null,
          hazardIndices: null,
          primaryIndex: nav + 5 < INPUT ? nav + 5 : (g19[0] ?? 0),
        },
      );
    } else {
      for (let g = 0; g < 6; g++) {
        const start = Math.floor((g * trackCount) / 6);
        const end = Math.floor(((g + 1) * trackCount) / 6);
        const indices = [];
        const presentIndices = [];
        for (let t = start; t < end; t++) {
          const base = schema.tracks.offset + t * trackStride;
          for (let f = 0; f < trackStride; f++) {
            claim(indices, base + f);
            if (f === 0) presentIndices.push(base);
          }
        }
        if (g === 5) {
          for (let j = 0; j < INPUT; j++) {
            if (assigned[j] === 0) claim(indices, j);
          }
        }
        draft.push({
          id: `tracks-${g}`,
          label: `Tracks ${start + 1}–${end}`,
          kind: "track",
          indices,
          rangeIndices: presentIndices,
          hazardIndices: null,
          primaryIndex: presentIndices[0] ?? indices[0] ?? 0,
        });
      }
    }

    const frozenDraft = draft.map((item) =>
      Object.freeze({
        id: item.id,
        label: item.label,
        kind: item.kind,
        indices: Int32Array.from(item.indices),
        rangeIndices: item.rangeIndices ? Int32Array.from(item.rangeIndices) : null,
        hazardIndices: item.hazardIndices ? Int32Array.from(item.hazardIndices) : null,
        primaryIndex: item.primaryIndex,
      }),
    );

    if (verifyPartition(frozenDraft, INPUT)) {
      groups = Object.freeze(frozenDraft);
    }
  }

  if (!groups) {
    groups = buildFallbackPartition(INPUT);
  }

  partitionCache.set(layout, groups);
  return groups;
}

function summarizeInputGroup(group, obs) {
  const { indices, kind, rangeIndices, hazardIndices, primaryIndex } = group;
  const len = indices.length;
  if (len === 0) {
    return {
      id: group.id,
      label: group.label,
      rawValue: 0,
      activation: 0,
      signed: 0,
      featureCount: 0,
    };
  }
  if (kind === "ego" && len === 1) {
    const val = obs[indices[0]];
    return {
      id: group.id,
      label: group.label,
      rawValue: val,
      activation: clamp(Math.abs(val), 0, 1),
      signed: val,
      featureCount: 1,
    };
  }

  let sum = 0;
  let sqSum = 0;
  for (let i = 0; i < len; i++) {
    const v = obs[indices[i]];
    sum += v;
    sqSum += v * v;
  }
  const mean = sum / len;
  const rms = Math.sqrt(sqSum / len);

  if (kind === "ray" && rangeIndices?.length) {
    let rangeSum = 0;
    let minRange = 1;
    let validUnitRange = true;
    for (let i = 0; i < rangeIndices.length; i++) {
      const r = obs[rangeIndices[i]];
      if (r < -0.001 || r > 1.001) validUnitRange = false;
      rangeSum += r;
      if (r < minRange) minRange = r;
    }
    const meanRange = rangeSum / rangeIndices.length;
    let hazardMax = 0;
    if (hazardIndices?.length) {
      for (let i = 0; i < hazardIndices.length; i++) {
        const hz = Math.abs(obs[hazardIndices[i]]);
        if (hz > hazardMax) hazardMax = hz;
      }
    }
    const proximity = validUnitRange ? clamp(1 - meanRange, 0, 1) : clamp(rms, 0, 1);
    const closestAlert = validUnitRange ? clamp(1 - minRange, 0, 1) * 0.55 : 0;
    const activation = clamp(Math.max(proximity, closestAlert, hazardMax * 0.75, rms * 0.34), 0, 1);
    const rawValue = validUnitRange ? 1 - meanRange : mean;
    return {
      id: group.id,
      label: group.label,
      rawValue,
      activation,
      signed: rawValue,
      featureCount: len,
    };
  }

  if (kind === "track" && rangeIndices?.length) {
    let presentCount = 0;
    for (let i = 0; i < rangeIndices.length; i++) {
      if (obs[rangeIndices[i]] > 0.5) presentCount++;
    }
    const density = presentCount / rangeIndices.length;
    const rawValue = presentCount > 0 ? density : mean;
    return {
      id: group.id,
      label: group.label,
      rawValue,
      activation: clamp(Math.max(density * 0.9, rms * 1.45), 0, 1),
      signed: rawValue,
      featureCount: len,
    };
  }

  const primary = obs[primaryIndex] ?? mean;
  return {
    id: group.id,
    label: group.label,
    rawValue: primary,
    activation: clamp(Math.max(Math.abs(primary), rms * 1.25), 0, 1),
    signed: primary,
    featureCount: len,
  };
}

function buildSubtitleForMode(mode) {
  if (mode === "active-control") {
    return "Active RL control · Live forward pass driving vehicle";
  }
  if (mode === "manual-shadow") {
    return "Shadow forward pass · Live sensors, vehicle under manual control";
  }
  return "Shadow forward pass · Live sensors, vehicle under city control";
}

function buildStandbyPpoFrame({ policy, mode, checkpointLabel }) {
  let inspected = null;
  if (policy) {
    try {
      inspected = inspectPursuitPolicy(policy);
    } catch {
      inspected = null;
    }
  }
  const inputNodes = Array.from({ length: 20 }, (_, i) => ({
    id: `in-${i}`,
    label: i < 6 ? EGO_GROUP_LABELS[i] : i < 14 ? RAY_SECTOR_LABELS[i - 6] : `Context ${i - 13}`,
    rawValue: 0,
    activation: 0,
    signed: 0,
    featureCount: 0,
  }));
  const hiddenNodes = Array.from({ length: HIDDEN_COUNT }, (_, h) => ({
    id: `H${h}`,
    label: `H${h + 1}`,
    rawValue: 0,
    preActivation: 0,
    bias: 0,
    activation: 0,
    signed: 0,
  }));
  const headNodes = HEAD_LABELS.map((label, head) => ({
    id: `head-${head}`,
    label,
    rawValue: 0,
    bias: 0,
    activation: 0,
    signed: 0,
  }));
  const outputLabels = [
    "Steer Left",
    "Straight",
    "Steer Right",
    "Throttle",
    "Brake",
    "Reverse",
    "Nitro Boost",
    "Safety Guard",
    "Critic V(s)",
  ];
  const outputNodes = outputLabels.map((label, idx) => ({
    id: `out-${idx}`,
    label,
    rawValue: 0,
    activation: 0,
    signed: 0,
    selected: false,
  }));

  return {
    kind: "ppo",
    available: false,
    mode,
    title: "Pursuit PPO · 24-tanh Actor-Critic",
    subtitle: !policy
      ? "Loading Metro PPO checkpoint…"
      : "Waiting for live 360° range scan observation…",
    meta: {
      algorithm: inspected?.algorithm ?? RL_PRIMARY_PPO_MODEL.id,
      observation: inspected?.observation ?? RL_PRIMARY_PPO_MODEL.observationSchema,
      inputCount: inspected?.layout?.INPUT ?? RL_PRIMARY_PPO_MODEL.inputDimension,
      hiddenCount: HIDDEN_COUNT,
      parameterCount: inspected?.layout?.PARAMETERS ?? RL_PRIMARY_PPO_MODEL.parameterCount,
      updates: inspected?.updates ?? 0,
      transitions: inspected?.transitions ?? 0,
      checkpointLabel,
      tacticalMode: null,
      tacticalScores: null,
      hybridSearch: null,
    },
    layers: [
      { id: "input", title: "Input", nodes: inputNodes },
      { id: "hidden", title: "Hidden (24)", nodes: hiddenNodes },
      { id: "heads", title: "Heads (4)", nodes: headNodes },
      { id: "output", title: "Output", nodes: outputNodes },
    ],
    edges: [],
    action: null,
    appliedAction: null,
  };
}

export function buildPpoNetworkFrame({
  policy,
  obs,
  mode = "shadow",
  decision = null,
  checkpointLabel = "",
} = {}) {
  if (!policy || !obs) {
    return buildStandbyPpoFrame({ policy, mode, checkpointLabel });
  }

  const obsArray = obs instanceof Float32Array ? obs : Float32Array.from(obs);
  const info = forwardPursuitPolicy(policy, obsArray);
  const { layout, weights, observation, updates, transitions, hidden, out, action } = info;
  const { INPUT, HIDDEN_BIAS, OUTPUT_WEIGHTS, OUTPUT_BIAS, PARAMETERS } = layout;

  let preHidden = info.preHidden;
  if (!preHidden) {
    preHidden = new Float64Array(HIDDEN_COUNT);
    for (let h = 0; h < HIDDEN_COUNT; h++) {
      let sum = weights[HIDDEN_BIAS + h];
      const offset = h * INPUT;
      for (let j = 0; j < INPUT; j++) sum += obsArray[j] * weights[offset + j];
      preHidden[h] = sum;
    }
  }

  const groups = getInputPartition(layout);
  const inputNodes = groups.map((group) => summarizeInputGroup(group, obsArray));

  const hiddenNodes = new Array(HIDDEN_COUNT);
  for (let h = 0; h < HIDDEN_COUNT; h++) {
    const val = hidden[h];
    hiddenNodes[h] = {
      id: `H${h}`,
      label: `H${h + 1}`,
      rawValue: val,
      preActivation: preHidden[h],
      bias: weights[HIDDEN_BIAS + h],
      activation: Math.abs(val),
      signed: val,
    };
  }

  const headNodes = new Array(4);
  for (let head = 0; head < 4; head++) {
    const val = out[head];
    const scale = head === 3 ? 0.35 : 1;
    headNodes[head] = {
      id: `head-${head}`,
      label: HEAD_LABELS[head],
      rawValue: val,
      bias: weights[OUTPUT_BIAS + head],
      activation: Math.abs(Math.tanh(val * scale)),
      signed: val,
    };
  }

  const edges = [];

  // Exact Layer 0 -> Layer 1 synaptic flux conservation:
  // hiddenNodes[h].bias + sum_{k=0..19} flux(k, h) === preHidden[h]
  for (let h = 0; h < HIDDEN_COUNT; h++) {
    const rowOffset = h * INPUT;
    for (let k = 0; k < groups.length; k++) {
      const indices = groups[k].indices;
      let flux = 0;
      let weightSum = 0;
      for (let m = 0; m < indices.length; m++) {
        const j = indices[m];
        const w = weights[rowOffset + j];
        flux += obsArray[j] * w;
        weightSum += w;
      }
      edges.push({
        fromLayer: 0,
        fromIndex: k,
        toLayer: 1,
        toIndex: h,
        weight: weightSum,
        flux,
      });
    }
  }

  // Exact Layer 1 -> Layer 2 head flux conservation:
  // headNodes[head].bias + sum_{h=0..23} flux(h, head) === out[head]
  for (let head = 0; head < 4; head++) {
    const headOffset = OUTPUT_WEIGHTS + head * HIDDEN_COUNT;
    for (let h = 0; h < HIDDEN_COUNT; h++) {
      const w = weights[headOffset + h];
      edges.push({
        fromLayer: 1,
        fromIndex: h,
        toLayer: 2,
        toIndex: head,
        weight: w,
        flux: hidden[h] * w,
      });
    }
  }

  const applied = decision?.submitted ?? action;
  const steer = Number.isFinite(applied?.steer) ? applied.steer : 0;
  const throttle = Number.isFinite(applied?.throttle) ? applied.throttle : 0;
  const brake = Number.isFinite(applied?.brake) ? applied.brake : 0;
  const gear = applied?.gear === -1 ? -1 : 1;
  const nitro = Number.isFinite(applied?.nitro) ? applied.nitro : 0;
  const guardActive = Boolean(decision?.shieldReason || decision?.cameraBrake);

  const steerMean = Math.tanh(out[0]);
  const effortMean = Math.tanh(out[1]);
  const brakeDrive = Math.tanh(out[2] - 0.35);
  const valuePred = out[3];

  const steerLeftActive = steer > 0.06;
  const straightActive = Math.abs(steer) <= 0.06;
  const steerRightActive = steer < -0.06;
  const throttleActive = gear === 1 && throttle > 0.05 && brake === 0;
  const brakeActive = brake > 0.02;
  const reverseActive = gear === -1 && throttle > 0.02;
  const nitroActive = nitro >= 0.5;

  const steerLeftVal = steerLeftActive ? steer : Math.min(steer, steerMean);
  const straightVal = 1 - Math.abs(steer) * 1.6;
  const steerRightVal = steerRightActive ? Math.abs(steer) : -Math.max(steer, steerMean);
  const throttleVal = gear === 1 && brake === 0 ? throttle : -Math.max(brake, gear === -1 ? throttle : 0, -effortMean);
  const brakeVal = brakeActive ? brake : brakeDrive;
  const reverseVal = gear === -1 ? throttle : -Math.max(0, effortMean);

  const outputNodes = [
    {
      id: "out-steer-left",
      label: "Steer Left",
      rawValue: steerLeftVal,
      activation: steer > 0 ? clamp(steer, 0.14, 1) : 0,
      signed: steerLeftVal,
      selected: steerLeftActive,
    },
    {
      id: "out-straight",
      label: "Straight",
      rawValue: straightVal,
      activation: straightActive ? clamp(1 - Math.abs(steer) * 6, 0.35, 1) : 0,
      signed: straightVal,
      selected: straightActive,
    },
    {
      id: "out-steer-right",
      label: "Steer Right",
      rawValue: steerRightVal,
      activation: steer < 0 ? clamp(-steer, 0.14, 1) : 0,
      signed: steerRightVal,
      selected: steerRightActive,
    },
    {
      id: "out-throttle",
      label: "Throttle",
      rawValue: throttleVal,
      activation: throttleActive ? clamp(throttle, 0.2, 1) : 0,
      signed: throttleVal,
      selected: throttleActive,
    },
    {
      id: "out-brake",
      label: "Brake",
      rawValue: brakeVal,
      activation: brakeActive ? clamp(brake, 0.25, 1) : 0,
      signed: brakeVal,
      selected: brakeActive,
    },
    {
      id: "out-reverse",
      label: "Reverse",
      rawValue: reverseVal,
      activation: reverseActive ? clamp(throttle, 0.2, 1) : 0,
      signed: reverseVal,
      selected: reverseActive,
    },
    {
      id: "out-nitro",
      label: "Nitro Boost",
      rawValue: nitro,
      activation: nitroActive ? clamp(nitro, 0.35, 1) : 0,
      signed: nitro,
      selected: nitroActive,
    },
    {
      id: "out-guard",
      label: "Safety Guard",
      rawValue: guardActive ? 1 : 0,
      activation: guardActive ? 0.92 : 0,
      signed: guardActive ? 1 : 0,
      selected: guardActive,
    },
    {
      id: "out-critic",
      label: "Critic V(s)",
      rawValue: valuePred,
      activation: valuePred > 0 ? clamp(Math.tanh(valuePred * 0.4), 0.22, 1) : 0,
      signed: valuePred,
      selected: false,
    },
  ];

  // Deterministic Layer 2 -> Layer 3 head-to-actuation couplings
  const headCouplings = [
    [0, 0, 1, steerMean],
    [0, 1, 1 - Math.abs(steerMean) * 2, 0.65 - Math.abs(steerMean) * 1.1],
    [0, 2, -1, -steerMean],
    [1, 3, 1, brake > 0 ? -brake * 0.5 : effortMean],
    [1, 5, -1, -effortMean],
    [1, 6, 0.6, nitroActive ? Math.max(0.4, nitro) : Math.min(0, effortMean * 0.15)],
    [2, 4, 1, brakeActive ? brake : brakeDrive],
    [2, 3, -1, brakeActive ? -brake : -Math.max(0, brakeDrive)],
    [2, 7, 1, guardActive ? 0.9 : 0],
    [3, 8, 1, Math.tanh(valuePred * 0.45)],
  ];
  for (const [fromHead, toOut, w, flux] of headCouplings) {
    edges.push({
      fromLayer: 2,
      fromIndex: fromHead,
      toLayer: 3,
      toIndex: toOut,
      weight: w,
      flux,
    });
  }

  return {
    kind: "ppo",
    available: true,
    mode,
    title: "Pursuit PPO · 24-tanh Actor-Critic",
    subtitle: buildSubtitleForMode(mode),
    meta: {
      algorithm: info.algorithm ?? RL_PRIMARY_PPO_MODEL.id,
      observation,
      inputCount: INPUT,
      hiddenCount: HIDDEN_COUNT,
      parameterCount: PARAMETERS,
      updates,
      transitions,
      checkpointLabel,
      tacticalMode: decision?.tacticalMode ?? decision?.planner?.tacticalMode ?? null,
      tacticalScores: decision?.tacticalScores ?? decision?.planner?.tacticalScores ?? null,
      hybridSearch: decision?.searchBestTrajectory ?? decision?.planner?.searchBestTrajectory ?? null,
    },
    layers: [
      { id: "input", title: "Input", nodes: inputNodes },
      { id: "hidden", title: "Hidden (24)", nodes: hiddenNodes },
      { id: "heads", title: "Heads (4)", nodes: headNodes },
      { id: "output", title: "Output", nodes: outputNodes },
    ],
    edges,
    action,
    appliedAction: applied,
  };
}

function deriveLivePackStateKey(world) {
  const explicitDecisionKey = world?.pursuit?.decision?.key;
  if (typeof explicitDecisionKey === "string" && PACK_KEY_PATTERN.test(explicitDecisionKey)) {
    return explicitDecisionKey;
  }
  const snapshotKey = world?.pursuit?.learner?.snapshot?.()?.lastTransition?.key;
  if (typeof snapshotKey === "string" && PACK_KEY_PATTERN.test(snapshotKey)) {
    return snapshotKey;
  }

  const ego = world?.player;
  if (!ego) return "pack-v1:none:0:moving:2";

  const speed = ego.speed ?? 0;
  const pace = speed < -0.25 ? "reverse" : speed < 3.6 ? "slow" : "moving";

  let threat = "none";
  let crowdCount = 0;
  let openings = 2;

  const scan = world?.pursuit?.gta?.scan;
  if (scan?.tracks?.length || scan?.rays?.length) {
    let nearestThreatDist = 26;
    for (const track of scan.tracks ?? []) {
      const dist = Math.hypot(track.rightM ?? 0, track.forwardM ?? 0);
      if (dist <= 24) crowdCount++;
      if ((track.kind === "police" || dist < 11) && dist < nearestThreatDist) {
        nearestThreatDist = dist;
        const r = track.rightM ?? 0;
        const f = track.forwardM ?? 0;
        if (Math.abs(f) >= Math.abs(r)) {
          threat = f >= 0 ? "front" : "rear";
        } else {
          threat = r < 0 ? "left" : "right";
        }
      }
    }
    if (Array.isArray(scan.rays) && scan.rays.length >= 8) {
      const rayCount = scan.rays.length;
      const openFront = (scan.rays[0]?.rangeM ?? 48) > 14;
      const openRight = (scan.rays[Math.floor(rayCount * 0.25)]?.rangeM ?? 48) > 10;
      const openLeft = (scan.rays[Math.floor(rayCount * 0.75)]?.rangeM ?? 48) > 10;
      const openTotal = Number(openFront) + Number(openRight) + Number(openLeft);
      openings = openTotal === 0 ? 0 : openTotal < 3 ? 1 : 2;
    }
  } else if (!world?.pursuit?.gta && Array.isArray(world?.sensors?.rays) && world.sensors.rays.length >= 5) {
    const frontRay = world.sensors.rays[2]?.rangeM ?? 24;
    const leftRay = world.sensors.rays[0]?.rangeM ?? 24;
    const rightRay = world.sensors.rays[4]?.rangeM ?? 24;
    if (frontRay < 11) threat = "front";
    else if (leftRay < 8) threat = "left";
    else if (rightRay < 8) threat = "right";
    const openCount = Number(frontRay > 14) + Number(leftRay > 10) + Number(rightRay > 10);
    openings = openCount === 0 ? 0 : openCount < 3 ? 1 : 2;
  }

  const crowd = crowdCount === 0 ? 0 : crowdCount < 4 ? 1 : 2;
  return `pack-v1:${threat}:${crowd}:${pace}:${openings}`;
}

function argmax(values) {
  let best = 0;
  for (let i = 1; i < values.length; i++) {
    if (values[i] > values[best]) best = i;
  }
  return best;
}

export function buildQPolicyNetworkFrame({
  packCheckpoint = null,
  stateKey = null,
  selectedIndex = null,
  world = null,
  mode = null,
} = {}) {
  const policy = packCheckpoint?.q ? packCheckpoint : starterPackPolicy();
  const candidateKey = typeof stateKey === "string" && PACK_KEY_PATTERN.test(stateKey)
    ? stateKey
    : deriveLivePackStateKey(world);
  const resolvedKey = policy.q[candidateKey] ? candidateKey : "pack-v1:none:0:moving:2";
  const match = PACK_KEY_PATTERN.exec(resolvedKey);
  const threat = match?.[1] ?? "none";
  const crowd = Number(match?.[2] ?? 0);
  const pace = match?.[3] ?? "moving";
  const openings = Number(match?.[4] ?? 2);

  const qRow = policy.q[resolvedKey] ?? new Array(PACK_ACTIONS.length).fill(0);
  const decisionIndex = world?.pursuit?.decision?.index;
  const bestIndex =
    Number.isInteger(selectedIndex) && selectedIndex >= 0 && selectedIndex < PACK_ACTIONS.length
      ? selectedIndex
      : Number.isInteger(decisionIndex) && decisionIndex >= 0 && decisionIndex < PACK_ACTIONS.length
        ? decisionIndex
        : argmax(qRow);

  let speedPolicySummary = null;
  if (world?.policy && !world?.pursuit?.gta && world?.player && Array.isArray(world?.actors) && Array.isArray(world?.statics)) {
    const obsKey = policyObservation(world, world.player);
    const speedIdx = policyAction(world.policy, obsKey);
    speedPolicySummary = {
      state: obsKey,
      actionIndex: speedIdx,
      cruiseScale: SPEED_ACTIONS[speedIdx],
    };
  }

  const flankSignal = threat === "left" ? -1 : threat === "right" ? 1 : 0;
  const inputNodes = [
    { id: "q-in-none", label: "Threat · None", rawValue: threat === "none" ? 1 : 0, activation: threat === "none" ? 0.95 : 0.05, signed: threat === "none" ? 1 : 0 },
    { id: "q-in-front", label: "Threat · Front", rawValue: threat === "front" ? 1 : 0, activation: threat === "front" ? 0.95 : 0.05, signed: threat === "front" ? 1 : 0 },
    { id: "q-in-rear", label: "Threat · Rear", rawValue: threat === "rear" ? 1 : 0, activation: threat === "rear" ? 0.95 : 0.05, signed: threat === "rear" ? 1 : 0 },
    { id: "q-in-flank", label: "Threat · Flank", rawValue: flankSignal, activation: flankSignal !== 0 ? 0.95 : 0.05, signed: flankSignal },
    { id: "q-in-clear", label: "Crowd · Clear", rawValue: crowd === 0 ? 1 : 0, activation: crowd === 0 ? 0.9 : 0.05, signed: crowd === 0 ? 1 : 0 },
    { id: "q-in-dense", label: "Crowd · Dense", rawValue: crowd / 2, activation: crowd > 0 ? 0.45 + 0.5 * (crowd / 2) : 0.05, signed: crowd / 2 },
    { id: "q-in-rev", label: "Pace · Reverse", rawValue: pace === "reverse" ? 1 : 0, activation: pace === "reverse" ? 0.95 : 0.05, signed: pace === "reverse" ? 1 : 0 },
    { id: "q-in-slow", label: "Pace · Slow", rawValue: pace === "slow" ? 1 : 0, activation: pace === "slow" ? 0.95 : 0.05, signed: pace === "slow" ? 1 : 0 },
    { id: "q-in-move", label: "Pace · Moving", rawValue: pace === "moving" ? 1 : 0, activation: pace === "moving" ? 0.95 : 0.05, signed: pace === "moving" ? 1 : 0 },
    { id: "q-in-open", label: "Openings", rawValue: openings / 2, activation: clamp(0.2 + 0.4 * openings, 0.15, 1), signed: openings / 2 },
  ];

  const threatVal = threat === "none" ? 0.25 : 1;
  const crowdVal = crowd / 2;
  const paceVal = pace === "moving" ? 1 : pace === "slow" ? 0.5 : -0.75;
  const gapVal = (openings - 1) * 0.85;

  const encoderNodes = [
    { id: "enc-threat", label: `Threat (${threat})`, rawValue: threatVal, bias: 0, activation: threat === "none" ? 0.42 : 0.95, signed: threatVal },
    { id: "enc-crowd", label: `Crowd (${crowd}/2)`, rawValue: crowdVal, bias: 0, activation: clamp(0.32 + crowdVal * 0.65, 0.25, 1), signed: crowdVal },
    { id: "enc-pace", label: `Pace (${pace})`, rawValue: paceVal, bias: 0, activation: clamp(Math.abs(paceVal), 0.45, 1), signed: paceVal },
    { id: "enc-gap", label: `Gaps (${openings}/2)`, rawValue: openings / 2, bias: 0, activation: clamp(0.3 + (openings / 2) * 0.7, 0.28, 1), signed: gapVal },
  ];

  const activeMaxQ = Math.max(...qRow);
  const altFrontKey = `pack-v1:front:${crowd}:${pace}:${openings}`;
  const altRearKey = `pack-v1:rear:${crowd}:${pace}:${openings}`;
  const altBlockedKey = `pack-v1:${threat}:${crowd}:${pace}:0`;
  const altOpenKey = `pack-v1:${threat}:${crowd}:${pace}:2`;
  const neighborSpecs = [
    { key: resolvedKey, label: `${threat}:${crowd}:${pace[0]}:${openings} ★`, active: true },
    { key: altFrontKey, label: `front:${crowd}:${pace[0]}:${openings}`, active: false },
    { key: altRearKey, label: `rear:${crowd}:${pace[0]}:${openings}`, active: false },
    { key: altBlockedKey, label: `${threat}:${crowd}:${pace[0]}:0`, active: false },
    { key: altOpenKey, label: `${threat}:${crowd}:${pace[0]}:2`, active: false },
  ];

  const stateCellNodes = neighborSpecs.map((spec, idx) => {
    const row = policy.q[spec.key] ?? qRow;
    const cellBest = Math.max(...row);
    return {
      id: `cell-${idx}`,
      label: spec.label,
      rawValue: cellBest,
      bias: 0,
      activation: spec.active ? 1 : clamp(Math.abs(cellBest) / Math.max(1, Math.abs(activeMaxQ)) * 0.35, 0.12, 0.42),
      signed: cellBest,
    };
  });

  let maxAbsQ = 0.01;
  for (let i = 0; i < qRow.length; i++) {
    const abs = Math.abs(qRow[i]);
    if (abs > maxAbsQ) maxAbsQ = abs;
  }

  const outputNodes = PACK_ACTIONS.map((actionId, i) => {
    const qVal = qRow[i] ?? 0;
    const isSelected = i === bestIndex;
    return {
      id: `q-out-${actionId}`,
      label: PACK_ACTION_LABELS[i] ?? actionId,
      actionId,
      rawValue: qVal,
      activation: qVal > 0 ? clamp(qVal / maxAbsQ, 0.2, 1) : 0,
      signed: qVal,
      selected: isSelected,
    };
  });

  const edges = [];
  const inputToEncoder = [
    [0, 0, threat === "none" ? 0.55 : -0.25],
    [1, 0, threat === "front" ? 0.95 : 0],
    [2, 0, threat === "rear" ? 0.95 : 0],
    [3, 0, flankSignal !== 0 ? 0.9 : 0],
    [4, 1, crowd === 0 ? 0.65 : -0.2],
    [5, 1, crowd > 0 ? 0.45 + 0.45 * (crowd / 2) : 0],
    [6, 2, pace === "reverse" ? -0.85 : 0],
    [7, 2, pace === "slow" ? 0.65 : 0],
    [8, 2, pace === "moving" ? 0.92 : 0],
    [9, 3, openings === 0 ? -0.85 : 0.35 + 0.32 * openings],
  ];
  for (const [fromIdx, toIdx, flux] of inputToEncoder) {
    if (Math.abs(flux) > 1e-4) {
      edges.push({ fromLayer: 0, fromIndex: fromIdx, toLayer: 1, toIndex: toIdx, weight: 1, flux });
    }
  }

  for (let enc = 0; enc < encoderNodes.length; enc++) {
    edges.push({
      fromLayer: 1,
      fromIndex: enc,
      toLayer: 2,
      toIndex: 0,
      weight: 1,
      flux: encoderNodes[enc].signed === 0 ? 0.45 : encoderNodes[enc].signed,
    });
    const neighborTarget = Math.min(stateCellNodes.length - 1, enc + 1);
    edges.push({
      fromLayer: 1,
      fromIndex: enc,
      toLayer: 2,
      toIndex: neighborTarget,
      weight: 0.35,
      flux: 0.22,
    });
  }

  for (let i = 0; i < outputNodes.length; i++) {
    edges.push({
      fromLayer: 2,
      fromIndex: 0,
      toLayer: 3,
      toIndex: i,
      weight: qRow[i],
      flux: qRow[i],
    });
  }

  const isActivePack = Boolean(
    mode === "active-control" ||
      (world?.pursuit?.phase === "running" && world?.pursuit?.decision?.key),
  );
  const resolvedMode = mode ?? (isActivePack ? "active-control" : "shadow");
  const speedSuffix = speedPolicySummary
    ? ` · Cruise Q ${speedPolicySummary.state} → ${Math.round(speedPolicySummary.cruiseScale * 100)}%`
    : "";

  return {
    kind: "q-policy",
    available: true,
    mode: resolvedMode,
    title: "Pack Q-Policy · 14-Action Tabular Value Lookup",
    subtitle: `${isActivePack ? "Active pack maneuver lookup" : "Live state Q(s, a) evaluation"} · ${resolvedKey}${speedSuffix}`,
    meta: {
      algorithm: policy.algorithm ?? "pack-tabular-q-learning",
      updates: policy.updates ?? 0,
      stateCount: Object.keys(policy.q).length,
      actionCount: PACK_ACTIONS.length,
      stateKey: resolvedKey,
      selectedAction: PACK_ACTIONS[bestIndex],
      speedPolicy: speedPolicySummary,
    },
    layers: [
      { id: "state-input", title: "State Input", nodes: inputNodes },
      { id: "encoders", title: "Encoders (4)", nodes: encoderNodes },
      { id: "q-cell", title: "Q-Cell", nodes: stateCellNodes },
      { id: "output", title: "Output (14)", nodes: outputNodes },
    ],
    edges,
    stateKey: resolvedKey,
    selectedIndex: bestIndex,
  };
}

export function buildNeuralTelemetry(world = null, cameraEvidence = null, options = {}) {
  const driver = world?.pursuit?.frozenDriver ?? null;
  const policy = options.policy ?? driver?.policy ?? null;
  const obs = options.obs ?? (driver ? getLastDriverObservation(driver) : null);
  const decision = options.decision ?? driver?.lastDecision ?? null;
  const mode = options.mode ?? (driver?.status === "active" && policy ? "active-control" : "shadow");

  const ppoFrame = buildPpoNetworkFrame({
    policy,
    obs,
    mode,
    decision,
    checkpointLabel: options.checkpointLabel ?? "",
  });
  const qFrame = buildQPolicyNetworkFrame({
    packCheckpoint: options.packCheckpoint ?? null,
    world,
    mode: driver?.status === "active" ? "shadow" : undefined,
  });

  const tacticalMode = driver?.tacticalMode ?? decision?.tacticalMode ?? decision?.planner?.tacticalMode ?? null;
  const tacticalScores = driver?.tacticalScores ?? decision?.tacticalScores ?? decision?.planner?.tacticalScores ?? null;
  const hybridSearch =
    driver?.searchBestTrajectory ?? decision?.searchBestTrajectory ?? decision?.planner?.searchBestTrajectory ?? null;

  return {
    domain: RL_DOMAIN_ROLE.domain,
    tick: world?.tick ?? 0,
    tacticalMode,
    tacticalScores,
    hybridSearch,
    models: {
      ppo: {
        id: ppoFrame.meta.algorithm,
        observationSchema: ppoFrame.meta.observation,
        inputDimension: ppoFrame.meta.inputCount,
        hiddenUnits: ppoFrame.meta.hiddenCount,
        parameterCount: ppoFrame.meta.parameterCount,
        updates: ppoFrame.meta.updates,
        transitions: ppoFrame.meta.transitions,
        available: ppoFrame.available,
        tacticalMode,
        tacticalScores,
        hybridSearch,
        frame: ppoFrame,
      },
      qPolicy: {
        id: qFrame.meta.algorithm,
        stateCount: qFrame.meta.stateCount,
        actionCount: qFrame.meta.actionCount,
        stateKey: qFrame.stateKey,
        selectedAction: qFrame.meta.selectedAction,
        frame: qFrame,
      },
    },
    cameraEvidence: cameraEvidence
      ? {
          enabled: Boolean(cameraEvidence.enabled),
          available: Boolean(cameraEvidence.availability?.available ?? cameraEvidence.result),
        }
      : null,
  };
}
