import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import test from 'node:test';

process.env.DATABASE_URL ||= 'postgres://test:test@127.0.0.1:5432/test';

const { config } = await import('../src/lib/config.js');
const { createDedicatedPgClient, pool } = await import('../src/db/pool.js');
const { CORS_HEADERS } = await import('../src/lib/http.js');
const { createChainEventBroker } = await import('../src/lib/chain-event-broker.js');
const {
  clearReadModelRequestCache,
  getReadModel,
  invalidateReadModelRequestCache
} = await import('../src/shared/read-models.js');
const {
  CHAIN_HEAD_NOTIFY_CHANNEL
} = await import('../src/shared/chain-headers.js');
const {
  MODEL_REVISIONS_NOTIFY_CHANNEL
} = await import('../src/shared/live-events.js');
const {
  SHUTDOWN_DEADLINE_MS,
  createShutdownController,
  getServerRoutes
} = await import('../src/server.js');

class FakeDedicatedPgClient extends EventEmitter {
  constructor(options = {}) {
    super();
    this.queries = [];
    this.connected = false;
    this.ended = false;
    this.streamDestroyed = false;
    this.queryHandler = options.queryHandler || null;
    this.connection = {
      stream: {
        destroy: () => {
          this.streamDestroyed = true;
        }
      }
    };
  }

  async connect() {
    this.connected = true;
  }

  async query(sql, params = []) {
    this.queries.push({ sql, params });
    if (this.queryHandler) {
      return this.queryHandler(sql, params, this);
    }
    return { rows: [] };
  }

  async end() {
    this.ended = true;
  }
}

class FakeSseResponse extends EventEmitter {
  constructor(options = {}) {
    super();
    this.chunks = [];
    this.frames = [];
    this.headers = null;
    this.status = null;
    this.destroyed = false;
    this.writableEnded = false;
    this.writableLength = 0;
    this.writeBehavior = options.writeBehavior || null;
  }

  writeHead(status, headers) {
    this.status = status;
    this.headers = headers;
  }

  write(chunk) {
    this.chunks.push(chunk);
    const text = Buffer.isBuffer(chunk) ? chunk.toString('utf8') : String(chunk);
    this.frames.push(text);
    if (this.writeBehavior) {
      return this.writeBehavior(chunk, text, this);
    }
    return true;
  }

  end(payload) {
    if (payload !== undefined) {
      this.frames.push(Buffer.isBuffer(payload) ? payload.toString('utf8') : String(payload));
    }
    this.writableEnded = true;
    this.emit('close');
  }

  destroy() {
    this.destroyed = true;
    this.writableEnded = true;
    this.emit('close');
  }
}

function makeRequest(url = '/functions/v1/chain-events') {
  const req = new EventEmitter();
  req.url = url;
  return req;
}

function parseSseFrames(frameStrings) {
  const parsed = [];
  for (const raw of frameStrings) {
    const blocks = raw.split('\n\n').filter(Boolean);
    for (const block of blocks) {
      const entry = { raw: block };
      for (const line of block.split('\n')) {
        if (line.startsWith('event: ')) entry.event = line.slice(7);
        else if (line.startsWith('id: ')) entry.id = line.slice(4);
        else if (line.startsWith('retry: ')) entry.retry = Number(line.slice(7));
        else if (line.startsWith('data: ')) entry.data = JSON.parse(line.slice(6));
      }
      parsed.push(entry);
    }
  }
  return parsed;
}

function createFakeClock(startMs = Date.parse('2026-12-05T16:00:00.000Z')) {
  let currentMs = startMs;
  const timeouts = [];
  const intervals = [];
  return {
    now: () => currentMs,
    advance(ms) {
      currentMs += ms;
    },
    timeouts,
    intervals,
    setTimeoutFn(callback, delay) {
      const handle = { callback, delay, cleared: false, unref() {} };
      timeouts.push(handle);
      return handle;
    },
    clearTimeoutFn(handle) {
      if (handle) handle.cleared = true;
    },
    setIntervalFn(callback, delay) {
      const handle = { callback, delay, cleared: false };
      intervals.push(handle);
      return handle;
    },
    clearIntervalFn(handle) {
      if (handle) handle.cleared = true;
    }
  };
}

