/**
 * The track catalogue.
 *
 * Ovals are generated from a straight length and a turn radius rather than
 * hand-listed, so the geometry is exactly symmetric. The control points are
 * then scaled to the spec's `targetLength`, which means the length shown in the
 * UI is the distance you actually cover.
 *
 * All circuits are original. Real-world venue names, liveries and sponsor marks
 * are trademarks and are deliberately not used anywhere in this project.
 */

import type { TrackSpec } from './track.ts';
import { Track } from './track.ts';

type Pt = readonly [number, number];

interface OvalOptions {
  /** Length of each straight, metres. */
  straight: number;
  /** Radius of the east turn (turns 1-2). */
  radius: number;
  /** Radius of the west turn (turns 3-4); defaults to `radius`. */
  radiusWest?: number;
  /** Outward bow of the front straight, metres, for a tri-oval. */
  bulge?: number;
  /** Where along the front straight the start/finish line sits, 0..1. */
  linePos?: number;
}

/**
 * Builds a counter-clockwise oval. Counter-clockwise matters: the track model
 * takes +N (the side the corner curves toward) as the inside, which is what
 * puts the apron and pit road on the correct side of the racing surface.
 */
function oval(o: OvalOptions): Pt[] {
  const L = o.straight;
  const R = o.radius;
  const RW = o.radiusWest ?? R;
  const bulge = o.bulge ?? 0;
  const linePos = o.linePos ?? 0.5;
  const pts: Pt[] = [];

  const halfL = L / 2;
  const lineX = -halfL + L * linePos;

  // Front straight, from the start/finish line to the east turn entry.
  const frontZ = (x: number) => {
    if (bulge <= 0) return -R;
    // A tri-oval bows the front straight outward; a raised cosine keeps the
    // tangents at both ends parallel to the straight.
    const u = (x + halfL) / L;
    return -R - bulge * 0.5 * (1 - Math.cos(2 * Math.PI * u));
  };

  const frontSteps = 10;
  for (let i = 0; i < frontSteps; i++) {
    const x = lineX + ((halfL - lineX) * i) / frontSteps;
    pts.push([x, frontZ(x)]);
  }

  // East turn: phi from -PI/2 to +PI/2 around (halfL, 0).
  const turnSteps = 14;
  for (let i = 0; i <= turnSteps; i++) {
    const phi = -Math.PI / 2 + (Math.PI * i) / turnSteps;
    pts.push([halfL + R * Math.cos(phi), R * Math.sin(phi)]);
  }

  // Back straight, travelling -X at z = +R.
  const backSteps = 8;
  for (let i = 1; i < backSteps; i++) {
    pts.push([halfL - (L * i) / backSteps, R]);
  }

  // West turn: phi from +PI/2 to +3PI/2 around (-halfL, 0).
  for (let i = 0; i <= turnSteps; i++) {
    const phi = Math.PI / 2 + (Math.PI * i) / turnSteps;
    pts.push([-halfL + RW * Math.cos(phi), RW * Math.sin(phi)]);
  }

  // Remainder of the front straight, back up to the start/finish line.
  for (let i = 1; i < frontSteps; i++) {
    const x = -halfL + ((lineX + halfL) * i) / frontSteps;
    pts.push([x, frontZ(x)]);
  }

  return pts;
}

/**
 * Verdant Valley: an infield road course. Hand-authored so the corner sequence
 * has some rhythm — a long straight into heavy braking, a fast esse section, a
 * hairpin that rewards patience, and a carousel onto the pit straight.
 */
const ROVAL: Pt[] = [
  [0, 0],
  [150, -4],
  [310, -6],
  [460, 0],
  [590, 18],
  [700, 60],
  [772, 138],
  [796, 236],
  [772, 330],
  [700, 396],
  [604, 420],
  [512, 398],
  [452, 342],
  [396, 300],
  [326, 306],
  [268, 352],
  [232, 418],
  [186, 466],
  [120, 474],
  [74, 436],
  [72, 376],
  [116, 336],
  [174, 320],
  [214, 282],
  [206, 228],
  [150, 200],
  [78, 196],
  [16, 174],
  [-24, 120],
  [-30, 62],
  [-14, 22],
];

export const TRACK_SPECS: readonly TrackSpec[] = [
  {
    id: 'cascade',
    name: 'Cascade Superspeedway',
    subtitle: 'Tri-oval · 31° banking',
    kind: 'oval',
    points: oval({ straight: 1030, radius: 352, bulge: 96, linePos: 0.62 }),
    targetLength: 4280,
    halfWidth: 12.2,
    apron: 7.5,
    bankDeg: 31,
    straightBankDeg: 4.5,
    raceLaps: 24,
    finalDrive: 3.2,
    // Tapered spacer: the reason a superspeedway race is decided by the draft
    // and not by horsepower.
    restrictor: 0.78,
    pit: { start: 0.905, end: 0.055 },
    mood: {
      sky: 0x7fb2e8,
      ground: 0x4e6b3a,
      asphalt: 0x15161a,
      sunElevation: 56,
      sunAzimuth: 128,
    },
  },
  {
    id: 'ironwood',
    name: 'Ironwood Motor Speedway',
    subtitle: 'Intermediate oval · 24° banking',
    kind: 'oval',
    points: oval({ straight: 430, radius: 246, linePos: 0.58 }),
    targetLength: 2410,
    halfWidth: 11.0,
    apron: 6.5,
    bankDeg: 24,
    straightBankDeg: 4,
    raceLaps: 34,
    finalDrive: 3.6,
    restrictor: 1,
    pit: { start: 0.88, end: 0.06 },
    mood: {
      sky: 0x9ab6d8,
      ground: 0x5b6b41,
      asphalt: 0x17181c,
      sunElevation: 21,
      sunAzimuth: 244,
    },
  },
  {
    id: 'harlow',
    name: 'Harlow Short Track',
    subtitle: 'Half-mile bullring · 14° banking',
    kind: 'oval',
    points: oval({ straight: 132, radius: 96, linePos: 0.56 }),
    targetLength: 860,
    halfWidth: 9.4,
    apron: 5.0,
    bankDeg: 14,
    straightBankDeg: 2.5,
    raceLaps: 60,
    finalDrive: 4.6,
    restrictor: 1,
    pit: { start: 0.84, end: 0.08 },
    mood: {
      sky: 0x3f4f74,
      ground: 0x39412c,
      asphalt: 0x121316,
      sunElevation: 9,
      sunAzimuth: 288,
    },
  },
  {
    id: 'verdant',
    name: 'Verdant Valley Roval',
    subtitle: 'Road course · mixed camber',
    kind: 'road',
    points: ROVAL,
    targetLength: 3600,
    halfWidth: 7.6,
    apron: 4.2,
    bankDeg: 7,
    straightBankDeg: 0,
    raceLaps: 18,
    finalDrive: 3.9,
    restrictor: 1,
    pit: { start: 0.9, end: 0.05 },
    mood: {
      sky: 0x8fbde0,
      ground: 0x466a2c,
      asphalt: 0x16171b,
      sunElevation: 44,
      sunAzimuth: 66,
    },
  },
];

const cache = new Map<string, Track>();

export function getTrack(id: string): Track {
  let t = cache.get(id);
  if (!t) {
    const spec = TRACK_SPECS.find((s) => s.id === id) ?? TRACK_SPECS[0];
    t = new Track(spec);
    cache.set(spec.id, t);
  }
  return t;
}

export function trackSpec(id: string): TrackSpec {
  return TRACK_SPECS.find((s) => s.id === id) ?? TRACK_SPECS[0];
}
