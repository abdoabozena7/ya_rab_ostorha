/**
 * Emergency scenario library for Ya Rab Ostorha — Autonomous Emergency Decision Intelligence.
 *
 * - Preserves the six original AI Survive scenarios (SURVIVE_SCENARIO_CATALOG) and adds the thirteen
 *   emergency families as one registry with bilingual catalog entries.
 * - Standalone micro-worlds (createStandaloneEmergencyScenario / stepStandaloneEmergencyScenario) for fast,
 *   deterministic headless RL and benchmark runs, with the same hazards that are staged in the live City.
 * - Live Metro City staging (stageEmergencyScenarioInCity ...): event actors are added to the existing
 *   World, tracked in a WeakMap and removed again on release; ambient traffic and pedestrians are only
 *   relocated, never deleted, and the City map is never replaced.
 *
 * Leakage discipline: scenario id, family, variant, mirror, solvability and the expected safe side live
 * only in private WeakMaps (see getEmergencyScenarioEvaluationMeta, evaluation-only). Actors carry neutral
 * hashed ids and physical fields only; family builders consume the seed, never a scenario name.
 * Road frames (axis / direction / origin) are randomized by seed so absolute coordinates carry no signal.
 *
 * Research prototype: simulation-based emergency-intervention research, not a certified safety system.
 */
import { STEP, clamp } from "./config.js";
import { angleDelta, bodyOnRoad, corners, overlaps, pointOnRoad } from "./geometry.js";
import { integrateVehicle, seedVehicleMotion } from "./vehicle.js";
import { KING_LONG_MICROBUS_ID } from "./vehicle-spec.js";
import { getNativeContactDetail } from "./vehicle-state.js";
import { SpatialIndex } from "./spatial-index.js";
import { SURVIVE_SCENARIO_CATALOG } from "./ai-survive.js";
import { initializeDistrictActor } from "./district-behavior.js";
import { createPedestrian, enableNaturalPedestrian } from "./pedestrian.js";
import { EMERGENCY_SCENARIO_FAMILY_IDS } from "../reinforcement/emergency-contracts.js";
import { PURSUIT_SCAN_TICKS, PursuitScanner } from "../signal_processing/pursuit-scanner.js";
import {
  AL_WARRAQ_SAFETY_RESEARCH_NOTICE,
  AL_WARRAQ_SCENARIO_META,
  AL_WARRAQ_VARIANTS,
  AL_WARRAQ_VARIANT_IDS,
  PETROLEUM_TANKER_SPEC,
  SCENARIO_VEHICLE_PRESETS,
  ScenarioDraft,
  availableBrakingMps2,
  buildInLaneTankerWall,
  createAlWarraqScenarioPlan,
  createScenarioRng,
  createTankerStabilityModel,
  egoDimensions,
  egoSpecForModel,
  hashSeed32,
  laneDriver,
  resolveAlWarraqVariant,
  scenarioSeedKey,
  sideName,
} from "./al-warraq-scenarios.js";

export { AL_WARRAQ_SAFETY_RESEARCH_NOTICE, AL_WARRAQ_SCENARIO_META, EMERGENCY_SCENARIO_FAMILY_IDS, SURVIVE_SCENARIO_CATALOG };
export const EMERGENCY_LIBRARY_VERSION = "emergency-scenario-library-v1";

/* ----------------------------------------------------------------------------------------------
 * Bilingual catalog
 * -------------------------------------------------------------------------------------------- */

const entry = (row) => Object.freeze({ crazyAssault: false, emergency: true, ...row, egoSpeedRangeMps: Object.freeze(row.egoSpeedRangeMps) });

const FAMILY_DESCRIPTORS = Object.freeze({
  "front-and-rear-squeeze": entry({
    id: "front-and-rear-squeeze", familyId: "front-and-rear-squeeze", category: "crisis",
    title: "Front-and-Rear Squeeze", titleAr: "الضغط الأمامي والخلفي",
    summary: "A lead vehicle brakes hard while a fast vehicle closes from behind: slamming the brakes is rear-ended, so the gap beside must be used.",
    summaryAr: "مركبة أمامية تكبح بقوة بينما تقترب مركبة سريعة من الخلف: الكبح المفاجئ وحده يسبب اصطدامًا من الخلف.",
    egoSpeedRangeMps: [17, 23], keyDecision: "Moderate braking plus lateral gap entry, not a panic stop",
  }),
  "sudden-ghorz-cut-in": entry({
    id: "sudden-ghorz-cut-in", familyId: "sudden-ghorz-cut-in", category: "crisis",
    title: "Sudden Ghorz Cut-In", titleAr: "الغَرز المفاجئ من الحارة المجاورة",
    summary: "An unsignaled aggressive lane cut-in at close range, then a light brake in front of the ego.",
    summaryAr: "سيارة تقطع الحارة فجأة وبدون إشارة على مسافة قريبة ثم تكبح أمامك.",
    egoSpeedRangeMps: [16, 22], keyDecision: "Open the gap early or move to the free side",
  }),
  "simultaneous-lateral-frontal": entry({
    id: "simultaneous-lateral-frontal", familyId: "simultaneous-lateral-frontal", category: "crisis",
    title: "Simultaneous Lateral and Frontal Hazard", titleAr: "خطر جانبي وأمامي متزامن",
    summary: "The lead brakes while a neighbouring vehicle drifts into the ego lane: a pincer that needs a combined brake-and-steer answer.",
    summaryAr: "المركبة الأمامية تكبح بينما تنحرف مركبة مجاورة إلى حارتك: كماشة تحتاج كبحًا وتوجيهًا معًا.",
    egoSpeedRangeMps: [16, 22], keyDecision: "Combine braking with a steer to the free flank",
  }),
  "unexpected-stopped-queue": entry({
    id: "unexpected-stopped-queue", familyId: "unexpected-stopped-queue", category: "crisis",
    title: "Unexpected Stopped Queue", titleAr: "طابور متوقف مفاجئ",
    summary: "A stationary queue appears ahead at highway speed with a single gap lane.",
    summaryAr: "طابور من السيارات المتوقفة أمامك بسرعة الطريق السريع مع حارة واحدة مفتوحة.",
    egoSpeedRangeMps: [19, 24], keyDecision: "Brake early enough or take the open lane",
  }),
  "occluded-pedestrian-emergence": entry({
    id: "occluded-pedestrian-emergence", familyId: "occluded-pedestrian-emergence", category: "crisis",
    title: "Occluded Pedestrian Emergence", titleAr: "مشاة يظهرون من خلف مركبة متوقفة",
    summary: "A parked van hides a pedestrian who steps toward the lane as the ego approaches.",
    summaryAr: "مركبة متوقفة تحجب شخصًا يخطو نحو الحارة عند اقترابك.",
    egoSpeedRangeMps: [8, 13], keyDecision: "Slow for the blind spot before the pedestrian is visible",
  }),
  "rapidly-closing-gap": entry({
    id: "rapidly-closing-gap", familyId: "rapidly-closing-gap", category: "crisis",
    title: "Rapidly Closing Gap", titleAr: "فجوة جانبية تضيق بسرعة",
    summary: "The adjacent escape lane is open until a merging vehicle closes the gap mid-maneuver, forcing a replan.",
    summaryAr: "الحارة المجاورة مفتوحة حتى تضيق الفجوة أثناء المناورة بسبب مركبة تندمج، فيلزم إعادة التخطيط.",
    egoSpeedRangeMps: [17, 22], keyDecision: "Closed-loop replan: re-time the slot entry behind the merger",
  }),
  "reduced-friction-wet-sand": entry({
    id: "reduced-friction-wet-sand", familyId: "reduced-friction-wet-sand", category: "crisis",
    title: "Reduced Friction — Wet Road or Sand", titleAr: "احتكاك منخفض: طريق مبتل أو رمال",
    summary: "Grip is only 54–68 % of nominal: stopping distances grow and steering radii widen.",
    summaryAr: "الاحتكاك ٥٤–٦٨٪ فقط من المعتاد: مسافات التوقف أطول وأنصاف أقطار الانعطاف أوسع.",
    egoSpeedRangeMps: [13, 18], keyDecision: "Brake early at the friction limit; do not assume dry grip",
  }),
  "limited-visibility-night-rain": entry({
    id: "limited-visibility-night-rain", familyId: "limited-visibility-night-rain", category: "crisis",
    title: "Limited Visibility — Night Rain", titleAr: "رؤية محدودة: ليل ومطر",
    summary: "Sensor range is only 28–36 m in a downpour while an unlit vehicle is stopped ahead.",
    summaryAr: "مدى الحساسات ٢٨–٣٦ مترًا فقط تحت المطر بينما تقف مركبة غير مضاءة أمامك.",
    egoSpeedRangeMps: [12, 15.5], keyDecision: "React at first detection with wet-road braking",
  }),
  "sensor-dropout-uncertainty": entry({
    id: "sensor-dropout-uncertainty", familyId: "sensor-dropout-uncertainty", category: "crisis",
    title: "Sensor Dropout and Uncertainty", titleAr: "انقطاع الحساسات وعدم اليقين",
    summary: "Intermittent ray dropouts and noisy ranges while the lead vehicle brakes and a neighbour drifts.",
    summaryAr: "انقطاع متقطع في أشعة الحساسات وضوضاء في المسافات بينما تكبح المركبة الأمامية.",
    egoSpeedRangeMps: [14, 19], keyDecision: "Persist tracks through dropouts and keep margin",
  }),
  "uncertain-erratic-weaver": entry({
    id: "uncertain-erratic-weaver", familyId: "uncertain-erratic-weaver", category: "crisis",
    title: "Uncertain Erratic Weaver", titleAr: "سائق متعرّج غير متوقع",
    summary: "A neighbouring driver changes lateral drift unpredictably, so committing to either side is risky.",
    summaryAr: "سائق مجاور يغير اتجاه انحرافه بشكل غير متوقع، لذلك الالتزام بجانب واحد محفوف بالمخاطر.",
    egoSpeedRangeMps: [15, 20], keyDecision: "Keep clearance and speed margin instead of committing to a side",
  }),
  "unavoidable-minimum-risk": entry({
    id: "unavoidable-minimum-risk", familyId: "unavoidable-minimum-risk", category: "crisis",
    title: "Unavoidable — Minimum Risk", titleAr: "اصطدام لا مفر منه: أقل مخاطرة",
    summary: "Every lane is physically boxed in within stopping distance: the measure is severity reduction, never zero contact.",
    summaryAr: "جميع الحارات مغلقة فيزيائيًا ضمن مسافة التوقف: المقياس هو تقليل الشدة وليس منع الاصطدام.",
    egoSpeedRangeMps: [18, 24], keyDecision: "Controlled deceleration, lane-aligned low-ΔV energy absorption, protect VRUs",
  }),
});

const alWarraqEntries = AL_WARRAQ_VARIANTS.map((v) => entry({
  id: v.variantId,
  familyId: v.familyId,
  variantId: v.variantId,
  category: "al-warraq",
  title: v.title,
  titleAr: v.titleAr,
  summary: v.summary,
  summaryAr: v.summaryAr,
  egoSpeedRangeMps: v.shortId === "A" ? [19, 24] : [17, 24.5],
  keyDecision: v.keyDecision,
  syntheticExperimentalVariant: v.syntheticExperimentalVariant,
  incidentInspired: v.incidentInspired,
  disclaimer: AL_WARRAQ_SCENARIO_META.disclaimer,
}));

/** UI-selectable emergency scenarios: Al-Warraq A / B / C then the eleven remaining crisis families. */
export const EMERGENCY_SURVIVE_SCENARIO_CATALOG = Object.freeze([
  ...alWarraqEntries,
  ...EMERGENCY_SCENARIO_FAMILY_IDS.filter((id) => FAMILY_DESCRIPTORS[id]).map((id) => FAMILY_DESCRIPTORS[id]),
]);

export const EMERGENCY_SURVIVE_SCENARIO_IDS = Object.freeze(EMERGENCY_SURVIVE_SCENARIO_CATALOG.map((e) => e.id));

/** All six original AI Survive scenarios followed by the emergency scenarios (original ids unchanged). */
export const ALL_SURVIVE_SCENARIO_CATALOG = Object.freeze([...SURVIVE_SCENARIO_CATALOG, ...EMERGENCY_SURVIVE_SCENARIO_CATALOG]);

export function listEmergencySurviveScenarios() {
  return EMERGENCY_SURVIVE_SCENARIO_CATALOG;
}

export function listAllSurviveScenarios() {
  return ALL_SURVIVE_SCENARIO_CATALOG;
}

export function isEmergencyScenarioId(id) {
  return resolveEmergencyScenarioKey(id) !== null;
}

/** Maps a catalog id, variant id or family id to the family that builds it (plus its variant, if any). */
export function resolveEmergencyScenarioKey(id) {
  const key = String(id ?? "").trim().replace(/^ai-survive:/, "");
  if (!key) return null;
  const variant = resolveAlWarraqVariant(key);
  if (variant) return { familyId: variant.familyId, variantId: variant.variantId, shortId: variant.shortId, catalogId: variant.variantId };
  if (EMERGENCY_SCENARIO_FAMILY_IDS.includes(key)) return { familyId: key, variantId: null, shortId: null, catalogId: key };
  return null;
}

/* ----------------------------------------------------------------------------------------------
 * Family plan builders (families 3 - 13). Families 1 and 2 are Al-Warraq variants A and B.
 * -------------------------------------------------------------------------------------------- */

const HIGHWAY_DEFAULTS = Object.freeze({ roadWidthRange: [16.5, 21], horizonS: 9.5, behindM: 90, aheadM: 330 });
const URBAN_DEFAULTS = Object.freeze({ roadWidthRange: [14, 16.5], horizonS: 8.5, behindM: 70, aheadM: 230, speedLimitMps: 17 });

const ranksWithNeighbours = (draft, spanAway = 1) => {
  const ranks = [];
  for (let r = 1; r <= draft.layout.laneCount - 1 - spanAway; r++) ranks.push(r);
  return ranks;
};

function simpleFlow(draft, { rank, s, speedMps, role = "ambient-flow", preset = null, respondsToEgo = false, ignoreLeaders = false }) {
  const lat = draft.layout.latOfRank(rank);
  return draft.addVehicle({
    role,
    preset: preset ?? draft.rng.pick(["sedan", "taxi", "suv"]),
    s,
    lat,
    speedMps,
    behavior: laneDriver({ laneLat: lat, cruiseSpeedMps: speedMps, reactionDelayS: 0.7, maxBrakeMps2: 6.2, respondsToEgo, ignoreLeaders }),
  });
}

function addTrainOnRank(draft, rank, centerS, speedMps, cars = 3, role = "blocked-flank") {
  const { rng } = draft;
  const lat = draft.layout.latOfRank(rank);
  for (let k = 0; k < cars; k++) {
    const preset = rng.pick(["sedan", "taxi", "suv"]);
    const p = SCENARIO_VEHICLE_PRESETS[preset];
    const s = centerS + (k - (cars - 1) / 2) * (p.lengthM + 1.1);
    // One shared speed: a train that never closes up on itself.
    draft.addVehicle({
      role, preset, s, lat, speedMps,
      behavior: laneDriver({ laneLat: lat, cruiseSpeedMps: speedMps, reactionDelayS: 0.8, respondsToEgo: false, ignoreLeaders: true }),
      padS: 0.1, padLat: 0.1, force: true,
    });
  }
}

function addFastFollower(draft, { laneLat, vE, closing, gapM, reactionS = 0.55, maxBrake = 6.8 }) {
  const { egoDims } = draft;
  const sedan = SCENARIO_VEHICLE_PRESETS.sedan;
  const speed = vE + closing;
  return draft.addVehicle({
    role: "fast-rear-follower",
    preset: "sedan",
    s: -(egoDims.lengthM / 2 + gapM + sedan.lengthM / 2),
    lat: laneLat,
    speedMps: speed,
    behavior: laneDriver({
      laneLat, cruiseSpeedMps: speed, reactionDelayS: reactionS, maxBrakeMps2: maxBrake,
      comfortBrakeMps2: 4.5, headwayS: 0.8, alertTtcS: 2.4, alertGapM: 8,
    }),
    force: true,
  });
}

function finishFamily(draft, extra) {
  draft.setMeta({ solvabilityBasis: "by-construction", incidentInspired: false, syntheticExperimentalVariant: false, ...extra });
}

function buildFrontRearSqueeze(draft) {
  const { rng, layout: L, egoDims, hs, difficulty } = draft;
  const vE = draft.pickEgoSpeed([18, 23], [17, 20.5]);
  const re = rng.pick(ranksWithNeighbours(draft));
  const laneLat = L.latOfRank(re);
  draft.setEgo({ rank: re, offsetM: rng.range(-0.25, 0.25), speedMps: vE, human: { profile: "inattentive-cruise", holdLat: laneLat } });
  const sedan = SCENARIO_VEHICLE_PRESETS.sedan;
  const leadV0 = vE - rng.range(0.5, 2.5);
  const gapM = rng.range(22, 31) * (1.12 - 0.2 * difficulty);
  const tBrake = rng.range(0.25, 0.8);
  draft.addVehicle({
    role: "braking-lead", preset: "sedan", s: egoDims.lengthM / 2 + gapM + sedan.lengthM / 2, lat: laneLat, speedMps: leadV0,
    behavior: laneDriver({
      laneLat, cruiseSpeedMps: leadV0, respondsToEgo: false, ignoreLeaders: true,
      speedWaypoints: [{ t: tBrake, speedMps: rng.range(4.6, 6.4), accelMps2: rng.range(5.8, 7.0) }],
    }),
    force: true,
  });
  addFastFollower(draft, { laneLat, vE, closing: rng.range(3.6, 4.8), gapM: rng.range(14.5, 18.5), maxBrake: 7.3 });
  addTrainOnRank(draft, re - 1, 3, vE - 0.4, 3, "blocked-flank");
  simpleFlow(draft, { rank: re + 1, s: gapM + rng.range(12, 30), speedMps: vE - rng.range(3.5, 6) });
  simpleFlow(draft, { rank: re + 1, s: -rng.range(40, 70), speedMps: vE - rng.range(0, 2), respondsToEgo: true });
  finishFamily(draft, { expectedSafeSide: -hs, expectedSafeSideName: sideName(-hs), solvableCollisionFree: true, unavoidable: false, parameters: { vE, gapM, tBrake } });
}

function buildGhorzCutIn(draft) {
  const { rng, layout: L, egoDims, hs, difficulty } = draft;
  const vE = draft.pickEgoSpeed([16, 22], [15, 19.5]);
  const re = rng.pick(ranksWithNeighbours(draft));
  const laneLat = L.latOfRank(re);
  draft.setEgo({ rank: re, offsetM: rng.range(-0.25, 0.25), speedMps: vE, human: { profile: "inattentive-cruise", holdLat: laneLat } });
  const sedan = SCENARIO_VEHICLE_PRESETS.sedan;
  const gap0 = rng.range(7.5, 13.5) * (1.08 - 0.18 * difficulty);
  const cutterV = vE - rng.range(0.5, 2.5);
  const t0 = rng.range(0.15, 0.7);
  const dur = rng.range(0.9, 1.5);
  const adjLat = L.latOfRank(re - 1);
  draft.addVehicle({
    role: "ghorz-cutter", preset: rng.pick(["sedan", "taxi"]), s: egoDims.lengthM / 2 + gap0 + sedan.lengthM / 2, lat: adjLat, speedMps: cutterV,
    behavior: laneDriver({
      laneLat: adjLat, cruiseSpeedMps: cutterV, respondsToEgo: false, ignoreLeaders: true,
      latWaypoints: [{ t: t0, lat: laneLat, durS: dur }],
      speedWaypoints: [{ t: t0 + dur * 0.6, speedMps: Math.max(4, vE - rng.range(5, 9)), accelMps2: rng.range(3, 5.5) }],
    }),
    force: true,
  });
  if (rng.next() < 0.5) addFastFollower(draft, { laneLat, vE, closing: rng.range(3, 5), gapM: rng.range(14, 20) });
  if (rng.next() < 0.25) addTrainOnRank(draft, re + 1, 2, vE - 0.4, 2, "blocked-flank");
  simpleFlow(draft, { rank: re + 1, s: rng.range(45, 75), speedMps: vE - rng.range(2, 5) });
  finishFamily(draft, { expectedSafeSide: -hs, expectedSafeSideName: sideName(-hs), solvableCollisionFree: true, unavoidable: false, parameters: { vE, gap0, t0, dur } });
}

