/**
 * Network loaders for the Position Tracker. Each loader tolerates per-address
 * failures so one bad lookup never blanks the whole portfolio.
 */

import { booneToolsApi, midgard, thornode } from '../api/index.js';
import { getChurnState, getLeaveStatus, getNodes } from '../utils/nodes.js';
import { isEmptyUnknownNode, selectReusableBondNode } from '../bond-tracker/shared-nodes.js';
import { fromBaseUnit } from '../utils/blockchain.js';
import { isThorAddress } from './addresses.js';
import {
  buildBondRows,
  buildLpRows,
  buildPriceMap,
  buildTcyClaimRows,
  buildTcyRows
} from './model.js';
import { buildChurnHistory } from './bond-history.js';
import { loadBondYieldGate } from './bond-yield.js';
import { createBondRewardLoader, heightCheckedFetch } from './bond-rewards.js';

let bondRewardLoader;

const MIDGARD_MEMBER_BATCH = 10;
const LOOKUP_CONCURRENCY = 6;
// Prefer Liquify first for interactive per-address lookups (fast 40-300ms responses,
// with automatic failover to NativeSwap on cooldown/error) and cap per-provider stall at 5s.
const INTERACTIVE_THORNODE_OPTS = { cache: false, providerMode: 'fallback', timeoutMs: 5000 };
export const TCY_DISTRIBUTION_TTL_MS = 30 * 60 * 1000;
const tcyDistributionCache = new Map();

export function clearTcyDistributionCache() {
  tcyDistributionCache.clear();
}

async function mapLimited(items, limit, task) {
  const results = new Array(items.length);
  let cursor = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (cursor < items.length) {
      const index = cursor++;
      results[index] = await task(items[index], index);
    }
  });
  await Promise.all(workers);
  return results;
}

function isNotFound(error) {
  const status = Number(error?.status ?? error?.cause?.status);
  const message = String(error?.message || '');
  return status === 404 || status === 400 || /\b(404|400)\b|doesn't exist|not found/i.test(message);
}

function reusableSnapshotNode(node, meta) {
  if (isEmptyUnknownNode(node)) return true;
  const providers = node?.bond_providers?.providers;
  if (!node?.node_address || (providers !== null && !Array.isArray(providers))) return false;
  if ((providers || []).some((provider) => !provider?.bond_address || !/^\d+$/.test(String(provider.bond ?? '')))) return false;
  // Empty provider lists are legitimate (including THORNode's null lists).
  // They have no position to price, so missing award/fee fields are irrelevant.
  const observation = providers?.length ? node : {
    ...node,
    current_award: node.current_award ?? '0',
    bond_providers: { ...node.bond_providers, providers: [], node_operator_fee: node.bond_providers.node_operator_fee ?? '0' }
  };
  return !!selectReusableBondNode([observation], node.node_address, meta);
}

export async function loadNodes({ fresh = false, blockHeight = 0, fetchImpl = globalThis.fetch } = {}) {
  if (Number.isSafeInteger(blockHeight) && blockHeight > 0) {
    return thornode.fetch('/thorchain/nodes', { blockHeight, cache: false, coreSnapshot: false, fetchImpl });
  }
  if (fresh) return thornode.fetch('/thorchain/nodes', { cache: false, coreSnapshot: false });
  try {
    const snapshot = await booneToolsApi.get('/network-snapshot', { query: { field: 'nodes', include_meta: 'true' } });
    const nodes = snapshot?.value;
    if (!snapshot?.stale && Array.isArray(nodes) && nodes.length
      && nodes.every((node) => reusableSnapshotNode(node, snapshot.field_meta))) {
      const usable = nodes.filter((node) => !isEmptyUnknownNode(node));
      if (usable.length) return usable;
    }
  } catch {
    // fall through to THORNode
  }
  return getNodes({ cache: false });
}

