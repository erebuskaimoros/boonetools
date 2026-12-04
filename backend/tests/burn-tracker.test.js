import test from 'node:test';
import assert from 'node:assert/strict';

import {
  bankRuneSupplyBase,
  applyBurnTrackerLiveOverlay,
  incomeBurnBase,
  parseBurnTrackerInterval,
  resolveSystemIncomeBurnRate,
  runningBurnTotals
} from '../../shared/burn-tracker/model.js';
import {
  observeSystemIncomeBurnBlock,
  parseSystemIncomeBurnEvents
} from '../src/shared/burn-tracker-blocks.js';
import {
  fetchBurnTrackerDailyHistory,
  ingestBurnTrackerHistory
} from '../src/shared/burn-tracker-ingestion.js';
import { loadBurnTrackerLiveOverlay } from '../src/shared/burn-tracker-store.js';
import { repairSystemIncomePolBlocks } from '../src/shared/system-income-pol-repair.js';
import { buildBurnTrackerReadModel } from '../src/shared/burn-tracker.js';
import { runBurnTrackerBackfill, runBurnTrackerScheduler } from '../src/jobs/burn-tracker.js';
import { MidgardBudgetDeferredError } from '../src/lib/midgard-request-budget.js';

test('Burn Tracker selects only the Midgard income_burn lane and preserves base-unit precision', () => {
  const interval = {
    startTime: '1727308800',
    endTime: '1727395200',
    runePriceUSD: '4.125',
    pools: [
      { pool: 'BTC.BTC', earnings: '999999999' },
      { pool: 'income_burn', earnings: '15519567', rewards: '15519567' }
    ]
  };
  assert.equal(incomeBurnBase(interval), '15519567');
  assert.deepEqual(parseBurnTrackerInterval(interval), {
    day: '2024-09-26',
    burn_e8: '15519567',
    rune_price_usd: '4.125',
    interval_start: '2024-09-26T00:00:00.000Z',
    interval_end: '2024-09-27T00:00:00.000Z',
    partial: false,
    source: 'liquify-midgard-earnings',
    source_json: interval
  });
});

test('Burn Tracker honors a zero Mimir and falls back to the compiled constant only when unset', () => {
  assert.deepEqual(resolveSystemIncomeBurnRate(
    { SYSTEMINCOMEBURNRATEBPS: 0 },
    { int_64_values: { SystemIncomeBurnRateBps: 1 } }
  ), { bps: 0, percent: 0, source: 'mimir' });
  assert.deepEqual(resolveSystemIncomeBurnRate(
    {},
    { int_64_values: { SystemIncomeBurnRateBps: 1 } }
  ), { bps: 1, percent: 0.01, source: 'constant' });
  assert.deepEqual(resolveSystemIncomeBurnRate({ SYSTEMINCOMEBURNRATEBPS: 500 }, {}), {
    bps: 500,
    percent: 5,
    source: 'mimir'
  });
});

test('Burn Tracker keeps total supply and cumulative burns as integer strings', () => {
  assert.equal(bankRuneSupplyBase({
    amount: { denom: 'rune', amount: '35402165993252075' }
  }), '35402165993252075');
  assert.deepEqual(runningBurnTotals([
    { day: '2024-09-26', burn_e8: '9007199254740993' },
    { day: '2024-09-27', burn_e8: '7' }
  ]).map((row) => row.cumulative_burn_e8), [
    '9007199254740993',
    '9007199254741000'
  ]);
  assert.deepEqual(runningBurnTotals([
    { day: '2024-09-26', burn_e8: '1' },
    { day: '2024-09-27', burn_e8: null },
    { day: '2024-09-28', burn_e8: '2' }
  ]).map((row) => row.cumulative_burn_e8), ['1', null, null]);
});