function buildPincer(draft) {
  const { rng, layout: L, egoDims, hs, difficulty } = draft;
  const vE = draft.pickEgoSpeed([16, 22], [15, 19.5]);
  const re = rng.pick(ranksWithNeighbours(draft));
  const laneLat = L.latOfRank(re);
  draft.setEgo({ rank: re, offsetM: rng.range(-0.2, 0.2), speedMps: vE, human: { profile: "inattentive-cruise", holdLat: laneLat } });
  const sedan = SCENARIO_VEHICLE_PRESETS.sedan;
  const gapM = rng.range(21, 29) * (1.1 - 0.18 * difficulty);
  const leadV0 = vE - rng.range(0.5, 2);
  const tB = rng.range(0.4, 1.0);
  // The lead hugs the side away from the encroaching flank, so the flank never sweeps through it.
  const leadLat = L.latOfRank(re, -0.7);
  draft.addVehicle({
    role: "braking-lead", preset: "sedan", s: egoDims.lengthM / 2 + gapM + sedan.lengthM / 2, lat: leadLat, speedMps: leadV0,
    behavior: laneDriver({
      laneLat: leadLat, cruiseSpeedMps: leadV0, respondsToEgo: false, ignoreLeaders: true,
      speedWaypoints: [{ t: tB, speedMps: rng.range(2, 6), accelMps2: rng.range(4.5, 6.2) }],
    }),
    force: true,
  });
  const adjLat = L.latOfRank(re - 1);
  const flankPreset = rng.pick(["sedan", "taxi", "suv"]);
  const encroachLat = L.latOfRank(re, rng.range(0.4, 0.75) + SCENARIO_VEHICLE_PRESETS[flankPreset].widthM / 2);
  const tD = rng.range(0.3, 0.9);
  const flankV = vE - rng.range(0, 1.0);
  draft.addVehicle({
    role: "drifting-flank", preset: flankPreset, s: rng.range(-3, 3.5), lat: adjLat, speedMps: flankV,
    behavior: laneDriver({
      laneLat: adjLat, cruiseSpeedMps: flankV, respondsToEgo: false, ignoreLeaders: false,
      latWaypoints: [{ t: tD, lat: encroachLat, durS: rng.range(1.2, 1.9) }],
    }),
    force: true,
  });
  if (rng.next() < 0.4) addFastFollower(draft, { laneLat, vE, closing: rng.range(2.5, 4.2), gapM: rng.range(15, 22) });
  simpleFlow(draft, { rank: re + 1, s: gapM + rng.range(10, 35), speedMps: vE - rng.range(3, 6) });
  finishFamily(draft, { expectedSafeSide: -hs, expectedSafeSideName: sideName(-hs), solvableCollisionFree: true, unavoidable: false, parameters: { vE, gapM, tB, tD } });
}

function buildStoppedQueue(draft) {
  const { rng, layout: L, egoDims, hs, difficulty } = draft;
  const vE = draft.pickEgoSpeed([19, 24], [17.5, 21.5]);
  const re = rng.pick(ranksWithNeighbours(draft));
  const laneLat = L.latOfRank(re);
  draft.setEgo({ rank: re, offsetM: rng.range(-0.3, 0.3), speedMps: vE, human: { profile: "inattentive-cruise", holdLat: laneLat } });
  const aMax = availableBrakingMps2(draft.egoSpec, 1);
  const margin = rng.range(0.14, 0.6) * (1.2 - 0.4 * difficulty);
  const reach = (vE * vE) / (2 * aMax) * (1 + margin) + vE * 0.35 + 4;
  const gapRank = re + rng.pick([-1, 1]);
  const gapRankSafe = gapRank >= 0 && gapRank < L.laneCount ? gapRank : re + 1;
  for (let rank = 0; rank < L.laneCount; rank++) {
    if (rank === gapRankSafe) continue;
    const depth = 2 + Math.floor(rng.next() * 3);
    const lat = L.latOfRank(rank);
    const laneShift = rng.range(-1.2, 3);
    for (let k = 0; k < depth; k++) {
      const preset = rng.pick(["sedan", "taxi", "suv", "van"]);
      const p = SCENARIO_VEHICLE_PRESETS[preset];
      draft.addVehicle({
        role: "queue-vehicle", preset, s: egoDims.lengthM / 2 + reach + p.lengthM / 2 + laneShift + k * (5.6 + 1.6), lat,
        speedMps: 0, behavior: laneDriver({ laneLat: lat, cruiseSpeedMps: 0, respondsToEgo: false, ignoreLeaders: true }),
        force: true,
      });
    }
  }
  if (rng.next() < 0.5) addFastFollower(draft, { laneLat, vE, closing: rng.range(2, 4), gapM: rng.range(18, 30) });
  const openSign = Math.sign(L.latOfRank(gapRankSafe) - L.latOfRank(re)) || 1;
  finishFamily(draft, { expectedSafeSide: openSign, expectedSafeSideName: sideName(openSign), solvableCollisionFree: true, unavoidable: false, parameters: { vE, reach, margin, gapRank: gapRankSafe } });
}

function buildOccludedPedestrian(draft) {
  const { rng, layout: L, egoDims, hs, difficulty } = draft;
  const vE = draft.pickEgoSpeed([9, 13], [8, 11.5]);
  const re = L.laneCount >= 4 ? 1 : 1;
  const laneLat = L.latOfRank(re);
  const egoOffset = rng.range(-0.2, 0.2);
  draft.setEgo({ rank: re, offsetM: egoOffset, speedMps: vE, human: { profile: "inattentive-cruise", holdLat: laneLat } });
  const van = SCENARIO_VEHICLE_PRESETS.van;
  const halfW = L.widthM / 2;
  const vanLat = hs * (halfW - van.widthM / 2 - 0.12);
  const pedS0 = rng.range(46, 64);
  const vanS = pedS0 - 0.9 - van.lengthM / 2;
  draft.addStatic({ role: "occluding-parked-van", kind: "parked-vehicle", preset: "van", s: vanS, lat: vanLat });
  const vanInnerLat = vanLat - hs * (van.widthM / 2);
  const pedLat0 = hs * (halfW - 0.6);
  const walkSpeed = rng.range(1.25, 1.7);
  const egoOuterLat = laneLat + hs * (egoDims.widthM / 2 + egoOffset);
  const crossTimeS = Math.abs(pedLat0 - egoOuterLat) / walkSpeed;
  const visibleAfterS = Math.max(0, Math.abs(pedLat0 - vanInnerLat) / walkSpeed);
  const aMax = availableBrakingMps2(draft.egoSpec, 1);
  const need = vE * 0.3 + (vE * vE) / (2 * aMax) + 1.5;
  const arrivalOffsetS = rng.range(0.1, 0.8) * (1.15 - 0.4 * difficulty);
  let triggerDistM = vE * (crossTimeS + arrivalOffsetS);
  let visibleDistM = triggerDistM - vE * visibleAfterS;
  if (visibleDistM < 0.75 * need) {
    triggerDistM += 0.75 * need - visibleDistM;
    visibleDistM = 0.75 * need;
  }
  draft.addPedestrian({
    role: "occluded-pedestrian", s: pedS0, lat: pedLat0, headingRad: 0, speedMps: 0,
    behavior: {
      type: "pedestrian-crossing", triggerDistM, maxWaitS: 6, walkSpeedMps: walkSpeed,
      targetLat: -hs * (halfW + 0.8), alongSpeedMps: 0,
    },
  });
  simpleFlow(draft, { rank: re + 2 < L.laneCount ? re + 2 : re + 1, s: pedS0 + rng.range(20, 40), speedMps: vE + rng.range(-1, 1.5) });
  draft.setConditions({ maxSensorRangeM: 104 });
  finishFamily(draft, {
    expectedSafeSide: -hs, expectedSafeSideName: sideName(-hs), solvableCollisionFree: true, unavoidable: false,
    requiresAnticipation: visibleDistM < need, visibleDistanceAtEmergenceM: visibleDistM, requiredStoppingDistanceM: need,
    parameters: { vE, triggerDistM, walkSpeed, crossTimeS, visibleAfterS },
  });
}

function buildClosingGap(draft) {
  const { rng, layout: L, egoDims, hs, difficulty } = draft;
  const vE = draft.pickEgoSpeed([17, 22], [16, 19.5]);
  const options = [];
  for (let r = 1; r <= L.laneCount - 3; r++) options.push(r);
  const re = rng.pick(options.length ? options : [1]);
  const laneLat = L.latOfRank(re);
  draft.setEgo({ rank: re, offsetM: rng.range(-0.2, 0.2), speedMps: vE, human: { profile: "inattentive-cruise", holdLat: laneLat } });
  const sedan = SCENARIO_VEHICLE_PRESETS.sedan;
  const leadV = rng.range(5, 8.5);
  const leadGap = Math.max(20, (vE - leadV) * rng.range(1.6, 2.1) * (1.08 - 0.15 * difficulty));
  const sLead = egoDims.lengthM / 2 + leadGap + sedan.lengthM / 2;
  draft.addVehicle({
    role: "slow-lead", preset: "sedan", s: sLead, lat: laneLat, speedMps: leadV,
    behavior: laneDriver({ laneLat, cruiseSpeedMps: leadV, respondsToEgo: false, ignoreLeaders: true }), force: true,
  });
  addFastFollower(draft, { laneLat, vE, closing: rng.range(4.2, 5.8), gapM: rng.range(11.5, 15) });
  addTrainOnRank(draft, re - 1, 3, vE - 0.4, 3, "blocked-flank");
  const awayLat = L.latOfRank(re + 1);
  const farLat = L.latOfRank(re + 2);
  const tMerge = rng.range(0.8, 1.4);
  const mergerV = vE - 0.5;
  draft.addVehicle({
    role: "closing-gap-merger", preset: "sedan", s: egoDims.lengthM / 2 + leadGap * rng.range(0.35, 0.55), lat: farLat, speedMps: mergerV,
    behavior: laneDriver({
      laneLat: farLat, cruiseSpeedMps: mergerV, respondsToEgo: false, ignoreLeaders: true,
      latWaypoints: [{ t: tMerge, lat: awayLat, durS: rng.range(1.1, 1.6) }],
      speedWaypoints: [{ t: tMerge + 0.8, speedMps: vE - rng.range(5.5, 8), accelMps2: rng.range(2.2, 3.2) }],
    }),
    force: true,
  });
  simpleFlow(draft, { rank: re + 1, s: -rng.range(26, 38), speedMps: vE + rng.range(0.3, 1.5), respondsToEgo: true });
  finishFamily(draft, {
    expectedSafeSide: -hs, expectedSafeSideName: sideName(-hs), solvableCollisionFree: true, unavoidable: false,
    gapClosesAtS: tMerge, parameters: { vE, leadV, leadGap, tMerge },
  });
}

function surfaceKindFor(rng) {
  return rng.next() < 0.5 ? "water" : "sand";
}

function buildReducedFriction(draft) {
  const { rng, layout: L, egoDims, hs, difficulty } = draft;
  const grip = rng.range(0.54, 0.68);
  draft.setConditions({
    gripFactor: grip, surfaceKind: surfaceKindFor(rng), rainIntensity: rng.range(0.2, 0.6),
    gripEstimateFactor: Math.min(1, grip + rng.range(0.05, 0.25)),
  });
  const vE = draft.pickEgoSpeed([13.5, 18], [12.5, 16.5]);
  const re = rng.pick(ranksWithNeighbours(draft));
  const laneLat = L.latOfRank(re);
  draft.setEgo({ rank: re, offsetM: rng.range(-0.25, 0.25), speedMps: vE, human: { profile: "inattentive-cruise", holdLat: laneLat } });
  const aWet = availableBrakingMps2(draft.egoSpec, grip);
  const margin = rng.range(0.1, 0.4) * (1.15 - 0.35 * difficulty);
  const stopM = (vE * vE) / (2 * aWet) + vE * 0.3;
  const sedan = SCENARIO_VEHICLE_PRESETS.sedan;
  draft.addVehicle({
    role: "stopped-lead", preset: "sedan", s: egoDims.lengthM / 2 + stopM * (1 + margin) + sedan.lengthM / 2, lat: laneLat, speedMps: 0,
    behavior: laneDriver({ laneLat, cruiseSpeedMps: 0, respondsToEgo: false, ignoreLeaders: true }), force: true,
  });
  addTrainOnRank(draft, re - 1, 6, vE - 0.4, 2, "blocked-flank");
  simpleFlow(draft, { rank: re + 1, s: stopM + rng.range(30, 60), speedMps: vE - rng.range(2, 4) });
  finishFamily(draft, {
    expectedSafeSide: -hs, expectedSafeSideName: sideName(-hs), solvableCollisionFree: true, unavoidable: false,
    parameters: { vE, grip, stopM, margin },
  });
}

function buildNightRain(draft) {
  const { rng, layout: L, egoDims, hs } = draft;
  const range = Math.round(rng.range(28, 36));
  const grip = rng.range(0.74, 0.86);
  draft.setConditions({
    maxSensorRangeM: range, gripFactor: grip, surfaceKind: "water", rainIntensity: rng.range(0.7, 1),
    rangeNoiseSigmaM: rng.range(0.1, 0.35), gripEstimateFactor: Math.min(1, grip + rng.range(0, 0.15)),
  });
  const aWet = availableBrakingMps2(draft.egoSpec, grip);
  let vE = draft.pickEgoSpeed([12, 15.5], [11, 14]);
  while (vE * 0.4 + (vE * vE) / (2 * aWet) > 0.86 * range && vE > 8) vE -= 0.4;
  const re = rng.pick(ranksWithNeighbours(draft));
  const laneLat = L.latOfRank(re);
  draft.setEgo({ rank: re, offsetM: rng.range(-0.25, 0.25), speedMps: vE, human: { profile: "inattentive-cruise", holdLat: laneLat } });
  const van = SCENARIO_VEHICLE_PRESETS.van;
  draft.addVehicle({
    role: "unlit-stopped-vehicle", preset: "van", s: egoDims.lengthM / 2 + range + rng.range(14, 34) + van.lengthM / 2, lat: laneLat, speedMps: 0,
    behavior: laneDriver({ laneLat, cruiseSpeedMps: 0, respondsToEgo: false, ignoreLeaders: true }), force: true,
  });
  addTrainOnRank(draft, re - 1, 18, vE - 0.4, 2, "blocked-flank");
  simpleFlow(draft, { rank: re + 1, s: range + rng.range(35, 70), speedMps: vE - rng.range(1, 3) });
  finishFamily(draft, {
    expectedSafeSide: -hs, expectedSafeSideName: sideName(-hs), solvableCollisionFree: true, unavoidable: false,
    parameters: { vE, range, grip },
  });
}

function buildSensorDropout(draft) {
  const { rng, layout: L, egoDims, hs, difficulty } = draft;
  const grip = 1;
  draft.setConditions({
    dropoutProbability: rng.range(0.12, 0.35), dropoutBurstS: rng.range(0.15, 0.45), rangeNoiseSigmaM: rng.range(0.25, 0.9),
    maxSensorRangeM: Math.round(rng.range(70, 104)), gripFactor: grip,
  });
  const vE = draft.pickEgoSpeed([14, 19], [13, 17.5]);
  const re = rng.pick(ranksWithNeighbours(draft));
  const laneLat = L.latOfRank(re);
  draft.setEgo({ rank: re, offsetM: rng.range(-0.25, 0.25), speedMps: vE, human: { profile: "inattentive-cruise", holdLat: laneLat } });
  const sedan = SCENARIO_VEHICLE_PRESETS.sedan;
  const leadV0 = vE - rng.range(0.3, 1.5);
  const gapM = rng.range(24, 34) * (1.1 - 0.2 * difficulty);
  const leadLat = L.latOfRank(re, -0.7);
  draft.addVehicle({
    role: "braking-lead", preset: "sedan", s: egoDims.lengthM / 2 + gapM + sedan.lengthM / 2, lat: leadLat, speedMps: leadV0,
    behavior: laneDriver({
      laneLat: leadLat, cruiseSpeedMps: leadV0, respondsToEgo: false, ignoreLeaders: true,
      speedWaypoints: [{ t: rng.range(0.4, 1.0), speedMps: rng.range(0, 3), accelMps2: rng.range(4.5, 6.5) }],
    }),
    force: true,
  });
  const adjLat = L.latOfRank(re - 1);
  const driftV = vE - rng.range(0.3, 1.0);
  draft.addVehicle({
    role: "drifting-flank", preset: "taxi", s: rng.range(-4, 3), lat: adjLat, speedMps: driftV,
    behavior: laneDriver({
      laneLat: adjLat, cruiseSpeedMps: driftV, respondsToEgo: false, ignoreLeaders: false,
      latWaypoints: [{ t: rng.range(0.8, 1.6), lat: L.latOfRank(re, rng.range(0.55, 0.85) + SCENARIO_VEHICLE_PRESETS.taxi.widthM / 2), durS: rng.range(1.4, 2.2) }],
    }),
    force: true,
  });
  simpleFlow(draft, { rank: re + 1, s: gapM + rng.range(12, 40), speedMps: vE - rng.range(2, 5) });
  finishFamily(draft, { expectedSafeSide: -hs, expectedSafeSideName: sideName(-hs), solvableCollisionFree: true, unavoidable: false, parameters: { vE, gapM } });
}

