import * as THREE from "three";
import { KING_LONG_MICROBUS_ID, playerVehicleDimensions } from "../core/vehicle-spec.js";
import { CEL_PALETTE, CEL_UI_TOKENS } from "./cel-art-direction.js";
import { createKingLongModel } from "./king-long-model.js";
import { createSuvModel } from "./suv-model.js";
import { prepareCrashNormals, refreshCrashNormals } from "./unified-traffic-model.js";

const finite = (n, fallback = 0) => Number.isFinite(n) ? n : fallback;
const clamp = (n, a, b) => Math.max(a, Math.min(b, n));
const vector = (p) => new THREE.Vector3(p.x, p.y, p.z);
const point = (p) => ({ x: p.x, y: p.y, z: p.z });
const copyPoint = (dst, src) => { dst.x = src.x; dst.y = src.y; dst.z = src.z; };
const EMPTY = Object.freeze({});
const PANEL_ORIGIN = [0, 0, 0];
const UP = new THREE.Vector3(0, 1, 0);
const _scratchVecA = new THREE.Vector3();
const _scratchVecB = new THREE.Vector3();
const _scratchLinkTop = new THREE.Vector3();
const _scratchLinkBottom = new THREE.Vector3();
const _scratchInvRoot = new THREE.Matrix4();
const lerpNum = (a, b, t) => t >= 1 ? b : t <= 0 ? a : a + (b - a) * t;

const noRaycast = () => {};

function createContactShadowTexture(textures) {
  const width = 64;
  const height = 128;
  const data = new Uint8Array(width * height * 4);
  const cornerR = 0.32;
  for (let y = 0; y < height; y++) {
    const v = ((y + 0.5) / height) * 2 - 1;
    for (let x = 0; x < width; x++) {
      const u = ((x + 0.5) / width) * 2 - 1;
      const qx = Math.max(0, Math.abs(u) - (0.64 - cornerR));
      const qy = Math.max(0, Math.abs(v) - (0.72 - cornerR));
      const dist = Math.hypot(qx, qy) - cornerR;
      const outer = 1 - clamp((dist + 0.26) / 0.56, 0, 1);
      const smooth = outer * outer * (3 - 2 * outer);
      const core = 0.72 + 0.28 * (1 - clamp(Math.hypot(u * 0.85, v * 0.78), 0, 1));
      const alpha = Math.round(clamp(smooth * core, 0, 1) * 255);
      const idx = (y * width + x) * 4;
      data[idx] = 255;
      data[idx + 1] = 255;
      data[idx + 2] = 255;
      data[idx + 3] = alpha;
    }
  }
  const texture = new THREE.DataTexture(data, width, height, THREE.RGBAFormat);
  texture.magFilter = THREE.LinearFilter;
  texture.minFilter = THREE.LinearFilter;
  texture.wrapS = THREE.ClampToEdgeWrapping;
  texture.wrapT = THREE.ClampToEdgeWrapping;
  texture.needsUpdate = true;
  textures.add(texture);
  return texture;
}

function createRoadPoolTexture(textures) {
  const size = 64;
  const data = new Uint8Array(size * size * 4);
  for (let y = 0; y < size; y++) {
    const v = ((y + 0.5) / size) * 2 - 1;
    for (let x = 0; x < size; x++) {
      const u = ((x + 0.5) / size) * 2 - 1;
      const falloff = Math.max(0, 1 - Math.hypot(u, v));
      const smooth = falloff * falloff * (3 - 2 * falloff);
      const alpha = Math.round(smooth * falloff * falloff * 46);
      const idx = (y * size + x) * 4;
      data[idx] = 255;
      data[idx + 1] = 255;
      data[idx + 2] = 255;
      data[idx + 3] = alpha;
    }
  }
  const texture = new THREE.DataTexture(data, size, size, THREE.RGBAFormat);
  texture.magFilter = THREE.LinearFilter;
  texture.minFilter = THREE.LinearFilter;
  texture.wrapS = THREE.ClampToEdgeWrapping;
  texture.wrapT = THREE.ClampToEdgeWrapping;
  texture.needsUpdate = true;
  textures.add(texture);
  return texture;
}

function createDualTailPoolTexture(textures) {
  const size = 64;
  const data = new Uint8Array(size * size * 4);
  for (let y = 0; y < size; y++) {
    const v = ((y + 0.5) / size) * 2 - 1;
    for (let x = 0; x < size; x++) {
      const u = ((x + 0.5) / size) * 2 - 1;
      // Twin outer-lamp wet reflections aligned with left & right rear tail lamps (zero center hotspot)
      const leftD = Math.hypot((u + 0.56) * 2.15, (v - 0.12) * 1.15);
      const rightD = Math.hypot((u - 0.56) * 2.15, (v - 0.12) * 1.15);
      const fL = Math.max(0, 1 - leftD);
      const fR = Math.max(0, 1 - rightD);
      const lobe = Math.max(fL * fL * (3 - 2 * fL), fR * fR * (3 - 2 * fR));
      const alpha = Math.round(lobe * lobe * 26);
      const idx = (y * size + x) * 4;
      data[idx] = 255;
      data[idx + 1] = 255;
      data[idx + 2] = 255;
      data[idx + 3] = alpha;
    }
  }
  const texture = new THREE.DataTexture(data, size, size, THREE.RGBAFormat);
  texture.magFilter = THREE.LinearFilter;
  texture.minFilter = THREE.LinearFilter;
  texture.wrapS = THREE.ClampToEdgeWrapping;
  texture.wrapT = THREE.ClampToEdgeWrapping;
  texture.needsUpdate = true;
  textures.add(texture);
  return texture;
}

function dashboardPainter(model) {
  if (typeof document === "undefined") return null;
  const canvas = document.createElement("canvas");
  canvas.width = 768; canvas.height = 256;
  const context = canvas.getContext?.("2d");
  if (!context) return null;
  const texture = new THREE.CanvasTexture(canvas);
  texture.colorSpace = THREE.SRGBColorSpace;
  model.resources.textures.add(texture);
  model.cockpit.displayMaterial.map = texture;
  model.cockpit.displayMaterial.color.setHex(0xffffff);
  model.cockpit.displayMaterial.needsUpdate = true;
  let previous;
  return (speed, gear, brake) => {
    const absSpeed = Math.round(Math.abs(speed));
    const digits = String(absSpeed).padStart(3, "0");
    const braking = brake > 0.03;
    const signature = `${digits}:${gear}:${braking}`;
    if (signature === previous) return;
    previous = signature;
    // #DRIVE retro-automotive high-contrast digital cockpit cluster
    context.fillStyle = CEL_UI_TOKENS.panelBg;
    context.fillRect(0, 0, canvas.width, canvas.height);
    context.fillStyle = CEL_UI_TOKENS.panelBgElevated;
    context.fillRect(14, 14, canvas.width - 28, canvas.height - 28);
    context.strokeStyle = CEL_UI_TOKENS.panelBorderCyan;
    context.lineWidth = 4;
    context.strokeRect(14, 14, canvas.width - 28, canvas.height - 28);

    // Segmented rally speed bar along top header
    const totalBars = 14;
    const litBars = Math.min(totalBars, Math.ceil((absSpeed / 140) * totalBars));
    for (let i = 0; i < totalBars; i++) {
      context.fillStyle = i < litBars
        ? (i >= 10 ? CEL_UI_TOKENS.panelBorderGold : CEL_UI_TOKENS.panelBorderCyan)
        : (CEL_UI_TOKENS.gaugeTrackBg ?? "#332f2a");
      context.fillRect(34 + i * 30, 28, 24, 12);
    }

    context.textAlign = "left";
    context.fillStyle = CEL_UI_TOKENS.textPrimary;
    context.font = "800 138px 'Segoe UI', Tahoma, Arial, sans-serif";
    context.fillText(digits, 34, 174);
    context.font = "700 30px 'Segoe UI', Tahoma, Arial, sans-serif";
    context.fillStyle = CEL_UI_TOKENS.panelBorderCyan;
    context.fillText("KM/H", 40, 220);

    // Divider slash accent
    context.fillStyle = CEL_UI_TOKENS.panelBorderCyan;
    context.fillRect(486, 30, 4, 196);

    // Gear badge & status pill
    context.fillStyle = CEL_UI_TOKENS.badgeBg ?? "#2e2a25";
    context.fillRect(516, 34, 214, 128);
    context.strokeStyle = CEL_UI_TOKENS.panelBorderGold;
    context.lineWidth = 3;
    context.strokeRect(516, 34, 214, 128);
    context.textAlign = "center";
    context.fillStyle = CEL_UI_TOKENS.panelBorderGold;
    context.font = "800 112px 'Segoe UI', Tahoma, Arial, sans-serif";
    context.fillText(String(gear), 623, 138);

    context.fillStyle = braking ? CEL_UI_TOKENS.panelBorderCoral : CEL_UI_TOKENS.panelBorderMint;
    context.fillRect(516, 176, 214, 48);
    context.fillStyle = CEL_UI_TOKENS.panelBg;
    context.font = "800 28px 'Segoe UI', Tahoma, Arial, sans-serif";
    context.fillText(braking ? "BRAKE" : "DRIVE", 623, 210);
    texture.needsUpdate = true;
  };
}

