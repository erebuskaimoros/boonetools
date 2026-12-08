import assert from 'node:assert/strict';
import test from 'node:test';
import { init, use } from 'echarts/core';
import { BarChart, LineChart } from 'echarts/charts';
import { DataZoomInsideComponent, GridComponent, ToolboxComponent, TooltipComponent } from 'echarts/components';
import { SVGRenderer } from 'echarts/renderers';
import { mergePoolDeposits } from '../shared/system-income-pol/deposits.js';
import { normalizeSystemIncomePolPayload, buildSystemIncomePolChart, applySystemIncomePolHead } from '../src/lib/system-income-pol/model.js';
import { buildSystemIncomePolDepositOption, polDepositBuckets, polDepositTooltip, polPoolSeries } from '../src/lib/system-income-pol/charts.js';
import { replaySystemIncomePolHeads } from '../src/lib/system-income-pol/live.js';

// Zero bars are ECharts data items ({ value, itemStyle }) so they draw no border.
const barValue = (entry) => (entry !== null && typeof entry === 'object' ? entry.value : entry);

const deposit = (asset, rune) => ({ asset, deployed_e8: String(rune * 1e8) });
const payload = { live: { through_height: 10 }, daily: [
  { day: '2026-09-01', deployed_e8: '10000000000', cumulative_deployed_e8: '50000000000', rune_price_usd: '2', pool_deposits: [deposit('TRON.USDT', 80), deposit('XRP.XRP', 20)] },
  { day: '2026-09-02', deployed_e8: '2000000000', cumulative_deployed_e8: '52000000000', rune_price_usd: '3', pool_deposits: [deposit('XRP.XRP', 20)], partial: true }
] };
const points = (input = payload, unit = 'rune') => buildSystemIncomePolChart(normalizeSystemIncomePolPayload(input).daily, { unit }).points;
use([BarChart, LineChart, DataZoomInsideComponent, GridComponent, ToolboxComponent, TooltipComponent, SVGRenderer]);

test('real ECharts renderer stacks pool bars to the daily total, independently of the cumulative scale', () => {
  const chart = init(null, null, { renderer: 'svg', ssr: true, width: 1000, height: 280 });
  try {
    chart.setOption(buildSystemIncomePolDepositOption(points()));
    const data = chart.getModel().getSeriesByIndex(1).getData();
    assert.equal(data.get(data.getCalculationInfo('stackResultDimension'), 0), 100);
    assert.equal(data.get(data.getCalculationInfo('stackResultDimension'), 1), 20);
    assert.match(chart.renderToSVGString(), /<svg/);
    chart.setOption(buildSystemIncomePolDepositOption(points(), { analysis: { hidden: ['pool:TRON.USDT'] } }), { notMerge: true });
    const visible = chart.getModel().getSeriesByIndex(1).getData();
    assert.equal(visible.get(visible.getCalculationInfo('stackResultDimension'), 0), 20);
    assert.equal(chart.getOption().series.at(-1).data[0], 500);
  } finally { chart.dispose(); }
});

test('zero-deposit pools do not paint colored outlines across another coin’s stacked bar', () => {
  const source = { daily: [
    { day: '2026-10-31', deployed_e8: '1500000000', cumulative_deployed_e8: '10000000000', rune_price_usd: '2',
      pool_deposits: [deposit('TRON.TRX', 10), deposit('TRON.USDT', 5)] },
    { day: '2026-11-01', deployed_e8: '2000000000', cumulative_deployed_e8: '12000000000', rune_price_usd: '3',
      pool_deposits: [deposit('ZEC.ZEC', 20)] },
    { day: '2026-11-02', deployed_e8: '1', cumulative_deployed_e8: '12000000001', rune_price_usd: '4',
      pool_deposits: [deposit('XRP.XRP', 1e-8)] }
  ] };
  for (const unit of ['rune', 'usd']) for (const grain of ['day', 'week', 'month']) for (const hidden of [[], ['pool:TRON.USDT']]) {
    const chart = init(null, null, { renderer: 'svg', ssr: true, width: 1000, height: 280 });
    try {
      const option = buildSystemIncomePolDepositOption(points(source, unit), { unit, analysis: { grain, hidden } });
      chart.setOption(option);
      let checkedZeros = 0, checkedDeposits = 0, checkedTinyDeposit = false;
      for (const series of chart.getModel().getSeries().filter(item => item.subType === 'bar')) {
        const data = series.getData();
        if (hidden.includes(series.id)) assert.equal(data.count(), 0);
        for (let index = 0; index < data.count(); index++) {
          const element = data.getItemGraphicEl(index);
          const value = barValue(data.getRawDataItem(index));
          if (value === 0) {
            checkedZeros++;
            const noVisibleStroke = !element || element.ignore || element.invisible || element.style.opacity === 0
              || !element.style.stroke || element.style.stroke === 'none' || element.style.lineWidth === 0;
            assert.ok(noVisibleStroke, `${unit}/${grain}: ${series.id} has no deposit in bucket ${index}, but paints a colored stroke`);
          } else {
            checkedDeposits++;
            assert.ok(value > 0 && Math.abs(element.shape.height) > 0, 'genuine deposits keep their positive geometry');
            assert.equal(element.style.fill, polPoolSeries(series.id.slice('pool:'.length)).color);
            assert.equal(element.style.lineWidth, 0);
            if (series.id === 'pool:XRP.XRP') {
              checkedTinyDeposit = true;
              assert.equal(value, unit === 'usd' ? 4e-8 : 1e-8, 'one-base-unit deposits are not rounded away');
            }
          }
        }
      }
      assert.equal(checkedZeros, (grain === 'day' ? 8 : 4) - (hidden.length ? grain === 'day' ? 2 : 1 : 0),
        'zero deposits remain numeric observations, not missing values');
      assert.equal(checkedDeposits, hidden.length ? 3 : 4);
      assert.equal(checkedTinyDeposit, true);
      assert.match(chart.renderToSVGString(), /<svg/);
    } finally { chart.dispose(); }
  }
});

