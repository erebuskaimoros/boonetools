import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

import {
  CHAIN_STREAM_HIDDEN_PAUSE_MS,
  CHAIN_STREAM_IDLE_CLOSE_MS,
  CHAIN_STREAM_WATCHDOG_MS,
  buildChainEventStreamUrl,
  getChainStreamState,
  parseAppLayerPreviewEvent,
  parseChainHeadEvent,
  parseModelReadyEvent,
  parseRapidSwapPreviewEvent,
  parseStreamHelloEvent,
  parseStreamResetEvent,
  resetChainStreamManagersForTest,
  subscribeChainHeads,
  subscribeLiveStream
} from '../src/lib/api/chain-stream.js';
import { fetchBlockIntervals } from '../src/lib/status/api.js';

function createFakeEnv(options = {}) {
  let currentTime = options.startTime ?? 1_000_000;
  let nextTimerId = 1;
  const timers = new Map();
  const docListeners = new Map();
  const winListeners = new Map();
  const sources = [];
  const randomValues = [...(options.randomValues || [0.5])];
  let randomIndex = 0;

  const document = {
    visibilityState: options.visibilityState || 'visible',
    addEventListener(type, fn) {
      if (!docListeners.has(type)) docListeners.set(type, new Set());
      docListeners.get(type).add(fn);
    },
    removeEventListener(type, fn) {
      docListeners.get(type)?.delete(fn);
    }
  };

  const window = {
    addEventListener(type, fn) {
      if (!winListeners.has(type)) winListeners.set(type, new Set());
      winListeners.get(type).add(fn);
    },
    removeEventListener(type, fn) {
      winListeners.get(type)?.delete(fn);
    }
  };

  class FakeEventSource {
    static CONNECTING = 0;
    static OPEN = 1;
    static CLOSED = 2;

    constructor(url) {
      this.url = url;
      this.readyState = FakeEventSource.CONNECTING;
      this.listeners = new Map();
      this.allBoundListeners = new Map();
      this.closed = false;
      this.onopen = null;
      this.onerror = null;
      sources.push(this);
    }

    addEventListener(name, listener) {
      if (!this.listeners.has(name)) this.listeners.set(name, new Set());
      this.listeners.get(name).add(listener);
      if (!this.allBoundListeners.has(name)) this.allBoundListeners.set(name, new Set());
      this.allBoundListeners.get(name).add(listener);
    }

    removeEventListener(name, listener) {
      if (listener) this.listeners.get(name)?.delete(listener);
      else this.listeners.delete(name);
    }

    emit(name, data = '') {
      const payload = typeof data === 'string' ? data : JSON.stringify(data);
      for (const listener of [...(this.listeners.get(name) || [])]) {
        listener({ type: name, data: payload });
      }
    }

    emitRawStale(name, data = '') {
      const payload = typeof data === 'string' ? data : JSON.stringify(data);
      for (const listener of [...(this.allBoundListeners.get(name) || [])]) {
        listener({ type: name, data: payload });
      }
    }

    emitOpen(event = { type: 'open' }) {
      this.readyState = FakeEventSource.OPEN;
      this.onopen?.(event);
    }

    emitError(readyState = FakeEventSource.CONNECTING, event = { type: 'error' }) {
      this.readyState = readyState;
      this.onerror?.(event);
    }

    close() {
      this.closed = true;
      this.readyState = FakeEventSource.CLOSED;
    }
  }

  function setTimeoutImpl(fn, delay = 0) {
    const id = nextTimerId++;
    timers.set(id, { id, fn, delay, runAt: currentTime + Math.max(0, delay) });
    return id;
  }

  function clearTimeoutImpl(id) {
    timers.delete(id);
  }

  function advanceBy(ms) {
    const target = currentTime + ms;
    while (true) {
      let next = null;
      for (const entry of timers.values()) {
        if (entry.runAt <= target && (!next || entry.runAt < next.runAt || (entry.runAt === next.runAt && entry.id < next.id))) {
          next = entry;
        }
      }
      if (!next) break;
      timers.delete(next.id);
      currentTime = next.runAt;
      next.fn();
    }
    currentTime = target;
  }

  function pendingTimers() {
    return [...timers.values()].map(({ delay, runAt }) => ({
      delay,
      remainingMs: runAt - currentTime
    }));
  }

  return {
    EventSourceImpl: FakeEventSource,
    document,
    window,
    setTimeout: setTimeoutImpl,
    clearTimeout: clearTimeoutImpl,
    now: () => currentTime,
    random: () => {
      const value = randomValues[Math.min(randomIndex, randomValues.length - 1)];
      randomIndex += 1;
      return value;
    },
    sources,
    advanceBy,
    pendingTimers,
    docListenerCount(type) {
      return docListeners.get(type)?.size || 0;
    },
    winListenerCount(type) {
      return winListeners.get(type)?.size || 0;
    },
    setVisibility(value) {
      document.visibilityState = value;
      for (const fn of [...(docListeners.get('visibilitychange') || [])]) fn({ type: 'visibilitychange' });
    },
    dispatchWindow(type, event = { type }) {
      for (const fn of [...(winListeners.get(type) || [])]) fn(event);
    }
  };
}