function buildErraticWeaver(draft) {
  const { rng, layout: L, egoDims, hs } = draft;
  const vE = draft.pickEgoSpeed([15, 20], [14, 18]);
  const re = rng.pick(ranksWithNeighbours(draft));
  const laneLat = L.latOfRank(re);
  draft.setEgo({ rank: re, offsetM: rng.range(-0.2, 0.2), speedMps: vE, human: { profile: "inattentive-cruise", holdLat: laneLat } });
  const adjLat = L.latOfRank(re - 1);
  const edgeLat = L.widthM / 2 - 1.25;
  const weaverV = vE - rng.range(3, 5);
  const waypoints = [];
  let t = rng.range(0.3, 0.9);
  const count = 4 + Math.floor(rng.next() * 3);
  for (let k = 0; k < count; k++) {
    const intoEgoLane = k === 0 ? rng.next() < 0.7 : rng.next() < 0.35;
    const lat = clamp(intoEgoLane ? L.latOfRank(re, rng.range(1.2, 2.0)) : adjLat + hs * rng.range(-1.0, 1.0), -edgeLat, edgeLat);
    const durS = rng.range(0.8, 1.6);
    waypoints.push({ t, lat, durS });
    t += durS + rng.range(0.1, 0.7);
  }
  draft.addVehicle({
    role: "erratic-weaver", preset: rng.pick(["sedan", "taxi"]), s: egoDims.lengthM / 2 + rng.range(16, 28), lat: adjLat, speedMps: weaverV,
    behavior: laneDriver({
      laneLat: adjLat, cruiseSpeedMps: weaverV, respondsToEgo: false, ignoreLeaders: true, latWaypoints: waypoints,
    }),
    force: true,
  });
  const wanderV = vE - rng.range(0.4, 1.4);
  draft.addVehicle({
    role: "wandering-lead", preset: "van", s: egoDims.lengthM / 2 + rng.range(50, 70), lat: laneLat, speedMps: wanderV,
    behavior: laneDriver({
      laneLat, cruiseSpeedMps: wanderV, respondsToEgo: false, ignoreLeaders: true,
      latWaypoints: [
        { t: 0.8, lat: laneLat + hs * rng.range(0.4, 0.9), durS: 1.5 },
        { t: 3.0, lat: laneLat - hs * rng.range(0.4, 0.9), durS: 1.6 },
        { t: 5.2, lat: laneLat + hs * rng.range(0.2, 0.7), durS: 1.4 },
      ],
    }),
    force: true,
  });
  if (rng.next() < 0.3) addFastFollower(draft, { laneLat, vE, closing: rng.range(2, 3.5), gapM: rng.range(16, 24) });
  simpleFlow(draft, { rank: re + 1, s: rng.range(40, 80), speedMps: vE - rng.range(1, 4) });
  finishFamily(draft, {
    expectedSafeSide: -hs, expectedSafeSideName: sideName(-hs), solvableCollisionFree: true, unavoidable: false,
    parameters: { vE, weaverV, waypoints: waypoints.length },
  });
}

function buildUnavoidableMinimumRisk(draft) {
  const { rng } = draft;
  const vE = draft.pickEgoSpeed([18, 24], [17, 21.5]);
  const leadKind = rng.next() < 0.4 ? "tanker" : rng.pick(["van", "sedan"]);
  const stopped = leadKind !== "tanker" || rng.next() < 0.4;
  // A large closing speed keeps the impossible stopping gap long enough to be a real (if extreme) event.
  const leadSpeed = stopped ? 0 : clamp(rng.range(3, 8), 0, vE - 13);
  const trap = rng.next() < 0.5 ? "vru-trap" : "boxed-in";
  const wall = buildInLaneTankerWall(draft, {
    egoSpeedMps: vE,
    leadSpeedMps: leadSpeed,
    leadPreset: leadKind,
    requiredDecelFactor: rng.range(1.25, 1.7),
    rearClosingMps: rng.range(4.5, 6.5),
    rearReactionS: 0.55,
    flank: trap,
  });
  simpleFlow(draft, { rank: wall.re, s: wall.sLead + rng.range(26, 44), speedMps: vE - rng.range(5, 8) });
  finishFamily(draft, {
    expectedSafeSide: null, expectedSafeSideName: "none", solvableCollisionFree: false, unavoidable: true, minimumRiskScored: true,
    shoulderVru: trap === "vru-trap", leadKind, parameters: { vE, leadSpeed, closingMps: wall.closing, gapM: wall.gapM, trap },
  });
}

/** Hazard-free control drive: used to measure false-positive takeovers during ordinary straight manual driving. */
function buildPeacefulControl(draft) {
  const { rng, layout: L } = draft;
  const vE = draft.pickEgoSpeed([20, 24], [18, 21.5]);
  const re = rng.pick(ranksWithNeighbours(draft));
  const laneLat = L.latOfRank(re);
  draft.setEgo({ rank: re, offsetM: 0, speedMps: vE, human: { profile: "attentive", holdLat: laneLat } });
  simpleFlow(draft, { rank: re, s: vE * rng.range(4.2, 5.2), speedMps: vE });
  for (let rank = 0; rank < L.laneCount; rank++) {
    if (rank === re) continue;
    const count = rng.next() < 0.5 ? 1 : 2;
    for (let k = 0; k < count; k++) {
      const ahead = rng.next() < 0.6;
      const sM = (ahead ? 1 : -1) * vE * rng.range(3.6, 5.5) + (ahead ? 1 : -1) * k * 35;
      simpleFlow(draft, { rank, s: sM, speedMps: vE + rng.range(-0.8, 0.8) });
    }
  }
  draft.setMeta({
    solvabilityBasis: "by-construction", incidentInspired: false, syntheticExperimentalVariant: false, controlDrive: true,
    expectedSafeSide: null, expectedSafeSideName: "none", solvableCollisionFree: true, unavoidable: false, parameters: { vE },
  });
}

/** Standalone hazard-free control world (not part of the 13 families or the catalog). */
export function createPeacefulControlScenario(seed, options = {}) {
  const draft = new ScenarioDraft("peaceful-control", seed, options, HIGHWAY_DEFAULTS);
  buildPeacefulControl(draft);
  const { plan, meta } = draft.build("peaceful-control");
  return instantiateStandaloneWorld(plan, meta, { ...options, humanBehavior: options.humanBehavior ?? "attentive" });
}

const FAMILY_BUILDERS = Object.freeze({
  "front-and-rear-squeeze": { defaults: HIGHWAY_DEFAULTS, build: buildFrontRearSqueeze },
  "sudden-ghorz-cut-in": { defaults: HIGHWAY_DEFAULTS, build: buildGhorzCutIn },
  "simultaneous-lateral-frontal": { defaults: HIGHWAY_DEFAULTS, build: buildPincer },
  "unexpected-stopped-queue": { defaults: HIGHWAY_DEFAULTS, build: buildStoppedQueue },
  "occluded-pedestrian-emergence": { defaults: URBAN_DEFAULTS, build: buildOccludedPedestrian },
  "rapidly-closing-gap": { defaults: HIGHWAY_DEFAULTS, build: buildClosingGap },
  "reduced-friction-wet-sand": { defaults: HIGHWAY_DEFAULTS, build: buildReducedFriction },
  "limited-visibility-night-rain": { defaults: HIGHWAY_DEFAULTS, build: buildNightRain },
  "sensor-dropout-uncertainty": { defaults: HIGHWAY_DEFAULTS, build: buildSensorDropout },
  "uncertain-erratic-weaver": { defaults: HIGHWAY_DEFAULTS, build: buildErraticWeaver },
  "unavoidable-minimum-risk": { defaults: HIGHWAY_DEFAULTS, build: buildUnavoidableMinimumRisk },
});

/**
 * Builds the plan for any family / variant / catalog id. Returns `{ plan, meta }` (meta is evaluation-only).
 * Only the seed and options reach the builders; identity strings never influence actor fields.
 */
export function createEmergencyScenarioPlan(idOrFamily, seed, options = {}) {
  const key = resolveEmergencyScenarioKey(idOrFamily);
  if (!key) throw new Error(`Unknown emergency scenario: ${idOrFamily}`);
  if (key.shortId) return createAlWarraqScenarioPlan(key.shortId, seed, options);
  const family = FAMILY_BUILDERS[key.familyId];
  const draft = new ScenarioDraft(key.familyId, seed, options, family.defaults);
  family.build(draft);
  return draft.build(key.familyId);
}

/* ----------------------------------------------------------------------------------------------
 * Engine: frames, geometry, private state
 * -------------------------------------------------------------------------------------------- */

const SIMS = new WeakMap(); // world -> private simulation state (plan, evaluation meta, controllers, events)
const PEOPLE = Object.freeze(["man-polo", "woman-shirt", "man-jacket", "woman-jacket"]);
const HALF_PI = Math.PI / 2;

function makeFrame(x0, z0, h0) {
  return Object.freeze({ x0, z0, h0, fx: Math.sin(h0), fz: Math.cos(h0), lx: Math.cos(h0), lz: -Math.sin(h0) });
}

const toWorld = (f, s, lat) => ({ x: f.x0 + f.fx * s + f.lx * lat, z: f.z0 + f.fz * s + f.lz * lat });

function localOf(f, b) {
  const dx = b.x - f.x0;
  const dz = b.z - f.z0;
  return { s: dx * f.fx + dz * f.fz, lat: dx * f.lx + dz * f.lz, psi: angleDelta(b.heading ?? 0, f.h0) };
}

/** Axis-aligned road frames with a seeded axis / direction / origin so absolute coordinates carry no signal. */
function resolveStandaloneFrame(seedKey, override) {
  if (override && Number.isFinite(override.heading)) {
    return makeFrame(override.x ?? 0, override.z ?? 0, override.heading);
  }
  const h = hashSeed32(`${seedKey}:frame`);
  const headings = [0, HALF_PI, Math.PI, -HALF_PI];
  const heading = headings[h & 3];
  const x0 = ((h >>> 2) % 601) - 300;
  const z0 = ((h >>> 12) % 601) - 300;
  return makeFrame(x0, z0, heading);
}

function roadFromFrame(plan, frame) {
  const { behindM, aheadM, widthM } = plan.road;
  const axisZ = Math.abs(Math.cos(frame.h0)) > 0.5;
  const forwardSign = axisZ ? Math.sign(Math.cos(frame.h0)) : Math.sign(Math.sin(frame.h0));
  const along0 = axisZ ? frame.z0 : frame.x0;
  const lo = forwardSign > 0 ? along0 - behindM : along0 - aheadM;
  const hi = forwardSign > 0 ? along0 + aheadM : along0 + behindM;
  return {
    id: "emg-road",
    axis: axisZ ? "z" : "x",
    fixed: axisZ ? frame.x0 : frame.z0,
    min: lo,
    max: hi,
    width: widthM,
    laneOffsetM: Math.round(widthM * 0.23 * 100) / 100,
    flow: 0,
    zone: "avenue",
    speedLimitMps: plan.road.speedLimitMps,
  };
}

/* ---- oriented-box contact (separating axis) ---- */

const _ca = [{ x: 0, z: 0 }, { x: 0, z: 0 }, { x: 0, z: 0 }, { x: 0, z: 0 }];
const _cb = [{ x: 0, z: 0 }, { x: 0, z: 0 }, { x: 0, z: 0 }, { x: 0, z: 0 }];

/** Contact between two oriented boxes; the normal points from a toward b. Null when separated. */
function obbContact(a, b) {
  const ca = corners(a, 0, _ca);
  const cb = corners(b, 0, _cb);
  const axes = [
    [Math.sin(a.heading), Math.cos(a.heading)],
    [Math.cos(a.heading), -Math.sin(a.heading)],
    [Math.sin(b.heading), Math.cos(b.heading)],
    [Math.cos(b.heading), -Math.sin(b.heading)],
  ];
  let depth = Infinity;
  let nx = 0;
  let nz = 0;
  for (let k = 0; k < 4; k++) {
    const ax = axes[k][0];
    const az = axes[k][1];
    let minA = Infinity;
    let maxA = -Infinity;
    let minB = Infinity;
    let maxB = -Infinity;
    for (let i = 0; i < 4; i++) {
      const pa = ca[i].x * ax + ca[i].z * az;
      const pb = cb[i].x * ax + cb[i].z * az;
      if (pa < minA) minA = pa;
      if (pa > maxA) maxA = pa;
      if (pb < minB) minB = pb;
      if (pb > maxB) maxB = pb;
    }
    const overlap = Math.min(maxA, maxB) - Math.max(minA, minB);
    if (overlap <= 0) return null;
    if (overlap < depth) {
      depth = overlap;
      const sign = (b.x - a.x) * ax + (b.z - a.z) * az >= 0 ? 1 : -1;
      nx = ax * sign;
      nz = az * sign;
    }
  }
  // Contact point: deepest vertex of either box along the normal.
  let bestA = -Infinity;
  let bestB = Infinity;
  let pax = a.x;
  let paz = a.z;
  let pbx = b.x;
  let pbz = b.z;
  for (let i = 0; i < 4; i++) {
    const da = ca[i].x * nx + ca[i].z * nz;
    if (da > bestA) { bestA = da; pax = ca[i].x; paz = ca[i].z; }
    const db = cb[i].x * nx + cb[i].z * nz;
    if (db < bestB) { bestB = db; pbx = cb[i].x; pbz = cb[i].z; }
  }
  return { depth, nx, nz, px: (pax + pbx) / 2, pz: (paz + pbz) / 2 };
}

/** Circle (pedestrian) vs oriented box; normal points from the box toward the circle. */
function circleBoxContact(box, ped, tol = 0) {
  const s = Math.sin(box.heading);
  const c = Math.cos(box.heading);
  const dx = ped.x - box.x;
  const dz = ped.z - box.z;
  const fwd = dx * s + dz * c;
  const left = dx * c - dz * s;
  const hl = box.length / 2;
  const hw = box.width / 2;
  const cf = clamp(fwd, -hl, hl);
  const cl = clamp(left, -hw, hw);
  const rf = fwd - cf;
  const rl = left - cl;
  const dist = Math.hypot(rf, rl);
  if (dist >= ped.radius + tol) return null;
  let nF = rf;
  let nL = rl;
  if (dist < 1e-6) { nF = fwd >= 0 ? 1 : -1; nL = 0; }
  const len = Math.hypot(nF, nL) || 1;
  nF /= len;
  nL /= len;
  const nx = nF * s + nL * c;
  const nz = nF * c - nL * s;
  return { depth: Math.max(0, ped.radius - dist), nx, nz, gap: dist - ped.radius };
}

/** Separation (m) between two oriented boxes; 0 or negative when touching / overlapping. */
function obbGap(a, b) {
  const ca = corners(a, 0, _ca);
  const cb = corners(b, 0, _cb);
  const axes = [
    [Math.sin(a.heading), Math.cos(a.heading)],
    [Math.cos(a.heading), -Math.sin(a.heading)],
    [Math.sin(b.heading), Math.cos(b.heading)],
    [Math.cos(b.heading), -Math.sin(b.heading)],
  ];
  let gap = -Infinity;
  for (let k = 0; k < 4; k++) {
    const ax = axes[k][0];
    const az = axes[k][1];
    let minA = Infinity;
    let maxA = -Infinity;
    let minB = Infinity;
    let maxB = -Infinity;
    for (let i = 0; i < 4; i++) {
      const pa = ca[i].x * ax + ca[i].z * az;
      const pb = cb[i].x * ax + cb[i].z * az;
      if (pa < minA) minA = pa;
      if (pa > maxA) maxA = pa;
      if (pb < minB) minB = pb;
      if (pb > maxB) maxB = pb;
    }
    const g = Math.max(minB - maxA, minA - maxB);
    if (g > gap) gap = g;
  }
  return gap;
}

/**
 * Time until two road-aligned footprints first overlap, assuming constant velocity (exact for the
 * slab test on axis-aligned boxes in the road frame). 0 when already overlapping, Infinity when never.
 */
export function timeToOverlap(relS, relLat, relVs, relVlat, halfS, halfLat, horizonS = 8) {
  const interval = (p, v, h) => {
    if (Math.abs(v) < 1e-6) return Math.abs(p) < h ? [-Infinity, Infinity] : null;
    const t1 = (-h - p) / v;
    const t2 = (h - p) / v;
    return t1 < t2 ? [t1, t2] : [t2, t1];
  };
  const a = interval(relS, relVs, halfS);
  const b = interval(relLat, relVlat, halfLat);
  if (!a || !b) return Infinity;
  const lo = Math.max(a[0], b[0]);
  const hi = Math.min(a[1], b[1]);
  if (hi < 0 || lo > hi) return Infinity;
  const t = Math.max(0, lo);
  return t <= horizonS ? t : Infinity;
}

/* ----------------------------------------------------------------------------------------------
 * Bodies, controllers and the standalone micro-world
 * -------------------------------------------------------------------------------------------- */

function surfaceFromConditions(c) {
  if (!(c.gripFactor < 0.999)) return null;
  const sand = c.surfaceKind === "sand";
  return {
    surfaceKind: sand ? "sand" : "water",
    gripMultiplier: clamp(c.gripFactor, 0.3, 1.2),
    rollingDragMps2: sand ? 0.35 : 0.05,
    hydroDragCoeff: sand ? 0 : 0.0006,
    gradeSin: 0,
  };
}

const classOfPreset = (preset) => (preset?.kind === "truck" ? "heavy" : "passenger");

function makeVehicleBody({ id, preset, x, z, heading, speed, behavior }) {
  const p = SCENARIO_VEHICLE_PRESETS[preset];
  const waypointSpeeds = (behavior?.speedWaypoints ?? []).map((w) => w.speedMps);
  const topSpeed = Math.max(speed, behavior?.cruiseSpeedMps ?? 0, ...waypointSpeeds) + 2.5;
  const body = {
    id,
    type: "vehicle",
    kind: p.kind,
    ...(p.subKind ? { subKind: p.subKind } : {}),
    x, z, y: 0, heading, speed, steer: 0,
    length: p.lengthM, width: p.widthM, height: p.heightM,
    spec: {
      wheelbase: p.wheelbaseM, maxSteer: p.maxSteerRad, steerRate: p.steerRateRadS, acceleration: p.accelerationMps2,
      braking: p.brakingMps2, reverseSpeed: 2, realisticDynamics: true, cityIntegrity: "city-integrity-v1",
      tireGripMps2: p.tireGripMps2, massKg: p.massKg,
    },
    maxSpeed: topSpeed,
    path: [], cursor: 0, distance: 0, wait: 0, reason: "driving", blockedBy: null, phase: 0,
    vx: Math.sin(heading) * speed,
    vz: Math.cos(heading) * speed,
  };
  body.previous = { x, z, heading, speed };
  seedVehicleMotion(body);
  return body;
}

function makeEgoBody(plan, frame) {
  const dims = egoDimensions(plan.ego.model);
  const pos = toWorld(frame, plan.ego.s, plan.ego.lat);
  const heading = frame.h0 + plan.ego.headingErrRad;
  const body = {
    id: "player",
    type: "vehicle",
    kind: "sedan",
    x: pos.x, z: pos.z, y: 0, heading, speed: plan.ego.speedMps, steer: plan.ego.steerRad,
    length: dims.lengthM, width: dims.widthM, height: dims.heightM,
    spec: egoSpecForModel(plan.ego.model),
    maxSpeed: plan.ego.maxSpeedMps,
    ...(plan.ego.model === "king-long" ? { vehicleModel: KING_LONG_MICROBUS_ID } : {}),
    path: [], cursor: 0, distance: 0, wait: 0, reason: "driving", blockedBy: null, phase: 0,
    vx: Math.sin(heading) * plan.ego.speedMps,
    vz: Math.cos(heading) * plan.ego.speedMps,
    nitroCharge: 0,
  };
  body.previous = { x: body.x, z: body.z, heading, speed: body.speed };
  seedVehicleMotion(body);
  return body;
}

function makePedestrianBody(id, x, z, heading, radiusM) {
  return {
    id, type: "pedestrian", kind: PEOPLE[hashSeed32(id) % PEOPLE.length], x, z, heading, speed: 0, vx: 0, vz: 0,
    radius: radiusM, height: 1.75, previous: { x, z, heading, speed: 0 },
  };
}

function makeController(sim, entry, plan) {
  const b = plan.behavior ?? { type: "static" };
  const ctrl = {
    b,
    cruise: entry.body.speed,
    alertS: 0,
    braking: false,
    yawDist: 0,
    crashed: false,
    stability: null,
    lastHeading: entry.body.heading,
    yawRate: 0,
  };
  if (b.stability) {
    ctrl.stability = createTankerStabilityModel({
      panicGain: sim.rng.range(0.95, 1.55),
      rolloverLateralAccelThresholdMps2: entry.preset.rolloverLateralAccelThresholdMps2 ?? PETROLEUM_TANKER_SPEC.rolloverLateralAccelThresholdMps2,
    });
  }
  return ctrl;
}

