import { getRujiraBaseFeesDashboardPayload } from './rujira-base-fees.js';
import { getRujiraBaseLayerEarningsDashboardPayload } from './rujira-base-layer-earnings.js';
import { getRujiraReservePaymentsDashboardPayload } from './rujira-reserve-payments.js';
import { buildRapidSwapsSummaryPayload } from './rapid-swaps-dashboard.js';
import { buildTcFeeDashPayload } from './tc-fee-dash.js';
import { buildWasmArbEconomicsPayload } from './wasm-arb-economics.js';
import { ANALYTICS_READ_MODEL_KEYS } from './analytics-read-model-keys.js';
import { notifyModelReady } from './live-events.js';
import { buildAndPublishReadModel, getReadModel } from './read-models.js';
import {
  getRecentlyBuiltReadModel,
  minimumIntervalResult,
  scheduledNow
} from './scheduled-read-model.js';
import { config } from '../lib/config.js';

const RAPID_TTL_MS = 150_000;
export const RAPID_SWAPS_MIN_INTERVAL_MS = 45_000;
export const RAPID_SWAPS_NEW_SWAP_MIN_INTERVAL_MS = 15_000;
const APP_LAYER_TTL_MS = 330_000;
const TC_FEE_TTL_MS = 900_000;
const WASM_ARB_ECONOMICS_TTL_MS = 330_000;

function resolveRapidSwapsRevisionHeight(payload) {
  const latestRows = Array.isArray(payload?.latest_20) ? payload.latest_20 : [];
  const height = Math.max(
    0,
    Number(payload?.backend?.canonical_sync?.last_scanned_height) || 0,
    Number(payload?.ws_listener?.stats?.last_block) || 0,
    ...latestRows.map((row) => Number(row?.action_height) || 0)
  );
  return height > 0 ? Math.trunc(height) : null;
}

async function resolveNotifyTarget(options = {}) {
  if (options.notifyClient) return options.notifyClient;
  if (options.pool) return options.pool;
  if (config.databaseUrl) {
    try {
      const { pool } = await import('../db/pool.js');
      return pool;
    } catch {
      // Fall through to options.client if pool cannot be resolved.
    }
  }
  return options.client || null;
}

async function hasNewRapidSwapsSince(client, previousModel, options = {}) {
  if (typeof options.hasNewRapidSwaps === 'function') {
    return Boolean(await options.hasNewRapidSwaps(previousModel, client));
  }
  let db = client;
  if (!db || typeof db.query !== 'function') {
    if (!config.databaseUrl) return false;
    try {
      const { pool } = await import('../db/pool.js');
      db = pool;
    } catch {
      return false;
    }
  }
  try {
    const { rows } = await db.query(
      `select (select last_seen_at from rapid_swaps order by last_seen_at desc limit 1) as latest_seen_at,
              count(*)::bigint as total_tracked
       from rapid_swaps`
    );
    const latestSeenMs = Date.parse(rows?.[0]?.latest_seen_at || '');
    const previousGenMs = Date.parse(previousModel?.generatedAt || '');
    const currentTotal = Number(rows?.[0]?.total_tracked);
    const previousTotal = Number(previousModel?.payload?.total_tracked);
    if (Number.isFinite(previousTotal) && Number.isFinite(currentTotal) && currentTotal !== previousTotal) {
      return true;
    }
    if (Number.isFinite(latestSeenMs) && Number.isFinite(previousGenMs) && latestSeenMs > previousGenMs) {
      return true;
    }
    return false;
  } catch {
    return false;
  }
}

