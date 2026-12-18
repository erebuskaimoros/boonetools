import { createHash } from 'node:crypto';
import { fetchThorchainRpc } from './rpc.js';
import { safePgNotify } from './live-events.js';

export const CHAIN_HEAD_NOTIFY_CHANNEL = 'boonetools_chain_head';
export const CHAIN_HEADER_RETENTION_MS = 48 * 60 * 60 * 1000;
export const CHAIN_HEADER_BOOTSTRAP_BLOCKS = 15_000;
export const CHAIN_HEADER_REPAIR_MAX_BLOCKS = 30_000;
export const CHAIN_HEADER_API_MAX_POINTS = 20_000;

const RPC_BLOCKCHAIN_PAGE_SIZE = 20;
const RPC_REPAIR_CONCURRENCY = 4;
const RPC_REPAIR_BATCH_DELAY_MS = 25;
const UPSERT_CHUNK_SIZE = 500;
const RECENT_STREAMING_COMPLETION_MAX_ENTRIES = 50;
const STREAMING_COMPLETION_PLAINTEXT_KEYS = new Set([
  'id',
  'tx_id',
  'tx_hash',
  'txid',
  'interval',
  'quantity',
  'count',
  'streaming_swap_count',
  'last_height',
  'deposit',
  'in',
  'out',
  'failed_swaps',
  'failed_swap_reasons',
  'reason',
  'block_height'
]);

function tryCanonicalBase64Decode(value) {
  const text = String(value ?? '');
  if (!text || text.length % 4 !== 0) return null;
  if (!/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(text)) {
    return null;
  }
  try {
    const decoded = Buffer.from(text, 'base64').toString('utf8');
    if (decoded && /^[\x20-\x7e\r\n\t]+$/.test(decoded) && Buffer.from(decoded, 'utf8').toString('base64') === text) {
      return decoded;
    }
  } catch {
    return null;
  }
  return null;
}

function decodeStreamingEventAttributes(event) {
  const raw = Array.isArray(event?.attributes) ? event.attributes : [];
  let legacyBase64 = false;
  const hasPlaintext = raw.some((item) => STREAMING_COMPLETION_PLAINTEXT_KEYS.has(String(item?.key ?? '')));
  if (!hasPlaintext) {
    legacyBase64 = raw.some((item) => {
      const decodedKey = tryCanonicalBase64Decode(item?.key);
      return Boolean(decodedKey && STREAMING_COMPLETION_PLAINTEXT_KEYS.has(decodedKey));
    });
  }
  /** @type {Record<string, string>} */
  const attrs = {};
  for (const item of raw) {
    const rawKey = String(item?.key ?? '');
    const rawVal = String(item?.value ?? '');
    const key = legacyBase64 ? (tryCanonicalBase64Decode(rawKey) ?? rawKey) : rawKey;
    const value = legacyBase64 ? (tryCanonicalBase64Decode(rawVal) ?? rawVal) : rawVal;
    attrs[key] = value;
  }
  return attrs;
}

function parseStreamingEventCoin(value) {
  const match = /^(\d+)\s+(\S+)$/.exec(String(value ?? '').trim());
  if (!match) return null;
  return {
    amount: BigInt(match[1]).toString(),
    asset: match[2].trim()
  };
}

function parseStreamingFailedSwaps(value) {
  const text = String(value ?? '').trim();
  if (!text) return [];
  const list = [];
  for (const token of text.split(/[\s,]+/)) {
    if (!token || !/^\d+$/.test(token)) continue;
    const parsed = Number(token);
    if (Number.isSafeInteger(parsed) && parsed >= 0) {
      list.push(parsed);
    }
  }
  return list;
}

function parseStreamingFailedSwapReasons(value) {
  const text = String(value ?? '').trim();
  if (!text) return [];
  return text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
}

