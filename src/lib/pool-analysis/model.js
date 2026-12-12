import { compactTableLayout } from '../utils/compact-table.js';

export const POOL_ANALYSIS_RANGES = Object.freeze([
  { id: '30d', label: '30D' },
  { id: 'all', label: 'ALL TIME' }
]);

export const POOL_ANALYSIS_LINE_METRICS = Object.freeze([
  { id: 'depth', label: 'DEPTH', field: 'depthUsd' },
  { id: 'cumulativeFees', label: 'CUMULATIVE FEES', field: 'cumulativeFeesUsd' }
]);

export function poolAnalysisLineMetric(id) {
  return POOL_ANALYSIS_LINE_METRICS.find((metric) => metric.id === id)
    || POOL_ANALYSIS_LINE_METRICS[1];
}

export const POOL_ANALYSIS_TABLE_PERIODS = Object.freeze([
  { id: '24h', label: '24H', days: 1 },
  { id: '7d', label: '7D', days: 7 },
  { id: '30d', label: '30D', days: 30 },
  { id: '90d', label: '90D', days: 90 },
  { id: '1y', label: '1Y', days: 365 }
]);

export function poolAnalysisPeriodDescription(metadata = {}, periodId = '30d', options = {}) {
  const period = POOL_ANALYSIS_TABLE_PERIODS.find((candidate) => candidate.id === periodId)
    || POOL_ANALYSIS_TABLE_PERIODS[2];
  const rolling = period.id === '24h' ? 'the preceding 24 hours' : `the preceding ${period.days} days`;
  const daily = period.id === '24h' ? 'the latest completed UTC day' : `${period.days} completed UTC days`;
  const liveActive = Boolean(options?.liveActive ?? metadata?.liveActive);
  if (metadata.mode === 'rolling') return rolling;
  if (metadata.mode === 'bucketed') {
    if (liveActive) {
      const liveWindow = period.id === '24h' ? 'a live rolling 24-hour window' : `a live rolling ${period.days}-day window`;
      return `${liveWindow} updated from finalized blocks (falling back to 15-minute snapshots or ${daily} when warming)`;
    }
    return `${rolling} as 15-minute history becomes available; until then, ${daily}`;
  }
  return daily;
}

export function poolAnalysisWindowLabel(pool = {}, metadata = {}) {
  if (metadata.mode === 'bucketed') {
    if (pool.windowMode === 'rolling' && pool.snapshotReady) {
      if (pool.liveOverlay) return 'LIVE ROLLING';
      return `ROLLING · ${Math.round((pool.snapshotResolutionSeconds || 900) / 60)}M`;
    }
    if (pool.windowMode === 'completed-days') {
      return `FALLBACK · COMPLETED ${pool.selectedPeriodDays === 1 ? 'DAY' : 'DAYS'}`;
    }
    return 'UNAVAILABLE';
  }
  return metadata.mode === 'rolling' ? 'ROLLING' : 'DAILY';
}

export function poolAnalysisActivityStatus(pool = {}, metadata = {}) {
  if (!['rolling', 'bucketed'].includes(metadata.mode)) return '';
  if (finite(pool.periodFeesUsd) === null) return 'UNAVAILABLE';
  if (metadata.mode === 'bucketed' && pool.windowMode === 'completed-days') return 'FALLBACK';
  if (pool.periodIncomplete || pool.coverage?.missingDays > 0) return 'INCOMPLETE';
  if (pool.periodStale) return 'STALE';
  return '';
}

export const POOL_ANALYSIS_COLUMNS = Object.freeze([
  { id: 'asset', label: 'POOL', defaultDirection: 'asc' },
  { id: 'priceUsd', label: 'USD PRICE', defaultDirection: 'desc' },
  { id: 'oraclePriceUsd', label: 'ORACLE', defaultDirection: 'desc' },
  { id: 'depthUsd', label: 'DEPTH', defaultDirection: 'desc' },
  { id: 'balanceRuneBase', label: 'BALANCES', defaultDirection: 'desc', description: 'Current asset and RUNE balances; sorted by the RUNE balance' },
  { id: 'periodVolumeUsd', label: 'VOLUME', defaultDirection: 'desc' },
  { id: 'periodFeesUsd', label: 'FEES', defaultDirection: 'desc' },
  { id: 'volumeDepthPercent', label: 'VOLUME / DEPTH', defaultDirection: 'desc', description: 'Full selected-period volume in RUNE / current two-sided depth in RUNE' },
  { id: 'feeDepthPercent', label: 'FEES / DEPTH', defaultDirection: 'desc', description: 'Selected-period fees in RUNE / current two-sided depth in RUNE' },
  { id: 'feeVolumePercent', label: 'FEES / VOLUME', defaultDirection: 'desc', description: 'Selected-period fees / volume using matching RUNE amounts' },
  { id: 'annualizedFeeRatePercent', label: 'EST APR', defaultDirection: 'desc', description: 'Selected-period fees annualized over the requested window / current two-sided depth, using RUNE amounts' }
]);

