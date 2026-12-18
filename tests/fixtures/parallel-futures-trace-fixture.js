/**
 * RENDERING-TEST FIXTURE. NOT produced by the decision engine and NEVER imported by runtime code.
 *
 * Generates a deterministic, schema-valid synthetic `parallel-futures-trace-v1` trace so that the ghost
 * renderer (src/render/parallel-futures-view.js) can be exercised without the search engines. Every
 * trajectory is a simple kinematic path (longitudinal braking + smooth lateral offset) in an ego-local
 * frame that is transformed to world metres; contact checks use circle chains. The scenario: a pedestrian
 * crosses from behind a parked bus while an oncoming car approaches in the opposite lane.
 */
import {
  PARALLEL_FUTURES_VERSION,
  PF_RISK_KEYS,
  PF_TRACE_SAMPLE_S,
  PF_TRACE_SCHEMA,
  classifyCandidateVerdict,
  pfRound,
  validatePlanningTrace,
} from "../../src/reinforcement/parallel-futures-contracts.js";

export const FIXTURE_LABEL =
  "SYNTHETIC RENDERING-TEST FIXTURE: deterministic kinematic paths generated for presentation tests; NOT produced by the decision engine.";
export const FIXTURE_TRACE_ID = "pf-render-fixture-synthetic-v1";
export const FIXTURE_HORIZON_S = 4.0;

const FINE_DT_S = 0.01;
const EGO_HALF_LENGTH_M = 2.1;
const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
const smooth = (u) => {
  const p = clamp(u, 0, 1);
  return p * p * (3 - 2 * p);
};

function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function localFrame(ego) {
  const s = Math.sin(ego.heading);
  const c = Math.cos(ego.heading);
  return {
    toWorld: (lx, lz) => ({ x: ego.x + s * lz + c * lx, z: ego.z + c * lz - s * lx }),
    heading: (phi) => ego.heading + phi,
  };
}

/** Surrounding participants expressed in the ego-local frame (x: local right, z: forward). */
const PARTICIPANT_SPECS = Object.freeze([
  {
    trackId: "ped-1", kind: "pedestrian", isVru: true, isHeavy: false, width: 0.55, length: 0.45,
    lx: 4.4, lz: 24.0, vlx: -1.5, vlz: 0, phi: -Math.PI / 2, circles: [[0, 0, 0.3]],
    alt: { id: "alt-hesitate", altType: "hesitate", stopAtS: 1.1, weight: 0.28, sigmaEndM: 0.55 },
    sigmaEndM: 0.9,
  },
  {
    trackId: "car-2", kind: "car", isVru: false, isHeavy: false, width: 1.85, length: 4.5,
    lx: -3.3, lz: 62.0, vlx: 0, vlz: -9.0, phi: Math.PI, circles: [[0, -1.4, 0.95], [0, 0, 0.95], [0, 1.4, 0.95]],
    alt: { id: "alt-brake", altType: "brake", brakeMps2: 3.0, weight: 0.2, sigmaEndM: 1.4 },
    sigmaEndM: 1.8,
  },
  {
    trackId: "bus-3", kind: "bus", isVru: false, isHeavy: true, width: 2.5, length: 11.5,
    lx: 4.7, lz: 17.0, vlx: 0, vlz: 0, phi: 0,
    circles: [-4.5, -3, -1.5, 0, 1.5, 3, 4.5].map((oz) => [0, oz, 1.3]),
    alt: null, sigmaEndM: 0.05,
  },
]);

function participantAt(spec, t, variant = null) {
  let tt = t;
  let vlx = spec.vlx;
  let vlz = spec.vlz;
  if (variant?.stopAtS !== undefined && t > variant.stopAtS) tt = variant.stopAtS;
  let dx = vlx * tt;
  let dz = vlz * tt;
  if (variant?.brakeMps2 !== undefined) {
    const speed = Math.hypot(vlx, vlz);
    const dist = speed * t - 0.5 * variant.brakeMps2 * t * t;
    const stopT = speed / variant.brakeMps2;
    const travelled = t >= stopT ? (speed * stopT) / 2 : dist;
    dx = (vlx / speed) * travelled;
    dz = (vlz / speed) * travelled;
  }
  return { lx: spec.lx + dx, lz: spec.lz + dz };
}

