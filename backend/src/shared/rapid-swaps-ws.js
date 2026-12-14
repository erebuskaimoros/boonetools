import { createHash } from 'node:crypto';
import { getClient as getPoolClient } from '../db/pool.js';
import { config } from '../lib/config.js';
import { ProviderCooldownError } from '../../../shared/provider-policy.js';
import {
  advanceRapidSwapSyncWatermark,
  pruneResolvedRapidSwapCandidates,
  upsertRapidSwap,
  upsertRapidSwapCandidate
} from '../db/rapid-swaps-store.js';
import { ANALYTICS_READ_MODEL_KEYS } from './analytics-read-model-keys.js';
import { notifyModelReady, notifyRapidSwapPreview } from './live-events.js';
import { getThorNodeCoreSnapshot } from './thornode-core-snapshot.js';
import { fetchThorchainRpc } from './rpc.js';
import {
  fetchRapidSwapPriceIndex,
  fetchThorchainTx,
  isRapidSwapRateLimitError,
  normalizeRapidSwapHint,
  RAPID_SWAP_CANDIDATE_STATUS,
  resolveRapidSwapHint
} from './rapid-swaps.js';
import {
  getRapidSwapAffiliateFromMemo,
  getRapidSwapDestinationAddressFromMemo,
  parseRapidSwapCoinString
} from '../../../shared/rapid-swaps/model.js';
import {
  getRapidSwapLegVolumeUsd,
  getRapidSwapRouteVolumeUsd
} from '../../../shared/rapid-swaps/volume.js';

const PRICE_INDEX_TTL_MS = 60_000;
const DEFAULT_MAX_IN_FLIGHT = 2_000;
const DEFAULT_MAX_TX_BLOCK_HEIGHTS = 50_000;
const DEFAULT_IN_FLIGHT_TTL_BLOCKS = 2_500;
const DEFAULT_REPAIR_MAX_BLOCKS = 150;
const RECENT_BLOCK_TIMES_LIMIT = 512;

const KNOWN_PLAINTEXT_EVENT_KEYS = new Set([
  'tx_id', 'tx_hash', 'txid', 'id', 'pool', 'coin', 'coins', 'emit_asset',
  'memo', 'from', 'to', 'chain', 'mode', 'interval', 'quantity', 'count',
  'last_height', 'deposit', 'in', 'out', 'failed_swaps', 'failed_swap_reasons',
  'liquidity_fee', 'liquidity_fee_in_rune', 'swap_slip', 'pool_slip',
  'streaming_swap_quantity', 'streaming_swap_count', 'stable_reserve',
  'thorname', 'rune_address', 'asset', 'gross_amount', 'fee_bps', 'fee_amount',
  'in_hash', 'in_tx_id', 'to_address', 'coin_asset', 'coin_amount', 'reason',
  'block_height'
]);

function safeString(value) {
  return String(value ?? '').trim();
}

function safeInt(value, fallback = 0) {
  const numeric = Number(value);
  return Number.isFinite(numeric) ? Math.trunc(numeric) : fallback;
}

function parseNonNegativeBigInt(value) {
  const text = safeString(value);
  return /^\d+$/.test(text) ? BigInt(text) : 0n;
}

function normalizeIsoTime(value) {
  const parsed = Date.parse(String(value || ''));
  return Number.isFinite(parsed) ? new Date(parsed).toISOString() : '';
}

function tryCanonicalBase64Decode(text) {
  if (typeof text !== 'string' || text.length < 4 || text.length % 4 !== 0) {
    return null;
  }
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(text)) {
    return null;
  }
  try {
    const decoded = Buffer.from(text, 'base64').toString('utf8');
    if (!decoded || !/^[\x20-\x7E\t\r\n]+$/.test(decoded)) {
      return null;
    }
    if (Buffer.from(decoded, 'utf8').toString('base64') !== text) {
      return null;
    }
    return decoded;
  } catch {
    return null;
  }
}

/**
 * Safely decode a Tendermint/CometBFT event attribute value without corrupting
 * plaintext tokens like "dx", "ej", "LTC", "ZEC", or "RUNE".
 *
 * CometBFT v0.38+ emits plaintext strings; legacy Tendermint v0.34 encoded all
 * keys/values of an event in base64. Pass `forceBase64: true` when event-level
 * key detection confirmed the event uses legacy base64 encoding.
 */
export function decodeRapidSwapEventText(value, options = {}) {
  const text = String(value ?? '');
  if (!text) return '';
  if (options.forceBase64) {
    return tryCanonicalBase64Decode(text) ?? text;
  }
  // Standalone safeguard: require explicit '=' padding or >=8 non-hex chars
  // so 2-4 char plaintext tokens ("dx", "ej", "LTC", "ZEC", "RUNE") and hex
  // hashes never falsely round-trip as base64.
  const looksEncoded = text.endsWith('=')
    || (text.length >= 8 && text.length % 4 === 0 && !/^[0-9a-fA-F]+$/.test(text));
  if (!looksEncoded) return text;
  return tryCanonicalBase64Decode(text) ?? text;
}

function isLegacyBase64Event(attributes) {
  if (!Array.isArray(attributes) || attributes.length === 0) return false;
  for (const attr of attributes) {
    const rawKey = safeString(attr?.key);
    if (KNOWN_PLAINTEXT_EVENT_KEYS.has(rawKey)) {
      return false;
    }
  }
  for (const attr of attributes) {
    const decodedKey = tryCanonicalBase64Decode(safeString(attr?.key));
    if (decodedKey && KNOWN_PLAINTEXT_EVENT_KEYS.has(decodedKey)) {
      return true;
    }
  }
  return false;
}

