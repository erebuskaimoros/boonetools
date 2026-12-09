export const AFFILIATES_STATE_KEY = 'affiliates:v1';

function isoOrNull(value) {
  if (!value) return null;
  const parsed = new Date(value);
  return Number.isFinite(parsed.getTime()) ? parsed.toISOString() : null;
}

export async function saveAffiliatesDailyNetwork(client, rows = []) {
  if (!Array.isArray(rows) || !rows.length) return 0;
  const payload = rows.map((row) => ({
    day: String(row.day || '').slice(0, 10),
    total_volume_usd_e2: row.total_volume_usd_e2 ?? null,
    total_fees_rune_e8: row.total_fees_rune_e8 ?? null,
    total_swaps: Math.max(0, Math.trunc(Number(row.total_swaps) || 0)),
    rune_price_usd: row.rune_price_usd ?? null,
    partial: Boolean(row.partial),
    completed_at: isoOrNull(row.completed_at)
  })).filter((row) => /^\d{4}-\d{2}-\d{2}$/.test(row.day));
  if (!payload.length) return 0;

  const result = await client.query(
    `insert into affiliates_daily_network (
       day, total_volume_usd_e2, total_fees_rune_e8, total_swaps,
       rune_price_usd, partial, completed_at, observed_at, updated_at
     )
     select incoming.day, incoming.total_volume_usd_e2, incoming.total_fees_rune_e8,
            incoming.total_swaps, incoming.rune_price_usd, incoming.partial,
            incoming.completed_at, now(), now()
     from jsonb_to_recordset($1::jsonb) as incoming (
       day date, total_volume_usd_e2 numeric, total_fees_rune_e8 numeric,
       total_swaps integer, rune_price_usd numeric, partial boolean,
       completed_at timestamptz
     )
     on conflict (day) do update set
       total_volume_usd_e2 = coalesce(excluded.total_volume_usd_e2, affiliates_daily_network.total_volume_usd_e2),
       total_fees_rune_e8 = coalesce(excluded.total_fees_rune_e8, affiliates_daily_network.total_fees_rune_e8),
       total_swaps = excluded.total_swaps,
       rune_price_usd = coalesce(excluded.rune_price_usd, affiliates_daily_network.rune_price_usd),
       partial = excluded.partial,
       completed_at = coalesce(affiliates_daily_network.completed_at, excluded.completed_at),
       observed_at = now(),
       updated_at = now()`,
    [JSON.stringify(payload)]
  );
  return result.rowCount || payload.length;
}

export async function saveAffiliatesDailyFees(client, rows = []) {
  if (!Array.isArray(rows) || !rows.length) return 0;
  const deduped = new Map();
  for (const row of rows) {
    const day = String(row.day || '').slice(0, 10);
    const thorname = String(row.thorname || '').trim().toLowerCase();
    if (!/^\d{4}-\d{2}-\d{2}$/.test(day) || !thorname) continue;
    deduped.set(`${day}::${thorname}`, {
      day,
      thorname,
      fee_count: Math.max(0, Math.trunc(Number(row.fee_count) || 0)),
      affiliate_fees_rune_e8: row.affiliate_fees_rune_e8 ?? '0',
      affiliate_fees_usd_e2: row.affiliate_fees_usd_e2 ?? '0',
      partial: Boolean(row.partial),
      completed_at: isoOrNull(row.completed_at),
      source: String(row.source || 'liquify-midgard-affiliate')
    });
  }
  const payload = [...deduped.values()];
  if (!payload.length) return 0;

  const result = await client.query(
    `insert into affiliates_daily_fees (
       day, thorname, fee_count, affiliate_fees_rune_e8, affiliate_fees_usd_e2,
       partial, completed_at, source, observed_at, updated_at
     )
     select incoming.day, incoming.thorname, incoming.fee_count,
            incoming.affiliate_fees_rune_e8, incoming.affiliate_fees_usd_e2,
            incoming.partial, incoming.completed_at, incoming.source, now(), now()
     from jsonb_to_recordset($1::jsonb) as incoming (
       day date, thorname text, fee_count integer,
       affiliate_fees_rune_e8 numeric, affiliate_fees_usd_e2 numeric,
       partial boolean, completed_at timestamptz, source text
     )
     on conflict (day, thorname) do update set
       fee_count = excluded.fee_count,
       affiliate_fees_rune_e8 = excluded.affiliate_fees_rune_e8,
       affiliate_fees_usd_e2 = excluded.affiliate_fees_usd_e2,
       partial = excluded.partial,
       completed_at = coalesce(affiliates_daily_fees.completed_at, excluded.completed_at),
       source = excluded.source,
       observed_at = now(),
       updated_at = now()`,
    [JSON.stringify(payload)]
  );
  return result.rowCount || payload.length;
}

