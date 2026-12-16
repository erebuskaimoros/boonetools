import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import test from 'node:test';

process.env.DATABASE_URL ||= 'postgres://test:test@127.0.0.1:1/test';

const {
  createVoteLiveHandler,
  createVoteLiveWorker,
  resolveForceFieldsForVoteWake
} = await import('../src/shared/vote-live-worker.js');
const { WORK_WAKE_NOTIFY_CHANNEL } = await import('../src/shared/live-events.js');
const { CHAIN_HEAD_NOTIFY_CHANNEL } = await import('../src/shared/chain-headers.js');
const { STATUS_CHURN_WAKE_KIND } = await import('../src/shared/status-churn.js');
const { STATUS_IN_FLIGHT_WAKE_KIND } = await import('../src/shared/status-in-flight.js');

function createFakeClock(startMs = 1_700_000_000_000) {
  let currentMs = startMs;
  let nextId = 1;
  const timers = new Map();

  function setTimeoutFn(fn, delay = 0) {
    const id = nextId++;
    timers.set(id, {
      id,
      fn,
      at: currentMs + Math.max(0, Number(delay) || 0),
      interval: null
    });
    return id;
  }

  function clearTimeoutFn(id) {
    timers.delete(id);
  }

  function setIntervalFn(fn, delay) {
    const id = nextId++;
    const safeDelay = Math.max(1, Number(delay) || 1);
    timers.set(id, {
      id,
      fn,
      at: currentMs + safeDelay,
      interval: safeDelay
    });
    return id;
  }

  function clearIntervalFn(id) {
    timers.delete(id);
  }

  async function advanceBy(ms) {
    const target = currentMs + ms;
    while (true) {
      let earliest = null;
      for (const timer of timers.values()) {
        if (timer.at <= target && (!earliest || timer.at < earliest.at)) {
          earliest = timer;
        }
      }
      if (!earliest) break;
      currentMs = earliest.at;
      if (earliest.interval != null) {
        earliest.at = currentMs + earliest.interval;
      } else {
        timers.delete(earliest.id);
      }
      earliest.fn();
      await new Promise((resolve) => setImmediate(resolve));
    }
    currentMs = target;
  }

  return {
    now: () => currentMs,
    setTimeoutFn,
    clearTimeoutFn,
    setIntervalFn,
    clearIntervalFn,
    advanceBy
  };
}

function createMockPgClient({ hangOnProbe = false } = {}) {
  const emitter = new EventEmitter();
  const queries = [];
  let connected = false;
  let ended = false;
  let streamDestroyed = false;

  return Object.assign(emitter, {
    queries,
    connection: {
      stream: {
        destroy() {
          streamDestroyed = true;
        }
      }
    },
    isConnected: () => connected,
    isEnded: () => ended,
    isStreamDestroyed: () => streamDestroyed,
    async connect() {
      connected = true;
    },
    async query(sql) {
      queries.push(sql);
      if (hangOnProbe && sql.toLowerCase() === 'select 1') {
        return new Promise(() => {});
      }
      return { rows: [] };
    },
    async end() {
      ended = true;
    }
  });
}

test('resolveForceFieldsForVoteWake maps all 6 governance/membership paths accurately', () => {
  assert.deepEqual(
    resolveForceFieldsForVoteWake({ eventKinds: ['set_node_mimir'], keys: ['ADR030'] }).sort(),
    ['lastblock', 'mimir', 'node_mimirs']
  );

  assert.deepEqual(
    resolveForceFieldsForVoteWake({ eventKinds: ['set_mimir'], keys: ['MAXSYNTHPERPOOLDEPTH'] }).sort(),
    ['lastblock', 'mimir', 'node_mimirs']
  );

  assert.deepEqual(
    resolveForceFieldsForVoteWake({
      eventKinds: ['set_mimir'],
      keys: ['HALTBTCTRADING'],
      statusHaltChanged: true
    }).sort(),
    ['inbound_addresses', 'lastblock', 'mimir', 'node_mimirs']
  );

  for (const kind of ['propose_upgrade', 'approve_upgrade', 'reject_upgrade']) {
    assert.deepEqual(
      resolveForceFieldsForVoteWake({ eventKinds: [kind], keys: ['UPGRADE-3.22.0'] }).sort(),
      ['lastblock', 'upgrade_proposals']
    );
  }

  assert.deepEqual(
    resolveForceFieldsForVoteWake({ eventKinds: ['set_version'], versionChanged: true }).sort(),
    ['lastblock', 'nodes', 'version']
  );

  assert.deepEqual(
    resolveForceFieldsForVoteWake({
      eventKinds: ['set_version'],
      versionChanged: true,
      versionFromFinalizeBlock: true
    }).sort(),
    ['lastblock', 'nodes', 'upgrade_proposals', 'version']
  );

  assert.deepEqual(
    resolveForceFieldsForVoteWake({
      eventKinds: ['UpdateNodeAccountStatus'],
      churnChanged: true
    }).sort(),
    ['brune_nodes', 'lastblock', 'network', 'nodes', 'version']
  );

  assert.deepEqual(
    resolveForceFieldsForVoteWake({
      eventKinds: ['validator_updates'],
      churnChanged: true
    }).sort(),
    ['brune_nodes', 'lastblock', 'network', 'nodes', 'version']
  );

  assert.deepEqual(
    resolveForceFieldsForVoteWake({
      eventKinds: ['bond'],
      bondChanged: true
    }).sort(),
    ['lastblock', 'nodes']
  );

  assert.deepEqual(
    resolveForceFieldsForVoteWake({
      eventKinds: ['brune_execute'],
      bruneChanged: true
    }).sort(),
    ['brune_nodes', 'lastblock']
  );

  // Flag fallbacks without eventKinds
  assert.deepEqual(
    resolveForceFieldsForVoteWake({ bondChanged: true }).sort(),
    ['lastblock', 'nodes']
  );
  assert.deepEqual(
    resolveForceFieldsForVoteWake({ bruneChanged: true }).sort(),
    ['brune_nodes', 'lastblock']
  );
  assert.deepEqual(
    resolveForceFieldsForVoteWake({ churnChanged: true }).sort(),
    ['brune_nodes', 'lastblock', 'network', 'nodes', 'version']
  );
});

test('pure bond and brune_execute wakes refresh thornode-core without rebuilding node-votes-summary', async () => {
  const clock = createFakeClock();
  const coreCalls = [];
  let summaryCalls = 0;

  const handler = createVoteLiveHandler({
    now: clock.now,
    setTimeoutFn: clock.setTimeoutFn,
    clearTimeoutFn: clock.clearTimeoutFn,
    notifyClient: { query: async () => ({ rows: [] }) },
    refreshThorNodeCoreFields: async ({ forceFields, minimumHeight }) => {
      coreCalls.push({ fields: [...forceFields].sort(), minimumHeight });
      return {
        ok: true,
        skipped: false,
        committed: true,
        revision: `rev-${clock.now()}`,
        height: minimumHeight,
        observedSourceHeight: minimumHeight,
        refreshedFields: [...forceFields],
        reusedFields: [],
        failedFields: []
      };
    },
    runNodeVotesSummary: async () => {
      summaryCalls += 1;
      return { ok: true, committed: true };
    },
    notifyModelReady: async () => ({ ok: true, notified: true })
  });

  handler.handleWake({
    kind: 'vote',
    height: 29074000,
    eventKinds: ['bond', 'brune_execute'],
    bondChanged: true,
    bruneChanged: true
  });
  await clock.advanceBy(2_000);

  assert.equal(coreCalls.length, 1);
  assert.deepEqual(coreCalls[0].fields, ['brune_nodes', 'lastblock', 'nodes']);
  assert.equal(summaryCalls, 0, 'pure bond/bRUNE wakes must not trigger Node Votes summary rebuild');
  await handler.stop();
});

