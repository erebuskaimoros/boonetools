import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { createProviderServices } from '../shared/provider-services.js';
import { requestFromProviders } from '../shared/provider-client.js';
import {
  ZERO_FEE_DISCOVERY_CODES,
  resolveAffiliateBrandMeta
} from '../shared/affiliates/catalog.js';
import {
  buildAffiliateDailySeriesPayload,
  buildAffiliatesReadModelPayload
} from '../shared/affiliates/model.js';
import {
  HEAVY_STATS_CODES,
  fetchMidgardAffiliateStatsAdaptive,
  mergeMidgardRouteIntervals,
  parseMidgardAffiliateFeeRows,
  parseMidgardSwapsNetworkRows
} from '../shared/affiliates/ingestion.js';
import {
  DEFAULT_MAX_MIDGARD_PAGES,
  DEFAULT_TOP_SWAPS_LIMIT,
  fetchMidgardAffiliateSwapsInWindow,
  resolveAffiliateSwapWindow
} from '../shared/affiliates/swaps.js';
import { createDevDataCache } from './dev-data-cache.mjs';

const REFRESH_TTL_MS = 10 * 60_000;
const TOP_CODES_LIMIT = 28;
const CODE_CONCURRENCY = 4;

async function mapWithConcurrency(items, limit, worker) {
  const results = new Array(items.length);
  let cursor = 0;
  async function run() {
    while (cursor < items.length) {
      const idx = cursor++;
      results[idx] = await worker(items[idx], idx);
    }
  }
  await Promise.all(
    Array.from({ length: Math.min(items.length, Math.max(1, limit)) }, run)
  );
  return results;
}

