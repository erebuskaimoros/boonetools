const DAY_COLUMNS = [
  'day', 'burn_e8', 'rune_price_usd', 'interval_start', 'interval_end',
  'partial', 'source', 'source_json', 'completed_at'
];

export async function upsertBurnTrackerDays(client, rows = [], options = {}) {
  if (!rows.length) return 0;
  const values = rows.map((row) => Object.fromEntries(
    DAY_COLUMNS.map((column) => [column, row?.[column] ?? null])
  ));
  const result = await client.query(
    `insert into system_income_burn_daily as current (${DAY_COLUMNS.join(', ')})
     select incoming.day, incoming.burn_e8, incoming.rune_price_usd,
            incoming.interval_start, incoming.interval_end, incoming.partial,
            incoming.source, incoming.source_json, incoming.completed_at
     from jsonb_to_recordset($1::jsonb) as incoming (
       day date, burn_e8 numeric, rune_price_usd numeric,
       interval_start timestamptz, interval_end timestamptz,
       partial boolean, source text, source_json jsonb, completed_at timestamptz
     )
     on conflict (day) do update set
       burn_e8 = excluded.burn_e8,
       rune_price_usd = excluded.rune_price_usd,
       interval_start = excluded.interval_start,
       interval_end = excluded.interval_end,
       partial = excluded.partial,
       source = excluded.source,
       source_json = excluded.source_json,
       completed_at = excluded.completed_at,
       observed_at = now(),
       updated_at = now()
     where current.completed_at is null or ($2::boolean and excluded.completed_at is not null)`,
    [JSON.stringify(values), Boolean(options.force)]
  );
  return result.rowCount ?? rows.length;
}

export async function loadBurnTrackerPendingDays(client, startDate, today) {
  const { rows } = await client.query(
    `select to_char(expected.day, 'YYYY-MM-DD') as day
     from generate_series($1::date::timestamp, ($2::date - 1)::timestamp, interval '1 day') expected(day)
     left join system_income_burn_daily observed on observed.day = expected.day::date
     where observed.completed_at is null order by expected.day`, [startDate, today]);
  return rows.map((row) => row.day);
}

export async function loadBurnTrackerTotals(client, startDate, today) {
  const { rows } = await client.query(
    `select count(*) filter (where day < $2::date and completed_at is not null)::integer as completed_days,
       coalesce(sum(burn_e8) filter (where day < $2::date and completed_at is not null), 0)::text as completed_burn_e8,
       max(burn_e8) filter (where day = $2::date)::text as current_burn_e8
     from system_income_burn_daily where day between $1::date and $2::date`, [startDate, today]);
  const row = rows[0] || {};
  const expected = Math.max(0, Math.round((Date.parse(today) - Date.parse(startDate)) / 86400000));
  return { ...row, complete: row.completed_days === expected && /^\d+$/.test(String(row.current_burn_e8 ?? '')) };
}

export async function loadBurnTrackerDays(client, startDate, endDate) {
  const { rows } = await client.query(
    `select day, burn_e8, rune_price_usd, interval_start, interval_end,
            partial, source, observed_at, updated_at
     from system_income_burn_daily
     where day between $1::date and $2::date
     order by day`,
    [startDate, endDate]
  );
  return rows;
}

export async function loadBurnTrackerCoverage(client) {
  const { rows } = await client.query(
    `select min(day) as first_day, max(day) as last_day,
            count(*)::integer as observed_days,
            max(updated_at) as source_updated_at
     from system_income_burn_daily`
  );
  return rows[0] || {};
}

export async function getBurnTrackerSyncState(client, syncKey = 'system-income-burn:v1') {
  const { rows } = await client.query(
    `select sync_key, start_date, next_day, last_completed_day, last_error,
            stats_json, updated_at
     from system_income_burn_sync_state
     where sync_key = $1`,
    [syncKey]
  );
  return rows[0] || null;
}