export const POOL_ANALYSIS_CHAIN_COLUMNS = Object.freeze([
  { id: 'asset', label: 'CHAIN', defaultDirection: 'asc' },
  { id: 'depthUsd', label: 'DEPTH', defaultDirection: 'desc' },
  { id: 'balanceRuneBase', label: 'BALANCES', defaultDirection: 'desc', description: 'Total RUNE pooled across this chain’s assets; sorted by the RUNE balance' },
  { id: 'periodVolumeUsd', label: 'VOLUME', defaultDirection: 'desc' },
  { id: 'periodFeesUsd', label: 'FEES', defaultDirection: 'desc' },
  { id: 'volumeDepthPercent', label: 'VOLUME / DEPTH', defaultDirection: 'desc', description: 'Full selected-period chain volume in RUNE / current two-sided chain depth in RUNE' },
  { id: 'feeDepthPercent', label: 'FEES / DEPTH', defaultDirection: 'desc', description: 'Selected-period chain fees in RUNE / current two-sided chain depth in RUNE' },
  { id: 'feeVolumePercent', label: 'FEES / VOLUME', defaultDirection: 'desc', description: 'Selected-period chain fees / volume using matching RUNE amounts' },
  { id: 'annualizedFeeRatePercent', label: 'EST APR', defaultDirection: 'desc', description: 'Selected-period chain fees annualized over the requested window / current two-sided chain depth, using RUNE amounts' }
]);

export function poolAnalysisColumns(_periodId = '30d', groupBy = 'asset') {
  return groupBy === 'chain' ? POOL_ANALYSIS_CHAIN_COLUMNS : POOL_ANALYSIS_COLUMNS;
}

export function poolAnalysisLayout(columns, width, sortColumn) {
  return compactTableLayout(columns, width, sortColumn, [
    'asset', 'depthUsd', 'periodVolumeUsd', 'annualizedFeeRatePercent',
    'periodFeesUsd', 'priceUsd', 'volumeDepthPercent'
  ]);
}

function finite(value) {
  if (value === null || value === undefined || value === '') return null;
  const numeric = Number(value);
  return Number.isFinite(numeric) ? numeric : null;
}

function baseString(value) {
  const normalized = String(value ?? '').trim();
  return /^\d+$/.test(normalized) ? normalized : null;
}

function date(value) {
  const normalized = String(value || '').slice(0, 10);
  return /^\d{4}-\d{2}-\d{2}$/.test(normalized) ? normalized : '';
}

function normalizeCoverage(value = {}, expectedDays = 0) {
  return {
    firstDay: date(value.first_day),
    lastDay: date(value.last_day),
    observedDays: Math.max(0, Number(value.observed_days) || 0),
    expectedDays: Math.max(0, finite(value.expected_days) ?? expectedDays),
    missingDays: Math.max(0, Number(value.missing_days) || 0)
  };
}

function baseRatioPercent(numerator, denominator, multiplier = 100) {
  const top = baseString(numerator);
  const bottom = baseString(denominator);
  if (top === null || bottom === null || Number(bottom) <= 0) return null;
  return (Number(top) / Number(bottom)) * multiplier;
}

export function poolAnalysisFeeVolumeBps(feesBase, volumeBase) {
  return baseRatioPercent(feesBase, volumeBase, 10_000);
}

