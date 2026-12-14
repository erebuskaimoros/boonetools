import { withAdvisoryLock, withAdvisoryLockRetry } from '../db/lock.js';
import { config } from '../lib/config.js';
import { requestFromProviders } from '../lib/provider-client.js';
import { notifyModelReady } from '../shared/live-events.js';
import {
  isProviderRateLimitError,
  providerLifecycleHooks
} from '../shared/provider-cooldown.js';
import { buildAndPublishReadModel, getReadModel } from '../shared/read-models.js';
import { fetchThorchain } from '../shared/thornode.js';
import {
  coreSnapshotValue,
  getThorNodeCoreSnapshot,
  isThorNodeCoreSnapshotStale
} from '../shared/thornode-core-snapshot.js';
import { isTransientPoolDislocationBackfillError } from '../shared/pool-dislocation-backfill.js';
import {
  POOL_DISLOCATION_MODEL_KEY,
  POOL_DISLOCATION_RETENTION_DAYS,
  POOL_DISLOCATION_SCHEMA_VERSION,
  POOL_DISLOCATION_TTL_MS,
  POOL_REFERENCE_MAPPINGS,
  applyPoolDislocationLiveSpot,
  binanceSymbolsForPools,
  buildObservationRows,
  buildPoolDislocationLiveSpot,
  buildPoolDislocationRevision,
  buildPoolDislocationSummary,
  floorToFiveMinuteBucket,
  normalizeBinanceBookTickers,
  normalizeChainTradingStatus,
  normalizeOraclePrices
} from '../shared/pool-dislocation.js';
import {
  loadPoolDislocationWindow as loadStoredPoolDislocationWindow,
  persistPoolDislocationRows
} from '../shared/pool-dislocation-store.js';

const LOCK_KEY = 'boonetools:pool-dislocation';
const BINANCE_TIMEOUT_MS = 6_000;
const CLOCK_SKEW_TOLERANCE_MS = 30_000;
// Reuse thornode-core pools/oracle directly when individually fetched within
// 25s so alignment against live Binance bookTickers stays inside the 30s skew cap.
const CORE_FRESH_REUSE_MAX_AGE_MS = 25_000;

function isRateLimitOrCooldownError(error) {
  return Boolean(
    error
    && (
      error?.name === 'ProviderCooldownError'
      || Number(error?.status) === 429
      || isProviderRateLimitError(error)
    )
  );
}

function errorMessage(error) {
  return error?.message || String(error || 'unknown provider error');
}

function sourceResult(result) {
  return result.status === 'fulfilled'
    ? { status: 'fresh', observed_at: result.observedAt, error: null }
    : { status: 'error', observed_at: null, error: errorMessage(result.reason) };
}

async function timedResult(operation, now) {
  try {
    const value = await operation();
    return { status: 'fulfilled', value, observedAt: now().toISOString() };
  } catch (reason) {
    return { status: 'rejected', reason, observedAt: now().toISOString() };
  }
}

async function retriedTimedResult(operation, options, now) {
  return timedResult(() => retryPoolDislocationSnapshotOperation(operation, {
    attempts: options.snapshotRetryAttempts,
    baseDelayMs: options.snapshotRetryBaseDelayMs,
    sleep: options.snapshotRetrySleep,
    onRetry: options.onSnapshotRetry
  }), now);
}

function sleep(delayMs) {
  return delayMs > 0 ? new Promise((resolve) => setTimeout(resolve, delayMs)) : Promise.resolve();
}

