import assert from 'node:assert/strict';
import test from 'node:test';

import {
  applyStatusHeadOverlay,
  buildChainStatuses,
  buildChurnStatus,
  buildStatusNetworkReadModel,
  getGovernanceVotes,
  getRecentStatusUpdates,
  isChainPausedExcludingPoolLp,
  isHeightMimirActive,
  isLiveHeadRecentForSigning,
  mergeStatusVotesOverlay,
  selectVisibleChainStatuses,
  summarizeNetwork
} from '../shared/status/model.js';

test('live status model contains only compact current network state', () => {
  const payload = buildStatusNetworkReadModel({
    generatedAt: '2026-07-21T12:00:01Z',
    networkSnapshot: {
      inbound_addresses: [{ chain: 'BTC' }, { chain: 'ETH', chain_trading_paused: true }],
      nodes: [
        { status: 'Active', version: '3.19.0', status_since: 900 },
        { status: 'Active', version: '3.19.0', status_since: 901 }
      ],
      mimir: { HALTCHURNING: 1 },
      lastblock: [
        { chain: 'BTC', thorchain: 1000, last_observed_in: 50, last_signed_out: 49 },
        { chain: 'ETH', thorchain: 1000, last_observed_in: 60, last_signed_out: 58 }
      ],
      network: { vaults_migrating: true },
      churns: [{ height: 900, date: 1_721_304_000_000_000_000 }],
      as_of: '2026-07-21T12:00:00Z',
      source: { live: 'thornode', churns: 'midgard' },
      partial: false,
      stale: false
    }
  });

  assert.equal(payload.network.height, 1000);
  assert.equal(payload.network.active_node_count, 2);
  assert.equal(payload.network.majority_version, '3.19.0');
  assert.equal(payload.network.summary.label, 'Degraded');
  assert.equal(payload.chains.length, 2);
  assert.equal(payload.churn.isPaused, true);
  assert.equal(payload.churn.isInProgress, true);
  assert.equal(payload.source.as_of, '2026-07-21T12:00:00.000Z');
  assert.equal(payload.block_production, undefined);
  assert.equal(payload.votes, undefined);
  assert.equal(payload.stuck_transactions, undefined);
  assert.ok(Buffer.byteLength(JSON.stringify(payload)) < 5_000);
});

test('live status reports a consensus stall even when every Mimir lane looks operational', () => {
  const payload = buildStatusNetworkReadModel({
    generatedAt: '2026-08-26T12:05:00Z',
    latestBlock: {
      height: 27_500_000,
      time: '2026-08-26T12:00:00Z',
      verified_at: '2026-08-26T12:05:00Z',
      catching_up: false,
      source: 'liquify-thorchain-block-headers'
    },
    networkSnapshot: {
      inbound_addresses: [{ chain: 'BTC' }, { chain: 'ETH' }],
      nodes: [{ status: 'Active', version: '3.20.0', status_since: 27_400_000 }],
      mimir: {
        HALTTRADING: 0,
        HALTSIGNING: 0,
        HALTCHAINGLOBAL: 0
      },
      lastblock: [
        { chain: 'BTC', thorchain: 27_500_000 },
        { chain: 'ETH', thorchain: 27_500_000 }
      ],
      churns: [],
      as_of: '2026-08-26T12:05:00Z',
      source: { live: 'thornode', churns: 'midgard' },
      partial: false,
      stale: false
    }
  });

  assert.equal(payload.network.consensus.state, 'stalled');
  assert.equal(payload.network.consensus.signing_blocks, false);
  assert.equal(payload.network.consensus.last_block_at, '2026-08-26T12:00:00.000Z');
  assert.equal(payload.network.consensus.block_age_seconds, 300);
  assert.equal(payload.network.summary.label, 'Stalled');
  assert.equal(payload.network.summary.tone, 'err');
});

test('consensus liveness separates normal slow blocks from delay and stall states', () => {
  const networkSnapshot = {
    inbound_addresses: [{ chain: 'BTC' }],
    nodes: [{ status: 'Active', version: '3.20.0' }],
    mimir: {},
    lastblock: [{ chain: 'BTC', thorchain: 100 }],
    churns: [],
    as_of: '2026-08-26T12:00:00Z'
  };
  const buildAt = (generatedAt) => buildStatusNetworkReadModel({
    generatedAt,
    latestBlock: { height: 100, time: '2026-08-26T12:00:00Z', verified_at: generatedAt, catching_up: false },
    networkSnapshot
  });

  assert.equal(buildAt('2026-08-26T12:00:29Z').network.consensus.state, 'signing');
  assert.equal(buildAt('2026-08-26T12:00:30Z').network.consensus.state, 'delayed');
  assert.equal(buildAt('2026-08-26T12:01:29Z').network.consensus.state, 'delayed');
  assert.equal(buildAt('2026-08-26T12:01:30Z').network.consensus.state, 'stalled');
  assert.equal(buildAt('2026-08-26T11:59:59Z').network.consensus.block_age_seconds, 0);
});

test('height Mimirs activate only after a positive activation height', () => {
  assert.equal(isHeightMimirActive(1, 100), true);
  assert.equal(isHeightMimirActive(101, 100), false);
  assert.equal(isHeightMimirActive(0, 100), false);
});

