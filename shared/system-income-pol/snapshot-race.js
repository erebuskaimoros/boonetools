const E8 = 100_000_000n;
const HALF_E8 = 50_000_000n;
const SCORE_SCALE = 1_000_000_000_000_000_000n;
const DEFAULT_POOL_CYCLE_BLOCKS = 43_200;
const DEFAULT_TOP_LIMIT = 3;

// Matches common/chain.go Chain.GetGasAsset() in ThorNode.
const GAS_ASSET_BY_CHAIN = Object.freeze({
  BTC: 'BTC.BTC',
  ETH: 'ETH.ETH',
  BSC: 'BSC.BNB',
  AVAX: 'AVAX.AVAX',
  GAIA: 'GAIA.ATOM',
  BCH: 'BCH.BCH',
  LTC: 'LTC.LTC',
  DOGE: 'DOGE.DOGE',
  BASE: 'BASE.ETH',
  TRON: 'TRON.TRX',
  XRP: 'XRP.XRP',
  SOL: 'SOL.SOL',
  ZEC: 'ZEC.ZEC',
  TAO: 'TAO.TAO',
  XMR: 'XMR.XMR',
  POL: 'POL.POL',
  SUI: 'SUI.SUI',
  NOBLE: 'NOBLE.USDC',
  ADA: 'ADA.ADA',
  DOT: 'DOT.DOT'
});

function parseNonNegativeBigInt(value) {
  if (typeof value === 'bigint') return value >= 0n ? value : null;
  const normalized = String(value ?? '').trim();
  if (!/^\d+$/.test(normalized)) return null;
  return BigInt(normalized);
}

function parseFiniteInt(value) {
  if (value === null || value === undefined || value === '') return null;
  const num = Number(value);
  return Number.isFinite(num) ? Math.trunc(num) : null;
}

function normalizeUpperMap(source) {
  const map = new Map();
  if (!source || typeof source !== 'object') return map;
  for (const [key, value] of Object.entries(source)) {
    const upper = String(key || '').trim().toUpperCase();
    if (!upper) continue;
    const parsed = parseFiniteInt(value);
    if (parsed !== null) map.set(upper, parsed);
  }
  return map;
}

function extractConstantsInt64(constants) {
  if (!constants || typeof constants !== 'object') return new Map();
  const bag = constants.int_64_values && typeof constants.int_64_values === 'object'
    ? constants.int_64_values
    : constants;
  return normalizeUpperMap(bag);
}

// Mirrors ThorNode GetConfigInt64: non-negative mimir overrides the constant;
// negative or absent mimirs fall back to the constant.
function resolveConfigInt64(mimirMap, constantsMap, mimirKey, constantKey = mimirKey) {
  const mimirVal = mimirMap.get(String(mimirKey || '').toUpperCase());
  if (mimirVal !== undefined && mimirVal >= 0) return mimirVal;
  const constVal = constantsMap.get(String(constantKey || '').toUpperCase());
  return constVal !== undefined ? constVal : null;
}

function isHaltActive(mimirVal, height) {
  return mimirVal !== undefined && mimirVal > 0 && (height <= 0 || mimirVal <= height);
}

function isNodePauseActive(mimirVal, height) {
  return mimirVal !== undefined && mimirVal > 0 && height > 0 && mimirVal >= height;
}

function isPositiveMimir(mimirVal) {
  return mimirVal !== undefined && mimirVal > 0;
}

export function extractThorHeightFromLastblock(lastblock) {
  const rows = Array.isArray(lastblock) ? lastblock : [];
  const thor = rows.find((row) => String(row?.chain || '').toUpperCase() === 'THOR');
  return Math.max(0, parseFiniteInt(thor?.thorchain ?? rows[0]?.thorchain) || 0);
}

export function assetMimirKey(asset) {
  return String(asset || '').trim().replace(/\./g, '-').toUpperCase();
}

export function isExternalL1Asset(asset) {
  const raw = String(asset || '').trim().toUpperCase();
  if (!raw || raw.includes('/') || raw.includes('~')) return false;
  const dot = raw.indexOf('.');
  if (dot <= 0 || dot >= raw.length - 1) return false;
  const chain = raw.slice(0, dot);
  return chain !== 'THOR';
}

