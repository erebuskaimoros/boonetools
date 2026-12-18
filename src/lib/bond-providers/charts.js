/**
 * ECharts option builders for the Bond Providers dashboard.
 * Follows DESIGN.md: flat dark surfaces, sharp corners, >=11px mono axes,
 * >=12px escaped tooltips, zero animations, terminal green/amber/blue palette.
 */

import { TERMINAL_CHART_PALETTE as palette } from '../charts/terminal.js';
import {
  TIME_SERIES_FONT,
  TIME_SERIES_ZOOM_ID,
  timeSeriesTooltip,
  utcDayLabel
} from '../charts/time-series.js';
import { utcDayIndices } from '../charts/viewport.js';

const CURVE_COLOR = '#18e078';
const BOND_RUNE_COLOR = '#78b0ff';
const BOND_USD_COLOR = '#f2be36';
const DAY_MS = 86_400_000;

export const BOND_HISTORY_MODES = Object.freeze([
  {
    id: 'total',
    label: 'TOTAL',
    title: 'TOTAL BOND OVER TIME',
    tooltip: 'Total bonded RUNE in the protocol bond module (Active + Standby + pending churn rewards; 2021–present)'
  },
  {
    id: 'active',
    label: 'ACTIVE',
    title: 'ACTIVE BOND OVER TIME',
    tooltip: 'Active validator nodes bond only (tracked since Apr 15, 2026)'
  }
]);

export const BOND_HISTORY_RANGES = Object.freeze([
  { id: '30d', label: '30D', days: 30 },
  { id: '90d', label: '90D', days: 90 },
  { id: '180d', label: '180D', days: 180 },
  { id: '1y', label: '1Y', days: 365 },
  { id: 'all', label: 'ALL', days: null }
]);

const COMPACT_NUMBER = new Intl.NumberFormat('en-US', {
  notation: 'compact',
  maximumFractionDigits: 1
});

const COMPACT_USD = new Intl.NumberFormat('en-US', {
  style: 'currency',
  currency: 'USD',
  notation: 'compact',
  maximumFractionDigits: 1
});

function positive(value) {
  const num = Number(value);
  return Number.isFinite(num) && num > 0 ? num : null;
}

function formatRuneAxis(value) {
  if (value == null || !Number.isFinite(value)) return '—';
  return `${COMPACT_NUMBER.format(value)} ᚱ`;
}

function formatUsdAxis(value) {
  if (value == null || !Number.isFinite(value)) return '—';
  return COMPACT_USD.format(value);
}

function formatExactRune(value) {
  if (value == null || !Number.isFinite(value)) return '—';
  return `${Math.round(value).toLocaleString('en-US')} ᚱ`;
}

function formatExactUsd(value) {
  if (value == null || !Number.isFinite(value)) return '—';
  return `$${Math.round(value).toLocaleString('en-US')}`;
}

function paddedBounds(values) {
  const finite = values.filter((v) => v != null && Number.isFinite(v));
  if (!finite.length) return { min: undefined, max: undefined, interval: undefined };
  let lo = finite[0];
  let hi = finite[0];
  for (const v of finite) {
    if (v < lo) lo = v;
    if (v > hi) hi = v;
  }
  const span = hi - lo;
  const pad = span > 0 ? span * 0.06 : Math.max(hi * 0.05, 1);
  const loPadded = Math.max(0, lo - pad);
  const hiPadded = hi + pad;
  const targetSpan = Math.max(hiPadded - loPadded, 1e-6);
  const mag = 10 ** Math.floor(Math.log10(targetSpan / 4));
  const candidates = [1, 2, 2.5, 5, 10, 20, 25, 50];
  for (const mult of candidates) {
    const step = mult * mag;
    const min = Math.max(0, Math.floor(loPadded / step) * step);
    const max = Math.ceil(hiPadded / step) * step;
    const count = Math.round((max - min) / step);
    if (count >= 2 && count <= 4) {
      return { min, max, interval: step };
    }
  }
  return { min: loPadded, max: hiPadded, interval: undefined };
}

