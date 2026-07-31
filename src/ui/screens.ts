/**
 * Menus, lobby, leaderboards and results.
 *
 * One class owns every non-HUD screen. Screens are built as DOM on demand and
 * torn down on exit; the only persistent state is the settings object, which
 * round-trips through localStorage.
 */

import { clamp, formatLap } from '../core/math.ts';
import type { CameraMode, QualityName } from '../render/view.ts';
import type { Assists, CarSetup } from '../sim/vehicle.ts';
import { defaultSetup } from '../sim/vehicle.ts';
import { TRACK_SPECS, getTrack, trackSpec } from '../sim/tracks.ts';
import type { SessionKind } from '../sim/race.ts';
import { topLaps, type LapRecord } from '../net/leaderboard.ts';
import { RaceRoom, type RoomInfo, type RosterEntry } from '../net/room.ts';
import { onlineAvailable } from '../net/supabase.ts';

const STORAGE_KEY = 'apex-oval-settings-v1';

export interface AppSettings {
  driverName: string;
  carNumber: number;
  quality: QualityName;
  units: 'kph' | 'mph';
  volume: number;
  muted: boolean;
  camera: CameraMode;
  assists: Assists;
  cautions: boolean;
  aiLevel: number;
  fieldSize: number;
  trackId: string;
  setup: CarSetup;
}

export function defaultSettings(): AppSettings {
  return {
    driverName: 'Rookie',
    carNumber: 3,
    quality: 'high',
    units: 'kph',
    volume: 0.75,
    muted: false,
    camera: 'chase',
    assists: { abs: true, tractionControl: true, stability: true, autoGearbox: true },
    cautions: true,
    aiLevel: 0.7,
    fieldSize: 16,
    trackId: 'ironwood',
    setup: defaultSetup(3.6),
  };
}

export function loadSettings(): AppSettings {
  const base = defaultSettings();
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return base;
    const saved = JSON.parse(raw) as Partial<AppSettings>;
    return {
      ...base,
      ...saved,
      assists: { ...base.assists, ...(saved.assists ?? {}) },
      setup: { ...base.setup, ...(saved.setup ?? {}) },
    };
  } catch {
    return base;
  }
}

export function saveSettings(s: AppSettings): void {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(s));
  } catch {
    // Private browsing; settings just will not persist.
  }
}

export interface RaceRequest {
  session: SessionKind;
  trackId: string;
  laps: number;
  fieldSize: number;
  room: RaceRoom | null;
}

type ScreenName = 'main' | 'setup' | 'online' | 'lobby' | 'boards' | 'settings' | 'results' | 'pause';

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

function button(label: string, className = 'btn', onClick?: () => void): HTMLButtonElement {
  const b = el('button', className, label);
  if (onClick) b.addEventListener('click', onClick);
  return b;
}

/** Draw a track's shape into a small canvas for the selection cards. */
function drawTrackPreview(canvas: HTMLCanvasElement, trackId: string): void {
  const ctx = canvas.getContext('2d');
  if (!ctx) return;
  const track = getTrack(trackId);
  const w = (canvas.width = canvas.clientWidth * 2 || 400);
  const h = (canvas.height = 192);
  const b = track.bounds;
  const pad = 18;
  const scale = Math.min((w - pad * 2) / (b.maxX - b.minX), (h - pad * 2) / (b.maxZ - b.minZ));
  const ox = (w - (b.maxX - b.minX) * scale) / 2 - b.minX * scale;
  const oz = (h - (b.maxZ - b.minZ) * scale) / 2 - b.minZ * scale;

  ctx.clearRect(0, 0, w, h);
  ctx.beginPath();
  for (let i = 0; i <= track.n; i += 2) {
    const j = i % track.n;
    const x = track.cx[j] * scale + ox;
    const z = track.cz[j] * scale + oz;
    if (i === 0) ctx.moveTo(x, z);
    else ctx.lineTo(x, z);
  }
  ctx.closePath();
  ctx.strokeStyle = 'rgba(255,255,255,0.16)';
  ctx.lineWidth = Math.max(7, track.halfWidth * 2 * scale);
  ctx.lineJoin = 'round';
  ctx.stroke();
  ctx.strokeStyle = '#ffb703';
  ctx.lineWidth = 2;
  ctx.stroke();

  // Start/finish tick.
  const p = track.position(0, 0);
  ctx.beginPath();
  ctx.arc(p.x * scale + ox, p.z * scale + oz, 4, 0, Math.PI * 2);
  ctx.fillStyle = '#e63946';
  ctx.fill();
}