export async function saveAffiliatesDailyRoutes(client, rows = []) {
  if (!Array.isArray(rows) || !rows.length) return 0;
  const deduped = new Map();
  for (const row of rows) {
    const day = String(row.day || '').slice(0, 10);
    const routeKey = String(row.route_key ?? '').trim().toLowerCase();
    if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) continue;
    deduped.set(`${day}::${routeKey}`, {
      day,
      route_key: routeKey,
      swap_count: Math.max(0, Math.trunc(Number(row.swap_count) || 0)),
      volume_usd_e2: row.volume_usd_e2 ?? null,
      tc_fees_rune_e8: row.tc_fees_rune_e8 ?? null,
      rune_price_usd: row.rune_price_usd ?? null,
      partial: Boolean(row.partial),
      completed_at: isoOrNull(row.completed_at),
      source: String(row.source || 'liquify-midgard-affiliate')
    });
  }
  const payload = [...deduped.values()];
  if (!payload.length) return 0;

  const result = await client.query(
    `insert into affiliates_daily_routes (
       day, route_key, swap_count, volume_usd_e2, tc_fees_rune_e8,
       rune_price_usd, partial, completed_at, source, observed_at, updated_at
     )
     select incoming.day, incoming.route_key, incoming.swap_count,
            incoming.volume_usd_e2, incoming.tc_fees_rune_e8,
            incoming.rune_price_usd, incoming.partial, incoming.completed_at,
            incoming.source, now(), now()
     from jsonb_to_recordset($1::jsonb) as incoming (
       day date, route_key text, swap_count integer,
       volume_usd_e2 numeric, tc_fees_rune_e8 numeric,
       rune_price_usd numeric, partial boolean, completed_at timestamptz,
       source text
     )
     on conflict (day, route_key) do update set
       swap_count = greatest(excluded.swap_count, coalesce(affiliates_daily_routes.swap_count, 0)),
       volume_usd_e2 = coalesce(excluded.volume_usd_e2, affiliates_daily_routes.volume_usd_e2),
       tc_fees_rune_e8 = coalesce(excluded.tc_fees_rune_e8, affiliates_daily_routes.tc_fees_rune_e8),
       rune_price_usd = coalesce(excluded.rune_price_usd, affiliates_daily_routes.rune_price_usd),
       partial = excluded.partial,
       completed_at = coalesce(affiliates_daily_routes.completed_at, excluded.completed_at),
       source = excluded.source,
       observed_at = now(),
       updated_at = now()`,
    [JSON.stringify(payload)]
  );
  return result.rowCount || payload.length;
}

export async function loadCompletedAffiliateRouteDays(client) {
  const { rows } = await client.query(
    `select day::text as day
     from affiliates_daily_routes
     group by day
     having bool_and(completed_at is not null)
        and bool_or(volume_usd_e2 is not null)
        and bool_or(tc_fees_rune_e8 is not null)`
  );
  return new Set(rows.map((row) => row.day));
}

