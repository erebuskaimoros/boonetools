import test from 'node:test';
import assert from 'node:assert/strict';

import {
  applyBurnTrackerHeadPayload,
  BURN_TRACKER_RANGES,
  formatBurnTrackerRate,
  formatBurnTrackerRuneBase,
  normalizeBurnTrackerPayload,
  selectBurnTrackerRange
} from '../src/lib/burn-tracker/model.js';

test('Burn Tracker exposes 30, 90, 180 day, and all-time presets with 90 days as the default selector', () => {
  assert.deepEqual(BURN_TRACKER_RANGES, [
    { id: '30d', label: '30D', days: 30 },
    { id: '90d', label: '90D', days: 90 },
    { id: '180d', label: '180D', days: 180 },
    { id: 'all', label: 'ALL TIME', days: null }
  ]);
  const rows = Array.from({ length: 200 }, (_, index) => ({ day: String(index) }));
  assert.equal(selectBurnTrackerRange(rows).length, 90);
  assert.equal(selectBurnTrackerRange(rows, '30d').length, 30);
  assert.equal(selectBurnTrackerRange(rows, '180d').length, 180);
  assert.equal(selectBurnTrackerRange(rows, 'all').length, 200);
});

test('Burn Tracker normalization preserves missing gaps, partial days, and all-time cumulative values', () => {
  const dashboard = normalizeBurnTrackerPayload({
    summary: {
      total_burned_e8: '201111243896490',
      current_supply_e8: '35402165993252075',
      burn_rate_bps: 500,
      burn_rate_percent: 5
    },
    daily: [
      { day: '2024-09-26', burn_e8: '100000000', cumulative_burn_e8: '100000000', rune_price_usd: '4' },
      { day: '2024-09-27', burn_e8: null, cumulative_burn_e8: null, rune_price_usd: null },
      { day: '2024-09-28', burn_e8: '50000000', cumulative_burn_e8: null, rune_price_usd: '4.2', partial: true }
    ]
  });
  assert.equal(dashboard.totalBurnedBase, '201111243896490');
  assert.equal(dashboard.currentSupplyBase, '35402165993252075');
  assert.equal(dashboard.daily[0].burnedRune, 1);
  assert.equal(dashboard.daily[1].burnedRune, null);
  assert.equal(dashboard.daily[2].partial, true);
  assert.equal(dashboard.daily[2].cumulativeBurnedRune, null);
  assert.equal(formatBurnTrackerRate(dashboard.burnRatePercent), '5.00%');
  assert.equal(formatBurnTrackerRuneBase('100000000'), '1.00');
});

test('Burn Tracker derives daily and all-time anchored cumulative USD burn values', () => {
  const dashboard = normalizeBurnTrackerPayload({
    daily: [
      { day: '2026-08-20', burn_e8: '200000000', cumulative_burn_e8: '200000000', rune_price_usd: '3' },
      { day: '2026-08-21', burn_e8: '100000000', cumulative_burn_e8: '300000000', rune_price_usd: '4' },
      { day: '2026-08-22', burn_e8: '0', cumulative_burn_e8: '300000000', rune_price_usd: null },
      { day: '2026-08-23', burn_e8: '100000000', cumulative_burn_e8: '400000000', rune_price_usd: null },
      { day: '2026-08-24', burn_e8: '100000000', cumulative_burn_e8: '500000000', rune_price_usd: '5' }
    ]
  });
  assert.equal(dashboard.daily[0].burnedUsd, 6);
  assert.equal(dashboard.daily[0].cumulativeBurnedUsd, 6);
  assert.equal(dashboard.daily[1].burnedUsd, 4);
  assert.equal(dashboard.daily[1].cumulativeBurnedUsd, 10);
  assert.equal(dashboard.daily[2].burnedUsd, 0);
  assert.equal(dashboard.daily[2].cumulativeBurnedUsd, 10);
  assert.equal(dashboard.daily[3].burnedUsd, null);
  assert.equal(dashboard.daily[3].cumulativeBurnedUsd, null);
  assert.equal(dashboard.daily[4].burnedUsd, 5);
  assert.equal(dashboard.daily[4].cumulativeBurnedUsd, null);
});