/** Integrates one candidate program into ego-local samples every 0.1 s. */
function integrateEgo(program, v0, horizonS) {
  const steps = Math.round(horizonS / FINE_DT_S);
  const lz = new Float64Array(steps + 1);
  const lx = new Float64Array(steps + 1);
  const speed = new Float64Array(steps + 1);
  const segIndex = new Int32Array(steps + 1);
  let v = v0;
  let z = 0;
  for (let i = 0; i <= steps; i++) {
    const t = i * FINE_DT_S;
    let k = program.length - 1;
    for (let s = 0; s < program.length; s++) {
      if (t < program[s].endS - 1e-9) { k = s; break; }
    }
    const seg = program[k];
    const from = k === 0 ? 0 : program[k - 1].lateralTargetM;
    const steerS = seg.steerS ?? Math.min(1.4, seg.endS - seg.startS);
    lx[i] = from + (seg.lateralTargetM - from) * smooth((t - seg.startS) / steerS);
    lz[i] = z;
    speed[i] = v;
    segIndex[i] = k;
    v = Math.max(0, v - (seg.decelMps2 ?? 0) * FINE_DT_S);
    z += v * FINE_DT_S;
  }
  const out = [];
  let phi = 0;
  for (let n = 0; n <= Math.round(horizonS / PF_TRACE_SAMPLE_S); n++) {
    const i = Math.min(steps, n * 10);
    const a = Math.max(0, i - 1);
    const b = Math.min(steps, i + 1);
    const dx = lx[b] - lx[a];
    const dz = lz[b] - lz[a];
    if (Math.hypot(dx, dz) > 1e-5) phi = Math.atan2(dx, dz);
    out.push({ t: pfRound(n * PF_TRACE_SAMPLE_S, 3), lx: lx[i], lz: lz[i], phi: n === 0 ? 0 : phi, speed: speed[i], segment: segIndex[i] });
  }
  return out;
}

/** First circle-chain contact with the nominal participants, plus the smallest clearance seen on the way. */
function scanPath(samples) {
  let minClearanceM = Infinity;
  for (const sample of samples) {
    const ego = [-1.3, 0, 1.3].map((o) => ({ x: sample.lx + Math.sin(sample.phi) * o, z: sample.lz + Math.cos(sample.phi) * o, r: 1.0 }));
    for (const spec of PARTICIPANT_SPECS) {
      const base = participantAt(spec, sample.t);
      for (const [ox, oz, r] of spec.circles) {
        const px = base.lx + Math.cos(spec.phi) * ox + Math.sin(spec.phi) * oz;
        const pz = base.lz - Math.sin(spec.phi) * ox + Math.cos(spec.phi) * oz;
        for (const e of ego) {
          const clearance = Math.hypot(e.x - px, e.z - pz) - (e.r + r);
          minClearanceM = Math.min(minClearanceM, clearance);
          if (clearance < 0) {
            const k = e.r / (e.r + r);
            return { contact: { sample, spec, lx: e.x + (px - e.x) * k, lz: e.z + (pz - e.z) * k }, minClearanceM };
          }
        }
      }
    }
  }
  return { contact: null, minClearanceM };
}

/** Smallest nominal clearance (m) of a fixture candidate program; negative means contact. Used by fixture self-checks. */
export function measureFixtureClearanceM(candidateId, egoSpeed = 11.0) {
  const spec = CANDIDATE_SPECS.find((s) => s.id === candidateId);
  if (!spec?.program) return null;
  const { minClearanceM } = scanPath(integrateEgo(spec.program, egoSpeed, FIXTURE_HORIZON_S));
  return minClearanceM;
}

