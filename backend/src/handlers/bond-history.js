import { backfillOperatorFees } from '../shared/bond-operator-fees.js';
import { backfillBondSlashes } from '../shared/bond-slashes.js';
import { getClient, query } from '../db/pool.js';
import { upsertRows } from '../db/sql.js';
import { error, isValidThorAddress, json } from '../lib/http.js';
import {
  hasBondHistoryValue,
  isBondHistoryRowFreshForNodes,
  isPoisonedBondHistoryRow,
  isTransientHistoricalFetchError,
  normalizeBondNodeAddresses
} from '../shared/bond-history.js';
import {
  enqueueBondHistoryRefresh,
  getBondHistoryRefreshState,
  isColdHistoricalEnqueueAllowed
} from '../shared/bond-history-refresh-queue.js';
import { fetchStockPrices } from '../shared/stock-prices.js';
import { fetchCachedCurrencyRates } from '../shared/currency-rates.js';
import {
  coreSnapshotValue,
  getThorNodeCoreSnapshot,
  isThorNodeCoreFieldUsable,
  isThorNodeCoreSnapshotStale
} from '../shared/thornode-core-snapshot.js';
import { fetchChurns, fetchNodes } from '../shared/thornode.js';
import { processChurn, scanBondActionWindow } from '../shared/bond-history-acquisition.js';

const BOND_HISTORY_SCOPE_CURRENT = 'current';
const BOND_HISTORY_SCOPE_HISTORICAL = 'historical';
const BOND_HISTORY_SCOPE_LEGACY = 'legacy';
export const BOND_TX_EVENT_SYNC_TTL_MS = 24 * 60 * 60 * 1000;
export const MAX_CHURNS_PER_PASS = 20;

function findCurrentNodeAddresses(nodes, bondAddress) {
  const target = String(bondAddress || '').toLowerCase();
  const nodeAddresses = [];

  for (const node of nodes || []) {
    const provider = (node?.bond_providers?.providers || []).find((candidate) => (
      String(candidate?.bond_address || '').toLowerCase() === target
    ));
    if (provider && Number(provider.bond || 0) > 1e8 && node?.node_address) {
      nodeAddresses.push(String(node.node_address));
    }
  }

  return normalizeBondNodeAddresses(nodeAddresses);
}

async function getFreshCoreNodes(getCoreSnapshot = getThorNodeCoreSnapshot) {
  const core = await getCoreSnapshot({ allowStale: true }).catch(() => null);
  const usable = !isThorNodeCoreSnapshotStale(core, ['nodes']) || isThorNodeCoreFieldUsable(core, 'nodes');
  const nodes = usable ? coreSnapshotValue(core, 'nodes') : null;
  return Array.isArray(nodes) && nodes.length > 0 ? nodes : null;
}

async function currentNodes() {
  const nodes = await getFreshCoreNodes();
  return Array.isArray(nodes) ? nodes : fetchNodes();
}

export async function currentChurns(options = {}) {
  const getCore = options.getCoreSnapshot || getThorNodeCoreSnapshot;
  const core = await getCore({ allowStale: true }).catch(() => null);
  const usable = !isThorNodeCoreSnapshotStale(core, ['churns']) || isThorNodeCoreFieldUsable(core, 'churns');
  const churns = usable ? coreSnapshotValue(core, 'churns') : null;
  if (Array.isArray(churns) && churns.length > 0) {
    return churns;
  }
  return (options.fetchChurns || fetchChurns)();
}

function latestChurnTimestampMsFromCore(core) {
  const churns = coreSnapshotValue(core, 'churns');
  if (!Array.isArray(churns) || churns.length === 0) return 0;
  let maxMs = 0;
  for (const churn of churns) {
    const raw = Number(churn?.date || 0);
    if (!Number.isFinite(raw) || raw <= 0) continue;
    const ms = raw > 1e15
      ? Math.floor(raw / 1e6)
      : raw > 1e12
        ? Math.floor(raw)
        : Math.floor(raw * 1000);
    if (ms > maxMs) maxMs = ms;
  }
  return maxMs;
}

async function getCurrentNodeAddresses(bondAddress) {
  const nodes = await currentNodes();
  return findCurrentNodeAddresses(nodes, bondAddress);
}

function normalizeBondTxEvent(bondAddress, action) {
  const actionHeight = Number(action?.height);
  const txId = String(action?.in?.[0]?.txID || action?.out?.[0]?.txID || '');
  const nodeAddress = String(
    action?.metadata?.bond?.nodeAddress
    || action?.metadata?.rebond?.nodeAddress
    || ''
  );
  if (!txId || !Number.isFinite(actionHeight) || actionHeight <= 0) {
    return null;
  }

  return {
    bond_address: bondAddress,
    tx_id: txId,
    action_height: Math.trunc(actionHeight),
    node_address: nodeAddress.startsWith('thor1') ? nodeAddress : '',
    action_type: String(action?.type || 'bond'),
    raw_action: action || {},
    updated_at: new Date().toISOString()
  };
}

async function loadBondTxEvents(bondAddress, client) {
  const { rows } = await (client ? client.query.bind(client) : query)(
    `select bond_address, tx_id, action_height, node_address, action_type, raw_action
     from bond_tx_events
     where bond_address = $1
     order by action_height asc`,
    [bondAddress]
  );

  return rows || [];
}

