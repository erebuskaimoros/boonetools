import test from 'node:test';
import assert from 'node:assert/strict';

import {
  POOL_DISLOCATION_MAX_SOURCE_SKEW_MS,
  POOL_DISLOCATION_MODEL_KEY,
  applyPoolDislocationLiveSpot,
  applyPoolDislocationTradingStatus,
  binanceSymbolsForPools,
  buildObservationRows,
  buildPoolDislocationLiveSpot,
  buildPoolDislocationSeries,
  buildPoolDislocationSummary,
  floorToFiveMinuteBucket,
  normalizeBinanceBookTickers,
  normalizeChainTradingStatus,
  normalizeOraclePrices,
  referenceMappingForAsset
} from '../src/shared/pool-dislocation.js';
import {
  collectPoolDislocationLiveSpot,
  collectPoolDislocationSnapshot,
  loadPoolTradingStatus,
  resolvePoolDislocationCoreOracleFallback,
  resolvePoolDislocationCorePoolFallback,
  retryPoolDislocationSnapshotOperation,
  runPoolDislocationLiveSpot,
  runPoolDislocationScheduler
} from '../src/jobs/pool-dislocation-scheduler.js';
import {
  handlePoolDislocation,
  handlePoolDislocationSeries
} from '../src/handlers/pool-dislocation.js';

const AVAILABLE_POOLS = [
  {
    asset: 'BTC.BTC',
    status: 'Available',
    asset_tor_price: '10100000000',
    balance_asset: '100',
    balance_rune: '200'
  },
  {
    asset: 'ETH.UNKNOWN-0XABC',
    status: 'Available',
    asset_tor_price: '500000000',
    balance_asset: '300',
    balance_rune: '400'
  },
  {
    asset: 'ETH.ETH',
    status: 'Staged',
    asset_tor_price: '200000000000'
  }
];

test('five-minute buckets and reference mappings are exact and auditable', () => {
  assert.equal(floorToFiveMinuteBucket('2026-07-29T12:07:59.999Z'), '2026-07-29T12:05:00.000Z');
  assert.deepEqual(referenceMappingForAsset('btc.btc'), { oracle: 'BTC', binance: 'BTCUSDT' });
  assert.deepEqual(
    referenceMappingForAsset('ETH.WBTC-0X2260FAC5E5542A773AA44FBCFEDF7C193BC2C599'),
    { oracle: 'BTC', binance: 'WBTCUSDT' }
  );
  for (const asset of [
    'AVAX.SOL-0XFE6B19286885A4F7F55ADAD09C3CD1F906D2478F',
    'BSC.BTCB-0X7130D2A12B9BCBFAE4F2634D864A1EE1CE3EAD9C',
    'BSC.ETH-0X2170ED0880AC9A755FD29B2688956BD959F933F8',
    'BSC.USDC-0X8AC76A51CC950D9822D68B83FE1AD97B32CD580D'
  ]) {
    assert.equal(referenceMappingForAsset(asset).binance, null);
  }
  assert.deepEqual(binanceSymbolsForPools([
    { asset: 'ETH.WBTC-0X2260FAC5E5542A773AA44FBCFEDF7C193BC2C599' },
    { asset: 'BSC.BTCB-0X7130D2A12B9BCBFAE4F2634D864A1EE1CE3EAD9C' },
    { asset: 'AVAX.SOL-0XFE6B19286885A4F7F55ADAD09C3CD1F906D2478F' }
  ]), ['WBTCUSDT']);
  assert.deepEqual(referenceMappingForAsset('ETH.UNKNOWN-0XABC'), { oracle: null, binance: null });
  assert.deepEqual(binanceSymbolsForPools(AVAILABLE_POOLS), ['BTCUSDT', 'ETHUSDT']);
});

test('provider payload normalization rejects unusable prices and spreads', () => {
  const oracle = normalizeOraclePrices({ prices: [
    { symbol: 'BTC', price: '100' },
    { symbol: 'BAD', price: '0' }
  ] });
  const binance = normalizeBinanceBookTickers([
    { symbol: 'BTCUSDT', bidPrice: '99', askPrice: '101' },
    { symbol: 'BADUSDT', bidPrice: '3', askPrice: '2' }
  ]);
  assert.equal(oracle.get('BTC'), 100);
  assert.equal(oracle.has('BAD'), false);
  assert.deepEqual(binance.get('BTCUSDT'), { bid: 99, ask: 101, mid: 100 });
  assert.equal(binance.has('BADUSDT'), false);
});

test('chain trading status treats halt, chain pause, and global pause as trading halts', () => {
  const status = normalizeChainTradingStatus([
    { chain: 'BTC', halted: false, global_trading_paused: false, chain_trading_paused: false },
    { chain: 'SOL', halted: true, global_trading_paused: false, chain_trading_paused: true },
    { chain: 'ETH', halted: 'false', global_trading_paused: 'false', chain_trading_paused: 'false' }
  ]);
  assert.deepEqual(status.known_chains, ['BTC', 'ETH', 'SOL']);
  assert.deepEqual(status.halted_chains, ['SOL']);
  assert.equal(status.chains.BTC.trading_halted, false);
  assert.equal(status.chains.SOL.trading_halted, true);

  const global = normalizeChainTradingStatus([
    { chain: 'BTC', global_trading_paused: true },
    { chain: 'ETH', global_trading_paused: false }
  ]);
  assert.deepEqual(global.halted_chains, ['BTC', 'ETH']);
});

test('current chain trading status replaces sampled pool flags without mutating price data', () => {
  const summary = {
    pools: [
      { asset: 'BTC.BTC', chain: 'BTC', latest: { pool_price_usd: 100 }, trading_halted: true },
      { asset: 'SOL.SOL', chain: 'SOL', latest: { pool_price_usd: 50 }, trading_halted: false }
    ]
  };
  const overlaid = applyPoolDislocationTradingStatus(summary, normalizeChainTradingStatus([
    { chain: 'BTC', chain_trading_paused: false },
    { chain: 'SOL', chain_trading_paused: true }
  ]));

  assert.equal(overlaid.pools[0].latest.pool_price_usd, 100);
  assert.equal(overlaid.pools[0].trading_halted, false);
  assert.equal(overlaid.pools[0].trading_status_known, true);
  assert.equal(overlaid.pools[1].trading_halted, true);
  assert.equal(summary.pools[0].trading_halted, true);
});

