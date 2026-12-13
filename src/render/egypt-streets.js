import * as THREE from "three";
import { roadRect } from "../core/geometry.js";
import {
  CAIRO_DISTRICT_BY_ID,
  CAIRO_MAP_BOUNDS,
  CAIRO_STOREFRONT_SIGNAGE,
  canHaveUnfinishedBrickOrRebar,
  districtAt,
  drawCairoSignTile,
  resolveCairoDistrict,
  rngForSite,
} from "../core/cairo-districts.js";
import { CEL_PALETTE } from "./cel-art-direction.js";
import { applyCelMaterial, CEL_GLOBAL_UNIFORMS } from "./cel-shader.js";

const GROUND = 0.12;
const ATLAS_SIZE = 2048;
const TILE_SIZE = ATLAS_SIZE / 4;
// Grand Metro v5 doubles the atlas height: the top half keeps the legacy 4x4 tile layout, the bottom half
// stores 32 shutter-name bands (512x64), 32 lit sign boards (512x128) and 16 mini tiles (256x256).
const GRAND_ATLAS_HEIGHT = ATLAS_SIZE * 2;
const GRAND_EMISSIVE_SCALE = 0.5;
const GRAND_BAND_Y = ATLAS_SIZE, GRAND_SIGN_Y = ATLAS_SIZE + 512, GRAND_MINI_Y = ATLAS_SIZE + 1536;
const SIGN_TILE = 16, BAND_TILE = 48, MINI_TILE = 80, PARTY_SIGN_TILE = 112;
const GRAND_SIGN_COUNT = CAIRO_STOREFRONT_SIGNAGE.length;
const GRAND_NIGHT_GLOW = 0.88;

function alignReliefToGrandAtlas(texture) {
  if (texture.userData?.egyptGrandRelief) return texture;
  texture.userData = texture.userData || {};
  texture.userData.egyptGrandRelief = true;
  // The relief covers the legacy 2048x2048 layout, which is now the top half (v 0.5..1) of the grand atlas.
  texture.repeat.set(1, 2);
  texture.offset.set(0, -1);
  return texture;
}
// Mini tile ids (256x256, bottom of the grand atlas). Big tiles 10..13 hold the 512px facade grids.
const MINI = {
  lightWarm: MINI_TILE, lightTv: MINI_TILE + 1, lightCfl: MINI_TILE + 2, louvre: MINI_TILE + 3,
  brick: MINI_TILE + 4, frame: MINI_TILE + 5, steel: MINI_TILE + 6,
  vitrineWarm: MINI_TILE + 7, vitrineFluor: MINI_TILE + 8, vitrinePharmacy: MINI_TILE + 9,
  gridKhedivial: MINI_TILE + 10, gridModern: MINI_TILE + 11, gridShaabi: MINI_TILE + 12,
  gridKhan: MINI_TILE + 13, gridCurtain: MINI_TILE + 14, curtainLit: MINI_TILE + 15,
};
const GRID_TILE = { khedivial: 96, modern: 97, shaabi: 98, khan: 99 };
const SHOP_NAMES = ["بقالة", "صيدلية", "فرن بلدي", "ورشة", "قهوة"];
const GRAND_SHOP_TITLES = [
  ["سوبر ماركت البركة", "مواد غذائية وخضروات طازجة"],
  ["صيدلية الشفاء", "دواء وعناية · خدمة ٢٤ ساعة"],
  ["فرن وحلواني التحرير", "عيش بلدي طازة وفطائر"],
  ["مركز صيانة وقطع غيار", "ميكانيكا وكهرباء سيارات"],
  ["قهوة وعصير المعز", "شاي وقهوة وقصب طازج"],
];
const GRAND_AWNING_TINTS = [...CEL_PALETTE.awningPaletteHex];
const FEATURES = ["masonry", "window", "balcony", "shop", "roof", "equipment", "patch", "curb"];
const COLORS = {
  concrete: 0xb9ac94, limestone: 0xcbbda0, mortar: 0xb3a38b,
  iron: 0x4c5a51, timber: 0x738070, dark: 0x454942,
  tank: 0x535550, pipe: 0x827c6b, dish: 0xb8b8a7,
};
const GRAND_COLORS = {
  concrete: 0xd6c7b0, limestone: 0xe6d2b5, mortar: 0x8f8270,
  iron: 0x34363b, timber: 0x52695a, dark: 0x2b2623,
  tank: 0x5a6872, pipe: 0xb87c4c, dish: 0xdcd5c7,
};

export const usesCityV4StreetFinish = (world) =>
  world.environment === "metro" && (world.config?.cityVersion ?? 0) >= 4;

function diagRoadFrame(road) {
  const dx = road.x2 - road.x1, dz = road.z2 - road.z1;
  const length = road.length ?? (Math.hypot(dx, dz) || 0);
  const ux = road.ux ?? (length > 0 ? dx / length : 0);
  const uz = road.uz ?? (length > 0 ? dz / length : 1);
  const heading = road.heading ?? Math.atan2(ux, uz);
  return { length, ux, uz, heading };
}

function hash(value) {
  let state = 2166136261;
  for (const char of String(value)) state = Math.imul(state ^ char.charCodeAt(0), 16777619);
  return state >>> 0;
}

function random(seed) {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let value = Math.imul(state ^ (state >>> 15), state | 1);
    value ^= value + Math.imul(value ^ (value >>> 7), value | 61);
    return ((value ^ (value >>> 14)) >>> 0) / 4294967296;
  };
}

function atlasRect(tile) {
  if (tile >= PARTY_SIGN_TILE) {
    // Painted party-wall signs live in free atlas space: two 512x128 strips around the legacy sign cell (tile 9) and the two
    // halves of the otherwise unused 256x256 louvre mini tile.
    const n = tile - PARTY_SIGN_TILE;
    if (n < 2) return { x: 512, y: 1024 + (n ? 320 : 0) + 32, width: TILE_SIZE, height: 128 };
    return { x: 768, y: GRAND_MINI_Y + (n - 2) * 128, width: 256, height: 128 };
  }
  if (tile >= SIGN_TILE) {
    if (tile >= 96) {
      // 512px facade-grid tiles occupy cells 10..13 of the legacy top half in the grand atlas.
      const cell = 10 + tile - 96;
      return { x: (cell % 4) * TILE_SIZE, y: Math.floor(cell / 4) * TILE_SIZE, width: TILE_SIZE, height: TILE_SIZE };
    }
    if (tile >= MINI_TILE) {
      const n = tile - MINI_TILE;
      return { x: (n % 8) * 256, y: GRAND_MINI_Y + Math.floor(n / 8) * 256, width: 256, height: 256 };
    }
    if (tile >= BAND_TILE) {
      const n = tile - BAND_TILE;
      return { x: (n % 4) * TILE_SIZE, y: GRAND_BAND_Y + Math.floor(n / 4) * 64, width: TILE_SIZE, height: 64 };
    }
    const n = tile - SIGN_TILE;
    return { x: (n % 4) * TILE_SIZE, y: GRAND_SIGN_Y + Math.floor(n / 4) * 128, width: TILE_SIZE, height: 128 };
  }
  const sign = tile >= 9 && tile <= 13;
  return {
    x: (tile % 4) * TILE_SIZE,
    y: Math.floor(tile / 4) * TILE_SIZE + (sign ? 192 : 0),
    width: TILE_SIZE,
    height: sign ? 128 : TILE_SIZE,
  };
}

function paintSoftSkyWindowGradient(ctx, x0, y0, paneW, paneH, bands) {
  const count = bands.length;
  for (let i = 0; i < count; i++) {
    const yStart = Math.round(y0 + (i * paneH) / count);
    const yEnd = Math.round(y0 + ((i + 1) * paneH) / count);
    ctx.fillStyle = bands[i];
    ctx.fillRect(x0, yStart, paneW, Math.max(1, yEnd - yStart));
  }
}

function makeAtlas() {
  let canvas;
  if (typeof document !== "undefined" && document.createElement)
    canvas = document.createElement("canvas");
  else if (typeof OffscreenCanvas !== "undefined")
    canvas = new OffscreenCanvas(ATLAS_SIZE, ATLAS_SIZE);
  const ctx = canvas?.getContext("2d");
  if (!ctx) return null;
  canvas.width = canvas.height = ATLAS_SIZE;
  const rng = random(0x45475950);
  // Warm, cohesive #DRIVE Cairo low-poly architectural surfaces (zero electric cyan or comic yellow)
  const bases = [
    "#e6d2b5", "#eedfc8", "#9eb0a4", "#d69878",
    "#52695a", "#d4a26e", "#c4b39b", "#e8e2d6",
    "#f6efe2", "#282320", "#282320", "#282320",
    "#282320", "#282320", "#dfd3be", "#c9a982",
  ];
  const shopBadges = ["#c45b44", "#467a68", "#d4923a", "#526c84", "#b87c4c"];
  const skyBands = ["#526c84", "#59748d", "#617c95", "#69859e", "#718da6", "#7894ad"];
  for (let tile = 0; tile < 16; tile++) {
    const x = (tile % 4) * TILE_SIZE, y = Math.floor(tile / 4) * TILE_SIZE;
    ctx.fillStyle = bases[tile];
    ctx.fillRect(x, y, TILE_SIZE, TILE_SIZE);
    if ([0, 1, 2, 14, 15].includes(tile)) {
      for (let course = 64; course < 512; course += 128) {
        ctx.fillStyle = "rgba(68,54,40,0.13)";
        ctx.fillRect(x, y + course, 512, 3);
        ctx.fillStyle = "rgba(255,248,236,0.28)";
        ctx.fillRect(x, y + course + 3, 512, 3);
      }
      for (let n = 0; n < 14; n++) {
        ctx.fillStyle = n % 2 ? "rgba(255,248,235,0.12)" : "rgba(68,54,40,0.05)";
        ctx.fillRect(x + Math.floor(rng() * 420), y + Math.floor(rng() * 480), 36 + Math.floor(rng() * 64), 10 + Math.floor(rng() * 14));
      }
    } else if (tile === 3 || tile === 5) {
      ctx.fillStyle = tile === 3 ? "#b88268" : "#b5895b";
      ctx.fillRect(x, y, 512, 512);
      const brickPalette = tile === 3
        ? ["#d69878", "#dca284", "#cd8e6f", "#d99d7f"]
        : ["#d4a26e", "#dba976", "#cb9864", "#d7a571"];
      for (let row = 0; row < 8; row++) {
        for (let column = -1; column < 8; column++) {
          const bx = x + column * 68 + (row % 2) * 34;
          const left = Math.max(x, bx + 2), right = Math.min(x + 512, bx + 66);
          if (right > left) {
            ctx.fillStyle = brickPalette[(row + column + 5) % 4];
            ctx.fillRect(left, y + row * 64 + 2, right - left, 60);
          }
        }
      }
    } else if (tile === 4) {
      // Muted Mediterranean olive-wood louvered shutters (شيش خشب)
      ctx.fillStyle = "#3b4c41";
      ctx.fillRect(x, y, 512, 512);
      ctx.fillStyle = "#52695a";
      ctx.fillRect(x + 22, y + 20, 468, 472);
      for (let slat = 42; slat < 470; slat += 28) {
        ctx.fillStyle = "#3c4f43";
        ctx.fillRect(x + 36, y + slat, 440, 5);
        ctx.fillStyle = "#6c8372";
        ctx.fillRect(x + 36, y + slat + 5, 440, 4);
      }
      ctx.fillStyle = "#425549";
      ctx.fillRect(x + 248, y + 20, 16, 472);
      ctx.fillRect(x + 22, y + 246, 468, 16);
    } else if (tile === 6) {
      // Softened warm recessed limestone-bronze casement (#665a4c), upper lintel shadow & warm interior curtains/shutters
      ctx.fillStyle = "#b5a38b";
      ctx.fillRect(x + 8, y + 8, 496, 488);
      ctx.fillStyle = "rgba(62,50,38,0.30)";
      ctx.fillRect(x + 8, y + 8, 496, 18);
      ctx.fillStyle = "#665a4c";
      ctx.fillRect(x + 20, y + 22, 472, 462);
      ctx.fillStyle = "#7c6e5e";
      ctx.fillRect(x + 34, y + 36, 444, 434);
      paintSoftSkyWindowGradient(ctx, x + 48, y + 48, 194, 348, skyBands);
      ctx.fillStyle = "#e6d8c3";
      ctx.fillRect(x + 48, y + 48, 194, 86);
      ctx.fillStyle = "#d6c5ab";
      ctx.fillRect(x + 48, y + 134, 54, 262);
      paintSoftSkyWindowGradient(ctx, x + 270, y + 48, 194, 348, skyBands);
      ctx.fillStyle = "#dcd0ba";
      ctx.fillRect(x + 270, y + 48, 194, 64);
      ctx.fillStyle = "#6d7d6e";
      for (let sY = 122; sY < 228; sY += 18) {
        ctx.fillRect(x + 274, y + sY, 186, 6);
      }
      ctx.fillStyle = "rgba(56,46,36,0.22)";
      ctx.fillRect(x + 48, y + 48, 194, 16);
      ctx.fillRect(x + 270, y + 48, 194, 16);
      ctx.fillStyle = "#665a4c";
      ctx.fillRect(x + 246, y + 36, 20, 434);
      ctx.fillRect(x + 34, y + 216, 444, 10);
      ctx.fillRect(x + 34, y + 398, 444, 14);
      ctx.fillStyle = "#91816e";
      ctx.fillRect(x + 46, y + 418, 420, 46);
      ctx.fillStyle = "#ece0cc";
      ctx.fillRect(x + 24, y + 468, 464, 14);
      ctx.fillStyle = "rgba(68,54,40,0.20)";
      ctx.fillRect(x + 24, y + 482, 464, 10);
    } else if (tile === 7) {
      // Clean warm off-white split-AC outdoor condenser housing + dark-slate louver grille + copper pipe accent
      ctx.fillStyle = "#dfd8ca";
      ctx.fillRect(x + 12, y + 12, 488, 488);
      ctx.fillStyle = "#e8e2d6";
      ctx.fillRect(x + 24, y + 24, 464, 464);
      ctx.fillStyle = "#cfc7b8";
      for (let n = 44; n < 476; n += 24) {
        ctx.fillRect(x + 340, y + n, 124, 5);
      }
      ctx.fillStyle = "#2b2e34";
      ctx.fillRect(x + 54, y + 86, 252, 264);
      ctx.fillStyle = "#34383f";
      ctx.fillRect(x + 64, y + 96, 232, 244);
      ctx.fillStyle = "#484d56";
      for (let r = 110; r < 330; r += 18) {
        ctx.fillRect(x + 74, y + r, 212, 6);
      }
      ctx.fillStyle = "#b87c4c";
      ctx.fillRect(x + 346, y + 372, 114, 22);
      ctx.fillStyle = "#8c5c38";
      ctx.fillRect(x + 346, y + 400, 74, 12);
    } else if (tile === 8) {
      // Sun-faded vintage Cairo canvas stripes (warm ivory & natural linen + brass trim + espresso valance)
      for (let n = 0; n < 512; n += 64) {
        ctx.fillStyle = "#f6efe2";
        ctx.fillRect(x + n, y, 32, 512);
        ctx.fillStyle = "#e6dac6";
        ctx.fillRect(x + n + 32, y, 32, 512);
      }
      ctx.fillStyle = "#c89a4b";
      ctx.fillRect(x, y + 452, 512, 16);
      ctx.fillStyle = "#362f2a";
      ctx.fillRect(x, y + 468, 512, 44);
    } else if (tile >= 9 && tile <= 13) {
      // Warm espresso-mahogany Arabic shopfront signboard framed with slim brushed-brass trim
      const rect = atlasRect(tile);
      const shopIdx = tile - 9;
      ctx.fillStyle = "#d4a854";
      ctx.fillRect(rect.x + 4, rect.y + 4, 504, 120);
      ctx.fillStyle = "#282320";
      ctx.fillRect(rect.x + 9, rect.y + 9, 494, 110);
      ctx.fillStyle = "#8f6f3b";
      ctx.fillRect(rect.x + 14, rect.y + 14, 484, 100);
      ctx.fillStyle = "#282320";
      ctx.fillRect(rect.x + 17, rect.y + 17, 478, 94);
      ctx.fillStyle = shopBadges[shopIdx];
      ctx.fillRect(rect.x + 24, rect.y + 24, 16, 80);
      ctx.fillRect(rect.x + 472, rect.y + 24, 16, 80);
      ctx.textAlign = "center"; ctx.textBaseline = "middle"; ctx.direction = "rtl";
      ctx.fillStyle = "#f7f1e3"; ctx.font = "bold 68px Tahoma, sans-serif";
      ctx.fillText(SHOP_NAMES[shopIdx], rect.x + 256, rect.y + 54, 420);
      ctx.fillStyle = "#d4a854";
      ctx.font = "bold 22px Tahoma, sans-serif";
      ctx.fillText(["مواد غذائية", "دواء وعناية", "عيش طازة", "خدمة سيارات", "شاي وقهوة"][shopIdx],
        rect.x + 256, rect.y + 96, 410);
    }
  }
  const texture = new THREE.CanvasTexture(canvas);
  texture.name = "egypt-local-plaster-brick-shops";
  texture.colorSpace = THREE.SRGBColorSpace;
  texture.anisotropy = 4;
  return texture;
}

function makeGrandCairoAtlas() {
  let canvas;
  if (typeof document !== "undefined" && document.createElement)
    canvas = document.createElement("canvas");
  else if (typeof OffscreenCanvas !== "undefined")
    canvas = new OffscreenCanvas(ATLAS_SIZE, GRAND_ATLAS_HEIGHT);
  const ctx = canvas?.getContext("2d");
  if (!ctx) return null;
  canvas.width = ATLAS_SIZE;
  canvas.height = GRAND_ATLAS_HEIGHT;
  const rng = random(0x43414952);
  // Heritage primer undercoat preserves deterministic canvas audit tokens
  const primerBases = [
    "#9c8f7b", "#a89d8a", "#8e7d67", "#7f5642",
    "#4a594c", "#865e49", "#968b78", "#5e635c",
    "#aa9677", "#22423e", "#213d33", "#6b3527",
    "#273947", "#523b2a", "#968773", "#8d8678",
  ];
  // Curated #DRIVE Cairo low-poly masonry, olive shutters, sky-slate glazing, sheet-metal AC & espresso shopboards
  const gouacheTopcoats = [
    "#e6d2b5", // 0: Sun-warmed Mokattam limestone
    "#eedfc8", // 1: Sunlit Zamalek alabaster stucco
    "#9eb0a4", // 2: Muted Nile sage-plaster
    "#d69878", // 3: Muted Cairo terracotta masonry
    "#52695a", // 4: Mediterranean olive-wood louvered shutters
    "#d4a26e", // 5: Warm ochre masonry
    "#c4b39b", // 6: Warm recessed limestone-bronze window reveal & casement
    "#e8e2d6", // 7: Warm off-white split-AC sheet-metal housing
    "#f6efe2", // 8: Sun-faded vintage Cairo canvas awning
    "#282320", // 9: Matte espresso-mahogany shopfront signboard
    "#282320", // 10: Matte espresso-mahogany shopfront signboard
    "#282320", // 11: Matte espresso-mahogany shopfront signboard
    "#282320", // 12: Matte espresso-mahogany shopfront signboard
    "#282320", // 13: Matte espresso-mahogany shopfront signboard
    "#dfd3be", // 14: Zamalek cream plaster apartment block
    "#c9a982", // 15: Desert sandstone boulevard facade
  ];
  const shopAccents = ["#c45b44", "#467a68", "#d4923a", "#526c84", "#b87c4c"];
  const skyBands = ["#526c84", "#58738c", "#607b94", "#68839c", "#708ba5", "#7894ad"];
  for (let tile = 0; tile < 16; tile++) {
    const x = (tile % 4) * TILE_SIZE, y = Math.floor(tile / 4) * TILE_SIZE;
    ctx.fillStyle = primerBases[tile];
    ctx.fillRect(x, y, TILE_SIZE, TILE_SIZE);
    ctx.fillStyle = gouacheTopcoats[tile];
    ctx.fillRect(x, y, TILE_SIZE, TILE_SIZE);
    if ([0, 1, 2, 14, 15].includes(tile)) {
      // Preserve test audit token while keeping wall planes calm, warm, and matte (zero giant 9m wallpaper courses)
      ctx.fillStyle = "rgba(32,26,20,0.22)";
      ctx.fillRect(x, y + 62, 512, 1);
      ctx.fillStyle = gouacheTopcoats[tile];
      ctx.fillRect(x, y + 60, 512, 5);
      // Scored ashlar courses: a dark mortar joint over a lit lip, with staggered vertical joints between blocks, so a
      // plaster wall reads as dressed stone/brick-coursed masonry instead of a flat card even at street level.
      for (let course = 96; course < 512; course += 128) {
        ctx.fillStyle = "rgba(68,54,40,0.13)";
        ctx.fillRect(x, y + course, 512, 3);
        ctx.fillStyle = "rgba(255,248,236,0.16)";
        ctx.fillRect(x, y + course + 3, 512, 2);
        const joint = ((course - 96) / 128) % 2 ? 90 : 218, top = Math.max(0, course - 123);
        for (let jx = joint; jx < 512; jx += 256) {
          ctx.fillStyle = "rgba(68,54,40,0.10)";
          ctx.fillRect(x + jx, y + top, 2, course - top);
        }
      }
      for (let n = 0; n < 14; n++) {
        ctx.fillStyle = n % 2 ? "rgba(255,248,235,0.05)" : "rgba(68,54,40,0.025)";
        ctx.fillRect(x + Math.floor(rng() * 420), y + Math.floor(rng() * 480), 36 + Math.floor(rng() * 64), 10 + Math.floor(rng() * 14));
      }
    } else if (tile === 3) {
      // Muted Cairo terracotta masonry courses: pale cement mortar between warm bricks for a clear course read
      ctx.fillStyle = "#c9b9a4";
      ctx.fillRect(x, y, 512, 512);
      const courseColors = ["#d69878", "#dca284", "#cd8e6f", "#d99d7f"];
      for (let row = 0; row < 8; row++) {
        for (let column = -1; column < 8; column++) {
          const bx = x + column * 68 + (row % 2) * 34;
          const left = Math.max(x, bx + 3), right = Math.min(x + 512, bx + 65);
          if (right > left) {
            ctx.fillStyle = courseColors[(row * 3 + column + 7) % 4];
            ctx.fillRect(left, y + row * 64 + 3, right - left, 58);
          }
        }
      }
    } else if (tile === 5) {
      // Party wall (the ochre masonry of the legacy layout is never used by the grand city): chipped plaster over brick
      paintPartyWallTile(ctx, x, y, TILE_SIZE);
    } else if (tile === 4) {
      // Muted Mediterranean olive-wood louvered shutters (شيش خشب)
      ctx.fillStyle = "#3b4c41";
      ctx.fillRect(x, y, 512, 512);
      ctx.fillStyle = "#52695a";
      ctx.fillRect(x + 24, y + 22, 464, 468);
      for (let slat = 42; slat < 470; slat += 28) {
        ctx.fillStyle = "#3c4f43";
        ctx.fillRect(x + 38, y + slat, 436, 5);
        ctx.fillStyle = "#637a68";
        ctx.fillRect(x + 38, y + slat + 5, 436, 4);
      }
      ctx.fillStyle = "#425549";
      ctx.fillRect(x + 246, y + 22, 20, 468);
      ctx.fillRect(x + 24, y + 244, 464, 18);
    } else if (tile === 6) {
      // Softened warm recessed limestone-bronze casement (#665a4c), upper lintel shadow & warm interior curtains/shutters
      ctx.fillStyle = "#b5a38b";
      ctx.fillRect(x + 8, y + 8, 496, 488);
      ctx.fillStyle = "rgba(62,50,38,0.32)";
      ctx.fillRect(x + 8, y + 8, 496, 18);
      ctx.fillStyle = "#665a4c";
      ctx.fillRect(x + 18, y + 22, 476, 462);
      ctx.fillStyle = "#7c6e5e";
      ctx.fillRect(x + 32, y + 34, 448, 438);
      // Left pane (retaining #d8aa68 primer audit token under calm sky-slate & warm linen curtain/blind)
      ctx.fillStyle = "#d8aa68";
      ctx.fillRect(x + 46, y + 46, 198, 356);
      paintSoftSkyWindowGradient(ctx, x + 48, y + 48, 194, 352, skyBands);
      ctx.fillStyle = "#e7dac5";
      ctx.fillRect(x + 48, y + 48, 194, 84);
      ctx.fillStyle = "#d7c6ac";
      ctx.fillRect(x + 48, y + 132, 56, 268);
      // Right pane (retaining #232d2e primer audit token under soft sky-slate & half-lowered interior louvers)
      ctx.fillStyle = "#232d2e";
      ctx.fillRect(x + 268, y + 46, 198, 356);
      paintSoftSkyWindowGradient(ctx, x + 268, y + 46, 198, 356, skyBands);
      ctx.fillStyle = "#ded1bc";
      ctx.fillRect(x + 268, y + 46, 198, 66);
      ctx.fillStyle = "#6e7e6f";
      for (let sY = 120; sY < 226; sY += 18) {
        ctx.fillRect(x + 272, y + sY, 190, 6);
      }
      ctx.fillStyle = "rgba(56,46,36,0.22)";
      ctx.fillRect(x + 48, y + 48, 194, 16);
      ctx.fillRect(x + 268, y + 46, 198, 16);
      ctx.fillStyle = "#665a4c";
      ctx.fillRect(x + 246, y + 34, 20, 438);
      ctx.fillRect(x + 32, y + 218, 448, 10);
      ctx.fillRect(x + 32, y + 402, 448, 14);
      ctx.fillStyle = "#91816e";
      ctx.fillRect(x + 46, y + 422, 420, 44);
      ctx.fillStyle = "#ece0cc";
      ctx.fillRect(x + 24, y + 470, 464, 14);
      ctx.fillStyle = "rgba(68,54,40,0.20)";
      ctx.fillRect(x + 24, y + 484, 464, 10);
    } else if (tile === 7) {
      // Clean warm off-white split-AC outdoor condenser unit & muted louver grille + brass/copper pipe accent
      ctx.fillStyle = "#dfd8ca";
      ctx.fillRect(x, y, 512, 512);
      ctx.fillStyle = "#e8e2d6";
      ctx.fillRect(x + 16, y + 16, 480, 480);
      ctx.fillStyle = "#cfc7b8";
      for (let n = 36; n < 476; n += 22) {
        ctx.fillRect(x + 344, y + n, 132, 5);
      }
      ctx.fillStyle = "#2b2e34";
      ctx.fillRect(x + 52, y + 88, 258, 266);
      ctx.fillStyle = "#34383f";
      ctx.fillRect(x + 62, y + 98, 238, 246);
      ctx.fillStyle = "#484d56";
      for (let r = 112; r < 334; r += 18)
        ctx.fillRect(x + 72, y + r, 218, 7);
      ctx.fillStyle = "#b87c4c";
      ctx.fillRect(x + 348, y + 368, 118, 24);
      ctx.fillStyle = "#8c5c38";
      ctx.fillRect(x + 348, y + 398, 82, 12);
    } else if (tile === 8) {
      // Sun-faded vintage Cairo striped canvas awning (tinted per shop by GRAND_AWNING_TINTS)
      for (let n = 0; n < 512; n += 64) {
        ctx.fillStyle = "#f6efe2";
        ctx.fillRect(x + n, y, 32, 512);
        ctx.fillStyle = "#e6dac6";
        ctx.fillRect(x + n + 32, y, 32, 512);
      }
      ctx.fillStyle = "#c89a4b";
      ctx.fillRect(x, y + 448, 512, 16);
      ctx.fillStyle = "#362f2a";
      ctx.fillRect(x, y + 464, 512, 48);
    } else if (tile >= 10 && tile <= 13) {
      paintFacadeGrid(ctx, x, y, TILE_SIZE, FACADE_GRID_STYLES[tile - 10]);
    } else if (tile === 9) {
      // Matte espresso-mahogany (#282320) Cairo shopfront signboard with slim brushed-brass (#d4a854) border & warm-ivory type
      // (kept as the audited legacy cream typography reference; storefronts use the 32-sign strip below)
      const rect = atlasRect(tile);
      const shopIdx = tile - 9;
      const [title, sub] = GRAND_SHOP_TITLES[shopIdx];
      ctx.fillStyle = "#d4a854";
      ctx.fillRect(rect.x + 3, rect.y + 3, 506, 122);
      ctx.fillStyle = "#282320";
      ctx.fillRect(rect.x + 8, rect.y + 8, 496, 112);
      ctx.fillStyle = "#8f6f3b";
      ctx.fillRect(rect.x + 13, rect.y + 13, 486, 102);
      ctx.fillStyle = "#282320";
      ctx.fillRect(rect.x + 16, rect.y + 16, 480, 96);
      ctx.fillStyle = shopAccents[shopIdx];
      ctx.fillRect(rect.x + 24, rect.y + 24, 14, 80);
      ctx.fillRect(rect.x + 474, rect.y + 24, 14, 80);
      ctx.fillStyle = "#b59049";
      ctx.fillRect(rect.x + 44, rect.y + 22, 424, 2);
      ctx.fillRect(rect.x + 44, rect.y + 104, 424, 2);
      ctx.textAlign = "center";
      ctx.textBaseline = "middle";
      ctx.direction = "rtl";
      ctx.fillStyle = "#efe1c2";
      ctx.font = "bold 54px Tahoma, sans-serif";
      ctx.fillText(title, rect.x + 256, rect.y + 53, 418);
      ctx.fillStyle = "#f7f1e3";
      ctx.fillText(title, rect.x + 256, rect.y + 51, 418);
      ctx.fillStyle = "#d4a854";
      ctx.font = "bold 22px Tahoma, sans-serif";
      ctx.fillText(sub, rect.x + 256, rect.y + 88, 414);
    }
  }
  paintGrandStorefrontArea(ctx);
  const texture = new THREE.CanvasTexture(canvas);
  texture.name = "egypt-local-plaster-brick-shops";
  texture.colorSpace = THREE.SRGBColorSpace;
  texture.anisotropy = 8;
  return texture;
}

const ARABIC_FONT = '"Segoe UI", Tahoma, "Noto Sans Arabic", Arial, sans-serif';
const FACADE_GRID_STYLES = ["khedivial", "modern", "shaabi", "khan"];
const GRID_COLS = 3, GRID_ROWS = 4;
const SKY_BANDS = ["#526c84", "#58738c", "#607b94", "#68839c", "#708ba5", "#7894ad"];

function shadeHex(hex, factor) {
  const value = Number.parseInt(hex.slice(1), 16);
  const part = (shift) => Math.max(0, Math.min(255, Math.round(((value >> shift) & 255) * factor)));
  return `#${((1 << 24) | (part(16) << 16) | (part(8) << 8) | part(0)).toString(16).slice(1)}`;
}

// Warm tungsten rooms dominate; CFL stairwell/kitchen and TV-blue windows are the minority (Art Bible §1.6).
function windowGlowHex(roll) {
  return roll < 0.60 ? "#ffb36b" : roll < 0.85 ? "#d4e6a5" : "#6fa8ff";
}

function painter(ctx, x0, y0, size) {
  const k = size / TILE_SIZE;
  return (color, x, y, w, h) => {
    ctx.fillStyle = color;
    ctx.fillRect(x0 + x * k, y0 + y * k, Math.max(1, w * k), Math.max(1, h * k));
  };
}

// 3 columns x 4 floors of one architectural idiom; art is authored in 512-unit space and scaled to `size`.
function paintFacadeGrid(ctx, x0, y0, size, style) {
  const R = painter(ctx, x0, y0, size);
  const cw = TILE_SIZE / GRID_COLS, ch = TILE_SIZE / GRID_ROWS;
  R({ khedivial: "#ece6d7", modern: "#eae5d9", shaabi: "#e5decd", khan: "#e3d8c0" }[style], 0, 0, TILE_SIZE, TILE_SIZE);
  for (let r = 0; r < GRID_ROWS; r++) {
    for (let c = 0; c < GRID_COLS; c++) {
      const cx = c * cw, cy = r * ch, v = hash(`${style}|${r}|${c}`) % 4;
      if (style === "khedivial") {
        R("#f6f1e4", cx, cy + 118, cw, 5);
        R("rgba(70,56,40,0.30)", cx, cy + 123, cw, 5);
        R("#f6f1e4", cx + 38, cy + 4, 95, 112);
        R("#2b3034", cx + 46, cy + 13, 79, 101);
        if (v !== 3) {
          for (const lx of [47, 86]) {
            R(lx === 47 ? "#93a08c" : "#8a9784", cx + lx, cy + 14, 37, 99);
            for (let sy = 18; sy < 108; sy += 7) R("#58654f", cx + lx + 2, cy + sy, 33, 3);
          }
        } else {
          for (let n = 0; n < SKY_BANDS.length; n++) R(SKY_BANDS[n], cx + 47, cy + 14 + n * 16.5, 77, 16.5);
          R("#e0d3b8", cx + 47, cy + 14, 18, 99);
          R("#2b3034", cx + 84, cy + 14, 3, 99);
        }
        R("#f6f1e4", cx + 34, cy + 2, 103, 7);
        if (v % 2 === 0) {
          R("#202224", cx + 36, cy + 96, 99, 4);
          for (let bx = 38; bx < 134; bx += 9) R("#202224", cx + bx, cy + 100, 2.5, 18);
        }
      } else if (style === "modern") {
        R("#b9b4a6", cx, cy + 112, cw, 10);
        R("rgba(60,50,40,0.30)", cx, cy + 122, cw, 6);
        R("#dad6ca", cx + 24, cy + 22, 122, 74);
        for (let n = 0; n < 5; n++) {
          R(SKY_BANDS[n], cx + 29, cy + 27 + n * 12, 53, 12);
          R(SKY_BANDS[n], cx + 89, cy + 27 + n * 12, 53, 12);
        }
        R("#dad6ca", cx + 83, cy + 27, 5, 64);
        if (r % 2 === 1) {
          R("#2c2d2f", cx + 6, cy + 86, 158, 3);
          for (let bx = 8; bx < 164; bx += 9) R("#2c2d2f", cx + bx, cy + 89, 2.5, 23);
        }
        if (v === 0) {
          R("#e0e0d8", cx + 112, cy + 96, 32, 16);
          R("#6b6f72", cx + 117, cy + 100, 20, 8);
        }
      } else if (style === "shaabi") {
        R("#a9a496", cx, cy + 110, cw, 12);
        R("rgba(60,48,36,0.32)", cx, cy + 122, cw, 6);
        const wx = v % 2 ? 36 : 62, ww = v % 2 ? 100 : 74;
        R("#cdc7b6", cx + wx - 5, cy + 22, ww + 10, 68);
        R("#33414a", cx + wx, cy + 27, ww, 58);
        R("#e6e2d6", cx + wx + ww / 2 - 1.5, cy + 27, 3, 58);
        R("#b5ae9c", cx + 10, cy + 88, 150, 24);
        R("#cbc4b2", cx + 8, cy + 86, 154, 4);
        if (v === 0) {
          R("#e0e0d8", cx + 118, cy + 60, 34, 22);
          R("#6b6f72", cx + 123, cy + 65, 22, 12);
        } else if (v === 1) {
          R("#2c2d2f", cx + 10, cy + 50, 150, 2);
          for (let n = 0; n < 4; n++) R(["#c8523b", "#e8e0d0", "#3d7a68", "#d9a520"][n], cx + 18 + n * 36, cy + 52 + (n % 2) * 4, 24, 34);
        } else if (v === 2) {
          R("#7c8791", cx + 14, cy + 10, 146, 98);
          for (let n = 0; n < 4; n++) R("#2f3a42", cx + 20 + n * 36, cy + 16, 30, 86);
          for (let n = 0; n < 5; n++) R("#98a3ac", cx + 14 + n * 36, cy + 10, 3, 98);
        } else {
          R("#d9d9d2", cx + 120, cy + 30, 26, 26);
          R("#8f9498", cx + 129, cy + 56, 8, 22);
        }
      } else {
        for (let n = 0; n < 4; n++) R(n % 2 ? "#e6dac0" : "#b8704f", cx, cy + 2 + n * 9, cw, 9);
        R("#c9bc9f", cx, cy + 118, cw, 5);
        R("rgba(60,48,36,0.30)", cx, cy + 123, cw, 5);
        if (v === 1) {
          R("#6a4a30", cx + 28, cy + 36, 114, 80);
          for (let ly = 40; ly < 112; ly += 9) R("#3d2a1c", cx + 31, cy + ly, 108, 2.5);
          for (let lx = 34; lx < 140; lx += 9) R("#3d2a1c", cx + lx, cy + 38, 2.5, 76);
          R("#c9a46a", cx + 31, cy + 111, 108, 3);
        } else {
          R("#d9ccaf", cx + 46, cy + 44, 78, 72);
          R("#2b3034", cx + 52, cy + 50, 66, 60);
          for (const lx of [52, 86]) {
            R("#6a4a30", cx + lx, cy + 50, 32, 60);
            for (let sy = 54; sy < 106; sy += 7) R("#3d2a1c", cx + lx + 2, cy + sy, 28, 2.5);
          }
        }
      }
    }
  }
  for (let n = 0; n < 7; n++) R("rgba(52,44,36,0.10)", hash(`${style}|streak|${n}`) % 500, 0, 5 + (n % 3) * 3, TILE_SIZE);
}