export async function refreshRapidSwapsReadModel(options = {}) {
  const modelKey = ANALYTICS_READ_MODEL_KEYS.rapidSwaps;
  const now = scheduledNow(options);
  const nowMs = now().getTime();
  const readModel = options.getReadModel || getReadModel;
  const previous = await readModel(modelKey, {
    client: options.client,
    nowMs
  });

  if (options.force !== true && previous?.generatedAt) {
    const ageMs = nowMs - Date.parse(previous.generatedAt);
    if (ageMs >= 0 && ageMs < RAPID_SWAPS_NEW_SWAP_MIN_INTERVAL_MS) {
      return minimumIntervalResult(previous);
    }
    if (ageMs >= RAPID_SWAPS_NEW_SWAP_MIN_INTERVAL_MS && ageMs < RAPID_SWAPS_MIN_INTERVAL_MS) {
      const hasNew = await hasNewRapidSwapsSince(options.client, previous, options);
      if (!hasNew) {
        return minimumIntervalResult(previous);
      }
    }
  }

  const publish = options.buildAndPublish || buildAndPublishReadModel;
  const buildPayload = options.buildRapidSwapsPayload || buildRapidSwapsSummaryPayload;
  const result = await publish({
    modelKey,
    client: options.client,
    ttlMs: RAPID_TTL_MS,
    schemaVersion: 1,
    now,
    build: async (client) => {
      const payload = await buildPayload(client, { now: now() });
      return {
        payload,
        generatedAt: payload.as_of,
        sourceUpdatedAt: payload.backend?.canonical_sync?.last_scanned_at || payload.backend?.last_run_at,
        stats: {
          swaps: payload.total_tracked,
          daily_buckets: payload.chart_buckets?.length || 0,
          payload_contract: payload.schema_version,
          model_revision: payload.model_revision || null
        }
      };
    }
  });

  const previousRevision = previous?.payload?.model_revision || null;
  const nextPayload = result?.model?.payload || null;
  const nextRevision = nextPayload?.model_revision || null;
  if (result?.ok === true && nextRevision && nextRevision !== previousRevision) {
    const notifyReady = options.notifyModelReady || notifyModelReady;
    const notifyTarget = await resolveNotifyTarget(options);
    if (
      typeof options.notifyModelReady === 'function'
      || (notifyTarget && typeof notifyTarget.query === 'function')
    ) {
      await Promise.resolve(notifyReady(notifyTarget, {
        model: modelKey,
        revision: nextRevision,
        height: resolveRapidSwapsRevisionHeight(nextPayload),
        committedAt: result.model.publishedAt || result.model.generatedAt || now().toISOString(),
        meta: {
          totalTracked: Number(nextPayload.total_tracked) || 0,
          recent24hCount: Number(nextPayload.recent_24h_count) || 0
        }
      })).catch(() => {});
    }
  }

  return result;
}

export async function refreshAppLayerBaseFeesReadModel(options = {}) {
  const modelKey = ANALYTICS_READ_MODEL_KEYS.appLayerBaseFees;
  const existing = await getRecentlyBuiltReadModel(modelKey, options, 240_000);
  if (existing) return minimumIntervalResult(existing);
  const now = scheduledNow(options);
  return buildAndPublishReadModel({
    modelKey,
    client: options.client,
    ttlMs: APP_LAYER_TTL_MS,
    schemaVersion: 1,
    now,
    build: async (client) => {
      const payload = await getRujiraBaseFeesDashboardPayload(client);
      return {
        payload,
        generatedAt: now().toISOString(),
        sourceUpdatedAt: payload.meta?.updatedAt,
        stats: {
          events: payload.meta?.matchedSwapFeeEventCount || 0,
          daily_rows: payload.daily?.length || 0,
          weekly_rows: payload.weekly?.length || 0
        }
      };
    }
  });
}

export async function refreshAppLayerReservePaymentsReadModel(options = {}) {
  const modelKey = ANALYTICS_READ_MODEL_KEYS.appLayerReservePayments;
  const existing = await getRecentlyBuiltReadModel(modelKey, options, 240_000);
  if (existing) return minimumIntervalResult(existing);
  const now = scheduledNow(options);
  return buildAndPublishReadModel({
    modelKey,
    client: options.client,
    ttlMs: APP_LAYER_TTL_MS,
    schemaVersion: 1,
    now,
    build: async (client) => {
      const payload = await getRujiraReservePaymentsDashboardPayload(client, { eventLimit: 100 });
      return {
        payload,
        generatedAt: now().toISOString(),
        sourceUpdatedAt: payload.meta?.updatedAt,
        stats: {
          events: payload.meta?.eventCount || 0,
          returned_events: payload.events?.length || 0,
          daily_rows: payload.daily?.length || 0,
          weekly_rows: payload.weekly?.length || 0
        }
      };
    }
  });
}

