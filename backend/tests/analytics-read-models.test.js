import assert from 'node:assert/strict';
import test from 'node:test';

process.env.DATABASE_URL ||= 'postgres://test:test@127.0.0.1:1/test';

const {
  buildRapidSwapsSummaryPayload,
  computeRapidSwapsModelRevision,
  selectRapidSwapChartBuckets
} = await import('../src/shared/rapid-swaps-dashboard.js');
const {
  RAPID_SWAPS_MIN_INTERVAL_MS,
  RAPID_SWAPS_NEW_SWAP_MIN_INTERVAL_MS,
  refreshRapidSwapsReadModel
} = await import('../src/shared/analytics-read-models.js');
const { getRapidSwapsPagination } = await import('../src/handlers/rapid-swaps.js');
const {
  decodeReservePaymentCursor,
  getRujiraReservePaymentEventPage,
  getRujiraReservePaymentsDashboardPayload
} = await import('../src/shared/rujira-reserve-payments.js');
const { buildNodeVotesSummaryPayload } = await import('../src/handlers/node-votes.js');
const { buildTcFeeDashPayload } = await import('../src/shared/tc-fee-dash.js');
const {
  buildRapidSwapMarketHistoryPayload,
  selectRapidSwapMarketHistory
} = await import('../src/shared/rapid-swaps-market-history.js');
const { refreshNodeVotesReadModel } = await import('../src/shared/node-votes-read-model.js');

test('rapid swaps defaults to a bounded page and requires explicit legacy opt-in for all rows', () => {
  const normal = getRapidSwapsPagination(new URL('http://localhost/rapid-swaps'));
  assert.equal(normal.includeAll, false);
  assert.equal(normal.limit, 50);

  const ignored = getRapidSwapsPagination(new URL('http://localhost/rapid-swaps?include_all=true'));
  assert.equal(ignored.includeAll, false);

  const legacy = getRapidSwapsPagination(new URL('http://localhost/rapid-swaps?legacy=1&include_all=true'));
  assert.equal(legacy.includeAll, true);
});

test('rapid swap chart buckets retain cumulative seeds without raw rows', () => {
  const result = selectRapidSwapChartBuckets([
    { bucket_start: '2026-07-01T00:00:00.000Z', swap_count: 2, cumulative_count: 2, cumulative_volume_usd: 20 },
    { bucket_start: '2026-07-02T00:00:00.000Z', swap_count: 3, cumulative_count: 5, cumulative_volume_usd: 50 },
    { bucket_start: '2026-07-03T00:00:00.000Z', swap_count: 4, cumulative_count: 9, cumulative_volume_usd: 90 }
  ], {
    from: Date.parse('2026-07-02T00:00:00.000Z') / 1000,
    to: Date.parse('2026-07-04T00:00:00.000Z') / 1000
  });

  assert.equal(result.buckets.length, 2);
  assert.equal(result.rowCount, 7);
  assert.equal(result.cumulativeCountBefore, 2);
  assert.equal(result.cumulativeVolumeBefore, 20);
});

