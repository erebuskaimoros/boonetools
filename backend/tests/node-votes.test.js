import assert from 'node:assert/strict';
import test from 'node:test';

function event(type, attrs) {
  return {
    type,
    attributes: Object.entries(attrs).map(([key, value]) => ({
      key,
      value: String(value)
    }))
  };
}

test('parseNodeVoteEvents extracts set_node_mimir votes', async () => {
  process.env.DATABASE_URL ||= 'postgresql://boonetools:test@127.0.0.1:5433/boonetools';
  const { parseNodeVoteEvents } = await import('../src/shared/node-votes.js');

  const rows = parseNodeVoteEvents([
    event('set_node_mimir', {
      key: 'L1SlipMinBps',
      value: '15',
      address: 'thor1nodeaddressxxxxxxxxxxxxxxxxxxxxxxxxxxx'
    }),
    event('swap', {
      id: 'ignored'
    })
  ], {
    txId: 'abc123',
    txIndex: 4,
    height: 123,
    blockTime: '2026-05-26T00:00:00.000Z',
    source: 'test'
  });

  assert.equal(rows.length, 1);
  assert.equal(rows[0].event_key, 'ABC123:0');
  assert.equal(rows[0].mimir_key, 'L1SLIPMINBPS');
  assert.equal(rows[0].vote_value, '15');
  assert.equal(rows[0].vote_value_numeric, '15');
  assert.equal(rows[0].node_address, 'thor1nodeaddressxxxxxxxxxxxxxxxxxxxxxxxxxxx');
  assert.equal(rows[0].height, 123);
  assert.equal(rows[0].source, 'test');
});

test('parseNodeVoteEvents extracts validator upgrade approval changes', async () => {
  process.env.DATABASE_URL ||= 'postgresql://boonetools:test@127.0.0.1:5433/boonetools';
  const { parseNodeVoteEvents } = await import('../src/shared/node-votes.js');

  const rows = parseNodeVoteEvents([
    event('approve_upgrade', {
      name: '3.20.0',
      thor_address: 'thor1approverxxxxxxxxxxxxxxxxxxxxxxxxxxxx'
    }),
    event('reject_upgrade', {
      name: '3.20.0',
      thor_address: 'thor1rejecterxxxxxxxxxxxxxxxxxxxxxxxxxxxx'
    })
  ], {
    txId: 'upgrade123',
    txIndex: 2,
    height: 27500000,
    blockTime: '2026-08-19T12:00:00.000Z',
    source: 'test'
  });

  assert.equal(rows.length, 2);
  assert.deepEqual(rows.map((row) => row.mimir_key), [
    'UPGRADE-3.20.0',
    'UPGRADE-3.20.0'
  ]);
  assert.deepEqual(rows.map((row) => row.vote_value), ['approve', 'reject']);
  assert.equal(rows[0].node_address, 'thor1approverxxxxxxxxxxxxxxxxxxxxxxxxxxxx');
  assert.equal(rows[1].node_address, 'thor1rejecterxxxxxxxxxxxxxxxxxxxxxxxxxxxx');
  assert.equal(rows[0].vote_value_numeric, null);
  assert.equal(rows[0].event_key, 'UPGRADE123:0');
  assert.equal(rows[1].event_key, 'UPGRADE123:1');
});

test('fetchCurrentUpgradeProposals treats a null THORNode response as no active proposals', async () => {
  process.env.DATABASE_URL ||= 'postgresql://boonetools:test@127.0.0.1:5433/boonetools';
  const { fetchCurrentUpgradeProposals } = await import('../src/shared/node-votes.js');

  const proposals = await fetchCurrentUpgradeProposals({
    fetcher: async () => null
  });

  assert.deepEqual(proposals, []);
});

test('upgrade events without a transaction hash retain collision-safe identities', async () => {
  process.env.DATABASE_URL ||= 'postgresql://boonetools:test@127.0.0.1:5433/boonetools';
  const { parseNodeVoteEvents } = await import('../src/shared/node-votes.js');
  const rows = parseNodeVoteEvents([
    event('approve_upgrade', { name: '3.20.0', thor_address: 'thor1approver' }),
    event('reject_upgrade', { name: '3.20.0', thor_address: 'thor1rejecter' })
  ], { height: 123, source: 'ws' });

  assert.notEqual(rows[0].event_key, rows[1].event_key);
  assert.match(rows[0].event_key, /approve_upgrade:thor1approver:3\.20\.0/);
  assert.match(rows[1].event_key, /reject_upgrade:thor1rejecter:3\.20\.0/);
});

test('parseNodeVoteTxSearchTx handles tx_search rows', async () => {
  process.env.DATABASE_URL ||= 'postgresql://boonetools:test@127.0.0.1:5433/boonetools';
  const { parseNodeVoteTxSearchTx } = await import('../src/shared/node-votes.js');

  const rows = parseNodeVoteTxSearchTx({
    hash: 'def456',
    height: '456',
    index: 2,
    tx_result: {
      events: [
        event('message', { action: '/types.MsgMimir' }),
        event('set_node_mimir', {
          key: 'ADR25',
          value: '1',
          address: 'thor1operatorvoteaddressxxxxxxxxxxxxxxxx'
        })
      ]
    }
  }, '2026-05-26T01:00:00.000Z');

  assert.equal(rows.length, 1);
  assert.equal(rows[0].event_key, 'DEF456:1');
  assert.equal(rows[0].height, 456);
  assert.equal(rows[0].event_index, 1);
  assert.equal(rows[0].mimir_key, 'ADR25');
  assert.equal(rows[0].block_time, '2026-05-26T01:00:00.000Z');
});

test('Cosmos transaction responses paginate and preserve vote timestamps', async () => {
  process.env.DATABASE_URL ||= 'postgresql://boonetools:test@127.0.0.1:5433/boonetools';
  const {
    fetchNodeVoteCosmosTxs,
    parseNodeVoteCosmosTxResponse
  } = await import('../src/shared/node-votes.js');
  const makeResponse = (txhash, height, timestamp, key) => ({
    txhash,
    height: String(height),
    timestamp,
    events: [event('set_node_mimir', {
      key,
      value: '1',
      address: 'thor1operatorvoteaddressxxxxxxxxxxxxxxxx'
    })]
  });
  const pages = [
    {
      total: '3',
      tx_responses: [
        makeResponse('abc123', 100, '2026-07-27T12:00:00Z', 'HALTBTCTRADING'),
        makeResponse('def456', 101, '2026-07-27T12:01:00Z', 'PAUSELP')
      ]
    },
    {
      total: '3',
      tx_responses: [
        makeResponse('ghi789', 102, '2026-07-27T12:02:00Z', 'HALTSIGNING')
      ]
    }
  ];
  const calls = [];

  const result = await fetchNodeVoteCosmosTxs(
    { startHeight: 100, endHeight: 102 },
    {
      limit: 2,
      fetchPage: async (page) => {
        calls.push(page);
        return pages[page - 1];
      }
    }
  );

  assert.deepEqual(calls, [1, 2]);
  assert.equal(result.total, 3);
  assert.equal(result.txs.length, 3);
  assert.deepEqual(result.rows.map((row) => row.mimir_key), [
    'HALTBTCTRADING',
    'PAUSELP',
    'HALTSIGNING'
  ]);
  assert.equal(result.rows[2].block_time, '2026-07-27T12:02:00.000Z');
  assert.equal(result.rows[2].source, 'rpc');

  assert.equal(parseNodeVoteCosmosTxResponse({ events: [] }).length, 0);
});