function extractSuccessfulBlockTxHashes(data = {}) {
  const rawTxs = data?.block?.data?.txs || data?.result?.block?.data?.txs || null;
  if (!Array.isArray(rawTxs) || rawTxs.length === 0) return new Set();
  const finalize = data?.result_finalize_block || data?.result_end_block || {};
  const txResults = Array.isArray(finalize.tx_results)
    ? finalize.tx_results
    : Array.isArray(finalize.txs_results)
      ? finalize.txs_results
      : null;
  const hasMatchingResults = Array.isArray(txResults) && txResults.length === rawTxs.length;
  const hashes = new Set();
  for (let index = 0; index < rawTxs.length; index += 1) {
    if (hasMatchingResults && Number(txResults[index]?.code ?? 0) !== 0) continue;
    const encoded = rawTxs[index];
    if (typeof encoded !== 'string' || !encoded) continue;
    try {
      const bytes = Buffer.from(encoded, 'base64');
      if (bytes.length === 0) continue;
      hashes.add(createHash('sha256').update(bytes).digest('hex').toUpperCase());
    } catch {
      // Ignore malformed tx bytes.
    }
  }
  return hashes;
}

/**
 * Extract completed multi-block market streaming swaps from a finalized
 * CometBFT `NewBlock` payload (`result_finalize_block.events`). Excludes limit
 * swaps (matched via `limit_swap_close`), non-streaming `quantity <= 1` swaps,
 * and swaps that both entered and completed in this single block so the Status
 * In-flight panel only tracks swaps lasting more than one block.
 */
export function parseCompletedStreamingSwapsFromNewBlock(data = {}, height = 0) {
  const blockHeight = Math.max(0, finiteInteger(height || data?.block?.header?.height));
  if (blockHeight <= 0) return [];
  const finalize = data?.result_finalize_block || data?.result_end_block || {};
  const finalizeEvents = Array.isArray(finalize.events) ? finalize.events : [];
  const txResults = Array.isArray(finalize.tx_results)
    ? finalize.tx_results
    : Array.isArray(finalize.txs_results)
      ? finalize.txs_results
      : [];

  const enteredInBlockTxIds = extractSuccessfulBlockTxHashes(data);
  const limitCloseTxIds = new Set();
  const firstSubSwapInBlockTxIds = new Set();
  /** @type {Map<string, number>} */
  const minSubSwapCountByTxId = new Map();
  let scanScheduleDepth = 0;
  for (const event of finalizeEvents) {
    const type = String(event?.type || '').toLowerCase();
    if (type === 'schedule_start') {
      scanScheduleDepth += 1;
      continue;
    }
    if (type === 'schedule_end') {
      scanScheduleDepth = Math.max(0, scanScheduleDepth - 1);
      continue;
    }
    if (type === 'limit_swap_close') {
      const attrs = decodeStreamingEventAttributes(event);
      const txId = String(attrs.txid || attrs.tx_id || '').trim().toUpperCase();
      if (txId) limitCloseTxIds.add(txId);
      continue;
    }
    if (scanScheduleDepth > 0 || type !== 'swap') continue;
    const attrs = decodeStreamingEventAttributes(event);
    const txId = String(attrs.id || attrs.tx_id || '').trim().toUpperCase();
    const subSwapCount = finiteInteger(attrs.streaming_swap_count);
    if (!txId || subSwapCount <= 0) continue;
    if (subSwapCount === 1) {
      firstSubSwapInBlockTxIds.add(txId);
    }
    const prevMin = minSubSwapCountByTxId.get(txId);
    if (prevMin === undefined || subSwapCount < prevMin) {
      minSubSwapCountByTxId.set(txId, subSwapCount);
    }
  }
  for (const txResult of txResults) {
    if (Number(txResult?.code ?? 0) !== 0) continue;
    for (const event of Array.isArray(txResult?.events) ? txResult.events : []) {
      if (String(event?.type || '').toLowerCase() !== 'limit_swap_close') continue;
      const attrs = decodeStreamingEventAttributes(event);
      const txId = String(attrs.txid || attrs.tx_id || '').trim().toUpperCase();
      if (txId) limitCloseTxIds.add(txId);
    }
  }

  /** @type {Map<string, Record<string, any>>} */
  const byTxId = new Map();
  let scheduleDepth = 0;
  for (const event of finalizeEvents) {
    const type = String(event?.type || '').toLowerCase();
    if (type === 'schedule_start') {
      scheduleDepth += 1;
      continue;
    }
    if (type === 'schedule_end') {
      scheduleDepth = Math.max(0, scheduleDepth - 1);
      continue;
    }
    if (scheduleDepth > 0 || type !== 'streaming_swap') continue;

    const attrs = decodeStreamingEventAttributes(event);
    const txId = String(attrs.tx_id || attrs.tx_hash || '').trim().toUpperCase();
    if (!txId || limitCloseTxIds.has(txId) || enteredInBlockTxIds.has(txId)) continue;

    const quantity = Math.max(0, finiteInteger(attrs.quantity));
    if (quantity <= 1) continue;

    const count = Math.max(0, finiteInteger(attrs.count));
    const resolvedCount = count > 0 ? count : quantity;
    const interval = Math.max(0, finiteInteger(attrs.interval));
    const lastHeight = Math.max(0, finiteInteger(attrs.last_height)) || blockHeight;
    const depositCoin = parseStreamingEventCoin(attrs.deposit);
    const inCoin = parseStreamingEventCoin(attrs.in);
    const outCoin = parseStreamingEventCoin(attrs.out);
    const sourceAsset = depositCoin?.asset || inCoin?.asset || '';
    const targetAsset = outCoin?.asset || '';
    if (!sourceAsset) continue;

    const failedSwaps = parseStreamingFailedSwaps(attrs.failed_swaps);
    const startedInBlock = firstSubSwapInBlockTxIds.has(txId);
    const minSubSwapCount = minSubSwapCountByTxId.get(txId) || 0;
    const multiBlock = !startedInBlock && (
      (minSubSwapCount >= 2 && !failedSwaps.includes(0))
      || (interval > 0 && resolvedCount > 1)
      || failedSwaps.length >= 2
      || failedSwaps.some((idx) => idx > 0)
    );

    byTxId.set(txId, {
      tx_id: txId,
      interval,
      quantity,
      count: resolvedCount,
      last_height: lastHeight,
      source_asset: sourceAsset,
      target_asset: targetAsset,
      deposit: depositCoin?.amount || inCoin?.amount || '0',
      in: inCoin?.amount || '0',
      out: outCoin?.amount || '0',
      failed_swaps: failedSwaps,
      failed_swap_reasons: parseStreamingFailedSwapReasons(attrs.failed_swap_reasons),
      completed_height: blockHeight,
      ...(startedInBlock ? { started_in_block: true } : {}),
      ...(multiBlock ? { multi_block: true } : {})
    });
  }

  return [...byTxId.values()];
}

