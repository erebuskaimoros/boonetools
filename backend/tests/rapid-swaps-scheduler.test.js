import test from 'node:test';
import assert from 'node:assert/strict';

process.env.DATABASE_URL ||= 'postgres://test:test@127.0.0.1:1/test';

const { mergePendingCandidateBatches } = await import('../src/shared/rapid-swap-candidates.js');
const {
  buildSchedulerScanPlan,
  runRapidSwapsScheduler
} = await import('../src/jobs/rapid-swaps-scheduler.js');
const { config } = await import('../src/lib/config.js');

function buildCandidate(hintKey) {
  return { hint_key: hintKey };
}

test('mergePendingCandidateBatches prioritizes fresh rows, keeps aged rows, and de-dupes overlaps', () => {
  const freshRows = [
    buildCandidate('fresh-3'),
    buildCandidate('fresh-2'),
    buildCandidate('shared')
  ];
  const agedRows = [
    buildCandidate('aged-1'),
    buildCandidate('shared'),
    buildCandidate('aged-2')
  ];
  const fillerRows = [
    buildCandidate('fill-1'),
    buildCandidate('aged-1')
  ];

  const result = mergePendingCandidateBatches([freshRows, agedRows, fillerRows], 5);

  assert.deepEqual(
    result.map((row) => row.hint_key),
    ['fresh-3', 'fresh-2', 'shared', 'aged-1', 'aged-2']
  );
});

test('mergePendingCandidateBatches respects the requested limit', () => {
  const result = mergePendingCandidateBatches([
    [buildCandidate('fresh-1'), buildCandidate('fresh-2')],
    [buildCandidate('aged-1')]
  ], 2);

  assert.deepEqual(
    result.map((row) => row.hint_key),
    ['fresh-1', 'fresh-2']
  );
});

test('buildSchedulerScanPlan respects configured page budgets instead of hardcoding 1-page scans', () => {
  const nowMs = Date.parse('2026-12-04T19:30:00Z');
  const normalPlan = buildSchedulerScanPlan({
    last_scanned_height: 28950000,
    last_scanned_at: '2026-12-04T19:00:00Z',
    stats_json: {}
  }, null, { nowMs });

  assert.equal(normalPlan.shouldScan, true);
  assert.equal(normalPlan.head.maxPages, config.rapidSwapsNormalHeadPages);
  assert.ok(normalPlan.head.maxPages > 1);

  const laggingPlan = buildSchedulerScanPlan({
    last_scanned_height: 28950000,
    last_scanned_at: '2026-12-04T19:00:00Z',
    stats_json: {
      lagging: true,
      catchup_next_page_token: 'tok-1',
      catchup_stop_below_height: 28948200
    }
  }, null, { nowMs });

  assert.equal(laggingPlan.shouldScan, true);
  assert.equal(laggingPlan.head.maxPages, config.rapidSwapsLaggingHeadPages);
  assert.equal(laggingPlan.catchup.maxPages, config.rapidSwapsCatchupPages);
});

test('buildSchedulerScanPlan skips Midgard scans when finalize_block_events WS listener is healthy even if prior state was lagging', () => {
  const nowMs = Date.parse('2026-12-04T19:30:00Z');
  const plan = buildSchedulerScanPlan({
    last_scanned_height: 28953500,
    last_scanned_at: '2026-12-04T19:00:00Z',
    stats_json: {
      lagging: true,
      catchup_next_page_token: 'stale-token',
      catchup_stop_below_height: 28951700
    }
  }, {
    finished_at: '2026-12-04T19:29:30Z',
    status: 'running',
    stats_json: {
      ws_mode: 'finalize_block_events',
      last_block: 28953550,
      last_block_received_at: '2026-12-04T19:29:50Z',
      uptime_seconds: 1200,
      blocks_processed: 200
    }
  }, { nowMs });

  assert.equal(plan.shouldScan, false);
  assert.equal(plan.skipReason, 'listener_healthy');
  assert.equal(plan.wsGapBlocks, 50);
});

test('runRapidSwapsScheduler performs 0 Midgard calls, repairs short WS gaps via RPC, and clears lagging when WS listener is healthy', async () => {
  const nowMs = Date.parse('2026-12-04T19:30:00Z');
  let midgardScanCalls = 0;
  let sourceStatusArgs = null;
  let repairArgs = null;
  let watermarkArgs = null;
  let pruned = false;

  const fakeClient = {
    query: async (sql, params) => {
      if (sql.includes('insert into rapid_swap_job_runs')) return { rows: [{ id: 'job-1' }] };
      if (sql.includes('from rapid_swap_sync_state')) {
        return {
          rows: [{
            sync_key: 'rapid-swaps-canonical',
            last_scanned_height: 28953500,
            last_scanned_at: '2026-12-04T19:00:00Z',
            stats_json: { lagging: true }
          }]
        };
      }
      if (sql.includes('from rapid_swap_job_runs') && params?.[0] === 'rapid-swaps-ws-listener') {
        return {
          rows: [{
            finished_at: '2026-12-04T19:29:30Z',
            status: 'running',
            stats_json: {
              ws_mode: 'finalize_block_events',
              last_block: 28953520,
              last_block_received_at: '2026-12-04T19:29:50Z',
              uptime_seconds: 1200,
              blocks_processed: 200,
              latest_swap_action: {
                height: 28953520,
                date: '2026-12-04T19:29:50Z',
                tx_id: 'WS_LATEST',
                source_asset: 'BTC.BTC',
                target_asset: 'ETH.ETH'
              }
            }
          }]
        };
      }
      if (sql.includes('from rapid_swap_candidates')) return { rows: [{ count: '0' }] };
      return { rows: [] };
    }
  };

  const result = await runRapidSwapsScheduler({
    nowMs,
    lockRunner: async (_key, fn) => fn(fakeClient),
    getThorNodeCoreSnapshot: async () => ({
      payload: { mimir: {}, inbound_addresses: [], lastblock: [{ thorchain: 28953520 }] }
    }),
    fetchRapidSwapSourceStatus: async (args) => {
      sourceStatusArgs = args;
      return { status: 'active', midgard: { status: 'ws_active', latest_swap_action: args.wsLatestSwapAction } };
    },
    fetchRapidSwapRows: async () => {
      midgardScanCalls += 1;
      return { rows: [] };
    },
    repairRapidSwapBlockGap: async (_client, args) => {
      repairArgs = args;
      return { repairedBlocks: 20, ingested: 2, deferred: 0, truncated: false, reachedHeight: 28953520 };
    },
    advanceRapidSwapSyncWatermark: async (_client, args) => {
      watermarkArgs = args;
      return null;
    },
    pruneResolvedRapidSwapCandidates: async () => {
      pruned = true;
      return 5;
    }
  });

  assert.equal(result.ok, true);
  assert.equal(result.stats.skip_reason, 'listener_healthy');
  assert.equal(midgardScanCalls, 0);
  assert.equal(sourceStatusArgs.skipMidgardProbe, true);
  assert.equal(sourceStatusArgs.wsLatestSwapAction.tx_id, 'WS_LATEST');
  assert.deepEqual(repairArgs, { fromHeight: 28953501, toHeight: 28953520, maxBlocks: 150 });
  assert.equal(watermarkArgs.height, 28953520);
  assert.equal(watermarkArgs.clearLagging, true);
  assert.equal(pruned, true);
  assert.equal(result.stats.candidates_pruned, 5);
  assert.equal(result.stats.rapid_swaps_upserted, 2);
});
