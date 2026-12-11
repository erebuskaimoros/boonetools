/**
 * Backend Affiliate Bucket Top-10 Swaps Builder
 *
 * Ranks the top 10 swaps by THORChain liquidity fee (USD) for an affiliate
 * brand or code inside a clicked UTC `[D]` day, `[W]` Mon-Sun week, or `[M]`
 * calendar month bucket.
 *
 * Strategy:
 * 1. If the bucket is completely covered by our contiguous Postgres WS block
 *    ledger (`affiliates_ws_blocks`), rank directly in SQL (<25ms, 0 external
 *    HTTP calls) and join `financials_swap_candidates` for asset pairs.
 * 2. If the bucket spans older history plus a live WS-covered tail (e.g. the
 *    current UTC week/month), combine the instant Postgres WS tail with a
 *    bounded Midgard `/v2/actions` scan of the earlier portion.
 * 3. For purely historical buckets, scan Midgard `/v2/actions` (bounded to
 *    45 pages / 15s) and value TC fees with historical daily RUNE/USD prices
 *    from `affiliates_daily_network` so totals match the chart bars.
 * 4. Cache results in a bounded in-memory LRU with in-flight coalescing.
 */

import { fetchMidgard } from './midgard.js';
import { loadAffiliatesDailyNetwork } from './affiliates-store.js';
import {
  normalizeAffiliateCode,
  resolveAffiliateBrandMeta
} from '../../../shared/affiliates/catalog.js';
import {
  DEFAULT_MAX_MIDGARD_PAGES,
  DEFAULT_MIDGARD_TIME_BUDGET_MS,
  DEFAULT_TOP_SWAPS_LIMIT,
  fetchMidgardAffiliateSwapsInWindow,
  parseMidgardAffiliateSwapAction,
  rankTopAffiliateSwaps,
  resolveAffiliateSwapWindow
} from '../../../shared/affiliates/swaps.js';

const NS_PER_SECOND = 1_000_000_000n;
const CLOSED_CACHE_TTL_MS = 30 * 60_000;
const PARTIAL_CACHE_TTL_MS = 20_000;
const MAX_CACHE_ENTRIES = 256;
const MAX_ASSET_HYDRATIONS = 10;

const cache = new Map();
const inflight = new Map();

function round2(value) {
  const n = Number(value);
  return Number.isFinite(n) ? Math.round(n * 100) / 100 : null;
}

function round4(value) {
  const n = Number(value);
  return Number.isFinite(n) ? Math.round(n * 10_000) / 10_000 : null;
}

function rowDayKey(value) {
  if (!value) return '';
  if (value instanceof Date) return value.toISOString().slice(0, 10);
  return String(value).slice(0, 10);
}

function readCache(key, nowMs) {
  const entry = cache.get(key);
  if (!entry) return null;
  if (entry.expiresAt <= nowMs) {
    cache.delete(key);
    return null;
  }
  // Refresh LRU recency.
  cache.delete(key);
  cache.set(key, entry);
  return entry.value;
}

function writeCache(key, value, ttlMs, nowMs) {
  if (cache.has(key)) cache.delete(key);
  while (cache.size >= MAX_CACHE_ENTRIES) {
    const oldest = cache.keys().next().value;
    if (!oldest) break;
    cache.delete(oldest);
  }
  cache.set(key, { value, expiresAt: nowMs + ttlMs });
}

export function clearAffiliateSwapsCache() {
  cache.clear();
  inflight.clear();
}

async function loadExpectedSwapCount(client, codes, utcDays) {
  if (typeof client?.query !== 'function' || !codes.length || !utcDays.length) return null;
  try {
    const { rows } = await client.query(
      `select coalesce(sum(swap_count), 0)::bigint as total_swaps
       from affiliates_daily_routes
       where day = any($1::date[])
         and string_to_array(route_key, '/') && $2::text[]`,
      [utcDays, codes]
    );
    const total = Number(rows?.[0]?.total_swaps ?? NaN);
    return Number.isFinite(total) ? total : null;
  } catch {
    return null;
  }
}

/**
 * Checks whether `affiliates_ws_blocks` has contiguous complete coverage for all
 * or the trailing portion of `[fromSec, toSec)`.
 */
