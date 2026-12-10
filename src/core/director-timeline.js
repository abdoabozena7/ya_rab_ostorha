import { STEP, clamp } from "./config.js";
import { angleDelta, corners, overlaps, rectanglePerimeterGapM } from "./geometry.js";
import { relativeBearingLabel, SAFE_SPACE_THRESHOLDS, surfaceGapM } from "./safe-space.js";
import { SpatialIndex } from "./spatial-index.js";

const ACTOR_FLOATS = 7; // x, y, z, heading, speed, steer, wheelSpin
const SPEED_MIN = -2;
const SPEED_MAX = 2;
const EMPTY_WHEEL_ANGLES = { frontLeft: 0, frontRight: 0 };
const EMPTY_ACTORS = [];
const roundedGap = m => Math.round(m * 100) / 100;
const createCorners = () => [{ x: 0, z: 0 }, { x: 0, z: 0 }, { x: 0, z: 0 }, { x: 0, z: 0 }];

function newClearance() {
  return {
    nearestPedestrianM: null, nearestPedestrianId: null, nearestPedestrianBearing: null,
    nearestVehicleM: null, nearestVehicleId: null, nearestVehicleBearing: null,
    minClearanceM: null, status: "safe",
  };
}

function beyondNearestGap(player, actor, best, playerReach, actorReach) {
  if (best === 0) return true;
  // L1 half-extents enclose all headings; a cushion protects exact nearest ties.
  const reach = best + playerReach + actorReach;
  const limit = reach + reach * 1e-12 + 1e-7;
  const dx = player.x - actor.x, dz = player.z - actor.z;
  return Math.abs(dx) > limit || Math.abs(dz) > limit || dx * dx + dz * dz > limit * limit;
}

function fillClearance(world, player, scratch, out) {
  const { actorIndex } = world;
  const candidates = actorIndex
    ? typeof actorIndex.nearInto === "function" ? actorIndex.nearInto(player, 48, scratch.actors) : actorIndex.near(player, 48)
    : world.actors ?? EMPTY_ACTORS;
  let nearestPed = null, nearestVeh = null;
  let pedGap = Infinity, vehGap = Infinity;
  let cornersReady = false;
  const playerReach = player.type === "pedestrian" ? Math.abs(player.radius ?? 0.38)
    : (Math.abs(player.length) + Math.abs(player.width)) * 0.5;
  for (let i = 0; i < candidates.length; i++) {
    const actor = candidates[i];
    if (!actor || actor === player || actor.id === player.id || actor.hiddenByTimeline) continue;
    if (actor.type === "pedestrian") {
      if (beyondNearestGap(player, actor, pedGap, playerReach, Math.abs(actor.radius ?? 0.38))) continue;
      const gap = surfaceGapM(player, actor);
      if (gap < pedGap) {
        nearestPed = actor;
        pedGap = gap;
      }
    } else if (actor.type === "vehicle") {
      if (beyondNearestGap(player, actor, vehGap, playerReach, (Math.abs(actor.length) + Math.abs(actor.width)) * 0.5)) continue;
      let gap = 0;
      if (player.type === "pedestrian") {
        gap = surfaceGapM(player, actor);
      } else if (!overlaps(player, actor)) {
        if (!cornersReady) {
          corners(player, 0, scratch.playerCorners);
          cornersReady = true;
        }
        corners(actor, 0, scratch.actorCorners);
        gap = rectanglePerimeterGapM(scratch.playerCorners, scratch.actorCorners);
      }
      if (gap < vehGap) {
        nearestVeh = actor;
        vehGap = gap;
      }
    }
  }
  out.nearestPedestrianM = nearestPed ? roundedGap(pedGap) : null;
  out.nearestPedestrianId = nearestPed?.id ?? null;
  out.nearestPedestrianBearing = nearestPed ? relativeBearingLabel(player, nearestPed) : null;
  out.nearestVehicleM = nearestVeh ? roundedGap(vehGap) : null;
  out.nearestVehicleId = nearestVeh?.id ?? null;
  out.nearestVehicleBearing = nearestVeh ? relativeBearingLabel(player, nearestVeh) : null;
  const minGap = Math.min(pedGap, vehGap);
  out.minClearanceM = Number.isFinite(minGap) ? roundedGap(minGap) : null;
  const { pedestrianCautionM, vehicleCautionM, pedestrianSafeM, vehicleSafeM } = SAFE_SPACE_THRESHOLDS;
  out.status = pedGap < pedestrianCautionM || vehGap < vehicleCautionM ? "close"
    : pedGap < pedestrianSafeM || vehGap < vehicleSafeM ? "caution" : "safe";
}


function lerp(a, b, t) {
  return a + (b - a) * t;
}

function lerpAngle(a, b, t) {
  return a + angleDelta(b, a) * t;
}

