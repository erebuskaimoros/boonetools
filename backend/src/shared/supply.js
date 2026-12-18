import { withAdvisoryLock } from '../db/lock.js';
import { config } from '../lib/config.js';
import {
  ORIGINAL_RUNE_SUPPLY,
  SUPPLY_ARCHIVE_EARLIEST_HEIGHT,
  SUPPLY_CEX_EXCHANGES,
  SUPPLY_CEX_WALLETS,
  SUPPLY_PROTOCOL_MODULES,
  SUPPLY_SCHEMA_VERSION,
  SUPPLY_TREASURY_WALLETS,
  aggregateCexBalances,
  buildSupplyObservation,
  e8ToRune
} from '../../../shared/supply/model.js';
import { getBurnTrackerReadModel } from './burn-tracker.js';
import { notifyModelReady } from './live-events.js';
import { buildAndPublishReadModel, getReadModel } from './read-models.js';
import {
  loadPolTrackerDayAnchors,
  loadSupplyDailyRows,
  upsertSupplyDailyRow
} from './supply-store.js';
import { extractThorHeight, fetchThorchain } from './thornode.js';
import { coreSnapshotValue, getThorNodeCoreSnapshot } from './thornode-core-snapshot.js';
import { getTreasurySnapshotReadModel } from './treasury-snapshot.js';

export const SUPPLY_MODEL_KEY = `rune-supply:v${SUPPLY_SCHEMA_VERSION}`;
export const SUPPLY_TTL_MS = 10 * 60 * 1000;
export const SUPPLY_LOCK_KEY = 'boonetools:rune-supply';
export const SUPPLY_WAKE_KIND = 'rune_supply_watch';
export const SUPPLY_LIVE_MIN_SPACING_MS = 5 * 60 * 1000;
export const SUPPLY_COLD_REFRESH_MAX_AGE_MS = 5 * 60 * 1000;
export const SUPPLY_ERROR_BACKOFF_BASE_MS = 30_000;
export const SUPPLY_ERROR_BACKOFF_MAX_MS = 10 * 60 * 1000;
export { SUPPLY_SCHEMA_VERSION };

const HISTORICAL_CEX_WALLETS = SUPPLY_CEX_WALLETS.filter((wallet) => wallet.activeHistorical);
const HISTORICAL_TREASURY_WALLETS = SUPPLY_TREASURY_WALLETS.filter((wallet) => wallet.activeHistorical);
const QUERY_CONCURRENCY = 5;
const DAY_PAUSE_MS = 100;
const REQUEST_TIMEOUT_MS = 12_000;

function sleep(delayMs) {
  return delayMs > 0 ? new Promise((resolve) => setTimeout(resolve, delayMs)) : Promise.resolve();
}

function positiveInt(value, fallback) {
  const parsed = Number(value);
  return Number.isFinite(parsed) && Math.trunc(parsed) > 0 ? Math.trunc(parsed) : fallback;
}

async function mapWithConcurrency(items, concurrency, worker) {
  const results = new Array(items.length);
  let cursor = 0;
  async function run() {
    while (cursor < items.length) {
      const index = cursor++;
      results[index] = await worker(items[index], index);
    }
  }
  await Promise.all(
    Array.from({ length: Math.min(items.length, Math.max(1, concurrency)) }, () => run())
  );
  return results;
}

function defaultFetchThor(endpoint, options = {}) {
  return fetchThorchain(endpoint, {
    historical: Boolean(options.historical),
    ...(options.historical && config.polTrackerThornodeUrls?.length
      ? { bases: config.polTrackerThornodeUrls }
      : {}),
    cooldownClient: options.client,
    cooldownScope: options.historical ? 'supply-history' : 'supply-live',
    sharedCooldown: true,
    timeoutMs: options.timeoutMs ?? REQUEST_TIMEOUT_MS
  });
}

async function fetchBankRune(address, { height = null, fetchThor, client } = {}) {
  const suffix = height ? `&height=${Math.trunc(Number(height))}` : '';
  const payload = await fetchThor(
    `/cosmos/bank/v1beta1/balances/${encodeURIComponent(address)}/by_denom?denom=rune${suffix}`,
    { historical: Boolean(height), client }
  );
  return e8ToRune(payload?.balance?.amount ?? '0') ?? 0;
}

