begin;

create index if not exists chain_block_headers_height_burn_idx
  on public.chain_block_headers (height)
  where system_income_burn_e8 is not null;

alter table public.system_income_pol_blocks
  add column if not exists income_burn_e8 numeric(78, 0)
    check (income_burn_e8 is null or income_burn_e8 >= 0);

create index if not exists system_income_pol_blocks_burn_time_idx
  on public.system_income_pol_blocks (block_time, height)
  where income_burn_e8 is not null;

alter table public.rujira_base_fee_sync_state
  add column if not exists ws_verified_height bigint not null default 0
    check (ws_verified_height >= 0);

comment on column public.system_income_pol_blocks.income_burn_e8 is
  'Exact per-block RUNE burned via rewards.income_burn (0 when observed with no burn, null when unobserved), in 1e8 base units.';

comment on column public.rujira_base_fee_sync_state.ws_verified_height is
  'Highest contiguous WebSocket-verified block height processed for Rujira base-fee events.';

commit;
