import {
  normalizeAffiliateCode,
  resolveAffiliateBrandMeta,
  resolveAffiliateCodeMeta,
  splitAffiliateRoute
} from './catalog.js';

export const AFFILIATES_TABLE_PERIODS = Object.freeze([
  { id: '24h', label: '24H', days: 1 },
  { id: '7d', label: '7D', days: 7 },
  { id: '30d', label: '30D', days: 30 },
  { id: '90d', label: '90D', days: 90 },
  { id: '1y', label: '1Y', days: 365 }
]);

export const AFFILIATES_CHART_RANGES = Object.freeze([
  { id: '30d', label: '30D', days: 30 },
  { id: '90d', label: '90D', days: 90 },
  { id: '1y', label: '1Y', days: 365 },
  { id: 'all', label: 'ALL', days: null }
]);

export const AFFILIATES_OVERVIEW_TOP_N = 8;

const E8 = 1e8;

function finite(value, fallback = null) {
  if (value === null || value === undefined || value === '') return fallback;
  const num = Number(value);
  return Number.isFinite(num) ? num : fallback;
}

function nonNegNumber(value, fallback = 0) {
  const num = finite(value, null);
  return num !== null && num >= 0 ? num : fallback;
}

function utcDay(value) {
  if (value instanceof Date) return Number.isFinite(value.getTime()) ? value.toISOString().slice(0, 10) : '';
  const raw = String(value || '').trim();
  if (/^\d{4}-\d{2}-\d{2}/.test(raw)) return raw.slice(0, 10);
  const unix = finite(raw, null);
  if (unix !== null && unix > 1_500_000_000) {
    const ms = unix > 1e12 ? unix : unix * 1000;
    const d = new Date(ms);
    return Number.isFinite(d.getTime()) ? d.toISOString().slice(0, 10) : '';
  }
  const parsed = Date.parse(raw);
  return Number.isFinite(parsed) ? new Date(parsed).toISOString().slice(0, 10) : '';
}

function addDaysUtc(day, delta) {
  const ms = Date.parse(`${day}T00:00:00Z`);
  if (!Number.isFinite(ms)) return '';
  return new Date(ms + delta * 86_400_000).toISOString().slice(0, 10);
}

/**
 * Converts TC liquidity fees in RUNE (1e8 base) to historical USD using the
 * UTC day's RUNE/USD price. Avoids Midgard's `/history/affiliate/earnings`
 * `earningsUSD` quirk where historical days are revalued at current spot RUNE.
 */
export function tcFeesUsdFromRuneBase(runeE8, runePriceUsd, fallbackUsdCents = null) {
  const runeBase = nonNegNumber(runeE8, null);
  const price = finite(runePriceUsd, null);
  if (runeBase !== null && price !== null && price > 0) {
    return (runeBase / E8) * price;
  }
  if (runeBase === 0) return 0;
  const cents = nonNegNumber(fallbackUsdCents, null);
  return cents !== null ? cents / 100 : 0;
}

function roundUsd(value) {
  return Number.isFinite(value) ? Math.round(value * 100) / 100 : null;
}

function roundMetric(value, decimals = 4) {
  if (!Number.isFinite(value)) return null;
  const scale = 10 ** decimals;
  return Math.round(value * scale) / scale;
}

function emptyBucket() {
  return {
    volumeUsd: 0,
    tcFeesUsd: 0,
    tcFeesRune: 0,
    affiliateFeesUsd: 0,
    affiliateFeesRune: 0,
    swaps: 0,
    feeSwaps: 0,
    observedRouteDays: new Set(),
    observedFeeDays: new Set(),
    activeCodes: new Set()
  };
}

function finalizeRowPeriod(bucket, totalAffiliatedVolumeUsd, totalAffiliatedTcFeesUsd, totalAffiliatedFeesUsd) {
  const volumeUsd = roundUsd(bucket.volumeUsd);
  const tcFeesUsd = roundUsd(bucket.tcFeesUsd);
  const tcFeesRune = roundMetric(bucket.tcFeesRune, 4);
  const affiliateFeesUsd = roundUsd(bucket.affiliateFeesUsd);
  const affiliateFeesRune = roundMetric(bucket.affiliateFeesRune, 4);
  const swaps = Math.max(0, Math.trunc(bucket.swaps));
  const feeSwaps = Math.max(0, Math.trunc(bucket.feeSwaps));
  const effectiveSwaps = swaps > 0 ? swaps : feeSwaps;
  const avgSwapUsd = swaps > 0 && volumeUsd > 0 ? roundUsd(volumeUsd / swaps) : null;
  const tcFeePercent = volumeUsd > 0 ? roundMetric((tcFeesUsd / volumeUsd) * 100, 4) : null;
  const affiliateFeePercent = volumeUsd > 0 ? roundMetric((affiliateFeesUsd / volumeUsd) * 100, 4) : null;
  return {
    volume_usd: volumeUsd,
    volume_share_percent: totalAffiliatedVolumeUsd > 0
      ? roundMetric((volumeUsd / totalAffiliatedVolumeUsd) * 100, 3)
      : null,
    tc_fees_usd: tcFeesUsd,
    tc_fees_rune: tcFeesRune,
    tc_fees_share_percent: totalAffiliatedTcFeesUsd > 0
      ? roundMetric((tcFeesUsd / totalAffiliatedTcFeesUsd) * 100, 3)
      : null,
    tc_fee_percent: tcFeePercent,
    tc_fee_bps: tcFeePercent !== null ? roundMetric(tcFeePercent * 100, 2) : null,
    affiliate_fees_usd: affiliateFeesUsd,
    affiliate_fees_rune: affiliateFeesRune,
    affiliate_fees_share_percent: totalAffiliatedFeesUsd > 0
      ? roundMetric((affiliateFeesUsd / totalAffiliatedFeesUsd) * 100, 3)
      : null,
    affiliate_fee_percent: affiliateFeePercent,
    affiliate_fee_bps: affiliateFeePercent !== null ? roundMetric(affiliateFeePercent * 100, 2) : null,
    swaps: effectiveSwaps,
    fee_swaps: feeSwaps,
    avg_swap_usd: avgSwapUsd,
    route_days: bucket.observedRouteDays.size,
    fee_days: bucket.observedFeeDays.size
  };
}

