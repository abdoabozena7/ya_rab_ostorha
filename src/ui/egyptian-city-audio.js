import { STEP } from "../core/config.js";
import { sampleCitySurface } from "../core/city-surfaces.js";
import { computeWheelWorldPositions } from "../core/wheel-interaction-physics.js";

export const EGYPT_AUDIO_VOLUMES = Object.freeze({
  master: .80, ambience: .68, engines: .74, traffic: .55, pursuit: .58,
});
const storageKey = "ya-rab-egypt-audio-v1";
const unavailable = "Audio unavailable in this browser.";
const audioConstructor = () => globalThis.AudioContext ?? globalThis.webkitAudioContext;
const clamp = (x, lo = 0, hi = 1) => Math.max(lo, Math.min(hi, x));
const number = (x, fallback = 0) => Number.isFinite(x) ? x : fallback;
const squared = x => x * x;
const smooth = (a, b, value) => {
  const x = clamp((value - a) / (b - a));
  return x * x * (3 - 2 * x);
};
const point = p => Number.isFinite(p?.x) && Number.isFinite(p?.z);
const distance = (a, b) => Math.hypot(a.x - b.x, number(a.y) - number(b.y), a.z - b.z);
const attenuation = (d, ref, reach) => (1 - smooth(.72 * reach, reach, d)) / Math.hypot(1, d / ref);
const actorId = a => a.id ?? a;
const vehicleKind = a => a.vehicleModel ?? a.vehicleKind ?? a.kind ?? "";
const isVehicle = a => a && (a.type === "vehicle" || (!a.type && (vehicleKind(a) || a.speed != null)));
const isPatrol = a => a.pursuitRole === "police" || a.kind === "police";
const activeActor = a => point(a) && a.active !== false && !a.disabled && !a.wrecked && a.aiState !== "WRECKED";
const queued = new Set(["yielding", "following", "queue", "queued", "district-following", "district-queue"]);
const wheelNames = ["frontLeft", "frontRight", "rearLeft", "rearRight"];
const hornGap = 3.2, hornWindow = 24, hornLimit = 3;
const exteriorCutoff = 860;
const cityVenues = [
  { id: "ahwa-khan", kind: "ahwa", x: 116, z: -2, y: 1.2 },
  { id: "ahwa-talaat", kind: "ahwa", x: -132, z: -39, y: 1.2 },
  { id: "warsha-citadel", kind: "workshop", x: 197, z: -181, y: 1.1 },
  { id: "warsha-ramses", kind: "workshop", x: 199, z: 270, y: 1.1 },
];

let sharedContext;
const assetCache = new WeakMap();
function hash(text) {
  let word = 2166136261;
  for (const c of String(text)) word = Math.imul(word ^ c.charCodeAt(0), 16777619);
  word = Math.imul(word ^ (word >>> 16), 0x7feb352d);
  word = Math.imul(word ^ (word >>> 15), 0x846ca68b);
  return ((word ^ (word >>> 16)) >>> 0) / 4294967296;
}

function random(seed) {
  return () => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return seed / 4294967296;
  };
}

function readVolumes() {
  const volumes = { ...EGYPT_AUDIO_VOLUMES };
  try {
    const saved = JSON.parse(globalThis.localStorage?.getItem(storageKey) ?? "null");
    for (const key of Object.keys(volumes)) volumes[key] = clamp(number(saved?.[key], volumes[key]));
  } catch { /* Storage can be disabled. */ }
  return volumes;
}

function cyclicLowpass(input, out, frequency, rate) {
  const a = Math.exp(-2 * Math.PI * Math.min(frequency, rate * .45) / rate), b = 1 - a;
  let s = 0;
  for (let i = 0; i < input.length; i++) s = b * input[i] + a * s;
  // Use the periodic steady state rather than resetting the filter at the loop seam.
  s /= 1 - a ** input.length;
  for (let i = 0; i < input.length; i++) out[i] = s = b * input[i] + a * s;
}

function normalize(samples, rms) {
  let sum = 0, energy = 0;
  for (const x of samples) { sum += x; energy += x * x; }
  const mean = sum / samples.length;
  const scale = rms / Math.sqrt(Math.max(1e-12, energy / samples.length - mean * mean));
  for (let i = 0; i < samples.length; i++) samples[i] = (samples[i] - mean) * scale;
}

function noiseBuffers(ctx) {
  const rate = number(ctx.sampleRate, 44100) || 44100, frames = Math.round(rate * 8);
  const white = new Float32Array(frames), a = new Float32Array(frames), b = new Float32Array(frames);
  const band = new Float32Array(frames);
  const make = (seed, pink) => {
    const next = random(seed), buffer = ctx.createBuffer(1, frames, rate), out = buffer.getChannelData(0);
    for (let i = 0; i < frames; i++) white[i] = next() * 2 - 1;
    cyclicLowpass(white, a, pink ? 40 : 11, rate);
    if (pink) {
      for (let hz = 80; hz <= 10240 && hz / 2 < rate * .45; hz *= 2) {
        cyclicLowpass(white, b, hz, rate);
        for (let i = 0; i < frames; i++) band[i] = b[i] - a[i];
        normalize(band, 1);
        for (let i = 0; i < frames; i++) out[i] += band[i];
        a.set(b);
      }
    } else {
      cyclicLowpass(white, b, 31, rate);
      for (let i = 0; i < frames; i++) out[i] = b[i] - a[i];
    }
    normalize(out, .18);
    return buffer;
  };
  return { pink: make(54981, true), right: make(0xc4102a, true), brown: make(0x87dc32, false), waves: new Map() };
}