function decodeEventAttributes(event) {
  const attributes = Array.isArray(event?.attributes) ? event.attributes : [];
  const legacyBase64 = isLegacyBase64Event(attributes);
  const attrs = {};
  for (const attribute of attributes) {
    const rawKey = String(attribute?.key ?? '');
    const rawValue = String(attribute?.value ?? '');
    const key = legacyBase64 ? decodeRapidSwapEventText(rawKey, { forceBase64: true }) : rawKey;
    const value = legacyBase64 ? decodeRapidSwapEventText(rawValue, { forceBase64: true }) : rawValue;
    attrs[key] = value;
  }
  return attrs;
}

function extractFinalizeEvents(payload) {
  if (Array.isArray(payload)) return payload;
  return payload?.result_finalize_block?.events
    || payload?.result_end_block?.events
    || payload?.result?.finalize_block_events
    || payload?.result?.end_block_events
    || payload?.finalize_block_events
    || payload?.end_block_events
    || payload?.events
    || [];
}

function parseFailedSwapsList(value) {
  const text = safeString(value);
  if (!text) return [];
  return text.split(',').map((item) => item.trim()).filter(Boolean);
}

function isTxLookupBackoffError(error) {
  return Boolean(
    error
    && (
      error instanceof ProviderCooldownError
      || error?.name === 'ProviderCooldownError'
      || isRapidSwapRateLimitError(error)
    )
  );
}

/**
 * Compute uppercase SHA-256 tx hashes for successful Cosmos/THORChain L1
 * transactions present in a CometBFT `NewBlock` payload (`block.data.txs`).
 * For THORChain `MsgDeposit` swaps, the block height containing the tx IS
 * THORNode's authoritative `consensus_height` (handler_deposit.go).
 */
export function extractBlockTxHashes(payload = {}) {
  const rawTxs = payload?.block?.data?.txs
    || payload?.result?.block?.data?.txs
    || null;
  if (!Array.isArray(rawTxs) || rawTxs.length === 0) return [];
  const txResults = payload?.result_finalize_block?.tx_results
    || payload?.result?.txs_results
    || payload?.tx_results
    || null;
  const hasMatchingResults = Array.isArray(txResults) && txResults.length === rawTxs.length;
  const hashes = [];
  for (let i = 0; i < rawTxs.length; i += 1) {
    if (hasMatchingResults && safeInt(txResults[i]?.code, 0) !== 0) {
      continue;
    }
    const encoded = rawTxs[i];
    if (typeof encoded !== 'string' || !encoded) continue;
    try {
      const bytes = Buffer.from(encoded, 'base64');
      if (bytes.length === 0) continue;
      hashes.push(createHash('sha256').update(bytes).digest('hex').toUpperCase());
    } catch {
      // Ignore malformed tx bytes.
    }
  }
  return hashes;
}

/**
 * Pure parser for THORChain finalized block events (works identically on live
 * WS NewBlock `data` payloads and RPC `/block_results` `result` payloads).
 *
 * Reads ONLY finalize/end-block events (never txs_results) and ignores events
 * inside nested schedule_start..schedule_end blocks.
 */
