/**
 * Race director.
 *
 * Owns the field, drives the fixed-step simulation, and runs race control:
 * lap counting, standings, flags, cautions, pit road and the finish. Everything
 * above this layer (renderer, HUD, netcode) reads from it and never mutates the
 * simulation directly.
 */

import { clamp, clamp01, formatLap, mulberry32 } from '../core/math.ts';
import { AIDriver } from './ai.ts';
import { computeAero } from './aero.ts';
import { resolveCarContacts, resolveWalls } from './collision.ts';
import { buildField, playerProfile } from './roster.ts';
import type { DriverProfile } from './roster.ts';
import { getTrack, trackSpec } from './tracks.ts';
import type { Track } from './track.ts';
import { Car, CHASSIS, defaultSetup, emptyInput } from './vehicle.ts';
import type { Assists, CarSetup, DriverInput } from './vehicle.ts';

export type SessionKind = 'practice' | 'qualify' | 'race';
export type Flag = 'countdown' | 'green' | 'yellow' | 'white' | 'checkered';

export interface RaceOptions {
  trackId: string;
  session: SessionKind;
  laps: number;
  fieldSize: number;
  playerName: string;
  playerNumber: number;
  seed: number;
  assists: Assists;
  cautions: boolean;
  /** 0..1 — scales AI pace so the field can be matched to the driver. */
  aiLevel: number;
  setup: CarSetup;
  /**
   * Other humans in the room. Their cars are simulated on their own machines;
   * here they take a grid slot, draft, collide and appear in the standings, but
   * their state arrives over the wire rather than from `Car.step`.
   */
  remotes?: { id: string; name: string; number: number }[];
}

export interface Standing {
  car: Car;
  position: number;
  /** Time gap to the car ahead, seconds. */
  interval: number;
  /** Time gap to the leader, seconds. */
  leaderGap: number;
  lapsDown: number;
}

/** How long a full service takes: four tyres and a full tank. */
const PIT_SERVICE_TIME = 12.4;

export class RaceDirector {
  readonly track: Track;
  readonly options: RaceOptions;
  readonly cars: Car[] = [];
  readonly player: Car;
  private ai = new Map<string, AIDriver>();
  private inputs = new Map<string, DriverInput>();
  private prevS = new Map<string, number>();
  private pitBox = new Map<string, number>();
  private serviceTimer = new Map<string, number>();

  readonly profiles = new Map<string, DriverProfile>();
  /** Cars driven by other humans, keyed by their room id. */
  readonly remoteCars = new Map<string, Car>();

  flag: Flag = 'countdown';
  /** Seconds until the green flag. */
  countdown = 5.5;
  time = 0;
  standings: Standing[] = [];
  raceOver = false;
  /** Message the HUD shows as a transient banner. */
  notice = '';
  noticeUntil = 0;

  private cautionTimer = 0;
  private cautionCooldown = 25;
  private restrictor: number;
  private stallTimer = new Map<string, number>();
  private strandedTimer = new Map<string, number>();