test('vote-live handler coalesces bursts with trailing debounce + maxBatchAge, releases core lock before summary, caps meta lists, and triggers status-live only on halt/churn', async () => {
  const clock = createFakeClock();
  const order = [];
  const notifications = [];
  let statusCalls = 0;

  const handler = createVoteLiveHandler({
    now: clock.now,
    setTimeoutFn: clock.setTimeoutFn,
    clearTimeoutFn: clock.clearTimeoutFn,
    sleepFn: (ms) => new Promise((resolve) => clock.setTimeoutFn(resolve, ms)),
    notifyClient: { query: async () => ({ rows: [] }) },
    refreshThorNodeCoreFields: async ({ forceFields, minimumHeight }) => {
      order.push({ step: 'core:start', forceFields: [...forceFields].sort(), minimumHeight });
      order.push({ step: 'core:release' });
      return {
        ok: true,
        skipped: false,
        committed: true,
        revision: '2026-12-05T16:20:03.000Z#28965505#core-1',
        height: 28965505,
        observedSourceHeight: 28965505,
        refreshedFields: [...forceFields],
        reusedFields: [],
        failedFields: []
      };
    },
    runNodeVotesSummary: async ({ force, notify }) => {
      order.push({ step: 'summary:start', force, notify });
      return {
        ok: true,
        skipped: false,
        committed: true,
        revision: '2026-12-05T16:20:04.000Z#28965505#sum-1',
        model: {
          generatedAt: '2026-12-05T16:20:04.000Z',
          publishedAt: '2026-12-05T16:20:04.000Z',
          sourceUpdatedAt: '2026-12-05T16:20:02.000Z',
          payload: { stats: { latest_height: 28965505, total_vote_events: 999 } }
        }
      };
    },
    runStatusLiveScheduler: async () => {
      statusCalls += 1;
      order.push({ step: 'status-live:start' });
      return {
        ok: true,
        runId: 'st-1',
        model: { generatedAt: '2026-12-05T16:20:04.500Z', publishedAt: '2026-12-05T16:20:04.500Z' }
      };
    },
    notifyModelReady: async (_client, payload) => {
      notifications.push(payload);
      return { ok: true, notified: true };
    }
  });

  // Burst of wakes every 1s (below 1.5s trailing debounce) must still flush at 5s maxBatchAge!
  for (let i = 0; i < 25; i += 1) {
    handler.handleWake({
      kind: 'vote',
      height: 28965500 + (i % 6),
      keys: [`KEY_${i}`],
      nodes: [`thor1node_${i}`],
      eventKinds: ['set_node_mimir'],
      mimirChanged: true
    });
    if (i < 5) await clock.advanceBy(1_000);
  }

  // Should have flushed at t = 5_000 ms (maxBatchAge) despite continuous wakes!
  assert.equal(order[0].step, 'core:start');
  assert.equal(order[1].step, 'core:release');
  assert.equal(order[2].step, 'summary:start');
  assert.equal(order[2].force, true);
  assert.equal(order[2].notify, false);
  // Ordinary economic vote must NOT invoke status-live!
  assert.equal(statusCalls, 0);

  // Advance past cooldown + debounce for the remaining wakes merged after t=5s.
  await clock.advanceBy(6_000);
  const summaryNote = notifications.find((n) => n.model === 'node-votes-summary:v1');
  assert.ok(summaryNote);
  assert.equal(summaryNote.revision, '2026-12-05T16:20:04.000Z#28965505#sum-1');
  assert.ok(summaryNote.meta.keys.length <= 20);
  assert.ok(summaryNote.meta.nodes.length <= 20);
  assert.ok(summaryNote.meta.historyRevision);

  // Now send a halt mimir wake -> must trigger status-live + status-live:v1 notification!
  await clock.advanceBy(6_000);
  handler.handleWake({
    kind: 'vote',
    height: 28965510,
    keys: ['HALTBTCTRADING'],
    nodes: [],
    eventKinds: ['set_mimir'],
    mimirChanged: true,
    statusHaltChanged: true
  });
  await clock.advanceBy(2_000);
  assert.equal(statusCalls, 1);
  assert.ok(notifications.some((n) => n.model === 'status-live:v1'));
  await handler.stop();
});

