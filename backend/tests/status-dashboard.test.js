import assert from 'node:assert/strict';
import test from 'node:test';

import {
  handleStatusChurn,
  resetStatusChurnWatchThrottle
} from '../src/handlers/status-churn.js';
import { handleStatusDashboard } from '../src/handlers/status-dashboard.js';
import {
  handleStatusInFlight,
  resetStatusInFlightWatchThrottle
} from '../src/handlers/status-in-flight.js';
import { handleStatusLive } from '../src/handlers/status-live.js';
import { buildStatusDashboardSnapshot } from '../src/jobs/status-dashboard-scheduler.js';
import { buildStatusLiveSnapshot, runStatusLiveScheduler } from '../src/jobs/status-live-scheduler.js';
import {
  STATUS_CHURN_MODEL_KEY,
  STATUS_CHURN_WAKE_KIND,
  buildStatusChurnSnapshot,
  resetStatusChurnCreditCaches,
  runStatusChurnRefresh
} from '../src/shared/status-churn.js';
import {
  STATUS_IN_FLIGHT_MODEL_KEY,
  STATUS_IN_FLIGHT_WAKE_KIND,
  buildStatusInFlightSnapshot,
  resolveCompletedStreamingSwaps,
  runStatusInFlightRefresh
} from '../src/shared/status-in-flight.js';
import { buildStatusDashboardReadModel, buildStatusNetworkReadModel } from '../../shared/status/model.js';

function sources() {
  return {
    networkSnapshot: {
      inbound_addresses: [
        { chain: 'BTC' },
        { chain: 'ETH', chain_trading_paused: true, chain_lp_actions_paused: true }
      ],
      nodes: [
        {
          node_address: 'thor1activea',
          status: 'Active',
          version: '3.8.0',
          status_since: 900,
          observe_chains: [
            { chain: 'BTC', height: 100 },
            { chain: 'ETH', height: 200 }
          ]
        },
        {
          node_address: 'thor1activeb',
          status: 'Active',
          version: '3.8.0',
          status_since: 901,
          observe_chains: [
            { chain: 'BTC', height: 96 },
            { chain: 'ETH', height: 198 }
          ]
        },
        {
          node_address: 'thor1standby',
          status: 'Standby',
          version: '3.7.0',
          status_since: 800,
          observe_chains: [
            { chain: 'BTC', height: 1_000 },
            { chain: 'ETH', height: 1_000 }
          ]
        }
      ],
      bifrost_scanners: [
        {
          node_address: 'thor1activea',
          scanner: {
            BTC: { chain_height: 100, scanner_height_diff: 0 },
            ETH: { chain_height: 200, scanner_height_diff: 0 }
          }
        },
        {
          node_address: 'thor1activeb',
          scanner: {
            BTC: { chain_height: 100, scanner_height_diff: 4 },
            ETH: { chain_height: 200, scanner_height_diff: 2 }
          }
        },
        {
          node_address: 'thor1standby',
          scanner: {
            BTC: { chain_height: 1_000, scanner_height_diff: 900 },
            ETH: { chain_height: 1_000, scanner_height_diff: 800 }
          }
        }
      ],
      mimir: { HALTCHURNING: 0 },
      lastblock: [
        { chain: 'BTC', thorchain: 1000, last_observed_in: 50, last_signed_out: 49 },
        { chain: 'ETH', thorchain: 1000, last_observed_in: 60, last_signed_out: 58 }
      ],
      churns: [{ height: 900, date: 1_721_304_000_000_000_000 }],
      as_of: '2026-07-18T12:00:00Z',
      source: { live: 'thornode', churns: 'midgard' },
      partial: false,
      stale: false
    },
    voteDashboard: {
      as_of: '2026-07-18T12:00:01Z',
      stats: { latest_vote_at: '2026-07-18T11:55:00Z' },
      by_vote: [
        {
          mimir_key: 'MAXSYNTHPERPOOLDEPTH',
          mimir_category: 'economic',
          leader_value: '5000',
          leader_count: 64,
          consensus_threshold: 64,
          consensus_ready: true,
          latest_vote_at: '2026-07-18T11:55:00Z',
          latest_height: 999,
          effective_history: [{
            effective_value: '5000',
            block_time: '2026-07-18T11:55:00Z',
            height: 999,
            tx_id: 'DEF'
          }]
        },
        {
          mimir_key: 'HALTBTCTRADING',
          mimir_category: 'operational',
          effective_history: [{
            effective_value: '0',
            block_time: '2026-07-18T11:50:00Z',
            height: 995,
            tx_id: 'ABC'
          }]
        }
      ],
      backend: {
        backfill: { status: 'success' },
        ws_listener: { status: 'running' }
      }
    },
    stuckDashboard: {
      scanned_at: '2026-07-18T12:00:02Z',
      height: 1000,
      count: 1,
      transactions: [{
        tx_id: 'TX1',
        stage: 'outbound_signing',
        stage_label: 'Outbound signing',
        chain: 'BTC',
        asset: 'BTC.BTC',
        asset_ticker: 'BTC',
        amount: '100000000',
        destination: 'bc1destination',
        scheduled_height: 500,
        overdue_blocks: 500,
        completed_outbounds: 0,
        raw_provider_field_that_must_not_leak: 'large'
      }],
      halted_count: 1,
      halted_transactions: [{
        tx_id: 'TX-HALTED',
        stage: 'outbound_signing',
        stage_label: 'Outbound signing',
        chain: 'GAIA',
        asset: 'GAIA.ATOM',
        asset_ticker: 'ATOM',
        amount: '200000000',
        destination: 'cosmos1destination',
        scheduled_height: 400,
        overdue_blocks: 600,
        completed_outbounds: 0,
        exclusion_reason: 'active_signing_halt',
        raw_provider_field_that_must_not_leak: 'large'
      }],
      partial: false,
      failed_lookups: 0
    },
    blockProduction: {
      window_hours: 24,
      live_interval_minutes: 5,
      as_of: '2026-07-18T12:00:00Z',
      source: 'thorchain-rpc-block-headers',
      points: [{
        time: '2026-07-18T12:00:00Z',
        height: 1000,
        seconds_per_block: 6.1254,
        block_count: 49,
        source: 'status-live'
      }]
    }
  };
}

test('status dashboard read model compacts network, governance, updates, and stuck rows', () => {
  const payload = buildStatusDashboardReadModel({
    ...sources(),
    generatedAt: '2026-07-18T12:00:03Z'
  });
  assert.equal(payload.network.height, 1000);
  assert.equal(payload.network.active_node_count, 2);
  assert.equal(payload.network.majority_version, '3.8.0');
  assert.equal(payload.network.summary.label, 'Degraded');
  assert.equal(payload.chains.length, 2);
  assert.deepEqual(payload.chains.map((chain) => ({
    chain: chain.chain,
    tipHeight: chain.tipHeight,
    avgBlocksBehindTip: chain.avgBlocksBehindTip,
    reportingValidators: chain.reportingValidators
  })), [
    { chain: 'BTC', tipHeight: 100, avgBlocksBehindTip: 2, reportingValidators: 2 },
    { chain: 'ETH', tipHeight: 200, avgBlocksBehindTip: 1, reportingValidators: 2 }
  ]);
  assert.equal(payload.block_production.points.length, 1);
  assert.equal(payload.block_production.points[0].seconds_per_block, 6.125);
  assert.equal(payload.votes.governance.length, 1);
  assert.equal(payload.votes.status_updates[0].description, 'MAXSYNTHPERPOOLDEPTH set to 5000');
  assert.equal(payload.votes.status_updates[1].description, 'BTC trading resumed');
  assert.equal(payload.stuck_transactions.count, 1);
  assert.equal(payload.stuck_transactions.transactions[0].raw_provider_field_that_must_not_leak, undefined);
  assert.equal(payload.stuck_transactions.halted_count, 1);
  assert.equal(payload.stuck_transactions.halted_transactions.length, 1);
  assert.equal(payload.stuck_transactions.halted_transactions[0].exclusion_reason, 'active_signing_halt');
  assert.equal(payload.stuck_transactions.halted_transactions[0].raw_provider_field_that_must_not_leak, undefined);
  assert.ok(Buffer.byteLength(JSON.stringify(payload)) < 25_000);
});

test('status dashboard preserves the full 24-hour chart window within its payload budget', () => {
  const fixture = sources();
  const startMs = Date.parse('2026-07-17T12:00:00Z');
  fixture.blockProduction.points = Array.from({ length: 289 }, (_, index) => ({
    time: new Date(startMs + (index * 5 * 60_000)).toISOString(),
    height: 1_000 + (index * 50),
    seconds_per_block: 5.8 + ((index % 12) / 10),
    block_count: 50,
    source: 'status-live'
  }));
  fixture.blockProduction.as_of = fixture.blockProduction.points.at(-1).time;

  const payload = buildStatusDashboardReadModel({
    ...fixture,
    generatedAt: '2026-07-18T12:00:03Z'
  });

  assert.ok(payload.block_production.points.length <= 150);
  assert.equal(payload.block_production.points[0].time, '2026-07-17T12:00:00.000Z');
  assert.equal(payload.block_production.points.at(-1).time, '2026-07-18T12:00:00.000Z');
  assert.ok(Buffer.byteLength(JSON.stringify(payload)) < 25_000);
});

test('status dashboard snapshot loads all source lanes concurrently into one payload', async () => {
  const fixture = sources();
  const snapshot = await buildStatusDashboardSnapshot({
    generatedAt: '2026-07-18T12:00:03Z',
    loadLiveNetwork: async () => buildStatusNetworkReadModel({
      networkSnapshot: fixture.networkSnapshot,
      generatedAt: '2026-07-18T12:00:03Z'
    }),
    loadVoteDashboard: async () => fixture.voteDashboard,
    loadStuckDashboard: async () => fixture.stuckDashboard,
    loadBlockProductionHistory: async () => fixture.blockProduction
  });
  assert.equal(snapshot.payload.votes.governance.length, 1);
  assert.equal(snapshot.payload.stuck_transactions.transactions.length, 1);
  assert.equal(snapshot.sourceUpdatedAt, '2026-07-18T12:00:02.000Z');
  assert.deepEqual(snapshot.stats, {
    chains: 2,
    active_nodes: 2,
    governance_votes: 1,
    status_updates: 2,
    stuck_transactions: 1,
    block_production_points: 1,
    partial: false
  });
});

test('status snapshot does not republish stale node votes as a fresh lane', async () => {
  const fixture = sources();
  fixture.voteDashboard.read_model = {
    stale: true,
    fresh_until: '2026-07-18T11:59:00Z'
  };
  const snapshot = await buildStatusDashboardSnapshot({
    generatedAt: '2026-07-18T12:00:03Z',
    loadLiveNetwork: async () => buildStatusNetworkReadModel({
      networkSnapshot: fixture.networkSnapshot,
      generatedAt: '2026-07-18T12:00:03Z'
    }),
    loadVoteDashboard: async () => fixture.voteDashboard,
    loadStuckDashboard: async () => fixture.stuckDashboard,
    loadBlockProductionHistory: async () => fixture.blockProduction
  });

  assert.equal(snapshot.payload.partial, true);
  assert.equal(snapshot.payload.stale, true);
  assert.equal(snapshot.payload.votes.source_status.stale, true);
  assert.match(snapshot.payload.warnings.join(' '), /node-vote read model is stale/i);
});