test('site-owned chain stream parses v2 events and preserves backward-compatible head subscriptions', (t) => {
  t.after(() => resetChainStreamManagersForTest());

  assert.equal(
    buildChainEventStreamUrl({ base: 'https://api.example/functions/v1/' }),
    'https://api.example/functions/v1/chain-events?v=2'
  );
  assert.equal(
    buildChainEventStreamUrl({ baseUrl: 'https://api.example/functions/v1/', version: null }),
    'https://api.example/functions/v1/chain-events'
  );

  assert.deepEqual(parseChainHeadEvent(JSON.stringify({
    height: 123,
    time: '2026-08-05T12:00:00Z',
    interval_ms: 6125,
    has_swap_events: true,
    system_income_e8: '90',
    pol_reserve_reward_e8: '9',
    pol_reserve_deployments: [{ asset: 'BTC.BTC', rune_e8: '7', units_e8: '3' }]
  })), {
    height: 123,
    time: '2026-08-05T12:00:00.000Z',
    time_ms: Date.parse('2026-08-05T12:00:00Z'),
    interval_ms: 6125,
    block_hash: '',
    has_swap_events: true,
    income_burn_e8: null,
    system_income_e8: '90',
    pol_reserve_reward_e8: '9',
    pol_reserve_deployments: [{ asset: 'BTC.BTC', rune_e8: '7', units_e8: '3' }],
    source: 'liquify-ws'
  });

  assert.deepEqual(parseChainHeadEvent(JSON.stringify({
    height: 124,
    time: '2026-08-05T12:00:06Z',
    pol_reserve_deployments: [{ asset: 'ETH.ETH', rune_e8: '7', units_e8: null }]
  }))?.pol_reserve_deployments, [{ asset: 'ETH.ETH', rune_e8: '7', units_e8: null }]);

  assert.deepEqual(parseStreamHelloEvent(JSON.stringify({
    generation_id: 'gen-1',
    head_height: 28965500,
    enabled_models: ['node-votes-summary:v1', 'status-live:v1'],
    live_hints_enabled: true,
    server_time: '2026-12-05T16:20:00.000Z'
  })), {
    generation_id: 'gen-1',
    head_height: 28965500,
    enabled_models: ['node-votes-summary:v1', 'status-live:v1'],
    live_hints_enabled: true,
    server_time: '2026-12-05T16:20:00.000Z'
  });

  assert.deepEqual(parseModelReadyEvent(JSON.stringify({
    model: 'node-votes-summary:v1',
    revision: '2026-12-05T16:20:03.412Z#28965500',
    height: 28965500,
    committed_at: '2026-12-05T16:20:03.412Z',
    meta: { keys: ['ADR030'], truncated: false },
    generation_id: 'gen-1'
  })), {
    model: 'node-votes-summary:v1',
    revision: '2026-12-05T16:20:03.412Z#28965500',
    height: 28965500,
    committed_at: '2026-12-05T16:20:03.412Z',
    meta: { keys: ['ADR030'], truncated: false },
    generation_id: 'gen-1'
  });

  assert.deepEqual(parseRapidSwapPreviewEvent(JSON.stringify({
    height: 28965501,
    swap: { tx_id: 'ABC123', in_asset: 'BTC.BTC' },
    generation_id: 'gen-1'
  })), {
    height: 28965501,
    swap: { tx_id: 'ABC123', in_asset: 'BTC.BTC' },
    generation_id: 'gen-1'
  });

  assert.deepEqual(parseAppLayerPreviewEvent(JSON.stringify({
    height: 28965502,
    kind: 'base_fee',
    block_time: '2026-12-05T16:20:10.000Z',
    spot_rune_price_usd: null,
    spot_price_as_of: null,
    summary: { count: 2 },
    generation_id: 'gen-1'
  })), {
    height: 28965502,
    kind: 'base_fee',
    block_time: '2026-12-05T16:20:10.000Z',
    spot_rune_price_usd: null,
    spot_price_as_of: null,
    summary: { count: 2 },
    generation_id: 'gen-1'
  });

  assert.deepEqual(parseStreamResetEvent(JSON.stringify({
    generation_id: 'gen-2',
    reason: 'pg_reconnect',
    head_height: 28965510,
    resync_jitter_ms: 750
  })), {
    generation_id: 'gen-2',
    reason: 'pg_reconnect',
    head_height: 28965510,
    resync_jitter_ms: 750
  });

  const env = createFakeEnv();
  const heads = [];
  const subscription = subscribeChainHeads({
    base: '/functions/v1',
    EventSourceCtor: env.EventSourceImpl,
    setTimeout: env.setTimeout,
    clearTimeout: env.clearTimeout,
    document: env.document,
    window: env.window,
    now: env.now,
    onHead: (head) => heads.push(head)
  });

  assert.equal(subscription.source.url, '/functions/v1/chain-events?v=2');
  subscription.source.emit('head', {
    height: 124,
    time: '2026-08-05T12:00:06Z',
    interval_ms: 6000
  });
  assert.equal(heads[0].height, 124);
  assert.equal(heads[0].income_burn_e8, null);

  subscription.close();
  // Kept alive across the SPA route-transition grace window before closing.
  assert.equal(subscription.source.closed, false);
  env.advanceBy(CHAIN_STREAM_IDLE_CLOSE_MS);
  assert.equal(subscription.source.closed, true);
});