export async function retryPoolDislocationSnapshotOperation(operation, options = {}) {
  const attempts = Math.max(1, Math.trunc(Number(
    options.attempts ?? config.poolDislocationSnapshotRetryAttempts
  )) || 1);
  const baseDelayMs = Math.max(0, Math.trunc(Number(
    options.baseDelayMs ?? config.poolDislocationSnapshotRetryBaseDelayMs
  )) || 0);
  const sleepFor = options.sleep || sleep;

  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    try {
      return await operation({
        attempt,
        bypassSharedCooldown: attempt > 1
      });
    } catch (error) {
      // Never bypass the shared circuit breaker or retry in-process on 429 / cooldowns:
      // punching through an open 429 breaker re-triggers rate limits and extends lockouts.
      if (attempt >= attempts || isRateLimitOrCooldownError(error) || !isTransientPoolDislocationBackfillError(error)) {
        throw error;
      }
      const delayMs = baseDelayMs * (2 ** (attempt - 1));
      await options.onRetry?.({
        attempt,
        nextAttempt: attempt + 1,
        attempts,
        delayMs,
        error
      });
      await sleepFor(delayMs);
    }
  }
  throw new Error('Pool-dislocation snapshot retry loop exhausted unexpectedly');
}

export function resolvePoolDislocationCorePoolFallback(snapshot, options = {}) {
  const payload = snapshot?.payload && typeof snapshot.payload === 'object'
    ? snapshot.payload
    : snapshot;
  const pools = coreSnapshotValue(payload, 'pools');
  const observedAt = payload?.field_meta?.pools?.fetched_at;
  const observedMs = Date.parse(String(observedAt || ''));
  const requestedMs = Date.parse(String(options.observedAt || ''));
  const maxAgeMs = Math.max(0, Number(
    options.maxAgeMs ?? config.poolDislocationCoreFallbackMaxAgeMs
  ) || 0);
  const ageMs = requestedMs - observedMs;
  if (!Array.isArray(pools)
    || pools.length === 0
    || !Number.isFinite(observedMs)
    || !Number.isFinite(requestedMs)
    || ageMs < -CLOCK_SKEW_TOLERANCE_MS
    || ageMs > maxAgeMs) {
    return null;
  }
  return { pools, observedAt: new Date(observedMs).toISOString(), ageMs: Math.max(0, ageMs) };
}

export function resolvePoolDislocationCoreOracleFallback(snapshot, options = {}) {
  const payload = snapshot?.payload && typeof snapshot.payload === 'object'
    ? snapshot.payload
    : snapshot;
  const oracle = coreSnapshotValue(payload, 'oracle_prices');
  const observedAt = payload?.field_meta?.oracle_prices?.fetched_at;
  const observedMs = Date.parse(String(observedAt || ''));
  const requestedMs = Date.parse(String(options.observedAt || ''));
  const maxAgeMs = Math.max(0, Number(
    options.maxAgeMs ?? config.poolDislocationCoreFallbackMaxAgeMs
  ) || 0);
  const ageMs = requestedMs - observedMs;
  if (!Array.isArray(oracle?.prices)
    || oracle.prices.length === 0
    || !Number.isFinite(observedMs)
    || !Number.isFinite(requestedMs)
    || ageMs < -CLOCK_SKEW_TOLERANCE_MS
    || ageMs > maxAgeMs) {
    return null;
  }
  return { oracle, observedAt: new Date(observedMs).toISOString(), ageMs: Math.max(0, ageMs) };
}

function resolveFreshCoreField(snapshot, key, { observedAt, maxAgeMs = CORE_FRESH_REUSE_MAX_AGE_MS } = {}) {
  const payload = snapshot?.payload && typeof snapshot.payload === 'object'
    ? snapshot.payload
    : snapshot;
  const meta = payload?.field_meta?.[key];
  if (meta?.status && meta.status !== 'fresh') return null;
  const fetchedMs = Date.parse(String(meta?.fetched_at || ''));
  const requestedMs = Date.parse(String(observedAt || ''));
  const ageMs = requestedMs - fetchedMs;
  if (!Number.isFinite(fetchedMs) || !Number.isFinite(requestedMs)
    || ageMs < -CLOCK_SKEW_TOLERANCE_MS || ageMs > maxAgeMs) {
    return null;
  }
  const value = coreSnapshotValue(payload, key);
  if (key === 'pools' && (!Array.isArray(value) || value.length === 0)) return null;
  if (key === 'oracle_prices' && (!Array.isArray(value?.prices) || value.prices.length === 0)) return null;
  return { value, observedAt: new Date(fetchedMs).toISOString(), ageMs: Math.max(0, ageMs) };
}

