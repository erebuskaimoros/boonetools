import { fetchMidgard } from './midgard.js';
import {
  loadCompletedAffiliateRouteDays,
  saveAffiliatesDailyFees,
  saveAffiliatesDailyNetwork,
  saveAffiliatesDailyRoutes,
  updateAffiliatesSyncState
} from './affiliates-store.js';

const DAY_SECONDS = 86_400;
const DEFAULT_HISTORY_DAYS = 365;
const DEFAULT_SCHEDULED_DAY_BATCH = 4;
const DEFAULT_BACKFILL_DAY_BATCH = 30;
const MIDGARD_ROUTE_TIMEOUT_MS = 45_000;

function utcDayFromUnix(unixSeconds) {
  const n = Number(unixSeconds);
  if (!Number.isFinite(n) || n <= 0) return '';
  return new Date(n * 1000).toISOString().slice(0, 10);
}

function unixFromUtcDay(day) {
  const ms = Date.parse(`${day}T00:00:00Z`);
  return Number.isFinite(ms) ? Math.floor(ms / 1000) : 0;
}

function addDaysUtc(day, delta) {
  const unix = unixFromUtcDay(day);
  return unix > 0 ? utcDayFromUnix(unix + delta * DAY_SECONDS) : '';
}

function cleanIntString(value, fallback = '0') {
  const normalized = String(value ?? '').trim();
  return /^\d+$/.test(normalized) ? normalized : fallback;
}

function positivePrice(value) {
  const num = Number(value);
  return Number.isFinite(num) && num > 0 ? num : null;
}

export function parseMidgardSwapsNetworkRows(payload, todayUtc, nowIso) {
  const intervals = Array.isArray(payload?.intervals) ? payload.intervals : [];
  const sealBefore = addDaysUtc(todayUtc, -1);
  return intervals.map((item) => {
    const day = utcDayFromUnix(item?.startTime);
    if (!day) return null;
    const partial = day >= todayUtc;
    const runePriceUsd = positivePrice(item?.runePriceUSD);
    return {
      day,
      total_volume_usd_e2: cleanIntString(item?.totalVolumeUSD, null),
      total_fees_rune_e8: cleanIntString(item?.totalFees, null),
      total_swaps: Math.max(0, Math.trunc(Number(item?.totalCount) || 0)),
      rune_price_usd: runePriceUsd,
      partial,
      completed_at: !partial && day < sealBefore && runePriceUsd !== null ? nowIso : null
    };
  }).filter(Boolean);
}

export function parseMidgardAffiliateFeeRows(payload, todayUtc, nowIso) {
  const intervals = Array.isArray(payload?.intervals) ? payload.intervals : [];
  const sealBefore = addDaysUtc(todayUtc, -1);
  const rows = [];
  for (const item of intervals) {
    const day = utcDayFromUnix(item?.startTime);
    if (!day) continue;
    const partial = day >= todayUtc;
    const completedAt = !partial && day < sealBefore ? nowIso : null;
    for (const entry of Array.isArray(item?.thornames) ? item.thornames : []) {
      const thorname = String(entry?.thorname || '').trim().toLowerCase();
      if (!thorname) continue;
      rows.push({
        day,
        thorname,
        fee_count: Math.max(0, Math.trunc(Number(entry?.count) || 0)),
        affiliate_fees_rune_e8: cleanIntString(entry?.volume, '0'),
        affiliate_fees_usd_e2: cleanIntString(entry?.volumeUSD, '0'),
        partial,
        completed_at: completedAt
      });
    }
  }
  return rows;
}

export function mergeMidgardRouteIntervals({
  statsIntervals = [],
  earningsIntervals = [],
  runePriceByDay = new Map(),
  todayUtc,
  nowIso
}) {
  const sealBefore = addDaysUtc(todayUtc, -1);
  const byKey = new Map();

  function ensure(day, routeKey) {
    const k = `${day}::${routeKey}`;
    let row = byKey.get(k);
    if (!row) {
      row = {
        day,
        route_key: routeKey,
        swap_count: 0,
        volume_usd_e2: null,
        tc_fees_rune_e8: null,
        rune_price_usd: runePriceByDay.get(day) ?? null,
        partial: day >= todayUtc,
        completed_at: null
      };
      byKey.set(k, row);
    }
    return row;
  }

  for (const iv of Array.isArray(statsIntervals) ? statsIntervals : []) {
    const day = utcDayFromUnix(iv?.startTime);
    if (!day) continue;
    for (const item of Array.isArray(iv?.affiliates) ? iv.affiliates : []) {
      const routeKey = String(item?.affiliate ?? '').trim().toLowerCase();
      const row = ensure(day, routeKey);
      row.swap_count = Math.max(row.swap_count, Math.max(0, Math.trunc(Number(item?.count) || 0)));
      row.volume_usd_e2 = cleanIntString(item?.volumeUSD, '0');
    }
  }

  for (const iv of Array.isArray(earningsIntervals) ? earningsIntervals : []) {
    const day = utcDayFromUnix(iv?.startTime);
    if (!day) continue;
    for (const item of Array.isArray(iv?.affiliates) ? iv.affiliates : []) {
      const routeKey = String(item?.affiliate ?? '').trim().toLowerCase();
      const row = ensure(day, routeKey);
      row.swap_count = Math.max(row.swap_count, Math.max(0, Math.trunc(Number(item?.count) || 0)));
      row.tc_fees_rune_e8 = cleanIntString(item?.earningsRUNE, '0');
    }
  }

  const out = [];
  for (const row of byKey.values()) {
    if (!row.partial && row.day < sealBefore && row.volume_usd_e2 !== null && row.tc_fees_rune_e8 !== null) {
      row.completed_at = nowIso;
    }
    out.push(row);
  }
  return out;
}

