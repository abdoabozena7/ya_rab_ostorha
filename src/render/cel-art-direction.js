import * as THREE from "three";

/**
 * Centralized Art Direction Specification — Cinematic Stylized Low-Poly 3D (`#DRIVE` Cairo Edition).
 *
 * Visual Identity (`drive-cinematic-lowpoly-v1`):
 * - Real-time 1970s/80s road-movie low-poly aesthetic inspired by #DRIVE (Pixel Perfect Dude),
 *   authentically grounded in Cairo, Egypt (`metro`).
 * - Crisp geometric silhouettes, matte environmental masonry & tarmac, satin retro automotive lacquers,
 *   controlled directional sunlight, soft cool-slate lifted shadows (zero pure black, zero harsh 4-band
 *   cartoon posterization, zero black ink outlines), and atmospheric horizon haze.
 * - Natural chromatic separation across charcoal-graphite asphalt, warm ivory/amber lane markings,
 *   Mokattam limestone/terracotta/Zamalek plaster facades, Mediterranean palm/ficus greens, and vehicles.
 *
 * Backward Compatibility:
 * - `CEL_PALETTE` aliases `DRIVE_PALETTE` with every legacy key preserved alongside semantic `#DRIVE` keys.
 * - `CEL_UI_TOKENS` aliases `DRIVE_UI_TOKENS` with every legacy HUD/minimap key preserved.
 */

function deepFreeze(obj) {
  if (!obj || typeof obj !== "object" || Object.isFrozen(obj)) return obj;
  Object.freeze(obj);
  for (const key of Object.keys(obj)) {
    deepFreeze(obj[key]);
  }
  return obj;
}

export const DRIVE_STYLE_ID = "drive-cinematic-lowpoly-v1";
export const DRIVE_REMASTER_VERSION = "v3";

const SHADOW_SLATE_RGB = Object.freeze([0.227, 0.239, 0.278]);
const CREASE_CHARCOAL_RGB = Object.freeze([0.173, 0.196, 0.239]);
const HIGHLIGHT_IVORY_RGB = Object.freeze([1.0, 0.969, 0.910]);

const FACADE_PALETTE = Object.freeze([
  "#e6d2b5", // Warm Mokattam limestone
  "#d69878", // Muted Cairo terracotta
  "#dfd3be", // Zamalek cream plaster
  "#c9a982", // Desert sandstone
  "#eedfc8", // Sunlit alabaster stucco
  "#d4a26e", // Warm ochre apartment
  "#9eb0a4", // Muted Nile sage-gray plaster
  "#c98878", // Dusty rose-brick
]);

const AWNING_PALETTE_HEX = Object.freeze([
  0xc84b3c, // Burnt vermilion canvas
  0xd98a2b, // Warm Cairo ochre canvas
  0x3d7a68, // Faded Mediterranean awning green
  0x365b8c, // Dusty Nile blue canvas
  0xd4a438, // Saffron gold stripe
]);

const FOLIAGE_MEDITERRANEAN_HEX = Object.freeze([
  0x4d7c46, // Sun-warmed Date Palm olive
  0x3d6b42, // Deep Nile Ficus green
  0x6c9654, // Sunlit canopy leaf
  0x567d52, // Dusty eucalyptus-sage
]);

// Every civilian car paint maintains sRGB R >= 0x24 so dark glazing & handles keep >2x linear R contrast.
const TRAFFIC_PALETTE_HEX = Object.freeze([
  0xd6453a, // Signal Red
  0x386fa4, // Vintage Riviera Blue
  0x468966, // Rally Racing Green
  0xe07a2c, // Burnt Tangerine
  0xe8b238, // Sahara Mustard
  0xf2ede2, // Classic Ivory
  0x8c5a44, // Espresso Bronze
]);

const PICKUP_PALETTE_HEX = Object.freeze([
  0x386fa4, // Vintage Riviera Blue
  0xd6453a, // Signal Red
  0x468966, // Rally Racing Green
  0xe07a2c, // Burnt Tangerine
  0xf2ede2, // Classic Ivory
  0xe8b238, // Sahara Mustard
]);

const TUKTUK_PALETTE_HEX = Object.freeze([
  0xd97f28, // Warm Marigold-Ochre tuk-tuk
  0x3d8268, // Nile Sage-Jade tuk-tuk
  0xc8423b, // Vintage Vermilion tuk-tuk
  0x3b6998, // Dusty Riviera Blue tuk-tuk
]);

const TRUCK_PALETTE_HEX = Object.freeze([
  0xf0ebe0, // Warm Fleet Alabaster
  0x396694, // Riviera Freight Blue
  0xd97828, // Desert Tangier Freight
  0x457d63, // Mediterranean Cargo Green
  0xc4453c, // Signal Red Express
]);

const PEDESTRIAN_WARDROBE_HEX = Object.freeze([
  0xf4ecdc, // Sunlit cotton ivory
  0xe6c896, // Warm sand linen tunic
  0xe2a84b, // Golden Cairo saffron shirt
  0x6ca4cc, // Bright Nile sky-denim jacket
  0xdc7650, // Warm coral-terracotta shirt
  0x78ad8c, // Fresh Mediterranean sage shirt
]);