async function loadCoreSnapshotSafe(options) {
  if (options.coreSnapshot) return options.coreSnapshot;
  if (!options.getThorNodeCoreSnapshot && !options.client?.query) return null;
  try {
    return await (options.getThorNodeCoreSnapshot || getThorNodeCoreSnapshot)({
      client: options.client,
      allowStale: true,
      cache: false
    });
  } catch {
    return null;
  }
}

async function collectRequiredPoolResult(options, startedAt, prefetchedCore = null) {
  const maxFreshAgeMs = Math.max(0, Number(options.coreFreshReuseMaxAgeMs ?? CORE_FRESH_REUSE_MAX_AGE_MS));
  if (!options.fetchPools && prefetchedCore) {
    const freshCorePools = resolveFreshCoreField(prefetchedCore, 'pools', {
      observedAt: startedAt,
      maxAgeMs: maxFreshAgeMs
    });
    if (freshCorePools) {
      return {
        status: 'fulfilled',
        value: freshCorePools.value,
        observedAt: freshCorePools.observedAt,
        poolPriceMethod: 'thornode-asset-tor',
        fallback: false,
        reusedCore: true
      };
    }
  }
  const fetchPools = options.fetchPools || ((context = {}) => fetchThorchain('/thorchain/pools', {
    bases: config.poolDislocationThornodeUrls,
    sharedCooldown: !context.bypassSharedCooldown,
    validateResponse: (payload) => Array.isArray(payload) ? null : 'Invalid THORNode pools response'
  }));
  try {
    const value = await retryPoolDislocationSnapshotOperation(fetchPools, {
      attempts: options.snapshotRetryAttempts,
      baseDelayMs: options.snapshotRetryBaseDelayMs,
      sleep: options.snapshotRetrySleep,
      onRetry: options.onSnapshotRetry
    });
    return {
      status: 'fulfilled',
      value,
      observedAt: (options.now || (() => new Date()))().toISOString(),
      poolPriceMethod: 'thornode-asset-tor',
      fallback: false
    };
  } catch (reason) {
    try {
      const snapshot = prefetchedCore || await (options.getThorNodeCoreSnapshot || getThorNodeCoreSnapshot)({
        client: options.client,
        allowStale: true,
        cache: false
      });
      const fallback = resolvePoolDislocationCorePoolFallback(snapshot, {
        observedAt: startedAt,
        maxAgeMs: options.coreFallbackMaxAgeMs
      });
      if (fallback) {
        return {
          status: 'fulfilled',
          value: fallback.pools,
          observedAt: fallback.observedAt,
          poolPriceMethod: 'thornode-core-snapshot',
          fallback: true,
          fallbackAgeMs: fallback.ageMs,
          reason
        };
      }
    } catch {
      // Preserve the authoritative live-provider error below.
    }
    return { status: 'rejected', reason, observedAt: startedAt };
  }
}