/**
 * Bounded per-day Midgard ingestion for Affiliates.
 *
 * 1. Always fetches 400d of `/history/affiliate` (affiliate fees) and
 *    `/history/swaps` (network volume/fees + daily RUNE/USD price) — ~250ms each.
 * 2. Refreshes mutable UTC days (today + yesterday) plus a bounded newest-first
 *    batch of unsealed historical days 1 day at a time on `/history/affiliate/stats`
 *    and `/history/affiliate/earnings` so Midgard never hits upstream timeouts.
 */
export async function ingestAffiliatesHistory(client, options = {}) {
  const nowDate = options.now instanceof Date ? options.now : new Date(options.now || Date.now());
  const nowIso = nowDate.toISOString();
  const todayUtc = nowIso.slice(0, 10);
  const fetcher = options.fetchMidgard || fetchMidgard;
  const historyDays = Math.max(7, Math.min(400, Number(options.historyDays) || DEFAULT_HISTORY_DAYS));
  const maxRouteDays = Math.max(
    2,
    Number(options.maxRouteDays) || (options.full ? DEFAULT_BACKFILL_DAY_BATCH : DEFAULT_SCHEDULED_DAY_BATCH)
  );

  const [swapsPayload, feesPayload] = await Promise.all([
    fetcher(`/history/swaps?interval=day&count=${historyDays}`, {
      cooldownClient: client,
      timeoutMs: 25_000,
      validateResponse: (_path, data) => !Array.isArray(data?.intervals)
    }),
    fetcher(`/history/affiliate?interval=day&count=${historyDays}`, {
      cooldownClient: client,
      timeoutMs: 25_000,
      validateResponse: (_path, data) => !Array.isArray(data?.intervals)
    })
  ]);

  const networkRows = parseMidgardSwapsNetworkRows(swapsPayload, todayUtc, nowIso);
  const feeRows = parseMidgardAffiliateFeeRows(feesPayload, todayUtc, nowIso);
  const runePriceByDay = new Map(
    networkRows.filter((row) => row.rune_price_usd > 0).map((row) => [row.day, row.rune_price_usd])
  );

  await (options.saveNetwork || saveAffiliatesDailyNetwork)(client, networkRows);
  await (options.saveFees || saveAffiliatesDailyFees)(client, feeRows);

  const completedRouteDays = await (options.loadCompletedRouteDays || loadCompletedAffiliateRouteDays)(client);
  const candidateDays = [];
  for (let offset = 0; offset < historyDays; offset += 1) {
    const day = addDaysUtc(todayUtc, -offset);
    if (!day) continue;
    // Always refresh today (offset 0) and yesterday (offset 1); backfill missing older days newest-first.
    if (offset <= 1 || !completedRouteDays.has(day)) {
      candidateDays.push(day);
    }
    if (candidateDays.length >= maxRouteDays) break;
  }

  let routeDaysUpdated = 0;
  let routeRowsSaved = 0;
  const errors = [];

  for (const day of candidateDays) {
    const from = unixFromUtcDay(day);
    const to = from + DAY_SECONDS;
    try {
      const [stats, earnings] = await Promise.all([
        fetcher(`/history/affiliate/stats?interval=day&from=${from}&to=${to}`, {
          cooldownClient: client,
          timeoutMs: MIDGARD_ROUTE_TIMEOUT_MS,
          validateResponse: (_path, data) => !Array.isArray(data)
        }),
        fetcher(`/history/affiliate/earnings?interval=day&from=${from}&to=${to}`, {
          cooldownClient: client,
          timeoutMs: MIDGARD_ROUTE_TIMEOUT_MS,
          validateResponse: (_path, data) => !Array.isArray(data)
        })
      ]);
      const merged = mergeMidgardRouteIntervals({
        statsIntervals: stats,
        earningsIntervals: earnings,
        runePriceByDay,
        todayUtc,
        nowIso
      });
      if (merged.length) {
        routeRowsSaved += await (options.saveRoutes || saveAffiliatesDailyRoutes)(client, merged);
      }
      routeDaysUpdated += 1;
    } catch (failure) {
      errors.push(`${day}: ${failure?.message || String(failure)}`);
    }
  }

  const firstDay = networkRows[0]?.day || null;
  const lastDay = networkRows.at(-1)?.day || todayUtc;
  const lastCompletedDay = addDaysUtc(todayUtc, -2);
  await (options.updateState || updateAffiliatesSyncState)(client, {
    firstDay,
    lastDay,
    lastCompletedDay,
    lastError: errors[0] || '',
    stats: {
      network_days: networkRows.length,
      fee_rows: feeRows.length,
      route_days_updated: routeDaysUpdated,
      route_rows_saved: routeRowsSaved,
      completed_route_days: completedRouteDays.size + Math.max(0, routeDaysUpdated - 2),
      last_run_at: nowIso
    }
  });

  return {
    networkDays: networkRows.length,
    feeRows: feeRows.length,
    routeDaysUpdated,
    routeRowsSaved,
    errors
  };
}

