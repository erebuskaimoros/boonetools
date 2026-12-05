import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import pg from 'pg';

import {
  POOL_ANALYSIS_WS_SOURCE,
  auditPoolAnalysisDayParity,
  loadDailyRowTailFromBlocks,
  loadLocalPoolAnalysisWindowFromBlocks,
  parseIsoTimestampNs,
  prunePoolAnalysisSwapBlocks,
  resolveLivePoolAnalysisRollupFromBlocks,
  savePoolAnalysisSwapBlocks
} from '../src/shared/pool-analysis-block-swaps.js';
import { ingestPoolAnalysisHistory } from '../src/shared/pool-analysis-ingestion.js';
import {
  POOL_ANALYSIS_ROLLING_NAMESPACE,
  loadPoolAnalysisRollingAggregates,
  loadPoolAnalysisRollingEdges,
  loadPoolAnalysisSeries,
  markPoolAnalysisRollingFailure,
  savePoolAnalysisIntradaySnapshot,
  savePoolAnalysisRollingSnapshot,
  upsertPoolAnalysisDays
} from '../src/shared/pool-analysis-store.js';
import { buildPoolAnalysisReadModel, parsePoolAnalysisSwapInterval } from '../src/shared/pool-analysis.js';
import { priceFinancialSwapRows } from '../src/shared/financials-swap-pricing.js';
import { readFinancialPoolWindow } from '../src/shared/financials-day-detail.js';

// Opt in only with an explicitly named disposable test database; never DATABASE_URL.
const databaseUrl = process.env.ACQUISITION_TEST_DATABASE_URL;
const migrations = [
  '043_chain_block_headers.sql',
  '051_pool_analysis.sql',
  '054_system_income_pol.sql',
  '059_pool_analysis_depth.sql',
  '060_pool_analysis_completion.sql',
  '061_shared_acquisition.sql',
  '066_pool_analysis_intraday_snapshots.sql',
  '082_pool_analysis_block_swaps.sql'
];

function swapEvent(attrs) {
  return {
    type: 'swap',
    attributes: Object.entries(attrs).map(([key, value]) => ({ key, value: String(value) }))
  };
}

function makeBlock(height, isoTime, {
  complete = true,
  runePriceUsdE8 = '50000000',
  runePriceSource = 'thornode-core:network',
  source = 'liquify-ws',
  pools = []
} = {}) {
  const swapEventCount = pools.reduce((sum, p) => sum + p.swapCount, 0);
  return {
    height,
    blockTime: isoTime,
    blockTimeNs: parseIsoTimestampNs(isoTime),
    swapEventCount,
    complete,
    runePriceUsdE8,
    runePriceSource,
    source,
    pools
  };
}

