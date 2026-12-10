import { MathUtils, Vector3 } from "three";

const WALL_PAD_M = 0.43;
const HEIGHT_PAD_M = 0.28;
const STOP_SHORT_M = 0.08;
// SpatialIndex tests centers; Grand City v5 54 m × 36 m buildings have half-diagonal ~32.5 m.
const CITY_FOOTPRINT_MARGIN_M = 44;
const TETHER_HEIGHT_M = 2.15;
const FOLLOW_BUMPER_OFFSET_M = 2.0;
const TRAILING_CLASS_HEIGHT_M = Object.freeze({
  truck: 3.35,
  van: 2.05,
  suv: 1.84,
  tuktuk: 1.79,
  pickup: 1.78,
  taxi: 1.57,
  sedan: 1.47,
});

function sweepFraction(from, to, sites) {
  const dx = to.x - from.x, dy = to.y - from.y, dz = to.z - from.z;
  let first = Infinity;
  for (const site of sites) {
    if (!(site.width > 0 && site.length > 0) || site.kind === "place-sign") continue;
    const c = Math.cos(site.heading ?? 0), s = Math.sin(site.heading ?? 0);
    const x = from.x - site.x, z = from.z - site.z;
    const lowY = (site.y ?? 0.12) - HEIGHT_PAD_M;
    const highY = lowY + (site.height ?? Infinity) + HEIGHT_PAD_M * 2;
    let enter = 0, exit = Math.min(1, first);
    for (let axis = 0; axis < 3; axis++) {
      const start = axis === 0 ? x * c - z * s : axis === 1 ? x * s + z * c : from.y;
      const delta = axis === 0 ? dx * c - dz * s : axis === 1 ? dx * s + dz * c : dy;
      const half = (axis === 0 ? site.width : site.length) / 2 + WALL_PAD_M;
      const low = axis === 2 ? lowY : -half, high = axis === 2 ? highY : half;
      if (Math.abs(delta) < 1e-8) {
        if (start >= low && start <= high) continue;
        exit = -1;
        break;
      }
      const a = (low - start) / delta, b = (high - start) / delta;
      enter = Math.max(enter, Math.min(a, b));
      exit = Math.min(exit, Math.max(a, b));
      if (enter > exit) break;
    }
    if (enter <= exit) first = enter;
  }
  return first === Infinity ? 1 : Math.max(0, first - STOP_SHORT_M / Math.hypot(dx, dy, dz));
}

