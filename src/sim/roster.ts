/**
 * The field.
 *
 * Every driver, team and sponsor here is invented. Real series names, teams,
 * numbers and liveries are trademarks and are deliberately not reproduced.
 *
 * Each driver carries a personality that the AI reads: skill sets raw pace,
 * aggression sets how small a gap they will take, consistency sets how often
 * they make a mistake, and patience decides whether they wait for the draft or
 * force the issue.
 */

import { mulberry32, randRange } from '../core/math.ts';

export interface DriverProfile {
  name: string;
  short: string;
  number: number;
  team: string;
  colors: { base: number; accent: number; trim: number };
  /** 0..1, scales the fraction of the cornering limit they use. */
  skill: number;
  /** 0..1, willingness to commit to a gap. */
  aggression: number;
  /** 0..1, how repeatable their laps are. */
  consistency: number;
  /** 0..1, patience waiting for the draft rather than forcing a move. */
  patience: number;
}

const NAMES: readonly [string, string, string][] = [
  ['Cole Brannock', 'BRANNOCK', 'Ridgeline Racing'],
  ['Denny Sarratt', 'SARRATT', 'Copperhead Motorsports'],
  ['Wes Calloway', 'CALLOWAY', 'Ridgeline Racing'],
  ['Marcus Vane', 'VANE', 'Torque & Sons'],
  ['Rusty Kilgore', 'KILGORE', 'Blackpine Racing'],
  ['Junior Deveraux', 'DEVERAUX', 'Copperhead Motorsports'],
  ['Tate Hollifield', 'HOLLIFIELD', 'Ironhorse Racing'],
  ['Ozzie Pruitt', 'PRUITT', 'Blackpine Racing'],
  ['Shane McQuade', 'MCQUADE', 'Torque & Sons'],
  ['Bo Lattimer', 'LATTIMER', 'Ironhorse Racing'],
  ['Casey Winrow', 'WINROW', 'Dust Devil Racing'],
  ['Hollis Rourke', 'ROURKE', 'Dust Devil Racing'],
  ['Dale Frampton', 'FRAMPTON', 'Southpaw Motorsports'],
  ['Trey Buckhalter', 'BUCKHALTER', 'Southpaw Motorsports'],
  ['Nash Ferriday', 'FERRIDAY', 'Kestrel Competition'],
  ['Vic Almendarez', 'ALMENDAREZ', 'Kestrel Competition'],
  ['Gus Wardlow', 'WARDLOW', 'Anvil Racing Group'],
  ['Perry Stoval', 'STOVAL', 'Anvil Racing Group'],
  ['Lonnie Trask', 'TRASK', 'Halcyon Racing'],
  ['Dutch Rademacher', 'RADEMACHER', 'Halcyon Racing'],
  ['Beau Cantrell', 'CANTRELL', 'Redclay Racing'],
  ['Silas Monroe', 'MONROE', 'Redclay Racing'],
  ['Kip Vandergriff', 'VANDERGRIFF', 'Nightjar Motorsports'],
  ['Early Beauchamp', 'BEAUCHAMP', 'Nightjar Motorsports'],
  ['Roy Tillery', 'TILLERY', 'Foundry Racing'],
  ['Micah Doak', 'DOAK', 'Foundry Racing'],
  ['Sonny Ledbetter', 'LEDBETTER', 'Crosswind Racing'],
  ['Ward Pallesen', 'PALLESEN', 'Crosswind Racing'],
  ['Griff Mabry', 'MABRY', 'Lodestar Racing'],
  ['Abel Coyne', 'COYNE', 'Lodestar Racing'],
  ['Tucker Rhinehart', 'RHINEHART', 'Bramblewood Racing'],
  ['Ellis Gantt', 'GANTT', 'Bramblewood Racing'],
  ['Reed Vosburgh', 'VOSBURGH', 'Highboy Motorsports'],
  ['Cyrus Nettles', 'NETTLES', 'Highboy Motorsports'],
  ['Odis Chalmers', 'CHALMERS', 'Sawtooth Racing'],
  ['Linden Krebs', 'KREBS', 'Sawtooth Racing'],
  ['Harlan Pike', 'PIKE', 'Vantage Racing'],
  ['Judd Ambrister', 'AMBRISTER', 'Vantage Racing'],
  ['Rafe Sedillo', 'SEDILLO', 'Cinderblock Racing'],
  ['Toby Whitlatch', 'WHITLATCH', 'Cinderblock Racing'],
];

