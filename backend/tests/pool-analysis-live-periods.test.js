import test from 'node:test';
import assert from 'node:assert/strict';
import { buildPoolAnalysisReadModel } from '../src/shared/pool-analysis.js';

test('Pool Analysis period aggregates include the current UTC day instead of stopping yesterday', async () => {
  const now = new Date('2026-09-05T12:00:00Z');
  let aggregationThrough;
  const result = await buildPoolAnalysisReadModel({}, {
    now,
    getCoreSnapshot: async () => ({
      payload: {
        pools: [{ asset: 'BTC.BTC', status: 'Available', balance_rune: '100000000', balance_asset: '100000000' }],
        oracle_prices: { prices: [{ symbol: 'RUNE', price: '1' }] },
        field_meta: { pools: { status: 'fresh' }, oracle_prices: { status: 'fresh' } }
      }
    }),
    loadAggregates: async (_client, through) => { aggregationThrough = through; return []; },
    loadSyncStates: async () => []
  });
  assert.equal(new Date(aggregationThrough).toISOString().slice(0, 10), '2026-09-05');
  assert.equal(result.payload.period.through_day, '2026-09-05');
});

const rolling = await import('../src/shared/pool-analysis-rolling.js');
const asset = 'BTC.BTC';
const cutoff = Date.parse('2026-09-05T12:15:00Z') / 1000;
const amounts = (amount = '9007199254740993') => ({ volume_rune_e8: amount, volume_usd_e2: '100', fees_rune_e8: '3', rune_price_usd: '2' });
const interval = (from, to) => ({ startTime: String(from), endTime: String(to), totalVolume: '9007199254740993', totalVolumeUSD: '100', totalFees: '3', runePriceUSD: '2' });
const fetcher = async (request) => { const url = new URL(request, 'https://midgard.invalid'); return { intervals: [], meta: interval(Number(url.searchParams.get('from')), Number(url.searchParams.get('to'))) }; };
const completed = (day, changes = {}) => ({ day, ...amounts(), partial: false, completed_at: '2026-09-05T00:00:00Z', ...changes });

test('current prefix floors the source watermark to a quarterhour and never requests old boundaries', async () => {
  const calls = [];
  const result = await rolling.fetchPoolAnalysisSnapshot(asset, cutoff + 899, { fetchMidgard: async (route) => { calls.push(route); return fetcher(route); } });
  assert.equal(calls.length, 1);
  assert.equal(result.cutoff, cutoff);
  assert.equal(result.head.interval_start, '2026-09-05T00:00:00.000Z');
  assert.equal(result.head.interval_end, '2026-09-05T12:15:00.000Z');
  assert.doesNotMatch(calls[0], /interval=|count=/);
});

test('unaligned or malformed source bounds are rejected', async () => {
  await assert.rejects(rolling.fetchPoolAnalysisSnapshot(asset, cutoff, {
    fetchMidgard: async () => ({ meta: interval(cutoff - 1, cutoff), intervals: [] })
  }), /bounds/);
});

test('exact rolling quarterhour uses completed-day minus recorded prefix plus current prefix, with bigint totals', async () => {
  const sample = await rolling.fetchPoolAnalysisSnapshot(asset, cutoff, { fetchMidgard: fetcher });
  const daily = [completed('2026-09-04', { fees_rune_e8: '10' })];
  const prefixes = [{ bucket_end: '2026-09-04T12:15:00Z', ...amounts('1'), fees_rune_e8: '2', rune_price_usd: '100000' }];
  const metric = rolling.combinePoolAnalysisSnapshots(sample, daily, prefixes)[0];
  assert.equal(metric.volume_rune_e8, '18014398509481985');
  assert.equal(metric.fees_rune_e8, '11');
  assert.equal(metric.fees_usd, 22 / 1e8, 'remaining starting-day RUNE fees use the completed-day mean price');
  assert.equal(metric.snapshot_ready, true);
  assert.equal(metric.window_mode, 'rolling');
  assert.equal(metric.window_start, '2026-09-04T12:15:00.000Z');
});

test('missing boundary poll falls back to labelled completed days without interpolating a nearby poll', async () => {
  const sample = await rolling.fetchPoolAnalysisSnapshot(asset, cutoff, { fetchMidgard: fetcher });
  const daily = [completed('2026-09-04')];
  const prefixes = [{ bucket_end: '2026-09-04T12:00:00Z', ...amounts() }];
  const metric = rolling.combinePoolAnalysisSnapshots(sample, daily, prefixes)[0];
  assert.equal(metric.volume_rune_e8, '9007199254740993');
  assert.equal(metric.window_mode, 'completed-days');
  assert.equal(metric.snapshot_ready, false);
  assert.equal(metric.window_start, '2026-09-04T00:00:00.000Z');
  assert.equal(metric.window_end, '2026-09-05T00:00:00.000Z');
  assert.equal(rolling.combinePoolAnalysisSnapshots(sample, [], prefixes)[0].volume_rune_e8, null);
});

