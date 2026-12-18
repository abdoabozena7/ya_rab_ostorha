import * as THREE from "three";
import { CEL_PALETTE } from "./cel-art-direction.js";
import { CEL_GLOBAL_UNIFORMS } from "./cel-shader.js";

export const DEFAULT_CINEMATIC_GRADE = Object.freeze({
  exposure: 0.82,
  contrast: 1.26,
  shadowToe: 0.085,
  highlightShoulder: 0.90,
  saturation: 0.62,
  shadowTint: Object.freeze([0.075, 0.102, 0.138]),
  highlightTint: Object.freeze([0.93, 0.88, 0.79]),
  vignette: 0.34,
  grain: 0.014,
  maxSpeedStreak: 0.022,
  maxChromaticFringe: 0.0026,
});

export const CITY_CLEAR_CINEMATIC_GRADE = Object.freeze({
  exposure: 1.12,
  contrast: 1.13,
  shadowToe: 0.020,
  highlightShoulder: 0.62,
  saturation: 0.78,
  warmSplit: 0.08,
  coolShadows: 0.06,
  shadowTint: Object.freeze([0.095, 0.112, 0.136]),
  highlightTint: Object.freeze([0.97, 0.94, 0.88]),
  vignette: 0.18,
  grain: 0.009,
  maxSpeedStreak: 0.020,
  maxChromaticFringe: 0.0022,
});

const LUMA_R = 0.2126;
const LUMA_G = 0.7152;
const LUMA_B = 0.0722;

function clamp(value, min, max) {
  if (!Number.isFinite(value)) return min;
  return value < min ? min : value > max ? max : value;
}

function mix(a, b, t) {
  return a + (b - a) * t;
}

function smoothstep(edge0, edge1, x) {
  const span = edge1 - edge0;
  if (Math.abs(span) <= 1e-8) return x >= edge1 ? 1 : 0;
  const t = clamp((x - edge0) / span, 0, 1);
  return t * t * (3 - 2 * t);
}

function sanitizeTint(tint, fallback) {
  if (!Array.isArray(tint) || tint.length < 3) return fallback;
  return [
    clamp(Number(tint[0]), 0, 2),
    clamp(Number(tint[1]), 0, 2),
    clamp(Number(tint[2]), 0, 2),
  ];
}

function resolveGradeConfig(config = DEFAULT_CINEMATIC_GRADE) {
  if (!config || config === DEFAULT_CINEMATIC_GRADE) return DEFAULT_CINEMATIC_GRADE;
  return {
    exposure: clamp(config.exposure ?? DEFAULT_CINEMATIC_GRADE.exposure, 0, 4),
    contrast: clamp(config.contrast ?? DEFAULT_CINEMATIC_GRADE.contrast, 0.5, 3),
    shadowToe: clamp(config.shadowToe ?? DEFAULT_CINEMATIC_GRADE.shadowToe, 0, 0.5),
    highlightShoulder: clamp(
      config.highlightShoulder ?? DEFAULT_CINEMATIC_GRADE.highlightShoulder,
      0,
      2,
    ),
    saturation: clamp(config.saturation ?? DEFAULT_CINEMATIC_GRADE.saturation, 0, 2),
    warmSplit: clamp(config.warmSplit ?? 0.08, 0, 1),
    coolShadows: clamp(config.coolShadows ?? 0.06, 0, 1),
    shadowTint: sanitizeTint(config.shadowTint, DEFAULT_CINEMATIC_GRADE.shadowTint),
    highlightTint: sanitizeTint(config.highlightTint, DEFAULT_CINEMATIC_GRADE.highlightTint),
    vignette: clamp(config.vignette ?? DEFAULT_CINEMATIC_GRADE.vignette, 0, 1),
    grain: clamp(config.grain ?? DEFAULT_CINEMATIC_GRADE.grain, 0, 0.25),
    maxSpeedStreak: clamp(
      config.maxSpeedStreak ?? config.streak ?? DEFAULT_CINEMATIC_GRADE.maxSpeedStreak,
      0,
      0.2,
    ),
    maxChromaticFringe: clamp(
      config.maxChromaticFringe ?? config.fringe ?? DEFAULT_CINEMATIC_GRADE.maxChromaticFringe,
      0,
      0.05,
    ),
    glowGain: clamp(config.glowGain ?? 0.0, 0, 0.12),
    rainDrops: clamp(config.rainDrops ?? 0.0, 0, 1.0),
  };
}

function hash12(x, y) {
  let px = (x * 0.1031) % 1;
  let py = (y * 0.1031) % 1;
  let pz = px;
  if (px < 0) px += 1;
  if (py < 0) py += 1;
  if (pz < 0) pz += 1;
  const d = px * (py + 33.33) + py * (pz + 33.33) + pz * (px + 33.33);
  px += d;
  py += d;
  pz += d;
  const f = ((px + py) * pz) % 1;
  return f < 0 ? f + 1 : f;
}

function evaluateFilmicToneScalar(v, cfg) {
  const x = Math.max(0, v * cfg.exposure);
  const xc = clamp(x, 0, 1);

  const pivot = 0.42;
  const gamma = Math.max(0.5, 1 + (cfg.contrast - 1) * 2.35);
  const up = Math.pow(Math.max(xc, 1e-5) / pivot, gamma);
  const dn = Math.pow(Math.max(1 - xc, 1e-5) / (1 - pivot), gamma);
  let curved = xc <= 0 ? 0 : xc >= 1 ? 1 : (pivot * up) / Math.max(pivot * up + (1 - pivot) * dn, 1e-6);
  if (x > 1) curved += x - 1;

  if (cfg.shadowToe > 0) {
    const toeMask = 1 - smoothstep(0.0, 0.42, curved);
    const crushed = (curved * curved) / Math.max(curved + cfg.shadowToe, 1e-5);
    curved = mix(curved, crushed, toeMask * 0.72);
  }

  if (cfg.highlightShoulder > 0) {
    curved = curved / (1 + curved * cfg.highlightShoulder * 0.37);
  }

  return clamp(curved, 0, 1);
}

function softShoulderChannel(c, highlightShoulder) {
  const ex = Math.max(c - 0.78, 0);
  const shK = Math.max(0.2, highlightShoulder) * 2.2;
  return Math.min(c, 0.78) + (0.22 * ex * shK) / (1 + ex * shK);
}

function freezeFocus(focusUv) {
  return Number.isFinite(focusUv?.x) && Number.isFinite(focusUv?.y)
    ? [clamp(focusUv.x, 0, 1), clamp(focusUv.y, 0, 1)]
    : [.5, .5];
}

/**
 * Pure CPU reference implementation of the single-pass cinematic color grade.
 * Matches the GLSL fragment shader math on 0..1 sRGB inputs -> 0..1 sRGB outputs.
 * Pass state.sampleScene([u, v]) to evaluate the ripple against nonuniform input.
 */
