/**
 * Vehicle dynamics.
 *
 * A 3-DOF planar chassis (longitudinal u, lateral v, yaw rate r) carrying four
 * independent tyre contact patches, two lumped axle rotational states, an engine
 * with a real torque curve, and aerodynamics that respond to the cars around it.
 *
 * The things that make it feel like a stock car rather than a generic arcade
 * body are all here: tyre load sensitivity, weight transfer, banked-surface
 * normal load, wheelspin and lockup from actual wheel inertia, and the
 * aero-push/loose-in-traffic coupling that comes from `aero.ts`.
 *
 * Integrated at a fixed 120 Hz by `core/loop.ts`; never fed a variable dt.
 */

import { G, RHO, clamp, clamp01, damp, lerp, sampleCurve, sign } from '../core/math.ts';
import type { Track } from './track.ts';
import { SURFACE } from './track.ts';

// ---------------------------------------------------------------- constants

export const CHASSIS = {
  /** Kerb mass including driver, without fuel. */
  massDry: 1540,
  fuelDensity: 0.745, // kg per litre
  fuelCapacity: 75, // litres
  wheelbase: 2.79,
  trackWidth: 1.55,
  cgHeight: 0.48,
  /** Static fraction of mass on the front axle. */
  weightDistFront: 0.52,
  yawInertia: 2100,
  wheelRadius: 0.36,
  /** Rotational inertia of one wheel + hub. */
  wheelInertia: 1.45,
  /** Engine + gearbox inertia, reflected through the gears. */
  engineInertia: 0.26,
  /** Fraction of lateral load transfer taken by the front axle. */
  rollDistFront: 0.53,
  driveEfficiency: 0.92,
  /** Drag area CdA, m^2. */
  cdA: 0.72,
  /** Lift area ClA (downforce), m^2. */
  clA: 2.75,
  /** Fraction of downforce on the front axle. */
  aeroBalance: 0.4,
  rollingResistance: 0.014,
  brakeTorqueMax: 8200, // Nm across both axles at full pedal
} as const;

const ENGINE_RPM = [800, 1500, 2500, 3500, 4500, 5500, 6500, 7000, 7500, 8000, 8500, 9000, 9400];
const ENGINE_NM = [210, 385, 492, 578, 640, 692, 715, 720, 709, 678, 628, 556, 470];

export const IDLE_RPM = 950;
export const LIMITER_RPM = 9250;

/** Four-speed, the way a stock car runs. */
export const GEAR_RATIOS = [2.85, 1.85, 1.35, 1.0];

/**
 * Steering lock available at a given speed. Reducing lock with speed softens a
 * keyboard's instant full-deflection input, but the floor has to stay well
 * above the slip angle the tyres need at their peak (~0.135 rad) plus the
 * geometric steer for the corner — otherwise the car physically cannot reach
 * its own cornering limit and simply understeers off the road.
 */
export function maxSteerAtSpeed(speed: number): number {
  return lerp(0.52, 0.18, clamp01((speed - 8) / 70));
}

export const TYRE = {
  /** Peak friction coefficient at the reference load. */
  mu0: 1.62,
  /**
   * Reference load. Set near the load a corner actually puts through an outside
   * tyre — a banked oval with downforce runs 10-16 kN per wheel, so calibrating
   * to the static 3.9 kN pins the loaded tyres at the grip floor and the car
   * cannot carry corner speed.
   */
  loadRef: 6500,
  /** Fraction of mu lost when load doubles — why weight transfer costs grip. */
  loadSens: 0.22,
  /** Floor on the load-sensitivity factor, so a heavily loaded tyre still bites. */
  loadFloor: 0.55,
  /** Slip ratio at peak longitudinal force. */
  peakSlipRatio: 0.115,
  /** Slip angle at peak lateral force (radians ~ 7.7 deg). */
  peakSlipAngle: 0.135,
  /** Optimum carcass temperature, deg C. */
  tempOpt: 92,
  tempWindow: 46,
  ambient: 26,
  /** Temperature the tyres come to the grid at, off the warmers. */
  tempStart: 82,
} as const;

