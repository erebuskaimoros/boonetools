import test from 'node:test';
import assert from 'node:assert/strict';
import { buildSystemIncomePolDepositOption, buildSystemIncomePolFeeOption } from '../src/lib/system-income-pol/charts.js';

import {
  SYSTEM_INCOME_POL_RANGES,
  applySystemIncomePolHead,
  buildFeeSnapshotRaceFromCore,
  buildSystemIncomePolAssetInventory,
  buildSystemIncomePolChart,
  buildSystemIncomePolFeeChart,
  formatE8Asset,
  formatE8Rune,
  formatE8Usd,
  formatPercent,
  formatSnapshotCountdown,
  normalizeSystemIncomePolPayload,
  resolveLiveFeeSnapshotRace,
  selectSystemIncomePolRange
} from '../src/lib/system-income-pol/model.js';
import { computePolSnapshotRace } from '../shared/system-income-pol/snapshot-race.js';

test('POL pool-depth share uses current two-sided position value and renders one decimal', () => {
  const summary = normalizeSystemIncomePolPayload({ summary: {
    total_position_value_rune_e8: '110000000000000',
    total_pool_depth_rune_e8: '10000000000000000',
    total_pool_depth_usd_e8: '7500000000000000',
    total_deployed_e8: '500000000000000', undeployed_rune_e8: '100000000000000'
  } }).summary;
  assert.equal(summary.poolDepthSharePercent, 1.1);
  assert.equal(summary.totalPositionValueRuneE8, '110000000000000');
  assert.equal(summary.totalTvlRuneE8, '210000000000000');
  assert.equal(summary.totalPoolDepthRuneE8, '10000000000000000');
  assert.equal(summary.totalPoolDepthUsdE8, '7500000000000000');
  assert.equal(formatPercent(summary.poolDepthSharePercent, 1), '1.1%');
  assert.equal(formatPercent(1, 1), '1.0%');
  for (const depth of [undefined, null, '', '0', '-100', 'garbage']) {
    assert.equal(normalizeSystemIncomePolPayload({ summary: {
      total_position_value_rune_e8: '110', total_pool_depth_rune_e8: depth
    } }).summary.poolDepthSharePercent, null);
  }
  assert.equal(normalizeSystemIncomePolPayload({ summary: {
    total_position_value_rune_e8: '0', total_pool_depth_rune_e8: '100'
  } }).summary.poolDepthSharePercent, 0);
  assert.equal(normalizeSystemIncomePolPayload({ summary: {
    total_pool_depth_rune_e8: '100'
  } }).summary.poolDepthSharePercent, null);
});

test('daily fee bars use daily estimates and historical prices, not cumulative fees or deposits', () => {
  const { daily } = normalizeSystemIncomePolPayload({ daily: [
    { day: '2026-09-01', estimated_fees_e8: '100000000', cumulative_estimated_fees_e8: '9000000000', deployed_e8: '50000000000', rune_price_usd: '2' },
    { day: '2026-09-02', estimated_fees_e8: '300000000', cumulative_estimated_fees_e8: '9300000000', rune_price_usd: '4', partial: true, fee_coverage: { covered_hours: 3, total_hours: 3, seeded_hours: 1, provisional_hours: 1 } }
  ] });
  const usd = buildSystemIncomePolFeeChart(daily, { unit: 'usd', width: 360 });
  const rune = buildSystemIncomePolFeeChart(daily, { unit: 'rune' });
  assert.deepEqual(usd.points.filter(point => point.value !== null).map(point => point.value), [2, 12]);
  assert.deepEqual(rune.points.filter(point => point.value !== null).map(point => point.value), [1, 3]);
  assert.deepEqual(daily[1].feeCoverage, { coveredHours: 3, totalHours: 3, seededHours: 1, provisionalHours: 1 });
  assert.equal(usd.points[1].provisional, true);
  assert.equal(usd.points[0].provisional, false);
  assert.deepEqual(buildSystemIncomePolFeeChart(daily.slice(1)).points.map(bar => bar.value), [12]);
});

test('daily fee chart distinguishes missing estimates, unpriced fees and known zero days', () => {
  const { daily } = normalizeSystemIncomePolPayload({ daily: [
    { day: '2026-09-01', estimated_fees_e8: null, rune_price_usd: '2' },
    { day: '2026-09-02', estimated_fees_e8: '200000000' },
    { day: '2026-09-03', estimated_fees_e8: '0' },
    { day: '2026-09-04', estimated_fees_e8: '100000000', rune_price_usd: '3', price_provisional: true }
  ] });
  const usd = buildSystemIncomePolFeeChart(daily);
  assert.equal(usd.missingDays, 2);
  assert.deepEqual(usd.points.map(point => point.value), [null, null, 0, 3]);
  assert.equal(usd.points[0].missingReason, 'Fee estimate unavailable');
  assert.equal(usd.points[1].missingReason, 'Daily USD price unavailable');
  assert.equal(usd.points[2].value, 0);
  assert.equal(usd.points[3].provisional, true);
  const rune = buildSystemIncomePolFeeChart(daily, { unit: 'rune' });
  assert.equal(rune.missingDays, 1);
  assert.deepEqual(rune.points.filter(point => point.value !== null).map(point => point.value), [2, 0, 1]);
  assert.equal(rune.points.at(-1).provisional, false);
});