function copyFields(out, source) {
  for (const key in out) if (!Object.hasOwn(source, key)) delete out[key];
  for (const key in source) if (Object.hasOwn(source, key)) out[key] = source[key];
  return out;
}

function createFrame() {
  return {
    tick: 0, timeS: 0, mode: undefined, player: {}, clearance: newClearance(), clearanceSnapshot: null,
    actorMetadata: null, actorBuf: null,
    ground: {}, wheelOffsets: {}, terrainOffsets: {}, controls: {}, damage: {},
    suspension: {}, vehicle: { wheelSpinRad: 0, wheelAngles: {}, suspension: null, controls: null, damage: null },
  };
}

function savePlayer(frame, p) {
  const out = frame.player;
  out.x = p.x;
  out.y = p.y ?? 0;
  out.z = p.z;
  out.heading = p.heading ?? 0;
  out.speed = p.speed ?? 0;
  out.signedSpeed = p.signedSpeed ?? p.speed ?? 0;
  out.steer = p.steer ?? 0;
  out.distance = p.distance ?? 0;
  out.reason = p.reason ?? "ready";
  out.blockedBy = p.blockedBy ?? null;
  out.curbSupportId = p.curbSupportId ?? null;
  out.vehicleModel = p.vehicleModel;
  out.nitroCharge = p.nitroCharge ?? 1;
  out.nitroActive = Boolean(p.nitroActive);
  out.nitroIntensity = p.nitroIntensity ?? 0;
  out.nitroSuppressedByPedestrian = Boolean(p.nitroSuppressedByPedestrian);
  out.chaseSlipRad = p.chaseSlipRad ?? 0;
  out.arcadeSlip = p.arcadeSlip ?? 0;
  out.ground = p.ground ? copyFields(frame.ground, p.ground) : null;
  const src = p.vehicle;
  out.vehicle = src ? frame.vehicle : null;
  if (!src) return;
  const v = frame.vehicle;
  v.wheelSpinRad = src.wheelSpinRad ?? 0;
  copyFields(v.wheelAngles, src.wheelAngles ?? EMPTY_WHEEL_ANGLES);
  const suspension = src.suspension;
  v.suspension = suspension ? frame.suspension : null;
  if (suspension) {
    const dst = frame.suspension;
    dst.pitchRad = suspension.pitchRad ?? 0;
    dst.rollRad = suspension.rollRad ?? 0;
    dst.heaveM = suspension.heaveM ?? 0;
    dst.wheelOffsetsM = suspension.wheelOffsetsM ? copyFields(frame.wheelOffsets, suspension.wheelOffsetsM) : null;
    if (suspension.terrainOffsetsM) dst.terrainOffsetsM = copyFields(frame.terrainOffsets, suspension.terrainOffsetsM);
    else if (Object.hasOwn(dst, "terrainOffsetsM")) delete dst.terrainOffsetsM;
  }
  v.controls = src.controls ? copyFields(frame.controls, src.controls) : null;
  const damage = src.damage;
  v.damage = damage ? frame.damage : null;
  if (damage) {
    const dst = frame.damage;
    dst.total = damage.total ?? 0;
    dst.impactCount = damage.impactCount ?? 0;
    dst.front = damage.front ?? 0;
    dst.rear = damage.rear ?? 0;
    dst.left = damage.left ?? 0;
    dst.right = damage.right ?? 0;
  }
}

export class DirectorTimeline {
  constructor({ maxFrames = 3600 } = {}) {
    this.maxFrames = Math.max(60, Math.floor(maxFrames));
    this.mode = "live";
    this.speed = 1;
    this.playing = true;
    this.cursor = 0;
    this._frames = Array.from({ length: this.maxFrames }, createFrame);
    this._head = 0;
    this._count = 0;
    this._eventHead = 0;
    this._eventCount = 0;
    this._events = Array.from({ length: this.maxFrames }, () => ({ tick: 0, kind: null, minClearanceM: null, snapshot: null }));
    this._clearanceScratch = { actors: [], playerCorners: createCorners(), actorCorners: createCorners() };
    this._metadataPool = [];
    this._trackedWorld = null;
    this._savedLive = null;
    this._lastImpactCount = 0;
    this._lastEventTick = -999;
    this._lastEventKind = null;
  }

  get frameCount() {
    return this._count;
  }

  _frameAt(index) {
    const slot = this._head + index;
    return this._frames[slot < this.maxFrames ? slot : slot - this.maxFrames];
  }

  _eventAt(index) {
    const slot = this._eventHead + index;
    return this._events[slot < this.maxFrames ? slot : slot - this.maxFrames];
  }

  _removeOldestEvent() {
    if (++this._eventHead === this.maxFrames) this._eventHead = 0;
    this._eventCount--;
  }

