import { buildTimeSeriesOption, timeSeriesTooltip, utcDayLabel } from '../charts/time-series.js';
import { DAY_MS } from '../charts/analytics.js';
import {
  POL_TRACKER_SERIES,
  POL_TRACKER_TCY_FLOW_SERIES,
  formatPolTrackerPrice,
  formatPolTrackerUsd,
  polTrackerStackValues,
  totalPolTrackerValue
} from './model.js';

const areaFill = color => color + '57';
const TCY_PAYOUT_FILL = 'rgba(45, 212, 191, 0.36)';
const TCY_SWAP_FEE_FILL = 'rgba(120, 176, 255, 0.44)';
const TCY_UNATTRIBUTED_COLOR = '#888888';
const TCY_UNATTRIBUTED_FILL = 'rgba(136, 136, 136, 0.28)';
const tcyExactFormatter = new Intl.NumberFormat('en-US', { maximumFractionDigits: 1 });

function compactTcyAxis(value) {
  if (value == null || !Number.isFinite(Number(value))) return '—';
  const amount = Number(value);
  const abs = Math.abs(amount);
  if (abs >= 1_000_000) return `${(amount / 1_000_000).toFixed(2)}M`;
  if (abs >= 1_000) return `${(amount / 1_000).toFixed(abs < 10_000 ? 1 : 0)}K`;
  return amount.toFixed(0);
}

function exactTcy(value) {
  if (value == null || !Number.isFinite(Number(value))) return 'unavailable';
  return `${tcyExactFormatter.format(Number(value))} TCY`;
}

function shareDetail(part, total, usdValue) {
  const parts = [];
  if (Number.isFinite(part) && Number.isFinite(total) && total > 0) {
    parts.push(`${((part / total) * 100).toFixed(1)}%`);
  }
  if (usdValue !== null && usdValue !== undefined && Number.isFinite(Number(usdValue))) {
    parts.push(formatPolTrackerUsd(usdValue));
  }
  return parts.length ? ` (${parts.join(' · ')})` : '';
}

export function polTrackerTooltip(row, hidden = []) {
  const tcyUnavailable = row?.protocolOwnedTcyUsd === null && String(row?.day || '') >= '2025-05-05';
  return timeSeriesTooltip([
    row.day + ' · COMPLETED UTC DAY',
    ...POL_TRACKER_SERIES.filter(item => !hidden.includes(item.id)).map(item => ({
      id: item.id, color: item.color, fill: areaFill(item.color),
      text: item.label + ': ' + formatPolTrackerUsd(item.value(row))
    })),
    'TOTAL: ' + formatPolTrackerUsd(totalPolTrackerValue(row)),
    ...(tcyUnavailable && !hidden.includes('protocol_owned_tcy')
      ? ['Protocol-owned TCY unavailable at pre-archive height (excluded from total)']
      : []),
    ...(row.complete === false ? ['Partial / missing valuations · gaps are not zero'] : [])
  ]);
}

export function buildPolTrackerOption(rows, { width = 1000, window = null, hidden = [], analysis = null } = {}) {
  const values = polTrackerStackValues(rows);
  return buildTimeSeriesOption(rows, {
    width, window, hidden, analysis,
    axes: [{ id: 'value', label: 'TRACKED VALUE · USD', position: 'left', color: '#aaa',
      format: value => formatPolTrackerUsd(value, true) }],
    series: POL_TRACKER_SERIES.map((item, index) => ({
      id: item.id, label: item.label, aggregate: 'last', axis: 'value', mark: 'line', stack: 'holdings',
      color: item.color, areaFill: areaFill(item.color), lineWidth: 1.4, data: values[index]
    })),
    tooltip: row => polTrackerTooltip(row, hidden)
  });
}

