import { config } from '../lib/config.js';
import { error, json } from '../lib/http.js';
import { createReadModelEtag } from '../shared/read-models.js';
import {
  POOL_ANALYSIS_TTL_MS,
  buildPoolAnalysisSeries,
  getPoolAnalysisReadModel,
  nonNegativeBaseString
} from '../shared/pool-analysis.js';
import {
  POOL_ANALYSIS_WS_SOURCE,
  loadDailyRowTailFromBlocks
} from '../shared/pool-analysis-block-swaps.js';
import { loadPoolAnalysisSeries } from '../shared/pool-analysis-store.js';
import { financialCalendarWindow } from '../../../shared/financials/day-window.js';
import { readFinancialPoolSwapDay } from '../shared/financials-pool-swaps.js';

export async function handlePoolAnalysisSwaps(_request, url, options = {}) {
  const asset = String(url.searchParams.get('asset') || '').trim().toUpperCase();
  const day = url.searchParams.get('day');
  const now = options.now?.() ?? Date.now();
  if (!asset || asset.length > 160 || !/^[A-Z0-9]+\.[A-Z0-9._:-]+$/.test(asset)) return error('A valid pool asset is required', 400);
  let bounds;
  try { bounds = financialCalendarWindow(day, now, url.searchParams.get('timeZone') || 'UTC'); }
  catch (failure) { return error(failure.message, 400); }
  const model = await (options.getReadModel || getPoolAnalysisReadModel)();
  if (!model) return error('Pool Analysis is warming', 503, { 'Cache-Control': 'no-store', 'Retry-After': '30' });
  if (!model.payload?.pools?.some(pool => pool.asset === asset)) return error('Pool is not present in the current pool set', 404);
  const readDay = options.readDay || (async (poolAsset, poolDay, readOptions = {}) => {
    const { pool } = await import('../db/pool.js');
    const client = await pool.connect();
    try {
      return await readFinancialPoolSwapDay(client, poolAsset, poolDay, {
        ...readOptions,
        wsSwapPricing: options.wsSwapPricing ?? config.financialsWsSwapPricingEnabled
      });
    }
    finally { client.release(); }
  });
  const payload = await readDay(asset, day, { timeZone: bounds.timeZone || 'UTC', now });
  return json(payload, 200, { 'Cache-Control': 'no-store' });
}

async function defaultLoadSeries(asset) {
  const { query } = await import('../db/pool.js');
  return loadPoolAnalysisSeries({ query }, asset);
}

async function defaultLoadDailyTail(params) {
  const { query } = await import('../db/pool.js');
  return loadDailyRowTailFromBlocks({ query }, params);
}

function resolveModelRevision(model) {
  return model?.payload?.model_revision
    || model?.payload?.live?.model_revision
    || model?.etag
    || model?.generatedAt
    || null;
}

/**
 * Fold live `pool_analysis_swap_block_pools` swaps ONLY onto an unsealed,
 * partial WS daily row against that row's own `interval_end` cutoff — strictly
 * clamped to that UTC day's midnight and NEVER mutating any sealed UTC day (`B7`).
 */
