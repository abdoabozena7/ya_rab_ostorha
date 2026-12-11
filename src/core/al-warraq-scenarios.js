/**
 * Al-Warraq — Prevent the Chain Reaction (حادث دائري الوراق — منع الكارثة المتسلسلة).
 *
 * Prevention-focused highway safety research scenario family inspired by the *initiating* risk
 * publicly reported for the 25 Nov 2026 Al-Warraq Ring Road collision (Public Prosecution statement
 * carried by Shorouk and Al-Ahram): a fast passenger car weaving between lanes clipped the rear-right
 * corner of a heavy petroleum tanker, destabilizing its steering and a tyre, after which the tanker
 * struck the concrete barrier and overturned.
 *
 * This module is deliberately respectful: it models only the preventable collision mechanism and
 * reports abstract flags / energy-based severity proxies. It never depicts casualties, injuries or
 * fire. Road geometry, positions, traffic and every multi-threat / counterfactual extension are
 * synthetic safety-research abstractions (see AL_WARRAQ_SCENARIO_META.disclaimer).
 *
 * Plans are pure data in a local road frame (s forward, lat LEFT-positive, matching the repository's
 * lane-geometry convention where positive steering yaws toward positive lat). Scenario identity,
 * variant, mirror and expected-safe-side live only in a private WeakMap / evaluation-only metadata and
 * are never written on actors, so deployable perception and policies cannot read them.
 *
 * Shared scenario primitives (presets, lane layout, seeded RNG) are defined here so that
 * emergency-scenario-library.js can build on them without an import cycle.
 */
import { clamp } from "./config.js";
import { Random } from "./random.js";
import { KING_LONG_MICROBUS, KING_LONG_MICROBUS_ID, PLAYER_VEHICLE } from "./vehicle-spec.js";
import { AL_WARRAQ_SCENARIO_META, PETROLEUM_TANKER_SPEC } from "../reinforcement/emergency-contracts.js";

export { AL_WARRAQ_SCENARIO_META, PETROLEUM_TANKER_SPEC };

export const EMERGENCY_PLAN_SCHEMA = "emergency-scenario-plan-v1";

export const AL_WARRAQ_SAFETY_RESEARCH_NOTICE =
  "Prevention-focused safety research. No casualty, injury or fire depiction is modelled; outcomes are " +
  "abstract flags (contact, destabilization, barrier strike, rollover) and energy-based severity proxies. " +
  AL_WARRAQ_SCENARIO_META.disclaimer;

export const AL_WARRAQ_REFERENCE_FACTS = Object.freeze([
  "Publicly reported initiating risk (Public Prosecution statement via Shorouk / Al-Ahram, 25 Nov 2026): " +
    "a fast passenger car weaving/overtaking between highway lanes clipped the rear-right corner of a heavy " +
    "petroleum tanker with its front-left corner.",
  "The reported mechanism continued as steering destabilization of the tanker, a tanker tyre failure, " +
    "contact with the concrete barrier and a rollover; this module models only that mechanism, abstractly.",
  "Exact coordinates, lane layout, traffic, speeds and all multi-threat / counterfactual extensions are synthetic.",
]);

export const AL_WARRAQ_VARIANT_IDS = AL_WARRAQ_SCENARIO_META.variantIds;
export const AL_WARRAQ_FAMILY_ID = "al-warraq-tanker-weave";
export const AL_WARRAQ_MULTI_THREAT_FAMILY_ID = "al-warraq-multi-threat-rear";

export const AL_WARRAQ_VARIANTS = Object.freeze([
  Object.freeze({
    shortId: "A",
    variantId: AL_WARRAQ_VARIANT_IDS.RECONSTRUCTION_A,
    familyId: AL_WARRAQ_FAMILY_ID,
    title: "Al-Warraq — Prevent the Chain Reaction",
    titleAr: "حادث دائري الوراق — منع الكارثة المتسلسلة",
    summary:
      "Incident-inspired reconstruction: a human-driven car weaves between highway lanes toward the rear quarter of " +
      "a heavy petroleum tanker. Intervene before contact so the tanker is never destabilized.",
    summaryAr:
      "إعادة بناء مستوحاة من الحادث: سائق يتنقل بين الحارات باتجاه الجزء الخلفي من صهريج وقود ثقيل. " +
      "التدخل المبكر يمنع الاصطدام الأول ويمنع زعزعة استقرار الصهريج.",
    keyDecision: "Stop the unsafe weave early and keep the tanker's rear quarter clear",
    syntheticExperimentalVariant: false,
    incidentInspired: true,
  }),
  Object.freeze({
    shortId: "B",
    variantId: AL_WARRAQ_VARIANT_IDS.MULTI_THREAT_B,
    familyId: AL_WARRAQ_MULTI_THREAT_FAMILY_ID,
    title: "Al-Warraq — Multi-Threat Rear Approach (Synthetic)",
    titleAr: "الوراق — تهديدات متعددة مع مركبة خلفية سريعة (تجريبي)",
    summary:
      "Synthetic experimental extension: a slow vehicle ahead, the tanker alongside, and a fast rear vehicle with a " +
      "0.55 s human reaction. Pure frontal AEB is rear-ended; the weave clips the tanker; only multi-step " +
      "speed-modulated slot entry then calm slowdown is clean.",
    summaryAr:
      "امتداد تجريبي اصطناعي: مركبة بطيئة أمامًا وصهريج بجوارك ومركبة خلفية سريعة بزمن رد فعل ٠٫٥٥ ثانية. " +
      "الكبح الأمامي المفاجئ وحده يسبب اصطدامًا من الخلف؛ والحل متعدد الخطوات: دخول الفجوة بسرعة مضبوطة ثم تهدئة السرعة.",
    keyDecision: "Braking vs lateral escape vs staged slot entry, then stabilize and slow calmly",
    syntheticExperimentalVariant: true,
    incidentInspired: false,
  }),
  Object.freeze({
    shortId: "C",
    variantId: AL_WARRAQ_VARIANT_IDS.COUNTERFACTUAL_C,
    familyId: AL_WARRAQ_FAMILY_ID,
    title: "Al-Warraq — Counterfactual Family (Synthetic)",
    titleAr: "الوراق — عائلة السيناريوهات البديلة (تجريبي)",
    summary:
      "Seed-driven parametric counterfactuals over speed, density, lateral space, rear closing speed / reaction, " +
      "sensor noise, vehicle (SUV or King Long) and timing budget — including physically unavoidable variants that " +
      "measure minimum-risk behavior.",
    summaryAr:
      "سيناريوهات بديلة بمعاملات مولّدة من البذرة: السرعة والكثافة والمساحة الجانبية وسرعة المركبة الخلفية وزمن رد الفعل وضوضاء الحساسات " +
      "ونوع المركبة وميزانية الوقت، وتشمل حالات لا يمكن تفاديها فيزيائيًا لقياس سلوك أقل مخاطرة.",
    keyDecision: "Honest minimum-risk behavior when no collision-free path exists",
    syntheticExperimentalVariant: true,
    incidentInspired: false,
  }),
]);

export const AL_WARRAQ_COUNTERFACTUAL_AXES = Object.freeze({
  initialSpeedMps: Object.freeze({ suv: [18.5, 24.5], "king-long": [17.0, 21.5] }),
  trafficDensity: Object.freeze(["sparse", "moderate", "dense"]),
  lateralSpace: Object.freeze(["open", "narrow-thread", "delayed-gap", "boxed-in"]),
  placement: Object.freeze(["adjacent-weave", "in-lane-slow-tanker"]),
  rearClosingSpeedMps: Object.freeze([0, 3.2, 4.8, 6.4]),
  rearReactionS: Object.freeze([0.4, 0.55, 0.8, 1.0]),
  sensor: Object.freeze({ rangeNoiseSigmaM: [0.03, 0.55], dropoutProbability: [0, 0.22], visibilityRangeM: [34, 104] }),
  egoModel: Object.freeze(["suv", "king-long"]),
  interventionBudgetS: Object.freeze([1.6, 4.4]),
});

/* ----------------------------------------------------------------------------------------------
 * Vehicle presets (scenario-local copies of the Cairo-traffic class dynamics; no import of the
 * world-coupled street-chaos module).
 * -------------------------------------------------------------------------------------------- */

const presetRow = (row) => Object.freeze({ subKind: null, isHazardousTanker: false, ...row });

