import { compactTableLayout } from '../utils/compact-table.js';
import {
  getAffiliateBrandById,
  resolveAffiliateCodeMeta
} from '../../../shared/affiliates/catalog.js';
import {
  AFFILIATES_CHART_RANGES,
  AFFILIATES_TABLE_PERIODS
} from '../../../shared/affiliates/model.js';

export { AFFILIATES_CHART_RANGES, AFFILIATES_TABLE_PERIODS };

export const AFFILIATES_COLUMNS = Object.freeze([
  { id: 'name', label: 'AFFILIATE', defaultDirection: 'asc' },
  { id: 'volumeUsd', label: 'VOLUME', defaultDirection: 'desc', description: 'Total USD swap volume routed through this affiliate in the selected window' },
  { id: 'swaps', label: 'SWAPS', defaultDirection: 'desc', description: 'Unique swap count attributed to this affiliate' },
  { id: 'avgSwapUsd', label: 'AVG SWAP', defaultDirection: 'desc', description: 'Average swap size (USD volume / swap count)' },
  { id: 'tcFeesUsd', label: 'TC FEES', defaultDirection: 'desc', description: 'THORChain protocol liquidity fees generated (valued at historical daily RUNE/USD)' },
  { id: 'tcFeePercent', label: 'TC FEE %', defaultDirection: 'desc', description: 'Effective TC liquidity fee rate (TC fees / volume)' },
  { id: 'affiliateFeesUsd', label: 'AFF FEES', defaultDirection: 'desc', description: 'Affiliate fee revenue earned by this affiliate' },
  { id: 'affiliateFeePercent', label: 'AFF FEE %', defaultDirection: 'desc', description: 'Effective affiliate fee rate (affiliate fees / volume)' }
]);

export function affiliateTableLayout(width, sortColumn) {
  return compactTableLayout(AFFILIATES_COLUMNS, width, sortColumn, [
    'name', 'volumeUsd', 'affiliateFeesUsd', 'tcFeesUsd', 'swaps', 'avgSwapUsd'
  ]);
}

export const AFFILIATES_LINE_OVERLAYS = Object.freeze([
  { id: 'none', label: 'OFF', field: null },
  { id: 'cumulativeVolume', label: 'CUM VOL', field: 'cumulativeVolumeUsd' },
  { id: 'cumulativeTcFees', label: 'CUM TC', field: 'cumulativeTcFeesUsd' },
  { id: 'cumulativeAffiliateFees', label: 'CUM AFF', field: 'cumulativeAffiliateFeesUsd' }
]);

export const AFFILIATES_OVERVIEW_METRICS = Object.freeze([
  { id: 'affiliateFees', label: 'AFF FEES', totalField: 'totalAffiliateFeesUsd', mapField: 'byBrandAffiliateFeesUsd' },
  { id: 'tcFees', label: 'TC FEES', totalField: 'totalTcFeesUsd', mapField: 'byBrandTcFeesUsd' },
  { id: 'volume', label: 'VOLUME', totalField: 'totalVolumeUsd', mapField: 'byBrandVolumeUsd' }
]);

function finite(value, fallback = null) {
  if (value === null || value === undefined || value === '') return fallback;
  const num = Number(value);
  return Number.isFinite(num) ? num : fallback;
}

function normalizePeriodSummary(raw = {}, period) {
  return {
    id: period.id,
    label: period.label,
    days: period.days,
    startDay: String(raw.start_day || ''),
    endDay: String(raw.end_day || ''),
    affiliatedVolumeUsd: finite(raw.affiliated_volume_usd, 0),
    totalNetworkVolumeUsd: finite(raw.total_network_volume_usd, null),
    affiliatedVolumeSharePercent: finite(raw.affiliated_volume_share_percent, null),
    affiliatedTcFeesUsd: finite(raw.affiliated_tc_fees_usd, 0),
    affiliatedTcFeesRune: finite(raw.affiliated_tc_fees_rune, 0),
    totalNetworkTcFeesUsd: finite(raw.total_network_tc_fees_usd, null),
    affiliatedTcFeesSharePercent: finite(raw.affiliated_tc_fees_share_percent, null),
    affiliatedFeesUsd: finite(raw.affiliated_fees_usd, 0),
    affiliatedFeesRune: finite(raw.affiliated_fees_rune, 0),
    affiliatedSwaps: Math.max(0, Math.trunc(finite(raw.affiliated_swaps, 0))),
    totalNetworkSwaps: Math.max(0, Math.trunc(finite(raw.total_network_swaps, 0))),
    avgSwapUsd: finite(raw.avg_swap_usd, null),
    avgTcFeePercent: finite(raw.avg_tc_fee_percent, null),
    avgTcFeeBps: finite(raw.avg_tc_fee_bps, null),
    avgAffiliateFeePercent: finite(raw.avg_affiliate_fee_percent, null),
    avgAffiliateFeeBps: finite(raw.avg_affiliate_fee_bps, null),
    activeBrandCount: Math.max(0, Math.trunc(finite(raw.active_brand_count, 0))),
    activeCodeCount: Math.max(0, Math.trunc(finite(raw.active_code_count, 0))),
    routeDaysCovered: Math.max(0, Math.trunc(finite(raw.route_days_covered, 0))),
    feeDaysCovered: Math.max(0, Math.trunc(finite(raw.fee_days_covered, 0)))
  };
}

