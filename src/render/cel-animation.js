import * as THREE from "three";
import { KING_LONG_MICROBUS_ID } from "../core/vehicle-spec.js";
import { CEL_PALETTE } from "./cel-art-direction.js";
import { CEL_GLOBAL_UNIFORMS } from "./cel-shader.js";

const MIN_FLAIR_SCALE = 0.93;
const MAX_FLAIR_SCALE = 1.08;
const LOG_MIN = Math.log(MIN_FLAIR_SCALE);
const LOG_MAX = Math.log(MAX_FLAIR_SCALE);
const SUSPENSION_MIN_SCALE = 0.976;
const SUSPENSION_MAX_SCALE = 1.0245;
const SUSPENSION_LOG_MIN = Math.min(LOG_MAX, Math.max(LOG_MIN, Math.log(SUSPENSION_MIN_SCALE)));
const SUSPENSION_LOG_MAX = Math.max(LOG_MIN, Math.min(LOG_MAX, Math.log(SUSPENSION_MAX_SCALE)));

const TAILLIGHT_RUBY_HEX = CEL_PALETTE.vehicleTaillampSignalRed ?? 0xd92b2b;
const NITRO_AMBER_HEX = CEL_PALETTE.nitroFlameAmber ?? 0xff9e2c;
const NITRO_GOLD_HEX = CEL_PALETTE.nitroFlameGold ?? 0xffd25a;
const NITRO_WHITE_HEX = CEL_PALETTE.nitroFlameCoreWhite ?? 0xfffaf0;
const WIND_AIR_WISP_HEX = 0xdfd3be;
const WIND_DUST_WISP_HEX = 0xcfb997;
const LANDING_DUST_HEX = 0xcfb997;

const RIBBON_COUNT = 2; // Left & right rear lamps
const RIBBON_MAX_NODES = 28;
const RIBBON_PLANES_PER_LAMP = 2; // Crossed horizontal + vertical anime light blades
const MAX_RIBBON_QUADS = RIBBON_COUNT * RIBBON_PLANES_PER_LAMP * (RIBBON_MAX_NODES - 1);

const MAX_WIND_STREAKS = 48;
const MAX_SHOCKWAVE_RINGS = 16;
const SHOCKWAVE_TEX_SIZE = 128;
const SHOCKWAVE_GROUND_OFFSET_M = 0.038;

const noRaycast = () => {};

function clamp(v, lo, hi) {
  return Number.isFinite(v) ? Math.max(lo, Math.min(hi, v)) : lo;
}

function smoothstep(edge0, edge1, x) {
  const t = clamp((x - edge0) / ((edge1 - edge0) || 1), 0, 1);
  return t * t * (3 - 2 * t);
}

function wrapAngleDelta(nextRad, prevRad) {
  let d = (nextRad - prevRad) % (Math.PI * 2);
  if (d > Math.PI) d -= Math.PI * 2;
  else if (d < -Math.PI) d += Math.PI * 2;
  return d;
}

function createFlairTrackerState() {
  return {
    initialized: false,
    prevX: 0,
    prevY: 0,
    prevZ: 0,
    prevHeading: 0,
    prevSpeed: 0,
    prevVy: 0,
    prevCurb: false,
    prevNitroActive: false,
    dampedAccel: 0,
    dampedYawRate: 0,
    uy: 0,
    uz: 0,
    vuy: 0,
    vuz: 0,
    landDisp: 0,
    landVel: 0,
    hitAmp: 0,
    hitPhase: 0,
    hitSide: "front",
    lastImpactKey: "none:0",
    pitchRad: 0,
    rollRad: 0,
    pitchVel: 0,
    rollVel: 0,
    landingCooldownS: 0,
  };
}

const standaloneFlairStates = new WeakMap();
const appliedRotationStates = new WeakMap();

function stepSpringDamper(pos, vel, target, omega, zeta, dt, out) {
  // Semi-implicit sub-stepped spring-damper (unconditionally stable for any frame dt <= 0.1s)
  const subSteps = dt > 0.025 ? 2 : 1;
  const h = dt / subSteps;
  let x = pos;
  let v = vel;
  const twoZetaOmega = 2 * zeta * omega;
  const omegaSq = omega * omega;
  for (let i = 0; i < subSteps; i++) {
    const acc = -omegaSq * (x - target) - twoZetaOmega * v;
    v += acc * h;
    x += v * h;
  }
  out.pos = x;
  out.vel = v;
}

const _springOut = { pos: 0, vel: 0 };

/**
 * Pure presentation-only squash-and-stretch + anticipation/follow-through solver.
 * Never mutates `world`, `actor`, or `world.rng`.
 * Guarantees volume-preserving `sx * sy * sz === 1` within `[0.93, 1.08]`.
 */
