import { getReadModel } from './read-models.js';
import {
  buildAffiliateDailySeriesPayload,
  buildAffiliatesReadModelPayload
} from '../../../shared/affiliates/model.js';
import { resolveAffiliateBrandMeta } from '../../../shared/affiliates/catalog.js';
import {
  getAffiliatesSyncState,
  loadAffiliateFeesForCodes,
  loadAffiliateRoutesForCodes,
  loadAffiliatesDailyFees,
  loadAffiliatesDailyNetwork,
  loadAffiliatesDailyRoutes
} from './affiliates-store.js';
import { fetchSingleAffiliateSeriesFromMidgard } from './affiliates-ingestion.js';

export const AFFILIATES_MODEL_KEY = 'affiliates:v1';
export const AFFILIATES_SCHEMA_VERSION = 1;
export const AFFILIATES_TTL_MS = 20 * 60_000;

function addDaysUtc(day, delta) {
  const ms = Date.parse(`${day}T00:00:00Z`);
  return Number.isFinite(ms) ? new Date(ms + delta * 86_400_000).toISOString().slice(0, 10) : '';
}

export async function buildAffiliatesReadModel(client, options = {}) {
  const nowDate = typeof options.now === 'function'
    ? options.now()
    : options.now instanceof Date
      ? options.now
      : new Date(options.now || Date.now());
  const generatedAt = nowDate.toISOString();
  const sinceDay = addDaysUtc(generatedAt.slice(0, 10), -400);

  // Serialize queries on the advisory-lock client (pg@9 single-query contract).
  const routeRows = await (options.loadRoutes || loadAffiliatesDailyRoutes)(client, { sinceDay });
  const feeRows = await (options.loadFees || loadAffiliatesDailyFees)(client, { sinceDay });
  const swapDays = await (options.loadNetwork || loadAffiliatesDailyNetwork)(client, { sinceDay });
  const state = await (options.loadState || getAffiliatesSyncState)(client);

  const warnings = [];
  if (!state) warnings.push('Affiliates sync is warming');
  if (state?.last_error) warnings.push(`Affiliates sync: ${state.last_error}`);

  const payload = buildAffiliatesReadModelPayload({
    routeRows,
    feeRows,
    swapDays,
    asOf: generatedAt,
    warnings
  });

  const sourceUpdatedAt = state?.updated_at
    ? new Date(state.updated_at).toISOString()
    : generatedAt;

  return {
    payload,
    generatedAt,
    sourceUpdatedAt,
    metadata: {
      warnings: payload.warnings,
      partial: payload.warnings.length > 0
    },
    stats: {
      brands: payload.brands.length,
      codes: payload.codes.length,
      routeDays: payload.coverage.route_days,
      feeDays: payload.coverage.fee_days
    }
  };
}

export async function getAffiliatesReadModel(options = {}) {
  return getReadModel(AFFILIATES_MODEL_KEY, { ...options, allowStale: true });
}

/**
 * Builds the full daily series for a single affiliate (brand or code) from
 * Postgres, transparently hydrating older missing route days via fast indexed
 * Midgard `thorname=` queries when backfill is still warming up.
 */
export async function buildAffiliatesSeries(client, {
  affiliate,
  viewMode = 'brand',
  range = '90d',
  hydrateMissing = true
} = {}, options = {}) {
  const isBrand = viewMode !== 'code';
  const normalized = String(affiliate || '').trim().toLowerCase();
  const brandMeta = isBrand ? resolveAffiliateBrandMeta(normalized) : null;
  const codes = isBrand && brandMeta ? brandMeta.codes : [normalized];

  let routeRows = await (options.loadAffiliateRoutes || loadAffiliateRoutesForCodes)(client, codes);
  let feeRows = await (options.loadAffiliateFees || loadAffiliateFeesForCodes)(client, codes);
  const swapDays = await (options.loadNetwork || loadAffiliatesDailyNetwork)(client);
  const warnings = [];

  const completeRouteDays = new Set(
    routeRows
      .filter((row) => row.volume_usd_e2 !== null && row.volume_usd_e2 !== undefined && row.tc_fees_rune_e8 !== null && row.tc_fees_rune_e8 !== undefined)
      .map((row) => String(row.day || '').slice(0, 10))
  );
  const wantedDays = range === '30d' ? 30 : range === '90d' ? 90 : 365;

  if (hydrateMissing && completeRouteDays.size < Math.min(wantedDays, 25)) {
    try {
      const runePriceByDay = new Map(
        swapDays
          .filter((row) => Number(row.rune_price_usd) > 0)
          .map((row) => [String(row.day || '').slice(0, 10), Number(row.rune_price_usd)])
      );
      const live = await (options.fetchSingleSeries || fetchSingleAffiliateSeriesFromMidgard)(codes, {
        count: Math.min(400, Math.max(wantedDays, 90)),
        runePriceByDay,
        cooldownClient: client
      });
      const routeMap = new Map(live.routeRows.map((row) => [`${row.day}::${row.route_key}`, row]));
      for (const row of routeRows) {
        const key = `${String(row.day).slice(0, 10)}::${row.route_key}`;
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
        feeMap.set(`${String(row.day).slice(0, 10)}::${row.thorname}`, row);
      }
      feeRows = [...feeMap.values()];
    } catch {
      warnings.push('Historical route volume is still backfilling; showing locally indexed days.');
    }
  }

  return buildAffiliateDailySeriesPayload({
    affiliateId: normalized,
    viewMode: isBrand ? 'brand' : 'code',
    codes,
    routeRows,
    feeRows,
    swapDays,
    range,
    asOf: new Date().toISOString(),
    warnings
  });
}
