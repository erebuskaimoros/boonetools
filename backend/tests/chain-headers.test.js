import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import test from 'node:test';

process.env.DATABASE_URL ||= 'postgres://test:test@127.0.0.1:5432/test';

const {
  listMissingHeaderRanges,
  loadBlockIntervalSeries,
  mergeRecentStreamingCompletions,
  normalizeChainHeader,
  notifyChainHead,
  parseChainHeaderFromNewBlock,
  parseCompletedStreamingSwapsFromNewBlock,
  repairChainHeaderGaps,
  serializeChainHead,
  upsertChainHeaders
} = await import('../src/shared/chain-headers.js');
const {
  MAX_PG_NOTIFY_BYTES,
  MODEL_REVISIONS_NOTIFY_CHANNEL,
  WORK_WAKE_NOTIFY_CHANNEL,
  notifyAppLayerPreview,
  notifyModelReady,
  notifyRapidSwapPreview,
  notifyWorkWake,
  parseLiveNotificationPayload,
  safePgNotify
} = await import('../src/shared/live-events.js');
const { createChainEventBroker, formatChainHeadSse } = await import('../src/lib/chain-event-broker.js');

function newBlockData(height, time, options = {}) {
  return {
    block_id: { hash: options.hash || `HASH${height}` },
    block: { header: { height: String(height), time } },
    result_finalize_block: {
      events: options.events || [],
      tx_results: options.txResults || []
    }
  };
}

test('chain header parser extracts the live timing and compact event hints', () => {
  const header = parseChainHeaderFromNewBlock(newBlockData(
    123,
    '2026-08-05T12:00:06.250Z',
    { events: [{ type: 'swap', attributes: [] }] }
  ));

  assert.deepEqual(header, {
    height: 123,
    blockHash: 'HASH123',
    blockTime: '2026-08-05T12:00:06.250Z',
    hasSwapEvents: true,
    source: 'liquify-ws'
  });
  assert.equal(normalizeChainHeader({ height: 0, blockTime: 'invalid' }), null);
  const serializedDefault = serializeChainHead({
    ...header,
    interval_ms: 6250,
    systemIncomePolPoolFees: [{ asset: 'BTC.BTC', feeE8: '3' }]
  });
  assert.deepEqual(serializedDefault, {
    height: 123,
    time: '2026-08-05T12:00:06.250Z',
    time_ms: Date.parse('2026-08-05T12:00:06.250Z'),
    interval_ms: 6250,
    block_hash: 'HASH123',
    has_swap_events: true,
    income_burn_e8: null,
    system_income_e8: null,
    pol_reserve_reward_e8: null,
    pol_reserve_deployments: [],
    source: 'liquify-ws'
  });
  assert.equal('pol_reserve_pool_fees' in serializedDefault, false);
  const serializedWithFees = serializeChainHead(
    { ...header, interval_ms: 6250, systemIncomePolPoolFees: [{ asset: 'BTC.BTC', feeE8: '3' }] },
    { includePolReservePoolFees: true }
  );
  assert.deepEqual(serializedWithFees.pol_reserve_pool_fees, [{ asset: 'BTC.BTC', fee_e8: '3' }]);
  assert.equal(serializeChainHead({ ...header, intervalMs: 6250 }).interval_ms, 6250);
});

test('a sparse polled head keeps its unknown interval through storage and SSE notification', async () => {
  const head = {
    height: 103,
    block_time: '2026-08-05T12:00:18Z',
    block_hash: 'C',
    interval_ms: null,
    source: 'rpc-status'
  };
  assert.equal(serializeChainHead(head).interval_ms, null);
  const notifications = [];
  const client = {
    async query(sql, params) {
      if (sql.includes('where height = any')) return { rows: [head] };
      if (sql.includes('pg_notify')) notifications.push(JSON.parse(params[1]));
      return { rows: [], rowCount: 0 };
    }
  };
  const [stored] = await upsertChainHeaders(client, [head]);
  assert.equal(stored.intervalMs, null);
  await notifyChainHead(client, stored);
  assert.equal(notifications[0].interval_ms, null);
  assert.match(formatChainHeadSse(notifications[0]), /"interval_ms":null/);
});

