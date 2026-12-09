/**
 * Runtime-neutral Midgard affiliate response parsers and chunked stats fetcher.
 * Shared by both backend ingestion jobs and the local Vite dev middleware so
 * frontend builds never import `backend/` dependencies.
 */

const DAY_SECONDS = 86_400;

export const HEAVY_STATS_CODES = Object.freeze(new Set(['t1', '-_', 'sto']));

export function utcDayFromUnix(unixSeconds) {
  const n = Number(unixSeconds);
  if (!Number.isFinite(n) || n <= 0) return '';
  return new Date(n * 1000).toISOString().slice(0, 10);
}

export function unixFromUtcDay(day) {
  const ms = Date.parse(`${day}T00:00:00Z`);
  return Number.isFinite(ms) ? Math.floor(ms / 1000) : 0;
}

export function addDaysUtc(day, delta) {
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
 * Sums hourly `/history/affiliate/stats?interval=hour` buckets for one UTC day
 * into a single canonical day interval accepted by `mergeMidgardRouteIntervals`.
 */
export function aggregateHourlyStatsToDayInterval(hourlyIntervals = [], dayStartUnix) {
  const byAffiliate = new Map();
  for (const iv of Array.isArray(hourlyIntervals) ? hourlyIntervals : []) {
    for (const item of Array.isArray(iv?.affiliates) ? iv.affiliates : []) {
      const routeKey = String(item?.affiliate ?? '').trim().toLowerCase();
      const cur = byAffiliate.get(routeKey) || { count: 0, volumeUsdE2: 0n };
      cur.count += Math.max(0, Math.trunc(Number(item?.count) || 0));
      const rawVol = String(item?.volumeUSD ?? '').trim();
      if (/^\d+$/.test(rawVol)) cur.volumeUsdE2 += BigInt(rawVol);
      byAffiliate.set(routeKey, cur);
    }
  }
  if (!byAffiliate.size) return [];
  return [{
    startTime: String(dayStartUnix),
    affiliates: [...byAffiliate.entries()].map(([affiliate, stats]) => ({
      affiliate,
      count: String(stats.count),
      volumeUSD: stats.volumeUsdE2.toString()
    }))
  }];
}

/**
 * Fetches `/history/affiliate/stats` for a single `thorname`, automatically
 * chunking into bounded 30-day windows for high-swap-count codes (or when a
 * full-range request times out on Midgard).
 */
export async function fetchMidgardAffiliateStatsAdaptive(fetcher, code, {
  totalDays = 90,
  todayUtc = undefined,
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
