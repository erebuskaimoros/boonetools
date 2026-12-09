import { TERMINAL_CHART_PALETTE as palette } from '../charts/terminal.js';
import { buildTimeSeriesOption, timeSeriesTooltip, utcDayLabel } from '../charts/time-series.js';
import { AFFILIATES_LINE_OVERLAYS, formatAffBps, formatAffCount, formatAffRune, formatAffUsd } from './model.js';

const COMPACT_USD = new Intl.NumberFormat('en-US', {
  style: 'currency',
  currency: 'USD',
  notation: 'compact',
  maximumFractionDigits: 1
});

function formatCompactAxis(value) {
  return value == null ? '—' : COMPACT_USD.format(value);
}

export function affiliateHistorySeries(lineOverlayId = 'none') {
  const overlay = AFFILIATES_LINE_OVERLAYS.find((o) => o.id === lineOverlayId) || AFFILIATES_LINE_OVERLAYS[0];
  /** @type {Array<{ id: string, label: string, mark: string, color: string, fill?: string, field: string, axis: string, aggregate?: string, barGap?: string, barCategoryGap?: string, omitWhenHidden?: boolean }>} */
  const base = [
    { id: 'volume', label: 'VOLUME', mark: 'bar', color: palette.info, fill: 'rgba(85,136,204,0.34)', field: 'volumeUsd', axis: 'volume', barGap: '0%', barCategoryGap: '26%', omitWhenHidden: true },
    { id: 'tcFees', label: 'TC FEES', mark: 'bar', color: palette.amber, fill: 'rgba(242,190,54,0.38)', field: 'tcFeesUsd', axis: 'fees', barGap: '0%', barCategoryGap: '26%', omitWhenHidden: true },
    { id: 'affiliateFees', label: 'AFFILIATE FEES', mark: 'bar', color: palette.accent, fill: 'rgba(24,224,120,0.38)', field: 'affiliateFeesUsd', axis: 'fees', barGap: '0%', barCategoryGap: '26%', omitWhenHidden: true }
  ];
  if (overlay.field) {
    base.push({
      id: 'cumulative',
      label: overlay.label,
      mark: 'line',
      color: '#e5e7eb',
      field: overlay.field,
      axis: 'cumulative',
      aggregate: 'last'
    });
  }
  return base;
}

function buildRowTooltipLines(header, metrics, seriesList, hidden) {
  const visible = (id) => !hidden.includes(id);
  const lines = [header];
  for (const s of seriesList) {
    if (!visible(s.id)) continue;
    let extra = '';
    if (s.id === 'tcFees' && metrics.tcFeeBps !== null) {
      extra = ` (${formatAffRune(metrics.tcFeesRune)} · ${formatAffBps(metrics.tcFeeBps)})`;
    } else if (s.id === 'affiliateFees' && metrics.affiliateFeeBps !== null) {
      extra = ` (${formatAffRune(metrics.affiliateFeesRune)} · ${formatAffBps(metrics.affiliateFeeBps)})`;
    }
    lines.push({
      ...s,
      text: `${s.label}: ${formatAffUsd(metrics[s.field])}${extra}`
    });
  }
  lines.push(
    `SWAPS: ${formatAffCount(metrics.swaps)} · AVG SWAP: ${formatAffUsd(metrics.avgSwapUsd, { compact: true })}`
  );
  if (metrics.partial) lines.push('LIVE PARTIAL UTC DAY');
  return timeSeriesTooltip(lines);
}

/**
 * Builds the ECharts option for an expanded affiliate row's daily Volume,
 * TC Liquidity Fees, and Affiliate Fees history chart.
 */