function normalizeRowMetrics(raw = {}) {
  return {
    volumeUsd: finite(raw.volume_usd, 0),
    volumeSharePercent: finite(raw.volume_share_percent, null),
    tcFeesUsd: finite(raw.tc_fees_usd, 0),
    tcFeesRune: finite(raw.tc_fees_rune, 0),
    tcFeesSharePercent: finite(raw.tc_fees_share_percent, null),
    tcFeePercent: finite(raw.tc_fee_percent, null),
    tcFeeBps: finite(raw.tc_fee_bps, null),
    affiliateFeesUsd: finite(raw.affiliate_fees_usd, 0),
    affiliateFeesRune: finite(raw.affiliate_fees_rune, 0),
    affiliateFeesSharePercent: finite(raw.affiliate_fees_share_percent, null),
    affiliateFeePercent: finite(raw.affiliate_fee_percent, null),
    affiliateFeeBps: finite(raw.affiliate_fee_bps, null),
    swaps: Math.max(0, Math.trunc(finite(raw.swaps, 0))),
    feeSwaps: Math.max(0, Math.trunc(finite(raw.fee_swaps, 0))),
    avgSwapUsd: finite(raw.avg_swap_usd, null),
    routeDays: Math.max(0, Math.trunc(finite(raw.route_days, 0))),
    feeDays: Math.max(0, Math.trunc(finite(raw.fee_days, 0)))
  };
}

function normalizeEntity(raw = {}, isCode = false) {
  const periodMetrics = {};
  for (const period of AFFILIATES_TABLE_PERIODS) {
    periodMetrics[period.id] = normalizeRowMetrics(raw.period_metrics?.[period.id]);
  }
  const id = String(raw.id || raw.code || '');
  const code = isCode ? String(raw.code || raw.id || '') : null;
  const brandId = isCode ? String(raw.brand_id || raw.id || '') : id;
  const codes = Array.isArray(raw.codes) ? raw.codes.map(String) : [];
  const catalogBrand = getAffiliateBrandById(brandId)
    || (code ? resolveAffiliateCodeMeta(code) : null)
    || (!raw.known && codes.length === 1 ? resolveAffiliateCodeMeta(codes[0]) : null);
  const resolvedBrandName = (!raw.known && catalogBrand?.known)
    ? catalogBrand.name
    : String(raw.brand_name || raw.name || raw.id || '');
  const resolvedName = (!raw.known && catalogBrand?.known && !isCode)
    ? catalogBrand.name
    : String(raw.name || raw.id || '');
  return {
    id,
    code,
    brandId,
    name: resolvedName,
    brandName: resolvedBrandName,
    logo: String(catalogBrand?.logo || raw.logo || ''),
    color: String(raw.color || catalogBrand?.color || '#18e078'),
    known: Boolean(raw.known || catalogBrand?.known),
    codes,
    periodMetrics
  };
}