test('chain status keeps trading and LP actions distinct', () => {
  const rows = buildChainStatuses([
    {
      chain: 'BTC',
      halted: false,
      global_trading_paused: false,
      chain_trading_paused: false,
      chain_lp_actions_paused: true
    },
    {
      chain: 'ETH',
      halted: true,
      global_trading_paused: false,
      chain_trading_paused: true,
      chain_lp_actions_paused: false
    }
  ], {
    'PAUSELPDEPOSIT-ETH-USDC-0X123': 1
  }, [
    { chain: 'BTC', last_observed_in: 900, last_signed_out: 95, thorchain: 100 }
  ]);

  assert.deepEqual(rows[0], {
    chain: 'BTC',
    trading: 'enabled',
    deposits: 'paused',
    withdrawals: 'paused',
    lpActions: 'paused',
    signing: 'enabled',
    lastObservedIn: 900,
    lastSignedOut: 95,
    thorchainHeight: 100,
    tipHeight: 0,
    avgBlocksBehindTip: null,
    reportingValidators: 0,
    degraded: false
  });
  assert.equal(rows[1].trading, 'paused');
  assert.equal(rows[1].deposits, 'partial');
  assert.equal(rows[1].withdrawals, 'enabled');
  assert.equal(rows[1].lpActions, 'partial');
  assert.equal(rows[1].signing, 'enabled');
});

test('expected LP restrictions do not degrade the network', () => {
  const chains = buildChainStatuses([
    {
      chain: 'BTC',
      halted: false,
      global_trading_paused: false,
      chain_trading_paused: false,
      chain_lp_actions_paused: true
    },
    {
      chain: 'ETH',
      halted: false,
      global_trading_paused: false,
      chain_trading_paused: false,
      chain_lp_actions_paused: false
    }
  ], {
    'PAUSELPDEPOSIT-ETH-USDC-0X123': 1
  }, [
    { chain: 'BTC', thorchain: 100 },
    { chain: 'ETH', thorchain: 100 }
  ]);

  assert.deepEqual(chains.map((chain) => ({
    chain: chain.chain,
    lpActions: chain.lpActions,
    degraded: chain.degraded
  })), [
    { chain: 'BTC', lpActions: 'paused', degraded: false },
    { chain: 'ETH', lpActions: 'partial', degraded: false }
  ]);

  const summary = summarizeNetwork(chains);
  assert.equal(summary.label, 'Operational');
  assert.equal(summary.tone, 'ok');
  assert.deepEqual(summary.degradedChains, []);
  assert.equal(summary.lpEnabled, 0);
  assert.equal(summary.lpPartial, 1);
});

test('chain status does not fall back to stale observe-chain heights without scanner reports', () => {
  const rows = buildChainStatuses([
    { chain: 'BTC' },
    { chain: 'ETH' }
  ], {}, [
    { chain: 'BTC', thorchain: 100 },
    { chain: 'ETH', thorchain: 100 }
  ], [
    {
      status: 'Active',
      observe_chains: [
        { chain: 'BTC', height: 100 },
        { chain: 'ETH', height: 200 }
      ]
    },
    {
      status: 'Active',
      observe_chains: [
        { chain: 'BTC', height: 96 },
        { chain: 'ETH', height: 198 }
      ]
    },
    {
      status: 'Active',
      observe_chains: [{ chain: 'BTC', height: 94 }]
    },
    {
      status: 'Standby',
      observe_chains: [
        { chain: 'BTC', height: 1_000 },
        { chain: 'ETH', height: 1_000 }
      ]
    }
  ]);

  assert.deepEqual(rows.map((row) => ({
    chain: row.chain,
    tipHeight: row.tipHeight,
    avgBlocksBehindTip: row.avgBlocksBehindTip,
    reportingValidators: row.reportingValidators
  })), [
    { chain: 'BTC', tipHeight: 0, avgBlocksBehindTip: null, reportingValidators: 0 },
    { chain: 'ETH', tipHeight: 0, avgBlocksBehindTip: null, reportingValidators: 0 }
  ]);
});

test('chain status uses Bifrost scanner lag instead of stale observe-chain heights', () => {
  const rows = buildChainStatuses([
    { chain: 'SOL' }
  ], {}, [
    { chain: 'SOL', thorchain: 100 }
  ], [
    {
      node_address: 'thor1activea',
      status: 'Active',
      observe_chains: [{ chain: 'SOL', height: 1_000 }]
    },
    {
      node_address: 'thor1activeb',
      status: 'Active',
      observe_chains: [{ chain: 'SOL', height: 100 }]
    },
    {
      node_address: 'thor1standby',
      status: 'Standby',
      observe_chains: [{ chain: 'SOL', height: 2_000 }]
    }
  ], [
    {
      node_address: 'thor1activea',
      scanner: {
        SOL: {
          chain: 'SOL',
          chain_height: 2_000,
          block_scanner_height: 1_996,
          scanner_height_diff: 4,
          healthy: true
        }
      }
    },
    {
      node_address: 'thor1activeb',
      scanner: {
        SOL: {
          chain: 'SOL',
          chain_height: 2_000,
          block_scanner_height: 1_994,
          scanner_height_diff: 6,
          healthy: true
        }
      }
    },
    {
      node_address: 'thor1standby',
      scanner: {
        SOL: {
          chain: 'SOL',
          chain_height: 2_000,
          block_scanner_height: 1_000,
          scanner_height_diff: 1_000,
          healthy: false
        }
      }
    }
  ]);

  assert.deepEqual(rows.map((row) => ({
    chain: row.chain,
    tipHeight: row.tipHeight,
    avgBlocksBehindTip: row.avgBlocksBehindTip,
    reportingValidators: row.reportingValidators
  })), [
    { chain: 'SOL', tipHeight: 2_000, avgBlocksBehindTip: 5, reportingValidators: 2 }
  ]);
});