  constructor(options: RaceOptions) {
    this.options = options;
    this.track = getTrack(options.trackId);
    this.restrictor = trackSpec(options.trackId).restrictor;

    const fieldSize = clamp(options.fieldSize, 1, 40);
    const remotes = options.remotes ?? [];
    const aiCount = Math.max(0, fieldSize - 1 - remotes.length);
    const field = buildField(aiCount, options.seed);

    // The player starts mid-pack in a race, alone in practice.
    const playerGrid =
      options.session === 'race' ? Math.min(aiCount, Math.floor(fieldSize / 2)) : 0;

    const pProfile = playerProfile(options.playerName || 'You', options.playerNumber);
    this.player = new Car(
      'player',
      'player',
      pProfile.name,
      pProfile.number,
      pProfile.colors,
      { ...options.setup },
    );
    this.player.assists = { ...options.assists };
    this.profiles.set('player', pProfile);

    let gridIndex = 0;
    const order: Car[] = [];
    for (let i = 0; i < aiCount; i++) {
      const prof = field[i];
      const car = new Car(
        `ai${i}`,
        'ai',
        prof.name,
        prof.number,
        prof.colors,
        defaultSetup(trackSpec(options.trackId).finalDrive),
      );
      // The AI drives without assists; the model is the same either way.
      car.assists = { abs: false, tractionControl: false, stability: false, autoGearbox: true };
      this.profiles.set(car.id, prof);
      const driver = new AIDriver(car, prof, mulberry32(options.seed + i * 7919));
      this.ai.set(car.id, driver);
      order.push(car);
    }

    // Human opponents get a livery from the same palette pool as the AI, so a
    // room full of players still looks like a field rather than a parade of
    // identical cars.
    const remoteProfiles = buildField(remotes.length, options.seed + 5000);
    remotes.forEach((r, i) => {
      const colors = remoteProfiles[i]?.colors ?? { base: 0x4aa8ff, accent: 0xffffff, trim: 0x1d3557 };
      const car = new Car(
        r.id,
        'remote',
        r.name,
        r.number,
        colors,
        defaultSetup(trackSpec(options.trackId).finalDrive),
      );
      this.remoteCars.set(r.id, car);
      order.push(car);
    });

    order.splice(playerGrid, 0, this.player);

    const startSpeed = options.session === 'race' ? 24 : 0;
    for (const car of order) {
      const slot = this.track.gridSlot(gridIndex++);
      car.placeOnTrack(this.track, slot.s, slot.t, startSpeed);
      this.cars.push(car);
      this.inputs.set(car.id, emptyInput());
      this.prevS.set(car.id, car.s);
      this.stallTimer.set(car.id, 0);
      // Staggered pit boxes down pit road.
      this.pitBox.set(
        car.id,
        this.track.wrapS(this.track.pitStart + 26 + (gridIndex - 1) * 13),
      );
      this.serviceTimer.set(car.id, 0);
    }

    // Scale AI pace to the chosen difficulty.
    for (const [, driver] of this.ai) {
      const p = driver.profile;
      p.skill = clamp01(p.skill * (0.86 + options.aiLevel * 0.16));
    }

    if (options.session !== 'race') {
      this.flag = 'green';
      this.countdown = 0;
    }
  }

  get lapsTotal(): number {
    return this.options.laps;
  }

  get leader(): Car | undefined {
    return this.standings[0]?.car;
  }

  get playerStanding(): Standing | undefined {
    return this.standings.find((s) => s.car === this.player);
  }

  private say(text: string, seconds = 3): void {
    this.notice = text;
    this.noticeUntil = this.time + seconds;
  }

  /** Total distance covered, used to order the field. */
  private progress(car: Car): number {
    return car.lap * this.track.length + car.s;
  }

  playerWantsPit = false;

  /** Flags the intent to pit; the driver still has to hit the entry. */
  togglePlayerPit(): void {
    this.playerWantsPit = !this.playerWantsPit;
    this.say(this.playerWantsPit ? 'Pit this time by' : 'Staying out', 2);
  }

