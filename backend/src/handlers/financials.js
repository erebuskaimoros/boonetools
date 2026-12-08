import { FINANCIALS_RANGES } from '../../../shared/financials/model.js';
import { config } from '../lib/config.js';
import { error, json } from '../lib/http.js';
import { createReadModelEtag, getReadModel } from '../shared/read-models.js';
import { ageFinancialsPayload, financialsModelKey } from '../shared/financials-read-model.js';
import { financialDetailDay, readFinancialDay, readFinancialPeriod } from '../shared/financials-day-detail.js';
import { readFinancialChainFlows, readFinancialPeriodChainFlows } from '../shared/financials-chain-flows.js';
import { financialPeriodWindow } from '../../../shared/financials/day-window.js';
import { financialHourlyWindow, sliceFinancialHourlyPayload, FINANCIALS_HOURLY_MODEL_KEY } from '../../../shared/financials/hourly.js';

export async function handleFinancials(_request, url, options = {}) {
  if (url.searchParams.has('bucket') && !['hour', 'day'].includes(url.searchParams.get('bucket'))) return error('Bucket must be hour or day', 400);
  if (url.searchParams.get('bucket') === 'hour') {
    if (url.searchParams.has('day')) return error('Day details use daily buckets', 400);
    if (url.searchParams.has('period')) return error('Period details do not use bucket', 400);
    const range = url.searchParams.get('range') || '24h';
    const now = options.now?.() ?? Date.now();
    try { financialHourlyWindow(range, now); } catch (failure) { return error(failure.message, 400); }
    const model = await (options.getReadModel || getReadModel)(FINANCIALS_HOURLY_MODEL_KEY);
    if (!model?.payload?.points?.length) return error('Hourly Financials is warming', 503, { 'Cache-Control': 'no-store', 'Retry-After': '30' });
    const payload = sliceFinancialHourlyPayload({ ...model.payload, stale: Boolean(model.stale || model.payload.stale) }, range, now);
    return json(payload, 200, { 'Cache-Control': 'public, max-age=15, must-revalidate', ETag: createReadModelEtag(payload),
      'X-Boone-Cache': payload.stale ? 'read-model-stale' : 'read-model', 'X-Boone-Read-Model-Stale': payload.stale ? '1' : '0' });
  }
  if (url.searchParams.has('period')) {
    const period = String(url.searchParams.get('period') || '').trim().toLowerCase();
    const start = url.searchParams.get('start') ?? url.searchParams.get('day') ?? '';
    const now = options.now?.() ?? Date.now();
    let resolved;
    try {
      resolved = financialPeriodWindow(period, start, now, period === 'day' ? (url.searchParams.get('timeZone') ?? 'UTC') : 'UTC');
    } catch (failure) {
      return error(failure.message, 400);
    }
    const view = url.searchParams.get('view');
    if (view !== null && view !== 'chain-flows') return error('View must be chain-flows', 400);
    if (view === 'chain-flows') {
      const flows = await (options.readPeriodChainFlows
        ? options.readPeriodChainFlows(resolved.period, resolved.start, { timeZone: resolved.timeZone })
        : resolved.period === 'day' && options.readChainFlows
          ? options.readChainFlows(resolved.start, { timeZone: resolved.timeZone })
          : readFinancialPeriodChainFlows(resolved.period, resolved.start, { timeZone: resolved.timeZone }));
      const cacheable = resolved.period !== 'day' && !flows?.partial
        && (flows?.final === true || flows?.availability === 'before-tracking');
      return json(flows, 200, { 'Cache-Control': cacheable ? 'public, max-age=300' : 'no-store' });
    }
    const detail = await (options.readPeriod
      ? options.readPeriod(resolved.period, resolved.start, { timeZone: resolved.timeZone })
      : resolved.period === 'day' && options.readDay
        ? options.readDay(resolved.start, { timeZone: resolved.timeZone })
        : readFinancialPeriod(resolved.period, resolved.start, {
          timeZone: resolved.timeZone,
          wsSwapPricing: resolved.period === 'day'
            ? (options.wsSwapPricing ?? config.financialsWsSwapPricingEnabled)
            : (options.wsSwapPricing ?? true)
        }));
    const cacheable = resolved.period !== 'day' && !detail?.partial
      && (detail?.finalized === true || detail?.swapAvailability === 'before-tracking');
    return json(detail, 200, { 'Cache-Control': cacheable ? 'public, max-age=300' : 'no-store' });
  }
  if (url.searchParams.has('day')) {
    const day = url.searchParams.get('day');
    let timeZone;
    try { timeZone = financialDetailDay(day, options.now?.() ?? Date.now(), url.searchParams.get('timeZone') ?? 'UTC').timeZone || 'UTC'; }
    catch (failure) { return error(failure.message, 400); }
    const view = url.searchParams.get('view');
    if (view !== null && view !== 'chain-flows') return error('View must be chain-flows', 400);
    if (view === 'chain-flows') {
      const flows = await (options.readChainFlows || readFinancialChainFlows)(day, { timeZone });
      return json(flows, 200, { 'Cache-Control': 'no-store' });
    }
    const detail = await (options.readDay
      ? options.readDay(day, { timeZone })
      : readFinancialDay(day, {
        timeZone,
        wsSwapPricing: options.wsSwapPricing ?? config.financialsWsSwapPricingEnabled
      }));
    return json(detail, 200, { 'Cache-Control': 'no-store' });
  }
  const range = url.searchParams.get('range') || '30d';
  if (!FINANCIALS_RANGES.some((item) => item.id === range)) return error('Range must be 30d, 90d, 1y, or all', 400);
  const model = await (options.getReadModel || getReadModel)(financialsModelKey(range));
  if (!model?.payload?.points?.length) return error('Financials is warming', 503, { 'Cache-Control': 'no-store', 'Retry-After': '30' });
  const now = options.now?.() ?? Date.now();
  const aged = ageFinancialsPayload(model.payload, now);
  const liveDelayed = Boolean(aged.live?.stale) || Boolean(aged.live?.through && now - Date.parse(aged.live.through) > 600_000);
  const stale = Boolean(model.stale || aged.stale || liveDelayed);
  const payload = { ...aged, stale,
    live: { ...aged.live, stale: Boolean(model.stale || liveDelayed) },
    read_model: { key: model.key, generated_at: model.generatedAt, source_updated_at: model.sourceUpdatedAt,
      fresh_until: model.freshUntil, stale }
  };
  return json(payload, 200, {
    'Cache-Control': 'public, max-age=15, must-revalidate',
    ETag: createReadModelEtag(payload),
    'X-Boone-Cache': stale ? 'read-model-stale' : 'read-model',
    'X-Boone-Age': String(model.ageSeconds ?? 0),
    'X-Boone-Read-Model-Stale': stale ? '1' : '0'
  });
}