export const DRIVE_PALETTE = deepFreeze({
  // Sky & Atmosphere (Painterly dusty cerulean -> soft azure -> warm sunlit Cairo horizon mist)
  skyZenithCobalt: 0x2d5f9a,
  skyZenithAzure: 0x2d5f9a,
  skyUpperCobalt: 0x3f78b0,
  skyUpperCerulean: 0x3f78b0,
  skyMidCyan: 0x5c93c4,
  skyMidAzure: 0x5c93c4,
  skyHorizonCyan: 0xdccbb4,
  skyHorizonMistWarm: 0xdccbb4,
  skyHorizonMistCool: 0xcfdbe6,
  skySunWarmGold: 0xffe7b3,
  skySunDiscWarm: 0xffe7b3,
  skySunCoreWhite: 0xfffaf0,
  skySunCoreIvory: 0xfffaf0,
  skyNadirNavy: 0x4a4d54,
  skyNadirSlate: 0x4a4d54,
  fogCobaltCyan: 0xd6cbb8,
  fogLabStylized: 0xc8d2dc,
  fogHorizonSky: 0xc8d2dc,
  fogAtmosphericCool: 0xc8d2dc,
  fogAtmosphericWarm: 0xd6cbb8,

  // Low-Poly Stratified Clouds (High warm misty horizon wisps; zero dark gray saucers)
  cloudLitWhite: 0xfbf4e6,
  cloudSunlitCream: 0xfbf4e6,
  cloudMidCyan: 0xeee3d1,
  cloudMidAlabaster: 0xeee3d1,
  cloudShadowCobalt: 0xdfd3c0,
  cloudUndersideSlate: 0xdfd3c0,
  cloudRimGold: 0xf7daa6,

  // Stylized Lighting & Cool-Slate Lifted Shadows (Never electric cobalt or pure black)
  sunKeyColor: 0xffd699,
  hemiSkyCyan: 0x8fa8b8,
  hemiSkyAzure: 0x8fa8b8,
  hemiGroundNavy: 0x6b5644,
  hemiGroundSandstone: 0x6b5644,
  rimElectricCyan: 0xffe3b3,
  rimWarmIvory: 0xffe3b3,
  corridorWarmFill: 0xf5dfc0,
  shadowNavyHex: 0x3a3d47,
  shadowSlateHex: 0x3a3d47,
  shadowNavyRgb: SHADOW_SLATE_RGB,
  shadowSlateRgb: SHADOW_SLATE_RGB,
  inkOutlineHex: 0x2c323d,
  creaseCharcoalHex: 0x2c323d,
  contactShadowHex: 0x0e0f12,
  inkOutlineRgb: CREASE_CHARCOAL_RGB,
  creaseCharcoalRgb: CREASE_CHARCOAL_RGB,
  highlightIvoryHex: 0xfff7e8,
  highlightIvoryRgb: HIGHLIGHT_IVORY_RGB,

  // Roads, Sidewalks, Curbs & Ground (Highest Readability Priority: warm medium-dark dusty charcoal vs warm stone)
  groundDistantCobaltSlate: 0x9e8466,
  groundLimestoneEarth: 0x9e8466,
  asphaltDeepNavySlate: 0x33353b,
  asphaltCharcoalGraphite: 0x33353b,
  asphaltAggregateCyan: 0x3b3d44,
  asphaltGraphiteAggregate: 0x3b3d44,
  asphaltWornCrown: 0x45474e,
  asphaltTarSeam: 0x222428,
  laneMarkingGoldIvory: 0xe6e2d6,
  laneMarkingHighwayAmber: 0xdcd7c8,
  crosswalkCrispWhite: 0xe8e4da,
  sidewalkWarmSandstone: 0x9b9588,
  sidewalkMortarNavy: 0x7d786d,
  sidewalkLimestoneMortar: 0x7d786d,
  retainingWallTerracotta: 0x9e8c78,
  curbTurquoise: 0xcfcdc4,
  curbDressedLimestone: 0xcfcdc4,
  curbGoldenYellow: 0xd9a520,
  curbTrafficOchre: 0xd9a520,
  curbCharcoalNavy: 0x1b1c1e,
  curbMatteCharcoal: 0x1b1c1e,
  curbCrispWhite: 0xcfcdc4,
  curbChalkLimestone: 0xcfcdc4,

  // Stylized Water & Desert Sand
  waterDeepCobalt: 0x355c78,
  waterSlateTealDeep: 0x355c78,
  waterVibrantCyan: 0x52829e,
  waterSkyReflectionMid: 0x52829e,
  waterTurquoiseBand: 0x8ab2c4,
  waterShallowGlint: 0x8ab2c4,
  waterFoamWhite: 0xf0f3f5,
  sandGoldenAmber: 0xdcb47a,
  sandWarmOrangeShadow: 0xbd9158,
  sandHighlightCream: 0xedd2a4,
  cobbleCobaltSlate: 0x686560,
  cobbleBasaltWarm: 0x686560,
  cobbleTerracotta: 0xb87d62,
  cobbleWarmOchre: 0xc8a36e,

  // Cairo Architecture, Awnings & Mediterranean Foliage
  facadePalette: FACADE_PALETTE,
  facadeTrimStoneHex: 0xbba98e,
  facadeShutterOliveHex: 0x52695a,
  facadeBalconyIronHex: 0x34363b,
  shopboardEspressoHex: 0x2b2623,
  awningPaletteHex: AWNING_PALETTE_HEX,
  foliageMintPalette: FOLIAGE_MEDITERRANEAN_HEX,
  foliageMediterraneanPalette: FOLIAGE_MEDITERRANEAN_HEX,
  treeTrunkWarmBark: 0x6e503b,

  // Vehicles & Entities (#DRIVE Retro-Modern Automotive Palette; civilian paints keep R >= 0x24)
  suvHeroBody: 0xdce4ee,
  suvAccentCobalt: 0x2f4b6e,
  suvTrimNavy: 0x242830,
  vehicleTrimAnthracite: 0x242830,
  vehicleRubberTire: 0x1e2024,
  vehicleGlazingDarkSlate: 0x0c1b2e,
  vehicleHeadlampWarmIvory: 0xfff1cf,
  vehicleTaillampSignalRed: 0xd92b2b,
  vehicleIndicatorAmber: 0xeaa228,
  microbusWhiteEnamel: 0xf5f6f4,
  microbusStripeTurquoise: 0x2d7f78,
  microbusStripeTealJade: 0x2d7f78,
  trafficPaletteHex: TRAFFIC_PALETTE_HEX,
  pickupPaletteHex: PICKUP_PALETTE_HEX,
  taxiGoldenYellow: 0xeab338,
  taxiTrimCharcoal: 0x242830,
  tuktukPaletteHex: TUKTUK_PALETTE_HEX,
  truckPaletteHex: TRUCK_PALETTE_HEX,
  policeNavyLivery: 0x1d3557,
  policeCrispWhite: 0xf4f2ec,
  policeStrobeCyan: 0x3898ff,
  policeStrobeBlue: 0x3898ff,
  policeStrobeRed: 0xff3328,
  pedestrianWardrobeHex: PEDESTRIAN_WARDROBE_HEX,

  // Presentation Effects & Ribbons
  routeRibbonMint: 0x42b89a,
  routeWayfindingSage: 0x42b89a,
  routeRallyAmber: 0xeba438,
  egoTrajectoryCyan: 0x3caea3,
  egoTrajectoryAmber: 0xf0a830,
  hazardTrajectoryOrangeRed: 0xe8502a,
  nitroFlameCyan: 0xff9e2c,
  nitroFlameAmber: 0xff9e2c,
  nitroFlameGold: 0xffd25a,
  nitroFlameCoreWhite: 0xfffaf0,
  sparkGold: 0xffcf56,
  sparkAmber: 0xff9a38,
  smokeComicLight: 0xe2dcd2,
  smokeWarmDustLight: 0xe2dcd2,
  smokeComicDarkNavy: 0x383d3b,
  smokeExhaustCharcoal: 0x383d3b,
});