test('a missed XRP 24h boundary is fetched exactly so the table includes live fees', async () => {
  const { ingestPoolAnalysisHistory } = await import('../src/shared/pool-analysis-ingestion.js');
  const xrp = 'XRP.XRP';
  const liveCutoff = Date.parse('2026-09-17T19:15:00Z') / 1000;
  const boundary = liveCutoff - 86400;
  const snapshots = [
    { bucket_end: '2026-09-16T19:00:00.000Z', volume_rune_e8: '38000000000000', volume_usd_e2: '18000000', fees_rune_e8: '39246216223', rune_price_usd: '0.49' },
    { bucket_end: '2026-09-16T19:30:00.000Z', volume_rune_e8: '40000000000000', volume_usd_e2: '20000000', fees_rune_e8: '39816129197', rune_price_usd: '0.49' }
  ];
  const swapRequests = [];
  let published;
  await ingestPoolAnalysisHistory({}, {
    rolling: true,
    assets: [xrp],
    now: '2026-09-17T19:18:00Z',
    coreSnapshot: null,
    loadPendingDays: async () => [],
    loadCompletedDays: async () => [completed('2026-09-16', {
      volume_rune_e8: '43555344897273', volume_usd_e2: '21413928',
      fees_rune_e8: '44243401899', rune_price_usd: '0.4932330155821272',
      completed_at: '2026-09-17T00:45:23Z'
    })],
    loadBoundarySnapshots: async () => snapshots,
    loadRollingEdges: async () => null,
    saveIntradaySnapshot: async (_client, head) => snapshots.push({
      bucket_end: head.interval_end,
      volume_rune_e8: head.volume_rune_e8,
      volume_usd_e2: head.volume_usd_e2,
      fees_rune_e8: head.fees_rune_e8,
      rune_price_usd: head.rune_price_usd
    }),
    saveRollingSnapshot: async (_client, _asset, periods) => { published = periods; },
    upsert: async (_client, rows) => rows.length,
    updateSyncState: async () => {},
    fetchMidgard: async (route) => {
      if (route === '/health') return { database: true, inSync: true, lastAggregated: { height: 1, timestamp: liveCutoff } };
      swapRequests.push(route);
      const url = new URL(route, 'https://midgard.invalid');
      const from = Number(url.searchParams.get('from'));
      const to = Number(url.searchParams.get('to'));
      assert.equal(url.searchParams.get('pool'), xrp);
      assert.equal(url.searchParams.has('interval'), false);
      assert.equal(url.searchParams.has('count'), false);
      if (to === liveCutoff) return { meta: {
        startTime: String(from), endTime: String(to), totalVolume: '678710530995116',
        totalVolumeUSD: '342884835', totalFees: '854602573066', runePriceUSD: '0.5005047762777458'
      } };
      assert.equal(to, boundary);
      return { meta: {
        startTime: String(from), endTime: String(to), totalVolume: '38938978892801',
        totalVolumeUSD: '19139894', totalFees: '39576896837', runePriceUSD: '0.4868645060115576'
      } };
    }
  });
  assert.equal(swapRequests.length, 2, 'one live prefix and one exact missing boundary');
  assert.equal(snapshots.some((row) => row.bucket_end === '2026-09-16T19:15:00.000Z'), true);
  const metric = published.find((period) => period.period_id === '24h');
  assert.equal(metric.window_mode, 'rolling');
  assert.equal(metric.snapshot_ready, true);
  assert.equal(metric.window_start, '2026-09-16T19:15:00.000Z');
  assert.equal(metric.fees_rune_e8, '859269078128');
  assert.ok(metric.fees_usd > 4200 && metric.fees_usd < 4400);
});

test('boundary lookup loads only exact window boundaries without adjacent samples', async () => {
  const { loadPoolAnalysisBoundarySnapshots } = await import('../src/shared/pool-analysis-store.js');
  let queryParams;
  await loadPoolAnalysisBoundarySnapshots({ query: async (_sql, params) => {
    queryParams = params;
    return { rows: [] };
  } }, asset, cutoff, [{ id: '24h', days: 1 }, { id: '7d', days: 7 }]);
  assert.equal(queryParams[0], asset);
  assert.deepEqual(queryParams[1], [
    '2026-09-04T12:15:00.000Z',
    '2026-08-29T12:15:00.000Z'
  ]);
});

test('midnight uses complete days without zero-length queries or a cross-day cumulative delta', async () => {
  const midnight = Date.parse('2026-09-06T00:00:00Z') / 1000;
  const sample = await rolling.fetchPoolAnalysisSnapshot(asset, midnight, { fetchMidgard: async () => assert.fail('No query at midnight') });
  const metric = rolling.combinePoolAnalysisSnapshots(sample, [completed('2026-09-05')])[0];
  assert.equal(metric.volume_rune_e8, '9007199254740993');
  assert.equal(metric.snapshot_ready, true);
  assert.equal(metric.window_start, '2026-09-05T00:00:00.000Z');
});

test('regressing historical cumulative amounts do not produce negative rolling values', async () => {
  const sample = await rolling.fetchPoolAnalysisSnapshot(asset, cutoff, { fetchMidgard: fetcher });
  const metric = rolling.combinePoolAnalysisSnapshots(sample, [completed('2026-09-04')],
    [{ bucket_end: '2026-09-04T12:15:00Z', ...amounts('9999999999999999999') }])[0];
  assert.equal(metric.window_mode, 'completed-days');
  assert.equal(metric.volume_rune_e8, '9007199254740993');
});

test('HTTP response ages rolling timestamps but does not call labelled completed-day fallbacks stale', async () => {
  const { handlePoolAnalysis } = await import('../src/handlers/pool-analysis.js');
  const getReadModel = async () => ({ stale: false, payload: { period: { mode: 'bucketed' }, pools: [{ asset,
    period_metrics: { '24h': { window_mode: 'rolling', window_end: '2026-09-05T12:00:00Z', stale: false },
      '7d': { window_mode: 'completed-days', window_end: '2026-09-05T00:00:00Z', stale: false } } }] } });
  const response = await handlePoolAnalysis(null, null, { getReadModel, now: '2026-09-05T12:26:00Z' });
  assert.equal(response.body.pools[0].period_metrics['24h'].stale, true);
  assert.equal(response.body.pools[0].period_metrics['7d'].stale, false);
});

