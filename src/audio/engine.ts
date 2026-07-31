/**
 * Procedural race audio.
 *
 * Every sound is synthesised: no samples, no downloads, no licensing. A V8's
 * character comes from its firing frequency (rpm/60 x 4 for a four-stroke eight)
 * and a stack of harmonics on top, so the engine note follows the actual rev
 * counter rather than crossfading between recorded loops — which means the
 * rev limiter, a missed shift and a spinning rear wheel all sound different
 * because they *are* different.
 */

import { clamp, clamp01 } from '../core/math.ts';
import type { Car } from '../sim/vehicle.ts';
import { LIMITER_RPM } from '../sim/vehicle.ts';

/** Harmonic stack: [multiple of firing frequency, relative level]. */
const HARMONICS: [number, number][] = [
  [0.5, 0.55],
  [1, 1],
  [1.5, 0.42],
  [2, 0.6],
  [3, 0.26],
  [4, 0.14],
];

function noiseBuffer(ctx: AudioContext, seconds = 2): AudioBuffer {
  const len = Math.floor(ctx.sampleRate * seconds);
  const buf = ctx.createBuffer(1, len, ctx.sampleRate);
  const data = buf.getChannelData(0);
  let last = 0;
  for (let i = 0; i < len; i++) {
    const white = Math.random() * 2 - 1;
    // Lightly correlated noise sounds more like air and less like static.
    last = (last + white * 0.32) / 1.32;
    data[i] = last * 1.6;
  }
  return buf;
}

interface EngineVoice {
  oscs: OscillatorNode[];
  gains: GainNode[];
  filter: BiquadFilterNode;
  out: GainNode;
  pan: StereoPannerNode;
  rasp: AudioBufferSourceNode;
  raspGain: GainNode;
}

export class RaceAudio {
  private ctx: AudioContext | null = null;
  private master: GainNode | null = null;
  private noise: AudioBuffer | null = null;

  private player: EngineVoice | null = null;
  private rivals: EngineVoice[] = [];

  private windGain: GainNode | null = null;
  private windFilter: BiquadFilterNode | null = null;
  private squealGain: GainNode | null = null;
  private squealFilter: BiquadFilterNode | null = null;
  private draftGain: GainNode | null = null;

  private started = false;
  private volume = 0.75;
  enabled = true;

