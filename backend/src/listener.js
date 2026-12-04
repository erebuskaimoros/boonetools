import WebSocket from 'ws';
import { config } from './lib/config.js';
import { writeRapidSwapListenerHeartbeat } from './db/rapid-swaps-store.js';
import { getClient } from './db/pool.js';
import { getThorNodeCoreSnapshot } from './shared/thornode-core-snapshot.js';
import {
  enrichRowsWithNodeMetadata,
  NODE_VOTE_EVENT_QUERIES,
  parseNodeVoteEvents,
  upsertNodeVotes,
  writeNodeVoteListenerHeartbeat
} from './shared/node-votes.js';
import {
  parseProtocolMimirChanges,
  PROTOCOL_MIMIR_EVENT_QUERY,
  upsertProtocolMimirChanges
} from './shared/protocol-mimir-changes.js';
import {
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
import { createRapidSwapWsProcessor } from './shared/rapid-swaps-ws.js';
import { classifyStreamBlock } from './shared/chain-head-probe.js';

const RECONNECT_BASE_MS = 1000;
const RECONNECT_MAX_MS = 30000;
const PING_INTERVAL_MS = 30000;
const HEARTBEAT_INTERVAL_MS = 60000;
const STALL_CHECK_INTERVAL_MS = 30000;
const HEADER_REPAIR_INTERVAL_MS = 5 * 60 * 1000;
const RAPID_SWAP_RECONNECT_REPAIR_MAX_BLOCKS = 150;

let lastBlockHeight = 0;
let lastBlockReceivedAt = 0;
let blocksProcessed = 0;
let heartbeatTimer = null;
let stallCheckTimer = null;
let ws = null;
let reconnectAttempt = 0;
let pingTimer = null;
let activeRpcWsIndex = 0;
let connectedAt = 0;
let connectionHasFreshBlock = false;
let messagesReceived = 0;
let eventsSeen = 0;
let streamingSwapEventsSeen = 0;
let lastEventAt = 0;
let lastStreamingSwapEventAt = 0;
let nodeVoteEventsSeen = 0;
let nodeVoteEventsUpserted = 0;
let lastNodeVoteAt = 0;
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

function log(message) {
  const timestamp = new Date().toISOString().slice(11, 19);
  console.log(`[${timestamp}] ${message}`);
}

const poolSwapWriter = createListenerPoolSwapWriter({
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

export function buildSharedListenerStats(baseStats = {}, poolSwapStats = poolSwapWriter.getStats()) {
  return {
    ...baseStats,
    ...poolSwapStats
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

async function processNodeVotes(rows) {
  if (!Array.isArray(rows) || rows.length === 0) {
    return;
  }

  const enrichedRows = await enrichRowsWithNodeMetadata(rows);
  const client = await getClient();
  try {
    const upserted = await upsertNodeVotes(client, enrichedRows);
    nodeVoteEventsSeen += enrichedRows.length;
    nodeVoteEventsUpserted += upserted;
    lastNodeVoteAt = Date.now();
    for (const row of enrichedRows) {
      log(`Node vote detected: ${row.node_address.slice(-6)} ${row.mimir_key}=${row.vote_value} at block ${row.height}`);
    }
  } finally {
    client.release();
  }
}

async function processProtocolMimirChanges(rows) {
  if (!Array.isArray(rows) || rows.length === 0) return;
  const client = await getClient();
  try {
    await upsertProtocolMimirChanges(client, rows);
    for (const row of rows) {
      log(`Protocol Mimir change: ${row.mimir_key}=${row.mimir_value} at block ${row.height}`);
    }
  } finally {
    client.release();
  }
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
  const saveStreamStateFn = deps.saveChainStreamState || saveChainStreamState;
  const saveReserveFn = deps.saveParsedRujiraReservePaymentBlock || saveParsedRujiraReservePaymentBlock;
  const recordBaseFeesFn = deps.recordRujiraBaseFeeWsBlock || recordRujiraBaseFeeWsBlock;
  const notifyHeadFn = deps.notifyChainHead || notifyChainHead;
  const logger = deps.log || log;
  const sipolActivationHeight = deps.systemIncomePolActivationHeight ?? config.systemIncomePolActivationHeight;

  const client = await acquireClient();
  try {
    const storedHeader = await upsertHeaderFn(client, {
      ...parsed.header,
      incomeBurnE8: parsed.incomeBurnE8,
      systemIncomeTotalE8: parsed.systemIncomePol.systemIncomeE8,
      systemIncomePolObserved: parsed.systemIncomePol.observed,
      systemIncomePolRewardE8: parsed.systemIncomePol.rewardE8,
      systemIncomePolDeployments: parsed.systemIncomePol.deployments,
      systemIncomePolPoolFees: parsed.systemIncomePol.poolFees
    });
    if (!storedHeader) throw new Error(`Unable to persist block header ${parsed.header.height}`);
    await recordCollectorFn(client, data);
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
    }
    // Isolated per-block consumers reuse the existing finalized block. Their
    // own failures leave repairable gaps without stalling other consumers.
    if (parsed.financialRewards) {
      await saveRewardsFn(client, [{ ...parsed.financialRewards,
        blockTime: storedHeader.blockTime, source: 'liquify-ws:rev_share.payout'
      }]).catch(error => logger(`Financials rewards block ${storedHeader.height}: ${error.message}`));
    } else if (parsed.financialRewardsError) {
      logger(`Financials rewards block ${storedHeader.height}: ${parsed.financialRewardsError}`);
    }
    if (parsed.poolSwaps) {
      await activePoolSwapWriter.writeBlock(parsed.poolSwaps, {
        client,
        blockTime: storedHeader.blockTime,
        source: 'liquify-ws'
      }).catch(error => logger(`Pool Analysis swap block ${storedHeader.height}: ${error.message}`));
    } else if (parsed.poolSwapsError) {
      logger(`Pool Analysis swap block ${storedHeader.height}: ${parsed.poolSwapsError}`);
    }
    persistedHeaders += 1;
    await saveStreamStateFn(client, {
      lastSeenHeight: storedHeader.height,
      lastSeenBlockTime: storedHeader.blockTime,
      stats: {
        queued_blocks: queuedChainBlocks,
        persisted_headers: persistedHeaders,
        ...activePoolSwapWriter.getStats()
      }
    });
    if (parsed.reservePayments.events.length > 0) {
      await saveReserveFn(client, storedHeader.height, data, {
        blockTime: storedHeader.blockTime,
        source: 'liquify-ws'
      });
      reserveEventsSeen += parsed.reservePayments.events.length;
      const totalRune = parsed.reservePayments.events.reduce(
        (sum, event) => sum + event.amount_rune,
        0
      );
      logger(`Reserve payment detected: ${parsed.reservePayments.events.length} event(s), ${totalRune.toFixed(8)} RUNE at block ${storedHeader.height}`);
    }

    const baseFeeResult = await recordBaseFeesFn(client, parsed, {
      blockTime: storedHeader.blockTime,
      source: 'liquify-ws'
    }).catch((error) => {
      logger(`Rujira base-fee block ${storedHeader.height}: ${error.message}`);
      return null;
    });
    if (baseFeeResult && baseFeeResult.events > 0) {
      baseFeeEventsSeen += baseFeeResult.events;
      logger(`Generated base-fee event(s): ${baseFeeResult.events} total, ${baseFeeResult.includedEvents} included, ${Number(baseFeeResult.includedFeeRune || 0).toFixed(8)} RUNE at block ${storedHeader.height}`);
    }
    await notifyHeadFn(client, storedHeader);
    lastChainError = '';
    return { parsed, storedHeader, baseFeeResult };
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

function parseNodeVotesFromTxMessage(message, data) {
  const value = data?.TxResult || data?.tx_result || data;
  const txResult = value?.result || value?.tx_result || value?.txResult || value;
  const height = Number(value?.height || data?.height || 0) || 0;
  const txIndex = Number(value?.index || data?.index || 0) || 0;
  const txId = String(
    message.result?.events?.['tx.hash']?.[0] ||
    message.result?.events?.['tx.hash'] ||
    value?.hash ||
    data?.hash ||
    ''
  ).toUpperCase();

  return parseNodeVoteEvents(txResult?.events || [], {
    txId,
    txIndex,
    height,
    blockTime: recentBlockTimes.get(height) || new Date().toISOString(),
    source: 'ws'
  });
}

function parseProtocolMimirFromTxMessage(message, data) {
  const value = data?.TxResult || data?.tx_result || data;
  const txResult = value?.result || value?.tx_result || value?.txResult || value;
  const height = Number(value?.height || data?.height || 0) || 0;
  const txIndex = Number(value?.index || data?.index || 0) || 0;
  const txId = String(
    message.result?.events?.['tx.hash']?.[0]
    || message.result?.events?.['tx.hash']
    || value?.hash
    || data?.hash
    || ''
  ).toUpperCase();
  return parseProtocolMimirChanges(txResult?.events || [], {
    txId,
    txIndex,
    height,
    blockTime: recentBlockTimes.get(height) || new Date().toISOString(),
    source: 'ws'
  });
}

function handleMessage(message) {
  messagesReceived += 1;

  if (message.result && !message.result.data) {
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
      const nodeVotes = parseNodeVotesFromTxMessage(message, data);
      processNodeVotes(nodeVotes).catch((error) => {
        log(`Error processing node vote tx: ${error.message}`);
      });
      const protocolChanges = parseProtocolMimirFromTxMessage(message, data);
      processProtocolMimirChanges(protocolChanges).catch((error) => {
        log(`Error processing protocol Mimir tx: ${error.message}`);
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
    const nodeVotes = parseNodeVoteEvents(events, {
      height: blockHeight,
      blockTime,
      source: 'ws'
    });
    processNodeVotes(nodeVotes).catch((error) => {
      log(`Error processing node vote block ${blockHeight}: ${error.message}`);
    });
    const protocolChanges = parseProtocolMimirChanges(events, {
      height: blockHeight,
      blockTime,
      source: 'ws'
    });
    processProtocolMimirChanges(protocolChanges).catch((error) => {
      log(`Error processing protocol Mimir block ${blockHeight}: ${error.message}`);
    });
  }
}

function scheduleReconnect() {
  const delay = Math.min(
    RECONNECT_BASE_MS * Math.pow(2, reconnectAttempt),
    RECONNECT_MAX_MS
  );
  reconnectAttempt += 1;
  log(`Reconnecting in ${delay}ms (attempt ${reconnectAttempt})...`);
  setTimeout(connect, delay);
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
  const rpcWsUrl = getActiveRpcWsUrl();
  let opened = false;
  connectionHasFreshBlock = false;
  log(`Connecting to ${rpcWsUrl}...`);
  ws = new WebSocket(rpcWsUrl, {
    headers: {
      'x-client-id': config.providerClientId
    }
  });

  ws.on('open', () => {
    log('Connected. Subscribing to NewBlock and enabled tx event streams...');
    opened = true;
    connectedAt = Date.now();
    chainProcessQueue = chainProcessQueue.catch(() => {}).then(() => resetWsCoverageOnOpen());

    ws.send(JSON.stringify({
      jsonrpc: '2.0',
      method: 'subscribe',
      id: 1,
      params: { query: "tm.event='NewBlock'" }
    }));

    if (config.nodeVotesWsIngestionEnabled) {
      Object.values(NODE_VOTE_EVENT_QUERIES).forEach((eventQuery, index) => {
        ws.send(JSON.stringify({
          jsonrpc: '2.0',
          method: 'subscribe',
          id: index + 2,
          params: { query: `tm.event='Tx' AND ${eventQuery}` }
        }));
      });
      ws.send(JSON.stringify({
        jsonrpc: '2.0',
        method: 'subscribe',
        id: Object.keys(NODE_VOTE_EVENT_QUERIES).length + 2,
        params: { query: `tm.event='Tx' AND ${PROTOCOL_MIMIR_EVENT_QUERY}` }
      }));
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
      handleMessage(JSON.parse(data.toString()));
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
  log(`Received ${signal}, shutting down...`);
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
