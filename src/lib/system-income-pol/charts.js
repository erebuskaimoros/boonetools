import { buildTimeSeriesOption, timeSeriesTooltip, escapeTooltipText } from '../charts/time-series.js';
import { calendarGroups, DAY_MS } from '../charts/analytics.js';
import { getAssetLogo } from '../constants/assets.js';
import { TERMINAL_CHART_PALETTE as palette } from '../charts/terminal.js';

export const POL_DEPOSIT_SERIES = Object.freeze([
  { id: 'daily', label: 'DAILY POL DEPOSITED', mark: 'bar', color: palette.accent },
  { id: 'cumulative', label: 'CUMULATIVE POL DEPOSITED', mark: 'line', color: palette.info, rolling: false }
]);

export const POL_UNDEPLOYED_SERIES = Object.freeze({
  id: 'undeployed',
  label: 'UNDEPLOYED · MODULE',
  mark: 'bar',
  color: 'rgba(130, 238, 180, 0.68)',
  fill: 'rgba(24, 224, 120, 0.13)',
  barBorderWidth: 1.5,
  barBorderType: 'dashed',
  dashed: true,
  rolling: false
});

export function polChartValue(value, unit, compact = false) {
  if (!Number.isFinite(value)) return 'Unavailable';
  const formatted = new Intl.NumberFormat('en-US', {
    notation: compact ? 'compact' : 'standard',
    minimumFractionDigits: compact ? 0 : 2, maximumFractionDigits: 2
  }).format(value);
  return unit === 'usd' ? `$${formatted}` : `${formatted}${compact ? '' : ' RUNE'}`;
}

function priceDetail(row) {
  return `${row.priceProvisional ? 'LATEST' : 'DAY-END'} PRICE: ${row.runePriceUsd > 0
    ? `$${row.runePriceUsd.toLocaleString('en-US', { maximumFractionDigits: 6 })} / RUNE`
    : 'UNAVAILABLE'}${row.priceProvisional ? ' · PROVISIONAL' : ''}`;
}

// Fixed per-asset colors remain stable across range, unit and live pool changes.
// Match the local token logos; XRP uses its light symbol for dark-chart contrast.
// Token-brand colors apply to recipient series only, not status/error semantics.
const POOL_BRAND_COLORS = Object.freeze({
  'TRON.TRX': '#ff060a',
  'XRP.XRP': palette.text,
  'ZEC.ZEC': '#f4b728'
});
const POOL_COLORS = [palette.accent, palette.info, '#bcbcbc', '#66bbaa', '#88aacc', '#aabb77'];
export function polPoolSeries(asset) {
  const [chain, token = chain] = asset.split('.');
  const ticker = token.split('-')[0];
  let hash = 0;
  for (const character of asset) hash = (hash * 31 + character.charCodeAt(0)) >>> 0;
  const color = ticker === 'USDT' ? '#50af95' : POOL_BRAND_COLORS[asset] ?? POOL_COLORS[hash % POOL_COLORS.length];
  return { id: `pool:${asset}`, asset, label: `${ticker} · ${chain}`, color, mark: 'bar' };
}

// Same feature-owned reductions for calendar hover and keyboard inspection.
export function polDepositBuckets(rows, grain = 'day') {
  if (grain === 'day') return rows;
  return calendarGroups(rows, grain).map(group => {
    const sample = group.indices.map(index => rows[index]);
    const first = sample[0], last = sample.at(-1);
    const consecutive = sample.length === (Date.parse(last.day) - Date.parse(first.day)) / DAY_MS + 1;
    const sum = values => consecutive && values.every(Number.isFinite) ? values.reduce((a, b) => a + b, 0) : null;
    const assets = [...new Set(sample.flatMap(row => (row.poolDeposits || []).map(pool => pool.asset)))];
    return {
      ...last, day: group.startDay, fromDay: first.day, throughDay: last.day,
      partial: sample.length < group.days || sample.some(row => row.partial || row.priceProvisional),
      depositedPlotRune: sum(sample.map(row => row.depositedPlotRune)),
      depositedPlotValue: sum(sample.map(row => row.depositedPlotValue)),
      unattributedRune: sum(sample.map(row => row.unattributedRune ?? row.depositedPlotRune)),
      unattributedValue: sum(sample.map(row => row.unattributedValue ?? row.depositedPlotValue)),
      undeployedPlotRune: sum(sample.map(row => row.undeployedPlotRune ?? 0)),
      undeployedPlotValue: sum(sample.map(row => row.undeployedPlotValue ?? 0)),
      poolDeposits: assets.map(asset => ({ asset,
        rune: sum(sample.map(row => row.poolDeposits?.find(pool => pool.asset === asset)?.rune ?? 0)),
        value: sum(sample.map(row => {
          const pool = row.poolDeposits?.find(pool => pool.asset === asset);
          return pool ? pool.value : 0;
        }))
      }))
    };
  });
}