test('daily fee chart handles empty and all-missing ranges without fabricated bars', () => {
  for (const daily of [[], normalizeSystemIncomePolPayload({ daily: [{ day: '2026-09-01' }] }).daily]) {
    const chart = buildSystemIncomePolFeeChart(daily, { width: 300 });
    assert.ok(chart.points.every(point => point.value === null));
    assert.equal(chart.points.length, daily.length);
    assert.equal(chart.missingDays, daily.length);
  }
});

test('System Income POL deposit chart keeps a readable type floor', () => {
  const option = buildSystemIncomePolDepositOption([]);
  assert.ok(option.yAxis.every(axis => axis.axisLabel.fontSize >= 11));
  assert.ok(option.tooltip.textStyle.fontSize >= 12);
});

test('POL charts scale mobile tick labels and gutters without changing series or desktop layout', () => {
  for (const build of [buildSystemIncomePolDepositOption, buildSystemIncomePolFeeOption]) {
    const rows = [{ day: '2026-09-01', value: 10, depositedPlotValue: 10, cumulativeDepositedValue: 10 }];
    const phone = build(rows, { width: 320, mobile: true });
    const widePhone = build(rows, { width: 780, mobile: true });
    const desktop = build(rows, { width: 780 });
    assert.ok(widePhone.xAxis.axisLabel.fontSize > phone.xAxis.axisLabel.fontSize);
    assert.ok(widePhone.yAxis[0].axisLabel.fontSize > desktop.yAxis[0].axisLabel.fontSize);
    assert.ok(widePhone.tooltip.textStyle.fontSize > desktop.tooltip.textStyle.fontSize);
    assert.ok(widePhone.grid.left > phone.grid.left);
    assert.ok(phone.grid.left + phone.grid.right < 160);
    assert.deepEqual(widePhone.series, desktop.series);
  }
});

test('mobile POL fees use the pinned daily details without a second tooltip', () => {
  assert.equal(buildSystemIncomePolFeeOption([], { mobile: true }).tooltip.show, false);
  assert.equal(buildSystemIncomePolFeeOption([], { mobile: true, analysis: { grain: 'week' } }).tooltip.show, true);
  assert.equal(buildSystemIncomePolFeeOption([]).tooltip.show, true);
});