/**
 * Normalised magic-formula shape: peaks at exactly 1.0 when the combined
 * normalised slip is 1.0, and settles to sin(3*PI/4) ~ 0.707 deep in the slide.
 * That tail is what lets a spun tyre still do something, and what makes a slide
 * recoverable instead of terminal.
 */
function mfNorm(s: number): number {
  return Math.sin(1.5 * Math.atan(1.7320508 * s));
}

// ------------------------------------------------------------------- types

export interface CarSetup {
  finalDrive: number;
  /** Front brake bias, 0..1. */
  brakeBias: number;
  /** Cross weight. Positive tightens the car (more understeer). */
  wedge: number;
  /** Rear roll centre. Positive frees the car up (more oversteer). */
  trackBar: number;
  /** Aero balance trim. Positive moves downforce forward. */
  splitter: number;
  /** Tyre pressure trim, -1 soft .. +1 hard. */
  pressure: number;
}

export function defaultSetup(finalDrive: number): CarSetup {
  return {
    finalDrive,
    brakeBias: 0.56,
    wedge: 0,
    trackBar: 0,
    splitter: 0,
    pressure: 0,
  };
}

export interface Assists {
  abs: boolean;
  tractionControl: boolean;
  stability: boolean;
  autoGearbox: boolean;
}

export interface DriverInput {
  throttle: number;
  brake: number;
  steer: number;
  shiftUp: boolean;
  shiftDown: boolean;
}

export function emptyInput(): DriverInput {
  return { throttle: 0, brake: 0, steer: 0, shiftUp: false, shiftDown: false };
}

/** Per-step aerodynamic influence from surrounding cars, filled by `aero.ts`. */
export interface AeroEffect {
  /** 0 = clean air, 1 = fully shielded. */
  draft: number;
  /** Downforce lost from the front axle while following. */
  frontLoss: number;
  /** Downforce lost from the rear axle while being pushed. */
  rearLoss: number;
}

export interface WheelState {
  fz: number;
  slipRatio: number;
  slipAngle: number;
  /** Normalised combined slip; > 1 means the tyre is past its peak. */
  load: number;
  wear: number;
  temp: number;
  grip: number;
}

export type CarKind = 'player' | 'ai' | 'remote';

// ------------------------------------------------------------------- car

export class Car {
  readonly id: string;
  kind: CarKind;
  name: string;
  number: number;
  colors: { base: number; accent: number; trim: number };

  // Pose in world space.
  x = 0;
  y = 0;
  z = 0;
  yaw = 0;

  // Body-frame velocity.
  u = 0;
  v = 0;
  r = 0;

  // Visual-only attitude, driven by real accelerations.
  roll = 0;
  pitch = 0;
  bodyBank = 0;

  // Powertrain.
  gear = 1;
  rpm = IDLE_RPM;
  omegaFront = 0;
  omegaRear = 0;
  private shiftTimer = 0;
  /** Current road wheel angle in radians — the renderer points the wheels with it. */
  steerAngleVisual = 0;

  // Consumables and condition.
  fuel: number = CHASSIS.fuelCapacity;
  damage = 0;
  wheels: WheelState[] = [];

  /** Damage reached 100% — the car is wrecked and makes no more power. */
  destroyed = false;
  /** Simulation time at which it went. */
  destroyedAt = 0;
  /** The wreck has been recovered; it no longer collides or blocks anyone. */
  retired = false;
  /** Consumed once by the renderer to spawn the explosion. */
  explosionPending = false;

  // Track frame.
  s = 0;
  t = 0;
  trackIndex = -1;
  /** Total distance covered, used for standings across laps. */
  distance = 0;

  // Timing.
  lap = 0;
  lapStart = 0;
  lastLap = 0;
  bestLap = 0;
  finished = false;
  finishTime = 0;

  // Race control.
  inPit = false;
  pitTimer = 0;
  penalty = 0;

