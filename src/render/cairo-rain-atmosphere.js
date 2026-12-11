import * as THREE from "three";
import { CEL_GLOBAL_UNIFORMS } from "./cel-shader.js";

const noPick = () => {};

function mix32(x) {
  let v = x >>> 0;
  v ^= v >>> 16;
  v = Math.imul(v, 0x7feb352d) >>> 0;
  v ^= v >>> 15;
  v = Math.imul(v, 0x846ca68b) >>> 0;
  v ^= v >>> 16;
  return v >>> 0;
}

function seededFloat(seed, salt) {
  return (mix32((seed ^ Math.imul(salt >>> 0, 0x9e3779b1)) >>> 0) >>> 8) / 16777216;
}

function createSoftConeTexture() {
  const w = 64, h = 128;
  const data = new Uint8Array(w * h * 4);
  for (let y = 0; y < h; y++) {
    const v = y / (h - 1); // 0 at apex, 1 at far mouth
    const axial = Math.sin(Math.min(1, v) * Math.PI) * Math.pow(1 - v, 0.78);
    for (let x = 0; x < w; x++) {
      const u = (x / (w - 1)) * 2 - 1;
      const radial = Math.exp(-(u * u) * 3.1);
      const a = Math.round(Math.max(0, Math.min(1, axial * radial * 0.68)) * 255);
      const o = (y * w + x) * 4;
      data[o] = 255;
      data[o + 1] = 238;
      data[o + 2] = 204;
      data[o + 3] = a;
    }
  }
  const tex = new THREE.DataTexture(data, w, h, THREE.RGBAFormat);
  tex.name = "cairo-volumetric-beam-alpha";
  tex.minFilter = THREE.LinearFilter;
  tex.magFilter = THREE.LinearFilter;
  tex.wrapS = THREE.ClampToEdgeWrapping;
  tex.wrapT = THREE.ClampToEdgeWrapping;
  tex.needsUpdate = true;
  return tex;
}

function createSoftHaloTexture() {
  const s = 64;
  const data = new Uint8Array(s * s * 4);
  for (let y = 0; y < s; y++) {
    const dy = (y / (s - 1)) * 2 - 1;
    for (let x = 0; x < s; x++) {
      const dx = (x / (s - 1)) * 2 - 1;
      const r2 = dx * dx + dy * dy;
      const falloff = Math.max(0, 1 - r2);
      const a = Math.round(Math.pow(falloff, 2.2) * 255);
      const o = (y * s + x) * 4;
      data[o] = 255;
      data[o + 1] = 255;
      data[o + 2] = 255;
      data[o + 3] = a;
    }
  }
  const tex = new THREE.DataTexture(data, s, s, THREE.RGBAFormat);
  tex.name = "cairo-emitter-halo-alpha";
  tex.minFilter = THREE.LinearFilter;
  tex.magFilter = THREE.LinearFilter;
  tex.wrapS = THREE.ClampToEdgeWrapping;
  tex.wrapT = THREE.ClampToEdgeWrapping;
  tex.needsUpdate = true;
  return tex;
}

/**
 * GPU-lightweight 3D Rainfall Streaks, Ground Rain Splash Rings,
 * Instanced Wet-Asphalt Emissive Reflection Streaks & Sidewalk Spill Pools,
 * Soft Storefront/Streetlamp Mist Halos, and Volumetric Headlight/Lamp Cones.
 *
 * Strictly presentation-only:
 * - Zero mutation to World state or vehicle physics.
 * - Automatically hidden when `uCelSensorClean > 0.5` (CV visionCamera clean pass)
 *   and suppressed inside cockpit cabin so rain streaks never clip through dashboard.
 */
