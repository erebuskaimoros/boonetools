import assert from 'node:assert/strict';
import test from 'node:test';
import {
  advanceFinancialDay,
  financialDetailDay,
  financialPoolVolume,
  financialLedgerSwapDayStoredState,
  readFinancialDay,
  readFinancialPeriod,
  readFinancialPeriodPoolWindow,
  refreshFinancialDayQueue,
  refreshFinancialLedgerSwapDays,
  financialDayStateFromSnapshot,
  financialDayRetryAt
} from '../src/shared/financials-day-detail.js';
import { readFinancialPeriodChainFlows } from '../src/shared/financials-chain-flows.js';
import { financialPeriodWindow, periodLedgerCoverage } from '../../shared/financials/day-window.js';
import { handleFinancials } from '../src/handlers/financials.js';

const day = '2026-10-12', from = Date.parse(`${day}T00:00:00Z`) / 1000, to = from + 86400;
const now = (to + 3 * 86400) * 1000;
const action = (id, seconds, value, extras = {}) => ({ type: 'swap', status: 'success', date: String(BigInt(seconds) * 1000000000n),
  pools: ['BTC.BTC'], in: [{ txID: id, coins: [{ asset: 'BTC.BTC', amount: String(value * 1e8) }] }],
  out: [{ coins: [{ asset: 'THOR.RUNE', amount: '100000000' }] }], metadata: { swap: { inPriceUSD: '10', outPriceUSD: '10', liquidityFee: String(value * 1e8) } }, ...extras });

test('UTC date validation rejects rollover dates, future dates, and pre-mainnet days', () => {
  assert.deepEqual(financialDetailDay(day, now), { day, from, to });
  for (const invalid of ['2026-02-30', '2026-10-99', '2020-01-01', '2026-10-17', '../foo', '', '2026-1-1']) {
    assert.throws(() => financialDetailDay(invalid, now));
  }
});

test('full scan ranks across pages, includes midnight, excludes the next day, and deduplicates top transactions', async () => {
  const calls = [];
  const getJson = async route => {
    calls.push(route);
    if (route === '/health') return { inSync: true, lastAggregated: { timestamp: to } };
    if (route.startsWith('/history/earnings')) return { intervals: [{ startTime: from, endTime: to, pools: [{ pool: 'BTC.BTC' }, { pool: 'ETH.ETH' }, { pool: 'dev_fund_reward' }] }] };
    if (route.startsWith('/actions')) {
      const params = new URL(route, 'https://example.test').searchParams;
      assert.equal(params.get('timestamp'), params.has('nextPageToken') ? null : String(to));
      if (!params.get('nextPageToken')) return { actions: [action('future', to, 100000), ...Array.from({ length: 12 }, (_, i) => action(`tx${i}`, from + 100 - i, i + 1))], meta: { nextPageToken: 'second' } };
      return { actions: [action('tx11', from + 89, 12), action('midnight', from, 100), action('old', from - 1, 100000)], meta: { nextPageToken: 'unused' } };
    }
    return { intervals: [{ startTime: from, endTime: to, totalVolumeUSD: route.includes('ETH') ? '22200' : '11100', totalVolume: '300000000' }] };
  };
  let state = null, payload;
  for (let i = 0; i < 6; i++) {
    const result = await advanceFinancialDay(day, state, getJson, now); state = result.state; payload = result.payload;
    if (i < 5) assert.equal(payload, null, 'do not present a partial scan as the top ten');
  }
  assert.equal(payload.swaps.length, 10);
  assert.equal(payload.swaps[0].txId, 'MIDNIGHT');
  assert.equal(payload.swaps[0].volumeUsd, 1000);
  assert.equal(payload.swaps.filter(row => row.txId === 'TX11').length, 1);
  assert.ok(!payload.swaps.some(row => ['FUTURE', 'OLD'].includes(row.txId)));
  assert.deepEqual(payload.pools.map(row => [row.asset, row.volumeUsd]), [['ETH.ETH', 222], ['BTC.BTC', 111]]);
  assert.equal(payload.finalized, true);
  assert.equal(payload.partial, false);
  assert.equal(calls.length, 6);
});

test('live horizon is pinned to indexed five-minute coverage and never moves while paging', async () => {
  const first = await advanceFinancialDay(day, null, async () => ({ inSync: true, lastAggregated: { timestamp: from + 7201 } }), (from + 8000) * 1000);
  assert.equal(first.state.through, from + 7200);
  await advanceFinancialDay(day, first.state, async route => {
    const params = new URL(route, 'https://example.test').searchParams;
    assert.equal(params.get('interval'), '5min'); assert.equal(params.get('count'), '24');
    return { intervals: Array.from({ length: 24 }, (_, i) => ({ startTime: from + i * 300, endTime: from + (i + 1) * 300, pools: [] })) };
  }, (from + 20000) * 1000);
});

test('incomplete pool coverage and missing amounts fail closed; true zero is retained', () => {
  const state = { from, through: to };
  assert.throws(() => financialPoolVolume({ intervals: [] }, state, 'BTC.BTC'), /incomplete/);
  assert.throws(() => financialPoolVolume({ intervals: [{ startTime: from, endTime: to, totalVolume: '0' }] }, state, 'BTC.BTC'), /incomplete/);
  assert.deepEqual(financialPoolVolume({ intervals: [{ startTime: from, endTime: to, totalVolume: '0', totalVolumeUSD: '0' }] }, state, 'BTC.BTC'), { asset: 'BTC.BTC', volumeRune: 0, volumeUsd: 0 });
});

test('cursor failures leave the checkpoint unchanged; missing prices and pending swaps are disclosed', async () => {
  const state = { day, from, to, through: to, phase: 'actions', swaps: [], pools: [], poolRows: [], pages: 1, tokens: ['repeat'], token: 'repeat', unpriced: 0, pending: 0 };
  await assert.rejects(advanceFinancialDay(day, state, async () => ({ actions: [action('one', from + 10, 1)], meta: { nextPageToken: 'repeat' } }), now), /did not advance/);
  assert.deepEqual(state.swaps, []);
  assert.equal(state.pages, 1);
  const result = await advanceFinancialDay(day, state, async () => ({ actions: [action('one', from + 10, 1, { metadata: {} }), action('pending', from + 5, 1, { status: 'pending' }), action('old', from - 1, 1)] }), now);
  assert.equal(result.state.unpriced, 1); assert.equal(result.state.pending, 1); assert.equal(result.payload, null);
});