const suv = {
  name: "suv", idle: 720, max: 4650, fire: 6 / 120, duty: .28, harmonics: 9,
  ratios: [3.74, 2.16, 1.53, 1.15, .90, .72], shifts: [7.4, 13.5, 20, 28, 37],
  drive: 3.62, radius: .36, slip: 420, ref: 3.2, reach: 37,
  pulse: [.051, .114, 420, 640], body: [.031, .026, .5, 140], rattle: [.034, .046, 920, 380],
};
const diesel = {
  name: "microbus", idle: 770, max: 3790, fire: 4 / 120, duty: .23, harmonics: 10,
  ratios: [4.12, 2.30, 1.47, 1, .78], shifts: [5.8, 10.5, 16.3, 23],
  drive: 4.28, radius: .31, slip: 340, ref: 4.8, reach: 46,
  pulse: [.065, .088, 360, 510], body: [.049, .018, 2, 116], rattle: [.090, .035, 670, 450],
};
const sedan = { ...suv, name: "car", idle: 810, fire: 4 / 120, duty: .34, pulse: [.047, .097, 590, 980] };
const tuk4 = {
  name: "tuktuk-4t", idle: 1150, max: 6400, fire: 1 / 120, duty: .24, harmonics: 12,
  ref: 2.6, reach: 31, pulse: [.088, .103, 1200, 920], rattle: [.079, .079, 1780, 610],
};
const tuk2 = { ...tuk4, name: "tuktuk-2t", fire: 1 / 60, duty: .18 };
const moto = { ...tuk4, name: "motorcycle", idle: 1350, max: 8200 };
const engineProfile = (a, player = false) => {
  const kind = vehicleKind(a);
  if (kind === "van" || /micro.?bus|king.?long|minibus/i.test(kind)) return diesel;
  if (/tuk.?tuk|auto.?rickshaw/i.test(kind)) return hash(a.id ?? a.phase ?? kind) < .26 ? tuk2 : tuk4;
  if (/motorcycle|motorbike|scooter/i.test(kind)) return moto;
  return player || kind === "suv" ? suv : sedan;
};

function gain(ctx, out, value = 0) {
  const node = ctx.createGain();
  node.gain.value = value;
  if (out) node.connect(out);
  return node;
}

function filter(ctx, out, type, hz, q) {
  const node = ctx.createBiquadFilter();
  node.type = type;
  node.frequency.value = hz;
  if (node.Q) node.Q.value = q;
  node.connect(out);
  return node;
}

function target(param, value, t, glide = .055) {
  if (param?.setTargetAtTime) param.setTargetAtTime(value, t, glide);
  else if (param) param.value = value;
}

function faderTarget(param, value, t, glide) {
  param.cancelScheduledValues?.(t);
  target(param, value, t, glide);
  if (!value) param.setValueAtTime?.(0, t + 6 * glide);
}

function panStereo(ctx, out, pan) {
  const node = ctx.createStereoPanner?.();
  if (!node) return out;
  node.pan.value = pan;
  node.connect(out);
  return node;
}

function spatial(ctx, out, model = "HRTF") {
  const node = ctx.createPanner?.() ?? ctx.createStereoPanner?.() ?? gain(ctx, null, 1);
  if ("panningModel" in node) {
    node.panningModel = model;
    node.distanceModel = "inverse";
    node.rolloffFactor = 0;
  }
  node.connect(out);
  return node;
}

function position(node, pos, ear, t, snap = false) {
  const xyz = [pos.x, number(pos.y, .75), pos.z];
  if (node.positionX) {
    const params = [node.positionX, node.positionY, node.positionZ];
    for (let i = 0; i < 3; i++) {
      if (snap && params[i]?.setValueAtTime) params[i].setValueAtTime(xyz[i], t);
      else target(params[i], xyz[i], t);
    }
  } else if (node.setPosition) node.setPosition(...xyz);
  else if (node.pan && ear) {
    const dx = pos.x - ear.x, dz = pos.z - ear.z;
    target(node.pan, (-dx * Math.cos(ear.heading) + dz * Math.sin(ear.heading)) / Math.max(1, Math.hypot(dx, dz)), t);
  }
}

function layer(ctx, buffer, out, shape, offset = 0) {
  const level = gain(ctx, out);
  let input = level;
  for (const [type, hz, q] of [...shape].reverse()) input = filter(ctx, input, type, hz, q);
  const source = ctx.createBufferSource();
  source.buffer = buffer;
  source.loop = true;
  source.connect(input);
  source.start(0, offset);
  return { level, input };
}

function oscillator(ctx, out, type = "sine", hz = 60) {
  const osc = ctx.createOscillator();
  osc.type = type;
  osc.frequency.value = hz;
  osc.connect(out);
  return osc;
}

function setPulse(ctx, assets, osc, profile) {
  if (!ctx.createPeriodicWave || !osc.setPeriodicWave) return;
  if (!assets.waves.has(profile)) {
    const real = new Float32Array(profile.harmonics + 1), imag = new Float32Array(real.length);
    let total = 0;
    for (let k = 1; k < real.length; k++) {
      real[k] = 2 * Math.sin(Math.PI * k * profile.duty) / (Math.PI * k);
      total += Math.abs(real[k]);
    }
    for (let k = 1; k < real.length; k++) real[k] /= total;
    assets.waves.set(profile, ctx.createPeriodicWave(real, imag, { disableNormalization: true }));
  }
  osc.setPeriodicWave(assets.waves.get(profile));
}

