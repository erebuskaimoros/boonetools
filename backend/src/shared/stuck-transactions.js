import { createHash } from 'node:crypto';
import { extractThorHeight, fetchThorchain } from './thornode.js';
import {
  ProviderCooldownError,
  isProviderPayloadSizeError,
  isProviderRateLimitError
} from './provider-cooldown.js';
import { getStatusInFlightReadModel } from './status-in-flight.js';
import {
  getThorNodeCoreSnapshot,
  isThorNodeCoreSnapshotStale
} from './thornode-core-snapshot.js';

const STATUS_CONCURRENCY = 2;
const DEFAULT_MAX_LOOKUPS_PER_RUN = 8;
const MARKET_SWAP_GRACE_BLOCKS = 300;
const SWAP_QUEUE_PAGE_SIZE = 100;
const MAX_SWAP_QUEUE_PAGES = 200;
const TRANSIENT_OUTBOUND_MAX_AGE_BLOCKS = 15;
const SWAP_QUEUE_CACHE_TTL_MS = 300_000;
const SWAP_QUEUE_CACHE_KEY = '__swap_queue_summary__';
const SHARED_IN_FLIGHT_MAX_AGE_MS = 30_000;

function numberValue(value) {
  const numeric = Number(value);
  return Number.isFinite(numeric) ? numeric : 0;
}

function mimirMap(mimir = {}) {
  return new Map(
    Object.entries(mimir || {}).map(([key, value]) => [String(key).toUpperCase(), value])
  );
}

function configValue(mimirByKey, constants, mimirKey, constantKey, fallback) {
  const override = Number(mimirByKey.get(mimirKey));
  if (Number.isFinite(override) && override >= 0) {
    return override;
  }

  const constant = Number(constants?.int_64_values?.[constantKey]);
  return Number.isFinite(constant) ? constant : fallback;
}

function isHeightMimirActive(value, currentHeight) {
  const activationHeight = numberValue(value);
  return activationHeight > 0 && activationHeight <= currentHeight;
}

function isNodePauseActive(mimirByKey, currentHeight) {
  const pauseUntil = numberValue(mimirByKey.get('NODEPAUSECHAINGLOBAL'));
  return currentHeight > 0 && pauseUntil >= currentHeight;
}

function isFullChainHaltActive(chain, mimirByKey, currentHeight) {
  return Boolean(
    isHeightMimirActive(mimirByKey.get('HALTCHAINGLOBAL'), currentHeight) ||
    isNodePauseActive(mimirByKey, currentHeight) ||
    isHeightMimirActive(mimirByKey.get(`HALT${chain}CHAIN`), currentHeight) ||
    isHeightMimirActive(mimirByKey.get(`SOLVENCYHALT${chain}CHAIN`), currentHeight)
  );
}

function isSigningHalted(chain, mimirByKey, currentHeight) {
  return Boolean(
    isFullChainHaltActive(chain, mimirByKey, currentHeight) ||
    isHeightMimirActive(mimirByKey.get('HALTSIGNING'), currentHeight) ||
    isHeightMimirActive(mimirByKey.get(`HALTSIGNING${chain}`), currentHeight)
  );
}

function isTradingHalted(chain, mimirByKey, currentHeight, inboundByChain) {
  const inbound = inboundByChain.get(chain);
  return Boolean(
    inbound?.halted ||
    inbound?.global_trading_paused ||
    inbound?.chain_trading_paused ||
    isFullChainHaltActive(chain, mimirByKey, currentHeight) ||
    isHeightMimirActive(mimirByKey.get('HALTTRADING'), currentHeight) ||
    isHeightMimirActive(mimirByKey.get(`HALT${chain}TRADING`), currentHeight)
  );
}

function chainFromAsset(asset) {
  return String(asset || '').split(/[.~]/, 1)[0].toUpperCase();
}

function assetTicker(asset) {
  const layerOne = String(asset || '').split(/[.~]/).slice(1).join('.') || String(asset || '');
  return layerOne.split('-')[0] || layerOne;
}

function paymentKey(chain, toAddress, coin) {
  if (!chain || !toAddress || !coin?.asset || coin?.amount == null) return '';
  return [
    String(chain).toUpperCase(),
    String(toAddress),
    String(coin.asset).toUpperCase(),
    String(coin.amount)
  ].join('|');
}