test('System Income POL normalization preserves exact base-unit accounting', () => {
  const dashboard = normalizeSystemIncomePolPayload({
    as_of: '2026-08-31T12:00:00Z',
    module_address: 'thor1polmodule',
    summary: {
      total_funded_e8: '1200000000',
      total_system_income_e8: '12000000000',
      system_income_pol_share_bps: 1000,
      pol_reserve_system_income_bps: 2000,
      total_deployed_e8: '900000000',
      undeployed_rune_e8: '300000000',
      rune_price_usd_e8: '200000000',
      total_position_value_rune_e8: '960000000',
      total_position_value_usd_e8: '1920000000',
      total_rune_held_e8: '470000000',
      total_rune_held_usd_e8: '940000000',
      rune_held_system_income_share_bps: 391.66,
      total_asset_value_rune_e8: '490000000',
      total_estimated_fees_e8: '60000000',
      total_estimated_fees_usd_e8: '120000000',
      fee_hours_covered: 17,
      fee_hours_total: 18,
      fee_hours_seeded: 4,
      fee_hours_provisional: 1,
      estimated_fee_apr: {
        '24h': {
          estimated_fee_apr_bps: 6543.21,
          target_hours: 24,
          available_hours: 18,
          covered_hours: 17,
          measured_hours: 13,
          seeded_hours: 4,
          status: 'warming',
          complete: false
        },
        '7d': {
          estimated_fee_apr_bps: 6000,
          target_hours: 168,
          available_hours: 18,
          covered_hours: 17,
          measured_hours: 13,
          seeded_hours: 4,
          status: 'warming',
          complete: false
        },
        '30d': {
          estimated_fee_apr_bps: 5500,
          target_hours: 720,
          available_hours: 18,
          covered_hours: 17,
          measured_hours: 13,
          seeded_hours: 4,
          status: 'warming',
          complete: false
        }
      },
      active_pool_count: 2
    },
    pools: [{
      asset: 'BTC.BTC',
      units_e8: '500',
      total_pool_units_e8: '10000',
      share_bps: 500,
      rune_deposited_e8: '900000000',
      rune_held_e8: '470000000',
      asset_held_e8: '1234567',
      asset_value_usd_e8: '980000000',
      position_value_rune_e8: '960000000',
      position_value_usd_e8: '1920000000',
      estimated_fees_e8: '60000000',
      status: 'Available'
    }],
    daily: [{
      day: '2026-08-31',
      funded_e8: '1200000000',
      deployed_e8: '900000000',
      estimated_fees_e8: '60000000',
      cumulative_funded_e8: '1200000000',
      cumulative_deployed_e8: '900000000',
      cumulative_estimated_fees_e8: '60000000'
    }],
    live: { through_height: 123, through_time: '2026-08-31T12:00:00Z' },
    freshness: { events_as_of: '2026-08-31T12:00:00Z' }
  });

  assert.equal(dashboard.summary.totalFundedE8, '1200000000');
  assert.equal(dashboard.moduleAddress, 'thor1polmodule');
  assert.equal(dashboard.summary.totalPositionValueUsdE8, '1920000000');
  assert.equal(dashboard.summary.totalTvlRuneE8, '1260000000');
  assert.equal(dashboard.summary.totalTvlUsdE8, '2520000000');
  assert.equal(dashboard.summary.lpRuneHeldE8, '470000000');
  assert.equal(dashboard.summary.totalRuneHeldE8, '770000000');
  assert.equal(dashboard.summary.totalRuneHeldUsdE8, '1540000000');
  assert.equal(dashboard.summary.undeployedRuneUsdE8, '600000000');
  assert.equal(dashboard.summary.runeHeldSystemIncomeShareBps, 641.66);
  assert.equal(dashboard.summary.systemIncomePolSharePercent, 10);
  assert.equal(dashboard.summary.polReserveSystemIncomePercent, 20);
  assert.equal(dashboard.summary.activePoolCount, 2);
  assert.equal(dashboard.summary.feeHoursCovered, 17);
  assert.equal(dashboard.summary.feeHoursSeeded, 4);
  assert.equal(dashboard.summary.feeHoursProvisional, 1);
  assert.equal(dashboard.summary.feeAprWindows['24h'].aprPercent, 65.4321);
  assert.equal(dashboard.summary.feeAprWindows['24h'].status, 'warming');
  assert.equal(dashboard.summary.feeAprWindows['7d'].targetHours, 168);
  assert.equal(dashboard.pools[0].assetHeldE8, '1234567');
  assert.equal(dashboard.daily[0].cumulativeDeployedE8, '900000000');
  assert.equal(dashboard.daily[0].cumulativeEstimatedFeesRune, 0.6);
  assert.equal(dashboard.liveHeight, 123);
  assert.equal(formatE8Rune('1200000000'), '12.00');
  assert.equal(formatE8Asset('1234567'), '0.012346');
  assert.equal(formatE8Usd('1920000000'), '$19.20');
  assert.equal(formatE8Usd('249705939057535', true, 3), '$2.497M');
  assert.equal(formatE8Usd('250000000000000', true, 3), '$2.500M');
  assert.equal(formatE8Usd(null, true, 3), '—');
  assert.equal(formatPercent(9.94, 1), '9.9%');
  assert.equal(formatPercent(9.9883, 1), '10.0%');
  assert.deepEqual(buildSystemIncomePolAssetInventory(dashboard.summary, dashboard.pools), [{
    asset: 'THOR.RUNE',
    ticker: 'RUNE',
    amountE8: '770000000',
    valueUsdE8: '1540000000',
    lpAmountE8: '470000000',
    undeployedAmountE8: '300000000',
    undeployedValueUsdE8: '600000000'
  }, {
    asset: 'BTC.BTC', ticker: 'BTC', amountE8: '1234567', valueUsdE8: '980000000'
  }]);
});

test('schema 8 snapshots never double-count undeployed RUNE and unpriced undeployed RUNE stays unavailable in USD', () => {
  const schema8 = normalizeSystemIncomePolPayload({
    schema_version: 8,
    summary: {
      total_system_income_e8: '1000000000',
      undeployed_rune_e8: '300000000',
      undeployed_rune_usd_e8: '600000000',
      rune_price_usd_e8: '200000000',
      total_position_value_rune_e8: '960000000',
      total_position_value_usd_e8: '1920000000',
      total_tvl_rune_e8: '1260000000',
      total_tvl_usd_e8: '2520000000',
      total_pool_depth_rune_e8: '9600000000',
      lp_rune_held_e8: '470000000',
      lp_rune_held_usd_e8: '940000000',
      total_rune_held_e8: '770000000',
      total_rune_held_usd_e8: '1540000000',
      rune_held_system_income_share_bps: 7700
    }
  });
  assert.equal(schema8.summary.totalTvlRuneE8, '1260000000');
  assert.equal(schema8.summary.totalTvlUsdE8, '2520000000');
  assert.equal(schema8.summary.totalRuneHeldE8, '770000000');
  assert.equal(schema8.summary.totalRuneHeldUsdE8, '1540000000');
  assert.equal(schema8.summary.lpRuneHeldE8, '470000000');
  assert.equal(schema8.summary.poolDepthSharePercent, 10);
  assert.equal(schema8.summary.runeHeldSystemIncomeSharePercent, 77);

  const unpricedLegacy = normalizeSystemIncomePolPayload({
    schema_version: 7,
    summary: {
      undeployed_rune_e8: '300000000',
      total_position_value_rune_e8: '960000000',
      total_position_value_usd_e8: '1920000000',
      total_rune_held_e8: '470000000',
      total_rune_held_usd_e8: '940000000'
    }
  });
  assert.equal(unpricedLegacy.summary.totalTvlRuneE8, '1260000000');
  assert.equal(unpricedLegacy.summary.totalTvlUsdE8, null);
  assert.equal(unpricedLegacy.summary.totalRuneHeldUsdE8, null);
});

