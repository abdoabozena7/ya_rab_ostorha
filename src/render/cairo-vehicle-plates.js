import * as THREE from "three";
import { CEL_GLOBAL_UNIFORMS } from "./cel-shader.js";

const SIZE = 1024;
const PAPER = 0xf8f5ed;
const INK = 0x101620;
const PLATE_HEADERS = {
  private: 0x2465a7,
  commercial: 0xbc5524,
  freight: 0xbb3029,
  police: 0x1d3557,
};
const LETTERS = ["بجـد", "بشـق", "نحـم", "بصـف", "سهـل", "حكـم", "نجم", "شمس"];
const EASTERN_DIGITS = "٠١٢٣٤٥٦٧٨٩";
const VISORS = ["يا رب استرها", "صل على النبي"];
export const CAIRO_ATLAS_WHITE_UV = Object.freeze([.04, .025]);
export const CAIRO_ATLAS_GLOW_UV = Object.freeze([.85, .13]);
export const CAIRO_TAXI_BACKLIGHT_GAIN = .98;

export function mixCairoVehicleSeed(seed) {
  seed = Math.imul(seed ^ (seed >>> 16), 0x7feb352d);
  seed = Math.imul(seed ^ (seed >>> 15), 0x846ca68b);
  return (seed ^ (seed >>> 16)) >>> 0;
}

export function cairoVehicleSeed(phase, id = "") {
  if (Number.isFinite(phase)) return Math.floor(phase * 65536) | 0;
  let key = 0;
  for (const letter of String(id ?? "")) key = (Math.imul(key, 31) + letter.codePointAt(0)) | 0;
  return key;
}

const chart = (key, type, x, y, width, height, content = {}) =>
  Object.freeze({ key, type, x, y, width, height, ...content });
const plates = Object.fromEntries(Object.entries(PLATE_HEADERS).map(([style, header], row) => [
  style, LETTERS.map((letters, i) => {
    const serial = String(100 + mixCairoVehicleSeed(i ^ 0x17fb341a) % 900);
    // A zero-prefixed demonstrator serial is deliberately not an issued plate number.
    const digits = EASTERN_DIGITS[0] + [...serial].map(digit => EASTERN_DIGITS[Number(digit)]).join("");
    return chart(`${style}-${i}`, "plate", 4 + (i % 4) * 256, 4 + (2 * row + (i >> 2)) * 92,
      248, 78, { style, header, letters, digits, ink: INK + i * 0x010101 });
  }),
]));
const visors = VISORS.map((text, i) => chart(`visor-${i}`, "visor", 4 + i * 256, 754, 248, 53, { text }));
const taxiSign = chart("taxi-sign", "taxi", 4, 850, 248, 82, { text: "أجرة · TAXI" });
const policeMark = chart("police-mark", "police", 516, 754, 248, 53, { text: "شرطة" });
const deliveryMark = chart("delivery-mark", "delivery", 772, 754, 248, 53, { text: "ديليفري" });
const PLATE_UV_MIN = 1 - Math.max(...Object.values(plates).flat().map(p => p.y + p.height)) / SIZE;

export function cairoPlateChart(style = "private", seed = 0) {
  return plates[Object.hasOwn(plates, style) ? style : "private"][mixCairoVehicleSeed(seed ^ 0x69a19c3d) & 7];
}

export function cairoVehicleSignChart(type, seed = 0) {
  if (type === "visor") return visors[mixCairoVehicleSeed(seed ^ 0x5ec59d93) & 1];
  if (type === "taxi") return taxiSign;
  if (type === "police") return policeMark;
  if (type === "delivery") return deliveryMark;
  throw new RangeError(`Unknown Cairo vehicle sign: ${type}`);
}