  // Telemetry the HUD and audio read.
  accelLong = 0;
  accelLat = 0;
  slipNoise = 0;
  wheelSpin = 0;
  lastImpact = 0;
  aero: AeroEffect = { draft: 0, frontLoss: 0, rearLoss: 0 };

  setup: CarSetup;
  assists: Assists = {
    abs: true,
    tractionControl: true,
    stability: true,
    autoGearbox: true,
  };

  constructor(
    id: string,
    kind: CarKind,
    name: string,
    number: number,
    colors: { base: number; accent: number; trim: number },
    setup: CarSetup,
  ) {
    this.id = id;
    this.kind = kind;
    this.name = name;
    this.number = number;
    this.colors = colors;
    this.setup = setup;
    for (let i = 0; i < 4; i++) {
      this.wheels.push({
        fz: 0,
        slipRatio: 0,
        slipAngle: 0,
        load: 0,
        wear: 0,
        temp: TYRE.tempStart,
        grip: 1,
      });
    }
  }

  get mass(): number {
    return CHASSIS.massDry + this.fuel * CHASSIS.fuelDensity;
  }

  get speed(): number {
    return Math.hypot(this.u, this.v);
  }

  get speedKph(): number {
    return this.speed * 3.6;
  }

  get tyreWear(): number {
    return (this.wheels[0].wear + this.wheels[1].wear + this.wheels[2].wear + this.wheels[3].wear) / 4;
  }

  /** Place the car at a track position, at rest and pointing down the road. */
  placeOnTrack(track: Track, s: number, t: number, speed = 0): void {
    const p = track.position(s, t);
    this.x = p.x;
    this.y = p.y;
    this.z = p.z;
    this.yaw = track.headingAt(s);
    this.u = speed;
    this.v = 0;
    this.r = 0;
    this.s = s;
    this.t = t;
    this.trackIndex = -1;
    this.omegaFront = speed / CHASSIS.wheelRadius;
    this.omegaRear = this.omegaFront;
    this.gear = speed > 30 ? 4 : speed > 18 ? 3 : speed > 8 ? 2 : 1;
    this.rpm = Math.max(IDLE_RPM, this.gearedRpm());
    this.bodyBank = track.bankAt(s);
    // Cars roll off pit road on warm tyres, not stone cold ones.
    for (const w of this.wheels) w.temp = TYRE.tempStart;
  }

  resetToTrack(track: Track): void {
    const s = track.wrapS(this.s + 12);
    this.placeOnTrack(track, s, clamp(this.t, -track.halfWidth * 0.6, track.halfWidth * 0.6), 22);
    this.damage = Math.max(0, this.damage - 0.25);
  }

  /** Put a wrecked car back together — practice sessions only. */
  repair(track: Track): void {
    this.destroyed = false;
    this.retired = false;
    this.explosionPending = false;
    this.damage = 0;
    for (const w of this.wheels) {
      w.wear = 0;
      w.temp = TYRE.tempStart;
    }
    this.resetToTrack(track);
  }

  private gearedRpm(): number {
    const ratio = GEAR_RATIOS[this.gear - 1] * this.setup.finalDrive;
    return (this.omegaRear * ratio * 60) / (2 * Math.PI);
  }

  private engineTorque(rpm: number, throttle: number): number {
    if (rpm > LIMITER_RPM) return -60; // ignition cut
    const wot = sampleCurve(ENGINE_RPM, ENGINE_NM, clamp(rpm, 800, 9400));
    // Closed-throttle pumping and friction losses.
    const drag = -38 - rpm * 0.011;
    return lerp(drag, wot, clamp01(throttle)) * (1 - this.damage * 0.2);
  }

