import test from 'node:test';
import assert from 'node:assert/strict';

function createJsonResponse(data, status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    statusText: status === 200 ? 'OK' : 'Error',
    headers: {
      get(name) {
        if (String(name || '').toLowerCase() === 'content-type') {
          return 'application/json';
        }
        return null;
      }
    },
    async json() {
      return data;
    },
    async text() {
      return JSON.stringify(data);
    }
  };
}

function fallbackPayload(url) {
  if (url.endsWith('/thorchain/network')) {
    return { rune_price_in_tor: '123000000' };
  }
  if (url.endsWith('/thorchain/pools')) {
    return [{ asset: 'THOR.RUNE', asset_tor_price: '123000000' }];
  }
  if (url.includes('/cosmos/bank/v1beta1/balances/')) {
    return { balances: [{ denom: 'rune', amount: '100000000' }] };
  }
  if (url.includes('/smart/')) {
    return { data: { target_addresses: [['thor1txum04wp8ykqudphxy9prtwsd9jpcm2kwdaxctxeeyr6g0r0we9qpfdktr', '50']] } };
  }
  if (url.includes('/history')) {
    return { entries: [{ operation: 'CONTRACT_CODE_HISTORY_OPERATION_TYPE_INIT', code_id: '159' }] };
  }
  throw new Error(`Unexpected fallback URL: ${url}`);
}

