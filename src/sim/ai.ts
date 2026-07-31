/**
 * AI drivers.
 *
 * The goal is a field that races you rather than one that follows a rail and
 * politely moves over. Each driver:
 *
 *   - reads a precomputed speed profile for the track, derived from the *same*
 *     tyre model the physics uses, so their limit and yours agree;
 *   - steers by pure pursuit to a lookahead point on their chosen lane;
 *   - chooses that lane by actually looking for room — inside, outside, or hold
 *     station in the draft;
 *   - defends, makes mistakes, and gets loose in dirty air like everyone else.
 *
 * There is no rubber-banding anywhere in this file. If you are quicker than the
 * field you will drive away from it.
 */

import { G, clamp, clamp01, damp, mod, randRange, sign, smoothstep } from '../core/math.ts';
import { corneringLimit } from './aero.ts';
import type { DriverProfile } from './roster.ts';
import type { Track } from './track.ts';
import type { Car, DriverInput } from './vehicle.ts';
import { CHASSIS, maxSteerAtSpeed } from './vehicle.ts';

/**
 * Reference peak friction for the speed profile. Deliberately below the tyre's
 * true peak: the profile assumes load is split evenly across four wheels, but a
 * real corner transfers it onto two, so the achievable limit is lower than an
 * even-split calculation suggests.
 */
const PROFILE_MU = 1.42;

/**
 * The closed-form limit assumes every tyre reaches peak grip at the same moment
 * and that none of their capacity is spent on longitudinal force. Neither holds
 * in the full four-wheel model — a car on throttle is already using part of the
 * rear friction circle — so the profile is scaled to match what the simulation
 * actually sustains. Calibrated against `npm run simcheck`.
 */
const PROFILE_CALIBRATION = 0.82;
/** Deceleration assumed when working backwards to find braking points. */
const PROFILE_BRAKE = 11.5;

const profileCache = new WeakMap<Track, Float32Array>();

/**
 * Maximum speed at every point on the track, limited both by cornering grip and
 * by having to slow down for whatever comes next.
 *
 * The backward pass is the important half: it turns a per-point grip limit into
 * a driveable speed profile with real braking zones.
 */
export function speedProfile(track: Track): Float32Array {
  const cached = profileCache.get(track);
  if (cached) return cached;

  const n = track.n;
  const mass = CHASSIS.massDry + 40;
  const v = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    const k = Math.abs(track.curvature[i]);
    const radius = k < 1e-5 ? 1e5 : 1 / k;
    v[i] =
      corneringLimit(radius, track.bank[i], mass, PROFILE_MU, CHASSIS.clA, G) *
      PROFILE_CALIBRATION;
  }

  // Walk backwards around the loop until the braking zones stop changing.
  for (let pass = 0; pass < 3; pass++) {
    for (let k = n - 1; k >= 0; k--) {
      const next = (k + 1) % n;
      const limit = Math.sqrt(v[next] * v[next] + 2 * PROFILE_BRAKE * track.ds);
      if (v[k] > limit) v[k] = limit;
    }
  }

  profileCache.set(track, v);
  return v;
}

type Move = 'hold' | 'inside' | 'outside';

export class AIDriver {
  readonly car: Car;
  readonly profile: DriverProfile;
  private rng: () => number;

  /** Lateral offset the driver is currently aiming for. */
  private lane: number;
  private laneTarget: number;
  private preferredLane: number;
  private move: Move = 'hold';
  private moveTimer = 0;
  private commitTimer = 0;

  private speedIntegral = 0;
  private crossIntegral = 0;
  private lastThrottle = 0;
  private mistakeTimer = 0;
  private mistakeScale = 1;
  private nextMistakeIn: number;

  wantsPit = false;

  constructor(car: Car, profile: DriverProfile, rng: () => number) {
    this.car = car;
    this.profile = profile;
    this.rng = rng;
    this.preferredLane = randRange(rng, -0.55, 0.55);
    this.lane = car.t;
    this.laneTarget = this.preferredLane;
    this.nextMistakeIn = randRange(rng, 12, 55);
  }

  /**
   * Pace as a fraction of the theoretical limit. Skill sets the baseline; worn
   * tyres, a heavy fuel load and dirty air all take a little more away.
   */
  private paceFactor(): number {
    const c = this.car;
    const skill = 0.878 + this.profile.skill * 0.077;
    const wear = 1 - c.tyreWear * 0.055;
    const fuel = 1 - (c.fuel / CHASSIS.fuelCapacity) * 0.012;
    const dirty = 1 - c.aero.frontLoss * 0.045;
    const damage = 1 - c.damage * 0.22;
    return skill * wear * fuel * dirty * damage * this.mistakeScale;
  }

  /** Room available on each side before running out of racing surface. */
  private laneLimits(track: Track): [number, number] {
    const hw = track.halfWidth - 1.35;
    return [-hw, hw];
  }

