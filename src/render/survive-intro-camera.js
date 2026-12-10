import { MathUtils, Vector3 } from "three";

export const DEFAULT_SURVIVE_INTRO_DURATION_MS = 2650;

const WALL_PAD_M = 0.52;
const HEIGHT_PAD_M = 0.30;
const STOP_SHORT_M = 0.12;
const CITY_FOOTPRINT_MARGIN_M = 48;
const TETHER_HEIGHT_M = 2.15;
const MIN_TERRAIN_CLEARANCE_M = 1.25;

const ACT1_END_P = 0.38;
const ACT2_END_P = 0.76;

const SCENARIO_TITLES = Object.freeze({
  "auto-mix": "MULTI-LAYER SIEGE",
  "pincer-crossfire": "PINCER CROSSFIRE",
  "rolling-box-trap": "ROLLING BOX TRAP",
  "cul-de-sac-trap": "SEALED CUL-DE-SAC",
  "crosswalk-split-hazard": "CROSSWALK SPLIT HAZARD",
  "alley-chicane-ambush": "ALLEY CHICANE AMBUSH",
  "relentless-gauntlet": "RELENTLESS GAUNTLET",
});

function smootherstep(value) {
  const t = MathUtils.clamp(value, 0, 1);
  return t * t * t * (t * (t * 6 - 15) + 10);
}

function animeExpoOut(value, k = 4.6) {
  const t = MathUtils.clamp(value, 0, 1);
  if (t <= 0) return 0;
  if (t >= 1) return 1;
  return (1 - Math.exp(-k * t)) / (1 - Math.exp(-k));
}

export function formatSurviveScenarioTitle(scenarioId) {
  if (typeof scenarioId === "string" && scenarioId.trim()) {
    const key = scenarioId.trim();
    if (Object.hasOwn(SCENARIO_TITLES, key)) return SCENARIO_TITLES[key];
    return key.replaceAll("-", " ").toUpperCase();
  }
  return SCENARIO_TITLES["auto-mix"];
}

/**
 * Sweeps a 3D segment `from -> to` against oriented static building boxes
 * and terrain elevation, returning the clear fraction in [0, 1].
 */
export function sweepClearFraction(from, to, staticIndex, terrainElevationAt = null) {
  const dx = to.x - from.x;
  const dy = to.y - from.y;
  const dz = to.z - from.z;
  const segLen = Math.hypot(dx, dy, dz);
  if (!(segLen > 1e-6)) return 1;

  let sites = [];
  if (Array.isArray(staticIndex)) {
    sites = staticIndex;
  } else if (typeof staticIndex?.near === "function") {
    const mid = {
      x: (from.x + to.x) * 0.5,
      z: (from.z + to.z) * 0.5,
    };
    sites = staticIndex.near(mid, segLen * 0.5 + CITY_FOOTPRINT_MARGIN_M) ?? [];
  }

  let first = Infinity;
  for (const site of sites) {
    if (!site || !(site.width > 0 && site.length > 0) || site.kind === "place-sign") continue;
    const c = Math.cos(site.heading ?? 0);
    const s = Math.sin(site.heading ?? 0);
    const relX = from.x - site.x;
    const relZ = from.z - site.z;
    const lowY = (site.y ?? 0.12) - HEIGHT_PAD_M;
    const highY = lowY + (site.height ?? Infinity) + HEIGHT_PAD_M * 2;

    let enter = 0;
    let exit = Math.min(1, first);
    for (let axis = 0; axis < 3; axis++) {
      const start = axis === 0 ? relX * c - relZ * s : axis === 1 ? relX * s + relZ * c : from.y;
      const delta = axis === 0 ? dx * c - dz * s : axis === 1 ? dx * s + dz * c : dy;
      const half = (axis === 0 ? site.width : site.length) * 0.5 + WALL_PAD_M;
      const low = axis === 2 ? lowY : -half;
      const high = axis === 2 ? highY : half;
      if (Math.abs(delta) < 1e-8) {
        if (start >= low && start <= high) continue;
        exit = -1;
        break;
      }
      const a = (low - start) / delta;
      const b = (high - start) / delta;
      enter = Math.max(enter, Math.min(a, b));
      exit = Math.min(exit, Math.max(a, b));
      if (enter > exit) break;
    }
    if (enter <= exit && exit > 0) {
      if (enter === 0) {
        const movingOutward = relX * dx + relZ * dz > 0;
        if (movingOutward) continue;
      }
      first = Math.min(first, enter);
    }
  }

  if (typeof terrainElevationAt === "function") {
    for (let step = 1; step <= 4; step++) {
      const t = step * 0.25;
      if (t >= first) break;
      const px = from.x + dx * t;
      const py = from.y + dy * t;
      const pz = from.z + dz * t;
      const floorY = 0.12 + terrainElevationAt(px, pz) + 0.85;
      if (py < floorY) {
        first = Math.min(first, Math.max(0, t - 0.12));
        break;
      }
    }
  }

  return first === Infinity ? 1 : MathUtils.clamp(first - STOP_SHORT_M / segLen, 0, 1);
}