test('current recipient pools have distinct colors that do not depend on their position in the legend', () => {
  const expected = {
    'ZEC.ZEC': '#f4b728',
    'XRP.XRP': '#e8e8e8',
    'TRON.TRX': '#ff060a',
    'TRON.USDT-TR7NHQJEKQXGTCI8Q8ZY4PL8OTSZGJLJ6T': '#50af95'
  };
  for (const [asset, color] of Object.entries(expected)) assert.equal(polPoolSeries(asset).color, color);
  assert.equal(new Set(Object.values(expected)).size, Object.keys(expected).length);
  assert.equal(polPoolSeries('TRON.USDT').color, '#50af95');
});

test('token colors carry through bars, tooltips and rolling overlays; cumulative stays distinct', () => {
  const rows = Array.from({ length: 7 }, (_, index) => ({ ...points()[0], day: `2026-09-0${index + 1}` }));
  const option = buildSystemIncomePolDepositOption(rows, { analysis: { rolling: ['pool:TRON.USDT-7d'] } });
  for (const asset of ['TRON.USDT', 'XRP.XRP']) {
    const color = polPoolSeries(asset).color;
    assert.equal(option.series.find(item => item.id === `pool:${asset}`).itemStyle.color, color);
    assert.ok(polDepositTooltip(rows[0]).includes(color));
  }
  assert.equal(option.series.at(-1).lineStyle.color, '#50af95');
  assert.equal(option.series.find(item => item.id === 'cumulative').lineStyle.color, '#5588cc');
  assert.equal(option.yAxis[1].axisLine.lineStyle.color, '#5588cc');
  assert.ok(polDepositTooltip(rows[0]).includes('#5588cc'));
});

test('exact pool sums preserve large base-unit integers and reject malformed entries', () => {
  assert.deepEqual(mergePoolDeposits([{ asset: 'BTC.BTC', deployed_e8: '9007199254740993' }], [
    { asset: 'BTC.BTC', rune_e8: '2' }, { asset: '', rune_e8: '7' }, { asset: 'ETH.ETH', rune_e8: '-1' }
  ]), [{ asset: 'BTC.BTC', deployed_e8: '9007199254740995' }]);
});

test('stacked recipient bars reconcile to daily totals in both denominations; cumulative anchor remains all-time', () => {
  for (const unit of ['rune', 'usd']) {
    const rows = points(payload, unit), option = buildSystemIncomePolDepositOption(rows, { unit });
    const bars = option.series.filter(item => item.type === 'bar');
    assert.equal(bars.length, 2);
    assert.ok(bars.every(item => item.stack === 'deposits' && item.yAxisIndex === 0));
    rows.forEach((row, index) => assert.equal(bars.reduce((sum, series) => sum + barValue(series.data[index]), 0), row.depositedPlotValue));
    assert.equal(option.series.at(-1).data.at(-1), unit === 'rune' ? 520 : 260);
    const narrowed = buildSystemIncomePolDepositOption(rows.slice(1), { unit });
    assert.equal(narrowed.series[0].itemStyle.color, option.series.find(item => item.id === narrowed.series[0].id).itemStyle.color);
  }
});

