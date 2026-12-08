/**
 * ECharts option builders for the Bond Providers dashboard.
 * Follows DESIGN.md: flat dark surfaces, sharp corners, >=11px mono axes,
 * >=12px escaped tooltips, zero animations, terminal green/amber/blue palette.
 */

import { TERMINAL_CHART_PALETTE as palette } from '../charts/terminal.js';
import { TIME_SERIES_FONT, timeSeriesTooltip } from '../charts/time-series.js';

const CURVE_COLOR = '#18e078';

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
