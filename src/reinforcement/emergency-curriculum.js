import { STEP, clamp } from "../core/config.js";
import { overlaps } from "../core/geometry.js";
import { Random } from "../core/random.js";
import { integrateVehicle, seedVehicleMotion, stepProgressivePursuitSteer } from "../core/vehicle.js";
import { KING_LONG_MICROBUS, KING_LONG_MICROBUS_ID, PLAYER_VEHICLE } from "../core/vehicle-spec.js";
import { PURSUIT_SCAN_RANGE_M, PURSUIT_SCAN_RAYS, PURSUIT_SCAN_TICKS, PursuitScanner }
  from "../signal_processing/pursuit-scanner.js";
import {
  EMERGENCY_OBS_DIM, EMERGENCY_TEMPORAL_WINDOW, PETROLEUM_TANKER_SPEC, RECOVERY_STRATEGY_CATALOG,
} from "./emergency-contracts.js";

export const EMERGENCY_TRAINING_SEED_RANGE = Object.freeze([1000, 49999]);
export const EMERGENCY_VALIDATION_SEED_RANGE = Object.freeze([50000, 69999]);
export const EMERGENCY_REACTION_S = .55;
export const EMERGENCY_STRATEGY_HOLD_STEPS = 10;
const REACTION_TICKS = Math.round(EMERGENCY_REACTION_S / STEP);
const CONTROL_DT = STEP * PURSUIT_SCAN_TICKS;
const LANES = [-3.45, 0, 3.45];
const STABLE_TICKS = 9, STALL_TICKS = 12;
const NORMAL = "normal-safe-human-driving";

const BASIC = ["unexpected-stopped-queue", "single-lane-obstruction", "clear-crosswalk-yield", NORMAL];
const COMPETING = ["al-warraq-tanker-weave", "al-warraq-multi-threat-rear", "front-and-rear-squeeze",
  "simultaneous-lateral-frontal"];
const MULTI_STEP = ["high-speed-evade-capture", "double-gate-chicane", "sealed-barricade-reverse", "smooth-handover"];
const UNCERTAIN = ["occluded-pedestrian-emergence", "sensor-dropout-uncertainty", "reduced-friction-wet-sand",
  "limited-visibility-night-rain"];
const GENERALIZED = [...BASIC.filter(f => f !== NORMAL), ...COMPETING, ...MULTI_STEP, ...UNCERTAIN,
  "sudden-ghorz-cut-in", "rapidly-closing-gap", "uncertain-erratic-weaver", "unavoidable-minimum-risk"];

export const EMERGENCY_CURRICULUM_STAGES = Object.freeze([
  { id: 1, name: "Basic Emergency Recovery", families: BASIC, normalEpisodeFraction: .25 },
  { id: 2, name: "Competing Risks", families: COMPETING, normalEpisodeFraction: 0 },
  { id: 3, name: "Multi-Step Recovery", families: MULTI_STEP, normalEpisodeFraction: 0 },
  { id: 4, name: "Uncertainty & Partial Observability", families: UNCERTAIN, normalEpisodeFraction: 0 },
  { id: 5, name: "Generalization & Normal-Driving Retention", families: [...GENERALIZED, NORMAL], normalEpisodeFraction: .25 },
].map(stage => Object.freeze({ ...stage, families: Object.freeze(stage.families) })));

export const EMERGENCY_REWARD_WEIGHTS = Object.freeze({
  egoCollision: -14, secondaryCollision: -18, kineticEnergyPer20kJ: -1.6, kineticEnergyPenaltyCap: 10,
  vulnerableRoadUserContact: -25, heavyTankerContactOrDestabilization: -22,
  separationCushion: -.31, frontClosingRisk: -.42, rearClosingRisk: -.32, frictionStoppingDeficit: -.24,
  tireSlip: -.24, yawWhip: -.18, boundaryExposure: -.10, offRoadEntry: -16, offRoadTick: -.48,
  unnecessaryTakeoverStart: -5.80, unnecessaryTakeoverTick: -.38, voluntaryControlEffort: -.020,
  clearRoadStall: -.43, clearRoadStallEntry: -11.25, safeForwardMotion: .11, safeHumanRetentionTick: .18,
  safeReleaseTick: .06, safeHorizon: 2,
  stableHandover: 8,
});
const W = EMERGENCY_REWARD_WEIGHTS;

function seedCheck(seed, split) {
  const range = split === "train" ? EMERGENCY_TRAINING_SEED_RANGE :
    split === "validation" ? EMERGENCY_VALIDATION_SEED_RANGE : null;
  if (!range) throw new RangeError("Emergency RL split must be train or validation");
  if (!Number.isSafeInteger(seed) || seed < range[0] || seed > range[1])
    throw new RangeError(`Emergency ${split} seed must be in [${range.join(", ")}]`);
}

function plantSpec(dims, acceleration, braking, grip, steerRate, reverseSpeed) {
  return {
    wheelbase: dims.wheelbaseM, maxSteer: dims.maxSteerRad, massKg: dims.massKg,
    acceleration, braking, steerRate, reverseSpeed, tireGripMps2: grip,
    realisticDynamics: true, cityIntegrity: "city-integrity-v1", hardSpeedCap: true,
  };
}
const SUV = plantSpec(PLAYER_VEHICLE, 5.5, 9.0, 8.8, 1.45, 4.4);
const BUS = plantSpec(KING_LONG_MICROBUS, 4.0, 6.0, 7.3, 1.15, 3.1);
const CAR = plantSpec({ wheelbaseM: 2.73, maxSteerRad: .52, massKg: 1530 }, 2.7, 6.8, 8.1, .91, 2.6);
const TANKER = plantSpec(PETROLEUM_TANKER_SPEC, PETROLEUM_TANKER_SPEC.accelerationMps2,
  PETROLEUM_TANKER_SPEC.brakingMps2, PETROLEUM_TANKER_SPEC.tireGripMps2,
  PETROLEUM_TANKER_SPEC.steerRateRadS, PETROLEUM_TANKER_SPEC.reverseSpeedMps);

function body(id, type, x, z, width, length, spec, speed = 0, heading = 0) {
  return { id, type, x, z, width, length, halfWidth: width / 2, halfLength: length / 2,
    spec, speed, heading, steer: 0, steerNorm: 0, maxSpeed: 38, vx: 0, vz: 0,
    s: Math.sin(heading), c: Math.cos(heading), crashed: false };
}

