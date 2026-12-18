import { ANALYTICS_READ_MODEL_KEYS } from './analytics-read-model-keys.js';

export const MODEL_REVISIONS_NOTIFY_CHANNEL = 'boonetools_model_revisions';
export const WORK_WAKE_NOTIFY_CHANNEL = 'boonetools_work_wake';
export const MAX_PG_NOTIFY_BYTES = 7_200;

const ARRAY_TRIM_STEPS = [20, 10, 5, 0];

function plainObject(value) {
  return value && typeof value === 'object' && !Array.isArray(value) ? value : {};
}

function nonEmptyString(value) {
  const normalized = String(value ?? '').trim();
  return normalized || null;
}

function optionalHeight(value) {
  if (value == null || value === '') return null;
  const numeric = Number(value);
  return Number.isFinite(numeric) && Math.trunc(numeric) > 0 ? Math.trunc(numeric) : null;
}

function optionalIsoTimestamp(value) {
  if (value == null || value === '') return null;
  const parsed = Date.parse(String(value));
  return Number.isFinite(parsed) ? new Date(parsed).toISOString() : null;
}

function optionalFiniteNumber(value) {
  if (value == null || value === '') return null;
  const numeric = Number(value);
  return Number.isFinite(numeric) ? numeric : null;
}

function byteLength(serialized) {
  return Buffer.byteLength(serialized, 'utf8');
}

function trimArraysInObject(obj, limit) {
  let trimmed = false;
  const next = {};
  for (const [key, value] of Object.entries(obj)) {
    if (Array.isArray(value) && value.length > limit) {
      next[key] = value.slice(0, limit);
      trimmed = true;
    } else {
      next[key] = value;
    }
  }
  return { value: next, trimmed };
}

function compactScalarMeta(meta) {
  const next = {};
  for (const [key, value] of Object.entries(meta)) {
    if (typeof value === 'boolean' || typeof value === 'number') {
      next[key] = value;
    }
  }
  next.truncated = true;
  return next;
}

function buildCompactFallback(payload) {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    return { truncated: true };
  }

  if (payload.event != null) {
    return {
      event: String(payload.event),
      ...(payload.model != null ? { model: String(payload.model) } : {}),
      ...(payload.revision != null ? { revision: String(payload.revision) } : {}),
      ...(payload.height !== undefined ? { height: payload.height } : {}),
      truncated: true
    };
  }

  if (payload.height != null && payload.time != null) {
    return {
      height: payload.height,
      time: payload.time,
      ...(payload.time_ms !== undefined ? { time_ms: payload.time_ms } : {}),
      interval_ms: payload.interval_ms ?? null,
      block_hash: typeof payload.block_hash === 'string' ? payload.block_hash.slice(0, 128) : '',
      has_swap_events: Boolean(payload.has_swap_events),
      source: typeof payload.source === 'string' ? payload.source.slice(0, 64) : 'liquify-ws',
      truncated: true
    };
  }

  return {
    ...(payload.model != null ? { model: String(payload.model) } : {}),
    ...(payload.revision != null ? { revision: String(payload.revision) } : {}),
    ...(payload.height !== undefined ? { height: payload.height } : {}),
    truncated: true
  };
}

