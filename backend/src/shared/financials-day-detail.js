import {
  financialCalendarWindow,
  financialLocalDay,
  financialPeriodWindow,
  periodLedgerCoverage
} from '../../../shared/financials/day-window.js';
import { midgardActionTimestampSeconds } from '../../../shared/dynamic-fees/affiliate-volume.js';
import { financialSwapLedgerCovers, financialSwapRow, financialSwapSettlement, readFinancialSwapLedgerDay,
  readFinancialSwapLedgerStart, priceFinancialSwapRows, priceFinancialSwapRowsAtPrices } from './financials-swap-candidates.js';
import { getReadModel } from './read-models.js';

const DAY = 86400;
const NS_PER_SECOND = 1_000_000_000n;
const NS_PER_MS = 1_000_000n;
export const FINANCIAL_DAY_REFRESH_MS = 15 * 60_000;
export const FINANCIAL_DAY_VISITOR_LEASE_MS = 2 * 60_000;
export const FINANCIAL_DAY_ROSTER_HORIZON_SECONDS = 900;
export const FINANCIAL_DAY_ROSTER_SOURCE_LAG_SECONDS = 180;
export const FINANCIAL_DAY_OPEN_CACHE_TTL_MS = 10_000;
export const FINANCIAL_PERIOD_OPEN_CACHE_TTL_MS = 15_000;
export const FINANCIAL_PERIOD_CLOSED_CACHE_TTL_MS = 10 * 60_000;
export const FINANCIAL_LEDGER_SWAP_DAY_SETTLE_MS = 24 * 3600_000;
export const FINANCIAL_LEDGER_SWAP_DAY_RECHECK_MS = 3600_000;
export const FINANCIAL_LEDGER_DAY_TOP_LIMIT = 15;
const MAX_DAY_DETAIL_CACHE_ENTRIES = 256;
const dayDetailCachesByDb = new WeakMap();
const MAX_EXCLUSION_IDS = 512;
const SETTLEMENT_BACKOFF_MS = [3600_000, 6 * 3600_000, 24 * 3600_000];
const iso = seconds => new Date(seconds * 1000).toISOString();
const positive = value => value !== null && value !== '' && Number.isFinite(Number(value)) && Number(value) > 0;
const integer = value => /^\d+$/.test(String(value ?? ''));

export const financialDetailDay = financialCalendarWindow;

/** Let the quarter-hour Pool Analysis capture finish before using its exact
 * saved prefix. Follow wall-clock boundaries rather than drifting by however
 * long the previous action scan took. Visitor-only historical work is unchanged. */
export function financialDayRefreshAt(now = Date.now(), { background = false } = {}) {
  if (!background) return now + FINANCIAL_DAY_REFRESH_MS;
  const interval = FINANCIAL_DAY_ROSTER_HORIZON_SECONDS * 1000;
  const grace = FINANCIAL_DAY_ROSTER_SOURCE_LAG_SECONDS * 1000;
  return (Math.floor((now - grace) / interval) + 1) * interval + grace;
}

export function financialDayRosterReadyAt(day, now = Date.now(), timeZone = 'UTC') {
  return Math.max(now, (financialDetailDay(day, now, timeZone).from
    + FINANCIAL_DAY_ROSTER_HORIZON_SECONDS + FINANCIAL_DAY_ROSTER_SOURCE_LAG_SECONDS) * 1000);
}

async function rankedSwaps(actions, from, through, priceSwaps) {
  const rows = [];
  const exclusions = [];
  for (const action of actions) {
    const seconds = midgardActionTimestampSeconds(action.date);
    if (seconds < from || seconds >= through || action.type !== 'swap') continue;
    const { row, exclusion } = financialSwapRow(action);
    if (row) rows.push(row); else exclusions.push(exclusion);
  }
  const priced = await priceSwaps(rows);
  return { rows: priced.filter(row => Number.isFinite(row.feeUsd) && row.feeUsd >= 0),
    exclusions: [...exclusions, ...priced.filter(row => !Number.isFinite(row.feeUsd) || row.feeUsd < 0)
      .map(row => ({ txId: row.txId, kind: 'unpriced' }))] };
}

function mergeRankedSwaps(state, ranked) {
  const exclusions = new Map((state.exclusions || []).map(row => [row.txId, row]));
  const successful = new Set([...state.swaps, ...ranked.rows].map(row => row.txId));
  const removeExclusion = txId => {
    const previous = exclusions.get(txId);
    if (!previous) return;
    state[previous.kind] = Math.max(0, state[previous.kind] - 1);
    exclusions.delete(txId);
  };
  for (const row of ranked.rows) removeExclusion(row.txId);
  for (const row of ranked.exclusions) {
    if (row.txId) removeExclusion(row.txId);
    // Pages may repeat an older pending/unpriced view of a settled action.
    // Known success wins over that stale duplicate, including across deltas.
    if (successful.has(row.txId)) continue;
    state[row.kind]++;
    if (row.txId && exclusions.size < MAX_EXCLUSION_IDS) exclusions.set(row.txId, row);
    else state.exclusionsIncomplete = true;
  }
  state.exclusions = [...exclusions.values()];
  state.swaps = topSwaps([...state.swaps, ...ranked.rows]);
}

/** Acquisition completion is independent of pending/unpriced financial finality. */
export function financialDaySnapshotComplete(day, payload) {
  return Boolean(payload && Date.parse(payload.through) >= payloadWindowEnd(day, payload));
}

function payloadWindowEnd(day, payload) {
  return payload?.windowTo ? Date.parse(payload.windowTo)
    : financialDetailDay(day, Number.MAX_SAFE_INTEGER, payload?.timeZone || 'UTC').to * 1000;
}

function pendingIds(exclusions) {
  return [...new Set((Array.isArray(exclusions) ? exclusions : [])
    .filter(row => row?.kind === 'pending' && typeof row.txId === 'string' && row.txId.trim())
    .map(row => row.txId.trim().toUpperCase()))].slice(0, MAX_EXCLUSION_IDS);
}

const settlementPassCount = value => Number.isFinite(Number(value)) && Number(value) >= 0
  ? Math.min(Number.MAX_SAFE_INTEGER, Math.floor(Number(value))) : 0;

/** Settlement is separate from coverage: closed days only revisit retained IDs,
 * never the day-wide actions cursor or already acquired pool totals. */
export function financialDaySettlement(day, payload) {
  if (!financialDaySnapshotComplete(day, payload)) return null;
  const remaining = Math.max(0, Number(payload.pendingSwaps) || 0);
  const actionable = pendingIds(payload.excludedSwaps).length > 0;
  const status = actionable ? 'pending' : remaining || payload.exclusionsIncomplete ? 'unavailable' : 'complete';
  return { status, checkedAt: payload.settlement?.checkedAt || null,
    nextCheckAt: actionable ? payload.settlement?.nextCheckAt || null : null, remaining,
    passCount: settlementPassCount(payload.settlement?.passCount ?? payload.settlement?.passes) };
}

export function financialDayNeedsWork(day, payload, now = Date.now()) {
  if (!financialDaySnapshotComplete(day, payload)) return true;
  const settlement = financialDaySettlement(day, payload);
  return settlement.status === 'pending' && !(Date.parse(settlement.nextCheckAt) > now);
}

export function financialDayNextWorkAt(day, payload, now = Date.now(), options = {}) {
  if (!payload) return now;
  if (!financialDaySnapshotComplete(day, payload)) return financialDayRefreshAt(now, options);
  const settlement = financialDaySettlement(day, payload);
  return settlement.status === 'pending' ? Math.max(now, Date.parse(settlement.nextCheckAt) || now) : null;
}

export function financialDaySnapshotFinalized(day, payload, now = Date.now()) {
  return financialDaySnapshotComplete(day, payload) && !payload.unpricedSwaps && !payload.pendingSwaps
    && !payload.exclusionsIncomplete && now >= payloadWindowEnd(day, payload) + 2 * DAY * 1000;
}

export function financialDayStateFromSnapshot(day, payload, now = Date.now()) {
  if (!payload) return null;
  return { ...financialDetailDay(day, now, payload.timeZone || 'UTC'), timeZone: payload.timeZone || 'UTC', runePrices: payload.runePrices || [], through: Date.parse(payload.through) / 1000,
    phase: 'done', swaps: payload.swaps || [], pools: (payload.pools || []).map(row => row.asset),
    poolRows: payload.pools || [], pages: 0, tokens: [], unpriced: payload.unpricedSwaps || 0,
    pending: payload.pendingSwaps || 0, exclusions: payload.excludedSwaps || [],
    exclusionsIncomplete: payload.exclusionsIncomplete ?? Boolean((payload.unpricedSwaps || payload.pendingSwaps) && !payload.excludedSwaps),
    settlement: payload.settlement ? { checkedAt: payload.settlement.checkedAt, nextCheckAt: payload.settlement.nextCheckAt,
      passes: settlementPassCount(payload.settlement.passCount) } : undefined,
    observedAt: payload.observedAt };
}

export function financialDayRetryAt(error, now = Date.now()) {
  const providerRetry = Date.parse(error?.retryAt || error?.blockedUntil || '');
  const retrySeconds = Math.max(0, Number(error?.retryAfterSeconds) || 0);
  return Math.max(now + (providerRetry > now || retrySeconds ? 1000 : 60_000), Number.isFinite(providerRetry) ? providerRetry : 0,
    now + retrySeconds * 1000);
}

function dayPayload(day, state, now) {
  const payload = {
    day, timeZone: state.timeZone || 'UTC', windowFrom: iso(state.from), windowTo: iso(state.to),
    runePrices: state.runePrices || [], through: iso(state.through), observedAt: state.observedAt || new Date(now).toISOString(),
    partial: state.through < state.to, unpricedSwaps: state.unpriced, pendingSwaps: state.pending,
    excludedSwaps: state.exclusions || [], exclusionsIncomplete: Boolean(state.exclusionsIncomplete),
    finalized: state.through === state.to && !state.unpriced && !state.pending && !state.exclusionsIncomplete && now / 1000 >= state.to + 2 * DAY,
    swaps: state.swaps, pools: topPools(state.poolRows),
    swapRankingBasis: 'liquidity-fees-usd', swapSource: 'midgard-actions', swapVolumeBasis: 'input-notional-usd', poolVolumeBasis: 'executed-leg-usd', source: 'liquify-midgard'
  };
  payload.settlement = financialDaySettlement(day, { ...payload, settlement: state.settlement });
  return payload;
}