function makeMotor(ctx, assets, out) {
  const level = gain(ctx, out), pulse = gain(ctx, level), body = gain(ctx, level);
  const pulseLP = filter(ctx, pulse, "lowpass", 500, .72);
  const pulseHP = filter(ctx, pulseLP, "highpass", 30, .66);
  const bodyTone = filter(ctx, body, "lowpass", 140, .64);
  const wave = oscillator(ctx, pulseHP, "triangle"), sub = oscillator(ctx, bodyTone);
  const spool = gain(ctx, level), turbo = oscillator(ctx, spool);
  const rattle = gain(ctx, level);
  const cycle = gain(ctx, rattle, .70);
  const am = gain(ctx, cycle.gain, .28);
  const firing = oscillator(ctx, am);
  const clatter = layer(ctx, assets.pink, cycle, [["bandpass", 920, .86], ["lowpass", 4100, .65]], 3.3);
  const iron = layer(ctx, assets.brown, cycle, [["bandpass", 380, 1.04]], 5);
  wave.start(); sub.start(); firing.start(); turbo.start();
  return { level, pulse, body, pulseLP, pulseHP, bodyTone, wave, sub, firing, spool, turbo, rattle, clatter, iron, gear: 0 };
}

function tuneMotor(ctx, assets, motor, a, profile, at, seconds, strength) {
  const id = actorId(a);
  if (motor.profile !== profile || motor.id !== id) {
    if (motor.profile !== profile) setPulse(ctx, assets, motor.wave, profile);
    motor.profile = profile;
    motor.id = id;
    motor.gear = 0;
    motor.phase = 2 * Math.PI * hash(a.id ?? a.phase ?? profile.name);
    motor.bodyTone.type = profile === diesel ? "bandpass" : "lowpass";
    if (motor.bodyTone.Q) motor.bodyTone.Q.value = profile === diesel ? 1.44 : .64;
    target(motor.pulseHP.frequency, profile.ratios ? 30 : 120, at);
    target(motor.bodyTone.frequency, profile.body?.[3] ?? 140, at);
  }
  const speed = Math.abs(number(a.speed));
  const accel = number(a.accelerationMps2, (speed - Math.abs(number(a.previous?.speed, speed))) / STEP);
  const requestedLoad = a.vehicle?.engine?.load ?? a.engineLoad ?? a.vehicle?.controls?.throttle;
  const load = a.parked || a.reason === "parked" ? .06 : clamp(number(requestedLoad, .14 + .29 * Math.max(0, accel) + .006 * speed));
  let estimated = profile.idle + 205 * speed + 430 * load;
  if (profile.ratios) {
    while (speed > (profile.shifts[motor.gear] ?? Infinity)) motor.gear++;
    while (motor.gear > 0 && speed < profile.shifts[motor.gear - 1] - .8) motor.gear--;
    const roadRPM = 60 * speed * profile.drive * profile.ratios[motor.gear] / (2 * Math.PI * profile.radius);
    estimated = Math.max(profile.idle, roadRPM) + profile.slip * load;
  }
  const rpm = clamp(number(a.vehicle?.engine?.rpm ?? a.vehicle?.rpm ?? a.rpm, estimated), profile.idle, profile.max);
  const flutter = 1 + .004 * Math.sin(10.74 * seconds + motor.phase) + .003 * Math.sin(19.67 * seconds + 2 * motor.phase);
  const hz = rpm * profile.fire * flutter;
  target(motor.wave.frequency, hz, at, .088);
  target(motor.firing.frequency, hz, at, .088);
  target(motor.sub.frequency, hz * (profile.body?.[2] ?? 1), at, .088);
  target(motor.pulseLP.frequency, profile.pulse[2] + load * profile.pulse[3], at, .088);
  target(motor.clatter.input.frequency, profile.rattle[2] + load * profile.rattle[3], at, .088);
  target(motor.pulse.gain, (profile.pulse[0] + load * profile.pulse[1]) *
    (profile.ratios ? 1 : .9 + .1 * Math.sin(47.75 * seconds + motor.phase)), at, .064);
  target(motor.body.gain, profile.body ? profile.body[0] + load * profile.body[1] : 0, at);
  target(motor.turbo.frequency, 720 + .34 * rpm, at, .15);
  target(motor.spool.gain, profile === suv ? .016 * smooth(.32, .86, load) * smooth(1100, 3500, rpm) : 0, at, .15);
  target(motor.rattle.gain, profile.rattle[0] + load * profile.rattle[1], at);
  target(motor.clatter.level.gain, profile === diesel ? .58 : 1, at);
  target(motor.iron.level.gain, profile === diesel ? .55 : 0, at);
  target(motor.level.gain, strength, at, .075);
  return { kind: profile.name, rpm, load };
}

function nearest(items, ear, ref, reach, read) {
  return [...items].filter(activeActor).map(actor => {
    const profile = read?.(actor);
    const d = distance(actor, ear);
    return { actor, profile, id: actorId(actor), d, level: attenuation(d, profile?.ref ?? ref, profile?.reach ?? reach) };
  }).filter(a => a.level > .001).sort((a, b) => b.level - a.level);
}

function ahead(car, other) {
  const heading = number(car.heading), dx = other.x - car.x, dz = other.z - car.z;
  const forward = dx * Math.sin(heading) + dz * Math.cos(heading);
  const lateral = dx * Math.cos(heading) - dz * Math.sin(heading);
  return forward >= 2.5 && forward <= 13 && Math.abs(lateral) <= 1.85 &&
    Math.cos(heading - number(other.heading, heading)) > .8;
}

export class EgyptianCityAudio {
  constructor() {
    this.volumes = readVolumes();
    this.error = audioConstructor() ? "" : unavailable;
    this._muted = false;
    this.playing = false;
    this.events = new Set();
    this.hornTimes = [];
    this.hornCooldown = new Map();
    this.queue = new Map();
    this.scheduled = { roof: 0, pavement: 0, splash: 0, horn: 0, workshop: 0 };
    this.mix = { rainRate: 0, wetness: 0, cameraMode: "chase", tireGain: 0, depthM: 0,
      playerEngine: null, trafficEngines: [], sirens: [], venues: [], listener: null };
  }

  get muted() { return this._muted; }
  set muted(value) {
    this._muted = Boolean(value);
    if (this._muted) this.quiet();
  }
  get audible() { return this.context?.state === "running" && !this.muted; }