export function createCairoRainAtmosphere(scene, world) {
  const root = new THREE.Group();
  root.name = "cairo-rain-and-atmosphere-fx";
  root.renderOrder = 8;
  root.visible = false;
  scene.add(root);

  // 1. GPU Instanced Stratified 3D Rain Streaks (2,800 camera-centered streaks, non-squared additive)
  const STREAK_COUNT = 2800;
  const streakQuad = new THREE.PlaneGeometry(1, 1);
  const streakSeeds = new Float32Array(STREAK_COUNT * 4);
  for (let i = 0; i < STREAK_COUNT; i++) {
    streakSeeds[i * 4 + 0] = seededFloat(i + 1, 101); // rx in [0..1]
    streakSeeds[i * 4 + 1] = seededFloat(i + 1, 202); // rz in [0..1]
    streakSeeds[i * 4 + 2] = seededFloat(i + 1, 303); // phase + shell selector
    streakSeeds[i * 4 + 3] = seededFloat(i + 1, 404); // rate threshold
  }
  streakQuad.setAttribute("aRainSeed", new THREE.InstancedBufferAttribute(streakSeeds, 4));

  const rainUniforms = {
    uRainTime: { value: 0 },
    uRainRate: { value: 0 },
    uRainCamPos: { value: new THREE.Vector3() },
    uRainWind: { value: new THREE.Vector2(0.85, -0.42) },
    uRainTint: { value: new THREE.Color(0xb8d0e8) },
    uRainWarmTint: { value: new THREE.Color(0xffc982) },
    uCelSensorClean: CEL_GLOBAL_UNIFORMS.uCelSensorClean,
    uMinNearDist: { value: 1.35 },
  };

  const streakMat = new THREE.ShaderMaterial({
    name: "cairo-3d-rain-streaks-mat",
    uniforms: rainUniforms,
    transparent: true,
    depthTest: true,
    depthWrite: false,
    side: THREE.DoubleSide,
    blending: THREE.CustomBlending,
    blendSrc: THREE.OneFactor,
    blendDst: THREE.OneFactor,
    toneMapped: false,
    vertexShader: /* glsl */ `
      attribute vec4 aRainSeed;
      uniform float uRainTime;
      uniform float uRainRate;
      uniform vec3 uRainCamPos;
      uniform vec2 uRainWind;
      uniform float uCelSensorClean;
      uniform float uMinNearDist;
      varying vec2 vUv;
      varying float vDropAlpha;
      varying float vWarmMix;

      void main() {
        vUv = uv;
        if (uCelSensorClean > 0.5 || uRainRate <= 0.015 || aRainSeed.w > min(1.0, uRainRate * 1.35 + 0.08)) {
          vDropAlpha = 0.0;
          gl_Position = vec4(2.0, 2.0, 2.0, 1.0);
          return;
        }
        // Stratify 45% into crisp near-camera shell (16m box) and 55% into mid-field shell (40m box)
        float nearShell = step(0.55, fract(aRainSeed.z * 3.71));
        float boxSpan = mix(40.0, 15.5, nearShell);
        float heightSpan = mix(18.0, 11.5, nearShell);
        float speed = mix(9.5, 14.5, fract(aRainSeed.w * 7.13));
        float cycle = fract(uRainTime * (speed / heightSpan) + aRainSeed.z);
        float relY = (1.0 - cycle) * heightSpan - mix(3.8, 2.4, nearShell);

        float worldX = floor((uRainCamPos.x - aRainSeed.x * boxSpan) / boxSpan + 0.5) * boxSpan + aRainSeed.x * boxSpan + uRainWind.x * cycle * 1.9;
        float worldZ = floor((uRainCamPos.z - aRainSeed.y * boxSpan) / boxSpan + 0.5) * boxSpan + aRainSeed.y * boxSpan + uRainWind.y * cycle * 1.9;
        float worldY = max(-0.02, uRainCamPos.y + relY);

        vec3 dropCenter = vec3(worldX, worldY, worldZ);
        vec3 toCam = uRainCamPos - dropCenter;
        float dist = length(toCam);
        float maxDist = mix(27.5, 11.5, nearShell);

        if (dist < uMinNearDist || dist > maxDist) {
          vDropAlpha = 0.0;
          gl_Position = vec4(2.0, 2.0, 2.0, 1.0);
          return;
        }

        vec3 fallDir = normalize(vec3(uRainWind.x, -speed, uRainWind.y));
        vec3 sideDir = cross(fallDir, toCam / max(dist, 1e-3));
        float sideLen = length(sideDir);
        sideDir = sideLen > 1e-4 ? (sideDir / sideLen) : vec3(1.0, 0.0, 0.0);

        float streakLen = mix(0.32, 0.68, fract(aRainSeed.z * 13.7)) * (0.85 + 0.55 * uRainRate);
        // Ensure >= 1.8..3.0 px screen-space width so streaks read crisply against dark walls & roads
        float minMetricW = max(0.014, dist * 0.00145);
        float streakHalfW = max(minMetricW, mix(0.013, 0.024, fract(aRainSeed.x * 19.3)));

        vec3 worldVert = dropCenter + sideDir * (position.x * streakHalfW * 2.0) + fallDir * (position.y * streakLen);
        float nearFade = smoothstep(uMinNearDist, uMinNearDist + 1.2, dist);
        float farFade = 1.0 - smoothstep(maxDist * 0.70, maxDist, dist);
        vDropAlpha = nearFade * farFade * (0.14 + 0.24 * uRainRate) * mix(0.82, 1.18, nearShell);
        vWarmMix = smoothstep(0.38, 0.92, fract(aRainSeed.x * 5.3 + aRainSeed.y * 3.1));

        gl_Position = projectionMatrix * viewMatrix * vec4(worldVert, 1.0);
      }
    `,
    fragmentShader: /* glsl */ `
      uniform vec3 uRainTint;
      uniform vec3 uRainWarmTint;
      uniform float uCelSensorClean;
      varying vec2 vUv;
      varying float vDropAlpha;
      varying float vWarmMix;

      void main() {
        if (uCelSensorClean > 0.5 || vDropAlpha <= 0.002) discard;
        float across = 1.0 - abs(vUv.x * 2.0 - 1.0);
        float along = smoothstep(0.0, 0.18, vUv.y) * (1.0 - smoothstep(0.76, 1.0, vUv.y));
        float a = smoothstep(0.0, 0.85, across) * along * vDropAlpha;
        if (a <= 0.002) discard;
        vec3 col = mix(uRainTint, uRainWarmTint, vWarmMix * 0.58);
        gl_FragColor = vec4(col * a, 1.0);
      }
    `,
  });

  const rainStreaks = new THREE.InstancedMesh(streakQuad, streakMat, STREAK_COUNT);
  rainStreaks.name = "cairo-rain-streaks-instanced";
  rainStreaks.frustumCulled = false;
  rainStreaks.raycast = noPick;
  rainStreaks.renderOrder = 9;
  const identity = new THREE.Matrix4();
  for (let i = 0; i < STREAK_COUNT; i++) rainStreaks.setMatrixAt(i, identity);
  rainStreaks.instanceMatrix.needsUpdate = true;
  root.add(rainStreaks);

  // 2. Ground Rain Splash Ripples (260 instanced expanding rings on wet asphalt around camera)
  const SPLASH_COUNT = 260;
  const splashQuad = new THREE.PlaneGeometry(1, 1);
  splashQuad.rotateX(-Math.PI / 2);
  const splashSeeds = new Float32Array(SPLASH_COUNT * 4);
  for (let i = 0; i < SPLASH_COUNT; i++) {
    splashSeeds[i * 4 + 0] = seededFloat(i + 501, 11) * 2 - 1;
    splashSeeds[i * 4 + 1] = seededFloat(i + 501, 22) * 2 - 1;
    splashSeeds[i * 4 + 2] = seededFloat(i + 501, 33);
    splashSeeds[i * 4 + 3] = 0.34 + 0.32 * seededFloat(i + 501, 44);
  }
  splashQuad.setAttribute("aSplashSeed", new THREE.InstancedBufferAttribute(splashSeeds, 4));

  const splashUniforms = {
    uRainTime: rainUniforms.uRainTime,
    uRainRate: rainUniforms.uRainRate,
    uWetness: { value: 0 },
    uCamXZ: { value: new THREE.Vector2() },
    uGroundY: { value: 0.128 },
    uSplashTint: { value: new THREE.Color(0xc4daf0) },
    uCelSensorClean: CEL_GLOBAL_UNIFORMS.uCelSensorClean,
  };

  const splashMat = new THREE.ShaderMaterial({
    name: "cairo-rain-splash-rings-mat",
    uniforms: splashUniforms,
    transparent: true,
    depthTest: true,
    depthWrite: false,
    blending: THREE.CustomBlending,
    blendSrc: THREE.OneFactor,
    blendDst: THREE.OneFactor,
    polygonOffset: true,
    polygonOffsetFactor: -4,
    polygonOffsetUnits: -4,
    toneMapped: false,
    vertexShader: /* glsl */ `
      attribute vec4 aSplashSeed;
      uniform float uRainTime;
      uniform float uRainRate;
      uniform float uWetness;
      uniform vec2 uCamXZ;
      uniform float uGroundY;
      uniform float uCelSensorClean;
      varying vec2 vLocalXZ;
      varying float vAge;
      varying float vActive;

      void main() {
        if (uCelSensorClean > 0.5 || uRainRate <= 0.03 || uWetness <= 0.15) {
          vActive = 0.0;
          gl_Position = vec4(2.0, 2.0, 2.0, 1.0);
          return;
        }
        float life = aSplashSeed.w;
        float t = uRainTime / life + aSplashSeed.z * 17.0;
        float cycleIdx = floor(t);
        vAge = fract(t);

        float cellSpan = 22.0;
        float jx = fract(sin(cycleIdx * 12.9898 + aSplashSeed.x * 78.233) * 43758.5453) - 0.5;
        float jz = fract(sin(cycleIdx * 39.3467 + aSplashSeed.y * 19.173) * 24634.6345) - 0.5;
        float wx = floor(uCamXZ.x / cellSpan + 0.5) * cellSpan + (aSplashSeed.x * 0.5 + jx * 0.5) * cellSpan;
        float wz = floor(uCamXZ.y / cellSpan + 0.5) * cellSpan + (aSplashSeed.y * 0.5 + jz * 0.5) * cellSpan;

        float radius = 0.06 + vAge * 0.34;
        vLocalXZ = position.xz * 2.0;
        vActive = uRainRate * uWetness;
        vec3 wp = vec3(wx + position.x * radius * 2.2, uGroundY, wz + position.z * radius * 2.2);
        gl_Position = projectionMatrix * viewMatrix * vec4(wp, 1.0);
      }
    `,
    fragmentShader: /* glsl */ `
      uniform vec3 uSplashTint;
      uniform float uCelSensorClean;
      varying vec2 vLocalXZ;
      varying float vAge;
      varying float vActive;

      void main() {
        if (uCelSensorClean > 0.5 || vActive <= 0.01) discard;
        float r = length(vLocalXZ);
        float ring = exp(-pow((r - 0.78) / 0.12, 2.0)) + 0.40 * exp(-pow((r - 0.44) / 0.14, 2.0));
        float env = smoothstep(0.0, 0.12, vAge) * pow(1.0 - vAge, 1.6);
        float a = ring * env * 0.22 * vActive;
        if (a <= 0.002) discard;
        gl_FragColor = vec4(uSplashTint * a, 1.0);
      }
    `,
  });

  const splashMesh = new THREE.InstancedMesh(splashQuad, splashMat, SPLASH_COUNT);
  splashMesh.name = "cairo-rain-splash-rings";
  splashMesh.frustumCulled = false;
  splashMesh.raycast = noPick;
  splashMesh.renderOrder = 7;
  for (let i = 0; i < SPLASH_COUNT; i++) splashMesh.setMatrixAt(i, identity);
  splashMesh.instanceMatrix.needsUpdate = true;
  root.add(splashMesh);

  // 3. Instanced Wet-Road Emissive Reflection Streaks & Sidewalk/Lamp Spill Pools (180 emitters in 1 draw call!)
  // Projects fragmented view-directed reflections of emerald 24h pharmacy crosses, warm ahwas/bakeries,
  // and 2200K sodium streetlamps directly onto damp asphalt & standing puddles.
  const MAX_REFLECTIONS = 180;
  const reflGeo = new THREE.PlaneGeometry(1, 1);
  reflGeo.rotateX(-Math.PI / 2);
  // Shift quad so local Z=0 sits under emitter and local +Z stretches toward camera!
  reflGeo.translate(0, 0, 0.36);

  const reflUniforms = {
    uRainTime: rainUniforms.uRainTime,
    uWetness: splashUniforms.uWetness,
    uRainRate: rainUniforms.uRainRate,
    uNightWeight: { value: 0 },
    uCelSensorClean: CEL_GLOBAL_UNIFORMS.uCelSensorClean,
  };

  const reflMat = new THREE.ShaderMaterial({
    name: "cairo-wet-emissive-reflections-mat",
    uniforms: reflUniforms,
    transparent: true,
    depthTest: true,
    depthWrite: false,
    blending: THREE.CustomBlending,
    blendSrc: THREE.OneFactor,
    blendDst: THREE.OneFactor,
    polygonOffset: true,
    polygonOffsetFactor: -3,
    polygonOffsetUnits: -3,
    toneMapped: false,
    vertexShader: /* glsl */ `
      varying vec2 vUv;
      varying vec3 vWorldPos;
      varying vec3 vTint;

      void main() {
        vUv = uv;
        #ifdef USE_INSTANCING_COLOR
          vTint = instanceColor;
        #else
          vTint = vec3(1.0, 0.72, 0.38);
        #endif
        vec4 wp = modelMatrix * instanceMatrix * vec4(position, 1.0);
        vWorldPos = wp.xyz;
        gl_Position = projectionMatrix * viewMatrix * wp;
      }
    `,
    fragmentShader: /* glsl */ `
      uniform float uRainTime;
      uniform float uWetness;
      uniform float uRainRate;
      uniform float uNightWeight;
      uniform float uCelSensorClean;
      varying vec2 vUv;
      varying vec3 vWorldPos;
      varying vec3 vTint;

      float hash21(vec2 p) {
        p = fract(p * vec2(123.34, 456.21));
        p += dot(p, p + 45.32);
        return fract(p.x * p.y);
      }
      float vnoise(vec2 p) {
        vec2 i = floor(p);
        vec2 f = fract(p);
        vec2 u = f * f * (3.0 - 2.0 * f);
        return mix(
          mix(hash21(i), hash21(i + vec2(1.0, 0.0)), u.x),
          mix(hash21(i + vec2(0.0, 1.0)), hash21(i + vec2(1.0, 1.0)), u.x),
          u.y
        );
      }

      void main() {
        if (uCelSensorClean > 0.5 || uNightWeight <= 0.08) discard;
        // Soft round sidewalk/curb spill pool near emitter (vUv.y ~ 0.14..0.42) + narrow elongated wet-asphalt reflection streak (vUv.y ~ 0.20..0.98)
        float u = vUv.x * 2.0 - 1.0;
        float v = vUv.y;

        // Subtle diffuse spill pool around lamp/storefront base without washing dark 2 AM asphalt
        vec2 poolRel = vec2(u * 1.15, (v - 0.20) * 2.85);
        float poolMask = exp(-dot(poolRel, poolRel) * 3.1) * 0.068;

        // Narrow view-stretched wet specular streak broken by standing puddle basins & rain ripples
        float basin = 0.60 * vnoise(vWorldPos.xz * 0.16) + 0.40 * vnoise(vWorldPos.xz * 0.55 + vec2(7.3, 2.9));
        float grain = vnoise(vWorldPos.xz * 4.8 + vec2(0.0, uRainTime * 0.35));
        float ripple = sin(vWorldPos.x * 11.0 + uRainTime * 4.5) * cos(vWorldPos.z * 10.5 - uRainTime * 3.8) * 0.5 + 0.5;
        float breakup = smoothstep(0.28, 0.76, basin + 0.18 * grain);

        float streakWidth = mix(0.14, 0.28, v);
        float latCore = exp(-pow(u / streakWidth, 2.0));
        float axialStreak = smoothstep(0.03, 0.16, v) * pow(max(0.0, 1.0 - v), 1.32);
        float wetMod = smoothstep(0.08, 0.72, uWetness) * (0.46 + 0.96 * breakup) * mix(1.0, 0.80 + 0.44 * ripple, uRainRate * 0.65);
        float streakMask = latCore * axialStreak * wetMod * 0.58;

        float totalVal = (poolMask + streakMask) * uNightWeight;
        if (totalVal <= 0.003) discard;
        gl_FragColor = vec4(vTint * totalVal, 1.0);
      }
    `,
  });

  const wetReflections = new THREE.InstancedMesh(reflGeo, reflMat, MAX_REFLECTIONS);
  wetReflections.name = "cairo-wet-emissive-reflections";
  wetReflections.count = 0;
  wetReflections.frustumCulled = false;
  wetReflections.raycast = noPick;
  wetReflections.renderOrder = 5;
  wetReflections.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
  for (let i = 0; i < MAX_REFLECTIONS; i++) {
    wetReflections.setColorAt(i, new THREE.Color(0xffa84c));
  }
  root.add(wetReflections);

  // 4. Soft Storefront & Streetlamp Atmospheric Mist Halos (96 camera-facing billboards in 1 draw call)
  const MAX_HALOS = 96;
  const haloTex = createSoftHaloTexture();
  const haloGeo = new THREE.PlaneGeometry(1, 1);
  const haloMat = new THREE.MeshBasicMaterial({
    name: "cairo-emitter-mist-halo-mat",
    map: haloTex,
    transparent: true,
    opacity: 0.24,
    depthTest: true,
    depthWrite: false,
    blending: THREE.AdditiveBlending,
    toneMapped: false,
  });
  const mistHalos = new THREE.InstancedMesh(haloGeo, haloMat, MAX_HALOS);
  mistHalos.name = "cairo-emitter-mist-halos";
  mistHalos.count = 0;
  mistHalos.frustumCulled = false;
  mistHalos.raycast = noPick;
  mistHalos.renderOrder = 8;
  mistHalos.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
  for (let i = 0; i < MAX_HALOS; i++) {
    mistHalos.setColorAt(i, new THREE.Color(0xffb464));
  }
  root.add(mistHalos);

  // 5. Soft Atmospheric Headlight & Streetlamp Volumetric Haze Cones (beauty-only)
  const coneTex = createSoftConeTexture();
  const coneGeo = new THREE.PlaneGeometry(1, 1);
  coneGeo.translate(0, -0.5, 0); // Apex at local origin, extends along -Y
  const coneMat = new THREE.MeshBasicMaterial({
    name: "cairo-volumetric-light-cone-mat",
    map: coneTex,
    transparent: true,
    opacity: 0.30,
    depthTest: true,
    depthWrite: false,
    side: THREE.DoubleSide,
    blending: THREE.AdditiveBlending,
    toneMapped: false,
  });

  const MAX_LAMP_CONES = 14; // 2 player headlights + up to 12 nearest sodium streetlamps
  const lampCones = new THREE.InstancedMesh(coneGeo, coneMat, MAX_LAMP_CONES);
  lampCones.name = "cairo-volumetric-lamp-cones";
  lampCones.count = 0;
  lampCones.frustumCulled = false;
  lampCones.raycast = noPick;
  lampCones.renderOrder = 8;
  lampCones.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
  for (let i = 0; i < MAX_LAMP_CONES; i++) {
    lampCones.setColorAt(i, new THREE.Color(0xffb464));
  }
  root.add(lampCones);

  const _coneObj = new THREE.Object3D();
  const _coneCol = new THREE.Color();
  const _camPos = new THREE.Vector3();
  const _camQuat = new THREE.Quaternion();
  const _upAxis = new THREE.Vector3(0, -1, 0);
  const _beamDir = new THREE.Vector3();
  let sensorHidden = false;
  let lastRainRate = 0;
  let lastWetness = 0;
  let activeConeCount = 0;
  let activeReflectionCount = 0;
  let activeHaloCount = 0;

  function setSensorCleanMode(clean) {
    sensorHidden = Boolean(clean);
    root.visible = !sensorHidden && (lastRainRate > 0.01 || activeConeCount > 0 || activeReflectionCount > 0);
  }

  function update({
    camera,
    timeS = 0,
    rainRate = 0.55,
    wetness = 0.68,
    nightWeight = 1.0,
    cameraMode = "chase",
    player = null,
    lamps = null,
    practicalAnchors = null,
    lampColorHex = 0xffa448,
    elevationAt = null,
  } = {}) {
    lastRainRate = Math.max(0, Math.min(1, Number.isFinite(rainRate) ? rainRate : 0));
    lastWetness = Math.max(0, Math.min(1, Number.isFinite(wetness) ? wetness : 0));

    if (camera?.matrixWorld) {
      _camPos.setFromMatrixPosition(camera.matrixWorld);
      camera.getWorldQuaternion(_camQuat);
    } else if (camera?.position) {
      _camPos.copy(camera.position);
      if (camera.quaternion) _camQuat.copy(camera.quaternion);
    }

    rainUniforms.uRainTime.value = timeS;
    rainUniforms.uRainRate.value = lastRainRate;
    rainUniforms.uRainCamPos.value.copy(_camPos);
    rainUniforms.uMinNearDist.value = cameraMode === "driver" ? 2.45 : 1.20;

    splashUniforms.uWetness.value = lastWetness;
    splashUniforms.uCamXZ.value.set(_camPos.x, _camPos.z);
    const groundElev = typeof elevationAt === "function" ? elevationAt(_camPos.x, _camPos.z) : 0;
    splashUniforms.uGroundY.value = 0.132 + (Number.isFinite(groundElev) ? groundElev : 0);

    reflUniforms.uNightWeight.value = nightWeight;

    let coneIdx = 0;
    let reflIdx = 0;
    let haloIdx = 0;

    if (nightWeight > 0.12) {
      const hazeBoost = 0.62 + 0.68 * Math.max(lastRainRate, lastWetness * 0.55);
      coneMat.opacity = Math.min(0.38, 0.22 * nightWeight * hazeBoost);
      haloMat.opacity = Math.min(0.32, 0.18 * nightWeight * hazeBoost);

      // A. Practical Storefront Emitters (24h emerald pharmacies, warm ahwas, bakeries, kiosks)
      // Always prioritized first so every nearby storefront casts unmistakable colored reflections onto wet asphalt!
      if (Array.isArray(practicalAnchors) && practicalAnchors.length > 0) {
        const lampStride = Math.max(1, Math.floor(practicalAnchors.length / 84));
        for (let i = 0; i < practicalAnchors.length && reflIdx < 90; i += lampStride) {
          const an = practicalAnchors[i];
          if (!an) continue;
          const ax = an.x + (an.nx ?? 0) * 2.1;
          const az = an.z + (an.nz ?? 0) * 2.1;
          const dx = _camPos.x - ax;
          const dz = _camPos.z - az;
          const dSq = dx * dx + dz * dz;
          if (dSq > 92 * 92) continue;

          const yawToCam = Math.atan2(dx, dz);
          const gy = (typeof elevationAt === "function" ? elevationAt(ax, az) : 0) + 0.045;
          const dist = Math.sqrt(Math.max(dSq, 1.0));
          const widthM = Math.max(2.6, Math.min(5.8, (an.widthM ?? 3.4) * 1.15));
          const lengthM = Math.min(11.5, Math.max(4.4, dist * 0.42));
          const boost = (an.intensity ?? 1.0) * 0.62;

          _coneObj.position.set(ax, gy, az);
          _coneObj.rotation.set(0, yawToCam, 0);
          _coneObj.scale.set(widthM, 1, lengthM);
          _coneObj.updateMatrix();
          wetReflections.setMatrixAt(reflIdx, _coneObj.matrix);
          _coneCol.setHex(an.colorHex ?? 0xffb454).multiplyScalar(boost);
          wetReflections.setColorAt(reflIdx, _coneCol);
          reflIdx++;

          if (haloIdx < MAX_HALOS && dSq < 78 * 78 && dSq > 2.5 * 2.5) {
            _coneObj.position.set(an.x + (an.nx ?? 0) * 0.35, an.y ?? 3.1, an.z + (an.nz ?? 0) * 0.35);
            _coneObj.quaternion.copy(_camQuat);
            const hScale = Math.max(2.8, (an.widthM ?? 3.2) * 1.25);
            _coneObj.scale.set(hScale, hScale * 0.62, 1);
            _coneObj.updateMatrix();
            mistHalos.setMatrixAt(haloIdx, _coneObj.matrix);
            _coneCol.setHex(an.colorHex ?? 0xffb454).multiplyScalar(0.85);
            mistHalos.setColorAt(haloIdx, _coneCol);
            haloIdx++;
          }
        }
      }

      // B. Player twin warm-yellow headlight beams + wet road forward reflection streaks
      if (player && Number.isFinite(player.x) && Number.isFinite(player.z)) {
        const py = 0.12 + (typeof elevationAt === "function" ? elevationAt(player.x, player.z) : 0) + (player.y ?? 0);
        const s = Math.sin(player.heading ?? 0);
        const c = Math.cos(player.heading ?? 0);
        const rx = c, rz = -s;
        if (cameraMode !== "driver") {
          _beamDir.set(s, -0.11, c).normalize();
          for (const side of [-0.66, 0.66]) {
            if (coneIdx >= MAX_LAMP_CONES) break;
            _coneObj.position.set(
              player.x + s * 2.15 + rx * side,
              py + 0.68,
              player.z + c * 2.15 + rz * side,
            );
            _coneObj.quaternion.setFromUnitVectors(_upAxis, _beamDir);
            _coneObj.scale.set(3.8, 14.5, 3.8);
            _coneObj.updateMatrix();
            lampCones.setMatrixAt(coneIdx, _coneObj.matrix);
            lampCones.setColorAt(coneIdx, _coneCol.setHex(0xffe2a2));
            coneIdx++;
          }
        }
      }

      // C. Streetlamp Sodium Pools, Wet-Asphalt Streaks, Mist Halos & Downward Volumetric Cones
      if (Array.isArray(lamps) && lamps.length > 0) {
        for (let pass = 0; pass < lamps.length; pass++) {
          const lamp = lamps[pass];
          if (!lamp) continue;
          const dx = _camPos.x - lamp.x;
          const dz = _camPos.z - lamp.z;
          const dSq = dx * dx + dz * dz;
          if (dSq > 115 * 115) continue;

          if (reflIdx < MAX_REFLECTIONS) {
            const yawToCam = Math.atan2(dx, dz);
            const gy = (lamp.y ?? 0.04) + 0.04;
            const dist = Math.sqrt(Math.max(dSq, 1.0));
            _coneObj.position.set(lamp.x, gy, lamp.z);
            _coneObj.rotation.set(0, yawToCam, 0);
            _coneObj.scale.set(6.4, 1, Math.min(14.0, Math.max(6.2, dist * 0.38)));
            _coneObj.updateMatrix();
            wetReflections.setMatrixAt(reflIdx, _coneObj.matrix);
            _coneCol.setHex(lamp.colorHex ?? lampColorHex).multiplyScalar(0.54);
            wetReflections.setColorAt(reflIdx, _coneCol);
            reflIdx++;
          }

          if (haloIdx < MAX_HALOS && dSq < 88 * 88 && dSq > 4.0 * 4.0) {
            _coneObj.position.set(lamp.x, (lamp.y ?? 0.07) + 5.65, lamp.z);
            _coneObj.quaternion.copy(_camQuat);
            _coneObj.scale.set(3.4, 3.4, 1);
            _coneObj.updateMatrix();
            mistHalos.setMatrixAt(haloIdx, _coneObj.matrix);
            _coneCol.setHex(lamp.colorHex ?? lampColorHex).multiplyScalar(0.92);
            mistHalos.setColorAt(haloIdx, _coneCol);
            haloIdx++;
          }

          if (cameraMode !== "driver" && coneIdx < MAX_LAMP_CONES && dSq < 68 * 68 && dSq > 4.5 * 4.5) {
            const ly = (lamp.y ?? 0.07) + 5.75;
            _coneObj.position.set(lamp.x, ly, lamp.z);
            _coneObj.quaternion.identity();
            _coneObj.scale.set(5.2, 5.8, 5.2);
            _coneObj.updateMatrix();
            lampCones.setMatrixAt(coneIdx, _coneObj.matrix);
            lampCones.setColorAt(coneIdx, _coneCol.setHex(lamp.colorHex ?? lampColorHex));
            coneIdx++;
          }
        }
      }
    }

    activeConeCount = coneIdx;
    lampCones.count = coneIdx;
    lampCones.visible = coneIdx > 0 && !sensorHidden;
    if (coneIdx > 0) {
      lampCones.instanceMatrix.needsUpdate = true;
      if (lampCones.instanceColor) lampCones.instanceColor.needsUpdate = true;
    }

    activeReflectionCount = reflIdx;
    wetReflections.count = reflIdx;
    wetReflections.visible = reflIdx > 0 && !sensorHidden;
    if (reflIdx > 0) {
      wetReflections.instanceMatrix.needsUpdate = true;
      if (wetReflections.instanceColor) wetReflections.instanceColor.needsUpdate = true;
    }

    activeHaloCount = haloIdx;
    mistHalos.count = haloIdx;
    mistHalos.visible = haloIdx > 0 && !sensorHidden;
    if (haloIdx > 0) {
      mistHalos.instanceMatrix.needsUpdate = true;
      if (mistHalos.instanceColor) mistHalos.instanceColor.needsUpdate = true;
    }

    rainStreaks.visible = !sensorHidden && lastRainRate > 0.015;
    splashMesh.visible = !sensorHidden && lastRainRate > 0.03 && lastWetness > 0.15;
    root.visible = !sensorHidden && (rainStreaks.visible || splashMesh.visible || lampCones.visible || wetReflections.visible || mistHalos.visible);
  }

  function diagnostics() {
    return {
      rainRate: lastRainRate,
      wetness: lastWetness,
      streaksVisible: rainStreaks.visible,
      splashesVisible: splashMesh.visible,
      activeLampCones: activeConeCount,
      activeWetReflections: activeReflectionCount,
      activeMistHalos: activeHaloCount,
      streakCapacity: STREAK_COUNT,
      splashCapacity: SPLASH_COUNT,
      reflectionCapacity: MAX_REFLECTIONS,
      sensorHidden,
    };
  }

  function dispose() {
    root.removeFromParent();
    rainStreaks.dispose();
    splashMesh.dispose();
    wetReflections.dispose();
    mistHalos.dispose();
    lampCones.dispose();
    streakQuad.dispose();
    splashQuad.dispose();
    reflGeo.dispose();
    haloGeo.dispose();
    coneGeo.dispose();
    streakMat.dispose();
    splashMat.dispose();
    reflMat.dispose();
    haloMat.dispose();
    coneMat.dispose();
    haloTex.dispose();
    coneTex.dispose();
  }

  return {
    root,
    update,
    setSensorCleanMode,
    diagnostics,
    dispose,
  };
}