test('ingestion recovers a cold 24H boundary once, reuses both durable prefixes, and retains the aggregate on failure', async () => {
  const { ingestPoolAnalysisHistory } = await import('../src/shared/pool-analysis-ingestion.js');
  let watermark = cutoff;
  let saved;
  const snapshots = [];
  let published;
  let calls = 0;
  let error;
  const options = { rolling: true, assets: [asset], now: '2026-09-05T12:40:00Z', healthNow: '2026-09-05T12:40:00Z', coreSnapshot: null,
    loadPendingDays: async () => [], loadCompletedDays: async () => [completed('2026-09-04')], loadBoundarySnapshots: async () => snapshots,
    loadRollingEdges: async (_client, _asset, end) => saved?.cutoff === end ? saved : null,
    saveIntradaySnapshot: async (client, head) => {
      snapshots.push({ ...head, bucket_end: head.interval_end });
      if (Date.parse(head.interval_end) / 1000 === cutoff) saved = { asset, cutoff, head };
    },
    saveRollingSnapshot: async (_client, _asset, periods) => { published = periods; }, markRollingFailure: async (_client, _asset, message) => { error = message; },
    upsert: async (_client, rows) => rows.length, updateSyncState: async () => {},
    fetchSwapHistory: async () => assert.fail('No duplicate live-day query'),
    fetchMidgard: async (route) => {
      if (route === '/health') return { database: true, inSync: true, lastAggregated: { height: 1, timestamp: watermark } };
      calls++;
      if (watermark > cutoff + 899) throw new Error('Upstream unavailable');
      return fetcher(route);
    } };
  await ingestPoolAnalysisHistory({}, options);
  assert.equal(calls, 2, 'one current prefix plus one exact 24H recovery for a cold ledger');
  assert.equal(published.find((period) => period.period_id === '24h').window_mode, 'rolling');
  watermark += 100;
  await ingestPoolAnalysisHistory({}, options);
  assert.equal(calls, 2, 'both durable prefixes are reused on the next poll');
  const previous = published;
  watermark += 900;
  await ingestPoolAnalysisHistory({}, options);
  assert.equal(calls, 3);
  assert.equal(published, previous);
  assert.match(error, /Upstream unavailable/);
});

test('legacy complete-day fallback keeps original totals for valid unsealed daily rows', async () => {
  const { loadPoolAnalysisRollingAggregates } = await import('../src/shared/pool-analysis-store.js');
  const calls = [];
  const client = { query: async (sql, params) => {
    calls.push({ sql, params });
    return sql.includes('from source_observations') ? { rows: [] } : { rows: [{ asset, period_id: '24h', period_days: 1,
      observed_days: 1, volume_rune_e8: '9007199254740993', fees_rune_e8: '3', volume_usd: '1', fees_usd: '0.00000006' }] };
  } };
  const rows = await loadPoolAnalysisRollingAggregates(client, '2026-09-05T12:15:00Z', [{ id: '24h', days: 1 }]);
  assert.equal(rows[0].volume_rune_e8, '9007199254740993');
  assert.equal(rows[0].window_mode, 'completed-days');
  assert.equal(rows[0].snapshot_ready, false);
  assert.equal(rows[0].incomplete, false);
  assert.equal(calls[1].params[0], '2026-09-04');
  assert.doesNotMatch(calls[1].sql, /completed_at/);
});

test('quarter-hour collection needs only one current-day request per pool', async () => {
  let requests = 0;
  await rolling.fetchPoolAnalysisSnapshot(asset, cutoff, {
    fetchMidgard: async (route) => {
      requests++;
      const query = new URL(route, 'https://test.invalid').searchParams;
      return { intervals: [], meta: { startTime: query.get('from'), endTime: query.get('to'),
        totalVolume: '123', totalVolumeUSD: '456', totalFees: '7', runePriceUSD: '1' } };
    }
  });
  assert.equal(requests, 1, 'Persist the existing current-day sample; do not fetch old boundaries');
});

test('Layer 1 exact tailSlices build rolling windows directly without cross-oracle boundary subtraction', async () => {
  const head = {
    asset, day: '2026-09-05', interval_start: '2026-09-05T00:00:00.000Z',
    interval_end: '2026-09-05T12:15:00.000Z', volume_rune_e8: '200000000',
    volume_usd_e2: '100', fees_rune_e8: '2000000', rune_price_usd: '0.5',
    partial: true, source: 'thorchain-block-swaps'
  };
  const tailSlice = {
    asset, day: '2026-09-04', interval_start: '2026-09-04T12:15:00.000Z',
    interval_end: '2026-09-05T00:00:00.000Z', volume_rune_e8: '300000000',
    volume_usd_e2: '150', fees_rune_e8: '3000000', fees_usd: 0.015, rune_price_usd: '0.5',
    partial: true, source: 'thorchain-block-swaps'
  };
  // Even without a recorded boundary prefix, exact tailSlice makes 24H rolling ready.
  const metric = rolling.combinePoolAnalysisSnapshots({ asset, cutoff, head }, [], [], {
    tailSlices: [tailSlice]
  })[0];
  assert.equal(metric.window_mode, 'rolling');
  assert.equal(metric.snapshot_ready, true);
  assert.equal(metric.volume_rune_e8, '500000000');
  assert.equal(metric.volume_usd, 2.5);
  assert.equal(metric.fees_rune_e8, '5000000');
  assert.equal(metric.fees_usd, 0.025);
});