test('Phase 0 config, dedicated PG client, CORS headers, and route limits match defaults', () => {
  assert.equal(config.liveModelHintsEnabled, true);
  assert.equal(config.sseMaxClients, 100);
  assert.equal(config.pgPoolMax, 10);
  assert.equal(config.thornodeCoreProviderMode, 'fallback');
  assert.equal(config.voteLiveWakeEnabled, true);
  assert.equal(config.nodeVotesLiveMaxFlushesPerHour, 120);
  assert.equal(config.rapidSwapsLivePreviewEnabled, true);
  assert.equal(config.appLayerLiveWakeEnabled, true);
  assert.equal(config.poolDislocationLiveSpotEnabled, true);
  assert.equal(pool.options.max, config.pgPoolMax);

  const dedicated = createDedicatedPgClient({ applicationName: 'boonetools-api-sse' });
  assert.equal(dedicated.connectionParameters.application_name, 'boonetools-api-sse');
  assert.equal(dedicated.connection._keepAlive, true);
  assert.equal(dedicated.connection._keepAliveInitialDelayMillis, 10_000);

  assert.match(CORS_HEADERS['Access-Control-Allow-Headers'], /\blast-event-id\b/);
  assert.equal(getServerRoutes().get('/chain-events').maxConcurrent, config.sseMaxClients);
});

test('broker separates ?v=2 and legacy subscribers, pre-serializes Buffers, and respects liveHintsEnabled', async () => {
  const clock = createFakeClock();
  const pgClient = new FakeDedicatedPgClient();
  const durableHead = { height: 500, time: '2026-12-05T16:00:00.000Z', interval_ms: 6000 };

  const broker = createChainEventBroker({
    createClient: () => pgClient,
    query: async () => ({ rows: [] }),
    loadLatest: async () => durableHead,
    invalidateCache: () => [],
    clearCache: () => {},
    now: clock.now,
    random: () => 0.5,
    generateId: () => 'gen-initial-01',
    setTimeoutFn: clock.setTimeoutFn,
    clearTimeoutFn: clock.clearTimeoutFn,
    setIntervalFn: clock.setIntervalFn,
    clearIntervalFn: clock.clearIntervalFn
  });
  await broker.start();

  assert.equal(pgClient.connected, true);
  assert.deepEqual(
    pgClient.queries.map((q) => q.sql),
    ['listen boonetools_chain_head', 'listen boonetools_model_revisions']
  );

  const legacyRes = new FakeSseResponse();
  const v2Res = new FakeSseResponse();
  broker.subscribe(makeRequest('/functions/v1/chain-events'), legacyRes);
  broker.subscribe(makeRequest('/functions/v1/chain-events?v=2'), v2Res);

  const v2Initial = parseSseFrames(v2Res.frames);
  assert.ok(v2Initial[0].retry >= 2000 && v2Initial[0].retry <= 7000);
  assert.equal(v2Initial[1].event, 'stream_hello');
  assert.deepEqual(v2Initial[1].data, {
    generation_id: 'gen-initial-01',
    head_height: 500,
    live_hints_enabled: true,
    enabled_models: [
      'node-votes-summary:v1',
      'thornode-core:v1',
      'status-live:v1',
      'rapid-swaps-summary:v1',
      'app-layer-live-state:v3',
      'app-layer-base-layer-earnings:v1',
      'status-churn:v1',
      'status-in-flight:v1',
      'financials:all:v1',
      'pool-analysis:v2',
      'pool-dislocation-summary:v1',
      'affiliates:v1',
      'rune-supply:v2'
    ],
    server_time: '2026-12-05T16:00:00.000Z'
  });
  assert.equal(v2Initial[2].event, 'head');
  assert.equal(v2Initial[2].data.height, 500);

  // Shared pre-serialized Buffer on head fan-out.
  pgClient.emit('notification', {
    channel: 'boonetools_chain_head',
    payload: JSON.stringify({ height: 501, time: '2026-12-05T16:00:06.000Z', interval_ms: 6000 })
  });
  assert.equal(Buffer.isBuffer(legacyRes.chunks.at(-1)), true);
  assert.strictEqual(legacyRes.chunks.at(-1), v2Res.chunks.at(-1));

  // model_ready, rapid_swap_preview, app_layer_preview only reach ?v=2 clients.
  const legacyCountBeforeHints = legacyRes.frames.length;
  pgClient.emit('notification', {
    channel: MODEL_REVISIONS_NOTIFY_CHANNEL,
    payload: JSON.stringify({
      event: 'model_ready',
      model: 'node-votes-summary:v1',
      revision: 'rev-1',
      height: 501,
      committed_at: '2026-12-05T16:00:07.000Z',
      meta: { keys: ['ADR030'] }
    })
  });
  pgClient.emit('notification', {
    channel: MODEL_REVISIONS_NOTIFY_CHANNEL,
    payload: JSON.stringify({
      event: 'rapid_swap_preview',
      height: 501,
      swap: { tx_id: 'TX1' }
    })
  });
  pgClient.emit('notification', {
    channel: MODEL_REVISIONS_NOTIFY_CHANNEL,
    payload: JSON.stringify({
      event: 'app_layer_preview',
      height: 501,
      kind: 'base_fee',
      block_time: '2026-12-05T16:00:06.000Z',
      spot_rune_price_usd: 3.5,
      spot_price_as_of: '2026-12-05T16:00:00.000Z',
      summary: { count: 1 }
    })
  });

  assert.equal(legacyRes.frames.length, legacyCountBeforeHints);
  const v2HintEvents = parseSseFrames(v2Res.frames.slice(-3));
  assert.deepEqual(v2HintEvents.map((e) => e.event), [
    'model_ready',
    'rapid_swap_preview',
    'app_layer_preview'
  ]);
  assert.equal(v2HintEvents[0].data.generation_id, 'gen-initial-01');
  assert.equal(v2HintEvents[1].data.generation_id, 'gen-initial-01');
  assert.equal(v2HintEvents[2].data.generation_id, 'gen-initial-01');

  await broker.stop();

  // Disabled live hints still invalidate cache, advertise live_hints_enabled: false, and suppress frames.
  const disabledInvalidations = [];
  const disabledPg = new FakeDedicatedPgClient();
  const disabledBroker = createChainEventBroker({
    createClient: () => disabledPg,
    query: async () => ({ rows: [] }),
    loadLatest: async () => null,
    liveHintsEnabled: false,
    invalidateCache: (keys) => disabledInvalidations.push(keys),
    clearCache: () => {},
    now: clock.now,
    generateId: () => 'gen-disabled',
    setTimeoutFn: clock.setTimeoutFn,
    clearTimeoutFn: clock.clearTimeoutFn,
    setIntervalFn: clock.setIntervalFn,
    clearIntervalFn: clock.clearIntervalFn
  });
  await disabledBroker.start();
  const disabledV2 = new FakeSseResponse();
  disabledBroker.subscribe(makeRequest('/functions/v1/chain-events?v=2'), disabledV2);
  const hello = parseSseFrames(disabledV2.frames).find((f) => f.event === 'stream_hello');
  assert.equal(hello.data.live_hints_enabled, false);
  assert.deepEqual(hello.data.enabled_models, []);
  const frameCountBefore = disabledV2.frames.length;
  disabledPg.emit('notification', {
    channel: MODEL_REVISIONS_NOTIFY_CHANNEL,
    payload: JSON.stringify({
      event: 'model_ready',
      model: 'app-layer-live-state:v3',
      revision: 'rev-app-1',
      height: 502
    })
  });
  assert.equal(disabledV2.frames.length, frameCountBefore);
  assert.deepEqual(disabledInvalidations, [['app-layer-live-state:v3']]);
  await disabledBroker.stop();
});