export function assetChain(asset) {
  const raw = String(asset || '').trim().toUpperCase();
  const dot = raw.indexOf('.');
  return dot > 0 ? raw.slice(0, dot) : '';
}

export function assetTicker(asset) {
  const raw = String(asset || '').trim().toUpperCase();
  const dot = raw.indexOf('.');
  const symbol = dot > 0 ? raw.slice(dot + 1) : raw;
  return symbol.split('-')[0] || symbol || raw;
}

export function shortPoolLabel(asset) {
  const chain = assetChain(asset);
  const ticker = assetTicker(asset);
  return chain && ticker ? `${chain}.${ticker}` : String(asset || '').trim().toUpperCase();
}

export function gasAssetForChain(chain) {
  return GAS_ASSET_BY_CHAIN[String(chain || '').trim().toUpperCase()] || '';
}

export function isGasAsset(asset) {
  const normalized = String(asset || '').trim().toUpperCase();
  const chain = assetChain(normalized);
  const gas = gasAssetForChain(chain);
  return Boolean(gas && normalized === gas);
}

// Mirrors KVStore.IsPOLReserveEligiblePool precedence:
// 1. POLReserveBlacklist-<asset> > 0 => excluded
// 2. POLReserveWhitelist-<asset> > 0 => included
// 3. Gas asset => included
// 4. TorAnchor-<asset> > 0 => included
// 5. Otherwise => excluded
export function isPolReserveEligiblePool(asset, mimirMap) {
  const key = assetMimirKey(asset);
  if (isPositiveMimir(mimirMap.get(`POLRESERVEBLACKLIST-${key}`))) {
    return { eligible: false, reason: 'blacklisted' };
  }
  if (isPositiveMimir(mimirMap.get(`POLRESERVEWHITELIST-${key}`))) {
    return { eligible: true, reason: 'whitelisted' };
  }
  if (isGasAsset(asset)) {
    return { eligible: true, reason: 'gas' };
  }
  if (isPositiveMimir(mimirMap.get(`TORANCHOR-${key}`))) {
    return { eligible: true, reason: 'tor_anchor' };
  }
  return { eligible: false, reason: 'not_eligible' };
}

function resolveActiveDrainSuffix(mimirMap, constantsMap) {
  const drainOn = resolveConfigInt64(mimirMap, constantsMap, 'DRAINPOLON', 'DrainPOLOn');
  if (!drainOn || drainOn <= 0) return null;
  const prefix = 'DRAINPOLPOOL-';
  const active = [];
  for (const [key, val] of mimirMap.entries()) {
    if (key.startsWith(prefix) && val > 0) {
      active.push(key.slice(prefix.length));
    }
  }
  return active.length === 1 ? active[0] : null;
}

export function resolveSnapshotCycleConfig({ mimir = {}, constants = {}, height = 0 } = {}) {
  const mimirMap = normalizeUpperMap(mimir);
  const constantsMap = extractConstantsInt64(constants);
  const polCycle = resolveConfigInt64(mimirMap, constantsMap, 'POLCYCLE', 'POLCycle');
  const poolCycle = resolveConfigInt64(mimirMap, constantsMap, 'POOLCYCLE', 'PoolCycle');
  const cycleKind = polCycle && polCycle > 0 ? 'pol_cycle' : 'pool_cycle';
  const cycleBlocks = cycleKind === 'pol_cycle'
    ? polCycle
    : (poolCycle && poolCycle > 0 ? poolCycle : DEFAULT_POOL_CYCLE_BLOCKS);
  const currentHeight = Math.max(0, parseFiniteInt(height) || 0);
  const lastSnapshotHeight = currentHeight > 0
    ? Math.floor(currentHeight / cycleBlocks) * cycleBlocks
    : null;
  const nextSnapshotHeight = lastSnapshotHeight !== null
    ? lastSnapshotHeight + cycleBlocks
    : null;
  const elapsedBlocks = lastSnapshotHeight !== null
    ? currentHeight - lastSnapshotHeight
    : null;
  const blocksRemaining = nextSnapshotHeight !== null
    ? Math.max(0, nextSnapshotHeight - currentHeight)
    : null;
  const progressPercent = elapsedBlocks !== null
    ? Math.round((elapsedBlocks / cycleBlocks) * 10_000) / 100
    : null;

  return {
    cycleKind,
    cycleBlocks,
    height: currentHeight,
    lastSnapshotHeight,
    nextSnapshotHeight,
    elapsedBlocks,
    blocksRemaining,
    progressPercent
  };
}