export function computeVehicleVisualFlair(actorOrWorld, deltaS = 1 / 60, options = {}) {
  const hasWorld = Boolean(
    actorOrWorld &&
    typeof actorOrWorld === "object" &&
    actorOrWorld.player &&
    typeof actorOrWorld.player === "object" &&
    actorOrWorld.id !== "player",
  );
  const world = hasWorld ? actorOrWorld : (options.world ?? null);
  const actor = hasWorld ? actorOrWorld.player : actorOrWorld;

  const suppressed = Boolean(
    options.paused ||
    options.inspection ||
    options.cutaway ||
    options.cockpit ||
    options.sensorClean ||
    CEL_GLOBAL_UNIFORMS.uCelSensorClean.value > 0.5 ||
    options.visualRoot?.userData?.cutaway,
  );

  let state = options._internalState ?? null;
  if (!state) {
    if (actor && typeof actor === "object") {
      state = standaloneFlairStates.get(actor);
      if (!state) {
        state = createFlairTrackerState();
        standaloneFlairStates.set(actor, state);
      }
    } else {
      state = createFlairTrackerState();
    }
  }

  if (!actor || typeof actor !== "object") {
    return {
      sx: 1,
      sy: 1,
      sz: 1,
      pitchRad: 0,
      rollRad: 0,
      suppressed: true,
      landedThisStep: false,
      nitroIgnitedThisStep: false,
      nitroActive: false,
      nitroIntensity: 0,
    };
  }

  const dt = clamp(deltaS, 0, 0.1);
  const px = Number.isFinite(actor.x) ? actor.x : 0;
  const pz = Number.isFinite(actor.z) ? actor.z : 0;
  const elev = typeof world?.terrainElevationAt === "function"
    ? world.terrainElevationAt(px, pz)
    : 0;
  const currY = Number.isFinite(options.worldY)
    ? options.worldY
    : (Number.isFinite(actor.ground?.heightM)
        ? actor.ground.heightM + (Number.isFinite(actor.y) ? actor.y : 0)
        : elev + (Number.isFinite(actor.y) ? actor.y : 0));
  const heading = Number.isFinite(actor.heading) ? actor.heading : 0;
  const speed = Number.isFinite(actor.speed) ? actor.speed : 0;
  const absSpeed = Math.abs(speed);

  const rawNitro =
    actor.nitroIntensity ??
    actor.vehicle?.nitroIntensity ??
    actor.vehicle?.controls?.nitroIntensity;
  const nitroFlag = Boolean(
    actor.nitroActive ??
    actor.vehicle?.nitroActive ??
    (actor.vehicle?.controls?.nitro ?? 0) >= 0.5,
  );
  const nitroIntensity = clamp(
    Number.isFinite(rawNitro) ? rawNitro : (nitroFlag ? 1 : 0),
    0,
    1,
  );
  const nitroActive = nitroFlag || nitroIntensity > 0.08;
  const nitroIgnitedThisStep = state.initialized
    ? (nitroActive && !state.prevNitroActive)
    : nitroActive;

  if (suppressed) {
    state.vuy = 0;
    state.vuz = 0;
    state.landVel = 0;
    state.pitchVel = 0;
    state.rollVel = 0;
    state.uy = 0;
    state.uz = 0;
    state.landDisp = 0;
    state.hitAmp = 0;
    state.pitchRad = 0;
    state.rollRad = 0;
    state.prevX = px;
    state.prevY = currY;
    state.prevZ = pz;
    state.prevHeading = heading;
    state.prevSpeed = speed;
    state.prevVy = 0;
    state.prevCurb = Boolean(actor.curbSupportId);
    state.prevNitroActive = nitroActive;
    state.initialized = true;
    return {
      sx: 1,
      sy: 1,
      sz: 1,
      pitchRad: 0,
      rollRad: 0,
      suppressed: true,
      landedThisStep: false,
      nitroIgnitedThisStep: false,
      nitroActive,
      nitroIntensity,
    };
  }

  const jumped =
    state.initialized &&
    Math.hypot(px - state.prevX, pz - state.prevZ) > 12;

  if (!state.initialized || jumped) {
    state.initialized = true;
    state.prevX = px;
    state.prevY = currY;
    state.prevZ = pz;
    state.prevHeading = heading;
    state.prevSpeed = speed;
    state.prevVy = 0;
    state.prevCurb = Boolean(actor.curbSupportId);
    state.prevNitroActive = nitroActive;
    if (jumped) {
      state.dampedAccel = 0;
      state.dampedYawRate = 0;
      state.uy = 0;
      state.uz = 0;
      state.vuy = 0;
      state.vuz = 0;
      state.landDisp = 0;
      state.landVel = 0;
      state.hitAmp = 0;
      state.pitchRad = 0;
      state.rollRad = 0;
    }
  }

  if (state.landingCooldownS > 0) {
    state.landingCooldownS = Math.max(0, state.landingCooldownS - dt);
  }

  // 1. Longitudinal acceleration / braking signal
  let rawAccel = 0;
  if (Number.isFinite(options.accelMps2)) {
    rawAccel = clamp(options.accelMps2, -14, 14);
  } else if (dt > 1e-5) {
    rawAccel = clamp((speed - state.prevSpeed) / dt, -14, 14);
  }
  const accelEase = dt > 0 ? 1 - Math.exp(-12 * dt) : 1;
  state.dampedAccel += (rawAccel - state.dampedAccel) * accelEase;

  // Yaw rate for subtle cornering roll anticipation
  const rawYawRate = dt > 1e-5
    ? clamp(wrapAngleDelta(heading, state.prevHeading) / dt, -3.2, 3.2)
    : 0;
  state.dampedYawRate += (rawYawRate - state.dampedYawRate) * accelEase;

  // 2. Vertical velocity settle (flyover / slope / curb-hop suspension weight)
  const currVy = dt > 1e-5 ? clamp((currY - state.prevY) / dt, -12, 12) : 0;
  const currCurb = Boolean(actor.curbSupportId);
  let landedThisStep = false;
  let hardAirborneLanding = Number.isFinite(options.landingImpulse) && options.landingImpulse >= 0.75;
  let landingStrength = Number.isFinite(options.landingImpulse)
    ? clamp(options.landingImpulse, 0, 1.4)
    : 0;

  if (dt > 1e-5 && state.landingCooldownS <= 0) {
    const verticalArrest = state.prevVy < -0.95 && (currVy - state.prevVy) > 0.65 && currVy >= -0.18;
    const curbDrop = state.prevCurb && !currCurb && absSpeed > 2.4;
    const curbStepUp = !state.prevCurb && currCurb && absSpeed > 3.2;
    if (verticalArrest) {
      landingStrength = Math.max(landingStrength, clamp((-state.prevVy) * 0.52, 0.35, 1.15));
      if (state.prevVy < -1.85) hardAirborneLanding = true;
    } else if (curbDrop) {
      landingStrength = Math.max(landingStrength, clamp(0.34 + absSpeed * 0.03, 0.38, 0.82));
    } else if (curbStepUp) {
      landingStrength = Math.max(landingStrength, clamp(0.24 + absSpeed * 0.02, 0.26, 0.62));
    }
  }
  if (landingStrength > 0.05) {
    // Authentic 1970s coil-spring & hydraulic shock compression impulse (subtle chassis heave, no rubbery boing)
    state.landVel -= landingStrength * 8.2;
    state.landingCooldownS = 0.24;
    landedThisStep = hardAirborneLanding;
  }

  // 3. Collision impact hit-squash wobble
  const damage = actor.vehicle?.controls ? actor.vehicle?.damage : actor.vehicle?.damage;
  const rawImpactCount = Number.isFinite(damage?.impactCount) ? damage.impactCount : 0;
  const lastImpact = damage?.lastImpact ?? null;
  const impactKey = `${lastImpact?.tick ?? "none"}:${rawImpactCount}`;
  let impactImpulse = Number.isFinite(options.impactPulse) ? clamp(options.impactPulse, 0, 1.2) : 0;
  if (rawImpactCount === 0 && !lastImpact) {
    state.lastImpactKey = "none:0";
  } else if (impactKey !== state.lastImpactKey && (rawImpactCount > 0 || lastImpact)) {
    state.lastImpactKey = impactKey;
    const closing = Math.max(0, lastImpact?.closingSpeedMps ?? 5.5);
    impactImpulse = Math.max(impactImpulse, clamp(0.38 + closing * 0.065, 0.42, 1.15));
    state.hitSide = lastImpact?.side ?? "front";
  }
  if (impactImpulse > 0.08) {
    if (impactImpulse > state.hitAmp * 0.85) {
      state.hitPhase = 0;
    }
    state.hitAmp = Math.max(state.hitAmp, impactImpulse);
  }

  state.prevX = px;
  state.prevY = currY;
  state.prevZ = pz;
  state.prevHeading = heading;
  state.prevSpeed = speed;
  state.prevVy = currVy;
  state.prevCurb = currCurb;
  state.prevNitroActive = nitroActive;

  // Step automotive landing spring (composed hydraulic damping zeta = 0.56)
  if (dt > 0) {
    stepSpringDamper(state.landDisp, state.landVel, 0, 13.5, 0.56, dt, _springOut);
    state.landDisp = _springOut.pos;
    state.landVel = _springOut.vel;

    if (state.hitAmp > 0) {
      state.hitPhase += dt * 22.0;
      state.hitAmp *= Math.exp(-9.5 * dt);
      if (state.hitAmp < 1e-4) {
        state.hitAmp = 0;
        state.hitPhase = 0;
      }
    }
  }

  const controls = actor.vehicle?.controls;
  const throttle = clamp(Number(controls?.throttle ?? 0), 0, 1);
  const brake = clamp(Number(controls?.brake ?? 0), 0, 1);

  const accelPos = Math.max(0, state.dampedAccel);
  const accelNeg = Math.max(0, -state.dampedAccel);

  const launchDrive = clamp(
    Math.max(
      accelPos / 7.2,
      nitroIntensity * 0.92,
      throttle > 0.72 && absSpeed > 0.25 && brake < 0.1
        ? throttle * 0.44 * (1 - 0.55 * smoothstep(8, 22, absSpeed))
        : 0,
    ),
    0,
    1.25,
  );
  const brakeDrive = clamp(
    Math.max(
      accelNeg / 7.0,
      brake > 0.4 && absSpeed > 0.8 ? brake * 0.82 : 0,
    ),
    0,
    1.25,
  );

  const hitWave = state.hitAmp * Math.cos(state.hitPhase);
  const sideImpact = state.hitSide === "left" || state.hitSide === "right";
  const hitLong = sideImpact ? -0.35 * hitWave : hitWave;
  const hitVert = Math.abs(state.hitAmp) > 0 ? 0.65 * hitWave : 0;

  // Subtle 1970s road-movie chassis suspension strain (strictly within 0.975..1.025, never rubbery cartoon squash):
  const targetUz =
    0.014 * launchDrive -
    0.014 * brakeDrive -
    0.008 * state.landDisp -
    0.015 * hitLong;
  const targetUy =
    -0.010 * launchDrive +
    0.011 * brakeDrive +
    0.016 * state.landDisp +
    0.011 * hitVert;

  if (dt > 0) {
    stepSpringDamper(state.uz, state.vuz, targetUz, 14.0, 0.68, dt, _springOut);
    state.uz = _springOut.pos;
    state.vuz = _springOut.vel;

    stepSpringDamper(state.uy, state.vuy, targetUy, 14.0, 0.68, dt, _springOut);
    state.uy = _springOut.pos;
    state.vuy = _springOut.vel;
  } else {
    state.uz = targetUz;
    state.uy = targetUy;
  }

  if (Math.abs(targetUz) < 1e-5 && Math.abs(state.uz) < 8e-5 && Math.abs(state.vuz) < 5e-4) {
    state.uz = 0;
    state.vuz = 0;
  }
  if (Math.abs(targetUy) < 1e-5 && Math.abs(state.uy) < 8e-5 && Math.abs(state.vuy) < 5e-4) {
    state.uy = 0;
    state.vuy = 0;
  }
  if (Math.abs(state.landDisp) < 8e-5 && Math.abs(state.landVel) < 5e-4) {
    state.landDisp = 0;
    state.landVel = 0;
  }

  let uz = state.uz;
  let uy = state.uy;
  let ux = -(uy + uz);

  // Proportional log-box clamp guarantees [0.976, 1.0245] (within [0.93, 1.08]) AND exact sx * sy * sz === 1!
  let limitFactor = 1;
  for (let i = 0; i < 3; i++) {
    const val = i === 0 ? ux : i === 1 ? uy : uz;
    if (val > SUSPENSION_LOG_MAX) limitFactor = Math.min(limitFactor, SUSPENSION_LOG_MAX / val);
    else if (val < SUSPENSION_LOG_MIN) limitFactor = Math.min(limitFactor, SUSPENSION_LOG_MIN / val);
  }
  if (limitFactor < 1) {
    ux *= limitFactor;
    uy *= limitFactor;
    uz *= limitFactor;
  }

  const sx = ux === 0 ? 1 : Math.exp(ux);
  const sy = uy === 0 ? 1 : Math.exp(uy);
  const sz = uz === 0 ? 1 : Math.exp(uz);

  // Expressive 1970s #DRIVE road-movie pitch squat/dive & steering/cornering body-roll anticipation:
  // -pitchRad lifts the nose up (acceleration / Nitro squat); +pitchRad dives the nose down (braking weight transfer).
  const steerInput = clamp(Number(controls?.steer ?? actor.steer ?? 0), -1, 1);
  const nitroKickLift = nitroIgnitedThisStep ? 0.010 : 0.006 * nitroIntensity;
  const targetPitch = clamp(
    -0.038 * launchDrive - nitroKickLift + 0.046 * brakeDrive - 0.015 * state.landDisp + 0.020 * hitWave,
    -0.050,
    0.054,
  );
  const slip = Number.isFinite(actor.chaseSlipRad)
    ? actor.chaseSlipRad
    : Number.isFinite(actor.arcadeSlip)
      ? actor.arcadeSlip
      : 0;
  const latFactor = clamp((state.dampedYawRate * absSpeed) / 9.0, -1, 1);
  const steerAnticipation = steerInput * 0.014 * smoothstep(2.2, 12.0, absSpeed);
  const sideHitSign = state.hitSide === "left" ? 1 : state.hitSide === "right" ? -1 : 0;
  const targetRoll = clamp(
    0.038 * latFactor + steerAnticipation - 0.028 * clamp(slip, -0.5, 0.5) + 0.028 * sideHitSign * hitWave,
    -0.056,
    0.056,
  );

  if (dt > 0) {
    stepSpringDamper(state.pitchRad, state.pitchVel, targetPitch, 15.2, 0.58, dt, _springOut);
    state.pitchRad = _springOut.pos;
    state.pitchVel = _springOut.vel;

    stepSpringDamper(state.rollRad, state.rollVel, targetRoll, 14.0, 0.56, dt, _springOut);
    state.rollRad = _springOut.pos;
    state.rollVel = _springOut.vel;
  } else {
    state.pitchRad = targetPitch;
    state.rollRad = targetRoll;
  }

  if (Math.abs(targetPitch) < 1e-5 && Math.abs(state.pitchRad) < 6e-5 && Math.abs(state.pitchVel) < 4e-4) {
    state.pitchRad = 0;
    state.pitchVel = 0;
  }
  if (Math.abs(targetRoll) < 1e-5 && Math.abs(state.rollRad) < 6e-5 && Math.abs(state.rollVel) < 4e-4) {
    state.rollRad = 0;
    state.rollVel = 0;
  }

  return {
    sx,
    sy,
    sz,
    pitchRad: state.pitchRad,
    rollRad: state.rollRad,
    suppressed: false,
    landedThisStep,
    nitroIgnitedThisStep,
    nitroActive,
    nitroIntensity,
  };
}

