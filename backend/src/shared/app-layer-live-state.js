import { createHash } from 'node:crypto';
import { withAdvisoryLock } from '../db/lock.js';
import { query } from '../db/pool.js';
import { config } from '../lib/config.js';
import { toIsoString } from '../lib/utils.js';
import { ANALYTICS_READ_MODEL_KEYS } from './analytics-read-model-keys.js';
import { refreshAppLayerBaseLayerEarningsReadModel } from './analytics-read-models.js';
import { notifyModelReady, notifyWorkWake } from './live-events.js';
import { getReadModel, publishReadModel } from './read-models.js';
import { refreshRujiraBaseLayerEarnings } from './rujira-base-layer-earnings.js';
import { extractThorHeight, fetchThorchain } from './thornode.js';
import {
  getThorNodeCoreSnapshot,
  isThorNodeCoreSnapshotStale
} from './thornode-core-snapshot.js';

// The v2 snapshot adds per-collector balances and conversion actions. Keep it
// separate from v1 so a cached pre-v2 response cannot be rendered as live
// inventory data.
const CACHE_KEY = 'app-layer-live-state:v2';
const LOCK_KEY = 'boonetools:app-layer-live-state';
const WAKE_DEBOUNCE_MS = 3_000;
const WAKE_MIN_COOLDOWN_MS = 30_000;
const WAKE_MAX_CONSECUTIVE_FAILURES = 3;
const BASE_LAYER_COLLECTOR =
  'thor1txum04wp8ykqudphxy9prtwsd9jpcm2kwdaxctxeeyr6g0r0we9qpfdktr';

const collectors = Object.freeze([
  {
    key: 'trade',
    address: 'thor1gm8q2gr25nzzsxzdp2mpja4hyvyhjlr4s6krcsgv2y953uu0js3qhwpus7'
  },
  {
    key: 'core',
    address: 'thor1jduxxzpyyvrgzx7zcnl7e5cdj34tnq5jxy00a4wp86szye25dndq575c0y'
  },
  {
    key: 'swap',
    address: 'thor1mcy9jtp4kzl8q2lvdgfgsl8jvqrf504uphkf0pz2p9wud8tsntesjvccew'
  },
  {
    key: 'index',
    address: 'thor132u9qpm9gfdqtgwxwl8ty409s6zmewfrum2k6wvtvtyphdn5urzsej764l'
  },
  {
    key: 'base',
    address: BASE_LAYER_COLLECTOR
  }
]);

const COLLECTOR_KEY_BY_ADDRESS = new Map(
  collectors.map((collector) => [collector.address.toLowerCase(), collector.key])
);
const CONTRACT_EVENT_TYPE_RE = /^(sudo|migrate|instantiate|execute|wasm(?:-|$)|update_contract_)/i;
const CONTRACT_ADDR_KEYS = new Set(['_contract_address', 'contract_address', 'contract']);
const BANK_EVENT_TYPES = new Set(['transfer', 'coin_received', 'coin_spent']);
const BANK_ADDR_KEYS = new Set(['sender', 'recipient', 'receiver', 'spender']);
const PLAINTEXT_EVENT_KEYS = new Set([
  '_contract_address',
  'contract_address',
  'contract',
  'sender',
  'recipient',
  'receiver',
  'spender',
  'amount',
  'action',
  'module',
  'mode'
]);

const balanceDirtyTracker = {
  gen: 0,
  dirtyCollectors: new Set(),
  lastHeight: 0
};

export function getCollectorBalanceDirtyState() {
  return {
    balanceDirtyGen: balanceDirtyTracker.gen,
    dirtyCollectors: [...balanceDirtyTracker.dirtyCollectors],
    lastHeight: balanceDirtyTracker.lastHeight
  };
}

export function resetCollectorBalanceDirtyStateForTest() {
  balanceDirtyTracker.gen = 0;
  balanceDirtyTracker.dirtyCollectors.clear();
  balanceDirtyTracker.lastHeight = 0;
}

function configQuery() {
  return Buffer.from(JSON.stringify({ config: {} })).toString('base64');
}

async function smartConfig(address, fetchThor = fetchThorchain) {
  const payload = await fetchThor(
    `/cosmwasm/wasm/v1/contract/${address}/smart/${configQuery()}`
  );
  return payload.data || {};
}