test('status public handler is DB-only, exposes stale state, and honors If-None-Match', async () => {
  const payload = buildStatusDashboardReadModel({
    ...sources(),
    generatedAt: '2026-07-18T12:00:03Z'
  });
  const model = {
    key: 'status-dashboard:v1',
    schemaVersion: 2,
    payload,
    etag: '"stored"',
    generatedAt: '2026-07-18T12:00:03.000Z',
    sourceUpdatedAt: '2026-07-18T12:00:02.000Z',
    freshUntil: '2026-07-18T12:01:18.000Z',
    publishedAt: '2026-07-18T12:00:04.000Z',
    stale: true
  };
  let reads = 0;
  const first = await handleStatusDashboard({ headers: {} }, null, {
    getReadModel: async () => { reads += 1; return model; }
  });
  assert.equal(reads, 1);
  assert.equal(first.status, 200);
  assert.equal(first.body.stale, true);
  assert.equal(first.headers['X-Boone-Read-Model-Stale'], '1');
  const conditional = await handleStatusDashboard({
    headers: { 'if-none-match': first.headers.ETag }
  }, null, {
    getReadModel: async () => model
  });
  assert.equal(conditional.status, 304);
  assert.equal(conditional.body, null);
});

test('status handler returns 503 without priming instead of contacting providers', async () => {
  const response = await handleStatusDashboard({ headers: {} }, null, {
    getReadModel: async () => null
  });
  assert.equal(response.status, 503);
  assert.equal(response.headers['Retry-After'], '30');
});

test('live status snapshot excludes heavy dashboard lanes', async () => {
  const snapshot = await buildStatusLiveSnapshot({
    generatedAt: '2026-07-18T12:00:03Z',
    loadNetworkSnapshot: async () => sources().networkSnapshot
  });

  assert.equal(snapshot.payload.network.height, 1000);
  assert.equal(snapshot.payload.chains.length, 2);
  assert.equal(snapshot.payload.block_production, undefined);
  assert.equal(snapshot.payload.votes, undefined);
  assert.equal(snapshot.payload.stuck_transactions, undefined);
  assert.deepEqual(snapshot.stats, {
    chains: 2,
    active_nodes: 2,
    height: 1000,
    partial: false
  });
  assert.deepEqual(snapshot.payload.network.consensus, {
    state: 'unknown',
    signing_blocks: null,
    last_block_at: null,
    block_age_seconds: null
  });
});

test('live status confirms a genuine stall with a fresh synced RPC observation', async () => {
  const client = { name: 'status-client' };
  let receivedClient;
  const snapshot = await buildStatusLiveSnapshot({
    client,
    generatedAt: '2026-07-18T12:02:00Z',
    loadRpcHead: async () => ({ height: 1000, time: '2026-07-18T12:00:00Z', verified_at: '2026-07-18T12:02:00Z', catching_up: false }),
    loadNetworkSnapshot: async () => sources().networkSnapshot,
    loadLatestChainHead: async (inputClient) => {
      receivedClient = inputClient;
      return {
        height: 1000,
        time: '2026-07-18T12:00:00Z',
        source: 'liquify-ws'
      };
    }
  });

  assert.equal(receivedClient, client);
  assert.deepEqual(snapshot.payload.network.consensus, {
    state: 'stalled',
    signing_blocks: false,
    last_block_at: '2026-07-18T12:00:00.000Z',
    block_age_seconds: 120
  });
  assert.equal(snapshot.payload.network.summary.label, 'Stalled');
  assert.equal(snapshot.payload.network.summary.tone, 'err');
});

test('a fresh listener head proves liveness without probing RPC providers', async () => {
  let probes = 0;
  const build = (head) => buildStatusLiveSnapshot({
    generatedAt: '2026-07-18T12:00:10Z',
    loadNetworkSnapshot: async () => sources().networkSnapshot,
    loadLatestChainHead: async () => head,
    loadRpcHead: async () => { probes += 1; return { height: 1000, time: '2026-07-18T12:00:05Z', verified_at: '2026-07-18T12:00:10Z', catching_up: false }; },
    persistHead: async () => {}
  });
  const fresh = await build({ height: 1000, time: '2026-07-18T12:00:05Z', source: 'liquify-ws' });
  assert.equal(probes, 0);
  assert.equal(fresh.payload.network.consensus.state, 'signing');
  // An aged head (possible stall or lagging listener) still needs an RPC observation.
  await build({ height: 1000, time: '2026-07-18T11:59:40Z', source: 'liquify-ws' });
  assert.equal(probes, 1);
  // So does a head behind the core snapshot's chain height.
  await build({ height: 999, time: '2026-07-18T12:00:05Z', source: 'liquify-ws' });
  assert.equal(probes, 2);
});

test('RPC failure cannot turn a stale durable header into a consensus stall', async () => {
  const snapshot = await buildStatusLiveSnapshot({
    generatedAt: '2026-07-18T12:05:00Z',
    loadNetworkSnapshot: async () => sources().networkSnapshot,
    loadLatestChainHead: async () => ({ height: 1000, time: '2026-07-18T12:00:00Z' }),
    loadRpcHead: async () => { throw new Error('RPC unavailable'); }
  });
  assert.equal(snapshot.payload.network.consensus.state, 'unknown');
  assert.equal(snapshot.payload.partial, true);
  assert.notEqual(snapshot.payload.network.summary.label, 'Stalled');
});

test('live RPC head supersedes replaying WebSocket history and is published for SSE consumers', async () => {
  const writes = [];
  const network = sources().networkSnapshot;
  network.lastblock = [{ chain: 'BTC', thorchain: 1100 }];
  const snapshot = await buildStatusLiveSnapshot({
    client: {},
    generatedAt: '2026-07-18T12:05:00Z',
    loadNetworkSnapshot: async () => network,
    loadLatestChainHead: async () => ({ height: 1000, time: '2026-07-17T12:00:00Z' }),
    loadRpcHead: async () => ({ height: 1100, time: '2026-07-18T12:04:58Z', verified_at: '2026-07-18T12:05:00Z', catching_up: false }),
    persistHead: async (_client, head) => writes.push(head)
  });
  assert.equal(snapshot.payload.network.consensus.state, 'signing');
  assert.equal(writes[0].height, 1100);
});

test('live status does not confuse lagging header ingestion with a chain stall', async () => {
  const snapshot = await buildStatusLiveSnapshot({
    generatedAt: '2026-07-18T12:05:00Z',
    loadNetworkSnapshot: async () => sources().networkSnapshot,
    loadLatestChainHead: async () => ({
      height: 999,
      time: '2026-07-18T12:00:00Z',
      source: 'liquify-ws'
    })
  });

  assert.deepEqual(snapshot.payload.network.consensus, {
    state: 'unknown',
    signing_blocks: null,
    last_block_at: null,
    block_age_seconds: null
  });
  assert.notEqual(snapshot.payload.network.summary.label, 'Stalled');
});

test('live status does not infer liveness from a reused lastblock field', async () => {
  const networkSnapshot = sources().networkSnapshot;
  networkSnapshot.field_meta = { lastblock: { status: 'reused' } };
  const snapshot = await buildStatusLiveSnapshot({
    generatedAt: '2026-07-18T12:05:00Z',
    loadNetworkSnapshot: async () => networkSnapshot,
    loadLatestChainHead: async () => ({
      height: 1000,
      time: '2026-07-18T12:00:00Z',
      source: 'liquify-ws'
    })
  });

  assert.equal(snapshot.payload.network.consensus.state, 'unknown');
  assert.equal(snapshot.payload.network.consensus.signing_blocks, null);
  assert.notEqual(snapshot.payload.network.summary.label, 'Stalled');
});

test('live status handler is DB-only and supports conditional polling', async () => {
  const snapshot = await buildStatusLiveSnapshot({
    generatedAt: '2026-07-18T12:00:03Z',
    loadNetworkSnapshot: async () => sources().networkSnapshot
  });
  const model = {
    key: 'status-live:v1',
    schemaVersion: 1,
    payload: snapshot.payload,
    etag: '"stored-live"',
    generatedAt: '2026-07-18T12:00:03.000Z',
    sourceUpdatedAt: '2026-07-18T12:00:00.000Z',
    freshUntil: '2026-07-18T12:00:48.000Z',
    publishedAt: '2026-07-18T12:00:04.000Z',
    stale: false,
    ageSeconds: 1
  };

  const first = await handleStatusLive({ headers: {} }, null, {
    getReadModel: async () => model
  });
  assert.equal(first.status, 200);
  assert.equal(first.body.network.height, 1000);
  assert.match(first.headers['Cache-Control'], /max-age=5/);
  const conditional = await handleStatusLive({
    headers: { 'if-none-match': first.headers.ETag }
  }, null, {
    getReadModel: async () => model
  });
  assert.equal(conditional.status, 304);
  assert.equal(conditional.body, null);
});

test('live status scheduler publishes with a short TTL and logs a compact result', async () => {
  let publishOptions;
  let loadedHeadWith;
  const result = await runStatusLiveScheduler({
    lockRunner: async (key, callback) => {
      assert.equal(key, 'boonetools:status-live');
      return callback({ name: 'locked-client' });
    },
    loadNetworkSnapshot: async () => sources().networkSnapshot,
    loadLatestChainHead: async (client) => {
      loadedHeadWith = client;
      return {
        height: 1000,
        time: '2026-07-18T12:00:00Z',
        source: 'liquify-ws'
      };
    },
    publish: async (options) => {
      publishOptions = options;
      const built = await options.build();
      assert.equal(built.payload.network.height, 1000);
      return {
        ok: true,
        runId: '77',
        model: {
          key: options.modelKey,
          schemaVersion: options.schemaVersion,
          payload: built.payload,
          generatedAt: built.generatedAt,
          sourceUpdatedAt: built.sourceUpdatedAt,
          freshUntil: '2026-07-18T12:00:48.000Z',
          publishedAt: '2026-07-18T12:00:04.000Z',
          stale: false,
          ageSeconds: 0
        }
      };
    }
  });

  assert.equal(publishOptions.modelKey, 'status-live:v1');
  assert.deepEqual(loadedHeadWith, { name: 'locked-client' });
  assert.equal(publishOptions.ttlMs, 45_000);
  assert.equal(result.model.key, 'status-live:v1');
  assert.equal(result.model.payload, undefined);
});