export class Menus {
  private root: HTMLElement;
  private current: HTMLElement | null = null;
  private screen: ScreenName = 'main';

  settings: AppSettings;
  room: RaceRoom | null = null;

  onStartRace: ((req: RaceRequest) => void) | null = null;
  onResume: (() => void) | null = null;
  onQuit: (() => void) | null = null;
  onSettingsChanged: (() => void) | null = null;

  constructor(root: HTMLElement, settings: AppSettings) {
    this.root = root;
    this.settings = settings;
  }

  get isOpen(): boolean {
    return this.current !== null;
  }

  get currentScreen(): ScreenName {
    return this.screen;
  }

  close(): void {
    this.current?.remove();
    this.current = null;
  }

  private mount(node: HTMLElement, name: ScreenName): void {
    this.close();
    this.screen = name;
    this.current = node;
    this.root.appendChild(node);
  }

  private persist(): void {
    saveSettings(this.settings);
    this.onSettingsChanged?.();
  }

  private header(title: string, back?: () => void): HTMLElement {
    const head = el('div', 'screen-head');
    const brand = el('div', 'brand');
    brand.append(el('b', undefined, 'Apex Oval'), el('span', undefined, 'Stock Car Series'));
    head.appendChild(brand);
    head.appendChild(el('div', 'screen-title', title));
    if (back) {
      const b = button('Back', 'btn ghost', back);
      b.style.marginLeft = '18px';
      head.appendChild(b);
    }
    return head;
  }

  // ------------------------------------------------------------------ main

  showMain(): void {
    const s = el('div', 'screen');
    s.appendChild(this.header('Main Menu'));
    const body = el('div', 'screen-body');

    const grid = el('div', 'menu-grid');
    const card = (kicker: string, title: string, desc: string, go: () => void) => {
      const c = el('div', 'card');
      c.appendChild(el('div', 'kicker', kicker));
      c.appendChild(el('h3', undefined, title));
      c.appendChild(el('p', undefined, desc));
      c.addEventListener('click', go);
      grid.appendChild(c);
    };

    card('Single player', 'Quick Race', 'Line up mid-pack against a full field of AI and race for the win.', () =>
      this.showSetup('race'),
    );
    card('Single player', 'Time Trial', 'Empty track, one car, and the clock. Set a lap worth submitting.', () =>
      this.showSetup('practice'),
    );
    card(
      'Multiplayer',
      'Race Online',
      onlineAvailable
        ? 'Create a room or join one with a four-letter code and race live.'
        : 'Unavailable — no backend configured for this build.',
      () => (onlineAvailable ? this.showOnline() : undefined),
    );
    card('Records', 'Leaderboards', 'Fastest laps at every circuit, from everyone who has played.', () =>
      this.showBoards(),
    );

    body.appendChild(grid);

    const help = el('div', 'section');
    help.appendChild(el('h4', 'section-title', 'Controls'));
    const keys = el('div', 'keys');
    const rows: [string, string][] = [
      ['Throttle', 'W / ↑ / RT'],
      ['Brake', 'S / ↓ / LT'],
      ['Steer', 'A D / ← →'],
      ['Shift up / down', 'E / Q'],
      ['Change camera', 'C'],
      ['Pit this time by', 'P'],
      ['Recover car', 'R'],
      ['Pause', 'Esc'],
    ];
    for (const [k, v] of rows) {
      const r = el('div');
      r.append(el('span', undefined, k), el('kbd', undefined, v));
      keys.appendChild(r);
    }
    help.appendChild(keys);
    body.appendChild(help);
    s.appendChild(body);

    const foot = el('div', 'screen-foot');
    foot.appendChild(
      el(
        'div',
        'hint',
        'Original circuits and liveries. Not affiliated with, or endorsed by, any real racing series.',
      ),
    );
    const settingsBtn = button('Settings', 'btn', () => this.showSettings());
    settingsBtn.classList.add('spacer');
    foot.appendChild(settingsBtn);
    s.appendChild(foot);

    this.mount(s, 'main');
  }