/**
 * Builds the canonical `affiliates:v1` read model from daily route rows
 * (`affiliates_daily_routes`), daily affiliate fee rows (`affiliates_daily_fees`),
 * and daily network swap totals (`swapDays`).
 *
 * Route-level deduplication rule:
 * - Network totals sum each unique `route_key !== ''` ONCE (never double-counting
 *   composite routes like `-_/t1`).
 * - Per-affiliate rows credit every constituent code/brand on a composite route
 *   with that route's volume & TC fees (matching Raynalytics), while strictly
 *   attributing each code's own earned affiliate fees from `feeRows`.
 */
export function buildAffiliatesReadModelPayload({
  routeRows = [],
  feeRows = [],
  swapDays = [],
  rolling24hOverlay = null,
  asOf = null,
  warnings = [],
  coverage = null
} = {}) {
  const swapDayMap = new Map();
  for (const row of Array.isArray(swapDays) ? swapDays : []) {
    const day = utcDay(row?.day ?? row?.startTime);
    if (!day) continue;
    const runePriceUsd = finite(row?.rune_price_usd ?? row?.runePriceUSD, null);
    const totalVolumeUsd = finite(row?.total_volume_usd, null)
      ?? (finite(row?.total_volume_usd_e2 ?? row?.totalVolumeUSD, null) !== null
        ? Number(row.total_volume_usd_e2 ?? row.totalVolumeUSD) / 100
        : null);
    const totalFeesRune = finite(row?.total_fees_rune, null)
      ?? (finite(row?.total_fees_rune_e8 ?? row?.totalFees, null) !== null
        ? Number(row.total_fees_rune_e8 ?? row.totalFees) / E8
        : null);
    const totalFeesUsd = finite(row?.total_fees_usd ?? row?.total_liquidity_fees_usd, null)
      ?? (totalFeesRune !== null && runePriceUsd > 0 ? totalFeesRune * runePriceUsd : null);
    const totalSwaps = Math.max(0, Math.trunc(nonNegNumber(row?.total_swaps ?? row?.totalCount, 0)));
    swapDayMap.set(day, {
      day,
      runePriceUsd: runePriceUsd > 0 ? runePriceUsd : null,
      totalVolumeUsd: totalVolumeUsd !== null && totalVolumeUsd >= 0 ? totalVolumeUsd : null,
      totalFeesUsd: totalFeesUsd !== null && totalFeesUsd >= 0 ? totalFeesUsd : null,
      totalSwaps
    });
  }

  // Normalize daily route rows and fee rows.
  const normalizedRoutes = [];
  const routeDaySet = new Set();
  for (const row of Array.isArray(routeRows) ? routeRows : []) {
    const day = utcDay(row?.day ?? row?.startTime);
    if (!day) continue;
    const routeKey = String(row?.route_key ?? row?.affiliate ?? '').trim().toLowerCase();
    const runePriceUsd = finite(row?.rune_price_usd, null) ?? swapDayMap.get(day)?.runePriceUsd ?? null;
    const volumeUsd = finite(row?.volume_usd, null)
      ?? (finite(row?.volume_usd_e2 ?? row?.volumeUSD, null) !== null
        ? nonNegNumber(row?.volume_usd_e2 ?? row?.volumeUSD) / 100
        : 0);
    const tcFeesRuneBase = nonNegNumber(row?.tc_fees_rune_e8 ?? row?.earningsRUNE, 0);
    const tcFeesRune = tcFeesRuneBase / E8;
    const tcFeesUsd = finite(row?.tc_fees_usd, null)
      ?? tcFeesUsdFromRuneBase(tcFeesRuneBase, runePriceUsd, row?.earnings_usd_e2 ?? row?.earningsUSD);
    const swaps = Math.max(0, Math.trunc(nonNegNumber(row?.swap_count ?? row?.count, 0)));
    if (volumeUsd === 0 && tcFeesRuneBase === 0 && swaps === 0) continue;
    routeDaySet.add(day);
    normalizedRoutes.push({
      day,
      routeKey,
      codes: splitAffiliateRoute(routeKey),
      volumeUsd,
      tcFeesUsd,
      tcFeesRune,
      swaps,
      partial: Boolean(row?.partial)
    });
  }

  const normalizedFees = [];
  const feeDaySet = new Set();
  for (const row of Array.isArray(feeRows) ? feeRows : []) {
    const day = utcDay(row?.day ?? row?.startTime);
    const code = normalizeAffiliateCode(row?.thorname ?? row?.code);
    if (!day || !code) continue;
    const runeBase = nonNegNumber(row?.affiliate_fees_rune_e8 ?? row?.volume, 0);
    const affiliateFeesRune = runeBase / E8;
    const affiliateFeesUsd = finite(row?.affiliate_fees_usd, null)
      ?? (finite(row?.affiliate_fees_usd_e2 ?? row?.volumeUSD, null) !== null
        ? nonNegNumber(row?.affiliate_fees_usd_e2 ?? row?.volumeUSD) / 100
        : 0);
    const feeSwaps = Math.max(0, Math.trunc(nonNegNumber(row?.fee_count ?? row?.count, 0)));
    if (affiliateFeesUsd === 0 && runeBase === 0 && feeSwaps === 0) continue;
    feeDaySet.add(day);
    normalizedFees.push({
      day,
      code,
      affiliateFeesUsd,
      affiliateFeesRune,
      feeSwaps,
      partial: Boolean(row?.partial)
    });
  }

  const allDays = [...new Set([...routeDaySet, ...feeDaySet, ...swapDayMap.keys()])].sort();
  const latestDay = allDays.at(-1) || '';
  const latestRouteDay = [...routeDaySet].sort().at(-1) || latestDay;
  // Anchor period windows on the latest completed UTC day when today is still partial
  // and has negligible volume, OR include up through latestDay (using latestDay - days + 1
  // for multi-day windows, and for 24h using the latest completed day if today is partial
  // and yesterday exists, otherwise latestDay).
  const todayUtc = utcDay(asOf || new Date().toISOString());
  const hasCompleteYesterday = latestDay === todayUtc && allDays.length >= 2;
  const anchorCompletedDay = hasCompleteYesterday ? allDays[allDays.length - 2] : latestDay;

  function windowBounds(period) {
    if (!latestDay) return { startDay: '', endDay: '' };
    if (period.days === 1) {
      // Use latest completed UTC day for clean 24H apples-to-apples comparison
      // (matching Pool Analysis daily fallback & Raynalytics 1d).
      const target = routeDaySet.has(anchorCompletedDay) ? anchorCompletedDay : latestRouteDay;
      return { startDay: target, endDay: target };
    }
    const endDay = latestDay;
    const startDay = addDaysUtc(endDay, -(period.days - 1));
    return { startDay, endDay };
  }

  const periodSummaries = {};
  const byBrandPeriods = new Map(); // brandId -> { meta, activeCodes, periods: Map<periodId, bucket> }
  const byCodePeriods = new Map();  // code -> { meta, periods: Map<periodId, bucket> }

  function ensureBrand(brandId, code) {
    let entry = byBrandPeriods.get(brandId);
    if (!entry) {
      const meta = resolveAffiliateBrandMeta(brandId);
      entry = {
        id: meta.id,
        name: meta.name,
        logo: meta.logo,
        color: meta.color,
        known: meta.known,
        activeCodes: new Set(),
        periods: new Map(AFFILIATES_TABLE_PERIODS.map((p) => [p.id, emptyBucket()]))
      };
      byBrandPeriods.set(brandId, entry);
    }
    if (code) entry.activeCodes.add(code);
    return entry;
  }

  function ensureCode(code) {
    let entry = byCodePeriods.get(code);
    if (!entry) {
      const meta = resolveAffiliateCodeMeta(code);
      entry = {
        id: meta.code,
        code: meta.code,
        brandId: meta.brandId,
        name: meta.known ? `${meta.name} (${meta.code})` : meta.name,
        brandName: meta.name,
        logo: meta.logo,
        color: meta.color,
        known: meta.known,
        periods: new Map(AFFILIATES_TABLE_PERIODS.map((p) => [p.id, emptyBucket()]))
      };
      byCodePeriods.set(code, entry);
    }
    return entry;
  }

  for (const period of AFFILIATES_TABLE_PERIODS) {
    const useRolling24h = period.days === 1 && rolling24hOverlay?.ok === true;
    const { startDay, endDay } = useRolling24h
      ? {
        startDay: utcDay(rolling24hOverlay.windowStart || asOf) || latestDay,
        endDay: utcDay(rolling24hOverlay.windowEnd || asOf) || latestDay
      }
      : windowBounds(period);
    let affiliatedVolumeUsd = 0;
    let affiliatedTcFeesUsd = 0;
    let affiliatedTcFeesRune = 0;
    let affiliatedSwaps = 0;
    let affiliatedFeesUsd = 0;
    let affiliatedFeesRune = 0;
    let unaffiliatedVolumeUsd = 0;
    let unaffiliatedTcFeesUsd = 0;
    let unaffiliatedSwaps = 0;
    let networkVolumeUsd = 0;
    let networkTcFeesUsd = 0;
    let networkSwaps = 0;
    let networkDays = 0;
    const activeBrands = new Set();
    const activeCodes = new Set();
    const coveredRouteDays = new Set();
    const coveredFeeDays = new Set();

    let periodRoutes = normalizedRoutes;
    let periodFees = normalizedFees;

    if (useRolling24h) {
      const rNet = rolling24hOverlay.networkRow || {};
      const rPrice = finite(rNet.rune_price_usd, null);
      const rVol = finite(rNet.total_volume_usd, null)
        ?? (finite(rNet.total_volume_usd_e2, null) !== null ? Number(rNet.total_volume_usd_e2) / 100 : null);
      const rFeesRune = finite(rNet.total_fees_rune_e8, null) !== null ? Number(rNet.total_fees_rune_e8) / E8 : null;
      const rFeesUsd = rFeesRune !== null && rPrice > 0 ? rFeesRune * rPrice : null;
      if (rVol !== null && rVol >= 0) {
        networkVolumeUsd = rVol;
        networkDays = 1;
      }
      if (rFeesUsd !== null && rFeesUsd >= 0) networkTcFeesUsd = rFeesUsd;
      networkSwaps = Math.max(0, Math.trunc(nonNegNumber(rNet.total_swaps, 0)));

      periodRoutes = (Array.isArray(rolling24hOverlay.routeRows) ? rolling24hOverlay.routeRows : []).map((row) => {
        const routeKey = String(row?.route_key ?? '').trim().toLowerCase();
        const price = finite(row?.rune_price_usd, null) ?? rPrice;
        const volumeUsd = finite(row?.volume_usd, null)
          ?? (finite(row?.volume_usd_e2, null) !== null ? nonNegNumber(row.volume_usd_e2) / 100 : 0);
        const tcFeesRuneBase = nonNegNumber(row?.tc_fees_rune_e8, 0);
        return {
          day: endDay,
          routeKey,
          codes: splitAffiliateRoute(routeKey),
          volumeUsd,
          tcFeesUsd: tcFeesUsdFromRuneBase(tcFeesRuneBase, price),
          tcFeesRune: tcFeesRuneBase / E8,
          swaps: Math.max(0, Math.trunc(nonNegNumber(row?.swap_count, 0))),
          partial: true
        };
      }).filter((r) => r.volumeUsd > 0 || r.tcFeesRune > 0 || r.swaps > 0);

      periodFees = (Array.isArray(rolling24hOverlay.feeRows) ? rolling24hOverlay.feeRows : []).map((row) => {
        const code = normalizeAffiliateCode(row?.thorname ?? row?.code);
        const runeBase = nonNegNumber(row?.affiliate_fees_rune_e8, 0);
        const usd = finite(row?.affiliate_fees_usd_e2, null) !== null ? nonNegNumber(row.affiliate_fees_usd_e2) / 100 : 0;
        const feeSwaps = Math.max(0, Math.trunc(nonNegNumber(row?.fee_count, 0)));
        return {
          day: endDay,
          code,
          affiliateFeesUsd: usd,
          affiliateFeesRune: runeBase / E8,
          feeSwaps,
          partial: true
        };
      }).filter((f) => f.code && (f.affiliateFeesUsd > 0 || f.affiliateFeesRune > 0 || f.feeSwaps > 0));
    } else {
      for (const [day, swapInfo] of swapDayMap.entries()) {
        if (startDay && (day < startDay || day > endDay)) continue;
        if (swapInfo.totalVolumeUsd !== null) {
          networkVolumeUsd += swapInfo.totalVolumeUsd;
          networkDays += 1;
        }
        if (swapInfo.totalFeesUsd !== null) networkTcFeesUsd += swapInfo.totalFeesUsd;
        networkSwaps += swapInfo.totalSwaps;
      }
    }

    for (const route of periodRoutes) {
      if (!useRolling24h && startDay && (route.day < startDay || route.day > endDay)) continue;
      coveredRouteDays.add(route.day);
      if (!route.codes.length) {
        unaffiliatedVolumeUsd += route.volumeUsd;
        unaffiliatedTcFeesUsd += route.tcFeesUsd;
        unaffiliatedSwaps += route.swaps;
        continue;
      }
      affiliatedVolumeUsd += route.volumeUsd;
      affiliatedTcFeesUsd += route.tcFeesUsd;
      affiliatedTcFeesRune += route.tcFeesRune;
      affiliatedSwaps += route.swaps;

      const creditedBrands = new Set();
      for (const code of route.codes) {
        activeCodes.add(code);
        const codeEntry = ensureCode(code);
        const cb = codeEntry.periods.get(period.id);
        cb.volumeUsd += route.volumeUsd;
        cb.tcFeesUsd += route.tcFeesUsd;
        cb.tcFeesRune += route.tcFeesRune;
        cb.swaps += route.swaps;
        cb.observedRouteDays.add(route.day);

        const brandId = codeEntry.brandId;
        activeBrands.add(brandId);
        const brandEntry = ensureBrand(brandId, code);
        if (!creditedBrands.has(brandId)) {
          creditedBrands.add(brandId);
          const bb = brandEntry.periods.get(period.id);
          bb.volumeUsd += route.volumeUsd;
          bb.tcFeesUsd += route.tcFeesUsd;
          bb.tcFeesRune += route.tcFeesRune;
          bb.swaps += route.swaps;
          bb.observedRouteDays.add(route.day);
          bb.activeCodes.add(code);
        }
      }
    }

    for (const fee of periodFees) {
      if (!useRolling24h && startDay && (fee.day < startDay || fee.day > endDay)) continue;
      coveredFeeDays.add(fee.day);
      affiliatedFeesUsd += fee.affiliateFeesUsd;
      affiliatedFeesRune += fee.affiliateFeesRune;

      activeCodes.add(fee.code);
      const codeEntry = ensureCode(fee.code);
      const cb = codeEntry.periods.get(period.id);
      cb.affiliateFeesUsd += fee.affiliateFeesUsd;
      cb.affiliateFeesRune += fee.affiliateFeesRune;
      cb.feeSwaps += fee.feeSwaps;
      cb.observedFeeDays.add(fee.day);

      const brandId = codeEntry.brandId;
      activeBrands.add(brandId);
      const brandEntry = ensureBrand(brandId, fee.code);
      const bb = brandEntry.periods.get(period.id);
      bb.affiliateFeesUsd += fee.affiliateFeesUsd;
      bb.affiliateFeesRune += fee.affiliateFeesRune;
      bb.feeSwaps += fee.feeSwaps;
      bb.observedFeeDays.add(fee.day);
      bb.activeCodes.add(fee.code);
    }

    const totalVolumeBasis = networkVolumeUsd > 0
      ? networkVolumeUsd
      : (affiliatedVolumeUsd + unaffiliatedVolumeUsd);
    const totalTcFeesBasis = networkTcFeesUsd > 0
      ? networkTcFeesUsd
      : (affiliatedTcFeesUsd + unaffiliatedTcFeesUsd);

    const avgTcFeePercent = affiliatedVolumeUsd > 0
      ? roundMetric((affiliatedTcFeesUsd / affiliatedVolumeUsd) * 100, 4)
      : null;
    const avgAffFeePercent = affiliatedVolumeUsd > 0
      ? roundMetric((affiliatedFeesUsd / affiliatedVolumeUsd) * 100, 4)
      : null;

    periodSummaries[period.id] = {
      id: period.id,
      label: period.label,
      days: period.days,
      start_day: startDay || null,
      end_day: endDay || null,
      affiliated_volume_usd: roundUsd(affiliatedVolumeUsd),
      total_network_volume_usd: totalVolumeBasis > 0 ? roundUsd(totalVolumeBasis) : null,
      affiliated_volume_share_percent: totalVolumeBasis > 0
        ? roundMetric((affiliatedVolumeUsd / totalVolumeBasis) * 100, 2)
        : null,
      affiliated_tc_fees_usd: roundUsd(affiliatedTcFeesUsd),
      affiliated_tc_fees_rune: roundMetric(affiliatedTcFeesRune, 4),
      total_network_tc_fees_usd: totalTcFeesBasis > 0 ? roundUsd(totalTcFeesBasis) : null,
      affiliated_tc_fees_share_percent: totalTcFeesBasis > 0
        ? roundMetric((affiliatedTcFeesUsd / totalTcFeesBasis) * 100, 2)
        : null,
      affiliated_fees_usd: roundUsd(affiliatedFeesUsd),
      affiliated_fees_rune: roundMetric(affiliatedFeesRune, 4),
      affiliated_swaps: affiliatedSwaps,
      total_network_swaps: networkSwaps > 0 ? networkSwaps : (affiliatedSwaps + unaffiliatedSwaps),
      avg_swap_usd: affiliatedSwaps > 0 ? roundUsd(affiliatedVolumeUsd / affiliatedSwaps) : null,
      avg_tc_fee_percent: avgTcFeePercent,
      avg_tc_fee_bps: avgTcFeePercent !== null ? roundMetric(avgTcFeePercent * 100, 2) : null,
      avg_affiliate_fee_percent: avgAffFeePercent,
      avg_affiliate_fee_bps: avgAffFeePercent !== null ? roundMetric(avgAffFeePercent * 100, 2) : null,
      active_brand_count: activeBrands.size,
      active_code_count: activeCodes.size,
      route_days_covered: coveredRouteDays.size,
      fee_days_covered: coveredFeeDays.size,
      network_days_covered: networkDays
    };
  }

  const brands = [...byBrandPeriods.values()].map((entry) => {
    const periodMetrics = {};
    for (const period of AFFILIATES_TABLE_PERIODS) {
      const totals = periodSummaries[period.id];
      periodMetrics[period.id] = finalizeRowPeriod(
        entry.periods.get(period.id),
        totals.affiliated_volume_usd || 0,
        totals.affiliated_tc_fees_usd || 0,
        totals.affiliated_fees_usd || 0
      );
    }
    return {
      id: entry.id,
      name: entry.name,
      logo: entry.logo,
      color: entry.color,
      known: entry.known,
      codes: [...entry.activeCodes].sort(),
      period_metrics: periodMetrics
    };
  }).sort((a, b) => (
    (b.period_metrics['30d']?.volume_usd || 0) - (a.period_metrics['30d']?.volume_usd || 0)
    || (b.period_metrics['30d']?.affiliate_fees_usd || 0) - (a.period_metrics['30d']?.affiliate_fees_usd || 0)
    || a.name.localeCompare(b.name)
  ));

  const codes = [...byCodePeriods.values()].map((entry) => {
    const periodMetrics = {};
    for (const period of AFFILIATES_TABLE_PERIODS) {
      const totals = periodSummaries[period.id];
      periodMetrics[period.id] = finalizeRowPeriod(
        entry.periods.get(period.id),
        totals.affiliated_volume_usd || 0,
        totals.affiliated_tc_fees_usd || 0,
        totals.affiliated_fees_usd || 0
      );
    }
    return {
      id: entry.id,
      code: entry.code,
      brand_id: entry.brandId,
      name: entry.name,
      brand_name: entry.brandName,
      logo: entry.logo,
      color: entry.color,
      known: entry.known,
      codes: [entry.code],
      period_metrics: periodMetrics
    };
  }).sort((a, b) => (
    (b.period_metrics['30d']?.volume_usd || 0) - (a.period_metrics['30d']?.volume_usd || 0)
    || (b.period_metrics['30d']?.affiliate_fees_usd || 0) - (a.period_metrics['30d']?.affiliate_fees_usd || 0)
    || a.code.localeCompare(b.code)
  ));

  // Build market overview daily breakdown for Top N brands + 'other' (up to 365 days).
  const overviewStart = latestDay ? addDaysUtc(latestDay, -364) : '';
  const brandScore365 = new Map();
  for (const b of brands) {
    const m = b.period_metrics['1y'] || b.period_metrics['30d'];
    brandScore365.set(b.id, (m?.affiliate_fees_usd || 0) + (m?.volume_usd || 0) * 0.002 + (m?.tc_fees_usd || 0));
  }
  const topOverviewBrands = [...brands]
    .sort((a, b) => (brandScore365.get(b.id) || 0) - (brandScore365.get(a.id) || 0))
    .slice(0, AFFILIATES_OVERVIEW_TOP_N);
  const topBrandIdSet = new Set(topOverviewBrands.map((b) => b.id));

  const dailyBuckets = new Map();
  function ensureOverviewDay(day) {
    let row = dailyBuckets.get(day);
    if (!row) {
      row = {
        day,
        total_volume_usd: 0,
        total_tc_fees_usd: 0,
        total_affiliate_fees_usd: 0,
        by_brand_volume_usd: {},
        by_brand_tc_fees_usd: {},
        by_brand_affiliate_fees_usd: {},
        partial: day === todayUtc
      };
      dailyBuckets.set(day, row);
    }
    return row;
  }

  for (const route of normalizedRoutes) {
    if (!route.codes.length) continue;
    if (overviewStart && route.day < overviewStart) continue;
    const bucket = ensureOverviewDay(route.day);
    bucket.total_volume_usd += route.volumeUsd;
    bucket.total_tc_fees_usd += route.tcFeesUsd;
    // Attribute composite routes to the first non-SwapKit brand (frontend wallet)
    // when building market-share stacks so stacked totals never double-count!
    const routeBrands = [...new Set(route.codes.map((c) => resolveAffiliateCodeMeta(c).brandId))];
    const primaryBrand = routeBrands.find((id) => id !== 'swapkit') || routeBrands[0];
    const slot = topBrandIdSet.has(primaryBrand) ? primaryBrand : 'other';
    bucket.by_brand_volume_usd[slot] = (bucket.by_brand_volume_usd[slot] || 0) + route.volumeUsd;
    bucket.by_brand_tc_fees_usd[slot] = (bucket.by_brand_tc_fees_usd[slot] || 0) + route.tcFeesUsd;
  }

  for (const fee of normalizedFees) {
    if (overviewStart && fee.day < overviewStart) continue;
    const bucket = ensureOverviewDay(fee.day);
    bucket.total_affiliate_fees_usd += fee.affiliateFeesUsd;
    const brandId = resolveAffiliateCodeMeta(fee.code).brandId;
    const slot = topBrandIdSet.has(brandId) ? brandId : 'other';
    bucket.by_brand_affiliate_fees_usd[slot] = (bucket.by_brand_affiliate_fees_usd[slot] || 0) + fee.affiliateFeesUsd;
  }

  const overviewDaily = [...dailyBuckets.values()]
    .sort((a, b) => a.day.localeCompare(b.day))
    .map((row) => ({
      day: row.day,
      total_volume_usd: roundUsd(row.total_volume_usd),
      total_tc_fees_usd: roundUsd(row.total_tc_fees_usd),
      total_affiliate_fees_usd: roundUsd(row.total_affiliate_fees_usd),
      by_brand_volume_usd: Object.fromEntries(
        Object.entries(row.by_brand_volume_usd).map(([k, v]) => [k, roundUsd(v)])
      ),
      by_brand_tc_fees_usd: Object.fromEntries(
        Object.entries(row.by_brand_tc_fees_usd).map(([k, v]) => [k, roundUsd(v)])
      ),
      by_brand_affiliate_fees_usd: Object.fromEntries(
        Object.entries(row.by_brand_affiliate_fees_usd).map(([k, v]) => [k, roundUsd(v)])
      ),
      partial: row.partial
    }));

  const overviewSeries = [
    ...topOverviewBrands.map((b) => ({ id: b.id, name: b.name, color: b.color, logo: b.logo })),
    { id: 'other', name: 'Other', color: '#6b7280', logo: '' }
  ];

  return {
    schema_version: 1,
    as_of: asOf || new Date().toISOString(),
    latest_day: latestDay || null,
    latest_completed_day: anchorCompletedDay || null,
    period_summaries: periodSummaries,
    brands,
    codes,
    overview: {
      series: overviewSeries,
      daily: overviewDaily
    },
    coverage: coverage || {
      first_day: allDays[0] || null,
      last_day: latestDay || null,
      route_days: routeDaySet.size,
      fee_days: feeDaySet.size,
      total_brands: brands.length,
      total_codes: codes.length
    },
    warnings: Array.isArray(warnings) ? [...new Set(warnings.filter(Boolean))] : []
  };
}