async function probeWsCoverage(client, fromSec, toSec) {
  if (typeof client?.query !== 'function') {
    return { full: false, tailStartSec: null, throughTime: null, throughHeight: null };
  }
  const fromNs = (BigInt(fromSec) * NS_PER_SECOND).toString();
  const toNs = (BigInt(toSec) * NS_PER_SECOND).toString();
  try {
    const { rows } = await client.query(
      `with in_span as (
         select height, block_time, block_time_ns
         from affiliates_ws_blocks
         where block_time_ns >= $1::bigint and block_time_ns < $2::bigint and complete
       ),
       bounds as (
         select min(height) as min_h, max(height) as max_h, count(*)::bigint as cnt,
                min(block_time_ns) as min_ns, max(block_time) as max_time
         from in_span
       ),
       prev_before as (
         select height, block_time_ns
         from affiliates_ws_blocks
         where block_time_ns < $1::bigint and complete
         order by height desc
         limit 1
       ),
       next_after as (
         select height, block_time_ns
         from affiliates_ws_blocks
         where block_time_ns >= $2::bigint and complete
         order by height asc
         limit 1
       )
       select
         b.min_h::text as min_h,
         b.max_h::text as max_h,
         b.cnt::text as cnt,
         b.min_ns::text as min_ns,
         b.max_time as max_time,
         p.height::text as prev_h,
         n.height::text as next_h
       from bounds b
       left join prev_before p on true
       left join next_after n on true`,
      [fromNs, toNs]
    );
    const row = rows?.[0];
    const minH = Number(row?.min_h);
    const maxH = Number(row?.max_h);
    const cnt = Number(row?.cnt || 0);
    if (!Number.isSafeInteger(minH) || !Number.isSafeInteger(maxH) || cnt <= 0) {
      return { full: false, tailStartSec: null, throughTime: null, throughHeight: null };
    }
    const contiguousInSpan = cnt === (maxH - minH + 1);
    const prevH = Number(row?.prev_h);
    const hasLeftBoundary = Number.isSafeInteger(prevH) && prevH === (minH - 1);
    const throughTime = row?.max_time instanceof Date
      ? row.max_time.toISOString()
      : (row?.max_time ? new Date(row.max_time).toISOString() : null);

    if (contiguousInSpan && hasLeftBoundary) {
      return {
        full: true,
        tailStartSec: fromSec,
        throughTime,
        throughHeight: maxH
      };
    }

    // For a multi-day bucket whose tail overlaps our contiguous WS window, find
    // the earliest UTC day start >= min_ns that has contiguous coverage to maxH.
    if (contiguousInSpan && row?.min_ns) {
      const minSec = Number(BigInt(row.min_ns) / NS_PER_SECOND);
      const nextUtcDayStart = (Math.floor(minSec / 86_400) + 1) * 86_400;
      if (nextUtcDayStart > fromSec && nextUtcDayStart < toSec) {
        return {
          full: false,
          tailStartSec: nextUtcDayStart,
          throughTime,
          throughHeight: maxH
        };
      }
    }

    return { full: false, tailStartSec: null, throughTime: null, throughHeight: null };
  } catch {
    return { full: false, tailStartSec: null, throughTime: null, throughHeight: null };
  }
}