async function foldLiveDailyTail(rows, asset, options = {}) {
  if (!Array.isArray(rows) || !rows.length || options.liveTail === false) return rows;
  const loadTail = options.loadDailyTail || defaultLoadDailyTail;
  const nextRows = [...rows];
  for (let idx = 0; idx < nextRows.length; idx += 1) {
    const row = nextRows[idx];
    if (!row || row.partial !== true || row.completed_at != null) continue;
    if (String(row.source || '') !== POOL_ANALYSIS_WS_SOURCE) continue;

    const rowDay = row.day instanceof Date
      ? row.day.toISOString().slice(0, 10)
      : String(row.day || '').slice(0, 10);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(rowDay)) continue;
    const dayStartMs = Date.parse(`${rowDay}T00:00:00Z`);
    if (!Number.isFinite(dayStartMs)) continue;
    const dayEndMs = dayStartMs + 86_400_000;

    const rawCutoff = row.interval_end instanceof Date
      ? row.interval_end.toISOString()
      : String(row.interval_end || '').trim();
    const cutoffMs = Date.parse(rawCutoff);
    if (!Number.isFinite(cutoffMs) || cutoffMs < dayStartMs || cutoffMs >= dayEndMs) continue;

    const baseVolRune = nonNegativeBaseString(row.volume_rune_e8);
    const baseVolUsd = nonNegativeBaseString(row.volume_usd_e2);
    const baseFeesRune = nonNegativeBaseString(row.fees_rune_e8);
    if (baseVolRune === null || baseVolUsd === null || baseFeesRune === null) continue;

    let tail;
    try {
      tail = await loadTail({
        asset,
        cutoffIso: new Date(cutoffMs).toISOString(),
        dayEndIso: new Date(dayEndMs).toISOString(),
        priceMaxAgeMs: options.priceMaxAgeMs
      });
    } catch {
      continue;
    }
    if (!tail?.ok) continue;

    const addVolRune = nonNegativeBaseString(tail.volume_rune_e8);
    const addVolUsd = nonNegativeBaseString(tail.volume_usd_e2);
    const addFeesRune = nonNegativeBaseString(tail.fees_rune_e8);
    if (addVolRune === null || addVolUsd === null || addFeesRune === null) continue;

    const baseRunePrice = Number(row.rune_price_usd);
    const explicitBaseFeesUsd = row.fees_usd !== null && row.fees_usd !== undefined && row.fees_usd !== ''
      ? Number(row.fees_usd)
      : NaN;
    const baseFeesUsd = Number.isFinite(explicitBaseFeesUsd) && explicitBaseFeesUsd >= 0
      ? explicitBaseFeesUsd
      : (baseFeesRune === '0'
        ? 0
        : (Number.isFinite(baseRunePrice) && baseRunePrice > 0
          ? (Number(baseFeesRune) / 1e8) * baseRunePrice
          : null));
    const tailFeesUsd = tail.fees_usd !== null && tail.fees_usd !== undefined && Number.isFinite(Number(tail.fees_usd)) && Number(tail.fees_usd) >= 0
      ? Number(tail.fees_usd)
      : null;
    if (baseFeesUsd === null || tailFeesUsd === null) continue;

    const nextRunePrice = tail.closingRunePriceUsd && Number(tail.closingRunePriceUsd) > 0
      ? tail.closingRunePriceUsd
      : row.rune_price_usd;

    nextRows[idx] = {
      ...row,
      volume_rune_e8: (BigInt(baseVolRune) + BigInt(addVolRune)).toString(),
      volume_usd_e2: (BigInt(baseVolUsd) + BigInt(addVolUsd)).toString(),
      fees_rune_e8: (BigInt(baseFeesRune) + BigInt(addFeesRune)).toString(),
      fees_usd: baseFeesUsd + tailFeesUsd,
      rune_price_usd: nextRunePrice,
      interval_end: tail.throughTime || row.interval_end
    };
  }
  return nextRows;
}

function modelHeaders(model, etag, detail = false) {
  const stale = Boolean(model?.stale);
  return {
    'Cache-Control': stale
      ? 'public, max-age=15, must-revalidate'
      : detail
        ? 'public, max-age=30, must-revalidate'
        : 'public, max-age=15, must-revalidate',
    ETag: etag,
    'X-Boone-Cache': stale ? 'read-model-stale' : 'read-model',
    'X-Boone-Age': String(model?.ageSeconds ?? 0),
    'X-Boone-Read-Model-Stale': stale ? '1' : '0'
  };
}