async function advanceSettlement(day, state, getJson, now, priceSwaps) {
  const ids = pendingIds(state.exclusions);
  if (!ids.length || Date.parse(state.settlement?.nextCheckAt) > now) return { state, payload: dayPayload(day, state, now) };
  const pass = state.settlement ||= {};
  if (!Array.isArray(pass.ids) || pass.cursor >= pass.ids.length) {
    pass.ids = ids;
    pass.cursor = 0;
    pass.nextCheckAt = null;
  }
  const txId = pass.ids[pass.cursor];
  const response = await getJson(`/actions?${new URLSearchParams({ txid: txId, limit: '50' })}`);
  if (!Array.isArray(response?.actions)) throw new Error('Invalid pending swap lookup');
  const { action } = financialSwapSettlement(response.actions, txId);
  if (action) {
    const previous = (state.exclusions || []).find(row => row.kind === 'pending' && String(row.txId).trim().toUpperCase() === txId);
    if (previous) {
      state.exclusions = state.exclusions.filter(row => row !== previous);
      state.pending = Math.max(0, state.pending - 1);
      // Source action dates can move on settlement. Remove the stale pending
      // exclusion, but rank only an action whose updated date belongs here.
      if (action.type === 'swap') mergeRankedSwaps(state, await rankedSwaps([action], state.from, state.through, priceSwaps));
    }
  }
  pass.cursor++;
  if (pass.cursor >= pass.ids.length) {
    pass.passes = Math.min(Number.MAX_SAFE_INTEGER, settlementPassCount(pass.passes) + 1);
    pass.checkedAt = new Date(now).toISOString();
    pass.nextCheckAt = pendingIds(state.exclusions).length
      ? new Date(now + SETTLEMENT_BACKOFF_MS[Math.min(pass.passes - 1, SETTLEMENT_BACKOFF_MS.length - 1)]).toISOString() : null;
    delete pass.ids;
    delete pass.cursor;
  }
  return { state, payload: dayPayload(day, state, now) };
}

function topSwaps(rows, limit = 10) {
  return [...new Map(rows.map(row => [row.txId, row])).values()]
    .filter(row => Number.isFinite(row.feeUsd) && row.feeUsd >= 0)
    .sort((a, b) => b.feeUsd - a.feeUsd || a.txId.localeCompare(b.txId)).slice(0, limit);
}

const topPools = rows => rows.filter(row => row.volumeUsd > 0)
  .sort((a, b) => b.volumeUsd - a.volumeUsd || a.asset.localeCompare(b.asset)).slice(0, 10);

function poolsFromEarnings(payload, from, through) {
  const pools = new Set();
  const rows = payload?.intervals;
  if (!Array.isArray(rows)) throw new Error('Day earnings coverage unavailable');
  let cursor = from;
  for (const row of rows) {
    if (Number(row.startTime) < from || Number(row.startTime) >= through) continue;
    if (Number(row.startTime) !== cursor || Number(row.endTime) <= cursor || Number(row.endTime) > through || !Array.isArray(row.pools)) throw new Error('Day earnings coverage incomplete');
    cursor = Number(row.endTime);
    // Reward pseudo-pools have no chain.asset separator.
    for (const pool of row.pools) if (/^[A-Z0-9]+\./.test(pool.pool || '')) pools.add(pool.pool);
  }
  if (cursor !== through) throw new Error('Day earnings coverage incomplete');
  return [...pools].sort();
}

export function financialDetailHistoryQuery(from, through) {
  const daily = through - from === DAY && from % DAY === 0;
  return { interval: daily ? 'day' : '5min', from: String(from), count: String(daily ? 1 : (through - from) / 300) };
}

export function financialPoolVolume(payload, { from, through }, asset) {
  if (!Array.isArray(payload?.intervals)) throw new Error(`Pool history unavailable: ${asset}`);
  let cursor = from, usd = 0n, rune = 0n;
  for (const row of payload.intervals) {
    if (Number(row.startTime) < from || Number(row.startTime) >= through) continue;
    if (Number(row.startTime) !== cursor || Number(row.endTime) <= cursor || Number(row.endTime) > through
      || !integer(row.totalVolumeUSD) || !integer(row.totalVolume)) throw new Error(`Pool history incomplete: ${asset}`);
    cursor = Number(row.endTime);
    usd += BigInt(row.totalVolumeUSD); rune += BigInt(row.totalVolume);
  }
  if (cursor !== through) throw new Error(`Pool history incomplete: ${asset}`);
  return { asset, volumeUsd: Number(usd) / 100, volumeRune: Number(rune) / 1e8 };
}

/** Each call advances one provider request; persist before continuing. No
 * incomplete scan is published as a full-day top ten. A fixed source horizon
 * and opaque descending cursor survive both provider errors and restarts.
 * Days the swap stream ledger covers skip the actions scan entirely. */
export async function advanceFinancialDay(day, previous, getJson, now = Date.now(), options = {}) {
  const bounds = financialDetailDay(day, now, options.timeZone || previous?.timeZone || 'UTC');
  let state = previous ? structuredClone(previous) : { ...bounds, timeZone: bounds.timeZone || 'UTC', runePrices: [], phase: 'health', swaps: [], pools: [], poolRows: [], tokens: [], pages: 0, unpriced: 0, pending: 0 };
  state.timeZone ||= bounds.timeZone || 'UTC';
  const priceSwaps = rows => options.priceSwaps ? options.priceSwaps(rows, { from: state.from, to: state.to, prices: state.runePrices || [] })
    : priceFinancialSwapRowsAtPrices(rows, state.runePrices || []);
  if (state.phase === 'done') {
    if (state.through >= bounds.to) return advanceSettlement(day, state, getJson, now, priceSwaps);
    // A completed prefix needs only the next disjoint action interval. Retain
    // all known pool assets and unresolved IDs; the top ten of a union is the
    // top ten of its partitions' top tens. Pool totals are refreshed in full.
    state = { ...state, phase: 'health', actionFrom: state.through, poolRows: [],
      tokens: [], token: null, lastTimestamp: null, scanPages: 0, observedAt: null };
  }
  if (state.phase === 'health') {
    const health = await getJson('/health');
    const watermark = Number(health?.lastAggregated?.timestamp);
    if (health?.inSync !== true || !positive(watermark)) throw new Error('Midgard day-detail source is delayed');
    const horizon = options.background ? FINANCIAL_DAY_ROSTER_HORIZON_SECONDS : 300;
    const grace = options.background ? FINANCIAL_DAY_ROSTER_SOURCE_LAG_SECONDS : 0;
    state.through = Math.min(bounds.to, Math.floor(Math.min(watermark, now / 1000 - grace) / horizon) * horizon);
    if (state.through <= bounds.from) {
      const error = new Error(`Waiting for the first indexed ${options.background ? 'fifteen' : 'five'}-minute bucket`);
      if (options.background) error.retryAt = new Date(Math.max(financialDayRosterReadyAt(day, now, state.timeZone), financialDayRefreshAt(now, options))).toISOString();
      throw error;
    }
    if (state.actionFrom && state.through <= state.actionFrom) {
      // A delayed/unchanged watermark must neither regress the old snapshot
      // nor cause another pass over the same action pages.
      if (previous?.phase === 'done') return { state: structuredClone(previous), payload: dayPayload(day, previous, now) };
      throw new Error('Waiting for the next indexed five-minute bucket');
    }
    state.phase = 'earnings';
  } else if (state.phase === 'earnings') {
    const earningsFrom = state.actionFrom || state.from;
    const params = new URLSearchParams(financialDetailHistoryQuery(earningsFrom, state.through));
    const earnings = await getJson(`/history/earnings?${params}`);
    state.pools = [...new Set([...state.pools, ...poolsFromEarnings(earnings, earningsFrom, state.through)])].sort();
    state.runePrices = [...(state.runePrices || []), ...earnings.intervals.filter(row => positive(row.runePriceUSD))
      .map(row => ({ from: Number(row.startTime), to: Number(row.endTime), price: Number(row.runePriceUSD) }))];
    state.phase = options.streamSwaps ? 'pools' : 'actions';
  } else if (state.phase === 'actions') {
    // Midgard rejects timestamp + nextPageToken together. The first request
    // anchors the horizon; subsequent opaque cursors retain it, with local
    // interval checks on every returned action.
    const params = new URLSearchParams({ type: 'swap', limit: '50',
      ...(state.token ? { nextPageToken: state.token } : { timestamp: String(state.through) }) });
    const payload = await getJson(`/actions?${params}`);
    if (!Array.isArray(payload?.actions)) throw new Error('Invalid day swap page');
    let finished = payload.actions.length === 0;
    for (const action of payload.actions) {
      const timestamp = midgardActionTimestampSeconds(action.date);
      if (!(timestamp > 0)) throw new Error('Day swap is missing its timestamp');
      if (state.lastTimestamp && timestamp > state.lastTimestamp) throw new Error('Day swap pages are not descending');
      state.lastTimestamp = timestamp;
      if (timestamp < (state.actionFrom || state.from)) finished = true;
      if (timestamp >= (state.actionFrom || state.from) && timestamp < state.through) {
        for (const pool of action.pools || []) if (/^[A-Z0-9]+\./.test(pool) && !state.pools.includes(pool)) state.pools.push(pool);
      }
    }
    const ranked = await rankedSwaps(payload.actions, state.actionFrom || state.from, state.through, priceSwaps);
    mergeRankedSwaps(state, ranked);
    state.pages++; state.scanPages = (state.scanPages || 0) + 1;
    if (finished) state.phase = 'pools';
    else {
      const token = String(payload.meta?.nextPageToken || '');
      if (!token || state.tokens.includes(token)) throw new Error('Day swap pagination did not advance');
      if (state.scanPages > 10000) throw new Error('Day swap scan exceeded its safety limit');
      state.tokens.push(token); state.token = token;
    }
  } else if (state.phase === 'pools') {
    // Reuse exact cached prefixes before acquiring any missing local pool window.
    if (options.readPools && state.timeZone !== 'UTC') {
      const cached = await options.readPools(state.pools, { from: state.from, through: state.through });
      state.poolRows = [...new Map([...state.poolRows, ...cached].map(row => [row.asset, row])).values()];
    }
    // UTC reads take Pool Analysis's own copy of every pool it tracks.
    const missing = state.pools.filter(pool => !(state.timeZone === 'UTC' && options.trackedPools?.has(pool)) && !state.poolRows.some(row => row.asset === pool));
    if (missing.length) {
      const params = new URLSearchParams({ ...financialDetailHistoryQuery(state.from, state.through), pool: missing[0] });
      state.poolRows.push(financialPoolVolume(await getJson(`/history/swaps?${params}`), state, missing[0]));
    }
    if (missing.length <= 1) { state.phase = 'done'; state.observedAt = new Date(now).toISOString(); }
  }
  const payload = state.phase !== 'done' ? null : dayPayload(day, state, now);
  return { state, payload };
}