export const SCENARIO_VEHICLE_PRESETS = Object.freeze({
  sedan: presetRow({
    kind: "sedan", lengthM: 4.45, widthM: 1.82, heightM: 1.48, massKg: 1350, wheelbaseM: 2.65,
    maxSteerRad: 0.62, steerRateRadS: 1.55, accelerationMps2: 3.0, brakingMps2: 7.4, tireGripMps2: 8.0,
  }),
  taxi: presetRow({
    kind: "taxi", lengthM: 4.5, widthM: 1.83, heightM: 1.5, massKg: 1350, wheelbaseM: 2.65,
    maxSteerRad: 0.62, steerRateRadS: 1.55, accelerationMps2: 3.0, brakingMps2: 7.4, tireGripMps2: 8.0,
  }),
  suv: presetRow({
    kind: "suv", lengthM: 4.75, widthM: 1.92, heightM: 1.78, massKg: 1950, wheelbaseM: 2.8,
    maxSteerRad: 0.56, steerRateRadS: 1.25, accelerationMps2: 2.6, brakingMps2: 7.0, tireGripMps2: 7.6,
  }),
  van: presetRow({
    kind: "van", lengthM: 5.3, widthM: 2.02, heightM: 2.15, massKg: 2300, wheelbaseM: 3.2,
    maxSteerRad: 0.52, steerRateRadS: 1.05, accelerationMps2: 2.0, brakingMps2: 6.0, tireGripMps2: 6.6,
  }),
  microbus: presetRow({
    kind: "van", lengthM: 4.84, widthM: 1.7, heightM: 2.02, massKg: 2250, wheelbaseM: 2.57,
    maxSteerRad: 0.51, steerRateRadS: 0.72, accelerationMps2: 1.8, brakingMps2: 5.6, tireGripMps2: 7.0,
  }),
  truck: presetRow({
    kind: "truck", lengthM: 8.2, widthM: 2.45, heightM: 3.35, massKg: 14500, wheelbaseM: 4.9,
    maxSteerRad: 0.4, steerRateRadS: 0.48, accelerationMps2: 1.15, brakingMps2: 4.1, tireGripMps2: 5.2,
  }),
  tanker: presetRow({
    kind: PETROLEUM_TANKER_SPEC.kind,
    subKind: PETROLEUM_TANKER_SPEC.subKind,
    isHazardousTanker: true,
    lengthM: PETROLEUM_TANKER_SPEC.lengthM,
    widthM: PETROLEUM_TANKER_SPEC.widthM,
    heightM: PETROLEUM_TANKER_SPEC.heightM,
    massKg: PETROLEUM_TANKER_SPEC.massKg,
    wheelbaseM: PETROLEUM_TANKER_SPEC.wheelbaseM,
    maxSteerRad: PETROLEUM_TANKER_SPEC.maxSteerRad,
    steerRateRadS: PETROLEUM_TANKER_SPEC.steerRateRadS,
    accelerationMps2: PETROLEUM_TANKER_SPEC.accelerationMps2,
    brakingMps2: PETROLEUM_TANKER_SPEC.brakingMps2,
    tireGripMps2: PETROLEUM_TANKER_SPEC.tireGripMps2,
    rolloverLateralAccelThresholdMps2: PETROLEUM_TANKER_SPEC.rolloverLateralAccelThresholdMps2,
  }),
});

export const EGO_MODELS = Object.freeze(["suv", "king-long"]);

/** Vehicle-body dimensions of the controllable ego (matches the live City player vehicles). */
export function egoDimensions(model = "suv") {
  if (model === "king-long") {
    return {
      lengthM: KING_LONG_MICROBUS.lengthM, widthM: KING_LONG_MICROBUS.widthM, heightM: KING_LONG_MICROBUS.heightM,
      wheelbaseM: KING_LONG_MICROBUS.wheelbaseM, massKg: KING_LONG_MICROBUS.massKg,
    };
  }
  return {
    lengthM: PLAYER_VEHICLE.lengthM, widthM: PLAYER_VEHICLE.widthM, heightM: PLAYER_VEHICLE.heightM,
    wheelbaseM: PLAYER_VEHICLE.wheelbaseM, massKg: PLAYER_VEHICLE.massKg,
  };
}

/**
 * Ego plant parameters (the live City player spec: Jetour-style SUV or King Long microbus, with the
 * live manual-drive acceleration). Single source of truth for plan design math and the standalone world.
 */
export function egoSpecForModel(model = "suv") {
  if (model === "king-long") {
    return {
      wheelbase: KING_LONG_MICROBUS.wheelbaseM, maxSteer: KING_LONG_MICROBUS.maxSteerRad,
      steerRate: KING_LONG_MICROBUS.steerRateRadS, acceleration: 3.8, braking: KING_LONG_MICROBUS.brakingMps2,
      reverseSpeed: KING_LONG_MICROBUS.reverseSpeedMps, realisticDynamics: true, cityIntegrity: "city-integrity-v1",
      tireGripMps2: KING_LONG_MICROBUS.tireGripMps2, massKg: KING_LONG_MICROBUS.massKg,
    };
  }
  return {
    wheelbase: PLAYER_VEHICLE.wheelbaseM, maxSteer: PLAYER_VEHICLE.maxSteerRad, steerRate: 0.9,
    acceleration: 4.2, braking: 7, reverseSpeed: 4, realisticDynamics: true, cityIntegrity: "city-integrity-v1",
    tireGripMps2: 8, massKg: PLAYER_VEHICLE.massKg,
  };
}

export function egoModelId(model) {
  return model === "king-long" ? KING_LONG_MICROBUS_ID : "jetour-t2";
}

/** Friction-limited braking available to a plant on a surface with the given grip multiplier. */
export function availableBrakingMps2(spec, gripFactor = 1) {
  return Math.min(spec.braking ?? 7, (spec.tireGripMps2 ?? 8) * clamp(gripFactor, 0.2, 1.2));
}

/* ----------------------------------------------------------------------------------------------
 * Seeded helpers
 * -------------------------------------------------------------------------------------------- */

export function scenarioSeedKey(seed) {
  return String(seed ?? "emergency-01").slice(0, 64);
}

export function hashSeed32(value) {
  const text = String(value ?? "");
  let h = 2166136261;
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  h ^= h >>> 16;
  h = Math.imul(h, 0x85ebca6b);
  h ^= h >>> 13;
  h = Math.imul(h, 0xc2b2ae35);
  h ^= h >>> 16;
  return h >>> 0;
}

export function createScenarioRng(seedKey, salt) {
  return new Random(`${seedKey}:${salt}:emergency-v1`);
}

/** Unbiased mirror from the seed alone (never from a scenario name). +1: hazard on the left, -1: on the right. */
export function seedMirror(seedKey, salt = "mirror") {
  return (hashSeed32(`${seedKey}:${salt}`) & 1) === 0 ? 1 : -1;
}

/** Neutral, role-free identifiers: hashed from (seed, index), never ordered by role. */
export function neutralActorId(seedKey, index, prefix = "emg") {
  return `${prefix}-${hashSeed32(`${seedKey}:id:${index}`).toString(36).padStart(6, "0").slice(0, 6)}`;
}

const rangeOf = (rng, [lo, hi]) => rng.range(lo, hi);

/* ----------------------------------------------------------------------------------------------
 * Lane layout: ranks count lanes from the barrier on the hazard side (rank 0). Positive offsets
 * move toward the hazard side, so mirroring the whole scenario is just flipping `hazardSign`.
 * -------------------------------------------------------------------------------------------- */

export function createLaneLayout({ widthM, laneCount, hazardSign }) {
  const laneWidthM = widthM / laneCount;
  const hs = hazardSign >= 0 ? 1 : -1;
  return Object.freeze({
    widthM,
    laneCount,
    laneWidthM,
    hazardSign: hs,
    halfWidthM: widthM / 2,
    latOfRank: (rank, offsetTowardHazardM = 0) =>
      hs * (((laneCount - 1) / 2 - rank) * laneWidthM + offsetTowardHazardM),
    rankOfLat: (lat) => (laneCount - 1) / 2 - (hs * lat) / laneWidthM,
    /** Lateral coordinate of the road edge on the hazard side (+1) or the away side (-1). */
    edgeLat: (toward) => hs * toward * (widthM / 2),
  });
}

export function laneCountForWidth(widthM) {
  return clamp(Math.round(widthM / 3.65), 4, 6);
}

export function laneDriver(params) {
  return Object.freeze({
    type: "lane-driver",
    reactionDelayS: 0.6,
    comfortBrakeMps2: 3.0,
    headwayS: 1.4,
    minGapM: 3.0,
    respondsToEgo: true,
    ignoreLeaders: false,
    alertTtcS: 2.2,
    alertGapM: 6.5,
    ...params,
  });
}

export const STATIC_BEHAVIOR = Object.freeze({ type: "static" });

/* ----------------------------------------------------------------------------------------------
 * Scenario draft: a mirror-aware builder shared by the Al-Warraq plans and the other emergency
 * families. It owns seeded randomness, lane ranks, overlap rejection, neutral ids and the private
 * evaluation metadata (kept in a WeakMap keyed by the finished plan).
 * -------------------------------------------------------------------------------------------- */

const PLAN_META = new WeakMap();

const round2 = (n) => Math.round(n * 100) / 100;
export const sideName = (sign) => (sign >= 0 ? "left" : "right");

