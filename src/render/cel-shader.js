import * as THREE from "three";
import {
  CEL_PALETTE,
  DRIVE_PALETTE,
  DRIVE_STYLE_ID,
  getDriveCandidate,
} from "./cel-art-direction.js";

/**
 * Global reactive uniforms shared across all `#DRIVE` stylized low-poly materials in the scene.
 * - uCelSensorClean: set to 1.0 inside withCleanSensorOverlays (visionCamera / frontCamera)
 *   so CV YOLOX-Tiny pixel detection sees clean un-stylized geometry, and 0.0 on display passes.
 * - uCelTime: continuous visual animation clock (presentation-only; never touches World state).
 */
const initialDriveCand = getDriveCandidate();
const initialSunDir = Array.isArray(initialDriveCand?.sunOffset)
  ? new THREE.Vector3(...initialDriveCand.sunOffset).normalize()
  : new THREE.Vector3(138, 40, -28).normalize();

export const MAX_NOIR_PRACTICAL_LIGHTS = 6;

export const CEL_GLOBAL_UNIFORMS = {
  uCelSensorClean: { value: 0 },
  uCelTime: { value: 0 },
  uCelShadowColor: { value: new THREE.Color(initialDriveCand?.shadowHex ?? DRIVE_PALETTE.shadowSlateHex ?? CEL_PALETTE.shadowNavyHex) },
  uCelRimColor: { value: new THREE.Color(initialDriveCand?.rimColor ?? DRIVE_PALETTE.rimWarmIvory ?? CEL_PALETTE.rimElectricCyan) },
  uCelInkColor: { value: new THREE.Color(DRIVE_PALETTE.creaseCharcoalHex ?? CEL_PALETTE.inkOutlineHex) },
  uCelFogColor: { value: new THREE.Color(initialDriveCand?.fogColor ?? DRIVE_PALETTE.fogAtmosphericWarm ?? CEL_PALETTE.fogHorizonSky ?? 0x1b2533) },
  uCelSunDir: { value: initialSunDir },
  uCelMieColor: { value: new THREE.Color(initialDriveCand?.mieColor ?? 0xffa854) },
  uCelMieStrength: { value: Number.isFinite(initialDriveCand?.mieStrength) ? initialDriveCand.mieStrength : 0.28 },
  // Neo-Noir Stylized-Realistic & Wet-Asphalt Global Uniforms
  uNoirCamPos: { value: new THREE.Vector3(0, 4, 0) },
  uNoirStyleMode: { value: Number.isFinite(initialDriveCand?.styleMode) ? initialDriveCand.styleMode : 2 },
  uNoirNightWeight: { value: Number.isFinite(initialDriveCand?.nightWeight) ? initialDriveCand.nightWeight : 1.0 },
  uNoirWetness: { value: Number.isFinite(initialDriveCand?.wetness) ? initialDriveCand.wetness : 0.68 },
  uNoirRainRate: { value: Number.isFinite(initialDriveCand?.rainRate) ? initialDriveCand.rainRate : 0.55 },
  uNoirWetStretch: { value: Number.isFinite(initialDriveCand?.wetStretch) ? initialDriveCand.wetStretch : 1.0 },
  uNoirBeckmann: { value: Number.isFinite(initialDriveCand?.beckmann) ? initialDriveCand.beckmann : 0 },
  uNoirFilmRMax: { value: Number.isFinite(initialDriveCand?.filmRoughnessMax) ? initialDriveCand.filmRoughnessMax : 0.31 },
  uNoirProxyGain: { value: Number.isFinite(initialDriveCand?.proxyGain) ? initialDriveCand.proxyGain : 1.0 },
  uNoirHemiSky: { value: new THREE.Color(initialDriveCand?.hemiSkyColor ?? 0x263854) },
  uNoirHemiGround: { value: new THREE.Color(initialDriveCand?.hemiGroundColor ?? 0x3b2d24) },
  uNoirLightPosRange: {
    value: Array.from({ length: MAX_NOIR_PRACTICAL_LIGHTS }, () => new THREE.Vector4(0, -1000, 0, 0)),
  },
  uNoirLightColorInt: {
    value: Array.from({ length: MAX_NOIR_PRACTICAL_LIGHTS }, () => new THREE.Vector4(0, 0, 0, 0)),
  },
  uNoirLightDirCone: {
    value: Array.from({ length: MAX_NOIR_PRACTICAL_LIGHTS }, () => new THREE.Vector4(0, -1, 0, -2)),
  },
};

const celDiagnosticsState = {
  patchedMaterials: 0,
  outlinedMeshes: 0,
  sensorCleanTransitions: 0,
  sensorCleanVerified: false,
};

export function setCelSensorCleanMode(enabled) {
  const next = enabled ? 1 : 0;
  if (CEL_GLOBAL_UNIFORMS.uCelSensorClean.value !== next) {
    CEL_GLOBAL_UNIFORMS.uCelSensorClean.value = next;
    celDiagnosticsState.sensorCleanTransitions++;
    if (enabled) celDiagnosticsState.sensorCleanVerified = true;
  }
}