/**
 * 3-Act 360-degree Cinematic Establishing Camera Director for AI Survive:
 *  - Act 1 (0.00..0.38): High aerial siege crane panorama revealing all 3 blockade layers.
 *  - Act 2 (0.38..0.76): Low sweeping hero orbit across the nose & flashing police bumpers.
 *  - Act 3 (0.76..1.00): Quintic whip-settle directly into the elevated chasing camera.
 */
export function createSurviveIntroDirector() {
  const pivot = new Vector3();
  const ideal = new Vector3();
  const skyAnchor = new Vector3();
  const horizGoal = new Vector3();
  const canyonEye = new Vector3();
  const directEye = new Vector3();
  const eye = new Vector3();
  const cabinAim = new Vector3();
  const focusPoint = new Vector3();
  const probeAim = new Vector3();
  const viewFwd = new Vector3();
  const viewRight = new Vector3();
  const worldUp = new Vector3(0, 1, 0);
  const reducedMotion = globalThis.matchMedia?.("(prefers-reduced-motion: reduce)");

  let active = false;
  let startedAtMs = null;
  let durationMs = DEFAULT_SURVIVE_INTRO_DURATION_MS;
  let phase = "idle";
  let label = "";
  let subtitle = "";
  let progress = 0;
  let remainingS = 0;
  let scenarioId = "auto-mix";
  let encirclers = 0;
  let seed = null;
  let cameraPosition = null;
  let skipped = false;
  let lastFov = 62;
  let lastRollRad = 0;
  let lastHandoffBlend = 0;

  function computeChoreography(p) {
    if (p < ACT1_END_P) {
      const u = MathUtils.clamp(p / ACT1_END_P, 0, 1);
      const s = 0.28 * animeExpoOut(u, 3.8) + 0.72 * smootherstep(u);
      const craneBank = Math.sin(Math.PI * u);
      return {
        phase: "aerial-scan",
        label: "AERIAL SIEGE SCAN",
        subtitle: "Scanning multi-layer encirclement & blocked lanes",
        angleOffset: MathUtils.lerp(2.38, 0.95, s),
        radius: MathUtils.lerp(23.0, 16.6, s),
        height: MathUtils.lerp(16.2, 11.0, s),
        focusAheadM: MathUtils.lerp(8.5, 4.0, s),
        focusUpM: 1.4,
        fov: MathUtils.lerp(57.8, 53.4, s),
        rollRad: 0.015 * craneBank * craneBank,
        handoffBlend: 0,
      };
    }
    if (p < ACT2_END_P) {
      const u = MathUtils.clamp((p - ACT1_END_P) / (ACT2_END_P - ACT1_END_P), 0, 1);
      const s = 0.20 * animeExpoOut(u, 3.6) + 0.80 * smootherstep(u);
      // Expressive 1970s road-movie Dutch-angle bank through the low hero orbit, settling to 0 at Act 2 exit
      const bankEnv = Math.sin(Math.PI * u);
      return {
        phase: "hero-orbit",
        label: "LOCKING ESCAPE VECTOR",
        subtitle: "360° perimeter sweep · Evaluating clean breakout channel",
        angleOffset: MathUtils.lerp(0.95, -2.75, s),
        radius: MathUtils.lerp(16.6, 10.0, s),
        height: MathUtils.lerp(11.0, 4.7, s),
        focusAheadM: MathUtils.lerp(4.0, 2.5, s),
        focusUpM: MathUtils.lerp(1.4, 1.15, s),
        fov: MathUtils.lerp(53.4, 56.8, s),
        rollRad: -0.042 * bankEnv * bankEnv,
        handoffBlend: 0,
      };
    }
    const u = MathUtils.clamp((p - ACT2_END_P) / (1 - ACT2_END_P), 0, 1);
    const s = smootherstep(u);
    const punchBell = Math.sin(Math.PI * u);
    return {
      phase: "engage-chase",
      label: "SURVIVE!",
      subtitle: "Autonomous breakout engaged · Zero-contact evasion",
      angleOffset: MathUtils.lerp(-2.75, -Math.PI, s),
      radius: MathUtils.lerp(10.0, 11.8, s),
      height: MathUtils.lerp(4.7, 5.8, s),
      focusAheadM: MathUtils.lerp(2.5, 7.5, s),
      focusUpM: MathUtils.lerp(1.15, 1.12, s),
      fov: MathUtils.lerp(56.8, 62, s) + 1.8 * punchBell * (1 - s),
      rollRad: 0,
      handoffBlend: s,
    };
  }

  function resolvePlayerPose(playerObj3D, world) {
    const px = Number.isFinite(playerObj3D?.position?.x)
      ? playerObj3D.position.x
      : (world?.player?.x ?? 0);
    const pz = Number.isFinite(playerObj3D?.position?.z)
      ? playerObj3D.position.z
      : (world?.player?.z ?? 0);
    const terrainY = typeof world?.terrainElevationAt === "function"
      ? world.terrainElevationAt(px, pz)
      : 0;
    const py = Number.isFinite(playerObj3D?.position?.y)
      ? playerObj3D.position.y
      : 0.12 + terrainY;
    const heading = Number.isFinite(playerObj3D?.rotation?.y)
      ? playerObj3D.rotation.y
      : (world?.player?.heading ?? 0);
    return { px, py, pz, heading };
  }

  function computeCollisionFreePose(pose, shot, world) {
    const { px, py, pz, heading } = pose;
    const fwdX = Math.sin(heading);
    const fwdZ = Math.cos(heading);
    const rightX = -Math.cos(heading);
    const rightZ = Math.sin(heading);

    const alongFwd = Math.cos(shot.angleOffset) * shot.radius;
    const alongRight = Math.sin(shot.angleOffset) * shot.radius;

    pivot.set(px, py + TETHER_HEIGHT_M, pz);
    ideal.set(
      px + fwdX * alongFwd + rightX * alongRight,
      py + shot.height,
      pz + fwdZ * alongFwd + rightZ * alongRight,
    );

    const staticIndex = world?.staticIndex ?? null;
    const terrainElevationAt = world?.terrainElevationAt ?? null;
    const directClear = sweepClearFraction(pivot, ideal, staticIndex, terrainElevationAt);

    if (directClear >= 0.999) {
      eye.copy(ideal);
    } else {
      directEye.lerpVectors(pivot, ideal, directClear);
      // Street-canyon crane preservation: stay high above the roadway first, then extend laterally
      // up to the nearest Cairo apartment facade so the entire blockade remains visible from above.
      skyAnchor.set(px, ideal.y, pz);
      const upClear = sweepClearFraction(pivot, skyAnchor, staticIndex, terrainElevationAt);
      skyAnchor.lerpVectors(pivot, skyAnchor, upClear);

      horizGoal.set(ideal.x, skyAnchor.y, ideal.z);
      const horizClear = sweepClearFraction(skyAnchor, horizGoal, staticIndex, terrainElevationAt);
      canyonEye.lerpVectors(skyAnchor, horizGoal, horizClear);

      const losClear = sweepClearFraction(pivot, canyonEye, staticIndex, terrainElevationAt);
      if (losClear < 1) {
        canyonEye.lerpVectors(pivot, canyonEye, losClear);
      }

      const canyonHorizDist = Math.hypot(canyonEye.x - px, canyonEye.z - pz);
      const directHorizDist = Math.hypot(directEye.x - px, directEye.z - pz);
      if (canyonEye.y >= directEye.y && canyonHorizDist >= directHorizDist * 0.6) {
        eye.copy(canyonEye);
      } else {
        eye.copy(directEye);
      }
    }

    const minFloorY =
      0.12 +
      (typeof terrainElevationAt === "function" ? terrainElevationAt(eye.x, eye.z) : 0) +
      MIN_TERRAIN_CLEARANCE_M;
    if (eye.y < minFloorY) eye.y = minFloorY;

    cabinAim.set(px, py + shot.focusUpM, pz);
    focusPoint.set(
      px + fwdX * shot.focusAheadM,
      py + shot.focusUpM,
      pz + fwdZ * shot.focusAheadM,
    );
    if (shot.focusAheadM > 0.2 && sweepClearFraction(eye, focusPoint, staticIndex, null) < 1) {
      let low = 0;
      let high = 1;
      for (let i = 0; i < 4; i++) {
        const mid = (low + high) * 0.5;
        probeAim.lerpVectors(cabinAim, focusPoint, mid);
        if (sweepClearFraction(eye, probeAim, staticIndex, null) === 1) low = mid;
        else high = mid;
      }
      focusPoint.lerpVectors(cabinAim, focusPoint, low);
    }
  }

  function buildBannerStrings() {
    const tag = encirclers > 0
      ? `CAN AI SURVIVE? · ${encirclers} VEHICLES`
      : "CAN AI SURVIVE? · LIVE SIEGE";
    const title = `${formatSurviveScenarioTitle(scenarioId)} — ${label || "AERIAL SIEGE SCAN"}`;
    return { bannerTag: tag, bannerTitle: title };
  }

  function start(world, options = {}) {
    const sv = world?.pursuit?.survive ?? null;
    active = true;
    skipped = false;
    startedAtMs = Number.isFinite(options.nowMs) ? options.nowMs : null;
    durationMs = Math.max(200, Number(options.durationMs) || DEFAULT_SURVIVE_INTRO_DURATION_MS);
    scenarioId = options.scenarioId ?? sv?.scenarioId ?? "auto-mix";
    encirclers = Number.isFinite(options.encirclers)
      ? options.encirclers
      : (sv?.initialEncirclers ?? 0);
    seed = options.seed ?? sv?.seed ?? null;
    progress = 0;
    remainingS = Number((durationMs / 1000).toFixed(2));

    const initialShot = computeChoreography(0);
    phase = initialShot.phase;
    label = initialShot.label;
    subtitle = initialShot.subtitle;

    if (world?.player) {
      const pose = resolvePlayerPose(null, world);
      computeCollisionFreePose(pose, initialShot, world);
      cameraPosition = {
        x: Number(eye.x.toFixed(3)),
        y: Number(eye.y.toFixed(3)),
        z: Number(eye.z.toFixed(3)),
      };
    } else {
      cameraPosition = null;
    }
    return state();
  }

  function skip() {
    const wasActive = active;
    active = false;
    skipped = true;
    progress = 1;
    remainingS = 0;
    phase = "handoff";
    return { active: false, skipped: wasActive, cameraSnap: true };
  }

  function cancel() {
    active = false;
    skipped = false;
    startedAtMs = null;
    progress = 0;
    remainingS = 0;
    phase = "idle";
    label = "";
    subtitle = "";
  }

  function isHandoffPhase(nowMs = performance.now()) {
    if (!active || startedAtMs === null) return false;
    const p = MathUtils.clamp((nowMs - startedAtMs) / durationMs, 0, 1);
    return p >= ACT2_END_P;
  }

  function update(camera, playerObj3D, world, nowMs = performance.now(), handoffTarget = null) {
    if (!active) {
      return state();
    }
    if (startedAtMs === null) {
      startedAtMs = nowMs;
    }
    const sv = world?.pursuit?.survive ?? null;
    if (sv) {
      if (sv.scenarioId) scenarioId = sv.scenarioId;
      if (Number.isFinite(sv.initialEncirclers) && sv.initialEncirclers > 0) {
        encirclers = sv.initialEncirclers;
      }
      if (sv.seed) seed = sv.seed;
    }

    const elapsedMs = Math.max(0, nowMs - startedAtMs);
    progress = MathUtils.clamp(elapsedMs / durationMs, 0, 1);
    remainingS = Number((Math.max(0, durationMs - elapsedMs) / 1000).toFixed(2));

    const shot = computeChoreography(progress);
    phase = shot.phase;
    label = shot.label;
    subtitle = shot.subtitle;

    const pose = resolvePlayerPose(playerObj3D, world);
    computeCollisionFreePose(pose, shot, world);

    let fov = shot.fov;
    let rollRad = reducedMotion?.matches ? 0 : (shot.rollRad ?? 0);
    if (shot.handoffBlend > 0 && handoffTarget?.position && handoffTarget?.lookAt) {
      const blend = smootherstep(shot.handoffBlend);
      eye.lerp(handoffTarget.position, blend);
      focusPoint.lerp(handoffTarget.lookAt, blend);
      rollRad *= (1 - blend);
      if (Number.isFinite(handoffTarget.fov)) {
        const punchBell = Math.sin(Math.PI * blend) * (1 - blend);
        fov = MathUtils.lerp(shot.fov, handoffTarget.fov, blend) + 1.0 * punchBell;
      }
    }
    if (elapsedMs >= durationMs) {
      rollRad = 0;
    }

    lastFov = fov;
    lastRollRad = rollRad;
    lastHandoffBlend = shot.handoffBlend;

    if (camera) {
      if (Math.abs(rollRad) > 1e-5) {
        viewFwd.subVectors(focusPoint, eye);
        if (viewFwd.lengthSq() > 1e-6) {
          viewFwd.normalize();
          viewRight.crossVectors(viewFwd, worldUp);
          if (viewRight.lengthSq() > 1e-6) {
            viewRight.normalize();
            camera.up
              .copy(worldUp)
              .multiplyScalar(Math.cos(rollRad))
              .addScaledVector(viewRight, Math.sin(rollRad))
              .normalize();
          } else {
            camera.up.set(0, 1, 0);
          }
        } else {
          camera.up.set(0, 1, 0);
        }
      } else {
        camera.up.set(0, 1, 0);
      }
      camera.position.copy(eye);
      camera.lookAt(focusPoint);
      if (camera.isPerspectiveCamera && Math.abs(camera.fov - fov) > 1e-4) {
        camera.fov = fov;
        camera.updateProjectionMatrix();
      }
    }

    cameraPosition = {
      x: Number(eye.x.toFixed(3)),
      y: Number(eye.y.toFixed(3)),
      z: Number(eye.z.toFixed(3)),
    };

    if (elapsedMs >= durationMs) {
      active = false;
    }

    const { bannerTag, bannerTitle } = buildBannerStrings();
    return {
      active,
      phase,
      label,
      subtitle,
      bannerTag,
      bannerTitle,
      progress,
      remainingS,
      scenarioId,
      encirclers,
      seed,
      skipped,
      cameraPosition: { ...cameraPosition },
    };
  }

  function state() {
    const { bannerTag, bannerTitle } = buildBannerStrings();
    return {
      active,
      phase,
      label,
      subtitle,
      bannerTag,
      bannerTitle,
      progress,
      remainingS,
      scenarioId,
      encirclers,
      seed,
      skipped,
      cameraPosition: cameraPosition ? { ...cameraPosition } : null,
    };
  }

  function diagnostics() {
    return {
      active,
      phase,
      progress,
      fov: lastFov,
      rollRad: lastRollRad,
      eyeY: eye.y,
      handoffBlend: lastHandoffBlend,
    };
  }

  return {
    get active() {
      return active;
    },
    start,
    skip,
    cancel,
    isHandoffPhase,
    update,
    state,
    diagnostics,
  };
}