test('multiple callers share one EventSource per origin and reuse it across SPA route transitions', async (t) => {
  t.after(() => resetChainStreamManagersForTest());

  const env = createFakeEnv();
  const envOpts = {
    baseUrl: '/functions/v1',
    EventSourceImpl: env.EventSourceImpl,
    setTimeout: env.setTimeout,
    clearTimeout: env.clearTimeout,
    document: env.document,
    window: env.window,
    now: env.now,
    random: env.random
  };

  const headsA = [];
  const headsB = [];
  const opensA = [];
  const opensB = [];
  const hellosB = [];
  const modelsVote = [];
  const modelsAll = [];
  const rapidPreviews = [];
  const appPreviews = [];

  const subA = subscribeChainHeads({
    ...envOpts,
    onOpen: (e) => opensA.push(e),
    onHead: (head) => headsA.push(head)
  });
  const subVote = subscribeLiveStream({
    ...envOpts,
    models: ['node-votes-summary:v1'],
    onModelReady: (ev) => modelsVote.push(ev),
    onRapidSwapPreview: (ev) => rapidPreviews.push(ev),
    onAppLayerPreview: (ev) => appPreviews.push(ev)
  });
  const subAll = subscribeLiveStream({
    ...envOpts,
    onModelReady: (ev) => modelsAll.push(ev)
  });

  assert.equal(env.sources.length, 1);
  assert.equal(subA.source, subVote.source);
  assert.equal(subVote.source, subAll.source);

  const socket = env.sources[0];
  socket.emitOpen();
  socket.emit('stream_hello', {
    generation_id: 'gen-alpha',
    head_height: 200,
    enabled_models: ['node-votes-summary:v1', 'status-live:v1'],
    live_hints_enabled: true,
    server_time: '2026-12-05T16:20:00Z'
  });

  assert.deepEqual(getChainStreamState(envOpts), {
    status: 'live',
    generationId: 'gen-alpha',
    headHeight: 200,
    enabledModels: ['node-votes-summary:v1', 'status-live:v1'],
    liveHintsEnabled: true,
    lastEventAt: env.now()
  });

  socket.emit('head', { height: 201, time: '2026-12-05T16:20:06Z', interval_ms: 6000 });
  socket.emit('model_ready', {
    model: 'node-votes-summary:v1',
    revision: 'rev-1',
    height: 201,
    committed_at: '2026-12-05T16:20:07Z',
    meta: { keys: ['ADR030'] },
    generation_id: 'gen-alpha'
  });
  socket.emit('model_ready', {
    model: 'status-live:v1',
    revision: 'rev-2',
    height: 201,
    committed_at: '2026-12-05T16:20:08Z',
    meta: {},
    generation_id: 'gen-alpha'
  });
  socket.emit('rapid_swap_preview', {
    height: 201,
    swap: { tx_id: 'SWAP1', amount_usd: 1500 },
    generation_id: 'gen-alpha'
  });
  socket.emit('app_layer_preview', {
    height: 201,
    kind: 'reserve_payment',
    block_time: '2026-12-05T16:20:06Z',
    spot_rune_price_usd: 5.25,
    spot_price_as_of: '2026-12-05T16:20:00Z',
    summary: { amount_rune: 12 },
    generation_id: 'gen-alpha'
  });

  assert.equal(headsA.length, 1);
  assert.equal(modelsVote.length, 1);
  assert.equal(modelsVote[0].model, 'node-votes-summary:v1');
  assert.equal(modelsAll.length, 2);
  assert.equal(rapidPreviews.length, 1);
  assert.equal(rapidPreviews[0].swap.tx_id, 'SWAP1');
  assert.equal(appPreviews.length, 1);
  assert.equal(appPreviews[0].spot_rune_price_usd, 5.25);

  // Close all 3 subscribers (simulating SPA unmount) -> socket stays open for IDLE_CLOSE_MS.
  subA.close();
  subVote.close();
  subAll.close();
  env.advanceBy(CHAIN_STREAM_IDLE_CLOSE_MS - 500);
  assert.equal(socket.closed, false);

  // New page mounts within 3s -> reuses the exact same socket and receives onOpen + onHello!
  const subB = subscribeLiveStream({
    ...envOpts,
    onOpen: (e) => opensB.push(e),
    onHello: (h) => hellosB.push(h),
    onHead: (head) => headsB.push(head)
  });
  await Promise.resolve();

  assert.equal(env.sources.length, 1);
  assert.equal(subB.source, socket);
  assert.equal(opensA.length, 1);
  assert.equal(opensB.length, 1);
  assert.equal(hellosB.length, 1);
  assert.equal(hellosB[0].generation_id, 'gen-alpha');

  // Even past original 3s mark, reused socket stays open.
  env.advanceBy(CHAIN_STREAM_IDLE_CLOSE_MS);
  assert.equal(socket.closed, false);
  socket.emit('head', { height: 202, time: '2026-12-05T16:20:12Z' });
  assert.equal(headsA.length, 1);
  assert.equal(headsB.length, 1);
  assert.equal(headsB[0].height, 202);

  // Unmount final subscriber and wait full IDLE_CLOSE_MS -> closes cleanly and removes DOM listeners.
  subB.close();
  env.advanceBy(CHAIN_STREAM_IDLE_CLOSE_MS);
  assert.equal(socket.closed, true);
  assert.equal(subB.getState().status, 'closed');
  assert.equal(env.docListenerCount('visibilitychange'), 0);
  assert.equal(env.winListenerCount('pagehide'), 0);
  assert.equal(env.winListenerCount('pageshow'), 0);
});