/** Exact local windows are sums of UTC-day slices. An intraday boundary needs
 * its exact saved prefix; a day-end needs a sealed source total. No nearby
 * snapshot, fallback day or partial total can substitute for either boundary. */
export async function readFinancialPoolWindow(db, assets, { from, through }) {
  if (!assets.length || through <= from) return [];
  const firstDay = iso(from).slice(0, 10), lastDay = iso(through - 1).slice(0, 10);
  const [{ rows: daily }, { rows: prefixes }] = await Promise.all([
    db.query(`select asset, day::text, volume_rune_e8::text, volume_usd_e2::text, rune_price_usd::text,
      interval_start, interval_end, partial, source, to_jsonb(daily)->>'completed_at' as completed_at
      from pool_analysis_daily daily where asset = any($1::text[]) and day between $2::date and $3::date`, [assets, firstDay, lastDay]),
    db.query(`select asset, bucket_end, volume_rune_e8::text, volume_usd_e2::text,
      to_jsonb(snap)->>'source' as source, to_jsonb(snap)->>'rune_price_usd' as rune_price_usd
      from pool_analysis_intraday_snapshots snap where asset = any($1::text[]) and bucket_end = any($2::timestamptz[])`,
    [assets, [iso(from), iso(through)]])
  ]);
  const days = new Map(daily.map(row => [`${row.asset}:${String(row.day).slice(0, 10)}`, row]));
  const heads = new Map(prefixes.map(row => [`${row.asset}:${new Date(row.bucket_end).getTime() / 1000}`, row]));
  const values = row => row && integer(row.volume_rune_e8) && integer(row.volume_usd_e2)
    ? [BigInt(row.volume_rune_e8), BigInt(row.volume_usd_e2)] : null;
  const totals = [];
  for (const asset of assets) {
    let cursor = from, rune = 0n, usd = 0n, valid = true;
    while (cursor < through) {
      const midnight = Math.floor(cursor / DAY) * DAY, end = Math.min(midnight + DAY, through);
      const startRow = cursor === midnight ? null : heads.get(`${asset}:${cursor}`);
      const startValues = cursor === midnight ? [0n, 0n] : values(startRow);
      const startSource = startRow?.source || 'liquify-midgard-swaps';
      let endValues, endSource, tailPriceUsd = null;
      if (end === midnight + DAY) {
        const row = days.get(`${asset}:${iso(midnight).slice(0, 10)}`);
        endValues = row && !row.partial && row.completed_at && row.source === 'liquify-midgard-swaps'
          && Date.parse(row.interval_start) / 1000 === midnight && Date.parse(row.interval_end) / 1000 === end
          ? values(row) : null;
        endSource = row?.source || 'liquify-midgard-swaps';
        tailPriceUsd = positive(row?.rune_price_usd) ? Number(row.rune_price_usd) : null;
      } else {
        const row = heads.get(`${asset}:${end}`);
        endValues = values(row);
        endSource = row?.source || 'liquify-midgard-swaps';
        tailPriceUsd = positive(row?.rune_price_usd) ? Number(row.rune_price_usd) : null;
      }
      if (!startValues || !endValues || endValues[0] < startValues[0]) { valid = false; break; }
      const tailRune = endValues[0] - startValues[0];
      let tailUsd;
      if (cursor > midnight && startSource !== endSource) {
        // Cross-oracle tail guard: WS block rollups (on-chain rune_price_in_tor)
        // and Midgard sealed days can diverge ~1-1.5% in USD even when RUNE
        // volume matches to 0 e8. Value a negative/zero-RUNE USD diff safely.
        if (tailRune === 0n) tailUsd = 0n;
        else if (endValues[1] >= startValues[1]) tailUsd = endValues[1] - startValues[1];
        else if (tailPriceUsd !== null && Number.isFinite(Number(tailRune) * tailPriceUsd / 1e6)) {
          tailUsd = BigInt(Math.max(0, Math.round(Number(tailRune) * tailPriceUsd / 1e6)));
        } else { valid = false; break; }
      } else {
        if (endValues[1] < startValues[1]) { valid = false; break; }
        tailUsd = endValues[1] - startValues[1];
      }
      rune += tailRune; usd += tailUsd; cursor = end;
    }
    if (valid) totals.push({ asset, volumeRune: Number(rune) / 1e8, volumeUsd: Number(usd) / 100 });
  }
  return totals;
}

/** Prove contiguous, complete, priced WS swap blocks after a 900s cutoff (or
 * from local-day start before the first 900s snapshot) and sum executed-leg
 * volume per pool in one snapshot. Fails closed (null) on any gap or missing price. */
async function readFinancialPoolWsTail(db, { tailStart, cap }) {
  if (typeof db?.query !== 'function' || !Number.isSafeInteger(tailStart) || !Number.isSafeInteger(cap) || cap <= tailStart) {
    return null;
  }
  try {
    const reg = await db.query(
      `select to_regclass('pool_analysis_swap_blocks') as blocks_rel,
              to_regclass('pool_analysis_swap_block_pools') as pools_rel`
    );
    if (!reg?.rows?.[0]?.blocks_rel || !reg?.rows?.[0]?.pools_rel) return null;
    const tailStartNs = (BigInt(tailStart) * NS_PER_SECOND).toString();
    const capNs = (BigInt(cap) * NS_PER_SECOND).toString();
    const { rows } = await db.query(
      `with bounds as (
         select
           (select height from pool_analysis_swap_blocks where block_time_ns < $1::bigint order by height desc limit 1) as prev_height,
           (select height from pool_analysis_swap_blocks where complete and block_time_ns >= $1::bigint and block_time_ns < $2::bigint order by height desc limit 1) as head_height
       ), span as (
         select
           count(*)::int as observed_blocks,
           min(height)::text as first_height,
           max(height)::text as last_height,
           max(block_time_ns)::text as last_block_time_ns,
           count(*) filter (where not complete)::int as incomplete_blocks,
           count(*) filter (where block_time_ns < $1::bigint or block_time_ns >= $2::bigint)::int as out_of_bounds_blocks,
           count(*) filter (where swap_event_count > 0 and (rune_price_usd_e8 is null or rune_price_usd_e8 <= 0))::int as unpriced_swap_blocks
         from pool_analysis_swap_blocks, bounds
         where bounds.prev_height is not null and bounds.head_height is not null
           and height > bounds.prev_height and height <= bounds.head_height
       ), pool_rows as (
         select
           asset,
           coalesce(sum(volume_rune_e8), 0)::text as volume_rune_e8,
           coalesce(sum(volume_usd_e2), 0)::text as volume_usd_e2,
           count(*) filter (where volume_usd_e2 is null)::int as null_usd_rows
         from pool_analysis_swap_block_pools, bounds
         where bounds.prev_height is not null and bounds.head_height is not null
           and height > bounds.prev_height and height <= bounds.head_height
         group by asset
       ), pool_agg as (
         select
           coalesce(sum(null_usd_rows), 0)::int as null_usd_rows,
           coalesce(json_agg(json_build_object(
             'asset', asset,
             'volume_rune_e8', volume_rune_e8,
             'volume_usd_e2', volume_usd_e2
           )), '[]'::json) as pools
         from pool_rows
       )
       select
         bounds.prev_height::text as prev_height,
         bounds.head_height::text as head_height,
         span.observed_blocks,
         span.first_height,
         span.last_height,
         span.last_block_time_ns,
         span.incomplete_blocks,
         span.out_of_bounds_blocks,
         span.unpriced_swap_blocks,
         pool_agg.null_usd_rows,
         pool_agg.pools
       from bounds
       cross join span
       cross join pool_agg`,
      [tailStartNs, capNs]
    );
    const row = rows[0];
    if (!row || row.prev_height == null || row.head_height == null) return null;
    const prevHeight = Number(row.prev_height);
    const headHeight = Number(row.head_height);
    if (!Number.isSafeInteger(prevHeight) || !Number.isSafeInteger(headHeight) || headHeight <= prevHeight) return null;
    const expectedBlocks = headHeight - prevHeight;
    if (Number(row.observed_blocks) !== expectedBlocks) return null;
    if (Number(row.first_height) !== prevHeight + 1 || Number(row.last_height) !== headHeight) return null;
    if (Number(row.incomplete_blocks) !== 0 || Number(row.out_of_bounds_blocks) !== 0
      || Number(row.unpriced_swap_blocks) !== 0 || Number(row.null_usd_rows) !== 0) {
      return null;
    }
    if (!row.last_block_time_ns || !/^\d+$/.test(String(row.last_block_time_ns))) return null;
    const lastBlockMs = Number(BigInt(row.last_block_time_ns) / NS_PER_MS);
    if (!Number.isFinite(lastBlockMs) || lastBlockMs <= 0) return null;
    const pools = (Array.isArray(row.pools) ? row.pools : [])
      .filter(item => item?.asset && integer(item.volume_rune_e8) && integer(item.volume_usd_e2))
      .map(item => ({
        asset: String(item.asset),
        volumeRune: Number(BigInt(item.volume_rune_e8)) / 1e8,
        volumeUsd: Number(BigInt(item.volume_usd_e2)) / 100
      }));
    return {
      throughIso: new Date(lastBlockMs).toISOString(),
      throughSec: Math.min(cap, Math.floor(lastBlockMs / 1000) + 1),
      headHeight,
      expectedBlocks,
      pools
    };
  } catch {
    return null;
  }
}

/** Pool activity is already captured independently of the action scan. Rank
 * every tracked pool at one exact cutoff; never carry an older pool's total
 * into a newer window, or restrict the universe to yesterday's top ten. For
 * open days (cap < to), fold proven contiguous WS tail sums onto the 900s prefix. */