export async function updateBurnTrackerSyncState(client, state = {}) {
  await client.query(
    `insert into system_income_burn_sync_state (
       sync_key, start_date, next_day, last_completed_day, last_error, stats_json
     ) values ($1, $2, $3, $4, $5, $6)
     on conflict (sync_key) do update set
       start_date = excluded.start_date,
       next_day = excluded.next_day,
       last_completed_day = excluded.last_completed_day,
       last_error = excluded.last_error,
       stats_json = excluded.stats_json,
       updated_at = now()`,
    [
      state.syncKey || 'system-income-burn:v1',
      state.startDate,
      state.nextDay || null,
      state.lastCompletedDay || null,
      state.lastError || '',
      state.stats || {}
    ]
  );
}

const BLOCK_TIP_MAX_AGE_MS = 15 * 60 * 1000;

function nextUtcDay(day) {
  const start = Date.parse(`${String(day).slice(0, 10)}T00:00:00.000Z`);
  return new Date(start + 86_400_000).toISOString().slice(0, 10);
}

/**
 * Sum exact per-block rewards.income_burn observations for a UTC day across
 * durable system_income_pol_blocks and live chain_block_headers. Returns
 * complete=true only when contiguous observed coverage is proven from the
 * exact pre-midnight boundary block through the fresh known chain tip.
 */
export async function loadBurnTrackerCurrentDayBlocks(client, day, options = {}) {
  if (!client || typeof client.query !== 'function') {
    return { complete: false, reason: 'no_db_client' };
  }
  const dayKey = String(day || '').slice(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(dayKey)) {
    return { complete: false, reason: 'invalid_day' };
  }
  const nowMs = Number(
    options.now instanceof Date
      ? options.now.getTime()
      : typeof options.now === 'function'
        ? new Date(options.now()).getTime()
        : Number.isFinite(Number(options.now))
          ? Number(options.now)
          : Date.now()
  );
  const maxTipAgeMs = Math.max(60_000, Number(options.maxTipAgeMs) || BLOCK_TIP_MAX_AGE_MS);
  const dayStartIso = `${dayKey}T00:00:00.000Z`;
  const dayEndIso = `${nextUtcDay(dayKey)}T00:00:00.000Z`;
  const { rows } = await client.query(
    `with known_blocks as (
       select height, block_time, system_income_burn_e8 as burn_e8
       from chain_block_headers
       where block_time >= $1::timestamptz - interval '1 hour'
         and block_time < $2::timestamptz
       union all
       select height, block_time, income_burn_e8 as burn_e8
       from system_income_pol_blocks
       where block_time >= $1::timestamptz - interval '1 hour'
         and block_time < $2::timestamptz
     ), merged as (
       select height,
              max(block_time) as block_time,
              max(burn_e8) as burn_e8
       from known_blocks
       group by height
     ), prev_boundary as (
       select height, block_time
       from merged
       where block_time < $1::timestamptz
       order by height desc
       limit 1
     ), tip_block as (
       select height, block_time
       from merged
       order by height desc
       limit 1
     ), day_observed as (
       select min(height) as first_height,
              max(height) as last_height,
              count(*)::integer as observed_blocks,
              coalesce(sum(burn_e8), 0)::text as burn_e8,
              max(block_time) as through_time
       from merged
       where block_time >= $1::timestamptz
         and block_time < $2::timestamptz
         and burn_e8 is not null
     )
     select (select height::text from prev_boundary) as previous_height,
            (select block_time from prev_boundary) as previous_time,
            (select height::text from tip_block) as tip_height,
            (select block_time from tip_block) as tip_time,
            day_observed.first_height::text as first_height,
            day_observed.last_height::text as last_height,
            day_observed.observed_blocks,
            day_observed.burn_e8,
            day_observed.through_time
     from day_observed`,
    [dayStartIso, dayEndIso]
  );
  const row = rows[0] || {};
  const previousHeight = Math.max(0, Math.trunc(Number(row.previous_height)) || 0);
  const tipHeight = Math.max(0, Math.trunc(Number(row.tip_height)) || 0);
  const tipTimeMs = Date.parse(String(row.tip_time || ''));
  const firstHeight = Math.max(0, Math.trunc(Number(row.first_height)) || 0);
  const lastHeight = Math.max(0, Math.trunc(Number(row.last_height)) || 0);
  const observedBlocks = Math.max(0, Math.trunc(Number(row.observed_blocks)) || 0);
  if (previousHeight <= 0 || tipHeight <= 0 || !Number.isFinite(tipTimeMs)) {
    return { complete: false, reason: 'missing_boundary', previous_height: previousHeight, tip_height: tipHeight };
  }
  if (nowMs - tipTimeMs > maxTipAgeMs) {
    return { complete: false, reason: 'stale_tip', tip_height: tipHeight, tip_time: new Date(tipTimeMs).toISOString() };
  }
  const expectedBlocks = Math.max(0, tipHeight - previousHeight);
  if (expectedBlocks === 0) {
    return {
      complete: true,
      day: dayKey,
      burn_e8: '0',
      first_height: previousHeight,
      last_height: previousHeight,
      through_height: previousHeight,
      through_time: new Date(tipTimeMs).toISOString(),
      observed_blocks: 0,
      expected_blocks: 0
    };
  }
  const contiguous = firstHeight === previousHeight + 1
    && lastHeight === tipHeight
    && observedBlocks === expectedBlocks
    && /^\d+$/.test(String(row.burn_e8 ?? ''));
  if (!contiguous) {
    return {
      complete: false,
      reason: 'block_gap',
      previous_height: previousHeight,
      first_height: firstHeight,
      last_height: lastHeight,
      tip_height: tipHeight,
      observed_blocks: observedBlocks,
      expected_blocks: expectedBlocks
    };
  }
  return {
    complete: true,
    day: dayKey,
    burn_e8: BigInt(row.burn_e8).toString(),
    first_height: firstHeight,
    last_height: lastHeight,
    through_height: lastHeight,
    through_time: new Date(Date.parse(String(row.through_time || row.tip_time))).toISOString(),
    observed_blocks: observedBlocks,
    expected_blocks: expectedBlocks
  };
}