test('broker evicts read-model request cache strictly BEFORE broadcasting model_ready (H3)', async () => {
  const clock = createFakeClock();
  const pgClient = new FakeDedicatedPgClient();
  const order = [];

  const broker = createChainEventBroker({
    createClient: () => pgClient,
    query: async () => ({ rows: [] }),
    loadLatest: async () => null,
    invalidateCache: (keys) => {
      order.push({ step: 'invalidate', keys });
      return keys;
    },
    clearCache: () => {},
    now: clock.now,
    generateId: () => 'gen-cache',
    setTimeoutFn: clock.setTimeoutFn,
    clearTimeoutFn: clock.clearTimeoutFn,
    setIntervalFn: clock.setIntervalFn,
    clearIntervalFn: clock.clearIntervalFn
  });
  await broker.start();

  const res = new FakeSseResponse({
    writeBehavior: (_chunk, text) => {
      if (text.includes('event: model_ready')) order.push({ step: 'broadcast' });
      return true;
    }
  });
  broker.subscribe(makeRequest('/functions/v1/chain-events?v=2'), res);

  pgClient.emit('notification', {
    channel: MODEL_REVISIONS_NOTIFY_CHANNEL,
    payload: JSON.stringify({
      event: 'model_ready',
      model: 'node-votes-summary:v1',
      revision: 'rev-vote-2',
      height: 700,
      meta: { versionChanged: true, churnChanged: false }
    })
  });

  assert.deepEqual(order, [
    {
      step: 'invalidate',
      keys: ['node-votes-summary:v1', 'node-votes-chain-state:v1', 'thornode-core:v1']
    },
    { step: 'broadcast' }
  ]);
  await broker.stop();
});

