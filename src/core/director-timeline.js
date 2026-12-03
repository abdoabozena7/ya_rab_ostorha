import { STEP, clamp } from "./config.js";
import { angleDelta } from "./geometry.js";
import { measurePlayerClearance } from "./safe-space.js";
import { SpatialIndex } from "./spatial-index.js";

const ACTOR_FLOATS = 7; // x, y, z, heading, speed, steer, wheelSpin
const SPEED_MIN = -2;
const SPEED_MAX = 2;

function lerp(a, b, t) {
  return a + (b - a) * t;
}

function lerpAngle(a, b, t) {
  return a + angleDelta(b, a) * t;
}

function clonePlayerVehicle(vehicle) {
  if (!vehicle) return null;
  return {
    wheelSpinRad: vehicle.wheelSpinRad ?? 0,
    wheelAngles: vehicle.wheelAngles ? { ...vehicle.wheelAngles } : { frontLeft: 0, frontRight: 0 },
    suspension: vehicle.suspension
      ? {
          pitchRad: vehicle.suspension.pitchRad ?? 0,
          rollRad: vehicle.suspension.rollRad ?? 0,
          heaveM: vehicle.suspension.heaveM ?? 0,
          wheelOffsetsM: vehicle.suspension.wheelOffsetsM ? { ...vehicle.suspension.wheelOffsetsM } : null,
          ...(vehicle.suspension.terrainOffsetsM
            ? { terrainOffsetsM: { ...vehicle.suspension.terrainOffsetsM } }
            : {}),
        }
      : null,
    controls: vehicle.controls ? { ...vehicle.controls } : null,
    damage: vehicle.damage
      ? {
          total: vehicle.damage.total ?? 0,
          impactCount: vehicle.damage.impactCount ?? 0,
          front: vehicle.damage.front ?? 0,
          rear: vehicle.damage.rear ?? 0,
          left: vehicle.damage.left ?? 0,
          right: vehicle.damage.right ?? 0,
        }
      : null,
  };
}

export class DirectorTimeline {
  constructor({ maxFrames = 3600 } = {}) {
    this.maxFrames = Math.max(60, Math.floor(maxFrames));
    this.mode = "live";
    this.speed = 1;
    this.playing = true;
    this.cursor = 0;
    this._frames = [];
    this._events = [];
    this._trackedWorld = null;
    this._savedLive = null;
    this._lastImpactCount = 0;
    this._lastEventTick = -999;
    this._lastEventKind = null;
  }

  get frameCount() {
    return this._frames.length;
  }

  reset() {
    this.mode = "live";
    this.speed = 1;
    this.playing = true;
    this.cursor = 0;
    this._frames.length = 0;
    this._events.length = 0;
    this._trackedWorld = null;
    this._savedLive = null;
    this._lastImpactCount = 0;
    this._lastEventTick = -999;
    this._lastEventKind = null;
  }

  record(world) {
    if (!world?.player) return null;
    if (this._trackedWorld !== world) {
      this.reset();
      this._trackedWorld = world;
    } else if (
      this.mode === "live" &&
      this._frames.length > 0 &&
      world.tick < this._frames[this._frames.length - 1].tick
    ) {
      this._frames.length = 0;
      this._events.length = 0;
      this._lastImpactCount = 0;
      this._lastEventTick = -999;
    }
    if (this.mode === "review") return this._frames[this._frames.length - 1] ?? null;
    if (this._frames.length > 0 && this._frames[this._frames.length - 1].tick === world.tick) {
      this.cursor = this._frames.length - 1;
      return this._frames[this._frames.length - 1];
    }

