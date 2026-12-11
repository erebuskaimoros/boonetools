import test from 'node:test';
import assert from 'node:assert/strict';
import {
  aggregateHourlyStatsToDayInterval,
  fetchMidgardAffiliateStatsAdaptive,
  ingestAffiliatesHistory,
  mergeMidgardRouteIntervals,
  parseMidgardAffiliateFeeRows,
  parseMidgardSwapsNetworkRows
} from '../src/shared/affiliates-ingestion.js';
import {
  buildAffiliatesReadModel,
  buildAffiliatesSeries
} from '../src/shared/affiliates.js';
import {
  handleAffiliates,
  handleAffiliatesSeries,
  handleAffiliatesSwaps
} from '../src/handlers/affiliates.js';
import {
  buildAffiliateBucketSwaps,
  clearAffiliateSwapsCache
} from '../src/shared/affiliates-swaps.js';
import {
  AFFILIATES_WS_WRITE_STATUS,
  attachAffiliatesBlockPricing,
  computeAffiliateFeeRuneE8,
  createListenerAffiliateEventWriter,
  extractCorePricingContext,
  isAffiliateFeeConversionMemo,
  normalizeAssetToPoolKey,
  parseAffiliatesBlock,
  parseSwapMemoAffiliateRoute,
  repairAffiliatesWsDayGaps,
  repairAffiliatesWsRolling24hGaps
} from '../src/shared/affiliates-block-events.js';
import {
  refreshAffiliatesReadModelOnly,
  runAffiliatesScheduler
} from '../src/jobs/affiliates.js';
import { getEnabledLiveModels } from '../src/shared/live-events.js';

const DAY_0_TS = Math.floor(Date.parse('2026-12-06T00:00:00Z') / 1000);
const DAY_1_TS = Math.floor(Date.parse('2026-12-08T00:00:00Z') / 1000);
const DAY_2_TS = Math.floor(Date.parse('2026-12-09T00:00:00Z') / 1000);

test('Midgard affiliate parsers normalize swap days, fee rows, and merged route stats+earnings', () => {
  const network = parseMidgardSwapsNetworkRows({
    intervals: [
      { startTime: String(DAY_0_TS), totalVolumeUSD: '100000000', totalFees: '200000000000', totalCount: '120', runePriceUSD: '0.8' }
    ]
  }, '2026-12-09', '2026-12-09T12:00:00Z');
  assert.equal(network.length, 1);
  assert.equal(network[0].day, '2026-12-06');
  assert.equal(network[0].total_volume_usd_e2, '100000000');
  assert.equal(network[0].total_fees_rune_e8, '200000000000');
  assert.equal(network[0].rune_price_usd, 0.8);
  assert.equal(network[0].completed_at, '2026-12-09T12:00:00Z');

  const fees = parseMidgardAffiliateFeeRows({
    intervals: [
      {
        startTime: String(DAY_0_TS),
        thornames: [
          { thorname: 'W1', count: '12', volume: '50000000000', volumeUSD: '40000' },
          { thorname: '', count: '5', volume: '100', volumeUSD: '10' }
        ]
      }
    ]
  }, '2026-12-09', '2026-12-09T12:00:00Z');
  assert.equal(fees.length, 1);
  assert.equal(fees[0].thorname, 'w1');
  assert.equal(fees[0].affiliate_fees_usd_e2, '40000');
  assert.equal(fees[0].completed_at, '2026-12-09T12:00:00Z');

  const runePriceByDay = new Map([['2026-12-06', 0.8], ['2026-12-09', 0.5]]);
  const routes = mergeMidgardRouteIntervals({
    statsIntervals: [
      {
        startTime: String(DAY_0_TS),
        affiliates: [{ affiliate: '-_/T1', count: '15', volumeUSD: '30000000' }]
      }
    ],
    earningsIntervals: [
      {
        startTime: String(DAY_0_TS),
        affiliates: [{ affiliate: '-_/t1', earningsRUNE: '60000000000', earningsUSD: '30000' }]
      }
    ],
    runePriceByDay,
    todayUtc: '2026-12-09',
    nowIso: '2026-12-09T12:00:00Z'
  });

  assert.equal(routes.length, 1);
  assert.equal(routes[0].route_key, '-_/t1');
  assert.equal(routes[0].swap_count, 15);
  assert.equal(routes[0].volume_usd_e2, '30000000');
  assert.equal(routes[0].tc_fees_rune_e8, '60000000000');
  assert.equal(routes[0].completed_at, '2026-12-09T12:00:00Z');
});