  // ----------------------------------------------------------------- setup

  showSetup(session: SessionKind): void {
    const s = el('div', 'screen');
    s.appendChild(this.header(session === 'race' ? 'Quick Race' : 'Time Trial', () => this.showMain()));
    const body = el('div', 'screen-body');

    // --- track selection --------------------------------------------------
    const trackSection = el('div', 'section');
    trackSection.appendChild(el('h4', 'section-title', 'Circuit'));
    const grid = el('div', 'menu-grid');
    const cards: HTMLElement[] = [];
    for (const spec of TRACK_SPECS) {
      const track = getTrack(spec.id);
      const c = el('div', 'card');
      if (spec.id === this.settings.trackId) c.classList.add('selected');
      const canvas = el('canvas');
      c.appendChild(canvas);
      c.appendChild(el('div', 'kicker', spec.subtitle));
      c.appendChild(el('h3', undefined, spec.name));
      const stats = el('div', 'stat-row');
      const stat = (k: string, v: string) => {
        const st = el('div', 'stat', k);
        st.appendChild(el('b', undefined, v));
        stats.appendChild(st);
      };
      stat('Length', `${(track.length / 1000).toFixed(2)} km`);
      stat('Banking', `${spec.bankDeg}°`);
      stat('Race', `${spec.raceLaps} laps`);
      c.appendChild(stats);
      c.addEventListener('click', () => {
        this.settings.trackId = spec.id;
        this.settings.setup.finalDrive = spec.finalDrive;
        this.persist();
        for (const other of cards) other.classList.remove('selected');
        c.classList.add('selected');
        lapsInput.value = String(spec.raceLaps);
      });
      cards.push(c);
      grid.appendChild(c);
      // Canvas needs to be in the document before it has a client width.
      requestAnimationFrame(() => drawTrackPreview(canvas, spec.id));
    }
    trackSection.appendChild(grid);
    body.appendChild(trackSection);

    // --- race options -----------------------------------------------------
    const optSection = el('div', 'section');
    optSection.appendChild(el('h4', 'section-title', session === 'race' ? 'Race' : 'Session'));
    const optGrid = el('div');
    optGrid.style.display = 'grid';
    optGrid.style.gridTemplateColumns = 'repeat(auto-fit, minmax(240px, 1fr))';
    optGrid.style.gap = '0 26px';

    const lapsField = el('div', 'field');
    lapsField.appendChild(el('label', undefined, 'Race distance (laps)'));
    const lapsInput = el('input');
    lapsInput.type = 'number';
    lapsInput.min = '1';
    lapsInput.max = '200';
    lapsInput.value = String(trackSpec(this.settings.trackId).raceLaps);
    lapsField.appendChild(lapsInput);
    if (session === 'race') optGrid.appendChild(lapsField);

    const slider = (
      label: string,
      min: number,
      max: number,
      step: number,
      value: number,
      format: (v: number) => string,
      onInput: (v: number) => void,
    ) => {
      const wrap = el('div', 'slider');
      wrap.appendChild(el('label', undefined, label));
      const input = el('input');
      input.type = 'range';
      input.min = String(min);
      input.max = String(max);
      input.step = String(step);
      input.value = String(value);
      const out = el('b', undefined, format(value));
      input.addEventListener('input', () => {
        const v = Number(input.value);
        out.textContent = format(v);
        onInput(v);
      });
      wrap.append(input, out);
      optGrid.appendChild(wrap);
    };

    if (session === 'race') {
      slider('Field size', 2, 32, 1, this.settings.fieldSize, (v) => `${v} cars`, (v) => {
        this.settings.fieldSize = v;
        this.persist();
      });
      slider('AI skill', 0, 1, 0.05, this.settings.aiLevel, (v) => `${Math.round(v * 100)}%`, (v) => {
        this.settings.aiLevel = v;
        this.persist();
      });
    }

    const cautionWrap = el('div', 'field');
    cautionWrap.appendChild(el('label', undefined, 'Cautions'));
    const cautionSeg = el('div', 'seg');
    const onBtn = button('On', this.settings.cautions ? 'on' : '');
    const offBtn = button('Off', this.settings.cautions ? '' : 'on');
    onBtn.addEventListener('click', () => {
      this.settings.cautions = true;
      onBtn.className = 'on';
      offBtn.className = '';
      this.persist();
    });
    offBtn.addEventListener('click', () => {
      this.settings.cautions = false;
      onBtn.className = '';
      offBtn.className = 'on';
      this.persist();
    });
    cautionSeg.append(onBtn, offBtn);
    cautionWrap.appendChild(cautionSeg);
    if (session === 'race') optGrid.appendChild(cautionWrap);

    optSection.appendChild(optGrid);
    body.appendChild(optSection);

    // --- garage -----------------------------------------------------------
    body.appendChild(this.garageSection());
    s.appendChild(body);

    const foot = el('div', 'screen-foot');
    foot.appendChild(el('div', 'hint', 'Setup changes take effect on the next session.'));
    const go = button(session === 'race' ? 'Start Race' : 'Go Out', 'btn primary spacer', () => {
      this.onStartRace?.({
        session,
        trackId: this.settings.trackId,
        laps: session === 'race' ? clamp(Number(lapsInput.value) || 20, 1, 200) : 999,
        fieldSize: session === 'race' ? this.settings.fieldSize : 1,
        room: null,
      });
    });
    foot.appendChild(go);
    s.appendChild(foot);

    this.mount(s, 'setup');
  }