test('day endpoint validates before enqueueing and public reads only use the database', async () => {
  let queued;
  const response = await handleFinancials({}, new URL(`https://example.test/financials?day=${day}`), { now: () => now,
    readDay: async value => { queued = value; return { day: value, loading: true }; } });
  assert.equal(response.status, 200); assert.equal(queued, day);
  const invalid = await handleFinancials({}, new URL('https://example.test/financials?day=2026-02-30'), { readDay: () => { throw new Error('must not enqueue'); } });
  assert.equal(invalid.status, 400);
  const result = await readFinancialDay(day, { now: () => now, client: { query: async (sql, args) => {
    if (!sql.startsWith('insert')) return { rows: [] };
    assert.deepEqual(args, [day, 'UTC', false, new Date(from * 1000).toISOString(), new Date(to * 1000).toISOString()]); return { rows: [{ phase: 'actions', pages: '4' }] };
  } } });
  assert.equal(result.loading, true); assert.equal(result.progress.pages, 4);
});

test('queue bounds provider requests and persists every successful step for restart recovery', async () => {
  const writes = [];
  const client = { query: async (sql, args) => sql.startsWith('select') ? { rows: [{ day, state_json: null }] }
    : (sql.startsWith('update') && writes.push(args), { rows: [] }) };
  let requests = 0;
  await refreshFinancialDayQueue(client, { maxRequests: 2, now: () => now, getJson: async route => {
    requests++;
    return route === '/health' ? { inSync: true, lastAggregated: { timestamp: to } }
      : { intervals: [{ startTime: from, endTime: to, pools: [] }] };
  } });
  assert.equal(requests, 2); assert.equal(writes.length, 2);
  assert.equal(JSON.parse(writes[1][1]).phase, 'actions');
});

test('live refresh scans only the new disjoint interval, merges top ten, and resolves tracked duplicate exclusions', async () => {
  const previousThrough = from + 3600, through = from + 7200;
  let state = { day, from, to, through: previousThrough, phase: 'done', swaps: [
    { txId: 'PRIOR', volumeUsd: 9000, feeUsd: 9000 }, { txId: 'DUPLICATE', volumeUsd: 20, feeUsd: 20 }
  ], pools: ['BTC.BTC', 'ETH.ETH'], poolRows: [], tokens: [], pages: 700,
  unpriced: 1, pending: 1, exclusions: [{ txId: 'SETTLED', kind: 'pending' }, { txId: 'UNPRICED', kind: 'unpriced' }] };
  const calls = [];
  const getJson = async route => {
    calls.push(route);
    if (route === '/health') return { inSync: true, lastAggregated: { timestamp: through } };
    if (route.startsWith('/history/earnings')) return { intervals: Array.from({ length: 24 }, (_, i) => ({
      startTime: from + i * 300, endTime: from + (i + 1) * 300, pools: [{ pool: 'BTC.BTC' }] })) };
    if (route.startsWith('/actions')) return { actions: [action('settled', through - 10, 100),
      action('duplicate', through - 20, 2), action('unpriced', through - 30, 1, { metadata: {} }),
      action('boundary', previousThrough, 500), action('old', previousThrough - 1, 1000000)] };
    return { intervals: [{ startTime: from, endTime: through, totalVolumeUSD: '10000', totalVolume: '500000000' }] };
  };
  let payload;
  for (let i = 0; i < 5; i++) {
    const result = await advanceFinancialDay(day, state, getJson, (through + 1) * 1000);
    state = result.state; payload = result.payload;
    if (i < 4) assert.equal(payload, null, 'old payload must remain published until delta action and pool coverage both complete');
  }
  assert.equal(calls.filter(route => route.startsWith('/actions')).length, 1, 'no replay of 700 historical pages');
  assert.equal(state.actionFrom, previousThrough); assert.equal(state.pages, 701);
  assert.deepEqual(payload.swaps.map(row => row.txId), ['PRIOR', 'BOUNDARY', 'SETTLED', 'DUPLICATE']);
  assert.equal(payload.pendingSwaps, 0); assert.equal(payload.unpricedSwaps, 1);
  assert.deepEqual(payload.excludedSwaps, [{ txId: 'UNPRICED', kind: 'unpriced' }]);
  assert.equal(payload.finalized, false); assert.equal(payload.partial, true);
  assert.deepEqual(payload.pools.map(row => row.asset), ['BTC.BTC', 'ETH.ETH'], 'retain prior pools even when absent from new earnings');
});

const storedDay = (through, pools) => ({ payload_json: { day, through: new Date(through * 1000).toISOString(),
  swaps: [], pools, pendingSwaps: 0, unpricedSwaps: 0 }, phase: 'done', pages: '1', last_error: null,
  available_at: new Date(now).toISOString() });

test('a closed day ranks Pool Analysis daily totals over its stored pool snapshot', async () => {
  // 2026-10-27's stored top ten lost BTC.BTC and ETH.ETH to stale zero buckets.
  // Pool Analysis keeps the completed day from the same Midgard pool history.
  const client = { query: async sql => {
    if (/financials_day_rankings/.test(sql)) return { rows: [storedDay(to, [
      { asset: 'TRON.TRX', volumeUsd: 6611915.06, volumeRune: 10492844.57621485 },
      { asset: 'BNB.BNB', volumeUsd: 5000, volumeRune: 8000 }])] };
    if (/pool_analysis_intraday_snapshots/.test(sql)) return { rows: [] };
    if (/pool_analysis_daily/.test(sql)) return { rows: [
      { asset: 'ETH.ETH', volume_usd_e2: '1516321771', volume_rune_e8: '2400000000000000' },
      { asset: 'BTC.BTC', volume_usd_e2: '787593530', volume_rune_e8: '1246000000000000' },
      { asset: 'TRON.TRX', volume_usd_e2: '661191506', volume_rune_e8: '1049284457621485' },
      { asset: 'GAIA.ATOM', volume_usd_e2: '0', volume_rune_e8: '0' }].map(row => ({...row, day,
        interval_start: new Date(from*1000), interval_end: new Date(to*1000), partial:false,
        source:'liquify-midgard-swaps', completed_at:new Date(now)})) };
    if (/financials_swap_ledger/.test(sql)) return { rows: [] }; // Not a stream-covered day.
    throw new Error(`Unexpected query: ${sql}`);
  } };
  const result = await readFinancialDay(day, { now: () => now, client });
  assert.deepEqual(result.pools.map(row => [row.asset, row.volumeUsd, row.volumeRune]), [
    ['ETH.ETH', 15163217.71, 24000000], ['BTC.BTC', 7875935.3, 12460000],
    ['TRON.TRX', 6611915.06, 10492844.57621485], ['BNB.BNB', 5000, 8000]]);
});