test('height lookup recovers from one path-specific archive block failure', async () => {
  process.env.DATABASE_URL ||= 'postgresql://boonetools:test@127.0.0.1:5433/boonetools';
  const { findNodeVotesStartHeight } = await import('../src/shared/node-votes.js');
  const times = new Map([
    [100, '2026-07-27T12:00:00Z'],
    [101, '2026-07-27T12:00:06Z'],
    [103, '2026-07-27T12:00:18Z'],
    [104, '2026-07-27T12:00:24Z']
  ]);
  const calls = [];
  const status = {
    result: {
      sync_info: {
        earliest_block_height: '100',
        earliest_block_time: times.get(100),
        latest_block_height: '104',
        latest_block_time: times.get(104)
      }
    }
  };

  const height = await findNodeVotesStartHeight(
    '2026-07-27T12:00:12Z',
    status,
    {
      fetchBlockTime: async (blockHeight) => {
        calls.push(blockHeight);
        if (blockHeight === 102) throw new Error('Too many hops');
        return times.get(blockHeight);
      }
    }
  );

  assert.equal(height, 102);
  assert.deepEqual(calls.slice(0, 2), [102, 101]);
});

test('resolveNodeVoteBackfillWindow uses recent lookback when votes already exist', async () => {
  process.env.DATABASE_URL ||= 'postgresql://boonetools:test@127.0.0.1:5433/boonetools';
  const { resolveNodeVoteBackfillWindow } = await import('../src/shared/node-votes.js');

  const rolling = resolveNodeVoteBackfillWindow({
    endTime: '2026-06-26T13:00:00.000Z',
    latestStoredTime: '2026-06-21T11:51:30.465Z'
  });

  assert.equal(rolling.mode, 'rolling');
  assert.equal(rolling.lookbackDays, 14);
  assert.equal(rolling.startTime, '2026-06-07T11:51:30.465Z');
  assert.equal(rolling.endTime, '2026-06-26T13:00:00.000Z');

  const initial = resolveNodeVoteBackfillWindow({
    endTime: '2026-06-26T13:00:00.000Z',
    latestStoredTime: ''
  });

  assert.equal(initial.mode, 'full');
  assert.equal(initial.startTime, '2025-12-26T13:00:00.000Z');
});

test('buildValueBreakdown leads with largest vote count, not current value', async () => {
  process.env.DATABASE_URL ||= 'postgresql://boonetools:test@127.0.0.1:5433/boonetools';
  const { buildValueBreakdown } = await import('../src/handlers/node-votes.js');

  const rows = [
    ...Array.from({ length: 28 }, (_, index) => ({
      vote_value: '0',
      node_address: `thor-node-zero-${index}`,
      operator_address: `thor-operator-zero-${index}`
    })),
    ...Array.from({ length: 12 }, (_, index) => ({
      vote_value: '7',
      node_address: `thor-node-seven-${index}`,
      operator_address: `thor-operator-seven-${index}`
    }))
  ];

  const values = buildValueBreakdown(rows, 7, 92, 62);

  assert.equal(values[0].value, '0');
  assert.equal(values[0].count, 28);
  assert.equal(values[1].value, '7');
  assert.equal(values[1].count, 12);
  assert.equal(values[1].is_active, true);
});

test('buildValueBreakdown retains every active voter for the status display', async () => {
  process.env.DATABASE_URL ||= 'postgresql://boonetools:test@127.0.0.1:5433/boonetools';
  const { buildValueBreakdown } = await import('../src/handlers/node-votes.js');
  const rows = Array.from({ length: 14 }, (_, index) => ({
    node_address: `thor-node-${index + 1}`,
    operator_address: `thor-operator-${index + 1}`,
    vote_value: '1'
  }));

  const [value] = buildValueBreakdown(rows, '1', 14, 10);

  assert.equal(value.nodes.length, 14);
  assert.equal(value.operators.length, 14);
});

test('classifyMimirKey mirrors operational and economic mimir behavior', async () => {
  process.env.DATABASE_URL ||= 'postgresql://boonetools:test@127.0.0.1:5433/boonetools';
  const { classifyMimirKey } = await import('../src/handlers/node-votes.js');

  assert.equal(classifyMimirKey('WASMARBSLIPMINBPS'), 'operational');
  assert.equal(classifyMimirKey('PauseLPDeposit-ETH-USDC'), 'operational');
  assert.equal(classifyMimirKey('MimirUpgradeContractAVAX'), 'operational');
  assert.equal(classifyMimirKey('AdvSwapQueueRapidSwapMax'), 'operational');
  assert.equal(classifyMimirKey('OverSolvencyToTreasuryBps'), 'operational');
  assert.equal(classifyMimirKey('EnableMemolessOutbound'), 'operational');
  assert.equal(classifyMimirKey('CompromisedVault-tthorpub1addwnpepq0'), 'operational');
  assert.equal(classifyMimirKey('POLReserveBlacklist-BTC-BTC'), 'operational');
  assert.equal(classifyMimirKey('DynamicFee-Whitelist-symbiosis'), 'operational');
  assert.equal(classifyMimirKey('RevShare-symbiosis'), 'operational');
  assert.equal(classifyMimirKey('EVMDirectERC20Inbound-ETH-USDC'), 'operational');
  assert.equal(classifyMimirKey('L1DynamicFeeEnabled'), 'operational');
  assert.equal(classifyMimirKey('L1DynamicFeeFloorBPS'), 'operational');
  assert.equal(classifyMimirKey('L1DynamicFeeWindowEpochs'), 'operational');
  assert.equal(classifyMimirKey('L1SlipMinBps-BTC-BTC'), 'operational');
  assert.equal(classifyMimirKey('StableSlipMinBps-ETH-USDC-0XA0B86991C6218B36C1D19D4A2E9EB0CE3606EB48'), 'operational');
  assert.equal(classifyMimirKey('SlipMinBpsMax'), 'economic');
  assert.equal(classifyMimirKey('SlipMinBpsMax-BTC-BTC'), 'economic');
  assert.equal(classifyMimirKey('POLReserveWhitelist-BTC-BTC'), 'economic');
  assert.equal(classifyMimirKey('ADR26'), 'economic');
  assert.equal(classifyMimirKey('SystemIncomePOL-Reserve'), 'economic');
  assert.equal(classifyMimirKey('BondSlashBan'), 'economic');
  assert.equal(classifyMimirKey('NodePauseChainBlocks'), 'economic');
});

test('buildActiveNodeOperators returns one operator record per active node', async () => {
  process.env.DATABASE_URL ||= 'postgresql://boonetools:test@127.0.0.1:5433/boonetools';
  const { buildActiveNodeOperators } = await import('../src/handlers/node-votes.js');
  const nodes = [
    {
      node_address: 'thor-node-2',
      node_operator_address: 'thor-operator-2222',
      status: 'Active'
    },
    {
      node_address: 'thor-node-standby',
      node_operator_address: 'thor-operator-standby',
      status: 'Standby'
    },
    {
      node_address: 'thor-node-1',
      node_operator_address: 'thor-operator-1111',
      status: 'Active'
    },
    {
      node_address: 'thor-node-1',
      node_operator_address: 'thor-operator-1111',
      status: 'Active'
    }
  ];

  assert.deepEqual(buildActiveNodeOperators(nodes), [
    { node_address: 'thor-node-1', operator_address: 'thor-operator-1111' },
    { node_address: 'thor-node-2', operator_address: 'thor-operator-2222' }
  ]);
});

test('buildVoteGroups applies operational and economic thresholds separately', async () => {
  process.env.DATABASE_URL ||= 'postgresql://boonetools:test@127.0.0.1:5433/boonetools';
  const { buildVoteGroups } = await import('../src/handlers/node-votes.js');
  const rows = [
    ...Array.from({ length: 3 }, (_, index) => ({
      mimir_key: 'PAUSELP',
      vote_value: '1',
      node_address: `thor-node-op-${index}`,
      operator_address: `thor-operator-op-${index}`,
      block_time: `2026-05-26T00:0${index}:00.000Z`,
      height: 100 + index
    })),
    ...Array.from({ length: 3 }, (_, index) => ({
      mimir_key: 'BONDSLASHBAN',
      vote_value: '1',
      node_address: `thor-node-econ-${index}`,
      operator_address: `thor-operator-econ-${index}`,
      block_time: `2026-05-26T00:1${index}:00.000Z`,
      height: 200 + index
    }))
  ];

  const groups = buildVoteGroups(rows, rows, {}, 90, 3);
  const operational = groups.find((row) => row.mimir_key === 'PAUSELP');
  const economic = groups.find((row) => row.mimir_key === 'BONDSLASHBAN');

  assert.equal(operational.mimir_category, 'operational');
  assert.equal(operational.consensus_threshold, 3);
  assert.equal(operational.consensus_ready, true);
  assert.equal(operational.vote_history.length, 3);
  assert.equal(operational.vote_history[0].height, 102);
  assert.equal(economic.mimir_category, 'economic');
  assert.equal(economic.consensus_threshold, 60);
  assert.equal(economic.consensus_ready, false);
});

