import { createHash } from 'node:crypto';
import WebSocket from 'ws';
import { config } from './lib/config.js';
import { canonicalNodeVoteKey } from './lib/provenance.js';
import { writeRapidSwapListenerHeartbeat } from './db/rapid-swaps-store.js';
import { getClient, pool } from './db/pool.js';
import {
  BRUNE_CONTRACT_ADDRESS,
  getThorNodeCoreSnapshot
} from './shared/thornode-core-snapshot.js';
import { notifyWorkWake } from './shared/live-events.js';
import { STATUS_CHURN_WAKE_KIND } from './shared/status-churn.js';
import {
  enrichRowsWithNodeMetadata,
  isStatusHaltMimirKey,
  parseNodeStatusChangeEvents,
  parseNodeVersionEvents,
  parseNodeVoteEvents,
  parseUpgradeProposalEvents,
  upsertNodeVersionUpdates,
  upsertNodeVotes,
  writeNodeVoteListenerHeartbeat
} from './shared/node-votes.js';
import {
  parseProtocolMimirChanges,
  upsertProtocolMimirChanges
} from './shared/protocol-mimir-changes.js';
import {
  mergeRecentStreamingCompletions,
  notifyChainHead,
  repairChainHeaderGaps,
  saveChainStreamState,
  upsertChainHeader
} from './shared/chain-headers.js';
import { parseConsolidatedChainBlock } from './shared/chain-stream.js';
import { recordCollectorEventBlock, resetCollectorEventCoverage } from './shared/app-layer-live-state.js';
import {
  recordRujiraBaseFeeWsBlock,
  resetRujiraBaseFeeWsCoverage,
  writeRujiraBaseFeeListenerHeartbeat
} from './shared/rujira-base-fees.js';
import {
  saveParsedRujiraReservePaymentBlock,
  writeRujiraReservePaymentListenerHeartbeat
} from './shared/rujira-reserve-payments.js';
import { saveSystemIncomePolBlock } from './shared/system-income-pol-store.js';
import { saveFinancialRewardBlocks } from './shared/financials-reward-source.js';
import { createListenerPoolSwapWriter } from './shared/pool-analysis-block-swaps.js';
import { createListenerAffiliateEventWriter } from './shared/affiliates-block-events.js';
import { createRapidSwapWsProcessor } from './shared/rapid-swaps-ws.js';
import { classifyStreamBlock } from './shared/chain-head-probe.js';

const RECONNECT_BASE_MS = 1000;
const RECONNECT_MAX_MS = 30000;
const PING_INTERVAL_MS = 30000;
const HEARTBEAT_INTERVAL_MS = 60000;
const STALL_CHECK_INTERVAL_MS = 30000;
const HEADER_REPAIR_INTERVAL_MS = 5 * 60 * 1000;
const RAPID_SWAP_RECONNECT_REPAIR_MAX_BLOCKS = 150;
const BOND_BALANCE_EVENT_TYPES = new Set(['bond_paid', 'bond_returned']);
const NEW_BLOCK_TX_GOVERNANCE_EVENT_TYPES = new Set([
  'set_node_mimir',
  'set_mimir',
  'set_version',
  'propose_upgrade',
  'approve_upgrade',
  'reject_upgrade',
  'UpdateNodeAccountStatus',
  'bond',
  'execute'
]);
const BRUNE_CONTRACT_LOWER = BRUNE_CONTRACT_ADDRESS.toLowerCase();
const CHURN_DIRECT_EVENT_TYPES = new Set([
  'tss_keygen_success',
  'tss_keygen_failure',
  'ActiveVault',
  'InactiveVault'
]);

let lastBlockHeight = 0;
let lastBlockReceivedAt = 0;
let blocksProcessed = 0;
let heartbeatTimer = null;
let stallCheckTimer = null;
let ws = null;
let primaryReconnectTimer = null;
let shuttingDown = false;
let reconnectAttempt = 0;
let pingTimer = null;
let activeRpcWsIndex = 0;
let connectedAt = 0;
let connectionHasFreshBlock = false;
let messagesReceived = 0;
let eventsSeen = 0;
let streamingSwapEventsSeen = 0;
let recentStreamingCompletions = [];
let lastEventAt = 0;
let lastStreamingSwapEventAt = 0;
let nodeVoteEventsSeen = 0;
let nodeVoteEventsUpserted = 0;
let lastNodeVoteAt = 0;
let wsSubscriptionErrors = 0;
let lastSubscriptionError = '';
let primarySubState = createWsSubscriptionState([]);
let headerRepairTimer = null;
let headerRepairStartTimer = null;
let headerRepairInFlight = null;
let chainProcessQueue = Promise.resolve();
let rapidSwapQueue = Promise.resolve();
let queuedChainBlocks = 0;
let persistedHeaders = 0;
let reserveEventsSeen = 0;
let baseFeeEventsSeen = 0;
let lastChainError = '';
let lastRepairAt = null;
let lastRepairStats = null;
const recentBlockTimes = new Map();
const RECENT_GOVERNANCE_DEDUP_MAX = 2000;
const GOVERNANCE_WAKE_LIST_CAP = 20;

export const WRITER_STATUS = Object.freeze({
  COMPLETE_EMPTY: 'complete_empty',
  COMPLETE_NONEMPTY: 'complete_nonempty',
  INCOMPLETE: 'incomplete',
  FAILED: 'failed'
});

export function createGovernanceEventDeduper({ maxSize = RECENT_GOVERNANCE_DEDUP_MAX } = {}) {
  const seen = new Set();
  const limit = Math.max(16, Math.trunc(Number(maxSize) || RECENT_GOVERNANCE_DEDUP_MAX));

  return {
    claim(key) {
      const normalized = String(key || '').trim();
      if (!normalized) return false;
      if (seen.has(normalized)) return false;
      seen.add(normalized);
      while (seen.size > limit) {
        const oldest = seen.values().next().value;
        if (oldest === undefined) break;
        seen.delete(oldest);
      }
      return true;
    },
    release(key) {
      const normalized = String(key || '').trim();
      if (normalized) seen.delete(normalized);
    },
    has(key) {
      return seen.has(String(key || '').trim());
    },
    clear() {
      seen.clear();
    },
    size() {
      return seen.size;
    }
  };
}

const governanceEventDeduper = createGovernanceEventDeduper();

function protocolMimirDedupKey(row) {
  const txId = String(row?.tx_id || '').trim().toUpperCase();
  if (txId) {
    return `set-mimir:${txId}:${Number(row?.event_index) || 0}`;
  }
  return [
    'set-mimir',
    String(Number(row?.height) || 0),
    String(row?.mimir_key || '').trim().toUpperCase(),
    String(row?.mimir_value ?? '').trim()
  ].join(':');
}

function claimUniqueEvents(rows, keyFn, deduper) {
  const claimed = [];
  const keys = [];
  for (const row of rows || []) {
    const key = keyFn(row);
    if (deduper.claim(key)) {
      claimed.push(row);
      keys.push(key);
    }
  }
  return { claimed, keys };
}

function capUniqueStrings(values, limit = GOVERNANCE_WAKE_LIST_CAP) {
  const unique = [];
  const seen = new Set();
  for (const value of values || []) {
    const normalized = String(value || '').trim();
    if (!normalized || seen.has(normalized)) continue;
    seen.add(normalized);
    unique.push(normalized);
  }
  return {
    items: unique.slice(0, limit),
    truncated: unique.length > limit
  };
}

// CometBFT 0.38 `NewBlock` embeds `result_finalize_block.tx_results[]`,
// `block.data.txs[]`, `result_finalize_block.events[]`, and `validator_updates[]`.
// Subscribing solely to `tm.event='NewBlock'` eliminates duplicate Tx-stream
// bandwidth and avoids CometBFT's `max_subscriptions_per_client = 5` cap.
export function buildWsSubscriptionRequests() {
  return [
    {
      jsonrpc: '2.0',
      method: 'subscribe',
      id: 1,
      params: { query: "tm.event='NewBlock'" }
    }
  ];
}

export function deriveTxHashFromBase64(rawTxBase64) {
  if (typeof rawTxBase64 !== 'string' || !rawTxBase64.trim()) return '';
  try {
    const bytes = Buffer.from(rawTxBase64, 'base64');
    if (bytes.length === 0) return '';
    return createHash('sha256').update(bytes).digest('hex').toUpperCase();
  } catch {
    return '';
  }
}