test('single reconnect timer: CONNECTING uses native retry, CLOSED uses jittered backoff, stale listeners ignored', (t) => {
  t.after(() => resetChainStreamManagersForTest());

  // randomValues: 0.5 -> multiplier 1.0, 0.0 -> multiplier 0.5, 1.0 -> multiplier 1.5
  const env = createFakeEnv({ randomValues: [0.5, 0.0, 1.0] });
  const envOpts = {
    baseUrl: '/functions/v1',
    EventSourceImpl: env.EventSourceImpl,
    setTimeout: env.setTimeout,
    clearTimeout: env.clearTimeout,
    document: env.document,
    window: env.window,
    now: env.now,
    random: env.random
  };

  const statuses = [];
  const heads = [];
  const errors = [];
  const sub = subscribeLiveStream({
    ...envOpts,
    onHead: (h) => heads.push(h),
    onError: (e) => errors.push(e),
    onStateChange: (s) => statuses.push(s.status)
  });

  const s1 = env.sources[0];
  s1.emitOpen();
  assert.equal(sub.getState().status, 'live');

  // Transient error with readyState === CONNECTING: let native EventSource retry (no manual timer).
  s1.emitError(env.EventSourceImpl.CONNECTING);
  assert.equal(sub.getState().status, 'reconnecting');
  assert.equal(s1.closed, false);
  // Only the 65s watchdog should be pending (no manual reconnect timer!).
  assert.deepEqual(env.pendingTimers().map((entry) => entry.delay), [CHAIN_STREAM_WATCHDOG_MS]);

  // Native EventSource recovers on its own.
  s1.emitOpen();
  assert.equal(sub.getState().status, 'live');
  assert.equal(env.sources.length, 1);

  // Fatal CLOSED error (e.g. HTTP 503): detach & close s1, schedule ONE jittered backoff timer.
  // attempt 0: min(30_000, 1500 * 2^0) * (0.5 + 0.5) = 1500 ms.
  s1.emitError(env.EventSourceImpl.CLOSED);
  assert.equal(s1.closed, true);
  assert.equal(sub.getState().status, 'reconnecting');
  assert.deepEqual(env.pendingTimers().map((entry) => entry.delay), [1_500]);

  // Stale events on detached s1 must NEVER fire callbacks or schedule duplicate timers.
  s1.emitRawStale('head', { height: 999, time: '2026-12-05T16:21:00Z' });
  assert.equal(heads.length, 0);
  assert.deepEqual(env.pendingTimers().map((entry) => entry.delay), [1_500]);

  // Advance 1500 ms -> s2 opens.
  env.advanceBy(1_500);
  assert.equal(env.sources.length, 2);
  const s2 = env.sources[1];
  assert.equal(sub.source, s2);

  // s2 fails CLOSED immediately -> attempt 1: 3000 * (0.5 + 0.0) = 1500 ms.
  s2.emitError(env.EventSourceImpl.CLOSED);
  assert.equal(s2.closed, true);
  assert.deepEqual(env.pendingTimers().map((entry) => entry.delay), [1_500]);

  env.advanceBy(1_500);
  assert.equal(env.sources.length, 3);
  const s3 = env.sources[2];

  // s3 fails CLOSED -> attempt 2: 6000 * (0.5 + 1.0) = 9000 ms.
  s3.emitError(env.EventSourceImpl.CLOSED);
  assert.deepEqual(env.pendingTimers().map((entry) => entry.delay), [9_000]);

  // Advance 9000 ms -> s4 opens and succeeds, resetting attempt back to 0.
  env.advanceBy(9_000);
  assert.equal(env.sources.length, 4);
  const s4 = env.sources[3];
  s4.emitOpen();
  assert.equal(sub.getState().status, 'live');
  assert.ok(errors.length >= 4);
  assert.ok(statuses.includes('reconnecting'));

  sub.close();
  env.advanceBy(CHAIN_STREAM_IDLE_CLOSE_MS);
  assert.equal(s4.closed, true);
});