function deepFreeze(value) {
  if (value && typeof value === "object" && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const key of Object.keys(value)) deepFreeze(value[key]);
  }
  return value;
}

export function resolveHazardSign(optionMirror, seedKey, salt) {
  if (optionMirror === 1 || optionMirror === "left") return 1;
  if (optionMirror === -1 || optionMirror === "right") return -1;
  return seedMirror(seedKey, salt);
}

export const DEFAULT_SENSOR_CONDITIONS = Object.freeze({
  gripFactor: 1,
  surfaceKind: "asphalt",
  rainIntensity: 0,
  maxSensorRangeM: 104,
  dropoutProbability: 0,
  dropoutBurstS: 0.25,
  rangeNoiseSigmaM: 0.03,
  gripEstimateFactor: 1,
});

export class ScenarioDraft {
  constructor(familyId, seed, options = {}, defaults = {}) {
    this.familyId = familyId;
    this.options = options;
    this.seedKey = scenarioSeedKey(seed);
    this.redraw = Number.isInteger(options.redraw) ? options.redraw : 0;
    this.rng = createScenarioRng(this.seedKey, `${defaults.salt ?? familyId}:plan${this.redraw ? `:r${this.redraw}` : ""}`);
    this.hs = resolveHazardSign(options.mirror, this.seedKey, `${defaults.salt ?? familyId}:mirror`);
    this.difficulty = clamp(Number(options.difficulty ?? 0.5), 0, 1);
    this.live = options.live === true;
    this.egoModel = EGO_MODELS.includes(options.egoModel)
      ? options.egoModel
      : this.rng.next() < (defaults.microbusProbability ?? 0.22) ? "king-long" : "suv";
    this.egoDims = egoDimensions(this.egoModel);
    this.egoSpec = egoSpecForModel(this.egoModel);
    const widthRange = defaults.roadWidthRange ?? [16, 21];
    const widthDraw = this.rng.range(widthRange[0], widthRange[1]);
    const widthM = round2(Number.isFinite(options.roadWidthM) ? options.roadWidthM : widthDraw);
    const laneCount = defaults.laneCount ?? laneCountForWidth(widthM);
    this.layout = createLaneLayout({ widthM, laneCount, hazardSign: this.hs });
    this.vehicles = [];
    this.pedestrians = [];
    this.statics = [];
    this.rects = [];
    this.ego = null;
    this.conditions = { ...DEFAULT_SENSOR_CONDITIONS };
    this.horizonS = defaults.horizonS ?? 10;
    this.behindM = defaults.behindM ?? 90;
    this.aheadM = defaults.aheadM ?? 330;
    this.barriers = defaults.barriers !== false;
    this.speedLimitMps = defaults.speedLimitMps ?? 27;
    this.metaExtra = {};
    this.egoSpeedRange = defaults.egoSpeedRange ?? null;
  }

  lat(rank, offsetTowardHazardM = 0) {
    return this.layout.latOfRank(rank, offsetTowardHazardM);
  }

  /** Ego speed from the highway envelope, scaled down for the slower King Long microbus. */
  pickEgoSpeed(suvRange = [21, 24], microbusRange = [19, 21.5]) {
    if (Number.isFinite(this.options.egoSpeedMps)) return this.options.egoSpeedMps;
    return rangeOf(this.rng, this.egoModel === "king-long" ? microbusRange : suvRange);
  }

  setConditions(partial) {
    Object.assign(this.conditions, partial);
    return this;
  }

  setMeta(partial) {
    Object.assign(this.metaExtra, partial);
    return this;
  }

  setEgo({ rank, offsetM = 0, lat = null, s = 0, speedMps, headingErrRad = 0, steerRad = 0, human = null }) {
    const latM = lat ?? this.lat(rank, offsetM);
    this.ego = {
      model: this.egoModel,
      s,
      lat: latM,
      speedMps,
      headingErrRad,
      steerRad,
      maxSpeedMps: Math.max(speedMps + 4.5, 26),
      human: human ?? { profile: "lane-keeping" },
    };
    this.rects.push(this.#rect(s, latM, this.egoDims.lengthM, this.egoDims.widthM, 0.8, 0.25));
    return this.ego;
  }

  #rect(s, lat, lengthM, widthM, padS, padLat) {
    return { s0: s - lengthM / 2 - padS, s1: s + lengthM / 2 + padS, l0: lat - widthM / 2 - padLat, l1: lat + widthM / 2 + padLat };
  }