function normalizePeriodMetric(value = {}, period, volumeDepthScale = 1, balanceRuneBase = null) {
  const volumeDepthPercent = finite(value.volume_depth_percent);
  const periodFeesBase = baseString(value.fees_rune_e8);
  const feeDepthPercent = finite(value.fee_depth_percent);
  return {
    id: period.id,
    days: period.days,
    windowMode: value.window_mode || null,
    snapshotReady: Boolean(value.snapshot_ready),
    liveOverlay: Boolean(value.live_overlay),
    snapshotResolutionSeconds: finite(value.snapshot_resolution_seconds),
    windowStart: value.window_start || null,
    windowEnd: value.window_end || null,
    periodStale: Boolean(value.stale),
    periodIncomplete: Boolean(value.incomplete),
    usdFeeEstimate: Boolean(value.usd_fee_estimate),
    periodVolumeBase: baseString(value.volume_rune_e8),
    periodVolumeUsd: finite(value.volume_usd),
    periodFeesBase,
    periodFeesUsd: finite(value.fees_usd),
    feeDepthPercent: feeDepthPercent ?? baseRatioPercent(periodFeesBase, balanceRuneBase, 50),
    feeVolumePercent: finite(value.fee_volume_percent),
    volumeDepthPercent: volumeDepthPercent === null ? null : volumeDepthPercent * volumeDepthScale,
    annualizedFeesRune: finite(value.annualized_fees_rune),
    annualizedFeesUsd: finite(value.annualized_fees_usd),
    annualizedFeeRatePercent: finite(value.annualized_fee_rate_percent),
    coverage: normalizeCoverage(value.coverage, period.days)
  };
}

export function selectPoolAnalysisPeriod(pool = {}, periodId = '30d') {
  const period = POOL_ANALYSIS_TABLE_PERIODS.find((candidate) => candidate.id === periodId)
    || POOL_ANALYSIS_TABLE_PERIODS.find((candidate) => candidate.id === '30d');
  const metrics = pool.periodMetrics?.[period.id] || normalizePeriodMetric({}, period);
  return { ...pool, ...metrics, selectedPeriodId: period.id, selectedPeriodDays: period.days };
}

export function baseToNumber(value) {
  const base = baseString(value);
  return base === null ? null : Number(base) / 1e8;
}

export function normalizePoolAnalysisSummary(payload = {}) {
  const pools = (Array.isArray(payload.pools) ? payload.pools : []).map((pool) => {
    const oneSidedDepthUsd = finite(pool.depth_usd);
    const totalDepthUsd = finite(pool.total_depth_usd);
    const balanceRuneBase = baseString(pool.balance_rune_e8);
    const volumeDepthScale = Object.hasOwn(pool, 'total_depth_usd') ? 1 : 0.5;
    const legacy30d = {
      volume_rune_e8: pool.period_volume_rune_e8,
      volume_usd: pool.period_volume_usd,
      fees_rune_e8: pool.period_fees_rune_e8,
      fees_usd: pool.period_fees_usd,
      fee_depth_percent: pool.fee_depth_percent,
      fee_volume_percent: pool.fee_volume_percent,
      volume_depth_percent: pool.volume_depth_percent,
      annualized_fees_rune: pool.annualized_fees_rune,
      annualized_fees_usd: pool.annualized_fees_usd,
      annualized_fee_rate_percent: pool.annualized_fee_rate_percent,
      coverage: pool.coverage
    };
    const periodMetrics = Object.fromEntries(POOL_ANALYSIS_TABLE_PERIODS.map((period) => [
      period.id,
      normalizePeriodMetric(
        pool.period_metrics?.[period.id] || (period.id === '30d' ? legacy30d : {}),
        period,
        volumeDepthScale,
        balanceRuneBase
      )
    ]));
    return selectPoolAnalysisPeriod({
      asset: String(pool.asset || '').toUpperCase(),
      chain: String(pool.chain || '').toUpperCase(),
      symbol: String(pool.symbol || '').toUpperCase(),
      status: String(pool.status || ''),
      tradingHalted: Boolean(pool.trading_halted),
      priceUsd: finite(pool.price_usd),
      oracleSymbol: pool.oracle_symbol || null,
      oraclePriceUsd: finite(pool.oracle_price_usd),
      oracleDeviationPercent: finite(pool.oracle_deviation_percent),
      depthUsd: totalDepthUsd ?? (oneSidedDepthUsd === null ? null : oneSidedDepthUsd * 2),
      balanceAssetBase: baseString(pool.balance_asset_e8),
      balanceRuneBase,
      periodMetrics
    }, '30d');
  }).filter((pool) => pool.asset);
  return {
    asOf: payload.as_of || null,
    stale: Boolean(payload.stale),
    period: payload.period && typeof payload.period === 'object' ? payload.period : {},
    runePriceUsd: finite(payload.rune_price_usd),
    pools,
    sources: payload.sources && typeof payload.sources === 'object' ? payload.sources : {},
    warnings: Array.isArray(payload.warnings) ? payload.warnings : []
  };
}