test('POL depth increase compares liquidity with the non-POL baseline', () => {
  const depthIncrease = (shareBps) => normalizeSystemIncomePolPayload({
    pools: [{ asset: 'TRON.USDT', share_bps: shareBps }]
  }).pools[0].depthIncreasePercent;

  assert.equal(depthIncrease(2000), 25); // 20 POL + 80 other = 25% deeper than 80.
  assert.equal(depthIncrease(5000), 100);
  assert.equal(depthIncrease(0), 0);
  assert.equal(formatPercent(depthIncrease(2174.12), 1), '27.8%');
  for (const unavailable of [null, undefined, '', -1, 10000, 10001, Infinity, 'invalid']) {
    assert.equal(depthIncrease(unavailable), null);
  }
});

test('streamed SIPOL events apply once and advance exact cash-flow state', () => {
  const initial = {
    as_of: '2026-08-31T12:00:00Z',
    summary: {
      total_funded_e8: '100',
      total_system_income_e8: '1000',
      total_rune_held_e8: '30',
      total_deployed_e8: '40',
      undeployed_rune_e8: '60'
    },
    pools: [{ asset: 'BTC.BTC', rune_deposited_e8: '40', units_e8: '9' }],
    daily: [{ day: '2026-08-31', funded_e8: '100', deployed_e8: '40' }],
    live: { through_height: 9, through_time: '2026-08-31T12:00:00Z' }
  };
  const head = {
    height: 10,
    time: '2026-08-31T12:00:06Z',
    pol_reserve_reward_e8: '15',
    system_income_e8: '100',
    pol_reserve_deployments: [
      { asset: 'BTC.BTC', rune_e8: '7', units_e8: '3' },
      { asset: 'ETH.ETH', rune_e8: '2', units_e8: '1' }
    ]
  };
  const next = applySystemIncomePolHead(initial, head);

  assert.equal(next.summary.total_funded_e8, '115');
  assert.equal(next.summary.total_deployed_e8, '49');
  assert.equal(next.summary.total_system_income_e8, '1100');
  assert.equal(next.summary.system_income_pol_share_bps, 1045.45);
  assert.equal(next.summary.undeployed_rune_e8, '60');
  assert.equal(next.pools[0].rune_deposited_e8, '47');
  assert.equal(next.pools[0].units_e8, '9');
  assert.equal(next.pools[1].asset, 'ETH.ETH');
  assert.equal(next.pools[1].units_e8, null);
  assert.equal(next.daily[0].funded_e8, '115');
  assert.equal(next.daily[0].deployed_e8, '49');
  assert.equal(next.live.through_height, 10);
  assert.equal(applySystemIncomePolHead(next, head), next);

  const nextDay = applySystemIncomePolHead(initial, {
    ...head,
    time: '2026-09-01T00:00:06Z'
  });
  assert.equal(nextDay.daily.find((row) => row.day === '2026-09-01').estimated_fees_e8, null);
});

test('streamed SIPOL deployments never mutate reconciled LP units', () => {
  const initial = {
    summary: {
      total_funded_e8: '10',
      total_deployed_e8: '5',
      undeployed_rune_e8: '5'
    },
    pools: [{ asset: 'BTC.BTC', rune_deposited_e8: '5', units_e8: '7' }],
    daily: [],
    live: { through_height: 9, through_time: '2026-08-31T12:00:00Z' }
  };
  const next = applySystemIncomePolHead(initial, {
    height: 10,
    time: '2026-08-31T12:00:06Z',
    pol_reserve_deployments: [
      { asset: 'BTC.BTC', rune_e8: '2', units_e8: '9' },
      { asset: 'ETH.ETH', rune_e8: '3', units_e8: null }
    ]
  });

  assert.equal(next.pools[0].units_e8, '7');
  assert.equal(next.pools[1].units_e8, null);
});

test('unknown undeployed RUNE stays unknown through normalization and live heads', () => {
  const initial = {
    summary: {
      total_funded_e8: '10',
      total_deployed_e8: '5',
      undeployed_rune_e8: null
    },
    pools: [],
    daily: [],
    live: { through_height: 9, through_time: '2026-08-31T12:00:00Z' }
  };
  const next = applySystemIncomePolHead(initial, {
    height: 10,
    time: '2026-08-31T12:00:06Z',
    pol_reserve_reward_e8: '2'
  });

  assert.equal(next.summary.undeployed_rune_e8, null);
  assert.equal(normalizeSystemIncomePolPayload(next).summary.undeployedRuneE8, null);
});