test('chain status excludes missing, invalid, and negative scanner diffs', () => {
  const rows = buildChainStatuses([{ chain: 'SOL' }], {}, [], [
    { node_address: 'thor1a', status: 'Active' },
    { node_address: 'thor1b', status: 'Active' },
    { node_address: 'thor1c', status: 'Active' },
    { node_address: 'thor1d', status: 'Active' }
  ], [
    { node_address: 'thor1a', scanner: { SOL: { chain_height: 500, scanner_height_diff: 1 } } },
    { node_address: 'thor1b', scanner: { SOL: { chain_height: 800, scanner_height_diff: -1 } } },
    { node_address: 'thor1c', scanner: { SOL: { chain_height: 900 } } },
    { node_address: 'thor1d', scanner: { SOL: { chain_height: 700, scanner_height_diff: 'bad' } } },
    { node_address: 'thor1unknown', scanner: { SOL: { chain_height: 1_000, scanner_height_diff: 99 } } }
  ]);

  assert.deepEqual(rows.map((row) => ({
    tipHeight: row.tipHeight,
    avgBlocksBehindTip: row.avgBlocksBehindTip,
    reportingValidators: row.reportingValidators
  })), [{ tipHeight: 500, avgBlocksBehindTip: 1, reportingValidators: 1 }]);
});

test('network summary is degraded when chain trading is unavailable', () => {
  const summary = summarizeNetwork([
    { chain: 'BTC', trading: 'enabled', deposits: 'enabled', withdrawals: 'enabled', lpActions: 'enabled', signing: 'enabled', degraded: false },
    { chain: 'SOL', trading: 'paused', deposits: 'paused', withdrawals: 'paused', lpActions: 'paused', signing: 'enabled', degraded: true }
  ]);

  assert.equal(summary.label, 'Degraded');
  assert.equal(summary.tradingEnabled, 1);
  assert.equal(summary.lpEnabled, 1);
  assert.equal(summary.signingEnabled, 2);
  assert.deepEqual(summary.degradedChains, ['SOL']);
});

test('a full chain halt blocks LP deposits and withdrawals even without PauseLP', () => {
  const [row] = buildChainStatuses([{
    chain: 'GAIA',
    halted: true,
    global_trading_paused: false,
    chain_trading_paused: true,
    chain_lp_actions_paused: false
  }], {
    HALTGAIACHAIN: 1
  }, [{ chain: 'GAIA', thorchain: 100 }]);

  assert.equal(row.deposits, 'paused');
  assert.equal(row.withdrawals, 'paused');
  assert.equal(row.lpActions, 'paused');
  assert.equal(row.signing, 'paused');
  assert.equal(row.degraded, true);
});

test('signing halts remain independent from trading and LP state', () => {
  const rows = buildChainStatuses([
    {
      chain: 'BTC',
      halted: false,
      global_trading_paused: false,
      chain_trading_paused: false,
      chain_lp_actions_paused: false
    },
    {
      chain: 'ETH',
      halted: false,
      global_trading_paused: false,
      chain_trading_paused: false,
      chain_lp_actions_paused: false
    }
  ], {
    HALTSIGNINGBTC: 1,
    HALTSIGNINGETH: 101
  }, [
    { chain: 'BTC', thorchain: 100 },
    { chain: 'ETH', thorchain: 100 }
  ]);

  assert.equal(rows[0].trading, 'enabled');
  assert.equal(rows[0].lpActions, 'enabled');
  assert.equal(rows[0].signing, 'paused');
  assert.equal(rows[0].degraded, true);
  assert.equal(rows[1].signing, 'enabled');
  assert.equal(rows[1].degraded, false);
});

test('churn status uses latest Midgard churn and height-aware halt state', () => {
  const now = Date.UTC(2026, 6, 12, 12);
  const timestampMs = now - (14 * 24 * 60 * 60 * 1000);
  const status = buildChurnStatus({ HALTCHURNING: 1 }, 200, [
    { height: '150', date: String(timestampMs * 1_000_000) },
    { height: '100', date: String((timestampMs - 1_000) * 1_000_000) }
  ], [], now);

  assert.equal(status.isPaused, true);
  assert.equal(status.lastChurnHeight, 150);
  assert.equal(status.lastChurnTimestampMs, timestampMs);
  assert.equal(status.blocksSince, 50);
  assert.equal(status.estimated, false);
});

test('churn status falls back to active-set height when history is unavailable', () => {
  const now = Date.UTC(2026, 6, 12, 12);
  const status = buildChurnStatus({ HALTCHURNING: 201 }, 200, [], [
    { status_since: 120 },
    { status_since: 180 }
  ], now);

  assert.equal(status.isPaused, false);
  assert.equal(status.lastChurnHeight, 180);
  assert.equal(status.lastChurnTimestampMs, now - 120_000);
  assert.equal(status.estimated, true);
});

test('churn status reports an active vault migration as a churn in progress', () => {
  const status = buildChurnStatus(
    { HALTCHURNING: 0 },
    200,
    [{ height: 150, date: '1721304000000000000' }],
    [],
    Date.UTC(2026, 6, 18, 12),
    { vaults_migrating: true }
  );

  assert.equal(status.isInProgress, true);
});

test('churn status reports the live Ready-validator keygen phase before vault migration', () => {
  const status = buildChurnStatus(
    { HALTCHURNING: 0 },
    27_629_640,
    [{ height: 26_771_307, date: '1782611628468671341' }],
    [{ status: 'Active', status_since: 26_771_307 }],
    Date.UTC(2026, 7, 31, 6, 41),
    { vaults_migrating: false },
    { nextChurnHeight: '27630267' },
    [
      { status: 'Active', status_since: 26_771_307 },
      { status: 'Ready', status_since: 27_614_427 }
    ]
  );

  assert.equal(status.isInProgress, true);
});