test('B4: skipped core locks retry 3x with 600ms backoff counting against hourly budget, retain dirtiness on exhaustion & partial reuse, and never notify on preserved_last_good summary', async () => {
  const clock = createFakeClock();
  const sleepDelays = [];
  let coreMode = 'lock_skip';
  let summaryMode = 'preserved_last_good';
  const notifications = [];

  const handler = createVoteLiveHandler({
    now: clock.now,
    setTimeoutFn: clock.setTimeoutFn,
    clearTimeoutFn: clock.clearTimeoutFn,
    sleepFn: async (ms) => {
      sleepDelays.push(ms);
      await clock.advanceBy(ms);
    },
    maxFlushesPerHour: 10,
    notifyClient: { query: async () => ({ rows: [] }) },
    refreshThorNodeCoreFields: async ({ forceFields }) => {
      if (coreMode === 'lock_skip') {
        return {
          ok: true,
          skipped: true,
          committed: false,
          reason: 'lock_not_acquired',
          refreshedFields: [],
          reusedFields: [],
          failedFields: []
        };
      }
      if (coreMode === 'partial_reuse') {
        return {
          ok: true,
          skipped: false,
          committed: true,
          revision: '2026-12-05T16:21:00.000Z#28965520#c2',
          height: 28965520,
          observedSourceHeight: 28965520,
          refreshedFields: ['lastblock', 'mimir'],
          reusedFields: ['node_mimirs'],
          failedFields: ['node_mimirs']
        };
      }
      return {
        ok: true,
        skipped: false,
        committed: true,
        revision: '2026-12-05T16:22:00.000Z#28965525#c3',
        height: 28965525,
        observedSourceHeight: 28965525,
        refreshedFields: [...forceFields],
        reusedFields: [],
        failedFields: []
      };
    },
    runNodeVotesSummary: async () => {
      if (summaryMode === 'preserved_last_good') {
        return {
          ok: true,
          skipped: true,
          committed: false,
          reason: 'preserved_last_good',
          model: { generatedAt: '2026-12-05T16:00:00.000Z' }
        };
      }
      return {
        ok: true,
        skipped: false,
        committed: true,
        revision: '2026-12-05T16:22:01.000Z#28965525#s3',
        model: {
          generatedAt: '2026-12-05T16:22:01.000Z',
          publishedAt: '2026-12-05T16:22:01.000Z',
          payload: { stats: { latest_height: 28965525, total_vote_events: 100 } }
        }
      };
    },
    notifyModelReady: async (_client, payload) => {
      notifications.push(payload);
      return { ok: true, notified: true };
    }
  });

  // 1. Lock contention: initial attempt + 3 retries with 600ms backoff = 4 hourly attempts counted!
  handler.handleWake({
    kind: 'vote',
    height: 28965520,
    keys: ['ADR030'],
    eventKinds: ['set_node_mimir'],
    mimirChanged: true
  });
  await handler.flushNow();

  assert.deepEqual(sleepDelays, [600, 600, 600]);
  let state = handler.getState();
  assert.equal(state.hourlyAttemptsUsed, 4, 'retries must count toward hourly flush ceiling');
  assert.deepEqual(
    state.pendingBatch.dirtyFields.sort(),
    ['lastblock', 'mimir', 'node_mimirs'],
    'all dirty fields must be retained on lock exhaustion'
  );
  assert.equal(notifications.length, 0);

  // 2. Partial refresh (mimir refreshed, node_mimirs reused) + summary preserved_last_good:
  // clears ONLY refreshedFields, retains reusedFields AND summaryDirty, emits NO summary model_ready!
  coreMode = 'partial_reuse';
  summaryMode = 'preserved_last_good';
  await clock.advanceBy(6_000);
  await handler.flushNow();

  state = handler.getState();
  assert.equal(state.hourlyAttemptsUsed, 5);
  assert.deepEqual(state.pendingBatch.dirtyFields, ['node_mimirs'], 'reused field must remain dirty');
  assert.equal(state.pendingBatch.summaryDirty, true, 'preserved_last_good must retain summaryDirty');
  assert.equal(notifications.length, 0, 'must NEVER emit model_ready on preserved_last_good');

  // 3. Full recovery clears remaining dirtyFields and commits summary -> emits model_ready!
  coreMode = 'ok';
  summaryMode = 'ok';
  await clock.advanceBy(6_000);
  await handler.flushNow();

  state = handler.getState();
  assert.equal(state.pendingBatch, null);
  assert.equal(notifications.length, 1);
  assert.equal(notifications[0].model, 'node-votes-summary:v1');
  await handler.stop();
});

test('nodes 15s spacing does not starve fast Mimir wakes at 5s spacing', async () => {
  const clock = createFakeClock();
  const flushes = [];

  const handler = createVoteLiveHandler({
    now: clock.now,
    setTimeoutFn: clock.setTimeoutFn,
    clearTimeoutFn: clock.clearTimeoutFn,
    notifyClient: { query: async () => ({ rows: [] }) },
    refreshThorNodeCoreFields: async ({ forceFields }) => {
      flushes.push({ at: clock.now(), fields: [...forceFields].sort() });
      return {
        ok: true,
        skipped: false,
        committed: true,
        revision: `rev-${clock.now()}`,
        height: 28965600,
        observedSourceHeight: 28965600,
        refreshedFields: [...forceFields],
        reusedFields: [],
        failedFields: []
      };
    },
    runNodeVotesSummary: async () => ({
      ok: true,
      skipped: false,
      committed: true,
      revision: `sum-${clock.now()}`,
      model: { generatedAt: new Date(clock.now()).toISOString(), payload: { stats: { latest_height: 28965600 } } }
    }),
    notifyModelReady: async () => ({ ok: true, notified: true })
  });

  // t=0: set_version arrives -> flushes nodes+version at t=1500ms.
  handler.handleWake({ kind: 'vote', height: 28965600, eventKinds: ['set_version'], versionChanged: true });
  await clock.advanceBy(1_500);
  assert.equal(flushes.length, 1);
  assert.deepEqual(flushes[0].fields, ['lastblock', 'nodes', 'version']);

  // t=3000ms: another set_version arrives (blocked by 15s nodes cooldown until t=16500ms).
  await clock.advanceBy(1_500);
  handler.handleWake({ kind: 'vote', height: 28965601, eventKinds: ['set_version'], versionChanged: true });

  // t=6000ms: Mimir vote arrives -> should flush mimir+node_mimirs at t=7500ms WITHOUT waiting for t=16500ms!
  await clock.advanceBy(3_000);
  handler.handleWake({ kind: 'vote', height: 28965602, keys: ['ADR030'], eventKinds: ['set_node_mimir'], mimirChanged: true });
  await clock.advanceBy(2_000);

  assert.equal(flushes.length, 2);
  assert.deepEqual(flushes[1].fields, ['lastblock', 'mimir', 'node_mimirs']);

  // At t=16500ms (15s after first nodes flush): deferred nodes+version flushes!
  await clock.advanceBy(9_000);
  assert.equal(flushes.length, 3);
  assert.deepEqual(flushes[2].fields, ['lastblock', 'nodes', 'version']);
  await handler.stop();
});

test('vote-live-worker listens on boonetools_work_wake, supports extensible handlersByKind, reconnects on probe timeout, and unlistens on stop', async () => {
  const clock = createFakeClock();
  const clients = [];
  const voteWakes = [];
  const appLayerWakes = [];

  const worker = createVoteLiveWorker({
    createClient: async () => {
      const client = createMockPgClient({ hangOnProbe: clients.length === 0 });
      clients.push(client);
      return client;
    },
    setTimeoutFn: clock.setTimeoutFn,
    clearTimeoutFn: clock.clearTimeoutFn,
    setIntervalFn: clock.setIntervalFn,
    clearIntervalFn: clock.clearIntervalFn,
    voteHandler: {
      handleWake: (payload) => voteWakes.push(payload),
      stop: async () => {}
    },
    handlersByKind: {
      app_layer: {
        handleWake: (payload) => appLayerWakes.push(payload),
        stop: async () => {}
      }
    },
    poolAnalysisRefreshEnabled: false,
    affiliatesRefreshEnabled: false,
    poolDislocationLiveSpotEnabled: false,
    log: () => {}
  });

  await worker.start();
  assert.equal(clients.length, 1);
  assert.equal(clients[0].isConnected(), true);
  assert.deepEqual(clients[0].queries, [
    `listen ${WORK_WAKE_NOTIFY_CHANNEL}`,
    `listen ${CHAIN_HEAD_NOTIFY_CHANNEL}`
  ]);

  // Dispatch both built-in `vote` and extensible `app_layer` wakes!
  clients[0].emit('notification', {
    channel: WORK_WAKE_NOTIFY_CHANNEL,
    payload: JSON.stringify({ kind: 'vote', height: 28965700, keys: ['ADR030'] })
  });
  clients[0].emit('notification', {
    channel: WORK_WAKE_NOTIFY_CHANNEL,
    payload: JSON.stringify({ kind: 'app_layer', height: 28965700, balancesDirty: true })
  });
  assert.equal(voteWakes.length, 1);
  assert.equal(appLayerWakes.length, 1);

  // First client hangs on 30s SELECT 1 probe -> 5s probe timeout force-destroys & reconnects!
  await clock.advanceBy(30_000);
  assert.ok(clients[0].queries.includes('select 1'));
  await clock.advanceBy(5_000);
  assert.equal(clients[0].isStreamDestroyed(), true);
  await clock.advanceBy(3_000);
  assert.equal(clients.length, 2);
  assert.deepEqual(clients[1].queries, [
    `listen ${WORK_WAKE_NOTIFY_CHANNEL}`,
    `listen ${CHAIN_HEAD_NOTIFY_CHANNEL}`
  ]);

  // Clean stop issues UNLISTEN for both channels and closes client.
  await worker.stop();
  assert.ok(clients[1].queries.includes(`unlisten ${WORK_WAKE_NOTIFY_CHANNEL}`));
  assert.ok(clients[1].queries.includes(`unlisten ${CHAIN_HEAD_NOTIFY_CHANNEL}`));
  assert.equal(clients[1].isEnded(), true);
});