test('System Income POL history exposes ranges and display values', () => {
  assert.deepEqual(SYSTEM_INCOME_POL_RANGES.map(({ id }) => id), ['30d', '90d', '180d', 'all']);
  const rows = Array.from({ length: 200 }, (_, index) => ({
    day: `2026-${String(Math.floor(index / 28) + 1).padStart(2, '0')}-${String((index % 28) + 1).padStart(2, '0')}`,
    fundedRune: index + 1,
    deployedRune: index / 2,
    estimatedFeesRune: index / 10
  }));
  assert.equal(selectSystemIncomePolRange(rows).length, 30);
  assert.equal(selectSystemIncomePolRange(rows, 'all').length, 200);
  const chart = buildSystemIncomePolChart(rows.slice(0, 30));
  assert.equal(chart.points.length, 30);
  assert.ok(chart.points.every(point => Number.isFinite(point.depositedPlotValue)));
});

test('System Income POL history charts each day\'s POL deposit as a bar', () => {
  const chart = buildSystemIncomePolChart([{
    day: '2026-08-31',
    fundedRune: 700,
    deployedRune: 690,
    estimatedFeesRune: 2,
    cumulativeFundedRune: 700,
    cumulativeDeployedRune: 690,
    cumulativeEstimatedFeesRune: 2
  }, {
    day: '2026-09-01',
    fundedRune: 60,
    deployedRune: 55,
    estimatedFeesRune: 1,
    cumulativeFundedRune: 760,
    cumulativeDeployedRune: 745,
    cumulativeEstimatedFeesRune: 3
  }]);

  assert.deepEqual(chart.points.map((point) => point.depositedPlotRune), [690, 55]);
  assert.deepEqual(chart.points.map((point) => point.undeployedPlotRune), [10, 5]);
  assert.deepEqual(chart.points.map((point) => point.cumulativeDepositedRune), [690, 745]);
  assert.deepEqual(chart.points.map((point) => point.depositedPlotValue), [690, 55]);
});

test('undeployed module RUNE attributes FIFO to waiting days and clears once deployed', () => {
  const paused = normalizeSystemIncomePolPayload({ daily: [
    { day: '2026-11-26', funded_e8: '10000000000', deployed_e8: '10000000000', cumulative_funded_e8: '10000000000', cumulative_deployed_e8: '10000000000', rune_price_usd: '2' },
    { day: '2026-11-27', funded_e8: '8000000000', deployed_e8: '5000000000', cumulative_funded_e8: '18000000000', cumulative_deployed_e8: '15000000000', rune_price_usd: '2' },
    { day: '2026-11-28', funded_e8: '4000000000', deployed_e8: '0', cumulative_funded_e8: '22000000000', cumulative_deployed_e8: '15000000000', rune_price_usd: '3' }
  ] }).daily;
  const runeChart = buildSystemIncomePolChart(paused, { unit: 'rune' });
  assert.deepEqual(runeChart.points.map(p => p.undeployedPlotRune), [0, 30, 40]);
  assert.deepEqual(runeChart.points.map(p => p.cumulativeDepositedValue), [100, 150, 150]);
  const usdChart = buildSystemIncomePolChart(paused, { unit: 'usd' });
  assert.deepEqual(usdChart.points.map(p => p.undeployedPlotValue), [0, 60, 120]);
  assert.deepEqual(usdChart.points.map(p => p.cumulativeDepositedValue), [200, 300, 300]);

  const partiallyCleared = normalizeSystemIncomePolPayload({ daily: [
    { day: '2026-11-27', funded_e8: '8000000000', deployed_e8: '5000000000', cumulative_funded_e8: '8000000000', cumulative_deployed_e8: '5000000000' },
    { day: '2026-11-28', funded_e8: '4000000000', deployed_e8: '0', cumulative_funded_e8: '12000000000', cumulative_deployed_e8: '5000000000' },
    { day: '2026-11-29', funded_e8: '1000000000', deployed_e8: '6000000000', cumulative_funded_e8: '13000000000', cumulative_deployed_e8: '11000000000' }
  ] }).daily;
  assert.deepEqual(buildSystemIncomePolChart(partiallyCleared).points.map(p => p.undeployedPlotRune), [0, 20, 0]);

  const fullyCleared = normalizeSystemIncomePolPayload({ daily: [
    { day: '2026-11-27', funded_e8: '8000000000', deployed_e8: '5000000000', cumulative_funded_e8: '8000000000', cumulative_deployed_e8: '5000000000' },
    { day: '2026-11-28', funded_e8: '4000000000', deployed_e8: '7000000000', cumulative_funded_e8: '12000000000', cumulative_deployed_e8: '12000000000' }
  ] }).daily;
  assert.deepEqual(buildSystemIncomePolChart(fullyCleared).points.map(p => p.undeployedPlotRune), [0, 0]);
});