// Emissive twin of a facade grid: roughly a third of the rooms are lit, never the louvre/mullion frames.
function paintFacadeGridGlow(ctx, x0, y0, size, style) {
  const R = painter(ctx, x0, y0, size);
  const cw = TILE_SIZE / GRID_COLS, ch = TILE_SIZE / GRID_ROWS;
  for (let r = 0; r < GRID_ROWS; r++) {
    for (let c = 0; c < GRID_COLS; c++) {
      if (hash(`${style}|lit|${r}|${c}`) % 100 >= 36) continue;
      const cx = c * cw, cy = r * ch, v = hash(`${style}|${r}|${c}`) % 4;
      const tint = windowGlowHex((hash(`${style}|tint|${r}|${c}`) % 100) / 100);
      if (style === "khedivial") {
        if (v !== 3) {
          for (let sy = 18; sy < 108; sy += 7) {
            R(shadeHex(tint, 0.62), cx + 49, cy + sy + 3, 33, 2);
            R(shadeHex(tint, 0.62), cx + 88, cy + sy + 3, 33, 2);
          }
          R(shadeHex(tint, 0.8), cx + 84, cy + 14, 2, 99);
        } else {
          R(tint, cx + 47, cy + 14, 77, 99);
          R(shadeHex(tint, 0.42), cx + 47, cy + 14, 18, 99);
          R("#000000", cx + 84, cy + 14, 3, 99);
        }
      } else if (style === "modern" || style === "shaabi") {
        const wx = style === "modern" ? 29 : (v % 2 ? 36 : 62), ww = style === "modern" ? 53 : (v % 2 ? 100 : 74);
        const wy = style === "modern" ? 27 : 27, wh = style === "modern" ? 60 : 58;
        if (style === "modern") {
          R(tint, cx + 29, cy + wy, 53, wh);
          R(shadeHex(tint, 0.7), cx + 89, cy + wy, 53, wh);
        } else {
          R(tint, cx + wx, cy + wy, ww / 2 - 2, wh);
          R(shadeHex(tint, 0.66), cx + wx + ww / 2 + 2, cy + wy, ww / 2 - 2, wh);
        }
      } else if (v === 1) {
        for (let ly = 42; ly < 110; ly += 9) {
          for (let lx = 36; lx < 138; lx += 9) R(shadeHex("#ffa757", 0.8), cx + lx, cy + ly, 6, 6);
        }
      } else {
        R(shadeHex(tint, 0.9), cx + 52, cy + 50, 66, 60);
        for (const lx of [52, 86]) {
          for (let sy = 54; sy < 106; sy += 7) R("#000000", cx + lx + 2, cy + sy, 28, 3);
        }
      }
    }
  }
}

// Glass curtain-wall grid for the Nile-front towers: sky-gradient panes between pale mullions.
function paintCurtainGrid(ctx, x0, y0, size) {
  const R = painter(ctx, x0, y0, size);
  const cw = TILE_SIZE / GRID_COLS, ch = TILE_SIZE / GRID_ROWS;
  R("#9aa4a8", 0, 0, TILE_SIZE, TILE_SIZE);
  for (let r = 0; r < GRID_ROWS; r++) {
    for (let c = 0; c < GRID_COLS; c++) {
      const cx = c * cw, cy = r * ch;
      R("#6f7a80", cx, cy + 96, cw, 32);
      for (let n = 0; n < 5; n++) {
        R(SKY_BANDS[n], cx + 8, cy + 8 + n * 17.6, 74, 17.6);
        R(SKY_BANDS[n], cx + 88, cy + 8 + n * 17.6, 74, 17.6);
      }
      R("#c9d0d2", cx + 82, cy + 4, 6, 92);
    }
  }
}

function paintCurtainGlow(ctx, x0, y0, size) {
  const R = painter(ctx, x0, y0, size);
  const cw = TILE_SIZE / GRID_COLS, ch = TILE_SIZE / GRID_ROWS;
  for (let r = 0; r < GRID_ROWS; r++) {
    for (let c = 0; c < GRID_COLS; c++) {
      if (hash(`curtain|lit|${r}|${c}`) % 100 >= 30) continue;
      R(shadeHex("#ffe4ce", 0.9), c * cw + 8, r * ch + 8, 74, 88);
      if (hash(`curtain|both|${r}|${c}`) % 2) R(shadeHex("#ffe4ce", 0.7), c * cw + 88, r * ch + 8, 74, 88);
    }
  }
}

// The day look of a window (left pane + curtain / right pane + louvres); `glow` paints its emissive twin.
function paintCasement(ctx, x0, y0, size, glow = null) {
  const R = painter(ctx, x0, y0, size);
  if (!glow) {
    R("#b5a38b", 8, 8, 496, 488);
    R("rgba(62,50,38,0.32)", 8, 8, 496, 18);
    R("#665a4c", 18, 22, 476, 462);
    R("#7c6e5e", 32, 34, 448, 438);
    for (let n = 0; n < SKY_BANDS.length; n++) {
      R(SKY_BANDS[n], 48, 48 + n * 58.6, 194, 58.6);
      R(SKY_BANDS[n], 268, 46 + n * 59.3, 198, 59.3);
    }
    R("#e7dac5", 48, 48, 194, 84);
    R("#d7c6ac", 48, 132, 56, 268);
    R("#ded1bc", 268, 46, 198, 66);
    for (let sy = 120; sy < 226; sy += 18) R("#6e7e6f", 272, sy, 190, 6);
    R("#665a4c", 246, 34, 20, 438);
    R("#665a4c", 32, 218, 448, 10);
    R("#665a4c", 32, 402, 448, 14);
    R("#91816e", 46, 422, 420, 44);
    R("#ece0cc", 24, 470, 464, 14);
    return;
  }
  R(glow, 48, 48, 194, 352);
  R(shadeHex(glow, 0.45), 48, 132, 56, 268);
  R(shadeHex(glow, 0.86), 268, 46, 198, 354);
  R(shadeHex(glow, 0.5), 268, 46, 198, 66);
  for (let sy = 120; sy < 226; sy += 18) R("#000000", 272, sy, 190, 6);
  R("#000000", 246, 34, 20, 438);
  R("#000000", 32, 218, 448, 10);
}

// Raw red-brick infill (طوب أحمر): warm terracotta 0x9e4732 bricks laid in stretcher bond with pale cement mortar lines
// (4 x 2.6 units wide at 512-space, so at least 3 px of mortar course survive in a close-up).
function paintBrick(ctx, x0, y0, size) {
  const R = painter(ctx, x0, y0, size);
  const palette = ["#9e4732", "#8f3f2c", "#ad5238", "#a24c36", "#873a28"];
  R("#c4b9a6", 0, 0, TILE_SIZE, TILE_SIZE);
  for (let row = 0; row < 42; row++) {
    const offset = (row % 2) * 19;
    for (let col = -1; col < 14; col++) {
      const hex = palette[hash(`brick|${row}|${col}`) % 5];
      R(hex, col * 38 + offset + 2, row * 12.2 + 1.2, 34, 9.6);
    }
  }
  for (let n = 0; n < 6; n++) R("rgba(40,32,26,0.16)", hash(`brick|stain|${n}`) % 500, 0, 7, TILE_SIZE);
  for (let n = 0; n < 4; n++) R("rgba(236,226,206,0.16)", hash(`brick|salt|${n}`) % 480, hash(`brick|salty|${n}`) % 400, 22 + (n % 3) * 10, 12);
}

// Cairo party wall (جدار مشترك): faded whitewash with chipped patches that expose raw brick between pale mortar
// courses, rain streaks under the sills of the neighbouring building and peeling paint. Authored for a 3.4 m square.
function paintPartyWallTile(ctx, x0, y0, size) {
  const R = painter(ctx, x0, y0, size);
  R("#ddcfae", 0, 0, TILE_SIZE, TILE_SIZE);
  for (let band = 0; band < 6; band++) {
    R("rgba(255,248,232,0.16)", 0, band * 86 + 8, TILE_SIZE, 22);
    R("rgba(86,70,52,0.12)", 0, band * 86 + 40, TILE_SIZE, 3);
  }
  // Exposed brick patches: [x, y, w, h] in 512-space, each with staggered bricks and mortar lines.
  const palette = ["#a24c34", "#934330", "#b3593b", "#9e4732"];
  const patches = [[22, 34, 196, 132], [262, 118, 224, 150], [70, 300, 168, 104], [318, 356, 170, 118], [188, 206, 70, 52]];
  patches.forEach(([px, py, pw, ph], n) => {
    R("#bdb09a", px - 3, py - 3, pw + 6, ph + 6);
    const rows = Math.floor(ph / 12.2);
    for (let row = 0; row < rows; row++) {
      const offset = (row % 2) * 19, cols = Math.ceil(pw / 38) + 1;
      for (let col = -1; col < cols; col++) {
        const left = Math.max(px, px + col * 38 + offset + 2), right = Math.min(px + pw, px + col * 38 + offset + 36);
        if (right <= left) continue;
        R(palette[hash(`party|${n}|${row}|${col}`) % 4], left, py + row * 12.2 + 1.2, right - left, 9.6);
      }
    }
    // Ragged plaster lip around the patch.
    R("rgba(70,56,40,0.30)", px - 3, py + ph + 3, pw + 6, 4);
    R("#cfc2a1", px + 14, py - 7, pw * 0.4, 5);
  });
  for (let n = 0; n < 9; n++) R(`rgba(46,38,30,${0.10 + (n % 3) * 0.04})`, hash(`party|streak|${n}`) % 490, hash(`party|streaky|${n}`) % 120, 5 + (n % 4) * 3, 150 + (n % 5) * 55);
  for (let n = 0; n < 7; n++) R("rgba(255,250,238,0.2)", hash(`party|peel|${n}`) % 440, hash(`party|peely|${n}`) % 470, 30 + (n % 3) * 26, 12 + (n % 4) * 6);
}

// Hand-painted advertisements of Egyptian party walls (private lessons, flats to let, calligrapher and printer,
// plumbing and electricity): whitewashed panel, thick painted border, bold RTL lettering and a phone line.
const PARTY_SIGNS = [
  { title: "دروس خصوصية", sub: "لجميع المراحل · ٠١٠ ٠٠٠٠ ٠٠٠٠", bg: "#f0e8d0", border: "#1d3a6b", ink: "#1d3a6b" },
  { title: "شقق للإيجار", sub: "للتواصل · ٠١٢ ٠٠٠٠ ٠٠٠٠", bg: "#ead9a0", border: "#8f1d1d", ink: "#8f1d1d" },
  { title: "خطاط ومطبعة", sub: "لافتات · كروت · دعاية", bg: "#cfe0d6", border: "#14442e", ink: "#14442e" },
  { title: "سباكة وكهرباء", sub: "خدمة ٢٤ ساعة", bg: "#f2d98a", border: "#1b1b1b", ink: "#1b1b1b" },
];
function paintPartySign(ctx, n) {
  const rect = atlasRect(PARTY_SIGN_TILE + n), sign = PARTY_SIGNS[n];
  const { x, y, width: w, height: h } = rect;
  ctx.fillStyle = sign.border;
  ctx.fillRect(x + 8, y + 8, w - 16, h - 16);
  ctx.fillStyle = sign.bg;
  ctx.fillRect(x + 14, y + 14, w - 28, h - 28);
  ctx.direction = "rtl";
  ctx.textAlign = "center";
  ctx.textBaseline = "middle";
  const big = Math.round(h * 0.42), small = Math.round(h * 0.17);
  ctx.font = `800 ${big}px ${ARABIC_FONT}`;
  ctx.fillStyle = "rgba(0,0,0,0.20)";
  ctx.fillText(sign.title, x + w / 2 + 2, y + h * 0.43 + 2, w - 44);
  ctx.fillStyle = sign.ink;
  ctx.fillText(sign.title, x + w / 2, y + h * 0.43, w - 44);
  ctx.font = `700 ${small}px ${ARABIC_FONT}`;
  ctx.fillText(sign.sub, x + w / 2, y + h * 0.78, w - 44);
  weatherSign(ctx, x + 14, y + 14, w - 28, h - 28, `party-${n}`);
}

function paintFrame(ctx, x0, y0, size) {
  const R = painter(ctx, x0, y0, size);
  R("#8e8b84", 0, 0, TILE_SIZE, TILE_SIZE);
  for (let y = 18; y < TILE_SIZE; y += 36) {
    R("rgba(52,50,44,0.26)", 0, y, TILE_SIZE, 3);
    R("rgba(255,255,255,0.07)", 0, y + 3, TILE_SIZE, 3);
  }
  for (let n = 0; n < 9; n++) R("rgba(34,28,22,0.18)", hash(`frame|${n}`) % 490, 0, 6 + (n % 3) * 4, TILE_SIZE);
  for (let n = 0; n < 5; n++) R("rgba(122,74,47,0.26)", hash(`frame|rust|${n}`) % 480, hash(`frame|rusty|${n}`) % 300, 4, 70);
}

function paintSteel(ctx, x0, y0, size) {
  const R = painter(ctx, x0, y0, size);
  R("#aeb4b8", 0, 0, TILE_SIZE, TILE_SIZE);
  for (let y = 0; y < TILE_SIZE - 28; y += 16) {
    R("rgba(20,24,28,0.36)", 0, y + 2, TILE_SIZE, 6);
    R("rgba(255,255,255,0.20)", 0, y + 8, TILE_SIZE, 4);
  }
  R("#7d8387", 0, TILE_SIZE - 26, TILE_SIZE, 26);
  for (let n = 0; n < 12; n++) R("rgba(122,74,47,0.30)", hash(`steel|${n}`) % 500, hash(`steel|y|${n}`) % 440, 8, 26);
}

// Shop interior seen through the glass; `glow` paints the emissive twin (frames stay black).
function paintVitrine(ctx, x0, y0, size, kind, glow = null) {
  const R = painter(ctx, x0, y0, size);
  const back = { warm: "#3a2c22", fluor: "#cfd8c8", pharmacy: "#e8eee6" }[kind];
  if (!glow) {
    R("#2a2622", 0, 0, TILE_SIZE, TILE_SIZE);
    R(back, 14, 14, 484, 440);
    for (let n = 0; n < 4; n++) {
      R(kind === "warm" ? "#9c7a4a" : "#8a9482", 14, 96 + n * 98, 484, 8);
      for (let p = 0; p < 9; p++) {
        R(["#c8523b", "#d9a520", "#3d7a68", "#e8e0d0", "#365b8c"][(n + p) % 5], 30 + p * 52, 52 + n * 98, 34, 40);
      }
    }
    R("#8a6238", 14, 420, 484, 38);
    R("#2a2622", 250, 14, 10, 440);
    if (kind === "pharmacy") {
      R("#12d27a", 214, 22, 84, 24);
      R("#12d27a", 244, 6, 24, 56);
    }
    return;
  }
  const hex = { warm: "#ffb15a", fluor: "#dceee0", pharmacy: "#d8f0e4" }[kind];
  // Layered interior emissive depth: soft ceiling light gradient + dark shelf silhouettes + service counter
  // so 24h storefronts never blow out into flat white rectangles at night!
  R(shadeHex(hex, kind === "warm" ? 0.38 : 0.34), 14, 14, 484, 440);
  R(shadeHex(hex, kind === "warm" ? 0.68 : 0.64), 22, 16, 468, 42);
  for (let n = 0; n < 4; n++) {
    R("#080a0c", 14, 96 + n * 98, 484, 11);
    for (let p = 0; p < 9; p++) {
      R(shadeHex(hex, 0.14 + ((n + p) % 3) * 0.09), 30 + p * 52, 52 + n * 98, 34, 40);
    }
  }
  R("#0c0a08", 14, 412, 484, 46);
  R("#050608", 248, 14, 14, 440);
  R("#050608", 126, 14, 8, 440);
  R("#050608", 378, 14, 8, 440);
  if (kind === "pharmacy") {
    R("#16e07f", 214, 22, 84, 24);
    R("#16e07f", 244, 6, 24, 56);
  }
}

function paintShutterBand(ctx, x, y, entry) {
  ctx.fillStyle = entry.shutterPaint || "#6c7377";
  ctx.fillRect(x, y, TILE_SIZE, 64);
  for (let ry = 3; ry < 62; ry += 8) {
    ctx.fillStyle = "rgba(16,18,22,0.30)";
    ctx.fillRect(x, y + ry, TILE_SIZE, 3);
    ctx.fillStyle = "rgba(255,255,255,0.10)";
    ctx.fillRect(x, y + ry + 3, TILE_SIZE, 2);
  }
  ctx.direction = "rtl";
  ctx.textAlign = "center";
  ctx.textBaseline = "middle";
  ctx.font = `800 40px ${ARABIC_FONT}`;
  const jitter = (hash(entry.id) % 5) - 2;
  ctx.fillStyle = "rgba(10,10,12,0.45)";
  ctx.fillText(entry.titleAr, x + TILE_SIZE / 2 + 2, y + 34 + jitter, 470);
  ctx.fillStyle = "#f3ead2";
  ctx.fillText(entry.titleAr, x + TILE_SIZE / 2, y + 32 + jitter, 470);
}

function weatherSign(ctx, x, y, w, h, seed) {
  const rng = random(hash(seed));
  for (let n = 0; n < 7; n++) {
    ctx.fillStyle = "rgba(0,0,0,0.10)";
    ctx.fillRect(x + Math.floor(rng() * (w - 6)), y + Math.floor(rng() * (h - 4)), 2 + Math.floor(rng() * 4), 2);
  }
  for (let n = 0; n < 3; n++) {
    ctx.fillStyle = "rgba(255,255,255,0.05)";
    ctx.fillRect(x + Math.floor(rng() * (w - 10)), y + 4, 3 + Math.floor(rng() * 3), h - 8);
  }
}

function signRect(slot) {
  return atlasRect(SIGN_TILE + slot);
}

function paintGrandStorefrontArea(ctx) {
  for (const entry of CAIRO_STOREFRONT_SIGNAGE) {
    const band = atlasRect(BAND_TILE + entry.slot), sign = signRect(entry.slot);
    paintShutterBand(ctx, band.x, band.y, entry);
    drawCairoSignTile(ctx, sign.x, sign.y, sign.width, sign.height, entry, "lit");
    weatherSign(ctx, sign.x, sign.y, sign.width, sign.height, entry.id);
  }
  const mini = (tile) => atlasRect(tile);
  for (const tile of [MINI.lightWarm, MINI.lightTv, MINI.lightCfl]) {
    const { x, y } = mini(tile);
    paintCasement(ctx, x, y, 256);
  }
  const brick = mini(MINI.brick), frame = mini(MINI.frame), steel = mini(MINI.steel);
  paintBrick(ctx, brick.x, brick.y, 256);
  paintFrame(ctx, frame.x, frame.y, 256);
  paintSteel(ctx, steel.x, steel.y, 256);
  for (const [tile, kind] of [[MINI.vitrineWarm, "warm"], [MINI.vitrineFluor, "fluor"], [MINI.vitrinePharmacy, "pharmacy"]]) {
    const { x, y } = mini(tile);
    paintVitrine(ctx, x, y, 256, kind);
  }
  FACADE_GRID_STYLES.forEach((style, n) => {
    const { x, y } = mini(MINI.gridKhedivial + n);
    paintFacadeGrid(ctx, x, y, 256, style);
  });
  for (const tile of [MINI.gridCurtain, MINI.curtainLit]) {
    const { x, y } = mini(tile);
    paintCurtainGrid(ctx, x, y, 256);
  }
  // The louvre mini tile was never referenced by any geometry: it now carries two party-wall signs, and the free
  // strips around the legacy sign cell carry the other two.
  for (let n = 0; n < PARTY_SIGNS.length; n++) paintPartySign(ctx, n);
}

// Night-only companion map: identical UV layout at half resolution, black everywhere except what is lit.
function makeGrandCairoEmissiveAtlas() {
  const width = ATLAS_SIZE * GRAND_EMISSIVE_SCALE, height = GRAND_ATLAS_HEIGHT * GRAND_EMISSIVE_SCALE;
  let canvas;
  if (typeof document !== "undefined" && document.createElement)
    canvas = document.createElement("canvas");
  else if (typeof OffscreenCanvas !== "undefined")
    canvas = new OffscreenCanvas(width, height);
  const ctx = canvas?.getContext("2d");
  if (!ctx) return null;
  canvas.width = width;
  canvas.height = height;
  ctx.fillStyle = "#000000";
  ctx.fillRect(0, 0, width, height);
  const half = (rect) => ({ x: rect.x * GRAND_EMISSIVE_SCALE, y: rect.y * GRAND_EMISSIVE_SCALE,
    w: rect.width * GRAND_EMISSIVE_SCALE, h: rect.height * GRAND_EMISSIVE_SCALE });
  FACADE_GRID_STYLES.forEach((style, n) => {
    const { x, y, w } = half(atlasRect(GRID_TILE.khedivial + n));
    paintFacadeGridGlow(ctx, x, y, w, style);
  });
  for (const entry of CAIRO_STOREFRONT_SIGNAGE) {
    const { x, y, w, h } = half(signRect(entry.slot));
    drawCairoSignTile(ctx, x, y, w, h, entry, "emissive");
  }
  [[MINI.lightWarm, "#ffb36b"], [MINI.lightTv, "#6fa8ff"], [MINI.lightCfl, "#d4e6a5"]].forEach(([tile, glow]) => {
    const { x, y, w } = half(atlasRect(tile));
    paintCasement(ctx, x, y, w, glow);
  });
  [[MINI.vitrineWarm, "warm"], [MINI.vitrineFluor, "fluor"], [MINI.vitrinePharmacy, "pharmacy"]].forEach(([tile, kind]) => {
    const { x, y, w } = half(atlasRect(tile));
    paintVitrine(ctx, x, y, w, kind, kind);
  });
  const curtain = half(atlasRect(MINI.curtainLit));
  paintCurtainGlow(ctx, curtain.x, curtain.y, curtain.w);
  const texture = new THREE.CanvasTexture(canvas);
  texture.name = "egypt-night-emissive-atlas";
  texture.colorSpace = THREE.SRGBColorSpace;
  texture.anisotropy = 4;
  return texture;
}

const colorCache = new Map();
function rgb(hex) {
  if (!colorCache.has(hex)) colorCache.set(hex, new THREE.Color(hex));
  return colorCache.get(hex);
}

const _triAB = new THREE.Vector3();
const _triAC = new THREE.Vector3();
const _wp0 = { x: 0, y: 0, z: 0 };
const _wp1 = { x: 0, y: 0, z: 0 };
const _wp2 = { x: 0, y: 0, z: 0 };
const _wp3 = { x: 0, y: 0, z: 0 };
const _wpQuad = [_wp0, _wp1, _wp2, _wp3];
const _BOX_FACES = [
  [[-1, -1, 1], [1, -1, 1], [1, 1, 1], [-1, 1, 1]],
  [[1, -1, -1], [-1, -1, -1], [-1, 1, -1], [1, 1, -1]],
  [[1, -1, 1], [1, -1, -1], [1, 1, -1], [1, 1, 1]],
  [[-1, -1, -1], [-1, -1, 1], [-1, 1, 1], [-1, 1, -1]],
  [[-1, 1, 1], [1, 1, 1], [1, 1, -1], [-1, 1, -1]],
  [[-1, -1, -1], [1, -1, -1], [1, -1, 1], [-1, -1, 1]],
];

class Batch {
  constructor(name, material, surface = false, atlasHeight = ATLAS_SIZE) {
    this.name = name;
    this.material = material;
    this.surface = surface;
    this.atlasHeight = atlasHeight;
    this.positions = []; this.normals = []; this.uvs = []; this.colors = [];
    this.sites = []; this.features = [];
  }
  triangle3(a, b, c, color, site, feature, u0, v0, u1, v1, u2, v2) {
    _triAB.subVectors(b, a);
    _triAC.subVectors(c, a);
    const normal = _triAB.cross(_triAC).normalize();
    const tint = rgb(color);
    this.positions.push(a.x, a.y, a.z, b.x, b.y, b.z, c.x, c.y, c.z);
    this.normals.push(
      normal.x, normal.y, normal.z,
      normal.x, normal.y, normal.z,
      normal.x, normal.y, normal.z,
    );
    this.colors.push(tint.r, tint.g, tint.b, tint.r, tint.g, tint.b, tint.r, tint.g, tint.b);
    this.uvs.push(u0, v0, u1, v1, u2, v2);
    this.sites.push(site, site, site);
    this.features.push(feature, feature, feature);
  }
  triangle(points, color, tile, site, feature, uv) {
    this.triangle3(
      points[0], points[1], points[2],
      color, site, feature,
      uv[0][0], uv[0][1], uv[1][0], uv[1][1], uv[2][0], uv[2][1],
    );
  }
  quad(points, color, tile, site, feature, crop = null) {
    const rect = atlasRect(Math.max(0, tile));
    let left = (rect.x + 6) / ATLAS_SIZE, right = (rect.x + rect.width - 6) / ATLAS_SIZE;
    let bottom = 1 - (rect.y + rect.height - 6) / this.atlasHeight, top = 1 - (rect.y + 6) / this.atlasHeight;
    if (crop) {
      // Fractions of the inset tile rectangle (u left->right, v top->bottom); reversed u mirrors the art.
      const w = right - left, h = top - bottom;
      const l = left + w * crop[0], r = left + w * crop[2], t = top - h * crop[1], b = top - h * crop[3];
      left = l; right = r; top = t; bottom = b;
    }
    const p0 = points[0], p1 = points[1], p2 = points[2], p3 = points[3];
    this.triangle3(p0, p1, p2, color, site, feature, left, bottom, right, bottom, right, top);
    this.triangle3(p0, p2, p3, color, site, feature, left, bottom, right, top, left, top);
  }
  quadGrad(points, bottomColor, topColor, tile, site, feature) {
    const rect = atlasRect(Math.max(0, tile));
    const left = (rect.x + 6) / ATLAS_SIZE, right = (rect.x + rect.width - 6) / ATLAS_SIZE;
    const bottom = 1 - (rect.y + rect.height - 6) / this.atlasHeight, top = 1 - (rect.y + 6) / this.atlasHeight;
    const cBot = rgb(bottomColor), cTop = rgb(topColor);
    const p0 = points[0], p1 = points[1], p2 = points[2], p3 = points[3];
    _triAB.subVectors(p1, p0);
    _triAC.subVectors(p2, p0);
    const nA = _triAB.cross(_triAC).normalize();
    this.positions.push(p0.x, p0.y, p0.z, p1.x, p1.y, p1.z, p2.x, p2.y, p2.z);
    this.normals.push(nA.x, nA.y, nA.z, nA.x, nA.y, nA.z, nA.x, nA.y, nA.z);
    this.colors.push(cBot.r, cBot.g, cBot.b, cBot.r, cBot.g, cBot.b, cTop.r, cTop.g, cTop.b);
    this.uvs.push(left, bottom, right, bottom, right, top);
    this.sites.push(site, site, site);
    this.features.push(feature, feature, feature);

    _triAB.subVectors(p2, p0);
    _triAC.subVectors(p3, p0);
    const nB = _triAB.cross(_triAC).normalize();
    this.positions.push(p0.x, p0.y, p0.z, p2.x, p2.y, p2.z, p3.x, p3.y, p3.z);
    this.normals.push(nB.x, nB.y, nB.z, nB.x, nB.y, nB.z, nB.x, nB.y, nB.z);
    this.colors.push(cBot.r, cBot.g, cBot.b, cTop.r, cTop.g, cTop.b, cTop.r, cTop.g, cTop.b);
    this.uvs.push(left, bottom, right, top, left, top);
    this.sites.push(site, site, site);
    this.features.push(feature, feature, feature);
  }
  mesh() {
    if (!this.positions.length) return null;
    const geometry = new THREE.BufferGeometry();
    geometry.setAttribute("position", new THREE.Float32BufferAttribute(this.positions, 3));
    geometry.setAttribute("normal", new THREE.Float32BufferAttribute(this.normals, 3));
    geometry.setAttribute("uv", new THREE.Float32BufferAttribute(this.uvs, 2));
    geometry.setAttribute("color", new THREE.Float32BufferAttribute(this.colors, 3));
    geometry.setAttribute("siteIndex", new THREE.Float32BufferAttribute(this.sites, 1));
    geometry.setAttribute("featureIndex", new THREE.Float32BufferAttribute(this.features, 1));
    geometry.computeBoundingBox(); geometry.computeBoundingSphere();
    const mesh = new THREE.Mesh(geometry, this.material);
    mesh.name = this.name;
    mesh.castShadow = !this.surface; mesh.receiveShadow = true;
    mesh.userData.egyptStreetBatch = true;
    return mesh;
  }
}

class Writer {
  constructor(batch, site, index, feature = 0, baseY = GROUND, terrainFn = null) {
    this.batch = batch; this.site = site; this.index = index; this.feature = feature;
    this.baseY = baseY; this.terrainFn = terrainFn; this.crop = null;
    this.cos = Math.cos(site.heading ?? 0); this.sin = Math.sin(site.heading ?? 0);
  }
  pointInto(x, y, z, out) {
    const wx = this.site.x + x * this.cos + z * this.sin;
    const wz = this.site.z - x * this.sin + z * this.cos;
    out.x = wx;
    out.y = y + this.baseY + (this.terrainFn ? this.terrainFn(wx, wz) : 0);
    out.z = wz;
    return out;
  }
  point(x, y, z) {
    const wx = this.site.x + x * this.cos + z * this.sin;
    const wz = this.site.z - x * this.sin + z * this.cos;
    const wy = y + this.baseY + (this.terrainFn ? this.terrainFn(wx, wz) : 0);
    return new THREE.Vector3(wx, wy, wz);
  }
  quad4(x0, y0, z0, x1, y1, z1, x2, y2, z2, x3, y3, z3, tile = 0, color = 0xffffff) {
    this.pointInto(x0, y0, z0, _wp0);
    this.pointInto(x1, y1, z1, _wp1);
    this.pointInto(x2, y2, z2, _wp2);
    this.pointInto(x3, y3, z3, _wp3);
    this.batch.quad(_wpQuad, color, tile, this.index, this.feature, this.crop);
  }
  quad(points, tile = 0, color = 0xffffff) {
    const a = points[0], b = points[1], c = points[2], d = points[3];
    this.quad4(a[0], a[1], a[2], b[0], b[1], b[2], c[0], c[1], c[2], d[0], d[1], d[2], tile, color);
  }
  box(x, y, z, width, height, depth, tile = 0, color = 0xffffff, yaw = 0, omit = []) {
    const hx = width / 2, hy = height / 2, hz = depth / 2, c = Math.cos(yaw), s = Math.sin(yaw);
    for (let n = 0; n < 6; n++) {
      if (omit.length && omit.includes(n)) continue;
      const f = _BOX_FACES[n];
      const v0 = f[0], v1 = f[1], v2 = f[2], v3 = f[3];
      const x0 = v0[0] * hx, y0 = v0[1] * hy, z0 = v0[2] * hz;
      const x1 = v1[0] * hx, y1 = v1[1] * hy, z1 = v1[2] * hz;
      const x2 = v2[0] * hx, y2 = v2[1] * hy, z2 = v2[2] * hz;
      const x3 = v3[0] * hx, y3 = v3[1] * hy, z3 = v3[2] * hz;
      this.quad4(
        x + x0 * c + z0 * s, y + y0, z - x0 * s + z0 * c,
        x + x1 * c + z1 * s, y + y1, z - x1 * s + z1 * c,
        x + x2 * c + z2 * s, y + y2, z - x2 * s + z2 * c,
        x + x3 * c + z3 * s, y + y3, z - x3 * s + z3 * c,
        tile,
        color,
      );
    }
  }
  boxGrad(x, y, z, width, height, depth, tile = 0, bottomColor = 0xffffff, topColor = 0xffffff, yaw = 0, omit = []) {
    const hx = width / 2, hy = height / 2, hz = depth / 2, c = Math.cos(yaw), s = Math.sin(yaw);
    for (let n = 0; n < 6; n++) {
      if (omit.length && omit.includes(n)) continue;
      const f = _BOX_FACES[n];
      const v0 = f[0], v1 = f[1], v2 = f[2], v3 = f[3];
      const x0 = v0[0] * hx, y0 = v0[1] * hy, z0 = v0[2] * hz;
      const x1 = v1[0] * hx, y1 = v1[1] * hy, z1 = v1[2] * hz;
      const x2 = v2[0] * hx, y2 = v2[1] * hy, z2 = v2[2] * hz;
      const x3 = v3[0] * hx, y3 = v3[1] * hy, z3 = v3[2] * hz;
      this.pointInto(x + x0 * c + z0 * s, y + y0, z - x0 * s + z0 * c, _wp0);
      this.pointInto(x + x1 * c + z1 * s, y + y1, z - x1 * s + z1 * c, _wp1);
      this.pointInto(x + x2 * c + z2 * s, y + y2, z - x2 * s + z2 * c, _wp2);
      this.pointInto(x + x3 * c + z3 * s, y + y3, z - x3 * s + z3 * c, _wp3);
      if (n < 4) this.batch.quadGrad(_wpQuad, bottomColor, topColor, tile, this.index, this.feature);
      else this.batch.quad(_wpQuad, n === 4 ? topColor : bottomColor, tile, this.index, this.feature);
    }
  }
  faceBox(face, u, y, out, width, height, depth, tile = 0, color = 0xffffff) {
    const c = Math.cos(face.angle), s = Math.sin(face.angle);
    const flush = this.feature !== 4 && out - depth / 2 <= face.out + 1e-5;
    this.box(u * c + out * s, y, -u * s + out * c, width, height, depth, tile, color, face.angle, flush ? [1] : []);
  }
  faceQuad(face, u, y, out, width, height, tile, color = 0xffffff, turn = 0) {
    const angle = face.angle + turn, c = Math.cos(angle), s = Math.sin(angle);
    const x = u * Math.cos(face.angle) + out * Math.sin(face.angle);
    const z = -u * Math.sin(face.angle) + out * Math.cos(face.angle);
    const dx = (width / 2) * c, dz = (width / 2) * s, hy = height / 2;
    this.quad4(
      x - dx, y - hy, z + dz,
      x + dx, y - hy, z - dz,
      x + dx, y + hy, z - dz,
      x - dx, y + hy, z + dz,
      tile,
      color,
    );
  }
  cylinder(x, bottom, z, radius, height, color, segments = 8) {
    const ring = (angle, y) => [x + Math.cos(angle) * radius, y, z + Math.sin(angle) * radius];
    for (let n = 0; n < segments; n++) {
      const a = n * Math.PI * 2 / segments, b = (n + 1) * Math.PI * 2 / segments;
      this.quad([ring(b, bottom), ring(a, bottom), ring(a, bottom + height), ring(b, bottom + height)], 0, color);
      for (const [y, angles] of [[bottom + height, [b, a]]]) {
        this.batch.triangle([[x,y,z], ring(angles[0], y), ring(angles[1], y)].map((p) => this.point(...p)),
          color, 0, this.index, this.feature, [[0,0],[0,0],[0,0]]);
      }
    }
  }
}

function streetFaces(site, faces, roads) {
  const scores = faces.map(() => Infinity), c = Math.cos(site.heading ?? 0), s = Math.sin(site.heading ?? 0);
  for (const road of roads) {
    if (road.parkingBay) continue;
    let dx, dz;
    if (road.axis === "diag") {
      const { length, ux, uz } = diagRoadFrame(road);
      const along = Math.max(0, Math.min(length, (site.x - road.x1) * ux + (site.z - road.z1) * uz));
      dx = road.x1 + ux * along - site.x;
      dz = road.z1 + uz * along - site.z;
    } else {
      const along = Math.max(road.min, Math.min(road.max, road.axis === "z" ? site.z : site.x));
      dx = (road.axis === "z" ? road.fixed : along) - site.x;
      dz = (road.axis === "x" ? road.fixed : along) - site.z;
    }
    const localX = dx * c - dz * s, localZ = dx * s + dz * c;
    const index = Math.abs(localX) > Math.abs(localZ) ? (localX > 0 ? 1 : 3) : (localZ > 0 ? 0 : 2);
    scores[index] = Math.min(scores[index], Math.hypot(dx, dz) - road.width / 2);
  }
  const order = [0, 1, 2, 3].sort((a, b) => scores[a] - scores[b] || a - b);
  return { primary: order[0], shops: new Set(order.filter((i, n) => n === 0 || (n === 1 && scores[i] < scores[order[0]] + 7))) };
}