test('churn status ignores Ready-validator records that predate the last completed churn', () => {
  const status = buildChurnStatus(
    { HALTCHURNING: 0 },
    300,
    [{ height: 250, date: '1782611628468671341' }],
    [{ status: 'Active', status_since: 250 }],
    Date.UTC(2026, 7, 31, 6, 41),
    { vaults_migrating: false },
    {},
    [{ status: 'Ready', status_since: 200 }]
  );

  assert.equal(status.isInProgress, false);
});

test('churn status exposes the Midgard next-churn target and a live ETA', () => {
  const now = Date.UTC(2026, 7, 31, 12);
  const status = buildChurnStatus(
    { HALTCHURNING: 0, CHURNINTERVAL: 43_200 },
    200,
    [{ height: 150, date: String((now - 300_000) * 1_000_000) }],
    [],
    now,
    { vaults_migrating: false },
    { nextChurnHeight: '260' }
  );

  assert.equal(status.nextChurnHeight, 260);
  assert.equal(status.blocksRemaining, 60);
  assert.equal(status.nextChurnTimestampMs, now + (60 * 6_000));
  assert.equal(status.nextChurnSource, 'midgard');
});

test('churn status only computes a future fallback target from CHURNINTERVAL', () => {
  const now = Date.UTC(2026, 7, 31, 12);
  const future = buildChurnStatus(
    { CHURNINTERVAL: 100 },
    200,
    [{ height: 150, date: String((now - 300_000) * 1_000_000) }],
    [],
    now
  );
  const overdue = buildChurnStatus(
    { CHURNINTERVAL: 20 },
    200,
    [{ height: 150, date: String((now - 300_000) * 1_000_000) }],
    [],
    now
  );

  assert.equal(future.nextChurnHeight, 250);
  assert.equal(future.nextChurnSource, 'computed');
  assert.equal(overdue.nextChurnHeight, 0);
  assert.equal(overdue.nextChurnTimestampMs, 0);
  assert.equal(overdue.nextChurnSource, 'unavailable');
});

test('churn status keeps an exact-height target available as due now', () => {
  const now = Date.UTC(2026, 7, 31, 12);
  const status = buildChurnStatus(
    { HALTCHURNING: 0 },
    200,
    [],
    [],
    now,
    {},
    { nextChurnHeight: '200' }
  );

  assert.equal(status.nextChurnHeight, 200);
  assert.equal(status.blocksRemaining, 0);
  assert.equal(status.nextChurnTimestampMs, now);
  assert.equal(status.nextChurnSource, 'midgard');
});

test('churn status pauses when PauseChurnOnSigningHalt=1 and a connected chain has HALTSIGNING active', () => {
  const now = Date.UTC(2026, 11, 13, 12);
  const baseConstants = { int_64_values: { PauseChurnOnSigningHalt: 1 } };
  const chains = [{ chain: 'BTC' }, { chain: 'ETH' }];

  const pausedByChain = buildChurnStatus(
    { HALTCHURNING: 0, HALTSIGNINGBTC: 1 },
    29_080_000,
    [{ height: 29_000_000, date: String((now - 300_000) * 1_000_000) }],
    [],
    now,
    { vaults_migrating: false },
    { nextChurnHeight: '29080500' },
    [],
    { constants: baseConstants, chains }
  );
  assert.equal(pausedByChain.isPaused, true);
  assert.equal(pausedByChain.haltChurning, false);
  assert.equal(pausedByChain.pausedBySigningHalt, true);
  assert.equal(pausedByChain.pauseChurnOnSigningHalt, 1);
  assert.equal(pausedByChain.signingHaltGlobal, false);
  assert.deepEqual(pausedByChain.signingHaltedChains, ['BTC']);
  assert.equal(pausedByChain.pauseReason, 'signing_halt');

  // Mimir override PAUSECHURNONSIGNINGHALT=0 disables the constant default of 1.
  const disabledByMimir = buildChurnStatus(
    { HALTCHURNING: 0, HALTSIGNINGBTC: 1, PAUSECHURNONSIGNINGHALT: 0 },
    29_080_000,
    [],
    [],
    now,
    { vaults_migrating: false },
    {},
    [],
    { constants: baseConstants, chains }
  );
  assert.equal(disabledByMimir.isPaused, false);
  assert.equal(disabledByMimir.pausedBySigningHalt, false);
  assert.equal(disabledByMimir.pauseChurnOnSigningHalt, 0);

  // Global HALTSIGNING pauses churn; HALTOUTBOUND and unconnected chains do not.
  const pausedByGlobal = buildChurnStatus(
    { HALTCHURNING: 0, HALTSIGNING: 1 },
    29_080_000,
    [],
    [],
    now,
    { vaults_migrating: false },
    {},
    [],
    { constants: baseConstants, chains }
  );
  assert.equal(pausedByGlobal.isPaused, true);
  assert.equal(pausedByGlobal.signingHaltGlobal, true);
  assert.equal(pausedByGlobal.pausedBySigningHalt, true);

  const notPausedByOutboundOrUnconnected = buildChurnStatus(
    { HALTCHURNING: 0, HALTOUTBOUNDBTC: 1, HALTSIGNINGTERRA: 1, HALTSIGNINGBTC: 29_080_001 },
    29_080_000,
    [],
    [],
    now,
    { vaults_migrating: false },
    {},
    [],
    { constants: baseConstants, chains }
  );
  assert.equal(notPausedByOutboundOrUnconnected.isPaused, false);
  assert.equal(notPausedByOutboundOrUnconnected.pausedBySigningHalt, false);

  // An already-migrating churn is not overridden as paused by PauseChurnOnSigningHalt.
  const migrating = buildChurnStatus(
    { HALTCHURNING: 0, HALTSIGNINGBTC: 1 },
    29_080_000,
    [],
    [],
    now,
    { vaults_migrating: true },
    {},
    [],
    { constants: baseConstants, chains }
  );
  assert.equal(migrating.isInProgress, true);
  assert.equal(migrating.isPaused, false);
  assert.equal(migrating.pausedBySigningHalt, false);
});

