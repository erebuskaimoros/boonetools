import { config } from '../lib/config.js';
import { error, json } from '../lib/http.js';
import { notifyWorkWake } from '../shared/live-events.js';
import { createReadModelEtag } from '../shared/read-models.js';
import {
  SUPPLY_WAKE_KIND,
  getSupplyReadModel
} from '../shared/supply.js';

const WARM_WATCH_THROTTLE_MS = 60_000;
const COLD_WATCH_THROTTLE_MS = 5_000;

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

export function resetSupplyWatchThrottle() {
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
        kind: SUPPLY_WAKE_KIND,
        forceWarm: Boolean(forceWarm)
      });
    })
    .catch(() => {});
}

export async function handleSupply(request, _url, options = {}) {
  const model = await (options.getReadModel || getSupplyReadModel)();
  const stale = Boolean(!model || model.payload?.stale || model.stale);

  triggerViewerWatch({ forceWarm: !model || stale, options });

  if (!model) {
    return error('RUNE supply read model is warming up. Retrying shortly.', 503, {
      'Cache-Control': 'no-store',
      'Retry-After': '10'
    });
  }

  const etag = createReadModelEtag({ etag: model.etag, stale });
  const headers = {
    'Cache-Control': stale
      ? 'public, max-age=10, stale-if-error=60'
      : 'public, max-age=60, stale-while-revalidate=60, stale-if-error=300',
    ETag: etag,
    'Last-Modified': model.publishedAt || model.generatedAt,
    'X-Boone-Read-Model-Stale': stale ? '1' : '0',
    'X-Boone-Cache': stale ? 'read-model-stale' : 'read-model',
    'X-Boone-Age': String(model.ageSeconds ?? 0)
  };
  if (etagMatches(request, etag)) return { status: 304, body: null, headers };

  const warnings = [...new Set([
    ...(Array.isArray(model.payload?.warnings) ? model.payload.warnings : []),
    ...(stale ? ['Serving the last successful RUNE supply snapshot'] : [])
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
