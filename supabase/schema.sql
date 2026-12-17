-- ============================================================================
-- Smart Home (tado°) - Esquema Supabase + RLS (compatible con Data API 2026)
-- ============================================================================
-- Cómo usar:
-- 1. Ejecuta este script completo en el SQL Editor de tu proyecto Supabase.
-- 2. En Authentication -> Sign In / Providers:
--      - Desactiva "Allow new users to sign up" (registro público).
--      - Desactiva "Allow anonymous sign-ins".
-- 3. En Authentication -> Users -> "Add user", crea tu usuario (email + password)
--    y copia su UUID.
-- 4. Ejecuta la consulta final comentada para añadir tu UUID a public.home_members.
-- ============================================================================

-- 1. Miembros autorizados del hogar (control de acceso explícito, no solo "authenticated")
create table if not exists public.home_members (
  user_id uuid primary key references auth.users (id) on delete cascade,
  role text not null default 'owner' check (role in ('owner', 'viewer')),
  created_at timestamptz not null default now()
);

comment on table public.home_members is
  'Lista blanca de usuarios de Supabase Auth autorizados a consultar los datos del hogar.';

-- 2. Zonas / circuitos detectados en tado°
create table if not exists public.tado_zones (
  home_id bigint not null,
  zone_id text not null,
  name text not null,
  zone_type text not null default 'HEATING',
  generation text not null default 'unknown' check (generation in ('v3', 'x', 'unknown')),
  is_active boolean not null default true,
  updated_at timestamptz not null default now(),
  primary key (home_id, zone_id)
);

-- 3. Resumen diario de demanda de calor y clima por zona
create table if not exists public.tado_daily_reports (
  home_id bigint not null,
  zone_id text not null,
  report_date date not null,
  heating_seconds integer not null default 0 check (heating_seconds >= 0 and heating_seconds <= 86400),
  low_seconds integer not null default 0 check (low_seconds >= 0 and low_seconds <= 86400),
  medium_seconds integer not null default 0 check (medium_seconds >= 0 and medium_seconds <= 86400),
  high_seconds integer not null default 0 check (high_seconds >= 0 and high_seconds <= 86400),
  avg_inside_temp numeric(5, 2),
  min_inside_temp numeric(5, 2),
  max_inside_temp numeric(5, 2),
  avg_humidity numeric(5, 2),
  avg_outside_temp numeric(5, 2),
  intervals jsonb not null default '[]'::jsonb,
  synced_at timestamptz not null default now(),
  primary key (home_id, zone_id, report_date),
  foreign key (home_id, zone_id)
    references public.tado_zones (home_id, zone_id)
    on delete cascade
);

create index if not exists tado_daily_reports_date_idx
  on public.tado_daily_reports (report_date desc);

-- 4. Registro de ejecuciones de sincronización (sin credenciales ni tokens)
create table if not exists public.tado_sync_logs (
  id bigint generated always as identity primary key,
  started_at timestamptz not null default now(),
  finished_at timestamptz,
  status text not null check (status in ('running', 'ok', 'partial', 'error')),
  days_synced integer not null default 0,
  requests_used integer not null default 0,
  ratelimit_remaining integer,
  generation text,
  message text
);

create index if not exists tado_sync_logs_started_idx
  on public.tado_sync_logs (started_at desc);

-- 5. Estado interno de sincronización (almacena refresh_token rotado de tado°)
-- IMPORTANTE: Esta tabla NO tiene políticas ni permisos para anon ni authenticated.
-- Solo es accesible con la clave secreta (sb_secret_... / service_role) desde GitHub Actions.
create table if not exists public.tado_sync_state (
  key text primary key,
  refresh_token text not null,
  home_id bigint,
  generation text,
  updated_at timestamptz not null default now()
);

-- ============================================================================
-- Row Level Security (RLS)
-- ============================================================================
alter table public.home_members enable row level security;
alter table public.tado_zones enable row level security;
alter table public.tado_daily_reports enable row level security;
alter table public.tado_sync_logs enable row level security;
alter table public.tado_sync_state enable row level security;

-- Limpieza idempotente de políticas previas
drop policy if exists "home_members_select_own" on public.home_members;
drop policy if exists "tado_zones_select_member" on public.tado_zones;
drop policy if exists "tado_daily_reports_select_member" on public.tado_daily_reports;
drop policy if exists "tado_sync_logs_select_member" on public.tado_sync_logs;

-- Cada usuario solo puede ver su propia fila en home_members
create policy "home_members_select_own"
  on public.home_members
  for select
  to authenticated
  using ((select auth.uid()) = user_id);

-- Solo los miembros listados en home_members pueden leer zonas, informes y logs
create policy "tado_zones_select_member"
  on public.tado_zones
  for select
  to authenticated
  using (
    exists (
      select 1
      from public.home_members hm
      where hm.user_id = (select auth.uid())
    )
  );

create policy "tado_daily_reports_select_member"
  on public.tado_daily_reports
  for select
  to authenticated
  using (
    exists (
      select 1
      from public.home_members hm
      where hm.user_id = (select auth.uid())
    )
  );

create policy "tado_sync_logs_select_member"
  on public.tado_sync_logs
  for select
  to authenticated
  using (
    exists (
      select 1
      from public.home_members hm
      where hm.user_id = (select auth.uid())
    )
  );

-- Nota: No se crean políticas INSERT/UPDATE/DELETE para authenticated ni ninguna para anon.
-- Las escrituras las realiza exclusivamente el script de sincronización con service_role / sb_secret_.

-- ============================================================================
-- Permisos explícitos (principio de mínimo privilegio + Data API Supabase 2026)
-- ============================================================================
revoke all on public.home_members from public, anon, authenticated;
revoke all on public.tado_zones from public, anon, authenticated;
revoke all on public.tado_daily_reports from public, anon, authenticated;
revoke all on public.tado_sync_logs from public, anon, authenticated;
revoke all on public.tado_sync_state from public, anon, authenticated;

grant usage on schema public to authenticated, service_role;

grant select on public.home_members to authenticated;
grant select on public.tado_zones to authenticated;
grant select on public.tado_daily_reports to authenticated;
grant select on public.tado_sync_logs to authenticated;

grant select, insert, update, delete on public.home_members to service_role;
grant select, insert, update, delete on public.tado_zones to service_role;
grant select, insert, update, delete on public.tado_daily_reports to service_role;
grant select, insert, update, delete on public.tado_sync_logs to service_role;
grant select, insert, update, delete on public.tado_sync_state to service_role;
grant usage, select on sequence public.tado_sync_logs_id_seq to service_role;

-- ============================================================================
-- PASO FINAL (manual): añade tu UUID de Authentication -> Users
-- ============================================================================
-- insert into public.home_members (user_id, role)
-- values ('PEGA-AQUI-TU-UUID-DE-USUARIO', 'owner')
-- on conflict (user_id) do nothing;