test('vote-live-worker refreshes status-in-flight once per block only while viewers are active', async () => {
  const clock = createFakeClock();
  const client = createMockPgClient();
  const refreshes = [];

  const worker = createVoteLiveWorker({
    createClient: async () => client,
    setTimeoutFn: clock.setTimeoutFn,
    clearTimeoutFn: clock.clearTimeoutFn,
    setIntervalFn: clock.setIntervalFn,
    clearIntervalFn: clock.clearIntervalFn,
    voteHandler: { handleWake: () => true, stop: async () => {} },
    appLayerHandler: { handleWake: () => true, stop: async () => {} },
    poolAnalysisRefreshEnabled: false,
    affiliatesRefreshEnabled: false,
    poolDislocationLiveSpotEnabled: false,
    statusInFlightHandlerOptions: {
      now: clock.now,
      viewerWindowMs: 90_000,
      minSpacingMs: 2_000,
      refreshStatusInFlight: async ({ height }) => {
        refreshes.push({ height: height || null, at: clock.now() });
        return {
          ok: true,
          committed: true,
          height: height || 29_060_000,
          revision: `rev-${refreshes.length}`
        };
      }
    },
    log: () => {}
  });

  await worker.start();

  // Idle (no viewer watch yet): chain_head events must trigger 0 upstream refreshes.
  client.emit('notification', {
    channel: CHAIN_HEAD_NOTIFY_CHANNEL,
    payload: JSON.stringify({ height: 29_060_001, time: '2026-12-12T06:00:00Z' })
  });
  await clock.advanceBy(5_000);
  assert.equal(refreshes.length, 0);
  assert.equal(worker.statusInFlightHandler.getState().stats.headsSkippedIdle, 1);

  // Viewer opens tab -> watch wake immediately warms cold state and activates 90s window.
  client.emit('notification', {
    channel: WORK_WAKE_NOTIFY_CHANNEL,
    payload: JSON.stringify({ kind: STATUS_IN_FLIGHT_WAKE_KIND, forceWarm: true })
  });
  await clock.advanceBy(100);
  assert.equal(refreshes.length, 1);

  // New block arrives while viewer is active -> refreshes once per block.
  await clock.advanceBy(6_000);
  client.emit('notification', {
    channel: CHAIN_HEAD_NOTIFY_CHANNEL,
    payload: JSON.stringify({ height: 29_060_002, time: '2026-12-12T06:00:06Z' })
  });
  await clock.advanceBy(100);
  assert.equal(refreshes.length, 2);
  assert.equal(refreshes[1].height, 29_060_002);

  // Rapid burst of blocks within minSpacingMs coalesces to the latest height.
  client.emit('notification', {
    channel: CHAIN_HEAD_NOTIFY_CHANNEL,
    payload: JSON.stringify({ height: 29_060_003, time: '2026-12-12T06:00:07Z' })
  });
  client.emit('notification', {
    channel: CHAIN_HEAD_NOTIFY_CHANNEL,
    payload: JSON.stringify({ height: 29_060_004, time: '2026-12-12T06:00:08Z' })
  });
  await clock.advanceBy(2_500);
  assert.equal(refreshes.length, 3);
  assert.equal(refreshes[2].height, 29_060_004);

  // After 90s without viewer watch heartbeats, chain_head events stop refreshing.
  await clock.advanceBy(95_000);
  client.emit('notification', {
    channel: CHAIN_HEAD_NOTIFY_CHANNEL,
    payload: JSON.stringify({ height: 29_060_020, time: '2026-12-12T06:02:00Z' })
  });
  await clock.advanceBy(5_000);
  assert.equal(refreshes.length, 3);
  assert.equal(worker.statusInFlightHandler.getState().active, false);

  await worker.stop();
});