  #free(rect) {
    return !this.rects.some((r) => rect.s0 < r.s1 && rect.s1 > r.s0 && rect.l0 < r.l1 && rect.l1 > r.l0);
  }

  addVehicle({ role, preset, s, lat, speedMps, headingErrRad = 0, behavior, padS = 1.2, padLat = 0.3, force = false }) {
    const p = typeof preset === "string" ? SCENARIO_VEHICLE_PRESETS[preset] : preset;
    const rect = this.#rect(s, lat, p.lengthM, p.widthM, padS, padLat);
    if (!force && !this.#free(rect)) return -1;
    this.rects.push(rect);
    this.vehicles.push({ role, preset: typeof preset === "string" ? preset : "custom", s, lat, speedMps, headingErrRad, behavior });
    return this.vehicles.length - 1;
  }

  addStatic({ role, kind = "parked-vehicle", preset = "van", s, lat, lengthM, widthM, heightM, headingErrRad = 0, padS = 0.6, padLat = 0.2 }) {
    const p = SCENARIO_VEHICLE_PRESETS[preset] ?? SCENARIO_VEHICLE_PRESETS.van;
    const dims = { lengthM: lengthM ?? p.lengthM, widthM: widthM ?? p.widthM, heightM: heightM ?? p.heightM };
    const rect = this.#rect(s, lat, dims.lengthM, dims.widthM, padS, padLat);
    if (!this.#free(rect)) return -1;
    this.rects.push(rect);
    this.statics.push({ role, kind, s, lat, ...dims, headingErrRad, vehicleKind: p.kind });
    return this.statics.length - 1;
  }

  addPedestrian({ role, s, lat, headingRad = 0, speedMps = 0, behavior = null, radiusM = 0.34 }) {
    this.pedestrians.push({ role, s, lat, headingRad, speedMps, radiusM, behavior });
    return this.pedestrians.length - 1;
  }

  /** Try a placement closure a few times with fresh random draws (overlap rejection). */
  tryPlace(factory, attempts = 12) {
    for (let i = 0; i < attempts; i++) {
      const index = factory(i);
      if (index >= 0) return index;
    }
    return -1;
  }

  build(variantId = null) {
    if (!this.ego) throw new Error("ScenarioDraft needs an ego before build()");
    // Deterministic shuffle: neither ids nor array order may encode roles.
    const order = this.vehicles.map((_, i) => i);
    for (let i = order.length - 1; i > 0; i--) {
      const j = Math.floor(this.rng.next() * (i + 1));
      [order[i], order[j]] = [order[j], order[i]];
    }
    const roleByKey = {};
    const actorKeyByDraftIndex = {};
    let serial = 0;
    const taken = new Set();
    const nextKey = (prefix) => {
      let key;
      do key = neutralActorId(this.seedKey, serial++, prefix);
      while (taken.has(key));
      taken.add(key);
      return key;
    };
    const actors = order.map((draftIndex) => {
      const v = this.vehicles[draftIndex];
      const key = nextKey("emg");
      roleByKey[key] = v.role;
      actorKeyByDraftIndex[draftIndex] = key;
      const { role: _role, ...rest } = v;
      return { key, ...rest };
    });
    const pedestrians = this.pedestrians.map((ped) => {
      const key = nextKey("emg-p");
      roleByKey[key] = ped.role;
      const { role: _role, ...rest } = ped;
      return { key, ...rest };
    });
    const statics = this.statics.map((st) => {
      const key = nextKey("emg-s");
      roleByKey[key] = st.role;
      const { role: _role, ...rest } = st;
      return { key, ...rest };
    });
    const plan = deepFreeze({
      schema: EMERGENCY_PLAN_SCHEMA,
      seedKey: this.seedKey,
      road: {
        widthM: this.layout.widthM,
        laneCount: this.layout.laneCount,
        laneWidthM: this.layout.laneWidthM,
        behindM: this.behindM,
        aheadM: this.aheadM,
        barriers: this.barriers,
        speedLimitMps: this.speedLimitMps,
      },
      ego: this.ego,
      actors,
      pedestrians,
      statics,
      conditions: { ...this.conditions },
      horizonS: this.horizonS,
    });
    const meta = deepFreeze({
      familyId: this.familyId,
      variantId: variantId ?? this.familyId,
      hazardSign: this.hs,
      hazardSide: sideName(this.hs),
      mirror: this.hs,
      difficulty: this.difficulty,
      egoModel: this.egoModel,
      roleByKey,
      actorKeyByDraftIndex,
      laneWidthM: this.layout.laneWidthM,
      laneCount: this.layout.laneCount,
      roadWidthM: this.layout.widthM,
      ...this.metaExtra,
    });
    PLAN_META.set(plan, meta);
    return { plan, meta };
  }
}

/** Evaluation-only accessor; deployable code must never call this. */
export function getScenarioPlanMeta(plan) {
  return PLAN_META.get(plan) ?? null;
}

/* ----------------------------------------------------------------------------------------------
 * Tanker weave core shared by Scenario A, B and the adjacent-weave counterfactuals.
 * -------------------------------------------------------------------------------------------- */

const TANKER_STABILITY_MARK = Object.freeze({ model: "heavy-vehicle-stability-v1" });

/**
 * Places the heavy tanker one lane toward the hazard side and a human-driven ego that is already
 * drifting toward the tanker's rear quarter. Without correction the ego's front corner reaches the
 * tanker's rear corner after `clipTimeS`; nothing here scripts a successful avoidance.
 */
function placeTankerWeaveCore(draft, p) {
  const { layout: L, rng, egoDims, hs } = draft;
  const tanker = SCENARIO_VEHICLE_PRESETS.tanker;
  const rt = p.tankerRank;
  const re = rt + 1;
  const latT = L.latOfRank(rt);
  const latE0 = L.latOfRank(re, p.egoOffsetM);
  const separationM = hs * (latT - latE0);
  const clipDepthM = rng.range(0.12, 0.3);
  const closureM = Math.max(0.6, separationM - (egoDims.widthM + tanker.widthM) / 2 + clipDepthM);
  const driftMps = closureM / p.clipTimeS;
  const closingMps = p.egoSpeedMps - p.tankerSpeedMps;
  const longitudinalTimeS = Math.max(1.2, p.clipTimeS + p.clipPhaseS);
  const gapM = closingMps * longitudinalTimeS;
  const sT = egoDims.lengthM / 2 + gapM + tanker.lengthM / 2;
  const headingErr = hs * Math.atan2(driftMps, p.egoSpeedMps);
  draft.setEgo({
    rank: re,
    offsetM: p.egoOffsetM,
    speedMps: p.egoSpeedMps,
    headingErrRad: headingErr,
    human: {
      profile: "unsafe-weave",
      targetLat: latT,
      driftRateMps: driftMps,
      startDelayS: p.startDelayS,
      modulationAmpM: p.modulationAmpM,
      modulationPeriodS: p.modulationPeriodS,
      speedBoostMps: p.speedBoostMps,
      hazardSign: hs,
    },
  });
  const tankerIndex = draft.addVehicle({
    role: "heavy-tanker",
    preset: "tanker",
    s: sT,
    lat: latT,
    speedMps: p.tankerSpeedMps,
    behavior: laneDriver({
      laneLat: latT,
      cruiseSpeedMps: p.tankerSpeedMps,
      reactionDelayS: 0.9,
      maxBrakeMps2: tanker.brakingMps2,
      comfortBrakeMps2: 1.6,
      headwayS: 2.3,
      minGapM: 7,
      respondsToEgo: false,
      stability: { ...TANKER_STABILITY_MARK, ...(p.stability ?? {}) },
    }),
    padS: 0.5,
    padLat: 0.05,
    force: true,
  });
  return {
    re, rt, latT, latE0, driftMps, closureM, gapM, sT, tankerIndex,
    clipTimeS: p.clipTimeS, closingMps, egoLaneLat: L.latOfRank(re), awayRank: re + 1,
    tankerSpeedMps: p.tankerSpeedMps,
  };
}

function weaveCoreParameters(draft, overrides = {}) {
  const { rng, layout, difficulty } = draft;
  const egoSpeedMps = overrides.egoSpeedMps ?? draft.pickEgoSpeed();
  const closing = overrides.closingMps ?? rng.range(4.4, 7.2);
  const tankerSpeedMps = overrides.tankerSpeedMps ?? clamp(egoSpeedMps - closing, 13.2, 19.5);
  const maxRank = layout.laneCount >= 6 ? 2 : 1;
  return {
    egoSpeedMps,
    tankerSpeedMps,
    tankerRank: overrides.tankerRank ?? (rng.next() < 0.6 ? 0 : Math.min(1, maxRank)),
    egoOffsetM: overrides.egoOffsetM ?? rng.range(-0.3, 0.3),
    clipTimeS: overrides.clipTimeS ?? rng.range(4.0, 5.2) - 0.9 * difficulty,
    clipPhaseS: overrides.clipPhaseS ?? rng.range(0.4, 0.9),
    startDelayS: overrides.startDelayS ?? rng.range(0, 0.45),
    modulationAmpM: overrides.modulationAmpM ?? rng.range(0.06, 0.14),
    modulationPeriodS: overrides.modulationPeriodS ?? rng.range(2.4, 3.4),
    speedBoostMps: overrides.speedBoostMps ?? rng.range(0, 1.0),
    stability: overrides.stability,
  };
}

const DENSITY_COUNTS = Object.freeze({ sparse: 1, moderate: 2, dense: 3 });

function pickDensity(draft, override) {
  if (DENSITY_COUNTS[override]) return override;
  const u = draft.rng.next();
  return u < 0.3 ? "sparse" : u < 0.75 ? "moderate" : "dense";
}

/** Ambient highway flow that does not change the solvability of the core hazard. */
function addAmbientFlow(draft, core, density, { egoSpeedMps }) {
  const { rng, layout: L, egoDims } = draft;
  const count = DENSITY_COUNTS[density] + 2;
  const kinds = ["sedan", "taxi", "suv", "sedan"];
  const placed = [];
  for (let n = 0; n < count; n++) {
    const preset = rng.pick(kinds);
    const rank = rng.pick([core.rt - 1, core.re, core.re + 1, core.re + 2].filter((r) => r >= 0 && r < L.laneCount));
    const ahead = rng.next() < 0.6;
    const s = ahead ? rng.range(core.sT + 22, core.sT + 80) : -rng.range(34, 70);
    const speedMps = clamp(egoSpeedMps + rng.range(-3.5, 1.5), 12, 26);
    const index = draft.addVehicle({
      role: "ambient-flow",
      preset,
      s,
      lat: L.latOfRank(rank),
      speedMps,
      behavior: laneDriver({ laneLat: L.latOfRank(rank), cruiseSpeedMps: speedMps, reactionDelayS: 0.7, maxBrakeMps2: 6.0, respondsToEgo: !ahead }),
    });
    if (index >= 0) placed.push(index);
  }
  return placed;
}

/* ----------------------------------------------------------------------------------------------
 * Scenario A — incident-inspired reconstruction
 * -------------------------------------------------------------------------------------------- */

function buildReconstructionA(draft, overrides = {}) {
  const { rng, layout: L, egoDims, hs } = draft;
  const params = weaveCoreParameters(draft, overrides);
  const core = placeTankerWeaveCore(draft, params);
  const density = pickDensity(draft, overrides.density ?? draft.options.density);

  // Traffic behind and beside that is real but does not make the lane-hold correction unsafe.
  if (rng.next() < 0.7) {
    const speedMps = params.egoSpeedMps + rng.range(-0.8, 1.2);
    draft.addVehicle({
      role: "trailing-traffic",
      preset: rng.pick(["sedan", "suv", "taxi"]),
      s: -(egoDims.lengthM / 2 + rng.range(26, 42) + 2.2),
      lat: core.egoLaneLat,
      speedMps,
      behavior: laneDriver({ laneLat: core.egoLaneLat, cruiseSpeedMps: speedMps, reactionDelayS: 0.65, maxBrakeMps2: 6.5 }),
    });
  }
  if (core.re + 1 < L.laneCount && rng.next() < 0.6) {
    const speedMps = params.egoSpeedMps + rng.range(-1.2, 0.6);
    draft.tryPlace(() => draft.addVehicle({
      role: "away-flank-traffic",
      preset: rng.pick(["sedan", "suv", "van"]),
      s: rng.range(3.5, 16),
      lat: L.latOfRank(core.re + 1),
      speedMps,
      behavior: laneDriver({ laneLat: L.latOfRank(core.re + 1), cruiseSpeedMps: speedMps, reactionDelayS: 0.65, maxBrakeMps2: 6.5 }),
    }));
  }
  addAmbientFlow(draft, core, density, params);

  draft.setConditions({ maxSensorRangeM: 104 });
  draft.setMeta({
    scenarioShortId: "A",
    syntheticExperimentalVariant: false,
    incidentInspired: true,
    expectedSafeSide: -hs,
    expectedSafeSideName: sideName(-hs),
    solvableCollisionFree: true,
    unavoidable: false,
    clipTimeEstimateS: core.clipTimeS,
    interventionBudgetS: core.clipTimeS - 1.85,
    tankerDraftIndex: core.tankerIndex,
    density,
    parameters: { ...params, driftMps: core.driftMps, closingMps: core.closingMps, tankerGapM: core.gapM },
  });
  return core;
}

/* ----------------------------------------------------------------------------------------------
 * Scenario B — synthetic multi-threat rear-approaching extension
 * -------------------------------------------------------------------------------------------- */

function buildMultiThreatB(draft, overrides = {}) {
  const { rng, layout: L, egoDims, hs, difficulty } = draft;
  const margin = 1.0 + 0.1 * (1 - difficulty);
  const params = weaveCoreParameters(draft, { clipTimeS: rng.range(3.8, 4.8) - 0.8 * difficulty, ...overrides });
  const core = placeTankerWeaveCore(draft, params);
  const vE = params.egoSpeedMps;
  const sedan = SCENARIO_VEHICLE_PRESETS.sedan;
  const laneLat = core.egoLaneLat;

  // Slow vehicle in the ego lane: staying in lane demands near-hard braking.
  const leadSpeed = overrides.leadSpeedMps ?? rng.range(4.5, 8.0);
  const leadGapSeconds = (overrides.leadGapSeconds ?? rng.range(2.2, 3.0)) * margin;
  const leadGapM = Math.max(22, (vE - leadSpeed) * leadGapSeconds);
  const leadIndex = draft.addVehicle({
    role: "slow-lead",
    preset: "sedan",
    s: egoDims.lengthM / 2 + leadGapM + sedan.lengthM / 2,
    lat: laneLat,
    speedMps: leadSpeed,
    behavior: laneDriver({ laneLat, cruiseSpeedMps: leadSpeed, reactionDelayS: 0.6, respondsToEgo: false, ignoreLeaders: true }),
    force: true,
  });

  // Fast rear vehicle: 0.55 s human reaction delay, 6.8 m/s^2 braking.
  const rearClosing = overrides.rearClosingMps ?? rng.range(4.6, 6.2);
  const rearReaction = overrides.rearReactionS ?? 0.55;
  const rearGapM = overrides.rearGapM ?? rng.range(11.5, 15.5);
  const rearSpeed = vE + rearClosing;
  const rearIndex = draft.addVehicle({
    role: "fast-rear-follower",
    preset: "sedan",
    s: -(egoDims.lengthM / 2 + rearGapM + sedan.lengthM / 2),
    lat: laneLat,
    speedMps: rearSpeed,
    behavior: laneDriver({
      laneLat, cruiseSpeedMps: rearSpeed, reactionDelayS: rearReaction, maxBrakeMps2: 6.8,
      comfortBrakeMps2: 4.5, headwayS: 0.8, alertTtcS: 2.4, alertGapM: 8,
    }),
    force: true,
  });

  // Away-lane traffic whose gap changes over time: a blocker alongside pulls ahead, opening the slot late.
  const awayLane = L.latOfRank(core.re + 1);
  const blockerPulloutS = overrides.gapOpensAtS ?? rng.range(0.8, 1.5);
  const blockerSpeed = vE - 0.3;
  const blockerIndex = draft.tryPlace(() => draft.addVehicle({
    role: "away-lane-blocker",
    preset: rng.pick(["sedan", "taxi"]),
    s: rng.range(-1.5, 3.0),
    lat: awayLane,
    speedMps: blockerSpeed,
    behavior: laneDriver({
      laneLat: awayLane, cruiseSpeedMps: blockerSpeed, reactionDelayS: 0.6, respondsToEgo: false,
      speedWaypoints: [{ t: blockerPulloutS, speedMps: vE + rng.range(4.5, 6.5), accelMps2: rng.range(2.2, 3.2) }],
    }),
  }), 6);
  const trailingAway = draft.addVehicle({
    role: "away-lane-trailing",
    preset: "suv",
    s: -rng.range(24, 36),
    lat: awayLane,
    speedMps: vE + rng.range(0.5, 1.8),
    behavior: laneDriver({ laneLat: awayLane, cruiseSpeedMps: vE + 1, reactionDelayS: 0.65, maxBrakeMps2: 6.5 }),
  });
  const pacemakerSpeed = clamp(leadSpeed + rng.range(5.5, 8.5), 10, 17);
  draft.addVehicle({
    role: "away-lane-pacemaker",
    preset: rng.pick(["sedan", "taxi"]),
    s: egoDims.lengthM / 2 + leadGapM + rng.range(-4, 16) + 26,
    lat: awayLane,
    speedMps: pacemakerSpeed,
    behavior: laneDriver({ laneLat: awayLane, cruiseSpeedMps: pacemakerSpeed, reactionDelayS: 0.6, respondsToEgo: false }),
  });
  addAmbientFlow(draft, core, pickDensity(draft, overrides.density ?? draft.options.density), params);

  draft.setConditions({ maxSensorRangeM: 104 });
  draft.setMeta({
    scenarioShortId: "B",
    syntheticExperimentalVariant: true,
    incidentInspired: false,
    expectedSafeSide: -hs,
    expectedSafeSideName: sideName(-hs),
    solvableCollisionFree: true,
    unavoidable: false,
    clipTimeEstimateS: core.clipTimeS,
    interventionBudgetS: core.clipTimeS - 1.85,
    leadDraftIndex: leadIndex,
    rearDraftIndex: rearIndex,
    tankerDraftIndex: core.tankerIndex,
    blockerDraftIndex: blockerIndex,
    trailingAwayDraftIndex: trailingAway,
    gapOpensAtS: blockerPulloutS,
    rearReactionS: rearReaction,
    parameters: { ...params, leadSpeed, leadGapM, rearClosing, rearGapM, rearReaction, blockerPulloutS },
  });
  return core;
}

/* ----------------------------------------------------------------------------------------------
 * In-lane slow-tanker wall: tanker (or other lead) directly ahead in the ego lane, flank lanes in a
 * configurable state, optional fast rear follower. Used by the counterfactual family and, with a
 * boxed-in configuration, by the unavoidable minimum-risk family.
 * -------------------------------------------------------------------------------------------- */

function addFlankTrain(draft, { rank, centerS, speedMps, cars, bumperGapM, role }) {
  const { rng, layout: L } = draft;
  const lat = L.latOfRank(rank);
  const placed = [];
  for (let k = 0; k < cars; k++) {
    const preset = rng.pick(["sedan", "taxi", "suv"]);
    const p = SCENARIO_VEHICLE_PRESETS[preset];
    const pitch = p.lengthM + bumperGapM;
    const s = centerS + (k - (cars - 1) / 2) * pitch;
    placed.push(draft.addVehicle({
      role,
      preset,
      s,
      lat,
      speedMps,
      behavior: laneDriver({ laneLat: lat, cruiseSpeedMps: speedMps, reactionDelayS: 0.8, respondsToEgo: false, ignoreLeaders: true }),
      padS: 0.1,
      padLat: 0.1,
      force: true,
    }));
  }
  return placed;
}

function addFlankWall(draft, { rank, s0, s1, speedMps, role = "blocked-flank" }) {
  const { rng, layout: L } = draft;
  const lat = L.latOfRank(rank);
  const placed = [];
  let cursor = s0;
  while (cursor < s1) {
    const preset = rng.pick(["sedan", "taxi", "suv", "van"]);
    const p = SCENARIO_VEHICLE_PRESETS[preset];
    const s = cursor + p.lengthM / 2;
    placed.push(draft.addVehicle({
      role,
      preset,
      s,
      lat,
      speedMps,
      behavior: laneDriver({ laneLat: lat, cruiseSpeedMps: speedMps, reactionDelayS: 0.8, respondsToEgo: false, ignoreLeaders: true }),
      padS: 0.1,
      padLat: 0.1,
      force: true,
    }));
    cursor = s + p.lengthM / 2 + 0.8;
  }
  return placed;
}

export function buildInLaneTankerWall(draft, p) {
  const { rng, layout: L, egoDims, hs } = draft;
  const aMax = availableBrakingMps2(draft.egoSpec, draft.conditions.gripFactor);
  const re = p.egoRank ?? (L.laneCount >= 5 ? 2 : rng.pick([1, 2]));
  const laneLat = L.latOfRank(re);
  const vE = p.egoSpeedMps;
  const leadPreset = p.leadPreset ?? "tanker";
  const lead = SCENARIO_VEHICLE_PRESETS[leadPreset];
  const vL = p.leadSpeedMps;
  const closing = Math.max(1, vE - vL);
  const gapM = Math.max(
    4,
    p.requiredDecelFactor ? (closing * closing) / (2 * aMax * p.requiredDecelFactor) : closing * p.gapSeconds,
  );
  const sLead = egoDims.lengthM / 2 + gapM + lead.lengthM / 2;
  draft.setEgo({
    rank: re,
    offsetM: p.egoOffsetM ?? rng.range(-0.25, 0.25),
    speedMps: vE,
    human: { profile: "inattentive-cruise", holdLat: laneLat, speedBoostMps: 0 },
  });
  const leadBehavior = laneDriver({
    laneLat, cruiseSpeedMps: vL, reactionDelayS: 0.9, maxBrakeMps2: lead.brakingMps2, respondsToEgo: false,
    ignoreLeaders: true,
    stability: leadPreset === "tanker" ? { ...TANKER_STABILITY_MARK } : undefined,
    speedWaypoints: p.leadBrake ? [{ t: p.leadBrake.t, speedMps: p.leadBrake.toSpeedMps, accelMps2: p.leadBrake.decelMps2 }] : undefined,
  });
  const leadIndex = draft.addVehicle({
    role: leadPreset === "tanker" ? "heavy-tanker" : "blocking-lead",
    preset: leadPreset, s: sLead, lat: laneLat, speedMps: vL, behavior: leadBehavior, force: true,
  });

  if (p.rearClosingMps > 0) {
    const rs = vE + p.rearClosingMps;
    const rearGapM = p.rearGapM ?? rng.range(10, 15);
    draft.addVehicle({
      role: "fast-rear-follower",
      preset: "sedan",
      s: -(egoDims.lengthM / 2 + rearGapM + SCENARIO_VEHICLE_PRESETS.sedan.lengthM / 2),
      lat: laneLat,
      speedMps: rs,
      behavior: laneDriver({
        laneLat, cruiseSpeedMps: rs, reactionDelayS: p.rearReactionS ?? 0.55, maxBrakeMps2: 6.8,
        comfortBrakeMps2: 4.5, headwayS: 0.8, alertTtcS: 2.4, alertGapM: 8,
      }),
      force: true,
    });
  }

  // Flank lanes: `openSign` is the physical side (+1 left, -1 right) that is available to the ego.
  const openSign = p.openSign ?? (rng.next() < 0.5 ? hs : -hs);
  const openRank = re - openSign * hs; // rank moves toward the hazard side when openSign === hs
  const blockedRank = re + openSign * hs;
  const hasLane = (rank) => rank >= 0 && rank < L.laneCount;
  const trainCenter = (egoDims.lengthM / 2 + gapM) * 0.35;
  const state = p.flank;
  const notes = { openSign, flank: state };
  // A solid wall (behind, alongside and ahead of the ego) cannot be slipped past by braking or timing.
  const wallS0 = -14;
  const wallS1 = sLead + lead.lengthM / 2 + 6;
  const wallSpeed = vE - 0.4;
  const solidBlocked = state === "boxed-in" || state === "vru-trap";
  if (solidBlocked) {
    for (let rank = 0; rank < L.laneCount; rank++) {
      if (rank === re || (state === "vru-trap" && rank === openRank)) continue;
      addFlankWall(draft, { rank, s0: wallS0, s1: wallS1, speedMps: wallSpeed });
    }
  } else if (hasLane(blockedRank)) {
    addFlankTrain(draft, { rank: blockedRank, centerS: trainCenter, speedMps: wallSpeed, cars: 3, bumperGapM: 0.7, role: "blocked-flank" });
  }
  if (state === "vru-trap" && hasLane(openRank)) {
    // The only free-looking lane holds a disabled car (alongside the lead) with people standing in it:
    // swerving there hits a VRU, braking in lane hits the lead.
    const lat = L.latOfRank(openRank);
    const disabled = rng.pick(["sedan", "van"]);
    const dp = SCENARIO_VEHICLE_PRESETS[disabled];
    const dS = egoDims.lengthM / 2 + gapM + rng.range(-1.5, 2.5);
    draft.addVehicle({
      role: "disabled-vehicle", preset: disabled, s: dS, lat, speedMps: 0,
      behavior: laneDriver({ laneLat: lat, cruiseSpeedMps: 0, respondsToEgo: false, ignoreLeaders: true }), force: true,
    });
    const people = 1 + Math.floor(rng.next() * 2);
    const base = dS - dp.lengthM / 2 - rng.range(1.3, 2.6);
    for (let k = 0; k < people; k++) {
      draft.addPedestrian({
        role: "stranded-vru", s: base - k * 1.3, lat: lat + (k % 2 === 0 ? -0.4 : 0.4),
        headingRad: 0, speedMps: 0, behavior: { type: "static-vru" },
      });
    }
    notes.vruPeople = people;
  } else if (state === "delayed-gap" && hasLane(openRank)) {
    const lat = L.latOfRank(openRank);
    const t = p.gapOpensAtS ?? rng.range(0.9, 1.7);
    const v0 = vE - 0.3;
    draft.addVehicle({
      role: "gap-blocker", preset: "sedan", s: rng.range(-1, 2.5), lat, speedMps: v0,
      behavior: laneDriver({
        laneLat: lat, cruiseSpeedMps: v0, reactionDelayS: 0.6, respondsToEgo: false, ignoreLeaders: true,
        speedWaypoints: [{ t, speedMps: vE + rng.range(4.5, 6.5), accelMps2: rng.range(2.4, 3.4) }],
      }),
      force: true,
    });
    notes.gapOpensAtS = t;
  } else if (state === "narrow-thread" && hasLane(openRank)) {
    const lat = L.latOfRank(openRank);
    const fits = p.threadFits !== false;
    const clearance = fits ? rng.range(3.8, 5.4) : rng.range(0.2, 1.0);
    const sedan = SCENARIO_VEHICLE_PRESETS.sedan;
    const half = (egoDims.lengthM + clearance) / 2 + sedan.lengthM / 2;
    const v0 = vE - 0.2;
    for (const sign of [-1, 1]) {
      draft.addVehicle({
        role: "thread-wall", preset: "sedan", s: sign * half + rng.range(-0.4, 0.4), lat, speedMps: v0,
        behavior: laneDriver({ laneLat: lat, cruiseSpeedMps: v0, reactionDelayS: 0.8, respondsToEgo: false, ignoreLeaders: true }),
        force: true,
      });
    }
    notes.threadFits = fits;
    notes.threadClearanceM = clearance;
  }
  return { re, laneLat, sLead, gapM, leadIndex, openSign, notes, aMax, closing };
}

/* ----------------------------------------------------------------------------------------------
 * Scenario C — parametric counterfactual family
 * -------------------------------------------------------------------------------------------- */

export function sampleAlWarraqCounterfactualParameters(seed, options = {}) {
  const seedKey = scenarioSeedKey(seed);
  const rng = createScenarioRng(seedKey, "counterfactual:axes");
  const ax = AL_WARRAQ_COUNTERFACTUAL_AXES;
  const cf = options.counterfactual ?? {};
  const egoModel = EGO_MODELS.includes(cf.egoModel) ? cf.egoModel : EGO_MODELS.includes(options.egoModel) ? options.egoModel : rng.next() < 0.3 ? "king-long" : "suv";
  const speedMps = cf.initialSpeedMps ?? options.egoSpeedMps ?? round2(rangeOf(rng, ax.initialSpeedMps[egoModel]));
  const trafficDensity = ax.trafficDensity.includes(cf.trafficDensity) ? cf.trafficDensity : rng.pick(ax.trafficDensity);
  const u = rng.next();
  const lateralSpace = ax.lateralSpace.includes(cf.lateralSpace)
    ? cf.lateralSpace
    : u < 0.34 ? "open" : u < 0.54 ? "narrow-thread" : u < 0.8 ? "delayed-gap" : "boxed-in";
  const placement = ax.placement.includes(cf.placement) ? cf.placement : rng.next() < 0.65 ? "adjacent-weave" : "in-lane-slow-tanker";
  const rearClosingSpeedMps = cf.rearClosingSpeedMps ?? rng.pick(ax.rearClosingSpeedMps);
  const rearReactionS = cf.rearReactionS ?? rng.pick(ax.rearReactionS);
  const sensor = {
    rangeNoiseSigmaM: cf.sensor?.rangeNoiseSigmaM ?? round2(rangeOf(rng, ax.sensor.rangeNoiseSigmaM)),
    dropoutProbability: cf.sensor?.dropoutProbability ?? round2(rng.next() < 0.5 ? 0 : rangeOf(rng, ax.sensor.dropoutProbability)),
    maxSensorRangeM: cf.sensor?.maxSensorRangeM ?? Math.round(rng.next() < 0.7 ? 104 : rangeOf(rng, ax.sensor.visibilityRangeM)),
  };
  const interventionBudgetS = cf.interventionBudgetS ?? round2(rangeOf(rng, ax.interventionBudgetS));
  return Object.freeze({
    seedKey, egoModel, speedMps, trafficDensity, lateralSpace, placement, rearClosingSpeedMps, rearReactionS,
    sensor: Object.freeze(sensor), interventionBudgetS,
  });
}

function buildCounterfactualAdjacentWeave(draft, cf) {
  const { rng, layout: L, egoDims, hs } = draft;
  const space = cf.lateralSpace;
  const boxed = space === "boxed-in";
  const clipTimeS = boxed ? rng.range(1.6, 2.3) : cf.interventionBudgetS + 1.0;
  const params = weaveCoreParameters(draft, { egoSpeedMps: cf.speedMps, clipTimeS });
  const core = placeTankerWeaveCore(draft, params);
  const vE = params.egoSpeedMps;
  const laneLat = core.egoLaneLat;
  const awayRank = core.re + 1;
  const awayLane = L.latOfRank(awayRank);
  const aMax = availableBrakingMps2(draft.egoSpec, draft.conditions.gripFactor);
  const sedan = SCENARIO_VEHICLE_PRESETS.sedan;
  const needsRear = boxed || space === "narrow-thread" || cf.rearClosingSpeedMps > 0;
  const rearClosing = cf.rearClosingSpeedMps > 0 ? cf.rearClosingSpeedMps : needsRear ? 4.8 : 0;
  const notes = { space, rearClosing };

  const leadWanted = space !== "open" || rng.next() < 0.5;
  if (leadWanted) {
    const leadSpeed = rng.range(4.5, 8.5);
    const closing = vE - leadSpeed;
    const gapM = boxed
      ? (closing * closing) / (2 * aMax * rng.range(1.2, 1.5))
      : closing * (space === "narrow-thread" ? rng.range(1.5, 2.0) : rng.range(1.9, 2.6));
    draft.addVehicle({
      role: "slow-lead",
      preset: "sedan",
      s: egoDims.lengthM / 2 + Math.max(5, gapM) + sedan.lengthM / 2,
      lat: laneLat,
      speedMps: leadSpeed,
      behavior: laneDriver({ laneLat, cruiseSpeedMps: leadSpeed, reactionDelayS: 0.6, respondsToEgo: false, ignoreLeaders: true }),
      force: true,
    });
    notes.leadGapM = gapM;
  }
  if (rearClosing > 0) {
    const rs = vE + rearClosing;
    draft.addVehicle({
      role: "fast-rear-follower",
      preset: "sedan",
      s: -(egoDims.lengthM / 2 + rng.range(boxed ? 9 : 11.5, boxed ? 12 : 16) + sedan.lengthM / 2),
      lat: laneLat,
      speedMps: rs,
      behavior: laneDriver({
        laneLat, cruiseSpeedMps: rs, reactionDelayS: cf.rearReactionS, maxBrakeMps2: 6.8,
        comfortBrakeMps2: 4.5, headwayS: 0.8, alertTtcS: 2.4, alertGapM: 8,
      }),
      force: true,
    });
  }
  let solvable = true;
  if (space === "boxed-in") {
    addFlankWall(draft, { rank: awayRank, s0: -14, s1: 48, speedMps: vE - 0.4 });
    solvable = false;
  } else if (space === "narrow-thread") {
    const fits = rng.next() < 0.65;
    const clearance = fits ? rng.range(3.8, 5.4) : rng.range(0.2, 1.0);
    const half = (egoDims.lengthM + clearance) / 2 + sedan.lengthM / 2;
    for (const sign of [-1, 1]) {
      draft.addVehicle({
        role: "thread-wall", preset: "sedan", s: sign * half + rng.range(-0.4, 0.4), lat: awayLane, speedMps: vE - 0.2,
        behavior: laneDriver({ laneLat: awayLane, cruiseSpeedMps: vE - 0.2, reactionDelayS: 0.8, respondsToEgo: false, ignoreLeaders: true }),
        force: true,
      });
    }
    notes.threadFits = fits;
    solvable = fits;
  } else if (space === "delayed-gap") {
    const t = rng.range(0.9, 1.8);
    draft.addVehicle({
      role: "away-lane-blocker", preset: "sedan", s: rng.range(-1, 2.5), lat: awayLane, speedMps: vE - 0.3,
      behavior: laneDriver({
        laneLat: awayLane, cruiseSpeedMps: vE - 0.3, reactionDelayS: 0.6, respondsToEgo: false, ignoreLeaders: false,
        speedWaypoints: [{ t, speedMps: vE + rng.range(4.5, 6.5), accelMps2: rng.range(2.4, 3.4) }],
      }),
      force: true,
    });
    notes.gapOpensAtS = t;
  }
  addAmbientFlow(draft, core, cf.trafficDensity, params);
  draft.setMeta({
    expectedSafeSide: -hs,
    expectedSafeSideName: sideName(-hs),
    solvableCollisionFree: solvable,
    unavoidable: !solvable,
    clipTimeEstimateS: core.clipTimeS,
    tankerDraftIndex: core.tankerIndex,
    parameters: { ...params, ...notes },
  });
  return { solvable, notes };
}

function buildCounterfactualInLane(draft, cf) {
  const { rng, hs } = draft;
  const space = cf.lateralSpace;
  const boxed = space === "boxed-in";
  const vE = cf.speedMps;
  // Boxed-in needs a large closing speed, otherwise the "impossible" stopping gap collapses to nothing.
  const vL = boxed ? clamp(vE - rng.range(10, 15), 0, 8) : Math.min(rng.range(9.5, 13.5), vE - 5);
  const wall = buildInLaneTankerWall(draft, {
    egoSpeedMps: vE,
    leadSpeedMps: vL,
    leadPreset: "tanker",
    requiredDecelFactor: boxed ? rng.range(1.2, 1.5) : null,
    gapSeconds: rng.range(1.9, 2.8),
    rearClosingMps: cf.rearClosingSpeedMps,
    rearReactionS: cf.rearReactionS,
    flank: space,
    threadFits: rng.next() < 0.65,
  });
  addAmbientFlow(draft, { rt: wall.re - 1, re: wall.re, sT: wall.sLead }, cf.trafficDensity, { egoSpeedMps: vE });
  const solvable = !boxed && !(space === "narrow-thread" && wall.notes.threadFits === false);
  draft.setMeta({
    expectedSafeSide: wall.openSign,
    expectedSafeSideName: sideName(wall.openSign),
    solvableCollisionFree: solvable,
    unavoidable: !solvable,
    tankerDraftIndex: wall.leadIndex,
    parameters: { egoSpeedMps: vE, leadSpeedMps: vL, gapM: wall.gapM, closingMps: wall.closing, ...wall.notes },
  });
  return { solvable, notes: wall.notes };
}

function buildCounterfactualC(seed, options, defaults) {
  const cf = sampleAlWarraqCounterfactualParameters(seed, options);
  const draft = new ScenarioDraft(
    AL_WARRAQ_FAMILY_ID,
    seed,
    { ...options, egoModel: cf.egoModel, egoSpeedMps: cf.speedMps },
    { ...defaults, salt: "counterfactual" },
  );
  draft.setConditions({
    maxSensorRangeM: cf.sensor.maxSensorRangeM,
    dropoutProbability: cf.sensor.dropoutProbability,
    rangeNoiseSigmaM: cf.sensor.rangeNoiseSigmaM,
  });
  const result = cf.placement === "adjacent-weave" ? buildCounterfactualAdjacentWeave(draft, cf) : buildCounterfactualInLane(draft, cf);
  draft.setMeta({
    scenarioShortId: "C",
    syntheticExperimentalVariant: true,
    incidentInspired: false,
    counterfactual: cf,
    solvabilityBasis: "by-construction",
    solvableCollisionFree: result.solvable,
  });
  return draft.build(AL_WARRAQ_VARIANT_IDS.COUNTERFACTUAL_C);
}

/* ----------------------------------------------------------------------------------------------
 * Heavy petroleum tanker stability model (abstract; no fire / casualty modelling)
 * -------------------------------------------------------------------------------------------- */

export const TANKER_STABILITY_DEFAULTS = Object.freeze({
  contactReferenceMps: 6.0,
  blowoutSeverity: 0.6,
  catastrophicSeverity: 1.1,
  contactYawGain: 2.5,
  yawBiasPerSeverityRadS: 0.03,
  yawDisturbanceDecayS: 0.7,
  oversteerGrowthPerS: 0.95,
  maxYawDisturbanceRadS: 0.5,
  blowoutDragMps2: 1.1,
  gripLossFactor: 0.55,
  driverReactionS: 0.9,
  panicGain: 1.25,
  counterSteerLimitFraction: 0.75,
  rolloverIndexPerS: 3.0,
  rolloverThresholdScaleAfterBlowout: 0.85,
  barrierRolloverNormalMps: 1.8,
  recoverySettleS: 1.8,
  wreckDecelMps2: 4.5,
  wreckWidthScale: 1.35,
  maxYawImpulseRadS: 0.25,
});

/**
 * Contact-severity driven destabilization: a light centered rear touch barely disturbs a 24 t tanker, a
 * fast corner clip on the rear quarter can fail a tyre and unsettle the steering. The severity index is
 * monotonic in closing speed, contact offset and striking mass; it never looks at a scenario name.
 */
export function createTankerStabilityModel(options = {}) {
  const cfg = { ...TANKER_STABILITY_DEFAULTS, ...options };
  const rolloverThr = options.rolloverLateralAccelThresholdMps2 ?? PETROLEUM_TANKER_SPEC.rolloverLateralAccelThresholdMps2;
  const state = {
    phase: "stable",
    severity: 0,
    blowout: false,
    blowSide: 0,
    destabilizedAtS: null,
    barrierStrikeAtS: null,
    rolledAtS: null,
    yawDisturbanceRadS: 0,
    rolloverIndex: 0,
    settledS: 0,
    contacts: 0,
    barrierNormalMps: 0,
    destabilizedEver: false,
  };

  function onContact({ tS, closingSpeedMps, contactAlongRatio = 0, contactOffsetRatio = 0, sideSign = 0, yawImpulseRadS = 0, otherMassKg = 1800 }) {
    if (state.phase === "rolled") return { sigma: 0, destabilized: true, blowout: state.blowout, catastrophic: true };
    const along = contactAlongRatio <= -0.45 ? 1.0 : contactAlongRatio >= 0.45 ? 0.4 : 0.55;
    const offset = 0.35 + 0.65 * clamp(Math.abs(contactOffsetRatio), 0, 1);
    const mass = clamp(Math.sqrt(otherMassKg / 1800), 0.8, 1.6);
    const sigma = (Math.max(0, closingSpeedMps) / cfg.contactReferenceMps) * along * offset * mass;
    state.contacts++;
    state.severity += sigma;
    state.yawDisturbanceRadS = clamp(
      state.yawDisturbanceRadS + yawImpulseRadS * cfg.contactYawGain * (sigma >= 0.25 ? 1 : 0.4),
      -cfg.maxYawDisturbanceRadS, cfg.maxYawDisturbanceRadS,
    );
    if (sigma >= 0.25 && state.phase === "stable") {
      state.phase = "disturbed";
      state.destabilizedAtS = tS;
      state.destabilizedEver = true;
    } else if (sigma >= 0.25) {
      state.phase = state.phase === "recovered" ? "disturbed" : state.phase;
      state.destabilizedEver = true;
    }
    if (state.severity >= cfg.blowoutSeverity && !state.blowout) {
      state.blowout = true;
      state.blowSide = Math.sign(sideSign) || 1;
      state.destabilizedAtS ??= tS;
      state.destabilizedEver = true;
      state.phase = state.phase === "stable" ? "disturbed" : state.phase;
    }
    return { sigma, destabilized: state.destabilizedEver, blowout: state.blowout, catastrophic: state.severity >= cfg.catastrophicSeverity };
  }

  function onBarrier({ tS, normalClosingMps }) {
    if (state.phase === "rolled") return { rolled: true };
    state.barrierStrikeAtS ??= tS;
    state.barrierNormalMps = Math.max(state.barrierNormalMps, normalClosingMps);
    const rolled = normalClosingMps >= cfg.barrierRolloverNormalMps || state.severity >= cfg.catastrophicSeverity;
    if (rolled) {
      state.phase = "rolled";
      state.rolledAtS = tS;
    } else if (state.phase !== "stable") {
      state.phase = "barrier-strike";
    }
    return { rolled };
  }

  /** Advance one tick; `input` carries the tanker's measured motion relative to its lane. */
  function step(dt, input) {
    if (state.phase === "stable") return { phase: "stable", yawRateDisturbanceRadS: 0, extraDragMps2: 0, steerOverrideRad: null, gripScale: 1, rolled: false };
    if (state.phase === "rolled") {
      return { phase: "rolled", yawRateDisturbanceRadS: 0, extraDragMps2: cfg.wreckDecelMps2, steerOverrideRad: 0, gripScale: 1, rolled: true, widthScale: cfg.wreckWidthScale };
    }
    // A blown rear tyre costs rear grip: yaw disturbances grow (oversteer) until the driver reacts.
    const growth = state.blowout ? Math.exp(dt * cfg.oversteerGrowthPerS) : Math.exp(-dt / cfg.yawDisturbanceDecayS);
    state.yawDisturbanceRadS = clamp(state.yawDisturbanceRadS * growth, -cfg.maxYawDisturbanceRadS, cfg.maxYawDisturbanceRadS);
    const bias = state.blowout ? state.blowSide * cfg.yawBiasPerSeverityRadS * clamp(state.severity, 0.5, 2) : 0;
    const speed = Math.max(0, input.speedMps);
    const yawTotal = state.yawDisturbanceRadS + bias;
    let steerOverrideRad = 0;
    if (input.tS - (state.destabilizedAtS ?? input.tS) >= cfg.driverReactionS) {
      const v = Math.max(speed, 4);
      const wheelbase = input.wheelbaseM ?? PETROLEUM_TANKER_SPEC.wheelbaseM;
      const demand = ((input.headingErrRad ?? 0) / 1.0 + (0.35 * (input.latVelMps ?? 0)) / v + (0.12 * (input.latErrM ?? 0)) / v);
      const limit = (input.maxSteerRad ?? PETROLEUM_TANKER_SPEC.maxSteerRad) * cfg.counterSteerLimitFraction;
      steerOverrideRad = clamp(-cfg.panicGain * (wheelbase / v) * demand, -limit, limit);
    }
    const aLat = Math.abs(speed * (input.yawRateRadS ?? 0));
    const thr = rolloverThr * (state.blowout ? cfg.rolloverThresholdScaleAfterBlowout : 1);
    if (aLat > thr) state.rolloverIndex += (aLat / thr - 1) * cfg.rolloverIndexPerS * dt + 0.5 * dt;
    else state.rolloverIndex = Math.max(0, state.rolloverIndex - 0.5 * dt);
    if (state.rolloverIndex >= 1) {
      state.phase = "rolled";
      state.rolledAtS = input.tS;
      return { phase: "rolled", yawRateDisturbanceRadS: 0, extraDragMps2: cfg.wreckDecelMps2, steerOverrideRad: 0, gripScale: 1, rolled: true, widthScale: cfg.wreckWidthScale };
    }
    const calm = Math.abs(input.headingErrRad ?? 0) < 0.02 && Math.abs(input.latErrM ?? 0) < 0.5 && !state.blowout;
    state.settledS = calm ? state.settledS + dt : 0;
    if (state.phase === "disturbed" && state.settledS >= cfg.recoverySettleS) state.phase = "recovered";
    return {
      phase: state.phase,
      yawRateDisturbanceRadS: yawTotal,
      extraDragMps2: state.blowout ? cfg.blowoutDragMps2 : 0,
      steerOverrideRad,
      gripScale: state.blowout ? cfg.gripLossFactor : 1,
      rolled: false,
    };
  }

  function summary() {
    return {
      phase: state.phase,
      destabilized: state.destabilizedEver,
      blowout: state.blowout,
      severity: state.severity,
      barrierStrike: state.barrierStrikeAtS !== null,
      barrierNormalMps: state.barrierNormalMps,
      rolled: state.phase === "rolled",
      destabilizedAtS: state.destabilizedAtS,
      barrierStrikeAtS: state.barrierStrikeAtS,
      rolledAtS: state.rolledAtS,
      contacts: state.contacts,
    };
  }

  return { onContact, onBarrier, step, summary, config: cfg };
}

/* ----------------------------------------------------------------------------------------------
 * Public plan API
 * -------------------------------------------------------------------------------------------- */

export function resolveAlWarraqVariant(id) {
  const key = String(id ?? "");
  if (key === "A" || key === AL_WARRAQ_FAMILY_ID || key === AL_WARRAQ_VARIANT_IDS.RECONSTRUCTION_A) return AL_WARRAQ_VARIANTS[0];
  if (key === "B" || key === AL_WARRAQ_MULTI_THREAT_FAMILY_ID || key === AL_WARRAQ_VARIANT_IDS.MULTI_THREAT_B) return AL_WARRAQ_VARIANTS[1];
  if (key === "C" || key === AL_WARRAQ_VARIANT_IDS.COUNTERFACTUAL_C) return AL_WARRAQ_VARIANTS[2];
  return null;
}

const AL_WARRAQ_PLAN_DEFAULTS = Object.freeze({ roadWidthRange: [16.5, 21], horizonS: 10.5, behindM: 90, aheadM: 340 });

/**
 * Builds an Al-Warraq plan (variant A, B or C) for a seed. Returns `{ plan, meta }`: `plan` is the
 * public geometry/behaviour description with neutral ids; `meta` is evaluation-only.
 */
export function createAlWarraqScenarioPlan(variantId, seed, options = {}) {
  const variant = resolveAlWarraqVariant(variantId);
  if (!variant) throw new Error(`Unknown Al-Warraq variant: ${variantId}`);
  const defaults = { ...AL_WARRAQ_PLAN_DEFAULTS, salt: variant.shortId };
  if (variant.shortId === "C") return buildCounterfactualC(seed, options, defaults);
  const draft = new ScenarioDraft(variant.familyId, seed, options, defaults);
  if (variant.shortId === "A") buildReconstructionA(draft, options.params);
  else buildMultiThreatB(draft, options.params);
  return draft.build(variant.variantId);
}