function canvasContext() {
  for (const create of [
    () => globalThis.document?.createElement?.("canvas"),
    () => typeof globalThis.OffscreenCanvas === "function" && new globalThis.OffscreenCanvas(SIZE, SIZE),
  ]) {
    try {
      const canvas = create();
      if (!canvas) continue;
      canvas.width = canvas.height = SIZE;
      const context = canvas.getContext("2d");
      if (context?.fillText) return { canvas, context };
    } catch {
      // A DOM without a usable Canvas 2D backend uses the same headless geometry.
    }
  }
  return null;
}

function drawChart(ctx, entry) {
  const { x, y, width: w, height: h } = entry;
  const fill = (color, left, top, width, height) => {
    ctx.fillStyle = color;
    ctx.fillRect(x + left, y + top, width, height);
  };
  const text = (value, left, top, size, color, rtl = false, weight = 700, maxWidth = w) => {
    ctx.direction = rtl ? "rtl" : "ltr";
    ctx.textAlign = "center";
    ctx.textBaseline = "alphabetic";
    ctx.font = `${weight} ${size}px Tahoma, Arial, sans-serif`;
    ctx.fillStyle = color;
    ctx.fillText(value, x + left, y + top, maxWidth);
  };
  if (entry.type === "plate") {
    const header = `#${entry.header.toString(16).padStart(6, "0")}`;
    const paper = `#${PAPER.toString(16)}`;
    const ink = `#${entry.ink.toString(16).padStart(6, "0")}`;
    fill(paper, -4, -4, w + 8, h + 8);
    fill(header, -4, -4, w + 8, 33);
    fill("#1f2833", 0, 28, w, 1);
    text("EGYPT", w * .20, 21, 19, "#ffffff", false, 900);
    text("مصر", w * .80, 22, 28, "#ffffff", true, 900);
    if (entry.style === "police") text("شرطة", w * .51, 21, 18, "#ffffff", true, 800);
    else fill("#f2dfae", w * .49, 9, 5, 10);
    text(entry.digits, w * .254, 67, 42, ink, false, 900, 108);
    text("·", w * .53, 62, 21, ink);
    text("نموذج", w * .53, 75, 8, "#655d53", true);
    text(entry.letters, w * .773, 65, 45, ink, true, 900, 105);
    for (const u of [5, w - 9]) {
      fill("#b1a798", u, h - 8, 4, 4);
      fill(paper, u, h - 8, 2, 2);
    }
  } else if (entry.type === "taxi") {
    fill("#ffe3a9", -4, -4, w + 8, h + 8);
    fill("#f5c478", 0, 0, w, 4);
    fill("#d49449", 0, h - 4, w, 4);
    text("TAXI", 58, 57, 39, "#211810", false, 900);
    text("·", 123, 53, 28, "#593718", false, 900);
    text("أجرة", 187, 57, 54, "#211810", true, 900);
  } else {
    const color = entry.type === "visor" ? "#202931" : entry.type === "police" ? "#1d3557" : "#653d2c";
    fill(color, -4, -4, w + 8, h + 8);
    if (entry.type === "visor") fill("#aa824c", 0, h - 2, w, 2);
    text(entry.text, w / 2, 38, 35, "#f2e6c8", true);
  }
}

let atlas = null;
let atlasUsers = 0;
const atlasOwners = new WeakSet();
const atlasLitMaterials = new WeakSet();