test('sparse RPC heads leave missing heights available to repair and absent from interval points', async () => {
  assert.deepEqual(listMissingHeaderRanges([100, 103], 100, 103), [{ minHeight: 101, maxHeight: 102 }]);
  const result = await loadBlockIntervalSeries({
    async query(sql) {
      // Sparse heads have interval_ms=NULL until their predecessor arrives;
      // the interval endpoint must exclude them instead of emitting zeroes.
      assert.match(sql, /interval_ms is not null/);
      return { rows: [{ height: 100, block_time: '2026-08-05T12:00:00Z', interval_ms: 6000 }] };
    }
  }, { nowMs: Date.parse('2026-08-05T12:01:00Z') });
  assert.equal(result.as_of_height, 100);
  assert.deepEqual(result.points, [[100, Date.parse('2026-08-05T12:00:00Z'), 6000, 0]]);
});

test('consolidated parser adapts NewBlock finalize results without another RPC request', async () => {
  const {
    normalizeNewBlockForRujiraBaseFees,
    parseConsolidatedChainBlock
  } = await import('../src/shared/chain-stream.js');
  const data = newBlockData(200, '2026-08-05T12:01:00Z', {
    events: [
      { type: 'swap', attributes: [] },
      { type: 'rewards', attributes: [{ key: 'income_burn', value: '123456789' }] }
    ],
    txResults: [{ events: [{ type: 'message', attributes: [] }] }]
  });
  const payload = normalizeNewBlockForRujiraBaseFees(data, 200);
  const parsed = parseConsolidatedChainBlock({ data });

  assert.equal(payload.result.height, '200');
  assert.equal(payload.result.txs_results.length, 1);
  assert.equal(payload.result.finalize_block_events.length, 2);
  assert.equal(parsed.header.height, 200);
  assert.equal(parsed.header.hasSwapEvents, true);
  assert.equal(parsed.incomeBurnE8, '123456789');
  assert.deepEqual(parsed.baseFeePayload, payload);
});

test('missing height detection produces provider-safe pages and skips known headers', () => {
  assert.deepEqual(listMissingHeaderRanges([10, 11, 15, 18], 10, 20, 3), [
    { minHeight: 12, maxHeight: 14 },
    { minHeight: 16, maxHeight: 17 },
    { minHeight: 19, maxHeight: 20 }
  ]);
});

test('consolidated stream captures finalized REVSHARE independently and isolates malformed payouts', async () => {
  const { parseConsolidatedChainBlock } = await import('../src/shared/chain-stream.js');
  const data = newBlockData(28204118, '2026-10-11T12:00:00Z', {
    events: [{ type: 'rev_share', attributes: [{ key: 'payout', value: '12345' }] }]
  });
  const parsed = parseConsolidatedChainBlock({ data });
  assert.equal(parsed.financialRewards.revshareE8, '12345');
  assert.equal(parsed.financialRewards.height, 28204118);
  assert.equal(parsed.financialRewardsError, '');
  data.result_finalize_block.events[0].attributes[0].value = '-1';
  const invalid = parseConsolidatedChainBlock({ data });
  assert.equal(invalid.header.height, 28204118);
  assert.equal(invalid.financialRewards, null);
  assert.match(invalid.financialRewardsError, /Invalid REVSHARE payout/);
});

