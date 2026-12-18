import {
  SUPPLY_ARCHIVE_EARLIEST_HEIGHT,
  buildSupplyObservation,
  e8ToRune
} from '../../../shared/supply/model.js';

function dayString(value) {
  if (value instanceof Date) return value.toISOString().slice(0, 10);
  const text = String(value || '').slice(0, 10);
  return /^\d{4}-\d{2}-\d{2}$/.test(text) ? text : '';
}

function isoString(value) {
  if (!value) return null;
  if (value instanceof Date) return value.toISOString();
  const parsed = Date.parse(String(value));
  return Number.isFinite(parsed) ? new Date(parsed).toISOString() : null;
}

function finiteNumber(value) {
  if (value === null || value === undefined || value === '') return null;
  const num = Number(value);
  return Number.isFinite(num) ? num : null;
}

export function normalizeStoredSupplyRow(row = {}) {
  const day = dayString(row.day);
  if (!day) return null;
  const cexByExchange = row.cex_by_exchange && typeof row.cex_by_exchange === 'object' && !Array.isArray(row.cex_by_exchange)
    ? row.cex_by_exchange
    : {};
  const warnings = Array.isArray(row.warnings) ? row.warnings : [];
  return buildSupplyObservation({
    day,
    height: finiteNumber(row.anchor_height ?? row.height),
    blockTime: isoString(row.anchor_block_time ?? row.block_time),
    runePriceUsd: finiteNumber(row.rune_price_usd),
    totalSupplyRune: finiteNumber(row.total_supply_rune),
    reserveRune: finiteNumber(row.reserve_rune),
    bondedRune: finiteNumber(row.bonded_rune),
    pooledRune: finiteNumber(row.pooled_rune),
    treasuryRune: finiteNumber(row.treasury_rune),
    cexByExchange,
    cexTotalRune: finiteNumber(row.cex_rune),
    systemIncomeBurnedRune: finiteNumber(row.system_income_burned_rune),
    complete: Boolean(row.complete),
    warnings
  });
}

export async function loadSupplyDailyRows(client, options = {}) {
  const clauses = [];
  const params = [];
  if (options.startDate) {
    params.push(dayString(options.startDate));
    clauses.push(`day >= $${params.length}::date`);
  }
  if (options.endDate) {
    params.push(dayString(options.endDate));
    clauses.push(`day <= $${params.length}::date`);
  }
  const where = clauses.length ? `where ${clauses.join(' and ')}` : '';
  const { rows } = await client.query(
    `select day,
            anchor_height,
            anchor_block_time,
            rune_price_usd,
            total_supply_rune,
            reserve_rune,
            bonded_rune,
            pooled_rune,
            treasury_rune,
            cex_rune,
            other_wallets_rune,
            cex_by_exchange,
            system_income_burned_rune,
            complete,
            warnings,
            source
     from public.rune_supply_daily
     ${where}
     order by day asc`,
    params
  );
  return (Array.isArray(rows) ? rows : [])
    .map(normalizeStoredSupplyRow)
    .filter(Boolean);
}

export async function upsertSupplyDailyRow(client, observation, options = {}) {
  if (!observation?.day || !Number(observation?.height)) {
    throw new Error('A dated, anchored RUNE supply observation is required');
  }
  const source = String(options.source || 'thornode-same-height').trim() || 'thornode-same-height';
  await client.query(
    `insert into public.rune_supply_daily (
       day,
       anchor_height,
       anchor_block_time,
       rune_price_usd,
       total_supply_rune,
       reserve_rune,
       bonded_rune,
       pooled_rune,
       treasury_rune,
       cex_rune,
       other_wallets_rune,
       cex_by_exchange,
       system_income_burned_rune,
       complete,
       warnings,
       source
     ) values (
       $1::date, $2::bigint, $3::timestamptz, $4::double precision,
       $5::double precision, $6::double precision, $7::double precision,
       $8::double precision, $9::double precision, $10::double precision,
       $11::double precision, $12::jsonb, $13::double precision,
       $14::boolean, $15::jsonb, $16::text
     )
     on conflict (day) do update set
       anchor_height = excluded.anchor_height,
       anchor_block_time = excluded.anchor_block_time,
       rune_price_usd = excluded.rune_price_usd,
       total_supply_rune = excluded.total_supply_rune,
       reserve_rune = excluded.reserve_rune,
       bonded_rune = excluded.bonded_rune,
       pooled_rune = excluded.pooled_rune,
       treasury_rune = excluded.treasury_rune,
       cex_rune = excluded.cex_rune,
       other_wallets_rune = excluded.other_wallets_rune,
       cex_by_exchange = excluded.cex_by_exchange,
       system_income_burned_rune = coalesce(excluded.system_income_burned_rune, public.rune_supply_daily.system_income_burned_rune),
       complete = excluded.complete,
       warnings = excluded.warnings,
       source = excluded.source,
       updated_at = now()`,
    [
      dayString(observation.day),
      Math.trunc(Number(observation.height)),
      isoString(observation.block_time),
      finiteNumber(observation.rune_price_usd),
      finiteNumber(observation.total_supply_rune) ?? 0,
      finiteNumber(observation.reserve_rune) ?? 0,
      finiteNumber(observation.bonded_rune) ?? 0,
      finiteNumber(observation.pooled_rune) ?? 0,
      finiteNumber(observation.treasury_rune) ?? 0,
      finiteNumber(observation.cex_rune) ?? 0,
      finiteNumber(observation.other_wallets_rune) ?? 0,
      JSON.stringify(observation.cex_by_exchange || {}),
      finiteNumber(observation.system_income_burned_rune),
      Boolean(observation.complete),
      JSON.stringify(Array.isArray(observation.warnings) ? observation.warnings : []),
      source
    ]
  );
}

export async function loadPolTrackerDayAnchors(client, options = {}) {
  const minHeight = Math.max(
    1,
    Math.trunc(Number(options.minHeight ?? SUPPLY_ARCHIVE_EARLIEST_HEIGHT)) || SUPPLY_ARCHIVE_EARLIEST_HEIGHT
  );
  const clauses = ['anchor_height >= $1::bigint'];
  const params = [minHeight];
  if (options.startDate) {
    params.push(dayString(options.startDate));
    clauses.push(`day >= $${params.length}::date`);
  }
  if (options.endDate) {
    params.push(dayString(options.endDate));
    clauses.push(`day <= $${params.length}::date`);
  }
  const { rows } = await client.query(
    `select day,
            anchor_height,
            anchor_block_time,
            rune_price_usd_e8::text as rune_price_usd_e8
     from public.pol_tracker_daily
     where ${clauses.join(' and ')}
     order by day asc`,
    params
  );
  return (Array.isArray(rows) ? rows : [])
    .map((row) => ({
      day: dayString(row.day),
      height: Math.trunc(Number(row.anchor_height) || 0),
      blockTime: isoString(row.anchor_block_time),
      runePriceUsd: e8ToRune(row.rune_price_usd_e8)
    }))
    .filter((row) => row.day && row.height > 0);
}