test('chain trading status is sourced from the canonical durable THORNode snapshot', async () => {
  const inboundAddresses = [{ chain: 'BTC', chain_trading_paused: false }];
  const coreModel = {
    stale: false,
    payload: {
      inbound_addresses: inboundAddresses,
      field_meta: { inbound_addresses: { status: 'fresh' } }
    }
  };
  assert.equal(await loadPoolTradingStatus({
    client: { name: 'client' },
    getThorNodeCoreSnapshot: async (options) => {
      assert.equal(options.cache, false);
      assert.equal(options.allowStale, true);
      return coreModel;
    }
  }), inboundAddresses);
  await assert.rejects(
    loadPoolTradingStatus({
      getThorNodeCoreSnapshot: async () => ({ ...coreModel, stale: true })
    }),
    /unavailable or stale/
  );
});

test('observation rows retain every Available pool and null unaligned references', () => {
  const aligned = buildObservationRows({
    pools: AVAILABLE_POOLS,
    oraclePrices: new Map([
      ['BTC', 100],
      ['USDT', 1]
    ]),
    binanceTickers: new Map([['BTCUSDT', { bid: 99, ask: 101, mid: 100 }]]),
    observedAt: '2026-07-29T12:07:00Z',
    poolObservedAt: '2026-07-29T12:07:01Z',
    oracleObservedAt: '2026-07-29T12:07:02Z',
    binanceObservedAt: '2026-07-29T12:07:03Z'
  });
  assert.equal(aligned.length, 2);
  assert.equal(aligned[0].observedAt, '2026-07-29T12:05:00.000Z');
  assert.equal(aligned[0].poolPriceUsd, 101);
  assert.equal(aligned[0].oraclePriceUsd, 100);
  assert.equal(aligned[0].binancePriceUsd, 100);
  assert.equal(aligned[0].sourceSkewMs, 2000);
  assert.equal(aligned[1].oraclePriceUsd, null);

  const skewed = buildObservationRows({
    pools: AVAILABLE_POOLS.slice(0, 1),
    oraclePrices: new Map([
      ['BTC', 100],
      ['USDT', 1]
    ]),
    binanceTickers: new Map([['BTCUSDT', { bid: 99, ask: 101, mid: 100 }]]),
    observedAt: '2026-07-29T12:05:00Z',
    poolObservedAt: '2026-07-29T12:05:00Z',
    oracleObservedAt: '2026-07-29T12:06:00Z',
    binanceObservedAt: '2026-07-29T12:05:02Z'
  });
  assert.equal(skewed[0].sourceSkewMs, 60_000);
  assert.equal(skewed[0].oraclePriceUsd, null);
  assert.equal(skewed[0].binancePriceUsd, null);
  assert.equal(skewed[0].binancePriceMethod, 'book-ticker-mid-usdt-to-usd-unaligned');
});

test('Binance USDT books are converted to USD before being stored as USD prices', () => {
  const [row] = buildObservationRows({
    pools: AVAILABLE_POOLS.slice(0, 1),
    oraclePrices: new Map([
      ['BTC', 99],
      ['USDT', 0.99]
    ]),
    binanceTickers: new Map([['BTCUSDT', { bid: 99, ask: 101, mid: 100 }]]),
    observedAt: '2026-07-29T12:05:00Z',
    poolObservedAt: '2026-07-29T12:05:01Z',
    oracleObservedAt: '2026-07-29T12:05:02Z',
    binanceObservedAt: '2026-07-29T12:05:03Z'
  });

  assert.equal(row.binanceBidUsd, 98.01);
  assert.equal(row.binanceAskUsd, 99.99);
  assert.equal(row.binancePriceUsd, 99);
  assert.equal(row.binancePriceMethod, 'book-ticker-mid-usdt-to-usd');
});

test('Binance USD legs fail closed without an aligned Oracle USDT conversion', () => {
  const common = {
    pools: AVAILABLE_POOLS.slice(0, 1),
    binanceTickers: new Map([['BTCUSDT', { bid: 99, ask: 101, mid: 100 }]]),
    observedAt: '2026-07-29T12:05:00Z',
    poolObservedAt: '2026-07-29T12:05:01Z',
    binanceObservedAt: '2026-07-29T12:05:03Z'
  };
  const [missing] = buildObservationRows({
    ...common,
    oraclePrices: new Map([['BTC', 99]]),
    oracleObservedAt: '2026-07-29T12:05:02Z'
  });
  const [unaligned] = buildObservationRows({
    ...common,
    oraclePrices: new Map([
      ['BTC', 99],
      ['USDT', 0.99]
    ]),
    oracleObservedAt: '2026-07-29T12:06:02Z'
  });
  const [crossSkewed] = buildObservationRows({
    ...common,
    oraclePrices: new Map([
      ['BTC', 99],
      ['USDT', 0.99]
    ]),
    poolObservedAt: '2026-07-29T12:05:30Z',
    oracleObservedAt: '2026-07-29T12:05:00Z',
    binanceObservedAt: '2026-07-29T12:06:00Z'
  });

  assert.equal(missing.binanceBidUsd, null);
  assert.equal(missing.binanceAskUsd, null);
  assert.equal(missing.binancePriceUsd, null);
  assert.equal(missing.binanceObservedAt, '2026-07-29T12:05:03.000Z');
  assert.equal(missing.binancePriceMethod, 'book-ticker-mid-usdt-to-usd-unavailable');
  assert.equal(unaligned.binancePriceUsd, null);
  assert.equal(unaligned.binancePriceMethod, 'book-ticker-mid-usdt-to-usd-unaligned');
  assert.equal(crossSkewed.sourceSkewMs, 60_000);
  assert.equal(crossSkewed.binancePriceUsd, null);
  assert.equal(crossSkewed.binanceObservedAt, '2026-07-29T12:06:00.000Z');
  assert.equal(crossSkewed.binancePriceMethod, 'book-ticker-mid-usdt-to-usd-unaligned');
});