test('live status scheduler emits post-commit model_ready hint after lock release and skips when locked out', async () => {
  const sequence = [];
  const notifyQueries = [];
  const notifyClient = {
    query: async (sql, params) => {
      sequence.push('notify');
      notifyQueries.push({ sql, params });
      return { rows: [] };
    }
  };

  const result = await runStatusLiveScheduler({
    pool: notifyClient,
    lockRunner: async (_key, callback) => {
      sequence.push('lock_enter');
      const outcome = await callback({ name: 'locked-client' });
      sequence.push('lock_exit');
      return outcome;
    },
    loadNetworkSnapshot: async () => sources().networkSnapshot,
    loadLatestChainHead: async () => ({
      height: 1000,
      time: '2026-07-18T12:00:00Z',
      source: 'liquify-ws'
    }),
    publish: async (options) => {
      const built = await options.build();
      sequence.push('publish_committed');
      return {
        ok: true,
        runId: '88',
        model: {
          key: options.modelKey,
          schemaVersion: options.schemaVersion,
          payload: built.payload,
          generatedAt: built.generatedAt,
          sourceUpdatedAt: built.sourceUpdatedAt,
          freshUntil: '2026-07-18T12:00:48.000Z',
          publishedAt: '2026-07-18T12:00:04.000Z',
          stale: false,
          ageSeconds: 0
        }
      };
    }
  });

  assert.deepEqual(sequence, ['lock_enter', 'publish_committed', 'lock_exit', 'notify']);
  assert.equal(notifyQueries.length, 1);
  assert.equal(notifyQueries[0].params[0], 'boonetools_model_revisions');
  const envelope = JSON.parse(notifyQueries[0].params[1]);
  assert.equal(envelope.event, 'model_ready');
  assert.equal(envelope.model, 'status-live:v1');
  assert.equal(envelope.height, 1000);
  assert.equal(envelope.revision, result.model.revision);

  // Skipped lock acquisition must NOT notify
  const skippedQueries = [];
  await runStatusLiveScheduler({
    pool: { query: async (...args) => { skippedQueries.push(args); return { rows: [] }; } },
    lockRunner: async () => ({ ok: true, skipped: true, reason: 'lock_not_acquired' })
  });
  assert.equal(skippedQueries.length, 0);
});

test('buildStatusInFlightSnapshot reuses thornode-core:v1 fields and fetches live queues once', async () => {
  const fetchedPaths = [];
  let feeLookupIds = null;
  const snapshot = await buildStatusInFlightSnapshot({
    generatedAt: '2026-12-12T06:00:00.000Z',
    height: 29_060_100,
    getThorNodeCoreSnapshot: async () => ({
      payload: {
        mimir: { ENABLEADVSWAPQUEUE: 1, ADVSWAPQUEUERAPIDSWAPMAX: 3 },
        inbound_addresses: [{ chain: 'BTC', halted: false }],
        pools: [{ asset: 'BTC.BTC', status: 'Available', asset_tor_price: '5000000000000', balance_asset: '10000000000' }],
        network: { rune_price_in_tor: '50000000' },
        lastblock: [{ chain: 'BTC', thorchain: 29_060_099 }]
      }
    }),
    loadLatestChainHead: async () => ({ height: 29_060_100, time: '2026-12-12T05:59:58.000Z' }),
    loadSwapFeesByTxId: async (_client, ids) => {
      feeLookupIds = ids;
      return { STREAM1: '28153834925' };
    },
    fetchThorchain: async (path) => {
      fetchedPaths.push(path);
      if (path === '/thorchain/queue') return { outbound: 1, scheduled_outbound_value: '0' };
      if (path === '/thorchain/swaps/streaming') return [{ tx_id: 'stream1' }];
      if (path === '/thorchain/queue/limit_swaps?limit=1000&offset=0') {
        return { limit_swaps: [{ tx_id: 'LIMIT1' }], pagination: { has_next: false } };
      }
      if (path === '/thorchain/queue/outbound') return [{ in_hash: 'OUT1' }];
      if (path === '/thorchain/queue/scheduled') return null;
      if (path === '/thorchain/blame/nodes') return [];
      if (path === '/thorchain/trade/units') return [{ asset: 'BTC~BTC', depth: '50000000', units: '50000000' }];
      throw new Error(`Unexpected path ${path}`);
    }
  });

  // Core fields (mimir, inbound_addresses, pools, network) must NOT trigger upstream calls.
  assert.deepEqual(fetchedPaths.sort(), [
    '/thorchain/blame/nodes',
    '/thorchain/queue',
    '/thorchain/queue/limit_swaps?limit=1000&offset=0',
    '/thorchain/queue/outbound',
    '/thorchain/queue/scheduled',
    '/thorchain/swaps/streaming',
    '/thorchain/trade/units'
  ]);
  assert.deepEqual(feeLookupIds.sort(), ['LIMIT1', 'STREAM1']);
  assert.equal(snapshot.payload.height, 29_060_100);
  assert.equal(snapshot.payload.partial, false);
  assert.equal(snapshot.payload.raw.mimir.ENABLEADVSWAPQUEUE, 1);
  assert.equal(snapshot.payload.raw.streamingSwaps.length, 1);
  assert.equal(snapshot.payload.raw.tradeUnits.length, 1);
  assert.deepEqual(snapshot.payload.raw.swapFeeRuneE8ByTx, { STREAM1: '28153834925' });
});

test('runStatusInFlightRefresh publishes status-in-flight:v1 and emits post-commit model_ready', async () => {
  const notifies = [];
  const result = await runStatusInFlightRefresh({
    height: 29_060_101,
    lockRunner: async (_key, fn) => fn({ name: 'locked' }),
    getThorNodeCoreSnapshot: async () => ({
      payload: {
        mimir: { ENABLEADVSWAPQUEUE: 1 },
        inbound_addresses: [{ chain: 'BTC' }],
        pools: [{ asset: 'BTC.BTC', status: 'Available' }],
        network: { rune_price_in_tor: '50000000' }
      }
    }),
    loadLatestChainHead: async () => ({ height: 29_060_101, time: '2026-12-12T06:00:06.000Z' }),
    fetchThorchain: async (path) => (path.includes('limit_swaps') ? { limit_swaps: [] } : []),
    publish: async (opts) => {
      const built = await opts.build();
      assert.equal(opts.modelKey, STATUS_IN_FLIGHT_MODEL_KEY);
      return {
        ok: true,
        model: {
          key: opts.modelKey,
          schemaVersion: opts.schemaVersion,
          payload: built.payload,
          generatedAt: built.generatedAt,
          publishedAt: '2026-12-12T06:00:07.000Z',
          stale: false
        }
      };
    },
    notifyModelReady: async (_client, envelope) => {
      notifies.push(envelope);
      return { ok: true, notified: true };
    }
  });

  assert.equal(result.committed, true);
  assert.equal(notifies.length, 1);
  assert.equal(notifies[0].model, STATUS_IN_FLIGHT_MODEL_KEY);
  assert.equal(notifies[0].height, 29_060_101);
});

test('handleStatusInFlight returns 503 while cold, serves cached 200/304 when warm, and throttles viewer wakes', async () => {
  resetStatusInFlightWatchThrottle();
  const wakes = [];
  let nowMs = 1_700_000_000_000;
  const notifyWorkWake = async (_client, payload) => { wakes.push(payload); };

  const cold = await handleStatusInFlight({ headers: {} }, null, {
    now: () => nowMs,
    getReadModel: async () => null,
    notifyWorkWake
  });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(cold.status, 503);
  assert.equal(wakes.length, 1);
  assert.deepEqual(wakes[0], { kind: STATUS_IN_FLIGHT_WAKE_KIND, forceWarm: true });

  // Second immediate cold request is throttled (no wake stampede).
  const cold2 = await handleStatusInFlight({ headers: {} }, null, {
    now: () => nowMs + 500,
    getReadModel: async () => null,
    notifyWorkWake
  });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(cold2.status, 503);
  assert.equal(wakes.length, 1);

  const warmModel = {
    key: STATUS_IN_FLIGHT_MODEL_KEY,
    schemaVersion: 1,
    etag: '"inflight-etag-1"',
    generatedAt: '2026-12-12T06:00:06.000Z',
    sourceUpdatedAt: '2026-12-12T06:00:06.000Z',
    freshUntil: '2026-12-12T06:00:26.000Z',
    publishedAt: '2026-12-12T06:00:06.000Z',
    stale: false,
    ageSeconds: 1,
    payload: {
      as_of: '2026-12-12T06:00:06.000Z',
      height: 29_060_101,
      source: 'boonetools-status-in-flight',
      partial: false,
      warnings: [],
      raw: { streamingSwaps: [] }
    }
  };

  nowMs += 20_000;
  const warm = await handleStatusInFlight({ headers: {} }, null, {
    now: () => nowMs,
    getReadModel: async () => warmModel,
    notifyWorkWake
  });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(warm.status, 200);
  assert.equal(warm.body.height, 29_060_101);
  assert.equal(wakes.length, 2);
  assert.deepEqual(wakes[1], { kind: STATUS_IN_FLIGHT_WAKE_KIND, forceWarm: false });

  const notModified = await handleStatusInFlight(
    { headers: { 'if-none-match': warm.headers.ETag } },
    null,
    {
      now: () => nowMs + 1_000,
      getReadModel: async () => warmModel,
      notifyWorkWake
    }
  );
  assert.equal(notModified.status, 304);
  assert.equal(wakes.length, 2);
});

