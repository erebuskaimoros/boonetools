import { createHash } from 'node:crypto';
import { getReadModel } from './read-models.js';
import {
  buildAffiliateDailySeriesPayload,
  buildAffiliatesReadModelPayload
} from '../../../shared/affiliates/model.js';
import {
  resolveAffiliateBrandMeta,
  splitAffiliateRoute
} from '../../../shared/affiliates/catalog.js';
import {
  getAffiliatesSyncState,
  loadAffiliateFeesForCodes,
  loadAffiliateRoutesForCodes,
  loadAffiliatesDailyFees,
  loadAffiliatesDailyNetwork,
  loadAffiliatesDailyRoutes
} from './affiliates-store.js';
import { fetchSingleAffiliateSeriesFromMidgard } from './affiliates-ingestion.js';
import {
  loadAffiliatesWsDayOverlay,
  loadAffiliatesWsRolling24hOverlay
} from './affiliates-block-events.js';

export const AFFILIATES_MODEL_KEY = 'affiliates:v1';
export const AFFILIATES_SCHEMA_VERSION = 1;
export const AFFILIATES_TTL_MS = 20 * 60_000;

function addDaysUtc(day, delta) {
  const ms = Date.parse(`${day}T00:00:00Z`);
  return Number.isFinite(ms) ? new Date(ms + delta * 86_400_000).toISOString().slice(0, 10) : '';
}

function rowDayKey(value) {
  if (value instanceof Date) return Number.isFinite(value.getTime()) ? value.toISOString().slice(0, 10) : '';
  return String(value || '').slice(0, 10);
}

function buildAffiliatesModelRevision({ payload, live, sourceUpdatedAt }) {
  const digest = createHash('sha256')
    .update(JSON.stringify({
      sourceUpdatedAt: sourceUpdatedAt || null,
      liveActive: Boolean(live?.active),
      throughHeight: live?.through_height ?? null,
      throughTime: live?.through_time ?? null,
      p24h: payload?.period_summaries?.['24h'] || null,
      p30d: payload?.period_summaries?.['30d'] || null,
      brandCount: Array.isArray(payload?.brands) ? payload.brands.length : 0
    }))
    .digest('hex')
    .slice(0, 16);
  const heightSuffix = live?.through_height ? `h${live.through_height}` : 'midgard';
  return `aff:${heightSuffix}:${digest}`;
}