test('buildVoteGroups overlays current upgrade proposals and filters churned voters', async () => {
  process.env.DATABASE_URL ||= 'postgresql://boonetools:test@127.0.0.1:5433/boonetools';
  const {
    buildNodeGroups,
    buildVoteGroups,
    normalizeUpgradeProposalState
  } = await import('../src/handlers/node-votes.js');
  const metadata = new Map([
    ['thor-active-1', { is_active: true, node_status: 'Active' }],
    ['thor-active-2', { is_active: true, node_status: 'Active' }],
    ['thor-active-3', { is_active: true, node_status: 'Active' }],
    ['thor-inactive-1', { is_active: false, node_status: 'Standby' }]
  ]);
  const state = normalizeUpgradeProposalState([{
    name: '3.20.0',
    height: 27580000,
    info: 'upgrade info',
    approved: false,
    approved_percent: '40.00',
    validators_to_quorum: 2,
    approvers: ['thor-active-1', 'thor-active-2', 'thor-inactive-1'],
    rejecters: ['thor-active-3']
  }], metadata);

  const [group] = buildVoteGroups([], [], {}, 5, 3, {}, {
    currentNodeMimirsAvailable: true,
    currentUpgradeVotesAvailable: true,
    currentUpgradeVotesByKey: state.votesByKey,
    currentUpgradeProposalsByKey: state.proposalsByKey,
    activeNodeAddresses: ['thor-active-1', 'thor-active-2', 'thor-active-3']
  });

  assert.equal(group.vote_key, 'UPGRADE-3.20.0');
  assert.equal(group.vote_kind, 'upgrade');
  assert.equal(group.vote_category, 'upgrade');
  assert.equal(group.consensus_model, 'upgrade-supermajority');
  assert.equal(group.consensus_threshold, 4);
  assert.equal(group.approval_count, 2);
  assert.equal(group.rejection_count, 1);
  assert.equal(group.latest_stance_count, 3);
  assert.equal(group.current_vote_source, 'thornode-upgrade-proposal');
  assert.equal(group.consensus_ready, false);
  assert.equal(group.votes_to_consensus, 2);
  assert.equal(group.proposal.active_approval_count, 2);
  assert.deepEqual(group.node_votes.map((row) => row.node_address).sort(), [
    'thor-active-1',
    'thor-active-2',
    'thor-active-3'
  ]);
  const nodeGroups = buildNodeGroups([], state.votesByKey['UPGRADE-3.20.0'].filter((row) => row.is_active));
  assert.equal(nodeGroups.length, 3);
  assert.equal(nodeGroups[0].latest_stance_count, 1);
  assert.equal(nodeGroups[0].category_counts.upgrade, 1);
  assert.equal(nodeGroups[0].total_vote_events, 0);
});

test('expired upgrade history is not presented as current consensus', async () => {
  process.env.DATABASE_URL ||= 'postgresql://boonetools:test@127.0.0.1:5433/boonetools';
  const { buildVoteGroups } = await import('../src/handlers/node-votes.js');
  const row = {
    mimir_key: 'UPGRADE-3.19.0',
    vote_value: 'approve',
    node_address: 'thor-active-1',
    operator_address: 'thor-active-1',
    block_time: '2026-07-01T00:00:00.000Z',
    height: 100
  };
  const [group] = buildVoteGroups([row], [row], {}, 1, 3, {}, {
    currentUpgradeVotesAvailable: true,
    currentUpgradeVotesByKey: {},
    currentUpgradeProposalsByKey: {},
    activeNodeAddresses: ['thor-active-1']
  });

  assert.equal(group.proposal_status, 'historical');
  assert.equal(group.current_vote_source, 'historical-expired');
  assert.equal(group.latest_stance_count, 0);
  assert.equal(group.consensus_ready, false);
  assert.equal(group.passed_at, '2026-07-01T00:00:00.000+00:00');
});

test('node vote summary exposes a current proposal without indexed history', async () => {
  process.env.DATABASE_URL ||= 'postgresql://boonetools:test@127.0.0.1:5433/boonetools';
  const {
    buildNodeVotesSummaryPayload,
    normalizeUpgradeProposalState
  } = await import('../src/handlers/node-votes.js');
  const activeNodes = [
    { node_address: 'thor-active-1', operator_address: 'thor-operator-1' },
    { node_address: 'thor-active-2', operator_address: 'thor-operator-2' },
    { node_address: 'thor-active-3', operator_address: 'thor-operator-3' }
  ];
  const metadata = new Map(activeNodes.map((node) => [node.node_address, {
    is_active: true,
    node_status: 'Active',
    operator_address: node.operator_address
  }]));
  const upgradeState = normalizeUpgradeProposalState([{
    name: '3.20.0',
    height: 27580000,
    approved_percent: '66.67',
    validators_to_quorum: 0,
    approvers: ['thor-active-1', 'thor-active-2']
  }], metadata);
  const client = { query: async () => ({ rows: [] }) };
  const result = await buildNodeVotesSummaryPayload(client, {
    now: new Date('2026-08-19T12:00:00Z'),
    since: '2026-08-01T00:00:00Z',
    chainState: {
      currentMimirValues: {},
      currentNodeMimirsByKey: {},
      currentNodeMimirsAvailable: true,
      currentUpgradeVotesByKey: upgradeState.votesByKey,
      currentUpgradeProposalsByKey: upgradeState.proposalsByKey,
      currentUpgradeVotesAvailable: true,
      upgradeProposals: Object.values(upgradeState.proposalsByKey),
      activeNodeCount: 3,
      activeNodes,
      source: 'test'
    }
  });

  assert.equal(result.payload.upgrade_proposals[0].name, '3.20.0');
  assert.equal(result.payload.by_vote[0].vote_key, 'UPGRADE-3.20.0');
  assert.equal(result.payload.by_vote[0].approval_count, 2);
  assert.equal(result.payload.by_vote[0].consensus_ready, true);
  assert.equal(result.payload.by_node.length, 2);
  assert.equal(result.payload.stats.unique_vote_keys, 1);
  assert.equal(result.payload.stats.upgrade_vote_keys, 1);
  assert.equal(result.payload.chain_state.upgrade_proposals_complete, true);
});

test('node vote summary carries cached Mimirs and constants for the network-values tab', async () => {
  process.env.DATABASE_URL ||= 'postgresql://boonetools:test@127.0.0.1:5433/boonetools';
  const { buildNodeVotesSummaryPayload } = await import('../src/handlers/node-votes.js');
  const client = { query: async () => ({ rows: [] }) };
  const result = await buildNodeVotesSummaryPayload(client, {
    now: new Date('2026-08-20T18:00:00Z'),
    since: '2026-08-01T00:00:00Z',
    chainState: {
      currentMimirValues: { CHURNINTERVAL: 43_200 },
      currentMimirValuesAvailable: true,
      currentConstants: {
        int_64_values: { ChurnInterval: 21_600 },
        bool_values: { StrictBondLiquidityRatio: true }
      },
      currentConstantsAvailable: true,
      mimirUpdatedAt: '2026-08-20T17:59:00Z',
      constantsUpdatedAt: '2026-08-20T17:45:00Z',
      currentNodeMimirsByKey: {},
      currentNodeMimirsAvailable: true,
      currentUpgradeVotesByKey: {},
      currentUpgradeProposalsByKey: {},
      currentUpgradeVotesAvailable: true,
      upgradeProposals: [],
      activeNodeCount: 1,
      activeNodes: [{ node_address: 'thor-active-1', operator_address: 'thor-operator-1' }],
      source: 'test'
    }
  });

  assert.deepEqual(result.payload.network_values, {
    mimirs: { CHURNINTERVAL: 43_200 },
    constants: {
      int_64_values: { ChurnInterval: 21_600 },
      bool_values: { StrictBondLiquidityRatio: true }
    },
    mimirs_complete: true,
    constants_complete: true,
    mimirs_updated_at: '2026-08-20T17:59:00Z',
    constants_updated_at: '2026-08-20T17:45:00Z'
  });
});