function outstandingObligations(status) {
  const remainingByKey = new Map();
  const plannedByKey = new Map();

  for (const planned of status?.planned_out_txs || []) {
    const key = paymentKey(planned.chain, planned.to_address, planned.coin);
    if (!key) continue;
    remainingByKey.set(key, (remainingByKey.get(key) || 0) + 1);
    if (!plannedByKey.has(key)) plannedByKey.set(key, planned);
  }

  for (const outbound of status?.out_txs || []) {
    for (const coin of outbound?.coins || []) {
      const key = paymentKey(outbound.chain, outbound.to_address, coin);
      const remaining = remainingByKey.get(key) || 0;
      if (remaining > 0) remainingByKey.set(key, remaining - 1);
    }
  }

  return { remainingByKey, plannedByKey };
}

function hasRealOutboundHash(value) {
  const hash = String(value || '').trim();
  return Boolean(hash && !/^0+$/.test(hash));
}

function statusFor(statusByHash, hash) {
  return statusByHash instanceof Map ? statusByHash.get(hash) : statusByHash?.[hash];
}

function buildOutstandingOutboundRows({
  queue,
  queueStage,
  statusByHash,
  mimirByKey,
  currentHeight,
  signingGraceBlocks
}) {
  const rows = [];

  for (const item of queue || []) {
    const txId = String(item?.in_hash || '');
    const chain = String(item?.chain || '').toUpperCase();
    const status = statusFor(statusByHash, txId);
    const signedStage = status?.stages?.outbound_signed;
    if (!txId || !chain || !status || !signedStage) continue;
    if (status?.stages?.inbound_finalised?.completed !== true) continue;
    if (signedStage.completed || hasRealOutboundHash(item.out_hash)) continue;

    const scheduledHeight = numberValue(signedStage.scheduled_outbound_height);
    const overdueBlocks = scheduledHeight > 0 && currentHeight > 0
      ? Math.max(0, currentHeight - scheduledHeight)
      : numberValue(signedStage.blocks_since_scheduled);
    if (overdueBlocks <= signingGraceBlocks) continue;

    const key = paymentKey(chain, item.to_address, item.coin);
    const { remainingByKey, plannedByKey } = outstandingObligations(status);
    if (!key || (remainingByKey.get(key) || 0) <= 0) continue;

    const planned = plannedByKey.get(key);
    rows.push({
      tx_id: txId,
      stage: queueStage,
      stage_label: planned?.refund ? 'Refund signing' : 'Outbound signing',
      chain,
      asset: String(item.coin?.asset || ''),
      asset_ticker: assetTicker(item.coin?.asset),
      amount: String(item.coin?.amount || '0'),
      destination: String(item.to_address || ''),
      scheduled_height: scheduledHeight,
      overdue_blocks: overdueBlocks,
      retry_height: numberValue(item.height),
      completed_outbounds: (status.out_txs || []).length,
      refund: Boolean(planned?.refund),
      ...(isSigningHalted(chain, mimirByKey, currentHeight)
        ? { exclusion_reason: 'active_signing_halt' }
        : {})
    });
  }

  return rows;
}

function buildStalledStreamingRows({
  streamingSwaps,
  limitSwapIds,
  mimirByKey,
  constants,
  currentHeight,
  inboundByChain
}) {
  const streamingPaused = configValue(
    mimirByKey,
    constants,
    'STREAMINGSWAPPAUSE',
    'StreamingSwapPause',
    0
  ) > 0;
  if (streamingPaused) return [];

  return (streamingSwaps || []).flatMap((swap) => {
    const txId = String(swap?.tx_id || '');
    const sourceChain = chainFromAsset(swap?.source_asset);
    const targetChain = chainFromAsset(swap?.target_asset);
    const quantity = numberValue(swap?.quantity);
    const count = numberValue(swap?.count);
    const interval = Math.max(1, numberValue(swap?.interval));
    const lastHeight = numberValue(swap?.last_height);
    if (!txId || limitSwapIds.has(txId) || quantity <= 0 || count >= quantity || lastHeight <= 0) {
      return [];
    }
    if (
      isTradingHalted(sourceChain, mimirByKey, currentHeight, inboundByChain) ||
      isTradingHalted(targetChain, mimirByKey, currentHeight, inboundByChain)
    ) {
      return [];
    }

    const overdueBlocks = Math.max(0, currentHeight - lastHeight);
    const progressGraceBlocks = Math.max(3 * interval, MARKET_SWAP_GRACE_BLOCKS);
    if (overdueBlocks <= progressGraceBlocks) return [];

    return [{
      tx_id: txId,
      stage: 'streaming_swap',
      stage_label: 'Streaming swap',
      chain: targetChain,
      asset: String(swap.target_asset || ''),
      asset_ticker: assetTicker(swap.target_asset),
      amount: String(swap.trade_target || '0'),
      destination: String(swap.destination || ''),
      scheduled_height: lastHeight + interval,
      overdue_blocks: overdueBlocks,
      retry_height: 0,
      completed_outbounds: 0,
      progress: { count, quantity, interval }
    }];
  });
}