test('header upsert recalculates intervals around inserted ranges', async () => {
  const queries = [];
  const client = {
    async query(sql, params = []) {
      queries.push({ sql, params });
      if (sql.includes('where height = any')) {
        return {
          rows: [
            {
              height: '100',
              block_hash: 'A',
              block_time: '2026-08-05T12:00:00Z',
              interval_ms: '6000',
              has_swap_events: false,
              source: 'liquify-rpc-repair'
            },
            {
              height: '101',
              block_hash: 'B',
              block_time: '2026-08-05T12:00:06Z',
              interval_ms: '6000',
              has_swap_events: true,
              source: 'liquify-ws'
            }
          ]
        };
      }
      return { rows: [], rowCount: 0 };
    }
  };

  const stored = await upsertChainHeaders(client, [
    {
      height: 101,
      blockHash: 'b',
      blockTime: '2026-08-05T12:00:06Z',
      hasSwapEvents: true,
      systemIncomePolObserved: true,
      systemIncomeTotalE8: '19',
      systemIncomePolRewardE8: '7',
      systemIncomePolDeployments: [{ asset: 'BTC.BTC', runeE8: '5', unitsE8: '2' }],
      systemIncomePolPoolFees: [{ asset: 'BTC.BTC', feeE8: '3' }]
    },
    { height: 100, blockHash: 'a', blockTime: '2026-08-05T12:00:00Z', source: 'liquify-rpc-repair' }
  ]);

  assert.equal(stored.length, 2);
  assert.equal(stored[1].intervalMs, 6000);
  assert.match(queries[0].sql, /on conflict \(height\) do update/i);
  assert.equal(queries[0].params[17], '19');
  assert.equal(typeof queries[0].params[20], 'string');
  assert.deepEqual(JSON.parse(queries[0].params[20]), [{
    asset: 'BTC.BTC', runeE8: '5', unitsE8: '2', runeAddress: ''
  }]);
  assert.deepEqual(JSON.parse(queries[0].params[21]), [{ asset: 'BTC.BTC', feeE8: '3' }]);
  assert.match(queries[1].sql, /previous\.height = current\.height - 1/i);
  assert.deepEqual(queries[1].params, [100, 102]);
});

test('per-block endpoint returns compact tuples with incremental cursors', async () => {
  const { handleBlockProduction } = await import('../src/handlers/block-production.js');
  const client = {
    async query(sql, params) {
      assert.match(sql, /height > \$2/);
      assert.equal(params[1], 100);
      return {
        rows: [
          {
            height: '101',
            block_hash: 'A',
            block_time: '2026-08-05T12:00:06Z',
            interval_ms: '6100',
            has_swap_events: false,
            source: 'liquify-ws'
          },
          {
            height: '103',
            block_hash: 'C',
            block_time: '2026-08-05T12:00:19Z',
            interval_ms: '6900',
            has_swap_events: true,
            source: 'liquify-ws'
          }
        ]
      };
    }
  };
  const payload = await loadBlockIntervalSeries(client, {
    afterHeight: 100,
    hours: 24,
    limit: 20_000,
    nowMs: Date.parse('2026-08-05T12:01:00Z')
  });

  assert.deepEqual(payload.columns, ['height', 'time_ms', 'interval_ms', 'has_swap_events']);
  assert.deepEqual(payload.points, [
    [101, Date.parse('2026-08-05T12:00:06Z'), 6100, 0],
    [103, Date.parse('2026-08-05T12:00:19Z'), 6900, 1]
  ]);
  assert.deepEqual(payload.gaps, [[102, 102]]);
  assert.equal(payload.as_of_height, 103);

  const response = await handleBlockProduction({}, new URL(
    'http://localhost/block-production?hours=12&after_height=100'
  ), {
    client,
    nowMs: Date.parse('2026-08-05T12:01:00Z')
  });
  assert.equal(response.status, 200);
  assert.equal(response.headers['Cache-Control'], 'no-store');
  assert.equal(response.body.window_hours, 12);
});

