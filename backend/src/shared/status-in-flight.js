import { withAdvisoryLock } from '../db/lock.js';
import { config } from '../lib/config.js';
import {
  loadLatestChainHead,
  loadRecentStreamingCompletions
} from './chain-headers.js';
import { notifyModelReady } from './live-events.js';
import { buildAndPublishReadModel, getReadModel } from './read-models.js';
import { isLikelyLimitSwapStreamingEntry } from '../../../shared/status/model.js';
import { extractThorHeight, fetchThorchain } from './thornode.js';
import { getThorNodeCoreSnapshot } from './thornode-core-snapshot.js';

export const STATUS_IN_FLIGHT_MODEL_KEY = 'status-in-flight:v1';
export const STATUS_IN_FLIGHT_SCHEMA_VERSION = 1;
export const STATUS_IN_FLIGHT_TTL_MS = 20_000;
export const STATUS_IN_FLIGHT_LOCK_KEY = 'boonetools:status-in-flight';
export const STATUS_IN_FLIGHT_WAKE_KIND = 'status_in_flight_watch';
export const STATUS_IN_FLIGHT_VIEWER_WINDOW_MS = 90_000;
export const STATUS_IN_FLIGHT_MIN_SPACING_MS = 4_500;
export const STATUS_IN_FLIGHT_COLD_REFRESH_MAX_AGE_MS = 6_000;
export const STATUS_IN_FLIGHT_LIMIT_SWAPS_PAGE_SIZE = 1000;
export const STATUS_IN_FLIGHT_LIMIT_SWAPS_MAX_PAGES = 5;
export const STATUS_IN_FLIGHT_MEDIUM_CADENCE_MS = 30_000;
export const STATUS_IN_FLIGHT_SLOW_CADENCE_MS = 60_000;
export const STATUS_IN_FLIGHT_ERROR_BACKOFF_BASE_MS = 15_000;
export const STATUS_IN_FLIGHT_ERROR_BACKOFF_MAX_MS = 120_000;

const QUEUE_REQUEST_TIMEOUT_MS = 6_000;
const CACHED_FIELD_CADENCES_MS = Object.freeze({
  queueSummary: STATUS_IN_FLIGHT_MEDIUM_CADENCE_MS,
  limitSwaps: STATUS_IN_FLIGHT_MEDIUM_CADENCE_MS,
  tradeUnits: STATUS_IN_FLIGHT_MEDIUM_CADENCE_MS,
  blameNodes: STATUS_IN_FLIGHT_SLOW_CADENCE_MS
});

function hasCachedInFlightField(key, value) {
  if (key === 'queueSummary') {
    return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
  }
  if (key === 'limitSwaps') {
    return Boolean(value) && typeof value === 'object' && Array.isArray(value.limit_swaps);
  }
  if (key === 'tradeUnits' || key === 'blameNodes') {
    return Array.isArray(value);
  }
  return false;
}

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

async function defaultLoadSwapAffiliatesByTxId(client, txIds) {
  if (!client || typeof client.query !== 'function' || !Array.isArray(txIds) || txIds.length === 0) {
    return {};
  }
  /** @type {Record<string, string>} */
  const map = {};
  const { rows: swapRows } = await client.query(
    `select distinct on (tx_id) tx_id, route_key
     from affiliates_ws_block_swaps
     where tx_id = any($1::text[])
       and route_key <> ''
     order by tx_id, height desc`,
    [txIds]
  );
  for (const row of Array.isArray(swapRows) ? swapRows : []) {
    const id = String(row?.tx_id || '').trim().toUpperCase();
    const route = String(row?.route_key || '').trim().toLowerCase();
    if (id && route) {
      map[id] = route;
    }
  }
  const unresolved = txIds.filter((id) => !map[id]);
  if (unresolved.length > 0) {
    const { rows: feeRows } = await client.query(
      `select tx_id,
              string_agg(distinct lower(thorname), '/' order by lower(thorname)) as route_key
       from affiliates_ws_block_fees
       where tx_id = any($1::text[])
         and tx_id <> ''
         and thorname <> ''
       group by tx_id`,
      [unresolved]
    );
    for (const row of Array.isArray(feeRows) ? feeRows : []) {
      const id = String(row?.tx_id || '').trim().toUpperCase();
      const route = String(row?.route_key || '').trim().toLowerCase();
      if (id && route) {
        map[id] = route;
      }
    }
  }
  return map;
}