test('invalidateReadModelRequestCache evicts keys and blocks stale in-flight repopulation (H3)', async () => {
  clearReadModelRequestCache();
  let reads = 0;
  let resolveStaleLoad;
  const makeRow = (modelKey, version) => ({
    model_key: modelKey,
    schema_version: 1,
    payload_json: { version },
    etag: `"v${version}"`,
    generated_at: '2026-12-05T16:00:00.000Z',
    source_updated_at: '2026-12-05T16:00:00.000Z',
    fresh_until: '2026-12-05T16:05:00.000Z',
    published_at: '2026-12-05T16:00:00.000Z',
    run_id: version,
    metadata_json: {}
  });

  // Populate an unrelated key that must stay cached when another key is invalidated.
  await getReadModel('untouched:v1', {
    query: async () => {
      reads += 1;
      return { rows: [makeRow('untouched:v1', 1)] };
    }
  });
  assert.equal(reads, 1);

  // Start a slow stale load for node-votes-summary:v1.
  const stalePromise = getReadModel('node-votes-summary:v1', {
    query: async () => {
      reads += 1;
      return new Promise((resolve) => {
        resolveStaleLoad = () => resolve({ rows: [makeRow('node-votes-summary:v1', 1)] });
      });
    }
  });
  await Promise.resolve();
  assert.equal(reads, 2);

  // Invalidate while the stale load is still in flight.
  assert.deepEqual(
    invalidateReadModelRequestCache(['node-votes-summary:v1', '  ', 'node-votes-summary:v1']),
    ['node-votes-summary:v1']
  );

  // A new request after invalidation must NOT coalesce onto the stale load.
  const freshModel = await getReadModel('node-votes-summary:v1', {
    query: async () => {
      reads += 1;
      return { rows: [makeRow('node-votes-summary:v1', 2)] };
    }
  });
  assert.equal(freshModel.payload.version, 2);
  assert.equal(reads, 3);

  // Now let the old stale load finish — it MUST NOT overwrite the fresh cached row.
  const staleResult = await Promise.all([
    stalePromise,
    Promise.resolve().then(() => resolveStaleLoad())
  ]);
  assert.equal(staleResult[0].payload.version, 1);

  const cachedAfterStale = await getReadModel('node-votes-summary:v1', {
    query: async () => {
      reads += 1;
      return { rows: [makeRow('node-votes-summary:v1', 999)] };
    }
  });
  assert.equal(cachedAfterStale.payload.version, 2);
  assert.equal(reads, 3);

  // Unrelated key remained cached throughout.
  const untouched = await getReadModel('untouched:v1', {
    query: async () => {
      reads += 1;
      return { rows: [makeRow('untouched:v1', 999)] };
    }
  });
  assert.equal(untouched.payload.version, 1);
  assert.equal(reads, 3);

  // String form also works.
  assert.deepEqual(invalidateReadModelRequestCache('untouched:v1'), ['untouched:v1']);
  const reloaded = await getReadModel('untouched:v1', {
    query: async () => {
      reads += 1;
      return { rows: [makeRow('untouched:v1', 2)] };
    }
  });
  assert.equal(reloaded.payload.version, 2);
  assert.equal(reads, 4);
  clearReadModelRequestCache();
});