async function fetchTotalRuneSupply({ height = null, fetchThor, client } = {}) {
  const suffix = height ? `&height=${Math.trunc(Number(height))}` : '';
  const payload = await fetchThor(
    `/cosmos/bank/v1beta1/supply/by_denom?denom=rune${suffix}`,
    { historical: Boolean(height), client }
  );
  const amount = e8ToRune(payload?.amount?.amount);
  if (amount === null || amount <= 0) {
    throw new Error(`Invalid bank RUNE supply response${height ? ` at height ${height}` : ''}`);
  }
  return amount;
}

function extractTreasuryLiquidRuneByAddress(treasuryModel) {
  const map = new Map();
  const sections = Array.isArray(treasuryModel?.payload?.sections)
    ? treasuryModel.payload.sections
    : [];
  for (const section of sections) {
    for (const entry of Array.isArray(section?.entries) ? section.entries : []) {
      const address = String(entry?.address || '').trim();
      if (!address) continue;
      if (entry?.error) continue;
      const balances = Array.isArray(entry?.balances) ? entry.balances : [];
      const runeHolding = balances.find((item) => (
        String(item?.asset || '').toUpperCase() === 'THOR.RUNE'
        || String(item?.denom || '').toLowerCase() === 'rune'
        || String(item?.symbol || '').toUpperCase() === 'RUNE'
      ));
      const amount = runeHolding ? Number(runeHolding.amount) : 0;
      if (Number.isFinite(amount) && amount >= 0) {
        map.set(address, amount);
      }
    }
  }
  return map;
}

function extractBurnSummary(burnModel) {
  const payload = burnModel?.payload;
  if (!payload || typeof payload !== 'object') {
    return { totalBurnedRune: null, burnRateBps: null, byDay: new Map() };
  }
  const totalBurnedRune = e8ToRune(payload?.summary?.total_burned_e8);
  const burnRateBps = Number.isFinite(Number(payload?.summary?.burn_rate_bps))
    ? Math.trunc(Number(payload.summary.burn_rate_bps))
    : null;
  const byDay = new Map();
  for (const row of Array.isArray(payload.daily) ? payload.daily : []) {
    if (row?.day) {
      byDay.set(String(row.day).slice(0, 10), e8ToRune(row.cumulative_burn_e8));
    }
  }
  return { totalBurnedRune, burnRateBps, byDay };
}

function previousWalletBalanceMap(previousModel) {
  const map = new Map();
  const exchanges = Array.isArray(previousModel?.payload?.exchanges)
    ? previousModel.payload.exchanges
    : [];
  for (const exchange of exchanges) {
    for (const wallet of Array.isArray(exchange?.wallets) ? exchange.wallets : []) {
      if (wallet?.address && Number.isFinite(Number(wallet.rune))) {
        map.set(wallet.address, Number(wallet.rune));
      }
    }
  }
  return map;
}

export async function getSupplyReadModel(options = {}) {
  return getReadModel(SUPPLY_MODEL_KEY, {
    ...options,
    allowStale: options.allowStale !== false
  });
}

export async function collectSupplyHistoricalDay(anchor, options = {}) {
  const fetchThor = options.fetchThor || defaultFetchThor;
  const client = options.client;
  const burnByDay = options.burnByDay instanceof Map ? options.burnByDay : new Map();
  const { day, height, blockTime, runePriceUsd } = anchor;
  const warnings = [];

  const [totalSupplyRune, reserveRune, bondedRune, pooledRune, networkFallback] = await Promise.all([
    fetchTotalRuneSupply({ height, fetchThor, client }),
    fetchBankRune(SUPPLY_PROTOCOL_MODULES.reserve.address, { height, fetchThor, client }),
    fetchBankRune(SUPPLY_PROTOCOL_MODULES.bond.address, { height, fetchThor, client }),
    fetchBankRune(SUPPLY_PROTOCOL_MODULES.pool.address, { height, fetchThor, client }),
    runePriceUsd === null || runePriceUsd === undefined
      ? fetchThor(`/thorchain/network?height=${Math.trunc(Number(height))}`, { historical: true, client }).catch(() => null)
      : Promise.resolve(null)
  ]);

  const resolvedPrice = runePriceUsd ?? e8ToRune(networkFallback?.rune_price_in_tor);

  const treasuryBalances = await mapWithConcurrency(
    HISTORICAL_TREASURY_WALLETS,
    QUERY_CONCURRENCY,
    async (wallet) => fetchBankRune(wallet.address, { height, fetchThor, client }).catch((err) => {
      warnings.push(`${wallet.label}: ${err.message}`);
      return 0;
    })
  );
  const treasuryRune = treasuryBalances.reduce((sum, val) => sum + val, 0);

  /** @type {Record<string, number>} */
  const cexBalanceByAddress = {};
  await mapWithConcurrency(HISTORICAL_CEX_WALLETS, QUERY_CONCURRENCY, async (wallet) => {
    try {
      cexBalanceByAddress[wallet.address] = await fetchBankRune(wallet.address, { height, fetchThor, client });
    } catch (err) {
      warnings.push(`${wallet.label}: ${err.message}`);
      cexBalanceByAddress[wallet.address] = 0;
    }
  });

  const cexAgg = aggregateCexBalances(cexBalanceByAddress, SUPPLY_CEX_WALLETS);
  const systemIncomeBurnedRune = burnByDay.has(day) ? burnByDay.get(day) : null;

  return buildSupplyObservation({
    day,
    height,
    blockTime,
    runePriceUsd: resolvedPrice,
    totalSupplyRune,
    reserveRune,
    bondedRune,
    pooledRune,
    treasuryRune,
    cexByExchange: cexAgg.byExchange,
    cexTotalRune: cexAgg.total,
    systemIncomeBurnedRune,
    complete: warnings.length === 0,
    warnings
  });
}