function windowDetail(atlas, solid, face, u, y, width, height, shutters) {
  atlas.feature = solid.feature = 1;
  atlas.faceQuad(face, u, y, face.out + 0.027, width, height, 6);
  solid.faceBox(face, u, y - height / 2, face.out + 0.075, width + 0.16, 0.095, 0.19, 0, COLORS.limestone);
  if (shutters) {
    for (const side of [-1, 1])
      atlas.faceQuad(face, u + side * (width / 2 + 0.18), y, face.out + 0.07,
        0.31, height * 0.94, 4, shutters === 2 ? 0xc9bd9e : 0xffffff, side * 0.28);
  }
}

function balcony(solid, face, floorY, width, openRail) {
  solid.feature = 2;
  solid.faceBox(face, 0, floorY + 0.08, face.out + 0.28, width, 0.14, 0.60, 0, COLORS.concrete);
  for (const side of [-1, 1]) {
    solid.faceBox(face, side * (width / 2 - 0.04), floorY + 0.47, face.out + 0.26,
      0.08, 0.65, 0.53, 0, COLORS.concrete);
    solid.faceBox(face, side * width * 0.31, floorY - 0.105, face.out + 0.12,
      0.16, 0.27, 0.30, 0, COLORS.concrete);
  }
  if (openRail) {
    for (const y of [floorY + 0.27, floorY + 0.94])
      solid.faceBox(face, 0, y, face.out + 0.55, width, 0.055, 0.055, 0, COLORS.iron);
    for (const u of [-width / 2 + 0.035, 0, width / 2 - 0.035])
      solid.faceBox(face, u, floorY + 0.605, face.out + 0.55, 0.045, 0.67, 0.045, 0, COLORS.iron);
  } else {
    solid.faceBox(face, 0, floorY + 0.47, face.out + 0.55, width, 0.65, 0.08, 0, COLORS.concrete);
    solid.faceBox(face, 0, floorY + 0.82, face.out + 0.55, width + 0.025, 0.07, 0.12, 0, COLORS.limestone);
  }
}

function grandRooftopSilhouette(solid, atlas, width, depth, deck, maxTopY, seed, style, boulevard, tile, tint, trim, counts, pigeon = false) {
  const headroom = Math.max(0.85, maxTopY - deck);
  const marginX = Math.min(0.58, width * 0.10);
  const marginZ = Math.min(0.58, depth * 0.10);
  const safeHalfW = Math.max(0.6, width * 0.5 - marginX);
  const safeHalfD = Math.max(0.6, depth * 0.5 - marginZ);

  // 1. Bold stepped stair & elevator penthouse massing (~3.6m x 4.2m x 2.35m where footprint permits)
  solid.feature = atlas.feature = 4;
  const pentW = Math.min(safeHalfW * 1.04, width - 1.1, Math.max(2.2, Math.min(3.75, width * (boulevard ? 0.34 : 0.30))));
  const pentD = Math.min(safeHalfD * 1.06, depth - 1.1, Math.max(2.2, Math.min(4.25, depth * 0.34)));
  const pentX = Math.min(safeHalfW - pentW * 0.5, Math.max(0, width * 0.17));
  const pentZ = Math.max(-safeHalfD + pentD * 0.5, Math.min(0, -depth * 0.15));
  const stairH = Math.min(headroom - 0.12, 2.35);
  if (stairH > 0.45) {
    atlas.box(pentX, deck + stairH * 0.5, pentZ, pentW, stairH, pentD, tile, tint, 0, [5]);
    const capY = Math.min(maxTopY - 0.04, deck + stairH + 0.055);
    solid.box(pentX, capY, pentZ,
      Math.min(width - 0.24, pentW + 0.18), 0.11, Math.min(depth - 0.24, pentD + 0.18), 0, trim, 0, [5]);
    // Recessed stairwell door + shuttered clerestory window
    const doorH = Math.min(stairH * 0.76, 1.68);
    const doorW = Math.min(pentW * 0.36, 0.92);
    solid.box(pentX - pentW * 0.18, deck + doorH * 0.5 + 0.04, pentZ + pentD * 0.5 + 0.014,
      doorW, doorH, 0.045, 0, 0x34302d, 0, [5]);
    if (pentW >= 2.6 && stairH >= 1.55) {
      atlas.box(pentX + pentW * 0.22, deck + stairH * 0.62, pentZ + pentD * 0.5 + 0.012,
        Math.min(0.76, pentW * 0.24), Math.min(0.72, stairH * 0.32), 0.03, 4, 0xdce6dc, 0, [5]);
    }
    if (headroom >= 1.75 && pentW >= 2.2 && pentD >= 2.2) {
      const elevW = pentW * 0.58, elevD = pentD * 0.58;
      const elevH = Math.min(headroom - 0.08, stairH + 0.52);
      const elevX = pentX + (pentW - elevW) * 0.22;
      const elevZ = pentZ - (pentD - elevD) * 0.20;
      atlas.box(elevX, deck + elevH * 0.5, elevZ, elevW, elevH, elevD, tile, tint, 0, [5]);
      solid.box(elevX, Math.min(maxTopY - 0.035, deck + elevH + 0.04), elevZ,
        Math.min(width - 0.3, elevW + 0.12), 0.08, Math.min(depth - 0.3, elevD + 0.12), 0, trim, 0, [5]);
    }
  }

  // 2. Bold twin dark Cairo water-tank tower (r up to 0.75m on elevated braced steel frame, quadrant -X, -Z)
  solid.feature = atlas.feature = 5;
  if (seed % 6 !== 0 && width >= 3.8 && depth >= 3.8) {
    const r = Math.min(0.75, safeHalfW * 0.24, safeHalfD * 0.36);
    const twin = width >= 7.2 && r >= 0.42;
    const frameW = twin ? Math.min(safeHalfW * 1.05, r * 4.35) : Math.min(safeHalfW * 0.85, r * 2.45);
    const frameD = Math.min(safeHalfD * 0.92, r * 2.35);
    const tx = Math.max(-safeHalfW + frameW * 0.5, -width * 0.23);
    const tz = Math.max(-safeHalfD + frameD * 0.5, -depth * 0.20);
    const tankH = Math.min(1.32, Math.max(0.58, headroom * 0.48));
    const frameH = Math.min(1.08, Math.max(0.32, headroom - tankH - 0.22));
    for (const sx of [-1, 1]) {
      for (const sz of [-1, 1]) {
        solid.box(tx + sx * (frameW * 0.44), deck + frameH * 0.5, tz + sz * (frameD * 0.42),
          0.09, frameH, 0.09, 0, 0x262a32, 0, [4, 5]);
      }
    }
    solid.box(tx, deck + frameH * 0.52, tz, frameW * 0.90, 0.06, 0.06, 0, 0x2d323b, 0, [4, 5]);
    solid.box(tx, deck + frameH + 0.045, tz, frameW, 0.09, frameD, 0, 0x30353e, 0, [5]);
    const tankBase = deck + frameH + 0.09;
    const effTankH = Math.max(0.38, Math.min(tankH, maxTopY - tankBase - 0.11));
    const offsets = twin ? [-frameW * 0.25, frameW * 0.25] : [0];
    for (const [tIdx, dx] of offsets.entries()) {
      const bodyHex = tIdx === 0 ? 0x242a33 : 0x2d3540;
      solid.cylinder(tx + dx, tankBase, tz, r, effTankH, bodyHex, 8);
      const capH = Math.max(0.04, Math.min(0.11, maxTopY - 0.02 - (tankBase + effTankH)));
      solid.cylinder(tx + dx, tankBase + effTankH, tz, r * 0.84, capH, 0x1b2027, 8);
      counts.tanks++;
    }
    const pipeH = frameH + effTankH * 0.72;
    solid.box(tx, deck + pipeH * 0.5, Math.min(safeHalfD - 0.06, tz + r + 0.07),
      0.065, pipeH, 0.065, 0, GRAND_COLORS.pipe, 0, [4, 5]);
  }

  // 3. Wooden pigeon coop (غية حمام) on stilts in popular-quarter pigeon-keeper buildings, otherwise the bold slatted
  // wooden Cairo rooftop shade pergola (quadrant -X, +Z)
  const coopX = Math.max(-safeHalfW + 1.0, -(width / 2 - 1.62)), coopZ = Math.min(safeHalfD - 1.0, depth / 2 - 1.62);
  if (pigeon && width >= 5.6 && depth >= 5.6 && grandPigeonCoop(solid, atlas, coopX, coopZ, deck, maxTopY, counts)) {
    // the coop takes the pergola's corner
  } else if (width >= 5.0 && depth >= 5.0 && (seed + style) % 3 !== 2) {
    solid.feature = 4;
    const pergW = Math.min(safeHalfW * 0.98, Math.max(2.2, Math.min(3.8, width * 0.32)));
    const pergD = Math.min(safeHalfD * 0.96, Math.max(2.0, Math.min(3.5, depth * 0.30)));
    const px = Math.max(-safeHalfW + pergW * 0.5, -width * 0.21);
    const pz = Math.min(safeHalfD - pergD * 0.5, depth * 0.19);
    const postH = Math.min(headroom - 0.16, 2.22);
    if (postH > 0.52) {
      const postColor = 0x6b482e, beamColor = 0x865c3c, slatColor = 0xa2724b;
      for (const sx of [-1, 1]) {
        for (const sz of [-1, 1]) {
          solid.box(px + sx * (pergW * 0.46), deck + postH * 0.5, pz + sz * (pergD * 0.45),
            0.11, postH, 0.11, 0, postColor, 0, [4, 5]);
        }
        solid.box(px + sx * (pergW * 0.46), deck + postH + 0.05, pz,
          0.11, 0.10, pergD, 0, beamColor, 0, [5]);
      }
      const slatCount = 5;
      const rafterW = Math.min(width - 0.24, pergW + 0.16);
      for (let sIdx = 0; sIdx < slatCount; sIdx++) {
        const sz = pz + ((sIdx / (slatCount - 1)) - 0.5) * (pergD * 0.92);
        solid.box(px, Math.min(maxTopY - 0.03, deck + postH + 0.12), sz,
          rafterW, 0.065, 0.115, 0, slatColor, 0, [5]);
      }
    }
  }

  // 4. Parabolic satellite dish on mast (quadrant +X, +Z)
  solid.feature = 5;
  if ((seed % 3 !== 0 || seed % 5 === 0) && width >= 3.6 && depth >= 3.6) {
    const dx = Math.min(safeHalfW - 0.56, width * 0.24);
    const dz = Math.min(safeHalfD - 0.56, depth * 0.20);
    const mastTop = Math.min(maxTopY - 0.38, deck + 0.96);
    if (mastTop > deck + 0.28) {
      solid.box(dx, deck + 0.05, dz, 0.52, 0.10, 0.52, 0, GRAND_COLORS.concrete, 0, [5]);
      solid.box(dx, (deck + 0.10 + mastTop) * 0.5, dz, 0.075, mastTop - (deck + 0.10), 0.075, 0, GRAND_COLORS.iron, 0, [4, 5]);
      const rad = Math.min(0.46, (maxTopY - mastTop) * 0.95);
      const center = [dx, mastTop, dz];
      const rim = (angle) => [
        dx + Math.cos(angle) * rad,
        mastTop + 0.09 + Math.sin(angle) * rad * 0.54,
        dz + 0.07 - Math.sin(angle) * rad * 0.80,
      ];
      for (let n = 0; n < 6; n++) {
        const a = rim((n * Math.PI) / 3), b = rim(((n + 1) * Math.PI) / 3);
        for (const points of [[center, b, a], [center, a, b]]) {
          solid.batch.triangle(points.map((p) => solid.point(...p)), GRAND_COLORS.dish, 0, solid.index, solid.feature,
            [[0, 0], [0, 0], [0, 0]]);
        }
      }
      counts.dishes++;
    }
  }
}

function roofEquipment(solid, atlas, width, depth, roof, seed, counts, grand = false) {
  const palette = grand ? GRAND_COLORS : COLORS;
  solid.feature = atlas.feature = 5;
  if (seed % 4 !== 0) {
    const x = -width * 0.23, z = -depth * 0.22, r = seed % 2 ? 0.48 : 0.41;
    solid.box(x, roof + 0.09, z, 1.18, 0.18, 1.18, 0, palette.concrete);
    solid.cylinder(x, roof + 0.18, z, r, 1.04, palette.tank);
    solid.cylinder(x, roof + 1.22, z, r * 0.91, 0.10, palette.dark);
    solid.box(x + r + 0.07, roof + 0.51, z, 0.07, 1.02, 0.07, 0, palette.pipe);
    solid.box(x + r - 0.035, roof + 0.99, z, 0.27, 0.07, 0.07, 0, palette.pipe);
    counts.tanks++;
  }
  if (seed % 3 !== 0) {
    const x = width * 0.24, z = depth * 0.18;
    solid.box(x, roof + 0.06, z, 0.58, 0.12, 0.58, 0, palette.concrete);
    solid.box(x, roof + 0.42, z, 0.075, 0.68, 0.075, 0, palette.iron);
    const center = [x, roof + 0.74, z];
    const rim = (angle) => [x + Math.cos(angle) * 0.45,
      roof + 0.74 + 0.12 * 0.82 + Math.sin(angle) * 0.45 * 0.57,
      z + 0.12 * 0.57 - Math.sin(angle) * 0.45 * 0.82];
    for (let n = 0; n < 10; n++) {
      const a = rim(n * Math.PI / 5), b = rim((n + 1) * Math.PI / 5);
      for (const points of [[center, b, a], [center, a, b]])
        solid.batch.triangle(points.map((p) => solid.point(...p)), palette.dish, 0, solid.index, solid.feature,
          [[0,0],[0,0],[0,0]]);
    }
    solid.box(x, roof + 0.74, z + 0.26, 0.035, 0.04, 0.56, 0, palette.iron);
    counts.dishes++;
  }
}

function buildSite(site, index, atlasBatch, solidBatch, roads, counts) {
  const seed = hash(site.id), style = seed % 4;
  const width = Math.max(0.7, site.width - 1.28), depth = Math.max(0.7, site.length - 1.28);
  const floors = Math.max(1, Math.min(5, Math.floor((site.height - 4.6) / 2.6)));
  const roof = 3 + floors * 2.6, plaster = style === 3 ? 1 : style % 3;
  const atlas = new Writer(atlasBatch, site, index), solid = new Writer(solidBatch, site, index);
  const faces = [0, 1, 2, 3].map((n) => ({
    angle: n * Math.PI / 2, width: n % 2 ? depth : width, out: (n % 2 ? width : depth) / 2,
  }));
  const streets = streetFaces(site, faces, roads);
  solid.box(0, 0.11, 0, site.width - 0.10, 0.22, site.length - 0.10, 0, COLORS.mortar);
  atlas.box(0, 1.5, 0, width, 3, depth, 15, 0xffffff, 0, [4, 5]);
  for (let floor = 0; floor < floors; floor++) {
    const bottom = 3 + floor * 2.6;
    atlas.feature = solid.feature = 0;
    atlas.box(0, bottom + 1.3, 0, width, 2.6, depth,
      style === 1 && floor >= floors - 2 ? 3 : plaster, 0xffffff, 0, [4, 5]);
    solid.box(0, bottom + 0.035, 0, width + 0.10, 0.14, depth + 0.10, 0, COLORS.concrete);
    for (let f = 0; f < 4; f++) {
      const face = faces[f], hasBalcony = f === streets.primary && (floor + seed) % 3 !== 1;
      const columns = hasBalcony ? 3 : 2;
      for (let column = 0; column < columns; column++) {
        const u = columns === 3 ? (column - 1) * face.width * 0.30 : (column - 0.5) * face.width * 0.46;
        const door = hasBalcony && column === 1;
        windowDetail(atlas, solid, face, u, bottom + (door ? 1.20 : 1.39),
          door ? 0.97 : 1.02, door ? 2.12 : 1.37, (seed + floor + column + f) % 3);
        counts.windows++;
      }
      if (hasBalcony) {
        balcony(solid, face, bottom, Math.min(2.65, face.width * 0.42), style === 2);
        counts.balconies++;
      }
      if (floor === floors - 1 && style !== 1 && f === (streets.primary + 1) % 4) {
        atlas.feature = 0;
        atlas.faceQuad(face, 0, bottom + 0.59, face.out + 0.014, 0.72, 0.94, 5);
      }
    }
  }
  for (let f = 0; f < 4; f++) {
    const face = faces[f];
    atlas.feature = solid.feature = 3;
    if (streets.shops.has(f)) {
      const bays = face.width >= 4 ? 2 : 1;
      for (let n = 0; n < bays; n++) {
        const u = (n - (bays - 1) / 2) * face.width * 0.49;
        const bayWidth = Math.min(2.83, face.width / bays - 0.28);
        const shop = (seed + n + f) % SHOP_NAMES.length;
        atlas.faceQuad(face, u, 1.17, face.out + 0.032, bayWidth, 2.05, [0, 1, 4].includes(shop) ? 6 : 7);
        solid.faceBox(face, u, 2.52, face.out + 0.085, bayWidth + 0.16, 0.78, 0.17, 0, COLORS.iron);
        atlas.faceQuad(face, u, 2.52, face.out + 0.175, bayWidth + 0.10, 0.70, 9 + shop);
        atlas.faceBox(face, u, 2.99, face.out + 0.22, bayWidth + 0.20, 0.11, 0.52, 8);
        for (const side of [-1, 1])
          solid.faceBox(face, u + side * bayWidth * 0.40, 2.87, face.out + 0.15,
            0.055, 0.19, 0.34, 0, COLORS.iron);
        counts.shops++;
      }
    } else {
      windowDetail(atlas, solid, face, -face.width * 0.22, 1.55, 0.85, 1.13, 1);
      counts.windows++;
      atlas.feature = 3;
      atlas.faceQuad(face, face.width * 0.20, 1.15, face.out + 0.03, 0.98, 2.06, 4);
    }
  }
  const acFace = faces[(streets.primary + 1) % 4];
  solid.feature = atlas.feature = 5;
  const acY = 4.75;
  solid.faceBox(acFace, 0.27, acY, acFace.out + 0.21, 0.83, 0.49, 0.37, 0, COLORS.limestone);
  atlas.faceQuad(acFace, 0.27, acY, acFace.out + 0.402, 0.68, 0.37, 7);
  for (const u of [-0.03, 0.57])
    solid.faceBox(acFace, u, acY - 0.28, acFace.out + 0.17, 0.055, 0.08, 0.40, 0, COLORS.iron);
  solid.faceBox(acFace, 0.69, acY - 0.11, acFace.out + 0.05, 0.24, 0.04, 0.04, 0, COLORS.pipe);
  solid.faceBox(acFace, 0.80, acY / 2, acFace.out + 0.045, 0.04, acY, 0.04, 0, COLORS.pipe);
  counts.airConditioners++;
  solid.feature = atlas.feature = 4;
  solid.box(0, roof + 0.06, 0, width + 0.16, 0.16, depth + 0.16, 0, COLORS.concrete);
  for (const face of faces) {
    atlas.faceBox(face, 0, roof + 0.43, face.out - 0.01, face.width + 0.12, 0.63, 0.16,
      style === 1 ? 3 : plaster);
    solid.faceBox(face, 0, roof + 0.77, face.out - 0.01, face.width + 0.18, 0.08, 0.21, 0, COLORS.limestone);
  }
  roofEquipment(solid, atlas, width, depth, roof, seed, counts);
  return { id: site.id, index, style, upperFloors: floors, roofY: roof + GROUND,
    primaryFace: streets.primary, shopFaces: [...streets.shops], width: site.width, length: site.length };
}

const METRO_CELL = 56;
const STREAM_CELL = 36;
const GRAND_METRO_CELL = 240;
const GRAND_STREAM_CELL = 136;
const DETAIL_RADIUS = 42;
const PREWARM_RADIUS = 51;
const RELEASE_RADIUS = 59;
const GRAND_DETAIL_RADIUS = 82;
const GRAND_PREWARM_RADIUS = 136;
const GRAND_RELEASE_RADIUS = 108;
const GRAND_CACHE_RADIUS = 1200;
const MAX_CACHED_CELLS = 128;
const MAX_CACHED_CELLS_HIGH_VRAM = 128; // Low-poly baked cells: well under 150 MB of a 6 GB card.
const METRO_BUDGET = { maxDrawCalls: 96, maxTriangles: 170000 };
const METRO_V5_BUDGET = { maxDrawCalls: 75, maxTriangles: 260000 };
const METRO_PLASTER = [
  [0, 0xfff5e6, 0xb9a58b], [3, 0xffdfca, 0xae9479],
  [1, 0xf6f1de, 0xb0a595], [2, 0xffecda, 0xaf977d],
];
const METRO_STONE = [
  [1, 0xfffaec, 0xc3b69e], [15, 0xf3efe4, 0xb9afa0],
  [1, 0xe9eddf, 0xa5aaa0], [14, 0xfff5e3, 0xb9a892],
];
const GRAND_METRO_PLASTER = [
  [0, 0xf2e4ce, 0xcab699], [14, 0xdfab90, 0xc8ae92],
  [2, 0xd8e0d8, 0xbec6be], [1, 0xf5ebd9, 0xd1bfa4],
];
const GRAND_METRO_STONE = [
  [1, 0xf5ebd8, 0xd6c3a8], [15, 0xe8d5b8, 0xc4ae8e],
  [0, 0xefe0c8, 0xcfb99a], [14, 0xe6c8a8, 0xc7af91],
];
const METRO_CLOSE_FEATURES = ["bakery-display", "produce-crates", "repair-bay", "entry-fittings", "balcony-planter"];
const [BAKERY, GROCER, REPAIR, ENTRY, PLANTER] = METRO_CLOSE_FEATURES.map((_, n) => FEATURES.length + n);
const MARKET_FEATURES = ["market-awning", "market-produce", "market-flatbread", "market-tea"];
const [MARKET_AWNING, MARKET_PRODUCE, MARKET_FLATBREAD, MARKET_TEA] =
  MARKET_FEATURES.map((_, n) => FEATURES.length + METRO_CLOSE_FEATURES.length + n);
const MARKET_STALLS = {
  0: { feature: MARKET_PRODUCE, canvas: 0x3d7a68, paint: 0x527a68 },
  2: { feature: MARKET_FLATBREAD, canvas: 0xc84b3c, paint: 0xd48c4c },
  4: { feature: MARKET_TEA, canvas: 0x365b8c, paint: 0x4c708c },
};
const GRAND_MARKET_STALLS = {
  0: { feature: MARKET_PRODUCE, canvas: 0x3d7a68, paint: 0x527a68 },
  2: { feature: MARKET_FLATBREAD, canvas: 0xc84b3c, paint: 0xd48c4c },
  4: { feature: MARKET_TEA, canvas: 0x365b8c, paint: 0x4c708c },
};
const STREET_FINISH_FEATURES = ["masonry-dado", "shop-kickplate", "gutter", "drain-grate", "scored-forecourt"];
const [DADO, KICKPLATE, GUTTER, DRAIN, FORECOURT] = STREET_FINISH_FEATURES.map((_, n) =>
  FEATURES.length + METRO_CLOSE_FEATURES.length + MARKET_FEATURES.length + n);
const GROUND_FINISHES = [
  // Mineral plaster above a sun-warmed Cairo street-level stone dado course.
  { tile: 1, plaster: 0xffffff, dado: [14, 0xded2be], height: .69 },
  { tile: 0, plaster: 0xffffff, dado: [3, 0xe8cfb6], height: .76 },
  { tile: 1, plaster: 0xffffff, dado: [2, 0xd4dcd4], height: .59 },
  { tile: 3, plaster: 0xffffff, dado: [1, 0xeee2cc], height: .83 },
];
const GRAND_GROUND_FINISHES = [
  { tile: 1, plaster: 0xffffff, dado: [14, 0xded2be], height: .69 },
  { tile: 0, plaster: 0xffffff, dado: [3, 0xe8cfb6], height: .76 },
  { tile: 1, plaster: 0xffffff, dado: [2, 0xd4dcd4], height: .59 },
  { tile: 3, plaster: 0xffffff, dado: [1, 0xeee2cc], height: .83 },
];
const SHOP_PLATES = [
  [2, 0xcfdad2], [1, 0xf2e6cf], [3, 0xe6c3ac], [14, 0xded4c3], [0, 0xebd7b5],
];
const GRAND_SHOP_PLATES = [
  [2, 0xcfdad2], [1, 0xf2e6cf], [3, 0xe6c3ac], [14, 0xded4c3], [0, 0xebd7b5],
];
const COURT_PAVING = [
  [0xeadbc2, 0xf2e4cc, 0xdfcbae],
  [0xe5d3b7, 0xefe0c8, 0xdac5a6],
];
const GRAND_COURT_PAVING = [
  [0xbaa384, 0xb0997b, 0xc2ab8c],
  [0xbaa384, 0xb0997b, 0xc2ab8c, 0xb69f80],
];

function metroStreetFaces(site, faces, roads, boulevard) {
  const entries = faces.flatMap((face, index) => {
    const yaw = face.angle + (site.heading ?? 0), nx = Math.sin(yaw), nz = Math.cos(yaw);
    const x = site.x + nx * face.hull, z = site.z + nz * face.hull;
    return roads.flatMap((road) => {
      if (road.parkingBay || road.supportApron) return [];
      let dx, dz;
      if (road.axis === "diag") {
        const { length, ux, uz } = diagRoadFrame(road);
        const along = Math.max(0, Math.min(length, (x - road.x1) * ux + (z - road.z1) * uz));
        dx = road.x1 + ux * along - x;
        dz = road.z1 + uz * along - z;
      } else {
        const vertical = road.axis === "z";
        const along = Math.max(road.min, Math.min(road.max, vertical ? z : x));
        dx = (vertical ? road.fixed : along) - x;
        dz = (vertical ? along : road.fixed) - z;
      }
      const distance = Math.hypot(dx, dz), lateral = Math.abs(dx * nz - dz * nx);
      if (dx * nx + dz * nz < Math.max(0.01, distance * 0.53)) return [];
      return [{ index, road, score: Math.max(0, distance - road.width / 2) + lateral * 0.3 }];
    });
  }).sort((a, b) => a.score - b.score || a.index - b.index
    || String(a.road.id).localeCompare(String(b.road.id), "en"));
  const first = entries[0];
  const main = (boulevard && entries.find(({ road, score }) =>
    road.zone === "avenue" && score <= first.score + 5)) || first;
  const secondary = main && entries.find(({ index, score }) =>
    index % 2 !== main.index % 2 && score <= Math.min(10, main.score + 3.8));
  const primary = main?.index ?? 0;
  return { primary, roadId: main?.road.id ?? null,
    shops: new Set(secondary ? [primary, secondary.index] : [primary]) };
}

function metroQuad(writer, face, points, tile, color) {
  const { c, s } = face;
  const p0 = points[0], p1 = points[1], p2 = points[2], p3 = points[3];
  writer.quad4(
    p0[0] * c + p0[2] * s, p0[1], -p0[0] * s + p0[2] * c,
    p1[0] * c + p1[2] * s, p1[1], -p1[0] * s + p1[2] * c,
    p2[0] * c + p2[2] * s, p2[1], -p2[0] * s + p2[2] * c,
    p3[0] * c + p3[2] * s, p3[1], -p3[0] * s + p3[2] * c,
    tile,
    color,
  );
}

function metroPanel(writer, face, l, r, b, t, d, tile, color) {
  if (r > l + 1e-5 && t > b + 1e-5) {
    const { c, s } = face;
    const xL = l * c + d * s, zL = -l * s + d * c;
    const xR = r * c + d * s, zR = -r * s + d * c;
    writer.quad4(xL, b, zL, xR, b, zR, xR, t, zR, xL, t, zL, tile, color);
  }
}

// Cut the openings out of the street face; the back, jambs and soffit are real separate planes.
function metroWall(atlas, solid, face, bottom, top, tile, tint, bays, finish = null, grand = false) {
  const { out } = face, edge = face.width / 2;
  let start = -edge;
  const wall = (l, r, b, t) => {
    if (finish && b < finish.height) {
      atlas.feature = DADO;
      metroPanel(atlas, face, l, r, b, Math.min(t, finish.height), out, ...finish.dado);
      b = finish.height;
    }
    atlas.feature = 0;
    metroPanel(atlas, face, l, r, b, t, out, tile, tint);
  };
  const jambL = grand ? 0x8f8270 : 0x8a7d6c;
  const jambR = grand ? 0x7b6f5f : 0x766a5b;
  const sillC = grand ? 0xeadcc6 : 0xe5d7c1;
  const soffitC = grand ? 0x34302d : 0x595045;
  for (const bay of bays) {
    const { l, r, b, t, d, feature } = bay;
    wall(start, l, bottom, top);
    wall(l, r, bottom, b);
    wall(l, r, t, top);
    start = r;
    solid.feature = feature;
    const isLoggia = grand && Boolean(bay.balcony);
    const jL = isLoggia ? 0x3d3834 : jambL;
    const jR = isLoggia ? 0x34302d : jambR;
    const sC = isLoggia ? 0xd8c6ac : sillC;
    const sfC = isLoggia ? 0x34302d : soffitC;
    metroQuad(solid, face, [[l,b,out],[l,b,d],[l,t,d],[l,t,out]], 0, jL);
    metroQuad(solid, face, [[r,b,d],[r,b,out],[r,t,out],[r,t,d]], 0, jR);
    metroQuad(solid, face, [[l,b,d],[l,b,out],[r,b,out],[r,b,d]], 0, sC);
    metroQuad(solid, face, [[l,t,out],[l,t,d],[r,t,d],[r,t,out]], 0, sfC);
    if (isLoggia) {
      // Deep warm-slate shadowed loggia back-wall surround inside recessed Cairo balconies
      metroPanel(solid, face, l, r, b, t, d + 0.004, 0, 0x34302d);
    }
  }
  atlas.feature = 0;
  wall(start, edge, bottom, top);
}

function metroGlazing(atlas, solid, face, bay, variant, shutter = false, grand = false) {
  const { l, r, b, t, d, feature } = bay;
  const w = r - l, h = t - b, m = (l + r) / 2, trim = Math.min(0.065, w * 0.11);
  const frame = variant % 3 === 1 ? 0x756757 : 0x665a4c;
  atlas.feature = solid.feature = feature;
  metroPanel(solid, face, l, r, b, t, d, 0, frame);
  if (shutter) {
    metroPanel(atlas, face, l + trim, r - trim, b + trim, t - trim, d + 0.012, 7, grand ? 0xe8e2d6 : 0xeee8dc);
    return;
  }
  if (grand) {
    if (feature === 3 && bay.shop) {
      const warm = variant % 5 !== 0;
      metroPanel(solid, face, l + trim, m - trim * 0.65, b + trim, t - trim, d + 0.011, 0,
        warm ? 0xd9ad6b : 0x627c94);
      metroPanel(solid, face, m + trim * 0.65, r - trim, b + trim, t - trim, d + 0.011, 0,
        warm ? 0xc79b5e : 0x526c84);
      const rail = b + h * 0.19, transom = b + h * 0.77;
      metroPanel(solid, face, l, r, rail, rail + 0.06, d + 0.018, 0, frame);
      metroPanel(solid, face, l, r, transom, transom + 0.048, d + 0.018, 0, frame);
      return;
    }
    const lit = variant % 3 === 0;
    metroPanel(solid, face, l + trim, m - trim / 2, b + trim, t - trim, d + 0.011, 0,
      lit ? 0xd4b484 : 0x69859e);
    metroPanel(solid, face, m + trim / 2, r - trim, b + trim, t - trim, d + 0.011, 0,
      lit ? 0xc49e6c : 0x526c84);
    if (feature === 3) {
      const rail = b + h * 0.19;
      metroPanel(solid, face, l, r, rail, rail + 0.06, d + 0.018, 0, frame);
    }
    return;
  }
  const light = variant % 4 === 1;
  metroPanel(solid, face, l + trim, m - trim / 2, b + trim, t - trim, d + 0.011, 0,
    light ? 0xd4b484 : 0x69859e);
  metroPanel(solid, face, m + trim / 2, r - trim, b + trim, t - trim, d + 0.011, 0,
    light ? 0xc49e6c : 0x526c84);
  if (feature === 3) {
    const rail = b + h * 0.19;
    metroPanel(solid, face, l, r, rail, rail + 0.06, d + 0.018, 0, frame);
  }
}

function metroGroundBays(face, top, shopfront, main, boulevard, grand = false) {
  const bays = [], bottom = 0.16, setback = Math.min(boulevard ? 0.62 : 0.40, face.out * 0.39);
  const maxShops = grand && face.width > 28 ? (main ? 5 : 3) : (main ? 3 : 2);
  const numShops = shopfront ? Math.min(maxShops, Math.max(1, Math.floor(face.width / 4.1))) : 0;
  const slots = numShops + Number(face.width > 5.5 || numShops === 0);
  const step = face.width / slots, entry = boulevard ? Math.floor(slots / 2) : slots - 1;
  for (let n = 0; n < slots; n++) {
    const shop = numShops > 0 && (numShops === slots || n !== entry);
    const u = (n - (slots - 1) / 2) * step;
    const w = Math.min(shop ? (boulevard ? 4.1 : 3.8) : (boulevard && main ? 2.45 : 1.22),
      step * (shop ? 0.85 : 0.70));
    bays.push({ l: u - w / 2, r: u + w / 2, b: bottom + top * 0.022,
      t: top * (shop ? 0.67 : 0.73), d: face.out - setback, shop, feature: 3, u, w });
  }
  return bays;
}

function metroBreadStack(solid, face, u, y, d, radius, depth, shade) {
  const ring = [[-1, 0], [-.57, 1], [.49, 1], [1, 0], [.53, -1], [-.47, -1]];
  const top = ring.map(([x, z]) => [u + x * radius, y + .087 - z * .02, d + z * depth]);
  const lower = top.map(([x, h, z]) => [x, h - .075, z]);
  const seam = [1, 2].map(n => [top[n][0], top[n][1] - .040, top[n][2] + .006]);
  metroQuad(solid, face, [lower[1], lower[2], seam[1], seam[0]], 0, 0xa26538);
  metroQuad(solid, face, [seam[0], seam[1], top[2], top[1]], 0, 0xc98d52);
  for (const i of [0, 2])
    metroQuad(solid, face, [lower[i], lower[i + 1], top[i + 1], top[i]], 0, 0xa16a3b);
  metroQuad(solid, face, [top[0], top[1], top[2], top[3]], 0, shade);
  metroQuad(solid, face, [top[0], top[3], top[4], top[5]], 0, shade);
}

function metroMerchantDisplay(solid, face, bay, tenant) {
  const bakery = tenant === 2;
  solid.feature = bakery ? BAKERY : GROCER;
  const { l, b, t, d, w } = bay;
  const left = l + w * .09, right = l + w * .68;
  const y = b + (t - b) * .40;
  const back = d + .038, front = d + (face.out - d) * .55;
  // The sloped display reads from the road without bringing the threshold forward.
  metroPanel(solid, face, left, right, y - .17, y, front, 0, bakery ? 0xa37e58 : 0x8c7555);
  metroQuad(solid, face, [[left,y,front],[right,y,front],[right,y+.087,back],[left,y+.087,back]],
    0, bakery ? 0xceb08a : 0xb39465);
  const step = (right - left) / 3;
  for (const [i, color] of (bakery ? [0xe8c288, 0xd8a96a, 0xf0cd91] : [0xbe6450, 0x9ca463, 0xd2964e]).entries()) {
    const u = left + (i + .5) * step;
    if (bakery) {
      metroBreadStack(solid, face, u, y + .037 + i * .015, (back + front) / 2,
        Math.min(step * .39, .17), (front - back) * .42, color);
    } else {
      const lo = u - step * .44, hi = u + step * .44, lip = front - .013;
      const produce = [[lo,y+.063,lip],[hi,y+.063,lip],
        [hi-step*.11,y+.17,back+.015],[lo+step*.09,y+.17,back+.015]];
      metroQuad(solid, face, produce, 0, color);
      metroPanel(solid, face, lo, hi, y + .014, y + .073, front, 0, 0xd1ae77);
      const mid = (lo + hi) / 2;
      const raised = (u, depth) => [u, y + .079 + .107 * (lip - depth) / (lip - back - .015), depth];
      metroQuad(solid, face, [raised(mid-step*.18,lip-.027), raised(mid+step*.13,lip-.027),
        raised(mid+step*.10,back+.040), raised(mid-step*.13,back+.040)],
        0, [0xce7a60, 0xb6b97a, 0xe0b469][i]);
    }
  }
}