test('status network read model propagates PauseChurnOnSigningHalt from networkSnapshot constants', () => {
  const model = buildStatusNetworkReadModel({
    generatedAt: '2026-12-13T12:00:00Z',
    networkSnapshot: {
      inbound_addresses: [
        { chain: 'BTC', halted: true, chain_trading_paused: true, chain_lp_actions_paused: false },
        { chain: 'ETH', halted: false, chain_trading_paused: false, chain_lp_actions_paused: false }
      ],
      mimir: { HALTCHURNING: 0, HALTSIGNINGBTC: 1 },
      constants: { int_64_values: { PauseChurnOnSigningHalt: 1 } },
      lastblock: [
        { chain: 'BTC', thorchain: 29_080_000, last_observed_in: 980_000, last_signed_out: 979_999 },
        { chain: 'ETH', thorchain: 29_080_000, last_observed_in: 26_622_000, last_signed_out: 26_622_000 }
      ],
      nodes: [{ status: 'Active', version: '3.22.2', status_since: 28_766_910 }],
      network: { vaults_migrating: false },
      churns: [{ height: '28766910', date: String(Date.UTC(2026, 10, 21, 0) * 1_000_000) }]
    }
  });

  assert.equal(model.churn.isPaused, true);
  assert.equal(model.churn.pausedBySigningHalt, true);
  assert.deepEqual(model.churn.signingHaltedChains, ['BTC']);
  assert.equal(model.churn.pauseChurnOnSigningHalt, 1);
});

test('status updates translate effective halt values into plain language', () => {
  const updates = getRecentStatusUpdates([
    {
      mimir_key: 'HALTBASETRADING',
      effective_history: [{ effective_value: '1', block_time: '2026-07-10T09:00:00Z', height: 20 }]
    },
    {
      mimir_key: 'HALTGAIATRADING',
      effective_history: [{ effective_value: '0', block_time: '2026-07-11T09:00:00Z', height: 30 }]
    }
  ]);

  assert.equal(updates[0].description, 'GAIA trading resumed');
  assert.equal(updates[0].tone, 'ok');
  assert.equal(updates[1].description, 'BASE trading halted');
});

test('network changes include newer effective non-halt Mimirs', () => {
  const updates = getRecentStatusUpdates([
    {
      mimir_key: 'HALTBASETRADING',
      effective_history: [{ effective_value: '1', block_time: '2026-07-17T16:30:00Z', height: 100 }]
    },
    {
      mimir_key: 'ADVSWAPQUEUERAPIDSWAPMAX',
      effective_history: [{ effective_value: '3', block_time: '2026-07-24T20:21:00Z', height: 200 }]
    }
  ]);

  assert.deepEqual(updates.map((update) => update.key), [
    'ADVSWAPQUEUERAPIDSWAPMAX',
    'HALTBASETRADING'
  ]);
  assert.equal(updates[0].description, 'ADVSWAPQUEUERAPIDSWAPMAX set to 3');
  assert.equal(updates[0].tone, 'ok');
});

test('status updates keep only the newest observation of the same effective state', () => {
  const updates = getRecentStatusUpdates([
    {
      mimir_key: 'HALTCHURNING',
      effective_history: [
        { effective_value: '1', block_time: '2026-07-10T09:00:00Z', height: 20 },
        { effective_value: '1', block_time: '2026-07-09T09:00:00Z', height: 10 }
      ]
    }
  ]);

  assert.equal(updates.length, 1);
  assert.equal(updates[0].description, 'Validator churning paused');
  assert.equal(updates[0].height, 20);
});

test('governance votes are newest first with bounded progress', () => {
  const votes = getGovernanceVotes([
    {
      mimir_key: 'ADR26',
      mimir_category: 'economic',
      leader_value: '1',
      leader_count: 80,
      consensus_threshold: 67,
      consensus_ready: true,
      latest_vote_at: '2026-07-02T00:00:00Z'
    },
    {
      mimir_key: 'CONFIG',
      mimir_category: 'economic',
      leader_value: '10',
      leader_count: 20,
      consensus_threshold: 67,
      consensus_ready: false,
      latest_vote_at: '2026-07-03T00:00:00Z'
    },
    {
      mimir_key: 'EMPTY',
      mimir_category: 'economic',
      leader_value: '',
      leader_count: 0,
      consensus_threshold: 67,
      consensus_ready: false,
      latest_vote_at: '2026-07-04T00:00:00Z'
    }
  ]);

  assert.equal(votes[0].key, 'CONFIG');
  assert.equal(votes[1].progress, 100);
});


test('inconsistent API and header heights indicate a source problem, not a consensus stall', () => {
  const payload = buildStatusNetworkReadModel({
    generatedAt: '2026-09-23T21:08:34.910Z',
    latestBlock: { height: 27957787, time: '2026-09-23T21:05:44.000Z' },
    networkSnapshot: {
      lastblock: [{ chain: 'BTC', thorchain: 27943798 }],
      field_meta: { lastblock: { status: 'fresh', fetched_at: '2026-09-23T21:08:30Z' } },
      inbound_addresses: [{ chain: 'BTC' }], nodes: [], mimir: {}, churns: [],
      as_of: '2026-09-23T21:08:30Z', stale: false
    }
  });
  assert.equal(payload.network.consensus.state, 'unknown');
  assert.notEqual(payload.network.summary.label, 'Stalled');
  assert.equal(payload.partial, true);
});

