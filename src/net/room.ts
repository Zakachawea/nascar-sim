/**
 * Online racing over Supabase Realtime broadcast.
 *
 * Topology is a relay, not an authoritative server: every client simulates its
 * own car and broadcasts the result ~20 times a second, and peers render each
 * other with a small interpolation delay. That keeps your own car perfectly
 * crisp — the physics is never rewound or corrected under you — at the cost of
 * contact being advisory. You will see a bump; the other driver sees theirs.
 * For a browser game with no game server to pay for, that is the right trade.
 *
 * The lobby table is only for discovery. Once a race is running, nothing
 * touches the database.
 */

import type { RealtimeChannel } from '@supabase/supabase-js';
import { db } from './supabase.ts';

/** Wire format. Short keys because this goes out 20 times a second. */
export interface CarPacket {
  i: string;
  x: number;
  y: number;
  z: number;
  a: number;
  u: number;
  v: number;
  r: number;
  s: number;
  t: number;
  l: number;
  rp: number;
  d: number;
  w: number;
}

export interface RosterEntry {
  id: string;
  name: string;
  number: number;
  ready: boolean;
  host: boolean;
}

interface Snapshot {
  at: number;
  p: CarPacket;
}

export interface RoomInfo {
  code: string;
  trackId: string;
  hostName: string;
  players: number;
  laps: number;
}

/** Render remote cars this far in the past so there is always a packet to interpolate toward. */
const INTERP_DELAY_MS = 110;
const BROADCAST_HZ = 20;

function randomCode(): string {
  const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  let s = '';
  for (let i = 0; i < 4; i++) s += alphabet[Math.floor(Math.random() * alphabet.length)];
  return s;
}

export class RaceRoom {
  readonly code: string;
  readonly selfId: string;
  readonly isHost: boolean;
  trackId: string;
  laps: number;

  private channel: RealtimeChannel | null = null;
  private buffers = new Map<string, Snapshot[]>();
  private lastSend = 0;
  private heartbeat: ReturnType<typeof setInterval> | null = null;

  roster: RosterEntry[] = [];
  /** Set when the host starts the race; everyone drops the green together. */
  startAt = 0;
  connected = false;
  latencyMs = 0;

  onRosterChange: (() => void) | null = null;
  onStart: (() => void) | null = null;
  onError: ((message: string) => void) | null = null;

  private constructor(code: string, selfId: string, isHost: boolean, trackId: string, laps: number) {
    this.code = code;
    this.selfId = selfId;
    this.isHost = isHost;
    this.trackId = trackId;
    this.laps = laps;
  }

  static async host(
    trackId: string,
    laps: number,
    name: string,
    number: number,
  ): Promise<RaceRoom | null> {
    const client = db();
    if (!client) return null;
    const code = randomCode();
    const selfId = crypto.randomUUID();
    const room = new RaceRoom(code, selfId, true, trackId, laps);
    const { error } = await client
      .from('race_rooms')
      .insert({ code, track_id: trackId, host_name: name.slice(0, 20), players: 1, laps });
    if (error) {
      room.onError?.(error.message);
      return null;
    }
    await room.connect(name, number);
    // Keep the lobby row fresh; stale rows are reaped by any client.
    room.heartbeat = setInterval(() => {
      void client
        .from('race_rooms')
        .update({ updated_at: new Date().toISOString(), players: room.roster.length })
        .eq('code', code);
    }, 20000);
    return room;
  }

  static async join(
    code: string,
    name: string,
    number: number,
  ): Promise<RaceRoom | null> {
    const client = db();
    if (!client) return null;
    const clean = code.trim().toUpperCase();
    const { data } = await client
      .from('race_rooms')
      .select('code, track_id, laps')
      .eq('code', clean)
      .maybeSingle();
    if (!data) return null;
    const room = new RaceRoom(clean, crypto.randomUUID(), false, data.track_id as string, data.laps as number);
    await room.connect(name, number);
    return room;
  }

  /** Rooms seen heartbeating in the last couple of minutes. */
  static async list(): Promise<RoomInfo[]> {
    const client = db();
    if (!client) return [];
    const cutoff = new Date(Date.now() - 120000).toISOString();
    const { data } = await client
      .from('race_rooms')
      .select('code, track_id, host_name, players, laps')
      .gt('updated_at', cutoff)
      .order('updated_at', { ascending: false })
      .limit(12);
    if (!data) return [];
    return data.map((r) => ({
      code: r.code as string,
      trackId: r.track_id as string,
      hostName: r.host_name as string,
      players: r.players as number,
      laps: r.laps as number,
    }));
  }

  /** Delete lobby rows that have stopped heartbeating. The policy allows only these. */
  static async reapStale(): Promise<void> {
    const client = db();
    if (!client) return;
    const cutoff = new Date(Date.now() - 180000).toISOString();
    await client.from('race_rooms').delete().lt('updated_at', cutoff);
  }