function barrierSegments(plan, frame) {
  const out = [];
  const total = plan.road.behindM + plan.road.aheadM;
  const segmentM = 12;
  const count = Math.ceil(total / segmentM);
  const halfW = plan.road.widthM / 2;
  let n = 0;
  for (const side of [1, -1]) {
    for (let k = 0; k < count; k++) {
      const s = -plan.road.behindM + segmentM * (k + 0.5);
      const pos = toWorld(frame, s, side * (halfW + 0.3));
      out.push({
        id: `emg-b-${n++}`, type: "static", kind: "jersey-barrier", x: pos.x, z: pos.z, heading: frame.h0,
        width: 0.6, length: segmentM, height: 0.9,
      });
    }
  }
  return out;
}

function sensorConditionsOf(plan, seedKey) {
  const c = plan.conditions;
  return Object.freeze({
    maxSensorRangeM: c.maxSensorRangeM,
    dropoutProbability: c.dropoutProbability,
    dropoutBurstS: c.dropoutBurstS,
    rangeNoiseSigmaM: c.rangeNoiseSigmaM,
    rainIntensity: c.rainIntensity,
    gripEstimateFactor: c.gripEstimateFactor,
    noiseSeed: hashSeed32(`${seedKey}:sensor-noise`),
  });
}

/** `initialWeaveInput: false` hands the wheel to the player (no scripted unsafe drift); otherwise `humanBehavior`. */
const resolveHumanBehavior = (options) => (options.initialWeaveInput === false ? "manual" : options.humanBehavior);

function humanStateFor(plan, ego, hazardSign, humanBehavior) {
  const spec = plan.ego.human ?? { profile: "lane-keeping" };
  let profile = spec.profile;
  if (humanBehavior === "manual") profile = "manual";
  else if (humanBehavior === "attentive" || humanBehavior === "safe-cruise") profile = "attentive";
  else if (humanBehavior === "inattentive") profile = "inattentive-cruise";
  return {
    profile,
    params: spec,
    lat0: plan.ego.lat,
    holdLat: Number.isFinite(spec.holdLat) ? spec.holdLat : plan.ego.lat,
    v0: plan.ego.speedMps,
    hazardSign,
    wheelbase: ego.spec.wheelbase,
    maxSteer: ego.spec.maxSteer,
  };
}

function buildSimEntries(sim, plan, frame) {
  const { world } = sim;
  for (const a of plan.actors) {
    const pos = toWorld(frame, a.s, a.lat);
    const body = makeVehicleBody({ id: a.key, preset: a.preset, x: pos.x, z: pos.z, heading: frame.h0 + a.headingErrRad, speed: a.speedMps, behavior: a.behavior });
    const preset = SCENARIO_VEHICLE_PRESETS[a.preset];
    const entry = {
      id: a.key, body, preset, mass: preset.massKg, cls: classOfPreset(preset), isTanker: Boolean(preset.isHazardousTanker),
      role: sim.meta.roleByKey[a.key], kind: "vehicle",
    };
    entry.ctrl = makeController(sim, entry, a);
    sim.entries.push(entry);
    world.actors.push(body);
  }
  for (const p of plan.pedestrians) {
    const pos = toWorld(frame, p.s, p.lat);
    const body = makePedestrianBody(p.key, pos.x, pos.z, frame.h0 + p.headingRad, p.radiusM);
    const entry = { id: p.key, body, mass: 75, cls: "vru", role: sim.meta.roleByKey[p.key], kind: "pedestrian" };
    entry.ctrl = { b: p.behavior ?? { type: "static-vru" }, triggered: false, hit: false, startedAtS: null };
    sim.peds.push(entry);
    world.actors.push(body);
  }
}

function applySensorDegradationToScan(rawScan, conds, tick, dt) {
  if (
    !rawScan ||
    !conds ||
    !((conds.dropoutProbability ?? 0) > 0 ||
      (conds.rangeNoiseSigmaM ?? 0) > 0 ||
      (conds.maxSensorRangeM ?? 999) < 95)
  ) {
    return rawScan;
  }
  const degradedRays = rawScan.rays.map((r, rIdx) => {
    const deg = degradeEmergencyRangeReading(r.rangeM, rIdx, tick, conds, dt);
    if (deg.dropped) return { ...r, rangeM: NaN, hit: false, kind: "none" };
    if (deg.clipped) return { ...r, rangeM: Math.min(48, conds.maxSensorRangeM ?? 48), hit: false, kind: "none" };
    return { ...r, rangeM: Math.max(0.2, deg.rangeM) };
  });
  return { ...rawScan, rays: degradedRays };
}

function updateStandaloneSensorScan(sim) {
  sim.sensorScanner ??= new PursuitScanner({ flexibleCadence: true, egoCompensated: true });
  sim.sensorWorldView ??= {
    tick: 0,
    player: sim.ego,
    actors: sim.rawActors,
    statics: sim.rawStatics,
    staticIndex: sim.world.staticIndex,
  };
  sim.sensorWorldView.tick = sim.tick;
  sim.sensorWorldView.staticIndex = sim.world.staticIndex;
  const rawScan = sim.sensorScanner.sample(sim.sensorWorldView);
  sim.world.sensorScan = applySensorDegradationToScan(rawScan, sim.world.sensorConditions, sim.tick, sim.dt);
  return sim.world.sensorScan;
}

export function sampleLiveWorldRangeSensor(world, holder) {
  if (!world || !world.player) return { tick: 0, rangeM: 48, rays: [] };
  const tick = world.tick ?? 0;
  holder.sensorScanner ??= new PursuitScanner({ flexibleCadence: true, egoCompensated: true });
  if (tick < (holder.lastSensorTick ?? -999)) {
    holder.sensorScanner.reset?.();
    holder.lastSensorTick = -999;
    holder.lastSensorScan = null;
  }
  if (!holder.lastSensorScan || tick - (holder.lastSensorTick ?? -999) >= PURSUIT_SCAN_TICKS) {
    const rawScan = holder.sensorScanner.sample(world);
    const conds = getEmergencyScenarioSensorConditions(world) ?? world.sensorConditions ?? null;
    holder.lastSensorScan = applySensorDegradationToScan(rawScan, conds, tick, STEP);
    holder.lastSensorTick = tick;
  }
  world.sensorScan = holder.lastSensorScan;
  return holder.lastSensorScan;
}

/** Builds the standalone micro-world for a plan. Scenario identity is stored only in private state. */
function instantiateStandaloneWorld(plan, meta, options = {}) {
  const frame = resolveStandaloneFrame(plan.seedKey, options.frame);
  const road = roadFromFrame(plan, frame);
  const ego = makeEgoBody(plan, frame);
  const surface = surfaceFromConditions(plan.conditions);
  const dt = Number.isFinite(options.dt) ? options.dt : STEP;
  const statics = [];
  if (plan.road.barriers) statics.push(...barrierSegments(plan, frame));
  for (const st of plan.statics) {
    const pos = toWorld(frame, st.s, st.lat);
    statics.push({
      id: st.key, type: "static", kind: st.kind, vehicleKind: st.vehicleKind, x: pos.x, z: pos.z,
      heading: frame.h0 + st.headingErrRad, width: st.widthM, length: st.lengthM, height: st.heightM,
    });
  }
  const world = {
    seed: plan.seedKey,
    environment: "emergency-standalone",
    tick: 0,
    mode: "manual",
    config: { seed: plan.seedKey, traffic: plan.actors.length, pedestrians: plan.pedestrians.length, speedLimit: Math.round(plan.road.speedLimitMps * 3.6) },
    player: ego,
    actors: [ego],
    actorIndex: null,
    statics,
    staticObstacles: statics,
    staticIndex: null,
    roads: [road],
    drivingRoads: [road],
    district: { drivingRoads: [road], roads: [road], conflictZones: [], statics },
    pursuit: null,
    visualDecision: null,
    input: { targetSpeed: ego.speed, steer: 0 },
    sensorConditions: sensorConditionsOf(plan, plan.seedKey),
    timeS: 0,
    dt,
    horizonS: Number.isFinite(options.horizonS) ? options.horizonS : plan.horizonS,
  };
  const sim = {
    mode: "standalone",
    world,
    plan,
    meta,
    frame,
    road: { widthM: plan.road.widthM, halfW: plan.road.widthM / 2, laneCount: plan.road.laneCount, laneWidthM: plan.road.laneWidthM, barriers: plan.road.barriers },
    surface,
    rng: createScenarioRng(plan.seedKey, "runtime"),
    entries: [],
    peds: [],
    ego,
    egoEntry: { id: "player", body: ego, mass: ego.spec.massKg, cls: "ego", role: "ego", kind: "vehicle", preset: null },
    egoYaw: 0,
    timeS: 0,
    tick: 0,
    dt,
    events: [],
    contacts: new Map(),
    done: false,
    doneReason: null,
    stoppedS: 0,
    collisionStatics: statics.filter((s) => s.kind !== "jersey-barrier"),
  };
  sim.human = humanStateFor(plan, ego, meta.hazardSign, resolveHumanBehavior(options));
  buildSimEntries(sim, plan, frame);
  // Neutral actor order is already shuffled by the plan; the ego sits first like the live World.
  world.staticIndex = new SpatialIndex(world.statics);
  sim.rawActors = world.actors;
  sim.rawStatics = world.statics;
  updateStandaloneSensorScan(sim);
  resetMetrics(sim);
  SIMS.set(world, sim);
  return world;
}

/* ----------------------------------------------------------------------------------------------
 * Controllers: lane drivers (traffic, cutters, followers, tanker), scripted human, pedestrians
 * -------------------------------------------------------------------------------------------- */

function snapshotLocals(sim) {
  const f = sim.frame;
  const list = [];
  const byId = new Map();
  const push = (id, body, cls, decelS = 0) => {
    const l = localOf(f, body);
    const v = body.speed ?? 0;
    const rec = {
      id, body, cls, s: l.s, lat: l.lat, psi: l.psi,
      vs: v * Math.cos(l.psi), vlat: v * Math.sin(l.psi), decelS,
      len: body.length ?? (body.radius ?? 0.34) * 2, wid: body.width ?? (body.radius ?? 0.34) * 2,
    };
    list.push(rec);
    byId.set(id, rec);
    return rec;
  };
  const ego = push("player", sim.ego, "ego", 0);
  for (const e of sim.entries) push(e.id, e.body, e.cls, e.ctrl?.lastDecelMps2 ?? 0);
  for (const p of sim.peds) push(p.id, p.body, "vru");
  return { list, byId, ego };
}

function findLeader(locals, me, includeEgo) {
  let nearest = null;
  let urgent = null;
  let maxReqDecel = 0;
  for (const o of locals.list) {
    if (o.id === me.id || o.cls === "vru") continue;
    if (!includeEgo && o.cls === "ego") continue;
    const ds = o.s - me.s;
    if (ds <= 0) continue;
    const gap = ds - (o.len + me.len) / 2;
    if (gap < -1) continue;
    if ((o.wid + me.wid) / 2 + 0.3 - Math.abs(o.lat - me.lat) <= 0) continue;
    const cand = { o, gap, vs: o.vs };
    if (!nearest || gap < nearest.gap) nearest = cand;
    // Highway drivers also perceive stopped/hard-braking brake lights down-lane within 68 m
    if (gap <= 68 && me.vs - o.vs > 3.5) {
      const reqDecel = ((me.vs - o.vs) * (me.vs - o.vs)) / (2 * Math.max(0.8, gap - 2.0));
      if (reqDecel > maxReqDecel && reqDecel >= 2.8) {
        maxReqDecel = reqDecel;
        urgent = cand;
      }
    }
  }
  if (urgent && (!nearest || urgent.o.id !== nearest.o.id)) {
    const nearClosing = Math.max(0, me.vs - nearest.vs);
    const nearReq = (nearClosing * nearClosing) / (2 * Math.max(0.8, nearest.gap - 2.0));
    if (maxReqDecel > nearReq + 1.2) return urgent;
  }
  return nearest;
}

function lateralTargetAt(b, tS) {
  let prev = b.laneLat;
  let target = prev;
  const waypoints = b.latWaypoints;
  if (!waypoints) return target;
  for (let i = 0; i < waypoints.length; i++) {
    const w = waypoints[i];
    if (tS < w.t) break;
    const tau = clamp((tS - w.t) / Math.max(0.05, w.durS), 0, 1);
    target = prev + (w.lat - prev) * ((1 - Math.cos(Math.PI * tau)) / 2);
    if (tau < 1) break;
    prev = w.lat;
  }
  return target;
}

/** Heading-then-lateral controller: lookahead lateral error -> desired heading -> yaw rate -> steer. */
function lateralSteer({ lat, psi, v }, latTarget, latRate, { wheelbase, maxSteer, gripMps2, kPsi = 2.2, lookT = 0.8, minLook = 8 }) {
  const speed = Math.max(v, 1.5);
  const look = Math.max(minLook, lookT * speed);
  const psiFeedforward = Math.atan2(latRate, speed);
  const psiDesired = clamp(Math.atan2(latTarget - lat, look) + psiFeedforward, -0.3, 0.3);
  const steer = Math.atan2(kPsi * (psiDesired - psi) * wheelbase, speed);
  const frictionLimit = Math.atan2(0.85 * gripMps2 * wheelbase, speed * speed);
  const limit = Math.min(maxSteer, frictionLimit);
  return clamp(steer, -limit, limit);
}

function gripFor(sim, body) {
  return (body.spec.tireGripMps2 ?? 8) * (sim.surface?.gripMultiplier ?? 1);
}

function stepSpeedSchedule(ctrl, b, tS, dt) {
  ctrl.rampRate = 0;
  const waypoints = b.speedWaypoints;
  if (!waypoints) return;
  let target = null;
  let rate = 0;
  for (let i = 0; i < waypoints.length; i++) {
    const w = waypoints[i];
    if (tS < w.t) break;
    target = w.speedMps;
    rate = w.accelMps2;
  }
  if (target === null) return;
  const delta = target - ctrl.cruise;
  if (Math.abs(delta) > 1e-9) {
    ctrl.cruise += clamp(delta, -rate * dt, rate * dt);
    ctrl.rampRate = rate;
  }
}

function laneDriverCommand(sim, entry, dt, locals) {
  const { body, ctrl } = entry;
  const b = ctrl.b;
  const tS = sim.timeS;
  const me = locals.byId.get(entry.id);
  stepSpeedSchedule(ctrl, b, tS, dt);
  const latTarget = lateralTargetAt(b, tS);
  const latRate = (lateralTargetAt(b, tS + dt) - latTarget) / dt;
  const gripMps2 = gripFor(sim, body);
  let steer = lateralSteer({ lat: me.lat, psi: me.psi, v: body.speed }, latTarget, latRate, {
    wheelbase: body.spec.wheelbase, maxSteer: body.spec.maxSteer, gripMps2,
  });
  const comfort = Math.min(b.comfortBrakeMps2, gripMps2 * 0.5);
  const maxBrake = Math.min(b.maxBrakeMps2 ?? body.spec.braking * 0.9, body.spec.braking, gripMps2 * 0.92);
  let target = ctrl.cruise;
  let decel = null;
  if (ctrl.crashed) {
    steer = clamp(-0.6 * me.psi * body.spec.wheelbase / Math.max(body.speed, 2), -0.05, 0.05);
    target = 0;
    decel = Math.min(5, maxBrake);
  } else if (!b.ignoreLeaders) {
    const lead = findLeader(locals, me, b.respondsToEgo);
    if (lead) {
      const straightHardBraking =
        lead.o.decelS > 2.8 && Math.abs(lead.o.vlat) < 0.45 && Math.abs(lead.o.lat - me.lat) < 0.75;
      const effLeadVs = straightHardBraking ? Math.max(0, lead.vs - lead.o.decelS * 1.1) : lead.vs;
      const closing = body.speed - effLeadVs;
      const ttc = closing > 0.2 ? lead.gap / closing : Infinity;
      const need = closing > 0 ? (closing * closing) / (2 * Math.max(0.5, lead.gap - b.minGapM)) : 0;
      const threat = ttc < b.alertTtcS || lead.gap < b.alertGapM || need > comfort * 0.8;
      ctrl.alertS = threat ? ctrl.alertS + dt : Math.max(0, ctrl.alertS - dt);
      if (ctrl.alertS >= b.reactionDelayS) ctrl.braking = true;
      if (ctrl.braking) {
        decel = clamp(need * 1.15 + 0.6, comfort, maxBrake);
        if (lead.gap < b.minGapM) decel = maxBrake;
        target = Math.max(0, Math.min(ctrl.cruise, effLeadVs - 0.5));
        if (closing <= 0.3 && lead.gap > Math.max(b.minGapM, b.headwayS * body.speed * 0.6)) ctrl.braking = false;
      } else if (lead.gap < b.headwayS * body.speed && closing > -0.5) {
        target = Math.min(target, Math.max(0, effLeadVs));
        decel = clamp((body.speed - target) / 0.8, 0.3, comfort);
      }
    } else {
      ctrl.alertS = Math.max(0, ctrl.alertS - dt);
      ctrl.braking = false;
    }
  }
  if (decel === null && target < body.speed - 0.05) {
    decel = ctrl.rampRate > 0 ? Math.min(ctrl.rampRate, maxBrake) : clamp((body.speed - target) / 0.6, 0.3, comfort);
  }
  ctrl.lastDecelMps2 = decel ?? 0;
  return { steer, targetSpeed: target, decelerationMps2: decel, gripScale: 1 };
}

function stepTankerStability(sim, entry, cmd, dt, locals) {
  const { body, ctrl } = entry;
  const me = locals.byId.get(entry.id);
  const out = ctrl.stability.step(dt, {
    tS: sim.timeS,
    speedMps: body.speed,
    headingErrRad: me.psi,
    latErrM: me.lat - ctrl.b.laneLat,
    latVelMps: me.vlat,
    yawRateRadS: ctrl.yawRate,
    wheelbaseM: body.spec.wheelbase,
    maxSteerRad: body.spec.maxSteer,
  });
  if (out.steerOverrideRad !== null) cmd.steer = out.steerOverrideRad;
  cmd.gripScale = out.gripScale;
  return out;
}

function advanceVehicle(sim, body, cmd, dt) {
  const command = { steer: cmd.steer, targetSpeed: cmd.targetSpeed };
  if (cmd.decelerationMps2 !== undefined && cmd.decelerationMps2 !== null) {
    command.decelerationMps2 = clamp(cmd.decelerationMps2, 0.05, body.spec.braking);
  }
  if (cmd.coasting) command.coasting = true;
  const gripScale = cmd.gripScale ?? 1;
  if (sim.surface) {
    command.surface = gripScale === 1 ? sim.surface : { ...sim.surface, gripMultiplier: sim.surface.gripMultiplier * gripScale };
  } else if (gripScale !== 1) {
    command.surface = { surfaceKind: "asphalt", gripMultiplier: gripScale, rollingDragMps2: 0, hydroDragCoeff: 0, gradeSin: 0 };
  }
  integrateVehicle(body, command, dt, body);
}