export async function loadBurnTrackerLiveOverlay(client, since, options = {}) {
  const afterHeight = Math.max(
    0,
    Math.trunc(Number(options.afterHeight ?? (since && typeof since === 'object' ? since.afterHeight : 0))) || 0
  );
  let increments;
  if (afterHeight > 0) {
    increments = await client.query(
      `select (block_time at time zone 'UTC')::date::text as day,
              sum(system_income_burn_e8)::text as burn_e8
       from chain_block_headers
       where height > $1::bigint
         and system_income_burn_e8 is not null
       group by (block_time at time zone 'UTC')::date
       order by day`,
      [afterHeight]
    );
  } else {
    const baseline = new Date(since || '');
    if (!Number.isFinite(baseline.getTime())) {
      return { days: [], through_height: 0, through_time: null };
    }
    increments = await client.query(
      `select (block_time at time zone 'UTC')::date::text as day,
              sum(system_income_burn_e8)::text as burn_e8
       from chain_block_headers
       where block_time > $1::timestamptz
         and system_income_burn_e8 is not null
       group by (block_time at time zone 'UTC')::date
       order by day`,
      [baseline.toISOString()]
    );
  }
  const latest = await client.query(
    `select height::text as height, block_time
     from chain_block_headers
     order by height desc
     limit 1`
  );
  const head = latest.rows[0] || {};
  return {
    days: increments.rows,
    through_height: Math.max(afterHeight, Math.trunc(Number(head.height)) || 0),
    through_time: head.block_time || null
  };
}
