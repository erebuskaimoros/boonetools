import {
  buildChurnTrackerModel,
  decodeKeygenBlockAbciResponse,
  decodeObservedTxInAbciResponse,
  decodeTxOutAbciResponse,
  encodeKeygenStoreKeyHex,
  encodeObservedTxInStoreKeyHex,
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
const MAX_MIGRATE_ROUND_TXOUT_LOOKUPS = 8;
const MAX_MIGRATE_TXOUT_CACHE = 32;
const MAX_CREDITED_MIGRATE_CACHE = 2_048;
const MAX_UNCREDITED_CHECK_CACHE = 256;
const MAX_OBSERVED_TX_IN_LOOKUPS_PER_REFRESH = 16;
const MIGRATE_TXOUT_REFETCH_MS = 30_000;
const UNCREDITED_SAFETY_RECHECK_MS = 120_000;
const UNCREDITED_TAIL_RECHECK_MS = 30_000;
const MAX_CONFIRMATION_TAIL_BLOCKS = 20_000;
const CREDIT_CONSERVATION_GAP_RATIO = 0.98;
const CREDIT_STEP_DEBIT_MIN_USD = 100;

/** @type {Map<number, ReturnType<typeof decodeKeygenBlockAbciResponse>>} */
const keygenBlockCache = new Map();
/** @type {Map<string, ReturnType<typeof decodeTxOutAbciResponse>>} */
const pendingTxOutCache = new Map();
/** @type {Map<string, { decoded: ReturnType<typeof decodeTxOutAbciResponse>, fetchedAtMs: number, settled: boolean }>} */
const migrateRoundTxOutCache = new Map();
/** @type {Set<string>} */
const creditedMigrateTxCache = new Set();
/** @type {Map<string, { checkedAtMs: number, toVaultInboundCount: number | null, toVaultAssetAmount: number | null }>} */
const uncreditedCheckStateCache = new Map();

export function resetStatusChurnCreditCaches() {
  migrateRoundTxOutCache.clear();
  creditedMigrateTxCache.clear();
  uncreditedCheckStateCache.clear();
}

function rememberMigrateRoundTxOut(cacheKey, entry) {
  if (!cacheKey || !entry) return;
  migrateRoundTxOutCache.set(cacheKey, entry);
  if (migrateRoundTxOutCache.size > MAX_MIGRATE_TXOUT_CACHE) {
    const oldestKey = migrateRoundTxOutCache.keys().next().value;
    if (oldestKey !== undefined) migrateRoundTxOutCache.delete(oldestKey);
  }
}

function rememberCreditedMigrateTx(cacheKey) {
  if (!cacheKey) return;
  creditedMigrateTxCache.add(cacheKey);
  if (creditedMigrateTxCache.size > MAX_CREDITED_MIGRATE_CACHE) {
    const oldestKey = creditedMigrateTxCache.values().next().value;
    if (oldestKey !== undefined) creditedMigrateTxCache.delete(oldestKey);
  }
}

function rememberUncreditedCheckState(cacheKey, state) {
  if (!cacheKey || !state) return;
  uncreditedCheckStateCache.set(cacheKey, state);
  if (uncreditedCheckStateCache.size > MAX_UNCREDITED_CHECK_CACHE) {
    const oldestKey = uncreditedCheckStateCache.keys().next().value;
    if (oldestKey !== undefined) uncreditedCheckStateCache.delete(oldestKey);
  }
}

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
  const prevUncreditedMigrates = Array.isArray(previousPayload?.migration?.uncredited_migrates)
    ? previousPayload.migration.uncredited_migrates
    : [];
  const prevRotationHeight = Math.max(0, intValue(previousPayload?.migration?.rotation_height, 0));
  const withinConfirmationTailWindow = prevUncreditedMigrates.length > 0
    && (prevRotationHeight <= 0 || currentHeight <= 0 || (currentHeight - prevRotationHeight) <= MAX_CONFIRMATION_TAIL_BLOCKS);
  const isMigrating = network?.vaults_migrating === true
    || retiringVaults.length > 0
    || withinConfirmationTailWindow;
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
  // archive cache + cached abci_query txout//{height} for aged unobserved batches
  // + credit verification via observed_tx_in//{out_hash} so funds debited from
  // retiring vaults are not counted complete until THORChain credits ActiveVaults.
  /** @type {Record<number, ReturnType<typeof decodeTxOutAbciResponse>>} */
  const pendingTxOuts = {};
  /** @type {Array<{ out_hash: string, chain: string, asset: string, amount: string, to_address: string, vault_pub_key: string, round_height: number }>} */
  const uncreditedMigrates = [];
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

    // Credit-aware migration verification:
    // Determine whether any chain has funds that left retiring vaults without
    // yet being credited on ActiveVaults (e.g. BTC MIGRATE txs sitting in the
    // mempool after ObservedTxOut debits RetiringVault, before ObservedTxIn
    // credits ActiveVault via ObservedTxInVoter.updated_vault === true).
    const disableCreditCache = Boolean(options.disableCreditCache || options.disablePendingTxOutCache);
    const activeRotationHeight = Math.max(
      0,
      ...retiringVaults.map((v) => Math.max(0, intValue(v?.status_since, 0))),
      retiringVaults.length === 0 ? prevRotationHeight : 0,
      lastChurnHeight
    );
    const mergedOriginVaults = {
      ...prevOriginVaults,
      ...fetchedOriginVaults
    };

    const priceByAsset = new Map();
    for (const pool of pools) {
      const asset = String(pool?.asset || '').trim().toUpperCase();
      const torPrice = Number(pool?.asset_tor_price);
      if (asset && Number.isFinite(torPrice) && torPrice > 0) {
        priceByAsset.set(asset, torPrice / 1e8);
      }
    }
    const chainTotalsFromVaults = (vaultList) => {
      /** @type {Map<string, number>} */
      const totals = new Map();
      for (const vault of vaultList) {
        for (const coin of Array.isArray(vault?.coins) ? vault.coins : []) {
          const amt = Number(coin?.amount);
          if (!Number.isFinite(amt) || amt <= 0) continue;
          const asset = String(coin?.asset || '').trim().toUpperCase();
          const chain = asset.includes('.') ? asset.split('.')[0] : '';
          if (!chain || chain === 'THOR') continue;
          const usd = (amt / 1e8) * (priceByAsset.get(asset) || 0);
          totals.set(chain, (totals.get(chain) || 0) + (usd > 0 ? usd : amt / 1e8));
        }
      }
      return totals;
    };

    const activeChainTotals = chainTotalsFromVaults(activeVaults);
    const retiringChainTotals = chainTotalsFromVaults(retiringVaults);
    const originVaultList = retiringVaults.length > 0
      ? retiringVaults
        .map((v) => {
          const pk = String(v?.pub_key || '').trim();
          const ss = Math.max(0, intValue(v?.status_since, 0));
          return (ss > 0 && mergedOriginVaults[`${pk}:${ss}`]) || mergedOriginVaults[pk] || null;
        })
        .filter(Boolean)
      : Object.values(mergedOriginVaults).filter((v) => (
        activeRotationHeight <= 0 || intValue(v?.status_since, 0) === activeRotationHeight
      ));
    const originChainTotals = chainTotalsFromVaults(originVaultList);

    /** @type {Set<string>} */
    const suspectChains = new Set();
    // Trigger 1: Conservation gap between origin vault balances and (active + retiring).
    if (originVaultList.length > 0 && (retiringVaults.length === 0 || originVaultList.length === retiringVaults.length)) {
      for (const [chain, originVal] of originChainTotals.entries()) {
        if (originVal <= 0) continue;
        const accounted = (activeChainTotals.get(chain) || 0) + (retiringChainTotals.get(chain) || 0);
        if (accounted < originVal * CREDIT_CONSERVATION_GAP_RATIO) {
          suspectChains.add(chain);
        }
      }
    }
    // Trigger 2: Retiring value dropped since previous snapshot without matching active credit.
    const prevChains = Array.isArray(previousPayload?.migration?.chains)
      ? previousPayload.migration.chains
      : [];
    for (const prevChain of prevChains) {
      const ch = String(prevChain?.chain || '').trim().toUpperCase();
      if (!ch || ch === 'THOR') continue;
      const prevRetUsd = Number(prevChain?.remaining_value_usd) || 0;
      const prevActUsd = Number(prevChain?.active_value_usd) || 0;
      const curRetUsd = retiringChainTotals.get(ch) || 0;
      const curActUsd = activeChainTotals.get(ch) || 0;
      const retDrop = prevRetUsd - curRetUsd;
      const actGain = curActUsd - prevActUsd;
      if (retDrop >= CREDIT_STEP_DEBIT_MIN_USD && actGain < retDrop * 0.75) {
        suspectChains.add(ch);
      }
    }
    // Trigger 3: Previously known uncredited migrates still awaiting ActiveVault credit.
    for (const item of prevUncreditedMigrates) {
      const ch = String(item?.chain || '').trim().toUpperCase();
      if (ch) suspectChains.add(ch);
    }

    if (suspectChains.size > 0 && activeRotationHeight > 0) {
      // Build destination ActiveVault index for zero-poll change detection.
      /** @type {Map<string, { inboundCount: number, coins: Map<string, number> }>} */
      const activeVaultByAddr = new Map();
      for (const vault of activeVaults) {
        const inboundCount = Math.max(0, intValue(vault?.inbound_tx_count, 0));
        const coins = new Map();
        for (const coin of Array.isArray(vault?.coins) ? vault.coins : []) {
          const asset = String(coin?.asset || '').trim().toUpperCase();
          const amt = Number(coin?.amount);
          if (asset && Number.isFinite(amt) && amt > 0) coins.set(asset, amt);
        }
        for (const addrEntry of Array.isArray(vault?.addresses) ? vault.addresses : []) {
          const ch = String(addrEntry?.chain || '').trim().toUpperCase();
          const addr = String(addrEntry?.address || '').trim().toLowerCase();
          if (ch && addr) {
            activeVaultByAddr.set(`${ch}:${addr}`, { inboundCount, coins });
          }
        }
      }

      // Discover all scheduled migration round heights for this churn.
      /** @type {Set<number>} */
      const roundHeightSet = new Set();
      const intervalBlocks = Math.max(0, intValue(churnConfig.fundMigrationInterval, 0));
      if (intervalBlocks > 0 && currentHeight >= activeRotationHeight) {
        const maxRounds = Math.min(
          MAX_MIGRATE_ROUND_TXOUT_LOOKUPS,
          Math.floor((currentHeight - activeRotationHeight) / intervalBlocks) + 1
        );
        const startIndex = Math.max(
          0,
          Math.floor((currentHeight - activeRotationHeight) / intervalBlocks) + 1 - maxRounds
        );
        for (let k = startIndex; k < startIndex + maxRounds; k += 1) {
          roundHeightSet.add(activeRotationHeight + (k * intervalBlocks));
        }
      } else {
        roundHeightSet.add(activeRotationHeight);
      }
      for (const vault of retiringVaults) {
        for (const rawH of Array.isArray(vault?.pending_tx_block_heights) ? vault.pending_tx_block_heights : []) {
          const h = Math.max(0, intValue(rawH, 0));
          if (h >= activeRotationHeight) roundHeightSet.add(h);
        }
      }
      for (const item of prevUncreditedMigrates) {
        const rh = Math.max(0, intValue(item?.round_height, 0));
        if (rh >= activeRotationHeight) roundHeightSet.add(rh);
      }

      const candidateRoundHeights = [...roundHeightSet]
        .filter((h) => h > 0 && (currentHeight <= 0 || h <= currentHeight))
        .sort((a, b) => b - a)
        .slice(0, MAX_MIGRATE_ROUND_TXOUT_LOOKUPS);

      /** @type {Array<{ height: number, cacheKey: string, keyHex: string }>} */
      const txOutHeightsToFetch = [];
      /** @type {Map<number, NonNullable<ReturnType<typeof decodeTxOutAbciResponse>>>} */
      const decodedRounds = new Map();

      for (const h of candidateRoundHeights) {
        if (pendingTxOuts[h]) {
          decodedRounds.set(h, pendingTxOuts[h]);
          continue;
        }
        const cacheKey = `${activeRotationHeight}:${h}`;
        const cached = !disableCreditCache ? migrateRoundTxOutCache.get(cacheKey) : null;
        if (cached) {
          const needsRefresh = !cached.settled && (nowMs - cached.fetchedAtMs) >= MIGRATE_TXOUT_REFETCH_MS;
          if (!needsRefresh) {
            if (cached.decoded) decodedRounds.set(h, cached.decoded);
            continue;
          }
        }
        const keyHex = encodeTxOutStoreKeyHex(h);
        if (keyHex) txOutHeightsToFetch.push({ height: h, cacheKey, keyHex });
      }

      if (txOutHeightsToFetch.length > 0) {
        upstreamCalls += txOutHeightsToFetch.length;
        const roundSettled = await Promise.allSettled(
          txOutHeightsToFetch.map(({ keyHex }) => fetchRpc('/abci_query', {
            path: '"store/thorchain/key"',
            data: `0x${keyHex}`
          }, rpcOptions))
        );
        roundSettled.forEach((result, index) => {
          const { height: h, cacheKey } = txOutHeightsToFetch[index];
          if (result.status === 'fulfilled') {
            const decoded = decodeTxOutAbciResponse(result.value);
            const settled = !decoded
              ? (currentHeight > 0 && (currentHeight - h) > 20)
              : (decoded.unobserved_migrates === 0);
            if (!disableCreditCache) {
              rememberMigrateRoundTxOut(cacheKey, {
                decoded,
                fetchedAtMs: nowMs,
                settled
              });
            }
            if (decoded) decodedRounds.set(h, decoded);
          } else {
            // Preserve last cached round on transient RPC failure.
            const fallbackCached = !disableCreditCache ? migrateRoundTxOutCache.get(cacheKey) : null;
            if (fallbackCached?.decoded) decodedRounds.set(h, fallbackCached.decoded);
            warnings.push(`abci_query(txout/${h}): ${result.reason?.message || 'unavailable'}`);
          }
        });
      }

      // Collect broadcast MIGRATE items belonging to suspect chains (plus any
      // previously uncredited items in case their round txout fetch failed).
      /** @type {Map<string, { out_hash: string, chain: string, asset: string, amount: string, to_address: string, vault_pub_key: string, round_height: number }>} */
      const broadcastByHash = new Map();
      for (const decoded of decodedRounds.values()) {
        for (const item of Array.isArray(decoded?.migrates) ? decoded.migrates : []) {
          if (!suspectChains.has(item.chain)) continue;
          if (!broadcastByHash.has(item.out_hash)) {
            broadcastByHash.set(item.out_hash, item);
          }
        }
      }
      for (const prevItem of prevUncreditedMigrates) {
        const hash = String(prevItem?.out_hash || '').trim().toUpperCase();
        if (!hash || /^0+$/.test(hash) || broadcastByHash.has(hash)) continue;
        broadcastByHash.set(hash, {
          out_hash: hash,
          chain: String(prevItem?.chain || '').trim().toUpperCase(),
          asset: String(prevItem?.asset || '').trim().toUpperCase(),
          amount: String(prevItem?.amount_e8 ?? prevItem?.amount ?? '0'),
          to_address: String(prevItem?.to_address || '').trim(),
          vault_pub_key: String(prevItem?.vault_pub_key || '').trim(),
          round_height: Math.max(0, intValue(prevItem?.round_height, activeRotationHeight))
        });
      }

      /** @type {Set<string>} */
      const prevUncreditedHashSet = new Set(
        prevUncreditedMigrates
          .map((item) => String(item?.out_hash || '').trim().toUpperCase())
          .filter(Boolean)
      );

      // Group broadcast items by (chain, to_address, asset) to skip checking
      // old settled items whose destination ActiveVault already holds >= sum(migrated).
      /** @type {Map<string, number>} */
      const migratedSumByTargetAsset = new Map();
      for (const item of broadcastByHash.values()) {
        const key = `${item.chain}:${String(item.to_address || '').toLowerCase()}:${item.asset}`;
        migratedSumByTargetAsset.set(key, (migratedSumByTargetAsset.get(key) || 0) + (Number(item.amount) || 0));
      }

      /** @type {Array<{ item: any, cacheKey: string, keyHex: string, toVaultState: { inboundCount: number, coins: Map<string, number> } | null }>} */
      const hashesToCheck = [];
      /** @type {Array<any>} */
      const retainedUncreditedWithoutPoll = [];
      const recheckIntervalMs = retiringVaults.length === 0
        ? UNCREDITED_TAIL_RECHECK_MS
        : UNCREDITED_SAFETY_RECHECK_MS;

      const sortedCandidates = [...broadcastByHash.values()].sort((a, b) => {
        const aPrev = prevUncreditedHashSet.has(a.out_hash) ? 1 : 0;
        const bPrev = prevUncreditedHashSet.has(b.out_hash) ? 1 : 0;
        if (aPrev !== bPrev) return bPrev - aPrev;
        if (a.round_height !== b.round_height) return b.round_height - a.round_height;
        const aUsd = (Number(a.amount) / 1e8) * (priceByAsset.get(a.asset) || 0);
        const bUsd = (Number(b.amount) / 1e8) * (priceByAsset.get(b.asset) || 0);
        return bUsd - aUsd;
      });

      for (const item of sortedCandidates) {
        const cacheKey = `${activeRotationHeight}:${item.out_hash}`;
        if (!disableCreditCache && creditedMigrateTxCache.has(cacheKey)) {
          continue;
        }
        const targetKey = `${item.chain}:${String(item.to_address || '').toLowerCase()}`;
        const toVaultState = item.to_address ? (activeVaultByAddr.get(targetKey) || null) : null;
        const toVaultAssetAmt = toVaultState ? (toVaultState.coins.get(item.asset) || 0) : null;
        const isPrevUncredited = prevUncreditedHashSet.has(item.out_hash);

        if (!isPrevUncredited && toVaultState && toVaultAssetAmt !== null) {
          const sumTarget = migratedSumByTargetAsset.get(`${targetKey}:${item.asset}`) || 0;
          const isOldRound = currentHeight > 0 && item.round_height > 0 && (currentHeight - item.round_height) > 300;
          if (isOldRound && sumTarget > 0 && toVaultAssetAmt >= sumTarget * 0.999) {
            // Destination ActiveVault already holds the migrated balance for an older round.
            continue;
          }
        }

        // Zero-poll guard for confirmed-uncredited txs sitting in the mempool:
        // ObservedTxInVoter.updated_vault can only flip to true when the destination
        // ActiveVault's inbound_tx_count increments and coins[asset] increases.
        const checkState = !disableCreditCache ? uncreditedCheckStateCache.get(cacheKey) : null;
        if (isPrevUncredited && checkState && toVaultState) {
          const inboundUnchanged = checkState.toVaultInboundCount === toVaultState.inboundCount;
          const assetNotIncreased = checkState.toVaultAssetAmount !== null
            && toVaultAssetAmt !== null
            && toVaultAssetAmt <= checkState.toVaultAssetAmount;
          const withinSafetyWindow = (nowMs - checkState.checkedAtMs) < recheckIntervalMs;
          if (withinSafetyWindow && (inboundUnchanged || assetNotIncreased)) {
            retainedUncreditedWithoutPoll.push(item);
            continue;
          }
        }

        if (hashesToCheck.length >= MAX_OBSERVED_TX_IN_LOOKUPS_PER_REFRESH) {
          if (isPrevUncredited) retainedUncreditedWithoutPoll.push(item);
          continue;
        }

        const keyHex = encodeObservedTxInStoreKeyHex(item.out_hash);
        if (keyHex) {
          hashesToCheck.push({ item, cacheKey, keyHex, toVaultState });
        }
      }

      uncreditedMigrates.push(...retainedUncreditedWithoutPoll);

      if (hashesToCheck.length > 0) {
        upstreamCalls += hashesToCheck.length;
        const creditSettled = await Promise.allSettled(
          hashesToCheck.map(({ keyHex }) => fetchRpc('/abci_query', {
            path: '"store/thorchain/key"',
            data: `0x${keyHex}`
          }, rpcOptions))
        );
        creditSettled.forEach((result, index) => {
          const { item, cacheKey, toVaultState } = hashesToCheck[index];
          if (result.status === 'fulfilled') {
            const decoded = decodeObservedTxInAbciResponse(result.value);
            if (decoded && (decoded.updated_vault || decoded.reverted)) {
              if (!disableCreditCache) {
                rememberCreditedMigrateTx(cacheKey);
                uncreditedCheckStateCache.delete(cacheKey);
              }
            } else if (decoded) {
              uncreditedMigrates.push(item);
              if (!disableCreditCache) {
                rememberUncreditedCheckState(cacheKey, {
                  checkedAtMs: nowMs,
                  toVaultInboundCount: toVaultState ? toVaultState.inboundCount : null,
                  toVaultAssetAmount: toVaultState ? (toVaultState.coins.get(item.asset) || 0) : null
                });
              }
            } else if (prevUncreditedHashSet.has(item.out_hash)) {
              // Invalid/non-zero ABCI error on a previously uncredited tx: stay conservative.
              uncreditedMigrates.push(item);
            }
          } else {
            if (prevUncreditedHashSet.has(item.out_hash)) {
              uncreditedMigrates.push(item);
            }
            warnings.push(`abci_query(observed_tx_in/${item.out_hash.slice(0, 8)}): ${result.reason?.message || 'unavailable'}`);
          }
        });
      }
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
    uncreditedMigrates,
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