function resolvePartInput(parts, keys, coreAuthoritative) {
  if (!parts || typeof parts !== "object") return { active: false, level: 0, tag: null, raw: null };
  for (const key of keys) {
    const raw = parts[key];
    if (raw == null) continue;
    if (typeof raw === "number") {
      const level = clamp(finite(raw), 0, 1);
      return { active: coreAuthoritative || level > 0, level, tag: null, raw };
    }
    if (typeof raw === "string") {
      const tag = raw.toLowerCase();
      if (tag === "intact" || tag === "ok" || tag === "pristine")
        return { active: true, level: 0, tag: "intact", raw };
      if (tag === "detached" || tag === "missing" || tag === "torn")
        return { active: true, level: 0.95, tag: "detached", raw };
      if (tag === "shattered" || tag === "broken" || tag === "smashed")
        return { active: true, level: 0.75, tag: "shattered", raw };
      if (tag === "unlatched" || tag === "buckled" || tag === "popped" || tag === "open")
        return { active: true, level: 0.55, tag: "unlatched", raw };
      if (tag === "dangling" || tag === "folded")
        return { active: true, level: 0.52, tag: "dangling", raw };
      if (tag === "sagging")
        return { active: true, level: 0.52, tag: "sagging", raw };
      if (tag === "tilted" || tag === "askew" || tag === "loose" || tag === "bent" || tag === "crooked" || tag === "recessed")
        return { active: true, level: 0.5, tag: "loose", raw };
      if (tag === "cracked" || tag === "dimmed" || tag === "scratched")
        return { active: true, level: 0.48, tag: "cracked", raw };
      return { active: true, level: 0.25, tag, raw };
    }
    if (typeof raw === "object") {
      const numeric = Number.isFinite(raw.damage)
        ? clamp(raw.damage, 0, 1)
        : Number.isFinite(raw.integrity) ? clamp(1 - raw.integrity, 0, 1) : 0;
      const state = typeof raw.state === "string" ? raw.state.toLowerCase() : null;
      if (raw.detached || state === "detached") return { active: true, level: Math.max(0.95, numeric), tag: "detached", raw };
      if (raw.shattered || state === "shattered") return { active: true, level: Math.max(0.75, numeric), tag: "shattered", raw };
      if (raw.unlatched || state === "unlatched") return { active: true, level: Math.max(0.55, numeric), tag: "unlatched", raw };
      if (raw.dangling || state === "dangling") return { active: true, level: Math.max(0.52, numeric), tag: "dangling", raw };
      if (raw.tilted || state === "tilted") return { active: true, level: Math.max(0.5, numeric), tag: "tilted", raw };
      if (raw.sagging || state === "sagging") return { active: true, level: Math.max(0.52, numeric), tag: "sagging", raw };
      if (raw.claddingLoose || state === "loose") return { active: true, level: Math.max(0.5, numeric), tag: "loose", raw };
      if (raw.cracked || raw.glassCracked || state === "cracked")
        return { active: true, level: Math.max(0.48, numeric), tag: "cracked", raw };
      const touched = numeric > 0 || (state && state !== "intact");
      return { active: coreAuthoritative || touched, level: numeric, tag: state ?? "intact", raw };
    }
  }
  return { active: false, level: 0, tag: null, raw: null };
}

function resolveCrashStates(damage, sides) {
  const [front, rear, left, right] = sides;
  const parts = damage.parts;
  const coreAuthoritative = Boolean(
    parts && (finite(damage.brokenCount) > 0 || Array.isArray(damage.lastImpact?.brokenParts)),
  );
  const impactSide = damage.lastImpact?.side ?? null;
  const rawLat = finite(damage.lastImpact?.lateralOffsetM, finite(damage.lastImpact?.localX, 0));
  const frontLat = (impactSide === "front" || (!impactSide && front > 0)) ? clamp(rawLat / 0.65, -1, 1) : 0;
  const rearLat = (impactSide === "rear" || (!impactSide && rear > 0)) ? clamp(rawLat / 0.65, -1, 1) : 0;
  const pick = (...keys) => resolvePartInput(parts, keys, coreAuthoritative);

  const hoodIn = pick("hood");
  const hoodLvl = hoodIn.active ? hoodIn.level : front;
  const hood = hoodIn.tag === "detached" || (!hoodIn.active && hoodLvl >= 0.82)
    ? "detached"
    : hoodIn.tag === "unlatched" || hoodLvl >= 0.18 ? "unlatched" : "intact";

  const grilleIn = pick("grille", "frontGrille");
  const grilleLvl = grilleIn.active ? grilleIn.level : front;
  const grille = grilleIn.tag === "detached" || (!grilleIn.active && grilleLvl >= 0.85)
    ? "detached"
    : grilleIn.tag === "cracked" || grilleIn.tag === "shattered" || grilleLvl >= 0.2
      ? "broken" : "intact";

  const fPlateIn = pick("frontPlate", "licensePlate");
  const fBumperIn = pick("frontBumper");
  const fPlateLvl = fPlateIn.active ? fPlateIn.level : Math.max(front, fBumperIn.level);
  const frontPlate = fPlateIn.tag === "detached" || fBumperIn.tag === "detached" || grilleIn.tag === "detached" || fPlateLvl >= 0.8
    ? "detached"
    : fPlateIn.tag === "dangling" || fPlateIn.tag === "loose" || fPlateLvl >= 0.18 ? "dangling" : "intact";

  const hlLeftIn = pick("headlampLeft", "leftHeadlamp");
  const hlLeftLvl = hlLeftIn.active ? hlLeftIn.level : front * (1 - 0.55 * frontLat) + left * 0.32;
  const headlampLeft = hlLeftIn.tag === "shattered" || hlLeftIn.tag === "detached" || (!hlLeftIn.active && hlLeftLvl >= 0.52)
    ? "shattered"
    : hlLeftIn.tag === "cracked" || (!hlLeftIn.active && hlLeftLvl >= 0.34) ? "cracked" : "intact";

  const hlRightIn = pick("headlampRight", "rightHeadlamp");
  const hlRightLvl = hlRightIn.active ? hlRightIn.level : front * (1 + 0.55 * frontLat) + right * 0.32;
  const headlampRight = hlRightIn.tag === "shattered" || hlRightIn.tag === "detached" || (!hlRightIn.active && hlRightLvl >= 0.52)
    ? "shattered"
    : hlRightIn.tag === "cracked" || (!hlRightIn.active && hlRightLvl >= 0.34) ? "cracked" : "intact";

  const wsIn = pick("windshield");
  const wsLvl = wsIn.active ? wsIn.level : Math.max(front, Math.max(left, right) * 0.62);
  const windshield = wsIn.tag === "cracked" || wsIn.tag === "shattered" || (!wsIn.active && wsLvl >= 0.42)
    ? "cracked" : "intact";

  const mLeftIn = pick("mirrorLeft", "leftMirror");
  const mLeftLvl = mLeftIn.active ? mLeftIn.level : left;
  const mirrorLeft = mLeftIn.tag === "detached" || (!mLeftIn.active && mLeftLvl >= 0.72)
    ? "detached"
    : mLeftIn.tag === "dangling" || (!mLeftIn.active && mLeftLvl >= 0.22) ? "dangling" : "intact";

  const mRightIn = pick("mirrorRight", "rightMirror");
  const mRightLvl = mRightIn.active ? mRightIn.level : right;
  const mirrorRight = mRightIn.tag === "detached" || (!mRightIn.active && mRightLvl >= 0.72)
    ? "detached"
    : mRightIn.tag === "dangling" || (!mRightIn.active && mRightLvl >= 0.22) ? "dangling" : "intact";

  const cLeftIn = pick("claddingLeft", "leftDoorCladding", "leftCladding", "doorLeft");
  const cLeftLvl = Math.max(cLeftIn.level, left);
  const claddingLeft = cLeftIn.tag === "loose" || cLeftIn.raw?.claddingLoose || cLeftLvl >= 0.25 ? "loose" : "intact";

  const cRightIn = pick("claddingRight", "rightDoorCladding", "rightCladding", "doorRight");
  const cRightLvl = Math.max(cRightIn.level, right);
  const claddingRight = cRightIn.tag === "loose" || cRightIn.raw?.claddingLoose || cRightLvl >= 0.25 ? "loose" : "intact";

  const dLeftIn = pick("doorLeft", "leftDoor");
  const dLeftLvl = dLeftIn.active ? dLeftIn.level : left;
  const doorLeft = dLeftIn.tag === "ajar" || dLeftIn.raw?.ajar || (!dLeftIn.active && dLeftLvl >= 0.34)
    ? "ajar" : "intact";

  const dRightIn = pick("doorRight", "rightDoor");
  const dRightLvl = dRightIn.active ? dRightIn.level : right;
  const doorRight = dRightIn.tag === "ajar" || dRightIn.raw?.ajar || (!dRightIn.active && dRightLvl >= 0.34)
    ? "ajar" : "intact";

  const tlLeftIn = pick("tailLampLeft", "leftTailLamp");
  const tlLeftLvl = tlLeftIn.active ? tlLeftIn.level : rear * (1 - 0.55 * rearLat) + left * 0.28;
  const tailLampLeft = tlLeftIn.tag === "shattered" || tlLeftIn.tag === "detached" || (!tlLeftIn.active && tlLeftLvl >= 0.52)
    ? "shattered"
    : tlLeftIn.tag === "cracked" || (!tlLeftIn.active && tlLeftLvl >= 0.34) ? "cracked" : "intact";

  const tlRightIn = pick("tailLampRight", "rightTailLamp");
  const tlRightLvl = tlRightIn.active ? tlRightIn.level : rear * (1 + 0.55 * rearLat) + right * 0.28;
  const tailLampRight = tlRightIn.tag === "shattered" || tlRightIn.tag === "detached" || (!tlRightIn.active && tlRightLvl >= 0.52)
    ? "shattered"
    : tlRightIn.tag === "cracked" || (!tlRightIn.active && tlRightLvl >= 0.34) ? "cracked" : "intact";

  const spareIn = pick("spareCover", "rearSpareCover", "spareCarrier");
  const spareLvl = spareIn.active ? spareIn.level : rear;
  const spareCover = spareIn.tag === "detached" || (!spareIn.active && spareLvl >= 0.75)
    ? "detached"
    : spareIn.tag === "tilted" || spareIn.tag === "loose" || (!spareIn.active && spareLvl >= 0.25) ? "tilted" : "intact";

  const exhaustIn = pick("exhaust", "rearExhaust");
  const exhaustLvl = exhaustIn.active ? exhaustIn.level : rear;
  const exhaust = exhaustIn.tag === "detached" || (!exhaustIn.active && exhaustLvl >= 0.85)
    ? "detached"
    : exhaustIn.tag === "sagging" || (!exhaustIn.active && exhaustLvl >= 0.22)
      ? "sagging" : "intact";

  const rPlateIn = pick("rearPlate");
  const rBumperIn = pick("rearBumper");
  const rPlateLvl = rPlateIn.active ? rPlateIn.level : Math.max(rear, rBumperIn.level);
  const rearPlate = rPlateIn.tag === "detached" || rBumperIn.tag === "detached" || rPlateLvl >= 0.85
    ? "detached"
    : rPlateIn.tag === "dangling" || rPlateIn.tag === "loose" || rPlateLvl >= 0.22 ? "dangling" : "intact";

  const rwIn = pick("rearWindow", "rearHatch");
  const rwLvl = rwIn.active ? rwIn.level : rear;
  const rearWindow = rwIn.tag === "cracked" || rwIn.tag === "shattered" || rwIn.raw?.glassCracked || (!rwIn.active && rwLvl >= 0.42)
    ? "cracked" : "intact";

  const fBumperBodyLvl = fBumperIn.active ? fBumperIn.level : front;
  const frontBumper = fBumperIn.tag === "detached" || (!fBumperIn.active && fBumperBodyLvl >= 0.86)
    ? "detached"
    : fBumperIn.tag === "sagging" || fBumperIn.tag === "loose" || fBumperBodyLvl >= 0.26 ? "sagging" : "intact";

  const rBumperBodyLvl = rBumperIn.active ? rBumperIn.level : rear;
  const rearBumper = rBumperIn.tag === "detached" || (!rBumperIn.active && rBumperBodyLvl >= 0.88)
    ? "detached"
    : rBumperIn.tag === "sagging" || rBumperIn.tag === "loose" || rBumperBodyLvl >= 0.26 ? "sagging" : "intact";

  const states = {
    hood, grille, frontPlate, headlampLeft, headlampRight, windshield,
    mirrorLeft, mirrorRight, claddingLeft, claddingRight, doorLeft, doorRight,
    tailLampLeft, tailLampRight, spareCover, exhaust, rearPlate, rearWindow,
    frontBumper, rearBumper,
  };
  const levels = {
    hood: hoodLvl, grille: grilleLvl, frontPlate: fPlateLvl,
    headlampLeft: hlLeftLvl, headlampRight: hlRightLvl, windshield: wsLvl,
    mirrorLeft: mLeftLvl, mirrorRight: mRightLvl,
    claddingLeft: cLeftLvl, claddingRight: cRightLvl,
    doorLeft: dLeftLvl, doorRight: dRightLvl,
    tailLampLeft: tlLeftLvl, tailLampRight: tlRightLvl,
    spareCover: spareLvl, exhaust: exhaustLvl, rearPlate: rPlateLvl, rearWindow: rwLvl,
    frontBumper: fBumperBodyLvl, rearBumper: rBumperBodyLvl,
  };
  const brokenParts = Object.keys(states).filter((k) => states[k] !== "intact");
  const detachedParts = Object.keys(states).filter((k) => states[k] === "detached");
  const pristine = sides.every((s) => s === 0) && finite(damage.impactCount) === 0 && brokenParts.length === 0;
  return {
    pristine,
    frontLat,
    rearLat,
    states,
    levels,
    brokenParts,
    detachedParts,
    radiatorExposed: hood !== "intact",
    windshieldCracked: windshield !== "intact",
    rearWindowCracked: rearWindow !== "intact",
  };
}