async function financialDayPools(db, bounds, payload, now) {
  const { from, to } = bounds;
  const cap = Math.min(to, Math.floor(now / 1000));
  const isOpenDay = cap < to;
  const firstDay = iso(from).slice(0, 10), lastDay = iso(Math.max(from, cap - 1)).slice(0, 10);
  const { rows: universe } = await db.query(`select asset from pool_analysis_sync_state
      where first_day is null or first_day <= $2::date
    union select asset from pool_analysis_daily where day between $1::date and $2::date`, [firstDay, lastDay]);
  const assets = [...new Set([...universe.map(row => row.asset), ...(payload?.pools || []).map(row => row.asset)])]
    .filter(asset => typeof asset === 'string' && asset).sort();
  let through = to <= cap ? to : null;
  if (assets.length && !through && cap > from) {
    // One indexed latest-prefix probe per asset, bounded to the selected day.
    const { rows: heads } = await db.query(`select tracked.asset, latest.bucket_end
      from unnest($1::text[]) as tracked(asset) cross join lateral (
        select bucket_end from pool_analysis_intraday_snapshots where asset = tracked.asset
          and bucket_end > $2::timestamptz and bucket_end <= $3::timestamptz
        order by bucket_end desc limit 1) latest`, [assets, iso(from), iso(cap)]);
    const { rows: sealed } = await db.query(`select max(interval_end) as through from pool_analysis_daily daily
      where asset = any($1::text[]) and day between $2::date and $3::date
        and not partial and to_jsonb(daily)->>'completed_at' is not null
        and source = 'liquify-midgard-swaps' and interval_start = day::timestamp at time zone 'UTC'
        and interval_end = (day + 1)::timestamp at time zone 'UTC'
        and interval_end > $4::timestamptz and interval_end <= $5::timestamptz`,
    [assets, firstDay, lastDay, iso(from), iso(cap)]);
    const cutoffs = [...heads.map(row => row.bucket_end), sealed[0]?.through]
      .map(value => value && new Date(value).getTime() / 1000).filter(value => Number.isFinite(value) && value > from && value <= cap);
    if (cutoffs.length) through = Math.max(...cutoffs);
  }
  const savedThrough = Date.parse(payload?.through || '') / 1000;
  let preloadedTail = null;
  let effectiveThrough = through;
  if (assets.length && through > from && Number.isFinite(savedThrough) && through < savedThrough && isOpenDay && through < cap) {
    preloadedTail = await readFinancialPoolWsTail(db, { tailStart: through, cap });
    if (preloadedTail) effectiveThrough = preloadedTail.throughSec;
  }
  const canRead = assets.length && through > from && effectiveThrough >= (Number.isFinite(savedThrough) ? savedThrough : 0);
  const rows = canRead ? await readFinancialPoolWindow(db, assets, { from, through }) : [];
  const found = new Set(rows.map(row => row.asset));
  // Retired/untracked pools may only exist in the saved ranking. Reuse those
  // amounts only when both boundaries match exactly, never at an older cutoff.
  if (rows.length && savedThrough === through && (!payload.windowFrom || Date.parse(payload.windowFrom) / 1000 === from)) {
    for (const row of payload.pools || []) if (!found.has(row.asset)
      && Number.isFinite(row.volumeRune) && row.volumeRune >= 0 && Number.isFinite(row.volumeUsd) && row.volumeUsd >= 0) {
      rows.push(row); found.add(row.asset);
    }
  }
  const missingPools = assets.filter(asset => !found.has(asset));
  const missingSet = new Set(missingPools);
  const stale = cutoff => !Number.isFinite(cutoff) || cap - cutoff > 20 * 60;
  if (rows.length) {
    let effectiveThroughIso = iso(through);
    let effectiveThroughSec = through;
    let source = 'pool-analysis-cache';
    if (isOpenDay && through < cap) {
      const tail = preloadedTail ?? await readFinancialPoolWsTail(db, { tailStart: through, cap });
      if (tail) {
        const byAsset = new Map(rows.map(row => [row.asset, { ...row }]));
        for (const tp of tail.pools) {
          if (byAsset.has(tp.asset)) {
            const current = byAsset.get(tp.asset);
            current.volumeRune += tp.volumeRune;
            current.volumeUsd += tp.volumeUsd;
          } else if (!missingSet.has(tp.asset)) {
            byAsset.set(tp.asset, { asset: tp.asset, volumeRune: tp.volumeRune, volumeUsd: tp.volumeUsd });
          }
        }
        rows.length = 0;
        rows.push(...byAsset.values());
        effectiveThroughIso = tail.throughIso;
        effectiveThroughSec = tail.throughSec;
        source = 'pool-analysis-cache+ws-tail';
      }
    }
    return { pools: topPools(rows), poolRanking: {
      from: iso(from), through: effectiveThroughIso, source,
      complete: missingPools.length === 0, missingPools, stale: stale(effectiveThroughSec), fallback: false
    } };
  }
  // Open local day before its first 900s prefix snapshot: prove contiguous WS
  // coverage directly from the local-day start.
  if (isOpenDay && (!through || through <= from) && cap > from) {
    const tail = await readFinancialPoolWsTail(db, { tailStart: from, cap });
    if (tail) {
      return { pools: topPools(tail.pools), poolRanking: {
        from: iso(from), through: tail.throughIso, source: 'pool-analysis-ws-live',
        complete: true, missingPools: [], stale: stale(tail.throughSec), fallback: false
      } };
    }
  }
  // A previously published action-scan ranking covered all its pools at that
  // saved cutoff. Keep it whole instead of mixing it with newer partial rows.
  if (Array.isArray(payload?.pools) && savedThrough > from && savedThrough <= cap) {
    return { pools: topPools(payload.pools), poolRanking: {
      from: iso(from), through: iso(savedThrough), source: 'saved-ranking',
      complete: true, missingPools: [], stale: stale(savedThrough), fallback: true
    } };
  }
  return { pools: [], poolRanking: { from: iso(from), through: null, source: 'unavailable',
    complete: false, missingPools: assets, stale: true, fallback: false } };
}

/**
 * Exact multi-grain pool volume reader for UTC `hour`, `week`, and `month`
 * drill-downs. Preserves strict single-day `readFinancialPoolWindow` semantics
 * for `day`, while allowing:
 * - exact 900s prefix fallback at UTC midnight if a day has not sealed yet
 * - lifespan guards (`first_day` / `last_day`) on multi-day windows so pools
 *   launched or retired mid-week/month are not falsely dropped as missing.
 */
export async function readFinancialPeriodPoolWindow(db, assets, { from, through, period = 'week', now = Date.now() }) {
  if (!assets.length || through <= from) return [];
  const firstDay = iso(from).slice(0, 10), lastDay = iso(through - 1).slice(0, 10);
  const activeHorizonDay = new Date(now - 3 * DAY * 1000).toISOString().slice(0, 10);
  const boundaryInstants = [iso(from), iso(through)];
  // Include the latest UTC midnight boundary so a freshly closed UTC day can
  // fall back to an exact 00:00Z intraday prefix before sealing completes.
  if (period !== 'hour' && through % DAY !== 0) {
    const todayMidnight = Math.floor(through / DAY) * DAY;
    if (todayMidnight > from) boundaryInstants.push(iso(todayMidnight));
  }
  const uniqueInstants = [...new Set(boundaryInstants)];
  const { rows: daily } = await db.query(`select asset, day::text, volume_rune_e8::text, volume_usd_e2::text, rune_price_usd::text,
      interval_start, interval_end, partial, source, to_jsonb(daily)->>'completed_at' as completed_at
      from pool_analysis_daily daily where asset = any($1::text[]) and day between $2::date and $3::date`, [assets, firstDay, lastDay]);
  const { rows: prefixes } = await db.query(`select asset, bucket_end, volume_rune_e8::text, volume_usd_e2::text,
      to_jsonb(snap)->>'source' as source, to_jsonb(snap)->>'rune_price_usd' as rune_price_usd
      from pool_analysis_intraday_snapshots snap where asset = any($1::text[]) and bucket_end = any($2::timestamptz[])`,
  [assets, uniqueInstants]);
  const { rows: syncRows } = await db.query(`select asset, first_day::text as first_day, last_day::text as last_day
      from pool_analysis_sync_state where asset = any($1::text[])`, [assets]).catch(() => ({ rows: [] }));
  const days = new Map(daily.map(row => [`${row.asset}:${String(row.day).slice(0, 10)}`, row]));
  const heads = new Map(prefixes.map(row => [`${row.asset}:${new Date(row.bucket_end).getTime() / 1000}`, row]));
  const syncByAsset = new Map(syncRows.map(row => [row.asset, {
    firstDay: row.first_day ? String(row.first_day).slice(0, 10) : null,
    lastDay: row.last_day ? String(row.last_day).slice(0, 10) : null
  }]));
  const values = row => row && integer(row.volume_rune_e8) && integer(row.volume_usd_e2)
    ? [BigInt(row.volume_rune_e8), BigInt(row.volume_usd_e2)] : null;
  const totals = [];
  for (const asset of assets) {
    const sync = syncByAsset.get(asset);
    let cursor = from, rune = 0n, usd = 0n, valid = true, observedSlice = false;
    while (cursor < through) {
      const midnight = Math.floor(cursor / DAY) * DAY, end = Math.min(midnight + DAY, through);
      const dayKey = iso(midnight).slice(0, 10);
      const beforeLaunch = Boolean(sync?.firstDay && dayKey < sync.firstDay);
      const afterRetire = Boolean(sync?.lastDay && dayKey > sync.lastDay && sync.lastDay < activeHorizonDay);
      if (period !== 'hour' && (beforeLaunch || afterRetire)) {
        cursor = end;
        continue;
      }
      const startRow = cursor === midnight ? null : heads.get(`${asset}:${cursor}`);
      const startValues = cursor === midnight ? [0n, 0n] : values(startRow);
      const startSource = startRow?.source || 'liquify-midgard-swaps';
      let endValues, endSource, tailPriceUsd = null;
      if (end === midnight + DAY) {
        const row = days.get(`${asset}:${dayKey}`);
        const sealed = row && !row.partial && row.completed_at && row.source === 'liquify-midgard-swaps'
          && Date.parse(row.interval_start) / 1000 === midnight && Date.parse(row.interval_end) / 1000 === end
          ? values(row) : null;
        if (sealed) {
          endValues = sealed;
          endSource = row.source || 'liquify-midgard-swaps';
          tailPriceUsd = positive(row.rune_price_usd) ? Number(row.rune_price_usd) : null;
        } else {
          const snap = heads.get(`${asset}:${end}`);
          endValues = values(snap);
          endSource = snap?.source || 'liquify-midgard-swaps';
          tailPriceUsd = positive(snap?.rune_price_usd) ? Number(snap.rune_price_usd) : null;
        }
      } else {
        const row = heads.get(`${asset}:${end}`);
        endValues = values(row);
        endSource = row?.source || 'liquify-midgard-swaps';
        tailPriceUsd = positive(row?.rune_price_usd) ? Number(row.rune_price_usd) : null;
      }
      if (!startValues || !endValues || endValues[0] < startValues[0]) { valid = false; break; }
      const tailRune = endValues[0] - startValues[0];
      let tailUsd;
      if (cursor > midnight && startSource !== endSource) {
        if (tailRune === 0n) tailUsd = 0n;
        else if (endValues[1] >= startValues[1]) tailUsd = endValues[1] - startValues[1];
        else if (tailPriceUsd !== null && Number.isFinite(Number(tailRune) * tailPriceUsd / 1e6)) {
          tailUsd = BigInt(Math.max(0, Math.round(Number(tailRune) * tailPriceUsd / 1e6)));
        } else { valid = false; break; }
      } else {
        if (endValues[1] < startValues[1]) { valid = false; break; }
        tailUsd = endValues[1] - startValues[1];
      }
      rune += tailRune; usd += tailUsd; observedSlice = true; cursor = end;
    }
    if (valid && (observedSlice || period !== 'hour')) {
      totals.push({ asset, volumeRune: Number(rune) / 1e8, volumeUsd: Number(usd) / 100 });
    }
  }
  return totals;
}