function lightCairoAtlas(material) {
  const beforeCompile = material.onBeforeCompile;
  const beforeKey = material.customProgramCacheKey.bind(material);
  material.onBeforeCompile = function (shader, renderer) {
    beforeCompile.call(this, shader, renderer);
    shader.uniforms.uCairoAtlasSensorClean = CEL_GLOBAL_UNIFORMS.uCelSensorClean;
    shader.uniforms.uCairoHeadPosRange = { value: CEL_GLOBAL_UNIFORMS.uNoirLightPosRange.value[0] };
    shader.uniforms.uCairoHeadRgbPower = { value: CEL_GLOBAL_UNIFORMS.uNoirLightColorInt.value[0] };
    shader.uniforms.uCairoHeadDirection = { value: CEL_GLOBAL_UNIFORMS.uNoirLightDirCone.value[0] };
    shader.fragmentShader = shader.fragmentShader
      .replace("#include <common>", `#include <common>
        uniform float uCairoAtlasSensorClean;
        uniform vec4 uCairoHeadPosRange, uCairoHeadRgbPower, uCairoHeadDirection;`)
      .replace("#include <output_fragment>", /* glsl */ `
        #ifdef USE_MAP
        if (uCairoAtlasSensorClean <= 0.5) {
          if (vMapUv.y > 0.085 && vMapUv.y < 0.17) {
            float taxi = step(vMapUv.x, ${(taxiSign.x + taxiSign.width) / SIZE});
            outgoingLight += diffuseColor.rgb * mix(0.72, ${CAIRO_TAXI_BACKLIGHT_GAIN}, taxi);
          } else if (vMapUv.y > ${PLATE_UV_MIN}) {
            float facing = max(0.0, dot(geometry.normal, geometry.viewDir));
            outgoingLight *= 1.10 + 0.17 * facing;
            // Return a little of the actual headlamp beam, only near its view axis.
            vec3 fromPlate = (viewMatrix * vec4(uCairoHeadPosRange.xyz, 1.0)).xyz - geometry.position;
            float dist = length(fromPlate);
            if (dist < uCairoHeadPosRange.w && uCairoHeadDirection.w > 0.6) {
              vec3 L = fromPlate / max(dist, 0.01);
              vec3 beam = normalize(mat3(viewMatrix) * uCairoHeadDirection.xyz);
              float cone = smoothstep(uCairoHeadDirection.w, 0.95, dot(-L, beam));
              float returned = smoothstep(0.68, 0.995, dot(L, geometry.viewDir))
                * max(0.0, dot(geometry.normal, L)) * cone
                * (1.0 - smoothstep(uCairoHeadPosRange.w * 0.60, uCairoHeadPosRange.w, dist));
              float energy = min(0.35, uCairoHeadRgbPower.w * 0.46 / (dist * dist + 1.0));
              outgoingLight += diffuseColor.rgb * uCairoHeadRgbPower.rgb * returned * energy;
            }
          }
        }
        #endif
        #include <output_fragment>`);
  };
  material.customProgramCacheKey = () => `${beforeKey()}|cairo-vehicle-atlas-light`;
}

export function bindCairoVehicleAtlas(material) {
  if (atlasOwners.has(material)) return true;
  if (!atlas) {
    const target = canvasContext();
    if (!target) return false;
    const { canvas, context } = target;
    context.fillStyle = "#ffffff";
    context.fillRect(0, 0, SIZE, SIZE);
    for (const entry of [...Object.values(plates).flat(), ...visors, taxiSign, policeMark, deliveryMark])
      drawChart(context, entry);
    atlas = new THREE.CanvasTexture(canvas);
    atlas.name = "Cairo vehicle plates, taxi, microbus and fleet markings";
    atlas.colorSpace = THREE.SRGBColorSpace;
    atlas.anisotropy = 4;
  }
  const used = atlas;
  atlasUsers++;
  atlasOwners.add(material);
  material.map = used;
  if (material.isMeshStandardMaterial && !atlasLitMaterials.has(material)) {
    lightCairoAtlas(material);
    atlasLitMaterials.add(material);
  }
  material.needsUpdate = true;
  const release = () => {
    material.removeEventListener("dispose", release);
    atlasOwners.delete(material);
    if (--atlasUsers !== 0) return;
    atlas = null;
    used.dispose();
  };
  material.addEventListener("dispose", release);
  return true;
}

// Corners are counterclockwise from the lower left as seen from outside.
export function cairoDecalCorners(x0, x1, y0, y1, z, end = 1) {
  const [left, right] = end < 0 ? [x1, x0] : [x0, x1];
  return [[left, y0, z], [right, y0, z], [right, y1, z], [left, y1, z]];
}