export const CEL_PALETTE = DRIVE_PALETTE;

/**
 * Shared `#DRIVE` low-poly surface material profiles.
 * Environment surfaces stay calm and matte (0.78–0.88 roughness) so foreground
 * satin-lacquer vehicles (0.30–0.38 roughness) pop naturally without outlines.
 */
export const DRIVE_MATERIAL_PROFILES = deepFreeze({
  roadAsphalt: {
    id: "roadAsphalt",
    roughness: 0.88,
    metalness: 0.02,
    shadowLift: 0.34,
    specularSoftness: 0.92,
    ambientWrap: 0.42,
    clearcoat: 0.0,
    clearcoatRoughness: 1.0,
    rimStrength: 0.0,
    broadSurface: true,
  },
  sidewalkStone: {
    id: "sidewalkStone",
    roughness: 0.84,
    metalness: 0.01,
    shadowLift: 0.36,
    specularSoftness: 0.88,
    ambientWrap: 0.46,
    clearcoat: 0.0,
    clearcoatRoughness: 1.0,
    rimStrength: 0.02,
    broadSurface: true,
  },
  cairoFacade: {
    id: "cairoFacade",
    roughness: 0.82,
    metalness: 0.01,
    shadowLift: 0.38,
    specularSoftness: 0.90,
    ambientWrap: 0.48,
    clearcoat: 0.0,
    clearcoatRoughness: 1.0,
    rimStrength: 0.03,
    broadSurface: true,
  },
  heroVehiclePaint: {
    id: "heroVehiclePaint",
    roughness: 0.30,
    metalness: 0.18,
    shadowLift: 0.28,
    specularSoftness: 0.42,
    ambientWrap: 0.30,
    clearcoat: 0.38,
    clearcoatRoughness: 0.26,
    rimStrength: 0.16,
    broadSurface: false,
  },
  trafficSatinPaint: {
    id: "trafficSatinPaint",
    roughness: 0.38,
    metalness: 0.10,
    shadowLift: 0.30,
    specularSoftness: 0.54,
    ambientWrap: 0.34,
    clearcoat: 0.22,
    clearcoatRoughness: 0.34,
    rimStrength: 0.12,
    broadSurface: false,
  },
  matteTrim: {
    id: "matteTrim",
    roughness: 0.76,
    metalness: 0.06,
    shadowLift: 0.26,
    specularSoftness: 0.78,
    ambientWrap: 0.32,
    clearcoat: 0.0,
    clearcoatRoughness: 1.0,
    rimStrength: 0.06,
    broadSurface: false,
  },
  foliage: {
    id: "foliage",
    roughness: 0.78,
    metalness: 0.0,
    shadowLift: 0.40,
    specularSoftness: 0.84,
    ambientWrap: 0.54,
    clearcoat: 0.0,
    clearcoatRoughness: 1.0,
    rimStrength: 0.08,
    broadSurface: false,
  },
  prop: {
    id: "prop",
    roughness: 0.68,
    metalness: 0.08,
    shadowLift: 0.32,
    specularSoftness: 0.70,
    ambientWrap: 0.38,
    clearcoat: 0.0,
    clearcoatRoughness: 1.0,
    rimStrength: 0.08,
    broadSurface: false,
  },
});

/**
 * Three competing `#DRIVE` Cairo v3 Golden-Scene lighting & atmospheric candidates.
 * Legacy v1/v2 IDs resolve cleanly via `LEGACY_DRIVE_CANDIDATE_ALIASES` in `getDriveCandidate`.
 */
export const DEFAULT_DRIVE_CANDIDATE_ID = "cairo-golden-drive";
export const DEFAULT_NIGHT_CANDIDATE_ID = "cairo-noir-rain-2am";

export const NOIR_NIGHT_CANDIDATE_IDS = Object.freeze([
  "cairo-noir-rain-2am",
  "giza-sodium-downpour",
  "downtown-wet-cinema",
]);

