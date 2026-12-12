import { withAdvisoryLock } from '../db/lock.js';
import { config } from '../lib/config.js';
import { loadLatestChainHead } from './chain-headers.js';
import { notifyModelReady } from './live-events.js';
import { buildAndPublishReadModel, getReadModel } from './read-models.js';
import { extractThorHeight, fetchThorchain } from './thornode.js';
import { getThorNodeCoreSnapshot } from './thornode-core-snapshot.js';

export const STATUS_IN_FLIGHT_MODEL_KEY = 'status-in-flight:v1';
export const STATUS_IN_FLIGHT_SCHEMA_VERSION = 1;
export const STATUS_IN_FLIGHT_TTL_MS = 20_000;
export const STATUS_IN_FLIGHT_LOCK_KEY = 'boonetools:status-in-flight';
export const STATUS_IN_FLIGHT_WAKE_KIND = 'status_in_flight_watch';
export const STATUS_IN_FLIGHT_VIEWER_WINDOW_MS = 90_000;
export const STATUS_IN_FLIGHT_MIN_SPACING_MS = 2_000;
export const STATUS_IN_FLIGHT_COLD_REFRESH_MAX_AGE_MS = 6_000;
export const STATUS_IN_FLIGHT_LIMIT_SWAPS_PAGE_SIZE = 200;

const QUEUE_REQUEST_TIMEOUT_MS = 6_000;

function positiveInt(value, fallback) {
  const parsed = Number(value);
  return Number.isFinite(parsed) && Math.trunc(parsed) > 0 ? Math.trunc(parsed) : fallback;
}

function buildStatusInFlightRevision(model, height) {
  const stamp = model?.publishedAt || model?.generatedAt || new Date().toISOString();
  const normalizedHeight = Number.isFinite(Number(height)) && Number(height) > 0
    ? Math.trunc(Number(height))
    : 0;
  return `${stamp}#${normalizedHeight}`;
}

async function resolveNotifyClient(options = {}) {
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

export async function getStatusInFlightReadModel(options = {}) {
  return getReadModel(STATUS_IN_FLIGHT_MODEL_KEY, {
    ...options,
    allowStale: options.allowStale !== false
  });
}

function coreFieldPresent(value, expectArray = false) {
  if (expectArray) return Array.isArray(value) && value.length > 0;
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value) && Object.keys(value).length > 0;
}

async function defaultLoadSwapFeesByTxId(client, txIds) {
  if (!client || typeof client.query !== 'function' || !Array.isArray(txIds) || txIds.length === 0) {
    return {};
  }
  const { rows } = await client.query(
    `select tx_id, fee_rune_e8::text as fee_rune_e8
     from financials_swap_candidates
     where tx_id = any($1::text[])
       and fee_rune_e8 is not null`,
    [txIds]
  );
  /** @type {Record<string, string>} */
  const map = {};
  for (const row of Array.isArray(rows) ? rows : []) {
    const id = String(row?.tx_id || '').trim().toUpperCase();
    const fee = String(row?.fee_rune_e8 || '').trim();
    if (id && /^\d+$/.test(fee)) {
      map[id] = fee;
    }
  }
  return map;
}

/**
 * Build a shared per-block snapshot of live THORNode queues + trade asset depths.
 * Reuses the shared `thornode-core:v1` snapshot for `pools`, `mimir`,
 * `inbound_addresses`, and `network` whenever available, and fetches only the
 * fast-changing queue/state endpoints once per block across all viewers.
 */
