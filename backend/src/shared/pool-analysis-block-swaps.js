import { requestFromProviders } from '../lib/provider-client.js';
import { concurrentBatchWindows } from '../lib/concurrent-batches.js';
import { hasThorchainProviderPair } from '../../../shared/thorchain-provider-pool.js';
import { config } from '../lib/config.js';
import { providerLifecycleHooks } from './provider-cooldown.js';
import { fetchThorchainRpc } from './rpc.js';
import { coreSnapshotValue, getThorNodeCoreSnapshot } from './thornode-core-snapshot.js';

export const POOL_ANALYSIS_WS_SOURCE = 'thorchain-block-swaps';
export const POOL_ANALYSIS_MIDGARD_SOURCE = 'liquify-midgard-swaps';
export const POOL_ANALYSIS_SWAP_WRITE_STATUS = Object.freeze({
  COMPLETE_EMPTY: 'complete_empty',
  COMPLETE_NONEMPTY: 'complete_nonempty',
  INCOMPLETE: 'incomplete',
  FAILED: 'failed'
});
export const RPC_MAX_BATCH_SIZE = 10;
export const POOL_ANALYSIS_NATIVE_THOR_POOLS = Object.freeze(new Set([
  'THOR.TCY',
  'THOR.RUJI',
  'THOR.NAMI',
  'THOR.LQDY',
  'THOR.XUSK',
  'THOR.AUTO'
]));

const NS_PER_SECOND = 1_000_000_000n;
const NS_PER_MS = 1_000_000n;
const USD_CENTS_DIVISOR = 100_000_000_000_000n; // 1e8 (RUNE) * 1e8 (price_e8) / 1e14 = 1e2 (USD cents)
const USD_CENTS_HALF = 50_000_000_000_000n;
const DAY_SECONDS = 86_400;
const SNAPSHOT_SECONDS = 900;
const FRESHNESS_MAX_MS = 15 * 60 * 1000;
const RPC_BLOCKCHAIN_PAGE_SIZE = 20;
const BOUNDARY_EXACT_TIME_MARGIN_MS = 10_000;
const MIN_IMPLIED_PRICE_RUNE_E8 = 100_000n; // 0.001 RUNE avoids dust rounding distortion

const INTEGER_RE = /^\d+$/;
const BASE64_RE = /^[A-Za-z0-9+/]+={0,2}$/;
const CONTROL_OR_REPLACEMENT_RE = /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f\ufffd]/;
const RFC3339_RE = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.(\d+))?(Z|([+-])(\d{2}):(\d{2}))$/i;
const COIN_RE = /^(\d+)\s+([^\s]+)$/;

const PLAINTEXT_SWAP_KEYS = new Set([
  'pool', 'coin', 'emit_asset', 'liquidity_fee_in_rune', 'swap_slip',
  'stable_reserve', 'mode', 'id', 'memo', 'from', 'to'
]);
const BASE64_SWAP_KEYS = new Set([
  'cG9vbA==', // pool
  'Y29pbg==', // coin
  'ZW1pdF9hc3NldA==', // emit_asset
  'bGlxdWlkaXR5X2ZlZV9pbl9ydW5l', // liquidity_fee_in_rune
  'c3dhcF9zbGlw', // swap_slip
  'c3RhYmxlX3Jlc2VydmU=', // stable_reserve
  'bW9kZQ==' // mode
]);
const STABLE_USD_SYMBOLS = new Set([
  'USDC', 'USDT', 'DAI', 'GUSD', 'USDP', 'BUSD', 'LUSD'
]);

function rpcError(details, fallback = 'Pool Analysis swap RPC response failed') {
  const detail = typeof details?.data === 'string'
    ? details.data
    : details?.data == null ? '' : JSON.stringify(details.data);
  const error = new Error([details?.message || fallback, detail].filter(Boolean).join(': '));
  error.archiveUnavailable = /height.*not available|lowest height|no archive/i.test(error.message);
  return error;
}

function nonNegativeBigInt(value) {
  if (typeof value === 'bigint') return value >= 0n ? value : null;
  const text = String(value ?? '').trim();
  return INTEGER_RE.test(text) ? BigInt(text) : null;
}

function positiveBigInt(value) {
  const parsed = nonNegativeBigInt(value);
  return parsed !== null && parsed > 0n ? parsed : null;
}

function resolvedNow(value) {
  const candidate = typeof value === 'function' ? value() : value;
  const date = candidate instanceof Date ? candidate : new Date(candidate || Date.now());
  return Number.isFinite(date.getTime()) ? date : new Date();
}

function isoFromSeconds(seconds) {
  return new Date(seconds * 1000).toISOString();
}

function dayFromSeconds(seconds) {
  return isoFromSeconds(seconds).slice(0, 10);
}

function midnightSeconds(seconds) {
  return Math.floor(seconds / DAY_SECONDS) * DAY_SECONDS;
}

/**
 * Exact BigInt nanosecond parser for RFC3339 timestamps (e.g. Tendermint/CometBFT
 * block.header.time `'2026-12-04T19:09:54.018963065Z'`). Returns null if invalid.
 */
export function parseIsoTimestampNs(iso) {
  if (iso instanceof Date) {
    const ms = iso.getTime();
    return Number.isFinite(ms) && ms > 0 ? BigInt(ms) * NS_PER_MS : null;
  }
  const text = String(iso ?? '').trim();
  if (!text) return null;
  const match = RFC3339_RE.exec(text);
  if (!match) return null;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const hour = Number(match[4]);
  const minute = Number(match[5]);
  const second = Number(match[6]);
  const fractional = match[7] || '';
  const tz = match[8];
  if (month < 1 || month > 12 || day < 1 || day > 31
    || hour > 23 || minute > 59 || second > 59) return null;
  const utcMs = Date.UTC(year, month - 1, day, hour, minute, second);
  const check = new Date(utcMs);
  if (check.getUTCFullYear() !== year || check.getUTCMonth() !== month - 1
    || check.getUTCDate() !== day) return null;
  let offsetSeconds = 0;
  if (tz.toUpperCase() !== 'Z') {
    const sign = match[9] === '-' ? -1 : 1;
    const offHour = Number(match[10]);
    const offMinute = Number(match[11]);
    if (offHour > 23 || offMinute > 59) return null;
    offsetSeconds = sign * (offHour * 3600 + offMinute * 60);
  }
  const epochSeconds = BigInt(Math.trunc(utcMs / 1000) - offsetSeconds);
  const nanos = BigInt(fractional.slice(0, 9).padEnd(9, '0'));
  const total = epochSeconds * NS_PER_SECOND + nanos;
  return total > 0n ? total : null;
}

function isoFromTimeOrNs(blockTime, blockTimeNs) {
  if (blockTime instanceof Date && Number.isFinite(blockTime.getTime())) {
    return blockTime.toISOString();
  }
  const raw = String(blockTime ?? '').trim();
  if (raw) {
    const parsedMs = Date.parse(raw);
    if (Number.isFinite(parsedMs)) return new Date(parsedMs).toISOString();
  }
  if (typeof blockTimeNs === 'bigint' && blockTimeNs > 0n) {
    return new Date(Number(blockTimeNs / NS_PER_MS)).toISOString();
  }
  return null;
}

/**
 * Exact decimal representation of a positive 1e8-scaled BigInt/integer string
 * (e.g. `47313522n -> '0.47313522'`, `200000000n -> '2'`).
 */
export function formatE8Decimal(valueE8) {
  const scaled = positiveBigInt(valueE8);
  if (scaled === null) return null;
  const whole = scaled / 100_000_000n;
  const frac = (scaled % 100_000_000n).toString().padStart(8, '0').replace(/0+$/, '');
  return frac ? `${whole}.${frac}` : whole.toString();
}

/**
 * Canonical base64-safe event text decoder. Rejects non-multiple-of-4 strings
 * and non-canonical round-trips so plaintext values like "LTC", "ZEC", "dx",
 * "ej" are never corrupted.
 */