test('stream_draining uses reconnect_ms, stream_reset notifies subscribers, and generation change triggers reconcile', (t) => {
  t.after(() => resetChainStreamManagersForTest());

  const env = createFakeEnv();
  const envOpts = {
    baseUrl: '/functions/v1',
    EventSourceImpl: env.EventSourceImpl,
    setTimeout: env.setTimeout,
    clearTimeout: env.clearTimeout,
    document: env.document,
    window: env.window,
    now: env.now,
    random: env.random
  };

  const resets = [];
  const hellos = [];
  const sub = subscribeLiveStream({
    ...envOpts,
    onHello: (h) => hellos.push(h),
    onReset: (r) => resets.push(r)
  });

  const s1 = env.sources[0];
  s1.emitOpen();
  s1.emit('stream_hello', {
    generation_id: 'gen-1',
    head_height: 300,
    enabled_models: ['node-votes-summary:v1'],
    live_hints_enabled: true,
    server_time: '2026-12-05T16:20:00Z'
  });
  assert.equal(hellos.length, 1);
  assert.equal(resets.length, 0);

  // Explicit PG disconnect reset while API stays alive.
  s1.emit('stream_reset', {
    generation_id: 'gen-2',
    reason: 'pg_reconnect',
    head_height: 305,
    resync_jitter_ms: 450
  });
  assert.equal(resets.length, 1);
  assert.deepEqual(resets[0], {
    generation_id: 'gen-2',
    reason: 'pg_reconnect',
    head_height: 305,
    resync_jitter_ms: 450
  });
  assert.equal(sub.getState().generationId, 'gen-2');
  assert.equal(sub.getState().headHeight, 305);

  // Graceful server drain with reconnect_ms.
  s1.emit('stream_draining', { reconnect_ms: 4_200 });
  assert.equal(s1.closed, true);
  assert.equal(sub.getState().status, 'reconnecting');
  assert.deepEqual(env.pendingTimers().map((entry) => entry.delay), [4_200]);

  // EOF error from closing s1 must be ignored (listeners detached).
  s1.emitError(env.EventSourceImpl.CLOSED);
  assert.deepEqual(env.pendingTimers().map((entry) => entry.delay), [4_200]);

  env.advanceBy(4_200);
  assert.equal(env.sources.length, 2);
  const s2 = env.sources[1];
  s2.emitOpen();
  s2.emit('stream_hello', {
    generation_id: 'gen-3',
    head_height: 308,
    enabled_models: ['node-votes-summary:v1'],
    live_hints_enabled: true,
    server_time: '2026-12-05T16:20:10Z'
  });

  assert.equal(hellos.length, 2);
  assert.equal(resets.length, 2);
  assert.equal(resets[1].generation_id, 'gen-3');
  assert.equal(resets[1].reason, 'generation_changed');
  assert.equal(sub.getState().generationId, 'gen-3');

  sub.close();
  env.advanceBy(CHAIN_STREAM_IDLE_CLOSE_MS);
});