function buildStalledMarketRows({
  swapQueue,
  streamingIds,
  statusByHash,
  detailsByHash,
  mimirByKey,
  currentHeight,
  inboundByChain
}) {
  return (swapQueue || []).flatMap((swap) => {
    const txId = String(swap?.tx?.id || '');
    if (!txId || swap?.swap_type === 'limit' || streamingIds.has(txId)) return [];

    const status = statusFor(statusByHash, txId);
    const details = statusFor(detailsByHash, txId);
    const sourceChain = chainFromAsset(swap?.tx?.coins?.[0]?.asset);
    const targetChain = chainFromAsset(swap?.target_asset);
    if (!status || !details || status?.stages?.inbound_finalised?.completed !== true) return [];
    if (status?.stages?.swap_status?.pending !== true || (status.out_txs || []).length > 0) return [];
    if (
      isTradingHalted(sourceChain, mimirByKey, currentHeight, inboundByChain) ||
      isTradingHalted(targetChain, mimirByKey, currentHeight, inboundByChain)
    ) {
      return [];
    }

    const consensusHeight = numberValue(details.consensus_height);
    const overdueBlocks = consensusHeight > 0 ? currentHeight - consensusHeight : 0;
    if (overdueBlocks <= MARKET_SWAP_GRACE_BLOCKS) return [];

    return [{
      tx_id: txId,
      stage: 'market_swap',
      stage_label: 'Market swap',
      chain: targetChain,
      asset: String(swap.target_asset || ''),
      asset_ticker: assetTicker(swap.target_asset),
      amount: String(swap.trade_target || '0'),
      destination: String(swap.destination || ''),
      scheduled_height: consensusHeight,
      overdue_blocks: overdueBlocks,
      retry_height: 0,
      completed_outbounds: 0
    }];
  });
}

export function classifyStuckTransactions({
  outboundQueue = [],
  scheduledQueue = [],
  swapQueue = [],
  streamingSwaps = [],
  statuses = new Map(),
  details = new Map(),
  mimir = {},
  constants = {},
  lastBlocks = [],
  inboundAddresses = []
} = {}) {
  const currentHeight = extractThorHeight(lastBlocks);
  const mimirByKey = mimirMap(mimir);
  const inboundByChain = new Map(
    (inboundAddresses || []).map((row) => [String(row?.chain || '').toUpperCase(), row])
  );
  const signingGraceBlocks = (
    configValue(mimirByKey, constants, 'SIGNINGTRANSACTIONPERIOD', 'SigningTransactionPeriod', 300) +
    configValue(mimirByKey, constants, 'OBSERVATIONDELAYFLEXIBILITY', 'ObservationDelayFlexibility', 10)
  );
  const limitSwapIds = new Set(
    (swapQueue || []).filter((swap) => swap?.swap_type === 'limit').map((swap) => String(swap?.tx?.id || ''))
  );
  const streamingIds = new Set((streamingSwaps || []).map((swap) => String(swap?.tx_id || '')));

  const rows = [
    ...buildOutstandingOutboundRows({
      queue: outboundQueue,
      queueStage: 'outbound_signing',
      statusByHash: statuses,
      mimirByKey,
      currentHeight,
      signingGraceBlocks
    }),
    ...buildOutstandingOutboundRows({
      queue: scheduledQueue,
      queueStage: 'scheduled_outbound',
      statusByHash: statuses,
      mimirByKey,
      currentHeight,
      signingGraceBlocks
    }),
    ...buildStalledStreamingRows({
      streamingSwaps,
      limitSwapIds,
      mimirByKey,
      constants,
      currentHeight,
      inboundByChain
    }),
    ...buildStalledMarketRows({
      swapQueue,
      streamingIds,
      statusByHash: statuses,
      detailsByHash: details,
      mimirByKey,
      currentHeight,
      inboundByChain
    })
  ];

  const unique = new Map();
  for (const row of rows) {
    const key = `${row.tx_id}:${row.stage}:${row.chain}:${row.asset}:${row.amount}:${row.destination}`;
    const previous = unique.get(key);
    if (!previous || row.overdue_blocks > previous.overdue_blocks) unique.set(key, row);
  }

  const sortedRows = [...unique.values()].sort((left, right) => (
    right.overdue_blocks - left.overdue_blocks || left.tx_id.localeCompare(right.tx_id)
  ));

  return {
    currentHeight,
    signingGraceBlocks,
    transactions: sortedRows.filter((row) => !row.exclusion_reason),
    haltedTransactions: sortedRows.filter((row) => row.exclusion_reason === 'active_signing_halt')
  };
}