/** Shared market context: prices, pools, churn timing. */
export async function loadMarket() {
  const [network, pools, churnState] = await Promise.all([
    thornode.getNetwork({ cache: false }),
    thornode.getPools({ cache: false }),
    getChurnState().catch(() => null)
  ]);
  const runePriceUsd = fromBaseUnit(network?.rune_price_in_tor);
  const prices = buildPriceMap(pools, runePriceUsd);
  return {
    runePriceUsd,
    tcyPriceUsd: prices['THOR.TCY'] || 0,
    prices,
    pools: (Array.isArray(pools) ? pools : []).filter((pool) => pool.status === 'Available'),
    churnState
  };
}

export async function loadBonds(addresses, market, { fresh = false } = {}) {
  const thorAddresses = addresses.filter(isThorAddress);
  if (thorAddresses.length === 0) return { rows: [], nodes: [] };
  bondRewardLoader ??= createBondRewardLoader(
    async (blockHeight) => {
      let verified = false;
      const network = await thornode.getNetwork({ blockHeight, cache: false, coreSnapshot: false,
        fetchImpl: heightCheckedFetch(blockHeight, (value) => { verified = value; }) });
      if (!verified) throw new Error('Bond reward response height is unverified');
      return network;
    },
    async (blockHeight) => {
      let verified = false;
      const vaults = await thornode.getVaults({ blockHeight, cache: false, coreSnapshot: false,
        fetchImpl: heightCheckedFetch(blockHeight, (value) => { verified = value; }) });
      return verified ? vaults : null;
    }
  );
  // Align awards and reward-pool balances to the churn clock's observed block.
  // A fresh clock is loaded on every portfolio refresh, including manual refresh.
  const blockHeight = Number(market.churnState?.currentHeight);
  let nodesVerified = false;
  const [nodes, bondRewardContext] = await Promise.all([
    loadNodes({ fresh, blockHeight, fetchImpl: heightCheckedFetch(blockHeight, (value) => { nodesVerified = value; }) }),
    bondRewardLoader(market.churnState)
  ]);
  return {
    nodes,
    rows: buildBondRows({
      nodes,
      addresses: thorAddresses,
      runePriceUsd: market.runePriceUsd,
      churnState: market.churnState,
      bondRewardContext: nodesVerified ? bondRewardContext : null,
      getLeave: getLeaveStatus
    })
  };
}

export async function loadLiquidity(addresses, market, { fresh = false } = {}) {
  const batches = [];
  for (let i = 0; i < addresses.length; i += MIDGARD_MEMBER_BATCH) {
    batches.push(addresses.slice(i, i + MIDGARD_MEMBER_BATCH));
  }

  const errors = [];
  const memberPools = (await Promise.all(batches.map(async (batch) => {
    try {
      const member = await midgard.getMember(batch.join(','), { cache: !fresh });
      return member?.pools || [];
    } catch (error) {
      if (!isNotFound(error)) errors.push(error.message);
      return [];
    }
  }))).flat();

  const active = memberPools.filter((pool) => Number(pool.liquidityUnits) > 0);
  const providers = {};
  await mapLimited(active, LOOKUP_CONCURRENCY, async (pool) => {
    const lookup = pool.runeAddress || pool.assetAddress;
    try {
      providers[`${pool.pool}|${lookup}`] = await thornode.getLiquidityProvider(pool.pool, lookup, INTERACTIVE_THORNODE_OPTS);
    } catch {
      // Keep Midgard deposit totals when the live redeem lookup fails.
    }
  });

  return {
    rows: buildLpRows({ memberPools, providers, addresses, prices: market.prices }),
    errors
  };
}

// Share the bank lookup between liquid TCY and native RUNE holdings. Follow
// pagination so synth/trade denominations cannot hide either native balance.
async function loadWalletBalance(address) {
  let page = await thornode.getBalance(address, INTERACTIVE_THORNODE_OPTS);
  const balances = [];
  const seen = new Set();
  while (true) {
    if (!Array.isArray(page?.balances) || page.balances.some((coin) => !coin?.denom || !/^\d+$/.test(String(coin.amount)))) {
      throw new Error('Invalid wallet balance response');
    }
    balances.push(...page.balances);
    const key = page.pagination?.next_key;
    if (!key) return { balances };
    if (seen.has(key)) throw new Error('Wallet balance pagination did not advance');
    seen.add(key);
    page = await thornode.fetch(
      `/cosmos/bank/v1beta1/balances/${address}?pagination.key=${encodeURIComponent(key)}`,
      INTERACTIVE_THORNODE_OPTS
    );
  }
}