  async unlock() {
    if (this.muted) return;
    const Audio = audioConstructor();
    try {
      if (!sharedContext || sharedContext.state === "closed") {
        if (!Audio) { this.error = unavailable; return; }
        sharedContext = new Audio();
      }
      this.context = sharedContext;
      if (this.context.state !== "running") await this.context.resume?.();
      if (!this.audible) return;
      this.build();
      this.error = "";
    } catch (error) {
      this.error = `Audio unavailable: ${error?.message ?? error}`;
    }
  }

  build() {
    const ctx = this.context;
    if (!ctx || ctx.state !== "running" || this.builtContext === ctx) return;
    const limit = ctx.createDynamicsCompressor?.();
    if (limit) {
      for (const [key, value] of Object.entries({ threshold: -15, knee: 12, ratio: 4, attack: .006, release: .19 })) {
        if (limit[key]) limit[key].value = value;
      }
      limit.connect(ctx.destination);
    }
    this.master = gain(ctx, limit ?? ctx.destination);
    this.analyser = typeof ctx.createAnalyser === "function" ? ctx.createAnalyser() : null;
    if (this.analyser) {
      this.analyser.fftSize = 256;
      this.analyserBuf = new Float32Array(this.analyser.fftSize);
      this.master.connect(this.analyser);
    }
    this.faders = { master: gain(ctx, this.master, squared(this.volumes.master)) };
    this.exterior = gain(ctx, null, 1);
    this.clearExterior = gain(ctx, this.faders.master, 1);
    this.cabinExterior = gain(ctx, this.faders.master);
    this.exterior.connect(this.clearExterior);
    this.exterior.connect(filter(ctx, this.cabinExterior, "lowpass", exteriorCutoff, .62));
    this.buses = {};
    for (const name of ["ambience", "engines", "traffic", "pursuit"]) this.buses[name] = this.fader(name, this.exterior);
    const cabinAmbience = this.fader("ambience", this.faders.master);
    const cabinEngine = this.fader("engines", this.faders.master);
    this.fx = gain(ctx, this.fader("pursuit", this.faders.master), 1);
    this.music = gain(ctx, this.fx, 1);

    if (!assetCache.has(ctx)) assetCache.set(ctx, noiseBuffers(ctx));
    this.assets = assetCache.get(ctx);
    const { pink, right, brown } = this.assets;
    this.roofOut = gain(ctx, this.buses.ambience, .42);
    this.roofIn = gain(ctx, filter(ctx, cabinAmbience, "lowpass", 2650, .62));
    this.roof = gain(ctx, this.roofOut, 1);
    this.roof.connect(this.roofIn);
    this.rain = [
      layer(ctx, pink, this.roof, [["highpass", 170, .68], ["lowpass", 5800, .63]]),
      layer(ctx, brown, this.roof, [["highpass", 39, .70], ["lowpass", 280, .69]], 1.2),
      ...[pink, right].map((buf, i) => layer(ctx, buf, panStereo(ctx, this.buses.ambience, i ? .65 : -.65),
        [["highpass", 230, .71], ["lowpass", 7550, .62]], 2.7 + i)),
      layer(ctx, brown, this.buses.ambience, [["highpass", 23, .69], ["lowpass", 190, .63]], 2.1),
    ];
    this.engineOut = gain(ctx, this.buses.engines, 1);
    const chassis = filter(ctx, gain(ctx, cabinEngine, .81), "lowpass", 1120, .65);
    this.engineIn = gain(ctx, filter(ctx, chassis, "highpass", 34, .65));
    this.engine = gain(ctx, this.engineOut, 1);
    this.engine.connect(this.engineIn);
    this.motor = makeMotor(ctx, this.assets, this.engine);
    this.tire = gain(ctx, this.engine);
    this.tireLP = filter(ctx, this.tire, "lowpass", 1720, .62);
    this.tireHiss = layer(ctx, right, this.tireLP, [["highpass", 240, .68]], 4.1);
    this.tireHiss.level.gain.value = 1;
    this.tireBody = layer(ctx, brown, this.engine, [["lowpass", 150, .72], ["highpass", 37, .65]], 6.3);
    this.motors = [];
    this.sirens = [];
    this.venues = {};
    this.horn = null;
    this.builtContext = ctx;
    if (!this.onVisibility && globalThis.document?.addEventListener) {
      this.onVisibility = () => { if (globalThis.document?.hidden) this.quiet(); };
      globalThis.document.addEventListener("visibilitychange", this.onVisibility);
    }
  }

  fader(name, out) {
    const node = gain(this.context, out, squared(this.volumes[name]));
    (this.faders[name] ??= []).push(node);
    return node;
  }

  setCategoryVolume(category, value) {
    if (!Object.hasOwn(EGYPT_AUDIO_VOLUMES, category)) return;
    const numeric = typeof value === "string" && value.trim() ? Number(value) : value;
    if (!Number.isFinite(numeric)) return this.volumes[category];
    const volume = this.volumes[category] = clamp(numeric);
    try { globalThis.localStorage?.setItem(storageKey, JSON.stringify(this.volumes)); } catch { /* In-memory fallback. */ }
    const nodes = this.faders?.[category];
    const t = this.context?.currentTime ?? 0;
    if (nodes) for (const node of Array.isArray(nodes) ? nodes : [nodes]) faderTarget(node.gain, squared(volume), t, .045);
    return volume;
  }

  getVolumes() { return { ...this.volumes }; }