test('Layer 2 cross-oracle USD tail guard prevents false fallbacks while keeping same-oracle USD monotonicity strict', () => {
  const head = {
    asset, day: '2026-09-05', interval_start: '2026-09-05T00:00:00.000Z',
    interval_end: '2026-09-05T12:15:00.000Z', volume_rune_e8: '100000000',
    volume_usd_e2: '50', fees_rune_e8: '1000000', rune_price_usd: '0.5',
    partial: true, source: 'thorchain-block-swaps'
  };
  const sealedMidgardDay = completed('2026-09-04', {
    volume_rune_e8: '1000000000',
    volume_usd_e2: '490', // Midgard USD slightly lower than WS boundary due to oracle drift
    fees_rune_e8: '10000000',
    rune_price_usd: '0.49',
    source: 'liquify-midgard-swaps'
  });

  // Case A: Quiet pool with 0 RUNE traded in tail [12:15, 24:00), but WS prefix USD > Midgard day USD
  const quietWsBoundary = {
    bucket_end: '2026-09-04T12:15:00Z',
    volume_rune_e8: '1000000000',
    volume_usd_e2: '500',
    fees_rune_e8: '10000000',
    rune_price_usd: '0.50',
    source: 'thorchain-block-swaps'
  };
  const quietMetric = rolling.combinePoolAnalysisSnapshots({ asset, cutoff, head }, [sealedMidgardDay], [quietWsBoundary])[0];
  assert.equal(quietMetric.window_mode, 'rolling');
  assert.equal(quietMetric.volume_rune_e8, '100000000');
  assert.equal(quietMetric.volume_usd, 0.5, 'zero-RUNE cross-oracle tail must contribute $0.00 instead of falling back');

  // Case B: Active pool with positive RUNE tail (1 RUNE) where WS boundary USD > Midgard day USD
  const activeWsBoundary = {
    bucket_end: '2026-09-04T12:15:00Z',
    volume_rune_e8: '900000000',
    volume_usd_e2: '495',
    fees_rune_e8: '9000000',
    rune_price_usd: '0.55',
    source: 'thorchain-block-swaps'
  };
  const activeMetric = rolling.combinePoolAnalysisSnapshots({ asset, cutoff, head }, [sealedMidgardDay], [activeWsBoundary])[0];
  assert.equal(activeMetric.window_mode, 'rolling');
  assert.equal(activeMetric.volume_rune_e8, '200000000');
  // Tail = 1 RUNE valued at sealed day's $0.49 = 49 cents + head 50 cents = 99 cents ($0.99)
  assert.equal(activeMetric.volume_usd, 0.99);

  // Case C: Same-oracle USD regression MUST still fail closed into completed-days fallback
  const sameOracleRegressed = { ...quietWsBoundary, source: 'liquify-midgard-swaps' };
  const fallbackMetric = rolling.combinePoolAnalysisSnapshots({ asset, cutoff, head }, [sealedMidgardDay], [sameOracleRegressed])[0];
  assert.equal(fallbackMetric.window_mode, 'completed-days');
  assert.equal(fallbackMetric.snapshot_ready, false);
  assert.equal(fallbackMetric.valuation_basis, 'completed-days');
});