async function financialPeriodPools(db, bounds, now) {
  const { from, to, period } = bounds;
  const cap = Math.min(to, Math.floor(now / 1000));
  const isOpenPeriod = cap < to;
  const firstDay = iso(from).slice(0, 10), lastDay = iso(Math.max(from, cap - 1)).slice(0, 10);
  const activeHorizonDay = new Date(now - 3 * DAY * 1000).toISOString().slice(0, 10);
  const { rows: universe } = await db.query(`select asset from pool_analysis_sync_state
      where (first_day is null or first_day <= $2::date)
        and (last_day is null or last_day >= $1::date or last_day >= $3::date)
    union select asset from pool_analysis_daily where day between $1::date and $2::date`,
  [firstDay, lastDay, activeHorizonDay]);
  const assets = [...new Set(universe.map(row => row.asset))]
    .filter(asset => typeof asset === 'string' && asset).sort();
  let through = to <= cap ? to : null;
  if (assets.length && !through && cap > from) {
    const { rows: heads } = await db.query(`select tracked.asset, latest.bucket_end
      from unnest($1::text[]) as tracked(asset) cross join lateral (
        select bucket_end from pool_analysis_intraday_snapshots where asset = tracked.asset
          and bucket_end > $2::timestamptz and bucket_end <= $3::timestamptz
        order by bucket_end desc limit 1) latest`, [assets, iso(from), iso(cap)]);
    const { rows: sealed } = await db.query(`select max(interval_end) as through from pool_analysis_daily daily
      where asset = any($1::text[]) and day between $2::date and $3::date
        and not partial and to_jsonb(daily)->>'completed_at' is not null
        and source = 'liquify-midgard-swaps' and interval_start = day::timestamp at time zone 'UTC'
        and interval_end = (day + 1)::timestamp at time zone 'UTC'
        and interval_end > $4::timestamptz and interval_end <= $5::timestamptz`,
    [assets, firstDay, lastDay, iso(from), iso(cap)]);
    const cutoffs = [...heads.map(row => row.bucket_end), sealed[0]?.through]
      .map(value => value && new Date(value).getTime() / 1000).filter(value => Number.isFinite(value) && value > from && value <= cap);
    if (cutoffs.length) through = Math.max(...cutoffs);
  }
  const rows = assets.length && through > from
    ? await readFinancialPeriodPoolWindow(db, assets, { from, through, period, now })
    : [];
  const found = new Set(rows.map(row => row.asset));
  const missingPools = assets.filter(asset => !found.has(asset));
  const missingSet = new Set(missingPools);
  const stale = cutoff => !Number.isFinite(cutoff) || cap - cutoff > 20 * 60;
  if (rows.length) {
    let effectiveThroughIso = iso(through);
    let effectiveThroughSec = through;
    let source = 'pool-analysis-cache';
    if (isOpenPeriod && through < cap) {
      const tail = await readFinancialPoolWsTail(db, { tailStart: through, cap });
      if (tail) {
        const byAsset = new Map(rows.map(row => [row.asset, { ...row }]));
        for (const tp of tail.pools) {
          if (byAsset.has(tp.asset)) {
            const current = byAsset.get(tp.asset);
            current.volumeRune += tp.volumeRune;
            current.volumeUsd += tp.volumeUsd;
          } else if (!missingSet.has(tp.asset)) {
            byAsset.set(tp.asset, { asset: tp.asset, volumeRune: tp.volumeRune, volumeUsd: tp.volumeUsd });
          }
        }
        rows.length = 0;
        rows.push(...byAsset.values());
        effectiveThroughIso = tail.throughIso;
        effectiveThroughSec = tail.throughSec;
        source = 'pool-analysis-cache+ws-tail';
      }
    }
    return {
      pools: topPools(rows),
      poolRanking: {
        from: iso(from),
        through: effectiveThroughIso,
        source,
        complete: missingPools.length === 0,
        missingPools,
        stale: stale(effectiveThroughSec),
        fallback: false
      }
    };
  }
  // Open period before its first 900s prefix snapshot, or a recently closed
  // hour before its closing 900s snapshot landed: prove contiguous WS blocks.
  if (((isOpenPeriod && (!through || through <= from)) || period === 'hour') && cap > from) {
    const tail = await readFinancialPoolWsTail(db, { tailStart: from, cap });
    if (tail) {
      return {
        pools: topPools(tail.pools),
        poolRanking: {
          from: iso(from),
          through: tail.throughIso,
          source: 'pool-analysis-ws-live',
          complete: true,
          missingPools: [],
          stale: stale(tail.throughSec),
          fallback: false
        }
      };
    }
  }
  return {
    pools: [],
    poolRanking: {
      from: iso(from),
      through: null,
      source: 'unavailable',
      complete: false,
      missingPools: assets,
      stale: true,
      fallback: false
    }
  };
}

async function readFinancialSwapLedgerHead(db) {
  try {
    const { rows = [] } = await db.query('select max(block_time) as head_time from financials_reward_blocks');
    const ms = rows[0]?.head_time ? new Date(rows[0].head_time).getTime() : NaN;
    return Number.isFinite(ms) ? ms : null;
  } catch { return null; }
}

/** A covered day ranks verified stream candidates directly from the finalized
 * block ledger without waiting for or triggering Midgard day-detail scans. */
async function ledgerPayload(db, day, payload, now, bounds, ledgerStart, { wsSwapPricing = false } = {}) {
  if (!financialSwapLedgerCovers(ledgerStart, bounds)) return null;
  const savedThrough = payload?.through ? Date.parse(payload.through) / 1000 : NaN;
  const headMs = await readFinancialSwapLedgerHead(db);
  let throughSec = NaN;
  if (headMs !== null && headMs >= bounds.to * 1000) throughSec = bounds.to;
  else if (headMs !== null && Math.floor(headMs / 1000) + 1 > bounds.from) {
    throughSec = Math.min(bounds.to, Math.max(Math.floor(headMs / 1000) + 1, Number.isFinite(savedThrough) ? savedThrough : 0));
  } else if (Number.isFinite(savedThrough) && savedThrough > bounds.from) {
    throughSec = Math.min(bounds.to, savedThrough);
  }
  if (!Number.isFinite(throughSec) || throughSec <= bounds.from) return null;
  const ledger = await readFinancialSwapLedgerDay(db, { ...bounds, to: throughSec }, now, { wsSwapPricing });
  const pending = ledger.pending.length;
  const base = payload ? { ...payload, through: iso(throughSec), partial: throughSec < bounds.to } : {
    day, timeZone: bounds.timeZone || 'UTC', windowFrom: iso(bounds.from), windowTo: iso(bounds.to),
    runePrices: [], through: iso(throughSec), observedAt: new Date(now).toISOString(),
    partial: throughSec < bounds.to, swaps: [], pools: [],
    swapRankingBasis: 'liquidity-fees-usd', swapSource: 'finalized-block-ledger',
    swapVolumeBasis: 'input-notional-usd', poolVolumeBasis: 'executed-leg-usd', source: 'finalized-block-ledger'
  };
  const merged = { ...base, swapSource: 'finalized-block-ledger', swaps: topSwaps(ledger.swaps), pendingSwaps: pending, unpricedSwaps: ledger.unpriced.length,
    excludedSwaps: [...ledger.pending.map(txId => ({ txId, kind: 'pending' })), ...ledger.unpriced.map(txId => ({ txId, kind: 'unpriced' }))],
    exclusionsIncomplete: false, settlement: { status: pending ? 'pending' : 'complete', checkedAt: ledger.checkedAt,
      nextCheckAt: ledger.nextCheckAt, ...(ledger.deferred ? { deferred: true, deferredReason: ledger.deferredReason } : {}),
      remaining: pending, passCount: 0 } };
  return { ...merged, finalized: financialDaySnapshotFinalized(day, merged, now) };
}

function getDayDetailCache(db) {
  let store = dayDetailCachesByDb.get(db);
  if (!store) {
    store = { cache: new Map(), inflight: new Map() };
    dayDetailCachesByDb.set(db, store);
  }
  return store;
}

export function clearFinancialDayDetailCache(db = null) {
  if (db) {
    dayDetailCachesByDb.delete(db);
  }
}