  _recentEvents() {
    const events = [];
    for (let i = Math.max(0, this._eventCount - 24); i < this._eventCount; i++) {
      const event = this._eventAt(i);
      if (!event.snapshot) {
        const { tick, kind, minClearanceM } = event;
        event.snapshot = { tick, timeS: Number((tick * STEP).toFixed(2)), kind, minClearanceM };
      }
      events.push(event.snapshot);
    }
    return events;
  }

  _releaseMetadata(meta) {
    if (meta !== null && --meta.references === 0) this._metadataPool.push(meta);
  }

  _clearFrames() {
    for (let i = 0; i < this._count; i++) {
      const frame = this._frameAt(i);
      this._releaseMetadata(frame.actorMetadata);
      frame.actorMetadata = null;
    }
    this._head = 0;
    this._count = 0;
  }

  reset() {
    this.mode = "live";
    this.speed = 1;
    this.playing = true;
    this.cursor = 0;
    this._clearFrames();
    this._eventHead = 0;
    this._eventCount = 0;
    this._clearanceScratch.actors.length = 0;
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
      this._count > 0 &&
      world.tick < this._frameAt(this._count - 1).tick
    ) {
      this._clearFrames();
      this._eventHead = 0;
      this._eventCount = 0;
      this._lastImpactCount = 0;
      this._lastEventTick = -999;
    }
    const last = this._count ? this._frameAt(this._count - 1) : null;
    if (this.mode === "review") return last;
    if (last && last.tick === world.tick) {
      this.cursor = this._count - 1;
      return last;
    }

    const p = world.player;
    const actors = world.actors ?? EMPTY_ACTORS;
    const frame = this._frameAt(this._count);
    const actorCapacity = actors.length;
    const needed = actorCapacity * ACTOR_FLOATS;
    if (frame.actorBuf === null) {
      const arena = new Float32Array(this.maxFrames * needed);
      for (let i = 0; i < this.maxFrames; i++) {
        const start = i * needed;
        this._frames[i].actorBuf = arena.subarray(start, start + needed);
      }
    } else if (frame.actorBuf.length < needed) {
      const capacity = Math.max(actorCapacity, frame.actorBuf.length / ACTOR_FLOATS * 2);
      frame.actorBuf = new Float32Array(capacity * ACTOR_FLOATS);
    }
    const { actorBuf } = frame;
    const prevMeta = last?.actorMetadata;
    let sameMeta = Boolean(prevMeta);
    let writeIdx = 0;
    for (let i = 0; i < actors.length; i++) {
      const a = actors[i];
      if (a === p) continue;
      if (sameMeta && (prevMeta.actorIds[writeIdx] !== a.id ||
          prevMeta.reasons[writeIdx] !== (a.reason ?? "driving") ||
          prevMeta.blockers[writeIdx] !== (a.blockedBy ?? null) ||
          prevMeta.crossing[writeIdx] !== Boolean(a.crossing) ||
          prevMeta.motionModes[writeIdx] !== (a.motionMode ?? undefined))) sameMeta = false;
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
    // An unchanged metadata row can be shared until its final ring slot expires.
    this._releaseMetadata(frame.actorMetadata);
    if (sameMeta && prevMeta.actorIds.length === writeIdx) {
      frame.actorMetadata = prevMeta;
    } else {
      const meta = this._metadataPool.pop() ?? {
        references: 0, actorIds: [], reasons: [], blockers: [], crossing: [], motionModes: [],
      };
      const { actorIds, reasons, blockers, crossing, motionModes } = meta;
      let j = 0;
      for (let i = 0; i < actors.length; i++) {
        const a = actors[i];
        if (a === p) continue;
        actorIds[j] = a.id;
        reasons[j] = a.reason ?? "driving";
        blockers[j] = a.blockedBy ?? null;
        crossing[j] = Boolean(a.crossing);
        motionModes[j] = a.motionMode ?? undefined;
        j++;
      }
      actorIds.length = j;
      frame.actorMetadata = meta;
    }
    frame.actorMetadata.references++;

    const { clearance } = frame;
    fillClearance(world, p, this._clearanceScratch, clearance);
    frame.clearanceSnapshot = null;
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
      if (this._eventCount === this.maxFrames) this._removeOldestEvent();
      const event = this._eventAt(this._eventCount++);
      event.tick = world.tick;
      event.kind = eventKind;
      event.minClearanceM = clearance.minClearanceM;
      event.snapshot = null;
      this._lastEventTick = world.tick;
      this._lastEventKind = eventKind;
    } else if (!eventKind) {
      this._lastEventKind = null;
    }

    frame.tick = world.tick;
    frame.timeS = world.tick * STEP;
    frame.mode = world.mode;
    savePlayer(frame, p);

