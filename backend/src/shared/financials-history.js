import { BinaryReader } from 'cosmjs-types/binary.js';
import { DAY_SECONDS, integerAmount, signedIntegerAmount } from '../../../shared/financials/model.js';

// Decode only stable fields from types.QueryNodesResponse. The historical
// total_bond field was named bond; its protobuf field number remained 9.
// Source: ThorNode proto/thorchain/v1/types/query_node.proto.
export function decodeActiveBond(base64, requestedHeight) {
  const reader = new BinaryReader(Buffer.from(base64, 'base64'));
  let activeBond = 0n;
  let activeNodes = 0;
  while (reader.pos < reader.len) {
    const tag = reader.uint32();
    if (tag !== 10) { reader.skipType(tag & 7); continue; }
    const node = new BinaryReader(reader.bytes());
    let nodeStatus = '';
    let bond = null;
    let statusSince = 0;
    while (node.pos < node.len) {
      const field = node.uint32();
      if (field === 18) nodeStatus = node.string();
      else if (field === 74) bond = integerAmount(node.string());
      else if (field === 56) statusSince = Number(node.int64());
      else node.skipType(field & 7);
    }
    if (statusSince > requestedHeight) throw new Error('Validator state is newer than the requested historical block');
    if (nodeStatus === 'Active') {
      if (bond === null) throw new Error('Active validator bond is missing');
      activeBond += BigInt(bond);
      activeNodes++;
    }
  }
  if (!activeNodes || activeBond <= 0n) throw new Error('Historical active bond is unavailable');
  return { activeBondE8: activeBond.toString(), activeNodes };
}

export async function fetchFinancialHistory(kind, { from, to, getJson, pageSize = 400, onPage = () => {} }) {
  if (!['swaps', 'earnings'].includes(kind)) throw new Error('Unknown Financials history source');
  const rows = new Map();
  for (let cursor = from; cursor < to;) {
    const count = Math.min(400, Math.max(1, Math.floor(pageSize)), Math.ceil((to - cursor) / DAY_SECONDS));
    // Midgard accepts at most two of count/from/to; never send all three.
    const params = new URLSearchParams({ interval: 'day', from: String(cursor), count: String(count) });
    const payload = await getJson(`/history/${kind}?${params}`);
    if (!Array.isArray(payload?.intervals)) throw new Error(`Invalid ${kind} history response`);
    const chunkEnd = cursor + count * DAY_SECONDS;
    const intervals = payload.intervals.filter((row) => Number(row.startTime) >= cursor && Number(row.startTime) < chunkEnd);
    // Reject ignored pagination instead of caching current data as old history.
    if (payload.intervals.length && !intervals.length) throw new Error(`${kind} history returned the wrong date range`);
    const compactRows = intervals.map(({ pools, ...row }) => row);
    for (const row of compactRows) rows.set(Number(row.startTime), row);
    await onPage(compactRows);
    cursor = chunkEnd;
  }
  return [...rows.values()].sort((a, b) => Number(a.startTime) - Number(b.startTime));
}

export async function findFinancialClosingBlock(to, anchor, { getJson, head }) {
  const watermark = head || (await getJson('/health'))?.lastAggregated;
  let low = { height: Number(anchor.height), timestamp: Number(anchor.timestamp) };
  let high = { height: Number(watermark?.height), timestamp: Number(watermark?.timestamp) };
  if (!(low.height > 0 && high.height > low.height && low.timestamp < to && high.timestamp >= to)) {
    throw new Error('No verified closing-day block is available');
  }
  // Interpolate by observed block times, then prove the boundary with adjacent
  // headers. A bounded binary fallback also handles long chain halts.
  for (let attempt = 0; attempt < 32; attempt++) {
    const fraction = (to - low.timestamp) / (high.timestamp - low.timestamp);
    const guess = Math.max(low.height, Math.min(high.height - 1,
      attempt < 8 ? Math.floor(low.height + fraction * (high.height - low.height))
        : Math.floor((low.height + high.height) / 2)));
    const params = new URLSearchParams({ minHeight: String(guess), maxHeight: String(guess + 1) });
    const payload = await getJson(`/blockchain?${params}`, { service: 'rpc' });
    const headers = (payload?.result?.block_metas || []).map((item) => ({
      height: Number(item.header?.height), timestamp: Date.parse(item.header?.time) / 1000
    })).sort((a, b) => a.height - b.height);
    const [before, after] = headers;
    if (headers.length !== 2 || before.height !== guess || after.height !== guess + 1
      || !Number.isFinite(before.timestamp) || !Number.isFinite(after.timestamp)
      || before.timestamp > after.timestamp) throw new Error('Invalid historical block-time response');
    if (before.timestamp < to && after.timestamp >= to) return before;
    if (after.timestamp < to) low = after;
    else high = before;
    if (low.height >= high.height) break;
  }
  throw new Error('Closing-day block-time search did not converge');
}