function participantTrack(spec, frame, horizonS, variant) {
  const points = [];
  for (let n = 0; n <= Math.round(horizonS / PF_TRACE_SAMPLE_S); n++) {
    const t = pfRound(n * PF_TRACE_SAMPLE_S, 3);
    const p = participantAt(spec, t, variant);
    const w = frame.toWorld(p.lx, p.lz);
    points.push({ t, x: pfRound(w.x, 3), z: pfRound(w.z, 3), heading: pfRound(frame.heading(spec.phi), 4) });
  }
  return points;
}

function predictedParticipants(frame, horizonS) {
  return PARTICIPANT_SPECS.map((spec) => {
    const branches = [{
      id: "nominal", weight: spec.alt ? 1 - spec.alt.weight : 1, altType: "nominal",
      points: participantTrack(spec, frame, horizonS, null), sigmaEndM: spec.sigmaEndM,
    }];
    if (spec.alt) {
      branches.push({
        id: spec.alt.id, weight: spec.alt.weight, altType: spec.alt.altType,
        points: participantTrack(spec, frame, horizonS, spec.alt), sigmaEndM: spec.alt.sigmaEndM,
      });
    }
    return {
      trackId: spec.trackId, kind: spec.kind, width: spec.width, length: spec.length,
      isVru: spec.isVru, isHeavy: spec.isHeavy, branches,
    };
  });
}

const RISK_SHAPES = Object.freeze({
  accepted: { frontal: 0.04, rear: 0.1, lateral: 0.05, vru: 0.03, heavy: 0.02, boundary: 0.02, stability: 0.06, feasibility: 0.01, uncertainty: 0.05, secondary: 0.04 },
  uncertain: { frontal: 0.12, rear: 0.14, lateral: 0.2, vru: 0.22, heavy: 0.06, boundary: 0.05, stability: 0.12, feasibility: 0.02, uncertainty: 0.34, secondary: 0.1 },
  rejected: { frontal: 0.74, rear: 0.02, lateral: 0.2, vru: 0.66, heavy: 0.08, boundary: 0.05, stability: 0.1, feasibility: 0.04, uncertainty: 0.18, secondary: 0.12 },
});

function makeEvaluation(kind, rng, extras = {}) {
  const base = RISK_SHAPES[kind];
  const risks = {};
  for (const key of PF_RISK_KEYS) risks[key] = pfRound(clamp(base[key] * (0.9 + 0.2 * rng()), 0, 1), 4);
  const cumulativeRisk = pfRound(Object.values(risks).reduce((a, b) => a + b, 0) / 4, 4);
  const spread = kind === "uncertain" ? 0.31 : kind === "rejected" ? 0.18 : 0.05;
  return {
    accepted: kind !== "rejected",
    hardViolations: extras.hard ?? [],
    softViolations: extras.soft ?? [],
    rejectionReasons: extras.reasons ?? [],
    cumulativeRisk,
    cvar90Risk: pfRound(cumulativeRisk * 1.35, 4),
    score: pfRound(1.6 - cumulativeRisk * 4.2 + (extras.progress ?? 0), 4),
    risks,
    uncertainty: {
      label: kind === "uncertain" ? "uncertain" : "certain",
      scenarioRiskStd: pfRound(kind === "uncertain" ? 0.16 : 0.03, 4),
      scenarioRiskMin: pfRound(Math.max(0, cumulativeRisk - spread / 2), 4),
      scenarioRiskMax: pfRound(cumulativeRisk + spread / 2, 4),
      contactInSomeScenario: Boolean(extras.contactInSomeScenario),
    },
    horizonS: FIXTURE_HORIZON_S,
  };
}

const BRAKE_MODERATE = { strategyId: "brake-moderate", label: "Brake 4.5 m/s^2", family: "longitudinal", startS: 0, endS: 1.2, lateralTargetM: -1.8, decelMps2: 4.5 };