function extractLimitSwapTxIds(limitSwapsPayload) {
  const ids = new Set();
  const list = Array.isArray(limitSwapsPayload?.limit_swaps)
    ? limitSwapsPayload.limit_swaps
    : Array.isArray(limitSwapsPayload)
      ? limitSwapsPayload
      : [];
  for (const entry of list) {
    const id = String(entry?.swap?.tx?.id || entry?.tx_id || '').trim().toUpperCase();
    if (id) ids.add(id);
  }
  return ids;
}

function extractMaxStreamingSwapHeight(streamingSwaps) {
  let maxHeight = 0;
  for (const swap of Array.isArray(streamingSwaps) ? streamingSwaps : []) {
    const initialHeight = positiveInt(swap?.initial_height, 0);
    const lastHeight = positiveInt(swap?.last_height, 0);
    if (initialHeight > maxHeight) maxHeight = initialHeight;
    if (lastHeight > maxHeight) maxHeight = lastHeight;
  }
  return maxHeight;
}

const DEFAULT_RAPID_SWAP_MAX_FALLBACK = 3;

function resolveRapidSwapMaxFromMimir(mimir, fallback = DEFAULT_RAPID_SWAP_MAX_FALLBACK) {
  if (!mimir || typeof mimir !== 'object') return fallback;
  const upper = new Map(
    Object.entries(mimir).map(([key, value]) => [String(key).toUpperCase(), Number(value)])
  );
  const enabled = Number(upper.get('ENABLEADVSWAPQUEUE') || 0) > 0;
  if (!enabled) return 1;
  const configured = Number(upper.get('ADVSWAPQUEUERAPIDSWAPMAX'));
  if (Number.isFinite(configured) && configured >= 1) {
    return Math.trunc(configured);
  }
  return 1;
}

function isMultiBlockCompletedStreamingSwap(swap, {
  currentHeight = 0,
  wasOpenPreviously = false,
  rapidSwapMax = DEFAULT_RAPID_SWAP_MAX_FALLBACK
} = {}) {
  if (!swap || typeof swap !== 'object') return false;
  if (swap.single_block === true) return false;

  const quantity = positiveInt(swap.quantity, 0);
  if (quantity <= 1) return false;

  const count = positiveInt(swap.count, 0) || quantity;
  const completedHeight = positiveInt(swap.completed_height, 0) || positiveInt(currentHeight, 0);
  const initialHeight = positiveInt(swap.initial_height, 0);

  if (initialHeight > 0 && completedHeight > 0) {
    return initialHeight < completedHeight;
  }
  if (wasOpenPreviously) return true;
  if (swap.started_in_block === true) return false;
  if (swap.multi_block === true) return true;

  const interval = Number.isFinite(Number(swap.interval)) && Number(swap.interval) >= 0
    ? Math.trunc(Number(swap.interval))
    : 0;
  if (interval > 0 && count > 1) return true;

  const failedSwaps = Array.isArray(swap.failed_swaps) ? swap.failed_swaps : [];
  if (failedSwaps.length >= 2 || failedSwaps.some((idx) => Number(idx) > 0)) {
    return true;
  }

  const maxPerBlock = positiveInt(rapidSwapMax, DEFAULT_RAPID_SWAP_MAX_FALLBACK);
  if (interval === 0 && count > maxPerBlock) {
    return true;
  }

  return false;
}