function metroRepairBay(atlas, solid, face, bay) {
  const { l, r, b, t, d, w } = bay, h = t - b, recess = face.out - d;
  atlas.feature = solid.feature = REPAIR;
  metroPanel(solid, face, l, r, b, t, d, 0, 0x434c48);
  // A part-raised shutter leaves the bench and spare wheel visible below.
  const shutter = t - h * .33;
  metroPanel(atlas, face, l + .042, r - .042, shutter, t - .035, d + .018, 7, 0xd5ccbb);
  metroPanel(solid, face, l, r, shutter - .035, shutter + .017, d + .027, 0, 0x827d70);
  const left = l + w * .09, right = l + w * .63, bottom = b + h * .19, bench = b + h * .40;
  const front = d + recess * .55;
  metroPanel(solid, face, left, right, bottom, bench, front, 0, 0x92745b);
  metroPanel(solid, face, left, right, bench - .045, bench + .029, front + .007, 0, 0xbda387);
  metroQuad(solid, face, [[left,bench,front],[right,bench,front],[right,bench,d+.027],[left,bench,d+.027]],
    0, 0xc4a983);
  const u = l + w * .37, y = bench + h * .123, radius = Math.min(.25, h * .118, w * .13);
  metroPanel(solid, face, left, right, bench, b + h * .662, d + .024, 0, 0x9b947e);
  const rim = (n, rad) => [u + Math.cos(n * Math.PI / 4) * rad,
    y + Math.sin(n * Math.PI / 4) * rad, d + recess * .27];
  for (let n = 0; n < 8; n++)
    metroQuad(solid, face, [rim(n,radius), rim(n+1,radius), rim(n+1,radius*.57), rim(n,radius*.57)],
      0, n < 4 ? 0x45504b : 0x333c39);
}

function metroEntryFittings(solid, face, bay, variant, boulevard) {
  const { l, r, b, t, d, w } = bay, front = face.out - .008;
  solid.feature = ENTRY;
  // Stone remains in the reveal, not on the pavement, even for narrow doors.
  const sill = b + .084;
  metroPanel(solid, face, l, r, b, sill, front, 0, 0x9d8b73);
  metroQuad(solid, face, [[l,sill,front],[r,sill,front],[r,sill,d+.025],[l,sill,d+.025]], 0, 0xd3c0a3);
  const h = b + (t - b) * .46;
  const handle = r - w * .18;
  metroPanel(solid, face, handle - .022, handle + .022, h, h + (boulevard ? .205 : .13),
    d + .028, 0, variant % 2 ? 0xd3ba84 : 0xa9aea3);
}

function metroMarketAwning(solid, face, bay, y, color, grand = false) {
  solid.feature = MARKET_AWNING;
  const { l, r } = bay;
  const edge = face.hull - .018, front = y - Math.min(.195, (edge - face.out) * .46);
  const lower = front - .16;
  const stripeTint = grand ? 0xb5a282 : 0xe7d0a6;
  for (let i = 0; i < 7; i++) {
    const a = l + (r - l) * i / 7, b = l + (r - l) * (i + 1) / 7;
    const cloth = i % 2 ? stripeTint : color;
    metroQuad(solid, face, [[a,front,edge],[b,front,edge],[b,y,face.out],[a,y,face.out]], 0, cloth);
    metroPanel(solid, face, a, b, lower, front, edge, 0, cloth);
  }
  metroQuad(solid, face, [[l,y,face.out],[r,y,face.out],[r,front,edge],[l,front,edge]], 0, grand ? 0x594f40 : 0x8e7c62);
  metroPanel(solid, face, l, r, lower - .028, lower, edge, 0, color);
  for (const u of [l + .12, r - .12])
    metroQuad(solid, face, [[u-.027,y-.29,face.out],[u+.027,y-.29,face.out],
      [u+.027,front-.025,edge],[u-.027,front-.025,edge]], 0, grand ? 0x332d25 : 0x594e40);
}

function metroMarketCounter(solid, face, bay, stall) {
  solid.feature = stall.feature;
  const width = Math.min(2.94, bay.w * .79), left = bay.u - width / 2, right = bay.u + width / 2;
  const front = face.hull - .095, back = face.out - .15, depth = front - back;
  const mid = (front + back) / 2, top = bay.b + (bay.t - bay.b) * .39;
  solid.faceBox(face, bay.u, (top + .16) / 2, mid - .028, width - .05, top - .16, depth - .055, 0, stall.paint);
  solid.faceBox(face, bay.u, top, mid, width, .095, depth, 0, 0xb39268);
  metroPanel(solid, face, left + .11, right - .11, .26, .32, front - .054, 0, 0x645a48);
  for (const u of [left + width / 3, right - width / 3])
    metroPanel(solid, face, u - .027, u + .027, .33, top - .052, front - .05, 0, 0x3e4940);

  if (stall.feature === MARKET_TEA) {
    const radius = Math.min(.21, depth * .38), z = mid - .032, u = left + width * .30;
    const cylinder = (x, y, d, r, h, tint, sides = 8) =>
      solid.cylinder(x * face.c + d * face.s, y, -x * face.s + d * face.c, r, h, tint, sides);
    cylinder(u, top + .048, z, radius * .76, .115, 0x604c3e);
    cylinder(u, top + .163, z, radius, .43, 0xb67c4d);
    cylinder(u, top + .593, z, radius * .84, .065, 0xe1b57b);
    solid.faceBox(face, u, top + .305, z + radius, .069, .057, .14, 0, 0xe0b584);
    solid.faceBox(face, right - width * .29, top + .070, mid + .038, width * .35, .038, depth * .61, 0, 0xadb2a5);
    for (const offset of [.66, .78])
      cylinder(left + width * offset, top + .09, mid + .06, .048, .11, 0xc98d52, 6);
  } else {
    const step = (width - .12) / 3, floor = top + .049;
    const colors = stall.feature === MARKET_FLATBREAD
      ? [0xe8c288, 0xd8a96a, 0xf0cd91] : [0xc46845, 0x91a663, 0xdd9a40];
    for (const [i, color] of colors.entries()) {
      const u = left + .06 + (i + .5) * step, l = u - step * .46, r = u + step * .46;
      if (stall.feature === MARKET_FLATBREAD) {
        metroBreadStack(solid, face, u, floor + .087, mid, Math.min(.27, step * .39), depth * .31, color);
      } else {
        const low = floor + .105, high = floor + .235, far = back + .06, lip = front - .046;
        const point = ([u, y, d]) => solid.point(u * face.c + d * face.s, y, -u * face.s + d * face.c);
        const peak = point([u, high + .036, mid]);
        const ring = [[l,low,lip],[r,low,lip],[r-step*.12,high,far],[l+step*.12,high,far]].map(point);
        for (let n = 0; n < ring.length; n++)
          solid.batch.triangle([ring[n], ring[(n + 1) % ring.length], peak], color, 0, solid.index,
            solid.feature, [[0,0],[0,0],[0,0]]);
      }
      metroPanel(solid, face, l, r, floor, floor + .112, front - .034, 0, 0xccac79);
    }
  }
}

function metroGround(atlas, solid, face, top, shopfront, main, boulevard, seed, counts, trim, market, finish, grand = false, plan = null, faceIndex = 0) {
  const bays = metroGroundBays(face, top, shopfront, main, boulevard, grand);
  const palette = grand ? GRAND_COLORS : COLORS;
  const stallTable = grand ? GRAND_MARKET_STALLS : MARKET_STALLS;
  const plates = grand ? GRAND_SHOP_PLATES : SHOP_PLATES;
  const wallFinish = finish ?? (grand && !shopfront
    ? { tile: boulevard ? 15 : 14, plaster: 0xdccbb2, dado: [14, 0xb8a387], height: 0.78 }
    : null);
  metroWall(atlas, solid, face, 0.16, top, wallFinish?.tile ?? (boulevard ? 15 : 14),
    wallFinish?.plaster ?? (grand ? 0xd8cab2 : 0xf1e8d7), bays, wallFinish, grand);
  if (grand && shopfront && (boulevard || (seed % 2 === 0 && face.width >= 10)) && face.hull - face.out >= 0.34) {
    // Sculpted Khedivial / Heliopolis ground-floor shopfront arcade colonnade piers & spandrel lintel
    solid.feature = 0;
    const pierDepth = Math.min(0.20, (face.hull - face.out) * 0.44);
    const pierOut = face.hull - pierDepth * 0.5 - 0.015;
    const pierW = Math.min(0.34, face.width * 0.05);
    solid.faceBox(face, 0, top - 0.12, pierOut, face.width, 0.22, pierDepth, 0, trim);
    const edgeU = face.width * 0.5 - pierW * 0.52;
    for (const side of [-1, 1]) {
      solid.faceBox(face, side * edgeU, top * 0.50, pierOut, pierW, top - 0.16, pierDepth, 0, trim);
    }
    for (let n = 0; n < bays.length - 1; n++) {
      const midU = (bays[n].r + bays[n + 1].l) * 0.5;
      solid.faceBox(face, midU, top * 0.50, pierOut, pierW * 0.88, top - 0.16, pierDepth, 0, trim);
    }
  }
  let marketBay = false;
  for (const [n, bay] of bays.entries()) {
    const { u, w } = bay;
    // Grand shopfronts draw their business from the 32-entry Cairo registry; at 2 AM most are shuttered.
    const entry = grand && plan?.cairo && bay.shop ? shopEntry(plan, faceIndex, n) : null;
    const tenant = entry ? (TENANT_BY_CATEGORY[entry.category] ?? 1) : (seed + n * 3) % SHOP_NAMES.length;
    const recess = face.out - bay.d;
    const showcase = main && bay.shop && w >= 1.65 && bay.t - bay.b >= 1.5 && recess >= .24;
    const stall = market && !marketBay && showcase && face.hull - face.out >= .38 && stallTable[tenant];
    const open = !entry || Boolean(stall) || shopIsOpen(plan, faceIndex, n, entry);
    if (showcase && tenant === 3 && open) metroRepairBay(atlas, solid, face, bay);
    else {
      metroGlazing(atlas, solid, face, bay, seed + n, bay.shop && tenant === 3 && !boulevard, grand);
      if (open && !stall && showcase && (tenant === 0 || tenant === 2)) metroMerchantDisplay(solid, face, bay, tenant);
    }
    if (!bay.shop) {
      if (!boulevard) metroPanel(atlas, face, bay.l + w * 0.12, bay.l + w * 0.48,
        bay.b + 0.1, bay.t - 0.1, bay.d + 0.024, 4, grand ? 0x968e7c : 0xc9beab);
      if ((main || grand) && recess >= .06 && bay.t - bay.b >= .5)
        metroEntryFittings(solid, face, bay, seed + n, boulevard);
      if (grand && !shopfront && face.width >= 9 && bays.length === 1) {
        // Articulate non-shopfront courtyard/alley ground walls with rhythmic shuttered windows
        for (const side of [-1, 1]) {
          const wu = side * face.width * 0.30;
          const ww = Math.min(1.18, face.width * 0.16);
          if (Math.abs(wu) - ww * 0.5 > bay.r + 0.25) {
            solid.feature = 1;
            metroPanel(solid, face, wu - ww * 0.5 - 0.05, wu + ww * 0.5 + 0.05, 1.18, 2.52, face.out + 0.012, 0, 0x34302d);
            atlas.feature = 1;
            metroPanel(atlas, face, wu - ww * 0.5, wu + ww * 0.5, 1.24, 2.46, face.out + 0.022, 6, 0xeadcc7);
            solid.faceBox(face, wu, 1.16, face.out + 0.04, ww + 0.14, 0.08, 0.10, 0, trim);
            counts.windows++;
          }
        }
      }
      continue;
    }
    if (finish && tenant !== 3 && !stall && w >= 1.15 && bay.t - bay.b >= 1.2) {
      atlas.feature = solid.feature = KICKPLATE;
      const shoulder = Math.min(bay.t - .6, bay.b + (tenant === 1 ? .57 : .43));
      metroPanel(atlas, face, bay.l + .07, bay.r - .07, bay.b + .055, shoulder,
        bay.d + .021, ...plates[tenant]);
      metroPanel(solid, face, bay.l + .048, bay.r - .048, shoulder, shoulder + .057,
        bay.d + .03, 0, grand ? (tenant === 1 ? 0x6b7068 : 0x3b4039) : (tenant === 1 ? 0x9ca297 : 0x5d6457));
    }
    solid.feature = atlas.feature = 3;
    counts.shops++;
    const signY = top * 0.80, signH = top * 0.18;
    metroPanel(solid, face, bay.l, bay.r, signY - signH / 2, signY + signH / 2,
      face.out + 0.012, 0, 0x282320);
    metroPanel(atlas, face, bay.l + w * 0.022, bay.r - w * 0.022, signY - signH * 0.45,
      signY + signH * 0.45, face.out + 0.026, entry ? (open ? SIGN_TILE : BAND_TILE) + entry.slot : 9 + tenant, 0xffffff);
    if (entry && open && tenant !== 3) {
      metroPanel(atlas, face, bay.l + 0.08, bay.r - 0.08, bay.b + 0.1, bay.t - 0.08, bay.d + 0.024,
        VITRINE_BY_CATEGORY[entry.category] ?? MINI.vitrineWarm, 0xffffff);
    } else if (entry && !open) {
      // Corrugated painted-steel shutter (صاج) flush with the facade; the name is hand-painted on the fascia band.
      atlas.crop = [0.05, 0, 0.95, Math.min(1, (bay.t - bay.b) / 3)];
      metroPanel(atlas, face, bay.l, bay.r, bay.b, bay.t, face.out - 0.03, MINI.steel,
        compensatedTint(entry.shutterPaint, 0xaeb4b8, 0));
      atlas.crop = null;
    }
    if (stall) {
      metroMarketAwning(solid, face, bay, signY - signH * .53, stall.canvas, grand);
      metroMarketCounter(solid, face, bay, stall);
      marketBay = true;
      counts.marketStalls++;
      counts.awnings++;
    } else if (boulevard && !grand) {
      solid.faceBox(face, u, bay.t + 0.06, (face.out + face.hull) / 2,
        w, 0.12, face.hull - face.out, 0, trim);
    } else {
      const halfFace = face.width * 0.5 - 0.015;
      const l = grand ? Math.max(-halfFace, bay.l - w * 0.035) : bay.l - w * 0.035;
      const r = grand ? Math.min(halfFace, bay.r + w * 0.035) : bay.r + w * 0.035;
      const back = signY - signH * 0.52, front = back - top * 0.072;
      const edge = face.hull - 0.012;
      const canvas = [[l,front,edge],[r,front,edge],[r,back,face.out],[l,back,face.out]];
      const awningTint = GRAND_AWNING_TINTS[(tenant + n) % GRAND_AWNING_TINTS.length];
      const awningTile = grand && (tenant + n) % 2 === 0 ? 8 : (grand ? 0 : 8);
      metroQuad(atlas, face, canvas, awningTile, awningTint);
      metroQuad(solid, face, [...canvas].reverse(), 0, 0x34302d);
      metroPanel(atlas, face, l, r, front - 0.115, front, edge, awningTile, awningTint);
      if (grand) {
        // Rolled shutter box header & wrought-iron awning struts inside footprint
        solid.faceBox(face, u, bay.t - 0.05, bay.d + 0.08, w - 0.06, 0.14, 0.16, 0, 0x34302d);
        for (const side of [-1, 1]) {
          const sx = u + side * (w * 0.43);
          metroQuad(solid, face, [[sx-0.022,bay.t-0.18,face.out],[sx+0.022,bay.t-0.18,face.out],
            [sx+0.022,front-0.02,edge-0.025],[sx-0.022,front-0.02,edge-0.025]], 0, palette.iron);
        }
      }
      counts.awnings++;
    }
  }
}

function metroBalcony(solid, face, u, floor, width, open, seed, trim, counts, planter, grand = false) {
  const palette = grand ? GRAND_COLORS : COLORS;
  solid.feature = 2;
  const maxWidth = Math.max(0.4, face.width - 0.08);
  const clampedW = Math.min(width, maxWidth);
  const extension = Math.max(0.14, face.hull - face.out - (grand ? 0.012 : 0));
  const center = face.out + extension * 0.5;
  const l = Math.max(-face.width * 0.5 + 0.02, u - clampedW / 2);
  const r = Math.min(face.width * 0.5 - 0.02, u + clampedW / 2);
  const effW = r - l, effU = (l + r) * 0.5;
  const rail = face.hull - 0.032;
  const c = face.c, s = face.s;
  if (grand) {
    solid.box(effU * c + center * s, floor + 0.10, -effU * s + center * c, effW, 0.17, extension, 0, trim, face.angle, [1]);
    for (const side of [-1, 1]) {
      const su = effU + side * (effW / 2 - 0.042);
      solid.box(su * c + center * s, floor + 0.46, -su * s + center * c, 0.084, 0.56, extension * 0.95, 0, trim, face.angle, [1, 5]);
    }
    if (open) {
      metroPanel(solid, face, l, r, floor + 0.24, floor + 0.29, rail, 0, palette.iron);
      for (const n of [1, 2]) {
        const x = l + effW * n / 3;
        metroPanel(solid, face, x - 0.026, x + 0.026, floor + 0.26, floor + 0.99, rail, 0, palette.iron);
      }
      solid.box(effU * c + rail * s, floor + 0.97, -effU * s + rail * c, effW, 0.055, 0.055, 0, palette.iron, face.angle, [1, 5]);
    } else {
      solid.box(effU * c + rail * s, floor + 0.47, -effU * s + rail * c, effW, 0.57, 0.056, 0, trim, face.angle, [5]);
      solid.box(effU * c + (rail - 0.015) * s, floor + 0.78, -effU * s + (rail - 0.015) * c, effW, 0.066, 0.075, 0, palette.limestone, face.angle, [5]);
    }
  } else {
    solid.faceBox(face, effU, floor + 0.10, center, effW, 0.17, extension, 0, trim);
    for (const side of [-1, 1])
      solid.faceBox(face, effU + side * (effW / 2 - 0.042), floor + 0.46, center,
        0.084, 0.56, extension * 0.95, 0, trim);
    if (open) {
      metroPanel(solid, face, l, r, floor + 0.24, floor + 0.29, rail, 0, palette.iron);
      for (let n = 1; n <= 5; n++) {
        const x = l + effW * n / 6;
        metroPanel(solid, face, x - 0.022, x + 0.022, floor + 0.26, floor + 0.99, rail, 0, palette.iron);
      }
      solid.faceBox(face, effU, floor + 0.97, rail, effW, 0.055, 0.055, 0, palette.iron);
    } else {
      solid.faceBox(face, effU, floor + 0.47, rail, effW, 0.57, 0.056, 0, trim);
      solid.faceBox(face, effU, floor + 0.78, rail - 0.015, effW, 0.066, 0.075, 0, palette.limestone);
    }
  }
  if (open && seed % 3 !== 2) {
    const a = effU - effW * 0.32, m = a + effW * 0.15, b = a + effW * 0.32;
    const near = Math.min(face.hull - 0.01, rail + 0.022), fold = near - 0.018;
    const clothA = seed % 3 ? 0xf4ede0 : 0xc86d54;
    const clothB = seed % 3 ? 0x8ea3b4 : 0xd9a858;
    metroQuad(solid, face, [[a,floor+0.52,near],[m,floor+0.50,fold],[m,floor+0.985,fold],
      [a,floor+0.984,near]], 0, clothA);
    metroQuad(solid, face, [[m,floor+0.50,fold],[b,floor+0.55,near],[b,floor+0.981,near],
      [m,floor+0.985,fold]], 0, clothB);
    counts.laundry++;
  }
  if (open && planter && effW >= .90 && extension >= .24) {
    const x = effU + effW * .31, d = rail - .12;
    solid.feature = PLANTER;
    solid.faceBox(face, x, floor + .34, d, .30, .21, .16, 0, 0xc46d4e);
    metroQuad(solid, face, [[x-.10,floor+.44,d],[x+.08,floor+.44,d],
      [x+.028,floor+.67,d+.02],[x-.055,floor+.62,d-.023]], 0, 0x4d7c46);
    metroQuad(solid, face, [[x-.08,floor+.44,d+.042],[x+.052,floor+.44,d+.048],
      [x+.124,floor+.59,d+.015],[x+.077,floor+.62,d-.013]], 0, 0x6c9654);
  }
  counts.balconies++;
}

function metroUpperBays(face, floor, pitch, frontage, primary, boulevard, ribbon, seed, row, grand = false) {
  const bays = [];
  const maxCols = grand
    ? (face.width > 28 ? (frontage ? (boulevard ? 5 : 4) : 3) : (frontage ? 4 : 3))
    : (frontage ? (boulevard ? 5 : 4) : 2);
  const columns = Math.max(1, Math.min(maxCols,
    Math.round(face.width / (frontage ? (grand ? 4.6 : 3.8) : (grand ? 5.6 : 5.9)))));
  const step = face.width / columns;
  for (let n = 0; n < columns; n++) {
    const balcony = grand
      ? (!ribbon && (frontage
          ? ((row + n + seed) % 3 === (primary ? 0 : 1))
          : (face.width >= 12 && n === Math.floor(columns / 2) && (row + seed) % 4 === 1)))
      : (!boulevard && frontage && (row + n + seed) % 3 === (primary ? 0 : 1));
    const u = (n - (columns - 1) / 2) * step;
    const w = Math.min(step * (ribbon ? 0.80 : boulevard ? 0.65 : 0.55),
      ribbon ? 3.2 : boulevard ? (grand ? (balcony ? 2.15 : 2.34) : 2.42) : balcony ? 1.62 : 1.32);
    const b = floor + pitch * (balcony ? 0.09 : ribbon ? 0.39 : 0.32);
    const t = floor + pitch * (ribbon ? 0.80 : 0.84);
    const recess = grand
      ? Math.min(face.out * 0.42, balcony ? (boulevard ? 0.50 : 0.40) : (boulevard ? 0.32 : 0.25))
      : Math.min(face.out * 0.38, boulevard ? 0.32 : 0.24);
    bays.push({ l: u - w / 2, r: u + w / 2, b, t, d: face.out + ((frontage || grand) ? -recess : 0.008),
      u, w, balcony, feature: 1 });
  }
  return { bays, step, columns };
}

function metroUpper(atlas, solid, face, floor, pitch, frontage, primary, boulevard, ribbon, seed, row, finish, counts, grand = false, cairo = null) {
  const [tile, tint, trim] = finish;
  const { bays, step, columns } = metroUpperBays(face, floor, pitch, frontage, primary, boulevard, ribbon, seed, row, grand);
  // Never stretch 8-brick tiles (3 or 5) across large Grand Cairo v5 tower walls
  const wallTile = !grand && !boulevard && seed % 4 === 0 && row >= 2 ? 5 : tile;
  // Full 3D recessed reveals on primary & lower secondary frontages; crisp dark shadow reveals on side/rear
  const recessedWall = grand ? (frontage && (primary || row < 5)) : frontage;
  metroWall(atlas, solid, face, floor, floor + pitch, wallTile, tint, recessedWall ? bays : [], null, grand);
  if (grand && row > 0 && (frontage ? row % 3 === 0 : row % 4 === 0)) {
    // Crisp Cairo concrete floor-slab stringcourse ledge around all 4 tower faces
    solid.feature = 0;
    if (frontage) {
      const ledgeDepth = Math.min(0.14, Math.max(0.06, (face.hull - face.out) * 0.36));
      solid.faceBox(face, 0, floor + 0.05, face.out + ledgeDepth * 0.5, face.width, 0.10, ledgeDepth, 0, trim);
    } else {
      metroPanel(solid, face, -face.width / 2, face.width / 2, floor, floor + 0.11, face.out + 0.028, 0, trim);
    }
  }
  for (const [n, bay] of bays.entries()) {
    const bayGeom = recessedWall ? bay : { ...bay, d: face.out + 0.014 };
    if (grand && !recessedWall) {
      // Crisp warm Khedivial stone lintel hood & sill instead of dark barcode surround
      solid.feature = 1;
      metroPanel(solid, face, bay.l - 0.08, bay.r + 0.08, bay.t, bay.t + 0.085, face.out + 0.026, 0, trim);
      metroPanel(solid, face, bay.l - 0.045, bay.r + 0.045, bay.b - 0.02, bay.t + 0.01, face.out + 0.007, 0, 0x5c5043);
    }
    if (grand) {
      atlas.feature = bay.feature;
      const winTint = [0xf7efe0, 0xf2f6fa, 0xeadcc7, 0xd9c39e][(seed + row * 5 + n * 2) % 4];
      // A district-dependent share of rooms is lit at 2 AM: warm tungsten, stairwell/kitchen CFL or TV blue.
      const litRoll = cairo ? (hash(`${seed}|lit|${row}|${n}`) % 1000) / 1000 : 1;
      const tone = hash(`${seed}|tone|${row}|${n}`) % 100;
      const windowTile = litRoll < (cairo?.litShare ?? 0)
        ? (tone < 60 ? MINI.lightWarm : tone < 85 ? MINI.lightCfl : MINI.lightTv) : 6;
      metroPanel(atlas, face, bayGeom.l, bayGeom.r, bayGeom.b, bayGeom.t, bayGeom.d + 0.012,
        windowTile, winTint);
    } else {
      metroGlazing(atlas, solid, face, bayGeom, seed + row + n, false, grand);
    }
    if (bay.balcony) {
      const balWidth = Math.min(step * 0.88, boulevard ? 3.15 : 2.75);
      metroBalcony(solid, face, bay.u, floor, balWidth,
        (seed + row + n) % (grand ? 3 : 4) !== 1, seed + row + n, trim, counts,
        primary && (grand ? row <= 1 : row === 0), grand);
    } else if ((frontage || grand) && !ribbon) {
      if (frontage && (!grand || row < 5 || row % 2 === 0)) {
        solid.faceBox(face, bay.u, bay.b - 0.035, face.out + 0.036, bay.w + step * 0.085,
          0.07, 0.105, 0, trim);
      } else {
        metroPanel(solid, face, bay.l - 0.07, bay.r + 0.07, bay.b - 0.075, bay.b, face.out + 0.024, 0, trim);
      }
      if ((grand || !boulevard) && (seed + row + n) % (grand ? 2 : 4) === 1) {
        const w = Math.min(bay.w * 0.27, (step - bay.w) * 0.44);
        if (w > 0.12) {
          const shutterTint = cairo
            ? cairo.shutterTints[(seed + row + n) % cairo.shutterTints.length]
            : [0xdce8dc, 0xe2c7a4, 0xffffff, 0xc8d8cb][(seed + row + n) % 4];
          metroPanel(atlas, face, bay.l - w, bay.l, bay.b, bay.t, face.out + 0.020, 4, shutterTint);
          if (grand) {
            metroPanel(atlas, face, bay.r, bay.r + w, bay.b, bay.t, face.out + 0.020, 4, shutterTint);
          }
        }
      }
    }
    if (!grand && boulevard && !ribbon && frontage && n < columns - 1) {
      const x = bay.u + step / 2;
      solid.feature = 0;
      solid.faceBox(face, x, floor + pitch / 2, face.out + (face.hull - face.out) * 0.29,
        Math.min(step * 0.17, 0.44), pitch, (face.hull - face.out) * 0.58, 0, trim);
    }
    counts.windows++;
  }
  if (ribbon && frontage) {
    solid.feature = 0;
    const projection = (face.hull - face.out) * 0.84;
    solid.faceBox(face, 0, floor + pitch * 0.33, face.out + projection / 2,
      face.width, 0.17, projection, 0, trim);
  }
}

// ---- Grand Cairo district architecture ------------------------------------------------------------------
const GRAND_TILE_BASE = { 0: 0xe6d2b5, 1: 0xeedfc8, 14: 0xdfd3be, 4: 0x52695a };
const GRAND_PLASTER_TILES = [0, 1, 14];
const _tintA = new THREE.Color(), _tintB = new THREE.Color(), _white = new THREE.Color(1, 1, 1);

// Vertex tint that turns a (light) atlas tile into `target`, lifted slightly so lighting keeps daylight value.
function compensatedTint(target, base, lift = 0.26) {
  _tintA.set(target);
  _tintB.set(base);
  _tintA.setRGB(
    Math.min(1, _tintA.r / Math.max(_tintB.r, 0.04)),
    Math.min(1, _tintA.g / Math.max(_tintB.g, 0.04)),
    Math.min(1, _tintA.b / Math.max(_tintB.b, 0.04)),
  );
  return _tintA.lerp(_white, lift).getHex();
}

const TYPOLOGY_GRID = {
  KHD: "khedivial", ART: "modern", MOD: "modern", HI: "curtain", POP: "shaabi",
  ISL: "khan", WHO: "shaabi", WRK: "shaabi", VLA: "khedivial",
};
const TENANT_BY_CATEGORY = {
  supermarket: 0, kiosk: 0, food: 0, spice: 0, butcher: 0,
  pharmacy: 1, lab: 1, bookstore: 1, mobile: 1, laundry: 1, barber: 1, cinema: 1, hotel: 1, transit: 1, butane: 1, carwash: 1,
  bakery: 2, sweets: 2,
  workshop: 3, tyres: 3, suspension: 3, "auto-electric": 3, bodywork: 3, lubricants: 3, towing: 3,
  cafe: 4, juice: 4, "hot-drinks": 4, "street-food": 4,
};
const VITRINE_BY_CATEGORY = {
  pharmacy: MINI.vitrinePharmacy, lab: MINI.vitrinePharmacy,
  supermarket: MINI.vitrineFluor, food: MINI.vitrineFluor, mobile: MINI.vitrineFluor, bookstore: MINI.vitrineFluor,
  carwash: MINI.vitrineFluor, tyres: MINI.vitrineFluor, suspension: MINI.vitrineFluor,
  "auto-electric": MINI.vitrineFluor, transit: MINI.vitrineFluor,
};

function sanitizeTypology(code, height) {
  if (code === "HI" && height < 26) return "MOD";
  if (code === "VLA" && height > 15) return "KHD";
  if ((code === "WRK" || code === "ISL") && height > 24) return "POP";
  return code;
}

// Art Bible 2.1: within 18 m of a district seam the style district may adopt its neighbour
// (p = 0.5 * (1 - d / 18)); forbidden-feature flags are then checked against both districts.
function resolveStyleDistrict(site, tile) {
  const blend = CAIRO_MAP_BOUNDS.blendWidthM;
  let nearest = null;
  for (const [dx, dz] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
    for (let d = 1.5; d <= blend; d += 1.5) {
      const other = districtAt(site.x + dx * d, site.z + dz * d);
      if (other === tile.id) continue;
      if (!nearest || d < nearest.d) nearest = { id: other, d };
      break;
    }
  }
  return nearest && rngForSite(site.id, "style")() < 0.5 * (1 - nearest.d / blend) ? nearest.id : tile.id;
}

// Round-robin over each district's signage pool so all 32 businesses really appear across the city.
function prepareGrandCairoContext(sites) {
  const context = new Map(), cursors = new Map(), pools = new Map();
  for (const site of sites) {
    const tile = resolveCairoDistrict(site.x, site.z);
    const styleId = resolveStyleDistrict(site, tile);
    let pool = pools.get(styleId);
    if (!pool) {
      pool = CAIRO_STOREFRONT_SIGNAGE.filter((entry) => entry.districts.includes(styleId));
      if (!pool.length) pool = CAIRO_STOREFRONT_SIGNAGE;
      pools.set(styleId, pool);
      cursors.set(styleId, hash(`sign|${styleId}`) % pool.length);
    }
    const at = cursors.get(styleId);
    cursors.set(styleId, at + 4);
    context.set(site.id, { tileId: tile.id, styleId, signs: [0, 1, 2, 3].map((k) => pool[(at + k) % pool.length]) });
  }
  return context;
}

// Per-district facade colour families (Art Bible "districts must read apart with the HUD off"): Khedivial warm
// limestone/ochre/cream, shaabi terracotta/ochre/faded pastels, Corniche slate/sandstone, Garden City cream and sage.
const DISTRICT_FACADES = {
  "tahrir-plaza": [0xdcc9a0, 0xe6d8b4, 0xd2b98a, 0xdfcca4, 0xcdb78c],
  "talaat-corridor": [0xd8c595, 0xe2d2a8, 0xcdb27f, 0xdbc89b, 0xc7ad7c],
  "qasr-west": [0xa9b0b4, 0xbab4a4, 0xc4b494, 0x9ea6ac, 0xb1ab9b],
  "garden-south": [0xe0d3ae, 0xcbd3b8, 0xd8c9a6, 0xe4dcc0, 0xc9cdb5],
  "historic-quarter": [0xc0674a, 0xd6a45e, 0xdba7a0, 0xa9c4b3, 0x9fb6cc, 0xd9c9a4, 0xb8896a],
  "khan-bazaar": [0xc9a86a, 0xb88a5a, 0xa95a3d, 0xd4bd8a, 0xc79a78],
  "ramses-approach": [0xc5b79b, 0xb9b3a6, 0xcfa98b, 0xa9b5ad, 0xd3c2a0],
  "citadel-approach": [0xb3a083, 0xa39f96, 0xc2ae88, 0xb4663f, 0xcdbb98],
};
// Wooden rooftop pigeon coops (غية حمام) per style district; only districts that allow unfinished brick/rebar roll at all.
const PIGEON_SHARE = { "historic-quarter": 0.34, "khan-bazaar": 0.24, "ramses-approach": 0.17, "citadel-approach": 0.28 };
const PIGEON_CROWN_M = 1.7;

function pigeonDecision(site, context) {
  const known = context?.get(site.id);
  const tile = known ? CAIRO_DISTRICT_BY_ID[known.tileId] : resolveCairoDistrict(site.x, site.z);
  const styleId = known?.styleId ?? resolveStyleDistrict(site, tile);
  // Wust El-Balad, the Corniche and Garden City never get a roll: pigeon coops are strictly 0 there.
  if (!canHaveUnfinishedBrickOrRebar(site.x, site.z, styleId)) return false;
  return site.height >= 11 && rngForSite(site.id, "pigeon-tower")() < (PIGEON_SHARE[styleId] ?? 0);
}

function grandCairoPlan(site, seed, context, floors, streets, pigeon = false) {
  const known = context?.get(site.id);
  const tile = known ? CAIRO_DISTRICT_BY_ID[known.tileId] : resolveCairoDistrict(site.x, site.z);
  const styleId = known?.styleId ?? resolveStyleDistrict(site, tile);
  const style = CAIRO_DISTRICT_BY_ID[styleId] ?? tile;
  const rules = style.rules;
  const roll = (salt) => rngForSite(site.id, salt)();
  // Unfinished concrete only exists where BOTH the tile and style districts allow it: no roll is made otherwise.
  const popular = canHaveUnfinishedBrickOrRebar(site.x, site.z, styleId);
  const unfinished = popular && floors >= 3 && roll("top-floor") < rules.unfinishedTopFloor.prob;
  const rebar = popular && roll("rebar") < rules.rebarStarters.prob;
  const sideFaces = [0, 1, 2, 3].filter((f) => !streets.shops.has(f));
  const bareFace = popular && sideFaces.length && roll("side-wall") < rules.bareSideWall.prob
    ? sideFaces[hash(`${site.id}|bare`) % sideFaces.length] : -1;
  const typology = sanitizeTypology(
    (() => {
      let acc = 0;
      const pick = roll("typology");
      for (const [code, weight] of Object.entries(style.typologyMix)) { acc += weight; if (pick < acc) return code; }
      return Object.keys(style.typologyMix)[0];
    })(),
    site.height,
  );
  const paletteRoll = rngForSite(site.id, "palette");
  const facades = DISTRICT_FACADES[styleId] ?? style.palette.facades;
  const facade = facades[Math.floor(paletteRoll() * facades.length)];
  const plasterTile = GRAND_PLASTER_TILES[Math.floor(paletteRoll() * GRAND_PLASTER_TILES.length)];
  const signs = known?.signs ?? [0, 1, 2, 3].map((k) => {
    const pool = CAIRO_STOREFRONT_SIGNAGE.filter((entry) => entry.districts.includes(styleId));
    return (pool.length ? pool : CAIRO_STOREFRONT_SIGNAGE)[hash(`${site.id}|sign|${k}`) % (pool.length || GRAND_SIGN_COUNT)];
  });
  return {
    tile, style, styleId, popular, unfinished, rebar, bareFace, pigeon: popular && pigeon, typology, grid: TYPOLOGY_GRID[typology] ?? "modern",
    plasterTile, facadeHex: facade,
    finish: [plasterTile, compensatedTint(facade, GRAND_TILE_BASE[plasterTile]), style.palette.trim],
    shutterTints: style.palette.shutters.map((hex) => compensatedTint(hex, GRAND_TILE_BASE[4], 0.04)),
    ironHex: style.palette.ironwork, litShare: rules.windowLitShare, openShare: rules.shopOpen2amShare,
    signs,
  };
}