async function loadFinancialDayUncached(db, day, bounds, { now, wsSwapPricing }) {
  const { from } = bounds;
  const timeZone = bounds.timeZone || 'UTC';
  const { rows } = await db.query(`insert into financials_day_rankings (day, time_zone, background, window_start, window_end)
    values ($1::date, $2, $3, $4::timestamptz, $5::timestamptz)
    on conflict (day, time_zone) do update set requested_at = now()
    returning payload_json, state_json->>'phase' as phase, state_json->>'pages' as pages, last_error, available_at`,
  [day, timeZone, financialLocalDay(now, timeZone) === day, iso(from), iso(bounds.to)]);
  const row = rows[0];
  const ledgerStart = await readFinancialSwapLedgerStart(db);
  const ledger = financialSwapLedgerCovers(ledgerStart, bounds)
    ? await ledgerPayload(db, day, row?.payload_json || null, now, bounds, ledgerStart, {
      wsSwapPricing
    }) : null;
  const payload = ledger || row?.payload_json;
  const complete = financialDaySnapshotComplete(day, payload);
  const settlement = financialDaySettlement(day, payload);
  const working = !complete || settlement?.status === 'pending';
  if (settlement?.status === 'pending' && !ledger) {
    const eligibleAt = Math.max(Date.parse(settlement.nextCheckAt) || 0, new Date(row?.available_at).getTime() || 0);
    if (eligibleAt > now) settlement.nextCheckAt = new Date(eligibleAt).toISOString();
  }
  // Pass only a persisted action-scan payload (row.payload_json) into
  // financialDayPools so a synthetic ledger payload's live swap head does not
  // masquerade as a saved pool-ranking cutoff or empty 'saved-ranking'.
  const poolRanking = await financialDayPools(db, bounds, row?.payload_json || null, now);
  // Scan rows keep the prices used before top-ten truncation. Repricing just
  // the ten saved winners could miss a previously eleventh-ranked transaction.
  // Ledger reads price every candidate before choosing their winners above.
  return { day, timeZone, windowFrom: iso(from), windowTo: iso(bounds.to), ...(payload || {}), ...poolRanking, loading: !payload,
    ...(complete ? { finalized: financialDaySnapshotFinalized(day, payload, now), settlement } : {}),
    refreshing: Boolean(!ledger && payload && !complete && new Date(row.available_at).getTime() <= now),
    retryAt: !ledger && working && row?.last_error ? new Date(row.available_at).toISOString() : null,
    deferred: Boolean(!ledger && working && row?.last_error && new Date(row.available_at).getTime() > now),
    progress: { phase: settlement?.status === 'pending' ? 'settlement' : complete ? 'done' : ledger ? 'live' : row?.phase || (row?.payload_json ? 'done' : 'queued'), pages: ledger ? 0 : Number(row?.pages) || 0 },
    error: !ledger && working ? row?.last_error || '' : '' };
}

export async function readFinancialDay(day, options = {}) {
  const now = options.now?.() ?? Date.now();
  const bounds = financialDetailDay(day, now, options.timeZone || 'UTC');
  const timeZone = bounds.timeZone || 'UTC';
  const db = options.client || await import('../db/pool.js');
  const wsSwapPricing = Boolean(options.wsSwapPricing);
  const isOpenDay = bounds.to > Math.floor(now / 1000);
  const cacheEnabled = options.cache !== false && isOpenDay;
  if (!cacheEnabled) {
    return loadFinancialDayUncached(db, day, bounds, { now, wsSwapPricing });
  }
  const asset = String(options.asset || '').trim().toUpperCase();
  let modelRevision = '';
  if (options.modelRevision !== undefined) {
    modelRevision = String(options.modelRevision ?? '');
  } else if (!options.client || typeof options.getReadModel === 'function') {
    const model = await (options.getReadModel || getReadModel)('financials:all:v1').catch(() => null);
    modelRevision = String(model?.payload?.model_revision || model?.etag || '');
  }
  const ttlMs = Math.max(0, Number(options.cacheTtlMs ?? FINANCIAL_DAY_OPEN_CACHE_TTL_MS));
  const cacheKey = `${day}|${timeZone}|${asset}|${modelRevision}|${wsSwapPricing ? 1 : 0}|${bounds.from}|${bounds.to}`;
  const store = getDayDetailCache(db);
  const cached = store.cache.get(cacheKey);
  if (cached && now < cached.expiresAt) {
    return structuredClone(cached.value);
  }
  if (cached) {
    store.cache.delete(cacheKey);
  }
  const existing = store.inflight.get(cacheKey);
  if (existing) {
    return structuredClone(await existing);
  }
  const work = (async () => {
    const result = await loadFinancialDayUncached(db, day, bounds, { now, wsSwapPricing });
    if (!result.loading && ttlMs > 0) {
      if (store.cache.size >= MAX_DAY_DETAIL_CACHE_ENTRIES) {
        const oldestKey = store.cache.keys().next().value;
        if (oldestKey !== undefined) store.cache.delete(oldestKey);
      }
      store.cache.set(cacheKey, { value: result, expiresAt: now + ttlMs });
    }
    return result;
  })();
  store.inflight.set(cacheKey, work);
  try {
    return structuredClone(await work);
  } finally {
    if (store.inflight.get(cacheKey) === work) {
      store.inflight.delete(cacheKey);
    }
  }
}

function firstFullUtcLedgerDay(ledgerStartMs) {
  if (ledgerStartMs === null || !Number.isFinite(Number(ledgerStartMs))) return null;
  const startSec = Math.ceil(Number(ledgerStartMs) / 1000);
  const alignedSec = Math.ceil(startSec / DAY) * DAY;
  return new Date(alignedSec * 1000).toISOString().slice(0, 10);
}

const previousUtcDay = day => new Date(Date.parse(`${day}T00:00:00Z`) - DAY * 1000).toISOString().slice(0, 10);

/** Whether a stored closed-day swap-ranking rollup can be served without recomputing. */
export function financialLedgerSwapDayStoredState(computedAt, windowEndSeconds, now = Date.now()) {
  const computed = new Date(computedAt).getTime();
  if (!Number.isFinite(computed)) return { usable: false, final: false };
  const final = computed >= windowEndSeconds * 1000 + FINANCIAL_LEDGER_SWAP_DAY_SETTLE_MS;
  return { usable: final || now - computed < FINANCIAL_LEDGER_SWAP_DAY_RECHECK_MS, final };
}

async function computeLedgerSwapSlice(db, sliceBounds, now, { wsSwapPricing = true, limit = FINANCIAL_LEDGER_DAY_TOP_LIMIT } = {}) {
  const ledger = await readFinancialSwapLedgerDay(db, sliceBounds, now, { wsSwapPricing });
  return {
    day: sliceBounds.day,
    windowFrom: iso(sliceBounds.from),
    windowTo: iso(sliceBounds.to),
    swaps: topSwaps(ledger.swaps, limit),
    pendingSwaps: ledger.pending.length,
    unpricedSwaps: ledger.unpriced.length,
    excludedSwaps: [
      ...ledger.pending.map(txId => ({ txId, kind: 'pending' })),
      ...ledger.unpriced.map(txId => ({ txId, kind: 'unpriced' }))
    ],
    checkedAt: ledger.checkedAt,
    nextCheckAt: ledger.nextCheckAt,
    ...(ledger.deferred ? { deferred: true, deferredReason: ledger.deferredReason } : {}),
    observedAt: new Date(now).toISOString()
  };
}

async function readStoredLedgerSwapDay(db, day, bounds, now) {
  try {
    const { rows = [] } = await db.query(`select payload_json, computed_at from financials_ledger_swap_days
      where day = $1::date and window_start = $2::timestamptz and window_end = $3::timestamptz`,
    [day, iso(bounds.from), iso(bounds.to)]);
    const row = rows[0];
    if (!row?.payload_json) return null;
    const state = financialLedgerSwapDayStoredState(row.computed_at, bounds.to, now);
    return state.usable ? { ...row.payload_json, stored: true, final: state.final } : null;
  } catch { return null; }
}

async function storeLedgerSwapDay(db, day, bounds, payload, now) {
  try {
    await db.query(`insert into financials_ledger_swap_days (day, window_start, window_end, payload_json, computed_at)
      values ($1::date, $2::timestamptz, $3::timestamptz, $4::jsonb, $5::timestamptz)
      on conflict (day) do update set window_start = excluded.window_start, window_end = excluded.window_end,
        payload_json = excluded.payload_json, computed_at = excluded.computed_at`,
    [day, iso(bounds.from), iso(bounds.to), JSON.stringify(payload), new Date(now).toISOString()]);
    return true;
  } catch { return false; }
}

async function readClosedLedgerSwapDay(db, day, bounds, now, { wsSwapPricing = true } = {}) {
  const stored = await readStoredLedgerSwapDay(db, day, bounds, now);
  if (stored) return stored;
  const payload = await computeLedgerSwapSlice(db, bounds, now, { wsSwapPricing, limit: FINANCIAL_LEDGER_DAY_TOP_LIMIT });
  const saved = await storeLedgerSwapDay(db, day, bounds, payload, now);
  return { ...payload, stored: saved, final: financialLedgerSwapDayStoredState(now, bounds.to, now).final };
}