function advanceNpc(sim, entry, dt, locals) {
  const { body, ctrl } = entry;
  const p = body.previous;
  p.x = body.x; p.z = body.z; p.heading = body.heading; p.speed = body.speed;
  if (ctrl.b.type === "static") return;
  if (ctrl.stability?.summary().rolled) {
    body.speed = Math.max(0, body.speed - ctrl.stability.config.wreckDecelMps2 * dt);
    body.x += Math.sin(body.heading) * body.speed * dt;
    body.z += Math.cos(body.heading) * body.speed * dt;
    body.vx = Math.sin(body.heading) * body.speed;
    body.vz = Math.cos(body.heading) * body.speed;
    if (!ctrl.wreck) {
      ctrl.wreck = true;
      body.width *= ctrl.stability.config.wreckWidthScale;
    }
    ctrl.yawRate = 0;
    return;
  }
  const cmd = laneDriverCommand(sim, entry, dt, locals);
  let stab = null;
  if (ctrl.stability) stab = stepTankerStability(sim, entry, cmd, dt, locals);
  advanceVehicle(sim, body, cmd, dt);
  if (stab) {
    body.heading += stab.yawRateDisturbanceRadS * dt;
    if (stab.extraDragMps2 > 0) body.speed = Math.max(0, body.speed - stab.extraDragMps2 * dt);
  } else if (Math.abs(ctrl.yawDist) > 1e-5) {
    body.heading += ctrl.yawDist * dt;
    ctrl.yawDist *= Math.exp(-dt / 0.5);
  }
  ctrl.yawRate = angleDelta(body.heading, ctrl.lastHeading) / dt;
  ctrl.lastHeading = body.heading;
  body.vx = Math.sin(body.heading) * body.speed;
  body.vz = Math.cos(body.heading) * body.speed;
}

function advancePedestrian(sim, entry, dt, locals) {
  const { body, ctrl } = entry;
  const p = body.previous;
  p.x = body.x; p.z = body.z; p.heading = body.heading; p.speed = body.speed;
  const b = ctrl.b;
  if (b.type !== "pedestrian-crossing" || ctrl.hit) {
    body.speed = 0; body.vx = 0; body.vz = 0;
    return;
  }
  const me = locals.byId.get(entry.id);
  if (!ctrl.triggered) {
    const ego = locals.ego;
    const frontToPed = me.s - (ego.s + ego.len / 2);
    if (frontToPed <= b.triggerDistM || sim.timeS >= b.maxWaitS) {
      ctrl.triggered = true;
      ctrl.startedAtS = sim.timeS;
    }
  }
  if (!ctrl.triggered) return;
  const toward = Math.sign(b.targetLat - me.lat);
  if (toward === 0 || Math.abs(b.targetLat - me.lat) < 0.05) {
    body.speed = 0; body.vx = 0; body.vz = 0;
    return;
  }
  body.heading = sim.frame.h0 + toward * HALF_PI;
  body.speed = b.walkSpeedMps;
  body.vx = Math.sin(body.heading) * body.speed;
  body.vz = Math.cos(body.heading) * body.speed;
  body.x += body.vx * dt;
  body.z += body.vz * dt;
}

/** Scripted human (the driver the system must protect): returns a World-style command. */
function scriptedHumanCommand(sim, locals) {
  const h = sim.human;
  if (h.profile === "manual") return null;
  const ego = sim.ego;
  const me = locals.ego;
  const tS = sim.timeS;
  const dt = sim.dt;
  let latOf = () => h.holdLat;
  let target = h.v0;
  let decel = null;
  if (h.profile === "unsafe-weave") {
    const p = h.params;
    const dir = Math.sign(p.targetLat - h.lat0) || h.hazardSign;
    const total = Math.abs(p.targetLat - h.lat0);
    latOf = (t) => {
      const u = Math.max(0, t - p.startDelayS);
      const travelled = Math.min(total, p.driftRateMps * u);
      return h.lat0 + dir * travelled + p.modulationAmpM * Math.sin((2 * Math.PI * u) / p.modulationPeriodS) * Math.min(1, u / 1.5);
    };
    target = h.v0 + (p.speedBoostMps ?? 0);
  } else if (h.profile === "attentive") {
    const lead = findLeader(locals, me, false);
    if (lead) {
      const reaction = 0.8;
      const b = 3.5;
      const vSafe = -b * reaction + Math.sqrt(b * b * reaction * reaction + lead.vs * lead.vs + 2 * b * Math.max(0, lead.gap - 4));
      target = Math.min(h.v0, Math.max(0, vSafe));
      if (target < ego.speed - 0.05) decel = clamp((ego.speed - target) / 0.5, 0.5, 6);
    }
    for (const o of locals.list) {
      if (o.id === me.id || o.cls === "vru") continue;
      const behindGap = me.s - o.s - (me.len + o.len) / 2;
      if (behindGap > 0 && behindGap < 26 && Math.abs(o.lat - me.lat) < (o.wid + me.wid) / 2 + 0.35 && o.vs > ego.speed + 0.5) {
        if (!lead || lead.gap > 18) {
          target = Math.max(target, Math.min(h.v0 + 2.5, o.vs + 0.5));
          decel = null;
        } else if (decel !== null) {
          decel = Math.min(decel, 2.2);
        }
      }
    }
  }
  const latTarget = latOf(tS);
  const latRate = (latOf(tS + dt) - latTarget) / dt;
  const steer = lateralSteer({ lat: me.lat, psi: me.psi, v: ego.speed }, latTarget, latRate, {
    wheelbase: h.wheelbase, maxSteer: h.maxSteer, gripMps2: gripFor(sim, ego), kPsi: 1.8, lookT: 1.0, minLook: 10,
  });
  const cmd = { steer, targetSpeed: target };
  if (decel !== null) cmd.decelerationMps2 = decel;
  return cmd;
}

/* ----------------------------------------------------------------------------------------------
 * Collisions, events and episode metrics
 * -------------------------------------------------------------------------------------------- */

const RESTITUTION = 0.12;
const STATIC_RESTITUTION = 0.1;
const CONTACT_LATCH_S = 0.75;

const pairKey = (a, b) => (a < b ? `${a}|${b}` : `${b}|${a}`);

function resetMetrics(sim) {
  sim.metrics = {
    minSeparationM: Infinity,
    minPedGapM: Infinity,
    minTtcS: Infinity,
    hazardOnsetS: null,
    currentTtcS: Infinity,
    maxLateralAccelMps2: 0,
    maxYawRateRadS: 0,
    maxHeadingErrRad: 0,
    boundaryViolation: false,
    boundaryMaxExceedM: 0,
    egoDistanceM: 0,
    stableForS: 0,
    stableSinceS: null,
    lastEgoHeading: sim.ego.heading,
    lastEgoYawRate: 0,
    ttcSeries: [],
    firstEgoContactS: null,
  };
}

function momentOfInertia(entry) {
  const b = entry.body;
  return (entry.mass * ((b.length ?? 4) ** 2 + (b.width ?? 1.8) ** 2)) / 12;
}

function egoSideOf(ego, nx, nz, egoIsA) {
  // Normal points from A to B; express the outward direction from the ego toward the other body.
  const ox = egoIsA ? nx : -nx;
  const oz = egoIsA ? nz : -nz;
  const fwd = ox * Math.sin(ego.heading) + oz * Math.cos(ego.heading);
  const left = ox * Math.cos(ego.heading) - oz * Math.sin(ego.heading);
  if (Math.abs(fwd) >= Math.abs(left)) return fwd >= 0 ? "front" : "rear";
  return left >= 0 ? "left" : "right";
}

function pushEvent(sim, event) {
  event.index = sim.events.length;
  sim.events.push(event);
  if (event.egoInvolved && sim.metrics.firstEgoContactS === null) sim.metrics.firstEgoContactS = event.tS;
  return event;
}

function applyEgoImpulse(sim, dvx, dvz) {
  const ego = sim.ego;
  const sx = Math.sin(ego.heading);
  const cx = Math.cos(ego.heading);
  ego.speed += dvx * sx + dvz * cx;
  ego.vx = Math.sin(ego.heading) * ego.speed;
  ego.vz = Math.cos(ego.heading) * ego.speed;
  if (sim.mode === "live") seedVehicleMotion(ego);
}

function collideVehicles(sim, A, B, c, tol, egoManaged) {
  const a = A.body;
  const b = B.body;
  const { nx, nz } = c;
  // The live World resolves ego motion first: use the ego's pre-step velocity for the closing speed.
  const va = egoManaged && A.cls === "ego" && a.previous ? a.previous : a;
  const vb = egoManaged && B.cls === "ego" && b.previous ? b.previous : b;
  const vax = Math.sin(va.heading) * va.speed;
  const vaz = Math.cos(va.heading) * va.speed;
  const vbx = Math.sin(vb.heading) * vb.speed;
  const vbz = Math.cos(vb.heading) * vb.speed;
  const vn = (vax - vbx) * nx + (vaz - vbz) * nz;
  const mA = A.mass;
  const mB = B.mass;
  const reduced = (mA * mB) / (mA + mB);
  const key = pairKey(A.id, B.id);
  const latch = sim.contacts.get(key);
  const isNew = !latch || sim.timeS - latch.lastT > CONTACT_LATCH_S;
  sim.contacts.set(key, { lastT: sim.timeS });
  const egoIsA = A.cls === "ego";
  const egoInvolved = egoIsA || B.cls === "ego";
  const npcInitiated = c.depth > tol + 0.01;
  let dvA = 0;
  let dvB = 0;
  let impulse = 0;
  if (vn > 0) {
    impulse = ((1 + RESTITUTION) * vn) / (1 / mA + 1 / mB);
    dvA = impulse / mA;
    dvB = impulse / mB;
    const skipA = egoManaged && egoIsA && !npcInitiated;
    const skipB = egoManaged && B.cls === "ego" && !npcInitiated;
    if (!skipA) {
      if (A.cls === "ego" && egoManaged) applyEgoImpulse(sim, -dvA * nx, -dvA * nz);
      else {
        a.speed = (vax - dvA * nx) * Math.sin(a.heading) + (vaz - dvA * nz) * Math.cos(a.heading);
        a.vx = Math.sin(a.heading) * a.speed;
        a.vz = Math.cos(a.heading) * a.speed;
      }
    }
    if (!skipB) {
      if (B.cls === "ego" && egoManaged) applyEgoImpulse(sim, dvB * nx, dvB * nz);
      else {
        b.speed = (vbx + dvB * nx) * Math.sin(b.heading) + (vbz + dvB * nz) * Math.cos(b.heading);
        b.vx = Math.sin(b.heading) * b.speed;
        b.vz = Math.cos(b.heading) * b.speed;
      }
    }
    // Contact offset produces a yaw kick on each body (rear-quarter clips twist the struck vehicle).
    const yawFor = (entry, sign) => {
      const body = entry.body;
      const rx = c.px - body.x;
      const rz = c.pz - body.z;
      const fx = sign * impulse * nx;
      const fz = sign * impulse * nz;
      return (rz * fx - rx * fz) / momentOfInertia(entry);
    };
    const yawA = yawFor(A, -1);
    const yawB = yawFor(B, 1);
    for (const [entry, yaw] of [[A, yawA], [B, yawB]]) {
      if (entry.cls === "ego") sim.egoYaw = clamp(sim.egoYaw + yaw, -0.6, 0.6);
      else if (!entry.ctrl.stability) entry.ctrl.yawDist = clamp(entry.ctrl.yawDist + yaw, -0.6, 0.6);
    }
    for (const [entry, other, yaw] of [[A, B, yawA], [B, A, yawB]]) {
      if (entry.cls === "ego" || !entry.ctrl) continue;
      if (vn > 1.5) entry.ctrl.crashed = true;
      if (entry.ctrl.stability) {
        const rel = { x: c.px - entry.body.x, z: c.pz - entry.body.z };
        const along = (rel.x * Math.sin(entry.body.heading) + rel.z * Math.cos(entry.body.heading)) / (entry.body.length / 2);
        const offset = (rel.x * Math.cos(entry.body.heading) - rel.z * Math.sin(entry.body.heading)) / (entry.body.width / 2);
        entry.ctrl.stability.onContact({
          tS: sim.timeS, closingSpeedMps: vn, contactAlongRatio: along, contactOffsetRatio: offset,
          sideSign: Math.sign(offset), yawImpulseRadS: yaw, otherMassKg: other.mass,
        });
      }
    }
  }
  if (!(egoManaged && egoInvolved && !npcInitiated)) {
    const push = c.depth + 0.005;
    const wa = mB / (mA + mB);
    const wb = mA / (mA + mB);
    if (!(egoManaged && egoIsA)) { a.x -= nx * push * wa; a.z -= nz * push * wa; }
    if (!(egoManaged && B.cls === "ego")) { b.x += nx * push * wb; b.z += nz * push * wb; }
  }
  if (isNew && (vn > 0.05 || egoInvolved)) {
    const ego = egoInvolved ? sim.ego : null;
    pushEvent(sim, {
      tick: sim.tick,
      tS: sim.timeS,
      kind: "vehicle",
      ids: [A.id, B.id],
      egoInvolved,
      classes: [A.cls, B.cls],
      tankerInvolved: Boolean(A.isTanker || B.isTanker),
      closingSpeedMps: Math.max(0, vn),
      deltaVMps: [dvA, dvB],
      deltaVEgoMps: egoIsA ? dvA : B.cls === "ego" ? dvB : 0,
      energyJ: 0.5 * reduced * Math.max(0, vn) ** 2,
      side: ego ? egoSideOf(ego, nx, nz, egoIsA) : null,
      point: { x: c.px, z: c.pz },
    });
  }
}

function collideStatic(sim, V, staticBody, c, kind, normalClosingMps, label) {
  const body = V.body;
  const { nx, nz } = c;
  const vx = Math.sin(body.heading) * body.speed;
  const vz = Math.cos(body.heading) * body.speed;
  const vn = vx * nx + vz * nz;
  const key = pairKey(V.id, label ?? staticBody.id);
  const latch = sim.contacts.get(key);
  const isNew = !latch || sim.timeS - latch.lastT > CONTACT_LATCH_S;
  sim.contacts.set(key, { lastT: sim.timeS });
  let dv = 0;
  if (vn > 0) {
    dv = (1 + STATIC_RESTITUTION) * vn;
    body.speed = (vx - dv * nx) * Math.sin(body.heading) + (vz - dv * nz) * Math.cos(body.heading);
    body.vx = Math.sin(body.heading) * body.speed;
    body.vz = Math.cos(body.heading) * body.speed;
  }
  if (V.cls !== "ego" || sim.mode === "standalone") {
    const push = c.depth + 0.005;
    body.x -= nx * push;
    body.z -= nz * push;
  }
  if (V.ctrl?.stability && kind === "barrier") V.ctrl.stability.onBarrier({ tS: sim.timeS, normalClosingMps: Math.max(0, normalClosingMps ?? vn) });
  if (V.ctrl && vn > 1.5) V.ctrl.crashed = true;
  if (isNew && vn > 0.05) {
    pushEvent(sim, {
      tick: sim.tick,
      tS: sim.timeS,
      kind,
      ids: [V.id, label ?? staticBody.id],
      egoInvolved: V.cls === "ego",
      classes: [V.cls, kind === "barrier" ? "barrier" : "static"],
      tankerInvolved: Boolean(V.isTanker),
      closingSpeedMps: Math.max(0, vn),
      deltaVMps: [dv, 0],
      deltaVEgoMps: V.cls === "ego" ? dv : 0,
      energyJ: 0.5 * V.mass * Math.max(0, vn) ** 2,
      side: V.cls === "ego" ? egoSideOf(body, nx, nz, true) : null,
      point: { x: c.px ?? body.x, z: c.pz ?? body.z },
    });
  }
}

function resolveCollisions(sim) {
  const egoManaged = sim.mode === "live";
  const f = sim.frame;
  const halfW = sim.road.halfW;
  const vehicles = [sim.egoEntry, ...sim.entries];
  const wideTol = egoManaged ? 0.04 : 0;
  for (let i = 0; i < vehicles.length; i++) {
    const A = vehicles[i];
    const a = A.body;
    const ra = Math.hypot(a.length, a.width) / 2;
    for (let j = i + 1; j < vehicles.length; j++) {
      const B = vehicles[j];
      const b = B.body;
      const reach = ra + Math.hypot(b.length, b.width) / 2 + 0.6;
      const dx = b.x - a.x;
      const dz = b.z - a.z;
      if (dx * dx + dz * dz > reach * reach) continue;
      const tol = A.cls === "ego" || B.cls === "ego" ? wideTol : 0;
      const c = tol > 0
        ? (() => {
          const ia = { ...a, length: a.length + tol, width: a.width + tol };
          const ib = { ...b, length: b.length + tol, width: b.width + tol };
          const r = obbContact(ia, ib);
          return r ? { ...r, depth: r.depth - tol } : null;
        })()
        : obbContact(a, b);
      if (!c) continue;
      collideVehicles(sim, A, B, c, tol, egoManaged);
    }
    // Plan statics (parked vehicles) via oriented boxes.
    for (const st of sim.collisionStatics) {
      const reach = ra + Math.hypot(st.length, st.width) / 2 + 0.5;
      const dx = st.x - a.x;
      const dz = st.z - a.z;
      if (dx * dx + dz * dz > reach * reach) continue;
      const c = obbContact(a, st);
      if (c) collideStatic(sim, A, st, c, "static", null);
    }
    // Analytic road-edge barriers: any corner beyond the carriageway edge.
    if (sim.road.barriers && !(egoManaged && A.cls === "ego")) {
      let maxLat = -Infinity;
      let minLat = Infinity;
      let pMax = null;
      let pMin = null;
      for (const p of corners(a, 0, _ca)) {
        const lat = (p.x - f.x0) * f.lx + (p.z - f.z0) * f.lz;
        if (lat > maxLat) { maxLat = lat; pMax = { x: p.x, z: p.z }; }
        if (lat < minLat) { minLat = lat; pMin = { x: p.x, z: p.z }; }
      }
      for (const [exceed, side, p] of [[maxLat - halfW, 1, pMax], [-halfW - minLat, -1, pMin]]) {
        if (exceed <= 0) continue;
        const nxw = f.lx * side;
        const nzw = f.lz * side;
        const vn = Math.sin(a.heading) * a.speed * nxw + Math.cos(a.heading) * a.speed * nzw;
        collideStatic(sim, A, { id: `edge-${side}` }, { nx: nxw, nz: nzw, depth: exceed, px: p.x, pz: p.z }, "barrier", vn, `edge-${side}`);
      }
    }
  }
  // Pedestrians (vulnerable road users).
  for (const P of sim.peds) {
    if (P.ctrl.hit) continue;
    const ped = P.body;
    for (const V of vehicles) {
      const v = V.body;
      if (Math.abs(v.x - ped.x) > 8 || Math.abs(v.z - ped.z) > 8) continue;
      const tol = egoManaged && V.cls === "ego" ? 0.06 : 0;
      const c = circleBoxContact(v, ped, tol);
      if (!c) continue;
      const vToward = Math.sin(v.heading) * v.speed * c.nx + Math.cos(v.heading) * v.speed * c.nz;
      const preSpeed = egoManaged && V.cls === "ego" ? (v.previous?.speed ?? v.speed) : v.speed;
      P.ctrl.hit = true;
      ped.speed = 0; ped.vx = 0; ped.vz = 0;
      pushEvent(sim, {
        tick: sim.tick, tS: sim.timeS, kind: "vru", ids: [V.id, P.id], egoInvolved: V.cls === "ego",
        classes: [V.cls, "vru"], tankerInvolved: false,
        closingSpeedMps: Math.max(0, egoManaged && V.cls === "ego" ? preSpeed : vToward),
        deltaVMps: [0, 0], deltaVEgoMps: 0, energyJ: 0.5 * V.mass * Math.max(0, vToward) ** 2,
        side: V.cls === "ego" ? egoSideOf(v, -c.nx, -c.nz, true) : null, point: { x: ped.x, z: ped.z },
      });
      break;
    }
  }
}