export function evaluateCinematicGradePixel(
  rgb,
  uv = [0.5, 0.5],
  state = {},
  config = DEFAULT_CINEMATIC_GRADE,
) {
  const src = Array.isArray(rgb) ? rgb : [0, 0, 0];
  let r = clamp(Number(src[0]), 0, 1);
  let g = clamp(Number(src[1]), 0, 1);
  let b = clamp(Number(src[2]), 0, 1);

  if (state && state.enabled === false) {
    return [r, g, b];
  }

  const cfg = resolveGradeConfig(config);
  const u = Array.isArray(uv) && Number.isFinite(uv[0]) ? uv[0] : 0.5;
  const v = Array.isArray(uv) && Number.isFinite(uv[1]) ? uv[1] : 0.5;
  const timeFreeze = clamp(state?.timeFreeze, 0, 1);
  const distortion = state?.reducedMotion || state?.lensEffects === false ? 0 : clamp(state?.temporalDistortion, 0, 1);
  if (distortion > 0 && typeof state.sampleScene === "function") {
    const [fx, fy] = freezeFocus(state.focusUv);
    const dx = u - fx, dy = v - fy, radius = Math.hypot(dx * 1.25, dy);
    const ring = Math.exp(-(((radius - (.23 + .20 * distortion)) / .14) ** 2));
    const zoom = distortion * (.008 + .022 * ring);
    const fringe = distortion * (.002 + .006 * ring);
    const sample = offset => state.sampleScene([clamp(u + dx * offset, .001, .999), clamp(v + dy * offset, .001, .999)]);
    const center = sample(-zoom);
    r = clamp(mix(Number(center?.[0]), Number(sample(-zoom + fringe)?.[0]), distortion), 0, 1);
    g = clamp(Number(center?.[1]), 0, 1);
    b = clamp(mix(Number(center?.[2]), Number(sample(-zoom - fringe)?.[2]), distortion), 0, 1);
  }

  // 1. Selective saturation: mute washed pastels/greens while keeping emergency strobes & warm practicals
  const Y = LUMA_R * r + LUMA_G * g + LUMA_B * b;
  const redBlueAccent = clamp(Math.max(r - g, b - g) * 1.6, 0.0, 1.0);
  const greenExcess = clamp(g - Math.max(r, b) * 0.85, 0.0, 1.0);
  const effSat = clamp(cfg.saturation + 0.22 * redBlueAccent - 0.18 * greenExcess, 0.35, 0.92);
  r = mix(Y, r, effSat);
  g = mix(Y, g, effSat);
  b = mix(Y, b, effSat);

  // 2. Moody cinema exposure + S-curve around 0.42 + shadow toe + soft highlight shoulder
  const peak = Math.max(r, g, b);
  const toneIn = mix(Y, peak, 0.50 * redBlueAccent);
  const gain = toneIn > 1e-5 ? evaluateFilmicToneScalar(toneIn, cfg) / toneIn : 0;
  r *= gain;
  g *= gain;
  b *= gain;

  // 3. Split-toning: cool charcoal-slate shadows + gentle warm silver-tungsten highlights
  const Y1 = clamp(LUMA_R * r + LUMA_G * g + LUMA_B * b, 0, 1);
  const shadowWeight = (1 - Y1) * (1 - Y1) * 0.22;
  const hiMask = smoothstep(0.45, 0.95, Y1) * 0.12;
  r = mix(r, cfg.shadowTint[0], shadowWeight) * mix(1, cfg.highlightTint[0], hiMask);
  g = mix(g, cfg.shadowTint[1], shadowWeight) * mix(1, cfg.highlightTint[1], hiMask);
  b = mix(b, cfg.shadowTint[2], shadowWeight) * mix(1, cfg.highlightTint[2], hiMask);

  r = softShoulderChannel(r, cfg.highlightShoulder);
  g = softShoulderChannel(g, cfg.highlightShoulder);
  b = softShoulderChannel(b, cfg.highlightShoulder);

  // 4. Anamorphic oval optical lens vignette
  const dx = (u - 0.5) * 1.12 * 2.0;
  const dy = (v - 0.5) * 0.94 * 2.0;
  const vig = 1.0 - cfg.vignette * smoothstep(0.38, 1.38, Math.hypot(dx, dy));
  r *= vig;
  g *= vig;
  b *= vig;

  // 5. Optional deterministic 35mm micro-grain when an explicit animation timestamp is provided
  const reducedMotion = Boolean(state?.reducedMotion);
  if (!reducedMotion && cfg.grain > 0 && Number.isFinite(state?.timeS)) {
    const t = ((state.timeS % 120) + 120) % 120;
    const n = hash12(u * 1920 + t * 71.7, v * 1080 + t * 37.3) - 0.5;
    const envelope = smoothstep(0.01, 0.20, Y1) * (1 - 0.30 * Y1);
    const delta = n * cfg.grain * envelope;
    r += delta;
    g += delta;
    b += delta;
  }

  if (timeFreeze > 0) {
    const [fx, fy] = freezeFocus(state.focusUv);
    const surround = smoothstep(.10, .38, Math.hypot((u - fx) * 1.25, v - fy));
    const desat = .65 * mix(.30, 1, surround);
    const luma = clamp(LUMA_R * r + LUMA_G * g + LUMA_B * b, 0, 1);
    const split = smoothstep(.16, .76, luma);
    const shade = (1 - .09 * mix(.35, 1, surround)) *
      (1 - .22 * smoothstep(.38, 1.38, Math.hypot(dx, dy)) * surround);
    r = mix(r, mix(r, luma, desat) * mix(.82, .96, split) * shade, timeFreeze);
    g = mix(g, mix(g, luma, desat) * mix(.94, 1.01, split) * shade, timeFreeze);
    b = mix(b, mix(b, luma, desat) * mix(1.16, 1.06, split) * shade, timeFreeze);
  }

  return [clamp(r, 0, 1), clamp(g, 0, 1), clamp(b, 0, 1)];
}

const VERTEX_SHADER = /* glsl */ `
varying vec2 vUv;

void main() {
  vUv = uv;
  gl_Position = vec4(position.xy, 0.0, 1.0);
}
`;