async function smartActions(address, fetchThor = fetchThorchain) {
  const query = Buffer.from(JSON.stringify({ actions: {} })).toString('base64');
  const payload = await fetchThor(
    `/cosmwasm/wasm/v1/contract/${address}/smart/${query}`
  );
  return Array.isArray(payload.data?.actions) ? payload.data.actions : [];
}

async function contractBalances(address, fetchThor = fetchThorchain) {
  const payload = await fetchThor(`/cosmos/bank/v1beta1/balances/${address}`);
  return Array.isArray(payload?.balances) ? payload.balances : [];
}

async function contractHistory(address, fetchThor = fetchThorchain) {
  const payload = await fetchThor(`/cosmwasm/wasm/v1/contract/${address}/history`);
  return Array.isArray(payload.entries) ? payload.entries : [];
}

function buildObject(results) {
  return Object.fromEntries(
    results
      .filter((result) => result.ok)
      .map((result) => [result.key, result.value])
  );
}

async function mapWithConcurrency(items, concurrency, worker) {
  const results = new Array(items.length);
  let cursor = 0;
  async function run() {
    while (cursor < items.length) {
      const index = cursor++;
      results[index] = await worker(items[index], index);
    }
  }
  await Promise.all(Array.from(
    { length: Math.min(Math.max(1, Math.trunc(concurrency) || 1), items.length) },
    run
  ));
  return results;
}

function timestampMs(value) {
  const parsed = Date.parse(String(value || ''));
  return Number.isFinite(parsed) ? parsed : 0;
}

function collectorCoverageHealthy(state, nowMs) {
  const blockTime = timestampMs(state?.last_block_time);
  return Number(state?.contiguous_blocks) >= 2 && Number(state?.last_height) > 0
    && blockTime > 0 && blockTime <= nowMs && nowMs - blockTime <= 45000;
}

function contractEventVersion(state, key) {
  return `${Number(state?.generation) || 0}:${Number(state?.dirty_heights?.[key]) || 0}`;
}

function previousEventVersion(previous, type, key) {
  return previous?.route_event_versions?.[type]?.[key]
    || (previous?.collector_invalidation
      ? `${Number(previous.collector_invalidation.generation) || 0}:${Number(previous.route_invalidation?.[key]?.[type]) || 0}` : '');
}

function routeDue(previous, type, collectorKey, nowMs, invalidation) {
  if (type === 'balance') return true;
  const healthy = collectorCoverageHealthy(invalidation, nowMs);
  if (type === 'actions' && !healthy) return true;
  if (['actions', 'history'].includes(type) && healthy
    && previousEventVersion(previous, type, collectorKey) !== contractEventVersion(invalidation, collectorKey)) return true;
  const ttlMs = type === 'history' && healthy ? 24 * 60 * 60 * 1000 : config.appLayerStaticStateTtlMs;
  const fetchedAt = timestampMs(previous?.route_fetched_at?.[type]?.[collectorKey]);
  return fetchedAt <= 0 || fetchedAt > nowMs || nowMs - fetchedAt >= ttlMs;
}

function decodeEventAttributeValue(value) {
  const text = String(value ?? '').trim();
  if (!text) return '';
  if (PLAINTEXT_EVENT_KEYS.has(text) || text.startsWith('thor1') || text.includes('contract')) {
    return text;
  }
  if (
    text.length >= 4
    && text.length % 4 === 0
    && /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(text)
  ) {
    try {
      const candidate = Buffer.from(text, 'base64').toString('utf8');
      if (
        candidate
        && /^[\x20-\x7e]+$/.test(candidate)
        && Buffer.from(candidate, 'utf8').toString('base64') === text
      ) {
        return candidate.trim();
      }
    } catch {
      return text;
    }
  }
  return text;
}