export async function buildStatusInFlightSnapshot(options = {}) {
  const fetchThor = options.fetchThorchain || fetchThorchain;
  const loadCore = options.getThorNodeCoreSnapshot
    || (() => getThorNodeCoreSnapshot({ client: options.client, allowStale: true, cache: false }));
  const loadHead = options.loadLatestChainHead
    || (typeof options.client?.query === 'function' ? loadLatestChainHead : async () => null);
  const loadSwapFees = options.loadSwapFeesByTxId || defaultLoadSwapFeesByTxId;
  const generatedAt = options.generatedAt || new Date().toISOString();

  const [coreResult, headResult] = await Promise.allSettled([
    loadCore(),
    loadHead(options.client)
  ]);

  const coreRecord = coreResult.status === 'fulfilled' ? coreResult.value : null;
  const corePayload = coreRecord?.payload || coreRecord || null;
  const latestHead = headResult.status === 'fulfilled' ? headResult.value : null;

  const thorOptions = {
    timeoutMs: positiveInt(options.timeoutMs, QUEUE_REQUEST_TIMEOUT_MS),
    cooldownClient: options.client
  };

  /** @type {Array<{ key: string, run: () => Promise<any>, liveQueue?: boolean }>} */
  const requests = [
    { key: 'queueSummary', liveQueue: true, run: () => fetchThor('/thorchain/queue', thorOptions) },
    { key: 'streamingSwaps', liveQueue: true, run: () => fetchThor('/thorchain/swaps/streaming', thorOptions) },
    {
      key: 'limitSwaps',
      liveQueue: true,
      run: () => fetchThor(`/thorchain/queue/limit_swaps?limit=${STATUS_IN_FLIGHT_LIMIT_SWAPS_PAGE_SIZE}&offset=0`, thorOptions)
    },
    { key: 'outboundQueue', liveQueue: true, run: () => fetchThor('/thorchain/queue/outbound', thorOptions) },
    { key: 'scheduledOutbounds', liveQueue: true, run: () => fetchThor('/thorchain/queue/scheduled', thorOptions) },
    { key: 'blameNodes', liveQueue: true, run: () => fetchThor('/thorchain/blame/nodes', thorOptions) },
    { key: 'tradeUnits', liveQueue: true, run: () => fetchThor('/thorchain/trade/units', thorOptions) }
  ];

  // Reuse shared core snapshot fields whenever present; fall back only if cold/absent.
  const raw = {
    mimir: coreFieldPresent(corePayload?.mimir) ? corePayload.mimir : null,
    inboundAddresses: coreFieldPresent(corePayload?.inbound_addresses, true) ? corePayload.inbound_addresses : null,
    pools: coreFieldPresent(corePayload?.pools, true) ? corePayload.pools : null,
    network: coreFieldPresent(corePayload?.network) ? corePayload.network : null
  };

  if (!raw.mimir) {
    requests.push({ key: 'mimir', run: () => fetchThor('/thorchain/mimir', thorOptions) });
  }
  if (!raw.inboundAddresses) {
    requests.push({ key: 'inboundAddresses', run: () => fetchThor('/thorchain/inbound_addresses', thorOptions) });
  }
  if (!raw.pools) {
    requests.push({ key: 'pools', run: () => fetchThor('/thorchain/pools', thorOptions) });
  }
  if (!raw.network) {
    requests.push({ key: 'network', run: () => fetchThor('/thorchain/network', thorOptions) });
  }

  const settled = await Promise.allSettled(requests.map((req) => req.run()));
  const warnings = [];
  let liveQueueSucceeded = 0;

  settled.forEach((result, index) => {
    const req = requests[index];
    if (result.status === 'fulfilled') {
      raw[req.key] = result.value;
      if (req.liveQueue) liveQueueSucceeded += 1;
    } else {
      raw[req.key] = null;
      warnings.push(`${req.key}: ${result.reason?.message || 'unavailable'}`);
    }
  });

  if (liveQueueSucceeded === 0) {
    throw new Error('Unable to load live in-flight queue data from THORNode');
  }

  // Fetch page 2 of standing limit swaps if more than 200 are open.
  if (raw.limitSwaps?.pagination?.has_next && Array.isArray(raw.limitSwaps.limit_swaps)) {
    try {
      const page2 = await fetchThor(
        `/thorchain/queue/limit_swaps?limit=${STATUS_IN_FLIGHT_LIMIT_SWAPS_PAGE_SIZE}&offset=${STATUS_IN_FLIGHT_LIMIT_SWAPS_PAGE_SIZE}`,
        thorOptions
      );
      if (Array.isArray(page2?.limit_swaps)) {
        raw.limitSwaps = {
          ...raw.limitSwaps,
          limit_swaps: [...raw.limitSwaps.limit_swaps, ...page2.limit_swaps],
          pagination: page2.pagination || raw.limitSwaps.pagination
        };
      }
    } catch {
      // Page 1 is already populated; ignore optional page 2 failure.
    }
  }

  // Attach realized THORChain liquidity fees (from successful finalized sub-swaps only)
  // via a single primary-key lookup on financials_swap_candidates.
  const feeLookupTxIds = new Set();
  for (const swap of Array.isArray(raw.streamingSwaps) ? raw.streamingSwaps : []) {
    const id = String(swap?.tx_id || '').trim().toUpperCase();
    if (id) feeLookupTxIds.add(id);
  }
  const limitList = Array.isArray(raw.limitSwaps?.limit_swaps) ? raw.limitSwaps.limit_swaps : [];
  for (const entry of limitList) {
    const id = String(entry?.swap?.tx?.id || entry?.tx_id || '').trim().toUpperCase();
    if (id) feeLookupTxIds.add(id);
  }
  try {
    raw.swapFeeRuneE8ByTx = feeLookupTxIds.size > 0
      ? await loadSwapFees(options.client, [...feeLookupTxIds])
      : {};
  } catch {
    raw.swapFeeRuneE8ByTx = {};
  }

  const height = Math.max(
    Number(options.height) || 0,
    Number(latestHead?.height) || 0,
    extractThorHeight(corePayload?.lastblock) || 0
  ) || null;

  const payload = {
    as_of: generatedAt,
    height,
    block_time: latestHead?.time || null,
    source: 'boonetools-status-in-flight',
    partial: warnings.length > 0,
    warnings,
    raw
  };

  return {
    payload,
    generatedAt,
    sourceUpdatedAt: generatedAt,
    metadata: {
      height,
      partial: payload.partial,
      warnings: payload.warnings,
      source: payload.source
    },
    stats: {
      height,
      streaming_swaps: Array.isArray(raw.streamingSwaps) ? raw.streamingSwaps.length : 0,
      limit_swaps: Array.isArray(raw.limitSwaps?.limit_swaps) ? raw.limitSwaps.limit_swaps.length : 0,
      outbounds: Array.isArray(raw.outboundQueue) ? raw.outboundQueue.length : 0,
      scheduled: Array.isArray(raw.scheduledOutbounds) ? raw.scheduledOutbounds.length : 0,
      trade_units: Array.isArray(raw.tradeUnits) ? raw.tradeUnits.length : 0,
      partial: payload.partial
    }
  };
}

