-- Closed UTC days of finalized-block swap fee rankings, computed once from
-- financials_swap_candidates and composed across weekly and monthly drill-downs
-- without rescanning millions of candidate rows on each request.
begin;

create table if not exists public.financials_ledger_swap_days (
  day date primary key,
  window_start timestamptz not null,
  window_end timestamptz not null,
  payload_json jsonb not null,
  computed_at timestamptz not null default now()
);

comment on table public.financials_ledger_swap_days is
  'Top finalized-block swaps by fee per closed UTC ledger day. A row computed at or after window_end + 24h is final; earlier rows refresh hourly while streaming swaps started in the day settle.';

commit;