export { computeVehicleVisualFlair as evaluateVehicleSquashStretch };

/**
 * Applies squash-and-stretch + secondary pitch/roll to a player visual Object3D
 * around local `y = 0` (bottom of tires grounded on the road) without mutating
 * simulation state or drifting parent world transforms.
 */
export function applyPlayerFlair(playerVisualRoot, flair, options = {}) {
  if (!playerVisualRoot || typeof playerVisualRoot !== "object" || !flair) return null;

  const baseScale = Number.isFinite(options.baseScale) && options.baseScale > 0
    ? options.baseScale
    : 1;
  const groundLocalY = Number.isFinite(options.groundLocalY) ? options.groundLocalY : 0;

  let rotRecord = appliedRotationStates.get(playerVisualRoot);
  if (!rotRecord) {
    rotRecord = {
      baseX: playerVisualRoot.rotation?.x ?? 0,
      baseZ: playerVisualRoot.rotation?.z ?? 0,
      outX: playerVisualRoot.rotation?.x ?? 0,
      outZ: playerVisualRoot.rotation?.z ?? 0,
      baseYPos: playerVisualRoot.position?.y ?? 0,
      outYPos: playerVisualRoot.position?.y ?? 0,
    };
    appliedRotationStates.set(playerVisualRoot, rotRecord);
  } else {
    if (playerVisualRoot.rotation) {
      if (Math.abs(playerVisualRoot.rotation.x - rotRecord.outX) > 1e-7) {
        rotRecord.baseX = playerVisualRoot.rotation.x;
      }
      if (Math.abs(playerVisualRoot.rotation.z - rotRecord.outZ) > 1e-7) {
        rotRecord.baseZ = playerVisualRoot.rotation.z;
      }
    }
    if (playerVisualRoot.position && Math.abs(playerVisualRoot.position.y - rotRecord.outYPos) > 1e-7) {
      rotRecord.baseYPos = playerVisualRoot.position.y;
    }
  }

  const effSx = flair.suppressed ? 1 : flair.sx;
  const effSy = flair.suppressed ? 1 : flair.sy;
  const effSz = flair.suppressed ? 1 : flair.sz;
  const effPitch = flair.suppressed ? 0 : flair.pitchRad;
  const effRoll = flair.suppressed ? 0 : flair.rollRad;

  if (playerVisualRoot.scale) {
    playerVisualRoot.scale.set(effSx * baseScale, effSy * baseScale, effSz * baseScale);
  }

  // Keep local y = groundLocalY (default 0, tire contact patch) locked on the road surface!
  if (playerVisualRoot.position && groundLocalY !== 0) {
    const yPivotShift = groundLocalY * (1 - effSy) * baseScale;
    playerVisualRoot.position.y = rotRecord.baseYPos + yPivotShift;
    rotRecord.outYPos = playerVisualRoot.position.y;
  } else if (playerVisualRoot.position) {
    rotRecord.outYPos = playerVisualRoot.position.y;
  }

  if (playerVisualRoot.rotation) {
    if (Math.abs(playerVisualRoot.rotation.y) > 1e-6 && playerVisualRoot.rotation.order === "XYZ") {
      playerVisualRoot.rotation.order = "YXZ";
    }
    playerVisualRoot.rotation.x = rotRecord.baseX + effPitch;
    playerVisualRoot.rotation.z = rotRecord.baseZ + effRoll;
    rotRecord.outX = playerVisualRoot.rotation.x;
    rotRecord.outZ = playerVisualRoot.rotation.z;
  }

  return playerVisualRoot;
}

function createAnimeWindStreakGeometry() {
  // Crisp 3D 4-fin tapered spindle/needle along local +Z (-0.5 .. +0.5) so wind streaks
  // read as sharp hand-drawn anime speed lines from every camera angle.
  const positions = [];
  const pushTri = (a, b, c) => {
    positions.push(a[0], a[1], a[2], b[0], b[1], b[2], c[0], c[1], c[2]);
  };
  const zTipFront = 0.5;
  const zShoulder = 0.16;
  const zTail = -0.5;
  const r = 0.5;

  // Horizontal & vertical diamond blades (double-sided via opposing winding pairs)
  const fins = [
    [[r, 0, zShoulder], [-r, 0, zShoulder]],
    [[0, r, zShoulder], [0, -r, zShoulder]],
  ];
  for (const [pPos, pNeg] of fins) {
    const front = [0, 0, zTipFront];
    const tail = [0, 0, zTail];
    const center = [0, 0, zShoulder];
    pushTri(front, pPos, center);
    pushTri(front, center, pPos);
    pushTri(front, center, pNeg);
    pushTri(front, pNeg, center);
    pushTri(center, pPos, tail);
    pushTri(center, tail, pPos);
    pushTri(center, tail, pNeg);
    pushTri(center, pNeg, tail);
  }

  const geo = new THREE.BufferGeometry();
  geo.setAttribute("position", new THREE.Float32BufferAttribute(positions, 3));
  geo.computeVertexNormals();
  geo.computeBoundingSphere();
  return geo;
}