export async function ingestSupplyDailyHistory(client, options = {}) {
  const loadAnchors = options.loadAnchors || loadPolTrackerDayAnchors;
  const loadRows = options.loadRows || loadSupplyDailyRows;
  const persistRow = options.persistRow || upsertSupplyDailyRow;
  const collectDay = options.collectDay || collectSupplyHistoricalDay;
  const loadBurn = options.getBurnTrackerReadModel || getBurnTrackerReadModel;
  const pauseMs = Number.isFinite(Number(options.pauseMs)) ? Math.max(0, Number(options.pauseMs)) : DAY_PAUSE_MS;

  const [anchors, existingRows, burnModel] = await Promise.all([
    loadAnchors(client, {
      minHeight: options.minHeight ?? SUPPLY_ARCHIVE_EARLIEST_HEIGHT,
      startDate: options.startDate,
      endDate: options.endDate
    }),
    loadRows(client, {
      startDate: options.startDate,
      endDate: options.endDate
    }),
    loadBurn({ client, allowStale: true }).catch(() => null)
  ]);

  const burnSummary = extractBurnSummary(burnModel);
  const existingByDay = new Map(existingRows.map((row) => [row.day, row]));
  const retryPartial = options.retryPartial !== false;
  const pendingAnchors = anchors.filter((anchor) => {
    const existing = existingByDay.get(anchor.day);
    if (!existing) return true;
    return retryPartial && !existing.complete;
  });

  const maxDays = Number.isFinite(Number(options.maxDays)) && Number(options.maxDays) > 0
    ? Math.trunc(Number(options.maxDays))
    : pendingAnchors.length;
  const batch = pendingAnchors.slice(-maxDays);

  let sealed = 0;
  let failed = 0;
  const errors = [];

  for (const anchor of batch) {
    try {
      const observation = await collectDay(anchor, {
        ...options,
        client,
        burnByDay: burnSummary.byDay
      });
      await persistRow(client, observation);
      sealed += 1;
    } catch (error) {
      failed += 1;
      errors.push(`${anchor.day}: ${error?.message || error}`);
    }
    if (pauseMs > 0) await sleep(pauseMs);
  }

  return {
    anchors_considered: anchors.length,
    pending_days: pendingAnchors.length,
    sealed_days: sealed,
    failed_days: failed,
    errors: errors.slice(0, 10)
  };
}

