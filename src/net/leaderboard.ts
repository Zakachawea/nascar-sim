/**
 * Lap record leaderboards.
 *
 * Submission is deliberately permissive at the policy level and strict at the
 * constraint level: anyone may insert, but the row has to be a plausible lap.
 * There is no anti-cheat beyond that, and pretending otherwise would be worse
 * than saying so — laps set with driving assists are flagged as such and shown
 * separately from clean ones.
 */

import { db } from './supabase.ts';

export interface LapRecord {
  driver: string;
  lapMs: number;
  carNumber: number | null;
  assists: boolean;
  createdAt: string;
}

export async function submitLap(
  trackId: string,
  driver: string,
  lapSeconds: number,
  carNumber: number,
  assists: boolean,
): Promise<boolean> {
  const client = db();
  if (!client) return false;
  const lapMs = Math.round(lapSeconds * 1000);
  // Mirrors the CHECK constraint, so an impossible time never leaves the client.
  if (!Number.isFinite(lapMs) || lapMs < 8000 || lapMs > 600000) return false;
  const name = driver.trim().slice(0, 20) || 'Anonymous';
  const { error } = await client.from('lap_records').insert({
    track_id: trackId,
    driver: name,
    lap_ms: lapMs,
    car_number: carNumber,
    assists,
  });
  return !error;
}

export async function topLaps(trackId: string, limit = 20): Promise<LapRecord[]> {
  const client = db();
  if (!client) return [];
  const { data, error } = await client
    .from('lap_records')
    .select('driver, lap_ms, car_number, assists, created_at')
    .eq('track_id', trackId)
    .order('lap_ms', { ascending: true })
    .limit(limit);
  if (error || !data) return [];
  return data.map((r) => ({
    driver: r.driver as string,
    lapMs: r.lap_ms as number,
    carNumber: (r.car_number as number | null) ?? null,
    assists: Boolean(r.assists),
    createdAt: r.created_at as string,
  }));
}
