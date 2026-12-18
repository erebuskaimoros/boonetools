import test from 'node:test';
import assert from 'node:assert/strict';
import {
  ORIGINAL_RUNE_SUPPLY,
  SUPPLY_CEX_EXCHANGES,
  SUPPLY_CEX_WALLETS,
  aggregateCexBalances,
  buildSupplyObservation,
  e8ToRune
} from '../shared/supply/model.js';
import {
  SUPPLY_CEX_CHART_EXCHANGES,
  SUPPLY_SERIES,
  normalizeSupplyPayload,
  selectSupplyRange,
  summarizeCexFlow,
  summarizeSupplyRangeDeltas,
  supplyCexStackValues,
  supplyStackValues
} from '../src/lib/supply/model.js';
import {
  buildSupplyCexOption,
  buildSupplyCompositionOption
} from '../src/lib/supply/charts.js';

test('buildSupplyObservation computes exact non-overlapping buckets summing to total supply', () => {
  const obs = buildSupplyObservation({
    day: '2026-12-17',
    height: 29_141_859,
    blockTime: '2026-12-17T23:59:55Z',
    runePriceUsd: 0.44,
    totalSupplyRune: 353_732_035,
    maxSupplyRune: 359_623_000,
    reserveRune: 25_120_364,
    bondedRune: 103_886_572,
    pooledRune: 50_095_256,
    treasuryRune: 2_606_827,
    cexByExchange: {
      binance: 48_271_625,
      kucoin: 2_833_026,
      bybit: 2_099_885,
      bitget: 656_248,
      gate: 163_347,
      blofin: 84_200
    },
    systemIncomeBurnedRune: 2_300_736,
    systemIncomeBurnRateBps: 100
  });

  assert.equal(obs.complete, true);
  assert.equal(obs.circulating_rune, 353_732_035 - 25_120_364);
  assert.equal(obs.protocol_locked_rune, 103_886_572 + 50_095_256);
  assert.equal(obs.cex_rune, 48_271_625 + 2_833_026 + 2_099_885 + 656_248 + 163_347 + 84_200);
  assert.equal(obs.burned_from_cap_rune, ORIGINAL_RUNE_SUPPLY - 359_623_000);

  const stackedSum = obs.bonded_rune + obs.pooled_rune + obs.reserve_rune
    + obs.cex_rune + obs.treasury_rune + obs.other_wallets_rune;
  assert.equal(stackedSum, obs.total_supply_rune);
});

test('aggregateCexBalances rolls up multiple wallets per exchange cleanly and preserves unique addresses', () => {
  const uniqueAddresses = new Set(SUPPLY_CEX_WALLETS.map((w) => w.address));
  assert.equal(uniqueAddresses.size, SUPPLY_CEX_WALLETS.length);

  const agg = aggregateCexBalances({
    thor1cqg8pyxnq03d88cl3xfn5wzjkguw5kh9enwte4: 31_644_174,
    thor1lsmt5a8vqqus5fwslx8pyyemgjtg4y6uv3hcn6: 16_627_447,
    thor1a9k6d7q0dq5mmc2en3ezca4q4fuvygtt8czxew: 6_989_742,
    thor16desyyz0u8j8ujzpqtt3uqlny468yh8yjs3gkp: 4_829_555,
    thor1ctpu5ssl0hys60ukglv9pwzmqtys3x9gxwghxm: 1_983_381,
    thor1mtqtupwgjwn397w3dx9fqmqgzrfzq3240frash: 2_099_885
  });

  assert.equal(agg.byExchange.binance, 48_271_621);
  assert.equal(agg.byExchange.kraken, 13_802_678);
  assert.equal(agg.byExchange.bybit, 2_099_885);
  assert.equal(agg.total, 64_174_184);
  assert.equal(Object.keys(agg.byExchange).length, SUPPLY_CEX_EXCHANGES.length);
  assert.equal(e8ToRune('35373203553100000'), 353_732_035.531);
});