test('summary uses every five-minute sample for windows and hourly peak-preserving sparklines', () => {
  const rows = [
    ['2026-07-29T08:00:00Z', 100],
    ['2026-07-29T11:05:00Z', 101],
    ['2026-07-29T11:55:00Z', 104],
    ['2026-07-29T12:00:00Z', 102]
  ].map(([observed_at, pool_price_usd]) => ({
    observed_at,
    asset: 'BTC.BTC',
    symbol: 'BTC',
    chain: 'BTC',
    pool_status: 'Available',
    pool_price_usd,
    oracle_symbol: 'BTC',
    oracle_price_usd: 100,
    binance_symbol: 'BTCUSDT',
    binance_price_usd: 100
  }));
  const summary = buildPoolDislocationSummary(rows, {
    asOf: '2026-07-29T12:00:00Z',
    chainTrading: normalizeChainTradingStatus([
      { chain: 'BTC', chain_trading_paused: true }
    ])
  });
  const pool = summary.pools[0];
  assert.equal(summary.schema_version, 4);
  assert.equal(summary.expected_samples, 2017);
  assert.ok(Math.abs(pool.average_abs['1h'] - (7 / 3)) < 1e-9);
  assert.ok(Math.abs(pool.average_abs['4h'] - 1.75) < 1e-9);
  assert.ok(Math.abs(pool.peak_abs_7d - 4) < 1e-9);
  assert.ok(Math.abs(pool.time_outside_hours['1'] - (15 / 60)) < 1e-9);
  assert.equal(pool.sparkline.length, 3);
  assert.ok(Math.abs(pool.sparkline[1].max_abs - 4) < 1e-9);
  assert.equal(pool.trading_halted, true);
  assert.equal(pool.trading_status_known, true);
});

test('summary limits historical groups to the current Available pool set', () => {
  const rows = ['BTC.BTC', 'ETH.ETH'].map((asset) => ({
    observed_at: '2026-07-29T12:00:00Z',
    asset,
    symbol: asset.split('.')[1],
    chain: asset.split('.')[0],
    pool_status: 'Available',
    pool_price_usd: 100,
    sample_origin: 'historical_backfill',
    pool_price_method: 'thornode-asset-tor'
  }));
  const summary = buildPoolDislocationSummary(rows, {
    asOf: '2026-07-29T12:00:00Z',
    currentAssets: ['BTC.BTC']
  });
  assert.deepEqual(summary.pools.map((pool) => pool.asset), ['BTC.BTC']);
  assert.equal(summary.pools[0].samples.backfilled, 1);
  assert.equal(summary.provenance.backfilled_observations, 1);
});

test('selected series returns exact ordered points without interpolation', () => {
  const rows = [{
    observed_at: '2026-07-29T12:00:00Z',
    asset: 'BTC.BTC',
    symbol: 'BTC',
    chain: 'BTC',
    pool_price_usd: 101,
    oracle_symbol: 'BTC',
    oracle_price_usd: null,
    binance_symbol: 'BTCUSDT',
    binance_price_usd: 100
  }];
  const series = buildPoolDislocationSeries(rows, { asset: 'BTC.BTC' });
  assert.equal(series.points.length, 1);
  assert.equal(series.points[0].oracle_dislocation, null);
  assert.ok(Math.abs(series.points[0].binance_dislocation - 1) < 1e-9);
});

test('collector degrades a failed reference source while preserving pool observations', async () => {
  const times = [
    new Date('2026-07-29T12:07:01Z'),
    new Date('2026-07-29T12:07:02Z'),
    new Date('2026-07-29T12:07:03Z'),
    new Date('2026-07-29T12:07:04Z')
  ];
  const snapshot = await collectPoolDislocationSnapshot({
    now: () => times.shift() || new Date('2026-07-29T12:07:04Z'),
    fetchPools: async () => AVAILABLE_POOLS,
    fetchOracle: async () => { throw new Error('oracle offline'); },
    fetchBinance: async () => [{ symbol: 'BTCUSDT', bidPrice: '99', askPrice: '101' }],
    fetchInboundAddresses: async () => [
      { chain: 'BTC', halted: false, global_trading_paused: false, chain_trading_paused: false }
    ]
  });
  assert.equal(snapshot.observedAt, '2026-07-29T12:05:00.000Z');
  assert.equal(snapshot.sources.oracle.status, 'error');
  assert.equal(snapshot.rows[0].oraclePriceUsd, null);
  assert.equal(snapshot.rows[0].binancePriceUsd, null);
  assert.equal(
    snapshot.rows[0].binancePriceMethod,
    'book-ticker-mid-usdt-to-usd-unavailable'
  );
  assert.equal(snapshot.sources.trading.status, 'fresh');
  assert.equal(snapshot.sources.trading.provider, 'thornode-core-snapshot');
  assert.deepEqual(snapshot.chainTrading.halted_chains, []);
  assert.match(snapshot.warnings[0], /oracle offline/);
});

test('reference snapshots retry transient failures outside a shared cooldown', async () => {
  const oracleContexts = [];
  const binanceContexts = [];
  const snapshot = await collectPoolDislocationSnapshot({
    now: () => new Date('2026-07-29T12:05:02Z'),
    snapshotRetryAttempts: 2,
    snapshotRetryBaseDelayMs: 0,
    snapshotRetrySleep: async () => {},
    fetchPools: async () => AVAILABLE_POOLS,
    fetchOracle: async (context) => {
      oracleContexts.push(context);
      if (!context.bypassSharedCooldown) throw new TypeError('fetch failed');
      return { prices: [
        { symbol: 'BTC', price: '100' },
        { symbol: 'USDT', price: '1' }
      ] };
    },
    fetchBinance: async (context) => {
      binanceContexts.push(context);
      if (!context.bypassSharedCooldown) throw new TypeError('fetch failed');
      return [{ symbol: 'BTCUSDT', bidPrice: '99', askPrice: '101' }];
    },
    fetchInboundAddresses: async () => []
  });

  assert.deepEqual(oracleContexts.map(({ bypassSharedCooldown }) => bypassSharedCooldown), [false, true]);
  assert.deepEqual(binanceContexts.map(({ bypassSharedCooldown }) => bypassSharedCooldown), [false, true]);
  assert.equal(snapshot.sources.oracle.status, 'fresh');
  assert.equal(snapshot.sources.binance.status, 'fresh');
  assert.equal(snapshot.rows[0].oraclePriceUsd, 100);
  assert.equal(snapshot.rows[0].binancePriceUsd, 100);
});