export async function buildAffiliatesReadModel(client, options = {}) {
  const nowDate = typeof options.now === 'function'
    ? options.now()
    : options.now instanceof Date
      ? options.now
      : new Date(options.now || Date.now());
  const generatedAt = nowDate.toISOString();
  const todayUtc = generatedAt.slice(0, 10);
  const sinceDay = addDaysUtc(todayUtc, -400);

  // Serialize queries on the advisory-lock client (pg@9 single-query contract).
  let routeRows = await (options.loadRoutes || loadAffiliatesDailyRoutes)(client, { sinceDay });
  let feeRows = await (options.loadFees || loadAffiliatesDailyFees)(client, { sinceDay });
  let swapDays = await (options.loadNetwork || loadAffiliatesDailyNetwork)(client, { sinceDay });
  const state = await (options.loadState || getAffiliatesSyncState)(client);

  let wsOverlay = null;
  let rolling24hOverlay = null;
  if (options.liveOverlay !== false && (options.loadWsOverlay || typeof client?.query === 'function')) {
    try {
      wsOverlay = await (options.loadWsOverlay || loadAffiliatesWsDayOverlay)(client, {
        day: todayUtc,
        now: () => nowDate.getTime(),
        maxAgeMs: options.wsMaxAgeMs
      });
    } catch {
      wsOverlay = null;
    }
    if (options.loadRolling24hOverlay || typeof client?.query === 'function') {
      try {
        rolling24hOverlay = await (options.loadRolling24hOverlay || loadAffiliatesWsRolling24hOverlay)(client, {
          now: () => nowDate.getTime(),
          maxAgeMs: options.wsMaxAgeMs
        });
      } catch {
        rolling24hOverlay = null;
      }
    }
  }

  let liveMeta;
  if (wsOverlay?.ok === true) {
    routeRows = [
      ...routeRows.filter((row) => rowDayKey(row?.day) !== todayUtc),
      ...(Array.isArray(wsOverlay.routeRows) ? wsOverlay.routeRows : [])
    ];
    feeRows = [
      ...feeRows.filter((row) => rowDayKey(row?.day) !== todayUtc),
      ...(Array.isArray(wsOverlay.feeRows) ? wsOverlay.feeRows : [])
    ];
    if (wsOverlay.networkRow) {
      swapDays = [
        ...swapDays.filter((row) => rowDayKey(row?.day) !== todayUtc),
        wsOverlay.networkRow
      ];
    }
    liveMeta = {
      active: true,
      source: wsOverlay.live?.source || 'thorchain-block-swaps',
      day: todayUtc,
      prev_height: wsOverlay.live?.prev_height ?? null,
      through_height: wsOverlay.live?.through_height ?? null,
      through_time: wsOverlay.live?.through_time ?? null,
      blocks_covered: wsOverlay.live?.blocks_covered ?? 0,
      swap_events: wsOverlay.live?.swap_events ?? 0,
      affiliate_fee_events: wsOverlay.live?.affiliate_fee_events ?? 0,
      rune_price_usd: wsOverlay.live?.rune_price_usd ?? null,
      rolling_24h_active: Boolean(rolling24hOverlay?.ok === true)
    };
  } else {
    liveMeta = {
      active: false,
      source: 'liquify-midgard-affiliate',
      day: todayUtc,
      prev_height: null,
      through_height: null,
      through_time: null,
      blocks_covered: 0,
      swap_events: 0,
      affiliate_fee_events: 0,
      rune_price_usd: null,
      rolling_24h_active: Boolean(rolling24hOverlay?.ok === true),
      reason: wsOverlay?.reason || 'unavailable'
    };
  }

  const warnings = [];
  if (!state && !liveMeta.active) warnings.push('Affiliates sync is warming');
  if (state?.last_error) warnings.push(`Affiliates sync: ${state.last_error}`);

  const basePayload = buildAffiliatesReadModelPayload({
    routeRows,
    feeRows,
    swapDays,
    rolling24hOverlay: rolling24hOverlay?.ok === true ? rolling24hOverlay : null,
    asOf: liveMeta.active && liveMeta.through_time ? liveMeta.through_time : generatedAt,
    warnings
  });

  const sourceUpdatedAt = liveMeta.active && liveMeta.through_time
    ? liveMeta.through_time
    : state?.updated_at
      ? new Date(state.updated_at).toISOString()
      : generatedAt;

  const modelRevision = buildAffiliatesModelRevision({
    payload: basePayload,
    live: liveMeta,
    sourceUpdatedAt
  });

  const payload = {
    ...basePayload,
    model_revision: modelRevision,
    live: {
      ...liveMeta,
      model_revision: modelRevision
    }
  };

  return {
    payload,
    generatedAt,
    sourceUpdatedAt,
    metadata: {
      warnings: payload.warnings,
      partial: payload.warnings.length > 0,
      liveOverlay: liveMeta.active,
      throughHeight: liveMeta.through_height,
      modelRevision
    },
    stats: {
      brands: payload.brands.length,
      codes: payload.codes.length,
      routeDays: payload.coverage.route_days,
      feeDays: payload.coverage.fee_days,
      liveOverlay: liveMeta.active,
      throughHeight: liveMeta.through_height
    }
  };
}

export async function getAffiliatesReadModel(options = {}) {
  return getReadModel(AFFILIATES_MODEL_KEY, { ...options, allowStale: true });
}

/**
 * Builds the full daily series for a single affiliate (brand or code) from
 * Postgres, transparently hydrating older missing route days via fast indexed
 * Midgard `thorname=` queries when backfill is still warming up, and overlaying
 * today's live WS block totals when contiguous coverage since UTC midnight exists.
 */
