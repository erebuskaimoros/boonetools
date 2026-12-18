import { buildTimeSeriesOption, timeSeriesTooltip, utcDayLabel } from '../charts/time-series.js';
import {
  SUPPLY_CEX_CHART_EXCHANGES,
  SUPPLY_SERIES,
  formatSupplyAmount,
  formatSupplyPct,
  formatSupplyPrice,
  supplyCexRowTotal,
  supplyCexStackValues,
  supplyMetricInUnit,
  supplyRowTotal,
  supplyStackValues
} from './model.js';

const areaFill = (color) => `${color}57`;

function compactAxisValue(value, unit) {
  if (value === null || value === undefined || !Number.isFinite(Number(value))) return '—';
  const amount = Number(value);
  const abs = Math.abs(amount);
  const prefix = unit === 'usd' ? '$' : '';
  const suffix = unit === 'usd' ? '' : ' ᚱ';
  if (abs >= 1_000_000_000) return `${prefix}${(amount / 1_000_000_000).toFixed(2)}B${suffix}`;
  if (abs >= 1_000_000) return `${prefix}${(amount / 1_000_000).toFixed(abs >= 100_000_000 ? 0 : 1)}M${suffix}`;
  if (abs >= 1_000) return `${prefix}${(amount / 1_000).toFixed(0)}K${suffix}`;
  return `${prefix}${Math.round(amount)}${suffix}`;
}

function computeRenderedStackedDomain(option, stackId) {
  const seriesList = Array.isArray(option?.series) ? option.series : [];
  const xData = Array.isArray(option?.xAxis?.data) ? option.xAxis.data : [];
  if (!seriesList.length || !xData.length) {
    return { min: undefined, max: undefined };
  }
  const zoom = Array.isArray(option?.dataZoom) ? option.dataZoom[0] : null;
  const start = Math.max(0, Math.min(xData.length - 1, Number.isFinite(zoom?.startValue) ? zoom.startValue : 0));
  const end = Math.max(start, Math.min(xData.length - 1, Number.isFinite(zoom?.endValue) ? zoom.endValue : xData.length - 1));

  const stackedSeries = seriesList.filter((item) => item.stack === stackId && Array.isArray(item.data) && item.data.length > 0);
  const overlaySeries = seriesList.filter((item) => item.stack !== stackId && Array.isArray(item.data) && item.data.length > 0);
  if (!stackedSeries.length && !overlaySeries.length) {
    return { min: undefined, max: undefined };
  }

  let minVal = Infinity;
  let maxVal = -Infinity;
  let anyZeroBottom = false;

  for (let i = start; i <= end; i += 1) {
    if (stackedSeries.length) {
      let total = 0;
      let firstVal = null;
      for (const s of stackedSeries) {
        const raw = s.data[i];
        const val = typeof raw === 'object' && raw !== null ? raw.value : raw;
        if (val === null || val === undefined) continue;
        const v = Number(val);
        if (!Number.isFinite(v)) continue;
        if (firstVal === null) firstVal = v;
        total += Math.max(0, v);
      }
      if (total > 0) {
        if (total > maxVal) maxVal = total;
        if (firstVal !== null && firstVal > 0) {
          if (firstVal < minVal) minVal = firstVal;
        } else {
          anyZeroBottom = true;
        }
      }
    }
    for (const s of overlaySeries) {
      const raw = s.data[i];
      const val = typeof raw === 'object' && raw !== null ? raw.value : raw;
      if (val === null || val === undefined) continue;
      const v = Number(val);
      if (Number.isFinite(v) && v >= 0) {
        if (v < minVal) minVal = v;
        if (v > maxVal) maxVal = v;
        if (v === 0) anyZeroBottom = true;
      }
    }
  }

  if (!Number.isFinite(maxVal) || maxVal <= 0) {
    return { min: undefined, max: undefined };
  }
  const floorBase = !anyZeroBottom && Number.isFinite(minVal) && minVal > 0 ? minVal : 0;
  const span = Math.max(maxVal - floorBase, maxVal * 0.04);
  const min = floorBase > 0 ? Math.max(0, floorBase - span * 0.14) : 0;
  const max = maxVal + span * 0.08;
  return { min, max };
}

export function supplyCompositionTooltip(row, { hidden = [], unit = 'rune' } = {}) {
  const visibleSeries = SUPPLY_SERIES.filter((item) => !hidden.includes(item.id));
  const totalValue = supplyRowTotal(row, unit);
  const totalRune = row?.totalSupplyRune;
  const visibleTotalValue = visibleSeries.reduce((sum, item) => {
    const val = supplyMetricInUnit(item.runeValue(row), row, unit);
    return sum + (val ?? 0);
  }, 0);
  const partialSelection = visibleSeries.length > 0 && visibleSeries.length < SUPPLY_SERIES.length;
  return timeSeriesTooltip([
    `${utcDayLabel(row.day)} · COMPLETED UTC DAY`,
    ...visibleSeries.map((item) => {
      const rune = item.runeValue(row);
      const val = supplyMetricInUnit(rune, row, unit);
      const share = formatSupplyPct(rune, totalRune, 1);
      return {
        id: item.id,
        color: item.color,
        fill: areaFill(item.color),
        text: `${item.label}: ${formatSupplyAmount(val, unit, true)} (${share})`
      };
    }),
    ...(partialSelection
      ? [`VISIBLE SUM: ${formatSupplyAmount(visibleTotalValue, unit, true)}`]
      : []),
    `TOTAL SUPPLY: ${formatSupplyAmount(totalValue, unit, true)}`,
    ...(row?.runePriceUsd !== null && row?.runePriceUsd !== undefined
      ? [`DAY-END RUNE PRICE: ${formatSupplyPrice(row.runePriceUsd)}`]
      : []),
    ...(row?.complete === false ? ['Partial same-height observation · gaps are not zero'] : [])
  ]);
}