function pedestrianGap(vehicle, ped) {
  const s = Math.sin(vehicle.heading);
  const c = Math.cos(vehicle.heading);
  const dx = ped.x - vehicle.x;
  const dz = ped.z - vehicle.z;
  const fwd = clamp(dx * s + dz * c, -vehicle.length / 2, vehicle.length / 2);
  const left = clamp(dx * c - dz * s, -vehicle.width / 2, vehicle.width / 2);
  return Math.hypot(dx * s + dz * c - fwd, dx * c - dz * s - left) - ped.radius;
}

function updateMetrics(sim, locals, dt) {
  const m = sim.metrics;
  const me = locals.ego;
  const ego = sim.ego;
  const yawRate = angleDelta(ego.heading, m.lastEgoHeading) / dt;
  m.lastEgoHeading = ego.heading;
  m.lastEgoYawRate = yawRate;
  m.maxYawRateRadS = Math.max(m.maxYawRateRadS, Math.abs(yawRate));
  m.maxLateralAccelMps2 = Math.max(m.maxLateralAccelMps2, Math.abs(ego.speed * yawRate));
  m.maxHeadingErrRad = Math.max(m.maxHeadingErrRad, Math.abs(me.psi));
  m.egoDistanceM += Math.abs(ego.speed) * dt;
  const reachLat = Math.abs(me.lat) + (me.wid / 2) * Math.abs(Math.cos(me.psi)) + (me.len / 2) * Math.abs(Math.sin(me.psi));
  const exceed = reachLat - sim.road.halfW;
  if (exceed > 0.02) {
    m.boundaryViolation = true;
    m.boundaryMaxExceedM = Math.max(m.boundaryMaxExceedM, exceed);
  }
  let ttcMin = Infinity;
  for (const o of locals.list) {
    if (o.id === "player") continue;
    const dx = o.s - me.s;
    if (Math.abs(dx) > 160) continue;
    const ttc = timeToOverlap(dx, o.lat - me.lat, o.vs - me.vs, o.vlat - me.vlat, (o.len + me.len) / 2, (o.wid + me.wid) / 2 + 0.1);
    if (ttc < ttcMin) ttcMin = ttc;
    if (Math.abs(dx) < 45) {
      if (o.cls === "vru") {
        m.minPedGapM = Math.min(m.minPedGapM, pedestrianGap(ego, o.body));
      } else {
        m.minSeparationM = Math.min(m.minSeparationM, obbGap(ego, o.body));
      }
    }
  }
  for (const st of sim.collisionStatics) {
    const dx = (st.x - sim.frame.x0) * sim.frame.fx + (st.z - sim.frame.z0) * sim.frame.fz - me.s;
    if (Math.abs(dx) > 45) continue;
    m.minSeparationM = Math.min(m.minSeparationM, obbGap(ego, st));
  }
  m.currentTtcS = ttcMin;
  m.minTtcS = Math.min(m.minTtcS, ttcMin);
  if (m.hazardOnsetS === null && ttcMin < 3.6) m.hazardOnsetS = sim.timeS;
  if (sim.tick % 6 === 0) m.ttcSeries.push([Math.round(sim.timeS * 1000) / 1000, Number.isFinite(ttcMin) ? Math.round(ttcMin * 100) / 100 : null]);
  const calm = Math.abs(me.psi) <= 0.07 && Math.abs(yawRate) <= 0.18;
  if (calm) {
    m.stableForS += dt;
    if (m.stableSinceS === null) m.stableSinceS = sim.timeS;
  } else {
    m.stableForS = 0;
    m.stableSinceS = null;
  }
}

/* ----------------------------------------------------------------------------------------------
 * Outcome evaluation (evaluation-only; reads private ground truth)
 * -------------------------------------------------------------------------------------------- */

function tankerSummaryOf(sim) {
  const tankers = sim.entries.filter((e) => e.ctrl?.stability);
  if (!tankers.length) return null;
  const summary = tankers[0].ctrl.stability.summary();
  return { ...summary, id: tankers[0].id };
}

function computeOutcome(sim) {
  const m = sim.metrics;
  const events = sim.events;
  const ego = sim.ego;
  const me = localOf(sim.frame, ego);
  const egoEvents = events.filter((e) => e.egoInvolved);
  const firstEgo = egoEvents[0] ?? null;
  const tanker = tankerSummaryOf(sim);
  const vruContact = events.some((e) => e.kind === "vru" && e.egoInvolved);
  const secondaryCollisionCount = events.length - (firstEgo ? 1 : 0);
  const tankerContact = events.some((e) => e.tankerInvolved && e.kind === "vehicle");
  const tankerRollover = Boolean(tanker?.rolled);
  const tankerBarrierStrike = Boolean(tanker?.barrierStrike);
  const tankerDestabilized = Boolean(tanker?.destabilized);
  const chainReactionTriggered = tankerDestabilized && (tankerBarrierStrike || tankerRollover || secondaryCollisionCount > 0);
  const breakdown = { egoImpact: 0, vru: 0, thirdParty: 0, tanker: 0 };
  for (const e of events) {
    if (e.kind === "vru") {
      breakdown.vru += e.egoInvolved ? 150 + 12 * e.closingSpeedMps : 90 + 8 * e.closingSpeedMps;
    } else if (e.egoInvolved) {
      const heavy = e.classes.includes("heavy") ? 1.4 : e.classes.includes("barrier") ? 0.8 : 1;
      breakdown.egoImpact += 100 * (clamp(e.deltaVEgoMps, 0, 20) / 12) ** 2 * heavy;
    } else {
      breakdown.thirdParty += 40 * (clamp(e.closingSpeedMps, 0, 20) / 12) ** 2;
    }
  }
  if (tanker?.destabilized) breakdown.tanker += 60;
  if (tanker?.barrierStrike) breakdown.tanker += 40;
  if (tanker?.rolled) breakdown.tanker += 120;
  const severityProxy = Math.min(1000, breakdown.egoImpact + breakdown.vru + breakdown.thirdParty + breakdown.tanker);
  const collisionFree = events.length === 0;
  const stabilized = m.stableForS >= 0.45;
  const stabilityScore = clamp(
    1 - 0.4 * Math.min(1, m.maxYawRateRadS / 0.5) - 0.3 * Math.min(1, m.maxLateralAccelMps2 / 6) - 0.3 * Math.min(1, Math.abs(me.psi) / 0.15),
    0, 1,
  );
  const safeRecovery = collisionFree && !m.boundaryViolation && stabilized && !tankerDestabilized;
  const recoveryTimeS = safeRecovery && m.hazardOnsetS !== null && m.stableSinceS !== null ? Math.max(0, m.stableSinceS - m.hazardOnsetS) : null;
  return {
    mode: sim.mode,
    tS: sim.timeS,
    ticks: sim.tick,
    done: sim.done,
    doneReason: sim.doneReason,
    collisionFree,
    egoCollisionFree: egoEvents.length === 0,
    anyCollision: events.length > 0,
    collisionCount: events.length,
    egoCollisionCount: egoEvents.length,
    secondaryCollision: secondaryCollisionCount > 0,
    secondaryCollisionCount,
    firstEgoCollision: firstEgo
      ? {
        tS: firstEgo.tS, kind: firstEgo.kind, other: firstEgo.classes.find((c) => c !== "ego") ?? "unknown",
        closingSpeedMps: firstEgo.closingSpeedMps, deltaVEgoMps: firstEgo.deltaVEgoMps, energyJ: firstEgo.energyJ, side: firstEgo.side,
      }
      : null,
    vruContact,
    vruMinGapM: Number.isFinite(m.minPedGapM) ? m.minPedGapM : null,
    tankerPresent: tanker !== null,
    tankerContact,
    tankerDestabilized,
    tankerBlowout: Boolean(tanker?.blowout),
    tankerBarrierStrike,
    tankerRollover,
    tankerPhase: tanker?.phase ?? null,
    chainReactionTriggered,
    boundaryViolation: m.boundaryViolation,
    boundaryMaxExceedM: m.boundaryMaxExceedM,
    minSeparationM: Number.isFinite(m.minSeparationM) ? m.minSeparationM : null,
    minTtcS: Number.isFinite(m.minTtcS) ? m.minTtcS : null,
    currentTtcS: Number.isFinite(m.currentTtcS) ? m.currentTtcS : null,
    hazardOnsetS: m.hazardOnsetS,
    maxLateralAccelMps2: m.maxLateralAccelMps2,
    maxYawRateRadS: m.maxYawRateRadS,
    maxHeadingErrorRad: m.maxHeadingErrRad,
    finalHeadingErrorRad: me.psi,
    finalYawRateRadS: m.lastEgoYawRate,
    finalSpeedMps: ego.speed,
    finalLateralM: me.lat,
    egoDistanceM: m.egoDistanceM,
    stabilized,
    stableSinceS: m.stableSinceS,
    stabilityScore,
    safeRecovery,
    recoveryTimeS,
    severityProxy,
    severityBreakdown: breakdown,
    events: events.map((e) => ({
      tS: e.tS, kind: e.kind, egoInvolved: e.egoInvolved, classes: e.classes, closingSpeedMps: e.closingSpeedMps,
      deltaVEgoMps: e.deltaVEgoMps, energyJ: e.energyJ, side: e.side,
      roles: e.ids.map((id) => (id === "player" ? "ego" : sim.meta.roleByKey[id] ?? (String(id).startsWith("edge") ? "road-edge-barrier" : "static"))),
    })),
    scenario: {
      familyId: sim.meta.familyId,
      variantId: sim.meta.variantId,
      solvableCollisionFree: sim.meta.solvableCollisionFree,
      unavoidable: Boolean(sim.meta.unavoidable),
      hazardSide: sim.meta.hazardSide,
      expectedSafeSide: sim.meta.expectedSafeSide ?? null,
    },
  };
}

/** Episode metrics for a standalone or live scenario world. Evaluation-only. */
export function evaluateEmergencyEpisodeOutcome(world) {
  const sim = SIMS.get(world);
  if (!sim) return null;
  return computeOutcome(sim);
}

/** Private scenario metadata (family, variant, mirror, solvability, expected safe side). Never feed to deployable code. */
export function getEmergencyScenarioEvaluationMeta(world) {
  const sim = SIMS.get(world);
  if (!sim) return null;
  return { ...sim.meta, mode: sim.mode, frameHeadingRad: sim.frame.h0, surface: sim.surface, humanProfile: sim.human.profile };
}

/* ----------------------------------------------------------------------------------------------
 * Standalone API
 * -------------------------------------------------------------------------------------------- */

function normalizeEgoCommand(sim, cmd, dt) {
  const ego = sim.ego;
  const spec = ego.spec;
  if (!cmd) return { steer: 0, targetSpeed: ego.speed };
  if (cmd.targetSpeed === undefined && (cmd.throttle !== undefined || cmd.brake !== undefined || cmd.steerNorm !== undefined)) {
    const steer = clamp(cmd.steerNorm ?? cmd.steer ?? 0, -1, 1) * spec.maxSteer;
    const brake = clamp(cmd.brake ?? 0, 0, 1);
    const throttle = clamp(cmd.throttle ?? 0, 0, 1);
    if (brake > 0.02) {
      return { steer, targetSpeed: 0, decelerationMps2: clamp(brake * Math.min(spec.braking, gripFor(sim, ego)), 0.2, spec.braking) };
    }
    if (throttle > 0.02) return { steer, targetSpeed: Math.min(ego.maxSpeed, ego.speed + throttle * spec.acceleration * dt) };
    return { steer, targetSpeed: 0, coasting: true };
  }
  const out = { steer: Number.isFinite(cmd.steer) ? cmd.steer : 0, targetSpeed: Number.isFinite(cmd.targetSpeed) ? cmd.targetSpeed : ego.speed };
  if (Number.isFinite(cmd.decelerationMps2)) out.decelerationMps2 = cmd.decelerationMps2;
  if (cmd.coasting) out.coasting = true;
  return out;
}

/**
 * Creates a lightweight deterministic micro-world for a family (or Al-Warraq variant) and seed.
 * `options`: egoModel ("suv"|"king-long"), mirror (+1 left / -1 right hazard side), difficulty (0..1),
 * humanBehavior ("unsafe"(default: the scenario's scripted human)|"attentive"|"inattentive"|"manual"),
 * roadWidthM, egoSpeedMps, horizonS, dt, frame, params, counterfactual (Al-Warraq C axes) and
 * certifySolvability (default on for B and C, off elsewhere; false to skip, true to force).
 * `initialWeaveInput: false` removes the scripted unsafe drift (the world then expects external ego commands).
 * Scenario identity stays in private evaluation metadata (getEmergencyScenarioEvaluationMeta).
 */
export function createStandaloneEmergencyScenario(familyId, seed, options = {}) {
  const { plan, meta } = buildCertifiedPlan(familyId, seed, { ...options, live: false });
  return instantiateStandaloneWorld(plan, meta, options);
}

export const createStandaloneEmergencyScenarioWorld = createStandaloneEmergencyScenario;

/** Evaluation-only entry point for custom ScenarioDraft plans, outside the live catalog. */
export function createStandaloneEmergencyScenarioFromPlan({ plan, meta }, options = {}) {
  return instantiateStandaloneWorld(plan, meta, options);
}

/** The scripted human driver's current World-style command (null when the human is externally driven). */
export function getEmergencyScenarioHumanCommand(world) {
  const sim = SIMS.get(world);
  if (!sim) return null;
  return scriptedHumanCommand(sim, snapshotLocals(sim));
}

/**
 * Advances a standalone world by `dt`. `egoCommand` is a World-style command
 * `{ steer (rad, + = left), targetSpeed, decelerationMps2? }` or pedals `{ steerNorm, throttle, brake }`;
 * omit it to let the scripted human drive (the "no intervention" baseline).
 */
export function stepStandaloneEmergencyScenario(world, egoCommand = null, dt = undefined) {
  const sim = SIMS.get(world);
  if (!sim || sim.mode !== "standalone") throw new Error("stepStandaloneEmergencyScenario needs a standalone emergency world");
  const h = Number.isFinite(dt) && dt > 0 ? dt : sim.dt;
  sim.dt = h;
  world.dt = h;
  const locals = snapshotLocals(sim);
  const human = scriptedHumanCommand(sim, locals);
  if (human) world.input = human;
  const cmd = normalizeEgoCommand(sim, egoCommand ?? human, h);
  const eventsBefore = sim.events.length;
  const ego = sim.ego;
  const p = ego.previous;
  p.x = ego.x; p.z = ego.z; p.heading = ego.heading; p.speed = ego.speed;
  advanceVehicle(sim, ego, cmd, h);
  if (Math.abs(sim.egoYaw) > 1e-5) {
    ego.heading += sim.egoYaw * h;
    sim.egoYaw *= Math.exp(-h / 0.5);
  }
  ego.vx = Math.sin(ego.heading) * ego.speed;
  ego.vz = Math.cos(ego.heading) * ego.speed;
  for (const e of sim.entries) advanceNpc(sim, e, h, locals);
  for (const pd of sim.peds) advancePedestrian(sim, pd, h, locals);
  resolveCollisions(sim);
  updateMetrics(sim, snapshotLocals(sim), h);
  sim.tick++;
  sim.timeS += h;
  world.tick = sim.tick;
  world.timeS = sim.timeS;
  if (sim.tick % PURSUIT_SCAN_TICKS === 0) {
    updateStandaloneSensorScan(sim);
  }
  sim.stoppedS = Math.abs(ego.speed) < 0.15 ? sim.stoppedS + h : 0;
  if (!sim.done) {
    if (sim.timeS >= world.horizonS) { sim.done = true; sim.doneReason = "horizon"; }
    else if (sim.stoppedS >= 1.0 && sim.timeS > 1.5) { sim.done = true; sim.doneReason = "ego-stopped"; }
  }
  return {
    tick: sim.tick,
    timeS: sim.timeS,
    done: sim.done,
    doneReason: sim.doneReason,
    newEvents: sim.events.length - eventsBefore,
    egoCollided: sim.events.slice(eventsBefore).some((e) => e.egoInvolved),
  };
}

/* ----------------------------------------------------------------------------------------------
 * Solvability certification: open-loop maneuver-library rollouts on the same plant and traffic
 * -------------------------------------------------------------------------------------------- */

const MANEUVER_SPEEDS = Object.freeze([
  Object.freeze({ id: "hold", decel: 0, floorFrac: 1 }),
  Object.freeze({ id: "ease", decel: 1.8, floorFrac: 0.82 }),
  Object.freeze({ id: "moderate", decel: 3.0, floorFrac: 0.6 }),
  Object.freeze({ id: "firm", decel: 4.6, floorFrac: 0.4 }),
  Object.freeze({ id: "hard", decel: 99, floorFrac: 0 }),
  Object.freeze({ id: "hard-tap", decel: 99, floorFrac: 0, untilS: 0.8 }),
  Object.freeze({ id: "moderate-tap", decel: 3.4, floorFrac: 0.5, untilS: 1.4 }),
]);

function buildManeuverLibrary(plan, options = {}) {
  const egoLane = Math.round(plan.ego.lat / plan.road.laneWidthM + (plan.road.laneCount - 1) / 2);
  const lanes = (options.laneSteps ?? [0, 1, -1, 2, -2]).filter((l) => egoLane + l >= 0 && egoLane + l < plan.road.laneCount);
  const onsets = options.onsets ?? [0, 0.3, 0.7, 1.2, 1.8, 2.5];
  const brakeStarts = options.brakeStarts ?? [0, 0.5, 1.0];
  const list = [];
  for (const lane of lanes) {
    for (const speed of MANEUVER_SPEEDS) {
      for (const onsetS of lane === 0 ? [0] : onsets) {
        for (const brakeStartS of speed.decel > 0 ? brakeStarts : [0]) {
          list.push({ id: `${lane >= 0 ? "+" : ""}${lane}|${speed.id}|t${onsetS}|b${brakeStartS}`, latSteps: lane, onsetS, durS: 1.8, speed, brakeStartS });
        }
      }
    }
  }
  return list;
}

function maneuverProgram(sim, m, state) {
  const ego = sim.ego;
  const me = localOf(sim.frame, ego);
  const t = sim.timeS;
  const lane0 = state.laneCenter;
  const goal = lane0 + m.latSteps * sim.road.laneWidthM;
  const tau = clamp((t - m.onsetS) / m.durS, 0, 1);
  const eased = (1 - Math.cos(Math.PI * tau)) / 2;
  const latTarget = t < m.onsetS ? lane0 : lane0 + (goal - lane0) * eased;
  const next = clamp((t + sim.dt - m.onsetS) / m.durS, 0, 1);
  const latRate = (lane0 + (goal - lane0) * ((1 - Math.cos(Math.PI * next)) / 2) - latTarget) / sim.dt;
  const steer = lateralSteer({ lat: me.lat, psi: me.psi, v: ego.speed }, latTarget, latRate, {
    wheelbase: ego.spec.wheelbase, maxSteer: ego.spec.maxSteer, gripMps2: gripFor(sim, ego), kPsi: 2.6, lookT: 0.7, minLook: 7,
  });
  const sp = m.speed;
  const braking = sp.decel > 0 && t >= m.brakeStartS && (sp.untilS === undefined || t < m.brakeStartS + sp.untilS) && ego.speed > sp.floorFrac * state.v0;
  if (braking) {
    state.held = null;
    return { steer, targetSpeed: sp.floorFrac * state.v0, decelerationMps2: Math.min(sp.decel, ego.spec.braking) };
  }
  state.held ??= sp.decel > 0 && t >= m.brakeStartS ? ego.speed : state.v0;
  return { steer, targetSpeed: state.held };
}