test('ingestAffiliatesHistory persists network, fees, and bounded 1-day route windows', async () => {
  const saved = { network: [], fees: [], routes: [], states: [] };
  const fakeMidgard = async (path) => {
    if (path.startsWith('/history/swaps')) {
      return {
        intervals: [
          { startTime: String(DAY_1_TS), totalVolumeUSD: '100000000', totalFees: '200000000000', totalCount: '100', runePriceUSD: '0.8' },
          { startTime: String(DAY_2_TS), totalVolumeUSD: '200000000', totalFees: '400000000000', totalCount: '200', runePriceUSD: '0.5' }
        ]
      };
    }
    if (path.startsWith('/history/affiliate?')) {
      return {
        intervals: [
          { startTime: String(DAY_1_TS), thornames: [{ thorname: 'w1', count: '10', volume: '10000000000', volumeUSD: '8000' }] }
        ]
      };
    }
    if (path.startsWith('/history/affiliate/stats')) {
      const fromTs = Number(new URLSearchParams(path.split('?')[1]).get('from'));
      return [{ startTime: String(fromTs), affiliates: [{ affiliate: 'w1', count: '10', volumeUSD: '10000000' }] }];
    }
    if (path.startsWith('/history/affiliate/earnings')) {
      const fromTs = Number(new URLSearchParams(path.split('?')[1]).get('from'));
      return [{ startTime: String(fromTs), affiliates: [{ affiliate: 'w1', earningsRUNE: '20000000000', earningsUSD: '10000' }] }];
    }
    throw new Error(`Unexpected Midgard path: ${path}`);
  };

  const result = await ingestAffiliatesHistory({}, {
    now: new Date('2026-12-09T12:00:00Z'),
    maxRouteDays: 2,
    historyDays: 7,
    fetchMidgard: fakeMidgard,
    loadCompletedRouteDays: async () => new Set(),
    saveNetwork: async (_c, rows) => { saved.network.push(...rows); return rows.length; },
    saveFees: async (_c, rows) => { saved.fees.push(...rows); return rows.length; },
    saveRoutes: async (_c, rows) => { saved.routes.push(...rows); return rows.length; },
    updateState: async (_c, patch) => { saved.states.push(patch); }
  });

  assert.equal(result.networkDays, 2);
  assert.equal(result.feeRows, 1);
  assert.equal(result.routeDaysUpdated, 2);
  assert.equal(saved.routes.length, 2);
  assert.equal(saved.states.at(-1).lastError, '');
});

test('buildAffiliatesReadModel and buildAffiliatesSeries assemble payloads and hydrate missing route history', async () => {
  const model = await buildAffiliatesReadModel({}, {
    now: new Date('2026-12-09T12:00:00Z'),
    loadRoutes: async () => [
      { day: '2026-12-09', route_key: 'w1', swap_count: 10, volume_usd_e2: 20_000_000, tc_fees_rune_e8: 400e8, rune_price_usd: 0.5 }
    ],
    loadFees: async () => [
      { day: '2026-12-09', thorname: 'w1', fee_swaps: 10, affiliate_fees_rune_e8: 1000e8, affiliate_fees_usd_e2: 50_000 }
    ],
    loadNetwork: async () => [
      { day: '2026-12-09', total_volume_usd: 1_000_000, total_liquidity_fees_usd: 2_000, total_swaps: 100, rune_price_usd: 0.5 }
    ],
    loadState: async () => ({ updated_at: '2026-12-09T11:55:00Z', last_error: null })
  });

  assert.equal(model.stats.brands, 1);
  assert.equal(model.payload.brands[0].id, 'thorwallet');

  let hydrated = false;
  const series = await buildAffiliatesSeries({}, {
    affiliate: 'thorwallet',
    viewMode: 'brand',
    range: 'all'
  }, {
    now: new Date('2026-12-09T12:00:00Z'),
    loadAffiliateRoutes: async () => [],
    loadAffiliateFees: async () => [],
    loadNetwork: async () => [{ day: '2026-12-08', rune_price_usd: 0.8 }, { day: '2026-12-09', rune_price_usd: 0.5 }],
    fetchSingleSeries: async (codes) => {
      hydrated = true;
      assert.ok(codes.includes('w1'));
      return {
        routeRows: [{ day: '2026-12-08', route_key: 'w1', swap_count: 5, volume_usd_e2: 10_000_000, tc_fees_rune_e8: 200e8, rune_price_usd: 0.8 }],
        feeRows: [{ day: '2026-12-08', thorname: 'w1', fee_swaps: 5, affiliate_fees_rune_e8: 500e8, affiliate_fees_usd_e2: 40_000 }]
      };
    }
  });

  assert.equal(hydrated, true);
  assert.equal(series.affiliate, 'thorwallet');
  assert.equal(series.points.length, 2);
  assert.equal(series.points[0].tc_fees_usd, 160);
});

test('HTTP handlers return 503 when warming, 200/304 with ETag, and validate series query params', async () => {
  const warming = await handleAffiliates({}, null, { getReadModel: async () => null });
  assert.equal(warming.status, 503);

  const mockModel = {
    key: 'affiliates:v1',
    schemaVersion: 1,
    generatedAt: '2026-12-09T12:00:00Z',
    publishedAt: '2026-12-09T12:00:00Z',
    sourceUpdatedAt: '2026-12-09T11:55:00Z',
    freshUntil: '2026-12-09T12:20:00Z',
    etag: '"aff-v1"',
    ageSeconds: 12,
    stale: false,
    payload: { brands: [], codes: [], warnings: [] }
  };

  const ok = await handleAffiliates({ headers: {} }, null, { getReadModel: async () => mockModel });
  assert.equal(ok.status, 200);
  const etag = ok.headers.ETag;
  assert.ok(etag);

  const notModified = await handleAffiliates({ headers: { 'if-none-match': etag } }, null, { getReadModel: async () => mockModel });
  assert.equal(notModified.status, 304);

  const badAff = await handleAffiliatesSeries({}, new URL('https://api.boone.tools/affiliates-series?affiliate=bad/code'));
  assert.equal(badAff.status, 400);

  const badRange = await handleAffiliatesSeries({}, new URL('https://api.boone.tools/affiliates-series?affiliate=thorwallet&range=7d'));
  assert.equal(badRange.status, 400);

  const goodSeries = await handleAffiliatesSeries({}, new URL('https://api.boone.tools/affiliates-series?affiliate=thorwallet&mode=brand&range=90d'), {
    buildSeries: async (params) => ({ affiliate: params.affiliate, view_mode: params.viewMode, range: params.range, points: [] })
  });
  assert.equal(goodSeries.status, 200);
  const body = typeof goodSeries.body === 'string' ? JSON.parse(goodSeries.body) : goodSeries.body;
  assert.equal(body.affiliate, 'thorwallet');
});