async function loadBondTxEventSyncState(bondAddress, client) {
  const { rows } = await (client ? client.query.bind(client) : query)(
    `select synced_at, complete, error, midgard_scanned_through, midgard_source_key, midgard_scan_json, dune_seeded_at, includes_unbonds
     from bond_tx_event_sync_state
     where bond_address = $1
     limit 1`,
    [bondAddress]
  );

  return rows[0] || null;
}

export function isFreshBondTxSync(syncState, options = {}) {
  const nowMs = Number(options.nowMs ?? Date.now());
  const syncedAtMs = Date.parse(String(syncState?.synced_at || ''));
  const age = nowMs - syncedAtMs;
  if (!Number.isFinite(syncedAtMs) || age < 0) return false;
  if (syncState?.includes_unbonds === false) return false;
  if (!syncState?.complete) return age < 30_000;
  const latestChurnTimestampMs = Number(options.latestChurnTimestampMs || 0);
  if (latestChurnTimestampMs > 0 && latestChurnTimestampMs > syncedAtMs) {
    return false;
  }
  return age < BOND_TX_EVENT_SYNC_TTL_MS;
}

async function saveBondTxEventSyncState(client, bondAddress, payload) {
  await client.query(
    `insert into bond_tx_event_sync_state as current (
       bond_address, synced_at, complete, error, midgard_scanned_through,
       midgard_source_key, midgard_scan_json, dune_seeded_at, includes_unbonds
     ) values ($1, now(), $2, $3, $4, $5, $6::jsonb, $7, $8)
     on conflict (bond_address) do update set
       synced_at = excluded.synced_at, complete = excluded.complete, error = excluded.error,
       midgard_scanned_through = coalesce(excluded.midgard_scanned_through, current.midgard_scanned_through),
       midgard_source_key = coalesce(excluded.midgard_source_key, current.midgard_source_key),
       midgard_scan_json = excluded.midgard_scan_json,
       dune_seeded_at = coalesce(excluded.dune_seeded_at, current.dune_seeded_at),
       includes_unbonds = current.includes_unbonds or excluded.includes_unbonds`,
    [bondAddress, Boolean(payload.complete), payload.error || '',
      payload.coveredThrough ? new Date(payload.coveredThrough * 1000).toISOString() : null,
      payload.coveredThrough ? payload.sourceKey : null, JSON.stringify(payload.progress || {}),
      payload.duneSeededAt || null, Boolean(payload.complete && payload.includesUnbonds)]
  );
}

async function scanAndCacheBondTxEvents(bondAddress, latestChurnTimestampMs = 0) {
  const client = await getClient();
  const lockKey = `bond-actions:${bondAddress}`;
  try {
    await client.query('select pg_advisory_lock(hashtextextended($1, 0))', [lockKey]);
    const previous = await loadBondTxEventSyncState(bondAddress, client);
    // Both scope queues can reach this lane together; recheck after the lock.
    if (isFreshBondTxSync(previous, { latestChurnTimestampMs })) return {
      events: await loadBondTxEvents(bondAddress, client),
      complete: Boolean(previous.complete),
      includesUnbonds: Boolean(previous.includes_unbonds),
      error: previous.error || ''
    };
    const rescanForUnbonds = previous?.includes_unbonds === false;
    const rows = [];
    let scan;
    try {
      scan = await scanBondActionWindow(bondAddress, {
        client,
        coveredThrough: rescanForUnbonds ? 0 : Date.parse(previous?.midgard_scanned_through || '') / 1000,
        coveredSourceKey: rescanForUnbonds ? null : previous?.midgard_source_key,
        progress: rescanForUnbonds ? null : previous?.midgard_scan_json,
        validateAction: (action) => Boolean(normalizeBondTxEvent(bondAddress, action))
      });
    } catch (error) {
      scan = { actions: [], complete: false, coveredThrough: null,
        progress: rescanForUnbonds ? null : previous?.midgard_scan_json, error: error?.message || String(error) };
    }
    rows.push(...scan.actions.map((action) => normalizeBondTxEvent(bondAddress, action)).filter(Boolean));
    const rowsByKey = new Map(rows.map((row) => [`${row.tx_id}:${row.action_height}`, row]));
    const error = scan.error || '';
    const includesUnbonds = Boolean(previous?.includes_unbonds || scan.complete);
    await client.query('begin');
    try {
      await upsertRows(client, 'bond_tx_events', [...rowsByKey.values()], {
        conflictColumns: ['bond_address', 'tx_id', 'action_height'], jsonColumns: ['raw_action']
      });
      await saveBondTxEventSyncState(client, bondAddress, { ...scan, includesUnbonds: true, error });
      await client.query('commit');
    } catch (error) { await client.query('rollback'); throw error; }
    return { events: await loadBondTxEvents(bondAddress, client), complete: scan.complete, includesUnbonds, error };
  } finally {
    try { await client.query('select pg_advisory_unlock(hashtextextended($1, 0))', [lockKey]); }
    finally { client.release(); }
  }
}