test('Burn Tracker parses exact per-block rewards burns and overlays them without losing precision', () => {
  assert.equal(parseSystemIncomeBurnEvents([
    {
      type: 'rewards',
      attributes: [
        { key: 'bond_reward', value: '99' },
        { key: 'income_burn', value: '9007199254740993' }
      ]
    }
  ]), '9007199254740993');
  assert.equal(parseSystemIncomeBurnEvents([
    {
      type: Buffer.from('rewards').toString('base64'),
      attributes: [{
        key: Buffer.from('income_burn').toString('base64'),
        value: Buffer.from('7').toString('base64')
      }]
    }
  ]), '7');

  const payload = applyBurnTrackerLiveOverlay({
    as_of: '2026-08-23T12:00:00Z',
    summary: {
      total_burned_e8: '201000000000000',
      current_supply_e8: '35400000000000000'
    },
    daily: [{
      day: '2026-08-23',
      burn_e8: '100000000',
      cumulative_burn_e8: '201000000000000',
      partial: true
    }]
  }, {
    days: [{ day: '2026-08-23', burn_e8: '9007199254740993' }],
    through_height: 123,
    through_time: '2026-08-23T12:00:06Z'
  });
  assert.equal(payload.summary.total_burned_e8, '9208199254740993');
  assert.equal(payload.summary.current_supply_e8, '26392800745259007');
  assert.equal(payload.daily[0].burn_e8, '9007199354740993');
  assert.equal(payload.live.through_height, 123);
});

test('Burn Tracker parses paginated daily earnings without treating an absent route lane as missing coverage', async () => {
  const calls = [];
  const result = await fetchBurnTrackerDailyHistory({
    startDate: '2024-09-26',
    endDate: '2024-09-27',
    skipDelay: true,
    fetchMidgard: async (path) => {
      calls.push(path);
      return {
        intervals: [
          { startTime: '1727308800', endTime: '1727395200', runePriceUSD: '4', pools: [{ pool: 'income_burn', earnings: '10' }] },
          { startTime: '1727395200', endTime: '1727481600', runePriceUSD: '4.1', pools: [] }
        ],
        meta: {}
      };
    }
  });
  assert.equal(calls.length, 1);
  assert.match(calls[0], /interval=day/);
  assert.deepEqual(result.rows.map((row) => [row.day, row.burn_e8]), [
    ['2024-09-26', '10'],
    ['2024-09-27', '0']
  ]);
});

test('Burn Tracker ingestion replaces the interval bucket with the live partial UTC day', async () => {
  let persisted = [];
  let syncState;
  const result = await ingestBurnTrackerHistory({ id: 'db' }, {
    now: new Date('2024-09-27T12:00:00Z'),
    getSyncState: async () => null,
    loadPendingDays: async () => ['2024-09-26'],
    loadTotals: async () => ({ complete: true, completed_burn_e8: '10', current_burn_e8: '7' }),
    fetchMidgard: async () => ({ database: true, inSync: true, lastAggregated: { height: 1, timestamp: 1727438400 } }),
    loadCoverage: async () => ({ first_day: null }),
    fetchDaily: async () => ({
      pages: 1,
      rows: [
        { day: '2024-09-26', burn_e8: '10', rune_price_usd: '4', partial: false,
          interval_start: '2024-09-26T00:00:00Z', interval_end: '2024-09-27T00:00:00Z', source_json: { pools: [] } },
        { day: '2024-09-27', burn_e8: '0', partial: false }
      ]
    }),
    fetchCurrent: async () => ({ day: '2024-09-27', burn_e8: '7', partial: true }),
    fetchAllTime: async () => ({ burn_e8: '17' }),
    upsert: async (_client, rows) => { persisted.push(...rows); return rows.length; },
    updateSyncState: async (_client, state) => { syncState = state; }
  });
  assert.equal(result.all_time_burn_e8, '17');
  assert.deepEqual(persisted.sort((a, b) => a.day.localeCompare(b.day)).map((row) => [row.day, row.burn_e8, row.partial]), [
    ['2024-09-26', '10', false],
    ['2024-09-27', '7', true]
  ]);
  assert.equal(syncState.lastCompletedDay, '2024-09-26');
});

test('Burn Tracker read model combines stored burns with existing core Mimir, constants, and supply', async () => {
  const result = await buildBurnTrackerReadModel({ id: 'db' }, {
    now: new Date('2024-09-28T12:00:00Z'),
    startDate: '2024-09-26',
    loadDays: async () => [
      { day: '2024-09-26', burn_e8: '10', rune_price_usd: '4', partial: false, source: 'midgard' },
      { day: '2024-09-27', burn_e8: '20', rune_price_usd: '4.2', partial: false, source: 'midgard' },
      { day: '2024-09-28', burn_e8: '5', rune_price_usd: '4.3', partial: true, source: 'midgard-live' }
    ],
    loadCoverage: async () => ({ observed_days: 3, source_updated_at: '2024-09-28T12:00:00Z' }),
    getSyncState: async () => ({
      last_completed_day: '2024-09-27',
      last_error: '',
      stats_json: { all_time_burn_e8: '35' },
      updated_at: '2024-09-28T12:00:00Z'
    }),
    getCoreSnapshot: async () => ({
      payload: {
        mimir: { SYSTEMINCOMEBURNRATEBPS: 500 },
        constants: { int_64_values: { SystemIncomeBurnRateBps: 1 } },
        rune_supply: { amount: { denom: 'rune', amount: '35402165993252075' } },
        source_updated_at: '2024-09-28T12:00:00Z'
      }
    })
  });
  assert.deepEqual(result.payload.summary, {
    total_burned_e8: '35',
    current_supply_e8: '35402165993252075',
    burn_rate_bps: 500,
    burn_rate_percent: 5
  });
  assert.deepEqual(result.payload.daily.map((row) => row.cumulative_burn_e8), ['10', '30', '35']);
  assert.deepEqual(result.payload.coverage.missing_days, []);
});

