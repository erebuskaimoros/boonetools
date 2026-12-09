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
  handleAffiliatesSeries
} from '../src/handlers/affiliates.js';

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