function sortValue(pool, column) {
  if (column === 'asset') return pool.asset;
  if (column === 'balanceRuneBase') {
    const balance = baseString(pool.balanceRuneBase);
    return balance === null ? null : BigInt(balance);
  }
  return pool[column] ?? null;
}

export function sortPoolAnalysisRows(rows = [], sort = {}) {
  const column = POOL_ANALYSIS_COLUMNS.find((candidate) => candidate.id === sort.column)
    || POOL_ANALYSIS_COLUMNS.find((candidate) => candidate.id === 'depthUsd');
  const direction = sort.direction === 'asc' ? 1 : -1;
  return [...rows].sort((left, right) => {
    const leftValue = sortValue(left, column.id);
    const rightValue = sortValue(right, column.id);
    const leftMissing = leftValue === null || leftValue === undefined || leftValue === '';
    const rightMissing = rightValue === null || rightValue === undefined || rightValue === '';
    if (leftMissing !== rightMissing) return leftMissing ? 1 : -1;
    if (!leftMissing && leftValue !== rightValue) {
      if (typeof leftValue === 'bigint') return (leftValue < rightValue ? -1 : 1) * direction;
      return typeof leftValue === 'string'
        ? leftValue.localeCompare(rightValue) * direction
        : (Number(leftValue) - Number(rightValue)) * direction;
    }
    return left.asset.localeCompare(right.asset);
  });
}

export function filterPoolAnalysisRows(rows = [], options = {}) {
  const query = String(options.search || '').trim().toUpperCase();
  const status = String(options.status || 'available').toLowerCase();
  return rows.filter((pool) => {
    const memberTokens = Array.isArray(pool.memberPools)
      ? pool.memberPools.map((member) => `${member.asset} ${member.symbol}`).join(' ')
      : '';
    const matchesQuery = !query || `${pool.asset} ${pool.symbol} ${pool.chain} ${memberTokens}`.includes(query);
    const poolStatus = String(pool.status || '').toLowerCase();
    const matchesStatus = status === 'all' || poolStatus === status;
    return matchesQuery && matchesStatus;
  });
}

function sumBaseStrings(values) {
  let total = 0n;
  let count = 0;
  for (const raw of values) {
    const valid = baseString(raw);
    if (valid === null) continue;
    total += BigInt(valid);
    count += 1;
  }
  return count > 0 ? total.toString() : null;
}

function sumFiniteNumbers(values) {
  let total = 0;
  let count = 0;
  for (const raw of values) {
    const numeric = finite(raw);
    if (numeric === null) continue;
    total += numeric;
    count += 1;
  }
  return count > 0 ? total : null;
}