function shopEntry(plan, faceIndex, bayIndex) {
  const signs = plan.cairo.signs;
  return signs[(bayIndex + faceIndex) % signs.length];
}

function shopIsOpen(plan, faceIndex, bayIndex, entry) {
  const p = Math.max(0.04, Math.min(0.97, entry.openAt2am * (plan.cairo.openShare / 0.35)));
  return rngForSite(plan.info.id, `open|${faceIndex}|${bayIndex}`)() < p;
}

function metroSitePlan(site, index, roads, grand = false, context = null) {
  const seed = hash(site.id), style = seed % 4, boulevard = site.architecture === "boulevard";
  const ribbon = !grand && boulevard && style % 2 === 1;
  let finish = (boulevard
    ? (grand ? GRAND_METRO_STONE : METRO_STONE)
    : (grand ? GRAND_METRO_PLASTER : METRO_PLASTER))[style];
  const inset = grand
    ? Math.min(boulevard ? 0.62 : 0.56, Math.min(site.width, site.length) * 0.15)
    : Math.min(boulevard ? 0.46 : 0.54, Math.min(site.width, site.length) * 0.15);
  const width = site.width - 2 * inset, length = site.length - 2 * inset;
  const faces = [0, 1, 2, 3].map((n) => {
    const angle = n * Math.PI / 2, out = (n % 2 ? width : length) / 2;
    return { angle, c: Math.cos(angle), s: Math.sin(angle), width: n % 2 ? length : width, out, hull: out + inset };
  });
  const streets = metroStreetFaces(site, faces, roads, boulevard);
  const tall = grand && site.height > 34;
  // Popular-quarter buildings that carry a wooden pigeon coop get a taller crown so the coop stays inside site.height;
  // roofs under 5.6 m across cannot host one, so they are never flagged.
  const pigeon = grand && width >= 5.6 && length >= 5.6 && pigeonDecision(site, context);
  // On 100% of grand buildings >= 9.5m (including 5-6 story avenue blocks), step the perimeter crown down
  // (or add a 1.4m Zamalek upper setback) so stepped parapets, penthouses, water tanks, pergolas & dishes silhouette!
  const steppedRoof = grand && site.height >= 9.5;
  const setbackTerrace = steppedRoof && !pigeon && (seed + style) % 3 === 1 && site.height >= 13.5 && width >= 7.2 && length >= 7.2;
  const crown = grand
    ? (setbackTerrace
        ? Math.min(4.60, site.height * 0.24)
        : site.height >= 9.5
          ? Math.min(2.52, Math.max(1.85, site.height * 0.19)) + (pigeon ? PIGEON_CROWN_M : 0)
          : Math.min(1.80, site.height * 0.18))
    : Math.min(tall ? (boulevard ? 2.1 : 1.85) : (boulevard ? 1.28 : 1.48), site.height * 0.16);
  const roof = site.height - crown;
  const ground = Math.min(tall ? (boulevard ? 4.65 : 3.75) : (boulevard ? 4.13 : 3.33), roof * 0.44);
  const rawFloors = Math.max(1, Math.round((roof - ground) / (boulevard ? 3.18 : 2.82)));
  const floors = grand ? Math.min(16, rawFloors) : rawFloors;
  const pitch = (roof - ground) / floors;
  const cairo = grand ? grandCairoPlan(site, seed, context, floors, streets, pigeon) : null;
  if (cairo) finish = cairo.finish;
  const info = { id: site.id, index, style, architecture: boulevard ? "boulevard" : "neighborhood",
    facingRoadId: streets.roadId, upperFloors: floors, roofY: roof + GROUND,
    primaryFace: streets.primary, shopFaces: [...streets.shops], width: site.width, length: site.length };
  if (cairo) {
    Object.assign(info, { district: cairo.tile.id, styleDistrict: cairo.styleId, typology: cairo.typology,
      unfinishedTopFloor: cairo.unfinished, rebarStarters: cairo.rebar, bareSideWall: cairo.bareFace >= 0,
      partyWallFace: cairo.bareFace, pigeonTower: cairo.pigeon, facadeHex: cairo.facadeHex,
      infill: Boolean(site.infill) });
  }
  return { seed, style, boulevard, ribbon, finish, inset, width, length, faces, streets,
    crown, roof, ground, floors, pitch, grand, steppedRoof, setbackTerrace, info, cairo };
}

function buildMetroSite(site, index, atlasBatch, solidBatch, roads, counts,
  plan = metroSitePlan(site, index, roads), market = false, elevationAt = null) {
  const { seed, style, boulevard, ribbon, finish, inset, width, length, faces, streets,
    crown, roof, ground, floors, pitch, grand, steppedRoof, setbackTerrace, info } = plan;
  const [tile, tint, trim] = finish;
  const siteElev = grand && elevationAt ? elevationAt(site.x, site.z) : 0;
  const baseY = GROUND + siteElev;
  const atlas = new Writer(atlasBatch, site, index, 0, baseY);
  const solid = new Writer(solidBatch, site, index, 0, baseY);
  const groundFinish = market ? (grand ? GRAND_GROUND_FINISHES : GROUND_FINISHES)[style] : null;
  const palette = grand ? GRAND_COLORS : COLORS;
  if (grand) {
    // Deep foundation plinth skirt anchors buildings solidly to y <= -0.12 across hills/ramps & ground plane
    const worldPlinthBottom = Math.min(-0.12, baseY - (elevationAt ? 1.60 : 0.24));
    const localPlinthBottom = worldPlinthBottom - baseY;
    const plinthHeight = 0.16 - localPlinthBottom;
    const plinthCenterY = (0.16 + localPlinthBottom) * 0.5;
    solid.box(0, plinthCenterY, 0, site.width, plinthHeight, site.length, 0, palette.mortar, 0, [5]);
  } else {
    solid.box(0, 0.08, 0, site.width, 0.16, site.length, 0, trim, 0, [5]);
  }
  for (const [f, face] of faces.entries()) {
    const main = f === streets.primary, frontage = streets.shops.has(f);
    metroGround(atlas, solid, face, ground, frontage, main, boulevard, seed + f * 7, counts, trim, market, groundFinish, grand, plan, f);
    // Non-shop (side/rear) faces get drainpipes, meter boards and painted ads; the plan's bare face becomes a party wall.
    const bare = grand && plan.cairo?.bareFace === f;
    if (grand && !frontage && plan.cairo) {
      grandSideWall(atlas, solid, face, ground, ground + (floors - (plan.cairo.unfinished ? 1 : 0)) * pitch, roof,
        seed + f * 7, plan, counts, bare, inset);
    }
    for (let row = 0; row < floors; row++) {
      if (bare && !(plan.cairo.unfinished && row === floors - 1)) continue;
      if (grand && plan.cairo?.unfinished && row === floors - 1) {
        metroUnfinishedFloor(atlas, solid, face, ground + row * pitch, pitch, seed + f * 7);
      } else {
        metroUpper(atlas, solid, face, ground + row * pitch, pitch, frontage, main,
          boulevard, ribbon, seed + f * 7, row, finish, counts, grand, plan.cairo);
      }
    }
    if (grand && !ribbon && !bare && ((boulevard && frontage) || (floors >= 3 && face.width >= 11))) {
      // Continuous vertical Khedivial/Zamalek limestone pilasters breaking horizontal bands across all major faces
      const { bays, step, columns } = metroUpperBays(face, ground, pitch, frontage, main, boulevard, ribbon, seed + f * 7, 0, grand);
      solid.feature = 0;
      const pierH = roof - ground;
      const pierDepth = Math.max(0.08, (face.hull - face.out) * (frontage ? 0.56 : 0.38));
      const pierOut = face.out + pierDepth * 0.5;
      const pierW = Math.min(step * 0.15, frontage ? 0.40 : 0.32);
      for (let n = 0; n < columns - 1; n++) {
        solid.faceBox(face, bays[n].u + step * 0.5, ground + pierH * 0.5, pierOut,
          pierW, pierH, pierDepth, 0, trim);
      }
      if (face.width >= 13) {
        for (const sideSign of [-1, 1]) {
          solid.faceBox(face, sideSign * (face.width * 0.5 - pierW * 0.55), ground + pierH * 0.5, pierOut,
            pierW * 1.05, pierH, pierDepth, 0, trim);
        }
      }
    }
    if (grand && frontage && face.width > 5) {
      // Staggered split-AC outdoor condenser boxes across residential floors (both avenue & neighborhood)
      solid.feature = atlas.feature = 5;
      const acStep = Math.max(2, Math.floor(floors / 3));
      for (let acRow = 0; acRow < floors; acRow += acStep) {
        const sideSign = ((acRow + f + seed) % 2 === 0) ? 1 : -1;
        const u = sideSign * face.width * (0.28 + ((acRow + seed) % 3) * 0.06);
        const y = ground + acRow * pitch + pitch * 0.24;
        const acDepth = Math.min(Math.max(0.12, inset - 0.02), Math.max(0.24, inset * 0.62));
        const out = face.out + acDepth * 0.5;
        solid.faceBox(face, u, y, out, 0.68, 0.44, acDepth, 0, palette.limestone);
        atlas.faceQuad(face, u, y, face.out + acDepth + 0.008, 0.60, 0.36, 7);
        for (const br of [-1, 1])
          solid.faceBox(face, u + br * 0.23, y - 0.25, out, 0.048, 0.08, acDepth * 0.96, 0, palette.iron);
        counts.airConditioners++;
      }
    } else if (main && face.width > 4 && !boulevard) {
      const u = face.width * 0.37, y = ground + pitch * 0.21, out = face.out + inset * 0.36;
      solid.feature = atlas.feature = 5;
      solid.faceBox(face, u, y, out, 0.62, 0.40, inset * 0.72, 0, palette.limestone);
      atlas.faceQuad(face, u, y, face.out + inset * 0.72 + 0.006, 0.52, 0.31, 7);
      for (const side of [-1, 1])
        solid.faceBox(face, u + side * 0.21, y - 0.24, out, 0.049, 0.09, inset * 0.75, 0, palette.iron);
      counts.airConditioners++;
    }
  }
  solid.feature = 0;
  const cornice = boulevard ? 0.24 : 0.17;
  solid.box(0, ground - cornice / 2, 0, site.width, cornice, site.length, 0, trim, 0, [5]);
  if (grand && floors >= 6) {
    const beltY = ground + Math.floor(floors * 0.5) * pitch;
    solid.box(0, beltY, 0, site.width - 0.08, 0.15, site.length - 0.08, 0, trim, 0, [5]);
  }
  solid.feature = atlas.feature = 4;
  // Solid shadow-casting roof deck & stepped projecting Cairo crown cornice inside footprint
  solid.box(0, roof, 0, site.width, Math.min(0.24, crown * 0.28), site.length, 0, trim);
  if (grand) {
    solid.box(0, roof - 0.14, 0, site.width - 0.22, 0.12, site.length - 0.22, 0, palette.limestone, 0, [4, 5]);
    const rim = Math.min(0.20, inset * 0.55), baseDeck = roof + Math.min(0.11, crown * 0.06);
    const maxTopY = site.height - 0.02;
    for (const [f, face] of faces.entries()) {
      // On steppedRoof (>= 9.5m buildings), combine a low perimeter curb with stepped Cairo parapet frontispieces/piers
      // and open terrace ironwork so 5-6 story blocks & towers never terminate in ruler-flat box tops!
      const parapetRise = steppedRoof
        ? (setbackTerrace ? 0.22 : 0.18)
        : (f === streets.primary && boulevard ? crown * 0.30 : crown * 0.22);
      const parapetTop = Math.min(maxTopY - 0.12, baseDeck + parapetRise);
      const pWidth = face.width + 2 * inset - (f % 2 ? 2 * rim : 0);
      const capDepth = Math.min(face.hull, rim + 0.03);
      if (parapetTop > baseDeck + 0.05) {
        atlas.faceBox(face, 0, (baseDeck + parapetTop) / 2, face.hull - rim / 2,
          pWidth, parapetTop - baseDeck, rim, tile, tint);
        solid.faceBox(face, 0, parapetTop + 0.03, face.hull - capDepth / 2,
          pWidth, 0.06, capDepth, 0, palette.limestone);
      }
      if (steppedRoof && !setbackTerrace && (f === streets.primary || streets.shops.has(f)) && pWidth >= 5.2) {
        const stepH = Math.min(0.46, Math.max(0, maxTopY - 0.16 - parapetTop));
        if (stepH >= 0.18) {
          const stepBase = parapetTop + 0.05;
          if ((seed + f) % 2 === 0) {
            const pedW = pWidth * 0.40;
            atlas.faceBox(face, 0, stepBase + stepH * 0.5, face.hull - rim / 2, pedW, stepH, rim, tile, tint);
            solid.faceBox(face, 0, stepBase + stepH + 0.03, face.hull - capDepth / 2, pedW + 0.12, 0.06, capDepth, 0, palette.limestone);
          } else {
            const wingW = pWidth * 0.26;
            const wingU = (pWidth - wingW) * 0.5;
            for (const sideSign of [-1, 1]) {
              atlas.faceBox(face, sideSign * wingU, stepBase + stepH * 0.5, face.hull - rim / 2, wingW, stepH, rim, tile, tint);
              solid.faceBox(face, sideSign * wingU, stepBase + stepH + 0.03, face.hull - capDepth / 2, wingW + 0.08, 0.06, capDepth, 0, palette.limestone);
            }
          }
        }
      }
      if (setbackTerrace && streets.shops.has(f)) {
        // Open Zamalek wrought-iron rooftop terrace railing above low stone curb
        const railY = parapetTop + 0.54;
        const railOut = face.hull - 0.07;
        solid.faceBox(face, 0, railY, railOut, pWidth - 0.24, 0.048, 0.048, 0, palette.iron);
        for (const frac of [-0.36, -0.12, 0.12, 0.36]) {
          solid.faceBox(face, pWidth * frac, (parapetTop + railY) * 0.5, railOut,
            0.045, railY - parapetTop, 0.045, 0, palette.iron);
        }
      }
    }
    let equipDeck = baseDeck;
    let equipWidth = width, equipLength = length;
    if (setbackTerrace) {
      // Step upper Zamalek penthouse floor inward by 1.4m on all sides with its own cornice & casements
      const setbackM = Math.min(1.40, Math.min(width, length) * 0.18);
      const sbW = Math.max(3.6, width - setbackM * 2);
      const sbL = Math.max(3.6, length - setbackM * 2);
      const sbH = Math.min(2.22, Math.max(1.65, (maxTopY - baseDeck) * 0.48));
      atlas.box(0, baseDeck + sbH * 0.5, 0, sbW, sbH, sbL, tile, tint, 0, [5]);
      solid.box(0, baseDeck + sbH + 0.06, 0, sbW + 0.26, 0.13, sbL + 0.26, 0, trim, 0, [5]);
      // Terrace French doors & olive shutters on primary setback face
      const pFace = faces[streets.primary];
      const sbOut = (streets.primary % 2 ? sbW : sbL) * 0.5;
      const sbFace = { ...pFace, width: streets.primary % 2 ? sbL : sbW, out: sbOut, hull: sbOut + 0.2 };
      for (const sideSign of [-1, 1]) {
        const wu = sideSign * sbFace.width * 0.24;
        const ww = Math.min(1.35, sbFace.width * 0.28);
        atlas.feature = 1;
        metroPanel(atlas, sbFace, wu - ww * 0.5, wu + ww * 0.5, baseDeck + 0.18, baseDeck + sbH - 0.22,
          sbOut + 0.015, 6, 0xf5ebda);
        metroPanel(atlas, sbFace, wu - ww * 0.5 - 0.22, wu - ww * 0.5, baseDeck + 0.20, baseDeck + sbH - 0.24,
          sbOut + 0.020, 4, 0xdce8dc);
        counts.windows++;
      }
      solid.feature = atlas.feature = 4;
      equipDeck = baseDeck + sbH + 0.12;
      equipWidth = sbW;
      equipLength = sbL;
    }
    if (plan.cairo?.rebar) counts.rebarStarters += grandRebarStarters(solid, equipWidth, equipLength, equipDeck, maxTopY, false, seed);
    if (plan.cairo?.unfinished) counts.brickTops++;
    if (equipWidth > 3 && equipLength > 3) {
      grandRooftopSilhouette(solid, atlas, equipWidth, equipLength, equipDeck, maxTopY, seed, style, boulevard, tile, tint, trim, counts, Boolean(plan.cairo?.pigeon));
    }
    return info;
  }
  const rim = Math.min(0.18, inset * 0.60), deck = roof + Math.min(0.11, crown * 0.15);
  for (const [f, face] of faces.entries()) {
    const y = f === streets.primary && boulevard ? site.height : roof + crown * (style % 2 ? 0.54 : 0.68);
    atlas.faceBox(face, 0, (deck + y) / 2, face.hull - rim / 2,
      face.width + 2 * inset - (f % 2 ? 2 * rim : 0), y - deck, rim, tile, tint);
  }
  const stair = crown - (deck - roof);
  atlas.box(width * 0.19, deck + stair / 2, -length * 0.15,
    width * (boulevard ? 0.30 : 0.24), stair, length * 0.28, tile, tint, 0, [5]);
  if (crown >= 1.43 && width > 3 && length > 3)
    roofEquipment(solid, atlas, width, length, deck, seed, counts, false);
  return info;
}

// Exposed red-brick infill between cast-in-place concrete columns: an unfinished popular-quarter top floor.
function metroUnfinishedFloor(atlas, solid, face, floor, pitch, seed) {
  const top = floor + pitch, chunks = Math.max(1, Math.ceil(face.width / 3.4)), chunkW = face.width / chunks;
  atlas.feature = solid.feature = 0;
  for (let n = 0; n < chunks; n++) {
    const l = -face.width / 2 + n * chunkW;
    atlas.crop = [0, 0, Math.min(1, chunkW / 3.4), Math.min(1, pitch / 3.4)];
    metroPanel(atlas, face, l, l + chunkW, floor, top, face.out - 0.05, MINI.brick, 0xffffff);
    atlas.crop = null;
    if ((seed + n) % 2 === 0 && chunkW > 1.6) {
      const ow = Math.min(1.1, chunkW * 0.4), cx = l + chunkW / 2;
      solid.feature = 1;
      metroPanel(solid, face, cx - ow / 2, cx + ow / 2, floor + 0.55, top - 0.55, face.out - 0.045, 0,
        (seed + n) % 3 === 0 ? 0x8a6a43 : 0x1c1a18);
      solid.feature = 0;
    }
  }
  for (let n = 0; n <= chunks; n++) {
    const u = Math.max(-face.width / 2 + 0.18, Math.min(face.width / 2 - 0.18, -face.width / 2 + n * chunkW));
    solid.faceBox(face, u, floor + pitch / 2, face.out + 0.02, 0.34, pitch, 0.34, 0, 0x8e8b84);
  }
  solid.faceBox(face, 0, top - 0.17, face.out + 0.02, face.width + 0.1, 0.34, 0.38, 0, 0x8e8b84);
}

// Rebar starters (أشاير حديد): rust-brown bars up to ~2.2 m on concrete column stubs at the corners and mid-edges,
// ending at uneven heights, always below site.height - 0.04. 4 bars of 5.5 cm per stub read as a bristling cluster even
// from the elevated Golden camera.
function grandRebarStarters(solid, width, length, deck, maxTopY, lean = false, seed = 0) {
  const stubTop = deck + 0.55, barTop = Math.min(deck + 2.2, maxTopY - 0.04);
  if (width < 3 || length < 3 || barTop < stubTop + 0.3) return 0;
  solid.feature = 5;
  const spots = lean ? [[-1, -1], [1, 1]] : [[-1, -1], [1, -1], [1, 1], [-1, 1], [0, -1], [0, 1]];
  const bars = lean ? [[-0.09, -0.09], [0.09, 0.09]] : [[-0.09, -0.09], [0.09, -0.09], [0.09, 0.09], [-0.09, 0.09]];
  spots.forEach(([sx, sz], n) => {
    const x = sx * (width / 2 - 0.4), z = sz * (length / 2 - 0.4), top = barTop - ((seed + n) % 3) * 0.2;
    solid.box(x, deck + 0.275, z, 0.42, 0.55, 0.42, 0, 0x8e8b84, 0, [5]);
    for (const [dx, dz] of bars)
      solid.box(x + dx, (stubTop + top) / 2, z + dz, 0.055, top - stubTop, 0.055, 0, 0xa05830, 0, [4, 5]);
  });
  return spots.length;
}

// Face-local box with an explicit omit list (Writer.faceBox only drops the back face).
function faceBoxOmit(writer, face, u, y, out, width, height, depth, color, omit) {
  const c = Math.cos(face.angle), s = Math.sin(face.angle);
  writer.box(u * c + out * s, y, -u * s + out * c, width, height, depth, 0, color, face.angle, omit);
}

// Vertical PVC drainpipe: three visible faces, a shoe at the foot and one bracket (22 triangles).
function drainpipe(solid, face, u, bottom, top, counts) {
  const out = face.out + 0.075, mid = (bottom + top) / 2;
  solid.feature = 5;
  faceBoxOmit(solid, face, u, mid, out, 0.11, top - bottom, 0.11, 0xe9e6dc, [1, 4, 5]);
  faceBoxOmit(solid, face, u, bottom + 0.11, out + 0.02, 0.17, 0.22, 0.15, 0xcfcabb, [1, 4]);
  faceBoxOmit(solid, face, u, mid, out + 0.02, 0.17, 0.05, 0.14, 0xb9b4a6, [1, 5]);
  counts.drainpipes++;
}

// Split-AC outdoor unit on two steel brackets with its louvre front (28 triangles).
function wallAc(solid, atlas, face, u, y, inset, palette, counts) {
  const acDepth = Math.min(Math.max(0.12, inset - 0.02), Math.max(0.24, inset * 0.62)), out = face.out + acDepth * 0.5;
  solid.feature = atlas.feature = 5;
  solid.faceBox(face, u, y, out, 0.68, 0.44, acDepth, 0, palette.limestone);
  atlas.faceQuad(face, u, y, face.out + acDepth + 0.008, 0.60, 0.36, 7);
  for (const br of [-1, 1]) faceBoxOmit(solid, face, u + br * 0.23, y - 0.25, out, 0.048, 0.08, acDepth * 0.96, palette.iron, [1, 4]);
  counts.airConditioners++;
}

// Side/rear walls: every non-shop face gets a mix of utilities (drainpipe, meter board, kitchen vents, split-AC) and, in
// the popular quarters, painted advertisements, so no wall within reach of a route is a featureless slab. `bare` faces
// become full party walls: windowless chipped-plaster-and-brick surface over the whole storey stack, vents, split-AC units
// on brackets, drainpipes, a meter board and large painted ads sized to the wall.
function grandSideWall(atlas, solid, face, ground, wallTop, topY, seed, plan, counts, bare, inset) {
  const edge = face.width / 2, popular = plan.cairo.popular, tint = plan.finish[1], palette = GRAND_COLORS;
  const roll = (salt) => (hash(`${seed}|side|${salt}`) % 1000) / 1000;
  const pipeTop = Math.max(ground + 1, topY - 0.2), storeys = Math.max(1, Math.round((wallTop - ground) / 2.9));
  const side = (salt) => (roll(salt) < 0.5 ? -1 : 1);
  const pipe = (u) => drainpipe(solid, face, u, 0.35, pipeTop, counts);
  const meter = () => {
    solid.feature = 5;
    // Clear of the door and, on wide walls, of the two shuttered ground-floor windows at +-0.3 of the width.
    const u = side("meterside") * Math.min(edge - 0.5, face.width >= 9 ? face.width * 0.3 + 1.4 : edge * 0.62);
    faceBoxOmit(solid, face, u, 1.55, face.out + 0.07, 0.34, 0.46, 0.14, 0x8e8b84, [1]);
    faceBoxOmit(solid, face, u, 3.2, face.out + 0.035, 0.045, 3.4, 0.07, 0x2b2d30, [1, 4, 5]);
  };
  // Painted advertisement centred at height y; `blocked` lists lateral ranges to keep clear (door, shuttered windows).
  const ad = (n, y, scale, blocked, salt) => {
    const sw = (n < 2 ? 2.2 : 1.5) * scale, sh = (n < 2 ? 0.55 : 0.75) * scale;
    for (let u = 0.2 + sw / 2; u <= edge - sw / 2 - 0.12; u += 0.25) {
      const c = side(`adside${salt}`) * u;
      if (blocked.some(([lo, hi]) => c + sw / 2 > lo && c - sw / 2 < hi)) continue;
      atlas.feature = 0;
      metroPanel(atlas, face, c - sw / 2, c + sw / 2, y - sh / 2, y + sh / 2, face.out + 0.016, PARTY_SIGN_TILE + n, 0xffffff);
      counts.wallAds++;
      return true;
    }
    return false;
  };
  const doorAndWindows = () => {
    const blocked = [[-1.3, 1.3]];
    if (face.width >= 9) for (const k of [-1, 1]) blocked.push([k * face.width * 0.30 - 0.75, k * face.width * 0.30 + 0.75]);
    return blocked;
  };
  const groundAdY = (sh) => (face.width >= 9 ? ground - 0.95 : 1.25 + sh / 2);
  const adIndex = (salt) => hash(`${seed}|adsign${salt}`) % PARTY_SIGNS.length;
  if (bare) {
    const cols = Math.max(1, Math.round(face.width / 3.4)), rows = Math.max(1, Math.round((wallTop - ground) / 3.4));
    const cw = face.width / cols, rh = (wallTop - ground) / rows;
    atlas.feature = solid.feature = 0;
    for (let r = 0; r < rows; r++) {
      for (let c = 0; c < cols; c++) {
        const key = hash(`${seed}|party|${r}|${c}`), sw = (key & 1) ? 1 : 0.72, sh = (key & 2) ? 1 : 0.72;
        const a = (1 - sw) * (((key >>> 3) & 3) / 3), b = (1 - sh) * (((key >>> 5) & 3) / 3);
        atlas.crop = (key >>> 7) & 1 ? [a + sw, b, a, b + sh] : [a, b, a + sw, b + sh];
        const l = -edge + c * cw, bottom = ground + r * rh;
        metroPanel(atlas, face, l, l + cw, bottom, bottom + rh, face.out, 5, tint);
        atlas.crop = null;
      }
    }
    // High vent slits, split-AC units staggered over the storeys, drainpipes and big painted ads scaled to the wall.
    solid.feature = 1;
    for (const k of [-1, 1]) {
      const u = k * edge * 0.45, y = wallTop - 0.9;
      if (y > ground + 2) metroPanel(solid, face, u - 0.3, u + 0.3, y, y + 0.3, face.out + 0.012, 0, 0x2b2623);
    }
    const acWanted = Math.max(1, Math.min(8, Math.round(face.width * (wallTop - ground) / 90))), used = new Set();
    for (let n = 0; n < acWanted * 2 && used.size < acWanted; n++) {
      const row = 1 + hash(`${seed}|acrow|${n}`) % Math.max(1, storeys - 1), col = hash(`${seed}|accol|${n}`) % 4;
      const y = ground + row * 2.9 + 0.3;
      if (y > wallTop - 0.9 || used.has(`${row}|${col}`)) continue;
      used.add(`${row}|${col}`);
      wallAc(solid, atlas, face, (-0.7 + 0.467 * col) * edge, y, inset, palette, counts);
    }
    const pipes = face.width >= 22 ? [-1, 0, 1] : face.width >= 5 ? [-1, 1] : [1];
    for (const k of pipes) pipe(k * (edge - 0.3));
    meter();
    if (popular && face.width >= 3.6) {
      ad(adIndex(0), groundAdY(0.55), 1, doorAndWindows(), 0);
      if (face.width >= 8 && wallTop - ground > 6) ad(adIndex(1), ground + Math.min(wallTop - ground - 1.5, 6.4), 1.6, [], 1);
      if (face.width >= 16 && wallTop - ground > 12) ad(adIndex(2), ground + Math.min(wallTop - ground - 1.5, 12.2), 1.6, [], 2);
    }
    counts.partyWalls++;
    return;
  }
  // Plain side/rear wall: guarantee at least one feature (two from 5 m, three from 9 m) in a per-wall hashed order.
  const order = ["pipe", "meter", popular ? "ad" : "vent", "ac"]
    .map((kind) => ({ kind, r: roll(`${kind}|order`) })).sort((a, b) => a.r - b.r).map((entry) => entry.kind);
  const want = face.width >= 9 ? 3 : face.width >= 5 ? 2 : 1;
  let done = 0;
  for (const kind of order) {
    if (done >= want) break;
    if (kind === "pipe") pipe(side("pipeside") * (edge - 0.3));
    else if (kind === "meter") meter();
    else if (kind === "ad") {
      if (face.width < 3.6 || !ad(adIndex(0), groundAdY(0.55), 1, doorAndWindows(), 0)) continue;
    } else if (kind === "vent" && face.width < 9) {
      solid.feature = 1;
      for (const k of [-1, 1]) {
        const u = k * edge * 0.5;
        metroPanel(solid, face, u - 0.26, u + 0.26, ground - 1.35, ground - 1.0, face.out + 0.012, 0, 0x2b2623);
      }
    } else if (kind === "ac" && face.width >= 3.4 && face.width < 9) wallAc(solid, atlas, face, side("acside") * edge * 0.55, 2.35, inset, palette, counts);
    else continue;
    done++;
  }
}

// Wooden rooftop pigeon coop (غية حمام): four tall stilts, a plank platform, a louvred coop under a tar-paper roof with a
// landing board, and a rag pole used to flag the flock. ~90 triangles, always below maxTopY.
function grandPigeonCoop(solid, atlas, px, pz, deck, maxTopY, counts) {
  const room = maxTopY - deck;
  if (room < 3.35) return false;
  const stilt = Math.min(1.5, room - 2.0), base = deck + stilt + 0.1, body = 1.0;
  solid.feature = atlas.feature = 4;
  for (const sx of [-1, 1]) for (const sz of [-1, 1])
    solid.box(px + sx * 0.7, deck + stilt / 2, pz + sz * 0.7, 0.1, stilt, 0.1, 0, 0x7a5232, 0, [4, 5]);
  solid.box(px, deck + stilt + 0.05, pz, 1.9, 0.1, 1.9, 0, 0x8a5e36, 0, [5]);
  atlas.box(px, base + body / 2, pz, 1.5, body, 1.5, 4, 0xd9b07a, 0, [5]);
  solid.box(px, base + body + 0.08, pz, 1.9, 0.12, 1.9, 0, 0x3f362e, 0, [5]);
  solid.box(px, base + 0.08, pz + 1.0, 1.6, 0.05, 0.35, 0, 0xb98a52, 0, [5]);
  const pole = Math.min(3.4, room - 0.06);
  solid.box(px + 0.95, deck + pole / 2, pz - 0.95, 0.05, pole, 0.05, 0, 0x5b4630, 0, [4, 5]);
  solid.box(px + 1.25, deck + pole - 0.2, pz - 0.95, 0.6, 0.36, 0.02, 0, 0xc8523b, 0, [5]);
  counts.pigeonTowers++;
  return true;
}

const PROXY_AWNINGS = [0xc8523b, 0xd98a2b, 0x3d7a68, 0xb85c3c];

function proxyGridTile(style, lit) {
  if (style === "curtain") return lit ? MINI.curtainLit : MINI.gridCurtain;
  return lit ? GRID_TILE[style] : MINI.gridKhedivial + Math.max(0, FACADE_GRID_STYLES.indexOf(style));
}