function decodeWsEventAttr(value) {
  if (value === null || value === undefined) return '';
  const text = String(value);
  if (!text) return '';
  if (text.startsWith('thor1') || text.startsWith('bond_') || text.includes('_')) {
    return text;
  }
  if (text.length >= 4 && text.length % 4 === 0 && /^[A-Za-z0-9+/]+=*$/.test(text)) {
    try {
      const decoded = Buffer.from(text, 'base64').toString('utf8');
      if (decoded.length > 0 && /^[\x20-\x7E]*$/.test(decoded) && Buffer.from(decoded, 'utf8').toString('base64') === text) {
        return decoded;
      }
    } catch {
      // Keep raw text.
    }
  }
  return text;
}

function readEventAttrMap(event) {
  const attrs = {};
  for (const attr of event?.attributes || []) {
    const key = decodeWsEventAttr(attr?.key).trim();
    if (!key) continue;
    attrs[key] = decodeWsEventAttr(attr?.value).trim();
  }
  return attrs;
}

export function parseBondBalanceEvents(events, envelope = {}) {
  const rows = [];
  const height = Number(envelope.height || envelope.blockHeight || 0) || 0;
  const txId = String(envelope.txId || envelope.tx_id || '').trim().toUpperCase();
  const origin = envelope.origin || (txId ? 'tx' : 'finalize_block');

  (events || []).forEach((event, index) => {
    if (String(event?.type || '') !== 'bond') return;
    const attrs = readEventAttrMap(event);
    const bondType = String(attrs.bond_type || '').trim().toLowerCase();
    // Ignore `bond_cost` (0.02 RUNE tx gas deductions on every validator tx)
    // and `bond_reward` (emitted at churns already handled by validator updates).
    if (!BOND_BALANCE_EVENT_TYPES.has(bondType)) return;
    const nodeAddress = String(attrs.node_address || '').trim();
    const bondAddress = String(attrs.bond_address || '').trim();
    const amount = String(attrs.amount || '').trim();
    rows.push({
      event_type: 'bond',
      bond_type: bondType,
      canonical_key: [
        'bond',
        String(height),
        txId || origin,
        String(index),
        bondType,
        nodeAddress.toLowerCase(),
        amount
      ].join(':'),
      height,
      tx_id: txId,
      event_index: index,
      node_address: nodeAddress,
      bond_address: bondAddress,
      amount
    });
  });

  return rows;
}

export function parseBruneExecuteEvents(events, envelope = {}, targetContract = BRUNE_CONTRACT_ADDRESS) {
  const rows = [];
  const expectedContract = String(targetContract || BRUNE_CONTRACT_ADDRESS).trim().toLowerCase();
  if (!expectedContract) return rows;
  const height = Number(envelope.height || envelope.blockHeight || 0) || 0;
  const txId = String(envelope.txId || envelope.tx_id || '').trim().toUpperCase();
  const origin = envelope.origin || (txId ? 'tx' : 'finalize_block');

  (events || []).forEach((event, index) => {
    if (String(event?.type || '') !== 'execute') return;
    const attrs = readEventAttrMap(event);
    const contractAddress = String(attrs._contract_address || attrs.contract_address || '').trim();
    if (!contractAddress || contractAddress.toLowerCase() !== expectedContract) return;
    rows.push({
      event_type: 'brune_execute',
      canonical_key: [
        'brune-execute',
        String(height),
        txId || origin,
        String(index)
      ].join(':'),
      height,
      tx_id: txId,
      event_index: index,
      contract_address: contractAddress
    });
  });

  return rows;
}

export function extractNewBlockGovernancePayloads(data, options = {}) {
  const blockHeight = Number(options.blockHeight || data?.block?.header?.height || 0) || 0;
  const blockTime = String(options.blockTime || data?.block?.header?.time || '') || new Date().toISOString();
  const finalize = data?.result_finalize_block || {};
  const txResults = Array.isArray(finalize.tx_results)
    ? finalize.tx_results
    : (Array.isArray(data?.result_deliver_tx) ? data.result_deliver_tx : []);
  const rawTxs = Array.isArray(data?.block?.data?.txs) ? data.block.data.txs : [];

  const txPayloads = [];
  for (let i = 0; i < txResults.length; i += 1) {
    const txResult = txResults[i];
    if (!txResult || Number(txResult.code || 0) !== 0) continue;
    const txEvents = Array.isArray(txResult.events) ? txResult.events : [];
    if (txEvents.length === 0) continue;
    const hasRelevantEvent = txEvents.some((event) => NEW_BLOCK_TX_GOVERNANCE_EVENT_TYPES.has(String(event?.type || '')));
    if (!hasRelevantEvent) continue;
    const txId = deriveTxHashFromBase64(rawTxs[i]);
    txPayloads.push({
      events: txEvents,
      envelope: {
        txId,
        txIndex: i,
        height: blockHeight,
        blockTime,
        origin: 'tx',
        source: 'ws'
      }
    });
  }

  const finalizeEvents = Array.isArray(finalize.events)
    ? finalize.events
    : (Array.isArray(data?.result_end_block?.events) ? data.result_end_block.events : []);
  const validatorUpdates = Array.isArray(finalize.validator_updates)
    ? finalize.validator_updates
    : (Array.isArray(data?.result_end_block?.validator_updates) ? data.result_end_block.validator_updates : []);

  return {
    txPayloads,
    finalizeEvents,
    validatorUpdates
  };
}

function collectChurnLifecycleEventKinds(events, kindsSet) {
  for (const event of Array.isArray(events) ? events : []) {
    const type = String(event?.type || '').trim();
    if (!type) continue;

    if (CHURN_DIRECT_EVENT_TYPES.has(type)) {
      kindsSet.add(type);
      continue;
    }

    if (type === 'UpdateNodeAccountStatus') {
      const attrs = readEventAttrMap(event);
      const former = String(attrs['Former:'] ?? attrs.Former ?? attrs.former ?? '').trim().toLowerCase();
      const current = String(attrs['Current:'] ?? attrs.Current ?? attrs.current ?? '').trim().toLowerCase();
      if (former === 'ready' || current === 'ready' || former === 'active' || current === 'active') {
        kindsSet.add('UpdateNodeAccountStatus');
      }
      continue;
    }

    if (type === 'security') {
      const attrs = readEventAttrMap(event);
      const text = Object.values(attrs).join(' ').toLowerCase();
      if ((text.includes('init') && (text.includes('chain') || text.includes('vault')))
        || (text.includes('vault') && text.includes('mismatch'))) {
        kindsSet.add('security');
      }
      continue;
    }

    if (type === 'scheduled_outbound') {
      const attrs = readEventAttrMap(event);
      const memo = String(attrs.memo ?? attrs.Memo ?? '').trim().toUpperCase();
      if (memo.startsWith('MIGRATE:')) {
        kindsSet.add('scheduled_outbound');
      }
    }
  }
}

/**
 * Detect THORChain churn lifecycle events inside a CometBFT `NewBlock` payload
 * across both successful `tx_results` and `finalize_block` / `end_block` events.
 */
export function extractNewBlockChurnLifecycleEvents(data) {
  if (!data || typeof data !== 'object') return [];
  const kinds = new Set();
  const finalize = data.result_finalize_block || {};
  const txResults = Array.isArray(finalize.tx_results)
    ? finalize.tx_results
    : (Array.isArray(data.result_deliver_tx) ? data.result_deliver_tx : []);

  for (const txResult of txResults) {
    if (!txResult || Number(txResult.code || 0) !== 0) continue;
    collectChurnLifecycleEventKinds(txResult.events, kinds);
  }

  const finalizeEvents = Array.isArray(finalize.events)
    ? finalize.events
    : (Array.isArray(data.result_end_block?.events) ? data.result_end_block.events : []);
  collectChurnLifecycleEventKinds(finalizeEvents, kinds);

  const validatorUpdates = Array.isArray(finalize.validator_updates)
    ? finalize.validator_updates
    : (Array.isArray(data.result_end_block?.validator_updates) ? data.result_end_block.validator_updates : []);
  if (validatorUpdates.length > 0 && kinds.has('UpdateNodeAccountStatus')) {
    kinds.add('validator_updates');
  }

  return [...kinds];
}

