/**
 * Affiliates WebSocket Block Event Ledger & Intraday Live Overlay
 *
 * Parses finalized THORChain block events (`swap` + `affiliate_fee`) from live
 * Tendermint `NewBlock` WebSocket payloads or JSON-RPC `block_results` batches,
 * persists compact per-block tables (`affiliates_ws_blocks`,
 * `affiliates_ws_block_swaps`, `affiliates_ws_block_fees`), repairs gaps via
 * bounded RPC batches, and builds a fail-closed live overlay for today's
 * partial UTC day.
 *
 * Protocol accounting invariants (verified against ThorNode v3):
 * 1. Double-swaps (L1 -> RUNE -> L1) emit two `swap` events sharing `id` and
 *    `streaming_swap_count`; volume is counted ONCE (input-side gross RUNE),
 *    while `liquidity_fee_in_rune` is summed across both legs.
 * 2. Multi-block streaming swaps share one `id`; volume and TC fees sum across
 *    sub-swaps while unique swap counts use `count(distinct tx_id)`.
 * 3. Protocol-internal `affiliateSwapToRune` conversion swaps (memo
 *    `=:THOR.RUNE:<addr>:0:<aff>:0`, emit `THOR.RUNE`) are excluded from user
 *    swap volume/TC fees/counts when matched against `affiliate_fee` events
 *    (both same-block and within a short cross-block window), and same-block
 *    matches supply exact executed RUNE for non-RUNE `affiliate_fee` events.
 * 4. Non-RUNE `affiliate_fee` events without a same-block conversion swap are
 *    priced into RUNE using `thornode-core:v1` pool ratios and into USD cents
 *    using the block's RUNE/USD price.
 */

import { config } from '../lib/config.js';
import { coreSnapshotValue, getThorNodeCoreSnapshot } from './thornode-core-snapshot.js';
import {
  POOL_ANALYSIS_NATIVE_THOR_POOLS,
  RPC_MAX_BATCH_SIZE,
  computeVolumeUsdE2,
  decodeSwapEventText,
  extractStableSwapImpliedRunePriceE8,
  fetchPoolAnalysisSwapBlockBatch,
  formatE8Decimal,
  parseIsoTimestampNs
} from './pool-analysis-block-swaps.js';

export const AFFILIATES_WS_SOURCE = 'thorchain-block-swaps';
export const AFFILIATES_WS_WRITE_STATUS = Object.freeze({
  COMPLETE_EMPTY: 'complete_empty',
  COMPLETE_NONEMPTY: 'complete_nonempty',
  INCOMPLETE: 'incomplete',
  FAILED: 'failed'
});

const INTEGER_RE = /^\d+$/;
const COIN_RE = /^(\d+)\s+([^\s]+)$/;
const SWAP_MEMO_PREFIXES = new Set(['=', 's', 'swap', '=<']);
const NS_PER_SECOND = 1_000_000_000n;
const NS_PER_MS = 1_000_000n;
const DAY_SECONDS = 86_400;
const DEFAULT_LIVE_MAX_AGE_MS = 15 * 60_000;
const DEFAULT_RETENTION_HOURS = 48;

const PLAINTEXT_EVENT_KEYS = new Set([
  'pool', 'coin', 'emit_asset', 'liquidity_fee_in_rune', 'swap_slip',
  'memo', 'id', 'tx_id', 'thorname', 'rune_address', 'asset', 'fee_amount', 'fee_bps'
]);
const BASE64_EVENT_KEYS = new Set([
  'cG9vbA==', // pool
  'Y29pbg==', // coin
  'ZW1pdF9hc3NldA==', // emit_asset
  'bGlxdWlkaXR5X2ZlZV9pbl9ydW5l', // liquidity_fee_in_rune
  'c3dhcF9zbGlw', // swap_slip
  'bWVtbw==', // memo
  'aWQ=', // id
  'dHhfaWQ=', // tx_id
  'dGhvcm5hbWU=', // thorname
  'cnVuZV9hZGRyZXNz', // rune_address
  'YXNzZXQ=', // asset
  'ZmVlX2Ftb3VudA==', // fee_amount
  'ZmVlX2Jwcw==' // fee_bps
]);

function nonNegativeBigInt(value) {
  if (typeof value === 'bigint') return value >= 0n ? value : null;
  const text = String(value ?? '').trim();
  return INTEGER_RE.test(text) ? BigInt(text) : null;
}

function positiveBigInt(value) {
  const parsed = nonNegativeBigInt(value);
  return parsed !== null && parsed > 0n ? parsed : null;
}

function positiveHeight(value) {
  if (value === null || value === undefined || value === '') return null;
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : null;
}

function isoFromTimeOrNs(rawTime, blockTimeNs) {
  if (typeof rawTime === 'string' && rawTime.trim() && Number.isFinite(Date.parse(rawTime))) {
    return new Date(Date.parse(rawTime)).toISOString();
  }
  if (rawTime instanceof Date && Number.isFinite(rawTime.getTime())) {
    return rawTime.toISOString();
  }
  const ns = positiveBigInt(blockTimeNs);
  if (ns === null) return null;
  return new Date(Number(ns / NS_PER_MS)).toISOString();
}

function decodeStrictBase64(value) {
  if (value === null || value === undefined) return '';
  const text = String(value);
  if (!text) return '';
  return Buffer.from(text, 'base64').toString('utf8');
}

function decodeEventAttributes(attributes = []) {
  const list = Array.isArray(attributes) ? attributes : [];
  let mode = 'auto';
  for (const attr of list) {
    const rawKey = String(attr?.key ?? '');
    if (PLAINTEXT_EVENT_KEYS.has(rawKey)) {
      mode = 'plaintext';
      break;
    }
    if (BASE64_EVENT_KEYS.has(rawKey)) {
      mode = 'base64';
      break;
    }
  }
  const map = new Map();
  for (const attr of list) {
    if (!attr || typeof attr !== 'object') continue;
    const key = mode === 'plaintext'
      ? String(attr.key ?? '')
      : mode === 'base64'
        ? decodeStrictBase64(attr.key)
        : decodeSwapEventText(attr.key);
    const val = mode === 'plaintext'
      ? String(attr.value ?? '')
      : mode === 'base64'
        ? decodeStrictBase64(attr.value)
        : decodeSwapEventText(attr.value);
    map.set(key, val);
  }
  return map;
}

function parseCoinAmountAsset(raw) {
  const match = COIN_RE.exec(String(raw ?? '').trim());
  if (!match) return null;
  return {
    amountE8: BigInt(match[1]),
    asset: match[2].trim().toUpperCase()
  };
}

function isExcludedDerivedAsset(asset) {
  return asset.startsWith('THOR.') && !POOL_ANALYSIS_NATIVE_THOR_POOLS.has(asset);
}

/**
 * Normalizes L1, trade (`~`), synth (`/`), or secured (`-`) asset identifiers
 * into their canonical L1 THORChain pool key (e.g. `ETH-USDC-0X...` -> `ETH.USDC-0X...`).
 */
export function normalizeAssetToPoolKey(rawAsset) {
  const asset = String(rawAsset || '').trim().toUpperCase();
  if (!asset) return '';
  if (asset === 'THOR.RUNE' || asset === 'RUNE') return 'THOR.RUNE';
  if (asset.includes('.')) return asset;
  if (asset.includes('~')) return asset.replace('~', '.');
  if (asset.includes('/')) return asset.replace('/', '.');
  if (asset.includes('-')) return asset.replace('-', '.');
  return asset;
}

/**
 * Extracts Midgard's canonical lowercased affiliate route string from a
 * THORChain swap memo (e.g. `=:BTC.BTC:bc1...:0:-_/t1:10/50` -> `'-_/t1'`).
 * Returns `''` for unaffiliated swaps or non-swap memos (such as
 * `THOR-PREFERRED-ASSET-*` payouts).
 */
export function parseSwapMemoAffiliateRoute(memo) {
  const raw = String(memo ?? '').trim();
  if (!raw) return '';
  const parts = raw.split(':');
  const prefix = String(parts[0] || '').trim().toLowerCase();
  if (!SWAP_MEMO_PREFIXES.has(prefix)) return '';
  const affiliateField = String(parts[4] || '').trim();
  if (!affiliateField) return '';
  const seen = new Set();
  const codes = [];
  for (const seg of affiliateField.split('/')) {
    const code = seg.trim().toLowerCase();
    if (!code || seen.has(code)) continue;
    seen.add(code);
    codes.push(code);
  }
  return codes.join('/');
}

/**
 * Detects ThorNode's internal `affiliateSwapToRune` generated swap memo:
 * `NewSwapMemo(ctx, mgr, THOR.RUNE, affAddr, 0, tnMemo, 0)`
 * -> `=:THOR.RUNE:<affAddr>:0:<aff>:0`.
 */
export function isAffiliateFeeConversionMemo(memo) {
  const raw = String(memo ?? '').trim();
  if (!raw) return false;
  const parts = raw.split(':');
  if (parts.length !== 6) return false;
  if (parts[0] !== '=') return false;
  if (parts[1].toUpperCase() !== 'THOR.RUNE') return false;
  if (!parts[2] || !parts[4]) return false;
  return parts[3] === '0' && parts[5] === '0';
}

