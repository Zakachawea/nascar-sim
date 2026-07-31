/**
 * Track geometry.
 *
 * A track is a closed centreline resampled to a uniform arc-length polyline.
 * Everything else in the game — lap timing, standings, AI lines, wall limits,
 * the minimap, the mesh builder — addresses the world in (s, t): distance along
 * the centreline and signed lateral offset from it. That one decision removes an
 * enormous amount of geometry code everywhere else.
 *
 * Conventions
 *   tangent  T = (cos θ, sin θ)   in the world XZ plane
 *   normal   N = (-sin θ, cos θ)
 *   dT/ds = κ·N, so when κ > 0 the corner curves toward +N: **+N is the inside**.
 *   Lateral offset t is measured along +N, so on a counter-clockwise oval
 *   positive t is toward the apron and negative t is toward the outside wall.
 *   Banking lifts the outside, hence surface height y = -t·sin(β).
 */

import { TAU, DEG, circularSmooth, clamp, lerp, mod, sign, wrapPi } from '../core/math.ts';

export type TrackKind = 'oval' | 'road';

export interface TrackSpec {
  id: string;
  name: string;
  subtitle: string;
  kind: TrackKind;
  /** Closed loop of control points [x, z] in metres, counter-clockwise. */
  points: readonly (readonly [number, number])[];
  /** Half width of the racing surface (metres). */
  halfWidth: number;
  /** Paved apron inside the racing surface (metres). */
  apron: number;
  /** Peak banking at the tightest corner (degrees). */
  bankDeg: number;
  /** Banking carried down the straights (degrees, 0 for road courses). */
  straightBankDeg: number;
  /** Laps for a standard race. */
  raceLaps: number;
  /** Final drive ratio that suits the track. */
  finalDrive: number;
  /**
   * Engine restriction, 1 = unrestricted. Superspeedways run a tapered spacer
   * to keep speeds down, which is exactly why the draft decides those races.
   */
  restrictor: number;
  /** Fraction of the lap [0..1] over which pit road runs. */
  pit: { start: number; end: number };
  /**
   * Exact centreline length in metres. The control points are scaled uniformly
   * to hit it, so the length quoted in the UI is the length you actually drive.
   */
  targetLength: number;
  /** Colour grading hints for the environment. */
  mood: {
    sky: number;
    ground: number;
    asphalt: number;
    /** Sun elevation in degrees. */
    sunElevation: number;
    sunAzimuth: number;
  };
}

/** Surface classification, which drives available grip. */
export const SURFACE = {
  TRACK: 0,
  APRON: 1,
  GRASS: 2,
} as const;

const GRIP_BY_SURFACE = [1.0, 0.9, 0.42];

function crPoint(
  p0: readonly [number, number],
  p1: readonly [number, number],
  p2: readonly [number, number],
  p3: readonly [number, number],
  t: number,
  alpha: number,
): [number, number] {
  const d = (a: readonly [number, number], b: readonly [number, number]) =>
    Math.pow(Math.hypot(b[0] - a[0], b[1] - a[1]), alpha);
  const t0 = 0;
  const t1 = t0 + Math.max(d(p0, p1), 1e-5);
  const t2 = t1 + Math.max(d(p1, p2), 1e-5);
  const t3 = t2 + Math.max(d(p2, p3), 1e-5);
  const tt = lerp(t1, t2, t);

  const mix = (
    a: readonly [number, number],
    b: readonly [number, number],
    ta: number,
    tb: number,
  ): [number, number] => {
    const k = (tb - tt) / (tb - ta);
    const j = (tt - ta) / (tb - ta);
    return [a[0] * k + b[0] * j, a[1] * k + b[1] * j];
  };

  const a1 = mix(p0, p1, t0, t1);
  const a2 = mix(p1, p2, t1, t2);
  const a3 = mix(p2, p3, t2, t3);
  const b1 = mix(a1, a2, t0, t2);
  const b2 = mix(a2, a3, t1, t3);
  return mix(b1, b2, t1, t2);
}

export class Track {
  readonly spec: TrackSpec;
  /** Uniform sample spacing in metres. */
  readonly ds: number;
  /** Number of samples around the lap. */
  readonly n: number;
  /** Total centreline length in metres. */
  readonly length: number;

  readonly cx: Float32Array;
  readonly cz: Float32Array;
  /** Tangent heading θ at each sample. */
  readonly heading: Float32Array;
  /** Signed curvature (1/m). */
  readonly curvature: Float32Array;
  /** Signed banking in radians; positive lifts the -N side. */
  readonly bank: Float32Array;