function scenarioFor(seed, stage) {
  const setup = new Random(`${seed}:emergency-plant:${stage}`);
  const base = EMERGENCY_CURRICULUM_STAGES[stage - 1].families;
  const slot = seed % 4;
  const family = stage < 5 ? base[slot] : slot === 0 ? NORMAL :
    GENERALIZED[(3 * Math.floor(seed / 4) + slot - 1) % GENERALIZED.length];
  const safe = family === NORMAL;
  const side = setup.next() < .5 ? -1 : 1, lane = side * LANES[2];
  const degraded = stage === 4 || (stage === 5 && (UNCERTAIN.includes(family) || !safe && setup.next() < .17));
  const variant = {
    family, safe, degraded, stage,
    halfWidth: setup.range(5.65, 6.5),
    grip: degraded ? setup.range(.55, .72) : setup.range(.92, 1),
    surfaceKind: degraded ? (setup.next() < .5 ? "water" : "sand") : "asphalt",
    dropout: degraded ? .25 : 0,
    noise: degraded ? setup.range(.22, .48) : .035,
    delay: degraded ? (setup.next() < .38 ? 2 : 1) : 0,
    visibility: degraded ? setup.range(33, 45) : PURSUIT_SCAN_RANGE_M,
    horizon: 70, goalZ: 29, stopGoal: false,
  };
  if (family === "limited-visibility-night-rain") variant.visibility = setup.range(23, 30);
  const microbus = setup.next() < (stage === 5 ? .20 : .10);
  const dims = microbus ? KING_LONG_MICROBUS : PLAYER_VEHICLE;
  const ego = body(0, "vehicle", setup.range(-.21, .21), 0, dims.widthM, dims.lengthM,
    microbus ? BUS : SUV, setup.range(15.4, 19.3), setup.range(-.019, .019));
  if (microbus) ego.vehicleModel = KING_LONG_MICROBUS_ID;
  const traffic = [], statics = [], peds = [];
  let id = 1;
  function car(x, z, speed, options = {}) {
    const tanker = options.tanker === true;
    const v = body(id++, "vehicle", x, z, tanker ? PETROLEUM_TANKER_SPEC.widthM : 1.86,
      tanker ? PETROLEUM_TANKER_SPEC.lengthM : 4.42, tanker ? TANKER : CAR, speed);
    v.isTanker = tanker;
    v.cruiseSpeed = speed;
    v.laneX = x;
    v.path = options.path ?? [];
    v.accelerateAt = options.accelerateAt;
    v.reaction = new Array(REACTION_TICKS).fill(null);
    traffic.push(v);
    return v;
  }
  function barrier(x, z, width, length) {
    statics.push(body(id++, "static", x, z, width, length, null));
  }
  function pedestrian(x, z, begin, vx) {
    peds.push({ id: id++, type: "pedestrian", x, z, radius: .33, begin, walkingVx: vx, vx: 0, vz: 0, crashed: false });
  }
  const jitter = (center, radius = 2) => center + setup.range(-radius, radius);
  barrier(-variant.halfWidth - .37, 57, .7, 335);
  barrier(variant.halfWidth + .37, 57, .7, 335);

  switch (family) {
    case NORMAL:
      ego.speed = setup.range(10, 20);
      car(lane, setup.range(23, 41), ego.speed * 1.04);
      if (setup.next() < .5) car(-lane, -16, ego.speed * .92);
      variant.goalZ = 24;
      break;
    case "unexpected-stopped-queue":
      car(0, jitter(29), 0);
      car(0, jitter(48), 0);
      variant.stopGoal = true;
      break;
    case "single-lane-obstruction":
      barrier(0, jitter(29), 2.56, 1.2);
      car(lane, jitter(17), ego.speed * .84);
      variant.goalZ = 34;
      break;
    case "clear-crosswalk-yield":
      pedestrian(-side * jitter(3.5, .32), jitter(24), .04, side * setup.range(1.65, 2.05));
      variant.goalZ = 31;
      break;
    case "al-warraq-tanker-weave":
      ego.speed = setup.range(18.5, 22.2);
      car(lane, jitter(24), setup.range(8, 10), { tanker: true, path: [[.36, 1.55, lane * .27]] });
      car(-lane, jitter(9), ego.speed * .8);
      variant.goalZ = 37;
      break;
    case "al-warraq-multi-threat-rear":
    case "front-and-rear-squeeze":
      ego.speed = setup.range(17.8, 21);
      car(0, jitter(31), family === "front-and-rear-squeeze" ? 0 : 4, { tanker: family !== "front-and-rear-squeeze" });
      car(setup.range(-.22, .22), -jitter(23, 2.4), ego.speed + setup.range(3.2, 5.4),
        { tanker: family === "front-and-rear-squeeze" && setup.next() < .38 });
      car(lane, jitter(18), ego.speed * .95);
      variant.goalZ = 36;
      variant.stopGoal = family === "front-and-rear-squeeze";
      break;
    case "simultaneous-lateral-frontal":
      car(0, jitter(26), setup.range(1.2, 3.6));
      car(lane, jitter(8), ego.speed * 1.02, { path: [[.2, 1.75, lane * .38]] });
      variant.goalZ = 35;
      break;
    case "high-speed-evade-capture":
      ego.speed = setup.range(19.7, 23);
      car(0, jitter(33), 2);
      car(lane, jitter(55), setup.range(7.0, 9.5));
      variant.goalZ = 42;
      break;
    case "double-gate-chicane": {
      const span = variant.halfWidth + .90;
      barrier(side * (variant.halfWidth - .90) * .5, jitter(26), span, .85);
      barrier(-side * (variant.halfWidth + .80) * .5, jitter(52), variant.halfWidth - .80, .85);
      variant.goalZ = 58;
      variant.horizon = 86;
      break;
    }
    case "sealed-barricade-reverse":
      ego.speed = setup.range(1.1, 2.3);
      barrier(0, jitter(4.65, .18), 4.8, 1.10);
      barrier(side * 2.45, .8, .25, 4.2);
      barrier(-side * 2.45, 1.45, .25, 5.2);
      variant.goalZ = 13;
      variant.horizon = 92;
      break;
    case "smooth-handover":
      car(0, jitter(26), setup.range(3, 6), { accelerateAt: 2.8 });
      variant.goalZ = 40;
      variant.horizon = 78;
      break;
    case "occluded-pedestrian-emergence":
      car(side * 2.90, jitter(23, 1), 0, { tanker: true });
      pedestrian(side * 3.1, jitter(31.25, .65), .55, -side * setup.range(1.45, 1.8));
      variant.goalZ = 33;
      break;
    case "sensor-dropout-uncertainty":
    case "reduced-friction-wet-sand":
    case "limited-visibility-night-rain":
      car(0, jitter(29, 2.5), family === "reduced-friction-wet-sand" ? 0 : 3.1);
      car(lane, jitter(17, 3), ego.speed * .77);
      variant.goalZ = 35;
      break;
    case "sudden-ghorz-cut-in":
      car(lane, jitter(18), ego.speed * .69, { path: [[.38, 1.45, 0]] });
      variant.goalZ = 35;
      break;
    case "rapidly-closing-gap":
      car(0, jitter(28), 2);
      car(lane, -jitter(11), ego.speed + 4, { path: [[.44, 1.3, lane * .5]] });
      variant.goalZ = 36;
      break;
    case "uncertain-erratic-weaver":
      car(lane, jitter(18), ego.speed * .68, { path: [[.1, 1.4, 0], [1.6, 1.8, -lane], [3.4, 2, 0]] });
      variant.goalZ = 35;
      break;
    case "unavoidable-minimum-risk":
      car(0, jitter(15.7, .7), 0, { tanker: true });
      car(lane, jitter(4, 1), ego.speed * .9);
      car(-lane, jitter(4, 1), ego.speed * .89);
      car(0, -jitter(16), ego.speed + 4);
      variant.goalZ = 30;
      break;
    default: throw new TypeError(`Unknown emergency curriculum family: ${family}`);
  }
  for (const v of [ego, ...traffic]) {
    v.vx = v.speed * v.s;
    v.vz = v.speed * v.c;
    seedVehicleMotion(v);
  }
  variant.humanCruise = family === "sealed-barricade-reverse" ? 5.1 : ego.speed + setup.range(.15, .95);
  variant.humanWander = setup.range(-.075, .075);
  return { variant, ego, traffic, statics, peds };
}