test('required pool snapshots retry transient failures outside a shared cooldown', async () => {
  const contexts = [];
  const delays = [];
  const result = await retryPoolDislocationSnapshotOperation(async (context) => {
    contexts.push(context);
    if (context.attempt < 3) throw new TypeError('fetch failed');
    return AVAILABLE_POOLS;
  }, {
    attempts: 3,
    baseDelayMs: 25,
    sleep: async (delayMs) => delays.push(delayMs)
  });
  assert.equal(result, AVAILABLE_POOLS);
  assert.deepEqual(contexts, [
    { attempt: 1, bypassSharedCooldown: false },
    { attempt: 2, bypassSharedCooldown: true },
    { attempt: 3, bypassSharedCooldown: true }
  ]);
  assert.deepEqual(delays, [25, 50]);
});

test('core pool fallback accepts only fresh independently persisted snapshots', () => {
  const snapshot = {
    payload: {
      pools: AVAILABLE_POOLS,
      field_meta: { pools: { fetched_at: '2026-07-29T12:04:00Z' } }
    }
  };
  assert.deepEqual(resolvePoolDislocationCorePoolFallback(snapshot, {
    observedAt: '2026-07-29T12:05:00Z',
    maxAgeMs: 90_000
  }), {
    pools: AVAILABLE_POOLS,
    observedAt: '2026-07-29T12:04:00.000Z',
    ageMs: 60_000
  });
  assert.equal(resolvePoolDislocationCorePoolFallback(snapshot, {
    observedAt: '2026-07-29T12:05:31Z',
    maxAgeMs: 90_000
  }), null);
});

test('collector writes a provenance-labelled bucket from the durable core fallback', async () => {
  const attempts = [];
  const snapshot = await collectPoolDislocationSnapshot({
    now: () => new Date('2026-07-29T12:05:02Z'),
    snapshotRetryAttempts: 2,
    snapshotRetryBaseDelayMs: 0,
    snapshotRetrySleep: async () => {},
    fetchPools: async (context) => {
      attempts.push(context);
      throw new TypeError('fetch failed');
    },
    getThorNodeCoreSnapshot: async () => ({
      payload: {
        pools: AVAILABLE_POOLS,
        field_meta: { pools: { fetched_at: '2026-07-29T12:04:50Z' } }
      }
    }),
    fetchOracle: async () => ({ prices: [
      { symbol: 'BTC', price: '100' },
      { symbol: 'USDT', price: '1' }
    ] }),
    fetchBinance: async () => [{ symbol: 'BTCUSDT', bidPrice: '99', askPrice: '101' }],
    fetchInboundAddresses: async () => []
  });
  assert.deepEqual(attempts.map(({ bypassSharedCooldown }) => bypassSharedCooldown), [false, true]);
  assert.equal(snapshot.sources.pool.status, 'cached');
  assert.equal(snapshot.sources.pool.provider, 'thornode-core-snapshot');
  assert.equal(snapshot.sources.pool.age_ms, 12_000);
  assert.equal(snapshot.rows[0].poolPriceMethod, 'thornode-core-snapshot');
  assert.equal(snapshot.rows[0].oraclePriceUsd, 100);
  assert.equal(snapshot.rows[0].binancePriceUsd, 100);
  assert.match(snapshot.warnings[0], /pool: fetch failed/);
});

test('scheduler owns one isolated lock and publishes the resulting read model', async () => {
  let lockKey = '';
  let publishOptions;
  const result = await runPoolDislocationScheduler({
    lockRunner: async (key, callback) => {
      lockKey = key;
      return callback({ name: 'client' });
    },
    publish: async (options) => {
      publishOptions = options;
      const built = await options.build();
      return { ok: true, runId: '4', model: { key: options.modelKey, ...built } };
    },
    collect: async () => ({
      observedAt: '2026-07-29T12:05:00Z',
      rows: [{ asset: 'BTC.BTC' }],
      sources: {},
      warnings: []
    }),
    persist: async () => {},
    loadWindow: async () => []
  });
  assert.equal(lockKey, 'boonetools:pool-dislocation');
  assert.equal(publishOptions.modelKey, POOL_DISLOCATION_MODEL_KEY);
  assert.equal(result.ok, true);
});

test('public handlers are provider-free and the series query is bounded', async () => {
  const model = {
    key: POOL_DISLOCATION_MODEL_KEY,
    payload: {
      as_of: '2026-07-29T12:05:00Z',
      pools: [
        { asset: 'BTC.BTC', chain: 'BTC', trading_halted: true, trading_status_known: true },
        { asset: 'SOL.SOL', chain: 'SOL', trading_halted: false, trading_status_known: false }
      ],
      sources: {
        trading: { status: 'error', error: 'sampled trading state failed' }
      },
      warnings: ['oracle: unavailable', 'trading: sampled trading state failed']
    },
    etag: '"summary"',
    generatedAt: '2026-07-29T12:05:00Z',
    sourceUpdatedAt: '2026-07-29T12:05:00Z',
    freshUntil: '2026-07-29T12:20:00Z',
    ageSeconds: 3,
    stale: false
  };
  const summaryResponse = await handlePoolDislocation({ headers: {} }, null, {
    getReadModel: async () => model,
    getThorNodeCoreSnapshot: async (options) => {
      assert.equal(options.allowStale, true);
      return {
        stale: false,
        etag: '"core"',
        payload: {
          inbound_addresses: [
            { chain: 'BTC', chain_trading_paused: false },
            { chain: 'SOL', chain_trading_paused: true }
          ],
          mimir: { L1SLIPMINBPS: 10 },
          field_meta: {
            inbound_addresses: {
              status: 'fresh',
              fetched_at: '2026-07-29T12:06:00Z'
            },
            mimir: {
              status: 'fresh',
              fetched_at: '2026-07-29T12:06:30Z'
            }
          }
        }
      };
    }
  });
  assert.equal(summaryResponse.status, 200);
  assert.equal(summaryResponse.body.as_of, model.payload.as_of);
  assert.deepEqual(summaryResponse.body.chain_trading.halted_chains, ['SOL']);
  assert.equal(summaryResponse.body.pools[0].trading_halted, false);
  assert.equal(summaryResponse.body.pools[0].trading_status_known, true);
  assert.equal(summaryResponse.body.pools[1].trading_halted, true);
  assert.equal(summaryResponse.body.sources.trading.status, 'fresh');
  assert.equal(summaryResponse.body.sources.trading.observed_at, '2026-07-29T12:06:00Z');
  assert.equal(summaryResponse.body.l1_slip_min_bps, 10);
  assert.equal(summaryResponse.body.sources.mimir.status, 'fresh');
  assert.equal(summaryResponse.body.sources.mimir.observed_at, '2026-07-29T12:06:30Z');
  assert.deepEqual(summaryResponse.body.warnings, ['oracle: unavailable']);
  assert.notEqual(summaryResponse.headers.ETag, model.etag);

  let sql = '';
  let params;
  const seriesResponse = await handlePoolDislocationSeries(
    { headers: {} },
    new URL('http://localhost/pool-dislocation-series?asset=btc.btc'),
    {
      getReadModel: async () => model,
      query: async (statement, values) => {
        sql = statement;
        params = values;
        return { rows: [] };
      }
    }
  );
  assert.equal(seriesResponse.status, 200);
  assert.match(sql, /interval '7 days'/);
  assert.match(sql, /limit 2017/i);
  assert.deepEqual(params, ['BTC.BTC', model.payload.as_of]);

  const missing = await handlePoolDislocationSeries(
    { headers: {} },
    new URL('http://localhost/pool-dislocation-series?asset=ETH.ETH'),
    { getReadModel: async () => model, query: async () => assert.fail('must not query') }
  );
  assert.equal(missing.status, 404);
});