export function mergeRecentStreamingCompletions(
  existing = [],
  blockCompletions = [],
  currentHeight = 0,
  options = {}
) {
  const height = Math.max(0, finiteInteger(currentHeight));
  if (height <= 0) return [];
  const retainBlocks = Math.max(1, finiteInteger(options.retainBlocks) || 2);
  const minHeight = Math.max(1, height - retainBlocks + 1);
  const maxEntries = Math.max(1, finiteInteger(options.maxEntries) || RECENT_STREAMING_COMPLETION_MAX_ENTRIES);

  /** @type {Map<string, Record<string, any>>} */
  const merged = new Map();
  for (const list of [existing, blockCompletions]) {
    for (const item of Array.isArray(list) ? list : []) {
      const txId = String(item?.tx_id || '').trim().toUpperCase();
      const completedHeight = Math.max(0, finiteInteger(item?.completed_height));
      if (!txId || completedHeight < minHeight || completedHeight > height) continue;
      merged.set(txId, {
        ...item,
        tx_id: txId,
        completed_height: completedHeight
      });
    }
  }

  return [...merged.values()]
    .sort((a, b) => b.completed_height - a.completed_height || a.tx_id.localeCompare(b.tx_id))
    .slice(0, maxEntries);
}

export async function loadRecentStreamingCompletions(client, options = {}) {
  if (!client || typeof client.query !== 'function') {
    return { lastSeenHeight: 0, completions: [] };
  }
  const streamKey = String(options.streamKey || 'thorchain-mainnet');
  const result = await client.query(
    `select last_seen_height,
            stats_json->'recent_streaming_completions' as recent_streaming_completions
     from chain_stream_state
     where stream_key = $1`,
    [streamKey]
  );
  const row = result?.rows?.[0];
  return {
    lastSeenHeight: Math.max(0, finiteInteger(row?.last_seen_height)),
    completions: Array.isArray(row?.recent_streaming_completions)
      ? row.recent_streaming_completions
      : []
  };
}

function finiteInteger(value) {
  const numeric = Number(value);
  return Number.isFinite(numeric) ? Math.trunc(numeric) : 0;
}