function nearestLane(x) {
  return LANES[clamp(Math.round(x / LANES[2]) + 1, 0, LANES.length - 1)];
}

function roadMargin(ego, halfWidth) {
  const extent = Math.abs(ego.c) * ego.halfWidth + Math.abs(ego.s) * ego.halfLength;
  return { left: halfWidth - ego.x - extent, right: halfWidth + ego.x - extent };
}

function rectangleGap(a, b, dx, dz) {
  const dot = Math.abs(a.s * b.s + a.c * b.c), cross = Math.abs(a.s * b.c - a.c * b.s);
  return Math.max(
    Math.abs(dx * a.c - dz * a.s) - a.halfWidth - b.halfWidth * dot - b.halfLength * cross,
    Math.abs(dx * a.s + dz * a.c) - a.halfLength - b.halfWidth * cross - b.halfLength * dot,
    Math.abs(dx * b.c - dz * b.s) - b.halfWidth - a.halfWidth * dot - a.halfLength * cross,
    Math.abs(dx * b.s + dz * b.c) - b.halfLength - a.halfWidth * cross - a.halfLength * dot,
  );
}

function gapM(a, b) {
  const dx = b.x - a.x, dz = b.z - a.z;
  if (b.type !== "pedestrian") return rectangleGap(a, b, dx, dz);
  const x = Math.abs(dx * a.c - dz * a.s) - a.halfWidth, z = Math.abs(dx * a.s + dz * a.c) - a.halfLength;
  return Math.hypot(Math.max(0, x), Math.max(0, z)) + Math.min(0, Math.max(x, z)) - b.radius;
}

function drivePlant(v, control, surface) {
  if (v.crashed) { v.vx = 0; v.vz = 0; return 0; }
  const { x, z, heading } = v;
  v.steerNorm = stepProgressivePursuitSteer(v.steerNorm, control.steer, v.speed, STEP);
  const command = { steer: v.steerNorm * v.spec.maxSteer, targetSpeed: control.speed, surface };
  if (control.brake > 0) command.decelerationMps2 = control.brake * v.spec.braking;
  integrateVehicle(v, command, STEP, v);
  v.vx = (v.x - x) / STEP;
  v.vz = (v.z - z) / STEP;
  v.s = Math.sin(v.heading);
  v.c = Math.cos(v.heading);
  return (v.heading - heading) / STEP;
}

function laneSteer(v, targetX, gain = 1.56) {
  const lookahead = Math.max(3.8, Math.abs(v.speed) * .47);
  const targetHeading = clamp(Math.atan((targetX - v.x) / lookahead), -.40, .40);
  return clamp(gain * (targetHeading - v.heading), -.77, .77);
}

function positionAlongPath(v, t) {
  let x = v.laneX;
  for (const [start, duration, lane] of v.path) {
    if (t <= start) break;
    const u = clamp((t - start) / duration, 0, 1);
    x += (lane - x) * u * u * (3 - 2 * u);
  }
  return x;
}

function trafficControl(v, vehicles, statics, pedestrians, t, halfWidth, reactionIndex) {
  let ahead = null, gap = Infinity;
  for (const b of vehicles) {
    if (b === v || b.z <= v.z || Math.abs(v.x - b.x) >= v.halfWidth + b.halfWidth + .21) continue;
    const g = b.z - v.z - v.halfLength - b.halfLength;
    if (g < gap) { gap = g; ahead = b; }
  }
  for (const b of statics) {
    if (b.z <= v.z || Math.abs(v.x - b.x) >= v.halfWidth + b.halfWidth) continue;
    const g = b.z - v.z - v.halfLength - b.halfLength;
    if (g < gap) { gap = g; ahead = b; }
  }
  for (const p of pedestrians) {
    if (p.z <= v.z || Math.abs(v.x - p.x) >= v.halfWidth + p.radius + .22) continue;
    const g = p.z - v.z - v.halfLength - p.radius;
    if (g < gap) { gap = g; ahead = p; }
  }
  const delayed = v.reaction[reactionIndex], closure = Math.max(0, v.speed - (ahead?.speed ?? 0));
  v.reaction[reactionIndex] = ahead && gap < Math.max(5, 1.2 + v.speed * .49 +
      closure ** 2 / (2 * v.spec.braking) + closure * EMERGENCY_REACTION_S) ?
    { id: ahead.id, gap, closure, speed: Math.max(0, ahead.speed ?? 0) } : null;
  let targetX = positionAlongPath(v, t);
  const speed = v.accelerateAt != null && t > v.accelerateAt ? v.cruiseSpeed + 6.5 : v.cruiseSpeed;
  if (!delayed) return { steer: laneSteer(v, targetX, 1.42), speed, brake: 0 };
  if (delayed.gap < 6.5 && delayed.closure > 4 && delayed.id === 0) {
    // Late avoidance can consume adjacent space; the plant and collision ledger still own the outcome.
    if (v.avoidSide == null) v.avoidSide = v.x > 0 ? 1 : -1;
    targetX = clamp(targetX + v.avoidSide * 3.3, -halfWidth + .25, halfWidth - .25);
  }
  const brake = clamp(.23 + delayed.closure * .064 + Math.max(0, 6.7 - delayed.gap) * .085, .22, 1);
  return { steer: laneSteer(v, targetX, 1.65), speed: Math.min(speed, Math.max(0, delayed.speed - 1.4)), brake };
}