test('current node-vote chain state preserves independent Mimir and constants freshness', async () => {
  process.env.DATABASE_URL ||= 'postgresql://boonetools:test@127.0.0.1:5433/boonetools';
  const { loadCurrentNodeVoteChainState } = await import('../src/handlers/node-votes.js');
  const state = await loadCurrentNodeVoteChainState({
    coreSnapshot: {
      payload: {
        mimir: { CHURNINTERVAL: 43_200 },
        constants: { int_64_values: { ChurnInterval: 21_600 } },
        nodes: [{
          node_address: 'thor-active-1',
          node_operator_address: 'thor-operator-1',
          status: 'Active'
        }],
        node_mimirs: { mimirs: [] },
        field_meta: {
          mimir: { status: 'fresh', fetched_at: '2026-08-20T17:59:00Z' },
          constants: { status: 'cached', fetched_at: '2026-08-20T17:45:00Z' },
          nodes: { status: 'fresh' },
          node_mimirs: { status: 'fresh' }
        }
      }
    },
    upgradeProposals: []
  });

  assert.deepEqual(state.currentConstants, {
    int_64_values: { ChurnInterval: 21_600 }
  });
  assert.equal(state.currentMimirValuesAvailable, true);
  assert.equal(state.currentConstantsAvailable, true);
  assert.equal(state.mimirUpdatedAt, '2026-08-20T17:59:00Z');
  assert.equal(state.constantsUpdatedAt, '2026-08-20T17:45:00Z');
});

test('node-vote chain state reads fresh snapshot upgrade proposals before calling THORNode', async () => {
  process.env.DATABASE_URL ||= 'postgresql://boonetools:test@127.0.0.1:5433/boonetools';
  const { loadCurrentNodeVoteChainState } = await import('../src/handlers/node-votes.js');
  const payload = (meta) => ({ payload: { mimir: {}, constants: {}, nodes: [], node_mimirs: { mimirs: [] },
    upgrade_proposals: [], field_meta: { upgrade_proposals: meta } } });
  let fetches = 0;
  const fetchUpgradeProposals = async () => { fetches += 1; return []; };
  await loadCurrentNodeVoteChainState({ coreSnapshot: payload({ status: 'cached' }), fetchUpgradeProposals });
  assert.equal(fetches, 0);
  await loadCurrentNodeVoteChainState({
    coreSnapshot: {
      stale: true,
      payload: {
        stale: true,
        mimir: {},
        constants: {},
        nodes: [],
        node_mimirs: { mimirs: [] },
        upgrade_proposals: [],
        field_meta: {
          upgrade_proposals: { status: 'cached', fetched_at: new Date(Date.now() - 5 * 60_000).toISOString() }
        }
      }
    },
    fetchUpgradeProposals
  });
  assert.equal(fetches, 0, 'recent cached upgrade_proposals stays reusable even when outer 45s core TTL is stale');
  await loadCurrentNodeVoteChainState({ coreSnapshot: payload({ status: 'error' }), fetchUpgradeProposals });
  assert.equal(fetches, 1, 'a failed snapshot field falls back to THORNode');
});

test('buildVoteGroups counts economic consensus from live active node mimirs', async () => {
  process.env.DATABASE_URL ||= 'postgresql://boonetools:test@127.0.0.1:5433/boonetools';
  const { buildVoteGroups } = await import('../src/handlers/node-votes.js');
  const rows = [
    {
      mimir_key: 'ADR26',
      vote_value: '1',
      node_address: 'thor-active-1',
      operator_address: 'thor-operator-1',
      block_time: '2026-05-26T00:00:00.000Z',
      height: 100
    },
    {
      mimir_key: 'ADR26',
      vote_value: '1',
      node_address: 'thor-active-2',
      operator_address: 'thor-operator-2',
      block_time: '2026-05-26T00:01:00.000Z',
      height: 101
    },
    {
      mimir_key: 'ADR26',
      vote_value: '1',
      node_address: 'thor-standby-1',
      operator_address: 'thor-operator-standby',
      block_time: '2026-05-26T00:02:00.000Z',
      height: 102
    },
    {
      mimir_key: 'ADR26',
      vote_value: '1',
      node_address: 'thor-active-3',
      operator_address: 'thor-operator-3',
      block_time: '2026-05-26T00:03:00.000Z',
      height: 103
    },
    {
      mimir_key: 'ADR26',
      vote_value: '1',
      node_address: 'thor-active-4',
      operator_address: 'thor-operator-4',
      block_time: '2026-05-26T00:04:00.000Z',
      height: 104
    }
  ];

  const [group] = buildVoteGroups(
    rows,
    rows,
    { ADR26: 1 },
    5,
    3,
    {
      ADR26: [
        ...rows
          .filter((row) => row.node_address.startsWith('thor-active-'))
          .map((row) => ({
            mimir_key: row.mimir_key,
            node_address: row.node_address,
            operator_address: row.operator_address,
            node_status: 'Active',
            is_active: true,
            vote_value: row.vote_value
          })),
        {
          mimir_key: 'ADR26',
          node_address: 'thor-standby-1',
          operator_address: 'thor-operator-standby',
          node_status: 'Standby',
          is_active: false,
          vote_value: '1'
        }
      ]
    },
    { currentNodeMimirsAvailable: true }
  );

  assert.equal(group.mimir_category, 'economic');
  assert.equal(group.consensus_threshold, 4);
  assert.equal(group.leader_count, 4);
  assert.equal(group.latest_stance_count, 4);
  assert.equal(group.stored_latest_stance_count, 5);
  assert.equal(group.current_vote_source, 'thornode-active-node-mimir');
  assert.equal(group.consensus_ready, true);
  assert.equal(group.votes_to_consensus, 0);
  assert.equal(group.vote_history.length, 5);
  assert.deepEqual(group.values[0].nodes, [
    'thor-active-1',
    'thor-active-2',
    'thor-active-3',
    'thor-active-4'
  ]);
  assert.equal(group.passed_at, '2026-05-26T00:04:00.000+00:00');
  assert.equal(group.effective_history[0].height, 104);
});

test('buildVoteGroups treats negative node mimir values as removed votes', async () => {
  process.env.DATABASE_URL ||= 'postgresql://boonetools:test@127.0.0.1:5433/boonetools';
  const { buildVoteGroups } = await import('../src/handlers/node-votes.js');
  const rows = [
    {
      mimir_key: 'PAUSELP',
      vote_value: '1',
      node_address: 'thor-node-1',
      operator_address: 'thor-operator-1',
      block_time: '2026-05-26T00:00:00.000Z',
      height: 100
    },
    {
      mimir_key: 'PAUSELP',
      vote_value: '-1',
      node_address: 'thor-node-1',
      operator_address: 'thor-operator-1',
      block_time: '2026-05-26T00:01:00.000Z',
      height: 101
    },
    {
      mimir_key: 'PAUSELP',
      vote_value: '1',
      node_address: 'thor-node-2',
      operator_address: 'thor-operator-2',
      block_time: '2026-05-26T00:02:00.000Z',
      height: 102
    }
  ];

  const [group] = buildVoteGroups(rows, [rows[2]], {}, 10, 2);

  assert.equal(group.latest_stance_count, 1);
  assert.equal(group.leader_count, 1);
  assert.equal(group.consensus_ready, false);
  assert.equal(group.node_votes.length, 2);
  assert.equal(group.node_votes[0].node_address, 'thor-node-2');
  assert.equal(group.node_votes[0].height, 102);
  assert.equal(group.node_votes.find((vote) => vote.node_address === 'thor-node-1').vote_removed, true);
});