async function collectOracleResult(options, startedAt, prefetchedCore = null) {
  const maxFreshAgeMs = Math.max(0, Number(options.coreFreshReuseMaxAgeMs ?? CORE_FRESH_REUSE_MAX_AGE_MS));
  if (!options.fetchOracle && prefetchedCore) {
    const freshCoreOracle = resolveFreshCoreField(prefetchedCore, 'oracle_prices', {
      observedAt: startedAt,
      maxAgeMs: maxFreshAgeMs
    });
    if (freshCoreOracle) {
      return {
        status: 'fulfilled',
        value: freshCoreOracle.value,
        observedAt: freshCoreOracle.observedAt,
        fallback: false,
        reusedCore: true
      };
    }
  }
  const fetchOracle = options.fetchOracle || ((context = {}) => fetchThorchain('/thorchain/oracle/prices', {
    bases: config.poolDislocationThornodeUrls,
    sharedCooldown: !context.bypassSharedCooldown,
    validateResponse: (payload) => Array.isArray(payload?.prices) ? null : 'Invalid THORChain oracle response'
  }));
  const result = await retriedTimedResult(fetchOracle, options, options.now || (() => new Date()));
  if (result.status === 'fulfilled') return result;

  if (options.allowOracleCoreFallback !== false) {
    try {
      const snapshot = prefetchedCore || await loadCoreSnapshotSafe(options);
      const fallback = resolvePoolDislocationCoreOracleFallback(snapshot, {
        observedAt: startedAt,
        maxAgeMs: options.coreFallbackMaxAgeMs
      });
      if (fallback) {
        return {
          status: 'fulfilled',
          value: fallback.oracle,
          observedAt: fallback.observedAt,
          fallback: true,
          fallbackAgeMs: fallback.ageMs,
          reason: result.reason
        };
      }
    } catch {
      // Preserve live error below.
    }
  }
  return result;
}

function allConfiguredBinanceSymbols() {
  return [...new Set(Object.values(POOL_REFERENCE_MAPPINGS).map((mapping) => mapping.binance).filter(Boolean))]
    .sort();
}

export async function fetchBinanceBookTickers(symbols = allConfiguredBinanceSymbols(), options = {}) {
  const normalized = [...new Set(symbols.map((symbol) => String(symbol || '').toUpperCase()).filter(Boolean))];
  if (normalized.length === 0) return [];
  const path = `/api/v3/ticker/bookTicker?symbols=${encodeURIComponent(JSON.stringify(normalized))}`;
  return requestFromProviders({
    bases: options.bases || config.binanceApiBaseUrls,
    path,
    timeoutMs: options.timeoutMs || BINANCE_TIMEOUT_MS,
    fetchImpl: options.fetchImpl,
    headers: { Accept: 'application/json' },
    ...providerLifecycleHooks({ client: options.cooldownClient, enabled: options.sharedCooldown }),
    validateResponse: (payload) => Array.isArray(payload) ? null : 'Invalid Binance bookTicker response',
    errorMessage: ({ status }) => `Binance bookTicker request failed (${status})`
  });
}

export async function loadPoolTradingStatus(options = {}) {
  const coreModel = await (options.getThorNodeCoreSnapshot || getThorNodeCoreSnapshot)({
    client: options.client,
    allowStale: true,
    cache: false
  });
  if (!coreModel || isThorNodeCoreSnapshotStale(coreModel, ['inbound_addresses'])) {
    throw new Error('Durable THORNode inbound-address state is unavailable or stale');
  }
  const inboundAddresses = coreSnapshotValue(coreModel, 'inbound_addresses');
  if (!Array.isArray(inboundAddresses)) {
    throw new Error('Durable THORNode inbound-address state is invalid');
  }
  return inboundAddresses;
}