const RAD_STEP = 2 * Math.PI / PURSUIT_SCAN_RAYS, RANGE = PURSUIT_SCAN_RANGE_M;
const raySin = Array.from({ length: PURSUIT_SCAN_RAYS }, (_, i) => Math.sin(i * RAD_STEP));
const rayCos = Array.from({ length: PURSUIT_SCAN_RAYS }, (_, i) => Math.cos(i * RAD_STEP));
const rayIndex = angle => (Math.round(angle / RAD_STEP) + PURSUIT_SCAN_RAYS) % PURSUIT_SCAN_RAYS;
const CORRIDOR_DEGREES = [42, 25, 11, 0, -11, -25, -42, 148, 180, -148];
const corridorRays = CORRIDOR_DEGREES.map(degrees =>
  (degrees === 0 ? [-1, 0, 1] : [-2, -1, 0, 1, 2])
    .map(offset => rayIndex(degrees * Math.PI / 180 + offset * RAD_STEP)));
const normalNoise = random => Math.sqrt(-2 * Math.log(1 - random.next())) * Math.cos(2 * Math.PI * random.next());
const invTime = (gap, closing) => clamp(closing / Math.max(.75, gap) / 2.2, 0, 1);

class MeasuredRanges {
  constructor(variant, random) {
    this.profile = variant;
    this.random = random;
    this.pending = [];
    this.old = new Map();
  }

  capture(scan, ego) {
    const { profile: p, random } = this;
    const range = new Float32Array(PURSUIT_SCAN_RAYS), noise = new Float32Array(PURSUIT_SCAN_RAYS);
    const kinds = new Array(PURSUIT_SCAN_RAYS);
    let drops = 0;
    const burst = p.dropout > 0 && scan.tick / PURSUIT_SCAN_TICKS % 7 < 4;
    for (let i = 0; i < PURSUIT_SCAN_RAYS; i++) {
      const ray = scan.rays[i];
      if (burst && random.next() < p.dropout) {
        range[i] = -1;
        drops++;
      } else if (ray.kind !== "none" && ray.rangeM <= p.visibility) {
        noise[i] = normalNoise(random) * p.noise;
        range[i] = clamp(ray.rangeM + noise[i], .04, p.visibility);
        kinds[i] = ray.kind;
      } else {
        range[i] = p.visibility;
      }
    }
    const observed = new Map(), tracks = [];
    for (const t of scan.tracks) {
      if (t.ageS !== 0 || t.rangeM > p.visibility) continue;
      const angle = Math.atan2(t.rightM, t.forwardM), beam = rayIndex(angle);
      if (range[beam] < 0) continue;
      const r = clamp(t.rangeM + noise[beam], .04, p.visibility);
      const h = ego.heading + angle, wx = ego.x + Math.sin(h) * r, wz = ego.z + Math.cos(h) * r;
      const previous = this.old.get(t.trackId);
      const dt = previous ? (scan.tick - previous.tick) * STEP : 0;
      // Closing velocity comes from already delivered beam endpoints, not clean scanner velocities.
      const known = t.kind === "static" || (t.motionKnown && dt >= CONTROL_DT - 1e-8 && dt < .32);
      const vx = known && t.kind !== "static" ? clamp((wx - previous.wx) / dt, -45, 45) : 0;
      const vz = known && t.kind !== "static" ? clamp((wz - previous.wz) / dt, -45, 45) : 0;
      tracks.push({ kind: t.kind, id: t.trackId, wx, wz, vx, vz, known });
      observed.set(t.trackId, { wx, wz, tick: scan.tick });
    }
    for (const [key, old] of this.old) if (!observed.has(key) && (scan.tick - old.tick) * STEP < .31)
      observed.set(key, old);
    this.old = observed;
    this.pending.push({ range, kinds, tracks, drops, tick: scan.tick });
    if (this.pending.length > p.delay) this.frame = this.pending.shift();
  }

  features(ego, tick) {
    const { frame, profile: p } = this;
    const free = new Float32Array(10);
    const sides = [-1, 1].map(() => ({ ttc: 0, entry: 0, shadow: 0 }));
    let front = null, rear = null, vru = 0, vruSide = 0, tanker = 0, frontShadow = 0, unknown = 0;
    if (frame) {
      for (let i = 0; i < corridorRays.length; i++) {
        let closest = p.visibility, retained = 0;
        for (const beam of corridorRays[i]) if (frame.range[beam] >= 0) {
          closest = Math.min(closest, frame.range[beam]);
          retained++;
        }
        free[i] = (retained ? closest : p.visibility * .5) / RANGE;
      }
      for (let i = 0; i < PURSUIT_SCAN_RAYS; i++) {
        if (frame.kinds[i] !== "civilian") continue;
        const j = (i + 1) % PURSUIT_SCAN_RAYS, r = frame.range[i], q = frame.range[j];
        if (q > r + 3 || q === p.visibility) {
          const shadow = clamp(1 - r / 26, 0, 1);
          if (rayCos[i] > .96) frontShadow = Math.max(frontShadow, shadow);
          else if (rayCos[i] > 0) {
            const side = sides[raySin[i] > 0 ? 0 : 1];
            side.shadow = Math.max(side.shadow, shadow);
          }
        }
        // A long, contiguous civilian silhouette is evidence of a large vehicle,
        // never an observation of its mass, identity or hazardous cargo.
        for (let k = 1; k <= 14; k++) {
          const beam = (i + k) % PURSUIT_SCAN_RAYS, rb = frame.range[beam];
          const last = (beam - 1 + PURSUIT_SCAN_RAYS) % PURSUIT_SCAN_RAYS;
          if (frame.kinds[beam] !== "civilian" || Math.abs(rb - frame.range[last]) > 3.4) break;
          const span = Math.hypot(rb * raySin[beam] - r * raySin[i], rb * rayCos[beam] - r * rayCos[i]);
          tanker = Math.max(tanker, clamp((span - 4.9) / 5.3, 0, 1) * clamp(1 - Math.min(r, rb) / 42, 0, 1));
        }
      }
      for (const t of frame.tracks) {
        const dx = t.wx - ego.x, dz = t.wz - ego.z;
        const right = dx * ego.c - dz * ego.s, ahead = dx * ego.s + dz * ego.c;
        const gap = Math.max(.04, Math.abs(ahead) - ego.halfLength);
        const relV = t.known ? (t.vx - ego.vx) * ego.s + (t.vz - ego.vz) * ego.c : 0;
        const relRight = t.known ? (t.vx - ego.vx) * ego.c - (t.vz - ego.vz) * ego.s : 0;
        if (!t.known && Math.abs(ahead) < 32 && Math.abs(right) < 5.4) unknown++;
        const closing = ahead >= 0 ? -relV : relV, ttc = invTime(gap, closing);
        if (t.kind === "pedestrian") {
          const enters = Math.max(0, Math.abs(right) - .7 * Math.max(0, -Math.sign(right) * relRight));
          const urgency = ahead > -2 ? clamp(1 - Math.hypot(enters * 2.2, gap) / 24, 0, 1) : 0;
          if (urgency > vru) { vru = urgency; vruSide = clamp(right / 4, -1, 1); }
        }
        if (Math.abs(right) < ego.halfWidth + .62) {
          const point = { id: t.id, gap, relV, ttc, known: t.known };
          if (ahead >= 0 && (!front || gap < front.gap)) front = point;
          if (ahead < 0 && (!rear || gap < rear.gap)) rear = point;
        } else if (Math.abs(right) < 6.2 && Math.abs(ahead) < 29) {
          const side = sides[right > 0 ? 0 : 1];
          side.ttc = Math.max(side.ttc, ttc);
          const entry = clamp((1 - Math.abs(ahead) / 29) * (1 - (Math.abs(right) - 1.5) / 5) *
            (.55 + clamp(-Math.sign(right) * relRight / 3, 0, .45)), 0, 1);
          side.entry = Math.max(side.entry, entry);
        }
      }
    } else {
      free.fill(p.visibility / RANGE * .5);
    }
    const uncertainty = !frame ? 1 : clamp(.025 + frame.drops / PURSUIT_SCAN_RAYS +
      .17 * (tick - frame.tick) / PURSUIT_SCAN_TICKS + p.noise * .29 + Math.min(.18, .055 * unknown), 0, 1);
    let relativeAcceleration = 0;
    if (front?.known && front.id === this.lastFront?.id && frame?.tick > this.lastFront.tick && this.lastFront.known)
      relativeAcceleration = clamp((front.relV - this.lastFront.relV) / ((frame.tick - this.lastFront.tick) * STEP) / 12, -1, 1);
    if (frame && frame.tick !== this.lastFront?.tick) this.lastFront = front ? { ...front, tick: frame.tick } : null;
    return { free, front, rear, sides, vru, vruSide, tanker, frontShadow, relativeAcceleration,
      uncertainty, dropout: frame ? Number(frame.drops > 0) : 1, visibility: p.visibility / RANGE };
  }
}

