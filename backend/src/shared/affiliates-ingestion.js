import { fetchMidgard } from './midgard.js';
import {
  HEAVY_STATS_CODES,
  addDaysUtc,
  aggregateHourlyStatsToDayInterval,
  fetchMidgardAffiliateStatsAdaptive,
  mergeMidgardRouteIntervals,
  parseMidgardAffiliateFeeRows,
  parseMidgardSwapsNetworkRows,
  unixFromUtcDay
} from '../../../shared/affiliates/ingestion.js';
import {
  loadCompletedAffiliateRouteDays,
  saveAffiliatesDailyFees,
  saveAffiliatesDailyNetwork,
  saveAffiliatesDailyRoutes,
  updateAffiliatesSyncState
} from './affiliates-store.js';

export {
  HEAVY_STATS_CODES,
  aggregateHourlyStatsToDayInterval,
  fetchMidgardAffiliateStatsAdaptive,
  mergeMidgardRouteIntervals,
  parseMidgardAffiliateFeeRows,
  parseMidgardSwapsNetworkRows
};

const DAY_SECONDS = 86_400;
const STATS_CHUNK_SECONDS = 6 * 3_600;
const DEFAULT_HISTORY_DAYS = 365;
const DEFAULT_SCHEDULED_DAY_BATCH = 4;
const DEFAULT_BACKFILL_DAY_BATCH = 30;
const MIDGARD_ROUTE_TIMEOUT_MS = 45_000;

/**
 * Bounded per-day Midgard ingestion for Affiliates.
 *
 * 1. Always fetches 365d of `/history/affiliate` (affiliate fees) and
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

  const nowCeilHour = Math.ceil(nowDate.getTime() / 3_600_000) * 3_600;

  for (const day of candidateDays) {
    const from = unixFromUtcDay(day);
    const to = from + DAY_SECONDS;
    let earnings = [];
    let stats = [];
    let dayHadError = false;
    try {
      earnings = await fetcher(`/history/affiliate/earnings?interval=day&from=${from}&to=${to}`, {
        cooldownClient: client,
        timeoutMs: MIDGARD_ROUTE_TIMEOUT_MS,
        validateResponse: (_path, data) => !Array.isArray(data)
      });
    } catch (failure) {
      dayHadError = true;
      errors.push(`${day} earnings: ${failure?.message || String(failure)}`);
    }
    try {
      // Fetch all-affiliate stats in 6-hour hourly chunks (~3-4s each) so busy
      // days never hit Liquify's 60s upstream timeout on full-day scans.
      const statsEnd = day >= todayUtc ? Math.min(to, Math.max(from + 3_600, nowCeilHour)) : to;
      const hourlyBuckets = [];
      for (let chunkFrom = from; chunkFrom < statsEnd; chunkFrom += STATS_CHUNK_SECONDS) {
        const chunkTo = Math.min(statsEnd, chunkFrom + STATS_CHUNK_SECONDS);
        const chunk = await fetcher(`/history/affiliate/stats?interval=hour&from=${chunkFrom}&to=${chunkTo}`, {
          cooldownClient: client,
          timeoutMs: MIDGARD_ROUTE_TIMEOUT_MS,
          validateResponse: (_path, data) => !Array.isArray(data)
        });
        if (Array.isArray(chunk)) hourlyBuckets.push(...chunk);
      }
      stats = aggregateHourlyStatsToDayInterval(hourlyBuckets, from);
    } catch (failure) {
      dayHadError = true;
      errors.push(`${day} stats: ${failure?.message || String(failure)}`);
    }
    if (stats.length || earnings.length) {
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
      if (!dayHadError) routeDaysUpdated += 1;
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
        timeoutMs: 30_000,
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