// Mirrors ThorNode polReserveMinDepthRuneCutoff(minDepthUSD, dollarsPerRune):
// 2 * R * p / 1e8 < M  <=>  R <= (M * 5e7 - 1) / p
function computeMinDepthRuneCutoff(minPolDepthUsdE8, runePriceUsdE8) {
  if (!minPolDepthUsdE8 || minPolDepthUsdE8 <= 0n || !runePriceUsdE8 || runePriceUsdE8 <= 0n) {
    return null;
  }
  const numerator = minPolDepthUsdE8 * HALF_E8 - 1n;
  if (numerator <= 0n) return null;
  const cutoff = numerator / runePriceUsdE8;
  return cutoff > 0n ? cutoff : null;
}

function normalizeCycleFeesMap(source) {
  const map = new Map();
  if (!source) return map;
  const entries = source instanceof Map ? source.entries() : Object.entries(source);
  for (const [asset, rawFee] of entries) {
    const key = String(asset || '').trim().toUpperCase();
    const fee = parseNonNegativeBigInt(rawFee);
    if (key && fee !== null) map.set(key, fee);
  }
  return map;
}

/**
 * Computes the live POL Reserve fee-snapshot race for the next snapshot window.
 * Mirrors ThorNode's POLReserveCycle / POLReserveSnapshot eligibility and scoring:
 * - Current mainnet (PoolCycle): rolling_pool_liquidity_fee_rune / balance_rune
 * - Future POLCycle + MinPOLDepth: shallowest eligible pools below MinPOLDepth
 *   first, then POLCycle fees / balance_rune.
 */