export function emitCairoVehicleDecal(emit, corners, entry, textured) {
  if (textured) {
    const { x, y, width, height } = entry;
    const left = (x + .5) / SIZE, right = (x + width - .5) / SIZE;
    const top = 1 - (y + .5) / SIZE, bottom = 1 - (y + height - .5) / SIZE;
    emit(corners, 0xffffff, [[left, bottom], [right, bottom], [right, top], [left, top]]);
    return;
  }
  const [a, b, c, d] = corners;
  const outward = new THREE.Vector3(...b).sub(new THREE.Vector3(...a))
    .cross(new THREE.Vector3(...d).sub(new THREE.Vector3(...a))).normalize().multiplyScalar(.00035).toArray();
  const p = (u, v, raised = false) => a.map((n, k) => THREE.MathUtils.lerp(
    THREE.MathUtils.lerp(n, b[k], u), THREE.MathUtils.lerp(d[k], c[k], u), v,
  ) + (raised ? outward[k] : 0));
  const rect = (l, btm, r, t, color, raised = false) =>
    emit([p(l, btm, raised), p(r, btm, raised), p(r, t, raised), p(l, t, raised)], color);
  const dash = (u, v, u2, v2, color, width = .055) =>
    emit([p(u, v, true), p(u2, v2, true), p(u2, v2 + width, true), p(u, v + width, true)], color);
  if (entry.type === "plate") {
    rect(0, 0, 1, .63, PAPER);
    rect(0, .63, 1, 1, entry.header);
    rect(.48, .23, .505, .31, entry.ink, true);
    // Low-poly connected lettering impression and Eastern-Arabic numeral strokes.
    const ink = entry.ink;
    rect(.57, .24, .89, .32, ink, true);
    dash(.63, .29, .67, .47, ink);
    dash(.78, .29, .82, .45, ink);
    rect(.72, .40, .74, .46, ink, true);
    dash(.12, .44, .155, .22, ink);
    dash(.155, .22, .19, .44, ink);
    dash(.24, .17, .277, .39, ink);
    dash(.277, .39, .31, .17, ink);
    dash(.355, .41, .387, .25, ink);
    dash(.387, .25, .43, .35, ink);
  } else {
    const field = entry.type === "taxi" ? 0xffe3a9 : entry.type === "police" ? 0x1d3557
      : entry.type === "delivery" ? 0x653d2c : 0x202931;
    const ink = entry.type === "taxi" ? INK : 0xf2e6c8;
    rect(0, 0, 1, .18, entry.type === "visor" ? 0xaa824c : field);
    rect(0, .18, 1, 1, field);
    rect(.15, .43, .83, .56, ink, true);
  }
}

export function createCairoDecalMaterial(name) {
  const material = new THREE.MeshStandardMaterial({ name, vertexColors: true, roughness: .73, metalness: 0 });
  bindCairoVehicleAtlas(material);
  return material;
}

export function createCairoDecalGeometry(entry, corners, material) {
  const positions = [], colors = [], uv = [];
  emitCairoVehicleDecal((points, tint, coordinates) => {
    const color = new THREE.Color(tint).toArray();
    for (const i of [0, 1, 2, 0, 2, 3]) {
      positions.push(...points[i]);
      colors.push(...color);
      if (coordinates) uv.push(...coordinates[i]);
    }
  }, corners, entry, Boolean(material.map));
  const geometry = new THREE.BufferGeometry()
    .setAttribute("position", new THREE.Float32BufferAttribute(positions, 3))
    .setAttribute("color", new THREE.Float32BufferAttribute(colors, 3));
  if (uv.length) geometry.setAttribute("uv", new THREE.Float32BufferAttribute(uv, 2));
  geometry.computeVertexNormals();
  return geometry;
}