export function collectorBlockInvalidation(data = {}) {
  const finalize = data.result_finalize_block || data.result_end_block;
  const txResults = finalize?.tx_results ?? finalize?.txs_results;
  const blockTxs = data.block?.data?.txs;
  const events = [...(Array.isArray(finalize?.events) ? finalize.events : [])];
  const txEventsComplete = Array.isArray(txResults)
    && txResults.every((tx) => Number(tx?.code || 0) !== 0 || Array.isArray(tx?.events));
  const complete = Array.isArray(finalize?.events) && txEventsComplete
    && (!Array.isArray(blockTxs) || blockTxs.length === txResults.length);
  for (const tx of Array.isArray(txResults) ? txResults : []) {
    if (Number(tx?.code || 0) === 0 && Array.isArray(tx.events)) events.push(...tx.events);
  }
  const contractDirty = new Set();
  const balanceDirty = new Set();
  for (const event of events) {
    const eventType = String(event?.type || '').trim();
    const normalizedType = eventType.toLowerCase();
    // wasmd emits generic sudo/migrate events even when a privileged mutation
    // returns no custom attributes. Execute/custom wasm events conservatively
    // invalidate other deployed collector versions as well, while plain bank
    // transfers only mark balance dirtiness so config/actions/history stay
    // decoupled from routine balance changes (Astra H8).
    if (CONTRACT_EVENT_TYPE_RE.test(eventType)) {
      for (const attribute of event.attributes || []) {
        const attrKey = decodeEventAttributeValue(attribute?.key).toLowerCase();
        if (!CONTRACT_ADDR_KEYS.has(attrKey)) continue;
        const collectorKey = COLLECTOR_KEY_BY_ADDRESS.get(
          decodeEventAttributeValue(attribute?.value).toLowerCase()
        );
        if (collectorKey) {
          contractDirty.add(collectorKey);
          balanceDirty.add(collectorKey);
        }
      }
      continue;
    }
    if (BANK_EVENT_TYPES.has(normalizedType)) {
      for (const attribute of event.attributes || []) {
        const attrKey = decodeEventAttributeValue(attribute?.key).toLowerCase();
        if (!BANK_ADDR_KEYS.has(attrKey)) continue;
        const collectorKey = COLLECTOR_KEY_BY_ADDRESS.get(
          decodeEventAttributeValue(attribute?.value).toLowerCase()
        );
        if (collectorKey) {
          balanceDirty.add(collectorKey);
        }
      }
    }
  }
  return {
    height: Number(data.block?.header?.height) || 0,
    blockTime: data.block?.header?.time || null,
    complete,
    dirty: [...contractDirty],
    contractDirty: [...contractDirty],
    balanceDirty: [...balanceDirty]
  };
}

export async function recordCollectorEventBlock(client, data, options = {}) {
  const block = collectorBlockInvalidation(data);
  if (block.height <= 0 || !timestampMs(block.blockTime)) return null;
  // Persist ONLY contract-event dirty heights so contractEventVersion strictly
  // gates contract config/actions/history without firing on plain bank transfers.
  const dirty = Object.fromEntries(block.dirty.map((key) => [key, block.height]));
  const result = await client.query(
    `insert into app_layer_collector_event_state as current
       (stream_key, last_height, last_block_time, generation, contiguous_blocks, dirty_heights)
     values ('thorchain-mainnet', $1, $2, 1, case when $3 then 1 else 0 end, $4::jsonb)
     on conflict (stream_key) do update set
       last_height = excluded.last_height,
       last_block_time = excluded.last_block_time,
       generation = current.generation + case when $3 and excluded.last_height = current.last_height + 1 then 0 else 1 end,
       contiguous_blocks = case when $3 and excluded.last_height = current.last_height + 1
         then least(2, current.contiguous_blocks + 1) when $3 then 1 else 0 end,
       dirty_heights = current.dirty_heights || excluded.dirty_heights,
       updated_at = now()
     where excluded.last_height > current.last_height`,
    [block.height, block.blockTime, block.complete, JSON.stringify(dirty)]
  );

  const hasContractDirty = block.contractDirty.length > 0;
  const hasBalanceDirty = block.balanceDirty.length > 0;
  let wakeNotified = false;

  if (
    (hasBalanceDirty || hasContractDirty)
    && !options.inTransaction
    && result?.rowCount !== 0
  ) {
    balanceDirtyTracker.gen += 1;
    balanceDirtyTracker.lastHeight = Math.max(balanceDirtyTracker.lastHeight, block.height);
    for (const key of block.balanceDirty) {
      balanceDirtyTracker.dirtyCollectors.add(key);
    }

    const wakeEnabled = options.wakeEnabled ?? config.appLayerLiveWakeEnabled;
    if (wakeEnabled) {
      const notifyWake = options.notifyWorkWake || notifyWorkWake;
      const wakeResult = await notifyWake(client, {
        kind: 'app_layer',
        height: block.height,
        balanceDirty: hasBalanceDirty,
        contractDirty: hasContractDirty,
        dirtyCollectors: block.balanceDirty,
        balanceDirtyGen: balanceDirtyTracker.gen
      }, { log: options.log });
      wakeNotified = Boolean(wakeResult?.notified);
    }
  }

  return {
    ...block,
    balanceDirtyGen: balanceDirtyTracker.gen,
    wakeNotified
  };
}