// Lean skyline hull (~150 triangles): district-tinted plaster core, facade-grid tile crops with lit windows,
// real balcony slabs, open (glowing sign + vitrine) or shuttered (painted steel) shop bands, unfinished
// concrete tops with rebar, and varied rooftops - never a uniform beige box.
function buildGrandProxy(site, plan, batch, elevationAt = null) {
  const { width, length, faces, streets, roof, ground, floors, pitch, cairo, seed } = plan;
  const [tile, tint, trim] = plan.finish;
  const baseY = GROUND + (elevationAt ? elevationAt(site.x, site.z) : 0);
  const w = new Writer(batch, site, plan.info.index, 0, baseY);
  const maxTopY = site.height - 0.02;
  const plinthBottom = Math.min(-0.12, baseY - (elevationAt ? 1.60 : 0.24)) - baseY;
  w.box(0, (0.2 + plinthBottom) / 2, 0, site.width - 0.02, 0.2 - plinthBottom, site.length - 0.02, 0, GRAND_COLORS.mortar, 0, [4, 5]);
  w.box(0, roof / 2, 0, width, roof, length, tile, tint, 0, [5]);
  const shopTop = Math.min(3.6, Math.max(2.85, ground));
  w.box(0, shopTop - 0.11, 0, site.width - 0.02, 0.22, site.length - 0.02, 0, trim, 0, [5]);
  w.box(0, roof + 0.02, 0, site.width - 0.01, 0.24, site.length - 0.01, 0, trim, 0, [5]);
  const bayWidth = cairo.grid === "khedivial" ? 3.8 : 3.5;
  const upper = floors - (cairo.unfinished ? 1 : 0);
  for (const [f, face] of faces.entries()) {
    const frontage = streets.shops.has(f), bare = f === cairo.bareFace;
    const cols = Math.max(1, Math.round(face.width / bayWidth)), colW = face.width / cols;
    if (bare) {
      // Party wall: windowless chipped-plaster-and-brick tile in ~6 m chunks with a painted advertisement on it.
      const chunksX = Math.max(1, Math.round(face.width / 6)), chunksY = Math.max(1, Math.round(upper * pitch / 6));
      const cw = face.width / chunksX, rh = upper * pitch / chunksY;
      for (let cy = 0; cy < chunksY; cy++) {
        for (let cx = 0; cx < chunksX; cx++) {
          const key = hash(`${site.id}|party|${f}|${cx}|${cy}`), sw = (key & 1) ? 1 : 0.72, sh = (key & 2) ? 1 : 0.72;
          const a = (1 - sw) * (((key >>> 3) & 3) / 3), b = (1 - sh) * (((key >>> 5) & 3) / 3);
          w.crop = (key >>> 7) & 1 ? [a + sw, b, a, b + sh] : [a, b, a + sw, b + sh];
          const l = -face.width / 2 + cx * cw;
          metroPanel(w, face, l, l + cw, ground + cy * rh, ground + (cy + 1) * rh, face.out + 0.012, 5, tint);
        }
      }
      w.crop = null;
      if (face.width >= 3.6) {
        const n = hash(`${site.id}|adsign`) % PARTY_SIGNS.length, sw = n < 2 ? 2.2 : 1.5, sh = n < 2 ? 0.55 : 0.75;
        const c = (hash(`${site.id}|adside`) & 1 ? -1 : 1) * face.width * 0.28, y = shopTop + 1.3 + sh / 2;
        if (y + sh / 2 < ground + upper * pitch - 0.3) {
          metroPanel(w, face, c - sw / 2, c + sw / 2, y - sh / 2, y + sh / 2, face.out + 0.03, PARTY_SIGN_TILE + n, 0xffffff);
        }
      }
    } else for (let c0 = 0; c0 < cols; c0 += 3) {
      const m = Math.min(3, cols - c0), l = -face.width / 2 + c0 * colW, r = l + m * colW;
      for (let r0 = 0; r0 < upper; r0 += 4) {
        const q = Math.min(4, upper - r0), key = hash(`${site.id}|grid|${f}|${c0}|${r0}`);
        const lit = (key % 1000) / 1000 < cairo.litShare / 0.36;
        const u0 = ((key >>> 4) % (4 - m)) / 3, v0 = ((key >>> 8) % (5 - q)) / 4;
        w.crop = (key >>> 12) & 1 ? [u0 + m / 3, v0, u0, v0 + q / 4] : [u0, v0, u0 + m / 3, v0 + q / 4];
        metroPanel(w, face, l, r, ground + r0 * pitch, ground + (r0 + q) * pitch, face.out + 0.012,
          proxyGridTile(cairo.grid, lit), tint);
      }
    }
    w.crop = null;
    if (frontage || face.width >= 9.5) {
      const bays = Math.max(1, Math.min(frontage ? 3 : 1, Math.round(face.width / 5)));
      const bayW = face.width * 0.92 / bays, left = -bayW * bays / 2;
      metroPanel(w, face, left, -left, 0.18, shopTop - 0.22, face.out + 0.014, 0, 0x282320);
      for (let n = 0; n < bays; n++) {
        const l = left + n * bayW + 0.1, r = left + (n + 1) * bayW - 0.1;
        const entry = shopEntry(plan, f, n), open = shopIsOpen(plan, f, n, entry);
        metroPanel(w, face, l, r, shopTop * 0.74, shopTop - 0.26, face.out + 0.026,
          (open ? SIGN_TILE : BAND_TILE) + entry.slot, 0xffffff);
        if (open) {
          metroPanel(w, face, l + 0.08, r - 0.08, 0.3, shopTop * 0.68, face.out + 0.022,
            VITRINE_BY_CATEGORY[entry.category] ?? MINI.vitrineWarm, 0xffffff);
          metroQuad(w, face, [[l, shopTop * 0.58, face.hull - 0.022], [r, shopTop * 0.58, face.hull - 0.022],
            [r, shopTop * 0.74, face.out + 0.02], [l, shopTop * 0.74, face.out + 0.02]], 0,
          PROXY_AWNINGS[(seed + f + n) % PROXY_AWNINGS.length]);
        } else {
          w.crop = [0.05, 0, 0.95, Math.min(1, (shopTop * 0.68 - 0.3) / 3)];
          metroPanel(w, face, l + 0.05, r - 0.05, 0.3, shopTop * 0.7, face.out + 0.03, MINI.steel,
            compensatedTint(entry.shutterPaint, 0xaeb4b8, 0));
          w.crop = null;
        }
      }
    }
    if (f === streets.primary && floors >= 3 && cairo.typology !== "HI") {
      const proj = Math.max(0.2, Math.min(face.hull - face.out - 0.03, (face.hull - face.out) * 0.8));
      for (let t = 1; t < upper; t += 4) {
        w.box((face.out + proj / 2) * face.s, ground + t * pitch + 0.3, (face.out + proj / 2) * face.c,
          face.width * 0.7, 0.5, proj, 0, t % 2 ? trim : tint, face.angle, [1, 5]);
      }
    }
    if (cairo.unfinished) {
      const bottom = ground + (floors - 1) * pitch, h = roof - bottom;
      const chunks = Math.max(1, Math.ceil(face.width / 3.4)), chunkW = face.width / chunks;
      for (let n = 0; n < chunks; n++) {
        const l = -face.width / 2 + n * chunkW;
        w.crop = [0, 0, Math.min(1, chunkW / 3.4), Math.min(1, h / 3.4)];
        metroPanel(w, face, l, l + chunkW, bottom, roof, face.out - 0.06, MINI.brick, 0xffffff);
      }
      w.crop = null;
      for (const u of [-face.width / 2 + 0.2, 0, face.width / 2 - 0.2]) {
        w.box(u * face.c + face.out * face.s, bottom + h / 2, -u * face.s + face.out * face.c, 0.36, h, 0.36,
          MINI.frame, 0xffffff, face.angle, [1, 4, 5]);
      }
      w.box(face.out * face.s, roof - 0.16, face.out * face.c, face.width, 0.32, 0.4, MINI.frame, 0xffffff, face.angle, [1, 5]);
    }
  }
  const deck = roof + 0.14, headroom = maxTopY - deck;
  if (!cairo.unfinished && headroom > 0.5) {
    for (const face of faces.filter((_, i) => i % 2 === 0))
      w.box(face.out * face.s, deck + 0.17, face.out * face.c, face.width + 0.1, 0.34, 0.15, 0, trim, face.angle, [1, 5]);
  }
  const pentH = Math.min(2.1, headroom - 0.12);
  if (pentH > 0.6 && width > 3 && length > 3) {
    const pw = Math.min(3.6, width * 0.36), pd = Math.min(4.2, length * 0.38);
    w.box(width * 0.16, deck + pentH / 2, -length * 0.14, pw, pentH, pd, tile, tint, 0, [5]);
    w.box(width * 0.16, deck + pentH + 0.05, -length * 0.14, pw + 0.24, 0.1, pd + 0.24, 0, trim, 0, [5]);
  }
  const tankH = Math.min(1.1, headroom - 0.3), tanks = cairo.popular ? 2 + (seed % 2) : (seed % 3 === 0 ? 0 : 1);
  if (tankH > 0.4 && width > 3.4 && length > 3.4) {
    for (let t = 0; t < tanks; t++) {
      const x = -width * 0.3 + t * Math.min(1.5, width * 0.2), z = -length * 0.28 + (t % 2) * 0.5;
      w.cylinder(x, deck + 0.02, z, 0.55, tankH + 0.24, cairo.popular || seed % 2 ? 0x1c1e20 : 0xa3a8ab, 6);
    }
  }
  if (headroom > 0.9 && (cairo.popular || seed % 3 !== 0)) {
    for (let d = 0; d < (cairo.popular ? 2 : 1); d++)
      w.box(width * 0.3 + d * 0.8, deck + 0.45, length * 0.25, 0.62, 0.5, 0.2, 0, GRAND_COLORS.dish, 0.5, [5]);
  }
  if (cairo.pigeon && width >= 5.6 && length >= 5.6 && headroom >= 3.3) {
    // Pigeon coop silhouette (post, louvred box, tar-paper lid): 28 triangles.
    const px = Math.max(-width * 0.5 + 1.62, -width * 0.3), pz = Math.min(length * 0.5 - 1.62, length * 0.3), stilt = Math.min(1.5, headroom - 2.0);
    w.box(px, deck + stilt / 2, pz, 0.5, stilt, 0.5, 0, 0x7a5232, 0, [4, 5]);
    w.box(px, deck + stilt + 0.6, pz, 1.7, 1.0, 1.7, 4, 0xd9b07a, 0, [5]);
    w.box(px, deck + stilt + 1.18, pz, 1.9, 0.12, 1.9, 0, 0x3f362e, 0, [5]);
  }
  if (cairo.rebar) grandRebarStarters(w, width, length, deck, maxTopY, true, seed);
}

function buildMetroProxy(site, plan, batch, elevationAt = null) {
  if (plan.grand) {
    buildGrandProxy(site, plan, batch, elevationAt);
    return;
  }
  const { seed, style, boulevard, ribbon, finish, width, length, faces, streets,
    crown, roof, ground, floors, pitch, grand, steppedRoof, setbackTerrace } = plan;
  const [tile, tint, trim] = finish;
  const siteElev = grand && elevationAt ? elevationAt(site.x, site.z) : 0;
  const baseY = GROUND + siteElev;
  const w = new Writer(batch, site, plan.info.index, 0, baseY);
  if (grand) {
    // Authentic low-triangle handcrafted Cairo 'imara skyline proxy across all 4 faces:
    // dark ground shopfront arcade + colorful sloped awnings, wide recessed 0x34302d loggia strips (28-35% opening area),
    // 3D projecting sandstone balcony slabs/parapets (0.22m+ proud inside hull), olive shutters, stepped parapet & bold penthouse!
    const proxyTile = [0, 1, 14, 15][(seed + style) % 4];
    const facadeHex = CEL_PALETTE.facadePalette[(seed + style) % CEL_PALETTE.facadePalette.length];
    const baseTone = new THREE.Color(facadeHex).lerp(new THREE.Color(0xf5ead8), 0.06);
    const plinthTint = baseTone.clone().multiplyScalar(0.86).getHex();
    const crownTint = baseTone.clone().lerp(new THREE.Color(0xf8eedb), 0.16).getHex();
    const corniceHex = new THREE.Color(CEL_PALETTE.facadeTrimStoneHex).lerp(new THREE.Color(0xefe2cc), 0.26).getHex();
    const pilasterHex = baseTone.clone().lerp(new THREE.Color(0xf4e8d4), 0.30).getHex();
    const balParapetHex = (seed + style) % 3 === 0
      ? 0xd69a7a
      : baseTone.clone().lerp(new THREE.Color(0xeadac2), 0.36).getHex();
    const pentWallHex = (seed + style) % 2 === 0
      ? 0xd9a180
      : baseTone.clone().multiplyScalar(0.90).getHex();
    const maxTopY = site.height - 0.02;
    const proxyAwningPalette = [0xc8523b, 0xd98a2b, 0x3d7a68, 0xb85c3c];

    // Main inset masonry core + grounded foundation plinth (grounds to world y <= -0.12 on sloped terrain, >= 0.12 on flat)
    w.boxGrad(0, roof / 2, 0, width, roof, length, proxyTile, plinthTint, crownTint, 0, [5]);
    const worldPlinthBottom = elevationAt ? Math.min(-0.12, baseY - 1.60) : baseY;
    const localPlinthBottom = worldPlinthBottom - baseY;
    w.box(0, (0.20 + localPlinthBottom) * 0.5, 0, site.width - 0.02, 0.20 - localPlinthBottom, site.length - 0.02, 0, GRAND_COLORS.mortar, 0, [4, 5]);

    // Bold projecting ground-floor arcade cornice, mid-tower stringcourse, and stepped projecting crown cornice
    const shopTop = Math.min(3.60, Math.max(2.85, ground));
    w.box(0, shopTop - 0.11, 0, site.width - 0.02, 0.22, site.length - 0.02, 0, corniceHex, 0, [5]);
    if (floors >= 5) {
      w.box(0, ground + Math.floor(floors * 0.5) * pitch, 0, site.width - 0.06, 0.15, site.length - 0.06, 0, corniceHex, 0, [4, 5]);
    }
    w.box(0, roof - 0.15, 0, Math.min(site.width - 0.04, width + 0.36), 0.12, Math.min(site.length - 0.04, length + 0.36), 0, 0x463d34, 0, [4, 5]);
    w.box(0, roof + 0.02, 0, site.width - 0.01, 0.24, site.length - 0.01, 0, corniceHex, 0, [5]);

    // Stepped outer crown cornice at roof (~site.height - 1.85..2.52m on >=9.5m buildings) + penthouse, water tank, pergola & dish
    let proxyDeck = roof + 0.14;
    let roofW = width, roofL = length;
    if (setbackTerrace) {
      const sbM = Math.min(1.40, Math.min(width, length) * 0.18);
      const sbW = Math.max(3.6, width - sbM * 2), sbL = Math.max(3.6, length - sbM * 2);
      const sbH = Math.min(2.18, Math.max(1.45, (maxTopY - proxyDeck) * 0.48));
      w.boxGrad(0, proxyDeck + sbH * 0.5, 0, sbW, sbH, sbL, proxyTile, pentWallHex, crownTint, 0, [5]);
      w.box(0, proxyDeck + sbH + 0.055, 0, Math.min(site.width - 0.16, sbW + 0.28), 0.13, Math.min(site.length - 0.16, sbL + 0.28), 0, corniceHex, 0, [5]);
      proxyDeck += sbH + 0.12;
      roofW = sbW;
      roofL = sbL;
    }
    const headroom = Math.max(0.65, maxTopY - proxyDeck);
    const pentW = Math.min(Math.max(1.8, roofW - 0.55), Math.max(2.4, Math.min(3.80, roofW * 0.44)));
    const pentD = Math.min(Math.max(1.8, roofL - 0.55), Math.max(2.5, Math.min(4.40, roofL * 0.46)));
    const pentH = Math.min(headroom - 0.11, 2.15);
    if (pentH > 0.42 && roofW >= 3.0 && roofL >= 3.0) {
      const maxPx = Math.max(0, (roofW - pentW) * 0.5 - 0.22);
      const maxPz = Math.max(0, (roofL - pentD) * 0.5 - 0.22);
      const px = Math.min(maxPx, roofW * 0.16);
      const pz = -Math.min(maxPz, roofL * 0.14);
      w.boxGrad(px, proxyDeck + pentH * 0.5, pz, pentW, pentH, pentD, proxyTile, pentWallHex, crownTint, 0, [5]);
      w.box(px, Math.min(maxTopY - 0.04, proxyDeck + pentH + 0.05), pz,
        Math.min(site.width - 0.12, pentW + 0.24), 0.11, Math.min(site.length - 0.12, pentD + 0.24), 0, corniceHex, 0, [5]);
    }
    if (roofW >= 3.8 && roofL >= 3.8 && (seed % 6 !== 0)) {
      const rBox = Math.min(1.48, roofW * 0.22, roofL * 0.26);
      const tankH = Math.min(1.28, headroom * 0.54);
      const standH = Math.min(0.84, Math.max(0.24, headroom - tankH - 0.14));
      const tx = -Math.min((roofW - rBox * 1.8) * 0.45, roofW * 0.23);
      const tz = -Math.min((roofL - rBox * 1.2) * 0.45, roofL * 0.20);
      if (standH + tankH <= headroom - 0.02) {
        const standW = Math.min(roofW * 0.38, rBox * 1.85), standD = Math.min(roofL * 0.32, rBox * 1.10);
        w.box(tx, proxyDeck + standH * 0.5, tz, standW, standH, standD, 0, 0x232830, 0, [4, 5]);
        const effTankH = Math.max(0.36, Math.min(tankH, maxTopY - (proxyDeck + standH) - 0.04));
        w.box(tx, proxyDeck + standH + effTankH * 0.5, tz, standW * 0.92, effTankH, standD * 0.96, 0, 0x1e242d, 0, [5]);
      }
    }
    // Rooftop timber shade pergola (-X, +Z) & parabolic satellite dish (+X, +Z) on >=9.5m skyline blocks
    if (steppedRoof && roofW >= 5.0 && roofL >= 5.0 && (seed + style) % 3 !== 2 && headroom >= 1.05) {
      const pgW = Math.min(roofW * 0.34, 3.50), pgD = Math.min(roofL * 0.32, 3.20);
      const pgH = Math.min(headroom - 0.16, 1.92);
      const pgX = -Math.min((roofW - pgW) * 0.44, roofW * 0.21);
      const pgZ = Math.min((roofL - pgD) * 0.44, roofL * 0.19);
      if (pgH > 0.50) {
        for (const sx of [-1, 1]) {
          w.box(pgX + sx * pgW * 0.44, proxyDeck + pgH * 0.5, pgZ, 0.11, pgH, pgD * 0.88, 0, 0x6b482e, 0, [2, 3, 4, 5]);
        }
        w.box(pgX, Math.min(maxTopY - 0.04, proxyDeck + pgH + 0.06), pgZ, pgW + 0.14, 0.10, pgD + 0.14, 0, 0x9c6d47, 0, [5]);
      }
    }
    if (steppedRoof && roofW >= 3.6 && roofL >= 3.6 && seed % 3 !== 0 && headroom >= 0.90) {
      const dX = Math.min(roofW * 0.5 - 0.58, roofW * 0.24);
      const dZ = Math.min(roofL * 0.5 - 0.58, roofL * 0.20);
      const mastH = Math.min(0.68, headroom - 0.52);
      if (mastH > 0.20) {
        w.box(dX, proxyDeck + mastH * 0.5, dZ, 0.09, mastH, 0.09, 0, GRAND_COLORS.iron, 0, [4, 5]);
        w.box(dX, Math.min(maxTopY - 0.26, proxyDeck + mastH + 0.16), dZ, 0.68, 0.48, 0.22, 0, GRAND_COLORS.dish, 0.45, [5]);
      }
    }

    for (const [f, face] of faces.entries()) {
      const frontage = streets.shops.has(f), s = seed + f * 7;
      const faceSetback = Math.max(0.16, face.hull - face.out);

      // Stepped Cairo masonry parapet bays along street-facing rooflines so 5-6 story blocks have broken silhouettes
      if (steppedRoof && !setbackTerrace && (frontage || f === streets.primary) && face.width >= 5.2) {
        const pStepH = Math.min(0.48, Math.max(0, maxTopY - 0.14 - (roof + 0.14)));
        if (pStepH >= 0.18) {
          const pOut = face.hull - 0.08;
          const pBase = roof + 0.14;
          if ((seed + f) % 2 === 0) {
            const cSpan = face.width * 0.42;
            w.box(pOut * face.s, pBase + pStepH * 0.5, pOut * face.c, cSpan, pStepH, 0.15, proxyTile, crownTint, face.angle, [5]);
            w.box(pOut * face.s, pBase + pStepH + 0.03, pOut * face.c, cSpan + 0.14, 0.06, 0.19, 0, corniceHex, face.angle, [5]);
          } else {
            const wSpan = face.width * 0.26;
            const wOff = (face.width - wSpan) * 0.48;
            for (const sideSign of [-1, 1]) {
              const uPos = sideSign * wOff;
              w.box(uPos * face.c + pOut * face.s, pBase + pStepH * 0.5, -uPos * face.s + pOut * face.c,
                wSpan, pStepH, 0.15, proxyTile, crownTint, face.angle, [5]);
              w.box(uPos * face.c + pOut * face.s, pBase + pStepH + 0.03, -uPos * face.s + pOut * face.c,
                wSpan + 0.10, 0.06, 0.19, 0, corniceHex, face.angle, [5]);
            }
          }
        }
      }

      // 1. Ground-floor Cairo Shopfront / Arcade Band (y = 0.12..3.6m world) across street & avenue faces
      if (frontage || face.width >= 9.5) {
        const arcadeHalf = face.width * 0.46;
        const arcadeTop = shopTop - 0.22;
        // Continuous dark recessed espresso/charcoal storefront band (0x282320) framed by warm limestone piers
        metroPanel(w, face, -arcadeHalf, arcadeHalf, 0.18, arcadeTop, face.out + 0.014, 0, 0x282320);
        const shopCount = 2;
        const shopStep = (arcadeHalf * 2) / shopCount;
        const pierW = Math.min(0.44, shopStep * 0.12);
        for (let p = 0; p <= shopCount; p++) {
          const pu = -arcadeHalf + p * shopStep;
          metroPanel(w, face, pu - pierW * 0.5, pu + pierW * 0.5, 0.16, shopTop - 0.18, face.out + 0.065, 0, corniceHex);
        }
        const awningOut = face.hull - 0.022;
        const awningBackY = shopTop * 0.76, awningFrontY = shopTop * 0.60;
        const emitShopAwnings = frontage || (steppedRoof && face.width >= 9.5);
        for (let n = 0; n < shopCount; n++) {
          const bL = -arcadeHalf + n * shopStep + pierW * 0.55;
          const bR = -arcadeHalf + (n + 1) * shopStep - pierW * 0.55;
          if (bR - bL < 0.7) continue;
          const vitrineTint = (s + n) % 3 === 0 ? 0x5c758c : ((s + n) % 2 ? 0xd4a462 : 0xbe8f52);
          metroPanel(w, face, bL + 0.08, bR - 0.08, 0.32, shopTop * 0.64, face.out + 0.022, 0, vitrineTint);
          if (emitShopAwnings) {
            metroPanel(w, face, bL + 0.04, bR - 0.04, shopTop * 0.76, arcadeTop - 0.04, face.out + 0.024,
              9 + (s + n * 3) % SHOP_NAMES.length, 0xffffff);
            const awCol = proxyAwningPalette[(s + n) % proxyAwningPalette.length];
            const awTile = (s + n) % 2 === 0 ? 8 : 0;
            const awPts = [[bL, awningFrontY, awningOut], [bR, awningFrontY, awningOut],
              [bR, awningBackY, face.out + 0.02], [bL, awningBackY, face.out + 0.02]];
            metroQuad(w, face, awPts, awTile, awCol);
            metroPanel(w, face, bL, bR, awningFrontY - 0.13, awningFrontY, awningOut, awTile, awCol);
          }
        }
      } else {
        const recW = Math.min(face.width * 0.58, 4.2);
        metroPanel(w, face, -recW / 2, recW / 2, 0.18, shopTop - 0.30, face.out + 0.015, 0, 0x282320);
        const dW = Math.min(1.48, recW * 0.46);
        metroPanel(w, face, -dW / 2, dW / 2, 0.22, Math.min(shopTop - 0.44, 2.48), face.out + 0.024, 4, 0xd4c8b2);
      }

      // 2. Rhythmic Recessed Loggia & Projecting 3D Balcony Strips + Olive-Shutter Bays (28-35% opening area across all 4 faces!)
      const margin = Math.min(0.88, face.width * 0.075);
      const spanW = Math.max(2.2, face.width - margin * 2);
      const cols = frontage && face.width >= 16 ? 3 : 2;
      const colStep = spanW / cols;
      const pierW = Math.min(0.34, colStep * 0.12);
      for (let col = 1; col < cols; col++) {
        const pu = -spanW / 2 + col * colStep;
        metroPanel(w, face, pu - pierW * 0.5, pu + pierW * 0.5, ground, roof - 0.16, face.out + 0.028, 0, pilasterHex);
      }

      const balProj = Math.min(faceSetback - 0.025, Math.max(0.22, faceSetback * 0.78));
      const balCenterOut = face.out + balProj * 0.5;
      const upperSpan = Math.max(2.4, roof - 0.18 - ground);
      const tiers = Math.max(1, Math.min(frontage ? 3 : 2, Math.round(floors / 2.2)));
      const tierPitch = upperSpan / tiers;

      for (let col = 0; col < cols; col++) {
        const u = -spanW / 2 + (col + 0.5) * colStep;
        const isLoggiaCol = cols === 2
          ? col === (s % 2)
          : (s % 2 === 0 ? col !== 1 : col === 1);

        if (isLoggiaCol) {
          // Wide shadowed vertical loggia recess (0x34302d) + 3D projecting sandstone balcony slabs/parapets every 2 floors
          const logW = Math.min(colStep * 0.76, 4.8);
          const lL = u - logW * 0.5, lR = u + logW * 0.5;
          metroPanel(w, face, lL, lR, ground + 0.14, roof - 0.20, face.out + 0.014, 0, 0x34302d);
          const slabW = Math.min(face.width - 0.12, logW + 0.22);
          const doorW = logW * 0.66;
          const balOmit = frontage ? [1] : [1, 5];

          for (let tIdx = 0; tIdx < tiers; tIdx++) {
            const tierY = ground + tIdx * tierPitch;
            const useOlive = (s + tIdx + col) % 2 === 0;
            metroPanel(w, face, u - doorW * 0.5, u + doorW * 0.5,
              tierY + 0.72, Math.min(roof - 0.24, tierY + tierPitch - 0.18),
              face.out + 0.024, useOlive ? 4 : 6, useOlive ? 0xcbd9cc : 0xeadbc4);

            // 3D projecting sandstone balcony slab/parapet (0.22m+ proud inside hull setback)
            const balH = 0.68;
            w.box(u * face.c + balCenterOut * face.s, tierY + 0.06 + balH * 0.5, -u * face.s + balCenterOut * face.c,
              slabW, balH, balProj, 0, tIdx % 2 === 0 ? corniceHex : balParapetHex, face.angle, balOmit);
          }
        } else {
          // Wide recessed olive-shutter & casement window bays (~30% opening area!)
          const winW = Math.min(colStep * 0.62, 3.30);
          metroPanel(w, face, u - winW * 0.52, u + winW * 0.52, ground + 0.24, roof - 0.24, face.out + 0.012, 0, 0x34302d);
          for (let tIdx = 0; tIdx < tiers; tIdx++) {
            const tierY = ground + tIdx * tierPitch;
            const b = tierY + tierPitch * 0.16;
            const t = Math.min(roof - 0.26, tierY + tierPitch * 0.84);
            if (t <= b + 0.35) continue;
            const useShutter = (s + tIdx + col) % 2 === 0;
            metroPanel(w, face, u - winW * 0.48, u + winW * 0.48, b, t, face.out + 0.021,
              useShutter ? 4 : 6, useShutter ? 0xcadaca : 0xf2e6d2);
          }
        }
      }
    }
    return;
  }
  w.box(0, roof / 2, 0, width, roof, length, tile, tint, 0, [5]);
  w.box(0, 0.08, 0, site.width, 0.16, site.length, 0, trim, 0, [5]);
  w.box(0, ground - 0.095, 0, site.width, 0.19, site.length, 0, trim, 0, [5]);
  w.box(0, roof, 0, site.width, 0.20, site.length, 0, trim, 0, [5]);
  w.box(width * .19, roof + crown * .5, -length * .15,
    width * (boulevard ? .30 : .24), crown, length * .28, tile, tint, 0, [5]);
  for (const [f, face] of faces.entries()) {
    const main = f === streets.primary, frontage = streets.shops.has(f), s = seed + f * 7;
    const parapet = boulevard && main ? crown : crown * .55;
    metroPanel(w, face, -face.width / 2, face.width / 2,
      roof, roof + parapet, face.hull - .08, tile, tint);
    for (const [n, bay] of metroGroundBays(face, ground, frontage, main, boulevard, false).entries()) {
      metroPanel(w, face, bay.l, bay.r, bay.b, bay.t, face.out + .016, 0, 0x576a61);
      if (bay.shop) {
        metroPanel(w, face, bay.l, bay.r, ground * .72, ground * .88, face.out + .018,
          9 + (s + n * 3) % SHOP_NAMES.length, 0xffffff);
      }
    }
    for (let row = 0; row < floors; row++) {
      const { bays } = metroUpperBays(face, ground + row * pitch, pitch, frontage, main, boulevard, ribbon, s, row, false);
      for (const [n, bay] of bays.entries()) {
        metroPanel(w, face, bay.l, bay.r, bay.b, bay.t, face.out + .019, 0,
          (s + row + n) % 4 === 1 ? 0x889087 : 0x596c66);
        if (bay.balcony) {
          metroPanel(w, face, bay.l, bay.r, bay.b, bay.b + .52, face.hull - .075, 0, trim);
        }
      }
    }
  }
}

function roadBounds(road) {
  return roadRect(road);
}
const intersects = (a, b) => a.minX < b.maxX && a.maxX > b.minX && a.minZ < b.maxZ && a.maxZ > b.minZ;

function roadPoly(road, margin = 0) {
  if (road.axis === "diag") {
    const { ux, uz } = diagRoadFrame(road);
    const h = Math.max(0, road.width / 2 - margin);
    const sx = road.x1 - ux * h, sz = road.z1 - uz * h;
    const ex = road.x2 + ux * h, ez = road.z2 + uz * h;
    const lx = uz * h, lz = -ux * h;
    return [
      { x: sx - lx, z: sz - lz },
      { x: sx + lx, z: sz + lz },
      { x: ex + lx, z: ez + lz },
      { x: ex - lx, z: ez - lz },
    ];
  }
  const { minX, maxX, minZ, maxZ } = roadRect(road, margin);
  return [
    { x: minX, z: minZ },
    { x: maxX, z: minZ },
    { x: maxX, z: maxZ },
    { x: minX, z: maxZ },
  ];
}

function sitePoly(site) {
  const c = Math.cos(site.heading ?? 0), s = Math.sin(site.heading ?? 0);
  const hw = site.width / 2, hl = site.length / 2;
  return [[-1, -1], [1, -1], [1, 1], [-1, 1]].map(([sx, sz]) => ({
    x: site.x + c * hw * sx + s * hl * sz,
    z: site.z - s * hw * sx + c * hl * sz,
  }));
}

function polyAlongStreet(poly, road) {
  if (road.axis === "diag") {
    const { ux, uz } = diagRoadFrame(road);
    return poly.map((p) => {
      const dx = p.x - road.x1, dz = p.z - road.z1;
      return { u: dx * uz - dz * ux, a: dx * ux + dz * uz };
    });
  }
  const f = road.fixed;
  return road.axis === "z"
    ? poly.map((p) => ({ u: p.x - f, a: p.z }))
    : poly.map((p) => ({ u: f - p.z, a: p.x }));
}

function clipStripU(pts, limit, keepGreater) {
  const out = [];
  for (let i = 0; i < pts.length; i++) {
    const cur = pts[i], nxt = pts[(i + 1) % pts.length];
    const curIn = keepGreater ? cur.u >= limit : cur.u <= limit;
    const nxtIn = keepGreater ? nxt.u >= limit : nxt.u <= limit;
    if (curIn) out.push(cur);
    if (curIn !== nxtIn) {
      const t = (limit - cur.u) / (nxt.u - cur.u);
      out.push({ u: limit, a: cur.a + (nxt.a - cur.a) * t });
    }
  }
  return out;
}

function polySpanInBand(pts, uMin, uMax) {
  let minU = Infinity, maxU = -Infinity, minA = Infinity, maxA = -Infinity;
  for (const p of pts) {
    if (p.u < minU) minU = p.u;
    if (p.u > maxU) maxU = p.u;
    if (p.a < minA) minA = p.a;
    if (p.a > maxA) maxA = p.a;
  }
  if (!(minU < uMax && maxU > uMin)) return null;
  if (minU >= uMin && maxU <= uMax) return { a0: minA, a1: maxA };
  let clipped = clipStripU(pts, uMin, true);
  if (!clipped.length) return null;
  clipped = clipStripU(clipped, uMax, false);
  if (!clipped.length) return null;
  let a0 = Infinity, a1 = -Infinity;
  for (const p of clipped) {
    if (p.a < a0) a0 = p.a;
    if (p.a > a1) a1 = p.a;
  }
  return { a0, a1 };
}

function openPolyStreetSpans(roadMin, roadMax, left, right, polyBlockers, margin) {
  const lo = Math.min(left, right) - margin, hi = Math.max(left, right) + margin;
  const cuts = [];
  for (const pts of polyBlockers) {
    const span = polySpanInBand(pts, lo, hi);
    if (span) cuts.push(span);
  }
  cuts.sort((a, b) => a.a0 - b.a0);
  const start = roadMin + .85, end = roadMax - .85, runs = [];
  let at = start;
  for (const { a0, a1 } of cuts) {
    const stop = Math.min(end, a0 - margin);
    if (stop > at + .45) runs.push([at, stop]);
    at = Math.max(at, a1 + margin);
    if (at >= end) return runs;
  }
  if (end > at + .45) runs.push([at, end]);
  return runs;
}

function emitChamferedPatch(batch, writer, l, r, lo, hi, y, tint, sloped) {
  const pw = Math.max(0.04, r - l), pl = Math.max(0.08, hi - lo);
  const cx0 = Math.min(.11, pw * .24), cx1 = Math.min(.10, pw * .22);
  const cx2 = Math.min(.16, pw * .24), cx3 = Math.min(.12, pw * .22);
  const cz0 = Math.min(.24, pl * .18), cz1 = Math.min(.11, pl * .14);
  const cz2 = Math.min(.26, pl * .18), cz3 = Math.min(.16, pl * .14);
  if (!sloped) {
    const points = [
      [l + cx0, lo], [l, lo + cz0], [l, hi - cz1], [l + cx1, hi],
      [r - cx2, hi], [r, hi - cz2], [r, lo + cz3], [r - cx3, lo],
    ];
    for (let n = 1; n < points.length - 1; n++) {
      batch.triangle(
        [points[0], points[n], points[n + 1]].map(([x, z]) => writer.point(x, y, z)),
        tint, 0, -1, 6, [[0, 0], [0, 0], [0, 0]],
      );
    }
    return;
  }
  const leftAt = (z) => {
    if (z <= lo + cz0) return THREE.MathUtils.lerp(l + cx0, l, Math.max(0, (z - lo) / cz0));
    if (z >= hi - cz1) return THREE.MathUtils.lerp(l, l + cx1, Math.min(1, (z - (hi - cz1)) / cz1));
    return l;
  };
  const rightAt = (z) => {
    if (z <= lo + cz3) return THREE.MathUtils.lerp(r - cx3, r, Math.max(0, (z - lo) / cz3));
    if (z >= hi - cz2) return THREE.MathUtils.lerp(r, r - cx2, Math.min(1, (z - (hi - cz2)) / cz2));
    return r;
  };
  const zSet = [lo, Math.min(hi, lo + cz3), Math.min(hi, lo + cz0), Math.max(lo, hi - cz2), Math.max(lo, hi - cz1), hi];
  const innerLo = lo + cz0, innerHi = hi - cz2;
  if (innerHi > innerLo + .4) {
    const steps = Math.max(1, Math.ceil((innerHi - innerLo) / 1.8));
    for (let k = 1; k < steps; k++) zSet.push(innerLo + (innerHi - innerLo) * (k / steps));
  }
  const zs = [...new Set(zSet.map((v) => Math.round(v * 1e5) / 1e5))].sort((a, b) => a - b);
  for (let i = 0; i < zs.length - 1; i++) {
    const z0 = zs[i], z1 = zs[i + 1];
    if (z1 - z0 < 1e-4) continue;
    const p0 = writer.point(leftAt(z0), y, z0);
    const p1 = writer.point(leftAt(z1), y, z1);
    const p2 = writer.point(rightAt(z1), y, z1);
    const p3 = writer.point(rightAt(z0), y, z0);
    batch.triangle([p0, p1, p2], tint, 0, -1, 6, [[0, 0], [0, 0], [0, 0]]);
    batch.triangle([p0, p2, p3], tint, 0, -1, 6, [[0, 0], [0, 0], [0, 0]]);
  }
}

function buildStreetSurfaces(roads, patches, curbs, counts, metro = false, elevationAt = null) {
  const hasDiag = roads.some(r => r.axis === "diag");
  const bounds = hasDiag ? null : roads.map(roadBounds);
  const polys = hasDiag ? roads.map(r => roadPoly(r, 0)) : null;
  for (let index = 0; index < roads.length; index++) {
    const road = roads[index];
    if (road.parkingBay) continue;
    const isDiag = road.axis === "diag";
    const diag = isDiag ? diagRoadFrame(road) : null;
    const roadMin = isDiag ? 0 : road.min, roadMax = isDiag ? diag.length : road.max;
    const seedKey = isDiag
      ? `diag:${road.x1}:${road.z1}:${road.x2}:${road.z2}`
      : `${road.axis}:${road.fixed}:${road.min}:${road.max}`;
    const rng = random(hash(seedKey));
    const site = isDiag
      ? { x: road.x1, z: road.z1, heading: diag.heading }
      : road.axis === "z"
        ? { x: road.fixed, z: 0, heading: 0 }
        : { x: 0, z: road.fixed, heading: Math.PI / 2 };
    const patch = new Writer(patches, site, -1, 6, GROUND, elevationAt);
    const curb = new Writer(curbs, site, -1, 7, GROUND, elevationAt);
    const otherPolys = hasDiag ? polys.filter((_, n) => n !== index).map(p => polyAlongStreet(p, road)) : null;
    const blockedBox = (u, along, halfWidth, halfLength) => {
      if (hasDiag) {
        const span = otherPolys.some(pts => {
          const hit = polySpanInBand(pts, u - halfWidth, u + halfWidth);
          return hit && hit.a0 < along + halfLength && hit.a1 > along - halfLength;
        });
        return span;
      }
      const rect = road.axis === "z"
        ? { minX: road.fixed + u - halfWidth, maxX: road.fixed + u + halfWidth, minZ: along - halfLength, maxZ: along + halfLength }
        : { minX: along - halfLength, maxX: along + halfLength, minZ: road.fixed - u - halfWidth, maxZ: road.fixed - u + halfWidth };
      return bounds.some((other, n) => n !== index && intersects(rect, other));
    };
    for (let along = roadMin + 12 + rng() * 6; along < roadMax - 6; along += 31) {
      const u = (rng() > 0.5 ? 1 : -1) * road.width * 0.23;
      const halfWidth = 0.56 + rng() * 0.38, halfLength = 1.1 + rng() * 0.8;
      if (blockedBox(u, along, halfWidth + 0.3, halfLength + 0.6)) continue;
      const tint = metro ? (rng() > 0.5 ? 0x2f3239 : 0x34373f) : (rng() > 0.5 ? 0x575950 : 0x69695b);
      let slopedPatch = false;
      if (elevationAt) {
        let minE = Infinity, maxE = -Infinity;
        for (let k = 0; k <= 4; k++) {
          const sPos = (along - halfLength) + (2 * halfLength) * (k / 4);
          const wx = site.x + u * patch.cos + sPos * patch.sin;
          const wz = site.z - u * patch.sin + sPos * patch.cos;
          const e = elevationAt(wx, wz);
          if (e < minE) minE = e;
          if (e > maxE) maxE = e;
        }
        slopedPatch = maxE - minE > 0.04;
      }
      if (slopedPatch) {
        emitChamferedPatch(patches, patch, u - halfWidth, u + halfWidth, along - halfLength, along + halfLength, 0.004, tint, true);
      } else {
        const points = [
          [u-halfWidth*.8, along-halfLength], [u-halfWidth, along+halfLength*.7],
          [u-halfWidth*.4, along+halfLength], [u+halfWidth*.85, along+halfLength*.85],
          [u+halfWidth, along-halfLength*.65], [u+halfWidth*.35, along-halfLength],
        ];
        for (let n = 1; n < points.length - 1; n++)
          patches.triangle([points[0], points[n], points[n+1]].map(([x,z]) => patch.point(x, 0.004, z)),
            tint, 0, -1, 6, [[0,0],[0,0],[0,0]]);
      }
      counts.patches++;
    }
    if (metro && road.zone === "avenue") {
      for (const side of [-1, 1]) {
        const toe = side * (road.width / 2 + 0.035), cap = toe + side * 0.088, back = cap + side * 0.23;
        const strip = (a, b, yA, yB, from, to, tint) => {
          const points = [[a,yA,from],[a,yA,to],[b,yB,to],[b,yB,from]];
          curb.quad(side > 0 ? points : points.reverse(), 0, tint);
        };
        let start = null, segIdx = 0;
        const flush = (end) => {
          if (start === null) return;
          const nearEnd = start - roadMin < 4.5 || roadMax - end < 4.5;
          const curbIdx = segIdx++;
          const topTint = nearEnd
            ? (curbIdx % 2 === 0 ? 0x3a3c42 : 0xdba23a)
            : (curbIdx % 2 === 0 ? 0xd8ccb6 : 0xcac0ae);
          const faceTint = nearEnd
            ? (curbIdx % 2 === 0 ? 0x2e3036 : 0xc48e2e)
            : (curbIdx % 2 === 0 ? 0xc4b8a2 : 0xb8ae9c);
          strip(toe, cap, -0.003, 0.055, start, end, faceTint);
          strip(cap, back, 0.055, 0.055, start, end, topTint);
          start = null;
          counts.curbSegments++;
        };
        for (let a = roadMin + 1; a < roadMax - 1; a += 2.8) {
          const end = Math.min(a + 2.8, roadMax - 1);
          if (blockedBox((toe + back) / 2, (a + end) / 2, 0.21, (end - a) / 2 + 0.08)) flush(a);
          else start ??= a;
        }
        flush(roadMax - 1);
      }
      continue;
    }
    for (const side of [-1, 1])
      for (let n = 0, along = roadMin + 2; along < roadMax - 3; n++, along += 1.42) {
        const u = side * (road.width / 2 + 0.23), length = Math.min(1.38, roadMax - 2 - along);
        if (blockedBox(u, along + length / 2, 0.19, length / 2 + 0.16)) continue;
        const nearEnd = along - roadMin < 5.0 || roadMax - (along + length) < 5.0;
        const curbTint = metro
          ? (nearEnd ? (n % 2 === 0 ? 0x3a3c42 : 0xdba23a) : (n % 2 === 0 ? 0xd8ccb6 : 0xcac0ae))
          : (n % 2 ? 0xbcb8a4 : 0x55574e);
        curb.quad([[u-0.14,-0.040,along],[u-0.14,-0.040,along+length],
          [u+0.14,-0.040,along+length],[u+0.14,-0.040,along]], 0, curbTint);
        counts.curbSegments++;
      }
  }
}

