import * as THREE from "three";
import { CEL_PALETTE } from "./cel-art-direction.js";
import { CEL_GLOBAL_UNIFORMS } from "./cel-shader.js";

const DETAIL_TEXTURE_SIZE = 128;

function tileNoise(x, y, periodX, periodY = periodX) {
  const modPos = (n, p) => ((n % p) + p) % p;
  const hash = (i, j) => {
    const wi = modPos(i, periodX);
    const wj = modPos(j, periodY);
    const h = Math.imul(wi + 17, 374761393) ^ Math.imul(wj + 29, 668265263);
    return ((Math.imul(h ^ (h >>> 13), 1274126177) >>> 8) & 0xffffff) / 0xffffff;
  };
  const ix = Math.floor(x);
  const iy = Math.floor(y);
  const fx = x - ix;
  const fy = y - iy;
  const sx = fx * fx * (3 - 2 * fx);
  const sy = fy * fy * (3 - 2 * fy);
  const a = THREE.MathUtils.lerp(hash(ix, iy), hash(ix + 1, iy), sx);
  const b = THREE.MathUtils.lerp(hash(ix, iy + 1), hash(ix + 1, iy + 1), sx);
  return THREE.MathUtils.lerp(a, b, sy);
}

/**
 * Synthesizes a smooth, tileable `#DRIVE` matte mineral finish map (zero stepped gouache
 * posterization and zero 45-degree comic pen-hatching):
 * - R: Broad smooth architectural plaster warmth variation
 * - G: Soft medium-scale mineral stone wash
 * - B: Ultra-fine isotropic mineral micro-grain
 */
function makeDetailTexture() {
  const size = DETAIL_TEXTURE_SIZE;
  const data = new Uint8Array(size * size * 4);
  for (let y = 0; y < size; y++) {
    const v = y / size;
    for (let x = 0; x < size; x++) {
      const u = x / size;
      const i = (y * size + x) * 4;

      const plasterMacro = tileNoise(u * 3, v * 3, 3, 3);
      const plasterMid = tileNoise(u * 6 + 1.3, v * 6 + 2.1, 6, 6);
      const plasterSmooth = THREE.MathUtils.clamp(0.66 * plasterMacro + 0.34 * plasterMid, 0, 1);

      const mineralMacro = tileNoise(u * 5 + 3.1, v * 4 + 0.7, 5, 4);
      const mineralMid = tileNoise(u * 10, v * 8, 10, 8);
      const mineralSmooth = THREE.MathUtils.clamp(0.62 * mineralMacro + 0.38 * mineralMid, 0, 1);

      const grainMid = tileNoise(u * 16, v * 16, 16, 16);
      const grainFine = tileNoise(u * 32 + 2.7, v * 32 + 1.9, 32, 32);
      const mineralGrain = THREE.MathUtils.clamp(0.56 * grainMid + 0.44 * grainFine, 0, 1);

      data[i] = Math.round(255 * plasterSmooth);
      data[i + 1] = Math.round(255 * mineralSmooth);
      data[i + 2] = Math.round(255 * mineralGrain);
      data[i + 3] = 255;
    }
  }
  const texture = new THREE.DataTexture(data, size, size);
  texture.name = "metro-drive-matte-mineral-detail";
  texture.wrapS = texture.wrapT = THREE.RepeatWrapping;
  texture.minFilter = THREE.LinearMipmapLinearFilter;
  texture.magFilter = THREE.LinearFilter;
  texture.generateMipmaps = true;
  texture.needsUpdate = true;
  return texture;
}