test('B7 parity #1: large trade expiring out of 24h tail on a zero-swap block moves totals and ratios exactly downward', async () => {
  const { parseIsoTimestampNs } = await import('../src/shared/pool-analysis-block-swaps.js');
  const baseCutoff = Date.parse('2026-12-04T19:15:00Z') / 1000;
  const liveHeadTime = '2026-12-04T19:15:30.000Z';
  const liveHeadHeight = 28953485;
  const baseCoverageHeight = 28953480;

  // Base 24h window [2026-12-03T19:15:00Z, 2026-12-04T19:15:00Z):
  // - tailSlice [Dec 3 19:15, Dec 4 00:00): 500 RUNE ($250, 5 RUNE fees / $2.50) at 19:15:10 + 100 RUNE ($50, 1 RUNE fee / $0.50) at 22:00:00
  // - head [Dec 4 00:00, Dec 4 19:15): 400 RUNE ($200, 4 RUNE fees / $2.00)
  // Total base 24h = 1000 RUNE ($500), 10 RUNE fees ($5.00).
  const head = {
    asset,
    day: '2026-12-04',
    interval_start: '2026-12-04T00:00:00.000Z',
    interval_end: '2026-12-04T19:15:00.000Z',
    volume_rune_e8: '40000000000',
    volume_usd_e2: '20000',
    fees_rune_e8: '400000000',
    fees_usd: 2.0,
    fees_usd_e16: '20000000000000000',
    rune_price_usd: '0.5',
    partial: true,
    source: 'thorchain-block-swaps',
    coverage_height: baseCoverageHeight
  };
  const tailSlice = {
    asset,
    day: '2026-12-03',
    interval_start: '2026-12-03T19:15:00.000Z',
    interval_end: '2026-12-04T00:00:00.000Z',
    volume_rune_e8: '60000000000',
    volume_usd_e2: '30000',
    fees_rune_e8: '600000000',
    fees_usd: 3.0,
    fees_usd_e16: '30000000000000000',
    rune_price_usd: '0.5',
    partial: true,
    source: 'thorchain-block-swaps'
  };
  const basePeriods = rolling.combinePoolAnalysisSnapshots(
    { asset, cutoff: baseCutoff, head, coverageHeight: baseCoverageHeight },
    [],
    [],
    { tailSlices: [tailSlice] }
  );
  const base24h = basePeriods.find((p) => p.period_id === '24h');
  assert.equal(base24h.valuation_basis, 'ws-block-swaps');
  assert.equal(base24h.coverage_height, baseCoverageHeight);
  assert.equal(base24h.volume_rune_e8, '100000000000');
  assert.equal(base24h.volume_usd, 500);
  assert.equal(base24h.fees_rune_e8, '1000000000');
  assert.equal(base24h.fees_usd, 5);

  const built = await buildPoolAnalysisReadModel({}, {
    now: '2026-12-04T19:15:32Z',
    getCoreSnapshot: async () => ({
      stale: false,
      sourceUpdatedAt: '2026-12-04T19:15:25Z',
      payload: {
        pools: [{
          asset,
          status: 'Available',
          asset_tor_price: '8000000000000',
          balance_asset: '100000000',
          balance_rune: '100000000000' // 1,000 RUNE one-sided (2,000 RUNE two-sided)
        }],
        oracle_prices: { prices: [{ symbol: 'RUNE', price: '0.5' }] },
        field_meta: {
          pools: { status: 'fresh', fetched_at: '2026-12-04T19:15:25Z' },
          oracle_prices: { status: 'fresh', fetched_at: '2026-12-04T19:15:25Z' }
        }
      }
    }),
    loadAggregates: async () => basePeriods.map((p) => ({
      ...p,
      snapshot_source: 'thorchain-block-swaps+completed-days',
      stale: false,
      refresh_error: ''
    })),
    loadSyncStates: async () => [],
    // Zero-swap live head blocks advancing 30s past baseCutoff!
    loadHeadDelta: async (_client, opts) => {
      assert.equal(opts.coverageHeight, baseCoverageHeight);
      return {
        ok: true,
        coverageHeight: baseCoverageHeight,
        liveHeadHeight,
        liveHeadTime,
        liveHeadTimeNs: parseIsoTimestampNs(liveHeadTime),
        closingRunePriceUsd: '0.5',
        byAsset: new Map(), // ZERO swaps on live head!
        unpricedAssets: new Set()
      };
    },
    // Massive 500 RUNE trade expiring inside [Dec 3 19:15:00Z, Dec 3 19:15:30Z)!
    loadExpiringTail: async (_client, opts) => {
      assert.equal(opts.fromNs, parseIsoTimestampNs('2026-12-03T19:15:00.000Z'));
      assert.equal(opts.toNs, parseIsoTimestampNs('2026-12-03T19:15:30.000Z'));
      return {
        ok: true,
        fromNs: opts.fromNs,
        toNs: opts.toNs,
        byAsset: new Map([[asset, {
          asset,
          volume_rune_e8: '50000000000',
          volume_usd_e2: '25000',
          fees_rune_e8: '500000000',
          fees_usd: 2.5,
          fees_usd_e16: '25000000000000000',
          swap_count: 1
        }]]),
        unpricedAssets: new Set()
      };
    }
  });

  const live24h = built.payload.pools[0].period_metrics['24h'];
  assert.equal(live24h.live_overlay, true);
  assert.equal(live24h.window_start, '2026-12-03T19:15:30.000Z');
  assert.equal(live24h.window_end, liveHeadTime);
  assert.equal(live24h.coverage_height, liveHeadHeight);
  // Exact downward movement: 1000 - 500 + 0 = 500 RUNE ($250), 10 - 5 + 0 = 5 RUNE fees ($2.50)
  assert.equal(live24h.volume_rune_e8, '50000000000');
  assert.equal(live24h.volume_usd, 250);
  assert.equal(live24h.fees_rune_e8, '500000000');
  assert.equal(live24h.fees_usd, 2.5);
  // Ratios recomputed against current two-sided depth (2,000 RUNE):
  assert.equal(live24h.volume_depth_percent, 25); // 500 / 2000 * 100
  assert.equal(live24h.fee_depth_percent, 0.25); // 5 / 2000 * 100
  assert.equal(live24h.fee_volume_percent, 1); // 5 / 500 * 100
  assert.equal(live24h.annualized_fee_rate_percent, 91.25); // (5 * 365) / 2000 * 100
  // S2 timestamped depth/live metadata:
  assert.equal(built.payload.depth_as_of, '2026-12-04T19:15:25.000Z');
  assert.equal(built.payload.live.active, true);
  assert.equal(built.payload.live.through_height, liveHeadHeight);
  assert.equal(built.payload.live.through_time, liveHeadTime);
  assert.equal(built.payload.live.base_cutoff, '2026-12-04T19:15:00.000Z');
  assert.equal(built.payload.model_revision, built.payload.live.model_revision);
});