export async function handlePoolAnalysis(_request, _url, options = {}) {
  const model = await (options.getReadModel || getPoolAnalysisReadModel)();
  if (!model) {
    return error('Pool Analysis is warming', 503, {
      'Cache-Control': 'no-store',
      'Retry-After': '300'
    });
  }
  const nowValue = typeof options.now === 'function' ? options.now() : options.now;
  const now = new Date(nowValue || Date.now()).getTime();
  const rolling = ['rolling', 'bucketed'].includes(model.payload?.period?.mode);
  const pools = (model.payload?.pools || []).map((pool) => rolling ? {
    ...pool,
    period_metrics: Object.fromEntries(Object.entries(pool.period_metrics || {}).map(([id, metric]) => {
      const end = Date.parse(metric.window_end);
      return [id, { ...metric, stale: metric.window_mode === 'completed-days' ? false : Boolean(metric.stale) || !Number.isFinite(end)
        || end > now || now - end > POOL_ANALYSIS_TTL_MS }];
    }))
  } : pool);
  const sourceStale = rolling && pools.some((pool) => Object.values(pool.period_metrics).some((metric) => metric.stale));
  const modelRevision = resolveModelRevision(model);
  const payload = {
    ...model.payload,
    model_revision: modelRevision,
    pools,
    stale: Boolean(model.stale) || sourceStale,
    warnings: [...new Set([
      ...(Array.isArray(model.payload?.warnings) ? model.payload.warnings : []),
      ...(model.stale ? ['Serving the last successful Pool Analysis snapshot'] : []),
      ...(sourceStale ? ['Some rolling periods are stale or unavailable'] : [])
    ])],
    read_model: {
      key: model.key,
      schema_version: model.schemaVersion,
      generated_at: model.generatedAt,
      source_updated_at: model.sourceUpdatedAt,
      fresh_until: model.freshUntil,
      stale: Boolean(model.stale),
      model_revision: modelRevision
    }
  };
  const etag = createReadModelEtag(payload);
  const headers = modelHeaders({ ...model, stale: Boolean(model.stale) || sourceStale }, etag);
  if (rolling) {
    const ends = pools.flatMap((pool) => Object.values(pool.period_metrics).filter((metric) => metric.window_mode !== 'completed-days').map((metric) => Date.parse(metric.window_end))).filter(Number.isFinite);
    const remaining = ends.length ? Math.floor((Math.min(...ends) + POOL_ANALYSIS_TTL_MS - now) / 1000) : 15;
    headers['Cache-Control'] = `public, max-age=${Math.max(0, Math.min(15, remaining))}, must-revalidate`;
  }
  return json(payload, 200, headers);
}

export async function handlePoolAnalysisSeries(_request, url, options = {}) {
  const asset = String(url?.searchParams?.get('asset') || '').trim().toUpperCase();
  const range = String(url?.searchParams?.get('range') || '30d').trim().toLowerCase();
  if (!asset || asset.length > 160 || !/^[A-Z0-9._:-]+$/.test(asset)) {
    return error('A valid asset query parameter is required', 400, { 'Cache-Control': 'no-store' });
  }
  if (!['30d', 'all'].includes(range)) {
    return error('Range must be 30d or all', 400, { 'Cache-Control': 'no-store' });
  }
  const model = await (options.getReadModel || getPoolAnalysisReadModel)();
  if (!model) {
    return error('Pool Analysis is warming', 503, {
      'Cache-Control': 'no-store',
      'Retry-After': '300'
    });
  }
  const pool = (Array.isArray(model.payload?.pools) ? model.payload.pools : [])
    .find((candidate) => candidate.asset === asset);
  if (!pool) return error('Pool is not present in the current pool set', 404);
  const rows = await (options.loadSeries || defaultLoadSeries)(asset);
  if (!rows.length) return error('Pool history is still warming', 503, { 'Retry-After': '300' });
  const foldedRows = await foldLiveDailyTail(rows, asset, options);
  const series = buildPoolAnalysisSeries(foldedRows, {
    range,
    asOf: model.payload?.as_of || model.generatedAt
  });
  const modelRevision = resolveModelRevision(model);
  const baseRevision = pool.period_metrics?.['24h']?.base_revision
    || model.payload?.live?.base_cutoff
    || null;
  const payload = {
    schema_version: 2,
    as_of: model.payload?.as_of || model.generatedAt,
    model_revision: modelRevision,
    base_revision: baseRevision,
    asset,
    symbol: pool.symbol,
    range,
    ...series,
    stale: Boolean(model.stale),
    sources: {
      history: 'liquify-midgard:history/swaps',
      depth: 'liquify-midgard:history/depths (two-sided, UTC closing balances and price)'
    },
    warnings: [
      ...(series.coverage.missing_days.length
        ? [`${series.coverage.missing_days.length} UTC day(s) are missing in this window`]
        : []),
      ...(model.stale ? ['Series is aligned to the last successful Pool Analysis snapshot'] : [])
    ]
  };
  const etag = createReadModelEtag(payload);
  return json(payload, 200, modelHeaders(model, etag, true));
}