test('Burn Tracker applies each streamed block once and advances its live height', () => {
  const initial = {
    as_of: '2026-08-23T12:00:00Z',
    summary: { total_burned_e8: '100', current_supply_e8: '1000' },
    daily: [{
      day: '2026-08-23',
      burn_e8: '100',
      cumulative_burn_e8: '100',
      partial: true
    }],
    live: { per_block: true, through_height: 9, through_time: '2026-08-23T12:00:00Z' }
  };
  const next = applyBurnTrackerHeadPayload(initial, {
    height: 10,
    time: '2026-08-23T12:00:06Z',
    income_burn_e8: '7'
  });
  assert.equal(next.summary.total_burned_e8, '107');
  assert.equal(next.summary.current_supply_e8, '993');
  assert.equal(next.daily[0].burn_e8, '107');
  assert.equal(next.live.through_height, 10);
  assert.equal(applyBurnTrackerHeadPayload(next, {
    height: 10,
    time: '2026-08-23T12:00:06Z',
    income_burn_e8: '7'
  }), next);
});

test('Burn Tracker midnight UTC rollover carries forward last known decimal RUNE price as estimated (M2)', () => {
  const initial = {
    as_of: '2026-08-23T23:59:54Z',
    summary: { total_burned_e8: '200000000', current_supply_e8: '1000000000' },
    daily: [
      { day: '2026-08-22', burn_e8: '100000000', cumulative_burn_e8: '100000000', rune_price_usd: '3.5' },
      { day: '2026-08-23', burn_e8: '100000000', cumulative_burn_e8: '200000000', rune_price_usd: '4.25', partial: true }
    ],
    live: { per_block: true, through_height: 99, through_time: '2026-08-23T23:59:54Z' }
  };

  const rolled = applyBurnTrackerHeadPayload(initial, {
    height: 100,
    time: '2026-08-24T00:00:02Z',
    income_burn_e8: '200000000'
  });
  const syntheticRow = rolled.daily.find((row) => row.day === '2026-08-24');
  assert.equal(syntheticRow.rune_price_usd, '4.25');
  assert.equal(syntheticRow.price_estimated, true);
  assert.equal(syntheticRow.partial, true);

  // Subsequent block on the same synthetic day preserves the estimated flag & decimal price
  const secondBlock = applyBurnTrackerHeadPayload(rolled, {
    height: 101,
    time: '2026-08-24T00:00:08Z',
    income_burn_e8: '100000000'
  });
  const normalized = normalizeBurnTrackerPayload(secondBlock);
  const today = normalized.daily.find((row) => row.day === '2026-08-24');
  assert.equal(today.runePriceUsd, 4.25);
  assert.equal(today.priceEstimated, true);
  assert.equal(today.burnedUsd, 12.75);
  assert.equal(today.cumulativeBurnedUsd, 3.5 + 4.25 + 12.75);

  // Prior day remains authoritative (not marked estimated)
  const yesterday = normalized.daily.find((row) => row.day === '2026-08-23');
  assert.equal(yesterday.priceEstimated, false);

  // If no prior day has a known price, rollover stays null rather than inventing a price
  const unpriced = applyBurnTrackerHeadPayload({
    ...initial,
    daily: [{ day: '2026-08-23', burn_e8: '100000000', rune_price_usd: null }]
  }, {
    height: 100,
    time: '2026-08-24T00:00:02Z',
    income_burn_e8: '100000000'
  });
  const unpricedRow = normalizeBurnTrackerPayload(unpriced).daily.find((row) => row.day === '2026-08-24');
  assert.equal(unpricedRow.runePriceUsd, null);
  assert.equal(unpricedRow.priceEstimated, false);
  assert.equal(unpricedRow.burnedUsd, null);
});