/**
 * Builds an individual affiliate's (brand or code) daily time series containing
 * Volume (USD), TC Liquidity Fees (USD & RUNE), Affiliate Fees (USD & RUNE),
 * swap counts, and cumulative trajectories.
 */
export function buildAffiliateDailySeriesPayload({
  affiliateId = '',
  viewMode = 'brand',
  codes = [],
  routeRows = [],
  feeRows = [],
  swapDays = [],
  range = '90d',
  asOf = null,
  warnings = []
} = {}) {
  const isBrand = viewMode !== 'code';
  const normalizedId = normalizeAffiliateCode(affiliateId);
  const meta = isBrand
    ? resolveAffiliateBrandMeta(normalizedId)
    : resolveAffiliateCodeMeta(normalizedId);
  const targetCodes = new Set(
    (Array.isArray(codes) && codes.length ? codes : (isBrand ? meta?.codes : [normalizedId]))
      .map(normalizeAffiliateCode)
      .filter(Boolean)
  );
  if (!targetCodes.size && normalizedId) targetCodes.add(normalizedId);

  const swapPriceByDay = new Map();
  for (const row of Array.isArray(swapDays) ? swapDays : []) {
    const day = utcDay(row?.day ?? row?.startTime);
    const price = finite(row?.rune_price_usd ?? row?.runePriceUSD, null);
    if (day && price > 0) swapPriceByDay.set(day, price);
  }

  const byDay = new Map();
  function ensureDay(day) {
    let row = byDay.get(day);
    if (!row) {
      row = {
        day,
        volumeUsd: 0,
        tcFeesUsd: 0,
        tcFeesRune: 0,
        affiliateFeesUsd: 0,
        affiliateFeesRune: 0,
        swaps: 0,
        feeSwaps: 0,
        partial: false,
        hasRouteData: false,
        hasFeeData: false
      };
      byDay.set(day, row);
    }
    return row;
  }

  for (const row of Array.isArray(routeRows) ? routeRows : []) {
    const day = utcDay(row?.day ?? row?.startTime);
    if (!day) continue;
    const routeCodes = splitAffiliateRoute(row?.route_key ?? row?.affiliate);
    if (!routeCodes.some((c) => targetCodes.has(c))) continue;
    const runePriceUsd = finite(row?.rune_price_usd, null) ?? swapPriceByDay.get(day) ?? null;
    const volumeUsd = finite(row?.volume_usd, null)
      ?? (finite(row?.volume_usd_e2 ?? row?.volumeUSD, null) !== null
        ? nonNegNumber(row?.volume_usd_e2 ?? row?.volumeUSD) / 100
        : 0);
    const tcFeesRuneBase = nonNegNumber(row?.tc_fees_rune_e8 ?? row?.earningsRUNE, 0);
    const tcFeesRune = tcFeesRuneBase / E8;
    const tcFeesUsd = finite(row?.tc_fees_usd, null)
      ?? tcFeesUsdFromRuneBase(tcFeesRuneBase, runePriceUsd, row?.earnings_usd_e2 ?? row?.earningsUSD);
    const swaps = Math.max(0, Math.trunc(nonNegNumber(row?.swap_count ?? row?.count, 0)));

    const bucket = ensureDay(day);
    bucket.volumeUsd += volumeUsd;
    bucket.tcFeesUsd += tcFeesUsd;
    bucket.tcFeesRune += tcFeesRune;
    bucket.swaps += swaps;
    bucket.hasRouteData = true;
    if (row?.partial) bucket.partial = true;
  }

  for (const row of Array.isArray(feeRows) ? feeRows : []) {
    const day = utcDay(row?.day ?? row?.startTime);
    const code = normalizeAffiliateCode(row?.thorname ?? row?.code);
    if (!day || !targetCodes.has(code)) continue;
    const runeBase = nonNegNumber(row?.affiliate_fees_rune_e8 ?? row?.volume, 0);
    const affiliateFeesRune = runeBase / E8;
    const affiliateFeesUsd = finite(row?.affiliate_fees_usd, null)
      ?? (finite(row?.affiliate_fees_usd_e2 ?? row?.volumeUSD, null) !== null
        ? nonNegNumber(row?.affiliate_fees_usd_e2 ?? row?.volumeUSD) / 100
        : 0);
    const feeSwaps = Math.max(0, Math.trunc(nonNegNumber(row?.fee_count ?? row?.count, 0)));

    const bucket = ensureDay(day);
    bucket.affiliateFeesUsd += affiliateFeesUsd;
    bucket.affiliateFeesRune += affiliateFeesRune;
    bucket.feeSwaps += feeSwaps;
    bucket.hasFeeData = true;
    if (row?.partial) bucket.partial = true;
  }

  const todayUtc = utcDay(asOf || new Date().toISOString());
  const rawDays = [...byDay.keys()].sort();
  const endDay = todayUtc || rawDays.at(-1) || '';
  const firstObservedDay = rawDays[0] || '';

  const rangeObj = AFFILIATES_CHART_RANGES.find((r) => r.id === range) || AFFILIATES_CHART_RANGES[1];
  const windowStartDay = rangeObj.days && endDay
    ? addDaysUtc(endDay, -(rangeObj.days - 1))
    : firstObservedDay;

  // Build contiguous daily grid from earliest of firstObservedDay/windowStartDay through endDay
  // so zero-activity days render honestly as 0 and cumulative lines stay continuous.
  const gridStart = firstObservedDay && (!windowStartDay || firstObservedDay < windowStartDay)
    ? firstObservedDay
    : windowStartDay;

  const fullPoints = [];
  let cumVolume = 0;
  let cumTcFees = 0;
  let cumAffFees = 0;

  if (gridStart && endDay && gridStart <= endDay) {
    let cursor = gridStart;
    let safety = 0;
    while (cursor <= endDay && safety < 2500) {
      const b = byDay.get(cursor);
      const volumeUsd = b ? roundUsd(b.volumeUsd) : 0;
      const tcFeesUsd = b ? roundUsd(b.tcFeesUsd) : 0;
      const tcFeesRune = b ? roundMetric(b.tcFeesRune, 4) : 0;
      const affiliateFeesUsd = b ? roundUsd(b.affiliateFeesUsd) : 0;
      const affiliateFeesRune = b ? roundMetric(b.affiliateFeesRune, 4) : 0;
      const swaps = b ? (b.swaps > 0 ? b.swaps : b.feeSwaps) : 0;

      cumVolume += volumeUsd;
      cumTcFees += tcFeesUsd;
      cumAffFees += affiliateFeesUsd;

      fullPoints.push({
        day: cursor,
        volume_usd: volumeUsd,
        tc_fees_usd: tcFeesUsd,
        tc_fees_rune: tcFeesRune,
        affiliate_fees_usd: affiliateFeesUsd,
        affiliate_fees_rune: affiliateFeesRune,
        swaps,
        avg_swap_usd: swaps > 0 && volumeUsd > 0 ? roundUsd(volumeUsd / swaps) : null,
        tc_fee_bps: volumeUsd > 0 ? roundMetric((tcFeesUsd / volumeUsd) * 10_000, 2) : null,
        affiliate_fee_bps: volumeUsd > 0 ? roundMetric((affiliateFeesUsd / volumeUsd) * 10_000, 2) : null,
        cumulative_volume_usd: roundUsd(cumVolume),
        cumulative_tc_fees_usd: roundUsd(cumTcFees),
        cumulative_affiliate_fees_usd: roundUsd(cumAffFees),
        partial: cursor === todayUtc || Boolean(b?.partial)
      });
      cursor = addDaysUtc(cursor, 1);
      safety += 1;
    }
  }

  const points = windowStartDay
    ? fullPoints.filter((point) => point.day >= windowStartDay)
    : fullPoints;

  return {
    schema_version: 1,
    affiliate: normalizedId,
    view_mode: isBrand ? 'brand' : 'code',
    name: meta?.name || normalizedId,
    logo: meta?.logo || '',
    color: meta?.color || '#18e078',
    codes: [...targetCodes].sort(),
    range: rangeObj.id,
    as_of: asOf || new Date().toISOString(),
    points,
    coverage: {
      first_indexed_day: firstObservedDay || null,
      last_day: endDay || null,
      total_days: points.length
    },
    warnings: Array.isArray(warnings) ? [...new Set(warnings.filter(Boolean))] : []
  };
}