function mergeLedgerSwapSlices(slices, { bounds, throughSec, now, coverage, allClosedFinal }) {
  const allSwaps = [];
  for (const slice of slices) {
    if (Array.isArray(slice?.swaps)) allSwaps.push(...slice.swaps);
  }
  const swaps = topSwaps(allSwaps, 10);
  const settledIds = new Set(allSwaps.map(row => row.txId));
  const exclusionsByKey = new Map();
  let extraPending = 0;
  let extraUnpriced = 0;
  let latestCheckedMs = -Infinity;
  let earliestNextMs = Infinity;
  let deferred = false;
  let deferredReason = null;

  for (const slice of slices) {
    const listed = Array.isArray(slice?.excludedSwaps) ? slice.excludedSwaps : [];
    let listedPending = 0;
    let listedUnpriced = 0;
    for (const item of listed) {
      if (!item?.txId || settledIds.has(item.txId)) continue;
      const kind = item.kind === 'pending' ? 'pending' : item.kind === 'unpriced' ? 'unpriced' : null;
      if (!kind) continue;
      if (kind === 'pending') listedPending++;
      else listedUnpriced++;
      exclusionsByKey.set(`${kind}:${item.txId}`, { txId: item.txId, kind });
    }
    extraPending += Math.max(0, (Number(slice?.pendingSwaps) || 0) - listedPending);
    extraUnpriced += Math.max(0, (Number(slice?.unpricedSwaps) || 0) - listedUnpriced);
    const checkedMs = slice?.checkedAt ? Date.parse(slice.checkedAt) : NaN;
    if (Number.isFinite(checkedMs) && checkedMs > latestCheckedMs) latestCheckedMs = checkedMs;
    const nextMs = slice?.nextCheckAt ? Date.parse(slice.nextCheckAt) : NaN;
    if (Number.isFinite(nextMs) && nextMs < earliestNextMs) earliestNextMs = nextMs;
    if (slice?.deferred) {
      deferred = true;
      deferredReason ||= slice.deferredReason || null;
    }
  }

  const excludedSwaps = [...exclusionsByKey.values()];
  const pendingSwaps = excludedSwaps.filter(item => item.kind === 'pending').length + extraPending;
  const unpricedSwaps = excludedSwaps.filter(item => item.kind === 'unpriced').length + extraUnpriced;
  const partial = throughSec < bounds.to;
  const finalized = !partial && !unpricedSwaps && !pendingSwaps && allClosedFinal
    && now / 1000 >= bounds.to + 2 * DAY;

  return {
    period: bounds.period,
    start: bounds.start,
    day: bounds.day,
    endDay: bounds.endDay,
    timeZone: 'UTC',
    windowFrom: iso(bounds.from),
    windowTo: iso(bounds.to),
    through: iso(throughSec),
    observedAt: new Date(now).toISOString(),
    partial,
    finalized,
    swapAvailability: 'tracked',
    ...(coverage.status === 'partial-tracking'
      ? { partialCoverage: true, coverageFrom: coverage.coverageFrom }
      : {}),
    swaps,
    pendingSwaps,
    unpricedSwaps,
    excludedSwaps,
    exclusionsIncomplete: false,
    settlement: {
      status: pendingSwaps ? 'pending' : 'complete',
      checkedAt: Number.isFinite(latestCheckedMs) ? new Date(latestCheckedMs).toISOString() : null,
      nextCheckAt: pendingSwaps && Number.isFinite(earliestNextMs) ? new Date(earliestNextMs).toISOString() : null,
      ...(deferred ? { deferred: true, deferredReason } : {}),
      remaining: pendingSwaps,
      passCount: 0
    },
    swapRankingBasis: 'liquidity-fees-usd',
    swapSource: 'finalized-block-ledger',
    swapVolumeBasis: 'input-notional-usd',
    poolVolumeBasis: 'executed-leg-usd',
    source: 'finalized-block-ledger',
    loading: false,
    refreshing: false,
    retryAt: null,
    deferred: false,
    progress: { phase: pendingSwaps ? 'settlement' : partial ? 'live' : 'done', pages: 0 },
    error: ''
  };
}

async function loadFinancialPeriodUncached(db, bounds, { now, wsSwapPricing }) {
  const poolRanking = await financialPeriodPools(db, bounds, now);
  const ledgerStart = await readFinancialSwapLedgerStart(db);
  const coverage = periodLedgerCoverage(ledgerStart, bounds);
  const nowSec = Math.floor(now / 1000);

  if (coverage.status === 'before-tracking') {
    const partial = bounds.to * 1000 > now;
    return {
      period: bounds.period,
      start: bounds.start,
      day: bounds.day,
      endDay: bounds.endDay,
      timeZone: 'UTC',
      windowFrom: iso(bounds.from),
      windowTo: iso(bounds.to),
      through: poolRanking.poolRanking?.through || iso(Math.min(bounds.to, nowSec)),
      observedAt: new Date(now).toISOString(),
      partial,
      finalized: !partial,
      swapAvailability: 'before-tracking',
      trackingSince: ledgerStart === null ? null : new Date(ledgerStart).toISOString(),
      swaps: [],
      pendingSwaps: 0,
      unpricedSwaps: 0,
      excludedSwaps: [],
      exclusionsIncomplete: false,
      settlement: null,
      swapRankingBasis: 'liquidity-fees-usd',
      swapSource: 'finalized-block-ledger',
      swapVolumeBasis: 'input-notional-usd',
      poolVolumeBasis: 'executed-leg-usd',
      source: 'pool-analysis-cache',
      ...poolRanking,
      loading: false,
      refreshing: false,
      retryAt: null,
      deferred: false,
      progress: { phase: 'done', pages: 0 },
      error: ''
    };
  }

  const headMs = await readFinancialSwapLedgerHead(db);

  if (bounds.period === 'hour') {
    let throughSec;
    if (headMs !== null && headMs >= bounds.to * 1000) throughSec = bounds.to;
    else if (headMs !== null && Math.floor(headMs / 1000) + 1 > bounds.from) {
      throughSec = Math.min(bounds.to, Math.floor(headMs / 1000) + 1);
    } else if (headMs === null && bounds.to * 1000 <= now) {
      throughSec = bounds.to;
    } else {
      throughSec = Math.min(bounds.to, Math.max(bounds.from, nowSec));
    }
    const slice = throughSec > bounds.from
      ? await computeLedgerSwapSlice(db, { day: bounds.day, from: bounds.from, to: throughSec }, now, { wsSwapPricing, limit: 10 })
      : null;
    const swapPayload = mergeLedgerSwapSlices(slice ? [slice] : [], {
      bounds, throughSec, now, coverage, allClosedFinal: throughSec === bounds.to
    });
    return { ...swapPayload, ...poolRanking };
  }

  // Multi-day UTC week/month: compose stored daily ledger rollups + live today
  // (plus any partial first ledger day slice) with zero full-month scans.
  const closedFullDays = [];
  const liveSlices = [];
  for (const day of coverage.trackedDays) {
    const dayFrom = Math.floor(Date.parse(`${day}T00:00:00Z`) / 1000);
    const dayTo = dayFrom + DAY;
    if (dayFrom > nowSec) continue;
    if (dayFrom < coverage.trackedFrom) {
      const sliceTo = Math.min(dayTo, bounds.to, headMs !== null ? Math.floor(headMs / 1000) + 1 : nowSec);
      if (sliceTo > coverage.trackedFrom) {
        liveSlices.push({ day, from: coverage.trackedFrom, to: sliceTo });
      }
    } else if (dayTo <= nowSec && (headMs === null || headMs >= dayTo * 1000)) {
      closedFullDays.push({ day, from: dayFrom, to: dayTo });
    } else {
      const sliceTo = Math.min(dayTo, bounds.to, headMs !== null ? Math.floor(headMs / 1000) + 1 : nowSec);
      if (sliceTo > dayFrom) {
        liveSlices.push({ day, from: dayFrom, to: sliceTo });
      }
    }
  }

  const storedByDay = new Map();
  if (closedFullDays.length) {
    try {
      const { rows = [] } = await db.query(
        `select day::text as day, window_start, window_end, payload_json, computed_at
           from financials_ledger_swap_days
          where day = any($1::date[])`,
        [closedFullDays.map(item => item.day)]
      );
      for (const row of rows) {
        if (!row?.payload_json) continue;
        const dayBounds = closedFullDays.find(item => item.day === row.day);
        if (!dayBounds) continue;
        const startMatch = new Date(row.window_start).getTime() === dayBounds.from * 1000;
        const endMatch = new Date(row.window_end).getTime() === dayBounds.to * 1000;
        if (!startMatch || !endMatch) continue;
        const state = financialLedgerSwapDayStoredState(row.computed_at, dayBounds.to, now);
        if (state.usable) storedByDay.set(row.day, { ...row.payload_json, stored: true, final: state.final });
      }
    } catch { /* fall back to computing missing days directly */ }
  }

  const slices = [];
  let allClosedFinal = true;
  for (const dayBounds of closedFullDays) {
    const hit = storedByDay.get(dayBounds.day);
    if (hit) {
      slices.push(hit);
      if (hit.final !== true) allClosedFinal = false;
      continue;
    }
    const computed = await readClosedLedgerSwapDay(db, dayBounds.day, dayBounds, now, { wsSwapPricing });
    slices.push(computed);
    if (computed.final !== true) allClosedFinal = false;
  }
  for (const sliceBounds of liveSlices) {
    slices.push(await computeLedgerSwapSlice(db, sliceBounds, now, { wsSwapPricing, limit: FINANCIAL_LEDGER_DAY_TOP_LIMIT }));
  }

  let throughSec;
  if (bounds.to * 1000 <= now && (headMs === null || headMs >= bounds.to * 1000)) {
    throughSec = bounds.to;
  } else if (headMs !== null) {
    throughSec = Math.min(bounds.to, Math.max(bounds.from, Math.floor(headMs / 1000) + 1));
  } else {
    throughSec = Math.min(bounds.to, Math.max(bounds.from, nowSec));
  }
  const swapPayload = mergeLedgerSwapSlices(slices, { bounds, throughSec, now, coverage, allClosedFinal });
  return { ...swapPayload, ...poolRanking };
}

/**
 * Multi-grain Financials drill-down reader:
 * - `day`: delegates to `readFinancialDay` (local timezone, backwards-compatible).
 * - `hour`: exact UTC clock hour from the swap ledger + 900s Pool Analysis prefixes/WS tail.
 * - `week` / `month`: UTC Mon–Sun / calendar month from stored daily swap-ledger
 *   rollups (tracked ledger era onward) and complete Pool Analysis daily history.
 */
export async function readFinancialPeriod(period, start, options = {}) {
  const normalized = String(period || 'day').trim().toLowerCase();
  if (normalized === 'day') return readFinancialDay(start, options);
  const now = options.now?.() ?? Date.now();
  const bounds = financialPeriodWindow(normalized, start, now, 'UTC');
  const db = options.client || await import('../db/pool.js');
  const wsSwapPricing = options.wsSwapPricing ?? true;
  const isOpen = bounds.to * 1000 > now;
  if (options.cache === false) {
    return loadFinancialPeriodUncached(db, bounds, { now, wsSwapPricing });
  }
  let modelRevision = '';
  if (isOpen) {
    if (options.modelRevision !== undefined) {
      modelRevision = String(options.modelRevision ?? '');
    } else if (!options.client || typeof options.getReadModel === 'function') {
      const model = await (options.getReadModel || getReadModel)('financials:all:v1').catch(() => null);
      modelRevision = String(model?.payload?.model_revision || model?.etag || '');
    }
  }
  const ttlMs = Math.max(0, Number(options.cacheTtlMs ?? (isOpen ? FINANCIAL_PERIOD_OPEN_CACHE_TTL_MS : FINANCIAL_PERIOD_CLOSED_CACHE_TTL_MS)));
  const cacheKey = `period|${bounds.period}|${bounds.start}|${modelRevision}|${wsSwapPricing ? 1 : 0}|${bounds.from}|${bounds.to}`;
  const store = getDayDetailCache(db);
  const cached = store.cache.get(cacheKey);
  if (cached && now < cached.expiresAt) return structuredClone(cached.value);
  if (cached) store.cache.delete(cacheKey);
  const existing = store.inflight.get(cacheKey);
  if (existing) return structuredClone(await existing);
  const work = (async () => {
    const result = await loadFinancialPeriodUncached(db, bounds, { now, wsSwapPricing });
    if (ttlMs > 0) {
      if (store.cache.size >= MAX_DAY_DETAIL_CACHE_ENTRIES) {
        const oldestKey = store.cache.keys().next().value;
        if (oldestKey !== undefined) store.cache.delete(oldestKey);
      }
      store.cache.set(cacheKey, { value: result, expiresAt: now + ttlMs });
    }
    return result;
  })();
  store.inflight.set(cacheKey, work);
  try {
    return structuredClone(await work);
  } finally {
    if (store.inflight.get(cacheKey) === work) {
      store.inflight.delete(cacheKey);
    }
  }
}

