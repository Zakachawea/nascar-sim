/**
 * In-race HUD.
 *
 * Built in DOM rather than drawn into the canvas, so text stays sharp at any
 * resolution and costs the renderer nothing. Every element is created once and
 * mutated in place — no innerHTML churn in the frame loop.
 */

import { clamp01, formatGap, formatLap } from '../core/math.ts';
import type { RaceDirector } from '../sim/race.ts';
import type { Track } from '../sim/track.ts';
import { LIMITER_RPM, CHASSIS } from '../sim/vehicle.ts';

const TYRE_LABELS = ['LF', 'RF', 'LR', 'RR'];

function el<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  className?: string,
  html?: string,
): HTMLElementTagNameMap[K] {
  const e = document.createElement(tag);
  if (className) e.className = className;
  if (html !== undefined) e.innerHTML = html;
  return e;
}

export class Hud {
  readonly root: HTMLDivElement;

  private posValue: HTMLElement;
  private lapValue: HTMLElement;
  private curLap: HTMLElement;
  private lastLap: HTMLElement;
  private bestLap: HTMLElement;
  private gapAhead: HTMLElement;
  private standings: HTMLElement;
  private fuelBar: HTMLElement;
  private fuelText: HTMLElement;
  private damageBar: HTMLElement;
  private damageText: HTMLElement;
  private tyres: HTMLElement[] = [];
  private gear: HTMLElement;
  private speed: HTMLElement;
  private revs: HTMLElement[] = [];
  private flag: HTMLElement;
  private note: HTMLElement;
  private lights: HTMLElement;
  private lightDots: HTMLElement[] = [];
  private netBadge: HTMLElement;
  private netDot: HTMLElement;
  private netText: HTMLElement;
  private mapCanvas: HTMLCanvasElement;
  private mapCtx: CanvasRenderingContext2D | null;
  private mapPath: Path2D | null = null;
  private mapTrack: Track | null = null;
  private mapTransform = { ox: 0, oz: 0, scale: 1 };

  /** km/h or mph. */
  units: 'kph' | 'mph' = 'kph';

  constructor() {
    this.root = el('div', 'hud');

    // --- position and lap -------------------------------------------------
    const race = el('div', 'hud-race');
    const posChip = el('div', 'chip');
    posChip.appendChild(el('div', 'k', 'Position'));
    this.posValue = el('div', 'v', '--');
    posChip.appendChild(this.posValue);
    const lapChip = el('div', 'chip');
    lapChip.appendChild(el('div', 'k', 'Lap'));
    this.lapValue = el('div', 'v', '--');
    lapChip.appendChild(this.lapValue);
    race.append(posChip, lapChip);
    this.root.appendChild(race);

    // --- timing -----------------------------------------------------------
    const timing = el('div', 'hud-timing');
    const row = (label: string) => {
      const r = el('div', 'trow');
      r.appendChild(el('span', undefined, label));
      const b = el('b', undefined, '--:--.---');
      r.appendChild(b);
      timing.appendChild(r);
      return b;
    };
    this.curLap = row('Current');
    this.lastLap = row('Last');
    this.bestLap = row('Best');
    this.bestLap.classList.add('best');
    this.gapAhead = row('Interval');
    this.root.appendChild(timing);

    // --- minimap ----------------------------------------------------------
    const map = el('div', 'hud-map');
    this.mapCanvas = el('canvas');
    this.mapCanvas.width = 304;
    this.mapCanvas.height = 224;
    map.appendChild(this.mapCanvas);
    this.mapCtx = this.mapCanvas.getContext('2d');
    this.root.appendChild(map);

    // --- standings --------------------------------------------------------
    this.standings = el('div', 'hud-standings');
    this.root.appendChild(this.standings);

    // --- car state --------------------------------------------------------
    const carPanel = el('div', 'hud-car');
    const meter = (label: string) => {
      const m = el('div', 'meter');
      const lab = el('div', 'lab');
      lab.appendChild(el('span', undefined, label));
      const val = el('b', undefined, '');
      lab.appendChild(val);
      const bar = el('div', 'bar');
      const fill = el('i');
      bar.appendChild(fill);
      m.append(lab, bar);
      carPanel.appendChild(m);
      return { fill, val };
    };
    const fuel = meter('Fuel');
    this.fuelBar = fuel.fill;
    this.fuelText = fuel.val;
    const dmg = meter('Damage');
    this.damageBar = dmg.fill;
    this.damageText = dmg.val;

    const tyreGrid = el('div', 'tyres');
    for (let i = 0; i < 4; i++) {
      const t = el('div', 'tyre', TYRE_LABELS[i]);
      tyreGrid.appendChild(t);
      this.tyres.push(t);
    }
    carPanel.appendChild(tyreGrid);
    this.root.appendChild(carPanel);

    // --- drive cluster ----------------------------------------------------
    const drive = el('div', 'hud-drive');
    const revbar = el('div', 'revbar');
    for (let i = 0; i < 18; i++) {
      const bar = el('i');
      bar.style.height = `${28 + i * 2.6}px`;
      revbar.appendChild(bar);
      this.revs.push(bar);
    }
    const gearbox = el('div', 'gearbox');
    this.gear = el('div', 'gear', '1');
    const speedWrap = el('div', 'speed');
    this.speed = el('b', undefined, '0');
    speedWrap.append(this.speed, el('span', undefined, 'km/h'));
    gearbox.append(this.gear, speedWrap);
    drive.append(revbar, gearbox);
    this.root.appendChild(drive);

    // --- messages ---------------------------------------------------------
    this.flag = el('div', 'hud-flag');
    this.note = el('div', 'hud-note');
    this.lights = el('div', 'lights');
    for (let i = 0; i < 5; i++) {
      const dot = el('i');
      this.lights.appendChild(dot);
      this.lightDots.push(dot);
    }
    this.root.append(this.flag, this.note, this.lights);

    // --- connection -------------------------------------------------------
    this.netBadge = el('div', 'netbadge');
    this.netDot = el('i');
    this.netText = el('span', undefined, 'Online');
    this.netBadge.append(this.netDot, this.netText);
    this.netBadge.style.display = 'none';
    this.root.appendChild(this.netBadge);
  }