test('vote-live-worker registers app_layer wake handler by default and runs non-overlapping 30s pool-analysis + 60s pool-dislocation periodic tasks', async () => {
  const clock = createFakeClock();
  const client = createMockPgClient();
  const logs = [];
  const appLayerRefreshes = [];
  const poolAnalysisCalls = [];
  const affiliatesCalls = [];
  const poolDislocationCalls = [];
  let releasePoolAnalysis = null;
  let releasePoolDislocation = null;

  const worker = createVoteLiveWorker({
    createClient: async () => client,
    setTimeoutFn: clock.setTimeoutFn,
    clearTimeoutFn: clock.clearTimeoutFn,
    setIntervalFn: clock.setIntervalFn,
    clearIntervalFn: clock.clearIntervalFn,
    voteHandler: {
      handleWake: () => true,
      stop: async () => {}
    },
    appLayerPool: { query: async () => ({ rows: [] }) },
    appLayerHandlerOptions: {
      now: clock.now,
      refreshAppLayerLiveState: async () => {
        appLayerRefreshes.push(clock.now());
        return {
          ok: true,
          refreshed: true,
          snapshot: { as_of: new Date(clock.now()).toISOString(), model_revision: 'app-rev-1' },
          revision: 'app-rev-1',
          height: 28965800
        };
      },
      refreshRujiraBaseLayerEarnings: async () => ({ ok: true, skipped: true }),
      refreshAppLayerBaseLayerEarningsReadModel: async () => ({ ok: true }),
      notifyModelReady: async () => ({ ok: true, notified: true })
    },
    refreshPoolAnalysisReadModelOnly: async () => {
      const idx = poolAnalysisCalls.length + 1;
      poolAnalysisCalls.push({ idx, at: clock.now() });
      if (idx === 1) {
        return new Promise((resolve) => {
          releasePoolAnalysis = () => resolve({ ok: true, mode: 'read-model-only' });
        });
      }
      if (idx === 2) {
        throw new Error('transient pool-analysis failure');
      }
      return { ok: true, mode: 'read-model-only' };
    },
    refreshAffiliatesReadModelOnly: async () => {
      affiliatesCalls.push({ idx: affiliatesCalls.length + 1, at: clock.now() });
      return { ok: true, mode: 'read-model-only' };
    },
    runPoolDislocationLiveSpot: async () => {
      const idx = poolDislocationCalls.length + 1;
      poolDislocationCalls.push({ idx, at: clock.now() });
      if (idx === 1) {
        return new Promise((resolve) => {
          releasePoolDislocation = () => resolve({ ok: true });
        });
      }
      return { ok: true };
    },
    log: (message) => logs.push(message)
  });

  // Built-in handlersByKind includes both vote and app_layer out of the box.
  assert.equal(worker.handlersByKind.has('vote'), true);
  assert.equal(worker.handlersByKind.has('app_layer'), true);

  await worker.start();

  // Dispatching app_layer wake flows through the wired createAppLayerWakeHandler.
  client.emit('notification', {
    channel: WORK_WAKE_NOTIFY_CHANNEL,
    payload: JSON.stringify({
      kind: 'app_layer',
      height: 28965800,
      balanceDirty: true,
      dirtyCollectors: ['base']
    })
  });
  await clock.advanceBy(3_000);
  assert.equal(appLayerRefreshes.length, 1);

  // At t=30s (remaining 27s): pool-analysis fires once and hangs in flight, affiliates fires once.
  await clock.advanceBy(27_000);
  assert.equal(poolAnalysisCalls.length, 1);
  assert.equal(affiliatesCalls.length, 1);
  assert.equal(poolDislocationCalls.length, 0);

  // Advance another 30s (to t=60s): pool-analysis MUST NOT overlap while #1 is in flight,
  // and pool-dislocation fires its 60s tick!
  await clock.advanceBy(30_000);
  assert.equal(poolAnalysisCalls.length, 1, 'pool-analysis must not overlap while in-flight');
  assert.equal(poolDislocationCalls.length, 1);

  // LISTEN wake dispatch remains completely non-blocked while periodic tasks are in flight.
  assert.equal(worker.dispatchWakePayload({ kind: 'vote', height: 28965801 }), true);

  // Advance another 60s (to t=120s): pool-dislocation MUST NOT overlap while #1 is in flight.
  await clock.advanceBy(60_000);
  assert.equal(poolDislocationCalls.length, 1, 'pool-dislocation must not overlap while in-flight');

  // Release both in-flight tasks; next runs reschedule cleanly after completion.
  releasePoolAnalysis();
  releasePoolDislocation();
  await new Promise((resolve) => setImmediate(resolve));

  // Pool-analysis run #2 throws an error -> caught, logged, and reschedules run #3!
  await clock.advanceBy(30_000);
  assert.equal(poolAnalysisCalls.length, 2);
  assert.equal(worker.getPeriodicState()['pool-analysis-read-model'].errors, 1);
  assert.ok(logs.some((msg) => msg.includes('transient pool-analysis failure')));

  // Advance another 30s -> pool-analysis run #3 and pool-dislocation run #2 succeed.
  await clock.advanceBy(30_000);
  assert.equal(poolAnalysisCalls.length, 3);
  assert.equal(poolDislocationCalls.length, 2);

  // Stop clears all timers so advancing clock fires nothing further.
  const affiliatesBeforeStop = affiliatesCalls.length;
  assert.ok(affiliatesBeforeStop >= 4);
  await worker.stop();
  await clock.advanceBy(180_000);
  assert.equal(poolAnalysisCalls.length, 3);
  assert.equal(affiliatesCalls.length, affiliatesBeforeStop);
  assert.equal(poolDislocationCalls.length, 2);
});

test('vote-live-worker gates periodic timers on liveModelHintsEnabled and poolDislocationLiveSpotEnabled', async () => {
  const clock = createFakeClock();
  let poolAnalysisRuns = 0;
  let affiliatesRuns = 0;
  let poolDislocationRuns = 0;

  const hintsDisabledWorker = createVoteLiveWorker({
    createClient: async () => createMockPgClient(),
    setTimeoutFn: clock.setTimeoutFn,
    clearTimeoutFn: clock.clearTimeoutFn,
    setIntervalFn: clock.setIntervalFn,
    clearIntervalFn: clock.clearIntervalFn,
    liveModelHintsEnabled: false,
    refreshPoolAnalysisReadModelOnly: async () => { poolAnalysisRuns += 1; },
    refreshAffiliatesReadModelOnly: async () => { affiliatesRuns += 1; },
    runPoolDislocationLiveSpot: async () => { poolDislocationRuns += 1; },
    log: () => {}
  });
  await hintsDisabledWorker.start();
  await clock.advanceBy(120_000);
  assert.equal(poolAnalysisRuns, 0);
  assert.equal(affiliatesRuns, 0);
  assert.equal(poolDislocationRuns, 0);
  await hintsDisabledWorker.stop();

  const spotDisabledWorker = createVoteLiveWorker({
    createClient: async () => createMockPgClient(),
    setTimeoutFn: clock.setTimeoutFn,
    clearTimeoutFn: clock.clearTimeoutFn,
    setIntervalFn: clock.setIntervalFn,
    clearIntervalFn: clock.clearIntervalFn,
    liveModelHintsEnabled: true,
    poolDislocationLiveSpotEnabled: false,
    refreshPoolAnalysisReadModelOnly: async () => { poolAnalysisRuns += 1; },
    refreshAffiliatesReadModelOnly: async () => { affiliatesRuns += 1; },
    runPoolDislocationLiveSpot: async () => { poolDislocationRuns += 1; },
    log: () => {}
  });
  await spotDisabledWorker.start();
  await clock.advanceBy(60_000);
  assert.equal(poolAnalysisRuns, 2);
  assert.equal(affiliatesRuns, 2);
  assert.equal(poolDislocationRuns, 0);
  await spotDisabledWorker.stop();
});