function fitPgNotifyPayload(payload, maxBytes) {
  let serialized = JSON.stringify(payload);
  let bytes = byteLength(serialized);
  if (bytes <= maxBytes) {
    return { ok: true, payload, serialized, bytes, truncated: false };
  }

  if (payload && typeof payload === 'object' && !Array.isArray(payload)) {
    // Pass 1: progressively trim oversized arrays in meta (e.g. keys/nodes)
    // or top-level arrays (e.g. pol_reserve_deployments or work_wake keys/nodes).
    for (const limit of ARRAY_TRIM_STEPS) {
      let candidate = null;
      if (payload.meta && typeof payload.meta === 'object' && !Array.isArray(payload.meta)) {
        const trimmedMeta = trimArraysInObject(payload.meta, limit);
        candidate = {
          ...payload,
          meta: { ...trimmedMeta.value, truncated: true }
        };
      } else {
        const trimmedTop = trimArraysInObject(payload, limit);
        if (trimmedTop.trimmed) {
          candidate = { ...trimmedTop.value, truncated: true };
        }
      }

      if (candidate) {
        serialized = JSON.stringify(candidate);
        bytes = byteLength(serialized);
        if (bytes <= maxBytes) {
          return { ok: true, payload: candidate, serialized, bytes, truncated: true };
        }
      }
    }

    // Pass 2: strip non-scalar fields from meta while keeping boolean/numeric flags.
    if (payload.meta && typeof payload.meta === 'object' && !Array.isArray(payload.meta)) {
      const candidate = {
        ...payload,
        meta: compactScalarMeta(payload.meta)
      };
      serialized = JSON.stringify(candidate);
      bytes = byteLength(serialized);
      if (bytes <= maxBytes) {
        return { ok: true, payload: candidate, serialized, bytes, truncated: true };
      }
    }
  }

  // Pass 3: compact fallback reference — strictly byte-checked before sending.
  const fallback = buildCompactFallback(payload);
  serialized = JSON.stringify(fallback);
  bytes = byteLength(serialized);
  if (bytes <= maxBytes) {
    return { ok: true, payload: fallback, serialized, bytes, truncated: true };
  }

  return {
    ok: false,
    payload: fallback,
    serialized,
    bytes,
    truncated: true,
    reason: 'payload_exceeds_limit'
  };
}

/**
 * Emit a byte-guarded PostgreSQL NOTIFY payload without ever throwing.
 *
 * IMPORTANT (Astra B1): Callers MUST invoke safePgNotify strictly post-commit,
 * never inside an open SQL transaction. A pg_notify error inside a transaction
 * would mark the transaction aborted even if the JS error is caught.
 */
export async function safePgNotify(dbClient, channel, payload, options = {}) {
  const log = typeof options.log === 'function'
    ? options.log
    : (message) => console.error(JSON.stringify({ type: 'pg_notify_error', message }));
  const maxBytes = Math.max(
    64,
    Math.min(MAX_PG_NOTIFY_BYTES, Math.trunc(Number(options.maxBytes) || MAX_PG_NOTIFY_BYTES))
  );
  const channelName = nonEmptyString(channel);
  if (!channelName) {
    log('safePgNotify skipped: notification channel is required');
    return { ok: false, notified: false, truncated: false, bytes: 0, reason: 'invalid_channel' };
  }
  if (!dbClient || typeof dbClient.query !== 'function') {
    log(`safePgNotify(${channelName}) skipped: missing dbClient.query`);
    return { ok: false, notified: false, truncated: false, bytes: 0, reason: 'invalid_client' };
  }

  let fitted;
  try {
    fitted = fitPgNotifyPayload(payload, maxBytes);
  } catch (error) {
    log(`safePgNotify(${channelName}) serialization failed: ${error?.message || error}`);
    return { ok: false, notified: false, truncated: false, bytes: 0, reason: 'serialization_error', error };
  }

  if (!fitted.ok) {
    log(
      `safePgNotify(${channelName}) dropped oversized fallback payload (${fitted.bytes} B > ${maxBytes} B)`
    );
    return {
      ok: false,
      notified: false,
      truncated: true,
      bytes: fitted.bytes,
      reason: fitted.reason
    };
  }

  try {
    await dbClient.query('select pg_notify($1, $2)', [channelName, fitted.serialized]);
    return {
      ok: true,
      notified: true,
      truncated: fitted.truncated,
      bytes: fitted.bytes,
      payload: fitted.payload
    };
  } catch (error) {
    log(`safePgNotify(${channelName}) query failed: ${error?.message || error}`);
    return {
      ok: false,
      notified: false,
      truncated: fitted.truncated,
      bytes: fitted.bytes,
      reason: 'query_error',
      error
    };
  }
}

