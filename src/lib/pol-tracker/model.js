export const POL_TRACKER_RANGES = Object.freeze([
  { id: '30d', label: '30D', days: 30 },
  { id: '90d', label: '90D', days: 90 },
  { id: '180d', label: '180D', days: 180 },
  { id: 'all', label: 'ALL TIME', days: null }
]);

export const POL_TRACKER_TCY_TOTAL_SUPPLY = 210_000_000;

export const POL_TRACKER_TCY_FLOW_SERIES = Object.freeze([
  { id: 'payout', label: 'DAILY PAYOUT', mark: 'bar', color: '#2dd4bf' },
  { id: 'swap_fee', label: 'DAILY SWAP FEES', mark: 'bar', color: '#78b0ff' },
  { id: 'cumulative', label: 'CUMULATIVE TCY', mark: 'line', color: '#f2be36' }
]);

export const POL_TRACKER_SERIES = Object.freeze([
  { id: 'synth', label: 'SYNTH BACKING', group: 'overview', color: '#5588cc', value: (row) => row?.synthBackingUsd ?? null },
  { id: 'treasury_total', label: 'TREASURY LOCKED LP', group: 'overview', color: '#d4a017', value: (row) => row?.treasuryTotalUsd ?? null },
  { id: 'reserve_pol', label: 'RESERVE POL', group: 'overview', color: '#00cc66', value: (row) => row?.reservePolUsd ?? null },
  { id: 'system_income_pol', label: 'SYSTEM INCOME POL', group: 'overview', color: '#ff8a3d', value: (row) => row?.systemIncomePolUsd ?? null },
  { id: 'protocol_owned_tcy', label: 'PROTOCOL-OWNED TCY', group: 'overview', color: '#2dd4bf', value: (row) => row?.protocolOwnedTcyUsd ?? null, optional: true }
]);

export const POL_TRACKER_GROUPS = Object.freeze([
  {
    id: 'overview',
    title: 'Daily tracked values',
    description: 'Five same-height values stacked as shaded areas from each completed UTC day end.'
  }
]);

function finite(value) {
  if (value === null || value === undefined || value === '') return null;
  const number = Number(value);
  return Number.isFinite(number) ? number : null;
}

function day(value) {
  const normalized = String(value || '').slice(0, 10);
  return /^\d{4}-\d{2}-\d{2}$/.test(normalized) ? normalized : '';
}

export function normalizePolTrackerDailyRow(row = {}) {
  return {
    day: day(row.day),
    height: finite(row.height),
    blockTime: row.block_time || null,
    runePriceUsd: finite(row.rune_price_usd),
    synthBackingUsd: finite(row.synth?.backing_usd),
    synthFaceUsd: finite(row.synth?.face_usd),
    treasuryTotalUsd: finite(row.treasury_lp?.total_usd),
    reservePolRune: finite(row.reserve_pol?.deployed_rune),
    reservePolUsd: finite(row.reserve_pol?.deployed_usd),
    systemIncomePolRune: finite(row.system_income_pol?.position_rune),
    systemIncomePolUsd: finite(row.system_income_pol?.position_usd),
    protocolOwnedTcy: finite(row.protocol_owned_tcy?.tcy),
    protocolOwnedTcyPriceUsd: finite(row.protocol_owned_tcy?.price_usd),
    protocolOwnedTcyUsd: finite(row.protocol_owned_tcy?.value_usd),
    tcyClaimModuleTcy: finite(row.protocol_owned_tcy?.claim_module_tcy),
    tcyClaimModuleRune: finite(row.protocol_owned_tcy?.claim_module_rune),
    protocolOwnedTcyAdded: finite(row.protocol_owned_tcy?.added_tcy),
    protocolOwnedTcyPayout: finite(row.protocol_owned_tcy?.payout_tcy),
    protocolOwnedTcySwapFee: finite(row.protocol_owned_tcy?.swap_fee_tcy),
    protocolOwnedTcyPayoutRune: finite(row.protocol_owned_tcy?.payout_rune),
    protocolOwnedTcySwapFeeRune: finite(row.protocol_owned_tcy?.swap_fee_rune),
    complete: Boolean(row.complete),
    status: row.status && typeof row.status === 'object' ? row.status : {},
    warnings: Array.isArray(row.warnings) ? row.warnings : []
  };
}