test('scheduled and manual Burn Tracker jobs share the isolated lock and publish the read model', async () => {
  const calls = [];
  const common = {
    now: new Date('2024-09-28T12:00:00Z'),
    lockRunner: async (key, callback) => {
      calls.push(['lock', key]);
      return callback({ id: 'db' });
    },
    ingest: async (_client, options) => {
      calls.push(['ingest', Boolean(options.full)]);
      return { rows: 1 };
    },
    publish: async (options) => {
      calls.push(['publish', options.modelKey]);
      await options.build();
      return { ok: true };
    },
    buildReadModel: async () => ({ payload: {} })
  };
  await runBurnTrackerScheduler(common);
  await runBurnTrackerBackfill(common);
  assert.deepEqual(calls, [
    ['lock', 'boonetools:system-income-burn'],
    ['ingest', false],
    ['publish', 'system-income-burn:v1'],
    ['lock', 'boonetools:system-income-burn'],
    ['ingest', true],
    ['publish', 'system-income-burn:v1']
  ]);
});

test('observeSystemIncomeBurnBlock distinguishes observed zero burn from unobserved payloads', () => {
  assert.deepEqual(observeSystemIncomeBurnBlock({ result: { finalize_block_events: [] } }), {
    observed: true,
    burnE8: '0'
  });
  assert.deepEqual(observeSystemIncomeBurnBlock({
    result: {
      finalize_block_events: [{
        type: 'rewards',
        attributes: [
          { key: 'LTC', value: 'ZEC' },
          { key: 'income_burn', value: '42' }
        ]
      }]
    }
  }), { observed: true, burnE8: '42' });
  assert.deepEqual(observeSystemIncomeBurnBlock({ result: {} }), {
    observed: false,
    burnE8: null
  });
});

test('Burn Tracker ingestion uses contiguous block burns with 0 Midgard calls and falls back on gaps', async () => {
  let midgardCurrentCalls = 0;
  let persisted = [];
  let syncState;
  const blockResult = await ingestBurnTrackerHistory({ id: 'db' }, {
    now: new Date('2026-10-20T12:00:00Z'),
    getSyncState: async () => ({
      last_completed_day: '2026-10-19',
      stats_json: {
        all_time_burn_e8: '100',
        reconciled_at: '2026-10-20T01:00:00Z'
      }
    }),
    loadPendingDays: async () => [],
    loadCurrentDayBlocks: async () => ({
      complete: true,
      day: '2026-10-20',
      burn_e8: '250000000',
      first_height: 28_000_001,
      last_height: 28_000_500,
      through_height: 28_000_500,
      through_time: '2026-10-20T11:59:54.000Z',
      observed_blocks: 500,
      expected_blocks: 500
    }),
    getCoreSnapshot: async () => ({
      payload: { network: { rune_price_in_tor: '125000000' } }
    }),
    fetchCurrent: async () => {
      midgardCurrentCalls += 1;
      return { day: '2026-10-20', burn_e8: '999', partial: true };
    },
    loadTotals: async () => ({ complete: true, completed_burn_e8: '100', current_burn_e8: '250000000' }),
    upsert: async (_client, rows) => { persisted.push(...rows); return rows.length; },
    updateSyncState: async (_client, state) => { syncState = state; }
  });
  assert.equal(midgardCurrentCalls, 0);
  assert.equal(persisted[0].burn_e8, '250000000');
  assert.equal(persisted[0].rune_price_usd, '1.25000000');
  assert.equal(persisted[0].source, 'thorchain-ws-rewards-live');
  assert.equal(blockResult.current_day_through_height, 28_000_500);
  assert.equal(syncState.stats.current_day_through_height, 28_000_500);

  // Block gap falls back fail-closed to Midgard live current day.
  persisted = [];
  const gapResult = await ingestBurnTrackerHistory({ id: 'db' }, {
    now: new Date('2026-10-20T12:05:00Z'),
    getSyncState: async () => ({
      last_completed_day: '2026-10-19',
      stats_json: {
        all_time_burn_e8: '100',
        reconciled_at: '2026-10-20T01:00:00Z'
      }
    }),
    loadPendingDays: async () => [],
    loadCurrentDayBlocks: async () => ({ complete: false, reason: 'block_gap' }),
    fetchCurrent: async () => {
      midgardCurrentCalls += 1;
      return { day: '2026-10-20', burn_e8: '260000000', rune_price_usd: '1.26', partial: true, source: 'liquify-midgard-earnings-live' };
    },
    loadTotals: async () => ({ complete: true, completed_burn_e8: '100', current_burn_e8: '260000000' }),
    upsert: async (_client, rows) => { persisted.push(...rows); return rows.length; },
    updateSyncState: async () => {}
  });
  assert.equal(midgardCurrentCalls, 1);
  assert.equal(persisted[0].burn_e8, '260000000');
  assert.equal(gapResult.current_day_through_height, 0);
  assert.equal(gapResult.current_day_fallback_reason, 'block_gap');
});