/** Drive the display camera only; the rendered car and mounted RGB stay put. */
export function createPursuitCamera() {
  const pivot = new Vector3(), ideal = new Vector3(), target = new Vector3();
  const eye = new Vector3(), proposal = new Vector3(), lastClearPivot = new Vector3();
  const aim = new Vector3(), forwardAim = new Vector3();
  const cabin = new Vector3(), rearCheck = new Vector3(), lifted = new Vector3();
  const reducedMotion = globalThis.matchMedia?.("(prefers-reduced-motion: reduce)");
  let initialized = false, packMode = false, room = 0, stretch = 0, avenue = 0, bearing = 0, reviewMix = 0;
  let lastHeading = 0, turnRate = 0, yawLead = 0, chasingFovActive = false, baseFov = 62, lastFov = 62;
  let lastStreetWidth = 0, smoothedSpeed = 0, smoothedY = 0;
  let followMix = 0, chasingMix = 0, cityChaseMix = 0, recoveryMix = 0;
  let smoothedVisibility = 1, aimScale = 1, smoothedLead = 0, smoothedSideLead = 0;
  let prevRawSpeed = 0, dampedAccel = 0, accelLagM = 0, lateralSwingM = 0;
  let horizonPitchM = 0, lateralLeadM = 0;
  let rollRad = 0, shakePhase = 0, impactShake = 0, shakeAmpM = 0, speedNorm = 0;
  let nitroMix = 0, nitroIgnitionKick = 0, prevNitroOn = false, nitroFovBoostDeg = 0;
  let impactSettleM = 0, impactSettleVel = 0;
  let avoidedTrailing = false, lastCamera = null;

  function update(camera, {
    position, heading, speedMps, streetWidthM, staticIndex, deltaS, snap,
    pack = false, packLab = false, cityChase = false, impactReview = false,
    trailingVehicles = null, terrainElevationAt = null,
    cameraStyle = "auto", showChasePack = false, showRecovery = false,
    cinematicMotion = false, accelMps2, slipRad = 0, surfaceRoughness = 0.2, impactPulse = 0,
    nitroActive = false, nitroIntensity = 0,
  }) {
    lastCamera = camera;
    avoidedTrailing = false;
    const jumped = initialized && Math.hypot(position.x - lastClearPivot.x, position.z - lastClearPivot.z) > 28;
    const reset = snap || !initialized || pack !== packMode || jumped;
    packMode = pack;
    const isFollow = !pack && cameraStyle === "follow";
    const isChasing = !pack && cameraStyle === "chasing";
    const isCityChase = !pack && !isFollow && !isChasing && Boolean(cityChase);
    const dt = MathUtils.clamp(deltaS || 0, 0, 0.1);
    const styleEase = reset ? 1 : 1 - Math.exp(-5.4 * dt);
    followMix = MathUtils.lerp(followMix, isFollow ? 1 : 0, styleEase);
    chasingMix = MathUtils.lerp(chasingMix, isChasing ? 1 : 0, styleEase);
    cityChaseMix = MathUtils.lerp(cityChaseMix, isCityChase ? 1 : 0, styleEase);
    recoveryMix = MathUtils.lerp(recoveryMix, showRecovery && !pack ? 1 : 0, styleEase);
    const autoMix = Math.max(0, 1 - followMix - chasingMix - cityChaseMix);
    const reviewTarget = impactReview && !reducedMotion?.matches ? 1 : 0;
    reviewMix = reset ? reviewTarget : MathUtils.damp(reviewMix, reviewTarget, 8, dt);
    if (Math.abs(reviewMix - reviewTarget) < 0.001) reviewMix = reviewTarget;
    const frameEase = reset ? 1 : 1 - Math.exp(-(pack ? 3.2 : 7) * dt);
    const width = streetWidthM > 0 ? (lastStreetWidth = streetWidthM) : (reset ? 0 : lastStreetWidth);
    const rawSpeed = Number.isFinite(speedMps) ? Math.abs(speedMps) : 0;
    smoothedSpeed = reset ? rawSpeed : MathUtils.damp(smoothedSpeed, rawSpeed, 9, dt);
    smoothedY = reset ? position.y : MathUtils.damp(smoothedY, position.y, 14, dt);
    const open = MathUtils.smoothstep(width, 5, 12.5);
    const wide = MathUtils.smoothstep(width, 8.6, 12.5);
    const pace = MathUtils.smoothstep(smoothedSpeed, 2.4, 11.5);
    room = MathUtils.lerp(room, open, frameEase);
    avenue = MathUtils.lerp(avenue, wide, frameEase);
    stretch = MathUtils.lerp(stretch, MathUtils.lerp(0.6 * wide, open, pace), frameEase);
    const headingStep = reset ? 0 : Math.atan2(Math.sin(heading - lastHeading), Math.cos(heading - lastHeading));
    lastHeading = heading;
    const rawTurnRate = dt > 1e-5 ? MathUtils.clamp(headingStep / dt, -2.5, 2.5) : 0;
    turnRate = reset ? 0 : MathUtils.damp(turnRate, rawTurnRate, 11, dt);
    yawLead = reset ? 0 : MathUtils.damp(yawLead, turnRate * (0.10 + 0.08 * pace) * chasingMix, 6, dt);
    const turn = heading - bearing;
    bearing = reset ? heading : bearing + Math.atan2(Math.sin(turn), Math.cos(turn)) * frameEase;
    const camYaw = bearing + yawLead * 0.35 * chasingMix;
    const sin = Math.sin(camYaw), cos = Math.cos(camYaw);
    speedNorm = MathUtils.clamp(smoothedSpeed / 19, 0, 1);
    const cinematicActive = Boolean(cinematicMotion) && !pack;
    const reduceMotion = Boolean(reducedMotion?.matches);
    if (Number.isFinite(accelMps2)) {
      dampedAccel = MathUtils.clamp(accelMps2, -12, 10);
    } else {
      const fdAccel = !reset && dt > 1e-5
        ? MathUtils.clamp((rawSpeed - prevRawSpeed) / dt, -12, 10)
        : 0;
      dampedAccel = reset ? 0 : MathUtils.damp(dampedAccel, fdAccel, 7, dt);
    }
    prevRawSpeed = rawSpeed;

    const rawNitro = MathUtils.clamp(
      Number.isFinite(nitroIntensity) && nitroIntensity > 0
        ? nitroIntensity
        : (nitroActive ? 1 : 0),
      0,
      1,
    );
    const nitroOn = rawNitro > 0.05;
    if (reset) {
      nitroMix = rawNitro;
      nitroIgnitionKick = 0;
    } else {
      if (nitroOn && !prevNitroOn) {
        nitroIgnitionKick = 1.0;
      }
      const nitroRate = rawNitro > nitroMix ? 11.5 : 7.5;
      nitroMix = MathUtils.lerp(nitroMix, rawNitro, 1 - Math.exp(-nitroRate * dt));
      nitroIgnitionKick *= Math.exp(-6.5 * dt);
      if (nitroIgnitionKick < 1e-4) nitroIgnitionKick = 0;
      if (nitroMix < 1e-4 && rawNitro === 0) nitroMix = 0;
    }
    prevNitroOn = nitroOn;

    if (cinematicActive) {
      const nitroPullback = reduceMotion ? 0 : (0.36 * nitroMix + 0.14 * nitroIgnitionKick);
      const targetAccelLag = reduceMotion
        ? 0
        : (MathUtils.clamp(dampedAccel * 0.128, -0.86, 1.08) + nitroPullback) * (1 - reviewMix);
      accelLagM = reset ? targetAccelLag : MathUtils.damp(accelLagM, targetAccelLag, 7.6, dt);

      const slipClamped = MathUtils.clamp(Number.isFinite(slipRad) ? slipRad : 0, -0.65, 0.65);
      const swingRoom = MathUtils.smoothstep(width, 5.2, 12.5);
      const targetLateralSwing = reduceMotion
        ? 0
        : MathUtils.clamp(turnRate * (0.25 + 0.36 * speedNorm) - slipClamped * 0.80, -1.15, 1.15) * swingRoom * (1 - reviewMix);
      lateralSwingM = swingRoom === 0
        ? 0
        : (reset ? targetLateralSwing : MathUtils.damp(lateralSwingM, targetLateralSwing, 7.2, dt));

      const targetLateralLead = reduceMotion || swingRoom === 0
        ? 0
        : MathUtils.clamp(turnRate * (0.48 + 0.72 * speedNorm) - slipClamped * 1.05, -1.85, 1.85) * swingRoom * (1 - reviewMix);
      lateralLeadM = swingRoom === 0
        ? 0
        : (reset ? targetLateralLead : MathUtils.damp(lateralLeadM, targetLateralLead, 6.2, dt));

      // Subtle #DRIVE road-movie horizon pitch: opens vanishing-point sky/avenue at speed & G-surge while 0 at rest
      const movePitchGate = MathUtils.smoothstep(smoothedSpeed, 1.8, 15.5);
      const gPitchDelta = 0.055 * MathUtils.clamp(dampedAccel / 6.5, 0, 1)
        - 0.068 * MathUtils.clamp(-dampedAccel / 8.0, 0, 1)
        + 0.045 * nitroMix;
      const targetHorizonPitch = reduceMotion
        ? 0
        : ((0.06 + 0.14 * open) * movePitchGate + gPitchDelta * movePitchGate) * (1 - reviewMix);
      horizonPitchM = reset ? targetHorizonPitch : MathUtils.damp(horizonPitchM, targetHorizonPitch, 6.6, dt);

      const targetRoll = reduceMotion
        ? 0
        : MathUtils.clamp(-(turnRate * smoothedSpeed * 0.0032 + slipClamped * 0.062), -0.038, 0.038) * (1 - reviewMix);
      rollRad = reset ? targetRoll : MathUtils.damp(rollRad, targetRoll, 8.2, dt);

      shakePhase += dt * (14 + 18 * speedNorm);
      if (shakePhase > 1e6) shakePhase -= 1e6;
      const pulseClamped = Number.isFinite(impactPulse) ? MathUtils.clamp(impactPulse, 0, 1) : 0;
      const peakImpact = Math.max(reset ? 0 : impactShake, pulseClamped);
      impactShake = dt > 0 && !reset ? MathUtils.damp(peakImpact, 0, 10.5, dt) : peakImpact;
      const roughnessFactor = MathUtils.clamp(
        Number.isFinite(surfaceRoughness) ? surfaceRoughness : 0.2, 0.08, 1.0,
      );
      shakeAmpM = reduceMotion
        ? 0
        : (0.0032 + 0.0155 * roughnessFactor) * MathUtils.smoothstep(smoothedSpeed, 2.5, 16.5) + 0.058 * impactShake;

      // Composed Panavision car-mount impact settle (heavily damped aim rebound without wall penetration)
      if (reset || reduceMotion) {
        impactSettleM = 0;
        impactSettleVel = 0;
      } else {
        if (pulseClamped > 0.2) {
          impactSettleVel = Math.min(impactSettleVel, -pulseClamped * 1.15);
        }
        if (dt > 0) {
          const settleAcc = -280 * impactSettleM - 26.0 * impactSettleVel;
          impactSettleVel += settleAcc * dt;
          impactSettleM = MathUtils.clamp(impactSettleM + impactSettleVel * dt, -0.085, 0.055);
          if (Math.abs(impactSettleM) < 1e-4 && Math.abs(impactSettleVel) < 1e-3) {
            impactSettleM = 0;
            impactSettleVel = 0;
          }
        }
      }
    } else {
      accelLagM = 0;
      lateralSwingM = 0;
      lateralLeadM = 0;
      horizonPitchM = 0;
      rollRad = 0;
      impactShake = 0;
      shakeAmpM = 0;
      impactSettleM = 0;
      impactSettleVel = 0;
    }

    const followBack = 8.4 + 2.4 * stretch;
    const chasingBack = 12.2 + 6.8 * stretch + avenue * (0.8 + 2.8 * stretch);
    const cityChaseBack = 11.8 + 6.4 * stretch + avenue * (0.6 + 3.2 * stretch);
    const autoBack = 9.2 + 7.55 * stretch + avenue * (0.6 + 4 * stretch);
    let back = pack ? 13.5 + 2.1 * stretch
      : followBack * followMix + chasingBack * chasingMix + cityChaseBack * cityChaseMix + autoBack * autoMix;
    const chasingShoulder = room * (0.35 + 1.4 * stretch);
    const autoShoulder = room * (0.25 + 1.97 * stretch) - 0.4 * avenue * stretch;
    let shoulder = pack ? 1.4 + 1.25 * room
      : chasingShoulder * chasingMix + autoShoulder * (cityChaseMix + autoMix);
    const aspect = camera.aspect || 1.25;
    const packFrame = showChasePack ? chasingMix * (1 - reviewMix) : 0;
    const labFraming = pack && packLab;
    const narrowScreen = pack ? MathUtils.clamp((labFraming ? 1.57 : 1.25) / aspect, 1, 1.27) : 1;
    const followRise = 3.25 + 0.85 * stretch;
    const chasingRise = 5.8 + 2.4 * stretch;
    const cityChaseRise = 6.2 + 2.3 * stretch;
    const autoRise = 3.8 + 1.9 * stretch;
    let rise = pack ? (31 + 1.8 * stretch) * narrowScreen
      : followRise * followMix + chasingRise * chasingMix + cityChaseRise * cityChaseMix + autoRise * autoMix;
    const recoveryFrame = recoveryMix * followMix * (1 - reviewMix);
    back += 2.5 * packFrame + 1.65 * recoveryFrame;
    rise += (8.7 + 4 * MathUtils.clamp(1.25 - aspect, 0, .8)) * packFrame + 1.35 * recoveryFrame;
    // The full junction needs room below the nav and left of the drill card.
    if (labFraming) rise += 10.5 * narrowScreen;
    if (reviewMix) {
      // Front quarter, looking across the bumper rather than down through the roof.
      const reviewHeightScale = MathUtils.clamp(1.1 / (camera.aspect || 1.1), 1, 1.6);
      back = MathUtils.lerp(back, -2.6, reviewMix);
      shoulder = MathUtils.lerp(shoulder, 5.6, reviewMix);
      rise = MathUtils.lerp(rise, 7.8 * reviewHeightScale, reviewMix);
    }
    if (cinematicActive) {
      back += accelLagM;
      shoulder += lateralSwingM * (0.55 * followMix + 0.85 * (chasingMix + cityChaseMix + autoMix));
    }
    pivot.set(position.x, smoothedY + TETHER_HEIGHT_M, position.z);
    ideal.set(position.x - back * sin + shoulder * cos, smoothedY + rise,
      position.z - back * cos - shoulder * sin);

    const boomReach = reviewMix ? Math.hypot(back, shoulder) : Math.abs(back) + Math.abs(shoulder);
    const reach = reset ? boomReach : Math.max(boomReach,
      Math.hypot(eye.x - pivot.x, eye.z - pivot.z),
      Math.hypot(lastClearPivot.x - pivot.x, lastClearPivot.z - pivot.z));
    const sites = staticIndex?.near(pivot, reach + CITY_FOOTPRINT_MARGIN_M) ?? [];
    if (trailingVehicles && !impactReview) {
      const blockers = [];
      for (const body of trailingVehicles) {
        if (!body || body.id === "player" || !(body.width > 0 && body.length > 0)) continue;
        const dx = body.x - position.x, dz = body.z - position.z;
        const distSq = dx * dx + dz * dz;
        const kindKey = body.kind === "parked-vehicle" ? body.vehicleKind : body.kind;
        const effectiveHeight = Number.isFinite(body.height) && body.height > 0
          ? body.height
          : (TRAILING_CLASS_HEIGHT_M[kindKey] ?? 1.47);
        if (effectiveHeight >= 1.7 && dx * sin + dz * cos < 0 && distSq > 0.25 && distSq < 18 ** 2) {
          const baseY = body.y ?? (0.12 + (typeof terrainElevationAt === "function" ? terrainElevationAt(body.x, body.z) : 0));
          const behindM = -(dx * sin + dz * cos);
          const rearBumperGapM = Math.max(0, behindM - body.length * 0.5 - 2.1);
          blockers.push({
            x: body.x,
            z: body.z,
            y: baseY,
            width: body.width,
            length: body.length,
            heading: body.heading ?? 0,
            height: effectiveHeight,
            kind: body.kind,
            distM: Math.sqrt(distSq),
            rearBumperGapM,
          });
        }
      }
      if (blockers.length) {
        cabin.set(position.x, smoothedY + 1.26, position.z);
        rearCheck.set(position.x - 1.85 * sin, smoothedY + 0.62, position.z - 1.85 * cos);
        const ordinary = sweepFraction(pivot, ideal, sites);
        proposal.lerpVectors(pivot, ideal, ordinary);
        let closeBlockerTopY = -Infinity;
        for (const b of blockers) {
          if (
            b.height >= 1.75 &&
            (b.distM < 9.5 || b.rearBumperGapM < 9.5) &&
            (sweepFraction(cabin, proposal, [b]) < 1 || sweepFraction(rearCheck, proposal, [b]) < 1)
          ) {
            closeBlockerTopY = Math.max(closeBlockerTopY, b.y + b.height);
          }
        }
        if (sweepFraction(cabin, proposal, blockers) < 1 || Number.isFinite(closeBlockerTopY)) {
          let cleared = false;
          if (followMix > 0.5 && Number.isFinite(closeBlockerTopY)) {
            const closeFollowY = Math.max(ideal.y + 0.65, closeBlockerTopY + 1.45);
            for (const shorten of [0.48, 0.42, 0.56]) {
              lifted.set(
                position.x - back * shorten * sin + shoulder * cos,
                closeFollowY,
                position.z - back * shorten * cos - shoulder * sin,
              );
              if (sweepFraction(pivot, lifted, sites) !== 1 || sweepFraction(cabin, lifted, blockers) !== 1) continue;
              ideal.copy(lifted);
              avoidedTrailing = true;
              cleared = true;
              break;
            }
          }
          if (!cleared) {
            for (const [shorten, lift] of [[.64, 3.2], [.49, 4], [.36, 4.7]]) {
              const targetY = Number.isFinite(closeBlockerTopY)
                ? Math.max(ideal.y + lift, closeBlockerTopY + 1.45)
                : ideal.y + lift;
              lifted.set(position.x - back * shorten * sin + shoulder * cos,
                targetY, position.z - back * shorten * cos - shoulder * sin);
              if (sweepFraction(pivot, lifted, sites) !== 1 || sweepFraction(cabin, lifted, blockers) !== 1) continue;
              ideal.copy(lifted);
              avoidedTrailing = true;
              cleared = true;
              break;
            }
          }
          if (!cleared) {
            let blockerTopY = closeBlockerTopY;
            for (const b of blockers) {
              if (b.height >= 1.75 && b.distM >= 1.5 && b.distM <= 12.5 && sweepFraction(cabin, proposal, [b]) < 1) {
                blockerTopY = Math.max(blockerTopY, b.y + b.height);
              }
            }
            if (Number.isFinite(blockerTopY)) {
              const overTopY = Math.max(ideal.y, blockerTopY + 1.45);
              for (const shorten of [0.45, 0.38, 0.52]) {
                lifted.set(
                  position.x - back * shorten * sin + shoulder * cos,
                  overTopY,
                  position.z - back * shorten * cos - shoulder * sin,
                );
                if (sweepFraction(pivot, lifted, sites) === 1) {
                  ideal.copy(lifted);
                  avoidedTrailing = true;
                  break;
                }
              }
              if (!avoidedTrailing) {
                ideal.set(
                  position.x - back * 0.45 * sin + shoulder * cos,
                  overTopY,
                  position.z - back * 0.45 * cos - shoulder * sin,
                );
                avoidedTrailing = true;
              }
            }
          }
        }
      }
    }
    let tether = sweepFraction(pivot, ideal, sites);
    if ((pack || reviewMix || packFrame > .5) && tether < 1) {
      // Shorten the boom horizontally before dropping into the street.
      // This keeps the SUV's surroundings in frame beside tall walls.
      proposal.set(pivot.x, ideal.y, pivot.z);
      if (sweepFraction(pivot, proposal, sites) === 1) {
        let clear = 0, blocked = 1;
        for (let i = 0; i < 5; i++) {
          const middle = (clear + blocked) / 2;
          proposal.x = MathUtils.lerp(pivot.x, ideal.x, middle);
          proposal.z = MathUtils.lerp(pivot.z, ideal.z, middle);
          if (sweepFraction(pivot, proposal, sites) === 1) clear = middle;
          else blocked = middle;
        }
        ideal.x = MathUtils.lerp(pivot.x, ideal.x, clear);
        ideal.z = MathUtils.lerp(pivot.z, ideal.z, clear);
        tether = 1;
      }
    }
    target.lerpVectors(pivot, ideal, tether);
    if (reset) {
      eye.copy(target);
      initialized = true;
    } else {
      const followEase = 1 - Math.exp(-(pack ? 7.5 : 11) * dt);
      proposal.copy(eye).lerp(target, followEase);
      const travel = sweepFraction(eye, proposal, sites);
      if (travel === 1 && sweepFraction(pivot, proposal, sites) === 1) {
        eye.copy(proposal);
      } else {
        // Go back along the visible side of the corner first. Re-clamping
        // the new pose from the car alone could cut straight through the wall.
        const retract = sweepFraction(eye, pivot, sites) === 1 ? pivot : lastClearPivot;
        const retractEase = reviewMix
          ? Math.min(followEase, 26 * dt / Math.max(0.01, eye.distanceTo(retract))) : 1 - Math.exp(-19 * dt);
        proposal.copy(eye).lerp(retract, retractEase);
        const retreat = sweepFraction(eye, proposal, sites);
        if (retreat > 0) eye.lerp(proposal, retreat);
        else if (travel > 0) eye.lerp(target, followEase * travel);
      }
    }
    if (reset || sweepFraction(pivot, eye, sites) === 1) lastClearPivot.copy(pivot);

    if (cinematicActive && camera.isPerspectiveCamera) {
      if (!chasingFovActive) {
        baseFov = camera.fov || 62;
        chasingFovActive = true;
      }
      const fovCurve = MathUtils.smoothstep(smoothedSpeed, 0.8, 18.5);
      const followGain = -1.8 + 6.5 * fovCurve;
      const pursuitGain = -1.4 + 7.5 * fovCurve;
      const styleGain = MathUtils.lerp(pursuitGain, followGain, followMix);
      const gForceDelta = 1.32 * MathUtils.clamp(dampedAccel / 6.5, 0, 1)
        - 1.62 * MathUtils.clamp(-dampedAccel / 8.0, 0, 1);
      nitroFovBoostDeg = (2.8 * nitroMix + 0.85 * nitroIgnitionKick) * (reduceMotion ? 0.3 : 1) * (1 - reviewMix);
      const impactFovDip = impactSettleM * 3.2 * (1 - reviewMix);
      const dynamicDelta = (styleGain + gForceDelta + impactFovDip) * (reduceMotion ? 0.3 : 1) * (1 - reviewMix)
        + nitroFovBoostDeg;
      const targetFov = baseFov + dynamicDelta + 8 * packFrame;
      const fovEase = reset ? 1 : 1 - Math.exp(-7.0 * dt);
      const nextFov = MathUtils.lerp(camera.fov, targetFov, fovEase);
      if (Math.abs(camera.fov - nextFov) > 1e-4) {
        camera.fov = nextFov;
        camera.updateProjectionMatrix();
      }
    } else if (isChasing && camera.isPerspectiveCamera) {
      if (!chasingFovActive) {
        baseFov = camera.fov || 62;
        chasingFovActive = true;
      }
      const fovPace = MathUtils.smoothstep(smoothedSpeed, 1.5, 12.0);
      nitroFovBoostDeg = (2.5 * nitroMix + 0.75 * nitroIgnitionKick) * (reduceMotion ? 0.3 : 1);
      const targetFov = 62 + 6 * fovPace + nitroFovBoostDeg;
      const fovEase = reset ? 1 : 1 - Math.exp(-6.5 * dt);
      const nextFov = MathUtils.lerp(camera.fov, targetFov, fovEase);
      if (Math.abs(camera.fov - nextFov) > 1e-4) {
        camera.fov = nextFov;
        camera.updateProjectionMatrix();
      }
    } else if (chasingFovActive && camera.isPerspectiveCamera) {
      nitroFovBoostDeg = 0;
      const nextFov = reset ? baseFov : MathUtils.damp(camera.fov, baseFov, 8, dt);
      if (Math.abs(nextFov - baseFov) < 0.01) {
        camera.fov = baseFov;
        camera.updateProjectionMatrix();
        chasingFovActive = false;
      } else if (Math.abs(camera.fov - nextFov) > 1e-4) {
        camera.fov = nextFov;
        camera.updateProjectionMatrix();
      }
    } else {
      nitroFovBoostDeg = 0;
    }
    lastFov = camera.fov || 62;

    // Keep the avenue foreground in the composition, but not when the
    // physical eye is still retracted near the car after a corner.
    const eyeBack = (position.x - eye.x) * sin + (position.z - eye.z) * cos;
    const foreground = avenue * (0.7 + 5.25 * stretch) * MathUtils.smoothstep(eyeBack, 5, back * 0.9);
    const followWideLead = avoidedTrailing ? 0.8 : FOLLOW_BUMPER_OFFSET_M + 4.8;
    const chasingWideLead = MathUtils.lerp(3.6 - 3.8 * stretch - foreground * 0.65, 1.8, packFrame);
    const autoWideLead = 4.1 - 4.65 * stretch - foreground;
    const wideLead = pack ? (labFraming ? 0.4 : -3.4 + 0.9 * pace)
      : followWideLead * followMix + chasingWideLead * chasingMix + autoWideLead * (cityChaseMix + autoMix);
    const rawVisibility = MathUtils.smoothstep(tether, 0.15, 0.8);
    smoothedVisibility = reset ? rawVisibility : MathUtils.damp(smoothedVisibility, rawVisibility, 9, dt);
    const desiredLead = (MathUtils.lerp(wideLead, 1.25, reviewMix) - 2.6 * recoveryFrame) * smoothedVisibility;
    const cinematicApexLead = cinematicActive
      ? lateralLeadM * (0.90 * followMix + 1.15 * (chasingMix + cityChaseMix + autoMix)) * smoothedVisibility
      : 0;
    const desiredSideLead = labFraming ? -3.2 * (1 - reviewMix) * smoothedVisibility
      : yawLead * 4.0 * chasingMix * (1 - reviewMix) * smoothedVisibility + cinematicApexLead;
    smoothedLead = reset ? desiredLead : MathUtils.damp(smoothedLead, desiredLead, 9, dt);
    smoothedSideLead = reset ? desiredSideLead : MathUtils.damp(smoothedSideLead, desiredSideLead, 9, dt);
    aim.set(
      position.x,
      smoothedY + MathUtils.lerp(1.12, 0.65, reviewMix) + (cinematicActive ? horizonPitchM * smoothedVisibility : 0),
      position.z,
    );
    forwardAim.set(
      aim.x + smoothedLead * sin + smoothedSideLead * cos,
      aim.y,
      aim.z + smoothedLead * cos - smoothedSideLead * sin,
    );
    let targetAimScale = 1;
    if ((smoothedLead || smoothedSideLead) && sweepFraction(eye, forwardAim, sites) !== 1) {
      // Bring the aim toward the car if the preferred look point is blocked.
      let low = 0, high = 1;
      for (let i = 0; i < 4; i++) {
        const middle = (low + high) / 2;
        proposal.lerpVectors(aim, forwardAim, middle);
        if (sweepFraction(eye, proposal, sites) === 1) low = middle;
        else high = middle;
      }
      targetAimScale = low;
    }
    aimScale = reset
      ? targetAimScale
      : targetAimScale < aimScale
        ? targetAimScale
        : MathUtils.damp(aimScale, targetAimScale, 7.5, dt);
    if (aimScale < 1) {
      forwardAim.lerp(aim, 1 - aimScale);
    }
    if (shakeAmpM > 0 || impactSettleM !== 0) {
      const shakeLat = Math.cos(shakePhase * 1.13) * shakeAmpM * 0.65;
      forwardAim.x += shakeLat * cos;
      forwardAim.y += Math.sin(shakePhase * 1.7) * shakeAmpM + impactSettleM;
      forwardAim.z -= shakeLat * sin;
    }
    if (cinematicActive && !reduceMotion && Math.abs(rollRad) > 1e-5) {
      camera.up.set(Math.sin(rollRad) * cos, Math.cos(rollRad), -Math.sin(rollRad) * sin).normalize();
    } else {
      camera.up.set(0, 1, 0);
    }
    camera.position.copy(eye);
    camera.lookAt(forwardAim);
  }

  function diagnostics() {
    return {
      fov: lastFov,
      eyeY: lastCamera ? lastCamera.position.y : eye.y,
      trailingVehicleAvoided: Boolean(avoidedTrailing),
      rollRad,
      accelLagM,
      lateralSwingM,
      horizonPitchM,
      shakeAmpM,
      speedNorm,
      turnNorm: MathUtils.clamp(turnRate / 1.8, -1, 1),
      nitroFovBoostDeg,
      impactSettleM,
    };
  }

  return { update, diagnostics };
}