async function queryWsTopAffiliateSwaps(client, {
  codes,
  fromSec,
  toSec,
  limit = DEFAULT_TOP_SWAPS_LIMIT
}) {
  const fromNs = (BigInt(fromSec) * NS_PER_SECOND).toString();
  const toNs = (BigInt(toSec) * NS_PER_SECOND).toString();

  const { rows } = await client.query(
    `with filtered as (
       select
         s.tx_id,
         s.height,
         s.block_time,
         s.route_key,
         s.volume_usd_e2,
         s.tc_fees_rune_e8,
         b.rune_price_usd_e8
       from affiliates_ws_block_swaps s
       join affiliates_ws_blocks b on b.height = s.height
       where s.block_time_ns >= $1::bigint
         and s.block_time_ns < $2::bigint
         and not s.fee_conversion_candidate
         and string_to_array(s.route_key, '/') && $3::text[]
     ),
     per_tx as (
       select
         tx_id,
         min(block_time) as first_time,
         max(block_time) as last_time,
         count(*)::integer as leg_count,
         (sum(volume_usd_e2)::numeric / 100.0) as volume_usd,
         (sum(tc_fees_rune_e8)::numeric / 1e8) as tc_fee_rune,
         (sum(tc_fees_rune_e8 * coalesce(rune_price_usd_e8, 0))::numeric / 1e16) as tc_fee_usd,
         string_agg(distinct route_key, ',' order by route_key) as affiliate_route
       from filtered
       group by tx_id
     ),
     ranked as (
       select
         *,
         count(*) over ()::bigint as total_tx_count
       from per_tx
       order by tc_fee_usd desc nulls last, tc_fee_rune desc nulls last, volume_usd desc nulls last, tx_id asc
       limit $4::integer
     ),
     fees as (
       select
         f.tx_id,
         (sum(f.fee_rune_e8)::numeric / 1e8) as aff_fee_rune,
         (sum(f.fee_usd_e2)::numeric / 100.0) as aff_fee_usd
       from affiliates_ws_block_fees f
       where f.tx_id in (select tx_id from ranked)
         and f.thorname = any($3::text[])
         and f.block_time_ns >= $1::bigint
         and f.block_time_ns < ($2::bigint + 86400000000000::bigint)
       group by f.tx_id
     )
     select
       r.tx_id,
       r.first_time,
       r.last_time,
       r.leg_count,
       r.volume_usd::double precision as volume_usd,
       r.tc_fee_rune::double precision as tc_fee_rune,
       r.tc_fee_usd::double precision as tc_fee_usd,
       r.affiliate_route,
       r.total_tx_count::bigint as total_tx_count,
       coalesce(f.aff_fee_rune, 0)::double precision as aff_fee_rune,
       coalesce(f.aff_fee_usd, 0)::double precision as aff_fee_usd,
       c.input_asset,
       c.output_asset,
       c.streaming
     from ranked r
     left join fees f on f.tx_id = r.tx_id
     left join financials_swap_candidates c on c.tx_id = r.tx_id
     order by r.tc_fee_usd desc nulls last, r.tc_fee_rune desc nulls last, r.volume_usd desc nulls last, r.tx_id asc`,
    [fromNs, toNs, codes, limit]
  );

  const scannedSwaps = Number(rows?.[0]?.total_tx_count || 0);
  const swaps = (rows || []).map((row) => {
    const volumeUsd = Number(row.volume_usd);
    const tcFeeUsd = Number(row.tc_fee_usd);
    const tcFeeRune = Number(row.tc_fee_rune);
    const affFeeUsd = Number(row.aff_fee_usd);
    const affFeeRune = Number(row.aff_fee_rune);
    const ts = row.first_time instanceof Date
      ? row.first_time.toISOString()
      : new Date(row.first_time).toISOString();
    return {
      tx_id: String(row.tx_id || '').toUpperCase(),
      timestamp: ts,
      day: ts.slice(0, 10),
      input_asset: String(row.input_asset || '').toUpperCase(),
      output_asset: String(row.output_asset || '').toUpperCase(),
      volume_usd: round2(volumeUsd),
      tc_fee_usd: round2(tcFeeUsd),
      tc_fee_rune: round4(tcFeeRune),
      tc_fee_bps: Number.isFinite(volumeUsd) && volumeUsd > 0 && Number.isFinite(tcFeeUsd)
        ? round2((tcFeeUsd / volumeUsd) * 10_000)
        : null,
      affiliate_fee_usd: round2(affFeeUsd),
      affiliate_fee_rune: round4(affFeeRune),
      affiliate_fee_bps: Number.isFinite(volumeUsd) && volumeUsd > 0 && Number.isFinite(affFeeUsd)
        ? round2((affFeeUsd / volumeUsd) * 10_000)
        : 0,
      affiliate_route: String(row.affiliate_route || ''),
      streaming: Boolean(row.streaming || Number(row.leg_count || 0) > 1),
      source: 'thorchain-block-swaps'
    };
  });

  return { swaps, scannedSwaps };
}