export function decodeSwapEventText(value) {
  if (value === null || value === undefined) return '';
  const text = String(value);
  if (!text || text.length % 4 !== 0 || !BASE64_RE.test(text)) return text;
  const decoded = Buffer.from(text, 'base64').toString('utf8');
  if (!decoded || CONTROL_OR_REPLACEMENT_RE.test(decoded)) return text;
  return Buffer.from(decoded, 'utf8').toString('base64') === text ? decoded : text;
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
    if (PLAINTEXT_SWAP_KEYS.has(rawKey)) {
      mode = 'plaintext';
      break;
    }
    if (BASE64_SWAP_KEYS.has(rawKey)) {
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

function normalizeAsset(value) {
  const asset = String(value || '').trim().toUpperCase();
  const separator = asset.indexOf('.');
  const chain = separator > 0 ? asset.slice(0, separator) : '';
  const symbol = separator > 0 ? asset.slice(separator + 1).split('-')[0] : asset;
  return { asset, chain, symbol };
}

function isStableUsdPool(poolKey) {
  const { chain, symbol } = normalizeAsset(poolKey);
  if (!chain || chain === 'THOR') return false;
  return STABLE_USD_SYMBOLS.has(symbol);
}

function medianBigInt(values) {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  const mid = Math.floor(sorted.length / 2);
  if (sorted.length % 2 === 1) return sorted[mid];
  return (sorted[mid - 1] + sorted[mid] + 1n) / 2n;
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

function impliedPriceFromStableSwap({ poolKey, fromCoin, toCoin, fromIsRune, feeRuneE8 }) {
  if (!isStableUsdPool(poolKey)) return null;
  let runeNetE8;
  let usdE8;
  if (fromIsRune) {
    runeNetE8 = fromCoin.amountE8 - feeRuneE8;
    usdE8 = toCoin.amountE8;
  } else {
    runeNetE8 = toCoin.amountE8 + feeRuneE8;
    usdE8 = fromCoin.amountE8;
  }
  if (runeNetE8 < MIN_IMPLIED_PRICE_RUNE_E8 || usdE8 <= 0n) return null;
  const priceE8 = (usdE8 * 100_000_000n + runeNetE8 / 2n) / runeNetE8;
  return priceE8 > 0n ? priceE8 : null;
}

/**
 * BigInt half-away-from-zero conversion from RUNE volume (1e8) and RUNE/USD
 * price (1e8) to USD cents (1e2): (vol_e8 * price_e8 + 5e13) / 1e14.
 */
export function computeVolumeUsdE2(volumeRuneE8, runePriceUsdE8) {
  const volume = nonNegativeBigInt(volumeRuneE8);
  const price = positiveBigInt(runePriceUsdE8);
  if (volume === null || price === null) return null;
  return ((volume * price + USD_CENTS_HALF) / USD_CENTS_DIVISOR).toString();
}

/**
 * Derive block-level RUNE/USD price (1e8 integer string) from executed USD
 * stablecoin-pool swaps in finalized block events. Used for RPC-repaired blocks
 * that were not sampled live against `thornode-core`.
 */
export function extractStableSwapImpliedRunePriceE8(payloadOrEvents) {
  if (!payloadOrEvents) return null;
  if (!Array.isArray(payloadOrEvents) && typeof payloadOrEvents === 'object'
    && Object.hasOwn(payloadOrEvents, 'impliedRunePriceUsdE8')) {
    const existing = positiveBigInt(payloadOrEvents.impliedRunePriceUsdE8);
    return existing === null ? null : existing.toString();
  }
  const events = Array.isArray(payloadOrEvents)
    ? payloadOrEvents
    : extractFinalizedEvents(payloadOrEvents);
  if (!Array.isArray(events)) return null;
  const impliedPrices = [];
  let scheduleDepth = 0;
  for (const event of events) {
    const type = decodeSwapEventText(event?.type).toLowerCase();
    if (type === 'schedule_start') { scheduleDepth += 1; continue; }
    if (type === 'schedule_end') { scheduleDepth = Math.max(0, scheduleDepth - 1); continue; }
    if (scheduleDepth > 0 || type !== 'swap') continue;
    const attributes = decodeEventAttributes(event?.attributes);
    if (String(attributes.get('stable_reserve') || '').trim().toLowerCase() === 'true') continue;
    const poolKey = String(attributes.get('pool') || '').trim().toUpperCase();
    const fromCoin = parseCoinAmountAsset(attributes.get('coin'));
    const toCoin = parseCoinAmountAsset(attributes.get('emit_asset'));
    const feeRuneE8 = nonNegativeBigInt(attributes.get('liquidity_fee_in_rune'));
    if (!poolKey || !fromCoin || !toCoin || feeRuneE8 === null) continue;
    const fromIsRune = fromCoin.asset === 'THOR.RUNE';
    const toIsRune = toCoin.asset === 'THOR.RUNE';
    if (fromIsRune === toIsRune) continue;
    const otherAsset = fromIsRune ? toCoin.asset : fromCoin.asset;
    if (isExcludedDerivedAsset(otherAsset) || isExcludedDerivedAsset(poolKey)) continue;
    const implied = impliedPriceFromStableSwap({ poolKey, fromCoin, toCoin, fromIsRune, feeRuneE8 });
    if (implied !== null) impliedPrices.push(implied);
  }
  const median = medianBigInt(impliedPrices);
  return median === null ? null : median.toString();
}

/**
 * Pure canonical parser for Pool Analysis swap events from either WS `NewBlock`
 * or RPC `block_results`. Reads ONLY finalized block events (never `txs_results`),
 * skips nested `schedule_start..schedule_end` blocks, and marks `complete: false`
 * on any malformed `swap` event so ingestion fails closed.
 */
export function parsePoolAnalysisSwapBlock(payload = {}, expectedHeight) {
  if (payload?.error) throw rpcError(payload.error);
  const result = payload?.result ?? payload;
  const height = Number(result?.height ?? result?.block?.header?.height);
  if (!Number.isSafeInteger(height) || height < 1
    || (expectedHeight !== undefined && height !== Number(expectedHeight))) {
    throw new Error('Pool Analysis swap block response has the wrong block height');
  }
  const events = extractFinalizedEvents(payload);
  if (events === undefined) {
    throw new Error('Pool Analysis finalized block events are unavailable');
  }
  if (events !== null && !Array.isArray(events)) {
    throw new Error('Invalid Pool Analysis finalized block events');
  }
  const rawTime = result?.block?.header?.time ?? payload?.block?.header?.time ?? null;
  const blockTimeNs = rawTime ? parseIsoTimestampNs(rawTime) : null;
  const blockTime = rawTime ? isoFromTimeOrNs(rawTime, blockTimeNs) : null;

  let scheduleDepth = 0;
  let swapEventCount = 0;
  let malformedEventCount = 0;
  const byPool = new Map();
  const stableImpliedPrices = [];

  for (const event of events || []) {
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

    const attributes = decodeEventAttributes(event?.attributes);
    if (String(attributes.get('stable_reserve') || '').trim().toLowerCase() === 'true') {
      continue;
    }
    const poolKey = String(attributes.get('pool') || '').trim().toUpperCase();
    const fromCoin = parseCoinAmountAsset(attributes.get('coin'));
    const toCoin = parseCoinAmountAsset(attributes.get('emit_asset'));
    const feeRuneE8 = nonNegativeBigInt(attributes.get('liquidity_fee_in_rune'));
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

    const volumeRuneE8 = fromIsRune ? fromCoin.amountE8 : (toCoin.amountE8 + feeRuneE8);
    swapEventCount += 1;
    let bucket = byPool.get(poolKey);
    if (!bucket) {
      bucket = { asset: poolKey, volumeRuneE8: 0n, feesRuneE8: 0n, swapCount: 0 };
      byPool.set(poolKey, bucket);
    }
    bucket.volumeRuneE8 += volumeRuneE8;
    bucket.feesRuneE8 += feeRuneE8;
    bucket.swapCount += 1;

    const implied = impliedPriceFromStableSwap({ poolKey, fromCoin, toCoin, fromIsRune, feeRuneE8 });
    if (implied !== null) stableImpliedPrices.push(implied);
  }

  const medianImplied = medianBigInt(stableImpliedPrices);
  const pools = [...byPool.values()]
    .sort((left, right) => left.asset.localeCompare(right.asset))
    .map((entry) => ({
      asset: entry.asset,
      volumeRuneE8: entry.volumeRuneE8.toString(),
      feesRuneE8: entry.feesRuneE8.toString(),
      swapCount: entry.swapCount
    }));

  return {
    height,
    blockTime,
    blockTimeNs,
    swapEventCount,
    malformedEventCount,
    complete: malformedEventCount === 0,
    impliedRunePriceUsdE8: medianImplied === null ? null : medianImplied.toString(),
    pools
  };
}

/**
 * Pure helper attaching a RUNE/USD e8 price (and computing per-pool USD cents)
 * onto a parsed block observation.
 */
export function attachBlockRunePrice(block, priceInfo = null) {
  const priceE8 = positiveBigInt(priceInfo?.runePriceUsdE8 ?? priceInfo?.rune_price_usd_e8);
  const priceSource = priceE8 === null
    ? null
    : String(priceInfo?.runePriceSource ?? priceInfo?.rune_price_source ?? 'thornode-core:network').trim() || null;
  const pools = (Array.isArray(block?.pools) ? block.pools : []).map((pool) => ({
    ...pool,
    volumeUsdE2: priceE8 === null
      ? null
      : computeVolumeUsdE2(pool.volumeRuneE8 ?? pool.volume_rune_e8, priceE8)
  }));
  return {
    ...block,
    runePriceUsdE8: priceE8 === null ? null : priceE8.toString(),
    runePriceSource: priceSource,
    pools
  };
}

function normalizeBlockForSave(input = {}) {
  const height = Number(input.height);
  const rawBlockTime = input.blockTime ?? input.block_time;
  const explicitNs = positiveBigInt(input.blockTimeNs ?? input.block_time_ns);
  const derivedNs = explicitNs ?? parseIsoTimestampNs(rawBlockTime);
  const blockTime = isoFromTimeOrNs(rawBlockTime, derivedNs);
  const swapEventCount = Number(input.swapEventCount ?? input.swap_event_count ?? 0);
  if (!Number.isSafeInteger(height) || height < 1
    || !blockTime || derivedNs === null
    || !Number.isSafeInteger(swapEventCount) || swapEventCount < 0
    || typeof input.complete !== 'boolean') {
    throw new Error('Invalid Pool Analysis swap block observation');
  }
  const runePriceE8 = input.runePriceUsdE8 ?? input.rune_price_usd_e8;
  const normalizedPriceE8 = runePriceE8 === null || runePriceE8 === undefined || runePriceE8 === ''
    ? null
    : positiveBigInt(runePriceE8);
  if (runePriceE8 !== null && runePriceE8 !== undefined && runePriceE8 !== '' && normalizedPriceE8 === null) {
    throw new Error(`Invalid RUNE price e8 at block ${height}`);
  }
  const runePriceSource = normalizedPriceE8 === null
    ? null
    : String(input.runePriceSource ?? input.rune_price_source ?? 'thornode-core:network').trim() || null;
  const source = String(input.source || 'liquify-ws').trim();
  if (!source) throw new Error(`Missing source at block ${height}`);

  const poolsByAsset = new Map();
  for (const pool of Array.isArray(input.pools) ? input.pools : []) {
    const asset = normalizeAsset(pool?.asset).asset;
    const volumeRuneE8 = nonNegativeBigInt(pool?.volumeRuneE8 ?? pool?.volume_rune_e8);
    const feesRuneE8 = nonNegativeBigInt(pool?.feesRuneE8 ?? pool?.fees_rune_e8);
    const swapCount = Number(pool?.swapCount ?? pool?.swap_count);
    const rawUsd = pool?.volumeUsdE2 ?? pool?.volume_usd_e2;
    const volumeUsdE2 = rawUsd !== null && rawUsd !== undefined && rawUsd !== ''
      ? nonNegativeBigInt(rawUsd)
      : (normalizedPriceE8 === null ? null : nonNegativeBigInt(computeVolumeUsdE2(volumeRuneE8, normalizedPriceE8)));
    if (!asset || volumeRuneE8 === null || feesRuneE8 === null
      || !Number.isSafeInteger(swapCount) || swapCount < 1
      || (rawUsd !== null && rawUsd !== undefined && rawUsd !== '' && volumeUsdE2 === null)) {
      throw new Error(`Invalid Pool Analysis swap pool row at block ${height}`);
    }
    poolsByAsset.set(asset, {
      height,
      block_time: blockTime,
      block_time_ns: derivedNs.toString(),
      asset,
      volume_rune_e8: volumeRuneE8.toString(),
      fees_rune_e8: feesRuneE8.toString(),
      volume_usd_e2: volumeUsdE2 === null ? null : volumeUsdE2.toString(),
      swap_count: swapCount
    });
  }

  return {
    block: {
      height,
      block_time: blockTime,
      block_time_ns: derivedNs.toString(),
      swap_event_count: swapEventCount,
      complete: input.complete,
      rune_price_usd_e8: normalizedPriceE8 === null ? null : normalizedPriceE8.toString(),
      rune_price_source: runePriceSource,
      source
    },
    pools: [...poolsByAsset.values()]
  };
}

/**
 * Atomic single-statement CTE upsert into `pool_analysis_swap_blocks` and
 * `pool_analysis_swap_block_pools`. Completely idempotent on replay: only
 * upgrades `complete: false -> true` or fills previously `null` RUNE pricing.
 */
export async function savePoolAnalysisSwapBlocks(client, blocks = []) {
  if (!Array.isArray(blocks) || !blocks.length) return 0;
  const deduped = new Map();
  for (const raw of blocks) {
    const normalized = normalizeBlockForSave(raw);
    const existing = deduped.get(normalized.block.height);
    if (!existing
      || (!existing.block.complete && normalized.block.complete)
      || (existing.block.complete === normalized.block.complete
        && existing.block.rune_price_usd_e8 === null && normalized.block.rune_price_usd_e8 !== null)) {
      deduped.set(normalized.block.height, normalized);
    }
  }
  const blockRows = [];
  const poolRows = [];
  for (const entry of [...deduped.values()].sort((a, b) => a.block.height - b.block.height)) {
    blockRows.push(entry.block);
    poolRows.push(...entry.pools);
  }
  const result = await client.query(
    `with incoming_blocks as (
       select height, block_time, block_time_ns, swap_event_count, complete,
              rune_price_usd_e8, rune_price_source, source
       from jsonb_to_recordset($1::jsonb) as b(
         height bigint, block_time timestamptz, block_time_ns bigint,
         swap_event_count integer, complete boolean,
         rune_price_usd_e8 numeric, rune_price_source text, source text
       )
     ), incoming_pools as (
       select height, block_time, block_time_ns, asset,
              volume_rune_e8, fees_rune_e8, volume_usd_e2, swap_count
       from jsonb_to_recordset($2::jsonb) as p(
         height bigint, block_time timestamptz, block_time_ns bigint, asset text,
         volume_rune_e8 numeric, fees_rune_e8 numeric, volume_usd_e2 numeric, swap_count integer
       )
     ), existing_blocks as (
       select b.height, b.complete, b.rune_price_usd_e8
       from pool_analysis_swap_blocks b
       join incoming_blocks i on i.height = b.height
     ), upserted_blocks as (
       insert into pool_analysis_swap_blocks as current (
         height, block_time, block_time_ns, swap_event_count, complete,
         rune_price_usd_e8, rune_price_source, source, observed_at
       )
       select height, block_time, block_time_ns, swap_event_count, complete,
              rune_price_usd_e8, rune_price_source, source, now()
       from incoming_blocks
       on conflict (height) do update set
         block_time = excluded.block_time,
         block_time_ns = excluded.block_time_ns,
         swap_event_count = case
           when not current.complete and excluded.complete then excluded.swap_event_count
           else current.swap_event_count
         end,
         complete = current.complete or excluded.complete,
         rune_price_usd_e8 = coalesce(current.rune_price_usd_e8, excluded.rune_price_usd_e8),
         rune_price_source = case
           when current.rune_price_usd_e8 is null and excluded.rune_price_usd_e8 is not null
             then excluded.rune_price_source
           else current.rune_price_source
         end,
         source = case
           when not current.complete and excluded.complete then excluded.source
           else current.source
         end,
         observed_at = now()
       where (not current.complete and excluded.complete)
          or (current.rune_price_usd_e8 is null and excluded.rune_price_usd_e8 is not null)
       returning height
     ), upgraded_incomplete as (
       select i.height
       from incoming_blocks i
       join existing_blocks e on e.height = i.height
       where not e.complete and i.complete
     ), cleared_stale_pools as (
       delete from pool_analysis_swap_block_pools p
       using upgraded_incomplete u
       where p.height = u.height
         and not exists (
           select 1 from incoming_pools ip
           where ip.height = p.height and ip.asset = p.asset
         )
     ), upserted_pools as (
       insert into pool_analysis_swap_block_pools as current (
         height, block_time, block_time_ns, asset,
         volume_rune_e8, fees_rune_e8, volume_usd_e2, swap_count
       )
       select ip.height, ip.block_time, ip.block_time_ns, ip.asset,
              ip.volume_rune_e8, ip.fees_rune_e8, ip.volume_usd_e2, ip.swap_count
       from incoming_pools ip
       where exists (select 1 from upserted_blocks u where u.height = ip.height)
       on conflict (height, asset) do update set
         block_time = excluded.block_time,
         block_time_ns = excluded.block_time_ns,
         volume_rune_e8 = case
           when exists (select 1 from upgraded_incomplete u where u.height = current.height)
             then excluded.volume_rune_e8
           else current.volume_rune_e8
         end,
         fees_rune_e8 = case
           when exists (select 1 from upgraded_incomplete u where u.height = current.height)
             then excluded.fees_rune_e8
           else current.fees_rune_e8
         end,
         swap_count = case
           when exists (select 1 from upgraded_incomplete u where u.height = current.height)
             then excluded.swap_count
           else current.swap_count
         end,
         volume_usd_e2 = case
           when exists (select 1 from upgraded_incomplete u where u.height = current.height)
             then excluded.volume_usd_e2
           else coalesce(current.volume_usd_e2, excluded.volume_usd_e2)
         end
     )
     select count(*)::integer as affected from upserted_blocks`,
    [JSON.stringify(blockRows), JSON.stringify(poolRows)]
  );
  return Number(result.rows?.[0]?.affected ?? result.rowCount ?? 0);
}

/**
 * Fetch up to 10 `block_results` entries in one JSON-RPC POST batch through
 * the shared provider transport with durable cooldown hooks, NativeSwap
 * single-item unwrap, and abort-safe error handling.
 */
export async function fetchPoolAnalysisSwapBlockBatch(
  client,
  heights,
  { signal, transport = requestFromProviders, bases = config.rpcRestUrls, timeoutMs = 30_000 } = {}
) {
  if (!Array.isArray(heights) || !heights.length || heights.length > RPC_MAX_BATCH_SIZE) {
    throw new Error(`Invalid Pool Analysis swap RPC batch size (maximum ${RPC_MAX_BATCH_SIZE})`);
  }
  signal?.throwIfAborted();
  const hooks = providerLifecycleHooks({ client, scope: 'pool-analysis-swap-repair' });
  const payload = await transport({
    bases,
    path: '/',
    timeoutMs,
    headers: {
      Accept: 'application/json',
      'Content-Type': 'application/json',
      'x-client-id': 'BooneTools-PoolAnalysis'
    },
    request: {
      method: 'POST',
      signal,
      body: JSON.stringify(heights.map((height) => ({
        jsonrpc: '2.0',
        id: String(height),
        method: 'block_results',
        params: { height: String(height) }
      })))
    },
    ...hooks,
    beforeRequest: async (context) => {
      signal?.throwIfAborted();
      await hooks.beforeRequest(context);
      signal?.throwIfAborted();
    },
    // Intentional cancellation is not a provider outage.
    onProviderError: (error, context) => (
      signal?.aborted && (error === signal.reason || error?.name === 'AbortError')
        ? undefined
        : hooks.onProviderError(error, context)
    )
  });
  // NativeSwap unwraps a single-item JSON-RPC batch into an object.
  return heights.length === 1 && payload && !Array.isArray(payload)
    && String(payload.id) === String(heights[0])
    ? [payload]
    : payload;
}

function extractCoreNetworkRunePrice(core) {
  const payload = core?.payload || core;
  const network = coreSnapshotValue(core, 'network', null);
  const priceE8 = positiveBigInt(network?.rune_price_in_tor);
  if (priceE8 === null) return null;
  const meta = payload?.field_meta?.network;
  if (meta && meta.status === 'error') return null;
  const fetchedMs = Date.parse(String(
    meta?.fetched_at || core?.sourceUpdatedAt || payload?.as_of || core?.as_of || ''
  ));
  if (!Number.isFinite(fetchedMs)) return null;
  return {
    runePriceUsdE8: priceE8.toString(),
    fetchedAtMs: fetchedMs,
    runePriceSource: 'thornode-core:network'
  };
}

/**
 * Listener helper (wired by Wave 2 in `listener.js`) that maintains a 60s
 * in-memory cache of `thornode-core` `network.rune_price_in_tor` (NEVER
 * `oracle_prices`), attaches fresh pricing to each parsed WS block, and
 * persists atomically with strict failure isolation.
 */
export function createListenerPoolSwapWriter({
  client: defaultClient = null,
  getThorNodeCoreSnapshot: getCoreSnapshotFn = getThorNodeCoreSnapshot,
  priceMaxAgeMs = config.poolAnalysisSwapPriceMaxAgeMs ?? 300_000,
  cacheTtlMs = 60_000,
  now = Date.now,
  log = () => {},
  save = savePoolAnalysisSwapBlocks
} = {}) {
  const effectiveMaxAgeMs = Math.max(1, Number(priceMaxAgeMs) || 300_000);
  const effectiveCacheTtlMs = Math.max(1, Number(cacheTtlMs) || 60_000);
  let cachedPrice = null;
  let cachedAtMs = 0;
  let blocksPersisted = 0;
  let swapEventsSeen = 0;
  let lastError = '';

  async function resolveRunePrice(activeClient, blockTimeMs) {
    const nowMs = Number(typeof now === 'function' ? now() : now);
    if (!cachedPrice || nowMs - cachedAtMs >= effectiveCacheTtlMs) {
      try {
        const core = await getCoreSnapshotFn({ client: activeClient, allowStale: true });
        cachedPrice = extractCoreNetworkRunePrice(core);
        cachedAtMs = nowMs;
      } catch (error) {
        log(`Pool Analysis swap price lookup failed: ${error?.message || String(error)}`);
      }
    }
    if (!cachedPrice || !Number.isFinite(blockTimeMs)) return null;
    if (Math.abs(blockTimeMs - cachedPrice.fetchedAtMs) > effectiveMaxAgeMs) return null;
    return {
      runePriceUsdE8: cachedPrice.runePriceUsdE8,
      runePriceSource: cachedPrice.runePriceSource
    };
  }

  async function writeBlock(firstArg, secondArg, thirdArg) {
    let activeClient = defaultClient;
    let parsedBlock = firstArg;
    let options = secondArg || {};
    // Support both writeBlock(parsedBlock, { client, ... }) and writeBlock(client, parsedBlock, options).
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
        status: POOL_ANALYSIS_SWAP_WRITE_STATUS.FAILED,
        complete: false,
        height: null,
        swapEventCount: 0,
        priced: false,
        error: 'Missing client or block'
      };
    }
    try {
      // Prefer exact nanosecond timestamp parsed directly from WS block.header.time
      // over millisecond-truncated storedHeader.blockTime.
      const blockTimeNs = positiveBigInt(parsedBlock.blockTimeNs ?? parsedBlock.block_time_ns)
        ?? parseIsoTimestampNs(options.blockTimeNs ?? options.block_time_ns ?? options.blockTime ?? parsedBlock.blockTime);
      const blockTime = isoFromTimeOrNs(parsedBlock.blockTime ?? options.blockTime, blockTimeNs);
      const blockTimeMs = blockTime ? Date.parse(blockTime) : NaN;
      const priceInfo = await resolveRunePrice(activeClient, blockTimeMs);
      const pricedBlock = attachBlockRunePrice({
        ...parsedBlock,
        blockTime,
        blockTimeNs,
        source: String(options.source || parsedBlock.source || 'liquify-ws')
      }, priceInfo);
      await save(activeClient, [pricedBlock]);
      const complete = Boolean(pricedBlock.complete);
      const swapEventCount = Number(pricedBlock.swapEventCount ?? pricedBlock.swap_event_count ?? 0) || 0;
      const status = !complete
        ? POOL_ANALYSIS_SWAP_WRITE_STATUS.INCOMPLETE
        : swapEventCount > 0
          ? POOL_ANALYSIS_SWAP_WRITE_STATUS.COMPLETE_NONEMPTY
          : POOL_ANALYSIS_SWAP_WRITE_STATUS.COMPLETE_EMPTY;
      blocksPersisted += 1;
      swapEventsSeen += swapEventCount;
      lastError = '';
      return {
        persisted: true,
        status,
        complete,
        height: pricedBlock.height,
        swapEventCount,
        priced: pricedBlock.runePriceUsdE8 !== null,
        error: ''
      };
    } catch (error) {
      const message = error?.message || String(error);
      lastError = `block ${parsedBlock?.height ?? 'unknown'}: ${message}`;
      log(`Pool Analysis swap block ${parsedBlock?.height ?? 'unknown'}: ${message}`);
      return {
        persisted: false,
        status: POOL_ANALYSIS_SWAP_WRITE_STATUS.FAILED,
        complete: false,
        height: parsedBlock?.height ?? null,
        swapEventCount: 0,
        priced: false,
        error: message
      };
    }
  }

  return {
    writeBlock,
    resolveRunePrice,
    resetPriceCache() {
      cachedPrice = null;
      cachedAtMs = 0;
    },
    getStats() {
      return {
        pool_swap_blocks_persisted: blocksPersisted,
        pool_swap_events_seen: swapEventsSeen,
        last_pool_swap_error: lastError
      };
    }
  };
}

async function detectOptionalTables(client) {
  const { rows } = await client.query(
    `select
       to_regclass('chain_block_headers') is not null as has_headers,
       to_regclass('system_income_pol_blocks') is not null as has_sipol,
       to_regclass('pool_dislocation_observations') is not null as has_dislocation,
       to_regclass('pool_analysis_daily') is not null as has_daily`
  );
  const row = rows[0] || {};
  return {
    hasHeaders: Boolean(row.has_headers),
    hasSipol: Boolean(row.has_sipol),
    hasDislocation: Boolean(row.has_dislocation),
    hasDaily: Boolean(row.has_daily)
  };
}

async function loadSwapBlockBoundaries(client, fromNs, toNs) {
  const { rows } = await client.query(
    `select
       (select height::text from pool_analysis_swap_blocks
        where block_time_ns < $1::bigint
        order by block_time_ns desc, height desc limit 1) as prev_height,
       (select height::text from pool_analysis_swap_blocks
        where block_time_ns >= $2::bigint
        order by block_time_ns asc, height asc limit 1) as next_height`,
    [fromNs.toString(), toNs.toString()]
  );
  const row = rows[0] || {};
  return {
    prevHeight: row.prev_height == null ? null : Number(row.prev_height),
    nextHeight: row.next_height == null ? null : Number(row.next_height)
  };
}

async function loadFallbackBoundaries(client, fromSec, toSec, fromNs, toNs, tables) {
  const prevCandidates = [];
  const nextCandidates = [];
  const swapBounds = await loadSwapBlockBoundaries(client, fromNs, toNs);
  if (swapBounds.prevHeight !== null) prevCandidates.push(swapBounds.prevHeight);
  if (swapBounds.nextHeight !== null) nextCandidates.push(swapBounds.nextHeight);

  const prevTimeIso = new Date(fromSec * 1000 - 1).toISOString();
  const nextTimeIso = new Date(toSec * 1000 + 1).toISOString();
  const extraTables = [
    ...(tables.hasHeaders ? ['chain_block_headers'] : []),
    ...(tables.hasSipol ? ['system_income_pol_blocks'] : [])
  ];
  for (const table of extraTables) {
    const { rows } = await client.query(
      `select
         (select t.height::text from ${table} t
          left join pool_analysis_swap_blocks b on b.height = t.height
          where t.block_time < $1::timestamptz
            and (b.height is null or b.block_time_ns < $3::bigint)
          order by t.block_time desc, t.height desc limit 1) as prev_height,
         (select t.height::text from ${table} t
          left join pool_analysis_swap_blocks b on b.height = t.height
          where t.block_time >= $2::timestamptz
            and (b.height is null or b.block_time_ns >= $4::bigint)
          order by t.block_time asc, t.height asc limit 1) as next_height`,
      [prevTimeIso, nextTimeIso, fromNs.toString(), toNs.toString()]
    );
    const row = rows[0] || {};
    if (row.prev_height != null) prevCandidates.push(Number(row.prev_height));
    if (row.next_height != null) nextCandidates.push(Number(row.next_height));
  }
  return {
    prevHeight: prevCandidates.length ? Math.max(...prevCandidates) : null,
    nextHeight: nextCandidates.length ? Math.min(...nextCandidates) : null
  };
}

async function checkRangeContiguity(client, prevHeight, nextHeight, fromNs, toNs) {
  const expected = nextHeight - prevHeight + 1;
  const { rows } = await client.query(
    `select
       count(*)::integer as total_rows,
       count(*) filter (where complete)::integer as complete_rows,
       count(*) filter (
         where height > $1::bigint and height < $2::bigint
           and (block_time_ns < $3::bigint or block_time_ns >= $4::bigint)
       )::integer as out_of_range_rows
     from pool_analysis_swap_blocks
     where height between $1::bigint and $2::bigint`,
    [prevHeight, nextHeight, fromNs.toString(), toNs.toString()]
  );
  const row = rows[0] || {};
  const totalRows = Number(row.total_rows || 0);
  const completeRows = Number(row.complete_rows || 0);
  const outOfRangeRows = Number(row.out_of_range_rows || 0);
  return {
    expected,
    totalRows,
    completeRows,
    missingCount: Math.max(0, expected - completeRows),
    contiguous: expected >= 2 && totalRows === expected && completeRows === expected && outOfRangeRows === 0
  };
}

function groupConsecutiveRanges(heights, maxPageSize = RPC_BLOCKCHAIN_PAGE_SIZE) {
  const sorted = [...new Set(heights)].sort((a, b) => a - b);
  const ranges = [];
  let cursor = 0;
  while (cursor < sorted.length) {
    const minHeight = sorted[cursor];
    let maxHeight = minHeight;
    let endIndex = cursor;
    while (endIndex + 1 < sorted.length
      && sorted[endIndex + 1] - minHeight + 1 <= maxPageSize) {
      endIndex += 1;
      maxHeight = sorted[endIndex];
    }
    ranges.push({ minHeight, maxHeight });
    cursor = endIndex + 1;
  }
  return ranges;
}

async function resolveTimestampsForRepair(client, missingHeights, {
  fromSec,
  toSec,
  tables,
  signal,
  fetchBlockHeadersRange
}) {
  const resolved = new Map();
  // 1. Existing incomplete rows already have exact nanosecond timestamps.
  const existingSwap = await client.query(
    `select height::text, block_time, block_time_ns::text
     from pool_analysis_swap_blocks
     where height = any($1::bigint[])`,
    [missingHeights]
  );
  for (const row of existingSwap.rows) {
    const h = Number(row.height);
    const ns = positiveBigInt(row.block_time_ns);
    if (ns !== null) {
      resolved.set(h, {
        blockTime: isoFromTimeOrNs(row.block_time, ns),
        blockTimeNs: ns,
        exactNs: true
      });
    }
  }

  // 2. Fallback timestamps from durable header ledgers when clearly away from
  // window boundaries (where sub-millisecond precision cannot flip membership).
  const remainingForDb = missingHeights.filter((h) => !resolved.has(h));
  if (remainingForDb.length) {
    const fallbackTables = [
      ...(tables.hasHeaders ? ['chain_block_headers'] : []),
      ...(tables.hasSipol ? ['system_income_pol_blocks'] : [])
    ];
    for (const table of fallbackTables) {
      const stillMissing = remainingForDb.filter((h) => !resolved.has(h));
      if (!stillMissing.length) break;
      const { rows } = await client.query(
        `select height::text, block_time
         from ${table}
         where height = any($1::bigint[])`,
        [stillMissing]
      );
      for (const row of rows) {
        const h = Number(row.height);
        const ms = Date.parse(row.block_time);
        if (!Number.isFinite(ms) || ms <= 0) continue;
        const nearBoundary = Math.abs(ms - fromSec * 1000) <= BOUNDARY_EXACT_TIME_MARGIN_MS
          || Math.abs(ms - toSec * 1000) <= BOUNDARY_EXACT_TIME_MARGIN_MS;
        resolved.set(h, {
          blockTime: new Date(ms).toISOString(),
          blockTimeNs: BigInt(ms) * NS_PER_MS,
          exactNs: !nearBoundary
        });
      }
    }
  }

  // 3. Fetch exact RFC3339 nanosecond headers via RPC /blockchain for any height
  // still missing a timestamp OR near a window boundary.
  const needRpcHeaders = missingHeights.filter((h) => !resolved.has(h) || !resolved.get(h).exactNs);
  if (needRpcHeaders.length) {
    const headerFetcher = fetchBlockHeadersRange
      || ((minHeight, maxHeight) => fetchThorchainRpc('/blockchain', { minHeight, maxHeight }, {
        cooldownClient: client,
        cooldownScope: 'pool-analysis-swap-repair',
        signal
      }));
    const ranges = groupConsecutiveRanges(needRpcHeaders, RPC_BLOCKCHAIN_PAGE_SIZE);
    for (const { minHeight, maxHeight } of ranges) {
      signal?.throwIfAborted();
      try {
        const payload = await headerFetcher(minHeight, maxHeight);
        const metas = Array.isArray(payload?.result?.block_metas)
          ? payload.result.block_metas
          : Array.isArray(payload?.block_metas) ? payload.block_metas : [];
        for (const meta of metas) {
          const h = Number(meta?.header?.height);
          const rawTime = meta?.header?.time;
          const ns = parseIsoTimestampNs(rawTime);
          if (Number.isSafeInteger(h) && ns !== null) {
            resolved.set(h, {
              blockTime: isoFromTimeOrNs(rawTime, ns),
              blockTimeNs: ns,
              exactNs: true
            });
          }
        }
      } catch (error) {
        if (signal?.aborted) throw error;
        // Leave any existing non-boundary fallback intact; missing heights fail closed later.
      }
    }
  }
  return resolved;
}

async function findNearestStoredPriceE8(client, blockTimeNs, priceMaxAgeMs, tables) {
  const marginNs = BigInt(priceMaxAgeMs) * NS_PER_MS;
  const lowNs = blockTimeNs > marginNs ? blockTimeNs - marginNs : 1n;
  const highNs = blockTimeNs + marginNs;
  const { rows } = await client.query(
    `select rune_price_usd_e8::text, abs(block_time_ns - $1::bigint) as dist
     from pool_analysis_swap_blocks
     where block_time_ns between $2::bigint and $3::bigint
       and rune_price_usd_e8 > 0
     order by dist asc, height desc
     limit 1`,
    [blockTimeNs.toString(), lowNs.toString(), highNs.toString()]
  );
  if (rows[0]?.rune_price_usd_e8) {
    return {
      runePriceUsdE8: rows[0].rune_price_usd_e8,
      runePriceSource: 'pool-analysis-swap-blocks:nearest'
    };
  }
  if (tables.hasDislocation) {
    const centerMs = Number(blockTimeNs / NS_PER_MS);
    const { rows: dislocRows } = await client.query(
      `select pool_price_usd, pool_balance_asset, pool_balance_rune,
              abs(extract(epoch from (observed_at - $1::timestamptz))) as dist
       from pool_dislocation_observations
       where observed_at between $2::timestamptz and $3::timestamptz
         and pool_status = 'Available'
         and pool_price_usd > 0
         and pool_balance_asset > 0
         and pool_balance_rune > 0
       order by dist asc, pool_balance_rune desc
       limit 1`,
      [
        new Date(centerMs).toISOString(),
        new Date(centerMs - priceMaxAgeMs).toISOString(),
        new Date(centerMs + priceMaxAgeMs).toISOString()
      ]
    );
    const candidate = dislocRows[0];
    if (candidate) {
      const runeUsd = (Number(candidate.pool_price_usd) * Number(candidate.pool_balance_asset))
        / Number(candidate.pool_balance_rune);
      if (Number.isFinite(runeUsd) && runeUsd > 0) {
        return {
          runePriceUsdE8: String(Math.round(runeUsd * 1e8)),
          runePriceSource: 'pool-dislocation:nearest'
        };
      }
    }
  }
  return null;
}

async function resolveClosingRunePriceE8(client, toNs, priceMaxAgeMs, coreSnapshot) {
  const marginNs = BigInt(priceMaxAgeMs) * NS_PER_MS;
  const lowNs = toNs > marginNs ? toNs - marginNs : 1n;
  const { rows } = await client.query(
    `select rune_price_usd_e8::text
     from pool_analysis_swap_blocks
     where block_time_ns <= $1::bigint
       and block_time_ns >= $2::bigint
       and rune_price_usd_e8 > 0
     order by block_time_ns desc, height desc
     limit 1`,
    [toNs.toString(), lowNs.toString()]
  );
  if (rows[0]?.rune_price_usd_e8) return rows[0].rune_price_usd_e8;
  const corePrice = extractCoreNetworkRunePrice(coreSnapshot);
  if (corePrice) {
    const toMs = Number(toNs / NS_PER_MS);
    if (Math.abs(toMs - corePrice.fetchedAtMs) <= priceMaxAgeMs) {
      return corePrice.runePriceUsdE8;
    }
  }
  return null;
}

async function loadCachedIntradaySnapshotsAtCutoff(client, assets, cutoff) {
  if (!assets.length) return new Map();
  const bucketIso = isoFromSeconds(cutoff);
  const startIso = isoFromSeconds(midnightSeconds(cutoff));
  const dayLabel = dayFromSeconds(cutoff);
  const { rows } = await client.query(
    `select asset, bucket_end, volume_rune_e8::text, volume_usd_e2::text,
            fees_rune_e8::text, rune_price_usd::text,
            coalesce(to_jsonb(snap)->>'source', 'liquify-midgard-swaps') as source
     from pool_analysis_intraday_snapshots snap
     where asset = any($1::text[]) and bucket_end = $2::timestamptz`,
    [assets, bucketIso]
  );
  return new Map(rows.map((row) => [row.asset, {
    ...row,
    day: dayLabel,
    interval_start: startIso,
    interval_end: bucketIso,
    partial: true,
    source: row.source || POOL_ANALYSIS_MIDGARD_SOURCE
  }]));
}

function buildZeroHead(asset, cutoff, source = POOL_ANALYSIS_WS_SOURCE) {
  const stamp = isoFromSeconds(cutoff);
  return {
    asset,
    day: stamp.slice(0, 10),
    interval_start: stamp,
    interval_end: stamp,
    volume_rune_e8: '0',
    volume_usd_e2: '0',
    fees_rune_e8: '0',
    rune_price_usd: '0',
    partial: true,
    source
  };
}

async function resolveCutoffCoverageHeight(client, fromSec, toSec) {
  const fromNs = BigInt(fromSec) * NS_PER_SECOND;
  const toNs = BigInt(toSec) * NS_PER_SECOND;
  const bounds = await loadSwapBlockBoundaries(client, fromNs, toNs);
  if (bounds.prevHeight === null || bounds.nextHeight === null) return null;
  if (fromSec === toSec) {
    if (bounds.nextHeight !== bounds.prevHeight + 1) return null;
    const check = await checkRangeContiguity(client, bounds.prevHeight, bounds.nextHeight, fromNs, toNs);
    return check.contiguous ? bounds.prevHeight : null;
  }
  if (bounds.nextHeight <= bounds.prevHeight) return null;
  const check = await checkRangeContiguity(client, bounds.prevHeight, bounds.nextHeight, fromNs, toNs);
  return check.contiguous ? bounds.nextHeight - 1 : null;
}

/**
 * WS-first live intraday prefix resolver for Pool Analysis (`[midnight, cutoff)`).
 * Determines cutoff from local Postgres block ledgers (0 Midgard calls), repairs
 * bounded short gaps (`<= repairMaxBlocks`) via batched JSON-RPC `block_results`,
 * materializes ALL `assets` (including 0-swap pools with positive closing
 * `rune_price_usd`) in one SQL query, and fails closed on any gap/staleness/price
 * issue so ingestion falls back automatically to Midgard.
 */
export async function resolveLivePoolAnalysisRollupFromBlocks(client, options = {}) {
  const signal = options.signal;
  signal?.throwIfAborted();
  const assets = [...new Set((Array.isArray(options.assets) ? options.assets : [])
    .map((asset) => normalizeAsset(asset).asset).filter(Boolean))].sort();
  if (!assets.length) return { ok: false, fallbackReason: 'no-assets' };

  const nowDate = resolvedNow(options.now);
  const nowMs = nowDate.getTime();
  const repairMaxBlocks = Math.max(0, Math.trunc(Number(
    options.repairMaxBlocks ?? config.poolAnalysisSwapRepairMaxBlocks ?? 300
  )));
  const repairBudgetMs = Math.max(1, Math.trunc(Number(
    options.repairBudgetMs ?? config.poolAnalysisSwapRepairBudgetMs ?? 30_000
  )) || 30_000);
  const priceMaxAgeMs = Math.max(1, Math.trunc(Number(
    options.priceMaxAgeMs ?? config.poolAnalysisSwapPriceMaxAgeMs ?? 300_000
  )) || 300_000);

  const tables = await detectOptionalTables(client);

  // 1. Determine WS cutoff from latest known chain/swap block head (clamped <= now).
  const swapHeadRes = await client.query(
    `select height::text, block_time, block_time_ns::text
     from pool_analysis_swap_blocks
     order by height desc
     limit 1`
  );
  let headMs = swapHeadRes.rows[0] ? Date.parse(swapHeadRes.rows[0].block_time) : 0;
  if (tables.hasHeaders) {
    const headerHeadRes = await client.query(
      `select height::text, block_time
       from chain_block_headers
       order by height desc
       limit 1`
    );
    const headerMs = headerHeadRes.rows[0] ? Date.parse(headerHeadRes.rows[0].block_time) : 0;
    if (Number.isFinite(headerMs) && headerMs > headMs) headMs = headerMs;
  }
  if (!Number.isFinite(headMs) || headMs <= 0) {
    return { ok: false, fallbackReason: 'no-head', stats: { repairedBlocks: 0, missingBlocks: 0 } };
  }
  const clampedHeadMs = Math.min(headMs, nowMs);
  const wsCutoff = Math.floor(clampedHeadMs / (SNAPSHOT_SECONDS * 1000)) * SNAPSHOT_SECONDS;
  if (wsCutoff <= 0 || nowMs - wsCutoff * 1000 > FRESHNESS_MAX_MS) {
    return {
      ok: false,
      fallbackReason: 'stale-head',
      cutoff: wsCutoff,
      stats: { repairedBlocks: 0, missingBlocks: 0 }
    };
  }

  // 2. Midnight synthetic zero prefix (0 RPC/Midgard swap queries).
  const dayMidnight = midnightSeconds(wsCutoff);
  if (wsCutoff === dayMidnight) {
    const midnightCoverageHeight = await resolveCutoffCoverageHeight(client, wsCutoff, wsCutoff).catch(() => null);
    const heads = new Map(assets.map((asset) => [asset, {
      ...buildZeroHead(asset, wsCutoff, POOL_ANALYSIS_WS_SOURCE),
      fees_usd: 0,
      fees_usd_e16: '0',
      coverage_height: midnightCoverageHeight
    }]));
    return {
      ok: true,
      cutoff: wsCutoff,
      source: POOL_ANALYSIS_WS_SOURCE,
      midnight: true,
      cached: false,
      coverageHeight: midnightCoverageHeight,
      heads,
      stats: { repairedBlocks: 0, missingBlocks: 0, cachedAll: false, coverageHeight: midnightCoverageHeight }
    };
  }

  // 3. Batch-check already-materialized intraday snapshots at bucket_end = wsCutoff.
  const cachedByAsset = options.loadCachedSnapshots
    ? await options.loadCachedSnapshots(client, assets, wsCutoff)
    : await loadCachedIntradaySnapshotsAtCutoff(client, assets, wsCutoff);
  if (cachedByAsset.size === assets.length) {
    const sources = new Set([...cachedByAsset.values()].map((head) => head.source));
    const singleSource = sources.size === 1 ? [...sources][0] : POOL_ANALYSIS_WS_SOURCE;
    const cachedCoverageHeight = singleSource === POOL_ANALYSIS_WS_SOURCE
      ? await resolveCutoffCoverageHeight(client, dayMidnight, wsCutoff).catch(() => null)
      : null;
    if (cachedCoverageHeight !== null) {
      for (const [asset, head] of cachedByAsset) {
        if (head.source === POOL_ANALYSIS_WS_SOURCE) {
          cachedByAsset.set(asset, { ...head, coverage_height: cachedCoverageHeight });
        }
      }
    }
    return {
      ok: true,
      cutoff: wsCutoff,
      source: singleSource,
      midnight: false,
      cached: true,
      coverageHeight: cachedCoverageHeight,
      heads: cachedByAsset,
      stats: { repairedBlocks: 0, missingBlocks: 0, cachedAll: true, coverageHeight: cachedCoverageHeight }
    };
  }

  // 4. Prove exact [midnightNs, cutoffNs) boundaries & detect missing/incomplete blocks.
  const fromNs = BigInt(dayMidnight) * NS_PER_SECOND;
  const toNs = BigInt(wsCutoff) * NS_PER_SECOND;
  let repairedBlocks = 0;
  let missingBlocks = 0;

  let swapBounds = await loadSwapBlockBoundaries(client, fromNs, toNs);
  let contiguity = swapBounds.prevHeight !== null && swapBounds.nextHeight !== null && swapBounds.nextHeight > swapBounds.prevHeight
    ? await checkRangeContiguity(client, swapBounds.prevHeight, swapBounds.nextHeight, fromNs, toNs)
    : null;

  if (!contiguity?.contiguous) {
    const candidate = await loadFallbackBoundaries(client, dayMidnight, wsCutoff, fromNs, toNs, tables);
    if (candidate.prevHeight === null || candidate.nextHeight === null || candidate.nextHeight <= candidate.prevHeight) {
      return {
        ok: false,
        fallbackReason: 'missing-boundaries',
        cutoff: wsCutoff,
        stats: { repairedBlocks: 0, missingBlocks: 0 }
      };
    }
    const check = await checkRangeContiguity(client, candidate.prevHeight, candidate.nextHeight, fromNs, toNs);
    missingBlocks = check.missingCount;
    if (missingBlocks > repairMaxBlocks) {
      return {
        ok: false,
        fallbackReason: 'gap-exceeds-repair-cap',
        cutoff: wsCutoff,
        stats: { repairedBlocks: 0, missingBlocks }
      };
    }
    if (missingBlocks > 0) {
      const { rows: missingRows } = await client.query(
        `select h::text as height
         from generate_series($1::bigint, $2::bigint) as h
         left join pool_analysis_swap_blocks b on b.height = h
         where b.height is null or not b.complete
         order by h asc`,
        [candidate.prevHeight, candidate.nextHeight]
      );
      const missingHeights = missingRows.map((row) => Number(row.height));
      if (missingHeights.length > repairMaxBlocks) {
        return {
          ok: false,
          fallbackReason: 'gap-exceeds-repair-cap',
          cutoff: wsCutoff,
          stats: { repairedBlocks: 0, missingBlocks: missingHeights.length }
        };
      }
      const timestamps = await resolveTimestampsForRepair(client, missingHeights, {
        fromSec: dayMidnight,
        toSec: wsCutoff,
        tables,
        signal,
        fetchBlockHeadersRange: options.fetchBlockHeadersRange
      });
      const repairableHeights = missingHeights.filter((h) => timestamps.has(h));
      if (repairableHeights.length < missingHeights.length) {
        return {
          ok: false,
          fallbackReason: 'missing-repair-timestamps',
          cutoff: wsCutoff,
          stats: { repairedBlocks: 0, missingBlocks: missingHeights.length }
        };
      }
      const fetchBatch = options.fetchBlockResultsBatch
        || ((heights) => fetchPoolAnalysisSwapBlockBatch(client, heights, { signal }));
      const clockNow = options.clockNow || Date.now;
      const deadline = clockNow() + repairBudgetMs;
      const concurrency = options.batchConcurrency ?? (
        config.thorchainProviderBalancingEnabled && hasThorchainProviderPair(config.rpcRestUrls) ? 2 : 1
      );
      const corePrice = extractCoreNetworkRunePrice(options.coreSnapshot);
      const windows = concurrentBatchWindows(
        repairableHeights,
        (batch) => fetchBatch(batch),
        {
          batchSize: Math.min(RPC_MAX_BATCH_SIZE, Math.max(1, Math.trunc(options.batchSize ?? RPC_MAX_BATCH_SIZE))),
          concurrency,
          delayMs: options.requestSpacingMs ?? 150,
          signal,
          shouldContinue: () => clockNow() < deadline
        }
      );
      for await (const window of windows) {
        const pendingParsed = [];
        let batchFailed = false;
        for (const outcome of window) {
          if (outcome.status === 'rejected') {
            if (signal?.aborted) throw outcome.reason;
            batchFailed = true;
            continue;
          }
          const batch = outcome.items;
          const payload = outcome.value;
          if (!Array.isArray(payload)) {
            batchFailed = true;
            continue;
          }
          const byId = new Map(payload.map((entry) => [String(entry?.id), entry]));
          for (const height of batch) {
            const entry = byId.get(String(height));
            if (!entry) { batchFailed = true; continue; }
            try {
              const parsed = parsePoolAnalysisSwapBlock(entry, height);
              const ts = timestamps.get(height);
              let priceInfo = parsed.impliedRunePriceUsdE8
                ? { runePriceUsdE8: parsed.impliedRunePriceUsdE8, runePriceSource: 'thorchain-rpc:stable-swap-implied' }
                : null;
              if (!priceInfo) {
                priceInfo = await findNearestStoredPriceE8(client, ts.blockTimeNs, priceMaxAgeMs, tables);
              }
              if (!priceInfo && corePrice) {
                const blockMs = Number(ts.blockTimeNs / NS_PER_MS);
                if (Math.abs(blockMs - corePrice.fetchedAtMs) <= priceMaxAgeMs) {
                  priceInfo = {
                    runePriceUsdE8: corePrice.runePriceUsdE8,
                    runePriceSource: corePrice.runePriceSource
                  };
                }
              }
              pendingParsed.push({ parsed, ts, priceInfo });
            } catch {
              batchFailed = true;
            }
          }
        }
        const pricedPeers = pendingParsed.filter((item) => item.priceInfo);
        const marginNs = BigInt(priceMaxAgeMs) * NS_PER_MS;
        const observations = pendingParsed.map(({ parsed, ts, priceInfo }) => {
          let resolvedPrice = priceInfo;
          if (!resolvedPrice && pricedPeers.length) {
            let best = null;
            let bestDist = null;
            for (const peer of pricedPeers) {
              const dist = peer.ts.blockTimeNs >= ts.blockTimeNs
                ? peer.ts.blockTimeNs - ts.blockTimeNs
                : ts.blockTimeNs - peer.ts.blockTimeNs;
              if (dist <= marginNs && (bestDist === null || dist < bestDist)) {
                best = peer.priceInfo;
                bestDist = dist;
              }
            }
            if (best) {
              resolvedPrice = {
                runePriceUsdE8: best.runePriceUsdE8,
                runePriceSource: 'thorchain-rpc:batch-nearest'
              };
            }
          }
          return attachBlockRunePrice({
            ...parsed,
            blockTime: ts.blockTime,
            blockTimeNs: ts.blockTimeNs,
            source: 'thorchain-rpc:block_results'
          }, resolvedPrice);
        });
        if (observations.length) {
          await savePoolAnalysisSwapBlocks(client, observations);
          repairedBlocks += observations.length;
        }
        if (batchFailed) break;
      }
    }

    // Re-verify strictly against pool_analysis_swap_blocks after repair.
    swapBounds = await loadSwapBlockBoundaries(client, fromNs, toNs);
    if (swapBounds.prevHeight === null || swapBounds.nextHeight === null || swapBounds.nextHeight <= swapBounds.prevHeight) {
      return {
        ok: false,
        fallbackReason: 'missing-boundaries',
        cutoff: wsCutoff,
        stats: { repairedBlocks, missingBlocks }
      };
    }
    contiguity = await checkRangeContiguity(client, swapBounds.prevHeight, swapBounds.nextHeight, fromNs, toNs);
    if (!contiguity.contiguous) {
      return {
        ok: false,
        fallbackReason: 'incomplete-blocks',
        cutoff: wsCutoff,
        stats: { repairedBlocks, missingBlocks: contiguity.missingCount }
      };
    }
  }

  // 5. Verify positive closing RUNE/USD price within priceMaxAgeMs of wsCutoff.
  const closingPriceE8 = await resolveClosingRunePriceE8(client, toNs, priceMaxAgeMs, options.coreSnapshot);
  const closingPriceUsd = formatE8Decimal(closingPriceE8);
  if (!closingPriceUsd) {
    return {
      ok: false,
      fallbackReason: 'missing-closing-price',
      cutoff: wsCutoff,
      stats: { repairedBlocks, missingBlocks }
    };
  }

  // 6. Single-query rollup across all pools in (prevHeight, nextHeight).
  const { rows: poolRows } = await client.query(
    `select
       p.asset,
       coalesce(sum(p.volume_rune_e8), 0)::text as volume_rune_e8,
       coalesce(sum(p.fees_rune_e8), 0)::text as fees_rune_e8,
       coalesce(sum(p.volume_usd_e2), 0)::text as volume_usd_e2,
       coalesce(sum((p.fees_rune_e8 / 100000000::numeric) * (b.rune_price_usd_e8 / 100000000::numeric)), 0)::text as fees_usd,
       coalesce(sum(p.fees_rune_e8 * b.rune_price_usd_e8), 0)::text as fees_usd_e16,
       bool_or(p.volume_rune_e8 > 0 and p.volume_usd_e2 is null) as has_unpriced_volume,
       bool_or(p.fees_rune_e8 > 0 and b.rune_price_usd_e8 is null) as has_unpriced_fees,
       coalesce(sum(p.swap_count), 0)::integer as swap_count
     from pool_analysis_swap_block_pools p
     join pool_analysis_swap_blocks b on b.height = p.height
     where p.height > $1::bigint and p.height < $2::bigint
     group by p.asset`,
    [swapBounds.prevHeight, swapBounds.nextHeight]
  );

  const byAsset = new Map();
  for (const row of poolRows) {
    if (row.has_unpriced_volume || row.has_unpriced_fees) {
      return {
        ok: false,
        fallbackReason: 'missing-block-prices',
        cutoff: wsCutoff,
        stats: { repairedBlocks, missingBlocks }
      };
    }
    byAsset.set(row.asset, row);
  }

  const coverageHeight = swapBounds.nextHeight - 1;
  const dayLabel = dayFromSeconds(dayMidnight);
  const startIso = isoFromSeconds(dayMidnight);
  const endIso = isoFromSeconds(wsCutoff);
  const heads = new Map();
  for (const asset of assets) {
    const cached = cachedByAsset.get(asset);
    if (cached) {
      heads.set(asset, cached.source === POOL_ANALYSIS_WS_SOURCE
        ? { ...cached, coverage_height: coverageHeight }
        : cached);
      continue;
    }
    const agg = byAsset.get(asset);
    heads.set(asset, {
      asset,
      day: dayLabel,
      interval_start: startIso,
      interval_end: endIso,
      volume_rune_e8: agg ? agg.volume_rune_e8 : '0',
      volume_usd_e2: agg ? agg.volume_usd_e2 : '0',
      fees_rune_e8: agg ? agg.fees_rune_e8 : '0',
      fees_usd: agg ? Number(agg.fees_usd) : 0,
      fees_usd_e16: agg ? agg.fees_usd_e16 : '0',
      rune_price_usd: closingPriceUsd,
      partial: true,
      source: POOL_ANALYSIS_WS_SOURCE,
      coverage_height: coverageHeight
    });
  }

  return {
    ok: true,
    cutoff: wsCutoff,
    source: POOL_ANALYSIS_WS_SOURCE,
    midnight: false,
    cached: false,
    coverageHeight,
    closingRunePriceUsd: closingPriceUsd,
    heads,
    stats: {
      repairedBlocks,
      missingBlocks,
      cachedAll: false,
      prevHeight: swapBounds.prevHeight,
      nextHeight: swapBounds.nextHeight,
      coverageHeight,
      windowBlocks: Math.max(0, swapBounds.nextHeight - swapBounds.prevHeight - 1)
    }
  };
}

/**
 * Read-only local Postgres rollup for an exact half-open `[from, to)` Unix-second
 * window. Used for:
 *  - Layer 1 exact tail slices `[from, midnight(from) + 86400)` (eliminates cross-oracle subtraction)
 *  - Local 24H missing boundary recovery `[midnight(boundary), boundary)` (0 Midgard calls)
 *  - Daily parity audits `[dayStart, dayStart + 86400)`
 */
export async function loadLocalPoolAnalysisWindowFromBlocks(client, {
  from,
  to,
  assets = null,
  priceMaxAgeMs = config.poolAnalysisSwapPriceMaxAgeMs ?? 300_000,
  requireClosingPrice = true
} = {}) {
  if (!Number.isSafeInteger(from) || !Number.isSafeInteger(to) || from <= 0 || to < from) {
    return { ok: false, reason: 'invalid-window' };
  }
  const normalizedAssets = Array.isArray(assets)
    ? [...new Set(assets.map((asset) => normalizeAsset(asset).asset).filter(Boolean))].sort()
    : null;
  if (to === from) {
    const byAsset = new Map((normalizedAssets || []).map((asset) => [asset, {
      ...buildZeroHead(asset, from, POOL_ANALYSIS_WS_SOURCE),
      fees_usd: 0,
      fees_usd_e16: '0'
    }]));
    return { ok: true, from, to, source: POOL_ANALYSIS_WS_SOURCE, closingRunePriceUsd: '0', coverageHeight: null, byAsset };
  }
  const fromNs = BigInt(from) * NS_PER_SECOND;
  const toNs = BigInt(to) * NS_PER_SECOND;
  const bounds = await loadSwapBlockBoundaries(client, fromNs, toNs);
  if (bounds.prevHeight === null || bounds.nextHeight === null || bounds.nextHeight <= bounds.prevHeight) {
    return { ok: false, reason: 'missing-boundaries' };
  }
  const contiguity = await checkRangeContiguity(client, bounds.prevHeight, bounds.nextHeight, fromNs, toNs);
  if (!contiguity.contiguous) {
    return { ok: false, reason: 'incomplete-blocks' };
  }
  const effectivePriceMaxAgeMs = Math.max(1, Number(priceMaxAgeMs) || 300_000);
  const closingPriceE8 = await resolveClosingRunePriceE8(client, toNs, effectivePriceMaxAgeMs, null);
  const closingPriceUsd = formatE8Decimal(closingPriceE8);
  if (requireClosingPrice && !closingPriceUsd) {
    return { ok: false, reason: 'missing-closing-price' };
  }

  const params = [bounds.prevHeight, bounds.nextHeight];
  const assetClause = normalizedAssets ? 'and p.asset = any($3::text[])' : '';
  if (normalizedAssets) params.push(normalizedAssets);
  const { rows } = await client.query(
    `select
       p.asset,
       coalesce(sum(p.volume_rune_e8), 0)::text as volume_rune_e8,
       coalesce(sum(p.fees_rune_e8), 0)::text as fees_rune_e8,
       coalesce(sum(p.volume_usd_e2), 0)::text as volume_usd_e2,
       coalesce(sum((p.fees_rune_e8 / 100000000::numeric) * (b.rune_price_usd_e8 / 100000000::numeric)), 0)::text as fees_usd,
       coalesce(sum(p.fees_rune_e8 * b.rune_price_usd_e8), 0)::text as fees_usd_e16,
       bool_or(p.volume_rune_e8 > 0 and p.volume_usd_e2 is null) as has_unpriced_volume,
       bool_or(p.fees_rune_e8 > 0 and b.rune_price_usd_e8 is null) as has_unpriced_fees,
       coalesce(sum(p.swap_count), 0)::integer as swap_count
     from pool_analysis_swap_block_pools p
     join pool_analysis_swap_blocks b on b.height = p.height
     where p.height > $1::bigint and p.height < $2::bigint
       ${assetClause}
     group by p.asset`,
    params
  );

  const rowMap = new Map();
  for (const row of rows) {
    if (row.has_unpriced_volume || row.has_unpriced_fees) {
      return { ok: false, reason: 'missing-block-prices' };
    }
    rowMap.set(row.asset, row);
  }
  const targetAssets = normalizedAssets || [...rowMap.keys()].sort();
  const dayLabel = dayFromSeconds(midnightSeconds(from));
  const startIso = isoFromSeconds(from);
  const endIso = isoFromSeconds(to);
  const byAsset = new Map();
  for (const asset of targetAssets) {
    const agg = rowMap.get(asset);
    byAsset.set(asset, {
      asset,
      day: dayLabel,
      interval_start: startIso,
      interval_end: endIso,
      volume_rune_e8: agg ? agg.volume_rune_e8 : '0',
      volume_usd_e2: agg ? agg.volume_usd_e2 : '0',
      fees_rune_e8: agg ? agg.fees_rune_e8 : '0',
      fees_usd: agg ? Number(agg.fees_usd) : 0,
      fees_usd_e16: agg ? agg.fees_usd_e16 : '0',
      rune_price_usd: closingPriceUsd,
      partial: true,
      source: POOL_ANALYSIS_WS_SOURCE
    });
  }
  return {
    ok: true,
    from,
    to,
    source: POOL_ANALYSIS_WS_SOURCE,
    closingRunePriceUsd: closingPriceUsd,
    prevHeight: bounds.prevHeight,
    nextHeight: bounds.nextHeight,
    coverageHeight: bounds.nextHeight - 1,
    byAsset
  };
}

function normalizeNsInput(value) {
  if (typeof value === 'bigint') return value > 0n ? value : null;
  if (typeof value === 'string' && INTEGER_RE.test(value.trim())) {
    const parsed = BigInt(value.trim());
    return parsed > 0n ? parsed : null;
  }
  return parseIsoTimestampNs(value);
}

/**
 * Read-only server-side live head delta `(coverageHeight, liveHeadHeight]` from
 * `pool_analysis_swap_blocks` + `pool_analysis_swap_block_pools`.
 * Verifies contiguous completeness across `[coverageHeight, liveHeadHeight]`
 * and records any assets with unpriced blocks so callers fail closed per asset.
 */
export async function loadLiveHeadDeltaFromBlocks(client, {
  coverageHeight,
  exactEndNs,
  assets = null,
  priceMaxAgeMs = config.poolAnalysisSwapPriceMaxAgeMs ?? 300_000
} = {}) {
  const anchorHeight = Number(coverageHeight);
  const cutoffNs = normalizeNsInput(exactEndNs);
  if (!Number.isSafeInteger(anchorHeight) || anchorHeight < 1 || cutoffNs === null) {
    return { ok: false, reason: 'invalid-anchor' };
  }
  const headRes = await client.query(
    `select height::text, block_time, block_time_ns::text
     from pool_analysis_swap_blocks
     order by height desc
     limit 1`
  );
  const headRow = headRes.rows?.[0];
  if (!headRow) return { ok: false, reason: 'no-head' };
  const liveHeadHeight = Number(headRow.height);
  const liveHeadTimeNs = positiveBigInt(headRow.block_time_ns) ?? parseIsoTimestampNs(headRow.block_time);
  const liveHeadTime = isoFromTimeOrNs(headRow.block_time, liveHeadTimeNs);
  if (!Number.isSafeInteger(liveHeadHeight) || liveHeadTimeNs === null || !liveHeadTime) {
    return { ok: false, reason: 'invalid-head' };
  }
  if (liveHeadHeight < anchorHeight) {
    return { ok: false, reason: 'head-behind-cutoff', liveHeadHeight, liveHeadTime, liveHeadTimeNs };
  }
  if (liveHeadHeight === anchorHeight) {
    return { ok: false, reason: 'no-head-advance', liveHeadHeight, liveHeadTime, liveHeadTimeNs };
  }
  if (liveHeadTimeNs < cutoffNs) {
    return { ok: false, reason: 'head-before-cutoff', liveHeadHeight, liveHeadTime, liveHeadTimeNs };
  }

  const expected = liveHeadHeight - anchorHeight + 1;
  const contiguityRes = await client.query(
    `select
       count(*)::integer as total_rows,
       count(*) filter (where complete)::integer as complete_rows,
       count(*) filter (
         where height = $1::bigint and block_time_ns >= $3::bigint
       )::integer as anchor_after_cutoff,
       count(*) filter (
         where height > $1::bigint and height <= $2::bigint
           and (block_time_ns < $3::bigint or block_time_ns > $4::bigint)
       )::integer as out_of_range_rows
     from pool_analysis_swap_blocks
     where height between $1::bigint and $2::bigint`,
    [anchorHeight, liveHeadHeight, cutoffNs.toString(), liveHeadTimeNs.toString()]
  );
  const check = contiguityRes.rows?.[0] || {};
  const contiguous = expected >= 2
    && Number(check.total_rows || 0) === expected
    && Number(check.complete_rows || 0) === expected
    && Number(check.anchor_after_cutoff || 0) === 0
    && Number(check.out_of_range_rows || 0) === 0;
  if (!contiguous) {
    return { ok: false, reason: 'incomplete-head-blocks', liveHeadHeight, liveHeadTime, liveHeadTimeNs };
  }

  const normalizedAssets = Array.isArray(assets)
    ? [...new Set(assets.map((asset) => normalizeAsset(asset).asset).filter(Boolean))].sort()
    : null;
  const params = [anchorHeight, liveHeadHeight];
  const assetClause = normalizedAssets ? 'and p.asset = any($3::text[])' : '';
  if (normalizedAssets) params.push(normalizedAssets);

  const { rows } = await client.query(
    `select
       p.asset,
       coalesce(sum(p.volume_rune_e8), 0)::text as volume_rune_e8,
       coalesce(sum(p.fees_rune_e8), 0)::text as fees_rune_e8,
       coalesce(sum(p.volume_usd_e2), 0)::text as volume_usd_e2,
       coalesce(sum((p.fees_rune_e8 / 100000000::numeric) * (b.rune_price_usd_e8 / 100000000::numeric)), 0)::text as fees_usd,
       coalesce(sum(p.fees_rune_e8 * b.rune_price_usd_e8), 0)::text as fees_usd_e16,
       bool_or(p.volume_rune_e8 > 0 and p.volume_usd_e2 is null) as has_unpriced_volume,
       bool_or(p.fees_rune_e8 > 0 and b.rune_price_usd_e8 is null) as has_unpriced_fees,
       coalesce(sum(p.swap_count), 0)::integer as swap_count
     from pool_analysis_swap_block_pools p
     join pool_analysis_swap_blocks b on b.height = p.height
     where p.height > $1::bigint and p.height <= $2::bigint
       ${assetClause}
     group by p.asset`,
    params
  );

  const byAsset = new Map();
  const unpricedAssets = new Set();
  for (const row of rows) {
    if (row.has_unpriced_volume || row.has_unpriced_fees) {
      unpricedAssets.add(row.asset);
      continue;
    }
    byAsset.set(row.asset, {
      asset: row.asset,
      volume_rune_e8: row.volume_rune_e8,
      fees_rune_e8: row.fees_rune_e8,
      volume_usd_e2: row.volume_usd_e2,
      fees_usd: Number(row.fees_usd),
      fees_usd_e16: row.fees_usd_e16,
      swap_count: Number(row.swap_count || 0)
    });
  }

  const effectivePriceMaxAgeMs = Math.max(1, Number(priceMaxAgeMs) || 300_000);
  const closingPriceE8 = await resolveClosingRunePriceE8(client, liveHeadTimeNs, effectivePriceMaxAgeMs, null);

  return {
    ok: true,
    coverageHeight: anchorHeight,
    liveHeadHeight,
    liveHeadTime,
    liveHeadTimeNs,
    closingRunePriceUsd: formatE8Decimal(closingPriceE8),
    byAsset,
    unpricedAssets
  };
}

/**
 * Read-only server-side expiring rolling-tail query for exact half-open
 * nanosecond interval `[fromNs, toNs)` across `pool_analysis_swap_blocks`
 * and `pool_analysis_swap_block_pools`.
 */
export async function loadExpiringTailFromBlocks(client, {
  fromNs,
  toNs,
  assets = null
} = {}) {
  const startNs = normalizeNsInput(fromNs);
  const endNs = normalizeNsInput(toNs);
  if (startNs === null || endNs === null || endNs < startNs) {
    return { ok: false, reason: 'invalid-tail-window' };
  }
  if (endNs === startNs) {
    return {
      ok: true,
      fromNs: startNs,
      toNs: endNs,
      prevHeight: null,
      nextHeight: null,
      byAsset: new Map(),
      unpricedAssets: new Set()
    };
  }
  const bounds = await loadSwapBlockBoundaries(client, startNs, endNs);
  if (bounds.prevHeight === null || bounds.nextHeight === null || bounds.nextHeight <= bounds.prevHeight) {
    return { ok: false, reason: 'missing-tail-boundaries' };
  }
  const contiguity = await checkRangeContiguity(client, bounds.prevHeight, bounds.nextHeight, startNs, endNs);
  if (!contiguity.contiguous) {
    return { ok: false, reason: 'incomplete-tail-blocks' };
  }

  const normalizedAssets = Array.isArray(assets)
    ? [...new Set(assets.map((asset) => normalizeAsset(asset).asset).filter(Boolean))].sort()
    : null;
  const params = [bounds.prevHeight, bounds.nextHeight];
  const assetClause = normalizedAssets ? 'and p.asset = any($3::text[])' : '';
  if (normalizedAssets) params.push(normalizedAssets);

  const { rows } = await client.query(
    `select
       p.asset,
       coalesce(sum(p.volume_rune_e8), 0)::text as volume_rune_e8,
       coalesce(sum(p.fees_rune_e8), 0)::text as fees_rune_e8,
       coalesce(sum(p.volume_usd_e2), 0)::text as volume_usd_e2,
       coalesce(sum((p.fees_rune_e8 / 100000000::numeric) * (b.rune_price_usd_e8 / 100000000::numeric)), 0)::text as fees_usd,
       coalesce(sum(p.fees_rune_e8 * b.rune_price_usd_e8), 0)::text as fees_usd_e16,
       bool_or(p.volume_rune_e8 > 0 and p.volume_usd_e2 is null) as has_unpriced_volume,
       bool_or(p.fees_rune_e8 > 0 and b.rune_price_usd_e8 is null) as has_unpriced_fees,
       coalesce(sum(p.swap_count), 0)::integer as swap_count
     from pool_analysis_swap_block_pools p
     join pool_analysis_swap_blocks b on b.height = p.height
     where p.height > $1::bigint and p.height < $2::bigint
       ${assetClause}
     group by p.asset`,
    params
  );

  const byAsset = new Map();
  const unpricedAssets = new Set();
  for (const row of rows) {
    if (row.has_unpriced_volume || row.has_unpriced_fees) {
      unpricedAssets.add(row.asset);
      continue;
    }
    byAsset.set(row.asset, {
      asset: row.asset,
      volume_rune_e8: row.volume_rune_e8,
      fees_rune_e8: row.fees_rune_e8,
      volume_usd_e2: row.volume_usd_e2,
      fees_usd: Number(row.fees_usd),
      fees_usd_e16: row.fees_usd_e16,
      swap_count: Number(row.swap_count || 0)
    });
  }

  return {
    ok: true,
    fromNs: startNs,
    toNs: endNs,
    prevHeight: bounds.prevHeight,
    nextHeight: bounds.nextHeight,
    byAsset,
    unpricedAssets
  };
}

/**
 * Read-only daily-series tail loader for a single unsealed partial WS row.
 * Folds swaps ONLY from that row's own `cutoffIso` up to `min(liveHead, dayEndIso)`,
 * never crossing UTC midnight into the next day and never touching sealed days.
 */
export async function loadDailyRowTailFromBlocks(client, {
  asset,
  cutoffIso,
  dayEndIso,
  priceMaxAgeMs = config.poolAnalysisSwapPriceMaxAgeMs ?? 300_000
} = {}) {
  const normalizedAsset = normalizeAsset(asset).asset;
  const fromNs = normalizeNsInput(cutoffIso);
  const dayEndNs = normalizeNsInput(dayEndIso);
  if (!normalizedAsset || fromNs === null || dayEndNs === null || fromNs >= dayEndNs) {
    return { ok: false, reason: 'invalid-daily-tail-bounds' };
  }
  const headRes = await client.query(
    `select height::text, block_time, block_time_ns::text
     from pool_analysis_swap_blocks
     order by height desc
     limit 1`
  );
  const headRow = headRes.rows?.[0];
  if (!headRow) return { ok: false, reason: 'no-head' };
  const liveHeadHeight = Number(headRow.height);
  const liveHeadTimeNs = positiveBigInt(headRow.block_time_ns) ?? parseIsoTimestampNs(headRow.block_time);
  const liveHeadTime = isoFromTimeOrNs(headRow.block_time, liveHeadTimeNs);
  if (!Number.isSafeInteger(liveHeadHeight) || liveHeadTimeNs === null || !liveHeadTime) {
    return { ok: false, reason: 'invalid-head' };
  }
  if (liveHeadTimeNs < fromNs) {
    return { ok: false, reason: 'no-tail-blocks' };
  }

  const effectivePriceMaxAgeMs = Math.max(1, Number(priceMaxAgeMs) || 300_000);

  // If the live head already crossed UTC midnight past this partial day's end,
  // fold ONLY the exact remaining same-day slice [fromNs, dayEndNs).
  if (liveHeadTimeNs >= dayEndNs) {
    const tail = await loadExpiringTailFromBlocks(client, {
      fromNs,
      toNs: dayEndNs,
      assets: [normalizedAsset]
    });
    if (!tail.ok) return { ok: false, reason: tail.reason };
    if (tail.unpricedAssets.has(normalizedAsset)) {
      return { ok: false, reason: 'missing-block-prices' };
    }
    const agg = tail.byAsset.get(normalizedAsset);
    const closingPriceE8 = await resolveClosingRunePriceE8(client, dayEndNs, effectivePriceMaxAgeMs, null);
    return {
      ok: true,
      throughHeight: tail.nextHeight - 1,
      throughTime: isoFromTimeOrNs(dayEndIso, dayEndNs),
      clampedToDayEnd: true,
      volume_rune_e8: agg ? agg.volume_rune_e8 : '0',
      fees_rune_e8: agg ? agg.fees_rune_e8 : '0',
      volume_usd_e2: agg ? agg.volume_usd_e2 : '0',
      fees_usd: agg ? agg.fees_usd : 0,
      fees_usd_e16: agg ? agg.fees_usd_e16 : '0',
      swap_count: agg ? agg.swap_count : 0,
      closingRunePriceUsd: formatE8Decimal(closingPriceE8)
    };
  }

  // Same-day live tail: all blocks in (prevHeight, liveHeadHeight] where
  // prevHeight is the last block strictly before `fromNs`.
  const prevRes = await client.query(
    `select height::text as prev_height
     from pool_analysis_swap_blocks
     where block_time_ns < $1::bigint
     order by block_time_ns desc, height desc
     limit 1`,
    [fromNs.toString()]
  );
  const prevHeight = prevRes.rows?.[0]?.prev_height == null ? null : Number(prevRes.rows[0].prev_height);
  if (prevHeight === null || liveHeadHeight <= prevHeight) {
    return { ok: false, reason: 'missing-tail-boundaries' };
  }
  const expected = liveHeadHeight - prevHeight + 1;
  const contiguityRes = await client.query(
    `select
       count(*)::integer as total_rows,
       count(*) filter (where complete)::integer as complete_rows,
       count(*) filter (
         where height = $1::bigint and block_time_ns >= $3::bigint
       )::integer as anchor_after_cutoff,
       count(*) filter (
         where height > $1::bigint and height <= $2::bigint
           and (block_time_ns < $3::bigint or block_time_ns > $4::bigint)
       )::integer as out_of_range_rows
     from pool_analysis_swap_blocks
     where height between $1::bigint and $2::bigint`,
    [prevHeight, liveHeadHeight, fromNs.toString(), liveHeadTimeNs.toString()]
  );
  const check = contiguityRes.rows?.[0] || {};
  const contiguous = expected >= 2
    && Number(check.total_rows || 0) === expected
    && Number(check.complete_rows || 0) === expected
    && Number(check.anchor_after_cutoff || 0) === 0
    && Number(check.out_of_range_rows || 0) === 0;
  if (!contiguous) {
    return { ok: false, reason: 'incomplete-tail-blocks' };
  }

  const { rows } = await client.query(
    `select
       coalesce(sum(p.volume_rune_e8), 0)::text as volume_rune_e8,
       coalesce(sum(p.fees_rune_e8), 0)::text as fees_rune_e8,
       coalesce(sum(p.volume_usd_e2), 0)::text as volume_usd_e2,
       coalesce(sum((p.fees_rune_e8 / 100000000::numeric) * (b.rune_price_usd_e8 / 100000000::numeric)), 0)::text as fees_usd,
       coalesce(sum(p.fees_rune_e8 * b.rune_price_usd_e8), 0)::text as fees_usd_e16,
       bool_or(p.volume_rune_e8 > 0 and p.volume_usd_e2 is null) as has_unpriced_volume,
       bool_or(p.fees_rune_e8 > 0 and b.rune_price_usd_e8 is null) as has_unpriced_fees,
       coalesce(sum(p.swap_count), 0)::integer as swap_count
     from pool_analysis_swap_block_pools p
     join pool_analysis_swap_blocks b on b.height = p.height
     where p.height > $1::bigint and p.height <= $2::bigint
       and p.asset = $3`,
    [prevHeight, liveHeadHeight, normalizedAsset]
  );
  const agg = rows?.[0];
  if (agg?.has_unpriced_volume || agg?.has_unpriced_fees) {
    return { ok: false, reason: 'missing-block-prices' };
  }
  const closingPriceE8 = await resolveClosingRunePriceE8(client, liveHeadTimeNs, effectivePriceMaxAgeMs, null);
  return {
    ok: true,
    throughHeight: liveHeadHeight,
    throughTime: liveHeadTime,
    clampedToDayEnd: false,
    volume_rune_e8: agg ? agg.volume_rune_e8 : '0',
    fees_rune_e8: agg ? agg.fees_rune_e8 : '0',
    volume_usd_e2: agg ? agg.volume_usd_e2 : '0',
    fees_usd: agg ? Number(agg.fees_usd) : 0,
    fees_usd_e16: agg ? agg.fees_usd_e16 : '0',
    swap_count: agg ? Number(agg.swap_count || 0) : 0,
    closingRunePriceUsd: formatE8Decimal(closingPriceE8)
  };
}

/**
 * Automated zero-upstream-call daily parity audit comparing complete local WS
 * block rollups against Midgard's sealed `yesterday` rows.
 */
export async function auditPoolAnalysisDayParity(client, day, midgardRows = []) {
  const normalizedDay = String(day || '').slice(0, 10);
  const from = Math.floor(Date.parse(`${normalizedDay}T00:00:00Z`) / 1000);
  if (!Number.isSafeInteger(from) || from <= 0 || !Array.isArray(midgardRows) || !midgardRows.length) {
    return { day: normalizedDay, covered: false, reason: 'no-rows', compared_pools: 0 };
  }
  const validMidgard = midgardRows
    .map((row) => ({
      asset: normalizeAsset(row?.asset).asset,
      volume_rune_e8: nonNegativeBigInt(row?.volume_rune_e8),
      fees_rune_e8: nonNegativeBigInt(row?.fees_rune_e8),
      volume_usd_e2: nonNegativeBigInt(row?.volume_usd_e2)
    }))
    .filter((row) => row.asset && row.volume_rune_e8 !== null && row.fees_rune_e8 !== null && row.volume_usd_e2 !== null);
  if (!validMidgard.length) {
    return { day: normalizedDay, covered: false, reason: 'no-valid-rows', compared_pools: 0 };
  }
  const local = await loadLocalPoolAnalysisWindowFromBlocks(client, {
    from,
    to: from + DAY_SECONDS,
    assets: validMidgard.map((row) => row.asset),
    requireClosingPrice: false
  });
  if (!local.ok) {
    return { day: normalizedDay, covered: false, reason: local.reason, compared_pools: 0 };
  }
  let exactRunePools = 0;
  let maxAbsVolRuneDelta = 0n;
  let maxAbsFeesRuneDelta = 0n;
  let totalWsUsdE2 = 0n;
  let totalMidgardUsdE2 = 0n;
  const runeMismatches = [];

  for (const mid of validMidgard) {
    const ws = local.byAsset.get(mid.asset);
    const wsVol = BigInt(ws?.volume_rune_e8 ?? '0');
    const wsFees = BigInt(ws?.fees_rune_e8 ?? '0');
    const wsUsd = BigInt(ws?.volume_usd_e2 ?? '0');
    const deltaVol = wsVol - mid.volume_rune_e8;
    const deltaFees = wsFees - mid.fees_rune_e8;
    const absVol = deltaVol < 0n ? -deltaVol : deltaVol;
    const absFees = deltaFees < 0n ? -deltaFees : deltaFees;
    if (absVol > maxAbsVolRuneDelta) maxAbsVolRuneDelta = absVol;
    if (absFees > maxAbsFeesRuneDelta) maxAbsFeesRuneDelta = absFees;
    totalWsUsdE2 += wsUsd;
    totalMidgardUsdE2 += mid.volume_usd_e2;
    if (deltaVol === 0n && deltaFees === 0n) {
      exactRunePools += 1;
    } else if (runeMismatches.length < 10) {
      runeMismatches.push({
        asset: mid.asset,
        delta_volume_rune_e8: deltaVol.toString(),
        delta_fees_rune_e8: deltaFees.toString()
      });
    }
  }
  const usdDeltaBps = totalMidgardUsdE2 > 0n
    ? Math.round((Number(totalWsUsdE2 - totalMidgardUsdE2) / Number(totalMidgardUsdE2)) * 10_000 * 10) / 10
    : null;

  return {
    day: normalizedDay,
    covered: true,
    compared_pools: validMidgard.length,
    exact_rune_pools: exactRunePools,
    rune_mismatch_count: validMidgard.length - exactRunePools,
    rune_mismatches: runeMismatches,
    max_abs_volume_rune_e8_delta: maxAbsVolRuneDelta.toString(),
    max_abs_fees_rune_e8_delta: maxAbsFeesRuneDelta.toString(),
    total_ws_volume_usd_e2: totalWsUsdE2.toString(),
    total_midgard_volume_usd_e2: totalMidgardUsdE2.toString(),
    usd_delta_bps: usdDeltaBps
  };
}

/**
 * Prune `pool_analysis_swap_blocks` older than
 * `min(now - retentionDays, oldest_unsealed_swap_day - 2d)` (cascading to
 * `pool_analysis_swap_block_pools`). Unsealed rows predating the swap-block
 * ledger itself are ignored so ancient historical gaps never stall retention.
 */
export async function prunePoolAnalysisSwapBlocks(client, options = {}) {
  const nowDate = resolvedNow(options.now);
  const nowMs = nowDate.getTime();
  const retentionDays = Math.max(1, Math.trunc(Number(
    options.retentionDays ?? config.poolAnalysisSwapBlockRetentionDays ?? 45
  )) || 45);
  let cutoffMs = nowMs - retentionDays * DAY_SECONDS * 1000;

  let oldestUnsealedMs = null;
  if (options.oldestUnsealedSwapDay !== undefined) {
    if (options.oldestUnsealedSwapDay) {
      const parsed = Date.parse(`${String(options.oldestUnsealedSwapDay).slice(0, 10)}T00:00:00Z`);
      if (Number.isFinite(parsed)) oldestUnsealedMs = parsed;
    }
  } else {
    const tables = await detectOptionalTables(client);
    if (tables.hasDaily) {
      const { rows } = await client.query(
        `with earliest as (
           select (min(block_time) at time zone 'UTC')::date as min_day
           from pool_analysis_swap_blocks
         )
         select min(d.day)::text as oldest_unsealed
         from pool_analysis_daily d, earliest
         where earliest.min_day is not null
           and d.day >= earliest.min_day
           and d.day < ($1::timestamptz at time zone 'UTC')::date
           and d.completed_at is null`,
        [nowDate.toISOString()]
      );
      const dayText = rows[0]?.oldest_unsealed;
      if (dayText) {
        const parsed = Date.parse(`${String(dayText).slice(0, 10)}T00:00:00Z`);
        if (Number.isFinite(parsed)) oldestUnsealedMs = parsed;
      }
    }
  }
  if (oldestUnsealedMs !== null) {
    cutoffMs = Math.min(cutoffMs, oldestUnsealedMs - 2 * DAY_SECONDS * 1000);
  }
  if (cutoffMs <= 0) {
    return { prunedBlocks: 0, cutoff: new Date(0).toISOString() };
  }
  const cutoffNs = BigInt(Math.floor(cutoffMs)) * NS_PER_MS;
  const result = await client.query(
    `delete from pool_analysis_swap_blocks
     where block_time_ns < $1::bigint`,
    [cutoffNs.toString()]
  );
  return {
    prunedBlocks: result.rowCount || 0,
    cutoff: new Date(cutoffMs).toISOString()
  };
}