export function createWsSubscriptionState(requests = []) {
  const byId = new Map();
  for (const req of Array.isArray(requests) ? requests : []) {
    if (req && req.id !== undefined) {
      byId.set(String(req.id), String(req.params?.query || ''));
    }
  }
  return {
    byId,
    confirmed: new Set(),
    failed: new Map(),
    loggedAllConfirmed: false
  };
}

export function classifyWsControlMessage(message, subState = null) {
  if (!message || typeof message !== 'object') return null;
  if (message.result?.data) return null;

  const idKey = message.id !== undefined && message.id !== null ? String(message.id) : null;
  const query = idKey && subState?.byId?.has(idKey) ? subState.byId.get(idKey) : '';

  if (message.error) {
    const errObj = message.error;
    const detail = [
      errObj?.message,
      errObj?.data
    ].filter((part) => typeof part === 'string' && part.trim()).join(': ')
      || (typeof errObj === 'string' ? errObj : JSON.stringify(errObj));
    return {
      kind: 'error',
      id: idKey,
      query,
      error: detail
    };
  }

  if (message.result !== undefined && idKey && subState?.byId?.has(idKey)) {
    return {
      kind: 'subscribed',
      id: idKey,
      query
    };
  }

  return { kind: 'ack', id: idKey, query };
}

function summarizeWsSubscriptions() {
  return {
    expected: primarySubState?.byId?.size || 0,
    confirmed: primarySubState?.confirmed?.size || 0,
    failed: primarySubState?.failed?.size || 0,
    openConnections: ws?.readyState === WebSocket.OPEN ? 1 : 0,
    totalConnections: 1
  };
}

function log(message) {
  const timestamp = new Date().toISOString().slice(11, 19);
  console.log(`[${timestamp}] ${message}`);
}

const poolSwapWriter = createListenerPoolSwapWriter({
  getThorNodeCoreSnapshot,
  priceMaxAgeMs: config.poolAnalysisSwapPriceMaxAgeMs,
  log
});
const affiliateEventWriter = createListenerAffiliateEventWriter({
  getThorNodeCoreSnapshot,
  priceMaxAgeMs: config.poolAnalysisSwapPriceMaxAgeMs,
  log
});
const rapidSwapWs = createRapidSwapWsProcessor({ log });

export function buildRapidSwapHeartbeatStats(baseStats = {}, rapidStats = rapidSwapWs.getStats()) {
  return {
    ...rapidStats,
    ...baseStats,
    last_block: baseStats.last_block || rapidStats.last_block || 0,
    last_block_received_at: baseStats.last_block_received_at || rapidStats.last_block_received_at || null,
    contiguous_since_height: rapidStats.contiguous_since_height ?? baseStats.contiguous_since_height ?? null,
    contiguous_through_height: rapidStats.contiguous_through_height ?? baseStats.contiguous_through_height ?? null,
    blocks_processed: baseStats.blocks_processed ?? rapidStats.blocks_processed ?? 0,
    streaming_swap_events_seen: Math.max(
      Number(baseStats.streaming_swap_events_seen) || 0,
      Number(rapidStats.streaming_swap_events_seen) || 0
    ),
    ws_mode: rapidStats.ws_mode || 'finalize_block_events',
    latest_swap_action: rapidStats.latest_swap_action || null
  };
}

export function buildSharedListenerStats(
  baseStats = {},
  poolSwapStats = poolSwapWriter.getStats(),
  affiliateStats = affiliateEventWriter.getStats()
) {
  return {
    ...baseStats,
    ...poolSwapStats,
    ...affiliateStats
  };
}

async function sendHeartbeat() {
  const now = Date.now();
  const hasSeenBlock = lastBlockHeight > 0 && lastBlockReceivedAt > 0;
  const blockStallSeconds = hasSeenBlock
    ? Math.max(0, Math.floor((now - lastBlockReceivedAt) / 1000))
    : null;
  const streamFresh = connectionHasFreshBlock && hasSeenBlock
    && (now - lastBlockReceivedAt) <= config.rapidSwapsListenerBlockStallMs;
  const streamStatus = !hasSeenBlock
    ? 'starting'
    : streamFresh
      ? 'running'
      : 'stalled';

  if (config.rapidSwapsWsIngestionEnabled) {
    await writeRapidSwapListenerHeartbeat({
      started_at: new Date().toISOString(),
      finished_at: new Date().toISOString(),
      status: 'running',
      stats_json: buildRapidSwapHeartbeatStats({
        last_block: lastBlockHeight,
        last_block_received_at: lastBlockReceivedAt > 0 ? new Date(lastBlockReceivedAt).toISOString() : null,
        block_stall_seconds: blockStallSeconds,
        stream_status: streamStatus,
        blocks_processed: blocksProcessed,
        uptime_seconds: Math.floor(process.uptime()),
        messages_received: messagesReceived,
        events_seen: eventsSeen,
        streaming_swap_events_seen: streamingSwapEventsSeen,
        last_event_at: lastEventAt > 0 ? new Date(lastEventAt).toISOString() : null,
        last_streaming_swap_event_at: lastStreamingSwapEventAt > 0 ? new Date(lastStreamingSwapEventAt).toISOString() : null
      })
    }).catch(() => {});
  }

  const subSummary = summarizeWsSubscriptions();
  await writeNodeVoteListenerHeartbeat({
    started_at: new Date().toISOString(),
    finished_at: new Date().toISOString(),
    status: 'running',
    stats_json: {
      last_block: lastBlockHeight,
      last_block_received_at: lastBlockReceivedAt > 0 ? new Date(lastBlockReceivedAt).toISOString() : null,
      block_stall_seconds: blockStallSeconds,
      stream_status: streamStatus,
      blocks_processed: blocksProcessed,
      messages_received: messagesReceived,
      events_seen: eventsSeen,
      node_vote_events_seen: nodeVoteEventsSeen,
      node_vote_events_upserted: nodeVoteEventsUpserted,
      last_node_vote_at: lastNodeVoteAt > 0 ? new Date(lastNodeVoteAt).toISOString() : null,
      ws_subscriptions_expected: subSummary.expected,
      ws_subscriptions_confirmed: subSummary.confirmed,
      ws_subscriptions_failed: subSummary.failed,
      ws_subscription_errors: wsSubscriptionErrors,
      ws_last_subscription_error: lastSubscriptionError || null,
      ws_connections_open: subSummary.openConnections,
      ws_connections_total: subSummary.totalConnections,
      uptime_seconds: Math.floor(process.uptime())
    }
  }).catch(() => {});

  const sharedStats = buildSharedListenerStats({
    last_block: lastBlockHeight,
    last_block_received_at: lastBlockReceivedAt > 0 ? new Date(lastBlockReceivedAt).toISOString() : null,
    block_stall_seconds: blockStallSeconds,
    stream_status: streamStatus,
    blocks_processed: blocksProcessed,
    queued_blocks: queuedChainBlocks,
    persisted_headers: persistedHeaders,
    reserve_events_seen: reserveEventsSeen,
    base_fee_events_seen: baseFeeEventsSeen,
    last_repair_at: lastRepairAt,
    last_repair: lastRepairStats,
    last_error: lastChainError || null,
    uptime_seconds: Math.floor(process.uptime())
  });
  await Promise.all([
    writeRujiraReservePaymentListenerHeartbeat({
      started_at: new Date().toISOString(),
      finished_at: new Date().toISOString(),
      status: 'running',
      stats_json: sharedStats
    }),
    writeRujiraBaseFeeListenerHeartbeat({
      started_at: new Date().toISOString(),
      finished_at: new Date().toISOString(),
      status: 'running',
      stats_json: sharedStats
    })
  ]).catch(() => {});
}

function startHeartbeat() {
  sendHeartbeat();
  heartbeatTimer = setInterval(sendHeartbeat, HEARTBEAT_INTERVAL_MS);
}

function stopHeartbeat() {
  clearInterval(heartbeatTimer);
}

function isBlockStreamStalled() {
  if (!connectedAt) {
    return false;
  }

  const referenceMs = Math.max(lastBlockReceivedAt, connectedAt);
  return Date.now() - referenceMs > config.rapidSwapsListenerBlockStallMs;
}