test('buildVoteGroups counts changed operational votes once from live active node mimirs', async () => {
  process.env.DATABASE_URL ||= 'postgresql://boonetools:test@127.0.0.1:5433/boonetools';
  const { buildVoteGroups } = await import('../src/handlers/node-votes.js');
  const rows = [
    {
      mimir_key: 'HALTTRADING',
      vote_value: '1',
      node_address: 'thor-node-1',
      operator_address: 'thor-operator-1',
      block_time: '2026-05-26T00:00:00.000Z',
      height: 100
    },
    {
      mimir_key: 'HALTTRADING',
      vote_value: '1',
      node_address: 'thor-node-1',
      operator_address: 'thor-operator-1',
      block_time: '2026-05-26T00:01:00.000Z',
      height: 101
    },
    {
      mimir_key: 'HALTTRADING',
      vote_value: '2',
      node_address: 'thor-node-1',
      operator_address: 'thor-operator-1',
      block_time: '2026-05-26T00:02:00.000Z',
      height: 102
    },
    {
      mimir_key: 'HALTTRADING',
      vote_value: '2',
      node_address: 'thor-node-2',
      operator_address: 'thor-operator-2',
      block_time: '2026-05-26T00:03:00.000Z',
      height: 103
    },
    {
      mimir_key: 'HALTTRADING',
      vote_value: '1',
      node_address: 'thor-node-3',
      operator_address: 'thor-operator-3',
      block_time: '2026-05-26T00:04:00.000Z',
      height: 104
    }
  ];

  const [group] = buildVoteGroups(
    rows,
    [rows[2], rows[3], rows[4]],
    { HALTTRADING: 2 },
    2,
    2,
    {
      HALTTRADING: [
        {
          mimir_key: 'HALTTRADING',
          node_address: 'thor-node-1',
          node_status: 'Active',
          is_active: true,
          vote_value: '2'
        },
        {
          mimir_key: 'HALTTRADING',
          node_address: 'thor-node-2',
          node_status: 'Active',
          is_active: true,
          vote_value: '2'
        },
        {
          mimir_key: 'HALTTRADING',
          node_address: 'thor-node-3',
          node_status: 'Standby',
          is_active: false,
          vote_value: '1'
        }
      ]
    },
    { currentNodeMimirsAvailable: true }
  );

  assert.equal(group.current_vote_source, 'thornode-active-node-mimir');
  assert.equal(group.stored_latest_stance_count, 3);
  assert.equal(group.latest_stance_count, 2);
  assert.deepEqual(group.values.map(({ value, count }) => ({ value, count })), [
    { value: '2', count: 2 }
  ]);
  assert.equal(group.consensus_ready, true);
  assert.equal(group.repeated_vote_events, 2);
  assert.equal(group.value_change_events, 1);
});

test('buildEffectiveValueHistory records effective value changes over time', async () => {
  process.env.DATABASE_URL ||= 'postgresql://boonetools:test@127.0.0.1:5433/boonetools';
  const { buildEffectiveValueHistory } = await import('../src/handlers/node-votes.js');
  const rows = [
    {
      mimir_key: 'PAUSELP',
      vote_value: '1',
      node_address: 'thor-node-1',
      operator_address: 'thor-operator-1',
      block_time: '2026-05-26T00:00:00.000Z',
      height: 100
    },
    {
      mimir_key: 'PAUSELP',
      vote_value: '1',
      node_address: 'thor-node-2',
      operator_address: 'thor-operator-2',
      block_time: '2026-05-26T00:01:00.000Z',
      height: 101
    },
    {
      mimir_key: 'PAUSELP',
      vote_value: '2',
      node_address: 'thor-node-1',
      operator_address: 'thor-operator-1',
      block_time: '2026-05-26T00:02:00.000Z',
      height: 102
    },
    {
      mimir_key: 'PAUSELP',
      vote_value: '2',
      node_address: 'thor-node-3',
      operator_address: 'thor-operator-3',
      block_time: '2026-05-26T00:03:00.000Z',
      height: 103
    }
  ];

  const history = buildEffectiveValueHistory(rows, {
    category: 'operational',
    threshold: 2,
    activeNodeCount: 10
  });

  assert.deepEqual(
    history.map((row) => row.effective_value),
    ['2', '1']
  );
  assert.equal(history[0].height, 103);
  assert.equal(history[1].height, 101);
});

test('buildVoteGroups records operational current value and votes from current node mimirs', async () => {
  process.env.DATABASE_URL ||= 'postgresql://boonetools:test@127.0.0.1:5433/boonetools';
  const { buildVoteGroups } = await import('../src/handlers/node-votes.js');
  const zeroVotes = Array.from({ length: 4 }, (_, index) => ({
    mimir_key: 'WASMARBSLIPMINBPS',
    vote_value: '0',
    node_address: `thor-node-zero-${index}`,
    operator_address: `thor-operator-zero-${index}`,
    block_time: `2026-05-26T00:0${index}:00.000Z`,
    height: 100 + index
  }));
  const currentVotes = Array.from({ length: 3 }, (_, index) => ({
    mimir_key: 'WASMARBSLIPMINBPS',
    vote_value: '7',
    node_address: `thor-node-seven-${index}`,
    operator_address: `thor-operator-seven-${index}`,
    block_time: `2026-05-26T01:0${index}:00.000Z`,
    height: 200 + index
  }));
  const rows = [...zeroVotes, ...currentVotes];
  const [group] = buildVoteGroups(
    rows,
    rows,
    { WASMARBSLIPMINBPS: 7 },
    92,
    3,
    {
      WASMARBSLIPMINBPS: currentVotes.map((row) => ({
        mimir_key: row.mimir_key,
        node_address: row.node_address,
        node_status: 'Active',
        is_active: true,
        vote_value: row.vote_value
      }))
    },
    { currentNodeMimirsAvailable: true }
  );

  assert.equal(group.leader_value, '7');
  assert.equal(group.leader_count, 3);
  assert.equal(group.current_vote_source, 'thornode-active-node-mimir');
  assert.equal(group.current_value_changed_at, '2026-05-26T01:02:00.000+00:00');
  assert.equal(group.effective_history[0].effective_value, '7');
  assert.equal(group.effective_history[0].inferred_from_current_node_mimirs, true);
});

test('buildNodeGroups creates node rollups for the node page', async () => {
  process.env.DATABASE_URL ||= 'postgresql://boonetools:test@127.0.0.1:5433/boonetools';
  const { buildNodeGroups } = await import('../src/handlers/node-votes.js');
  const rows = [
    {
      mimir_key: 'PAUSELP',
      mimir_category: 'operational',
      vote_value: '1',
      node_address: 'thor-node-1',
      operator_address: 'thor-operator-a',
      node_status: 'Active',
      block_time: '2026-05-26T00:00:00.000Z',
      height: 100
    },
    {
      mimir_key: 'BONDSLASHBAN',
      mimir_category: 'economic',
      vote_value: '1',
      node_address: 'thor-node-1',
      operator_address: 'thor-operator-a',
      node_status: 'Active',
      block_time: '2026-05-26T00:01:00.000Z',
      height: 101
    },
    {
      mimir_key: 'PAUSELP',
      mimir_category: 'operational',
      vote_value: '1',
      node_address: 'thor-node-2',
      operator_address: 'thor-operator-b',
      node_status: 'Standby',
      block_time: '2026-05-26T00:02:00.000Z',
      height: 102
    }
  ];

  const groups = buildNodeGroups(rows, rows);
  const top = groups.find((row) => row.node_address === 'thor-node-1');

  assert.equal(groups.length, 2);
  assert.equal(top.operator_address, 'thor-operator-a');
  assert.equal(top.unique_keys, 2);
  assert.equal(top.category_counts.operational, 1);
  assert.equal(top.category_counts.economic, 1);
  assert.equal(top.avg_response_time_ms, 0);
  assert.equal(top.economic_vote_key_count, 1);
  assert.equal(top.economic_tracked_key_count, 1);
  assert.equal(top.economic_voted_percent, 100);
  assert.equal(top.vote_history.length, 2);
  assert.deepEqual(top.vote_history.map((vote) => vote.mimir_key), ['BONDSLASHBAN', 'PAUSELP']);
  assert.equal(top.vote_history[0].mimir_category, 'economic');

  const standby = groups.find((row) => row.node_address === 'thor-node-2');
  assert.equal(standby.avg_response_time_ms, 120000);
  assert.equal(standby.economic_vote_key_count, 0);
  assert.equal(standby.economic_voted_percent, 0);
});

