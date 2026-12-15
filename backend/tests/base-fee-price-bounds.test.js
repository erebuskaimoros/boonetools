import assert from 'node:assert/strict';
import test from 'node:test';
import pg from 'pg';

// Run with ACQUISITION_TEST_DATABASE_URL pointing at the migrated disposable
// acquisition database. Every fixture lives in connection-local temporary tables.
const databaseUrl = process.env.ACQUISITION_TEST_DATABASE_URL;
const integration = databaseUrl ? test : test.skip;
if (databaseUrl) {
  const name = decodeURIComponent(new URL(databaseUrl).pathname.slice(1));
  assert.match(name, /^(?:boonetools_)?acquisition_test(?:_|$)/,
    'Pricing integration checks require an explicitly selected disposable database');
}
process.env.DATABASE_URL ||= 'postgresql://localhost/unused';
const { refreshRujiraBaseFeePrices } = await import('../src/shared/rujira-base-fees.js');

async function fixture(t) {
  const db = new pg.Client({ connectionString: databaseUrl });
  await db.connect();
  t.after(() => db.end());
  await db.query("set timezone = 'America/New_York'");
  await db.query('create temporary table rujira_base_fee_events (like public.rujira_base_fee_events including all)');
  await db.query('create temporary table rujira_base_fee_rune_price_hours (like public.rujira_base_fee_rune_price_hours including all)');
  await db.query(`insert into rujira_base_fee_rune_price_hours
    (hour_start, rune_price_usd, fetched_at, completed_at)
    values ('2026-07-28T12:00:00Z', 2, now(), now()),
           ('2026-08-03T00:00:00Z', 3, now(), now())`);
  const queries = [];
  const calls = [];
  const client = { query: async (sql, values) => {
    queries.push(sql);
    return db.query(sql, values);
  } };
  const options = { now: '2026-09-02T12:00:00Z', loadPrices: async (_client, starts, settings) => {
    calls.push({ starts, interval: settings.interval });
    // There are no newly acquired rows. Pricing must still join the existing
    // matching hourly observation rather than discard or substitute it.
    return { rows: [], requests: 0, pending_buckets: 0, errors: [] };
  } };
  const add = (key, time, { included = true, price = 0, source = 'legacy', fee = 10 } = {}) => db.query(
    `insert into rujira_base_fee_events
       (event_key, canonical_key, height, block_time, liquidity_fee_rune,
        rune_price_usd, liquidity_fee_usd, included, source, updated_at)
     values ($1, $1, 1, $2, $6, $3::double precision, $3::double precision * $6::double precision, $4, $5, '2026-08-12T00:00:00Z')`,
    [key, time, price, included, source, fee]);
  const rows = async () => Object.fromEntries((await db.query(`select event_key,
    rune_price_usd, liquidity_fee_usd, updated_at from rujira_base_fee_events order by event_key`))
    .rows.map(row => [row.event_key, { price: row.rune_price_usd, usd: row.liquidity_fee_usd, updated: row.updated_at.toISOString() }]));
  const updates = () => queries.filter(sql => /\bupdate\s+rujira_base_fee_events\b/i.test(sql));
  return { db, client, options, calls, queries, updates, add, rows };
}

integration('fully priced historical hours skip acquisition and event updates', async t => {
  const f = await fixture(t);
  await f.add('already-priced', '2026-07-28T12:00:00Z', { price: 2 });
  await f.add('dune-unpriced', '2026-08-04T12:00:00Z', { source: 'dune' });
  const before = await f.rows();
  const result = await refreshRujiraBaseFeePrices(f.client, f.options);
  assert.deepEqual(f.calls, [], 'No unpriced legacy rows means no hourly cache/acquisition sweep');
  assert.equal(f.updates().length, 0, 'No unpriced rows means no all-history UPDATE attempt');
  assert.equal(result.priced_events, 0);
  assert.deepEqual(await f.rows(), before);
});