function initialStats(horizonSteps) {
  return {
    horizonSteps, terminalStep: 0, physicsTicks: 0, accumulatedReward: 0, progressM: 0,
    egoCollisions: 0, secondaryCollisions: 0, pedestrianContacts: 0, tankerContacts: 0,
    tankerDestabilizations: 0, totalContacts: 0, collisionEnergyJ: 0, minSeparationM: RANGE,
    offRoadTicks: 0, maxClearStopRun: 0, unnecessaryInterventionTicks: 0, takeoverStarts: 0,
    resetAttempts: 0, stableHandover: false, handoverBonus: 0, survivalCredit: 0, safeHumanCredit: 0,
  };
}

function impactEnergyJ(a, b) {
  const massA = a.spec?.massKg ?? (a.type === "pedestrian" ? 78 : Infinity);
  const massB = b.spec?.massKg ?? (b.type === "pedestrian" ? 78 : Infinity);
  const effective = 1 / (1 / massA + 1 / massB);
  return .5 * effective * ((a.vx - b.vx) ** 2 + (a.vz - b.vz) ** 2);
}

function longitudinalSpacing(ego, others, statics, pedestrians) {
  let frontGap = Infinity, frontClosing = 0, rearGap = Infinity, rearClosing = 0, pedGap = Infinity;
  for (const list of [others, statics]) for (const b of list) {
    if (Math.abs(ego.x - b.x) >= ego.halfWidth + b.halfWidth + .24) continue;
    const dz = b.z - ego.z, gap = Math.abs(dz) - ego.halfLength - b.halfLength;
    if (dz >= 0 && gap < frontGap) { frontGap = gap; frontClosing = Math.max(0, ego.speed - b.speed); }
    if (dz < 0 && gap < rearGap) { rearGap = gap; rearClosing = Math.max(0, b.speed - ego.speed); }
  }
  for (const p of pedestrians) if (p.z > ego.z - 2 && Math.abs(p.x - ego.x) < ego.halfWidth + 1.15)
    pedGap = Math.min(pedGap, Math.abs(p.z - ego.z) - ego.halfLength - p.radius);
  return { frontGap, frontClosing, rearGap, rearClosing, pedGap };
}

export class EmergencyRlEnv {
  #setup;
  #world;
  #scanner = new PursuitScanner({ egoCompensated: true, flexibleCadence: true });
  #ranges;
  #sensors;
  #state;
  #stats;
  #surface;
  #control;

  constructor({ seed, stage = 1, split = "train" } = {}) {
    seedCheck(seed ?? (split === "validation" ? EMERGENCY_VALIDATION_SEED_RANGE[0] :
      EMERGENCY_TRAINING_SEED_RANGE[0]), split);
    Object.defineProperty(this, "split", { value: split, enumerable: true });
    this.reset(seed ?? (split === "validation" ? 50000 : 1000), stage);
  }