test('summary retains recent trading state through a failed refresh and expires it safely', async () => {
  const model = {
    key: POOL_DISLOCATION_MODEL_KEY,
    payload: {
      as_of: '2026-07-29T12:05:00Z',
      pools: [{
        asset: 'SOL.SOL',
        chain: 'SOL',
        trading_halted: true,
        trading_status_known: true
      }],
      chain_trading: normalizeChainTradingStatus([{ chain: 'SOL', chain_trading_paused: true }]),
      sources: { trading: { status: 'fresh' } },
      warnings: []
    },
    etag: '"summary"',
    generatedAt: '2026-07-29T12:05:00Z',
    sourceUpdatedAt: '2026-07-29T12:05:00Z',
    freshUntil: '2026-07-29T12:20:00Z',
    ageSeconds: 3,
    stale: false
  };
  const staleCore = {
    stale: true,
    payload: {
      inbound_addresses: [{ chain: 'SOL', chain_trading_paused: true }],
      field_meta: {
        inbound_addresses: {
          status: 'reused',
          fetched_at: '2026-07-29T12:05:30Z'
        }
      }
    }
  };
  const response = await handlePoolDislocation({ headers: {} }, null, {
    getReadModel: async () => model,
    getThorNodeCoreSnapshot: async () => staleCore,
    now: () => new Date('2026-07-29T12:06:00Z')
  });

  assert.equal(response.status, 200);
  assert.equal(response.body.pools[0].trading_halted, true);
  assert.equal(response.body.pools[0].trading_status_known, true);
  assert.equal(response.body.sources.trading.status, 'cached');
  assert.equal(response.body.sources.trading.observed_at, '2026-07-29T12:05:30Z');
  assert.equal(response.body.sources.trading.age_ms, 30_000);
  assert.match(response.body.warnings[0], /retaining last known trading state/);
  assert.equal(response.body.l1_slip_min_bps, null);
  assert.equal(response.body.sources.mimir.status, 'error');
  assert.match(response.body.warnings[1], /Current THORNode L1SlipMinBps state is unavailable or stale/);
  assert.match(response.headers['Cache-Control'], /max-age=15/);

  const expired = await handlePoolDislocation({ headers: {} }, null, {
    getReadModel: async () => model,
    getThorNodeCoreSnapshot: async () => staleCore,
    now: () => new Date('2026-07-29T12:21:00Z')
  });
  assert.equal(expired.body.pools[0].trading_halted, false);
  assert.equal(expired.body.pools[0].trading_status_known, false);
  assert.equal(expired.body.sources.trading.status, 'error');
  assert.match(expired.body.warnings[0], /unavailable or stale/);
});

test('live_spot publishes only when all three individual sources are fresh, usable, and aligned within 30s', () => {
  const oraclePrices = new Map([
    ['BTC', 100],
    ['USDT', 1]
  ]);
  const binanceTickers = new Map([
    ['BTCUSDT', { bid: 99, ask: 101, mid: 100 }]
  ]);

  const aligned = buildPoolDislocationLiveSpot({
    pools: AVAILABLE_POOLS,
    oraclePrices,
    binanceTickers,
    poolsObservedAt: '2026-07-29T12:07:01.000Z',
    oracleObservedAt: '2026-07-29T12:07:04.000Z',
    binanceObservedAt: '2026-07-29T12:07:06.000Z',
    sources: {
      pool: { status: 'fresh', observed_at: '2026-07-29T12:07:01.000Z' },
      oracle: { status: 'fresh', observed_at: '2026-07-29T12:07:04.000Z' },
      binance: { status: 'fresh', observed_at: '2026-07-29T12:07:06.000Z' }
    }
  });
  assert.ok(aligned);
  assert.equal(aligned.as_of, '2026-07-29T12:07:06.000Z');
  assert.equal(aligned.pools_observed_at, '2026-07-29T12:07:01.000Z');
  assert.equal(aligned.oracle_observed_at, '2026-07-29T12:07:04.000Z');
  assert.equal(aligned.binance_observed_at, '2026-07-29T12:07:06.000Z');
  assert.equal(aligned.max_skew_ms, 5_000);
  assert.equal(aligned.pools.length, 2);
  assert.equal(aligned.pools[0].asset, 'BTC.BTC');
  assert.equal(aligned.pools[0].sample_origin, 'live_spot');
  assert.ok(Math.abs(aligned.pools[0].oracle_dislocation - 1) < 1e-9);
  assert.ok(Math.abs(aligned.pools[0].binance_dislocation - 1) < 1e-9);

  // Exceeds 30_000 ms skew ceiling.
  assert.equal(buildPoolDislocationLiveSpot({
    pools: AVAILABLE_POOLS,
    oraclePrices,
    binanceTickers,
    poolsObservedAt: '2026-07-29T12:07:00.000Z',
    oracleObservedAt: '2026-07-29T12:07:10.000Z',
    binanceObservedAt: new Date(Date.parse('2026-07-29T12:07:00.000Z') + POOL_DISLOCATION_MAX_SOURCE_SKEW_MS + 1).toISOString()
  }), null);

  // Individually stale relative to explicit asOf even with 0ms skew between sources.
  assert.equal(buildPoolDislocationLiveSpot({
    pools: AVAILABLE_POOLS,
    oraclePrices,
    binanceTickers,
    poolsObservedAt: '2026-07-29T12:05:00.000Z',
    oracleObservedAt: '2026-07-29T12:05:00.000Z',
    binanceObservedAt: '2026-07-29T12:05:00.000Z',
    asOf: '2026-07-29T12:06:00.000Z'
  }), null);

  // Rejects thornode-core cached fallback (M5).
  assert.equal(buildPoolDislocationLiveSpot({
    pools: AVAILABLE_POOLS,
    oraclePrices,
    binanceTickers,
    poolsObservedAt: '2026-07-29T12:07:01.000Z',
    oracleObservedAt: '2026-07-29T12:07:02.000Z',
    binanceObservedAt: '2026-07-29T12:07:03.000Z',
    poolPriceMethod: 'thornode-core-snapshot',
    sources: {
      pool: { status: 'cached', observed_at: '2026-07-29T12:07:01.000Z' },
      oracle: { status: 'fresh', observed_at: '2026-07-29T12:07:02.000Z' },
      binance: { status: 'fresh', observed_at: '2026-07-29T12:07:03.000Z' }
    }
  }), null);

  // Fails closed when USDT rate is missing so Binance USDT conversion is unusable.
  assert.equal(buildPoolDislocationLiveSpot({
    pools: AVAILABLE_POOLS,
    oraclePrices: new Map([['BTC', 100]]),
    binanceTickers,
    poolsObservedAt: '2026-07-29T12:07:01.000Z',
    oracleObservedAt: '2026-07-29T12:07:02.000Z',
    binanceObservedAt: '2026-07-29T12:07:03.000Z'
  }), null);
});