/**
 * Provider-free collector step that backfills and settles per-UTC-day Top-15
 * ledger swap rankings in `financials_ledger_swap_days` so weekly and monthly
 * drill-downs compose in milliseconds without rescanning raw swap candidates.
 */
export async function refreshFinancialLedgerSwapDays(client, options = {}) {
  if (options.signal?.aborted) return { computed: 0 };
  const now = options.now?.() ?? Date.now();
  const limit = Math.max(1, Math.min(8, Number(options.limit) || 4));
  const wsSwapPricing = options.wsSwapPricing ?? true;
  const targets = new Set();
  let headMs = null;
  try {
    const ledgerStart = await readFinancialSwapLedgerStart(client);
    const firstUtcDay = firstFullUtcLedgerDay(ledgerStart);
    const yesterdayUtc = previousUtcDay(financialLocalDay(now, 'UTC'));
    if (!firstUtcDay || firstUtcDay > yesterdayUtc) return { computed: 0 };
    headMs = await readFinancialSwapLedgerHead(client);
    targets.add(yesterdayUtc);
    const pending = await client.query(
      `select day::text as day from financials_ledger_swap_days
        where computed_at < window_end + interval '24 hours'
          and computed_at < $1::timestamptz - interval '1 hour'
        order by window_end desc limit $2`,
      [new Date(now).toISOString(), limit]
    );
    for (const row of pending.rows) targets.add(row.day);

    const existing = await client.query(
      `select day::text as day from financials_ledger_swap_days
        where day between $1::date and $2::date`,
      [firstUtcDay, yesterdayUtc]
    );
    const have = new Set(existing.rows.map(row => row.day));
    let cursorMs = Date.parse(`${yesterdayUtc}T00:00:00Z`);
    const minMs = Date.parse(`${firstUtcDay}T00:00:00Z`);
    let queuedBackfill = 0;
    while (cursorMs >= minMs && queuedBackfill < limit) {
      const day = new Date(cursorMs).toISOString().slice(0, 10);
      if (!have.has(day)) {
        targets.add(day);
        queuedBackfill++;
      }
      cursorMs -= DAY * 1000;
    }
  } catch { return { computed: 0 }; }

  let computed = 0;
  for (const day of targets) {
    if (computed >= limit || options.signal?.aborted) break;
    try {
      const bounds = financialDetailDay(day, now, 'UTC');
      if (bounds.to * 1000 > now) continue;
      if (headMs !== null && headMs < bounds.to * 1000) continue;
      if (await readStoredLedgerSwapDay(client, day, bounds, now)) continue;
      const result = await readClosedLedgerSwapDay(client, day, bounds, now, { wsSwapPricing });
      if (result.stored) computed++;
    } catch { /* one bad day must not block other days */ }
  }
  return { computed };
}

// Eligibility examines retained IDs, never a bare count. CASE protects older
// count-only rows and malformed/non-array JSON without reviving day-wide scans.
const retainedPendingSql = `exists (select 1 from jsonb_array_elements(case
  when jsonb_typeof(payload_json->'excludedSwaps') = 'array' then payload_json->'excludedSwaps' else '[]'::jsonb end) excluded
  where excluded->>'kind' = 'pending' and jsonb_typeof(excluded->'txId') = 'string' and length(btrim(excluded->>'txId')) > 0)`;
const incompleteDaySql = `(payload_json is null or (payload_json->>'through')::timestamptz <
  coalesce(window_end, (payload_json->>'windowTo')::timestamptz, ((day + 1)::timestamp at time zone time_zone)))`;
const settlementDueSql = `(${retainedPendingSql} and coalesce((payload_json->'settlement'->>'nextCheckAt')::timestamptz, '-infinity'::timestamptz) <= $2::timestamptz)`;

export async function refreshFinancialDayQueue(client, options = {}) {
  if (options.signal?.aborted) return;
  const now = options.now?.() ?? Date.now();
  const today = new Date(now).toISOString().slice(0, 10);
  const ledgerStart = await readFinancialSwapLedgerStart(client);
  const todayCovered = financialSwapLedgerCovers(ledgerStart, financialDetailDay(today, now, 'UTC'));
  // UTC stays maintained without a viewer for pre-ledger days. Once the
  // finalized-block swap ledger covers a day, reads derive swaps from Postgres
  // and pools from Pool Analysis directly with zero Midgard day-detail calls.
  if (!todayCovered) {
    await client.query(`insert into financials_day_rankings (day, time_zone, background, available_at)
      select $1::date, 'UTC', true, $2::timestamptz
      union all select day, time_zone, true, available_at from financials_day_rankings
        where not background and ((day = ($3::timestamptz at time zone time_zone)::date - 1 and ${incompleteDaySql})
          or (not ${incompleteDaySql} and ${retainedPendingSql}))
      on conflict (day, time_zone) do update set background = true where not financials_day_rankings.background`,
    [today, new Date(financialDayRosterReadyAt(today, now)).toISOString(), new Date(now).toISOString()]);
  } else {
    await client.query(`update financials_day_rankings set background = true
      where not background and ((day = ($1::timestamptz at time zone time_zone)::date - 1 and ${incompleteDaySql})
        or (not ${incompleteDaySql} and ${retainedPendingSql}))
        and coalesce(window_start, day::timestamp at time zone time_zone) < $2::timestamptz`,
    [new Date(now).toISOString(), new Date(ledgerStart).toISOString()]);
  }
  const { rows } = await client.query(`select day::text, time_zone, state_json, payload_json, requested_at, background from (
      select *, row_number() over (partition by case when not ${incompleteDaySql} then 3
        when background and day = case when time_zone = 'UTC' then $1::date
          else ($2::timestamptz at time zone time_zone)::date end then 0 when background then 1 else 2 end
        order by last_worked_at nulls first, available_at, requested_at, day, time_zone) as lane_rank
      from financials_day_rankings where available_at <= $2::timestamptz
        and (background or requested_at > $2::timestamptz - interval '2 minutes')
        and (${incompleteDaySql} or ${settlementDueSql})
        and ($3::timestamptz is null or coalesce(window_start, day::timestamp at time zone time_zone) < $3::timestamptz)
    ) candidates where lane_rank = 1
    order by last_worked_at nulls first, available_at, requested_at, day, time_zone limit 4`,
  [today, new Date(now).toISOString(), ledgerStart === null ? null : new Date(ledgerStart).toISOString()]);
  const jobs = rows.filter(row => {
    const tz = row.time_zone || 'UTC';
    if (ledgerStart !== null && financialSwapLedgerCovers(ledgerStart, financialDetailDay(row.day, now, tz))) return false;
    return financialDayNeedsWork(row.day, row.payload_json, now);
  }).map(row => ({
    ...row, timeZone: row.time_zone || 'UTC', requestedAt: row.requested_at ? new Date(row.requested_at).getTime() : now,
    state: row.state_json || financialDayStateFromSnapshot(row.day, row.payload_json, now)
  }));
  const trackedPools = jobs.length ? new Set((await client.query('select asset from pool_analysis_sync_state')).rows
    .map(row => row.asset).filter(Boolean)) : undefined;
  const maxRequests = Math.max(1, Math.min(10, Number(options.maxRequests) || 10));
  let requests = 0;
  while (jobs.length && requests < maxRequests && !options.signal?.aborted) {
    const job = jobs.shift();
    const clock = options.now?.() ?? Date.now();
    if (job.background && financialDayRosterReadyAt(job.day, clock, job.timeZone) > clock) continue;
    if (!job.background && clock - job.requestedAt >= FINANCIAL_DAY_VISITOR_LEASE_MS) continue;
    requests++;
    try {
      const bounds = financialDetailDay(job.day, clock, job.timeZone);
      const result = await advanceFinancialDay(job.day, job.state, options.getJson, clock,
        { background: job.background, timeZone: job.timeZone, trackedPools,
          priceSwaps: (swaps, window) => priceFinancialSwapRows(client, swaps, window),
          readPools: (assets, window) => readFinancialPoolWindow(client, assets, window),
          streamSwaps: financialSwapLedgerCovers(ledgerStart, bounds) });
      const savedAt = options.now?.() ?? Date.now();
      const availableAt = financialDayNextWorkAt(job.day, result.payload, savedAt, { background: job.background }) ?? savedAt;
      const saved = await client.query(`update financials_day_rankings set state_json = $2::jsonb,
        payload_json = coalesce($3::jsonb, payload_json), updated_at = $5::timestamptz, last_error = null,
        available_at = $4::timestamptz, last_worked_at = $5::timestamptz where day = $1::date and time_zone = $6 returning requested_at`,
      [job.day, JSON.stringify(result.state), result.payload ? JSON.stringify(result.payload) : null,
        new Date(availableAt).toISOString(), new Date(savedAt).toISOString(), job.timeZone]);
      job.state = result.state;
      if (saved.rows[0]?.requested_at) job.requestedAt = new Date(saved.rows[0].requested_at).getTime();
      if (!result.payload || (financialDaySnapshotComplete(job.day, result.payload)
        && financialDayNeedsWork(job.day, result.payload, savedAt))) jobs.push(job);
    } catch (error) {
      if (options.signal?.aborted) return;
      const failedAt = options.now?.() ?? Date.now();
      const retryAt = financialDayRetryAt(error, failedAt);
      await client.query(`update financials_day_rankings set last_error = $2, available_at = $3::timestamptz,
        last_worked_at = $4::timestamptz where day = $1::date and time_zone = $5`,
      [job.day, error.message, new Date(retryAt).toISOString(), new Date(failedAt).toISOString(), job.timeZone]);
      if (error.code === 'MIDGARD_BUDGET_DEFERRED' || error.skipProvider) return;
    }
  }
}
