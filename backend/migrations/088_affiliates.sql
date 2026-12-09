begin;

-- Per-UTC-day, per-route affiliate swap volume & TC liquidity fees generated.
-- route_key holds Midgard's canonical lowercased affiliate string ('' for
-- unaffiliated swaps, 'sto' for single affiliate, '-_/t1' for composite routes).
create table if not exists public.affiliates_daily_routes (
  day date not null,
  route_key text not null,
  swap_count integer not null default 0 check (swap_count >= 0),
  volume_usd_e2 numeric(78, 0) check (volume_usd_e2 is null or volume_usd_e2 >= 0),
  tc_fees_rune_e8 numeric(78, 0) check (tc_fees_rune_e8 is null or tc_fees_rune_e8 >= 0),
  rune_price_usd numeric check (rune_price_usd is null or rune_price_usd > 0),
  partial boolean not null default false,
  completed_at timestamptz,
  source text not null default 'liquify-midgard-affiliate',
  observed_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  primary key (day, route_key)
);

create index if not exists affiliates_daily_routes_route_day_idx
  on public.affiliates_daily_routes (route_key, day desc);

create index if not exists affiliates_daily_routes_day_idx
  on public.affiliates_daily_routes (day desc);

-- Per-UTC-day, per-thorname affiliate fees earned (from Midgard /history/affiliate).
create table if not exists public.affiliates_daily_fees (
  day date not null,
  thorname text not null,
  fee_count integer not null default 0 check (fee_count >= 0),
  affiliate_fees_rune_e8 numeric(78, 0) check (affiliate_fees_rune_e8 is null or affiliate_fees_rune_e8 >= 0),
  affiliate_fees_usd_e2 numeric(78, 0) check (affiliate_fees_usd_e2 is null or affiliate_fees_usd_e2 >= 0),
  partial boolean not null default false,
  completed_at timestamptz,
  source text not null default 'liquify-midgard-affiliate',
  observed_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  primary key (day, thorname)
);

create index if not exists affiliates_daily_fees_thorname_day_idx
  on public.affiliates_daily_fees (thorname, day desc);

-- Per-UTC-day network swap totals and historical RUNE/USD price (from Midgard
-- /history/swaps) used to value historical tc_fees_rune_e8 and compute market share.
create table if not exists public.affiliates_daily_network (
  day date primary key,
  total_volume_usd_e2 numeric(78, 0) check (total_volume_usd_e2 is null or total_volume_usd_e2 >= 0),
  total_fees_rune_e8 numeric(78, 0) check (total_fees_rune_e8 is null or total_fees_rune_e8 >= 0),
  total_swaps integer not null default 0 check (total_swaps >= 0),
  rune_price_usd numeric check (rune_price_usd is null or rune_price_usd > 0),
  partial boolean not null default false,
  completed_at timestamptz,
  observed_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create table if not exists public.affiliates_sync_state (
  state_key text primary key,
  first_day date,
  last_day date,
  last_completed_day date,
  last_error text not null default '',
  stats_json jsonb not null default '{}'::jsonb,
  updated_at timestamptz not null default now()
);

comment on table public.affiliates_daily_routes is
  'Per-UTC-day THORChain affiliate route volume (USD cents) and TC liquidity fees generated (RUNE 1e8), keyed by exact Midgard affiliate route string.';

comment on table public.affiliates_daily_fees is
  'Per-UTC-day THORChain affiliate fee revenue by individual THORName (RUNE 1e8 and swap-time USD cents).';

commit;
