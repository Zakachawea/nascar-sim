/**
 * Supabase client.
 *
 * The publishable key is meant to ship in client code — every table is guarded
 * by row-level security, and the column constraints in the migration do the
 * validation. Both values can still be overridden at build time so a fork can
 * point at its own project.
 */

import { createClient, type SupabaseClient } from '@supabase/supabase-js';

const URL = import.meta.env.VITE_SUPABASE_URL ?? 'https://rggyhwhsynyowsnwljlb.supabase.co';
const KEY =
  import.meta.env.VITE_SUPABASE_ANON_KEY ?? 'sb_publishable_fkKDouJ0vHpsW-DikAptiw_v43SPMCP';

let client: SupabaseClient | null = null;

export function db(): SupabaseClient | null {
  if (client) return client;
  if (!URL || !KEY) return null;
  try {
    client = createClient(URL, KEY, {
      auth: { persistSession: false, autoRefreshToken: false },
      realtime: { params: { eventsPerSecond: 30 } },
    });
    return client;
  } catch {
    return null;
  }
}

export const onlineAvailable = Boolean(URL && KEY);