  setUnits(u: 'kph' | 'mph'): void {
    this.units = u;
    const label = this.speed.parentElement?.querySelector('span');
    if (label) label.textContent = u === 'kph' ? 'km/h' : 'mph';
  }

  setOnline(active: boolean, peers: number, healthy: boolean): void {
    this.netBadge.style.display = active ? '' : 'none';
    if (!active) return;
    this.netDot.className = healthy ? '' : 'bad';
    this.netText.textContent = `${peers} online`;
  }

  private buildMap(track: Track): void {
    const b = track.bounds;
    const w = this.mapCanvas.width;
    const h = this.mapCanvas.height;
    const pad = 16;
    const scale = Math.min((w - pad * 2) / (b.maxX - b.minX), (h - pad * 2) / (b.maxZ - b.minZ));
    const ox = (w - (b.maxX - b.minX) * scale) / 2 - b.minX * scale;
    const oz = (h - (b.maxZ - b.minZ) * scale) / 2 - b.minZ * scale;
    this.mapTransform = { ox, oz, scale };

    const path = new Path2D();
    for (let i = 0; i <= track.n; i++) {
      const j = i % track.n;
      const x = track.cx[j] * scale + ox;
      const z = track.cz[j] * scale + oz;
      if (i === 0) path.moveTo(x, z);
      else path.lineTo(x, z);
    }
    path.closePath();
    this.mapPath = path;
    this.mapTrack = track;
  }

  private drawMap(director: RaceDirector): void {
    const ctx = this.mapCtx;
    if (!ctx) return;
    if (this.mapTrack !== director.track) this.buildMap(director.track);
    if (!this.mapPath) return;

    const { ox, oz, scale } = this.mapTransform;
    ctx.clearRect(0, 0, this.mapCanvas.width, this.mapCanvas.height);
    ctx.strokeStyle = 'rgba(255,255,255,0.22)';
    ctx.lineWidth = Math.max(4, director.track.halfWidth * 2 * scale);
    ctx.lineJoin = 'round';
    ctx.stroke(this.mapPath);
    ctx.strokeStyle = 'rgba(255,255,255,0.5)';
    ctx.lineWidth = 1;
    ctx.stroke(this.mapPath);

    for (const car of director.cars) {
      const isPlayer = car === director.player;
      ctx.beginPath();
      ctx.arc(car.x * scale + ox, car.z * scale + oz, isPlayer ? 4.2 : 2.8, 0, Math.PI * 2);
      ctx.fillStyle = isPlayer ? '#ffb703' : `#${car.colors.base.toString(16).padStart(6, '0')}`;
      ctx.fill();
      if (isPlayer) {
        ctx.strokeStyle = '#0a0d12';
        ctx.lineWidth = 1.4;
        ctx.stroke();
      }
    }
  }