export function protocolOwnedTcyTooltip(row, hidden = []) {
  const [payoutSeries, swapFeeSeries, cumulativeSeries] = POL_TRACKER_TCY_FLOW_SERIES;
  /** @type {Array<string | { id: string, color: string, fill: string, text: string }>} */
  const lines = [`${utcDayLabel(row.day)} · COMPLETED UTC DAY`];
  const hasSplit = Number.isFinite(row.payoutTcy) && Number.isFinite(row.swapFeeTcy);
  const totalAddedUsdSuffix = row.dailyAddedUsd !== null && row.dailyAddedUsd !== undefined
    ? ` (${formatPolTrackerUsd(row.dailyAddedUsd)})`
    : '';
  lines.push(`TOTAL ADDED: ${exactTcy(row.dailyAddedTcy)}${totalAddedUsdSuffix}`);

  if (hasSplit) {
    if (!hidden.includes('payout')) {
      lines.push({
        id: 'payout',
        color: payoutSeries.color,
        fill: TCY_PAYOUT_FILL,
        text: `PAYOUT: ${exactTcy(row.payoutTcy)}${shareDetail(row.payoutTcy, row.dailyAddedTcy, row.payoutUsd)}`
      });
    }
    if (!hidden.includes('swap_fee')) {
      lines.push({
        id: 'swap_fee',
        color: swapFeeSeries.color,
        fill: TCY_SWAP_FEE_FILL,
        text: `SWAP FEES: ${exactTcy(row.swapFeeTcy)}${shareDetail(row.swapFeeTcy, row.dailyAddedTcy, row.swapFeeUsd)}`
      });
    }
  } else if (Number.isFinite(row.unattributedTcy) && row.unattributedTcy > 0) {
    lines.push({
      id: 'unattributed',
      color: TCY_UNATTRIBUTED_COLOR,
      fill: TCY_UNATTRIBUTED_FILL,
      text: `UNATTRIBUTED ADDED: ${exactTcy(row.unattributedTcy)}${totalAddedUsdSuffix}`
    });
  }

  if (!hidden.includes('cumulative')) {
    const shareSuffix = row.supplySharePercent !== null && row.supplySharePercent !== undefined
      ? ` · ${row.supplySharePercent.toFixed(2)}% supply`
      : '';
    const usdSuffix = row.cumulativeUsd !== null && row.cumulativeUsd !== undefined
      ? ` (${formatPolTrackerUsd(row.cumulativeUsd)})`
      : '';
    lines.push({
      id: 'cumulative',
      color: cumulativeSeries.color,
      fill: cumulativeSeries.color,
      text: `CUMULATIVE TCY: ${exactTcy(row.cumulativeTcy)}${shareSuffix}${usdSuffix}`
    });
  }
  if (row.priceUsd !== null && row.priceUsd !== undefined) {
    lines.push(`DAY-END TCY PRICE: ${formatPolTrackerPrice(row.priceUsd)}`);
  }
  return timeSeriesTooltip(lines);
}

export function protocolOwnedTcyGroupedTooltip(bucket, { rows = [], grain = 'week', hidden = [] } = {}) {
  const [payoutSeries, swapFeeSeries, cumulativeSeries] = POL_TRACKER_TCY_FLOW_SERIES;
  /** @type {Array<string | { id: string, color: string, fill: string, text: string }>} */
  const lines = [
    `${bucket.fromDay} → ${bucket.throughDay} · UTC ${grain.toUpperCase()}${bucket.partial ? ' · PARTIAL BUCKET' : ''}`
  ];
  const closing = rows.at(-1) || null;
  const consecutive = rows.length > 0
    && rows.length === (Date.parse(rows.at(-1).day) - Date.parse(rows[0].day)) / DAY_MS + 1;
  const allDeltas = consecutive && rows.every(row => Number.isFinite(row.dailyAddedTcy));
  const totalAddedTcy = allDeltas ? rows.reduce((sum, row) => sum + row.dailyAddedTcy, 0) : null;
  const allUsd = allDeltas && rows.every(row => Number.isFinite(row.dailyAddedUsd));
  const totalAddedUsd = allUsd ? rows.reduce((sum, row) => sum + row.dailyAddedUsd, 0) : null;
  const allSplit = allDeltas && rows.every(row => Number.isFinite(row.payoutTcy) && Number.isFinite(row.swapFeeTcy));
  const payoutTcy = allSplit ? rows.reduce((sum, row) => sum + row.payoutTcy, 0) : null;
  const swapFeeTcy = allSplit ? rows.reduce((sum, row) => sum + row.swapFeeTcy, 0) : null;
  const payoutUsd = allSplit && rows.every(row => Number.isFinite(row.payoutUsd))
    ? rows.reduce((sum, row) => sum + row.payoutUsd, 0)
    : null;
  const swapFeeUsd = allSplit && rows.every(row => Number.isFinite(row.swapFeeUsd))
    ? rows.reduce((sum, row) => sum + row.swapFeeUsd, 0)
    : null;
  const periodLabel = grain === 'week' ? 'WEEKLY' : 'MONTHLY';

  const totalUsdSuffix = totalAddedUsd !== null ? ` (${formatPolTrackerUsd(totalAddedUsd)})` : '';
  lines.push(`${periodLabel} TOTAL ADDED: ${exactTcy(totalAddedTcy)}${totalUsdSuffix}`);

  if (allSplit) {
    if (!hidden.includes('payout')) {
      lines.push({
        id: 'payout',
        color: payoutSeries.color,
        fill: TCY_PAYOUT_FILL,
        text: `${periodLabel} PAYOUT: ${exactTcy(payoutTcy)}${shareDetail(payoutTcy, totalAddedTcy, payoutUsd)}`
      });
    }
    if (!hidden.includes('swap_fee')) {
      lines.push({
        id: 'swap_fee',
        color: swapFeeSeries.color,
        fill: TCY_SWAP_FEE_FILL,
        text: `${periodLabel} SWAP FEES: ${exactTcy(swapFeeTcy)}${shareDetail(swapFeeTcy, totalAddedTcy, swapFeeUsd)}`
      });
    }
  }
  if (!hidden.includes('cumulative') && closing) {
    const shareSuffix = closing.supplySharePercent !== null && closing.supplySharePercent !== undefined
      ? ` · ${closing.supplySharePercent.toFixed(2)}% supply`
      : '';
    const usdSuffix = closing.cumulativeUsd !== null && closing.cumulativeUsd !== undefined
      ? ` (${formatPolTrackerUsd(closing.cumulativeUsd)})`
      : '';
    lines.push({
      id: 'cumulative',
      color: cumulativeSeries.color,
      fill: cumulativeSeries.color,
      text: `CUMULATIVE TCY: ${exactTcy(closing.cumulativeTcy)}${shareSuffix}${usdSuffix}`
    });
  }
  if (closing?.priceUsd !== null && closing?.priceUsd !== undefined) {
    lines.push(`CLOSING TCY PRICE: ${formatPolTrackerPrice(closing.priceUsd)}`);
  }
  lines.push('Added TCY: bucket sum · Cumulative TCY: closing balance.');
  return timeSeriesTooltip(lines);
}