function isoTimestamp(value) {
  const timestamp = Date.parse(String(value || ''));
  return Number.isFinite(timestamp) ? new Date(timestamp).toISOString() : null;
}

function baseUnitString(value) {
  const normalized = String(value ?? '').trim();
  return /^\d+$/.test(normalized) ? BigInt(normalized).toString() : null;
}

function normalizeSystemIncomePolDeployments(value) {
  if (!Array.isArray(value)) return null;
  return value.map((row) => {
    const asset = String(row?.asset ?? row?.pool ?? '').trim();
    const runeE8 = baseUnitString(row?.runeE8 ?? row?.rune_e8 ?? row?.rune_amount);
    if (!asset || runeE8 === null) return null;
    return {
      asset,
      runeE8,
      unitsE8: baseUnitString(row?.unitsE8 ?? row?.units_e8 ?? row?.liquidity_provider_units),
      runeAddress: String(row?.runeAddress ?? row?.rune_address ?? '')
    };
  }).filter(Boolean);
}

function normalizeSystemIncomePolPoolFees(value) {
  if (!Array.isArray(value)) return null;
  return value.map((row) => {
    const asset = String(row?.asset ?? row?.pool ?? '').trim();
    const feeE8 = baseUnitString(row?.feeE8 ?? row?.fee_e8 ?? row?.liquidity_fee_in_rune);
    return asset && feeE8 !== null ? { asset, feeE8 } : null;
  }).filter(Boolean);
}

function uniqueHeaders(headers) {
  const byHeight = new Map();
  for (const input of Array.isArray(headers) ? headers : []) {
    const header = normalizeChainHeader(input);
    if (header) byHeight.set(header.height, header);
  }
  return [...byHeight.values()].sort((left, right) => left.height - right.height);
}

export function normalizeChainHeader(input = {}) {
  const height = finiteInteger(input.height ?? input.blockHeight);
  const blockTime = isoTimestamp(input.blockTime ?? input.block_time ?? input.time);
  if (height <= 0 || !blockTime) return null;

  const incomeBurnE8 = baseUnitString(
    input.incomeBurnE8 ?? input.income_burn_e8 ?? input.system_income_burn_e8
  );
  const systemIncomePolRewardE8 = baseUnitString(
    input.systemIncomePolRewardE8
      ?? input.pol_reserve_reward_e8
      ?? input.system_income_pol_reward_e8
  );
  const systemIncomeTotalE8 = baseUnitString(
    input.systemIncomeTotalE8
      ?? input.system_income_total_e8
      ?? input.system_income_e8
  );
  const systemIncomePolDeployments = normalizeSystemIncomePolDeployments(
    input.systemIncomePolDeployments
      ?? input.pol_reserve_deployments
      ?? input.system_income_pol_deployments
  );
  const systemIncomePolPoolFees = normalizeSystemIncomePolPoolFees(
    input.systemIncomePolPoolFees
      ?? input.pol_reserve_pool_fees
      ?? input.system_income_pol_pool_fees
  );
  const hasPolObserved = Object.prototype.hasOwnProperty.call(input, 'systemIncomePolObserved')
    || Object.prototype.hasOwnProperty.call(input, 'system_income_pol_observed');
  return {
    height,
    blockHash: String(input.blockHash ?? input.block_hash ?? input.hash ?? '').toUpperCase(),
    blockTime,
    hasSwapEvents: Boolean(input.hasSwapEvents ?? input.has_swap_events),
    source: String(input.source || 'liquify-ws'),
    ...(incomeBurnE8 === null ? {} : { incomeBurnE8 }),
    ...(systemIncomeTotalE8 === null ? {} : { systemIncomeTotalE8 }),
    ...(hasPolObserved ? {
      systemIncomePolObserved: Boolean(
        input.systemIncomePolObserved ?? input.system_income_pol_observed
      )
    } : {}),
    ...(systemIncomePolRewardE8 === null ? {} : { systemIncomePolRewardE8 }),
    ...(systemIncomePolDeployments === null ? {} : { systemIncomePolDeployments }),
    ...(systemIncomePolPoolFees === null ? {} : { systemIncomePolPoolFees })
  };
}