  readonly halfWidth: number;
  readonly apron: number;
  /** Lateral offset of the outside wall (negative). */
  readonly outerWall: number;
  /** Lateral offset of the inside limit (positive). */
  readonly innerWall: number;
  /** +1 for a counter-clockwise loop. */
  readonly loopSign: number;

  /** Pit road, in metres of lap distance. */
  readonly pitStart: number;
  readonly pitEnd: number;
  readonly pitLaneT: number;
  readonly pitBoxT: number;

  readonly bounds: { minX: number; maxX: number; minZ: number; maxZ: number };

  constructor(spec: TrackSpec, targetDs = 1.5) {
    this.spec = spec;
    this.halfWidth = spec.halfWidth;
    this.apron = spec.apron;

    // --- 1. Dense polyline through the control points -----------------------
    const pts = spec.points;
    const m = pts.length;
    const SUB = 48;
    const dx: number[] = [];
    const dz: number[] = [];
    for (let i = 0; i < m; i++) {
      const p0 = pts[mod(i - 1, m)];
      const p1 = pts[i];
      const p2 = pts[mod(i + 1, m)];
      const p3 = pts[mod(i + 2, m)];
      for (let k = 0; k < SUB; k++) {
        const [x, z] = crPoint(p0, p1, p2, p3, k / SUB, 0.5);
        dx.push(x);
        dz.push(z);
      }
    }

    // --- 2. Arc length, then resample uniformly -----------------------------
    const dn = dx.length;
    const cum = new Float64Array(dn + 1);
    const measure = () => {
      for (let i = 0; i < dn; i++) {
        const j = (i + 1) % dn;
        cum[i + 1] = cum[i] + Math.hypot(dx[j] - dx[i], dz[j] - dz[i]);
      }
      return cum[dn];
    };
    let total = measure();
    // Catmull-Rom is affine invariant, so scaling the samples scales the curve
    // exactly — that is how a spec's quoted length becomes the real one.
    if (spec.targetLength > 0 && total > 1) {
      const k = spec.targetLength / total;
      for (let i = 0; i < dn; i++) {
        dx[i] *= k;
        dz[i] *= k;
      }
      total = measure();
    }
    const n = Math.max(64, Math.round(total / targetDs));
    const ds = total / n;
    this.n = n;
    this.ds = ds;
    this.length = total;

    const cx = new Float32Array(n);
    const cz = new Float32Array(n);
    let cursor = 0;
    for (let i = 0; i < n; i++) {
      const target = i * ds;
      while (cursor < dn - 1 && cum[cursor + 1] < target) cursor++;
      const seg = cum[cursor + 1] - cum[cursor];
      const f = seg > 1e-9 ? (target - cum[cursor]) / seg : 0;
      const a = cursor;
      const b = (cursor + 1) % dn;
      cx[i] = lerp(dx[a], dx[b], f);
      cz[i] = lerp(dz[a], dz[b], f);
    }
    this.cx = cx;
    this.cz = cz;

    // --- 3. Heading and curvature ------------------------------------------
    const heading = new Float32Array(n);
    for (let i = 0; i < n; i++) {
      const a = mod(i - 1, n);
      const b = mod(i + 1, n);
      heading[i] = Math.atan2(cz[b] - cz[a], cx[b] - cx[a]);
    }
    this.heading = heading;

    const rawK = new Float32Array(n);
    for (let i = 0; i < n; i++) {
      const a = mod(i - 1, n);
      const b = mod(i + 1, n);
      rawK[i] = wrapPi(heading[b] - heading[a]) / (2 * ds);
    }
    // A light smooth removes resampling noise without blunting the corners.
    this.curvature = circularSmooth(rawK, Math.max(2, Math.round(6 / ds)), 2);

    let kSum = 0;
    for (let i = 0; i < n; i++) kSum += this.curvature[i];
    this.loopSign = sign(kSum) || 1;

    // --- 4. Banking ---------------------------------------------------------
    // Derived from a long-window smoothing of curvature so that the bank eases
    // in well before the corner, the way a real transition does.
    const kLong = circularSmooth(this.curvature, Math.max(3, Math.round(45 / ds)), 2);
    let kRef = 1e-6;
    for (let i = 0; i < n; i++) kRef = Math.max(kRef, Math.abs(kLong[i]));

    const maxBank = spec.bankDeg * DEG;
    const flatBank = spec.straightBankDeg * DEG;
    const rawBank = new Float32Array(n);
    for (let i = 0; i < n; i++) {
      const kn = clamp(kLong[i] / kRef, -1, 1);
      rawBank[i] = kn * (maxBank - flatBank) + this.loopSign * flatBank;
    }
    this.bank = circularSmooth(rawBank, Math.max(3, Math.round(35 / ds)), 2);

    // --- 5. Limits ----------------------------------------------------------
    if (spec.kind === 'road') {
      this.outerWall = -(spec.halfWidth + spec.apron + 9);
      this.innerWall = spec.halfWidth + spec.apron + 9;
    } else {
      this.outerWall = -(spec.halfWidth + 0.9);
      this.innerWall = spec.halfWidth + spec.apron + 22;
    }

    this.pitStart = spec.pit.start * total;
    this.pitEnd = spec.pit.end * total;
    this.pitLaneT = spec.halfWidth + spec.apron + 6.5;
    this.pitBoxT = this.pitLaneT + 4.6;

    let minX = Infinity;
    let maxX = -Infinity;
    let minZ = Infinity;
    let maxZ = -Infinity;
    for (let i = 0; i < n; i++) {
      minX = Math.min(minX, cx[i]);
      maxX = Math.max(maxX, cx[i]);
      minZ = Math.min(minZ, cz[i]);
      maxZ = Math.max(maxZ, cz[i]);
    }
    this.bounds = { minX, maxX, minZ, maxZ };
  }