function extractFinalizedEvents(payload = {}) {
  const result = payload?.result ?? payload;
  if (result?.result_finalize_block && Object.hasOwn(result.result_finalize_block, 'events')) {
    return result.result_finalize_block.events;
  }
  if (result && Object.hasOwn(result, 'finalize_block_events')) {
    return result.finalize_block_events;
  }
  if (result?.result_end_block && Object.hasOwn(result.result_end_block, 'events')) {
    return result.result_end_block.events;
  }
  if (result && Object.hasOwn(result, 'end_block_events')) {
    return result.end_block_events;
  }
  const finalize = result?.result_finalize_block ?? result?.result_end_block ?? result;
  if (finalize && Object.hasOwn(finalize, 'events')) {
    return finalize.events;
  }
  return undefined;
}

function extractTxResultEvents(payload = {}) {
  const result = payload?.result ?? payload;
  const finalize = result?.result_finalize_block ?? result?.result_end_block ?? result;
  const txResults = Array.isArray(finalize?.tx_results)
    ? finalize.tx_results
    : Array.isArray(finalize?.txs_results)
      ? finalize.txs_results
      : Array.isArray(result?.txs_results)
        ? result.txs_results
        : [];
  const out = [];
  for (const tx of txResults) {
    if (!tx || Number(tx.code || 0) !== 0) continue;
    if (!Array.isArray(tx.events)) continue;
    for (const evt of tx.events) out.push(evt);
  }
  return out;
}

function feeMatchKey(txId, asset, amountE8) {
  return `${String(txId || '').toUpperCase()}::${String(asset || '').toUpperCase()}::${String(amountE8)}`;
}

/**
 * Pure canonical parser for Affiliates WS block events from either Tendermint
 * `NewBlock` payloads or JSON-RPC `block_results`.
 */
export function parseAffiliatesBlock(payload = {}, expectedHeight) {
  if (payload?.error) {
    const err = new Error(String(payload.error?.message || payload.error || 'Affiliates block RPC error'));
    err.code = payload.error?.code;
    throw err;
  }
  const result = payload?.result ?? payload;
  const height = positiveHeight(result?.height ?? result?.block?.header?.height);
  if (height === null || (expectedHeight !== undefined && height !== Number(expectedHeight))) {
    throw new Error('Affiliates block response has the wrong block height');
  }
  const finalizeEvents = extractFinalizedEvents(payload);
  if (finalizeEvents === undefined) {
    throw new Error('Affiliates finalized block events are unavailable');
  }
  if (finalizeEvents !== null && !Array.isArray(finalizeEvents)) {
    throw new Error('Invalid Affiliates finalized block events');
  }

  const rawTime = result?.block?.header?.time ?? payload?.block?.header?.time ?? null;
  const blockTimeNs = rawTime ? parseIsoTimestampNs(rawTime) : null;
  const blockTime = rawTime ? isoFromTimeOrNs(rawTime, blockTimeNs) : null;
  const txEvents = extractTxResultEvents(payload);

  // Pass 1: Extract EventAffiliateFee events from succeeded tx_results and finalize_block_events.
  // Skip any nested schedule_start..schedule_end simulation frames.
  const feeEvents = [];
  let malformedEventCount = 0;

  function scanAffiliateFeeEvents(eventsList) {
    let scheduleDepth = 0;
    for (const event of eventsList || []) {
      const type = decodeSwapEventText(event?.type).toLowerCase();
      if (type === 'schedule_start') {
        scheduleDepth += 1;
        continue;
      }
      if (type === 'schedule_end') {
        scheduleDepth = Math.max(0, scheduleDepth - 1);
        continue;
      }
      if (scheduleDepth > 0 || type !== 'affiliate_fee') continue;

      const attrs = decodeEventAttributes(event?.attributes);
      const rawThorname = String(attrs.get('thorname') || '').trim().toLowerCase();
      const rawRuneAddr = String(attrs.get('rune_address') || '').trim().toLowerCase();
      const thorname = rawThorname || rawRuneAddr;
      const asset = String(attrs.get('asset') || '').trim().toUpperCase();
      const feeAmountE8 = nonNegativeBigInt(attrs.get('fee_amount'));
      const txId = String(attrs.get('tx_id') || '').trim().toUpperCase();

      if (!thorname || !asset || feeAmountE8 === null) {
        malformedEventCount += 1;
        continue;
      }
      if (feeAmountE8 === 0n) continue;

      feeEvents.push({
        eventIndex: feeEvents.length,
        thorname,
        txId,
        asset,
        feeAmountE8,
        matchedSwapEmitRuneE8: null
      });
    }
  }

  scanAffiliateFeeEvents(txEvents);
  scanAffiliateFeeEvents(finalizeEvents);

  // Build quick lookup of same-block affiliate_fee events to match & exclude
  // protocol-internal affiliateSwapToRune swaps and capture their exact RUNE output.
  const unmatchedFeesByKey = new Map();
  for (const fee of feeEvents) {
    if (!fee.txId || fee.asset === 'THOR.RUNE') continue;
    const key = feeMatchKey(fee.txId, fee.asset, fee.feeAmountE8);
    let bucket = unmatchedFeesByKey.get(key);
    if (!bucket) {
      bucket = [];
      unmatchedFeesByKey.set(key, bucket);
    }
    bucket.push(fee);
  }

  // Pass 2: Extract finalized swap events (skipping schedule_start..schedule_end
  // and stable_reserve=true, matching pool-analysis-block-swaps.js).
  let scheduleDepth = 0;
  let swapEventCount = 0;
  let syntheticSeq = 0;
  // Group legs by (txId, routeKey, streamCount) to deduplicate L1->RUNE->L1 double-swap volume.
  const legGroups = new Map();

  for (const event of finalizeEvents || []) {
    const type = decodeSwapEventText(event?.type).toLowerCase();
    if (type === 'schedule_start') {
      scheduleDepth += 1;
      continue;
    }
    if (type === 'schedule_end') {
      scheduleDepth = Math.max(0, scheduleDepth - 1);
      continue;
    }
    if (scheduleDepth > 0 || type !== 'swap') continue;

    const attrs = decodeEventAttributes(event?.attributes);
    if (String(attrs.get('stable_reserve') || '').trim().toLowerCase() === 'true') {
      continue;
    }
    const poolKey = String(attrs.get('pool') || '').trim().toUpperCase();
    const fromCoin = parseCoinAmountAsset(attrs.get('coin'));
    const toCoin = parseCoinAmountAsset(attrs.get('emit_asset'));
    const feeRuneE8 = nonNegativeBigInt(attrs.get('liquidity_fee_in_rune'));
    if (!poolKey || !fromCoin || !toCoin || feeRuneE8 === null) {
      malformedEventCount += 1;
      continue;
    }
    const fromIsRune = fromCoin.asset === 'THOR.RUNE';
    const toIsRune = toCoin.asset === 'THOR.RUNE';
    if (fromIsRune === toIsRune) continue;

    const otherAsset = fromIsRune ? toCoin.asset : fromCoin.asset;
    if (isExcludedDerivedAsset(otherAsset) || isExcludedDerivedAsset(poolKey)) {
      continue;
    }

    const memo = String(attrs.get('memo') || '').trim();
    const rawId = String(attrs.get('id') || '').trim().toUpperCase();
    const txId = rawId || `SYNTH:${height}:${syntheticSeq++}`;
    const streamQty = Number(attrs.get('streaming_swap_quantity') || 0) || 0;
    const streamCount = String(attrs.get('streaming_swap_count') || '0').trim() || '0';

    // Check if this swap is a protocol-internal affiliateSwapToRune conversion swap.
    // AdvSwapQueue v2 sets streaming_swap_quantity=1 on single-shot market swaps,
    // while legacy v1 uses 0; accept streamQty <= 1.
    const conversionMemo = toIsRune && streamQty <= 1 && isAffiliateFeeConversionMemo(memo);
    if (conversionMemo && rawId) {
      const key = feeMatchKey(rawId, fromCoin.asset, fromCoin.amountE8);
      const bucket = unmatchedFeesByKey.get(key);
      if (bucket && bucket.length > 0) {
        const matchedFee = bucket.shift();
        // Record exact RUNE output emitted by the conversion swap and exclude
        // this internal conversion leg from affiliate user swap totals.
        matchedFee.matchedSwapEmitRuneE8 = toCoin.amountE8;
        continue;
      }
    }

    const routeKey = parseSwapMemoAffiliateRoute(memo);
    const legVolumeRuneE8 = fromIsRune ? fromCoin.amountE8 : (toCoin.amountE8 + feeRuneE8);
    swapEventCount += 1;

    const groupKey = `${routeKey}::${txId}::${streamCount}`;
    let group = legGroups.get(groupKey);
    if (!group) {
      group = {
        routeKey,
        txId,
        toRuneVolumeE8: 0n,
        fromRuneVolumeE8: 0n,
        toRuneCount: 0,
        fromRuneCount: 0,
        tcFeesRuneE8: 0n,
        legCount: 0,
        conversionCandidate: false,
        inputAsset: '',
        inputAmountE8: 0n
      };
      legGroups.set(groupKey, group);
    }
    group.legCount += 1;
    group.tcFeesRuneE8 += feeRuneE8;
    if (toIsRune) {
      group.toRuneVolumeE8 += legVolumeRuneE8;
      group.toRuneCount += 1;
    } else {
      group.fromRuneVolumeE8 += legVolumeRuneE8;
      group.fromRuneCount += 1;
    }
    if (conversionMemo && rawId && group.legCount === 1) {
      group.conversionCandidate = true;
      group.inputAsset = fromCoin.asset;
      group.inputAmountE8 = fromCoin.amountE8;
    } else if (group.legCount > 1) {
      // Multi-leg swap cannot be a single-leg affiliateSwapToRune conversion.
      group.conversionCandidate = false;
      group.inputAsset = '';
      group.inputAmountE8 = 0n;
    }
  }

  // Roll up leg groups by (routeKey, txId) within the block so PK is (height, route_key, tx_id).
  const byRouteTx = new Map();
  for (const group of legGroups.values()) {
    // Double-swap (asset->RUNE + RUNE->asset): count executed volume ONCE
    // (input-side gross RUNE), while keeping both legs' TC fees.
    const groupVolumeRuneE8 = (group.toRuneCount > 0 && group.fromRuneCount > 0)
      ? group.toRuneVolumeE8
      : (group.toRuneVolumeE8 + group.fromRuneVolumeE8);

    const key = `${group.routeKey}::${group.txId}`;
    let row = byRouteTx.get(key);
    if (!row) {
      row = {
        routeKey: group.routeKey,
        txId: group.txId,
        volumeRuneE8: 0n,
        tcFeesRuneE8: 0n,
        groupCount: 0,
        feeConversionCandidate: group.conversionCandidate,
        inputAsset: group.inputAsset,
        inputAmountE8: group.inputAmountE8
      };
      byRouteTx.set(key, row);
    }
    row.groupCount += 1;
    row.volumeRuneE8 += groupVolumeRuneE8;
    row.tcFeesRuneE8 += group.tcFeesRuneE8;
    if (row.groupCount > 1) {
      row.feeConversionCandidate = false;
      row.inputAsset = '';
      row.inputAmountE8 = 0n;
    }
  }

  const swaps = [...byRouteTx.values()]
    .sort((a, b) => a.routeKey.localeCompare(b.routeKey) || a.txId.localeCompare(b.txId))
    .map((entry) => ({
      routeKey: entry.routeKey,
      txId: entry.txId,
      volumeRuneE8: entry.volumeRuneE8.toString(),
      tcFeesRuneE8: entry.tcFeesRuneE8.toString(),
      feeConversionCandidate: Boolean(entry.feeConversionCandidate),
      inputAsset: entry.inputAsset,
      inputAmountE8: entry.inputAmountE8.toString()
    }));

  const affiliateFees = feeEvents.map((entry) => ({
    eventIndex: entry.eventIndex,
    thorname: entry.thorname,
    txId: entry.txId,
    asset: entry.asset,
    feeAmountE8: entry.feeAmountE8.toString(),
    matchedSwapEmitRuneE8: entry.matchedSwapEmitRuneE8 === null ? null : entry.matchedSwapEmitRuneE8.toString()
  }));

  const impliedRunePriceUsdE8 = extractStableSwapImpliedRunePriceE8(finalizeEvents);

  return {
    height,
    blockTime,
    blockTimeNs,
    swapEventCount,
    affiliateFeeEventCount: affiliateFees.length,
    malformedEventCount,
    complete: malformedEventCount === 0,
    impliedRunePriceUsdE8,
    swaps,
    affiliateFees
  };
}