export async function runStatusInFlightRefresh(options = {}) {
  const lockRunner = options.lockRunner || withAdvisoryLock;
  const publish = options.publish || buildAndPublishReadModel;

  const result = await lockRunner(STATUS_IN_FLIGHT_LOCK_KEY, (client) => publish({
    modelKey: STATUS_IN_FLIGHT_MODEL_KEY,
    schemaVersion: STATUS_IN_FLIGHT_SCHEMA_VERSION,
    ttlMs: positiveInt(options.ttlMs, STATUS_IN_FLIGHT_TTL_MS),
    client,
    now: options.now,
    build: () => buildStatusInFlightSnapshot({ ...options, client })
  }));

  if (
    result?.ok === true
    && !result?.skipped
    && result?.model
    && !result.model.stale
  ) {
    const height = Number(result.model.payload?.height) || Number(options.height) || null;
    const committedAt = result.model.publishedAt || result.model.generatedAt || new Date().toISOString();
    const revision = buildStatusInFlightRevision(result.model, height);
    const notifyReady = options.notifyModelReady || notifyModelReady;
    const notifyClient = await resolveNotifyClient(options);
    if (
      typeof options.notifyModelReady === 'function'
      || (notifyClient && typeof notifyClient.query === 'function')
    ) {
      await Promise.resolve(notifyReady(notifyClient, {
        model: STATUS_IN_FLIGHT_MODEL_KEY,
        revision,
        height,
        committedAt,
        meta: {
          partial: Boolean(result.model.payload?.partial)
        }
      })).catch(() => {});
    }
    return {
      ok: true,
      committed: true,
      revision,
      height,
      model: {
        key: result.model.key,
        schemaVersion: result.model.schemaVersion,
        revision,
        generatedAt: result.model.generatedAt,
        publishedAt: result.model.publishedAt,
        stale: result.model.stale
      }
    };
  }

  return {
    ok: Boolean(result?.ok),
    committed: false,
    skipped: Boolean(result?.skipped),
    reason: result?.reason || null
  };
}

/**
 * Viewer-gated per-block refresh coordinator for `status-in-flight:v1`.
 *
 * - `handleWake` (from `boonetools_work_wake` kind `status_in_flight_watch`)
 *   extends the active-viewer window and immediately warms cold/stale state.
 * - `handleHead` (from `boonetools_chain_head`) triggers one coalesced refresh
 *   per finalized block ONLY while at least one viewer is active, guaranteeing
 *   zero idle upstream load and at most one upstream fetch per block across all
 *   concurrent browsers.
 */