  /** Wrap a distance into [0, length). */
  wrapS(s: number): number {
    return mod(s, this.length);
  }

  /** Shortest signed difference a - b in lap distance. */
  deltaS(a: number, b: number): number {
    let d = (a - b) % this.length;
    if (d > this.length * 0.5) d -= this.length;
    if (d < -this.length * 0.5) d += this.length;
    return d;
  }

  /** Fractional sample index for a lap distance. */
  private idx(s: number): number {
    return mod(s / this.ds, this.n);
  }

  private interp(arr: Float32Array, s: number): number {
    const f = this.idx(s);
    const i = Math.floor(f);
    const j = (i + 1) % this.n;
    return lerp(arr[i], arr[j], f - i);
  }

  headingAt(s: number): number {
    const f = this.idx(s);
    const i = Math.floor(f);
    const j = (i + 1) % this.n;
    // Angles need shortest-arc interpolation.
    return this.heading[i] + wrapPi(this.heading[j] - this.heading[i]) * (f - i);
  }

  curvatureAt(s: number): number {
    return this.interp(this.curvature, s);
  }

  bankAt(s: number): number {
    return this.interp(this.bank, s);
  }

  /** Centreline point for a lap distance. */
  centre(s: number, out: { x: number; z: number } = { x: 0, z: 0 }) {
    const f = this.idx(s);
    const i = Math.floor(f);
    const j = (i + 1) % this.n;
    const t = f - i;
    out.x = lerp(this.cx[i], this.cx[j], t);
    out.z = lerp(this.cz[i], this.cz[j], t);
    return out;
  }

  /** World position of a (s, t) pair, including the height added by banking. */
  position(
    s: number,
    t: number,
    out: { x: number; y: number; z: number } = { x: 0, y: 0, z: 0 },
  ) {
    const f = this.idx(s);
    const i = Math.floor(f);
    const j = (i + 1) % this.n;
    const fr = f - i;
    const x = lerp(this.cx[i], this.cx[j], fr);
    const z = lerp(this.cz[i], this.cz[j], fr);
    const th = this.headingAt(s);
    const nx = -Math.sin(th);
    const nz = Math.cos(th);
    out.x = x + nx * t;
    out.z = z + nz * t;
    out.y = this.surfaceHeight(s, t);
    return out;
  }

  /**
   * Height of the racing surface at (s, t). The banked outside of a
   * superspeedway genuinely stands several metres above the apron.
   */
  surfaceHeight(s: number, t: number): number {
    const b = this.bankAt(s);
    const tc = clamp(t, this.outerWall, this.innerWall);
    return -tc * Math.sin(b);
  }