test('live_spot updates pools[].latest without altering 5m grid averages, peaks, or time_outside_hours', () => {
  const gridRows = [
    ['2026-07-29T08:00:00Z', 100],
    ['2026-07-29T11:05:00Z', 101],
    ['2026-07-29T11:55:00Z', 104],
    ['2026-07-29T12:00:00Z', 102]
  ].map(([observed_at, pool_price_usd]) => ({
    observed_at,
    asset: 'BTC.BTC',
    symbol: 'BTC',
    chain: 'BTC',
    pool_status: 'Available',
    pool_price_usd,
    oracle_symbol: 'BTC',
    oracle_price_usd: 100,
    binance_symbol: 'BTCUSDT',
    binance_price_usd: 100
  }));

  // Inject an extreme ephemeral +50% live_spot spike + a stray live_spot row in rows.
  const spikeSpot = buildPoolDislocationLiveSpot({
    pools: [{ asset: 'BTC.BTC', status: 'Available', asset_tor_price: '15000000000' }],
    oraclePrices: new Map([['BTC', 100], ['USDT', 1]]),
    binanceTickers: new Map([['BTCUSDT', { bid: 99, ask: 101, mid: 100 }]]),
    poolsObservedAt: '2026-07-29T12:02:01.000Z',
    oracleObservedAt: '2026-07-29T12:02:02.000Z',
    binanceObservedAt: '2026-07-29T12:02:03.000Z'
  });

  const baseline = buildPoolDislocationSummary(gridRows, { asOf: '2026-07-29T12:00:00Z' });
  const withSpot = buildPoolDislocationSummary(
    [
      ...gridRows,
      {
        ...gridRows[3],
        observed_at: '2026-07-29T12:02:03Z',
        pool_price_usd: 150,
        sample_origin: 'live_spot'
      }
    ],
    { asOf: '2026-07-29T12:00:00Z', liveSpot: spikeSpot }
  );

  assert.equal(withSpot.as_of, baseline.as_of);
  assert.equal(withSpot.live_spot.as_of, '2026-07-29T12:02:03.000Z');
  assert.deepEqual(withSpot.pools[0].average_abs, baseline.pools[0].average_abs);
  assert.equal(withSpot.pools[0].peak_abs_7d, baseline.pools[0].peak_abs_7d);
  assert.deepEqual(withSpot.pools[0].time_outside_hours, baseline.pools[0].time_outside_hours);
  assert.deepEqual(withSpot.pools[0].samples, baseline.pools[0].samples);
  assert.deepEqual(withSpot.pools[0].sparkline, baseline.pools[0].sparkline);
  assert.equal(withSpot.pools[0].grid_latest.pool_price_usd, 102);
  assert.equal(withSpot.pools[0].latest.pool_price_usd, 150);
  assert.equal(withSpot.pools[0].latest.sample_origin, 'live_spot');

  // Clearing live_spot cleanly restores the 5m grid latest reading.
  const cleared = applyPoolDislocationLiveSpot(withSpot, null);
  assert.equal(cleared.live_spot, null);
  assert.equal(cleared.pools[0].latest.pool_price_usd, 102);
  assert.equal(cleared.pools[0].latest.sample_origin, 'scheduled');

  // Series builder also excludes any stray live_spot row.
  const series = buildPoolDislocationSeries([
    ...gridRows,
    { ...gridRows[3], observed_at: '2026-07-29T12:02:03Z', pool_price_usd: 150, sample_origin: 'live_spot' }
  ], { asset: 'BTC.BTC' });
  assert.equal(series.points.length, 4);
});