  /** Chassis adjustments, shared by the setup screen and the pause menu. */
  private garageSection(): HTMLElement {
    const section = el('div', 'section');
    section.appendChild(el('h4', 'section-title', 'Garage'));
    const grid = el('div');
    grid.style.display = 'grid';
    grid.style.gridTemplateColumns = 'repeat(auto-fit, minmax(240px, 1fr))';
    grid.style.gap = '0 26px';

    const setup = this.settings.setup;
    const add = (
      label: string,
      key: keyof CarSetup,
      min: number,
      max: number,
      step: number,
      format: (v: number) => string,
    ) => {
      const wrap = el('div', 'slider');
      wrap.appendChild(el('label', undefined, label));
      const input = el('input');
      input.type = 'range';
      input.min = String(min);
      input.max = String(max);
      input.step = String(step);
      input.value = String(setup[key]);
      const out = el('b', undefined, format(setup[key]));
      input.addEventListener('input', () => {
        const v = Number(input.value);
        setup[key] = v;
        out.textContent = format(v);
        this.persist();
      });
      wrap.append(input, out);
      grid.appendChild(wrap);
    };

    const pct = (v: number) => `${v > 0 ? '+' : ''}${Math.round(v * 100)}`;
    add('Wedge — tightens the car', 'wedge', -1, 1, 0.05, pct);
    add('Track bar — frees the rear', 'trackBar', -1, 1, 0.05, pct);
    add('Splitter — aero balance', 'splitter', -1, 1, 0.05, pct);
    add('Tyre pressure', 'pressure', -1, 1, 0.05, pct);
    add('Brake bias (front)', 'brakeBias', 0.4, 0.72, 0.01, (v) => `${Math.round(v * 100)}%`);
    add('Final drive', 'finalDrive', 2.8, 5.2, 0.1, (v) => v.toFixed(1));

    section.appendChild(grid);
    section.appendChild(
      el(
        'div',
        'hint',
        'Wedge adds cross weight and pushes the nose; the track bar shifts the rear roll centre and frees it up. These feed straight into the load-transfer model — they are not cosmetic.',
      ),
    );
    return section;
  }

  // ---------------------------------------------------------------- online