    const p = world.player;
    const actors = world.actors ?? [];
    let nonPlayerCount = 0;
    for (let i = 0; i < actors.length; i++) {
      if (actors[i] !== p) nonPlayerCount++;
    }
    const actorIds = new Array(nonPlayerCount);
    const actorMeta = new Array(nonPlayerCount);
    const actorBuf = new Float32Array(nonPlayerCount * ACTOR_FLOATS);
    let writeIdx = 0;
    for (let i = 0; i < actors.length; i++) {
      const a = actors[i];
      if (a === p) continue;
      actorIds[writeIdx] = a.id;
      actorMeta[writeIdx] = {
        reason: a.reason ?? "driving",
        blockedBy: a.blockedBy ?? null,
        crossing: Boolean(a.crossing),
        motionMode: a.motionMode ?? undefined,
      };
      const base = writeIdx * ACTOR_FLOATS;
      actorBuf[base] = a.x;
      actorBuf[base + 1] = a.y ?? 0;
      actorBuf[base + 2] = a.z;
      actorBuf[base + 3] = a.heading ?? 0;
      actorBuf[base + 4] = a.speed ?? 0;
      actorBuf[base + 5] = a.steer ?? 0;
      actorBuf[base + 6] = a.wheelSpin ?? a.distance ?? 0;
      writeIdx++;
    }

    const clearance = measurePlayerClearance(world);
    const impactCount = p.vehicle?.damage?.impactCount ?? 0;
    let eventKind = null;
    if (impactCount > this._lastImpactCount) {
      eventKind = "impact";
    } else if (p.reason === "pedestrian-aeb" || p.reason === "emergency-brake") {
      eventKind = "brake";
    } else if (clearance.status === "close") {
      eventKind = "close-space";
    } else if (p.reason === "evasive-shift" || p.reason === "accident-bypass") {
      eventKind = "dodge";
    }
    this._lastImpactCount = impactCount;

    if (eventKind && (eventKind !== this._lastEventKind || world.tick - this._lastEventTick >= 45)) {
      this._events.push({
        tick: world.tick,
        timeS: Number((world.tick * STEP).toFixed(2)),
        kind: eventKind,
        minClearanceM: clearance.minClearanceM,
      });
      this._lastEventTick = world.tick;
      this._lastEventKind = eventKind;
    } else if (!eventKind) {
      this._lastEventKind = null;
    }

    const frame = {
      tick: world.tick,
      timeS: world.tick * STEP,
      mode: world.mode,
      player: {
        x: p.x,
        y: p.y ?? 0,
        z: p.z,
        heading: p.heading ?? 0,
        speed: p.speed ?? 0,
        signedSpeed: p.signedSpeed ?? p.speed ?? 0,
        steer: p.steer ?? 0,
        distance: p.distance ?? 0,
        reason: p.reason ?? "ready",
        blockedBy: p.blockedBy ?? null,
        curbSupportId: p.curbSupportId ?? null,
        vehicleModel: p.vehicleModel,
        nitroCharge: p.nitroCharge ?? 1,
        nitroActive: Boolean(p.nitroActive),
        nitroIntensity: p.nitroIntensity ?? 0,
        nitroSuppressedByPedestrian: Boolean(p.nitroSuppressedByPedestrian),
        chaseSlipRad: p.chaseSlipRad ?? 0,
        arcadeSlip: p.arcadeSlip ?? 0,
        ground: p.ground ? { ...p.ground } : null,
        vehicle: clonePlayerVehicle(p.vehicle),
      },
      actorIds,
      actorMeta,
      actorBuf,
      clearance,
    };

    this._frames.push(frame);
    if (this._frames.length > this.maxFrames) {
      this._frames.shift();
      const oldestTick = this._frames[0]?.tick ?? 0;
      while (this._events.length > 0 && this._events[0].tick < oldestTick) {
        this._events.shift();
      }
    }
    this.cursor = this._frames.length - 1;
    return frame;
  }

