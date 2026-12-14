import {
  buildChurnTrackerModel,
  decodeKeygenBlockAbciResponse,
  decodeTxOutAbciResponse,
  encodeKeygenStoreKeyHex,
  encodeTxOutStoreKeyHex,
  parseMsgTssPoolTxSearchResults,
  parseTssKeygenTxSearchResults,
  resolveChurnConfig
} from '../../../shared/status/churn-tracker.js';
import { RPC_PUBLIC_URLS } from '../../../shared/thorchain-providers.js';
import { booneToolsApi } from '../api/boonetools.js';
import { browserProviderHeaders, requestFromProviders } from '../api/provider.js';
import { thornode } from '../api/thornode.js';

export async function fetchNetworkSnapshot(options = {}) {
  return booneToolsApi.get('/network-snapshot', {
    forceRefresh: options.forceRefresh,
    query: options.forceRefresh ? { refresh: 1 } : undefined,
    errorMessage: ({ response }) => `Network snapshot failed (${response.status})`,
    challengeMessage: 'Network snapshot backend returned a challenge response'
  });
}

export async function fetchStatusDashboard(options = {}) {
  return booneToolsApi.get('/status-dashboard', {
    cache: options.forceRefresh ? 'no-cache' : undefined,
    errorMessage: ({ response }) => `Status dashboard failed (${response.status})`,
    challengeMessage: 'Status dashboard backend returned a challenge response'
  });
}

export async function fetchStatusLive(options = {}) {
  return booneToolsApi.get('/status-live', {
    cache: options.revalidate ? 'no-cache' : undefined,
    errorMessage: ({ response }) => `Live status failed (${response.status})`,
    challengeMessage: 'Live status backend returned a challenge response'
  });
}

export async function fetchBlockIntervals(options = {}) {
  return booneToolsApi.get('/block-production', {
    cache: 'no-store',
    query: {
      hours: options.hours || 24,
      after_height: options.afterHeight || undefined,
      limit: options.limit || undefined
    },
    signal: options.signal,
    errorMessage: ({ response }) => `Block interval history failed (${response.status})`,
    challengeMessage: 'Block interval backend returned a challenge response'
  });
}

export async function fetchStuckTransactions(options = {}) {
  return booneToolsApi.get('/stuck-transactions', {
    forceRefresh: options.forceRefresh,
    errorMessage: ({ response }) => `Stuck transaction scan failed (${response.status})`,
    challengeMessage: 'Stuck transaction backend returned a challenge response'
  });
}

const IN_FLIGHT_LIMIT_SWAPS_PAGE_SIZE = 200;