/**
 * Normalizes `/financials` daily points into `{ day, bondRune, bondUsd, runePriceUsd, partial }`
 * rows for either `total` (bond-module RUNE since 2021) or `active` (Active validators only,
 * tracked since Apr 15, 2026), trimming leading null days while preserving interior gaps as
 * `null`. Optionally refreshes today's live point from live on-chain bond + RUNE price.
 */
export function normalizeBondHistoryPoints(rawPoints = [], {
  mode = 'total',
  liveBondRune = null,
  liveActiveBondRune = null,
  liveRunePriceUsd = null,
  liveDay = ''
} = {}) {
  const useActive = mode === 'active';
  const sorted = (Array.isArray(rawPoints) ? rawPoints : [])
    .filter((row) => typeof row?.day === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(row.day))
    .map((row) => {
      const bondRune = positive(useActive ? row.activeBondRune : row.totalBondRune);
      const runePriceUsd = positive(row.runePriceUsd);
      const bondUsd = bondRune != null && runePriceUsd != null ? bondRune * runePriceUsd : null;
      return {
        day: row.day,
        bondRune,
        bondUsd,
        runePriceUsd,
        partial: Boolean(row.partial)
      };
    })
    .sort((a, b) => a.day.localeCompare(b.day));

  const liveBond = positive(liveBondRune ?? (useActive ? liveActiveBondRune : null));
  const livePrice = positive(liveRunePriceUsd);
  const resolvedLiveDay = /^\d{4}-\d{2}-\d{2}$/.test(String(liveDay || ''))
    ? String(liveDay)
    : (sorted.at(-1)?.partial ? sorted.at(-1).day : new Date().toISOString().slice(0, 10));

  const hasHistoricalObservation = sorted.some((row) => row.bondRune != null);
  if (liveBond != null && (hasHistoricalObservation || !sorted.length)) {
    const last = sorted.at(-1);
    const liveUsd = livePrice != null ? liveBond * livePrice : (last?.runePriceUsd != null ? liveBond * last.runePriceUsd : null);
    const price = livePrice ?? last?.runePriceUsd ?? null;
    if (last && last.day === resolvedLiveDay) {
      sorted[sorted.length - 1] = {
        ...last,
        bondRune: liveBond,
        bondUsd: liveUsd,
        runePriceUsd: price,
        partial: true
      };
    } else if (!last || resolvedLiveDay > last.day) {
      sorted.push({
        day: resolvedLiveDay,
        bondRune: liveBond,
        bondUsd: liveUsd,
        runePriceUsd: price,
        partial: true
      });
    }
  }

  const firstIdx = sorted.findIndex((row) => row.bondRune != null);
  return firstIdx >= 0 ? sorted.slice(firstIdx) : [];
}

/**
 * Computes period summary stats (start/end day, observed count, RUNE & USD deltas)
 * over the full slice or an active `{ startDay, endDay }` zoom window.
 */
export function summarizeBondHistoryWindow(points = [], window = null) {
  const list = Array.isArray(points) ? points : [];
  if (!list.length) {
    return {
      observedDays: 0,
      startDay: '',
      endDay: '',
      firstRune: null,
      lastRune: null,
      deltaRunePct: null,
      firstUsd: null,
      lastUsd: null,
      deltaUsdPct: null
    };
  }
  const { start, end } = utcDayIndices(list, window);
  const visible = list.slice(start, end + 1);
  const withRune = visible.filter((row) => row.bondRune != null);
  const withUsd = visible.filter((row) => row.bondUsd != null);
  const firstRune = withRune[0]?.bondRune ?? null;
  const lastRune = withRune.at(-1)?.bondRune ?? null;
  const firstUsd = withUsd[0]?.bondUsd ?? null;
  const lastUsd = withUsd.at(-1)?.bondUsd ?? null;

  return {
    observedDays: withRune.length,
    startDay: visible[0]?.day || '',
    endDay: visible.at(-1)?.day || '',
    firstRune,
    lastRune,
    deltaRunePct: firstRune > 0 && lastRune != null ? ((lastRune - firstRune) / firstRune) * 100 : null,
    firstUsd,
    lastUsd,
    deltaUsdPct: firstUsd > 0 && lastUsd != null ? ((lastUsd - firstUsd) / firstUsd) * 100 : null
  };
}

