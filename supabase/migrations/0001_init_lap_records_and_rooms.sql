-- Apex Oval — persistence layer.
-- Two tables only: a lap-record leaderboard, and an ephemeral lobby list.
-- Live racing runs over Realtime broadcast and touches neither.

create table if not exists public.lap_records (
  id          uuid primary key default gen_random_uuid(),
  track_id    text        not null,
  driver      text        not null,
  lap_ms      integer     not null,
  car_number  smallint,
  assists     boolean     not null default false,
  created_at  timestamptz not null default now(),

  constraint lap_records_track_len  check (char_length(track_id) between 1 and 32),
  constraint lap_records_driver_len check (char_length(btrim(driver)) between 1 and 20),
  -- A lap under 8s or over 10min is not a lap anybody drove.
  constraint lap_records_sane_time  check (lap_ms between 8000 and 600000),
  constraint lap_records_car_range  check (car_number is null or car_number between 0 and 99)
);

create index if not exists lap_records_board_idx
  on public.lap_records (track_id, lap_ms asc);

create index if not exists lap_records_recent_idx
  on public.lap_records (created_at desc);

alter table public.lap_records enable row level security;

drop policy if exists lap_records_read on public.lap_records;
create policy lap_records_read
  on public.lap_records for select
  to anon, authenticated
  using (true);

-- Inserts are open, but the column constraints above do the gatekeeping.
drop policy if exists lap_records_submit on public.lap_records;
create policy lap_records_submit
  on public.lap_records for insert
  to anon, authenticated
  with check (true);


-- Lobby list. Hosts heartbeat `updated_at`; clients only display rooms seen in
-- the last minute. Anyone may reap a row that has gone stale, which keeps the
-- table self-cleaning without a scheduled job.
create table if not exists public.race_rooms (
  code        text primary key,
  track_id    text        not null,
  host_name   text        not null,
  players     smallint    not null default 1,
  laps        smallint    not null default 20,
  created_at  timestamptz not null default now(),
  updated_at  timestamptz not null default now(),

  constraint race_rooms_code_fmt  check (code ~ '^[A-Z0-9]{4}$'),
  constraint race_rooms_host_len  check (char_length(btrim(host_name)) between 1 and 20),
  constraint race_rooms_players   check (players between 0 and 40),
  constraint race_rooms_laps      check (laps between 1 and 200)
);

create index if not exists race_rooms_fresh_idx
  on public.race_rooms (updated_at desc);

alter table public.race_rooms enable row level security;

drop policy if exists race_rooms_read on public.race_rooms;
create policy race_rooms_read
  on public.race_rooms for select
  to anon, authenticated
  using (true);

drop policy if exists race_rooms_open on public.race_rooms;
create policy race_rooms_open
  on public.race_rooms for insert
  to anon, authenticated
  with check (true);

drop policy if exists race_rooms_heartbeat on public.race_rooms;
create policy race_rooms_heartbeat
  on public.race_rooms for update
  to anon, authenticated
  using (true)
  with check (true);

-- Only rows that have stopped heartbeating can be removed.
drop policy if exists race_rooms_reap on public.race_rooms;
create policy race_rooms_reap
  on public.race_rooms for delete
  to anon, authenticated
  using (updated_at < now() - interval '2 minutes');