test('PG disconnect/probe timeout mints new generation_id, ignores stale client events, and emits stream_reset (B2)', async () => {
  const clock = createFakeClock();
  const createdClients = [];
  let genCount = 0;
  let durableHeight = 800;
  let poolReads = 0;
  let cacheClears = 0;

  const broker = createChainEventBroker({
    createClient: () => {
      const idx = createdClients.length;
      const client = new FakeDedicatedPgClient({
        queryHandler: async (sql) => {
          // Client #1 (second client) hangs on SELECT 1 probe to verify bounded probe timeout.
          if (idx === 1 && sql === 'select 1') {
            return new Promise(() => {});
          }
          return { rows: [] };
        }
      });
      createdClients.push(client);
      return client;
    },
    query: async () => {
      poolReads += 1;
      return { rows: [] };
    },
    loadLatest: async (reader) => {
      await reader.query('select latest');
      return { height: durableHeight, time: '2026-12-05T16:00:00.000Z', interval_ms: 6000 };
    },
    clearCache: () => { cacheClears += 1; },
    invalidateCache: () => [],
    now: clock.now,
    generateId: () => `gen-${++genCount}`,
    setTimeoutFn: clock.setTimeoutFn,
    clearTimeoutFn: clock.clearTimeoutFn,
    setIntervalFn: clock.setIntervalFn,
    clearIntervalFn: clock.clearIntervalFn
  });

  await broker.start();
  assert.equal(broker.getGenerationId(), 'gen-1');
  assert.equal(poolReads, 1);

  const v2Res = new FakeSseResponse();
  broker.subscribe(makeRequest('/functions/v1/chain-events?v=2'), v2Res);

  // Drop client #0 via error; subsequent end + notification on old client #0 must be ignored.
  const client0 = createdClients[0];
  durableHeight = 805;
  client0.emit('error', new Error('connection terminated unexpectedly'));
  client0.emit('end');
  assert.equal(client0.ended, true);

  // Run scheduled reconnect timer.
  const reconnectTimer = clock.timeouts.find((t) => !t.cleared && t.delay === 3_000);
  assert.ok(reconnectTimer);
  await reconnectTimer.callback();
  // Wait for connect() promise microtasks.
  await new Promise((resolve) => setTimeout(resolve, 0));

  assert.equal(createdClients.length, 2);
  assert.equal(broker.getGenerationId(), 'gen-2');
  assert.equal(cacheClears, 1);
  assert.equal(poolReads, 2);

  // Old client #0 emitting a late notification must NOT affect broker or clients.
  const countBeforeStale = v2Res.frames.length;
  client0.emit('notification', {
    channel: 'boonetools_chain_head',
    payload: JSON.stringify({ height: 9999, time: '2026-12-05T16:10:00.000Z', interval_ms: 6000 })
  });
  assert.equal(v2Res.frames.length, countBeforeStale);

  const resetEvent = parseSseFrames(v2Res.frames).find((f) => f.event === 'stream_reset');
  assert.ok(resetEvent);
  assert.equal(resetEvent.data.generation_id, 'gen-2');
  assert.equal(resetEvent.data.reason, 'pg_reconnect');
  assert.equal(resetEvent.data.head_height, 805);
  assert.ok(resetEvent.data.resync_jitter_ms >= 3_500);

  // Now trigger SELECT 1 probe on client #1 (which hangs) -> timeout tears down & destroys socket!
  const client1 = createdClients[1];
  const probePromise = broker.probeListenerSession();
  await Promise.resolve();
  assert.ok(client1.queries.some((q) => q.sql === 'select 1'));
  const probeTimeout = clock.timeouts.find((t) => !t.cleared && t.delay === 5_000);
  assert.ok(probeTimeout);
  probeTimeout.callback();
  const probeOk = await probePromise;
  assert.equal(probeOk, false);
  assert.equal(client1.streamDestroyed, true);
  assert.equal(client1.ended, true);

  // Reconnect after probe timeout -> client #2, gen-3, second stream_reset.
  durableHeight = 806;
  const secondReconnect = clock.timeouts.filter((t) => !t.cleared && t.delay === 3_000).at(-1);
  assert.ok(secondReconnect);
  await secondReconnect.callback();
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(broker.getGenerationId(), 'gen-3');
  const resets = parseSseFrames(v2Res.frames).filter((f) => f.event === 'stream_reset');
  assert.equal(resets.length, 2);
  assert.equal(resets[1].data.generation_id, 'gen-3');
  assert.equal(resets[1].data.head_height, 806);

  await broker.stop();
});

test('per-subscriber heartbeat tracks each subscriber independently of global traffic (M1)', async () => {
  const clock = createFakeClock();
  const pgClient = new FakeDedicatedPgClient();

  const broker = createChainEventBroker({
    createClient: () => pgClient,
    query: async () => ({ rows: [] }),
    loadLatest: async () => null,
    invalidateCache: () => [],
    clearCache: () => {},
    now: clock.now,
    generateId: () => 'gen-hb',
    setTimeoutFn: clock.setTimeoutFn,
    clearTimeoutFn: clock.clearTimeoutFn,
    setIntervalFn: clock.setIntervalFn,
    clearIntervalFn: clock.clearIntervalFn
  });
  await broker.start();

  const v2Res = new FakeSseResponse();
  const legacyRes = new FakeSseResponse();
  broker.subscribe(makeRequest('/functions/v1/chain-events?v=2'), v2Res);
  broker.subscribe(makeRequest('/functions/v1/chain-events'), legacyRes);

  // At t=+15s, keepalive comment fires — must NOT count as a named event.
  clock.advance(15_000);
  await clock.intervals[0].callback();

  // At t=+20s, model_ready fires — only v2Res receives it (resets v2Res.lastNamedEventAt).
  clock.advance(5_000);
  pgClient.emit('notification', {
    channel: MODEL_REVISIONS_NOTIFY_CHANNEL,
    payload: JSON.stringify({
      event: 'model_ready',
      model: 'node-votes-summary:v1',
      revision: 'rev-hb',
      height: 100
    })
  });

  // At t=+26s, legacyRes has had no named event for 26s, while v2Res had one 6s ago.
  clock.advance(6_000);
  broker.runSubscriberHeartbeatCheck();

  const legacyHeartbeats = parseSseFrames(legacyRes.frames).filter((f) => f.event === 'heartbeat');
  const v2Heartbeats = parseSseFrames(v2Res.frames).filter((f) => f.event === 'heartbeat');
  assert.equal(legacyHeartbeats.length, 1);
  assert.equal(legacyHeartbeats[0].data.generation_id, 'gen-hb');
  assert.equal(v2Heartbeats.length, 0);

  await broker.stop();
});