/**
 * Slices normalized bond history to the selected range (`30d`, `90d`, `180d`, `1y`, `all`)
 * and returns period summary stats for the compact chart header.
 */
export function sliceBondHistoryRange(points = [], rangeId = '1y') {
  const list = Array.isArray(points) ? points : [];
  if (!list.length) {
    return {
      points: [],
      ...summarizeBondHistoryWindow([], null)
    };
  }

  const range = BOND_HISTORY_RANGES.find((r) => r.id === rangeId) || BOND_HISTORY_RANGES[3];
  let sliced = list;
  if (range.days != null) {
    const endMs = Date.parse(`${list.at(-1).day}T00:00:00Z`);
    if (Number.isFinite(endMs)) {
      const cutoffDay = new Date(endMs - (range.days - 1) * DAY_MS).toISOString().slice(0, 10);
      sliced = list.filter((row) => row.day >= cutoffDay);
    }
  }
  const firstValidIdx = sliced.findIndex((row) => row.bondRune != null);
  sliced = firstValidIdx >= 0 ? sliced.slice(firstValidIdx) : [];

  return {
    points: sliced,
    ...summarizeBondHistoryWindow(sliced, null)
  };
}

/**
 * Computes trailing N completed UTC days mean daily bonding APR (%) and total
 * bonding rewards from raw `/financials` daily points (excluding partial today).
 * @param {Array<Record<string, any>>} rawPoints
 * @param {number} [days=30]
 */
export function summarizeTrailingBondingApr(rawPoints = [], days = 30) {
  const windowDays = Math.max(1, Math.trunc(Number(days)) || 30);
  const completed = (Array.isArray(rawPoints) ? rawPoints : [])
    .filter((pt) => {
      if (!pt || pt.partial) return false;
      const day = String(pt.day || '').slice(0, 10);
      const apr = pt.bondingApr === null || pt.bondingApr === undefined ? NaN : Number(pt.bondingApr);
      return /^\d{4}-\d{2}-\d{2}$/.test(day) && Number.isFinite(apr) && apr >= 0;
    })
    .map((pt) => ({
      day: String(pt.day).slice(0, 10),
      apr: Number(pt.bondingApr),
      earningsRune: Number.isFinite(Number(pt.bondingEarningsRune)) ? Number(pt.bondingEarningsRune) : 0,
      runePriceUsd: positive(pt.runePriceUsd)
    }))
    .sort((a, b) => a.day.localeCompare(b.day));

  const slice = completed.slice(-windowDays);
  if (!slice.length) {
    return {
      meanAprPct: null,
      minAprPct: null,
      maxAprPct: null,
      days: 0,
      startDay: '',
      endDay: '',
      earningsRune: null,
      earningsUsd: null
    };
  }

  let aprSum = 0;
  let minApr = slice[0].apr;
  let maxApr = slice[0].apr;
  let earningsRune = 0;
  let earningsUsd = 0;
  let hasUsd = true;

  for (const row of slice) {
    aprSum += row.apr;
    if (row.apr < minApr) minApr = row.apr;
    if (row.apr > maxApr) maxApr = row.apr;
    earningsRune += row.earningsRune;
    if (row.runePriceUsd != null) {
      earningsUsd += row.earningsRune * row.runePriceUsd;
    } else {
      hasUsd = false;
    }
  }

  return {
    meanAprPct: aprSum / slice.length,
    minAprPct: minApr,
    maxAprPct: maxApr,
    days: slice.length,
    startDay: slice[0].day,
    endDay: slice.at(-1).day,
    earningsRune: earningsRune > 0 ? earningsRune : null,
    earningsUsd: hasUsd && earningsUsd > 0 ? earningsUsd : null
  };
}