export function buildAffiliateHistoryOption(rows, {
  lineMetric = undefined,
  lineOverlay = 'none',
  hidden = [],
  ...viewport
} = {}) {
  const seriesList = affiliateHistorySeries(lineMetric ?? lineOverlay);
  const hasCumulative = seriesList.some((s) => s.id === 'cumulative');

  const axes = [
    {
      id: 'volume',
      label: 'VOLUME · USD',
      color: palette.info,
      position: 'left',
      baseline: 'zero',
      format: formatCompactAxis,
      tooltipFormat: (v) => formatAffUsd(v)
    },
    {
      id: 'fees',
      label: 'TC + AFF FEES · USD',
      color: palette.accent,
      position: 'right',
      baseline: 'zero',
      format: formatCompactAxis,
      tooltipFormat: (v) => formatAffUsd(v)
    },
    ...(hasCumulative ? [{
      id: 'cumulative',
      label: 'CUMULATIVE · USD',
      color: '#e5e7eb',
      position: 'right',
      baseline: 'auto',
      format: formatCompactAxis,
      tooltipFormat: (v) => formatAffUsd(v)
    }] : [])
  ];

  return buildTimeSeriesOption(rows, {
    ...viewport,
    hidden,
    axes,
    series: seriesList.map((s) => ({
      ...s,
      aggregate: s.aggregate || 'sum',
      smooth: s.mark === 'line' ? 0.1 : 0,
      data: hidden.includes(s.id) ? [] : rows.map((row) => row[s.field])
    })),
    tooltip: (row) => buildRowTooltipLines(`${utcDayLabel(row.day)} · UTC`, row, seriesList, hidden),
    groupedTooltip: (bucket, { rows: sourceRows, grain, hidden: activeHidden }) => {
      const volumeUsd = sourceRows.reduce((acc, r) => acc + (r.volumeUsd || 0), 0);
      const tcFeesUsd = sourceRows.reduce((acc, r) => acc + (r.tcFeesUsd || 0), 0);
      const tcFeesRune = sourceRows.reduce((acc, r) => acc + (r.tcFeesRune || 0), 0);
      const affiliateFeesUsd = sourceRows.reduce((acc, r) => acc + (r.affiliateFeesUsd || 0), 0);
      const affiliateFeesRune = sourceRows.reduce((acc, r) => acc + (r.affiliateFeesRune || 0), 0);
      const swaps = sourceRows.reduce((acc, r) => acc + (r.swaps || 0), 0);
      const last = sourceRows.at(-1) || {};
      return buildRowTooltipLines(
        `${bucket.fromDay} → ${bucket.throughDay} · UTC ${grain.toUpperCase()}${bucket.partial ? ' · PARTIAL' : ''}`,
        {
          volumeUsd,
          tcFeesUsd,
          tcFeesRune,
          affiliateFeesUsd,
          affiliateFeesRune,
          swaps,
          avgSwapUsd: swaps > 0 ? volumeUsd / swaps : null,
          tcFeeBps: volumeUsd > 0 ? (tcFeesUsd / volumeUsd) * 10_000 : null,
          affiliateFeeBps: volumeUsd > 0 ? (affiliateFeesUsd / volumeUsd) * 10_000 : null,
          cumulativeVolumeUsd: last.cumulativeVolumeUsd ?? null,
          cumulativeTcFeesUsd: last.cumulativeTcFeesUsd ?? null,
          cumulativeAffiliateFeesUsd: last.cumulativeAffiliateFeesUsd ?? null,
          partial: bucket.partial
        },
        seriesList,
        activeHidden
      );
    }
  });
}

/**
 * Builds the stacked bar chart for Section [02] Affiliate Market Overview
 * (Top 8 brands + Other, switchable between USD and % share).
 */