test('65s liveness watchdog resets on any named event including heartbeat and recovers silent sockets', (t) => {
  t.after(() => resetChainStreamManagersForTest());

  const env = createFakeEnv({ randomValues: [0.5] });
  const envOpts = {
    baseUrl: '/functions/v1',
    EventSourceImpl: env.EventSourceImpl,
    setTimeout: env.setTimeout,
    clearTimeout: env.clearTimeout,
    document: env.document,
    window: env.window,
    now: env.now,
    random: env.random
  };

  const sub = subscribeLiveStream(envOpts);
  const s1 = env.sources[0];
  s1.emitOpen();

  // Keep socket alive well beyond 65s via periodic named events (heartbeat, model_ready, rapid_swap_preview, app_layer_preview).
  env.advanceBy(40_000);
  s1.emit('heartbeat', { generation_id: 'gen-1', server_time: '2026-12-05T16:20:40Z' });
  env.advanceBy(40_000);
  s1.emit('model_ready', { model: 'node-votes-summary:v1', revision: 'r1', height: 400 });
  env.advanceBy(40_000);
  s1.emit('rapid_swap_preview', { height: 401, swap: { tx_id: 'T1' } });
  env.advanceBy(40_000);
  s1.emit('app_layer_preview', { height: 402, kind: 'base_fee' });

  assert.equal(s1.closed, false);
  assert.equal(env.sources.length, 1);

  // Now go silent for full 65s while visible -> watchdog closes s1 and schedules jittered reconnect.
  env.advanceBy(CHAIN_STREAM_WATCHDOG_MS);
  assert.equal(s1.closed, true);
  assert.equal(sub.getState().status, 'reconnecting');
  assert.deepEqual(env.pendingTimers().map((entry) => entry.delay), [1_500]);

  env.advanceBy(1_500);
  assert.equal(env.sources.length, 2);
  assert.equal(sub.source, env.sources[1]);

  sub.close();
  env.advanceBy(CHAIN_STREAM_IDLE_CLOSE_MS);
});