export const DRIVE_CANDIDATES = deepFreeze({
  "cairo-noir-rain-2am": {
    id: "cairo-noir-rain-2am",
    label: "Cairo 2 AM Rain · Neo-Noir (Hero · 2200K Sodium & Wet GGX)",
    shortLabel: "Cairo 2 AM Rain",
    description:
      "Hero Egyptian neo-noir profile: Greater Cairo at 2:00 AM during light-to-moderate rain with warm 2200K sodium streetlamps, 3000K yellow headlights, humid slate sky bounce (#182438), dual-roughness isotropic GGX wet asphalt, fragmented storefront glow, and readable low-key ACES filmic shadow toe.",
    styleMode: 2,
    isNight: true,
    nightWeight: 1.0,
    rainRate: 0.55,
    wetness: 0.68,
    wetStretch: 2.05,
    beckmann: 0,
    filmRoughnessMax: 0.27,
    lampKelvin: 2200,
    lampIntensity: 32.0,
    proxyGain: 1.08,
    glowGain: 0.068,
    sunColor: 0x89a6cc,
    sunIntensity: 0.34,
    sunOffset: [-84, 58, -62],
    skySunOffset: [-110, 24, -78],
    skyZenith: 0x050912,
    skyUpper: 0x0a1322,
    skyMid: 0x111d30,
    skyHorizon: 0x1c293c,
    skyNadir: 0x06090e,
    sunDiscColor: 0x627ea3,
    sunCoreColor: 0x9bb4d4,
    sunDisc: 0x627ea3,
    sunCore: 0x9bb4d4,
    sunScatter: 0.04,
    hemiSkyColor: 0x24364f,
    hemiGroundColor: 0x332820,
    hemiIntensity: 0.58,
    rimColor: 0xffc07a,
    rimIntensity: 0.72,
    corridorFillColor: 0xffb36b,
    corridorFillIntensity: 0.54,
    shadowHex: 0x101826,
    shadowRgb: [0.063, 0.094, 0.149],
    contactShadowOpacity: 0.84,
    fogColor: 0x131c2b,
    fogNear: 64,
    fogFar: 365,
    mieColor: 0xffa854,
    mieStrength: 0.14,
    sky: {
      zenith: 0x050912,
      upper: 0x0a1322,
      mid: 0x111d30,
      horizon: 0x1c293c,
      nadir: 0x06090e,
      sunDisc: 0x627ea3,
      sunCore: 0x9bb4d4,
      sunScatter: 0.04,
    },
    clouds: {
      litTop: 0x1c293b,
      midtone: 0x141e2c,
      underside: 0x0c121c,
      rim: 0x384252,
    },
    lighting: {
      sunColor: 0x89a6cc,
      sunIntensity: 0.34,
      sunOffset: [-84, 58, -62],
      skySunOffset: [-110, 24, -78],
      hemiSkyColor: 0x24364f,
      hemiGroundColor: 0x332820,
      hemiIntensity: 0.58,
      rimColor: 0xffc07a,
      rimIntensity: 0.72,
      corridorFillColor: 0xffb36b,
      corridorFillIntensity: 0.54,
      shadowHex: 0x101826,
      shadowRgb: [0.063, 0.094, 0.149],
      contactShadowOpacity: 0.84,
    },
    fog: {
      color: 0x131c2b,
      near: 64,
      far: 365,
      mieColor: 0xffa854,
      mieStrength: 0.14,
    },
    grade: {
      exposure: 1.12,
      contrast: 1.18,
      saturation: 0.95,
      shadowToe: 0.006,
      highlightShoulder: 0.40,
      vignette: 0.22,
      grain: 0.010,
      warmSplit: 0.11,
      coolShadows: 0.10,
      shadowTint: [0.045, 0.064, 0.098],
      highlightTint: [1.00, 0.94, 0.84],
      maxSpeedStreak: 0.018,
      maxChromaticFringe: 0.0014,
      glowGain: 0.068,
      rainDrops: 0.58,
    },
  },
  "giza-sodium-downpour": {
    id: "giza-sodium-downpour",
    label: "Giza Downpour · Street Racing (1950K Sodium & Anisotropic Wet)",
    shortLabel: "Giza Downpour",
    description:
      "Competing Candidate B: High-contrast misty 1950K sodium downpour with 2.6x lane-anisotropic GGX wet-asphalt reflection streaks, heavier rainfall, volumetric haze cones, and amber-copper split toning.",
    styleMode: 3,
    isNight: true,
    nightWeight: 1.0,
    rainRate: 0.82,
    wetness: 0.86,
    wetStretch: 2.85,
    beckmann: 0,
    filmRoughnessMax: 0.27,
    lampKelvin: 1950,
    lampIntensity: 40.0,
    proxyGain: 1.15,
    glowGain: 0.078,
    sunColor: 0x6e7e99,
    sunIntensity: 0.34,
    sunOffset: [92, 52, 48],
    skySunOffset: [118, 20, 62],
    skyZenith: 0x0c0e14,
    skyUpper: 0x171a24,
    skyMid: 0x262630,
    skyHorizon: 0x42352c,
    skyNadir: 0x0c0a0a,
    sunDiscColor: 0x6e6258,
    sunCoreColor: 0x9c8b7a,
    sunDisc: 0x6e6258,
    sunCore: 0x9c8b7a,
    sunScatter: 0.22,
    hemiSkyColor: 0x262c3b,
    hemiGroundColor: 0x4d2f20,
    hemiIntensity: 0.64,
    rimColor: 0xff9d47,
    rimIntensity: 0.82,
    corridorFillColor: 0xff943d,
    corridorFillIntensity: 0.62,
    shadowHex: 0x18151d,
    shadowRgb: [0.094, 0.082, 0.114],
    contactShadowOpacity: 0.86,
    fogColor: 0x2e2620,
    fogNear: 46,
    fogFar: 275,
    mieColor: 0xff9238,
    mieStrength: 0.44,
    sky: {
      zenith: 0x0c0e14,
      upper: 0x171a24,
      mid: 0x262630,
      horizon: 0x42352c,
      nadir: 0x0c0a0a,
      sunDisc: 0x6e6258,
      sunCore: 0x9c8b7a,
      sunScatter: 0.22,
    },
    clouds: {
      litTop: 0x332b26,
      midtone: 0x241f1d,
      underside: 0x141214,
      rim: 0x664932,
    },
    lighting: {
      sunColor: 0x6e7e99,
      sunIntensity: 0.34,
      sunOffset: [92, 52, 48],
      skySunOffset: [118, 20, 62],
      hemiSkyColor: 0x262c3b,
      hemiGroundColor: 0x4d2f20,
      hemiIntensity: 0.64,
      rimColor: 0xff9d47,
      rimIntensity: 0.82,
      corridorFillColor: 0xff943d,
      corridorFillIntensity: 0.62,
      shadowHex: 0x18151d,
      shadowRgb: [0.094, 0.082, 0.114],
      contactShadowOpacity: 0.86,
    },
    fog: {
      color: 0x2e2620,
      near: 46,
      far: 275,
      mieColor: 0xff9238,
      mieStrength: 0.44,
    },
    grade: {
      exposure: 1.14,
      contrast: 1.20,
      saturation: 0.90,
      shadowToe: 0.012,
      highlightShoulder: 0.46,
      vignette: 0.28,
      grain: 0.014,
      warmSplit: 0.16,
      coolShadows: 0.07,
      shadowTint: [0.098, 0.082, 0.096],
      highlightTint: [1.00, 0.88, 0.72],
      maxSpeedStreak: 0.022,
      maxChromaticFringe: 0.0018,
      glowGain: 0.045,
      rainDrops: 0.80,
    },
  },
  "downtown-wet-cinema": {
    id: "downtown-wet-cinema",
    label: "Downtown Cinema · Crime Thriller (2900K Crisp Beckmann Puddles)",
    shortLabel: "Downtown Cinema",
    description:
      "Competing Candidate C: Crisp Wust El-Balad urban crime-thriller look with 2900K warm-white & cool-fluorescent storefront separation, Beckmann puddle-core speculars, lighter drizzle, and neutral-cool shadow toe.",
    styleMode: 4,
    isNight: true,
    nightWeight: 1.0,
    rainRate: 0.42,
    wetness: 0.58,
    wetStretch: 1.0,
    beckmann: 1,
    filmRoughnessMax: 0.26,
    lampKelvin: 2900,
    lampIntensity: 25.0,
    proxyGain: 0.92,
    glowGain: 0.021,
    sunColor: 0x9ab4d4,
    sunIntensity: 0.48,
    sunOffset: [-72, 64, 54],
    skySunOffset: [-98, 26, 74],
    skyZenith: 0x0d1624,
    skyUpper: 0x182638,
    skyMid: 0x24364a,
    skyHorizon: 0x354556,
    skyNadir: 0x0d1117,
    sunDiscColor: 0x7d9bbd,
    sunCoreColor: 0xb4cde6,
    sunDisc: 0x7d9bbd,
    sunCore: 0xb4cde6,
    sunScatter: 0.12,
    hemiSkyColor: 0x324761,
    hemiGroundColor: 0x383230,
    hemiIntensity: 0.72,
    rimColor: 0xdce8f5,
    rimIntensity: 0.68,
    corridorFillColor: 0xffe0be,
    corridorFillIntensity: 0.52,
    shadowHex: 0x16202e,
    shadowRgb: [0.086, 0.125, 0.180],
    contactShadowOpacity: 0.82,
    fogColor: 0x223040,
    fogNear: 72,
    fogFar: 390,
    mieColor: 0xd8e4f0,
    mieStrength: 0.19,
    sky: {
      zenith: 0x0d1624,
      upper: 0x182638,
      mid: 0x24364a,
      horizon: 0x354556,
      nadir: 0x0d1117,
      sunDisc: 0x7d9bbd,
      sunCore: 0xb4cde6,
      sunScatter: 0.12,
    },
    clouds: {
      litTop: 0x2f4054,
      midtone: 0x223042,
      underside: 0x151e2b,
      rim: 0x526478,
    },
    lighting: {
      sunColor: 0x9ab4d4,
      sunIntensity: 0.48,
      sunOffset: [-72, 64, 54],
      skySunOffset: [-98, 26, 74],
      hemiSkyColor: 0x324761,
      hemiGroundColor: 0x383230,
      hemiIntensity: 0.72,
      rimColor: 0xdce8f5,
      rimIntensity: 0.68,
      corridorFillColor: 0xffe0be,
      corridorFillIntensity: 0.52,
      shadowHex: 0x16202e,
      shadowRgb: [0.086, 0.125, 0.180],
      contactShadowOpacity: 0.82,
    },
    fog: {
      color: 0x223040,
      near: 72,
      far: 390,
      mieColor: 0xd8e4f0,
      mieStrength: 0.19,
    },
    grade: {
      exposure: 1.15,
      contrast: 1.17,
      saturation: 0.93,
      shadowToe: 0.009,
      highlightShoulder: 0.38,
      vignette: 0.21,
      grain: 0.009,
      warmSplit: 0.07,
      coolShadows: 0.12,
      shadowTint: [0.076, 0.106, 0.152],
      highlightTint: [0.98, 0.96, 0.92],
      maxSpeedStreak: 0.017,
      maxChromaticFringe: 0.0012,
      glowGain: 0.021,
      rainDrops: 0.42,
    },
  },
  "giza-dusk-damp": {
    id: "giza-dusk-damp",
    label: "Giza Twilight · After Rain (Damp Dusk & Sodium Igniting)",
    shortLabel: "Giza Dusk",
    description:
      "Stylized-realistic Greater Cairo twilight right after rainfall: deep indigo zenith meeting copper Nile sunset horizon while early sodium streetlamps & shopfronts reflect in damp asphalt.",
    styleMode: 1,
    isNight: false,
    nightWeight: 0.56,
    rainRate: 0.16,
    wetness: 0.38,
    wetStretch: 1.0,
    beckmann: 0,
    filmRoughnessMax: 0.31,
    lampKelvin: 2500,
    lampIntensity: 18.0,
    proxyGain: 0.62,
    glowGain: 0.016,
    sunColor: 0xffb272,
    sunIntensity: 1.45,
    sunOffset: [-136, 32, 24],
    skySunOffset: [-152, 18, 28],
    skyZenith: 0x233552,
    skyUpper: 0x3f5575,
    skyMid: 0x7c6e72,
    skyHorizon: 0xd6966b,
    skyNadir: 0x262224,
    sunDiscColor: 0xffbe7d,
    sunCoreColor: 0xfff2dc,
    sunDisc: 0xffbe7d,
    sunCore: 0xfff2dc,
    sunScatter: 0.54,
    hemiSkyColor: 0x5d7699,
    hemiGroundColor: 0x5c4338,
    hemiIntensity: 0.72,
    rimColor: 0xffc488,
    rimIntensity: 0.95,
    corridorFillColor: 0xf5c293,
    corridorFillIntensity: 0.68,
    shadowHex: 0x272a3b,
    shadowRgb: [0.153, 0.165, 0.231],
    contactShadowOpacity: 0.78,
    fogColor: 0x566173,
    fogNear: 78,
    fogFar: 410,
    mieColor: 0xf2b47e,
    mieStrength: 0.45,
    sky: {
      zenith: 0x233552,
      upper: 0x3f5575,
      mid: 0x7c6e72,
      horizon: 0xd6966b,
      nadir: 0x262224,
      sunDisc: 0xffbe7d,
      sunCore: 0xfff2dc,
      sunScatter: 0.54,
    },
    clouds: {
      litTop: 0xe8ba96,
      midtone: 0x997c78,
      underside: 0x4f4752,
      rim: 0xffb878,
    },
    lighting: {
      sunColor: 0xffb272,
      sunIntensity: 1.45,
      sunOffset: [-136, 32, 24],
      skySunOffset: [-152, 18, 28],
      hemiSkyColor: 0x5d7699,
      hemiGroundColor: 0x5c4338,
      hemiIntensity: 0.72,
      rimColor: 0xffc488,
      rimIntensity: 0.95,
      corridorFillColor: 0xf5c293,
      corridorFillIntensity: 0.68,
      shadowHex: 0x272a3b,
      shadowRgb: [0.153, 0.165, 0.231],
      contactShadowOpacity: 0.78,
    },
    fog: {
      color: 0x566173,
      near: 78,
      far: 410,
      mieColor: 0xf2b47e,
      mieStrength: 0.45,
    },
    grade: {
      exposure: 1.04,
      contrast: 1.15,
      saturation: 0.92,
      shadowToe: 0.014,
      highlightShoulder: 0.38,
      vignette: 0.20,
      grain: 0.008,
      warmSplit: 0.12,
      coolShadows: 0.09,
      shadowTint: [0.092, 0.096, 0.138],
      highlightTint: [1.00, 0.92, 0.80],
      maxSpeedStreak: 0.018,
      maxChromaticFringe: 0.0013,
      glowGain: 0.016,
      rainDrops: 0.16,
    },
  },
  "cairo-golden-drive": {
    id: "cairo-golden-drive",
    label: "Cairo Golden Daylight (Stylized-Realistic Sunlit Avenue)",
    shortLabel: "Cairo Daylight",
    styleMode: 0,
    isNight: false,
    nightWeight: 0.0,
    rainRate: 0.0,
    wetness: 0.0,
    wetStretch: 1.0,
    beckmann: 0,
    filmRoughnessMax: 0.31,
    lampKelvin: 3000,
    lampIntensity: 0.0,
    proxyGain: 0.0,
    glowGain: 0.004,
    description:
      "Stylized-realistic sunlit Cairo atmosphere: crisp Mediterranean-Cairo azure sky, 32.2° golden directional sun, clear cast shadows on warm tarmac, weathered Mokattam limestone, and non-blown sculpted vehicle clearcoat.",
    sunColor: 0xffe0ac,
    sunIntensity: 3.18,
    sunOffset: [112, 74, -36],
    skySunOffset: [148, 28, -22],
    skyZenith: 0x2665a4,
    skyUpper: 0x4b89c2,
    skyMid: 0x8ab8dc,
    skyHorizon: 0xeadbc4,
    skyNadir: 0x4a4640,
    sunDiscColor: 0xffe4ad,
    sunCoreColor: 0xfffbf2,
    sunDisc: 0xffe4ad,
    sunCore: 0xfffbf2,
    sunScatter: 0.44,
    hemiSkyColor: 0x95b8d4,
    hemiGroundColor: 0x786552,
    hemiIntensity: 0.72,
    rimColor: 0xffe9c4,
    rimIntensity: 1.20,
    corridorFillColor: 0xf6e2c0,
    corridorFillIntensity: 0.90,
    shadowHex: 0x384252,
    shadowRgb: [0.220, 0.259, 0.322],
    contactShadowOpacity: 0.44,
    fogColor: 0xded4c3,
    fogNear: 148,
    fogFar: 620,
    mieColor: 0xf6e0b4,
    mieStrength: 0.36,
    sky: {
      zenith: 0x2665a4,
      upper: 0x4b89c2,
      mid: 0x8ab8dc,
      horizon: 0xeadbc4,
      nadir: 0x4a4640,
      sunDisc: 0xffe4ad,
      sunCore: 0xfffbf2,
      sunScatter: 0.44,
    },
    clouds: {
      litTop: 0xfcf7ec,
      midtone: 0xeee4d4,
      underside: 0xdcd2c2,
      rim: 0xffe2b0,
    },
    lighting: {
      sunColor: 0xffe0ac,
      sunIntensity: 3.18,
      sunOffset: [112, 74, -36],
      skySunOffset: [148, 28, -22],
      hemiSkyColor: 0x95b8d4,
      hemiGroundColor: 0x786552,
      hemiIntensity: 0.72,
      rimColor: 0xffe9c4,
      rimIntensity: 1.20,
      corridorFillColor: 0xf6e2c0,
      corridorFillIntensity: 0.90,
      shadowHex: 0x384252,
      shadowRgb: [0.220, 0.259, 0.322],
      contactShadowOpacity: 0.44,
    },
    fog: {
      color: 0xded4c3,
      near: 148,
      far: 620,
      mieColor: 0xf6e0b4,
      mieStrength: 0.36,
    },
    grade: {
      exposure: 0.92,
      contrast: 1.15,
      saturation: 0.97,
      shadowToe: 0.014,
      highlightShoulder: 0.44,
      vignette: 0.15,
      grain: 0.005,
      warmSplit: 0.06,
      coolShadows: 0.08,
      shadowTint: [0.092, 0.110, 0.144],
      highlightTint: [0.99, 0.97, 0.91],
      maxSpeedStreak: 0.018,
      maxChromaticFringe: 0.0012,
    },
  },
  "zamalek-crisp-morning": {
    id: "zamalek-crisp-morning",
    label: "Zamalek Crisp Morning (31° Boulevard Mediterranean Clarity)",
    shortLabel: "Zamalek Morning",
    styleMode: 0,
    isNight: false,
    nightWeight: 0.0,
    rainRate: 0.0,
    wetness: 0.0,
    proxyGain: 0.0,
    glowGain: 0.004,
    description:
      "Crisp 31.1° oblique Mediterranean morning light down the -X boulevard corridor with alabaster key, cool slate shadows, clear azure-to-limestone sky, and high-visibility charcoal tarmac.",
    sunColor: 0xfff0d4,
    sunIntensity: 3.15,
    sunOffset: [-96, 68, -66],
    skyZenith: 0x2e6499,
    skyUpper: 0x4b82b3,
    skyMid: 0x84acc9,
    skyHorizon: 0xe3dac8,
    skyNadir: 0x4a5058,
    sunDiscColor: 0xfff0c4,
    sunCoreColor: 0xfffdf5,
    sunDisc: 0xfff0c4,
    sunCore: 0xfffdf5,
    sunScatter: 0.40,
    hemiSkyColor: 0x94bad8,
    hemiGroundColor: 0x706355,
    hemiIntensity: 0.72,
    rimColor: 0xfaf0dc,
    rimIntensity: 1.24,
    corridorFillColor: 0xfaf0df,
    corridorFillIntensity: 0.92,
    shadowHex: 0x333e4f,
    shadowRgb: [0.200, 0.243, 0.310],
    contactShadowOpacity: 0.72,
    fogColor: 0xdad4c7,
    fogNear: 120,
    fogFar: 560,
    mieColor: 0xf2e6ce,
    mieStrength: 0.32,
    sky: {
      zenith: 0x2e6499,
      upper: 0x4b82b3,
      mid: 0x84acc9,
      horizon: 0xe3dac8,
      nadir: 0x4a5058,
      sunDisc: 0xfff0c4,
      sunCore: 0xfffdf5,
      sunScatter: 0.40,
    },
    clouds: {
      litTop: 0xfcfaf3,
      midtone: 0xeef0eb,
      underside: 0xe2dcd0,
      rim: 0xfbe8c2,
    },
    lighting: {
      sunColor: 0xfff0d4,
      sunIntensity: 3.15,
      sunOffset: [-96, 68, -66],
      hemiSkyColor: 0x94bad8,
      hemiGroundColor: 0x706355,
      hemiIntensity: 0.72,
      rimColor: 0xfaf0dc,
      rimIntensity: 1.24,
      corridorFillColor: 0xfaf0df,
      corridorFillIntensity: 0.92,
      shadowHex: 0x333e4f,
      shadowRgb: [0.200, 0.243, 0.310],
      contactShadowOpacity: 0.72,
    },
    fog: {
      color: 0xdad4c7,
      near: 120,
      far: 560,
      mieColor: 0xf2e6ce,
      mieStrength: 0.32,
    },
    grade: {
      exposure: 0.96,
      contrast: 1.14,
      saturation: 0.96,
      shadowToe: 0.016,
      highlightShoulder: 0.32,
      vignette: 0.16,
      grain: 0.005,
      warmSplit: 0.04,
      coolShadows: 0.06,
      shadowTint: [0.100, 0.118, 0.148],
      highlightTint: [0.99, 0.98, 0.95],
      maxSpeedStreak: 0.016,
      maxChromaticFringe: 0.0011,
    },
  },
  "mokattam-sunset-contra": {
    id: "mokattam-sunset-contra",
    label: "Mokattam Sunset Contra-Jour (13.3° Boulevard Sunset & Mie Corona)",
    shortLabel: "Mokattam Sunset",
    description:
      "Dramatic 13.3° +X boulevard contra-jour sunset over Mokattam ridges looking directly into a glowing #DRIVE solar orb, radial Mie corona, golden rim-lit rooflines, and bronze asphalt sheen.",
    sunColor: 0xffbc74,
    sunIntensity: 3.35,
    sunOffset: [148, 35, -14],
    skyZenith: 0x3b556e,
    skyUpper: 0x687987,
    skyMid: 0xb89378,
    skyHorizon: 0xf4c488,
    skyNadir: 0x433835,
    sunDiscColor: 0xffcc82,
    sunCoreColor: 0xfffaf0,
    sunDisc: 0xffcc82,
    sunCore: 0xfffaf0,
    sunScatter: 0.86,
    hemiSkyColor: 0x8692a2,
    hemiGroundColor: 0x6b4f3e,
    hemiIntensity: 0.72,
    rimColor: 0xffd296,
    rimIntensity: 1.34,
    corridorFillColor: 0xf5cfa0,
    corridorFillIntensity: 0.96,
    shadowHex: 0x3a303e,
    shadowRgb: [0.227, 0.188, 0.243],
    contactShadowOpacity: 0.72,
    fogColor: 0xe6bc8c,
    fogNear: 82,
    fogFar: 430,
    mieColor: 0xffd6a4,
    mieStrength: 0.72,
    sky: {
      zenith: 0x3b556e,
      upper: 0x687987,
      mid: 0xb89378,
      horizon: 0xf4c488,
      nadir: 0x433835,
      sunDisc: 0xffcc82,
      sunCore: 0xfffaf0,
      sunScatter: 0.86,
    },
    clouds: {
      litTop: 0xfff2dc,
      midtone: 0xebd4ba,
      underside: 0xdfd3c0,
      rim: 0xffc47c,
    },
    lighting: {
      sunColor: 0xffbc74,
      sunIntensity: 3.35,
      sunOffset: [148, 35, -14],
      hemiSkyColor: 0x8692a2,
      hemiGroundColor: 0x6b4f3e,
      hemiIntensity: 0.72,
      rimColor: 0xffd296,
      rimIntensity: 1.34,
      corridorFillColor: 0xf5cfa0,
      corridorFillIntensity: 0.96,
      shadowHex: 0x3a303e,
      shadowRgb: [0.227, 0.188, 0.243],
      contactShadowOpacity: 0.72,
    },
    fog: {
      color: 0xe6bc8c,
      near: 82,
      far: 430,
      mieColor: 0xffd6a4,
      mieStrength: 0.72,
    },
    grade: {
      exposure: 1.00,
      contrast: 1.14,
      saturation: 0.93,
      shadowToe: 0.018,
      highlightShoulder: 0.36,
      vignette: 0.20,
      grain: 0.007,
      warmSplit: 0.13,
      coolShadows: 0.09,
      shadowTint: [0.112, 0.094, 0.128],
      highlightTint: [1.00, 0.92, 0.80],
      maxSpeedStreak: 0.020,
      maxChromaticFringe: 0.0014,
    },
  },
});