export function polDepositTooltip(row, unit = 'rune', hidden = []) {
  const pools = (row.poolDeposits || []).filter(pool => pool.rune !== 0).map(pool => ({ ...pool, ...polPoolSeries(pool.asset) }));
  if ((row.unattributedRune ?? row.depositedPlotRune) !== 0) pools.push({
    id: 'daily', label: 'UNATTRIBUTED', color: palette.muted,
    rune: row.unattributedRune ?? row.depositedPlotRune, value: row.unattributedValue ?? row.depositedPlotValue
  });
  const total = unit === 'usd' ? row.depositedPlotValue : row.depositedPlotRune;
  const header = timeSeriesTooltip([
    `${row.fromDay ? `${row.fromDay} → ${row.throughDay}` : row.day} · UTC${row.partial ? ' · PARTIAL' : ''}`,
    `TOTAL DEPOSITED · ALL POOLS: ${polChartValue(row.depositedPlotValue, unit)}`
  ]);
  const lines = pools.filter(pool => !hidden.includes(pool.id)).map(pool => {
    const percentage = total > 0 && Number.isFinite(pool.value) ? ` · ${(100 * pool.value / total).toFixed(1)}%` : '';
    const logo = pool.asset && getAssetLogo(pool.asset);
    const icon = logo?.startsWith('/assets/') ? `<img alt="" src="${escapeTooltipText(logo)}" width="14" height="14" style="vertical-align:middle;margin-right:5px">` : '';
    return icon + timeSeriesTooltip([{ ...pool, text: `${pool.label}: ${polChartValue(pool.value, unit)}${percentage}` }]);
  });
  const hasUndeployed = (row.undeployedPlotRune ?? 0) > 0;
  const showUndeployed = hasUndeployed && !hidden.includes(POL_UNDEPLOYED_SERIES.id);
  const hiddenPools = hidden.filter(id => id !== POL_UNDEPLOYED_SERIES.id);
  return [header, ...lines,
    ...(showUndeployed ? [timeSeriesTooltip([{
      ...POL_UNDEPLOYED_SERIES,
      text: `${POL_UNDEPLOYED_SERIES.label}: ${polChartValue(row.undeployedPlotValue, unit)}`
    }])] : []),
    timeSeriesTooltip([
      ...(!hidden.includes('cumulative') ? [{ ...POL_DEPOSIT_SERIES[1], text: `CUMULATIVE · ALL POOLS: ${polChartValue(row.cumulativeDepositedValue, unit)}` }] : []),
      ...(hasUndeployed ? ['Undeployed RUNE waiting in the POL module; excluded from cumulative POL deposited.'] : []),
      ...(row.unattributedRune > 0 ? ['Unattributed: pool breakdown unavailable for part of this total.'] : []),
      ...(hiddenPools.length ? ['Totals include hidden pools. Percentages are of all deposits.'] : []),
      ...(unit === 'usd' ? [row.fromDay ? 'USD sums each day at its own closing price; open-day prices are provisional.' : priceDetail(row)] : [])
    ])].filter(Boolean).join('<br>');
}

// Canvas labels don't inherit the dashboard's responsive type. A phone can
// report a large layout viewport even when its physical screen is narrow.
function buildPolOption(rows, mobile, config) {
  const option = buildTimeSeriesOption(rows, config);
  if (!mobile) return option;

  const size = Math.min(23, Math.max(11, Math.round(config.width / 30)));
  const scale = size / 11;
  // Leave space between dates and skip the extra tick at the padded maximum.
  Object.assign(option.xAxis.axisLabel, { fontSize: size, interval: 'auto' });
  for (const axis of option.yAxis) {
    Object.assign(axis.axisLabel, { fontSize: size, showMaxLabel: false });
  }
  for (const side of ['left', 'right', 'top', 'bottom']) {
    option.grid[side] = Math.round(option.grid[side] * scale);
  }
  option.toolbox.right = option.grid.right;
  option.toolbox.itemSize = Math.round(option.toolbox.itemSize * scale);
  option.tooltip.textStyle.fontSize = size + 1;
  option.tooltip.textStyle.lineHeight = Math.round(size * 1.5);
  return option;
}