export async function loadAffiliatesDailyRoutes(client, { sinceDay = null } = {}) {
  const params = [];
  const where = sinceDay ? (params.push(sinceDay), 'where day >= $1::date') : '';
  const { rows } = await client.query(
    `select day::text as day, route_key, swap_count,
            volume_usd_e2::text, tc_fees_rune_e8::text,
            rune_price_usd::text, partial, completed_at
     from affiliates_daily_routes
     ${where}
     order by day, route_key`,
    params
  );
  return rows;
}

export async function loadAffiliatesDailyFees(client, { sinceDay = null } = {}) {
  const params = [];
  const where = sinceDay ? (params.push(sinceDay), 'where day >= $1::date') : '';
  const { rows } = await client.query(
    `select day::text as day, thorname, fee_count,
            affiliate_fees_rune_e8::text, affiliate_fees_usd_e2::text,
            partial, completed_at
     from affiliates_daily_fees
     ${where}
     order by day, thorname`,
    params
  );
  return rows;
}

export async function loadAffiliatesDailyNetwork(client, { sinceDay = null } = {}) {
  const params = [];
  const where = sinceDay ? (params.push(sinceDay), 'where day >= $1::date') : '';
  const { rows } = await client.query(
    `select day::text as day, total_volume_usd_e2::text, total_fees_rune_e8::text,
            total_swaps, rune_price_usd::text, partial, completed_at
     from affiliates_daily_network
     ${where}
     order by day`,
    params
  );
  return rows;
}

export async function loadAffiliateRoutesForCodes(client, codes = []) {
  const normalized = [...new Set(codes.map((c) => String(c || '').trim().toLowerCase()).filter(Boolean))];
  if (!normalized.length) return [];
  const { rows } = await client.query(
    `select day::text as day, route_key, swap_count,
            volume_usd_e2::text, tc_fees_rune_e8::text,
            rune_price_usd::text, partial, completed_at
     from affiliates_daily_routes
     where route_key <> ''
       and string_to_array(route_key, '/') && $1::text[]
     order by day, route_key`,
    [normalized]
  );
  return rows;
}

export async function loadAffiliateFeesForCodes(client, codes = []) {
  const normalized = [...new Set(codes.map((c) => String(c || '').trim().toLowerCase()).filter(Boolean))];
  if (!normalized.length) return [];
  const { rows } = await client.query(
    `select day::text as day, thorname, fee_count,
            affiliate_fees_rune_e8::text, affiliate_fees_usd_e2::text,
            partial, completed_at
     from affiliates_daily_fees
     where thorname = any($1::text[])
     order by day, thorname`,
    [normalized]
  );
  return rows;
}

export async function updateAffiliatesSyncState(client, input = {}) {
  await client.query(
    `insert into affiliates_sync_state (
       state_key, first_day, last_day, last_completed_day, last_error, stats_json, updated_at
     ) values ($1, $2::date, $3::date, $4::date, $5, $6::jsonb, now())
     on conflict (state_key) do update set
       first_day = coalesce(least(affiliates_sync_state.first_day, excluded.first_day), excluded.first_day, affiliates_sync_state.first_day),
       last_day = coalesce(greatest(affiliates_sync_state.last_day, excluded.last_day), excluded.last_day, affiliates_sync_state.last_day),
       last_completed_day = coalesce(greatest(affiliates_sync_state.last_completed_day, excluded.last_completed_day), excluded.last_completed_day, affiliates_sync_state.last_completed_day),
       last_error = excluded.last_error,
       stats_json = affiliates_sync_state.stats_json || excluded.stats_json,
       updated_at = now()`,
    [
      AFFILIATES_STATE_KEY,
      input.firstDay || null,
      input.lastDay || null,
      input.lastCompletedDay || null,
      String(input.lastError || ''),
      JSON.stringify(input.stats || {})
    ]
  );
}

export async function getAffiliatesSyncState(client) {
  const { rows } = await client.query(
    `select state_key, first_day::text as first_day, last_day::text as last_day,
            last_completed_day::text as last_completed_day, last_error, stats_json, updated_at
     from affiliates_sync_state
     where state_key = $1`,
    [AFFILIATES_STATE_KEY]
  );
  return rows[0] || null;
}