const LEGACY_DRIVE_CANDIDATE_ALIASES = Object.freeze({
  "clean-daylight": "zamalek-crisp-morning",
  "warm-golden-hour": "mokattam-sunset-contra",
  "balanced-warm-cool": "cairo-golden-drive",
});

const DRIVE_CANDIDATE_LIST = Object.freeze([
  DRIVE_CANDIDATES["cairo-golden-drive"],
  DRIVE_CANDIDATES["zamalek-crisp-morning"],
  DRIVE_CANDIDATES["mokattam-sunset-contra"],
  DRIVE_CANDIDATES["giza-dusk-damp"],
  DRIVE_CANDIDATES["cairo-noir-rain-2am"],
  DRIVE_CANDIDATES["giza-sodium-downpour"],
  DRIVE_CANDIDATES["downtown-wet-cinema"],
]);

export function getDriveCandidate(id = DEFAULT_DRIVE_CANDIDATE_ID) {
  if (typeof id === "string") {
    if (Object.hasOwn(DRIVE_CANDIDATES, id)) {
      return DRIVE_CANDIDATES[id];
    }
    const aliased = LEGACY_DRIVE_CANDIDATE_ALIASES[id];
    if (aliased && Object.hasOwn(DRIVE_CANDIDATES, aliased)) {
      return DRIVE_CANDIDATES[aliased];
    }
  }
  return DRIVE_CANDIDATES[DEFAULT_DRIVE_CANDIDATE_ID];
}