  step(dt: number, playerInput: DriverInput): void {
    this.time += dt;

    // --- flags --------------------------------------------------------------
    if (this.flag === 'countdown') {
      this.countdown -= dt;
      if (this.countdown <= 0) {
        this.flag = 'green';
        this.say('Green flag', 2.5);
      }
    }
    this.cautionCooldown = Math.max(0, this.cautionCooldown - dt);
    if (this.flag === 'yellow') {
      this.cautionTimer -= dt;
      if (this.cautionTimer <= 0) {
        this.flag = 'green';
        this.cautionCooldown = 30;
        this.say('Back to green', 2.5);
      }
    }

    const racing = this.flag === 'green' || this.flag === 'white';
    const underCaution = this.flag === 'yellow';

    // --- aerodynamic interaction across the whole field ---------------------
    computeAero(this.cars, this.track);

    // --- per-car update -----------------------------------------------------
    for (const car of this.cars) {
      // Remote cars are driven over the wire; recovered wrecks are parked.
      if (car.kind === 'remote' || car.retired) continue;

      const input = this.inputs.get(car.id) ?? emptyInput();
      if (car === this.player) {
        input.throttle = playerInput.throttle;
        input.brake = playerInput.brake;
        input.steer = playerInput.steer;
        input.shiftUp = playerInput.shiftUp;
        input.shiftDown = playerInput.shiftDown;
      } else {
        const driver = this.ai.get(car.id);
        if (driver) {
          const lapsRemaining = this.lapsTotal - car.lap;
          driver.update(dt, this.track, this.cars, input, lapsRemaining, racing && !underCaution);
          if (underCaution) {
            // Under yellow the field closes up and holds station.
            input.throttle *= 0.55;
          }
        }
      }

      // Pit road: the limiter engages inside the lane, and service runs when
      // the car is stopped in its own box.
      const inLane = this.track.inPitLane(car.s, car.t);
      car.inPit = inLane;
      const limiter = inLane;

      if (inLane) {
        const box = this.pitBox.get(car.id) ?? 0;
        const dBox = Math.abs(this.track.deltaS(car.s, box));
        let timer = this.serviceTimer.get(car.id) ?? 0;
        if (dBox < 4 && car.speed < 2.2) {
          timer += dt;
          if (timer >= PIT_SERVICE_TIME) {
            car.fuel = CHASSIS.fuelCapacity;
            for (const w of car.wheels) {
              w.wear = 0;
              w.temp = 60;
            }
            car.damage = Math.max(0, car.damage - 0.6);
            timer = 0;
            const driver = this.ai.get(car.id);
            driver?.clearPitRequest();
            if (car === this.player) {
              this.playerWantsPit = false;
              this.say('Service complete — go!', 2);
            }
          }
        } else if (dBox > 20) {
          timer = 0;
        }
        this.serviceTimer.set(car.id, timer);
      }

      car.lastImpact *= 0.9;
      car.step(dt, input, this.track, this.restrictor, limiter);
    }

    // --- contacts -----------------------------------------------------------
    resolveCarContacts(this.cars, this.track);
    resolveWalls(this.cars, this.track);

    // --- destruction --------------------------------------------------------
    // A car that takes 100% damage is done: it blows up, loses its engine, and
    // the wreck is recovered a few seconds later so it stops bringing out
    // cautions and blocking the racing line.
    for (const car of this.cars) {
      if (!car.destroyed && car.damage >= 1) {
        car.destroyed = true;
        car.destroyedAt = this.time;
        car.explosionPending = true;
        car.inPit = false;
        this.say(`${car.name} is out — heavy crash`, 4.5);
        if (this.options.cautions && this.flag === 'green') {
          this.flag = 'yellow';
          this.cautionTimer = 22;
          this.cautionCooldown = 30;
        }
      }

      if (car.destroyed && !car.retired && this.time - car.destroyedAt > 13) {
        // Practice is for practising; put the player back together rather than
        // ending the session over one mistake.
        if (car === this.player && this.options.session !== 'race') {
          car.repair(this.track);
        } else {
          car.retired = true;
          car.u = 0;
          car.v = 0;
          car.r = 0;
        }
      }
    }

    // Once the player's car is gone the race is over for them.
    if (
      this.player.destroyed &&
      this.options.session === 'race' &&
      this.time - this.player.destroyedAt > 6
    ) {
      this.raceOver = true;
    }

    // --- recovery -----------------------------------------------------------
    // A stranded AI car parked against a wall would otherwise sit there for the
    // rest of the race and drag the whole field's lap chart with it. The player
    // is left alone — they have a reset key and can choose when to use it.
    for (const car of this.cars) {
      if (car === this.player || car.kind === 'remote' || car.finished) continue;
      if (car.destroyed || car.retired) continue;
      const stuck = car.speed < 3.5 && !car.inPit;
      const t = (this.strandedTimer.get(car.id) ?? 0) + (stuck ? dt : -dt * 4);
      const clamped = Math.max(0, t);
      if (clamped > 6) {
        car.resetToTrack(this.track);
        this.strandedTimer.set(car.id, 0);
      } else {
        this.strandedTimer.set(car.id, clamped);
      }
    }

    // --- lap counting -------------------------------------------------------
    for (const car of this.cars) {
      const prev = this.prevS.get(car.id) ?? car.s;
      const L = this.track.length;
      const crossed = prev > L * 0.72 && car.s < L * 0.28;
      if (crossed && !car.finished) {
        if (car.lap === 0) {
          car.lapStart = this.time;
          car.lap = 1;
        } else {
          const lapTime = this.time - car.lapStart;
          car.lastLap = lapTime;
          if (lapTime > 4 && (car.bestLap === 0 || lapTime < car.bestLap)) {
            car.bestLap = lapTime;
            if (car === this.player && this.options.session !== 'race') {
              this.say(`Best lap ${formatLap(lapTime)}`, 2.4);
            }
          }
          car.lapStart = this.time;
          car.lap++;
          if (this.options.session === 'race' && car.lap > this.lapsTotal) {
            car.finished = true;
            car.finishTime = this.time;
          }
        }
      }
      this.prevS.set(car.id, car.s);
    }

    // --- standings ----------------------------------------------------------
    const ordered = [...this.cars].sort((a, b) => {
      if (a.finished !== b.finished) return a.finished ? -1 : 1;
      if (a.finished && b.finished) return a.finishTime - b.finishTime;
      return this.progress(b) - this.progress(a);
    });

    this.standings = ordered.map((car, i) => {
      const leaderProgress = this.progress(ordered[0]);
      const gapMetres = leaderProgress - this.progress(car);
      const speed = Math.max(12, car.speed);
      const lapsDown = Math.floor(gapMetres / this.track.length);
      const aheadGap = i === 0 ? 0 : (this.progress(ordered[i - 1]) - this.progress(car)) / speed;
      return {
        car,
        position: i + 1,
        interval: aheadGap,
        leaderGap: gapMetres / speed,
        lapsDown,
      };
    });

    // --- race control -------------------------------------------------------
    if (this.options.session === 'race' && !this.raceOver) {
      const leaderCar = ordered[0];
      if (leaderCar.lap === this.lapsTotal && this.flag === 'green') {
        this.flag = 'white';
        this.say('White flag — last lap', 3);
      }
      if (leaderCar.finished) {
        if (this.flag !== 'checkered') {
          this.flag = 'checkered';
          this.say(`${leaderCar.name} takes the win`, 5);
        }
        // Everyone still running gets one more lap to complete.
        if (this.player.finished || this.time - leaderCar.finishTime > 45) {
          this.raceOver = true;
        }
      }
    }

    // --- cautions -----------------------------------------------------------
    if (this.options.cautions && racing && this.cautionCooldown <= 0 && !this.raceOver) {
      for (const car of this.cars) {
        // A wreck already brought its own caution out; do not let it keep
        // throwing them while it waits to be recovered.
        if (car.destroyed || car.retired) continue;
        const stalled = this.stallTimer.get(car.id) ?? 0;
        // A car crawling on the racing surface, or one that has ended up well
        // off it, is a caution. Running the apron is not.
        const offTrack = car.t < this.track.halfWidth * -1 - 1.5 ||
          car.t > this.track.halfWidth + this.track.apron + 3;
        const crawling = !car.inPit && car.lap > 0 && (car.speed < 11 || offTrack);
        const next = crawling ? stalled + dt : 0;
        this.stallTimer.set(car.id, next);
        if (next > 2.4) {
          this.flag = 'yellow';
          this.cautionTimer = 22;
          this.say(`Caution — ${car.name} is slowing`, 4);
          this.stallTimer.set(car.id, 0);
          break;
        }
      }
    }
  }

  /** Put a stranded car back on the racing surface, pointing the right way. */
  resetPlayer(): void {
    this.player.resetToTrack(this.track);
    this.say('Back on track', 2);
  }

  /** Best lap across the whole field, for the results screen. */
  fastestLap(): { car: Car; time: number } | null {
    let best: { car: Car; time: number } | null = null;
    for (const car of this.cars) {
      if (car.bestLap > 0 && (!best || car.bestLap < best.time)) {
        best = { car, time: car.bestLap };
      }
    }
    return best;
  }
}