  /**
   * Advance the vehicle by `dt` seconds. `restrictor` scales engine output the
   * way a superspeedway tapered spacer does.
   */
  step(
    dt: number,
    input: DriverInput,
    track: Track,
    restrictor: number,
    pitLimiter: boolean,
  ): void {
    const m = this.mass;
    const { wheelbase: L, trackWidth: TW, cgHeight: H, wheelRadius: RW } = CHASSIS;
    const a = L * (1 - CHASSIS.weightDistFront); // CG to front axle
    const b = L * CHASSIS.weightDistFront; // CG to rear axle
    const halfTrack = TW / 2;

    // --- track frame --------------------------------------------------------
    const proj = track.project(this.x, this.z, this.trackIndex);
    const prevS = this.s;
    this.s = proj.s;
    this.t = proj.t;
    this.trackIndex = proj.index;
    this.distance += track.deltaS(this.s, prevS);

    const trackHeading = track.headingAt(this.s);
    const bank = track.bankAt(this.s);
    const phi = this.yaw - trackHeading;
    const sinPhi = Math.sin(phi);
    const cosPhi = Math.cos(phi);

    const surface = track.surfaceAt(this.s, this.t);
    const surfaceGrip = track.gripAt(this.s, this.t);

    // --- steering -----------------------------------------------------------
    const speed = Math.max(0.1, Math.hypot(this.u, this.v));
    const maxSteer = maxSteerAtSpeed(speed);
    let steerCmd = clamp(input.steer, -1, 1) * maxSteer;

    if (this.assists.stability) {
      // Counter-steer help. When the rear steps out the body slip angle goes
      // negative in a left-hand slide, and the correction is to steer *the same
      // way as the slip* — toward where the car is actually travelling.
      const beta = Math.atan2(this.v, Math.max(2, this.u));
      steerCmd += clamp(beta * 0.5, -0.1, 0.1);
    }
    if (this.damage > 0.15) {
      steerCmd += (this.damage - 0.15) * 0.05 * (this.number % 2 === 0 ? 1 : -1);
    }
    const steerRate = 5.2;
    this.steerAngleVisual = damp(this.steerAngleVisual, clamp(steerCmd, -0.55, 0.55), steerRate, dt);
    const delta = this.steerAngleVisual;

    // --- gearbox ------------------------------------------------------------
    this.shiftTimer = Math.max(0, this.shiftTimer - dt);
    const geared = this.gearedRpm();
    if (this.assists.autoGearbox) {
      if (this.shiftTimer === 0) {
        if (geared > 8850 && this.gear < GEAR_RATIOS.length) {
          this.gear++;
          this.shiftTimer = 0.16;
        } else if (geared < 5900 && this.gear > 1) {
          this.gear--;
          this.shiftTimer = 0.16;
        }
      }
    } else if (this.shiftTimer === 0) {
      if (input.shiftUp && this.gear < GEAR_RATIOS.length) {
        this.gear++;
        this.shiftTimer = 0.18;
      } else if (input.shiftDown && this.gear > 1) {
        this.gear--;
        this.shiftTimer = 0.18;
      }
    }

    this.rpm = damp(this.rpm, Math.max(IDLE_RPM, this.gearedRpm()), 26, dt);

    // --- driver inputs, filtered by assists ---------------------------------
    let throttle = clamp01(input.throttle);
    let brake = clamp01(input.brake);
    if (this.shiftTimer > 0.04) throttle *= 0.12; // torque cut on the shift

    if (pitLimiter && speed > 15.6) throttle = 0; // 56 km/h pit road limit

    if (this.destroyed) {
      // A wrecked car has no engine left. It drags itself to a stop.
      throttle = 0;
      brake = Math.max(brake, 0.45);
    }

    const rearSlipNow = (this.wheels[2].slipRatio + this.wheels[3].slipRatio) * 0.5;
    if (this.assists.tractionControl && rearSlipNow > TYRE.peakSlipRatio * 1.35) {
      throttle *= clamp01(1 - (rearSlipNow - TYRE.peakSlipRatio * 1.35) * 5);
    }
    if (this.assists.abs) {
      const frontLock = -Math.min(this.wheels[0].slipRatio, this.wheels[1].slipRatio);
      if (frontLock > TYRE.peakSlipRatio * 1.3) {
        brake *= clamp01(1 - (frontLock - TYRE.peakSlipRatio * 1.3) * 6);
      }
    }

    // --- aerodynamics -------------------------------------------------------
    const v2 = speed * speed;
    const dragScale = (1 - this.aero.draft * 0.34) * (1 + this.damage * 0.35);
    const dragForce = 0.5 * RHO * CHASSIS.cdA * v2 * dragScale;
    const downTotal = 0.5 * RHO * CHASSIS.clA * v2 * (1 - this.damage * 0.45);
    const balance = clamp(CHASSIS.aeroBalance + this.setup.splitter * 0.05, 0.28, 0.55);
    const downFront = downTotal * balance * (1 - this.aero.frontLoss);
    const downRear = downTotal * (1 - balance) * (1 - this.aero.rearLoss);

    // --- normal load --------------------------------------------------------
    // On a banked surface the road's normal tilts toward the inside, so the
    // cornering acceleration presses the car into the track instead of just
    // sliding it. This is why 31 degrees of bank is flat out.
    const aN = this.accelLat * cosPhi + this.accelLong * sinPhi;
    const gEff = G * Math.cos(bank) + aN * Math.sin(bank);

    const weight = Math.max(m * 2, m * gEff);
    const dLong = (m * this.accelLong * H) / L;
    const dLat = (m * this.accelLat * H) / TW;
    const rollF = clamp(CHASSIS.rollDistFront - this.setup.trackBar * 0.06, 0.35, 0.72);

    // Axle loads: static share, longitudinal transfer, then aero on top.
    const fzF = Math.max(0, weight * CHASSIS.weightDistFront - dLong + downFront);
    const fzR = Math.max(0, weight * (1 - CHASSIS.weightDistFront) + dLong + downRear);
    const fzTotal = fzF + fzR;

    const wedge = this.setup.wedge * 340; // N of cross weight
    const fz = [
      Math.max(0, fzF * 0.5 - dLat * rollF - wedge),
      Math.max(0, fzF * 0.5 + dLat * rollF + wedge),
      Math.max(0, fzR * 0.5 - dLat * (1 - rollF) + wedge),
      Math.max(0, fzR * 0.5 + dLat * (1 - rollF) - wedge),
    ];

    // --- per-wheel velocities ----------------------------------------------
    const wx = [this.u - this.r * halfTrack, this.u + this.r * halfTrack, this.u - this.r * halfTrack, this.u + this.r * halfTrack];
    const wy = [this.v + this.r * a, this.v + this.r * a, this.v - this.r * b, this.v - this.r * b];

    const cosD = Math.cos(delta);
    const sinD = Math.sin(delta);

    // --- brakes -------------------------------------------------------------
    const brakeTotal = brake * CHASSIS.brakeTorqueMax;
    const brakeFront = (brakeTotal * this.setup.brakeBias) / 2;
    const brakeRear = (brakeTotal * (1 - this.setup.brakeBias)) / 2;

    // --- engine -------------------------------------------------------------
    const ratio = GEAR_RATIOS[this.gear - 1] * this.setup.finalDrive;
    if (this.starved) throttle = 0;
    let engineNm = this.engineTorque(this.rpm, throttle) * restrictor;
    // Slipping clutch below idle so the car can pull away from a standstill.
    if (this.gearedRpm() < IDLE_RPM) {
      engineNm *= clamp01(0.35 + (this.gearedRpm() / IDLE_RPM) * 0.65);
    }
    const driveTorque = engineNm * ratio * CHASSIS.driveEfficiency;

    // --- tyre forces --------------------------------------------------------
    const fxw = [0, 0, 0, 0];
    const fyw = [0, 0, 0, 0];
    let maxSpin = 0;
    let squeal = 0;

    for (let i = 0; i < 4; i++) {
      const front = i < 2;
      const omega = front ? this.omegaFront : this.omegaRear;

      // Rotate into the wheel's own frame for the steered front axle.
      const vlong = front ? wx[i] * cosD + wy[i] * sinD : wx[i];
      const vlat = front ? -wx[i] * sinD + wy[i] * cosD : wy[i];

      const denom = Math.max(Math.abs(vlong), 1.4);
      const kappa = clamp((omega * RW - vlong) / denom, -4, 4);
      const alpha = Math.atan2(vlat, denom) * (vlong < 0 ? -1 : 1);

      const w = this.wheels[i];
      w.fz = fz[i];
      w.slipRatio = kappa;
      w.slipAngle = alpha;

      // Load sensitivity: peak mu falls as the tyre is pressed harder, which is
      // exactly why transferring weight onto one corner loses net grip.
      const loadRatio = fz[i] / TYRE.loadRef;
      const muLoad = clamp(1 - TYRE.loadSens * (loadRatio - 1), TYRE.loadFloor, 1.25);
      const wearGrip = 1 - w.wear * 0.13;
      const tempDelta = (w.temp - TYRE.tempOpt) / TYRE.tempWindow;
      const tempGrip = clamp(1 - tempDelta * tempDelta * 0.32, 0.75, 1);
      const pressureGrip = 1 - Math.abs(this.setup.pressure) * 0.035;
      const grip = muLoad * wearGrip * tempGrip * pressureGrip * surfaceGrip;
      w.grip = grip;

      const D = TYRE.mu0 * grip * fz[i];

      const sx = kappa / TYRE.peakSlipRatio;
      const sy = alpha / TYRE.peakSlipAngle;
      const sc = Math.hypot(sx, sy);
      w.load = sc;

      if (sc > 1e-5 && D > 0) {
        // One combined force on the friction ellipse, split by slip direction.
        const F = D * mfNorm(sc);
        fxw[i] = (F * sx) / sc;
        fyw[i] = (-F * sy) / sc;
      } else {
        fxw[i] = 0;
        fyw[i] = 0;
      }

      // Heat comes from scrubbed slip power plus steady carcass deformation;
      // cooling is convective, so it scales with road speed. Calibrated so a
      // hard corner settles around 110 C and a long straight sheds back toward
      // 80 C, rather than a tyre that never gets up to temperature at all.
      const slipVx = omega * RW - vlong;
      const power = Math.abs(fxw[i] * slipVx) + Math.abs(fyw[i] * vlat);
      const heat = power * 3.0e-4 + fz[i] * speed * 7.0e-6;
      const cool = (w.temp - TYRE.ambient) * (0.01 + speed * 0.00045);
      w.temp = clamp(w.temp + (heat - cool) * dt, TYRE.ambient, 190);
      // Sized so a full fuel run costs most of the tyre, and a long slide
      // costs a chunk of it at once.
      const pressureWear = 1 + Math.abs(this.setup.pressure) * 0.25;
      w.wear = clamp01(w.wear + power * 2.2e-7 * pressureWear * dt);

      if (sc > 1.05) squeal = Math.max(squeal, clamp01((sc - 1.05) * 0.85));
      if (!front) maxSpin = Math.max(maxSpin, Math.abs(kappa));
    }

    this.slipNoise = damp(this.slipNoise, squeal, 12, dt);
    this.wheelSpin = damp(this.wheelSpin, clamp01(maxSpin / 0.6), 14, dt);

    // --- wheel rotational dynamics -----------------------------------------
    // Real inertia here is what produces wheelspin on exit and lockup under
    // braking, both of which the driver has to manage.
    const inertiaRear = CHASSIS.wheelInertia * 2 + CHASSIS.engineInertia * ratio * ratio;
    const inertiaFront = CHASSIS.wheelInertia * 2;

    const tyreTorqueRear = (fxw[2] + fxw[3]) * RW;
    const tyreTorqueFront = (fxw[0] + fxw[1]) * RW;
    const netRear = driveTorque - tyreTorqueRear;
    const netFront = -tyreTorqueFront;

    /**
     * Brake torque, limited to exactly what stops the wheel this step. Without
     * the clamp a locked wheel oscillates through zero and the tyre model
     * screams; with it, lockup is stable and recoverable.
     */
    const applyBrake = (omega: number, torque: number, inertia: number, net: number) => {
      const free = omega + (net / inertia) * dt;
      const maxStop = (Math.abs(free) * inertia) / dt;
      return -sign(free) * Math.min(torque, maxStop);
    };

    const brakeTorqueR = applyBrake(this.omegaRear, brakeRear * 2, inertiaRear, netRear);
    const brakeTorqueF = applyBrake(this.omegaFront, brakeFront * 2, inertiaFront, netFront);

    this.omegaRear += ((netRear + brakeTorqueR) / inertiaRear) * dt;
    this.omegaFront += ((netFront + brakeTorqueF) / inertiaFront) * dt;
    this.omegaRear = clamp(this.omegaRear, -40, 320);
    this.omegaFront = clamp(this.omegaFront, -40, 320);

    // --- body forces --------------------------------------------------------
    const fxFL = fxw[0] * cosD - fyw[0] * sinD;
    const fyFL = fxw[0] * sinD + fyw[0] * cosD;
    const fxFR = fxw[1] * cosD - fyw[1] * sinD;
    const fyFR = fxw[1] * sinD + fyw[1] * cosD;
    const fxRL = fxw[2];
    const fyRL = fyw[2];
    const fxRR = fxw[3];
    const fyRR = fyw[3];

    let sumFx = fxFL + fxFR + fxRL + fxRR;
    let sumFy = fyFL + fyFR + fyRL + fyRR;

    // Drag opposes travel; rolling resistance opposes it more weakly.
    const invSpeed = 1 / speed;
    sumFx -= dragForce * this.u * invSpeed;
    sumFy -= dragForce * this.v * invSpeed;
    const rr = CHASSIS.rollingResistance * fzTotal * (surface === SURFACE.GRASS ? 4.5 : 1);
    sumFx -= rr * this.u * invSpeed;
    sumFy -= rr * this.v * invSpeed;

    // Gravity down the banking: the car genuinely wants to slide to the apron.
    const aNGravity = G * Math.sin(bank);
    sumFx += m * aNGravity * sinPhi;
    sumFy += m * aNGravity * cosPhi;

    const mz =
      a * (fyFL + fyFR) -
      b * (fyRL + fyRR) -
      halfTrack * (fxFL - fxFR + fxRL - fxRR);

    const ax = sumFx / m;
    const ay = sumFy / m;

    this.u += (ax + this.v * this.r) * dt;
    this.v += (ay - this.u * this.r) * dt;
    this.r += (mz / CHASSIS.yawInertia) * dt;

    // Yaw damping stands in for the suspension compliance we do not model, and
    // keeps the integrator well behaved at very low speed.
    this.r *= 1 - Math.min(0.5, 0.9 * dt * (1 + 8 / Math.max(4, speed)));

    this.accelLong = ax;
    this.accelLat = ay;

    if (speed < 0.35 && throttle < 0.02) {
      this.u *= 0.86;
      this.v *= 0.86;
      this.r *= 0.86;
    }

    // --- integrate pose -----------------------------------------------------
    this.yaw += this.r * dt;
    const cy = Math.cos(this.yaw);
    const sy = Math.sin(this.yaw);
    this.x += (this.u * cy - this.v * sy) * dt;
    this.z += (this.u * sy + this.v * cy) * dt;

    this.bodyBank = damp(this.bodyBank, bank, 8, dt);
    this.y = track.surfaceHeight(this.s, this.t);

    // Visual attitude from the real accelerations.
    // Signs matter here: the body leans away from the corner, and the nose dives
    // under braking rather than lifting.
    this.roll = damp(this.roll, clamp(-this.accelLat / G, -1, 1) * 0.05, 7, dt);
    this.pitch = damp(this.pitch, clamp(this.accelLong / G, -1, 1) * 0.035, 7, dt);

    // --- consumables --------------------------------------------------------
    const powerKw = Math.max(0, (engineNm * this.rpm * 0.10472) / 1000);
    this.fuel = Math.max(0, this.fuel - (powerKw * 1.38e-4 * dt) / CHASSIS.fuelDensity);
  }

  /** A dry tank makes no power — strategy has to be real for it to matter. */
  get starved(): boolean {
    return this.fuel <= 0.02;
  }
}
