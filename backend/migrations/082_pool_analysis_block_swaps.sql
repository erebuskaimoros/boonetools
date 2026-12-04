begin;

-- Per-block finalized swap capture ledger for Pool Analysis intraday rollups.
-- One row per block proves contiguous gap-free coverage (including zero-swap
-- blocks) with exact RFC3339 nanosecond timestamps matching Midgard half-open
-- [from * 1e9, to * 1e9) window bounds.
create table if not exists public.pool_analysis_swap_blocks (
  height bigint primary key check (height > 0),
  block_time timestamptz not null,
  block_time_ns bigint not null check (block_time_ns > 0),
  swap_event_count integer not null default 0 check (swap_event_count >= 0),
  complete boolean not null,
  rune_price_usd_e8 numeric(78, 0) check (rune_price_usd_e8 is null or rune_price_usd_e8 > 0),
  rune_price_source text,
  source text not null,
  observed_at timestamptz not null default now()
);

create index if not exists pool_analysis_swap_blocks_time_ns_idx
  on public.pool_analysis_swap_blocks (block_time_ns, height);

create index if not exists pool_analysis_swap_blocks_time_idx
  on public.pool_analysis_swap_blocks (block_time, height);

-- Per-block, per-pool executed-leg swap totals. Written atomically with
-- pool_analysis_swap_blocks; only pools with >= 1 swap in the block have rows.
create table if not exists public.pool_analysis_swap_block_pools (
  height bigint not null references public.pool_analysis_swap_blocks(height) on delete cascade,
  block_time timestamptz not null,
  block_time_ns bigint not null check (block_time_ns > 0),
  asset text not null,
  volume_rune_e8 numeric(78, 0) not null check (volume_rune_e8 >= 0),
  fees_rune_e8 numeric(78, 0) not null check (fees_rune_e8 >= 0),
  volume_usd_e2 numeric(78, 0) check (volume_usd_e2 is null or volume_usd_e2 >= 0),
  swap_count integer not null check (swap_count > 0),
  primary key (height, asset)
);

create index if not exists pool_analysis_swap_block_pools_time_ns_asset_idx
  on public.pool_analysis_swap_block_pools (block_time_ns, asset);

-- Expand-only provenance on the existing intraday prefix ledger (rollback-safe).
alter table public.pool_analysis_intraday_snapshots
  add column if not exists source text not null default 'liquify-midgard-swaps';

commit;