export function normalizePolTrackerPayload(payload = {}) {
  const daily = (Array.isArray(payload.daily) ? payload.daily : [])
    .map(normalizePolTrackerDailyRow)
    .filter((row) => row.day)
    .sort((left, right) => left.day.localeCompare(right.day));
  const currentSystemIncomePol = payload.current?.system_income_pol;
  const currentProtocolOwnedTcy = payload.current?.protocol_owned_tcy;
  return {
    asOf: payload.as_of || null,
    startDate: day(payload.start_date),
    endDate: day(payload.end_date),
    stale: Boolean(payload.stale),
    coverage: payload.coverage || {},
    daily,
    latest: daily.filter((row) => row.height !== null).at(-1) || null,
    latestMetrics: {
      day: day(payload.latest_metrics?.day),
      height: finite(payload.latest_metrics?.height),
      swapPoolTvlUsd: finite(payload.latest_metrics?.swap_pool_tvl_usd),
      trackedSharePercent: finite(payload.latest_metrics?.tracked_share_pct),
      exogenousUsd: finite(payload.latest_metrics?.exogenous_usd)
    },
    currentSystemIncomePol: currentSystemIncomePol && typeof currentSystemIncomePol === 'object'
      ? {
          asOf: currentSystemIncomePol.as_of || null,
          positionRune: finite(currentSystemIncomePol.position_rune),
          positionUsd: finite(currentSystemIncomePol.position_usd),
          runeLegUsd: finite(currentSystemIncomePol.rune_leg_usd),
          assetLegUsd: finite(currentSystemIncomePol.asset_leg_usd)
        }
      : null,
    currentProtocolOwnedTcy: currentProtocolOwnedTcy && typeof currentProtocolOwnedTcy === 'object'
      ? {
          asOf: currentProtocolOwnedTcy.as_of || null,
          tcy: finite(currentProtocolOwnedTcy.tcy),
          priceUsd: finite(currentProtocolOwnedTcy.price_usd),
          valueUsd: finite(currentProtocolOwnedTcy.value_usd),
          supplySharePercent: finite(currentProtocolOwnedTcy.supply_share_pct),
          claimModuleTcy: finite(currentProtocolOwnedTcy.claim_module_tcy),
          unclaimedClaimerTcy: finite(currentProtocolOwnedTcy.unclaimed_claimer_tcy),
          pendingRune: finite(currentProtocolOwnedTcy.pending_rune),
          moduleAddress: String(currentProtocolOwnedTcy.module_address || '')
        }
      : null,
    latestPools: (Array.isArray(payload.latest_pools) ? payload.latest_pools : []).map((pool) => ({
      day: day(pool.day),
      asset: String(pool.asset || ''),
      status: String(pool.status || ''),
      assetPriceUsd: finite(pool.asset_price_usd),
      synthUnits: String(pool.synth_units || '0'),
      synthSupply: finite(pool.synth_supply),
      synthBackingUsd: finite(pool.synth_backing_usd),
      synthFaceUsd: finite(pool.synth_face_usd),
      treasuryLpUnits: String(pool.treasury_lp_units || '0'),
      treasuryTotalUsd: finite(pool.treasury_total_usd),
      reservePolRune: finite(pool.reserve_pol_rune),
      reservePolUsd: finite(pool.reserve_pol_usd),
      systemIncomePolRune: finite(pool.system_income_pol_rune),
      systemIncomePolUsd: finite(pool.system_income_pol_usd)
    })),
    warnings: Array.isArray(payload.warnings) ? payload.warnings : [],
    methodology: payload.methodology || {}
  };
}

export function selectPolTrackerRange(rows = [], rangeId = 'all') {
  const ordered = Array.isArray(rows) ? rows : [];
  const range = POL_TRACKER_RANGES.find((candidate) => candidate.id === rangeId)
    || POL_TRACKER_RANGES.at(-1);
  if (!range.days || ordered.length <= range.days) return ordered;
  return ordered.slice(-range.days);
}

export function totalPolTrackerPoolValue(row) {
  const required = POL_TRACKER_SERIES.filter((series) => !series.optional);
  const values = required.map((series) => series.value(row));
  if (!values.every((value) => Number.isFinite(value) && value >= 0)) return null;
  return values.reduce((total, value) => total + value, 0);
}

export function totalPolTrackerValue(row) {
  const poolTotal = totalPolTrackerPoolValue(row);
  if (poolTotal === null) return null;
  let total = poolTotal;
  for (const series of POL_TRACKER_SERIES) {
    if (!series.optional) continue;
    const value = series.value(row);
    if (value === null || value === undefined) continue;
    if (!Number.isFinite(value) || value < 0) return null;
    total += value;
  }
  return total;
}