test('B7 parity #2: mixed valuation basis and negative-drift candidates retain proven base windows with zero negative clamping', async () => {
  const { parseIsoTimestampNs } = await import('../src/shared/pool-analysis-block-swaps.js');
  const baseCutoff = Date.parse('2026-12-04T19:15:00Z') / 1000;
  const liveHeadTime = '2026-12-04T19:15:30.000Z';

  // Build mixed-basis periods:
  // - 24h: WS-valued base whose USD ($100) is smaller than an expiring WS tail ($120) -> MUST NOT clamp to 0!
  // - 7d: Midgard prefix diff (valuation_basis: 'midgard-prefix-diff') -> MUST NOT overlay!
  // - 30d: completed-days fallback (window_mode: 'completed-days') -> MUST NOT overlay!
  const aggregates = [
    {
      asset, period_id: '24h', period_days: 1, observed_days: 1,
      window_mode: 'rolling', snapshot_ready: true, stale: false,
      window_start: '2026-12-03T19:15:00.000Z', window_end: '2026-12-04T19:15:00.000Z',
      exact_start: '2026-12-03T19:15:00.000Z', exact_end: '2026-12-04T19:15:00.000Z',
      snapshot_cutoff: '2026-12-04T19:15:00.000Z',
      volume_rune_e8: '20000000000', volume_usd_e2: '10000', volume_usd: 100,
      fees_rune_e8: '200000000', fees_usd: 1.0,
      coverage_height: 28953480, valuation_basis: 'ws-block-swaps',
      snapshot_source: 'thorchain-block-swaps+completed-days'
    },
    {
      asset, period_id: '7d', period_days: 7, observed_days: 7,
      window_mode: 'rolling', snapshot_ready: true, stale: false,
      window_start: '2026-11-27T19:15:00.000Z', window_end: '2026-12-04T19:15:00.000Z',
      exact_start: '2026-11-27T19:15:00.000Z', exact_end: '2026-12-04T19:15:00.000Z',
      snapshot_cutoff: '2026-12-04T19:15:00.000Z',
      volume_rune_e8: '70000000000', volume_usd_e2: '35000', volume_usd: 350,
      fees_rune_e8: '700000000', fees_usd: 3.5,
      coverage_height: 28953480, valuation_basis: 'midgard-prefix-diff',
      snapshot_source: 'liquify-midgard:exact-swaps+completed-days'
    },
    {
      asset, period_id: '30d', period_days: 30, observed_days: 30,
      window_mode: 'completed-days', snapshot_ready: false, stale: false,
      window_start: '2026-11-04T00:00:00.000Z', window_end: '2026-12-04T00:00:00.000Z',
      exact_start: '2026-11-04T00:00:00.000Z', exact_end: '2026-12-04T00:00:00.000Z',
      snapshot_cutoff: '2026-12-04T19:15:00.000Z',
      volume_rune_e8: '300000000000', volume_usd_e2: '150000', volume_usd: 1500,
      fees_rune_e8: '3000000000', fees_usd: 15,
      coverage_height: null, valuation_basis: 'completed-days',
      snapshot_source: 'liquify-midgard:exact-swaps+completed-days'
    }
  ];

  const tailCalls = [];
  const built = await buildPoolAnalysisReadModel({}, {
    now: '2026-12-04T19:15:32Z',
    getCoreSnapshot: async () => ({
      payload: {
        pools: [{ asset, status: 'Available', balance_rune: '100000000000', balance_asset: '100000000' }],
        oracle_prices: { prices: [{ symbol: 'RUNE', price: '0.5' }] },
        field_meta: { pools: { status: 'fresh', fetched_at: '2026-12-04T19:15:25Z' } }
      }
    }),
    loadAggregates: async () => aggregates,
    loadSyncStates: async () => [],
    loadHeadDelta: async () => ({
      ok: true,
      coverageHeight: 28953480,
      liveHeadHeight: 28953485,
      liveHeadTime,
      liveHeadTimeNs: parseIsoTimestampNs(liveHeadTime),
      byAsset: new Map([[asset, {
        asset, volume_rune_e8: '5000000000', volume_usd_e2: '2500',
        fees_rune_e8: '50000000', fees_usd: 0.25, fees_usd_e16: '2500000000000000'
      }]]),
      unpricedAssets: new Set()
    }),
    loadExpiringTail: async (_client, opts) => {
      tailCalls.push(opts);
      return {
        ok: true,
        fromNs: opts.fromNs,
        toNs: opts.toNs,
        byAsset: new Map([[asset, {
          // Exceeds base USD ($120 > $100) even though adding head ($25) would look positive ($5)!
          asset, volume_rune_e8: '20000000000', volume_usd_e2: '12000',
          fees_rune_e8: '200000000', fees_usd: 1.2, fees_usd_e16: '12000000000000000'
        }]]),
        unpricedAssets: new Set()
      };
    }
  });

  // Only the ws-block-swaps 24h candidate was even queried for tail expiry (7d/30d skipped upfront).
  assert.equal(tailCalls.length, 1);
  const metrics = built.payload.pools[0].period_metrics;
  assert.equal(metrics['24h'].live_overlay, false);
  assert.equal(metrics['24h'].volume_usd, 100, 'negative tail delta must retain proven base, never clamp');
  assert.equal(metrics['24h'].window_end, '2026-12-04T19:15:00.000Z');
  assert.equal(metrics['7d'].live_overlay, false);
  assert.equal(metrics['7d'].volume_usd, 350);
  assert.equal(metrics['30d'].live_overlay, false);
  assert.equal(metrics['30d'].volume_usd, 1500);
  assert.equal(built.payload.live.active, false);
  assert.equal(baseCutoff > 0, true);
});

