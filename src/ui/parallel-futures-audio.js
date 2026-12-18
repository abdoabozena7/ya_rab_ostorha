const CUE_GROUP = "parallel-futures-cue";
const DRONE_GROUP = "parallel-futures-drone";
const CUES = [
  "slow-down", "freeze", "emerge", "reject", "uncertain", "select",
  "dissolve", "reintegrate", "restore", "echo",
];
const MIN_INTERVAL = { emerge: .072, reject: .14, uncertain: .19, echo: .26 };

function modulatedVoice(city, out, spec) {
  if (city.events?.size >= 88) return null;
  const { t, hz, type = "sine", span, peak, rate, depthHz, depthGain, attack, release, group = CUE_GROUP } = spec;
  const ctx = city.context;
  const voice = ctx.createOscillator(), lfo = ctx.createOscillator();
  const depth = ctx.createGain(), envelope = ctx.createGain();
  voice.type = type;
  voice.frequency.value = hz;
  lfo.frequency.value = rate;
  lfo.connect(depth);
  const tremolo = depthGain ? ctx.createGain() : null;
  depth.gain.value = depthGain ?? depthHz;
  if (tremolo) {
    tremolo.gain.value = 1 - depthGain;
    depth.connect(tremolo.gain);
    voice.connect(tremolo);
    tremolo.connect(envelope);
  } else {
    depth.connect(voice.frequency);
    voice.connect(envelope);
  }
  envelope.connect(out);

  // Register the whole voice with the city scheduler so mute/visibility also stops its LFO.
  let running = false;
  const source = {
    set onended(fn) {
      if (!fn) running = false;
      voice.onended = fn ? () => { running = false; fn(); } : null;
    },
    start(at) { lfo.start(at); voice.start(at); running = true; },
    stop(at) { voice.stop(at); lfo.stop(at); },
  };
  city.trigger(source, envelope, [voice, lfo, depth, envelope, ...(tremolo ? [tremolo] : [])],
    t, span, peak, attack, group, undefined, release);
  return { source, envelope, get running() { return running; } };
}