test('supply frontend model and ECharts builders produce stacked RUNE and USD series and CEX flow deltas', () => {
  const day1 = buildSupplyObservation({
    day: '2026-11-17',
    height: 28_700_000,
    runePriceUsd: 0.50,
    totalSupplyRune: 354_000_000,
    reserveRune: 25_500_000,
    bondedRune: 103_000_000,
    pooledRune: 49_000_000,
    treasuryRune: 2_500_000,
    cexByExchange: { binance: 50_000_000, bybit: 4_000_000, kucoin: 2_000_000 }
  });
  const day2 = buildSupplyObservation({
    day: '2026-12-17',
    height: 29_141_859,
    runePriceUsd: 0.44,
    totalSupplyRune: 353_700_000,
    reserveRune: 25_100_000,
    bondedRune: 104_000_000,
    pooledRune: 50_000_000,
    treasuryRune: 2_600_000,
    cexByExchange: { binance: 48_000_000, bybit: 2_100_000, kucoin: 2_800_000 }
  });

  const normalized = normalizeSupplyPayload({
    as_of: '2026-12-17T23:59:55Z',
    current: day2,
    daily: [day2, day1]
  });

  assert.deepEqual(normalized.daily.map((r) => r.day), ['2026-11-17', '2026-12-17']);
  assert.equal(selectSupplyRange(normalized.daily, 'all').length, 2);

  const flow = summarizeCexFlow(normalized.daily);
  assert.equal(flow.deltaRune, 52_900_000 - 56_000_000);
  assert.ok(flow.deltaPct < 0);

  const runeStacks = supplyStackValues(normalized.daily, 'rune');
  assert.equal(runeStacks.length, SUPPLY_SERIES.length);
  assert.equal(runeStacks[0][0], 103_000_000);

  const usdStacks = supplyStackValues(normalized.daily, 'usd');
  assert.equal(usdStacks[0][0], 103_000_000 * 0.50);

  const cexStacks = supplyCexStackValues(normalized.daily, 'rune');
  assert.equal(cexStacks.length, SUPPLY_CEX_CHART_EXCHANGES.length);
  assert.equal(cexStacks[0][0], 50_000_000);

  const supplyOption = buildSupplyCompositionOption(normalized.daily, { unit: 'rune' });
  assert.equal(supplyOption.series.length, SUPPLY_SERIES.length);
  assert.ok(supplyOption.series.every((s) => s.stack === 'supply'));
  assert.equal(supplyOption.series[0].lineStyle.color, '#5588cc'); // Bonded = blue
  assert.equal(supplyOption.series[1].lineStyle.color, '#00cc66'); // Pooled = green
  assert.ok(supplyOption.yAxis[0].min > 0 && supplyOption.yAxis[0].min < 103_000_000);

  // Isolating POOLED rescales primary supply chart domain tightly around 49M..50M (non-zero).
  const pooledOnly = buildSupplyCompositionOption(normalized.daily, {
    unit: 'rune',
    hidden: ['bonded', 'reserve', 'cex', 'treasury', 'other_wallets'],
    analysis: {
      grain: 'day',
      hidden: ['bonded', 'reserve', 'cex', 'treasury', 'other_wallets'],
      rolling: [],
      baseSpec: supplyOption._spec,
      historySpec: supplyOption._spec,
      historyRows: normalized.daily
    }
  });
  assert.ok(pooledOnly.yAxis[0].min > 45_000_000 && pooledOnly.yAxis[0].min < 49_000_000);
  assert.ok(pooledOnly.yAxis[0].max > 50_000_000 && pooledOnly.yAxis[0].max < 55_000_000);

  // Range net deltas reflect beginning -> end of visible range for every tracked trend.
  const deltasRune = summarizeSupplyRangeDeltas(normalized.daily, 'rune');
  assert.equal(deltasRune.startDay, '2026-11-17');
  assert.equal(deltasRune.endDay, '2026-12-17');
  assert.equal(deltasRune.items.find((i) => i.id === 'bonded').delta, 1_000_000);
  assert.equal(deltasRune.items.find((i) => i.id === 'pooled').delta, 1_000_000);
  assert.equal(deltasRune.items.find((i) => i.id === 'cex').delta, -3_100_000);
  const deltasUsd = summarizeSupplyRangeDeltas(normalized.daily, 'usd');
  assert.equal(deltasUsd.items.find((i) => i.id === 'pooled').delta, 50_000_000 * 0.44 - 49_000_000 * 0.50);

  const supplyUsdOption = buildSupplyCompositionOption(normalized.daily, { unit: 'usd' });
  assert.equal(supplyUsdOption.yAxis[0].name, 'SUPPLY VALUE · USD');

  const cexOption = buildSupplyCexOption(normalized.daily, { unit: 'rune' });
  assert.equal(cexOption.series.length, SUPPLY_CEX_CHART_EXCHANGES.length);
  assert.ok(cexOption.series.every((s) => s.stack === 'cex'));
  // Dynamic non-zero domain above 0 and strictly below the lowest bottom-layer value (48M).
  assert.ok(cexOption.yAxis[0].min > 40_000_000 && cexOption.yAxis[0].min < 48_000_000);
  assert.ok(cexOption.yAxis[0].max > 56_000_000);

  // Hiding Binance recomputes the dynamic floor (including under TimeSeriesChart analysis mode).
  const cexNoBinance = buildSupplyCexOption(normalized.daily, { unit: 'rune', hidden: ['binance'] });
  assert.ok(cexNoBinance.yAxis[0].min > 1_000_000 && cexNoBinance.yAxis[0].min < 2_000_000);

  const cexAnalysisHidden = buildSupplyCexOption(normalized.daily, {
    unit: 'rune',
    hidden: ['binance'],
    analysis: {
      grain: 'day',
      hidden: ['binance'],
      rolling: [],
      baseSpec: cexOption._spec,
      historySpec: cexOption._spec,
      historyRows: normalized.daily
    }
  });
  assert.ok(cexAnalysisHidden.yAxis[0].min > 1_000_000 && cexAnalysisHidden.yAxis[0].min < 2_000_000);
  assert.ok(cexAnalysisHidden.yAxis[0].max > 6_000_000 && cexAnalysisHidden.yAxis[0].max < 8_000_000);
});
