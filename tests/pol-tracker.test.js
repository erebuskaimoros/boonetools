import test from 'node:test';
import assert from 'node:assert/strict';

import {
  POL_TRACKER_GROUPS,
  POL_TRACKER_RANGES,
  POL_TRACKER_SERIES,
  POL_TRACKER_TCY_FLOW_SERIES,
  buildProtocolOwnedTcyChartRows,
  polTrackerStackValues,
  normalizePolTrackerPayload,
  relevantPolTrackerPools,
  selectPolTrackerRange,
  summarizeProtocolOwnedTcyFlow,
  totalPolTrackerValue
} from '../src/lib/pol-tracker/model.js';
import {
  buildProtocolOwnedTcyOption,
  protocolOwnedTcyGroupedTooltip,
  protocolOwnedTcyTooltip
} from '../src/lib/pol-tracker/charts.js';

test('POL Tracker exposes the five consolidated public chart values', () => {
  const ids = POL_TRACKER_SERIES.map(({ id }) => id);
  assert.deepEqual(ids, ['synth', 'treasury_total', 'reserve_pol', 'system_income_pol', 'protocol_owned_tcy']);
  assert.equal(POL_TRACKER_GROUPS.length, 1);
});

test('POL Tracker exposes the requested date-range presets above the chart', () => {
  assert.deepEqual(POL_TRACKER_RANGES, [
    { id: '30d', label: '30D', days: 30 },
    { id: '90d', label: '90D', days: 90 },
    { id: '180d', label: '180D', days: 180 },
    { id: 'all', label: 'ALL TIME', days: null }
  ]);
});

test('POL Tracker normalization ignores Savers, Treasury legs, and RUNEPool ownership', () => {
  const dashboard = normalizePolTrackerPayload({
    current: {
      system_income_pol: {
        as_of: '2026-08-19T11:59:00.000Z',
        position_rune: 1291.16190955,
        position_usd: 620.68969015,
        rune_leg_usd: 310.26335531,
        asset_leg_usd: 310.42633484
      }
    },
    daily: [{
      day: '2025-02-01',
      height: 123,
      savers_usd: 20,
      synth: { backing_usd: 30 },
      treasury_lp: { asset_leg_usd: 4, rune_leg_usd: 5, total_usd: 9 },
      reserve_pol: { deployed_rune: 10, deployed_usd: 20 },
      system_income_pol: { position_rune: 12, position_usd: 24 },
      runepool: {
        reserve_owned_rune: 6,
        reserve_owned_usd: 12,
        provider_owned_rune: 4,
        provider_owned_usd: 8
      }
    }],
    latest_pools: [{
      asset: 'BTC.BTC',
      savers_depth: 10,
      savers_usd: 20,
      synth_backing_usd: 30,
      treasury_asset_usd: 4,
      treasury_rune_usd: 5,
      treasury_total_usd: 9,
      reserve_pol_rune: 10,
      reserve_pol_usd: 20,
      system_income_pol_rune: 12,
      system_income_pol_usd: 24
    }]
  });
  assert.equal(dashboard.daily[0].treasuryTotalUsd, 9);
  assert.equal(Object.hasOwn(dashboard.daily[0], 'saversUsd'), false);
  assert.equal(Object.hasOwn(dashboard.daily[0], 'treasuryAssetUsd'), false);
  assert.equal(Object.hasOwn(dashboard.daily[0], 'treasuryRuneUsd'), false);
  assert.equal(Object.hasOwn(dashboard.daily[0], 'runepoolReserveRune'), false);
  assert.equal(Object.hasOwn(dashboard.daily[0], 'runepoolReserveUsd'), false);
  assert.equal(Object.keys(dashboard.daily[0]).some((key) => key.includes('provider')), false);
  assert.equal(Object.hasOwn(dashboard.latestPools[0], 'saversDepth'), false);
  assert.equal(Object.hasOwn(dashboard.latestPools[0], 'saversUsd'), false);
  assert.equal(Object.hasOwn(dashboard.latestPools[0], 'treasuryAssetUsd'), false);
  assert.equal(Object.hasOwn(dashboard.latestPools[0], 'treasuryRuneUsd'), false);
  assert.equal(dashboard.latestPools[0].reservePolRune, 10);
  assert.equal(dashboard.latestPools[0].reservePolUsd, 20);
  assert.equal(dashboard.latestPools[0].systemIncomePolRune, 12);
  assert.equal(dashboard.latestPools[0].systemIncomePolUsd, 24);
  assert.deepEqual(dashboard.currentSystemIncomePol, {
    asOf: '2026-08-19T11:59:00.000Z',
    positionRune: 1291.16190955,
    positionUsd: 620.68969015,
    runeLegUsd: 310.26335531,
    assetLegUsd: 310.42633484
  });
});