export async function resetCollectorEventCoverage(client) {
  await client.query(`update app_layer_collector_event_state
    set contiguous_blocks = 0, generation = generation + 1, updated_at = now()
    where stream_key = 'thorchain-mainnet'`);
}

async function loadCollectorInvalidation(client) {
  const { rows } = await client.query(`select last_height, last_block_time, generation, contiguous_blocks, dirty_heights
    from app_layer_collector_event_state where stream_key = 'thorchain-mainnet'`);
  return rows[0] || null;
}

function routeWarning(failures) {
  if (!failures.length) {
    return '';
  }

  return `${failures.length} route queries failed on backend: ${failures[0].error}`;
}

function normalizeCachedRow(row) {
  if (!row) {
    return null;
  }

  const expiresAtMs = Date.parse(String(row.expires_at || ''));
  const stale = !Number.isFinite(expiresAtMs) || expiresAtMs <= Date.now();
  const payload = row.payload_json || {};

  return {
    ...payload,
    fetched_at: toIsoString(row.fetched_at),
    expires_at: toIsoString(row.expires_at),
    stale
  };
}

async function readCachedSnapshot(client = { query }) {
  const { rows } = await client.query(
    `select payload_json, fetched_at, expires_at
     from api_response_cache
     where cache_key = $1
     limit 1`,
    [CACHE_KEY]
  );

  return normalizeCachedRow(rows[0] || null);
}

async function writeCachedSnapshot(client, payload) {
  const expiresAt = new Date(Date.now() + config.appLayerLiveStateTtlMs).toISOString();
  await client.query(
    `insert into api_response_cache (cache_key, payload_json, fetched_at, expires_at)
     values ($1, $2, now(), $3)
     on conflict (cache_key)
     do update set
       payload_json = excluded.payload_json,
       fetched_at = excluded.fetched_at,
       expires_at = excluded.expires_at`,
    [CACHE_KEY, payload, expiresAt]
  );

  return {
    ...payload,
    fetched_at: new Date().toISOString(),
    expires_at: expiresAt,
    stale: false
  };
}