test('vote-live-worker wires status_churn_watch + chain_head with zero idle load, 60s overdue probes, instant churn-event wakes, and viewer-gated active per-block refreshes', async () => {
  const clock = createFakeClock();
  const client = createMockPgClient();
  const refreshes = [];
  let simulatedActive = false;
  let simulatedNextChurn = 29_081_000;
  let simulatedHalted = false;

  const worker = createVoteLiveWorker({
    createClient: async () => client,
    setTimeoutFn: clock.setTimeoutFn,
    clearTimeoutFn: clock.clearTimeoutFn,
    setIntervalFn: clock.setIntervalFn,
    clearIntervalFn: clock.clearIntervalFn,
    voteHandler: { handleWake: () => true, stop: async () => {} },
    appLayerHandler: { handleWake: () => true, stop: async () => {} },
    statusInFlightEnabled: false,
    poolAnalysisRefreshEnabled: false,
    affiliatesRefreshEnabled: false,
    poolDislocationLiveSpotEnabled: false,
    statusChurnHandlerOptions: {
      now: clock.now,
      initialChurnActive: false,
      initialNextChurnHeight: simulatedNextChurn,
      initialHaltChurning: false,
      viewerWindowMs: 90_000,
      minSpacingMs: 2_000,
      overdueProbeIntervalMs: 60_000,
      refreshStatusChurn: async ({ height, churnEvent, eventKinds }) => {
        refreshes.push({ height: height || null, churnEvent: Boolean(churnEvent), eventKinds: eventKinds || [], at: clock.now() });
        return {
          ok: true,
          committed: true,
          height: height || 29_080_500,
          active: simulatedActive,
          stage: simulatedActive ? 'KEYGEN' : 'IDLE',
          nextChurnHeight: simulatedNextChurn,
          haltChurning: simulatedHalted,
          revision: `churn-rev-${refreshes.length}`
        };
      }
    },
    log: () => {}
  });

  assert.equal(worker.handlersByKind.has(STATUS_CHURN_WAKE_KIND), true);
  await worker.start();

  // 1) IDLE before nextChurnHeight -> skips every head with 0 refreshes!
  client.emit('notification', {
    channel: CHAIN_HEAD_NOTIFY_CHANNEL,
    payload: JSON.stringify({ height: 29_080_999, time: '2026-12-13T13:00:00Z' })
  });
  await clock.advanceBy(5_000);
  assert.equal(refreshes.length, 0);
  assert.equal(worker.statusChurnHandler.getState().stats.headsSkippedIdle, 1);

  // 2) Overdue & unhalted (height >= nextChurnHeight) -> runs safety-net probe at most once per 60s
  client.emit('notification', {
    channel: CHAIN_HEAD_NOTIFY_CHANNEL,
    payload: JSON.stringify({ height: 29_081_000, time: '2026-12-13T13:00:06Z' })
  });
  await clock.advanceBy(100);
  assert.equal(refreshes.length, 1);
  assert.equal(worker.statusChurnHandler.getState().stats.overdueProbes, 1);

  // Next block 6s later must NOT probe again inside 60s window
  await clock.advanceBy(6_000);
  client.emit('notification', {
    channel: CHAIN_HEAD_NOTIFY_CHANNEL,
    payload: JSON.stringify({ height: 29_081_001, time: '2026-12-13T13:00:12Z' })
  });
  await clock.advanceBy(5_000);
  assert.equal(refreshes.length, 1);

  // 3) Listener emits churn lifecycle event -> wakes IMMEDIATELY even with 0 viewers and activates churn state!
  simulatedActive = true;
  client.emit('notification', {
    channel: WORK_WAKE_NOTIFY_CHANNEL,
    payload: JSON.stringify({
      kind: STATUS_CHURN_WAKE_KIND,
      height: 29_081_002,
      forceWarm: true,
      churnEvent: true,
      eventKinds: ['tss_keygen_success']
    })
  });
  await clock.advanceBy(100);
  assert.equal(refreshes.length, 2);
  assert.equal(refreshes[1].churnEvent, true);
  assert.deepEqual(refreshes[1].eventKinds, ['tss_keygen_success']);
  assert.equal(worker.statusChurnHandler.getState().churnActive, true);

  // Active churn with 0 viewers -> head skips until a viewer connects
  await clock.advanceBy(6_000);
  client.emit('notification', {
    channel: CHAIN_HEAD_NOTIFY_CHANNEL,
    payload: JSON.stringify({ height: 29_081_003, time: '2026-12-13T13:00:24Z' })
  });
  await clock.advanceBy(5_000);
  assert.equal(refreshes.length, 2);

  // 4) Viewer heartbeat opens 90s window -> per-block head triggers coalesced refresh!
  client.emit('notification', {
    channel: WORK_WAKE_NOTIFY_CHANNEL,
    payload: JSON.stringify({ kind: STATUS_CHURN_WAKE_KIND, forceWarm: false })
  });
  await clock.advanceBy(2_500);
  const afterViewerWarm = refreshes.length;
  await clock.advanceBy(6_000);
  client.emit('notification', {
    channel: CHAIN_HEAD_NOTIFY_CHANNEL,
    payload: JSON.stringify({ height: 29_081_004, time: '2026-12-13T13:00:36Z' })
  });
  await clock.advanceBy(100);
  assert.equal(refreshes.length, afterViewerWarm + 1);
  assert.equal(refreshes.at(-1).height, 29_081_004);

  // After 90s idle viewer window expires, chain_head stops refreshing again
  await clock.advanceBy(95_000);
  client.emit('notification', {
    channel: CHAIN_HEAD_NOTIFY_CHANNEL,
    payload: JSON.stringify({ height: 29_081_020, time: '2026-12-13T13:02:15Z' })
  });
  await clock.advanceBy(5_000);
  assert.equal(refreshes.length, afterViewerWarm + 1);
  assert.equal(worker.statusChurnHandler.getState().viewerActive, false);

  await worker.stop();
});

test('status-in-flight and status-churn handlers apply error backoff and pace MIGRATING refreshes', async () => {
  const clock = createFakeClock();
  const client = createMockPgClient();
  let inFlightCalls = 0;
  let inFlightShouldFail = true;
  let churnCalls = 0;

  const worker = createVoteLiveWorker({
    createClient: async () => client,
    setTimeoutFn: clock.setTimeoutFn,
    clearTimeoutFn: clock.clearTimeoutFn,
    setIntervalFn: clock.setIntervalFn,
    clearIntervalFn: clock.clearIntervalFn,
    voteHandler: { handleWake: () => true, stop: async () => {} },
    appLayerHandler: { handleWake: () => true, stop: async () => {} },
    poolAnalysisRefreshEnabled: false,
    affiliatesRefreshEnabled: false,
    poolDislocationLiveSpotEnabled: false,
    statusInFlightHandlerOptions: {
      now: clock.now,
      minSpacingMs: 4_500,
      errorBackoffBaseMs: 15_000,
      errorBackoffMaxMs: 60_000,
      refreshStatusInFlight: async ({ height }) => {
        inFlightCalls += 1;
        if (inFlightShouldFail) throw new Error('providers cooling down');
        return { ok: true, committed: true, height: height || 29_085_000 };
      }
    },
    statusChurnHandlerOptions: {
      now: clock.now,
      initialChurnActive: true,
      initialChurnStage: 'MIGRATING',
      minSpacingMs: 4_500,
      migratingMinSpacingMs: 15_000,
      refreshStatusChurn: async ({ height }) => {
        churnCalls += 1;
        return { ok: true, committed: true, height: height || 29_085_000, active: true, stage: 'MIGRATING' };
      }
    },
    log: () => {}
  });

  await worker.start();

  // Warm both handlers via viewer wakes.
  client.emit('notification', {
    channel: WORK_WAKE_NOTIFY_CHANNEL,
    payload: JSON.stringify({ kind: STATUS_IN_FLIGHT_WAKE_KIND, forceWarm: true })
  });
  client.emit('notification', {
    channel: WORK_WAKE_NOTIFY_CHANNEL,
    payload: JSON.stringify({ kind: STATUS_CHURN_WAKE_KIND, forceWarm: true })
  });
  await clock.advanceBy(100);
  assert.equal(inFlightCalls, 1);
  assert.equal(churnCalls, 1);

  // Next block 6s later: in-flight is backed off for 15s after error; churn is paced to 15s in MIGRATING.
  await clock.advanceBy(6_000);
  client.emit('notification', {
    channel: CHAIN_HEAD_NOTIFY_CHANNEL,
    payload: JSON.stringify({ height: 29_085_001 })
  });
  await clock.advanceBy(5_000); // total 11s since first call (< 15s)
  assert.equal(inFlightCalls, 1, 'error backoff prevents hammering every block');
  assert.equal(churnCalls, 1, 'MIGRATING paces refreshes to migratingMinSpacingMs');

  // At 15s+ mark, both flush cleanly and in-flight recovers.
  inFlightShouldFail = false;
  await clock.advanceBy(5_000); // total 16s
  assert.equal(inFlightCalls, 2);
  assert.equal(churnCalls, 2);

  await worker.stop();
});

