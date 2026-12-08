import { financialCalendarWindow, financialLocalDay } from '../../../shared/financials/day-window.js';
import { buildChainFlows } from '../../../shared/financials/chain-flows.js';
import { financialSwapLedgerCovers, readFinancialSwapLedgerStart } from './financials-swap-candidates.js';

export const FINANCIAL_CHAIN_FLOW_OPEN_TTL_MS = 30_000;
/** Streaming swaps that started in a window keep executing after it closes,
 * so a closed day is refreshed hourly and frozen a day after its end. */
export const FINANCIAL_CHAIN_FLOW_SETTLE_MS = 24 * 3600_000;
export const FINANCIAL_CHAIN_FLOW_RECHECK_MS = 3600_000;
const MAX_CACHE_ENTRIES = 128;
const cachesByDb = new WeakMap();
const iso = seconds => new Date(seconds * 1000).toISOString();

/** One RUNE price for the window: the mean of saved 15-minute prices, else the
 * saved daily prices that overlap it. Null when neither exists. */
async function readWindowRunePrice(db, bounds) {
  const args = [iso(bounds.from), iso(bounds.to)];
  try {
    const intraday = await db.query(`select avg(rune_price_usd)::text as price
      from pool_analysis_intraday_snapshots
      where asset = 'BTC.BTC' and rune_price_usd > 0
        and bucket_end > $1::timestamptz and bucket_end <= $2::timestamptz`, args);
    const price = Number(intraday.rows?.[0]?.price);
    if (Number.isFinite(price) && price > 0) return price;
    const daily = await db.query(`select avg(rune_price_usd)::text as price
      from pool_analysis_daily
      where asset = 'BTC.BTC' and rune_price_usd > 0
        and day >= ($1::timestamptz at time zone 'UTC')::date
        and day <= (($2::timestamptz - interval '1 second') at time zone 'UTC')::date`, args);
    const fallback = Number(daily.rows?.[0]?.price);
    return Number.isFinite(fallback) && fallback > 0 ? fallback : null;
  } catch { return null; }
}

async function loadChainFlows(db, day, bounds, now) {
  const timeZone = bounds.timeZone || 'UTC';
  const base = { day, timeZone, windowFrom: iso(bounds.from), windowTo: iso(bounds.to),
    volumeBasis: 'executed-input-rune', source: 'finalized-block-ledger' };
  const ledgerStart = await readFinancialSwapLedgerStart(db);
  if (!financialSwapLedgerCovers(ledgerStart, bounds)) {
    return { ...base, availability: 'before-tracking',
      trackingSince: ledgerStart === null ? null : new Date(ledgerStart).toISOString(), ...buildChainFlows([]) };
  }
  // Swaps are dated by the block they started in. Executed input-side RUNE is
  // the volume; legacy rows without it fall back to the input's block price.
  const { rows = [] } = await db.query(`select input_asset, output_asset, count(*)::int as swaps,
      sum(case when swapped_rune_e8 > 0 then swapped_rune_e8 else rune_value_e8 end)::text as rune_e8
    from financials_swap_candidates
    where started and status <> 'excluded'
      and first_seen_at >= $1::timestamptz and first_seen_at < $2::timestamptz
    group by input_asset, output_asset`, [iso(bounds.from), iso(bounds.to)]);
  const runePriceUsd = await readWindowRunePrice(db, bounds);
  return { ...base, availability: 'tracked', partial: bounds.to * 1000 > now,
    observedAt: new Date(now).toISOString(),
    ...buildChainFlows(rows.map(row => ({ inputAsset: row.input_asset, outputAsset: row.output_asset,
      runeE8: row.rune_e8, swaps: row.swaps })), { runePriceUsd }) };
}

/** Whether a stored closed-day row can be served without recomputing. */
export function financialChainFlowStoredState(computedAt, windowEndSeconds, now = Date.now()) {
  const computed = new Date(computedAt).getTime();
  if (!Number.isFinite(computed)) return { usable: false, final: false };
  const final = computed >= windowEndSeconds * 1000 + FINANCIAL_CHAIN_FLOW_SETTLE_MS;
  return { usable: final || now - computed < FINANCIAL_CHAIN_FLOW_RECHECK_MS, final };
}

async function readStoredChainFlows(db, day, bounds, now) {
  try {
    const { rows = [] } = await db.query(`select payload_json, computed_at from financials_chain_flow_days
      where day = $1::date and time_zone = $2 and window_start = $3::timestamptz and window_end = $4::timestamptz`,
    [day, bounds.timeZone || 'UTC', iso(bounds.from), iso(bounds.to)]);
    const row = rows[0];
    if (!row?.payload_json) return null;
    const state = financialChainFlowStoredState(row.computed_at, bounds.to, now);
    return state.usable ? { ...row.payload_json, stored: true, final: state.final } : null;
  } catch { return null; }
}