async function hydrateMissingAssetPairs(swaps, {
  client,
  fetcher,
  runePriceByDay,
  fallbackRunePriceUsd
}) {
  const missing = swaps.filter((row) => (!row.input_asset || !row.output_asset) && !row.tx_id.startsWith('SYNTH:'));
  if (!missing.length || typeof fetcher !== 'function') return swaps;

  const targets = missing.slice(0, MAX_ASSET_HYDRATIONS);
  const byTx = new Map();
  await Promise.all(targets.map(async (row) => {
    try {
      const payload = await fetcher(`/actions?txid=${encodeURIComponent(row.tx_id)}&limit=5`, {
        cooldownClient: client,
        timeoutMs: 8_000,
        validateResponse: (_path, data) => !Array.isArray(data?.actions)
      });
      const actions = Array.isArray(payload?.actions) ? payload.actions : [];
      for (const action of actions) {
        const parsed = parseMidgardAffiliateSwapAction(action, {
          runePriceByDay,
          fallbackRunePriceUsd
        });
        if (parsed && parsed.tx_id === row.tx_id) {
          byTx.set(row.tx_id, parsed);
          break;
        }
      }
    } catch {
      // Best-effort asset pair hydration; keep exact WS numbers even if Midgard is busy.
    }
  }));

  if (!byTx.size) return swaps;
  return swaps.map((row) => {
    const match = byTx.get(row.tx_id);
    if (!match) return row;
    return {
      ...row,
      input_asset: row.input_asset || match.input_asset,
      output_asset: row.output_asset || match.output_asset,
      streaming: row.streaming || match.streaming
    };
  });
}