export function aggregatePoolsByChain(pools = [], periodId = '30d') {
  const period = POOL_ANALYSIS_TABLE_PERIODS.find((candidate) => candidate.id === periodId)
    || POOL_ANALYSIS_TABLE_PERIODS[2];
  const byChain = new Map();
  for (const pool of Array.isArray(pools) ? pools : []) {
    const chain = String(pool?.chain || pool?.asset?.split('.')[0] || '').trim().toUpperCase();
    if (!chain) continue;
    let list = byChain.get(chain);
    if (!list) {
      list = [];
      byChain.set(chain, list);
    }
    list.push(pool);
  }

  const rows = [];
  for (const [chain, members] of byChain.entries()) {
    const memberPools = [...members].sort((a, b) => (
      (finite(b.depthUsd) ?? -1) - (finite(a.depthUsd) ?? -1)
      || String(a.asset || '').localeCompare(String(b.asset || ''))
    ));
    const single = memberPools.length === 1 ? memberPools[0] : null;
    const balanceRuneBase = sumBaseStrings(memberPools.map((p) => p.balanceRuneBase));
    const depthUsd = sumFiniteNumbers(memberPools.map((p) => p.depthUsd));
    const periodVolumeBase = sumBaseStrings(memberPools.map((p) => p.periodVolumeBase));
    const periodVolumeUsd = sumFiniteNumbers(memberPools.map((p) => p.periodVolumeUsd));
    const periodFeesBase = sumBaseStrings(memberPools.map((p) => p.periodFeesBase));
    const periodFeesUsd = sumFiniteNumbers(memberPools.map((p) => p.periodFeesUsd));
    const annualizedFeesRune = sumFiniteNumbers(memberPools.map((p) => p.annualizedFeesRune));
    const annualizedFeesUsd = sumFiniteNumbers(memberPools.map((p) => p.annualizedFeesUsd));

    const totalRune = baseToNumber(balanceRuneBase);
    const annualizedFeeRatePercent = annualizedFeesRune !== null && totalRune !== null && totalRune > 0
      ? (annualizedFeesRune / (totalRune * 2)) * 100
      : null;

    const starts = memberPools.map((p) => p.windowStart).filter((v) => v && Number.isFinite(Date.parse(v))).sort();
    const ends = memberPools.map((p) => p.windowEnd).filter((v) => v && Number.isFinite(Date.parse(v))).sort();
    const firstDays = memberPools.map((p) => p.coverage?.firstDay).filter(Boolean).sort();
    const lastDays = memberPools.map((p) => p.coverage?.lastDay).filter(Boolean).sort();
    const allCompletedDays = memberPools.every((p) => p.windowMode === 'completed-days');
    const anyRolling = memberPools.some((p) => p.windowMode === 'rolling');
    const anyAvailable = memberPools.some((p) => String(p.status || '').toLowerCase() === 'available');
    const fallbackMembers = memberPools.filter((p) => p.windowMode === 'completed-days').length;

    rows.push({
      asset: chain,
      chain,
      symbol: chain,
      isChainGroup: true,
      poolCount: memberPools.length,
      memberPools,
      memberAssets: memberPools.map((p) => p.asset),
      singleSymbol: single ? single.symbol : null,
      status: anyAvailable ? 'Available' : (memberPools[0]?.status || 'Staged'),
      tradingHalted: memberPools.every((p) => Boolean(p.tradingHalted)),
      priceUsd: null,
      oracleSymbol: null,
      oraclePriceUsd: null,
      oracleDeviationPercent: null,
      depthUsd,
      balanceAssetBase: single ? single.balanceAssetBase : null,
      balanceRuneBase,
      id: period.id,
      days: period.days,
      selectedPeriodId: period.id,
      selectedPeriodDays: period.days,
      windowMode: allCompletedDays ? 'completed-days' : (anyRolling ? 'rolling' : (memberPools[0]?.windowMode || null)),
      snapshotReady: memberPools.every((p) => Boolean(p.snapshotReady)),
      liveOverlay: memberPools.some((p) => Boolean(p.liveOverlay)),
      fallbackPoolCount: fallbackMembers,
      snapshotResolutionSeconds: memberPools.find((p) => finite(p.snapshotResolutionSeconds) !== null)?.snapshotResolutionSeconds ?? 900,
      windowStart: starts[0] || null,
      windowEnd: ends.at(-1) || null,
      periodStale: memberPools.some((p) => Boolean(p.periodStale)),
      periodIncomplete: memberPools.some((p) => Boolean(p.periodIncomplete)),
      usdFeeEstimate: memberPools.some((p) => Boolean(p.usdFeeEstimate)),
      periodVolumeBase,
      periodVolumeUsd,
      periodFeesBase,
      periodFeesUsd,
      volumeDepthPercent: baseRatioPercent(periodVolumeBase, balanceRuneBase, 50),
      feeDepthPercent: baseRatioPercent(periodFeesBase, balanceRuneBase, 50),
      feeVolumePercent: baseRatioPercent(periodFeesBase, periodVolumeBase, 100),
      annualizedFeesRune,
      annualizedFeesUsd,
      annualizedFeeRatePercent,
      coverage: {
        firstDay: firstDays[0] || '',
        lastDay: lastDays.at(-1) || '',
        observedDays: Math.max(0, ...memberPools.map((p) => Number(p.coverage?.observedDays) || 0)),
        expectedDays: period.days,
        missingDays: Math.max(0, ...memberPools.map((p) => Number(p.coverage?.missingDays) || 0))
      }
    });
  }

  return rows;
}