test('visibilitychange pauses after 120s hidden and resumes with 0-500ms jitter; pagehide/pageshow pause & resume', (t) => {
  t.after(() => resetChainStreamManagersForTest());

  const env = createFakeEnv({ randomValues: [0.4, 0.8] });
  const envOpts = {
    baseUrl: '/functions/v1',
    EventSourceImpl: env.EventSourceImpl,
    setTimeout: env.setTimeout,
    clearTimeout: env.clearTimeout,
    document: env.document,
    window: env.window,
    now: env.now,
    random: env.random
  };

  const sub = subscribeLiveStream(envOpts);
  const s1 = env.sources[0];
  s1.emitOpen();

  // Brief hide (< 120s) keeps socket open without reconnecting.
  env.setVisibility('hidden');
  env.advanceBy(30_000);
  s1.emit('heartbeat', { generation_id: 'gen-1', server_time: '2026-12-05T16:21:00Z' });
  env.setVisibility('visible');
  assert.equal(s1.closed, false);
  assert.equal(sub.getState().status, 'live');
  assert.equal(env.sources.length, 1);

  // Long hide (>= 120s) closes socket and marks status 'paused'.
  env.setVisibility('hidden');
  env.advanceBy(CHAIN_STREAM_HIDDEN_PAUSE_MS);
  assert.equal(s1.closed, true);
  assert.equal(sub.getState().status, 'paused');
  assert.equal(env.pendingTimers().length, 0);

  // Returning visible schedules ONE reconnect with 0-500ms jitter (0.4 * 500 = 200ms).
  env.setVisibility('visible');
  assert.equal(sub.getState().status, 'reconnecting');
  assert.deepEqual(env.pendingTimers().map((entry) => entry.delay), [200]);

  env.advanceBy(200);
  assert.equal(env.sources.length, 2);
  const s2 = env.sources[1];
  s2.emitOpen();
  assert.equal(sub.getState().status, 'live');

  // pagehide closes immediately and marks status 'paused'.
  env.dispatchWindow('pagehide', { type: 'pagehide', persisted: true });
  assert.equal(s2.closed, true);
  assert.equal(sub.getState().status, 'paused');
  assert.equal(env.pendingTimers().length, 0);

  // pageshow resumes with 0-500ms jitter (0.8 * 500 = 400ms).
  env.dispatchWindow('pageshow', { type: 'pageshow', persisted: true });
  assert.equal(sub.getState().status, 'reconnecting');
  assert.deepEqual(env.pendingTimers().map((entry) => entry.delay), [400]);

  env.advanceBy(400);
  assert.equal(env.sources.length, 3);
  const s3 = env.sources[2];
  s3.emitOpen();
  assert.equal(sub.getState().status, 'live');

  sub.close();
  env.advanceBy(CHAIN_STREAM_IDLE_CLOSE_MS);
  assert.equal(s3.closed, true);
});

