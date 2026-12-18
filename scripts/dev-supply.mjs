/**
 * Local Vite dev middleware for `/__dev/supply` and CLI cache warmer.
 *
 * Fetches real same-height Cosmos bank + THORNode supply composition across:
 *   - Live current snapshot (all 23 verified CEX wallets, 4 Treasury wallets,
 *     Reserve/Bond/Pool modules, total bank supply, MaxRuneSupply, burn rate,
 *     RUNE price, and burn-tracker cumulative system income burn)
 *   - Daily completed UTC day-end snapshots across Liquify's archive window
 *     (reusing exact resolved UTC day-end block anchors from `pol-tvl` so zero
 *     RPC binary search is needed), permanently cached per completed UTC day on
 *     disk under `.boonetools-cache/dev/supply/state-v1.json`.
 *
 * Run `node scripts/dev-supply.mjs --warm` to pre-warm the daily cache.
 */

import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { requestFromProviders } from '../shared/provider-client.js';
import { LIQUIFY_THORNODE, THORNODE_PUBLIC_URLS } from '../shared/thorchain-providers.js';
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
} from '../shared/supply/model.js';

const CACHE_DIR = path.resolve(process.cwd(), '.boonetools-cache/dev/supply');
const DAILY_CACHE_FILE = path.join(CACHE_DIR, `daily-v${SUPPLY_SCHEMA_VERSION}.json`);
const LIVE_CACHE_TTL_MS = 60_000;
const DAY_CONCURRENCY = 3;
const QUERY_CONCURRENCY = 6;
const DAY_PAUSE_MS = 120;

const HISTORICAL_CEX_WALLETS = SUPPLY_CEX_WALLETS.filter((wallet) => wallet.activeHistorical);
const HISTORICAL_TREASURY_WALLETS = SUPPLY_TREASURY_WALLETS.filter((wallet) => wallet.activeHistorical);

function sleep(ms) {
  return ms > 0 ? new Promise((resolve) => setTimeout(resolve, ms)) : Promise.resolve();
}

async function mapWithConcurrency(items, concurrency, worker) {
  const results = new Array(items.length);
  let cursor = 0;
  async function run() {
    while (cursor < items.length) {
      const idx = cursor++;
      results[idx] = await worker(items[idx], idx);
    }
  }
  await Promise.all(
    Array.from({ length: Math.min(items.length, Math.max(1, concurrency)) }, () => run())
  );
  return results;
}

async function fetchThorJson(endpoint, { historical = false, timeoutMs = 12_000 } = {}) {
  return requestFromProviders({
    bases: historical ? [LIQUIFY_THORNODE] : THORNODE_PUBLIC_URLS,
    path: endpoint,
    timeoutMs
  });
}

async function fetchBankRune(address, height = null) {
  const suffix = height ? `&height=${Math.trunc(Number(height))}` : '';
  const payload = await fetchThorJson(
    `/cosmos/bank/v1beta1/balances/${encodeURIComponent(address)}/by_denom?denom=rune${suffix}`,
    { historical: Boolean(height) }
  );
  return e8ToRune(payload?.balance?.amount ?? '0') ?? 0;
}

async function fetchTotalRuneSupply(height = null) {
  const suffix = height ? `&height=${Math.trunc(Number(height))}` : '';
  const payload = await fetchThorJson(
    `/cosmos/bank/v1beta1/supply/by_denom?denom=rune${suffix}`,
    { historical: Boolean(height) }
  );
  const amount = e8ToRune(payload?.amount?.amount);
  if (amount === null || amount <= 0) {
    throw new Error(`Invalid bank RUNE supply response${height ? ` at height ${height}` : ''}`);
  }
  return amount;
}

async function fetchPolTvlAnchors() {
  const response = await fetch('https://boone.tools/functions/v1/pol-tvl', {
    headers: { Accept: 'application/json' },
    signal: AbortSignal.timeout(15_000)
  });
  if (!response.ok) {
    throw new Error(`pol-tvl anchors request failed (${response.status})`);
  }
  const payload = await response.json();
  const rows = Array.isArray(payload?.daily) ? payload.daily : [];
  return rows
    .filter((row) => row?.day && Number(row?.height) >= SUPPLY_ARCHIVE_EARLIEST_HEIGHT)
    .map((row) => ({
      day: String(row.day).slice(0, 10),
      height: Math.trunc(Number(row.height)),
      blockTime: row.block_time || null,
      runePriceUsd: Number.isFinite(Number(row.rune_price_usd)) ? Number(row.rune_price_usd) : null
    }))
    .sort((a, b) => a.day.localeCompare(b.day));
}