test('fetchMidgardAffiliateStatsAdaptive automatically chunks heavy codes into 30-day windows', async () => {
  const seen = [];
  const res = await fetchMidgardAffiliateStatsAdaptive(async (path) => {
    seen.push(path);
    return [{ startTime: String(DAY_1_TS), affiliates: [{ affiliate: '-_/t1', count: '10', volumeUSD: '50000' }] }];
  }, 't1', { totalDays: 90, todayUtc: '2026-12-09', chunkDays: 30 });

  assert.equal(res.complete, true);
  assert.equal(seen.length, 3);
  assert.ok(seen.every((p) => p.includes('from=') && p.includes('to=') && p.includes('thorname=t1')));
});

test('aggregateHourlyStatsToDayInterval sums hourly swap counts and BigInt volumeUSD accurately', () => {
  const dayIntervals = aggregateHourlyStatsToDayInterval([
    { affiliates: [{ affiliate: 'STO', count: '10', volumeUSD: '100000' }, { affiliate: '-_/t1', count: '5', volumeUSD: '25000' }] },
    { affiliates: [{ affiliate: 'sto', count: '15', volumeUSD: '250000' }] }
  ], DAY_1_TS);
  assert.equal(dayIntervals.length, 1);
  assert.equal(dayIntervals[0].startTime, String(DAY_1_TS));
  const byKey = new Map(dayIntervals[0].affiliates.map((a) => [a.affiliate, a]));
  assert.deepEqual(byKey.get('sto'), { affiliate: 'sto', count: '25', volumeUSD: '350000' });
  assert.deepEqual(byKey.get('-_/t1'), { affiliate: '-_/t1', count: '5', volumeUSD: '25000' });
});

function evt(type, attrs = {}, { base64 = false } = {}) {
  return {
    type,
    attributes: Object.entries(attrs).map(([key, value]) => ({
      key: base64 ? Buffer.from(String(key)).toString('base64') : String(key),
      value: base64 ? Buffer.from(String(value)).toString('base64') : String(value)
    }))
  };
}

test('WS affiliate memo, asset key, and conversion-memo helpers handle all THORChain formats', () => {
  assert.equal(parseSwapMemoAffiliateRoute('=:BTC.BTC:bc1qxyz:0/1/10:-_/T1:10/50'), '-_/t1');
  assert.equal(parseSwapMemoAffiliateRoute('s:ETH.ETH:0xabc:0:STO:0'), 'sto');
  assert.equal(parseSwapMemoAffiliateRoute('=<:ETH.USDC:0xabc:100:w1:30'), 'w1');
  assert.equal(parseSwapMemoAffiliateRoute('=:ETH.ETH:0xabc:0'), '');
  assert.equal(parseSwapMemoAffiliateRoute('THOR-PREFERRED-ASSET-w1'), '');

  assert.equal(isAffiliateFeeConversionMemo('=:THOR.RUNE:thor1affaddr:0:w1:0'), true);
  assert.equal(isAffiliateFeeConversionMemo('=:BTC.BTC:bc1abc:0:w1:0'), false);
  assert.equal(isAffiliateFeeConversionMemo('=:THOR.RUNE:thor1user:1000:sto:0'), false);

  assert.equal(normalizeAssetToPoolKey('THOR.RUNE'), 'THOR.RUNE');
  assert.equal(normalizeAssetToPoolKey('BTC~BTC'), 'BTC.BTC');
  assert.equal(normalizeAssetToPoolKey('BTC/BTC'), 'BTC.BTC');
  assert.equal(normalizeAssetToPoolKey('ETH-USDC-0XA0B8'), 'ETH.USDC-0XA0B8');
});