test('expired scanner data is not presented as current chain lag', () => {
  const payload = buildStatusNetworkReadModel({
    generatedAt: '2026-09-23T21:08:34.910Z',
    networkSnapshot: {
      lastblock: [{ chain: 'BTC', thorchain: 27957812 }],
      field_meta: { bifrost_scanners: { status: 'reused', fetched_at: '2026-09-23T20:43:22Z', cadence_ms: 300000 } },
      inbound_addresses: [{ chain: 'BTC' }], nodes: [{node_address: 'thor1active', status: 'Active'}], mimir: {}, churns: [],
      bifrost_scanners: [{node_address: 'thor1active', scanner: {BTC: {chain_height: 968317, scanner_height_diff: 0}}}],
      as_of: '2026-09-23T21:08:30Z', stale: false
    }
  });
  assert.equal(payload.chains[0].avgBlocksBehindTip, null);
  assert.equal(payload.chains[0].tipHeight, 0);
  assert.equal(payload.partial, true);
  assert.match(payload.warnings.join(' '), /scanner data is delayed/);
});

test('aged headers require a fresh synced RPC observation before claiming a stall', () => {
  for (const verification of [
    {},
    { verified_at: '2026-09-23T21:00:00Z', catching_up: false },
    { verified_at: '2026-09-23T21:08:30Z', catching_up: true }
  ]) {
    const payload = buildStatusNetworkReadModel({
      generatedAt: '2026-09-23T21:08:35Z',
      latestBlock: { height: 27957812, time: '2026-09-23T21:00:00Z', ...verification },
      networkSnapshot: {
        lastblock: [{ chain: 'BTC', thorchain: 27957812 }],
        inbound_addresses: [{ chain: 'BTC' }], nodes: [], mimir: {}, churns: [],
        as_of: '2026-09-23T21:08:30Z', stale: false
      }
    });
    assert.equal(payload.network.consensus.state, 'unknown');
    assert.equal(payload.partial, true);
  }
});

test('applyStatusHeadOverlay live-updates height, block age, and churn countdown with recency signing guard (M2)', () => {
  const nowMs = Date.parse('2026-12-05T12:00:10.000Z');
  const base = {
    network: {
      height: 1_000,
      summary: { total: 2, tradingEnabled: 2, tone: 'err', label: 'Stalled' },
      consensus: {
        state: 'stalled',
        signing_blocks: false,
        last_block_at: '2026-12-05T11:55:00.000Z',
        block_age_seconds: 310
      }
    },
    chains: [
      { chain: 'BTC', trading: 'enabled', deposits: 'enabled', withdrawals: 'enabled', lpActions: 'enabled', signing: 'enabled', degraded: false },
      { chain: 'ETH', trading: 'enabled', deposits: 'enabled', withdrawals: 'enabled', lpActions: 'enabled', signing: 'enabled', degraded: false }
    ],
    churn: {
      lastChurnHeight: 900,
      nextChurnHeight: 1_100,
      blocksSince: 100,
      blocksRemaining: 100,
      nextChurnTimestampMs: nowMs + 600_000
    }
  };

  // Old replayed head (45s old, outside 30s recency window) MUST NOT turn Status green
  const oldHeadMs = nowMs - 45_000;
  assert.equal(isLiveHeadRecentForSigning({ height: 1_001, time_ms: oldHeadMs }, nowMs), false);
  const afterOldReplay = applyStatusHeadOverlay(base, {
    height: 1_001,
    time: new Date(oldHeadMs).toISOString(),
    time_ms: oldHeadMs
  }, nowMs);
  assert.equal(afterOldReplay.network.height, 1_001);
  assert.equal(afterOldReplay.network.consensus.state, 'stalled');
  assert.equal(afterOldReplay.network.consensus.signing_blocks, false);
  assert.equal(afterOldReplay.network.summary.label, 'Stalled');
  assert.equal(afterOldReplay.churn.blocksSince, 101);
  assert.equal(afterOldReplay.churn.blocksRemaining, 99);
  assert.equal(afterOldReplay.churn.nextChurnTimestampMs, oldHeadMs + (99 * 6_000));

  // Far-future head (>5s ahead) MUST NOT turn Status green
  const futureHeadMs = nowMs + 30_000;
  assert.equal(isLiveHeadRecentForSigning({ height: 1_002, time_ms: futureHeadMs }, nowMs), false);
  const afterFuture = applyStatusHeadOverlay(base, {
    height: 1_002,
    time_ms: futureHeadMs
  }, nowMs);
  assert.equal(afterFuture.network.consensus.state, 'stalled');

  // Fresh recent head (4s old) confirms state: 'signing' and restores operational summary
  const freshHeadMs = nowMs - 4_000;
  assert.equal(isLiveHeadRecentForSigning({ height: 1_001, time_ms: freshHeadMs }, nowMs), true);
  const afterFresh = applyStatusHeadOverlay(base, {
    height: 1_001,
    time: new Date(freshHeadMs).toISOString(),
    time_ms: freshHeadMs
  }, nowMs);
  assert.equal(afterFresh.network.height, 1_001);
  assert.equal(afterFresh.network.consensus.state, 'signing');
  assert.equal(afterFresh.network.consensus.signing_blocks, true);
  assert.equal(afterFresh.network.consensus.last_block_at, new Date(freshHeadMs).toISOString());
  assert.equal(afterFresh.network.consensus.block_age_seconds, 4);
  assert.equal(afterFresh.network.summary.label, 'Operational');
  assert.equal(afterFresh.network.summary.tone, 'ok');
  assert.equal(afterFresh.churn.blocksSince, 101);
  assert.equal(afterFresh.churn.blocksRemaining, 99);
  assert.equal(afterFresh.churn.nextChurnTimestampMs, freshHeadMs + (99 * 6_000));

  // Client-side overlay MUST NEVER trigger 'stalled' on an aged head
  const unknownBase = {
    ...base,
    network: {
      ...base.network,
      summary: { total: 2, tradingEnabled: 2, tone: 'ok', label: 'Operational' },
      consensus: { state: 'unknown', signing_blocks: null, last_block_at: null, block_age_seconds: null }
    }
  };
  const agedHeadMs = nowMs - 180_000;
  const afterAged = applyStatusHeadOverlay(unknownBase, {
    height: 1_001,
    time_ms: agedHeadMs
  }, nowMs);
  assert.equal(afterAged.network.consensus.state, 'unknown');
  assert.notEqual(afterAged.network.consensus.state, 'stalled');

  // Rewind protection: lower height head is ignored
  assert.equal(applyStatusHeadOverlay(afterFresh, { height: 999, time_ms: nowMs - 1_000 }, nowMs), afterFresh);
});