export async function fetchAppLayerLiveStatePayload(options = {}) {
  const now = typeof options.now === 'function' ? options.now() : new Date();
  const startedAt = now.toISOString();
  const nowMs = now.getTime();
  const previous = options.previousSnapshot || null;
  const invalidation = options.collectorInvalidation || null;
  const core = options.coreSnapshot?.payload || options.coreSnapshot || null;
  const coreStale = isThorNodeCoreSnapshotStale(options.coreSnapshot, ['network', 'pools']);
  const fetchThor = options.fetchThorchain || ((path) => fetchThorchain(path, {
    cooldownClient: options.cooldownClient
  }));
  let network;
  let pools;
  if (core) {
    if (coreStale || !core.network || !Array.isArray(core.pools)) {
      throw new Error('Durable THORNode core snapshot is stale or incomplete');
    }
    network = core.network;
    pools = core.pools;
  } else {
    [network, pools] = await Promise.all([
      fetchThor('/thorchain/network'),
      fetchThor('/thorchain/pools')
    ]);
  }

  const routeLoaders = {
    balance: contractBalances,
    config: smartConfig,
    actions: smartActions,
    history: contractHistory
  };
  const tasks = collectors.flatMap((collector) => (
    Object.keys(routeLoaders)
      .filter((type) => routeDue(previous, type, collector.key, nowMs, invalidation))
      .map((type) => ({ type, collector }))
  ));
  const loaded = await mapWithConcurrency(
    tasks,
    options.routeConcurrency || config.appLayerRouteConcurrency,
    async ({ type, collector }) => {
      try {
        const value = await routeLoaders[type](collector.address, fetchThor);
        return { ok: true, key: collector.key, type, value };
      } catch (error) {
        return { ok: false, key: collector.key, type, error: error.message || 'unknown error' };
      }
    }
  );
  const loadedByRoute = new Map(loaded.map((result) => [`${result.type}:${result.key}`, result]));
  const rowsForType = (type, previousKey) => collectors.map((collector) => {
    const result = loadedByRoute.get(`${type}:${collector.key}`);
    if (result?.ok) return result;
    const previousValue = previous?.[previousKey]?.[collector.key];
    if (previousValue !== undefined) {
      return {
        ok: true,
        key: collector.key,
        type,
        value: previousValue,
        reused: true,
        error: result?.error || ''
      };
    }
    return result || { ok: false, key: collector.key, type, error: 'route data is unavailable' };
  });
  const balanceRows = rowsForType('balance', 'collector_balances');
  const configRows = rowsForType('config', 'configs');
  const actionRows = rowsForType('actions', 'actions');
  const historyRows = rowsForType('history', 'histories');
  const collectorBalances = buildObject(balanceRows);
  const failures = [...balanceRows, ...configRows, ...actionRows, ...historyRows]
    .filter((result) => !result.ok || result.error);
  const routeFetchedAt = Object.fromEntries(Object.keys(routeLoaders).map((type) => [
    type,
    Object.fromEntries(collectors.map((collector) => {
      const result = loadedByRoute.get(`${type}:${collector.key}`);
      return [
        collector.key,
        result?.ok ? startedAt : previous?.route_fetched_at?.[type]?.[collector.key] || null
      ];
    }))
  ]));

  return {
    schema_version: 2,
    source: 'boonetools-backend',
    as_of: startedAt,
    network,
    pools: Array.isArray(pools) ? pools : [],
    // Preserve the original Base collector field for existing API consumers.
    balances: collectorBalances.base || [],
    collector_balances: collectorBalances,
    configs: buildObject(configRows),
    actions: buildObject(actionRows),
    histories: buildObject(historyRows),
    route_fetched_at: routeFetchedAt,
    collector_invalidation: invalidation,
    route_event_versions: Object.fromEntries(['actions', 'history'].map((type) => [type,
      Object.fromEntries(collectors.map((collector) => [collector.key,
        loadedByRoute.get(`${type}:${collector.key}`)?.ok
          ? contractEventVersion(invalidation, collector.key)
          : previousEventVersion(previous, type, collector.key)
      ]))
    ])),
    route_query_failures: failures.map((failure) => ({
      key: failure.key,
      type: failure.type,
      error: failure.error
    })),
    warning: routeWarning(failures)
  };
}

function buildAppLayerLiveStateRevision(payload, height = 0) {
  const timestamp = toIsoString(payload?.as_of || payload?.fetched_at) || new Date().toISOString();
  const numericHeight = Math.max(0, Math.trunc(Number(height) || 0));
  const digest = createHash('sha256')
    .update(JSON.stringify({
      as_of: timestamp,
      height: numericHeight,
      collector_balances: payload?.collector_balances || {},
      route_event_versions: payload?.route_event_versions || {},
      failures: payload?.route_query_failures?.length || 0
    }))
    .digest('base64url')
    .slice(0, 10);
  return numericHeight > 0
    ? `${timestamp}#${numericHeight}#${digest}`
    : `${timestamp}#${digest}`;
}

function buildFallbackModelRevision(timestampValue, height = 0, etag = '') {
  const timestamp = toIsoString(timestampValue) || new Date().toISOString();
  const numericHeight = Math.max(0, Math.trunc(Number(height) || 0));
  const cleanEtag = String(etag || '').replaceAll('"', '').trim().slice(0, 12);
  const parts = [timestamp];
  if (numericHeight > 0) parts.push(String(numericHeight));
  if (cleanEtag) parts.push(cleanEtag);
  return parts.join('#');
}