async function storeChainFlows(db, day, bounds, payload, now) {
  try {
    await db.query(`insert into financials_chain_flow_days (day, time_zone, window_start, window_end, payload_json, computed_at)
      values ($1::date, $2, $3::timestamptz, $4::timestamptz, $5::jsonb, $6::timestamptz)
      on conflict (day, time_zone) do update set window_start = excluded.window_start, window_end = excluded.window_end,
        payload_json = excluded.payload_json, computed_at = excluded.computed_at`,
    [day, bounds.timeZone || 'UTC', iso(bounds.from), iso(bounds.to), JSON.stringify(payload), new Date(now).toISOString()]);
    return true;
  } catch { return false; }
}

/** A closed day is computed once, stored, and served from its row afterwards. */
async function readClosedChainFlows(db, day, bounds, now) {
  const stored = await readStoredChainFlows(db, day, bounds, now);
  if (stored) return stored;
  const payload = await loadChainFlows(db, day, bounds, now);
  if (payload.availability !== 'tracked') return payload;
  const saved = await storeChainFlows(db, day, bounds, payload, now);
  return { ...payload, stored: saved, final: financialChainFlowStoredState(now, bounds.to, now).final };
}

/** Swap volume between chains for one local day, read from the saved ledger only.
 * Closed days come from their stored row; only the open day scans swaps, at
 * most once per cache window. */
export async function readFinancialChainFlows(day, options = {}) {
  const now = options.now?.() ?? Date.now();
  const bounds = financialCalendarWindow(day, now, options.timeZone || 'UTC');
  const db = options.client || await import('../db/pool.js');
  if (bounds.to * 1000 <= now) return readClosedChainFlows(db, day, bounds, now);
  if (options.cache === false) return loadChainFlows(db, day, bounds, now);
  let cache = cachesByDb.get(db);
  if (!cache) cachesByDb.set(db, cache = new Map());
  const key = `${day}|${bounds.timeZone || 'UTC'}|${bounds.from}|${bounds.to}`;
  const hit = cache.get(key);
  if (hit && now < hit.expiresAt) return structuredClone(await hit.value);
  const value = loadChainFlows(db, day, bounds, now);
  if (cache.size >= MAX_CACHE_ENTRIES) cache.delete(cache.keys().next().value);
  cache.set(key, { value, expiresAt: now + FINANCIAL_CHAIN_FLOW_OPEN_TTL_MS });
  try { return structuredClone(await value); }
  catch (failure) { cache.delete(key); throw failure; }
}

const previousDay = day => new Date(Date.parse(`${day}T00:00:00Z`) - 86400_000).toISOString().slice(0, 10);

/**
 * Day-close step for the Financials collector: stores the local day that just
 * ended for UTC and for every time zone visitors opened recently, and refreshes
 * stored days that are not final yet. Each call does a bounded amount of work.
 */
export async function refreshFinancialChainFlowDays(client, options = {}) {
  if (options.signal?.aborted) return { computed: 0 };
  const now = options.now?.() ?? Date.now();
  const limit = Math.max(1, Math.min(8, Number(options.limit) || 3));
  const targets = new Map();
  const add = (day, timeZone) => targets.set(`${day}|${timeZone}`, { day, timeZone });
  try {
    const zones = await client.query(`select distinct time_zone from financials_day_rankings
      where requested_at > $1::timestamptz - interval '14 days'`, [new Date(now).toISOString()]);
    for (const timeZone of new Set(['UTC', ...zones.rows.map(row => row.time_zone || 'UTC')])) {
      try { add(previousDay(financialLocalDay(now, timeZone)), timeZone); } catch { /* skip an unreadable zone */ }
    }
    const pending = await client.query(`select day::text, time_zone from financials_chain_flow_days
      where computed_at < window_end + interval '24 hours' and computed_at < $1::timestamptz - interval '1 hour'
      order by window_end desc limit $2`, [new Date(now).toISOString(), limit]);
    for (const row of pending.rows) add(row.day, row.time_zone || 'UTC');
  } catch { return { computed: 0 }; }

  let computed = 0;
  for (const { day, timeZone } of targets.values()) {
    if (computed >= limit || options.signal?.aborted) break;
    try {
      const bounds = financialCalendarWindow(day, now, timeZone);
      if (bounds.to * 1000 > now) continue;
      if (await readStoredChainFlows(client, day, bounds, now)) continue;
      const result = await readClosedChainFlows(client, day, bounds, now);
      if (result.stored) computed++;
    } catch { /* one bad day must not stop the others */ }
  }
  return { computed };
}