test('the latest-pool table keeps pools whose only tracked value is either form of POL', () => {
  const pools = relevantPolTrackerPools([
    { asset: 'BTC.BTC', synthBackingUsd: 0, treasuryTotalUsd: 0, reservePolUsd: 20 },
    { asset: 'ETH.ETH', synthBackingUsd: 0, treasuryTotalUsd: 0, reservePolUsd: 0, systemIncomePolUsd: 15 },
    { asset: 'DOGE.DOGE', synthBackingUsd: 0, treasuryTotalUsd: 0, reservePolUsd: 0, systemIncomePolUsd: 0 }
  ]);
  assert.deepEqual(pools.map(({ asset }) => asset), ['BTC.BTC', 'ETH.ETH']);
});

test('latest metrics normalize separately from chart history and retain unavailable versus zero values', () => {
  const dashboard = normalizePolTrackerPayload({
    latest_metrics: {
      day: '2026-11-14', height: '28675099', swap_pool_tvl_usd: '1000',
      tracked_share_pct: '25.5', exogenous_usd: '110'
    }
  });
  assert.deepEqual(dashboard.latestMetrics, {
    day: '2026-11-14', height: 28675099, swapPoolTvlUsd: 1000,
    trackedSharePercent: 25.5, exogenousUsd: 110
  });
  assert.equal(normalizePolTrackerPayload().latestMetrics.exogenousUsd, null);
  assert.equal(normalizePolTrackerPayload().latestMetrics.trackedSharePercent, null);
  const zero = normalizePolTrackerPayload({
    latest_metrics: { exogenous_usd: 0, tracked_share_pct: 0 }
  });
  assert.equal(zero.latestMetrics.exogenousUsd, 0);
  assert.equal(zero.latestMetrics.trackedSharePercent, 0);
});

test('the consolidated chart stacks five same-height values and totals their values', () => {
  const rows = Array.from({ length: 40 }, (_, index) => ({
    day: new Date(Date.UTC(2025, 2, index + 1)).toISOString().slice(0, 10),
    synthBackingUsd: index === 20 ? null : 10,
    treasuryTotalUsd: 20,
    reservePolUsd: 30,
    systemIncomePolUsd: 40,
    protocolOwnedTcyUsd: index === 35 ? null : 5
  }));
  const selected = selectPolTrackerRange(rows, '30d');
  assert.equal(selected.length, 30);
  const values = polTrackerStackValues(selected);
  assert.equal(values.length, 5);
  assert.ok(values.every(series => series[10] === null));
  assert.deepEqual(values.map(series => series[0]), [10, 20, 30, 40, 5]);
  assert.equal(totalPolTrackerValue(rows[0]), 105);
  assert.equal(totalPolTrackerValue(rows[20]), null);
  // Pre-archive null protocol-owned TCY preserves the 4-lane total and does not corrupt lower stack layers.
  assert.equal(totalPolTrackerValue(rows[35]), 100);
  assert.deepEqual(values.map(series => series[25]), [10, 20, 30, 40, null]);
});

test('zero System Income POL does not draw an orange outline over other holdings', () => {
  const rows = [0, 0, 0].map((value, index) => ({ day: `2026-08-0${index + 1}`,
    synthBackingUsd: 100, treasuryTotalUsd: 20, reservePolUsd: 10, systemIncomePolUsd: value }));
  assert.deepEqual(polTrackerStackValues(rows)[3], [null, null, null]);
  assert.equal(totalPolTrackerValue(rows[0]), 130);
});

test('System Income POL series begins at positive holdings and breaks across zero or missing days', () => {
  const values = [0, 0, 5, 10, 0, 8, 9, null, 3, 4, 0];
  const rows = values.map((value, index) => ({
    day: `2026-08-${String(index + 1).padStart(2, '0')}`,
    synthBackingUsd: 100, treasuryTotalUsd: 20, reservePolUsd: 10, systemIncomePolUsd: value
  }));
  assert.deepEqual(polTrackerStackValues(rows)[3], values.map(value => value || null));
  assert.equal(totalPolTrackerValue(rows[2]), 135);
  assert.equal(totalPolTrackerValue(rows[7]), null);
});

test('a zero lower holding leaves positive upper stack layers available; missing or invalid lower values do not', () => {
  const rows = [0, null, -1].map((value, index) => Object.freeze({ day: `2026-08-0${index + 1}`,
    synthBackingUsd: value, treasuryTotalUsd: 20, reservePolUsd: 10, systemIncomePolUsd: 5, protocolOwnedTcyUsd: 2
  }));
  assert.deepEqual(polTrackerStackValues(Object.freeze(rows)), [
    [null, null, null], [20, null, null], [10, null, null], [5, null, null], [2, null, null]
  ]);
});