export async function collectPoolDislocationSnapshot(options = {}) {
  const now = options.now || (() => new Date());
  const startedAt = now();
  const shouldPrefetchCore = !options.fetchPools || !options.fetchOracle || !options.fetchInboundAddresses;
  const prefetchedCore = shouldPrefetchCore ? await loadCoreSnapshotSafe(options) : null;
  const fetchInboundAddresses = options.fetchInboundAddresses
    || (() => loadPoolTradingStatus({
      ...options,
      getThorNodeCoreSnapshot: prefetchedCore
        ? async () => prefetchedCore
        : options.getThorNodeCoreSnapshot
    }));
  const fetchBinance = options.fetchBinance || ((context = {}) => fetchBinanceBookTickers(
    allConfiguredBinanceSymbols(),
    { sharedCooldown: !context.bypassSharedCooldown }
  ));

  const [poolResult, oracleResult, binanceResult, inboundResult] = await Promise.all([
    collectRequiredPoolResult({ ...options, now }, startedAt, prefetchedCore),
    collectOracleResult({ ...options, now }, startedAt, prefetchedCore),
    retriedTimedResult(fetchBinance, options, now),
    timedResult(fetchInboundAddresses, now)
  ]);
  if (poolResult.status === 'rejected') {
    throw new Error(`THORChain pools unavailable: ${errorMessage(poolResult.reason)}`);
  }

  const pools = poolResult.value;
  const relevantBinanceSymbols = new Set(binanceSymbolsForPools(pools));
  const binanceTickers = binanceResult.status === 'fulfilled'
    ? new Map([...normalizeBinanceBookTickers(binanceResult.value)]
      .filter(([symbol]) => relevantBinanceSymbols.has(symbol)))
    : new Map();
  const oraclePrices = oracleResult.status === 'fulfilled'
    ? normalizeOraclePrices(oracleResult.value)
    : new Map();
  const sources = {
    pool: poolResult.fallback
      ? {
        status: 'cached',
        observed_at: poolResult.observedAt,
        provider: 'thornode-core-snapshot',
        age_ms: poolResult.fallbackAgeMs,
        error: errorMessage(poolResult.reason)
      }
      : sourceResult(poolResult),
    oracle: oracleResult.fallback
      ? {
        status: 'cached',
        observed_at: oracleResult.observedAt,
        provider: 'thornode-core-snapshot',
        age_ms: oracleResult.fallbackAgeMs,
        error: errorMessage(oracleResult.reason)
      }
      : sourceResult(oracleResult),
    binance: sourceResult(binanceResult),
    trading: {
      ...sourceResult(inboundResult),
      provider: 'thornode-core-snapshot'
    }
  };
  const sourceObservations = {
    pools_observed_at: poolResult.status === 'fulfilled' && !poolResult.fallback
      ? poolResult.observedAt
      : null,
    oracle_observed_at: oracleResult.status === 'fulfilled' && !oracleResult.fallback
      ? oracleResult.observedAt
      : null,
    binance_observed_at: binanceResult.status === 'fulfilled'
      ? binanceResult.observedAt
      : null
  };
  const liveSpot = buildPoolDislocationLiveSpot({
    pools,
    oraclePrices,
    binanceTickers,
    poolsObservedAt: sourceObservations.pools_observed_at,
    oracleObservedAt: sourceObservations.oracle_observed_at,
    binanceObservedAt: sourceObservations.binance_observed_at,
    sources,
    maxSkewMs: options.maxSourceSkewMs,
    maxSourceAgeMs: options.maxSourceAgeMs,
    poolPriceMethod: poolResult.poolPriceMethod
  });
  const warnings = Object.entries(sources)
    .filter(([, source]) => source.status !== 'fresh' && source.error)
    .map(([name, source]) => `${name}: ${source.error}`);
  const observedAt = floorToFiveMinuteBucket(startedAt);
  const rows = buildObservationRows({
    pools,
    oraclePrices,
    binanceTickers,
    observedAt,
    poolObservedAt: poolResult.observedAt,
    oracleObservedAt: sources.oracle.observed_at,
    binanceObservedAt: sources.binance.observed_at,
    poolPriceMethod: poolResult.poolPriceMethod
  });
  if (rows.length === 0) throw new Error('THORChain returned no Available pools');

  const chainTrading = inboundResult.status === 'fulfilled'
    ? normalizeChainTradingStatus(inboundResult.value)
    : normalizeChainTradingStatus();

  return { observedAt, rows, sources, sourceObservations, liveSpot, warnings, chainTrading };
}