  showOnline(): void {
    const s = el('div', 'screen');
    s.appendChild(this.header('Race Online', () => this.showMain()));
    const body = el('div', 'screen-body');

    const grid = el('div', 'lobby-grid');

    // Host.
    const hostCard = el('div', 'section');
    hostCard.appendChild(el('h4', 'section-title', 'Host a room'));
    const trackField = el('div', 'field');
    trackField.appendChild(el('label', undefined, 'Circuit'));
    const trackSel = el('select');
    for (const spec of TRACK_SPECS) {
      const opt = el('option', undefined, spec.name);
      opt.value = spec.id;
      if (spec.id === this.settings.trackId) opt.selected = true;
      trackSel.appendChild(opt);
    }
    trackField.appendChild(trackSel);
    hostCard.appendChild(trackField);

    const lapField = el('div', 'field');
    lapField.appendChild(el('label', undefined, 'Laps'));
    const lapInput = el('input');
    lapInput.type = 'number';
    lapInput.value = '15';
    lapInput.min = '1';
    lapInput.max = '200';
    lapField.appendChild(lapInput);
    hostCard.appendChild(lapField);

    const hostBtn = button('Create Room', 'btn primary', async () => {
      hostBtn.disabled = true;
      hostBtn.textContent = 'Creating…';
      const room = await RaceRoom.host(
        trackSel.value,
        clamp(Number(lapInput.value) || 15, 1, 200),
        this.settings.driverName,
        this.settings.carNumber,
      );
      if (!room) {
        hostBtn.disabled = false;
        hostBtn.textContent = 'Create Room';
        status.textContent = 'Could not create the room. Check your connection.';
        return;
      }
      this.room = room;
      this.settings.trackId = trackSel.value;
      this.persist();
      this.showLobby();
    });
    hostCard.appendChild(hostBtn);
    grid.appendChild(hostCard);

    // Join.
    const joinCard = el('div', 'section');
    joinCard.appendChild(el('h4', 'section-title', 'Join with a code'));
    const codeField = el('div', 'field');
    codeField.appendChild(el('label', undefined, 'Room code'));
    const codeInput = el('input');
    codeInput.maxLength = 4;
    codeInput.placeholder = 'ABCD';
    codeInput.style.textTransform = 'uppercase';
    codeInput.style.letterSpacing = '0.4em';
    codeInput.style.fontSize = '22px';
    codeField.appendChild(codeInput);
    joinCard.appendChild(codeField);

    const joinBtn = button('Join Room', 'btn', async () => {
      joinBtn.disabled = true;
      joinBtn.textContent = 'Joining…';
      const room = await RaceRoom.join(
        codeInput.value,
        this.settings.driverName,
        this.settings.carNumber,
      );
      joinBtn.disabled = false;
      joinBtn.textContent = 'Join Room';
      if (!room) {
        status.textContent = 'No room with that code is open.';
        return;
      }
      this.room = room;
      this.settings.trackId = room.trackId;
      this.showLobby();
    });
    joinCard.appendChild(joinBtn);

    const status = el('div', 'hint', 'Rooms are peer-relayed. Everyone simulates their own car.');
    joinCard.appendChild(status);

    const openTitle = el('h4', 'section-title', 'Open rooms');
    openTitle.style.marginTop = '22px';
    joinCard.appendChild(openTitle);
    const roomList = el('div');
    roomList.appendChild(el('div', 'empty', 'Looking for rooms…'));
    joinCard.appendChild(roomList);
    grid.appendChild(joinCard);

    void (async () => {
      await RaceRoom.reapStale();
      const rooms: RoomInfo[] = await RaceRoom.list();
      roomList.innerHTML = '';
      if (rooms.length === 0) {
        roomList.appendChild(el('div', 'empty', 'No open rooms. Create one.'));
        return;
      }
      for (const r of rooms) {
        const row = el('div', 'srow');
        row.style.cursor = 'pointer';
        row.style.padding = '8px 6px';
        row.innerHTML = `<span class="p">${r.code}</span><span class="n" style="background:#ffb703">${r.players}</span><span class="d">${trackSpec(r.trackId).name}</span><span class="g">${r.laps}L</span>`;
        row.addEventListener('click', () => {
          codeInput.value = r.code;
        });
        roomList.appendChild(row);
      }
    })();

    body.appendChild(grid);
    s.appendChild(body);
    this.mount(s, 'online');
  }