export async function notifyModelReady(
  dbClient,
  {
    model,
    revision,
    height = null,
    committedAt = new Date().toISOString(),
    meta = {}
  } = {},
  options = {}
) {
  const normalizedModel = nonEmptyString(model);
  const normalizedRevision = nonEmptyString(revision);
  if (!normalizedModel || !normalizedRevision) {
    const log = typeof options.log === 'function'
      ? options.log
      : (message) => console.error(JSON.stringify({ type: 'pg_notify_error', message }));
    log('notifyModelReady skipped: model and revision are required');
    return { ok: false, notified: false, truncated: false, bytes: 0, reason: 'invalid_payload' };
  }

  const payload = {
    event: 'model_ready',
    model: normalizedModel,
    revision: normalizedRevision,
    height: optionalHeight(height),
    committed_at: optionalIsoTimestamp(committedAt) || new Date().toISOString(),
    meta: plainObject(meta)
  };
  return safePgNotify(dbClient, MODEL_REVISIONS_NOTIFY_CHANNEL, payload, options);
}

export async function notifyRapidSwapPreview(dbClient, { height = null, swap } = {}, options = {}) {
  if (!swap || typeof swap !== 'object' || Array.isArray(swap)) {
    const log = typeof options.log === 'function'
      ? options.log
      : (message) => console.error(JSON.stringify({ type: 'pg_notify_error', message }));
    log('notifyRapidSwapPreview skipped: swap object is required');
    return { ok: false, notified: false, truncated: false, bytes: 0, reason: 'invalid_payload' };
  }

  const payload = {
    event: 'rapid_swap_preview',
    height: optionalHeight(height),
    swap
  };
  return safePgNotify(dbClient, MODEL_REVISIONS_NOTIFY_CHANNEL, payload, options);
}

export async function notifyAppLayerPreview(
  dbClient,
  {
    height = null,
    kind,
    blockTime = null,
    spotRunePriceUsd = null,
    spotPriceAsOf = null,
    summary = {}
  } = {},
  options = {}
) {
  const normalizedKind = nonEmptyString(kind);
  if (!normalizedKind) {
    const log = typeof options.log === 'function'
      ? options.log
      : (message) => console.error(JSON.stringify({ type: 'pg_notify_error', message }));
    log('notifyAppLayerPreview skipped: kind is required');
    return { ok: false, notified: false, truncated: false, bytes: 0, reason: 'invalid_payload' };
  }

  const payload = {
    event: 'app_layer_preview',
    height: optionalHeight(height),
    kind: normalizedKind,
    block_time: optionalIsoTimestamp(blockTime),
    spot_rune_price_usd: optionalFiniteNumber(spotRunePriceUsd),
    spot_price_as_of: optionalIsoTimestamp(spotPriceAsOf),
    summary: plainObject(summary)
  };
  return safePgNotify(dbClient, MODEL_REVISIONS_NOTIFY_CHANNEL, payload, options);
}

export async function notifyWorkWake(dbClient, payload = {}, options = {}) {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    const log = typeof options.log === 'function'
      ? options.log
      : (message) => console.error(JSON.stringify({ type: 'pg_notify_error', message }));
    log('notifyWorkWake skipped: payload object is required');
    return { ok: false, notified: false, truncated: false, bytes: 0, reason: 'invalid_payload' };
  }
  return safePgNotify(dbClient, WORK_WAKE_NOTIFY_CHANNEL, payload, options);
}

