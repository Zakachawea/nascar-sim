/**
 * Contact resolution — car against car, and car against wall.
 *
 * Cars are oriented boxes resolved with a separating-axis test and a proper
 * angular impulse, which is what makes contact *directional*: a hit on the left
 * rear quarter spins you, a square nudge in the bumper just pushes you along.
 * Bump-and-run falls out of the physics rather than being scripted.
 */

import { clamp, clamp01 } from '../core/math.ts';
import type { Car } from './vehicle.ts';
import { CHASSIS } from './vehicle.ts';
import type { Track } from './track.ts';

export const CAR_LENGTH = 5.2;
export const CAR_WIDTH = 1.95;
const HALF_L = CAR_LENGTH / 2;
const HALF_W = CAR_WIDTH / 2;

/** Bounciness of a car-to-car hit. Sheet metal does not bounce much. */
const RESTITUTION = 0.16;
const WALL_RESTITUTION = 0.34;
const TANGENT_FRICTION = 0.42;

interface Contact {
  nx: number;
  nz: number;
  depth: number;
}

function obbContact(a: Car, b: Car, out: Contact): boolean {
  const a1x = Math.cos(a.yaw);
  const a1z = Math.sin(a.yaw);
  const a2x = -a1z;
  const a2z = a1x;
  const b1x = Math.cos(b.yaw);
  const b1z = Math.sin(b.yaw);
  const b2x = -b1z;
  const b2z = b1x;

  const dx = b.x - a.x;
  const dz = b.z - a.z;

  let bestDepth = Infinity;
  let bestX = 0;
  let bestZ = 0;

  const axes = [
    [a1x, a1z],
    [a2x, a2z],
    [b1x, b1z],
    [b2x, b2z],
  ];

  for (const [lx, lz] of axes) {
    const ra = HALF_L * Math.abs(a1x * lx + a1z * lz) + HALF_W * Math.abs(a2x * lx + a2z * lz);
    const rb = HALF_L * Math.abs(b1x * lx + b1z * lz) + HALF_W * Math.abs(b2x * lx + b2z * lz);
    const proj = dx * lx + dz * lz;
    const overlap = ra + rb - Math.abs(proj);
    if (overlap <= 0) return false;
    if (overlap < bestDepth) {
      bestDepth = overlap;
      const s = proj < 0 ? -1 : 1;
      bestX = lx * s;
      bestZ = lz * s;
    }
  }

  out.nx = bestX;
  out.nz = bestZ;
  out.depth = bestDepth;
  return true;
}

/** World-space velocity of a car's centre of mass. */
function worldVel(c: Car): [number, number] {
  const cy = Math.cos(c.yaw);
  const sy = Math.sin(c.yaw);
  return [c.u * cy - c.v * sy, c.u * sy + c.v * cy];
}

function setWorldVel(c: Car, vx: number, vz: number): void {
  const cy = Math.cos(c.yaw);
  const sy = Math.sin(c.yaw);
  c.u = vx * cy + vz * sy;
  c.v = -vx * sy + vz * cy;
}

/** Apply a linear + angular impulse `j` along (nx, nz) at body offset (rx, rz). */
function applyImpulse(
  c: Car,
  j: number,
  nx: number,
  nz: number,
  rx: number,
  rz: number,
  mass: number,
): void {
  const [vx, vz] = worldVel(c);
  const ix = j * nx;
  const iz = j * nz;
  setWorldVel(c, vx + ix / mass, vz + iz / mass);
  c.r += (rx * iz - rz * ix) / CHASSIS.yawInertia;
}

const contact: Contact = { nx: 0, nz: 0, depth: 0 };