  diagnostics() {
    const clone = entries => entries.map(entry => ({ ...entry }));
    let rmsAmplitude = 0, peakAmplitude = 0;
    if (this.analyser && this.analyserBuf && typeof this.analyser.getFloatTimeDomainData === "function") {
      this.analyser.getFloatTimeDomainData(this.analyserBuf);
      let sumSq = 0;
      for (let i = 0; i < this.analyserBuf.length; i++) {
        const s = this.analyserBuf[i];
        sumSq += s * s;
        const abs = Math.abs(s);
        if (abs > peakAmplitude) peakAmplitude = abs;
      }
      rmsAmplitude = Math.sqrt(sumSq / this.analyserBuf.length);
    }
    return {
      available: Boolean(this.context || audioConstructor()),
      state: this.context?.state ?? "locked", audible: this.audible, rolling: this.playing,
      muted: this.muted, error: this.error, volumes: this.getVolumes(),
      gains: Object.fromEntries(Object.entries(this.volumes).map(([key, value]) => [key, squared(value)])),
      waveform: {
        rmsAmplitude: Number(rmsAmplitude.toFixed(6)),
        peakAmplitude: Number(peakAmplitude.toFixed(6)),
      },
      exteriorCutoffHz: exteriorCutoff,
      ...this.mix,
      listener: this.mix.listener && { ...this.mix.listener },
      playerEngine: this.mix.playerEngine && { ...this.mix.playerEngine },
      trafficEngines: clone(this.mix.trafficEngines), sirens: clone(this.mix.sirens), venues: clone(this.mix.venues),
      scheduled: { ...this.scheduled },
      horns: { recent: this.hornTimes.filter(onset => (this.context?.currentTime ?? 0) - onset < hornWindow).length,
        last: this.lastHorn ? { ...this.lastHorn } : null, minInterval: hornGap, window: hornWindow, limit: hornLimit },
    };
  }

  trigger(source, envelope, nodes, t, span, peak, attack, group, offset, release) {
    if (!(peak > 0) || this.events.size >= 88) return;
    const p = envelope.gain, tail = Math.max(.000001, peak * .001), end = t + span;
    const hit = { source, envelope, nodes, t, end, group };
    p.setValueAtTime?.(tail, t);
    if (p.linearRampToValueAtTime) p.linearRampToValueAtTime(peak, t + attack);
    else p.setValueAtTime?.(peak, t + attack);
    if (release != null) p.setValueAtTime?.(peak, end - release);
    p.exponentialRampToValueAtTime?.(tail, end);
    this.events.add(hit);
    source.onended = () => this.release(hit);
    if (offset === undefined) source.start(t);
    else source.start(t, offset);
    source.stop(end + .005);
  }

  release(hit) {
    if (!this.events.delete(hit)) return;
    hit.source.onended = null;
    for (const node of hit.nodes) node.disconnect?.();
  }

  cancel(group) {
    const t = this.context?.currentTime ?? 0;
    for (const hit of this.events) {
      if (hit.cancelled || (group && hit.group !== group)) continue;
      hit.cancelled = true;
      hit.envelope.gain.cancelScheduledValues?.(t);
      target(hit.envelope.gain, 0, t, .009);
      if (this.context.state !== "closed")
        hit.source.stop(hit.t > t ? t : Math.min(hit.end + .005, t + .035));
      if (hit.t > t) this.release(hit);
    }
  }

  tone(out, type, t, hz, endHz, span, peak, group, attack = .009, release) {
    if (!(peak > 0) || this.events.size >= 88) return;
    const env = gain(this.context, out);
    const osc = oscillator(this.context, env, type, hz);
    osc.frequency.setValueAtTime?.(hz, t);
    if (hz !== endHz) osc.frequency.exponentialRampToValueAtTime?.(endHz, t + span);
    this.trigger(osc, env, [osc, env], t, span, peak, attack, group, undefined, release);
  }

  noiseHit(out, buffer, shape, t, span, peak, group, attack = .002, offset = 0, pan = 0) {
    if (!(peak > 0) || this.events.size >= 88) return;
    const ctx = this.context, spread = pan ? panStereo(ctx, out, pan) : out;
    const env = gain(ctx, spread), nodes = spread === out ? [env] : [env, spread];
    let input = env;
    for (const [type, hz, q] of [...shape].reverse()) {
      input = filter(ctx, input, type, hz, q);
      nodes.push(input);
    }
    const source = ctx.createBufferSource();
    source.buffer = buffer;
    source.connect(input);
    this.trigger(source, env, [source, ...nodes], t, span, peak, attack, group, offset);
  }

  quiet() {
    if (this.master) faderTarget(this.master.gain, 0, this.context.currentTime, .02);
    if (this.playing || this.events.size) this.cancel();
    this.playing = false;
    this.clocks = null;
    this.wheelStates = null;
    this.queue.clear();
    Object.assign(this.mix, { tireGain: 0, depthM: 0, playerEngine: null, trafficEngines: [], sirens: [], venues: [] });
  }