test('parseAffiliatesBlock deduplicates double-swap volume, excludes same-block affiliateSwapToRune, and values non-RUNE affiliate fees', () => {
  const payload = {
    block: { header: { height: '29050001', time: '2026-12-09T10:00:00.123456789Z' } },
    result_finalize_block: {
      events: [
        // Simulation frame must be skipped entirely.
        evt('schedule_start'),
        evt('swap', {
          pool: 'BTC.BTC', coin: '999999999 THOR.RUNE', emit_asset: '100 BTC.BTC',
          liquidity_fee_in_rune: '9999', id: 'SIM1', memo: '=:BTC.BTC:bc1sim:0:w1:50'
        }),
        evt('affiliate_fee', {
          tx_id: 'SIM1', thorname: 'w1', asset: 'THOR.RUNE', fee_amount: '999999'
        }),
        evt('schedule_end'),

        // Double-swap BTC -> RUNE -> ETH for composite route -_/t1:
        // Leg 1 input gross RUNE = 9900 + 100 = 10000 RUNE (10000e8).
        // Leg 2 input RUNE = 9900 RUNE, fee = 90 RUNE.
        // Expected: volume counted ONCE = 10000e8, TC fees = 100e8 + 90e8 = 190e8.
        evt('swap', {
          pool: 'BTC.BTC', coin: '10000000 BTC.BTC', emit_asset: '990000000000 THOR.RUNE',
          liquidity_fee_in_rune: '10000000000', id: 'TX_DOUBLE', memo: '=:ETH.ETH:0x1:0:-_/t1:10/40',
          streaming_swap_quantity: '0', streaming_swap_count: '0'
        }),
        evt('swap', {
          pool: 'ETH.ETH', coin: '990000000000 THOR.RUNE', emit_asset: '500000000 ETH.ETH',
          liquidity_fee_in_rune: '9000000000', id: 'TX_DOUBLE', memo: '=:ETH.ETH:0x1:0:-_/t1:10/40',
          streaming_swap_quantity: '0', streaming_swap_count: '0'
        }),

        // Outbound non-RUNE affiliate_fee + its same-block affiliateSwapToRune conversion swap.
        // AdvSwapQueue v2 emits streaming_swap_quantity='1', streaming_swap_count='1' on conversion swaps.
        // The conversion swap must be excluded from user swap volume AND provide exact RUNE output (495e8).
        evt('affiliate_fee', {
          tx_id: 'TX_DOUBLE', thorname: 't1', rune_address: 'thor1t1addr',
          asset: 'ETH.ETH', fee_bps: '40', gross_amount: '500000000', fee_amount: '2000000'
        }, { base64: true }),
        evt('swap', {
          pool: 'ETH.ETH', coin: '2000000 ETH.ETH', emit_asset: '49500000000 THOR.RUNE',
          liquidity_fee_in_rune: '500000000', id: 'TX_DOUBLE',
          memo: '=:THOR.RUNE:thor1t1addr:0:t1:0',
          streaming_swap_quantity: '1', streaming_swap_count: '1'
        }),

        // Direct RUNE affiliate_fee for raw thor1 address (empty thorname falls back to rune_address).
        evt('affiliate_fee', {
          tx_id: 'TX_RAW', thorname: '', rune_address: 'thor1rawaffaddr',
          asset: 'THOR.RUNE', fee_bps: '50', gross_amount: '10000000000', fee_amount: '50000000'
        }),

        // Non-RUNE affiliate_fee with NO same-block conversion swap (priced via pool ratios).
        evt('affiliate_fee', {
          tx_id: 'TX_POOL_PRICED', thorname: 'w1', rune_address: 'thor1w1addr',
          asset: 'BTC~BTC', fee_bps: '30', gross_amount: '10000000', fee_amount: '10000'
        }),

        // Zero-bps swap via sto (must be tracked with route_key='sto' and NOT dropped!).
        evt('swap', {
          pool: 'BTC.BTC', coin: '50000000000 THOR.RUNE', emit_asset: '500000 BTC.BTC',
          liquidity_fee_in_rune: '500000000', id: 'TX_ZERO_BPS', memo: '=:BTC.BTC:bc1u:0:sto:0'
        }),

        // Cross-block conversion candidate (matching NewSwapMemo shape to RUNE with no same-block fee event).
        evt('swap', {
          pool: 'BTC.BTC', coin: '10000 BTC.BTC', emit_asset: '1000000000 THOR.RUNE',
          liquidity_fee_in_rune: '10000000', id: 'TX_PREV_BLOCK', memo: '=:THOR.RUNE:thor1w1addr:0:w1:0'
        }),

        // Stable reserve swap must be skipped.
        evt('swap', {
          pool: 'ETH.USDC-0X1', coin: '100000000 THOR.RUNE', emit_asset: '50000000 ETH.USDC-0X1',
          liquidity_fee_in_rune: '1000000', id: 'TX_STABLE_RES', memo: '=:ETH.USDC:0x1:0:w1:10',
          stable_reserve: 'true'
        })
      ]
    }
  };

  const parsed = parseAffiliatesBlock(payload, 29050001);
  assert.equal(parsed.complete, true);
  assert.equal(parsed.malformedEventCount, 0);
  // 2 double-swap legs + 1 zero-bps swap + 1 cross-block candidate (same-block conversion excluded)
  assert.equal(parsed.swapEventCount, 4);
  assert.equal(parsed.affiliateFeeEventCount, 3);

  const byRoute = new Map(parsed.swaps.map((s) => [`${s.routeKey}::${s.txId}`, s]));
  // Double-swap volume counted ONCE (10000e8), TC fees summed across both legs (190e8).
  const dbl = byRoute.get('-_/t1::TX_DOUBLE');
  assert.ok(dbl);
  assert.equal(dbl.volumeRuneE8, '1000000000000');
  assert.equal(dbl.tcFeesRuneE8, '19000000000');
  assert.equal(dbl.feeConversionCandidate, false);

  const stoSwap = byRoute.get('sto::TX_ZERO_BPS');
  assert.ok(stoSwap);
  assert.equal(stoSwap.volumeRuneE8, '50000000000');
  assert.equal(stoSwap.feeConversionCandidate, false);

  const candidate = byRoute.get('w1::TX_PREV_BLOCK');
  assert.ok(candidate);
  assert.equal(candidate.feeConversionCandidate, true);
  assert.equal(candidate.inputAsset, 'BTC.BTC');
  assert.equal(candidate.inputAmountE8, '10000');

  // Pricing context: RUNE = $1.50 (150_000_000 e8), BTC pool = 100,000 RUNE per 1 BTC.
  const pricing = extractCorePricingContext({
    payload: {
      network: { rune_price_in_tor: '150000000' },
      pools: [{ asset: 'BTC.BTC', balance_rune: '10000000000000', balance_asset: '100000000' }],
      field_meta: { network: { fetched_at: '2026-12-09T10:00:00Z', status: 'ok' } }
    }
  });
  const priced = attachAffiliatesBlockPricing(parsed, pricing);
  assert.equal(priced.runePriceUsdE8, '150000000');

  // Double swap: 10,000 RUNE * $1.50 = $15,000.00 = 1_500_000 cents.
  const pricedDbl = priced.swaps.find((s) => s.txId === 'TX_DOUBLE');
  assert.equal(pricedDbl.volumeUsdE2, '1500000');

  // Same-block matched ETH fee uses exact conversion emit_asset (495 RUNE -> $742.50 = 74250 cents).
  const t1Fee = priced.affiliateFees.find((f) => f.thorname === 't1');
  assert.equal(t1Fee.feeRuneE8, '49500000000');
  assert.equal(t1Fee.feeUsdE2, '74250');

  // Direct RUNE fee with raw thor1 address: 0.5 RUNE -> $0.75 = 75 cents.
  const rawFee = priced.affiliateFees.find((f) => f.thorname === 'thor1rawaffaddr');
  assert.equal(rawFee.feeRuneE8, '50000000');
  assert.equal(rawFee.feeUsdE2, '75');

  // Trade-asset BTC~BTC fee priced via BTC.BTC pool ratio: 0.0001 BTC * 100,000 = 10 RUNE -> $15.00 = 1500 cents.
  const w1Fee = priced.affiliateFees.find((f) => f.thorname === 'w1');
  assert.equal(w1Fee.feeRuneE8, '1000000000');
  assert.equal(w1Fee.feeUsdE2, '1500');
  assert.equal(computeAffiliateFeeRuneE8({ asset: 'UNKNOWN.XYZ', feeAmountE8: '100' }, pricing.poolRatios), null);
});