export function parseRapidSwapBlockEvents(payload = {}, options = {}) {
  const height = Math.max(
    0,
    safeInt(
      options.height
      ?? payload?.block?.header?.height
      ?? payload?.result?.height
      ?? payload?.height,
      0
    )
  );
  const blockTime = normalizeIsoTime(
    options.blockTime
    ?? payload?.block?.header?.time
    ?? payload?.blockTime
    ?? payload?.block_time
  );
  const events = extractFinalizeEvents(payload);
  const blockTxHashes = extractBlockTxHashes(payload);

  const swaps = [];
  const streamingSwaps = [];
  const rapidCandidates = [];
  const refundedStreamingSwaps = [];
  const affiliateFees = new Map();
  const scheduledOutbounds = new Map();
  const outbounds = new Map();
  const fees = new Map();
  const refunds = new Map();
  const limitSwapCloses = new Set();
  let latestSwapEvent = null;
  let scheduleDepth = 0;

  for (const event of events) {
    const type = safeString(event?.type).toLowerCase();
    if (type === 'schedule_start') {
      scheduleDepth += 1;
      continue;
    }
    if (type === 'schedule_end') {
      scheduleDepth = Math.max(0, scheduleDepth - 1);
      continue;
    }
    if (scheduleDepth > 0) continue;

    if (type === 'swap') {
      const attrs = decodeEventAttributes(event);
      if (safeString(attrs.stable_reserve).toLowerCase() === 'true') {
        continue;
      }
      const txId = safeString(attrs.id).toUpperCase();
      if (!txId) continue;
      const inCoin = parseRapidSwapCoinString(attrs.coin);
      const outCoin = parseRapidSwapCoinString(attrs.emit_asset);
      const swap = {
        txId,
        pool: safeString(attrs.pool).toUpperCase(),
        from: safeString(attrs.from),
        to: safeString(attrs.to),
        chain: safeString(attrs.chain),
        coin: safeString(attrs.coin),
        emitAsset: safeString(attrs.emit_asset),
        memo: safeString(attrs.memo),
        liquidityFeeInRune: parseNonNegativeBigInt(attrs.liquidity_fee_in_rune).toString(),
        swapSlip: Math.max(0, safeInt(attrs.swap_slip, 0)),
        streamingQuantity: Math.max(0, safeInt(attrs.streaming_swap_quantity, 0)),
        streamingCount: Math.max(0, safeInt(attrs.streaming_swap_count, 0))
      };
      swaps.push(swap);
      latestSwapEvent = {
        height,
        date: blockTime,
        status: 'success',
        tx_id: txId,
        source_asset: inCoin?.asset || '',
        target_asset: outCoin?.asset || ''
      };
      continue;
    }

    if (type === 'streaming_swap') {
      const attrs = decodeEventAttributes(event);
      const txId = safeString(attrs.tx_id || attrs.tx_hash).toUpperCase();
      const interval = safeInt(attrs.interval, -1);
      const quantity = safeInt(attrs.quantity, 0);
      const count = safeInt(attrs.count, 0);
      const lastHeight = Math.max(0, safeInt(attrs.last_height, height));
      const inCoin = parseRapidSwapCoinString(attrs.in);
      const outCoin = parseRapidSwapCoinString(attrs.out);
      const inAmount = parseNonNegativeBigInt(inCoin?.amount);
      const outAmount = parseNonNegativeBigInt(outCoin?.amount);
      const failedSwaps = parseFailedSwapsList(attrs.failed_swaps);
      const fullyRefunded = inAmount <= 0n || outAmount <= 0n;

      const parsedStreaming = {
        tx_id: txId,
        interval,
        quantity,
        count,
        last_height: lastHeight,
        deposit: safeString(attrs.deposit),
        in: safeString(attrs.in),
        out: safeString(attrs.out),
        inAmount,
        outAmount,
        failedSwaps,
        failedSwapReasons: safeString(attrs.failed_swap_reasons),
        fullyRefunded
      };
      streamingSwaps.push(parsedStreaming);

      // Candidate rapid predicate: interval === 0, quantity > 1, count > 0
      // (admits partial rapid swaps where count < quantity && count > blocks_used,
      // and rejects 100%-refunded streaming swaps where in=0 or out=0).
      if (txId && interval === 0 && quantity > 1 && count > 0) {
        if (fullyRefunded) {
          refundedStreamingSwaps.push(parsedStreaming);
        } else {
          rapidCandidates.push(parsedStreaming);
        }
      }
      continue;
    }

    if (type === 'affiliate_fee') {
      const attrs = decodeEventAttributes(event);
      const txId = safeString(attrs.tx_id).toUpperCase();
      if (!txId) continue;
      const list = affiliateFees.get(txId) || [];
      list.push({
        txId,
        thorname: safeString(attrs.thorname),
        memo: safeString(attrs.memo),
        asset: safeString(attrs.asset),
        feeBps: Math.max(0, safeInt(attrs.fee_bps, 0)),
        feeAmount: parseNonNegativeBigInt(attrs.fee_amount).toString(),
        grossAmount: parseNonNegativeBigInt(attrs.gross_amount).toString()
      });
      affiliateFees.set(txId, list);
      continue;
    }

    if (type === 'scheduled_outbound') {
      const attrs = decodeEventAttributes(event);
      const txId = safeString(attrs.in_hash).toUpperCase();
      if (!txId) continue;
      const list = scheduledOutbounds.get(txId) || [];
      list.push({
        txId,
        toAddress: safeString(attrs.to_address),
        coinAsset: safeString(attrs.coin_asset),
        coinAmount: parseNonNegativeBigInt(attrs.coin_amount),
        memo: safeString(attrs.memo)
      });
      scheduledOutbounds.set(txId, list);
      continue;
    }

    if (type === 'outbound') {
      const attrs = decodeEventAttributes(event);
      const txId = safeString(attrs.in_tx_id).toUpperCase();
      if (!txId) continue;
      const coin = parseRapidSwapCoinString(attrs.coin);
      const list = outbounds.get(txId) || [];
      list.push({
        txId,
        toAddress: safeString(attrs.to),
        coinAsset: coin?.asset || '',
        coinAmount: parseNonNegativeBigInt(coin?.amount),
        coin: safeString(attrs.coin),
        memo: safeString(attrs.memo)
      });
      outbounds.set(txId, list);
      continue;
    }

    if (type === 'fee') {
      const attrs = decodeEventAttributes(event);
      const txId = safeString(attrs.tx_id).toUpperCase();
      if (!txId) continue;
      fees.set(txId, safeString(attrs.coins));
      continue;
    }

    if (type === 'refund') {
      const attrs = decodeEventAttributes(event);
      const txId = safeString(attrs.id).toUpperCase();
      if (!txId) continue;
      refunds.set(txId, {
        txId,
        from: safeString(attrs.from),
        memo: safeString(attrs.memo),
        coin: safeString(attrs.coin)
      });
      continue;
    }

    if (type === 'limit_swap_close') {
      const attrs = decodeEventAttributes(event);
      const txId = safeString(attrs.txid || attrs.tx_id).toUpperCase();
      if (txId) limitSwapCloses.add(txId);
    }
  }

  return {
    height,
    blockTime,
    eventsCount: events.length,
    blockTxHashes,
    swaps,
    streamingSwaps,
    rapidCandidates,
    refundedStreamingSwaps,
    affiliateFees,
    scheduledOutbounds,
    outbounds,
    fees,
    refunds,
    limitSwapCloses,
    latestSwapEvent
  };
}

function selectUserOutbound(parsed, txId, targetAsset, grossOutAmount, memoDestination) {
  const normalizedTarget = safeString(targetAsset).toUpperCase();
  const normalizedDest = safeString(memoDestination).toLowerCase();
  const matchesCandidate = (entry) => (
    entry
    && entry.coinAmount > 0n
    && (grossOutAmount <= 0n || entry.coinAmount <= grossOutAmount)
    && (!normalizedTarget || safeString(entry.coinAsset).toUpperCase() === normalizedTarget)
  );
  const pickPreferred = (entries) => {
    const matching = (entries || []).filter(matchesCandidate);
    if (!matching.length) return null;
    if (normalizedDest) {
      const exactDest = matching.find((entry) => entry.toAddress.toLowerCase() === normalizedDest);
      if (exactDest) return exactDest;
    }
    return matching[0];
  };
  return pickPreferred(parsed.scheduledOutbounds.get(txId))
    || pickPreferred(parsed.outbounds.get(txId))
    || null;
}

function averageSubSwapSlip(subSwapSlips) {
  if (!(subSwapSlips instanceof Map) || subSwapSlips.size === 0) return 0;
  let total = 0;
  for (const slip of subSwapSlips.values()) {
    total += Number(slip) || 0;
  }
  return Math.round(total / subSwapSlips.size);
}