function startStallWatchdog() {
  clearInterval(stallCheckTimer);
  stallCheckTimer = setInterval(() => {
    if (ws?.readyState !== WebSocket.OPEN || !isBlockStreamStalled()) {
      return;
    }

    const lastSeen = lastBlockReceivedAt > 0
      ? new Date(lastBlockReceivedAt).toISOString()
      : 'never';
    log(`WebSocket block stream stalled; last block ${lastBlockHeight || 'none'} seen ${lastSeen}. Reconnecting...`);
    rotateRpcWsUrl();
    ws.terminate();
  }, STALL_CHECK_INTERVAL_MS);
}

function stopStallWatchdog() {
  clearInterval(stallCheckTimer);
}

async function runHeaderRepair() {
  if (headerRepairInFlight) return headerRepairInFlight;
  headerRepairInFlight = (async () => {
    let client;
    try {
      client = await getClient();
      const result = await repairChainHeaderGaps(client);
      lastRepairAt = new Date().toISOString();
      lastRepairStats = result;
      if (result.repairedHeaders > 0 || result.failedRanges.length > 0) {
        log(`Header repair: ${result.repairedHeaders} headers restored across ${result.requestedRanges} ranges; ${result.failedRanges.length} ranges deferred`);
      }
      return result;
    } catch (error) {
      lastChainError = `header repair: ${error.message}`;
      log(`Header repair failed: ${error.message}`);
      return null;
    } finally {
      client?.release();
    }
  })().finally(() => {
    headerRepairInFlight = null;
  });
  return headerRepairInFlight;
}

function startHeaderRepair() {
  clearTimeout(headerRepairStartTimer);
  clearInterval(headerRepairTimer);
  headerRepairStartTimer = setTimeout(runHeaderRepair, 1000);
  headerRepairTimer = setInterval(runHeaderRepair, HEADER_REPAIR_INTERVAL_MS);
}

function stopHeaderRepair() {
  clearTimeout(headerRepairStartTimer);
  clearInterval(headerRepairTimer);
  headerRepairStartTimer = null;
  headerRepairTimer = null;
}