export function parseLiveNotificationPayload(raw) {
  let payload;
  try {
    payload = typeof raw === 'string' ? JSON.parse(raw) : raw;
  } catch {
    return null;
  }
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return null;

  const event = nonEmptyString(payload.event);
  if (event === 'model_ready') {
    const model = nonEmptyString(payload.model);
    const revision = nonEmptyString(payload.revision);
    if (!model || !revision) return null;
    const meta = plainObject(payload.meta);
    return {
      event: 'model_ready',
      model,
      revision,
      height: optionalHeight(payload.height),
      committed_at: optionalIsoTimestamp(payload.committed_at ?? payload.committedAt),
      meta: payload.truncated === true ? { ...meta, truncated: true } : meta
    };
  }

  if (event === 'rapid_swap_preview') {
    if (!payload.swap || typeof payload.swap !== 'object' || Array.isArray(payload.swap)) {
      return null;
    }
    return {
      event: 'rapid_swap_preview',
      height: optionalHeight(payload.height),
      swap: payload.swap
    };
  }

  if (event === 'app_layer_preview') {
    const kind = nonEmptyString(payload.kind);
    if (!kind) return null;
    return {
      event: 'app_layer_preview',
      height: optionalHeight(payload.height),
      kind,
      block_time: optionalIsoTimestamp(payload.block_time ?? payload.blockTime),
      spot_rune_price_usd: optionalFiniteNumber(
        payload.spot_rune_price_usd ?? payload.spotRunePriceUsd
      ),
      spot_price_as_of: optionalIsoTimestamp(
        payload.spot_price_as_of ?? payload.spotPriceAsOf
      ),
      summary: plainObject(payload.summary)
    };
  }

  return null;
}

export function resolveInvalidationKeysForModelReady(payload) {
  if (!payload || payload.event !== 'model_ready' || !payload.model) return [];
  const keys = new Set([payload.model]);
  const meta = plainObject(payload.meta);

  if (payload.model === ANALYTICS_READ_MODEL_KEYS.nodeVotes) {
    keys.add(ANALYTICS_READ_MODEL_KEYS.nodeVotesChainState);
    if (
      meta.versionChanged
      || meta.churnChanged
      || meta.mimirChanged
      || meta.statusHaltChanged
    ) {
      keys.add('thornode-core:v1');
    }
    if (meta.statusHaltChanged) {
      keys.add('status-live:v1');
    }
  } else if (payload.model === 'status-live:v1') {
    if (meta.churnChanged || meta.statusHaltChanged) {
      keys.add('thornode-core:v1');
    }
  } else if (payload.model === ANALYTICS_READ_MODEL_KEYS.appLayerLiveState) {
    if (meta.earningsUpdated) {
      keys.add(ANALYTICS_READ_MODEL_KEYS.appLayerBaseLayerEarnings);
    }
  } else if (payload.model === ANALYTICS_READ_MODEL_KEYS.appLayerBaseLayerEarnings) {
    keys.add(ANALYTICS_READ_MODEL_KEYS.appLayerLiveState);
  } else if (payload.model === 'financials:all:v1') {
    keys.add('financials:30d:v1');
    keys.add('financials:90d:v1');
    keys.add('financials:1y:v1');
    keys.add('financials:hour:30d:v1');
  }

  return [...keys];
}

export function getEnabledLiveModels(cfg = {}) {
  if (cfg.liveModelHintsEnabled === false || cfg.liveHintsEnabled === false) {
    return [];
  }
  const models = [];
  if (cfg.voteLiveWakeEnabled !== false) {
    models.push(
      ANALYTICS_READ_MODEL_KEYS.nodeVotes,
      'thornode-core:v1',
      'status-live:v1'
    );
  }
  if (cfg.rapidSwapsLivePreviewEnabled !== false) {
    models.push(ANALYTICS_READ_MODEL_KEYS.rapidSwaps);
  }
  if (cfg.appLayerLiveWakeEnabled !== false) {
    models.push(
      ANALYTICS_READ_MODEL_KEYS.appLayerLiveState,
      ANALYTICS_READ_MODEL_KEYS.appLayerBaseLayerEarnings
    );
  }
  models.push(
    'status-churn:v1',
    'status-in-flight:v1',
    'financials:all:v1',
    'pool-analysis:v2',
    'pool-dislocation-summary:v1',
    'affiliates:v1',
    'rune-supply:v2'
  );
  return [...new Set(models)];
}