export function buildSupplyCompositionOption(
  rows,
  { width = 1000, window = null, hidden = [], analysis = null, unit = 'rune' } = {}
) {
  const values = supplyStackValues(rows, unit);
  const effectiveHidden = analysis ? (analysis.hidden || []) : hidden;
  const option = buildTimeSeriesOption(rows, {
    width,
    window,
    hidden,
    analysis,
    axes: [
      {
        id: 'value',
        label: unit === 'usd' ? 'SUPPLY VALUE · USD' : 'TOTAL SUPPLY · RUNE',
        position: 'left',
        color: '#aaa',
        baseline: 'auto',
        format: (value) => compactAxisValue(value, unit)
      }
    ],
    series: SUPPLY_SERIES.map((item, index) => ({
      id: item.id,
      label: item.label,
      aggregate: 'last',
      axis: 'value',
      mark: 'line',
      stack: 'supply',
      color: item.color,
      areaFill: areaFill(item.color),
      lineWidth: 1.4,
      data: values[index]
    })),
    tooltip: (row) => supplyCompositionTooltip(row, { hidden: effectiveHidden, unit })
  });

  const domain = computeRenderedStackedDomain(option, 'supply');
  if (Array.isArray(option.yAxis) && option.yAxis[0]) {
    if (Number.isFinite(domain.min)) option.yAxis[0].min = domain.min;
    if (Number.isFinite(domain.max)) option.yAxis[0].max = domain.max;
  }
  return option;
}

export function supplyCexTooltip(row, { hidden = [], unit = 'rune' } = {}) {
  const totalValue = supplyCexRowTotal(row, unit);
  const circulating = row?.circulatingRune;
  return timeSeriesTooltip([
    `${utcDayLabel(row.day)} · TRACKED CEX HOLDINGS`,
    ...SUPPLY_CEX_CHART_EXCHANGES
      .filter((ex) => !hidden.includes(ex.id))
      .map((ex) => {
        const rune = row?.cexByExchange?.[ex.id] ?? 0;
        const val = supplyMetricInUnit(rune, row, unit);
        const share = formatSupplyPct(rune, row?.cexRune, 1);
        return {
          id: ex.id,
          color: ex.color,
          fill: areaFill(ex.color),
          text: `${ex.label}: ${formatSupplyAmount(val, unit, true)} (${share})`
        };
      }),
    `TRACKED CEX TOTAL: ${formatSupplyAmount(totalValue, unit, true)} (${formatSupplyPct(row?.cexRune, circulating, 2)} of circ.)`,
    ...(row?.runePriceUsd !== null && row?.runePriceUsd !== undefined
      ? [`DAY-END RUNE PRICE: ${formatSupplyPrice(row.runePriceUsd)}`]
      : [])
  ]);
}

export function buildSupplyCexOption(
  rows,
  { width = 1000, window = null, hidden = [], analysis = null, unit = 'rune' } = {}
) {
  const values = supplyCexStackValues(rows, unit);
  const effectiveHidden = analysis ? (analysis.hidden || []) : hidden;
  const option = buildTimeSeriesOption(rows, {
    width,
    window,
    hidden,
    analysis,
    axes: [
      {
        id: 'value',
        label: unit === 'usd' ? 'TRACKED CEX · USD' : 'TRACKED CEX · RUNE',
        position: 'left',
        color: '#aaa',
        baseline: 'auto',
        format: (value) => compactAxisValue(value, unit)
      }
    ],
    series: SUPPLY_CEX_CHART_EXCHANGES.map((ex, index) => ({
      id: ex.id,
      label: ex.label,
      aggregate: 'last',
      axis: 'value',
      mark: 'line',
      stack: 'cex',
      color: ex.color,
      areaFill: areaFill(ex.color),
      lineWidth: 1.4,
      data: values[index]
    })),
    tooltip: (row) => supplyCexTooltip(row, { hidden: effectiveHidden, unit })
  });

  const domain = computeRenderedStackedDomain(option, 'cex');
  if (Array.isArray(option.yAxis) && option.yAxis[0]) {
    if (Number.isFinite(domain.min)) option.yAxis[0].min = domain.min;
    if (Number.isFinite(domain.max)) option.yAxis[0].max = domain.max;
  }
  return option;
}