async function lookupStoredBlockTime(client, height) {
  if (!client || typeof client.query !== 'function' || !(height > 0)) return '';
  try {
    const { rows } = await client.query(
      `select block_time from chain_block_headers where height = $1 limit 1`,
      [height]
    );
    return normalizeIsoTime(rows?.[0]?.block_time);
  } catch {
    return '';
  }
}

const MAX_PREVIEW_ROW_BYTES = 800;

export function buildCompactRapidSwapPreviewRow(row = {}) {
  const legVolumeUsd = getRapidSwapLegVolumeUsd(row);
  const routeVolumeUsd = getRapidSwapRouteVolumeUsd(row);
  const compact = {
    tx_id: safeString(row.tx_id).toUpperCase(),
    action_height: Math.max(0, safeInt(row.action_height, 0)),
    action_date: normalizeIsoTime(row.action_date),
    observed_at: normalizeIsoTime(row.observed_at),
    source_asset: safeString(row.source_asset).slice(0, 128),
    target_asset: safeString(row.target_asset).slice(0, 128),
    leg_volume_usd: legVolumeUsd,
    route_volume_usd: routeVolumeUsd,
    comparable_volume_usd: legVolumeUsd,
    streaming_quantity: Math.max(0, safeInt(row.streaming_quantity, 0)),
    streaming_count: Math.max(0, safeInt(row.streaming_count, 0)),
    blocks_used: Math.max(0, safeInt(row.blocks_used, 0)),
    affiliate: safeString(row.affiliate).slice(0, 64),
    is_limit_order: Boolean(row.is_limit_order)
  };
  if (Buffer.byteLength(JSON.stringify(compact), 'utf8') >= MAX_PREVIEW_ROW_BYTES) {
    compact.source_asset = compact.source_asset.slice(0, 64);
    compact.target_asset = compact.target_asset.slice(0, 64);
    compact.affiliate = compact.affiliate.slice(0, 24);
  }
  return compact;
}

/**
 * Stateful WebSocket + RPC block-stream rapid-swap processor for
 * `boonetools-chain-stream-listener.service`.
 *
 * Wave 2 listener.js wiring (~10 lines):
 *   const rapidWs = createRapidSwapWsProcessor({ log });
 *   // On each fresh NewBlock:
 *   if (config.rapidSwapsWsIngestionEnabled) {
 *     await rapidWs.processBlock(data, { blockHeight, blockTime });
 *   }
 *   // In sendHeartbeat():
 *   writeRapidSwapListenerHeartbeat({ ..., stats_json: { ...baseStats, ...rapidWs.getStats() } });
 */