test('H2: parseNodeVersionEvents, parseNodeStatusChangeEvents, and parseUpgradeProposalEvents parse plaintext and base64 ThorNode wire shapes', async () => {
  process.env.DATABASE_URL ||= 'postgresql://boonetools:test@127.0.0.1:5433/boonetools';
  const {
    parseNodeStatusChangeEvents,
    parseNodeVersionEvents,
    parseUpgradeProposalEvents
  } = await import('../src/shared/node-votes.js');

  const versions = parseNodeVersionEvents([
    event('set_version', { thor_address: 'thor1nodeversion1', version: '3.22.0' }),
    {
      type: 'set_version',
      attributes: [
        { key: Buffer.from('thor_address').toString('base64'), value: Buffer.from('thor1nodeversion2').toString('base64') },
        { key: Buffer.from('version').toString('base64'), value: Buffer.from('3.22.1').toString('base64') }
      ]
    }
  ], { height: 28965500, origin: 'finalize_block' });
  assert.equal(versions.length, 2);
  assert.equal(versions[0].node_address, 'thor1nodeversion1');
  assert.equal(versions[0].version, '3.22.0');
  assert.equal(versions[0].origin, 'finalize_block');
  assert.equal(versions[1].node_address, 'thor1nodeversion2');
  assert.equal(versions[1].version, '3.22.1');

  const statusChanges = parseNodeStatusChangeEvents([
    event('UpdateNodeAccountStatus', {
      Address: 'thor1churned1',
      'Former:': 'Standby',
      'Current:': 'Active'
    }),
    {
      type: 'UpdateNodeAccountStatus',
      attributes: [
        { key: Buffer.from('Address').toString('base64'), value: Buffer.from('thor1churned2').toString('base64') },
        { key: Buffer.from('Former:').toString('base64'), value: Buffer.from('Active').toString('base64') },
        { key: Buffer.from('Current:').toString('base64'), value: Buffer.from('Disabled').toString('base64') }
      ]
    }
  ], { height: 28965500 });
  assert.equal(statusChanges.length, 2);
  assert.deepEqual(
    statusChanges.map((row) => [row.node_address, row.former_status, row.current_status]),
    [
      ['thor1churned1', 'Standby', 'Active'],
      ['thor1churned2', 'Active', 'Disabled']
    ]
  );

  const proposals = parseUpgradeProposalEvents([
    event('propose_upgrade', {
      thor_address: 'thor1proposer',
      name: '3.22.0',
      height: '29100000',
      info: 'mainnet upgrade'
    })
  ], { height: 28965500, txId: 'PROP1' });
  assert.equal(proposals.length, 1);
  assert.equal(proposals[0].height, 28965500, 'event height stays block height');
  assert.equal(proposals[0].target_height, 29100000, 'target_height preserved separately from block height');
  assert.equal(proposals[0].mimir_key, 'UPGRADE-3.22.0');
});

test('H2: enrichRowsWithNodeMetadata reads cached DB thornode-core:v1 nodes with 0 HTTP calls, coalesces unknown lookups, and never throws', async () => {
  process.env.DATABASE_URL ||= 'postgresql://boonetools:test@127.0.0.1:5433/boonetools';
  const {
    clearNodeMetadataLookupCacheForTest,
    enrichRowsWithNodeMetadata
  } = await import('../src/shared/node-votes.js');
  clearNodeMetadataLookupCacheForTest();

  let httpCalls = 0;
  const cachedEnriched = await enrichRowsWithNodeMetadata([
    { node_address: 'thor1known', node_operator_address: '', node_status: '', height: 28965500 }
  ], {
    getCoreSnapshot: async () => ({
      payload: {
        nodes: [{
          node_address: 'thor1known',
          node_operator_address: 'thor1operator1',
          status: 'active'
        }]
      }
    }),
    fetchThornode: async () => {
      httpCalls += 1;
      throw new Error('must not make HTTP call when DB core snapshot has node');
    }
  });
  assert.equal(httpCalls, 0);
  assert.equal(cachedEnriched[0].node_operator_address, 'thor1operator1');
  assert.equal(cachedEnriched[0].node_status, 'Active');

  // Coalesce concurrent unknown node lookups into 1 HTTP request and bound maxUnknownLookups.
  clearNodeMetadataLookupCacheForTest();
  let unknownHttpCalls = 0;
  const unknownRows = [
    { node_address: 'thor1unknownA', node_operator_address: '', node_status: '', height: 28965500 }
  ];
  const fetchThornode = async (path) => {
    unknownHttpCalls += 1;
    await new Promise((resolve) => setTimeout(resolve, 10));
    return {
      node_address: 'thor1unknownA',
      node_operator_address: 'thor1opUnknownA',
      status: 'Standby'
    };
  };
  const [first, second] = await Promise.all([
    enrichRowsWithNodeMetadata(unknownRows, {
      getCoreSnapshot: async () => ({ payload: { nodes: [{ node_address: 'thor1other', status: 'Active' }] } }),
      fetchThornode,
      requestDelayMs: 0
    }),
    enrichRowsWithNodeMetadata(unknownRows, {
      getCoreSnapshot: async () => ({ payload: { nodes: [{ node_address: 'thor1other', status: 'Active' }] } }),
      fetchThornode,
      requestDelayMs: 0
    })
  ]);
  assert.equal(unknownHttpCalls, 1, 'concurrent unknown-node lookups must coalesce');
  assert.equal(first[0].node_operator_address, 'thor1opUnknownA');
  assert.equal(second[0].node_status, 'Standby');
});

test('B5/H3: voteEventHistoryRows exposes canonical event_id and ordering tuple; model_revision is deterministic', async () => {
  process.env.DATABASE_URL ||= 'postgresql://boonetools:test@127.0.0.1:5433/boonetools';
  const {
    buildNodeVotesModelRevision,
    voteEventHistoryRows
  } = await import('../src/handlers/node-votes.js');

  const dto = voteEventHistoryRows([
    {
      canonical_key: 'node-vote:TX1:2',
      event_key: 'TX1:2',
      tx_id: 'TX1',
      height: 28965500,
      event_index: 2,
      block_time: '2026-12-05T16:20:00.000Z',
      mimir_key: 'ADR030',
      node_address: 'thor1a',
      operator_address: 'thor1opa',
      node_status: 'Active',
      vote_value: '1',
      source: 'ws'
    }
  ]);
  assert.equal(dto.length, 1);
  assert.equal(dto[0].event_id, 'node-vote:TX1:2');
  assert.equal(dto[0].id, 'node-vote:TX1:2');
  assert.equal(dto[0].event_key, 'TX1:2');
  assert.equal(dto[0].block_height, 28965500);
  assert.equal(dto[0].height, 28965500);
  assert.equal(dto[0].event_index, 2);

  const rev1 = buildNodeVotesModelRevision({
    generatedAt: '2026-12-05T16:20:00.000Z',
    runId: '101',
    payload: { stats: { latest_height: 28965500 } }
  });
  const rev2 = buildNodeVotesModelRevision({
    generatedAt: '2026-12-05T16:20:05.000Z',
    runId: '102',
    payload: { stats: { latest_height: 28965500 } }
  });
  assert.equal(rev1, '2026-12-05T16:20:00.000Z#28965500#101');
  assert.notEqual(rev1, rev2, 'same-height republish must still advance model_revision');
});