test('createListenerAffiliateEventWriter persists priced blocks and isolates errors', async () => {
  const saved = [];
  const writer = createListenerAffiliateEventWriter({
    getThorNodeCoreSnapshot: async () => ({
      payload: {
        network: { rune_price_in_tor: '200000000' },
        pools: [],
        field_meta: { network: { fetched_at: '2026-12-09T10:00:00Z', status: 'ok' } }
      }
    }),
    now: () => Date.parse('2026-12-09T10:00:05Z'),
    save: async (_client, blocks) => {
      saved.push(...blocks);
      return { blocksSaved: blocks.length, swapRowsSaved: 0, feeRowsSaved: 0 };
    }
  });

  const emptyBlock = parseAffiliatesBlock({
    block: { header: { height: '29050002', time: '2026-12-09T10:00:06Z' } },
    result_finalize_block: { events: [] }
  }, 29050002);
  const res = await writer.writeBlock(emptyBlock, { client: { query: async () => ({ rows: [] }) } });
  assert.equal(res.persisted, true);
  assert.equal(res.status, AFFILIATES_WS_WRITE_STATUS.COMPLETE_EMPTY);
  assert.equal(res.priced, true);
  assert.equal(saved.length, 1);
  assert.equal(writer.getStats().affiliates_ws_blocks_persisted, 1);

  const failingWriter = createListenerAffiliateEventWriter({
    getThorNodeCoreSnapshot: async () => null,
    save: async () => { throw new Error('disk full'); },
    log: () => {}
  });
  const failed = await failingWriter.writeBlock(emptyBlock, { client: { query: async () => ({ rows: [] }) } });
  assert.equal(failed.persisted, false);
  assert.equal(failed.status, AFFILIATES_WS_WRITE_STATUS.FAILED);
});