export async function collectPoolDislocationLiveSpot(options = {}) {
  const now = options.now || (() => new Date());
  const providerMode = options.providerMode ?? 'fallback';
  const maxFreshAgeMs = Math.max(0, Number(options.coreFreshReuseMaxAgeMs ?? CORE_FRESH_REUSE_MAX_AGE_MS));
  const shouldPrefetchCore = !options.fetchPools || !options.fetchOracle;
  const prefetchedCore = shouldPrefetchCore ? await loadCoreSnapshotSafe(options) : null;
  const startedAt = prefetchedCore ? now() : null;
  const freshCorePools = !options.fetchPools && prefetchedCore
    ? resolveFreshCoreField(prefetchedCore, 'pools', { observedAt: startedAt, maxAgeMs: maxFreshAgeMs })
    : null;
  const freshCoreOracle = !options.fetchOracle && prefetchedCore
    ? resolveFreshCoreField(prefetchedCore, 'oracle_prices', { observedAt: startedAt, maxAgeMs: maxFreshAgeMs })
    : null;

  const fetchPools = options.fetchPools || ((context = {}) => fetchThorchain('/thorchain/pools', {
    bases: config.poolDislocationThornodeUrls,
    providerMode,
    sharedCooldown: !context.bypassSharedCooldown,
    validateResponse: (payload) => Array.isArray(payload) ? null : 'Invalid THORNode pools response'
  }));
  const fetchOracle = options.fetchOracle || ((context = {}) => fetchThorchain('/thorchain/oracle/prices', {
    bases: config.poolDislocationThornodeUrls,
    providerMode,
    sharedCooldown: !context.bypassSharedCooldown,
    validateResponse: (payload) => Array.isArray(payload?.prices) ? null : 'Invalid THORChain oracle response'
  }));
  const fetchBinance = options.fetchBinance || ((context = {}) => fetchBinanceBookTickers(
    allConfiguredBinanceSymbols(),
    { sharedCooldown: !context.bypassSharedCooldown }
  ));

  const [poolResult, oracleResult, binanceResult] = await Promise.all([
    freshCorePools
      ? Promise.resolve({ status: 'fulfilled', value: freshCorePools.value, observedAt: freshCorePools.observedAt })
      : retriedTimedResult(fetchPools, options, now),
    freshCoreOracle
      ? Promise.resolve({ status: 'fulfilled', value: freshCoreOracle.value, observedAt: freshCoreOracle.observedAt })
      : retriedTimedResult(fetchOracle, options, now),
    retriedTimedResult(fetchBinance, options, now)
  ]);

  const sources = {
    pool: sourceResult(poolResult),
    oracle: sourceResult(oracleResult),
    binance: sourceResult(binanceResult)
  };
  const sourceObservations = {
    pools_observed_at: poolResult.status === 'fulfilled' ? poolResult.observedAt : null,
    oracle_observed_at: oracleResult.status === 'fulfilled' ? oracleResult.observedAt : null,
    binance_observed_at: binanceResult.status === 'fulfilled' ? binanceResult.observedAt : null
  };
  const warnings = Object.entries(sources)
    .filter(([, source]) => source.status !== 'fresh' && source.error)
    .map(([name, source]) => `${name}: ${source.error}`);

  const pools = poolResult.status === 'fulfilled' && Array.isArray(poolResult.value)
    ? poolResult.value
    : [];
  const relevantBinanceSymbols = new Set(binanceSymbolsForPools(pools));
  const binanceTickers = binanceResult.status === 'fulfilled'
    ? new Map([...normalizeBinanceBookTickers(binanceResult.value)]
      .filter(([symbol]) => relevantBinanceSymbols.has(symbol)))
    : new Map();
  const oraclePrices = oracleResult.status === 'fulfilled'
    ? normalizeOraclePrices(oracleResult.value)
    : new Map();

  const liveSpot = buildPoolDislocationLiveSpot({
    pools,
    oraclePrices,
    binanceTickers,
    poolsObservedAt: sourceObservations.pools_observed_at,
    oracleObservedAt: sourceObservations.oracle_observed_at,
    binanceObservedAt: sourceObservations.binance_observed_at,
    sources,
    asOf: options.asOf ?? null,
    maxSkewMs: options.maxSourceSkewMs,
    maxSourceAgeMs: options.maxSourceAgeMs,
    poolPriceMethod: 'thornode-asset-tor'
  });

  return { liveSpot, sources, sourceObservations, warnings };
}

