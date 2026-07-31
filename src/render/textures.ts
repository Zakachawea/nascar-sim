/**
 * Procedural textures.
 *
 * Every surface in the game is drawn to a canvas at boot. Nothing is fetched,
 * nothing is licensed, and the whole game loads in the time it takes to parse
 * the JavaScript. It also means a track's asphalt can be tinted per venue
 * without shipping four copies of an image.
 */

import {
  CanvasTexture,
  LinearMipmapLinearFilter,
  RepeatWrapping,
  SRGBColorSpace,
  type Texture,
} from 'three';
import { mulberry32 } from '../core/math.ts';

function makeCanvas(w: number, h: number): [HTMLCanvasElement, CanvasRenderingContext2D] {
  const c = document.createElement('canvas');
  c.width = w;
  c.height = h;
  const ctx = c.getContext('2d');
  if (!ctx) throw new Error('2D canvas unavailable');
  return [c, ctx];
}

function finish(canvas: HTMLCanvasElement, repeatX = 1, repeatY = 1, srgb = true): Texture {
  const tex = new CanvasTexture(canvas);
  tex.wrapS = RepeatWrapping;
  tex.wrapT = RepeatWrapping;
  tex.repeat.set(repeatX, repeatY);
  tex.anisotropy = 8;
  tex.minFilter = LinearMipmapLinearFilter;
  if (srgb) tex.colorSpace = SRGBColorSpace;
  tex.needsUpdate = true;
  return tex;
}

function hex(n: number): string {
  return `#${n.toString(16).padStart(6, '0')}`;
}

/** Speckled aggregate, used as the base of every paved surface. */
function speckle(
  ctx: CanvasRenderingContext2D,
  w: number,
  h: number,
  seed: number,
  count: number,
  light: string,
  dark: string,
): void {
  const rng = mulberry32(seed);
  for (let i = 0; i < count; i++) {
    const x = rng() * w;
    const y = rng() * h;
    const r = 0.4 + rng() * 1.8;
    ctx.fillStyle = rng() > 0.5 ? light : dark;
    ctx.globalAlpha = 0.1 + rng() * 0.4;
    ctx.beginPath();
    ctx.arc(x, y, r, 0, Math.PI * 2);
    ctx.fill();
  }
  ctx.globalAlpha = 1;
}

/**
 * The racing surface. U runs across the track (0 = outside wall, 1 = apron
 * side), V runs along it. Because the width is constant, the boundary lines and
 * the darker racing groove can be baked straight into the texture instead of
 * needing their own geometry.
 */
export function asphaltTexture(base: number): Texture {
  const W = 256;
  const H = 512;
  const [canvas, ctx] = makeCanvas(W, H);

  ctx.fillStyle = hex(base);
  ctx.fillRect(0, 0, W, H);

  // Long seams from the paving machine. On a near-black surface these have to
  // be lighter than the asphalt to be visible at all — a dark seam on dark
  // asphalt is just nothing.
  ctx.strokeStyle = 'rgba(255,255,255,0.055)';
  ctx.lineWidth = 1.5;
  for (const u of [0.34, 0.67]) {
    ctx.beginPath();
    ctx.moveTo(u * W, 0);
    ctx.lineTo(u * W, H);
    ctx.stroke();
  }

  // Exposed aggregate. This is the only thing keeping black asphalt from
  // reading as a flat void, so it carries more contrast than the base does.
  speckle(ctx, W, H, 1337, 11000, '#8b929b', '#000000');

  // The groove: rubber laid down where the cars actually run. Kept gentle,
  // because there is very little headroom left below a near-black base.
  const groove = ctx.createLinearGradient(0, 0, W, 0);
  groove.addColorStop(0, 'rgba(0,0,0,0)');
  groove.addColorStop(0.32, 'rgba(0,0,0,0.34)');
  groove.addColorStop(0.5, 'rgba(0,0,0,0.42)');
  groove.addColorStop(0.72, 'rgba(0,0,0,0.28)');
  groove.addColorStop(1, 'rgba(0,0,0,0)');
  ctx.fillStyle = groove;
  ctx.fillRect(0, 0, W, H);

  // Boundary lines: white against the wall, yellow at the apron.
  ctx.fillStyle = '#eef0f2';
  ctx.fillRect(W * 0.035, 0, W * 0.022, H);
  ctx.fillStyle = '#f2c53d';
  ctx.fillRect(W * 0.945, 0, W * 0.022, H);

  return finish(canvas, 1, 1);
}

