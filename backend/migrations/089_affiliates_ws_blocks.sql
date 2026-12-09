begin;

-- Per-block finalized capture ledger for Affiliates WS intraday overlay.
-- One row per block proves contiguous gap-free coverage from UTC midnight
-- through the live chain tip (including zero-swap blocks) with exact RFC3339
-- nanosecond timestamps.
create table if not exists public.affiliates_ws_blocks (
  height bigint primary key check (height > 0),
  block_time timestamptz not null,
  block_time_ns bigint not null check (block_time_ns > 0),
  swap_event_count integer not null default 0 check (swap_event_count >= 0),
  affiliate_fee_event_count integer not null default 0 check (affiliate_fee_event_count >= 0),
  complete boolean not null,
  rune_price_usd_e8 numeric(78, 0) check (rune_price_usd_e8 is null or rune_price_usd_e8 > 0),
  rune_price_source text,
  source text not null,
  observed_at timestamptz not null default now()
);

create index if not exists affiliates_ws_blocks_time_ns_idx
  on public.affiliates_ws_blocks (block_time_ns, height);

create index if not exists affiliates_ws_blocks_time_idx
  on public.affiliates_ws_blocks (block_time, height);

-- Per-block, per-(route_key, tx_id) aggregated swap totals.
-- Retaining tx_id for the rolling 48h window allows exact count(distinct tx_id)
-- across multi-block streaming swaps while deduplicating L1->RUNE->L1
-- double-swap volume and keeping TC liquidity fees additive.
-- fee_conversion_candidate flags single-leg swaps to RUNE whose memo matches
-- ThorNode's internal affiliateSwapToRune shape so cross-block fee conversions
-- are excluded when matched against affiliates_ws_block_fees.
create table if not exists public.affiliates_ws_block_swaps (
  height bigint not null references public.affiliates_ws_blocks(height) on delete cascade,
  block_time timestamptz not null,
  block_time_ns bigint not null check (block_time_ns > 0),
  route_key text not null,
  tx_id text not null,
  volume_rune_e8 numeric(78, 0) not null check (volume_rune_e8 >= 0),
  tc_fees_rune_e8 numeric(78, 0) not null check (tc_fees_rune_e8 >= 0),
  volume_usd_e2 numeric(78, 0) check (volume_usd_e2 is null or volume_usd_e2 >= 0),
  fee_conversion_candidate boolean not null default false,
  input_asset text not null default '',
  input_amount_e8 numeric(78, 0) not null default 0 check (input_amount_e8 >= 0),
  primary key (height, route_key, tx_id)
);

create index if not exists affiliates_ws_block_swaps_time_route_idx
  on public.affiliates_ws_block_swaps (block_time_ns, route_key);

-- Per-block EventAffiliateFee records.
-- Stores both the raw skimmed asset amount and RUNE/USD valuations computed at
-- observation time from same-block affiliateSwapToRune output or pool ratios.
create table if not exists public.affiliates_ws_block_fees (
  height bigint not null references public.affiliates_ws_blocks(height) on delete cascade,
  event_index integer not null check (event_index >= 0),
  block_time timestamptz not null,
  block_time_ns bigint not null check (block_time_ns > 0),
  thorname text not null,
  tx_id text not null default '',
  asset text not null,
  fee_amount_e8 numeric(78, 0) not null check (fee_amount_e8 >= 0),
  fee_rune_e8 numeric(78, 0) check (fee_rune_e8 is null or fee_rune_e8 >= 0),
  fee_usd_e2 numeric(78, 0) check (fee_usd_e2 is null or fee_usd_e2 >= 0),
  primary key (height, event_index)
);

create index if not exists affiliates_ws_block_fees_time_thorname_idx
  on public.affiliates_ws_block_fees (block_time_ns, thorname);

create index if not exists affiliates_ws_block_fees_tx_id_idx
  on public.affiliates_ws_block_fees (tx_id, height)
  where tx_id <> '';

commit;
