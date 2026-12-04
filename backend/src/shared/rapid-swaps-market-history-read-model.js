import { config } from '../lib/config.js';
import { ANALYTICS_READ_MODEL_KEYS } from './analytics-read-model-keys.js';
import { financialsModelKey } from './financials-read-model.js';
import { FINANCIALS_HOURLY_MODEL_KEY } from '../../../shared/financials/hourly.js';
import { buildRapidSwapMarketHistoryPayload } from './rapid-swaps-market-history.js';
import { buildAndPublishReadModel, getReadModel } from './read-models.js';
import {
  getRecentlyBuiltReadModel,
  minimumIntervalResult,
  scheduledNow
} from './scheduled-read-model.js';

// Leave a complete timer interval of headroom so jitter and build time do not
// make a healthy model expire while its hourly successor is being built.
export const RAPID_SWAP_MARKET_HISTORY_TTL_MS = 120 * 60_000;

function laterStartTime(...values) {
  const timestamps = values
    .map((value) => Date.parse(value || ''))
    .filter(Number.isFinite);
  return timestamps.length ? new Date(Math.max(...timestamps)).toISOString() : null;
}

export async function refreshRapidSwapMarketHistoryReadModel(options = {}) {
  const modelKey = ANALYTICS_READ_MODEL_KEYS.rapidSwapMarketHistory;
  const existing = await getRecentlyBuiltReadModel(modelKey, options, 240_000);
  if (existing) return minimumIntervalResult(existing);
  const now = scheduledNow(options);
  const readModel = options.getReadModel || getReadModel;
  const [previous, trackerModel, financialsDaily, financialsHourly] = await Promise.all([
    readModel(modelKey, {
      client: options.client,
      allowStale: true
    }),
    readModel(ANALYTICS_READ_MODEL_KEYS.rapidSwaps, {
      client: options.client,
      allowStale: true
    }).catch(() => null),
    options.financialsDaily !== undefined
      ? Promise.resolve(options.financialsDaily)
      : readModel(financialsModelKey('all'), {
          client: options.client,
          allowStale: false
        }).catch(() => null),
    options.financialsHourly !== undefined
      ? Promise.resolve(options.financialsHourly)
      : readModel(FINANCIALS_HOURLY_MODEL_KEY, {
          client: options.client,
          allowStale: false
        }).catch(() => null)
  ]);
  const startTime = options.marketHistoryStartTime || laterStartTime(
    config.rapidSwapsHistoryStartTime,
    trackerModel?.payload?.tracker_started_at
  );
  return buildAndPublishReadModel({
    modelKey,
    client: options.client,
    ttlMs: RAPID_SWAP_MARKET_HISTORY_TTL_MS,
    schemaVersion: 1,
    now,
    build: async () => {
      const payload = await buildRapidSwapMarketHistoryPayload({
        now: now(),
        previous: previous?.payload,
        startTime,
        financialsDaily,
        financialsHourly,
        fetchDune: options.fetchMarketHistoryDune,
        fetchMidgard: options.fetchMarketHistoryMidgard,
        midgardTimeoutMs: options.marketHistoryMidgardTimeoutMs
      });
      return {
        payload,
        generatedAt: payload.as_of,
        sourceUpdatedAt: payload.source_updated_at,
        stats: {
          hourly_rows: payload.segments?.hour?.intervals?.length || 0,
          daily_rows: payload.segments?.day?.intervals?.length || 0,
          hourly_source: payload.segments?.hour?.source || '',
          daily_source: payload.segments?.day?.source || '',
          stale_segments: Object.values(payload.segments || {})
            .filter((segment) => segment?.stale).length,
          warning: payload.warning || ''
        }
      };
    }
  });
}