  /**
   * Look at the traffic and decide where to put the car. Returns a lateral
   * offset in metres and, as a side effect, sets the current move.
   */
  private chooseLane(track: Track, cars: readonly Car[], dt: number): number {
    const c = this.car;
    const [loLimit, hiLimit] = this.laneLimits(track);
    this.moveTimer -= dt;
    this.commitTimer -= dt;

    let ahead: Car | null = null;
    let aheadGap = Infinity;
    let blockedInside = 0;
    let blockedOutside = 0;
    let alongside = 0;

    for (const other of cars) {
      if (other === c) continue;
      const ds = track.deltaS(other.s, c.s);
      const dt2 = other.t - c.t;
      if (Math.abs(dt2) > 11) continue;

      // Someone level with us: never turn into them.
      if (ds > -6 && ds < 6.5 && Math.abs(dt2) < 4.2) {
        alongside += sign(dt2);
      }
      if (ds > 0 && ds < 46) {
        if (Math.abs(dt2) < 3.0 && ds < aheadGap) {
          aheadGap = ds;
          ahead = other;
        }
        // Track which side is occupied by traffic we would move into.
        const w = 1 - smoothstep(10, 46, ds);
        if (dt2 > 1.2 && dt2 < 8) blockedInside += w;
        if (dt2 < -1.2 && dt2 > -8) blockedOutside += w;
      }
    }

    // Hold the racing lane by default, drifting toward personal preference.
    let target = this.preferredLane;

    if (ahead && this.commitTimer <= 0) {
      const closing = c.speed - ahead.speed;
      const wantsPass = closing > 0.4 || aheadGap < 14;
      if (wantsPass) {
        const insideRoom = hiLimit - c.t;
        const outsideRoom = c.t - loLimit;
        const patienceHold = this.profile.patience * 0.8;
        // Sitting in the draft is often faster than pulling out early — the
        // patient drivers wait for the run, the aggressive ones go now.
        const drafting = aheadGap > 8 && aheadGap < 34;
        if (drafting && this.rng() < patienceHold * dt * 2.2) {
          this.move = 'hold';
        } else {
          const insideScore = insideRoom * 1.0 - blockedInside * 9 + this.profile.aggression * 2;
          const outsideScore = outsideRoom * 1.0 - blockedOutside * 9;
          const choice: Move = insideScore >= outsideScore ? 'inside' : 'outside';
          if (this.move !== choice) {
            this.move = choice;
            this.moveTimer = randRange(this.rng, 2.4, 5.2);
            this.commitTimer = 1.1;
          }
        }
      }
    }

    if (this.moveTimer <= 0 && this.move !== 'hold') this.move = 'hold';

    if (this.move === 'inside') target = hiLimit * 0.86;
    else if (this.move === 'outside') target = loLimit * 0.86;
    else if (ahead && aheadGap < 30) {
      // Line up in the draft, slightly offset so the nose gets clean air.
      target = ahead.t + (this.preferredLane > ahead.t ? 0.6 : -0.6);
    }

    // Hard avoidance always wins over strategy.
    if (alongside > 0) target = Math.min(target, c.t - 0.9);
    if (alongside < 0) target = Math.max(target, c.t + 0.9);

    this.laneTarget = clamp(target, loLimit, hiLimit);
    // Move across the track at a believable rate rather than teleporting lanes.
    this.lane = damp(this.lane, this.laneTarget, 1.35, dt);
    return this.lane;
  }

