/**
 * Per-scenario display lighting for live City emergency scenarios.
 *
 * A scenario entry adjusts only how the active daylight atmosphere profile is lit on screen
 * (sun direction, height, strength and colour, sky ambient, shadow lift and exposure). It never
 * touches World state, so actors, physics, seeds and AI decisions are unchanged.
 */

export const SCENARIO_LIGHTING_STORAGE_KEY = "ya-rab-ostorha:scenario-lighting-v1";

export const SCENARIO_LIGHTING_FIELDS = Object.freeze({
  sunDirectionDeg: Object.freeze({ min: -180, max: 180, step: 1 }),
  sunElevationDeg: Object.freeze({ min: 10, max: 88, step: 1 }),
  sunIntensity: Object.freeze({ min: 0.5, max: 6, step: 0.05 }),
  sunWarmth: Object.freeze({ min: 0, max: 100, step: 1 }),
  ambient: Object.freeze({ min: 0.2, max: 2.5, step: 0.05 }),
  shadowLift: Object.freeze({ min: 0, max: 100, step: 1 }),
  exposure: Object.freeze({ min: 60, max: 180, step: 1 }),
});

const SCENARIO_DEFAULTS = Object.freeze({
  // A high sun behind the driver, along the avenue, keeps the street canyon out of building shadow.
  "al-warraq-prevent-chain-reaction": Object.freeze({
    sunDirectionDeg: 0,
    sunElevationDeg: 66,
    sunIntensity: 3.6,
    sunWarmth: 40,
    ambient: 1.15,
    shadowLift: 45,
    exposure: 112,
  }),
});

const SUN_DISTANCE_M = 137;
const NEUTRAL_SUN = 0xfff8f0;
const WARM_SUN = 0xffc27a;
const LIFTED_SKY = 0xe2efff;
const LIFTED_SHADOW = 0x9aa6b8;

export function hasScenarioLighting(scenarioId) {
  return typeof scenarioId === "string" && Object.hasOwn(SCENARIO_DEFAULTS, scenarioId);
}

export function scenarioLightingDefaults(scenarioId) {
  return hasScenarioLighting(scenarioId) ? { ...SCENARIO_DEFAULTS[scenarioId] } : null;
}

export function sanitizeScenarioLighting(scenarioId, raw = {}) {
  const defaults = scenarioLightingDefaults(scenarioId);
  if (!defaults) return null;
  const out = {};
  for (const [key, spec] of Object.entries(SCENARIO_LIGHTING_FIELDS)) {
    const value = Number(raw?.[key]);
    out[key] = Number.isFinite(value) ? Math.min(spec.max, Math.max(spec.min, value)) : defaults[key];
  }
  return out;
}

/** Azimuth is measured in the ground plane from +X toward +Z; elevation from the horizon. */
export function sunOffsetFromAngles(azimuthDeg, elevationDeg, distance = SUN_DISTANCE_M) {
  const az = (azimuthDeg * Math.PI) / 180;
  const el = (elevationDeg * Math.PI) / 180;
  const horizontal = Math.cos(el) * distance;
  return [Math.cos(az) * horizontal, Math.sin(el) * distance, Math.sin(az) * horizontal];
}

/**
 * Converts the driver-relative sun direction (0 = behind the car, ±90 = either side, 180 = ahead,
 * facing the driver) into a world azimuth for a road heading (0 = travelling +Z).
 */
export function worldSunAzimuthDeg(sunDirectionDeg, roadHeadingRad = 0) {
  const travelAzDeg = (Math.atan2(Math.cos(roadHeadingRad), Math.sin(roadHeadingRad)) * 180) / Math.PI;
  return travelAzDeg + 180 + sunDirectionDeg;
}

function mixHex(a, b, t) {
  const k = Math.min(1, Math.max(0, t));
  const ch = (shift) => Math.round(((a >> shift) & 255) * (1 - k) + ((b >> shift) & 255) * k);
  return (ch(16) << 16) | (ch(8) << 8) | ch(0);
}

/**
 * Returns a copy of a daylight drive candidate with the scenario lighting applied, or the base
 * candidate unchanged for night profiles (their street lamps and wet look would be lost).
 */
export function buildScenarioLightingCandidate(base, settings, roadHeadingRad = 0) {
  if (!base || !settings || base.isNight || (base.nightWeight ?? 0) >= 0.25) return base;
  const lift = settings.shadowLift / 100;
  const azimuthDeg = worldSunAzimuthDeg(settings.sunDirectionDeg, roadHeadingRad);
  const sunOffset = sunOffsetFromAngles(azimuthDeg, settings.sunElevationDeg);
  // The sky disc sits lower than the light so it stays inside the camera's usual view.
  const skySunOffset = sunOffsetFromAngles(azimuthDeg, Math.min(settings.sunElevationDeg, 34), 150);
  const sunColor = mixHex(NEUTRAL_SUN, WARM_SUN, settings.sunWarmth / 100);
  return {
    ...base,
    scenarioLighting: true,
    exactLighting: true,
    sunColor,
    sunIntensity: settings.sunIntensity,
    sunOffset,
    skySunOffset,
    hemiIntensity: settings.ambient,
    hemiSkyColor: mixHex(base.hemiSkyColor, LIFTED_SKY, 0.6 * lift),
    hemiGroundColor: mixHex(base.hemiGroundColor, 0xb8a58e, 0.5 * lift),
    shadowHex: mixHex(base.shadowHex ?? 0x384252, LIFTED_SHADOW, lift),
    contactShadowOpacity: (base.contactShadowOpacity ?? 0.44) * (1 - 0.7 * lift),
    lighting: { ...base.lighting, sunColor, sunIntensity: settings.sunIntensity, sunOffset, skySunOffset },
  };
}