export function createStatusInFlightWakeHandler(options = {}) {
  const refreshFn = options.refreshStatusInFlight || runStatusInFlightRefresh;
  const now = options.now || Date.now;
  const setTimeoutFn = options.setTimeoutFn || setTimeout;
  const clearTimeoutFn = options.clearTimeoutFn || clearTimeout;
  const log = options.log || ((message) => console.log(`[status-in-flight] ${message}`));

  const enabled = options.enabled !== false;
  const viewerWindowMs = positiveInt(options.viewerWindowMs, STATUS_IN_FLIGHT_VIEWER_WINDOW_MS);
  const minSpacingMs = positiveInt(options.minSpacingMs, STATUS_IN_FLIGHT_MIN_SPACING_MS);
  const coldRefreshMaxAgeMs = positiveInt(options.coldRefreshMaxAgeMs, STATUS_IN_FLIGHT_COLD_REFRESH_MAX_AGE_MS);

  let activeUntilMs = 0;
  let lastRefreshAtMs = 0;
  let lastRefreshedHeight = 0;
  let pendingHeight = 0;
  let pendingForce = false;
  let timer = null;
  let inFlightPromise = null;
  let stopped = false;

  const stats = {
    wakesReceived: 0,
    headsReceived: 0,
    headsSkippedIdle: 0,
    refreshesStarted: 0,
    refreshesCommitted: 0,
    errors: 0,
    lastError: null
  };

  function clearTimer() {
    if (timer != null) {
      clearTimeoutFn(timer);
      timer = null;
    }
  }

  function hasPendingWork() {
    return pendingForce || pendingHeight > lastRefreshedHeight;
  }

  function scheduleFlush() {
    if (stopped || !enabled || inFlightPromise || timer != null || !hasPendingWork()) {
      return;
    }
    const elapsed = lastRefreshAtMs > 0 ? Math.max(0, now() - lastRefreshAtMs) : minSpacingMs;
    const delay = pendingForce && lastRefreshAtMs === 0
      ? 0
      : Math.max(0, minSpacingMs - elapsed);
    timer = setTimeoutFn(() => {
      timer = null;
      flushNow().catch(() => {});
    }, delay);
    timer?.unref?.();
  }

  async function flushNow() {
    if (stopped || !enabled) return null;
    if (inFlightPromise) return inFlightPromise;
    if (!hasPendingWork()) return null;

    clearTimer();
    const targetHeight = pendingHeight;
    pendingHeight = 0;
    pendingForce = false;
    stats.refreshesStarted += 1;

    const runPromise = (async () => {
      try {
        const result = await refreshFn({ height: targetHeight || undefined });
        lastRefreshAtMs = now();
        const committedHeight = Math.max(targetHeight, Number(result?.height) || 0);
        if (result?.committed) {
          stats.refreshesCommitted += 1;
          if (committedHeight > lastRefreshedHeight) {
            lastRefreshedHeight = committedHeight;
          }
        }
        return result;
      } catch (error) {
        stats.errors += 1;
        stats.lastError = error?.message || String(error);
        lastRefreshAtMs = now();
        log(`Per-block refresh failed: ${stats.lastError}`);
        return null;
      }
    })().finally(() => {
      inFlightPromise = null;
      if (!stopped && hasPendingWork()) {
        scheduleFlush();
      }
    });

    inFlightPromise = runPromise;
    return runPromise;
  }

  function handleWake(wake = {}) {
    if (stopped || !enabled) return false;
    stats.wakesReceived += 1;
    const currentMs = now();
    activeUntilMs = Math.max(activeUntilMs, currentMs + viewerWindowMs);
    const wakeHeight = Number(wake?.height) || 0;
    if (wakeHeight > lastRefreshedHeight) {
      pendingHeight = Math.max(pendingHeight, wakeHeight);
    }
    const needsWarm = Boolean(wake?.forceWarm)
      || lastRefreshAtMs === 0
      || (currentMs - lastRefreshAtMs) >= coldRefreshMaxAgeMs;
    if (needsWarm) {
      pendingForce = true;
      scheduleFlush();
    }
    return true;
  }

  function handleHead(head = {}) {
    if (stopped || !enabled) return false;
    stats.headsReceived += 1;
    const height = Number(head?.height) || 0;
    if (height <= 0 || height <= lastRefreshedHeight) return false;
    if (now() > activeUntilMs) {
      stats.headsSkippedIdle += 1;
      return false;
    }
    pendingHeight = Math.max(pendingHeight, height);
    scheduleFlush();
    return true;
  }

  async function stop() {
    stopped = true;
    clearTimer();
    pendingHeight = 0;
    pendingForce = false;
    if (inFlightPromise) {
      await inFlightPromise.catch(() => {});
    }
  }

  function getState() {
    return {
      enabled,
      stopped,
      active: !stopped && enabled && now() <= activeUntilMs,
      activeUntilMs,
      lastRefreshAtMs,
      lastRefreshedHeight,
      pendingHeight,
      pendingForce,
      inFlight: Boolean(inFlightPromise),
      stats: { ...stats }
    };
  }

  return {
    handleWake,
    handleHead,
    flushNow,
    stop,
    getState
  };
}