/**
 * Extracts pool RUNE-per-asset ratios (`balance_rune`, `balance_asset`) and
 * `network.rune_price_in_tor` from a `thornode-core:v1` snapshot.
 */
export function extractCorePricingContext(core) {
  const payload = core?.payload || core;
  const network = coreSnapshotValue(core, 'network', null);
  const priceE8 = positiveBigInt(network?.rune_price_in_tor);
  const networkMeta = payload?.field_meta?.network;
  const networkValid = priceE8 !== null && (!networkMeta || networkMeta.status !== 'error');
  const fetchedMs = Date.parse(String(
    networkMeta?.fetched_at || core?.sourceUpdatedAt || payload?.as_of || core?.as_of || ''
  ));

  const pools = coreSnapshotValue(core, 'pools', null);
  const poolRatios = new Map();
  if (Array.isArray(pools)) {
    for (const pool of pools) {
      const key = normalizeAssetToPoolKey(pool?.asset);
      const balanceRune = positiveBigInt(pool?.balance_rune);
      const balanceAsset = positiveBigInt(pool?.balance_asset);
      if (key && balanceRune !== null && balanceAsset !== null) {
        poolRatios.set(key, { balanceRune, balanceAsset });
      }
    }
  }

  return {
    runePriceUsdE8: networkValid && Number.isFinite(fetchedMs) ? priceE8.toString() : null,
    fetchedAtMs: Number.isFinite(fetchedMs) ? fetchedMs : NaN,
    runePriceSource: networkValid ? 'thornode-core:network' : null,
    poolRatios
  };
}

/**
 * Computes RUNE (1e8) value for an affiliate fee event given same-block
 * conversion swap output or pool depth ratios.
 */
export function computeAffiliateFeeRuneE8(fee, poolRatios = null) {
  const asset = String(fee?.asset || '').trim().toUpperCase();
  const amountE8 = nonNegativeBigInt(fee?.feeAmountE8 ?? fee?.fee_amount_e8);
  if (amountE8 === null) return null;
  if (amountE8 === 0n) return '0';
  if (asset === 'THOR.RUNE') return amountE8.toString();

  const matchedEmit = positiveBigInt(fee?.matchedSwapEmitRuneE8);
  if (matchedEmit !== null) return matchedEmit.toString();

  const poolKey = normalizeAssetToPoolKey(asset);
  const ratio = poolRatios instanceof Map ? poolRatios.get(poolKey) : null;
  if (!ratio || ratio.balanceAsset <= 0n || ratio.balanceRune <= 0n) return null;
  const runeE8 = ((amountE8 * ratio.balanceRune) + (ratio.balanceAsset / 2n)) / ratio.balanceAsset;
  return runeE8.toString();
}

/**
 * Attaches RUNE/USD price and pool ratios onto a parsed Affiliates block,
 * computing USD cents (`volume_usd_e2`, `fee_usd_e2`) and RUNE values (`fee_rune_e8`).
 */
export function attachAffiliatesBlockPricing(block, priceInfo = null) {
  const priceE8 = positiveBigInt(
    priceInfo?.runePriceUsdE8
    ?? priceInfo?.rune_price_usd_e8
    ?? block?.impliedRunePriceUsdE8
  );
  const priceSource = priceE8 === null
    ? null
    : String(
      priceInfo?.runePriceSource
      ?? priceInfo?.rune_price_source
      ?? (positiveBigInt(priceInfo?.runePriceUsdE8 ?? priceInfo?.rune_price_usd_e8)
        ? 'thornode-core:network'
        : 'thorchain-rpc:stable-swap-implied')
    ).trim() || null;
  const poolRatios = priceInfo?.poolRatios instanceof Map ? priceInfo.poolRatios : null;

  const swaps = (Array.isArray(block?.swaps) ? block.swaps : []).map((swap) => ({
    ...swap,
    volumeUsdE2: priceE8 === null ? null : computeVolumeUsdE2(swap.volumeRuneE8, priceE8)
  }));

  const affiliateFees = (Array.isArray(block?.affiliateFees) ? block.affiliateFees : []).map((fee) => {
    const feeRuneE8 = fee.feeRuneE8 != null
      ? String(fee.feeRuneE8)
      : computeAffiliateFeeRuneE8(fee, poolRatios);
    const feeUsdE2 = feeRuneE8 !== null && priceE8 !== null
      ? computeVolumeUsdE2(feeRuneE8, priceE8)
      : null;
    return {
      ...fee,
      feeRuneE8,
      feeUsdE2
    };
  });

  return {
    ...block,
    runePriceUsdE8: priceE8 === null ? null : priceE8.toString(),
    runePriceSource: priceSource,
    swaps,
    affiliateFees
  };
}