export function listDriveCandidates() {
  return DRIVE_CANDIDATE_LIST;
}

/**
 * Shared Retro-Automotive UI & Minimap Theme Tokens
 * (Matte asphalt-espresso surfaces, warm sandstone borders, Signal Orange, Rally Amber, Wayfinding Sage).
 */
export const DRIVE_UI_TOKENS = Object.freeze({
  // Industrial Charcoal-Amber Egyptian Neo-Noir UI & Minimap Theme Tokens
  panelBg: "#141312",
  panelBgElevated: "#1d1b19",
  panelBorderCyan: "#c9b89c",
  panelBorderGold: "#eba438",
  panelBorderCoral: "#e04832",
  panelBorderMint: "#16c784",
  textPrimary: "#f4eee4",
  textSecondary: "#b5a894",

  panelBorderSandstone: "#c9b89c",
  panelBorderSubtle: "#302c28",
  accentSignalOrange: "#e05528",
  accentRallyAmber: "#eba438",
  accentWayfindingSage: "#16c784",
  accentDangerRed: "#e04832",
  accentPoliceBlue: "#3b82f6",
  badgeBg: "#24211e",
  gaugeTrackBg: "#2a2723",

  // Dark Neo-Noir Urban Tactical Minimap Hierarchy
  minimapGround: "#161920",
  minimapAvenue: "#2f3644",
  minimapAvenueEdge: "#4a5568",
  minimapStreet: "#252b36",
  minimapRoute: "#eba438",
  minimapHazard: "#ef4444",
  minimapPlayer: "#fffaf0",
  minimapPlayerStroke: "#0d0f14",
  minimapPlayerAccent: "#eba438",
  minimapPolice: "#3b82f6",
  minimapPoliceAlt: "#ef4444",
  minimapTraffic: "#cbd5e1",
  minimapTruck: "#f59e0b",
  minimapPedestrian: "#10b981",
  minimapParked: "#64748b",
});

