/**
 * Authoritative Greater Cairo & Giza District, Street Naming, Storefront Signage,
 * Navigation Destination, and Skyline Landmark Registry (`ya-rab-ostorha.cairo-districts.v1`).
 *
 * Pure deterministic metadata & Canvas2D RTL signage helper.
 * Zero mutation to World physics, collision footprints, or RL RNG streams.
 */

function deepFreeze(obj) {
  if (!obj || typeof obj !== "object" || Object.isFrozen(obj)) return obj;
  Object.freeze(obj);
  for (const key of Object.keys(obj)) {
    deepFreeze(obj[key]);
  }
  return obj;
}

export function fnv1a32(value) {
  let state = 2166136261;
  const s = String(value ?? "");
  for (let i = 0; i < s.length; i++) {
    state = Math.imul(state ^ s.charCodeAt(i), 16777619);
  }
  return state >>> 0;
}

export function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), a | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export function rngForSite(siteId, salt = "default") {
  return mulberry32(fnv1a32(`${siteId}|${salt}`));
}

export function hexToInt(hex) {
  if (typeof hex === "number") return hex >>> 0;
  const clean = String(hex ?? "#000000").replace(/^#/, "");
  const parsed = Number.parseInt(clean, 16);
  return Number.isFinite(parsed) ? parsed : 0;
}

export const CAIRO_MAP_BOUNDS = Object.freeze({
  minX: -520,
  maxX: 420,
  minZ: -420,
  maxZ: 360,
  areaM2: 733200,
  blendWidthM: 18,
});

/**
 * 12 axis-aligned half-open tiles [minX, maxX) x [minZ, maxZ) partitioning
 * [-520, 420] x [-420, 360] (733,200 m^2) with 0 gaps and 0 overlaps.
 */
export const CAIRO_DISTRICT_TILES = deepFreeze([
  { d: "tahrir-plaza", minX: -330, maxX: -128, minZ: -160, maxZ: -75 },
  { d: "qasr-west", minX: -520, maxX: -330, minZ: -160, maxZ: -75 },
  { d: "qasr-west", minX: -520, maxX: -232, minZ: -75, maxZ: 360 },
  { d: "talaat-corridor", minX: -232, maxX: -128, minZ: -75, maxZ: 90 },
  { d: "talaat-corridor", minX: -128, maxX: -66, minZ: -112, maxZ: 90 },
  { d: "historic-quarter", minX: -66, maxX: 78, minZ: -112, maxZ: 90 },
  { d: "khan-bazaar", minX: 78, maxX: 420, minZ: -112, maxZ: 90 },
  { d: "khan-bazaar", minX: 250, maxX: 420, minZ: 90, maxZ: 360 },
  { d: "ramses-approach", minX: -232, maxX: 250, minZ: 90, maxZ: 360 },
  { d: "garden-south", minX: -520, maxX: 28, minZ: -420, maxZ: -160 },
  { d: "garden-south", minX: -128, maxX: 28, minZ: -160, maxZ: -112 },
  { d: "citadel-approach", minX: 28, maxX: 420, minZ: -420, maxZ: -112 },
]);

export const CAIRO_LIGHT_KINDS = deepFreeze({
  hps2000: { kelvin: 2000, hex: "#ff8a1c", int: 0xff8a1c, intensity: 1.0 },
  hps2200: { kelvin: 2200, hex: "#ff9a30", int: 0xff9a30, intensity: 1.0 },
  led3000: { kelvin: 3000, hex: "#ffb16e", int: 0xffb16e, intensity: 1.1 },
  led4000: { kelvin: 4000, hex: "#ffcea6", int: 0xffcea6, intensity: 1.2 },
  led5000: { kelvin: 5000, hex: "#ffe4ce", int: 0xffe4ce, intensity: 1.3 },
  led6500: { kelvin: 6500, hex: "#f2f6ff", int: 0xf2f6ff, intensity: 1.3 },
  mh4200: { kelvin: 4200, hex: "#f3efe0", int: 0xf3efe0, intensity: 1.8 },
  fluor4000: { kelvin: 4000, hex: "#eaf6dc", int: 0xeaf6dc, intensity: 1.4 },
  fluor6500: { kelvin: 6500, hex: "#dfe9ff", int: 0xdfe9ff, intensity: 1.4 },
  tungsten2700: { kelvin: 2700, hex: "#ffa757", int: 0xffa757, intensity: 1.0 },
  tungsten2400: { kelvin: 2400, hex: "#ff9a3c", int: 0xff9a3c, intensity: 1.6 },
  cfl2700: { kelvin: 2700, hex: "#ffb36b", int: 0xffb36b, intensity: 0.9 },
  pharmacyGreen: { kelvin: 5200, hex: "#12d27a", int: 0x12d27a, intensity: 1.8 },
  mosqueGreen: { kelvin: 5200, hex: "#19e36b", int: 0x19e36b, intensity: 1.6 },
  neonRed: { kelvin: 2400, hex: "#e3342f", int: 0xe3342f, intensity: 1.2 },
  neonMagenta: { kelvin: 3800, hex: "#c4379f", int: 0xc4379f, intensity: 0.85 },
  ledBlueWhite: { kelvin: 6800, hex: "#7fd1ff", int: 0x7fd1ff, intensity: 1.1 },
  tvBlue: { kelvin: 7200, hex: "#6fa8ff", int: 0x6fa8ff, intensity: 0.9 },
  weldArc: { kelvin: 8500, hex: "#bfe3ff", int: 0xbfe3ff, intensity: 2.8 },
  ember: { kelvin: 1850, hex: "#ff6a1a", int: 0xff6a1a, intensity: 1.8 },
  stairwellCFL: { kelvin: 4100, hex: "#d4e6a5", int: 0xd4e6a5, intensity: 0.8 },
  aviationRed: { kelvin: 2000, hex: "#ff2a1a", int: 0xff2a1a, intensity: 2.0 },
});

export const CAIRO_DISTRICTS = deepFreeze([
  {
    id: "tahrir-plaza",
    priority: 1,
    nameAr: "ميدان التحرير – وسط البلد",
    shortAr: "وسط البلد",
    nameEn: "Tahrir Plaza · Wust El-Balad",
    shortEn: "Tahrir Downtown",
    typologyMix: { KHD: 0.42, MOD: 0.30, HI: 0.16, ART: 0.12 },
    floors: { min: 6, typical: 8, max: 12 },
    palette: {
      facades: [0xc9bda1, 0xd2c8ae, 0xbfb398, 0xcbbfa4, 0xcbbd9e],
      trim: 0xe2d8c0,
      shutters: [0x4f5f4a, 0x5a4333, 0x6a7d86],
      ironwork: 0x232426,
      rollShutter: [0x6c7377, 0x2f5379, 0x355b45],
      brick: 0x9c4a35,
    },
    rules: {
      unfinishedTopFloor: { prob: 0, forbidden: true },
      rebarStarters: { prob: 0, forbidden: true },
      bareSideWall: { prob: 0, forbidden: true },
      cableBundlesPer100m: 2.0,
      rollingShutterShare: 0.62,
      windowLitShare: 0.12,
      shopOpen2amShare: 0.32,
      infillTarget: 6,
    },
    lampColorHex: 0xffad5c,
    accentHex: 0x12d27a,
  },
  {
    id: "qasr-west",
    priority: 2,
    nameAr: "كورنيش قصر النيل",
    shortAr: "كورنيش النيل",
    nameEn: "Qasr El-Nil Corniche",
    shortEn: "Nile Corniche",
    typologyMix: { HI: 0.30, MOD: 0.26, KHD: 0.22, ART: 0.22 },
    floors: { min: 8, typical: 11, max: 15 },
    palette: {
      facades: [0xcfc5ae, 0xc4baa3, 0xbfb9a8, 0xa7a59d, 0xb8b4a6],
      trim: 0xd8d0be,
      shutters: [0x4f5f4a, 0x3e4d56],
      ironwork: 0x232426,
      rollShutter: [0x58626b, 0x2f5379],
      brick: 0x9c4a35,
    },
    rules: {
      unfinishedTopFloor: { prob: 0, forbidden: true },
      rebarStarters: { prob: 0, forbidden: true },
      bareSideWall: { prob: 0, forbidden: true },
      cableBundlesPer100m: 1.0,
      rollingShutterShare: 0.35,
      windowLitShare: 0.22,
      shopOpen2amShare: 0.34,
      infillTarget: 14,
    },
    lampColorHex: 0xffcea6,
    accentHex: 0xffcf8a,
  },
  {
    id: "talaat-corridor",
    priority: 3,
    nameAr: "محور طلعت حرب الخديوي",
    shortAr: "طلعت حرب",
    nameEn: "Talaat Harb Khedivial Corridor",
    shortEn: "Talaat Harb",
    typologyMix: { KHD: 0.58, MOD: 0.24, ART: 0.18 },
    floors: { min: 6, typical: 7, max: 9 },
    palette: {
      facades: [0xc4b89c, 0xb9ad92, 0xcfc3a7, 0xcdbf9f, 0xaa9f86],
      trim: 0xe2d8c0,
      shutters: [0x4f5f4a, 0x5a4333, 0x6a7d86],
      ironwork: 0x232426,
      rollShutter: [0x6c7377, 0x2f5379, 0x6a2b2a],
      brick: 0x9c4a35,
    },
    rules: {
      unfinishedTopFloor: { prob: 0, forbidden: true },
      rebarStarters: { prob: 0, forbidden: true },
      bareSideWall: { prob: 0, forbidden: true },
      cableBundlesPer100m: 2.4,
      rollingShutterShare: 0.68,
      windowLitShare: 0.14,
      shopOpen2amShare: 0.35,
      infillTarget: 14,
    },
    lampColorHex: 0xffa642,
    accentHex: 0xe3342f,
  },
  {
    id: "historic-quarter",
    priority: 4,
    nameAr: "حارة النور الشعبية",
    shortAr: "حارة النور",
    nameEn: "Haret El-Nour · Popular Quarter",
    shortEn: "Haret El-Nour",
    typologyMix: { POP: 0.68, MOD: 0.18, KHD: 0.08, ISL: 0.06 },
    floors: { min: 4, typical: 5, max: 7 },
    palette: {
      facades: [0xcdbb98, 0xc7b08c, 0xa24c34, 0xb4bfb0, 0xa8a49a, 0xb99878],
      trim: 0xd8d3c4,
      shutters: [0x4f5f4a, 0x5a4333, 0x3f4a52],
      ironwork: 0x2c2d2f,
      rollShutter: [0x6c7377, 0x2f5379, 0x355b45, 0x6a2b2a],
      brick: 0x9e4832,
    },
    rules: {
      unfinishedTopFloor: { prob: 0.42, forbidden: false },
      rebarStarters: { prob: 0.55, forbidden: false },
      bareSideWall: { prob: 0.35, forbidden: false },
      cableBundlesPer100m: 3.2,
      rollingShutterShare: 0.68,
      windowLitShare: 0.18,
      shopOpen2amShare: 0.36,
      infillTarget: 36,
    },
    lampColorHex: 0xff9224,
    accentHex: 0xffa757,
  },
  {
    id: "khan-bazaar",
    priority: 5,
    nameAr: "سوق خان الخليلي والأزهر",
    shortAr: "خان الخليلي",
    nameEn: "Khan El-Khalili & Azhar Souq",
    shortEn: "Khan Souq",
    typologyMix: { POP: 0.34, ISL: 0.20, MOD: 0.18, WHO: 0.16, KHD: 0.12 },
    floors: { min: 3, typical: 4, max: 6 },
    palette: {
      facades: [0xc2ae88, 0xb79a73, 0xcdbb98, 0xa55a3d, 0xc9a28b],
      trim: 0xd9ccaf,
      shutters: [0x5a4333, 0x4f5f4a],
      ironwork: 0x2c2d2f,
      rollShutter: [0x355b45, 0x6a2b2a, 0x6c7377],
      brick: 0x8f432f,
    },
    rules: {
      unfinishedTopFloor: { prob: 0.24, forbidden: false },
      rebarStarters: { prob: 0.30, forbidden: false },
      bareSideWall: { prob: 0.20, forbidden: false },
      cableBundlesPer100m: 2.6,
      rollingShutterShare: 0.72,
      windowLitShare: 0.12,
      shopOpen2amShare: 0.28,
      infillTarget: 32,
    },
    lampColorHex: 0xff9a30,
    accentHex: 0x19e36b,
  },
  {
    id: "ramses-approach",
    priority: 6,
    nameAr: "ميدان رمسيس ومحيط المحطة",
    shortAr: "ميدان رمسيس",
    nameEn: "Ramses Station & Flyover Hub",
    shortEn: "Ramses Hub",
    typologyMix: { MOD: 0.34, POP: 0.34, KHD: 0.14, WHO: 0.10, HI: 0.08 },
    floors: { min: 5, typical: 7, max: 9 },
    palette: {
      facades: [0xc4b79d, 0xb9b3a6, 0xa8a49a, 0xc6a98f, 0xa9b5ad],
      trim: 0xd8d3c4,
      shutters: [0x6a7d86, 0x4f5f4a],
      ironwork: 0x2c2d2f,
      rollShutter: [0x2f5379, 0x6c7377, 0x355b45],
      brick: 0x9e4832,
    },
    rules: {
      unfinishedTopFloor: { prob: 0.22, forbidden: false },
      rebarStarters: { prob: 0.34, forbidden: false },
      bareSideWall: { prob: 0.25, forbidden: false },
      cableBundlesPer100m: 2.2,
      rollingShutterShare: 0.65,
      windowLitShare: 0.16,
      shopOpen2amShare: 0.38,
      infillTarget: 26,
    },
    lampColorHex: 0xffbd7a,
    accentHex: 0xf3efe0,
  },
  {
    id: "garden-south",
    priority: 7,
    nameAr: "جاردن سيتي والمنيرة",
    shortAr: "جاردن سيتي",
    nameEn: "Garden City & Qasr El-Aini",
    shortEn: "Garden City",
    typologyMix: { VLA: 0.34, MOD: 0.30, ART: 0.20, KHD: 0.16 },
    floors: { min: 3, typical: 5, max: 7 },
    palette: {
      facades: [0xd8c7a3, 0xcdbd9f, 0xd3c4a4, 0xc8b995, 0xbfc9bb],
      trim: 0xeee6d3,
      shutters: [0x44604a, 0x5a4333],
      ironwork: 0x212326,
      rollShutter: [0x5d645e, 0x6c7377],
      brick: 0x9c4a35,
    },
    rules: {
      unfinishedTopFloor: { prob: 0, forbidden: true },
      rebarStarters: { prob: 0, forbidden: true },
      bareSideWall: { prob: 0, forbidden: true },
      cableBundlesPer100m: 1.2,
      rollingShutterShare: 0.30,
      windowLitShare: 0.10,
      shopOpen2amShare: 0.24,
      infillTarget: 16,
    },
    lampColorHex: 0xffa43b,
    accentHex: 0x12d27a,
  },
  {
    id: "citadel-approach",
    priority: 8,
    nameAr: "حي الحرفيين وسفح القلعة",
    shortAr: "ميدان الورش والقلعة",
    nameEn: "El-Herafieen Workshops & Citadel Ridge",
    shortEn: "Workshops & Citadel",
    typologyMix: { WRK: 0.46, POP: 0.30, MOD: 0.14, ISL: 0.10 },
    floors: { min: 2, typical: 3, max: 5 },
    palette: {
      facades: [0xa39f96, 0x9c978c, 0xa24c34, 0xc2ae88, 0xcdbb98],
      trim: 0xcbbf9f,
      shutters: [0x3f4a52, 0x5a4333],
      ironwork: 0x2c2d2f,
      rollShutter: [0x2f5379, 0x355b45, 0x6a2b2a, 0x6c7377],
      brick: 0x94422d,
    },
    rules: {
      unfinishedTopFloor: { prob: 0.36, forbidden: false },
      rebarStarters: { prob: 0.48, forbidden: false },
      bareSideWall: { prob: 0.60, forbidden: false },
      cableBundlesPer100m: 2.2,
      rollingShutterShare: 0.78,
      windowLitShare: 0.09,
      shopOpen2amShare: 0.34,
      infillTarget: 30,
    },
    lampColorHex: 0xff8f24,
    accentHex: 0xbfe3ff,
  },
]);

export const CAIRO_DISTRICT_BY_ID = Object.freeze(
  Object.fromEntries(CAIRO_DISTRICTS.map((d) => [d.id, d])),
);

export function districtAt(x = 0, z = 0) {
  const cx = Math.min(Math.max(Number(x) || 0, CAIRO_MAP_BOUNDS.minX), CAIRO_MAP_BOUNDS.maxX - 1e-6);
  const cz = Math.min(Math.max(Number(z) || 0, CAIRO_MAP_BOUNDS.minZ), CAIRO_MAP_BOUNDS.maxZ - 1e-6);
  for (let i = 0; i < CAIRO_DISTRICT_TILES.length; i++) {
    const t = CAIRO_DISTRICT_TILES[i];
    if (cx >= t.minX && cx < t.maxX && cz >= t.minZ && cz < t.maxZ) {
      return t.d;
    }
  }
  return "tahrir-plaza";
}

export function resolveCairoDistrict(x = 0, z = 0) {
  return CAIRO_DISTRICT_BY_ID[districtAt(x, z)] ?? CAIRO_DISTRICTS[0];
}

export function canHaveUnfinishedBrickOrRebar(x, z, styleDistrictId = null) {
  const tileDist = resolveCairoDistrict(x, z);
  if (tileDist.rules.unfinishedTopFloor.forbidden || tileDist.rules.rebarStarters.forbidden) {
    return false;
  }
  if (styleDistrictId) {
    const styleDist = CAIRO_DISTRICT_BY_ID[styleDistrictId];
    if (styleDist && (styleDist.rules.unfinishedTopFloor.forbidden || styleDist.rules.rebarStarters.forbidden)) {
      return false;
    }
  }
  return true;
}

/**
 * All 32 driving roads mapped to authentic Egyptian Arabic & transliterated street names.
 */
export const CAIRO_ROADS_AR = deepFreeze([
  { id: "nile-west-boulevard", nameAr: "كورنيش الجزيرة", translit: "Kornish el-Gezira", nameEn: "Gezira Corniche", plate: "enamel-green", curb: "black-white" },
  { id: "opera-avenue", nameAr: "شارع دار الأوبرا", translit: "Sharia Dar el-Opera", nameEn: "Opera House St", plate: "enamel-blue", curb: "black-white" },
  { id: "corniche-avenue", nameAr: "كورنيش النيل", translit: "Kornish el-Nil", nameEn: "Nile Corniche", plate: "enamel-green", curb: "black-white" },
  { id: "civic-avenue", nameAr: "شارع مجلس الشعب", translit: "Sharia Maglis el-Shaab", nameEn: "Maglis El-Shaab St", plate: "enamel-blue", curb: "black-white" },
  { id: "gateway-avenue", nameAr: "شارع الجمهورية", translit: "Sharia el-Gomhoureya", nameEn: "El-Gomhoureya St", plate: "enamel-blue", curb: "black-white" },
  { id: "bab-el-louk-link", nameAr: "شارع باب اللوق", translit: "Sharia Bab el-Louk", nameEn: "Bab El-Louk St", plate: "enamel-blue", curb: "black-white-faded" },
  { id: "khan-market-street", nameAr: "شارع المعز", translit: "Sharia el-Moez", nameEn: "Al-Muizz St", plate: "enamel-blue", curb: "black-white-faded" },
  { id: "azhar-avenue", nameAr: "شارع الأزهر", translit: "Sharia el-Azhar", nameEn: "Al-Azhar St", plate: "enamel-blue", curb: "black-white" },
  { id: "abbassia-avenue", nameAr: "شارع العباسية", translit: "Sharia el-Abbasseya", nameEn: "Abbassia St", plate: "enamel-blue", curb: "black-white" },
  { id: "citadel-east-ring", nameAr: "طريق صلاح سالم", translit: "Tariq Salah Salem", nameEn: "Salah Salem Rd", plate: "enamel-green", curb: "black-white" },
  { id: "south-ring-arterial", nameAr: "الطريق الدائري الجنوبي", translit: "el-Tariq el-Da'iri", nameEn: "Southern Ring Rd", plate: "enamel-green", curb: "black-white" },
  { id: "garden-city-avenue", nameAr: "شارع جاردن سيتي", translit: "Sharia Garden City", nameEn: "Garden City St", plate: "enamel-blue", curb: "black-white" },
  { id: "qasr-el-aini-collector", nameAr: "شارع القصر العيني", translit: "Sharia el-Qasr el-Aini", nameEn: "Qasr El-Aini St", plate: "enamel-blue", curb: "black-white-faded" },
  { id: "tahrir-boulevard", nameAr: "شارع التحرير", translit: "Sharia el-Tahrir", nameEn: "Tahrir St", plate: "enamel-blue", curb: "black-white" },
  { id: "station-avenue", nameAr: "شارع الشيخ ريحان", translit: "Sharia el-Sheikh Rihan", nameEn: "Sheikh Rihan St", plate: "enamel-blue", curb: "black-white" },
  { id: "souq-collector", nameAr: "شارع التوفيقية", translit: "Sharia el-Tawfikeya", nameEn: "Tawfikeya St", plate: "enamel-blue", curb: "black-white-faded" },
  { id: "university-avenue", nameAr: "شارع الجامعة", translit: "Sharia el-Gam'a", nameEn: "University St", plate: "enamel-blue", curb: "black-white" },
  { id: "hussein-collector", nameAr: "شارع الحسين", translit: "Sharia el-Hussein", nameEn: "Al-Hussein St", plate: "enamel-blue", curb: "black-white-faded" },
  { id: "clot-bey-avenue", nameAr: "شارع كلوت بك", translit: "Sharia Clot Bey", nameEn: "Clot Bey St", plate: "enamel-blue", curb: "black-white" },
  { id: "ramses-north-arterial", nameAr: "شارع الجيش", translit: "Sharia el-Geish", nameEn: "El-Geish St", plate: "enamel-green", curb: "black-white" },
  { id: "qasr-diagonal", nameAr: "شارع قصر النيل", translit: "Sharia Qasr el-Nil", nameEn: "Qasr El-Nil St", plate: "enamel-blue", curb: "black-white" },
  { id: "talaat-diagonal", nameAr: "شارع طلعت حرب", translit: "Sharia Talaat Harb", nameEn: "Talaat Harb St", plate: "enamel-blue", curb: "black-white" },
  { id: "ramses-diagonal", nameAr: "شارع رمسيس", translit: "Sharia Ramses", nameEn: "Ramses St", plate: "enamel-blue", curb: "black-white" },
  { id: "bazaar-slash", nameAr: "شارع الغورية", translit: "Sharia el-Ghoureya", nameEn: "Al-Ghouriya St", plate: "enamel-blue-small", curb: "black-white-faded" },
  { id: "citadel-diagonal", nameAr: "شارع القلعة", translit: "Sharia el-Qala'a", nameEn: "El-Qala'a St", plate: "enamel-blue", curb: "black-white" },
  { id: "entry-local", nameAr: "شارع النور", translit: "Sharia el-Nour", nameEn: "El-Nour St", plate: "enamel-blue-small", curb: "concrete-whitewash" },
  { id: "west-local", nameAr: "شارع الأمل", translit: "Sharia el-Amal", nameEn: "El-Amal St", plate: "enamel-blue-small", curb: "concrete-whitewash" },
  { id: "school-local", nameAr: "شارع المدرسة", translit: "Sharia el-Madrasa", nameEn: "School St", plate: "enamel-blue-small", curb: "concrete-whitewash" },
  { id: "east-connector", nameAr: "شارع السلام", translit: "Sharia el-Salam", nameEn: "El-Salam St", plate: "enamel-blue-small", curb: "concrete-whitewash" },
  { id: "market-local", nameAr: "شارع الفرن", translit: "Sharia el-Forn", nameEn: "El-Forn St", plate: "enamel-blue-small", curb: "concrete-whitewash" },
  { id: "alley-west", nameAr: "حارة النور", translit: "Haret el-Nour", nameEn: "Haret El-Nour Alley", plate: "alley-painted", curb: "concrete-whitewash" },
  { id: "alley-east", nameAr: "عطفة الورد", translit: "Atfet el-Ward", nameEn: "Atfet El-Ward Lane", plate: "alley-painted", curb: "concrete-whitewash" },
]);

export const CAIRO_ROAD_BY_ID = Object.freeze(
  Object.fromEntries(CAIRO_ROADS_AR.map((r) => [r.id, r])),
);

export function resolveCairoRoad(roadId) {
  if (!roadId) return null;
  if (CAIRO_ROAD_BY_ID[roadId]) return CAIRO_ROAD_BY_ID[roadId];
  return null;
}

/**
 * 32 Authentic Egyptian Arabic Storefront & Signage Entries.
 */
export const CAIRO_STOREFRONT_SIGNAGE = deepFreeze([
  { id: "ahwa-el-moallem", slot: 0, titleAr: "قهوة المعلم", subtitleAr: "شاي وقهوة وشيشة · طاولة ودومينو", latin: "COFFEE HOUSE", category: "cafe", districts: ["historic-quarter", "khan-bazaar", "citadel-approach", "ramses-approach"], board: { bg: "#5b2f27", text: "#f1e4c8", border: "#c9a45c", accent: "#2f6b45" }, glow: { hex: "#ffb15a", intensity: 1.15 }, openAt2am: 0.75, shutterPaint: "#6c7377" },
  { id: "asir-el-qasab", slot: 1, titleAr: "عصير القصب", subtitleAr: "قصب طازة · ليمون · جوافة", latin: "FRESH CANE JUICE", category: "juice", districts: ["tahrir-plaza", "qasr-west", "talaat-corridor", "khan-bazaar", "ramses-approach"], board: { bg: "#1f6b3a", text: "#fff3b0", border: "#f2f2e8", accent: "#c2399f" }, glow: { hex: "#c4379f", intensity: 0.85 }, openAt2am: 0.65, shutterPaint: "#355b45" },
  { id: "maqha-el-odaba", slot: 2, titleAr: "مقهى الأدباء", subtitleAr: "شاي بالنعناع · قهوة تركي · مشروبات", latin: "LITERARY CAFE", category: "cafe", districts: ["tahrir-plaza", "talaat-corridor", "qasr-west"], board: { bg: "#1e2a32", text: "#e8d9b4", border: "#b08a3e", accent: "#7a1f2b" }, glow: { hex: "#ffc27a", intensity: 0.95 }, openAt2am: 0.50, shutterPaint: "#2f5379" },
  { id: "sahlab-wi-shay", slot: 3, titleAr: "سحلب وشاي", subtitleAr: "سحلب بالمكسرات · شاي بالنعناع", latin: "SAHLAB & TEA", category: "hot-drinks", districts: ["qasr-west", "tahrir-plaza", "ramses-approach"], board: { bg: "#3a2a1f", text: "#ffe7b8", border: "#d9a441", accent: "#c43a31" }, glow: { hex: "#ffa53a", intensity: 0.95 }, openAt2am: 0.80, shutterPaint: "#6a2b2a" },
  { id: "batata-w-dorra", slot: 4, titleAr: "بطاطا ودرة مشوية", subtitleAr: "على الفحم · سخنة وطازة", latin: "ROASTED SWEET POTATO", category: "street-food", districts: ["qasr-west", "historic-quarter", "ramses-approach"], board: { bg: "#2a2623", text: "#ffd9a0", border: "#e0833a", accent: "#ff6a1a" }, glow: { hex: "#ff6a1a", intensity: 1.50 }, openAt2am: 0.60, shutterPaint: "#6c7377" },
  { id: "kosheri-el-hara", slot: 5, titleAr: "كشري الحارة", subtitleAr: "أرز ومكرونة وعدس · دقة وشطة", latin: "KOSHARY", category: "food", districts: ["tahrir-plaza", "talaat-corridor", "historic-quarter", "ramses-approach"], board: { bg: "#b3261e", text: "#fff6e0", border: "#f2c230", accent: "#ffffff" }, glow: { hex: "#eaf6dc", intensity: 1.35 }, openAt2am: 0.50, shutterPaint: "#6a2b2a" },
  { id: "fuul-wi-taamiya-el-aseel", slot: 6, titleAr: "فول وطعمية الأصيل", subtitleAr: "فول مدمس · طعمية سخنة · عيش طازة", latin: "FOUL & TAAMEYA", category: "food", districts: ["historic-quarter", "khan-bazaar", "ramses-approach", "citadel-approach"], board: { bg: "#2f5d2a", text: "#fff1c2", border: "#e7c24a", accent: "#c0392b" }, glow: { hex: "#ffe3a0", intensity: 1.15 }, openAt2am: 0.55, shutterPaint: "#355b45" },
  { id: "fern-el-aish-el-baladi", slot: 7, titleAr: "فرن العيش البلدي", subtitleAr: "عيش بلدي طازة طول الليل", latin: "BALADI BAKERY", category: "bakery", districts: ["historic-quarter", "khan-bazaar", "ramses-approach", "citadel-approach", "garden-south"], board: { bg: "#6b3f1f", text: "#fff0d0", border: "#e0a24a", accent: "#d86a1f" }, glow: { hex: "#ff9a3c", intensity: 1.65 }, openAt2am: 0.90, shutterPaint: "#6c7377" },
  { id: "hawawshi-wi-kebda", slot: 8, titleAr: "حواوشي وكبدة الريس", subtitleAr: "حواوشي · كبدة · سجق على الفحم", latin: "GRILL & HAWAWSHI", category: "food", districts: ["historic-quarter", "khan-bazaar", "ramses-approach"], board: { bg: "#7a1f1b", text: "#ffe9c4", border: "#d9a441", accent: "#ff7a1f" }, glow: { hex: "#ffb15a", intensity: 1.25 }, openAt2am: 0.55, shutterPaint: "#6a2b2a" },
  { id: "halawany-el-farha", slot: 9, titleAr: "حلواني الفرحة", subtitleAr: "كنافة · بسبوسة · بلح الشام", latin: "ORIENTAL SWEETS", category: "sweets", districts: ["talaat-corridor", "tahrir-plaza", "khan-bazaar", "garden-south"], board: { bg: "#f1e3c6", text: "#6b1f3a", border: "#c9962e", accent: "#d94f7a" }, glow: { hex: "#fff0d6", intensity: 1.00 }, openAt2am: 0.45, shutterPaint: "#6c7377" },
  { id: "gazzar-el-haj", slot: 10, titleAr: "جزارة الحاج", subtitleAr: "لحوم بلدي · كبدة · دواجن طازة", latin: "BUTCHER", category: "butcher", districts: ["historic-quarter", "khan-bazaar", "ramses-approach"], board: { bg: "#8f1d1d", text: "#fff7ea", border: "#e8e0cf", accent: "#1c1c1c" }, glow: { hex: "#e3342f", intensity: 0.80 }, openAt2am: 0.12, shutterPaint: "#8f1d1d" },
  { id: "saydaleya-el-shefa", slot: 11, titleAr: "صيدلية الشفاء", subtitleAr: "خدمة ٢٤ ساعة · شباك ليلي", latin: "PHARMACY 24H", category: "pharmacy", districts: ["tahrir-plaza", "qasr-west", "talaat-corridor", "historic-quarter", "khan-bazaar", "ramses-approach", "garden-south", "citadel-approach"], board: { bg: "#f4f6f2", text: "#0e7a4a", border: "#12d27a", accent: "#12d27a" }, glow: { hex: "#12d27a", intensity: 1.75 }, openAt2am: 0.88, shutterPaint: "#6c7377" },
  { id: "super-market-el-baraka", slot: 12, titleAr: "سوبر ماركت البركة", subtitleAr: "مواد غذائية · خضار وفاكهة · ديليفري", latin: "SUPER MARKET", category: "supermarket", districts: ["tahrir-plaza", "qasr-west", "talaat-corridor", "historic-quarter", "ramses-approach", "garden-south"], board: { bg: "#c1272d", text: "#ffffff", border: "#ffd23f", accent: "#ffd23f" }, glow: { hex: "#eaf6dc", intensity: 1.45 }, openAt2am: 0.55, shutterPaint: "#6c7377" },
  { id: "kiosk-amana", slot: 13, titleAr: "كشك أمانة", subtitleAr: "سجاير · مياه · كروت شحن · تسالي", latin: "KIOSK 24H", category: "kiosk", districts: ["tahrir-plaza", "qasr-west", "talaat-corridor", "historic-quarter", "khan-bazaar", "ramses-approach", "garden-south", "citadel-approach"], board: { bg: "#23406b", text: "#f7f2e4", border: "#9fb4d6", accent: "#b5309a" }, glow: { hex: "#ffbe73", intensity: 0.95 }, openAt2am: 0.70, shutterPaint: "#2f5379" },
  { id: "attara-el-hussein", slot: 14, titleAr: "عطارة الحسين", subtitleAr: "توابل · أعشاب · عسل نحل · تمور", latin: "SPICES & HERBS", category: "spice", districts: ["khan-bazaar", "historic-quarter"], board: { bg: "#4a3322", text: "#f3dfb5", border: "#b88a3a", accent: "#7a8a3a" }, glow: { hex: "#ffa95e", intensity: 0.90 }, openAt2am: 0.22, shutterPaint: "#5a4333" },
  { id: "maktabet-el-nahda", slot: 15, titleAr: "مكتبة النهضة", subtitleAr: "كتب · أدوات مدرسية · تصوير وطباعة", latin: "BOOKSTORE", category: "bookstore", districts: ["tahrir-plaza", "talaat-corridor", "historic-quarter", "ramses-approach"], board: { bg: "#1d3557", text: "#f1f1ea", border: "#e0b04a", accent: "#e63946" }, glow: { hex: "#dfe9ff", intensity: 1.05 }, openAt2am: 0.15, shutterPaint: "#2f5379" },
  { id: "mobilat-el-nour", slot: 16, titleAr: "موبايلات النور", subtitleAr: "صيانة · إكسسوارات · شحن وتفعيل", latin: "MOBILE CENTER", category: "mobile", districts: ["tahrir-plaza", "talaat-corridor", "historic-quarter", "ramses-approach"], board: { bg: "#0d2b45", text: "#e9fbff", border: "#2fd0ff", accent: "#b5309a" }, glow: { hex: "#7fd1ff", intensity: 1.15 }, openAt2am: 0.32, shutterPaint: "#2f5379" },
  { id: "makwagy-el-hara", slot: 17, titleAr: "مكوجي الحارة", subtitleAr: "غسيل وكوي · ملابس وبدل", latin: "LAUNDRY", category: "laundry", districts: ["historic-quarter", "khan-bazaar", "garden-south"], board: { bg: "#2f6fa8", text: "#ffffff", border: "#d6e6f5", accent: "#ffd23f" }, glow: { hex: "#e9f4ff", intensity: 0.85 }, openAt2am: 0.08, shutterPaint: "#2f5379" },
  { id: "salon-el-reis", slot: 18, titleAr: "صالون الريس", subtitleAr: "حلاقة رجالي · شعر ودقن", latin: "BARBER SHOP", category: "barber", districts: ["historic-quarter", "khan-bazaar", "ramses-approach", "citadel-approach"], board: { bg: "#111214", text: "#e8c872", border: "#e8c872", accent: "#c0392b" }, glow: { hex: "#ffe2a8", intensity: 0.85 }, openAt2am: 0.14, shutterPaint: "#6c7377" },
  { id: "anabib-butagaz", slot: 19, titleAr: "أنابيب بوتاجاز", subtitleAr: "توصيل للمنازل · ٢٤ ساعة", latin: "GAS CYLINDERS", category: "butane", districts: ["historic-quarter", "khan-bazaar", "ramses-approach", "citadel-approach"], board: { bg: "#d86a1f", text: "#1b1b1b", border: "#1b1b1b", accent: "#fff3d6" }, glow: { hex: "#ffb15a", intensity: 0.65 }, openAt2am: 0.25, shutterPaint: "#6c7377" },
  { id: "mawqif-el-microbus", slot: 20, titleAr: "موقف الميكروباص", subtitleAr: "رمسيس · التحرير · الجيزة · العباسية", latin: "MICROBUS TERMINAL", category: "transit", districts: ["ramses-approach", "tahrir-plaza", "citadel-approach"], board: { bg: "#1b4f9c", text: "#ffffff", border: "#f2c230", accent: "#f2c230" }, glow: { hex: "#f3efe0", intensity: 1.35 }, openAt2am: 0.95, shutterPaint: "#2f5379" },
  { id: "maghsala-sayarat", slot: 21, titleAr: "مغسلة سيارات", subtitleAr: "غسيل داخلي وخارجي · تلميع", latin: "CAR WASH", category: "carwash", districts: ["citadel-approach", "garden-south", "ramses-approach"], board: { bg: "#0e5a8a", text: "#ffffff", border: "#35c3f0", accent: "#ffd23f" }, glow: { hex: "#9fe6ff", intensity: 1.00 }, openAt2am: 0.18, shutterPaint: "#2f5379" },
  { id: "warsha-el-osta-sayed", slot: 22, titleAr: "ورشة الأسطى سيد", subtitleAr: "ميكانيكا عامة · فحص كمبيوتر", latin: "AUTO MECHANIC", category: "workshop", districts: ["citadel-approach", "historic-quarter", "ramses-approach", "khan-bazaar"], board: { bg: "#1d1f22", text: "#ffd23f", border: "#ffd23f", accent: "#e0521e" }, glow: { hex: "#ffd96a", intensity: 0.90 }, openAt2am: 0.35, shutterPaint: "#355b45" },
  { id: "afsha-w-mizan-zawaya", slot: 23, titleAr: "عفشة وميزان زوايا", subtitleAr: "طقم مساعدين · ترصيص وضبط", latin: "SUSPENSION & ALIGNMENT", category: "suspension", districts: ["citadel-approach", "ramses-approach"], board: { bg: "#1b3a6b", text: "#ffffff", border: "#e8412c", accent: "#e8412c" }, glow: { hex: "#dfe9ff", intensity: 1.00 }, openAt2am: 0.28, shutterPaint: "#2f5379" },
  { id: "kawetch-w-batareyat", slot: 24, titleAr: "كاوتش وبطاريات", subtitleAr: "كاوتش جديد ومستعمل · بنشر ٢٤ ساعة", latin: "TYRES & BATTERIES 24H", category: "tyres", districts: ["citadel-approach", "ramses-approach", "garden-south", "historic-quarter"], board: { bg: "#f2c230", text: "#111214", border: "#111214", accent: "#d62828" }, glow: { hex: "#fff0a0", intensity: 1.05 }, openAt2am: 0.50, shutterPaint: "#6c7377" },
  { id: "kahrabaee-sayarat", slot: 25, titleAr: "كهربائي سيارات", subtitleAr: "دينامو ومارش · فحص كمبيوتر", latin: "AUTO ELECTRIC", category: "auto-electric", districts: ["citadel-approach", "ramses-approach"], board: { bg: "#0f2a43", text: "#7fd1ff", border: "#7fd1ff", accent: "#ffd23f" }, glow: { hex: "#7fd1ff", intensity: 1.10 }, openAt2am: 0.24, shutterPaint: "#2f5379" },
  { id: "samkara-w-doco", slot: 26, titleAr: "سمكرة ودوكو", subtitleAr: "فرد وصاج · رش فرن · تجميل", latin: "BODYWORK & PAINT", category: "bodywork", districts: ["citadel-approach", "ramses-approach"], board: { bg: "#7a1c24", text: "#fff3d9", border: "#e6c274", accent: "#2fa4d8" }, glow: { hex: "#ffd9a0", intensity: 0.85 }, openAt2am: 0.15, shutterPaint: "#6a2b2a" },
  { id: "zeyout-w-tashhim", slot: 27, titleAr: "زيوت وغسيل وتشحيم", subtitleAr: "زيوت أصلية · فلاتر · تيل فرامل", latin: "OIL & LUBE", category: "lubricants", districts: ["citadel-approach", "ramses-approach", "garden-south"], board: { bg: "#e3a32a", text: "#1a1a1a", border: "#1a1a1a", accent: "#c0392b" }, glow: { hex: "#ffd27a", intensity: 0.90 }, openAt2am: 0.22, shutterPaint: "#355b45" },
  { id: "wensh-el-nagda", slot: 28, titleAr: "ونش وسطحة النجدة", subtitleAr: "سحب وإنقاذ ٢٤ ساعة", latin: "TOWING 24H", category: "towing", districts: ["citadel-approach", "ramses-approach", "qasr-west"], board: { bg: "#d6521f", text: "#ffffff", border: "#ffffff", accent: "#1b1b1b" }, glow: { hex: "#ffb347", intensity: 1.10 }, openAt2am: 0.72, shutterPaint: "#6a2b2a" },
  { id: "cinema-el-amal", slot: 29, titleAr: "سينما الأمل", subtitleAr: "حفلة منتصف الليل · فيلم جديد", latin: "CINEMA", category: "cinema", districts: ["talaat-corridor", "tahrir-plaza"], board: { bg: "#14171c", text: "#ffe29a", border: "#c8962e", accent: "#e3342f" }, glow: { hex: "#ffc65a", intensity: 1.55 }, openAt2am: 0.65, shutterPaint: "#2a2d30" },
  { id: "fondok-el-aasema", slot: 30, titleAr: "فندق العاصمة", subtitleAr: "غرف مفروشة · إقامة يومية", latin: "CAPITAL HOTEL", category: "hotel", districts: ["talaat-corridor", "tahrir-plaza", "ramses-approach", "qasr-west"], board: { bg: "#101820", text: "#f5e6c8", border: "#d4af37", accent: "#e3342f" }, glow: { hex: "#e3342f", intensity: 1.30 }, openAt2am: 0.90, shutterPaint: "#2a2d30" },
  { id: "maamal-el-fagr", slot: 31, titleAr: "معمل الفجر للتحاليل", subtitleAr: "تحاليل وأشعة · سحب منزلي", latin: "MEDICAL LAB", category: "lab", districts: ["garden-south", "talaat-corridor", "tahrir-plaza"], board: { bg: "#eaf3f6", text: "#0b5f7a", border: "#2aa6c9", accent: "#2aa6c9" }, glow: { hex: "#e8fbff", intensity: 1.15 }, openAt2am: 0.50, shutterPaint: "#6c7377" },
]);

export function pickCairoSignageEntry(districtId, siteId, bayIndex = 0) {
  const pool = CAIRO_STOREFRONT_SIGNAGE.filter((e) => e.districts.includes(districtId));
  const list = pool.length > 0 ? pool : CAIRO_STOREFRONT_SIGNAGE;
  const h = fnv1a32(`${siteId}|sign|${bayIndex}`);
  return list[h % list.length];
}

const ARABIC_SIGN_FONT = '"Segoe UI", Tahoma, "Noto Sans Arabic", Arial, sans-serif';

export function drawCairoSignTile(ctx, rx, ry, rw, rh, entry, mode = "lit") {
  if (!ctx || !entry) return;
  ctx.save?.();
  const b = entry.board;
  ctx.direction = "rtl";
  ctx.textAlign = "center";
  ctx.textBaseline = "middle";

  if (mode === "emissive") {
    ctx.fillStyle = "#000000";
    ctx.fillRect(rx, ry, rw, rh);
    ctx.fillStyle = entry.glow?.hex ?? "#ffb15a";
    ctx.fillRect(rx + 6, ry + 6, rw - 12, rh - 12);
    ctx.fillStyle = "#141210";
    ctx.fillRect(rx + 12, ry + 12, rw - 24, rh - 24);
    ctx.fillStyle = entry.glow?.hex ?? "#ffb15a";
    const titlePx = Math.round(rh * 0.36);
    ctx.font = `800 ${titlePx}px ${ARABIC_SIGN_FONT}`;
    ctx.fillText(entry.titleAr, rx + rw * 0.5, ry + rh * 0.44);
    const subPx = Math.round(rh * 0.16);
    ctx.font = `700 ${subPx}px ${ARABIC_SIGN_FONT}`;
    ctx.fillText(entry.subtitleAr, rx + rw * 0.5, ry + rh * 0.78);
    ctx.restore?.();
    return;
  }

  if (mode === "shutter") {
    ctx.fillStyle = entry.shutterPaint || "#5d646b";
    ctx.fillRect(rx, ry, rw, rh);
    for (let y = ry + 6; y < ry + rh - 4; y += 10) {
      ctx.fillStyle = "rgba(16,18,22,0.28)";
      ctx.fillRect(rx + 2, y, rw - 4, 3);
      ctx.fillStyle = "rgba(255,255,255,0.10)";
      ctx.fillRect(rx + 2, y + 3, rw - 4, 2);
    }
    ctx.fillStyle = "rgba(245,238,220,0.84)";
    ctx.font = `700 ${Math.round(rh * 0.30)}px ${ARABIC_SIGN_FONT}`;
    ctx.fillText(entry.titleAr, rx + rw * 0.5, ry + rh * 0.52);
    ctx.restore?.();
    return;
  }

  // Standard lit signboard
  ctx.fillStyle = b.border;
  ctx.fillRect(rx + 2, ry + 2, rw - 4, rh - 4);
  ctx.fillStyle = b.bg;
  ctx.fillRect(rx + 7, ry + 7, rw - 14, rh - 14);
  ctx.fillStyle = b.accent;
  ctx.fillRect(rx + 11, ry + 11, 12, rh - 22);
  ctx.fillRect(rx + rw - 23, ry + 11, 12, rh - 22);

  if (entry.category === "pharmacy") {
    // Authentic Egyptian 24h pharmacy emerald cross badge on side tabs
    const cx = rx + 29, cy = ry + rh * 0.5;
    ctx.fillStyle = "#12d27a";
    ctx.fillRect(cx - 3, cy - 10, 6, 20);
    ctx.fillRect(cx - 10, cy - 3, 20, 6);
  }

  let titlePx = Math.round(rh * 0.36);
  if (typeof ctx.measureText === "function") {
    for (let px = titlePx; px >= 20; px -= 2) {
      ctx.font = `800 ${px}px ${ARABIC_SIGN_FONT}`;
      if (ctx.measureText(entry.titleAr).width <= rw - 68) {
        titlePx = px;
        break;
      }
    }
  }
  ctx.font = `800 ${titlePx}px ${ARABIC_SIGN_FONT}`;
  ctx.fillStyle = "rgba(0,0,0,0.45)";
  ctx.fillText(entry.titleAr, rx + rw * 0.5, ry + rh * 0.41 + 2);
  ctx.fillStyle = b.text;
  ctx.fillText(entry.titleAr, rx + rw * 0.5, ry + rh * 0.41);

  const subPx = Math.round(rh * 0.165);
  ctx.font = `700 ${subPx}px ${ARABIC_SIGN_FONT}`;
  ctx.fillStyle = b.text;
  ctx.fillText(entry.subtitleAr, rx + rw * 0.5, ry + rh * 0.74);

  if (entry.latin) {
    ctx.direction = "ltr";
    ctx.font = `700 ${Math.max(9, Math.round(rh * 0.105))}px Tahoma, Arial, sans-serif`;
    ctx.fillStyle = b.border;
    ctx.fillText(entry.latin, rx + rw * 0.5, ry + rh - 13);
  }
  ctx.restore?.();
}

/**
 * 10 verified additional Egyptian navigation destinations in Grand Metro City coordinates
 * (all mid-span on valid lanes, routable from playerStart, zero mutation to core PLACES).
 */
export const METRO_EXTRA_DESTINATIONS = deepFreeze([
  { id: "ramses-station", name: "محطة رمسيس", subtitleAr: "قطارات الأقاليم", nameEn: "Ramses Station", district: "ramses-approach", roadId: "clot-bey-avenue", x: 156.0, z: 240.6, heading: 1.5707963267948966 },
  { id: "microbus-mawqif", name: "موقف الميكروباص", subtitleAr: "ميكروباص لكل الأحياء", nameEn: "Microbus Terminal", district: "ramses-approach", roadId: "azhar-avenue", x: 190.6, z: 270.0, heading: Math.PI },
  { id: "khan-el-khalili", name: "خان الخليلي", subtitleAr: "الأسواق القديمة", nameEn: "Khan El-Khalili", district: "khan-bazaar", roadId: "khan-market-street", x: 121.8, z: -2.0, heading: 0 },
  { id: "qasr-el-nil-bridge", name: "كوبري قصر النيل", subtitleAr: "الأسود البرونز", nameEn: "Qasr El-Nil Bridge", district: "qasr-west", roadId: "qasr-diagonal", x: -462.34, z: 141.96, heading: 2.3015 },
  { id: "cairo-tower-view", name: "برج القاهرة", subtitleAr: "إطلالة على النيل", nameEn: "Cairo Tower View", district: "qasr-west", roadId: "nile-west-boulevard", x: -522.7, z: 140.0, heading: 0 },
  { id: "talaat-harb", name: "شارع طلعت حرب", subtitleAr: "قهاوي وسينمات", nameEn: "Talaat Harb St", district: "talaat-corridor", roadId: "talaat-diagonal", x: -135.27, z: -34.89, heading: -2.616 },
  { id: "garden-city-hospital", name: "مستشفى الرحمة التعليمي", subtitleAr: "حي المستشفيات", nameEn: "Teaching Hospital", district: "garden-south", roadId: "qasr-el-aini-collector", x: -204.0, z: -183.8, heading: 1.5707963267948966 },
  { id: "workshops-square", name: "ميدان الورش", subtitleAr: "سمكرة ودوكو وقطع غيار", nameEn: "Workshops Square", district: "citadel-approach", roadId: "azhar-avenue", x: 190.6, z: -181.0, heading: Math.PI },
  { id: "citadel-viewpoint", name: "قلعة صلاح الدين", subtitleAr: "سفح القلعة والمقطم", nameEn: "Saladin Citadel", district: "citadel-approach", roadId: "citadel-diagonal", x: 358.62, z: -145.61, heading: 1.0327 },
  { id: "fuel-station", name: "محطة البنزين", subtitleAr: "بنزينة ٢٤ ساعة", nameEn: "24H Fuel Station", district: "citadel-approach", roadId: "abbassia-avenue", x: 297.4, z: -248.0, heading: 0 },
]);

export const CAIRO_SKYLINE_LANDMARKS = deepFreeze([
  { id: "cairo-tower", nameAr: "برج القاهرة", nameEn: "Cairo Tower", x: -690, z: 40, heightM: 176 },
  { id: "citadel-skyline", nameAr: "قلعة صلاح الدين وجامع محمد علي", nameEn: "Saladin Citadel & Mosque", x: 575, z: -210, heightM: 136 },
  { id: "nile-cable-stayed-bridge", nameAr: "محور روض الفرج الملجم", nameEn: "Nile Cable-Stayed Bridge", x: -640, z: 245, heightM: 64 },
  { id: "qasr-el-nil-bridgehead", nameAr: "كوبري قصر النيل وأسوده البرونزية", nameEn: "Qasr El-Nil Bridgehead", x: -538, z: 188, heightM: 14 },
]);