export async function persistPoolDislocationSnapshot(client, snapshot, options = {}) {
  return persistPoolDislocationRows(client, snapshot.rows, {
    pruneBefore: snapshot.observedAt,
    retentionDays: options.retentionDays || POOL_DISLOCATION_RETENTION_DAYS
  });
}

export async function loadPoolDislocationWindow(client, asOf) {
  return loadStoredPoolDislocationWindow(client, asOf);
}

async function emitPoolDislocationModelReady({
  result,
  revision,
  sampleOrigin,
  asOf,
  liveSpot = null,
  options = {},
  lockedClient = null
}) {
  if (!result?.ok || result?.skipped || !revision) return null;
  let dbClient = options.notifyClient || null;
  if (!dbClient) {
    if (options.lockRunner) {
      if (typeof lockedClient?.query === 'function' || typeof options.notify === 'function') {
        dbClient = lockedClient;
      } else {
        return null;
      }
    } else {
      const { pool } = await import('../db/pool.js');
      dbClient = pool;
    }
  }
  const notify = options.notify || notifyModelReady;
  return notify(dbClient, {
    model: POOL_DISLOCATION_MODEL_KEY,
    revision,
    committedAt: result.model?.publishedAt || result.model?.generatedAt,
    meta: {
      sampleOrigin,
      asOf,
      ...(liveSpot ? { liveSpotAsOf: liveSpot.as_of, maxSkewMs: liveSpot.max_skew_ms } : {})
    }
  });
}

function compactRunResult(result) {
  if (!result?.model) return result;
  return {
    ok: result.ok,
    runId: result.runId,
    model: {
      key: result.model.key,
      generatedAt: result.model.generatedAt,
      sourceUpdatedAt: result.model.sourceUpdatedAt,
      freshUntil: result.model.freshUntil,
      pools: result.model.payload?.coverage?.total_pools || 0,
      liveSpotAsOf: result.model.payload?.live_spot?.as_of || null,
      revision: result.model.payload?.model_revision || null
    }
  };
}

export async function runPoolDislocationLiveSpot(options = {}) {
  const lockRunner = options.lockRunner || withAdvisoryLock;
  const publish = options.publish || buildAndPublishReadModel;
  const loadModel = options.getReadModel || getReadModel;
  let lockedClient = null;
  let publishedMeta = null;

  const result = await lockRunner(LOCK_KEY, async (client) => {
    lockedClient = client;
    const existing = await loadModel(POOL_DISLOCATION_MODEL_KEY, {
      client,
      cache: false,
      allowStale: true
    });
    if (!existing?.payload || !Array.isArray(existing.payload.pools)) {
      return { ok: true, skipped: true, reason: 'missing_grid_summary' };
    }

    const collected = await (options.collectLiveSpot || collectPoolDislocationLiveSpot)({
      ...options,
      client
    });
    if (!collected?.liveSpot) {
      return {
        ok: true,
        skipped: true,
        reason: 'live_spot_unavailable_or_unaligned',
        sources: collected?.sources || {},
        warnings: collected?.warnings || []
      };
    }

    const revision = buildPoolDislocationRevision({
      asOf: existing.payload.as_of,
      liveSpot: collected.liveSpot,
      sampleOrigin: 'live_spot'
    });
    publishedMeta = {
      revision,
      asOf: collected.liveSpot.as_of,
      liveSpot: collected.liveSpot
    };

    return publish({
      modelKey: POOL_DISLOCATION_MODEL_KEY,
      schemaVersion: POOL_DISLOCATION_SCHEMA_VERSION,
      ttlMs: options.ttlMs || POOL_DISLOCATION_TTL_MS,
      client,
      now: options.now,
      build: async () => {
        const payload = applyPoolDislocationLiveSpot(existing.payload, collected.liveSpot, {
          sampleOrigin: 'live_spot',
          modelRevision: revision
        });
        return {
          payload,
          generatedAt: existing.generatedAt || existing.payload.as_of,
          sourceUpdatedAt: existing.sourceUpdatedAt || existing.payload.as_of,
          metadata: {
            ...(existing.metadata || {}),
            live_spot_as_of: collected.liveSpot.as_of,
            live_spot_max_skew_ms: collected.liveSpot.max_skew_ms,
            live_spot_sources: collected.sources
          },
          stats: {
            sample_origin: 'live_spot',
            pools: payload.coverage.total_pools,
            fully_observed: payload.coverage.fully_observed,
            live_spot_pools: collected.liveSpot.pools.length,
            live_spot_max_skew_ms: collected.liveSpot.max_skew_ms
          }
        };
      }
    });
  });

  // Strictly post-commit and after advisory lock release.
  await emitPoolDislocationModelReady({
    result,
    revision: publishedMeta?.revision,
    sampleOrigin: 'live_spot',
    asOf: publishedMeta?.asOf,
    liveSpot: publishedMeta?.liveSpot || null,
    options,
    lockedClient
  });

  return compactRunResult(result);
}