function normalizeBlockForStorage(input = {}) {
  const height = positiveHeight(input.height);
  const blockTimeNs = positiveBigInt(input.blockTimeNs ?? input.block_time_ns)
    ?? parseIsoTimestampNs(input.blockTime ?? input.block_time);
  const blockTime = isoFromTimeOrNs(input.blockTime ?? input.block_time, blockTimeNs);
  const swapEventCount = Number(input.swapEventCount ?? input.swap_event_count ?? 0);
  const feeEventCount = Number(input.affiliateFeeEventCount ?? input.affiliate_fee_event_count ?? 0);
  if (
    height === null || blockTimeNs === null || !blockTime
    || !Number.isSafeInteger(swapEventCount) || swapEventCount < 0
    || !Number.isSafeInteger(feeEventCount) || feeEventCount < 0
  ) {
    throw new Error('Invalid Affiliates WS block observation');
  }
  const runePriceE8 = positiveBigInt(input.runePriceUsdE8 ?? input.rune_price_usd_e8);
  const swaps = (Array.isArray(input.swaps) ? input.swaps : []).map((swap) => {
    const routeKey = String(swap?.routeKey ?? swap?.route_key ?? '').trim().toLowerCase();
    const txId = String(swap?.txId ?? swap?.tx_id ?? '').trim().toUpperCase();
    const volumeRuneE8 = nonNegativeBigInt(swap?.volumeRuneE8 ?? swap?.volume_rune_e8);
    const tcFeesRuneE8 = nonNegativeBigInt(swap?.tcFeesRuneE8 ?? swap?.tc_fees_rune_e8);
    const volumeUsdE2 = swap?.volumeUsdE2 === null || swap?.volumeUsdE2 === undefined
      ? (swap?.volume_usd_e2 === null || swap?.volume_usd_e2 === undefined ? null : nonNegativeBigInt(swap.volume_usd_e2))
      : nonNegativeBigInt(swap.volumeUsdE2);
    const inputAmountE8 = nonNegativeBigInt(swap?.inputAmountE8 ?? swap?.input_amount_e8 ?? 0);
    if (!txId || volumeRuneE8 === null || tcFeesRuneE8 === null || inputAmountE8 === null) {
      throw new Error(`Invalid Affiliates WS swap row at block ${height}`);
    }
    return {
      height,
      block_time: blockTime,
      block_time_ns: blockTimeNs.toString(),
      route_key: routeKey,
      tx_id: txId,
      volume_rune_e8: volumeRuneE8.toString(),
      tc_fees_rune_e8: tcFeesRuneE8.toString(),
      volume_usd_e2: volumeUsdE2 === null ? null : volumeUsdE2.toString(),
      fee_conversion_candidate: Boolean(swap?.feeConversionCandidate ?? swap?.fee_conversion_candidate),
      input_asset: String(swap?.inputAsset ?? swap?.input_asset ?? '').trim().toUpperCase(),
      input_amount_e8: inputAmountE8.toString()
    };
  });

  const fees = (Array.isArray(input.affiliateFees ?? input.affiliate_fees) ? (input.affiliateFees ?? input.affiliate_fees) : []).map((fee, idx) => {
    const eventIndex = Number(fee?.eventIndex ?? fee?.event_index ?? idx);
    const thorname = String(fee?.thorname || '').trim().toLowerCase();
    const asset = String(fee?.asset || '').trim().toUpperCase();
    const feeAmountE8 = nonNegativeBigInt(fee?.feeAmountE8 ?? fee?.fee_amount_e8);
    const feeRuneE8 = fee?.feeRuneE8 === null || fee?.feeRuneE8 === undefined
      ? (fee?.fee_rune_e8 === null || fee?.fee_rune_e8 === undefined ? null : nonNegativeBigInt(fee.fee_rune_e8))
      : nonNegativeBigInt(fee.feeRuneE8);
    const feeUsdE2 = fee?.feeUsdE2 === null || fee?.feeUsdE2 === undefined
      ? (fee?.fee_usd_e2 === null || fee?.fee_usd_e2 === undefined ? null : nonNegativeBigInt(fee.fee_usd_e2))
      : nonNegativeBigInt(fee.feeUsdE2);
    if (!Number.isSafeInteger(eventIndex) || eventIndex < 0 || !thorname || !asset || feeAmountE8 === null) {
      throw new Error(`Invalid Affiliates WS fee row at block ${height}`);
    }
    return {
      height,
      event_index: eventIndex,
      block_time: blockTime,
      block_time_ns: blockTimeNs.toString(),
      thorname,
      tx_id: String(fee?.txId ?? fee?.tx_id ?? '').trim().toUpperCase(),
      asset,
      fee_amount_e8: feeAmountE8.toString(),
      fee_rune_e8: feeRuneE8 === null ? null : feeRuneE8.toString(),
      fee_usd_e2: feeUsdE2 === null ? null : feeUsdE2.toString()
    };
  });

  return {
    block: {
      height,
      block_time: blockTime,
      block_time_ns: blockTimeNs.toString(),
      swap_event_count: swapEventCount,
      affiliate_fee_event_count: feeEventCount,
      complete: Boolean(input.complete),
      rune_price_usd_e8: runePriceE8 === null ? null : runePriceE8.toString(),
      rune_price_source: runePriceE8 === null ? null : String(input.runePriceSource ?? input.rune_price_source ?? '').trim() || null,
      source: String(input.source || 'liquify-ws').trim() || 'liquify-ws'
    },
    swaps,
    fees
  };
}

/**
 * Atomic single-statement CTE upsert into `affiliates_ws_blocks`,
 * `affiliates_ws_block_swaps`, and `affiliates_ws_block_fees`.
 * Completely idempotent on replay: never downgrades `complete=true` to false,
 * and replaces child rows only for inserted blocks, upgraded incomplete blocks,
 * or newly priced blocks.
 */
export async function saveAffiliatesWsBlocks(client, blocks = []) {
  if (!Array.isArray(blocks) || !blocks.length) {
    return { blocksSaved: 0, swapRowsSaved: 0, feeRowsSaved: 0 };
  }
  const byHeight = new Map();
  for (const raw of blocks) {
    const normalized = normalizeBlockForStorage(raw);
    const prev = byHeight.get(normalized.block.height);
    if (!prev || (!prev.block.complete && normalized.block.complete)
      || (prev.block.rune_price_usd_e8 === null && normalized.block.rune_price_usd_e8 !== null)) {
      byHeight.set(normalized.block.height, normalized);
    }
  }
  const ordered = [...byHeight.values()].sort((a, b) => a.block.height - b.block.height);
  const blockRows = ordered.map((e) => e.block);
  const swapRows = ordered.flatMap((e) => e.swaps);
  const feeRows = ordered.flatMap((e) => e.fees);

  const result = await client.query(
    `with incoming_blocks as (
       select height, block_time, block_time_ns, swap_event_count,
              affiliate_fee_event_count, complete, rune_price_usd_e8,
              rune_price_source, source
       from jsonb_to_recordset($1::jsonb) as t(
         height bigint, block_time timestamptz, block_time_ns bigint,
         swap_event_count integer, affiliate_fee_event_count integer,
         complete boolean, rune_price_usd_e8 numeric, rune_price_source text,
         source text
       )
     ),
     incoming_swaps as (
       select height, block_time, block_time_ns, route_key, tx_id,
              volume_rune_e8, tc_fees_rune_e8, volume_usd_e2,
              fee_conversion_candidate, input_asset, input_amount_e8
       from jsonb_to_recordset($2::jsonb) as s(
         height bigint, block_time timestamptz, block_time_ns bigint,
         route_key text, tx_id text, volume_rune_e8 numeric,
         tc_fees_rune_e8 numeric, volume_usd_e2 numeric,
         fee_conversion_candidate boolean, input_asset text, input_amount_e8 numeric
       )
     ),
     incoming_fees as (
       select height, event_index, block_time, block_time_ns, thorname,
              tx_id, asset, fee_amount_e8, fee_rune_e8, fee_usd_e2
       from jsonb_to_recordset($3::jsonb) as f(
         height bigint, event_index integer, block_time timestamptz,
         block_time_ns bigint, thorname text, tx_id text, asset text,
         fee_amount_e8 numeric, fee_rune_e8 numeric, fee_usd_e2 numeric
       )
     ),
     prior_blocks as (
       select b.height, b.complete as was_complete, b.rune_price_usd_e8 as had_price
       from affiliates_ws_blocks b
       join incoming_blocks i on i.height = b.height
     ),
     upserted_blocks as (
       insert into affiliates_ws_blocks as current (
         height, block_time, block_time_ns, swap_event_count,
         affiliate_fee_event_count, complete, rune_price_usd_e8,
         rune_price_source, source, observed_at
       )
       select height, block_time, block_time_ns, swap_event_count,
              affiliate_fee_event_count, complete, rune_price_usd_e8,
              rune_price_source, source, now()
       from incoming_blocks
       on conflict (height) do update set
         swap_event_count = case
           when not current.complete and excluded.complete then excluded.swap_event_count
           else current.swap_event_count
         end,
         affiliate_fee_event_count = case
           when not current.complete and excluded.complete then excluded.affiliate_fee_event_count
           else current.affiliate_fee_event_count
         end,
         complete = current.complete or excluded.complete,
         rune_price_usd_e8 = coalesce(current.rune_price_usd_e8, excluded.rune_price_usd_e8),
         rune_price_source = case
           when current.rune_price_usd_e8 is not null then current.rune_price_source
           else excluded.rune_price_source
         end,
         source = case
           when not current.complete and excluded.complete then excluded.source
           else current.source
         end,
         observed_at = now()
       returning height, complete, rune_price_usd_e8
     ),
     replace_children_heights as (
       select i.height
       from incoming_blocks i
       left join prior_blocks p on p.height = i.height
       where p.height is null
          or (not p.was_complete and i.complete)
          or (p.had_price is null and i.rune_price_usd_e8 is not null)
     ),
     deleted_swaps as (
       delete from affiliates_ws_block_swaps s
       using replace_children_heights r
       where s.height = r.height
       returning s.height
     ),
     deleted_fees as (
       delete from affiliates_ws_block_fees f
       using replace_children_heights r
       where f.height = r.height
       returning f.height
     ),
     inserted_swaps as (
       insert into affiliates_ws_block_swaps (
         height, block_time, block_time_ns, route_key, tx_id,
         volume_rune_e8, tc_fees_rune_e8, volume_usd_e2,
         fee_conversion_candidate, input_asset, input_amount_e8
       )
       select s.height, s.block_time, s.block_time_ns, s.route_key, s.tx_id,
              s.volume_rune_e8, s.tc_fees_rune_e8, s.volume_usd_e2,
              s.fee_conversion_candidate, s.input_asset, s.input_amount_e8
       from incoming_swaps s
       join replace_children_heights r on r.height = s.height
       returning height
     ),
     inserted_fees as (
       insert into affiliates_ws_block_fees (
         height, event_index, block_time, block_time_ns, thorname,
         tx_id, asset, fee_amount_e8, fee_rune_e8, fee_usd_e2
       )
       select f.height, f.event_index, f.block_time, f.block_time_ns, f.thorname,
              f.tx_id, f.asset, f.fee_amount_e8, f.fee_rune_e8, f.fee_usd_e2
       from incoming_fees f
       join replace_children_heights r on r.height = f.height
       returning height
     )
     select
       (select count(*)::integer from upserted_blocks) as blocks_saved,
       (select count(*)::integer from inserted_swaps) as swap_rows_saved,
       (select count(*)::integer from inserted_fees) as fee_rows_saved`,
    [JSON.stringify(blockRows), JSON.stringify(swapRows), JSON.stringify(feeRows)]
  );

  const row = result?.rows?.[0] || {};
  return {
    blocksSaved: Number(row.blocks_saved ?? blockRows.length),
    swapRowsSaved: Number(row.swap_rows_saved ?? swapRows.length),
    feeRowsSaved: Number(row.fee_rows_saved ?? feeRows.length)
  };
}

