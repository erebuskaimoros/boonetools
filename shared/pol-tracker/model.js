import { safeShare } from '../thorchain-lp.js';

export const POL_TRACKER_SCHEMA_VERSION = 3;
export const POL_TRACKER_START_DATE = '2025-02-01';
export const POL_TRACKER_TREASURY_MODULE = 'thor1vmafl8f3s6uuzwnxkqz0eza47v6ecn0t086r2p';
export const POL_TRACKER_RESERVE_MODULE = 'thor1dheycdevq39qlkxs2a6wuuzyn4aqxhve4qxtxt';
export const POL_TRACKER_TCY_CLAIM_MODULE = 'thor1ss8rrf3twa20kf9frdyru05dmu2kg9ll2efcyd';
export const POL_TRACKER_TCY_LAUNCH_HEIGHT = 20_985_460;
export const POL_TRACKER_TCY_CLAIM_PERIOD_BLOCKS = 14_400;
export const POL_TRACKER_TCY_TOTAL_SUPPLY = 210_000_000;

const E8 = 100_000_000n;

function decodeEventAttr(value) {
  if (value === null || value === undefined) return '';
  const text = String(value);
  if (!text) return '';
  if (text.startsWith('thor1') || text.includes(' ') || text.includes('.')) return text;
  if (text.length >= 4 && text.length % 4 === 0 && /^[A-Za-z0-9+/]+=*$/.test(text)) {
    try {
      const decoded = typeof Buffer !== 'undefined'
        ? Buffer.from(text, 'base64').toString('utf8')
        : atob(text);
      const reencoded = typeof Buffer !== 'undefined'
        ? Buffer.from(decoded, 'utf8').toString('base64')
        : btoa(decoded);
      if (decoded.length > 0 && /^[\x20-\x7E]*$/.test(decoded) && reencoded === text) {
        return decoded;
      }
    } catch {
      // Keep original plaintext attribute.
    }
  }
  return text;
}

function eventAttrMap(event) {
  const attrs = {};
  for (const attr of event?.attributes || []) {
    const key = decodeEventAttr(attr?.key).trim();
    if (!key) continue;
    attrs[key] = decodeEventAttr(attr?.value).trim();
  }
  return attrs;
}

/**
 * Return all TCY daily distribution / claiming-swap block heights (multiples of
 * 14,400) strictly after `previousAnchorHeight` up to and including `currentAnchorHeight`.
 */
export function claimingSwapHeightsInWindow(previousAnchorHeight, currentAnchorHeight, periodBlocks = POL_TRACKER_TCY_CLAIM_PERIOD_BLOCKS) {
  const prev = Math.trunc(Number(previousAnchorHeight) || 0);
  const curr = Math.trunc(Number(currentAnchorHeight) || 0);
  const period = Math.max(1, Math.trunc(Number(periodBlocks) || POL_TRACKER_TCY_CLAIM_PERIOD_BLOCKS));
  if (prev <= 0 || curr <= prev) return [];
  const first = (Math.floor(prev / period) + 1) * period;
  const heights = [];
  for (let height = first; height <= curr; height += period) {
    heights.push(height);
  }
  return heights;
}

/**
 * Parse one CometBFT `finalize_block_events` / `end_block_events` array from a
 * `claimingSwapRuneToTCY` block into exact 1e8 integer breakdown between TCY
 * staking payouts (`tcy_distribution` -> `tcy_claim`) and `THOR.TCY` pool swap
 * fees (remainder of `pool_balance_change` `rune_amt` with `reason = "tcy claiming swap"`).
 */