test('buildAffiliatesReadModel, buildAffiliatesSeries, and refreshAffiliatesReadModelOnly apply live WS overlay and fail closed on gaps', async () => {
  const wsOverlay = {
    ok: true,
    day: '2026-12-09',
    networkRow: { day: '2026-12-09', total_volume_usd_e2: '50000000', total_fees_rune_e8: '100000000000', total_swaps: 42, rune_price_usd: 1.0, partial: true },
    routeRows: [{ day: '2026-12-09', route_key: 'sto', swap_count: 18, volume_usd_e2: '30000000', tc_fees_rune_e8: '60000000000', rune_price_usd: 1.0, partial: true }],
    feeRows: [{ day: '2026-12-09', thorname: 'w1', fee_count: 4, affiliate_fees_rune_e8: '5000000000', affiliate_fees_usd_e2: '5000', partial: true }],
    live: {
      active: true,
      source: 'thorchain-block-swaps',
      day: '2026-12-09',
      prev_height: 29040000,
      through_height: 29050005,
      through_time: '2026-12-09T12:00:05.000Z',
      blocks_covered: 10005,
      swap_events: 120,
      affiliate_fee_events: 15,
      rune_price_usd: 1.0
    }
  };

  // Today's stale Midgard rows for 2026-12-09 must be replaced cleanly by WS overlay,
  // while yesterday (2026-12-08) stays anchored to Midgard.
  const liveModel = await buildAffiliatesReadModel({}, {
    now: new Date('2026-12-09T12:00:10Z'),
    loadRoutes: async () => [
      { day: '2026-12-08', route_key: 'sto', swap_count: 5, volume_usd_e2: '10000000', tc_fees_rune_e8: '20000000000', rune_price_usd: 0.9 },
      { day: '2026-12-09', route_key: 'sto', swap_count: 1, volume_usd_e2: '1000000', tc_fees_rune_e8: '2000000000', rune_price_usd: 1.0 }
    ],
    loadFees: async () => [],
    loadNetwork: async () => [
      { day: '2026-12-08', total_volume_usd_e2: '20000000', total_fees_rune_e8: '40000000000', total_swaps: 10, rune_price_usd: 0.9 },
      { day: '2026-12-09', total_volume_usd_e2: '2000000', total_fees_rune_e8: '4000000000', total_swaps: 2, rune_price_usd: 1.0 }
    ],
    loadState: async () => ({ updated_at: '2026-12-09T11:45:00Z', last_error: '' }),
    loadWsOverlay: async () => wsOverlay
  });

  assert.equal(liveModel.payload.live.active, true);
  assert.equal(liveModel.payload.live.through_height, 29050005);
  assert.equal(liveModel.payload.live.rolling_24h_active, false);
  assert.ok(liveModel.payload.model_revision.startsWith('aff:h29050005:'));
  assert.equal(liveModel.sourceUpdatedAt, '2026-12-09T12:00:05.000Z');
  // Without a full 24h rolling WS window yet, 24h stays anchored on yesterday's complete UTC day ($100k)
  // while 7d immediately reflects Midgard yesterday ($100k) + live WS today ($300k) = $400k.
  const sto = liveModel.payload.brands.find((b) => b.id === 'thorchain-org');
  assert.equal(sto.period_metrics['24h'].volume_usd, 100000);
  assert.equal(sto.period_metrics['7d'].volume_usd, 400000);

  // When a full contiguous 24h rolling WS window IS proven, 24h ticks live directly from rolling WS!
  const rollingModel = await buildAffiliatesReadModel({}, {
    now: new Date('2026-12-09T12:00:10Z'),
    loadRoutes: async () => [
      { day: '2026-12-08', route_key: 'sto', swap_count: 5, volume_usd_e2: '10000000', tc_fees_rune_e8: '20000000000', rune_price_usd: 0.9 },
      { day: '2026-12-09', route_key: 'sto', swap_count: 1, volume_usd_e2: '1000000', tc_fees_rune_e8: '2000000000', rune_price_usd: 1.0 }
    ],
    loadFees: async () => [],
    loadNetwork: async () => [
      { day: '2026-12-08', total_volume_usd_e2: '20000000', total_fees_rune_e8: '40000000000', total_swaps: 10, rune_price_usd: 0.9 },
      { day: '2026-12-09', total_volume_usd_e2: '2000000', total_fees_rune_e8: '4000000000', total_swaps: 2, rune_price_usd: 1.0 }
    ],
    loadState: async () => ({ updated_at: '2026-12-09T11:45:00Z', last_error: '' }),
    loadWsOverlay: async () => wsOverlay,
    loadRolling24hOverlay: async () => ({
      ok: true,
      windowStart: '2026-12-08T12:00:05.000Z',
      windowEnd: '2026-12-09T12:00:05.000Z',
      networkRow: { day: '2026-12-09', total_volume_usd_e2: '60000000', total_fees_rune_e8: '120000000000', total_swaps: 55, rune_price_usd: 1.0, partial: true },
      routeRows: [{ day: '2026-12-09', route_key: 'sto', swap_count: 22, volume_usd_e2: '35000000', tc_fees_rune_e8: '70000000000', rune_price_usd: 1.0, partial: true }],
      feeRows: []
    })
  });
  assert.equal(rollingModel.payload.live.rolling_24h_active, true);
  assert.equal(rollingModel.payload.brands.find((b) => b.id === 'thorchain-org').period_metrics['24h'].volume_usd, 350000);

  // Fail closed when WS overlay reports a block gap.
  const fallbackModel = await buildAffiliatesReadModel({}, {
    now: new Date('2026-12-09T12:00:10Z'),
    loadRoutes: async () => [{ day: '2026-12-09', route_key: 'sto', swap_count: 1, volume_usd_e2: '1000000', tc_fees_rune_e8: '2000000000', rune_price_usd: 1.0 }],
    loadFees: async () => [],
    loadNetwork: async () => [{ day: '2026-12-09', total_volume_usd_e2: '2000000', total_fees_rune_e8: '4000000000', total_swaps: 2, rune_price_usd: 1.0 }],
    loadState: async () => ({ updated_at: '2026-12-09T11:45:00Z', last_error: '' }),
    loadWsOverlay: async () => ({ ok: false, reason: 'block_gap' })
  });
  assert.equal(fallbackModel.payload.live.active, false);
  assert.equal(fallbackModel.payload.live.reason, 'block_gap');
  assert.equal(fallbackModel.payload.brands[0].period_metrics['24h'].volume_usd, 10000);

  // Series endpoint overlays today's bar from WS as well.
  const liveSeries = await buildAffiliatesSeries({}, {
    affiliate: 'thorchain-org',
    viewMode: 'brand',
    range: '30d',
    hydrateMissing: false
  }, {
    now: new Date('2026-12-09T12:00:10Z'),
    loadAffiliateRoutes: async () => [{ day: '2026-12-09', route_key: 'sto', swap_count: 1, volume_usd_e2: '1000000', tc_fees_rune_e8: '2000000000', rune_price_usd: 1.0 }],
    loadAffiliateFees: async () => [],
    loadNetwork: async () => [{ day: '2026-12-09', rune_price_usd: 1.0 }],
    loadWsOverlay: async () => wsOverlay
  });
  assert.equal(liveSeries.live.active, true);
  assert.equal(liveSeries.points.at(-1).volume_usd, 300000);

  // Live handler tightens Cache-Control to 15s must-revalidate.
  const liveHttp = await handleAffiliates({ headers: {} }, null, {
    getReadModel: async () => ({
      key: 'affiliates:v1',
      schemaVersion: 1,
      generatedAt: '2026-12-09T12:00:10Z',
      publishedAt: '2026-12-09T12:00:10Z',
      sourceUpdatedAt: '2026-12-09T12:00:05Z',
      freshUntil: '2026-12-09T12:20:10Z',
      etag: '"aff-live"',
      ageSeconds: 2,
      stale: false,
      payload: liveModel.payload
    })
  });
  assert.equal(liveHttp.headers['Cache-Control'], 'public, max-age=15, must-revalidate');

  // refreshAffiliatesReadModelOnly & --refresh-read-model-only emit model_ready post-commit without Midgard calls.
  const notifications = [];
  const refreshed = await refreshAffiliatesReadModelOnly({
    lockRunner: async (_key, fn) => fn({}),
    publish: async ({ build }) => ({ ok: true, model: await build() }),
    buildReadModel: async () => liveModel,
    notify: async (_client, msg) => { notifications.push(msg); return { ok: true, notified: true }; }
  });
  assert.equal(refreshed.mode, 'read-model-only');
  assert.equal(refreshed.notified, true);
  assert.equal(notifications.length, 1);
  assert.equal(notifications[0].model, 'affiliates:v1');
  assert.equal(notifications[0].height, 29050005);

  const cliRefresh = await runAffiliatesScheduler({
    argv: ['node', 'run-job.js', 'affiliates', '--refresh-read-model-only'],
    lockRunner: async (_key, fn) => fn({}),
    publish: async ({ build }) => ({ ok: true, model: await build() }),
    buildReadModel: async () => liveModel,
    notify: async () => ({ ok: true, notified: true })
  });
  assert.equal(cliRefresh.mode, 'read-model-only');
  assert.ok(getEnabledLiveModels().includes('affiliates:v1'));
});