/**
 * Compact dual-axis ECharts option plotting daily Total or Active Bond in RUNE
 * (left axis, terminal blue) and USD (right axis, terminal amber) over time.
 * Supports drag-to-zoom, pinch-to-zoom, and dynamic Y-axis rescaling for any
 * active `{ startDay, endDay }` zoom window.
 */
export function buildBondHistoryOption(points = [], {
  mode = 'total',
  showRune = true,
  showUsd = true,
  window = null,
  zoom = true,
  zoomId = TIME_SERIES_ZOOM_ID
} = {}) {
  const list = Array.isArray(points) ? points : [];
  const labelPrefix = mode === 'active' ? 'ACTIVE BOND' : 'TOTAL BOND';
  const seriesLabelPrefix = mode === 'active' ? 'Active Bond' : 'Total Bond';
  const days = list.map((pt) => pt.day);
  const runeValues = list.map((pt) => pt.bondRune);
  const usdValues = list.map((pt) => pt.bondUsd);
  const { start, end } = utcDayIndices(list, zoom ? window : null);
  const visibleSlice = list.slice(start, end + 1);
  const runeBounds = paddedBounds(visibleSlice.map((pt) => pt.bondRune));
  const usdBounds = paddedBounds(visibleSlice.map((pt) => pt.bondUsd));
  const rightPadding = showUsd ? 62 : 16;

  return {
    animation: false,
    backgroundColor: 'transparent',
    textStyle: { fontFamily: TIME_SERIES_FONT },
    grid: {
      left: showRune ? 66 : 16,
      right: rightPadding,
      top: zoom ? 26 : 14,
      bottom: 24
    },
    tooltip: {
      trigger: 'axis',
      confine: true,
      backgroundColor: palette.surface,
      borderColor: palette.borderStrong,
      borderWidth: 1,
      padding: 10,
      textStyle: { color: palette.text, fontFamily: TIME_SERIES_FONT, fontSize: 12, lineHeight: 18 },
      extraCssText: 'border-radius:0;box-shadow:none;',
      axisPointer: { type: 'line', lineStyle: { color: palette.muted, type: 'dashed', width: 1 } },
      formatter: (items) => {
        const first = Array.isArray(items) ? items[0] : items;
        const pt = list.find((point) => point.day === first?.axisValue) ?? list[first?.dataIndex];
        if (!pt) return '';
        /** @type {Array<string | { id: string, color: string, text: string }>} */
        const lines = [
          `${utcDayLabel(pt.day)} · UTC${pt.partial ? ' · LIVE' : ''}`
        ];
        if (showRune) {
          lines.push({
            id: 'bondRune',
            color: BOND_RUNE_COLOR,
            text: `${labelPrefix} (RUNE): ${formatExactRune(pt.bondRune)}`
          });
        }
        if (showUsd) {
          lines.push({
            id: 'bondUsd',
            color: BOND_USD_COLOR,
            text: `${labelPrefix} (USD): ${formatExactUsd(pt.bondUsd)}`
          });
        }
        if (pt.runePriceUsd != null) {
          lines.push(`RUNE PRICE: $${pt.runePriceUsd.toFixed(4)}`);
        }
        return timeSeriesTooltip(lines);
      }
    },
    toolbox: {
      show: zoom,
      right: rightPadding,
      top: 0,
      itemSize: 12,
      itemGap: 10,
      iconStyle: { borderColor: palette.muted },
      emphasis: {
        iconStyle: { borderColor: BOND_RUNE_COLOR },
        textStyle: { fontFamily: TIME_SERIES_FONT, fontSize: 11 }
      },
      feature: zoom ? {
        dataZoom: {
          xAxisIndex: 0,
          yAxisIndex: 'none',
          title: { zoom: 'Drag to zoom', back: 'Undo zoom' },
          brushStyle: {
            color: 'rgba(120, 176, 255, 0.14)',
            borderColor: BOND_RUNE_COLOR,
            borderWidth: 1
          }
        }
      } : {}
    },
    dataZoom: zoom ? [{
      id: zoomId,
      type: 'inside',
      xAxisIndex: 0,
      startValue: start,
      endValue: end,
      rangeMode: ['value', 'value'],
      minValueSpan: Math.min(1, Math.max(0, list.length - 1)),
      filterMode: 'filter',
      zoomOnMouseWheel: false,
      moveOnMouseWheel: false,
      moveOnMouseMove: false,
      preventDefaultMouseMove: false,
      throttle: 0
    }] : [],
    xAxis: {
      type: 'category',
      data: days,
      boundaryGap: false,
      axisLine: { lineStyle: { color: palette.borderStrong } },
      axisTick: { show: false },
      splitLine: { show: false },
      axisLabel: {
        color: palette.muted,
        fontFamily: TIME_SERIES_FONT,
        fontSize: 11,
        hideOverlap: true,
        formatter: (value) => utcDayLabel(value)
      }
    },
    yAxis: [
      {
        type: 'value',
        show: showRune,
        position: 'left',
        min: runeBounds.min,
        max: runeBounds.max,
        interval: runeBounds.interval,
        axisLine: { show: false },
        axisTick: { show: false },
        splitLine: { show: showRune, lineStyle: { color: palette.border, type: 'solid', width: 1 } },
        axisLabel: {
          color: BOND_RUNE_COLOR,
          fontFamily: TIME_SERIES_FONT,
          fontSize: 11,
          formatter: formatRuneAxis
        }
      },
      {
        type: 'value',
        show: showUsd,
        position: 'right',
        min: usdBounds.min,
        max: usdBounds.max,
        interval: usdBounds.interval,
        axisLine: { show: false },
        axisTick: { show: false },
        splitLine: { show: !showRune && showUsd, lineStyle: { color: palette.border, type: 'solid', width: 1 } },
        axisLabel: {
          color: BOND_USD_COLOR,
          fontFamily: TIME_SERIES_FONT,
          fontSize: 11,
          formatter: formatUsdAxis
        }
      }
    ],
    series: [
      ...(showRune ? [{
        id: 'bondRune',
        name: `${seriesLabelPrefix} (RUNE)`,
        type: 'line',
        yAxisIndex: 0,
        data: runeValues,
        showSymbol: false,
        symbol: 'circle',
        symbolSize: 5,
        smooth: false,
        connectNulls: false,
        itemStyle: { color: BOND_RUNE_COLOR },
        lineStyle: { color: BOND_RUNE_COLOR, width: 2 },
        areaStyle: { color: 'rgba(120, 176, 255, 0.09)' }
      }] : []),
      ...(showUsd ? [{
        id: 'bondUsd',
        name: `${seriesLabelPrefix} (USD)`,
        type: 'line',
        yAxisIndex: 1,
        data: usdValues,
        showSymbol: false,
        symbol: 'circle',
        symbolSize: 5,
        smooth: false,
        connectNulls: false,
        itemStyle: { color: BOND_USD_COLOR },
        lineStyle: { color: BOND_USD_COLOR, width: 1.75 },
        areaStyle: { color: showRune ? 'rgba(242, 190, 54, 0.03)' : 'rgba(242, 190, 54, 0.08)' }
      }] : [])
    ]
  };
}