export async function fetchFinancialBondDay(dayStart, { getJson, head, to = dayStart + DAY_SECONDS, readClosingBlock, readArchiveFloor } = {}) {
  if (!(to > dayStart && to <= dayStart + DAY_SECONDS)) throw new Error('Invalid bond snapshot cutoff');
  let height = NaN;
  let timestamp = NaN;
  let blockTimeVerified = false;
  if (typeof readClosingBlock === 'function') {
    const local = await readClosingBlock({ from: dayStart, to });
    const localHeight = Number(local?.height);
    const localTimestamp = Number(local?.timestamp);
    if (Number.isSafeInteger(localHeight) && localHeight > 0
      && Number.isFinite(localTimestamp) && localTimestamp >= dayStart && localTimestamp < to) {
      height = localHeight;
      timestamp = localTimestamp;
      blockTimeVerified = local?.blockTimeVerified !== false;
    }
  }
  if (!Number.isSafeInteger(height) || height <= 0) {
    if (typeof readArchiveFloor === 'function') {
      const floor = await readArchiveFloor().catch(() => null);
      const earliestMs = Number(floor?.earliestBlockTimeMs ?? floor);
      if (Number.isFinite(earliestMs) && earliestMs > 0 && to * 1000 <= earliestMs) {
        const error = new Error(`Historical validator archive starts at ${new Date(earliestMs).toISOString()}`);
        error.archiveUnavailable = true;
        throw error;
      }
    }
    const params = new URLSearchParams({ limit: '1', timestamp: String(to) });
    const actions = await getJson(`/actions?${params}`);
    const action = actions?.actions?.[0];
    height = Number(action?.height);
    timestamp = /^\d+$/.test(String(action?.date ?? '')) ? Number(BigInt(action.date) / 1_000_000_000n) : NaN;
    if (!Number.isSafeInteger(height) || height <= 0 || !Number.isFinite(timestamp)
      || timestamp >= to) {
      throw new Error('No verified closing-day block is available');
    }
    if (timestamp < dayStart) {
      ({ height, timestamp } = await findFinancialClosingBlock(to, { height, timestamp }, { getJson, head }));
      blockTimeVerified = true;
    }
  }
  const query = new URLSearchParams({ path: '"/types.Query/Nodes"', data: '0x', height: String(height) });
  const payload = await getJson(`/abci_query?${query}`, { service: 'rpc' });
  const response = payload?.result?.response;
  if (Number(response?.code) !== 0 || !response?.value) {
    const error = new Error(response?.log || payload?.error?.message || 'Historical validator state is unavailable');
    error.archiveUnavailable = /unknown (?:query|service)|no archive|version does not exist|height.*not available/i.test(error.message);
    throw error;
  }
  if (Number(response.height) !== height) throw new Error('RPC did not return the requested historical block');
  return {
    ...decodeActiveBond(response.value, height), height, timestamp, blockTimeVerified,
    source: 'thorchain-rpc:types.Query/Nodes', fetchedAt: new Date().toISOString()
  };
}