test('gap repair fetches only missing pages and persists a durable repair cursor', async () => {
  const queries = [];
  const client = {
    async query(sql, params = []) {
      queries.push({ sql, params });
      if (sql.includes('select min(height)')) return { rows: [{ min_height: '100' }] };
      if (sql.includes('select height') && sql.includes('between')) {
        return { rows: [{ height: '100' }] };
      }
      if (sql.includes('where height = any')) {
        return {
          rows: [{
            height: '99',
            block_hash: 'HASH99',
            block_time: '2026-08-05T11:59:54Z',
            interval_ms: '6000',
            has_swap_events: false,
            source: 'liquify-rpc-repair'
          }]
        };
      }
      return { rows: [], rowCount: sql.trim().startsWith('delete') ? 2 : 0 };
    }
  };
  const rpcCalls = [];
  const fetchRpc = async (path, params) => {
    rpcCalls.push({ path, params });
    assert.equal(path, '/blockchain');
    return {
      result: {
        block_metas: [{
          block_id: { hash: 'HASH99' },
          header: { height: '99', time: '2026-08-05T11:59:54Z' }
        }]
      }
    };
  };

  const result = await repairChainHeaderGaps(client, {
    head: { height: 100, blockTime: '2026-08-05T12:00:00Z' },
    bootstrapBlocks: 3,
    maxBlocks: 3,
    batchDelayMs: 0,
    fetchRpc
  });

  assert.deepEqual(rpcCalls, [{ path: '/blockchain', params: { minHeight: 98, maxHeight: 99 } }]);
  assert.equal(result.repairedHeaders, 1);
  assert.equal(result.requestedRanges, 1);
  assert.ok(queries.some(({ sql }) => sql.includes('insert into chain_stream_state')));
});

test('chain event broker replays the latest durable head and fans out notifications', async () => {
  class FakeClient extends EventEmitter {
    constructor() {
      super();
      this.queries = [];
      this.released = false;
    }

    async query(sql) {
      this.queries.push(sql);
      return { rows: [] };
    }

    release() {
      this.released = true;
    }
  }
  class FakeResponse extends EventEmitter {
    constructor() {
      super();
      this.frames = [];
      this.headers = null;
      this.destroyed = false;
      this.writableEnded = false;
    }

    writeHead(status, headers) {
      this.status = status;
      this.headers = headers;
    }

    write(frame) {
      assert.equal(Buffer.isBuffer(frame), true);
      this.frames.push(frame.toString('utf8'));
      return true;
    }

    end() {
      this.writableEnded = true;
      this.emit('close');
    }
  }

  const client = new FakeClient();
  const intervals = [];
  let durableHead = { height: 100, time: '2026-08-05T12:00:00Z', interval_ms: 6000 };
  const broker = createChainEventBroker({
    getClient: async () => client,
    loadLatest: async () => durableHead,
    setIntervalFn(callback, delay) {
      const timer = { callback, delay };
      intervals.push(timer);
      return timer;
    },
    clearIntervalFn() {}
  });
  await broker.start();

  const request = new EventEmitter();
  const response = new FakeResponse();
  let closed = 0;
  broker.subscribe(request, response, () => { closed += 1; });
  assert.equal(response.status, 200);
  assert.match(response.headers['Content-Type'], /text\/event-stream/);
  assert.match(response.frames.join(''), /id: 100/);

  client.emit('notification', {
    channel: 'boonetools_chain_head',
    payload: JSON.stringify({
      height: 101,
      time: '2026-08-05T12:00:06Z',
      interval_ms: 6000,
      has_swap_events: true
    })
  });
  assert.match(response.frames.at(-1), /event: head/);
  assert.match(response.frames.at(-1), /"has_swap_events":true/);

  durableHead = {
    height: 102,
    time: '2026-08-05T12:00:12Z',
    interval_ms: 6000,
    pol_reserve_deployments: [{ asset: 'TRON.USDT', rune_e8: '2500000' }]
  };
  await intervals[0].callback();
  assert.match(response.frames.at(-1), /id: 102/);
  assert.match(response.frames.at(-1), /"pol_reserve_deployments":\[\{"asset":"TRON.USDT","rune_e8":"2500000"\}\]/);
  const frameCount = response.frames.length;
  await intervals[0].callback();
  assert.equal(response.frames.length, frameCount + 1);
  assert.equal(response.frames.at(-1), ': keepalive\n\n');

  request.emit('close');
  assert.equal(closed, 1);
  assert.equal(broker.getClientCount(), 0);
  await broker.stop();
  assert.equal(client.released, true);
  assert.equal(formatChainHeadSse({ height: 0, time: 'bad' }), '');
});