test('resolveCompletedStreamingSwaps holds finished market swaps for exactly 1 block and strips lagging REST duplicates', () => {
  const prevPayload = {
    height: 29_080_100,
    raw: {
      streamingSwaps: [
        {
          tx_id: 'SWAP_3_OF_3',
          interval: 0,
          quantity: 3,
          count: 2,
          initial_height: 29_080_099,
          last_height: 29_080_100,
          source_asset: 'BTC~BTC',
          target_asset: 'SOL~SOL',
          destination: 'thor1dest',
          deposit: '978000',
          in: '652000',
          out: '535020000'
        },
        {
          tx_id: 'STILL_ACTIVE',
          interval: 1,
          quantity: 10,
          count: 4,
          source_asset: 'ETH.ETH',
          target_asset: 'BTC.BTC',
          deposit: '1000000000',
          in: '400000000',
          out: '10000000'
        }
      ],
      limitSwaps: { limit_swaps: [{ swap: { tx: { id: 'LIMIT_ONLY' } } }] },
      completedStreamingSwaps: []
    }
  };

  // Block H (29_080_101): WS reports SWAP_3_OF_3 completed at 3/3 even while a lagging REST node still returns 2/3.
  const wsCompletion = {
    tx_id: 'SWAP_3_OF_3',
    interval: 0,
    quantity: 3,
    count: 3,
    last_height: 29_080_101,
    source_asset: 'BTC~BTC',
    target_asset: 'SOL~SOL',
    deposit: '978000',
    in: '978000',
    out: '802530000',
    failed_swaps: [],
    failed_swap_reasons: [],
    completed_height: 29_080_101
  };
  const atCompletionBlock = resolveCompletedStreamingSwaps({
    currentStreamingSwaps: [
      prevPayload.raw.streamingSwaps[0], // lagging REST copy
      prevPayload.raw.streamingSwaps[1]
    ],
    currentLimitSwaps: { limit_swaps: [] },
    previousPayload: prevPayload,
    recentCompletions: [wsCompletion],
    recentCompletionsHeight: 29_080_101,
    height: 29_080_101
  });

  assert.deepEqual(atCompletionBlock.streamingSwaps.map((s) => s.tx_id), ['STILL_ACTIVE']);
  assert.equal(atCompletionBlock.completedStreamingSwaps.length, 1);
  assert.equal(atCompletionBlock.completedStreamingSwaps[0].tx_id, 'SWAP_3_OF_3');
  assert.equal(atCompletionBlock.completedStreamingSwaps[0].count, 3);
  assert.equal(atCompletionBlock.completedStreamingSwaps[0].quantity, 3);
  assert.equal(atCompletionBlock.completedStreamingSwaps[0].out, '802530000');
  assert.equal(atCompletionBlock.completedStreamingSwaps[0].initial_height, 29_080_099);
  assert.equal(atCompletionBlock.completedStreamingSwaps[0].destination, 'thor1dest');
  assert.equal(atCompletionBlock.completedStreamingSwaps[0].completed_height, 29_080_101);

  // Same-block re-read at H preserves the 1-block completed swap.
  const sameBlockReread = resolveCompletedStreamingSwaps({
    currentStreamingSwaps: [prevPayload.raw.streamingSwaps[1]],
    currentLimitSwaps: { limit_swaps: [] },
    previousPayload: {
      height: 29_080_101,
      raw: {
        streamingSwaps: atCompletionBlock.streamingSwaps,
        completedStreamingSwaps: atCompletionBlock.completedStreamingSwaps
      }
    },
    recentCompletions: [wsCompletion],
    recentCompletionsHeight: 29_080_101,
    height: 29_080_101
  });
  assert.equal(sameBlockReread.completedStreamingSwaps.length, 1);

  // Next block H + 1 (29_080_102): completed swap from block H clears cleanly.
  const nextBlock = resolveCompletedStreamingSwaps({
    currentStreamingSwaps: [prevPayload.raw.streamingSwaps[1]],
    currentLimitSwaps: { limit_swaps: [] },
    previousPayload: {
      height: 29_080_101,
      raw: {
        streamingSwaps: atCompletionBlock.streamingSwaps,
        completedStreamingSwaps: atCompletionBlock.completedStreamingSwaps
      }
    },
    recentCompletions: [wsCompletion],
    recentCompletionsHeight: 29_080_102,
    height: 29_080_102
  });
  assert.equal(nextBlock.completedStreamingSwaps.length, 0);

  // Consecutive-block fallback works when WS completions are unavailable,
  // but never resurrects swaps across a multi-block gap.
  const fallbackConsecutive = resolveCompletedStreamingSwaps({
    currentStreamingSwaps: [prevPayload.raw.streamingSwaps[1]],
    currentLimitSwaps: { limit_swaps: [] },
    previousPayload: prevPayload,
    recentCompletions: [],
    recentCompletionsHeight: 0,
    height: 29_080_101
  });
  assert.equal(fallbackConsecutive.completedStreamingSwaps.length, 1);
  assert.equal(fallbackConsecutive.completedStreamingSwaps[0].count, 3);

  const fallbackMultiBlockGap = resolveCompletedStreamingSwaps({
    currentStreamingSwaps: [prevPayload.raw.streamingSwaps[1]],
    currentLimitSwaps: { limit_swaps: [] },
    previousPayload: prevPayload,
    recentCompletions: [],
    recentCompletionsHeight: 0,
    height: 29_080_105
  });
  assert.equal(fallbackMultiBlockGap.completedStreamingSwaps.length, 0);
});

test('resolveCompletedStreamingSwaps excludes single-block rapid swaps while preserving multi-block and previously halted swaps', () => {
  const height = 29_143_500;
  const previousPayload = {
    height: height - 1,
    raw: {
      mimir: { ENABLEADVSWAPQUEUE: 1, ADVSWAPQUEUERAPIDSWAPMAX: 3 },
      streamingSwaps: [
        {
          tx_id: 'HALTED_THEN_BURST_3_OF_3',
          interval: 0,
          quantity: 3,
          count: 0,
          initial_height: height - 5,
          last_height: 0,
          source_asset: 'ETH.ETH',
          target_asset: 'BTC.BTC',
          deposit: '500000000',
          in: '0',
          out: '0'
        }
      ],
      limitSwaps: { limit_swaps: [] },
      completedStreamingSwaps: []
    }
  };

  const resolved = resolveCompletedStreamingSwaps({
    currentStreamingSwaps: [],
    currentLimitSwaps: { limit_swaps: [] },
    previousPayload,
    mimir: { ENABLEADVSWAPQUEUE: 1, ADVSWAPQUEUERAPIDSWAPMAX: 3 },
    recentCompletionsHeight: height,
    height,
    recentCompletions: [
      {
        // Single-block L1 3/3 rapid swap: started_in_block=true and never open at H-1 -> drop.
        tx_id: 'SINGLE_BLOCK_L1_3_OF_3',
        interval: 0,
        quantity: 3,
        count: 3,
        last_height: height,
        completed_height: height,
        source_asset: 'BTC.BTC',
        target_asset: 'ETH.ETH',
        deposit: '1000000',
        in: '1000000',
        out: '20000000',
        failed_swaps: [],
        failed_swap_reasons: [],
        started_in_block: true
      },
      {
        // Single-block 3/3 rapid swap without swap-event tags or prior open state -> drop.
        tx_id: 'SINGLE_BLOCK_UNTAGGED_3_OF_3',
        interval: 0,
        quantity: 3,
        count: 3,
        last_height: height,
        completed_height: height,
        source_asset: 'SOL~SOL',
        target_asset: 'BTC~BTC',
        deposit: '1000000',
        in: '1000000',
        out: '100000',
        failed_swaps: [],
        failed_swap_reasons: []
      },
      {
        // Explicit initial_height === completed_height -> drop.
        tx_id: 'SINGLE_BLOCK_EXPLICIT_HEIGHT',
        interval: 0,
        quantity: 3,
        count: 3,
        initial_height: height,
        last_height: height,
        completed_height: height,
        source_asset: 'BTC~BTC',
        target_asset: 'ETH~ETH',
        deposit: '1000000',
        in: '1000000',
        out: '20000000',
        failed_swaps: [],
        failed_swap_reasons: []
      },
      {
        // Was sitting halted since H-5, then executed 1..3 when unhalted at H -> keep (6 blocks total).
        tx_id: 'HALTED_THEN_BURST_3_OF_3',
        interval: 0,
        quantity: 3,
        count: 3,
        last_height: height,
        completed_height: height,
        source_asset: 'ETH.ETH',
        target_asset: 'BTC.BTC',
        deposit: '500000000',
        in: '500000000',
        out: '15000000',
        failed_swaps: [],
        failed_swap_reasons: [],
        started_in_block: true
      },
      {
        // Multi-block rapid swap proven via WS multi_block even if prior REST lagged -> keep.
        tx_id: 'MULTI_BLOCK_RAPID_3_OF_3',
        interval: 0,
        quantity: 3,
        count: 3,
        last_height: height,
        completed_height: height,
        source_asset: 'SOL.SOL',
        target_asset: 'BTC.BTC',
        deposit: '500000000',
        in: '500000000',
        out: '1000000',
        failed_swaps: [],
        failed_swap_reasons: [],
        multi_block: true
      },
      {
        // 100%-refunded rapid swap (3 failed sub-swaps = 3 blocks) -> keep.
        tx_id: 'MULTI_BLOCK_REFUNDED_3_OF_3',
        interval: 0,
        quantity: 3,
        count: 3,
        last_height: height,
        completed_height: height,
        source_asset: 'BSC~USDT',
        target_asset: 'ETH~ETH',
        deposit: '500000000',
        in: '0',
        out: '0',
        failed_swaps: [0, 1, 2],
        failed_swap_reasons: ['price limit', 'price limit', 'price limit']
      }
    ]
  });

  assert.deepEqual(
    resolved.completedStreamingSwaps.map((swap) => swap.tx_id),
    ['HALTED_THEN_BURST_3_OF_3', 'MULTI_BLOCK_RAPID_3_OF_3', 'MULTI_BLOCK_REFUNDED_3_OF_3']
  );
  assert.equal(resolved.completedStreamingSwaps[0].initial_height, height - 5);

  // Same-block re-read strips any stale single-block entry from a previous cached snapshot.
  const reread = resolveCompletedStreamingSwaps({
    currentStreamingSwaps: [],
    currentLimitSwaps: { limit_swaps: [] },
    mimir: { ENABLEADVSWAPQUEUE: 1, ADVSWAPQUEUERAPIDSWAPMAX: 3 },
    previousPayload: {
      height,
      raw: {
        streamingSwaps: [],
        completedStreamingSwaps: [
          { tx_id: 'STALE_SINGLE_BLOCK', interval: 0, quantity: 3, count: 3, completed_height: height },
          resolved.completedStreamingSwaps[0]
        ]
      }
    },
    recentCompletions: [],
    recentCompletionsHeight: 0,
    height
  });
  assert.deepEqual(
    reread.completedStreamingSwaps.map((swap) => swap.tx_id),
    ['HALTED_THEN_BURST_3_OF_3']
  );
});

test('buildStatusInFlightSnapshot includes multi-block completed streaming swap tx_ids in TC fee lookup and excludes 1-block rapid swaps', async () => {
  const feeLookupIds = [];
  const snapshot = await buildStatusInFlightSnapshot({
    height: 29_080_101,
    getThorNodeCoreSnapshot: async () => ({
      payload: {
        mimir: { ENABLEADVSWAPQUEUE: 1, ADVSWAPQUEUERAPIDSWAPMAX: 3 },
        inbound_addresses: [{ chain: 'BTC' }],
        pools: [{ asset: 'BTC.BTC', status: 'Available' }],
        network: { rune_price_in_tor: '50000000' }
      }
    }),
    loadLatestChainHead: async () => ({ height: 29_080_101, time: '2026-12-13T17:15:00.000Z' }),
    loadRecentStreamingCompletions: async () => ({
      lastSeenHeight: 29_080_101,
      completions: [
        {
          tx_id: 'DONE_SWAP_1',
          interval: 0,
          quantity: 3,
          count: 3,
          initial_height: 29_080_100,
          last_height: 29_080_101,
          source_asset: 'BTC~BTC',
          target_asset: 'SOL~SOL',
          deposit: '978000',
          in: '978000',
          out: '802530000',
          failed_swaps: [],
          failed_swap_reasons: [],
          completed_height: 29_080_101
        },
        {
          tx_id: 'ONE_BLOCK_RAPID_SKIP',
          interval: 0,
          quantity: 3,
          count: 3,
          last_height: 29_080_101,
          source_asset: 'BTC~BTC',
          target_asset: 'ETH~ETH',
          deposit: '500000',
          in: '500000',
          out: '10000000',
          failed_swaps: [],
          failed_swap_reasons: [],
          completed_height: 29_080_101,
          started_in_block: true
        }
      ]
    }),
    loadSwapFeesByTxId: async (_client, ids) => {
      feeLookupIds.push(...ids);
      return { DONE_SWAP_1: '125000000' };
    },
    fetchThorchain: async (path) => {
      if (path === '/thorchain/queue') return { outbound: 0, scheduled_outbound_value: '0' };
      if (path === '/thorchain/swaps/streaming') return [];
      if (path.includes('limit_swaps')) return { limit_swaps: [], pagination: { has_next: false } };
      return [];
    }
  });

  assert.deepEqual(feeLookupIds, ['DONE_SWAP_1']);
  assert.equal(snapshot.payload.raw.completedStreamingSwaps.length, 1);
  assert.deepEqual(snapshot.payload.raw.swapFeeRuneE8ByTx, { DONE_SWAP_1: '125000000' });
  assert.equal(snapshot.stats.completed_streaming_swaps, 1);
});