async function fetchBurnTrackerSummary() {
  try {
    const response = await fetch('https://boone.tools/functions/v1/burn-tracker', {
      headers: { Accept: 'application/json' },
      signal: AbortSignal.timeout(10_000)
    });
    if (!response.ok) return null;
    const payload = await response.json();
    return {
      totalBurnedRune: e8ToRune(payload?.summary?.total_burned_e8),
      burnRateBps: Number.isFinite(Number(payload?.summary?.burn_rate_bps))
        ? Math.trunc(Number(payload.summary.burn_rate_bps))
        : null,
      daily: Array.isArray(payload?.daily) ? payload.daily : []
    };
  } catch {
    return null;
  }
}

async function readDailyCache() {
  try {
    const raw = JSON.parse(await readFile(DAILY_CACHE_FILE, 'utf8'));
    if (raw?.schema_version === SUPPLY_SCHEMA_VERSION && raw?.days && typeof raw.days === 'object') {
      return raw.days;
    }
  } catch {
    // Cache not yet initialized.
  }
  return {};
}

async function writeDailyCache(daysByDate) {
  await mkdir(CACHE_DIR, { recursive: true });
  await writeFile(
    DAILY_CACHE_FILE,
    JSON.stringify({
      schema_version: SUPPLY_SCHEMA_VERSION,
      updated_at: new Date().toISOString(),
      days: daysByDate
    }, null, 2),
    'utf8'
  );
}