async function getBondTxEvents(bondAddress) {
  const [cachedEvents, syncState, core] = await Promise.all([
    loadBondTxEvents(bondAddress),
    loadBondTxEventSyncState(bondAddress),
    getThorNodeCoreSnapshot().catch(() => null)
  ]);
  const latestChurnTimestampMs = latestChurnTimestampMsFromCore(core);

  if (isFreshBondTxSync(syncState, { latestChurnTimestampMs })) {
    return {
      events: cachedEvents,
      complete: Boolean(syncState.complete),
      includesUnbonds: Boolean(syncState.includes_unbonds),
      error: syncState.error || ''
    };
  }

  try {
    return await scanAndCacheBondTxEvents(bondAddress, latestChurnTimestampMs);
  } catch (scanError) {
    if (cachedEvents.length > 0) {
      return {
        events: cachedEvents,
        complete: false,
        includesUnbonds: Boolean(syncState?.includes_unbonds),
        error: scanError.message || 'Unable to refresh bond action cache'
      };
    }
    throw scanError;
  }
}

function buildBondTxMap(events, historyRows) {
  const heights = (historyRows || [])
    .map((row) => Number(row.churn_height))
    .filter((height) => Number.isFinite(height) && height > 0)
    .sort((left, right) => left - right);
  const map = {};

  for (const event of events || []) {
    const actionHeight = Number(event.action_height);
    const txId = String(event.tx_id || '');
    if (!txId || !Number.isFinite(actionHeight) || actionHeight <= 0) {
      continue;
    }

    for (let i = 1; i < heights.length; i += 1) {
      const previousHeight = heights[i - 1];
      const churnHeight = heights[i];
      if (actionHeight > previousHeight && actionHeight <= churnHeight) {
        const key = String(churnHeight);
        if (!map[key]) {
          map[key] = [];
        }
        if (!map[key].includes(txId)) {
          map[key].push(txId);
        }
        break;
      }
    }
  }

  return map;
}

async function getAllNodeAddresses(bondAddress) {
  const currentNodes = await getCurrentNodeAddresses(bondAddress);
  const currentSet = new Set(currentNodes);
  const nodeSet = new Set(currentNodes);
  let earliestCurrentBondHeight = Infinity;
  let discoveryComplete = true;
  let discoveryIncludesUnbonds = false;
  let discoveryError = '';
  let bondTxEvents = [];

  try {
    const eventResult = await getBondTxEvents(bondAddress);
    bondTxEvents = eventResult.events || [];
    discoveryComplete = Boolean(eventResult.complete);
    discoveryIncludesUnbonds = Boolean(eventResult.includesUnbonds);
    discoveryError = eventResult.error || '';

    for (const event of bondTxEvents) {
      const nodeAddress = event.node_address;
      if (!nodeAddress || !nodeAddress.startsWith('thor1')) {
        continue;
      }

      nodeSet.add(nodeAddress);
      if (currentSet.has(nodeAddress)) {
        const height = Number(event.action_height);
        if (height > 0 && height < earliestCurrentBondHeight) {
          earliestCurrentBondHeight = height;
        }
      }
    }
  } catch (scanError) {
    discoveryComplete = false;
    discoveryError = scanError.message || 'Unable to discover historical bond nodes';
    console.warn(`[bond-history] degraded node discovery for ${bondAddress}: ${discoveryError}`);
  }

  return {
    current: normalizeBondNodeAddresses(currentNodes),
    all: normalizeBondNodeAddresses(Array.from(nodeSet)),
    currentNodesSinceHeight: earliestCurrentBondHeight === Infinity ? 0 : earliestCurrentBondHeight,
    bondTxEvents,
    discoveryComplete,
    includesUnbonds: discoveryIncludesUnbonds,
    discoveryError
  };
}

async function fetchRatesJson() {
  try {
    const [currencyResponse, stockResponse] = await Promise.allSettled([
      fetchCachedCurrencyRates(),
      fetchStockPrices(['SPY', 'VT', 'GC=F'])
    ]);

    const rates = {};

    if (currencyResponse.status === 'fulfilled') {
      const currency = currencyResponse.value;
      for (const key of ['EUR', 'GBP', 'JPY', 'BTC', 'XAU']) if (currency[key]) rates[key] = currency[key];
      // Shared rates price RUNE in XMR and ZEC; history rows keep those coins' USD prices.
      if (currency.USD && currency.XMR) rates.XMR_USD = currency.USD / currency.XMR;
      if (currency.USD && currency.ZEC) rates.ZEC_USD = currency.USD / currency.ZEC;
    }

    if (stockResponse.status === 'fulfilled') {
      const stockData = stockResponse.value.prices;
      if (stockData.SPY) rates.SPY_USD = stockData.SPY;
      if (stockData.VT) rates.VT_USD = stockData.VT;
      if (stockData['GC=F'] && !rates.XAU) rates.XAU_USD = stockData['GC=F'];
    }

    return Object.keys(rates).length > 0 ? rates : null;
  } catch {
    return null;
  }
}

function normalizeHistoryRows(rows) {
  return (rows || []).map((row) => ({
    churn_height: Number(row.churn_height),
    churn_timestamp: Number(row.churn_timestamp),
    rune_stack: Number(row.rune_stack),
    user_bond: row.user_bond == null ? null : Number(row.user_bond),
    rune_price: Number(row.rune_price),
    rates_json: row.rates_json || null,
    operator_fee: row.operator_fee == null ? null : Number(row.operator_fee),
    bond_slash: row.bond_slash == null ? null : Number(row.bond_slash)
  }));
}

function getHistoryScope(includeHistorical) {
  return includeHistorical ? BOND_HISTORY_SCOPE_HISTORICAL : BOND_HISTORY_SCOPE_CURRENT;
}