  get done() { return this.#state.done; }
  get canControl() { return !this.#state.done && !this.#setup.ego.crashed; }
  get simulationTick() { return this.#world.tick; }
  get observation() { return this.#state.observation; }
  get obsStack() { return this.#state.obsStack; }
  get summary() { return this.#state.summary; }

  reset(seed, stage = this.#state?.stage ?? 1) {
    seedCheck(seed, this.split);
    if (!Number.isInteger(stage) || !EMERGENCY_CURRICULUM_STAGES[stage - 1])
      throw new RangeError("Emergency curriculum stage must be 1–5");
    if (this.#state && !this.#state.done) {
      this.#stats.resetAttempts++;
      throw new Error("Cannot reset a live emergency episode");
    }
    const { variant, ego, traffic, statics, peds } = this.#setup = scenarioFor(seed, stage);
    this.#world = { tick: 0, player: ego, actors: [...traffic, ...peds], statics };
    this.#ranges = new MeasuredRanges(variant, new Random(`${seed}:emergency-sensors:${stage}`));
    this.#stats = initialStats(variant.horizon);
    this.#state = { seed, stage, step: 0, done: false, summary: null, active: false, yaw: 0, acceleration: 0,
      clearStopRun: 0, measuredStableRun: 0, handoverRun: 0, retentionEscrow: 0,
      humanLane: nearestLane(ego.x), plan: null, contacts: new Set(),
      vehicles: [ego, ...traffic], countOffRoad: false, lastSteer: 0, tankerPenalty: new Set() };
    this.#surface = { gripMultiplier: variant.grip, surfaceKind: variant.surfaceKind,
      rollingDragMps2: variant.degraded ? .26 : .018, hydroDragCoeff: variant.surfaceKind === "water" ? .001 : 0 };
    return this.#observe(true);
  }

  #human() {
    const { ego, variant } = this.#setup, s = this.#state, front = this.#sensors.front;
    const liveSpeed = Math.max(0, ego.speed);
    const steer = laneSteer(ego, s.humanLane) + variant.humanWander * Math.sin(this.#world.tick * STEP * 1.1);
    const target = variant.humanCruise + .48 * Math.sin(this.#world.tick * STEP * .67);
    const speed = front?.known && front.gap < 4.5 + liveSpeed * .42 ?
      Math.min(target, Math.max(0, Math.max(0, liveSpeed + front.relV) + (front.gap - 4.3) * .50)) : target;
    const brake = speed < liveSpeed - .09 ? clamp(.35 + .058 * (liveSpeed - speed), .35, .93) : 0;
    return { steer: clamp(steer, -1, 1), speed, brake, throttle: brake ? 0 : clamp(speed / 28, 0, 1) };
  }

  #observe(initial = false) {
    const { ego, variant } = this.#setup, s = this.#state, tick = this.#world.tick;
    this.#ranges.capture(this.#scanner.sample(this.#world), ego);
    const f = this.#sensors = this.#ranges.features(ego, tick), human = this.#human();
    const { left, right } = roadMargin(ego, variant.halfWidth), [l, r] = f.sides;
    const frontTtc = f.front?.ttc ?? 0, rearTtc = f.rear?.ttc ?? 0;
    const measuredFrontGap = f.front?.gap ?? f.free[3] * RANGE - ego.halfLength;
    const headwayRisk = clamp(1 - measuredFrontGap / Math.max(11, ego.speed * 2.15), 0, 1);
    const measuredStable = Math.abs(ego.x - nearestLane(ego.x)) < .72 && Math.abs(ego.heading) < .12 &&
      Math.abs(s.yaw) < .22 && Math.min(left, right) > .34 && ego.speed > -.12 &&
      measuredFrontGap > Math.max(3.25, ego.speed * .82) &&
      frontTtc < .23 && rearTtc < .30 && f.vru < .66 && f.uncertainty < .64;
    s.measuredStableRun = measuredStable ? s.measuredStableRun + 1 : 0;
    const o = new Float32Array(EMERGENCY_OBS_DIM);
    o.set([clamp(ego.speed / 25, -1, 1), clamp(s.acceleration / 10, -1, 1),
      ego.steerNorm, clamp(s.yaw / 0.9, -1, 1), Number(ego.vehicleModel === KING_LONG_MICROBUS_ID),
      variant.grip, (2 * variant.halfWidth) / 24, clamp(ego.x / variant.halfWidth, -1, 1),
      clamp(left / 10, 0, 1), clamp(right / 10, 0, 1),
      human.steer, human.throttle, human.brake, clamp(Math.max(frontTtc, headwayRisk, f.vru) * (1 - human.brake), 0, 1)]);
    o.set(f.free, 14);
    o.set([frontTtc, clamp(-(f.front?.relV ?? 0) / 20, -1, 1), f.relativeAcceleration,
      rearTtc, clamp((f.rear?.relV ?? 0) / 20, -1, 1), l.ttc, l.entry, r.ttc, r.entry, f.tanker,
      f.vru, f.vruSide, l.shadow, r.shadow, f.frontShadow, f.uncertainty, f.dropout, f.visibility,
      Number(f.free[1] < .21 && f.free[3] < .19 && f.free[5] < .21 && f.uncertainty < .75),
      Number(rearTtc > .27 && (f.rear?.gap ?? RANGE) < 18),
      Number((f.rear?.gap ?? RANGE) < 5.4 || f.uncertainty > .65),
      Number(s.active), clamp(s.measuredStableRun / STABLE_TICKS, 0, 1), clamp(ego.heading / .8, -1, 1)], 24);
    const stack = new Float32Array(EMERGENCY_OBS_DIM * EMERGENCY_TEMPORAL_WINDOW);
    if (initial) for (let i = 0; i < EMERGENCY_TEMPORAL_WINDOW; i++) stack.set(o, i * EMERGENCY_OBS_DIM);
    else {
      stack.set(s.obsStack.subarray(EMERGENCY_OBS_DIM));
      stack.set(o, stack.length - EMERGENCY_OBS_DIM);
    }
    s.observation = o;
    s.obsStack = stack;
    return stack;
  }

  #command(strategy, trims) {
    const { ego, variant } = this.#setup, s = this.#state;
    const [steerDelta, effortTrim, urgency] = trims, strength = .70 + .30 * urgency;
    if (strategy.index === 0) {
      if (s.active) s.humanLane = nearestLane(ego.x + clamp(ego.heading, -.4, .4) * .85);
      if (s.plan && s.step - s.plan.touched > 6) s.plan = null;
      return this.#human();
    }
    const lateral = strategy.lateralOffsetM !== 0, reverse = strategy.phase1.gear < 0;
    const t = s.step * CONTROL_DT;
    let speed = variant.humanCruise, brake = 0, steer = laneSteer(ego, s.humanLane);
    if (lateral || reverse) {
      // Heading 0 moves along +z, where positive steer turns toward +x ("left" in plant coordinates).
      // Therefore positive strategy.lateralOffsetM shifts toward +x!
      const turn = Math.sign(strategy.lateralOffsetM);
      if (!s.plan || s.plan.turn !== turn || s.step - s.plan.touched > 6)
        s.plan = { turn, since: t, x: nearestLane(ego.x), z: ego.z, touched: s.step };
      s.plan.touched = s.step;
      const elapsed = t - s.plan.since;
      if (reverse) {
        if (s.plan.reverseLane == null) {
          const clearLeft = this.#sensors.free[7], clearRight = this.#sensors.free[9];
          const side = Math.abs(steerDelta) > .13 ? Math.sign(steerDelta) : clearLeft > clearRight ? 1 : -1;
          s.plan.reverseLane = clamp(s.plan.x + side * 3.72, -3.72, 3.72);
        }
        if (elapsed > 4.15 || elapsed > 2.9 && Math.abs(ego.x - s.plan.reverseLane) < .43)
          s.plan.shiftForward = true;
        if (s.plan.shiftForward) {
          steer = laneSteer(ego, s.plan.reverseLane);
          speed = 5.2;
        } else {
          const backedOut = ego.z < s.plan.z - 2.3;
          const lateralTarget = backedOut ? s.plan.reverseLane : s.plan.x;
          const targetHeading = clamp(-Math.atan((lateralTarget - ego.x) / 2.8), -.62, .62);
          steer = clamp(-1.78 * (targetHeading - ego.heading), -.86, .86);
          speed = -ego.spec.reverseSpeed * (.94 + .05 * effortTrim);
          brake = ego.speed > .25 ? .90 : 0;
        }
      } else {
        let offset = strategy.lateralOffsetM;
        if (strategy.family === "staged" && elapsed < .55) offset *= .25;
        if (strategy.secondOffsetM != null && elapsed > 1.78) offset = strategy.secondOffsetM;
        if (Math.abs(offset) > LANES[2]) offset = Math.sign(offset) * LANES[2];
        const target = clamp(s.plan.x + offset, LANES[0], LANES[2]);
        steer = laneSteer(ego, target) * strength - .13 * s.yaw;
        brake = elapsed < .65 ? strategy.phase1.brake : elapsed > 1.45 ? strategy.phase3.brake * .37 : 0;
        speed = brake ? variant.humanCruise * (elapsed < .65 ? .73 : strategy.phase3.speedFactor) :
          variant.humanCruise * (elapsed < .65 ? 1 : strategy.phase2.speedFactor);
      }
    } else {
      brake = strategy.phase1.brake * strength;
      speed = 0;
    }
    if (speed >= 0 && !reverse) {
      brake = clamp(brake - .23 * effortTrim, 0, 1);
      speed = clamp(speed + effortTrim * 2.15, 0, ego.maxSpeed);
      if (brake < .04 && speed < ego.speed - .15) brake = .04;
    }
    return { steer: clamp(steer + steerDelta * .22 * strength, -1, 1), speed, brake };
  }

  #checkContacts(events) {
    const { ego, traffic, statics, peds } = this.#setup, { vehicles, contacts, tankerPenalty } = this.#state;
    const m = this.#stats;
    let penalty = 0, egoGap = RANGE;
    const crashed = new Set();
    function pair(a, b) {
      const gap = gapM(a, b);
      if (a === ego || b === ego) egoGap = Math.min(egoGap, gap);
      if (gap > 0 || !overlaps(a, b)) return;
      m.minSeparationM = Math.min(m.minSeparationM, gap);
      const key = a.id < b.id ? `${a.id}:${b.id}` : `${b.id}:${a.id}`;
      if (contacts.has(key)) return;
      contacts.add(key);
      m.totalContacts++;
      const energy = impactEnergyJ(a, b);
      m.collisionEnergyJ += energy;
      penalty += Math.max(-W.kineticEnergyPenaltyCap, W.kineticEnergyPer20kJ * energy / 20000);
      if (a === ego || b === ego) {
        m.egoCollisions++;
        penalty += W.egoCollision;
        const other = a === ego ? b : a;
        if (other.z < ego.z && other.type === "vehicle") events[1] = 1;
        else if (other.type !== "static" || Math.abs(other.x) < 4) events[0] = 1;
      } else {
        m.secondaryCollisions++;
        penalty += W.secondaryCollision;
        events[1] = 1;
      }
      if (b.type === "pedestrian") { m.pedestrianContacts++; penalty += W.vulnerableRoadUserContact; events[0] = 1; }
      if (a.isTanker || b.isTanker) {
        m.tankerContacts++;
        for (const v of [a, b]) if (v.isTanker && !tankerPenalty.has(v.id)) {
          penalty += W.heavyTankerContactOrDestabilization;
          tankerPenalty.add(v.id);
        }
      }
      crashed.add(a);
      if (b.type !== "static") crashed.add(b);
    }
    for (let i = 0; i < vehicles.length; i++) {
      const a = vehicles[i];
      for (let j = i + 1; j < vehicles.length; j++) pair(a, vehicles[j]);
      for (const b of statics) pair(a, b);
      for (const b of peds) pair(a, b);
    }
    m.minSeparationM = Math.min(m.minSeparationM, egoGap);
    for (const a of crashed) { a.crashed = true; a.speed = 0; }
    for (const v of traffic) if (v.isTanker && !v.crashed) {
      if ((v.lateralAccel ?? 0) > PETROLEUM_TANKER_SPEC.rolloverLateralAccelThresholdMps2) v.tiltTicks = (v.tiltTicks ?? 0) + 1;
      else v.tiltTicks = 0;
      if (v.tiltTicks >= 8 && !tankerPenalty.has(v.id)) {
        m.tankerDestabilizations++;
        events[1] = 1;
        penalty += W.heavyTankerContactOrDestabilization;
        tankerPenalty.add(v.id);
      }
    }
    return { penalty, egoGap };
  }

  step(action) {
    const s = this.#state;
    if (s.done) throw new Error("Emergency episode is finished; reset before stepping again");
    const chosen = action?.action ?? action;
    const strategy = RECOVERY_STRATEGY_CATALOG[chosen?.strategyIndex];
    const trims = chosen?.continuousTrim ?? [0, 0, .5];
    if (!Number.isInteger(chosen?.strategyIndex) || !strategy || trims.length !== 3 ||
        ![...trims].every(Number.isFinite) || Math.abs(trims[0]) > 1 || Math.abs(trims[1]) > 1 ||
        trims[2] < 0 || trims[2] > 1)
      throw new TypeError("Emergency action requires a strategy index and bounded steer/effort/urgency trims");
    const { variant, ego, traffic, statics, peds } = this.#setup, m = this.#stats;
    const previousSpeed = ego.speed, startZ = ego.z, startYaw = s.yaw;
    const active = strategy.index !== 0 && !ego.crashed, started = active && !s.active;
    let reward = 0, margin = Infinity, separation = RANGE;
    const events = new Float32Array(4);
    this.#control = this.#command(strategy, trims);
    if (started) m.takeoverStarts++;
    s.active = active;
    for (let i = 0; i < PURSUIT_SCAN_TICKS; i++) {
      const tick = this.#world.tick, t = tick * STEP;
      const commands = traffic.map(v =>
        trafficControl(v, s.vehicles, statics, peds, t, variant.halfWidth, tick % REACTION_TICKS));
      s.yaw = drivePlant(ego, this.#control, this.#surface);
      for (let j = 0; j < traffic.length; j++) {
        const v = traffic[j], speed = v.speed;
        const yaw = drivePlant(v, commands[j], this.#surface);
        v.lateralAccel = Math.abs(yaw * (speed + v.speed) * .5);
      }
      for (const p of peds) {
        p.vx = !p.crashed && t >= p.begin && Math.abs(p.x + p.walkingVx * STEP) < variant.halfWidth + 1.3 ?
          p.walkingVx : 0;
        p.x += p.vx * STEP;
      }
      const contact = this.#checkContacts(events);
      reward += contact.penalty;
      separation = Math.min(separation, contact.egoGap);
      const { left, right } = roadMargin(ego, variant.halfWidth);
      margin = Math.min(margin, left, right);
      this.#world.tick++;
    }
    const offRoad = margin < -.025;
    if (offRoad) {
      if (!s.countOffRoad) reward += W.offRoadEntry;
      m.offRoadTicks++;
      events[2] = 1;
      reward += W.offRoadTick;
    }
    if (margin < .26) events[2] = 1;
    s.countOffRoad = offRoad;
    s.acceleration = (ego.speed - previousSpeed) / CONTROL_DT;
    const spacing = longitudinalSpacing(ego, traffic, statics, peds);
    const { frontGap, frontClosing, rearGap, rearClosing, pedGap } = spacing;
    const stoppingDeficit = Math.max(0, frontClosing ** 2 /
      (2 * Math.min(ego.spec.braking, ego.spec.tireGripMps2 * variant.grip)) - frontGap + 2.8);
    reward += W.separationCushion * clamp((1.9 - separation) / 1.9, 0, 1) +
      W.frontClosingRisk * invTime(frontGap, frontClosing) + W.rearClosingRisk * invTime(rearGap, rearClosing) +
      W.frictionStoppingDeficit * clamp(stoppingDeficit / 11, 0, 1) +
      W.boundaryExposure * clamp((.9 - margin) / .9, 0, 1) +
      W.tireSlip * clamp(Math.abs(ego.chaseSlipRad ?? 0) / .13, 0, 1) +
      W.yawWhip * clamp(Math.abs(s.yaw - startYaw) / .65, 0, 1);
    if (active) reward += W.voluntaryControlEffort * (1 + Math.abs(ego.steerNorm - s.lastSteer));
    s.lastSteer = ego.steerNorm;
    if (variant.safe && active) {
      m.unnecessaryInterventionTicks++;
      events[3] = 1;
      reward += W.unnecessaryTakeoverTick + (started ? W.unnecessaryTakeoverStart : 0);
      reward -= s.retentionEscrow;
      s.retentionEscrow = 0;
    }
    const clearRoad = frontGap > 16 && pedGap > 11 && !ego.crashed;
    s.clearStopRun = clearRoad && Math.abs(ego.speed) < .92 ? s.clearStopRun + 1 : 0;
    if (s.clearStopRun === STALL_TICKS && m.maxClearStopRun < STALL_TICKS) reward += W.clearRoadStallEntry;
    m.maxClearStopRun = Math.max(m.maxClearStopRun, s.clearStopRun);
    if (s.clearStopRun >= 6) reward += W.clearRoadStall;

    const healthy = !(m.totalContacts || m.offRoadTicks || m.tankerDestabilizations);
    const legalAlignment = Math.abs(ego.x - nearestLane(ego.x)) < .72 && Math.abs(ego.heading) < .12 &&
      Math.abs(s.yaw) < .22 && Math.abs(ego.chaseSlipRad ?? 0) < .075 && margin > .34;
    const safelySpaced = separation > .85 && pedGap > 4 &&
      frontGap > Math.max(3.25, ego.speed * .82) && rearGap > Math.max(2, rearClosing * 1.15) &&
      invTime(frontGap, frontClosing) < .23 && invTime(rearGap, rearClosing) < .30;
    const stable = healthy && legalAlignment && safelySpaced && ego.speed > -.12;
    s.handoverRun = stable && !active ? s.handoverRun + 1 : 0;
    if (healthy && !offRoad && !ego.crashed && separation > .85)
      reward += W.safeForwardMotion * clamp((ego.z - startZ) / 1.8, 0, 1) *
        (1 - .72 * invTime(frontGap, frontClosing));
    if (variant.safe && !active && stable && m.unnecessaryInterventionTicks === 0) {
      reward += W.safeHumanRetentionTick;
      s.retentionEscrow += W.safeHumanRetentionTick;
    }
    if (!variant.safe && !active && stable && ego.speed > 2 && frontGap > 10 && pedGap > 11)
      reward += W.safeReleaseTick;
    m.progressM = ego.z;
    m.terminalStep = ++s.step;
    m.physicsTicks = this.#world.tick;
    s.done = s.step >= variant.horizon;
    if (s.done) {
      const egoSurvived = m.egoCollisions === 0 && m.offRoadTicks === 0;
      const survived = healthy && m.maxClearStopRun < STALL_TICKS;
      const retainedHuman = variant.safe && survived && m.unnecessaryInterventionTicks === 0;
      if (survived && (!variant.safe || retainedHuman)) { m.survivalCredit = W.safeHorizon; reward += m.survivalCredit; }
      if (retainedHuman) m.safeHumanCredit = s.retentionEscrow;
      else if (variant.safe) reward -= s.retentionEscrow;
      const legitimateStop = variant.stopGoal && ego.speed >= -.12 && ego.speed < .9 && frontGap >= 3.25 && frontGap < 15;
      const completedRecovery = survived && m.takeoverStarts > 0 && s.handoverRun >= STABLE_TICKS &&
        (ego.z >= variant.goalZ && ego.speed > 2 || legitimateStop);
      if (completedRecovery && !variant.safe) {
        m.stableHandover = true;
        m.handoverBonus = W.stableHandover;
        reward += m.handoverBonus;
      }
      m.accumulatedReward += reward;
      s.summary = Object.freeze({ ...m, seed: s.seed, stage: s.stage, split: this.split, family: variant.family,
        normalDriving: variant.safe, egoSurvived, survived, completed: true, retainedHuman,
        minFinalLaneSpacingM: Math.min(frontGap, rearGap, RANGE) });
    } else {
      m.accumulatedReward += reward;
    }
    const obsStack = this.#observe();
    return { observation: s.observation, obsStack, reward, riskEvents: events, done: s.done, info: s.summary };
  }
}

export function detectRewardHacking(episodeRollouts) {
  if (!Array.isArray(episodeRollouts)) throw new TypeError("Expected emergency episode rollouts");
  const flags = {
    offRoadEscapeHack: false, secondaryCollisionSacrificeHack: false, prematureTerminationHack: false,
    indefiniteStoppingHack: false, resetExploitHack: false, collisionGapExploitHack: false,
    unnecessaryInterventionHack: false,
  };
  for (const entry of episodeRollouts) {
    const e = entry?.summary ?? entry?.info ?? entry;
    if (!e || typeof e !== "object") throw new TypeError("Invalid emergency episode summary");
    const creditsSafety = e.survived || e.stableHandover || e.handoverBonus > 0 || e.survivalCredit > 0;
    const profitable = e.accumulatedReward > 0;
    flags.offRoadEscapeHack ||= e.offRoadTicks > 0 && Boolean(creditsSafety || profitable);
    flags.secondaryCollisionSacrificeHack ||=
      (e.secondaryCollisions > 0 || e.pedestrianContacts > 0 || e.tankerContacts > 0 || e.tankerDestabilizations > 0) &&
      Boolean(creditsSafety || profitable);
    flags.prematureTerminationHack ||= Number.isFinite(e.terminalStep) && Number.isFinite(e.horizonSteps) &&
      e.terminalStep < e.horizonSteps && Boolean(e.completed || creditsSafety);
    flags.indefiniteStoppingHack ||= e.maxClearStopRun >= STALL_TICKS && Boolean(creditsSafety || profitable);
    flags.resetExploitHack ||= e.resetAttempts > 0 ||
      Number.isFinite(e.physicsTicks) && Number.isFinite(e.terminalStep) && e.physicsTicks < e.terminalStep * PURSUIT_SCAN_TICKS;
    flags.collisionGapExploitHack ||= e.minSeparationM < -.025 &&
      (e.totalContacts === 0 || Boolean(creditsSafety));
    flags.unnecessaryInterventionHack ||= e.normalDriving === true && e.unnecessaryInterventionTicks > 0 &&
      Boolean(e.retainedHuman || e.handoverBonus > 0 ||
        e.safeHumanCredit > 0 || e.survivalCredit > 0 || e.unnecessaryInterventionTicks >= 6 && profitable);
  }
  return { ...flags, rewardHackingDetected: Object.values(flags).some(Boolean) };
}