test('a partial UTC day uses an independent exact pool cutoff while preserving the swap cutoff', async () => {
  const through = from + 14 * 3600, oldThrough = through - 3600;
  const client = { query: async (sql, args) => {
    if (/financials_day_rankings/.test(sql)) return { rows: [storedDay(oldThrough, [])] };
    if (/pool_analysis_sync_state/.test(sql)) return { rows: [{asset:'BTC.BTC'}] };
    if (/pool_analysis_intraday_snapshots/.test(sql)) {
      if (/cross join lateral/.test(sql)) {
        assert.equal(args[2],new Date((through+600)*1000).toISOString(),'pool reads are bounded by current time');
        return {rows:[{asset:'BTC.BTC',bucket_end:new Date(through*1000)}]};
      }
      return { rows: [{ asset: 'BTC.BTC', bucket_end:new Date(through*1000), volume_usd_e2: '400000000', volume_rune_e8: '630000000000000' }] };
    }
    if (/pool_analysis_daily|financials_swap_ledger/.test(sql)) return { rows: [] };
    throw new Error(`Unexpected query: ${sql}`);
  } };
  const result = await readFinancialDay(day, { now: () => (through + 600) * 1000, client });
  assert.deepEqual(result.pools.map(row => [row.asset, row.volumeUsd, row.volumeRune]), [['BTC.BTC', 4000000, 6300000]]);
  assert.equal(result.poolRanking.through,new Date(through*1000).toISOString());
  assert.equal(result.through,new Date(oldThrough*1000).toISOString());
});

test('the collector requests Midgard pool history only for pools Pool Analysis does not track', async () => {
  const state = { day, from, to, through: to, phase: 'pools', swaps: [], pools: ['BNB.BNB', 'BTC.BTC'], poolRows: [],
    tokens: [], pages: 1, unpriced: 0, pending: 0, exclusions: [] };
  const writes = [], requests = [];
  const client = { query: async (sql, args) => {
    if (/pool_analysis_sync_state/.test(sql)) return { rows: [{ asset: 'BTC.BTC' }] };
    if (sql.trimStart().startsWith('select')) return { rows: [{ day, state_json: state, payload_json: null, background: true }] };
    if (sql.trimStart().startsWith('update')) writes.push(args);
    return { rows: [] };
  } };
  await refreshFinancialDayQueue(client, { now: () => now, getJson: async route => {
    requests.push(new URL(route, 'https://example.test').searchParams.get('pool'));
    return { intervals: [{ startTime: from, endTime: to, totalVolumeUSD: '500000', totalVolume: '800000000000' }] };
  } });
  assert.deepEqual(requests, ['BNB.BNB']);
  const saved = JSON.parse(writes[0][1]);
  assert.equal(saved.phase, 'done');
  assert.deepEqual(saved.poolRows.map(row => row.asset), ['BNB.BNB']);
});

test('unchanged live watermark costs only health and preserves the previous observed snapshot', async () => {
  const state = financialDayStateFromSnapshot(day, { through: new Date((from + 3600) * 1000).toISOString(),
    observedAt: new Date((from + 4000) * 1000).toISOString(), swaps: [], pools: [], pendingSwaps: 0, unpricedSwaps: 0 }, now);
  let calls = 0;
  const result = await advanceFinancialDay(day, state, async route => {
    calls++; assert.equal(route, '/health'); return { inSync: true, lastAggregated: { timestamp: from + 3300 } };
  }, now);
  assert.equal(calls, 1); assert.deepEqual(result.state, state);
  assert.equal(result.payload.through, new Date((from + 3600) * 1000).toISOString());
  assert.equal(result.payload.observedAt, state.observedAt);
});

test('legacy count-only exclusions survive delta scans without claiming resolved finality', async () => {
  let state = financialDayStateFromSnapshot(day, { through: new Date((to - 300) * 1000).toISOString(),
    swaps: [], pools: [], pendingSwaps: 3, unpricedSwaps: 2 }, now);
  let payload;
  for (let i = 0; i < 4; i++) {
    const result = await advanceFinancialDay(day, state, async route => route === '/health'
      ? { inSync: true, lastAggregated: { timestamp: to } }
      : route.startsWith('/history/earnings') ? { intervals: [{ startTime: to - 300, endTime: to, pools: [] }] }
        : { actions: [] }, now);
    state = result.state; payload = result.payload;
  }
  assert.equal(payload.partial, false); assert.equal(payload.finalized, false);
  assert.equal(payload.pendingSwaps, 3); assert.equal(payload.unpricedSwaps, 2);
  assert.equal(payload.exclusionsIncomplete, true);
});

test('unresolved identity retention is bounded and duplicates do not inflate tracked counts', async () => {
  const state = { day, from, to, through: to, phase: 'actions', swaps: [], pools: [], poolRows: [], pages: 0, tokens: [], unpriced: 0, pending: 0 };
  const actions = Array.from({ length: 520 }, (_, index) => action(`pending-${index}`, from + 10, 1, { status: 'pending' }));
  actions.push(action('pending-0', from + 10, 1, { status: 'pending' }), action('old', from - 1, 1));
  const result = await advanceFinancialDay(day, state, async () => ({ actions }), now);
  assert.equal(result.state.exclusions.length, 512); assert.equal(result.state.pending, 520);
  assert.equal(result.state.exclusionsIncomplete, true);
});

test('a known successful top-ten transaction is not reclassified by a stale pending duplicate', async () => {
  const state = { day, from, to, through: to, phase: 'actions',
    swaps: [{ txId: 'SETTLED', volumeUsd: 1000 }], pools: [], poolRows: [], pages: 0, tokens: [], unpriced: 0, pending: 0 };
  const result = await advanceFinancialDay(day, state, async () => ({ actions: [
    action('settled', from + 10, 1, { status: 'pending' }), action('old', from - 1, 1)
  ] }), now);
  assert.equal(result.state.pending, 0);
  assert.deepEqual(result.state.exclusions, []);
});