test('B5/H3: PostgreSQL handlers return canonical event_id DTO, max-age=5 must-revalidate, model_revision, ETag 304, and keyset pagination', {
  skip: !process.env.ACQUISITION_TEST_DATABASE_URL
}, async (t) => {
  const { closePool, getClient } = await import('../src/db/pool.js');
  const { parseNodeVoteEvents, upsertNodeVotes } = await import('../src/shared/node-votes.js');
  const { refreshNodeVotesReadModel } = await import('../src/shared/node-votes-read-model.js');
  const {
    handleNodeVoteDetails,
    handleNodeVoteNodeDetails,
    handleNodeVotesSummary
  } = await import('../src/handlers/node-votes.js');
  const { clearReadModelRequestCache } = await import('../src/shared/read-models.js');

  t.after(async () => {
    clearReadModelRequestCache();
    await closePool();
  });

  const nodeAddr = 'thor1pgtestnodeaddress0000000000000000001';
  const now = new Date();
  const rows = [
    ...parseNodeVoteEvents([event('set_node_mimir', { key: 'ADR030', value: '1', address: nodeAddr })], {
      txId: 'PGVOTE001', height: 28965501, blockTime: new Date(now.getTime() - 180_000).toISOString(), source: 'ws'
    }),
    ...parseNodeVoteEvents([event('set_node_mimir', { key: 'ADR030', value: '2', address: nodeAddr })], {
      txId: 'PGVOTE002', height: 28965502, blockTime: new Date(now.getTime() - 120_000).toISOString(), source: 'ws'
    }),
    ...parseNodeVoteEvents([event('set_node_mimir', { key: 'ADR030', value: '-1', address: nodeAddr })], {
      txId: 'PGVOTE003', height: 28965503, blockTime: new Date(now.getTime() - 60_000).toISOString(), source: 'ws'
    })
  ];

  const client = await getClient();
  try {
    await upsertNodeVotes(client, rows);
  } finally {
    client.release();
  }

  const published = await refreshNodeVotesReadModel({
    force: true,
    now,
    chainState: {
      currentMimirValues: { ADR030: 1 },
      currentMimirValuesAvailable: true,
      currentConstants: {},
      currentConstantsAvailable: true,
      currentNodeMimirsByKey: {},
      currentNodeMimirsAvailable: true,
      currentUpgradeVotesByKey: {},
      currentUpgradeProposalsByKey: {},
      currentUpgradeVotesAvailable: true,
      upgradeProposals: [],
      activeNodeCount: 3,
      activeNodes: [{ node_address: nodeAddr, operator_address: 'thor1pgop000000000000000000000000000001' }],
      source: 'test'
    }
  });

  assert.equal(published.committed, true);
  assert.ok(published.revision);

  const summaryUrl = new URL('http://localhost/node-votes-summary');
  const summaryRes = await handleNodeVotesSummary({ headers: {} }, summaryUrl);
  assert.equal(summaryRes.status, 200);
  assert.equal(summaryRes.headers['Cache-Control'], 'public, max-age=5, must-revalidate');
  assert.ok(summaryRes.headers.ETag);
  assert.equal(summaryRes.body.model_revision, published.revision);

  const notModified = await handleNodeVotesSummary({ headers: { 'if-none-match': summaryRes.headers.ETag } }, summaryUrl);
  assert.equal(notModified.status, 304);

  // Vote detail pagination (limit=2 -> page 1 has 2 events + next_cursor, page 2 has 1 event)
  const page1Res = await handleNodeVoteDetails({}, new URL('http://localhost/node-votes/vote?key=ADR030&limit=2'));
  assert.equal(page1Res.status, 200);
  assert.equal(page1Res.headers['Cache-Control'], 'public, max-age=5, must-revalidate');
  assert.equal(page1Res.body.model_revision, published.revision);
  assert.equal(page1Res.body.vote_history.length, 2);
  assert.equal(page1Res.body.vote_history[0].event_id, 'node-vote:PGVOTE003:0');
  assert.equal(page1Res.body.vote_history[0].id, 'node-vote:PGVOTE003:0');
  assert.equal(page1Res.body.vote_history[0].block_height, 28965503);
  assert.equal(page1Res.body.vote_history[0].event_index, 0);
  assert.equal(page1Res.body.node_votes[0].vote_removed, true);
  assert.equal(page1Res.body.pagination.has_next, true);

  const page2Res = await handleNodeVoteDetails(
    {},
    new URL(`http://localhost/node-votes/vote?key=ADR030&limit=2&cursor=${encodeURIComponent(page1Res.body.pagination.next_cursor)}`)
  );
  assert.equal(page2Res.status, 200);
  assert.equal(page2Res.body.vote_history.length, 1);
  assert.equal(page2Res.body.vote_history[0].event_id, 'node-vote:PGVOTE001:0');
  assert.equal(page2Res.body.pagination.has_next, false);

  // Node detail endpoint also exposes canonical DTO, model_revision, and max-age=5 must-revalidate
  const nodeRes = await handleNodeVoteNodeDetails(
    {},
    new URL(`http://localhost/node-votes/node?address=${nodeAddr}&limit=2`)
  );
  assert.equal(nodeRes.status, 200);
  assert.equal(nodeRes.headers['Cache-Control'], 'public, max-age=5, must-revalidate');
  assert.equal(nodeRes.body.model_revision, published.revision);
  assert.equal(nodeRes.body.vote_history[0].event_id, 'node-vote:PGVOTE003:0');
});

test('loadCurrentNodeVoteChainState exposes observed block-time anchor fields from core snapshot', async () => {
  process.env.DATABASE_URL ||= 'postgresql://boonetools:test@127.0.0.1:5433/boonetools';
  const { loadCurrentNodeVoteChainState } = await import('../src/handlers/node-votes.js');
  const headMs = Date.UTC(2026, 11, 9, 2, 0, 0);
  const lastChurnHeight = 28_766_910;
  const currentHeight = 29_014_383;
  const lastChurnMs = Math.round(headMs - ((currentHeight - lastChurnHeight) * 6.14 * 1_000));
  const state = await loadCurrentNodeVoteChainState({
    coreSnapshot: {
      payload: {
        mimir: { HALTCHURNING: 0 },
        constants: {},
        nodes: [{ node_address: 'thor1a', status: 'Active' }],
        node_mimirs: { mimirs: [] },
        upgrade_proposals: [{ name: '3.22.0', height: 29_048_000, approved: true, approved_percent: '74.74', approvers: ['thor1a'] }],
        lastblock: [{ chain: 'BTC', thorchain: currentHeight }],
        churns: [{ height: String(lastChurnHeight), date: String(BigInt(lastChurnMs) * 1_000_000n) }],
        field_meta: {
          lastblock: { fetched_at: new Date(headMs).toISOString(), status: 'ok' },
          mimir: { fetched_at: new Date(headMs).toISOString(), status: 'ok' },
          nodes: { fetched_at: new Date(headMs).toISOString(), status: 'ok' },
          node_mimirs: { fetched_at: new Date(headMs).toISOString(), status: 'ok' },
          upgrade_proposals: { fetched_at: new Date(headMs).toISOString(), status: 'ok' }
        }
      }
    }
  });
  assert.equal(state.currentHeight, currentHeight);
  assert.equal(state.blockTimeMs, headMs);
  assert.equal(state.lastChurnHeight, lastChurnHeight);
  assert.equal(state.lastChurnTimestampMs, lastChurnMs);
  assert.ok(Math.abs(state.secondsPerBlock - 6.14) < 1e-4);
  assert.equal(state.nodeOperatorsByNode.thor1a, 'thor1a');
});