export async function fetchLiveSupplySnapshot(client, options = {}) {
  const fetchThor = options.fetchThor || defaultFetchThor;
  const loadCore = options.getThorNodeCoreSnapshot || getThorNodeCoreSnapshot;
  const loadTreasury = options.getTreasurySnapshotReadModel || getTreasurySnapshotReadModel;
  const loadBurn = options.getBurnTrackerReadModel || getBurnTrackerReadModel;
  const loadPrevious = options.getPreviousModel || getSupplyReadModel;
  const includeLegacyWallets = Boolean(options.includeLegacyWallets);
  const nowFn = options.now || (() => new Date());
  const warnings = [];

  const [coreModel, treasuryModel, burnModel, previousModel] = await Promise.all([
    loadCore({ client, allowStale: true }).catch(() => null),
    loadTreasury({ client, allowStale: true }).catch(() => null),
    loadBurn({ client, allowStale: true }).catch(() => null),
    loadPrevious({ client, allowStale: true }).catch(() => null)
  ]);

  const burnSummary = extractBurnSummary(burnModel);
  const cachedTreasuryByAddress = extractTreasuryLiquidRuneByAddress(treasuryModel);
  const priorCexByAddress = previousWalletBalanceMap(previousModel);

  const coreSupplyAmount = coreSnapshotValue(coreModel, 'rune_supply', null);
  const coreMimir = coreSnapshotValue(coreModel, 'mimir', null);
  const coreNetwork = coreSnapshotValue(coreModel, 'network', null);
  const coreLastblock = coreSnapshotValue(coreModel, 'lastblock', null);

  const [
    totalSupplyRune,
    mimir,
    network,
    lastblock,
    reserveRune,
    bondedRune,
    pooledRune
  ] = await Promise.all([
    (e8ToRune(coreSupplyAmount?.amount?.amount ?? coreSupplyAmount?.amount) ?? 0) > 0
      ? Promise.resolve(e8ToRune(coreSupplyAmount?.amount?.amount ?? coreSupplyAmount?.amount))
      : fetchTotalRuneSupply({ fetchThor, client }),
    coreMimir && typeof coreMimir === 'object' && Object.keys(coreMimir).length > 0
      ? Promise.resolve(coreMimir)
      : fetchThor('/thorchain/mimir', { client }).catch((err) => {
          warnings.push(`mimir: ${err.message}`);
          return {};
        }),
    coreNetwork && typeof coreNetwork === 'object' && Object.keys(coreNetwork).length > 0
      ? Promise.resolve(coreNetwork)
      : fetchThor('/thorchain/network', { client }).catch((err) => {
          warnings.push(`network: ${err.message}`);
          return {};
        }),
    Array.isArray(coreLastblock) && coreLastblock.length > 0
      ? Promise.resolve(coreLastblock)
      : fetchThor('/thorchain/lastblock', { client }).catch(() => []),
    fetchBankRune(SUPPLY_PROTOCOL_MODULES.reserve.address, { fetchThor, client }),
    fetchBankRune(SUPPLY_PROTOCOL_MODULES.bond.address, { fetchThor, client }),
    fetchBankRune(SUPPLY_PROTOCOL_MODULES.pool.address, { fetchThor, client })
  ]);

  const thorHeight = extractThorHeight(lastblock);
  const runePriceUsd = e8ToRune(network?.rune_price_in_tor);
  const maxSupplyRune = e8ToRune(mimir?.MAXRUNESUPPLY);
  const burnRateBps = Number.isFinite(Number(mimir?.SYSTEMINCOMEBURNRATEBPS))
    ? Math.trunc(Number(mimir.SYSTEMINCOMEBURNRATEBPS))
    : (burnSummary.burnRateBps ?? null);

  const treasuryWallets = await mapWithConcurrency(
    SUPPLY_TREASURY_WALLETS,
    QUERY_CONCURRENCY,
    async (wallet) => {
      if (cachedTreasuryByAddress.has(wallet.address)) {
        return { ...wallet, rune: cachedTreasuryByAddress.get(wallet.address) };
      }
      try {
        const rune = await fetchBankRune(wallet.address, { fetchThor, client });
        return { ...wallet, rune };
      } catch (err) {
        warnings.push(`${wallet.label}: ${err.message}`);
        return { ...wallet, rune: 0 };
      }
    }
  );
  const treasuryRune = treasuryWallets.reduce((sum, row) => sum + row.rune, 0);

  const walletsToFetch = includeLegacyWallets ? SUPPLY_CEX_WALLETS : HISTORICAL_CEX_WALLETS;
  /** @type {Record<string, number>} */
  const cexBalanceByAddress = {};
  for (const wallet of SUPPLY_CEX_WALLETS) {
    if (!includeLegacyWallets && !wallet.activeHistorical) {
      cexBalanceByAddress[wallet.address] = priorCexByAddress.get(wallet.address) ?? 0;
    }
  }

  await mapWithConcurrency(walletsToFetch, QUERY_CONCURRENCY, async (wallet) => {
    try {
      cexBalanceByAddress[wallet.address] = await fetchBankRune(wallet.address, { fetchThor, client });
    } catch (err) {
      warnings.push(`${wallet.label}: ${err.message}`);
      cexBalanceByAddress[wallet.address] = priorCexByAddress.get(wallet.address) ?? 0;
    }
  });

  const cexAgg = aggregateCexBalances(cexBalanceByAddress, SUPPLY_CEX_WALLETS);
  const nowDate = nowFn();
  const nowIso = (nowDate instanceof Date ? nowDate : new Date(nowDate)).toISOString();
  const observation = buildSupplyObservation({
    day: nowIso.slice(0, 10),
    height: thorHeight || null,
    blockTime: nowIso,
    runePriceUsd,
    totalSupplyRune,
    maxSupplyRune,
    reserveRune,
    bondedRune,
    pooledRune,
    treasuryRune,
    cexByExchange: cexAgg.byExchange,
    cexTotalRune: cexAgg.total,
    systemIncomeBurnedRune: burnSummary.totalBurnedRune,
    systemIncomeBurnRateBps: burnRateBps,
    complete: warnings.length === 0,
    warnings
  });

  return {
    observation,
    treasuryWallets,
    cexWallets: cexAgg.wallets
  };
}