/**
 * Listener helper maintaining a 60s in-memory cache of `thornode-core:v1`
 * RUNE/USD price + pool ratios, attaching pricing to each parsed WS block,
 * and persisting atomically with strict failure isolation.
 */
export function createListenerAffiliateEventWriter({
  client: defaultClient = null,
  getThorNodeCoreSnapshot: getCoreSnapshotFn = getThorNodeCoreSnapshot,
  priceMaxAgeMs = config.poolAnalysisSwapPriceMaxAgeMs ?? 300_000,
  cacheTtlMs = 60_000,
  now = Date.now,
  log = () => {},
  save = saveAffiliatesWsBlocks
} = {}) {
  const effectiveMaxAgeMs = Math.max(1, Number(priceMaxAgeMs) || 300_000);
  const effectiveCacheTtlMs = Math.max(1, Number(cacheTtlMs) || 60_000);
  let cachedPricing = null;
  let cachedAtMs = 0;
  let blocksPersisted = 0;
  let swapEventsSeen = 0;
  let affiliateFeeEventsSeen = 0;
  let lastError = '';

  async function resolvePricing(activeClient, blockTimeMs) {
    const nowMs = Number(typeof now === 'function' ? now() : now);
    if (!cachedPricing || nowMs - cachedAtMs >= effectiveCacheTtlMs) {
      try {
        const core = await getCoreSnapshotFn({ client: activeClient, allowStale: true });
        cachedPricing = extractCorePricingContext(core);
        cachedAtMs = nowMs;
      } catch (error) {
        log(`Affiliates WS pricing lookup failed: ${error?.message || String(error)}`);
      }
    }
    if (!cachedPricing) return null;
    const priceFresh = cachedPricing.runePriceUsdE8 !== null
      && Number.isFinite(blockTimeMs)
      && Number.isFinite(cachedPricing.fetchedAtMs)
      && Math.abs(blockTimeMs - cachedPricing.fetchedAtMs) <= effectiveMaxAgeMs;
    return {
      runePriceUsdE8: priceFresh ? cachedPricing.runePriceUsdE8 : null,
      runePriceSource: priceFresh ? cachedPricing.runePriceSource : null,
      poolRatios: cachedPricing.poolRatios
    };
  }

  async function writeBlock(firstArg, secondArg, thirdArg) {
    let activeClient = defaultClient;
    let parsedBlock = firstArg;
    let options = secondArg || {};
    if (firstArg && typeof firstArg.query === 'function') {
      activeClient = firstArg;
      parsedBlock = secondArg;
      options = thirdArg || {};
    } else if (options.client) {
      activeClient = options.client;
    }
    if (!parsedBlock || !activeClient) {
      return {
        persisted: false,
        status: AFFILIATES_WS_WRITE_STATUS.FAILED,
        complete: false,
        height: null,
        swapEventCount: 0,
        affiliateFeeEventCount: 0,
        priced: false,
        error: 'Missing client or block'
      };
    }
    try {
      const blockTimeNs = positiveBigInt(parsedBlock.blockTimeNs ?? parsedBlock.block_time_ns)
        ?? parseIsoTimestampNs(options.blockTimeNs ?? options.block_time_ns ?? options.blockTime ?? parsedBlock.blockTime);
      const blockTime = isoFromTimeOrNs(parsedBlock.blockTime ?? options.blockTime, blockTimeNs);
      const blockTimeMs = blockTime ? Date.parse(blockTime) : NaN;
      const priceInfo = await resolvePricing(activeClient, blockTimeMs);
      const pricedBlock = attachAffiliatesBlockPricing({
        ...parsedBlock,
        blockTime,
        blockTimeNs,
        source: String(options.source || parsedBlock.source || 'liquify-ws')
      }, priceInfo);
      await save(activeClient, [pricedBlock]);
      const complete = Boolean(pricedBlock.complete);
      const swapCount = Number(pricedBlock.swapEventCount ?? 0) || 0;
      const feeCount = Number(pricedBlock.affiliateFeeEventCount ?? 0) || 0;
      const status = !complete
        ? AFFILIATES_WS_WRITE_STATUS.INCOMPLETE
        : (swapCount > 0 || feeCount > 0)
          ? AFFILIATES_WS_WRITE_STATUS.COMPLETE_NONEMPTY
          : AFFILIATES_WS_WRITE_STATUS.COMPLETE_EMPTY;
      blocksPersisted += 1;
      swapEventsSeen += swapCount;
      affiliateFeeEventsSeen += feeCount;
      lastError = '';
      return {
        persisted: true,
        status,
        complete,
        height: pricedBlock.height,
        swapEventCount: swapCount,
        affiliateFeeEventCount: feeCount,
        priced: pricedBlock.runePriceUsdE8 !== null,
        error: ''
      };
    } catch (error) {
      const message = error?.message || String(error);
      lastError = `block ${parsedBlock?.height ?? 'unknown'}: ${message}`;
      log(`Affiliates WS block ${parsedBlock?.height ?? 'unknown'}: ${message}`);
      return {
        persisted: false,
        status: AFFILIATES_WS_WRITE_STATUS.FAILED,
        complete: false,
        height: parsedBlock?.height ?? null,
        swapEventCount: 0,
        affiliateFeeEventCount: 0,
        priced: false,
        error: message
      };
    }
  }

  return {
    writeBlock,
    resolvePricing,
    resetPricingCache() {
      cachedPricing = null;
      cachedAtMs = 0;
    },
    getStats() {
      return {
        affiliates_ws_blocks_persisted: blocksPersisted,
        affiliates_ws_swap_events_seen: swapEventsSeen,
        affiliates_ws_fee_events_seen: affiliateFeeEventsSeen,
        affiliates_ws_last_error: lastError || null
      };
    }
  };
}

/**
 * Computes nanosecond half-open `[dayStartNs, dayEndNs)` bounds for a UTC day.
 */
function utcDayBoundsNs(day) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(day || ''))) return null;
  const startMs = Date.parse(`${day}T00:00:00Z`);
  if (!Number.isFinite(startMs)) return null;
  const startSec = BigInt(Math.floor(startMs / 1000));
  return {
    startMs,
    endMs: startMs + DAY_SECONDS * 1000,
    startNs: startSec * NS_PER_SECOND,
    endNs: (startSec + BigInt(DAY_SECONDS)) * NS_PER_SECOND
  };
}

/**
 * Loads a fail-closed, proven contiguous live WS overlay for a single UTC day
 * (typically `todayUtc`).
 *
 * Returns `{ ok: true, day, networkRow, routeRows, feeRows, live }` ONLY when:
 * - A complete boundary block exists strictly before `day 00:00:00Z` (`prevHeight`)
 * - Every height in `(prevHeight, tipHeight]` is present and `complete = true`
 * - `tipTime` is fresh within `maxAgeMs` of `now`
 * - Every block with swap or affiliate_fee activity is priced (`rune_price_usd_e8`
 *   non-null) and all affiliate fees have `fee_usd_e2` populated.
 *
 * All queries execute sequentially on `client` to honor pg@9 single-query safety.
 */