export async function buildAffiliateBucketSwaps(client, {
  affiliate,
  viewMode = 'brand',
  period = 'day',
  start,
  limit = DEFAULT_TOP_SWAPS_LIMIT
} = {}, options = {}) {
  const nowMs = typeof options.now === 'function'
    ? Number(options.now())
    : options.now instanceof Date
      ? options.now.getTime()
      : Number(options.now || Date.now());

  const window = resolveAffiliateSwapWindow(period, start, nowMs);
  const isBrand = viewMode !== 'code';
  const normalized = normalizeAffiliateCode(affiliate);
  const brandMeta = isBrand ? resolveAffiliateBrandMeta(normalized) : null;
  const codes = isBrand && brandMeta ? brandMeta.codes : [normalized];
  const resolvedLimit = Math.max(1, Math.min(25, Math.trunc(Number(limit) || DEFAULT_TOP_SWAPS_LIMIT)));

  const useCache = options.cache !== false;
  const cacheKey = `${isBrand ? 'brand' : 'code'}|${normalized}|${window.period}|${window.start}|${resolvedLimit}`;
  if (useCache) {
    const cached = readCache(cacheKey, nowMs);
    if (cached) return cached;
    const pending = inflight.get(cacheKey);
    if (pending) return pending;
  }

  const run = async () => {
    const swapDays = await (options.loadNetwork || loadAffiliatesDailyNetwork)(client);
    const runePriceByDay = new Map();
    let fallbackRunePriceUsd = null;
    for (const row of Array.isArray(swapDays) ? swapDays : []) {
      const price = Number(row?.rune_price_usd);
      if (Number.isFinite(price) && price > 0) {
        runePriceByDay.set(rowDayKey(row.day), price);
        fallbackRunePriceUsd = price;
      }
    }

    const expectedSwaps = await (options.loadExpectedSwaps || loadExpectedSwapCount)(client, codes, window.utcDays);
    const fetcher = options.fetchMidgard || fetchMidgard;
    const wsProbe = options.useWs === false
      ? { full: false, tailStartSec: null, throughTime: null, throughHeight: null }
      : await (options.probeWs || probeWsCoverage)(client, window.from, window.to);

    let swaps = [];
    let scannedSwaps = 0;
    let pages = 0;
    let complete = true;
    let partialScan = false;
    let earliestScannedAt = null;
    let source = 'midgard-actions';

    if (wsProbe.full) {
      source = 'thorchain-block-swaps';
      const wsResult = await (options.queryWsSwaps || queryWsTopAffiliateSwaps)(client, {
        codes,
        fromSec: window.from,
        toSec: window.to,
        limit: resolvedLimit
      });
      swaps = await hydrateMissingAssetPairs(wsResult.swaps, {
        client,
        fetcher,
        runePriceByDay,
        fallbackRunePriceUsd
      });
      scannedSwaps = wsResult.scannedSwaps;
    } else if (wsProbe.tailStartSec && wsProbe.tailStartSec > window.from && wsProbe.tailStartSec < window.to) {
      source = 'hybrid-ws+midgard';
      const [wsResult, midgardResult] = await Promise.all([
        (options.queryWsSwaps || queryWsTopAffiliateSwaps)(client, {
          codes,
          fromSec: wsProbe.tailStartSec,
          toSec: window.to,
          limit: resolvedLimit
        }),
        fetchMidgardAffiliateSwapsInWindow({
          fetchMidgard: (path) => fetcher(path, {
            cooldownClient: client,
            timeoutMs: 20_000,
            validateResponse: (_p, data) => !Array.isArray(data?.actions)
          }),
          codes,
          fromSec: window.from,
          toSec: wsProbe.tailStartSec,
          runePriceByDay,
          fallbackRunePriceUsd,
          limit: resolvedLimit,
          maxPages: options.maxPages ?? DEFAULT_MAX_MIDGARD_PAGES,
          timeBudgetMs: options.timeBudgetMs ?? DEFAULT_MIDGARD_TIME_BUDGET_MS,
          now: options.now || Date.now
        })
      ]);
      const hydratedWs = await hydrateMissingAssetPairs(wsResult.swaps, {
        client,
        fetcher,
        runePriceByDay,
        fallbackRunePriceUsd
      });
      swaps = rankTopAffiliateSwaps([...hydratedWs, ...midgardResult.swaps], resolvedLimit);
      scannedSwaps = wsResult.scannedSwaps + midgardResult.scannedSwaps;
      pages = midgardResult.pages;
      complete = midgardResult.complete;
      partialScan = midgardResult.partialScan;
      earliestScannedAt = midgardResult.earliestScannedAt;
    } else {
      const midgardResult = await fetchMidgardAffiliateSwapsInWindow({
        fetchMidgard: (path) => fetcher(path, {
          cooldownClient: client,
          timeoutMs: 20_000,
          validateResponse: (_p, data) => !Array.isArray(data?.actions)
        }),
        codes,
        fromSec: window.from,
        toSec: window.to,
        runePriceByDay,
        fallbackRunePriceUsd,
        limit: resolvedLimit,
        maxPages: options.maxPages ?? DEFAULT_MAX_MIDGARD_PAGES,
        timeBudgetMs: options.timeBudgetMs ?? DEFAULT_MIDGARD_TIME_BUDGET_MS,
        now: options.now || Date.now
      });
      swaps = midgardResult.swaps;
      scannedSwaps = midgardResult.scannedSwaps;
      pages = midgardResult.pages;
      complete = midgardResult.complete;
      partialScan = midgardResult.partialScan;
      earliestScannedAt = midgardResult.earliestScannedAt;
    }

    const result = {
      affiliate: normalized,
      view_mode: isBrand ? 'brand' : 'code',
      codes,
      period: window.period,
      start: window.start,
      end_day: window.endDay,
      window_from: window.windowFrom,
      window_to: window.windowTo,
      partial: window.partial,
      source,
      complete,
      partial_scan: partialScan,
      scanned_swaps: scannedSwaps,
      expected_swaps: expectedSwaps !== null ? Math.max(expectedSwaps, scannedSwaps) : scannedSwaps,
      pages,
      earliest_scanned_at: earliestScannedAt,
      as_of: wsProbe.throughTime || new Date(nowMs).toISOString(),
      through_height: wsProbe.throughHeight ?? null,
      swaps
    };

    if (useCache) {
      const ttl = window.partial || partialScan ? PARTIAL_CACHE_TTL_MS : CLOSED_CACHE_TTL_MS;
      writeCache(cacheKey, result, ttl, nowMs);
    }
    return result;
  };

  if (!useCache) return run();
  const promise = run().finally(() => inflight.delete(cacheKey));
  inflight.set(cacheKey, promise);
  return promise;
}
