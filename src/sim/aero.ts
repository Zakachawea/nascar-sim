/**
 * Pack aerodynamics.
 *
 * This is the module that makes oval racing feel like oval racing. Three
 * distinct effects, all of them things drivers actually complain about:
 *
 *   draft      — sitting in someone's wake cuts your drag, so a train of cars
 *                runs faster than any of them can alone.
 *   loose in traffic — the follower also loses *front* downforce, so the nose
 *                washes out and you cannot simply drive around the outside.
 *   aero push  — the *leader* loses *rear* downforce when someone is on its
 *                bumper. The attacker makes the defender loose. This is the
 *                mechanic behind the bump-and-run.
 *
 * Cost is O(n·k): cars are already sorted by track distance, so each car only
 * inspects the handful of cars near it.
 */

import { clamp, clamp01, smoothstep } from '../core/math.ts';
import type { Car } from './vehicle.ts';
import { CHASSIS, TYRE } from './vehicle.ts';
import type { Track } from './track.ts';

/** Wake reaches this far behind a car, in metres. */
const WAKE_LENGTH = 62;
/** Lateral half width of the wake. */
const WAKE_WIDTH = 3.4;
/** How close behind before the leader starts losing the rear. */
const PUSH_RANGE = 14;

export function computeAero(cars: readonly Car[], track: Track): void {
  const n = cars.length;
  for (let i = 0; i < n; i++) {
    const c = cars[i];
    c.aero.draft = 0;
    c.aero.frontLoss = 0;
    c.aero.rearLoss = 0;
  }

  for (let i = 0; i < n; i++) {
    const a = cars[i];
    if (a.speed < 12 || a.retired) continue;

    for (let j = 0; j < n; j++) {
      if (i === j) continue;
      const b = cars[j];
      if (b.retired) continue;

      // Longitudinal gap along the track: positive when b is ahead of a.
      const ds = track.deltaS(b.s, a.s);
      if (ds > WAKE_LENGTH || ds < -PUSH_RANGE) continue;
      const dt = b.t - a.t;
      if (Math.abs(dt) > 9) continue;

      if (ds > 1.5) {
        // `a` is following `b`.
        const along = 1 - smoothstep(4, WAKE_LENGTH, ds);
        const lateral = 1 - smoothstep(WAKE_WIDTH, WAKE_WIDTH + 4.6, Math.abs(dt));
        const shield = along * lateral;
        if (shield > 0) {
          a.aero.draft = Math.min(1, a.aero.draft + shield * 0.92);
          // Dirty air takes the nose away from the follower.
          a.aero.frontLoss = Math.min(0.62, a.aero.frontLoss + shield * 0.5);
        }

        // Side draft: alongside and just ahead pulls air off the other spoiler.
        if (ds < 9 && Math.abs(dt) > 1.8 && Math.abs(dt) < 5.2) {
          b.aero.rearLoss = Math.min(0.4, b.aero.rearLoss + 0.12);
        }
      } else if (ds < -1.5) {
        // `b` is right behind `a` — the classic aero push on the leader.
        const prox = 1 - smoothstep(2, PUSH_RANGE, -ds);
        const lateral = 1 - smoothstep(2.2, 5.0, Math.abs(dt));
        a.aero.rearLoss = Math.min(0.55, a.aero.rearLoss + prox * lateral * 0.42);
      }
    }

    a.aero.draft = clamp01(a.aero.draft);
  }
}

/**
 * Speed a lone car can sustain through a corner of the given radius on the
 * given bank, solved from the same tyre model the physics uses so the AI's
 * target and the car's actual limit agree.
 *
 * Solved by bisection because downforce makes available grip a function of the
 * very speed we are solving for.
 *
 * Tyre load sensitivity is essential here, not a refinement. Without it, a
 * steeply banked corner has *no* grip-limited speed at all — friction grows
 * faster than demand and the solver runs away to infinity. It is falling mu
 * under load that gives a banked superspeedway a finite corner speed.
 */
export function corneringLimit(
  radius: number,
  bank: number,
  mass: number,
  mu: number,
  clA: number,
  gravity: number,
): number {
  const cosB = Math.cos(bank);
  const sinB = Math.abs(Math.sin(bank));

  const muAt = (perWheel: number) =>
    mu * clamp(1 - TYRE.loadSens * (perWheel / TYRE.loadRef - 1), TYRE.loadFloor, 1.25);

  // Net lateral demand minus available friction. Load is split across the
  // inside and outside pairs rather than shared evenly, because that transfer
  // is precisely what costs the car grip.
  const residual = (v: number): number => {
    const ac = (v * v) / radius;
    const down = 0.5 * 1.225 * clA * v * v;
    const normal = mass * (gravity * cosB + ac * sinB) + down;

    const transfer = clamp(
      (mass * ac * cosB * CHASSIS.cgHeight) / CHASSIS.trackWidth,
      0,
      normal * 0.48,
    );
    const outer = normal * 0.5 + transfer;
    const inner = normal * 0.5 - transfer;
    const friction = muAt(outer / 2) * outer + muAt(inner / 2) * inner;

    const demand = mass * (ac * cosB - gravity * sinB);
    return demand - friction;
  };

  let lo = 2;
  let hi = 140;
  if (residual(hi) < 0) return hi;
  for (let i = 0; i < 34; i++) {
    const mid = (lo + hi) * 0.5;
    if (residual(mid) > 0) hi = mid;
    else lo = mid;
  }
  return lo;
}