export function updateCelShaderTime(timeS) {
  if (Number.isFinite(timeS)) {
    CEL_GLOBAL_UNIFORMS.uCelTime.value = timeS;
  }
}

export function applyDriveCandidateToShaderUniforms(candidate) {
  const cand =
    candidate && typeof candidate === "object" && candidate.id
      ? candidate
      : getDriveCandidate(candidate);
  if (cand.shadowHex !== undefined) {
    CEL_GLOBAL_UNIFORMS.uCelShadowColor.value.setHex(cand.shadowHex);
  } else if (Array.isArray(cand.shadowRgb) && cand.shadowRgb.length >= 3) {
    CEL_GLOBAL_UNIFORMS.uCelShadowColor.value.setRGB(
      cand.shadowRgb[0],
      cand.shadowRgb[1],
      cand.shadowRgb[2],
    );
  }
  if (cand.rimColor !== undefined) {
    CEL_GLOBAL_UNIFORMS.uCelRimColor.value.setHex(cand.rimColor);
  }
  if (cand.fogColor !== undefined) {
    CEL_GLOBAL_UNIFORMS.uCelFogColor.value.setHex(cand.fogColor);
  } else if (cand.fog?.color !== undefined) {
    CEL_GLOBAL_UNIFORMS.uCelFogColor.value.setHex(cand.fog.color);
  }
  if (Array.isArray(cand.sunOffset) && cand.sunOffset.length >= 3) {
    CEL_GLOBAL_UNIFORMS.uCelSunDir.value
      .set(cand.sunOffset[0], cand.sunOffset[1], cand.sunOffset[2])
      .normalize();
  }
  const mieColor = cand.mieColor ?? cand.fog?.mieColor;
  if (mieColor !== undefined) {
    CEL_GLOBAL_UNIFORMS.uCelMieColor.value.setHex(mieColor);
  }
  const mieStrength = cand.mieStrength ?? cand.fog?.mieStrength;
  if (Number.isFinite(mieStrength)) {
    CEL_GLOBAL_UNIFORMS.uCelMieStrength.value = mieStrength;
  }
  CEL_GLOBAL_UNIFORMS.uNoirStyleMode.value = Number.isFinite(cand.styleMode) ? cand.styleMode : 0;
  CEL_GLOBAL_UNIFORMS.uNoirNightWeight.value = Number.isFinite(cand.nightWeight) ? cand.nightWeight : 0;
  CEL_GLOBAL_UNIFORMS.uNoirWetness.value = Number.isFinite(cand.wetness) ? cand.wetness : 0;
  CEL_GLOBAL_UNIFORMS.uNoirRainRate.value = Number.isFinite(cand.rainRate) ? cand.rainRate : 0;
  CEL_GLOBAL_UNIFORMS.uNoirWetStretch.value = Number.isFinite(cand.wetStretch) ? cand.wetStretch : 1.0;
  CEL_GLOBAL_UNIFORMS.uNoirBeckmann.value = Number.isFinite(cand.beckmann) ? cand.beckmann : 0;
  CEL_GLOBAL_UNIFORMS.uNoirFilmRMax.value = Number.isFinite(cand.filmRoughnessMax) ? cand.filmRoughnessMax : 0.31;
  CEL_GLOBAL_UNIFORMS.uNoirProxyGain.value = Number.isFinite(cand.proxyGain) ? cand.proxyGain : 0.08;
  if (cand.hemiSkyColor !== undefined) {
    CEL_GLOBAL_UNIFORMS.uNoirHemiSky.value.setHex(cand.hemiSkyColor);
  }
  if (cand.hemiGroundColor !== undefined) {
    CEL_GLOBAL_UNIFORMS.uNoirHemiGround.value.setHex(cand.hemiGroundColor);
  }
  return cand;
}

const _lightColorScratch = new THREE.Color();

export function updateNoirCameraUniform(camera) {
  if (!camera) return;
  if (camera.matrixWorld) {
    CEL_GLOBAL_UNIFORMS.uNoirCamPos.value.setFromMatrixPosition(camera.matrixWorld);
  } else if (camera.position) {
    CEL_GLOBAL_UNIFORMS.uNoirCamPos.value.copy(camera.position);
  }
}

export function setNoirWeatherUniforms({ wetness, rainRate } = {}) {
  if (Number.isFinite(wetness)) {
    CEL_GLOBAL_UNIFORMS.uNoirWetness.value = THREE.MathUtils.clamp(wetness, 0, 1);
  }
  if (Number.isFinite(rainRate)) {
    CEL_GLOBAL_UNIFORMS.uNoirRainRate.value = THREE.MathUtils.clamp(rainRate, 0, 1);
  }
}

/**
 * Populates the 12-slot analytic practical light bank in zero-GC preallocated Vector4 uniforms.
 * Each light entry: { x, y, z, range, colorHex, r, g, b, intensity, dx, dy, dz, cosCone }
 */