test('System Income POL USD deposits use daily prices and sum historic dollars before range selection', () => {
  const { daily: rows } = normalizeSystemIncomePolPayload({ daily: [{
    day: '2026-08-31',
    deployed_e8: '69000000000',
    cumulative_deployed_e8: '69000000000',
    rune_price_usd: '2'
  }, {
    day: '2026-09-01',
    deployed_e8: '5500000000',
    cumulative_deployed_e8: '74500000000',
    rune_price_usd: '3'
  }] });
  const chart = buildSystemIncomePolChart(rows, {
    unit: 'usd',
    runePriceUsdE8: '900000000'
  });

  assert.equal(chart.unit, 'usd');
  assert.equal(chart.unitAvailable, true);
  assert.deepEqual(chart.points.map((point) => point.depositedPlotValue), [1380, 165]);
  assert.deepEqual(chart.points.map((point) => point.cumulativeDepositedValue), [1380, 1545]);
  assert.deepEqual(chart.points.map((point) => point.depositedPlotRune), [690, 55]);
  const zoomed = buildSystemIncomePolChart(rows.slice(1), { unit: 'usd' });
  assert.equal(zoomed.points[0].cumulativeDepositedValue, 1545);
});

test('System Income POL USD history leaves missing daily prices unknown', () => {
  const { daily } = normalizeSystemIncomePolPayload({ daily: [
    { day: '2026-08-31', deployed_e8: '100000000', rune_price_usd: '2' },
    { day: '2026-09-01', deployed_e8: '100000000', rune_price_usd: null },
    { day: '2026-09-02', deployed_e8: '100000000', rune_price_usd: '3', price_provisional: true }
  ] });
  const chart = buildSystemIncomePolChart(daily, { unit: 'usd', runePriceUsdE8: '900000000' });
  assert.deepEqual(chart.points.map(point => point.depositedPlotValue), [2, null, 3]);
  assert.deepEqual(chart.points.map(point => point.cumulativeDepositedValue), [2, null, null]);
  assert.equal(chart.points.filter(point => Number.isFinite(point.depositedPlotValue)).length, 2);
});

test('live POL deposits retain their day price and midnight carries forward summary rune_price_usd_e8 as estimated (M2)', () => {
  const payload = {
    summary: { rune_price_usd_e8: '900000000' },
    live: { through_height: 10 },
    daily: [{ day: '2026-09-01', deployed_e8: '100000000', rune_price_usd: '2', price_provisional: true }]
  };
  const head = {
    height: 11, time: '2026-09-01T23:59:59Z',
    pol_reserve_deployments: [{ asset: 'TRON.USDT', rune_e8: '100000000' }]
  };
  const sameDay = normalizeSystemIncomePolPayload(applySystemIncomePolHead(payload, head));
  assert.equal(sameDay.daily[0].deployedUsd, 4);
  assert.equal(sameDay.daily[0].priceProvisional, true);
  assert.equal(sameDay.daily[0].priceEstimated, false);

  const rawNextDay = applySystemIncomePolHead(payload, {
    ...head, time: '2026-09-02T00:00:01Z'
  });
  // Synthetic midnight row carries exact summary.rune_price_usd_e8 integer units, NOT yesterday's $2
  assert.equal(rawNextDay.daily[1].rune_price_usd_e8, '900000000');
  assert.equal(rawNextDay.daily[1].price_estimated, true);
  const nextDay = normalizeSystemIncomePolPayload(rawNextDay);
  assert.equal(nextDay.daily[0].deployedUsd, 2);
  assert.equal(nextDay.daily[1].runePriceUsdE8, '900000000');
  assert.equal(nextDay.daily[1].runePriceUsd, 9);
  assert.equal(nextDay.daily[1].priceEstimated, true);
  assert.equal(nextDay.daily[1].priceProvisional, true);
  assert.equal(nextDay.daily[1].deployedUsd, 9);
  assert.equal(nextDay.daily[1].cumulativeDeployedUsd, 11);

  // Without summary.rune_price_usd_e8, midnight rollover still never borrows yesterday's $2 price
  const unpricedNextDay = normalizeSystemIncomePolPayload(applySystemIncomePolHead({
    ...payload,
    summary: {}
  }, {
    ...head, time: '2026-09-02T00:00:01Z'
  }));
  assert.equal(unpricedNextDay.daily[1].deployedUsd, null);
  assert.equal(unpricedNextDay.daily[1].cumulativeDeployedUsd, null);
  assert.equal(unpricedNextDay.daily[1].priceEstimated, false);
});

test('zero POL deposits do not require a price or invalidate the cumulative dollars', () => {
  const { daily } = normalizeSystemIncomePolPayload({ daily: [
    { day: '2026-08-31', deployed_e8: '100000000', rune_price_usd: '2' },
    { day: '2026-09-01', deployed_e8: '0', rune_price_usd: null },
    { day: '2026-09-02', deployed_e8: '100000000', rune_price_usd: '3' }
  ] });
  assert.deepEqual(daily.map(row => row.cumulativeDeployedUsd), [2, 2, 5]);
});