/** Livery palettes. Each is base / accent stripe / trim. */
const PALETTES: readonly [number, number, number][] = [
  [0xe63946, 0xf1faee, 0x1d3557],
  [0x2a9d8f, 0xe9c46a, 0x264653],
  [0xffb703, 0x023047, 0xfb8500],
  [0x6a4c93, 0xf7ede2, 0x1982c4],
  [0x1d3557, 0xffd166, 0xef476f],
  [0x06d6a0, 0x073b4c, 0xffd166],
  [0xd62828, 0xfcbf49, 0x003049],
  [0x386641, 0xa7c957, 0xf2e8cf],
  [0x9d0208, 0xffba08, 0x03071e],
  [0x4361ee, 0xf72585, 0xf8f9fa],
  [0xff6b35, 0x004e89, 0xefefd0],
  [0x3d348b, 0xe6af2e, 0xf7f7ff],
  [0x0b7a75, 0xd7c9aa, 0x7b2d26],
  [0xb5179e, 0x3a0ca3, 0xf1faee],
  [0x606c38, 0xfefae0, 0xbc6c25],
  [0x22223b, 0xf2e9e4, 0xc9ada7],
  [0xca6702, 0x001219, 0xee9b00],
  [0x5f0f40, 0xfb8b24, 0xe36414],
  [0x0353a4, 0xffffff, 0xff4d00],
  [0x758e4f, 0xf6f4d2, 0xf26419],
];

const CAR_NUMBERS = [
  2, 4, 5, 6, 7, 8, 9, 10, 11, 12, 14, 16, 17, 18, 19, 20, 21, 22, 23, 24, 27, 31, 33, 34, 38, 41,
  42, 43, 45, 47, 48, 51, 54, 60, 66, 71, 77, 88, 90, 99,
];

/**
 * Build a field of drivers. Deterministic for a given seed so the same race can
 * be reproduced, and so every player in an online room sees the same AI.
 */
export function buildField(count: number, seed = 20260731): DriverProfile[] {
  const rng = mulberry32(seed);
  const out: DriverProfile[] = [];
  const n = Math.min(count, NAMES.length);
  for (let i = 0; i < n; i++) {
    const [name, short, team] = NAMES[i];
    const pal = PALETTES[i % PALETTES.length];
    // A realistic spread: a few genuine front runners, a long midfield tail.
    const tier = i / Math.max(1, n - 1);
    out.push({
      name,
      short,
      number: CAR_NUMBERS[i % CAR_NUMBERS.length],
      team,
      colors: { base: pal[0], accent: pal[1], trim: pal[2] },
      skill: Math.min(1, 0.965 - tier * 0.075 + randRange(rng, -0.016, 0.016)),
      aggression: randRange(rng, 0.32, 0.94),
      consistency: Math.min(1, 0.93 - tier * 0.14 + randRange(rng, -0.05, 0.06)),
      patience: randRange(rng, 0.2, 0.9),
    });
  }
  return out;
}

/** Palette for the player's car, kept out of the AI rotation. */
export const PLAYER_COLORS = { base: 0xf4f4f6, accent: 0x111318, trim: 0xffb703 };

export function playerProfile(name: string, number: number): DriverProfile {
  return {
    name,
    short: name.toUpperCase().slice(0, 11),
    number,
    team: 'Privateer',
    colors: PLAYER_COLORS,
    skill: 1,
    aggression: 0.7,
    consistency: 1,
    patience: 0.5,
  };
}