  showLobby(): void {
    const room = this.room;
    if (!room) {
      this.showOnline();
      return;
    }
    const s = el('div', 'screen');
    s.appendChild(
      this.header('Lobby', () => {
        void room.leave();
        this.room = null;
        this.showOnline();
      }),
    );
    const body = el('div', 'screen-body');

    const grid = el('div', 'lobby-grid');

    const left = el('div', 'section');
    left.appendChild(el('h4', 'section-title', 'Room code — share this'));
    left.appendChild(el('div', 'roomcode', room.code));
    const spec = trackSpec(room.trackId);
    const info = el('div', 'stat-row');
    const stat = (k: string, v: string) => {
      const st = el('div', 'stat', k);
      st.appendChild(el('b', undefined, v));
      info.appendChild(st);
    };
    stat('Circuit', spec.name);
    stat('Laps', String(room.laps));
    stat('Role', room.isHost ? 'Host' : 'Guest');
    left.appendChild(info);
    left.appendChild(
      el(
        'div',
        'hint',
        'Empty grid slots are filled with AI, so a two-driver room is still a race. Your own car is always simulated locally — contact with other players is advisory.',
      ),
    );
    grid.appendChild(left);

    const right = el('div', 'section');
    right.appendChild(el('h4', 'section-title', 'Drivers'));
    const roster = el('div', 'roster');
    right.appendChild(roster);
    grid.appendChild(right);

    body.appendChild(grid);
    s.appendChild(body);

    const foot = el('div', 'screen-foot');
    let ready = false;
    const readyBtn = button('Ready Up', 'btn', () => {
      ready = !ready;
      readyBtn.textContent = ready ? 'Not Ready' : 'Ready Up';
      readyBtn.className = ready ? 'btn' : 'btn ghost';
      room.setReady(ready, this.settings.driverName, this.settings.carNumber);
    });
    readyBtn.className = 'btn ghost';
    foot.appendChild(readyBtn);

    const startBtn = button('Start Race', 'btn primary spacer', () => room.startRace());
    startBtn.disabled = !room.isHost;
    if (!room.isHost) startBtn.textContent = 'Waiting for host';
    foot.appendChild(startBtn);
    s.appendChild(foot);

    const renderRoster = (entries: RosterEntry[]) => {
      roster.innerHTML = '';
      if (entries.length === 0) {
        roster.appendChild(el('div', 'empty', 'Waiting for drivers…'));
        return;
      }
      for (const e of entries) {
        const row = el('div', 'srow');
        row.style.padding = '7px 6px';
        row.innerHTML = `<span class="p">${e.host ? '★' : ''}</span><span class="n" style="background:#4aa8ff">${e.number}</span><span class="d">${e.name}</span><span class="g">${e.ready ? '<span class="pill on">Ready</span>' : '<span class="pill">Waiting</span>'}</span>`;
        roster.appendChild(row);
      }
    };
    renderRoster(room.roster);
    room.onRosterChange = () => renderRoster(room.roster);
    room.onStart = () => {
      this.onStartRace?.({
        session: 'race',
        trackId: room.trackId,
        laps: room.laps,
        fieldSize: Math.max(this.settings.fieldSize, room.roster.length),
        room,
      });
    };

    this.mount(s, 'lobby');
  }

  // ------------------------------------------------------------ leaderboard

  showBoards(): void {
    const s = el('div', 'screen');
    s.appendChild(this.header('Leaderboards', () => this.showMain()));
    const body = el('div', 'screen-body');

    const tabs = el('div', 'seg');
    const table = el('div');
    table.appendChild(el('div', 'empty', 'Loading…'));

    const load = async (trackId: string) => {
      table.innerHTML = '';
      table.appendChild(el('div', 'empty', 'Loading…'));
      const rows: LapRecord[] = await topLaps(trackId, 25);
      table.innerHTML = '';
      if (rows.length === 0) {
        table.appendChild(el('div', 'empty', 'No laps recorded yet. Be the first.'));
        return;
      }
      const t = el('table', 'data');
      t.innerHTML =
        '<thead><tr><th class="num">#</th><th>Driver</th><th class="num">Car</th><th class="num">Lap</th><th>Aids</th></tr></thead>';
      const tb = el('tbody');
      rows.forEach((r, i) => {
        const tr = el('tr');
        if (r.driver === this.settings.driverName) tr.className = 'me';
        tr.innerHTML = `<td class="num">${i + 1}</td><td>${r.driver.replace(/[<>&]/g, '')}</td><td class="num">${r.carNumber ?? '-'}</td><td class="num">${formatLap(r.lapMs / 1000)}</td><td>${r.assists ? '<span class="pill warn">Assists</span>' : '<span class="pill on">Clean</span>'}</td>`;
        tb.appendChild(tr);
      });
      t.appendChild(tb);
      table.appendChild(t);
    };

    for (const spec of TRACK_SPECS) {
      const b = button(spec.name.split(' ')[0], spec.id === this.settings.trackId ? 'on' : '');
      b.addEventListener('click', () => {
        for (const child of Array.from(tabs.children)) child.className = '';
        b.className = 'on';
        void load(spec.id);
      });
      tabs.appendChild(b);
    }
    body.append(tabs, el('div', undefined, ''), table);
    void load(this.settings.trackId);

    s.appendChild(body);
    this.mount(s, 'boards');
  }