export function parseTcyClaimingSwapBlockEvents(events = [], claimModuleAddress = POL_TRACKER_TCY_CLAIM_MODULE) {
  const targetAddress = String(claimModuleAddress || POL_TRACKER_TCY_CLAIM_MODULE).trim().toLowerCase();
  let payoutRuneE8 = 0n;
  let totalRuneE8 = 0n;
  let addedTcyE8 = 0n;
  let foundSwap = false;

  for (const event of Array.isArray(events) ? events : []) {
    const type = String(event?.type || '').trim();
    if (type === 'tcy_distribution') {
      const attrs = eventAttrMap(event);
      const addr = String(attrs.rune_address || '').trim().toLowerCase();
      if (addr && addr === targetAddress) {
        payoutRuneE8 += positive(attrs.rune_amount ?? attrs.amount);
      }
      continue;
    }
    if (type === 'pool_balance_change') {
      const attrs = eventAttrMap(event);
      const reason = String(attrs.reason || '').trim().toLowerCase();
      const asset = String(attrs.asset || '').trim().toUpperCase();
      if (reason === 'tcy claiming swap' && (!asset || asset === 'THOR.TCY')) {
        foundSwap = true;
        totalRuneE8 += positive(attrs.rune_amt);
        addedTcyE8 += positive(attrs.asset_amt);
      }
    }
  }

  const clampedPayoutRuneE8 = payoutRuneE8 > totalRuneE8 ? totalRuneE8 : payoutRuneE8;
  const swapFeeRuneE8 = totalRuneE8 - clampedPayoutRuneE8;
  const payoutTcyE8 = totalRuneE8 > 0n
    ? (addedTcyE8 * clampedPayoutRuneE8) / totalRuneE8
    : 0n;
  const swapFeeTcyE8 = addedTcyE8 - payoutTcyE8;

  return {
    foundSwap,
    totalRuneE8,
    payoutRuneE8: clampedPayoutRuneE8,
    swapFeeRuneE8,
    addedTcyE8,
    payoutTcyE8,
    swapFeeTcyE8
  };
}

export function sumTcyClaimingSwapFlows(items = []) {
  let totalRuneE8 = 0n;
  let payoutRuneE8 = 0n;
  let swapFeeRuneE8 = 0n;
  let addedTcyE8 = 0n;
  let payoutTcyE8 = 0n;
  let swapFeeTcyE8 = 0n;
  for (const item of Array.isArray(items) ? items : []) {
    if (!item) continue;
    totalRuneE8 += positive(item.totalRuneE8);
    payoutRuneE8 += positive(item.payoutRuneE8);
    swapFeeRuneE8 += positive(item.swapFeeRuneE8);
    addedTcyE8 += positive(item.addedTcyE8);
    payoutTcyE8 += positive(item.payoutTcyE8);
    swapFeeTcyE8 += positive(item.swapFeeTcyE8);
  }
  return {
    totalRuneE8,
    payoutRuneE8,
    swapFeeRuneE8,
    addedTcyE8,
    payoutTcyE8,
    swapFeeTcyE8
  };
}

function integer(value) {
  if (typeof value === 'bigint') return value;
  const normalized = String(value ?? '').trim();
  if (!/^-?\d+$/.test(normalized)) return 0n;
  return BigInt(normalized);
}

function positive(value) {
  const parsed = integer(value);
  return parsed > 0n ? parsed : 0n;
}

function e8Product(amount, price) {
  return (positive(amount) * positive(price)) / E8;
}

function synthBackingValue(pool) {
  const synthUnits = positive(pool?.synth_units);
  const poolUnits = positive(pool?.pool_units);
  if (synthUnits === 0n || poolUnits === 0n) return 0n;
  return (2n * positive(pool?.balance_asset) * positive(pool?.asset_tor_price) * synthUnits)
    / (E8 * poolUnits);
}

function lane(status, warning = '') {
  return { status, ...(warning ? { warning } : {}) };
}

function normalizedAsset(value) {
  return String(value || '').trim().toUpperCase();
}

function lpForAsset(positions, asset) {
  if (positions instanceof Map) return positions.get(asset) || null;
  return positions?.[asset] || null;
}

function totalOrNull(values, complete) {
  if (!complete) return null;
  return values.reduce((total, value) => total + positive(value), 0n).toString();
}

function moduleCoinAmount(moduleBalance, denom) {
  const coins = Array.isArray(moduleBalance?.coins) ? moduleBalance.coins : null;
  if (!coins) return null;
  const target = String(denom || '').trim().toLowerCase();
  const match = coins.find((coin) => String(coin?.denom || '').trim().toLowerCase() === target);
  if (!match) return 0n;
  const raw = String(match.amount ?? '').trim();
  return /^\d+$/.test(raw) ? BigInt(raw) : null;
}