export function parseChainHeaderFromNewBlock(data = {}) {
  const finalize = data?.result_finalize_block || data?.result_end_block || {};
  const events = [
    ...(Array.isArray(finalize.events) ? finalize.events : []),
    ...(Array.isArray(finalize.tx_results) ? finalize.tx_results : [])
      .flatMap((result) => Array.isArray(result?.events) ? result.events : [])
  ];
  return normalizeChainHeader({
    height: data?.block?.header?.height,
    blockHash: data?.block_id?.hash,
    blockTime: data?.block?.header?.time,
    hasSwapEvents: events.some((event) => (
      event?.type === 'swap' || event?.type === 'streaming_swap'
    )),
    source: 'liquify-ws'
  });
}

export function parseChainHeaderRange(payload = {}, source = 'thorchain-rpc-repair') {
  return uniqueHeaders(
    (Array.isArray(payload?.result?.block_metas) ? payload.result.block_metas : [])
      .map((row) => ({
        height: row?.header?.height,
        blockHash: row?.block_id?.hash,
        blockTime: row?.header?.time,
        source
      }))
  );
}

function buildHeaderUpsert(headers) {
  const values = [];
  const tuples = headers.map((header) => {
    const offset = values.length;
    values.push(
      header.height,
      header.blockHash,
      header.blockTime,
      header.hasSwapEvents,
      header.source,
      header.incomeBurnE8 ?? null,
      header.systemIncomeTotalE8 ?? null,
      header.systemIncomePolObserved === true,
      header.systemIncomePolRewardE8 ?? null,
      header.systemIncomePolDeployments == null
        ? null
        : JSON.stringify(header.systemIncomePolDeployments),
      header.systemIncomePolPoolFees == null
        ? null
        : JSON.stringify(header.systemIncomePolPoolFees)
    );
    return `($${offset + 1}, $${offset + 2}, $${offset + 3}, $${offset + 4}, $${offset + 5}, $${offset + 6}, $${offset + 7}, $${offset + 8}, $${offset + 9}, $${offset + 10}::jsonb, $${offset + 11}::jsonb, now(), now())`;
  });

  return {
    text: `insert into chain_block_headers
      (height, block_hash, block_time, has_swap_events, source,
       system_income_burn_e8, system_income_total_e8,
       system_income_pol_observed, system_income_pol_reward_e8,
       system_income_pol_deployments, system_income_pol_pool_fees,
       received_at, updated_at)
     values ${tuples.join(', ')}
     on conflict (height) do update set
       block_hash = case
         when excluded.block_hash <> '' then excluded.block_hash
         else chain_block_headers.block_hash
       end,
       block_time = excluded.block_time,
       has_swap_events = chain_block_headers.has_swap_events or excluded.has_swap_events,
       system_income_burn_e8 = coalesce(
         excluded.system_income_burn_e8,
         chain_block_headers.system_income_burn_e8
       ),
       system_income_total_e8 = coalesce(
         excluded.system_income_total_e8,
         chain_block_headers.system_income_total_e8
       ),
       system_income_pol_observed = chain_block_headers.system_income_pol_observed
         or excluded.system_income_pol_observed,
       system_income_pol_reward_e8 = case
         when excluded.system_income_pol_observed then excluded.system_income_pol_reward_e8
         else chain_block_headers.system_income_pol_reward_e8
       end,
       system_income_pol_deployments = case
         when excluded.system_income_pol_observed then excluded.system_income_pol_deployments
         else chain_block_headers.system_income_pol_deployments
       end,
       system_income_pol_pool_fees = case
         when excluded.system_income_pol_observed then excluded.system_income_pol_pool_fees
         else chain_block_headers.system_income_pol_pool_fees
       end,
       source = case
         when excluded.source = 'liquify-ws' then excluded.source
         else chain_block_headers.source
       end,
       updated_at = now()`,
    values
  };
}

async function recomputeIntervals(client, minHeight, maxHeight) {
  await client.query(
    `update chain_block_headers current
     set interval_ms = case
       when extract(epoch from (current.block_time - previous.block_time)) >= 0
        and extract(epoch from (current.block_time - previous.block_time)) * 1000 <= 2147483647
         then round(extract(epoch from (current.block_time - previous.block_time)) * 1000)::integer
       else null
     end,
     updated_at = now()
     from chain_block_headers previous
     where previous.height = current.height - 1
       and current.height between $1 and $2`,
    [Math.max(1, minHeight), maxHeight + 1]
  );
}