export async function loadAffiliatesWsDayOverlay(client, {
  day,
  now = Date.now,
  maxAgeMs = DEFAULT_LIVE_MAX_AGE_MS
} = {}) {
  if (typeof client?.query !== 'function') {
    return { ok: false, reason: 'no_db_client' };
  }
  const bounds = utcDayBoundsNs(day);
  if (!bounds) {
    return { ok: false, reason: 'invalid_day' };
  }
  const nowMs = typeof now === 'function' ? Number(now()) : Number(now);
  const effectiveMaxAgeMs = Math.max(10_000, Number(maxAgeMs) || DEFAULT_LIVE_MAX_AGE_MS);

  // Query 1: Prove boundary & contiguous coverage in one MVCC snapshot.
  let proof;
  try {
    const { rows } = await client.query(
      `with prev_boundary as (
         select height, block_time_ns
         from affiliates_ws_blocks
         where block_time_ns < $1::bigint and complete
         order by height desc
         limit 1
       ),
       tip as (
         select height, block_time, block_time_ns, rune_price_usd_e8
         from affiliates_ws_blocks
         where block_time_ns >= $1::bigint and block_time_ns < $2::bigint and complete
         order by height desc
         limit 1
       ),
       span as (
         select
           count(*)::bigint as block_count,
           count(*) filter (where b.complete)::bigint as complete_count,
           count(*) filter (
             where (b.swap_event_count > 0 or b.affiliate_fee_event_count > 0)
               and b.rune_price_usd_e8 is null
           )::bigint as unpriced_blocks,
           coalesce(sum(b.swap_event_count), 0)::bigint as swap_events,
           coalesce(sum(b.affiliate_fee_event_count), 0)::bigint as fee_events,
           avg(b.rune_price_usd_e8)::numeric as avg_rune_price_e8
         from affiliates_ws_blocks b, prev_boundary p, tip t
         where b.height > p.height and b.height <= t.height
       ),
       unpriced_fees as (
         select count(*)::bigint as missing_fee_prices
         from affiliates_ws_block_fees f, prev_boundary p, tip t
         where f.height > p.height and f.height <= t.height
           and (f.fee_rune_e8 is null or f.fee_usd_e2 is null)
       )
       select
         p.height::text as prev_height,
         t.height::text as tip_height,
         t.block_time as tip_time,
         t.block_time_ns::text as tip_time_ns,
         t.rune_price_usd_e8::text as tip_rune_price_e8,
         s.block_count::text as block_count,
         s.complete_count::text as complete_count,
         s.unpriced_blocks::text as unpriced_blocks,
         s.swap_events::text as swap_events,
         s.fee_events::text as fee_events,
         s.avg_rune_price_e8::text as avg_rune_price_e8,
         uf.missing_fee_prices::text as missing_fee_prices
       from prev_boundary p
       left join tip t on true
       left join span s on true
       left join unpriced_fees uf on true`,
      [bounds.startNs.toString(), bounds.endNs.toString()]
    );
    proof = rows?.[0] || null;
  } catch (error) {
    return { ok: false, reason: `query_error:${error?.message || String(error)}` };
  }

  const prevHeight = positiveHeight(proof?.prev_height);
  if (prevHeight === null) {
    return { ok: false, reason: 'missing_midnight_boundary' };
  }
  const tipHeight = positiveHeight(proof?.tip_height);
  if (tipHeight === null || tipHeight <= prevHeight) {
    return { ok: false, reason: 'no_blocks_in_day', prevHeight };
  }

  const expectedBlocks = tipHeight - prevHeight;
  const blockCount = Number(proof.block_count || 0);
  const completeCount = Number(proof.complete_count || 0);
  const unpricedBlocks = Number(proof.unpriced_blocks || 0);
  const missingFeePrices = Number(proof.missing_fee_prices || 0);

  if (blockCount !== expectedBlocks || completeCount !== expectedBlocks) {
    return {
      ok: false,
      reason: 'block_gap',
      prevHeight,
      tipHeight,
      expectedBlocks,
      blockCount,
      completeCount
    };
  }
  if (unpricedBlocks > 0 || missingFeePrices > 0) {
    return {
      ok: false,
      reason: 'unpriced_blocks',
      prevHeight,
      tipHeight,
      unpricedBlocks,
      missingFeePrices
    };
  }

  const tipTimeMs = proof.tip_time instanceof Date
    ? proof.tip_time.getTime()
    : Date.parse(String(proof.tip_time || ''));
  if (!Number.isFinite(tipTimeMs)) {
    return { ok: false, reason: 'invalid_tip_time', prevHeight, tipHeight };
  }
  // Only enforce freshness if we're currently still within this UTC day.
  if (Number.isFinite(nowMs) && nowMs < bounds.endMs && (nowMs - tipTimeMs) > effectiveMaxAgeMs) {
    return {
      ok: false,
      reason: 'stale_ws_head',
      prevHeight,
      tipHeight,
      tipTime: new Date(tipTimeMs).toISOString()
    };
  }

  const avgRunePrice = proof.avg_rune_price_e8
    ? Number(proof.avg_rune_price_e8) / 1e8
    : (proof.tip_rune_price_e8 ? Number(proof.tip_rune_price_e8) / 1e8 : null);
  const runePriceUsd = Number.isFinite(avgRunePrice) && avgRunePrice > 0 ? avgRunePrice : null;

  // Query 2: Route-level swap aggregates (excluding cross-block affiliateSwapToRune conversions).
  const routesRes = await client.query(
    `with filtered_swaps as (
       select s.route_key, s.tx_id, s.volume_usd_e2, s.tc_fees_rune_e8
       from affiliates_ws_block_swaps s
       where s.height > $1::bigint and s.height <= $2::bigint
         and not (
           s.fee_conversion_candidate
           and exists (
             select 1
             from affiliates_ws_block_fees f
             where f.tx_id = s.tx_id
               and f.asset = s.input_asset
               and f.fee_amount_e8 = s.input_amount_e8
               and f.height <= s.height
               and f.height >= s.height - 20
           )
         )
     )
     select
       route_key,
       count(distinct tx_id)::integer as swap_count,
       coalesce(sum(volume_usd_e2), 0)::text as volume_usd_e2,
       coalesce(sum(tc_fees_rune_e8), 0)::text as tc_fees_rune_e8
     from filtered_swaps
     group by route_key`,
    [prevHeight, tipHeight]
  );

  // Query 3: Exact network-wide total swaps & totals across all routes (distinct tx_id).
  const netRes = await client.query(
    `with filtered_swaps as (
       select s.tx_id, s.volume_usd_e2, s.tc_fees_rune_e8
       from affiliates_ws_block_swaps s
       where s.height > $1::bigint and s.height <= $2::bigint
         and not (
           s.fee_conversion_candidate
           and exists (
             select 1
             from affiliates_ws_block_fees f
             where f.tx_id = s.tx_id
               and f.asset = s.input_asset
               and f.fee_amount_e8 = s.input_amount_e8
               and f.height <= s.height
               and f.height >= s.height - 20
           )
         )
     )
     select
       count(distinct tx_id)::integer as total_swaps,
       coalesce(sum(volume_usd_e2), 0)::text as total_volume_usd_e2,
       coalesce(sum(tc_fees_rune_e8), 0)::text as total_fees_rune_e8
     from filtered_swaps`,
    [prevHeight, tipHeight]
  );

  // Query 4: Per-thorname affiliate fees earned today.
  const feesRes = await client.query(
    `select
       thorname,
       count(*)::integer as fee_count,
       coalesce(sum(fee_rune_e8), 0)::text as affiliate_fees_rune_e8,
       coalesce(sum(fee_usd_e2), 0)::text as affiliate_fees_usd_e2
     from affiliates_ws_block_fees
     where height > $1::bigint and height <= $2::bigint
     group by thorname`,
    [prevHeight, tipHeight]
  );

  const net = netRes?.rows?.[0] || {};
  const networkRow = {
    day,
    total_volume_usd_e2: String(net.total_volume_usd_e2 ?? '0'),
    total_fees_rune_e8: String(net.total_fees_rune_e8 ?? '0'),
    total_swaps: Math.max(0, Math.trunc(Number(net.total_swaps) || 0)),
    rune_price_usd: runePriceUsd,
    partial: true,
    source: AFFILIATES_WS_SOURCE
  };

  const routeRows = (routesRes?.rows || []).map((row) => ({
    day,
    route_key: String(row.route_key ?? '').trim().toLowerCase(),
    swap_count: Math.max(0, Math.trunc(Number(row.swap_count) || 0)),
    volume_usd_e2: String(row.volume_usd_e2 ?? '0'),
    tc_fees_rune_e8: String(row.tc_fees_rune_e8 ?? '0'),
    rune_price_usd: runePriceUsd,
    partial: true,
    source: AFFILIATES_WS_SOURCE
  }));

  const feeRows = (feesRes?.rows || []).map((row) => ({
    day,
    thorname: String(row.thorname || '').trim().toLowerCase(),
    fee_count: Math.max(0, Math.trunc(Number(row.fee_count) || 0)),
    affiliate_fees_rune_e8: String(row.affiliate_fees_rune_e8 ?? '0'),
    affiliate_fees_usd_e2: String(row.affiliate_fees_usd_e2 ?? '0'),
    partial: true,
    source: AFFILIATES_WS_SOURCE
  })).filter((row) => row.thorname);

  return {
    ok: true,
    day,
    networkRow,
    routeRows,
    feeRows,
    live: {
      active: true,
      source: AFFILIATES_WS_SOURCE,
      day,
      prev_height: prevHeight,
      through_height: tipHeight,
      through_time: new Date(tipTimeMs).toISOString(),
      blocks_covered: expectedBlocks,
      swap_events: Number(proof.swap_events || 0),
      affiliate_fee_events: Number(proof.fee_events || 0),
      rune_price_usd: runePriceUsd
    }
  };
}

/**
 * Loads a fail-closed, proven contiguous rolling 24-hour WS overlay
 * `(tip_time_ns - 86400s, tip_time_ns]` from `affiliates_ws_blocks`.
 * Enables live ticking on the `[24H]` matrix window without a UTC-midnight
 * cliff once 24h of contiguous blocks are captured.
 */