test('POL Tracker normalizes daily and live non-Treasury protocol-owned TCY fields', () => {
  const dashboard = normalizePolTrackerPayload({
    current: {
      protocol_owned_tcy: {
        as_of: '2026-12-15T19:40:00.000Z',
        tcy: 5073958.36,
        price_usd: 0.1031,
        value_usd: 523125.11,
        supply_share_pct: 2.416,
        claim_module_tcy: 25599552.33,
        unclaimed_claimer_tcy: 20525593.97,
        pending_rune: 14.81,
        module_address: 'thor1ss8rrf3twa20kf9frdyru05dmu2kg9ll2efcyd'
      }
    },
    daily: [{
      day: '2026-12-14',
      height: 29098971,
      synth: { backing_usd: 100 },
      treasury_lp: { total_usd: 50 },
      reserve_pol: { deployed_rune: 10, deployed_usd: 20 },
      system_income_pol: { position_rune: 15, position_usd: 30 },
      protocol_owned_tcy: {
        tcy: 5033920.55,
        price_usd: 0.102,
        value_usd: 513459.9,
        claim_module_tcy: 25559514.52,
        claim_module_rune: 10
      }
    }]
  });

  assert.equal(dashboard.daily[0].protocolOwnedTcy, 5033920.55);
  assert.equal(dashboard.daily[0].protocolOwnedTcyUsd, 513459.9);
  assert.equal(totalPolTrackerValue(dashboard.daily[0]), 513659.9);
  assert.equal(dashboard.currentProtocolOwnedTcy.tcy, 5073958.36);
  assert.equal(dashboard.currentProtocolOwnedTcy.unclaimedClaimerTcy, 20525593.97);
  assert.equal(dashboard.currentProtocolOwnedTcy.moduleAddress, 'thor1ss8rrf3twa20kf9frdyru05dmu2kg9ll2efcyd');
});

test('buildProtocolOwnedTcyChartRows derives consecutive daily TCY additions without fabricating multi-day gap spikes', () => {
  const daily = [
    // Pre-TCY-launch zero days (must NOT drag the chart start back to Feb 2025!)
    { day: '2025-02-01', height: 19600000, protocolOwnedTcy: 0, protocolOwnedTcyPriceUsd: 0, protocolOwnedTcyUsd: 0, protocolOwnedTcyAdded: 0, protocolOwnedTcyPayout: 0, protocolOwnedTcySwapFee: 0 },
    { day: '2025-02-02', height: 19614400, protocolOwnedTcy: 0, protocolOwnedTcyPriceUsd: 0, protocolOwnedTcyUsd: 0, protocolOwnedTcyAdded: 0, protocolOwnedTcyPayout: 0, protocolOwnedTcySwapFee: 0 },
    { day: '2026-09-24', height: 27960000, protocolOwnedTcy: null, protocolOwnedTcyPriceUsd: null, protocolOwnedTcyUsd: null },
    { day: '2026-09-25', height: 27979200, protocolOwnedTcy: 3_580_000, protocolOwnedTcyPriceUsd: 0.10, protocolOwnedTcyUsd: 358_000 },
    { day: '2026-09-26', height: 27993600, protocolOwnedTcy: 3_595_000, protocolOwnedTcyPriceUsd: 0.11, protocolOwnedTcyUsd: 395_450 },
    { day: '2026-09-27', height: 28008000, protocolOwnedTcy: 3_595_000, protocolOwnedTcyPriceUsd: 0.11, protocolOwnedTcyUsd: 395_450 },
    { day: '2026-09-29', height: 28036800, protocolOwnedTcy: 3_630_000, protocolOwnedTcyPriceUsd: 0.12, protocolOwnedTcyUsd: 435_600 },
    { day: '2026-09-30', height: 28051200, protocolOwnedTcy: 3_650_000, protocolOwnedTcyPriceUsd: 0.12, protocolOwnedTcyUsd: 438_000 }
  ];

  const chartRows = buildProtocolOwnedTcyChartRows(daily);
  assert.deepEqual(chartRows.map(r => r.day), ['2026-09-26', '2026-09-27', '2026-09-29', '2026-09-30']);
  assert.equal(chartRows[0].dailyAddedTcy, 15_000);
  assert.equal(Math.round(chartRows[0].dailyAddedUsd), 1650);
  assert.equal(chartRows[1].dailyAddedTcy, 0);
  assert.equal(chartRows[2].dailyAddedTcy, null, 'gap day must not invent a multi-day deposit bar');
  assert.equal(chartRows[2].cumulativeTcy, 3_630_000);
  assert.equal(chartRows[3].dailyAddedTcy, 20_000);

  const summary = summarizeProtocolOwnedTcyFlow(chartRows);
  assert.equal(summary.observedDays, 3);
  assert.equal(summary.windowAddedTcy, 35_000);
  assert.equal(summary.latestAddedTcy, 20_000);
  assert.equal(Math.round(summary.avgDailyAddedTcy), 11667);
});