  update(world, rolling = true, options = {}) {
    const p = world?.player;
    const rainRate = clamp(number(options?.rainRate, 0)), wetness = clamp(number(options?.wetness, 0));
    const cameraMode = options?.cameraMode ?? "chase";
    const changed = rainRate !== this.mix.rainRate || wetness !== this.mix.wetness || cameraMode !== this.mix.cameraMode;
    Object.assign(this.mix, { rainRate, wetness, cameraMode });
    if (!this.audible || this.builtContext !== this.context || !rolling || !point(p) || globalThis.document?.hidden) {
      if (this.playing || this.events.size) this.quiet();
      return false;
    }
    const t = this.context.currentTime;
    const sim = number(world.timeS, number(world.tick, t / STEP) * STEP);
    const switched = world !== this.world || sim < this.lastSim || sim - this.lastSim > .65;
    if (switched && this.playing) this.quiet();
    const run = world.pursuit?.phase === "running" ? world.pursuit : null;
    if (!changed && !switched && this.playing && run === this.run &&
        t - this.lastMix < .046 && sim - this.lastSim < .046) return true;
    if (!this.playing) faderTarget(this.master.gain, 1, t, .025);
    this.playing = true;
    this.world = world;
    this.lastMix = t;
    this.lastSim = sim;
    this.run = run;
    for (const hit of this.events) if (hit.end + .015 < t) this.release(hit);

    const camera = point(options?.cameraPos) ? options.cameraPos : p;
    const driver = cameraMode === "driver" || cameraMode === "cockpit";
    const dir = options?.cameraHeading;
    const ear = this.mix.listener = { x: camera.x, y: number(camera.y, number(p.vehicle?.surface?.elevationM) + (driver ? 1.55 : 2.3)),
      z: camera.z, heading: number(dir, point(dir) ? Math.atan2(dir.x, dir.z) : number(p.heading)) };
    this.listener(ear, t, switched);
    for (const [node, value] of [[this.clearExterior, driver ? 0 : 1], [this.cabinExterior, driver ? .68 : 0],
      [this.roofOut, driver ? 0 : .42], [this.roofIn, driver ? .86 : 0],
      [this.engineOut, driver ? .42 : 1], [this.engineIn, driver ? .58 : 0]]) target(node.gain, value, t, .13);

    this.weather(t, sim, rainRate);
    this.mix.playerEngine = tuneMotor(this.context, this.assets, this.motor, p, engineProfile(p, true), t, sim, 1);
    this.tires(world, p, wetness, t);
    const actors = Array.isArray(world.actors) ? world.actors : world.vehicles ?? [];
    const patrols = run?.patrols ? new Set(run.patrols) : new Set();
    const traffic = nearest(actors.filter(a => isVehicle(a) && a !== p && (p.id == null || a.id !== p.id) &&
      !patrols.has(a) && !isPatrol(a)), ear, 0, 0, engineProfile);
    this.trafficMotors(traffic, ear, t, sim);
    this.patrolSirens(patrols, ear, t, sim);
    this.streetLife(world.audioAnchors ?? cityVenues, ear, t, sim);
    this.trafficHorns(actors, p, ear, t, sim);
    return true;
  }

  listener(ear, t, snap) {
    const node = this.context.listener;
    if (!node) return;
    position(node, ear, null, t, snap);
    const x = Math.sin(ear.heading), z = Math.cos(ear.heading);
    if (node.forwardX) {
      target(node.forwardX, x, t);
      target(node.forwardY, 0, t);
      target(node.forwardZ, z, t);
      target(node.upX, 0, t);
      target(node.upY, 1, t);
      target(node.upZ, 0, t);
    } else node.setOrientation?.(x, 0, z, 0, 1, 0);
  }

  texture(key, seed, rate, t, sim, emit) {
    this.clocks ??= {};
    const clock = this.clocks[key] ??= { random: random(seed ^ Math.floor(hash(this.world?.config?.seed ?? 0) * 4294967296)) };
    if (!rate) { clock.next = null; return; }
    const interval = () => -Math.log(Math.max(1e-6, 1 - clock.random())) / rate;
    if (clock.next == null || clock.next < sim - .08) clock.next = sim + interval();
    for (let i = 0; i < 4 && clock.next <= sim + .08; i++) {
      emit(t + Math.max(.006, clock.next - sim), clock.random);
      clock.next += interval();
    }
  }

  weather(t, sim, rate) {
    const levels = [.095 * rate ** .72, .08 * rate ** .85, .14 * rate ** .78, .14 * rate ** .78, .064 * rate];
    this.rain.forEach((channel, i) => target(channel.level.gain, levels[i], t, .09));
    if (!rate) this.cancel("rain");
    const { pink, right } = this.assets;
    this.texture("roof", 811943, rate && 1.5 + 14 * rate ** 1.35, t, sim, (at, rand) => {
      const peak = (.014 + .033 * rand()) * rate ** .56;
      for (const [hz, span, weight] of [[710, .092, 1], [1470, .063, .42], [2780, .043, .21]]) {
        const note = hz * (.93 + rand() * .14);
        this.tone(this.roof, "sine", at, note, note, span, peak * weight, "rain", .0012);
      }
      this.noiseHit(this.roof, pink, [["bandpass", 2600, 1.4]], at, .055, peak * .21, "rain", .001, rand() * 7);
      this.scheduled.roof++;
    });
    this.texture("pavement", 17197, rate && 1 + 8.5 * rate, t, sim, (at, rand) => {
      const pan = (2 * rand() - 1) * .60, peak = (.028 + .030 * rand()) * rate ** .68;
      const buffer = pan > 0 ? right : pink;
      this.noiseHit(this.buses.ambience, buffer, [["bandpass", 2100, 1.18]], at, .092, .66 * peak, "rain", .0018, rand() * 7, pan);
      this.noiseHit(this.buses.ambience, buffer, [["bandpass", 4280, 1.05]], at, .065, .34 * peak, "rain", .0018, rand() * 7, pan);
      this.scheduled.pavement++;
    });
  }