export async function buildSupplyReadModel(client, options = {}) {
  const loadRows = options.loadRows || loadSupplyDailyRows;
  const loadLive = options.fetchLive || fetchLiveSupplySnapshot;
  const [daily, live] = await Promise.all([
    loadRows(client, options),
    loadLive(client, options)
  ]);

  const orderedDaily = [...daily]
    .filter((row) => row?.day && row.total_supply_rune !== null)
    .sort((a, b) => a.day.localeCompare(b.day));

  const comparisonRow = orderedDaily.length >= 30
    ? orderedDaily[orderedDaily.length - 30]
    : orderedDaily[0] || null;

  const exchanges = SUPPLY_CEX_EXCHANGES.map((exchange) => {
    const wallets = live.cexWallets
      .filter((wallet) => wallet.exchangeId === exchange.id)
      .sort((a, b) => b.rune - a.rune);
    const liveRune = wallets.reduce((sum, wallet) => sum + wallet.rune, 0);
    const priorRune = comparisonRow?.cex_by_exchange?.[exchange.id] ?? null;
    const change30dRune = priorRune !== null ? liveRune - priorRune : null;
    return {
      id: exchange.id,
      name: exchange.name,
      color: exchange.color,
      rune: liveRune,
      usd: live.observation.rune_price_usd !== null ? liveRune * live.observation.rune_price_usd : null,
      change_30d_rune: change30dRune,
      wallet_count: wallets.length,
      active_wallet_count: wallets.filter((wallet) => wallet.rune >= 1).length,
      wallets: wallets.map((wallet) => ({
        label: wallet.label,
        address: wallet.address,
        role: wallet.role,
        source: wallet.source,
        note: wallet.note || '',
        rune: wallet.rune,
        usd: live.observation.rune_price_usd !== null ? wallet.rune * live.observation.rune_price_usd : null
      }))
    };
  }).sort((a, b) => b.rune - a.rune || a.name.localeCompare(b.name));

  return {
    schema_version: SUPPLY_SCHEMA_VERSION,
    as_of: live.observation.block_time,
    original_supply_rune: ORIGINAL_RUNE_SUPPLY,
    start_date: orderedDaily[0]?.day || live.observation.day,
    end_date: orderedDaily.at(-1)?.day || live.observation.day,
    stale: false,
    current: live.observation,
    treasury_wallets: live.treasuryWallets,
    exchanges,
    cex_comparison_day: comparisonRow?.day || null,
    daily: orderedDaily,
    coverage: {
      observed_days: orderedDaily.length,
      expected_days: orderedDaily.length,
      archive_earliest_height: SUPPLY_ARCHIVE_EARLIEST_HEIGHT,
      tracked_exchange_count: SUPPLY_CEX_EXCHANGES.length,
      tracked_wallet_count: SUPPLY_CEX_WALLETS.length,
      active_exchange_count: exchanges.filter((ex) => ex.rune >= 100).length
    },
    warnings: live.observation.warnings || []
  };
}

function buildSupplyRevision(model, height) {
  const stamp = model?.publishedAt || model?.generatedAt || new Date().toISOString();
  const normalizedHeight = Number.isFinite(Number(height)) && Number(height) > 0
    ? Math.trunc(Number(height))
    : 0;
  return `${stamp}#${normalizedHeight}`;
}