test('weekly/monthly stacks sum historical dollars, keep closing cumulative totals and meaningful pool tooltips', () => {
  const rows = points(payload, 'usd');
  for (const grain of ['week', 'month']) {
    const option = buildSystemIncomePolDepositOption(rows, { unit: 'usd', analysis: { grain } });
    assert.deepEqual(option.series.map(item => item.data[0]), [160, 100, 260]);
    const tooltip = option.tooltip.formatter([{ dataIndex: 0 }]);
    assert.match(tooltip, /TOTAL DEPOSITED · ALL POOLS: \$260.00/);
    assert.match(tooltip, /XRP · XRP: \$100.00 · 38.5%/);
    assert.match(tooltip, /PARTIAL/);
    assert.match(tooltip, /each day at its own closing price/);
    assert.equal(polDepositBuckets(rows, grain)[0].poolDeposits[1].value, 100);
  }
});

test('missing historical prices and interior calendar gaps never become zero or partial totals', () => {
  const rows = points({ daily: payload.daily.map((row, i) => ({ ...row, rune_price_usd: i ? null : row.rune_price_usd })) }, 'usd');
  const option = buildSystemIncomePolDepositOption(rows, { unit: 'usd' });
  assert.deepEqual(option.series[1].data, [40, null]);
  assert.deepEqual(option.series[0].data.map(barValue), [160, 0]);
  assert.equal(polDepositBuckets(rows, 'month')[0].depositedPlotValue, null);
  const gapped = [points()[0], { ...points()[1], day: '2026-09-04' }];
  assert.equal(polDepositBuckets(gapped, 'week')[0].poolDeposits[0].value, null);
  assert.equal(buildSystemIncomePolDepositOption(gapped, { analysis: { grain: 'week' } }).series[0].data[0], null);
});

test('older/incomplete/inconsistent snapshots show an explicit unattributed remainder, not invented recipients', () => {
  for (const pool_deposits of [undefined, [deposit('XRP.XRP', 20)], [deposit('XRP.XRP', 101)]]) {
    const rows = points({ daily: [{ ...payload.daily[0], pool_deposits }] });
    const option = buildSystemIncomePolDepositOption(rows);
    assert.equal(option.series.filter(item => item.type === 'bar').reduce((sum, item) => sum + item.data[0], 0), 100);
    assert.ok(option.series.filter(item => item.type === 'bar').every(item => item.itemStyle.borderWidth === 0));
    assert.match(polDepositTooltip(rows[0]), /UNATTRIBUTED/);
  }
});

test('pool toggles hide only that pool; rolling overlays are non-stacked daily means', () => {
  const rows = Array.from({ length: 10 }, (_, index) => ({ ...points()[0], day: `2026-09-${String(index + 1).padStart(2, '0')}` }));
  const option = buildSystemIncomePolDepositOption(rows, { analysis: { grain: 'month', hidden: ['pool:XRP.XRP'], rolling: ['pool:TRON.USDT-7d', 'cumulative-7d'] } });
  assert.deepEqual(option.series.find(item => item.id === 'pool:XRP.XRP').data, []);
  assert.equal(option.series.at(-1).data[0], 80);
  assert.equal(option.series.at(-1).stack, undefined);
  const tooltip = option.tooltip.formatter([{ dataIndex: 0 }]);
  assert.doesNotMatch(tooltip, /XRP · XRP:/);
  assert.match(tooltip, /TOTAL DEPOSITED · ALL POOLS: 1,000.00 RUNE/);
  assert.match(tooltip, /Totals include hidden pools/);
});

test('live replay updates exact pool attribution once, supports new pools and keeps UTC days separate', () => {
  const head = { height: 11, time: '2026-09-02T23:59:59Z', pol_reserve_deployments: [{ asset: 'TRON.TRX', rune_e8: '100000000' }] };
  const live = applySystemIncomePolHead(payload, head);
  assert.equal(live.daily[1].pool_deposits.find(row => row.asset === 'TRON.TRX').deployed_e8, '100000000');
  assert.deepEqual(applySystemIncomePolHead(live, head), live);
  assert.equal(payload.daily[1].pool_deposits.length, 1);
  const corrected = { ...head, pol_reserve_deployments: [{ asset: 'TRON.TRX', rune_e8: '200000000' }] };
  const replayed = replaySystemIncomePolHeads(payload, [corrected]);
  assert.equal(replayed.daily[1].pool_deposits.find(row => row.asset === 'TRON.TRX').deployed_e8, '200000000');
  const midnight = applySystemIncomePolHead(live, { ...head, height: 12, time: '2026-09-03T00:00:01Z' });
  assert.equal(midnight.daily.at(-1).pool_deposits[0].deployed_e8, '100000000');
  assert.equal(points(midnight, 'usd').at(-1).poolDeposits[0].value, null);
});

