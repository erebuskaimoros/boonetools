begin;

-- Partial index enabling O(log N) per-tx_id affiliate route lookup for live
-- in-flight streaming swaps without scanning unaffiliated rows.
create index if not exists affiliates_ws_block_swaps_tx_id_idx
  on public.affiliates_ws_block_swaps (tx_id, height desc)
  where route_key <> '';

commit;