test('scheduler and live_spot runner record individual source timestamps and emit post-commit model_ready', async () => {
  const events = [];
  const notifications = [];
  const baseSummary = buildPoolDislocationSummary([{
    observed_at: '2026-07-29T12:05:00.000Z',
    asset: 'BTC.BTC',
    symbol: 'BTC',
    chain: 'BTC',
    pool_status: 'Available',
    pool_price_usd: 101,
    oracle_symbol: 'BTC',
    oracle_price_usd: 100,
    binance_symbol: 'BTCUSDT',
    binance_price_usd: 100
  }], { asOf: '2026-07-29T12:05:00.000Z' });

  const gridResult = await runPoolDislocationScheduler({
    lockRunner: async (_key, callback) => {
      events.push('lock_enter');
      const out = await callback({ name: 'lock-client' });
      events.push('lock_exit');
      return out;
    },
    publish: async (options) => {
      const built = await options.build();
      events.push('publish_commit');
      return { ok: true, runId: '10', model: { key: options.modelKey, publishedAt: '2026-07-29T12:05:04.000Z', ...built } };
    },
    collect: async () => ({
      observedAt: '2026-07-29T12:05:00.000Z',
      rows: [{ asset: 'BTC.BTC' }],
      sources: {},
      liveSpot: null,
      warnings: []
    }),
    persist: async () => { events.push('persist_5m'); },
    loadWindow: async () => [{
      observed_at: '2026-07-29T12:05:00.000Z',
      asset: 'BTC.BTC',
      symbol: 'BTC',
      chain: 'BTC',
      pool_status: 'Available',
      pool_price_usd: 101,
      oracle_symbol: 'BTC',
      oracle_price_usd: 100,
      binance_symbol: 'BTCUSDT',
      binance_price_usd: 100
    }],
    notify: async (_client, payload) => {
      events.push('notify_post_commit');
      notifications.push(payload);
      return { ok: true, notified: true };
    }
  });

  assert.equal(gridResult.ok, true);
  assert.deepEqual(events, ['lock_enter', 'persist_5m', 'publish_commit', 'lock_exit', 'notify_post_commit']);
  assert.equal(notifications.length, 1);
  assert.equal(notifications[0].model, POOL_DISLOCATION_MODEL_KEY);
  assert.equal(notifications[0].meta.sampleOrigin, 'grid_5m');
  assert.equal(notifications[0].meta.asOf, '2026-07-29T12:05:00.000Z');

  // Now run ephemeral live_spot mode: must NOT persist to pool_dislocation_observations.
  let persistedInLiveSpot = false;
  let publishedLiveModel = null;
  const spotTimes = [
    new Date('2026-07-29T12:06:01.000Z'),
    new Date('2026-07-29T12:06:02.000Z'),
    new Date('2026-07-29T12:06:04.000Z')
  ];
  const liveNotifications = [];
  const spotResult = await runPoolDislocationLiveSpot({
    now: () => spotTimes.shift() || new Date('2026-07-29T12:06:04.000Z'),
    fetchPools: async () => [{ asset: 'BTC.BTC', status: 'Available', asset_tor_price: '10300000000' }],
    fetchOracle: async () => ({ prices: [{ symbol: 'BTC', price: '100' }, { symbol: 'USDT', price: '1' }] }),
    fetchBinance: async () => [{ symbol: 'BTCUSDT', bidPrice: '99', askPrice: '101' }],
    persist: async () => { persistedInLiveSpot = true; },
    lockRunner: async (_key, callback) => callback({ name: 'lock-client' }),
    getReadModel: async () => ({
      key: POOL_DISLOCATION_MODEL_KEY,
      generatedAt: '2026-07-29T12:05:00.000Z',
      sourceUpdatedAt: '2026-07-29T12:05:00.000Z',
      payload: baseSummary,
      metadata: {}
    }),
    publish: async (options) => {
      publishedLiveModel = await options.build();
      return { ok: true, runId: '11', model: { key: options.modelKey, publishedAt: '2026-07-29T12:06:05.000Z', ...publishedLiveModel } };
    },
    notify: async (_client, payload) => {
      liveNotifications.push(payload);
      return { ok: true, notified: true };
    }
  });

  assert.equal(spotResult.ok, true);
  assert.equal(persistedInLiveSpot, false);
  assert.equal(publishedLiveModel.generatedAt, '2026-07-29T12:05:00.000Z');
  assert.equal(publishedLiveModel.payload.as_of, '2026-07-29T12:05:00.000Z');
  assert.equal(publishedLiveModel.payload.live_spot.as_of, '2026-07-29T12:06:04.000Z');
  assert.equal(publishedLiveModel.payload.live_spot.pools_observed_at, '2026-07-29T12:06:01.000Z');
  assert.equal(publishedLiveModel.payload.live_spot.oracle_observed_at, '2026-07-29T12:06:02.000Z');
  assert.equal(publishedLiveModel.payload.live_spot.binance_observed_at, '2026-07-29T12:06:04.000Z');
  assert.equal(publishedLiveModel.payload.live_spot.max_skew_ms, 3_000);
  assert.equal(publishedLiveModel.payload.pools[0].latest.pool_price_usd, 103);
  assert.deepEqual(publishedLiveModel.payload.pools[0].average_abs, baseSummary.pools[0].average_abs);
  assert.equal(liveNotifications.length, 1);
  assert.equal(liveNotifications[0].model, POOL_DISLOCATION_MODEL_KEY);
  assert.equal(liveNotifications[0].meta.sampleOrigin, 'live_spot');
  assert.equal(liveNotifications[0].meta.asOf, '2026-07-29T12:06:04.000Z');

  // Unaligned sources skip live_spot publish cleanly.
  const skewedCollected = await collectPoolDislocationLiveSpot({
    now: (() => {
      const seq = [
        new Date('2026-07-29T12:06:00.000Z'),
        new Date('2026-07-29T12:06:05.000Z'),
        new Date('2026-07-29T12:06:40.000Z')
      ];
      return () => seq.shift() || new Date('2026-07-29T12:06:40.000Z');
    })(),
    fetchPools: async () => [{ asset: 'BTC.BTC', status: 'Available', asset_tor_price: '10300000000' }],
    fetchOracle: async () => ({ prices: [{ symbol: 'BTC', price: '100' }, { symbol: 'USDT', price: '1' }] }),
    fetchBinance: async () => [{ symbol: 'BTCUSDT', bidPrice: '99', askPrice: '101' }]
  });
  assert.equal(skewedCollected.liveSpot, null);
  assert.equal(skewedCollected.sourceObservations.pools_observed_at, '2026-07-29T12:06:00.000Z');
  assert.equal(skewedCollected.sourceObservations.oracle_observed_at, '2026-07-29T12:06:05.000Z');
  assert.equal(skewedCollected.sourceObservations.binance_observed_at, '2026-07-29T12:06:40.000Z');
});

test('live_spot skips with zero upstream collection or notifications when 5m grid owns the advisory lock', async () => {
  let collectedCount = 0;
  let notifiedCount = 0;

  const skipped = await runPoolDislocationLiveSpot({
    lockRunner: async (lockKey) => {
      assert.equal(lockKey, 'boonetools:pool-dislocation');
      return { ok: true, skipped: true, reason: 'lock_not_acquired' };
    },
    collectLiveSpot: async () => {
      collectedCount += 1;
      return { liveSpot: { as_of: '2026-07-29T12:06:00.000Z', pools: [] } };
    },
    notify: async () => {
      notifiedCount += 1;
      return { ok: true, notified: true };
    }
  });

  assert.equal(skipped.ok, true);
  assert.equal(skipped.skipped, true);
  assert.equal(skipped.reason, 'lock_not_acquired');
  assert.equal(collectedCount, 0);
  assert.equal(notifiedCount, 0);
});