test('slow-consumer backpressure pauses on write()===false, resets on drain, and evicts over limits (H4)', async () => {
  const clock = createFakeClock();
  const pgClient = new FakeDedicatedPgClient();

  const broker = createChainEventBroker({
    createClient: () => pgClient,
    query: async () => ({ rows: [] }),
    loadLatest: async () => null,
    invalidateCache: () => [],
    clearCache: () => {},
    now: clock.now,
    generateId: () => 'gen-bp',
    setTimeoutFn: clock.setTimeoutFn,
    clearTimeoutFn: clock.clearTimeoutFn,
    setIntervalFn: clock.setIntervalFn,
    clearIntervalFn: clock.clearIntervalFn
  });
  await broker.start();

  // 1. Client pauses on write() === false, skips missed frames, then receives stream_reset on drain.
  let stallNextHead = false;
  const drainRes = new FakeSseResponse({
    writeBehavior: (_chunk, text) => {
      if (stallNextHead && text.includes('event: head')) {
        stallNextHead = false;
        return false;
      }
      return true;
    }
  });
  let drainCloses = 0;
  broker.subscribe(makeRequest('/functions/v1/chain-events?v=2'), drainRes, () => { drainCloses += 1; });

  stallNextHead = true;
  broker.publish({ height: 1000, time: '2026-12-05T16:00:06.000Z', interval_ms: 6000 });
  const framesWhilePaused = drainRes.frames.length;

  // Next head must NOT be written while paused.
  broker.publish({ height: 1001, time: '2026-12-05T16:00:12.000Z', interval_ms: 6000 });
  assert.equal(drainRes.frames.length, framesWhilePaused);

  // Drain resumes and emits stream_reset with reason: 'backpressure'.
  drainRes.emit('drain');
  const resetAfterDrain = parseSseFrames(drainRes.frames.slice(-1))[0];
  assert.equal(resetAfterDrain.event, 'stream_reset');
  assert.equal(resetAfterDrain.data.reason, 'backpressure');
  assert.equal(resetAfterDrain.data.head_height, 1001);
  assert.equal(drainCloses, 0);

  // 2. Client staying paused > 15s is evicted cleanly and releases slot once.
  let pauseForever = false;
  const timeoutRes = new FakeSseResponse({
    writeBehavior: (_chunk, text) => (pauseForever && text.includes('event: head') ? false : true)
  });
  let timeoutCloses = 0;
  broker.subscribe(makeRequest('/functions/v1/chain-events?v=2'), timeoutRes, () => { timeoutCloses += 1; });
  pauseForever = true;
  broker.publish({ height: 1002, time: '2026-12-05T16:00:18.000Z', interval_ms: 6000 });
  const pauseTimer = clock.timeouts.filter((t) => !t.cleared && t.delay === 15_000).at(-1);
  assert.ok(pauseTimer);
  clock.advance(15_001);
  pauseTimer.callback();
  assert.equal(timeoutRes.destroyed, true);
  assert.equal(timeoutCloses, 1);

  // 3. Client exceeding 65,536 writableLength is evicted immediately.
  const bloatedRes = new FakeSseResponse();
  let bloatedCloses = 0;
  broker.subscribe(makeRequest('/functions/v1/chain-events?v=2'), bloatedRes, () => { bloatedCloses += 1; });
  bloatedRes.writableLength = 70_000;
  broker.publish({ height: 1003, time: '2026-12-05T16:00:24.000Z', interval_ms: 6000 });
  assert.equal(bloatedRes.destroyed, true);
  assert.equal(bloatedCloses, 1);

  await broker.stop();
});