// Same-height stock composition, not cumulative totals over time. A missing
// lower valuation invalidates every layer above it; zero contributes nothing
// but does not invalidate upper layers. Null zero layers also avoid drawing an
// outline over the holdings below them.
export function polTrackerStackValues(rows = []) {
  const available = rows.map(() => true);
  return POL_TRACKER_SERIES.map(item => rows.map((row, index) => {
    const value = item.value(row);
    if (!available[index] || !Number.isFinite(value) || value < 0) {
      available[index] = false;
      return null;
    }
    return value === 0 ? null : value;
  }));
}

export function relevantPolTrackerPools(pools = []) {
  return (Array.isArray(pools) ? pools : []).filter((pool) =>
    (pool.synthBackingUsd || 0) > 0
    || (pool.treasuryTotalUsd || 0) > 0
    || (pool.reservePolUsd || 0) > 0
    || (pool.systemIncomePolUsd || 0) > 0
  );
}

const UTC_DAY_MS = 24 * 60 * 60 * 1000;

function isNextUtcDay(previousDay, currentDay) {
  const prevMs = Date.parse(`${previousDay}T00:00:00Z`);
  const currMs = Date.parse(`${currentDay}T00:00:00Z`);
  return Number.isFinite(prevMs) && Number.isFinite(currMs) && (currMs - prevMs) === UTC_DAY_MS;
}

/**
 * Derive daily protocol-owned TCY additions (broken down by staking payout vs
 * THOR.TCY pool swap fees when block-event attribution is present) and closing
 * cumulative TCY (line) from completed UTC day-end observations.
 * Never invents multi-day deltas across gaps.
 */
export function buildProtocolOwnedTcyChartRows(daily = []) {
  const ordered = (Array.isArray(daily) ? daily : [])
    .filter((row) => row?.day)
    .sort((left, right) => left.day.localeCompare(right.day));

  const computed = ordered.map((row, index) => {
    const prev = index > 0 ? ordered[index - 1] : null;
    const cumulativeTcy = finite(row.protocolOwnedTcy);
    const priceUsd = finite(row.protocolOwnedTcyPriceUsd);
    const cumulativeUsd = finite(row.protocolOwnedTcyUsd);
    const prevTcy = prev ? finite(prev.protocolOwnedTcy) : null;
    const consecutive = Boolean(prev && isNextUtcDay(prev.day, row.day));
    const stateDeltaTcy = (
      consecutive
      && cumulativeTcy !== null
      && prevTcy !== null
      && cumulativeTcy > 0
      && prevTcy >= 0
    )
      ? Math.max(0, cumulativeTcy - prevTcy)
      : null;

    const explicitPayoutTcy = finite(row.protocolOwnedTcyPayout);
    const explicitSwapFeeTcy = finite(row.protocolOwnedTcySwapFee);
    const explicitAddedTcy = finite(row.protocolOwnedTcyAdded);
    const hasEventBreakdown = explicitPayoutTcy !== null && explicitSwapFeeTcy !== null;

    const dailyAddedTcy = hasEventBreakdown
      ? (explicitAddedTcy !== null ? explicitAddedTcy : explicitPayoutTcy + explicitSwapFeeTcy)
      : stateDeltaTcy;
    const payoutTcy = hasEventBreakdown ? explicitPayoutTcy : null;
    const swapFeeTcy = hasEventBreakdown ? explicitSwapFeeTcy : null;
    const unattributedTcy = !hasEventBreakdown && dailyAddedTcy !== null ? dailyAddedTcy : 0;

    const dailyAddedUsd = dailyAddedTcy !== null && priceUsd !== null
      ? dailyAddedTcy * priceUsd
      : null;
    const payoutUsd = payoutTcy !== null && priceUsd !== null
      ? payoutTcy * priceUsd
      : null;
    const swapFeeUsd = swapFeeTcy !== null && priceUsd !== null
      ? swapFeeTcy * priceUsd
      : null;

    return {
      day: row.day,
      height: finite(row.height),
      dailyAddedTcy,
      dailyAddedUsd,
      payoutTcy,
      payoutUsd,
      swapFeeTcy,
      swapFeeUsd,
      payoutRune: finite(row.protocolOwnedTcyPayoutRune),
      swapFeeRune: finite(row.protocolOwnedTcySwapFeeRune),
      unattributedTcy,
      cumulativeTcy,
      cumulativeUsd,
      priceUsd,
      supplySharePercent: cumulativeTcy !== null
        ? (cumulativeTcy / POL_TRACKER_TCY_TOTAL_SUPPLY) * 100
        : null
    };
  });

  const firstPositiveIndex = computed.findIndex((row) => row.cumulativeTcy !== null && row.cumulativeTcy > 0);
  if (firstPositiveIndex < 0) return [];
  const firstDeltaIndex = computed.findIndex((row, index) => index >= firstPositiveIndex && row.dailyAddedTcy !== null);
  const startIndex = firstDeltaIndex >= 0 ? firstDeltaIndex : firstPositiveIndex;

  let endIndex = computed.length - 1;
  while (endIndex >= startIndex && (computed[endIndex].cumulativeTcy === null || computed[endIndex].cumulativeTcy <= 0)) {
    endIndex -= 1;
  }
  if (endIndex < startIndex) return [];
  return computed.slice(startIndex, endIndex + 1);
}