export async function processGovernanceEvents(events, envelope = {}, deps = {}) {
  const deduper = deps.deduper || governanceEventDeduper;
  const acquireClient = deps.getClient || getClient;
  const enrichFn = deps.enrichRowsWithNodeMetadata || enrichRowsWithNodeMetadata;
  const upsertVotesFn = deps.upsertNodeVotes || upsertNodeVotes;
  const upsertVersionsFn = deps.upsertNodeVersionUpdates || upsertNodeVersionUpdates;
  const upsertProtocolFn = deps.upsertProtocolMimirChanges || upsertProtocolMimirChanges;
  const notifyWakeFn = deps.notifyWorkWake || notifyWorkWake;
  const wakeClient = deps.notifyClient !== undefined ? deps.notifyClient : pool;
  const wakeEnabled = deps.voteLiveWakeEnabled ?? config.voteLiveWakeEnabled;
  const logger = deps.log || log;
  const recordMetrics = deps.recordMetrics !== false;

  const parsedVotes = parseNodeVoteEvents(events, envelope);
  const parsedProtocol = parseProtocolMimirChanges(events, envelope);
  const parsedProposals = parseUpgradeProposalEvents(events, envelope);
  const parsedVersions = parseNodeVersionEvents(events, envelope);
  const parsedStatusChanges = parseNodeStatusChangeEvents(events, envelope);
  const parsedBonds = parseBondBalanceEvents(events, envelope);
  const parsedBruneExecutes = parseBruneExecuteEvents(events, envelope, BRUNE_CONTRACT_LOWER);
  const envelopeHeight = Number(envelope.height || envelope.blockHeight || 0) || 0;
  const validatorUpdatesCount = Math.max(0, Math.trunc(Number(envelope.validatorUpdatesCount) || 0));
  const validatorUpdatesClaimed = validatorUpdatesCount > 0
    && deduper.claim(`validator-updates:${envelopeHeight}`);

  const voteClaim = claimUniqueEvents(parsedVotes, canonicalNodeVoteKey, deduper);
  const protocolClaim = claimUniqueEvents(parsedProtocol, protocolMimirDedupKey, deduper);
  const proposalClaim = claimUniqueEvents(parsedProposals, (row) => row.canonical_key, deduper);
  const versionClaim = claimUniqueEvents(parsedVersions, (row) => row.canonical_key, deduper);
  const statusClaim = claimUniqueEvents(parsedStatusChanges, (row) => row.canonical_key, deduper);
  const bondClaim = claimUniqueEvents(parsedBonds, (row) => row.canonical_key, deduper);
  const bruneClaim = claimUniqueEvents(parsedBruneExecutes, (row) => row.canonical_key, deduper);

  const nodeVotes = voteClaim.claimed;
  const protocolChanges = protocolClaim.claimed;
  const upgradeProposals = proposalClaim.claimed;
  const versionEvents = versionClaim.claimed;
  const statusEvents = statusClaim.claimed;
  const bondEvents = bondClaim.claimed;
  const bruneEvents = bruneClaim.claimed;

  if (
    nodeVotes.length === 0
    && protocolChanges.length === 0
    && upgradeProposals.length === 0
    && versionEvents.length === 0
    && statusEvents.length === 0
    && bondEvents.length === 0
    && bruneEvents.length === 0
    && !validatorUpdatesClaimed
  ) {
    return {
      votesCommitted: 0,
      protocolCommitted: 0,
      proposalsObserved: 0,
      versionsObserved: 0,
      statusChangesObserved: 0,
      bondsObserved: 0,
      bruneExecutesObserved: 0,
      validatorUpdatesObserved: 0,
      woke: false,
      wakePayload: null
    };
  }

  let committedVotes = [];
  let committedProtocol = [];
  let committedVersions = [];
  let votesError = null;
  let protocolError = null;
  let versionsError = null;

  if (nodeVotes.length > 0 || protocolChanges.length > 0 || versionEvents.length > 0) {
    const client = await acquireClient();
    try {
      if (nodeVotes.length > 0) {
        try {
          const enrichedRows = await Promise.resolve()
            .then(() => enrichFn(nodeVotes, {
              client,
              maxUnknownLookups: 8,
              lookupTimeoutMs: 2_500
            }))
            .catch(() => nodeVotes);
          const rowsToPersist = Array.isArray(enrichedRows) && enrichedRows.length > 0
            ? enrichedRows
            : nodeVotes;
          const upserted = await upsertVotesFn(client, rowsToPersist);
          committedVotes = rowsToPersist;
          if (recordMetrics) {
            nodeVoteEventsSeen += rowsToPersist.length;
            nodeVoteEventsUpserted += Number(upserted) || rowsToPersist.length;
            lastNodeVoteAt = Date.now();
          }
          for (const row of rowsToPersist) {
            logger(`Node vote detected: ${row.node_address.slice(-6)} ${row.mimir_key}=${row.vote_value} at block ${row.height}`);
          }
        } catch (error) {
          votesError = error;
          for (const key of voteClaim.keys) deduper.release(key);
          logger(`Error persisting node vote events: ${error?.message || error}`);
        }
      }

      if (protocolChanges.length > 0) {
        try {
          await upsertProtocolFn(client, protocolChanges);
          committedProtocol = protocolChanges;
          for (const row of protocolChanges) {
            logger(`Protocol Mimir change: ${row.mimir_key}=${row.mimir_value} at block ${row.height}`);
          }
        } catch (error) {
          protocolError = error;
          for (const key of protocolClaim.keys) deduper.release(key);
          logger(`Error persisting protocol Mimir events: ${error?.message || error}`);
        }
      }

      if (versionEvents.length > 0) {
        try {
          const enrichedVersions = await Promise.resolve()
            .then(() => enrichFn(versionEvents, {
              client,
              allowLiveNodesFallback: false,
              maxUnknownLookups: 4,
              lookupTimeoutMs: 2_000
            }))
            .catch(() => versionEvents);
          const rowsToPersist = Array.isArray(enrichedVersions) && enrichedVersions.length > 0
            ? enrichedVersions
            : versionEvents;
          await upsertVersionsFn(client, rowsToPersist);
          committedVersions = rowsToPersist;
        } catch (error) {
          versionsError = error;
          logger(`Error persisting node version update events: ${error?.message || error}`);
        }
      }
    } finally {
      client.release?.();
    }
  }

  for (const row of versionEvents) {
    logger(`Node version update detected: ${row.node_address.slice(-6)} -> ${row.version} (${row.origin}) at block ${row.height}`);
  }
  for (const row of statusEvents) {
    logger(`Node status change detected: ${row.node_address.slice(-6)} ${row.former_status || '?'} -> ${row.current_status || '?'} at block ${row.height}`);
  }
  for (const row of bondEvents) {
    logger(`Bond change detected: ${row.bond_type} node=${row.node_address.slice(-6) || '?'} amount=${row.amount || '?'} at block ${row.height}`);
  }
  if (bruneEvents.length > 0) {
    logger(`bRUNE contract execute detected (${bruneEvents.length}) at block ${envelopeHeight}`);
  }
  if (validatorUpdatesClaimed) {
    logger(`Validator set update detected (${validatorUpdatesCount} update(s)) at block ${envelopeHeight}`);
  }

  const eventKindsSet = new Set();
  for (const row of committedVotes) {
    const kind = String(row.raw_event?.type || 'set_node_mimir');
    eventKindsSet.add(kind);
  }
  if (committedProtocol.length > 0) eventKindsSet.add('set_mimir');
  if (upgradeProposals.length > 0) eventKindsSet.add('propose_upgrade');
  if (versionEvents.length > 0) eventKindsSet.add('set_version');
  if (statusEvents.length > 0) eventKindsSet.add('UpdateNodeAccountStatus');
  if (validatorUpdatesClaimed) eventKindsSet.add('validator_updates');
  if (bondEvents.length > 0) eventKindsSet.add('bond');
  if (bruneEvents.length > 0) eventKindsSet.add('brune_execute');

  if (eventKindsSet.size === 0) {
    return {
      votesCommitted: 0,
      protocolCommitted: 0,
      proposalsObserved: 0,
      versionsObserved: 0,
      statusChangesObserved: 0,
      bondsObserved: 0,
      bruneExecutesObserved: 0,
      validatorUpdatesObserved: 0,
      woke: false,
      wakePayload: null,
      votesError,
      protocolError
    };
  }

  const heights = [
    envelopeHeight,
    ...committedVotes.map((row) => Number(row.height) || 0),
    ...committedProtocol.map((row) => Number(row.height) || 0),
    ...upgradeProposals.map((row) => Number(row.height) || 0),
    ...versionEvents.map((row) => Number(row.height) || 0),
    ...statusEvents.map((row) => Number(row.height) || 0),
    ...bondEvents.map((row) => Number(row.height) || 0),
    ...bruneEvents.map((row) => Number(row.height) || 0)
  ];
  const height = Math.max(0, ...heights);

  const cappedKeys = capUniqueStrings([
    ...committedVotes.map((row) => row.mimir_key),
    ...committedProtocol.map((row) => row.mimir_key),
    ...upgradeProposals.map((row) => row.mimir_key)
  ]);
  const cappedNodes = capUniqueStrings([
    ...committedVotes.map((row) => row.node_address),
    ...upgradeProposals.map((row) => row.node_address),
    ...versionEvents.map((row) => row.node_address),
    ...statusEvents.map((row) => row.node_address),
    ...bondEvents.map((row) => row.node_address)
  ]);

  const versionChanged = versionEvents.length > 0;
  const versionFromFinalizeBlock = versionEvents.some((row) => row.origin === 'finalize_block');
  const churnChanged = statusEvents.length > 0 || validatorUpdatesClaimed;
  const mimirChanged = committedProtocol.length > 0
    || committedVotes.some((row) => row.raw_event?.type === 'set_node_mimir');
  const statusHaltChanged = committedProtocol.some((row) => isStatusHaltMimirKey(row.mimir_key));
  const bondChanged = bondEvents.length > 0;
  const bruneChanged = bruneEvents.length > 0;
  const expectedMimirValues = {};
  let expectedMimirCount = 0;
  let expectedMimirTruncated = false;
  for (const row of committedProtocol) {
    const key = String(row?.mimir_key || '').trim().toUpperCase();
    if (!key || row?.mimir_value === undefined || row?.mimir_value === null) continue;
    const value = String(row.mimir_value).trim();
    if (!value) continue;
    if (!Object.prototype.hasOwnProperty.call(expectedMimirValues, key)) {
      if (expectedMimirCount >= GOVERNANCE_WAKE_LIST_CAP) {
        expectedMimirTruncated = true;
        continue;
      }
      expectedMimirCount += 1;
    }
    expectedMimirValues[key] = value;
  }

  const wakePayload = {
    kind: 'vote',
    height,
    keys: cappedKeys.items,
    nodes: cappedNodes.items,
    eventKinds: [...eventKindsSet],
    versionChanged,
    churnChanged,
    mimirChanged,
    statusHaltChanged,
    ...(expectedMimirCount > 0 ? { expectedMimirValues } : {}),
    ...(bondChanged ? { bondChanged: true } : {}),
    ...(bruneChanged ? { bruneChanged: true } : {}),
    ...(versionFromFinalizeBlock ? { versionFromFinalizeBlock: true } : {}),
    ...(cappedKeys.truncated || cappedNodes.truncated || expectedMimirTruncated ? { truncated: true } : {})
  };

  let woke = false;
  // Strictly post-commit (after DB upserts have committed and client is released).
  // Never run runThorNodeCoreSnapshot or runNodeVotesSummary inside listener.js (H1).
  if (wakeEnabled && wakeClient) {
    const notifyResult = await notifyWakeFn(wakeClient, wakePayload);
    woke = Boolean(notifyResult?.notified ?? notifyResult?.ok ?? true);
  }

  return {
    votesCommitted: committedVotes.length,
    protocolCommitted: committedProtocol.length,
    versionsCommitted: committedVersions.length,
    proposalsObserved: upgradeProposals.length,
    versionsObserved: versionEvents.length,
    statusChangesObserved: statusEvents.length,
    bondsObserved: bondEvents.length,
    bruneExecutesObserved: bruneEvents.length,
    validatorUpdatesObserved: validatorUpdatesClaimed ? validatorUpdatesCount : 0,
    woke,
    wakePayload,
    votesError,
    protocolError,
    versionsError
  };
}

export async function processNewBlockGovernance(data, options = {}, deps = {}) {
  const { txPayloads, finalizeEvents, validatorUpdates } = extractNewBlockGovernancePayloads(data, options);
  const results = [];
  for (const payload of txPayloads) {
    results.push(await processGovernanceEvents(payload.events, payload.envelope, deps));
  }
  if (finalizeEvents.length > 0 || validatorUpdates.length > 0) {
    results.push(await processGovernanceEvents(finalizeEvents, {
      height: Number(options.blockHeight || data?.block?.header?.height || 0) || 0,
      blockTime: String(options.blockTime || data?.block?.header?.time || '') || new Date().toISOString(),
      origin: 'finalize_block',
      source: 'ws',
      validatorUpdatesCount: validatorUpdates.length
    }, deps));
  }
  return results;
}

function classifyFinancialRewardsStatus(parsedRewards) {
  if (!parsedRewards || typeof parsedRewards !== 'object') return WRITER_STATUS.COMPLETE_EMPTY;
  const hasNonZero = Boolean(
    parsedRewards.hasPayout
    || Number(parsedRewards.eventCount || 0) > 0
    || Number(parsedRewards.payoutCount || 0) > 0
    || (Array.isArray(parsedRewards.payouts) && parsedRewards.payouts.length > 0)
    || (parsedRewards.totalPayoutE8 != null && String(parsedRewards.totalPayoutE8) !== '0')
    || (parsedRewards.bondRewardE8 != null && String(parsedRewards.bondRewardE8) !== '0')
  );
  return hasNonZero ? WRITER_STATUS.COMPLETE_NONEMPTY : WRITER_STATUS.COMPLETE_EMPTY;
}