/**
 * Build one same-height POL Tracker observation. All returned monetary values
 * remain integer e8 strings until the public read model is assembled.
 */
export function buildPolTrackerObservation(input = {}) {
  const rawPools = Array.isArray(input.pools) ? input.pools : [];
  const tcyPool = rawPools.find((pool) => normalizedAsset(pool?.asset) === 'THOR.TCY') || null;
  const pools = rawPools
    .filter((pool) => normalizedAsset(pool?.asset) && !normalizedAsset(pool?.asset).startsWith('THOR.'));
  const runePrice = positive(input.network?.rune_price_in_tor);
  if (!runePrice) throw new Error('Historical network state did not include a RUNE/USD price');

  const treasuryErrors = Array.isArray(input.treasuryErrors) ? input.treasuryErrors : [];
  const treasuryErrorAssets = new Set(treasuryErrors.map((entry) => normalizedAsset(entry?.asset)));
  const reserveErrors = Array.isArray(input.reserveErrors) ? input.reserveErrors : [];
  const reserveErrorAssets = new Set(reserveErrors.map((entry) => normalizedAsset(entry?.asset)));
  const systemIncomePolActive = Boolean(input.systemIncomePolActive);
  const systemIncomePolErrors = Array.isArray(input.systemIncomePolErrors)
    ? input.systemIncomePolErrors
    : [];
  const systemIncomePolErrorAssets = new Set(
    systemIncomePolErrors.map((entry) => normalizedAsset(entry?.asset)).filter(Boolean)
  );
  const systemIncomePolModuleAddress = String(input.systemIncomePolModuleAddress || '');
  let synthComplete = true;
  let treasuryAssetComplete = treasuryErrors.length === 0;
  let treasuryRuneComplete = treasuryErrors.length === 0;
  let systemIncomePolComplete = !systemIncomePolActive
    || (Boolean(systemIncomePolModuleAddress) && systemIncomePolErrors.length === 0);

  const poolRows = pools.map((pool) => {
    const asset = normalizedAsset(pool.asset);
    const price = positive(pool.asset_tor_price);
    const synthUnits = positive(pool.synth_units);
    const lp = lpForAsset(input.treasuryLps, asset);
    const treasuryLookupComplete = !treasuryErrorAssets.has(asset);
    const treasuryUnits = positive(lp?.units);
    const assetRedeem = positive(lp?.asset_redeem_value);
    const runeRedeem = positive(lp?.rune_redeem_value);
    const reserveLp = lpForAsset(input.reserveLps, asset);
    const reserveLookupComplete = !reserveErrorAssets.has(asset);
    const reserveLpUnits = positive(reserveLp?.units);
    // runepool.pol.value doubles THORNode's rounded safe share of RUNE depth,
    // representing the gross value of the Reserve's symmetric LP position.
    const reservePolRune = reserveLookupComplete
      ? 2n * safeShare(reserveLpUnits, pool.pool_units, pool.balance_rune)
      : null;
    const reservePolUsd = reservePolRune === null ? null : e8Product(reservePolRune, runePrice);
    const systemIncomeLp = lpForAsset(input.systemIncomePolLps, asset);
    const systemIncomeLookupComplete = !systemIncomePolErrorAssets.has(asset);
    const systemIncomeLpUnits = systemIncomePolActive ? positive(systemIncomeLp?.units) : 0n;
    const systemIncomeAssetRedeem = systemIncomePolActive
      ? positive(systemIncomeLp?.asset_redeem_value)
      : 0n;
    const systemIncomeRuneRedeem = systemIncomePolActive
      ? positive(systemIncomeLp?.rune_redeem_value)
      : 0n;
    const poolAssetDepth = positive(pool.balance_asset);
    const systemIncomeAssetValueRune = !systemIncomePolActive
      ? 0n
      : !systemIncomeLookupComplete
        ? null
        : poolAssetDepth > 0n
          ? (systemIncomeAssetRedeem * positive(pool.balance_rune)) / poolAssetDepth
          : systemIncomeAssetRedeem === 0n ? 0n : null;
    const systemIncomePolRune = !systemIncomePolActive
      ? 0n
      : !systemIncomeLookupComplete || systemIncomeAssetValueRune === null
        ? null
        : systemIncomeRuneRedeem + systemIncomeAssetValueRune;
    const systemIncomePolUsd = systemIncomePolRune === null
      ? null
      : e8Product(systemIncomePolRune, runePrice);

    if (systemIncomePolRune === null) systemIncomePolComplete = false;

    if (synthUnits > 0n && (price === 0n || positive(pool.pool_units) === 0n)) synthComplete = false;
    if ((treasuryUnits > 0n || assetRedeem > 0n) && price === 0n) treasuryAssetComplete = false;

    const synthBackingUsd = price > 0n && (synthUnits === 0n || positive(pool.pool_units) > 0n)
      ? synthBackingValue(pool)
      : null;
    const synthFaceUsd = price > 0n ? e8Product(pool.synth_supply, price) : null;
    const treasuryAssetUsd = treasuryLookupComplete && price > 0n
      ? e8Product(assetRedeem, price)
      : null;
    const treasuryRuneUsd = treasuryLookupComplete ? e8Product(runeRedeem, runePrice) : null;

    return {
      day: input.day,
      asset,
      pool_status: String(pool.status || ''),
      asset_price_usd_e8: price.toString(),
      balance_asset_e8: positive(pool.balance_asset).toString(),
      balance_rune_e8: positive(pool.balance_rune).toString(),
      pool_units: positive(pool.pool_units).toString(),
      lp_units: positive(pool.LP_units).toString(),
      synth_units: synthUnits.toString(),
      synth_supply_e8: positive(pool.synth_supply).toString(),
      synth_backing_usd_e8: synthBackingUsd?.toString() ?? null,
      synth_face_usd_e8: synthFaceUsd?.toString() ?? null,
      treasury_lp_units: treasuryLookupComplete ? treasuryUnits.toString() : null,
      treasury_asset_redeem_e8: treasuryLookupComplete ? assetRedeem.toString() : null,
      treasury_rune_redeem_e8: treasuryLookupComplete ? runeRedeem.toString() : null,
      treasury_asset_usd_e8: treasuryAssetUsd?.toString() ?? null,
      treasury_rune_usd_e8: treasuryRuneUsd?.toString() ?? null,
      treasury_total_usd_e8: treasuryAssetUsd === null || treasuryRuneUsd === null
        ? null
        : (treasuryAssetUsd + treasuryRuneUsd).toString(),
      reserve_pol_lp_units: reserveLookupComplete ? reserveLpUnits.toString() : null,
      reserve_pol_rune_e8: reservePolRune?.toString() ?? null,
      reserve_pol_usd_e8: reservePolUsd?.toString() ?? null,
      system_income_pol_lp_units: systemIncomeLookupComplete
        ? systemIncomeLpUnits.toString()
        : null,
      system_income_pol_rune_e8: systemIncomePolRune?.toString() ?? null,
      system_income_pol_usd_e8: systemIncomePolUsd?.toString() ?? null
    };
  });

  const runepoolAvailable = input.runepool && !input.runepoolError;
  const reservePolRune = runepoolAvailable ? positive(input.runepool?.pol?.value) : null;
  // Kept only in durable storage for reconciliation. It is deliberately not
  // emitted by the public read-model builder.
  const providerValue = input.runepool?.providers?.value;
  const providerOwnedRune = runepoolAvailable && /^\d+$/.test(String(providerValue ?? ''))
    ? positive(providerValue)
    : null;
  const perPoolReservePolRune = totalOrNull(
    poolRows.map((row) => row.reserve_pol_rune_e8),
    reserveErrors.length === 0
  );
  const reserveReconciles = runepoolAvailable
    && perPoolReservePolRune !== null
    && integer(perPoolReservePolRune) === reservePolRune;

  const treasuryComplete = treasuryAssetComplete && treasuryRuneComplete;
  const treasuryWarning = treasuryComplete
    ? ''
    : treasuryErrors.length
      ? `${treasuryErrors.length} Treasury LP lookup(s) were incomplete`
      : 'One or more Treasury positions lacked a same-height asset price';
  const reserveStatus = !runepoolAvailable
    ? 'unavailable'
    : reserveErrors.length > 0 || !reserveReconciles
      ? 'partial'
      : 'complete';
  const reserveWarning = !runepoolAvailable
    ? input.runepoolError || 'Historical RUNEPool response was unavailable'
    : reserveErrors.length > 0
      ? `${reserveErrors.length} Reserve POL LP lookup(s) were incomplete`
      : !reserveReconciles
        ? 'Per-pool Reserve POL did not reconcile to runepool.pol.value'
        : '';
  const systemIncomePolWarning = systemIncomePolComplete
    ? ''
    : !systemIncomePolModuleAddress
      ? 'System Income POL module lookup was unavailable'
      : systemIncomePolErrors.length
        ? `${systemIncomePolErrors.length} System Income POL LP lookup(s) were incomplete`
        : 'One or more System Income POL positions lacked same-height pool depth';

  const tcyProtocolOwnedActive = Boolean(input.tcyProtocolOwnedActive);
  const tcyRawAmount = String(input.tcyProtocolOwned?.amount ?? '').trim();
  const tcyAmountValid = /^\d+$/.test(tcyRawAmount);
  const tcyPriceE8 = tcyProtocolOwnedActive ? positive(tcyPool?.asset_tor_price) : 0n;
  const protocolOwnedTcyE8 = !tcyProtocolOwnedActive
    ? 0n
    : (tcyAmountValid && !input.tcyProtocolOwnedError ? BigInt(tcyRawAmount) : null);
  const protocolOwnedTcyUsdE8 = protocolOwnedTcyE8 === null
    ? null
    : protocolOwnedTcyE8 === 0n
      ? 0n
      : tcyPriceE8 > 0n
        ? e8Product(protocolOwnedTcyE8, tcyPriceE8)
        : null;
  const tcyClaimModuleTcyE8 = !tcyProtocolOwnedActive
    ? 0n
    : moduleCoinAmount(input.tcyClaimModule, 'tcy');
  const tcyClaimModuleRuneE8 = !tcyProtocolOwnedActive
    ? 0n
    : moduleCoinAmount(input.tcyClaimModule, 'rune');
  const tcyFlows = input.tcyClaimingFlows && typeof input.tcyClaimingFlows === 'object'
    ? input.tcyClaimingFlows
    : null;
  const tcyAddedTcyE8 = !tcyProtocolOwnedActive
    ? 0n
    : (tcyFlows ? positive(tcyFlows.addedTcyE8) : null);
  const tcyPayoutTcyE8 = !tcyProtocolOwnedActive
    ? 0n
    : (tcyFlows ? positive(tcyFlows.payoutTcyE8) : null);
  const tcySwapFeeTcyE8 = !tcyProtocolOwnedActive
    ? 0n
    : (tcyFlows ? positive(tcyFlows.swapFeeTcyE8) : null);
  const tcyPayoutRuneE8 = !tcyProtocolOwnedActive
    ? 0n
    : (tcyFlows ? positive(tcyFlows.payoutRuneE8) : null);
  const tcySwapFeeRuneE8 = !tcyProtocolOwnedActive
    ? 0n
    : (tcyFlows ? positive(tcyFlows.swapFeeRuneE8) : null);
  const tcyStatus = !tcyProtocolOwnedActive
    ? 'complete'
    : protocolOwnedTcyE8 === null
      ? 'unavailable'
      : protocolOwnedTcyUsdE8 === null
        ? 'partial'
        : 'complete';
  const tcyWarning = !tcyProtocolOwnedActive
    ? ''
    : protocolOwnedTcyE8 === null
      ? (input.tcyProtocolOwnedError || 'Historical protocol-owned TCY response was unavailable')
      : protocolOwnedTcyUsdE8 === null
        ? 'THOR.TCY pool lacked a same-height TOR price'
        : '';

  const laneStatus = {
    synth: lane(synthComplete ? 'complete' : 'partial', synthComplete ? '' : 'One or more synth pools lacked same-height units or price data'),
    treasury: lane(treasuryComplete ? 'complete' : 'partial', treasuryWarning),
    reserve_pol: lane(reserveStatus, reserveWarning),
    system_income_pol: lane(
      systemIncomePolComplete ? 'complete' : systemIncomePolModuleAddress ? 'partial' : 'unavailable',
      systemIncomePolWarning
    ),
    protocol_owned_tcy: lane(tcyStatus, tcyWarning)
  };
  const complete = Object.values(laneStatus).every(({ status }) => status === 'complete');
  const warnings = Object.values(laneStatus).map((item) => item.warning).filter(Boolean);

  return {
    daily: {
      day: input.day,
      anchor_height: Number(input.anchor?.height) || 0,
      anchor_block_time: input.anchor?.blockTime || null,
      treasury_module_address: input.moduleAddress || POL_TRACKER_TREASURY_MODULE,
      reserve_module_address: input.reserveModuleAddress || POL_TRACKER_RESERVE_MODULE,
      system_income_pol_module_address: systemIncomePolActive
        ? systemIncomePolModuleAddress || null
        : '',
      rune_price_usd_e8: runePrice.toString(),
      synth_backing_usd_e8: totalOrNull(poolRows.map((row) => row.synth_backing_usd_e8), synthComplete),
      synth_face_usd_e8: totalOrNull(poolRows.map((row) => row.synth_face_usd_e8), synthComplete),
      treasury_asset_usd_e8: totalOrNull(poolRows.map((row) => row.treasury_asset_usd_e8), treasuryAssetComplete),
      treasury_rune_usd_e8: totalOrNull(poolRows.map((row) => row.treasury_rune_usd_e8), treasuryRuneComplete),
      treasury_total_usd_e8: totalOrNull(poolRows.map((row) => row.treasury_total_usd_e8), treasuryComplete),
      reserve_pol_rune_e8: reservePolRune?.toString() ?? null,
      reserve_pol_usd_e8: reservePolRune === null ? null : e8Product(reservePolRune, runePrice).toString(),
      system_income_pol_rune_e8: totalOrNull(
        poolRows.map((row) => row.system_income_pol_rune_e8),
        systemIncomePolComplete
      ),
      system_income_pol_usd_e8: totalOrNull(
        poolRows.map((row) => row.system_income_pol_usd_e8),
        systemIncomePolComplete
      ),
      protocol_owned_tcy_e8: protocolOwnedTcyE8?.toString() ?? null,
      protocol_owned_tcy_price_usd_e8: !tcyProtocolOwnedActive
        ? '0'
        : (tcyPriceE8 > 0n ? tcyPriceE8.toString() : null),
      protocol_owned_tcy_usd_e8: protocolOwnedTcyUsdE8?.toString() ?? null,
      tcy_claim_module_tcy_e8: tcyClaimModuleTcyE8?.toString() ?? null,
      tcy_claim_module_rune_e8: tcyClaimModuleRuneE8?.toString() ?? null,
      tcy_added_tcy_e8: tcyAddedTcyE8?.toString() ?? null,
      tcy_payout_tcy_e8: tcyPayoutTcyE8?.toString() ?? null,
      tcy_swap_fee_tcy_e8: tcySwapFeeTcyE8?.toString() ?? null,
      tcy_payout_rune_e8: tcyPayoutRuneE8?.toString() ?? null,
      tcy_swap_fee_rune_e8: tcySwapFeeRuneE8?.toString() ?? null,
      runepool_provider_owned_rune_e8: providerOwnedRune?.toString() ?? null,
      pool_count: poolRows.length,
      treasury_pool_count: poolRows.filter((row) => positive(row.treasury_lp_units) > 0n).length,
      reserve_pool_count: poolRows.filter((row) => positive(row.reserve_pol_lp_units) > 0n).length,
      system_income_pol_pool_count: poolRows.filter(
        (row) => positive(row.system_income_pol_lp_units) > 0n
      ).length,
      complete,
      lane_status: laneStatus,
      warnings,
      source: 'thornode-same-height'
    },
    pools: poolRows
  };
}

export function e8ToNumber(value) {
  if (value === null || value === undefined || value === '') return null;
  const numeric = Number(value) / 1e8;
  return Number.isFinite(numeric) ? numeric : null;
}