export function buildProtocolOwnedTcyOption(rows, { width = 1000, window = null, hidden = [], analysis = null } = {}) {
  const [payoutSeries, swapFeeSeries, cumulativeSeries] = POL_TRACKER_TCY_FLOW_SERIES;
  const hasUnattributed = rows.some(row => Number.isFinite(row?.unattributedTcy) && row.unattributedTcy > 0);
  const series = [
    {
      ...payoutSeries,
      stack: 'tcy_added',
      aggregate: 'sum',
      axis: 'daily',
      fill: TCY_PAYOUT_FILL,
      barMaxWidth: 24,
      order: 2,
      data: rows.map(row => row.payoutTcy)
    },
    {
      ...swapFeeSeries,
      stack: 'tcy_added',
      aggregate: 'sum',
      axis: 'daily',
      fill: TCY_SWAP_FEE_FILL,
      barMaxWidth: 24,
      order: 2,
      data: rows.map(row => row.swapFeeTcy)
    },
    ...(hasUnattributed
      ? [{
        id: 'unattributed',
        label: 'UNATTRIBUTED',
        mark: 'bar',
        stack: 'tcy_added',
        aggregate: 'sum',
        axis: 'daily',
        color: TCY_UNATTRIBUTED_COLOR,
        fill: TCY_UNATTRIBUTED_FILL,
        barMaxWidth: 24,
        order: 2,
        rolling: false,
        data: rows.map(row => row.unattributedTcy || 0)
      }]
      : []),
    {
      ...cumulativeSeries,
      aggregate: 'last',
      axis: 'cumulative',
      lineWidth: 2,
      smooth: 0.08,
      order: 4,
      rolling: false,
      data: rows.map(row => row.cumulativeTcy)
    }
  ];

  return buildTimeSeriesOption(rows, {
    width,
    window,
    hidden,
    analysis,
    axes: [
      {
        id: 'daily',
        label: 'DAILY TCY ADDED',
        position: 'left',
        color: payoutSeries.color,
        baseline: 'zero',
        format: compactTcyAxis,
        tooltipFormat: exactTcy
      },
      {
        id: 'cumulative',
        label: 'CUMULATIVE TCY',
        position: 'right',
        color: cumulativeSeries.color,
        baseline: 'auto',
        format: compactTcyAxis,
        tooltipFormat: exactTcy
      }
    ],
    series,
    rollingSeries: [
      {
        id: 'daily_total',
        label: 'TOTAL DAILY TCY',
        axis: 'daily',
        color: '#e8e8e8',
        data: rows.map(row => row.dailyAddedTcy)
      }
    ],
    tooltip: row => protocolOwnedTcyTooltip(row, hidden),
    groupedTooltip: (bucket, ctx) => protocolOwnedTcyGroupedTooltip(bucket, ctx)
  });
}