test('buildProtocolOwnedTcyOption overlays cumulative TCY line over stacked payout and swap-fee bars with standard tooltips and weekly aggregation', () => {
  assert.deepEqual(POL_TRACKER_TCY_FLOW_SERIES.map(s => ({ id: s.id, mark: s.mark })), [
    { id: 'payout', mark: 'bar' },
    { id: 'swap_fee', mark: 'bar' },
    { id: 'cumulative', mark: 'line' }
  ]);

  const rows = [
    {
      day: '2026-12-07',
      dailyAddedTcy: 18_000,
      dailyAddedUsd: 1800,
      payoutTcy: 17_100,
      payoutUsd: 1710,
      swapFeeTcy: 900,
      swapFeeUsd: 90,
      unattributedTcy: 0,
      cumulativeTcy: 4_900_000,
      cumulativeUsd: 490_000,
      priceUsd: 0.10,
      supplySharePercent: 2.333
    },
    {
      day: '2026-12-08',
      dailyAddedTcy: 22_000,
      dailyAddedUsd: 2420,
      payoutTcy: 20_000,
      payoutUsd: 2200,
      swapFeeTcy: 2_000,
      swapFeeUsd: 220,
      unattributedTcy: 0,
      cumulativeTcy: 4_922_000,
      cumulativeUsd: 541_420,
      priceUsd: 0.11,
      supplySharePercent: 2.344
    }
  ];

  const summary = summarizeProtocolOwnedTcyFlow(rows);
  assert.equal(summary.windowPayoutTcy, 37_100);
  assert.equal(summary.windowSwapFeeTcy, 2_900);
  assert.equal(Number(summary.swapFeeSharePercent.toFixed(2)), 7.25);

  const option = buildProtocolOwnedTcyOption(rows, { width: 1000 });
  assert.equal(option.series.length, 3);
  assert.equal(option.series[0].id, 'payout');
  assert.equal(option.series[0].type, 'bar');
  assert.equal(option.series[0].stack, 'tcy_added');
  assert.equal(option.series[0].yAxisIndex, 0);
  assert.equal(option.series[1].id, 'swap_fee');
  assert.equal(option.series[1].type, 'bar');
  assert.equal(option.series[1].stack, 'tcy_added');
  assert.equal(option.series[1].yAxisIndex, 0);
  assert.equal(option.series[2].id, 'cumulative');
  assert.equal(option.series[2].type, 'line');
  assert.equal(option.series[2].yAxisIndex, 1);
  assert.ok(option.series[2].z > option.series[0].z, 'cumulative line must render on top of stacked bars');
  assert.equal(option._spec.series[0].aggregate, 'sum');
  assert.equal(option._spec.series[1].aggregate, 'sum');
  assert.equal(option._spec.series[2].aggregate, 'last');
  assert.equal(option._spec.series[2].rolling, false);
  assert.equal(option._spec.rollingSeries[0].id, 'daily_total');

  const dailyTip = protocolOwnedTcyTooltip(rows[1], []);
  assert.match(dailyTip, /TOTAL ADDED: 22,000 TCY \(\$2,420\)/);
  assert.match(dailyTip, /PAYOUT: 20,000 TCY \(90\.9% · \$2,200\)/);
  assert.match(dailyTip, /SWAP FEES: 2,000 TCY \(9\.1% · \$220\)/);
  assert.match(dailyTip, /CUMULATIVE TCY: 4,922,000 TCY · 2\.34% supply \(\$541,420\)/);

  const weeklyTip = protocolOwnedTcyGroupedTooltip(
    { fromDay: '2026-12-07', throughDay: '2026-12-08', partial: true },
    { rows, grain: 'week', hidden: [] }
  );
  assert.match(weeklyTip, /WEEKLY TOTAL ADDED: 40,000 TCY \(\$4,220\)/);
  assert.match(weeklyTip, /WEEKLY PAYOUT: 37,100 TCY \(92\.8% · \$3,910\)/);
  assert.match(weeklyTip, /WEEKLY SWAP FEES: 2,900 TCY \(7\.2% · \$310\)/);
  assert.match(weeklyTip, /CUMULATIVE TCY: 4,922,000 TCY/);
});