test('mergeStatusVotesOverlay updates governance and status updates cleanly without touching stuck transactions', () => {
  const dashboard = {
    stuck_transactions: { count: 2, transactions: [{ tx_id: 'KEEP_ME' }] },
    votes: { governance: [], status_updates: [] },
    sources: { votes: { provider: 'boonetools-node-votes', as_of: '2026-12-05T12:00:00.000Z' } }
  };
  const fresherVotes = {
    as_of: '2026-12-05T12:00:20.000Z',
    stats: { latest_vote_at: '2026-12-05T12:00:18.000Z' },
    by_vote: [{
      mimir_key: 'SYSTEMINCOMEBURNRATEBPS',
      mimir_category: 'economic',
      leader_value: '500',
      leader_count: 70,
      consensus_threshold: 67,
      consensus_ready: true,
      latest_vote_at: '2026-12-05T12:00:18.000Z',
      latest_height: 28_000_001,
      effective_history: [{
        effective_value: '500',
        block_time: '2026-12-05T12:00:18.000Z',
        height: 28_000_001,
        tx_id: 'TXVOTE1'
      }]
    }]
  };

  const merged = mergeStatusVotesOverlay(dashboard, fresherVotes);
  assert.equal(merged.votes.governance.length, 1);
  assert.equal(merged.votes.governance[0].key, 'SYSTEMINCOMEBURNRATEBPS');
  assert.equal(merged.votes.status_updates.length, 1);
  assert.equal(merged.stuck_transactions, dashboard.stuck_transactions);

  // Older votes payload must not overwrite newer dashboard votes
  const olderVotes = { ...fresherVotes, as_of: '2026-12-05T11:59:00.000Z', by_vote: [] };
  assert.equal(mergeStatusVotesOverlay(merged, olderVotes), merged);
});

test('status network model and live head overlay track approved scheduled upgrades', () => {
  const baseTime = Date.UTC(2026, 11, 8, 3, 0, 0);
  const live = buildStatusNetworkReadModel({
    generatedAt: new Date(baseTime).toISOString(),
    networkSnapshot: {
      inbound_addresses: [{ chain: 'BTC', halted: false }],
      lastblock: [{ chain: 'BTC', thorchain: 29_000_000 }],
      nodes: [{ status: 'Active', version: '3.21.6' }],
      mimir: {},
      upgrade_proposals: [
        { name: '3.21.6', height: 28_900_000, approved: true, approved_percent: '90', approvers: ['a'] },
        { name: '3.23.0', height: 29_100_000, approved: false, approved_percent: '35', approvers: ['a'] },
        { name: '3.22.0', height: 29_048_000, approved: true, approved_percent: '74.74', approvers: Array(71).fill('thor1x') }
      ]
    }
  });

  assert.equal(live.network.scheduled_upgrade?.display_version, 'v3.22.0');
  assert.equal(live.network.scheduled_upgrade?.height, 29_048_000);
  assert.equal(live.network.scheduled_upgrade?.blocks_remaining, 48_000);
  assert.equal(live.network.scheduled_upgrade?.approver_count, 71);
  assert.equal(live.network.scheduled_upgrade?.eta_ms, baseTime + (48_000 * 6_000));

  const nextHeadMs = baseTime + 60_000;
  const overlaid = applyStatusHeadOverlay(live, { height: 29_000_010, time_ms: nextHeadMs }, nextHeadMs);
  assert.equal(overlaid.network.scheduled_upgrade?.blocks_remaining, 47_990);
  assert.equal(overlaid.network.scheduled_upgrade?.eta_ms, nextHeadMs + (47_990 * 6_000));

  const reached = applyStatusHeadOverlay(live, { height: 29_048_000, time_ms: nextHeadMs }, nextHeadMs);
  assert.equal(reached.network.scheduled_upgrade, null);
});