export async function refreshSupplyReadModel(options = {}) {
  const lockRunner = options.lockRunner || withAdvisoryLock;
  const publish = options.publish || buildAndPublishReadModel;
  const notify = options.notifyModelReady || notifyModelReady;

  return lockRunner(SUPPLY_LOCK_KEY, async (client) => {
    const published = await publish({
      modelKey: SUPPLY_MODEL_KEY,
      schemaVersion: SUPPLY_SCHEMA_VERSION,
      ttlMs: SUPPLY_TTL_MS,
      client,
      now: options.now,
      build: () => (options.buildReadModel || buildSupplyReadModel)(client, options)
    });
    const height = published?.payload?.current?.height ?? null;
    const revision = buildSupplyRevision(published, height);
    await notify(client, {
      model: SUPPLY_MODEL_KEY,
      revision,
      height
    }).catch(() => {});
    return {
      committed: true,
      height,
      revision,
      observed_days: published?.payload?.coverage?.observed_days ?? 0,
      cex_rune: published?.payload?.current?.cex_rune ?? null
    };
  });
}

export function createSupplyWakeHandler(options = {}) {
  const enabled = options.enabled !== false;
  const now = options.now || Date.now;
  const setTimeoutFn = options.setTimeoutFn || setTimeout;
  const clearTimeoutFn = options.clearTimeoutFn || clearTimeout;
  const log = options.log || (() => {});
  const minSpacingMs = positiveInt(options.minSpacingMs, SUPPLY_LIVE_MIN_SPACING_MS);
  const coldRefreshMaxAgeMs = positiveInt(options.coldRefreshMaxAgeMs, SUPPLY_COLD_REFRESH_MAX_AGE_MS);
  const errorBackoffBaseMs = positiveInt(options.errorBackoffBaseMs, SUPPLY_ERROR_BACKOFF_BASE_MS);
  const errorBackoffMaxMs = positiveInt(options.errorBackoffMaxMs, SUPPLY_ERROR_BACKOFF_MAX_MS);
  const refreshFn = options.refresh || (() => refreshSupplyReadModel({ includeLegacyWallets: false }));

  let stopped = false;
  let timer = null;
  let inFlightPromise = null;
  let pendingRefresh = false;
  let lastRefreshAtMs = 0;
  let consecutiveErrors = 0;
  let errorBackoffUntilMs = 0;

  const stats = {
    wakesReceived: 0,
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

  function scheduleFlush() {
    if (stopped || !enabled || inFlightPromise || timer != null || !pendingRefresh) return;
    const currentMs = now();
    const elapsed = lastRefreshAtMs > 0 ? Math.max(0, currentMs - lastRefreshAtMs) : minSpacingMs;
    const spacingDelay = Math.max(0, minSpacingMs - elapsed);
    const backoffDelay = errorBackoffUntilMs > currentMs ? (errorBackoffUntilMs - currentMs) : 0;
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
    if (!pendingRefresh) return null;

    clearTimer();
    pendingRefresh = false;
    stats.refreshesStarted += 1;

    const runPromise = (async () => {
      try {
        const result = await refreshFn();
        lastRefreshAtMs = now();
        consecutiveErrors = 0;
        errorBackoffUntilMs = 0;
        if (result?.committed) stats.refreshesCommitted += 1;
        return result;
      } catch (error) {
        stats.errors += 1;
        stats.lastError = error?.message || String(error);
        const failedAt = now();
        lastRefreshAtMs = failedAt;
        consecutiveErrors += 1;
        const backoffMs = Math.min(
          errorBackoffMaxMs,
          errorBackoffBaseMs * (2 ** Math.min(5, consecutiveErrors - 1))
        );
        errorBackoffUntilMs = failedAt + backoffMs;
        log(`Supply live refresh failed: ${stats.lastError}`);
        return null;
      }
    })().finally(() => {
      inFlightPromise = null;
      if (!stopped && pendingRefresh) {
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
    const needsRefresh = Boolean(wake?.forceWarm)
      || lastRefreshAtMs === 0
      || (currentMs - lastRefreshAtMs) >= coldRefreshMaxAgeMs;
    if (needsRefresh) {
      pendingRefresh = true;
      scheduleFlush();
    }
    return true;
  }

  async function stop() {
    stopped = true;
    clearTimer();
    pendingRefresh = false;
    if (inFlightPromise) {
      await inFlightPromise.catch(() => {});
    }
  }

  function getState() {
    return {
      enabled,
      stopped,
      lastRefreshAtMs,
      pendingRefresh,
      inFlight: Boolean(inFlightPromise),
      stats: { ...stats }
    };
  }

  return {
    handleWake,
    flushNow,
    stop,
    getState
  };
}