  _captureLiveBaseline(world) {
    if (!world || this._savedLive) return;
    const actorStates = new Map();
    for (let i = 0; i < world.actors.length; i++) {
      const a = world.actors[i];
      actorStates.set(a, {
        hasY: Object.hasOwn(a, "y"),
        y: a.y,
        x: a.x,
        z: a.z,
        heading: a.heading,
        speed: a.speed,
        hasSignedSpeed: Object.hasOwn(a, "signedSpeed"),
        signedSpeed: a.signedSpeed,
        hasSteer: Object.hasOwn(a, "steer"),
        steer: a.steer,
        distance: a.distance,
        reason: a.reason,
        blockedBy: a.blockedBy,
        hasPrevious: Object.hasOwn(a, "previous"),
        previous: a.previous ? structuredClone(a.previous) : a.previous,
        hasGround: Object.hasOwn(a, "ground"),
        ground: a.ground ? { ...a.ground } : a.ground,
        hasVehicle: Object.hasOwn(a, "vehicle"),
        vehicle: a.vehicle ? structuredClone(a.vehicle) : a.vehicle,
        hasHidden: Object.hasOwn(a, "hiddenByTimeline"),
        hiddenByTimeline: a.hiddenByTimeline,
        hasMotionMode: Object.hasOwn(a, "motionMode"),
        motionMode: a.motionMode,
        hasCrossing: Object.hasOwn(a, "crossing"),
        crossing: a.crossing,
        hasNitroCharge: Object.hasOwn(a, "nitroCharge"),
        nitroCharge: a.nitroCharge,
        hasNitroActive: Object.hasOwn(a, "nitroActive"),
        nitroActive: a.nitroActive,
        hasNitroIntensity: Object.hasOwn(a, "nitroIntensity"),
        nitroIntensity: a.nitroIntensity,
      });
    }
    this._savedLive = {
      world,
      tick: world.tick,
      mode: world.mode,
      actorIndex: world.actorIndex,
      actorStates,
    };
  }

  _enterReview(world = this._trackedWorld) {
    if (!this._frames.length && world) this.record(world);
    if (!this._frames.length) return false;
    if (this.mode !== "review") {
      if (world) this._captureLiveBaseline(world);
      this.mode = "review";
      this.cursor = this._frames.length - 1;
    }
    return true;
  }

  setSpeed(rate, world = this._trackedWorld) {
    const clamped = clamp(Number.isFinite(rate) ? rate : 1, SPEED_MIN, SPEED_MAX);
    this.speed = Math.round(clamped * 100) / 100;
    if (this.speed === 0) {
      this._enterReview(world);
      this.playing = false;
      return this.speed;
    }
    if (this.speed < 0) {
      this._enterReview(world);
      if (this.cursor <= 0 && this._frames.length > 1) {
        this.cursor = this._frames.length - 1;
      }
      this.playing = true;
      return this.speed;
    }
    this.playing = true;
    return this.speed;
  }

  reverse(rate = -1, world = this._trackedWorld) {
    const negRate = rate < 0 ? rate : -Math.abs(rate || 1);
    return this.setSpeed(negRate, world);
  }

  pause(world = this._trackedWorld) {
    this._enterReview(world);
    this.playing = false;
  }

  play() {
    if (this.speed === 0) this.speed = 1;
    if (this.mode === "review") {
      if (this.speed > 0 && this.cursor >= this._frames.length - 1 && this._frames.length > 1) {
        this.cursor = 0;
      } else if (this.speed < 0 && this.cursor <= 0 && this._frames.length > 1) {
        this.cursor = this._frames.length - 1;
      }
    }
    this.playing = true;
  }

  togglePlay(world = this._trackedWorld) {
    if (this.mode === "live") {
      this.pause(world);
      return false;
    }
    if (this.playing) {
      this.playing = false;
      return false;
    }
    this.play();
    return true;
  }

  scrubToIndex(index, world = this._trackedWorld) {
    if (!this._enterReview(world)) return 0;
    this.cursor = clamp(Number.isFinite(index) ? index : 0, 0, Math.max(0, this._frames.length - 1));
    if (world) this.applyToWorld(world);
    return this.cursor;
  }

  scrubToFraction(u, world = this._trackedWorld) {
    if (!this._enterReview(world)) return 0;
    const maxIdx = Math.max(0, this._frames.length - 1);
    return this.scrubToIndex(clamp(u, 0, 1) * maxIdx, world);
  }