test('status and nodes compute identical upgrade and churn ETAs from observed post-churn block time', async () => {
  const { normalizeNodesDashboard } = await import('../src/lib/nodes/model.js');
  const lastChurnHeight = 28_766_910;
  const currentHeight = 29_014_383;
  const elapsedBlocks = currentHeight - lastChurnHeight;
  const observedSpb = 6.14;
  const headTimeMs = Date.UTC(2026, 11, 9, 2, 0, 0);
  const lastChurnMs = Math.round(headTimeMs - (elapsedBlocks * observedSpb * 1_000));
  const upgradeProposals = [
    { name: '3.22.0', height: 29_048_000, approved: true, approved_percent: '74.74', approvers: Array(71).fill('thor1x') }
  ];
  const churns = [{ height: String(lastChurnHeight), date: String(BigInt(lastChurnMs) * 1_000_000n) }];
  const networkSnapshot = {
    as_of: new Date(headTimeMs).toISOString(),
    inbound_addresses: [{ chain: 'BTC', halted: false }],
    lastblock: [{ chain: 'BTC', thorchain: currentHeight }],
    nodes: [{ node_address: 'thor1a', status: 'Active', version: '3.21.6', total_bond: '100000000000000' }],
    mimir: { HALTCHURNING: 0, CHURNINTERVAL: 43_200 },
    midgard_network: { nextChurnHeight: String(currentHeight + 10_000) },
    churns,
    upgrade_proposals: upgradeProposals
  };

  const statusLive = buildStatusNetworkReadModel({
    generatedAt: new Date(headTimeMs + 4_000).toISOString(),
    latestBlock: { height: currentHeight, time: new Date(headTimeMs).toISOString(), verified_at: new Date(headTimeMs + 500).toISOString(), catching_up: false },
    networkSnapshot
  });

  const liveHead = { height: currentHeight, time: new Date(headTimeMs).toISOString(), time_ms: headTimeMs };
  const nodesModel = normalizeNodesDashboard({
    snapshot: networkSnapshot,
    statusLive,
    liveHead,
    nowMs: headTimeMs + 14_000
  });

  assert.ok(Math.abs(statusLive.churn.secondsPerBlock - observedSpb) < 1e-4);
  assert.equal(statusLive.churn.secondsPerBlock, nodesModel.churn.secondsPerBlock);
  assert.equal(statusLive.network.scheduled_upgrade.eta_ms, nodesModel.nextUpgrade.etaMs);
  assert.equal(statusLive.churn.nextChurnTimestampMs, nodesModel.churn.nextChurnEtaMs);

  // Advancing wall-clock nowMs between blocks must not shift Nodes' block-anchored ETA.
  const nodesLaterWallClock = normalizeNodesDashboard({
    snapshot: networkSnapshot,
    statusLive,
    liveHead,
    nowMs: headTimeMs + 30_000
  });
  assert.equal(nodesLaterWallClock.nextUpgrade.etaMs, nodesModel.nextUpgrade.etaMs);
  assert.equal(nodesLaterWallClock.churn.nextChurnEtaMs, nodesModel.churn.nextChurnEtaMs);

  // Live head overlay preserves exact parity with Nodes on the next block.
  const nextHeadMs = headTimeMs + 6_200;
  const nextHead = { height: currentHeight + 1, time: new Date(nextHeadMs).toISOString(), time_ms: nextHeadMs };
  const overlaidStatus = applyStatusHeadOverlay(statusLive, nextHead, nextHeadMs + 1_000);
  const overlaidNodes = normalizeNodesDashboard({
    snapshot: networkSnapshot,
    statusLive: overlaidStatus,
    liveHead: nextHead,
    nowMs: nextHeadMs + 1_000
  });
  assert.equal(overlaidStatus.network.scheduled_upgrade.eta_ms, overlaidNodes.nextUpgrade.etaMs);
  assert.equal(overlaidStatus.churn.nextChurnTimestampMs, overlaidNodes.churn.nextChurnEtaMs);
});

test('selectVisibleChainStatuses defaults to paused chains only while ignoring pool LP pauses', () => {
  const chains = buildChainStatuses(
    [
      { chain: 'AVAX', halted: false }, // pool LP pause only -> partial -> NOT paused
      { chain: 'BTC', halted: false, chain_trading_paused: true }, // trading paused -> paused
      { chain: 'ETH', halted: false }, // outbound signing paused via mimir -> paused
      { chain: 'LTC', halted: false, chain_lp_actions_paused: true }, // chain-level LP pause -> paused
      { chain: 'SOL', halted: false } // fully enabled -> NOT paused
    ],
    {
      'PAUSELPDEPOSIT-AVAX-AVAX': 1,
      HALTSIGNINGETH: 1
    },
    [{ chain: 'BTC', thorchain: 29_080_000 }]
  );

  const byChain = new Map(chains.map((c) => [c.chain, c]));
  assert.equal(byChain.get('AVAX').lpActions, 'partial');
  assert.equal(isChainPausedExcludingPoolLp(byChain.get('AVAX')), false);
  assert.equal(isChainPausedExcludingPoolLp(byChain.get('BTC')), true);
  assert.equal(isChainPausedExcludingPoolLp(byChain.get('ETH')), true);
  assert.equal(isChainPausedExcludingPoolLp(byChain.get('LTC')), true);
  assert.equal(isChainPausedExcludingPoolLp(byChain.get('SOL')), false);

  const collapsed = selectVisibleChainStatuses(chains, false);
  assert.equal(collapsed.totalCount, 5);
  assert.equal(collapsed.pausedCount, 3);
  assert.equal(collapsed.hiddenCount, 2);
  assert.deepEqual(collapsed.visible.map((c) => c.chain), ['BTC', 'ETH', 'LTC']);

  const expanded = selectVisibleChainStatuses(chains, true);
  assert.equal(expanded.hiddenCount, 0);
  assert.deepEqual(expanded.visible.map((c) => c.chain), ['AVAX', 'BTC', 'ETH', 'LTC', 'SOL']);
});