export function createRapidSwapWsProcessor(options = {}) {
  const staticClient = options.client || null;
  const acquireClient = options.getClient || getPoolClient;
  const resolveTx = options.resolveTx || fetchThorchainTx;
  const persistSwap = options.upsertSwap || upsertRapidSwap;
  const persistCandidate = options.upsertCandidate || upsertRapidSwapCandidate;
  const advanceWatermark = options.advanceWatermark || advanceRapidSwapSyncWatermark;
  const pruneCandidates = options.pruneCandidates || pruneResolvedRapidSwapCandidates;
  const rpcRequest = options.rpcRequest || fetchThorchainRpc;
  const livePreviewEnabled = options.livePreviewEnabled ?? config.rapidSwapsLivePreviewEnabled;
  const liveModelHintsEnabled = options.liveModelHintsEnabled ?? config.liveModelHintsEnabled;
  const notifyPreview = options.notifyRapidSwapPreview || notifyRapidSwapPreview;
  const notifyReady = options.notifyModelReady || notifyModelReady;
  const notifyClientOverride = options.notifyClient || options.pool || null;
  const log = typeof options.log === 'function' ? options.log : () => {};
  const maxInFlight = Math.max(100, safeInt(options.maxInFlight, DEFAULT_MAX_IN_FLIGHT));
  const maxTxBlockHeights = Math.max(100, safeInt(options.maxTxBlockHeights, DEFAULT_MAX_TX_BLOCK_HEIGHTS));
  const inFlightTtlBlocks = Math.max(50, safeInt(options.inFlightTtlBlocks, DEFAULT_IN_FLIGHT_TTL_BLOCKS));
  const defaultRepairMaxBlocks = Math.max(1, safeInt(options.repairMaxBlocks, DEFAULT_REPAIR_MAX_BLOCKS));

  let cachedPriceIndex = null;
  let cachedPriceIndexAt = 0;
  const inFlight = new Map();
  const txBlockHeights = new Map();
  const recentBlockTimes = new Map();

  let lastBlockHeight = 0;
  let lastBlockReceivedAt = 0;
  let contiguousSinceHeight = 0;
  let contiguousThroughHeight = 0;
  let blocksProcessed = 0;
  let streamingSwapEventsSeen = 0;
  let rapidSwapsIngested = 0;
  let rapidSwapsSkippedRefunded = 0;
  let rapidSwapsSkippedNonRapid = 0;
  let thornodeTxLookups = 0;
  let rapidCandidatesDeferred = 0;
  let lastRapidSwapAt = 0;
  let lastRepairedHeight = 0;
  let latestSwapAction = null;

  async function withDbClient(explicitClient, callback) {
    if (explicitClient) return callback(explicitClient);
    if (staticClient) return callback(staticClient);
    const dbClient = await acquireClient();
    try {
      return await callback(dbClient);
    } finally {
      dbClient?.release?.();
    }
  }

  async function getPriceIndex(dbClient) {
    if (typeof options.getPriceIndex === 'function') {
      return options.getPriceIndex(dbClient);
    }
    const now = Date.now();
    if (cachedPriceIndex && (now - cachedPriceIndexAt) < PRICE_INDEX_TTL_MS) {
      return cachedPriceIndex;
    }
    const coreModel = await getThorNodeCoreSnapshot({
      client: dbClient,
      allowStale: true
    });
    cachedPriceIndex = await fetchRapidSwapPriceIndex({
      coreSnapshot: coreModel,
      allowStaleCore: true
    });
    cachedPriceIndexAt = now;
    return cachedPriceIndex;
  }

  function rememberBlockTime(height, blockTime) {
    if (!(height > 0) || !blockTime) return;
    recentBlockTimes.set(height, blockTime);
    while (recentBlockTimes.size > RECENT_BLOCK_TIMES_LIMIT) {
      recentBlockTimes.delete(recentBlockTimes.keys().next().value);
    }
  }

  function recordSwapIntoInFlight(swap, height, blockTime) {
    const isUserStreamingSubSwap = swap.streamingQuantity > 1;
    let entry = inFlight.get(swap.txId);
    if (!entry && !isUserStreamingSubSwap) {
      return;
    }
    if (!entry) {
      entry = {
        txId: swap.txId,
        firstHeight: height,
        firstBlockTime: blockTime,
        firstSubSwapCount: swap.streamingCount > 0 ? swap.streamingCount : 0,
        lastSeenHeight: height,
        memo: swap.memo,
        sourceAddress: swap.from,
        liquidityFeeRune: 0n,
        subSwapSlips: new Map()
      };
      inFlight.set(swap.txId, entry);
    }
    entry.lastSeenHeight = Math.max(entry.lastSeenHeight, height);
    entry.liquidityFeeRune += parseNonNegativeBigInt(swap.liquidityFeeInRune);
    if (isUserStreamingSubSwap) {
      if (!entry.memo && swap.memo) entry.memo = swap.memo;
      if (!entry.sourceAddress && swap.from) entry.sourceAddress = swap.from;
      if (height > 0 && (entry.firstHeight <= 0 || height < entry.firstHeight)) {
        entry.firstHeight = height;
        entry.firstBlockTime = blockTime || entry.firstBlockTime;
      }
      if (swap.streamingCount > 0 && (entry.firstSubSwapCount <= 0 || swap.streamingCount < entry.firstSubSwapCount)) {
        entry.firstSubSwapCount = swap.streamingCount;
      }
      const slipKey = `${height}:${swap.streamingCount}`;
      entry.subSwapSlips.set(slipKey, (entry.subSwapSlips.get(slipKey) || 0) + swap.swapSlip);
    }
  }

  function pruneInFlight(currentHeight) {
    if (currentHeight > 0) {
      for (const [txId, entry] of inFlight) {
        if (currentHeight - entry.lastSeenHeight > inFlightTtlBlocks) {
          inFlight.delete(txId);
        }
      }
      for (const [txId, entry] of txBlockHeights) {
        if (currentHeight - entry.height > inFlightTtlBlocks) {
          txBlockHeights.delete(txId);
        }
      }
    }
    while (inFlight.size > maxInFlight) {
      inFlight.delete(inFlight.keys().next().value);
    }
    while (txBlockHeights.size > maxTxBlockHeights) {
      txBlockHeights.delete(txBlockHeights.keys().next().value);
    }
  }

  async function processCandidate(candidate, parsed, dbClient, { emitPreview = true, blockState = null } = {}) {
    const txId = candidate.tx_id;
    const tracked = inFlight.get(txId) || null;
    inFlight.delete(txId);
    const blockTxEntry = txBlockHeights.get(txId) || null;
    txBlockHeights.delete(txId);

    const affiliateEvents = parsed.affiliateFees.get(txId) || [];
    const refundEvent = parsed.refunds.get(txId) || null;
    const blockMemo = tracked?.memo || affiliateEvents[0]?.memo || refundEvent?.memo || '';
    const blockSourceAddress = tracked?.sourceAddress || refundEvent?.from || '';
    const isLimitOrder = parsed.limitSwapCloses.has(txId) || blockMemo.startsWith('=<');

    // Only call THORNode /thorchain/tx/{txId} (at most ONCE, never twice, no 5s
    // sleep) when block-stream data cannot prove consensus_height or memo:
    //  - If the tx hash appeared in `block.data.txs` (THORChain L1 MsgDeposit),
    //    its block height IS `consensus_height` even when sub-swap 0 failed.
    //  - Otherwise, for non-limit swaps, `failed_swaps` is 0-indexed (`0` = 1st
    //    sub-swap = `streaming_swap_count === 1`), so a tracked first sub-swap
    //    without `"0"` in `failed_swaps` already proves `consensus_height`.
    const knownBlockStartHeight = blockTxEntry?.height > 0 ? blockTxEntry.height : 0;
    const firstSubSwapFailed = candidate.failedSwaps.includes('0');
    const hasAuthoritativeStartHeight = knownBlockStartHeight > 0
      || (
        !isLimitOrder
        && Boolean(tracked)
        && tracked.firstHeight > 0
        && tracked.firstSubSwapCount === 1
        && !firstSubSwapFailed
      );
    const needsTxLookup = !blockMemo || !hasAuthoritativeStartHeight;

    let observedTx = null;
    if (needsTxLookup && !blockState?.txLookupRateLimited) {
      thornodeTxLookups += 1;
      try {
        observedTx = await resolveTx(txId);
      } catch (error) {
        if (blockState && isTxLookupBackoffError(error)) {
          blockState.txLookupRateLimited = true;
        }
        observedTx = null;
      }
    }

    const observedConsensusHeight = Math.max(0, safeInt(observedTx?.consensus_height, 0));
    const memo = blockMemo || safeString(observedTx?.observed_tx?.tx?.memo);
    const sourceAddress = blockSourceAddress || safeString(observedTx?.observed_tx?.tx?.from_address);
    const startHeight = observedConsensusHeight > 0
      ? observedConsensusHeight
      : (knownBlockStartHeight > 0 ? knownBlockStartHeight : (tracked?.firstHeight || 0));
    const lastHeight = Math.max(startHeight, candidate.last_height || parsed.height);

    // If we needed a THORNode tx lookup to prove authoritative consensus_height
    // or memo (e.g. failed sub-swap 0, missed sub-swap 1, or limit swap) and it
    // failed transiently, defer to rapid_swap_candidates with all block-stream
    // metrics preserved so the scheduler can finish it on retry.
    const grossOutCoinForDefer = parseRapidSwapCoinString(candidate.out);
    const memoDestForDefer = getRapidSwapDestinationAddressFromMemo(memo);
    const userOutForDefer = selectUserOutbound(
      parsed,
      txId,
      grossOutCoinForDefer?.asset || '',
      candidate.outAmount,
      memoDestForDefer
    );
    const netOutForDefer = userOutForDefer
      ? `${userOutForDefer.coinAmount.toString()} ${userOutForDefer.coinAsset}`
      : '';
    const affiliateForDefer = getRapidSwapAffiliateFromMemo(memo)
      || affiliateEvents.map((e) => e.thorname).filter(Boolean).join('/');
    if (!memo || startHeight <= 0 || (needsTxLookup && !observedTx)) {
      const deferredHint = normalizeRapidSwapHint({
        source: 'ws',
        tx_id: txId,
        memo,
        source_address: sourceAddress,
        observed_height: parsed.height || lastHeight,
        last_height: lastHeight,
        deposit: candidate.deposit,
        in: candidate.in,
        out: candidate.out,
        raw_hint: {
          source: 'ws',
          interval: candidate.interval,
          quantity: candidate.quantity,
          count: candidate.count,
          last_height: lastHeight,
          destination_address: userOutForDefer?.toAddress || memoDestForDefer,
          net_out: netOutForDefer,
          liquidity_fee_base: tracked ? tracked.liquidityFeeRune.toString() : '0',
          swap_slip_bps: tracked ? String(averageSubSwapSlip(tracked.subSwapSlips)) : '0',
          affiliate: affiliateForDefer,
          is_limit_order: isLimitOrder || memo.startsWith('=<'),
          failed_swaps: candidate.failedSwaps,
          ...(observedTx ? { observed_tx: observedTx } : {})
        }
      });
      await persistCandidate(dbClient, deferredHint, {
        status: RAPID_SWAP_CANDIDATE_STATUS.PENDING,
        last_error: 'Awaiting THORNode tx metadata for start height or memo'
      });
      rapidCandidatesDeferred += 1;
      return { status: 'deferred', row: null };
    }

    const blocksUsed = lastHeight >= startHeight ? lastHeight - startHeight + 1 : 0;
    if (blocksUsed > 0 && candidate.count <= blocksUsed) {
      rapidSwapsSkippedNonRapid += 1;
      return { status: 'not_rapid', row: null };
    }

    const grossOutCoin = parseRapidSwapCoinString(candidate.out);
    const memoDestination = getRapidSwapDestinationAddressFromMemo(memo);
    const userOutbound = selectUserOutbound(
      parsed,
      txId,
      grossOutCoin?.asset || '',
      candidate.outAmount,
      memoDestination
    );
    const destinationAddress = userOutbound?.toAddress || memoDestination;
    const netOut = userOutbound
      ? `${userOutbound.coinAmount.toString()} ${userOutbound.coinAsset}`
      : '';
    const affiliate = getRapidSwapAffiliateFromMemo(memo)
      || affiliateEvents.map((event) => event.thorname).filter(Boolean).join('/');
    const liquidityFeeBase = tracked ? tracked.liquidityFeeRune.toString() : '0';
    const swapSlipBps = tracked ? averageSubSwapSlip(tracked.subSwapSlips) : 0;

    const actionDate = (startHeight === blockTxEntry?.height && blockTxEntry?.blockTime)
      || (startHeight === tracked?.firstHeight && tracked?.firstBlockTime)
      || recentBlockTimes.get(startHeight)
      || await lookupStoredBlockTime(dbClient, startHeight)
      || parsed.blockTime
      || new Date().toISOString();
    const observedAt = parsed.blockTime || new Date().toISOString();

    const priceIndex = await getPriceIndex(dbClient);
    const resolution = await resolveRapidSwapHint({
      source: 'ws',
      tx_id: txId,
      memo,
      source_address: sourceAddress,
      destination_address: destinationAddress,
      affiliate,
      action_height: startHeight,
      observed_height: startHeight,
      last_height: lastHeight,
      deposit: candidate.deposit,
      in: candidate.in,
      out: candidate.out,
      net_out: netOut,
      liquidity_fee_base: liquidityFeeBase,
      swap_slip_bps: String(swapSlipBps),
      is_limit_order: isLimitOrder || memo.startsWith('=<'),
      raw_hint: {
        source: 'ws',
        interval: candidate.interval,
        quantity: candidate.quantity,
        count: candidate.count,
        action_height: startHeight,
        last_height: lastHeight,
        destination_address: destinationAddress,
        affiliate,
        net_out: netOut,
        liquidity_fee_base: liquidityFeeBase,
        swap_slip_bps: String(swapSlipBps),
        is_limit_order: isLimitOrder || memo.startsWith('=<'),
        ...(observedTx ? { observed_tx: observedTx } : {})
      }
    }, {
      skipTxFetch: true,
      priceIndex,
      observedAt,
      actionDate,
      source: 'ws'
    });

    if (!resolution.row) {
      if (resolution.terminal) {
        rapidSwapsSkippedNonRapid += 1;
        return { status: 'not_rapid', row: null };
      }
      await persistCandidate(dbClient, resolution.hint, {
        status: RAPID_SWAP_CANDIDATE_STATUS.PENDING,
        last_error: resolution.error?.message || 'Deferred rapid swap candidate'
      });
      rapidCandidatesDeferred += 1;
      return { status: 'deferred', row: null };
    }

    // Fast-path: upsert directly into rapid_swaps WITHOUT writing a
    // rapid_swap_candidates row (avoids the 119 MB table bloat from June 2026).
    await persistSwap(dbClient, resolution.row);
    rapidSwapsIngested += 1;
    lastRapidSwapAt = Date.now();
    // Strictly post-commit (after persistSwap's transaction has committed) and
    // ONLY during live processBlock (never inside repairGap).
    if (emitPreview && livePreviewEnabled) {
      const previewRow = buildCompactRapidSwapPreviewRow(resolution.row);
      if (previewRow.tx_id) {
        await Promise.resolve(
          notifyPreview(dbClient, {
            height: parsed.height,
            swap: previewRow
          }, { maxBytes: MAX_PREVIEW_ROW_BYTES })
        ).catch(() => {});
      }
    }
    log(
      `Rapid swap ingested (ws): ${resolution.row.tx_id} ` +
      `${resolution.row.source_asset} -> ${resolution.row.target_asset}, ` +
      `$${resolution.row.comparable_volume_usd}, ` +
      `${resolution.row.streaming_count}/${resolution.row.streaming_quantity} subs in ${resolution.row.blocks_used} blks` +
      `${resolution.row.affiliate ? ` [${resolution.row.affiliate}]` : ''}`
    );
    return { status: 'ingested', row: resolution.row };
  }

  async function processBlock(data, callOptions = {}) {
    const parsed = parseRapidSwapBlockEvents(data, {
      height: callOptions.blockHeight,
      blockTime: callOptions.blockTime
    });
    if (parsed.height > 0) {
      lastBlockHeight = Math.max(lastBlockHeight, parsed.height);
      lastBlockReceivedAt = Date.now();
      blocksProcessed += 1;
      rememberBlockTime(parsed.height, parsed.blockTime);
    }
    if (parsed.latestSwapEvent) {
      latestSwapAction = parsed.latestSwapEvent;
    }
    if (parsed.streamingSwaps.length > 0) {
      streamingSwapEventsSeen += parsed.streamingSwaps.length;
    }

    // Index THORChain L1 tx hashes from `block.data.txs` before processing
    // streaming_swap completions so 1-block and failed-subswap-0 MsgDeposit
    // swaps resolve exact consensus_height with 0 /thorchain/tx lookups.
    if (parsed.height > 0 && Array.isArray(parsed.blockTxHashes) && parsed.blockTxHashes.length > 0) {
      for (const txHash of parsed.blockTxHashes) {
        if (!txBlockHeights.has(txHash)) {
          txBlockHeights.set(txHash, { height: parsed.height, blockTime: parsed.blockTime });
        }
      }
    }

    // Record ALL swap events in this block first (including same-block affiliate
    // conversion swaps emitted after streaming_swap) so liquidity_fee_in_rune
    // matches Midgard to 0 e8.
    for (const swap of parsed.swaps) {
      recordSwapIntoInFlight(swap, parsed.height, parsed.blockTime);
    }

    // Evict 100%-refunded streaming swaps from inFlight without persisting.
    for (const refunded of parsed.refundedStreamingSwaps) {
      inFlight.delete(refunded.tx_id);
      txBlockHeights.delete(refunded.tx_id);
      rapidSwapsSkippedRefunded += 1;
    }

    const rows = [];
    let ingested = 0;
    let skippedNonRapid = 0;
    let deferred = 0;

    if (parsed.rapidCandidates.length > 0) {
      const emitPreview = callOptions.emitPreview !== false;
      const seen = new Set();
      const blockState = { txLookupRateLimited: false };
      await withDbClient(callOptions.client, async (dbClient) => {
        for (const candidate of parsed.rapidCandidates) {
          if (seen.has(candidate.tx_id)) continue;
          seen.add(candidate.tx_id);
          try {
            const outcome = await processCandidate(candidate, parsed, dbClient, { emitPreview, blockState });
            if (outcome.status === 'ingested' && outcome.row) {
              ingested += 1;
              rows.push(outcome.row);
            } else if (outcome.status === 'not_rapid') {
              skippedNonRapid += 1;
            } else if (outcome.status === 'deferred') {
              deferred += 1;
            }
          } catch (error) {
            const fallbackHint = normalizeRapidSwapHint({
              source: 'ws',
              tx_id: candidate.tx_id,
              observed_height: parsed.height || candidate.last_height,
              last_height: candidate.last_height,
              deposit: candidate.deposit,
              in: candidate.in,
              out: candidate.out,
              raw_hint: {
                interval: candidate.interval,
                quantity: candidate.quantity,
                count: candidate.count,
                last_height: candidate.last_height,
                failed_swaps: candidate.failedSwaps
              }
            });
            await persistCandidate(dbClient, fallbackHint, {
              status: RAPID_SWAP_CANDIDATE_STATUS.PENDING,
              last_error: error?.message || 'Transient WS rapid-swap error'
            }).catch(() => {});
            rapidCandidatesDeferred += 1;
            deferred += 1;
            log(`Deferred rapid swap ${candidate.tx_id}: ${error?.message || error}`);
          }
        }
      });
    }

    pruneInFlight(parsed.height);

    if (parsed.height > 0) {
      if (contiguousThroughHeight <= 0) {
        contiguousSinceHeight = parsed.height;
        contiguousThroughHeight = parsed.height;
      } else if (parsed.height === contiguousThroughHeight + 1) {
        contiguousThroughHeight = parsed.height;
      } else if (parsed.height > contiguousThroughHeight + 1) {
        contiguousSinceHeight = parsed.height;
        contiguousThroughHeight = parsed.height;
      }
    }

    return {
      height: parsed.height,
      ingested,
      skippedRefunded: parsed.refundedStreamingSwaps.length,
      skippedNonRapid,
      deferred,
      rows
    };
  }

  async function repairGap({
    fromHeight,
    toHeight,
    client,
    signal,
    maxBlocks = defaultRepairMaxBlocks,
    updateWatermark = true
  } = {}) {
    const start = Math.max(1, safeInt(fromHeight, 0));
    const end = Math.max(0, safeInt(toHeight, 0));
    if (start <= 0 || end < start) {
      return { repairedBlocks: 0, ingested: 0, deferred: 0, truncated: false, reachedHeight: end };
    }
    const span = end - start + 1;
    const boundedEnd = span > maxBlocks ? start + maxBlocks - 1 : end;
    const truncated = boundedEnd < end;

    let repairedBlocks = 0;
    let ingested = 0;
    let deferred = 0;

    await withDbClient(client, async (dbClient) => {
      const storedTimes = new Map();
      if (typeof dbClient?.query === 'function') {
        const { rows } = await dbClient.query(
          `select height, block_time from chain_block_headers where height between $1 and $2`,
          [start, boundedEnd]
        ).catch(() => ({ rows: [] }));
        for (const row of rows || []) {
          const iso = normalizeIsoTime(row.block_time);
          if (iso) storedTimes.set(Number(row.height), iso);
        }
      }

      for (let height = start; height <= boundedEnd; height += 1) {
        signal?.throwIfAborted?.();
        const blockResults = await rpcRequest('/block_results', { height }, {
          cooldownClient: dbClient,
          signal,
          cooldownScope: 'rapid-swaps-rpc-repair'
        });
        const outcome = await processBlock(blockResults, {
          blockHeight: height,
          blockTime: storedTimes.get(height) || recentBlockTimes.get(height) || '',
          client: dbClient,
          emitPreview: false
        });
        repairedBlocks += 1;
        ingested += outcome.ingested;
        deferred += outcome.deferred;
      }

      lastRepairedHeight = Math.max(lastRepairedHeight, boundedEnd);
      if (!truncated && updateWatermark !== false) {
        await advanceWatermark(dbClient, {
          height: boundedEnd,
          observedAt: new Date().toISOString(),
          clearLagging: true
        }).catch(() => {});
        await pruneCandidates(dbClient, { olderThanDays: 7 }).catch(() => {});
      }
    });

    if (ingested > 0 && liveModelHintsEnabled) {
      let notifyTarget = notifyClientOverride || client || staticClient;
      if (!notifyTarget && config.databaseUrl) {
        try {
          const { pool } = await import('../db/pool.js');
          notifyTarget = pool;
        } catch {
          notifyTarget = null;
        }
      }
      if (
        typeof options.notifyModelReady === 'function'
        || (notifyTarget && typeof notifyTarget.query === 'function')
      ) {
        const committedAt = new Date().toISOString();
        await Promise.resolve(notifyReady(notifyTarget, {
          model: ANALYTICS_READ_MODEL_KEYS.rapidSwaps,
          revision: `repair:${committedAt}#${boundedEnd}`,
          height: boundedEnd,
          committedAt,
          meta: {
            origin: 'repair_gap',
            ingested,
            repairedBlocks
          }
        })).catch(() => {});
      }
    }

    return {
      repairedBlocks,
      ingested,
      deferred,
      truncated,
      reachedHeight: boundedEnd
    };
  }

  function getStats() {
    return {
      ws_mode: 'finalize_block_events',
      last_block: lastBlockHeight,
      last_block_received_at: lastBlockReceivedAt > 0 ? new Date(lastBlockReceivedAt).toISOString() : null,
      contiguous_since_height: contiguousSinceHeight > 0 ? contiguousSinceHeight : null,
      contiguous_through_height: contiguousThroughHeight > 0 ? contiguousThroughHeight : null,
      blocks_processed: blocksProcessed,
      streaming_swap_events_seen: streamingSwapEventsSeen,
      rapid_swaps_ingested: rapidSwapsIngested,
      rapid_swaps_skipped_refunded: rapidSwapsSkippedRefunded,
      rapid_swaps_skipped_non_rapid: rapidSwapsSkippedNonRapid,
      thornode_tx_lookups: thornodeTxLookups,
      rapid_candidates_deferred: rapidCandidatesDeferred,
      last_rapid_swap_at: lastRapidSwapAt > 0 ? new Date(lastRapidSwapAt).toISOString() : null,
      last_repaired_height: lastRepairedHeight,
      in_flight_count: inFlight.size,
      latest_swap_action: latestSwapAction
    };
  }

  return {
    processBlock,
    repairGap,
    getStats,
    getLatestSwapAction: () => latestSwapAction
  };
}

export async function repairRapidSwapBlockGap(client, options = {}) {
  const processor = createRapidSwapWsProcessor({
    client,
    getPriceIndex: options.getPriceIndex,
    resolveTx: options.resolveTx,
    upsertSwap: options.upsertSwap,
    upsertCandidate: options.upsertCandidate,
    advanceWatermark: options.advanceWatermark,
    pruneCandidates: options.pruneCandidates,
    rpcRequest: options.rpcRequest,
    livePreviewEnabled: options.livePreviewEnabled,
    liveModelHintsEnabled: options.liveModelHintsEnabled,
    notifyRapidSwapPreview: options.notifyRapidSwapPreview,
    notifyModelReady: options.notifyModelReady,
    notifyClient: options.notifyClient,
    pool: options.pool,
    log: options.log,
    repairMaxBlocks: options.maxBlocks
  });
  return processor.repairGap({
    fromHeight: options.fromHeight,
    toHeight: options.toHeight,
    client,
    signal: options.signal,
    maxBlocks: options.maxBlocks,
    updateWatermark: options.updateWatermark
  });
}