/** A cheap normal map derived from the same speckle, for a bit of tooth. */
export function asphaltNormal(): Texture {
  const S = 256;
  const [canvas, ctx] = makeCanvas(S, S);
  ctx.fillStyle = '#8080ff';
  ctx.fillRect(0, 0, S, S);
  const rng = mulberry32(99);
  for (let i = 0; i < 5200; i++) {
    const x = rng() * S;
    const y = rng() * S;
    const r = 0.6 + rng() * 1.6;
    const nx = Math.floor(128 + (rng() - 0.5) * 90);
    const ny = Math.floor(128 + (rng() - 0.5) * 90);
    ctx.fillStyle = `rgb(${nx},${ny},255)`;
    ctx.globalAlpha = 0.5;
    ctx.beginPath();
    ctx.arc(x, y, r, 0, Math.PI * 2);
    ctx.fill();
  }
  ctx.globalAlpha = 1;
  return finish(canvas, 8, 40, false);
}

export function grassTexture(base: number): Texture {
  const S = 256;
  const [canvas, ctx] = makeCanvas(S, S);
  ctx.fillStyle = hex(base);
  ctx.fillRect(0, 0, S, S);
  const rng = mulberry32(7);
  for (let i = 0; i < 7000; i++) {
    const x = rng() * S;
    const y = rng() * S;
    const shade = Math.floor(rng() * 60) - 30;
    ctx.fillStyle = `rgba(${128 + shade},${150 + shade},${90 + shade},0.5)`;
    ctx.fillRect(x, y, 1.6, 2.6);
  }
  // Mown stripes, the way an infield actually looks.
  for (let i = 0; i < S; i += 32) {
    ctx.fillStyle = 'rgba(255,255,255,0.035)';
    ctx.fillRect(0, i, S, 16);
  }
  return finish(canvas, 1, 1);
}

export function concreteTexture(): Texture {
  const S = 256;
  const [canvas, ctx] = makeCanvas(S, S);
  ctx.fillStyle = '#b9bcc0';
  ctx.fillRect(0, 0, S, S);
  speckle(ctx, S, S, 42, 3000, '#ffffff', '#6d7075');
  ctx.strokeStyle = 'rgba(0,0,0,0.18)';
  ctx.lineWidth = 2;
  for (let i = 0; i <= S; i += 64) {
    ctx.beginPath();
    ctx.moveTo(i, 0);
    ctx.lineTo(i, S);
    ctx.stroke();
  }
  return finish(canvas, 1, 1);
}

/** The wall: white with sponsor bands, seen at 300 km/h so it needs contrast. */
export function wallTexture(): Texture {
  const W = 512;
  const H = 64;
  const [canvas, ctx] = makeCanvas(W, H);
  ctx.fillStyle = '#e8eaec';
  ctx.fillRect(0, 0, W, H);
  const bands = ['#e63946', '#1d3557', '#ffb703', '#2a9d8f'];
  const words = ['APEX', 'OVAL SERIES', 'IRONCLAD', 'REDLINE', 'VANTAGE'];
  for (let i = 0; i < 4; i++) {
    ctx.fillStyle = bands[i];
    ctx.fillRect(i * 128, 0, 96, H);
    ctx.fillStyle = '#ffffff';
    ctx.font = 'bold 22px Bahnschrift, Impact, sans-serif';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText(words[i % words.length], i * 128 + 48, H / 2);
  }
  ctx.fillStyle = 'rgba(0,0,0,0.25)';
  ctx.fillRect(0, H - 8, W, 8);
  return finish(canvas, 1, 1);
}

