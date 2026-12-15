begin;

-- Each row records one UTC hour. A null rate queues historical conversion
-- without clearing existing valuations. An open hour stays eligible until
-- Midgard's aggregation watermark reaches the end of that hour.
create table if not exists public.rujira_base_fee_rune_price_hours (
  hour_start timestamptz primary key,
  rune_price_usd double precision check (rune_price_usd > 0 and rune_price_usd < 'Infinity'),
  source_json jsonb not null default '{}'::jsonb,
  fetched_at timestamptz,
  completed_at timestamptz,
  last_attempt_at timestamptz,
  check (hour_start = date_trunc('hour', hour_start, 'UTC')),
  check (completed_at is null or rune_price_usd is not null)
);

insert into public.rujira_base_fee_rune_price_hours (hour_start)
select distinct date_trunc('hour', block_time, 'UTC')
from public.rujira_base_fee_events
where block_time is not null and included and source <> 'dune' and liquidity_fee_rune > 0
on conflict do nothing;

commit;
