begin;

create table if not exists public.rune_supply_daily (
  day date primary key,
  anchor_height bigint not null check (anchor_height > 0),
  anchor_block_time timestamptz,
  rune_price_usd double precision,
  total_supply_rune double precision not null,
  reserve_rune double precision not null,
  bonded_rune double precision not null,
  pooled_rune double precision not null,
  treasury_rune double precision not null,
  cex_rune double precision not null,
  other_wallets_rune double precision not null,
  cex_by_exchange jsonb not null default '{}'::jsonb,
  system_income_burned_rune double precision,
  complete boolean not null default false,
  warnings jsonb not null default '[]'::jsonb,
  source text not null default 'thornode-same-height',
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create index if not exists rune_supply_daily_day_desc_idx
  on public.rune_supply_daily (day desc);

commit;