/** Start/finish: a proper checker, one tile per metre of track width. */
export function checkerTexture(): Texture {
  const S = 128;
  const [canvas, ctx] = makeCanvas(S, S);
  ctx.fillStyle = '#f2f4f6';
  ctx.fillRect(0, 0, S, S);
  ctx.fillStyle = '#15181d';
  const n = 8;
  const c = S / n;
  for (let y = 0; y < n; y++) {
    for (let x = 0; x < n; x++) {
      if ((x + y) % 2 === 0) ctx.fillRect(x * c, y * c, c, c);
    }
  }
  return finish(canvas, 1, 1);
}

/**
 * Grandstand crowd. Drawn as thousands of little coloured marks on a raked
 * bank; at any distance the eye reads it as people.
 */
export function crowdTexture(density: number): Texture {
  const W = 512;
  const H = 256;
  const [canvas, ctx] = makeCanvas(W, H);
  ctx.fillStyle = '#2b2f36';
  ctx.fillRect(0, 0, W, H);

  // Seating rows.
  for (let y = 0; y < H; y += 10) {
    ctx.fillStyle = y % 20 === 0 ? '#3a3f47' : '#33383f';
    ctx.fillRect(0, y, W, 8);
  }

  const rng = mulberry32(2024);
  const palette = [
    '#e8e8ea', '#d94f4f', '#4f7fd9', '#f0c24b', '#57b894',
    '#c86bd4', '#e88b3c', '#8a8f96', '#2e3238', '#f2f2f2',
  ];
  const count = Math.floor(W * H * 0.06 * density);
  for (let i = 0; i < count; i++) {
    const x = rng() * W;
    const y = Math.floor(rng() * (H / 10)) * 10 + 1;
    ctx.fillStyle = palette[Math.floor(rng() * palette.length)];
    ctx.fillRect(x, y, 2.6, 5);
    // A head, which is what actually sells it at distance.
    ctx.fillStyle = rng() > 0.75 ? '#7a5c42' : '#c9a888';
    ctx.fillRect(x + 0.4, y - 1.6, 1.8, 1.8);
  }
  return finish(canvas, 1, 1);
}

/** Catchfence: transparent mesh with posts, drawn as an alpha map. */
export function fenceTexture(): Texture {
  const S = 128;
  const [canvas, ctx] = makeCanvas(S, S);
  ctx.clearRect(0, 0, S, S);
  ctx.strokeStyle = 'rgba(150,158,168,0.85)';
  ctx.lineWidth = 1.4;
  for (let i = 0; i <= S; i += 8) {
    ctx.beginPath();
    ctx.moveTo(i, 0);
    ctx.lineTo(i, S);
    ctx.stroke();
    ctx.beginPath();
    ctx.moveTo(0, i);
    ctx.lineTo(S, i);
    ctx.stroke();
  }
  return finish(canvas, 1, 1);
}

/**
 * A car's door/roof number roundel. One texture per car; the same image is
 * mapped onto both doors and the roof.
 */
export function numberTexture(
  number: number,
  base: number,
  accent: number,
  trim: number,
): Texture {
  const S = 256;
  const [canvas, ctx] = makeCanvas(S, S);
  ctx.fillStyle = hex(base);
  ctx.fillRect(0, 0, S, S);

  // Roundel behind the number.
  ctx.fillStyle = hex(accent);
  ctx.beginPath();
  ctx.arc(S / 2, S / 2, S * 0.42, 0, Math.PI * 2);
  ctx.fill();
  ctx.strokeStyle = hex(trim);
  ctx.lineWidth = 10;
  ctx.stroke();

  const label = String(number);
  ctx.fillStyle = hex(base);
  ctx.font = `900 ${label.length > 1 ? 150 : 180}px Bahnschrift, Impact, sans-serif`;
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.lineWidth = 8;
  ctx.strokeStyle = hex(trim);
  ctx.strokeText(label, S / 2, S / 2 + 8);
  ctx.fillText(label, S / 2, S / 2 + 8);

  return finish(canvas, 1, 1);
}

/** Invented sponsor marks for the hood and quarter panels. */
const SPONSORS = [
  'IRONCLAD', 'REDLINE', 'VANTAGE', 'NORTHGATE', 'BLUERIDGE', 'HAMMERHEAD',
  'CROSSCUT', 'DUSTBOWL', 'LODESTAR', 'SAWTOOTH', 'ANVIL', 'KESTREL',
  'HIGHBOY', 'CINDERBLOCK', 'BRAMBLE', 'FOUNDRY', 'HALCYON', 'NIGHTJAR',
];