test('B7 parity #3: missing/incomplete historical tail block degrades cleanly to last proven base window', async () => {
  const { parseIsoTimestampNs } = await import('../src/shared/pool-analysis-block-swaps.js');
  const liveHeadTime = '2026-12-04T19:15:30.000Z';
  const baseAgg = {
    asset, period_id: '24h', period_days: 1, observed_days: 1,
    window_mode: 'rolling', snapshot_ready: true, stale: false,
    window_start: '2026-12-03T19:15:00.000Z', window_end: '2026-12-04T19:15:00.000Z',
    exact_start: '2026-12-03T19:15:00.000Z', exact_end: '2026-12-04T19:15:00.000Z',
    snapshot_cutoff: '2026-12-04T19:15:00.000Z',
    volume_rune_e8: '50000000000', volume_usd_e2: '25000', volume_usd: 250,
    fees_rune_e8: '500000000', fees_usd: 2.5,
    coverage_height: 28953480, valuation_basis: 'ws-block-swaps',
    snapshot_source: 'thorchain-block-swaps+completed-days'
  };

  const built = await buildPoolAnalysisReadModel({}, {
    now: '2026-12-04T19:15:32Z',
    getCoreSnapshot: async () => ({
      payload: {
        pools: [{ asset, status: 'Available', balance_rune: '100000000000', balance_asset: '100000000' }],
        oracle_prices: { prices: [{ symbol: 'RUNE', price: '0.5' }] },
        field_meta: { pools: { status: 'fresh', fetched_at: '2026-12-04T19:15:25Z' } }
      }
    }),
    loadAggregates: async () => [baseAgg],
    loadSyncStates: async () => [],
    loadHeadDelta: async () => ({
      ok: true,
      coverageHeight: 28953480,
      liveHeadHeight: 28953485,
      liveHeadTime,
      liveHeadTimeNs: parseIsoTimestampNs(liveHeadTime),
      byAsset: new Map([[asset, {
        asset, volume_rune_e8: '10000000000', volume_usd_e2: '5000',
        fees_rune_e8: '100000000', fees_usd: 0.5, fees_usd_e16: '5000000000000000'
      }]]),
      unpricedAssets: new Set()
    }),
    loadExpiringTail: async () => ({ ok: false, reason: 'incomplete-tail-blocks' })
  });

  const metric = built.payload.pools[0].period_metrics['24h'];
  assert.equal(metric.live_overlay, false);
  assert.equal(metric.volume_rune_e8, '50000000000');
  assert.equal(metric.volume_usd, 250);
  assert.equal(metric.fees_usd, 2.5);
  assert.equal(metric.window_start, '2026-12-03T19:15:00.000Z');
  assert.equal(metric.window_end, '2026-12-04T19:15:00.000Z');
  assert.equal(built.payload.live.active, false);
});