export async function upsertChainHeaders(client, inputs = []) {
  const headers = uniqueHeaders(inputs);
  if (!headers.length) return [];

  for (let index = 0; index < headers.length; index += UPSERT_CHUNK_SIZE) {
    const statement = buildHeaderUpsert(headers.slice(index, index + UPSERT_CHUNK_SIZE));
    await client.query(statement.text, statement.values);
  }

  await recomputeIntervals(client, headers[0].height, headers.at(-1).height);
  const stored = await client.query(
    `select height, block_hash, block_time, interval_ms, has_swap_events, source,
            system_income_burn_e8, system_income_total_e8, system_income_pol_observed,
            system_income_pol_reward_e8, system_income_pol_deployments,
            system_income_pol_pool_fees
     from chain_block_headers
     where height = any($1::bigint[])
     order by height asc`,
    [headers.map((header) => header.height)]
  );
  return stored.rows.map(normalizeStoredHeader).filter(Boolean);
}

export async function upsertChainHeader(client, input) {
  return (await upsertChainHeaders(client, [input]))[0] || null;
}

function normalizeStoredHeader(row = {}) {
  const normalized = normalizeChainHeader(row);
  if (!normalized) return null;
  const rawInterval = row.intervalMs ?? row.interval_ms;
  // A head polled without its predecessor has no measured interval. Keep that
  // unknown through persistence/notifications instead of Number(null) => 0.
  const intervalMs = rawInterval == null ? NaN : Number(rawInterval);
  return {
    ...normalized,
    intervalMs: Number.isFinite(intervalMs) && intervalMs >= 0 ? Math.trunc(intervalMs) : null
  };
}

export async function saveChainStreamState(client, input = {}) {
  await client.query(
    `insert into chain_stream_state
      (stream_key, last_seen_height, last_seen_block_time, last_repair_height,
       last_repair_at, stats_json, updated_at)
     values ($1, $2, $3, $4, $5, $6::jsonb, now())
     on conflict (stream_key) do update set
       last_seen_height = greatest(chain_stream_state.last_seen_height, excluded.last_seen_height),
       last_seen_block_time = case
         when excluded.last_seen_height >= chain_stream_state.last_seen_height
           then coalesce(excluded.last_seen_block_time, chain_stream_state.last_seen_block_time)
         else chain_stream_state.last_seen_block_time
       end,
       last_repair_height = greatest(chain_stream_state.last_repair_height, excluded.last_repair_height),
       last_repair_at = coalesce(excluded.last_repair_at, chain_stream_state.last_repair_at),
       stats_json = chain_stream_state.stats_json || excluded.stats_json,
       updated_at = now()`,
    [
      String(input.streamKey || 'thorchain-mainnet'),
      Math.max(0, finiteInteger(input.lastSeenHeight)),
      isoTimestamp(input.lastSeenBlockTime),
      Math.max(0, finiteInteger(input.lastRepairHeight)),
      isoTimestamp(input.lastRepairAt),
      JSON.stringify(input.stats || {})
    ]
  );
}

export function serializeChainHead(header = {}, options = {}) {
  const normalized = normalizeStoredHeader(header);
  if (!normalized) return null;
  const includePolReservePoolFees = options?.includePolReservePoolFees === true;
  return {
    height: normalized.height,
    time: normalized.blockTime,
    time_ms: Date.parse(normalized.blockTime),
    interval_ms: normalized.intervalMs,
    block_hash: normalized.blockHash,
    has_swap_events: normalized.hasSwapEvents,
    income_burn_e8: normalized.incomeBurnE8 ?? null,
    system_income_e8: normalized.systemIncomeTotalE8 ?? null,
    pol_reserve_reward_e8: normalized.systemIncomePolRewardE8 ?? null,
    pol_reserve_deployments: (normalized.systemIncomePolDeployments || []).map((row) => ({
      asset: row.asset,
      rune_e8: row.runeE8,
      units_e8: row.unitsE8,
      rune_address: row.runeAddress
    })),
    ...(includePolReservePoolFees ? {
      pol_reserve_pool_fees: (normalized.systemIncomePolPoolFees || []).map((row) => ({
        asset: row.asset,
        fee_e8: row.feeE8
      }))
    } : {}),
    source: normalized.source
  };
}