export function normalizeAffiliatesSummary(payload = {}) {
  const periodSummaries = {};
  for (const period of AFFILIATES_TABLE_PERIODS) {
    periodSummaries[period.id] = normalizePeriodSummary(payload.period_summaries?.[period.id], period);
  }
  const brands = (Array.isArray(payload.brands) ? payload.brands : [])
    .map((row) => normalizeEntity(row, false))
    .filter((row) => row.id);
  const codes = (Array.isArray(payload.codes) ? payload.codes : [])
    .map((row) => normalizeEntity(row, true))
    .filter((row) => row.id);

  const overviewSeries = (Array.isArray(payload.overview?.series) ? payload.overview.series : []).map((s) => {
    const id = String(s.id || '');
    const seriesBrand = getAffiliateBrandById(id);
    return {
      id,
      name: String(s.name || s.id || ''),
      color: String(s.color || '#78b0ff'),
      logo: String(seriesBrand?.logo || s.logo || '')
    };
  }).filter((s) => s.id);

  const overviewDaily = (Array.isArray(payload.overview?.daily) ? payload.overview.daily : []).map((row) => ({
    day: String(row.day || ''),
    totalVolumeUsd: finite(row.total_volume_usd, 0),
    totalTcFeesUsd: finite(row.total_tc_fees_usd, 0),
    totalAffiliateFeesUsd: finite(row.total_affiliate_fees_usd, 0),
    byBrandVolumeUsd: row.by_brand_volume_usd && typeof row.by_brand_volume_usd === 'object' ? row.by_brand_volume_usd : {},
    byBrandTcFeesUsd: row.by_brand_tc_fees_usd && typeof row.by_brand_tc_fees_usd === 'object' ? row.by_brand_tc_fees_usd : {},
    byBrandAffiliateFeesUsd: row.by_brand_affiliate_fees_usd && typeof row.by_brand_affiliate_fees_usd === 'object' ? row.by_brand_affiliate_fees_usd : {},
    partial: Boolean(row.partial)
  })).filter((row) => row.day);

  const liveRaw = payload.live && typeof payload.live === 'object' ? payload.live : null;
  const modelRevision = String(
    payload.model_revision
    || liveRaw?.model_revision
    || payload.read_model?.model_revision
    || ''
  ) || null;
  const live = {
    active: Boolean(liveRaw?.active),
    source: String(liveRaw?.source || ''),
    day: String(liveRaw?.day || ''),
    throughHeight: finite(liveRaw?.through_height, null),
    throughTime: liveRaw?.through_time || null,
    blocksCovered: Math.max(0, Math.trunc(finite(liveRaw?.blocks_covered, 0))),
    swapEvents: Math.max(0, Math.trunc(finite(liveRaw?.swap_events, 0))),
    affiliateFeeEvents: Math.max(0, Math.trunc(finite(liveRaw?.affiliate_fee_events, 0))),
    runePriceUsd: finite(liveRaw?.rune_price_usd, null),
    reason: String(liveRaw?.reason || '')
  };

  return {
    asOf: payload.as_of || payload.read_model?.generated_at || null,
    latestDay: payload.latest_day || null,
    latestCompletedDay: payload.latest_completed_day || null,
    modelRevision,
    live,
    periodSummaries,
    brands,
    codes,
    overview: {
      series: overviewSeries,
      daily: overviewDaily
    },
    coverage: payload.coverage && typeof payload.coverage === 'object' ? payload.coverage : {},
    stale: Boolean(payload.stale || payload.read_model?.stale),
    warnings: Array.isArray(payload.warnings) ? payload.warnings.map(String) : []
  };
}

export function selectAffiliatePeriodRows(rows = [], periodId = '30d') {
  return rows.map((row) => {
    const metrics = row.periodMetrics?.[periodId] || normalizeRowMetrics({});
    return { ...row, ...metrics, selectedPeriodId: periodId };
  });
}

export function computeTcFeesSummary(summary = {}, brands = [], periodId = '30d', { excludeSto = false } = {}) {
  const baseTcFeesUsd = finite(summary?.affiliatedTcFeesUsd, 0);
  const baseTcFeesRune = finite(summary?.affiliatedTcFeesRune, 0);
  const baseVolumeUsd = finite(summary?.affiliatedVolumeUsd, 0);
  if (!excludeSto) {
    return {
      tcFeesUsd: baseTcFeesUsd,
      tcFeesRune: baseTcFeesRune,
      avgTcFeePercent: finite(summary?.avgTcFeePercent, null),
      avgTcFeeBps: finite(summary?.avgTcFeeBps, null),
      excludedStoUsd: 0,
      excludedStoRune: 0
    };
  }
  const stoBrand = (Array.isArray(brands) ? brands : []).find(
    (brand) => brand?.id === 'thorchain-org' || (Array.isArray(brand?.codes) && brand.codes.includes('sto'))
  );
  const stoMetrics = stoBrand?.periodMetrics?.[periodId] || null;
  const stoTcFeesUsd = finite(stoMetrics?.tcFeesUsd, 0);
  const stoTcFeesRune = finite(stoMetrics?.tcFeesRune, 0);
  const stoVolumeUsd = finite(stoMetrics?.volumeUsd, 0);

  const tcFeesUsd = Math.max(0, Math.round((baseTcFeesUsd - stoTcFeesUsd) * 100) / 100);
  const tcFeesRune = Math.max(0, Math.round((baseTcFeesRune - stoTcFeesRune) * 10000) / 10000);
  const remainingVolumeUsd = Math.max(0, baseVolumeUsd - stoVolumeUsd);
  const avgTcFeePercent = remainingVolumeUsd > 0
    ? Math.round(((tcFeesUsd / remainingVolumeUsd) * 100) * 10000) / 10000
    : null;
  const avgTcFeeBps = avgTcFeePercent !== null
    ? Math.round((avgTcFeePercent * 100) * 100) / 100
    : null;

  return {
    tcFeesUsd,
    tcFeesRune,
    avgTcFeePercent,
    avgTcFeeBps,
    excludedStoUsd: stoTcFeesUsd,
    excludedStoRune: stoTcFeesRune
  };
}