  private async connect(name: string, number: number): Promise<void> {
    const client = db();
    if (!client) return;

    const channel = client.channel(`race:${this.code}`, {
      config: {
        broadcast: { self: false, ack: false },
        presence: { key: this.selfId },
      },
    });
    this.channel = channel;

    channel.on('presence', { event: 'sync' }, () => {
      const state = channel.presenceState<{
        name: string;
        number: number;
        ready: boolean;
        host: boolean;
      }>();
      const roster: RosterEntry[] = [];
      for (const [id, entries] of Object.entries(state)) {
        const e = entries[0];
        if (!e) continue;
        roster.push({
          id,
          name: e.name ?? 'Driver',
          number: e.number ?? 0,
          ready: Boolean(e.ready),
          host: Boolean(e.host),
        });
      }
      roster.sort((a, b) => (a.host ? -1 : b.host ? 1 : a.name.localeCompare(b.name)));
      this.roster = roster;
      this.onRosterChange?.();
    });

    channel.on('broadcast', { event: 'state' }, ({ payload }) => {
      const p = payload as CarPacket;
      if (!p || p.i === this.selfId) return;
      let buf = this.buffers.get(p.i);
      if (!buf) {
        buf = [];
        this.buffers.set(p.i, buf);
      }
      buf.push({ at: performance.now(), p });
      if (buf.length > 12) buf.shift();
    });

    channel.on('broadcast', { event: 'start' }, ({ payload }) => {
      const at = (payload as { at: number }).at;
      this.startAt = at;
      this.onStart?.();
    });

    await new Promise<void>((resolve) => {
      channel.subscribe((status) => {
        if (status === 'SUBSCRIBED') {
          this.connected = true;
          void channel.track({ name: name.slice(0, 20), number, ready: false, host: this.isHost });
          resolve();
        } else if (status === 'CHANNEL_ERROR' || status === 'TIMED_OUT') {
          this.connected = false;
          this.onError?.('Lost connection to the room');
          resolve();
        }
      });
    });
  }

  setReady(ready: boolean, name: string, number: number): void {
    void this.channel?.track({ name: name.slice(0, 20), number, ready, host: this.isHost });
  }

  /** Host only: tell everyone to go. */
  startRace(): void {
    if (!this.isHost) return;
    const at = Date.now() + 1500;
    this.startAt = at;
    void this.channel?.send({ type: 'broadcast', event: 'start', payload: { at } });
    this.onStart?.();
  }

  /** Rate-limited outbound state. */
  send(packet: CarPacket): void {
    if (!this.channel || !this.connected) return;
    const now = performance.now();
    if (now - this.lastSend < 1000 / BROADCAST_HZ) return;
    this.lastSend = now;
    void this.channel.send({ type: 'broadcast', event: 'state', payload: packet });
  }

  /** Ids we have heard from recently. */
  remoteIds(): string[] {
    const out: string[] = [];
    const now = performance.now();
    for (const [id, buf] of this.buffers) {
      const last = buf[buf.length - 1];
      if (last && now - last.at < 6000) out.push(id);
    }
    return out;
  }

  /**
   * Position of a remote car, interpolated between the two packets that
   * straddle the render time. Past the last packet it extrapolates from the
   * reported velocity for a short while, which hides an occasional dropped
   * frame without letting a disconnected car fly off into the infield.
   */
  sample(id: string, out: CarPacket): boolean {
    const buf = this.buffers.get(id);
    if (!buf || buf.length === 0) return false;
    const renderAt = performance.now() - INTERP_DELAY_MS;

    let a: Snapshot | null = null;
    let b: Snapshot | null = null;
    for (let i = buf.length - 1; i >= 0; i--) {
      if (buf[i].at <= renderAt) {
        a = buf[i];
        b = buf[i + 1] ?? null;
        break;
      }
    }

    if (a && b) {
      const span = b.at - a.at;
      const f = span > 1 ? (renderAt - a.at) / span : 0;
      Object.assign(out, a.p);
      out.x = a.p.x + (b.p.x - a.p.x) * f;
      out.y = a.p.y + (b.p.y - a.p.y) * f;
      out.z = a.p.z + (b.p.z - a.p.z) * f;
      // Angles need shortest-arc interpolation or the car spins on the wrap.
      let da = b.p.a - a.p.a;
      while (da > Math.PI) da -= Math.PI * 2;
      while (da < -Math.PI) da += Math.PI * 2;
      out.a = a.p.a + da * f;
      this.latencyMs = span;
      return true;
    }

    const last = buf[buf.length - 1];
    const dtSec = Math.min((renderAt - last.at) / 1000, 0.35);
    Object.assign(out, last.p);
    if (dtSec > 0) {
      const cy = Math.cos(last.p.a);
      const sy = Math.sin(last.p.a);
      out.x = last.p.x + (last.p.u * cy - last.p.v * sy) * dtSec;
      out.z = last.p.z + (last.p.u * sy + last.p.v * cy) * dtSec;
      out.a = last.p.a + last.p.r * dtSec;
    }
    return true;
  }

  async leave(): Promise<void> {
    if (this.heartbeat) clearInterval(this.heartbeat);
    this.heartbeat = null;
    this.connected = false;
    const ch = this.channel;
    this.channel = null;
    if (ch) await ch.unsubscribe();
    this.buffers.clear();
  }
}