test('queue stops between requests when its visitor lease expires, preserving the last checkpoint', async () => {
  let clock = now, calls = 0;
  const writes = [];
  const client = { query: async (sql, args) => sql.startsWith('select') ? { rows: [{ day, state_json: null, requested_at: new Date(now) }] }
    : (sql.startsWith('update') && writes.push(args), { rows: [{ requested_at: new Date(now) }] }) };
  await refreshFinancialDayQueue(client, { now: () => clock, getJson: async () => {
    calls++; clock += 120_001; return { inSync: true, lastAggregated: { timestamp: to } };
  } });
  assert.equal(calls, 1); assert.equal(writes.length, 1); assert.equal(JSON.parse(writes[0][1]).phase, 'earnings');
});

test('queue honors fresh visitor lease renewals while a bounded batch is in flight', async () => {
  let clock = now, calls = 0;
  const client = { query: async sql => sql.startsWith('select') ? { rows: [{ day, state_json: null, requested_at: new Date(now) }] }
    : { rows: [{ requested_at: new Date(clock) }] } };
  await refreshFinancialDayQueue(client, { maxRequests: 2, now: () => clock, getJson: async route => {
    calls++; clock += 120_001;
    return route === '/health' ? { inSync: true, lastAggregated: { timestamp: to } }
      : { intervals: [{ startTime: from, endTime: to, pools: [] }] };
  } });
  assert.equal(calls, 2);
});

test('budget deferral persists its real retry horizon without replacing checkpoints or the last-good payload', async () => {
  const writes = [], retryAt = new Date(now + 6 * 3600_000).toISOString();
  const client = { query: async (sql, args) => sql.startsWith('select') ? { rows: [{ day, state_json: null }] }
    : (sql.startsWith('update') && writes.push({ sql, args }), { rows: [] }) };
  await refreshFinancialDayQueue(client, { now: () => now, getJson: async () => {
    throw Object.assign(new Error('Midgard daily budget deferred'), { code: 'MIDGARD_BUDGET_DEFERRED', retryAt, skipProvider: true });
  } });
  assert.equal(writes.length, 1); assert.equal(writes[0].args[2], retryAt);
  assert.doesNotMatch(writes[0].sql, /state_json\s*=|payload_json\s*=/);
});

test('short budget retries resume at the provider horizon while unclassified failures retain a minute backoff', () => {
  assert.equal(financialDayRetryAt({ retryAt: new Date(now + 10_000).toISOString() }, now), now + 10_000);
  assert.equal(financialDayRetryAt({ retryAfterSeconds: 90 }, now), now + 90_000);
  assert.equal(financialDayRetryAt(new Error('Temporary failure'), now), now + 60_000);
});

// Reads and the collector consult Pool Analysis; its DDL stays inside the rollback-only schema.
async function poolAnalysisTables(client, readFile) {
  for (const migration of ['051_pool_analysis.sql', '066_pool_analysis_intraday_snapshots.sql']) {
    const sql = await readFile(new URL(`../migrations/${migration}`, import.meta.url), 'utf8');
    await client.query(sql.replace(/^begin;|commit;\s*$/gi, '').replaceAll('public.', ''));
  }
}

test('Postgres migration, cold enqueue, resumable worker, last-good errors and final cache work together', {
  skip: !process.env.ACQUISITION_TEST_DATABASE_URL
}, async () => {
  const databaseUrl = process.env.ACQUISITION_TEST_DATABASE_URL;
  assert.match(new URL(databaseUrl).pathname, /^\/(?:boonetools_)?acquisition_test(?:_|$)/);
  const { default: pg } = await import('pg');
  const { readFile } = await import('node:fs/promises');
  const client = new pg.Client({ connectionString: databaseUrl });
  await client.connect();
  try {
    await client.query('begin');
    // Isolated transactional schema: safe even alongside other integration tests.
    await client.query(`create schema financial_day_test_${process.pid}`);
    await client.query(`set local search_path to financial_day_test_${process.pid}`);
    await client.query(await readFile(new URL('../migrations/068_financials_day_details.sql', import.meta.url), 'utf8'));
    await client.query(await readFile(new URL('../migrations/072_financials_background_rosters.sql', import.meta.url), 'utf8'));
    await poolAnalysisTables(client, readFile);
    await client.query(await readFile(new URL('../migrations/073_financials_swap_candidates.sql', import.meta.url), 'utf8'));
    await client.query(await readFile(new URL('../migrations/075_financials_local_fee_rankings.sql', import.meta.url), 'utf8'));
    await client.query(await readFile(new URL('../migrations/076_financials_fee_candidates.sql', import.meta.url), 'utf8'));
    await client.query(await readFile(new URL('../migrations/077_financials_pool_swap_fees.sql', import.meta.url), 'utf8'));
    await client.query(await readFile(new URL('../migrations/078_financials_verification_pause.sql', import.meta.url), 'utf8'));
    // This test isolates the visitor lane; the managed current day is cooling.
    await client.query(`insert into financials_day_rankings (day, background, available_at)
      values ((now() at time zone 'UTC')::date, true, now() + interval '1 day')`);
    assert.equal((await readFinancialDay(day, { client })).loading, true);
    let fail = false;
    // The real queue uses database wall-clock eligibility, so retry horizons
    // must use the same wall clock in this SQL integration test.
    const options = { maxRequests: 1, getJson: async route => {
      if (fail) throw new Error('Temporary source failure');
      if (route === '/health') return { inSync: true, lastAggregated: { timestamp: to } };
      if (route.startsWith('/history/earnings')) return { intervals: [{ startTime: from, endTime: to, pools: [] }] };
      return { actions: [] };
    } };
    await refreshFinancialDayQueue(client, options);
    assert.equal((await readFinancialDay(day, { client })).progress.phase, 'earnings');
    fail = true;
    await refreshFinancialDayQueue(client, options);
    assert.match((await readFinancialDay(day, { client })).error, /Temporary/);
    // The queue's retry timestamp is authoritative, not visitor polling.
    let calls = 0;
    await refreshFinancialDayQueue(client, { ...options, getJson: () => { calls++; throw new Error('must not retry yet'); } });
    assert.equal(calls, 0);
    await client.query("update financials_day_rankings set available_at = now() where day = $1", [day]);
    fail = false;
    await refreshFinancialDayQueue(client, { ...options, maxRequests: 4 });
    const result = await readFinancialDay(day, { client });
    assert.equal(result.loading, false); assert.equal(result.finalized, true); assert.deepEqual(result.swaps, []);
    await client.query('update financials_day_rankings set available_at = now() where day = $1', [day]);
    await refreshFinancialDayQueue(client, { getJson: () => { throw new Error('final cache must not reacquire'); } });
    assert.equal((await readFinancialDay(day, { client })).error, '');
  } finally { await client.query('rollback'); await client.end(); }
});