  update(
    dt: number,
    track: Track,
    cars: readonly Car[],
    out: DriverInput,
    lapsRemaining: number,
    racing: boolean,
  ): DriverInput {
    const c = this.car;
    const prof = speedProfile(track);

    // --- mistakes -----------------------------------------------------------
    this.mistakeTimer -= dt;
    this.nextMistakeIn -= dt;
    if (this.nextMistakeIn <= 0 && this.mistakeTimer <= 0) {
      const proneness = 1 - this.profile.consistency;
      this.mistakeTimer = randRange(this.rng, 0.5, 1.7) * proneness;
      this.mistakeScale = 1 - randRange(this.rng, 0.02, 0.09) * proneness;
      this.nextMistakeIn = randRange(this.rng, 14, 70) / Math.max(0.15, proneness);
    }
    if (this.mistakeTimer <= 0) this.mistakeScale = damp(this.mistakeScale, 1, 2, dt);

    // --- pit strategy -------------------------------------------------------
    const fuelPerLap = 1.35 * (track.length / 2400);
    const lapsOfFuel = c.fuel / Math.max(0.15, fuelPerLap);
    if (!this.wantsPit && racing && lapsRemaining > 3) {
      if (lapsOfFuel < 1.6 || (c.tyreWear > 0.82 && lapsRemaining > 12)) this.wantsPit = true;
    }

    const lane = this.chooseLane(track, cars, dt);
    const inPitLane = c.inPit;

    // --- speed target -------------------------------------------------------
    const speed = c.speed;
    const idx = mod(Math.round(c.s / track.ds), track.n);
    let target = prof[idx];

    // Look ahead far enough to start slowing in time for whatever is coming.
    const horizon = Math.max(30, speed * 2.4);
    const steps = Math.max(4, Math.round(horizon / track.ds));
    for (let k = 1; k <= steps; k++) {
      const i = mod(idx + k, track.n);
      const dist = k * track.ds;
      const reachable = Math.sqrt(prof[i] * prof[i] + 2 * PROFILE_BRAKE * dist);
      if (reachable < target) target = reachable;
    }
    target *= this.paceFactor();

    if (this.wantsPit && track.inPitWindow(c.s)) target = Math.min(target, 26);
    if (inPitLane) target = Math.min(target, 14.5);
    if (!racing) target = Math.min(target, 24);

    // Do not drive into the back of someone.
    for (const other of cars) {
      if (other === c) continue;
      const ds = track.deltaS(other.s, c.s);
      if (ds < 0.5 || ds > 34) continue;
      if (Math.abs(other.t - c.t) > 2.6) continue;
      const closing = speed - other.speed;
      if (closing <= 0) continue;
      // Speed we can carry and still stop in the gap available, keeping a car
      // length in hand so a small closing rate does not become contact.
      const safe = Math.sqrt(Math.max(0, other.speed * other.speed + 2 * 7.5 * Math.max(0, ds - 7)));
      if (safe < target) target = safe;
    }

    // --- throttle / brake ---------------------------------------------------
    const err = target - speed;
    this.speedIntegral = clamp(this.speedIntegral + err * dt * 0.5, -3, 3);
    const demand = err * 0.42 + this.speedIntegral * 0.22;
    if (demand >= 0) {
      out.throttle = clamp01(demand);
      out.brake = 0;
    } else {
      out.throttle = 0;
      out.brake = clamp01(-demand * 0.55);
    }

    // A real driver feeds the throttle in and backs out when the rear starts to
    // go. The AI runs without electronic aids, so this stands in for the right
    // foot: without it every car snaps into a spin on corner exit.
    const beta = Math.atan2(c.v, Math.max(3, c.u));
    const rearSlip = (c.wheels[2].slipRatio + c.wheels[3].slipRatio) * 0.5;
    if (rearSlip > 0.14) out.throttle *= clamp01(1 - (rearSlip - 0.14) * 4.5);
    if (Math.abs(beta) > 0.05) out.throttle *= clamp01(1 - (Math.abs(beta) - 0.05) * 7);
    // Roll onto the power rather than stamping on it.
    out.throttle = Math.min(out.throttle, this.lastThrottle + dt * 3.2);
    this.lastThrottle = out.throttle;
    if (c.starved) out.throttle = 0;

    // --- steering: pure pursuit --------------------------------------------
    const lookahead = clamp(7 + speed * 0.62, 11, 58);
    const targetS = track.wrapS(c.s + lookahead);
    const targetT = inPitLane ? track.pitLaneT : lane;
    const p = track.position(targetS, targetT);
    const dx = p.x - c.x;
    const dz = p.z - c.z;
    // Angle to the target point in the car's own frame.
    const cosY = Math.cos(c.yaw);
    const sinY = Math.sin(c.yaw);
    const localX = dx * cosY + dz * sinY;
    const localY = -dx * sinY + dz * cosY;
    const dist = Math.max(2, Math.hypot(localX, localY));
    // Pure pursuit curvature -> road wheel angle.
    const curvature = (2 * localY) / (dist * dist);
    let steerAngle = Math.atan(curvature * CHASSIS.wheelbase);

    // Pure pursuit is purely geometric: it asks for the steer angle that would
    // follow the path with no slip at all. A real tyre needs several degrees of
    // slip to make force, so on its own this understeers wide every corner and
    // never recovers. Cross-track PID supplies the extra lock and self-tunes to
    // however much the car happens to need.
    //
    // The derivative term is not optional. Lateral position responds to steering
    // through two integrations, so proportional-plus-integral alone oscillates,
    // and each swing gets bigger until the car is in the wall.
    const phi = c.yaw - track.headingAt(c.s);
    const lateralRate = c.u * Math.sin(phi) + c.v * Math.cos(phi);
    const laneErr = targetT - c.t;
    this.crossIntegral = clamp(this.crossIntegral + laneErr * dt, -10, 10);
    steerAngle += clamp(
      laneErr * 0.006 + this.crossIntegral * 0.0015 - lateralRate * 0.022,
      -0.16,
      0.16,
    );

    // Catch the slide: steer toward the direction of travel when the rear goes.
    steerAngle += clamp(beta * 0.9, -0.3, 0.3);

    // Damp the yaw a touch so they do not weave, and add the mistake wobble.
    steerAngle -= c.r * 0.035;
    if (this.mistakeTimer > 0) {
      steerAngle += Math.sin(this.mistakeTimer * 11) * 0.012 * (1 - this.profile.consistency);
    }

    out.steer = clamp(steerAngle / maxSteerAtSpeed(speed), -1, 1);
    out.shiftUp = false;
    out.shiftDown = false;
    return out;
  }

  /** Called by the race director when service is complete. */
  clearPitRequest(): void {
    this.wantsPit = false;
  }
}