export const CEL_UI_TOKENS = DRIVE_UI_TOKENS;

/**
 * Generates a smooth LinearFilter 8-stop soft stylized ramp (DataTexture)
 * replacing the legacy harsh 4-band NearestFilter cartoon step map so any
 * remaining MeshToonMaterial or custom ramp caller transitions smoothly.
 */
let sharedStylizedGradientMap = null;
export function getSharedCelGradientMap() {
  if (sharedStylizedGradientMap) return sharedStylizedGradientMap;
  // 8 smooth stops from lifted cool-slate shadow (#465266) -> neutral penumbra -> sunlit ivory (#fff7e8)
  const stops = new Uint8Array([
    70, 82, 102, 255,
    92, 103, 121, 255,
    120, 129, 143, 255,
    152, 158, 166, 255,
    184, 186, 188, 255,
    214, 211, 204, 255,
    238, 231, 219, 255,
    255, 247, 232, 255,
  ]);
  const tex = new THREE.DataTexture(stops, 8, 1, THREE.RGBAFormat);
  tex.name = "drive-8stop-soft-stylized-ramp";
  tex.minFilter = THREE.LinearFilter;
  tex.magFilter = THREE.LinearFilter;
  tex.wrapS = THREE.ClampToEdgeWrapping;
  tex.wrapT = THREE.ClampToEdgeWrapping;
  tex.generateMipmaps = false;
  tex.needsUpdate = true;
  sharedStylizedGradientMap = tex;
  return tex;
}

export const getSharedDriveGradientMap = getSharedCelGradientMap;