test('Postgres queue freezes provisional closed days, pauses abandoned scans and resumes exact checkpoints', {
  skip: !process.env.ACQUISITION_TEST_DATABASE_URL
}, async () => {
  const databaseUrl = process.env.ACQUISITION_TEST_DATABASE_URL;
  assert.match(new URL(databaseUrl).pathname, /^\/(?:boonetools_)?acquisition_test(?:_|$)/);
  const { default: pg } = await import('pg');
  const { readFile } = await import('node:fs/promises');
  const client = new pg.Client({ connectionString: databaseUrl });
  await client.connect();
  try {
    await client.query('begin');
    await client.query(`create schema financial_day_budget_test_${process.pid}`);
    await client.query(`set local search_path to financial_day_budget_test_${process.pid}`);
    await client.query("set local time zone 'America/New_York'");
    await client.query(await readFile(new URL('../migrations/068_financials_day_details.sql', import.meta.url), 'utf8'));
    await client.query(await readFile(new URL('../migrations/072_financials_background_rosters.sql', import.meta.url), 'utf8'));
    await poolAnalysisTables(client, readFile);
    await client.query(await readFile(new URL('../migrations/073_financials_swap_candidates.sql', import.meta.url), 'utf8'));
    await client.query(await readFile(new URL('../migrations/075_financials_local_fee_rankings.sql', import.meta.url), 'utf8'));
    await client.query(await readFile(new URL('../migrations/076_financials_fee_candidates.sql', import.meta.url), 'utf8'));
    await client.query(await readFile(new URL('../migrations/077_financials_pool_swap_fees.sql', import.meta.url), 'utf8'));
    await client.query(await readFile(new URL('../migrations/078_financials_verification_pause.sql', import.meta.url), 'utf8'));
    await client.query(`insert into financials_day_rankings (day, background, available_at)
      values ((now() at time zone 'UTC')::date, true, now() + interval '1 day')`);
    const complete = { day, through: new Date(to * 1000).toISOString(), observedAt: new Date(now).toISOString(),
      partial: false, finalized: false, pendingSwaps: 82, unpricedSwaps: 1, swaps: [], pools: [] };
    await client.query(`insert into financials_day_rankings(day, payload_json, last_error) values ($1, $2, 'Old rate limit')`, [day, complete]);
    let calls = 0;
    await refreshFinancialDayQueue(client, { getJson: () => { calls++; throw new Error('closed day must not reacquire'); } });
    assert.equal(calls, 0);
    const frozen = await readFinancialDay(day, { client });
    assert.equal(frozen.refreshing, false); assert.equal(frozen.error, ''); assert.equal(frozen.finalized, false);
    assert.equal(frozen.pendingSwaps, 82); assert.equal(frozen.observedAt, complete.observedAt);

    const coldDay = '2026-10-11', coldFrom = from - 86400;
    const checkpoint = { day: coldDay, from: coldFrom, to: from, through: from, phase: 'actions',
      token: 'saved-cursor', tokens: ['saved-cursor'], pages: 121, swaps: [], pools: [], poolRows: [], pending: 0, unpriced: 0 };
    await client.query(`insert into financials_day_rankings(day, state_json, requested_at) values ($1, $2, now() - interval '10 minutes')`, [coldDay, checkpoint]);
    await refreshFinancialDayQueue(client, { getJson: () => { calls++; throw new Error('abandoned must not run'); } });
    assert.equal(calls, 0);
    assert.deepEqual((await client.query('select state_json from financials_day_rankings where day = $1', [coldDay])).rows[0].state_json, checkpoint);
    await readFinancialDay(coldDay, { client });
    const retryAt = new Date(Date.now() + 4 * 3600_000).toISOString();
    await refreshFinancialDayQueue(client, { maxRequests: 1, getJson: route => {
      calls++;
      assert.equal(new URL(route, 'https://example.test').searchParams.get('nextPageToken'), 'saved-cursor');
      throw Object.assign(new Error('Budget deferred'), { code: 'MIDGARD_BUDGET_DEFERRED', retryAt });
    } });
    assert.equal(calls, 1);
    const deferred = await readFinancialDay(coldDay, { client });
    assert.equal(deferred.deferred, true); assert.equal(deferred.retryAt, retryAt);
    const saved = (await client.query('select state_json, available_at from financials_day_rankings where day = $1', [coldDay])).rows[0];
    assert.deepEqual(saved.state_json, checkpoint); assert.equal(saved.available_at.toISOString(), retryAt);
    await refreshFinancialDayQueue(client, { getJson: () => { calls++; throw new Error('must wait for budget horizon'); } });
    assert.equal(calls, 1);
    await client.query('update financials_day_rankings set available_at = now() where day = $1', [coldDay]);
    await refreshFinancialDayQueue(client, { maxRequests: 2, getJson: async () => { calls++; return { actions: [] }; } });
    const resumed = await readFinancialDay(coldDay, { client });
    assert.equal(resumed.loading, false); assert.equal(resumed.progress.pages, 122); assert.equal(resumed.error, '');
  } finally { await client.query('rollback'); await client.end(); }
});