  // -------------------------------------------------------------- settings

  showSettings(): void {
    const s = el('div', 'screen');
    s.appendChild(this.header('Settings', () => this.showMain()));
    const body = el('div', 'screen-body');

    const grid = el('div');
    grid.style.display = 'grid';
    grid.style.gridTemplateColumns = 'repeat(auto-fit, minmax(260px, 1fr))';
    grid.style.gap = '0 30px';

    const nameField = el('div', 'field');
    nameField.appendChild(el('label', undefined, 'Driver name'));
    const nameInput = el('input');
    nameInput.value = this.settings.driverName;
    nameInput.maxLength = 20;
    nameInput.addEventListener('input', () => {
      this.settings.driverName = nameInput.value.slice(0, 20);
      this.persist();
    });
    nameField.appendChild(nameInput);
    grid.appendChild(nameField);

    const numField = el('div', 'field');
    numField.appendChild(el('label', undefined, 'Car number'));
    const numInput = el('input');
    numInput.type = 'number';
    numInput.min = '0';
    numInput.max = '99';
    numInput.value = String(this.settings.carNumber);
    numInput.addEventListener('input', () => {
      this.settings.carNumber = clamp(Number(numInput.value) || 0, 0, 99);
      this.persist();
    });
    numField.appendChild(numInput);
    grid.appendChild(numField);

    const segField = (
      label: string,
      options: [string, string][],
      selected: string,
      onPick: (v: string) => void,
    ) => {
      const wrap = el('div', 'field');
      wrap.appendChild(el('label', undefined, label));
      const seg = el('div', 'seg');
      for (const [value, text] of options) {
        const b = button(text, value === selected ? 'on' : '');
        b.addEventListener('click', () => {
          for (const child of Array.from(seg.children)) child.className = '';
          b.className = 'on';
          onPick(value);
          this.persist();
        });
        seg.appendChild(b);
      }
      wrap.appendChild(seg);
      grid.appendChild(wrap);
    };

    segField(
      'Graphics quality',
      [
        ['low', 'Low'],
        ['medium', 'Med'],
        ['high', 'High'],
        ['ultra', 'Ultra'],
      ],
      this.settings.quality,
      (v) => {
        this.settings.quality = v as QualityName;
      },
    );

    segField(
      'Units',
      [
        ['kph', 'km/h'],
        ['mph', 'mph'],
      ],
      this.settings.units,
      (v) => {
        this.settings.units = v as 'kph' | 'mph';
      },
    );

    segField(
      'Default camera',
      [
        ['chase', 'Chase'],
        ['bumper', 'Bumper'],
        ['cockpit', 'Cockpit'],
        ['tv', 'TV'],
      ],
      this.settings.camera,
      (v) => {
        this.settings.camera = v as CameraMode;
      },
    );

    const volWrap = el('div', 'slider');
    volWrap.appendChild(el('label', undefined, 'Volume'));
    const volInput = el('input');
    volInput.type = 'range';
    volInput.min = '0';
    volInput.max = '1';
    volInput.step = '0.05';
    volInput.value = String(this.settings.volume);
    const volOut = el('b', undefined, `${Math.round(this.settings.volume * 100)}%`);
    volInput.addEventListener('input', () => {
      this.settings.volume = Number(volInput.value);
      volOut.textContent = `${Math.round(this.settings.volume * 100)}%`;
      this.persist();
    });
    volWrap.append(volInput, volOut);
    grid.appendChild(volWrap);

    body.appendChild(grid);

    const assistSection = el('div', 'section');
    assistSection.appendChild(el('h4', 'section-title', 'Driving aids'));
    const assistGrid = el('div');
    assistGrid.style.display = 'grid';
    assistGrid.style.gridTemplateColumns = 'repeat(auto-fit, minmax(230px, 1fr))';
    assistGrid.style.gap = '0 26px';
    const aids: [keyof Assists, string, string][] = [
      ['abs', 'ABS', 'Stops the fronts locking under braking'],
      ['tractionControl', 'Traction control', 'Trims throttle when the rears spin'],
      ['stability', 'Stability help', 'Adds a little corrective steering'],
      ['autoGearbox', 'Automatic gearbox', 'Shifts for you'],
    ];
    for (const [key, label, desc] of aids) {
      const wrap = el('div', 'field');
      wrap.appendChild(el('label', undefined, label));
      const seg = el('div', 'seg');
      const on = button('On', this.settings.assists[key] ? 'on' : '');
      const off = button('Off', this.settings.assists[key] ? '' : 'on');
      on.addEventListener('click', () => {
        this.settings.assists[key] = true;
        on.className = 'on';
        off.className = '';
        this.persist();
      });
      off.addEventListener('click', () => {
        this.settings.assists[key] = false;
        on.className = '';
        off.className = 'on';
        this.persist();
      });
      seg.append(on, off);
      wrap.appendChild(seg);
      wrap.appendChild(el('div', 'hint', desc));
      assistGrid.appendChild(wrap);
    }
    assistSection.appendChild(assistGrid);
    assistSection.appendChild(
      el('div', 'hint', 'Laps set with any aid enabled are flagged on the leaderboards.'),
    );
    body.appendChild(assistSection);

    s.appendChild(body);
    this.mount(s, 'settings');
  }