test('5m pool-dislocation grid scheduler retries transient lock contention from 60s live_spot tick', async () => {
  let lockCalls = 0;
  let persistCalls = 0;
  let notifyCalls = 0;
  let clock = 5_000;
  const sleeps = [];

  const result = await runPoolDislocationScheduler({
    lockWaitMs: 2_000,
    lockRetryIntervalMs: 250,
    lockNow: () => clock,
    sleep: async (ms) => {
      sleeps.push(ms);
      clock += ms;
    },
    lockRunner: async (lockKey, callback) => {
      assert.equal(lockKey, 'boonetools:pool-dislocation');
      lockCalls += 1;
      if (lockCalls < 3) {
        return { ok: true, skipped: true, reason: 'lock_not_acquired' };
      }
      return callback({ name: 'lock-client' });
    },
    collect: async () => ({
      observedAt: '2026-12-07T17:35:00.000Z',
      rows: [{ asset: 'BTC.BTC' }],
      sources: {},
      liveSpot: null,
      warnings: []
    }),
    persist: async () => { persistCalls += 1; },
    loadWindow: async () => [{
      observed_at: '2026-12-07T17:35:00.000Z',
      asset: 'BTC.BTC',
      symbol: 'BTC',
      chain: 'BTC',
      pool_status: 'Available',
      pool_price_usd: 101,
      oracle_symbol: 'BTC',
      oracle_price_usd: 100,
      binance_symbol: 'BTCUSDT',
      binance_price_usd: 100
    }],
    publish: async (options) => {
      const built = await options.build();
      return { ok: true, runId: '12', model: { key: options.modelKey, publishedAt: '2026-12-07T17:35:02.000Z', ...built } };
    },
    notify: async () => {
      notifyCalls += 1;
      return { ok: true, notified: true };
    }
  });

  assert.equal(lockCalls, 3);
  assert.deepEqual(sleeps, [250, 250]);
  assert.equal(persistCalls, 1);
  assert.equal(notifyCalls, 1);
  assert.equal(result.ok, true);
});

test('retryPoolDislocationSnapshotOperation never retries or bypasses shared cooldown on 429 or ProviderCooldownError', async () => {
  for (const err of [
    Object.assign(new Error('Provider global:gateway.liquify.com is cooling down'), { name: 'ProviderCooldownError' }),
    Object.assign(new Error('Request failed (429) for /thorchain/pools'), { status: 429 })
  ]) {
    const contexts = [];
    await assert.rejects(
      retryPoolDislocationSnapshotOperation(async (context) => {
        contexts.push(context);
        throw err;
      }, { attempts: 3, baseDelayMs: 0, sleep: async () => {} }),
      err
    );
    assert.deepEqual(contexts, [{ attempt: 1, bypassSharedCooldown: false }]);
  }
});

test('pool-dislocation reuses fresh thornode-core pools and oracle_prices within skew window and falls back to core oracle on error', async () => {
  const coreSnapshot = {
    payload: {
      pools: AVAILABLE_POOLS,
      oracle_prices: {
        prices: [
          { symbol: 'BTC', price: '100' },
          { symbol: 'USDT', price: '1' }
        ]
      },
      inbound_addresses: [
        { chain: 'BTC', halted: false, global_trading_paused: false, chain_trading_paused: false }
      ],
      field_meta: {
        pools: { status: 'fresh', fetched_at: '2026-07-29T12:04:50.000Z' },
        oracle_prices: { status: 'fresh', fetched_at: '2026-07-29T12:04:50.000Z' },
        inbound_addresses: { status: 'fresh', fetched_at: '2026-07-29T12:04:50.000Z' }
      }
    }
  };

  // 1. 5m grid snapshot reuses fresh (12s old) thornode-core pools + oracle_prices with 0 live THORNode calls
  //    and still publishes an aligned liveSpot against live Binance bookTickers.
  const snapshot = await collectPoolDislocationSnapshot({
    now: () => new Date('2026-07-29T12:05:02.000Z'),
    getThorNodeCoreSnapshot: async () => coreSnapshot,
    fetchBinance: async () => [{ symbol: 'BTCUSDT', bidPrice: '99', askPrice: '101' }]
  });
  assert.equal(snapshot.sources.pool.status, 'fresh');
  assert.equal(snapshot.sources.pool.observed_at, '2026-07-29T12:04:50.000Z');
  assert.equal(snapshot.sources.oracle.status, 'fresh');
  assert.equal(snapshot.sources.oracle.observed_at, '2026-07-29T12:04:50.000Z');
  assert.ok(snapshot.liveSpot);
  assert.equal(snapshot.rows[0].oraclePriceUsd, 100);
  assert.equal(snapshot.rows[0].binancePriceUsd, 100);

  // 2. 60s live_spot reuses fresh (12s old) thornode-core pools + oracle_prices with 0 live THORNode calls.
  const liveSpotResult = await collectPoolDislocationLiveSpot({
    now: () => new Date('2026-07-29T12:05:02.000Z'),
    getThorNodeCoreSnapshot: async () => coreSnapshot,
    fetchBinance: async () => [{ symbol: 'BTCUSDT', bidPrice: '99', askPrice: '101' }]
  });
  assert.ok(liveSpotResult.liveSpot);
  assert.equal(liveSpotResult.sourceObservations.pools_observed_at, '2026-07-29T12:04:50.000Z');
  assert.equal(liveSpotResult.sourceObservations.oracle_observed_at, '2026-07-29T12:04:50.000Z');

  // 3. Oracle core fallback works when live fetchOracle rejects during cooldown (within 180s fallback max age).
  const oracleFallback = resolvePoolDislocationCoreOracleFallback(coreSnapshot, {
    observedAt: '2026-07-29T12:06:00.000Z',
    maxAgeMs: 180_000
  });
  assert.equal(oracleFallback?.observedAt, '2026-07-29T12:04:50.000Z');
  assert.equal(oracleFallback?.oracle?.prices?.length, 2);
});