test('notifyChainHead byte-guards oversized head notifications and never throws on DB failure', async () => {
  const notifications = [];
  const logs = [];
  const oversizedHead = {
    height: 28965500,
    block_time: '2026-12-05T16:20:03.000Z',
    block_hash: 'ABCDEF',
    interval_ms: 6000,
    source: 'liquify-ws',
    pol_reserve_deployments: Array.from({ length: 250 }, (_, index) => ({
      asset: `ETH.TOKEN-${index}-0x1234567890abcdef`,
      rune_e8: '1000000000',
      units_e8: '500000000',
      rune_address: `thor1${String(index).padStart(38, '0')}`
    }))
  };

  const okClient = {
    async query(sql, params) {
      assert.match(sql, /pg_notify/);
      assert.ok(Buffer.byteLength(params[1], 'utf8') <= MAX_PG_NOTIFY_BYTES);
      notifications.push({ channel: params[0], payload: JSON.parse(params[1]) });
      return { rows: [] };
    }
  };

  const sent = await notifyChainHead(okClient, oversizedHead, { log: (m) => logs.push(m) });
  assert.equal(notifications.length, 1);
  assert.equal(notifications[0].payload.height, 28965500);
  assert.equal(notifications[0].payload.truncated, true);
  assert.equal('pol_reserve_pool_fees' in notifications[0].payload, false);
  assert.equal(sent.height, 28965500);

  const failingClient = {
    async query() {
      throw new Error('notify queue full');
    }
  };
  const failed = await notifyChainHead(failingClient, oversizedHead, { log: (m) => logs.push(m) });
  assert.equal(failed, null);
  assert.ok(logs.some((message) => message.includes('notify queue full')));
});