/** Program specs: `program` drives the integrator; `segments` is what the trace reports as the action sequence. */
const CANDIDATE_SPECS = Object.freeze([
  {
    id: "pf-c00", origin: "coverage", label: "maintain-speed",
    program: [{ strategyId: "maintain", label: "Maintain speed", family: "longitudinal", startS: 0, endS: 4.0, lateralTargetM: 0, decelMps2: 0 }],
    outcome: "rejected", reason: "predicted frontal contact with the crossing pedestrian",
  },
  {
    id: "pf-c01", origin: "coverage", label: "brake-hard",
    program: [{ strategyId: "brake-hard", label: "Brake 8.5 m/s^2", family: "longitudinal", startS: 0, endS: 4.0, lateralTargetM: 0, decelMps2: 8.5 }],
    outcome: "accepted",
  },
  {
    id: "pf-c02", origin: "coverage", label: "swerve-left",
    program: [{ strategyId: "swerve-left", label: "Swerve left 3.2 m", family: "lateral", startS: 0, endS: 4.0, lateralTargetM: -3.2, decelMps2: 0, steerS: 1.6 }],
    outcome: "rejected", reason: "predicted head-on contact with oncoming traffic",
  },
  {
    id: "pf-c03", origin: "coverage", label: "swerve-right",
    program: [{ strategyId: "swerve-right", label: "Swerve right 3.4 m", family: "lateral", startS: 0, endS: 4.0, lateralTargetM: 3.4, decelMps2: 0, steerS: 1.5 }],
    outcome: "rejected", reason: "predicted side contact with the parked heavy vehicle",
  },
  {
    id: "pf-c04", origin: "rl-prior", label: "brake-then-left-lane",
    program: [
      { strategyId: "brake-firm", label: "Brake 5.5 m/s^2", family: "longitudinal", startS: 0, endS: 1.0, lateralTargetM: 0, decelMps2: 5.5 },
      { strategyId: "lane-shift-left", label: "Shift left 2.4 m", family: "lateral", startS: 1.0, endS: 4.0, lateralTargetM: -2.4, decelMps2: 2.2, steerS: 1.6 },
    ],
    outcome: "uncertain", soft: ["occlusion-margin"],
  },
  {
    id: "pf-c05", origin: "rl-trim", label: "brake-and-ease-left",
    program: [BRAKE_MODERATE, { strategyId: "hold-lane-offset", label: "Hold lane offset", family: "lateral", startS: 1.2, endS: 4.0, lateralTargetM: -1.8, decelMps2: 4.5 }],
    outcome: "accepted", selected: true,
  },
  {
    id: "pf-c06", origin: "refine", label: "ease-left-refined", parentId: "pf-c05", depth: 1,
    program: [BRAKE_MODERATE, { strategyId: "ease-left-more", label: "Ease further left", family: "lateral", startS: 1.2, endS: 4.0, lateralTargetM: -2.6, decelMps2: 3.0, steerS: 1.4 }],
    outcome: "accepted",
  },
  {
    id: "pf-c07", origin: "branch", label: "uncertain-branch-continuation", parentId: "pf-c04", depth: 1,
    prefixOf: "pf-c04", prefixUntilS: 1.0,
    program: [
      { strategyId: "brake-firm", label: "Brake 5.5 m/s^2", family: "longitudinal", startS: 0, endS: 1.0, lateralTargetM: 0, decelMps2: 5.5 },
      { strategyId: "lane-shift-right-short", label: "Shift right 1.2 m", family: "lateral", startS: 1.0, endS: 4.0, lateralTargetM: 1.2, decelMps2: 2.6, steerS: 1.5 },
    ],
    continuationOnlyFromS: 1.0,
    outcome: "uncertain", soft: ["occlusion-margin"], contactInSomeScenario: true,
  },
  {
    id: "pf-c08", origin: "sample", label: "late-brake",
    program: [
      { strategyId: "maintain", label: "Maintain", family: "longitudinal", startS: 0, endS: 1.5, lateralTargetM: 0, decelMps2: 0 },
      { strategyId: "brake-hard", label: "Brake 8 m/s^2", family: "longitudinal", startS: 1.5, endS: 4.0, lateralTargetM: 0, decelMps2: 8.0 },
    ],
    outcome: "rejected", reason: "predicted contact with the crossing pedestrian after late braking",
  },
  {
    id: "pf-c09", origin: "tree-expansion", label: "hard-reverse-left", status: "pruned-prefix",
    pruneReason: "prefix-infeasible: lateral acceleration exceeds the friction limit at t=0.4 s",
    program: null,
  },
  {
    id: "pf-c10", origin: "warm-start", label: "continue-previous-plan", status: "pruned-dominated",
    pruneReason: "dominated: lower bound exceeds the incumbent pf-c05",
    program: [{ strategyId: "previous-plan", label: "Continue previous plan", family: "longitudinal", startS: 0, endS: 4.0, lateralTargetM: 0.6, decelMps2: 1.5 }],
    keepSamples: 9,
  },
  {
    id: "pf-c11", origin: "fallback", label: "minimum-risk-stop",
    program: [{ strategyId: "stop-in-lane", label: "Stop in lane", family: "longitudinal", startS: 0, endS: 4.0, lateralTargetM: -0.3, decelMps2: 9.5, steerS: 1.0 }],
    outcome: "accepted", noReactions: true,
  },
  {
    id: "pf-c12", origin: "learned-prior", label: "veer-left-brake-soft",
    program: [{ strategyId: "veer-left-brake-soft", label: "Veer left, soft brake", family: "lateral", startS: 0, endS: 4.0, lateralTargetM: -2.1, decelMps2: 3.4, steerS: 1.8 }],
    outcome: "uncertain", soft: ["occlusion-margin"], contactInSomeScenario: true,
  },
  {
    id: "pf-c13", origin: "coverage", label: "veer-right-brake", status: "unexplored",
    program: null,
  },
]);