test('graceful drain ends SSE clients and releases slots before DB UNLISTEN; server shutdown enforces 4s deadline (M1)', async () => {
  const clock = createFakeClock();
  let unlistenStarted = false;
  const pgClient = new FakeDedicatedPgClient({
    queryHandler: async (sql) => {
      if (sql.startsWith('unlisten')) {
        unlistenStarted = true;
        return new Promise(() => {}); // Hung DB during shutdown.
      }
      return { rows: [] };
    }
  });

  const broker = createChainEventBroker({
    createClient: () => pgClient,
    query: async () => ({ rows: [] }),
    loadLatest: async () => null,
    invalidateCache: () => [],
    clearCache: () => {},
    now: clock.now,
    random: () => 0.5,
    setTimeoutFn: clock.setTimeoutFn,
    clearTimeoutFn: clock.clearTimeoutFn,
    setIntervalFn: clock.setIntervalFn,
    clearIntervalFn: clock.clearIntervalFn
  });
  await broker.start();

  const clientRes = new FakeSseResponse();
  let slotReleases = 0;
  broker.subscribe(makeRequest('/functions/v1/chain-events?v=2'), clientRes, () => { slotReleases += 1; });
  assert.equal(broker.getClientCount(), 1);

  const stopPromise = broker.stop();

  // Synchronously BEFORE UNLISTEN resolves, client has received stream_draining, ended, and released slot once!
  assert.equal(broker.isDraining(), true);
  assert.equal(broker.getClientCount(), 0);
  assert.equal(clientRes.writableEnded, true);
  assert.equal(slotReleases, 1);
  const drainFrames = parseSseFrames(clientRes.frames.slice(-1));
  assert.equal(drainFrames[0].event, 'stream_draining');
  assert.ok(drainFrames[0].retry >= 1_500 && drainFrames[0].retry <= 10_000);
  assert.equal(drainFrames[0].data.reconnect_ms, drainFrames[0].retry);

  // Rejects new subscriptions while draining and releases their slot immediately.
  const rejectedRes = new FakeSseResponse();
  let rejectedRelease = 0;
  broker.subscribe(makeRequest('/functions/v1/chain-events?v=2'), rejectedRes, () => { rejectedRelease += 1; });
  assert.equal(rejectedRes.status, 503);
  assert.equal(rejectedRelease, 1);

  // Unblock bounded unlisten timeout so stop() finishes cleanly without hanging.
  await Promise.resolve();
  assert.equal(unlistenStarted, true);
  const unlistenTimeout = clock.timeouts.find((t) => !t.cleared && t.delay === 1_500);
  assert.ok(unlistenTimeout);
  unlistenTimeout.callback();
  await stopPromise;
  assert.equal(pgClient.streamDestroyed, true);
  assert.equal(pgClient.ended, true);

  // Verify server.js shutdown ordering & 4s hard deadline.
  const events = [];
  const exitCodes = [];
  const serverClock = createFakeClock();
  const fakeServer = {
    close(cb) {
      events.push('server.close');
      cb();
    },
    closeIdleConnections() {
      events.push('server.closeIdleConnections');
    },
    closeAllConnections() {
      events.push('server.closeAllConnections');
    }
  };
  let resolveStop;
  const fakeBroker = {
    drainClients() {
      events.push('broker.drainClients');
    },
    stop() {
      events.push('broker.stop');
      return new Promise((resolve) => { resolveStop = resolve; });
    }
  };
  const controller = createShutdownController({
    server: fakeServer,
    chainEventBroker: fakeBroker,
    closePool: async () => { events.push('closePool'); },
    onClearTimers: () => { events.push('clearTimers'); },
    setTimeoutFn: serverClock.setTimeoutFn,
    clearTimeoutFn: serverClock.clearTimeoutFn,
    exit: (code) => { exitCodes.push(code); },
    log: () => {},
    logError: () => {}
  });

  const shutdownPromise = controller.shutdown('SIGTERM');
  assert.equal(controller.isShuttingDown(), true);
  assert.deepEqual(events.slice(0, 5), [
    'clearTimers',
    'server.close',
    'broker.drainClients',
    'server.closeIdleConnections',
    'broker.stop'
  ]);
  const deadlineTimer = serverClock.timeouts.find((t) => t.delay === SHUTDOWN_DEADLINE_MS);
  assert.ok(deadlineTimer);

  // Trigger hard 4_000 ms deadline while broker.stop() is hung -> forces closeAllConnections + exit(1).
  deadlineTimer.callback();
  assert.deepEqual(exitCodes, [1]);
  assert.ok(events.includes('server.closeAllConnections'));

  // Even if stop() resolves later, exit() is never called a second time.
  resolveStop();
  await shutdownPromise;
  assert.deepEqual(exitCodes, [1]);

  // Clean shutdown clears the 4s deadline and exits with 0.
  const cleanClock = createFakeClock();
  const cleanExits = [];
  const cleanController = createShutdownController({
    server: { close(cb) { cb(); }, closeIdleConnections() {} },
    chainEventBroker: { drainClients() {}, async stop() {} },
    closePool: async () => {},
    setTimeoutFn: cleanClock.setTimeoutFn,
    clearTimeoutFn: cleanClock.clearTimeoutFn,
    exit: (code) => cleanExits.push(code),
    log: () => {},
    logError: () => {}
  });
  await cleanController.shutdown('SIGINT');
  assert.deepEqual(cleanExits, [0]);
  assert.equal(cleanClock.timeouts[0].cleared, true);
});

