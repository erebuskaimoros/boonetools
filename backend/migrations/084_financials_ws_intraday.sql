begin;

-- F6B: Per-block and per-transaction executed RUNE notional for WS-native swap
-- volume USD pricing. Legacy rows retain NULL and continue falling back cleanly
-- to bounded Midgard txid verification.
alter table public.financials_swap_fee_blocks
  add column if not exists swapped_rune_e8 numeric(78, 0)
    check (swapped_rune_e8 is null or swapped_rune_e8 >= 0);

alter table public.financials_swap_candidates
  add column if not exists swapped_rune_e8 numeric(78, 0)
    check (swapped_rune_e8 is null or swapped_rune_e8 >= 0);

-- F7: Exact finalized EndBlock `rewards` event totals for zero-Midgard WS
-- intraday (5min) and recent hourly (hour) Financials earnings computation
-- (`earnings = all_rewards_e8 + THOR.TCY swap fees`).
alter table public.financials_reward_blocks
  add column if not exists bond_reward_e8 numeric(78, 0)
    check (bond_reward_e8 is null or bond_reward_e8 >= 0),
  add column if not exists all_rewards_e8 numeric(78, 0)
    check (all_rewards_e8 is null or all_rewards_e8 >= 0),
  add column if not exists dev_fund_reward_e8 numeric(78, 0)
    check (dev_fund_reward_e8 is null or dev_fund_reward_e8 >= 0),
  add column if not exists income_burn_e8 numeric(78, 0)
    check (income_burn_e8 is null or income_burn_e8 >= 0),
  add column if not exists tcy_stake_reward_e8 numeric(78, 0)
    check (tcy_stake_reward_e8 is null or tcy_stake_reward_e8 >= 0),
  add column if not exists marketing_fund_reward_e8 numeric(78, 0)
    check (marketing_fund_reward_e8 is null or marketing_fund_reward_e8 >= 0),
  add column if not exists pol_reserve_reward_e8 numeric(78, 0)
    check (pol_reserve_reward_e8 is null or pol_reserve_reward_e8 >= 0),
  add column if not exists rewards_observed boolean not null default false;

comment on column public.financials_swap_candidates.swapped_rune_e8 is
  'Accumulated executed RUNE notional (from_e8 on RUNE->X, emit_e8 + liquidity_fee_in_rune on X->RUNE) across finalized swap input legs for WS-native USD volume pricing; null on legacy pre-084 or unpriceable rows.';

comment on column public.financials_reward_blocks.all_rewards_e8 is
  'Exact sum of all numeric attributes in the finalized EndBlock rewards event (bond_reward + fixed splits + pool rewards), in 1e8 RUNE base units.';

commit;