test('PostgreSQL Pool Analysis WS block-swap rollups, repair, fallback, parity audit, pruning, and cross-feature consumers',
  { skip: !databaseUrl }, async (t) => {
    assert.match(new URL(databaseUrl).pathname, /^\/(?:boonetools_)?acquisition_test(?:_|$)/);
    const schema = `pool_ws_swaps_test_${randomBytes(8).toString('hex')}`;
    const quotedSchema = `"${schema}"`;
    const admin = new pg.Client({ connectionString: databaseUrl, connectionTimeoutMillis: 5000 });
    let connected = false;
    let schemaCreated = false;
    const withClient = async (run) => {
      const client = new pg.Client({ connectionString: databaseUrl, connectionTimeoutMillis: 5000 });
      try {
        await client.connect();
        await client.query(`set search_path to ${quotedSchema}`);
        return await run(client);
      } finally {
        await client.end();
      }
    };

    try {
      await admin.connect();
      connected = true;
      await admin.query(`create schema ${quotedSchema}`);
      schemaCreated = true;
      await admin.query(`set search_path to ${quotedSchema}`);
      for (const filename of migrations) {
        const sql = await readFile(new URL(`../migrations/${filename}`, import.meta.url), 'utf8');
        await admin.query(sql.replaceAll('public.', `${quotedSchema}.`));
      }

      await t.test('atomic CTE upsert is idempotent, upgrades incomplete blocks, fills null prices, and never downgrades complete priced blocks', async () => {
        await withClient(async (client) => {
          // 1. Insert incomplete block with a stale/bogus pool row
          const partial = makeBlock(1000, '2026-12-03T10:00:00.123456789Z', {
            complete: false,
            runePriceUsdE8: null,
            runePriceSource: null,
            pools: [
              { asset: 'ETH.ETH', volumeRuneE8: '100000000', feesRuneE8: '1000000', swapCount: 1 },
              { asset: 'BOGUS.POOL', volumeRuneE8: '50000000', feesRuneE8: '500000', swapCount: 1 }
            ]
          });
          assert.equal(await savePoolAnalysisSwapBlocks(client, [partial]), 1);

          // 2. Upgrade complete: false -> true with full pools & price -> clears BOGUS.POOL atomically
          const repaired = makeBlock(1000, '2026-12-03T10:00:00.123456789Z', {
            complete: true,
            runePriceUsdE8: '50000000',
            runePriceSource: 'thornode-core:network',
            source: 'thorchain-rpc:block_results',
            pools: [
              { asset: 'ETH.ETH', volumeRuneE8: '200000000', feesRuneE8: '2000000', swapCount: 2 },
              { asset: 'BTC.BTC', volumeRuneE8: '300000000', feesRuneE8: '3000000', swapCount: 1 }
            ]
          });
          assert.equal(await savePoolAnalysisSwapBlocks(client, [repaired]), 1);

          const blockRow = (await client.query('select * from pool_analysis_swap_blocks where height = 1000')).rows[0];
          assert.equal(blockRow.complete, true);
          assert.equal(blockRow.block_time_ns, '1796292000123456789');
          assert.equal(blockRow.rune_price_usd_e8, '50000000');
          assert.equal(blockRow.swap_event_count, 3);

          const poolRows = (await client.query('select * from pool_analysis_swap_block_pools where height = 1000 order by asset')).rows;
          assert.deepEqual(poolRows.map((r) => ({
            asset: r.asset, vol: r.volume_rune_e8, fees: r.fees_rune_e8, usd: r.volume_usd_e2, count: r.swap_count
          })), [
            { asset: 'BTC.BTC', vol: '300000000', fees: '3000000', usd: '150', count: 1 },
            { asset: 'ETH.ETH', vol: '200000000', fees: '2000000', usd: '100', count: 2 }
          ]);

          // 3. Duplicate replay and attempted downgrade do 0 writes
          assert.equal(await savePoolAnalysisSwapBlocks(client, [repaired]), 0);
          assert.equal(await savePoolAnalysisSwapBlocks(client, [partial]), 0);

          // 4. Complete block inserted with null price can later have price filled
          const unpriced = makeBlock(1001, '2026-12-03T10:00:06.000000000Z', {
            complete: true,
            runePriceUsdE8: null,
            runePriceSource: null,
            pools: [{ asset: 'BTC.BTC', volumeRuneE8: '400000000', feesRuneE8: '4000000', swapCount: 1 }]
          });
          assert.equal(await savePoolAnalysisSwapBlocks(client, [unpriced]), 1);
          assert.equal(
            (await client.query('select volume_usd_e2 from pool_analysis_swap_block_pools where height = 1001')).rows[0].volume_usd_e2,
            null
          );
          const nowPriced = makeBlock(1001, '2026-12-03T10:00:06.000000000Z', {
            complete: true,
            runePriceUsdE8: '50000000',
            runePriceSource: 'thorchain-rpc:stable-swap-implied',
            pools: [{ asset: 'BTC.BTC', volumeRuneE8: '400000000', feesRuneE8: '4000000', swapCount: 1 }]
          });
          assert.equal(await savePoolAnalysisSwapBlocks(client, [nowPriced]), 1);
          assert.equal(
            (await client.query('select volume_usd_e2 from pool_analysis_swap_block_pools where height = 1001')).rows[0].volume_usd_e2,
            '200'
          );
        });
      });

      await t.test('exact nanosecond boundaries, RPC gap repair, zero-swap pools, and cross-feature pricing compatibility', async () => {
        await withClient(async (client) => {
          await client.query('truncate pool_analysis_swap_blocks cascade');
          // Window: 2026-12-04T00:00:00Z .. 2026-12-04T00:15:00Z
          // Heights 2000..2005 with height 2002 missing (repaired via RPC)
          await savePoolAnalysisSwapBlocks(client, [
            // Before midnight -> prev boundary
            makeBlock(2000, '2026-12-03T23:59:59.999999999Z', {
              runePriceUsdE8: '48000000',
              pools: [{ asset: 'ETH.ETH', volumeRuneE8: '999000000', feesRuneE8: '999000', swapCount: 1 }]
            }),
            // Exactly at midnight -> INCLUDED in [00:00, 00:15)
            makeBlock(2001, '2026-12-04T00:00:00.000000000Z', {
              runePriceUsdE8: '50000000',
              pools: [{ asset: 'ETH.ETH', volumeRuneE8: '1000000000', feesRuneE8: '10000000', swapCount: 1 }]
            }),
            // 2002 is MISSING -> will be repaired via RPC!
            // 2003 inside window
            makeBlock(2003, '2026-12-04T00:10:00.500000000Z', {
              runePriceUsdE8: '50000000',
              pools: []
            }),
            // 1 nanosecond before 00:15:00 -> INCLUDED!
            makeBlock(2004, '2026-12-04T00:14:59.999999999Z', {
              runePriceUsdE8: '52000000',
              pools: [{ asset: 'ETH.ETH', volumeRuneE8: '500000000', feesRuneE8: '5000000', swapCount: 1 }]
            }),
            // 1 nanosecond after 00:15:00 -> EXCLUDED (next boundary)!
            makeBlock(2005, '2026-12-04T00:15:00.000000001Z', {
              runePriceUsdE8: '55000000',
              pools: [{ asset: 'ETH.ETH', volumeRuneE8: '777000000', feesRuneE8: '7770000', swapCount: 1 }]
            })
          ]);

          const repairedHeights = [];
          const result = await resolveLivePoolAnalysisRollupFromBlocks(client, {
            assets: ['BTC.BTC', 'ETH.ETH'], // BTC.BTC has 0 swaps (halted/quiet pool)
            now: '2026-12-04T00:17:00Z',
            repairMaxBlocks: 10,
            fetchBlockHeadersRange: async (minH, maxH) => ({
              result: {
                block_metas: [{
                  header: { height: String(minH), time: '2026-12-04T00:05:00.123456789Z' }
                }].filter(() => minH === 2002 && maxH === 2002)
              }
            }),
            fetchBlockResultsBatch: async (heights) => {
              repairedHeights.push(...heights);
              return heights.map((h) => ({
                jsonrpc: '2.0',
                id: String(h),
                result: {
                  height: String(h),
                  finalize_block_events: [
                    // Stablecoin swap implies $0.50/RUNE -> 50000000
                    swapEvent({
                      pool: 'ETH.USDC-0XA0B8',
                      coin: '5000000000 ETH.USDC-0XA0B8',
                      emit_asset: '9990000000 THOR.RUNE',
                      liquidity_fee_in_rune: '10000000'
                    }),
                    swapEvent({
                      pool: 'ETH.ETH',
                      coin: '200000000 THOR.RUNE',
                      emit_asset: '10000000 ETH.ETH',
                      liquidity_fee_in_rune: '2000000'
                    })
                  ]
                }
              }));
            }
          });

          assert.equal(result.ok, true);
          assert.equal(result.source, POOL_ANALYSIS_WS_SOURCE);
          assert.equal(result.cutoff, Date.parse('2026-12-04T00:15:00Z') / 1000);
          assert.deepEqual(repairedHeights, [2002]);
          assert.equal(result.stats.repairedBlocks, 1);

          // ETH.ETH sums heights 2001 + 2002 + 2004 ONLY (excludes 2000 & 2005!)
          // vol: 10e8 + 2e8 + 5e8 = 17e8
          // fees: 0.1e8 + 0.02e8 + 0.05e8 = 0.17e8
          // usd_e2: (10e8*0.50=500) + (2e8*0.50=100) + (5e8*0.52=260) = 860
          const eth = result.heads.get('ETH.ETH');
          assert.equal(eth.volume_rune_e8, '1700000000');
          assert.equal(eth.fees_rune_e8, '17000000');
          assert.equal(eth.volume_usd_e2, '860');
          assert.equal(eth.rune_price_usd, '0.52');
          assert.equal(eth.source, POOL_ANALYSIS_WS_SOURCE);

          // Quiet 0-swap BTC.BTC MUST still have valid 0/0/0 + positive closing rune_price_usd
          const btc = result.heads.get('BTC.BTC');
          assert.equal(btc.volume_rune_e8, '0');
          assert.equal(btc.fees_rune_e8, '0');
          assert.equal(btc.volume_usd_e2, '0');
          assert.equal(btc.rune_price_usd, '0.52');

          // Persist to intraday snapshots and verify financials-swap-pricing.js consumes it cleanly
          await savePoolAnalysisIntradaySnapshot(client, btc);
          await savePoolAnalysisIntradaySnapshot(client, eth);
          const pricedSwaps = await priceFinancialSwapRows(client, [{
            txId: 'TX1',
            timestamp: '2026-12-04T00:12:00Z',
            feeRune: 10,
            volumeUsd: 100
          }]);
          assert.equal(pricedSwaps[0].feeUsd, 5.2, 'financials-swap-pricing must read WS-written BTC/ETH rune_price_usd');

          // Verify financials-day-detail.js readFinancialPoolWindow reads WS-written intraday prefixes cleanly
          const poolWindow = await readFinancialPoolWindow(client, ['BTC.BTC', 'ETH.ETH'], {
            from: Date.parse('2026-12-04T00:00:00Z') / 1000,
            through: Date.parse('2026-12-04T00:15:00Z') / 1000
          });
          assert.deepEqual(poolWindow, [
            { asset: 'BTC.BTC', volumeRune: 0, volumeUsd: 0 },
            { asset: 'ETH.ETH', volumeRune: 17, volumeUsd: 8.6 }
          ]);
        });
      });

      await t.test('fail-closed fallback triggers on gap > cap, stale head, unpriced volume, missing closing price, and midnight emits zero prefix', async () => {
        await withClient(async (client) => {
          await client.query('truncate pool_analysis_swap_blocks, pool_analysis_intraday_snapshots cascade');

          // 1. Stale head (> 15m behind now)
          await savePoolAnalysisSwapBlocks(client, [
            makeBlock(3000, '2026-12-04T01:00:05.000000000Z', { runePriceUsdE8: '50000000' })
          ]);
          const staleRes = await resolveLivePoolAnalysisRollupFromBlocks(client, {
            assets: ['BTC.BTC'],
            now: '2026-12-04T01:20:00Z'
          });
          assert.equal(staleRes.ok, false);
          assert.equal(staleRes.fallbackReason, 'stale-head');

          // 2. Midnight 00:00:00Z emits synthetic zero prefix with 0 RPC/Midgard calls
          await client.query('truncate pool_analysis_swap_blocks cascade');
          await savePoolAnalysisSwapBlocks(client, [
            makeBlock(3001, '2026-12-04T00:00:05.000000000Z', { runePriceUsdE8: '50000000' })
          ]);
          const midnightRes = await resolveLivePoolAnalysisRollupFromBlocks(client, {
            assets: ['BTC.BTC', 'ETH.ETH'],
            now: '2026-12-04T00:02:00Z',
            fetchBlockResultsBatch: async () => assert.fail('midnight must not call RPC')
          });
          assert.equal(midnightRes.ok, true);
          assert.equal(midnightRes.midnight, true);
          assert.equal(midnightRes.heads.get('BTC.BTC').volume_rune_e8, '0');
          assert.equal(midnightRes.heads.get('BTC.BTC').source, POOL_ANALYSIS_WS_SOURCE);

          // 3. Gap exceeds repair cap -> immediate fail-closed without calling RPC
          await client.query('truncate pool_analysis_swap_blocks cascade');
          await savePoolAnalysisSwapBlocks(client, [
            makeBlock(4000, '2026-12-03T23:59:55.000000000Z', { runePriceUsdE8: '50000000' }),
            makeBlock(4500, '2026-12-04T00:15:05.000000000Z', { runePriceUsdE8: '50000000' })
          ]);
          const capRes = await resolveLivePoolAnalysisRollupFromBlocks(client, {
            assets: ['BTC.BTC'],
            now: '2026-12-04T00:17:00Z',
            repairMaxBlocks: 100,
            fetchBlockResultsBatch: async () => assert.fail('gap > cap must not call RPC')
          });
          assert.equal(capRes.ok, false);
          assert.equal(capRes.fallbackReason, 'gap-exceeds-repair-cap');
          assert.equal(capRes.stats.missingBlocks, 499);

          // 4. Positive volume block with null volume_usd_e2 -> fails closed (missing-block-prices)
          await client.query('truncate pool_analysis_swap_blocks cascade');
          await savePoolAnalysisSwapBlocks(client, [
            makeBlock(5000, '2026-12-03T23:59:55.000000000Z', { runePriceUsdE8: '50000000' }),
            makeBlock(5001, '2026-12-04T00:05:00.000000000Z', {
              runePriceUsdE8: null,
              runePriceSource: null,
              pools: [{ asset: 'BTC.BTC', volumeRuneE8: '100000000', feesRuneE8: '1000000', swapCount: 1 }]
            }),
            makeBlock(5002, '2026-12-04T00:14:30.000000000Z', { runePriceUsdE8: '50000000' }),
            makeBlock(5003, '2026-12-04T00:15:05.000000000Z', { runePriceUsdE8: '50000000' })
          ]);
          const unpricedRes = await resolveLivePoolAnalysisRollupFromBlocks(client, {
            assets: ['BTC.BTC'],
            now: '2026-12-04T00:17:00Z'
          });
          assert.equal(unpricedRes.ok, false);
          assert.equal(unpricedRes.fallbackReason, 'missing-block-prices');

          // 5. Closing price older than priceMaxAgeMs -> fails closed (missing-closing-price)
          await client.query('truncate pool_analysis_swap_blocks cascade');
          await savePoolAnalysisSwapBlocks(client, [
            makeBlock(6000, '2026-12-03T23:59:55.000000000Z', { runePriceUsdE8: '50000000' }),
            makeBlock(6001, '2026-12-04T00:01:00.000000000Z', { runePriceUsdE8: '50000000' }),
            makeBlock(6002, '2026-12-04T00:15:05.000000000Z', { runePriceUsdE8: '50000000' })
          ]);
          const noCloseRes = await resolveLivePoolAnalysisRollupFromBlocks(client, {
            assets: ['BTC.BTC'],
            now: '2026-12-04T00:17:00Z',
            priceMaxAgeMs: 300_000
          });
          assert.equal(noCloseRes.ok, false);
          assert.equal(noCloseRes.fallbackReason, 'missing-closing-price');
        });
      });

      await t.test('end-to-end WS ingestion: local 24H boundary recovery, Layer 1 tail slice, daily parity audit, and retention pruning', async () => {
        await withClient(async (client) => {
          await client.query('truncate pool_analysis_swap_blocks, pool_analysis_intraday_snapshots, pool_analysis_daily, pool_analysis_depth_daily, pool_analysis_sync_state, pool_analysis_refresh_state, source_observations cascade');

          const asset = 'BTC.BTC';
          // Populate contiguous blocks across 2026-12-03 (yesterday) and 2026-12-04 00:00..00:15 (today)
          // Also add old blocks from 2026-10-01 (> 45d old) to verify pruning + cascade!
          await savePoolAnalysisSwapBlocks(client, [
            // Old block (> 45d ago) to be pruned
            makeBlock(100, '2026-10-01T12:00:00.000000000Z', {
              runePriceUsdE8: '50000000',
              pools: [{ asset, volumeRuneE8: '100000000', feesRuneE8: '1000000', swapCount: 1 }]
            }),
            // Boundary before 2026-12-03 00:00Z
            makeBlock(7000, '2026-12-02T23:59:55.000000000Z', { runePriceUsdE8: '50000000' }),
            // Yesterday prefix [00:00, 00:15): 4 RUNE, 0.04 fees, $2.00
            makeBlock(7001, '2026-12-03T00:10:00.000000000Z', {
              runePriceUsdE8: '50000000',
              pools: [{ asset, volumeRuneE8: '400000000', feesRuneE8: '4000000', swapCount: 1 }]
            }),
            makeBlock(7002, '2026-12-03T00:14:55.000000000Z', { runePriceUsdE8: '50000000' }),
            // Yesterday tail [00:15, 24:00): 6 RUNE, 0.06 fees, $3.00
            makeBlock(7003, '2026-12-03T00:15:05.000000000Z', {
              runePriceUsdE8: '50000000',
              pools: [{ asset, volumeRuneE8: '600000000', feesRuneE8: '6000000', swapCount: 2 }]
            }),
            makeBlock(7004, '2026-12-03T23:59:55.000000000Z', { runePriceUsdE8: '50000000' }),
            // Today prefix [00:00, 00:15): 5 RUNE, 0.05 fees, $2.50
            makeBlock(7005, '2026-12-04T00:10:00.000000000Z', {
              runePriceUsdE8: '50000000',
              pools: [{ asset, volumeRuneE8: '500000000', feesRuneE8: '5000000', swapCount: 1 }]
            }),
            makeBlock(7006, '2026-12-04T00:14:55.000000000Z', { runePriceUsdE8: '50000000' }),
            makeBlock(7007, '2026-12-04T00:15:05.000000000Z', { runePriceUsdE8: '50000000' })
          ]);

          // Mark yesterday (2026-12-03) as pending in swaps lane (simulating 00:17 UTC close!)
          // Deliberately leave 2026-12-03T00:15:00Z missing from pool_analysis_intraday_snapshots
          // so local 24H boundary recovery + Layer 1 tail slices are BOTH exercised!
          const now = '2026-12-04T00:17:00Z';
          const midgardCalls = [];
          const result = await ingestPoolAnalysisHistory(client, {
            rolling: true,
            wsRollups: true,
            assets: [asset],
            now,
            healthNow: now,
            startDate: '2026-12-03',
            historyRequestLimit: 20,
            coreSnapshot: {
              payload: {
                field_meta: { pools: { status: 'fresh', fetched_at: now } },
                pools: [{ asset, status: 'available', balance_rune: '100000000', balance_asset: '100000000', asset_tor_price: '200000000' }]
              }
            },
            loadPendingDays: async () => [{ asset, lane: 'swaps', day: '2026-12-03' }],
            fetchMidgard: async (route) => {
              midgardCalls.push(route);
              if (route === '/health') {
                return { database: true, inSync: true, lastAggregated: { height: 7007, timestamp: Date.parse('2026-12-04T00:16:00Z') / 1000 } };
              }
              const url = new URL(route, 'https://fixture.invalid');
              assert.equal(url.pathname, '/history/swaps');
              assert.equal(url.searchParams.get('interval'), 'day', 'only closed-day sealing should query Midgard');
              // Sealed yesterday: exact 10 RUNE volume, 0.10 RUNE fees, slightly drifted +1.4% USD ($5.07 vs WS $5.00)
              return {
                intervals: [{
                  startTime: String(Date.parse('2026-12-03T00:00:00Z') / 1000),
                  endTime: String(Date.parse('2026-12-04T00:00:00Z') / 1000),
                  totalVolume: '1000000000',
                  totalVolumeUSD: '507',
                  totalFees: '10000000',
                  runePriceUSD: '0.507'
                }]
              };
            }
          });

          assert.equal(result.live_source, POOL_ANALYSIS_WS_SOURCE);
          assert.equal(result.failed_pools, 0);
          assert.equal(result.local_24h_boundaries_recovered, 1, '24H boundary must be recovered locally from Postgres');
          assert.equal(result.ws_tail_slices_loaded, 1, 'Layer 1 exact tail slice loaded for 24H');
          assert.equal(result.pruned_swap_blocks, 1, 'old >45d swap block must be pruned');
          assert.equal(
            (await client.query('select count(*)::integer as c from pool_analysis_swap_block_pools where height = 100')).rows[0].c,
            0,
            'pruning swap block must cascade to pool_analysis_swap_block_pools'
          );

          // Lazy /health + closed-day swap seal = 2 Midgard calls total (0 live prefix or 24H boundary Midgard calls!)
          assert.equal(midgardCalls.length, 2);
          assert.equal(midgardCalls[0], '/health');

          // Automated daily parity audit ran with 0 e8 RUNE delta and ~-138 bps USD delta
          assert.equal(result.ws_parity_audit.covered, true);
          assert.equal(result.ws_parity_audit.day, '2026-12-03');
          assert.equal(result.ws_parity_audit.exact_rune_pools, 1);
          assert.equal(result.ws_parity_audit.max_abs_volume_rune_e8_delta, '0');
          assert.equal(result.ws_parity_audit.max_abs_fees_rune_e8_delta, '0');
          assert.equal(result.ws_parity_audit.total_ws_volume_usd_e2, '500');
          assert.equal(result.ws_parity_audit.total_midgard_volume_usd_e2, '507');

          // Rolling 24H metric used exact Layer 1 tail (6 RUNE + $3.00) + today head (5 RUNE + $2.50) = 11 RUNE + $5.50
          const rolling24h = (await loadPoolAnalysisRollingAggregates(client, now))
            .find((row) => row.asset === asset && row.period_id === '24h');
          assert.equal(rolling24h.window_mode, 'rolling');
          assert.equal(rolling24h.volume_rune_e8, '1100000000');
          assert.equal(rolling24h.fees_rune_e8, '11000000');
          assert.equal(rolling24h.volume_usd, 5.5);
          assert.equal(rolling24h.snapshot_source, `${POOL_ANALYSIS_WS_SOURCE}+completed-days`);

          // Locally recovered 24H boundary was persisted with WS provenance
          const savedBoundary = await loadPoolAnalysisRollingEdges(client, asset, Date.parse('2026-12-03T00:15:00Z') / 1000);
          assert.equal(savedBoundary.head.source, POOL_ANALYSIS_WS_SOURCE);
          assert.equal(savedBoundary.head.volume_rune_e8, '400000000');

          // Verify retention guard honors oldest_unsealed_swap_day - 2d
          await savePoolAnalysisSwapBlocks(client, [
            makeBlock(50, '2026-10-10T00:00:00.000000000Z', { runePriceUsdE8: '50000000' }),
            makeBlock(51, '2026-10-14T00:00:00.000000000Z', { runePriceUsdE8: '50000000' })
          ]);
          const clampedPrune = await prunePoolAnalysisSwapBlocks(client, {
            now: '2026-12-04T00:17:00Z',
            retentionDays: 45, // 2026-10-20
            oldestUnsealedSwapDay: '2026-10-15' // -2d = 2026-10-13 -> protects height 51, prunes height 50
          });
          assert.equal(clampedPrune.prunedBlocks, 1);
          assert.equal(
            (await client.query('select height::text from pool_analysis_swap_blocks where height in (50, 51) order by height')).rows.map((r) => r.height).join(','),
            '51'
          );

          // Direct parity audit & local window helpers sanity check
          const localDay = await loadLocalPoolAnalysisWindowFromBlocks(client, {
            from: Date.parse('2026-12-03T00:00:00Z') / 1000,
            to: Date.parse('2026-12-04T00:00:00Z') / 1000,
            assets: [asset]
          });
          assert.equal(localDay.ok, true);
          assert.equal(localDay.byAsset.get(asset).volume_rune_e8, '1000000000');

          const directAudit = await auditPoolAnalysisDayParity(client, '2026-12-03', [{
            asset, volume_rune_e8: '1000000000', fees_rune_e8: '10000000', volume_usd_e2: '500'
          }]);
          assert.equal(directAudit.exact_rune_pools, 1);
          assert.equal(directAudit.usd_delta_bps, 0);

          // Upsert sealed day with Midgard provenance + verify WS provenance does not clobber sealed day
          const sealed = parsePoolAnalysisSwapInterval({
            startTime: Date.parse('2026-12-03T00:00:00Z') / 1000,
            endTime: Date.parse('2026-12-04T00:00:00Z') / 1000,
            totalVolume: '1000000000', totalVolumeUSD: '507', totalFees: '10000000', runePriceUSD: '0.507'
          }, { asset });
          assert.equal(
            await upsertPoolAnalysisDays(client, [{ ...sealed, partial: true, completed_at: null, source: POOL_ANALYSIS_WS_SOURCE }]),
            0,
            'partial WS write must never overwrite a sealed Midgard day'
          );
        });
      });

      await t.test('PostgreSQL Phase 4 B7: live rolling head+tail expiry on zero-swap block, metadata_json preservation, incomplete historical block degradation, and midnight-clamped daily tail', async () => {
        await withClient(async (client) => {
          await client.query('truncate pool_analysis_swap_blocks, pool_analysis_intraday_snapshots, pool_analysis_daily, pool_analysis_depth_daily, pool_analysis_sync_state, pool_analysis_refresh_state, source_observations cascade');

          const asset = 'BTC.BTC';
          // Seed blocks spanning 2026-12-03 19:14:55Z .. 2026-12-04 19:15:30Z:
          // - 8000: Dec 3 19:14:55Z (boundary before 24h start)
          // - 8001: Dec 3 19:15:10Z (LARGE trade 500 RUNE / $250 / 5 RUNE fee = $2.50 -> expires at 19:15:30Z!)
          // - 8002: Dec 3 19:15:35Z (still inside live 24h window -> 100 RUNE / $50 / 1 RUNE fee = $0.50)
          // - 8003: Dec 3 23:59:55Z (boundary before Dec 4 midnight)
          // - 8004: Dec 4 12:00:00Z (today trade 400 RUNE / $200 / 4 RUNE fee = $2.00)
          // - 8005: Dec 4 19:14:55Z (coverageHeight for 19:15:00Z cutoff!)
          // - 8006: Dec 4 19:15:05Z (first block >= 19:15:00Z, zero swaps)
          // - 8007: Dec 4 19:15:30Z (live head block, ZERO swaps!)
          await savePoolAnalysisSwapBlocks(client, [
            makeBlock(8000, '2026-12-03T19:14:55.000000000Z', { runePriceUsdE8: '50000000' }),
            makeBlock(8001, '2026-12-03T19:15:10.000000000Z', {
              runePriceUsdE8: '50000000',
              pools: [{ asset, volumeRuneE8: '50000000000', feesRuneE8: '500000000', swapCount: 1 }]
            }),
            makeBlock(8002, '2026-12-03T19:15:35.000000000Z', {
              runePriceUsdE8: '50000000',
              pools: [{ asset, volumeRuneE8: '10000000000', feesRuneE8: '100000000', swapCount: 1 }]
            }),
            makeBlock(8003, '2026-12-03T23:59:55.000000000Z', { runePriceUsdE8: '50000000' }),
            makeBlock(8004, '2026-12-04T12:00:00.000000000Z', {
              runePriceUsdE8: '50000000',
              pools: [{ asset, volumeRuneE8: '40000000000', feesRuneE8: '400000000', swapCount: 1 }]
            }),
            makeBlock(8005, '2026-12-04T19:14:55.000000000Z', { runePriceUsdE8: '50000000' }),
            makeBlock(8006, '2026-12-04T19:15:05.000000000Z', { runePriceUsdE8: '50000000' }),
            makeBlock(8007, '2026-12-04T19:15:30.000000000Z', { runePriceUsdE8: '50000000' })
          ]);

          const now = '2026-12-04T19:15:32Z';
          const coreSnapshot = {
            sourceUpdatedAt: '2026-12-04T19:15:25Z',
            payload: {
              field_meta: {
                pools: { status: 'fresh', fetched_at: '2026-12-04T19:15:25Z' },
                oracle_prices: { status: 'fresh', fetched_at: '2026-12-04T19:15:25Z' }
              },
              oracle_prices: { prices: [{ symbol: 'RUNE', price: '0.5' }] },
              pools: [{
                asset,
                status: 'Available',
                balance_rune: '100000000000',
                balance_asset: '100000000',
                asset_tor_price: '8000000000000'
              }]
            }
          };

          // 1. Seed a storage-managed metadata key before ingestion to verify it is NEVER blindly wiped!
          await savePoolAnalysisRollingSnapshot(client, asset, [], '2026-12-04T19:00:00.000Z', {
            source: `${POOL_ANALYSIS_WS_SOURCE}+completed-days`,
            metadata: { storage_tag: 'preserve-me' }
          });

          await ingestPoolAnalysisHistory(client, {
            rolling: true,
            wsRollups: true,
            assets: [asset],
            now,
            coreSnapshot,
            pruneSwapBlocks: false,
            loadPendingDays: async () => []
          });

          const obsRow = (await client.query(
            'select metadata_json from source_observations where namespace = $1 and identity = $2',
            [POOL_ANALYSIS_ROLLING_NAMESPACE, asset]
          )).rows[0];
          assert.equal(obsRow.metadata_json.storage_tag, 'preserve-me', 'savePoolAnalysisRollingSnapshot must preserve storage-managed metadata_json fields');
          assert.equal(obsRow.metadata_json.coverage_height, 8005);
          assert.equal(obsRow.metadata_json.periods['24h'].valuationBasis, 'ws-block-swaps');
          assert.equal(obsRow.metadata_json.periods['24h'].coverageHeight, 8005);

          // 2. Build pool-analysis:v2 live overlay from real Postgres blocks:
          // Large 500 RUNE trade at height 8001 expires on zero-swap live head 8007 -> drops from $500 to $250!
          const liveModel = await buildPoolAnalysisReadModel(client, {
            now,
            getCoreSnapshot: async () => coreSnapshot
          });
          const live24h = liveModel.payload.pools[0].period_metrics['24h'];
          assert.equal(live24h.live_overlay, true);
          assert.equal(live24h.volume_rune_e8, '50000000000');
          assert.equal(live24h.volume_usd, 250);
          assert.equal(live24h.fees_rune_e8, '500000000');
          assert.equal(live24h.fees_usd, 2.5);
          assert.equal(live24h.window_start, '2026-12-03T19:15:30.000Z');
          assert.equal(live24h.window_end, '2026-12-04T19:15:30.000Z');
          assert.equal(liveModel.payload.live.active, true);
          assert.equal(liveModel.payload.live.through_height, 8007);
          assert.equal(liveModel.payload.depth_as_of, '2026-12-04T19:15:25.000Z');

          // 3. Mark historical block 8001 incomplete -> live overlay must degrade cleanly to proven $500 base!
          await client.query('update pool_analysis_swap_blocks set complete = false where height = 8001');
          const degradedModel = await buildPoolAnalysisReadModel(client, {
            now,
            getCoreSnapshot: async () => coreSnapshot
          });
          const degraded24h = degradedModel.payload.pools[0].period_metrics['24h'];
          assert.equal(degraded24h.live_overlay, false);
          assert.equal(degraded24h.volume_usd, 500);
          assert.equal(degraded24h.fees_usd, 5);
          assert.equal(degraded24h.window_end, '2026-12-04T19:15:00.000Z');
          assert.equal(degradedModel.payload.live.active, false);

          // 4. Error path preserves storage-managed metadata + provenance alongside last_error
          await markPoolAnalysisRollingFailure(client, asset, 'transient error');
          const afterErr = (await client.query(
            'select metadata_json from source_observations where namespace = $1 and identity = $2',
            [POOL_ANALYSIS_ROLLING_NAMESPACE, asset]
          )).rows[0];
          assert.equal(afterErr.metadata_json.last_error, 'transient error');
          assert.equal(afterErr.metadata_json.storage_tag, 'preserve-me');
          assert.equal(afterErr.metadata_json.periods['24h'].valuationBasis, 'ws-block-swaps');

          // 5. Daily row tail folding across midnight clamps strictly to day end and excludes next day's swaps
          await client.query('truncate pool_analysis_swap_blocks cascade');
          await savePoolAnalysisSwapBlocks(client, [
            makeBlock(9000, '2026-12-04T23:44:55.000000000Z', { runePriceUsdE8: '50000000' }),
            makeBlock(9001, '2026-12-04T23:50:00.000000000Z', {
              runePriceUsdE8: '50000000',
              pools: [{ asset, volumeRuneE8: '20000000000', feesRuneE8: '200000000', swapCount: 1 }]
            }),
            makeBlock(9002, '2026-12-05T00:00:05.000000000Z', {
              runePriceUsdE8: '50000000',
              pools: [{ asset, volumeRuneE8: '99900000000', feesRuneE8: '999000000', swapCount: 1 }]
            })
          ]);
          const clampedTail = await loadDailyRowTailFromBlocks(client, {
            asset,
            cutoffIso: '2026-12-04T23:45:00.000Z',
            dayEndIso: '2026-12-05T00:00:00.000Z'
          });
          assert.equal(clampedTail.ok, true);
          assert.equal(clampedTail.clampedToDayEnd, true);
          assert.equal(clampedTail.volume_rune_e8, '20000000000', 'must include only Dec 4 23:50 swap and exclude Dec 5 00:00:05 swap');
          assert.equal(clampedTail.volume_usd_e2, '10000');

          // Verify loadPoolAnalysisSeries returns interval_start, interval_end, completed_at
          const seriesRows = await loadPoolAnalysisSeries(client, asset);
          assert.equal(seriesRows.length, 1);
          assert.ok(seriesRows[0].interval_end);
          assert.equal(seriesRows[0].completed_at, null);
          assert.equal(seriesRows[0].partial, true);
        });
      });
    } finally {
      try {
        if (connected) await admin.query('rollback');
        if (schemaCreated) await admin.query(`drop schema ${quotedSchema} cascade`);
      } finally {
        await admin.end();
      }
    }
  });