export async function refreshAppLayerLiveState(options = {}) {
  const lockRunner = options.lockRunner || withAdvisoryLock;
  return lockRunner(LOCK_KEY, async (client) => {
    const cachedPrevious = await readCachedSnapshot(client);
    const previousModel = cachedPrevious ? null : await getReadModel(
      ANALYTICS_READ_MODEL_KEYS.appLayerLiveState,
      { client, allowStale: true, cache: false }
    );
    const previous = cachedPrevious || previousModel?.payload || null;
    const coreModel = await getThorNodeCoreSnapshot({
      client,
      allowStale: true,
      cache: false
    });
    if (!coreModel) throw new Error('Durable THORNode core snapshot is not available');
    const invalidation = await loadCollectorInvalidation(client);
    const payload = await fetchAppLayerLiveStatePayload({
      previousSnapshot: previous,
      coreSnapshot: coreModel,
      cooldownClient: client,
      collectorInvalidation: invalidation
    });
    const observedHeight = Number(invalidation?.last_height)
      || extractThorHeight(coreModel?.payload?.lastblock)
      || 0;
    const modelRevision = buildAppLayerLiveStateRevision(payload, observedHeight);
    const payloadWithRevision = {
      ...payload,
      model_revision: modelRevision
    };
    const snapshot = await writeCachedSnapshot(client, payloadWithRevision);
    const published = await publishReadModel(ANALYTICS_READ_MODEL_KEYS.appLayerLiveState, snapshot, {
      client,
      ttlMs: Math.max(config.appLayerLiveStateTtlMs, 10 * 60 * 1000),
      schemaVersion: 1,
      generatedAt: payloadWithRevision.as_of,
      sourceUpdatedAt: payloadWithRevision.as_of,
      metadata: {
        route_query_failures: payloadWithRevision.route_query_failures?.length || 0,
        height: observedHeight || null,
        model_revision: modelRevision
      }
    });

    return {
      ok: true,
      refreshed: true,
      snapshot,
      model: published,
      revision: modelRevision,
      height: observedHeight || null
    };
  });
}

function normalizeWakeLogger(logger) {
  if (typeof logger === 'function') {
    return {
      info: logger,
      warn: logger,
      error: logger
    };
  }
  return {
    info: typeof logger?.info === 'function' ? (...args) => logger.info(...args) : () => {},
    warn: typeof logger?.warn === 'function' ? (...args) => logger.warn(...args) : () => {},
    error: typeof logger?.error === 'function'
      ? (...args) => logger.error(...args)
      : (message) => console.error(message)
  };
}

function parseWakePayload(raw) {
  if (typeof raw === 'string') {
    try {
      return JSON.parse(raw);
    } catch {
      return null;
    }
  }
  return raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : null;
}

/**
 * Coalescing out-of-listener worker handler for `kind: 'app_layer'` wake
 * signals on `boonetools_work_wake`. Designed for wiring into
 * `boonetools-vote-live-worker.service`.
 */