test('live-events typed emitters, byte-guard fallbacks, and payload parser enforce the wire contract', async () => {
  const emitted = [];
  const logs = [];
  const dbClient = {
    async query(_sql, [channel, raw]) {
      assert.ok(Buffer.byteLength(raw, 'utf8') <= MAX_PG_NOTIFY_BYTES);
      emitted.push({ channel, raw, parsed: JSON.parse(raw) });
      return { rows: [] };
    }
  };

  await notifyModelReady(dbClient, {
    model: 'node-votes-summary:v1',
    revision: '2026-12-05T16:20:03.412Z#28965500',
    height: 28965500,
    committedAt: '2026-12-05T16:20:03.412Z',
    meta: {
      keys: Array.from({ length: 400 }, (_, index) => `MIMIR_KEY_${String(index).padStart(4, '0')}`),
      nodes: Array.from({ length: 400 }, (_, index) => `thor1${String(index).padStart(38, 'a')}`),
      versionChanged: true,
      churnChanged: false
    }
  }, { log: (m) => logs.push(m) });

  assert.equal(emitted.length, 1);
  assert.equal(emitted[0].channel, MODEL_REVISIONS_NOTIFY_CHANNEL);
  assert.equal(emitted[0].parsed.event, 'model_ready');
  assert.equal(emitted[0].parsed.meta.truncated, true);
  assert.equal(emitted[0].parsed.meta.versionChanged, true);
  assert.ok(emitted[0].parsed.meta.keys.length <= 20);
  const parsedModel = parseLiveNotificationPayload(emitted[0].raw);
  assert.equal(parsedModel.model, 'node-votes-summary:v1');
  assert.equal(parsedModel.revision, '2026-12-05T16:20:03.412Z#28965500');
  assert.equal(parsedModel.height, 28965500);
  assert.equal(parsedModel.meta.truncated, true);

  // Oversized compact fallback itself exceeds MAX_PG_NOTIFY_BYTES -> dropped safely, no pg_notify call.
  const countBeforeOversized = emitted.length;
  const dropped = await safePgNotify(dbClient, MODEL_REVISIONS_NOTIFY_CHANNEL, {
    event: 'model_ready',
    model: 'm',
    revision: 'r'.repeat(MAX_PG_NOTIFY_BYTES + 100),
    height: 1
  }, { log: (m) => logs.push(m) });
  assert.equal(dropped.ok, false);
  assert.equal(dropped.notified, false);
  assert.equal(dropped.reason, 'payload_exceeds_limit');
  assert.equal(emitted.length, countBeforeOversized);

  await notifyRapidSwapPreview(dbClient, {
    height: 28965501,
    swap: { tx_id: 'ABC123', from_asset: 'BTC.BTC', to_asset: 'ETH.ETH' }
  });
  assert.equal(emitted.at(-1).channel, MODEL_REVISIONS_NOTIFY_CHANNEL);
  assert.deepEqual(parseLiveNotificationPayload(emitted.at(-1).raw), {
    event: 'rapid_swap_preview',
    height: 28965501,
    swap: { tx_id: 'ABC123', from_asset: 'BTC.BTC', to_asset: 'ETH.ETH' }
  });

  await notifyAppLayerPreview(dbClient, {
    height: 28965502,
    kind: 'reserve_payment',
    blockTime: '2026-12-05T16:20:15Z',
    spotRunePriceUsd: 4.25,
    spotPriceAsOf: '2026-12-05T16:20:00Z',
    summary: { rune_e8: '500000000' }
  });
  assert.equal(emitted.at(-1).channel, MODEL_REVISIONS_NOTIFY_CHANNEL);
  assert.deepEqual(parseLiveNotificationPayload(emitted.at(-1).raw), {
    event: 'app_layer_preview',
    height: 28965502,
    kind: 'reserve_payment',
    block_time: '2026-12-05T16:20:15.000Z',
    spot_rune_price_usd: 4.25,
    spot_price_as_of: '2026-12-05T16:20:00.000Z',
    summary: { rune_e8: '500000000' }
  });

  // Compact fallback ref normalizes cleanly via parseLiveNotificationPayload.
  assert.deepEqual(
    parseLiveNotificationPayload(JSON.stringify({
      event: 'model_ready',
      model: 'status-live:v1',
      revision: 'rev-9',
      height: 28965503,
      truncated: true
    })),
    {
      event: 'model_ready',
      model: 'status-live:v1',
      revision: 'rev-9',
      height: 28965503,
      committed_at: null,
      meta: { truncated: true }
    }
  );

  await notifyWorkWake(dbClient, { height: 28965504, kinds: ['set_node_mimir'], keys: ['ADR030'] });
  assert.equal(emitted.at(-1).channel, WORK_WAKE_NOTIFY_CHANNEL);
  assert.equal(emitted.at(-1).parsed.height, 28965504);

  assert.equal(parseLiveNotificationPayload('not-json'), null);
  assert.equal(parseLiveNotificationPayload({ event: 'unknown' }), null);
  assert.equal(parseLiveNotificationPayload({ event: 'model_ready', model: 'x' }), null);
  assert.equal(parseLiveNotificationPayload({ event: 'rapid_swap_preview', height: 1 }), null);
  assert.equal(parseLiveNotificationPayload({ event: 'app_layer_preview', height: 1 }), null);
});