export async function processConsolidatedBlock(data, deps = {}) {
  const parsed = (deps.parseConsolidatedChainBlock || parseConsolidatedChainBlock)({ data });
  if (!parsed) return null;

  const acquireClient = deps.getClient || getClient;
  const upsertHeaderFn = deps.upsertChainHeader || upsertChainHeader;
  const recordCollectorFn = deps.recordCollectorEventBlock || recordCollectorEventBlock;
  const saveSipolFn = deps.saveSystemIncomePolBlock || saveSystemIncomePolBlock;
  const saveRewardsFn = deps.saveFinancialRewardBlocks || saveFinancialRewardBlocks;
  const activePoolSwapWriter = deps.poolSwapWriter || poolSwapWriter;
  const activeAffiliateEventWriter = deps.affiliateEventWriter || affiliateEventWriter;
  const saveStreamStateFn = deps.saveChainStreamState || saveChainStreamState;
  const saveReserveFn = deps.saveParsedRujiraReservePaymentBlock || saveParsedRujiraReservePaymentBlock;
  const recordBaseFeesFn = deps.recordRujiraBaseFeeWsBlock || recordRujiraBaseFeeWsBlock;
  const notifyHeadFn = deps.notifyChainHead || notifyChainHead;
  const notifyWorkWakeFn = deps.notifyWorkWake || notifyWorkWake;
  const logger = deps.log || log;
  const sipolActivationHeight = deps.systemIncomePolActivationHeight ?? config.systemIncomePolActivationHeight;

  const writerStatus = {
    header: WRITER_STATUS.INCOMPLETE,
    collector: WRITER_STATUS.INCOMPLETE,
    system_income_pol: WRITER_STATUS.INCOMPLETE,
    financial_rewards: WRITER_STATUS.INCOMPLETE,
    pool_swaps: WRITER_STATUS.INCOMPLETE,
    affiliate_events: WRITER_STATUS.INCOMPLETE,
    reserve_payments: WRITER_STATUS.INCOMPLETE,
    base_fees: WRITER_STATUS.INCOMPLETE
  };

  let storedHeader = null;
  let baseFeeResult = null;
  const client = await acquireClient();
  try {
    storedHeader = await upsertHeaderFn(client, {
      ...parsed.header,
      incomeBurnE8: parsed.incomeBurnE8,
      systemIncomeTotalE8: parsed.systemIncomePol.systemIncomeE8,
      systemIncomePolObserved: parsed.systemIncomePol.observed,
      systemIncomePolRewardE8: parsed.systemIncomePol.rewardE8,
      systemIncomePolDeployments: parsed.systemIncomePol.deployments,
      systemIncomePolPoolFees: parsed.systemIncomePol.poolFees
    });
    if (!storedHeader) throw new Error(`Unable to persist block header ${parsed.header.height}`);
    writerStatus.header = WRITER_STATUS.COMPLETE_NONEMPTY;

    const collectorResult = await recordCollectorFn(client, data);
    writerStatus.collector = collectorResult?.incomplete
      ? WRITER_STATUS.INCOMPLETE
      : Number(collectorResult?.events || collectorResult?.matchedEvents || 0) > 0
        ? WRITER_STATUS.COMPLETE_NONEMPTY
        : WRITER_STATUS.COMPLETE_EMPTY;

    if (storedHeader.height >= sipolActivationHeight) {
      await saveSipolFn(client, {
        height: storedHeader.height,
        blockTime: storedHeader.blockTime,
        rewardE8: parsed.systemIncomePol.rewardE8,
        systemIncomeE8: parsed.systemIncomePol.systemIncomeE8,
        incomeBurnE8: parsed.incomeBurnE8,
        deployments: parsed.systemIncomePol.deployments,
        poolFees: parsed.systemIncomePol.poolFees,
        source: 'liquify-ws'
      });
      if (parsed.systemIncomePol.observed !== true) {
        writerStatus.system_income_pol = WRITER_STATUS.INCOMPLETE;
      } else {
        const hasPolActivity = (parsed.systemIncomePol.deployments?.length || 0) > 0
          || (parsed.systemIncomePol.rewardE8 != null && String(parsed.systemIncomePol.rewardE8) !== '0');
        writerStatus.system_income_pol = hasPolActivity
          ? WRITER_STATUS.COMPLETE_NONEMPTY
          : WRITER_STATUS.COMPLETE_EMPTY;
      }
    } else {
      writerStatus.system_income_pol = WRITER_STATUS.COMPLETE_EMPTY;
    }

    // Isolated per-block consumers reuse the existing finalized block. Their
    // own failures leave repairable gaps without stalling other consumers, and
    // B1 explicitly records complete/incomplete/failed per writer so no failed
    // or unpersisted write is ever promoted as complete_empty.
    if (parsed.financialRewards) {
      try {
        await saveRewardsFn(client, [{
          ...parsed.financialRewards,
          blockTime: storedHeader.blockTime,
          source: 'liquify-ws:rev_share.payout'
        }]);
        writerStatus.financial_rewards = classifyFinancialRewardsStatus(parsed.financialRewards);
      } catch (error) {
        writerStatus.financial_rewards = WRITER_STATUS.FAILED;
        logger(`Financials rewards block ${storedHeader.height}: ${error.message}`);
      }
    } else if (parsed.financialRewardsError) {
      writerStatus.financial_rewards = WRITER_STATUS.INCOMPLETE;
      logger(`Financials rewards block ${storedHeader.height}: ${parsed.financialRewardsError}`);
    } else {
      writerStatus.financial_rewards = WRITER_STATUS.COMPLETE_EMPTY;
    }

    if (parsed.poolSwaps) {
      try {
        const swapWriteResult = await activePoolSwapWriter.writeBlock(parsed.poolSwaps, {
          client,
          blockTime: storedHeader.blockTime,
          source: 'liquify-ws'
        });
        const explicitStatus = swapWriteResult?.status;
        if (
          explicitStatus === WRITER_STATUS.COMPLETE_EMPTY
          || explicitStatus === WRITER_STATUS.COMPLETE_NONEMPTY
          || explicitStatus === WRITER_STATUS.INCOMPLETE
          || explicitStatus === WRITER_STATUS.FAILED
        ) {
          writerStatus.pool_swaps = explicitStatus;
        } else if (swapWriteResult && swapWriteResult.persisted === false) {
          writerStatus.pool_swaps = WRITER_STATUS.INCOMPLETE;
        } else if (parsed.poolSwaps.complete === false) {
          writerStatus.pool_swaps = WRITER_STATUS.INCOMPLETE;
        } else {
          const swapCount = Number(
            swapWriteResult?.swapEventCount
              ?? parsed.poolSwaps.swapEventCount
              ?? parsed.poolSwaps.pools?.length
              ?? 0
          );
          writerStatus.pool_swaps = swapCount > 0
            ? WRITER_STATUS.COMPLETE_NONEMPTY
            : WRITER_STATUS.COMPLETE_EMPTY;
        }
      } catch (error) {
        writerStatus.pool_swaps = WRITER_STATUS.FAILED;
        logger(`Pool Analysis swap block ${storedHeader.height}: ${error.message}`);
      }
    } else if (parsed.poolSwapsError) {
      writerStatus.pool_swaps = WRITER_STATUS.INCOMPLETE;
      logger(`Pool Analysis swap block ${storedHeader.height}: ${parsed.poolSwapsError}`);
    }

    if (parsed.affiliateEvents) {
      try {
        const affWriteResult = await activeAffiliateEventWriter.writeBlock(parsed.affiliateEvents, {
          client,
          blockTime: storedHeader.blockTime,
          source: 'liquify-ws'
        });
        const explicitStatus = affWriteResult?.status;
        if (
          explicitStatus === WRITER_STATUS.COMPLETE_EMPTY
          || explicitStatus === WRITER_STATUS.COMPLETE_NONEMPTY
          || explicitStatus === WRITER_STATUS.INCOMPLETE
          || explicitStatus === WRITER_STATUS.FAILED
        ) {
          writerStatus.affiliate_events = explicitStatus;
        } else if (affWriteResult && affWriteResult.persisted === false) {
          writerStatus.affiliate_events = WRITER_STATUS.INCOMPLETE;
        } else if (parsed.affiliateEvents.complete === false) {
          writerStatus.affiliate_events = WRITER_STATUS.INCOMPLETE;
        } else {
          const eventCount = Number(affWriteResult?.swapEventCount ?? parsed.affiliateEvents.swapEventCount ?? 0)
            + Number(affWriteResult?.affiliateFeeEventCount ?? parsed.affiliateEvents.affiliateFeeEventCount ?? 0);
          writerStatus.affiliate_events = eventCount > 0
            ? WRITER_STATUS.COMPLETE_NONEMPTY
            : WRITER_STATUS.COMPLETE_EMPTY;
        }
      } catch (error) {
        writerStatus.affiliate_events = WRITER_STATUS.FAILED;
        logger(`Affiliates WS block ${storedHeader.height}: ${error.message}`);
      }
    } else if (parsed.affiliateEventsError) {
      writerStatus.affiliate_events = WRITER_STATUS.INCOMPLETE;
      logger(`Affiliates WS block ${storedHeader.height}: ${parsed.affiliateEventsError}`);
    }

    if (parsed.reservePayments.events.length > 0) {
      await saveReserveFn(client, storedHeader.height, data, {
        blockTime: storedHeader.blockTime,
        source: 'liquify-ws'
      });
      writerStatus.reserve_payments = WRITER_STATUS.COMPLETE_NONEMPTY;
      reserveEventsSeen += parsed.reservePayments.events.length;
      const totalRune = parsed.reservePayments.events.reduce(
        (sum, event) => sum + event.amount_rune,
        0
      );
      logger(`Reserve payment detected: ${parsed.reservePayments.events.length} event(s), ${totalRune.toFixed(8)} RUNE at block ${storedHeader.height}`);
    } else {
      const hasFinalize = Boolean(data?.result_finalize_block || data?.result_end_block);
      writerStatus.reserve_payments = hasFinalize
        ? WRITER_STATUS.COMPLETE_EMPTY
        : WRITER_STATUS.INCOMPLETE;
    }

    try {
      baseFeeResult = await recordBaseFeesFn(client, parsed, {
        blockTime: storedHeader.blockTime,
        source: 'liquify-ws'
      });
      if (!baseFeeResult || baseFeeResult.incomplete === true) {
        writerStatus.base_fees = WRITER_STATUS.INCOMPLETE;
      } else if (Number(baseFeeResult.events || 0) > 0) {
        writerStatus.base_fees = WRITER_STATUS.COMPLETE_NONEMPTY;
      } else {
        writerStatus.base_fees = WRITER_STATUS.COMPLETE_EMPTY;
      }
    } catch (error) {
      writerStatus.base_fees = WRITER_STATUS.FAILED;
      baseFeeResult = null;
      logger(`Rujira base-fee block ${storedHeader.height}: ${error.message}`);
    }
    if (baseFeeResult && baseFeeResult.events > 0) {
      baseFeeEventsSeen += baseFeeResult.events;
      logger(`Generated base-fee event(s): ${baseFeeResult.events} total, ${baseFeeResult.includedEvents} included, ${Number(baseFeeResult.includedFeeRune || 0).toFixed(8)} RUNE at block ${storedHeader.height}`);
    }

    const completeWriters = Object.entries(writerStatus)
      .filter(([, status]) => status === WRITER_STATUS.COMPLETE_EMPTY || status === WRITER_STATUS.COMPLETE_NONEMPTY)
      .map(([name]) => name);
    const incompleteWriters = Object.entries(writerStatus)
      .filter(([, status]) => status === WRITER_STATUS.INCOMPLETE || status === WRITER_STATUS.FAILED)
      .map(([name]) => name);

    persistedHeaders += 1;
    recentStreamingCompletions = mergeRecentStreamingCompletions(
      recentStreamingCompletions,
      parsed.completedStreamingSwaps || [],
      storedHeader.height
    );
    await saveStreamStateFn(client, {
      lastSeenHeight: storedHeader.height,
      lastSeenBlockTime: storedHeader.blockTime,
      stats: {
        queued_blocks: queuedChainBlocks,
        persisted_headers: persistedHeaders,
        writer_status: writerStatus,
        complete_writers: completeWriters,
        incomplete_writers: incompleteWriters,
        recent_streaming_completions: recentStreamingCompletions,
        ...activePoolSwapWriter.getStats(),
        ...(typeof activeAffiliateEventWriter.getStats === 'function' ? activeAffiliateEventWriter.getStats() : {})
      }
    });

    // Post-commit head notification (all per-block DB writes above have already
    // committed; notify failure is caught and never poisons block state).
    await Promise.resolve()
      .then(() => notifyHeadFn(client, storedHeader))
      .catch((error) => {
        logger(`Head notification failed at block ${storedHeader.height}: ${error?.message || error}`);
      });

    // Post-commit churn lifecycle wake so status-churn:v1 refreshes within 1 block
    // on keygen/rotation/migration events even when no browser is watching yet.
    const churnEventKinds = extractNewBlockChurnLifecycleEvents(data);
    if (churnEventKinds.length > 0) {
      await Promise.resolve()
        .then(() => notifyWorkWakeFn(client, {
          kind: STATUS_CHURN_WAKE_KIND,
          height: storedHeader.height,
          forceWarm: true,
          churnEvent: true,
          eventKinds: churnEventKinds
        }))
        .catch((error) => {
          logger(`Churn lifecycle wake failed at block ${storedHeader.height}: ${error?.message || error}`);
        });
    }

    lastChainError = '';
    return { parsed, storedHeader, baseFeeResult, writerStatus, churnEventKinds };
  } finally {
    client.release?.();
  }
}