test('POL fallback cumulative RUNE is calculated before range selection', () => {
  const rows = Array.from({ length: 40 }, (_, index) => ({
    day: new Date(Date.UTC(2026, 7, index + 1)).toISOString().slice(0, 10),
    deployedRune: 2, cumulativeDeployedRune: null
  }));
  const points = buildSystemIncomePolChart(rows).points;
  const selected = selectSystemIncomePolRange(points, '30d');
  assert.equal(selected[0].cumulativeDepositedValue, 22);
  assert.equal(selected.at(-1).cumulativeDepositedValue, 80);
  assert.equal(selected[0].depositedPlotValue, 2);
});

test('POL snapshot race mirrors ThorNode PoolCycle eligibility, exclusions, and fee-per-depth ranking', () => {
  const race = computePolSnapshotRace({
    height: 29_016_394,
    constants: { int_64_values: { PoolCycle: 43_200 } },
    mimir: {
      POOLCYCLE: 43_200,
      PAUSELP: 1,
      'TORANCHOR-TRON-USDT-TR7NHQJEKQXGTCI8Q8ZY4PL8OTSZGJLJ6T': 1,
      'TORANCHOR-BSC-USDC-0X8AC76A51CC950D9822D68B83FE1AD97B32CD580D': 1,
      'POLRESERVEWHITELIST-BSC-BTCB-0X7130': 1,
      'POLRESERVEBLACKLIST-DOGE-DOGE': 1,
      'PAUSELPDEPOSIT-BTC-BTC': 1,
      HALTETHTRADING: 28_956_940,
      'RAGNAROK-LTC-LTC': 1
    },
    network: { rune_price_in_tor: '50000000' },
    pools: [
      // #1: TOR anchor with highest fee/depth (25%)
      {
        asset: 'TRON.USDT-TR7NHQJEKQXGTCI8Q8ZY4PL8OTSZGJLJ6T',
        status: 'Available',
        balance_rune: '100000000000000',
        balance_asset: '50000000000000',
        rolling_pool_liquidity_fee_rune: '25000000000000'
      },
      // #2: Gas asset with 10% fee/depth
      {
        asset: 'SOL.SOL',
        status: 'Available',
        balance_rune: '10000000000000',
        balance_asset: '1000000000000',
        rolling_pool_liquidity_fee_rune: '1000000000000'
      },
      // #3: Whitelisted non-gas non-anchor token with 8% fee/depth
      {
        asset: 'BSC.BTCB-0X7130',
        status: 'Available',
        balance_rune: '10000000000000',
        balance_asset: '1000000000000',
        rolling_pool_liquidity_fee_rune: '800000000000'
      },
      // #4: Eligible gas asset behind top 3 (5%)
      {
        asset: 'ZEC.ZEC',
        status: 'Available',
        balance_rune: '10000000000000',
        balance_asset: '1000000000000',
        rolling_pool_liquidity_fee_rune: '500000000000'
      },
      // Disqualified: deposit paused
      {
        asset: 'BTC.BTC',
        status: 'Available',
        balance_rune: '10000000000000',
        balance_asset: '1000000000000',
        rolling_pool_liquidity_fee_rune: '9000000000000'
      },
      // Disqualified: blacklisted gas asset
      {
        asset: 'DOGE.DOGE',
        status: 'Available',
        balance_rune: '10000000000000',
        balance_asset: '1000000000000',
        rolling_pool_liquidity_fee_rune: '9000000000000'
      },
      // Disqualified: chain trading halted
      {
        asset: 'ETH.ETH',
        status: 'Available',
        balance_rune: '10000000000000',
        balance_asset: '1000000000000',
        rolling_pool_liquidity_fee_rune: '9000000000000'
      },
      // Disqualified: ragnarok
      {
        asset: 'LTC.LTC',
        status: 'Available',
        balance_rune: '10000000000000',
        balance_asset: '1000000000000',
        rolling_pool_liquidity_fee_rune: '9000000000000'
      },
      // Disqualified: non-gas, non-anchor, non-whitelisted
      {
        asset: 'BSC.FOO-0X999',
        status: 'Available',
        balance_rune: '10000000000000',
        balance_asset: '1000000000000',
        rolling_pool_liquidity_fee_rune: '9000000000000'
      },
      // Disqualified: Staged
      {
        asset: 'XRP.XRP',
        status: 'Staged',
        balance_rune: '10000000000000',
        balance_asset: '1000000000000',
        rolling_pool_liquidity_fee_rune: '9000000000000'
      }
    ]
  });

  assert.equal(race.cycle_kind, 'pool_cycle');
  assert.equal(race.cycle_blocks, 43_200);
  assert.equal(race.last_snapshot_height, 28_987_200);
  assert.equal(race.next_snapshot_height, 29_030_400);
  assert.equal(race.elapsed_blocks, 29_194);
  assert.equal(race.blocks_remaining, 14_006);
  assert.equal(race.global_lp_paused, true);
  assert.equal(race.global_trading_halted, false);
  assert.equal(race.eligible_pool_count, 4);
  assert.deepEqual(
    race.leaders.map((item) => [item.rank, item.short_label, item.fee_to_depth_percent, item.eligibility_reason]),
    [
      [1, 'TRON.USDT', 25, 'tor_anchor'],
      [2, 'SOL.SOL', 10, 'gas'],
      [3, 'BSC.BTCB', 8, 'whitelisted']
    ]
  );
});