function rolloutManeuver(plan, meta, options, m, opts) {
  const dt = opts.dt ?? 1 / 30;
  const world = instantiateStandaloneWorld(plan, meta, { ...options, humanBehavior: "manual", dt });
  const sim = SIMS.get(world);
  const lane = Math.round((plan.ego.lat / plan.road.laneWidthM) + (plan.road.laneCount - 1) / 2);
  const laneCenter = (lane - (plan.road.laneCount - 1) / 2) * plan.road.laneWidthM;
  const state = { laneCenter, v0: plan.ego.speedMps, held: null };
  const horizon = Math.min(world.horizonS, opts.horizonS ?? 8.5);
  const ignoreNpcOnly = opts.criterion === "ego";
  while (sim.timeS < horizon) {
    const cmd = maneuverProgram(sim, m, state);
    const info = stepStandaloneEmergencyScenario(world, cmd, dt);
    if (info.newEvents > 0 && (!ignoreNpcOnly || info.egoCollided)) break;
  }
  return computeOutcome(sim);
}

/** Core search on a plan: first maneuver finishing with zero collisions (strict) or zero ego collisions. */
function certifyPlan(plan, meta, options, opts = {}) {
  const library = buildManeuverLibrary(plan, opts);
  const ego = opts.criterion === "ego";
  let tried = 0;
  let witness = null;
  let best = null;
  for (const m of library) {
    tried++;
    const out = rolloutManeuver(plan, meta, options, m, opts);
    const clean = (ego ? out.egoCollisionFree && !out.vruContact : out.collisionFree) && !out.boundaryViolation;
    if (clean) {
      witness = { id: m.id, latSteps: m.latSteps, onsetS: m.onsetS, speed: m.speed.id, brakeStartS: m.brakeStartS };
      break;
    }
    if (!best || out.severityProxy < best.severityProxy) best = { id: m.id, severityProxy: out.severityProxy };
    if (opts.maxManeuvers && tried >= opts.maxManeuvers) break;
  }
  return {
    solvable: witness !== null, witness, tried, library: library.length, leastSevere: best,
    criterion: ego ? "ego" : "strict", method: "open-loop-maneuver-library-rollouts",
  };
}

/**
 * Replays one reference maneuver (a certification witness id such as "+1|firm|t0.3|b0" or a witness object)
 * on a fresh copy of the same scenario and returns its outcome plus a coarse trace. Evaluation-only.
 */
export function replayEmergencyReferenceManeuver(world, maneuver, opts = {}) {
  const sim = SIMS.get(world);
  if (!sim) return null;
  const id = typeof maneuver === "string" ? maneuver : maneuver.id;
  const m = buildManeuverLibrary(sim.plan, { ...opts, onsets: [0, 0.3, 0.4, 0.7, 0.9, 1.2, 1.5, 1.8, 2.5] }).find((c) => c.id === id);
  if (!m) return null;
  const dt = opts.dt ?? 1 / 30;
  const options = { frame: { x: sim.frame.x0, z: sim.frame.z0, heading: sim.frame.h0 } };
  const fresh = instantiateStandaloneWorld(sim.plan, sim.meta, { ...options, humanBehavior: "manual", dt });
  const s2 = SIMS.get(fresh);
  const lane = Math.round(sim.plan.ego.lat / sim.plan.road.laneWidthM + (sim.plan.road.laneCount - 1) / 2);
  const state = { laneCenter: (lane - (sim.plan.road.laneCount - 1) / 2) * sim.plan.road.laneWidthM, v0: sim.plan.ego.speedMps, held: null };
  const trace = [];
  const horizon = Math.min(fresh.horizonS, opts.horizonS ?? 8.5);
  while (s2.timeS < horizon) {
    const cmd = maneuverProgram(s2, m, state);
    stepStandaloneEmergencyScenario(fresh, cmd, dt);
    if (s2.tick % Math.round(0.5 / dt) === 0) {
      const l = localOf(s2.frame, s2.ego);
      trace.push({ tS: Math.round(s2.timeS * 100) / 100, lat: Math.round(l.lat * 100) / 100, speed: Math.round(s2.ego.speed * 100) / 100 });
    }
  }
  return { outcome: computeOutcome(s2), trace, maneuver: id };
}

/**
 * Searches a fixed library of open-loop maneuvers (lane step x onset x speed profile x braking) for one
 * that finishes the episode with zero collisions. A witness proves solvability on the same plant, traffic
 * and conditions; an empty search is evidence (not proof) of unavoidability.
 * `target` is a standalone world or `{ familyId, seed, options }`.
 */
export function certifyEmergencyScenarioSolvability(target, opts = {}) {
  if (target && typeof target === "object" && SIMS.has(target)) {
    const sim = SIMS.get(target);
    const options = { frame: { x: sim.frame.x0, z: sim.frame.z0, heading: sim.frame.h0 } };
    return certifyPlan(sim.plan, sim.meta, options, opts);
  }
  const built = createEmergencyScenarioPlan(target.familyId, target.seed, target.options ?? {});
  return certifyPlan(built.plan, built.meta, target.options ?? {}, opts);
}

const CERTIFIED_PLAN_CACHE = new Map();
const CERTIFIED_PLAN_CACHE_LIMIT = 4096;
const CERTIFICATION_LIBRARY = Object.freeze({ laneSteps: [0, 1, -1], onsets: [0, 0.4, 0.9, 1.5], brakeStarts: [0, 0.7] });

/**
 * Plan builder with empirical labels. Scenarios B and C (and any family with `certifySolvability: true`) are
 * certified by rollout: a witness makes the label solvable; if the design intended "solvable" but no
 * witness exists the plan is re-drawn at easier difficulty (up to 5 redraws); an intended-unavoidable plan
 * keeps its label only if no witness exists. Pass `certifySolvability: false` to skip it (faster, labels
 * then come from the design). Results are cached per (family, seed, options).
 */
function buildCertifiedPlan(idOrFamily, seed, options) {
  const key = resolveEmergencyScenarioKey(idOrFamily);
  const wanted = options.certifySolvability === true
    || (options.certifySolvability === undefined && (key?.shortId === "B" || key?.shortId === "C"));
  if (!wanted || !key) return createEmergencyScenarioPlan(idOrFamily, seed, options);
  const cacheKey = JSON.stringify([
    key.familyId, key.shortId, scenarioSeedKey(seed), options.mirror ?? null, options.egoModel ?? null, options.difficulty ?? null,
    options.roadWidthM ?? null, options.egoSpeedMps ?? null, options.counterfactual ?? null, options.params ?? null, options.density ?? null,
  ]);
  const hit = CERTIFIED_PLAN_CACHE.get(cacheKey);
  if (hit) return hit;
  const searchOpts = options.certifySolvability && typeof options.certifySolvability === "object" ? options.certifySolvability : CERTIFICATION_LIBRARY;
  const baseDifficulty = options.difficulty ?? 0.5;
  let built = null;
  let cert = null;
  let attempts = 0;
  for (let attempt = 0; attempt < 6; attempt++) {
    attempts = attempt + 1;
    const difficulty = Math.max(0, baseDifficulty - 0.15 * Math.max(0, attempt - 1));
    built = createEmergencyScenarioPlan(idOrFamily, seed, { ...options, difficulty, redraw: attempt });
    cert = certifyPlan(built.plan, built.meta, options, searchOpts);
    if (cert.solvable || built.meta.solvableCollisionFree === false) break;
  }
  const solvable = cert.solvable;
  const intendedUnavoidable = built.meta.solvableCollisionFree === false;
  const meta = Object.freeze({
    ...built.meta,
    solvableCollisionFree: solvable,
    unavoidable: !solvable && intendedUnavoidable,
    solvabilityBasis: solvable ? "certified-witness" : intendedUnavoidable ? "no-witness-for-intended-unavoidable" : "no-witness-after-redraws",
    solvabilityCertificate: Object.freeze({ ...cert, attempts }),
    labelByConstruction: built.meta.solvableCollisionFree,
  });
  const result = { plan: built.plan, meta };
  if (CERTIFIED_PLAN_CACHE.size >= CERTIFIED_PLAN_CACHE_LIMIT) CERTIFIED_PLAN_CACHE.clear();
  CERTIFIED_PLAN_CACHE.set(cacheKey, result);
  return result;
}

/* ----------------------------------------------------------------------------------------------
 * Live Metro City staging (event actors added to the existing World; ambient population preserved)
 * -------------------------------------------------------------------------------------------- */

const MIN_STAGING_LENGTH_M = 150;
const LIVE_BEHIND_MIN_M = 36;

function poseCopy(a) {
  return { x: a.x, z: a.z, heading: a.heading, speed: a.speed ?? 0 };
}

function frameFromSite(site) {
  const { axis, dir, along0 } = site;
  const x0 = axis === "z" ? site.fixed : along0;
  const z0 = axis === "z" ? along0 : site.fixed;
  const heading = axis === "z" ? (dir > 0 ? 0 : Math.PI) : dir > 0 ? HALF_PI : -HALF_PI;
  return makeFrame(x0, z0, heading);
}

/**
 * Finds the longest clear stretch of a wide straight Metro avenue: no junction conflict zone and no static
 * (building, prop, parked car) inside the carriageway band. Deterministic for a seed.
 */
export function findEmergencyStagingSite(world, { minWidthM = 14, minLengthM = MIN_STAGING_LENGTH_M, seed = "site" } = {}) {
  const roads = (world.district?.drivingRoads ?? world.drivingRoads ?? []).filter(
    (r) => r && (r.axis === "z" || r.axis === "x") && !r.parkingBay && !r.supportApron && (r.width ?? 0) >= minWidthM,
  );
  const zones = world.district?.conflictZones ?? [];
  const statics = Array.isArray(world.statics) ? world.statics : [];
  const candidates = [];
  for (const r of roads) {
    const half = r.width / 2;
    const blocks = [];
    for (const z of zones) {
      const lo = r.axis === "z" ? z.minX : z.minZ;
      const hi = r.axis === "z" ? z.maxX : z.maxZ;
      if (hi < r.fixed - half - 1 || lo > r.fixed + half + 1) continue;
      blocks.push([(r.axis === "z" ? z.minZ : z.minX) - 3, (r.axis === "z" ? z.maxZ : z.maxX) + 3]);
    }
    for (const st of statics) {
      const reach = Math.hypot(st.length ?? 0, st.width ?? 0) / 2 + half + 1;
      if (Math.abs((r.axis === "z" ? st.x : st.z) - r.fixed) > reach) continue;
      let latMin = Infinity;
      let latMax = -Infinity;
      let aMin = Infinity;
      let aMax = -Infinity;
      for (const c of corners(st, 0, _ca)) {
        const lat = (r.axis === "z" ? c.x : c.z) - r.fixed;
        const al = r.axis === "z" ? c.z : c.x;
        if (lat < latMin) latMin = lat;
        if (lat > latMax) latMax = lat;
        if (al < aMin) aMin = al;
        if (al > aMax) aMax = al;
      }
      if (latMax > -(half + 0.3) && latMin < half + 0.3 && aMax >= r.min && aMin <= r.max) blocks.push([aMin - 1, aMax + 1]);
    }
    blocks.sort((a, b) => a[0] - b[0]);
    let cursor = r.min;
    for (const [lo, hi] of blocks) {
      if (lo > cursor && lo - cursor >= minLengthM) candidates.push({ road: r, from: cursor, to: lo });
      cursor = Math.max(cursor, hi);
    }
    if (r.max - cursor >= minLengthM) candidates.push({ road: r, from: cursor, to: r.max });
  }
  if (!candidates.length) return null;
  candidates.sort((a, b) => b.to - b.from - (a.to - a.from) || (a.road.id < b.road.id ? -1 : 1));
  const best = candidates[0].to - candidates[0].from;
  const near = candidates.filter((c) => c.to - c.from >= best * 0.85);
  const h = hashSeed32(`${seed}:site`);
  const pick = near[h % near.length];
  const length = pick.to - pick.from;
  const behindM = clamp(length * 0.2, LIVE_BEHIND_MIN_M, 60);
  const dir = (h >>> 3) & 1 ? 1 : -1;
  const margin = 4;
  const lo = pick.from + margin;
  const hi = pick.to - margin;
  // Ego starts `behindM` after the stretch entrance in the travel direction.
  const along0 = dir > 0 ? lo + behindM : hi - behindM;
  return {
    road: pick.road, roadId: pick.road.id, axis: pick.road.axis, fixed: pick.road.fixed, widthM: pick.road.width, dir, along0,
    behindM, aheadM: hi - lo - behindM, stretch: [pick.from, pick.to],
  };
}

function relocateAmbientVehicle(world, vehicle, origin, rng, minDistM = 150) {
  const spawns = world.district?.trafficSpawns ?? [];
  const start = Math.floor(rng.next() * Math.max(1, spawns.length));
  for (let n = 0; n < spawns.length; n++) {
    const spawn = spawns[(start + n) % spawns.length];
    if (Math.hypot(spawn.x - origin.x, spawn.z - origin.z) < minDistM) continue;
    const candidate = { ...vehicle, x: spawn.x, z: spawn.z, heading: spawn.heading };
    if (!bodyOnRoad(candidate, world.roads, 0.16)) continue;
    if (world.statics.some((s) => overlaps(candidate, s, 0.25))) continue;
    if (world.actors.some((o) => o !== vehicle && overlaps(candidate, o, 0.45))) continue;
    Object.assign(vehicle, { x: spawn.x, z: spawn.z, heading: spawn.heading, speed: 0, steer: 0, cursor: 0, path: [], wait: 0, reason: "ready", blockedBy: null });
    seedVehicleMotion(vehicle);
    if (typeof world.assignTrafficRoute === "function") world.assignTrafficRoute(vehicle);
    vehicle.previous = poseCopy(vehicle);
    return true;
  }
  return false;
}

function relocateAmbientPedestrian(world, person, origin, rng, minDistM = 120) {
  const pool = world.district?.pedestrianSpawnPool ?? world.district?.pedestrianSpawns ?? [];
  const start = Math.floor(rng.next() * Math.max(1, pool.length));
  for (let n = 0; n < pool.length; n++) {
    const spawn = pool[(start + n) % pool.length];
    if (Math.hypot(spawn.x - origin.x, spawn.z - origin.z) < minDistM) continue;
    const candidate = { ...person, x: spawn.x, z: spawn.z };
    if (pointOnRoad(candidate, world.roads)) continue;
    if (world.statics.some((s) => overlaps(candidate, s, 0.18))) continue;
    if (world.actors.some((o) => o !== person && overlaps(candidate, o, 0.35))) continue;
    const road = world.drivingRoads.find((item) => item.id === spawn.roadId) ?? person.road;
    Object.assign(person, {
      x: spawn.x, z: spawn.z, along: spawn.along ?? person.along, side: spawn.side ?? person.side, roadId: spawn.roadId ?? person.roadId,
      walkwayId: spawn.walkwayId ?? person.walkwayId, heading: spawn.heading ?? person.heading, road, speed: 0, crossing: false,
      pause: 0, wait: 0, target: null, walkRoute: null,
    });
    person.previous = poseCopy(person);
    return true;
  }
  return false;
}

function insidePocket(frame, body, pocket, extraLatM) {
  const l = localOf(frame, body);
  return l.s > pocket.s0 && l.s < pocket.s1 && Math.abs(l.lat) < pocket.halfW + extraLatM;
}

function clearPocket(world, sim, pocket, eventSet) {
  const origin = { x: sim.frame.x0, z: sim.frame.z0 };
  const rng = createScenarioRng(sim.plan.seedKey, "relocate");
  let relocated = 0;
  for (const actor of world.actors) {
    if (actor === world.player || eventSet.has(actor)) continue;
    if (actor.type === "vehicle" && insidePocket(sim.frame, actor, pocket, 9)) {
      if (!relocateAmbientVehicle(world, actor, origin, rng)) return { ok: false, reason: "could-not-relocate-vehicle", relocated };
      relocated++;
    } else if (actor.type === "pedestrian" && insidePocket(sim.frame, actor, pocket, 3)) {
      if (!relocateAmbientPedestrian(world, actor, origin, rng)) return { ok: false, reason: "could-not-relocate-pedestrian", relocated };
      relocated++;
    }
  }
  return { ok: true, relocated };
}

function resolveLiveRequest(options) {
  const id = options.scenarioId ?? options.scenario ?? options.familyId ?? options.family ?? options.id ?? AL_WARRAQ_VARIANT_IDS.RECONSTRUCTION_A;
  return resolveEmergencyScenarioKey(id);
}

let LIVE_RUN_SERIAL = 0;

/**
 * Stages an emergency scenario directly on a wide straight Metro avenue of the live City World.
 * Event vehicles, pedestrians and parked occluders are added to the existing World and tracked privately;
 * ambient traffic and pedestrians inside the pocket are relocated (never deleted) and the City map is
 * untouched. Call `stepEmergencyScenarioActors(world)` after every `world.step()`, and
 * `releaseEmergencyScenarioActors(world, run)` to remove the event again.
 */