export async function refreshAppLayerBaseLayerEarningsReadModel(options = {}) {
  const modelKey = ANALYTICS_READ_MODEL_KEYS.appLayerBaseLayerEarnings;
  const existing = await getRecentlyBuiltReadModel(modelKey, options, 60_000);
  if (existing) return minimumIntervalResult(existing);
  const now = scheduledNow(options);
  return buildAndPublishReadModel({
    modelKey,
    client: options.client,
    ttlMs: APP_LAYER_TTL_MS,
    schemaVersion: 1,
    now,
    build: async (client) => {
      const payload = await getRujiraBaseLayerEarningsDashboardPayload(client);
      return {
        payload,
        generatedAt: now().toISOString(),
        sourceUpdatedAt: payload.meta?.generatedAt,
        stats: {
          daily_rows: payload.daily?.length || 0,
          weekly_rows: payload.weekly?.length || 0,
          unpriced_denoms: payload.meta?.unpricedCoinCount || 0,
          source_stale: Boolean(payload.meta?.stale)
        }
      };
    }
  });
}

export async function refreshTcFeeDashReadModel(options = {}) {
  const modelKey = ANALYTICS_READ_MODEL_KEYS.tcFeeDash;
  const existing = await getRecentlyBuiltReadModel(modelKey, options, 300_000);
  if (existing) return minimumIntervalResult(existing);
  const now = scheduledNow(options);
  return buildAndPublishReadModel({
    modelKey,
    client: options.client,
    ttlMs: TC_FEE_TTL_MS,
    schemaVersion: 1,
    now,
    build: (client) => buildTcFeeDashPayload(client, { generatedAt: now().toISOString() })
  });
}

export async function refreshWasmArbEconomicsReadModel(options = {}) {
  const modelKey = ANALYTICS_READ_MODEL_KEYS.wasmArbEconomics;
  const existing = await getRecentlyBuiltReadModel(modelKey, options, 60_000);
  if (existing) return minimumIntervalResult(existing);
  const now = scheduledNow(options);
  return buildAndPublishReadModel({
    modelKey,
    client: options.client,
    ttlMs: WASM_ARB_ECONOMICS_TTL_MS,
    schemaVersion: 3,
    now,
    build: (client) => buildWasmArbEconomicsPayload(client, {
      generatedAt: now().toISOString()
    })
  });
}

// Keep this list limited to database-backed builders. Provider-backed models
// run in independent processes so a slow THORNode or market-history provider
// cannot hold the shared analytics advisory lock or delay these snapshots.
// Keep appLayerBaseFees last so a heavy App Layer rebuild can never starve
// compact models (tcFeeDash, wasmArbEconomics).
export const ANALYTICS_DATABASE_READ_MODEL_REFRESHERS = Object.freeze([
  ['rapidSwaps', refreshRapidSwapsReadModel],
  ['appLayerReservePayments', refreshAppLayerReservePaymentsReadModel],
  ['appLayerBaseLayerEarnings', refreshAppLayerBaseLayerEarningsReadModel],
  ['tcFeeDash', refreshTcFeeDashReadModel],
  ['wasmArbEconomics', refreshWasmArbEconomicsReadModel],
  ['appLayerBaseFees', refreshAppLayerBaseFeesReadModel]
]);

export async function refreshAnalyticsReadModels(options = {}) {
  // Keep the expensive App Layer scan sequential so it cannot consume the
  // entire connection pool alongside the compact models.
  const results = {};
  const refreshers = options.refreshers || ANALYTICS_DATABASE_READ_MODEL_REFRESHERS;
  for (const [name, refresh] of refreshers) {
    try {
      results[name] = await refresh(options);
    } catch (error) {
      results[name] = {
        ok: false,
        error: error?.message || String(error)
      };
    }
  }
  return results;
}