function reportedSegments(spec) {
  if (!spec.program) {
    return [{ strategyId: spec.label, label: spec.label, family: "longitudinal", startS: 0, endS: 0.5, lateralTargetM: 0 }];
  }
  return spec.program
    .filter((seg) => spec.continuationOnlyFromS === undefined || seg.startS >= spec.continuationOnlyFromS)
    .map(({ strategyId, label, family, startS, endS, lateralTargetM }) => ({ strategyId, label, family, startS, endS, lateralTargetM }));
}

/**
 * Builds the deterministic synthetic trace.
 * options: { seed, ego: { x, z, heading, speed }, traceId, includeReactions }
 */
export function createSyntheticParallelFuturesTrace(options = {}) {
  const rng = mulberry32(options.seed ?? 7);
  const ego = { x: 36.5, z: -112.0, heading: 0.62, speed: 11.0, ...(options.ego ?? {}) };
  const includeReactions = options.includeReactions !== false;
  const frame = localFrame(ego);
  const selectedId = CANDIDATE_SPECS.find((s) => s.selected).id;

  const evaluatedSpecs = CANDIDATE_SPECS.filter((s) => (s.status ?? "evaluated") === "evaluated");
  const orderOf = new Map(evaluatedSpecs.map((s, i) => [s.id, i]));

  const candidates = CANDIDATE_SPECS.map((spec) => {
    const status = spec.status ?? "evaluated";
    const candidate = {
      id: spec.id,
      parentId: spec.parentId ?? null,
      depth: spec.depth ?? 0,
      origin: spec.origin,
      status,
      verdict: null,
      evaluationOrder: orderOf.get(spec.id) ?? null,
      segments: reportedSegments(spec),
      evaluation: null,
      pruneReason: spec.pruneReason ?? null,
      predictedEgo: null,
      predictedCollision: null,
      predictedParticipants: null,
    };
    if (spec.program) {
      let samples = integrateEgo(spec.program, ego.speed, FIXTURE_HORIZON_S);
      let contact = null;
      if (status === "evaluated") {
        contact = scanPath(samples).contact;
        if (contact) {
          const keep = Math.min(samples.length, Math.round(contact.sample.t / PF_TRACE_SAMPLE_S) + 2);
          samples = samples.slice(0, keep);
        }
      } else if (spec.keepSamples) {
        samples = samples.slice(0, spec.keepSamples);
      }
      candidate.predictedEgo = samples.map((s) => {
        const w = frame.toWorld(s.lx, s.lz);
        return {
          t: s.t, x: pfRound(w.x, 3), z: pfRound(w.z, 3), heading: pfRound(frame.heading(s.phi), 4),
          speed: pfRound(s.speed, 3), segment: Math.min(s.segment, candidate.segments.length - 1),
        };
      });
      if (contact) {
        const w = frame.toWorld(contact.lx, contact.lz);
        const egoSpeed = contact.sample.speed;
        candidate.predictedCollision = {
          t: contact.sample.t, x: pfRound(w.x, 3), z: pfRound(w.z, 3), trackId: contact.spec.trackId,
          role: contact.spec.isVru ? "vru" : contact.spec.isHeavy ? "lateral" : "frontal",
          relSpeedMps: pfRound(Math.hypot(egoSpeed * Math.sin(contact.sample.phi) - contact.spec.vlx, egoSpeed * Math.cos(contact.sample.phi) - contact.spec.vlz), 3),
        };
      }
    }
    if (status === "evaluated") {
      const outcome = spec.outcome;
      const extras = outcome === "rejected"
        ? {
            hard: [candidate.predictedCollision ? "collision" : "road-departure"],
            reasons: [spec.reason ?? "hard violation"],
          }
        : { soft: spec.soft, contactInSomeScenario: spec.contactInSomeScenario, progress: spec.id === selectedId ? 0.5 : 0 };
      candidate.evaluation = makeEvaluation(outcome, rng, extras);
      if (includeReactions && !spec.noReactions) candidate.predictedParticipants = predictedParticipants(frame, FIXTURE_HORIZON_S);
    }
    return candidate;
  });
  for (const candidate of candidates) candidate.verdict = classifyCandidateVerdict(candidate, selectedId);

  const trace = {
    schema: PF_TRACE_SCHEMA,
    version: PARALLEL_FUTURES_VERSION,
    traceId: options.traceId ?? FIXTURE_TRACE_ID,
    fixture: { synthetic: true, renderingTestOnly: true, label: FIXTURE_LABEL },
    tick: 4180,
    tS: 69.667,
    timing: { planningWallMs: 41.2, modeledLatencyMs: 120, deadlineMs: 160 },
    legalSensorOnly: true,
    oracle: false,
    initialState: {
      ego: { x: ego.x, z: ego.z, heading: ego.heading, speed: ego.speed },
      participants: PARTICIPANT_SPECS.map((spec) => {
        const p = frame.toWorld(spec.lx, spec.lz);
        return {
          trackId: spec.trackId, kind: spec.kind, x: pfRound(p.x, 3), z: pfRound(p.z, 3),
          heading: pfRound(frame.heading(spec.phi), 4), speed: Math.hypot(spec.vlx, spec.vlz),
          width: spec.width, length: spec.length, isVru: spec.isVru, isHeavy: spec.isHeavy,
        };
      }),
    },
    complexity: { score: 0.81, level: "complex" },
    budget: { maxFutures: 24, used: { futures: evaluatedSpecs.length }, stopReason: "voi-converged" },
    selectedId,
    candidates,
  };
  const check = validatePlanningTrace(trace);
  if (!check.ok) throw new Error(`parallel-futures fixture is not schema-valid: ${check.errors.join("; ")}`);
  return trace;
}

export const FIXTURE_EGO_HALF_LENGTH_M = EGO_HALF_LENGTH_M;