  tires(world, p, wetness, t) {
    const speed = Math.abs(number(p.speed)), f = smooth(1.2, 24, speed);
    const surface = p.surface ?? p.vehicle?.surface;
    const contacts = p.wheelContacts ?? surface?.wheelSamples;
    const positions = wetness && !contacts && world.terrain ? computeWheelWorldPositions(p) : null;
    let depth = 0, maxHit = 0, sumHits = 0, z = 0;
    this.wheelStates ??= wheelNames.map(() => ({ armed: true, at: -Infinity }));
    this.surfaceScratch ??= {};
    for (let i = 0; i < wheelNames.length; i++) {
      const key = wheelNames[i], where = positions?.[key], contact = contacts?.[key] ?? contacts?.[i];
      const sampled = where && sampleCitySurface(world.terrain, where.x, where.z, p.heading, this.surfaceScratch).waterDepthM;
      const d = wetness ? number(contact?.waterDepthM ?? contact?.depthM ?? contact ?? sampled ?? surface?.waterDepthM ?? p.waterDepthM) : 0;
      const wheel = this.wheelStates[i];
      depth = Math.max(depth, d);
      if (d < .0015) wheel.armed = true;
      if (!wheel.armed || d < .0035 || speed <= 3.2 || t - wheel.at < .18) continue;
      wheel.armed = false;
      wheel.at = t;
      const force = smooth(.0035, .018, d) * smooth(3.2, 22, speed);
      const hit = (.028 + .19 * force) * smooth(3.2, 7, speed);
      maxHit = Math.max(maxHit, hit);
      sumHits += hit;
      z = Math.max(z, force);
    }
    if (maxHit > 0 && t - (this.lastSplash ?? -Infinity) >= .075) {
      const hit = Math.min(1.35 * maxHit, sumHits);
      this.lastSplash = t;
      this.scheduled.splash++;
      this.noiseHit(this.engine, this.assets.pink, [["highpass", 605, .69], ["lowpass", 3600 + 2100 * z, .68]],
        t + .006, .18 + .28 * z, hit, "splash", .003, this.scheduled.splash % 7);
      this.noiseHit(this.engine, this.assets.brown, [["bandpass", 105 + 48 * z, 1.35]],
        t + .006, .30 + .20 * z, .55 * hit, "splash", .004, this.scheduled.splash % 7);
    }
    const w = smooth(.0006, .014, depth), wet = Math.max(w, .65 * wetness);
    const slip = Math.abs(number(p.arcadeSlip, number(p.chaseSlipRad)));
    const hiss = f * (.031 + .124 * wet + Math.min(.075, .32 * slip));
    this.mix.tireGain = hiss;
    this.mix.depthM = depth;
    target(this.tireHiss.input.frequency, 240 + 520 * f, t);
    target(this.tireLP.frequency, 1700 + 4300 * f + 1200 * w, t);
    target(this.tire.gain, hiss, t);
    target(this.tireBody.input.frequency, 150 + 80 * f, t);
    target(this.tireBody.level.gain, .044 * f * (.47 + .53 * w), t);
  }

  slots(pool, candidates, max, t, create, mix, release = .028) {
    const chosen = candidates.slice(0, max);
    for (const slot of pool) {
      if (slot.id == null || t >= slot.sticky) continue;
      const was = candidates.find(c => c.id === slot.id);
      if (was && !chosen.includes(was)) {
        for (let i = chosen.length - 1; i >= 0; i--) {
          if (pool.some(s => s.id === chosen[i].id && t < s.sticky)) continue;
          chosen[i] = was;
          break;
        }
      }
    }
    for (const slot of pool) {
      if (slot.id != null && !chosen.some(c => c.id === slot.id)) {
        target(slot.level.gain, 0, t, release);
        slot.id = null;
        slot.freeAt = t + Math.max(.12, release * 4);
      }
    }
    return chosen.flatMap(candidate => {
      let slot = pool.find(s => s.id === candidate.id);
      const snap = !slot;
      if (!slot) {
        slot = pool.find(s => s.id == null && t >= s.freeAt);
        if (!slot && pool.length < max) { slot = create(); pool.push(slot); }
        if (!slot) return [];
        slot.id = candidate.id;
        slot.sticky = t + .35;
      }
      mix(slot, candidate, snap);
      return [{ id: String(candidate.actor.id ?? candidate.actor.kind ?? "vehicle"),
        kind: candidate.profile?.name ?? candidate.actor.kind, distance: candidate.d, gain: candidate.level }];
    });
  }

  trafficMotors(traffic, ear, t, sim) {
    const ctx = this.context;
    this.mix.trafficEngines = this.slots(this.motors, traffic, 4, t, () => {
      const pan = spatial(ctx, this.buses.engines);
      const motor = makeMotor(ctx, this.assets, pan);
      return { pan, motor, level: motor.level };
    }, (slot, entry, snap) => {
      position(slot.pan, entry.actor, ear, t, snap);
      tuneMotor(ctx, this.assets, slot.motor, entry.actor, entry.profile, t, sim, .86 * entry.level);
    });
  }

  patrolSirens(patrols, ear, t, sim) {
    const ctx = this.context;
    const candidates = nearest(patrols, ear, 8.5, 72).sort((a, b) => a.d - b.d);
    this.mix.sirens = this.slots(this.sirens, candidates, 2, t, () => {
      const pan = spatial(ctx, this.buses.pursuit), level = gain(ctx, pan);
      const lp = filter(ctx, level, "lowpass", 2650, .64);
      const main = oscillator(ctx, lp), upper = oscillator(ctx, gain(ctx, lp, .23));
      main.start(); upper.start();
      return { pan, level, main, upper };
    }, (slot, entry, snap) => {
      const hz = 690 + 150 * (1 + Math.sin(2 * Math.PI * (.78 * sim + hash(entry.actor.id ?? 0))));
      position(slot.pan, entry.actor, ear, t, snap);
      target(slot.main.frequency, hz, t, .04);
      target(slot.upper.frequency, 2 * hz, t, .04);
      target(slot.level.gain, .255 * entry.level, t, .065);
    }, .075);
    const sum = this.mix.sirens.reduce((s, a) => s + .255 * a.gain, 0);
    target(this.music.gain, 1 - .292 * smooth(.06, .25, sum), t, sum > .06 ? .22 : .65);
  }