export function buildMarketStackedOption(rows, {
  series = [],
  unit = undefined,
  stackMode = 'usd',
  metricLabel = 'AFF FEES',
  hidden = [],
  ...viewport
} = {}) {
  const isPercent = (unit ?? stackMode) === 'percent';
  const prefix = isPercent ? 'pct_' : 'val_';

  const axes = [{
    id: 'stack',
    label: isPercent ? `${metricLabel} SHARE · %` : `${metricLabel} · USD`,
    color: palette.text,
    position: 'left',
    baseline: 'zero',
    ...(isPercent ? { min: 0, max: 100 } : {}),
    format: (v) => v == null ? '—' : isPercent ? `${Math.round(v)}%` : COMPACT_USD.format(v),
    tooltipFormat: (v) => v == null ? '—' : isPercent ? `${Number(v).toFixed(1)}%` : formatAffUsd(v)
  }];

  const chartSeries = series.map((s) => ({
    id: s.id,
    label: s.name.toUpperCase(),
    mark: 'bar',
    stack: 'affiliates',
    axis: 'stack',
    color: s.color,
    fill: s.color,
    aggregate: isPercent ? 'mean' : 'sum',
    rolling: false,
    data: hidden.includes(s.id) ? [] : rows.map((row) => row[`${prefix}${s.id}`] ?? 0)
  }));

  function formatTooltip(header, items, total) {
    const sorted = items
      .filter((item) => item.value > 0)
      .sort((a, b) => b.value - a.value);
    const lines = [
      header,
      ...(isPercent ? [] : [`TOTAL ${metricLabel}: ${formatAffUsd(total)}`]),
      ...sorted.map((item) => ({
        id: item.id,
        color: item.color,
        fill: item.color,
        text: isPercent
          ? `${item.name}: ${item.value.toFixed(1)}%`
          : `${item.name}: ${formatAffUsd(item.value)}${total > 0 ? ` (${((item.value / total) * 100).toFixed(1)}%)` : ''}`
      }))
    ];
    return timeSeriesTooltip(lines);
  }

  return buildTimeSeriesOption(rows, {
    ...viewport,
    hidden,
    axes,
    series: chartSeries,
    tooltip: (row) => {
      const visible = series.filter((s) => !hidden.includes(s.id));
      const items = visible.map((s) => ({
        ...s,
        value: Number(row[`${prefix}${s.id}`]) || 0
      }));
      const total = visible.reduce((sum, s) => sum + (Number(row[`val_${s.id}`]) || 0), 0);
      return formatTooltip(`${utcDayLabel(row.day)} · UTC${row.partial ? ' · PARTIAL' : ''}`, items, total);
    },
    groupedTooltip: (bucket, { rows: sourceRows, grain, hidden: activeHidden }) => {
      const visible = series.filter((s) => !activeHidden.includes(s.id));
      const totals = visible.map((s) => ({
        ...s,
        rawUsd: sourceRows.reduce((sum, r) => sum + (Number(r[`val_${s.id}`]) || 0), 0)
      }));
      const grand = totals.reduce((sum, item) => sum + item.rawUsd, 0);
      const items = totals.map((item) => ({
        ...item,
        value: isPercent ? (grand > 0 ? (item.rawUsd / grand) * 100 : 0) : item.rawUsd
      }));
      return formatTooltip(
        `${bucket.fromDay} → ${bucket.throughDay} · UTC ${grain.toUpperCase()}${bucket.partial ? ' · PARTIAL' : ''}`,
        items,
        grand
      );
    }
  });
}

/**
 * Builds the multi-series cumulative trajectory line chart for Top 6 affiliates.
 */
export function buildMarketCumulativeOption(rows, {
  series = [],
  metricLabel = 'AFF FEES',
  hidden = [],
  ...viewport
} = {}) {
  const axes = [{
    id: 'cum',
    label: `CUMULATIVE ${metricLabel} · USD`,
    color: palette.text,
    position: 'left',
    baseline: 'zero',
    format: formatCompactAxis,
    tooltipFormat: (v) => formatAffUsd(v)
  }];

  const chartSeries = series.map((s) => ({
    id: s.id,
    label: s.name.toUpperCase(),
    mark: 'line',
    axis: 'cum',
    color: s.color,
    smooth: 0.1,
    aggregate: 'last',
    rolling: false,
    data: hidden.includes(s.id) ? [] : rows.map((row) => row[`cum_${s.id}`] ?? 0)
  }));

  return buildTimeSeriesOption(rows, {
    ...viewport,
    hidden,
    axes,
    series: chartSeries,
    tooltip: (row) => {
      const items = series
        .filter((s) => !hidden.includes(s.id))
        .map((s) => ({ ...s, value: Number(row[`cum_${s.id}`]) || 0 }))
        .sort((a, b) => b.value - a.value);
      return timeSeriesTooltip([
        `${utcDayLabel(row.day)} · CUMULATIVE ${metricLabel}`,
        ...items.map((item) => ({
          id: item.id,
          color: item.color,
          fill: item.color,
          text: `${item.name}: ${formatAffUsd(item.value)}`
        }))
      ]);
    }
  });
}