function createShockwaveRingTexture() {
  // Soft radial warm limestone dust puff mask (zero concentric rings, zero cyan, zero-alpha perimeter)
  const S = SHOCKWAVE_TEX_SIZE;
  const data = new Uint8Array(S * S * 4);
  for (let py = 0; py < S; py++) {
    const v = ((py + 0.5) / S) * 2 - 1;
    for (let px = 0; px < S; px++) {
      const idx = (py * S + px) * 4;
      const isBorder = px <= 1 || px >= S - 2 || py <= 1 || py >= S - 2;
      if (isBorder) continue;
      const u = ((px + 0.5) / S) * 2 - 1;
      const r = Math.hypot(u, v);
      if (r >= 0.90) continue;

      const puffMask = (1 - smoothstep(0.10, 0.88, r)) * (1 - smoothstep(0.68, 0.90, r));
      if (puffMask <= 0.004) continue;

      const warmLift = 1 - clamp(r, 0, 1);
      data[idx] = Math.round(226 + 12 * warmLift);
      data[idx + 1] = Math.round(220 + 11 * warmLift);
      data[idx + 2] = Math.round(210 + 9 * warmLift);
      data[idx + 3] = Math.round(puffMask * 255);
    }
  }
  const tex = new THREE.DataTexture(data, S, S, THREE.RGBAFormat);
  tex.name = "cel-shockwave-ring-tex";
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.wrapS = THREE.ClampToEdgeWrapping;
  tex.wrapT = THREE.ClampToEdgeWrapping;
  tex.magFilter = THREE.LinearFilter;
  tex.minFilter = THREE.LinearFilter;
  tex.generateMipmaps = false;
  tex.needsUpdate = true;
  return tex;
}

function attachSensorCleanDiscard(material, cacheKey) {
  material.customProgramCacheKey = () => cacheKey;
  material.onBeforeCompile = (shader) => {
    shader.uniforms.uCelSensorClean = CEL_GLOBAL_UNIFORMS.uCelSensorClean;
    shader.fragmentShader = shader.fragmentShader
      .replace(
        "#include <common>",
        "#include <common>\nuniform float uCelSensorClean;",
      )
      .replace(
        "void main() {",
        "void main() {\n  if (uCelSensorClean > 0.5) discard;",
      );
  };
  return material;
}

function markRangeDirty(attr, elementCount) {
  if (!attr) return;
  const clamped = Math.min(attr.array.length, Math.max(0, elementCount));
  if (typeof attr.clearUpdateRanges === "function") {
    attr.clearUpdateRanges();
    if (clamped > 0) attr.addUpdateRange(0, clamped);
  } else if (attr.updateRange) {
    attr.updateRange.offset = 0;
    attr.updateRange.count = clamped > 0 ? clamped : -1;
  }
  attr.needsUpdate = true;
}

/**
 * Traditional-2D-Inspired 3D Presentation Animation System for Ya Rab Ostorha.
 * Provides volume-preserving vehicle squash-and-stretch + anticipation/follow-through,
 * twin stylized tail-light / Nitro ribbon trails, 3D anime wind-shear speed streaks,
 * and graphic landing / Nitro ignition shockwave rings.
 * 100% presentation-only: never mutates World or simulation RNG.
 */