export function updateNoirPracticalLights(lights = []) {
  const posArr = CEL_GLOBAL_UNIFORMS.uNoirLightPosRange.value;
  const colArr = CEL_GLOBAL_UNIFORMS.uNoirLightColorInt.value;
  const dirArr = CEL_GLOBAL_UNIFORMS.uNoirLightDirCone.value;
  const count = Math.min(MAX_NOIR_PRACTICAL_LIGHTS, Array.isArray(lights) ? lights.length : 0);
  for (let i = 0; i < MAX_NOIR_PRACTICAL_LIGHTS; i++) {
    if (i < count && lights[i] && lights[i].range > 0.5 && lights[i].intensity > 0.001) {
      const L = lights[i];
      posArr[i].set(L.x || 0, L.y || 0, L.z || 0, L.range);
      if (L.colorHex !== undefined) {
        _lightColorScratch.setHex(L.colorHex);
        colArr[i].set(_lightColorScratch.r, _lightColorScratch.g, _lightColorScratch.b, L.intensity);
      } else {
        colArr[i].set(L.r ?? 1, L.g ?? 0.8, L.b ?? 0.5, L.intensity);
      }
      const dx = L.dx ?? 0;
      const dy = L.dy ?? -1;
      const dz = L.dz ?? 0;
      const len = Math.hypot(dx, dy, dz) || 1;
      dirArr[i].set(dx / len, dy / len, dz / len, L.cosCone !== undefined ? L.cosCone : -2.0);
    } else {
      posArr[i].set(0, -1000, 0, 0);
      colArr[i].set(0, 0, 0, 0);
      dirArr[i].set(0, -1, 0, -2.0);
    }
  }
}

export function getCelShaderDiagnostics() {
  return {
    active: true,
    styleId: DRIVE_STYLE_ID,
    lightingMode: CEL_GLOBAL_UNIFORMS.uNoirNightWeight.value > 0.5 ? "egypt-noir-wet-pbr" : "stylized-realistic-pbr",
    styleMode: CEL_GLOBAL_UNIFORMS.uNoirStyleMode.value,
    nightWeight: CEL_GLOBAL_UNIFORMS.uNoirNightWeight.value,
    wetness: CEL_GLOBAL_UNIFORMS.uNoirWetness.value,
    rainRate: CEL_GLOBAL_UNIFORMS.uNoirRainRate.value,
    lightingBands: 0,
    patchedMaterials: celDiagnosticsState.patchedMaterials,
    outlinedMeshes: 0,
    sensorCleanMode: CEL_GLOBAL_UNIFORMS.uCelSensorClean.value > 0.5,
    sensorCleanTransitions: celDiagnosticsState.sensorCleanTransitions,
    sensorCleanVerified: celDiagnosticsState.sensorCleanVerified,
  };
}