  scrubToTick(targetTick, world = this._trackedWorld) {
    if (!this._enterReview(world)) return 0;
    const frames = this._frames;
    if (targetTick <= frames[0].tick) return this.scrubToIndex(0, world);
    if (targetTick >= frames[frames.length - 1].tick) return this.scrubToIndex(frames.length - 1, world);
    let lo = 0;
    let hi = frames.length - 1;
    while (lo + 1 < hi) {
      const mid = (lo + hi) >> 1;
      if (frames[mid].tick <= targetTick) lo = mid;
      else hi = mid;
    }
    const span = Math.max(1e-6, frames[hi].tick - frames[lo].tick);
    const frac = clamp((targetTick - frames[lo].tick) / span, 0, 1);
    return this.scrubToIndex(lo + frac, world);
  }

  stepFrames(deltaFrames, world = this._trackedWorld) {
    if (!this._enterReview(world)) return 0;
    this.playing = false;
    const next = clamp(Math.round(this.cursor) + deltaFrames, 0, Math.max(0, this._frames.length - 1));
    this.cursor = next;
    if (world) this.applyToWorld(world);
    return this.cursor;
  }

  goLive(world = this._trackedWorld) {
    const targetWorld = world ?? this._savedLive?.world;
    if (this._savedLive && targetWorld === this._savedLive.world) {
      const saved = this._savedLive;
      targetWorld.tick = saved.tick;
      targetWorld.mode = saved.mode;
      for (const [actor, st] of saved.actorStates.entries()) {
        actor.x = st.x;
        actor.z = st.z;
        if (st.hasY) actor.y = st.y;
        else delete actor.y;
        actor.heading = st.heading;
        actor.speed = st.speed;
        if (st.hasSignedSpeed) actor.signedSpeed = st.signedSpeed;
        else delete actor.signedSpeed;
        if (st.hasSteer) actor.steer = st.steer;
        else delete actor.steer;
        actor.distance = st.distance;
        actor.reason = st.reason;
        actor.blockedBy = st.blockedBy;
        if (st.hasPrevious) actor.previous = st.previous ? structuredClone(st.previous) : st.previous;
        else delete actor.previous;
        if (st.hasGround) actor.ground = st.ground ? { ...st.ground } : st.ground;
        else delete actor.ground;
        if (st.hasVehicle) actor.vehicle = st.vehicle ? structuredClone(st.vehicle) : st.vehicle;
        else delete actor.vehicle;
        if (st.hasHidden) actor.hiddenByTimeline = st.hiddenByTimeline;
        else delete actor.hiddenByTimeline;
        if (st.hasMotionMode) actor.motionMode = st.motionMode;
        else delete actor.motionMode;
        if (st.hasCrossing) actor.crossing = st.crossing;
        else delete actor.crossing;
        if (st.hasNitroCharge) actor.nitroCharge = st.nitroCharge;
        if (st.hasNitroActive) actor.nitroActive = st.nitroActive;
        if (st.hasNitroIntensity) actor.nitroIntensity = st.nitroIntensity;
      }
      targetWorld.actorIndex = saved.actorIndex;
    }
    this._savedLive = null;
    this.mode = "live";
    if (this.speed <= 0) this.speed = 1;
    this.playing = true;
    this.cursor = Math.max(0, this._frames.length - 1);
  }