// Closed-day budget: a cached day with pending swaps costs no further upstream requests.
{
  const day = '2026-10-16';
  const now = Date.parse('2026-10-19T01:00:00Z');
  const from = Date.parse(`${day}T00:00:00Z`) / 1000;
  const complete = {
    day, through: '2026-10-17T00:00:00.000Z', observedAt: '2026-10-18T10:33:00.000Z',
    partial: false, finalized: false, pendingSwaps: 82, unpricedSwaps: 0,
    swaps: [], pools: []
  };

  test('a completed day with pending swaps stays cached instead of advertising another full rescan', async () => {
    const result = await readFinancialDay(day, { now: () => now, client: { query: async () => ({ rows: [{
      payload_json: complete, phase: 'done', available_at: new Date(now - 1000).toISOString()
    }] }) } });
    assert.equal(result.loading, false);
    assert.equal(result.refreshing, false);
    assert.equal(result.pendingSwaps, 82, 'freezing a snapshot must not claim excluded swaps were resolved');
    assert.equal(result.finalized, false, 'acquisition completion is not financial finality');
  });

  test('the worker must not restart a cached closed day even when pending swaps prevent finality', async () => {
    let requests = 0;
    const client = { query: async sql => sql.startsWith('select') ? { rows: [{
      day, state_json: null, payload_json: complete, requested_at: new Date(now).toISOString()
    }] } : { rows: [] } };
    await refreshFinancialDayQueue(client, { now: () => now, maxRequests: 1,
      getJson: async () => { requests++; return { inSync: true, lastAggregated: { timestamp: from + 86400 } }; }
    });
    assert.equal(requests, 0, 'a completed historical day must cost zero further upstream requests');
  });

  test('abandoned unfinished day scans retain their checkpoint but stop spending requests', async () => {
    let requests = 0;
    const state = { day, from, to: from + 86400, phase: 'health', pages: 0 };
    const client = { query: async sql => sql.startsWith('select') ? { rows: [{
      day, state_json: state, payload_json: null, requested_at: new Date(now - 10 * 60_000).toISOString()
    }] } : { rows: [] } };
    await refreshFinancialDayQueue(client, { now: () => now, maxRequests: 1,
      getJson: async () => { requests++; return { inSync: true, lastAggregated: { timestamp: from + 86400 } }; }
    });
    assert.equal(requests, 0, 'a ten-minute-old visitor request must not keep scanning for seven days');
    assert.equal(state.phase, 'health', 'pausing must preserve resumable state');
  });
}

test('financialPeriodWindow and periodLedgerCoverage resolve UTC hour, local day, UTC Mon-Sun week, and UTC month', () => {
  const refNow = Date.parse('2026-11-12T15:45:00Z');
  const hr = financialPeriodWindow('hour', '2026-11-12T14:00:00.000Z', refNow);
  assert.equal(hr.start, '2026-11-12T14:00:00Z');
  assert.equal(hr.to - hr.from, 3600);

  const wk = financialPeriodWindow('week', '2026-11-12', refNow); // Thu -> snaps to Mon Nov 9
  assert.equal(wk.start, '2026-11-09');
  assert.equal(wk.endDay, '2026-11-15');
  assert.equal(wk.utcDays.length, 7);

  const leapMonth = financialPeriodWindow('month', '2024-02-15', refNow);
  assert.equal(leapMonth.start, '2024-02');
  assert.equal(leapMonth.endDay, '2024-02-29');
  assert.equal(leapMonth.utcDays.length, 29);

  assert.throws(() => financialPeriodWindow('hour', '2026-11-12T16:00:00Z', refNow));
  assert.throws(() => financialPeriodWindow('hour', '2026-11-12T14:15:00Z', refNow));
  assert.throws(() => financialPeriodWindow('month', '2021-03', refNow));
  assert.throws(() => financialPeriodWindow('quarter', '2026-Q1', refNow));

  const ledgerStartMs = Date.parse('2026-10-29T12:00:00Z');
  assert.equal(periodLedgerCoverage(ledgerStartMs, financialPeriodWindow('month', '2026-09', refNow)).status, 'before-tracking');
  const octCov = periodLedgerCoverage(ledgerStartMs, financialPeriodWindow('month', '2026-10', refNow));
  assert.equal(octCov.status, 'partial-tracking');
  assert.deepEqual(octCov.trackedDays, ['2026-10-29', '2026-10-30', '2026-10-31']);
  assert.equal(octCov.coverageFrom, '2026-10-29T12:00:00.000Z');
  assert.equal(periodLedgerCoverage(ledgerStartMs, financialPeriodWindow('month', '2026-11', refNow)).status, 'tracked');
  assert.equal(periodLedgerCoverage(ledgerStartMs, financialPeriodWindow('hour', '2026-10-29T11:00:00Z', refNow)).status, 'before-tracking');
  assert.equal(periodLedgerCoverage(ledgerStartMs, financialPeriodWindow('hour', '2026-10-29T12:00:00Z', refNow)).status, 'tracked');
});

test('readFinancialPeriodPoolWindow subtracts hourly prefixes, uses midnight fallback, and respects pool launch/retirement dates', async () => {
  const refNow = Date.parse('2026-11-10T00:05:00Z');
  const hourFrom = Date.parse('2026-11-09T23:00:00Z') / 1000;
  const hourTo = Date.parse('2026-11-10T00:00:00Z') / 1000;
  const hourDb = {
    query: async sql => {
      if (sql.includes('pool_analysis_daily')) return { rows: [] }; // not sealed yet at 00:05Z
      if (sql.includes('pool_analysis_intraday_snapshots')) return { rows: [
        { asset: 'BTC.BTC', bucket_end: new Date(hourFrom * 1000), volume_rune_e8: '10000000000', volume_usd_e2: '50000', source: 'liquify-midgard-swaps' },
        { asset: 'BTC.BTC', bucket_end: new Date(hourTo * 1000), volume_rune_e8: '15000000000', volume_usd_e2: '75000', source: 'liquify-midgard-swaps' }
      ] };
      return { rows: [] };
    }
  };
  const hourly = await readFinancialPeriodPoolWindow(hourDb, ['BTC.BTC'], { from: hourFrom, through: hourTo, period: 'hour', now: refNow });
  assert.deepEqual(hourly, [{ asset: 'BTC.BTC', volumeRune: 50, volumeUsd: 250 }]);

  // Multi-day week where NEW.COIN launched on Wed 2026-11-04 and OLD.COIN retired in 2024.
  const wk = financialPeriodWindow('week', '2026-11-02', refNow);
  const dailyRows = [];
  for (const d of wk.utcDays) {
    const dFrom = Date.parse(`${d}T00:00:00Z`), dTo = dFrom + 86400_000;
    dailyRows.push({
      asset: 'BTC.BTC', day: d, volume_rune_e8: '1000000000', volume_usd_e2: '10000',
      interval_start: new Date(dFrom), interval_end: new Date(dTo),
      partial: false, source: 'liquify-midgard-swaps', completed_at: new Date(dTo + 60_000)
    });
    if (d >= '2026-11-04') {
      dailyRows.push({
        asset: 'NEW.COIN', day: d, volume_rune_e8: '2000000000', volume_usd_e2: '20000',
        interval_start: new Date(dFrom), interval_end: new Date(dTo),
        partial: false, source: 'liquify-midgard-swaps', completed_at: new Date(dTo + 60_000)
      });
    }
  }
  const weekDb = {
    query: async sql => {
      if (sql.includes('pool_analysis_daily')) return { rows: dailyRows };
      if (sql.includes('pool_analysis_sync_state')) return { rows: [
        { asset: 'BTC.BTC', first_day: '2021-04-13', last_day: '2026-11-09' },
        { asset: 'NEW.COIN', first_day: '2026-11-04', last_day: '2026-11-09' },
        { asset: 'OLD.COIN', first_day: '2022-01-01', last_day: '2024-05-01' }
      ] };
      return { rows: [] };
    }
  };
  const weekly = await readFinancialPeriodPoolWindow(weekDb, ['BTC.BTC', 'NEW.COIN', 'OLD.COIN'], {
    from: wk.from, through: wk.to, period: 'week', now: refNow
  });
  const byAsset = Object.fromEntries(weekly.map(row => [row.asset, row.volumeUsd]));
  assert.equal(byAsset['BTC.BTC'], 700);
  assert.equal(byAsset['NEW.COIN'], 1000); // 5 days * $200, not dropped as missing!
  assert.equal(byAsset['OLD.COIN'], 0);
});

