begin;

alter table public.pol_tracker_daily
  add column if not exists protocol_owned_tcy_e8 numeric(78, 0)
    check (protocol_owned_tcy_e8 is null or protocol_owned_tcy_e8 >= 0),
  add column if not exists protocol_owned_tcy_price_usd_e8 numeric(78, 0)
    check (protocol_owned_tcy_price_usd_e8 is null or protocol_owned_tcy_price_usd_e8 >= 0),
  add column if not exists protocol_owned_tcy_usd_e8 numeric(78, 0)
    check (protocol_owned_tcy_usd_e8 is null or protocol_owned_tcy_usd_e8 >= 0),
  add column if not exists tcy_claim_module_tcy_e8 numeric(78, 0)
    check (tcy_claim_module_tcy_e8 is null or tcy_claim_module_tcy_e8 >= 0),
  add column if not exists tcy_claim_module_rune_e8 numeric(78, 0)
    check (tcy_claim_module_rune_e8 is null or tcy_claim_module_rune_e8 >= 0),
  add column if not exists tcy_added_tcy_e8 numeric(78, 0)
    check (tcy_added_tcy_e8 is null or tcy_added_tcy_e8 >= 0),
  add column if not exists tcy_payout_tcy_e8 numeric(78, 0)
    check (tcy_payout_tcy_e8 is null or tcy_payout_tcy_e8 >= 0),
  add column if not exists tcy_swap_fee_tcy_e8 numeric(78, 0)
    check (tcy_swap_fee_tcy_e8 is null or tcy_swap_fee_tcy_e8 >= 0),
  add column if not exists tcy_payout_rune_e8 numeric(78, 0)
    check (tcy_payout_rune_e8 is null or tcy_payout_rune_e8 >= 0),
  add column if not exists tcy_swap_fee_rune_e8 numeric(78, 0)
    check (tcy_swap_fee_rune_e8 is null or tcy_swap_fee_rune_e8 >= 0);

comment on column public.pol_tracker_daily.tcy_added_tcy_e8 is
  'Total protocol-owned TCY added during the UTC day via claimingSwapRuneToTCY (pool_balance_change asset_amt).';

comment on column public.pol_tracker_daily.tcy_payout_tcy_e8 is
  'Portion of daily protocol-owned TCY added funded by tcy_distribution RUNE payouts to tcy_claim.';

comment on column public.pol_tracker_daily.tcy_swap_fee_tcy_e8 is
  'Portion of daily protocol-owned TCY added funded by THOR.TCY pool swap liquidity fees routed to tcy_claim.';

comment on column public.pol_tracker_daily.tcy_payout_rune_e8 is
  'RUNE distributed to tcy_claim via tcy_distribution and converted in claimingSwapRuneToTCY.';

comment on column public.pol_tracker_daily.tcy_swap_fee_rune_e8 is
  'THOR.TCY swap liquidity fee RUNE accumulated in tcy_claim and converted in claimingSwapRuneToTCY.';

comment on column public.pol_tracker_daily.protocol_owned_tcy_e8 is
  'Protocol-owned TCY from /thorchain/tcy_protocol_owned (tcy_claim module TCY minus outstanding tcy_claimers entitlements, excluding Treasury TCY).';

comment on column public.pol_tracker_daily.protocol_owned_tcy_price_usd_e8 is
  'Same-height THOR.TCY asset_tor_price in 1e8 USD units used to value protocol-owned TCY.';

comment on column public.pol_tracker_daily.protocol_owned_tcy_usd_e8 is
  'Protocol-owned TCY valued in USD at the same-height THOR.TCY TOR price.';

comment on column public.pol_tracker_daily.tcy_claim_module_tcy_e8 is
  'Total TCY balance held by the tcy_claim module at the same daily anchor height.';

comment on column public.pol_tracker_daily.tcy_claim_module_rune_e8 is
  'Pending RUNE balance held by the tcy_claim module awaiting claimingSwapRuneToTCY.';

commit;