  applyToWorld(world = this._trackedWorld) {
    if (!world || !this._frames.length || this.mode !== "review") return null;
    this._captureLiveBaseline(world);
    const maxIdx = this._frames.length - 1;
    const clampedCursor = clamp(this.cursor, 0, maxIdx);
    const i0 = Math.floor(clampedCursor);
    const i1 = Math.min(maxIdx, i0 + 1);
    const t = clampedCursor - i0;
    const f0 = this._frames[i0];
    const f1 = this._frames[i1];

    const interpTick = lerp(f0.tick, f1.tick, t);
    world.tick = Math.round(interpTick);

    // Apply interpolated player state
    const p = world.player;
    const p0 = f0.player;
    const p1 = f1.player;
    p.x = lerp(p0.x, p1.x, t);
    p.y = lerp(p0.y, p1.y, t);
    p.z = lerp(p0.z, p1.z, t);
    p.heading = lerpAngle(p0.heading, p1.heading, t);
    p.speed = lerp(p0.speed, p1.speed, t);
    p.signedSpeed = lerp(p0.signedSpeed, p1.signedSpeed, t);
    p.steer = lerp(p0.steer, p1.steer, t);
    p.distance = lerp(p0.distance, p1.distance, t);
    p.reason = t < 0.5 ? p0.reason : p1.reason;
    p.blockedBy = t < 0.5 ? p0.blockedBy : p1.blockedBy;
    p.nitroCharge = lerp(p0.nitroCharge, p1.nitroCharge, t);
    p.nitroActive = t < 0.5 ? p0.nitroActive : p1.nitroActive;
    p.nitroIntensity = lerp(p0.nitroIntensity, p1.nitroIntensity, t);
    p.previous = null;

    if (p0.ground && p1.ground) {
      p.ground = {
        heightM: lerp(p0.ground.heightM ?? 0, p1.ground.heightM ?? 0, t),
        pitchRad: lerp(p0.ground.pitchRad ?? 0, p1.ground.pitchRad ?? 0, t),
        rollRad: lerp(p0.ground.rollRad ?? 0, p1.ground.rollRad ?? 0, t),
        twistM: lerp(p0.ground.twistM ?? 0, p1.ground.twistM ?? 0, t),
      };
    } else if (p0.ground || p1.ground) {
      p.ground = { ...(p0.ground ?? p1.ground) };
    }

    if (p.vehicle && p0.vehicle) {
      const v0 = p0.vehicle;
      const v1 = p1.vehicle ?? v0;
      p.vehicle.wheelSpinRad = lerp(v0.wheelSpinRad ?? 0, v1.wheelSpinRad ?? 0, t);
      if (p.vehicle.wheelAngles && v0.wheelAngles) {
        p.vehicle.wheelAngles.frontLeft = lerp(
          v0.wheelAngles.frontLeft ?? 0,
          v1.wheelAngles?.frontLeft ?? v0.wheelAngles.frontLeft ?? 0,
          t,
        );
        p.vehicle.wheelAngles.frontRight = lerp(
          v0.wheelAngles.frontRight ?? 0,
          v1.wheelAngles?.frontRight ?? v0.wheelAngles.frontRight ?? 0,
          t,
        );
      }
      if (p.vehicle.suspension && v0.suspension) {
        p.vehicle.suspension.pitchRad = lerp(v0.suspension.pitchRad ?? 0, v1.suspension?.pitchRad ?? 0, t);
        p.vehicle.suspension.rollRad = lerp(v0.suspension.rollRad ?? 0, v1.suspension?.rollRad ?? 0, t);
        p.vehicle.suspension.heaveM = lerp(v0.suspension.heaveM ?? 0, v1.suspension?.heaveM ?? 0, t);
      }
    }

    // Build fast lookup maps for f0 and f1 non-player actors
    const idx0ById = new Map();
    for (let k = 0; k < f0.actorIds.length; k++) idx0ById.set(f0.actorIds[k], k);
    const idx1ById = new Map();
    for (let k = 0; k < f1.actorIds.length; k++) idx1ById.set(f1.actorIds[k], k);

    for (let i = 0; i < world.actors.length; i++) {
      const a = world.actors[i];
      if (a === p) continue;
      const k0 = idx0ById.get(a.id);
      const k1 = idx1ById.get(a.id);
      if (k0 === undefined && k1 === undefined) {
        a.hiddenByTimeline = true;
        a.x = 1e6;
        a.z = 1e6;
        a.speed = 0;
        a.previous = null;
        continue;
      }
      a.hiddenByTimeline = false;
      const b0 = (k0 ?? k1) * ACTOR_FLOATS;
      const b1 = (k1 ?? k0) * ACTOR_FLOATS;
      const buf0 = k0 !== undefined ? f0.actorBuf : f1.actorBuf;
      const buf1 = k1 !== undefined ? f1.actorBuf : f0.actorBuf;
      const jump = Math.hypot(buf1[b1] - buf0[b0], buf1[b1 + 2] - buf0[b0 + 2]) > 14;
      const blend = jump ? (t < 0.5 ? 0 : 1) : t;
      a.x = lerp(buf0[b0], buf1[b1], blend);
      if (a.type !== "pedestrian") a.y = lerp(buf0[b0 + 1], buf1[b1 + 1], blend);
      a.z = lerp(buf0[b0 + 2], buf1[b1 + 2], blend);
      a.heading = lerpAngle(buf0[b0 + 3], buf1[b1 + 3], blend);
      a.speed = lerp(buf0[b0 + 4], buf1[b1 + 4], blend);
      if (a.type !== "pedestrian") a.steer = lerp(buf0[b0 + 5], buf1[b1 + 5], blend);
      a.distance = lerp(buf0[b0 + 6], buf1[b1 + 6], blend);
      a.previous = null;
      const meta = (t < 0.5 && k0 !== undefined ? f0.actorMeta[k0] : f1.actorMeta[k1 ?? k0]) ?? null;
      if (meta) {
        a.reason = meta.reason;
        a.blockedBy = meta.blockedBy;
        if (a.type === "pedestrian") {
          a.crossing = meta.crossing;
          if (meta.motionMode !== undefined) a.motionMode = meta.motionMode;
        }
      }
    }

    world.actorIndex = new SpatialIndex(world.actors);
    return f0;
  }