export async function notifyChainHead(client, header, options = {}) {
  const payload = serializeChainHead(header);
  if (!payload) return null;
  const result = await safePgNotify(client, CHAIN_HEAD_NOTIFY_CHANNEL, payload, options);
  return result.notified ? result.payload : null;
}

export async function loadLatestChainHead(client, options = {}) {
  const result = await client.query(
    `select height, block_hash, block_time, interval_ms, has_swap_events, source,
            system_income_burn_e8, system_income_total_e8, system_income_pol_observed,
            system_income_pol_reward_e8, system_income_pol_deployments,
            system_income_pol_pool_fees
     from chain_block_headers
     order by height desc
     limit 1`
  );
  return result.rows[0] ? serializeChainHead(result.rows[0], options) : null;
}

export async function loadBlockIntervalSeries(client, options = {}) {
  const hours = Math.min(24, Math.max(1, finiteInteger(options.hours) || 24));
  const afterHeight = Math.max(0, finiteInteger(options.afterHeight));
  const limit = Math.min(
    CHAIN_HEADER_API_MAX_POINTS,
    Math.max(1, finiteInteger(options.limit) || CHAIN_HEADER_API_MAX_POINTS)
  );
  const nowMs = Number.isFinite(Number(options.nowMs)) ? Number(options.nowMs) : Date.now();
  const cutoff = new Date(nowMs - (hours * 60 * 60 * 1000)).toISOString();
  const result = await client.query(
    `select height, block_hash, block_time, interval_ms, has_swap_events, source
     from chain_block_headers
     where block_time >= $1
       and interval_ms is not null
       and interval_ms >= 0
       and ($2::bigint = 0 or height > $2)
     order by height asc
     limit $3`,
    [cutoff, afterHeight, limit + 1]
  );
  const complete = result.rows.length <= limit;
  const rows = result.rows.slice(0, limit).map(normalizeStoredHeader).filter(Boolean);
  const gaps = [];
  for (let index = 1; index < rows.length && gaps.length < 100; index += 1) {
    const previous = rows[index - 1];
    const current = rows[index];
    if (current.height > previous.height + 1) {
      gaps.push([previous.height + 1, current.height - 1]);
    }
  }

  return {
    schema_version: 1,
    window_hours: hours,
    interval: 'block',
    columns: ['height', 'time_ms', 'interval_ms', 'has_swap_events'],
    points: rows.map((row) => [
      row.height,
      Date.parse(row.blockTime),
      row.intervalMs,
      row.hasSwapEvents ? 1 : 0
    ]),
    as_of_height: rows.at(-1)?.height || afterHeight || null,
    as_of: rows.at(-1)?.blockTime || null,
    complete,
    gaps,
    source: 'liquify-thorchain-block-headers'
  };
}

export function listMissingHeaderRanges(existingHeights, startHeight, endHeight, pageSize = RPC_BLOCKCHAIN_PAGE_SIZE) {
  const existing = new Set(
    (Array.isArray(existingHeights) ? existingHeights : [])
      .map(finiteInteger)
      .filter((height) => height > 0)
  );
  const ranges = [];
  let cursor = Math.max(1, finiteInteger(startHeight));
  const end = Math.max(cursor, finiteInteger(endHeight));
  const boundedPageSize = Math.max(1, finiteInteger(pageSize) || RPC_BLOCKCHAIN_PAGE_SIZE);

  while (cursor <= end) {
    if (existing.has(cursor)) {
      cursor += 1;
      continue;
    }
    const minHeight = cursor;
    let maxHeight = cursor;
    while (
      maxHeight + 1 <= end
      && maxHeight - minHeight + 1 < boundedPageSize
      && !existing.has(maxHeight + 1)
    ) {
      maxHeight += 1;
    }
    ranges.push({ minHeight, maxHeight });
    cursor = maxHeight + 1;
  }
  return ranges;
}

async function wait(milliseconds) {
  if (milliseconds <= 0) return;
  await new Promise((resolve) => setTimeout(resolve, milliseconds));
}