async function fetchByHash(hashes, endpoint, fetcher) {
  const uniqueHashes = [...new Set(hashes.filter(Boolean))];
  const values = new Map();
  const failures = [];
  let cursor = 0;
  let rateLimitAbortError = null;

  async function worker() {
    while (cursor < uniqueHashes.length) {
      if (rateLimitAbortError) return;
      const hash = uniqueHashes[cursor];
      cursor += 1;
      try {
        values.set(hash, await fetcher(`${endpoint}/${encodeURIComponent(hash)}`));
      } catch (error) {
        failures.push({ tx_id: hash, error: error.message || String(error) });
        if (error instanceof ProviderCooldownError || error?.name === 'ProviderCooldownError' || isProviderRateLimitError(error)) {
          rateLimitAbortError = error;
          return;
        }
      }
    }
  }

  const workerCount = Math.min(STATUS_CONCURRENCY, uniqueHashes.length);
  await Promise.all(Array.from({ length: workerCount }, () => worker()));
  if (rateLimitAbortError) {
    const seenFailed = new Set(failures.map((item) => item.tx_id));
    for (const hash of uniqueHashes) {
      if (!values.has(hash) && !seenFailed.has(hash)) {
        failures.push({ tx_id: hash, error: rateLimitAbortError.message || String(rateLimitAbortError) });
      }
    }
  }
  return { values, failures, rateLimited: Boolean(rateLimitAbortError) };
}

function lookupFingerprint(value) {
  return createHash('sha256').update(JSON.stringify(value ?? null)).digest('base64url');
}

async function loadLookupCache(client, lookupType, fingerprints) {
  const values = new Map();
  const missing = [];
  if (!client?.query || fingerprints.size === 0) {
    return { values, missing: [...fingerprints.keys()] };
  }
  const hashes = [...fingerprints.keys()];
  const { rows } = await client.query(
    `select tx_id, queue_fingerprint, payload_json
     from stuck_transaction_lookup_cache
     where lookup_type = $1
       and tx_id = any($2::text[])`,
    [lookupType, hashes]
  );
  const byHash = new Map(rows.map((row) => [String(row.tx_id), row]));
  for (const hash of hashes) {
    const row = byHash.get(hash);
    if (row && row.queue_fingerprint === fingerprints.get(hash)) {
      values.set(hash, row.payload_json);
    } else {
      missing.push(hash);
    }
  }
  return { values, missing };
}

async function saveLookupCache(client, lookupType, fingerprints, values) {
  if (!client?.query || values.size === 0) return;
  const rows = [...values].map(([txId, payload]) => ({
    tx_id: txId,
    lookup_type: lookupType,
    queue_fingerprint: fingerprints.get(txId),
    payload_json: payload
  }));
  await client.query(
    `insert into stuck_transaction_lookup_cache (
       tx_id, lookup_type, queue_fingerprint, payload_json, fetched_at, updated_at
     )
     select row.tx_id, row.lookup_type, row.queue_fingerprint, row.payload_json, now(), now()
     from jsonb_to_recordset($1::jsonb) as row(
       tx_id text,
       lookup_type text,
       queue_fingerprint text,
       payload_json jsonb
     )
     on conflict (tx_id, lookup_type)
     do update set
       queue_fingerprint = excluded.queue_fingerprint,
       payload_json = excluded.payload_json,
       fetched_at = now(),
       updated_at = now()`,
    [JSON.stringify(rows)]
  );
}

async function loadIncrementalLookups(client, lookupType, hashes, fingerprints, endpoint, fetcher, options = {}) {
  const cached = await loadLookupCache(client, lookupType, fingerprints);
  const maxPerRun = Number(options.maxLookupsPerRun) > 0
    ? Math.trunc(Number(options.maxLookupsPerRun))
    : DEFAULT_MAX_LOOKUPS_PER_RUN;
  const toFetch = cached.missing.slice(0, maxPerRun);
  const deferred = cached.missing.slice(maxPerRun);
  const fetched = await fetchByHash(toFetch, endpoint, fetcher);
  await saveLookupCache(client, lookupType, fingerprints, fetched.values);
  const failures = [
    ...fetched.failures,
    ...deferred.map((txId) => ({
      tx_id: txId,
      error: `Deferred ${lookupType} lookup to next scan cycle (per-run budget ${maxPerRun})`
    }))
  ];
  return {
    values: new Map([...cached.values, ...fetched.values]),
    failures,
    fetched: fetched.values.size,
    reused: cached.values.size,
    deferred: deferred.length,
    rateLimited: Boolean(fetched.rateLimited)
  };
}

// THORNode reassigns overdue outbounds about every block, changing only these
// fields; the transaction's status has not moved, so they must not refetch it.
function withoutRescheduleFields(row) {
  if (!row || typeof row !== 'object') return row;
  const { height, vault_pub_key, vault_pub_key_eddsa, gas_rate, max_gas, ...obligation } = row;
  return obligation;
}