async function collectHistoricalDay(anchor, burnByDay = new Map()) {
  const { day, height, blockTime, runePriceUsd } = anchor;
  const warnings = [];
  const [totalSupplyRune, reserveRune, bondedRune, pooledRune, networkFallback] = await Promise.all([
    fetchTotalRuneSupply(height),
    fetchBankRune(SUPPLY_PROTOCOL_MODULES.reserve.address, height),
    fetchBankRune(SUPPLY_PROTOCOL_MODULES.bond.address, height),
    fetchBankRune(SUPPLY_PROTOCOL_MODULES.pool.address, height),
    runePriceUsd === null
      ? fetchThorJson(`/thorchain/network?height=${height}`, { historical: true }).catch(() => null)
      : Promise.resolve(null)
  ]);

  const resolvedPrice = runePriceUsd ?? e8ToRune(networkFallback?.rune_price_in_tor);

  const treasuryBalances = await mapWithConcurrency(
    HISTORICAL_TREASURY_WALLETS,
    QUERY_CONCURRENCY,
    async (wallet) => fetchBankRune(wallet.address, height).catch((err) => {
      warnings.push(`${wallet.label}: ${err.message}`);
      return 0;
    })
  );
  const treasuryRune = treasuryBalances.reduce((sum, val) => sum + val, 0);

  /** @type {Record<string, number>} */
  const cexBalanceByAddress = {};
  await mapWithConcurrency(HISTORICAL_CEX_WALLETS, QUERY_CONCURRENCY, async (wallet) => {
    try {
      cexBalanceByAddress[wallet.address] = await fetchBankRune(wallet.address, height);
    } catch (err) {
      warnings.push(`${wallet.label}: ${err.message}`);
      cexBalanceByAddress[wallet.address] = 0;
    }
  });

  const cexAgg = aggregateCexBalances(cexBalanceByAddress, SUPPLY_CEX_WALLETS);
  const burnRow = burnByDay.get(day) || null;
  const systemIncomeBurnedRune = burnRow ? e8ToRune(burnRow.cumulative_burn_e8) : null;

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

async function fetchLiveSupplySnapshot(burnSummary) {
  const warnings = [];
  const [totalSupplyRune, mimir, network, lastblock, reserveRune, bondedRune, pooledRune] = await Promise.all([
    fetchTotalRuneSupply(),
    fetchThorJson('/thorchain/mimir').catch((err) => {
      warnings.push(`mimir: ${err.message}`);
      return {};
    }),
    fetchThorJson('/thorchain/network').catch((err) => {
      warnings.push(`network: ${err.message}`);
      return {};
    }),
    fetchThorJson('/thorchain/lastblock').catch(() => []),
    fetchBankRune(SUPPLY_PROTOCOL_MODULES.reserve.address),
    fetchBankRune(SUPPLY_PROTOCOL_MODULES.bond.address),
    fetchBankRune(SUPPLY_PROTOCOL_MODULES.pool.address)
  ]);

  const thorHeight = Array.isArray(lastblock)
    ? Math.max(0, ...lastblock.map((row) => Math.trunc(Number(row?.thorchain) || 0)))
    : 0;
  const runePriceUsd = e8ToRune(network?.rune_price_in_tor);
  const maxSupplyRune = e8ToRune(mimir?.MAXRUNESUPPLY);
  const burnRateBps = Number.isFinite(Number(mimir?.SYSTEMINCOMEBURNRATEBPS))
    ? Math.trunc(Number(mimir.SYSTEMINCOMEBURNRATEBPS))
    : (burnSummary?.burnRateBps ?? null);

  const treasuryWallets = await mapWithConcurrency(SUPPLY_TREASURY_WALLETS, QUERY_CONCURRENCY, async (wallet) => {
    try {
      const rune = await fetchBankRune(wallet.address);
      return { ...wallet, rune };
    } catch (err) {
      warnings.push(`${wallet.label}: ${err.message}`);
      return { ...wallet, rune: 0 };
    }
  });
  const treasuryRune = treasuryWallets.reduce((sum, row) => sum + row.rune, 0);

  /** @type {Record<string, number>} */
  const cexBalanceByAddress = {};
  await mapWithConcurrency(SUPPLY_CEX_WALLETS, QUERY_CONCURRENCY, async (wallet) => {
    try {
      cexBalanceByAddress[wallet.address] = await fetchBankRune(wallet.address);
    } catch (err) {
      warnings.push(`${wallet.label}: ${err.message}`);
      cexBalanceByAddress[wallet.address] = 0;
    }
  });

  const cexAgg = aggregateCexBalances(cexBalanceByAddress, SUPPLY_CEX_WALLETS);
  const nowIso = new Date().toISOString();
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
    systemIncomeBurnedRune: burnSummary?.totalBurnedRune ?? null,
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

export async function buildDevSupplyPayload({ onProgress = null, skipMissingBackfill = false } = {}) {
  const [cachedDays, anchors, burnSummary] = await Promise.all([
    readDailyCache(),
    fetchPolTvlAnchors().catch(() => []),
    fetchBurnTrackerSummary()
  ]);

  const burnByDay = new Map();
  for (const row of burnSummary?.daily || []) {
    if (row?.day) burnByDay.set(String(row.day).slice(0, 10), row);
  }

  const daysByDate = { ...cachedDays };
  const pendingAnchors = skipMissingBackfill
    ? []
    : anchors.filter((anchor) => !daysByDate[anchor.day]?.complete);

  if (pendingAnchors.length > 0) {
    let completed = 0;
    let dirty = 0;
    await mapWithConcurrency(pendingAnchors, DAY_CONCURRENCY, async (anchor) => {
      try {
        const obs = await collectHistoricalDay(anchor, burnByDay);
        daysByDate[anchor.day] = obs;
        dirty += 1;
        completed += 1;
        if (onProgress) onProgress({ completed, total: pendingAnchors.length, day: anchor.day, ok: true });
        if (dirty >= 10) {
          dirty = 0;
          await writeDailyCache(daysByDate);
        }
      } catch (err) {
        completed += 1;
        if (onProgress) onProgress({ completed, total: pendingAnchors.length, day: anchor.day, ok: false, error: err.message });
      }
      await sleep(DAY_PAUSE_MS);
    });
    await writeDailyCache(daysByDate);
  }

  const live = await fetchLiveSupplySnapshot(burnSummary);
  const daily = Object.values(daysByDate)
    .filter((row) => row?.day && row.total_supply_rune !== null)
    .sort((a, b) => a.day.localeCompare(b.day));

  // Compute 30D per-exchange CEX change against the day ~30 days prior (or earliest available).
  const comparisonRow = daily.length >= 30 ? daily[daily.length - 30] : daily[0] || null;
  const exchanges = SUPPLY_CEX_EXCHANGES.map((exchange) => {
    const wallets = live.cexWallets
      .filter((w) => w.exchangeId === exchange.id)
      .sort((a, b) => b.rune - a.rune);
    const liveRune = wallets.reduce((sum, w) => sum + w.rune, 0);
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
      active_wallet_count: wallets.filter((w) => w.rune >= 1).length,
      wallets: wallets.map((w) => ({
        label: w.label,
        address: w.address,
        role: w.role,
        source: w.source,
        note: w.note || '',
        rune: w.rune,
        usd: live.observation.rune_price_usd !== null ? w.rune * live.observation.rune_price_usd : null
      }))
    };
  }).sort((a, b) => b.rune - a.rune || a.name.localeCompare(b.name));

  return {
    schema_version: SUPPLY_SCHEMA_VERSION,
    as_of: live.observation.block_time,
    original_supply_rune: ORIGINAL_RUNE_SUPPLY,
    start_date: daily[0]?.day || live.observation.day,
    end_date: daily.at(-1)?.day || live.observation.day,
    stale: false,
    current: live.observation,
    treasury_wallets: live.treasuryWallets,
    exchanges,
    cex_comparison_day: comparisonRow?.day || null,
    daily,
    coverage: {
      observed_days: daily.length,
      expected_days: anchors.length || daily.length,
      archive_earliest_height: SUPPLY_ARCHIVE_EARLIEST_HEIGHT,
      tracked_exchange_count: SUPPLY_CEX_EXCHANGES.length,
      tracked_wallet_count: SUPPLY_CEX_WALLETS.length,
      active_exchange_count: exchanges.filter((ex) => ex.rune >= 100).length
    },
    warnings: live.observation.warnings || []
  };
}

export function createSupplyDevPlugin() {
  let cachedPayload = null;
  let cachedAt = 0;
  let inflight = null;

  return {
    name: 'boonetools-supply-dev',
    configureServer(server) {
      server.middlewares.use('/__dev/supply', async (req, res) => {
        const url = new URL(req.url || '/', 'http://127.0.0.1');
        const force = url.searchParams.has('ts') || url.searchParams.get('force') === '1';
        try {
          if (!force && cachedPayload && Date.now() - cachedAt < LIVE_CACHE_TTL_MS) {
            res.setHeader('Content-Type', 'application/json; charset=utf-8');
            res.end(JSON.stringify(cachedPayload));
            return;
          }
          if (!inflight) {
            inflight = buildDevSupplyPayload().finally(() => {
              inflight = null;
            });
          }
          const payload = await inflight;
          cachedPayload = payload;
          cachedAt = Date.now();
          res.setHeader('Content-Type', 'application/json; charset=utf-8');
          res.end(JSON.stringify(payload));
        } catch (error) {
          res.statusCode = 502;
          res.setHeader('Content-Type', 'application/json; charset=utf-8');
          res.end(JSON.stringify({ error: error?.message || 'Failed to build dev supply snapshot' }));
        }
      });
    }
  };
}

// Allow CLI warming: `node scripts/dev-supply.mjs --warm`
const isDirectRun = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isDirectRun && process.argv.includes('--warm')) {
  console.log('Warming Supply daily archive cache from Liquify...');
  const payload = await buildDevSupplyPayload({
    onProgress: ({ completed, total, day, ok, error }) => {
      if (completed === 1 || completed === total || completed % 10 === 0 || !ok) {
        console.log(`  [${completed}/${total}] ${day} ${ok ? 'OK' : `ERR: ${error}`}`);
      }
    }
  });
  console.log(
    `Done! ${payload.daily.length} daily observations (${payload.start_date} -> ${payload.end_date}), `
    + `live total=${(payload.current.total_supply_rune / 1e6).toFixed(2)}M RUNE, `
    + `tracked CEX=${(payload.current.cex_rune / 1e6).toFixed(2)}M RUNE`
  );
}