/**
 * Cumulative share of bond held by the largest N addresses. `concentration`
 * comes from `buildConcentration`. One series, one axis; the rank axis is
 * logarithmic because a few dozen addresses hold most of the bond.
 */
export function buildConcentrationCurveOption(concentration = {}, { scopeLabel = 'Active' } = {}) {
  const points = concentration.points || [];
  const marks = (concentration.marks || []).filter((mark) => mark.rank);
  const lastRank = Math.max(1, points.length);

  return {
    animation: false,
    backgroundColor: 'transparent',
    textStyle: { fontFamily: TIME_SERIES_FONT },
    grid: { left: 52, right: 24, top: 20, bottom: 46 },
    tooltip: {
      trigger: 'axis',
      confine: true,
      backgroundColor: palette.surface,
      borderColor: palette.borderStrong,
      borderWidth: 1,
      padding: 11,
      textStyle: { color: palette.text, fontFamily: TIME_SERIES_FONT, fontSize: 12, lineHeight: 18 },
      extraCssText: 'border-radius:0;box-shadow:none;',
      axisPointer: { type: 'line', lineStyle: { color: palette.muted, type: 'solid', width: 1 } },
      formatter: (items) => {
        const first = Array.isArray(items) ? items[0] : items;
        const pt = points[first?.dataIndex];
        if (!pt) return '';
        const who = pt.rank === 1 ? 'THE LARGEST ADDRESS' : `THE ${pt.rank.toLocaleString('en-US')} LARGEST ADDRESSES`;
        return timeSeriesTooltip([
          who,
          { id: 'cumulative', color: CURVE_COLOR, text: `HOLD ${pt.cumulativePct.toFixed(1)}% OF ${scopeLabel.toUpperCase()} BOND` }
        ]);
      }
    },
    xAxis: {
      type: 'log',
      min: 1,
      max: lastRank,
      name: 'Largest N addresses (log scale)',
      nameLocation: 'middle',
      nameGap: 28,
      nameTextStyle: { color: palette.muted, fontFamily: TIME_SERIES_FONT, fontSize: 11 },
      axisLine: { lineStyle: { color: palette.borderStrong } },
      axisTick: { show: false },
      splitLine: { show: false },
      axisLabel: {
        color: palette.muted,
        fontFamily: TIME_SERIES_FONT,
        fontSize: 11,
        formatter: (v) => Math.round(v).toLocaleString('en-US')
      }
    },
    yAxis: {
      type: 'value',
      min: 0,
      max: 100,
      interval: 25,
      axisLine: { show: false },
      axisTick: { show: false },
      splitLine: { lineStyle: { color: palette.border, type: 'solid', width: 1 } },
      axisLabel: {
        color: palette.muted,
        fontFamily: TIME_SERIES_FONT,
        fontSize: 11,
        formatter: (v) => `${v}%`
      }
    },
    series: [
      {
        id: 'cumulative',
        name: 'Cumulative share of bond',
        type: 'line',
        data: points.map((pt) => [pt.rank, Number(pt.cumulativePct.toFixed(2))]),
        showSymbol: false,
        smooth: false,
        itemStyle: { color: CURVE_COLOR },
        lineStyle: { color: CURVE_COLOR, width: 2, join: 'round', cap: 'round' },
        areaStyle: { color: 'rgba(24, 224, 120, 0.10)' },
        markPoint: {
          silent: true,
          animation: false,
          symbol: 'circle',
          symbolSize: 9,
          itemStyle: { color: CURVE_COLOR, borderColor: palette.surface, borderWidth: 2 },
          label: {
            show: true,
            position: 'left',
            distance: 8,
            color: palette.text,
            fontFamily: TIME_SERIES_FONT,
            fontSize: 11,
            formatter: (item) => item.name
          },
          data: marks.map((mark) => ({
            name: `${mark.rank} hold ${mark.label}`,
            coord: [mark.rank, Number(mark.cumulativePct.toFixed(2))]
          }))
        }
      }
    ]
  };
}