const CEL_PARS_CHUNK = /* glsl */ `
uniform float uCelSensorClean;
uniform float uCelTime;
uniform vec3 uCelShadowColor;
uniform vec3 uCelRimColor;
uniform vec3 uCelInkColor;
uniform vec3 uCelSunDir;
uniform vec3 uCelMieColor;
uniform float uCelMieStrength;
uniform float uCelRimStrength;
uniform float uCelCreaseInk;
uniform float uCelShadowDepth;
uniform float uCelBroadSurface;

uniform vec3 uNoirCamPos;
uniform float uNoirStyleMode;
uniform float uNoirNightWeight;
uniform float uNoirWetness;
uniform float uNoirRainRate;
uniform float uNoirWetStretch;
uniform float uNoirBeckmann;
uniform float uNoirFilmRMax;
uniform float uNoirProxyGain;
uniform vec3 uNoirHemiSky;
uniform vec3 uNoirHemiGround;
uniform vec4 uNoirLightPosRange[6];
uniform vec4 uNoirLightColorInt[6];
uniform vec4 uNoirLightDirCone[6];

float noirHash12(vec2 p) {
  vec3 p3 = fract(vec3(p.xyx) * 0.1031);
  p3 += dot(p3, p3.yzx + 33.33);
  return fract((p3.x + p3.y) * p3.z);
}

#ifdef NOIR_BROAD_SURFACE
float noirNoise2(vec2 p) {
  vec2 i = floor(p);
  vec2 f = fract(p);
  f = f * f * (3.0 - 2.0 * f);
  float a = noirHash12(i);
  float b = noirHash12(i + vec2(1.0, 0.0));
  float c = noirHash12(i + vec2(0.0, 1.0));
  float d = noirHash12(i + vec2(1.0, 1.0));
  return mix(mix(a, b, f.x), mix(c, d, f.x), f.y);
}

vec3 noirFresnel(vec3 f0, float cosTheta) {
  float c = clamp(1.0 - clamp(cosTheta, 0.0, 1.0), 0.0, 1.0);
  float c2 = c * c;
  return f0 + (vec3(1.0) - f0) * (c2 * c2 * c);
}

vec3 evaluateNoirWetSpec(
  vec3 N,
  vec3 V,
  vec3 L,
  vec2 tangentXZ,
  float rough,
  float stretch,
  float useBeckmann,
  vec3 f0
) {
  float ndotv = dot(N, V);
  float ndotl = dot(N, L);
  if (ndotv <= 1e-4 || ndotl <= 1e-4) return vec3(0.0);
  vec3 H = V + L;
  float hLenSq = dot(H, H);
  if (hLenSq < 1e-8) return vec3(0.0);
  H *= inversesqrt(hLenSq);

  float ndoth = max(dot(N, H), 1e-4);
  float vdoth = max(dot(V, H), 1e-4);
  float alpha = max(rough * rough, 0.0196);
  float D = 0.0;
  float G = 0.0;

  if (useBeckmann > 0.5) {
    float z2 = max(ndoth * ndoth, 1e-4);
    float a2 = alpha * alpha;
    D = exp(-(1.0 - z2) / max(z2 * a2, 1e-5)) / max(3.14159265 * a2 * z2 * z2, 1e-5);
    float k = alpha * 0.79788456;
    G = (ndotv / (ndotv * (1.0 - k) + k)) * (ndotl / (ndotl * (1.0 - k) + k));
  } else {
    vec3 rawT = vec3(tangentXZ.x, 0.0, tangentXZ.y);
    vec3 projT = rawT - N * dot(N, rawT);
    vec3 T = length(projT) > 1e-4 ? normalize(projT) : vec3(1.0, 0.0, 0.0);
    vec3 B = normalize(cross(N, T));
    float ax = clamp(alpha * stretch, 0.0196, 0.65);
    float ay = clamp(alpha / max(stretch, 0.35), 0.0196, 0.65);
    float tx = dot(H, T) / ax;
    float by = dot(H, B) / ay;
    float denom = tx * tx + by * by + ndoth * ndoth;
    D = 1.0 / max(3.14159265 * ax * ay * denom * denom, 1e-5);
    float k = alpha * 0.5 + 0.02;
    G = (ndotv / (ndotv * (1.0 - k) + k)) * (ndotl / (ndotl * (1.0 - k) + k));
  }

  vec3 F = noirFresnel(f0, vdoth);
  return F * (D * G / max(4.0 * ndotv * ndotl, 1e-4));
}
#endif

vec3 evaluateDriveLowPolyShading(
  vec3 baseAlbedo,
  vec3 matDiffuse,
  vec3 directDiff,
  vec3 indirectDiff,
  vec3 directSpec,
  vec3 totalDiff,
  vec3 totalSpec,
  vec3 emissiveRad,
  vec3 viewPos,
  vec3 viewNormal,
  vec3 viewDir
) {
  if (uCelSensorClean > 0.5) {
    return totalDiff + totalSpec + emissiveRad;
  }

  const vec3 LUMA_W = vec3(0.2126, 0.7152, 0.0722);
  vec3 nNorm = normalize(viewNormal);
  vec3 vNorm = normalize(viewDir);
  vec3 worldNormal = normalize(inverseTransformDirection(nNorm, viewMatrix));
  vec3 worldViewOffset = (vec4(viewPos, 0.0) * viewMatrix).xyz;
  vec3 worldPos = uNoirCamPos + worldViewOffset;
  vec3 V = length(worldViewOffset) > 1e-4 ? normalize(-worldViewOffset) : inverseTransformDirection(vNorm, viewMatrix);
  float baseLum = max(dot(baseAlbedo, LUMA_W), 0.006);
  float nightW = clamp(uNoirNightWeight, 0.0, 1.0);
  float skyFactor = clamp(worldNormal.y * 0.5 + 0.5, 0.0, 1.0);

#ifdef NOIR_BROAD_SURFACE
  vec3 sDir = normalize(uCelSunDir);
  float wetness = clamp(uNoirWetness, 0.0, 1.0);
  float styleMode = uNoirStyleMode;
  float upMask = smoothstep(0.66, 0.92, worldNormal.y);
  // NOIR_BROAD_SURFACE is strictly attached to road, sidewalk & ground meshes:
  // distinguish white/yellow lane paint (baseLum > 0.52) and slightly lighter stone curbs (baseLum > 0.34)
  // while keeping procedural gray/dark asphalt 100% active for dual-roughness wet puddles & reflections!
  float isRoadPaint = upMask * smoothstep(0.50, 0.72, baseLum);
  float isStonePavement = upMask * smoothstep(0.30, 0.48, baseLum) * (1.0 - isRoadPaint);
  float isHorizontalRoad = upMask * (1.0 - 0.82 * isRoadPaint);

  float macroBasin = 0.58 * noirNoise2(worldPos.xz * 0.095) + 0.42 * noirNoise2(worldPos.xz * 0.34 + vec2(11.3, 4.7));
  float grain = noirNoise2(worldPos.xz * 15.5);
  float ripple = sin(worldPos.x * 10.5 + uCelTime * 4.2) * cos(worldPos.z * 9.8 - uCelTime * 3.6) * 0.5 + 0.5;
  float puddleBias = (styleMode > 2.5 && styleMode < 3.5) ? 0.16 : ((styleMode > 3.5) ? -0.08 : 0.04);
  float effWet = clamp(wetness + puddleBias * wetness, 0.0, 1.0);
  float puddleLip = 0.58 - 0.34 * effWet + 0.14 * isStonePavement;
  float puddleMask = isHorizontalRoad * smoothstep(puddleLip, puddleLip + 0.14, macroBasin) * smoothstep(0.10, 0.52, effWet);
  float coatP = (styleMode > 3.5) ? smoothstep(0.24, 0.80, puddleMask) : puddleMask;
  float dampMask = isHorizontalRoad * smoothstep(0.04, 0.72, effWet * (0.78 + 0.22 * grain) + 0.28 * puddleMask);
  float coat = dampMask * mix(0.28, 0.96, coatP) * mix(0.82, 1.0, grain);

  vec3 N = worldNormal;
  if (isHorizontalRoad > 0.01) {
    float rainRip = uNoirRainRate * coatP * 0.028 * (ripple - 0.5);
    N = normalize(worldNormal + vec3((grain - 0.5) * 0.09 * (1.0 - 0.74 * coat) + rainRip, 0.0, -rainRip));
  }

  float rAgg = mix(0.52, 0.36, dampMask) + (grain - 0.5) * 0.06;
  float rFilm = clamp(mix(uNoirFilmRMax, 0.135, coatP * (0.76 + 0.24 * grain)), 0.135, 0.56);

  vec3 surfAlbedo = baseAlbedo;
  if (isHorizontalRoad > 0.01) {
    vec3 dryAsphalt = mix(baseAlbedo * 0.34, vec3(0.068, 0.072, 0.082) * (0.86 + 0.28 * grain), 0.76 - 0.42 * isStonePavement);
    vec3 wetAsphalt = dryAsphalt * mix(1.0, 0.64, dampMask) * (1.0 - 0.22 * puddleMask);
    surfAlbedo = mix(baseAlbedo, wetAsphalt, isHorizontalRoad * (1.0 - isRoadPaint));
  } else if (isRoadPaint > 0.05 && nightW > 0.2) {
    // Tame isolated unlit paint peaks at night while preserving crisp lane legibility
    surfAlbedo = baseAlbedo * mix(1.0, 0.68, nightW);
  }

  vec3 hemiColor = mix(uNoirHemiGround * 0.62, uNoirHemiSky * 1.04, skyFactor);
  vec3 nightFloor = surfAlbedo * (hemiColor * (0.54 + 0.30 * skyFactor)) + surfAlbedo * vec3(0.045, 0.055, 0.075) + vec3(0.0032, 0.0042, 0.0060);
  // Preserve genuine PCF directional sun cast shadows on roads & sidewalks in Daylight Mode
  // while supplying open Mediterranean sky-dome irradiance + rough-aggregate sky sheen on horizontal road/curb surfaces
  // so sun shadows read as natural cool-slate (~2:1 contrast), never pitch-black!
  vec3 daySkyBounce = baseAlbedo * uNoirHemiSky * (0.34 + 0.18 * skyFactor)
    + uNoirHemiSky * (0.032 * upMask * (1.0 - 0.55 * isRoadPaint));
  vec3 dayLit = totalDiff + daySkyBounce + totalSpec * (1.0 - 0.38 * isHorizontalRoad);
  vec3 litColor = mix(dayLit, nightFloor + directDiff * 0.68 + directSpec * 0.44, nightW);

  if (coat > 0.01) {
    vec3 roadF0 = mix(vec3(0.038), vec3(0.026), coat);
    vec3 Fv = noirFresnel(roadF0, max(dot(N, V), 0.04));
    vec3 canyonSkyTint = mix(uNoirHemiSky * 1.15, uCelFogColor * 1.45, 0.42);
    // Puddle cores reflect humid urban night sky & amber horizon bounce distinctly from damp aggregate
    vec3 puddleSkyCore = canyonSkyTint * (0.65 + 1.15 * coatP);
    litColor += Fv * puddleSkyCore * coat * (0.62 + 0.85 * nightW);
  }

  if (uNoirProxyGain > 0.01) {
    vec2 viewAlongXZ = length(V.xz) > 1e-4 ? normalize(V.xz) : vec2(0.0, 1.0);
    vec3 accumPractical = vec3(0.0);
    for (int i = 0; i < 6; i++) {
      vec4 posRange = uNoirLightPosRange[i];
      if (posRange.w <= 0.5) continue;
      vec3 toLight = posRange.xyz - worldPos;
      float distSq = dot(toLight, toLight);
      if (distSq >= posRange.w * posRange.w) continue;
      float dist = sqrt(max(distSq, 0.0025));
      vec3 L = toLight / dist;
      float ndotl = dot(N, L);
      if (ndotl <= 0.0) continue;
      vec4 dirCone = uNoirLightDirCone[i];
      float spotAtten = dirCone.w > -0.95 ? smoothstep(dirCone.w, mix(dirCone.w, 1.0, 0.42), dot(-L, dirCone.xyz)) : 1.0;
      if (spotAtten <= 0.001) continue;
      vec4 colInt = uNoirLightColorInt[i];
      float rangeFalloff = 1.0 - smoothstep(posRange.w * 0.55, posRange.w, dist);
      vec3 E = colInt.rgb * (min(3.1, colInt.w * rangeFalloff * spotAtten / (distSq + 0.38)) * uNoirProxyGain);
      accumPractical += E * (ndotl * 0.31830988) * surfAlbedo;
      if (isHorizontalRoad > 0.05 && effWet > 0.04) {
        vec3 aggSpec = evaluateNoirWetSpec(N, V, L, viewAlongXZ, rAgg, 1.0, 0.0, vec3(0.038));
        vec3 filmSpec = evaluateNoirWetSpec(N, V, L, viewAlongXZ, rFilm, uNoirWetStretch, uNoirBeckmann, vec3(0.028));
        accumPractical += E * ndotl * (aggSpec * (1.0 - 0.50 * coat) + filmSpec * coat * 2.65);
      }
    }
    litColor += accumPractical;
  }
  return litColor + emissiveRad;
#else
  // Fast lightweight stylized-realistic shading for vehicles, pedestrians & buildings:
  // respects directional light cones (so rear brake light never bleeds into cockpit/wheels!)
  // and preserves crisp horizontal grazing silhouettes against wet dark asphalt.
  vec3 hemiColor = mix(uNoirHemiGround * 0.62, uNoirHemiSky * 1.06, skyFactor);
  vec3 nightEntity = baseAlbedo * (hemiColor * (0.60 + 0.30 * skyFactor) + vec3(0.055, 0.065, 0.085)) + vec3(0.0026, 0.0034, 0.0048) + directDiff * 0.68 + directSpec * 0.46;
  vec3 litColor = mix(totalDiff + totalSpec, nightEntity, nightW);

  if (uNoirProxyGain > 0.01) {
    vec3 entPractical = vec3(0.0);
    for (int i = 0; i < 4; i++) {
      vec4 posRange = uNoirLightPosRange[i];
      if (posRange.w <= 0.5) continue;
      vec3 toLight = posRange.xyz - worldPos;
      float distSq = dot(toLight, toLight);
      if (distSq >= posRange.w * posRange.w) continue;
      float dist = sqrt(max(distSq, 0.01));
      vec3 L = toLight / dist;
      float ndotl = max(dot(worldNormal, L), 0.0);
      if (ndotl <= 0.0) continue;
      vec4 dirCone = uNoirLightDirCone[i];
      float spotAtten = dirCone.w > -0.95 ? smoothstep(dirCone.w, mix(dirCone.w, 1.0, 0.45), dot(-L, dirCone.xyz)) : 1.0;
      if (spotAtten <= 0.001) continue;
      vec4 colInt = uNoirLightColorInt[i];
      float atten = (1.0 - dist / posRange.w);
      vec3 E = colInt.rgb * (min(2.0, colInt.w * atten * atten * spotAtten / (distSq + 0.75)) * uNoirProxyGain);
      vec3 H = normalize(V + L);
      // Soft satin specular lobe avoids hard triangular facets on low-poly vehicle hoods
      float spec = pow(max(dot(worldNormal, H), 0.0), 10.0) * 0.095;
      entPractical += E * ndotl * (baseAlbedo * 0.3183 + vec3(spec));
    }
    litColor += entPractical;
  }

  float ndotv = clamp(dot(nNorm, vNorm), 0.0, 1.0);
  float fres = (1.0 - ndotv) * (1.0 - ndotv);
  // Suppress upward roof sky-wash (prevents periwinkle SUV roof) while lifting horizontal pedestrian/curb silhouettes
  float horizRimMask = 1.0 - 0.74 * smoothstep(0.55, 0.94, worldNormal.y);
  vec3 rimTint = mix(uCelRimColor, uNoirHemiSky * 1.35 + vec3(0.08, 0.06, 0.04), nightW * 0.62);
  litColor += rimTint * (fres * uCelRimStrength * (0.28 + 0.16 * skyFactor) * horizRimMask);
  return litColor + emissiveRad;
#endif
}
`;