test('WS gap repair queries chain_block_headers, repairs day and rolling-24h gaps, and logs failures', async () => {
  const executedSql = [];
  const savedBatches = [];
  const mockClient = {
    query: async (sql) => {
      executedSql.push(sql);
      assert.doesNotMatch(sql, /\bchain_headers\b/, 'must query chain_block_headers, never chain_headers');
      if (sql.includes('as prev_height')) {
        return { rows: [{ prev_height: '29030000', tip_height: '29030002' }] };
      }
      if (sql.includes('generate_series')) {
        return {
          rows: [{
            height: '29030001',
            block_time: new Date('2026-12-10T07:30:00.000Z'),
            block_time_ns: null,
            rune_price_usd_e8: '50000000',
            rune_price_source: 'pool-analysis-block-swaps'
          }]
        };
      }
      return { rows: [] };
    }
  };

  const dayRes = await repairAffiliatesWsDayGaps(mockClient, {
    day: '2026-12-10',
    maxBlocks: 50,
    fetchBlockBatch: async (_client, chunk) => chunk.map((h) => ({
      id: String(h),
      result: {
        height: String(h),
        txs_results: [],
        finalize_block_events: [
          evt('swap', {
            pool: 'BTC.BTC',
            coin: '10000000000 THOR.RUNE',
            emit_asset: '100000 BTC.BTC',
            liquidity_fee_in_rune: '100000000',
            id: 'TX_REPAIRED',
            memo: '=:BTC.BTC:bc1q:0:v7:50'
          }),
          evt('affiliate_fee', {
            tx_id: 'TX_REPAIRED',
            thorname: 'v7',
            rune_address: 'thor1xry00a2y7z6vrcyzcvvcuvfz4udu2f86pmvltn',
            asset: 'THOR.RUNE',
            fee_bps: '50',
            gross_amount: '10000000000',
            fee_amount: '50000000'
          })
        ]
      }
    })),
    getCoreSnapshot: async () => null,
    saveBlocks: async (_client, blocks) => {
      savedBatches.push(...blocks);
    }
  });

  assert.equal(dayRes.ok, true);
  assert.equal(dayRes.repaired, 1);
  assert.equal(dayRes.remaining, 0);
  assert.equal(savedBatches.length, 1);
  assert.equal(savedBatches[0].height, 29030001);
  assert.equal(savedBatches[0].blockTime, '2026-12-10T07:30:00.000Z');
  assert.equal(savedBatches[0].swaps[0].routeKey, 'v7');
  assert.equal(savedBatches[0].swaps[0].volumeUsdE2, '5000');
  assert.equal(savedBatches[0].affiliateFees[0].feeUsdE2, '25');
  assert.ok(executedSql.some((s) => s.includes('chain_block_headers')));

  const rollingRes = await repairAffiliatesWsRolling24hGaps(mockClient, {
    maxBlocks: 50,
    fetchBlockBatch: async (_client, chunk) => chunk.map((h) => ({
      id: String(h),
      result: { height: String(h), txs_results: [], finalize_block_events: [] }
    })),
    getCoreSnapshot: async () => null,
    saveBlocks: async () => {}
  });
  assert.equal(rollingRes.ok, true);
  assert.equal(rollingRes.repaired, 1);

  // --repair-ws runs day repair first, then rolling-24h repair with remaining budget, and logs errors.
  const calls = [];
  const logs = [];
  const repairRun = await runAffiliatesScheduler({
    argv: ['node', 'run-job.js', 'affiliates', '--repair-ws'],
    now: new Date('2026-12-10T12:00:00Z'),
    wsRepairMaxBlocks: 500,
    lockRunner: async (_key, fn) => fn({ query: async () => ({ rows: [] }) }),
    repairWsGaps: async (_client, opts) => {
      calls.push({ stage: 'day', day: opts.day, maxBlocks: opts.maxBlocks });
      return { ok: true, repaired: 74, remaining: 0 };
    },
    repairRollingGaps: async (_client, opts) => {
      calls.push({ stage: 'rolling24h', maxBlocks: opts.maxBlocks });
      return { ok: true, repaired: 120, remaining: 0 };
    },
    publish: async () => ({ ok: true, model: { payload: { model_revision: 'rev-1', live: { active: true, through_height: 29030002 } } } }),
    notify: async () => ({ ok: true, notified: true }),
    log: (msg) => logs.push(msg)
  });
  assert.equal(repairRun.ok, true);
  assert.equal(repairRun.wsRepair.repaired, 194);
  assert.deepEqual(calls, [
    { stage: 'day', day: '2026-12-10', maxBlocks: 500 },
    { stage: 'rolling24h', maxBlocks: 426 }
  ]);
  assert.equal(logs.length, 0);

  const failedRun = await runAffiliatesScheduler({
    argv: ['node', 'run-job.js', 'affiliates', '--repair-ws'],
    now: new Date('2026-12-10T12:00:00Z'),
    lockRunner: async (_key, fn) => fn({ query: async () => ({ rows: [] }) }),
    repairWsGaps: async () => { throw new Error('simulated repair db error'); },
    publish: async () => ({ ok: true, model: { payload: { model_revision: 'rev-2', live: { active: false } } } }),
    notify: async () => ({ ok: true, notified: true }),
    log: (msg) => logs.push(msg)
  });
  assert.equal(failedRun.ok, false);
  assert.match(failedRun.wsRepair.error, /simulated repair db error/);
  assert.equal(logs.length, 1);
});