test('vote-live-worker stop executes unlisten queries sequentially without overlapping an active probe', async () => {
  const clock = createFakeClock();
  let active = 0;
  let maxActive = 0;
  let releaseProbe = null;
  const queries = [];
  const baseClient = createMockPgClient();
  const client = Object.assign(baseClient, {
    async query(sql) {
      active += 1;
      maxActive = Math.max(maxActive, active);
      queries.push(sql);
      try {
        if (sql === 'select 1') {
          await new Promise((resolve) => {
            releaseProbe = resolve;
          });
        } else {
          await new Promise((resolve) => setTimeout(resolve, 5));
        }
        return { rows: [] };
      } finally {
        active -= 1;
      }
    }
  });

  const worker = createVoteLiveWorker({
    createClient: async () => client,
    setTimeoutFn: clock.setTimeoutFn,
    clearTimeoutFn: clock.clearTimeoutFn,
    setIntervalFn: clock.setIntervalFn,
    clearIntervalFn: clock.clearIntervalFn,
    voteHandler: { handleWake: () => true, stop: async () => {} },
    appLayerHandler: { handleWake: () => true, stop: async () => {} },
    poolAnalysisRefreshEnabled: false,
    affiliatesRefreshEnabled: false,
    poolDislocationLiveSpotEnabled: false,
    log: () => {}
  });

  await worker.start();
  const probePromise = worker.probeSession();
  await Promise.resolve();
  assert.ok(releaseProbe, 'select 1 probe should be in flight');

  const stopPromise = worker.stop();
  await Promise.resolve();
  assert.equal(maxActive, 1, 'stop must wait for in-flight probe before unlisten');

  releaseProbe();
  await Promise.all([probePromise, stopPromise]);

  assert.equal(maxActive, 1, 'vote-live-worker LISTEN client must never execute overlapping queries');
  assert.deepEqual(queries.slice(-3), [
    'select 1',
    `unlisten ${WORK_WAKE_NOTIFY_CHANNEL}`,
    `unlisten ${CHAIN_HEAD_NOTIFY_CHANNEL}`
  ]);
});

test('vote-live handler schedules one bounded follow-up verify when a protocol set_mimir wake reads stale unchanged mimir', async () => {
  const clock = createFakeClock();
  const coreCalls = [];
  let statusCalls = 0;

  const handler = createVoteLiveHandler({
    now: clock.now,
    setTimeoutFn: clock.setTimeoutFn,
    clearTimeoutFn: clock.clearTimeoutFn,
    mimirVerifyDelayMs: 12_000,
    notifyClient: { query: async () => ({ rows: [] }) },
    refreshThorNodeCoreFields: async ({ forceFields, minimumHeight }) => {
      const attempt = coreCalls.length + 1;
      coreCalls.push({ attempt, fields: [...forceFields].sort(), minimumHeight });
      // Attempt 1 hits a lagging replica (HALTSIGNINGBTC unchanged);
      // Attempt 2 (verify at height + 1) observes HALTSIGNINGBTC changed.
      const changedMimirKeys = attempt === 1 ? [] : ['HALTSIGNINGBTC'];
      return {
        ok: true,
        skipped: false,
        committed: true,
        revision: `rev-${attempt}`,
        height: minimumHeight,
        observedSourceHeight: minimumHeight,
        refreshedFields: [...forceFields],
        reusedFields: [],
        failedFields: [],
        changedMimirKeys
      };
    },
    runNodeVotesSummary: async () => ({
      ok: true,
      committed: true,
      revision: `sum-${clock.now()}`,
      model: {
        generatedAt: new Date(clock.now()).toISOString(),
        publishedAt: new Date(clock.now()).toISOString(),
        payload: { stats: { latest_height: 29110395, total_vote_events: 100 } }
      }
    }),
    runStatusLiveScheduler: async () => {
      statusCalls += 1;
      return {
        ok: true,
        runId: `st-${statusCalls}`,
        model: {
          generatedAt: new Date(clock.now()).toISOString(),
          publishedAt: new Date(clock.now()).toISOString()
        }
      };
    },
    notifyModelReady: async () => ({ ok: true, notified: true })
  });

  handler.handleWake({
    kind: 'vote',
    height: 29110394,
    keys: ['HALTSIGNINGBTC'],
    eventKinds: ['set_mimir'],
    mimirChanged: true,
    statusHaltChanged: true
  });

  // Initial debounced flush at 1.5s hits the lagging replica.
  await clock.advanceBy(2_000);
  assert.equal(coreCalls.length, 1);
  assert.equal(coreCalls[0].minimumHeight, 29110394);
  assert.deepEqual(coreCalls[0].fields, ['inbound_addresses', 'lastblock', 'mimir', 'node_mimirs']);
  assert.equal(handler.getState().stats.mimirVerifyScheduled, 1);

  // 12s after the first flush, the bounded one-shot verify runs at height + 1 with minimal fields.
  await clock.advanceBy(13_000);
  assert.equal(coreCalls.length, 2);
  assert.equal(coreCalls[1].minimumHeight, 29110395);
  assert.deepEqual(coreCalls[1].fields, ['inbound_addresses', 'lastblock', 'mimir']);
  assert.equal(statusCalls, 2);

  // No further retries after the one-shot verify.
  await clock.advanceBy(30_000);
  assert.equal(coreCalls.length, 2);
  assert.equal(handler.getState().stats.mimirVerifyScheduled, 1);

  // When a protocol wake already sees the changed key on the first fetch, no verify is scheduled.
  handler.handleWake({
    kind: 'vote',
    height: 29110420,
    keys: ['HALTSIGNINGBTC'],
    eventKinds: ['set_mimir'],
    mimirChanged: true,
    statusHaltChanged: true
  });
  await clock.advanceBy(20_000);
  assert.equal(coreCalls.length, 3);
  assert.equal(handler.getState().stats.mimirVerifyScheduled, 1);

  await handler.stop();
});