export function createParallelFuturesAudio(pursuitAudio) {
  const cues = Object.fromEntries(CUES.map(name => [name, 0]));
  const lastAt = new Map();
  let enabled = true, lastCue = null, drone = null;

  function stopAll() {
    const city = pursuitAudio?.cityAudio;
    city?.cancel?.(CUE_GROUP);
    city?.cancel?.(DRONE_GROUP);
    drone = null;
    lastAt.clear();
  }

  function releaseDrone(t) {
    if (drone?.running) {
      const gain = drone.envelope.gain;
      if (gain.cancelAndHoldAtTime) gain.cancelAndHoldAtTime(t);
      else gain.cancelScheduledValues(t);
      gain.setTargetAtTime(.000001, t, .068);
      drone.source.stop(t + .36);
    }
    drone = null;
  }

  function cue(name, params = {}) {
    if (!enabled || !Object.hasOwn(cues, name)) return false;
    const city = pursuitAudio?.cityAudio;
    const ctx = pursuitAudio?.context ?? city?.context;
    if (!ctx || ctx.state !== "running" || pursuitAudio?.muted || city?.muted ||
      !city?.master || !city.fx || !city.music) {
      if (name === "restore") stopAll();
      return false;
    }
    const t = ctx.currentTime + .008;
    if (t - (lastAt.get(name) ?? -Infinity) < (MIN_INTERVAL[name] ?? 0)) return false;
    const intensity = params.kind === "compact" ? .55 : params.kind === "short" ? .74 : 1;
    const tone = (type, at, hz, endHz, span, peak, out = city.fx, attack = .009, release) =>
      city.tone(out, type, at, hz, endHz, span, intensity * peak, CUE_GROUP, attack, release);
    const pink = city.assets?.pink;
    const noise = (at, hz, span, peak, attack = .008, pan = 0, offset = 0) => {
      if (pink) city.noiseHit(city.fx, pink, [["bandpass", hz, .76]], at, span, intensity * peak, CUE_GROUP, attack, offset, pan);
    };

    switch (name) {
      case "slow-down":
        noise(t, 1250, .28, .12, .036);
        noise(t + .08, 410, .44, .20, .09);
        tone("sine", t, 172, 44, .49, .15, city.fx, .022);
        break;
      case "freeze":
        tone("sine", t, 82, 34, .47, .24, city.fx, .022);
        tone("sine", t + .04, 1136, 1128, .51, .060, city.music, .034);
        tone("sine", t + .11, 1710, 1705, .61, .030, city.music, .048);
        city.cancel(DRONE_GROUP);
        drone = modulatedVoice(city, city.music, {
          t: t + .045, hz: 58.27, type: "triangle", span: 14, peak: .068,
          rate: .39, depthHz: 1.15, attack: .73, release: .40, group: DRONE_GROUP,
        });
        break;
      case "emerge": {
        const order = Number.isFinite(params.order) ? Math.max(0, Math.floor(params.order)) : 0;
        const hz = 440 * 2 ** ([0, 2, 5, 7, 9, 12, 14][order % 7] / 12);
        tone("sine", t, hz, hz * .997, .30, .11, city.music, .015);
        tone("sine", t + .016, hz * 2.013, hz * 2.002, .22, .029, city.music, .014);
        break;
      }
      case "reject":
        noise(t, 820, .14, .10, .105, -.14, 1.3);
        tone("triangle", t + .10, 87, 39, .24, .16, city.fx, .015);
        break;
      case "uncertain":
        modulatedVoice(city, city.music, {
          t, hz: 284, span: .39, peak: .045 * intensity, rate: 9.2, depthGain: .24, attack: .065, release: .19,
        });
        break;
      case "select":
        // The small semitone/augmented-second phrase gives the warm resolution a Hijaz inflection.
        for (const [i, semitones] of [0, 7, 12].entries()) {
          const hz = 146.83 * 2 ** (semitones / 12);
          tone("sine", t + .035 + i * .052, hz, hz, .64, .095 - i * .023, city.music, .075);
        }
        for (const [i, semitones] of [0, 1, 4].entries()) {
          modulatedVoice(city, city.music, {
            t: t + i * .13, hz: 293.66 * 2 ** (semitones / 12), span: i === 2 ? .54 : .24,
            peak: .055 * intensity, rate: 4.7, depthHz: 2.8, attack: .04, release: .13,
          });
        }
        noise(t + .035, 1920, .42, .057, .12);
        break;
      case "dissolve":
        for (let i = 0; i < 4; i++) noise(t + i * .057, 2200 - i * 230, .15, .076 - i * .011, .026, i % 2 ? .22 : -.22, i * .79);
        break;
      case "reintegrate":
        tone("sine", t, 339, 687, .55, .077, city.music, .14);
        tone("sine", t + .088, 688, 1370, .50, .047, city.music, .12);
        break;
      case "restore":
        releaseDrone(t);
        noise(t, 350, .37, .16, .21, 0, 1.8);
        noise(t + .16, 1540, .40, .12, .29, 0, 3.2);
        tone("sine", t, 49, 142, .39, .092, city.fx, .16);
        break;
      case "echo":
        tone("sine", t, 99, 46, .22, .16);
        tone("sine", t + .05, 783, 791, .29, .080, city.music, .043);
        noise(t, 880, .23, .079, .099);
        break;
    }
    lastAt.set(name, t);
    cues[name]++;
    lastCue = name;
    return true;
  }

  return {
    cue,
    setEnabled(value) {
      enabled = Boolean(value);
      if (!enabled) stopAll();
    },
    diagnostics() { return { enabled, cues: { ...cues }, lastCue }; },
    stopAll,
  };
}