function sortCanonicalRows(rows) {
  return [...rows].sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)));
}

function buildStatusFingerprints(hashes, outboundQueue, scheduledQueue, swapQueue) {
  const groupByHash = (rows, keyOf) => {
    const grouped = new Map();
    for (const row of rows) {
      const hash = String(keyOf(row) || '');
      if (!hash) continue;
      if (!grouped.has(hash)) grouped.set(hash, []);
      grouped.get(hash).push(row);
    }
    return grouped;
  };
  const outboundByHash = groupByHash(outboundQueue, (row) => row?.in_hash);
  const scheduledByHash = groupByHash(scheduledQueue, (row) => row?.in_hash);
  const swapsByHash = groupByHash(swapQueue, (row) => row?.tx?.id);
  return new Map(hashes.map((hash) => [hash, lookupFingerprint({
    outbound: sortCanonicalRows((outboundByHash.get(hash) || []).map(withoutRescheduleFields)),
    scheduled: sortCanonicalRows((scheduledByHash.get(hash) || []).map(withoutRescheduleFields)),
    swaps: sortCanonicalRows(swapsByHash.get(hash) || [])
  })]));
}

async function loadCachedSwapQueue(client, nowMs, ttlMs) {
  if (!client?.query || ttlMs <= 0) return null;
  try {
    const { rows } = await client.query(
      `select payload_json, fetched_at
       from stuck_transaction_lookup_cache
       where lookup_type = 'swap_queue'
         and tx_id = $1`,
      [SWAP_QUEUE_CACHE_KEY]
    );
    const row = rows?.[0];
    if (!row?.payload_json || !row?.fetched_at) return null;
    const fetchedMs = row.fetched_at instanceof Date
      ? row.fetched_at.getTime()
      : Date.parse(String(row.fetched_at));
    const ageMs = nowMs - fetchedMs;
    if (!Number.isFinite(fetchedMs) || ageMs < -30_000 || ageMs >= ttlMs) {
      return null;
    }
    const summary = row.payload_json;
    if (!Array.isArray(summary.limitSwapIds) || !Array.isArray(summary.marketSwaps)) return null;
    return [
      ...summary.limitSwapIds.map((id) => ({ tx: { id }, swap_type: 'limit' })),
      ...summary.marketSwaps
    ];
  } catch {
    return null;
  }
}

async function saveCachedSwapQueue(client, swapQueue) {
  if (!client?.query || !Array.isArray(swapQueue)) return;
  const limitSwapIds = [];
  const marketSwaps = [];
  for (const swap of swapQueue) {
    const id = String(swap?.tx?.id || '');
    if (!id) continue;
    if (swap?.swap_type === 'limit') limitSwapIds.push(id);
    else marketSwaps.push(swap);
  }
  const payload = { limitSwapIds, marketSwaps };
  try {
    await saveLookupCache(
      client,
      'swap_queue',
      new Map([[SWAP_QUEUE_CACHE_KEY, lookupFingerprint(payload)]]),
      new Map([[SWAP_QUEUE_CACHE_KEY, payload]])
    );
  } catch {
    // Cache write failure is non-fatal.
  }
}