test('B7 parity #4: UTC midnight rollover honors ws_tail_end and handlePoolAnalysisSeries never mutates sealed days', async () => {
  const { parseIsoTimestampNs } = await import('../src/shared/pool-analysis-block-swaps.js');
  const { handlePoolAnalysis, handlePoolAnalysisSeries } = await import('../src/handlers/pool-analysis.js');

  // 1. Midnight rollover: base cutoff at 23:45:00Z, live head crosses UTC midnight to 00:01:00Z next day!
  // - 24h (all WS, ws_tail_end = 2026-12-04T23:45:00Z) overlays cleanly across midnight.
  // - 7d (Midgard interior day starting 2026-11-28T00:00:00Z, ws_tail_end = 2026-11-28T00:00:00Z) retains base cleanly.
  const rolloverCutoff = Date.parse('2026-12-04T23:45:00Z') / 1000;
  const rolloverLiveHead = '2026-12-05T00:01:00.000Z';
  const head = {
    asset, day: '2026-12-04',
    interval_start: '2026-12-04T00:00:00.000Z', interval_end: '2026-12-04T23:45:00.000Z',
    volume_rune_e8: '80000000000', volume_usd_e2: '40000',
    fees_rune_e8: '800000000', fees_usd: 4.0, fees_usd_e16: '40000000000000000',
    rune_price_usd: '0.5', partial: true, source: 'thorchain-block-swaps', coverage_height: 28955000
  };
  const tail24h = {
    asset, day: '2026-12-03',
    interval_start: '2026-12-03T23:45:00.000Z', interval_end: '2026-12-04T00:00:00.000Z',
    volume_rune_e8: '20000000000', volume_usd_e2: '10000',
    fees_rune_e8: '200000000', fees_usd: 1.0, fees_usd_e16: '10000000000000000',
    rune_price_usd: '0.5', partial: true, source: 'thorchain-block-swaps'
  };
  const tail7d = {
    asset, day: '2026-11-27',
    interval_start: '2026-11-27T23:45:00.000Z', interval_end: '2026-11-28T00:00:00.000Z',
    volume_rune_e8: '20000000000', volume_usd_e2: '10000',
    fees_rune_e8: '200000000', fees_usd: 1.0, fees_usd_e16: '10000000000000000',
    rune_price_usd: '0.5', partial: true, source: 'thorchain-block-swaps'
  };
  const midgardInteriorDays = ['2026-11-28', '2026-11-29', '2026-11-30', '2026-12-01', '2026-12-02', '2026-12-03']
    .map((d) => completed(d, {
      volume_rune_e8: '10000000000', volume_usd_e2: '5000',
      fees_rune_e8: '100000000', rune_price_usd: '0.5', source: 'liquify-midgard-swaps'
    }));
  const combined = rolling.combinePoolAnalysisSnapshots(
    { asset, cutoff: rolloverCutoff, head, coverageHeight: 28955000 },
    midgardInteriorDays,
    [],
    { tailSlices: [tail24h, tail7d] }
  );
  assert.equal(combined.find((p) => p.period_id === '24h').ws_tail_end, '2026-12-04T23:45:00.000Z');
  assert.equal(combined.find((p) => p.period_id === '7d').ws_tail_end, '2026-11-28T00:00:00.000Z');

  const rolloverBuilt = await buildPoolAnalysisReadModel({}, {
    now: '2026-12-05T00:01:02Z',
    getCoreSnapshot: async () => ({
      payload: {
        pools: [{ asset, status: 'Available', balance_rune: '100000000000', balance_asset: '100000000' }],
        oracle_prices: { prices: [{ symbol: 'RUNE', price: '0.5' }] },
        field_meta: { pools: { status: 'fresh', fetched_at: '2026-12-05T00:01:00Z' } }
      }
    }),
    loadAggregates: async () => combined.map((p) => ({
      ...p, snapshot_source: 'thorchain-block-swaps+completed-days', stale: false
    })),
    loadSyncStates: async () => [],
    loadHeadDelta: async () => ({
      ok: true,
      coverageHeight: 28955000,
      liveHeadHeight: 28955160,
      liveHeadTime: rolloverLiveHead,
      liveHeadTimeNs: parseIsoTimestampNs(rolloverLiveHead),
      byAsset: new Map([[asset, {
        asset, volume_rune_e8: '10000000000', volume_usd_e2: '5000',
        fees_rune_e8: '100000000', fees_usd: 0.5, fees_usd_e16: '5000000000000000'
      }]]),
      unpricedAssets: new Set()
    }),
    loadExpiringTail: async (_client, opts) => ({
      ok: true,
      fromNs: opts.fromNs,
      toNs: opts.toNs,
      byAsset: new Map([[asset, {
        asset, volume_rune_e8: '25000000000', volume_usd_e2: '12500',
        fees_rune_e8: '250000000', fees_usd: 1.25, fees_usd_e16: '12500000000000000'
      }]]),
      unpricedAssets: new Set()
    })
  });
  const rolloverMetrics = rolloverBuilt.payload.pools[0].period_metrics;
  assert.equal(rolloverMetrics['24h'].live_overlay, true);
  assert.equal(rolloverMetrics['24h'].volume_usd, 425); // 500 - 125 + 50
  assert.equal(rolloverMetrics['24h'].window_start, '2026-12-04T00:01:00.000Z');
  assert.equal(rolloverMetrics['24h'].window_end, rolloverLiveHead);
  assert.equal(rolloverMetrics['7d'].live_overlay, false, '7d must not subtract WS blocks from Midgard-sealed interior day across midnight');
  assert.equal(rolloverMetrics['7d'].window_end, '2026-12-04T23:45:00.000Z');

  // 2. Summary handler exposes model_revision and max-age <= 15
  const summaryRes = await handlePoolAnalysis(null, null, {
    now: '2026-12-05T00:01:05Z',
    getReadModel: async () => ({
      key: 'pool-analysis:v2',
      schemaVersion: 2,
      generatedAt: '2026-12-05T00:01:02Z',
      sourceUpdatedAt: '2026-12-05T00:01:00Z',
      freshUntil: '2026-12-05T00:21:02Z',
      ageSeconds: 3,
      stale: false,
      payload: rolloverBuilt.payload
    })
  });
  assert.equal(summaryRes.status, 200);
  assert.equal(summaryRes.body.model_revision, rolloverBuilt.payload.model_revision);
  assert.equal(summaryRes.headers['Cache-Control'], 'public, max-age=15, must-revalidate');

  // 3. handlePoolAnalysisSeries: folds ONLY partial WS row against its own cutoff & day end; NEVER mutates sealed days!
  const tailRequests = [];
  const seriesRes = await handlePoolAnalysisSeries(
    null,
    new URL(`https://local/pool-analysis-series?asset=${asset}&range=30d`),
    {
      getReadModel: async () => ({
        key: 'pool-analysis:v2',
        schemaVersion: 2,
        generatedAt: '2026-12-05T00:01:02Z',
        stale: false,
        payload: rolloverBuilt.payload
      }),
      loadSeries: async () => [
        // Sealed day (even if source were WS) -> MUST NOT be touched!
        {
          day: '2026-12-03',
          volume_rune_e8: '100000000000',
          volume_usd_e2: '50000',
          fees_rune_e8: '1000000000',
          rune_price_usd: '0.5',
          interval_start: '2026-12-03T00:00:00.000Z',
          interval_end: '2026-12-04T00:00:00.000Z',
          completed_at: '2026-12-04T00:17:00.000Z',
          partial: false,
          source: 'thorchain-block-swaps'
        },
        // Unsealed WS partial row at 23:45 cutoff -> folds ONLY [23:45, 24:00) of Dec 4!
        {
          day: '2026-12-04',
          volume_rune_e8: '80000000000',
          volume_usd_e2: '40000',
          fees_rune_e8: '800000000',
          rune_price_usd: '0.5',
          interval_start: '2026-12-04T00:00:00.000Z',
          interval_end: '2026-12-04T23:45:00.000Z',
          completed_at: null,
          partial: true,
          source: 'thorchain-block-swaps'
        }
      ],
      loadDailyTail: async (params) => {
        tailRequests.push(params);
        return {
          ok: true,
          throughTime: '2026-12-05T00:00:00.000Z',
          clampedToDayEnd: true,
          volume_rune_e8: '10000000000',
          volume_usd_e2: '5000',
          fees_rune_e8: '100000000',
          fees_usd: 0.5,
          closingRunePriceUsd: '0.5'
        };
      }
    }
  );
  assert.equal(seriesRes.status, 200);
  assert.equal(seriesRes.headers['Cache-Control'], 'public, max-age=30, must-revalidate');
  assert.equal(seriesRes.body.model_revision, rolloverBuilt.payload.model_revision);
  assert.equal(tailRequests.length, 1, 'sealed day must never request or apply a live tail fold');
  assert.equal(tailRequests[0].cutoffIso, '2026-12-04T23:45:00.000Z');
  assert.equal(tailRequests[0].dayEndIso, '2026-12-05T00:00:00.000Z');
  const dec3 = seriesRes.body.points.find((p) => p.day === '2026-12-03');
  const dec4 = seriesRes.body.points.find((p) => p.day === '2026-12-04');
  assert.equal(dec3.volume_usd, 500, 'sealed day remains completely unchanged');
  assert.equal(dec4.volume_usd, 450, 'unsealed partial row folded only its own same-day tail');
  assert.equal(dec4.fees_usd, 4.5);
});