test('buildAffiliateBucketSwaps uses local WS fast-path, hybrid WS+Midgard, and handleAffiliatesSwaps validates params', async () => {
  clearAffiliateSwapsCache();
  let midgardCalls = 0;

  // Full WS coverage path makes 0 Midgard calls when asset pairs are already present.
  const wsRes = await buildAffiliateBucketSwaps({}, {
    affiliate: 'v7',
    viewMode: 'brand',
    period: 'day',
    start: '2026-12-10'
  }, {
    now: Date.parse('2026-12-10T18:00:00Z'),
    cache: false,
    loadNetwork: async () => [{ day: '2026-12-10', rune_price_usd: 0.5 }],
    loadExpectedSwaps: async () => 2,
    probeWs: async () => ({
      full: true,
      tailStartSec: Date.parse('2026-12-10T00:00:00Z') / 1000,
      throughTime: '2026-12-10T17:59:50.000Z',
      throughHeight: 29040000
    }),
    queryWsSwaps: async () => ({
      scannedSwaps: 2,
      swaps: [
        {
          tx_id: 'TX_BIG',
          timestamp: '2026-12-10T13:25:06.000Z',
          day: '2026-12-10',
          input_asset: 'TRON.USDT-TR7',
          output_asset: 'BTC.BTC',
          volume_usd: 1_825_000,
          tc_fee_usd: 3_650,
          tc_fee_rune: 7_300,
          tc_fee_bps: 20,
          affiliate_fee_usd: 9_125,
          affiliate_fee_rune: 18_250,
          affiliate_fee_bps: 50,
          affiliate_route: 'v7',
          streaming: true,
          source: 'thorchain-block-swaps'
        }
      ]
    }),
    fetchMidgard: async () => {
      midgardCalls += 1;
      return { actions: [] };
    }
  });
  assert.equal(midgardCalls, 0);
  assert.equal(wsRes.source, 'thorchain-block-swaps');
  assert.equal(wsRes.partial, true);
  assert.equal(wsRes.swaps[0].tx_id, 'TX_BIG');

  // Hybrid WS + Midgard week merges and ranks top swaps by TC fee across both sources.
  const hybridRes = await buildAffiliateBucketSwaps({}, {
    affiliate: 'v7',
    viewMode: 'brand',
    period: 'week',
    start: '2026-12-10'
  }, {
    now: Date.parse('2026-12-10T18:00:00Z'),
    cache: false,
    loadNetwork: async () => [
      { day: '2026-12-08', rune_price_usd: 0.5 },
      { day: '2026-12-10', rune_price_usd: 0.5 }
    ],
    loadExpectedSwaps: async () => 2,
    probeWs: async () => ({
      full: false,
      tailStartSec: Date.parse('2026-12-10T00:00:00Z') / 1000,
      throughTime: '2026-12-10T17:59:50.000Z',
      throughHeight: 29040000
    }),
    queryWsSwaps: async () => ({
      scannedSwaps: 1,
      swaps: [{ tx_id: 'TX_TODAY', input_asset: 'BTC.BTC', output_asset: 'ETH.ETH', tc_fee_usd: 200, tc_fee_rune: 400, volume_usd: 100_000, source: 'thorchain-block-swaps' }]
    }),
    fetchMidgard: async () => ({
      meta: {},
      actions: [{
        type: 'swap',
        status: 'success',
        date: String(BigInt(Date.parse('2026-12-08T10:00:00Z')) * 1_000_000n),
        in: [{ txID: 'TX_HIST', coins: [{ asset: 'BTC.BTC', amount: '500000000' }] }],
        out: [{ coins: [{ asset: 'ETH.USDC-0X1', amount: '30000000000000' }] }],
        metadata: {
          swap: {
            affiliateAddress: 'v7',
            affiliateFee: '50',
            inPriceUSD: '60000',
            liquidityFee: '100000000000',
            isStreamingSwap: true
          }
        }
      }]
    })
  });
  assert.equal(hybridRes.source, 'hybrid-ws+midgard');
  assert.deepEqual(hybridRes.swaps.map((s) => s.tx_id), ['TX_HIST', 'TX_TODAY']);
  assert.equal(hybridRes.swaps[0].tc_fee_usd, 500);

  // HTTP handler validates params and sets tighter Cache-Control for partial buckets.
  const badPeriod = await handleAffiliatesSwaps({}, new URL('https://api.boone.tools/affiliates-swaps?affiliate=v7&period=hour&start=2026-12-10'));
  assert.equal(badPeriod.status, 400);
  const missingStart = await handleAffiliatesSwaps({}, new URL('https://api.boone.tools/affiliates-swaps?affiliate=v7&period=day'));
  assert.equal(missingStart.status, 400);

  const okClosed = await handleAffiliatesSwaps({}, new URL('https://api.boone.tools/affiliates-swaps?affiliate=v7&mode=brand&period=day&start=2026-12-03'), {
    buildSwaps: async (params) => ({ ...params, partial: false, partial_scan: false, swaps: [] })
  });
  assert.equal(okClosed.status, 200);
  assert.match(okClosed.headers['Cache-Control'], /max-age=1800/);

  const okPartial = await handleAffiliatesSwaps({}, new URL('https://api.boone.tools/affiliates-swaps?affiliate=v7&mode=brand&period=day&start=2026-12-10'), {
    buildSwaps: async (params) => ({ ...params, partial: true, partial_scan: false, swaps: [] })
  });
  assert.equal(okPartial.status, 200);
  assert.match(okPartial.headers['Cache-Control'], /max-age=15/);
});
