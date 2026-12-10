import { EgyptianCityAudio } from "./egyptian-city-audio.js";

const bass = [55, 55, 65.41, 55, 82.41, 73.42, 65.41, 49];

export class PursuitAudio {
  constructor() {
    this.cityAudio = new EgyptianCityAudio();
    this.cues = { beat: 0, pickup: 0, crash: 0, use: 0 };
  }

  get muted() { return this.cityAudio.muted; }
  set muted(value) {
    this.cityAudio.muted = value;
    if (value) this.resetScore();
  }
  get error() { return this.cityAudio.error; }
  set error(value) { this.cityAudio.error = value; }
  get audible() { return this.cityAudio.audible; }
  get context() { return this.cityAudio.context; }
  get master() { return this.cityAudio.master; }
  get tire() { return this.cityAudio.tire; }
  get noise() { return this.cityAudio.assets?.pink; }

  unlock() { return this.cityAudio.unlock(); }
  build() { this.cityAudio.build(); }
  setCategoryVolume(category, value) { return this.cityAudio.setCategoryVolume(category, value); }
  getVolumes() { return this.cityAudio.getVolumes(); }
  diagnostics() { return { ...this.cityAudio.diagnostics(), cues: { ...this.cues } }; }

  loop(type, hz) {
    const ctx = this.context;
    if (!this.cityAudio.music) return;
    const voice = ctx.createOscillator(), gain = ctx.createGain();
    voice.type = type;
    voice.frequency.value = hz;
    gain.gain.value = 0;
    voice.connect(gain);
    gain.connect(this.cityAudio.music);
    voice.start();
    return { voice, gain };
  }

  tone(type, time, hz, endHz, span, volume, group = "score") {
    const out = group === "score" ? this.cityAudio.music : this.cityAudio.fx;
    if (out) this.cityAudio.tone(out, type, time, hz, endHz, span, volume, group);
  }

  noiseHit(time, hz, span, volume, group = "score") {
    const out = group === "score" ? this.cityAudio.music : this.cityAudio.fx;
    if (out) this.cityAudio.noiseHit(out, this.noise, [["lowpass", hz, .7]], time, span, volume, group);
  }

  update(world, rolling, options) {
    const playing = this.cityAudio.update(world, rolling, options);
    const run = world?.pursuit;
    const active = playing && run?.phase === "running";
    if (!active || this.run !== run) this.resetScore();
    this.run = active ? run : null;
    if (!active) return;
    const t = this.context.currentTime;
    this.next = Math.max(this.next ?? t + .004, t);
    const level = Number.isFinite(run.wantedLevel) ? Math.max(0, Math.min(5, run.wantedLevel)) : 0;
    while (this.next < t + .09) {
      const step = (this.beat ?? 0) % 16;
      this.beat = step + 1;
      this.cues.beat++;
      const note = bass[step % bass.length];
      this.tone("triangle", this.next, note, note * .99, .117, step % 4 === 0 ? .19 : .082);
      if (step % 4 === 0) this.tone("sine", this.next, 102, 43, .18, .37);
      if (step % 4 === 2) this.noiseHit(this.next, 3900, .065, .088);
      this.next += 15 / (125 + level * 6);
    }
  }

  resetScore() {
    if (this.next != null) this.cityAudio.cancel("score");
    this.next = null;
    this.beat = 0;
  }

  play(event) {
    if (!this.audible || !this.cityAudio.fx || !event) return;
    const t = this.context.currentTime + .005, cue = "cue";
    if (event.type === "pickup") {
      this.cues.pickup++;
      for (let i = 0; i < 3; i++) {
        const hz = [391.99, 523.25, 783.99][i];
        this.tone("sine", t + i * .058, hz, [397, 529, 792][i], .19, .23, cue);
      }
    } else if (event.type === "impact" || event.type === "wreck") {
      if (event.type === "wreck" && this.lastCrash !== undefined && t - this.lastCrash < .11) return;
      this.lastCrash = t;
      this.cues.crash++;
      const scale = Number.isFinite(event.intensity) ? Math.max(.25, Math.min(1, event.intensity)) : 1;
      this.noiseHit(t, 900, event.type === "impact" ? .51 : .28, scale * (event.type === "impact" ? .62 : .28), cue);
      this.tone("triangle", t, 125, 35, .29, .28 * scale, cue);
    } else if (event.type === "use" || event.type === "burst") {
      this.cues.use++;
      this.tone("triangle", t, 320, 110, .17, .18, cue);
    }
  }

  quiet() {
    this.cityAudio.quiet();
    this.resetScore();
  }
}
