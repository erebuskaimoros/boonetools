begin;

-- Covering index for App Layer Base Fees read-model aggregations (weekly, daily,
-- routes, pools, excluded, and global stats), avoiding repeated full heap scans
-- over wide JSONB/key columns.
create index if not exists rujira_base_fee_events_agg_idx
  on public.rujira_base_fee_events (included, block_time)
  include (
    height,
    liquidity_fee_rune,
    liquidity_fee_usd,
    rune_price_usd,
    source,
    pool,
    classification,
    source_denom,
    source_contract,
    source_label,
    from_address,
    updated_at
  );

-- Narrow covering index for pre-v2 block status coverage joins so pre-v2 heights
-- never hash wide scan_json payloads.
create index if not exists rujira_base_fee_blocks_height_status_idx
  on public.rujira_base_fee_blocks (height)
  include (status);

commit;
