import { config } from '../lib/config.js';
import { error, json } from '../lib/http.js';
import { notifyWorkWake } from '../shared/live-events.js';
import { createReadModelEtag } from '../shared/read-models.js';
import {
  STATUS_CHURN_WAKE_KIND,
  getStatusChurnReadModel
} from '../shared/status-churn.js';

const WARM_WATCH_THROTTLE_MS = 15_000;
const COLD_WATCH_THROTTLE_MS = 2_000;

let lastWarmWatchAtMs = 0;
let lastColdWatchAtMs = 0;

function headerValue(request, name) {
  const normalized = String(name || '').toLowerCase();
  return String(
    request?.headers?.[normalized]
      ?? request?.headers?.get?.(name)
      ?? ''
  );
}

function etagMatches(request, etag) {
  return headerValue(request, 'if-none-match')
    .split(',')
    .map((value) => value.trim())
    .includes(etag);
}

async function resolveWakeClient(options = {}) {
  if (options.notifyClient) return options.notifyClient;
  if (options.pool) return options.pool;
  if (!config.databaseUrl) return null;
  try {
    const { pool } = await import('../db/pool.js');
    return pool;
  } catch {
    return null;
  }
}

export function resetStatusChurnWatchThrottle() {
  lastWarmWatchAtMs = 0;
  lastColdWatchAtMs = 0;
}

function triggerViewerWatch({ forceWarm = false, options = {} }) {
  const nowFn = options.now || Date.now;
  const nowMs = nowFn();
  if (forceWarm) {
    if (nowMs - lastColdWatchAtMs < COLD_WATCH_THROTTLE_MS) return;
    lastColdWatchAtMs = nowMs;
    lastWarmWatchAtMs = nowMs;
  } else {
    if (nowMs - lastWarmWatchAtMs < WARM_WATCH_THROTTLE_MS) return;
    lastWarmWatchAtMs = nowMs;
  }

  const notifyFn = options.notifyWorkWake || notifyWorkWake;
  Promise.resolve()
    .then(async () => {
      const client = await resolveWakeClient(options);
      if (!client && !options.notifyWorkWake) return;
      await notifyFn(client, {
        kind: STATUS_CHURN_WAKE_KIND,
        forceWarm: Boolean(forceWarm)
      });
    })
    .catch(() => {});
}

export async function handleStatusChurn(request, _url, options = {}) {
  const model = await (options.getReadModel || getStatusChurnReadModel)();
  const stale = Boolean(!model || model.payload?.stale || model.stale);

  // Signal active viewer presence (throttled) so the background live worker
  // warms cold/stale snapshots and refreshes once per block while churn is active.
  triggerViewerWatch({ forceWarm: !model || stale, options });

  if (!model) {
    return error('Churn tracker snapshot is warming up. Retrying shortly.', 503, {
      'Cache-Control': 'no-store',
      'Retry-After': '2'
    });
  }

  const etag = createReadModelEtag({ etag: model.etag, stale });
  const isActive = Boolean(model.payload?.active);
  const cacheControl = isActive
    ? (stale
      ? 'public, max-age=1, stale-if-error=30'
      : 'public, max-age=2, stale-while-revalidate=3, stale-if-error=30')
    : (stale
      ? 'public, max-age=2, stale-if-error=30'
      : 'public, max-age=5, stale-while-revalidate=10, stale-if-error=60');
  const headers = {
    'Cache-Control': cacheControl,
    ETag: etag,
    'Last-Modified': model.publishedAt || model.generatedAt,
    'X-Boone-Read-Model-Stale': stale ? '1' : '0',
    'X-Boone-Cache': stale ? 'read-model-stale' : 'read-model',
    'X-Boone-Age': String(model.ageSeconds ?? 0)
  };
  if (etagMatches(request, etag)) return { status: 304, body: null, headers };

  const warnings = [...new Set([
    ...(Array.isArray(model.payload?.warnings) ? model.payload.warnings : []),
    ...(stale ? ['Serving the last successful churn tracker snapshot'] : [])
  ])];

  return json({
    ...model.payload,
    stale,
    warnings,
    read_model: {
      key: model.key,
      schema_version: model.schemaVersion,
      generated_at: model.generatedAt,
      source_updated_at: model.sourceUpdatedAt,
      fresh_until: model.freshUntil,
      published_at: model.publishedAt,
      stale: model.stale
    }
  }, 200, headers);
}