test('notifications arriving during PG reconnect LISTEN+refresh are buffered and delivered with new generation_id', async () => {
  const clock = createFakeClock();
  const createdClients = [];
  let genCount = 0;
  let resolveDurableRefresh = null;

  const broker = createChainEventBroker({
    createClient: () => {
      const client = new FakeDedicatedPgClient();
      createdClients.push(client);
      return client;
    },
    query: async () => ({ rows: [] }),
    loadLatest: async () => {
      if (createdClients.length === 1) {
        return { height: 900, time: '2026-12-05T16:00:00.000Z', interval_ms: 6000 };
      }
      return new Promise((resolve) => {
        resolveDurableRefresh = () => resolve({
          height: 905,
          time: '2026-12-05T16:00:30.000Z',
          interval_ms: 6000
        });
      });
    },
    invalidateCache: () => [],
    clearCache: () => {},
    now: clock.now,
    generateId: () => `gen-buf-${++genCount}`,
    setTimeoutFn: clock.setTimeoutFn,
    clearTimeoutFn: clock.clearTimeoutFn,
    setIntervalFn: clock.setIntervalFn,
    clearIntervalFn: clock.clearIntervalFn
  });

  await broker.start();
  const v2Res = new FakeSseResponse();
  broker.subscribe(makeRequest('/functions/v1/chain-events?v=2'), v2Res);

  // Drop first session and kick off reconnect.
  createdClients[0].emit('end');
  const reconnectTimer = clock.timeouts.find((t) => !t.cleared && t.delay === 3_000);
  reconnectTimer.callback();
  // Allow client #1 connect() + LISTEN queries to reach loadLatest().
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(createdClients.length, 2);
  assert.ok(resolveDurableRefresh);

  // Emit a model_ready notification while durable refresh is still pending.
  const framesBefore = v2Res.frames.length;
  createdClients[1].emit('notification', {
    channel: MODEL_REVISIONS_NOTIFY_CHANNEL,
    payload: JSON.stringify({
      event: 'model_ready',
      model: 'node-votes-summary:v1',
      revision: 'rev-buffered',
      height: 906
    })
  });
  // Still buffered until stream_reset completes.
  assert.equal(v2Res.frames.length, framesBefore);

  resolveDurableRefresh();
  await new Promise((resolve) => setTimeout(resolve, 0));

  const newEvents = parseSseFrames(v2Res.frames.slice(framesBefore));
  assert.deepEqual(newEvents.map((e) => e.event), ['head', 'stream_reset', 'model_ready']);
  assert.equal(newEvents[1].data.generation_id, 'gen-buf-2');
  assert.equal(newEvents[2].data.generation_id, 'gen-buf-2');
  assert.equal(newEvents[2].data.revision, 'rev-buffered');

  await broker.stop();
});

test('chain-event-broker stop executes unlisten queries sequentially without overlapping', async () => {
  const clock = createFakeClock();
  let active = 0;
  let maxActive = 0;
  const queries = [];
  const pgClient = new FakeDedicatedPgClient({
    queryHandler: async (sql) => {
      active += 1;
      maxActive = Math.max(maxActive, active);
      queries.push(sql);
      try {
        await new Promise((resolve) => setTimeout(resolve, 5));
        return { rows: [] };
      } finally {
        active -= 1;
      }
    }
  });

  const broker = createChainEventBroker({
    createClient: () => pgClient,
    query: async () => ({ rows: [] }),
    loadLatest: async () => null,
    invalidateCache: () => [],
    clearCache: () => {},
    now: clock.now,
    setTimeoutFn: clock.setTimeoutFn,
    clearTimeoutFn: clock.clearTimeoutFn,
    setIntervalFn: clock.setIntervalFn,
    clearIntervalFn: clock.clearIntervalFn
  });

  await broker.start();
  await broker.stop();

  assert.equal(maxActive, 1, 'chain-event-broker LISTEN client must never execute overlapping queries');
  assert.deepEqual(queries.slice(-2), [
    `unlisten ${CHAIN_HEAD_NOTIFY_CHANNEL}`,
    `unlisten ${MODEL_REVISIONS_NOTIFY_CHANNEL}`
  ]);
});