    if (this._count < this.maxFrames) {
      this._count++;
    } else {
      if (++this._head === this.maxFrames) this._head = 0;
      const oldestTick = this._frames[this._head].tick;
      while (this._eventCount && this._eventAt(0).tick < oldestTick) this._removeOldestEvent();
    }
    this.cursor = this._count - 1;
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
    if (!this._count && world) this.record(world);
    if (!this._count) return false;
    if (this.mode !== "review") {
      if (world) this._captureLiveBaseline(world);
      this.mode = "review";
      this.cursor = this._count - 1;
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
      if (this.cursor <= 0 && this._count > 1) {
        this.cursor = this._count - 1;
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
      if (this.speed > 0 && this.cursor >= this._count - 1 && this._count > 1) {
        this.cursor = 0;
      } else if (this.speed < 0 && this.cursor <= 0 && this._count > 1) {
        this.cursor = this._count - 1;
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
    this.cursor = clamp(Number.isFinite(index) ? index : 0, 0, Math.max(0, this._count - 1));
    if (world) this.applyToWorld(world);
    return this.cursor;
  }

  scrubToFraction(u, world = this._trackedWorld) {
    if (!this._enterReview(world)) return 0;
    const maxIdx = Math.max(0, this._count - 1);
    return this.scrubToIndex(clamp(u, 0, 1) * maxIdx, world);
  }

  scrubToTick(targetTick, world = this._trackedWorld) {
    if (!this._enterReview(world)) return 0;
    const maxIdx = this._count - 1;
    if (targetTick <= this._frameAt(0).tick) return this.scrubToIndex(0, world);
    if (targetTick >= this._frameAt(maxIdx).tick) return this.scrubToIndex(maxIdx, world);
    let lo = 0;
    let hi = maxIdx;
    while (lo + 1 < hi) {
      const mid = (lo + hi) >> 1;
      if (this._frameAt(mid).tick <= targetTick) lo = mid;
      else hi = mid;
    }
    const startTick = this._frameAt(lo).tick;
    const span = Math.max(1e-6, this._frameAt(hi).tick - startTick);
    const frac = clamp((targetTick - startTick) / span, 0, 1);
    return this.scrubToIndex(lo + frac, world);
  }

  stepFrames(deltaFrames, world = this._trackedWorld) {
    if (!this._enterReview(world)) return 0;
    this.playing = false;
    const next = clamp(Math.round(this.cursor) + deltaFrames, 0, Math.max(0, this._count - 1));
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
    this.cursor = Math.max(0, this._count - 1);
  }

  applyToWorld(world = this._trackedWorld) {
    if (!world || !this._count || this.mode !== "review") return null;
    this._captureLiveBaseline(world);
    const maxIdx = this._count - 1;
    const clampedCursor = clamp(this.cursor, 0, maxIdx);
    const i0 = Math.floor(clampedCursor);
    const i1 = Math.min(maxIdx, i0 + 1);
    const t = clampedCursor - i0;
    const f0 = this._frameAt(i0);
    const f1 = this._frameAt(i1);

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
    const meta0 = f0.actorMetadata, meta1 = f1.actorMetadata;
    const idx0ById = new Map();
    for (let k = 0; k < meta0.actorIds.length; k++) idx0ById.set(meta0.actorIds[k], k);
    const idx1ById = meta0 === meta1 ? idx0ById : new Map();
    if (meta0 !== meta1) {
      for (let k = 0; k < meta1.actorIds.length; k++) idx1ById.set(meta1.actorIds[k], k);
    }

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
      const useFirst = t < 0.5 && k0 !== undefined;
      const meta = useFirst ? meta0 : meta1;
      const k = useFirst ? k0 : k1 ?? k0;
      if (k < meta.actorIds.length) {
        a.reason = meta.reasons[k];
        a.blockedBy = meta.blockers[k];
        if (a.type === "pedestrian") {
          a.crossing = meta.crossing[k];
          if (meta.motionModes[k] !== undefined) a.motionMode = meta.motionModes[k];
        }
      }
    }

    world.actorIndex = new SpatialIndex(world.actors);
    return f0;
  }

  advance(world, deltaS) {
    if (this.mode !== "review" || !this._count) return this.diagnostics();
    const dt = clamp(Number.isFinite(deltaS) ? deltaS : STEP, 0, 0.25);
    const maxIdx = Math.max(0, this._count - 1);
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
    const len = this._count;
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
    const f0 = this._frameAt(i0);
    const f1 = this._frameAt(i1);
    const tick = lerp(f0.tick, f1.tick, t);
    const minTick = this._frameAt(0).tick;
    const maxTick = this._frameAt(maxIdx).tick;
    const clearanceFrame = t < 0.5 ? f0 : f1;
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
      clearance: clearanceFrame.clearanceSnapshot ??= { ...clearanceFrame.clearance },
      events: this._recentEvents(),
    };
  }
}