  update(director: RaceDirector, showStandings: boolean): void {
    const car = director.player;
    const standing = director.playerStanding;

    // --- drive cluster ----------------------------------------------------
    const speed = this.units === 'kph' ? car.speedKph : car.speedKph * 0.621371;
    this.speed.textContent = String(Math.round(speed));
    this.gear.textContent = car.inPit ? 'P' : String(car.gear);

    const revFrac = clamp01(car.rpm / LIMITER_RPM);
    const lit = Math.round(revFrac * this.revs.length);
    for (let i = 0; i < this.revs.length; i++) {
      const on = i < lit;
      const frac = i / this.revs.length;
      this.revs[i].style.background = on
        ? frac > 0.88
          ? '#e63946'
          : frac > 0.72
            ? '#ffb703'
            : '#35d07f'
        : 'rgba(255,255,255,0.14)';
    }

    // --- position and lap -------------------------------------------------
    this.posValue.innerHTML = standing
      ? `${standing.position}<small>/${director.cars.length}</small>`
      : '--';
    const lapShown = Math.min(Math.max(car.lap, 1), director.lapsTotal);
    this.lapValue.innerHTML =
      director.options.session === 'race'
        ? `${lapShown}<small>/${director.lapsTotal}</small>`
        : String(Math.max(car.lap, 0));

    // --- timing -----------------------------------------------------------
    const running = car.lap > 0 ? director.time - car.lapStart : 0;
    this.curLap.textContent = car.lap > 0 ? formatLap(running) : '--:--.---';
    this.lastLap.textContent = formatLap(car.lastLap);
    this.bestLap.textContent = formatLap(car.bestLap);
    this.gapAhead.textContent =
      standing && standing.position > 1 ? formatGap(standing.interval) : 'Leader';
    this.gapAhead.className = standing && standing.position === 1 ? 'good' : '';

    // --- car state --------------------------------------------------------
    const fuelFrac = clamp01(car.fuel / CHASSIS.fuelCapacity);
    this.fuelBar.style.width = `${fuelFrac * 100}%`;
    this.fuelBar.style.background = fuelFrac < 0.12 ? '#e63946' : fuelFrac < 0.28 ? '#ffd23f' : '#35d07f';
    this.fuelText.textContent = `${car.fuel.toFixed(0)}L`;

    const dmg = clamp01(car.damage);
    this.damageBar.style.width = `${(1 - dmg) * 100}%`;
    this.damageBar.style.background = dmg > 0.55 ? '#e63946' : dmg > 0.25 ? '#ffd23f' : '#35d07f';
    this.damageText.textContent = `${Math.round(dmg * 100)}%`;

    for (let i = 0; i < 4; i++) {
      const w = car.wheels[i];
      const life = 1 - w.wear;
      const hue = 120 * life;
      this.tyres[i].style.background = `hsl(${hue}, 62%, ${42 + life * 16}%)`;
      this.tyres[i].textContent = `${TYRE_LABELS[i]} ${Math.round(life * 100)}`;
    }

    // --- standings --------------------------------------------------------
    if (showStandings) {
      this.standings.style.display = '';
      const list = director.standings;
      const playerIdx = list.findIndex((s) => s.car === director.player);
      // Show the top few plus a window around the player, which is what you
      // actually care about mid-race.
      const picks = new Set<number>();
      for (let i = 0; i < Math.min(3, list.length); i++) picks.add(i);
      for (let i = playerIdx - 2; i <= playerIdx + 2; i++) {
        if (i >= 0 && i < list.length) picks.add(i);
      }
      const rows = [...picks].sort((a, b) => a - b);
      const html = rows
        .map((i) => {
          const s = list[i];
          const colour = `#${s.car.colors.base.toString(16).padStart(6, '0')}`;
          const gap =
            i === 0
              ? '--'
              : s.lapsDown > 0
                ? `+${s.lapsDown}L`
                : formatGap(s.interval).replace('+', '+');
          return `<div class="srow${s.car === director.player ? ' me' : ''}">
            <span class="p">${s.position}</span>
            <span class="n" style="background:${colour}">${s.car.number}</span>
            <span class="d">${s.car.name.split(' ').pop()}</span>
            <span class="g">${gap}</span>
          </div>`;
        })
        .join('');
      if (this.standings.dataset.sig !== html) {
        this.standings.innerHTML = html;
        this.standings.dataset.sig = html;
      }
    } else {
      this.standings.style.display = 'none';
    }

    this.drawMap(director);

    // --- flags and messages -----------------------------------------------
    const flagText: Record<string, string> = {
      countdown: '',
      green: '',
      yellow: 'Caution',
      white: 'White Flag',
      checkered: 'Checkered',
    };
    const flagColour: Record<string, string> = {
      yellow: '#ffd23f',
      white: '#eef2f8',
      checkered: '#ffb703',
      green: '#35d07f',
      countdown: '#eef2f8',
    };
    const text = flagText[director.flag] ?? '';
    this.flag.textContent = text;
    this.flag.style.color = flagColour[director.flag] ?? '#fff';
    this.flag.classList.toggle('show', text !== '');

    const noteVisible = director.time < director.noticeUntil;
    this.note.textContent = director.notice;
    this.note.classList.toggle('show', noteVisible);

    // Start lights during the countdown.
    if (director.flag === 'countdown') {
      this.lights.classList.add('show');
      const lit2 = Math.ceil(5 - director.countdown);
      for (let i = 0; i < this.lightDots.length; i++) {
        this.lightDots[i].className = i < lit2 ? 'on' : '';
      }
    } else if (director.time - (5.5 - director.countdown) < 2 && director.flag === 'green' && director.time < 2.2) {
      for (const d of this.lightDots) d.className = 'go';
      this.lights.classList.add('show');
    } else {
      this.lights.classList.remove('show');
    }
  }

  setVisible(v: boolean): void {
    this.root.classList.toggle('hidden', !v);
  }
}