/**
 * Extracts the RUNE e8 balance from a THORNode `/thorchain/balance/module/bond`
 * response. Represents total RUNE held in the protocol bond module (Active +
 * Standby/Ready/Disabled bond plus current-churn rewards awaiting distribution).
 */
export function decodeBondModuleRuneE8(payload) {
  const coins = Array.isArray(payload?.coins) ? payload.coins : [];
  const runeCoin = coins.find((coin) => String(coin?.denom || '').toLowerCase() === 'rune');
  const totalBondE8 = integerAmount(runeCoin?.amount);
  if (totalBondE8 === null || BigInt(totalBondE8) <= 0n) {
    throw new Error('Historical total bond module balance is unavailable');
  }
  return totalBondE8;
}

export async function fetchFinancialTotalBondAtHeight(height, { getJson }) {
  const resolvedHeight = height == null ? null : Number(height);
  if (resolvedHeight !== null && (!Number.isSafeInteger(resolvedHeight) || resolvedHeight <= 0)) {
    throw new Error('Invalid historical total bond height');
  }
  const route = resolvedHeight !== null
    ? `/thorchain/balance/module/bond?height=${resolvedHeight}`
    : '/thorchain/balance/module/bond';
  const payload = await getJson(route, { service: 'thornode' });
  const totalBondE8 = decodeBondModuleRuneE8(payload);
  return {
    totalBondE8,
    ...(resolvedHeight !== null ? { height: resolvedHeight } : {}),
    source: 'thorchain-api:balance/module/bond',
    fetchedAt: new Date().toISOString()
  };
}

const LIVE_INTERVAL_FIELDS = Object.freeze({
  swaps: ['totalVolume', 'totalVolumeUSD'],
  earnings: ['earnings', 'liquidityFees', 'blockRewards', 'bondingEarnings']
});

// Unfinished Midgard day/hour/5min buckets can be zero-filled placeholders.
// Only sum complete five-minute intervals behind the indexed watermark.
export async function fetchFinancialLiveBuckets(from, through, { getJson }) {
  const count = (through - from) / 300;
  if (!Number.isInteger(count) || count < 1 || count > 288) throw new Error('Invalid live interval window');
  const buckets = { swaps: new Map(), earnings: new Map() };
  for (const [kind, fields] of Object.entries(LIVE_INTERVAL_FIELDS)) {
    const params = new URLSearchParams({ interval: '5min', from: String(from), count: String(count) });
    const payload = await getJson(`/history/${kind}?${params}`);
    if (!Array.isArray(payload?.intervals)) throw new Error(`Invalid live ${kind} response`);
    const rows = new Map(payload.intervals.map((row) => [Number(row.startTime), row]));
    for (let start = from; start < through; start += 300) {
      const row = rows.get(start);
      if (!row || Number(row.endTime) !== start + 300) throw new Error(`Incomplete live ${kind} coverage`);
      const compact = { startTime: String(start), endTime: String(start + 300), runePriceUSD: row.runePriceUSD };
      for (const field of fields) {
        const value = kind === 'earnings' && field === 'blockRewards'
          ? signedIntegerAmount(row[field]) : integerAmount(row[field]);
        if (value === null) throw new Error(`Invalid live ${kind} ${field}`);
        compact[field] = value;
      }
      if (kind === 'swaps' && row.totalCount !== undefined) {
        const totalCount = integerAmount(row.totalCount);
        if (totalCount === null) throw new Error('Invalid live swaps totalCount');
        compact.totalCount = totalCount;
      }
      buckets[kind].set(start, compact);
    }
  }
  return buckets;
}