const FRAGMENT_SHADER = /* glsl */ `
uniform sampler2D tDiffuse;
uniform sampler2D tDepth;
uniform float uHasDepth;
uniform float uCameraNear;
uniform float uCameraFar;
uniform float uIsOrthographic;
uniform float uExposure;
uniform float uContrast;
uniform float uShadowToe;
uniform float uHighlightShoulder;
uniform float uSaturation;
uniform float uWarmSplit;
uniform float uCoolShadows;
uniform vec3 uShadowTint;
uniform vec3 uHighlightTint;
uniform float uVignette;
uniform float uGrain;
uniform float uStreak;
uniform float uFringe;
uniform vec2 uCenter;
uniform float uTime;
uniform float uLinearInput;
uniform float uFilmGrade;
uniform float uEdgeSmoothing;
uniform vec2 uTexelSize;
uniform float uCelMode;
uniform float uOutlineStrength;
uniform vec3 uInkColor;
uniform vec3 uCelShadowTint;
uniform vec3 uCelHighlightTint;
uniform float uSpeedLines;
uniform float uNitroBoost;
uniform float uImpactFlash;
uniform float uGlowGain;
uniform float uDriverRain;
uniform float uTimeFreeze;
uniform float uTemporalDistortion;
uniform vec2 uFreezeFocus;

varying vec2 vUv;

const vec3 LUMA_WEIGHTS = vec3(0.2126, 0.7152, 0.0722);

vec3 linearToSrgbSafe(vec3 c) {
  vec3 safe = max(c, vec3(0.0));
  vec3 safeHi = max(safe, vec3(0.0031308));
  vec3 hi = pow(safeHi, vec3(1.0 / 2.4)) * 1.055 - vec3(0.055);
  vec3 lo = safe * 12.92;
  return clamp(mix(hi, lo, vec3(lessThanEqual(safe, vec3(0.0031308)))), 0.0, 1.0);
}

vec3 quickPerceptualRgb(vec3 rawColor) {
  vec3 c = max(rawColor, vec3(0.0));
  if (uLinearInput > 0.5) {
    return clamp(sqrt(c / (vec3(1.0) + c)), 0.0, 1.0);
  }
  return clamp(c, 0.0, 1.0);
}

float hash12(vec2 p) {
  vec3 p3 = fract(vec3(p.xyx) * 0.1031);
  p3 += dot(p3, p3.yzx + 33.33);
  return fract((p3.x + p3.y) * p3.z);
}

float linearizeDepthSample(float depthSample) {
  float d = clamp(depthSample, 0.0, 1.0);
  if (uIsOrthographic > 0.5) {
    return mix(uCameraNear, uCameraFar, d);
  }
  float zNdc = d * 2.0 - 1.0;
  float denom = max(uCameraFar + uCameraNear - zNdc * (uCameraFar - uCameraNear), 1e-5);
  return (2.0 * uCameraNear * uCameraFar) / denom;
}

float evaluateFilmicToneScalar(float v) {
  float x = max(0.0, v * uExposure);
  float xc = clamp(x, 0.0, 1.0);

  const float pivot = 0.42;
  float gamma = max(0.5, 1.0 + (uContrast - 1.0) * 2.35);
  float up = pow(max(xc, 1e-5) / pivot, gamma);
  float dn = pow(max(1.0 - xc, 1e-5) / (1.0 - pivot), gamma);
  float curved = (xc <= 0.0)
    ? 0.0
    : ((xc >= 1.0) ? 1.0 : (pivot * up) / max(pivot * up + (1.0 - pivot) * dn, 1e-6));
  if (x > 1.0) curved += (x - 1.0);

  if (uShadowToe > 0.0) {
    float toeMask = 1.0 - smoothstep(0.0, 0.42, curved);
    float crushed = (curved * curved) / max(curved + uShadowToe, 1e-5);
    curved = mix(curved, crushed, toeMask * 0.72);
  }

  if (uHighlightShoulder > 0.0) {
    curved = curved / (1.0 + curved * uHighlightShoulder * 0.37);
  }

  return clamp(curved, 0.0, 1.0);
}

float edgeLuma(vec3 color) {
  float luma = max(dot(max(color, vec3(0.0)), LUMA_WEIGHTS), 0.0);
  return uLinearInput > 0.5 ? sqrt(luma / (1.0 + luma)) : clamp(luma, 0.0, 1.0);
}

vec2 edgeSmoothingOffset(vec2 uv, vec3 center) {
  vec2 dx = vec2(uTexelSize.x, 0.0);
  vec2 dy = vec2(0.0, uTexelSize.y);
  float lumaM = edgeLuma(center);
  float lumaW = edgeLuma(texture2D(tDiffuse, uv - dx).rgb);
  float lumaE = edgeLuma(texture2D(tDiffuse, uv + dx).rgb);
  float lumaS = edgeLuma(texture2D(tDiffuse, uv - dy).rgb);
  float lumaN = edgeLuma(texture2D(tDiffuse, uv + dy).rgb);
  float lumaMin = min(lumaM, min(min(lumaW, lumaE), min(lumaS, lumaN)));
  float lumaMax = max(lumaM, max(max(lumaW, lumaE), max(lumaS, lumaN)));
  float range = lumaMax - lumaMin;
  if (range < max(0.0312, lumaMax * 0.125)) return vec2(0.0);

  float lumaNW = edgeLuma(texture2D(tDiffuse, uv + vec2(-uTexelSize.x, uTexelSize.y)).rgb);
  float lumaNE = edgeLuma(texture2D(tDiffuse, uv + uTexelSize).rgb);
  float lumaSW = edgeLuma(texture2D(tDiffuse, uv - uTexelSize).rgb);
  float lumaSE = edgeLuma(texture2D(tDiffuse, uv + vec2(uTexelSize.x, -uTexelSize.y)).rgb);

  float edgeHorz = abs((0.25 * lumaNW) + (-0.5 * lumaN) + (0.25 * lumaNE))
                 + abs((0.50 * lumaW ) + (-1.0 * lumaM) + (0.50 * lumaE ))
                 + abs((0.25 * lumaSW) + (-0.5 * lumaS) + (0.25 * lumaSE));
  float edgeVert = abs((0.25 * lumaNW) + (-0.5 * lumaW) + (0.25 * lumaSW))
                 + abs((0.50 * lumaN ) + (-1.0 * lumaM) + (0.50 * lumaS ))
                 + abs((0.25 * lumaNE) + (-0.5 * lumaE) + (0.25 * lumaSE));
  bool isHorz = edgeHorz >= edgeVert;

  float lumaNeg = isHorz ? lumaS : lumaW;
  float lumaPos = isHorz ? lumaN : lumaE;
  float gradNeg = abs(lumaNeg - lumaM);
  float gradPos = abs(lumaPos - lumaM);
  bool pairPos = gradPos >= gradNeg;
  float stepSign = pairPos ? 1.0 : -1.0;
  float gradScaled = 0.25 * max(gradPos, gradNeg);
  float lumaPairAvg = 0.5 * ((pairPos ? lumaPos : lumaNeg) + lumaM);

  vec2 normalStep = isHorz ? vec2(0.0, stepSign * uTexelSize.y) : vec2(stepSign * uTexelSize.x, 0.0);
  vec2 tangentStep = isHorz ? vec2(uTexelSize.x, 0.0) : vec2(0.0, uTexelSize.y);
  vec2 uvEdge = uv + normalStep * 0.5;

  // 9-tap directional FXAA span walk along the edge tangent (+/-1.0, +/-2.0, +/-3.5, +/-5.0 texels)
  float distNeg = 5.0;
  float distPos = 5.0;
  float endNeg = 0.0;
  float endPos = 0.0;
  bool doneNeg = false;
  bool donePos = false;

  for (int i = 0; i < 4; i++) {
    float stepDist = (i == 0) ? 1.0 : ((i == 1) ? 2.0 : ((i == 2) ? 3.5 : 5.0));
    if (!doneNeg) {
      endNeg = edgeLuma(texture2D(tDiffuse, uvEdge - tangentStep * stepDist).rgb) - lumaPairAvg;
      if (abs(endNeg) >= gradScaled) {
        distNeg = stepDist;
        doneNeg = true;
      }
    }
    if (!donePos) {
      endPos = edgeLuma(texture2D(tDiffuse, uvEdge + tangentStep * stepDist).rgb) - lumaPairAvg;
      if (abs(endPos) >= gradScaled) {
        distPos = stepDist;
        donePos = true;
      }
    }
  }

  float minDist = min(distNeg, distPos);
  float spanLen = max(distNeg + distPos, 1e-4);
  float endNearest = (distNeg < distPos) ? endNeg : endPos;
  bool centerDarker = (lumaM - lumaPairAvg) < 0.0;
  bool goodSpan = (endNearest < 0.0) != centerDarker;
  float spanOffset = goodSpan ? (0.5 - minDist / spanLen) : 0.0;

  float lumaAvg = (2.0 * (lumaN + lumaS + lumaW + lumaE) + (lumaNW + lumaNE + lumaSW + lumaSE)) / 12.0;
  float subpix = clamp(abs(lumaAvg - lumaM) / range, 0.0, 1.0);
  float subpixBlend = smoothstep(0.0, 1.0, subpix);
  subpixBlend = subpixBlend * subpixBlend * 0.75;

  return normalStep * max(spanOffset, subpixBlend * 0.5);
}

vec3 sampleSceneRadial(vec2 uv) {
if (uEdgeSmoothing < 0.5 && uStreak <= 1e-5 && uFringe <= 1e-5) {
  return texture2D(tDiffuse, uv).rgb;
}
  vec2 radialVec = uCenter - uv;
  float radialDist = length(radialVec);
  float edgeWeight = smoothstep(0.30, 0.96, radialDist);
  float streakScale = uCelMode > 0.5 ? 0.78 : 1.0;
  float fringeScale = uCelMode > 0.5 ? 0.30 : 1.0;
  float streakAmt = uStreak * streakScale * edgeWeight;
  float fringeAmt = uFringe * fringeScale * edgeWeight;
  bool noLensShift = streakAmt <= 1e-5 && fringeAmt <= 1e-5;

if (uEdgeSmoothing < 0.5 && noLensShift) {
  return texture2D(tDiffuse, uv).rgb;
}
  if (uEdgeSmoothing > 0.5) {
    vec3 center = texture2D(tDiffuse, uv).rgb;
    vec2 offset = edgeSmoothingOffset(uv, center);
    if (noLensShift && offset == vec2(0.0)) return center;
    uv += offset;
  }
  if (noLensShift) {
    return texture2D(tDiffuse, uv).rgb;
  }

  vec2 dir = radialDist > 1e-5 ? (radialVec / radialDist) : vec2(0.0);
  vec2 fringeShift = dir * fringeAmt;

  // 5-tap peripheral radial zoom streak toward dynamic vanishing center + subtle R/B dispersion
  vec2 uv0 = clamp(uv, 0.001, 0.999);
  vec2 uv1 = clamp(uv + dir * (streakAmt * 0.25), 0.001, 0.999);
  vec2 uv2 = clamp(uv + dir * (streakAmt * 0.50), 0.001, 0.999);
  vec2 uv3 = clamp(uv + dir * (streakAmt * 0.75), 0.001, 0.999);
  vec2 uv4 = clamp(uv + dir * streakAmt, 0.001, 0.999);

  float r0 = texture2D(tDiffuse, clamp(uv0 + fringeShift, 0.001, 0.999)).r;
  float g0 = texture2D(tDiffuse, uv0).g;
  float b0 = texture2D(tDiffuse, clamp(uv0 - fringeShift, 0.001, 0.999)).b;
  vec3 c0 = vec3(r0, g0, b0);

  vec3 c1 = texture2D(tDiffuse, uv1).rgb;
  vec3 c2 = texture2D(tDiffuse, uv2).rgb;
  vec3 c3 = texture2D(tDiffuse, uv3).rgb;
  vec3 c4 = texture2D(tDiffuse, uv4).rgb;

  return c0 * 0.30 + c1 * 0.24 + c2 * 0.20 + c3 * 0.15 + c4 * 0.11;
}

float evaluateGraphicNovelOutline(vec2 uv) {
  if (uOutlineStrength <= 0.001) return 0.0;

  vec2 tx = uTexelSize;
  vec2 uvNW = clamp(uv + vec2(-tx.x,  tx.y), 0.0005, 0.9995);
  vec2 uvN  = clamp(uv + vec2( 0.0,   tx.y), 0.0005, 0.9995);
  vec2 uvNE = clamp(uv + vec2( tx.x,  tx.y), 0.0005, 0.9995);
  vec2 uvW  = clamp(uv + vec2(-tx.x,  0.0 ), 0.0005, 0.9995);
  vec2 uvE  = clamp(uv + vec2( tx.x,  0.0 ), 0.0005, 0.9995);
  vec2 uvSW = clamp(uv + vec2(-tx.x, -tx.y), 0.0005, 0.9995);
  vec2 uvS  = clamp(uv + vec2( 0.0,  -tx.y), 0.0005, 0.9995);
  vec2 uvSE = clamp(uv + vec2( tx.x, -tx.y), 0.0005, 0.9995);

  // 3x3 Sobel luma + chroma discontinuities for crisp architectural/window/panel ink lines
  vec3 cNW = quickPerceptualRgb(texture2D(tDiffuse, uvNW).rgb);
  vec3 cN  = quickPerceptualRgb(texture2D(tDiffuse, uvN ).rgb);
  vec3 cNE = quickPerceptualRgb(texture2D(tDiffuse, uvNE).rgb);
  vec3 cW  = quickPerceptualRgb(texture2D(tDiffuse, uvW ).rgb);
  vec3 cE  = quickPerceptualRgb(texture2D(tDiffuse, uvE ).rgb);
  vec3 cSW = quickPerceptualRgb(texture2D(tDiffuse, uvSW).rgb);
  vec3 cS  = quickPerceptualRgb(texture2D(tDiffuse, uvS ).rgb);
  vec3 cSE = quickPerceptualRgb(texture2D(tDiffuse, uvSE).rgb);

  vec3 gxRgb = ((cNE + 2.0 * cE + cSE) - (cNW + 2.0 * cW + cSW)) * 0.25;
  vec3 gyRgb = ((cNW + 2.0 * cN + cNE) - (cSW + 2.0 * cS + cSE)) * 0.25;
  float lumaSobel = length(vec2(dot(gxRgb, LUMA_WEIGHTS), dot(gyRgb, LUMA_WEIGHTS)));
  float chromaSobel = length(vec2(length(gxRgb), length(gyRgb))) * 0.52;
  float colorMetric = max(lumaSobel, chromaSobel);

  if (uHasDepth < 0.5) {
    return clamp(smoothstep(0.20, 0.48, colorMetric) * uOutlineStrength * 0.84, 0.0, 0.92);
  }

  // 3x3 Sobel + perspective-affine 1/viewZ Laplacian so silhouettes ink boldly while flat grazing roads stay clean
  float zM  = linearizeDepthSample(texture2D(tDepth, uv  ).x);
  float zNW = linearizeDepthSample(texture2D(tDepth, uvNW).x);
  float zN  = linearizeDepthSample(texture2D(tDepth, uvN ).x);
  float zNE = linearizeDepthSample(texture2D(tDepth, uvNE).x);
  float zW  = linearizeDepthSample(texture2D(tDepth, uvW ).x);
  float zE  = linearizeDepthSample(texture2D(tDepth, uvE ).x);
  float zSW = linearizeDepthSample(texture2D(tDepth, uvSW).x);
  float zS  = linearizeDepthSample(texture2D(tDepth, uvS ).x);
  float zSE = linearizeDepthSample(texture2D(tDepth, uvSE).x);

  float zNear = min(
    zM,
    min(min(min(zNW, zN), min(zNE, zW)), min(min(zE, zSW), min(zS, zSE)))
  );

  float iM  = 1.0 / max(zM,  1e-3);
  float iNW = 1.0 / max(zNW, 1e-3);
  float iN  = 1.0 / max(zN,  1e-3);
  float iNE = 1.0 / max(zNE, 1e-3);
  float iW  = 1.0 / max(zW,  1e-3);
  float iE  = 1.0 / max(zE,  1e-3);
  float iSW = 1.0 / max(zSW, 1e-3);
  float iS  = 1.0 / max(zS,  1e-3);
  float iSE = 1.0 / max(zSE, 1e-3);

  float dGx = ((iNE + 2.0 * iE + iSE) - (iNW + 2.0 * iW + iSW)) * 0.25;
  float dGy = ((iNW + 2.0 * iN + iNE) - (iSW + 2.0 * iS + iSE)) * 0.25;
  float depthSobel = zNear * length(vec2(dGx, dGy));

  float lapX = abs((iNW + 2.0 * iW + iSW) + (iNE + 2.0 * iE + iSE) - 2.0 * (iN + 2.0 * iM + iS)) * 0.25;
  float lapY = abs((iNW + 2.0 * iN + iNE) + (iSW + 2.0 * iS + iSE) - 2.0 * (iW + 2.0 * iM + iE)) * 0.25;
  float lapDiag = max(abs(iNW + iSE - 2.0 * iM), abs(iNE + iSW - 2.0 * iM)) * 0.65;
  float planeBreak = zNear * max(length(vec2(lapX, lapY)), lapDiag);

  float silhouetteMetric = min(depthSobel, planeBreak * 1.35);
  // Strongest silhouette outlines on foreground/midground gameplay actors; softer recession on distant background blocks
  float distWeight = mix(1.0, 0.26, smoothstep(42.0, 155.0, zNear));
  float depthEdge = smoothstep(0.082, 0.195, silhouetteMetric) * distWeight;

  // Suppress internal color-Sobel clutter on flat roads, ground shadows, crosswalks, and distant building facades
  float nearEntityFocus = 1.0 - smoothstep(10.0, 26.0, zNear);
  float internalEdge = smoothstep(0.54, 0.88, colorMetric) * nearEntityFocus * 0.15;
  return clamp(max(depthEdge * 0.88, internalEdge) * uOutlineStrength, 0.0, 0.86);
}

vec3 evaluateNeutralLinearToSrgb(vec3 rawSample) {
  if (uLinearInput <= 0.5) {
    return clamp(rawSample, 0.0, 1.0);
  }
  vec3 x = max(rawSample * uExposure, vec3(0.0));
  const float knee = 0.72;
  vec3 over = max(x - vec3(knee), vec3(0.0));
  vec3 compressed = min(x, vec3(knee)) + (0.40 * over * 1.35) / (vec3(0.40) + over * 1.35);
  return linearToSrgbSafe(compressed);
}

vec3 evaluateVibrantCelGrade(vec3 rawSample) {
  // Single-pass #DRIVE HDR filmic tone curve + split-toning + restrained vignette.
  // Protects saturated red (R > 2*G) & blue (B > 1.8*G) emergency lightbars from orange shoulder wash,
  // and keeps 0.06..0.12 linear road values open with crisp >=2.4:1 cast-shadow contrast.
  float redEmergency = smoothstep(0.0, 0.25, rawSample.r - 2.0 * rawSample.g) * smoothstep(0.16, 0.55, rawSample.r);
  float blueEmergency = smoothstep(0.0, 0.25, rawSample.b - 1.8 * rawSample.g) * smoothstep(0.16, 0.55, rawSample.b);
  float strobeGuard = clamp(max(redEmergency, blueEmergency), 0.0, 1.0);

  vec3 srgb;
  if (uLinearInput > 0.5) {
    vec3 x = max(rawSample * uExposure, vec3(0.0));
    float shK = 0.75 + max(0.15, uHighlightShoulder) * 1.8;
    const float knee = 0.72;
    vec3 over = max(x - vec3(knee), vec3(0.0));
    vec3 compPerCh = min(x, vec3(knee)) + (0.40 * over * shK) / (vec3(0.40) + over * shK);
    float peakX = max(max(x.r, x.g), max(x.b, 1e-5));
    float peakOver = max(peakX - knee, 0.0);
    float peakComp = min(peakX, knee) + (0.40 * peakOver * shK) / (0.40 + peakOver * shK);
    float ratioScale = peakComp / peakX;
    vec3 compStrobe = vec3(
      redEmergency > blueEmergency ? peakComp : x.r * ratioScale * 0.55,
      x.g * ratioScale * (redEmergency > blueEmergency ? 0.45 : 0.72),
      blueEmergency >= redEmergency ? peakComp : x.b * ratioScale * 0.55
    );
    vec3 compressedLin = mix(compPerCh, compStrobe, strobeGuard * 0.90);
    srgb = linearToSrgbSafe(compressedLin);
  } else {
    srgb = clamp(rawSample * uExposure, 0.0, 1.0);
  }

  float Y0 = clamp(dot(srgb, LUMA_WEIGHTS), 0.0, 1.0);
  float chromaBoost = clamp(max(srgb.r - srgb.g, srgb.b - srgb.g) * 1.2, 0.0, 1.0);
  float effSat = mix(clamp(uSaturation + 0.08 * chromaBoost, 0.72, 1.06), 1.08, strobeGuard);
  vec3 c = clamp(mix(vec3(Y0), srgb, effSat), 0.0, 1.0);

  const float pivot = 0.45;
  float gamma = max(0.65, 1.0 + (uContrast - 1.0) * 1.02);
  float Y1 = clamp(dot(c, LUMA_WEIGHTS), 0.0, 1.0);
  float curvedY = Y1;
  if (Y1 > 1e-5 && Y1 < 0.99999) {
    float up = pow(Y1 / pivot, gamma);
    float dn = pow((1.0 - Y1) / (1.0 - pivot), gamma);
    curvedY = (pivot * up) / max(pivot * up + (1.0 - pivot) * dn, 1e-6);
  }
  if (uShadowToe > 0.0) {
    float tm = 1.0 - smoothstep(0.0, 0.16, curvedY);
    float softToe = uShadowToe * 0.35;
    curvedY = mix(curvedY, (curvedY * curvedY) / max(curvedY + softToe, 1e-5), tm * 0.22);
  }
  float gain = Y1 > 1e-5 ? (curvedY / Y1) : 1.0;
  c = clamp(c * gain, 0.0, 1.08);

  float Y2 = clamp(dot(c, LUMA_WEIGHTS), 0.0, 1.0);
  float shWeight = pow(1.0 - Y2, 3.0) * (0.03 + uCoolShadows * 0.55) * (1.0 - strobeGuard);
  float hiWeight = smoothstep(0.42, 0.94, Y2) * (0.06 + uWarmSplit * 0.95) * (1.0 - strobeGuard);
  vec3 shadowTarget = max(uShadowTint * 1.15, uCelShadowTint * 0.15);
  c = mix(c, shadowTarget, shWeight);
  c *= mix(vec3(1.0), mix(uHighlightTint, uCelHighlightTint, 0.12), hiWeight);

  vec3 hiOver = max(c - vec3(0.85), vec3(0.0));
  vec3 rolledHi = min(c, vec3(0.85)) + (0.115 * hiOver * 2.0) / (vec3(0.115) + hiOver * 2.0);
  c = mix(rolledHi, min(c, vec3(0.99)), strobeGuard * 0.88);

  vec2 d = (vUv - 0.5) * vec2(1.12, 0.96) * 2.0;
  float vigMask = smoothstep(0.32, 1.26, length(d));
  vec3 warmDarkFrame = vec3(0.052, 0.040, 0.033);
  c = mix(c, warmDarkFrame * (0.20 + 0.72 * Y2), clamp(uVignette * 1.55 * vigMask, 0.0, 0.52));

  if (uGrain > 0.0) {
    float t = mod(uTime, 120.0);
    float n = hash12(vUv * vec2(1920.0, 1080.0) + vec2(t * 71.7, t * 37.3)) - 0.5;
    float envelope = smoothstep(0.01, 0.22, Y2) * (1.0 - 0.35 * Y2);
    c += vec3(n * uGrain * envelope);
  }

  return clamp(c, 0.0, 1.0);
}

vec3 applyAnimeActionOverlays(vec3 baseCol) {
  vec3 col = baseCol;
  vec2 polarVec = (vUv - uCenter) * vec2(1.65, 1.45);
  float radialDist = length(polarVec);

  // Subtle #DRIVE peripheral air-stream velocity streaks above 55 km/h (strictly radialDist > 0.62)
  if (uSpeedLines > 0.001 && radialDist > 0.62) {
    float theta = atan(polarVec.y, polarVec.x);
    const float SECTORS = 112.0;
    float normAngle = (theta + 3.14159265) / 6.28318530;
    float sectorIdx = floor(normAngle * SECTORS);
    float sectorFrac = fract(normAngle * SECTORS);
    float animTick = floor(uTime * 20.0);

    float h1 = hash12(vec2(sectorIdx, animTick));
    float h2 = hash12(vec2(sectorIdx * 1.73 + 19.0, animTick));
    float activeThreshold = mix(0.90, 0.74, clamp(uSpeedLines, 0.0, 1.0));

    if (h1 > activeThreshold) {
      float tipRadius = mix(0.62, 0.84, h2);
      if (radialDist > tipRadius) {
        float radialProg = clamp((radialDist - tipRadius) / max(1.10 - tipRadius, 0.12), 0.0, 1.0);
        float halfWidth = mix(0.014, 0.068, radialProg);
        float angularProfile = 1.0 - smoothstep(halfWidth * 0.45, halfWidth, abs(sectorFrac - 0.5));
        float radialFade = smoothstep(0.0, 0.22, radialProg) * (1.0 - smoothstep(0.82, 1.0, radialProg) * 0.35);
        float lineAlpha = angularProfile * radialFade * (0.07 + 0.16 * uSpeedLines);

        vec3 warmAirStreak = vec3(1.0, 0.96, 0.86);
        vec3 nitroGold = mix(vec3(1.0, 0.80, 0.36), vec3(1.0, 0.98, 0.90), step(0.55, h2));
        vec3 lineColor = mix(warmAirStreak, nitroGold, clamp(uNitroBoost * 0.85, 0.0, 1.0));
        col = mix(col, lineColor, clamp(lineAlpha, 0.0, 0.24));
      }
    }
  }

  // Expressive Impact Comic Flash (subtle crisp rimmed radial burst on impactPulse > 0.15)
  if (uImpactFlash > 0.001 && radialDist > 0.60) {
    float theta = atan(polarVec.y, polarVec.x);
    float burstIdx = floor(((theta + 3.14159265) / 6.28318530) * 52.0);
    float burstTick = floor(uTime * 24.0);
    float burstRadius = mix(0.66, 0.85, hash12(vec2(burstIdx, burstTick)));
    float rimStep = smoothstep(burstRadius - 0.045, burstRadius + 0.025, radialDist);
    vec3 impactHue = mix(
      vec3(1.0, 0.33, 0.27),
      vec3(1.0, 0.93, 0.64),
      smoothstep(burstRadius, 1.05, radialDist)
    );
    col = mix(col, impactHue, clamp(rimStep * uImpactFlash * 0.46, 0.0, 0.55));
  }

  return clamp(col, 0.0, 1.0);
}

vec3 evaluateFiveTapHighlightGlow(vec2 uv, vec3 centerRaw) {
  if (uGlowGain <= 0.0005) return vec3(0.0);
  vec2 stepUv = uTexelSize * 2.5;
  vec3 c0 = centerRaw;
  vec3 c1 = texture2D(tDiffuse, clamp(uv + vec2(stepUv.x, 0.0), 0.001, 0.999)).rgb;
  vec3 c2 = texture2D(tDiffuse, clamp(uv - vec2(stepUv.x, 0.0), 0.001, 0.999)).rgb;
  vec3 c3 = texture2D(tDiffuse, clamp(uv + vec2(0.0, stepUv.y), 0.001, 0.999)).rgb;
  vec3 c4 = texture2D(tDiffuse, clamp(uv - vec2(0.0, stepUv.y), 0.001, 0.999)).rgb;

  float y0 = dot(max(c0, vec3(0.0)), LUMA_WEIGHTS);
  float y1 = dot(max(c1, vec3(0.0)), LUMA_WEIGHTS);
  float y2 = dot(max(c2, vec3(0.0)), LUMA_WEIGHTS);
  float y3 = dot(max(c3, vec3(0.0)), LUMA_WEIGHTS);
  float y4 = dot(max(c4, vec3(0.0)), LUMA_WEIGHTS);

  vec3 g0 = c0 * smoothstep(0.68, 1.35, y0);
  vec3 g1 = c1 * smoothstep(0.68, 1.35, y1);
  vec3 g2 = c2 * smoothstep(0.68, 1.35, y2);
  vec3 g3 = c3 * smoothstep(0.68, 1.35, y3);
  vec3 g4 = c4 * smoothstep(0.68, 1.35, y4);

  vec3 sum = g0 * 0.36 + (g1 + g2 + g3 + g4) * 0.16;
  return min(sum * (uGlowGain * 2.4), vec3(0.085));
}

vec3 applyFreezeGrade(vec3 color) {
  if (uTimeFreeze <= 0.0) return color;
  float radius = length((vUv - uFreezeFocus) * vec2(1.25, 1.0));
  float surround = smoothstep(0.10, 0.38, radius);
  float desat = 0.65 * mix(0.30, 1.0, surround);
  float luma = clamp(dot(color, LUMA_WEIGHTS), 0.0, 1.0);
  vec3 slate = mix(vec3(0.82, 0.94, 1.16), vec3(0.96, 1.01, 1.06), smoothstep(0.16, 0.76, luma));
  vec2 d = (vUv - 0.5) * vec2(1.12, 0.94) * 2.0;
  float shade = (1.0 - 0.09 * mix(0.35, 1.0, surround)) *
    (1.0 - 0.22 * smoothstep(0.38, 1.38, length(d)) * surround);
  return mix(color, mix(color, vec3(luma), desat) * slate * shade, uTimeFreeze);
}

void main() {
  vec2 sampleUv = vUv;
  vec3 dropAdd = vec3(0.0);
  // Crisp multi-scale windshield rain droplets, sliding rivulets & curved wiper sweep arc in driver cockpit view
  if (uDriverRain > 0.02 && vUv.y > 0.34 && vUv.y < 0.95 && vUv.x > 0.04 && vUv.x < 0.96) {
    vec2 wiperPivot = vec2(0.48, 0.28);
    vec2 wRel = (vUv - wiperPivot) * vec2(1.55, 1.0);
    float wRad = length(wRel);
    float wAng = atan(wRel.y, wRel.x);
    float sweepPhase = sin(uTime * 1.65) * 0.5 + 0.5;
    float bladeAng = mix(0.42, 2.68, sweepPhase);
    float sweptMask = step(0.18, wRad) * step(wRad, 0.66) * step(0.36, wAng) * step(wAng, 2.74);
    float arcRim = exp(-pow((wRad - 0.655) / 0.0045, 2.0)) * step(0.36, wAng) * step(wAng, 2.74);
    float bladeLine = exp(-pow((wAng - bladeAng) / 0.014, 2.0)) * sweptMask;
    dropAdd += vec3(0.10, 0.12, 0.15) * arcRim * uDriverRain + vec3(0.05, 0.06, 0.07) * bladeLine * uDriverRain;

    vec2 grid1 = vec2(26.0, 16.0);
    vec2 gUv1 = vUv * grid1;
    vec2 cell1 = floor(gUv1);
    float rnd1 = hash12(cell1 + vec2(17.1, 41.3));
    float density1 = uDriverRain * mix(0.68, 0.42, sweptMask * 0.55);
    if (rnd1 < density1) {
      float life = 2.6 + 2.2 * hash12(cell1 + vec2(5.7, 9.2));
      float ph = fract(uTime / life + rnd1 * 6.1);
      vec2 center = vec2(0.24 + 0.52 * hash12(cell1 + 3.1), 0.78 - ph * 0.52);
      vec2 rel = (fract(gUv1) - center) / vec2(0.16, 0.22);
      float r2 = dot(rel, rel);
      if (r2 < 1.0) {
        float q = 1.0 - r2;
        float rim = smoothstep(0.35, 0.88, r2) * (1.0 - smoothstep(0.88, 1.0, r2));
        float specTop = smoothstep(0.0, 0.65, rel.y) * q;
        float fade = smoothstep(0.0, 0.10, ph) * (1.0 - smoothstep(0.82, 1.0, ph));
        sampleUv = clamp(sampleUv - rel * (q * fade * 0.0065), 0.002, 0.998);
        dropAdd += (vec3(0.22, 0.25, 0.30) * rim + vec3(0.34, 0.28, 0.20) * specTop) * fade;
      }
    }

    vec2 grid2 = vec2(46.0, 28.0);
    vec2 gUv2 = vUv * grid2;
    vec2 cell2 = floor(gUv2);
    float rnd2 = hash12(cell2 + vec2(73.4, 19.8));
    if (rnd2 < uDriverRain * 0.52) {
      vec2 center2 = vec2(0.25 + 0.50 * hash12(cell2 + 8.3), 0.25 + 0.50 * hash12(cell2 + 14.9));
      vec2 rel2 = (fract(gUv2) - center2) / vec2(0.18, 0.28);
      float q2 = max(0.0, 1.0 - dot(rel2, rel2));
      sampleUv = clamp(sampleUv - rel2 * (q2 * 0.0032), 0.002, 0.998);
      dropAdd += vec3(0.16, 0.18, 0.22) * (q2 * q2);
    }
  }

  vec2 timeFringe = vec2(0.0);
  if (uTemporalDistortion > 0.0) {
    vec2 radial = vUv - uFreezeFocus;
    float radius = length(radial * vec2(1.25, 1.0));
    float q = (radius - (0.23 + 0.20 * uTemporalDistortion)) / 0.14;
    float ring = exp(-q * q);
    sampleUv = clamp(sampleUv - radial * uTemporalDistortion * (0.008 + 0.022 * ring), 0.001, 0.999);
    timeFringe = radial * uTemporalDistortion * (0.002 + 0.006 * ring);
  }
  vec3 rawSample = sampleSceneRadial(sampleUv);
  if (uTemporalDistortion > 0.0) {
    rawSample.r = mix(rawSample.r, texture2D(tDiffuse, clamp(sampleUv + timeFringe, 0.001, 0.999)).r, uTemporalDistortion);
    rawSample.b = mix(rawSample.b, texture2D(tDiffuse, clamp(sampleUv - timeFringe, 0.001, 0.999)).b, uTemporalDistortion);
  }
  if (uGlowGain > 0.0005) {
    rawSample += evaluateFiveTapHighlightGlow(sampleUv, rawSample);
  }
  rawSample += dropAdd;

  if (uCelMode > 0.5) {
    float sparkProbeR = uLinearInput > 0.5 ? rawSample.r : smoothstep(0.92, 1.0, rawSample.r) * 1.8;
    float sparkProbeG = uLinearInput > 0.5 ? rawSample.g : smoothstep(0.80, 1.0, rawSample.g) * 1.5;
    float incandescentSpark = smoothstep(1.08, 1.75, sparkProbeR) * smoothstep(0.82, 1.45, sparkProbeG);
    vec3 col = uFilmGrade >= 0.5
      ? evaluateVibrantCelGrade(rawSample)
      : evaluateNeutralLinearToSrgb(rawSample);
    float outline = uOutlineStrength > 0.001 ? evaluateGraphicNovelOutline(vUv) : 0.0;
    if (outline > 0.001) {
      col = mix(col, uInkColor, outline * (1.0 - incandescentSpark * 0.78));
    }
    if (incandescentSpark > 0.001) {
      col = mix(col, vec3(1.0, 0.96, 0.82), incandescentSpark * 0.80);
    }
    col = applyAnimeActionOverlays(col);
    gl_FragColor = vec4(clamp(applyFreezeGrade(col), 0.0, 1.0), 1.0);
    return;
  }

  vec3 col = uLinearInput > 0.5 ? evaluateNeutralLinearToSrgb(rawSample) : clamp(rawSample, 0.0, 1.0);
  if (uFilmGrade < 0.5) {
    gl_FragColor = vec4(applyFreezeGrade(col), 1.0);
    return;
  }
  // Preserve white-hot additive sparks (sRGB > 0.96) across film exposure & shoulder roll-off
  float incandescentSpark = smoothstep(0.96, 0.999, col.r) * smoothstep(0.86, 0.995, col.g);

  // 1. Selective saturation
  float Y = dot(col, LUMA_WEIGHTS);
  float redBlueAccent = clamp(max(col.r - col.g, col.b - col.g) * 1.6, 0.0, 1.0);
  float greenExcess = clamp(col.g - max(col.r, col.b) * 0.85, 0.0, 1.0);
  float effSat = clamp(uSaturation + 0.22 * redBlueAccent - 0.18 * greenExcess, 0.35, 0.92);
  col = mix(vec3(Y), col, effSat);

  // 2. Exposure + S-curve + shadow toe + highlight shoulder
  float peak = max(col.r, max(col.g, col.b));
  float toneIn = mix(Y, peak, 0.50 * redBlueAccent);
  float gain = toneIn > 1e-5 ? (evaluateFilmicToneScalar(toneIn) / toneIn) : 0.0;
  col *= gain;

  // 3. Split-toning + soft per-channel highlight shoulder guard
  float Y1 = clamp(dot(col, LUMA_WEIGHTS), 0.0, 1.0);
  float shadowWeight = (1.0 - Y1) * (1.0 - Y1) * 0.28;
  float hiMask = smoothstep(0.26, 0.92, Y1) * 0.36;
  col = mix(col, uShadowTint, shadowWeight) * mix(vec3(1.0), uHighlightTint, hiMask);

  vec3 ex = max(col - vec3(0.78), vec3(0.0));
  float shK = max(0.2, uHighlightShoulder) * 2.2;
  col = min(col, vec3(0.78)) + (0.22 * ex * shK) / (vec3(1.0) + ex * shK);

  // 4. Anamorphic oval vignette
  vec2 d = (vUv - 0.5) * vec2(1.12, 0.94) * 2.0;
  float vig = 1.0 - uVignette * smoothstep(0.38, 1.38, length(d));
  col *= vig;
  if (incandescentSpark > 0.001) {
    col = mix(col, vec3(1.0, 0.94, 0.76), incandescentSpark * 0.82);
  }

  // 5. Fine 35mm micro-grain (disabled when reducedMotion is active)
  if (uGrain > 0.0) {
    float t = mod(uTime, 120.0);
    float n = hash12(vUv * vec2(1920.0, 1080.0) + vec2(t * 71.7, t * 37.3)) - 0.5;
    float envelope = smoothstep(0.01, 0.20, Y1) * (1.0 - 0.30 * Y1);
    col += vec3(n * uGrain * envelope);
  }

  gl_FragColor = vec4(clamp(applyFreezeGrade(col), 0.0, 1.0), 1.0);
}
`;