test('buildStatusInFlightSnapshot advances height from live streaming swaps and drops lagging WS completions', async () => {
  const snapshot = await buildStatusInFlightSnapshot({
    getThorNodeCoreSnapshot: async () => ({
      payload: {
        mimir: { ENABLEADVSWAPQUEUE: 1 },
        inbound_addresses: [{ chain: 'BTC' }, { chain: 'ETH' }],
        pools: [{ asset: 'BTC.BTC', status: 'Available' }],
        network: { rune_price_in_tor: '50000000' },
        lastblock: [{ chain: 'BTC', thorchain: 29_084_529 }]
      }
    }),
    loadLatestChainHead: async () => ({ height: 29_084_529, time: '2026-12-13T23:59:59.000Z' }),
    getPreviousStatusInFlight: async () => ({
      payload: {
        height: 29_084_529,
        raw: {
          streamingSwaps: [],
          completedStreamingSwaps: [
            {
              tx_id: 'OLD_REFUNDED_529',
              quantity: 3,
              count: 3,
              completed_height: 29_084_529,
              source_asset: 'BTC~BTC',
              target_asset: 'ETH~ETH'
            }
          ]
        }
      }
    }),
    loadRecentStreamingCompletions: async () => ({
      lastSeenHeight: 29_084_529,
      completions: [
        {
          tx_id: 'OLD_REFUNDED_529',
          interval: 0,
          quantity: 3,
          count: 3,
          last_height: 29_084_529,
          source_asset: 'BTC~BTC',
          target_asset: 'ETH~ETH',
          deposit: '24649000',
          in: '0',
          out: '0',
          failed_swaps: [1, 2, 3],
          completed_height: 29_084_529
        }
      ]
    }),
    loadSwapFeesByTxId: async () => ({}),
    fetchThorchain: async (path) => {
      if (path === '/thorchain/queue') return { outbound: 0, scheduled_outbound_value: '0' };
      if (path === '/thorchain/swaps/streaming') {
        return [
          {
            tx_id: 'NEWER_ACTIVE_531',
            interval: 0,
            quantity: 3,
            count: 1,
            initial_height: 29_084_531,
            last_height: 29_084_531,
            source_asset: 'ETH~USDT',
            target_asset: 'ETH~ETH',
            deposit: '391371000000'
          }
        ];
      }
      if (path.includes('limit_swaps')) return { limit_swaps: [], pagination: { has_next: false } };
      return [];
    }
  });

  assert.equal(snapshot.payload.height, 29_084_531);
  assert.deepEqual(snapshot.payload.raw.completedStreamingSwaps, []);
  assert.equal(snapshot.payload.raw.streamingSwaps.length, 1);
  assert.equal(snapshot.payload.raw.streamingSwaps[0].tx_id, 'NEWER_ACTIVE_531');
});

test('buildStatusInFlightSnapshot reuses warm slow endpoints within cadence and fetches only 3 volatile queues per block', async () => {
  const fetchedPaths = [];
  const core = {
    payload: {
      mimir: { ENABLEADVSWAPQUEUE: 1 },
      inbound_addresses: [{ chain: 'BTC' }],
      pools: [{ asset: 'BTC.BTC', status: 'Available' }],
      network: { rune_price_in_tor: '50000000' },
      lastblock: [{ chain: 'BTC', thorchain: 29_085_001 }]
    }
  };
  const previousPayload = {
    as_of: '2026-12-14T02:00:00.000Z',
    height: 29_085_000,
    field_fetched_at: {
      queueSummary: '2026-12-14T02:00:00.000Z',
      limitSwaps: '2026-12-14T02:00:00.000Z',
      tradeUnits: '2026-12-14T02:00:00.000Z',
      blameNodes: '2026-12-14T02:00:00.000Z'
    },
    raw: {
      queueSummary: { outbound: 2, scheduled_outbound_value: '0' },
      limitSwaps: { limit_swaps: [{ tx_id: 'LIMIT_CACHED' }], pagination: { has_next: false } },
      tradeUnits: [{ asset: 'BTC~BTC', depth: '50000000' }],
      blameNodes: [{ node_address: 'thor1b1' }],
      streamingSwaps: [],
      outboundQueue: [],
      scheduledOutbounds: []
    }
  };

  // 6 seconds later: all 4 slow fields stay cached; only 3 volatile queues hit THORNode.
  const warmTick = await buildStatusInFlightSnapshot({
    generatedAt: '2026-12-14T02:00:06.000Z',
    height: 29_085_001,
    getThorNodeCoreSnapshot: async () => core,
    loadLatestChainHead: async () => ({ height: 29_085_001, time: '2026-12-14T02:00:06.000Z' }),
    getPreviousStatusInFlight: async () => ({ payload: previousPayload }),
    loadSwapFeesByTxId: async () => ({}),
    fetchThorchain: async (path) => {
      fetchedPaths.push(path);
      return [];
    }
  });

  assert.deepEqual(fetchedPaths.sort(), [
    '/thorchain/queue/outbound',
    '/thorchain/queue/scheduled',
    '/thorchain/swaps/streaming'
  ]);
  assert.equal(warmTick.payload.raw.limitSwaps.limit_swaps[0].tx_id, 'LIMIT_CACHED');
  assert.equal(warmTick.payload.raw.tradeUnits.length, 1);
  assert.equal(warmTick.payload.raw.blameNodes.length, 1);

  // 35 seconds later: 30s fields refresh while 60s blameNodes stays cached.
  fetchedPaths.length = 0;
  await buildStatusInFlightSnapshot({
    generatedAt: '2026-12-14T02:00:35.000Z',
    height: 29_085_006,
    getThorNodeCoreSnapshot: async () => core,
    loadLatestChainHead: async () => ({ height: 29_085_006, time: '2026-12-14T02:00:35.000Z' }),
    getPreviousStatusInFlight: async () => ({ payload: warmTick.payload }),
    loadSwapFeesByTxId: async () => ({}),
    fetchThorchain: async (path) => {
      fetchedPaths.push(path);
      if (path.includes('limit_swaps')) return { limit_swaps: [], pagination: { has_next: false } };
      if (path === '/thorchain/queue') return { outbound: 0 };
      return [];
    }
  });

  assert.deepEqual(fetchedPaths.sort(), [
    '/thorchain/queue',
    '/thorchain/queue/limit_swaps?limit=1000&offset=0',
    '/thorchain/queue/outbound',
    '/thorchain/queue/scheduled',
    '/thorchain/swaps/streaming',
    '/thorchain/trade/units'
  ]);
  assert.equal(fetchedPaths.includes('/thorchain/blame/nodes'), false);
});

test('buildStatusChurnSnapshot reuses core nodes and fresh status-in-flight outbound queue during MIGRATING', async () => {
  const fetchedPaths = [];
  const snap = await buildStatusChurnSnapshot({
    generatedAt: '2026-12-14T02:05:10.000Z',
    height: 29_085_100,
    getThorNodeCoreSnapshot: async () => ({
      payload: {
        mimir: { CHURNMIGRATEROUNDS: 2, FUNDMIGRATIONINTERVAL: 720, HALTCHURNING: 0 },
        constants: { int_64_values: { SigningTransactionPeriod: 300 } },
        pools: [{ asset: 'BTC.BTC', balance_rune: '1000000000', balance_asset: '1000000', asset_tor_price: '10000000000000' }],
        nodes: [{ node_address: 'thor1a1', status: 'Active', status_since: 29_081_600 }],
        lastblock: [{ chain: 'BTC', thorchain: 29_085_100 }]
      }
    }),
    loadLatestChainHead: async () => ({ height: 29_085_100 }),
    getPreviousStatusChurn: async () => ({
      payload: {
        active: true,
        stage: 'MIGRATING',
        origin_vaults: {
          'thorpub1ret1:29081600': {
            pub_key: 'thorpub1ret1',
            status_since: 29_081_600,
            coins: [{ asset: 'BTC.BTC', amount: '1000000000' }]
          }
        }
      }
    }),
    getStatusInFlight: async () => ({
      payload: {
        as_of: '2026-12-14T02:05:06.000Z',
        height: 29_085_100,
        raw: {
          outboundQueue: [{ chain: 'BTC', memo: 'MIGRATE:29081600', vault_pub_key: 'thorpub1ret1', height: 29_085_100 }]
        }
      }
    }),
    fetchThorchain: async (path) => {
      fetchedPaths.push(path);
      if (path === '/thorchain/network') return { vaults_migrating: true, block_time_ms: 6000, rune_price_in_tor: '100000000' };
      if (path === '/thorchain/vaults/asgard') {
        return [
          { status: 'ActiveVault', pub_key: 'thorpub1new1', status_since: 29_081_600, chains: ['BTC'], coins: [{ asset: 'BTC.BTC', amount: '500000000' }] },
          { status: 'RetiringVault', pub_key: 'thorpub1ret1', status_since: 29_081_600, chains: ['BTC'], coins: [{ asset: 'BTC.BTC', amount: '500000000' }] }
        ];
      }
      throw new Error(`Unexpected path: ${path}`);
    },
    fetchThorchainRpc: async () => { throw new Error('must not call RPC'); }
  });

  assert.deepEqual(fetchedPaths.sort(), ['/thorchain/network', '/thorchain/vaults/asgard']);
  assert.equal(snap.payload.stage, 'MIGRATING');
  assert.equal(snap.payload.migration.pending_migrate_count, 1);
  assert.equal(snap.metadata.upstream_calls, 2);
});