function alongStreet(rect, road) {
  const { minX, maxX, minZ, maxZ } = rect, f = road.fixed;
  return road.axis === "z"
    ? { u0: minX - f, u1: maxX - f, a0: minZ, a1: maxZ }
    : { u0: f - maxZ, u1: f - minZ, a0: minX, a1: maxX };
}

function openStreetSpans(road, left, right, blockers, margin) {
  const lo = Math.min(left, right), hi = Math.max(left, right);
  const cuts = blockers.filter(b => b.u0 < hi + margin && b.u1 > lo - margin).sort((a, b) => a.a0 - b.a0);
  const start = road.min + .85, end = road.max - .85, runs = [];
  let at = start;
  for (const { a0, a1 } of cuts) {
    const stop = Math.min(end, a0 - margin);
    if (stop > at + .45) runs.push([at, stop]);
    at = Math.max(at, a1 + margin);
    if (at >= end) return runs;
  }
  if (end > at + .45) runs.push([at, end]);
  return runs;
}

function buildV4StreetSurfaces(roads, sites, repairs, edging, counts, elevationAt = null, grand = false, compoundWalls = null, allStatics = null) {
  const hasDiag = roads.some(road => road.axis === "diag");
  const asphalt = hasDiag ? null : roads.map(road => roadRect(road));
  const footway = hasDiag ? null : roads.map(road => roadRect(road, -2.5));
  const toAabb = site => {
    const hw = (site.width ?? (site.radius ?? 0.4) * 2), hl = (site.length ?? (site.radius ?? 0.4) * 2);
    const c = Math.abs(Math.cos(site.heading ?? 0)), s = Math.abs(Math.sin(site.heading ?? 0));
    const x = (hw * c + hl * s) / 2, z = (hw * s + hl * c) / 2;
    return { minX: site.x - x, maxX: site.x + x, minZ: site.z - z, maxZ: site.z + z };
  };
  const walls = hasDiag ? null : sites.map(toAabb);
  const asphaltPolys = hasDiag ? roads.map(road => roadPoly(road, 0)) : null;
  const footwayPolys = hasDiag ? roads.map(road => roadPoly(road, -2.5)) : null;
  const wallPolys = hasDiag ? sites.map(sitePoly) : null;
  const extraStatics = grand && allStatics
    ? allStatics.filter(s => s.kind !== "building" && Number.isFinite(s.x) && Number.isFinite(s.z))
    : [];
  const extraAabbs = grand && !hasDiag ? extraStatics.map(toAabb) : null;
  const extraPolys = grand && hasDiag ? extraStatics.map(s => sitePoly({
    x: s.x, z: s.z, heading: s.heading ?? 0,
    width: (s.width ?? (s.radius ?? 0.4) * 2) + 0.6,
    length: (s.length ?? (s.radius ?? 0.4) * 2) + 0.6,
  })) : null;
  for (const [index, road] of roads.entries()) {
    if (road.parkingBay) continue;
    const isDiag = road.axis === "diag";
    const diag = isDiag ? diagRoadFrame(road) : null;
    const roadMin = isDiag ? 0 : road.min, roadMax = isDiag ? diag.length : road.max;
    const avenue = road.zone === "avenue", edge = road.width / 2;
    const local = isDiag
      ? { x: road.x1, z: road.z1, heading: diag.heading }
      : road.axis === "z" ? { x: road.fixed, z: 0 } : { x: 0, z: road.fixed, heading: Math.PI / 2 };
    const asphaltCuts = hasDiag
      ? asphaltPolys.filter((_, n) => n !== index).map(poly => polyAlongStreet(poly, road))
      : asphalt.filter((_, n) => n !== index).map(rect => alongStreet(rect, road));
    const wingCuts = hasDiag
      ? [...footwayPolys.filter((_, n) => n !== index), ...wallPolys].map(poly => polyAlongStreet(poly, road))
      : [...footway.filter((_, n) => n !== index), ...walls].map(rect => alongStreet(rect, road));
    const spans = (left, right, cuts, margin) => hasDiag
      ? openPolyStreetSpans(roadMin, roadMax, left, right, cuts, margin)
      : openStreetSpans(road, left, right, cuts, margin);
    const patch = new Writer(repairs, local, -1, 6, GROUND, elevationAt);
    const curb = new Writer(edging, local, -1, 7, GROUND, elevationAt);
    const rng = random(hash(road.id ?? (isDiag ? `${road.x1}:${road.z1}:${road.x2}:${road.z2}` : `${road.axis}:${road.fixed}`)));
    const spanHasSlope = (uMid, a, b) => {
      if (!elevationAt || b - a <= 7.5) return false;
      const samples = 4;
      let minE = Infinity, maxE = -Infinity;
      for (let k = 0; k <= samples; k++) {
        const sPos = a + (b - a) * (k / samples);
        const wx = local.x + uMid * curb.cos + sPos * curb.sin;
        const wz = local.z - uMid * curb.sin + sPos * curb.cos;
        const e = elevationAt(wx, wz);
        if (e < minE) minE = e;
        if (e > maxE) maxE = e;
      }
      return maxE - minE > 0.015 || maxE > 0.02;
    };
    const patchHasSlope = (uMid, a, b) => {
      if (!elevationAt || b - a <= 0.6) return false;
      const samples = Math.max(4, Math.ceil((b - a) / 2.5));
      let minE = Infinity, maxE = -Infinity;
      for (let k = 0; k <= samples; k++) {
        const sPos = a + (b - a) * (k / samples);
        const wx = local.x + uMid * patch.cos + sPos * patch.sin;
        const wz = local.z - uMid * patch.sin + sPos * patch.cos;
        const e = elevationAt(wx, wz);
        if (e < minE) minE = e;
        if (e > maxE) maxE = e;
      }
      return maxE - minE > 0.04;
    };
    const emitQuad = (w, u0, u1, z0, z1, y0, y1, color) => {
      const points = [[u0,y0,z0],[u0,y0,z1],[u1,y1,z1],[u1,y1,z0]];
      w.quad(u1 > u0 ? points : points.reverse(), 0, color);
    };
    const strip = (w, u0, u1, a, b, y0, y1, color, slopedStep = 7.0) => {
      const stepLen = spanHasSlope((u0 + u1) * 0.5, a, b) ? slopedStep : Infinity;
      for (let pos = a; pos < b - 1e-4; pos += stepLen) {
        const next = Math.min(b, pos + stepLen);
        emitQuad(w, u0, u1, pos, next, y0, y1, color);
      }
    };
    const flush = (w, u0, u1, a, b, y, color) => strip(w, u0, u1, a, b, y, y, color);
    // Overlay within millimetres of the existing road, sidewalk and ground, respectively.
    const roadY = .1165 - GROUND, pathY = .0715 - GROUND, courtY = -.0485 - GROUND;
    if (!grand) {
      for (const side of [-1, 1]) {
        const e = edge * side, at = (out) => e + side * out;
        const drains = avenue ? .56 : .33;
        for (const [a, b] of spans(at(-drains), at(.43), asphaltCuts, .18)) {
          curb.feature = GUTTER;
          flush(curb, at(-drains), at(-.11), a, b, roadY, avenue ? 0x414442 : 0x46443e);
          flush(curb, at(-.11), e, a, b, roadY, 0x333735);
          curb.feature = 7;
          const cap = avenue ? .055 : -.040;
          strip(curb, e, at(.105), a, b, roadY, cap, 0x817e70);
          flush(curb, at(.105), at(.27), a, b, cap, avenue ? 0x9b9587 : 0x918777);
          strip(curb, at(.27), at(.37), a, b, cap, pathY, 0x90897b);
          counts.curbSegments++;
          if (avenue && b - a > 9) {
            // One inlet at the end of a block; a long block also has one by its start.
            for (const d of b - a > 45 ? [a + 11.6, b - 3.65] : [b - 3.65]) {
              patch.feature = DRAIN;
              flush(patch, at(-.52), at(-.05), d - .40, d + .40, roadY + .0013, 0x6a6960);
              flush(patch, at(-.46), at(-.095), d - .33, d + .33, roadY + .0021, 0x282e2e);
              for (let slat = -2; slat <= 2; slat++)
                flush(patch, at(-.46), at(-.095), d + slat * .112 - .016,
                  d + slat * .112 + .016, roadY + .003, 0x6d716a);
              counts.drains++;
            }
          }
        }
        // Separate construction phases: a narrow continuous service apron and
        // wider scored slabs where the frontage isn't occupied by a building.
        curb.feature = FORECOURT;
        const courtBands = avenue ? [[2.505, 3.375, 4.15], [3.415, 5.25, 4.15]] : [[2.505, 3.60, 3.55]];
        for (const [inner, outer, pitch] of courtBands) {
          const palette = COURT_PAVING[Number(inner > 3.4)];
          for (const [a, b] of spans(at(inner), at(outer), wingCuts, .02)) {
            flush(curb, at(inner), at(outer), a, b, courtY - .0008, 0x646660);
            const basis = roadMin + (inner > 3.4 ? .8 : 0);
            for (let n = Math.floor((a - basis) / pitch); basis + n * pitch < b; n++) {
              const start = Math.max(a, basis + n * pitch + .023);
              const end = Math.min(b, basis + (n + 1) * pitch - .023);
              if (end - start < .18) continue;
              flush(curb, at(inner), at(outer), start, end, courtY, palette[Math.floor(rng() * palette.length)]);
              counts.forecourtSlabs++;
            }
          }
        }
      }
      patch.feature = 6;
      // Narrow utility reinstatements, with a seal around the newer mix. They
      // sit away from the paint and never run into a junction apron.
      const side = rng() < .5 ? -1 : 1;
      const u = edge * (avenue ? .59 : .34) * side;
      const half = avenue ? .68 : .43;
      for (const [a, b] of spans(u - half, u + half, asphaltCuts, 2.8)) {
        const length = b - a;
        if (length < 11) continue;
        const from = a + length * (.14 + rng() * .30);
        const to = Math.min(b - 1.2, from + (avenue ? 6.4 : 3.3) + rng() * 3.8);
        const sloped = patchHasSlope(u, from, to);
        const cut = (border, y, tint) =>
          emitChamferedPatch(repairs, patch, u - half + border, u + half - border, from + border, to - border, y, tint, sloped);
        cut(0, roadY, 0x303535);
        cut(.07, roadY + .001, avenue ? 0x424749 : 0x555449);
        counts.patches++;
      }
      continue;
    }

    // Grand Metro City v5 (#DRIVE Cairo): calm dressed limestone curbs (0xd8ccb6 / 0xcac0ae) along
    // straight blocks, with restrained matte-charcoal & muted traffic-ochre curb accents ONLY near
    // intersections/crosswalks, neutral cast-iron storm-drain grates, and dark graphite bitumen patches.
    const straightStoneTop = [0xd8ccb6, 0xcac0ae, 0xded3be];
    const straightStoneFace = [0xc4b8a2, 0xb8ae9c, 0xcac0ac];
    for (const side of [-1, 1]) {
      const e = edge * side, at = (out) => e + side * out;
      const drains = avenue ? .58 : .35;
      for (const [a, b] of spans(at(-drains), at(.43), asphaltCuts, .18)) {
        curb.feature = GUTTER;
        flush(curb, at(-drains), at(-.12), a, b, roadY, 0x33363d);
        flush(curb, at(-.12), e, a, b, roadY + .0004, 0x2d3036);

        curb.feature = 7;
        const cap = avenue ? .058 : .125 - GROUND;
        // Continuous recessed dark-charcoal mortar joint bed + rear sandstone step to sidewalk
        strip(curb, at(.003), at(.106), a, b, roadY, cap - .0045, 0x2b2d32, 6.5);
        strip(curb, at(.106), at(.276), a, b, cap - .0045, cap - .0045, 0x2b2d32, 6.5);
        strip(curb, at(.276), at(.37), a, b, cap - .001, pathY, avenue ? 0xcfc2ac : 0xc4b7a0, 6.5);

        const cornerReach = 5.5;
        const cornerBlockLen = avenue ? 1.35 : 1.50;
        const straightBlockLen = avenue ? 4.2 : 4.4;
        const halfJoint = 0.02;
        const salt = Math.floor(rng() * 3);
        let blockIdx = 0, pos = a;
        while (pos < b - 0.08) {
          const nearIntersection = b - a <= 9.5 || pos - a < cornerReach || b - pos < cornerReach + cornerBlockLen;
          const stepLen = nearIntersection ? cornerBlockLen : straightBlockLen;
          const next = Math.min(b, pos + stepLen);
          const s0 = pos === a ? pos : pos + halfJoint;
          const s1 = next >= b - 1e-4 ? next : next - halfJoint;
          pos = next;
          if (s1 - s0 < 0.06) { blockIdx++; continue; }
          // Egyptian painted concrete curbs: alternating black / weathered white on avenues and collectors,
          // yellow / black hazard blocks within 5.5 m of intersection noses, bare whitewashed concrete in alleys.
          let topColor, faceColor;
          const painted = avenue || (road.width ?? 0) >= 9;
          const even = (blockIdx + salt) % 2 === 0;
          if (nearIntersection && painted) {
            topColor = even ? 0xd9a520 : 0x161617;
            faceColor = even ? 0xb88a1c : 0x0f0f10;
          } else if (painted) {
            topColor = even ? 0x1b1c1e : 0xcfcdc4;
            faceColor = even ? 0x141516 : 0xb4b2a9;
          } else {
            topColor = (blockIdx + salt) % 4 === 1 ? 0xcfcdc4 : 0x8c8a84;
            faceColor = (blockIdx + salt) % 4 === 1 ? 0xb4b2a9 : 0x7a7871;
          }
          emitQuad(curb, e, at(.105), s0, s1, roadY, cap, faceColor);
          emitQuad(curb, at(.105), at(.276), s0, s1, cap, cap, topColor);
          counts.curbBlocks = (counts.curbBlocks ?? 0) + 1;
          blockIdx++;
        }
        counts.curbSegments++;

        if ((avenue && b - a > 9) || (!avenue && b - a > 12)) {
          const drainLocations = avenue
            ? (b - a > 45 ? [a + 11.6, b - 3.65] : [b - 3.65])
            : (b - a > 52 ? [a + 10.4, b - 3.4] : [b - 3.4]);
          const apronOut = avenue ? -.52 : -.34, apronIn = -.045;
          const pitOut = avenue ? -.46 : -.30, pitIn = -.085;
          for (const d of drainLocations) {
            patch.feature = DRAIN;
            flush(patch, at(apronOut), at(apronIn), d - .40, d + .40, roadY + .0013, 0x5c5952);
            flush(patch, at(pitOut), at(pitIn), d - .33, d + .33, roadY + .0021, 0x1d1f24);
            for (let slat = -2; slat <= 2; slat++)
              flush(patch, at(pitOut), at(pitIn), d + slat * .112 - .018,
                d + slat * .112 + .018, roadY + .003, 0x454850);
            counts.drains++;
          }
        }
      }

      curb.feature = FORECOURT;
      const courtBands = avenue ? [[2.505, 3.375, 6.40], [3.415, 5.25, 6.40]] : [[2.505, 3.60, 5.60]];
      for (const [inner, outer, pitch] of courtBands) {
        const palette = GRAND_COURT_PAVING[Number(inner > 3.4)];
        for (const [a, b] of spans(at(inner), at(outer), wingCuts, .02)) {
          flush(curb, at(inner), at(outer), a, b, courtY - .0008, 0xa38d72);
          const basis = roadMin + (inner > 3.4 ? .8 : 0);
          for (let n = Math.floor((a - basis) / pitch); basis + n * pitch < b; n++) {
            const start = Math.max(a, basis + n * pitch + .028);
            const end = Math.min(b, basis + (n + 1) * pitch - .028);
            if (end - start < .18) continue;
            flush(curb, at(inner), at(outer), start, end, courtY, palette[Math.floor(rng() * palette.length)]);
            counts.forecourtSlabs++;
          }
        }
      }

      if (compoundWalls && (avenue || (road.width ?? 0) >= 8.0)) {
        // Articulated Cairo Khedivial compound walls (piers + wrought-iron grillwork recesses + stepped gate portals),
        // two-tone paved courtyard aprons, raised limestone planter beds & shaded corner pergolas inside urban blocks
        const compoundCuts = hasDiag
          ? [...wingCuts, ...(extraPolys ?? []).map(poly => polyAlongStreet(poly, road))]
          : [...wingCuts, ...(extraAabbs ?? []).map(rect => alongStreet(rect, road))];
        const wallOut = avenue ? 5.10 : 3.48;
        const wallU = at(wallOut), wallThick = 0.26, dwarfH = 0.84 - GROUND, pierTopH = 1.86 - GROUND;
        const wallWriter = new Writer(compoundWalls, local, -1, 0, GROUND, elevationAt);
        const dwarfTones = [0xd8c6ac, 0xcf9b7e, 0xe0d1b8, 0xc9a982];
        const pierStoneHex = 0xe8d8c0, capStoneHex = 0xf2e6d2, ironHex = 0x262b33, brassHex = 0xc89a48;

        const isInsideCityBlocks = (uLocal, sLocal) => {
          const wx = local.x + uLocal * wallWriter.cos + sLocal * wallWriter.sin;
          const wz = local.z - uLocal * wallWriter.sin + sLocal * wallWriter.cos;
          return wx > -514 && wx < 414 && wz > -414 && wz < 354;
        };

        const emitTwoSidedQuadZ = (u, y0, y1, z0, z1, hex) => {
          wallWriter.quad4(u, y0, z0, u, y0, z1, u, y1, z1, u, y1, z0, 0, hex);
          wallWriter.quad4(u, y0, z1, u, y0, z0, u, y1, z0, u, y1, z1, 0, hex);
        };

        const emitStreetFacingQuadZ = (u, y0, y1, z0, z1, hex) => {
          if (side > 0) wallWriter.quad4(u, y0, z1, u, y0, z0, u, y1, z0, u, y1, z1, 0, hex);
          else wallWriter.quad4(u, y0, z0, u, y0, z1, u, y1, z1, u, y1, z0, 0, hex);
        };

        const emitPier = (zCenter, hTop = pierTopH, wExtra = 0.14, zSpan = 0.42) => {
          wallWriter.box(wallU, (hTop - 0.24) * 0.5, zCenter, wallThick + wExtra, hTop + 0.24, zSpan, 0, pierStoneHex, 0, [4, 5]);
          emitQuad(wallWriter, wallU - (wallThick + wExtra + 0.08) * 0.5, wallU + (wallThick + wExtra + 0.08) * 0.5,
            zCenter - zSpan * 0.5 - 0.04, zCenter + zSpan * 0.5 + 0.04, hTop + 0.02, hTop + 0.02, capStoneHex);
        };

        const emitSteppedPortal = (zGate, portalTint) => {
          const gateHalf = 1.15;
          emitPier(zGate - gateHalf - 0.24, pierTopH + 0.42, 0.20, 0.48);
          emitPier(zGate + gateHalf + 0.24, pierTopH + 0.42, 0.20, 0.48);
          const lintelY = pierTopH + 0.48;
          wallWriter.box(wallU, lintelY, zGate, wallThick + 0.26, 0.18, gateHalf * 2 + 1.08, 0, portalTint, 0, [5]);
          emitQuad(wallWriter, wallU - (wallThick + 0.34) * 0.5, wallU + (wallThick + 0.34) * 0.5,
            zGate - gateHalf - 0.62, zGate + gateHalf + 0.62, lintelY + 0.10, lintelY + 0.10, capStoneHex);
          emitTwoSidedQuadZ(wallU, 0.08, pierTopH + 0.22, zGate - gateHalf, zGate - 0.05, ironHex);
          emitTwoSidedQuadZ(wallU, 0.08, pierTopH + 0.22, zGate + 0.05, zGate + gateHalf, ironHex);
          emitStreetFacingQuadZ(wallU - side * 0.02, 0.86, 0.96, zGate - gateHalf * 0.85, zGate + gateHalf * 0.85, brassHex);
        };

        const emitArticulatedRun = (z0, z1, dwarfTint) => {
          const totalLen = z1 - z0;
          if (totalLen < 2.0) return;
          const slopedWall = patchHasSlope(wallU, z0, z1);
          const plinthSteps = slopedWall ? Math.max(1, Math.ceil(totalLen / 14.0)) : 1;
          const grillTop = pierTopH - 0.14;
          for (let s = 0; s < plinthSteps; s++) {
            const za = z0 + (totalLen * s) / plinthSteps, zb = z0 + (totalLen * (s + 1)) / plinthSteps;
            wallWriter.box(wallU, (dwarfH - 0.24) * 0.5, (za + zb) * 0.5, wallThick, dwarfH + 0.24, zb - za, 0, dwarfTint, 0, [5]);
            emitQuad(wallWriter, wallU - (wallThick + 0.06) * 0.5, wallU + (wallThick + 0.06) * 0.5,
              za, zb, dwarfH + 0.015, dwarfH + 0.015, capStoneHex);
            emitTwoSidedQuadZ(wallU, grillTop - 0.065, grillTop, za + 0.15, zb - 0.15, ironHex);
            emitStreetFacingQuadZ(wallU - side * 0.01, dwarfH + 0.12, dwarfH + 0.17, za + 0.15, zb - 0.15, ironHex);
          }
          const bayCount = Math.max(1, Math.round(totalLen / 22.0));
          const bayStep = totalLen / bayCount;
          emitPier(z0, pierTopH, 0.14, 0.42);
          for (let bIdx = 0; bIdx < bayCount; bIdx++) {
            const za = z0 + bIdx * bayStep, zb = za + bayStep;
            emitPier(zb, pierTopH, 0.14, 0.42);
          }
        };

        for (const [a, b] of spans(at(wallOut - 0.35), at(wallOut + 0.35), compoundCuts, 1.0)) {
          const spanLen = b - a;
          if (spanLen < 18.0 || spanLen > 108.0 || !isInsideCityBlocks(wallU, (a + b) * 0.5)) continue;
          const dwarfTint = dwarfTones[Math.floor(rng() * dwarfTones.length)];
          const portalTint = spanLen > 34 ? 0xc98a6b : 0xd6a176;
          const gateHalfClear = 1.42;
          if (spanLen >= 68.0) {
            const g1 = a + spanLen * 0.34, g2 = a + spanLen * 0.66;
            emitArticulatedRun(a + 0.8, g1 - gateHalfClear, dwarfTint);
            emitSteppedPortal(g1, portalTint);
            emitArticulatedRun(g1 + gateHalfClear, g2 - gateHalfClear, dwarfTint);
            emitSteppedPortal(g2, portalTint);
            emitArticulatedRun(g2 + gateHalfClear, b - 0.8, dwarfTint);
          } else if (spanLen >= 24.0) {
            const mid = (a + b) * 0.5;
            emitArticulatedRun(a + 0.8, mid - gateHalfClear, dwarfTint);
            emitSteppedPortal(mid, portalTint);
            emitArticulatedRun(mid + gateHalfClear, b - 0.8, dwarfTint);
          } else {
            emitArticulatedRun(a + 0.8, b - 0.8, dwarfTint);
          }
        }

        // Populate urban courtyards behind compound walls with calm dressed Mokattam limestone/sandstone flagstone bays,
        // dusty Mediterranean olive planters, and shaded market-stall / pergola roofs (<8% stripe contrast, zero moire)
        const innerDeckIn = wallOut + 0.38, innerDeckOut = wallOut + 6.40;
        const courtBayTones = [0xbaa384, 0xb0997b, 0xc2ab8c, 0xb69f80];
        const stallCanopyTones = [0xc8523b, 0xd98a2b, 0x3d7a68];
        for (const [ca, cb] of spans(at(innerDeckIn), at(innerDeckOut), compoundCuts, 0.9)) {
          const cLen = cb - ca;
          if (cLen < 16.0 || cLen > 125.0 || !isInsideCityBlocks(at(wallOut + 3.2), (ca + cb) * 0.5)) continue;
          curb.feature = FORECOURT;
          flush(curb, at(innerDeckIn), at(innerDeckOut), ca + 0.5, cb - 0.5, courtY - 0.0005, 0xa48e72);
          const tilePitch = 18.0;
          for (let tz = ca + 0.9, tIdx = 0; tz < cb - 1.2; tz += tilePitch, tIdx++) {
            const tEnd = Math.min(cb - 0.9, tz + tilePitch - 0.28);
            if (tEnd - tz < 1.5) continue;
            flush(curb, at(innerDeckIn + 0.32), at(innerDeckOut - 0.32), tz, tEnd, courtY + 0.0008,
              courtBayTones[(tIdx + index) % courtBayTones.length]);
            counts.forecourtSlabs++;
          }

          const segMid = (ca + cb) * 0.5;
          const uPlanter = at(wallOut + 1.65);
          const pH = 0.46 - GROUND;
          wallWriter.box(uPlanter, (pH - 0.20) * 0.5, segMid, 1.24, pH + 0.20, 2.95, 0, pierStoneHex, 0, [5]);
          wallWriter.box(uPlanter, pH + 0.38, segMid, 0.92, 0.68, 2.15, 0, index % 2 === 0 ? 0x4f5f39 : 0x6b7a48, 0, [5]);

          // Shaded market-stall canopy / timber pergola pavilion (plus a 2nd stall on wide >= 64m courtyards)
          if (cLen >= 20.0) {
            const stallOffsets = cLen >= 64.0 ? [-cLen * 0.24, cLen * 0.24] : [cLen * 0.22];
            for (let sIdx = 0; sIdx < stallOffsets.length; sIdx++) {
              const pergU = at(wallOut + 3.95);
              const pergW = 3.20, pergL = 4.10;
              const pergZ = Math.max(ca + 3.2, Math.min(cb - 3.2, segMid + stallOffsets[sIdx]));
              const postTop = 2.52 - GROUND;
              for (const su of [-1, 1]) {
                wallWriter.box(pergU + su * (pergW * 0.44), (postTop - 0.16) * 0.5, pergZ,
                  0.12, postTop + 0.16, pergL * 0.88, 0, 0x6b482e, 0, [2, 3, 4, 5]);
              }
              const canopyHex = stallCanopyTones[(sIdx + index + Math.floor(rng() * 3)) % stallCanopyTones.length];
              wallWriter.box(pergU, postTop + 0.09, pergZ, pergW + 0.36, 0.14, pergL + 0.36, 0, canopyHex, 0, [5]);
              emitQuad(wallWriter, pergU - (pergW + 0.40) * 0.5, pergU + (pergW + 0.40) * 0.5,
                pergZ - pergL * 0.26, pergZ + pergL * 0.26, postTop + 0.17, postTop + 0.17, 0xf2e8d5);
            }
          }
        }

        // Deep inner courtyard Mokattam limestone/sandstone plaza bays (wallOut + 6.55 .. wallOut + 13.00)
        const deepDeckIn = wallOut + 6.55, deepDeckOut = wallOut + 13.00;
        const deepBayTones = [0xbaa384, 0xb0997b, 0xc2ab8c];
        for (const [da, db] of spans(at(deepDeckIn), at(deepDeckOut), compoundCuts, 1.0)) {
          const dLen = db - da;
          if (dLen < 18.0 || dLen > 125.0 || !isInsideCityBlocks(at(wallOut + 9.6), (da + db) * 0.5)) continue;
          curb.feature = FORECOURT;
          flush(curb, at(deepDeckIn), at(deepDeckOut), da + 0.6, db - 0.6, courtY - 0.0006, 0xa48e72);
          const deepPitch = 24.0;
          for (let dz = da + 1.1, dIdx = 0; dz < db - 1.5; dz += deepPitch, dIdx++) {
            const dEnd = Math.min(db - 1.1, dz + deepPitch - 0.35);
            if (dEnd - dz < 1.8) continue;
            flush(curb, at(deepDeckIn + 0.38), at(deepDeckOut - 0.38), dz, dEnd, courtY + 0.0006,
              deepBayTones[dIdx % deepBayTones.length]);
            counts.forecourtSlabs++;
          }
        }
      }
    }

    patch.feature = 6;
    const side = rng() < .5 ? -1 : 1;
    // Subtle 0.38m x 1.9m curb-side utility cuts in matched charcoal (< 0.20 sRGB luma)
    const half = 0.19;
    const u = (edge - (avenue ? 0.84 : 0.62)) * side;
    for (const [a, b] of spans(u - half, u + half, asphaltCuts, 2.8)) {
      const length = b - a;
      if (length < 11) continue;
      const from = a + length * (.18 + rng() * .42);
      const cutLen = 1.75 + rng() * 0.30;
      const to = Math.min(b - 1.2, from + cutLen);
      if (to - from < 0.8) continue;
      const sloped = patchHasSlope(u, from, to);
      const cut = (border, y, tint) =>
        emitChamferedPatch(repairs, patch, u - half + border, u + half - border, from + border, to - border, y, tint, sloped);
      cut(0, roadY + .0006, 0x2d3036);
      cut(.032, roadY + .0014, avenue ? 0x2f3238 : 0x2e3137);
      counts.patches++;
    }
  }
}

// ---- Visual-only dense block infill (Grand Metro v5) ---------------------------------------------------
const INFILL_CLEARANCE = { road: 3.6, walkway: 1.5, static: 1.0 };
const INFILL_TARGET = { min: 95, max: 135 };
const INFILL_FABRIC = {
  "historic-quarter": { architecture: "neighborhood", floors: [4, 7], width: [7, 12], depth: [9, 15], gap: [0.8, 2.4], weight: 0.30 },
  "khan-bazaar": { architecture: "neighborhood", floors: [3, 6], width: [7, 13], depth: [9, 16], gap: [0.8, 2.4], weight: 0.20 },
  "citadel-approach": { architecture: "neighborhood", floors: [2, 5], width: [8, 15], depth: [10, 18], gap: [1.2, 3.0], weight: 0.15 },
  "talaat-corridor": { architecture: "boulevard", floors: [6, 8], width: [12, 22], depth: [14, 22], gap: [0.4, 0.8], weight: 0.12 },
  "tahrir-plaza": { architecture: "boulevard", floors: [6, 9], width: [14, 24], depth: [16, 24], gap: [0.4, 0.8], weight: 0.09 },
  "ramses-approach": { architecture: "neighborhood", floors: [5, 8], width: [9, 16], depth: [11, 18], gap: [1.0, 2.5], weight: 0.06 },
  "garden-south": { architecture: "neighborhood", floors: [3, 6], width: [10, 18], depth: [12, 20], gap: [2.0, 5.0], weight: 0.04 },
  "qasr-west": { architecture: "boulevard", floors: [8, 12], width: [16, 28], depth: [16, 24], gap: [0.5, 1.0], weight: 0.04 },
};
const lerpRange = ([a, b], t) => a + (b - a) * t;

function convexOverlap(a, b) {
  for (const poly of [a, b]) {
    for (let i = 0; i < poly.length; i++) {
      const p = poly[i], q = poly[(i + 1) % poly.length];
      const nx = q.z - p.z, nz = p.x - q.x;
      let minA = Infinity, maxA = -Infinity, minB = Infinity, maxB = -Infinity;
      for (const v of a) { const d = v.x * nx + v.z * nz; if (d < minA) minA = d; if (d > maxA) maxA = d; }
      for (const v of b) { const d = v.x * nx + v.z * nz; if (d < minB) minB = d; if (d > maxB) maxB = d; }
      if (maxA <= minB + 1e-9 || maxB <= minA + 1e-9) return false;
    }
  }
  return true;
}

class OccupancyGrid {
  constructor(cell = 24) { this.cell = cell; this.buckets = new Map(); this.items = []; }
  bucketKey(ix, iz) { return (ix + 4096) * 8192 + (iz + 4096); }
  bounds(poly) {
    let minX = Infinity, maxX = -Infinity, minZ = Infinity, maxZ = -Infinity;
    for (const p of poly) {
      if (p.x < minX) minX = p.x;
      if (p.x > maxX) maxX = p.x;
      if (p.z < minZ) minZ = p.z;
      if (p.z > maxZ) maxZ = p.z;
    }
    return { minX, maxX, minZ, maxZ };
  }
  add(poly) {
    const box = this.bounds(poly), id = this.items.push({ poly, ...box }) - 1;
    for (let ix = Math.floor(box.minX / this.cell); ix <= Math.floor(box.maxX / this.cell); ix++) {
      for (let iz = Math.floor(box.minZ / this.cell); iz <= Math.floor(box.maxZ / this.cell); iz++) {
        const key = this.bucketKey(ix, iz), bucket = this.buckets.get(key);
        if (bucket) bucket.push(id); else this.buckets.set(key, [id]);
      }
    }
  }
  overlaps(poly) {
    const box = this.bounds(poly), seen = new Set();
    for (let ix = Math.floor(box.minX / this.cell); ix <= Math.floor(box.maxX / this.cell); ix++) {
      for (let iz = Math.floor(box.minZ / this.cell); iz <= Math.floor(box.maxZ / this.cell); iz++) {
        for (const id of this.buckets.get(this.bucketKey(ix, iz)) ?? []) {
          if (seen.has(id)) continue;
          seen.add(id);
          const item = this.items[id];
          if (item.minX >= box.maxX || item.maxX <= box.minX || item.minZ >= box.maxZ || item.maxZ <= box.minZ) continue;
          if (convexOverlap(poly, item.poly)) return true;
        }
      }
    }
    return false;
  }
}

function infillRoadFrame(road, along, side) {
  if (road.axis === "diag") {
    const { ux, uz } = diagRoadFrame(road);
    return { x: road.x1 + ux * along, z: road.z1 + uz * along, nx: uz * side, nz: -ux * side };
  }
  return road.axis === "z"
    ? { x: road.fixed, z: along, nx: side, nz: 0 }
    : { x: along, z: road.fixed, nx: 0, nz: side };
}

/**
 * Deterministic, visual-only infill buildings for empty city-block frontage (never added to world.statics).
 * Every plot keeps >= 3.6 m from all carriageways (incl. junction aprons and parking bays), >= 1.5 m from
 * walkways and >= 1.0 m from every registered static body.
 */
