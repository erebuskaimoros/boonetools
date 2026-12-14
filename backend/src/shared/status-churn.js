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
import { isHeightMimirActive } from '../../../shared/status/model.js';
import { withAdvisoryLock } from '../db/lock.js';
import { config } from '../lib/config.js';
import { loadLatestChainHead } from './chain-headers.js';
import { notifyModelReady } from './live-events.js';
import { buildAndPublishReadModel, getReadModel } from './read-models.js';
import { fetchThorchainRpc } from './rpc.js';
import { getStatusInFlightReadModel } from './status-in-flight.js';
import { extractThorHeight, fetchThorchain } from './thornode.js';
import { getThorNodeCoreSnapshot } from './thornode-core-snapshot.js';

export const STATUS_CHURN_MODEL_KEY = 'status-churn:v1';
export const STATUS_CHURN_SCHEMA_VERSION = 1;
export const STATUS_CHURN_TTL_MS = 60_000;
export const STATUS_CHURN_LOCK_KEY = 'boonetools:status-churn';
export const STATUS_CHURN_WAKE_KIND = 'status_churn_watch';
export const STATUS_CHURN_VIEWER_WINDOW_MS = 90_000;
export const STATUS_CHURN_MIN_SPACING_MS = 4_500;
export const STATUS_CHURN_MIGRATING_MIN_SPACING_MS = 15_000;
export const STATUS_CHURN_COLD_REFRESH_MAX_AGE_MS = 6_000;
export const STATUS_CHURN_OVERDUE_PROBE_INTERVAL_MS = 60_000;
export const STATUS_CHURN_ERROR_BACKOFF_BASE_MS = 15_000;
export const STATUS_CHURN_ERROR_BACKOFF_MAX_MS = 120_000;
export const STATUS_CHURN_SHARED_OUTBOUND_MAX_AGE_MS = 15_000;

const CHURN_REQUEST_TIMEOUT_MS = 6_000;
const CHURN_RPC_TIMEOUT_MS = 8_000;
const MAX_INIT_VAULT_LOOKUPS = 12;
const MAX_ORIGIN_VAULT_LOOKUPS = 12;
const TX_SEARCH_PAGE_SIZE = 50;
const TSS_POOL_PAGE_SIZE = 100;
const MAX_TSS_POOL_PAGES = 3;
const MAX_KEYGEN_BLOCK_CACHE = 8;
const MAX_PENDING_TXOUT_LOOKUPS = 4;
const MAX_PENDING_TXOUT_CACHE = 16;

/** @type {Map<number, ReturnType<typeof decodeKeygenBlockAbciResponse>>} */
const keygenBlockCache = new Map();
/** @type {Map<string, ReturnType<typeof decodeTxOutAbciResponse>>} */
const pendingTxOutCache = new Map();

function rememberKeygenBlock(height, decoded) {
  if (!height || !decoded) return;
  keygenBlockCache.set(height, decoded);
  if (keygenBlockCache.size > MAX_KEYGEN_BLOCK_CACHE) {
    const oldestKey = keygenBlockCache.keys().next().value;
    if (oldestKey !== undefined) keygenBlockCache.delete(oldestKey);
  }
}

function rememberPendingTxOut(cacheKey, decoded) {
  if (!cacheKey || !decoded) return;
  pendingTxOutCache.set(cacheKey, decoded);
  if (pendingTxOutCache.size > MAX_PENDING_TXOUT_CACHE) {
    const oldestKey = pendingTxOutCache.keys().next().value;
    if (oldestKey !== undefined) pendingTxOutCache.delete(oldestKey);
  }
}

function positiveInt(value, fallback) {
  const parsed = Number(value);
  return Number.isFinite(parsed) && Math.trunc(parsed) > 0 ? Math.trunc(parsed) : fallback;
}

function intValue(value, fallback = 0) {
  const parsed = Number(value);
  return Number.isFinite(parsed) ? Math.trunc(parsed) : fallback;
}

function coreFieldPresent(value, expectArray = false) {
  if (expectArray) return Array.isArray(value) && value.length > 0;
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value) && Object.keys(value).length > 0;
}