export function resolveCarContacts(cars: readonly Car[], track: Track): void {
  const n = cars.length;
  for (let i = 0; i < n; i++) {
    const a = cars[i];
    if (a.retired) continue;
    for (let j = i + 1; j < n; j++) {
      const b = cars[j];
      if (b.retired) continue;

      // Broad phase on the track frame — cheap and catches everything, since
      // two cars in contact are by definition close in both s and t.
      if (Math.abs(track.deltaS(a.s, b.s)) > CAR_LENGTH + 1.5) continue;
      if (Math.abs(a.t - b.t) > CAR_WIDTH + 1.5) continue;
      if (!obbContact(a, b, contact)) continue;

      const { nx, nz, depth } = contact;

      // Positional correction, split evenly (equal masses, near enough).
      const push = depth * 0.5 + 0.002;
      a.x -= nx * push;
      a.z -= nz * push;
      b.x += nx * push;
      b.z += nz * push;

      // Contact point midway between the centres, so off-centre hits produce
      // the yaw moment that makes a door-slam different from a bumper tap.
      const cx = (a.x + b.x) * 0.5;
      const cz = (a.z + b.z) * 0.5;
      const rax = cx - a.x;
      const raz = cz - a.z;
      const rbx = cx - b.x;
      const rbz = cz - b.z;

      const [avx, avz] = worldVel(a);
      const [bvx, bvz] = worldVel(b);
      // Velocity at the contact point includes the rotation of each body.
      const apx = avx - a.r * raz;
      const apz = avz + a.r * rax;
      const bpx = bvx - b.r * rbz;
      const bpz = bvz + b.r * rbx;

      const rvx = bpx - apx;
      const rvz = bpz - apz;
      const vn = rvx * nx + rvz * nz;
      if (vn > 0) continue; // already separating

      const ma = a.mass;
      const mb = b.mass;
      const Iz = CHASSIS.yawInertia;
      const raCrossN = rax * nz - raz * nx;
      const rbCrossN = rbx * nz - rbz * nx;
      const invMassSum =
        1 / ma + 1 / mb + (raCrossN * raCrossN) / Iz + (rbCrossN * rbCrossN) / Iz;

      const jn = (-(1 + RESTITUTION) * vn) / invMassSum;

      applyImpulse(a, -jn, nx, nz, rax, raz, ma);
      applyImpulse(b, jn, nx, nz, rbx, rbz, mb);

      // Tangential scrub — sheet metal dragging along sheet metal.
      const tx = -nz;
      const tz = nx;
      const vt = rvx * tx + rvz * tz;
      const jt = clamp(
        (-vt / invMassSum) * 0.5,
        -Math.abs(jn) * TANGENT_FRICTION,
        Math.abs(jn) * TANGENT_FRICTION,
      );
      applyImpulse(a, -jt, tx, tz, rax, raz, ma);
      applyImpulse(b, jt, tx, tz, rbx, rbz, mb);

      const severity = clamp01(Math.abs(jn) / 90000);
      a.damage = clamp01(a.damage + severity * 0.18);
      b.damage = clamp01(b.damage + severity * 0.18);
      a.lastImpact = Math.max(a.lastImpact, severity);
      b.lastImpact = Math.max(b.lastImpact, severity);
    }
  }
}

/**
 * Keep cars inside the walls. The limits live in track-relative space, so this
 * works identically on a 31-degree superspeedway banking and a flat road course.
 */
export function resolveWalls(cars: readonly Car[], track: Track): void {
  for (const c of cars) {
    if (c.retired) continue;
    const proj = track.project(c.x, c.z, c.trackIndex);
    c.s = proj.s;
    c.t = proj.t;
    c.trackIndex = proj.index;

    const halfCar = CAR_WIDTH * 0.5;
    const outer = track.outerWall + halfCar;
    const inner = track.innerWall - halfCar;
    if (c.t >= outer && c.t <= inner) continue;

    const hitOuter = c.t < outer;
    const limit = hitOuter ? outer : inner;
    // The wall normal points back toward the racing surface, along +/-N.
    const heading = track.headingAt(c.s);
    const nx = -Math.sin(heading) * (hitOuter ? 1 : -1);
    const nz = Math.cos(heading) * (hitOuter ? 1 : -1);

    const p = track.position(c.s, limit);
    c.x = p.x;
    c.z = p.z;

    const [vx, vz] = worldVel(c);
    const vn = vx * nx + vz * nz;
    if (vn < 0) {
      // Reflect the inbound component; drag off some speed along the wall.
      const tx = -nz;
      const tz = nx;
      const vt = vx * tx + vz * tz;
      const outVn = -vn * WALL_RESTITUTION;
      const outVt = vt * 0.86;
      setWorldVel(c, nx * outVn + tx * outVt, nz * outVn + tz * outVt);

      const severity = clamp01(Math.abs(vn) / 38);
      c.damage = clamp01(c.damage + severity * 0.34);
      c.lastImpact = Math.max(c.lastImpact, severity);
      c.r *= 0.55;
    }
  }
}