export function computePolSnapshotRace(input = {}) {
  const pools = Array.isArray(input.pools) ? input.pools : [];
  if (!pools.length) return null;

  const mimirMap = normalizeUpperMap(input.mimir);
  const constantsMap = extractConstantsInt64(input.constants);
  const height = Math.max(
    0,
    parseFiniteInt(input.height) || extractThorHeightFromLastblock(input.lastblock) || 0
  );
  const cycle = resolveSnapshotCycleConfig({
    mimir: input.mimir,
    constants: input.constants,
    height
  });
  const limit = Math.max(1, parseFiniteInt(input.limit) || DEFAULT_TOP_LIMIT);
  const runePriceUsdE8 = parseNonNegativeBigInt(
    input.runePriceUsdE8 ?? input.network?.rune_price_in_tor
  );
  const minPolDepthConfig = resolveConfigInt64(mimirMap, constantsMap, 'MINPOLDEPTH', 'MinPOLDepth');
  const minPolDepthUsdE8 = minPolDepthConfig && minPolDepthConfig > 0
    ? BigInt(minPolDepthConfig)
    : null;
  const depthCutoffRuneE8 = computeMinDepthRuneCutoff(minPolDepthUsdE8, runePriceUsdE8);
  const luviGuardConfig = resolveConfigInt64(
    mimirMap,
    constantsMap,
    'LUVIOVERHANGGUARD',
    'LUVIOverhangGuard'
  );
  const luviOverhangGuard = Boolean(luviGuardConfig && luviGuardConfig > 0);
  const activeDrainSuffix = resolveActiveDrainSuffix(mimirMap, constantsMap);
  const polCycleFeesMap = normalizeCycleFeesMap(input.polCycleFeesByAsset);

  const globalLpPaused = isHaltActive(mimirMap.get('PAUSELP'), height);
  const globalTradingHalted = isHaltActive(mimirMap.get('HALTTRADING'), height)
    || isHaltActive(mimirMap.get('HALTCHAINGLOBAL'), height)
    || isNodePauseActive(mimirMap.get('NODEPAUSECHAINGLOBAL'), height);

  const hasExplicitPolCycleFeeField = cycle.cycleKind === 'pol_cycle' && pools.some(
    (pool) => pool && pool.pol_cycle_liquidity_fee_rune !== undefined && pool.pol_cycle_liquidity_fee_rune !== null
  );
  const useBlockLedgerFees = cycle.cycleKind === 'pol_cycle'
    && !hasExplicitPolCycleFeeField
    && polCycleFeesMap.size > 0;
  const feeSource = cycle.cycleKind === 'pol_cycle'
    ? (hasExplicitPolCycleFeeField
      ? 'thornode-pol-cycle-fee'
      : useBlockLedgerFees
        ? 'block-pool-fees'
        : 'thornode-rolling-cycle-fee')
    : 'thornode-rolling-cycle-fee';

  const belowFloor = [];
  const feeRanked = [];
  let eligiblePoolCount = 0;

  for (const pool of pools) {
    const asset = String(pool?.asset || '').trim();
    if (!isExternalL1Asset(asset)) continue;
    if (String(pool?.status || '') !== 'Available') continue;

    const balanceRuneE8 = parseNonNegativeBigInt(pool?.balance_rune);
    const balanceAssetE8 = parseNonNegativeBigInt(pool?.balance_asset);
    if (!balanceRuneE8 || balanceRuneE8 <= 0n || !balanceAssetE8 || balanceAssetE8 <= 0n) continue;

    const eligibility = isPolReserveEligiblePool(asset, mimirMap);
    if (!eligibility.eligible) continue;

    const chain = assetChain(asset);
    const key = assetMimirKey(asset);
    const gasKey = assetMimirKey(gasAssetForChain(chain));

    // Chain-specific halts and per-pool deposit/LP pauses disqualify this pool.
    // Global PAUSELP / HALTTRADING are reported on the race object instead of
    // emptying the leaderboard so operators can still see the live race.
    if (!globalTradingHalted && pool?.trading_halted === true) continue;
    if (isHaltActive(mimirMap.get(`HALT${chain}TRADING`), height)) continue;
    if (isHaltActive(mimirMap.get(`HALT${chain}CHAIN`), height)) continue;
    if (isHaltActive(mimirMap.get(`SOLVENCYHALT${chain}CHAIN`), height)) continue;
    if (isHaltActive(mimirMap.get(`PAUSELP${chain}`), height)) continue;
    if (isPositiveMimir(mimirMap.get(`PAUSELPDEPOSIT-${key}`))) continue;
    if (isPositiveMimir(mimirMap.get(`RAGNAROK-${key}`))) continue;
    if (gasKey && isPositiveMimir(mimirMap.get(`RAGNAROK-${gasKey}`))) continue;
    if (activeDrainSuffix && key === activeDrainSuffix) continue;

    if (luviOverhangGuard) {
      const synthSupplyE8 = parseNonNegativeBigInt(pool?.synth_supply) || 0n;
      if (synthSupplyE8 > 0n && synthSupplyE8 >= balanceAssetE8 * 2n) continue;
    }

    eligiblePoolCount += 1;

    let feeRuneE8 = 0n;
    if (cycle.cycleKind === 'pol_cycle') {
      if (hasExplicitPolCycleFeeField) {
        feeRuneE8 = parseNonNegativeBigInt(pool?.pol_cycle_liquidity_fee_rune) || 0n;
      } else if (useBlockLedgerFees) {
        feeRuneE8 = polCycleFeesMap.get(asset.toUpperCase()) || 0n;
      } else {
        feeRuneE8 = parseNonNegativeBigInt(pool?.rolling_pool_liquidity_fee_rune) || 0n;
      }
    } else {
      feeRuneE8 = parseNonNegativeBigInt(pool?.rolling_pool_liquidity_fee_rune) || 0n;
    }

    const scoreE18 = feeRuneE8 > 0n ? (feeRuneE8 * SCORE_SCALE) / balanceRuneE8 : 0n;
    const feeToDepthBps = feeRuneE8 > 0n
      ? Number((feeRuneE8 * 1_000_000n) / balanceRuneE8) / 100
      : 0;
    const poolDepthUsdE8 = runePriceUsdE8 && runePriceUsdE8 > 0n
      ? ((balanceRuneE8 * 2n * runePriceUsdE8) / E8).toString()
      : null;

    const candidate = {
      asset,
      short_label: shortPoolLabel(asset),
      ticker: assetTicker(asset),
      chain,
      eligibility_reason: eligibility.reason,
      selection_reason: 'fees_per_depth',
      cycle_fees_rune_e8: feeRuneE8.toString(),
      balance_rune_e8: balanceRuneE8.toString(),
      pool_depth_usd_e8: poolDepthUsdE8,
      score_e18: scoreE18.toString(),
      fee_to_depth_bps: feeToDepthBps,
      fee_to_depth_percent: feeToDepthBps / 100,
      _balanceRune: balanceRuneE8,
      _feeRune: feeRuneE8,
      _score: scoreE18
    };

    if (depthCutoffRuneE8 !== null && balanceRuneE8 <= depthCutoffRuneE8) {
      candidate.selection_reason = 'min_pol_depth';
      belowFloor.push(candidate);
    } else if (feeRuneE8 > 0n) {
      feeRanked.push(candidate);
    }
  }

  belowFloor.sort((left, right) => {
    if (left._balanceRune !== right._balanceRune) {
      return left._balanceRune < right._balanceRune ? -1 : 1;
    }
    return left.asset.localeCompare(right.asset);
  });

  feeRanked.sort((left, right) => {
    if (left._score !== right._score) {
      return left._score > right._score ? -1 : 1;
    }
    if (left._feeRune !== right._feeRune) {
      return left._feeRune > right._feeRune ? -1 : 1;
    }
    return left.asset.localeCompare(right.asset);
  });

  const ranked = [...belowFloor, ...feeRanked];
  const leaders = ranked.slice(0, limit).map((item, index) => ({
    rank: index + 1,
    asset: item.asset,
    short_label: item.short_label,
    ticker: item.ticker,
    chain: item.chain,
    eligibility_reason: item.eligibility_reason,
    selection_reason: item.selection_reason,
    cycle_fees_rune_e8: item.cycle_fees_rune_e8,
    balance_rune_e8: item.balance_rune_e8,
    pool_depth_usd_e8: item.pool_depth_usd_e8,
    score_e18: item.score_e18,
    fee_to_depth_bps: item.fee_to_depth_bps,
    fee_to_depth_percent: item.fee_to_depth_percent
  }));

  return {
    height: cycle.height,
    cycle_kind: cycle.cycleKind,
    cycle_blocks: cycle.cycleBlocks,
    last_snapshot_height: cycle.lastSnapshotHeight,
    next_snapshot_height: cycle.nextSnapshotHeight,
    elapsed_blocks: cycle.elapsedBlocks,
    blocks_remaining: cycle.blocksRemaining,
    progress_percent: cycle.progressPercent,
    eligible_pool_count: eligiblePoolCount,
    scored_pool_count: ranked.length,
    global_lp_paused: globalLpPaused,
    global_trading_halted: globalTradingHalted,
    min_pol_depth_usd_e8: minPolDepthUsdE8 ? minPolDepthUsdE8.toString() : null,
    fee_source: feeSource,
    as_of: input.asOf || null,
    leaders
  };
}

export function formatSnapshotCountdown(blocksRemaining, secondsPerBlock = 6) {
  const blocks = parseFiniteInt(blocksRemaining);
  if (blocks === null || blocks < 0) return '—';
  if (blocks === 0) return 'NOW';
  const totalSeconds = Math.round(blocks * Math.max(1, Number(secondsPerBlock) || 6));
  const totalMinutes = Math.round(totalSeconds / 60);
  if (totalMinutes < 60) return `~${Math.max(1, totalMinutes)}m`;
  const totalHours = totalSeconds / 3600;
  if (totalHours < 24) return `~${totalHours.toFixed(1)}h`;
  const days = Math.floor(totalHours / 24);
  const remHours = Math.round(totalHours - days * 24);
  if (remHours === 24) return `~${days + 1}d`;
  return remHours > 0 ? `~${days}d ${remHours}h` : `~${days}d`;
}