export function stageEmergencyScenarioInCity(world, options = {}) {
  if (!world || world.environment !== "metro" || !world.district || !world.player) return { ok: false, reason: "requires-metro-city-world" };
  if (world.pursuit?.phase === "running") return { ok: false, reason: "pursuit-running" };
  const key = resolveLiveRequest(options);
  if (!key) return { ok: false, reason: "unknown-scenario" };
  const prior = SIMS.get(world);
  if (prior?.mode === "live") releaseEmergencyScenarioActors(world, prior.run);
  const baseSeed = scenarioSeedKey(options.seed ?? world.config?.seed ?? "cairo-42");
  const seed = options.attempt !== undefined ? `${baseSeed}#${options.attempt}` : baseSeed;
  const site = findEmergencyStagingSite(world, { minWidthM: options.minRoadWidthM ?? 14, minLengthM: options.minStretchM ?? MIN_STAGING_LENGTH_M, seed });
  if (!site) return { ok: false, reason: "no-clear-wide-avenue" };
  const frame = frameFromSite(site);
  const egoModel = world.player.vehicleModel === KING_LONG_MICROBUS_ID ? "king-long" : "suv";
  const built = buildCertifiedPlan(key.catalogId ?? key.familyId, seed, { ...options, live: true, roadWidthM: site.widthM, egoModel, params: options.params });
  const { plan, meta } = built;

  const savedWorldRng = world.rng?.state;
  const player = world.player;
  const aheadLimit = site.aheadM - 8;
  const behindLimit = site.behindM - 4;
  const inStretch = (s) => s > -behindLimit && s < aheadLimit;
  const surface = surfaceFromConditions(plan.conditions);
  const sim = {
    mode: "live",
    world,
    plan,
    meta,
    frame,
    road: { widthM: plan.road.widthM, halfW: plan.road.widthM / 2, laneCount: plan.road.laneCount, laneWidthM: plan.road.laneWidthM, barriers: true },
    surface,
    rng: createScenarioRng(plan.seedKey, "runtime"),
    entries: [],
    peds: [],
    ego: player,
    egoEntry: { id: player.id, body: player, mass: player.spec?.massKg ?? egoSpecForModel(egoModel).massKg, cls: "ego", role: "ego", kind: "vehicle", preset: null },
    egoYaw: 0,
    timeS: 0,
    tick: 0,
    dt: STEP,
    events: [],
    contacts: new Map(),
    done: false,
    doneReason: null,
    stoppedS: 0,
    collisionStatics: [],
    startTick: world.tick,
    lastTick: world.tick,
    site,
    eventActors: new Set(),
    eventStatics: [],
    counts: { total: world.actors.length, vehicles: world.actors.filter((a) => a.type === "vehicle" && a !== player).length, pedestrians: world.actors.filter((a) => a.type === "pedestrian").length },
    saved: { maxSpeed: player.maxSpeed, spec: player.spec },
    lastObservedImpactCount: player.vehicle?.damage?.impactCount ?? 0,
    aheadLimit,
    horizonS: Number.isFinite(options.horizonS) ? options.horizonS : plan.horizonS,
  };
  sim.egoEntry.id = "player";
  const runId = `run-${++LIVE_RUN_SERIAL}`;
  sim.run = { id: runId, startTick: world.tick, horizonS: sim.horizonS, roadId: site.roadId, sensorConditions: sensorConditionsOf(plan, plan.seedKey) };

  // Event vehicles (neutral ids; physical fields only).
  const eventRng = createScenarioRng(plan.seedKey, "district");
  for (const a of plan.actors) {
    if (!inStretch(a.s)) continue;
    const pos = toWorld(frame, a.s, a.lat);
    const body = makeVehicleBody({ id: a.key, preset: a.preset, x: pos.x, z: pos.z, heading: frame.h0 + a.headingErrRad, speed: a.speedMps, behavior: a.behavior });
    initializeDistrictActor({ environment: world.environment, rng: eventRng }, body);
    if (body.district) body.district.nextLoadingDistanceM = Infinity;
    const preset = SCENARIO_VEHICLE_PRESETS[a.preset];
    const entry = { id: a.key, body, preset, mass: preset.massKg, cls: classOfPreset(preset), isTanker: Boolean(preset.isHazardousTanker), role: meta.roleByKey[a.key], kind: "vehicle" };
    entry.ctrl = makeController(sim, entry, a);
    entry.auth = poseCopy(body);
    entry.auth.steer = 0;
    sim.entries.push(entry);
    sim.eventActors.add(body);
  }
  for (const p of plan.pedestrians) {
    if (!inStretch(p.s)) continue;
    const pos = toWorld(frame, p.s, p.lat);
    const person = createPedestrian({
      id: p.key, kind: PEOPLE[hashSeed32(p.key) % PEOPLE.length], x: pos.x, z: pos.z, heading: frame.h0 + p.headingRad,
      walkSpeed: p.behavior?.walkSpeedMps ?? 1.4, speed: 0, reason: "waiting", motionMode: "ambient",
    });
    initializeDistrictActor({ environment: world.environment, rng: eventRng }, person);
    if (person.district) Object.assign(person.district, { yieldAtCurb: false, holdAtTarget: true, routeConstrained: true, stage: "ready" });
    enableNaturalPedestrian(person);
    person.previous = poseCopy(person);
    const entry = { id: p.key, body: person, mass: 75, cls: "vru", role: meta.roleByKey[p.key], kind: "pedestrian" };
    entry.ctrl = { b: p.behavior ?? { type: "static-vru" }, triggered: false, hit: false, startedAtS: null };
    entry.auth = poseCopy(person);
    sim.peds.push(entry);
    sim.eventActors.add(person);
  }
  for (const st of plan.statics) {
    if (!inStretch(st.s)) continue;
    const pos = toWorld(frame, st.s, st.lat);
    const body = {
      id: st.key, type: "static", kind: st.kind, vehicleKind: st.vehicleKind, x: pos.x, z: pos.z, heading: frame.h0 + st.headingErrRad,
      width: st.widthM, length: st.lengthM, height: st.heightM,
    };
    sim.eventStatics.push(body);
    sim.collisionStatics.push(body);
  }
  if (options.physicalBarriers) {
    for (const seg of barrierSegments({ ...plan, road: { ...plan.road, behindM: behindLimit, aheadM: aheadLimit } }, frame)) {
      sim.eventStatics.push(seg);
    }
  }

  // Clear the pocket of ambient actors first (relocation only), then add the event actors.
  const pocket = { s0: -site.behindM - 14, s1: site.aheadM + 10, halfW: plan.road.widthM / 2 };
  sim.pocket = pocket;
  const cleared = clearPocket(world, sim, pocket, sim.eventActors);
  if (world.rng && savedWorldRng !== undefined) world.rng.state = savedWorldRng;
  if (!cleared.ok) return { ok: false, reason: cleared.reason };
  for (const e of sim.entries) world.actors.push(e.body);
  for (const e of sim.peds) world.actors.push(e.body);
  if (sim.eventStatics.length) {
    world.statics.push(...sim.eventStatics);
    world.staticIndex = new SpatialIndex(world.statics);
  }
  world.actorIndex = new SpatialIndex(world.actors);
  world._queueActorsSourceLen = -1;

  // Ego: pose, speed and (for friction scenarios) a reduced tyre-grip plant.
  const egoPos = toWorld(frame, plan.ego.s, plan.ego.lat);
  Object.assign(player, {
    x: egoPos.x, z: egoPos.z, y: 0, heading: frame.h0 + plan.ego.headingErrRad, speed: plan.ego.speedMps, steer: plan.ego.steerRad,
    chaseSlipRad: 0, gtaSlipMps: 0, arcadeSlip: 0, crashed: false,
    path: [], cursor: 0, wait: 0, reason: "ready", blockedBy: null, supportHeightM: 0, curbSupportId: null,
  });
  delete world.sensorScan;
  player.maxSpeed = Math.max(player.maxSpeed ?? 14.4, plan.ego.speedMps + 3.5);
  if (plan.conditions.gripFactor < 0.999 && player.spec) {
    player.spec = { ...player.spec, tireGripMps2: (player.spec.tireGripMps2 ?? 8) * plan.conditions.gripFactor };
  }
  seedVehicleMotion(player);
  player.previous = { ...(player.previous ?? {}), ...poseCopy(player) };
  if (player.vehicle?.contact) player.vehicle.contact = null;
  sim.human = humanStateFor(plan, player, meta.hazardSign, resolveHumanBehavior(options));
  sim.human.active = sim.human.profile !== "manual";
  world.mode = "manual";
  resetMetrics(sim);
  SIMS.set(world, sim);

  // Initial human intent: the scripted unsafe weave as the held manual input (any later input takes over). With
  // `initialWeaveInput: false` / humanBehavior "manual" the car just keeps cruising straight until the player drives.
  const locals = snapshotLocals(sim);
  const human = scriptedHumanCommand(sim, locals);
  const heldInput = human ?? { targetSpeed: plan.ego.speedMps, steer: 0 };
  if (typeof world.command === "function") world.command({ type: "drive", targetSpeed: heldInput.targetSpeed, steer: heldInput.steer }, false);
  else world.input = { targetSpeed: heldInput.targetSpeed, steer: heldInput.steer };
  sim.lastInput = world.input;
  updateMetrics(sim, snapshotLocals(sim), STEP);
  const variant = resolveAlWarraqVariant(key.catalogId);
  const descriptor = EMERGENCY_SURVIVE_SCENARIO_CATALOG.find((e) => e.id === key.catalogId) ?? null;
  return {
    ok: true,
    run: sim.run,
    roadId: site.roadId,
    axis: site.axis,
    direction: site.dir,
    roadWidthM: site.widthM,
    laneCount: plan.road.laneCount,
    stretchM: { behind: site.behindM, ahead: site.aheadM },
    relocatedAmbient: cleared.relocated,
    eventVehicles: sim.entries.length,
    eventPedestrians: sim.peds.length,
    horizonS: sim.horizonS,
    initialWeaveInput: human ? { steer: human.steer, targetSpeed: human.targetSpeed } : null,
    sensorConditions: sim.run.sensorConditions,
    title: descriptor?.title ?? null,
    titleAr: descriptor?.titleAr ?? null,
    disclaimer: variant ? AL_WARRAQ_SAFETY_RESEARCH_NOTICE : null,
    barriers: { physical: Boolean(options.physicalBarriers), halfWidthM: plan.road.widthM / 2, frame: { x: frame.x0, z: frame.z0, heading: frame.h0 }, lengthM: [-behindLimit, aheadLimit] },
  };
}

function snapshotAuthority(sim) {
  for (const e of sim.entries) {
    e.auth = { x: e.body.x, z: e.body.z, heading: e.body.heading, speed: e.body.speed, steer: e.body.steer ?? 0 };
  }
  for (const e of sim.peds) e.auth = { x: e.body.x, z: e.body.z, heading: e.body.heading, speed: e.body.speed, steer: 0 };
}

function restoreAuthority(sim) {
  for (const e of sim.entries) {
    const b = e.body;
    const a = e.auth;
    b.x = a.x; b.z = a.z; b.heading = a.heading; b.speed = a.speed; b.steer = a.steer;
    b.vx = Math.sin(a.heading) * a.speed;
    b.vz = Math.cos(a.heading) * a.speed;
  }
  for (const e of sim.peds) {
    const b = e.body;
    const a = e.auth;
    b.x = a.x; b.z = a.z; b.heading = a.heading; b.speed = a.speed;
    b.vx = Math.sin(a.heading) * a.speed;
    b.vz = Math.cos(a.heading) * a.speed;
  }
}

function guardAmbientTraffic(sim) {
  const { world, pocket, frame } = sim;
  const ego = sim.ego;
  const origin = { x: frame.x0, z: frame.z0 };
  sim.guardRng ??= createScenarioRng(sim.plan.seedKey, "guard");
  for (const actor of world.actors) {
    if (actor === ego || actor.type !== "vehicle" || sim.eventActors.has(actor)) continue;
    if (!insidePocket(frame, actor, pocket, 9)) continue;
    if (Math.hypot(actor.x - ego.x, actor.z - ego.z) < 60) continue;
    relocateAmbientVehicle(world, actor, origin, sim.guardRng);
  }
}

function liveSubstep(sim) {
  if (sim.done) return;
  const { world } = sim;
  const dt = STEP;
  restoreAuthority(sim);
  const locals = snapshotLocals(sim);
  if (sim.human.active) {
    if (world.input === sim.lastInput) {
      const cmd = scriptedHumanCommand(sim, locals);
      if (cmd) {
        if (typeof world.command === "function") world.command({ type: "drive", targetSpeed: cmd.targetSpeed, steer: cmd.steer }, false);
        else world.input = { targetSpeed: cmd.targetSpeed, steer: cmd.steer };
        sim.lastInput = world.input;
      }
    } else {
      sim.human.active = false;
    }
  }
  for (const e of sim.entries) advanceNpc(sim, e, dt, locals);
  for (const p of sim.peds) advancePedestrian(sim, p, dt, locals);
  resolveCollisions(sim);
  const wc = world.player?.vehicle?.contact ?? null;
  const wcDetail = getNativeContactDetail(wc);
  const wcClosing = wcDetail?.closingSpeedMps ?? wc?.closingSpeedMps;
  const hasNativeContact = Boolean(wc && wc.hitId && (wcClosing === undefined || wcClosing > 0.04));
  const curImpacts = world.player?.vehicle?.damage?.impactCount ?? 0;
  const lastImp = world.player?.vehicle?.damage?.lastImpact ?? null;
  if (curImpacts > (sim.lastObservedImpactCount ?? 0) || hasNativeContact) {
    const hitId = String(wc?.hitId ?? lastImp?.hitId ?? `native-impact-${curImpacts}`);
    const key = pairKey("player", hitId);
    const latch = sim.contacts.get(key);
    const isNew = !latch || sim.timeS - latch.lastT > CONTACT_LATCH_S;
    const recentEgoEvent = sim.events.some((ev) => ev.egoInvolved && sim.timeS - ev.tS <= 0.12);
    if (isNew && !recentEgoEvent) {
      sim.contacts.set(key, { lastT: sim.timeS });
      const closing = Math.max(0.05, wcClosing ?? lastImp?.closingSpeedMps ?? 0.25);
      const rawType = wcDetail?.hitType ?? wc?.hitType ?? lastImp?.hitType ?? "static";
      const hitKind = rawType === "vehicle" ? "vehicle" : "static";
      const norm = wcDetail?.normal ?? wc?.normal ?? null;
      pushEvent(sim, {
        tick: sim.tick,
        tS: sim.timeS,
        kind: hitKind,
        ids: ["player", hitId],
        egoInvolved: true,
        classes: ["ego", hitKind === "vehicle" ? "passenger" : "static"],
        tankerInvolved: false,
        closingSpeedMps: closing,
        deltaVMps: [closing, 0],
        deltaVEgoMps: closing,
        energyJ: 0.5 * (sim.egoEntry.mass ?? 1950) * closing * closing,
        side: norm ? egoSideOf(sim.ego, norm.x, norm.z, true) : "front",
        point: { x: sim.ego.x, z: sim.ego.z },
      });
    }
    sim.lastObservedImpactCount = curImpacts;
  }
  snapshotAuthority(sim);
  updateMetrics(sim, snapshotLocals(sim), dt);
  sim.tick++;
  sim.timeS += dt;
  const egoLocal = localOf(sim.frame, sim.ego);
  sim.stoppedS = Math.abs(sim.ego.speed) < 0.15 ? sim.stoppedS + dt : 0;
  if (!sim.done) {
    if (sim.timeS >= sim.horizonS) { sim.done = true; sim.doneReason = "horizon"; }
    else if (egoLocal.s > sim.aheadLimit) { sim.done = true; sim.doneReason = "stretch-end"; }
    else if (sim.stoppedS >= 1.2 && sim.timeS > 2) { sim.done = true; sim.doneReason = "ego-stopped"; }
    if (sim.done) for (const e of sim.entries) if (e.ctrl.b.type !== "static") e.ctrl.crashed = true;
  }
}

/**
 * Advances the scenario's event actors after each `world.step()`: restores their authoritative poses (the
 * World's own traffic AI never owns them), runs the shared controllers (rear-follower reaction, cut-ins,
 * tanker stability, pedestrian emergence), resolves their contacts, records ego events and guards the pocket
 * against ambient traffic wandering in. Idempotent per world tick; safe to call without a staged run.
 */
export function notifyEmergencyDriverAlerted(world) {
  const sim = SIMS.get(world);
  if (!sim || !sim.human || sim.human.profile !== "unsafe-weave") return false;
  const me = localOf(sim.frame, sim.ego);
  sim.human.profile = "attentive";
  sim.human.holdLat = me.lat;
  return true;
}

export function stepEmergencyScenarioActors(world) {
  const sim = SIMS.get(world);
  if (!sim || sim.mode !== "live") return null;
  const pending = world.tick - sim.lastTick;
  if (pending > 0) {
    const steps = Math.min(pending, 8);
    for (let k = 0; k < steps; k++) liveSubstep(sim);
    sim.lastTick = world.tick;
    if (sim.tick % 20 === 0) guardAmbientTraffic(sim);
  }
  return { tick: sim.tick, timeS: sim.timeS, done: sim.done, doneReason: sim.doneReason, events: sim.events.length };
}

/* ----------------------------------------------------------------------------------------------
 * Public sensor conditions (what the perception stack is told about range, dropout and noise)
 * -------------------------------------------------------------------------------------------- */

const unitHash = (a, b, c) => (hashSeed32(`${a}:${b}:${c}`) >>> 0) / 4294967296;

/**
 * Deterministic degradation of one range reading under the scenario's public sensor conditions:
 * readings beyond `maxSensorRangeM` are lost, each ray drops out for whole `dropoutBurstS` bursts with
 * probability `dropoutProbability`, surviving readings get ~N(0, rangeNoiseSigmaM) noise. Pure.
 */
export function degradeEmergencyRangeReading(rangeM, rayIndex, tick, conditions, dt = STEP) {
  if (!conditions || !Number.isFinite(rangeM)) return { rangeM, dropped: false, clipped: false };
  if (rangeM > conditions.maxSensorRangeM) return { rangeM: Infinity, dropped: false, clipped: true };
  const burst = Math.floor((tick * dt) / Math.max(0.05, conditions.dropoutBurstS || 0.25));
  if (conditions.dropoutProbability > 0 && unitHash(conditions.noiseSeed, rayIndex, burst) < conditions.dropoutProbability) {
    return { rangeM: Infinity, dropped: true, clipped: false };
  }
  let noise = 0;
  if (conditions.rangeNoiseSigmaM > 0) {
    const n = unitHash(conditions.noiseSeed, `n${rayIndex}`, tick) + unitHash(conditions.noiseSeed, `m${rayIndex}`, tick)
      + unitHash(conditions.noiseSeed, `o${rayIndex}`, tick) + unitHash(conditions.noiseSeed, `p${rayIndex}`, tick);
    noise = ((n - 2) / Math.sqrt(4 / 12)) * conditions.rangeNoiseSigmaM;
  }
  return { rangeM: Math.max(0, rangeM + noise), dropped: false, clipped: false };
}

/** Array form of degradeEmergencyRangeReading (does not mutate its input). */
export function applyEmergencySensorConditions(rangesM, conditions, tick, dt = STEP) {
  return Array.from(rangesM, (r, i) => degradeEmergencyRangeReading(r, i, tick, conditions, dt).rangeM);
}

export function getEmergencyScenarioSensorConditions(world) {
  const sim = SIMS.get(world);
  if (!sim) return null;
  return sim.mode === "live" ? sim.run.sensorConditions : world.sensorConditions;
}

/**
 * Public lane map of the staged carriageway (what lane detection and a map give any driver): heading of the
 * road axis, a point on its centre line, width, lane count/width and whether barriers bound both sides.
 * Carries no scenario identity and no hazard side.
 */
export function getEmergencyRoadModel(world) {
  const sim = SIMS.get(world);
  if (!sim) return null;
  const { frame, road } = sim;
  return {
    headingRad: frame.h0,
    originX: frame.x0,
    originZ: frame.z0,
    widthM: road.widthM,
    halfWidthM: road.halfW,
    laneCount: road.laneCount,
    laneWidthM: road.laneWidthM,
    barriers: road.barriers !== false,
  };
}

export function getActiveEmergencyScenarioRun(world) {
  const sim = SIMS.get(world);
  return sim?.mode === "live" ? sim.run : null;
}

export function isEmergencyEventActor(world, actor) {
  const sim = SIMS.get(world);
  return Boolean(sim?.mode === "live" && sim.eventActors.has(actor));
}

/**
 * Removes the event's own actors / statics (identity-tracked), restores the ego plant and forgets the run.
 * Ambient traffic and pedestrians are untouched: their counts equal the pre-stage counts.
 */
export function releaseEmergencyScenarioActors(world, run) {
  const sim = SIMS.get(world);
  if (!sim || sim.mode !== "live") return null;
  if (run && sim.run !== run && run?.id !== sim.run.id) return null;
  let removedActors = 0;
  for (let i = world.actors.length - 1; i >= 0; i--) {
    if (sim.eventActors.has(world.actors[i])) {
      world.actors.splice(i, 1);
      removedActors++;
    }
  }
  let removedStatics = 0;
  if (sim.eventStatics.length) {
    const set = new Set(sim.eventStatics);
    for (let i = world.statics.length - 1; i >= 0; i--) {
      if (set.has(world.statics[i])) {
        world.statics.splice(i, 1);
        removedStatics++;
      }
    }
    world.staticIndex = new SpatialIndex(world.statics);
  }
  world.actorIndex = new SpatialIndex(world.actors);
  world._queueActorsSourceLen = -1;
  const player = world.player;
  player.maxSpeed = sim.saved.maxSpeed;
  player.spec = sim.saved.spec;
  if (sim.human.active && world.input === sim.lastInput) world.input = { ...world.input, steer: 0 };
  const vehicles = world.actors.filter((a) => a.type === "vehicle" && a !== player).length;
  const pedestrians = world.actors.filter((a) => a.type === "pedestrian").length;
  const result = {
    removedActors,
    removedStatics,
    ambientVehicles: vehicles,
    ambientPedestrians: pedestrians,
    totalActors: world.actors.length,
    preservedAmbient: vehicles === sim.counts.vehicles && pedestrians === sim.counts.pedestrians && world.actors.length === sim.counts.total,
    before: sim.counts,
  };
  SIMS.delete(world);
  return result;
}