  /** Must be called from a user gesture — browsers will not start audio otherwise. */
  async start(): Promise<void> {
    if (this.started) {
      await this.ctx?.resume();
      return;
    }
    try {
      const Ctor = window.AudioContext ?? (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
      const ctx = new Ctor();
      await ctx.resume();
      this.ctx = ctx;
      this.noise = noiseBuffer(ctx);

      const master = ctx.createGain();
      master.gain.value = this.volume;
      master.connect(ctx.destination);
      this.master = master;

      this.player = this.buildVoice(1);
      for (let i = 0; i < 3; i++) this.rivals.push(this.buildVoice(0));

      // Wind noise, rising with road speed.
      const wind = ctx.createBufferSource();
      wind.buffer = this.noise;
      wind.loop = true;
      const windFilter = ctx.createBiquadFilter();
      windFilter.type = 'bandpass';
      windFilter.frequency.value = 700;
      windFilter.Q.value = 0.6;
      const windGain = ctx.createGain();
      windGain.gain.value = 0;
      wind.connect(windFilter).connect(windGain).connect(master);
      wind.start();
      this.windGain = windGain;
      this.windFilter = windFilter;

      // Tyre scrub.
      const squeal = ctx.createBufferSource();
      squeal.buffer = this.noise;
      squeal.loop = true;
      const squealFilter = ctx.createBiquadFilter();
      squealFilter.type = 'bandpass';
      squealFilter.frequency.value = 1650;
      squealFilter.Q.value = 7;
      const squealGain = ctx.createGain();
      squealGain.gain.value = 0;
      squeal.connect(squealFilter).connect(squealGain).connect(master);
      squeal.start();
      this.squealGain = squealGain;
      this.squealFilter = squealFilter;

      // Low rumble when running in someone's wake.
      const draft = ctx.createBufferSource();
      draft.buffer = this.noise;
      draft.loop = true;
      const draftFilter = ctx.createBiquadFilter();
      draftFilter.type = 'lowpass';
      draftFilter.frequency.value = 180;
      const draftGain = ctx.createGain();
      draftGain.gain.value = 0;
      draft.connect(draftFilter).connect(draftGain).connect(master);
      draft.start();
      this.draftGain = draftGain;

      this.started = true;
    } catch {
      // No audio available; the game is perfectly playable silent.
      this.ctx = null;
    }
  }

  private buildVoice(level: number): EngineVoice {
    const ctx = this.ctx!;
    const filter = ctx.createBiquadFilter();
    filter.type = 'lowpass';
    filter.frequency.value = 1400;
    filter.Q.value = 1.2;

    const pan = ctx.createStereoPanner();
    const out = ctx.createGain();
    out.gain.value = level * 0.16;

    const oscs: OscillatorNode[] = [];
    const gains: GainNode[] = [];
    for (const [, amp] of HARMONICS) {
      const osc = ctx.createOscillator();
      osc.type = 'sawtooth';
      const g = ctx.createGain();
      g.gain.value = amp;
      osc.connect(g).connect(filter);
      osc.start();
      oscs.push(osc);
      gains.push(g);
    }

    // Broadband rasp layered over the tones — a V8 is not a pure waveform.
    const rasp = ctx.createBufferSource();
    rasp.buffer = this.noise;
    rasp.loop = true;
    const raspGain = ctx.createGain();
    raspGain.gain.value = 0;
    rasp.connect(raspGain).connect(filter);
    rasp.start();

    filter.connect(pan).connect(out).connect(this.master!);
    return { oscs, gains, filter, out, pan, rasp, raspGain };
  }

  private driveVoice(
    voice: EngineVoice,
    rpm: number,
    throttle: number,
    level: number,
    pan: number,
    wheelSpin: number,
  ): void {
    const ctx = this.ctx!;
    const now = ctx.currentTime;
    const smooth = 0.045;

    // Four-stroke V8: four firing events per crank revolution.
    const firing = clamp((rpm / 60) * 4, 20, 900);
    for (let i = 0; i < voice.oscs.length; i++) {
      const [mult] = HARMONICS[i];
      voice.oscs[i].frequency.setTargetAtTime(firing * mult, now, smooth);
    }

    // On the limiter the ignition cuts, and you can hear it.
    const limiting = rpm > LIMITER_RPM - 120;
    const chop = limiting ? (Math.sin(now * 120) > 0 ? 0.25 : 1) : 1;

    const load = 0.32 + throttle * 0.68;
    voice.out.gain.setTargetAtTime(level * 0.17 * load * chop, now, smooth);
    voice.filter.frequency.setTargetAtTime(
      600 + throttle * 2600 + firing * 2.2 + wheelSpin * 900,
      now,
      smooth,
    );
    // Off throttle at revs: overrun crackle.
    const overrun = throttle < 0.15 && rpm > 4200 ? 0.05 : 0;
    voice.raspGain.gain.setTargetAtTime(level * (0.02 + throttle * 0.05 + overrun), now, smooth);
    voice.pan.pan.setTargetAtTime(clamp(pan, -1, 1), now, 0.08);
  }

  /** Push the current frame's state into the audio graph. */
  update(player: Car, field: readonly Car[], camYaw: number): void {
    if (!this.ctx || !this.player || !this.enabled) return;
    const now = this.ctx.currentTime;

    this.driveVoice(this.player, player.rpm, this.lastThrottle, 1, 0, player.wheelSpin);

    // The three nearest cars get their own voice, panned by where they are.
    const others = field
      .filter((c) => c !== player)
      .map((c) => ({ c, d: Math.hypot(c.x - player.x, c.z - player.z) }))
      .sort((a, b) => a.d - b.d)
      .slice(0, this.rivals.length);

    for (let i = 0; i < this.rivals.length; i++) {
      const entry = others[i];
      if (!entry) {
        this.rivals[i].out.gain.setTargetAtTime(0, now, 0.1);
        continue;
      }
      const { c, d } = entry;
      const level = clamp01(1 - d / 55) * 0.75;
      // Pan by the bearing to the other car relative to where we are looking.
      const bearing = Math.atan2(c.z - player.z, c.x - player.x) - camYaw;
      this.driveVoice(this.rivals[i], c.rpm, 0.8, level, Math.sin(bearing), c.wheelSpin);
    }

    const speed = player.speed;
    this.windGain?.gain.setTargetAtTime(clamp01(speed / 95) ** 2 * 0.16, now, 0.1);
    this.windFilter?.frequency.setTargetAtTime(420 + speed * 9, now, 0.1);
    this.squealGain?.gain.setTargetAtTime(player.slipNoise * 0.2, now, 0.05);
    this.squealFilter?.frequency.setTargetAtTime(1300 + player.slipNoise * 900, now, 0.05);
    this.draftGain?.gain.setTargetAtTime(player.aero.draft * 0.14, now, 0.15);
  }

  private lastThrottle = 0;
  setThrottle(t: number): void {
    this.lastThrottle = t;
  }

  /** A short, hard transient for contact. */
  impact(severity: number): void {
    if (!this.ctx || !this.master || !this.noise || !this.enabled || severity < 0.02) return;
    const ctx = this.ctx;
    const now = ctx.currentTime;

    const src = ctx.createBufferSource();
    src.buffer = this.noise;
    src.playbackRate.value = 0.7 + Math.random() * 0.5;
    const filter = ctx.createBiquadFilter();
    filter.type = 'bandpass';
    filter.frequency.value = 220 + Math.random() * 400;
    filter.Q.value = 1.1;
    const g = ctx.createGain();
    const peak = clamp01(severity) * 0.55;
    g.gain.setValueAtTime(peak, now);
    g.gain.exponentialRampToValueAtTime(0.0001, now + 0.28);
    src.connect(filter).connect(g).connect(this.master);
    src.start(now);
    src.stop(now + 0.3);

    // A low thud under the crash, for weight.
    const thud = ctx.createOscillator();
    thud.type = 'sine';
    thud.frequency.setValueAtTime(90, now);
    thud.frequency.exponentialRampToValueAtTime(38, now + 0.22);
    const tg = ctx.createGain();
    tg.gain.setValueAtTime(peak * 0.8, now);
    tg.gain.exponentialRampToValueAtTime(0.0001, now + 0.24);
    thud.connect(tg).connect(this.master);
    thud.start(now);
    thud.stop(now + 0.26);
  }

  /**
   * The big one. A crack of broadband noise on top of a pitch-dropping sine
   * body, then a long low rumble as it rolls away. `distance` in metres just
   * scales the level, so a wreck across the infield still reads.
   */
  explosion(distance = 0): void {
    if (!this.ctx || !this.master || !this.noise || !this.enabled) return;
    const ctx = this.ctx;
    const now = ctx.currentTime;
    const level = clamp01(1 - distance / 260) * 0.9;
    if (level <= 0.01) return;

    // Initial crack.
    const crack = ctx.createBufferSource();
    crack.buffer = this.noise;
    crack.playbackRate.value = 1.4;
    const crackFilter = ctx.createBiquadFilter();
    crackFilter.type = 'lowpass';
    crackFilter.frequency.setValueAtTime(5200, now);
    crackFilter.frequency.exponentialRampToValueAtTime(220, now + 1.1);
    const crackGain = ctx.createGain();
    crackGain.gain.setValueAtTime(level, now);
    crackGain.gain.exponentialRampToValueAtTime(0.0001, now + 1.5);
    crack.connect(crackFilter).connect(crackGain).connect(this.master);
    crack.start(now);
    crack.stop(now + 1.6);

    // Body: a sine dropping through the floor gives it weight.
    const body = ctx.createOscillator();
    body.type = 'sine';
    body.frequency.setValueAtTime(120, now);
    body.frequency.exponentialRampToValueAtTime(24, now + 0.9);
    const bodyGain = ctx.createGain();
    bodyGain.gain.setValueAtTime(level * 1.1, now);
    bodyGain.gain.exponentialRampToValueAtTime(0.0001, now + 1.2);
    body.connect(bodyGain).connect(this.master);
    body.start(now);
    body.stop(now + 1.3);

    // Tail: the rumble rolling away across the infield.
    const tail = ctx.createBufferSource();
    tail.buffer = this.noise;
    tail.playbackRate.value = 0.55;
    const tailFilter = ctx.createBiquadFilter();
    tailFilter.type = 'lowpass';
    tailFilter.frequency.value = 150;
    const tailGain = ctx.createGain();
    tailGain.gain.setValueAtTime(0.0001, now);
    tailGain.gain.linearRampToValueAtTime(level * 0.5, now + 0.12);
    tailGain.gain.exponentialRampToValueAtTime(0.0001, now + 2.4);
    tail.connect(tailFilter).connect(tailGain).connect(this.master);
    tail.start(now);
    tail.stop(now + 2.5);
  }

  setVolume(v: number): void {
    this.volume = clamp01(v);
    if (this.master && this.ctx) {
      this.master.gain.setTargetAtTime(this.volume, this.ctx.currentTime, 0.05);
    }
  }

  mute(muted: boolean): void {
    this.enabled = !muted;
    if (this.master && this.ctx) {
      this.master.gain.setTargetAtTime(muted ? 0 : this.volume, this.ctx.currentTime, 0.05);
    }
  }

  suspend(): void {
    void this.ctx?.suspend();
  }

  resume(): void {
    void this.ctx?.resume();
  }
}