test('fetchAppLayerLiveStatePayload builds a backend snapshot through the Thornode fallback', async () => {
  process.env.DATABASE_URL ||= 'postgresql://boonetools:test@127.0.0.1:5433/boonetools';
  process.env.THORNODE_URLS = [
    'https://gateway.liquify.com/chain/thorchain_api',
    'https://thornode-fallback.example'
  ].join(',');
  const [
    { fetchAppLayerLiveStatePayload },
    { THORNODE_FALLBACK, THORNODE_PRIMARY }
  ] = await Promise.all([
    import('../src/shared/app-layer-live-state.js'),
    import('../src/shared/thornode.js')
  ]);
  const originalFetch = globalThis.fetch;
  const calls = [];

  globalThis.fetch = async (url) => {
    calls.push(url);

    if (String(url).startsWith(THORNODE_PRIMARY)) {
      return createJsonResponse({ error: 'blocked' }, 403);
    }

    if (String(url).startsWith(THORNODE_FALLBACK)) {
      return createJsonResponse(fallbackPayload(String(url)));
    }

    throw new Error(`Unexpected URL: ${url}`);
  };

  try {
    const payload = await fetchAppLayerLiveStatePayload();

    assert.equal(payload.source, 'boonetools-backend');
    assert.equal(payload.network.rune_price_in_tor, '123000000');
    assert.equal(payload.balances.length, 1);
    assert.equal(Object.keys(payload.collector_balances).length, 5);
    assert.equal(Object.keys(payload.configs).length, 5);
    assert.equal(Object.keys(payload.actions).length, 5);
    assert.equal(Object.keys(payload.histories).length, 5);
    assert.deepEqual(payload.route_query_failures, []);
    assert.equal(payload.warning, '');
    assert.ok(calls.some((url) => String(url).startsWith(THORNODE_PRIMARY)));
    assert.ok(calls.some((url) => String(url).startsWith(THORNODE_FALLBACK)));
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('App Layer refresh reuses slow config/history routes and bounds volatile route fan-out', async () => {
  const { fetchAppLayerLiveStatePayload } = await import('../src/shared/app-layer-live-state.js');
  const now = new Date('2026-07-27T12:00:00.000Z');
  const previousRouteValues = Object.fromEntries(
    ['trade', 'core', 'swap', 'index', 'base'].map((key) => [key, [{ cached: key }]])
  );
  const previous = {
    configs: previousRouteValues,
    histories: previousRouteValues,
    collector_balances: previousRouteValues,
    actions: previousRouteValues,
    route_fetched_at: {
      config: Object.fromEntries(Object.keys(previousRouteValues).map((key) => [key, now.toISOString()])),
      history: Object.fromEntries(Object.keys(previousRouteValues).map((key) => [key, now.toISOString()]))
    }
  };
  let active = 0;
  let maxActive = 0;
  const paths = [];
  const fetchThorchain = async (path) => {
    paths.push(path);
    active += 1;
    maxActive = Math.max(maxActive, active);
    await Promise.resolve();
    active -= 1;
    if (path.includes('/balances/')) return { balances: [] };
    if (path.includes('/smart/')) return { data: { actions: [] } };
    throw new Error(`Unexpected route ${path}`);
  };
  const payload = await fetchAppLayerLiveStatePayload({
    now: () => now,
    previousSnapshot: previous,
    coreSnapshot: { network: {}, pools: [], stale: false },
    fetchThorchain,
    routeConcurrency: 3
  });

  assert.equal(paths.length, 10);
  assert.equal(paths.some((path) => path.endsWith('/history')), false);
  assert.equal(maxActive <= 3, true);
  assert.deepEqual(payload.configs, previous.configs);
  assert.deepEqual(payload.histories, previous.histories);
});

function createFakeClock(startMs = Date.parse('2026-12-05T17:00:00.000Z')) {
  let currentMs = startMs;
  let nextId = 1;
  const timers = new Map();

  return {
    now: () => currentMs,
    setTimeoutFn: (fn, delay) => {
      const id = nextId++;
      timers.set(id, { id, fn, runAt: currentMs + Math.max(0, Number(delay) || 0) });
      return id;
    },
    clearTimeoutFn: (id) => {
      timers.delete(id);
    },
    pendingTimers: () => [...timers.values()].sort((a, b) => a.runAt - b.runAt),
    async advance(ms) {
      const target = currentMs + ms;
      while (true) {
        const due = [...timers.values()]
          .filter((entry) => entry.runAt <= target)
          .sort((a, b) => a.runAt - b.runAt);
        if (!due.length) break;
        const next = due[0];
        timers.delete(next.id);
        currentMs = next.runAt;
        next.fn();
        await new Promise((resolve) => setImmediate(resolve));
      }
      currentMs = target;
    }
  };
}

test('createAppLayerWakeHandler coalesces wakes, unwraps { snapshot }, and acks captured generation with trailing rerun on mid-fetch dirtying (H3, H8)', async () => {
  process.env.DATABASE_URL ||= 'postgresql://boonetools:test@127.0.0.1:5433/boonetools';
  const { createAppLayerWakeHandler } = await import('../src/shared/app-layer-live-state.js');
  const { ANALYTICS_READ_MODEL_KEYS } = await import('../src/shared/analytics-read-model-keys.js');

  const clock = createFakeClock();
  const earningsReceivedSnapshots = [];
  const earningsReadModelOpts = [];
  const notifications = [];
  let releaseFirstRefresh = null;
  let refreshCount = 0;

  const handler = createAppLayerWakeHandler({
    pool: { query: async () => ({ rows: [] }) },
    logger: () => {},
    enabled: true,
    now: clock.now,
    setTimeoutFn: clock.setTimeoutFn,
    clearTimeoutFn: clock.clearTimeoutFn,
    refreshAppLayerLiveState: async () => {
      refreshCount += 1;
      const runIndex = refreshCount;
      if (runIndex === 1) {
        await new Promise((resolve) => {
          releaseFirstRefresh = resolve;
        });
      }
      const snapshot = {
        as_of: new Date(clock.now()).toISOString(),
        model_revision: `rev-live-${runIndex}`,
        collector_balances: { base: [{ denom: 'rune', amount: String(runIndex * 100000000) }] },
        collector_invalidation: { last_height: 28965500 + runIndex }
      };
      return {
        ok: true,
        refreshed: true,
        snapshot,
        revision: snapshot.model_revision,
        height: 28965500 + runIndex
      };
    },
    refreshRujiraBaseLayerEarnings: async (snapshot) => {
      earningsReceivedSnapshots.push(snapshot);
      return { ok: true, refreshed: true, day_start: '2026-12-05' };
    },
    refreshAppLayerBaseLayerEarningsReadModel: async (opts) => {
      earningsReadModelOpts.push(opts);
      return {
        ok: true,
        model: {
          generatedAt: new Date(clock.now()).toISOString(),
          payload: { model_revision: `rev-earn-${refreshCount}` }
        }
      };
    },
    notifyModelReady: async (_pool, payload) => {
      notifications.push(payload);
      return { ok: true, notified: true };
    }
  });

  // Non-app_layer wakes are ignored.
  assert.equal(handler.handleWake({ kind: 'vote', height: 28965500 }), false);
  assert.equal(clock.pendingTimers().length, 0);

  // Two wakes within 3s coalesce into a single flush.
  assert.equal(handler.handleWake({
    kind: 'app_layer',
    height: 28965501,
    balanceDirty: true,
    contractDirty: false,
    dirtyCollectors: ['trade']
  }), true);
  await clock.advance(1_500);
  assert.equal(refreshCount, 0);

  // Also accepts JSON string payloads directly from PG LISTEN.
  assert.equal(handler.handleWake(JSON.stringify({
    kind: 'app_layer',
    height: 28965502,
    balanceDirty: true,
    contractDirty: false,
    dirtyCollectors: ['base']
  })), true);

  // Advancing 2_999ms after second wake has not fired yet; +1ms fires the 3s debounce.
  await clock.advance(2_999);
  assert.equal(refreshCount, 0);
  await clock.advance(1);
  assert.equal(refreshCount, 1);
  assert.equal(handler.getState().inFlight, true);

  // Mid-fetch wake arrives BEFORE refresh #1 completes!
  assert.equal(handler.handleWake({
    kind: 'app_layer',
    height: 28965503,
    balanceDirty: true,
    contractDirty: false,
    dirtyCollectors: ['core']
  }), true);
  assert.equal(handler.getState().balanceDirtyGen, 3);
  assert.equal(handler.getState().acknowledgedGen, 0);

  // Release refresh #1 and allow all async steps in flush() to settle.
  releaseFirstRefresh();
  await new Promise((resolve) => setImmediate(resolve));

  // Verify { snapshot } was unwrapped (NOT wrapper object) and force: true was passed.
  assert.equal(earningsReceivedSnapshots.length, 1);
  assert.equal(earningsReceivedSnapshots[0].model_revision, 'rev-live-1');
  assert.equal('snapshot' in earningsReceivedSnapshots[0], false);
  assert.deepEqual(earningsReadModelOpts, [{ force: true }]);

  // Verify canonical read-model keys on model_ready notifications (H3).
  assert.equal(notifications.length, 2);
  assert.equal(notifications[0].model, ANALYTICS_READ_MODEL_KEYS.appLayerLiveState);
  assert.equal(notifications[0].model, 'app-layer-live-state:v3');
  assert.equal(notifications[0].revision, 'rev-live-1');
  assert.deepEqual([...notifications[0].meta.dirtyCollectors].sort(), ['base', 'trade']);
  assert.equal(notifications[0].meta.earningsUpdated, true);
  assert.equal(notifications[1].model, ANALYTICS_READ_MODEL_KEYS.appLayerBaseLayerEarnings);
  assert.equal(notifications[1].model, 'app-layer-base-layer-earnings:v1');
  assert.equal(notifications[1].revision, 'rev-earn-1');

  // Generation-captured ack (H8): only capturedGen=2 was acknowledged; gen=3 stays pending
  // and schedules 1 trailing rerun respecting the 30s min cooldown!
  assert.equal(handler.getState().acknowledgedGen, 2);
  assert.equal(handler.getState().balanceDirtyGen, 3);
  assert.equal(handler.getState().scheduled, true);
  assert.deepEqual(handler.getState().pendingCollectors, ['core']);

  // Must NOT rerun before 30s cooldown expires.
  await clock.advance(29_999);
  assert.equal(refreshCount, 1);
  await clock.advance(1);
  assert.equal(refreshCount, 2);
  assert.equal(handler.getState().acknowledgedGen, 3);
  assert.equal(handler.getState().scheduled, false);
  assert.equal(notifications.length, 4);
  assert.deepEqual(notifications[2].meta.dirtyCollectors, ['core']);

  handler.stop();
});

test('createAppLayerWakeHandler retains dirty generation on advisory-lock skip without emitting model_ready', async () => {
  process.env.DATABASE_URL ||= 'postgresql://boonetools:test@127.0.0.1:5433/boonetools';
  const { createAppLayerWakeHandler } = await import('../src/shared/app-layer-live-state.js');

  const clock = createFakeClock();
  const notifications = [];
  let calls = 0;

  const handler = createAppLayerWakeHandler({
    pool: { query: async () => ({ rows: [] }) },
    logger: () => {},
    enabled: true,
    now: clock.now,
    setTimeoutFn: clock.setTimeoutFn,
    clearTimeoutFn: clock.clearTimeoutFn,
    refreshAppLayerLiveState: async () => {
      calls += 1;
      if (calls === 1) {
        return { ok: true, skipped: true, reason: 'lock_not_acquired' };
      }
      return {
        ok: true,
        refreshed: true,
        snapshot: { as_of: new Date(clock.now()).toISOString(), model_revision: 'rev-recovered' },
        revision: 'rev-recovered',
        height: 28965510
      };
    },
    refreshRujiraBaseLayerEarnings: async () => ({ ok: true, skipped: true }),
    refreshAppLayerBaseLayerEarningsReadModel: async () => ({ ok: true }),
    notifyModelReady: async (_pool, payload) => {
      notifications.push(payload);
      return { ok: true, notified: true };
    }
  });

  handler.handleWake({
    kind: 'app_layer',
    height: 28965510,
    balanceDirty: true,
    dirtyCollectors: ['base']
  });

  await clock.advance(3_000);
  assert.equal(calls, 1);
  assert.equal(handler.getState().acknowledgedGen, 0);
  assert.deepEqual(handler.getState().pendingCollectors, ['base']);
  assert.equal(notifications.length, 0);
  assert.equal(handler.getState().scheduled, true);

  await clock.advance(30_000);
  assert.equal(calls, 2);
  assert.equal(handler.getState().acknowledgedGen, 1);
  assert.equal(notifications.length, 1);
  assert.equal(notifications[0].model, 'app-layer-live-state:v3');
  assert.equal(notifications[0].revision, 'rev-recovered');

  handler.stop();
});

test('handleAppLayerLiveState serves app-layer-live-state:v3 with max-age=10, must-revalidate and model_revision (H3)', async () => {
  process.env.DATABASE_URL ||= 'postgresql://boonetools:test@127.0.0.1:5433/boonetools';
  const { handleAppLayerLiveState } = await import('../src/handlers/app-layer-live-state.js');
  const { ANALYTICS_READ_MODEL_KEYS } = await import('../src/shared/analytics-read-model-keys.js');

  const requestedKeys = [];
  const freshResult = await handleAppLayerLiveState(
    { headers: {} },
    null,
    {
      getReadModel: async (key) => {
        requestedKeys.push(key);
        return {
          key,
          stale: false,
          etag: '"abc1234567890"',
          ageSeconds: 4,
          generatedAt: '2026-12-05T17:10:00.000Z',
          payload: {
            schema_version: 2,
            as_of: '2026-12-05T17:10:00.000Z',
            model_revision: '2026-12-05T17:10:00.000Z#28965500#deadbeef',
            balances: []
          }
        };
      }
    }
  );

  assert.deepEqual(requestedKeys, [ANALYTICS_READ_MODEL_KEYS.appLayerLiveState]);
  assert.equal(requestedKeys[0], 'app-layer-live-state:v3');
  assert.equal(freshResult.status, 200);
  assert.equal(freshResult.headers['Cache-Control'], 'public, max-age=10, must-revalidate');
  assert.equal(freshResult.body.model_revision, '2026-12-05T17:10:00.000Z#28965500#deadbeef');

  // Legacy DB row without payload.model_revision derives a deterministic fallback.
  const legacyResult = await handleAppLayerLiveState(
    { headers: {} },
    null,
    {
      getReadModel: async () => ({
        key: 'app-layer-live-state:v3',
        stale: true,
        etag: '"legacyetag9999"',
        ageSeconds: 400,
        generatedAt: '2026-12-05T17:00:00.000Z',
        payload: { schema_version: 2, as_of: '2026-12-05T17:00:00.000Z', balances: [] }
      })
    }
  );

  assert.equal(legacyResult.status, 200);
  assert.equal(legacyResult.headers['Cache-Control'], 'public, max-age=10, must-revalidate');
  assert.equal(legacyResult.body.stale, true);
  assert.equal(legacyResult.body.model_revision, '2026-12-05T17:00:00.000Z#legacyetag99');
});

test('App Layer can refresh collector balances with recent network and pool data during a core slowdown', async () => {
  process.env.DATABASE_URL ||= 'postgresql://boonetools:test@127.0.0.1:5433/boonetools';
  const { fetchAppLayerLiveStatePayload } = await import('../src/shared/app-layer-live-state.js');
  const now = () => new Date('2026-12-14T08:55:44Z');
  const calls = [];
  const payload = {
    stale: true,
    network: fallbackPayload('/thorchain/network'),
    pools: fallbackPayload('/thorchain/pools'),
    field_meta: {
      network: { status: 'reused', fetched_at: '2026-12-14T08:53:34Z' },
      pools: { status: 'reused', fetched_at: '2026-12-14T08:53:03Z' },
      brune_nodes: { status: 'reused', fetched_at: '2026-12-14T02:14:53Z' }
    }
  };
  const result = await fetchAppLayerLiveStatePayload({
    now,
    coreSnapshot: { payload },
    fetchThorchain: async (route) => {
      calls.push(route);
      return fallbackPayload(route);
    }
  });

  assert.deepEqual(result.network, payload.network);
  assert.deepEqual(result.pools, payload.pools);
  assert.equal(calls.filter((route) => route.includes('/balances/')).length, 5);
  assert.equal(calls.some((route) => route.startsWith('/thorchain/')), false);
});

test('App Layer rejects expired or failed pricing inputs even on a fresh core snapshot', async () => {
  process.env.DATABASE_URL ||= 'postgresql://boonetools:test@127.0.0.1:5433/boonetools';
  const { fetchAppLayerLiveStatePayload } = await import('../src/shared/app-layer-live-state.js');
  const current = { status: 'cached', fetched_at: '2026-12-14T08:54:30Z' };
  for (const key of ['pools', 'network']) {
    for (const invalid of [
      { status: 'cached', fetched_at: '2026-12-14T08:44:00Z' },
      { ...current, status: 'error' }
    ]) {
      const payload = {
        network: fallbackPayload('/thorchain/network'),
        pools: fallbackPayload('/thorchain/pools'),
        field_meta: { network: current, pools: current, [key]: invalid }
      };
      await assert.rejects(fetchAppLayerLiveStatePayload({
        now: () => new Date('2026-12-14T08:55:44Z'),
        coreSnapshot: { payload },
        fetchThorchain: async (route) => fallbackPayload(route)
      }), /stale or incomplete/);
    }
  }
});