test('buildStatusChurnSnapshot uses zero-upstream-call IDLE fast-path between churns and skips IDLE->IDLE broadcasts', async () => {
  let upstreamCalls = 0;
  const snapshot = await buildStatusChurnSnapshot({
    generatedAt: '2026-12-13T12:00:00.000Z',
    height: 28_780_000,
    getThorNodeCoreSnapshot: async () => ({
      payload: {
        mimir: { CHURNINTERVAL: 43_200, HALTCHURNING: 0 },
        constants: { int_64_values: { ChurnInterval: 43_200, ChurnRetryInterval: 720 } },
        pools: [],
        network: { vaults_migrating: false, block_time_ms: 6000 },
        nodes: [
          { node_address: 'thor1active0001', status: 'Active', status_since: 28_766_910 }
        ],
        lastblock: [{ chain: 'BTC', thorchain: 28_780_000 }]
      }
    }),
    loadLatestChainHead: async () => ({ height: 28_780_000, time: '2026-12-13T11:59:59.000Z' }),
    getPreviousStatusChurn: async () => ({
      payload: { active: false, stage: 'IDLE', last_churn_height: 28_766_910 }
    }),
    fetchThorchain: async () => {
      upstreamCalls += 1;
      throw new Error('Must not call THORNode during IDLE fast-path');
    },
    fetchThorchainRpc: async () => {
      upstreamCalls += 1;
      throw new Error('Must not call RPC during IDLE fast-path');
    }
  });

  assert.equal(upstreamCalls, 0);
  assert.equal(snapshot.payload.active, false);
  assert.equal(snapshot.payload.stage, 'IDLE');
  assert.equal(snapshot.metadata.fast_path, true);
  assert.equal(snapshot.metadata.upstream_calls, 0);

  // IDLE -> IDLE refresh with warm previous payload must NOT emit redundant SSE model_ready.
  const notifies = [];
  const refresh = await runStatusChurnRefresh({
    height: 28_780_001,
    lockRunner: async (_key, fn) => fn({ name: 'locked' }),
    getThorNodeCoreSnapshot: async () => ({
      payload: {
        mimir: { CHURNINTERVAL: 43_200, HALTCHURNING: 0 },
        constants: { int_64_values: { ChurnInterval: 43_200 } },
        pools: [],
        network: { vaults_migrating: false, block_time_ms: 6000 },
        nodes: [{ node_address: 'thor1active0001', status: 'Active', status_since: 28_766_910 }],
        lastblock: [{ chain: 'BTC', thorchain: 28_780_001 }]
      }
    }),
    loadLatestChainHead: async () => ({ height: 28_780_001, time: '2026-12-13T12:00:06.000Z' }),
    getPreviousStatusChurn: async () => ({
      payload: { active: false, stage: 'IDLE', last_churn_height: 28_766_910 }
    }),
    fetchThorchain: async () => { throw new Error('Should stay on fast-path'); },
    publish: async (opts) => {
      const built = await opts.build();
      return {
        ok: true,
        model: {
          key: opts.modelKey,
          schemaVersion: opts.schemaVersion,
          payload: built.payload,
          generatedAt: built.generatedAt,
          publishedAt: '2026-12-13T12:00:07.000Z',
          stale: false
        }
      };
    },
    notifyModelReady: async (_client, envelope) => {
      notifies.push(envelope);
      return { ok: true, notified: true };
    }
  });

  assert.equal(refresh.committed, true);
  assert.equal(refresh.active, false);
  assert.equal(refresh.notified, false);
  assert.equal(notifies.length, 0);
});

test('buildStatusChurnSnapshot stage-gates KEYGEN (tx_search + /vault/{pk}) and MIGRATING (/queue/outbound + cached origin_vaults)', async () => {
  const thorPaths = [];
  const rpcQueries = [];

  // 1) KEYGEN stage: never calls /thorchain/keygen/* or /thorchain/queue/scheduled
  const keygenSnapshot = await buildStatusChurnSnapshot({
    generatedAt: '2026-12-13T13:35:00.000Z',
    height: 29_081_170,
    churnEvent: true,
    eventKinds: ['tss_keygen_success'],
    getThorNodeCoreSnapshot: async () => ({
      payload: {
        mimir: { CHURNINTERVAL: 43_200, CHURNRETRYINTERVAL: 720, KEYGENRETRYINTERVAL: 100, HALTCHURNING: 0 },
        constants: { int_64_values: { AsgardSize: 20, DesiredValidatorSet: 120, NumberOfNewNodesPerChurn: 4 } },
        pools: [],
        lastblock: [{ chain: 'BTC', thorchain: 29_081_170 }]
      }
    }),
    loadLatestChainHead: async () => ({ height: 29_081_170, time: '2026-12-13T13:34:59.000Z' }),
    getPreviousStatusChurn: async () => ({ payload: { active: false, stage: 'IDLE' } }),
    fetchThorchain: async (path) => {
      thorPaths.push(path);
      assert.ok(!path.includes('/thorchain/keygen/'), 'must never call broken /thorchain/keygen/*');
      assert.ok(!path.includes('/thorchain/queue/scheduled'), 'must never call /queue/scheduled');
      if (path === '/thorchain/network') return { vaults_migrating: false, block_time_ms: 6000 };
      if (path === '/thorchain/vaults/asgard') {
        return [
          { status: 'ActiveVault', pub_key: 'thorpub1act1', status_since: 28_766_910, chains: ['BTC', 'ETH'], coins: [] },
          { status: 'InactiveVault', pub_key: 'thorpub1def1', status_since: 28_000_000, deficit_count: 1, chains: ['BTC'], coins: [{ asset: 'BTC.BTC', amount: '100' }] }
        ];
      }
      if (path === '/thorchain/nodes') {
        return [
          ...Array.from({ length: 20 }, (_, i) => ({
            node_address: `thor1act${String(i).padStart(4, '0')}`,
            status: 'Active',
            status_since: 28_766_910,
            leave_height: 0,
            pub_key_set: { secp256k1: `thorpub1secp${i}` }
          })),
          {
            node_address: 'thor1rdy0001',
            status: 'Ready',
            status_since: 29_080_830,
            leave_height: 0,
            pub_key_set: { secp256k1: 'thorpub1secprdy1' }
          }
        ];
      }
      if (path === '/thorchain/vault/thorpub1initvm8x') {
        return {
          pub_key: 'thorpub1initvm8x',
          status: 'InitVault',
          block_height: 29_080_839,
          membership: ['thorpub1secprdy1'],
          chains: ['BTC', 'ETH']
        };
      }
      throw new Error(`Unexpected path: ${path}`);
    },
    fetchThorchainRpc: async (path, params) => {
      rpcQueries.push({ path, query: params.query || '', data: params.data || '' });
      if (path === '/abci_query') {
        return { result: { response: { code: 0, value: '' } } };
      }
      if (String(params.query || '').includes('tss_keygen_success')) {
        return {
          result: {
            txs: [{
              hash: 'KG1',
              height: '29080839',
              tx_result: {
                code: 0,
                events: [
                  {
                    type: 'tss_keygen_success',
                    attributes: [
                      { key: 'pubkey', value: 'thorpub1initvm8x' },
                      { key: 'height', value: '29080830' }
                    ]
                  },
                  {
                    type: 'tss_keygen',
                    attributes: [
                      { key: 'pubkey', value: 'thorpub1initvm8x' },
                      { key: 'median_duration_ms', value: '48300' }
                    ]
                  }
                ]
              }
            }]
          }
        };
      }
      return { result: { txs: [], total_count: '0' } };
    }
  });

  assert.equal(keygenSnapshot.payload.active, true);
  assert.equal(keygenSnapshot.payload.stage, 'KEYGEN');
  assert.equal(keygenSnapshot.payload.substage, 'KEYGEN_RETRYING');
  assert.equal(keygenSnapshot.payload.keygen.completed_vaults, 1);
  assert.equal(keygenSnapshot.payload.keygen.expected_vaults, 2);
  assert.equal(keygenSnapshot.payload.keygen.vaults[0].median_duration_ms, 48_300);
  assert.equal(rpcQueries.length, 4);
  assert.ok(rpcQueries.some((q) => q.path === '/abci_query' && q.data.startsWith('0x')));
  assert.ok(rpcQueries.some((q) => q.path === '/tx_search' && q.query.includes('MsgTssPool')));
  assert.ok(thorPaths.includes('/thorchain/vault/thorpub1initvm8x'));

  // 2) MIGRATING stage caches historical ?height={status_since} origin vault ONCE and reuses it on next block
  const archiveCalls = [];
  const baseMigCore = {
    payload: {
      mimir: { CHURNMIGRATEROUNDS: 2, FUNDMIGRATIONINTERVAL: 720, HALTCHURNING: 0 },
      constants: { int_64_values: { SigningTransactionPeriod: 300 } },
      pools: [{ asset: 'BTC.BTC', balance_rune: '1000000000', balance_asset: '1000000', asset_tor_price: '10000000000000' }],
      lastblock: [{ chain: 'BTC', thorchain: 29_081_700 }]
    }
  };
  const migFetchThor = async (path, opts) => {
    if (path.includes('?height=')) {
      archiveCalls.push({ path, historical: opts?.historical });
      return { pub_key: 'thorpub1ret1', status_since: 29_081_600, coins: [{ asset: 'BTC.BTC', amount: '1000000000' }] };
    }
    if (path === '/thorchain/network') return { vaults_migrating: true, block_time_ms: 6000, rune_price_in_tor: '100000000' };
    if (path === '/thorchain/vaults/asgard') {
      return [
        { status: 'ActiveVault', pub_key: 'thorpub1new1', status_since: 29_081_600, chains: ['BTC'], coins: [{ asset: 'BTC.BTC', amount: '500000000' }] },
        { status: 'RetiringVault', pub_key: 'thorpub1ret1', status_since: 29_081_600, chains: ['BTC'], coins: [{ asset: 'BTC.BTC', amount: '500000000' }] }
      ];
    }
    if (path === '/thorchain/nodes') return [{ node_address: 'thor1a1', status: 'Active', status_since: 29_081_600, active_block_height: 29_081_600 }];
    if (path === '/thorchain/queue/outbound') return [{ chain: 'BTC', memo: 'MIGRATE:29081600', vault_pub_key: 'thorpub1ret1', height: 29_081_600 }];
    throw new Error(`Unexpected path: ${path}`);
  };

  const mig1 = await buildStatusChurnSnapshot({
    height: 29_081_700,
    getThorNodeCoreSnapshot: async () => baseMigCore,
    loadLatestChainHead: async () => ({ height: 29_081_700 }),
    getPreviousStatusChurn: async () => null,
    fetchThorchain: migFetchThor,
    fetchThorchainRpc: async () => { throw new Error('tx_search must not run during MIGRATING'); }
  });
  assert.equal(mig1.payload.stage, 'MIGRATING');
  assert.equal(mig1.payload.migration.progress_basis, 'origin_vaults');
  assert.equal(mig1.payload.migration.progress_pct, 50);
  assert.equal(archiveCalls.length, 1);
  assert.equal(archiveCalls[0].historical, true);

  // Next block reuses cached origin_vaults with 0 additional archive calls!
  const mig2 = await buildStatusChurnSnapshot({
    height: 29_081_701,
    getThorNodeCoreSnapshot: async () => baseMigCore,
    loadLatestChainHead: async () => ({ height: 29_081_701 }),
    getPreviousStatusChurn: async () => ({ payload: mig1.payload }),
    fetchThorchain: migFetchThor,
    fetchThorchainRpc: async () => { throw new Error('tx_search must not run during MIGRATING'); }
  });
  assert.equal(mig2.payload.migration.progress_basis, 'origin_vaults');
  assert.equal(archiveCalls.length, 1);
});