export function filterAffiliateRows(rows = [], { search = '', hideZero = true } = {}) {
  const query = String(search || '').trim().toLowerCase();
  return rows.filter((row) => {
    const hasActivity = (row.volumeUsd || 0) > 0 || (row.tcFeesUsd || 0) > 0 || (row.affiliateFeesUsd || 0) > 0 || (row.swaps || 0) > 0;
    if (hideZero && !query && !hasActivity) return false;
    if (!query) return true;
    return row.name.toLowerCase().includes(query)
      || row.id.toLowerCase().includes(query)
      || row.codes.some((code) => code.toLowerCase().includes(query));
  });
}

export function sortAffiliateRows(rows = [], { column = 'volumeUsd', direction = 'desc' } = {}) {
  const dir = direction === 'asc' ? 1 : -1;
  return [...rows].sort((left, right) => {
    if (column === 'name') {
      return dir * left.name.localeCompare(right.name);
    }
    const a = finite(left[column], null);
    const b = finite(right[column], null);
    if (a === null && b === null) return left.name.localeCompare(right.name);
    if (a === null) return 1;
    if (b === null) return -1;
    if (a !== b) return dir * (a - b);
    return (right.affiliateFeesUsd || 0) - (left.affiliateFeesUsd || 0)
      || (right.volumeUsd || 0) - (left.volumeUsd || 0)
      || left.name.localeCompare(right.name);
  });
}

export function normalizeAffiliateSeries(payload = {}) {
  const points = (Array.isArray(payload.points) ? payload.points : []).map((row) => ({
    day: String(row.day || ''),
    volumeUsd: finite(row.volume_usd, 0),
    tcFeesUsd: finite(row.tc_fees_usd, 0),
    tcFeesRune: finite(row.tc_fees_rune, 0),
    affiliateFeesUsd: finite(row.affiliate_fees_usd, 0),
    affiliateFeesRune: finite(row.affiliate_fees_rune, 0),
    swaps: Math.max(0, Math.trunc(finite(row.swaps, 0))),
    avgSwapUsd: finite(row.avg_swap_usd, null),
    tcFeeBps: finite(row.tc_fee_bps, null),
    affiliateFeeBps: finite(row.affiliate_fee_bps, null),
    cumulativeVolumeUsd: finite(row.cumulative_volume_usd, 0),
    cumulativeTcFeesUsd: finite(row.cumulative_tc_fees_usd, 0),
    cumulativeAffiliateFeesUsd: finite(row.cumulative_affiliate_fees_usd, 0),
    partial: Boolean(row.partial)
  })).filter((point) => point.day);

  const affiliate = String(payload.affiliate || '');
  const catalogBrand = getAffiliateBrandById(affiliate) || resolveAffiliateCodeMeta(affiliate);
  const liveRaw = payload.live && typeof payload.live === 'object' ? payload.live : null;
  return {
    affiliate,
    viewMode: payload.view_mode === 'code' ? 'code' : 'brand',
    name: String(payload.name || payload.affiliate || ''),
    logo: String(catalogBrand?.logo || payload.logo || ''),
    color: String(payload.color || catalogBrand?.color || '#18e078'),
    codes: Array.isArray(payload.codes) ? payload.codes.map(String) : [],
    range: String(payload.range || '90d'),
    asOf: payload.as_of || null,
    live: {
      active: Boolean(liveRaw?.active),
      throughHeight: finite(liveRaw?.through_height, null),
      throughTime: liveRaw?.through_time || null
    },
    points,
    coverage: payload.coverage && typeof payload.coverage === 'object' ? payload.coverage : {},
    warnings: Array.isArray(payload.warnings) ? payload.warnings.map(String) : []
  };
}