export function createCelAnimationSystem(scene) {
  const group = new THREE.Group();
  group.name = "cel-presentation-fx";
  group.frustumCulled = false;
  group.raycast = noRaycast;
  if (scene?.add) scene.add(group);

  const ownedGeometries = new Set();
  const ownedMaterials = new Set();
  const ownedTextures = new Set();
  const trackGeo = (g) => { ownedGeometries.add(g); return g; };
  const trackMat = (m) => { ownedMaterials.add(m); return m; };
  const trackTex = (t) => { ownedTextures.add(t); return t; };

  // 1. Twin Stylized Tail-Light / Nitro Ribbon Trails (single pooled Mesh, 0 per-frame allocations)
  const ribbonGeo = trackGeo(new THREE.BufferGeometry());
  const ribbonVertCount = MAX_RIBBON_QUADS * 4;
  const ribbonPositions = new Float32Array(ribbonVertCount * 3);
  const ribbonColors = new Float32Array(ribbonVertCount * 4);
  const ribbonIndices = new Uint16Array(MAX_RIBBON_QUADS * 6);
  for (let q = 0; q < MAX_RIBBON_QUADS; q++) {
    const v = q * 4;
    const ii = q * 6;
    ribbonIndices[ii] = v;
    ribbonIndices[ii + 1] = v + 1;
    ribbonIndices[ii + 2] = v + 2;
    ribbonIndices[ii + 3] = v;
    ribbonIndices[ii + 4] = v + 2;
    ribbonIndices[ii + 5] = v + 3;
  }
  const ribbonPosAttr = new THREE.BufferAttribute(ribbonPositions, 3);
  ribbonPosAttr.setUsage(THREE.DynamicDrawUsage);
  const ribbonColorAttr = new THREE.BufferAttribute(ribbonColors, 4);
  ribbonColorAttr.setUsage(THREE.DynamicDrawUsage);
  ribbonGeo.setAttribute("position", ribbonPosAttr);
  ribbonGeo.setAttribute("color", ribbonColorAttr);
  ribbonGeo.setIndex(new THREE.BufferAttribute(ribbonIndices, 1));
  ribbonGeo.setDrawRange(0, 0);

  const ribbonMat = trackMat(
    attachSensorCleanDiscard(
      new THREE.MeshBasicMaterial({
        name: "cel-taillight-ribbons-mat",
        vertexColors: true,
        transparent: true,
        opacity: 0.68,
        blending: THREE.AdditiveBlending,
        depthWrite: false,
        side: THREE.DoubleSide,
        toneMapped: false,
      }),
      "cel-taillight-ribbons-v1",
    ),
  );
  const ribbonMesh = new THREE.Mesh(ribbonGeo, ribbonMat);
  ribbonMesh.name = "cel-taillight-ribbons";
  ribbonMesh.frustumCulled = false;
  ribbonMesh.castShadow = false;
  ribbonMesh.receiveShadow = false;
  ribbonMesh.renderOrder = 6;
  ribbonMesh.raycast = noRaycast;
  group.add(ribbonMesh);

  // Preallocated circular node pools for Left (0) & Right (1) tail-light / Nitro ribbons
  const ribbonHistory = Array.from({ length: RIBBON_COUNT }, () => ({
    count: 0,
    head: 0, // index of newest node when count > 0
    nodes: Array.from({ length: RIBBON_MAX_NODES }, () => ({
      x: 0, y: 0, z: 0,
      rx: 1, rz: 0,
      r: 0.85, g: 0.17, b: 0.17,
      nitro: 0,
      halfWidth: 0.052,
      alpha: 1,
      ageS: 0,
      ttlS: 0.28,
    })),
  }));

  // 2. High-Speed Sunlit Air / Dust Slipstream Wisps (single pooled InstancedMesh)
  const windStreakGeo = trackGeo(createAnimeWindStreakGeometry());
  const windStreakMat = trackMat(
    attachSensorCleanDiscard(
      new THREE.MeshBasicMaterial({
        name: "cel-wind-streaks-mat",
        color: WIND_AIR_WISP_HEX,
        transparent: true,
        opacity: 0.14,
        blending: THREE.NormalBlending,
        depthWrite: false,
        side: THREE.DoubleSide,
        toneMapped: true,
      }),
      "cel-wind-streaks-v1",
    ),
  );
  const windMesh = new THREE.InstancedMesh(windStreakGeo, windStreakMat, MAX_WIND_STREAKS);
  windMesh.name = "cel-wind-streaks";
  windMesh.count = 0;
  windMesh.frustumCulled = false;
  windMesh.castShadow = false;
  windMesh.receiveShadow = false;
  windMesh.renderOrder = 7;
  windMesh.raycast = noRaycast;
  windMesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
  windMesh.instanceColor = new THREE.InstancedBufferAttribute(
    new Float32Array(MAX_WIND_STREAKS * 3),
    3,
  );
  windMesh.instanceColor.setUsage(THREE.DynamicDrawUsage);
  group.add(windMesh);

  const windSlots = Array.from({ length: MAX_WIND_STREAKS }, () => ({
    active: false,
    x: 0, y: 0, z: 0,
    vx: 0, vy: 0, vz: 0,
    dirX: 0, dirY: 0, dirZ: 1,
    thickness: 0.020,
    baseLength: 1.4,
    cr: 1, cg: 1, cb: 1,
    peakGain: 1,
    ageS: 0,
    ttlS: 0.20,
  }));

  // 3. Ultra-Subtle Compact Tire-Contact Warm Dust Micro-Puffs on Hard Landings (zero road rings)
  const shockwaveTex = trackTex(createShockwaveRingTexture());
  const shockwaveGeo = trackGeo(new THREE.PlaneGeometry(1, 1).rotateX(-Math.PI / 2));
  const shockwaveAlphaArray = new Float32Array(MAX_SHOCKWAVE_RINGS);
  const shockwaveAlphaAttr = new THREE.InstancedBufferAttribute(shockwaveAlphaArray, 1);
  shockwaveAlphaAttr.setUsage(THREE.DynamicDrawUsage);
  shockwaveGeo.setAttribute("aRingAlpha", shockwaveAlphaAttr);

  const shockwaveMat = trackMat(new THREE.MeshBasicMaterial({
    name: "cel-shockwave-rings-mat",
    color: 0xffffff,
    map: shockwaveTex,
    transparent: true,
    opacity: 0.14,
    blending: THREE.NormalBlending,
    depthWrite: false,
    polygonOffset: true,
    polygonOffsetFactor: -2,
    polygonOffsetUnits: -2,
    side: THREE.DoubleSide,
    toneMapped: true,
  }));
  shockwaveMat.customProgramCacheKey = () => "cel-shockwave-rings-v1";
  shockwaveMat.onBeforeCompile = (shader) => {
    shader.uniforms.uCelSensorClean = CEL_GLOBAL_UNIFORMS.uCelSensorClean;
    shader.vertexShader = shader.vertexShader
      .replace(
        "#include <common>",
        "#include <common>\nattribute float aRingAlpha;\nvarying float vRingAlpha;",
      )
      .replace(
        "#include <project_vertex>",
        "#include <project_vertex>\nvRingAlpha = aRingAlpha;",
      );
    shader.fragmentShader = shader.fragmentShader
      .replace(
        "#include <common>",
        "#include <common>\nuniform float uCelSensorClean;\nvarying float vRingAlpha;",
      )
      .replace(
        "#include <color_fragment>",
        [
          "#include <color_fragment>",
          "if (uCelSensorClean > 0.5) discard;",
          "diffuseColor.a *= clamp(vRingAlpha, 0.0, 1.0);",
          "if (diffuseColor.a < 0.003) discard;",
        ].join("\n"),
      );
  };

  const shockwaveMesh = new THREE.InstancedMesh(shockwaveGeo, shockwaveMat, MAX_SHOCKWAVE_RINGS);
  shockwaveMesh.name = "cel-shockwave-rings";
  shockwaveMesh.count = 0;
  shockwaveMesh.frustumCulled = false;
  shockwaveMesh.castShadow = false;
  shockwaveMesh.receiveShadow = false;
  shockwaveMesh.renderOrder = 3;
  shockwaveMesh.raycast = noRaycast;
  shockwaveMesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
  shockwaveMesh.instanceColor = new THREE.InstancedBufferAttribute(
    new Float32Array(MAX_SHOCKWAVE_RINGS * 3),
    3,
  );
  shockwaveMesh.instanceColor.setUsage(THREE.DynamicDrawUsage);
  group.add(shockwaveMesh);

  const shockwaveSlots = Array.from({ length: MAX_SHOCKWAVE_RINGS }, () => ({
    active: false,
    kind: "landing",
    x: 0, y: 0.16, z: 0,
    yaw: 0,
    startRadius: 0.24,
    endRadius: 0.56,
    cr: 0.89, cg: 0.86, cb: 0.82,
    baseAlpha: 0.16,
    ageS: 0,
    ttlS: 0.22,
  }));

  // Deterministic presentation-only PRNG (never touches world.rng!)
  let prngState = 0x51f2a9c3;
  const nextRand = () => {
    prngState = (prngState + 0x6d2b79f5) | 0;
    let t = Math.imul(prngState ^ (prngState >>> 15), 1 | prngState);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const randRange = (lo, hi) => lo + (hi - lo) * nextRand();

  const flairState = createFlairTrackerState();
  const flairOptionsScratch = {};
  const applyOptionsScratch = { baseScale: 1, groundLocalY: 0 };
  const colorRuby = new THREE.Color(TAILLIGHT_RUBY_HEX);
  const colorNitroAmber = new THREE.Color(NITRO_AMBER_HEX);
  const colorNitroGold = new THREE.Color(NITRO_GOLD_HEX);
  const colorNitroWhite = new THREE.Color(NITRO_WHITE_HEX);
  const colorWindAir = new THREE.Color(WIND_AIR_WISP_HEX);
  const colorWindDust = new THREE.Color(WIND_DUST_WISP_HEX);
  const colorLandingDust = new THREE.Color(LANDING_DUST_HEX);
  const scratchColor = new THREE.Color();

  const windMatArray = windMesh.instanceMatrix.array;
  const windColArray = windMesh.instanceColor.array;
  const shockMatArray = shockwaveMesh.instanceMatrix.array;
  const shockColArray = shockwaveMesh.instanceColor.array;

  let disposed = false;
  let sensorClean = false;
  let windCursor = 0;
  let shockCursor = 0;
  let windSpawnAccum = 0;
  let nitroPulseTimerS = 0;
  let prevTrailPosValid = false;
  let prevTrailX = 0;
  let prevTrailZ = 0;

  let prevRibbonQuads = 0;
  let prevWindCount = 0;
  let prevShockCount = 0;

  let activeRibbonSegments = 0;
  let activeRibbonNodes = 0;
  let activeWindStreaks = 0;
  let activeShockwaveRings = 0;
  let totalShockwavesSpawned = 0;
  let nitroTrailActive = false;
  let lastFlair = {
    sx: 1,
    sy: 1,
    sz: 1,
    pitchRad: 0,
    rollRad: 0,
    suppressed: false,
  };

  function syncGroupVisibility() {
    group.visible = !disposed && !sensorClean && CEL_GLOBAL_UNIFORMS.uCelSensorClean.value <= 0.5;
  }

  function setSensorCleanMode(clean) {
    sensorClean = Boolean(clean);
    syncGroupVisibility();
    return sensorClean;
  }

  function clearRibbonHistory() {
    for (let r = 0; r < RIBBON_COUNT; r++) {
      ribbonHistory[r].count = 0;
      ribbonHistory[r].head = 0;
    }
    ribbonGeo.setDrawRange(0, 0);
    if (prevRibbonQuads > 0) {
      const dirtyVerts = prevRibbonQuads * 4;
      markRangeDirty(ribbonPosAttr, dirtyVerts * 3);
      markRangeDirty(ribbonColorAttr, dirtyVerts * 4);
      prevRibbonQuads = 0;
    }
    activeRibbonSegments = 0;
    activeRibbonNodes = 0;
  }

  function pushRibbonNode(ribbonIdx, x, y, z, rx, rz, color, halfWidth, alpha, ttlS, nitro = 0) {
    const hist = ribbonHistory[ribbonIdx];
    let writeIdx;
    if (hist.count === 0) {
      writeIdx = 0;
      hist.head = 0;
      hist.count = 1;
    } else {
      const newest = hist.nodes[hist.head];
      const dist = Math.hypot(x - newest.x, y - newest.y, z - newest.z);
      if (dist < 0.09) {
        // Refresh the live anchor point right on the rear lamp housing without consuming a ring slot
        newest.x = x;
        newest.y = y;
        newest.z = z;
        newest.rx = rx;
        newest.rz = rz;
        newest.r = color.r;
        newest.g = color.g;
        newest.b = color.b;
        newest.nitro = nitro;
        newest.halfWidth = halfWidth;
        newest.alpha = alpha;
        newest.ageS = 0;
        newest.ttlS = ttlS;
        return;
      }
      writeIdx = (hist.head + 1) % RIBBON_MAX_NODES;
      hist.head = writeIdx;
      if (hist.count < RIBBON_MAX_NODES) hist.count++;
    }
    const node = hist.nodes[writeIdx];
    node.x = x;
    node.y = y;
    node.z = z;
    node.rx = rx;
    node.rz = rz;
    node.r = color.r;
    node.g = color.g;
    node.b = color.b;
    node.nitro = nitro;
    node.halfWidth = halfWidth;
    node.alpha = alpha;
    node.ageS = 0;
    node.ttlS = ttlS;
  }

  function stepAndSyncRibbons(dt) {
    let quadCount = 0;
    let totalNodes = 0;
    let totalSegs = 0;

    for (let r = 0; r < RIBBON_COUNT; r++) {
      const hist = ribbonHistory[r];
      if (hist.count === 0) continue;

      // Age nodes from newest (head) backward to oldest, pruning expired tail nodes
      let surviving = 0;
      for (let k = 0; k < hist.count; k++) {
        const idx = (hist.head - k + RIBBON_MAX_NODES) % RIBBON_MAX_NODES;
        const n = hist.nodes[idx];
        n.ageS += dt;
        if (n.ageS < n.ttlS) {
          surviving = k + 1;
        } else {
          break;
        }
      }
      hist.count = surviving;
      totalNodes += surviving;
      if (surviving < 2) continue;

      const segCount = surviving - 1;
      totalSegs += segCount;

      for (let s = 0; s < segCount; s++) {
        const i0 = (hist.head - s + RIBBON_MAX_NODES) % RIBBON_MAX_NODES;
        const i1 = (hist.head - (s + 1) + RIBBON_MAX_NODES) % RIBBON_MAX_NODES;
        const n0 = hist.nodes[i0];
        const n1 = hist.nodes[i1];

        const u0 = s / segCount;
        const u1 = (s + 1) / segCount;
        const life0 = 1 - clamp(n0.ageS / n0.ttlS, 0, 1);
        const life1 = 1 - clamp(n1.ageS / n1.ttlS, 0, 1);
        const taper0 = (1 - u0 * 0.88) * smoothstep(0, 0.25, life0);
        const taper1 = (1 - u1 * 0.88) * smoothstep(0, 0.25, life1);
        const w0 = n0.halfWidth * (0.22 + 0.78 * (1 - u0));
        const w1 = n1.halfWidth * (0.22 + 0.78 * (1 - u1));
        const a0 = n0.alpha * taper0;
        const a1 = n1.alpha * taper1;
        if (a0 <= 0.004 && a1 <= 0.004) continue;

        // Plane 0: horizontal road-parallel ribbon; Plane 1: vertical anime blade fin
        for (let plane = 0; plane < RIBBON_PLANES_PER_LAMP; plane++) {
          if (quadCount >= MAX_RIBBON_QUADS) break;
          const ox0 = plane === 0 ? n0.rx * w0 : 0;
          const oy0 = plane === 0 ? 0 : w0 * 0.92;
          const oz0 = plane === 0 ? n0.rz * w0 : 0;

          const ox1 = plane === 0 ? n1.rx * w1 : 0;
          const oy1 = plane === 0 ? 0 : w1 * 0.92;
          const oz1 = plane === 0 ? n1.rz * w1 : 0;

          const q = quadCount++;
          const vOff = q * 12;
          ribbonPositions[vOff] = n0.x - ox0;
          ribbonPositions[vOff + 1] = n0.y - oy0;
          ribbonPositions[vOff + 2] = n0.z - oz0;

          ribbonPositions[vOff + 3] = n0.x + ox0;
          ribbonPositions[vOff + 4] = n0.y + oy0;
          ribbonPositions[vOff + 5] = n0.z + oz0;

          ribbonPositions[vOff + 6] = n1.x + ox1;
          ribbonPositions[vOff + 7] = n1.y + oy1;
          ribbonPositions[vOff + 8] = n1.z + oz1;

          ribbonPositions[vOff + 9] = n1.x - ox1;
          ribbonPositions[vOff + 10] = n1.y - oy1;
          ribbonPositions[vOff + 11] = n1.z - oz1;

          const cOff = q * 16;
          const planeGain = plane === 0 ? 1.0 : 0.82;
          // Crisp #DRIVE Nitro nozzle-to-tail combustion gradient: warm ivory core -> gold mid -> rally amber tail
          let r0 = n0.r, g0 = n0.g, b0 = n0.b;
          let r1 = n1.r, g1 = n1.g, b1 = n1.b;
          if (n0.nitro > 0.08) {
            const core0 = (1 - smoothstep(0.0, 0.28, u0)) * n0.nitro * 0.68;
            const tail0 = smoothstep(0.32, 0.95, u0) * n0.nitro * 0.55;
            r0 = r0 + (colorNitroWhite.r - r0) * core0 + (colorNitroAmber.r - r0) * tail0;
            g0 = g0 + (colorNitroWhite.g - g0) * core0 + (colorNitroAmber.g - g0) * tail0;
            b0 = b0 + (colorNitroWhite.b - b0) * core0 + (colorNitroAmber.b - b0) * tail0;
          }
          if (n1.nitro > 0.08) {
            const core1 = (1 - smoothstep(0.0, 0.28, u1)) * n1.nitro * 0.68;
            const tail1 = smoothstep(0.32, 0.95, u1) * n1.nitro * 0.55;
            r1 = r1 + (colorNitroWhite.r - r1) * core1 + (colorNitroAmber.r - r1) * tail1;
            g1 = g1 + (colorNitroWhite.g - g1) * core1 + (colorNitroAmber.g - g1) * tail1;
            b1 = b1 + (colorNitroWhite.b - b1) * core1 + (colorNitroAmber.b - b1) * tail1;
          }
          ribbonColors[cOff] = r0;
          ribbonColors[cOff + 1] = g0;
          ribbonColors[cOff + 2] = b0;
          ribbonColors[cOff + 3] = a0 * planeGain;

          ribbonColors[cOff + 4] = r0;
          ribbonColors[cOff + 5] = g0;
          ribbonColors[cOff + 6] = b0;
          ribbonColors[cOff + 7] = a0 * planeGain;

          ribbonColors[cOff + 8] = r1;
          ribbonColors[cOff + 9] = g1;
          ribbonColors[cOff + 10] = b1;
          ribbonColors[cOff + 11] = a1 * planeGain;

          ribbonColors[cOff + 12] = r1;
          ribbonColors[cOff + 13] = g1;
          ribbonColors[cOff + 14] = b1;
          ribbonColors[cOff + 15] = a1 * planeGain;
        }
      }
    }

    ribbonGeo.setDrawRange(0, quadCount * 6);
    if (quadCount > 0 || prevRibbonQuads > 0) {
      const dirtyVerts = Math.max(quadCount, prevRibbonQuads) * 4;
      markRangeDirty(ribbonPosAttr, dirtyVerts * 3);
      markRangeDirty(ribbonColorAttr, dirtyVerts * 4);
    }
    prevRibbonQuads = quadCount;
    activeRibbonNodes = totalNodes;
    activeRibbonSegments = totalSegs;
  }

  function allocWindSlot() {
    for (let k = 0; k < MAX_WIND_STREAKS; k++) {
      const idx = (windCursor + k) % MAX_WIND_STREAKS;
      if (!windSlots[idx].active) {
        windCursor = (idx + 1) % MAX_WIND_STREAKS;
        return windSlots[idx];
      }
    }
    const slot = windSlots[windCursor];
    windCursor = (windCursor + 1) % MAX_WIND_STREAKS;
    return slot;
  }

  function spawnWindStreak(px, py, pz, heading, speedMps, slipRad, nitroIntensity, width, length) {
    const slot = allocWindSlot();
    const sinH = Math.sin(heading);
    const cosH = Math.cos(heading);
    const rightX = cosH;
    const rightZ = -sinH;

    const sideSign = nextRand() < 0.5 ? -1 : 1;
    const flankLat = sideSign * (width * 0.56 + randRange(0.28, 1.55));
    const aheadOffset = randRange(-length * 0.15, length * 0.85);
    const heightOffset = randRange(0.38, 1.72);

    // Align streak flow opposite to vehicle travel + lateral drift slip
    const flowYaw = heading + clamp(slipRad, -0.45, 0.45) * 0.65;
    const dirX = Math.sin(flowYaw);
    const dirZ = Math.cos(flowYaw);
    const dirY = randRange(-0.04, 0.04);
    const invLen = 1 / (Math.hypot(dirX, dirY, dirZ) || 1);

    const relStreamSpeed = clamp(speedMps * randRange(0.58, 0.90), 12.0, 26.0);
    slot.active = true;
    slot.x = px + rightX * flankLat + sinH * aheadOffset;
    slot.y = py + heightOffset;
    slot.z = pz + rightZ * flankLat + cosH * aheadOffset;
    slot.dirX = dirX * invLen;
    slot.dirY = dirY * invLen;
    slot.dirZ = dirZ * invLen;
    slot.vx = -slot.dirX * relStreamSpeed;
    slot.vy = -slot.dirY * relStreamSpeed;
    slot.vz = -slot.dirZ * relStreamSpeed;
    slot.thickness = randRange(0.014, 0.028) * (1 + 0.16 * nitroIntensity);
    slot.baseLength = randRange(1.20, 2.35) * (0.90 + 0.022 * Math.min(speedMps, 34) + 0.20 * nitroIntensity);
    slot.ageS = 0;
    slot.ttlS = randRange(0.14, 0.24);

    // Restrained warm sunlit air & limestone dust wisps (NEVER electric cyan blades)
    const pick = nextRand();
    if (nitroIntensity > 0.25 && pick < 0.18) {
      scratchColor.copy(colorWindAir).lerp(colorNitroGold, 0.22);
    } else if (pick < 0.65) {
      scratchColor.copy(colorWindAir);
    } else {
      scratchColor.copy(colorWindDust);
    }
    slot.cr = scratchColor.r;
    slot.cg = scratchColor.g;
    slot.cb = scratchColor.b;
    slot.peakGain = randRange(0.72, 1.0);
  }

  function stepAndSyncWindStreaks(dt) {
    let count = 0;
    for (let i = 0; i < MAX_WIND_STREAKS; i++) {
      const s = windSlots[i];
      if (!s.active) continue;
      s.ageS += dt;
      if (s.ageS >= s.ttlS) {
        s.active = false;
        continue;
      }
      s.x += s.vx * dt;
      s.y += s.vy * dt;
      s.z += s.vz * dt;

      const u = clamp(s.ageS / s.ttlS, 0, 1);
      const env = smoothstep(0, 0.18, u) * (1 - smoothstep(0.45, 1.0, u));
      const thick = Math.max(0.006, s.thickness * env);
      const len = Math.max(0.25, s.baseLength * (0.45 + 0.55 * env));

      const idx = count++;
      const mOff = idx * 16;
      const fx = s.dirX;
      const fy = s.dirY;
      const fz = s.dirZ;
      if (fz > -0.99999) {
        const k = 1 / (1 + fz);
        windMatArray[mOff] = (1 - fx * fx * k) * thick;
        windMatArray[mOff + 1] = (-fx * fy * k) * thick;
        windMatArray[mOff + 2] = -fx * thick;
        windMatArray[mOff + 3] = 0;
        windMatArray[mOff + 4] = (-fx * fy * k) * thick;
        windMatArray[mOff + 5] = (1 - fy * fy * k) * thick;
        windMatArray[mOff + 6] = -fy * thick;
        windMatArray[mOff + 7] = 0;
      } else {
        windMatArray[mOff] = -thick;
        windMatArray[mOff + 1] = 0;
        windMatArray[mOff + 2] = 0;
        windMatArray[mOff + 3] = 0;
        windMatArray[mOff + 4] = 0;
        windMatArray[mOff + 5] = thick;
        windMatArray[mOff + 6] = 0;
        windMatArray[mOff + 7] = 0;
      }
      windMatArray[mOff + 8] = fx * len;
      windMatArray[mOff + 9] = fy * len;
      windMatArray[mOff + 10] = fz * len;
      windMatArray[mOff + 11] = 0;
      windMatArray[mOff + 12] = s.x;
      windMatArray[mOff + 13] = s.y;
      windMatArray[mOff + 14] = s.z;
      windMatArray[mOff + 15] = 1;

      const cOff = idx * 3;
      const fadeGain = s.peakGain * env;
      windColArray[cOff] = s.cr * fadeGain;
      windColArray[cOff + 1] = s.cg * fadeGain;
      windColArray[cOff + 2] = s.cb * fadeGain;
    }

    windMesh.count = count;
    if (count > 0 || prevWindCount > 0) {
      const dirty = Math.max(count, prevWindCount);
      markRangeDirty(windMesh.instanceMatrix, dirty * 16);
      markRangeDirty(windMesh.instanceColor, dirty * 3);
    }
    prevWindCount = count;
    activeWindStreaks = count;
  }

  function spawnShockwaveRing({
    x = 0,
    y = 0.12,
    z = 0,
    yaw = 0,
    kind = "landing",
    intensity = 1,
  } = {}) {
    if (disposed || kind === "nitro") return null;
    let slot = null;
    for (let k = 0; k < MAX_SHOCKWAVE_RINGS; k++) {
      const idx = (shockCursor + k) % MAX_SHOCKWAVE_RINGS;
      if (!shockwaveSlots[idx].active) {
        shockCursor = (idx + 1) % MAX_SHOCKWAVE_RINGS;
        slot = shockwaveSlots[idx];
        break;
      }
    }
    if (!slot) {
      slot = shockwaveSlots[shockCursor];
      shockCursor = (shockCursor + 1) % MAX_SHOCKWAVE_RINGS;
    }

    const gain = clamp(intensity, 0.4, 1.2);
    slot.active = true;
    slot.kind = "landing";
    slot.x = x;
    slot.y = y + SHOCKWAVE_GROUND_OFFSET_M;
    slot.z = z;
    slot.yaw = yaw;
    slot.startRadius = 0.22;
    slot.endRadius = 0.54 * (0.85 + 0.20 * gain);
    slot.baseAlpha = clamp(0.18 * gain, 0.08, 0.24);
    slot.ageS = 0;
    slot.ttlS = 0.22;

    scratchColor.copy(colorLandingDust);
    slot.cr = scratchColor.r;
    slot.cg = scratchColor.g;
    slot.cb = scratchColor.b;
    totalShockwavesSpawned++;
    return slot;
  }

  function stepAndSyncShockwaves(dt) {
    let count = 0;
    for (let i = 0; i < MAX_SHOCKWAVE_RINGS; i++) {
      const s = shockwaveSlots[i];
      if (!s.active) continue;
      s.ageS += dt;
      if (s.ageS >= s.ttlS) {
        s.active = false;
        continue;
      }
      const u = clamp(s.ageS / s.ttlS, 0, 1);
      // Fast anime exponential ease-out expansion + stepped graphic fade
      const easeOut = 1 - Math.pow(1 - u, 3.2);
      const radius = s.startRadius + (s.endRadius - s.startRadius) * easeOut;
      const diameter = radius * 2;
      const alpha = s.baseAlpha * (1 - smoothstep(0.18, 1.0, u));

      const idx = count++;
      const mOff = idx * 16;
      const cosY = Math.cos(s.yaw);
      const sinY = Math.sin(s.yaw);
      shockMatArray[mOff] = cosY * diameter;
      shockMatArray[mOff + 1] = 0;
      shockMatArray[mOff + 2] = -sinY * diameter;
      shockMatArray[mOff + 3] = 0;
      shockMatArray[mOff + 4] = 0;
      shockMatArray[mOff + 5] = 1;
      shockMatArray[mOff + 6] = 0;
      shockMatArray[mOff + 7] = 0;
      shockMatArray[mOff + 8] = sinY * diameter;
      shockMatArray[mOff + 9] = 0;
      shockMatArray[mOff + 10] = cosY * diameter;
      shockMatArray[mOff + 11] = 0;
      shockMatArray[mOff + 12] = s.x;
      shockMatArray[mOff + 13] = s.y;
      shockMatArray[mOff + 14] = s.z;
      shockMatArray[mOff + 15] = 1;

      const cOff = idx * 3;
      shockColArray[cOff] = s.cr;
      shockColArray[cOff + 1] = s.cg;
      shockColArray[cOff + 2] = s.cb;
      shockwaveAlphaArray[idx] = alpha;
    }

    shockwaveMesh.count = count;
    if (count > 0 || prevShockCount > 0) {
      const dirty = Math.max(count, prevShockCount);
      if (count < prevShockCount) {
        shockwaveAlphaArray.fill(0, count, prevShockCount);
      }
      markRangeDirty(shockwaveMesh.instanceMatrix, dirty * 16);
      markRangeDirty(shockwaveMesh.instanceColor, dirty * 3);
      markRangeDirty(shockwaveAlphaAttr, dirty);
    }
    prevShockCount = count;
    activeShockwaveRings = count;
  }

  function update(world, playerVisualRoot = null, deltaS = 1 / 60, options = {}) {
    if (disposed) return lastFlair;
    if (typeof options.sensorClean === "boolean") {
      sensorClean = options.sensorClean;
    }
    syncGroupVisibility();

    const player = world?.player ?? null;
    const dt = clamp(deltaS, 0, 0.1);
    const paused = Boolean(options.paused);

    // Resolve survival Giant power-up base scale (supporting both direct scene child and WorldView record.root wrapper)
    const worldAnchorNode = playerVisualRoot?.parent?.isScene
      ? playerVisualRoot
      : playerVisualRoot?.parent?.parent?.isScene
        ? playerVisualRoot.parent
        : null;
    const survival = world?.pursuit?.survival;
    const giantScale =
      survival?.active?.kind === "giant" &&
      survival?.footprint?.width > 0 &&
      Number.isFinite(player?.width) &&
      worldAnchorNode === playerVisualRoot
        ? player.width / survival.footprint.width
        : 1;

    const flairOptions = flairOptionsScratch;
    for (const key in flairOptions) if (!(key in options)) delete flairOptions[key];
    Object.assign(flairOptions, options);
    flairOptions.world = world;
    flairOptions.visualRoot = playerVisualRoot;
    flairOptions.sensorClean = sensorClean;
    flairOptions._internalState = flairState;
    const flair = computeVehicleVisualFlair(world ?? player, paused ? 0 : dt, flairOptions);
    lastFlair = flair;

    if (playerVisualRoot) {
      applyOptionsScratch.baseScale = Number.isFinite(options.baseScale) ? options.baseScale : giantScale;
      applyOptionsScratch.groundLocalY = options.groundLocalY ?? 0;
      applyPlayerFlair(playerVisualRoot, flair, applyOptionsScratch);
    }

    if (!player || paused || dt <= 0) {
      return flair;
    }

    // Resolve rendered world anchor (preferring sub-frame interpolated WorldView record.root)
    const rootInWorld = Boolean(
      worldAnchorNode &&
      Number.isFinite(worldAnchorNode.position?.x) &&
      Number.isFinite(worldAnchorNode.position?.z),
    );
    const px = rootInWorld ? worldAnchorNode.position.x : (player.x ?? 0);
    const pz = rootInWorld ? worldAnchorNode.position.z : (player.z ?? 0);
    const elev = typeof world?.terrainElevationAt === "function"
      ? world.terrainElevationAt(px, pz)
      : 0;
    const roadY = rootInWorld
      ? worldAnchorNode.position.y
      : (0.12 + elev + (Number.isFinite(player.y) ? player.y : 0));
    const heading = rootInWorld
      ? worldAnchorNode.rotation.y
      : (player.heading ?? 0);

    if (prevTrailPosValid && Math.hypot(px - prevTrailX, pz - prevTrailZ) > 12) {
      clearRibbonHistory();
    }
    prevTrailPosValid = true;
    prevTrailX = px;
    prevTrailZ = pz;

    const sinH = Math.sin(heading);
    const cosH = Math.cos(heading);
    const rightX = cosH;
    const rightZ = -sinH;

    const speed = Number.isFinite(player.speed) ? player.speed : 0;
    const absSpeed = Math.abs(speed);
    const width = Number.isFinite(player.width) && player.width > 0 ? player.width : 1.85;
    const length = Number.isFinite(player.length) && player.length > 0 ? player.length : 4.2;
    const isMicrobus = player.vehicleModel === KING_LONG_MICROBUS_ID;

    const nitroIntensity = flair.nitroIntensity;
    const nitroOn = flair.nitroActive;
    const brake = clamp(Number(player.vehicle?.controls?.brake ?? 0), 0, 1);
    nitroTrailActive = nitroOn && absSpeed > 3.5;

    // (A) Sleek Ruby-Red Tail-Light Motion Trails (braking or > 14 m/s pursuit) & Warm Golden-Amber Nitro Trails
    const emitTaillightRibbons =
      (nitroOn && absSpeed > 3.5) ||
      (brake > 0.18 && absSpeed > 5.0) ||
      absSpeed > 14.0;
    if (emitTaillightRibbons) {
      const lampLat = width * (isMicrobus ? 0.41 : 0.39);
      const lampRearZ = -length * 0.495;
      const lampHeight = (isMicrobus ? 0.90 : 0.82) * flair.sy;

      const speedFactor = smoothstep(14.0, 24.0, absSpeed);
      const ribbonHalfWidth = (0.034 + 0.018 * speedFactor + 0.028 * nitroIntensity + 0.012 * brake) * giantScale;
      const ribbonAlpha = clamp(0.18 + 0.22 * speedFactor + 0.32 * nitroIntensity + 0.22 * brake, 0.16, 0.72);
      const ribbonTtl = clamp(0.15 + 0.10 * speedFactor + 0.09 * nitroIntensity, 0.15, 0.32);

      for (let r = 0; r < RIBBON_COUNT; r++) {
        const sideSign = r === 0 ? -1 : 1;
        const lx = px + rightX * (sideSign * lampLat * giantScale) + sinH * (lampRearZ * flair.sz * giantScale);
        const lz = pz + rightZ * (sideSign * lampLat * giantScale) + cosH * (lampRearZ * flair.sz * giantScale);
        const ly = roadY + lampHeight * giantScale;

        if (nitroIntensity > 0.05) {
          // Crisp #DRIVE warm-ivory / gold / rally-amber Nitro exhaust presentation
          const pulse = 0.5 + 0.5 * Math.sin((world?.tick ?? 0) * 0.52 + r * Math.PI * 0.85);
          scratchColor.copy(colorNitroAmber).lerp(colorNitroGold, 0.42 + 0.46 * pulse);
          scratchColor.lerp(colorNitroWhite, 0.24 * nitroIntensity);
          if (nitroIntensity < 1) {
            scratchColor.lerp(colorRuby, (1 - nitroIntensity) * 0.75);
          }
        } else {
          // Sleek ruby-red (0xd92b2b) taillight motion trail
          scratchColor.copy(colorRuby);
          if (brake > 0.1) {
            scratchColor.lerp(colorNitroAmber, 0.14 * brake);
          }
        }

        pushRibbonNode(r, lx, ly, lz, rightX, rightZ, scratchColor, ribbonHalfWidth, ribbonAlpha, ribbonTtl, nitroIntensity);
      }
    }
    stepAndSyncRibbons(dt);

    // (B) Restrained Warm Sunlit Air / Dust Slipstream Wisps ONLY at High Speed (> 24 m/s)
    const slipRad = Number.isFinite(player.chaseSlipRad)
      ? player.chaseSlipRad
      : Number.isFinite(player.arcadeSlip)
        ? player.arcadeSlip
        : 0;
    if (absSpeed > 24.0) {
      const speedDrive = smoothstep(24.0, 34.0, absSpeed);
      const emitRateHz = 8 + 18 * speedDrive + 8 * nitroIntensity;
      windSpawnAccum = Math.min(4, windSpawnAccum + emitRateHz * dt);
      while (windSpawnAccum >= 1) {
        windSpawnAccum -= 1;
        spawnWindStreak(px, roadY, pz, heading, absSpeed, slipRad, nitroIntensity, width * giantScale, length * giantScale);
      }
    } else {
      windSpawnAccum = 0;
    }
    stepAndSyncWindStreaks(dt);

    // (C) Compact Tire-Patch Warm Dust Micro-Puffs ONLY on Hard Airborne Landings (never road rings)
    if (flair.landedThisStep) {
      const halfTrack = width * 0.42 * giantScale;
      const rearAxleZ = -length * 0.31 * giantScale;
      const intensity = clamp(0.65 + absSpeed * 0.02, 0.65, 1.10);
      for (const sideSign of [-1, 1]) {
        spawnShockwaveRing({
          x: px + rightX * (sideSign * halfTrack) + sinH * rearAxleZ,
          y: roadY,
          z: pz + rightZ * (sideSign * halfTrack) + cosH * rearAxleZ,
          yaw: heading,
          kind: "landing",
          intensity,
        });
      }
    }
    nitroPulseTimerS = 0;
    stepAndSyncShockwaves(dt);

    return flair;
  }

  function reset() {
    clearRibbonHistory();
    for (let i = 0; i < MAX_WIND_STREAKS; i++) windSlots[i].active = false;
    for (let i = 0; i < MAX_SHOCKWAVE_RINGS; i++) shockwaveSlots[i].active = false;
    windMesh.count = 0;
    shockwaveMesh.count = 0;
    if (prevWindCount > 0) {
      markRangeDirty(windMesh.instanceMatrix, prevWindCount * 16);
      markRangeDirty(windMesh.instanceColor, prevWindCount * 3);
      prevWindCount = 0;
    }
    if (prevShockCount > 0) {
      shockwaveAlphaArray.fill(0, 0, prevShockCount);
      markRangeDirty(shockwaveMesh.instanceMatrix, prevShockCount * 16);
      markRangeDirty(shockwaveMesh.instanceColor, prevShockCount * 3);
      markRangeDirty(shockwaveAlphaAttr, prevShockCount);
      prevShockCount = 0;
    }
    Object.assign(flairState, createFlairTrackerState());
    windCursor = 0;
    shockCursor = 0;
    windSpawnAccum = 0;
    nitroPulseTimerS = 0;
    prevTrailPosValid = false;
    activeWindStreaks = 0;
    activeShockwaveRings = 0;
    totalShockwavesSpawned = 0;
    nitroTrailActive = false;
    lastFlair = {
      sx: 1,
      sy: 1,
      sz: 1,
      pitchRad: 0,
      rollRad: 0,
      suppressed: false,
    };
  }

  function diagnostics() {
    return {
      active: !disposed,
      groupName: group.name,
      sensorCleanMode: sensorClean || CEL_GLOBAL_UNIFORMS.uCelSensorClean.value > 0.5,
      groupVisible: group.visible,
      flair: {
        sx: lastFlair.sx,
        sy: lastFlair.sy,
        sz: lastFlair.sz,
        volumeProduct: Number((lastFlair.sx * lastFlair.sy * lastFlair.sz).toFixed(6)),
        pitchRad: lastFlair.pitchRad,
        rollRad: lastFlair.rollRad,
        suppressed: Boolean(lastFlair.suppressed),
      },
      activeRibbonSegments,
      activeRibbonNodes,
      activeWindStreaks,
      activeShockwaveRings,
      totalShockwavesSpawned,
      nitroTrailActive,
    };
  }

  function dispose() {
    if (disposed) return;
    disposed = true;
    reset();
    for (const geo of ownedGeometries) geo.dispose();
    for (const mat of ownedMaterials) mat.dispose();
    for (const tex of ownedTextures) tex.dispose();
    windMesh.dispose();
    shockwaveMesh.dispose();
    ownedGeometries.clear();
    ownedMaterials.clear();
    ownedTextures.clear();
    group.removeFromParent();
    group.clear();
  }

  return {
    group,
    update,
    setSensorCleanMode,
    spawnShockwaveRing,
    computeVehicleVisualFlair,
    evaluateVehicleSquashStretch: computeVehicleVisualFlair,
    applyPlayerFlair,
    reset,
    diagnostics,
    dispose,
  };
}