  // ---------------------------------------------------------------- pause

  showPause(onRestart: () => void): void {
    const overlay = el('div', 'overlay');
    const panel = el('div', 'panel');
    panel.appendChild(el('h2', undefined, 'Paused'));
    panel.appendChild(el('div', 'sub', 'The simulation is stopped'));

    const keys = el('div', 'keys');
    const rows: [string, string][] = [
      ['Throttle / brake', 'W S'],
      ['Steer', 'A D'],
      ['Shift', 'E Q'],
      ['Camera', 'C'],
      ['Pit this time by', 'P'],
      ['Recover car', 'R'],
    ];
    for (const [k, v] of rows) {
      const r = el('div');
      r.append(el('span', undefined, k), el('kbd', undefined, v));
      keys.appendChild(r);
    }
    panel.appendChild(keys);
    panel.appendChild(this.garageSection());

    const actions = el('div', 'actions');
    actions.appendChild(button('Resume', 'btn primary', () => this.onResume?.()));
    actions.appendChild(button('Restart Session', 'btn', onRestart));
    actions.appendChild(button('Quit to Menu', 'btn ghost', () => this.onQuit?.()));
    panel.appendChild(actions);

    overlay.appendChild(panel);
    this.mount(overlay, 'pause');
  }

  // -------------------------------------------------------------- results

  showResults(
    title: string,
    subtitle: string,
    rows: { position: number; name: string; number: number; laps: number; best: number; gap: string }[],
    bestLapNote: string,
    onRestart: () => void,
  ): void {
    const overlay = el('div', 'overlay');
    const panel = el('div', 'panel');
    panel.appendChild(el('h2', undefined, title));
    panel.appendChild(el('div', 'sub', subtitle));

    const t = el('table', 'data');
    t.innerHTML =
      '<thead><tr><th class="num">Pos</th><th>Driver</th><th class="num">No.</th><th class="num">Laps</th><th class="num">Best</th><th class="num">Gap</th></tr></thead>';
    const tb = el('tbody');
    for (const r of rows) {
      const tr = el('tr');
      if (r.name === this.settings.driverName) tr.className = 'me';
      tr.innerHTML = `<td class="num">${r.position}</td><td>${r.name}</td><td class="num">${r.number}</td><td class="num">${r.laps}</td><td class="num">${formatLap(r.best)}</td><td class="num">${r.gap}</td>`;
      tb.appendChild(tr);
    }
    t.appendChild(tb);
    panel.appendChild(t);

    if (bestLapNote) panel.appendChild(el('div', 'hint', bestLapNote));

    const actions = el('div', 'actions');
    actions.appendChild(button('Race Again', 'btn primary', onRestart));
    actions.appendChild(button('Back to Menu', 'btn ghost', () => this.onQuit?.()));
    panel.appendChild(actions);

    overlay.appendChild(panel);
    this.mount(overlay, 'results');
  }
}