export async function loadAffiliatesWsRolling24hOverlay(client, {
  now = Date.now,
  maxAgeMs = DEFAULT_LIVE_MAX_AGE_MS
} = {}) {
  if (typeof client?.query !== 'function') {
    return { ok: false, reason: 'no_db_client' };
  }
  const nowMs = typeof now === 'function' ? Number(now()) : Number(now);
  const effectiveMaxAgeMs = Math.max(10_000, Number(maxAgeMs) || DEFAULT_LIVE_MAX_AGE_MS);
  const windowNs = BigInt(DAY_SECONDS) * NS_PER_SECOND;

  let proof;
  try {
    const { rows } = await client.query(
      `with tip as (
         select height, block_time, block_time_ns, rune_price_usd_e8
         from affiliates_ws_blocks
         where complete
         order by height desc
         limit 1
       ),
       prev_boundary as (
         select b.height, b.block_time_ns
         from affiliates_ws_blocks b, tip t
         where b.block_time_ns <= (t.block_time_ns - $1::bigint) and b.complete
         order by b.height desc
         limit 1
       ),
       span as (
         select
           count(*)::bigint as block_count,
           count(*) filter (where b.complete)::bigint as complete_count,
           count(*) filter (
             where (b.swap_event_count > 0 or b.affiliate_fee_event_count > 0)
               and b.rune_price_usd_e8 is null
           )::bigint as unpriced_blocks,
           avg(b.rune_price_usd_e8)::numeric as avg_rune_price_e8
         from affiliates_ws_blocks b, prev_boundary p, tip t
         where b.height > p.height and b.height <= t.height
       ),
       unpriced_fees as (
         select count(*)::bigint as missing_fee_prices
         from affiliates_ws_block_fees f, prev_boundary p, tip t
         where f.height > p.height and f.height <= t.height
           and (f.fee_rune_e8 is null or f.fee_usd_e2 is null)
       )
       select
         p.height::text as prev_height,
         t.height::text as tip_height,
         t.block_time as tip_time,
         t.block_time_ns::text as tip_time_ns,
         t.rune_price_usd_e8::text as tip_rune_price_e8,
         s.block_count::text as block_count,
         s.complete_count::text as complete_count,
         s.unpriced_blocks::text as unpriced_blocks,
         s.avg_rune_price_e8::text as avg_rune_price_e8,
         uf.missing_fee_prices::text as missing_fee_prices
       from tip t
       left join prev_boundary p on true
       left join span s on true
       left join unpriced_fees uf on true`,
      [windowNs.toString()]
    );
    proof = rows?.[0] || null;
  } catch (error) {
    return { ok: false, reason: `query_error:${error?.message || String(error)}` };
  }

  const prevHeight = positiveHeight(proof?.prev_height);
  const tipHeight = positiveHeight(proof?.tip_height);
  if (prevHeight === null || tipHeight === null || tipHeight <= prevHeight) {
    return { ok: false, reason: 'rolling_24h_warming' };
  }
  const expectedBlocks = tipHeight - prevHeight;
  if (Number(proof.block_count || 0) !== expectedBlocks || Number(proof.complete_count || 0) !== expectedBlocks) {
    return { ok: false, reason: 'rolling_24h_block_gap', prevHeight, tipHeight };
  }
  if (Number(proof.unpriced_blocks || 0) > 0 || Number(proof.missing_fee_prices || 0) > 0) {
    return { ok: false, reason: 'rolling_24h_unpriced', prevHeight, tipHeight };
  }
  const tipTimeMs = proof.tip_time instanceof Date
    ? proof.tip_time.getTime()
    : Date.parse(String(proof.tip_time || ''));
  if (!Number.isFinite(tipTimeMs) || (Number.isFinite(nowMs) && (nowMs - tipTimeMs) > effectiveMaxAgeMs)) {
    return { ok: false, reason: 'rolling_24h_stale', prevHeight, tipHeight };
  }

  const avgRunePrice = proof.avg_rune_price_e8
    ? Number(proof.avg_rune_price_e8) / 1e8
    : (proof.tip_rune_price_e8 ? Number(proof.tip_rune_price_e8) / 1e8 : null);
  const runePriceUsd = Number.isFinite(avgRunePrice) && avgRunePrice > 0 ? avgRunePrice : null;
  const windowEndIso = new Date(tipTimeMs).toISOString();
  const windowStartIso = new Date(tipTimeMs - DAY_SECONDS * 1000).toISOString();
  const labelDay = windowEndIso.slice(0, 10);

  const routesRes = await client.query(
    `with filtered_swaps as (
       select s.route_key, s.tx_id, s.volume_usd_e2, s.tc_fees_rune_e8
       from affiliates_ws_block_swaps s
       where s.height > $1::bigint and s.height <= $2::bigint
         and not (
           s.fee_conversion_candidate
           and exists (
             select 1
             from affiliates_ws_block_fees f
             where f.tx_id = s.tx_id
               and f.asset = s.input_asset
               and f.fee_amount_e8 = s.input_amount_e8
               and f.height <= s.height
               and f.height >= s.height - 20
           )
         )
     )
     select
       route_key,
       count(distinct tx_id)::integer as swap_count,
       coalesce(sum(volume_usd_e2), 0)::text as volume_usd_e2,
       coalesce(sum(tc_fees_rune_e8), 0)::text as tc_fees_rune_e8
     from filtered_swaps
     group by route_key`,
    [prevHeight, tipHeight]
  );

  const netRes = await client.query(
    `with filtered_swaps as (
       select s.tx_id, s.volume_usd_e2, s.tc_fees_rune_e8
       from affiliates_ws_block_swaps s
       where s.height > $1::bigint and s.height <= $2::bigint
         and not (
           s.fee_conversion_candidate
           and exists (
             select 1
             from affiliates_ws_block_fees f
             where f.tx_id = s.tx_id
               and f.asset = s.input_asset
               and f.fee_amount_e8 = s.input_amount_e8
               and f.height <= s.height
               and f.height >= s.height - 20
           )
         )
     )
     select
       count(distinct tx_id)::integer as total_swaps,
       coalesce(sum(volume_usd_e2), 0)::text as total_volume_usd_e2,
       coalesce(sum(tc_fees_rune_e8), 0)::text as total_fees_rune_e8
     from filtered_swaps`,
    [prevHeight, tipHeight]
  );

  const feesRes = await client.query(
    `select
       thorname,
       count(*)::integer as fee_count,
       coalesce(sum(fee_rune_e8), 0)::text as affiliate_fees_rune_e8,
       coalesce(sum(fee_usd_e2), 0)::text as affiliate_fees_usd_e2
     from affiliates_ws_block_fees
     where height > $1::bigint and height <= $2::bigint
     group by thorname`,
    [prevHeight, tipHeight]
  );

  const net = netRes?.rows?.[0] || {};
  return {
    ok: true,
    windowStart: windowStartIso,
    windowEnd: windowEndIso,
    prevHeight,
    throughHeight: tipHeight,
    networkRow: {
      day: labelDay,
      total_volume_usd_e2: String(net.total_volume_usd_e2 ?? '0'),
      total_fees_rune_e8: String(net.total_fees_rune_e8 ?? '0'),
      total_swaps: Math.max(0, Math.trunc(Number(net.total_swaps) || 0)),
      rune_price_usd: runePriceUsd,
      partial: true,
      source: AFFILIATES_WS_SOURCE
    },
    routeRows: (routesRes?.rows || []).map((row) => ({
      day: labelDay,
      route_key: String(row.route_key ?? '').trim().toLowerCase(),
      swap_count: Math.max(0, Math.trunc(Number(row.swap_count) || 0)),
      volume_usd_e2: String(row.volume_usd_e2 ?? '0'),
      tc_fees_rune_e8: String(row.tc_fees_rune_e8 ?? '0'),
      rune_price_usd: runePriceUsd,
      partial: true,
      source: AFFILIATES_WS_SOURCE
    })),
    feeRows: (feesRes?.rows || []).map((row) => ({
      day: labelDay,
      thorname: String(row.thorname || '').trim().toLowerCase(),
      fee_count: Math.max(0, Math.trunc(Number(row.fee_count) || 0)),
      affiliate_fees_rune_e8: String(row.affiliate_fees_rune_e8 ?? '0'),
      affiliate_fees_usd_e2: String(row.affiliate_fees_usd_e2 ?? '0'),
      partial: true,
      source: AFFILIATES_WS_SOURCE
    })).filter((row) => row.thorname)
  };
}

async function repairAffiliatesWsRangeGaps(client, {
  prevHeight,
  tipHeight,
  maxBlocks = 250,
  batchSize = RPC_MAX_BATCH_SIZE,
  fetchBlockBatch = fetchPoolAnalysisSwapBlockBatch,
  getCoreSnapshot = getThorNodeCoreSnapshot,
  saveBlocks = saveAffiliatesWsBlocks,
  log = () => {}
} = {}) {
  const budget = Math.max(1, Math.min(20_000, Math.trunc(Number(maxBlocks) || 250)));
  const chunkSize = Math.max(1, Math.min(RPC_MAX_BATCH_SIZE, Math.trunc(Number(batchSize) || RPC_MAX_BATCH_SIZE)));

  // Find missing, incomplete, or unpriced heights in [prevHeight, tipHeight]
  // (inclusive of prevHeight so the window boundary block is also present).
  const missingRes = await client.query(
    `select
       h::bigint as height,
       coalesce(ps.block_time, ch.block_time) as block_time,
       ps.block_time_ns::text as block_time_ns,
       ps.rune_price_usd_e8::text as rune_price_usd_e8,
       ps.rune_price_source as rune_price_source
     from generate_series($1::bigint, $2::bigint) as h
     left join affiliates_ws_blocks ab on ab.height = h
     left join pool_analysis_swap_blocks ps on ps.height = h
     left join chain_block_headers ch on ch.height = h
     where ab.height is null
        or not ab.complete
        or ((ab.swap_event_count > 0 or ab.affiliate_fee_event_count > 0) and ab.rune_price_usd_e8 is null)
        or exists (
          select 1 from affiliates_ws_block_fees f
          where f.height = h and (f.fee_rune_e8 is null or f.fee_usd_e2 is null)
        )
     order by h desc
     limit $3::integer`,
    [prevHeight, tipHeight, budget + 1]
  );

  const allMissing = missingRes?.rows || [];
  if (!allMissing.length) {
    return { ok: true, repaired: 0, failed: 0, remaining: 0, prevHeight, tipHeight };
  }
  const hasMore = allMissing.length > budget;
  const toRepair = hasMore ? allMissing.slice(0, budget) : allMissing;
  const metaByHeight = new Map(toRepair.map((row) => [Number(row.height), row]));

  let corePricing = null;
  try {
    const core = await getCoreSnapshot({ client, allowStale: true });
    corePricing = extractCorePricingContext(core);
  } catch {
    corePricing = { runePriceUsdE8: null, runePriceSource: null, poolRatios: new Map() };
  }

  let repaired = 0;
  let failed = 0;
  const heights = toRepair.map((row) => Number(row.height)).sort((a, b) => a - b);

  for (let i = 0; i < heights.length; i += chunkSize) {
    const chunk = heights.slice(i, i + chunkSize);
    let batchResponses;
    try {
      batchResponses = await fetchBlockBatch(client, chunk);
    } catch (error) {
      failed += chunk.length;
      log(`Affiliates WS RPC repair batch [${chunk[0]}..${chunk.at(-1)}] failed: ${error?.message || error}`);
      break;
    }
    const items = Array.isArray(batchResponses) ? batchResponses : [batchResponses];
    const parsedBatch = [];
    for (const item of items) {
      const h = positiveHeight(item?.result?.height ?? item?.id);
      if (h === null) continue;
      const refMeta = metaByHeight.get(h);
      try {
        const parsed = parseAffiliatesBlock(item, h);
        const rawRefTime = refMeta?.block_time instanceof Date
          ? refMeta.block_time.toISOString()
          : refMeta?.block_time;
        const blockTimeNs = positiveBigInt(parsed.blockTimeNs)
          ?? positiveBigInt(refMeta?.block_time_ns)
          ?? parseIsoTimestampNs(rawRefTime);
        const blockTime = isoFromTimeOrNs(parsed.blockTime ?? rawRefTime, blockTimeNs);
        if (!blockTime || blockTimeNs === null) {
          failed += 1;
          continue;
        }
        const refPriceE8 = positiveBigInt(refMeta?.rune_price_usd_e8);
        const priceInfo = {
          runePriceUsdE8: refPriceE8 !== null
            ? refPriceE8.toString()
            : (parsed.impliedRunePriceUsdE8 ?? corePricing?.runePriceUsdE8 ?? null),
          runePriceSource: refPriceE8 !== null
            ? (refMeta?.rune_price_source || 'pool-analysis-block-swaps')
            : (parsed.impliedRunePriceUsdE8
              ? 'thorchain-rpc:stable-swap-implied'
              : (corePricing?.runePriceSource || null)),
          poolRatios: corePricing?.poolRatios || new Map()
        };
        parsedBatch.push(attachAffiliatesBlockPricing({
          ...parsed,
          blockTime,
          blockTimeNs,
          source: 'thorchain-rpc-repair'
        }, priceInfo));
      } catch (error) {
        failed += 1;
        log(`Affiliates WS RPC repair parse failed at ${h}: ${error?.message || error}`);
      }
    }
    if (parsedBatch.length) {
      await saveBlocks(client, parsedBatch);
      repaired += parsedBatch.length;
    }
  }

  return {
    ok: failed === 0,
    repaired,
    failed,
    remaining: hasMore ? Math.max(1, (allMissing.length - repaired) + failed) : failed,
    prevHeight,
    tipHeight
  };
}