const PRISTINE_STATES = Object.freeze({
  hood: "intact",
  grille: "intact",
  frontPlate: "intact",
  headlampLeft: "intact",
  headlampRight: "intact",
  windshield: "intact",
  mirrorLeft: "intact",
  mirrorRight: "intact",
  claddingLeft: "intact",
  claddingRight: "intact",
  doorLeft: "intact",
  doorRight: "intact",
  tailLampLeft: "intact",
  tailLampRight: "intact",
  spareCover: "intact",
  exhaust: "intact",
  rearPlate: "intact",
  rearWindow: "intact",
  frontBumper: "intact",
  rearBumper: "intact",
});
const PRISTINE_DAMAGE_SIG = `0:0:0:0:0.0000:0.0000:${Object.values(PRISTINE_STATES).join(",")}`;

function hasAnyNonIntactPart(parts) {
  if (!parts || typeof parts !== "object") return false;
  for (const key in parts) {
    const raw = parts[key];
    if (raw == null) continue;
    if (typeof raw === "number") {
      if (raw > 0) return true;
      continue;
    }
    if (typeof raw === "string") {
      if (raw !== "intact" && raw !== "ok" && raw !== "pristine") return true;
      continue;
    }
    if (typeof raw === "object") {
      if (
        (raw.damage ?? 0) > 0 ||
        (raw.state !== undefined && raw.state !== "intact") ||
        (raw.integrity !== undefined && raw.integrity < 1) ||
        raw.detached ||
        raw.shattered ||
        raw.unlatched ||
        raw.dangling ||
        raw.tilted ||
        raw.sagging ||
        raw.claddingLoose ||
        raw.ajar ||
        raw.cracked ||
        raw.glassCracked ||
        raw.leaking ||
        raw.unclippedLeft ||
        raw.unclippedRight
      ) {
        return true;
      }
    }
  }
  return false;
}

function preparePanel(panel, dimensions) {
  const { part, pristine, mobility, origin = PANEL_ORIGIN } = panel;
  const { geometry } = part;
  const isHood = part.name === "suv-hood";
  const bumper = part.name === "suv-front-bumper" ? 1 : part.name === "suv-rear-bumper" ? -1 : 0;
  const kernel = new Float64Array(pristine.length / 3 * 10);
  const xSlots = new Map();
  const xIndex = new Uint32Array(pristine.length / 3);
  let maxMobility = 1;
  for (let i = 0, j = 0; i < xIndex.length; i++, j += 10) {
    const x = pristine[i * 3] + origin[0], y = pristine[i * 3 + 1] + origin[1], z = pristine[i * 3 + 2] + origin[2];
    const m = mobility?.[i] ?? 1;
    maxMobility = Math.max(maxMobility, Math.abs(m));
    if (!xSlots.has(x)) xSlots.set(x, xSlots.size);
    xIndex[i] = xSlots.get(x);
    const front = (z - dimensions.lengthM / 2) / 0.4, rear = (z + dimensions.lengthM / 2) / 0.4;
    const left = (x + dimensions.widthM / 2) / 0.22, right = (x - dimensions.widthM / 2) / 0.22;
    const endY = (y - 0.65) / 0.38, sideY = (y - 0.78) / 0.38;
    const lateral = m * Math.exp(-(((z - 0.12) / 0.65) ** 2) * 1.6);
    kernel[j] = m * Math.exp(-front * front * 1.5 - endY * endY);
    kernel[j + 1] = m * Math.exp(-rear * rear * 1.5 - endY * endY);
    kernel[j + 2] = lateral * Math.exp(-left * left * 1.5 - sideY * sideY);
    kernel[j + 3] = lateral * Math.exp(-right * right * 1.5 - sideY * sideY);
    kernel[j + 4] = 0.9 + 0.1 * Math.cos(x * 23 + y * 17 + z * 11);
    kernel[j + 5] = 0.5 + 0.5 * Math.sin(x * 31 - y * 23 + z * 19);
    kernel[j + 6] = isHood ? m * Math.exp(-(((z - 1.45) / 0.28) ** 2)) * 0.092 : 0;
    kernel[j + 7] = isHood ? m * clamp((z - 0.88) / 1.16, 0, 1) * 0.075 : 0;
    kernel[j + 8] = bumper && Math.abs(x) >= 0.48 ? m * clamp((Math.abs(x) - 0.46) / 0.38, 0, 1) : 0;
    kernel[j + 9] = Math.sign(x);
  }
  const xs = Float64Array.from(xSlots.keys());
  const baseAcross = xs.map((x) => Math.exp(-((x / 0.7) ** 2) * 1.6));
  const biasedBase = xs.map((x) => 0.42 * Math.exp(-((x / 0.88) ** 2) * 1.15));
  geometry.computeBoundingBox();
  geometry.computeBoundingSphere();
  const pad = new THREE.Vector3(0.225, 0.1, 0.32).multiplyScalar(maxMobility);
  const restBox = geometry.boundingBox, restSphere = geometry.boundingSphere;
  const damageBox = restBox.clone().expandByVector(pad), damageSphere = restSphere.clone();
  damageSphere.radius += pad.length();
  for (const key of ["position", "normal", "color"]) geometry.attributes[key]?.setUsage(THREE.DynamicDrawUsage);
  return { ...panel, kernel, xIndex, xs, baseAcross, biasedBase, restBox, restSphere, damageBox, damageSphere,
    acrossFront: baseAcross.slice(), acrossRear: baseAcross.slice(),
    hoodAcross: isHood ? xs.map((x) => 0.72 + 0.28 * Math.cos(x * 2.1)) : null,
    hoodBiased: isHood ? new Float64Array(xs.length) : null,
    isHood, bumper, normalRest: prepareCrashNormals(geometry),
    restColors: geometry.attributes.color.array.slice() };
}

const significantInfluence = (n) => n < 1e-6 ? 0 : n;

