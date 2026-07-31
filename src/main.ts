/**
 * Apex Oval — entry point.
 *
 * Wires the fixed-step simulation to the renderer, the HUD, the audio graph and
 * the network session. The simulation never learns about any of them: the race
 * director exposes state, everything else reads it.
 */

import './style.css';

import { FixedLoop } from './core/loop.ts';
import { InputManager } from './core/input.ts';
import { clamp01, formatGap, formatLap } from './core/math.ts';
import { RaceAudio } from './audio/engine.ts';
import { GameView } from './render/view.ts';
import { Effects } from './render/effects.ts';
import { createCarView, updateCarView, type CarView } from './render/car.ts';
import { RaceDirector } from './sim/race.ts';
import { getTrack, trackSpec } from './sim/tracks.ts';
import { emptyInput } from './sim/vehicle.ts';
import type { Car } from './sim/vehicle.ts';
import { submitLap } from './net/leaderboard.ts';
import type { CarPacket, RaceRoom } from './net/room.ts';
import { Hud } from './ui/hud.ts';
import { Menus, loadSettings, saveSettings, type RaceRequest } from './ui/screens.ts';

const PHYSICS_HZ = 120;

type AppState = 'menu' | 'racing' | 'paused' | 'results';

/**
 * Yield a frame to the browser without depending on requestAnimationFrame.
 * A backgrounded tab never fires rAF, so awaiting it during setup would leave
 * anyone who switched tabs mid-load staring at a frozen loading screen when
 * they came back.
 */
function nextFrame(): Promise<void> {
  return new Promise((resolve) => {
    let settled = false;
    const done = () => {
      if (settled) return;
      settled = true;
      resolve();
    };
    requestAnimationFrame(done);
    setTimeout(done, 32);
  });
}

class App {
  private viewport = document.getElementById('viewport') as HTMLElement;
  private uiRoot = document.getElementById('ui') as HTMLElement;
  private boot: HTMLElement;

  private settings = loadSettings();
  private view: GameView;
  private hud = new Hud();
  private menus: Menus;
  private input = new InputManager();
  private audio = new RaceAudio();
  private effects = new Effects();
  private loop: FixedLoop;

  private director: RaceDirector | null = null;
  private carViews = new Map<string, CarView>();
  private room: RaceRoom | null = null;
  private lastRequest: RaceRequest | null = null;

  private state: AppState = 'menu';
  private playerInput = emptyInput();
  private packet: CarPacket = {
    i: '', x: 0, y: 0, z: 0, a: 0, u: 0, v: 0, r: 0, s: 0, t: 0, l: 0, rp: 0, d: 0, w: 0,
  };
  private submittedBest = 0;
  private audioReady = false;

  constructor() {
    this.boot = this.buildBootScreen();
    this.uiRoot.appendChild(this.boot);

    this.view = new GameView(this.viewport);
    this.view.applyQuality(this.settings.quality);
    this.view.mode = this.settings.camera;
    this.view.scene.add(this.effects.group);

    this.hud.setUnits(this.settings.units);
    this.hud.setVisible(false);
    this.uiRoot.appendChild(this.hud.root);

    this.menus = new Menus(this.uiRoot, this.settings);
    this.menus.onStartRace = (req) => void this.startRace(req);
    this.menus.onResume = () => this.resume();
    this.menus.onQuit = () => this.quitToMenu();
    this.menus.onSettingsChanged = () => this.applySettings();

    this.loop = new FixedLoop(
      PHYSICS_HZ,
      (dt) => this.step(dt),
      (alpha, frameDt) => this.render(alpha, frameDt),
    );

    this.input.attach();
    window.addEventListener('resize', () => this.view.resize());
    document.addEventListener('visibilitychange', () => {
      if (document.hidden && this.state === 'racing') this.pause();
    });
    // Browsers require a gesture before audio can start.
    const unlock = () => {
      if (this.audioReady) return;
      this.audioReady = true;
      void this.audio.start().then(() => {
        this.audio.setVolume(this.settings.volume);
        this.audio.mute(this.settings.muted);
      });
    };
    window.addEventListener('pointerdown', unlock, { once: true });
    window.addEventListener('keydown', unlock, { once: true });
  }

  private buildBootScreen(): HTMLElement {
    const boot = document.createElement('div');
    boot.className = 'boot';
    boot.innerHTML = `
      <div class="boot-inner">
        <div class="boot-mark">Apex Oval</div>
        <h1 class="boot-title">Stock Car<br />Series</h1>
        <div class="boot-bar"><i></i></div>
        <div class="boot-status">Building circuits</div>
      </div>`;
    return boot;
  }

  private setBootProgress(fraction: number, text: string): void {
    const bar = this.boot.querySelector('.boot-bar > i') as HTMLElement | null;
    const status = this.boot.querySelector('.boot-status');
    if (bar) bar.style.width = `${clamp01(fraction) * 100}%`;
    if (status) status.textContent = text;
  }