integration('late unpriced rows use their stored UTC hour without repricing history or other hours', async t => {
  const f = await fixture(t);
  await f.add('already-valued', '2026-07-28T12:00:00Z', { price: 1.25 });
  // Midnight Monday UTC is Sunday in the database session timezone.
  await f.add('late-included', '2026-08-03T00:00:00Z');
  await f.add('late-excluded', '2026-08-03T00:05:00Z', { included: false });
  await f.add('other-hour-excluded', '2026-08-03T01:00:00Z', { included: false });
  await f.add('dune-unpriced', '2026-08-04T12:00:00Z', { source: 'dune' });
  const before = await f.rows();
  const result = await refreshRujiraBaseFeePrices(f.client, f.options);
  const after = await f.rows();
  assert.equal(after['late-included'].price, 3);
  assert.equal(after['late-included'].usd, 30);
  assert.equal(after['late-excluded'].price, 3, 'Preserve pricing of excluded rows in an actively needed hour');
  assert.deepEqual(after['already-valued'], before['already-valued'], 'A prior nonzero valuation must remain unchanged');
  assert.deepEqual(after['other-hour-excluded'], before['other-hour-excluded'], 'Unrelated hours must not be visited by the UPDATE');
  assert.deepEqual(after['dune-unpriced'], before['dune-unpriced'], 'Dune valuations are source-owned');
  assert.deepEqual(f.calls, [], 'late arrivals use the finalized hourly rate without reacquisition');
  assert.equal(result.priced_events, 2);
  f.calls.length = 0;
  f.queries.length = 0;
  const next = await refreshRujiraBaseFeePrices(f.client, f.options);
  assert.deepEqual(f.calls, []);
  assert.equal(f.updates().length, 0);
  assert.equal(next.priced_events, 0);
  assert.deepEqual(await f.rows(), after);
});

integration('excluded rows alone do not schedule hourly price acquisition', async t => {
  const f = await fixture(t);
  await f.add('excluded-only', '2026-08-04T12:00:00Z', { included: false });
  const before = await f.rows();
  await refreshRujiraBaseFeePrices(f.client, f.options);
  assert.deepEqual(f.calls, []);
  assert.equal(f.updates().length, 0);
  assert.deepEqual(await f.rows(), before);
});


integration('zero native fees need no USD price and do not schedule acquisition', async t => {
  const f = await fixture(t);
  await f.add('zero', '2026-08-04T12:00:00Z', { fee: 0 });
  const before = await f.rows();
  const result = await refreshRujiraBaseFeePrices(f.client, f.options);
  assert.deepEqual(f.calls, []);
  assert.equal(result.priced_events, 0);
  assert.deepEqual(await f.rows(), before);
});

integration('a transient pricing timeout recovers the matching current hour without rewriting old valuations', async t => {
  const f = await fixture(t);
  await f.add('old-valued', '2026-07-28T12:00:00Z', { price: 1.25 });
  await f.add('new-v2-fee', '2026-11-03T12:00:00Z', { fee: 2 });
  await f.add('dune-owned', '2026-11-03T13:00:00Z', { source: 'dune' });
  const before = await f.rows();
  let clock = Date.parse('2026-11-03T12:30:00Z');
  const requests = [], waits = [], cached = [];
  const result = await refreshRujiraBaseFeePrices(f.client, { ...f.options,
    loadPrices: undefined,
    now: () => new Date(clock),
    loadCached: async () => null,
    saveCached: async (_client, observation) => { cached.push(observation); },
    sleep: async ms => { waits.push(ms); clock += ms; },
    fetchMidgard: async (route, settings) => {
      assert.equal(settings.bases.length, 1, 'price request remains pinned');
      requests.push(route);
      if (requests.length === 1) throw new DOMException('timeout', 'TimeoutError');
      const params = new URL(route, 'https://midgard.example.invalid').searchParams;
      assert.equal(params.get('interval'), 'hour');
      assert.equal(Number(params.get('from')), Date.parse('2026-11-03T12:00:00Z') / 1000);
      assert.equal(Number(params.get('to')), Date.parse('2026-11-03T13:00:00Z') / 1000);
      return { intervals: [{ startTime: params.get('from'), endTime: params.get('to'), runePriceUSD: '0.6' }] };
    }
  });
  const after = await f.rows();
  assert.equal(requests.length, 2);
  assert.equal(waits.length, 1);
  assert.ok(waits[0] <= 120000);
  assert.equal(result.priced_events, 1);
  assert.equal(after['new-v2-fee'].price, 0.6);
  assert.equal(after['new-v2-fee'].usd, 1.2);
  assert.deepEqual(after['old-valued'], before['old-valued']);
  assert.deepEqual(after['dune-owned'], before['dune-owned']);
  assert.equal(cached.length, 1);
  assert.equal(cached[0].completedAt, null, 'current hour remains provisional');
  assert.equal((await f.db.query("select liquidity_fee_rune from rujira_base_fee_events where event_key = 'new-v2-fee'")).rows[0].liquidity_fee_rune, 2);
  assert.equal((await f.db.query("select rune_price_usd from rujira_base_fee_rune_price_hours where hour_start = '2026-11-03T12:00:00Z'")).rows[0].rune_price_usd, 0.6);
});