/**
 * Resolve multi-block market streaming swaps that completed on the current
 * block `height` so viewers see the finished state (e.g. `3/3`) for exactly
 * 1 block before the card clears on `height + 1`. Swaps that started and
 * completed within a single block (e.g. a rapid swap executing 3/3 sub-swaps
 * in one block) are excluded.
 */
export function resolveCompletedStreamingSwaps({
  currentStreamingSwaps = [],
  currentLimitSwaps = null,
  previousPayload = null,
  recentCompletions = [],
  recentCompletionsHeight = 0,
  mimir = null,
  rapidSwapMax = 0,
  height = 0
} = {}) {
  const currentList = Array.isArray(currentStreamingSwaps) ? currentStreamingSwaps : [];
  const currentHeight = positiveInt(height, 0);
  if (currentHeight <= 0) {
    return { streamingSwaps: currentList, completedStreamingSwaps: [] };
  }

  const effectiveMimir = mimir ?? previousPayload?.raw?.mimir ?? null;
  const effectiveRapidSwapMax = positiveInt(rapidSwapMax, 0)
    || resolveRapidSwapMaxFromMimir(effectiveMimir, DEFAULT_RAPID_SWAP_MAX_FALLBACK);

  const prevHeight = positiveInt(previousPayload?.height, 0);
  const prevRaw = previousPayload?.raw && typeof previousPayload.raw === 'object'
    ? previousPayload.raw
    : null;
  const currentLimitTxIds = extractLimitSwapTxIds(currentLimitSwaps);
  const prevLimitTxIds = extractLimitSwapTxIds(prevRaw?.limitSwaps);

  const currentByTxId = new Map();
  for (const swap of currentList) {
    const id = String(swap?.tx_id || '').trim().toUpperCase();
    if (id) currentByTxId.set(id, swap);
  }

  const prevByTxId = new Map();
  for (const swap of Array.isArray(prevRaw?.streamingSwaps) ? prevRaw.streamingSwaps : []) {
    const id = String(swap?.tx_id || '').trim().toUpperCase();
    if (id) prevByTxId.set(id, swap);
  }

  /** @type {Map<string, Record<string, any>>} */
  const completedByTxId = new Map();
  /** @type {Set<string>} */
  const settledAtHeightTxIds = new Set();

  // Same-block re-reads preserve multi-block completions from this exact block height.
  if (prevHeight > 0 && currentHeight === prevHeight && Array.isArray(prevRaw?.completedStreamingSwaps)) {
    for (const swap of prevRaw.completedStreamingSwaps) {
      const id = String(swap?.tx_id || '').trim().toUpperCase();
      const completedHeight = positiveInt(swap?.completed_height, 0);
      if (!id || completedHeight !== currentHeight) continue;
      if (currentLimitTxIds.has(id) || prevLimitTxIds.has(id) || isLikelyLimitSwapStreamingEntry(swap, effectiveMimir)) continue;
      settledAtHeightTxIds.add(id);
      if (!isMultiBlockCompletedStreamingSwap(swap, {
        currentHeight,
        wasOpenPreviously: false,
        rapidSwapMax: effectiveRapidSwapMax
      })) {
        continue;
      }
      completedByTxId.set(id, { ...swap, tx_id: id, completed_height: currentHeight });
    }
  }

  const wsCompletionsHeight = positiveInt(recentCompletionsHeight, 0);
  if (wsCompletionsHeight >= currentHeight) {
    for (const item of Array.isArray(recentCompletions) ? recentCompletions : []) {
      const id = String(item?.tx_id || '').trim().toUpperCase();
      const completedHeight = positiveInt(item?.completed_height, 0);
      const quantity = positiveInt(item?.quantity, 0);
      if (!id || completedHeight !== currentHeight || quantity <= 1) continue;
      if (currentLimitTxIds.has(id) || prevLimitTxIds.has(id) || isLikelyLimitSwapStreamingEntry(item, effectiveMimir)) continue;
      settledAtHeightTxIds.add(id);

      const wasOpenPreviously = prevByTxId.has(id) && prevHeight > 0 && prevHeight < currentHeight;
      const prior = prevByTxId.get(id) || currentByTxId.get(id) || null;
      const count = positiveInt(item?.count, 0) || quantity;
      const interval = Number.isFinite(Number(item?.interval)) && Number(item.interval) >= 0
        ? Math.trunc(Number(item.interval))
        : (Number.isFinite(Number(prior?.interval)) && Number(prior.interval) >= 0 ? Math.trunc(Number(prior.interval)) : 0);
      const explicitInitialHeight = positiveInt(prior?.initial_height, 0) || positiveInt(item?.initial_height, 0);
      const resolvedInitialHeight = explicitInitialHeight || (wasOpenPreviously ? prevHeight : 0);

      const candidate = {
        tx_id: id,
        interval,
        quantity,
        count,
        initial_height: resolvedInitialHeight,
        last_height: positiveInt(item?.last_height, 0) || currentHeight,
        source_asset: String(item?.source_asset || prior?.source_asset || '').trim(),
        target_asset: String(item?.target_asset || prior?.target_asset || '').trim(),
        destination: String(prior?.destination || item?.destination || ''),
        deposit: String(item?.deposit ?? prior?.deposit ?? '0'),
        in: String(item?.in ?? '0'),
        out: String(item?.out ?? '0'),
        failed_swaps: Array.isArray(item?.failed_swaps) ? item.failed_swaps : [],
        failed_swap_reasons: Array.isArray(item?.failed_swap_reasons) ? item.failed_swap_reasons : [],
        completed_height: currentHeight,
        ...(item?.single_block === true ? { single_block: true } : {}),
        ...(item?.started_in_block === true ? { started_in_block: true } : {}),
        ...(item?.multi_block === true ? { multi_block: true } : {})
      };

      if (!isMultiBlockCompletedStreamingSwap(candidate, {
        currentHeight,
        wasOpenPreviously,
        rapidSwapMax: effectiveRapidSwapMax
      })) {
        continue;
      }

      const { single_block: _sb, started_in_block: _sib, ...cleanCandidate } = candidate;
      completedByTxId.set(id, {
        ...cleanCandidate,
        ...(cleanCandidate.initial_height <= 0 ? { multi_block: true } : {})
      });
    }
  } else if (prevHeight > 0 && currentHeight === prevHeight + 1) {
    // Fallback when WS completions are unavailable: carry forward market
    // streaming swaps that disappeared between immediately consecutive blocks.
    for (const [id, prevSwap] of prevByTxId.entries()) {
      if (currentByTxId.has(id) || currentLimitTxIds.has(id) || prevLimitTxIds.has(id) || isLikelyLimitSwapStreamingEntry(prevSwap, effectiveMimir)) continue;
      const quantity = positiveInt(prevSwap?.quantity, 0);
      if (quantity <= 1) continue;
      const prevCount = positiveInt(prevSwap?.count, 0);
      settledAtHeightTxIds.add(id);
      completedByTxId.set(id, {
        ...prevSwap,
        tx_id: id,
        quantity,
        count: Math.max(prevCount, quantity),
        initial_height: positiveInt(prevSwap?.initial_height, 0) || prevHeight,
        last_height: currentHeight,
        completed_height: currentHeight
      });
    }
  }

  // If finalized consensus already completed a swap at `height`, strip any
  // lagging REST duplicate from the active list so it renders once as finished
  // (or disappears immediately if it was a single-block swap).
  const filteredStreamingSwaps = settledAtHeightTxIds.size > 0
    ? currentList.filter((swap) => !settledAtHeightTxIds.has(String(swap?.tx_id || '').trim().toUpperCase()))
    : currentList;

  return {
    streamingSwaps: filteredStreamingSwaps,
    completedStreamingSwaps: [...completedByTxId.values()]
  };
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
  const loadPrevious = options.getPreviousStatusInFlight
    || (typeof options.client?.query === 'function'
      ? () => getStatusInFlightReadModel({ client: options.client, allowStale: true, cache: false })
      : async () => null);
  const loadCompletions = options.loadRecentStreamingCompletions
    || (typeof options.client?.query === 'function'
      ? () => loadRecentStreamingCompletions(options.client)
      : async () => ({ lastSeenHeight: 0, completions: [] }));
  const loadSwapFees = options.loadSwapFeesByTxId || defaultLoadSwapFeesByTxId;
  const loadSwapAffiliates = options.loadSwapAffiliatesByTxId || defaultLoadSwapAffiliatesByTxId;
  const generatedAt = options.generatedAt || new Date().toISOString();

  // Run local DB metadata reads sequentially when sharing a single advisory-locked
  // pg.Client so pg never queues concurrent queries on one connection.
  let coreRecord = null;
  let latestHead = null;
  let previousRecord = null;
  let streamCompletions = { lastSeenHeight: 0, completions: [] };
  try { coreRecord = await loadCore(); } catch { coreRecord = null; }
  try { latestHead = await loadHead(options.client); } catch { latestHead = null; }
  try { previousRecord = await loadPrevious(); } catch { previousRecord = null; }
  try {
    const loaded = await loadCompletions();
    if (loaded) streamCompletions = loaded;
  } catch {
    streamCompletions = { lastSeenHeight: 0, completions: [] };
  }

  const corePayload = coreRecord?.payload || coreRecord || null;
  const previousPayload = previousRecord?.payload || previousRecord || null;
  const nowMs = Date.parse(generatedAt) || Date.now();
  const forceFull = Boolean(options.forceFull);

  const thorOptions = {
    timeoutMs: positiveInt(options.timeoutMs, QUEUE_REQUEST_TIMEOUT_MS),
    cooldownClient: options.client
  };

  /** @type {Record<string, string>} */
  const fieldFetchedAt = {};
  const reusedSlowFields = new Set();

  // Reuse shared core snapshot fields whenever present; fall back only if cold/absent.
  const raw = {
    mimir: coreFieldPresent(corePayload?.mimir) ? corePayload.mimir : null,
    inboundAddresses: coreFieldPresent(corePayload?.inbound_addresses, true) ? corePayload.inbound_addresses : null,
    pools: coreFieldPresent(corePayload?.pools, true) ? corePayload.pools : null,
    network: coreFieldPresent(corePayload?.network) ? corePayload.network : null
  };

  // Reuse slow-changing queue/state endpoints within their cadence windows so
  // per-block refreshes only hit truly block-volatile endpoints (3 calls/block
  // instead of 7-8) and avoid bursting upstream THORNode rate limits.
  const canReuseSlowField = (key) => {
    if (forceFull || !previousPayload?.raw) return false;
    const prevValue = previousPayload.raw[key];
    if (!hasCachedInFlightField(key, prevValue)) return false;
    const prevStamp = previousPayload.field_fetched_at?.[key] || previousPayload.as_of || '';
    const prevMs = Date.parse(String(prevStamp));
    if (!Number.isFinite(prevMs)) return false;
    const cadenceMs = CACHED_FIELD_CADENCES_MS[key] || 0;
    return cadenceMs > 0 && (nowMs - prevMs) >= 0 && (nowMs - prevMs) < cadenceMs;
  };

  /** @type {Array<{ key: string, run: () => Promise<any>, liveQueue?: boolean, slowCached?: boolean }>} */
  const requests = [
    { key: 'streamingSwaps', liveQueue: true, run: () => fetchThor('/thorchain/swaps/streaming', thorOptions) },
    { key: 'outboundQueue', liveQueue: true, run: () => fetchThor('/thorchain/queue/outbound', thorOptions) },
    { key: 'scheduledOutbounds', liveQueue: true, run: () => fetchThor('/thorchain/queue/scheduled', thorOptions) }
  ];

  const slowFieldSpecs = [
    { key: 'queueSummary', run: () => fetchThor('/thorchain/queue', thorOptions) },
    {
      key: 'limitSwaps',
      run: () => fetchThor(`/thorchain/queue/limit_swaps?limit=${STATUS_IN_FLIGHT_LIMIT_SWAPS_PAGE_SIZE}&offset=0`, thorOptions)
    },
    { key: 'blameNodes', run: () => fetchThor('/thorchain/blame/nodes', thorOptions) },
    { key: 'tradeUnits', run: () => fetchThor('/thorchain/trade/units', thorOptions) }
  ];
  for (const spec of slowFieldSpecs) {
    if (canReuseSlowField(spec.key)) {
      raw[spec.key] = previousPayload.raw[spec.key];
      fieldFetchedAt[spec.key] = previousPayload.field_fetched_at?.[spec.key] || previousPayload.as_of;
      reusedSlowFields.add(spec.key);
    } else {
      requests.push({ ...spec, liveQueue: true, slowCached: true });
    }
  }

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
      if (req.slowCached) fieldFetchedAt[req.key] = generatedAt;
      if (req.liveQueue) liveQueueSucceeded += 1;
    } else {
      if (req.slowCached && hasCachedInFlightField(req.key, previousPayload?.raw?.[req.key])) {
        raw[req.key] = previousPayload.raw[req.key];
        const prevStamp = previousPayload.field_fetched_at?.[req.key] || previousPayload.as_of;
        if (prevStamp) fieldFetchedAt[req.key] = prevStamp;
      } else {
        raw[req.key] = null;
      }
      warnings.push(`${req.key}: ${result.reason?.message || 'unavailable'}`);
    }
  });

  if (liveQueueSucceeded === 0) {
    throw new Error('Unable to load live in-flight queue data from THORNode');
  }

  // Paginate remaining standing limit swaps only when page 1 was freshly fetched.
  if (
    !reusedSlowFields.has('limitSwaps')
    && raw.limitSwaps?.pagination?.has_next
    && Array.isArray(raw.limitSwaps.limit_swaps)
  ) {
    let offset = raw.limitSwaps.limit_swaps.length;
    let pagesFetched = 1;
    while (
      raw.limitSwaps.pagination?.has_next
      && pagesFetched < STATUS_IN_FLIGHT_LIMIT_SWAPS_MAX_PAGES
      && offset > 0
    ) {
      try {
        const nextPage = await fetchThor(
          `/thorchain/queue/limit_swaps?limit=${STATUS_IN_FLIGHT_LIMIT_SWAPS_PAGE_SIZE}&offset=${offset}`,
          thorOptions
        );
        const nextRows = Array.isArray(nextPage?.limit_swaps) ? nextPage.limit_swaps : [];
        if (nextRows.length === 0) break;
        raw.limitSwaps = {
          ...raw.limitSwaps,
          limit_swaps: [...raw.limitSwaps.limit_swaps, ...nextRows],
          pagination: nextPage.pagination || raw.limitSwaps.pagination
        };
        offset += nextRows.length;
        pagesFetched += 1;
      } catch {
        // Earlier pages are already populated; stop paginating on error.
        break;
      }
    }
  }

  const height = Math.max(
    Number(options.height) || 0,
    Number(latestHead?.height) || 0,
    extractThorHeight(corePayload?.lastblock) || 0,
    positiveInt(streamCompletions?.lastSeenHeight, 0),
    extractMaxStreamingSwapHeight(raw.streamingSwaps)
  ) || null;

  const resolvedStreaming = resolveCompletedStreamingSwaps({
    currentStreamingSwaps: raw.streamingSwaps,
    currentLimitSwaps: raw.limitSwaps,
    previousPayload,
    recentCompletions: streamCompletions.completions,
    recentCompletionsHeight: streamCompletions.lastSeenHeight,
    mimir: raw.mimir,
    height
  });
  if (Array.isArray(raw.streamingSwaps)) {
    raw.streamingSwaps = resolvedStreaming.streamingSwaps;
  }
  raw.completedStreamingSwaps = resolvedStreaming.completedStreamingSwaps;

  // Attach realized THORChain liquidity fees (from successful finalized sub-swaps only)
  // via a single primary-key lookup on financials_swap_candidates.
  const feeLookupTxIds = new Set();
  for (const swap of Array.isArray(raw.streamingSwaps) ? raw.streamingSwaps : []) {
    const id = String(swap?.tx_id || '').trim().toUpperCase();
    if (id) feeLookupTxIds.add(id);
  }
  for (const swap of raw.completedStreamingSwaps) {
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

  // Attach affiliate route keys from local WS tables (`affiliates_ws_block_swaps`
  // + `affiliates_ws_block_fees`) and carry over prior snapshot entries for
  // multi-day halted swaps that have aged out of the 48h rolling WS tables.
  const prevAffiliateByTx = previousPayload?.raw?.swapAffiliateByTx && typeof previousPayload.raw.swapAffiliateByTx === 'object'
    ? previousPayload.raw.swapAffiliateByTx
    : {};
  /** @type {Record<string, string>} */
  const resolvedAffiliateByTx = {};
  for (const id of feeLookupTxIds) {
    const prevRoute = String(prevAffiliateByTx[id] || '').trim().toLowerCase();
    if (prevRoute) resolvedAffiliateByTx[id] = prevRoute;
  }
  if (feeLookupTxIds.size > 0) {
    try {
      const freshAffiliates = await loadSwapAffiliates(options.client, [...feeLookupTxIds]);
      if (freshAffiliates && typeof freshAffiliates === 'object') {
        for (const [rawId, rawRoute] of Object.entries(freshAffiliates)) {
          const id = String(rawId || '').trim().toUpperCase();
          const route = String(rawRoute || '').trim().toLowerCase();
          if (id && route && feeLookupTxIds.has(id)) {
            resolvedAffiliateByTx[id] = route;
          }
        }
      }
    } catch {
      // Keep any carried-over affiliate attribution from the prior snapshot.
    }
  }
  raw.swapAffiliateByTx = resolvedAffiliateByTx;

  const payload = {
    as_of: generatedAt,
    height,
    block_time: latestHead?.time || null,
    source: 'boonetools-status-in-flight',
    partial: warnings.length > 0,
    warnings,
    field_fetched_at: fieldFetchedAt,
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
      completed_streaming_swaps: raw.completedStreamingSwaps.length,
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
  const errorBackoffBaseMs = positiveInt(options.errorBackoffBaseMs, STATUS_IN_FLIGHT_ERROR_BACKOFF_BASE_MS);
  const errorBackoffMaxMs = positiveInt(options.errorBackoffMaxMs, STATUS_IN_FLIGHT_ERROR_BACKOFF_MAX_MS);

  let activeUntilMs = 0;
  let lastRefreshAtMs = 0;
  let lastRefreshedHeight = 0;
  let consecutiveErrors = 0;
  let errorBackoffUntilMs = 0;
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
    const currentMs = now();
    const elapsed = lastRefreshAtMs > 0 ? Math.max(0, currentMs - lastRefreshAtMs) : minSpacingMs;
    const spacingDelay = pendingForce && lastRefreshAtMs === 0
      ? 0
      : Math.max(0, minSpacingMs - elapsed);
    const backoffDelay = errorBackoffUntilMs > currentMs
      ? (errorBackoffUntilMs - currentMs)
      : 0;
    const delay = Math.max(spacingDelay, backoffDelay);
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
        consecutiveErrors = 0;
        errorBackoffUntilMs = 0;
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
        const failedAt = now();
        lastRefreshAtMs = failedAt;
        consecutiveErrors += 1;
        const backoffMs = Math.min(
          errorBackoffMaxMs,
          errorBackoffBaseMs * (2 ** Math.min(6, consecutiveErrors - 1))
        );
        errorBackoffUntilMs = failedAt + backoffMs;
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