  /** Pre-build the track models so the first race does not stutter. */
  async init(): Promise<void> {
    const ids = ['ironwood', 'cascade', 'harlow', 'verdant'];
    for (let i = 0; i < ids.length; i++) {
      this.setBootProgress(i / ids.length, `Surveying ${trackSpec(ids[i]).name}`);
      getTrack(ids[i]);
      await new Promise((r) => setTimeout(r, 16));
    }
    this.setBootProgress(1, 'Ready');
    await new Promise((r) => setTimeout(r, 260));
    this.boot.classList.add('hide');
    setTimeout(() => this.boot.remove(), 700);
    this.menus.showMain();
    this.view.resize();
  }

  private applySettings(): void {
    saveSettings(this.settings);
    this.hud.setUnits(this.settings.units);
    this.audio.setVolume(this.settings.volume);
    if (this.view.quality !== this.settings.quality) {
      this.view.applyQuality(this.settings.quality);
    }
  }

  // ---------------------------------------------------------------- racing

  private async startRace(req: RaceRequest): Promise<void> {
    this.menus.close();
    this.setBootProgress(0.1, 'Preparing the circuit');
    this.boot.classList.remove('hide');
    if (!this.boot.isConnected) this.uiRoot.appendChild(this.boot);

    this.lastRequest = req;
    this.room = req.room;
    this.teardownRace();

    const spec = trackSpec(req.trackId);
    const remotes =
      this.room?.roster
        .filter((r) => r.id !== this.room?.selfId)
        .map((r) => ({ id: r.id, name: r.name, number: r.number })) ?? [];

    this.director = new RaceDirector({
      trackId: req.trackId,
      session: req.session,
      laps: req.laps,
      fieldSize: Math.max(req.fieldSize, remotes.length + 1),
      playerName: this.settings.driverName,
      playerNumber: this.settings.carNumber,
      seed: this.room ? 424242 : Math.floor(Math.random() * 1e9),
      assists: { ...this.settings.assists },
      cautions: this.settings.cautions && req.session === 'race',
      aiLevel: this.settings.aiLevel,
      setup: { ...this.settings.setup, finalDrive: this.settings.setup.finalDrive || spec.finalDrive },
      remotes,
    });

    // Give the browser a frame between the heavy builds so the boot bar moves.
    await nextFrame();
    this.setBootProgress(0.45, 'Laying asphalt');
    this.view.loadTrack(this.director.track, spec);

    await nextFrame();
    this.setBootProgress(0.8, 'Rolling out the field');
    let sponsor = 0;
    for (const car of this.director.cars) {
      const view = createCarView(car, sponsor++);
      this.carViews.set(car.id, view);
      this.view.carRoot.add(view.group);
    }

    this.submittedBest = 0;
    this.input.reset();
    this.input.enabled = true;
    this.view.mode = this.settings.camera;
    this.hud.setVisible(true);
    this.state = 'racing';

    this.setBootProgress(1, 'Green flag');
    await new Promise((r) => setTimeout(r, 180));
    this.boot.classList.add('hide');

    this.loop.start();
  }

  private teardownRace(): void {
    for (const [, view] of this.carViews) {
      this.view.carRoot.remove(view.group);
      view.dispose();
    }
    this.carViews.clear();
    this.effects.clear();
    this.director = null;
  }

  private step(dt: number): void {
    const director = this.director;
    if (!director || this.state !== 'racing') return;

    this.input.sample(dt, this.playerInput);
    this.audio.setThrottle(this.playerInput.throttle);

    // Remote cars are moved by the network, not by the physics.
    this.applyRemoteState();

    director.step(dt, this.playerInput);

    if (this.room) {
      const p = director.player;
      this.packet.i = this.room.selfId;
      this.packet.x = p.x;
      this.packet.y = p.y;
      this.packet.z = p.z;
      this.packet.a = p.yaw;
      this.packet.u = p.u;
      this.packet.v = p.v;
      this.packet.r = p.r;
      this.packet.s = p.s;
      this.packet.t = p.t;
      this.packet.l = p.lap;
      this.packet.rp = p.rpm;
      this.packet.d = p.damage;
      this.packet.w = p.wheelSpin;
      this.room.send(this.packet);
    }

    if (director.raceOver && this.state === 'racing') {
      this.finishRace();
    }
  }

  private applyRemoteState(): void {
    const director = this.director;
    if (!director || !this.room) return;
    for (const [id, car] of director.remoteCars) {
      if (!this.room.sample(id, this.packet)) continue;
      car.x = this.packet.x;
      car.y = this.packet.y;
      car.z = this.packet.z;
      car.yaw = this.packet.a;
      car.u = this.packet.u;
      car.v = this.packet.v;
      car.r = this.packet.r;
      car.s = this.packet.s;
      car.t = this.packet.t;
      car.lap = this.packet.l;
      car.rpm = this.packet.rp;
      car.damage = this.packet.d;
      car.wheelSpin = this.packet.w;
      car.bodyBank = director.track.bankAt(car.s);
    }
  }