export function buildMarketOverviewView(overview = { series: [], daily: [] }, {
  metricId = 'affiliateFees',
  rangeId = '90d'
} = {}) {
  const metric = AFFILIATES_OVERVIEW_METRICS.find((m) => m.id === metricId) || AFFILIATES_OVERVIEW_METRICS[0];
  const range = AFFILIATES_CHART_RANGES.find((r) => r.id === rangeId) || AFFILIATES_CHART_RANGES[1];
  const series = Array.isArray(overview.series) ? overview.series : [];
  const allDaily = Array.isArray(overview.daily) ? overview.daily : [];
  const sliced = range.days && allDaily.length > range.days
    ? allDaily.slice(-range.days)
    : allDaily;

  const totalsBySeries = new Map(series.map((s) => [s.id, 0]));
  let grandTotal = 0;
  const runningCumulative = new Map(series.map((s) => [s.id, 0]));

  const dailyRows = sliced.map((row) => {
    const map = row[metric.mapField] || {};
    const total = Number(row[metric.totalField]) || 0;
    grandTotal += total;
    const flat = {
      day: row.day,
      total,
      partial: row.partial
    };
    for (const s of series) {
      const value = Number(map[s.id]) || 0;
      flat[`val_${s.id}`] = value;
      flat[`pct_${s.id}`] = total > 0 ? (value / total) * 100 : 0;
      totalsBySeries.set(s.id, (totalsBySeries.get(s.id) || 0) + value);
      const nextCum = (runningCumulative.get(s.id) || 0) + value;
      runningCumulative.set(s.id, nextCum);
      flat[`cum_${s.id}`] = Math.round(nextCum * 100) / 100;
    }
    return flat;
  });

  const shareRanking = series
    .map((s) => {
      const valueUsd = Math.round((totalsBySeries.get(s.id) || 0) * 100) / 100;
      return {
        ...s,
        valueUsd,
        sharePercent: grandTotal > 0 ? (valueUsd / grandTotal) * 100 : 0
      };
    })
    .filter((s) => s.valueUsd > 0)
    .sort((a, b) => {
      if (a.id === 'other') return 1;
      if (b.id === 'other') return -1;
      return b.valueUsd - a.valueUsd;
    });

  const topCumulativeSeries = shareRanking.filter((s) => s.id !== 'other').slice(0, 6);

  return {
    metric,
    series,
    dailyRows,
    grandTotal: Math.round(grandTotal * 100) / 100,
    shareRanking,
    topCumulativeSeries
  };
}

const COMPACT_USD = new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD', notation: 'compact', maximumFractionDigits: 2 });
const STANDARD_USD = new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD', maximumFractionDigits: 2 });
const SMALL_USD = new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD', minimumFractionDigits: 2, maximumFractionDigits: 2 });
const INT_FORMAT = new Intl.NumberFormat('en-US', { maximumFractionDigits: 0 });
const RUNE_FORMAT = new Intl.NumberFormat('en-US', { maximumFractionDigits: 2 });

export function formatAffUsd(value, { compact = false } = {}) {
  const n = finite(value, null);
  if (n === null) return '—';
  if (compact && Math.abs(n) >= 1_000) return COMPACT_USD.format(n);
  if (Math.abs(n) < 1_000) return SMALL_USD.format(n);
  return STANDARD_USD.format(n);
}

export function formatAffCount(value) {
  const n = finite(value, null);
  return n === null ? '—' : INT_FORMAT.format(Math.trunc(n));
}

export function formatAffPercent(value, digits = 2) {
  const n = finite(value, null);
  if (n === null) return '—';
  return `${n.toLocaleString('en-US', { minimumFractionDigits: digits, maximumFractionDigits: digits })}%`;
}

export function formatAffBps(value) {
  const n = finite(value, null);
  if (n === null) return '—';
  const digits = Math.abs(n) < 10 && n !== 0 ? 1 : 0;
  return `${n.toLocaleString('en-US', { maximumFractionDigits: digits })} bps`;
}

export function formatAffRune(value) {
  const n = finite(value, null);
  return n === null ? '—' : `${RUNE_FORMAT.format(n)} ᚱ`;
}