export function createPlayerVehicle(_templateScene, initialActor = {}) {
  const microbus = initialActor.vehicleModel === KING_LONG_MICROBUS_ID;
  const scale = initialActor.giantScale;
  // An active Giant replay still builds one unscaled rig. WorldView applies its size.
  const modelBody = scale
    ? { length: initialActor.length / scale, width: initialActor.width / scale }
    : { ...initialActor };
  if (microbus) modelBody.vehicleModel = KING_LONG_MICROBUS_ID;
  if (!initialActor?.pearlClearcoat && modelBody.matteLabFinish === undefined) {
    modelBody.matteLabFinish = true;
  }
  const dimensions = playerVehicleDimensions(modelBody);
  const model = microbus ? createKingLongModel(modelBody) : createSuvModel(modelBody);
  const { root, chassis, kit } = model;
  const panels = model.bodyPanels.map((panel) => preparePanel(panel, dimensions));
  const drawDashboard = dashboardPainter(model);
  const poolTexture = createRoadPoolTexture(model.resources.textures);
  const contactShadowTexture = createContactShadowTexture(model.resources.textures);
  const lightPools = new THREE.Group();
  lightPools.name = "suv-road-light-pools";
  lightPools.position.y = 0.022;
  lightPools.renderOrder = 2;
  root.add(lightPools);

  const contactShadowMat = kit.ownMaterial(new THREE.MeshBasicMaterial({
    name: microbus ? "king-long-contact-shadow-mat" : "suv-contact-shadow-mat",
    map: contactShadowTexture,
    color: 0x181a1f,
    transparent: true,
    opacity: 0.18,
    depthWrite: false,
    toneMapped: false,
  }), true);
  const contactShadowPool = new THREE.Mesh(
    kit.ownGeometry(new THREE.PlaneGeometry(microbus ? 1.82 : 1.92, microbus ? 4.88 : 4.24)),
    contactShadowMat,
  );
  contactShadowPool.name = microbus ? "king-long-contact-pool" : "suv-contact-shadow-pool";
  contactShadowPool.position.set(0, -0.016, microbus ? 0.02 : -0.02);
  contactShadowPool.rotation.x = -Math.PI / 2;
  contactShadowPool.renderOrder = 1;
  contactShadowPool.castShadow = false;
  contactShadowPool.receiveShadow = false;
  contactShadowPool.raycast = noRaycast;
  lightPools.add(contactShadowPool);

  const headlampPoolGeo = kit.ownGeometry(new THREE.PlaneGeometry(3.35, 13.8));
  const makeHeadlampPool = (name, x) => {
    const mat = kit.ownMaterial(new THREE.MeshBasicMaterial({
      map: poolTexture,
      color: CEL_PALETTE.sunKeyColor,
      transparent: true,
      opacity: 0.08,
      blending: THREE.AdditiveBlending,
      depthWrite: false,
      toneMapped: false,
    }), true);
    const pool = new THREE.Mesh(headlampPoolGeo, mat);
    pool.name = name;
    pool.position.set(x, 0, microbus ? dimensions.lengthM / 2 + 5.9 : 8.1);
    pool.rotation.x = -Math.PI / 2;
    pool.renderOrder = 2;
    pool.castShadow = false;
    pool.receiveShadow = false;
    lightPools.add(pool);
    return { mesh: pool, material: mat };
  };
  const poolWidth = microbus ? 0.58 : 0.68;
  const leftHeadlampPool = makeHeadlampPool("suv-headlamp-pool-left", -poolWidth);
  const rightHeadlampPool = makeHeadlampPool("suv-headlamp-pool-right", poolWidth);
  const tailPoolTexture = createDualTailPoolTexture(model.resources.textures);
  const tailPoolMat = kit.ownMaterial(new THREE.MeshBasicMaterial({
    map: tailPoolTexture,
    color: 0xff2a20,
    transparent: true,
    opacity: 0,
    blending: THREE.AdditiveBlending,
    depthWrite: false,
    toneMapped: false,
  }), true);
  const tailPool = new THREE.Mesh(
    kit.ownGeometry(new THREE.PlaneGeometry(2.5, 2.7)),
    tailPoolMat,
  );
  tailPool.name = "suv-tail-pool";
  tailPool.position.set(0, 0, microbus ? -dimensions.lengthM / 2 - 0.92 : -2.85);
  tailPool.rotation.x = -Math.PI / 2;
  tailPool.renderOrder = 2;
  tailPool.castShadow = false;
  tailPool.receiveShadow = false;
  tailPool.visible = false;
  lightPools.add(tailPool);

  // The SUV has twin tailpipes; the microbus has one offset underfloor exit.
  const nitroFlames = new THREE.Group();
  nitroFlames.name = "player-nitro-flames";
  nitroFlames.position.set(...(model.exhaust ?? [0, 0.34, -2.075]));
  nitroFlames.visible = false;
  nitroFlames.renderOrder = 5;
  chassis.add(nitroFlames);

  const makeJetConeGeo = (radius, length, zOffset = 0, radialSegs = 10) => {
    const g = new THREE.ConeGeometry(radius, length, radialSegs, 1, true);
    g.translate(0, length * 0.5, 0);
    g.rotateX(-Math.PI / 2);
    if (zOffset !== 0) g.translate(0, 0, zOffset);
    return kit.ownGeometry(g);
  };
  const nitroCoreGeo = makeJetConeGeo(0.038, 0.62, 0, 10);
  const nitroGoldCoreGeo = makeJetConeGeo(0.050, 0.42, -0.05, 8);
  const nitroMidGeo = makeJetConeGeo(0.064, 1.02, 0, 10);
  const nitroDiamondGeo = makeJetConeGeo(0.054, 0.30, -0.20, 8);
  const nitroOuterGeo = makeJetConeGeo(0.090, 1.34, 0, 10);

  const makeAdditiveJetMat = (name, color, opacity) =>
    kit.ownMaterial(new THREE.MeshBasicMaterial({
      name,
      color,
      transparent: true,
      opacity,
      blending: THREE.AdditiveBlending,
      depthWrite: false,
      side: THREE.DoubleSide,
      toneMapped: false,
      fog: false,
    }), true);

  const nitroCoreMat = makeAdditiveJetMat("nitro-mach-core-mat", 0xfff6dd, 0.96);
  const nitroGoldCoreMat = makeAdditiveJetMat("nitro-gold-core-mat", 0xffe28a, 0.88);
  const nitroMidMat = makeAdditiveJetMat("nitro-amber-jet-mat", 0xff9e2c, 0.82);
  const nitroDiamondMat = makeAdditiveJetMat("nitro-amber-diamond-mat", 0xffc857, 0.74);
  const nitroOuterMat = makeAdditiveJetMat("nitro-outer-amber-mat", 0xff8420, 0.52);

  const makeExhaustPlume = (label, x) => {
    const plume = new THREE.Group();
    plume.name = `nitro-plume-${label}`;
    plume.position.set(x, 0, 0);
    const layers = [
      ["core", nitroCoreGeo, nitroCoreMat],
      ["gold-core", nitroGoldCoreGeo, nitroGoldCoreMat],
      ["mid", nitroMidGeo, nitroMidMat],
      ["diamond", nitroDiamondGeo, nitroDiamondMat],
      ["outer", nitroOuterGeo, nitroOuterMat],
    ];
    for (const [partLabel, geo, mat] of layers) {
      const m = new THREE.Mesh(geo, mat);
      m.name = `nitro-${label}-${partLabel}`;
      m.castShadow = false;
      m.receiveShadow = false;
      m.frustumCulled = false;
      m.renderOrder = 5;
      plume.add(m);
    }
    nitroFlames.add(plume);
    return plume;
  };
  const nitroPlumeLeft = makeExhaustPlume(microbus ? "single" : "left", microbus ? 0 : -0.52);
  const nitroPlumeRight = microbus ? null : makeExhaustPlume("right", 0.52);

  const nitroGroundPoolMat = kit.ownMaterial(new THREE.MeshBasicMaterial({
    name: "nitro-ground-pool-mat",
    map: poolTexture,
    color: CEL_PALETTE.nitroFlameCyan,
    transparent: true,
    opacity: 0.38,
    blending: THREE.AdditiveBlending,
    depthWrite: false,
    toneMapped: false,
    fog: false,
  }), true);
  const nitroGroundPool = new THREE.Mesh(
    kit.ownGeometry(new THREE.PlaneGeometry(1.95, 2.85)),
    nitroGroundPoolMat,
  );
  nitroGroundPool.name = "nitro-ground-pool";
  nitroGroundPool.position.set(0, microbus ? 0.025 - model.exhaust[1] : -0.315, -1.15);
  nitroGroundPool.rotation.x = -Math.PI / 2;
  nitroGroundPool.castShadow = false;
  nitroGroundPool.receiveShadow = false;
  nitroGroundPool.frustumCulled = false;
  nitroGroundPool.renderOrder = 4;
  nitroFlames.add(nitroGroundPool);
  let nitroAnimStep = 0;

  const beams = new THREE.Group();
  beams.name = "vehicle-sensor-rays";
  beams.visible = false;
  root.add(beams);
  for (const record of model.sensors.ranges) {
    const geometry = kit.ownGeometry(
      new THREE.BufferGeometry().setFromPoints([new THREE.Vector3(), new THREE.Vector3()]),
    );
    const material = kit.ownMaterial(
      new THREE.LineBasicMaterial({
        color: CEL_PALETTE.routeRibbonMint, transparent: true, opacity: 0.82, depthWrite: false,
      }),
      true,
    );
    const beam = new THREE.Line(geometry, material);
    beam.name = `sensor-ray-${record.id}`;
    beam.frustumCulled = false;
    beams.add(beam);
    const hit = kit.mesh(
      new THREE.OctahedronGeometry(0.032),
      kit.ownMaterial(new THREE.MeshBasicMaterial({ color: CEL_PALETTE.taxiGoldenYellow }), true),
      beams, `sensor-hit-${record.id}`,
    );
    hit.castShadow = false;
    Object.assign(record, { beam, hit });
  }
  const EXTERIOR_HULL_SHADOW_RE =
    /^suv-(hood|faceted-roof|underbody-tray|windshield$|rear-window$|left-.*-window$|right-.*-window$|left-wheelhouse|right-wheelhouse|left-sill|right-sill|front-bumper|rear-bumper|front-fascia|rear-hatch|rear-spare|spare-cover|left-front-fender|right-front-fender|left-rear-quarter|right-rear-quarter|left-doors|right-doors|left-pillar|right-pillar|left-mirror|right-mirror)|^wheel-.*-(tire|rim)/;
  const SEALED_EXTERIOR_OCCLUDED_RE =
    /^cockpit-|^suv-(cabin$|seat|headrest|cabin-floor|cargo-floor|center-console|console-top|gear-selector|selector-grip|-?1-inner-door|-?1-armrest|subframe|differential|transverse-powerunit|powerunit|airbox|intake-join)|^suv-.*-(door-seam|headlamp-well|rear-lamp-well|roof-foot)|^chassis-center-spine|^wheel-.*-(wishbone|damper|spring|upright|halfshaft|brake-|strut-tower|disc|hub)|^range-(housing|ring|support)-|^sensor-(range-|front-camera$|rear-camera$|roof-imu-gnss$)|^front-camera-(housing|foot|windscreen-support|header-foot)|^rear-camera-(housing|foot|pedestal)|^roof-telemetry-(enclosure|base|foot)/;
  const sealedInteriorParts = model.chaseHidden ?? [];
  const hoodPart = root.getObjectByName("suv-hood");
  if (!microbus) root.traverse((part) => {
    if (!part.isMesh) return;
    if (!EXTERIOR_HULL_SHADOW_RE.test(part.name)) {
      part.castShadow = false;
    }
    if (SEALED_EXTERIOR_OCCLUDED_RE.test(part.name)) {
      sealedInteriorParts.push(part);
    }
  });
  const savedSealedVis = new Array(sealedInteriorParts.length);
  function withExteriorChaseCulling(fn) {
    if (disposed) return fn();
    const cullSealed = !cutaway && hoodPart?.visible !== false;
    if (cullSealed) {
      for (let i = 0; i < sealedInteriorParts.length; i++) {
        savedSealedVis[i] = sealedInteriorParts[i].visible;
        sealedInteriorParts[i].visible = false;
      }
    }
    try {
      return fn();
    } finally {
      if (cullSealed) {
        for (let i = 0; i < sealedInteriorParts.length; i++) {
          sealedInteriorParts[i].visible = savedSealedVis[i];
        }
      }
    }
  }
  function withSensorOverlayCulling(fn) {
    if (disposed) return fn();
    const savedNitroVis = nitroFlames.visible;
    const savedBeams = beams.visible;
    const savedPools = lightPools.visible;
    const wsCrack = model.crashParts?.cracks?.windshield?.line ?? null;
    const rwCrack = model.crashParts?.cracks?.rearWindow?.line ?? null;
    const savedWsCrack = wsCrack ? wsCrack.visible : false;
    const savedRwCrack = rwCrack ? rwCrack.visible : false;
    nitroFlames.visible = false;
    beams.visible = false;
    lightPools.visible = false;
    if (wsCrack) wsCrack.visible = false;
    if (rwCrack) rwCrack.visible = false;
    try {
      return fn();
    } finally {
      nitroFlames.visible = savedNitroVis;
      beams.visible = savedBeams;
      lightPools.visible = savedPools;
      if (wsCrack) wsCrack.visible = savedWsCrack;
      if (rwCrack) rwCrack.visible = savedRwCrack;
    }
  }
  const diagnostics = {
    asset: microbus ? "King Long microbus" : "Original faceted SUV",
    ...(microbus ? { vehicleModel: KING_LONG_MICROBUS_ID } : {}),
    ready: true, disposed: false, cutaway: false, sensorVisualization: false,
    coordinates: "+X right, +Y up, +Z forward; metres/radians",
    wheels: {}, cockpit: { steeringWheelRad: 0, speedKmh: 0, gear: "N", brake: 0, leftHandDrive: true },
    sensors: { ranges: [], auxiliary: [], cameras: [], camera: undefined, telemetry: null },
    suspension: { pitchRad: 0, rollRad: 0, heaveM: 0, springLengthsM: {} },
    nitro: { active: false, intensity: 0 },
    damage: {
      total: 0, impactCount: 0, lastImpact: null,
      deformedVertices: 0, maximumDisplacementM: 0,
      brokenParts: [], detachedParts: [],
      radiatorExposed: false, windshieldCracked: false,
    },
  };
  const makeOpticRecord = ({ id, angleDeg = 0, position }) => ({
    id, angleDeg, localPosition: point(position), worldPosition: { x: 0, y: 0, z: 0 }, direction: { x: 0, y: 0, z: 0 },
  });
  const raySlots = model.sensors.ranges.map((sensor, i) => {
    const record = { ...makeOpticRecord(sensor), rayOrigin: null, rayEnd: null, rangeM: dimensions.maxRangeM, hitId: null };
    (i < 5 ? diagnostics.sensors.ranges : diagnostics.sensors.auxiliary).push(record);
    return { sensor, record, origin: { x: 0, y: 0, z: 0 }, end: { x: 0, y: 0, z: 0 }, ray: null };
  });
  const rayById = new Map(raySlots.map((slot) => [slot.sensor.id, slot]));
  diagnostics.sensors.cameras = model.sensors.cameras.map(makeOpticRecord);
  diagnostics.sensors.camera = diagnostics.sensors.cameras[0];
  if (model.sensors.telemetry) diagnostics.sensors.telemetry = { worldPosition: { x: 0, y: 0, z: 0 }, source: "simulated-vehicle-state" };
  for (const { key, pivot } of model.wheels) {
    diagnostics.wheels[key] = { center: point(pivot.position), radiusM: dimensions.wheelRadiusM,
      steerRad: 0, spinRad: 0, caliperSpinRad: 0, spinAxis: { x: 1, y: 0, z: 0 } };
  }
  const dashboardReading = model.cockpit.dashboard.userData.reading = { speedKmh: 0, gear: "N", brake: 0 };
  let currentActor = initialActor;
  let disposed = false, cutaway = false, cockpitMode = false, sensorGizmosExplicit = null, previousDamage = "";
  let prevDamageCutaway = false, prevPoolBrake = -1, prevPoolReverse = null;
  const cutawayPartSet = new Set(model.cutawayParts);
  const SENSOR_GIZMO_ROOT_RE =
    /^(range-(mount|support)-|camera-mount-|front-camera-|rear-camera-|sensor-roof-imu-gnss$)/;
  const sensorGizmoRoots = root.children.filter((obj) => SENSOR_GIZMO_ROOT_RE.test(obj.name));
  const frontCameraCockpitParts = [
    root.getObjectByName("camera-mount-front-camera"),
    root.getObjectByName("front-camera-support"),
    root.getObjectByName("front-camera-windscreen-support"),
    root.getObjectByName("front-camera-header-foot"),
  ].filter(Boolean);
  function syncFrontCameraCockpitVisibility() {
    const vis = !cockpitMode && !cutaway && sensorGizmosExplicit !== false;
    for (const part of frontCameraCockpitParts) part.visible = vis;
  }
  function syncSensorGizmoVisibility() {
    const allowSensors = sensorGizmosExplicit !== false;
    for (const obj of sensorGizmoRoots) {
      obj.visible = allowSensors && (cutawayPartSet.has(obj) ? !cutaway : true);
    }
    syncFrontCameraCockpitVisibility();
  }
  function applySteeringWheelRotation(vehicle) {
    const raw = (cockpitMode ? -1 : 1) * finite(vehicle?.steeringWheelRad);
    model.cockpit.steering.rotation.z = Object.is(raw, -0) ? 0 : raw;
  }
  let latestCrash = {
    pristine: true, states: {}, levels: {},
    brokenParts: [], detachedParts: [],
    radiatorExposed: false, windshieldCracked: false, rearWindowCracked: false,
  };
  const fixedPoses = microbus ? {
    cockpit: {
      position: { x: -0.386, y: 1.70, z: 0.88 },
      target: { x: -0.386, y: 1.09, z: 6.05 },
    },
    inspection: {
      position: { x: -4.85, y: 3.2, z: 5.85 },
      target: { x: 0, y: 0.98, z: 0 },
    },
    "running-gear": {
      position: { x: -3.18, y: 0.92, z: 3.1 },
      target: { x: -0.39, y: 0.43, z: 0.89 },
    },
  } : {
    cockpit: {
      position: { x: -0.36, y: 1.4, z: 0.03 },
      target: { x: -0.36, y: 1.32, z: 4.2 },
    },
    inspection: {
      position: { x: -4.1, y: 2.65, z: 5.2 },
      target: { x: 0, y: 0.88, z: 0 },
    },
    "running-gear": {
      position: { x: -2.35, y: 0.88, z: 2.65 },
      target: { x: -0.45, y: 0.48, z: 0.95 },
    },
  };
  for (const camera of model.sensors.cameras) {
    const a = finite(camera.angleDeg) * Math.PI / 180;
    fixedPoses[camera.id === "rear-camera" ? "sensor-rear" : "sensor"] = {
      position: { ...camera.position },
      target: {
        x: camera.position.x + Math.sin(a) * 20,
        y: camera.position.y,
        z: camera.position.z + Math.cos(a) * 20,
      },
    };
  }

  function restoreAssembly(rec, visibleOverride) {
    rec.target.position.copy(rec.pristinePos);
    rec.target.rotation.copy(rec.pristineRot);
    rec.target.scale.copy(rec.pristineScale);
    const vis = visibleOverride ?? (rec.cutaway ? !cutaway : true);
    for (const obj of rec.meshes) obj.visible = vis;
  }

  function syncPartVisibility() {
    const cp = model.crashParts;
    if (!cp) return;
    const assemblies = [
      ["hood", cp.hood],
      ["mirrorLeft", cp.mirrorLeft],
      ["mirrorRight", cp.mirrorRight],
      ["grille", cp.grille],
      ["frontBumper", cp.frontBumper],
      ["rearBumper", cp.rearBumper],
      ["frontPlate", cp.frontPlate],
      ["rearPlate", cp.rearPlate],
      ["claddingLeft", cp.claddingLeft],
      ["claddingRight", cp.claddingRight],
      ["doorLeft", cp.doorLeft],
      ["doorRight", cp.doorRight],
      ["spareCover", cp.spareCover],
      ["exhaust", cp.exhaust],
    ];
    for (const [key, rec] of assemblies) {
      if (!rec) continue;
      const detached = latestCrash.states[key] === "detached";
      const vis = !detached && (rec.cutaway ? !cutaway : true);
      for (const obj of rec.meshes) obj.visible = vis;
    }
    if (cp.cracks?.windshield?.line) {
      cp.cracks.windshield.line.visible = !cutaway && Boolean(latestCrash.windshieldCracked);
    }
    if (cp.cracks?.rearWindow?.line) {
      cp.cracks.rearWindow.line.visible = !cutaway && Boolean(latestCrash.rearWindowCracked);
    }
    lightPools.visible = !cutaway;
  }

  function syncLightPools(states = {}, brake = 0, reverse = false) {
    lightPools.visible = !cutaway;
    for (const [key, pool] of [
      ["headlampLeft", leftHeadlampPool],
      ["headlampRight", rightHeadlampPool],
    ]) {
      const st = states[key] ?? "intact";
      const opacity = st === "shattered" ? 0 : st === "cracked" ? 0.09 : 0.24;
      pool.material.opacity = opacity;
      pool.mesh.visible = opacity > 0;
    }
    const tailWeight = (st) => st === "shattered" ? 0 : st === "cracked" ? 0.22 : 0.5;
    const tailHealth = tailWeight(states.tailLampLeft ?? "intact") + tailWeight(states.tailLampRight ?? "intact");
    if (brake > 0.03) {
      tailPoolMat.color.setHex(0xff2a20);
      const rearOpacity = (0.16 + brake * 0.28) * tailHealth;
      tailPoolMat.opacity = rearOpacity;
      tailPool.visible = !cutaway && rearOpacity > 0;
    } else if (reverse) {
      tailPoolMat.color.setHex(0xf2f7ff);
      const rearOpacity = 0.14 * tailHealth;
      tailPoolMat.opacity = rearOpacity;
      tailPool.visible = !cutaway && rearOpacity > 0;
    } else {
      tailPoolMat.color.setHex(0xff2a20);
      const rearOpacity = 0.08 * tailHealth;
      tailPoolMat.opacity = rearOpacity;
      tailPool.visible = !cutaway && rearOpacity > 0;
    }
    prevPoolBrake = brake;
    prevPoolReverse = Boolean(reverse);
  }

  function syncPristineTailBrakes(brake, reverse = false) {
    model.updateLights?.(PRISTINE_STATES, brake, reverse);
    const cp = model.crashParts;
    if (cutaway && cp?.tailLamps?.chmsl) {
      for (const m of cp.tailLamps.chmsl.meshes) m.visible = false;
    }
    syncLightPools(PRISTINE_STATES, brake, reverse);
  }

  function applyCrashParts(crash, actor, brake, reverse = false) {
    const cp = model.crashParts;
    if (!cp) {
      model.updateLights?.(crash.states, brake, reverse);
      syncLightPools(crash.states, brake, reverse);
      return;
    }

    if (crash.pristine) {
      for (const rec of [
        cp.hood, cp.radiator, cp.crashBar, cp.mirrorLeft, cp.mirrorRight, cp.grille,
        cp.frontBumper, cp.rearBumper,
        cp.frontPlate, cp.rearPlate, cp.claddingLeft, cp.claddingRight,
        cp.doorLeft, cp.doorRight, cp.spareCover, cp.exhaust,
      ]) if (rec) restoreAssembly(rec);
      model.updateLights?.(crash.states, brake, reverse);
      if (cutaway && cp.tailLamps?.chmsl) {
        for (const m of cp.tailLamps.chmsl.meshes) m.visible = false;
      }
      if (cp.cracks?.windshield?.line) {
        cp.cracks.windshield.line.visible = false;
        cp.cracks.windshield.material.opacity = 0.8;
      }
      if (cp.cracks?.rearWindow?.line) {
        cp.cracks.rearWindow.line.visible = false;
        cp.cracks.rearWindow.material.opacity = 0.8;
      }
      syncLightPools(crash.states, brake, reverse);
      return;
    }

    const absSpeed = Math.abs(finite(actor.speed));
    const moveFactor = absSpeed > 1 ? clamp((absSpeed - 1) / 11, 0, 1) : 0;
    const dist = finite(actor.distance);

    if (cp.hood) {
      restoreAssembly(cp.hood, crash.states.hood !== "detached" && !cutaway);
      if (crash.states.hood === "unlatched") {
        const open = clamp((crash.levels.hood - 0.16) / 0.62, 0.12, 1);
        const flutter = moveFactor * Math.abs(Math.sin(dist * 3.7)) * 0.038;
        cp.hood.target.rotation.x = -(0.09 + 0.25 * open + flutter);
        cp.hood.target.rotation.z = crash.frontLat * 0.055 * open;
      }
    }

    if (cp.radiator) restoreAssembly(cp.radiator);
    if (cp.crashBar) restoreAssembly(cp.crashBar);
    if ((cp.radiator || cp.crashBar) && (crash.levels.hood > 0.05 || crash.levels.grille > 0.05)) {
      const crush = clamp(Math.max(crash.levels.hood, crash.levels.grille), 0, 1);
      if (cp.radiator) {
        cp.radiator.target.position.z = cp.radiator.pristinePos.z - 0.2 * crush;
        cp.radiator.target.rotation.x = -0.14 * crush;
        cp.radiator.target.rotation.y = -crash.frontLat * 0.08 * crush;
      }
      if (cp.crashBar) {
        cp.crashBar.target.position.z = cp.crashBar.pristinePos.z - 0.19 * crush;
        cp.crashBar.target.rotation.y = -crash.frontLat * 0.1 * crush;
      }
    }

    for (const [key, rec, side] of [
      ["mirrorLeft", cp.mirrorLeft, -1],
      ["mirrorRight", cp.mirrorRight, 1],
    ]) {
      if (!rec) continue;
      const st = crash.states[key];
      restoreAssembly(rec, st !== "detached" && (rec.cutaway ? !cutaway : true));
      if (st === "dangling") {
        const d = clamp((crash.levels[key] - 0.2) / 0.52, 0.2, 1);
        const rattle = moveFactor * Math.abs(Math.sin(dist * 6.3 + side)) * 0.055;
        rec.target.rotation.z = -side * (0.36 + 0.54 * d + rattle);
        rec.target.rotation.y = side * (0.24 + 0.34 * d);
        rec.target.rotation.x = 0.16 * d;
      }
    }

    if (cp.grille) {
      restoreAssembly(cp.grille, crash.states.grille !== "detached");
      if (crash.states.grille === "broken") {
        const g = clamp((crash.levels.grille - 0.18) / 0.7, 0.1, 1);
        cp.grille.target.position.z = cp.grille.pristinePos.z - (microbus ? 0.042 : 0.058) * g;
        if (microbus) {
          cp.grille.target.position.y = cp.grille.pristinePos.y - 0.022 * g;
          cp.grille.target.rotation.z = (crash.frontLat || 0.35) * 0.045 * g;
        } else {
          cp.grille.target.rotation.x = 0.17 * g;
          cp.grille.target.rotation.z = (crash.frontLat || 0.35) * 0.085 * g;
        }
      }
    }

    if (cp.frontBumper) {
      restoreAssembly(cp.frontBumper, crash.states.frontBumper !== "detached");
      if (crash.states.frontBumper === "sagging") {
        const fb = clamp((crash.levels.frontBumper - 0.24) / 0.62, 0.15, 1);
        cp.frontBumper.target.position.y = cp.frontBumper.pristinePos.y - 0.036 * fb;
        cp.frontBumper.target.position.z = cp.frontBumper.pristinePos.z - 0.024 * fb;
        cp.frontBumper.target.rotation.z = (crash.frontLat || 0.45) * 0.042 * fb;
      }
    }

    if (cp.rearBumper) {
      restoreAssembly(cp.rearBumper, crash.states.rearBumper !== "detached");
      if (crash.states.rearBumper === "sagging") {
        const rb = clamp((crash.levels.rearBumper - 0.24) / 0.62, 0.15, 1);
        cp.rearBumper.target.position.y = cp.rearBumper.pristinePos.y - 0.038 * rb;
        cp.rearBumper.target.position.z = cp.rearBumper.pristinePos.z + 0.022 * rb;
        cp.rearBumper.target.rotation.z = (crash.rearLat || -0.45) * 0.042 * rb;
      }
    }

    if (cp.frontPlate) {
      restoreAssembly(cp.frontPlate, crash.states.frontPlate !== "detached");
      if (crash.states.frontPlate === "dangling") {
        const fp = clamp((crash.levels.frontPlate - 0.16) / 0.62, 0.15, 1);
        const rattle = moveFactor * Math.sin(dist * 7.1) * 0.04;
        cp.frontPlate.target.position.z = cp.frontPlate.pristinePos.z - (microbus ? 0.028 : 0.045) * fp;
        cp.frontPlate.target.position.y = cp.frontPlate.pristinePos.y - 0.028 * fp;
        cp.frontPlate.target.rotation.z = (crash.frontLat || 0.65) * (microbus ? 0.06 : 0.32) * fp + rattle * (microbus ? 0.3 : 1);
        if (!microbus) cp.frontPlate.target.rotation.x = 0.22 * fp;
      }
    }

    for (const [key, rec, side] of [
      ["claddingLeft", cp.claddingLeft, -1],
      ["claddingRight", cp.claddingRight, 1],
    ]) {
      if (!rec) continue;
      restoreAssembly(rec);
      if (crash.states[key] === "loose") {
        const cl = clamp((crash.levels[key] - 0.22) / 0.65, 0.15, 1);
        rec.target.position.x = rec.pristinePos.x + side * 0.024 * cl;
        rec.target.position.y = rec.pristinePos.y - 0.025 * cl;
        rec.target.rotation.z = -side * 0.068 * cl;
        rec.target.rotation.x = 0.052 * cl;
        rec.target.rotation.y = side * 0.045 * cl;
      }
    }

    for (const [key, rec, side] of [
      ["doorLeft", cp.doorLeft, -1],
      ["doorRight", cp.doorRight, 1],
    ]) {
      if (!rec) continue;
      restoreAssembly(rec);
      if (crash.states[key] === "ajar") {
        const dl = clamp((crash.levels[key] - 0.3) / 0.65, 0.2, 1);
        const flutter = moveFactor * Math.abs(Math.sin(dist * 4.9 + side)) * 0.03;
        rec.target.rotation.y = -side * (0.12 + 0.16 * dl + flutter);
        rec.target.rotation.z = -side * 0.025 * dl;
      }
    }

    if (cp.spareCover) {
      restoreAssembly(cp.spareCover, crash.states.spareCover !== "detached");
      if (crash.states.spareCover === "tilted") {
        const sc = clamp((crash.levels.spareCover - 0.22) / 0.52, 0.18, 1);
        cp.spareCover.target.position.y = cp.spareCover.pristinePos.y - 0.036 * sc;
        cp.spareCover.target.position.z = cp.spareCover.pristinePos.z - 0.018 * sc;
        cp.spareCover.target.rotation.z = (crash.rearLat || 0.72) * 0.35 * sc;
        cp.spareCover.target.rotation.x = -0.17 * sc;
      }
    }

    if (cp.exhaust) {
      restoreAssembly(cp.exhaust, crash.states.exhaust !== "detached");
      if (crash.states.exhaust === "sagging") {
        const ex = clamp((crash.levels.exhaust - 0.2) / 0.68, 0.18, 1);
        const rattle = moveFactor * Math.abs(Math.sin(dist * 8.1)) * 0.035;
        if (microbus) {
          cp.exhaust.target.position.y = cp.exhaust.pristinePos.y - (0.035 + 0.045 * ex + rattle * 0.5);
          cp.exhaust.target.rotation.z = (crash.rearLat || -0.5) * 0.045 * ex;
        } else {
          cp.exhaust.target.rotation.x = -(0.13 + 0.21 * ex + rattle);
          cp.exhaust.target.rotation.z = (crash.rearLat || -0.5) * 0.085 * ex;
        }
      }
    }

    if (cp.rearPlate) {
      restoreAssembly(cp.rearPlate, crash.states.rearPlate !== "detached");
      if (crash.states.rearPlate === "dangling") {
        const rp = clamp((crash.levels.rearPlate - 0.2) / 0.62, 0.15, 1);
        cp.rearPlate.target.position.y = cp.rearPlate.pristinePos.y - 0.024 * rp;
        cp.rearPlate.target.rotation.z = -0.28 * rp;
        cp.rearPlate.target.rotation.x = -0.15 * rp;
      }
    }

    const statesForLights = crash.levels.rearWindow >= 0.92
      ? { ...crash.states, chmsl: "shattered", rearWindow: "shattered" }
      : crash.states;
    model.updateLights?.(statesForLights, brake, reverse);
    if (cutaway && cp.tailLamps?.chmsl) {
      for (const m of cp.tailLamps.chmsl.meshes) m.visible = false;
    }
    syncLightPools(crash.states, brake, reverse);

    if (cp.cracks?.windshield?.line) {
      cp.cracks.windshield.line.visible = !cutaway && crash.windshieldCracked;
      cp.cracks.windshield.material.opacity = clamp(0.46 + (crash.levels.windshield - 0.42) * 0.85, 0.46, 0.92);
    }
    if (cp.cracks?.rearWindow?.line) {
      cp.cracks.rearWindow.line.visible = !cutaway && crash.rearWindowCracked;
      cp.cracks.rearWindow.material.opacity = clamp(0.46 + (crash.levels.rearWindow - 0.42) * 0.85, 0.46, 0.92);
    }
  }

  function damagePanels(vehicle, actor, brake, reverse = false) {
    const damage = vehicle.damage ?? EMPTY;
    if (
      previousDamage === PRISTINE_DAMAGE_SIG &&
      cutaway === prevDamageCutaway &&
      (damage.front ?? 0) === 0 &&
      (damage.rear ?? 0) === 0 &&
      (damage.left ?? 0) === 0 &&
      (damage.right ?? 0) === 0 &&
      (damage.impactCount ?? 0) === 0 &&
      !damage.lastImpact &&
      (damage.brokenCount ?? 0) === 0 &&
      (damage.detachedCount ?? 0) === 0 &&
      !hasAnyNonIntactPart(damage.parts)
    ) {
      if (brake !== prevPoolBrake || Boolean(reverse) !== prevPoolReverse) {
        syncPristineTailBrakes(brake, reverse);
      }
      diagnostics.damage.total = finite(damage.total);
      diagnostics.damage.impactCount = 0;
      diagnostics.damage.lastImpact = null;
      return;
    }
    const sides = ["front", "rear", "left", "right"]
      .map((side) => clamp(finite(damage[side]), 0, 1));
    const crash = resolveCrashStates(damage, sides);
    latestCrash = crash;
    const impactSide = damage.lastImpact?.side ?? null;
    const rawLat = finite(damage.lastImpact?.lateralOffsetM, finite(damage.lastImpact?.localX, 0));
    const frontBiasX = (impactSide === "front" || (!impactSide && sides[0] > 0)) ? clamp(rawLat, -0.85, 0.85) : 0;
    const rearBiasX = (impactSide === "rear" || (!impactSide && sides[1] > 0)) ? clamp(rawLat, -0.85, 0.85) : 0;
    const partsKey = Object.values(crash.states).join(",");
    const signature = `${sides.join(":")}:${frontBiasX.toFixed(4)}:${rearBiasX.toFixed(4)}:${partsKey}`;
    const metadata = {
      total: finite(damage.total),
      impactCount: finite(damage.impactCount),
      lastImpact: damage.lastImpact ? { ...damage.lastImpact } : null,
    };
    applyCrashParts(crash, actor, brake, reverse);
    prevDamageCutaway = cutaway;
    if (signature === previousDamage) {
      Object.assign(diagnostics.damage, metadata);
      return;
    }
    previousDamage = signature;
    let count = 0, maximum = 0;
    const anySide = sides.some(Boolean);
    const [front, rear, left, right] = sides;
    const tent = clamp((front - 0.15) / 0.75, 0, 1);
    for (const panel of panels) {
      const { part, pristine, normalRest, restColors, kernel, xIndex, xs, baseAcross, biasedBase, hoodAcross, isHood, bumper } = panel;
      const { geometry } = part;
      const { position, color, normal } = geometry.attributes;
      const p = position.array, c = color.array;
      geometry.boundingBox = anySide ? panel.damageBox : panel.restBox;
      geometry.boundingSphere = anySide ? panel.damageSphere : panel.restSphere;
      if (!anySide) {
        p.set(pristine);
        c.set(restColors);
        normal.array.set(normalRest.normals);
        normal.needsUpdate = position.needsUpdate = color.needsUpdate = true;
        continue;
      }
      const fAcross = frontBiasX ? panel.acrossFront : baseAcross;
      const rAcross = rearBiasX ? panel.acrossRear : baseAcross;
      if (frontBiasX) for (let i = 0; i < xs.length; i++)
        fAcross[i] = biasedBase[i] + 0.86 * Math.exp(-(((xs[i] - frontBiasX) / 0.5) ** 2) * 1.8);
      if (rearBiasX) for (let i = 0; i < xs.length; i++)
        rAcross[i] = biasedBase[i] + 0.86 * Math.exp(-(((xs[i] - rearBiasX) / 0.5) ** 2) * 1.8);
      const hoodWeight = isHood && frontBiasX ? panel.hoodBiased : hoodAcross;
      if (isHood && tent && frontBiasX) for (let i = 0; i < xs.length; i++)
        hoodWeight[i] = 0.62 + 0.38 * Math.exp(-(((xs[i] - frontBiasX * 0.55) / 0.65) ** 2));
      const sag = bumper === 1 ? clamp((front - 0.25) / 0.65, 0, 1) :
        bumper === -1 ? clamp((rear - 0.25) / 0.65, 0, 1) : 0;
      const sagSign = Math.sign(bumper === 1 ? frontBiasX : rearBiasX);
      for (let i = 0, j = 0, k = 0; i < xIndex.length; i++, j += 10, k += 3) {
        const xi = xIndex[i];
        const f = significantInfluence(front * fAcross[xi] * kernel[j]);
        const r = significantInfluence(rear * rAcross[xi] * kernel[j + 1]);
        const l = significantInfluence(left * kernel[j + 2]);
        const h = significantInfluence(right * kernel[j + 3]);
        const weight = Math.max(f, r, l, h);
        const crease = kernel[j + 4];
        let dx = (l - h) * 0.2 * crease;
        let dz = (r - f) * 0.24 * crease;
        let dy = -weight * 0.014;
        if (isHood && tent) {
          dy = tent * kernel[j + 6] * hoodWeight[xi];
          dz -= tent * kernel[j + 7];
        }
        if (sag && kernel[j + 8]) {
          const corner = sag * kernel[j + 8], sign = kernel[j + 9];
          const bias = sagSign ? 0.55 + 0.65 * Math.max(0, sign * sagSign) : 1;
          dy -= corner * bias * (bumper === 1 ? 0.055 : 0.058);
          dx += corner * sign * (bumper === 1 ? 0.024 : 0.022);
        }
        p[k] = pristine[k] + dx; p[k + 1] = pristine[k + 1] + dy; p[k + 2] = pristine[k + 2] + dz;
        const distance = Math.sqrt(dx * dx + dy * dy + dz * dz);
        if (distance > 0.0001) count++;
        maximum = Math.max(maximum, distance);
        const strain = Math.max(weight, distance * 3.6);
        const scuff = clamp((strain - 0.03) * 3.1, 0, 0.88);
        const primer = clamp((strain - 0.16) * 2.4, 0, 1) * kernel[j + 5];
        c[k] = clamp(1 - scuff * 0.61 - primer * 0.12, 0.18, 1);
        c[k + 1] = clamp(1 - scuff * 0.63 - primer * 0.1, 0.18, 1);
        c[k + 2] = clamp(1 - scuff * 0.58 - primer * 0.06, 0.2, 1);
      }
      position.needsUpdate = color.needsUpdate = true;
      refreshCrashNormals(part.geometry, pristine, normalRest);
    }
    const microbusFilter = (k) =>
      k !== "hood" &&
      k !== "spareCover" &&
      k !== "rearPlate" &&
      k !== "claddingLeft" &&
      k !== "claddingRight" &&
      k !== "doorLeft" &&
      k !== "doorRight";
    diagnostics.damage = {
      ...metadata,
      deformedVertices: count,
      maximumDisplacementM: maximum,
      brokenParts: microbus ? crash.brokenParts.filter(microbusFilter) : crash.brokenParts,
      detachedParts: microbus ? crash.detachedParts.filter(microbusFilter) : crash.detachedParts,
      radiatorExposed: !microbus && crash.radiatorExposed,
      windshieldCracked: crash.windshieldCracked,
    };
  }

  function syncNitroFlames(actor, stateWrapper = null) {
    const rawIntensity =
      actor?.nitroIntensity ??
      stateWrapper?.player?.nitroIntensity ??
      actor?.vehicle?.nitroIntensity ??
      actor?.vehicle?.controls?.nitroIntensity;
    const nitroActive = Boolean(
      actor?.nitroActive ??
      stateWrapper?.player?.nitroActive ??
      actor?.vehicle?.nitroActive ??
      actor?.vehicle?.controls?.nitro,
    );
    const nitroIntensity = clamp(
      Number.isFinite(rawIntensity) ? rawIntensity : (nitroActive ? 1 : 0),
      0,
      1.5,
    );
    if (nitroIntensity <= 0.01 || cutaway) {
      nitroFlames.visible = false;
      diagnostics.nitro.active = false;
      diagnostics.nitro.intensity = 0;
      return;
    }
    nitroFlames.visible = true;
    nitroAnimStep = (nitroAnimStep + 1) % 4096;
    const phase = finite(actor?.distance) * 3.9 + nitroAnimStep * 0.67;
    const flickerL = 0.88 + 0.24 * Math.abs(Math.sin(phase * 13.7));
    const flickerR = 0.88 + 0.24 * Math.abs(Math.cos(phase * 15.3 + 0.9));
    const norm = clamp(nitroIntensity, 0, 1.25);
    const lenScale = 0.46 + 0.94 * norm;
    const radScale = 0.74 + 0.40 * norm;
    nitroPlumeLeft.scale.set(radScale, radScale, lenScale * flickerL);
    nitroPlumeLeft.rotation.z = (phase * 1.9) % (Math.PI * 2);
    if (nitroPlumeRight) {
      nitroPlumeRight.scale.set(radScale, radScale, lenScale * flickerR);
      nitroPlumeRight.rotation.z = -(phase * 2.1 + 0.6) % (Math.PI * 2);
    }
    const gain = clamp(nitroIntensity, 0, 1);
    nitroCoreMat.opacity = 0.62 + 0.36 * gain;
    nitroGoldCoreMat.opacity = 0.48 + 0.40 * gain * ((flickerL + flickerR) * 0.5);
    nitroMidMat.opacity = 0.42 + 0.42 * gain;
    nitroDiamondMat.opacity = 0.34 + 0.38 * gain * flickerL;
    nitroOuterMat.opacity = 0.24 + 0.30 * gain * flickerR;
    nitroGroundPoolMat.opacity = 0.16 + 0.26 * gain * ((flickerL + flickerR) * 0.5);
    diagnostics.nitro.active = true;
    diagnostics.nitro.intensity = nitroIntensity;
  }

  function update(actorOrState = currentActor, sensors, alpha = 1) {
    if (disposed) return;
    const hasWrappedPlayer =
      actorOrState &&
      typeof actorOrState === "object" &&
      actorOrState.player &&
      typeof actorOrState.player === "object" &&
      actorOrState.id !== "player";
    const actor = hasWrappedPlayer ? actorOrState.player : (actorOrState ?? currentActor ?? EMPTY);
    currentActor = actor;
    const t = clamp(finite(alpha, 1), 0, 1);
    const vehicle = actor.vehicle ?? EMPTY;
    const prevVehicle = actor.previous?.vehicle ?? null;
    const prevSusp = prevVehicle?.suspension ?? null;
    const currSusp = vehicle.suspension ?? EMPTY;
    const currHeave = finite(currSusp.heaveM);
    const currPitch = finite(currSusp.pitchRad);
    const currRoll = finite(currSusp.rollRad);
    const heaveM = prevSusp ? lerpNum(finite(prevSusp.heaveM, currHeave), currHeave, t) : currHeave;
    const pitchRad = prevSusp ? lerpNum(finite(prevSusp.pitchRad, currPitch), currPitch, t) : currPitch;
    const rollRad = prevSusp ? lerpNum(finite(prevSusp.rollRad, currRoll), currRoll, t) : currRoll;
    chassis.position.y = clamp(heaveM, -0.055, 0.055);
    const rollLimit = dimensions.rollLimitRad ?? 0.115;
    chassis.rotation.set(
      clamp(pitchRad, -0.115, 0.115), 0,
      clamp(rollRad, -rollLimit, rollLimit),
    );
    chassis.updateMatrix();
    const currSpin = finite(vehicle.wheelSpinRad);
    const prevSpin = prevVehicle ? finite(prevVehicle.wheelSpinRad, currSpin) : currSpin;
    const interpSpin = prevVehicle && Math.abs(currSpin - prevSpin) < Math.PI
      ? lerpNum(prevSpin, currSpin, t)
      : currSpin;
    const activeScrape = vehicle.interaction?.scraping;
    const scrapeFlutter =
      activeScrape?.active && Math.abs(finite(actor.speed)) > 0.5
        ? Math.sin(finite(actor.distance) * 19.5) * 0.032 * clamp(finite(activeScrape.intensity), 0, 1)
        : 0;
    for (const wheel of model.wheels) {
      const currSteer = wheel.axle > 0 ? finite(vehicle.wheelAngles?.[wheel.key]) : 0;
      const prevSteer = wheel.axle > 0 && prevVehicle
        ? finite(prevVehicle.wheelAngles?.[wheel.key], currSteer)
        : currSteer;
      const interpSteer = wheel.axle > 0 && prevVehicle ? lerpNum(prevSteer, currSteer, t) : currSteer;
      const isScrapingWheel = Boolean(activeScrape?.active && activeScrape.wheel === wheel.key);
      const wheelCamberJudder = isScrapingWheel ? scrapeFlutter * 0.65 : 0;
      const wheelSteerJudder = isScrapingWheel && wheel.axle > 0 ? scrapeFlutter : 0;
      wheel.pivot.rotation.set(0, interpSteer + wheelSteerJudder, wheelCamberJudder);
      wheel.spin.rotation.set(interpSpin, 0, 0);
      const reading = diagnostics.wheels[wheel.key];
      copyPoint(reading.center, wheel.pivot.position);
      reading.steerRad = wheel.pivot.rotation.y;
      reading.spinRad = wheel.spin.rotation.x;
      reading.caliperSpinRad = wheel.caliper.rotation.x;
    }
    for (const link of model.links) {
      const top = _scratchLinkTop.copy(link.upper).applyMatrix4(chassis.matrix);
      const bottom = _scratchLinkBottom.copy(link.lower);
      if (link.wheel) bottom.y += link.wheel.position.y - dimensions.wheelRadiusM;
      if (link.steering) {
        bottom.sub(link.steering.position)
          .applyAxisAngle(UP, link.steering.rotation.y).add(link.steering.position);
      }
      if (link.damper) bottom.lerp(top, 0.45);
      if (link.shaft) top.lerp(bottom, 0.5);
      if (link.spring) { top.lerp(bottom, 0.12); bottom.lerp(top, 0.12); }
      kit.between(link.part, top, bottom);
    }
    for (const wheel of model.wheels) diagnostics.suspension.springLengthsM[wheel.key] = wheel.spring.scale.y;
    applySteeringWheelRotation(vehicle);
    const speed = finite(actor.speed) * 3.6;
    const gear = vehicle.controls?.gear ?? "N";
    const brake = clamp(finite(vehicle.controls?.brake), 0, 1);
    const reverse =
      gear === "R" ||
      (Number.isFinite(actor.signedSpeed) ? actor.signedSpeed : finite(actor.speed)) < -0.15;
    drawDashboard?.(speed, gear, brake);
    dashboardReading.speedKmh = diagnostics.cockpit.speedKmh = speed;
    dashboardReading.gear = diagnostics.cockpit.gear = gear;
    dashboardReading.brake = diagnostics.cockpit.brake = brake;
    diagnostics.cockpit.steeringWheelRad = model.cockpit.steering.rotation.z;
    damagePanels(vehicle, actor, brake, reverse);
    syncNitroFlames(actor, hasWrappedPlayer ? actorOrState : null);
    root.updateWorldMatrix(true, true);
    const inverseRoot = _scratchInvRoot.copy(root.matrixWorld).invert();
    for (const slot of raySlots) slot.ray = null;
    if (sensors?.rays) for (const ray of sensors.rays) {
      const slot = rayById.get(ray.id);
      if (slot) slot.ray = ray;
    }
    for (const slot of raySlots) {
      const { sensor, record, ray } = slot;
      const origin = sensor.position;
      const end = ray?.end ? _scratchVecA.set(ray.end.x, ray.end.y, ray.end.z).applyMatrix4(inverseRoot) : origin;
      const p = sensor.beam.geometry.attributes.position;
      const arr = p.array;
      if (
        arr[0] !== origin.x ||
        arr[1] !== origin.y ||
        arr[2] !== origin.z ||
        arr[3] !== end.x ||
        arr[4] !== end.y ||
        arr[5] !== end.z
      ) {
        p.setXYZ(0, origin.x, origin.y, origin.z);
        p.setXYZ(1, end.x, end.y, end.z);
        p.needsUpdate = true;
      }
      sensor.beam.visible = Boolean(ray);
      sensor.beam.material.color.setHex(ray?.hitId ? CEL_PALETTE.taxiGoldenYellow : CEL_PALETTE.routeRibbonMint);
      sensor.hit.visible = Boolean(ray?.hitId);
      sensor.hit.position.set(end.x, end.y, end.z);
      sensor.beam.userData.hitId = ray?.hitId ?? null;
      copyPoint(record.localPosition, origin);
      copyPoint(record.worldPosition, sensor.lens.getWorldPosition(_scratchVecB));
      copyPoint(record.direction, sensor.lens.getWorldDirection(_scratchVecB));
      if (ray?.origin) copyPoint(slot.origin, ray.origin);
      if (ray?.end) copyPoint(slot.end, ray.end);
      record.rayOrigin = ray?.origin ? slot.origin : null;
      record.rayEnd = ray?.end ? slot.end : null;
      record.rangeM = finite(ray?.rangeM, dimensions.maxRangeM);
      record.hitId = ray?.hitId ?? null;
    }
    for (let i = 0; i < model.sensors.cameras.length; i++) {
      const camera = model.sensors.cameras[i], record = diagnostics.sensors.cameras[i];
      copyPoint(record.localPosition, camera.position);
      copyPoint(record.worldPosition, camera.lens.getWorldPosition(_scratchVecB));
      copyPoint(record.direction, camera.lens.getWorldDirection(_scratchVecB));
    }
    if (model.sensors.telemetry) {
      const telemetry = diagnostics.sensors.telemetry;
      copyPoint(telemetry.worldPosition, model.sensors.telemetry.getWorldPosition(_scratchVecB));
      telemetry.source = sensors?.imu?.source ?? "simulated-vehicle-state";
    }
    diagnostics.suspension.pitchRad = chassis.rotation.x;
    diagnostics.suspension.rollRad = chassis.rotation.z;
    diagnostics.suspension.heaveM = chassis.position.y;
    diagnostics.alpha = t;
  }
  function setInspection(options = {}) {
    if (disposed) return;
    if (typeof options.cutaway === "boolean") {
      cutaway = options.cutaway;
      for (const part of model.cutawayParts) part.visible = !cutaway;
      syncSensorGizmoVisibility();
      lightPools.visible = !cutaway;
      syncPartVisibility();
      syncNitroFlames(currentActor);
    }
    if (typeof options.sensors === "boolean") {
      sensorGizmosExplicit = options.sensors;
      beams.visible = options.sensors;
      syncSensorGizmoVisibility();
    }
    diagnostics.cutaway = cutaway;
    diagnostics.sensorVisualization = beams.visible;
  }
  function setCockpitMode(active) {
    if (disposed) return;
    cockpitMode = Boolean(active);
    syncFrontCameraCockpitVisibility();
    applySteeringWheelRotation(currentActor?.vehicle);
    diagnostics.cockpit.steeringWheelRad = model.cockpit.steering.rotation.z;
  }
  function cockpitDiagnostics() {
    const rawRotZ = cockpitMode
      ? (model.cockpit?.steering?.rotation?.z ?? 0)
      : -(model.cockpit?.steering?.rotation?.z ?? 0);
    return {
      steeringWheelRotZ: Object.is(rawRotZ, -0) ? 0 : rawRotZ,
      hasInteriorPillars: microbus
        ? Boolean(root.getObjectByName("king-long-interior-pillars"))
        : Boolean(root.getObjectByName("suv-cabin") || root.getObjectByName("suv-left-pillar-0") || model.cockpit),
      frontCameraMountHidden: root.getObjectByName("camera-mount-front-camera")?.visible === false,
    };
  }
  function sync(stateOrActor = currentActor, sensors, alpha = 1) {
    update(stateOrActor, sensors, alpha);
    return root;
  }
  function getCameraPose(mode) {
    const pose = fixedPoses[mode];
    if (!pose) return null;
    return mode === "cockpit" || mode === "sensor" || mode === "sensor-rear" ? {
      position: point(vector(pose.position).applyMatrix4(chassis.matrix)),
      target: point(vector(pose.target).applyMatrix4(chassis.matrix)),
    } : { position: { ...pose.position }, target: { ...pose.target } };
  }
  function dispose() {
    if (disposed) return;
    disposed = true;
    for (const group of Object.values(model.resources))
      for (const resource of group) resource.dispose();
    root.removeFromParent();
    root.clear();
    diagnostics.ready = false; diagnostics.disposed = true;
  }
  update(initialActor);
  return {
    root, nitroFlames, update, sync, setInspection, setCockpitMode, cockpitDiagnostics,
    withExteriorChaseCulling, withSensorOverlayCulling, getCameraPose, dispose, diagnostics,
  };
}