async function fetchStatusInFlightDirect(options = {}) {
  const fetchOptions = {
    cache: !(options.forceRefresh || options.revalidate),
    timeoutMs: 12_000
  };
  const coreOptions = {
    cache: !options.forceRefresh,
    timeoutMs: 12_000
  };

  /** @type {Array<{ key: string, run: () => Promise<any> }>} */
  const requests = [
    { key: 'queueSummary', run: () => thornode.fetch('/thorchain/queue', fetchOptions) },
    { key: 'streamingSwaps', run: () => thornode.fetch('/thorchain/swaps/streaming', fetchOptions) },
    { key: 'limitSwaps', run: () => thornode.fetch(`/thorchain/queue/limit_swaps?limit=${IN_FLIGHT_LIMIT_SWAPS_PAGE_SIZE}&offset=0`, fetchOptions) },
    { key: 'outboundQueue', run: () => thornode.fetch('/thorchain/queue/outbound', fetchOptions) },
    { key: 'scheduledOutbounds', run: () => thornode.fetch('/thorchain/queue/scheduled', fetchOptions) },
    { key: 'blameNodes', run: () => thornode.fetch('/thorchain/blame/nodes', fetchOptions) },
    { key: 'tradeUnits', run: () => thornode.fetch('/thorchain/trade/units', fetchOptions) },
    { key: 'mimir', run: () => thornode.fetch('/thorchain/mimir', coreOptions) },
    { key: 'inboundAddresses', run: () => thornode.fetch('/thorchain/inbound_addresses', coreOptions) },
    { key: 'pools', run: () => thornode.fetch('/thorchain/pools', coreOptions) },
    { key: 'network', run: () => thornode.fetch('/thorchain/network', coreOptions) }
  ];

  const settled = await Promise.allSettled(requests.map((req) => req.run()));

  /** @type {Record<string, any>} */
  const raw = {};
  /** @type {string[]} */
  const warnings = [];
  let succeededCount = 0;

  settled.forEach((result, index) => {
    const { key } = requests[index];
    if (result.status === 'fulfilled') {
      raw[key] = result.value;
      succeededCount += 1;
    } else {
      raw[key] = null;
      warnings.push(`${key}: ${result.reason?.message || 'unavailable'}`);
    }
  });

  if (succeededCount === 0) {
    throw new Error('Unable to load live in-flight queue data from THORNode.');
  }

  // If there are more than 200 standing limit swaps, fetch one additional page cleanly.
  if (raw.limitSwaps?.pagination?.has_next && Array.isArray(raw.limitSwaps.limit_swaps)) {
    try {
      const page2 = await thornode.fetch(
        `/thorchain/queue/limit_swaps?limit=${IN_FLIGHT_LIMIT_SWAPS_PAGE_SIZE}&offset=${IN_FLIGHT_LIMIT_SWAPS_PAGE_SIZE}`,
        fetchOptions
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

  return {
    raw,
    warnings,
    fetchedAtMs: Date.now(),
    height: 0,
    stale: false,
    source: 'direct-fallback'
  };
}

/**
 * Fetch the shared per-block In-flight queue snapshot from BooneTools' backend
 * read-model cache (`/status-in-flight`, pushed via SSE `status-in-flight:v1`).
 *
 * Falls back transparently to direct THORNode reads ONLY if the target API
 * returns 404 (e.g. local dev pointed at a backend before rollout).
 *
 * @param {{ forceRefresh?: boolean, revalidate?: boolean }} [options]
 */
export async function fetchStatusInFlight(options = {}) {
  try {
    const payload = await booneToolsApi.get('/status-in-flight', {
      cache: options.revalidate || options.forceRefresh ? 'no-cache' : undefined,
      errorMessage: ({ response }) => `In-flight status failed (${response.status})`,
      challengeMessage: 'In-flight status backend returned a challenge response'
    });
    if (payload && typeof payload === 'object' && payload.raw && typeof payload.raw === 'object') {
      const parsedAt = Date.parse(String(payload.as_of || ''));
      return {
        raw: payload.raw,
        warnings: Array.isArray(payload.warnings) ? payload.warnings : [],
        fetchedAtMs: Number.isFinite(parsedAt) ? parsedAt : Date.now(),
        height: Number(payload.height) || 0,
        stale: Boolean(payload.stale),
        source: 'backend'
      };
    }
  } catch (err) {
    const status = Number(err?.status) || 0;
    if (status === 503) {
      throw Object.assign(err, { warming: true });
    }
    if (status === 404) {
      return fetchStatusInFlightDirect(options);
    }
    throw err;
  }

  return fetchStatusInFlightDirect(options);
}

const MAX_DIRECT_INIT_VAULT_LOOKUPS = 12;
const DIRECT_TSS_POOL_PAGE_SIZE = 100;
const MAX_DIRECT_TSS_POOL_PAGES = 3;
/** @type {Map<string, { pub_key: string, status_since: number, coins: Array<{ asset: string, amount: string }> } | null>} */
const directOriginVaultCache = new Map();
/** @type {Map<number, ReturnType<typeof decodeKeygenBlockAbciResponse>>} */
const directKeygenBlockCache = new Map();
/** @type {Map<string, ReturnType<typeof decodeTxOutAbciResponse>>} */
const directTxOutCache = new Map();

function directRpcBases() {
  return import.meta.env?.DEV ? ['/__rpc_primary'] : RPC_PUBLIC_URLS;
}

async function fetchDirectRpcTxSearch(eventKey, minHeight) {
  const params = new URLSearchParams({
    query: `"tx.height>=${minHeight} AND ${eventKey}.height EXISTS"`,
    prove: 'false',
    page: '1',
    per_page: '30',
    order_by: '"desc"'
  });
  return requestFromProviders({
    bases: directRpcBases(),
    path: `/tx_search?${params.toString()}`,
    responseType: 'json',
    timeoutMs: 10_000,
    headers: ({ base }) => browserProviderHeaders(base)
  });
}

async function fetchDirectRpcKeygenBlock(attemptHeight) {
  const cached = directKeygenBlockCache.get(attemptHeight);
  if (cached) return cached;
  const keyHex = encodeKeygenStoreKeyHex(attemptHeight);
  if (!keyHex) return null;
  const params = new URLSearchParams({
    path: '"store/thorchain/key"',
    data: `0x${keyHex}`
  });
  const payload = await requestFromProviders({
    bases: directRpcBases(),
    path: `/abci_query?${params.toString()}`,
    responseType: 'json',
    timeoutMs: 10_000,
    headers: ({ base }) => browserProviderHeaders(base)
  });
  const decoded = decodeKeygenBlockAbciResponse(payload);
  if (decoded) {
    directKeygenBlockCache.set(attemptHeight, decoded);
    if (directKeygenBlockCache.size > 6) {
      const oldest = directKeygenBlockCache.keys().next().value;
      if (oldest !== undefined) directKeygenBlockCache.delete(oldest);
    }
  }
  return decoded;
}

async function fetchDirectRpcTxOut(height, pendingCount) {
  const cacheKey = `${height}:${pendingCount}`;
  const cached = directTxOutCache.get(cacheKey);
  if (cached) return cached;
  const keyHex = encodeTxOutStoreKeyHex(height);
  if (!keyHex) return null;
  const params = new URLSearchParams({
    path: '"store/thorchain/key"',
    data: `0x${keyHex}`
  });
  const payload = await requestFromProviders({
    bases: directRpcBases(),
    path: `/abci_query?${params.toString()}`,
    responseType: 'json',
    timeoutMs: 10_000,
    headers: ({ base }) => browserProviderHeaders(base)
  });
  const decoded = decodeTxOutAbciResponse(payload);
  if (decoded) {
    directTxOutCache.set(cacheKey, decoded);
    if (directTxOutCache.size > 12) {
      const oldest = directTxOutCache.keys().next().value;
      if (oldest !== undefined) directTxOutCache.delete(oldest);
    }
  }
  return decoded;
}

async function fetchDirectRpcMsgTssPoolPage(attemptHeight, page = 1) {
  const params = new URLSearchParams({
    query: `"message.action='/types.MsgTssPool' AND tx.height>=${attemptHeight}"`,
    prove: 'false',
    page: String(page),
    per_page: String(DIRECT_TSS_POOL_PAGE_SIZE),
    order_by: '"asc"'
  });
  return requestFromProviders({
    bases: directRpcBases(),
    path: `/tx_search?${params.toString()}`,
    responseType: 'json',
    timeoutMs: 12_000,
    headers: ({ base }) => browserProviderHeaders(base)
  });
}

async function fetchStatusChurnDirect(options = {}) {
  const freshOptions = {
    coreSnapshot: false,
    cache: !(options.forceRefresh || options.revalidate),
    timeoutMs: 12_000
  };
  const sharedOptions = {
    coreSnapshot: false,
    cache: !options.forceRefresh,
    timeoutMs: 12_000
  };

  /** @type {Array<{ key: string, run: () => Promise<any> }>} */
  const baseRequests = [
    { key: 'network', run: () => thornode.fetch('/thorchain/network', freshOptions) },
    { key: 'vaults', run: () => thornode.fetch('/thorchain/vaults/asgard', freshOptions) },
    { key: 'nodes', run: () => thornode.fetch('/thorchain/nodes', freshOptions) },
    { key: 'mimir', run: () => thornode.fetch('/thorchain/mimir', sharedOptions) },
    { key: 'constants', run: () => thornode.fetch('/thorchain/constants', sharedOptions) },
    { key: 'pools', run: () => thornode.fetch('/thorchain/pools', sharedOptions) },
    { key: 'lastBlock', run: () => thornode.fetch('/thorchain/lastblock', freshOptions) }
  ];

  const settledBase = await Promise.allSettled(baseRequests.map((req) => req.run()));
  /** @type {Record<string, any>} */
  const raw = {};
  /** @type {string[]} */
  const warnings = [];
  let succeededCount = 0;

  settledBase.forEach((result, index) => {
    const { key } = baseRequests[index];
    if (result.status === 'fulfilled') {
      raw[key] = result.value;
      succeededCount += 1;
    } else {
      raw[key] = null;
      warnings.push(`${key}: ${result.reason?.message || 'unavailable'}`);
    }
  });

  if (succeededCount === 0) {
    throw new Error('Unable to load live churn state from THORNode.');
  }

  const lastBlocks = Array.isArray(raw.lastBlock) ? raw.lastBlock : [];
  const lastBlockHeight = Math.max(0, ...lastBlocks.map((row) => Number(row?.thorchain) || 0));
  const currentHeight = Math.max(Number(options.currentHeight) || 0, lastBlockHeight);
  const allVaults = Array.isArray(raw.vaults) ? raw.vaults : [];
  const activeVaults = allVaults.filter((vault) => vault?.status === 'ActiveVault');
  const retiringVaults = allVaults.filter((vault) => vault?.status === 'RetiringVault');
  const nodes = Array.isArray(raw.nodes) ? raw.nodes : [];
  const readyNodes = nodes.filter((node) => node?.status === 'Ready');
  const lastChurnHeight = Math.max(0, ...activeVaults.map((vault) => Number(vault?.status_since) || 0));
  const config = resolveChurnConfig(raw.mimir || {}, raw.constants || {});
  const nextChurnHeight = lastChurnHeight > 0 && config.churnInterval > 0
    ? lastChurnHeight + config.churnInterval
    : 0;
  const isMigrating = raw.network?.vaults_migrating === true || retiringVaults.length > 0;
  const isChurnDue = currentHeight > 0 && nextChurnHeight > 0 && currentHeight >= nextChurnHeight;

  let txSearch = { successes: [], failures: [], durationsByPubKey: {}, chainMismatchDetected: false };
  /** @type {Array<Record<string, any>>} */
  const initVaults = [];
  let keygenBlock = null;
  let tssPoolVotes = undefined;
  /** @type {Array<Record<string, any>>} */
  let outboundQueue = [];
  /** @type {Record<string, any>} */
  const originVaults = {};

  // Stage-gated KEYGEN enrichment (never call /thorchain/keygen/* or /queue/scheduled).
  if (!isMigrating && (readyNodes.length > 0 || isChurnDue)) {
    const minReadyHeight = readyNodes.length > 0
      ? Math.min(...readyNodes.map((node) => Number(node?.status_since) || currentHeight).filter((h) => h > 0))
      : 0;
    const minSearchHeight = Math.max(
      lastChurnHeight + 1,
      minReadyHeight > 0
        ? Math.max(1, minReadyHeight - 10)
        : Math.max(1, currentHeight - Math.max(config.churnRetryInterval * 2, 1_500))
    );

    const [successRes, failureRes] = await Promise.allSettled([
      fetchDirectRpcTxSearch('tss_keygen_success', minSearchHeight),
      fetchDirectRpcTxSearch('tss_keygen_failure', minSearchHeight)
    ]);

    const combinedTxs = [];
    if (successRes.status === 'fulfilled') {
      const txs = successRes.value?.result?.txs;
      if (Array.isArray(txs)) combinedTxs.push(...txs);
    } else {
      warnings.push(`tx_search(success): ${successRes.reason?.message || 'unavailable'}`);
    }
    if (failureRes.status === 'fulfilled') {
      const txs = failureRes.value?.result?.txs;
      if (Array.isArray(txs)) combinedTxs.push(...txs);
    } else {
      warnings.push(`tx_search(failure): ${failureRes.reason?.message || 'unavailable'}`);
    }

    txSearch = parseTssKeygenTxSearchResults(combinedTxs, lastChurnHeight > 0 ? lastChurnHeight + 1 : 0);

    const eligibleReadyHeight = readyNodes.reduce((max, node) => {
      const since = Number(node?.status_since) || 0;
      return (since > lastChurnHeight && since > max) ? since : max;
    }, 0);
    const latestSuccessAttempt = txSearch.successes.reduce((max, entry) => Math.max(max, Number(entry?.height) || 0), 0);
    const latestFailureAttempt = txSearch.failures.reduce((max, entry) => Math.max(max, Number(entry?.height) || 0), 0);
    const scheduledAttempt = (
      nextChurnHeight > 0
      && currentHeight >= nextChurnHeight
      && config.churnRetryInterval > 0
    )
      ? nextChurnHeight + Math.floor((currentHeight - nextChurnHeight) / config.churnRetryInterval) * config.churnRetryInterval
      : 0;
    const candidateAttemptHeight = Math.max(
      eligibleReadyHeight,
      latestSuccessAttempt,
      latestFailureAttempt
    ) || (scheduledAttempt > lastChurnHeight ? scheduledAttempt : 0);

    const candidatePubKeys = txSearch.successes
      .map((entry) => entry.pub_key)
      .filter(Boolean)
      .slice(0, MAX_DIRECT_INIT_VAULT_LOOKUPS);

    const [vaultLookups, [keygenBlockRes, tssVotesPage1Res]] = await Promise.all([
      candidatePubKeys.length > 0
        ? Promise.allSettled(
          candidatePubKeys.map((pubKey) => thornode.fetch(
            `/thorchain/vault/${encodeURIComponent(pubKey)}`,
            { coreSnapshot: false, cache: true, timeoutMs: 10_000 }
          ))
        )
        : Promise.resolve([]),
      Promise.allSettled([
        candidateAttemptHeight > 0
          ? fetchDirectRpcKeygenBlock(candidateAttemptHeight)
          : Promise.resolve(null),
        candidateAttemptHeight > 0
          ? fetchDirectRpcMsgTssPoolPage(candidateAttemptHeight, 1)
          : Promise.resolve(null)
      ])
    ]);

    for (const lookup of vaultLookups) {
      if (lookup.status === 'fulfilled' && lookup.value?.status === 'InitVault') {
        initVaults.push(lookup.value);
      }
    }

    if (keygenBlockRes.status === 'fulfilled' && keygenBlockRes.value) {
      keygenBlock = keygenBlockRes.value;
    } else if (keygenBlockRes.status === 'rejected') {
      warnings.push(`abci_query(keygen): ${keygenBlockRes.reason?.message || 'unavailable'}`);
    }

    if (tssVotesPage1Res.status === 'fulfilled' && Array.isArray(tssVotesPage1Res.value?.result?.txs)) {
      const rawVoteTxs = [...tssVotesPage1Res.value.result.txs];
      const totalCount = Math.max(
        rawVoteTxs.length,
        Number(tssVotesPage1Res.value?.result?.total_count) || rawVoteTxs.length
      );
      if (totalCount > rawVoteTxs.length && candidateAttemptHeight > 0) {
        const pageCount = Math.min(MAX_DIRECT_TSS_POOL_PAGES, Math.ceil(totalCount / DIRECT_TSS_POOL_PAGE_SIZE));
        const extraPages = [];
        for (let page = 2; page <= pageCount; page += 1) extraPages.push(page);
        if (extraPages.length > 0) {
          const extraSettled = await Promise.allSettled(
            extraPages.map((page) => fetchDirectRpcMsgTssPoolPage(candidateAttemptHeight, page))
          );
          for (const extra of extraSettled) {
            if (extra.status === 'fulfilled' && Array.isArray(extra.value?.result?.txs)) {
              rawVoteTxs.push(...extra.value.result.txs);
            }
          }
        }
      }
      tssPoolVotes = parseMsgTssPoolTxSearchResults(rawVoteTxs, candidateAttemptHeight);
    } else if (tssVotesPage1Res.status === 'rejected') {
      warnings.push(`tx_search(MsgTssPool): ${tssVotesPage1Res.reason?.message || 'unavailable'}`);
    }
  }

  // Stage-gated MIGRATING enrichment: /queue/outbound (MIGRATE: memos) + cached origin vault snapshot
  // + cached abci_query txout//{height} for aged unobserved migrate batches.
  /** @type {Record<number, ReturnType<typeof decodeTxOutAbciResponse>>} */
  const pendingTxOuts = {};
  if (isMigrating) {
    try {
      const outboundPayload = await thornode.fetch('/thorchain/queue/outbound', {
        coreSnapshot: false,
        cache: false,
        timeoutMs: 12_000
      });
      if (Array.isArray(outboundPayload)) outboundQueue = outboundPayload;
    } catch (err) {
      warnings.push(`outboundQueue: ${err?.message || 'unavailable'}`);
    }

    const originLookups = retiringVaults
      .map((vault) => {
        const pubKey = String(vault?.pub_key || '').trim();
        const statusSince = Number(vault?.status_since) || 0;
        if (!pubKey || statusSince <= 0) return null;
        return { pubKey, statusSince, key: `${pubKey}:${statusSince}` };
      })
      .filter(Boolean)
      .slice(0, MAX_DIRECT_INIT_VAULT_LOOKUPS);

    const uncached = [];
    for (const item of originLookups) {
      if (directOriginVaultCache.has(item.key)) {
        const cached = directOriginVaultCache.get(item.key);
        if (cached) originVaults[item.key] = cached;
      } else {
        uncached.push(item);
      }
    }

    if (uncached.length > 0) {
      const settledOrigins = await Promise.allSettled(
        uncached.map((item) => thornode.fetch(
          `/thorchain/vault/${encodeURIComponent(item.pubKey)}`,
          { coreSnapshot: false, blockHeight: item.statusSince, cache: true, timeoutMs: 8_000 }
        ))
      );
      settledOrigins.forEach((res, idx) => {
        const item = uncached[idx];
        if (res.status === 'fulfilled' && Array.isArray(res.value?.coins) && res.value.coins.length > 0) {
          const entry = {
            pub_key: item.pubKey,
            status_since: item.statusSince,
            coins: res.value.coins
          };
          directOriginVaultCache.set(item.key, entry);
          originVaults[item.key] = entry;
        } else {
          // Non-fatal archive unavailability: cache miss so we fall back cleanly to active_share.
          directOriginVaultCache.set(item.key, null);
        }
      });
    }

    /** @type {Map<number, number>} */
    const agedPending = new Map();
    for (const vault of retiringVaults) {
      for (const rawH of Array.isArray(vault?.pending_tx_block_heights) ? vault.pending_tx_block_heights : []) {
        const h = Math.max(0, Math.trunc(Number(rawH) || 0));
        if (h <= 0) continue;
        if (currentHeight > 0 && (currentHeight - h) < config.signingTransactionPeriod) continue;
        agedPending.set(h, (agedPending.get(h) || 0) + 1);
      }
    }
    const txOutTargets = [...agedPending.entries()].sort((a, b) => a[0] - b[0]).slice(0, 4);
    if (txOutTargets.length > 0) {
      const settledTxOuts = await Promise.allSettled(
        txOutTargets.map(([h, count]) => fetchDirectRpcTxOut(h, count))
      );
      settledTxOuts.forEach((res, idx) => {
        const [h] = txOutTargets[idx];
        if (res.status === 'fulfilled' && res.value) {
          pendingTxOuts[h] = res.value;
        }
      });
    }
  }

  const nowMs = Date.now();
  const model = buildChurnTrackerModel({
    height: currentHeight,
    nowMs,
    asOf: new Date(nowMs).toISOString(),
    secondsPerBlock: Number(options.secondsPerBlock) || 0,
    network: raw.network,
    mimir: raw.mimir,
    constants: raw.constants,
    vaults: allVaults,
    nodes,
    pools: raw.pools,
    initVaults,
    txSearch,
    keygenBlock,
    tssPoolVotes,
    outboundQueue,
    originVaults,
    pendingTxOuts,
    previousPayload: options.previousModel || null,
    warnings
  });

  return {
    model,
    fetchedAtMs: nowMs,
    source: 'direct-fallback'
  };
}

/**
 * Fetch the shared per-block Live Churn Tracker snapshot from BooneTools'
 * backend read-model cache (`/status-churn`, pushed via SSE `status-churn:v1`).
 *
 * Falls back transparently to direct THORNode + CometBFT RPC reads ONLY on
 * HTTP 404 (e.g. local dev pointed at a backend before rollout).
 *
 * @param {{
 *   forceRefresh?: boolean,
 *   revalidate?: boolean,
 *   currentHeight?: number,
 *   secondsPerBlock?: number,
 *   previousModel?: Record<string, any> | null
 * }} [options]
 */
export async function fetchStatusChurn(options = {}) {
  try {
    const payload = await booneToolsApi.get('/status-churn', {
      cache: options.revalidate || options.forceRefresh ? 'no-cache' : undefined,
      errorMessage: ({ response }) => `Live churn status failed (${response.status})`,
      challengeMessage: 'Live churn status backend returned a challenge response'
    });
    if (payload && typeof payload === 'object' && typeof payload.stage === 'string') {
      const parsedAt = Date.parse(String(payload.as_of || ''));
      return {
        model: payload,
        fetchedAtMs: Number.isFinite(parsedAt) ? parsedAt : Date.now(),
        source: 'backend'
      };
    }
  } catch (err) {
    const status = Number(err?.status) || 0;
    if (status === 503) {
      throw Object.assign(err, { warming: true });
    }
    if (status === 404) {
      return fetchStatusChurnDirect(options);
    }
    throw err;
  }

  throw new Error('Unexpected response payload from /status-churn');
}