test('intentional close suppresses pending reconnect timers and handles missing EventSource gracefully', (t) => {
  t.after(() => resetChainStreamManagersForTest());

  const env = createFakeEnv({ randomValues: [1.0] });
  const envOpts = {
    baseUrl: '/functions/v1',
    EventSourceImpl: env.EventSourceImpl,
    setTimeout: env.setTimeout,
    clearTimeout: env.clearTimeout,
    document: env.document,
    window: env.window,
    now: env.now,
    random: env.random
  };

  const sub = subscribeLiveStream(envOpts);
  const s1 = env.sources[0];
  s1.emitOpen();

  // Trigger a 2250ms reconnect timer, then immediately close the only subscriber.
  s1.emitError(env.EventSourceImpl.CLOSED);
  assert.equal(sub.getState().status, 'reconnecting');
  sub.close();

  // Advance well past both the reconnect delay and IDLE_CLOSE_MS: zero new sockets opened!
  env.advanceBy(60_000);
  assert.equal(env.sources.length, 1);
  assert.equal(sub.getState().status, 'closed');
  assert.equal(env.pendingTimers().length, 0);

  // Missing EventSource invokes onUnavailable cleanly.
  const originalES = globalThis.EventSource;
  t.after(() => { globalThis.EventSource = originalES; });
  globalThis.EventSource = undefined;
  let unavailableCount = 0;
  const noopSub = subscribeChainHeads({
    onUnavailable: () => { unavailableCount += 1; }
  });
  assert.equal(unavailableCount, 1);
  assert.equal(noopSub.source, null);
  assert.equal(noopSub.getState().status, 'closed');
  noopSub.close();
});

test('block interval adapter requests initial and incremental compact history', async (t) => {
  const originalFetch = globalThis.fetch;
  const requests = [];
  t.after(() => { globalThis.fetch = originalFetch; });
  globalThis.fetch = async (url, options) => {
    requests.push({ url, options });
    return {
      ok: true,
      status: 200,
      statusText: 'OK',
      headers: new Headers({ 'content-type': 'application/json' }),
      async json() {
        return { points: [], columns: [] };
      }
    };
  };

  await fetchBlockIntervals({ hours: 24 });
  await fetchBlockIntervals({ hours: 24, afterHeight: 123 });
  assert.deepEqual(requests.map((request) => request.url), [
    '/functions/v1/block-production?hours=24',
    '/functions/v1/block-production?hours=24&after_height=123'
  ]);
  assert.equal(requests.every((request) => request.options.cache === 'no-store'), true);
});

test('browser dashboards consume the site-owned stream instead of opening Liquify sockets', () => {
  const dynamicFees = readFileSync(
    new URL('../src/lib/DynamicFeeDashboard.svelte', import.meta.url),
    'utf8'
  );
  const limitOrders = readFileSync(
    new URL('../src/lib/LimitOrders.svelte', import.meta.url),
    'utf8'
  );
  for (const source of [dynamicFees, limitOrders]) {
    assert.match(source, /subscribeChainHeads/);
    assert.doesNotMatch(source, /new\s+WebSocket/);
    assert.doesNotMatch(source, /wss:\/\/gateway\.liquify\.com/);
  }
  assert.match(limitOrders, /has_swap_events/);
});