test('loadBurnTrackerLiveOverlay anchors by height when afterHeight is supplied', async () => {
  const queries = [];
  const client = {
    query: async (sql, params = []) => {
      queries.push({ sql, params });
      if (params[0] === 28_000_500) {
        return { rows: [{ day: '2026-10-20', burn_e8: '15' }] };
      }
      return { rows: [{ height: '28000505', block_time: '2026-10-20T12:00:30Z' }] };
    }
  };
  const overlay = await loadBurnTrackerLiveOverlay(client, '2026-10-20T12:00:00Z', { afterHeight: 28_000_500 });
  assert.deepEqual(overlay, {
    days: [{ day: '2026-10-20', burn_e8: '15' }],
    through_height: 28_000_505,
    through_time: '2026-10-20T12:00:30Z'
  });
  assert.deepEqual(queries[0].params, [28_000_500]);
});

test('SIPOL repair extracts rewards.income_burn from /block_results with zero extra RPC calls', async () => {
  const rpcCalls = [];
  const savedBlocks = [];
  const savedHeaders = [];
  const client = {
    query: async (sql, params = []) => {
      if (sql.includes('from generate_series') && sql.includes('limit')) {
        return { rows: [{ height: '27636623' }, { height: '27636624' }] };
      }
      if (sql.includes('select exists')) {
        return { rows: [{ missing: false }] };
      }
      if (sql.includes('from chain_block_headers where height between')) {
        return {
          rows: [
            { height: '27636623', block_hash: 'H1', block_time: '2026-08-31T00:00:00Z', has_swap_events: false, source: 'thorchain-rpc-repair', system_income_burn_e8: null, system_income_pol_observed: false },
            { height: '27636624', block_hash: 'H2', block_time: '2026-08-31T00:00:06Z', has_swap_events: false, source: 'thorchain-rpc-repair', system_income_burn_e8: null, system_income_pol_observed: false }
          ]
        };
      }
      if (sql.includes('insert into chain_block_headers')) {
        savedHeaders.push(params);
        return { rows: [], rowCount: 2 };
      }
      if (sql.includes('insert into system_income_pol_blocks')) {
        savedBlocks.push(...JSON.parse(params[0]));
        return { rows: [], rowCount: 2 };
      }
      return { rows: [], rowCount: 0 };
    }
  };

  const result = await repairSystemIncomePolBlocks(client, {
    activationHeight: 27_636_623,
    headHeight: 27_636_624,
    fetchRpc: async (path, params) => {
      rpcCalls.push({ path, params });
      if (Number(params.height) === 27_636_623) {
        return {
          result: {
            height: '27636623',
            finalize_block_events: [{
              type: 'rewards',
              attributes: [{ key: 'pol_reserve_reward', value: '10' }, { key: 'income_burn', value: '55' }]
            }]
          }
        };
      }
      return { result: { height: '27636624', finalize_block_events: [] } };
    }
  });

  assert.equal(result.repaired, 2);
  assert.equal(rpcCalls.length, 2);
  assert.equal(savedBlocks.find((row) => row.height === 27_636_623).income_burn_e8, '55');
  assert.equal(savedBlocks.find((row) => row.height === 27_636_624).income_burn_e8, '0');
  assert.equal(savedHeaders.length, 1);
});