test('parseCompletedStreamingSwapsFromNewBlock extracts market completions, excludes limit closes, and prunes ring buffer', () => {
  const b64 = (text) => Buffer.from(text, 'utf8').toString('base64');
  const blockData = newBlockData(29_080_101, '2026-12-13T17:15:00Z', {
    events: [
      {
        type: 'streaming_swap',
        attributes: [
          { key: 'tx_id', value: 'tx_market_done' },
          { key: 'interval', value: '0' },
          { key: 'quantity', value: '3' },
          { key: 'count', value: '3' },
          { key: 'last_height', value: '29080101' },
          { key: 'deposit', value: '978000 BTC~BTC' },
          { key: 'in', value: '978000 BTC~BTC' },
          { key: 'out', value: '802530000 SOL~SOL' },
          { key: 'failed_swaps', value: '2' },
          { key: 'failed_swap_reasons', value: 'emit asset less than price limit' }
        ]
      },
      // Limit swap closed in finalize_block must be excluded.
      {
        type: 'streaming_swap',
        attributes: [
          { key: 'tx_id', value: 'TX_LIMIT_CLOSED' },
          { key: 'interval', value: '0' },
          { key: 'quantity', value: '10' },
          { key: 'count', value: '4' },
          { key: 'deposit', value: '50000000 ETH.USDT' },
          { key: 'in', value: '20000000 ETH.USDT' },
          { key: 'out', value: '20000000 ETH.USDC' }
        ]
      },
      {
        type: 'limit_swap_close',
        attributes: [
          { key: 'txid', value: 'TX_LIMIT_CLOSED' },
          { key: 'reason', value: 'completed' },
          { key: 'block_height', value: '29080101' }
        ]
      },
      // Single-shot swap (quantity=1) must be excluded.
      {
        type: 'streaming_swap',
        attributes: [
          { key: 'tx_id', value: 'TX_SINGLE_SHOT' },
          { key: 'interval', value: '0' },
          { key: 'quantity', value: '1' },
          { key: 'count', value: '1' },
          { key: 'deposit', value: '100000 BTC.BTC' },
          { key: 'in', value: '100000 BTC.BTC' },
          { key: 'out', value: '500000 ETH.ETH' }
        ]
      },
      // Nested scheduled event must be ignored.
      { type: 'schedule_start', attributes: [] },
      {
        type: 'streaming_swap',
        attributes: [
          { key: 'tx_id', value: 'TX_NESTED_IGNORED' },
          { key: 'quantity', value: '3' },
          { key: 'count', value: '3' },
          { key: 'deposit', value: '100 BTC.BTC' },
          { key: 'out', value: '100 ETH.ETH' }
        ]
      },
      { type: 'schedule_end', attributes: [] },
      // Legacy base64 encoded streaming_swap event still decodes cleanly.
      {
        type: 'streaming_swap',
        attributes: [
          { key: b64('tx_id'), value: b64('TX_B64_DONE') },
          { key: b64('interval'), value: b64('1') },
          { key: b64('quantity'), value: b64('4') },
          { key: b64('count'), value: b64('4') },
          { key: b64('last_height'), value: b64('29080101') },
          { key: b64('deposit'), value: b64('1000000 LTC~LTC') },
          { key: b64('in'), value: b64('1000000 LTC~LTC') },
          { key: b64('out'), value: b64('500000 ZEC~ZEC') }
        ]
      }
    ],
    txResults: [
      {
        code: 0,
        events: [
          {
            type: 'limit_swap_close',
            attributes: [{ key: 'txid', value: 'TX_LIMIT_CANCELLED' }]
          }
        ]
      }
    ]
  });

  const parsed = parseCompletedStreamingSwapsFromNewBlock(blockData);
  assert.equal(parsed.length, 2);
  assert.deepEqual(parsed[0], {
    tx_id: 'TX_MARKET_DONE',
    interval: 0,
    quantity: 3,
    count: 3,
    last_height: 29_080_101,
    source_asset: 'BTC~BTC',
    target_asset: 'SOL~SOL',
    deposit: '978000',
    in: '978000',
    out: '802530000',
    failed_swaps: [2],
    failed_swap_reasons: ['emit asset less than price limit'],
    completed_height: 29_080_101,
    multi_block: true
  });
  assert.equal(parsed[1].tx_id, 'TX_B64_DONE');
  assert.equal(parsed[1].quantity, 4);
  assert.equal(parsed[1].source_asset, 'LTC~LTC');
  assert.equal(parsed[1].target_asset, 'ZEC~ZEC');
  assert.equal(parsed[1].multi_block, true);

  const retainedAtNextBlock = mergeRecentStreamingCompletions(parsed, [], 29_080_102);
  assert.equal(retainedAtNextBlock.length, 2);
  const prunedAfterTwoBlocks = mergeRecentStreamingCompletions(retainedAtNextBlock, [], 29_080_103);
  assert.equal(prunedAfterTwoBlocks.length, 0);
});