function earliestPositiveHeight(rows) {
  const heights = (rows || [])
    .filter((row) => Number(row.rune_stack) > 0)
    .map((row) => Number(row.churn_height))
    .filter((height) => Number.isFinite(height) && height > 0);

  return heights.length > 0 ? Math.min(...heights) : 0;
}

function recordedNodeAddresses(rows) {
  for (let index = (rows || []).length - 1; index >= 0; index -= 1) {
    const normalized = normalizeBondNodeAddresses(rows[index]?.node_addresses);
    if (normalized.length > 0) {
      return normalized;
    }
  }
  return [];
}

function inferHasHistoricalFromCache({
  discoveredHasHistorical,
  currentRows,
  historicalRows,
  legacyRows,
  bondTxEvents = []
}) {
  if (discoveredHasHistorical) {
    return true;
  }

  const currentNodeAddresses = recordedNodeAddresses(currentRows);
  if (currentNodeAddresses.length > 0) {
    const currentNodeSet = new Set(currentNodeAddresses);
    if ((bondTxEvents || []).some((event) => {
      const node = String(event?.node_address || '').trim().toLowerCase();
      return node.startsWith('thor1') && !currentNodeSet.has(node);
    })) {
      return true;
    }
    if ((historicalRows || []).some((row) => (
      normalizeBondNodeAddresses(row?.node_addresses).some((node) => !currentNodeSet.has(node))
    ))) {
      return true;
    }
  }

  const currentFirstHeight = earliestPositiveHeight(currentRows);
  if (currentFirstHeight <= 0) {
    return false;
  }

  return [historicalRows, legacyRows].some((rows) => {
    const firstHeight = earliestPositiveHeight(rows);
    return firstHeight > 0 && firstHeight < currentFirstHeight;
  });
}

function filterCachedHistoryRows(rows, minHeight) {
  return (rows || []).filter((row) => (
    Number(row.rune_stack) > 0 && Number(row.churn_height) >= minHeight
  ));
}

function cachedHistoryResponse({
  bondAddress,
  cachedRows,
  hasHistorical,
  minHeight,
  bondTxEvents = [],
  includeBondTxs = false,
  stale = false,
  warning = '',
  refreshStatus = '',
  operatorFeeBackfillPending = false,
  bondSlashBackfillPending = false,
  headers = {}
}) {
  const filtered = filterCachedHistoryRows(cachedRows, minHeight);
  const payload = {
    bond_address: bondAddress,
    history: normalizeHistoryRows(filtered),
    has_historical: hasHistorical,
    fetched: 0,
    total: filtered.length,
    operator_fee_backfill_pending: operatorFeeBackfillPending,
    ...(bondSlashBackfillPending ? { bond_slash_backfill_pending: true } : {})
  };

  if (includeBondTxs) {
    payload.bond_tx_map = buildBondTxMap(bondTxEvents, filtered);
  }

  if (stale) {
    payload.stale = true;
  }
  if (warning) {
    payload.warning = warning;
  }
  if (refreshStatus) {
    payload.refresh_status = refreshStatus;
  }

  return json(payload, 200, {
    'Cache-Control': stale ? 'public, max-age=15' : 'public, max-age=30',
    ...headers
  });
}

const BOND_HISTORY_SELECT_COLUMNS =
  'churn_height, churn_timestamp, rune_stack, user_bond, rune_price, rates_json, operator_fee, bond_slash, node_addresses';
const EMPTY_HISTORY_FALLBACK_FRESH_MS = 15 * 60 * 1000;

async function getLatestChurnTimestampMs(getCoreSnapshotImpl) {
  try {
    const getCore = getCoreSnapshotImpl || getThorNodeCoreSnapshot;
    const core = await getCore({ allowStale: true }).catch(() => null);
    return latestChurnTimestampMsFromCore(core);
  } catch {
    return 0;
  }
}

export function isFreshCompletedEmptyRefresh(refreshState, {
  latestChurnTimestampMs = 0,
  nowMs = Date.now(),
  fallbackFreshMs = EMPTY_HISTORY_FALLBACK_FRESH_MS
} = {}) {
  if (!refreshState || refreshState.status !== 'completed' || !refreshState.completed_at) {
    return false;
  }
  const completedAtMs = Date.parse(String(refreshState.completed_at));
  if (!Number.isFinite(completedAtMs)) {
    return false;
  }
  if (latestChurnTimestampMs > 0) {
    return completedAtMs >= latestChurnTimestampMs;
  }
  return nowMs - completedAtMs <= fallbackFreshMs;
}