test('handleStatusChurn returns 503 while cold, serves cached 200/304 when warm, and throttles viewer wakes', async () => {
  resetStatusChurnWatchThrottle();
  const wakes = [];
  let nowMs = 1_700_000_000_000;
  const notifyWorkWake = async (_client, payload) => { wakes.push(payload); };

  const cold = await handleStatusChurn({ headers: {} }, null, {
    now: () => nowMs,
    getReadModel: async () => null,
    notifyWorkWake
  });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(cold.status, 503);
  assert.equal(wakes.length, 1);
  assert.deepEqual(wakes[0], { kind: STATUS_CHURN_WAKE_KIND, forceWarm: true });

  // Throttled duplicate cold request
  const cold2 = await handleStatusChurn({ headers: {} }, null, {
    now: () => nowMs + 500,
    getReadModel: async () => null,
    notifyWorkWake
  });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(cold2.status, 503);
  assert.equal(wakes.length, 1);

  const warmModel = {
    key: STATUS_CHURN_MODEL_KEY,
    schemaVersion: 1,
    etag: '"churn-etag-1"',
    generatedAt: '2026-12-13T13:35:00.000Z',
    sourceUpdatedAt: '2026-12-13T13:35:00.000Z',
    freshUntil: '2026-12-13T13:36:00.000Z',
    publishedAt: '2026-12-13T13:35:00.000Z',
    stale: false,
    ageSeconds: 1,
    payload: {
      schema_version: 1,
      active: true,
      stage: 'KEYGEN',
      substage: 'KEYGEN_RETRYING',
      height: 29_081_170,
      warnings: [],
      as_of: '2026-12-13T13:35:00.000Z'
    }
  };

  nowMs += 20_000;
  const warm = await handleStatusChurn({ headers: {} }, null, {
    now: () => nowMs,
    getReadModel: async () => warmModel,
    notifyWorkWake
  });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(warm.status, 200);
  assert.equal(warm.body.stage, 'KEYGEN');
  assert.equal(wakes.length, 2);
  assert.deepEqual(wakes[1], { kind: STATUS_CHURN_WAKE_KIND, forceWarm: false });

  const notModified = await handleStatusChurn(
    { headers: { 'if-none-match': warm.headers.ETag } },
    null,
    {
      now: () => nowMs + 1_000,
      getReadModel: async () => warmModel,
      notifyWorkWake
    }
  );
  assert.equal(notModified.status, 304);
  assert.equal(wakes.length, 2);
});

test('buildStatusNetworkReadModel excludes non-status thornode-core warnings like brune_nodes while keeping genuine status warnings', () => {
  const baseNetworkSnapshot = {
    as_of: '2026-12-14T03:41:00.000Z',
    inbound_addresses: [{ chain: 'BTC', halted: false }],
    nodes: [{ status: 'Active', version: '3.22.2' }],
    lastblock: [{ chain: 'BTC', thorchain: 29_086_500 }],
    mimir: { HALTCHURNING: 0 },
    churns: [],
    bifrost_scanners: [],
    field_meta: {
      lastblock: { status: 'fresh', fetched_at: '2026-12-14T03:41:00.000Z' }
    }
  };

  // Only non-status core fields failed (brune_nodes on NativeSwap gas cap): status stays clean.
  const bruneOnly = buildStatusNetworkReadModel({
    networkSnapshot: {
      ...baseNetworkSnapshot,
      partial: true,
      warnings: [
        'brune_nodes: Request failed (500) for /cosmwasm/wasm/v1/contract/thor1.../smart/...; reused last successful value',
        'oracle_prices: reused last successful value'
      ],
      errors: {
        brune_nodes: 'Request failed (500) for /cosmwasm/wasm/v1/contract/thor1.../smart/...',
        oracle_prices: 'temporary oracle timeout'
      },
      warning: 'brune_nodes: Request failed (500); oracle_prices: temporary oracle timeout'
    },
    generatedAt: '2026-12-14T03:41:02.000Z',
    latestBlock: { height: 29_086_500, time: '2026-12-14T03:41:00.000Z' }
  });
  assert.equal(bruneOnly.partial, false);
  assert.deepEqual(bruneOnly.warnings, []);

  // Genuine status-owned field failure (mimir) is preserved while brune_nodes stays excluded.
  const withMimirWarning = buildStatusNetworkReadModel({
    networkSnapshot: {
      ...baseNetworkSnapshot,
      partial: true,
      warnings: [
        'brune_nodes: Request failed (500); reused last successful value',
        'mimir: Request failed (503); reused last successful value'
      ],
      errors: {
        brune_nodes: 'Request failed (500)',
        mimir: 'Request failed (503)'
      }
    },
    generatedAt: '2026-12-14T03:41:02.000Z',
    latestBlock: { height: 29_086_500, time: '2026-12-14T03:41:00.000Z' }
  });
  assert.equal(withMimirWarning.partial, true);
  assert.equal(withMimirWarning.warnings.some((w) => /brune_nodes|cosmwasm/i.test(w)), false);
  assert.equal(withMimirWarning.warnings.some((w) => /mimir/i.test(w)), true);
});

test('buildStatusInFlightSnapshot attaches swapAffiliateByTx from WS tables and carries over aged-out open swaps', async () => {
  const queries = [];
  const fakeClient = {
    async query(sql, params) {
      queries.push({ sql, params });
      if (sql.includes('from financials_swap_candidates')) {
        return { rows: [{ tx_id: 'LIVE_AFF_1', fee_rune_e8: '50000000' }] };
      }
      if (sql.includes('from affiliates_ws_block_swaps')) {
        return { rows: [{ tx_id: 'LIVE_AFF_1', route_key: '-_/t1' }] };
      }
      if (sql.includes('from affiliates_ws_block_fees')) {
        return { rows: [{ tx_id: 'NEW_ZERO_SUBSWAP', route_key: 'g1' }] };
      }
      return { rows: [] };
    }
  };

  const snapshot = await buildStatusInFlightSnapshot({
    client: fakeClient,
    getThorNodeCoreSnapshot: async () => ({
      payload: {
        mimir: { ENABLEADVSWAPQUEUE: 1 },
        inbound_addresses: [{ chain: 'BTC' }, { chain: 'SOL' }],
        pools: [{ asset: 'BTC.BTC', status: 'Available' }, { asset: 'SOL.SOL', status: 'Available' }],
        network: { rune_price_in_tor: '50000000' },
        lastblock: [{ chain: 'BTC', thorchain: 29_098_500 }]
      }
    }),
    loadLatestChainHead: async () => ({ height: 29_098_500, time: '2026-12-14T22:50:00.000Z' }),
    loadRecentStreamingCompletions: async () => ({ lastSeenHeight: 29_098_500, completions: [] }),
    getPreviousStatusInFlight: async () => ({
      payload: {
        height: 29_098_499,
        raw: {
          streamingSwaps: [],
          swapAffiliateByTx: {
            AGED_HALTED_SWAP: 'sto',
            CLOSED_OLD_SWAP: 't1'
          }
        }
      }
    }),
    fetchThorchain: async (path) => {
      if (path === '/thorchain/queue') return { outbound: 0, scheduled_outbound_value: '0' };
      if (path === '/thorchain/swaps/streaming') {
        return [
          { tx_id: 'LIVE_AFF_1', quantity: 10, count: 4, initial_height: 29_098_490, last_height: 29_098_500, source_asset: 'SOL.SOL', target_asset: 'BTC.BTC', deposit: '1000000000' },
          { tx_id: 'NEW_ZERO_SUBSWAP', quantity: 5, count: 0, initial_height: 29_098_500, last_height: 29_098_500, source_asset: 'BTC.BTC', target_asset: 'SOL.SOL', deposit: '1000000' },
          { tx_id: 'AGED_HALTED_SWAP', quantity: 20, count: 2, initial_height: 29_050_000, last_height: 29_050_010, source_asset: 'BTC.BTC', target_asset: 'SOL.SOL', deposit: '2000000' }
        ];
      }
      if (path.includes('limit_swaps')) return { limit_swaps: [], pagination: { has_next: false } };
      return [];
    }
  });

  assert.deepEqual(snapshot.payload.raw.swapAffiliateByTx, {
    LIVE_AFF_1: '-_/t1',
    NEW_ZERO_SUBSWAP: 'g1',
    AGED_HALTED_SWAP: 'sto'
  });
  // Verify fallback fee query only checked unresolved tx_ids (excluding LIVE_AFF_1).
  const feeQuery = queries.find((q) => q.sql.includes('from affiliates_ws_block_fees'));
  assert.ok(feeQuery);
  assert.equal(feeQuery.params[0].includes('LIVE_AFF_1'), false);
  assert.equal(feeQuery.params[0].includes('NEW_ZERO_SUBSWAP'), true);
});