export async function runPoolDislocationScheduler(options = {}) {
  if (options.mode === 'live_spot') {
    return runPoolDislocationLiveSpot(options);
  }
  const publish = options.publish || buildAndPublishReadModel;
  let lockedClient = null;
  let publishedMeta = null;

  const result = await withAdvisoryLockRetry(
    LOCK_KEY,
    (client) => {
      lockedClient = client;
      publishedMeta = null;
      return publish({
      modelKey: POOL_DISLOCATION_MODEL_KEY,
      schemaVersion: POOL_DISLOCATION_SCHEMA_VERSION,
      ttlMs: options.ttlMs || POOL_DISLOCATION_TTL_MS,
      client,
      now: options.now,
      build: async () => {
        const snapshot = await (options.collect || collectPoolDislocationSnapshot)({ ...options, client });
        await (options.persist || persistPoolDislocationSnapshot)(client, snapshot, options);
        const rows = await (options.loadWindow || loadPoolDislocationWindow)(client, snapshot.observedAt);
        const liveSpot = snapshot.liveSpot ?? null;
        const revision = buildPoolDislocationRevision({
          asOf: snapshot.observedAt,
          liveSpot,
          sampleOrigin: 'grid_5m'
        });
        const payload = buildPoolDislocationSummary(rows, {
          asOf: snapshot.observedAt,
          sources: snapshot.sources,
          warnings: snapshot.warnings,
          chainTrading: snapshot.chainTrading,
          currentAssets: snapshot.rows.map((row) => row.asset),
          liveSpot,
          sampleOrigin: 'grid_5m',
          modelRevision: revision
        });
        publishedMeta = {
          revision,
          asOf: payload.as_of,
          liveSpot: payload.live_spot
        };
        return {
          payload,
          generatedAt: snapshot.observedAt,
          sourceUpdatedAt: snapshot.observedAt,
          metadata: {
            sources: snapshot.sources,
            warnings: snapshot.warnings,
            live_spot_as_of: payload.live_spot?.as_of || null,
            live_spot_max_skew_ms: payload.live_spot?.max_skew_ms ?? null
          },
          stats: {
            observations_written: snapshot.rows.length,
            history_rows: rows.length,
            pools: payload.coverage.total_pools,
            fully_observed: payload.coverage.fully_observed,
            live_spot_pools: payload.live_spot?.pools?.length || 0,
            warnings: snapshot.warnings.length
          }
        };
      }
    });
    },
    {
      lockRunner: options.lockRunner,
      maxWaitMs: options.lockWaitMs ?? 15_000,
      retryIntervalMs: options.lockRetryIntervalMs ?? 250,
      sleep: options.sleep,
      now: options.lockNow
    }
  );

  // Strictly post-commit and after advisory lock release.
  await emitPoolDislocationModelReady({
    result,
    revision: publishedMeta?.revision,
    sampleOrigin: 'grid_5m',
    asOf: publishedMeta?.asOf,
    liveSpot: publishedMeta?.liveSpot || null,
    options,
    lockedClient
  });

  return compactRunResult(result);
}
