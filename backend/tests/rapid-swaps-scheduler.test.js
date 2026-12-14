import test from 'node:test';
import assert from 'node:assert/strict';

process.env.DATABASE_URL ||= 'postgres://test:test@127.0.0.1:1/test';

const { mergePendingCandidateBatches } = await import('../src/shared/rapid-swap-candidates.js');
const {
  buildSchedulerScanPlan,
  resolvePendingCandidates,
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

test('runRapidSwapsScheduler makes 0 RPC calls on contiguous WS blocks and advances watermark to contiguous_through_height', async () => {
  const nowMs = Date.parse('2026-12-04T22:05:00Z');
  let repairCalls = 0;
  let midgardScanCalls = 0;
  let watermarkArgs = null;

  const fakeClient = {
    query: async (sql, params) => {
      if (sql.includes('insert into rapid_swap_job_runs')) return { rows: [{ id: 'job-zero-gap' }] };
      if (sql.includes('from rapid_swap_sync_state')) {
        return {
          rows: [{
            sync_key: 'rapid-swaps-canonical',
            last_scanned_height: 28955000,
            last_scanned_at: '2026-12-04T22:00:00Z',
            stats_json: { lagging: true }
          }]
        };
      }
      if (sql.includes('from rapid_swap_job_runs') && params?.[0] === 'rapid-swaps-ws-listener') {
        return {
          rows: [{
            finished_at: '2026-12-04T22:04:50Z',
            status: 'running',
            stats_json: {
              ws_mode: 'finalize_block_events',
              last_block: 28955046,
              contiguous_since_height: 28954547,
              contiguous_through_height: 28955045,
              last_block_received_at: '2026-12-04T22:04:55Z',
              uptime_seconds: 3600,
              blocks_processed: 500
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
      payload: { mimir: {}, inbound_addresses: [], lastblock: [{ thorchain: 28955046 }] }
    }),
    fetchRapidSwapSourceStatus: async () => ({ status: 'active', midgard: { status: 'ws_active' } }),
    fetchRapidSwapRows: async () => { midgardScanCalls += 1; return { rows: [] }; },
    repairRapidSwapBlockGap: async () => { repairCalls += 1; return { repairedBlocks: 0, ingested: 0 }; },
    advanceRapidSwapSyncWatermark: async (_client, args) => { watermarkArgs = args; return null; },
    pruneResolvedRapidSwapCandidates: async () => 0
  });

  assert.equal(result.ok, true);
  assert.equal(result.stats.skip_reason, 'listener_healthy');
  assert.equal(midgardScanCalls, 0);
  assert.equal(repairCalls, 0);
  assert.equal(result.stats.ws_gap_blocks, 0);
  assert.equal(result.stats.rpc_gap_repair, null);
  assert.equal(watermarkArgs.height, 28955045);
  assert.equal(watermarkArgs.clearLagging, true);
});

test('runRapidSwapsScheduler repairs only the pre-span missing blocks [last_scanned+1 .. contiguous_since-1] and advances watermark to contiguous_through', async () => {
  const nowMs = Date.parse('2026-12-04T22:10:00Z');
  let repairArgs = null;
  let watermarkArgs = null;

  const fakeClient = {
    query: async (sql, params) => {
      if (sql.includes('insert into rapid_swap_job_runs')) return { rows: [{ id: 'job-pre-gap' }] };
      if (sql.includes('from rapid_swap_sync_state')) {
        return {
          rows: [{
            sync_key: 'rapid-swaps-canonical',
            last_scanned_height: 28955000,
            last_scanned_at: '2026-12-04T22:00:00Z',
            stats_json: { lagging: true }
          }]
        };
      }
      if (sql.includes('from rapid_swap_job_runs') && params?.[0] === 'rapid-swaps-ws-listener') {
        return {
          rows: [{
            finished_at: '2026-12-04T22:09:50Z',
            status: 'running',
            stats_json: {
              ws_mode: 'finalize_block_events',
              last_block: 28955100,
              contiguous_since_height: 28955025,
              contiguous_through_height: 28955099,
              last_block_received_at: '2026-12-04T22:09:55Z',
              uptime_seconds: 1200,
              blocks_processed: 75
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
      payload: { mimir: {}, inbound_addresses: [], lastblock: [{ thorchain: 28955100 }] }
    }),
    fetchRapidSwapSourceStatus: async () => ({ status: 'active', midgard: { status: 'ws_active' } }),
    repairRapidSwapBlockGap: async (_client, args) => {
      repairArgs = args;
      return { repairedBlocks: 24, ingested: 1, deferred: 0, truncated: false, reachedHeight: 28955024 };
    },
    advanceRapidSwapSyncWatermark: async (_client, args) => { watermarkArgs = args; return null; },
    pruneResolvedRapidSwapCandidates: async () => 0
  });

  assert.equal(result.ok, true);
  assert.equal(result.stats.ws_gap_blocks, 24);
  assert.deepEqual(repairArgs, { fromHeight: 28955001, toHeight: 28955024, maxBlocks: 150 });
  assert.equal(watermarkArgs.height, 28955099);
  assert.equal(watermarkArgs.clearLagging, true);
  assert.equal(result.stats.rapid_swaps_upserted, 1);
});

test('runRapidSwapsScheduler handles pre-span gap > maxBlocks without RPC loop and preserves watermark on transient repair failure', async () => {
  const nowMs = Date.parse('2026-12-04T22:15:00Z');

  // 1. Pre-span gap > 150 blocks (e.g. first rollout): 0 RPC calls, advances watermark to contiguous_through so next tick is 0-gap
  let largeGapRepairCalls = 0;
  let largeGapWatermark = null;
  const makeClient = (lastScannedHeight, wsSince, wsThrough) => ({
    query: async (sql, params) => {
      if (sql.includes('insert into rapid_swap_job_runs')) return { rows: [{ id: 'job-edge' }] };
      if (sql.includes('from rapid_swap_sync_state')) {
        return {
          rows: [{
            sync_key: 'rapid-swaps-canonical',
            last_scanned_height: lastScannedHeight,
            last_scanned_at: '2026-12-04T20:00:00Z',
            stats_json: { lagging: true }
          }]
        };
      }
      if (sql.includes('from rapid_swap_job_runs') && params?.[0] === 'rapid-swaps-ws-listener') {
        return {
          rows: [{
            finished_at: '2026-12-04T22:14:50Z',
            status: 'running',
            stats_json: {
              ws_mode: 'finalize_block_events',
              last_block: wsThrough,
              contiguous_since_height: wsSince,
              contiguous_through_height: wsThrough,
              last_block_received_at: '2026-12-04T22:14:55Z',
              uptime_seconds: 1200,
              blocks_processed: 100
            }
          }]
        };
      }
      if (sql.includes('from rapid_swap_candidates')) return { rows: [{ count: '0' }] };
      return { rows: [] };
    }
  });

  const largeGapResult = await runRapidSwapsScheduler({
    nowMs,
    lockRunner: async (_key, fn) => fn(makeClient(28946669, 28954547, 28955100)),
    getThorNodeCoreSnapshot: async () => ({ payload: { mimir: {}, inbound_addresses: [], lastblock: [{ thorchain: 28955100 }] } }),
    fetchRapidSwapSourceStatus: async () => ({ status: 'active', midgard: { status: 'ws_active' } }),
    repairRapidSwapBlockGap: async () => { largeGapRepairCalls += 1; return {}; },
    advanceRapidSwapSyncWatermark: async (_client, args) => { largeGapWatermark = args; return null; },
    pruneResolvedRapidSwapCandidates: async () => 0
  });
  assert.equal(largeGapRepairCalls, 0);
  assert.equal(largeGapResult.stats.rpc_gap_repair.skipped, true);
  assert.equal(largeGapResult.stats.rpc_gap_repair.reason, 'gap_exceeds_max_blocks');
  assert.equal(largeGapWatermark.height, 28955100);
  assert.equal(largeGapWatermark.clearLagging, true);

  // 2. Bounded gap <= 150 where RPC repair fails transiently: does NOT advance watermark over the un-repaired gap
  let failedWatermarkCalls = 0;
  const failedRepairResult = await runRapidSwapsScheduler({
    nowMs,
    lockRunner: async (_key, fn) => fn(makeClient(28955000, 28955025, 28955100)),
    getThorNodeCoreSnapshot: async () => ({ payload: { mimir: {}, inbound_addresses: [], lastblock: [{ thorchain: 28955100 }] } }),
    fetchRapidSwapSourceStatus: async () => ({ status: 'active', midgard: { status: 'ws_active' } }),
    repairRapidSwapBlockGap: async () => { throw new Error('rpc 503'); },
    advanceRapidSwapSyncWatermark: async () => { failedWatermarkCalls += 1; return null; },
    pruneResolvedRapidSwapCandidates: async () => 0
  });
  assert.equal(failedRepairResult.ok, true);
  assert.equal(failedRepairResult.stats.rpc_gap_repair.error, 'rpc 503');
  assert.equal(failedWatermarkCalls, 0);
});

test('resolvePendingCandidates stops immediately on rate limit without incrementing attempts and caps live lookups per run', async () => {
  const candidates = Array.from({ length: 5 }, (_, idx) => ({
    hint_key: `hint-${idx + 1}`,
    tx_id: `TX_${idx + 1}`,
    status: 'pending',
    attempts: 2,
    first_seen_at: '2026-12-14T00:00:00.000Z',
    raw_hint: { interval: 0, quantity: 3, count: 3 }
  }));

  let upsertPayload = [];
  const makeClient = (rows) => ({
    async query(sql, params = []) {
      if (sql.includes('from rapid_swap_candidates')) {
        return { rows };
      }
      if (sql.toLowerCase().includes('insert into') && sql.includes('rapid_swap_candidates')) {
        upsertPayload.push(params);
      }
      return { rows: [] };
    }
  });

  // 1. Breaks immediately on rateLimited / ProviderCooldownError and preserves attempts = 2
  const seenOnCooldown = [];
  const cooldownRes = await resolvePendingCandidates(makeClient(candidates), {}, {
    candidateLookupDelayMs: 0,
    resolveRapidSwapHint: async (candidate) => {
      seenOnCooldown.push(candidate.tx_id);
      return {
        row: null,
        hint: candidate,
        resolvedBy: '',
        rateLimited: true,
        error: Object.assign(new Error('Provider cooling down'), { name: 'ProviderCooldownError' })
      };
    }
  });
  assert.deepEqual(seenOnCooldown, ['TX_1']);
  assert.equal(cooldownRes.rateLimited, true);
  assert.equal(cooldownRes.liveLookups, 1);
  assert.equal(cooldownRes.deferred, 1);
  assert.equal(cooldownRes.errored, 0);
  // Ensure the written attempt count remained 2 (not incremented to 3)
  assert.equal(upsertPayload.length, 1);
  assert.ok(upsertPayload[0].includes(2));
  assert.equal(upsertPayload[0].includes(3), false);

  // 2. Respects maxLiveCandidateLookups cap per run
  const seenCapped = [];
  const cappedRes = await resolvePendingCandidates(makeClient(candidates), {}, {
    candidateLookupDelayMs: 0,
    maxLiveCandidateLookups: 2,
    resolveRapidSwapHint: async (candidate) => {
      seenCapped.push(candidate.tx_id);
      return { row: null, hint: candidate, resolvedBy: '' };
    }
  });
  assert.deepEqual(seenCapped, ['TX_1', 'TX_2']);
  assert.equal(cappedRes.liveLookups, 2);
  assert.equal(cappedRes.rateLimited, false);
});