  streetLife(anchors, ear, t, sim) {
    const ctx = this.context;
    this.mix.venues = [];
    for (const kind of ["ahwa", "workshop"]) {
      const entry = nearest(anchors.filter(a => a.kind === kind), ear, 6.5, 43)[0];
      let venue = this.venues[kind];
      if (!entry) {
        if (venue) target(venue.level.gain, 0, t, .1);
        continue;
      }
      if (!venue) {
        const pan = spatial(ctx, this.buses.ambience, "equalpower"), level = gain(ctx, pan);
        if (kind === "ahwa") {
          const lp = filter(ctx, level, "lowpass", 1530, .64);
          for (const [hz, q, weight] of [[315, 2.1, .54], [690, 2.6, .32], [1120, 3.2, .14]]) {
            layer(ctx, this.assets.pink, lp, [["bandpass", hz, q]], 6).level.gain.value = weight;
          }
        } else {
          oscillator(ctx, gain(ctx, level, .006), "sine", 50).start();
          oscillator(ctx, gain(ctx, level, .0025), "sine", 100).start();
        }
        venue = this.venues[kind] = { pan, level };
      }
      position(venue.pan, entry.actor, ear, t, venue.id !== entry.id);
      venue.id = entry.id;
      const murmur = .031 * (.78 + .14 * Math.sin(.69 * sim) + .08 * Math.sin(1.45 * sim + 1.9));
      target(venue.level.gain, entry.level * (kind === "ahwa" ? murmur : 1), t, .12);
      this.mix.venues.push({ id: String(entry.actor.id ?? kind), kind, distance: entry.d, gain: entry.level });
      if (kind === "workshop") this.texture("workshop", 22410, .12, t, sim, (at, rand) => {
        const peak = .018 + .017 * rand();
        this.noiseHit(venue.level, this.assets.pink, [["bandpass", 870, 5.2]], at, .18, peak, "workshop", .002, rand() * 7);
        this.tone(venue.level, "sine", at, 1380, 1380, .18, .26 * peak, "workshop", .002);
        this.scheduled.workshop++;
      });
    }
  }

  trafficHorns(actors, player, ear, t, sim) {
    const onset = t + .008;
    const ids = new Map(actors.filter(a => a?.id != null).map(a => [a.id, a]));
    if (player.id != null) ids.set(player.id, player);
    const byId = value => value && typeof value === "object" ? value : ids.get(value);
    const seen = new Set();
    while (onset - this.hornTimes[0] >= hornWindow) this.hornTimes.shift();
    for (const [id, until] of this.hornCooldown) if (t >= until) this.hornCooldown.delete(id);
    let canSound = this.hornTimes.length < hornLimit && onset - (this.hornTimes.at(-1) ?? -Infinity) >= hornGap;
    // Engines cut off sooner than horns, so do not restrict a queue to the audible engine slots.
    for (const car of actors) {
      if (!isVehicle(car) || car === player || !activeActor(car) || isPatrol(car) ||
          car.parked || Math.abs(number(car.speed)) > 1.2 ||
          !(queued.has(car.reason) || car.queued === true || car.yielding === true)) continue;
      const bus = engineProfile(car) === diesel, kind = vehicleKind(car);
      if (!bus && kind && !/^(?:car|sedan|taxi|suv|hatchback)/i.test(kind)) continue;
      const level = attenuation(distance(car, ear), 5.8, 52);
      if (level <= .001) continue;
      const blocker = byId(car.blockedBy);
      const lead = car.blockedBy != null ? blocker : (ahead(car, player) ? player :
        actors.find(a => a !== car && isVehicle(a) && point(a) && ahead(car, a)));
      if (!isVehicle(lead) || !point(lead) || lead === car || !ahead(car, lead) ||
          lead.reason === "red-light" || byId(lead.blockedBy)?.type === "pedestrian" ||
          /pedestrian|crossing/.test(car.reason ?? "") || /pedestrian|crossing/.test(lead.reason ?? "")) continue;
      const id = actorId(car), leadId = actorId(lead);
      seen.add(id);
      let event = this.queue.get(id);
      if (!event || event.lead !== leadId) {
        event = { lead: leadId, since: sim, attempted: false };
        this.queue.set(id, event);
      }
      if (!canSound || event.attempted || this.hornCooldown.has(id) || sim - event.since <= 1.6) continue;
      event.attempted = true;
      const seed = `${car.id ?? kind}:${Math.floor(event.since / 3.2)}`;
      if (hash(seed) >= (bus ? .18 : .24)) continue;
      this.hornTimes.push(onset);
      this.hornCooldown.set(id, onset + 18 + 12 * hash(seed + ":cooldown"));
      this.lastHorn = { id: String(car.id ?? kind), kind: bus ? "microbus" : "car", time: onset };
      this.scheduled.horn++;
      this.honk(car, ear, level, onset, bus);
      canSound = false;
    }
    for (const id of this.queue.keys()) if (!seen.has(id)) this.queue.delete(id);
  }

  honk(car, ear, level, t, bus) {
    const ctx = this.context;
    if (!this.horn) {
      const pan = spatial(ctx, this.buses.traffic), volume = gain(ctx, pan);
      this.horn = { pan, volume, band: filter(ctx, volume, "bandpass", 705, .76) };
    }
    const { pan, volume, band } = this.horn;
    position(pan, car, ear, ctx.currentTime, true);
    volume.gain.setValueAtTime(level, t);
    band.frequency.setValueAtTime(bus ? 540 : 705, t);
    if (band.Q) band.Q.value = bus ? .81 : .76;
    const notes = bus ? [[294, .67], [369, .33]] : [[384, .62], [480, .38]];
    for (const [delay, span, peak] of bus ? [[0, .142, .225]] : [[0, .074, .19], [.182, .064, .15]]) {
      for (const [hz, weight] of notes) {
        const attack = bus ? .010 : .008, release = bus ? .041 : .023;
        this.tone(band, "sine", t + delay, hz, hz, span, peak * weight, "horn", attack, release);
        this.tone(band, "sine", t + delay, 2 * hz, 2 * hz, span, peak * weight * (bus ? .19 : .14), "horn", attack, release);
      }
    }
  }
}