export function createAffiliatesDevPlugin() {
  const request = createProviderServices({ transport: requestFromProviders });
  const cacheHelper = createDevDataCache('affiliates/state-v2.json', {
    validate: (data) => Boolean(data && typeof data === 'object' && Array.isArray(data.routeRows))
  });

  let state = null;
  let summaryInflight = null;
  const codeInflight = new Map();
  const swapsCache = new Map();

  function fetchMidgardJson(routePath, timeoutMs = 30_000) {
    return request('midgard', routePath, {
      timeoutMs,
      headers: { Accept: 'application/json', 'x-client-id': 'BooneTools-Affiliates-Dev' }
    });
  }

  async function loadCacheFromDisk() {
    if (state) return state;
    try {
      const file = await cacheHelper.prepare();
      const raw = await readFile(file, 'utf8');
      const parsed = JSON.parse(raw);
      if (parsed && Array.isArray(parsed.routeRows) && Array.isArray(parsed.feeRows)) {
        state = {
          updatedAt: Number(parsed.updatedAt) || 0,
          hydratedDepth: new Map(
            Array.isArray(parsed.hydratedDepth)
              ? parsed.hydratedDepth
              : (Array.isArray(parsed.hydratedCodes) ? parsed.hydratedCodes.map((c) => [c, 400]) : [])
          ),
          swapDays: Array.isArray(parsed.swapDays) ? parsed.swapDays : [],
          feeRows: parsed.feeRows,
          routeRows: parsed.routeRows
        };
        return state;
      }
    } catch {
      // Cold cache starts fresh.
    }
    state = {
      updatedAt: 0,
      hydratedDepth: new Map(),
      swapDays: [],
      feeRows: [],
      routeRows: []
    };
    return state;
  }

  async function persistCacheToDisk() {
    if (!state) return;
    try {
      const file = await cacheHelper.prepare();
      await mkdir(path.dirname(file), { recursive: true });
      const tmp = `${file}.tmp`;
      await writeFile(tmp, JSON.stringify({
        updatedAt: state.updatedAt,
        hydratedDepth: [...state.hydratedDepth.entries()],
        swapDays: state.swapDays,
        feeRows: state.feeRows,
        routeRows: state.routeRows
      }), 'utf8');
      await rename(tmp, file);
    } catch {
      // Best-effort dev cache persistence.
    }
  }

  function mergeIntoState({ swapDays, feeRows, routeRows, hydratedEntries = [] }) {
    if (Array.isArray(swapDays) && swapDays.length) {
      const byDay = new Map(state.swapDays.map((r) => [r.day, r]));
      for (const row of swapDays) byDay.set(row.day, row);
      state.swapDays = [...byDay.values()].sort((a, b) => a.day.localeCompare(b.day));
    }
    if (Array.isArray(feeRows) && feeRows.length) {
      const byKey = new Map(state.feeRows.map((r) => [`${r.day}::${r.thorname}`, r]));
      for (const row of feeRows) byKey.set(`${row.day}::${row.thorname}`, row);
      state.feeRows = [...byKey.values()];
    }
    if (Array.isArray(routeRows) && routeRows.length) {
      const byKey = new Map(state.routeRows.map((r) => [`${r.day}::${r.route_key}`, r]));
      for (const row of routeRows) {
        const key = `${row.day}::${row.route_key}`;
        const prev = byKey.get(key);
        byKey.set(key, prev ? {
          ...prev,
          ...row,
          swap_count: Math.max(prev.swap_count || 0, row.swap_count || 0),
          volume_usd_e2: row.volume_usd_e2 ?? prev.volume_usd_e2,
          tc_fees_rune_e8: row.tc_fees_rune_e8 ?? prev.tc_fees_rune_e8,
          rune_price_usd: row.rune_price_usd ?? prev.rune_price_usd
        } : row);
      }
      state.routeRows = [...byKey.values()];
    }
    for (const [code, depth] of hydratedEntries) {
      if (!code) continue;
      const key = String(code).toLowerCase();
      state.hydratedDepth.set(key, Math.max(state.hydratedDepth.get(key) || 0, Number(depth) || 0));
    }
  }

  async function hydrateCode(code, { count = 400, force = false } = {}) {
    const normalized = String(code || '').trim().toLowerCase();
    if (!normalized) return;
    await loadCacheFromDisk();
    const existingDepth = state.hydratedDepth.get(normalized) || 0;
    if (!force && existingDepth >= count) return;
    const inflightKey = `${normalized}:${count}`;
    if (codeInflight.has(inflightKey)) return codeInflight.get(inflightKey);

    const task = (async () => {
      const nowIso = new Date().toISOString();
      const todayUtc = nowIso.slice(0, 10);
      const q = encodeURIComponent(normalized);
      const runePriceByDay = new Map(
        state.swapDays.filter((r) => Number(r.rune_price_usd) > 0).map((r) => [r.day, Number(r.rune_price_usd)])
      );
      const adapterFetcher = (routePath, opts = {}) => fetchMidgardJson(routePath, opts.timeoutMs || 35_000);
      const [statsResult, earnings, fees] = await Promise.all([
        fetchMidgardAffiliateStatsAdaptive(adapterFetcher, normalized, {
          totalDays: count,
          todayUtc,
          chunkDays: 30,
          timeoutMs: 35_000
        }),
        fetchMidgardJson(`/history/affiliate/earnings?interval=day&count=${Math.max(count, 400)}&thorname=${q}`, 35_000).catch(() => null),
        fetchMidgardJson(`/history/affiliate?interval=day&count=${Math.max(count, 400)}&thorname=${q}`, 20_000).catch(() => ({ intervals: [] }))
      ]);
      const mergedRoutes = mergeMidgardRouteIntervals({
        statsIntervals: statsResult.intervals,
        earningsIntervals: Array.isArray(earnings) ? earnings : [],
        runePriceByDay,
        todayUtc,
        nowIso
      });
      const parsedFees = parseMidgardAffiliateFeeRows(fees, todayUtc, nowIso);
      const hydratedEntries = (statsResult.complete && Array.isArray(earnings))
        ? [[normalized, count]]
        : [];
      mergeIntoState({
        routeRows: mergedRoutes,
        feeRows: parsedFees,
        hydratedEntries
      });
    })().finally(() => {
      codeInflight.delete(inflightKey);
    });

    codeInflight.set(inflightKey, task);
    return task;
  }

  async function ensureSummary(force = false) {
    await loadCacheFromDisk();
    const fresh = state.updatedAt > 0 && (Date.now() - state.updatedAt) < REFRESH_TTL_MS && state.routeRows.length > 0;
    if (!force && fresh) {
      return buildAffiliatesReadModelPayload({
        routeRows: state.routeRows,
        feeRows: state.feeRows,
        swapDays: state.swapDays,
        asOf: new Date(state.updatedAt).toISOString()
      });
    }
    if (summaryInflight) return summaryInflight;

    summaryInflight = (async () => {
      const nowIso = new Date().toISOString();
      const todayUtc = nowIso.slice(0, 10);
      const [swapsPayload, feesPayload] = await Promise.all([
        fetchMidgardJson('/history/swaps?interval=day&count=400', 25_000),
        fetchMidgardJson('/history/affiliate?interval=day&count=400', 25_000)
      ]);
      const swapDays = parseMidgardSwapsNetworkRows(swapsPayload, todayUtc, nowIso);
      const feeRows = parseMidgardAffiliateFeeRows(feesPayload, todayUtc, nowIso);
      mergeIntoState({ swapDays, feeRows });

      // Rank codes by recent 30d + 400d affiliate fees and union with 0-bps discovery codes.
      const feeTotals = new Map();
      const recentCutoff = swapDays.length > 30 ? swapDays[swapDays.length - 30].day : '';
      for (const row of feeRows) {
        const usd = (Number(row.affiliate_fees_usd_e2) || 0) / 100;
        const weight = recentCutoff && row.day >= recentCutoff ? usd * 4 : usd;
        feeTotals.set(row.thorname, (feeTotals.get(row.thorname) || 0) + weight);
      }
      const topFeeCodes = [...feeTotals.entries()]
        .sort((a, b) => b[1] - a[1])
        .slice(0, TOP_CODES_LIMIT)
        .map(([code]) => code);
      const targetCodes = [...new Set([...ZERO_FEE_DISCOVERY_CODES, ...topFeeCodes])];

      await mapWithConcurrency(targetCodes, CODE_CONCURRENCY, async (code) => {
        const targetCount = HEAVY_STATS_CODES.has(code) ? 90 : 400;
        const depth = state.hydratedDepth.get(code) || 0;
        await hydrateCode(code, { count: targetCount, force: force || depth < targetCount });
      });

      state.updatedAt = Date.now();
      await persistCacheToDisk();

      return buildAffiliatesReadModelPayload({
        routeRows: state.routeRows,
        feeRows: state.feeRows,
        swapDays: state.swapDays,
        asOf: new Date(state.updatedAt).toISOString()
      });
    })().finally(() => {
      summaryInflight = null;
    });

    return summaryInflight;
  }

  async function ensureSeries({ affiliate, mode = 'brand', range = '90d', force = false }) {
    await ensureSummary(false);
    const isBrand = mode !== 'code';
    const normalized = String(affiliate || '').trim().toLowerCase();
    const brandMeta = isBrand ? resolveAffiliateBrandMeta(normalized) : null;
    const codes = isBrand && brandMeta ? brandMeta.codes : [normalized];

    const neededDays = range === '30d' ? 30 : range === '90d' ? 90 : 365;
    const missing = codes.filter((c) => force || (state.hydratedDepth.get(c) || 0) < neededDays);
    if (missing.length) {
      await mapWithConcurrency(missing, CODE_CONCURRENCY, (code) => hydrateCode(code, { count: Math.max(neededDays, HEAVY_STATS_CODES.has(code) ? neededDays : 400), force }));
      await persistCacheToDisk();
    }

    return buildAffiliateDailySeriesPayload({
      affiliateId: normalized,
      viewMode: isBrand ? 'brand' : 'code',
      codes,
      routeRows: state.routeRows,
      feeRows: state.feeRows,
      swapDays: state.swapDays,
      range,
      asOf: new Date(state.updatedAt || Date.now()).toISOString()
    });
  }

  async function ensureSwaps({ affiliate, mode = 'brand', period = 'day', start = '', force = false }) {
    await ensureSummary(false);
    const isBrand = mode !== 'code';
    const normalized = String(affiliate || '').trim().toLowerCase();
    const brandMeta = isBrand ? resolveAffiliateBrandMeta(normalized) : null;
    const codes = isBrand && brandMeta ? brandMeta.codes : [normalized];
    const window = resolveAffiliateSwapWindow(period, start, Date.now());
    const key = `${isBrand ? 'brand' : 'code'}|${normalized}|${window.period}|${window.start}`;
    const cached = !force ? swapsCache.get(key) : null;
    if (cached && cached.expiresAt > Date.now()) return cached.value;

    const runePriceByDay = new Map();
    let fallbackRunePriceUsd = null;
    for (const row of state?.swapDays || []) {
      const price = Number(row?.rune_price_usd);
      if (Number.isFinite(price) && price > 0) {
        runePriceByDay.set(row.day, price);
        fallbackRunePriceUsd = price;
      }
    }

    const codeSet = new Set(codes);
    const daySet = new Set(window.utcDays);
    let expectedSwaps = 0;
    for (const row of state?.routeRows || []) {
      if (!daySet.has(row.day)) continue;
      const parts = String(row.route_key || '').split('/').map((s) => s.trim().toLowerCase()).filter(Boolean);
      if (parts.some((c) => codeSet.has(c))) expectedSwaps += Number(row.swap_count) || 0;
    }

    const scanned = await fetchMidgardAffiliateSwapsInWindow({
      fetchMidgard: (routePath) => fetchMidgardJson(routePath, 20_000),
      codes,
      fromSec: window.from,
      toSec: window.to,
      runePriceByDay,
      fallbackRunePriceUsd,
      limit: DEFAULT_TOP_SWAPS_LIMIT,
      maxPages: DEFAULT_MAX_MIDGARD_PAGES
    });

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
      source: 'midgard-actions',
      complete: scanned.complete,
      partial_scan: scanned.partialScan,
      scanned_swaps: scanned.scannedSwaps,
      expected_swaps: Math.max(expectedSwaps, scanned.scannedSwaps),
      pages: scanned.pages,
      earliest_scanned_at: scanned.earliestScannedAt,
      as_of: new Date().toISOString(),
      through_height: null,
      swaps: scanned.swaps
    };

    swapsCache.set(key, {
      value: result,
      expiresAt: Date.now() + (window.partial || scanned.partialScan ? 20_000 : 15 * 60_000)
    });
    return result;
  }

  return {
    name: 'boonetools-affiliates-dev',
    configureServer(server) {
      server.middlewares.use(async (req, res, next) => {
        if (req.method !== 'GET' || !req.url?.startsWith('/__dev/affiliates')) {
          return next();
        }
        try {
          const parsedUrl = new URL(req.url, 'http://127.0.0.1');
          const force = parsedUrl.searchParams.get('refresh') === '1';
          let data;
          if (parsedUrl.pathname === '/__dev/affiliates-series') {
            data = await ensureSeries({
              affiliate: parsedUrl.searchParams.get('affiliate') || '',
              mode: parsedUrl.searchParams.get('mode') || 'brand',
              range: parsedUrl.searchParams.get('range') || '90d',
              force
            });
          } else if (parsedUrl.pathname === '/__dev/affiliates-swaps') {
            data = await ensureSwaps({
              affiliate: parsedUrl.searchParams.get('affiliate') || '',
              mode: parsedUrl.searchParams.get('mode') || 'brand',
              period: parsedUrl.searchParams.get('period') || 'day',
              start: parsedUrl.searchParams.get('start') || parsedUrl.searchParams.get('day') || '',
              force
            });
          } else {
            data = await ensureSummary(force);
          }
          res.statusCode = 200;
          res.setHeader('Content-Type', 'application/json');
          res.setHeader('Cache-Control', 'no-store');
          res.end(JSON.stringify(data));
        } catch (error) {
          res.statusCode = 502;
          res.setHeader('Content-Type', 'application/json');
          res.end(JSON.stringify({ error: error?.message || 'Affiliates dev data failed' }));
        }
      });
    }
  };
}