export const HEAVY_STATS_CODES = Object.freeze(new Set(['t1', '-_', 'sto']));

/**
 * Fetches `/history/affiliate/stats` for a single `thorname`, automatically
 * chunking into bounded 30-day windows for high-swap-count codes (or when a
 * full-range request times out on Midgard).
 */
export async function fetchMidgardAffiliateStatsAdaptive(fetcher, code, {
  totalDays = 90,
  todayUtc,
  chunkDays = 30,
  timeoutMs = 35_000,
  cooldownClient = undefined
} = {}) {
  const normalized = String(code || '').trim().toLowerCase();
  const q = encodeURIComponent(normalized);
  const days = Math.max(1, Math.min(400, Math.trunc(Number(totalDays) || 90)));
  const useChunkedFirst = HEAVY_STATS_CODES.has(normalized) && days > chunkDays;

  if (!useChunkedFirst) {
    try {
      const single = await fetcher(`/history/affiliate/stats?interval=day&count=${days}&thorname=${q}`, {
        cooldownClient,
        timeoutMs: Math.min(timeoutMs, 28_000),
        validateResponse: (_path, data) => !Array.isArray(data)
      });
      if (Array.isArray(single)) return { intervals: single, complete: true };
    } catch {
      if (days <= chunkDays) return { intervals: [], complete: false };
    }
  }

  const endUnix = unixFromUtcDay(todayUtc || new Date().toISOString().slice(0, 10)) + DAY_SECONDS;
  const intervals = [];
  let complete = true;

  for (let offset = 0; offset < days; offset += chunkDays) {
    const span = Math.min(chunkDays, days - offset);
    const to = endUnix - (offset * DAY_SECONDS);
    const from = to - (span * DAY_SECONDS);
    try {
      const chunk = await fetcher(
        `/history/affiliate/stats?interval=day&from=${from}&to=${to}&thorname=${q}`,
        {
          cooldownClient,
          timeoutMs,
          validateResponse: (_path, data) => !Array.isArray(data)
        }
      );
      if (Array.isArray(chunk)) intervals.push(...chunk);
      else complete = false;
    } catch {
      complete = false;
    }
  }

  return { intervals, complete };
}

/**
 * Fetches full single-affiliate (or multi-code brand) daily history from
 * Midgard using indexed `thorname=` queries, with automatic 30-day chunking
 * for high-volume codes (`t1`, `-_`, `sto`).
 */
export async function fetchSingleAffiliateSeriesFromMidgard(codes = [], options = {}) {
  const fetcher = options.fetchMidgard || fetchMidgard;
  const count = Math.max(30, Math.min(400, Number(options.count) || 400));
  const nowDate = options.now instanceof Date ? options.now : new Date(options.now || Date.now());
  const nowIso = nowDate.toISOString();
  const todayUtc = nowIso.slice(0, 10);
  const runePriceByDay = options.runePriceByDay instanceof Map ? options.runePriceByDay : new Map();

  const normalizedCodes = [...new Set(codes.map((c) => String(c || '').trim().toLowerCase()).filter(Boolean))];
  const routeMap = new Map();
  const feeMap = new Map();

  for (const code of normalizedCodes) {
    const q = encodeURIComponent(code);
    const [statsResult, earnings, fees] = await Promise.all([
      fetchMidgardAffiliateStatsAdaptive(fetcher, code, {
        totalDays: count,
        todayUtc,
        cooldownClient: options.cooldownClient
      }),
      fetcher(`/history/affiliate/earnings?interval=day&count=${count}&thorname=${q}`, {
        cooldownClient: options.cooldownClient,
        timeoutMs: 25_000,
        validateResponse: (_path, data) => !Array.isArray(data)
      }),
      fetcher(`/history/affiliate?interval=day&count=${count}&thorname=${q}`, {
        cooldownClient: options.cooldownClient,
        timeoutMs: 15_000,
        validateResponse: (_path, data) => !Array.isArray(data?.intervals)
      })
    ]);

    for (const row of mergeMidgardRouteIntervals({
      statsIntervals: statsResult.intervals,
      earningsIntervals: earnings,
      runePriceByDay,
      todayUtc,
      nowIso
    })) {
      routeMap.set(`${row.day}::${row.route_key}`, row);
    }

    for (const row of parseMidgardAffiliateFeeRows(fees, todayUtc, nowIso)) {
      feeMap.set(`${row.day}::${row.thorname}`, row);
    }
  }

  return {
    routeRows: [...routeMap.values()],
    feeRows: [...feeMap.values()]
  };
}