function buildStatusChurnRevision(model, height) {
  const stamp = model?.publishedAt || model?.generatedAt || new Date().toISOString();
  const normalizedHeight = Number.isFinite(Number(height)) && Number(height) > 0
    ? Math.trunc(Number(height))
    : 0;
  const stage = String(model?.payload?.stage || 'IDLE');
  return `${stamp}#${normalizedHeight}#${stage}`;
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

export async function getStatusChurnReadModel(options = {}) {
  return getReadModel(STATUS_CHURN_MODEL_KEY, {
    ...options,
    allowStale: options.allowStale !== false
  });
}

function extractCoreLastChurnHeight(corePayload, previousPayload) {
  const activeNodes = Array.isArray(corePayload?.nodes)
    ? corePayload.nodes.filter((node) => node?.status === 'Active')
    : [];
  const churns = Array.isArray(corePayload?.churns) ? corePayload.churns : [];
  return Math.max(
    0,
    intValue(previousPayload?.last_churn_height, 0),
    ...activeNodes.map((node) => Math.max(0, intValue(node?.status_since, 0))),
    ...churns.map((row) => Math.max(0, intValue(row?.height, 0)))
  );
}

/**
 * Build the shared `status-churn:v1` read-model snapshot.
 *
 * Strictly honors the Sitewide Live Data Policy and protocol API rules:
 * - Idle fast-path: when not active, not event-woken, no Ready nodes, not
 *   migrating, and either halted or `height < nextChurnHeight`, returns compact
 *   IDLE payload using only Postgres `thornode-core:v1` + `boonetools_chain_head`
 *   with ZERO upstream calls.
 * - Never calls `/thorchain/keygen/*` (HTTP 501/400 on public nodes) or
 *   `/thorchain/queue/scheduled` (MIGRATE: memos appear in `/queue/outbound`).
 * - Strictly filters `/thorchain/vaults/asgard` on `ActiveVault` / `RetiringVault`.
 * - Stage-gates CometBFT `/tx_search` + `/thorchain/vault/{pubkey}` (KEYGEN)
 *   and `/thorchain/queue/outbound` + cached historical `?height={status_since}`
 *   origin vaults (MIGRATING).
 */
export async function buildStatusChurnSnapshot(options = {}) {
  const fetchThor = options.fetchThorchain || fetchThorchain;
  const fetchRpc = options.fetchThorchainRpc || fetchThorchainRpc;
  const loadCore = options.getThorNodeCoreSnapshot
    || (() => getThorNodeCoreSnapshot({ client: options.client, allowStale: true, cache: false }));
  const loadHead = options.loadLatestChainHead
    || (typeof options.client?.query === 'function' ? loadLatestChainHead : async () => null);
  const loadPrevious = options.getPreviousStatusChurn
    || (typeof options.client?.query === 'function'
      ? () => getStatusChurnReadModel({ client: options.client, allowStale: true, cache: false })
      : async () => null);
  const loadInFlight = options.getStatusInFlight
    || (typeof options.client?.query === 'function'
      ? () => getStatusInFlightReadModel({ client: options.client, allowStale: true, cache: false })
      : async () => null);
  const generatedAt = options.generatedAt || new Date().toISOString();
  const nowMs = Date.parse(generatedAt) || Date.now();
  const churnEvent = Boolean(options.churnEvent);
  const eventKinds = Array.isArray(options.eventKinds) ? options.eventKinds : [];

  // Sequential DB metadata reads when sharing an advisory-locked pg.Client.
  let coreRecord = null;
  let latestHead = null;
  let previousRecord = null;
  let inFlightRecord = null;
  try { coreRecord = await loadCore(); } catch { coreRecord = null; }
  try { latestHead = await loadHead(options.client); } catch { latestHead = null; }
  try { previousRecord = await loadPrevious(); } catch { previousRecord = null; }
  try { inFlightRecord = await loadInFlight(); } catch { inFlightRecord = null; }

  const corePayload = coreRecord?.payload || coreRecord || null;
  const previousPayload = previousRecord?.payload || previousRecord || null;
  const inFlightPayload = inFlightRecord?.payload || inFlightRecord || null;
  const hadPrevious = Boolean(previousPayload && typeof previousPayload === 'object');
  const prevActive = Boolean(previousPayload?.active);

  const baseHeight = Math.max(
    intValue(options.height, 0),
    intValue(latestHead?.height, 0),
    extractThorHeight(corePayload?.lastblock) || 0
  );

  const coreMimir = coreFieldPresent(corePayload?.mimir) ? corePayload.mimir : null;
  const coreConstants = coreFieldPresent(corePayload?.constants) ? corePayload.constants : null;
  const corePools = coreFieldPresent(corePayload?.pools, true) ? corePayload.pools : null;
  const coreNetwork = coreFieldPresent(corePayload?.network) ? corePayload.network : null;
  const coreNodes = coreFieldPresent(corePayload?.nodes, true) ? corePayload.nodes : null;

  // Idle fast-path: 0 upstream HTTP calls when clearly idle between churns.
  if (
    !churnEvent
    && !prevActive
    && !options.forceProbe
    && coreMimir
    && coreNetwork
    && coreNodes
    && baseHeight > 0
  ) {
    const coreConfig = resolveChurnConfig(coreMimir, coreConstants || {});
    const coreMigrating = coreNetwork.vaults_migrating === true;
    const coreReadyCount = coreNodes.filter((node) => node?.status === 'Ready').length;
    const coreLastChurnHeight = extractCoreLastChurnHeight(corePayload, previousPayload);
    const coreNextChurnHeight = coreLastChurnHeight > 0 && coreConfig.churnInterval > 0
      ? coreLastChurnHeight + coreConfig.churnInterval
      : 0;
    const coreHalted = isHeightMimirActive(coreMimir.HALTCHURNING, baseHeight);

    if (
      !coreMigrating
      && coreReadyCount === 0
      && (coreHalted || (coreNextChurnHeight > 0 && baseHeight < coreNextChurnHeight))
    ) {
      const payload = buildChurnTrackerModel({
        height: baseHeight,
        asOf: generatedAt,
        network: coreNetwork,
        mimir: coreMimir,
        constants: coreConstants || {},
        vaults: [],
        nodes: coreNodes,
        pools: corePools || [],
        lastChurnHeight: coreLastChurnHeight
      });
      return {
        payload,
        generatedAt,
        sourceUpdatedAt: generatedAt,
        metadata: {
          height: payload.height,
          active: false,
          stage: payload.stage,
          previous_active: prevActive,
          had_previous: hadPrevious,
          fast_path: true,
          upstream_calls: 0,
          source: 'boonetools-status-churn'
        },
        stats: {
          height: payload.height,
          active: false,
          stage: payload.stage,
          fast_path: true,
          upstream_calls: 0
        }
      };
    }
  }

  const thorOptions = {
    timeoutMs: positiveInt(options.timeoutMs, CHURN_REQUEST_TIMEOUT_MS),
    cooldownClient: options.client
  };
  const rpcOptions = {
    timeoutMs: positiveInt(options.rpcTimeoutMs, CHURN_RPC_TIMEOUT_MS),
    cooldownClient: options.client
  };

  let upstreamCalls = 0;
  const warnings = [];
  const reuseNodesDuringMigration = Boolean(
    !churnEvent
    && previousPayload?.stage === 'MIGRATING'
    && coreNodes
  );
  const raw = {
    mimir: coreMimir,
    constants: coreConstants,
    pools: corePools,
    network: null,
    vaults: null,
    nodes: reuseNodesDuringMigration ? coreNodes : null,
    lastblock: coreFieldPresent(corePayload?.lastblock, true) ? corePayload.lastblock : null
  };

  /** @type {Array<{ key: string, required?: boolean, run: () => Promise<any> }>} */
  const stage1Requests = [
    { key: 'network', required: true, run: () => fetchThor('/thorchain/network', thorOptions) },
    { key: 'vaults', required: true, run: () => fetchThor('/thorchain/vaults/asgard', thorOptions) }
  ];
  if (!reuseNodesDuringMigration) {
    stage1Requests.push({ key: 'nodes', required: true, run: () => fetchThor('/thorchain/nodes', thorOptions) });
  }
  if (!raw.mimir) {
    stage1Requests.push({ key: 'mimir', run: () => fetchThor('/thorchain/mimir', thorOptions) });
  }
  if (!raw.constants) {
    stage1Requests.push({ key: 'constants', run: () => fetchThor('/thorchain/constants', thorOptions) });
  }
  if (!raw.pools) {
    stage1Requests.push({ key: 'pools', run: () => fetchThor('/thorchain/pools', thorOptions) });
  }
  if (baseHeight <= 0 && !raw.lastblock) {
    stage1Requests.push({ key: 'lastblock', run: () => fetchThor('/thorchain/lastblock', thorOptions) });
  }

  upstreamCalls += stage1Requests.length;
  const stage1Settled = await Promise.allSettled(stage1Requests.map((req) => req.run()));
  let requiredSuccesses = 0;
  stage1Settled.forEach((result, index) => {
    const req = stage1Requests[index];
    if (result.status === 'fulfilled') {
      raw[req.key] = result.value;
      if (req.required) requiredSuccesses += 1;
    } else {
      warnings.push(`${req.key}: ${result.reason?.message || 'unavailable'}`);
    }
  });

  if (requiredSuccesses === 0) {
    throw new Error('Unable to load live churn state from THORNode');
  }

  // Fallback to core snapshots if fresh network/nodes partially failed.
  const network = raw.network || coreNetwork || {};
  const nodes = Array.isArray(raw.nodes) ? raw.nodes : (coreNodes || []);
  const vaults = Array.isArray(raw.vaults) ? raw.vaults : [];
  const mimir = raw.mimir || {};
  const constants = raw.constants || {};
  const pools = Array.isArray(raw.pools) ? raw.pools : [];

  const currentHeight = Math.max(
    baseHeight,
    extractThorHeight(raw.lastblock) || 0
  );
  const churnConfig = resolveChurnConfig(mimir, constants);
  const haltChurning = isHeightMimirActive(mimir.HALTCHURNING, currentHeight);

  // Strict vault filtering (never status !== 'ActiveVault').
  const activeVaults = vaults.filter((vault) => vault?.status === 'ActiveVault');
  const retiringVaults = vaults.filter((vault) => vault?.status === 'RetiringVault');
  const activeVaultPubKeys = new Set(activeVaults.map((v) => String(v?.pub_key || '').trim()).filter(Boolean));
  const retiringVaultPubKeys = new Set(retiringVaults.map((v) => String(v?.pub_key || '').trim()).filter(Boolean));

  const lastChurnHeight = Math.max(
    0,
    ...activeVaults.map((v) => Math.max(0, intValue(v?.status_since, 0)))
  ) || Math.max(
    0,
    ...nodes.filter((n) => n?.status === 'Active').map((n) => Math.max(0, intValue(n?.status_since, 0)))
  );
  const nextChurnHeight = lastChurnHeight > 0 && churnConfig.churnInterval > 0
    ? lastChurnHeight + churnConfig.churnInterval
    : 0;

  const readyNodes = nodes.filter((node) => node?.status === 'Ready');
  const isMigrating = network?.vaults_migrating === true || retiringVaults.length > 0;
  const hasKeygenEventKind = eventKinds.some((kind) => (
    ['tss_keygen_success', 'tss_keygen_failure', 'security', 'UpdateNodeAccountStatus'].includes(kind)
  ));

  const shouldCheckKeygen = readyNodes.length > 0
    || hasKeygenEventKind
    || (churnEvent && !isMigrating)
    || (prevActive && previousPayload?.stage === 'KEYGEN')
    || (!isMigrating && !haltChurning && nextChurnHeight > 0 && currentHeight >= nextChurnHeight);

  let txSearch = null;
  let initVaults = [];
  let keygenBlock = null;
  let tssPoolVotes = undefined;
  let outboundQueue = [];
  /** @type {Record<string, { pub_key: string, status_since: number, coins: Array<{ asset: string, amount: string }> }>} */
  const fetchedOriginVaults = {};

  // Stage-gated KEYGEN fetches: CometBFT tx_search + /thorchain/vault/{pubkey}
  // + immutable KeygenBlock abci_query + live MsgTssPool vote stream.
  if (shouldCheckKeygen) {
    const windowBlocks = Math.max(churnConfig.churnRetryInterval * 2, 1_500);
    const minSearchHeight = Math.max(
      1,
      lastChurnHeight > 0 ? lastChurnHeight + 1 : 1,
      currentHeight > windowBlocks ? currentHeight - windowBlocks : 1
    );

    const successQuery = `"tx.height>=${minSearchHeight} AND tss_keygen_success.height EXISTS"`;
    const failureQuery = `"tx.height>=${minSearchHeight} AND tss_keygen_failure.height EXISTS"`;
    upstreamCalls += 2;
    const [successRes, failureRes] = await Promise.allSettled([
      fetchRpc('/tx_search', {
        query: successQuery,
        page: '1',
        per_page: String(TX_SEARCH_PAGE_SIZE),
        order_by: '"desc"'
      }, rpcOptions),
      fetchRpc('/tx_search', {
        query: failureQuery,
        page: '1',
        per_page: String(TX_SEARCH_PAGE_SIZE),
        order_by: '"desc"'
      }, rpcOptions)
    ]);

    const combinedTxs = [];
    if (successRes.status === 'fulfilled' && Array.isArray(successRes.value?.result?.txs)) {
      combinedTxs.push(...successRes.value.result.txs);
    } else if (successRes.status === 'rejected') {
      warnings.push(`tx_search(tss_keygen_success): ${successRes.reason?.message || 'unavailable'}`);
    }
    if (failureRes.status === 'fulfilled' && Array.isArray(failureRes.value?.result?.txs)) {
      combinedTxs.push(...failureRes.value.result.txs);
    } else if (failureRes.status === 'rejected') {
      warnings.push(`tx_search(tss_keygen_failure): ${failureRes.reason?.message || 'unavailable'}`);
    }

    txSearch = parseTssKeygenTxSearchResults(combinedTxs, minSearchHeight);

    const eligibleReadyHeight = readyNodes.reduce((max, node) => {
      const since = Math.max(0, intValue(node?.status_since, 0));
      return (since > lastChurnHeight && since > max) ? since : max;
    }, 0);
    const latestSuccessAttempt = txSearch.successes.reduce(
      (max, entry) => Math.max(max, intValue(entry?.height, 0)),
      0
    );
    const latestFailureAttempt = txSearch.failures.reduce(
      (max, entry) => Math.max(max, intValue(entry?.height, 0)),
      0
    );
    const scheduledAttempt = (
      nextChurnHeight > 0
      && currentHeight >= nextChurnHeight
      && churnConfig.churnRetryInterval > 0
    )
      ? nextChurnHeight + Math.floor((currentHeight - nextChurnHeight) / churnConfig.churnRetryInterval) * churnConfig.churnRetryInterval
      : 0;
    const candidateAttemptHeight = Math.max(
      eligibleReadyHeight,
      latestSuccessAttempt,
      latestFailureAttempt
    ) || (scheduledAttempt > lastChurnHeight ? scheduledAttempt : 0);

    const candidatePubKeys = txSearch.successes
      .map((entry) => entry.pub_key)
      .filter((pubKey) => pubKey && !activeVaultPubKeys.has(pubKey) && !retiringVaultPubKeys.has(pubKey))
      .slice(0, MAX_INIT_VAULT_LOOKUPS);

    const cachedKeygenBlock = (!options.disableKeygenBlockCache && candidateAttemptHeight > 0)
      ? keygenBlockCache.get(candidateAttemptHeight) || null
      : null;
    if (cachedKeygenBlock) {
      keygenBlock = cachedKeygenBlock;
    }

    const needKeygenBlockFetch = candidateAttemptHeight > 0 && !keygenBlock;
    const needTssVotesFetch = candidateAttemptHeight > 0;
    const keygenKeyHex = needKeygenBlockFetch ? encodeKeygenStoreKeyHex(candidateAttemptHeight) : '';
    const tssVotesQuery = needTssVotesFetch
      ? `"message.action='/types.MsgTssPool' AND tx.height>=${candidateAttemptHeight}"`
      : '';

    const stage2Tasks = [];
    for (const pubKey of candidatePubKeys) {
      upstreamCalls += 1;
      stage2Tasks.push({
        kind: 'vault',
        run: () => fetchThor(`/thorchain/vault/${encodeURIComponent(pubKey)}`, thorOptions)
      });
    }
    if (needKeygenBlockFetch && keygenKeyHex) {
      upstreamCalls += 1;
      stage2Tasks.push({
        kind: 'keygenBlock',
        run: () => fetchRpc('/abci_query', {
          path: '"store/thorchain/key"',
          data: `0x${keygenKeyHex}`
        }, rpcOptions)
      });
    }
    if (needTssVotesFetch) {
      upstreamCalls += 1;
      stage2Tasks.push({
        kind: 'tssVotes',
        run: () => fetchRpc('/tx_search', {
          query: tssVotesQuery,
          page: '1',
          per_page: String(TSS_POOL_PAGE_SIZE),
          order_by: '"asc"'
        }, rpcOptions)
      });
    }

    if (stage2Tasks.length > 0) {
      const stage2Settled = await Promise.allSettled(stage2Tasks.map((task) => task.run()));
      const rawTssVoteTxs = [];
      let tssVotesTotal = 0;

      stage2Settled.forEach((result, idx) => {
        const task = stage2Tasks[idx];
        if (task.kind === 'vault') {
          if (result.status === 'fulfilled' && result.value?.status === 'InitVault') {
            initVaults.push(result.value);
          }
          return;
        }
        if (task.kind === 'keygenBlock') {
          if (result.status === 'fulfilled') {
            const decoded = decodeKeygenBlockAbciResponse(result.value);
            if (decoded) {
              keygenBlock = decoded;
              if (!options.disableKeygenBlockCache) {
                rememberKeygenBlock(candidateAttemptHeight, decoded);
              }
            }
          } else {
            warnings.push(`abci_query(keygen): ${result.reason?.message || 'unavailable'}`);
          }
          return;
        }
        if (task.kind === 'tssVotes') {
          if (result.status === 'fulfilled' && Array.isArray(result.value?.result?.txs)) {
            rawTssVoteTxs.push(...result.value.result.txs);
            tssVotesTotal = Math.max(
              rawTssVoteTxs.length,
              intValue(result.value?.result?.total_count, rawTssVoteTxs.length)
            );
            tssPoolVotes = [];
          } else if (result.status === 'rejected') {
            warnings.push(`tx_search(MsgTssPool): ${result.reason?.message || 'unavailable'}`);
          }
        }
      });

      if (tssVotesTotal > rawTssVoteTxs.length && tssVotesQuery) {
        const extraPages = [];
        const pageCount = Math.min(MAX_TSS_POOL_PAGES, Math.ceil(tssVotesTotal / TSS_POOL_PAGE_SIZE));
        for (let page = 2; page <= pageCount; page += 1) {
          extraPages.push(page);
        }
        if (extraPages.length > 0) {
          upstreamCalls += extraPages.length;
          const extraSettled = await Promise.allSettled(
            extraPages.map((page) => fetchRpc('/tx_search', {
              query: tssVotesQuery,
              page: String(page),
              per_page: String(TSS_POOL_PAGE_SIZE),
              order_by: '"asc"'
            }, rpcOptions))
          );
          for (const extra of extraSettled) {
            if (extra.status === 'fulfilled' && Array.isArray(extra.value?.result?.txs)) {
              rawTssVoteTxs.push(...extra.value.result.txs);
            }
          }
        }
      }

      if (tssPoolVotes !== undefined) {
        tssPoolVotes = parseMsgTssPoolTxSearchResults(rawTssVoteTxs, candidateAttemptHeight);
      }
    }
  }

  // Stage-gated MIGRATING fetches: reuse fresh status-in-flight /queue/outbound
  // whenever available to avoid duplicate upstream fetches + one-time origin vault
  // archive cache + cached abci_query txout//{height} for aged unobserved batches.
  /** @type {Record<number, ReturnType<typeof decodeTxOutAbciResponse>>} */
  const pendingTxOuts = {};
  if (isMigrating) {
    const inFlightAsOfMs = Date.parse(String(inFlightPayload?.as_of || ''));
    const inFlightHeight = Math.max(0, intValue(inFlightPayload?.height, 0));
    const canReuseInFlightOutbound = Boolean(
      !churnEvent
      && Array.isArray(inFlightPayload?.raw?.outboundQueue)
      && Number.isFinite(inFlightAsOfMs)
      && (nowMs - inFlightAsOfMs) >= 0
      && (nowMs - inFlightAsOfMs) <= STATUS_CHURN_SHARED_OUTBOUND_MAX_AGE_MS
      && (currentHeight <= 0 || inFlightHeight <= 0 || inFlightHeight >= currentHeight - 2)
    );
    if (canReuseInFlightOutbound) {
      outboundQueue = inFlightPayload.raw.outboundQueue;
    } else {
      upstreamCalls += 1;
      try {
        const queuePayload = await fetchThor('/thorchain/queue/outbound', thorOptions);
        outboundQueue = Array.isArray(queuePayload) ? queuePayload : [];
      } catch (error) {
        warnings.push(`outboundQueue: ${error?.message || 'unavailable'}`);
      }
    }

    const prevOriginVaults = previousPayload?.origin_vaults && typeof previousPayload.origin_vaults === 'object'
      ? previousPayload.origin_vaults
      : {};
    const missingOriginVaults = retiringVaults
      .map((vault) => ({
        pubKey: String(vault?.pub_key || '').trim(),
        statusSince: Math.max(0, intValue(vault?.status_since, 0))
      }))
      .filter(({ pubKey, statusSince }) => {
        if (!pubKey || statusSince <= 0) return false;
        const cacheKey = `${pubKey}:${statusSince}`;
        return !prevOriginVaults[cacheKey];
      })
      .slice(0, MAX_ORIGIN_VAULT_LOOKUPS);

    if (missingOriginVaults.length > 0) {
      upstreamCalls += missingOriginVaults.length;
      const originSettled = await Promise.allSettled(
        missingOriginVaults.map(({ pubKey, statusSince }) => (
          fetchThor(`/thorchain/vault/${encodeURIComponent(pubKey)}?height=${statusSince}`, {
            ...thorOptions,
            historical: true
          })
        ))
      );
      originSettled.forEach((result, index) => {
        const { pubKey, statusSince } = missingOriginVaults[index];
        if (result.status === 'fulfilled' && Array.isArray(result.value?.coins) && result.value.coins.length > 0) {
          fetchedOriginVaults[`${pubKey}:${statusSince}`] = {
            pub_key: pubKey,
            status_since: statusSince,
            coins: result.value.coins
              .filter((coin) => coin?.asset && Number(coin?.amount) > 0)
              .map((coin) => ({ asset: String(coin.asset), amount: String(coin.amount) }))
          };
        }
      });
    }

    // Collect distinct aged pending_tx_block_heights from retiring vaults and fetch
    // txout//{height} ONCE per (height, pendingCount) state to reveal exact per-chain holds.
    /** @type {Map<number, number>} */
    const agedPendingCounts = new Map();
    for (const vault of retiringVaults) {
      for (const rawH of Array.isArray(vault?.pending_tx_block_heights) ? vault.pending_tx_block_heights : []) {
        const h = Math.max(0, intValue(rawH, 0));
        if (h <= 0) continue;
        if (currentHeight > 0 && (currentHeight - h) < churnConfig.signingTransactionPeriod) continue;
        agedPendingCounts.set(h, (agedPendingCounts.get(h) || 0) + 1);
      }
    }
    const prevBatches = Array.isArray(previousPayload?.migration?.pending_batches)
      ? previousPayload.migration.pending_batches
      : [];
    const missingTxOutHeights = [];
    for (const [h, pendingCount] of [...agedPendingCounts.entries()].sort((a, b) => a[0] - b[0]).slice(0, MAX_PENDING_TXOUT_LOOKUPS)) {
      const cacheKey = `${h}:${pendingCount}`;
      const memCached = !options.disablePendingTxOutCache ? pendingTxOutCache.get(cacheKey) : null;
      if (memCached) {
        pendingTxOuts[h] = memCached;
        continue;
      }
      const prevMatch = prevBatches.find((b) => (
        intValue(b?.height, 0) === h
        && intValue(b?.pending_count, -1) === pendingCount
        && b?.total_migrates != null
        && Array.isArray(b?.by_chain)
      ));
      if (prevMatch) {
        const reused = decodeTxOutAbciResponse(prevMatch);
        if (reused) {
          pendingTxOuts[h] = reused;
          if (!options.disablePendingTxOutCache) rememberPendingTxOut(cacheKey, reused);
          continue;
        }
      }
      const keyHex = encodeTxOutStoreKeyHex(h);
      if (keyHex) missingTxOutHeights.push({ height: h, pendingCount, cacheKey, keyHex });
    }

    if (missingTxOutHeights.length > 0) {
      upstreamCalls += missingTxOutHeights.length;
      const txOutSettled = await Promise.allSettled(
        missingTxOutHeights.map(({ keyHex }) => fetchRpc('/abci_query', {
          path: '"store/thorchain/key"',
          data: `0x${keyHex}`
        }, rpcOptions))
      );
      txOutSettled.forEach((result, index) => {
        const { height: h, cacheKey } = missingTxOutHeights[index];
        if (result.status === 'fulfilled') {
          const decoded = decodeTxOutAbciResponse(result.value);
          if (decoded) {
            pendingTxOuts[h] = decoded;
            if (!options.disablePendingTxOutCache) rememberPendingTxOut(cacheKey, decoded);
          }
        } else {
          warnings.push(`abci_query(txout/${h}): ${result.reason?.message || 'unavailable'}`);
        }
      });
    }
  }

  const payload = buildChurnTrackerModel({
    height: currentHeight,
    asOf: generatedAt,
    network,
    mimir,
    constants,
    vaults,
    nodes,
    pools,
    outboundQueue,
    initVaults,
    txSearch,
    keygenBlock,
    tssPoolVotes,
    originVaults: fetchedOriginVaults,
    pendingTxOuts,
    previousPayload,
    chainMismatchEvents: eventKinds.includes('security'),
    warnings
  });

  return {
    payload,
    generatedAt,
    sourceUpdatedAt: generatedAt,
    metadata: {
      height: payload.height,
      active: Boolean(payload.active),
      stage: payload.stage,
      substage: payload.substage,
      previous_active: prevActive,
      had_previous: hadPrevious,
      fast_path: false,
      upstream_calls: upstreamCalls,
      source: 'boonetools-status-churn'
    },
    stats: {
      height: payload.height,
      active: Boolean(payload.active),
      stage: payload.stage,
      substage: payload.substage,
      fast_path: false,
      upstream_calls: upstreamCalls,
      init_vaults: initVaults.length,
      retiring_vaults: retiringVaults.length
    }
  };
}

export async function runStatusChurnRefresh(options = {}) {
  const lockRunner = options.lockRunner || withAdvisoryLock;
  const publish = options.publish || buildAndPublishReadModel;

  let builtMetadata = null;
  const result = await lockRunner(STATUS_CHURN_LOCK_KEY, (client) => publish({
    modelKey: STATUS_CHURN_MODEL_KEY,
    schemaVersion: STATUS_CHURN_SCHEMA_VERSION,
    ttlMs: positiveInt(options.ttlMs, STATUS_CHURN_TTL_MS),
    client,
    now: options.now,
    build: async () => {
      const built = await buildStatusChurnSnapshot({ ...options, client });
      builtMetadata = built.metadata || null;
      return built;
    }
  }));

  if (
    result?.ok === true
    && !result?.skipped
    && result?.model
    && !result.model.stale
  ) {
    const payload = result.model.payload || {};
    const height = Number(payload.height) || Number(options.height) || null;
    const committedAt = result.model.publishedAt || result.model.generatedAt || new Date().toISOString();
    const revision = buildStatusChurnRevision(result.model, height);
    const nextActive = Boolean(payload.active);
    const prevActive = Boolean(builtMetadata?.previous_active);
    const hadPrevious = Boolean(builtMetadata?.had_previous);

    // Skip redundant SSE broadcasts on IDLE -> IDLE transitions when already warm.
    const shouldBroadcast = nextActive || prevActive || !hadPrevious;
    let notified = false;
    if (shouldBroadcast) {
      const notifyReady = options.notifyModelReady || notifyModelReady;
      const notifyClient = await resolveNotifyClient(options);
      if (
        typeof options.notifyModelReady === 'function'
        || (notifyClient && typeof notifyClient.query === 'function')
      ) {
        const notifyResult = await Promise.resolve(notifyReady(notifyClient, {
          model: STATUS_CHURN_MODEL_KEY,
          revision,
          height,
          committedAt,
          meta: {
            active: nextActive,
            stage: payload.stage || 'IDLE',
            substage: payload.substage || null
          }
        })).catch(() => null);
        notified = Boolean(notifyResult?.notified ?? notifyResult?.ok ?? true);
      }
    }

    return {
      ok: true,
      committed: true,
      notified,
      revision,
      height,
      active: nextActive,
      stage: payload.stage || 'IDLE',
      substage: payload.substage || null,
      nextChurnHeight: intValue(payload.next_churn_height, 0),
      haltChurning: Boolean(payload.halt_churning),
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
    notified: false,
    skipped: Boolean(result?.skipped),
    reason: result?.reason || null
  };
}

/**
 * Event-driven & viewer-gated per-block refresh coordinator for `status-churn:v1`.
 *
 * - While IDLE and `height < nextChurnHeight` (or halted): skips every `head`
 *   with 0 upstream calls.
 * - While IDLE, overdue & unhalted (`height >= nextChurnHeight`): runs a
 *   safety-net probe at most once per 60s.
 * - On `listener.js` churn lifecycle event (`churnEvent: true`): wakes
 *   immediately regardless of viewer count for 1-block churn transition detection.
 * - While `active === true` and >= 1 viewer is active (90s watch window):
 *   runs one coalesced refresh per finalized block (`minSpacingMs: 2_000`)
 *   shared across all browsers.
 */
export function createStatusChurnWakeHandler(options = {}) {
  const refreshFn = options.refreshStatusChurn || runStatusChurnRefresh;
  const now = options.now || Date.now;
  const setTimeoutFn = options.setTimeoutFn || setTimeout;
  const clearTimeoutFn = options.clearTimeoutFn || clearTimeout;
  const log = options.log || ((message) => console.log(`[status-churn] ${message}`));

  const enabled = options.enabled !== false;
  const viewerWindowMs = positiveInt(options.viewerWindowMs, STATUS_CHURN_VIEWER_WINDOW_MS);
  const minSpacingMs = positiveInt(options.minSpacingMs, STATUS_CHURN_MIN_SPACING_MS);
  const migratingMinSpacingMs = positiveInt(
    options.migratingMinSpacingMs,
    STATUS_CHURN_MIGRATING_MIN_SPACING_MS
  );
  const coldRefreshMaxAgeMs = positiveInt(options.coldRefreshMaxAgeMs, STATUS_CHURN_COLD_REFRESH_MAX_AGE_MS);
  const overdueProbeIntervalMs = positiveInt(
    options.overdueProbeIntervalMs,
    STATUS_CHURN_OVERDUE_PROBE_INTERVAL_MS
  );
  const errorBackoffBaseMs = positiveInt(options.errorBackoffBaseMs, STATUS_CHURN_ERROR_BACKOFF_BASE_MS);
  const errorBackoffMaxMs = positiveInt(options.errorBackoffMaxMs, STATUS_CHURN_ERROR_BACKOFF_MAX_MS);

  let activeUntilMs = 0;
  let churnActive = Boolean(options.initialChurnActive);
  let churnStage = String(options.initialChurnStage || (churnActive ? 'KEYGEN' : 'IDLE'));
  let nextChurnHeight = Math.max(0, intValue(options.initialNextChurnHeight, 0));
  let haltChurning = Boolean(options.initialHaltChurning);
  let lastRefreshAtMs = 0;
  let lastRefreshedHeight = 0;
  let lastOverdueProbeAtMs = 0;
  let consecutiveErrors = 0;
  let errorBackoffUntilMs = 0;
  let pendingHeight = 0;
  let pendingForce = false;
  let pendingChurnEvent = false;
  const pendingEventKinds = new Set();
  let timer = null;
  let inFlightPromise = null;
  let stopped = false;

  const stats = {
    wakesReceived: 0,
    churnEventWakes: 0,
    headsReceived: 0,
    headsSkippedIdle: 0,
    overdueProbes: 0,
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
    return pendingForce || pendingChurnEvent || pendingHeight > lastRefreshedHeight;
  }

  function effectiveMinSpacingMs() {
    return churnActive && churnStage === 'MIGRATING'
      ? Math.max(minSpacingMs, migratingMinSpacingMs)
      : minSpacingMs;
  }

  function scheduleFlush() {
    if (stopped || !enabled || inFlightPromise || timer != null || !hasPendingWork()) {
      return;
    }
    const currentMs = now();
    const spacingTarget = effectiveMinSpacingMs();
    const elapsed = lastRefreshAtMs > 0 ? Math.max(0, currentMs - lastRefreshAtMs) : spacingTarget;
    const immediate = (pendingChurnEvent || (pendingForce && lastRefreshAtMs === 0));
    const spacingDelay = immediate ? 0 : Math.max(0, spacingTarget - elapsed);
    const backoffDelay = !pendingChurnEvent && errorBackoffUntilMs > currentMs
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
    const isChurnEvent = pendingChurnEvent;
    const eventKinds = [...pendingEventKinds];
    pendingHeight = 0;
    pendingForce = false;
    pendingChurnEvent = false;
    pendingEventKinds.clear();
    stats.refreshesStarted += 1;

    const runPromise = (async () => {
      try {
        const result = await refreshFn({
          height: targetHeight || undefined,
          churnEvent: isChurnEvent,
          eventKinds
        });
        lastRefreshAtMs = now();
        consecutiveErrors = 0;
        errorBackoffUntilMs = 0;
        const committedHeight = Math.max(targetHeight, Number(result?.height) || 0);
        if (result?.committed) {
          stats.refreshesCommitted += 1;
          if (committedHeight > lastRefreshedHeight) {
            lastRefreshedHeight = committedHeight;
          }
          if (typeof result.active === 'boolean') {
            churnActive = result.active;
          }
          if (typeof result.stage === 'string' && result.stage) {
            churnStage = result.stage;
          }
          if (typeof result.haltChurning === 'boolean') {
            haltChurning = result.haltChurning;
          }
          if (Number(result.nextChurnHeight) > 0) {
            nextChurnHeight = Math.trunc(Number(result.nextChurnHeight));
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
        log(`Churn tracker refresh failed: ${stats.lastError}`);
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
    const wakeHeight = Math.max(0, intValue(wake?.height, 0));

    if (wake?.churnEvent === true) {
      stats.churnEventWakes += 1;
      pendingChurnEvent = true;
      pendingForce = true;
      if (wakeHeight > 0) pendingHeight = Math.max(pendingHeight, wakeHeight);
      if (Array.isArray(wake.eventKinds)) {
        for (const kind of wake.eventKinds) {
          const normalized = String(kind || '').trim();
          if (normalized) pendingEventKinds.add(normalized);
        }
      }
      scheduleFlush();
      return true;
    }

    // Viewer watch heartbeat from GET /status-churn.
    activeUntilMs = Math.max(activeUntilMs, currentMs + viewerWindowMs);
    if (wakeHeight > lastRefreshedHeight) {
      pendingHeight = Math.max(pendingHeight, wakeHeight);
    }
    const needsWarm = Boolean(wake?.forceWarm)
      || lastRefreshAtMs === 0
      || (churnActive && (currentMs - lastRefreshAtMs) >= coldRefreshMaxAgeMs);
    if (needsWarm) {
      pendingForce = true;
      scheduleFlush();
    }
    return true;
  }

  function handleHead(head = {}) {
    if (stopped || !enabled) return false;
    stats.headsReceived += 1;
    const height = Math.max(0, intValue(head?.height, 0));
    if (height <= 0 || height <= lastRefreshedHeight) return false;

    const currentMs = now();
    if (churnActive) {
      if (currentMs > activeUntilMs) {
        stats.headsSkippedIdle += 1;
        return false;
      }
      pendingHeight = Math.max(pendingHeight, height);
      scheduleFlush();
      return true;
    }

    // IDLE: skip every head while halted or before nextChurnHeight.
    if (haltChurning || nextChurnHeight <= 0 || height < nextChurnHeight) {
      stats.headsSkippedIdle += 1;
      return false;
    }

    // Overdue & unhalted: safety-net probe at most once per 60s.
    if (lastOverdueProbeAtMs > 0 && (currentMs - lastOverdueProbeAtMs) < overdueProbeIntervalMs) {
      stats.headsSkippedIdle += 1;
      return false;
    }
    lastOverdueProbeAtMs = currentMs;
    stats.overdueProbes += 1;
    pendingHeight = Math.max(pendingHeight, height);
    pendingForce = true;
    scheduleFlush();
    return true;
  }

  async function stop() {
    stopped = true;
    clearTimer();
    pendingHeight = 0;
    pendingForce = false;
    pendingChurnEvent = false;
    pendingEventKinds.clear();
    if (inFlightPromise) {
      await inFlightPromise.catch(() => {});
    }
  }

  function getState() {
    return {
      enabled,
      stopped,
      viewerActive: !stopped && enabled && now() <= activeUntilMs,
      churnActive,
      nextChurnHeight,
      haltChurning,
      activeUntilMs,
      lastRefreshAtMs,
      lastRefreshedHeight,
      lastOverdueProbeAtMs,
      pendingHeight,
      pendingForce,
      pendingChurnEvent,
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