  /**
   * Project a world point onto the centreline. `hint` is the caller's previous
   * sample index, which keeps this O(1) — every car remembers where it was.
   * Pass hint < 0 to scan the whole track.
   */
  project(
    x: number,
    z: number,
    hint: number,
    out: { s: number; t: number; index: number } = { s: 0, t: 0, index: 0 },
  ) {
    const n = this.n;
    let best = -1;
    let bestD = Infinity;

    if (hint < 0) {
      // Coarse full scan, then refine locally.
      const step = Math.max(1, Math.floor(n / 512));
      for (let i = 0; i < n; i += step) {
        const dx = x - this.cx[i];
        const dz = z - this.cz[i];
        const d = dx * dx + dz * dz;
        if (d < bestD) {
          bestD = d;
          best = i;
        }
      }
      const lo = best - step;
      const hi = best + step;
      bestD = Infinity;
      for (let k = lo; k <= hi; k++) {
        const i = mod(k, n);
        const dx = x - this.cx[i];
        const dz = z - this.cz[i];
        const d = dx * dx + dz * dz;
        if (d < bestD) {
          bestD = d;
          best = i;
        }
      }
    } else {
      const w = 48;
      for (let k = hint - w; k <= hint + w; k++) {
        const i = mod(k, n);
        const dx = x - this.cx[i];
        const dz = z - this.cz[i];
        const d = dx * dx + dz * dz;
        if (d < bestD) {
          bestD = d;
          best = i;
        }
      }
    }

    // Refine onto the two adjacent segments for sub-sample accuracy.
    let bs = best * this.ds;
    let bt = 0;
    let bestErr = Infinity;
    for (let k = -1; k <= 0; k++) {
      const i = mod(best + k, n);
      const j = (i + 1) % n;
      const ax = this.cx[i];
      const az = this.cz[i];
      const bx = this.cx[j] - ax;
      const bz = this.cz[j] - az;
      const len2 = bx * bx + bz * bz;
      if (len2 < 1e-9) continue;
      const u = clamp(((x - ax) * bx + (z - az) * bz) / len2, 0, 1);
      const px = ax + bx * u;
      const pz = az + bz * u;
      const err = (x - px) * (x - px) + (z - pz) * (z - pz);
      if (err < bestErr) {
        bestErr = err;
        bs = (i + u) * this.ds;
        const th = Math.atan2(bz, bx);
        bt = -(x - px) * Math.sin(th) + (z - pz) * Math.cos(th);
      }
    }

    out.s = this.wrapS(bs);
    out.t = bt;
    out.index = mod(Math.round(bs / this.ds), n);
    return out;
  }

  /** Which surface is at this track position. */
  surfaceAt(s: number, t: number): number {
    const hw = this.halfWidth;
    if (t >= -hw && t <= hw) return SURFACE.TRACK;

    // Pit road is paved, and sits outside the apron on the inside of the track.
    if (this.inPitWindow(s) && t > this.pitLaneT - 4 && t < this.pitBoxT + 3.5) {
      return SURFACE.APRON;
    }

    if (this.spec.kind === 'road') {
      if (Math.abs(t) <= hw + this.apron) return SURFACE.APRON;
      return SURFACE.GRASS;
    }
    // Ovals: apron on the inside only, a narrow shoulder outside.
    if (t > hw && t <= hw + this.apron) return SURFACE.APRON;
    if (t < -hw && t >= -hw - 0.9) return SURFACE.APRON;
    return SURFACE.GRASS;
  }

  gripAt(s: number, t: number): number {
    return GRIP_BY_SURFACE[this.surfaceAt(s, t)];
  }

  /** True when the car is in the pit lane proper, not just the pit window. */
  inPitLane(s: number, t: number): boolean {
    return this.inPitWindow(s) && t > this.pitLaneT - 3.2;
  }

  /** True when the car is within the pit road window. */
  inPitWindow(s: number): boolean {
    if (this.pitStart <= this.pitEnd) return s >= this.pitStart && s <= this.pitEnd;
    return s >= this.pitStart || s <= this.pitEnd;
  }

  /**
   * Radius of curvature clamped to something finite, for AI speed targets.
   */
  radiusAt(s: number): number {
    const k = Math.abs(this.curvatureAt(s));
    return k < 1e-5 ? 1e5 : 1 / k;
  }

  /** Uniformly spaced grid positions behind the start/finish line. */
  gridSlot(index: number): { s: number; t: number } {
    const row = Math.floor(index / 2);
    const col = index % 2;
    // Stagger inside/outside like a real double-file start.
    const t = col === 0 ? this.halfWidth * 0.42 : -this.halfWidth * 0.42;
    const s = this.wrapS(this.length - 26 - row * 11.5);
    return { s, t };
  }
}

/** Total turn angle, used to sanity check that a spec closes into a loop. */
export function loopClosure(track: Track): number {
  let sum = 0;
  for (let i = 0; i < track.n; i++) sum += track.curvature[i] * track.ds;
  return sum / TAU;
}