test('buildNodeVotesSummaryPayload publishes 2/3-consensus operator response metrics without operational noise', async () => {
  process.env.DATABASE_URL ||= 'postgresql://boonetools:test@127.0.0.1:5433/boonetools';
  const { buildNodeVotesSummaryPayload } = await import('../src/handlers/node-votes.js');
  const baseMs = Date.UTC(2026, 11, 1, 0, 0, 0);
  const voteRows = [];
  for (let i = 0; i < 10; i += 1) {
    voteRows.push({
      canonical_key: `nv:UPGRADE:${i}`,
      event_key: `UPGRADE:${i}`,
      tx_id: `TXU${i}`,
      height: 29_000_000 + i,
      block_time: new Date(baseMs + i * 3_600_000).toISOString(),
      event_index: 0,
      node_address: `thor1node${i}`,
      node_operator_address: `thor1op${i}`,
      node_status: 'Active',
      mimir_key: 'UPGRADE-3.22.0',
      vote_value: 'approve',
      vote_value_numeric: null,
      source: 'ws',
      observed_at: new Date(baseMs + i * 3_600_000).toISOString()
    });
    // Operational key must be excluded from consensus_response.
    voteRows.push({
      canonical_key: `nv:OP:${i}`,
      event_key: `OP:${i}`,
      tx_id: `TXO${i}`,
      height: 29_000_100 + i,
      block_time: new Date(baseMs + (i * 100) * 3_600_000).toISOString(),
      event_index: 0,
      node_address: `thor1node${i}`,
      node_operator_address: `thor1op${i}`,
      node_status: 'Active',
      mimir_key: 'HALTBTCTRADING',
      vote_value: '1',
      vote_value_numeric: 1,
      source: 'ws',
      observed_at: new Date(baseMs + (i * 100) * 3_600_000).toISOString()
    });
  }

  const fakeClient = {
    async query(sql) {
      if (sql.includes('from node_votes')) return { rows: voteRows };
      return { rows: [] };
    }
  };

  const result = await buildNodeVotesSummaryPayload(fakeClient, {
    now: new Date(baseMs + 20 * 3_600_000),
    chainState: {
      currentMimirValues: {},
      currentMimirValuesAvailable: true,
      currentConstants: {},
      currentConstantsAvailable: true,
      currentNodeMimirsByKey: {},
      currentNodeMimirsAvailable: true,
      currentUpgradeVotesByKey: {},
      currentUpgradeProposalsByKey: {},
      currentUpgradeVotesAvailable: true,
      upgradeProposals: [],
      activeNodeCount: 11,
      activeNodes: Array.from({ length: 11 }, (_, i) => ({
        node_address: `thor1node${i}`,
        operator_address: `thor1op${i}`
      })),
      nodeOperatorsByNode: Object.fromEntries(Array.from({ length: 11 }, (_, i) => [`thor1node${i}`, `thor1op${i}`])),
      nodeTenures: Array.from({ length: 11 }, (_, i) => ({
        node_address: `thor1node${i}`,
        operator_address: `thor1op${i}`,
        status: 'Active',
        is_active: true,
        active_block_height: 28_900_000
      })),
      source: 'test'
    }
  });

  const cr = result.payload.consensus_response;
  assert.ok(cr);
  assert.equal(cr.methodology_version, 4);
  assert.equal(cr.tracked_proposals, 1);
  assert.deepEqual(cr.breakdown, { upgrade: 1, adr: 0, economic: 0, version: 0 });
  assert.equal(cr.by_operator.thor1op0.avg_response_ms, 0);
  assert.equal(cr.by_operator.thor1op5.avg_response_ms, 5 * 3_600_000);
  // thor1op10 was active at launch (28,900,000 <= 29,000,000) and abstained -> penalized until UPGRADE-3.22.0 passed (8/11 votes = 7h).
  assert.equal(cr.by_operator.thor1op10.voted_proposals, 0);
  assert.equal(cr.by_operator.thor1op10.missed_proposals, 1);
  assert.equal(cr.by_operator.thor1op10.eligible_proposals, 1);
  assert.equal(cr.by_operator.thor1op10.avg_response_ms, 7 * 3_600_000);
});

test('parseNodeVersionTxSearchTx, upsertNodeVersionUpdates, and buildNodeVotesSummaryPayload include rolling version updates', async () => {
  process.env.DATABASE_URL ||= 'postgresql://boonetools:test@127.0.0.1:5433/boonetools';
  const { parseNodeVersionTxSearchTx, upsertNodeVersionUpdates } = await import('../src/shared/node-votes.js');
  const { buildNodeVotesSummaryPayload } = await import('../src/handlers/node-votes.js');

  const parsed = parseNodeVersionTxSearchTx({
    hash: 'abc123',
    height: '29073244',
    tx_result: {
      events: [
        {
          type: 'set_version',
          attributes: [
            { key: Buffer.from('thor_address').toString('base64'), value: Buffer.from('thor1node0').toString('base64') },
            { key: Buffer.from('version').toString('base64'), value: Buffer.from('3.22.2').toString('base64') }
          ]
        }
      ]
    }
  }, '2026-12-13T04:00:00.000Z');
  assert.equal(parsed.length, 1);
  assert.equal(parsed[0].tx_id, 'ABC123');
  assert.equal(parsed[0].version, '3.22.2');
  assert.equal(parsed[0].origin, 'tx');

  const sqlCalls = [];
  const upsertCount = await upsertNodeVersionUpdates(
    {
      query: async (sql, params) => {
        sqlCalls.push({ sql, params });
        return { rows: [] };
      }
    },
    [
      { ...parsed[0], node_operator_address: 'thor1op0', node_status: 'Active' },
      // Duplicate canonical_key in same batch must be deduplicated cleanly.
      { ...parsed[0], node_operator_address: 'thor1op0', node_status: 'Active' }
    ]
  );
  assert.equal(upsertCount, 1);
  assert.equal(sqlCalls.length, 1);
  assert.match(sqlCalls[0].sql, /insert into node_version_updates/i);

  const baseMs = Date.UTC(2026, 11, 13, 4, 0, 0);
  const versionRows = Array.from({ length: 10 }, (_, i) => ({
    canonical_key: `set-version:${29_073_244 + i}:thor1node${i}:3.22.2`,
    tx_id: `TXV${i}`,
    height: 29_073_244 + i,
    block_time: new Date(baseMs + i * 1_800_000).toISOString(),
    event_index: 0,
    node_address: `thor1node${i}`,
    node_operator_address: `thor1op${i}`,
    node_status: 'Active',
    version: '3.22.2',
    origin: 'tx',
    source: 'backfill',
    observed_at: new Date(baseMs + i * 1_800_000).toISOString()
  }));

  const fakeClient = {
    async query(sql) {
      if (sql.includes('from node_version_updates')) return { rows: versionRows };
      return { rows: [] };
    }
  };

  const result = await buildNodeVotesSummaryPayload(fakeClient, {
    now: new Date(baseMs + 10 * 3_600_000),
    chainState: {
      currentMimirValues: {},
      currentMimirValuesAvailable: true,
      currentConstants: {},
      currentConstantsAvailable: true,
      currentVersion: '3.22.2',
      currentNodeMimirsByKey: {},
      currentNodeMimirsAvailable: true,
      currentUpgradeVotesByKey: {},
      currentUpgradeProposalsByKey: {},
      currentUpgradeVotesAvailable: true,
      upgradeProposals: [],
      activeNodeCount: 11,
      activeNodes: Array.from({ length: 11 }, (_, i) => ({
        node_address: `thor1node${i}`,
        operator_address: `thor1op${i}`
      })),
      nodeOperatorsByNode: Object.fromEntries(Array.from({ length: 11 }, (_, i) => [`thor1node${i}`, `thor1op${i}`])),
      nodeTenures: Array.from({ length: 11 }, (_, i) => ({
        node_address: `thor1node${i}`,
        operator_address: `thor1op${i}`,
        status: 'Active',
        is_active: true,
        active_block_height: 29_000_000
      })),
      source: 'test'
    }
  });

  const cr = result.payload.consensus_response;
  assert.equal(cr.methodology_version, 4);
  assert.equal(cr.tracked_proposals, 1);
  assert.deepEqual(cr.breakdown, { upgrade: 0, adr: 0, economic: 0, version: 1 });
  assert.equal(cr.by_operator.thor1op0.avg_response_ms, 0);
  assert.equal(cr.by_operator.thor1op4.avg_response_ms, 2 * 3_600_000);
  // 8th active node (index 7) updated at 7 * 30m = 3.5h -> missed penalty for thor1op10 = 3.5h.
  assert.equal(cr.by_operator.thor1op10.missed_proposals, 1);
  assert.equal(cr.by_operator.thor1op10.avg_response_ms, 7 * 1_800_000);
});