export function summarizeProtocolOwnedTcyFlow(rows = []) {
  const list = Array.isArray(rows) ? rows : [];
  const withDelta = list.filter((row) => Number.isFinite(row?.dailyAddedTcy));
  const latest = withDelta.at(-1) || list.at(-1) || null;
  const windowAddedTcy = withDelta.length > 0
    ? withDelta.reduce((sum, row) => sum + row.dailyAddedTcy, 0)
    : null;
  const withUsd = withDelta.filter((row) => Number.isFinite(row?.dailyAddedUsd));
  const windowAddedUsd = withUsd.length === withDelta.length && withDelta.length > 0
    ? withUsd.reduce((sum, row) => sum + row.dailyAddedUsd, 0)
    : null;
  const avgDailyAddedTcy = withDelta.length > 0
    ? windowAddedTcy / withDelta.length
    : null;
  const withBreakdown = withDelta.filter((row) => Number.isFinite(row?.payoutTcy) && Number.isFinite(row?.swapFeeTcy));
  const hasFullBreakdown = withDelta.length > 0 && withBreakdown.length === withDelta.length;
  const windowPayoutTcy = hasFullBreakdown
    ? withBreakdown.reduce((sum, row) => sum + row.payoutTcy, 0)
    : null;
  const windowSwapFeeTcy = hasFullBreakdown
    ? withBreakdown.reduce((sum, row) => sum + row.swapFeeTcy, 0)
    : null;
  const totalSplit = hasFullBreakdown ? windowPayoutTcy + windowSwapFeeTcy : 0;
  return {
    observedDays: withDelta.length,
    latestDay: latest?.day || null,
    latestAddedTcy: finite(latest?.dailyAddedTcy),
    latestAddedUsd: finite(latest?.dailyAddedUsd),
    latestPayoutTcy: finite(latest?.payoutTcy),
    latestSwapFeeTcy: finite(latest?.swapFeeTcy),
    windowAddedTcy,
    windowAddedUsd,
    windowPayoutTcy,
    windowSwapFeeTcy,
    payoutSharePercent: totalSplit > 0 ? (windowPayoutTcy / totalSplit) * 100 : null,
    swapFeeSharePercent: totalSplit > 0 ? (windowSwapFeeTcy / totalSplit) * 100 : null,
    avgDailyAddedTcy
  };
}

export function formatPolTrackerUsd(value, compact = false) {
  const number = finite(value);
  if (number === null) return '—';
  return new Intl.NumberFormat('en-US', {
    style: 'currency',
    currency: 'USD',
    notation: compact ? 'compact' : 'standard',
    maximumFractionDigits: compact ? 2 : 0
  }).format(number);
}

export function formatPolTrackerRune(value) {
  const number = finite(value);
  if (number === null) return '—';
  return `${new Intl.NumberFormat('en-US', { notation: 'compact', maximumFractionDigits: 2 }).format(number)} RUNE`;
}

export function formatPolTrackerTcy(value) {
  const number = finite(value);
  if (number === null) return '—';
  return `${new Intl.NumberFormat('en-US', { notation: 'compact', maximumFractionDigits: 2 }).format(number)} TCY`;
}

export function formatPolTrackerPrice(value) {
  const number = finite(value);
  if (number === null) return '—';
  return new Intl.NumberFormat('en-US', {
    style: 'currency',
    currency: 'USD',
    minimumFractionDigits: 4,
    maximumFractionDigits: 4
  }).format(number);
}