export async function resetWsCoverageOnOpen(deps = {}) {
  const acquireClient = deps.getClient || getClient;
  const resetCollectorFn = deps.resetCollectorEventCoverage || resetCollectorEventCoverage;
  const resetBaseFeesFn = deps.resetRujiraBaseFeeWsCoverage || resetRujiraBaseFeeWsCoverage;
  const logger = deps.log || log;
  const client = await acquireClient();
  try {
    await resetCollectorFn(client);
    await resetBaseFeesFn(client).catch((error) => {
      logger(`Rujira base-fee WS coverage reset failed: ${error.message}`);
    });
  } finally {
    client.release?.();
  }
}

function enqueueRapidSwapBlock(data, { blockHeight, blockTime, prevBlockHeight }) {
  rapidSwapQueue = rapidSwapQueue
    .catch(() => {})
    .then(async () => {
      if (prevBlockHeight > 0 && blockHeight > prevBlockHeight + 1
        && (blockHeight - prevBlockHeight - 1) <= RAPID_SWAP_RECONNECT_REPAIR_MAX_BLOCKS) {
        await rapidSwapWs.repairGap({
          fromHeight: prevBlockHeight + 1,
          toHeight: blockHeight - 1,
          updateWatermark: false
        }).catch((error) => {
          log(`Rapid swap reconnect gap repair ${prevBlockHeight + 1}..${blockHeight - 1}: ${error.message}`);
        });
      }
      await rapidSwapWs.processBlock(data, { blockHeight, blockTime });
    })
    .catch((error) => {
      log(`Rapid swap WS block ${blockHeight}: ${error.message}`);
    });
}

function enqueueConsolidatedBlock(data, blockHeight) {
  queuedChainBlocks += 1;
  chainProcessQueue = chainProcessQueue
    .catch(() => {})
    .then(() => processConsolidatedBlock(data))
    .catch((error) => {
      lastChainError = `block ${blockHeight}: ${error.message}`;
      log(`Error processing consolidated block ${blockHeight}: ${error.message}`);
    })
    .finally(() => {
      queuedChainBlocks = Math.max(0, queuedChainBlocks - 1);
    });
}

export function extractTxGovernanceEnvelope(message, data, options = {}) {
  const value = data?.TxResult || data?.tx_result || data;
  const txResult = value?.result || value?.tx_result || value?.txResult || value;
  const height = Number(value?.height || data?.height || 0) || 0;
  const txIndex = Number(value?.index || data?.index || 0) || 0;
  const txId = String(
    message?.result?.events?.['tx.hash']?.[0]
    || message?.result?.events?.['tx.hash']
    || value?.hash
    || data?.hash
    || ''
  ).toUpperCase();
  const blockTimes = options.recentBlockTimes || recentBlockTimes;
  return {
    events: Array.isArray(txResult?.events) ? txResult.events : [],
    envelope: {
      txId,
      txIndex,
      height,
      blockTime: blockTimes.get(height) || options.fallbackBlockTime || new Date().toISOString(),
      origin: 'tx',
      source: 'ws'
    }
  };
}