export function createMetroMaterialDetail() {
  let texture;
  const enabled = { value: 0 };
  const coolMineral = new THREE.Color(CEL_PALETTE.shadowNavyHex).lerp(
    new THREE.Color(0xf0eee8),
    0.84,
  );
  const warmPlaster = new THREE.Color(...CEL_PALETTE.highlightIvoryRgb);

  function apply(material, vertical = false) {
    if (!material || typeof material !== "object") return;
    if (material.userData?.metroDetailApplied) return;
    texture ??= makeDetailTexture();

    const previousOnBeforeCompile =
      typeof material.onBeforeCompile === "function" ? material.onBeforeCompile : null;
    const previousCacheKey =
      typeof material.customProgramCacheKey === "function"
        ? material.customProgramCacheKey.bind(material)
        : null;
    const detailTag = `metro-material-detail:drive-matte:${vertical ? "wall" : "ground"}`;

    material.userData = material.userData || {};
    material.userData.metroDetailApplied = true;

    material.customProgramCacheKey = function metroDetailCustomProgramCacheKey() {
      const prev = previousCacheKey ? previousCacheKey() : "";
      return prev ? `${prev}:${detailTag}` : detailTag;
    };

    material.onBeforeCompile = function metroDetailOnBeforeCompile(shader, renderer) {
      if (previousOnBeforeCompile) {
        previousOnBeforeCompile.call(this, shader, renderer);
      }
      if (!shader?.vertexShader || !shader?.fragmentShader) return;

      shader.uniforms.uMetroDetail = enabled;
      shader.uniforms.tMetroDetail = { value: texture };
      shader.uniforms.uMetroSensorClean = CEL_GLOBAL_UNIFORMS.uCelSensorClean;
      shader.uniforms.uMetroNavyWash = { value: coolMineral };
      shader.uniforms.uMetroIvoryWash = { value: warmPlaster };

      shader.vertexShader = shader.vertexShader
        .replace("#include <common>", "#include <common>\nvarying vec3 vMetroDetailWorld;")
        .replace(
          "#include <project_vertex>",
          `#include <project_vertex>
          vMetroDetailWorld = ( modelMatrix * vec4( transformed, 1.0 ) ).xyz;`,
        );

      shader.fragmentShader = shader.fragmentShader
        .replace(
          "#include <common>",
          `#include <common>
          varying vec3 vMetroDetailWorld;
          uniform sampler2D tMetroDetail;
          uniform float uMetroDetail;
          uniform float uMetroSensorClean;
          uniform vec3 uMetroNavyWash;
          uniform vec3 uMetroIvoryWash;`,
        )
        .replace(
          "#include <normal_fragment_maps>",
          `#include <normal_fragment_maps>
          if ( uMetroDetail > 0.5 && uMetroSensorClean < 0.5 ) {
            float detailDistance = length( vViewPosition );
            ${vertical ? `
              vec3 wallNormal = inverseTransformDirection( geometryNormal, viewMatrix );
              vec2 wallTangent = wallNormal.zx * vec2( 1.0, -1.0 );
              vec2 wallUv = vec2( dot( vMetroDetailWorld.xz, wallTangent ), vMetroDetailWorld.y );
              vec3 wallSample = texture2D( tMetroDetail, wallUv * vec2( 0.10, 0.08 ) ).rgb;
              float wallFade = 1.0 - smoothstep( 48.0, 145.0, detailDistance );
              float plasterWave = ( ( 0.64 * wallSample.r + 0.36 * wallSample.g ) - 0.5 ) * 2.0;
              float heightSun = smoothstep( 0.4, 5.5, vMetroDetailWorld.y ) * 0.22;
              vec3 plasterTint = mix(
                uMetroNavyWash,
                uMetroIvoryWash,
                clamp( 0.5 + plasterWave * 0.45 + heightSun, 0.0, 1.0 )
              );
              diffuseColor.rgb *= mix( vec3( 1.0 ), plasterTint, 0.022 * wallFade );
              diffuseColor.rgb *= 1.0 + plasterWave * 0.016 * wallFade;
              roughnessFactor = clamp( roughnessFactor + 0.018 * wallFade - plasterWave * 0.010 * wallFade, 0.72, 0.96 );
            ` : `
              vec2 groundUv = vMetroDetailWorld.xz * 0.16;
              vec3 groundSample = texture2D( tMetroDetail, groundUv ).rgb;
              float groundFade = 1.0 - smoothstep( 14.0, 52.0, detailDistance );
              float microMineral = ( ( 0.55 * groundSample.g + 0.45 * groundSample.b ) - 0.5 ) * 2.0;
              diffuseColor.rgb *= 1.0 + microMineral * 0.006 * groundFade;
              roughnessFactor = clamp( roughnessFactor + 0.012 * groundFade, 0.78, 0.96 );
            `}
          }`,
        );
    };
    material.needsUpdate = true;
  }

  return {
    apply,
    setEnabled(value) {
      enabled.value = value ? 1 : 0;
    },
    dispose() {
      texture?.dispose();
    },
  };
}