  private render(_alpha: number, frameDt: number): void {
    const director = this.director;
    if (!director) return;

    // Discrete key actions are polled here so a menu press is never missed.
    if (this.input.pressed('camera')) {
      this.settings.camera = this.view.cycleCamera();
      saveSettings(this.settings);
    }
    if (this.input.pressed('pause')) {
      if (this.state === 'racing') this.pause();
      else if (this.state === 'paused') this.resume();
    }
    if (this.state === 'racing') {
      if (this.input.pressed('reset')) director.resetPlayer();
      if (this.input.pressed('pit')) director.togglePlayerPit();
    }
    this.input.endFrame();

    const player = director.player;
    for (const car of director.cars) {
      const view = this.carViews.get(car.id);
      if (!view) continue;
      const dist = Math.hypot(car.x - player.x, car.z - player.z);
      updateCarView(view, car, frameDt, dist < 140 ? 1 : 0);

      if (car.explosionPending) {
        car.explosionPending = false;
        this.effects.explode(car.x, car.y + 0.75, car.z, car.y);
        this.audio.explosion(dist);
      }
      // Wrecks keep burning until the recovery crew takes them away.
      if (car.destroyed && !car.retired) {
        this.effects.emitSmoke(car.id, car.x, car.y + 0.85, car.z, frameDt);
      }

      // A recovered wreck is gone; on the cheap preset, so is the far field.
      view.group.visible =
        !car.retired && (this.view.quality === 'low' ? dist < 260 : true);
    }

    this.effects.update(frameDt);
    this.view.render(player, director.track, frameDt, this.loop.simTime);

    this.hud.update(director, this.state === 'racing');
    if (this.room) {
      this.hud.setOnline(true, this.room.roster.length, this.room.connected);
    }

    // Audio follows the camera so panning matches what is on screen.
    this.audio.update(player, director.cars, -this.view.camera.rotation.y);
    if (player.lastImpact > 0.05) {
      this.audio.impact(player.lastImpact);
      player.lastImpact = 0;
    }

    this.maybeSubmitLap(player);
  }

  private maybeSubmitLap(player: Car): void {
    const director = this.director;
    if (!director) return;
    if (player.bestLap <= 0 || player.bestLap === this.submittedBest) return;
    this.submittedBest = player.bestLap;
    const assisted =
      this.settings.assists.abs ||
      this.settings.assists.tractionControl ||
      this.settings.assists.stability;
    void submitLap(
      director.options.trackId,
      this.settings.driverName,
      player.bestLap,
      this.settings.carNumber,
      assisted,
    );
  }

  // ------------------------------------------------------------ transitions

  private pause(): void {
    if (this.state !== 'racing') return;
    this.state = 'paused';
    this.input.enabled = false;
    this.audio.suspend();
    this.hud.setVisible(false);
    this.menus.showPause(() => {
      if (this.lastRequest) void this.startRace(this.lastRequest);
    });
  }

  private resume(): void {
    if (this.state !== 'paused') return;
    this.menus.close();
    this.state = 'racing';
    this.input.enabled = true;
    this.input.reset();
    this.audio.resume();
    this.hud.setVisible(true);
  }

  private finishRace(): void {
    const director = this.director;
    if (!director) return;
    this.state = 'results';
    this.input.enabled = false;
    this.hud.setVisible(false);
    this.audio.suspend();

    const rows = director.standings.map((s) => ({
      position: s.position,
      name: s.car.name,
      number: s.car.number,
      laps: s.car.lap - (s.car.finished ? 1 : 0),
      best: s.car.bestLap,
      gap: s.position === 1 ? '—' : s.lapsDown > 0 ? `+${s.lapsDown} lap${s.lapsDown > 1 ? 's' : ''}` : formatGap(s.leaderGap),
    }));

    const me = director.playerStanding;
    const fastest = director.fastestLap();
    const spec = trackSpec(director.options.trackId);
    const title = director.player.destroyed
      ? 'Retired — Heavy Crash'
      : me?.position === 1
        ? 'Race Winner'
        : `Finished P${me?.position ?? '-'}`;
    const note = fastest
      ? `Fastest lap of the race: ${formatLap(fastest.time)} by ${fastest.car.name}.`
      : '';

    this.menus.showResults(title, `${spec.name} · ${director.lapsTotal} laps`, rows, note, () => {
      if (this.lastRequest) void this.startRace(this.lastRequest);
    });
  }

  private quitToMenu(): void {
    this.loop.stop();
    this.teardownRace();
    if (this.room) {
      void this.room.leave();
      this.room = null;
      this.menus.room = null;
    }
    this.state = 'menu';
    this.input.enabled = true;
    this.input.reset();
    this.hud.setVisible(false);
    this.hud.setOnline(false, 0, false);
    this.audio.suspend();
    this.menus.showMain();
  }
}

const app = new App();
void app.init();

if (import.meta.env.DEV) {
  // Dev-only handle so the game can be driven from the console when debugging
  // physics or rendering. Stripped from production builds.
  (window as unknown as { apexOval: App }).apexOval = app;
}