function isAbsentTcyStaker(error) {
  const seen = new Set();
  for (let cause = error; cause && !seen.has(cause); cause = cause.cause) {
    seen.add(cause);
    // A transport 404 alone says nothing about whether the address has a stake.
    if (/\bTCYStaker doesn't exist\b/i.test(`${cause.message || ''} ${typeof cause.body === 'string' ? cause.body : JSON.stringify(cause.body || '')}`)) return true;
  }
  return false;
}

async function loadTcyStaker(address) {
  try {
    const staker = await thornode.fetch(`/thorchain/tcy_staker/${address}`, {
      ...INTERACTIVE_THORNODE_OPTS,
      // "TCYStaker doesn't exist" (HTTP 400) is an authoritative domain response;
      // stop immediately rather than failing over to a second provider.
      shouldStop: (error) => isAbsentTcyStaker(error)
    });
    if (!/^\d+$/.test(String(staker?.amount)) || !Number.isFinite(Number(staker.amount))) {
      throw new Error('Invalid TCY stake response');
    }
    return staker;
  } catch (error) {
    if (isAbsentTcyStaker(error)) return { amount: '0' };
    throw error;
  }
}

/** TCY positions and shared native wallet balances for tracked THOR addresses. */
export async function loadTcy(addresses, market, { fresh = false, nowMs = Date.now() } = {}) {
  const thorAddresses = addresses.filter(isThorAddress);
  const otherAddresses = addresses.filter((address) => !isThorAddress(address));
  const stakers = {};
  const balances = {};
  const distributions = {};
  const claims = [];
  const walletBalances = {};
  const errors = [];

  await mapLimited(thorAddresses, LOOKUP_CONCURRENCY, async (address) => {
    const cached = tcyDistributionCache.get(address);
    const cacheFresh = Boolean(cached && nowMs - cached.at < TCY_DISTRIBUTION_TTL_MS);
    // Start Midgard distribution fetch in parallel whenever we know we will need it;
    // only wait for staker first when a stale empty cache can skip Midgard for zero-stake auto-refresh.
    const needsStakerCheckBeforeDistribution = !fresh && !cacheFresh && cached?.empty === true;
    const distributionPromise = (!fresh && cacheFresh)
      ? Promise.resolve(cached.value)
      : needsStakerCheckBeforeDistribution
        ? null
        : midgard.getTCYDistribution(address, { cache: !fresh }).catch(() => null);

    const [staker, balance, eagerDistribution] = await Promise.all([
      loadTcyStaker(address).catch(() => {
        errors.push(`TCY stake for …${address.slice(-4)} is unavailable`);
        return null;
      }),
      loadWalletBalance(address).catch(() => {
        errors.push(`wallet balance for …${address.slice(-4)} is unavailable`);
        return null;
      }),
      distributionPromise
    ]);

    const hasStake = staker !== null && Number(staker.amount || 0) > 0;
    const skipEmptyZeroStake = needsStakerCheckBeforeDistribution && staker !== null && !hasStake;
    let distribution;

    if (!fresh && (cacheFresh || skipEmptyZeroStake)) {
      distribution = cached.value;
    } else {
      distribution = distributionPromise
        ? eagerDistribution
        : await midgard.getTCYDistribution(address, { cache: !fresh }).catch(() => null);
      if (distribution) {
        const list = Array.isArray(distribution?.distributions) ? distribution.distributions : [];
        tcyDistributionCache.set(address, {
          at: nowMs,
          value: distribution,
          empty: list.length === 0
        });
      }
    }

    stakers[address] = staker;
    walletBalances[address] = balance;
    const tcy = (balance?.balances || []).find((coin) => coin.denom === 'tcy');
    balances[address] = balance ? (tcy?.amount ?? '0') : null;
    if (distribution) distributions[address] = distribution;
  });

  await mapLimited(otherAddresses, LOOKUP_CONCURRENCY, async (address) => {
    try {
      const data = await thornode.fetch(`/thorchain/tcy_claimer/${address}`, INTERACTIVE_THORNODE_OPTS);
      claims.push(...(data?.tcy_claimer || []));
    } catch {
      // No unclaimed TCY for this address.
    }
  });

  return {
    walletBalances,
    errors,
    rows: buildTcyRows({
      addresses: thorAddresses,
      stakers,
      balances,
      distributions,
      tcyPriceUsd: market.tcyPriceUsd,
      runePriceUsd: market.runePriceUsd
    }),
    claimRows: buildTcyClaimRows(claims, market.tcyPriceUsd)
  };
}

// History only moves once a churn, so a short cache keeps tab and focus switches free.
const BOND_HISTORY_TTL_MS = 10 * 60 * 1000;
const BOND_HISTORY_POLLS = 19;
const BOND_HISTORY_POLL_MS = 5000;
const BOND_HISTORY_BUSY_RETRIES = 3;
const BOND_HISTORY_BUSY_BASE_MS = 750;
const bondHistoryCache = new Map();

async function fetchBondHistoryWithBusyRetry(requestOptions) {
  for (let retry = 0; ; retry += 1) {
    try {
      return await booneToolsApi.get('/bond-history', requestOptions);
    } catch (error) {
      const status = Number(error?.status ?? error?.cause?.status);
      const isBusy = status === 503 && /busy|retry/i.test(String(error?.message || ''));
      if (!isBusy || retry >= BOND_HISTORY_BUSY_RETRIES) throw error;
      await new Promise((resolve) => setTimeout(resolve, BOND_HISTORY_BUSY_BASE_MS * (retry + 1)));
    }
  }
}

/**
 * Churn history for one bond address from the BooneTools backend. Cold
 * addresses are queued for the history worker, so poll the cache-only status
 * path until the first snapshot exists (the classic Bond Tracker's contract).
 */
export function loadBondHistory(address, { includeHistorical = false, fresh = false } = {}) {
  const key = `${address}|${includeHistorical ? 1 : 0}`;
  const cached = bondHistoryCache.get(key);
  if (!fresh && cached && Date.now() - cached.at < BOND_HISTORY_TTL_MS) return cached.promise;

  const promise = (async () => {
    let data = null;
    for (let attempt = 0; attempt < BOND_HISTORY_POLLS; attempt += 1) {
      data = await fetchBondHistoryWithBusyRetry({
        headers: attempt === 0 ? { Prefer: 'respond-async' } : {},
        query: {
          bond_address: address,
          include_historical: includeHistorical ? true : '',
          include_bond_txs: true,
          refresh: attempt === 0 ? '' : 'status'
        }
      });
      if (data.refresh_status !== 'queued' || (data.history || []).length > 0) break;
      await new Promise((resolve) => setTimeout(resolve, BOND_HISTORY_POLL_MS));
    }
    if (data?.refresh_status === 'queued' && !(data.history || []).length) {
      throw new Error('bond history is still being built; try again shortly');
    }
    return {
      history: buildChurnHistory(data.history || []),
      txMap: data.bond_tx_map || {},
      hasHistorical: !!data.has_historical
    };
  })();
  bondHistoryCache.set(key, { at: Date.now(), promise });
  promise.catch(() => bondHistoryCache.delete(key));
  return promise;
}

/** Halt flags that gate management actions. */
export async function loadActionGates() {
  const [mimir, yieldGate] = await Promise.all([
    thornode.getAllMimir({ cache: false }).catch(() => ({})),
    loadBondYieldGate(thornode, { fresh: false })
  ]);
  const flag = (key) => Number(mimir?.[key]) >= 1;
  return {
    ...yieldGate,
    globalHalt: yieldGate.globalHalt || flag('HALTCHAINGLOBAL') || flag('HALTTHORCHAIN'),
    lpPaused: flag('PAUSELP'),
    tcyStakingHalted: flag('TCYSTAKINGHALT'),
    tcyUnstakingHalted: flag('TCYUNSTAKINGHALT'),
    tcyClaimingHalted: flag('TCYCLAIMINGHALT'),
    churnHalted: flag('HALTCHURNING')
  };
}