export function summarizeFinancialLiveBuckets(buckets, from, through) {
  const count = (through - from) / 300;
  if (!Number.isInteger(count) || count < 1 || count > 288) throw new Error('Invalid live interval window');
  const result = {};
  for (const [kind, fields] of Object.entries(LIVE_INTERVAL_FIELDS)) {
    const map = buckets?.[kind];
    if (!(map instanceof Map)) return null;
    const totals = Object.fromEntries(fields.map((field) => [field, 0n]));
    let totalCount = 0n;
    let hasTotalCount = kind === 'swaps';
    let last;
    for (let start = from; start < through; start += 300) {
      const row = map.get(start);
      if (!row || Number(row.endTime) !== start + 300) return null;
      for (const field of fields) {
        const value = kind === 'earnings' && field === 'blockRewards'
          ? signedIntegerAmount(row[field]) : integerAmount(row[field]);
        if (value === null) return null;
        totals[field] += BigInt(value);
      }
      if (hasTotalCount) {
        const countValue = row.totalCount === undefined ? null : integerAmount(row.totalCount);
        if (countValue === null) hasTotalCount = false;
        else totalCount += BigInt(countValue);
      }
      last = row;
    }
    result[kind] = {
      ...Object.fromEntries(fields.map((field) => [field, totals[field].toString()])),
      ...(hasTotalCount ? { totalCount: totalCount.toString() } : {}),
      runePriceUSD: last.runePriceUSD
    };
  }
  return result;
}

/** Shared in-memory 5-minute bucket cache for daily and hourly live loops.
 * Fetches only contiguous missing 5-minute deltas and coalesces concurrent
 * requests so daily and hourly never double-fetch the current hour. */
export function createFinancialLiveBucketStore() {
  const buckets = { swaps: new Map(), earnings: new Map() };
  const inflight = new Map();
  function pruneBefore(cutoffSeconds) {
    for (const kind of ['swaps', 'earnings']) {
      for (const start of buckets[kind].keys()) {
        if (start < cutoffSeconds) buckets[kind].delete(start);
      }
    }
  }
  function missingSpans(from, through) {
    const spans = [];
    let spanStart = null;
    for (let start = from; start < through; start += 300) {
      const present = buckets.swaps.has(start) && buckets.earnings.has(start);
      if (!present && spanStart === null) spanStart = start;
      else if (present && spanStart !== null) { spans.push([spanStart, start]); spanStart = null; }
    }
    if (spanStart !== null) spans.push([spanStart, through]);
    return spans;
  }
  async function fetchSpan(spanFrom, spanThrough, getJson) {
    const key = `${spanFrom}:${spanThrough}`;
    let pending = inflight.get(key);
    if (!pending) {
      pending = fetchFinancialLiveBuckets(spanFrom, spanThrough, { getJson }).then((fetched) => {
        for (const kind of ['swaps', 'earnings']) {
          for (const [start, row] of fetched[kind]) buckets[kind].set(start, row);
        }
      }).finally(() => { if (inflight.get(key) === pending) inflight.delete(key); });
      inflight.set(key, pending);
    }
    await pending;
  }
  return {
    pruneBefore,
    read(from, through) { return summarizeFinancialLiveBuckets(buckets, from, through); },
    async acquire(from, through, { getJson, retainFrom = Math.floor(from / DAY_SECONDS) * DAY_SECONDS } = {}) {
      const count = (through - from) / 300;
      if (!Number.isInteger(count) || count < 1 || count > 288) throw new Error('Invalid live interval window');
      pruneBefore(retainFrom);
      const cached = summarizeFinancialLiveBuckets(buckets, from, through);
      if (cached) return cached;
      // Wait for any overlapping in-flight delta first before requesting gaps.
      const overlapping = [];
      for (const [key, promise] of inflight) {
        const [activeFrom, activeThrough] = key.split(':').map(Number);
        if (activeFrom < through && activeThrough > from) overlapping.push(promise);
      }
      if (overlapping.length) await Promise.allSettled(overlapping);
      for (const [spanFrom, spanThrough] of missingSpans(from, through)) {
        await fetchSpan(spanFrom, spanThrough, getJson);
      }
      const totals = summarizeFinancialLiveBuckets(buckets, from, through);
      if (!totals) throw new Error('Incomplete live coverage');
      return totals;
    }
  };
}

export async function fetchFinancialLiveTotals(from, through, { getJson }) {
  const buckets = await fetchFinancialLiveBuckets(from, through, { getJson });
  return summarizeFinancialLiveBuckets(buckets, from, through);
}