async function filterTransientOutboundHashes({
  client,
  outboundItems,
  currentHeight,
  mimirByKey,
  signingGraceBlocks
}) {
  const byHash = new Map();
  for (const item of outboundItems) {
    const hash = String(item?.in_hash || '');
    if (!hasRealOutboundHash(hash) || hasRealOutboundHash(item?.out_hash)) continue;
    const itemHeight = numberValue(item?.height);
    const chain = String(item?.chain || '').toUpperCase();
    const existing = byHash.get(hash);
    const hasHeight = currentHeight > 0 && itemHeight > 0;
    const ageBlocks = hasHeight ? (currentHeight - itemHeight) : Infinity;
    if (!existing) {
      byHash.set(hash, {
        hasValidHeight: hasHeight,
        maxAgeBlocks: ageBlocks,
        allChainsHalted: isSigningHalted(chain, mimirByKey, currentHeight)
      });
    } else {
      existing.hasValidHeight = existing.hasValidHeight && hasHeight;
      existing.maxAgeBlocks = Math.max(existing.maxAgeBlocks, ageBlocks);
      existing.allChainsHalted = existing.allChainsHalted && isSigningHalted(chain, mimirByKey, currentHeight);
    }
  }

  const allHashes = [...byHash.keys()];
  if (!client?.query || allHashes.length === 0) {
    return allHashes;
  }

  const seenHeightByHash = new Map();
  const cachedStatusHashes = new Set();
  try {
    const { rows } = await client.query(
      `select tx_id, lookup_type, payload_json
       from stuck_transaction_lookup_cache
       where lookup_type in ('seen', 'status')
         and tx_id = any($1::text[])`,
      [allHashes]
    );
    for (const row of rows || []) {
      const hash = String(row?.tx_id || '');
      if (!hash) continue;
      if (row.lookup_type === 'status') {
        cachedStatusHashes.add(hash);
      } else if (row.lookup_type === 'seen') {
        const h = numberValue(row?.payload_json?.first_seen_height);
        if (h > 0) seenHeightByHash.set(hash, h);
      }
    }
  } catch {
    return allHashes;
  }

  const immediate = [];
  const newlySeen = new Map();
  const newlySeenFingerprints = new Map();

  for (const [hash, meta] of byHash.entries()) {
    // Already-cached status lookups cost zero upstream API calls and prevent
    // flicker when THORNode reschedules an overdue outbound to a fresh height.
    if (cachedStatusHashes.has(hash)) {
      immediate.push(hash);
      continue;
    }

    const firstSeenHeight = seenHeightByHash.get(hash);
    if (firstSeenHeight) {
      const observedAgeBlocks = Math.max(0, currentHeight - firstSeenHeight);
      if (observedAgeBlocks <= 0) continue;
      // On a signing-halted chain, newly seen outbounds cannot become overdue
      // (haltedTransactions) until they age past signingGraceBlocks (~31 min).
      if (meta.allChainsHalted && observedAgeBlocks <= signingGraceBlocks) {
        continue;
      }
      immediate.push(hash);
      continue;
    }

    if (meta.hasValidHeight && meta.maxAgeBlocks <= TRANSIENT_OUTBOUND_MAX_AGE_BLOCKS) {
      const payload = { first_seen_height: currentHeight };
      newlySeen.set(hash, payload);
      newlySeenFingerprints.set(hash, lookupFingerprint(payload));
      continue;
    }

    immediate.push(hash);
  }

  if (newlySeen.size > 0) {
    try {
      await saveLookupCache(client, 'seen', newlySeenFingerprints, newlySeen);
    } catch {
      // Non-fatal; next scan will re-evaluate.
    }
  }

  return immediate;
}

function buildDetailsFingerprints(hashes, swapQueue) {
  const swapsByHash = new Map(
    swapQueue.map((row) => [String(row?.tx?.id || ''), row])
  );
  return new Map(hashes.map((hash) => [
    hash,
    lookupFingerprint(swapsByHash.get(hash) || null)
  ]));
}

export async function fetchSwapQueue(fetcher = fetchThorchain) {
  const swaps = new Map();
  let offset = 0;
  let limit = SWAP_QUEUE_PAGE_SIZE;
  const canShrink = (error) => isProviderPayloadSizeError(error)
    && !(Number(error?.retryAfterSeconds) > 0);

  for (let page = 0; page < MAX_SWAP_QUEUE_PAGES; page += 1) {
    let payload;
    // Stop provider fallback for a size error so the smaller query can use the
    // same healthy provider instead of silently switching data sources.
    while (true) {
      try {
        payload = await fetcher(`/thorchain/queue/swap/paginated?offset=${offset}&limit=${limit}`, {
          shouldStop: canShrink
        });
        break;
      } catch (error) {
        if (!canShrink(error) || limit === 1) throw error;
        limit = Math.max(1, Math.floor(limit / 2));
      }
    }

    const rows = payload?.swap_queue;
    const pagination = payload?.pagination;
    if (!Array.isArray(rows)) throw new Error('Invalid swap queue response');
    // Older empty-queue responses omitted pagination entirely.
    if (!pagination && offset === 0 && rows.length === 0) return [];
    const pageOffset = Number(pagination?.offset);
    const pageLimit = Number(pagination?.limit);
    const total = Number(pagination?.total);
    if (!Number.isSafeInteger(pageOffset) || pageOffset !== offset
      || !Number.isSafeInteger(pageLimit) || pageLimit < 1 || pageLimit > limit
      || !Number.isSafeInteger(total) || total < 0
      || typeof pagination?.has_next !== 'boolean'
      || rows.length !== Math.min(pageLimit, Math.max(0, total - offset))
      || pagination.has_next !== (offset + rows.length < total)) {
      throw new Error(`Invalid swap queue pagination at offset ${offset}`);
    }

    const previousSize = swaps.size;
    for (const row of rows) {
      if (!row?.tx?.id) throw new Error(`Invalid swap queue entry at offset ${offset}`);
      // An advancing queue can repeat an entry across offsets. Keep its newest
      // representation while preserving distinct swap legs for the same tx.
      const key = JSON.stringify([row.tx.id, row.swap_type, row.target_asset, row.destination]);
      swaps.set(key, row);
    }
    if (!pagination.has_next) return [...swaps.values()];
    if (rows.length === 0 || swaps.size === previousSize) {
      throw new Error(`Swap queue pagination made no progress at offset ${offset}`);
    }
    offset += rows.length;
    limit = pageLimit;
  }

  // A failed scan preserves the last successful snapshot rather than publishing
  // a truncated queue as a complete scan with no stuck transactions.
  throw new Error(`Swap queue scan exceeded ${MAX_SWAP_QUEUE_PAGES} pages`);
}