export function createAppLayerWakeHandler(options = {}) {
  const pool = options.pool || { query };
  const log = normalizeWakeLogger(options.logger);
  const debounceMs = Math.max(0, Math.trunc(Number(options.debounceMs ?? WAKE_DEBOUNCE_MS)));
  const minCooldownMs = Math.max(0, Math.trunc(Number(options.minCooldownMs ?? WAKE_MIN_COOLDOWN_MS)));
  const maxConsecutiveFailures = Math.max(
    0,
    Math.trunc(Number(options.maxConsecutiveFailures ?? WAKE_MAX_CONSECUTIVE_FAILURES))
  );
  const now = typeof options.now === 'function' ? options.now : () => Date.now();
  const setTimeoutFn = options.setTimeoutFn || ((fn, delay) => {
    const handle = setTimeout(fn, delay);
    handle?.unref?.();
    return handle;
  });
  const clearTimeoutFn = options.clearTimeoutFn || clearTimeout;
  const refreshLiveState = options.refreshAppLayerLiveState || refreshAppLayerLiveState;
  const refreshEarnings = options.refreshRujiraBaseLayerEarnings || refreshRujiraBaseLayerEarnings;
  const refreshEarningsReadModel = options.refreshAppLayerBaseLayerEarningsReadModel
    || refreshAppLayerBaseLayerEarningsReadModel;
  const notifyModelReadyFn = options.notifyModelReady || notifyModelReady;
  const isEnabled = () => (
    options.enabled !== undefined ? Boolean(options.enabled) : config.appLayerLiveWakeEnabled
  );

  let balanceDirtyGen = 0;
  let acknowledgedGen = 0;
  const pendingCollectors = new Set();
  let pendingContractDirty = false;
  let latestHeight = 0;
  let lastRunAt = 0;
  let consecutiveFailures = 0;
  let timer = null;
  let inFlight = null;
  let stopped = false;

  function clearScheduledTimer() {
    if (timer != null) {
      clearTimeoutFn(timer);
      timer = null;
    }
  }

  function computeNextDelayMs() {
    const nowMs = now();
    const cooldownRemaining = lastRunAt > 0
      ? Math.max(0, minCooldownMs - Math.max(0, nowMs - lastRunAt))
      : 0;
    return Math.max(debounceMs, cooldownRemaining);
  }

  function scheduleFlush() {
    if (stopped || inFlight || balanceDirtyGen <= acknowledgedGen) return;
    clearScheduledTimer();
    const delay = computeNextDelayMs();
    timer = setTimeoutFn(() => {
      timer = null;
      flush().catch((error) => {
        log.error(`[app-layer-wake] flush failed: ${error?.message || error}`);
      });
    }, delay);
  }

  function restoreCaptured(capturedCollectors, capturedContractDirty, capturedHeight) {
    for (const collectorKey of capturedCollectors) {
      pendingCollectors.add(collectorKey);
    }
    pendingContractDirty = pendingContractDirty || capturedContractDirty;
    latestHeight = Math.max(latestHeight, capturedHeight);
  }

  async function flush() {
    if (stopped) {
      return { ok: true, skipped: true, reason: 'stopped' };
    }
    if (inFlight) {
      return inFlight;
    }
    if (balanceDirtyGen <= acknowledgedGen) {
      return { ok: true, skipped: true, reason: 'not_dirty' };
    }

    clearScheduledTimer();
    const capturedGen = balanceDirtyGen;
    const capturedCollectors = [...pendingCollectors];
    const capturedContractDirty = pendingContractDirty;
    const capturedHeight = latestHeight;
    pendingCollectors.clear();
    pendingContractDirty = false;
    lastRunAt = now();

    inFlight = (async () => {
      try {
        const liveResult = await refreshLiveState();
        const snapshot = liveResult?.snapshot || null;
        if (!liveResult?.ok || liveResult?.skipped || !snapshot) {
          restoreCaptured(capturedCollectors, capturedContractDirty, capturedHeight);
          consecutiveFailures += 1;
          return {
            ok: Boolean(liveResult?.ok),
            skipped: true,
            reason: liveResult?.reason || 'missing_snapshot',
            capturedGen,
            acknowledgedGen
          };
        }

        let earningsResult = null;
        let earningsReadModelResult = null;
        let earningsModelPublished = false;
        let earningsWarning = '';
        try {
          earningsResult = await refreshEarnings(snapshot);
          if (earningsResult?.ok && !earningsResult?.skipped && earningsResult?.refreshed !== false) {
            earningsReadModelResult = await refreshEarningsReadModel({ force: true });
            earningsModelPublished = Boolean(
              earningsReadModelResult?.ok && !earningsReadModelResult?.skipped
            );
          }
        } catch (error) {
          earningsWarning = error?.message || String(error);
          log.warn(`[app-layer-wake] earnings refresh failed: ${earningsWarning}`);
        }

        const effectiveHeight = Number(liveResult.height)
          || Number(snapshot?.collector_invalidation?.last_height)
          || capturedHeight
          || null;
        const liveRevision = String(
          liveResult.revision
            || snapshot?.model_revision
            || buildFallbackModelRevision(
              snapshot?.as_of || snapshot?.fetched_at || new Date(now()).toISOString(),
              effectiveHeight,
              liveResult.model?.etag
            )
        );

        await notifyModelReadyFn(pool, {
          model: ANALYTICS_READ_MODEL_KEYS.appLayerLiveState,
          revision: liveRevision,
          height: effectiveHeight,
          meta: {
            dirtyCollectors: capturedCollectors,
            contractDirty: capturedContractDirty,
            earningsUpdated: earningsModelPublished
          }
        }, { log: log.error });

        let earningsRevision = null;
        if (earningsModelPublished) {
          const earningsModel = earningsReadModelResult?.model;
          const earningsPayload = earningsModel?.payload;
          earningsRevision = String(
            earningsPayload?.model_revision
              || earningsPayload?.meta?.modelRevision
              || buildFallbackModelRevision(
                earningsModel?.generatedAt || snapshot?.as_of || new Date(now()).toISOString(),
                effectiveHeight,
                earningsModel?.etag
              )
          );
          await notifyModelReadyFn(pool, {
            model: ANALYTICS_READ_MODEL_KEYS.appLayerBaseLayerEarnings,
            revision: earningsRevision,
            height: effectiveHeight,
            meta: {
              dirtyCollectors: capturedCollectors
            }
          }, { log: log.error });
        }

        // Generation-captured ack (Astra H8): acknowledge ONLY the generation
        // captured before refreshLiveState(); any wake that landed mid-fetch
        // leaves balanceDirtyGen > acknowledgedGen and triggers 1 trailing rerun.
        acknowledgedGen = Math.max(acknowledgedGen, capturedGen);
        consecutiveFailures = 0;

        return {
          ok: true,
          refreshed: true,
          capturedGen,
          acknowledgedGen,
          height: effectiveHeight,
          liveRevision,
          earningsRevision,
          earningsUpdated: earningsModelPublished,
          earningsWarning,
          dirtyCollectors: capturedCollectors
        };
      } catch (error) {
        restoreCaptured(capturedCollectors, capturedContractDirty, capturedHeight);
        consecutiveFailures += 1;
        const message = error?.message || String(error);
        log.error(`[app-layer-wake] live-state refresh failed: ${message}`);
        return {
          ok: false,
          error: message,
          capturedGen,
          acknowledgedGen
        };
      } finally {
        inFlight = null;
        if (
          !stopped
          && balanceDirtyGen > acknowledgedGen
          && consecutiveFailures <= maxConsecutiveFailures
        ) {
          scheduleFlush();
        }
      }
    })();

    return inFlight;
  }

  function handleWake(rawPayload) {
    if (stopped || !isEnabled()) return false;
    const payload = parseWakePayload(rawPayload);
    if (!payload || payload.kind !== 'app_layer') return false;

    balanceDirtyGen += 1;
    const height = Math.trunc(Number(payload.height) || 0);
    if (height > latestHeight) latestHeight = height;
    if (payload.contractDirty) pendingContractDirty = true;
    if (Array.isArray(payload.dirtyCollectors)) {
      for (const collectorKey of payload.dirtyCollectors) {
        const normalized = String(collectorKey || '').trim();
        if (normalized) pendingCollectors.add(normalized);
      }
    }
    consecutiveFailures = 0;

    if (!inFlight) {
      scheduleFlush();
    }
    return true;
  }

  function getState() {
    return {
      balanceDirtyGen,
      acknowledgedGen,
      pendingCollectors: [...pendingCollectors],
      pendingContractDirty,
      latestHeight,
      lastRunAt,
      consecutiveFailures,
      inFlight: Boolean(inFlight),
      scheduled: timer != null,
      stopped
    };
  }

  function stop() {
    stopped = true;
    clearScheduledTimer();
  }

  return {
    handleWake,
    notify: handleWake,
    flush,
    getState,
    stop
  };
}

export const refreshAppLayerLiveStateReadModel = refreshAppLayerLiveState;

export async function getAppLayerLiveState() {
  const cached = await readCachedSnapshot();
  if (cached && !cached.stale) {
    return cached;
  }

  try {
    const refreshResult = await refreshAppLayerLiveState();
    if (refreshResult?.snapshot) {
      return refreshResult.snapshot;
    }
  } catch (refreshError) {
    if (cached) {
      return {
        ...cached,
        stale: true,
        warning: cached.warning || `Serving stale app-layer live state: ${refreshError.message}`
      };
    }

    throw refreshError;
  }

  if (cached) {
    return {
      ...cached,
      stale: true,
      warning: cached.warning || 'Serving stale app-layer live state while refresh is running'
    };
  }

  throw new Error('App-layer live state is not cached yet');
}