export async function buildAffiliatesSeries(client, {
  affiliate,
  viewMode = 'brand',
  range = '90d',
  hydrateMissing = true
} = {}, options = {}) {
  const nowDate = typeof options.now === 'function'
    ? options.now()
    : options.now instanceof Date
      ? options.now
      : new Date(options.now || Date.now());
  const todayUtc = nowDate.toISOString().slice(0, 10);
  const isBrand = viewMode !== 'code';
  const normalized = String(affiliate || '').trim().toLowerCase();
  const brandMeta = isBrand ? resolveAffiliateBrandMeta(normalized) : null;
  const codes = isBrand && brandMeta ? brandMeta.codes : [normalized];
  const codeSet = new Set(codes.map((c) => String(c || '').trim().toLowerCase()).filter(Boolean));

  let routeRows = await (options.loadAffiliateRoutes || loadAffiliateRoutesForCodes)(client, codes);
  let feeRows = await (options.loadAffiliateFees || loadAffiliateFeesForCodes)(client, codes);
  let swapDays = await (options.loadNetwork || loadAffiliatesDailyNetwork)(client);
  const warnings = [];

  const completeRouteDays = new Set(
    routeRows
      .filter((row) => row.volume_usd_e2 !== null && row.volume_usd_e2 !== undefined && row.tc_fees_rune_e8 !== null && row.tc_fees_rune_e8 !== undefined)
      .map((row) => rowDayKey(row.day))
  );
  const wantedDays = range === '30d' ? 30 : range === '90d' ? 90 : 365;

  if (hydrateMissing && completeRouteDays.size < Math.min(wantedDays, 25)) {
    try {
      const runePriceByDay = new Map(
        swapDays
          .filter((row) => Number(row.rune_price_usd) > 0)
          .map((row) => [rowDayKey(row.day), Number(row.rune_price_usd)])
      );
      const live = await (options.fetchSingleSeries || fetchSingleAffiliateSeriesFromMidgard)(codes, {
        count: Math.min(400, Math.max(wantedDays, 90)),
        runePriceByDay,
        cooldownClient: client
      });
      const routeMap = new Map(live.routeRows.map((row) => [`${row.day}::${row.route_key}`, row]));
      for (const row of routeRows) {
        const key = `${rowDayKey(row.day)}::${row.route_key}`;
        const prev = routeMap.get(key);
        routeMap.set(key, prev ? {
          ...prev,
          ...row,
          swap_count: Math.max(Number(prev.swap_count) || 0, Number(row.swap_count) || 0),
          volume_usd_e2: row.volume_usd_e2 ?? prev.volume_usd_e2,
          tc_fees_rune_e8: row.tc_fees_rune_e8 ?? prev.tc_fees_rune_e8,
          rune_price_usd: row.rune_price_usd ?? prev.rune_price_usd
        } : row);
      }
      routeRows = [...routeMap.values()];

      const feeMap = new Map(live.feeRows.map((row) => [`${row.day}::${row.thorname}`, row]));
      for (const row of feeRows) {
        feeMap.set(`${rowDayKey(row.day)}::${row.thorname}`, row);
      }
      feeRows = [...feeMap.values()];
    } catch {
      warnings.push('Historical route volume is still backfilling; showing locally indexed days.');
    }
  }

  let wsLive = null;
  if (options.liveOverlay !== false && (options.loadWsOverlay || typeof client?.query === 'function')) {
    try {
      const wsOverlay = await (options.loadWsOverlay || loadAffiliatesWsDayOverlay)(client, {
        day: todayUtc,
        now: () => nowDate.getTime(),
        maxAgeMs: options.wsMaxAgeMs
      });
      if (wsOverlay?.ok === true) {
        const matchedRoutes = (wsOverlay.routeRows || []).filter((row) => (
          splitAffiliateRoute(row.route_key).some((code) => codeSet.has(code))
        ));
        const matchedFees = (wsOverlay.feeRows || []).filter((row) => (
          codeSet.has(String(row.thorname || '').trim().toLowerCase())
        ));
        routeRows = [
          ...routeRows.filter((row) => rowDayKey(row?.day) !== todayUtc),
          ...matchedRoutes
        ];
        feeRows = [
          ...feeRows.filter((row) => rowDayKey(row?.day) !== todayUtc),
          ...matchedFees
        ];
        if (wsOverlay.networkRow) {
          swapDays = [
            ...swapDays.filter((row) => rowDayKey(row?.day) !== todayUtc),
            wsOverlay.networkRow
          ];
        }
        wsLive = wsOverlay.live;
      }
    } catch {
      wsLive = null;
    }
  }

  const seriesPayload = buildAffiliateDailySeriesPayload({
    affiliateId: normalized,
    viewMode: isBrand ? 'brand' : 'code',
    codes,
    routeRows,
    feeRows,
    swapDays,
    range,
    asOf: wsLive?.through_time || nowDate.toISOString(),
    warnings
  });

  return {
    ...seriesPayload,
    live: wsLive || {
      active: false,
      source: 'liquify-midgard-affiliate',
      day: todayUtc,
      through_height: null,
      through_time: null
    }
  };
}