const STANDARD_OUTGOING_TARGET =
  "vec3 outgoingLight = totalDiffuse + totalSpecular + totalEmissiveRadiance;";

const STANDARD_OUTGOING_REPLACEMENT = /* glsl */ `
vec3 outgoingLight = evaluateDriveLowPolyShading(
  diffuseColor.rgb,
  material.diffuseColor,
  reflectedLight.directDiffuse,
  reflectedLight.indirectDiffuse,
  reflectedLight.directSpecular,
  totalDiffuse,
  totalSpecular,
  totalEmissiveRadiance,
  geometry.position,
  geometry.normal,
  geometry.viewDir
);
`;

/**
 * Upgrades a Three.js MeshStandardMaterial / MeshPhysicalMaterial in-place with
 * the unified 4-band anime cel-shading, colored navy shadows, stylized rim light,
 * and internal crease ink—while preserving all CPU-inspectable material properties
 * (roughness, metalness, color, map, vertexColors, flatShading, side, opacity)
 * and chaining any existing material.onBeforeCompile hook!
 */
export function applyCelMaterial(material, options = {}) {
  if (!material || typeof material !== "object") return material;
  if (material.userData?.celShaded) return material;
  const isStandardLike =
    material.isMeshStandardMaterial ||
    material.isMeshPhysicalMaterial;
  if (!isStandardLike) return material;
  // Skip fully transparent additive/glass overlays or pure black privacy glass
  if (material.blending === THREE.AdditiveBlending) return material;
  if (
    material.color &&
    material.color.r < 0.012 &&
    material.color.g < 0.012 &&
    material.color.b < 0.012 &&
    !material.vertexColors &&
    !material.map
  ) {
    return material;
  }

  const broadSurface =
    options.broadSurface !== undefined
      ? Boolean(options.broadSurface)
      : (options.rimStrength !== undefined && options.rimStrength <= 0.20 &&
          (options.creaseInk === undefined || options.creaseInk <= 0.40));
  const rimStrength = Number.isFinite(options.rimStrength) ? options.rimStrength : 0.14;
  const creaseInk = 0.0;
  const shadowDepth = Number.isFinite(options.shadowDepth) ? options.shadowDepth : 0.48;
  const cacheTag = `noirPBR1:${broadSurface ? "B" : "E"}:${rimStrength.toFixed(2)}:${shadowDepth.toFixed(2)}`;

  const previousOnBeforeCompile =
    typeof material.onBeforeCompile === "function" ? material.onBeforeCompile : null;
  const previousCacheKey =
    typeof material.customProgramCacheKey === "function"
      ? material.customProgramCacheKey.bind(material)
      : null;

  material.userData = material.userData || {};
  material.userData.celShaded = true;
  material.userData.celOptions = { rimStrength, creaseInk, shadowDepth };

  material.onBeforeCompile = function celOnBeforeCompile(shader, renderer) {
    if (previousOnBeforeCompile) {
      previousOnBeforeCompile.call(this, shader, renderer);
    }
    if (!shader?.fragmentShader || !shader.fragmentShader.includes(STANDARD_OUTGOING_TARGET)) {
      return;
    }
    shader.uniforms.uCelSensorClean = CEL_GLOBAL_UNIFORMS.uCelSensorClean;
    shader.uniforms.uCelTime = CEL_GLOBAL_UNIFORMS.uCelTime;
    shader.uniforms.uCelShadowColor = CEL_GLOBAL_UNIFORMS.uCelShadowColor;
    shader.uniforms.uCelRimColor = CEL_GLOBAL_UNIFORMS.uCelRimColor;
    shader.uniforms.uCelInkColor = CEL_GLOBAL_UNIFORMS.uCelInkColor;
    shader.uniforms.uCelFogColor = CEL_GLOBAL_UNIFORMS.uCelFogColor;
    shader.uniforms.uCelSunDir = CEL_GLOBAL_UNIFORMS.uCelSunDir;
    shader.uniforms.uCelMieColor = CEL_GLOBAL_UNIFORMS.uCelMieColor;
    shader.uniforms.uCelMieStrength = CEL_GLOBAL_UNIFORMS.uCelMieStrength;
    shader.uniforms.uNoirCamPos = CEL_GLOBAL_UNIFORMS.uNoirCamPos;
    shader.uniforms.uNoirStyleMode = CEL_GLOBAL_UNIFORMS.uNoirStyleMode;
    shader.uniforms.uNoirNightWeight = CEL_GLOBAL_UNIFORMS.uNoirNightWeight;
    shader.uniforms.uNoirWetness = CEL_GLOBAL_UNIFORMS.uNoirWetness;
    shader.uniforms.uNoirRainRate = CEL_GLOBAL_UNIFORMS.uNoirRainRate;
    shader.uniforms.uNoirWetStretch = CEL_GLOBAL_UNIFORMS.uNoirWetStretch;
    shader.uniforms.uNoirBeckmann = CEL_GLOBAL_UNIFORMS.uNoirBeckmann;
    shader.uniforms.uNoirFilmRMax = CEL_GLOBAL_UNIFORMS.uNoirFilmRMax;
    shader.uniforms.uNoirProxyGain = CEL_GLOBAL_UNIFORMS.uNoirProxyGain;
    shader.uniforms.uNoirHemiSky = CEL_GLOBAL_UNIFORMS.uNoirHemiSky;
    shader.uniforms.uNoirHemiGround = CEL_GLOBAL_UNIFORMS.uNoirHemiGround;
    shader.uniforms.uNoirLightPosRange = CEL_GLOBAL_UNIFORMS.uNoirLightPosRange;
    shader.uniforms.uNoirLightColorInt = CEL_GLOBAL_UNIFORMS.uNoirLightColorInt;
    shader.uniforms.uNoirLightDirCone = CEL_GLOBAL_UNIFORMS.uNoirLightDirCone;
    shader.uniforms.uCelRimStrength = { value: rimStrength };
    shader.uniforms.uCelCreaseInk = { value: creaseInk };
    shader.uniforms.uCelShadowDepth = { value: shadowDepth };
    shader.uniforms.uCelBroadSurface = { value: broadSurface ? 1.0 : 0.0 };

    if (!shader.fragmentShader.includes("evaluateDriveLowPolyShading")) {
      const broadDef = broadSurface ? "#define NOIR_BROAD_SURFACE 1\n" : "";
      shader.fragmentShader = shader.fragmentShader.replace(
        "#include <common>",
        `#include <common>\n${broadDef}uniform vec3 uCelFogColor;\n${CEL_PARS_CHUNK}`,
      );
    }
    shader.fragmentShader = shader.fragmentShader.replace(
      STANDARD_OUTGOING_TARGET,
      STANDARD_OUTGOING_REPLACEMENT,
    );
    if (shader.fragmentShader.includes("#include <fog_fragment>")) {
      shader.fragmentShader = shader.fragmentShader.replace(
        "#include <fog_fragment>",
        /* glsl */ `
        #ifdef USE_FOG
          #ifdef FOG_EXP2
            float celFogFactor = 1.0 - exp( - fogDensity * fogDensity * vFogDepth * vFogDepth );
          #else
            float celFogFactor = smoothstep( fogNear, fogFar, vFogDepth );
          #endif
          vec3 activeFogColor = fogColor;
          if ( uCelSensorClean < 0.5 ) {
            vec3 worldViewDir = inverseTransformDirection( -geometry.viewDir, viewMatrix );
            float mieAlign = max( dot( normalize( worldViewDir ), normalize( uCelSunDir ) ), 0.0 );
            float mieAmount = clamp( pow( mieAlign, 4.5 ) * uCelMieStrength, 0.0, 1.0 );
            activeFogColor = mix( uCelFogColor, uCelMieColor, mieAmount );
          }
          gl_FragColor.rgb = mix( gl_FragColor.rgb, activeFogColor, celFogFactor );
        #endif
        `,
      );
    }
  };

  material.customProgramCacheKey = function celCustomProgramCacheKey() {
    const prev = previousCacheKey ? previousCacheKey() : "";
    return prev ? `${prev}|${cacheTag}` : cacheTag;
  };

  material.needsUpdate = true;
  celDiagnosticsState.patchedMaterials++;
  return material;
}