function handleMessage(message, { subState = primarySubState, slotLabel = 'primary' } = {}) {
  messagesReceived += 1;

  const control = classifyWsControlMessage(message, subState);
  if (control) {
    if (control.kind === 'error') {
      wsSubscriptionErrors += 1;
      const queryLabel = control.query ? ` (${control.query})` : '';
      lastSubscriptionError = `[${slotLabel}] sub #${control.id ?? '?'}${queryLabel}: ${control.error}`;
      if (control.id && subState?.failed) {
        subState.failed.set(control.id, control.error);
      }
      log(`WebSocket subscription error ${lastSubscriptionError}`);
    } else if (control.kind === 'subscribed' && subState?.confirmed) {
      subState.confirmed.add(control.id);
      subState.failed.delete(control.id);
      if (!subState.loggedAllConfirmed && subState.confirmed.size === subState.byId.size && subState.byId.size > 0) {
        subState.loggedAllConfirmed = true;
        log(`WebSocket [${slotLabel}] confirmed all ${subState.confirmed.size} subscriptions`);
      }
    }
    return;
  }

  const data = message.result?.data?.value;
  if (!data) {
    return;
  }

  if (data.TxResult || data.tx_result) {
    // Replayed tx subscriptions must not be timestamped as current activity
    // before this connection has proved it is streaming current blocks.
    if (!connectionHasFreshBlock) return;
    if (config.nodeVotesWsIngestionEnabled) {
      const { events: txEvents, envelope } = extractTxGovernanceEnvelope(message, data);
      processGovernanceEvents(txEvents, envelope).catch((error) => {
        log(`Error processing governance tx: ${error.message}`);
      });
    }
    return;
  }

  const blockHeight = Number(data.block?.header?.height) || 0;
  const blockTime = String(data.block?.header?.time || '');
  let prevBlockHeight = lastBlockHeight;
  if (blockHeight > 0) {
    const freshness = classifyStreamBlock({ height: blockHeight, time: blockTime }, {
      lastHeight: lastBlockHeight
    });
    if (!freshness.accept) {
      if (freshness.reconnect && ws?.readyState === WebSocket.OPEN) {
        connectionHasFreshBlock = false;
        lastChainError = `WebSocket ${freshness.reason} at block ${blockHeight}`;
        log(`${lastChainError}; rotating and reconnecting...`);
        rotateRpcWsUrl();
        ws.terminate();
      }
      return;
    }
    prevBlockHeight = lastBlockHeight;
    lastBlockHeight = blockHeight;
    lastBlockReceivedAt = Date.now();
    connectionHasFreshBlock = true;
    // Merely opening a connection does not recover a replaying feed. Keep
    // exponential backoff until a fresh advancing block has been accepted.
    reconnectAttempt = 0;
    blocksProcessed += 1;
    if (blockTime && Number.isFinite(Date.parse(blockTime))) {
      recentBlockTimes.set(blockHeight, new Date(blockTime).toISOString());
      while (recentBlockTimes.size > 128) recentBlockTimes.delete(recentBlockTimes.keys().next().value);
    }
    enqueueConsolidatedBlock(data, blockHeight);
    if (config.rapidSwapsWsIngestionEnabled) {
      enqueueRapidSwapBlock(data, { blockHeight, blockTime, prevBlockHeight });
    }
  }

  const events = data.result_finalize_block?.events || data.result_end_block?.events || [];
  if (events.length > 0) {
    eventsSeen += events.length;
    lastEventAt = Date.now();
  }

  let streamingEventsInBlock = 0;
  for (const event of events) {
    if (event.type === 'streaming_swap') {
      streamingEventsInBlock += 1;
    }
  }
  if (streamingEventsInBlock > 0) {
    streamingSwapEventsSeen += streamingEventsInBlock;
    lastStreamingSwapEventAt = Date.now();
  }

  if (config.nodeVotesWsIngestionEnabled) {
    processNewBlockGovernance(data, { blockHeight, blockTime }).catch((error) => {
      log(`Error processing governance block ${blockHeight}: ${error.message}`);
    });
  }
}

function scheduleReconnect() {
  if (shuttingDown) return;
  clearTimeout(primaryReconnectTimer);
  const delay = Math.min(
    RECONNECT_BASE_MS * Math.pow(2, reconnectAttempt),
    RECONNECT_MAX_MS
  );
  reconnectAttempt += 1;
  log(`Reconnecting in ${delay}ms (attempt ${reconnectAttempt})...`);
  primaryReconnectTimer = setTimeout(() => {
    primaryReconnectTimer = null;
    connect();
  }, delay);
}

function getRpcWsUrls() {
  return Array.isArray(config.rpcWsUrls) && config.rpcWsUrls.length > 0
    ? config.rpcWsUrls
    : [config.rpcWsUrl];
}

function getActiveRpcWsUrl() {
  const urls = getRpcWsUrls();
  return urls[activeRpcWsIndex % urls.length];
}

function rotateRpcWsUrl() {
  const urls = getRpcWsUrls();
  if (urls.length > 1) {
    activeRpcWsIndex = (activeRpcWsIndex + 1) % urls.length;
  }
}

function connect() {
  if (shuttingDown) return;
  const rpcWsUrl = getActiveRpcWsUrl();
  const subscriptions = buildWsSubscriptionRequests(config);
  primarySubState = createWsSubscriptionState(subscriptions);

  let opened = false;
  connectionHasFreshBlock = false;
  log(`Connecting to ${rpcWsUrl}...`);
  ws = new WebSocket(rpcWsUrl, {
    headers: {
      'x-client-id': config.providerClientId
    }
  });

  ws.on('open', () => {
    log(`Connected. Subscribing to ${subscriptions.length} stream(s) (NewBlock with embedded tx_results)...`);
    opened = true;
    connectedAt = Date.now();
    chainProcessQueue = chainProcessQueue.catch(() => {}).then(() => resetWsCoverageOnOpen());

    for (const subscription of subscriptions) {
      ws.send(JSON.stringify(subscription));
    }

    startHeartbeat();
    startStallWatchdog();

    clearInterval(pingTimer);
    pingTimer = setInterval(() => {
      if (ws?.readyState === WebSocket.OPEN) {
        ws.ping();
      }
    }, PING_INTERVAL_MS);
  });

  ws.on('message', (data) => {
    try {
      handleMessage(JSON.parse(data.toString()), {
        subState: primarySubState,
        slotLabel: 'primary'
      });
    } catch {
      // Ignore parse failures for non-JSON frames.
    }
  });

  ws.on('close', (code, reason) => {
    log(`WebSocket closed: ${code} ${reason || ''}`);
    clearInterval(pingTimer);
    stopHeartbeat();
    stopStallWatchdog();
    connectedAt = 0;
    if (!opened) {
      rotateRpcWsUrl();
    }
    scheduleReconnect();
  });

  ws.on('error', (error) => {
    log(`WebSocket error: ${error.message}`);
  });
}

export function shutdownRapidSwapListener(signal) {
  shuttingDown = true;
  log(`Received ${signal}, shutting down...`);
  clearTimeout(primaryReconnectTimer);
  clearInterval(pingTimer);
  stopHeartbeat();
  stopStallWatchdog();
  stopHeaderRepair();
  if (ws) {
    ws.removeAllListeners();
    ws.close();
  }
}

export function startRapidSwapListener() {
  process.on('SIGINT', () => {
    shutdownRapidSwapListener('SIGINT');
    process.exit(0);
  });
  process.on('SIGTERM', () => {
    shutdownRapidSwapListener('SIGTERM');
    process.exit(0);
  });

  log('Consolidated THORChain WebSocket Listener starting');
  log(`RPC URLs: ${getRpcWsUrls().join(', ')}`);
  log(`Rapid swap WebSocket ingestion: ${config.rapidSwapsWsIngestionEnabled ? 'enabled (finalize_block_events)' : 'disabled'}`);
  log(`Node vote WebSocket ingestion: ${config.nodeVotesWsIngestionEnabled ? 'enabled' : 'disabled'}`);
  log('Durable lanes: block headers, Pool Analysis swaps, Rujira reserve payments, Rujira generated base fees');
  startHeaderRepair();
  connect();
}

export const startChainStreamListener = startRapidSwapListener;
export const shutdownChainStreamListener = shutdownRapidSwapListener;