/**
 * Bounded RPC gap repair / same-day cold-start catch-up for `affiliates_ws_blocks`.
 * Uses `pool_analysis_swap_blocks` and `chain_block_headers` (already indexed in
 * Postgres) to identify the exact UTC midnight boundary height, timestamps,
 * and historical block RUNE/USD prices, then batch-fetches missing blocks via
 * Tendermint JSON-RPC `block_results`.
 */
export async function repairAffiliatesWsDayGaps(client, {
  day,
  maxBlocks = 250,
  batchSize = RPC_MAX_BATCH_SIZE,
  fetchBlockBatch = fetchPoolAnalysisSwapBlockBatch,
  getCoreSnapshot = getThorNodeCoreSnapshot,
  saveBlocks = saveAffiliatesWsBlocks,
  log = () => {}
} = {}) {
  if (typeof client?.query !== 'function') {
    return { ok: false, repaired: 0, remaining: 0, reason: 'no_db_client' };
  }
  const bounds = utcDayBoundsNs(day);
  if (!bounds) {
    return { ok: false, repaired: 0, remaining: 0, reason: 'invalid_day' };
  }

  // Determine exact midnight boundary height and target tip from existing
  // Postgres ledgers (`pool_analysis_swap_blocks` or `chain_block_headers`).
  const boundsRes = await client.query(
    `with prev_ref as (
       select height, block_time, block_time_ns, rune_price_usd_e8
       from pool_analysis_swap_blocks
       where block_time_ns < $1::bigint and complete
       order by height desc
       limit 1
     ),
     prev_hdr as (
       select height, block_time,
              (extract(epoch from block_time)::numeric * 1000000000)::bigint as block_time_ns,
              null::numeric as rune_price_usd_e8
       from chain_block_headers
       where block_time < to_timestamp($3::double precision)
       order by height desc
       limit 1
     ),
     tip_aff as (
       select max(height) as h from affiliates_ws_blocks
       where block_time_ns >= $1::bigint and block_time_ns < $2::bigint and complete
     ),
     tip_swap as (
       select max(height) as h from pool_analysis_swap_blocks
       where block_time_ns >= $1::bigint and block_time_ns < $2::bigint and complete
     ),
     tip_hdr as (
       select max(height) as h from chain_block_headers
       where block_time >= to_timestamp($3::double precision)
         and block_time < to_timestamp($4::double precision)
     )
     select
       coalesce((select height from prev_ref), (select height from prev_hdr))::text as prev_height,
       greatest(
         coalesce((select h from tip_aff), 0),
         coalesce((select h from tip_swap), 0),
         coalesce((select h from tip_hdr), 0)
       )::text as tip_height`,
    [
      bounds.startNs.toString(),
      bounds.endNs.toString(),
      bounds.startMs / 1000,
      bounds.endMs / 1000
    ]
  );

  const prevHeight = positiveHeight(boundsRes?.rows?.[0]?.prev_height);
  const tipHeight = positiveHeight(boundsRes?.rows?.[0]?.tip_height);
  if (prevHeight === null || tipHeight === null || tipHeight < prevHeight) {
    return { ok: false, repaired: 0, remaining: 0, reason: 'missing_reference_bounds' };
  }

  return repairAffiliatesWsRangeGaps(client, {
    prevHeight,
    tipHeight,
    maxBlocks,
    batchSize,
    fetchBlockBatch,
    getCoreSnapshot,
    saveBlocks,
    log
  });
}

/**
 * Bounded RPC gap repair for the trailing 24-hour rolling window
 * `[prev_boundary_at_or_before(tip - 86400s), tip]` so `rolling_24h_active`
 * self-heals across UTC midnight and cold starts.
 */
export async function repairAffiliatesWsRolling24hGaps(client, {
  maxBlocks = 250,
  batchSize = RPC_MAX_BATCH_SIZE,
  fetchBlockBatch = fetchPoolAnalysisSwapBlockBatch,
  getCoreSnapshot = getThorNodeCoreSnapshot,
  saveBlocks = saveAffiliatesWsBlocks,
  log = () => {}
} = {}) {
  if (typeof client?.query !== 'function') {
    return { ok: false, repaired: 0, remaining: 0, reason: 'no_db_client' };
  }
  const windowNs = (BigInt(DAY_SECONDS) * NS_PER_SECOND).toString();
  const boundsRes = await client.query(
    `with tip_candidates as (
       (select height, block_time_ns
        from pool_analysis_swap_blocks
        where complete
        order by height desc
        limit 1)
       union all
       (select height, block_time_ns
        from affiliates_ws_blocks
        where complete
        order by height desc
        limit 1)
       union all
       (select height, (extract(epoch from block_time)::numeric * 1000000000)::bigint as block_time_ns
        from chain_block_headers
        order by height desc
        limit 1)
     ),
     tip as (
       select height, block_time_ns
       from tip_candidates
       order by height desc
       limit 1
     ),
     prev_ref as (
       select ps.height
       from pool_analysis_swap_blocks ps, tip t
       where ps.block_time_ns <= (t.block_time_ns - $1::bigint) and ps.complete
       order by ps.height desc
       limit 1
     ),
     prev_hdr as (
       select ch.height
       from chain_block_headers ch, tip t
       where ch.block_time <= to_timestamp(((t.block_time_ns - $1::bigint)::numeric / 1000000000)::double precision)
       order by ch.height desc
       limit 1
     )
     select
       coalesce((select height from prev_ref), (select height from prev_hdr))::text as prev_height,
       (select height from tip)::text as tip_height`,
    [windowNs]
  );

  const prevHeight = positiveHeight(boundsRes?.rows?.[0]?.prev_height);
  const tipHeight = positiveHeight(boundsRes?.rows?.[0]?.tip_height);
  if (prevHeight === null || tipHeight === null || tipHeight < prevHeight) {
    return { ok: false, repaired: 0, remaining: 0, reason: 'missing_reference_bounds' };
  }

  return repairAffiliatesWsRangeGaps(client, {
    prevHeight,
    tipHeight,
    maxBlocks,
    batchSize,
    fetchBlockBatch,
    getCoreSnapshot,
    saveBlocks,
    log
  });
}

/**
 * Deletes `affiliates_ws_blocks` older than `retainHours` (default 48h).
 * Cascading foreign keys clean `affiliates_ws_block_swaps` and
 * `affiliates_ws_block_fees` automatically.
 */
export async function pruneAffiliatesWsBlocks(client, {
  retainHours = DEFAULT_RETENTION_HOURS,
  now = Date.now
} = {}) {
  if (typeof client?.query !== 'function') return 0;
  const nowMs = typeof now === 'function' ? Number(now()) : Number(now);
  const cutoffIso = new Date(nowMs - Math.max(24, Number(retainHours) || DEFAULT_RETENTION_HOURS) * 3_600_000).toISOString();
  const res = await client.query(
    `delete from affiliates_ws_blocks where block_time < $1::timestamptz`,
    [cutoffIso]
  );
  return Number(res?.rowCount || 0);
}

export { formatE8Decimal };