  advance(world, deltaS) {
    if (this.mode !== "review" || !this._frames.length) return this.diagnostics();
    const dt = clamp(Number.isFinite(deltaS) ? deltaS : STEP, 0, 0.25);
    const maxIdx = Math.max(0, this._frames.length - 1);
    if (this.playing && this.speed !== 0 && maxIdx > 0) {
      this.cursor += this.speed * 60 * dt;
      if (this.cursor <= 0) {
        this.cursor = 0;
        this.playing = false;
      } else if (this.cursor >= maxIdx) {
        this.cursor = maxIdx;
        this.playing = false;
      }
    }
    if (world) this.applyToWorld(world);
    return this.diagnostics();
  }

  diagnostics() {
    const len = this._frames.length;
    if (!len) {
      return {
        mode: this.mode,
        playing: this.playing,
        speed: this.speed,
        frameCount: 0,
        cursor: 0,
        fraction: 1,
        tick: 0,
        minTick: 0,
        maxTick: 0,
        offsetSeconds: 0,
        durationSeconds: 0,
        clearance: null,
        events: [],
      };
    }
    const maxIdx = len - 1;
    const clamped = clamp(this.cursor, 0, maxIdx);
    const i0 = Math.floor(clamped);
    const i1 = Math.min(maxIdx, i0 + 1);
    const t = clamped - i0;
    const f0 = this._frames[i0];
    const f1 = this._frames[i1];
    const tick = lerp(f0.tick, f1.tick, t);
    const minTick = this._frames[0].tick;
    const maxTick = this._frames[maxIdx].tick;
    return {
      mode: this.mode,
      playing: this.playing,
      speed: this.speed,
      frameCount: len,
      cursor: Number(clamped.toFixed(3)),
      fraction: maxIdx > 0 ? Number((clamped / maxIdx).toFixed(4)) : 1,
      tick: Number(tick.toFixed(2)),
      minTick,
      maxTick,
      offsetSeconds: Number(((tick - maxTick) * STEP).toFixed(2)),
      durationSeconds: Number(((maxTick - minTick) * STEP).toFixed(2)),
      clearance: t < 0.5 ? f0.clearance : f1.clearance,
      events: this._events.slice(-24),
    };
  }
}