test('vote-live handler never loops verify on truly unchanged values and skips verify for individual set_node_mimir votes', async () => {
  const clock = createFakeClock();
  const coreCalls = [];

  const handler = createVoteLiveHandler({
    now: clock.now,
    setTimeoutFn: clock.setTimeoutFn,
    clearTimeoutFn: clock.clearTimeoutFn,
    mimirVerifyDelayMs: 12_000,
    notifyClient: { query: async () => ({ rows: [] }) },
    refreshThorNodeCoreFields: async ({ forceFields, minimumHeight }) => {
      coreCalls.push({ fields: [...forceFields].sort(), minimumHeight });
      return {
        ok: true,
        skipped: false,
        committed: true,
        revision: `rev-${coreCalls.length}`,
        height: minimumHeight,
        observedSourceHeight: minimumHeight,
        refreshedFields: [...forceFields],
        reusedFields: [],
        failedFields: [],
        changedMimirKeys: []
      };
    },
    runNodeVotesSummary: async () => ({ ok: true, committed: false, skipped: true }),
    runStatusLiveScheduler: async () => ({ ok: true, skipped: true }),
    notifyModelReady: async () => ({ ok: true, notified: true })
  });

  // Individual validator vote on a halt key (set_node_mimir, no quorum set_mimir) must NOT trigger verify.
  handler.handleWake({
    kind: 'vote',
    height: 29110500,
    keys: ['HALTBTCTRADING'],
    eventKinds: ['set_node_mimir'],
    mimirChanged: true,
    statusHaltChanged: false
  });
  await clock.advanceBy(30_000);
  assert.equal(coreCalls.length, 1);
  assert.equal(handler.getState().stats.mimirVerifyScheduled, 0);

  // Protocol set_mimir where value stays identical even on verify must run at most 1 follow-up verify.
  handler.handleWake({
    kind: 'vote',
    height: 29110510,
    keys: ['HALTSIGNINGBTC'],
    eventKinds: ['set_mimir'],
    mimirChanged: true,
    statusHaltChanged: true
  });
  await clock.advanceBy(60_000);
  assert.equal(coreCalls.length, 3);
  assert.equal(coreCalls[2].minimumHeight, 29110511);
  assert.equal(handler.getState().stats.mimirVerifyScheduled, 1);

  await handler.stop();
});

test('vote-live handler verifies expectedMimirValues on rapid A->B->A flips and schedules one-shot safety verify when mimir is stale-rejected', async () => {
  const clock = createFakeClock();
  const coreCalls = [];
  const logs = [];
  let scenario = 'rapid-flip';

  const handler = createVoteLiveHandler({
    now: clock.now,
    setTimeoutFn: clock.setTimeoutFn,
    clearTimeoutFn: clock.clearTimeoutFn,
    mimirVerifyDelayMs: 35_000,
    notifyClient: { query: async () => ({ rows: [] }) },
    log: (msg) => logs.push(msg),
    refreshThorNodeCoreFields: async ({ forceFields, minimumHeight }) => {
      const attempt = coreCalls.length + 1;
      coreCalls.push({ attempt, scenario, fields: [...forceFields].sort(), minimumHeight });
      if (scenario === 'rapid-flip') {
        // Attempt 1 sees changedMimirKeys=['HALTSIGNINGBTC'], YET its value is stale '1'
        // from an earlier 0->1 flip while the wake committed expectedMimirValues={HALTSIGNINGBTC:'0'}!
        const value = attempt === 1 ? 1 : 0;
        return {
          ok: true,
          skipped: false,
          committed: true,
          revision: `rev-${attempt}`,
          height: minimumHeight,
          observedSourceHeight: minimumHeight,
          refreshedFields: [...forceFields],
          reusedFields: [],
          failedFields: [],
          staleRejectedFields: [],
          changedMimirKeys: ['HALTSIGNINGBTC'],
          mimir: { HALTSIGNINGBTC: value }
        };
      }
      if (scenario === 'already-fresh') {
        return {
          ok: true,
          skipped: false,
          committed: true,
          revision: `rev-${attempt}`,
          height: minimumHeight,
          observedSourceHeight: minimumHeight,
          refreshedFields: [...forceFields],
          reusedFields: [],
          failedFields: [],
          staleRejectedFields: [],
          changedMimirKeys: ['HALTSIGNINGBTC'],
          mimir: { HALTSIGNINGBTC: 0 }
        };
      }
      // scenario === 'stale-rejected': both primary and fallback lag on mimir!
      return {
        ok: true,
        skipped: false,
        committed: true,
        revision: `rev-${attempt}`,
        height: minimumHeight,
        observedSourceHeight: minimumHeight,
        refreshedFields: ['lastblock'],
        reusedFields: ['mimir'],
        failedFields: ['mimir'],
        staleRejectedFields: ['mimir'],
        changedMimirKeys: null,
        mimir: null
      };
    },
    runNodeVotesSummary: async () => ({ ok: true, committed: false, skipped: true }),
    runStatusLiveScheduler: async () => ({ ok: true, skipped: true }),
    notifyModelReady: async () => ({ ok: true, notified: true })
  });

  // 1. Rapid 0->1->0 flip: changedMimirKeys is non-empty, yet value=1 !== expected '0' -> verify MUST run!
  handler.handleWake({
    kind: 'vote',
    height: 29124578,
    keys: ['HALTSIGNINGBTC'],
    eventKinds: ['set_mimir'],
    expectedMimirValues: { HALTSIGNINGBTC: '0' },
    mimirChanged: true,
    statusHaltChanged: true
  });
  await clock.advanceBy(2_000);
  assert.equal(coreCalls.length, 1);
  assert.equal(handler.getState().stats.mimirVerifyScheduled, 1);
  assert.ok(logs.some((line) => /scheduled mimir verify/i.test(line)));

  // 35s later, verify reconciles HALTSIGNINGBTC=0 at height + 1.
  await clock.advanceBy(36_000);
  assert.equal(coreCalls.length, 2);
  assert.equal(coreCalls[1].minimumHeight, 29124579);

  // 2. When initial fetch already matches expectedMimirValues, zero verify is scheduled.
  scenario = 'already-fresh';
  handler.handleWake({
    kind: 'vote',
    height: 29124600,
    keys: ['HALTSIGNINGBTC'],
    eventKinds: ['set_mimir'],
    expectedMimirValues: { HALTSIGNINGBTC: '0' },
    mimirChanged: true,
    statusHaltChanged: true
  });
  await clock.advanceBy(45_000);
  assert.equal(coreCalls.length, 3);
  assert.equal(handler.getState().stats.mimirVerifyScheduled, 1);

  // 3. When mimir is stale-rejected on both primary & fallback, schedule ONE bounded safety-net verify (no loop).
  scenario = 'stale-rejected';
  handler.handleWake({
    kind: 'vote',
    height: 29124700,
    keys: ['HALTSIGNINGBTC'],
    eventKinds: ['set_mimir'],
    expectedMimirValues: { HALTSIGNINGBTC: '0' },
    mimirChanged: true,
    statusHaltChanged: true
  });
  await clock.advanceBy(2_000);
  assert.equal(coreCalls.length, 4);
  assert.equal(handler.getState().stats.mimirVerifyScheduled, 2);

  await clock.advanceBy(90_000);
  assert.equal(coreCalls.length, 5, 'stale-rejected verify must fire once at 35s and never loop');
  assert.equal(coreCalls[4].minimumHeight, 29124701);
  assert.equal(handler.getState().stats.mimirVerifyScheduled, 2);

  await handler.stop();
});