test('tooltip escapes pool identifiers, uses trusted local token logos and keeps per-day percentages', () => {
  const tooltip = polDepositTooltip(points()[0]);
  assert.match(tooltip, /USDT · TRON: 80.00 RUNE · 80.0%/);
  assert.match(tooltip, /src="\/assets\//);
  const evil = { ...points()[0], poolDeposits: [{ asset: 'EVIL.<script>', rune: 1, value: 1 }] };
  assert.doesNotMatch(polDepositTooltip(evil), /<script>/);
  assert.equal(polPoolSeries('TRON.USDT').color, polPoolSeries('TRON.USDT').color);
});

test('undeployed module RUNE renders as a ghostlike dashed bar excluded from cumulative POL deposited', () => {
  const source = { daily: [
    { day: '2026-11-26', funded_e8: '10000000000', deployed_e8: '10000000000', cumulative_funded_e8: '10000000000', cumulative_deployed_e8: '10000000000', rune_price_usd: '2', pool_deposits: [deposit('TRON.USDT', 100)] },
    { day: '2026-11-27', funded_e8: '8000000000', deployed_e8: '5000000000', cumulative_funded_e8: '18000000000', cumulative_deployed_e8: '15000000000', rune_price_usd: '2', pool_deposits: [deposit('XRP.XRP', 50)] },
    { day: '2026-11-28', funded_e8: '4000000000', deployed_e8: '0', cumulative_funded_e8: '22000000000', cumulative_deployed_e8: '15000000000', rune_price_usd: '3', pool_deposits: [] }
  ] };
  for (const unit of ['rune', 'usd']) {
    const rows = points(source, unit);
    const option = buildSystemIncomePolDepositOption(rows, { unit });
    const ghost = option.series.find(item => item.id === 'undeployed');
    const cumulative = option.series.find(item => item.id === 'cumulative');
    assert.ok(ghost, 'adds ghostlike undeployed series when module RUNE is waiting');
    assert.equal(ghost.stack, 'deposits');
    assert.equal(ghost.itemStyle.borderType, 'dashed');
    assert.equal(ghost.itemStyle.borderWidth, 1.5);
    assert.equal(ghost.data[0].value, 0);
    assert.equal(ghost.data[0].itemStyle.borderWidth, 0, 'zero-undeployed days stay borderless');
    assert.deepEqual(ghost.data.map(barValue), unit === 'usd' ? [0, 60, 120] : [0, 30, 40]);
    assert.deepEqual(cumulative.data, unit === 'usd' ? [200, 300, 300] : [100, 150, 150]);
    assert.deepEqual(option._spec.rollingSeries[0].data, unit === 'usd' ? [200, 100, 0] : [100, 50, 0]);

    const partialTooltip = polDepositTooltip(rows[1], unit);
    assert.match(partialTooltip, /UNDEPLOYED · MODULE:/);
    assert.match(partialTooltip, /Undeployed RUNE waiting in the POL module; excluded from cumulative POL deposited/);
    assert.match(partialTooltip, unit === 'usd' ? /CUMULATIVE · ALL POOLS: \$300\.00/ : /CUMULATIVE · ALL POOLS: 150\.00 RUNE/);

    const pausedTooltip = polDepositTooltip(rows[2], unit);
    assert.match(pausedTooltip, unit === 'usd' ? /TOTAL DEPOSITED · ALL POOLS: \$0\.00/ : /TOTAL DEPOSITED · ALL POOLS: 0\.00 RUNE/);
    assert.match(pausedTooltip, unit === 'usd' ? /UNDEPLOYED · MODULE: \$120\.00/ : /UNDEPLOYED · MODULE: 40\.00 RUNE/);

    assert.doesNotMatch(polDepositTooltip(rows[0], unit), /UNDEPLOYED · MODULE/);

    const weekly = buildSystemIncomePolDepositOption(rows, { unit, analysis: { grain: 'week' } });
    assert.equal(weekly.series.find(item => item.id === 'undeployed').data[0], unit === 'usd' ? 180 : 70);
    assert.equal(weekly.series.find(item => item.id === 'cumulative').data[0], unit === 'usd' ? 300 : 150);
    assert.match(weekly.tooltip.formatter([{ dataIndex: 0 }]), /Undeployed RUNE waiting in the POL module/);
  }
});