export async function handleBondHistory(request, url, options = {}) {
  const queryImpl = options.query || query;
  const getClientImpl = options.getClient || getClient;
  const getAllNodeAddressesImpl = options.getAllNodeAddresses || getAllNodeAddresses;
  const enqueueRefreshImpl = options.enqueueBondHistoryRefresh || enqueueBondHistoryRefresh;
  const getRefreshStateImpl = options.getBondHistoryRefreshState
    || ((address, targetScope) => getBondHistoryRefreshState(address, targetScope, { query: queryImpl }));
  const loadBondTxEventsImpl = options.loadBondTxEvents || ((address) => loadBondTxEvents(address));
  const backfillOperatorFeesImpl = options.backfillOperatorFees || backfillOperatorFees;
  const backfillBondSlashesImpl = options.backfillBondSlashes || backfillBondSlashes;
  const fetchChurnsImpl = options.fetchChurns
    ? options.fetchChurns
    : () => currentChurns({ getCoreSnapshot: options.getCoreSnapshot });
  const processChurnImpl = options.processChurn || processChurn;
  const fetchRatesJsonImpl = options.fetchRatesJson || fetchRatesJson;
  const maxChurnsPerPass = Math.max(1, Math.trunc(Number(options.maxChurnsPerPass) || MAX_CHURNS_PER_PASS));

  const bondAddress = (url.searchParams.get('bond_address') || '').trim().toLowerCase();
  const includeHistorical = url.searchParams.get('include_historical') === 'true';
  const includeBondTxs = url.searchParams.get('include_bond_txs') === 'true';
  const scope = getHistoryScope(includeHistorical);
  const refreshMode = String(url.searchParams.get('refresh') || '').toLowerCase();
  const preferHeader = String(request?.headers?.prefer || request?.headers?.get?.('prefer') || '').toLowerCase();
  const prefersAsync = preferHeader.split(',').some((value) => value.trim() === 'respond-async');

  if (!isValidThorAddress(bondAddress)) {
    return error('Invalid bond_address parameter', 400);
  }

  if (refreshMode === 'sync' && options.allowSync !== true) {
    return error('Synchronous bond history refresh is restricted to internal workers', 403, {
      'Cache-Control': 'no-store'
    });
  }

  const cachedResult = await queryImpl(
    `select ${BOND_HISTORY_SELECT_COLUMNS}
     from bond_history
     where bond_address = $1
       and scope = $2
     order by churn_height asc`,
    [bondAddress, scope]
  );
  const legacyResult = await queryImpl(
    `select ${BOND_HISTORY_SELECT_COLUMNS}
     from bond_history
     where bond_address = $1
       and scope = $2
     order by churn_height asc`,
    [bondAddress, BOND_HISTORY_SCOPE_LEGACY]
  );
  const historicalResult = scope === BOND_HISTORY_SCOPE_HISTORICAL
    ? { rows: cachedResult.rows || [] }
    : await queryImpl(
      `select ${BOND_HISTORY_SELECT_COLUMNS}
       from bond_history
       where bond_address = $1
         and scope = $2
       order by churn_height asc`,
      [bondAddress, BOND_HISTORY_SCOPE_HISTORICAL]
    );
  const currentResult = scope === BOND_HISTORY_SCOPE_CURRENT
    ? { rows: cachedResult.rows || [] }
    : await queryImpl(
      `select ${BOND_HISTORY_SELECT_COLUMNS}
       from bond_history
       where bond_address = $1
         and scope = $2
       order by churn_height asc`,
      [bondAddress, BOND_HISTORY_SCOPE_CURRENT]
    );

  const legacyCached = (legacyResult.rows || []).filter((row) => !isPoisonedBondHistoryRow(row));
  const historicalCached = (historicalResult.rows || []).filter((row) => !isPoisonedBondHistoryRow(row));
  const currentCached = (currentResult.rows || []).filter((row) => !isPoisonedBondHistoryRow(row));
  const cached = (cachedResult.rows || []).filter((row) => !isPoisonedBondHistoryRow(row));

  if (refreshMode === 'status') {
    if (cached.length > 0) {
      const cachedBondTxEvents = includeBondTxs ? await loadBondTxEventsImpl(bondAddress) : [];
      return cachedHistoryResponse({
        bondAddress,
        cachedRows: cached,
        hasHistorical: inferHasHistoricalFromCache({
          discoveredHasHistorical: false,
          currentRows: currentCached,
          historicalRows: historicalCached,
          legacyRows: legacyCached,
          bondTxEvents: cachedBondTxEvents
        }),
        minHeight: 0,
        bondTxEvents: cachedBondTxEvents,
        includeBondTxs
      });
    }

    const refreshState = await getRefreshStateImpl(bondAddress, scope).catch(() => null);
    if (refreshState?.status === 'completed') {
      const cachedBondTxEvents = includeBondTxs ? await loadBondTxEventsImpl(bondAddress) : [];
      return cachedHistoryResponse({
        bondAddress,
        cachedRows: [],
        hasHistorical: inferHasHistoricalFromCache({
          discoveredHasHistorical: false,
          currentRows: currentCached,
          historicalRows: historicalCached,
          legacyRows: legacyCached,
          bondTxEvents: cachedBondTxEvents
        }),
        minHeight: 0,
        bondTxEvents: cachedBondTxEvents,
        includeBondTxs
      });
    }

    return json({
      bond_address: bondAddress,
      history: [],
      has_historical: includeHistorical,
      fetched: 0,
      total: 0,
      refresh_status: 'queued'
    }, 202, { 'Cache-Control': 'no-store', 'Retry-After': '5' });
  }

  // Normal reads are cache-only and enqueue refresh work. The queue is keyed by
  // address+scope, so hot dashboard traffic coalesces and never performs Dune,
  // archive-node, or churn scans in the request path. Explicit refresh=sync is
  // reserved for the worker and operational repair tooling.
  if (refreshMode !== 'sync') {
    if (cached.length === 0) {
      if (scope === BOND_HISTORY_SCOPE_CURRENT) {
        const coreNodes = options.getCoreNodes
          ? await options.getCoreNodes()
          : await getFreshCoreNodes(options.getCoreSnapshot);
        if (Array.isArray(coreNodes) && findCurrentNodeAddresses(coreNodes, bondAddress).length === 0) {
          return error('No active bonds found for this address', 404, {
            'Cache-Control': 'public, max-age=60'
          });
        }
      }

      const [refreshState, latestChurnTimestampMs] = await Promise.all([
        getRefreshStateImpl(bondAddress, scope).catch(() => null),
        getLatestChurnTimestampMs(options.getCoreSnapshot)
      ]);
      if (isFreshCompletedEmptyRefresh(refreshState, { latestChurnTimestampMs })) {
        const cachedBondTxEvents = includeBondTxs ? await loadBondTxEventsImpl(bondAddress) : [];
        return cachedHistoryResponse({
          bondAddress,
          cachedRows: [],
          hasHistorical: inferHasHistoricalFromCache({
            discoveredHasHistorical: false,
            currentRows: currentCached,
            historicalRows: historicalCached,
            legacyRows: legacyCached,
            bondTxEvents: cachedBondTxEvents
          }),
          minHeight: 0,
          bondTxEvents: cachedBondTxEvents,
          includeBondTxs
        });
      }
    }

    if (
      scope === BOND_HISTORY_SCOPE_HISTORICAL &&
      cached.length === 0 &&
      currentCached.length === 0 &&
      legacyCached.length === 0
    ) {
      const checkBudget = options.isColdHistoricalEnqueueAllowed
        || ((address) => isColdHistoricalEnqueueAllowed(address, { query: queryImpl }));
      const allowed = await checkBudget(bondAddress).catch(() => true);
      if (!allowed) {
        return error('Historical bond discovery rate limit reached. Please retry shortly.', 429, {
          'Retry-After': '60',
          'Cache-Control': 'no-store'
        });
      }
    }

    try {
      await enqueueRefreshImpl({
        bondAddress,
        scope,
        includeBondTxs
      });

      if (cached.length > 0) {
        const cachedBondTxEvents = includeBondTxs ? await loadBondTxEventsImpl(bondAddress) : [];
        const hasHistorical = inferHasHistoricalFromCache({
          discoveredHasHistorical: false,
          currentRows: currentCached,
          historicalRows: historicalCached,
          legacyRows: legacyCached,
          bondTxEvents: cachedBondTxEvents
        });
        return cachedHistoryResponse({
          bondAddress,
          cachedRows: cached,
          hasHistorical,
          minHeight: 0,
          bondTxEvents: cachedBondTxEvents,
          includeBondTxs,
          refreshStatus: 'queued',
          headers: prefersAsync ? { 'Preference-Applied': 'respond-async' } : {}
        });
      }

      return json({
        bond_address: bondAddress,
        history: [],
        has_historical: includeHistorical,
        fetched: 0,
        total: 0,
        refresh_status: 'queued'
      }, 202, {
        'Cache-Control': 'no-store',
        ...(prefersAsync ? { 'Preference-Applied': 'respond-async' } : {}),
        'Retry-After': '5'
      });
    } catch (queueError) {
      console.warn(`[bond-history] unable to queue refresh for ${bondAddress}: ${queueError.message}`);
      if (cached.length > 0) {
        const cachedBondTxEvents = includeBondTxs ? await loadBondTxEventsImpl(bondAddress) : [];
        return cachedHistoryResponse({
          bondAddress,
          cachedRows: cached,
          hasHistorical: inferHasHistoricalFromCache({
            discoveredHasHistorical: false,
            currentRows: currentCached,
            historicalRows: historicalCached,
            legacyRows: legacyCached,
            bondTxEvents: cachedBondTxEvents
          }),
          minHeight: 0,
          bondTxEvents: cachedBondTxEvents,
          includeBondTxs,
          stale: true,
          warning: 'Served cached history because the refresh queue is unavailable'
        });
      }
      return error('Unable to queue bond history refresh', 503, { 'Retry-After': '10' });
    }
  }

  const {
    current: currentNodes,
    all: allNodes,
    bondTxEvents,
    discoveryComplete,
    includesUnbonds = false,
    discoveryError
  } = await getAllNodeAddressesImpl(bondAddress);
  const bondTxCompleteForSlashes = Boolean(discoveryComplete && includesUnbonds);
  const normalizedCurrentNodes = normalizeBondNodeAddresses(currentNodes);
  const normalizedAllNodes = normalizeBondNodeAddresses(allNodes);
  const discoveredHasHistorical = normalizedAllNodes.length > normalizedCurrentNodes.length;
  const nodeAddresses = includeHistorical ? normalizedAllNodes : normalizedCurrentNodes;
  const targetNodesAuthoritative = !includeHistorical || discoveryComplete;

  if (includeHistorical && !discoveredHasHistorical && !discoveryComplete) {
    const fallbackRows = historicalCached.length > 0 ? historicalCached : legacyCached;
    if (fallbackRows.length === 0) {
      return error(`Historical bond discovery is temporarily unavailable: ${discoveryError}`, 503);
    }

    return cachedHistoryResponse({
      bondAddress,
      cachedRows: fallbackRows,
      hasHistorical: true,
      minHeight: 0,
      bondTxEvents,
      includeBondTxs,
      stale: true,
      warning: `Served cached historical bond rows after degraded node discovery: ${discoveryError}`
    });
  }

  const effectiveHasHistorical = inferHasHistoricalFromCache({
    discoveredHasHistorical,
    currentRows: currentCached,
    historicalRows: historicalCached,
    legacyRows: legacyCached,
    bondTxEvents
  });

  if (nodeAddresses.length === 0) {
    return error('No active bonds found for this address', 404);
  }

  const freshCached = cached.filter((row) => (
    isBondHistoryRowFreshForNodes(row, nodeAddresses, { authoritative: targetNodesAuthoritative })
  ));
  const staleCached = cached.filter((row) => (
    !isBondHistoryRowFreshForNodes(row, nodeAddresses, { authoritative: targetNodesAuthoritative })
  ));
  const freshHeights = new Set(freshCached.map((row) => Number(row.churn_height)));
  const staleHeights = new Set(staleCached.map((row) => Number(row.churn_height)));
  const cachedByHeight = new Map(cached.map((row) => [Number(row.churn_height), row]));

  const feeBackfill = await backfillOperatorFeesImpl(bondAddress, nodeAddresses, freshCached);
  if (feeBackfill.updated.length) {
    const dbClient = await getClientImpl();
    try {
      await upsertRows(dbClient, 'bond_history', feeBackfill.updated.map((row) => ({
        bond_address: bondAddress, scope, ...row
      })), { conflictColumns: ['bond_address', 'scope', 'churn_height'], updateColumns: ['operator_fee'], jsonColumns: ['rates_json'] });
    } finally {
      dbClient.release();
    }
  }

  let allChurns = [];
  try {
    allChurns = await fetchChurnsImpl();
  } catch (churnError) {
    if (cached.length > 0 && isTransientHistoricalFetchError(churnError)) {
      console.warn(
        `[bond-history] serving cached history after transient churn fetch failure for ${bondAddress}: ${churnError.message}`
      );
      return cachedHistoryResponse({
        bondAddress,
        cachedRows: cached,
        hasHistorical: effectiveHasHistorical,
        minHeight: 0,
        bondTxEvents,
        includeBondTxs,
        stale: true,
        warning: 'Served cached bond history after transient upstream churn fetch failure'
      });
    }

    throw churnError;
  }
  const churns = allChurns.map((churn) => ({
    height: Number(churn.height),
    timestampSec: Math.floor(Number(churn.date) / 1e9)
  }));

  const runSlashBackfill = async (targetRows) => {
    if (!options.backfillBondSlashes && !bondTxCompleteForSlashes) {
      return { updated: [], complete: true, continuing: false, archiveUnavailable: false };
    }
    const result = await backfillBondSlashesImpl(
      bondAddress,
      nodeAddresses,
      targetRows,
      bondTxEvents,
      { bondTxComplete: bondTxCompleteForSlashes }
    );
    if (result.updated.length) {
      const dbClient = await getClientImpl();
      try {
        await upsertRows(dbClient, 'bond_history', result.updated.map((row) => ({
          bond_address: bondAddress, scope, ...row
        })), { conflictColumns: ['bond_address', 'scope', 'churn_height'], updateColumns: ['bond_slash'], jsonColumns: ['rates_json'] });
      } finally {
        dbClient.release();
      }
    }
    return result;
  };

  const feeBackfillTransientError = !feeBackfill.complete && !feeBackfill.continuing && !feeBackfill.archiveUnavailable;
  const uncached = churns.filter((churn) => !freshHeights.has(churn.height));
  if (uncached.length === 0 && staleCached.length === 0) {
    const slashBackfill = await runSlashBackfill(cached);
    const slashBackfillTransientError = !slashBackfill.complete && !slashBackfill.continuing && !slashBackfill.archiveUnavailable;
    const response = cachedHistoryResponse({
      bondAddress,
      cachedRows: cached,
      hasHistorical: effectiveHasHistorical,
      minHeight: 0,
      bondTxEvents,
      includeBondTxs,
      operatorFeeBackfillPending: feeBackfill.continuing,
      bondSlashBackfillPending: slashBackfill.continuing,
      stale: !discoveryComplete || feeBackfillTransientError || slashBackfillTransientError,
      warning: !discoveryComplete ? `Bond action discovery remains incomplete: ${discoveryError}`
        : feeBackfillTransientError ? 'Operator-fee history backfill is incomplete'
        : slashBackfillTransientError ? 'Bond-slash history backfill is incomplete'
        : ''
    });
    if (feeBackfill.archiveUnavailable || slashBackfill.archiveUnavailable) response.body.archive_unavailable = true;
    return response;
  }

  uncached.sort((left, right) => right.height - left.height);
  const zeroThreshold = includeHistorical ? 5 : 2;
  const newRows = [];
  const recomputedHeights = new Set();
  const emptyStaleHeights = new Set();
  let scanIncomplete = false;
  let churnBackfillContinuing = false;
  let churnArchiveUnavailable = false;
  let feeArchiveUnavailable = Boolean(feeBackfill.archiveUnavailable);
  let processedChurns = 0;
  let refreshPartial = !discoveryComplete || feeBackfillTransientError;
  let consecutiveZero = 0;
  const ratesJson = await fetchRatesJsonImpl();

  for (const churn of uncached) {
    if (processedChurns >= maxChurnsPerPass) {
      churnBackfillContinuing = true;
      break;
    }
    processedChurns += 1;
    const existingRatesJson = cachedByHeight.get(churn.height)?.rates_json ?? ratesJson;
    let hitArchiveFloor = false;
    let feeHitArchiveFloor = false;
    const result = await processChurnImpl(
      bondAddress,
      nodeAddresses,
      churn.height,
      churn.timestampSec,
      existingRatesJson,
      {
        onArchiveUnavailable: () => { hitArchiveFloor = true; },
        onOperatorFeeArchiveUnavailable: () => { feeHitArchiveFloor = true; }
      }
    );
    if (!result) {
      scanIncomplete = true;
      if (hitArchiveFloor) {
        churnArchiveUnavailable = true;
      } else {
        console.warn(
          `[bond-history] stopping historical backfill after transient fetch failure for ${bondAddress} at churn ${churn.height}`
        );
        refreshPartial = true;
      }
      break;
    }

    if (!hasBondHistoryValue(result)) {
      if (staleHeights.has(churn.height)) {
        emptyStaleHeights.add(churn.height);
      }
      consecutiveZero += 1;
      if (consecutiveZero >= zeroThreshold) {
        break;
      }
      continue;
    } else {
      consecutiveZero = 0;
    }

    if (result.operator_fee == null) {
      if (feeHitArchiveFloor) feeArchiveUnavailable = true;
      else refreshPartial = true;
    }
    recomputedHeights.add(churn.height);
    newRows.push({
      bond_address: bondAddress,
      scope,
      ...result,
      bond_slash: null,
      node_addresses: nodeAddresses
    });
  }

  const deletedStaleHeights = new Set(emptyStaleHeights);
  if (!scanIncomplete && !churnBackfillContinuing && targetNodesAuthoritative) {
    for (const height of staleHeights) {
      if (!recomputedHeights.has(height)) {
        deletedStaleHeights.add(height);
      }
    }
  }

  if (newRows.length > 0 || deletedStaleHeights.size > 0) {
    const dbClient = await getClientImpl();
    try {
      await dbClient.query('begin');
      if (newRows.length > 0) {
        await upsertRows(dbClient, 'bond_history', newRows, {
          conflictColumns: ['bond_address', 'scope', 'churn_height'],
          jsonColumns: ['rates_json']
        });
      }
      if (deletedStaleHeights.size > 0) {
        await dbClient.query(
          `delete from bond_history
           where bond_address = $1
             and scope = $2
             and churn_height = any($3::bigint[])`,
          [bondAddress, scope, Array.from(deletedStaleHeights)]
        );
      }
      await dbClient.query('commit');
    } catch (writeError) {
      await dbClient.query('rollback');
      throw writeError;
    } finally {
      dbClient.release();
    }
  }

  const allData = [
    ...cached.filter((row) => !deletedStaleHeights.has(Number(row.churn_height))),
    ...newRows.map((row) => ({
      churn_height: row.churn_height,
      churn_timestamp: row.churn_timestamp,
      rune_stack: row.rune_stack,
      user_bond: row.user_bond,
      rune_price: row.rune_price,
      rates_json: row.rates_json,
      operator_fee: row.operator_fee,
      bond_slash: row.bond_slash ?? null,
      node_addresses: row.node_addresses
    }))
  ];

  const byHeight = new Map();
  for (const row of allData) {
    byHeight.set(Number(row.churn_height), row);
  }

  const historyWithNodes = Array.from(byHeight.values())
    .sort((left, right) => Number(left.churn_height) - Number(right.churn_height));

  while (historyWithNodes.length > 0 && Number(historyWithNodes[0].rune_stack) === 0) {
    historyWithNodes.shift();
  }

  const slashBackfill = await runSlashBackfill(historyWithNodes);
  const slashBackfillTransientError = !slashBackfill.complete && !slashBackfill.continuing && !slashBackfill.archiveUnavailable;
  if (slashBackfillTransientError) refreshPartial = true;

  const history = normalizeHistoryRows(historyWithNodes);

  const responseHasHistorical = inferHasHistoricalFromCache({
    discoveredHasHistorical,
    currentRows: scope === BOND_HISTORY_SCOPE_CURRENT ? historyWithNodes : currentCached,
    historicalRows: scope === BOND_HISTORY_SCOPE_HISTORICAL ? historyWithNodes : historicalCached,
    legacyRows: legacyCached,
    bondTxEvents
  });

  const payload = {
    bond_address: bondAddress,
    history,
    has_historical: responseHasHistorical,
    fetched: newRows.length,
    total: history.length,
    operator_fee_backfill_pending: feeBackfill.continuing,
    churn_backfill_pending: churnBackfillContinuing,
    ...(slashBackfill.continuing ? { bond_slash_backfill_pending: true } : {})
  };

  if (churnArchiveUnavailable || feeArchiveUnavailable || slashBackfill.archiveUnavailable) {
    payload.archive_unavailable = true;
  }

  if (refreshPartial) {
    payload.stale = true;
    payload.partial = true;
    payload.warning = discoveryComplete ? 'Historical refresh or operator-fee backfill is incomplete'
      : `Bond action discovery remains incomplete: ${discoveryError}`;
  }

  if (includeBondTxs) {
    payload.bond_tx_map = buildBondTxMap(bondTxEvents, history);
  }

  return json(
    payload,
    200,
    {
      'Cache-Control': 'public, max-age=30'
    }
  );
}