test('financialLedgerSwapDayStoredState refreshes hourly for 24h then freezes, and period endpoint caches closed responses', async () => {
  const closeSec = Date.parse('2026-11-02T00:00:00Z') / 1000;
  const closeMs = closeSec * 1000;
  assert.deepEqual(financialLedgerSwapDayStoredState(new Date(closeMs + 60_000), closeSec, closeMs + 30 * 60_000), { usable: true, final: false });
  assert.deepEqual(financialLedgerSwapDayStoredState(new Date(closeMs + 60_000), closeSec, closeMs + 2 * 3600_000), { usable: false, final: false });
  assert.deepEqual(financialLedgerSwapDayStoredState(new Date(closeMs + 25 * 3600_000), closeSec, closeMs + 400 * 3600_000), { usable: true, final: true });

  const refNow = Date.parse('2026-11-10T12:00:00Z');
  const pre = await handleFinancials({}, new URL('https://example.test/financials?period=month&start=2025-06'), {
    now: () => refNow,
    readPeriod: async (period, start) => ({ period, start, partial: false, swapAvailability: 'before-tracking', swaps: [], pools: [] })
  });
  assert.equal(pre.status, 200);
  assert.equal(pre.headers['Cache-Control'], 'public, max-age=300');

  const openHour = await handleFinancials({}, new URL('https://example.test/financials?period=hour&start=2026-11-10T12:00:00Z'), {
    now: () => refNow,
    readPeriod: async (period, start) => ({ period, start, partial: true, finalized: false, swaps: [], pools: [] })
  });
  assert.equal(openHour.status, 200);
  assert.equal(openHour.headers['Cache-Control'], 'no-store');
});