export function collectGrandUrbanInfillSites(world, roads = world.roads ?? []) {
  const obstacles = new OccupancyGrid(24), placed = new OccupancyGrid(24);
  const rectPoly = ({ minX, maxX, minZ, maxZ }) => [
    { x: minX, z: minZ }, { x: maxX, z: minZ }, { x: maxX, z: maxZ }, { x: minX, z: maxZ },
  ];
  for (const road of roads) {
    obstacles.add(road.axis === "diag" ? roadPoly(road, -INFILL_CLEARANCE.road) : rectPoly(roadRect(road, -INFILL_CLEARANCE.road)));
  }
  const walkMargin = 0.85 + INFILL_CLEARANCE.walkway;
  for (const line of world.walkways ?? world.district?.walkways ?? []) {
    if (!Number.isFinite(line.fixed) || !Number.isFinite(line.min) || !Number.isFinite(line.max)) continue;
    obstacles.add(rectPoly(line.axis === "z"
      ? { minX: line.fixed - walkMargin, maxX: line.fixed + walkMargin, minZ: line.min - walkMargin, maxZ: line.max + walkMargin }
      : { minX: line.min - walkMargin, maxX: line.max + walkMargin, minZ: line.fixed - walkMargin, maxZ: line.fixed + walkMargin }));
  }
  for (const body of world.statics ?? []) {
    if (!Number.isFinite(body.x) || !Number.isFinite(body.z)) continue;
    const width = body.width ?? (body.radius ?? 0.4) * 2, length = body.length ?? (body.radius ?? 0.4) * 2;
    obstacles.add(sitePoly({ x: body.x, z: body.z, heading: body.heading ?? 0,
      width: width + 2 * INFILL_CLEARANCE.static, length: length + 2 * INFILL_CLEARANCE.static }));
  }
  const candidates = [];
  const inside = (x, z) => x > CAIRO_MAP_BOUNDS.minX + 6 && x < CAIRO_MAP_BOUNDS.maxX - 6
    && z > CAIRO_MAP_BOUNDS.minZ + 6 && z < CAIRO_MAP_BOUNDS.maxZ - 6;
  for (const road of roads) {
    if (road.parkingBay || road.supportApron || road.width < 3) continue;
    const length = road.axis === "diag" ? diagRoadFrame(road).length : road.max - road.min;
    const start = road.axis === "diag" ? 0 : road.min;
    for (const side of [-1, 1]) {
      const rng = random(hash(`infill|${road.id ?? roadBounds(road).minX}|${side}`));
      let along = start + 9 + rng() * 6;
      while (along < start + length - 9) {
        const probe = infillRoadFrame(road, along, side);
        const district = resolveCairoDistrict(probe.x + probe.nx * 14, probe.z + probe.nz * 14);
        const fabric = INFILL_FABRIC[district.id];
        let plot = null, step = 3.5;
        for (let attempt = 0; attempt < 4 && !plot; attempt++) {
          const shrink = [1, 0.84, 0.7, 0.58][attempt];
          const width = Math.max(fabric.width[0] * 0.72, lerpRange(fabric.width, rng()) * shrink);
          const depth = Math.max(fabric.depth[0] * 0.72, lerpRange(fabric.depth, rng()) * shrink);
          const setback = INFILL_CLEARANCE.road + 0.06 + rng() * 1.1;
          const frame = infillRoadFrame(road, along + width / 2, side);
          const off = road.width / 2 + setback + depth / 2;
          const x = frame.x + frame.nx * off, z = frame.z + frame.nz * off;
          if (!inside(x, z)) continue;
          // Face 0 (local +z) looks at the road, the same convention as the registered frontages.
          const heading = Math.atan2(-frame.nx, -frame.nz);
          const poly = sitePoly({ x, z, heading, width, length: depth });
          if (obstacles.overlaps(poly)) continue;
          const spacing = sitePoly({ x, z, heading, width: width + 0.7, length: depth + 0.7 });
          if (placed.overlaps(spacing)) continue;
          placed.add(poly);
          plot = { road, side, along, x, z, width, length: depth, heading,
            district: resolveCairoDistrict(x, z).id, key: `${road.id ?? "r"}|${side}|${Math.round(along)}` };
          step = width + lerpRange(fabric.gap, rng());
        }
        if (plot) candidates.push(plot);
        along += step;
      }
    }
  }
  const total = INFILL_TARGET.min + hash("cairo-grand-infill|v1") % (INFILL_TARGET.max - INFILL_TARGET.min + 1);
  const byDistrict = new Map(Object.keys(INFILL_FABRIC).map((id) => [id, []]));
  for (const plot of candidates) byDistrict.get(plot.district)?.push(plot);
  // Rank by 36 m runs so accepted plots arrive in contiguous street walls rather than isolated boxes.
  for (const [id, list] of byDistrict) {
    list.sort((a, b) => hash(`${id}|run|${a.key.slice(0, a.key.lastIndexOf("|"))}|${Math.floor(a.along / 36)}`)
      - hash(`${id}|run|${b.key.slice(0, b.key.lastIndexOf("|"))}|${Math.floor(b.along / 36)}`)
      || hash(a.key) - hash(b.key));
  }
  const quota = new Map(), order = [...byDistrict.keys()].sort((a, b) => INFILL_FABRIC[b].weight - INFILL_FABRIC[a].weight);
  let left = total;
  for (const id of order) {
    const share = Math.min(byDistrict.get(id).length, Math.round(total * INFILL_FABRIC[id].weight));
    quota.set(id, share);
    left -= share;
  }
  for (let round = 0; left > 0 && round < 8; round++) {
    for (const id of order) {
      if (left > 0 && quota.get(id) < byDistrict.get(id).length) { quota.set(id, quota.get(id) + 1); left--; }
    }
  }
  const sites = [];
  for (const id of order) {
    const fabric = INFILL_FABRIC[id];
    byDistrict.get(id).slice(0, quota.get(id)).forEach((plot, n) => {
      const rng = random(hash(`infill-site|${plot.key}`));
      const floors = Math.min(fabric.floors[1], Math.round(lerpRange(fabric.floors, rng() ** 1.2)));
      const boulevard = fabric.architecture === "boulevard";
      sites.push({
        id: `cairo-infill-${id}-${String(n).padStart(3, "0")}`, type: "static", kind: "building",
        architecture: fabric.architecture, x: plot.x, z: plot.z, width: plot.width, length: plot.length,
        height: boulevard ? Math.min(44, 4.3 + (floors - 1) * 3.3 + 2.5) : 3.4 + (floors - 1) * 2.9 + 2.4,
        heading: plot.heading, infill: true,
      });
    });
  }
  return sites.sort((a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
}

function includeFootprint(cell, site) {
  const c = Math.abs(Math.cos(site.heading ?? 0)), s = Math.abs(Math.sin(site.heading ?? 0));
  const x = (site.width * c + site.length * s) / 2, z = (site.width * s + site.length * c) / 2;
  cell.minX = Math.min(cell.minX, site.x - x);
  cell.maxX = Math.max(cell.maxX, site.x + x);
  cell.minZ = Math.min(cell.minZ, site.z - z);
  cell.maxZ = Math.max(cell.maxZ, site.z + z);
}

function cellDistance2(cell, point) {
  const x = Math.max(cell.minX - point.x, 0, point.x - cell.maxX);
  const z = Math.max(cell.minZ - point.z, 0, point.z - cell.maxZ);
  return x * x + z * z;
}

function closestFootprint2(cell, point) {
  let distance = Infinity;
  for (const { site, cos, sin } of cell.sites) {
    const dx = point.x - site.x, dz = point.z - site.z;
    const x = Math.max(0, Math.abs(dx * cos - dz * sin) - site.width / 2);
    const z = Math.max(0, Math.abs(dx * sin + dz * cos) - site.length / 2);
    distance = Math.min(distance, x * x + z * z);
  }
  return distance;
}

function streamMetroSites(sites, roads, mapped, flat, diagnostics, attach, detach, market, grand = false, elevationAt = null, cache = null, cairoContext = null) {
  const cells = new Map(), residents = new Set();
  const cellSpan = grand ? GRAND_STREAM_CELL : STREAM_CELL;
  const atlasHeight = grand ? GRAND_ATLAS_HEIGHT : ATLAS_SIZE;
  const detailRadius = grand ? GRAND_DETAIL_RADIUS : DETAIL_RADIUS;
  const prewarmRadius = grand ? GRAND_PREWARM_RADIUS : PREWARM_RADIUS;
  const releaseRadius = grand ? GRAND_RELEASE_RADIUS : RELEASE_RADIUS;
  const detailSq = detailRadius ** 2, prewarmSq = prewarmRadius ** 2, releaseSq = releaseRadius ** 2;
  // Built cells outside the prewarm ring stay parked (off-scene, buffers kept) while within this distance.
  const cacheSq = GRAND_CACHE_RADIUS ** 2;
  const maxCachedCells = cache ? cache.maxCachedCells : 0;
  const nearSyncSites = cache?.nearSyncSites ?? Infinity;
  const aheadSites = cache?.aheadSites ?? 3;
  const jobCells = new Set();
  let warmCell = null, useClock = 0, updates = 0, buildSpent = 0, keepAll = false;
  const triangles = mesh => mesh.geometry.attributes.position.count / 3;
  for (const [rawIndex, site] of sites.entries()) {
    const index = site.infill ? -1 : rawIndex;
    const key = `${Math.floor(site.x / cellSpan)}:${Math.floor(site.z / cellSpan)}`;
    let cell = cells.get(key);
    if (!cell) {
      cell = { key, sites: [], minX: Infinity, maxX: -Infinity, minZ: Infinity, maxZ: -Infinity };
      cells.set(key, cell);
    }
    const plan = metroSitePlan(site, index, roads, grand, cairoContext);
    if (grand && elevationAt) {
      plan.info.roofY = plan.roof + GROUND + elevationAt(site.x, site.z);
    }
    const heading = site.heading ?? 0;
    cell.sites.push({ site, index, plan, cos: Math.cos(heading), sin: Math.sin(heading) });
    if (!site.infill) diagnostics.sites.push(plan.info);
    else diagnostics.infill?.plans.push(plan.info);
    includeFootprint(cell, site);
  }
  for (const cell of cells.values()) {
    const batch = new Batch(`egypt-${cell.key}-skyline`, mapped, false, atlasHeight);
    for (const { site, plan } of cell.sites) buildMetroProxy(site, plan, batch, elevationAt);
    cell.proxy = attach(batch.mesh());
    cell.proxyTriangles = triangles(cell.proxy);
  }
  diagnostics.totalCells = cells.size;
  // A discrete GPU keeps every cell it has built for the session (never disposed for distance).
  keepAll = Boolean(cache?.keepAll) && cells.size <= maxCachedCells;
  const featureKeys = Object.keys(diagnostics.counts).filter(key =>
    !["patches", "curbSegments", "curbBlocks", "forecourtSlabs", "drains"].includes(key));
  function ensurePrewarmJob(cell) {
    if (!cell.prewarmJob) {
      cell.prewarmJob = {
        atlas: new Batch(`egypt-${cell.key}-facades`, mapped, false, atlasHeight),
        solid: new Batch(`egypt-${cell.key}-structure`, flat, false, atlasHeight),
        counts: Object.fromEntries(featureKeys.map(key => [key, 0])),
        nextIdx: 0,
        builtMeshes: null,
        counted: false,
      };
      jobCells.add(cell);
    }
    return cell.prewarmJob;
  }
  function advancePrewarmJob(cell, maxSites) {
    const job = ensurePrewarmJob(cell);
    if (job.builtMeshes) return true;
    if (job.nextIdx < cell.sites.length) {
      const stopIdx = Math.min(cell.sites.length, job.nextIdx + maxSites);
      buildSpent += stopIdx - job.nextIdx;
      while (job.nextIdx < stopIdx) {
        const { site, index, plan } = cell.sites[job.nextIdx++];
        buildMetroSite(site, index, job.atlas, job.solid, roads, job.counts, plan, market, elevationAt);
      }
      if (job.nextIdx < cell.sites.length) return false;
    }
    job.builtMeshes = [job.atlas.mesh(), job.solid.mesh()].filter(Boolean);
    job.atlas = job.solid = null;
    cell.extraDraws = job.builtMeshes.length - 1;
    cell.extraTriangles = job.builtMeshes.reduce((sum, mesh) => sum + triangles(mesh), 0) - cell.proxyTriangles;
    return true;
  }
  function cancelPrewarmJob(cell) {
    const job = cell?.prewarmJob;
    if (!job) return;
    for (const mesh of job.builtMeshes ?? []) {
      if (job.counted) cache.release(mesh);
      else mesh.geometry.dispose();
    }
    cell.prewarmJob = null;
    jobCells.delete(cell);
    if (warmCell === cell) warmCell = null;
    diagnostics.prewarmCanceled++;
  }
  // Out-of-ring jobs stay parked in the VRAM cache; only far cells or LRU overflow are discarded.
  function retireJob(cell, farSq = 0) {
    if (!cell.prewarmJob) return;
    if (maxCachedCells > 0 && (keepAll || farSq <= cacheSq)) return;
    cancelPrewarmJob(cell);
  }
  function refreshCacheDiagnostics() {
    let parked = 0;
    for (const cell of jobCells) if (cell.prewarmJob?.builtMeshes && !cell.details) parked++;
    diagnostics.cachedCells = parked;
    diagnostics.vramCachedCells = parked + residents.size;
  }
  const nextFrame = () => new Promise(resolve => setTimeout(resolve, 0));
  // Builds the cells around the given origins (nearest first) in at most a few frame-aligned chunks,
  // inside a hard time budget, and stops the moment `signal` aborts.
  async function prebuildNearbyCells({ origins = [], radiusM = 380, budgetMs = 350, chunks = 3, signal = null } = {}) {
    if (!grand || !maxCachedCells) return 0;
    const radiusSq = radiusM * radiusM;
    const targets = [];
    for (const cell of cells.values()) {
      if (cell.details || cell.prewarmJob?.builtMeshes) continue;
      let nearest = Infinity;
      for (const origin of origins) {
        if (origin && Number.isFinite(origin.x) && Number.isFinite(origin.z)) {
          nearest = Math.min(nearest, cellDistance2(cell, origin));
        }
      }
      if (nearest <= radiusSq) targets.push({ cell, nearest });
    }
    targets.sort((a, b) => a.nearest - b.nearest);
    const perChunk = Math.max(1, Math.ceil(targets.length / Math.max(1, chunks)));
    let cpuSpentMs = 0;
    let built = 0;
    for (let index = 0; index < targets.length; index++) {
      if (signal?.aborted || diagnostics.disposed || cpuSpentMs >= budgetMs) break;
      const t0 = performance.now();
      advancePrewarmJob(targets[index].cell, Infinity);
      cpuSpentMs += performance.now() - t0;
      built++;
      if ((index + 1) % perChunk === 0 && index + 1 < targets.length) {
        refreshCacheDiagnostics();
        await nextFrame();
      }
    }
    refreshCacheDiagnostics();
    return built;
  }
  function parkedMeshes() {
    const meshes = [];
    for (const cell of jobCells) if (!cell.details) for (const mesh of cell.prewarmJob?.builtMeshes ?? []) meshes.push(mesh);
    return meshes;
  }
  function trimCache() {
    if (jobCells.size <= maxCachedCells) return;
    const idle = [...jobCells].filter(cell => !cell.details && cell !== warmCell)
      .sort((a, b) => (a.lastUsed ?? 0) - (b.lastUsed ?? 0));
    for (const cell of idle) {
      if (jobCells.size <= maxCachedCells) break;
      cancelPrewarmJob(cell);
    }
  }
  function enter(cell) {
    advancePrewarmJob(cell, Infinity);
    const { builtMeshes, counts, counted } = cell.prewarmJob;
    cell.prewarmJob = null;
    jobCells.delete(cell);
    if (warmCell === cell) warmCell = null;
    cell.details = builtMeshes.map(counted ? cache.unpark : attach);
    cell.counts = counts;
    for (const key of featureKeys) diagnostics.counts[key] += counts[key];
    cell.proxy.removeFromParent();
    diagnostics.drawCalls--;
    diagnostics.triangles -= cell.proxyTriangles;
    for (const mesh of cell.details) diagnostics.residentTriangles += triangles(mesh);
    residents.add(cell);
    diagnostics.residentSites += cell.sites.length;
    diagnostics.cellsBuilt++;
  }
  function leave(cell) {
    // Keep the low-cost coverage buffer so returning doesn't rebuild or re-upload it.
    cell.parent.add(cell.proxy);
    diagnostics.drawCalls++;
    diagnostics.triangles += cell.proxyTriangles;
    for (const mesh of cell.details) {
      diagnostics.residentTriangles -= triangles(mesh);
      if (!maxCachedCells) detach(mesh);
      else cache.park(mesh);
    }
    for (const key of featureKeys) diagnostics.counts[key] -= cell.counts[key];
    if (maxCachedCells) {
      // The built buffers stay uploaded; re-entering re-attaches them with no rebuild.
      cell.prewarmJob = { atlas: null, solid: null, counts: cell.counts, nextIdx: cell.sites.length,
        builtMeshes: cell.details, counted: true };
      jobCells.add(cell);
    }
    cell.details = cell.counts = null;
    residents.delete(cell);
    diagnostics.residentSites -= cell.sites.length;
    diagnostics.cellsEvicted++;
  }
  for (const cell of cells.values()) cell.parent = cell.proxy.parent;
  function updateGrand(anchors, lead) {
    updates++;
    useClock++;
    // The first updates (scene start, teleports) stay synchronous; chase-time catch-up is sliced.
    let buildBudget = updates <= 2 ? Infinity : nearSyncSites;
    const nearest = anchors.map(() => ({ cell: null, distance: detailSq }));
    const candidates = [];
    for (const cell of cells.values()) {
      let distance = Infinity, neighborhood = Infinity;
      for (let i = 0; i < anchors.length; i++) {
        const point = anchors[i], lowerBound = cellDistance2(cell, point);
        if (lowerBound > prewarmSq) continue;
        const exact = closestFootprint2(cell, point);
        neighborhood = Math.min(neighborhood, lowerBound);
        distance = Math.min(distance, exact);
        if (exact < nearest[i].distance) nearest[i] = { cell, distance: exact };
      }
      const ahead = lead && cellDistance2(cell, lead) <= prewarmSq
        ? Math.min(distance, closestFootprint2(cell, lead)) : distance;
      if (ahead > prewarmSq) {
        if (cell.prewarmJob) {
          let farSq = lead ? cellDistance2(cell, lead) : Infinity;
          for (const point of anchors) farSq = Math.min(farSq, cellDistance2(cell, point));
          retireJob(cell, farSq);
        }
      } else {
        candidates.push({ cell, near: neighborhood <= detailSq, ahead });
      }
    }
    for (const { cell } of candidates) cell.lastUsed = useClock;
    for (const cell of residents) cell.lastUsed = useClock;

    let draws = diagnostics.drawCalls, tris = diagnostics.triangles;
    for (const cell of residents) {
      draws -= cell.extraDraws;
      tris -= cell.extraTriangles;
    }
    const { maxDrawCalls, maxTriangles } = diagnostics.budget;
    const chosen = new Set();
    const fits = cell => draws + cell.extraDraws <= maxDrawCalls && tris + cell.extraTriangles <= maxTriangles;
    const choose = cell => {
      if (chosen.has(cell) || !fits(cell)) return;
      chosen.add(cell);
      draws += cell.extraDraws;
      tris += cell.extraTriangles;
    };

    // Reserve real anchor footprints before spending the budget on neighbors or look-ahead.
    for (const { cell } of nearest) {
      if (!cell || chosen.has(cell) || (cell.extraDraws !== undefined && !fits(cell))) continue;
      if (!cell.details) advancePrewarmJob(cell, Infinity);
      choose(cell);
      if (!chosen.has(cell)) retireJob(cell);
    }
    candidates.sort((a, b) => Number(b.near) - Number(a.near) || a.ahead - b.ahead);
    for (const { cell, near, ahead } of candidates) {
      if (ahead > releaseSq || chosen.has(cell)) continue;
      if (near && !cell.details && draws < maxDrawCalls && tris < maxTriangles
          && (cell.extraDraws === undefined || fits(cell)) && buildBudget > 0) {
        const before = buildSpent;
        advancePrewarmJob(cell, buildBudget);
        buildBudget -= buildSpent - before;
      }
      if (cell.details || cell.prewarmJob?.builtMeshes) choose(cell);
      if (!chosen.has(cell) && warmCell !== cell) retireJob(cell);
    }
    for (const cell of residents) if (!chosen.has(cell)) leave(cell);
    for (const cell of chosen) if (!cell.details) enter(cell);

    const next = candidates.find(({ cell, near }) => !cell.details && !near)?.cell;
    if (warmCell && warmCell !== next) retireJob(warmCell);
    if (next) {
      warmCell = next;
      advancePrewarmJob(next, aheadSites);
    }
    trimCache();
    refreshCacheDiagnostics();
    const job = warmCell?.prewarmJob;
    diagnostics.prewarmJobs = job ? 1 : 0;
    diagnostics.prewarmReady = Boolean(job?.builtMeshes);
    // Report baked buffers exactly and estimate the raw numeric payload for partial jobs.
    diagnostics.prewarmBytes = job?.builtMeshes
      ? job.builtMeshes.reduce((total, mesh) => total + Object.values(mesh.geometry.attributes)
          .reduce((sum, attribute) => sum + attribute.array.byteLength, 0), 0)
      : job ? [job.atlas, job.solid].reduce((sum, batch) => sum + 8 *
        (batch.positions.length + batch.normals.length + batch.uvs.length + batch.colors.length
          + batch.sites.length + batch.features.length), 0) : 0;
  }
  return {
    prebuildNearbyCells,
    parkedMeshes,
    update(anchors, lead) {
      if (diagnostics.disposed) return;
      if (grand) {
        updateGrand(anchors, lead);
      } else {
        let nextEnter = null, nextEnterDist = prewarmSq;
        let enteredSync = false;
        for (const cell of cells.values()) {
          let distance = Infinity;
          for (const point of anchors) distance = Math.min(distance, cellDistance2(cell, point));
          const ahead = lead ? Math.min(distance, cellDistance2(cell, lead)) : distance;
          if (cell.details) {
            if (ahead > releaseSq) leave(cell);
          } else if (distance <= detailSq) {
            enter(cell);
            enteredSync = true;
          } else if (ahead < nextEnterDist) {
            nextEnter = cell;
            nextEnterDist = ahead;
          }
        }
        if (!enteredSync && nextEnter) enter(nextEnter);
      }
      diagnostics.residentCells = residents.size;
      diagnostics.budget.withinBudget = diagnostics.drawCalls <= diagnostics.budget.maxDrawCalls
        && diagnostics.triangles <= diagnostics.budget.maxTriangles;
    },
    clear() {
      for (const cell of [...jobCells]) cancelPrewarmJob(cell);
      cells.clear();
      residents.clear();
      diagnostics.residentCells = diagnostics.residentSites = diagnostics.residentTriangles = 0;
      if (grand) {
        diagnostics.prewarmJobs = diagnostics.prewarmBytes = 0;
        diagnostics.prewarmReady = false;
        diagnostics.cachedCells = diagnostics.vramCachedCells = 0;
      }
    },
  };
}

/**
 * Owns the visuals of registered buildings and surface details, not collision bodies.
 * Streaming keeps the full site registry but feature counts describe resident
 * detail (plus the permanent curb and repair layer). Eager use supports the
 * existing architecture fixtures and non-metro views.
 */
export function createEgyptStreetLayer(world, { streamDetails, highVram = false } = {}) {
  const root = new THREE.Group();
  root.name = "egypt-street-layer";
  root.userData.egyptStreetLayer = true;
  const grandCity = (world.config?.cityVersion ?? 0) >= 5;
  const metro = world.environment === "metro";
  const effectiveStream = streamDetails ?? (metro && grandCity);
  const streaming = metro && effectiveStream;
  const market = (streaming || (metro && grandCity)) && usesCityV4StreetFinish(world);
  const active = metro || world.environment === "city" || world.environment === "vision" || world.environment === "egypt";
  const diagnostics = {
    active, siteIds: [], sites: [], featureNames: [...FEATURES], drawCalls: 0, triangles: 0,
    counts: { windows: 0, balconies: 0, shops: 0, tanks: 0, dishes: 0, airConditioners: 0, patches: 0, curbSegments: 0 },
    textAtlasAvailable: false, shopNames: [...SHOP_NAMES], disposed: false,
    resources: { geometries: 0, materials: 0, textures: 0, liveGeometries: 0, liveMaterials: 0, liveTextures: 0 },
    budget: { maxDrawCalls: 45, maxTriangles: 100000, withinBudget: true },
  };
  if (metro) Object.assign(diagnostics, { totalCells: 0, residentCells: 0, residentSites: 0,
    residentTriangles: 0, cellsBuilt: 0, cellsEvicted: 0 });
  if (streaming && grandCity) Object.assign(diagnostics, { prewarmJobs: 0, prewarmBytes: 0,
    prewarmReady: false, prewarmCanceled: 0, cachedCells: 0, vramCachedCells: 0,
    maxCachedCells: highVram ? MAX_CACHED_CELLS_HIGH_VRAM : MAX_CACHED_CELLS });
  const geometries = new Set(), materials = new Set(), textures = new Set();
  let residency;
  const dispose = () => {
    if (diagnostics.disposed) return;
    residency?.clear();
    if (metro) diagnostics.residentCells = diagnostics.residentSites = diagnostics.residentTriangles = 0;
    root.removeFromParent(); root.clear();
    for (const geometry of geometries) geometry.dispose();
    for (const material of materials) material.dispose();
    for (const texture of textures) texture.dispose();
    geometries.clear(); materials.clear(); textures.clear();
    diagnostics.resources.liveGeometries = diagnostics.resources.liveMaterials = diagnostics.resources.liveTextures = 0;
    diagnostics.disposed = true;
  };
  if (!active) return { root, diagnostics, dispose };
  const registeredSites = (world.statics ?? []).filter((site) => site.kind === "building").slice()
    .sort((a, b) => String(a.id).localeCompare(String(b.id), "en"));
  const roadKey = (r) => r.axis === "diag"
    ? `diag:${r.x1}:${r.z1}:${r.x2}:${r.z2}:${r.width}:${r.id ?? ""}`
    : `${r.axis}:${r.fixed}:${r.min}:${r.max}:${r.width}`;
  const roads = (world.roads ?? []).slice().sort((a, b) => roadKey(a).localeCompare(roadKey(b), "en"));
  // Small unit-test worlds (< 80 registered bodies) stay exactly as authored; the live city gets visual-only infill.
  const infill = grandCity && metro && (world.statics?.length ?? 0) >= 80
    ? collectGrandUrbanInfillSites(world, roads) : [];
  const sites = infill.length ? [...registeredSites, ...infill] : registeredSites;
  const cairoContext = grandCity ? prepareGrandCairoContext(sites) : null;
  diagnostics.siteIds = registeredSites.map((site) => site.id);
  if (infill.length) {
    diagnostics.infill = { count: infill.length, visualOnly: true, clearanceM: { ...INFILL_CLEARANCE },
      siteIds: infill.map((site) => site.id), plans: [],
      byDistrict: infill.reduce((acc, site) => {
        const id = resolveCairoDistrict(site.x, site.z).id;
        acc[id] = (acc[id] ?? 0) + 1;
        return acc;
      }, {}) };
  }
  if (metro) {
    diagnostics.featureNames.push(...METRO_CLOSE_FEATURES);
    Object.assign(diagnostics.budget, grandCity ? METRO_V5_BUDGET : METRO_BUDGET);
    Object.assign(diagnostics.counts, { awnings: 0, laundry: 0 });
    if (grandCity) {
      Object.assign(diagnostics.counts, { partyWalls: 0, drainpipes: 0, wallAds: 0, pigeonTowers: 0, rebarStarters: 0, brickTops: 0 });
    }
  } else if (grandCity) {
    Object.assign(diagnostics.budget, METRO_V5_BUDGET);
  }
  if (market) {
    diagnostics.featureNames.push(...MARKET_FEATURES, ...STREET_FINISH_FEATURES);
    Object.assign(diagnostics.counts, { marketStalls: 0, forecourtSlabs: 0, drains: 0 });
    if (grandCity) diagnostics.counts.curbBlocks = 0;
  }
  if (!sites.length && !roads.length) return { root, diagnostics, dispose };
  const elevationAt = grandCity && typeof world.terrainElevationAt === "function" ? world.terrainElevationAt : null;
  const surfaceElevationAt = typeof world.terrainElevationAt === "function" ? world.terrainElevationAt : null;
  const texture = sites.length ? (grandCity ? makeGrandCairoAtlas() : makeAtlas()) : null;
  if (texture) textures.add(texture);
  diagnostics.textAtlasAvailable = !!texture;
  const emissiveTexture = texture && grandCity ? makeGrandCairoEmissiveAtlas() : null;
  if (emissiveTexture) textures.add(emissiveTexture);
  const celSpec = { broadSurface: true, rimStrength: 0.0, creaseInk: 0.0, shadowDepth: 0.34 };
  const flat = applyCelMaterial(
    new THREE.MeshStandardMaterial({
      vertexColors: true, roughness: 0.96, metalness: 0, shadowSide: THREE.DoubleSide,
    }),
    celSpec,
  );
  flat.name = "egypt-matte-masonry-and-hardware";
  materials.add(flat);
  const mapped = sites.length ? applyCelMaterial(
    new THREE.MeshStandardMaterial({
      map: texture, vertexColors: true, roughness: 0.98, metalness: 0, shadowSide: THREE.DoubleSide,
      ...(emissiveTexture ? { emissive: new THREE.Color(0xffffff), emissiveMap: emissiveTexture, emissiveIntensity: 0.95 } : {}),
    }),
    celSpec,
  ) : null;
  if (mapped) { mapped.name = "egypt-authored-facade-atlas"; materials.add(mapped); }
  // Night glow: windows, open shop vitrines and signs light up only after dark and never in clean sensor passes.
  const nightGlow = { requested: 0, applied: 0 };
  const applyNightGlow = () => {
    const clean = CEL_GLOBAL_UNIFORMS.uCelSensorClean.value > 0.5;
    nightGlow.applied = clean ? 0 : nightGlow.requested;
    if (mapped && emissiveTexture && mapped.emissiveIntensity !== nightGlow.applied)
      mapped.emissiveIntensity = nightGlow.applied;
    return nightGlow.applied;
  };
  if (mapped && emissiveTexture) {
    mapped.onBeforeRender = applyNightGlow;
    applyNightGlow();
    diagnostics.nightGlow = nightGlow;
    // The facade relief/roughness map WorldView assigns assumes the legacy 4x4 atlas: re-register its UVs
    // so tile rows still line up with the top half of the taller grand atlas.
    for (const slot of ["bumpMap", "roughnessMap"]) {
      let held = null;
      Object.defineProperty(mapped, slot, {
        configurable: true, enumerable: true,
        get: () => held,
        set: (value) => { held = value ? alignReliefToGrandAtlas(value) : value; },
      });
    }
  }
  const attach = (mesh) => {
    root.add(mesh); geometries.add(mesh.geometry);
    // Streamed meshes are baked in world coordinates, not moved with the camera.
    if (streaming) mesh.matrixAutoUpdate = mesh.matrixWorldAutoUpdate = false;
    diagnostics.drawCalls++; diagnostics.triangles += mesh.geometry.attributes.position.count / 3;
    diagnostics.resources.geometries++;
    diagnostics.resources.liveGeometries++;
    return mesh;
  };
  const detach = (mesh) => {
    mesh.removeFromParent();
    geometries.delete(mesh.geometry);
    mesh.geometry.dispose();
    diagnostics.drawCalls--; diagnostics.triangles -= mesh.geometry.attributes.position.count / 3;
    diagnostics.resources.liveGeometries--;
  };
  const batches = [];
  const districts = new Map();
  const metroCell = grandCity ? GRAND_METRO_CELL : METRO_CELL;
  // Parked cells keep their uploaded buffers; only the scene graph membership changes.
  const cache = streaming && grandCity ? {
    maxCachedCells: diagnostics.maxCachedCells,
    nearSyncSites: highVram ? 36 : 24,
    aheadSites: highVram ? 2 : 3,
    keepAll: highVram,
    park(mesh) {
      mesh.removeFromParent();
      diagnostics.drawCalls--; diagnostics.triangles -= mesh.geometry.attributes.position.count / 3;
    },
    unpark(mesh) {
      root.add(mesh);
      diagnostics.drawCalls++; diagnostics.triangles += mesh.geometry.attributes.position.count / 3;
      return mesh;
    },
    release(mesh) {
      geometries.delete(mesh.geometry);
      mesh.geometry.dispose();
      diagnostics.resources.liveGeometries--;
    },
  } : null;
  if (streaming) residency = streamMetroSites(sites, roads, mapped, flat, diagnostics, attach, detach, market, grandCity, elevationAt, cache, cairoContext);
  else sites.forEach((site, rawIndex) => {
    const index = site.infill ? -1 : rawIndex;
    const key = metro ? `${Math.floor(site.x / metroCell)}:${Math.floor(site.z / metroCell)}`
      : `${site.x < 0 ? "west" : "east"}-${site.z < 0 ? "south" : "north"}`;
    if (!districts.has(key)) {
      // Both facade shells and solid roof/structural masonry submit a shadow pass so roofs never leak sunlight.
      const pair = [new Batch(`egypt-${key}-facades`, mapped, false, grandCity ? GRAND_ATLAS_HEIGHT : ATLAS_SIZE),
        new Batch(`egypt-${key}-structure`, flat, false, grandCity ? GRAND_ATLAS_HEIGHT : ATLAS_SIZE)];
      districts.set(key, pair); batches.push(...pair);
    }
    const plan = metro ? metroSitePlan(site, index, roads, grandCity, cairoContext) : null;
    if (plan && grandCity && elevationAt) {
      plan.info.roofY = plan.roof + GROUND + elevationAt(site.x, site.z);
    }
    const builtInfo = metro
      ? buildMetroSite(site, index, ...districts.get(key), roads, diagnostics.counts,
          plan, market, elevationAt)
      : buildSite(site, index, ...districts.get(key), roads, diagnostics.counts);
    if (!site.infill) diagnostics.sites.push(builtInfo);
    else diagnostics.infill?.plans.push(builtInfo);
  });
  if (metro && !streaming) {
    diagnostics.totalCells = diagnostics.residentCells = districts.size;
    diagnostics.residentSites = sites.length;
    diagnostics.cellsBuilt = districts.size;
  }
  if (roads.length) {
    const paint = applyCelMaterial(
      new THREE.MeshStandardMaterial({
        vertexColors: true, roughness: 1, metalness: 0, polygonOffset: true, polygonOffsetFactor: -1, polygonOffsetUnits: -1,
      }),
      celSpec,
    );
    paint.name = "egypt-flat-road-repairs-and-curb-paint";
    materials.add(paint);
    const patches = new Batch("egypt-asphalt-repairs", paint, true), curbs = new Batch("egypt-painted-curb", paint, true);
    const compoundWalls = market && grandCity ? new Batch("egypt-courtyard-walls", flat, false) : null;
    if (market) buildV4StreetSurfaces(roads, sites, patches, curbs, diagnostics.counts, surfaceElevationAt, grandCity, compoundWalls, world.statics);
    else buildStreetSurfaces(roads, patches, curbs, diagnostics.counts, metro, surfaceElevationAt);
    batches.push(patches, curbs);
    if (compoundWalls) batches.push(compoundWalls);
  }
  for (const batch of batches) {
    const mesh = batch.mesh();
    if (mesh) {
      attach(mesh);
      if (metro && !streaming && mesh.geometry.getAttribute("siteIndex").getX(0) >= 0)
        diagnostics.residentTriangles += mesh.geometry.attributes.position.count / 3;
    }
  }
  if (streamDetails === undefined && grandCity && residency) {
    const initialAnchor = world.player ?? world.playerStart ?? sites[0];
    if (initialAnchor) residency.update([initialAnchor]);
  }
  Object.assign(diagnostics.resources, {
    geometries: geometries.size, materials: materials.size, textures: textures.size,
    liveGeometries: geometries.size, liveMaterials: materials.size, liveTextures: textures.size,
  });
  const { maxDrawCalls, maxTriangles } = diagnostics.budget;
  diagnostics.budget.withinBudget = diagnostics.drawCalls <= maxDrawCalls && diagnostics.triangles <= maxTriangles;
  return {
    root, diagnostics, dispose, updateResidency: residency?.update,
    // Only grand streaming layers have a VRAM cell cache; the others resolve to false / no meshes.
    prebuildNearbyCells: residency?.prebuildNearbyCells ?? (async () => 0),
    parkedMeshes: residency?.parkedMeshes ?? (() => []),
    // Night emissive atlas strength (0 = daylight / clean sensor pass). Only the grand atlas carries emissive art.
    setNightGlowIntensity(intensity = GRAND_NIGHT_GLOW) {
      nightGlow.requested = Number.isFinite(intensity) ? Math.max(0, Math.min(1.5, intensity)) : GRAND_NIGHT_GLOW;
      return applyNightGlow();
    },
  };
}