test('Burn Tracker handles MidgardBudgetDeferredError during current-day fallback without crashing and still publishes read model with deferral warning', async () => {
  const deferredError = new MidgardBudgetDeferredError({
    providerKey: 'midgard:gateway.liquify.com:test',
    retryAt: '2026-12-05T00:00:00.000Z',
    reason: 'total-day',
    now: Date.parse('2026-12-04T23:01:00.000Z')
  });
  let syncStateSaved = null;
  let pendingMidgardCalls = 0;
  let allTimeCalls = 0;
  let upserts = 0;
  let publishedModel = null;

  const result = await runBurnTrackerScheduler({
    now: new Date('2026-12-04T23:01:00.000Z'),
    lockRunner: async (_key, fn) => fn({ id: 'db' }),
    ingest: (client, opts) => ingestBurnTrackerHistory(client, {
      ...opts,
      configuredStartDate: '2026-12-03',
      getSyncState: async () => ({
        last_completed_day: '2026-12-03',
        stats_json: {
          current_day: '2026-12-04',
          current_day_source: 'liquify-midgard-earnings-live',
          current_day_through_height: 0,
          all_time_burn_e8: '350',
          reconciled_at: '2026-12-04T01:00:00.000Z'
        }
      }),
      loadPendingDays: async () => ['2026-12-03'],
      loadCurrentDayBlocks: async () => ({ complete: false, reason: 'block_gap' }),
      fetchCurrent: async () => { throw deferredError; },
      fetchMidgardHealth: async () => { pendingMidgardCalls += 1; throw deferredError; },
      fetchAllTime: async () => { allTimeCalls += 1; throw deferredError; },
      loadTotals: async () => ({ complete: true, completed_burn_e8: '300', current_burn_e8: '50' }),
      upsert: async (_c, rows) => { upserts += rows.length; return rows.length; },
      updateSyncState: async (_c, state) => { syncStateSaved = state; }
    }),
    publish: async (opts) => {
      publishedModel = await opts.build();
      return { ok: true, model: publishedModel };
    },
    buildReadModel: (client, opts) => buildBurnTrackerReadModel(client, {
      ...opts,
      startDate: '2026-12-03',
      loadDays: async () => [
        { day: '2026-12-03', burn_e8: '300', rune_price_usd: '1.0', partial: false, source: 'liquify-midgard-earnings' },
        {
          day: '2026-12-04',
          burn_e8: '50',
          rune_price_usd: '1.0',
          interval_end: '2026-12-04T22:21:10.000Z',
          updated_at: '2026-12-04T22:21:17.000Z',
          partial: true,
          source: 'liquify-midgard-earnings-live'
        }
      ],
      loadCoverage: async () => ({ observed_days: 2, source_updated_at: '2026-12-04T22:21:17.000Z' }),
      getSyncState: async () => ({
        last_completed_day: syncStateSaved.lastCompletedDay,
        last_error: syncStateSaved.lastError,
        stats_json: syncStateSaved.stats,
        updated_at: '2026-12-04T23:01:00.000Z'
      }),
      getCoreSnapshot: async () => ({
        payload: {
          mimir: { SYSTEMINCOMEBURNRATEBPS: 500 },
          constants: { int_64_values: { SystemIncomeBurnRateBps: 1 } },
          rune_supply: { amount: { denom: 'rune', amount: '35400000000000000' } },
          source_updated_at: '2026-12-04T23:00:00.000Z'
        }
      })
    })
  });

  assert.equal(result.published, true);
  assert.equal(result.current_day_deferred, true);
  assert.equal(upserts, 0);
  assert.equal(pendingMidgardCalls, 0);
  assert.equal(allTimeCalls, 0);
  assert.match(syncStateSaved.lastError, /Midgard request deferred by shared budget.*total-day/);
  assert.equal(syncStateSaved.stats.current_day_deferred, true);
  assert.equal(publishedModel.generatedAt, '2026-12-04T23:01:00.000Z');
  assert.equal(publishedModel.payload.as_of, '2026-12-04T22:21:10.000Z');
  assert.ok(publishedModel.payload.warnings.some((w) => /total-day/.test(w)));
});