export async function buildStuckTransactionSnapshot(fetcher = fetchThorchain, options = {}) {
  const nowMs = typeof options.now === 'function' ? options.now() : Date.now();
  let coreSnapshot = options.coreSnapshot || null;
  let core = coreSnapshot?.payload || coreSnapshot || null;
  if (!core && options.client) {
    coreSnapshot = await (options.getThorNodeCoreSnapshot || getThorNodeCoreSnapshot)({
      client: options.client,
      allowStale: true,
      cache: false
    });
    core = coreSnapshot?.payload || null;
  }
  if (core && isThorNodeCoreSnapshotStale(coreSnapshot, [
    'lastblock', 'mimir', 'constants', 'inbound_addresses'
  ])) {
    throw new Error('Durable THORNode core snapshot is stale');
  }

  // Reuse fresh status-in-flight:v1 queues when available (zero duplicate upstream calls).
  let sharedInFlight = null;
  if (!options.disableInFlightReuse && (options.getStatusInFlight || options.client?.query)) {
    try {
      const record = await (options.getStatusInFlight
        || (() => getStatusInFlightReadModel({ client: options.client, allowStale: true, cache: false })))();
      const payload = record?.payload || record || null;
      const asOfMs = Date.parse(String(payload?.as_of || ''));
      const ageMs = nowMs - asOfMs;
      const warnings = Array.isArray(payload?.warnings) ? payload.warnings : [];
      const hasWarning = (key) => warnings.some((entry) => String(entry || '').startsWith(`${key}:`));
      const validQueue = (key) => (
        Array.isArray(payload?.raw?.[key])
        || (payload?.raw?.[key] === null && !hasWarning(key))
      );
      if (
        payload?.raw
        && Number.isFinite(asOfMs)
        && ageMs >= -30_000
        && ageMs <= SHARED_IN_FLIGHT_MAX_AGE_MS
        && validQueue('outboundQueue')
        && validQueue('scheduledOutbounds')
        && validQueue('streamingSwaps')
      ) {
        sharedInFlight = payload.raw;
      }
    } catch {
      sharedInFlight = null;
    }
  }

  const swapQueueCacheTtlMs = options.disableSwapQueueCache
    ? 0
    : (Number.isFinite(Number(options.swapQueueCacheTtlMs))
      ? Math.max(0, Number(options.swapQueueCacheTtlMs))
      : SWAP_QUEUE_CACHE_TTL_MS);
  const cachedSwapQueue = options.client?.query && swapQueueCacheTtlMs > 0
    ? await loadCachedSwapQueue(options.client, nowMs, swapQueueCacheTtlMs)
    : null;

  const [
    outboundQueueRaw,
    scheduledQueueRaw,
    swapQueue,
    streamingSwapsRaw
  ] = await Promise.all([
    sharedInFlight ? Promise.resolve(sharedInFlight.outboundQueue) : fetcher('/thorchain/queue/outbound'),
    sharedInFlight ? Promise.resolve(sharedInFlight.scheduledOutbounds) : fetcher('/thorchain/queue/scheduled'),
    cachedSwapQueue ? Promise.resolve(cachedSwapQueue) : fetchSwapQueue(fetcher),
    sharedInFlight ? Promise.resolve(sharedInFlight.streamingSwaps) : fetcher('/thorchain/swaps/streaming')
  ]);
  if (!cachedSwapQueue && options.client?.query && swapQueueCacheTtlMs > 0) {
    await saveCachedSwapQueue(options.client, swapQueue);
  }
  const [lastBlocks, mimir, constants, inboundAddresses] = core
    ? [core.lastblock, core.mimir, core.constants, core.inbound_addresses]
    : await Promise.all([
        fetcher('/thorchain/lastblock'),
        fetcher('/thorchain/mimir'),
        fetcher('/thorchain/constants'),
        fetcher('/thorchain/inbound_addresses')
      ]);

  const currentHeight = extractThorHeight(lastBlocks);
  const mimirByKey = mimirMap(mimir);
  const signingGraceBlocks = (
    configValue(mimirByKey, constants, 'SIGNINGTRANSACTIONPERIOD', 'SigningTransactionPeriod', 300) +
    configValue(mimirByKey, constants, 'OBSERVATIONDELAYFLEXIBILITY', 'ObservationDelayFlexibility', 10)
  );

  const outboundQueue = Array.isArray(outboundQueueRaw) ? outboundQueueRaw : [];
  const scheduledQueue = Array.isArray(scheduledQueueRaw) ? scheduledQueueRaw : [];
  const streamingSwaps = Array.isArray(streamingSwapsRaw) ? streamingSwapsRaw : [];
  const streamingIds = new Set(streamingSwaps.map((swap) => String(swap?.tx_id || '')));
  const marketSwapIds = swapQueue
    .filter((swap) => swap?.swap_type !== 'limit' && !streamingIds.has(String(swap?.tx?.id || '')))
    .map((swap) => String(swap?.tx?.id || ''))
    .filter(Boolean);

  // Only inspect real user outbounds that could plausibly be overdue:
  // - Exclude zero-hash internal outbounds (MIGRATE/CONSOLIDATE/RAGNAROK) and already-signed items.
  // - Exclude future/within-window scheduled outbounds waiting on normal security delay.
  // - Defer brand-new transient outboundQueue items until seen across scans (or >signingGraceBlocks on halted chains).
  const outboundHashes = await filterTransientOutboundHashes({
    client: options.client,
    outboundItems: outboundQueue,
    currentHeight,
    mimirByKey,
    signingGraceBlocks
  });
  const scheduledHashes = scheduledQueue
    .filter((item) => {
      if (!hasRealOutboundHash(item?.in_hash) || hasRealOutboundHash(item?.out_hash)) return false;
      const scheduledHeight = numberValue(item?.height);
      if (scheduledHeight > 0 && currentHeight > 0 && (currentHeight - scheduledHeight) <= signingGraceBlocks) {
        return false;
      }
      return true;
    })
    .map((item) => String(item.in_hash));
  const statusHashes = [...new Set([...outboundHashes, ...scheduledHashes, ...marketSwapIds])];

  const statusFingerprints = buildStatusFingerprints(
    statusHashes,
    outboundQueue,
    scheduledQueue,
    swapQueue
  );
  const detailsFingerprints = buildDetailsFingerprints(marketSwapIds, swapQueue);
  const lookupOptions = { maxLookupsPerRun: options.maxLookupsPerRun };
  const statusResult = await loadIncrementalLookups(
    options.client,
    'status',
    statusHashes,
    statusFingerprints,
    '/thorchain/tx/status',
    fetcher,
    lookupOptions
  );
  const detailsResult = statusResult.rateLimited
    ? {
      values: new Map(),
      failures: marketSwapIds.map((txId) => ({
        tx_id: txId,
        error: 'Skipped details lookup after provider rate limit'
      })),
      fetched: 0,
      reused: 0,
      deferred: 0,
      rateLimited: true
    }
    : await loadIncrementalLookups(
      options.client,
      'details',
      marketSwapIds,
      detailsFingerprints,
      '/thorchain/tx/details',
      fetcher,
      lookupOptions
    );
  if (options.client?.query) {
    await options.client.query(
      `delete from stuck_transaction_lookup_cache
       where updated_at < now() - interval '24 hours'`
    ).catch(() => {});
  }
  const classified = classifyStuckTransactions({
    outboundQueue,
    scheduledQueue,
    swapQueue,
    streamingSwaps,
    statuses: statusResult.values,
    details: detailsResult.values,
    mimir,
    constants,
    lastBlocks,
    inboundAddresses
  });
  const failures = [...statusResult.failures, ...detailsResult.failures];

  return {
    scanned_at: new Date().toISOString(),
    height: classified.currentHeight,
    transactions: classified.transactions,
    count: new Set(classified.transactions.map((row) => row.tx_id)).size,
    halted_transactions: classified.haltedTransactions,
    halted_count: new Set(classified.haltedTransactions.map((row) => row.tx_id)).size,
    criteria: {
      signing_grace_blocks: classified.signingGraceBlocks,
      market_swap_grace_blocks: MARKET_SWAP_GRACE_BLOCKS,
      streaming_progress_grace: 'max(3 × interval, 300 blocks)'
    },
    queues: {
      outbound: outboundQueue.length,
      scheduled: scheduledQueue.length,
      swaps: swapQueue.length,
      streaming: streamingSwaps.length
    },
    partial: failures.length > 0,
    failed_lookups: failures.length,
    lookups: {
      fetched: statusResult.fetched + detailsResult.fetched,
      reused: statusResult.reused + detailsResult.reused
    }
  };
}