export function combinePoolAnalysisSeries(chain, memberSeriesList = [], range = '30d') {
  const normalizedChain = String(chain || '').trim().toUpperCase();
  const validSeries = (Array.isArray(memberSeriesList) ? memberSeriesList : []).filter(
    (series) => series && Array.isArray(series.points) && series.points.length > 0
  );
  const allDays = [...new Set(validSeries.flatMap((series) => series.points.map((pt) => pt.day).filter(Boolean)))].sort();
  const bySeriesDay = validSeries.map((series) => new Map(series.points.map((pt) => [pt.day, pt])));
  const lastCumUsd = new Array(validSeries.length).fill(0);
  const lastCumRuneBase = new Array(validSeries.length).fill(0n);
  let hasAnyCumUsd = false;
  let hasAnyCumRune = false;

  const points = allDays.map((day) => {
    let volumeRuneBase = 0n;
    let hasVolRune = false;
    let volumeUsd = 0;
    let hasVolUsd = false;
    let feesRuneBase = 0n;
    let hasFeesRune = false;
    let feesUsd = 0;
    let hasFeesUsd = false;
    let depthUsd = 0;
    let hasDepthUsd = false;
    let partial = false;
    let depthPartial = false;
    let runePriceUsd = null;
    let depthUpdatedAt = null;

    for (let i = 0; i < validSeries.length; i += 1) {
      const pt = bySeriesDay[i].get(day);
      if (!pt) continue;
      if (pt.volumeRuneBase !== null) {
        volumeRuneBase += BigInt(pt.volumeRuneBase);
        hasVolRune = true;
      }
      if (pt.volumeUsd !== null) {
        volumeUsd += pt.volumeUsd;
        hasVolUsd = true;
      }
      if (pt.feesRuneBase !== null) {
        feesRuneBase += BigInt(pt.feesRuneBase);
        hasFeesRune = true;
      }
      if (pt.feesUsd !== null) {
        feesUsd += pt.feesUsd;
        hasFeesUsd = true;
      }
      if (pt.depthUsd !== null) {
        depthUsd += pt.depthUsd;
        hasDepthUsd = true;
      }
      if (pt.cumulativeFeesUsd !== null) {
        lastCumUsd[i] = pt.cumulativeFeesUsd;
        hasAnyCumUsd = true;
      }
      if (pt.cumulativeFeesRuneBase !== null) {
        lastCumRuneBase[i] = BigInt(pt.cumulativeFeesRuneBase);
        hasAnyCumRune = true;
      }
      if (pt.partial) partial = true;
      if (pt.depthPartial) depthPartial = true;
      if (runePriceUsd === null && pt.runePriceUsd !== null) runePriceUsd = pt.runePriceUsd;
      if (pt.depthUpdatedAt && (!depthUpdatedAt || pt.depthUpdatedAt > depthUpdatedAt)) {
        depthUpdatedAt = pt.depthUpdatedAt;
      }
    }

    const totalCumUsd = hasAnyCumUsd ? lastCumUsd.reduce((sum, val) => sum + val, 0) : null;
    const totalCumRuneBase = hasAnyCumRune ? lastCumRuneBase.reduce((sum, val) => sum + val, 0n) : null;

    return {
      day,
      volumeRuneBase: hasVolRune ? volumeRuneBase.toString() : null,
      volumeRune: hasVolRune ? Number(volumeRuneBase) / 1e8 : null,
      volumeUsd: hasVolUsd ? Math.round(volumeUsd * 100) / 100 : null,
      feesRuneBase: hasFeesRune ? feesRuneBase.toString() : null,
      feesRune: hasFeesRune ? Number(feesRuneBase) / 1e8 : null,
      feesUsd: hasFeesUsd ? Math.round(feesUsd * 100) / 100 : null,
      cumulativeFeesRuneBase: totalCumRuneBase !== null ? totalCumRuneBase.toString() : null,
      cumulativeFeesRune: totalCumRuneBase !== null ? Number(totalCumRuneBase) / 1e8 : null,
      cumulativeFeesUsd: totalCumUsd !== null ? Math.round(totalCumUsd * 100) / 100 : null,
      depthUsd: hasDepthUsd ? Math.round(depthUsd * 100) / 100 : null,
      depthPartial,
      depthUpdatedAt,
      runePriceUsd,
      partial,
      source: 'chain-aggregate'
    };
  });

  const firstIndexedDays = validSeries.map((s) => s.coverage?.firstIndexedDay).filter(Boolean).sort();
  const missingDays = [...new Set(validSeries.flatMap((s) => s.coverage?.missingDays || []))].sort();
  const depthMissingDays = [...new Set(validSeries.flatMap((s) => s.coverage?.depthMissingDays || []))].sort();
  const warnings = [...new Set(validSeries.flatMap((s) => s.warnings || []))];
  const asOfDates = validSeries.map((s) => s.asOf).filter(Boolean).sort();

  return {
    asset: normalizedChain,
    symbol: normalizedChain,
    isChainGroup: true,
    poolCount: validSeries.length,
    range: range === 'all' ? 'all' : '30d',
    asOf: asOfDates.at(-1) || null,
    stale: validSeries.some((s) => Boolean(s.stale)),
    points,
    coverage: {
      firstIndexedDay: firstIndexedDays[0] || points[0]?.day || '',
      firstDisplayedDay: points[0]?.day || '',
      lastDay: points.at(-1)?.day || '',
      observedDays: points.length,
      missingDays,
      depthMissingDays
    },
    warnings
  };
}