export function sponsorTexture(index: number, base: number, accent: number): Texture {
  const W = 256;
  const H = 128;
  const [canvas, ctx] = makeCanvas(W, H);
  ctx.fillStyle = hex(base);
  ctx.fillRect(0, 0, W, H);
  ctx.fillStyle = hex(accent);
  ctx.fillRect(0, H * 0.3, W, H * 0.4);
  ctx.fillStyle = hex(base);
  ctx.font = 'bold 40px Bahnschrift, Impact, sans-serif';
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.fillText(SPONSORS[index % SPONSORS.length], W / 2, H / 2);
  return finish(canvas, 1, 1);
}

/**
 * Soft radial falloff for fire particles. Pure white so the sprite can be
 * tinted per particle; the alpha ramp does all the shaping.
 */
export function glowTexture(): Texture {
  const S = 128;
  const [canvas, ctx] = makeCanvas(S, S);
  const g = ctx.createRadialGradient(S / 2, S / 2, 0, S / 2, S / 2, S / 2);
  g.addColorStop(0, 'rgba(255,255,255,1)');
  g.addColorStop(0.28, 'rgba(255,255,255,0.75)');
  g.addColorStop(0.62, 'rgba(255,255,255,0.22)');
  g.addColorStop(1, 'rgba(255,255,255,0)');
  ctx.fillStyle = g;
  ctx.fillRect(0, 0, S, S);
  return finish(canvas, 1, 1);
}

/** A puff with bitten edges, so smoke does not look like a row of discs. */
export function smokeTexture(): Texture {
  const S = 128;
  const [canvas, ctx] = makeCanvas(S, S);
  const g = ctx.createRadialGradient(S / 2, S / 2, 0, S / 2, S / 2, S / 2);
  g.addColorStop(0, 'rgba(255,255,255,0.95)');
  g.addColorStop(0.45, 'rgba(255,255,255,0.55)');
  g.addColorStop(1, 'rgba(255,255,255,0)');
  ctx.fillStyle = g;
  ctx.fillRect(0, 0, S, S);

  // Punch irregular holes so the silhouette breaks up as it expands.
  const rng = mulberry32(5150);
  ctx.globalCompositeOperation = 'destination-out';
  for (let i = 0; i < 26; i++) {
    const a = rng() * Math.PI * 2;
    const r = (0.3 + rng() * 0.34) * S;
    const x = S / 2 + Math.cos(a) * r * 0.6;
    const y = S / 2 + Math.sin(a) * r * 0.6;
    const hole = ctx.createRadialGradient(x, y, 0, x, y, 6 + rng() * 15);
    hole.addColorStop(0, `rgba(0,0,0,${0.25 + rng() * 0.4})`);
    hole.addColorStop(1, 'rgba(0,0,0,0)');
    ctx.fillStyle = hole;
    ctx.fillRect(0, 0, S, S);
  }
  ctx.globalCompositeOperation = 'source-over';
  return finish(canvas, 1, 1);
}

/** Billboards ringing the infield and grandstand roofs. */
export function billboardTexture(index: number): Texture {
  const W = 512;
  const H = 128;
  const [canvas, ctx] = makeCanvas(W, H);
  const palettes = [
    ['#e63946', '#ffffff'],
    ['#1d3557', '#ffd166'],
    ['#2a9d8f', '#0b1c24'],
    ['#ffb703', '#23262c'],
    ['#6a4c93', '#f7ede2'],
  ];
  const [bg, fg] = palettes[index % palettes.length];
  ctx.fillStyle = bg;
  ctx.fillRect(0, 0, W, H);
  ctx.fillStyle = fg;
  ctx.font = 'bold 62px Bahnschrift, Impact, sans-serif';
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.fillText(SPONSORS[(index * 3) % SPONSORS.length], W / 2, H / 2);
  ctx.fillStyle = fg;
  ctx.fillRect(0, 0, W, 6);
  ctx.fillRect(0, H - 6, W, 6);
  return finish(canvas, 1, 1);
}