test('buildStatusChurnSnapshot detects uncredited BTC migrates via observed_tx_in, avoids mempool polling, and credits only when updated_vault flips true', async () => {
  resetStatusChurnCreditCaches();
  const encodeVarint = (num) => {
    const out = [];
    let n = BigInt(num);
    while (n >= 0x80n) {
      out.push(Number((n & 0x7fn) | 0x80n));
      n >>= 7n;
    }
    out.push(Number(n));
    return Uint8Array.from(out);
  };
  const concat = (...arrs) => {
    const len = arrs.reduce((s, a) => s + a.length, 0);
    const out = new Uint8Array(len);
    let offset = 0;
    for (const a of arrs) { out.set(a, offset); offset += a.length; }
    return out;
  };
  const fieldBytes = (field, bytes) => concat(encodeVarint((field << 3) | 2), encodeVarint(bytes.length), bytes);
  const fieldStr = (field, text) => fieldBytes(field, new TextEncoder().encode(text));
  const fieldVarint = (field, val) => concat(encodeVarint((field << 3) | 0), encodeVarint(val));

  const rotationHeight = 29_125_592;
  const btcTxHash = '5CAF9E2BC2AE39BDC3DC7FDE13040B74935DEBCB5D540B9508EA8ADA86472DC5';
  const retPub = 'thorpub1ret000000000000000000000000000000000000000000000000hnyh';
  const actPub = 'thorpub1act000000000000000000000000000000000000000000000000rhum';
  const txOutBytes = concat(
    fieldVarint(1, rotationHeight),
    fieldBytes(2, concat(
      fieldStr(1, 'BTC'),
      fieldStr(2, 'bc1qactive01'),
      fieldStr(3, retPub),
      fieldBytes(4, concat(
        fieldBytes(1, concat(fieldStr(1, 'BTC'), fieldStr(2, 'BTC'), fieldStr(3, 'BTC'))),
        fieldStr(2, '1000000000')
      )),
      fieldStr(5, `MIGRATE:${rotationHeight}`),
      fieldStr(9, btcTxHash)
    ))
  );
  const creditedVoterBytes = concat(
    fieldStr(1, btcTxHash),
    fieldVarint(3, rotationHeight + 40),
    fieldVarint(7, rotationHeight + 40),
    fieldVarint(8, 1)
  );

  const coreSnap = {
    payload: {
      mimir: { CHURNMIGRATEROUNDS: 2, FUNDMIGRATIONINTERVAL: 720, HALTCHURNING: 0 },
      constants: { int_64_values: { SigningTransactionPeriod: 300 } },
      pools: [
        { asset: 'BTC.BTC', balance_rune: '1000000000000', balance_asset: '1000000000', asset_tor_price: '10000000000000' },
        { asset: 'ETH.ETH', balance_rune: '500000000000', balance_asset: '10000000000', asset_tor_price: '300000000000' }
      ],
      nodes: [{ node_address: 'thor1a1', status: 'Active', status_since: rotationHeight }],
      lastblock: [{ chain: 'BTC', thorchain: rotationHeight + 10 }]
    }
  };
  const prevOrigin = {
    [`${retPub}:${rotationHeight}`]: {
      pub_key: retPub,
      status_since: rotationHeight,
      coins: [
        { asset: 'BTC.BTC', amount: '1000000000' },
        { asset: 'ETH.ETH', amount: '10000000000' }
      ]
    }
  };

  let btcCredited = false;
  let activeBtcAmt = '0';
  let activeInboundCount = 10;
  let retiringActive = true;
  const rpcQueries = [];

  const fetchThor = async (path) => {
    if (path === '/thorchain/network') {
      return { vaults_migrating: retiringActive, block_time_ms: 6000, rune_price_in_tor: '100000000' };
    }
    if (path === '/thorchain/vaults/asgard') {
      const list = [{
        status: 'ActiveVault',
        pub_key: actPub,
        status_since: rotationHeight,
        inbound_tx_count: activeInboundCount,
        chains: ['BTC', 'ETH'],
        addresses: [{ chain: 'BTC', address: 'bc1qactive01' }],
        coins: [
          ...(Number(activeBtcAmt) > 0 ? [{ asset: 'BTC.BTC', amount: activeBtcAmt }] : []),
          ...(!retiringActive ? [{ asset: 'ETH.ETH', amount: '10000000000' }] : [])
        ]
      }];
      if (retiringActive) {
        list.push({
          status: 'RetiringVault',
          pub_key: retPub,
          status_since: rotationHeight,
          chains: ['BTC', 'ETH'],
          coins: [{ asset: 'ETH.ETH', amount: '10000000000' }] // BTC already debited to 0!
        });
      }
      return list;
    }
    if (path === '/thorchain/queue/outbound') return [];
    throw new Error(`Unexpected path: ${path}`);
  };
  const fetchRpc = async (_path, params) => {
    const keyUtf8 = Buffer.from(String(params?.data || '').replace(/^0x/, ''), 'hex').toString('utf8');
    rpcQueries.push(keyUtf8);
    if (keyUtf8 === `txout//${rotationHeight}`) {
      return { result: { response: { code: 0, value: Buffer.from(txOutBytes).toString('base64') } } };
    }
    if (keyUtf8 === `observed_tx_in//${btcTxHash}`) {
      return {
        result: {
          response: {
            code: 0,
            value: btcCredited ? Buffer.from(creditedVoterBytes).toString('base64') : null
          }
        }
      };
    }
    return { result: { response: { code: 0, value: null } } };
  };

  // Step 1: BTC just debited from retiring vault into mempool -> triggers txout + observed_tx_in once.
  const snap1 = await buildStatusChurnSnapshot({
    generatedAt: '2026-12-17T03:56:00.000Z',
    height: rotationHeight + 10,
    getThorNodeCoreSnapshot: async () => coreSnap,
    loadLatestChainHead: async () => ({ height: rotationHeight + 10 }),
    getPreviousStatusChurn: async () => ({
      payload: { active: true, stage: 'MIGRATING', origin_vaults: prevOrigin, migration: { rotation_height: rotationHeight } }
    }),
    getStatusInFlight: async () => ({ payload: { as_of: '2026-12-17T03:55:58.000Z', height: rotationHeight + 10, raw: { outboundQueue: [] } } }),
    fetchThorchain: fetchThor,
    fetchThorchainRpc: fetchRpc
  });

  assert.equal(snap1.payload.stage, 'MIGRATING');
  assert.equal(snap1.payload.migration.uncredited_migrate_count, 1);
  assert.equal(snap1.payload.migration.chains.find((c) => c.chain === 'BTC')?.progress_pct, 0);
  assert.deepEqual(rpcQueries, [`txout//${rotationHeight}`, `observed_tx_in//${btcTxHash}`]);

  // Step 2: 15s later, BTC still in mempool (destination ActiveVault unchanged) -> 0 RPC calls!
  rpcQueries.length = 0;
  const snap2 = await buildStatusChurnSnapshot({
    generatedAt: '2026-12-17T03:56:15.000Z',
    height: rotationHeight + 13,
    getThorNodeCoreSnapshot: async () => coreSnap,
    loadLatestChainHead: async () => ({ height: rotationHeight + 13 }),
    getPreviousStatusChurn: async () => ({ payload: snap1.payload }),
    getStatusInFlight: async () => ({ payload: { as_of: '2026-12-17T03:56:12.000Z', height: rotationHeight + 13, raw: { outboundQueue: [] } } }),
    fetchThorchain: fetchThor,
    fetchThorchainRpc: fetchRpc
  });

  assert.deepEqual(rpcQueries, []);
  assert.equal(snap2.payload.migration.uncredited_migrate_count, 1);
  assert.equal(snap2.payload.migration.chains.find((c) => c.chain === 'BTC')?.progress_pct, 0);

  // Step 3: Retiring vault empties ETH & becomes InactiveVault while BTC is STILL in mempool ->
  // tracker must stay active in MIGRATING_CONFIRMING!
  retiringActive = false;
  rpcQueries.length = 0;
  const snap3 = await buildStatusChurnSnapshot({
    generatedAt: '2026-12-17T03:56:20.000Z',
    height: rotationHeight + 14,
    getThorNodeCoreSnapshot: async () => coreSnap,
    loadLatestChainHead: async () => ({ height: rotationHeight + 14 }),
    getPreviousStatusChurn: async () => ({ payload: snap2.payload }),
    getStatusInFlight: async () => ({ payload: { as_of: '2026-12-17T03:56:18.000Z', height: rotationHeight + 14, raw: { outboundQueue: [] } } }),
    fetchThorchain: fetchThor,
    fetchThorchainRpc: fetchRpc
  });

  assert.equal(snap3.payload.active, true);
  assert.equal(snap3.payload.stage, 'MIGRATING');
  assert.equal(snap3.payload.substage, 'MIGRATING_CONFIRMING');
  assert.equal(snap3.payload.migration.uncredited_migrate_count, 1);

  // Step 4: Bitcoin confirms & THORChain credits ActiveVault -> observed_tx_in returns updated_vault=true -> IDLE!
  btcCredited = true;
  activeBtcAmt = '1000000000';
  activeInboundCount = 11;
  rpcQueries.length = 0;
  const snap4 = await buildStatusChurnSnapshot({
    generatedAt: '2026-12-17T03:57:00.000Z',
    height: rotationHeight + 20,
    getThorNodeCoreSnapshot: async () => coreSnap,
    loadLatestChainHead: async () => ({ height: rotationHeight + 20 }),
    getPreviousStatusChurn: async () => ({ payload: snap3.payload }),
    getStatusInFlight: async () => ({ payload: { as_of: '2026-12-17T03:56:58.000Z', height: rotationHeight + 20, raw: { outboundQueue: [] } } }),
    fetchThorchain: fetchThor,
    fetchThorchainRpc: fetchRpc
  });

  assert.deepEqual(rpcQueries, [`observed_tx_in//${btcTxHash}`]);
  assert.equal(snap4.payload.active, false);
  assert.equal(snap4.payload.stage, 'IDLE');
  resetStatusChurnCreditCaches();
});

test('buildStatusInFlightSnapshot paginates limit_swaps across multiple 1000-row pages and guards limit-swap streaming completions', async () => {
  const fetchedPaths = [];
  const core = {
    payload: {
      mimir: {
        ENABLEADVSWAPQUEUE: 1,
        ADVSWAPQUEUERAPIDSWAPMAX: 3,
        STREAMINGSWAPMAXLENGTH: 14400,
        STREAMINGSWAPMAXLENGTHNATIVE: 14400
      },
      inbound_addresses: [{ chain: 'ETH', halted: false }],
      pools: [{ asset: 'ETH.ETH', status: 'Available' }],
      network: { bond_reward_rune: '0' },
      lastblock: [{ chain: 'ETH', thorchain: 29_145_001 }]
    }
  };

  const snap = await buildStatusInFlightSnapshot({
    generatedAt: '2026-12-18T06:45:00.000Z',
    height: 29_145_001,
    getThorNodeCoreSnapshot: async () => core,
    loadLatestChainHead: async () => ({ height: 29_145_001, time: '2026-12-18T06:45:00.000Z' }),
    getPreviousStatusInFlight: async () => ({
      payload: {
        height: 29_145_000,
        raw: {
          mimir: core.payload.mimir,
          streamingSwaps: [
            // Limit swap missed by an older limitSwaps cache (count > quantity + TTL interval)
            {
              tx_id: 'LIMIT_LEAKED_6_OF_4',
              quantity: 4,
              count: 6,
              interval: 14400,
              source_asset: 'ETH~ETH',
              target_asset: 'BASE~ETH'
            },
            // Genuine multi-block market streaming swap
            {
              tx_id: 'MARKET_MULTI_BLOCK',
              quantity: 10,
              count: 9,
              interval: 1,
              initial_height: 29_144_990,
              source_asset: 'ETH.ETH',
              target_asset: 'BCH.BCH'
            }
          ],
          limitSwaps: { limit_swaps: [] }
        }
      }
    }),
    loadSwapFeesByTxId: async () => ({}),
    fetchThorchain: async (path) => {
      fetchedPaths.push(path);
      if (path === '/thorchain/queue/limit_swaps?limit=1000&offset=0') {
        return {
          limit_swaps: Array.from({ length: 1000 }, (_, i) => ({ swap: { tx: { id: `LIM_P1_${i}` } } })),
          pagination: { has_next: true, offset: '0', limit: '1000', total: '2150' }
        };
      }
      if (path === '/thorchain/queue/limit_swaps?limit=1000&offset=1000') {
        return {
          limit_swaps: Array.from({ length: 1000 }, (_, i) => ({ swap: { tx: { id: `LIM_P2_${i}` } } })),
          pagination: { has_next: true, offset: '1000', limit: '1000', total: '2150' }
        };
      }
      if (path === '/thorchain/queue/limit_swaps?limit=1000&offset=2000') {
        return {
          limit_swaps: Array.from({ length: 150 }, (_, i) => ({ swap: { tx: { id: `LIM_P3_${i}` } } })),
          pagination: { has_next: false, offset: '2000', limit: '1000', total: '2150' }
        };
      }
      if (path === '/thorchain/queue') return { outbound: 0 };
      return [];
    }
  });

  assert.equal(snap.payload.raw.limitSwaps.limit_swaps.length, 2150);
  assert.deepEqual(
    fetchedPaths.filter((p) => p.includes('limit_swaps')),
    [
      '/thorchain/queue/limit_swaps?limit=1000&offset=0',
      '/thorchain/queue/limit_swaps?limit=1000&offset=1000',
      '/thorchain/queue/limit_swaps?limit=1000&offset=2000'
    ]
  );
  // Only the genuine market streaming swap promotes to completedStreamingSwaps, not the leaked limit swap.
  assert.deepEqual(
    snap.payload.raw.completedStreamingSwaps.map((s) => s.tx_id),
    ['MARKET_MULTI_BLOCK']
  );
});
