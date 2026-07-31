/**
 * Small numeric helpers shared by the simulation and the renderer.
 * Kept dependency-free so `sim/` never has to import Three.js.
 */

export const TAU = Math.PI * 2;
export const DEG = Math.PI / 180;
export const G = 9.80665;
/** Sea-level air density, kg/m^3. */
export const RHO = 1.225;

export function clamp(v: number, lo: number, hi: number): number {
  return v < lo ? lo : v > hi ? hi : v;
}

export function clamp01(v: number): number {
  return v < 0 ? 0 : v > 1 ? 1 : v;
}

export function lerp(a: number, b: number, t: number): number {
  return a + (b - a) * t;
}

export function invLerp(a: number, b: number, v: number): number {
  return a === b ? 0 : (v - a) / (b - a);
}

export function smoothstep(edge0: number, edge1: number, x: number): number {
  const t = clamp01(invLerp(edge0, edge1, x));
  return t * t * (3 - 2 * t);
}

/** Frame-rate independent exponential approach. `rate` is per second. */
export function damp(current: number, target: number, rate: number, dt: number): number {
  return lerp(current, target, 1 - Math.exp(-rate * dt));
}

export function sign(v: number): number {
  return v < 0 ? -1 : v > 0 ? 1 : 0;
}

/** Wrap an angle into (-PI, PI]. */
export function wrapPi(a: number): number {
  let x = (a + Math.PI) % TAU;
  if (x < 0) x += TAU;
  return x - Math.PI;
}

/** Shortest signed angular difference a - b. */
export function angleDelta(a: number, b: number): number {
  return wrapPi(a - b);
}

/** Positive modulo. */
export function mod(a: number, n: number): number {
  return ((a % n) + n) % n;
}

/** Move `current` toward `target` by at most `maxDelta`. */
export function approach(current: number, target: number, maxDelta: number): number {
  const d = target - current;
  if (Math.abs(d) <= maxDelta) return target;
  return current + Math.sign(d) * maxDelta;
}

/** Deterministic PRNG — same seed always yields the same field of drivers. */
export function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return function () {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export function randRange(rng: () => number, lo: number, hi: number): number {
  return lo + rng() * (hi - lo);
}

export function pick<T>(rng: () => number, arr: readonly T[]): T {
  return arr[Math.floor(rng() * arr.length) % arr.length];
}

/**
 * Circular box blur over a periodic array. Two passes approximate a Gaussian
 * closely enough for banking and curvature profiles, and it is O(n).
 */
export function circularSmooth(src: Float32Array, radius: number, passes = 2): Float32Array {
  const n = src.length;
  if (radius < 1 || n === 0) return src.slice();
  let a = src.slice();
  let b = new Float32Array(n);
  const r = Math.min(Math.floor(radius), Math.floor(n / 2) - 1);
  if (r < 1) return a;
  const win = r * 2 + 1;
  for (let p = 0; p < passes; p++) {
    let sum = 0;
    for (let i = -r; i <= r; i++) sum += a[mod(i, n)];
    for (let i = 0; i < n; i++) {
      b[i] = sum / win;
      sum -= a[mod(i - r, n)];
      sum += a[mod(i + r + 1, n)];
    }
    const t = a;
    a = b;
    b = t;
  }
  return a;
}

/** Linear interpolation through a sampled curve of (x, y) pairs. */
export function sampleCurve(xs: readonly number[], ys: readonly number[], x: number): number {
  const n = xs.length;
  if (x <= xs[0]) return ys[0];
  if (x >= xs[n - 1]) return ys[n - 1];
  let lo = 0;
  let hi = n - 1;
  while (hi - lo > 1) {
    const mid = (lo + hi) >> 1;
    if (xs[mid] <= x) lo = mid;
    else hi = mid;
  }
  const t = (x - xs[lo]) / (xs[hi] - xs[lo]);
  return lerp(ys[lo], ys[hi], t);
}

/** Format seconds as m:ss.mmm — the canonical lap-time display. */
export function formatLap(seconds: number): string {
  if (!isFinite(seconds) || seconds <= 0) return '--:--.---';
  const m = Math.floor(seconds / 60);
  const s = seconds - m * 60;
  return `${m}:${s < 10 ? '0' : ''}${s.toFixed(3)}`;
}

/** Format a gap as +s.mmm, or laps down. */
export function formatGap(seconds: number): string {
  if (!isFinite(seconds)) return '--';
  if (seconds >= 60) {
    const m = Math.floor(seconds / 60);
    return `+${m}:${(seconds - m * 60).toFixed(1).padStart(4, '0')}`;
  }
  return `+${seconds.toFixed(3)}`;
}