test('Postgres multi-grain period reads, migration 087 swap-day rollups, and chain-flow rollups work end-to-end', {
  skip: !process.env.ACQUISITION_TEST_DATABASE_URL
}, async () => {
  const databaseUrl = process.env.ACQUISITION_TEST_DATABASE_URL;
  assert.match(new URL(databaseUrl).pathname, /^\/(?:boonetools_)?acquisition_test(?:_|$)/);
  const { default: pg } = await import('pg');
  const { readFile } = await import('node:fs/promises');
  const client = new pg.Client({ connectionString: databaseUrl });
  await client.connect();
  try {
    await client.query('begin');
    await client.query(`create schema financial_period_test_${process.pid}`);
    await client.query(`set local search_path to financial_period_test_${process.pid}`);
    await poolAnalysisTables(client, readFile);
    await client.query('alter table pool_analysis_daily add column if not exists completed_at timestamptz');
    await client.query(`alter table pool_analysis_intraday_snapshots add column if not exists source text not null default 'liquify-midgard-swaps'`);
    await client.query(`alter table pool_analysis_intraday_snapshots add column if not exists rune_price_usd numeric`);
    for (const migration of [
      '067_financials_reward_accounting.sql',
      '068_financials_day_details.sql',
      '072_financials_background_rosters.sql',
      '073_financials_swap_candidates.sql',
      '075_financials_local_fee_rankings.sql',
      '076_financials_fee_candidates.sql',
      '077_financials_pool_swap_fees.sql',
      '078_financials_verification_pause.sql',
      '084_financials_ws_intraday.sql',
      '086_financials_chain_flow_days.sql',
      '087_financials_ledger_swap_days.sql'
    ]) {
      const sql = await readFile(new URL(`../migrations/${migration}`, import.meta.url), 'utf8');
      await client.query(sql.replace(/^begin;|commit;\s*$/gi, '').replaceAll('public.', ''));
    }

    const ledgerStart = '2026-10-29T12:00:00Z';
    const refNow = Date.parse('2026-11-05T15:30:00Z');
    await client.query(`update financials_swap_ledger set started_at = $1::timestamptz, fee_started_at = $1::timestamptz`, [ledgerStart]);
    await client.query(`insert into financials_reward_blocks (height, block_time, revshare_e8, source)
      values (20000000, '2026-11-05T15:25:00Z', 0, 'test')`);

    // Pool analysis sync state + daily rows across pre-ledger month (2026-09) and Oct 26..Nov 1 week.
    await client.query(`insert into pool_analysis_sync_state (asset, first_day, last_day) values
      ('BTC.BTC', '2021-04-13', '2026-11-05'),
      ('ETH.ETH', '2026-10-30', '2026-11-05')`);
    // Pre-ledger month 2026-09 (30 days) for BTC.BTC
    for (let d = 1; d <= 30; d++) {
      const dayStr = `2026-09-${String(d).padStart(2, '0')}`;
      await client.query(`insert into pool_analysis_daily (asset, day, volume_rune_e8, volume_usd_e2, rune_price_usd, interval_start, interval_end, partial, source, completed_at)
        values ('BTC.BTC', $1::date, 1000000000, 100000, 2, $1::date::timestamp at time zone 'UTC', ($1::date + 1)::timestamp at time zone 'UTC', false, 'liquify-midgard-swaps', now())`, [dayStr]);
    }
    // Boundary week 2026-10-26..2026-11-01
    for (const dayStr of ['2026-10-26', '2026-10-27', '2026-10-28', '2026-10-29', '2026-10-30', '2026-10-31', '2026-11-01']) {
      await client.query(`insert into pool_analysis_daily (asset, day, volume_rune_e8, volume_usd_e2, rune_price_usd, interval_start, interval_end, partial, source, completed_at)
        values ('BTC.BTC', $1::date, 2000000000, 200000, 2, $1::date::timestamp at time zone 'UTC', ($1::date + 1)::timestamp at time zone 'UTC', false, 'liquify-midgard-swaps', now())`, [dayStr]);
      if (dayStr >= '2026-10-30') {
        await client.query(`insert into pool_analysis_daily (asset, day, volume_rune_e8, volume_usd_e2, rune_price_usd, interval_start, interval_end, partial, source, completed_at)
          values ('ETH.ETH', $1::date, 5000000000, 500000, 2, $1::date::timestamp at time zone 'UTC', ($1::date + 1)::timestamp at time zone 'UTC', false, 'liquify-midgard-swaps', now())`, [dayStr]);
      }
    }
    // Hourly intraday prefixes for 2026-11-05 14:00Z..15:00Z (15m snapshots at 14:00, 14:45, 15:00)
    await client.query(`insert into pool_analysis_intraday_snapshots (asset, bucket_end, volume_rune_e8, volume_usd_e2, fees_rune_e8, source, rune_price_usd) values
      ('BTC.BTC', '2026-11-05T14:00:00Z', 10000000000, 2000000, 100000000, 'liquify-midgard-swaps', 2),
      ('BTC.BTC', '2026-11-05T14:45:00Z', 13000000000, 2600000, 130000000, 'liquify-midgard-swaps', 2),
      ('BTC.BTC', '2026-11-05T15:00:00Z', 15000000000, 3000000, 150000000, 'liquify-midgard-swaps', 2),
      ('ETH.ETH', '2026-11-05T14:00:00Z', 4000000000, 800000, 40000000, 'liquify-midgard-swaps', 2),
      ('ETH.ETH', '2026-11-05T14:45:00Z', 5000000000, 1000000, 50000000, 'liquify-midgard-swaps', 2),
      ('ETH.ETH', '2026-11-05T15:00:00Z', 6000000000, 1200000, 60000000, 'liquify-midgard-swaps', 2)`);

    // Seed completed WS-priced swap candidates on Oct 29 (after 12:00Z), Oct 30, Oct 31, and Nov 5 14:30Z.
    const insertSwap = (txId, at, feeRune, swappedRune, inputAsset = 'BTC.BTC', outputAsset = 'ETH.ETH') => client.query(
      `insert into financials_swap_candidates
         (tx_id, day, first_seen_at, first_height, status, started, complete, completed_at,
          input_asset, input_e8, output_asset, rune_value_e8, swapped_rune_e8, fee_rune_e8, streaming)
       values ($1, ($2::timestamptz at time zone 'UTC')::date, $2::timestamptz, 100, 'observed', true, true, $2::timestamptz,
          $3, 100000000, $4, $5::numeric, $5::numeric, $6::numeric, false)`,
      [txId, at, inputAsset, outputAsset, String(BigInt(swappedRune) * 100_000_000n), String(BigInt(feeRune) * 100_000_000n)]
    );
    await insertSwap('TX-OCT29-LATE', '2026-10-29T18:00:00Z', 30, 500);
    await insertSwap('TX-OCT30-TOP', '2026-10-30T10:00:00Z', 100, 1000);
    await insertSwap('TX-OCT31-MID', '2026-10-31T10:00:00Z', 50, 700, 'ETH.ETH', 'BTC.BTC');
    await insertSwap('TX-NOV05-HR14', '2026-11-05T14:30:00Z', 40, 600);

    // 1. Pre-ledger month: complete pools, swaps marked before-tracking
    const sep = await readFinancialPeriod('month', '2026-09', { client, now: () => refNow, cache: false });
    assert.equal(sep.swapAvailability, 'before-tracking');
    assert.deepEqual(sep.swaps, []);
    assert.deepEqual(sep.pools.map(p => [p.asset, p.volumeUsd]), [['BTC.BTC', 30000]]);
    assert.equal(sep.poolRanking.complete, true);

    // 2. Backfill daily swap rollups via migration 087 table
    const backfill = await refreshFinancialLedgerSwapDays(client, { now: () => refNow, limit: 8, wsSwapPricing: true });
    assert.equal(backfill.computed, 6); // Oct 30, Oct 31, Nov 1, Nov 2, Nov 3, Nov 4
    const storedCount = await client.query('select count(*)::int as c from financials_ledger_swap_days');
    assert.equal(storedCount.rows[0].c, 6);

    // 3. Boundary week (Oct 26..Nov 1) merges partial Oct 29 + stored Oct 30/31 + includes mid-week ETH.ETH pool!
    const octWeek = await readFinancialPeriod('week', '2026-10-29', { client, now: () => refNow, cache: false });
    assert.equal(octWeek.start, '2026-10-26');
    assert.equal(octWeek.endDay, '2026-11-01');
    assert.equal(octWeek.partialCoverage, true);
    assert.equal(octWeek.coverageFrom, '2026-10-29T12:00:00.000Z');
    assert.deepEqual(octWeek.swaps.map(s => s.txId), ['TX-OCT30-TOP', 'TX-OCT31-MID', 'TX-OCT29-LATE']);
    assert.deepEqual(octWeek.pools.map(p => [p.asset, p.volumeUsd]), [['ETH.ETH', 15000], ['BTC.BTC', 14000]]);
    assert.equal(octWeek.poolRanking.complete, true);

    // 4. Tracked UTC hour (2026-11-05T14:00:00Z) ranks exact hour swaps + 900s prefix subtracted pools
    const hr14 = await readFinancialPeriod('hour', '2026-11-05T14:00:00Z', { client, now: () => refNow, cache: false });
    assert.equal(hr14.period, 'hour');
    assert.deepEqual(hr14.swaps.map(s => s.txId), ['TX-NOV05-HR14']);
    assert.deepEqual(hr14.pools.map(p => [p.asset, p.volumeUsd]), [['BTC.BTC', 10000], ['ETH.ETH', 4000]]);

    // 5. Chain flows for boundary week compose stored + partial slice
    const wkFlows = await readFinancialPeriodChainFlows('week', '2026-10-26', { client, now: () => refNow, cache: false });
    assert.equal(wkFlows.availability, 'tracked');
    assert.equal(wkFlows.partialCoverage, true);
    assert.equal(wkFlows.totalRune, 2200); // 500 + 1000 + 700
    assert.equal(wkFlows.swaps, 3);
  } finally {
    await client.query('rollback').catch(() => {});
    await client.end();
  }
});