/**
 * Single-pass, 1-triangle WebGL post-processing film grade & peripheral speed-streak compositor.
 *
 * Color-pipeline note for Three.js r152 (`WebGLRenderer` with `ACESFilmicToneMapping` and
 * `outputColorSpace = SRGBColorSpace`):
 * - Rendering `scene` into a `WebGLRenderTarget` runs `ACESFilmicToneMapping` on scene materials
 *   while outputting linear RGB (`LinearSRGBColorSpace`).
 * - With `colorSpace: SRGBColorSpace` on WebGL2, `target` allocates `SRGB8_ALPHA8` so MSAA resolve
 *   and 8-bit storage happen in perceptual sRGB without shadow banding, and `texture2D(tDiffuse)`
 *   hardware-decodes back to linear RGB (on WebGL1 `RGBA8` stores and samples linear RGB directly).
 * - Our fullscreen shader smooths edges and blends the 5-tap speed streak in linear light, converts
 *   once to sRGB via `linearToSrgbSafe`, applies the `0..1` sRGB film grade, and writes directly to
 *   the canvas with `material.toneMapped = false` (zero double-ACES and no double gamma).
 */
export function createCinematicPost(renderer, options = {}) {
  let gradeConfig = resolveGradeConfig(options.grade ?? options.config ?? options);
  const isWebGL2 = Boolean(renderer?.capabilities?.isWebGL2);
  const defaultCelMode = options.celMode !== undefined ? Boolean(options.celMode) : false;
  const defaultOutlineStrength = Number.isFinite(options.outlineStrength)
    ? clamp(options.outlineStrength, 0, 2)
    : 0.0;
  const wantsOutlineDepth = Boolean(defaultCelMode && defaultOutlineStrength > 0.001);
  const hasDepthTexture = Boolean(
    (wantsOutlineDepth || options.depthSource === true) && isWebGL2 && typeof renderer?.getContext === "function",
  );
  const requestedSamples = isWebGL2 ? Math.max(0, Math.floor(options.samples ?? 4)) : 0;
  // Large supersampled passes with post edge smoothing resolve fewer MSAA samples:
  // supersampling plus the smoothing shader covers the edge quality for half the bandwidth.
  const highResSamples = Number.isFinite(options.highResSamples)
    ? Math.min(requestedSamples, Math.max(0, Math.floor(options.highResSamples)))
    : requestedSamples;
  const highResPixels = Number.isFinite(options.highResPixels) ? options.highResPixels : 1.15 ** 2 * 1920 * 1080;
  let samples = requestedSamples;

  const sizeProbe = new THREE.Vector2(1, 1);
  if (typeof renderer?.getSize === "function") {
    renderer.getSize(sizeProbe);
  }
  const initialWidthCss = options.width ?? sizeProbe.x ?? 1;
  const initialHeightCss = options.height ?? sizeProbe.y ?? 1;
  const initialPixelRatio =
    options.pixelRatio ??
    (typeof renderer?.getPixelRatio === "function" ? renderer.getPixelRatio() : 1);

  let width = Math.max(1, Math.floor((Number(initialWidthCss) || 1) * (Number(initialPixelRatio) || 1)));
  let height = Math.max(1, Math.floor((Number(initialHeightCss) || 1) * (Number(initialPixelRatio) || 1)));

  let depthTexture = null;
  if (hasDepthTexture) {
    depthTexture = new THREE.DepthTexture(width, height, THREE.UnsignedIntType);
    depthTexture.format = THREE.DepthFormat;
    depthTexture.minFilter = THREE.NearestFilter;
    depthTexture.magFilter = THREE.NearestFilter;
    depthTexture.generateMipmaps = false;
    depthTexture.name = "cinematic-post-tDepth";
  }

  const canUseHalfFloat =
    isWebGL2 &&
    (!renderer?.extensions ||
      typeof renderer.extensions.has !== "function" ||
      renderer.extensions.has("EXT_color_buffer_float"));

  const target = new THREE.WebGLRenderTarget(width, height, {
    samples,
    type: canUseHalfFloat ? THREE.HalfFloatType : THREE.UnsignedByteType,
    depthBuffer: true,
    stencilBuffer: false,
    colorSpace: THREE.SRGBColorSpace,
    minFilter: THREE.LinearFilter,
    magFilter: THREE.LinearFilter,
    generateMipmaps: false,
    ...(depthTexture ? { depthTexture } : {}),
  });
  target.texture.name = "cinematic-post-tDiffuse";

  // Single oversized NDC triangle covering [-1, 1]^2 with 1 draw call, 1 triangle, 0 diagonal seam
  const quadGeometry = new THREE.BufferGeometry();
  quadGeometry.setAttribute(
    "position",
    new THREE.Float32BufferAttribute([-1, -1, 0, 3, -1, 0, -1, 3, 0], 3),
  );
  quadGeometry.setAttribute(
    "uv",
    new THREE.Float32BufferAttribute([0, 0, 2, 0, 0, 2], 2),
  );

  const outputColorSpace = renderer?.outputColorSpace ?? THREE.SRGBColorSpace;
  const uniforms = {
    tDiffuse: { value: target.texture },
    tDepth: { value: depthTexture },
    uHasDepth: { value: hasDepthTexture ? 1.0 : 0.0 },
    uCameraNear: { value: 0.15 },
    uCameraFar: { value: 950.0 },
    uIsOrthographic: { value: 0.0 },
    uExposure: { value: gradeConfig.exposure },
    uContrast: { value: gradeConfig.contrast },
    uShadowToe: { value: gradeConfig.shadowToe },
    uHighlightShoulder: { value: gradeConfig.highlightShoulder },
    uSaturation: { value: gradeConfig.saturation },
    uWarmSplit: { value: gradeConfig.warmSplit ?? 0.08 },
    uCoolShadows: { value: gradeConfig.coolShadows ?? 0.06 },
    uShadowTint: { value: new THREE.Vector3(...gradeConfig.shadowTint) },
    uHighlightTint: { value: new THREE.Vector3(...gradeConfig.highlightTint) },
    uVignette: { value: gradeConfig.vignette },
    uGrain: { value: gradeConfig.grain },
    uStreak: { value: 0 },
    uFringe: { value: 0 },
    uCenter: { value: new THREE.Vector2(0.5, 0.52) },
    uTime: { value: 0 },
    uLinearInput: { value: outputColorSpace === THREE.SRGBColorSpace ? 1.0 : 0.0 },
    uFilmGrade: { value: 1 },
    uEdgeSmoothing: { value: 0 },
    uTexelSize: { value: new THREE.Vector2(1 / width, 1 / height) },
    uCelMode: { value: defaultCelMode ? 1.0 : 0.0 },
    uOutlineStrength: { value: defaultCelMode ? defaultOutlineStrength : 0.0 },
    uInkColor: { value: new THREE.Vector3(...CEL_PALETTE.inkOutlineRgb) },
    uCelShadowTint: { value: new THREE.Vector3(...CEL_PALETTE.shadowNavyRgb) },
    uCelHighlightTint: { value: new THREE.Vector3(...CEL_PALETTE.highlightIvoryRgb) },
    uSpeedLines: { value: 0 },
    uNitroBoost: { value: 0 },
    uImpactFlash: { value: 0 },
    uGlowGain: { value: gradeConfig.glowGain ?? 0 },
    uDriverRain: { value: 0 },
    uTimeFreeze: { value: 0 },
    uTemporalDistortion: { value: 0 },
    uFreezeFocus: { value: new THREE.Vector2(.5, .5) },
  };

  const material = new THREE.ShaderMaterial({
    name: "CinematicPostGradeMaterial",
    uniforms,
    vertexShader: VERTEX_SHADER,
    fragmentShader: FRAGMENT_SHADER,
    depthTest: false,
    depthWrite: false,
    blending: THREE.NoBlending,
    toneMapped: false,
    fog: false,
  });
  material.toneMapped = false;

  const postCamera = new THREE.OrthographicCamera(-1, 1, 1, -1, 0, 1);
  postCamera.matrixAutoUpdate = false;
  postCamera.matrixWorldAutoUpdate = false;

  const quadMesh = new THREE.Mesh(quadGeometry, material);
  quadMesh.name = "cinematic-post-fullscreen-triangle";
  quadMesh.frustumCulled = false;
  quadMesh.matrixAutoUpdate = false;
  quadMesh.matrixWorldAutoUpdate = false;

  const postScene = new THREE.Scene();
  postScene.name = "cinematic-post-scene";
  postScene.matrixWorldAutoUpdate = false;
  postScene.add(quadMesh);

  const defaultEnabled = options.enabled !== undefined ? Boolean(options.enabled) : true;
  let enabled = defaultEnabled;
  let celMode = defaultCelMode;
  let outlineStrength = defaultOutlineStrength;
  let speedLinesStrength = 0;
  let disposed = false;
  let hasValidTargetFrame = false;
  let depthCamera = null;
  let sceneCalls = 0;
  let sceneTriangles = 0;
  let postCalls = enabled ? 1 : 0;
  let lastState = {
    speedNorm: 0,
    turnNorm: 0,
    impactPulse: 0,
    nitroIntensity: 0,
    timeFreeze: 0,
    temporalDistortion: 0,
    focusUv: null,
    timeS: 0,
    reducedMotion: false,
    enabled,
    celMode,
    outlineStrength,
    color: "cinematic",
    lensEffects: true,
    edgeSmoothing: false,
  };

  function setGrade(nextGrade) {
    if (disposed || !nextGrade) return gradeConfig;
    gradeConfig = resolveGradeConfig(nextGrade);
    const expScale =
      Number.isFinite(lastState.exposureScale) && lastState.exposureScale > 0
        ? clamp(lastState.exposureScale, 0.5, 2.0)
        : 1.0;
    uniforms.uExposure.value = gradeConfig.exposure * expScale;
    uniforms.uContrast.value = gradeConfig.contrast;
    uniforms.uShadowToe.value = gradeConfig.shadowToe;
    uniforms.uHighlightShoulder.value = gradeConfig.highlightShoulder;
    uniforms.uSaturation.value = gradeConfig.saturation;
    uniforms.uWarmSplit.value = gradeConfig.warmSplit ?? 0.08;
    uniforms.uCoolShadows.value = gradeConfig.coolShadows ?? 0.06;
    uniforms.uShadowTint.value.set(
      gradeConfig.shadowTint[0],
      gradeConfig.shadowTint[1],
      gradeConfig.shadowTint[2],
    );
    uniforms.uHighlightTint.value.set(
      gradeConfig.highlightTint[0],
      gradeConfig.highlightTint[1],
      gradeConfig.highlightTint[2],
    );
    uniforms.uCelShadowTint.value.set(
      clamp(gradeConfig.shadowTint[0] * 2.6, 0, 1),
      clamp(gradeConfig.shadowTint[1] * 2.6, 0, 1),
      clamp(gradeConfig.shadowTint[2] * 2.6, 0, 1),
    );
    uniforms.uCelHighlightTint.value.set(
      gradeConfig.highlightTint[0],
      gradeConfig.highlightTint[1],
      gradeConfig.highlightTint[2],
    );
    uniforms.uVignette.value = gradeConfig.vignette;
    const lensActive = !lastState.reducedMotion && lastState.lensEffects !== false;
    const naturalColor = lastState.color === "natural";
    uniforms.uGrain.value = lensActive && !naturalColor ? gradeConfig.grain : 0;
    const speedNorm = clamp(Number.isFinite(lastState.speedNorm) ? lastState.speedNorm : 0, 0, 1);
    const impactPulse = clamp(
      Number.isFinite(lastState.impactPulse) ? lastState.impactPulse : 0,
      0,
      1,
    );
    const speedRamp = lastState.celMode
      ? smoothstep(0.45, 1.0, speedNorm)
      : smoothstep(0.18, 1.0, speedNorm);
    uniforms.uStreak.value = lensActive ? gradeConfig.maxSpeedStreak * speedRamp : 0;
    uniforms.uFringe.value = lensActive
      ? gradeConfig.maxChromaticFringe * clamp(speedNorm * 0.75 + impactPulse * 0.85, 0, 1.5)
      : 0;
    return gradeConfig;
  }

  function setSize(nextWidthCss, nextHeightCss, pixelRatio = 1) {
    if (disposed) return;
    const dpr = Number.isFinite(pixelRatio) && pixelRatio > 0 ? pixelRatio : 1;
    const nextW = Math.max(1, Math.floor((Number(nextWidthCss) || 1) * dpr));
    const nextH = Math.max(1, Math.floor((Number(nextHeightCss) || 1) * dpr));
    if (nextW === width && nextH === height) return;
    width = nextW;
    height = nextH;
    hasValidTargetFrame = false;
    target.setSize(width, height);
    uniforms.tDiffuse.value = target.texture;
    if (target.depthTexture) {
      uniforms.tDepth.value = target.depthTexture;
    }
    uniforms.uTexelSize.value.set(1 / width, 1 / height);
  }

  function measureSceneRender(scene, camera) {
    const renderInfo = renderer?.info?.render;
    const autoReset = renderer?.info ? renderer.info.autoReset !== false : true;
    const callsBefore = renderInfo?.calls ?? 0;
    const trisBefore = renderInfo?.triangles ?? 0;

    renderer.render(scene, camera);

    const callsAfter = renderer?.info?.render?.calls ?? 0;
    const trisAfter = renderer?.info?.render?.triangles ?? 0;
    sceneCalls = autoReset || callsAfter < callsBefore ? callsAfter : callsAfter - callsBefore;
    sceneTriangles = autoReset || trisAfter < trisBefore ? trisAfter : trisAfter - trisBefore;
  }

  function applySampleBudget(edgeSmoothing) {
    const wanted = edgeSmoothing && width * height >= highResPixels ? highResSamples : requestedSamples;
    if (wanted === samples) return;
    samples = wanted;
    target.samples = samples;
    hasValidTargetFrame = false;
    target.dispose(); // Recreates the multisampled attachments on the next bound render.
  }

  function render(scene, camera, state = {}) {
    if (disposed) return;

    const nextEnabled = state.enabled !== undefined ? Boolean(state.enabled) : defaultEnabled;
    const reducedMotion = Boolean(state.reducedMotion);
    const speedNorm = clamp(Number.isFinite(state.speedNorm) ? state.speedNorm : 0, 0, 1);
    const turnNorm = clamp(Number.isFinite(state.turnNorm) ? state.turnNorm : 0, -1, 1);
    const impactPulse = clamp(Number.isFinite(state.impactPulse) ? state.impactPulse : 0, 0, 1);
    const nitroIntensity = clamp(
      Number.isFinite(state.nitroIntensity) ? state.nitroIntensity : 0,
      0,
      1,
    );
    const timeS = Number.isFinite(state.timeS) ? state.timeS : 0;
    const naturalColor = state.color === "natural";
    const lensEffects = !reducedMotion && state.lensEffects !== false;
    const edgeSmoothing = state.edgeSmoothing === true;
    const nextCelMode = state.celMode !== undefined ? Boolean(state.celMode) : defaultCelMode;
    const nextOutlineStrength = Number.isFinite(state.outlineStrength)
      ? clamp(state.outlineStrength, 0, 2)
      : defaultOutlineStrength;
    const sensorClean =
      Boolean(state.sensorClean) || CEL_GLOBAL_UNIFORMS.uCelSensorClean.value > 0.5;
    const timeFreeze = sensorClean || !nextEnabled ? 0 : clamp(state.timeFreeze, 0, 1);
    const temporalDistortion = lensEffects && !sensorClean && nextEnabled ? clamp(state.temporalDistortion, 0, 1) : 0;
    const [focusX, focusY] = freezeFocus(timeFreeze || temporalDistortion ? state.focusUv : null);

    enabled = nextEnabled;
    celMode = nextCelMode;
    outlineStrength = sensorClean ? 0 : nextOutlineStrength;

    const camNear = Number.isFinite(camera?.near) && camera.near > 1e-4 ? camera.near : 0.15;
    const camFar =
      Number.isFinite(camera?.far) && camera.far > camNear + 0.1 ? camera.far : 950.0;
    uniforms.uCameraNear.value = camNear;
    uniforms.uCameraFar.value = camFar;
    uniforms.uIsOrthographic.value = camera?.isOrthographicCamera ? 1.0 : 0.0;

    const speedRamp = celMode
      ? smoothstep(0.45, 1.0, speedNorm)
      : smoothstep(0.18, 1.0, speedNorm);
    uniforms.uStreak.value = lensEffects ? gradeConfig.maxSpeedStreak * speedRamp : 0;
    uniforms.uGrain.value = lensEffects && !naturalColor ? gradeConfig.grain : 0;
    uniforms.uFringe.value = lensEffects
      ? gradeConfig.maxChromaticFringe * clamp(speedNorm * 0.75 + impactPulse * 0.85, 0, 1.5) : 0;
    uniforms.uFilmGrade.value = naturalColor ? 0 : 1;
    uniforms.uEdgeSmoothing.value = edgeSmoothing ? 1 : 0;
    uniforms.uCenter.value.set(0.5 + turnNorm * 0.06, 0.52);
    uniforms.uTime.value = timeS;
    uniforms.uTimeFreeze.value = timeFreeze;
    uniforms.uTemporalDistortion.value = temporalDistortion;
    uniforms.uFreezeFocus.value.set(focusX, focusY);
    uniforms.uLinearInput.value =
      (renderer?.outputColorSpace ?? THREE.SRGBColorSpace) === THREE.SRGBColorSpace ? 1.0 : 0.0;

    const exposureScale =
      Number.isFinite(state.exposureScale) && state.exposureScale > 0
        ? clamp(state.exposureScale, 0.5, 2.0)
        : 1.0;
    uniforms.uExposure.value = gradeConfig.exposure * exposureScale;
    uniforms.uCelMode.value = celMode ? 1.0 : 0.0;
    uniforms.uOutlineStrength.value = celMode ? outlineStrength : 0.0;
    uniforms.uGlowGain.value = sensorClean || naturalColor ? 0.0 : (gradeConfig.glowGain ?? 0.0);
    uniforms.uDriverRain.value =
      sensorClean || reducedMotion
        ? 0.0
        : clamp(Number.isFinite(state.driverRain) ? state.driverRain : 0.0, 0.0, 1.0);

    const allowActionOverlays = state.speedLines !== 0;
    const triggerSpeedLines =
      allowActionOverlays &&
      !reducedMotion &&
      !sensorClean &&
      celMode &&
      (speedNorm > 0.30 || nitroIntensity > 0.08);
    speedLinesStrength = triggerSpeedLines
      ? clamp(
          smoothstep(0.30, 0.95, speedNorm) * 0.62 +
            smoothstep(0.08, 0.88, nitroIntensity) * 0.48 +
            Math.abs(turnNorm) * smoothstep(0.35, 0.88, speedNorm) * 0.16,
          0,
          1,
        )
      : 0;
    uniforms.uSpeedLines.value = speedLinesStrength;
    uniforms.uNitroBoost.value = allowActionOverlays && lensEffects && !sensorClean ? nitroIntensity : 0;
    uniforms.uImpactFlash.value =
      allowActionOverlays && lensEffects && !sensorClean && celMode && impactPulse > 0.15
        ? smoothstep(0.15, 1.0, impactPulse)
        : 0;

    lastState = {
      speedNorm,
      turnNorm,
      impactPulse,
      nitroIntensity,
      timeFreeze,
      temporalDistortion,
      focusUv: timeFreeze || temporalDistortion ? { x: focusX, y: focusY } : null,
      timeS,
      reducedMotion,
      enabled,
      celMode,
      outlineStrength,
      speedLinesStrength,
      exposureScale,
      color: naturalColor ? "natural" : "cinematic",
      lensEffects,
      edgeSmoothing,
    };

    if (!enabled || sensorClean) {
      postCalls = 0;
      renderer.setRenderTarget(null);
      measureSceneRender(scene, camera);
      return;
    }

    const prevAutoClear = renderer.autoClear;
    const prevToneMapping = renderer.toneMapping;
    const hasInfo = Boolean(renderer.info);
    const prevInfoAutoReset = hasInfo ? renderer.info.autoReset : undefined;

    try {
      applySampleBudget(edgeSmoothing);
      if (!state.reuseSceneTarget || !hasValidTargetFrame) {
        renderer.toneMapping = THREE.NoToneMapping;
        renderer.setRenderTarget(target);
        measureSceneRender(scene, camera);
        hasValidTargetFrame = true;
        if (hasDepthTexture) {
          depthCamera = {
            near: Number.isFinite(camera?.near) ? camera.near : camNear,
            far: Number.isFinite(camera?.far) ? camera.far : camFar,
            isOrthographic: Boolean(camera?.isOrthographicCamera),
          };
        }
      } else {
        sceneCalls = 0;
        sceneTriangles = 0;
      }

      renderer.toneMapping = prevToneMapping;
      renderer.setRenderTarget(null);
      renderer.autoClear = false;
      if (hasInfo) renderer.info.autoReset = false;
      renderer.render(postScene, postCamera);
      postCalls = 1;
    } finally {
      renderer.toneMapping = prevToneMapping;
      renderer.autoClear = prevAutoClear;
      if (hasInfo) renderer.info.autoReset = prevInfoAutoReset;
      if (typeof renderer.getRenderTarget === "function" && renderer.getRenderTarget() !== null) {
        renderer.setRenderTarget(null);
      }
    }
  }

  const statsSnapshot = { sceneCalls: 0, sceneTriangles: 0, postCalls: 0 };
  // Allocation-free counters for the per-frame render loop; diagnostics() clones the full config.
  function stats() {
    statsSnapshot.sceneCalls = sceneCalls;
    statsSnapshot.sceneTriangles = sceneTriangles;
    statsSnapshot.postCalls = postCalls;
    return statsSnapshot;
  }

  function getDepthSource() {
    if (disposed || !postCalls || !hasValidTargetFrame || !target.depthTexture || !depthCamera) return null;
    return { texture: target.depthTexture, ...depthCamera, width, height };
  }

  function diagnostics() {
    return {
      enabled,
      disposed,
      width,
      height,
      targetWidth: width,
      targetHeight: height,
      samples,
      hasDepthTexture,
      celMode: Boolean(celMode),
      outlinePassActive: Boolean(enabled && celMode && outlineStrength > 0.001),
      speedLinesActive: Boolean(enabled && celMode && speedLinesStrength > 0.001),
      postCalls,
      sceneCalls,
      sceneTriangles,
      config: {
        ...gradeConfig,
        shadowTint: [...gradeConfig.shadowTint],
        highlightTint: [...gradeConfig.highlightTint],
      },
      lastState: { ...lastState },
    };
  }

  function dispose() {
    if (disposed) return;
    disposed = true;
    target.dispose();
    depthTexture?.dispose();
    quadGeometry.dispose();
    material.dispose();
  }

  return {
    setSize,
    setGrade,
    render,
    getDepthSource,
    diagnostics,
    stats,
    dispose,
    target,
    material,
    uniforms,
  };
}