export function buildSystemIncomePolDepositOption(rows, { unit = 'rune', window = null, width = 1000, mobile = false, hidden = [], analysis = null } = {}) {
  const assets = [...new Set(rows.flatMap(row => (row.poolDeposits || []).map(pool => pool.asset)))].sort();
  const pools = assets.map(polPoolSeries);
  for (const pool of pools) {
    if (pools.some(other => other.id !== pool.id && other.label === pool.label)) pool.label += ` · ${pool.asset.split('-').slice(1).join('-')}`;
  }
  const needsUnattributed = !pools.length || rows.some(row => (row.unattributedRune ?? row.depositedPlotRune) > 0);
  const needsUndeployed = rows.some(row => (row.undeployedPlotRune ?? 0) > 0);
  return buildPolOption(rows, mobile, {
    width, compact: mobile, window, hidden, analysis,
    rollingSeries: [{ id: 'total', label: 'TOTAL', color: palette.accent, axis: 'daily',
      data: rows.map(row => row.depositedPlotValue) }],
    tooltip: (row) => polDepositTooltip(row, unit, hidden),
    groupedTooltip: (_row, context) => polDepositTooltip(polDepositBuckets(context.rows, context.grain)[0], unit, context.hidden),
    axes: POL_DEPOSIT_SERIES.map((item, index) => ({
      ...item, label: `${index ? 'CUMULATIVE' : 'DAILY'} · ${unit.toUpperCase()}`,
      position: index ? 'right' : 'left', format: (value) => polChartValue(value, unit, true),
      tooltipFormat: (value) => polChartValue(value, unit)
    })),
    series: [
      // Zero-height stack segments must not paint a different pool's outline.
      ...pools.map(pool => ({ ...pool, aggregate: 'sum', axis: 'daily', stack: 'deposits', barMaxWidth: 28, barBorderWidth: 0,
        data: rows.map(row => {
          const deposit = row.poolDeposits?.find(item => item.asset === pool.asset);
          return deposit ? deposit.value : 0;
        })
      })),
      ...(needsUnattributed ? [{ ...POL_DEPOSIT_SERIES[0], label: 'UNATTRIBUTED', color: palette.muted,
        aggregate: 'sum', axis: 'daily', stack: 'deposits', barMaxWidth: 28, barBorderWidth: 0,
        data: rows.map(row => row.unattributedValue === undefined ? row.depositedPlotValue : row.unattributedValue)
      }] : []),
      ...(needsUndeployed ? [{ ...POL_UNDEPLOYED_SERIES,
        aggregate: 'sum', axis: 'daily', stack: 'deposits', barMaxWidth: 28,
        data: rows.map(row => row.undeployedPlotValue ?? 0)
      }] : []),
      { ...POL_DEPOSIT_SERIES[1], aggregate: 'last', axis: 'cumulative', symbolSize: 6,
        data: rows.map(row => row.cumulativeDepositedValue) }
    ]
  });
}

export function polFeeDetails(row, unit = 'usd') {
  return [
    ...(row.missingReason ? [row.missingReason] : []),
    ...(row.feeCoverage?.totalHours > 0 ? [`COVERAGE · ${row.feeCoverage.coveredHours}/${row.feeCoverage.totalHours} POOL-HOURS`] : []),
    ...(unit === 'usd' ? [priceDetail(row)] : []),
    ...(row.provisional ? ['PARTIAL / PROVISIONAL'] : []),
    ...(row.feeCoverage?.seededHours > 0 ? ['INCLUDES SEEDED OWNERSHIP'] : [])
  ];
}

export function polFeeTooltip(row, unit = 'usd', hidden = []) {
  return timeSeriesTooltip([
    `${row.day} · UTC`,
    ...(!hidden.includes('fees') ? [{ id: 'fees', color: palette.amber, text: `EST. FEES: ${polChartValue(row.value, unit)}` }] : []),
    ...polFeeDetails(row, unit)
  ]);
}

export function buildSystemIncomePolFeeOption(rows, { unit = 'usd', width = 1000, mobile = false, selectedDay = '', hidden = [], analysis = null } = {}) {
  const pinDetails = mobile && (analysis?.grain ?? 'day') === 'day';
  return buildPolOption(rows, mobile, {
    width, hidden, analysis, zoom: false, compact: true, tooltipEnabled: !selectedDay && !pinDetails,
    tooltip: (row) => polFeeTooltip(row, unit, hidden),
    axes: [{ id: 'fees', label: 'DAILY EST. FEES', position: 'left', color: palette.amber,
      format: (value) => polChartValue(value, unit, true), tooltipFormat: (value) => polChartValue(value, unit) }],
    series: [{
      id: 'fees', label: 'DAILY EST. FEES', aggregate: 'sum', mark: 'bar', axis: 'fees', color: palette.amber, barMaxWidth: 32,
      data: rows.map((row) => row.value === null ? null : ({
        value: row.value,
        itemStyle: { color: row.provisional ? 'rgba(212,160,23,0.45)' : palette.amber, borderType: row.provisional ? 'dashed' : 'solid' }
      })),
      markers: rows.filter((row) => row.value === null || row.value === 0).map((row) => ({
        day: row.day, value: 0, text: row.value === null ? '×' : '—', color: row.value === null ? palette.muted : palette.amber
      }))
    }]
  });
}