test('POL snapshot race supports POLCycle, MinPOLDepth floor priority, drain exclusion, and LUVI overhang', () => {
  const race = computePolSnapshotRace({
    height: 29_050_000,
    constants: { int_64_values: { POLCycle: 14_400, MinPOLDepth: 100_000_00000000, LUVIOverhangGuard: 1 } },
    mimir: {
      DRAINPOLON: 1,
      'DRAINPOLPOOL-XRP-XRP': 1
    },
    network: { rune_price_in_tor: '50000000' }, // $0.50/RUNE -> $100k depth = 100k RUNE balance_rune
    polCycleFeesByAsset: {
      'TRON.TRX': '5000000000000', // 50k RUNE fees on 200k RUNE depth = 25%
      'SOL.SOL': '0', // 0 fees, but depth = 2 * 60k * $0.50 = $60k < $100k floor!
      'ZEC.ZEC': '100000000000', // depth = 2 * 80k * $0.50 = $80k < $100k floor!
      'BCH.BCH': '9000000000000', // LUVI overhang: synth_supply >= 2 * balance_asset -> excluded
      'XRP.XRP': '9000000000000' // Draining -> excluded
    },
    pools: [
      { asset: 'TRON.TRX', status: 'Available', balance_rune: '20000000000000', balance_asset: '1000000000000', synth_supply: '0' },
      { asset: 'SOL.SOL', status: 'Available', balance_rune: '6000000000000', balance_asset: '1000000000000', synth_supply: '0' },
      { asset: 'ZEC.ZEC', status: 'Available', balance_rune: '8000000000000', balance_asset: '1000000000000', synth_supply: '0' },
      { asset: 'BCH.BCH', status: 'Available', balance_rune: '20000000000000', balance_asset: '1000000000000', synth_supply: '2000000000000' },
      { asset: 'XRP.XRP', status: 'Available', balance_rune: '20000000000000', balance_asset: '1000000000000', synth_supply: '0' }
    ]
  });

  assert.equal(race.cycle_kind, 'pol_cycle');
  assert.equal(race.cycle_blocks, 14_400);
  assert.equal(race.fee_source, 'block-pool-fees');
  assert.equal(race.eligible_pool_count, 3);
  assert.deepEqual(
    race.leaders.map((item) => [item.short_label, item.selection_reason]),
    [
      ['SOL.SOL', 'min_pol_depth'],
      ['ZEC.ZEC', 'min_pol_depth'],
      ['TRON.TRX', 'fees_per_depth']
    ]
  );
});

test('POL snapshot race normalizes payload, advances live countdown height, and formats ETA', () => {
  const normalized = normalizeSystemIncomePolPayload({
    fee_snapshot_race: computePolSnapshotRace({
      height: 29_016_000,
      constants: { int_64_values: { PoolCycle: 43_200 } },
      pools: [
        { asset: 'SOL.SOL', status: 'Available', balance_rune: '100000000000', balance_asset: '10000000000', rolling_pool_liquidity_fee_rune: '5000000000' }
      ]
    })
  });
  assert.equal(normalized.feeSnapshotRace.leaders.length, 1);
  assert.equal(normalized.feeSnapshotRace.leaders[0].shortLabel, 'SOL.SOL');
  assert.equal(normalized.feeSnapshotRace.blocksRemaining, 14_400);

  const live = resolveLiveFeeSnapshotRace(normalized.feeSnapshotRace, 29_017_000);
  assert.equal(live.height, 29_017_000);
  assert.equal(live.blocksRemaining, 13_400);
  assert.equal(live.elapsedBlocks, 29_800);

  assert.equal(formatSnapshotCountdown(0), 'NOW');
  assert.equal(formatSnapshotCountdown(300), '~30m');
  assert.equal(formatSnapshotCountdown(14_006), '~23.3h');
  assert.equal(formatSnapshotCountdown(28_800), '~2d');

  const fromCore = buildFeeSnapshotRaceFromCore({
    lastblock: [{ chain: 'BTC', thorchain: 29_016_000 }],
    constants: { int_64_values: { PoolCycle: 43_200 } },
    pools: [
      { asset: 'ZEC.ZEC', status: 'Available', balance_rune: '100000000000', balance_asset: '10000000000', rolling_pool_liquidity_fee_rune: '2000000000' }
    ]
  });
  assert.equal(fromCore.leaders[0].shortLabel, 'ZEC.ZEC');
});