test('parseCompletedStreamingSwapsFromNewBlock excludes same-block MsgDeposit rapid swaps and tags L1 single-block vs multi-block rapid swaps', async () => {
  const { createHash } = await import('node:crypto');
  const nativeTxBytes = Buffer.from('same-block-rapid-deposit-tx', 'utf8');
  const nativeTxId = createHash('sha256').update(nativeTxBytes).digest('hex').toUpperCase();

  const blockData = newBlockData(29_143_500, '2026-12-17T22:00:00Z', {
    events: [
      // Native MsgDeposit rapid swap that entered and finished 3/3 in this single block -> excluded.
      {
        type: 'swap',
        attributes: [
          { key: 'id', value: nativeTxId },
          { key: 'streaming_swap_count', value: '1' }
        ]
      },
      {
        type: 'streaming_swap',
        attributes: [
          { key: 'tx_id', value: nativeTxId },
          { key: 'interval', value: '0' },
          { key: 'quantity', value: '3' },
          { key: 'count', value: '3' },
          { key: 'last_height', value: '29143500' },
          { key: 'deposit', value: '1000000 BTC~BTC' },
          { key: 'in', value: '1000000 BTC~BTC' },
          { key: 'out', value: '20000000 ETH~ETH' }
        ]
      },
      // L1 rapid swap executing sub-swaps 1, 2, 3 in this single block -> tagged started_in_block.
      {
        type: 'swap',
        attributes: [
          { key: 'id', value: 'L1_SINGLE_BLOCK_RAPID' },
          { key: 'streaming_swap_count', value: '1' }
        ]
      },
      {
        type: 'swap',
        attributes: [
          { key: 'id', value: 'L1_SINGLE_BLOCK_RAPID' },
          { key: 'streaming_swap_count', value: '2' }
        ]
      },
      {
        type: 'swap',
        attributes: [
          { key: 'id', value: 'L1_SINGLE_BLOCK_RAPID' },
          { key: 'streaming_swap_count', value: '3' }
        ]
      },
      {
        type: 'streaming_swap',
        attributes: [
          { key: 'tx_id', value: 'L1_SINGLE_BLOCK_RAPID' },
          { key: 'interval', value: '0' },
          { key: 'quantity', value: '3' },
          { key: 'count', value: '3' },
          { key: 'last_height', value: '29143500' },
          { key: 'deposit', value: '1000000 BTC.BTC' },
          { key: 'in', value: '1000000 BTC.BTC' },
          { key: 'out', value: '20000000 ETH.ETH' }
        ]
      },
      // Multi-block rapid swap that ran sub-swap 1 earlier and finishes 2 & 3 here -> tagged multi_block.
      {
        type: 'swap',
        attributes: [
          { key: 'id', value: 'MULTI_BLOCK_RAPID' },
          { key: 'streaming_swap_count', value: '2' }
        ]
      },
      {
        type: 'swap',
        attributes: [
          { key: 'id', value: 'MULTI_BLOCK_RAPID' },
          { key: 'streaming_swap_count', value: '3' }
        ]
      },
      {
        type: 'streaming_swap',
        attributes: [
          { key: 'tx_id', value: 'MULTI_BLOCK_RAPID' },
          { key: 'interval', value: '0' },
          { key: 'quantity', value: '3' },
          { key: 'count', value: '3' },
          { key: 'last_height', value: '29143500' },
          { key: 'deposit', value: '5000000 SOL.SOL' },
          { key: 'in', value: '5000000 SOL.SOL' },
          { key: 'out', value: '100000 BTC.BTC' }
        ]
      }
    ],
    txResults: [{ code: 0, events: [] }]
  });
  blockData.block.data = { txs: [nativeTxBytes.toString('base64')] };

  const parsed = parseCompletedStreamingSwapsFromNewBlock(blockData);
  assert.deepEqual(parsed.map((item) => item.tx_id), ['L1_SINGLE_BLOCK_RAPID', 'MULTI_BLOCK_RAPID']);
  assert.equal(parsed[0].started_in_block, true);
  assert.equal(parsed[0].multi_block, undefined);
  assert.equal(parsed[1].started_in_block, undefined);
  assert.equal(parsed[1].multi_block, true);
});