test('rapid swap read model includes compact aggregates for every non-table view', async () => {
  const topSwapRow = {
    tx_id: 'TOP',
    action_date: '2026-04-25T00:00:00Z',
    observed_at: '2026-04-25T00:01:00Z',
    source_asset: 'BTC.BTC',
    target_asset: 'THOR.RUNE',
    comparable_volume_usd: 1000,
    streaming_count: 10,
    blocks_used: 2
  };
  const latestSwapRow = {
    tx_id: 'LATEST',
    action_date: '2026-07-18T00:00:00Z',
    observed_at: '2026-07-18T00:01:00Z',
    source_asset: 'BTC.BTC',
    target_asset: 'THOR.RUNE',
    comparable_volume_usd: 100,
    streaming_count: 10,
    blocks_used: 2
  };
  const client = {
    async query(sql, params = []) {
      if (sql.includes('min(observed_at)')) return { rows: [{ total_tracked: 1, cumulative_volume_usd: 100, total_subs: 10, total_blocks_used: 2, saved_blocks: 8, recent_24h_count: 1, recent_24h_volume_usd: 100 }] };
      if (sql.includes('order by comparable_volume_usd')) return { rows: [topSwapRow] };
      if (sql.includes('order by action_date desc, tx_id asc')) return { rows: [latestSwapRow] };
      if (sql.includes('where action_date >=') && sql.includes('limit $2')) return { rows: [latestSwapRow] };
      if (sql.includes("date_trunc('day'")) return { rows: [{ bucket_start: '2026-07-18', swap_count: 1, comparable_volume_usd: 100, total_subs: 10, total_blocks_used: 2, saved_blocks: 8 }] };
      if (sql.includes('cross join lateral')) return { rows: [
        { dimension: 'sub_swaps', label: '6-10', sort_order: 3, swap_count: 1, volume_usd: 100 },
        { dimension: 'time_saved_seconds', label: '<1m', sort_order: 2, swap_count: 1, volume_usd: 100 }
      ] };
      if (sql.includes('group by affiliate')) return { rows: [{ affiliate: 'be', swap_count: 1, volume_usd: 100 }] };
      if (sql.includes('group by source_asset')) return { rows: [{ source_asset: 'BTC.BTC', target_asset: 'THOR.RUNE', swap_count: 1, volume_usd: 100, avg_saved_blocks: 8, avg_pct_faster: 80 }] };
      if (sql.includes('rapid_swap_candidates')) return { rows: [{ count: 0 }] };
      if (sql.includes('rapid_swap_sync_state')) return { rows: [{ last_scanned_height: 1, last_scanned_at: '2026-07-18T00:01:00Z', stats_json: {} }] };
      if (sql.includes('rapid_swap_job_runs')) return { rows: [] };
      throw new Error(`Unexpected query: ${sql.slice(0, 80)} ${params}`);
    }
  };

  const payload = await buildRapidSwapsSummaryPayload(client, {
    now: new Date('2026-07-18T00:02:00Z')
  });
  assert.equal(payload.chart_buckets.length, 1);
  assert.equal(payload.top_20[0].tx_id, 'TOP');
  assert.equal(payload.latest_20[0].tx_id, 'LATEST');
  assert.match(payload.model_revision, /^1#[0-9a-f]{12}$/);
  assert.equal(payload.model_revision, computeRapidSwapsModelRevision(payload));
  assert.equal(payload.preaggregates.distributions.sub_swaps[0].bucket, '6-10');
  assert.equal(payload.preaggregates.affiliates[0].affiliate, 'be');
  assert.equal(payload.preaggregates.paths[0].avg_time_saved_seconds, 48);
  assert.deepEqual(payload.preaggregates.sankey[0], {
    source_asset: 'BTC.BTC',
    target_asset: 'THOR.RUNE',
    swap_count: 1,
    leg_volume_usd: 100,
    volume_usd: 100
  });
});

test('Reserve payment history uses an opaque bounded cursor', async () => {
  const calls = [];
  const rows = [1, 2, 3].map((height) => ({
    event_key: `event-${height}`,
    height,
    block_time: `2026-07-${20 - height}T00:00:00Z`,
    tx_id: `tx-${height}`,
    amount_base: 100000000,
    amount_rune: 1,
    rune_price_usd: 2,
    amount_usd: 2,
    coin: '100000000 THOR.RUNE',
    source: 'dune'
  }));
  const client = {
    async query(sql, params) {
      calls.push({ sql, params });
      return { rows };
    }
  };
  const first = await getRujiraReservePaymentEventPage(client, { limit: 2 });
  assert.equal(first.events.length, 2);
  assert.equal(first.pagination.has_next, true);
  assert.ok(decodeReservePaymentCursor(first.pagination.next_cursor));

  await getRujiraReservePaymentEventPage(client, {
    limit: 2,
    cursor: first.pagination.next_cursor
  });
  assert.equal(calls[1].params.length, 4);
  assert.match(calls[1].sql, /block_time, height, event_key/);
});

test('Reserve summary uses all-history aggregates and keeps its bounded compatibility events chronological', async () => {
  const recentRows = [
    { event_key: 'new', height: 2, block_time: '2026-07-18T00:00:00Z', tx_id: '', payment_type: 'pol', recipient: 'thor1pol', memo: 'POL', amount_base: 1, amount_rune: 1, rune_price_usd: 2, amount_usd: 2, source: 'scheduled-cadence' },
    { event_key: 'old', height: 1, block_time: '2026-07-17T00:00:00Z', tx_id: 'old', payment_type: 'reserve', recipient: 'thor1reserve', memo: 'RESERVE', amount_base: 2, amount_rune: 2, rune_price_usd: 2, amount_usd: 4, source: 'dune' }
  ];
  const client = {
    async query(sql) {
      if (sql.includes("date_trunc('week'")) return { rows: [{ week_start: '2026-07-13', payments: 1, payment_rune: 2, payment_usd: 4, rune_price_usd: 2, pol_payments: 1, pol_rune: 1, pol_usd: 2, settlement_payments: 2, settlement_rune: 3, settlement_usd: 6, settlement_rune_price_usd: 2 }] };
      if (sql.includes("date_trunc('day'")) return { rows: [
        { day_start: '2026-07-17', payments: 1, payment_rune: 2, payment_usd: 4, rune_price_usd: 2, pol_payments: 0, pol_rune: 0, pol_usd: 0, settlement_payments: 1, settlement_rune: 2, settlement_usd: 4, settlement_rune_price_usd: 2 },
        { day_start: '2026-07-18', payments: 0, payment_rune: 0, payment_usd: 0, rune_price_usd: 0, pol_payments: 1, pol_rune: 1, pol_usd: 2, settlement_payments: 1, settlement_rune: 1, settlement_usd: 2, settlement_rune_price_usd: 2 }
      ] };
      if (sql.includes('select event_key, height')) return { rows: recentRows };
      if (sql.includes('event_count')) return { rows: [{ event_count: 2000, reserve_event_count: 1200, pol_event_count: 800, active_heights: 1200, settlement_active_heights: 1200, payment_rune: 2, payment_usd: 4, pol_rune: 1, pol_usd: 2, settlement_rune: 3, settlement_usd: 6, min_height: 1, max_height: 2, first_payment_at: '2026-01-01T00:00:00Z', latest_payment_at: '2026-07-18T00:00:00Z', first_settlement_at: '2026-01-01T00:00:00Z', latest_settlement_at: '2026-07-18T00:00:00Z', updated_at: '2026-07-18T00:01:00Z' }] };
      return { rows: [] };
    }
  };
  const payload = await getRujiraReservePaymentsDashboardPayload(client, { eventLimit: 100 });
  assert.equal(payload.daily.length, 2);
  assert.equal(payload.daily.at(-1).cumulative_usd, 4);
  assert.equal(payload.daily.at(-1).cumulative_pol_usd, 2);
  assert.equal(payload.daily.at(-1).cumulative_settlement_usd, 6);
  assert.equal(payload.meta.eventCount, 1200);
  assert.equal(payload.meta.polEventCount, 800);
  assert.equal(payload.meta.settlementEventCount, 2000);
  assert.equal(payload.meta.totalPaymentUsd, 4);
  assert.equal(payload.meta.totalPolUsd, 2);
  assert.equal(payload.meta.totalPolPaymentUsd, 2);
  assert.equal(payload.meta.totalSettlementUsd, 6);
  assert.equal(payload.recent_events[0].paymentType, 'pol');
  assert.deepEqual(payload.events.map((row) => row.event_key), ['old', 'new']);
  assert.deepEqual(payload.recent_events.map((row) => row.event_key), ['new', 'old']);
  assert.equal(payload.events_page.scope, 'latest');
  assert.equal(payload.meta.firstPaymentAt, '2026-01-01T00:00:00.000+00:00');
});

test('node vote read model strips large histories and stays DB-only', async () => {
  const voteRows = [{
    event_key: 'vote-1',
    tx_id: 'TX1',
    height: 10,
    block_time: '2026-07-18T00:00:00Z',
    event_index: 0,
    node_address: 'thor1node00000000000000000000000000000000000',
    node_operator_address: 'thor1operator000000000000000000000000000000',
    node_status: 'Active',
    mimir_key: 'HALTTRADING',
    vote_value: '1',
    vote_value_numeric: 1,
    source: 'dune',
    observed_at: '2026-07-18T00:01:00Z'
  }];
  const client = {
    async query(sql) {
      if (sql.includes('from node_votes')) return { rows: voteRows };
      return { rows: [] };
    }
  };
  const result = await buildNodeVotesSummaryPayload(client, {
    now: new Date('2026-07-18T00:02:00Z'),
    since: '2026-01-01T00:00:00Z'
  });
  assert.equal(result.payload.by_vote.length, 1);
  assert.equal(result.payload.by_vote[0].vote_history, undefined);
  assert.equal(result.payload.by_vote[0].node_votes, undefined);
  assert.ok(Array.isArray(result.payload.by_vote[0].effective_history));
  assert.equal(result.payload.by_node[0].vote_history, undefined);
  assert.equal(result.payload.chain_state.source, 'stored-node-vote-metadata');
});

test('failed Node provider refresh records an error without republishing stale chain state', async () => {
  const statements = [];
  const client = {
    async query(sql) {
      statements.push(sql);
      if (sql.includes('insert into api_read_model_runs')) return { rows: [{ id: 44 }] };
      if (sql.includes('from api_read_models')) return { rows: [] };
      return { rows: [] };
    }
  };
  await assert.rejects(() => refreshNodeVotesReadModel({
    client,
    force: true,
    now: new Date('2026-07-18T00:02:00Z'),
    loadNodeVoteChainState: async () => { throw new Error('thornode unavailable'); }
  }), /thornode unavailable/);
  assert.equal(statements.some((sql) => sql.includes('insert into api_read_models')), false);
  assert.equal(statements.some((sql) => sql.includes('update api_read_model_runs')), true);
});

test('TC Fee Dash payload is built once from the canonical database window', async () => {
  const client = {
    async query() {
      return { rows: [{
        id: 'day:2026-07-17',
        period: 'day',
        window_start: '2026-07-17',
        window_end: '2026-07-18',
        window_label: 'Jul 17',
        tc_fees_usd: 10,
        global_exchange_volume_usd: 1_000_000,
        thorchain_volume_usd: 100_000,
        updated_at: '2026-07-18T00:00:00Z'
      }] };
    }
  };
  const result = await buildTcFeeDashPayload(client, {
    generatedAt: '2026-07-18T00:01:00Z'
  });
  assert.equal(result.payload.rows.length, 1);
  assert.equal(result.payload.meta.period, 'day');
  assert.equal(result.sourceUpdatedAt, '2026-07-18T00:00:00.000Z');
});

test('scheduled swap-history snapshot supports bounded hourly and calendar-week reads', async () => {
  const calls = [];
  const payload = await buildRapidSwapMarketHistoryPayload({
    now: new Date('2026-07-20T12:34:00Z'),
    startTime: '2026-07-10T00:00:00Z',
    fetchMidgard: async ({ interval, from, to }) => {
      calls.push({ interval, from: Number(from), to: Number(to) });
      const step = interval === 'hour' ? 3600 : 86400;
      return {
        meta: { source: 'midgard' },
        intervals: [0, 1, 2].map((offset) => ({
          startTime: String(Number(from) + offset * step),
          endTime: String(Number(from) + (offset + 1) * step),
          totalVolumeUSD: '100',
          totalCount: '2'
        }))
      };
    }
  });
  assert.deepEqual(calls.map((call) => call.interval), ['hour', 'day']);
  assert.ok(calls.every((call) => call.from >= Date.parse('2026-07-10T00:00:00Z') / 1000));
  assert.equal(payload.segments.hour.intervals.length, 3);
  assert.equal(payload.segments.day.intervals.length, 3);

  const monday = Date.parse('2026-07-13T00:00:00Z') / 1000;
  const weekly = selectRapidSwapMarketHistory({
    as_of: '2026-07-20T12:00:00Z',
    segments: {
      day: {
        source: 'midgard',
        intervals: [0, 1].map((offset) => ({
          startTime: String(monday + offset * 86400),
          endTime: String(monday + (offset + 1) * 86400),
          totalVolumeUSD: '100',
          totalCount: '2'
        }))
      }
    }
  }, {
    interval: 'week',
    from: monday,
    to: monday + 7 * 86400
  });
  assert.equal(weekly.intervals.length, 1);
  assert.equal(weekly.intervals[0].startTime, String(monday));
  assert.equal(weekly.intervals[0].totalVolumeUSD, '200');
  assert.equal(weekly.intervals[0].totalCount, '4');
});

test('Midgard swap-history chunks ranges at the provider interval cap', async () => {
  const calls = [];
  const payload = await buildRapidSwapMarketHistoryPayload({
    now: new Date('2026-07-20T12:00:00Z'),
    startTime: '2026-07-01T00:00:00Z',
    fetchMidgard: async ({ interval, from, to }) => {
      const step = interval === 'hour' ? 3600 : 86400;
      calls.push({ interval, from: Number(from), to: Number(to), step });
      return {
        meta: { source: 'midgard' },
        intervals: [{
          startTime: from,
          endTime: String(Math.min(Number(to), Number(from) + step)),
          totalVolumeUSD: '1',
          totalCount: '1'
        }]
      };
    }
  });

  const hourCalls = calls.filter((call) => call.interval === 'hour');
  const dayCalls = calls.filter((call) => call.interval === 'day');
  assert.equal(hourCalls.length, 2);
  assert.equal(dayCalls.length, 1);
  assert.ok(calls.every((call) => call.to - call.from <= 400 * call.step));
  assert.equal(payload.segments.hour.source, 'midgard');
  assert.equal(payload.segments.hour.meta.chunks, 2);
  assert.equal(payload.segments.day.meta.chunks, 1);
});

test('a failed swap-history refresh preserves its source watermark and remains visibly stale', async () => {
  const priorObservedAt = '2026-07-19T12:00:00.000Z';
  const hourStart = Date.parse('2026-07-19T10:00:00Z') / 1000;
  const dayStart = Date.parse('2026-07-19T00:00:00Z') / 1000;
  const payload = await buildRapidSwapMarketHistoryPayload({
    now: new Date('2026-07-20T12:00:00Z'),
    startTime: '2026-04-01T00:00:00Z',
    previous: {
      as_of: priorObservedAt,
      source_updated_at: priorObservedAt,
      segments: {
        hour: {
          interval: 'hour',
          source: 'dune',
          observed_at: priorObservedAt,
          intervals: [{ startTime: String(hourStart), endTime: String(hourStart + 3600), totalVolumeUSD: '1', totalCount: '1' }]
        },
        day: {
          interval: 'day',
          source: 'midgard',
          observed_at: priorObservedAt,
          intervals: [{ startTime: String(dayStart), endTime: String(dayStart + 86400), totalVolumeUSD: '2', totalCount: '1' }]
        }
      }
    },
    fetchMidgard: async () => { throw new Error('midgard down'); }
  });

  assert.equal(payload.as_of, '2026-07-20T12:00:00.000Z');
  assert.equal(payload.source_updated_at, priorObservedAt);
  assert.equal(payload.stale, true);
  assert.equal(payload.segments.hour.observed_at, priorObservedAt);

  const selected = selectRapidSwapMarketHistory(payload, {
    interval: 'hour',
    from: hourStart,
    to: hourStart + 3600,
    nowMs: Date.parse('2026-07-20T12:00:00Z')
  });
  assert.equal(selected.stale, true);
  assert.equal(selected.meta.source_updated_at, priorObservedAt);
  assert.equal(selected.meta.source_age_seconds, 86_400);
});

test('swap-history refresh fetches overlap windows and merges them into retained history', async () => {
  const now = new Date('2026-07-20T12:00:00Z');
  const oldHour = Date.parse('2026-07-10T00:00:00Z') / 1000;
  const recentHour = Date.parse('2026-07-20T10:00:00Z') / 1000;
  const oldDay = Date.parse('2026-07-01T00:00:00Z') / 1000;
  const recentDay = Date.parse('2026-07-19T00:00:00Z') / 1000;
  const calls = [];
  const payload = await buildRapidSwapMarketHistoryPayload({
    now,
    startTime: '2026-07-01T00:00:00Z',
    previous: {
      as_of: '2026-07-20T10:30:00Z',
      segments: {
        hour: {
          observed_at: '2026-07-20T10:30:00Z',
          intervals: [oldHour, recentHour].map((startTime) => ({
            startTime: String(startTime),
            endTime: String(startTime + 3600),
            totalVolumeUSD: '1',
            totalCount: '1'
          }))
        },
        day: {
          observed_at: '2026-07-19T23:30:00Z',
          intervals: [oldDay, recentDay].map((startTime) => ({
            startTime: String(startTime),
            endTime: String(startTime + 86400),
            totalVolumeUSD: '1',
            totalCount: '1'
          }))
        }
      }
    },
    fetchMidgard: async ({ interval, from, to }) => {
      calls.push({ interval, from: Number(from), to: Number(to) });
      const step = interval === 'hour' ? 3600 : 86400;
      return {
        intervals: [{
          startTime: String(from),
          endTime: String(Number(from) + step),
          totalVolumeUSD: '9',
          totalCount: '3'
        }]
      };
    }
  });

  const hourCall = calls.find((call) => call.interval === 'hour');
  const dayCall = calls.find((call) => call.interval === 'day');
  assert.equal(hourCall.from, recentHour + 3600 - 48 * 3600);
  assert.equal(dayCall.from, recentDay + 86400 - 14 * 86400);
  assert.equal(payload.segments.hour.incremental, true);
  assert.equal(payload.segments.day.incremental, true);
  assert.ok(payload.segments.hour.intervals.some((row) => Number(row.startTime) === oldHour));
  assert.ok(payload.segments.day.intervals.some((row) => Number(row.startTime) === oldDay));
  assert.ok(payload.segments.hour.intervals.some((row) => row.totalVolumeUSD === '9'));
});

test('swap-history provider deadlines keep prior segments without object-string warnings', async () => {
  const observedAt = '2026-07-19T12:00:00.000Z';
  const segment = (interval, startTime, step) => ({ interval, source: 'midgard', observed_at: observedAt,
    intervals: [{ startTime: String(startTime), endTime: String(startTime + step), totalVolumeUSD: '1', totalCount: '1' }] });
  const payload = await buildRapidSwapMarketHistoryPayload({
    now: new Date('2026-07-20T12:00:00Z'),
    startTime: '2026-07-01T00:00:00Z',
    previous: { as_of: observedAt, source_updated_at: observedAt, segments: {
      hour: segment('hour', Date.parse('2026-07-19T10:00:00Z') / 1000, 3600),
      day: segment('day', Date.parse('2026-07-19T00:00:00Z') / 1000, 86400)
    } },
    midgardTimeoutMs: 5,
    fetchMidgard: async () => new Promise(() => {})
  });
  assert.equal(payload.stale, true);
  assert.match(payload.warning, /timed out after 5ms/);
  assert.doesNotMatch(payload.warning, /\[object Object\]/);
});

test('selectRapidSwapMarketHistory supports >180d day ranges and splices today partial UTC day from hourly buckets', () => {
  const startDay = Date.parse('2026-04-01T00:00:00Z') / 1000;
  const yesterday = Date.parse('2026-12-03T00:00:00Z') / 1000;
  const today = Date.parse('2026-12-04T00:00:00Z') / 1000;
  const payload = {
    as_of: '2026-12-04T19:05:00.000Z',
    source_updated_at: '2026-12-04T19:05:00.000Z',
    stale: false,
    segments: {
      day: {
        source: 'midgard',
        observed_at: '2026-12-04T01:02:00.000Z',
        intervals: [
          { startTime: String(startDay), endTime: String(startDay + 86400), totalVolumeUSD: '10000', totalCount: '50' },
          { startTime: String(yesterday), endTime: String(today), totalVolumeUSD: '20000', totalCount: '80' },
          // Midgard zero-fills today's unfinished UTC day bucket
          { startTime: String(today), endTime: String(today + 86400), totalVolumeUSD: '0', totalCount: '0' }
        ]
      },
      hour: {
        source: 'midgard',
        observed_at: '2026-12-04T19:02:00.000Z',
        intervals: [
          { startTime: String(today), endTime: String(today + 3600), totalVolumeUSD: '3500', totalCount: '12' },
          { startTime: String(today + 3600), endTime: String(today + 7200), totalVolumeUSD: '4500', totalCount: '18' }
        ]
      }
    }
  };

  // Requesting 247-day span (2026-04-01..2026-12-04T19:05Z) using interval=day succeeds (no 416)
  // AND splices today's completed hourly buckets onto today's zero-filled day bucket.
  const selected = selectRapidSwapMarketHistory(payload, {
    interval: 'day',
    from: startDay,
    to: today + 19 * 3600,
    nowMs: Date.parse('2026-12-04T19:05:00.000Z')
  });
  assert.equal(Boolean(selected.unavailable), false);
  assert.equal(selected.meta.today_spliced_from_hourly, true);
  assert.equal(selected.meta.source_updated_at, '2026-12-04T19:02:00.000Z');
  assert.equal(selected.intervals.length, 3);
  assert.deepEqual(selected.intervals[2], {
    startTime: String(today),
    endTime: String(today + 86400),
    totalVolumeUSD: '8000',
    totalCount: '30'
  });
});

test('buildRapidSwapMarketHistoryPayload gates Midgard refreshes on hour/day boundaries (D1) and reuses Financials read models when swapCount is present (D2)', async () => {
  const day1 = Date.parse('2026-07-19T00:00:00Z') / 1000;
  const day2 = Date.parse('2026-07-20T00:00:00Z') / 1000;
  const hour11 = Date.parse('2026-07-20T11:00:00Z') / 1000;

  // D1: Same UTC hour + day already settled after 01:00 UTC -> 0 Midgard calls
  const d1Calls = [];
  const d1Payload = await buildRapidSwapMarketHistoryPayload({
    now: new Date('2026-07-20T12:35:00Z'),
    startTime: '2026-07-19T00:00:00Z',
    previous: {
      as_of: '2026-07-20T12:05:00.000Z',
      segments: {
        hour: {
          interval: 'hour',
          source: 'midgard',
          observed_at: '2026-07-20T12:05:00.000Z',
          stale: false,
          intervals: [{ startTime: String(hour11), endTime: String(hour11 + 3600), totalVolumeUSD: '100', totalCount: '4' }]
        },
        day: {
          interval: 'day',
          source: 'midgard',
          observed_at: '2026-07-20T01:05:00.000Z',
          stale: false,
          intervals: [{ startTime: String(day1), endTime: String(day2), totalVolumeUSD: '500', totalCount: '20' }]
        }
      }
    },
    fetchMidgard: async (req) => { d1Calls.push(req); throw new Error('should not call Midgard'); }
  });
  assert.equal(d1Calls.length, 0);
  assert.equal(d1Payload.stale, false);
  assert.equal(d1Payload.segments.hour.reused, true);
  assert.equal(d1Payload.segments.day.reused, true);

  // D2: Fresh Financials daily + hourly models with swapCount -> 0 Midgard calls even on cold start
  const d2Calls = [];
  const d2Payload = await buildRapidSwapMarketHistoryPayload({
    now: new Date('2026-07-20T12:05:00Z'),
    startTime: '2026-07-19T00:00:00Z',
    financialsDaily: {
      stale: false,
      sourceUpdatedAt: '2026-07-20T12:00:00.000Z',
      payload: {
        stale: false,
        points: [
          { day: '2026-07-19', partial: false, volumeUsd: 1234.56, swapCount: 42 },
          { day: '2026-07-20', partial: true, volumeUsd: 200, swapCount: 8 }
        ]
      }
    },
    financialsHourly: {
      stale: false,
      sourceUpdatedAt: '2026-07-20T12:00:00.000Z',
      payload: {
        stale: false,
        points: [
          { start: hour11, through: hour11 + 3600, partial: false, volumeUsd: 250.25, swapCount: 9 }
        ]
      }
    },
    fetchMidgard: async (req) => { d2Calls.push(req); throw new Error('should not call Midgard'); }
  });
  assert.equal(d2Calls.length, 0);
  assert.equal(d2Payload.stale, false);
  assert.equal(d2Payload.segments.day.source, 'financials-read-model');
  assert.equal(d2Payload.segments.hour.source, 'financials-read-model');
  assert.deepEqual(d2Payload.segments.day.intervals, [{
    startTime: String(day1),
    endTime: String(day2),
    totalVolumeUSD: '123456',
    totalCount: '42'
  }]);
  assert.deepEqual(d2Payload.segments.hour.intervals, [{
    startTime: String(hour11),
    endTime: String(hour11 + 3600),
    totalVolumeUSD: '25025',
    totalCount: '9'
  }]);
});

test('refreshRapidSwapsReadModel honors 15s min interval when new swaps arrived and notifies only on revision advance', async () => {
  assert.equal(RAPID_SWAPS_NEW_SWAP_MIN_INTERVAL_MS, 15_000);
  assert.equal(RAPID_SWAPS_MIN_INTERVAL_MS, 45_000);

  const baseMs = Date.parse('2026-12-05T12:00:00.000Z');
  const previousModel = {
    key: 'rapid-swaps-summary:v1',
    generatedAt: new Date(baseMs).toISOString(),
    payload: {
      total_tracked: 10,
      model_revision: '100#aaaaaaaaaaaa'
    }
  };
  const makePayload = (revision, height = 101) => ({
    schema_version: 4,
    as_of: new Date(baseMs + 20_000).toISOString(),
    model_revision: revision,
    total_tracked: 11,
    recent_24h_count: 3,
    latest_20: [{ tx_id: 'TX_NEW', action_height: height }],
    chart_buckets: [],
    backend: { canonical_sync: { last_scanned_height: height, last_scanned_at: new Date(baseMs + 20_000).toISOString() } }
  });

  // 1. At 10s (<15s), skip even when new swaps arrived
  let publishCount = 0;
  const tooSoon = await refreshRapidSwapsReadModel({
    now: () => new Date(baseMs + 10_000),
    getReadModel: async () => previousModel,
    hasNewRapidSwaps: async () => true,
    buildAndPublish: async () => { publishCount += 1; return { ok: true }; }
  });
  assert.equal(tooSoon.skipped, true);
  assert.equal(publishCount, 0);

  // 2. At 20s (between 15s and 45s) with NO new swaps, skip
  const quiet = await refreshRapidSwapsReadModel({
    now: () => new Date(baseMs + 20_000),
    getReadModel: async () => previousModel,
    hasNewRapidSwaps: async () => false,
    buildAndPublish: async () => { publishCount += 1; return { ok: true }; }
  });
  assert.equal(quiet.skipped, true);
  assert.equal(publishCount, 0);

  // 3. At 20s WITH new swaps and advancing model_revision -> rebuild & emit post-commit notifyModelReady
  const notifications = [];
  const published = await refreshRapidSwapsReadModel({
    now: () => new Date(baseMs + 20_000),
    getReadModel: async () => previousModel,
    hasNewRapidSwaps: async () => true,
    buildRapidSwapsPayload: async () => makePayload('101#bbbbbbbbbbbb', 101),
    buildAndPublish: async ({ build, modelKey }) => {
      publishCount += 1;
      const built = await build({});
      return {
        ok: true,
        model: {
          key: modelKey,
          payload: built.payload,
          generatedAt: built.generatedAt,
          publishedAt: new Date(baseMs + 20_050).toISOString()
        }
      };
    },
    notifyModelReady: async (_client, event) => {
      notifications.push(event);
      return { ok: true, notified: true };
    }
  });
  assert.equal(published.ok, true);
  assert.equal(publishCount, 1);
  assert.equal(notifications.length, 1);
  assert.equal(notifications[0].model, 'rapid-swaps-summary:v1');
  assert.equal(notifications[0].revision, '101#bbbbbbbbbbbb');
  assert.equal(notifications[0].height, 101);

  // 4. At 50s (>=45s) with UNCHANGED model_revision -> rebuild runs, but notifyModelReady is NOT emitted
  notifications.length = 0;
  await refreshRapidSwapsReadModel({
    now: () => new Date(baseMs + 50_000),
    getReadModel: async () => previousModel,
    buildRapidSwapsPayload: async () => makePayload('100#aaaaaaaaaaaa', 100),
    buildAndPublish: async ({ build, modelKey }) => {
      const built = await build({});
      return {
        ok: true,
        model: {
          key: modelKey,
          payload: built.payload,
          generatedAt: built.generatedAt,
          publishedAt: new Date(baseMs + 50_050).toISOString()
        }
      };
    },
    notifyModelReady: async (_client, event) => {
      notifications.push(event);
      return { ok: true, notified: true };
    }
  });
  assert.equal(notifications.length, 0);
});