integration('hourly fees split adjacent UTC hours and finalize provisional prices even without new activity', async t => {
  const f = await fixture(t);
  await f.add('one', '2026-09-02T11:59:59.999Z');
  await f.add('two', '2026-09-02T12:00:00Z');
  await f.add('three', '2026-09-02T12:42:00Z', { fee: 5 });
  await f.add('imported', '2026-09-02T12:42:00Z', { source: 'dune', price: 9 });
  const calls = [];
  async function run(now, rate) {
    return refreshRujiraBaseFeePrices(f.client, { now, loadPrices: async (_, starts, opts) => {
      calls.push({ starts, interval: opts.interval });
      return starts.map(start => {
        const end = new Date(Date.parse(start) + 3600000).toISOString();
        return { start, end, price: start.includes('T11:') ? 2 : rate,
          observedAt: now, completed: Date.parse(end) <= Date.parse(now) };
      });
    } });
  }
  const first = await run('2026-09-02T12:50:00Z', 3);
  assert.equal(first.priced_events, 3);
  assert.deepEqual(calls[0].starts.sort(), ['2026-09-02T11:00:00.000Z', '2026-09-02T12:00:00.000Z']);
  assert.equal(calls[0].interval, 'hour');
  const rows = await f.rows();
  assert.equal(rows.one.usd, 20);
  assert.equal(rows.two.usd, 30);
  assert.equal(rows.three.usd, 15);
  const second = await run('2026-09-02T13:05:00Z', 4);
  assert.deepEqual(calls[1].starts, ['2026-09-02T12:00:00.000Z']);
  assert.equal(second.priced_events, 2);
  const final = await f.rows();
  assert.deepEqual(final.one, rows.one);
  assert.equal(final.two.usd, 40);
  assert.equal(final.three.usd, 20);
  assert.equal(final.imported.usd, 90);
  await run('2026-09-02T13:10:00Z', 5);
  assert.equal(calls.length, 2);
});

integration('historical conversion keeps a weekly value until a verified price for that exact hour arrives', async t => {
  const f = await fixture(t);
  await f.add('earlier', '2026-08-03T01:10:00Z', { price: 1.25 });
  await f.add('missing', '2026-08-03T01:11:00Z');
  await f.db.query("insert into rujira_base_fee_rune_price_hours (hour_start) values ('2026-08-03T01:00:00Z')");
  const before = await f.rows();
  await refreshRujiraBaseFeePrices(f.client, f.options);
  assert.deepEqual(await f.rows(), before);
  const recovered = await refreshRujiraBaseFeePrices(f.client, {
    ...f.options, loadPrices: async () => [{
      start: '2026-08-03T01:00:00.000Z', end: '2026-08-03T02:00:00.000Z', price: 0.75, completed: true
    }]
  });
  assert.equal(recovered.priced_events, 2);
  const after = await f.rows();
  assert.equal(after.earlier.usd, 7.5);
  assert.equal(after.missing.usd, 7.5);
});

integration('dashboard sums hourly USD amounts, weighting the implied rate by priced RUNE', async t => {
  const { getRujiraBaseFeesDashboardPayload } = await import('../src/shared/rujira-base-fees.js');
  const f = await fixture(t);
  for (const name of ['actions', 'blocks', 'sync_state', 'job_runs']) {
    await f.db.query(`create temporary table rujira_base_fee_${name} (like public.rujira_base_fee_${name} including all)`);
  }
  await f.add('morning', '2026-08-03T00:15:00Z', { fee: 2 });
  await f.add('later', '2026-08-03T01:25:00Z', { fee: 8 });
  await refreshRujiraBaseFeePrices(f.client, {
    ...f.options, loadPrices: async () => [{
      start: '2026-08-03T01:00:00Z', end: '2026-08-03T02:00:00Z', price: 1, completed: true
    }]
  });
  const result = await getRujiraBaseFeesDashboardPayload(f.db);
  assert.equal(result.meta.totalLiquidityFeeRune, 10);
  assert.equal(result.meta.totalLiquidityFeeUsd, 14);
  assert.equal(result.meta.pendingPriceHours, 0);
  assert.equal(result.meta.provisionalPriceHours, 0);
  for (const row of [result.daily[0], result.weekly[0]]) {
    assert.equal(row.liquidity_fee_usd, 14);
    assert.equal(row.rune_price_usd, 1.4);
  }
});