async function fetchMissingRanges(ranges, options = {}) {
  const fetchRpc = options.fetchRpc || fetchThorchainRpc;
  const concurrency = Math.max(1, finiteInteger(options.concurrency) || RPC_REPAIR_CONCURRENCY);
  const delayMs = Math.max(0, finiteInteger(options.batchDelayMs ?? RPC_REPAIR_BATCH_DELAY_MS));
  const headers = [];
  const failedRanges = [];

  for (let index = 0; index < ranges.length; index += concurrency) {
    const chunk = ranges.slice(index, index + concurrency);
    const settled = await Promise.allSettled(chunk.map(async ({ minHeight, maxHeight }) => (
      parseChainHeaderRange(await fetchRpc('/blockchain', { minHeight, maxHeight }, options.rpcOptions))
    )));
    settled.forEach((result, resultIndex) => {
      if (result.status === 'fulfilled') headers.push(...result.value);
      else failedRanges.push(chunk[resultIndex]);
    });
    if (index + concurrency < ranges.length) await wait(delayMs);
  }

  return { headers: uniqueHeaders(headers), failedRanges };
}

export async function pruneChainHeaders(client, options = {}) {
  const nowMs = Number.isFinite(Number(options.nowMs)) ? Number(options.nowMs) : Date.now();
  const retentionMs = Math.max(60 * 60 * 1000, Number(options.retentionMs) || CHAIN_HEADER_RETENTION_MS);
  const result = await client.query(
    'delete from chain_block_headers where block_time < $1',
    [new Date(nowMs - retentionMs).toISOString()]
  );
  return result.rowCount || 0;
}

function parseRpcHead(payload = {}) {
  const height = finiteInteger(payload?.result?.sync_info?.latest_block_height);
  const blockTime = isoTimestamp(payload?.result?.sync_info?.latest_block_time);
  if (height <= 0 || !blockTime) {
    throw new Error('RPC status did not include a usable latest block header');
  }
  return { height, blockTime };
}

export async function repairChainHeaderGaps(client, options = {}) {
  const fetchRpc = options.fetchRpc || fetchThorchainRpc;
  const head = options.head || parseRpcHead(await fetchRpc('/status', {}, options.rpcOptions));
  const cutoff = new Date(
    Date.parse(head.blockTime) - (Number(options.retentionMs) || CHAIN_HEADER_RETENTION_MS)
  ).toISOString();
  const coverage = await client.query(
    `select min(height)::bigint as min_height
     from chain_block_headers
     where block_time >= $1`,
    [cutoff]
  );
  const retainedMin = finiteInteger(coverage.rows[0]?.min_height);
  const bootstrapBlocks = Math.max(1, finiteInteger(options.bootstrapBlocks) || CHAIN_HEADER_BOOTSTRAP_BLOCKS);
  const maxBlocks = Math.max(bootstrapBlocks, finiteInteger(options.maxBlocks) || CHAIN_HEADER_REPAIR_MAX_BLOCKS);
  const bootstrapStart = Math.max(1, head.height - bootstrapBlocks + 1);
  const retainedStart = retainedMin > 0
    ? Math.min(retainedMin, bootstrapStart)
    : bootstrapStart;
  const startHeight = Math.max(
    1,
    head.height - maxBlocks + 1,
    retainedStart
  );
  const existingResult = await client.query(
    `select height
     from chain_block_headers
     where height between $1 and $2
     order by height asc`,
    [startHeight, head.height]
  );
  const existingHeights = existingResult.rows.map((row) => finiteInteger(row.height));
  const ranges = listMissingHeaderRanges(existingHeights, startHeight, head.height);
  const fetched = await fetchMissingRanges(ranges, { ...options, fetchRpc });
  if (fetched.headers.length) await upsertChainHeaders(client, fetched.headers);
  const pruned = await pruneChainHeaders(client, {
    nowMs: Date.parse(head.blockTime),
    retentionMs: options.retentionMs
  });
  await saveChainStreamState(client, {
    lastSeenHeight: head.height,
    lastSeenBlockTime: head.blockTime,
    lastRepairHeight: head.height,
    lastRepairAt: new Date().toISOString(),
    stats: {
      repair_start_height: startHeight,
      repair_ranges: ranges.length,
      repair_headers: fetched.headers.length,
      repair_failed_ranges: fetched.failedRanges.length,
      headers_pruned: pruned
    }
  });

  return {
    headHeight: head.height,
    startHeight,
    existingHeaders: existingHeights.length,
    requestedRanges: ranges.length,
    repairedHeaders: fetched.headers.length,
    failedRanges: fetched.failedRanges,
    pruned
  };
}