export function normalizePoolAnalysisSeries(payload = {}) {
  return {
    asset: String(payload.asset || '').toUpperCase(),
    symbol: String(payload.symbol || '').toUpperCase(),
    range: payload.range === 'all' ? 'all' : '30d',
    asOf: payload.as_of || null,
    stale: Boolean(payload.stale),
    points: (Array.isArray(payload.points) ? payload.points : []).map((row) => ({
      day: date(row.day),
      volumeRuneBase: baseString(row.volume_rune_e8),
      volumeRune: baseToNumber(row.volume_rune_e8),
      volumeUsd: finite(row.volume_usd),
      feesRuneBase: baseString(row.fees_rune_e8),
      feesRune: baseToNumber(row.fees_rune_e8),
      feesUsd: finite(row.fees_usd),
      cumulativeFeesRuneBase: baseString(row.cumulative_fees_rune_e8),
      cumulativeFeesRune: baseToNumber(row.cumulative_fees_rune_e8),
      cumulativeFeesUsd: finite(row.cumulative_fees_usd),
      depthUsd: finite(row.depth_usd),
      depthPartial: Boolean(row.depth_partial),
      depthUpdatedAt: row.depth_updated_at || null,
      runePriceUsd: finite(row.rune_price_usd),
      partial: Boolean(row.partial),
      source: String(row.source || '')
    })).filter((row) => row.day),
    coverage: {
      firstIndexedDay: date(payload.coverage?.first_indexed_day),
      firstDisplayedDay: date(payload.coverage?.first_displayed_day),
      lastDay: date(payload.coverage?.last_day),
      observedDays: Math.max(0, Number(payload.coverage?.observed_days) || 0),
      missingDays: Array.isArray(payload.coverage?.missing_days) ? payload.coverage.missing_days : [],
      depthMissingDays: Array.isArray(payload.coverage?.depth_missing_days) ? payload.coverage.depth_missing_days : []
    },
    warnings: Array.isArray(payload.warnings) ? payload.warnings : []
  };
}

export function formatPoolAnalysisUsd(value, options = {}) {
  const numeric = finite(value);
  if (numeric === null) return '—';
  return new Intl.NumberFormat('en-US', {
    style: 'currency',
    currency: 'USD',
    notation: options.compact ? 'compact' : 'standard',
    maximumFractionDigits: options.compact ? 2 : numeric >= 1 ? 2 : 5
  }).format(numeric);
}

export function formatPoolAnalysisNumber(value, options = {}) {
  const numeric = finite(value);
  if (numeric === null) return '—';
  return new Intl.NumberFormat('en-US', {
    notation: options.compact ? 'compact' : 'standard',
    maximumFractionDigits: options.maximumFractionDigits ?? 2
  }).format(numeric);
}

export function formatPoolAnalysisPercent(value) {
  const numeric = finite(value);
  return numeric === null ? '—' : `${numeric.toFixed(Math.abs(numeric) < 1 ? 2 : 1)}%`;
}

export function formatPoolAnalysisTurnover(value, periodId = '24h') {
  const period = POOL_ANALYSIS_TABLE_PERIODS.find((candidate) => candidate.id === periodId);
  if (!period || period.days <= 1) return formatPoolAnalysisPercent(value);
  const numeric = finite(value);
  return numeric === null ? '—' : `${formatPoolAnalysisNumber(numeric / 100, { maximumFractionDigits: 0 })}x`;
}
