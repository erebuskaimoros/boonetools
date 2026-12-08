-- Closed local days of chain-to-chain swap volume, computed once from
-- financials_swap_candidates and then served without rescanning the day.
begin;

create table if not exists public.financials_chain_flow_days (
  day date not null,
  time_zone text not null default 'UTC',
  window_start timestamptz not null,
  window_end timestamptz not null,
  payload_json jsonb not null,
  computed_at timestamptz not null default now(),
  primary key (day, time_zone)
);

comment on table public.financials_chain_flow_days is
  'Chain-to-chain swap volume per closed local day. A row computed at or after window_end + 24h is final; earlier rows are refreshed hourly while streaming swaps that started in the window finish.';

commit;