/**
 * Traverses a Three.js Object3D hierarchy and applies cel-shading to all eligible
 * MeshStandardMaterials without duplicating shared materials or breaking disposal counts.
 */
export function applyCelHierarchy(root, options = {}) {
  if (!root?.traverse) return root;
  const visited = new Set();
  root.traverse((node) => {
    if (!node?.material) return;
    const mats = Array.isArray(node.material) ? node.material : [node.material];
    for (const mat of mats) {
      if (!mat || visited.has(mat)) continue;
      visited.add(mat);
      applyCelMaterial(mat, options);
    }
  });
  return root;
}

const sharedOutlineMaterials = new Map();

/**
 * Creates a GPU-lightweight inverted-hull (BackSide normal-extruded) graphic-novel
 * silhouette outline material that automatically hides itself during clean sensor passes.
 */
export function getInvertedHullOutlineMaterial({
  thickness = 0.022,
  color = CEL_PALETTE.inkOutlineHex,
} = {}) {
  const key = `${thickness.toFixed(4)}:${color}`;
  let mat = sharedOutlineMaterials.get(key);
  if (mat) return mat;

  mat = new THREE.ShaderMaterial({
    name: "cel-inverted-hull-outline",
    side: THREE.BackSide,
    depthTest: true,
    depthWrite: true,
    fog: true,
    uniforms: THREE.UniformsUtils.merge([
      THREE.UniformsLib.fog,
      {
        uOutlineThickness: { value: thickness },
        uOutlineColor: { value: new THREE.Color(color) },
        uCelSensorClean: CEL_GLOBAL_UNIFORMS.uCelSensorClean,
      },
    ]),
    vertexShader: /* glsl */ `
      #include <common>
      #include <fog_pars_vertex>
      #include <morphtarget_pars_vertex>
      #include <skinning_pars_vertex>
      uniform float uOutlineThickness;
      uniform float uCelSensorClean;
      void main() {
        #include <skinbase_vertex>
        #include <beginnormal_vertex>
        #include <morphnormal_vertex>
        #include <skinnormal_vertex>
        #include <defaultnormal_vertex>
        #include <begin_vertex>
        #include <morphtarget_vertex>
        #include <skinning_vertex>
        float effThick = uCelSensorClean > 0.5 ? 0.0 : uOutlineThickness;
        transformed += normalize(objectNormal) * effThick;
        #include <project_vertex>
        if (uCelSensorClean > 0.5) {
          gl_Position = vec4(2.0, 2.0, 2.0, 1.0);
        }
        #include <fog_vertex>
      }
    `,
    fragmentShader: /* glsl */ `
      #include <common>
      #include <fog_pars_fragment>
      uniform vec3 uOutlineColor;
      uniform float uCelSensorClean;
      void main() {
        if (uCelSensorClean > 0.5) discard;
        gl_FragColor = vec4(uOutlineColor, 1.0);
        #include <tonemapping_fragment>
        #include <encodings_fragment>
        #include <fog_fragment>
      }
    `,
  });
  mat.userData.sharedCelOutline = true;
  sharedOutlineMaterials.set(key, mat);
  return mat;
}

/**
 *Inverted-hull black cartoon outlines are eliminated in the `#DRIVE` low-poly aesthetic.
 * Kept as a clean no-op returning `null` so `outlinedMeshes` stays strictly `0`.
 */
export function attachInvertedHullOutline(_mesh, _options = {}) {
  return null;
}
