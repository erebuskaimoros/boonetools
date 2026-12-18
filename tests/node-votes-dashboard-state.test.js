import test from 'node:test';
import assert from 'node:assert/strict';

import {
  createDrawerController,
  findChangedDashboardIdentities,
  formatVoteEventValue,
  isVoteRemovalEvent,
  mergeDrawerHistoryPage,
  mergeNodeVotesDashboard,
  voteHistoryEventId
} from '../src/lib/node-votes/dashboard-state.js';
import {
  bondedStancesForVoteRow,
  filterNodeRowsByQuery,
  filterVoteHistoryForBondProvider,
  filterVoteRowsByQuery,
  isThorBondProviderAddress,
  resolveBondProviderNodes
} from '../src/lib/node-votes/bond-provider-filter.js';

process.env.DATABASE_URL ||= 'postgres://test:test@127.0.0.1:1/test';
const { voteEventHistoryRows } = await import('../backend/src/handlers/node-votes.js');

test('summary refresh preserves already-loaded vote and node drill-down rows', () => {
  const current = {
    generated_at: '2026-08-14T13:30:00Z',
    stats: { total_vote_events: 100 },
    by_vote: [{
      mimir_key: 'ADR029',
      leader_count: 63,
      node_votes: [{ node_address: 'thor1node', vote_value: '1' }],
      vote_history: [{ event_key: 'vote-1', height: 27_424_700 }],
      effective_history: [{ effective_value: '1', height: 27_424_700 }],
      detail_pagination: { has_next: true, next_cursor: 'older-votes' }
    }],
    by_node: [{
      node_address: 'thor1node',
      unique_keys: 4,
      vote_history: [{ event_key: 'vote-1', mimir_key: 'ADR029' }],
      detail_pagination: { has_next: true, next_cursor: 'older-node-votes' }
    }]
  };
  const refreshedSummary = {
    generated_at: '2026-08-14T13:31:00Z',
    stats: { total_vote_events: 101 },
    by_vote: [{
      mimir_key: 'ADR029',
      leader_count: 64,
      effective_history: [{ effective_value: '1', height: 27_424_771 }]
    }],
    by_node: [{
      node_address: 'thor1node',
      unique_keys: 5
    }]
  };

  const merged = mergeNodeVotesDashboard(current, refreshedSummary);

  assert.equal(merged.generated_at, refreshedSummary.generated_at);
  assert.equal(merged.stats.total_vote_events, 101);
  assert.equal(merged.by_vote[0].leader_count, 64);
  assert.deepEqual(merged.by_vote[0].effective_history, refreshedSummary.by_vote[0].effective_history);
  assert.deepEqual(merged.by_vote[0].node_votes, current.by_vote[0].node_votes);
  assert.deepEqual(merged.by_vote[0].vote_history, current.by_vote[0].vote_history);
  assert.deepEqual(merged.by_vote[0].detail_pagination, current.by_vote[0].detail_pagination);
  assert.equal(merged.by_node[0].unique_keys, 5);
  assert.deepEqual(merged.by_node[0].vote_history, current.by_node[0].vote_history);
  assert.deepEqual(merged.by_node[0].detail_pagination, current.by_node[0].detail_pagination);
});

test('summary refresh does not resurrect drill-down state for rows no longer returned', () => {
  const merged = mergeNodeVotesDashboard({
    by_vote: [{ mimir_key: 'REMOVED', vote_history: [{ event_key: 'old' }] }],
    by_node: [{ node_address: 'thor1old', vote_history: [{ event_key: 'old' }] }]
  }, {
    by_vote: [{ mimir_key: 'NEW' }],
    by_node: [{ node_address: 'thor1new' }]
  });

  assert.deepEqual(merged.by_vote, [{ mimir_key: 'NEW' }]);
  assert.deepEqual(merged.by_node, [{ node_address: 'thor1new' }]);
});

test('vote tracker key links read and write the key query parameter', async () => {
  const { voteTrackerKeyFilter, voteTrackerSearchWithKey } = await import('../src/lib/node-votes/dashboard-state.js');
  assert.equal(voteTrackerKeyFilter('?key=ADR030'), 'ADR030');
  assert.equal(voteTrackerKeyFilter('?source=desktop-app&key=%20L1SLIPMINBPS-BTC.BTC%20'), 'L1SLIPMINBPS-BTC.BTC');
  assert.equal(voteTrackerKeyFilter('?other=1'), '');
  assert.equal(voteTrackerKeyFilter(''), '');
  assert.equal(voteTrackerKeyFilter(`?key=${'A'.repeat(500)}`).length, 120);

  assert.equal(voteTrackerSearchWithKey('', 'ADR030'), '?key=ADR030');
  assert.equal(voteTrackerSearchWithKey('?source=desktop-app', ' ADR030 '), '?source=desktop-app&key=ADR030');
  assert.equal(voteTrackerSearchWithKey('?key=ADR030&source=desktop-app', ''), '?source=desktop-app');
  assert.equal(voteTrackerSearchWithKey('?key=ADR030', '   '), '');
  assert.equal(voteTrackerSearchWithKey('?key=ADR030', 'ADR030'), '?key=ADR030');
});

function makeBackendHistoryRows(count, { startHeight = 28_900_000, key = 'ADR030' } = {}) {
  const raw = [];
  for (let i = 0; i < count; i += 1) {
    const height = startHeight + i;
    const txId = `TX${String(height).padStart(8, '0')}`;
    raw.push({
      canonical_key: `node-vote:${txId}:0`,
      event_key: `${txId}:0`,
      tx_id: txId,
      height,
      event_index: 0,
      block_time: new Date(Date.parse('2026-12-01T00:00:00.000Z') + i * 6_000).toISOString(),
      mimir_key: key,
      node_address: `thor1node${i % 10}`,
      operator_address: `thor1op${i % 10}`,
      node_status: 'Active',
      vote_value: i % 5 === 0 ? '-1' : '1',
      source: 'ws'
    });
  }
  // Produce the REAL handler DTO (newest first)
  return voteEventHistoryRows(raw);
}

test('B5: overlap-proven pagination merge uses real handler DTO, keeps older tail on overlap, and restarts cleanly on >200 non-overlapping burst', () => {
  // 450 historical events total (newest = index 0 at height 28900449, oldest = index 449 at height 28900000)
  const initialAll = makeBackendHistoryRows(450, { startHeight: 28_900_000 });
  // Verify real DTO exposes canonical event_id + ordering tuple.
  assert.equal(initialAll[0].event_id, 'node-vote:TX28900449:0');
  assert.equal(initialAll[0].block_height, 28_900_449);
  assert.equal(initialAll[0].event_index, 0);
  assert.equal(voteHistoryEventId(initialAll[0]), 'node-vote:TX28900449:0');

  // User opened drawer (page 1: 200 rows) and clicked "Load older" (page 2: 200 rows) -> 400 rows loaded, 50 remaining.
  const page1 = initialAll.slice(0, 200);
  const page2 = initialAll.slice(200, 400);
  const afterAppend = mergeDrawerHistoryPage({
    existingHistory: page1,
    existingPagination: { limit: 200, returned: 200, has_next: true, next_cursor: 'cursor-p1' },
    incomingHistory: page2,
    incomingPagination: { limit: 200, returned: 200, has_next: true, next_cursor: 'cursor-p2' },
    append: true
  });
  assert.equal(afterAppend.vote_history.length, 400);
  assert.equal(afterAppend.oldestCursor, 'cursor-p2');

  // Case 1: 3 new votes arrive (heights 28900450..28900452) -> fresh page 1 overlaps existing page 1!
  const burst3 = makeBackendHistoryRows(3, { startHeight: 28_900_450 });
  const refreshedPage1 = [...burst3, ...initialAll.slice(0, 197)];
  const mergedOverlap = mergeDrawerHistoryPage({
    existingHistory: afterAppend.vote_history,
    existingPagination: afterAppend.detail_pagination,
    incomingHistory: refreshedPage1,
    incomingPagination: { limit: 200, returned: 200, has_next: true, next_cursor: 'cursor-new-p1' },
    append: false
  });
  assert.equal(mergedOverlap.overlapProven, true);
  assert.equal(mergedOverlap.restartedPagination, false);
  assert.equal(mergedOverlap.vote_history.length, 403, '3 new rows prepended + all 400 retained with zero duplicates');
  assert.equal(mergedOverlap.oldestCursor, 'cursor-p2', 'oldest cursor retained for Load older');
  assert.deepEqual(mergedOverlap.newEventIds, burst3.map((row) => row.event_id));
  assert.equal(new Set(mergedOverlap.vote_history.map(voteHistoryEventId)).size, 403);

  // Case 2 (Astra B5): >200 new votes arrive (205 new votes -> zero overlap with existingHistory)!
  const burst205 = makeBackendHistoryRows(205, { startHeight: 28_900_453 });
  const freshBurstPage1 = burst205.slice(0, 200);
  const mergedBurst = mergeDrawerHistoryPage({
    existingHistory: mergedOverlap.vote_history,
    existingPagination: mergedOverlap.detail_pagination,
    incomingHistory: freshBurstPage1,
    incomingPagination: { limit: 200, returned: 200, has_next: true, next_cursor: 'cursor-burst-p1' },
    append: false
  });
  assert.equal(mergedBurst.overlapProven, false);
  assert.equal(mergedBurst.restartedPagination, true, 'must restart pagination cleanly rather than silently skipping 5 middle rows');
  assert.equal(mergedBurst.vote_history.length, 200);
  assert.equal(mergedBurst.oldestCursor, 'cursor-burst-p1');
  assert.equal(mergedBurst.vote_history[0].event_id, burst205[0].event_id);
});

test('B5/H3: drawer controller queues invalidation during concurrent Load older, rejects stale completions, and replaces authoritative stances including vote removals', async () => {
  const controller = createDrawerController();
  const baseRows = makeBackendHistoryRows(6, { startHeight: 28_900_000 });
  const newVote = makeBackendHistoryRows(1, { startHeight: 28_900_006 });

  let rowState = {
    mimir_key: 'ADR030',
    node_votes: [{ node_address: 'thor1node0', vote_value: '1', vote_removed: false }],
    vote_history: baseRows.slice(0, 3),
    detail_pagination: { has_next: true, next_cursor: 'cursor-1' }
  };

  let resolveAppend;
  let fetchCount = 0;
  const fetchLog = [];

  const fetcher = async ({ cursor, append, forceRefresh, revision }) => {
    fetchCount += 1;
    fetchLog.push({ fetchCount, cursor, append, forceRefresh, revision });
    if (append) {
      await new Promise((resolve) => { resolveAppend = resolve; });
      return {
        model_revision: 'rev-1',
        node_votes: rowState.node_votes,
        vote_history: baseRows.slice(3, 6),
        pagination: { has_next: false, next_cursor: '' }
      };
    }
    return {
      model_revision: 'rev-2',
      // Authoritative stance includes a vote removal!
      node_votes: [{ node_address: 'thor1node0', vote_value: null, latest_action_value: '-1', vote_removed: true }],
      vote_history: [...newVote, ...baseRows.slice(0, 2)],
      pagination: { has_next: true, next_cursor: 'cursor-fresh-1' }
    };
  };

  const applyUpdate = ({ payload, merged }) => {
    rowState = {
      ...rowState,
      node_votes: payload.node_votes,
      vote_history: merged.vote_history,
      detail_pagination: merged.detail_pagination
    };
  };

  // Start "Load older" (append: true)
  const appendPromise = controller.run('ADR030', {
    append: true,
    getCurrentRow: () => rowState,
    fetcher,
    onApply: applyUpdate
  });

  // While append is in flight, an SSE invalidation arrives -> must queue pendingRerun, NOT drop!
  const queuedResult = await controller.run('ADR030', {
    append: false,
    silent: true,
    forceRefresh: true,
    revision: 'rev-2',
    getCurrentRow: () => rowState,
    fetcher,
    onApply: applyUpdate
  });
  assert.equal(queuedResult.queued, true);
  assert.equal(controller.get('ADR030').pendingRerun, true);

  // Resolve append -> append applies page 2, then coalesced rerun fetches rev-2 and merges onto pages 1+2!
  resolveAppend();
  await appendPromise;

  assert.equal(fetchLog.length, 2);
  assert.equal(fetchLog[0].append, true);
  assert.equal(fetchLog[1].append, false);
  assert.equal(fetchLog[1].forceRefresh, true);
  assert.equal(fetchLog[1].revision, 'rev-2');
  assert.equal(rowState.vote_history.length, 7, 'page 1 + page 2 + 1 new vote merged cleanly');
  assert.equal(rowState.vote_history[0].event_id, newVote[0].event_id);
  assert.equal(rowState.detail_pagination.has_next, false, 'retained oldest pagination from page 2');
  assert.equal(rowState.node_votes[0].vote_removed, true, 'authoritative vote removal applied');

  // Stale completion rejection: invalidate drawer while a slow request is in flight.
  let resolveSlow;
  let staleApplied = false;
  const slowPromise = controller.run('ADR030', {
    append: false,
    getCurrentRow: () => rowState,
    fetcher: async () => new Promise((resolve) => { resolveSlow = resolve; }),
    onApply: () => { staleApplied = true; }
  });
  controller.invalidate('ADR030');
  resolveSlow({
    model_revision: 'rev-old',
    node_votes: [],
    vote_history: [],
    pagination: null
  });
  const slowOutcome = await slowPromise;
  assert.equal(slowOutcome.stale, true);
  assert.equal(staleApplied, false, 'stale completion after invalidation must be rejected');
});

test('B5: closed drawers invalidate when detail.event_count or latest_height changes (both SSE and polling), while open drawer preserves rows during summary merge', () => {
  const current = {
    model_revision: 'rev-1',
    by_vote: [
      {
        mimir_key: 'OPEN_KEY',
        latest_height: 100,
        detail: { event_count: 5 },
        vote_history: [{ event_id: 'e1' }],
        node_votes: [{ node_address: 'thor1a', vote_value: '1' }],
        detail_pagination: { has_next: false, next_cursor: '' }
      },
      {
        mimir_key: 'CLOSED_CHANGED_KEY',
        latest_height: 100,
        detail: { event_count: 5 },
        vote_history: [{ event_id: 'e2' }],
        node_votes: [{ node_address: 'thor1b', vote_value: '1' }],
        detail_pagination: { has_next: false, next_cursor: '' }
      },
      {
        mimir_key: 'CLOSED_UNCHANGED_KEY',
        latest_height: 90,
        detail: { event_count: 3 },
        vote_history: [{ event_id: 'e3' }],
        node_votes: [{ node_address: 'thor1c', vote_value: '1' }],
        detail_pagination: { has_next: false, next_cursor: '' }
      }
    ],
    by_node: [
      {
        node_address: 'thor1closed_changed',
        latest_height: 100,
        detail: { event_count: 4 },
        vote_history: [{ event_id: 'n1' }],
        detail_pagination: { has_next: false, next_cursor: '' }
      }
    ]
  };

  const refreshed = {
    model_revision: 'rev-2',
    by_vote: [
      { mimir_key: 'OPEN_KEY', latest_height: 105, detail: { event_count: 6 } },
      { mimir_key: 'CLOSED_CHANGED_KEY', latest_height: 105, detail: { event_count: 6 } },
      { mimir_key: 'CLOSED_UNCHANGED_KEY', latest_height: 90, detail: { event_count: 3 } }
    ],
    by_node: [
      { node_address: 'thor1closed_changed', latest_height: 105, detail: { event_count: 5 } }
    ]
  };

  const diff = findChangedDashboardIdentities(current, refreshed);
  assert.ok(diff.changedVoteDetails.has('OPEN_KEY'));
  assert.ok(diff.changedVoteDetails.has('CLOSED_CHANGED_KEY'));
  assert.ok(!diff.changedVoteDetails.has('CLOSED_UNCHANGED_KEY'));
  assert.ok(diff.changedNodeDetails.has('thor1closed_changed'));

  const merged = mergeNodeVotesDashboard(current, refreshed, {
    openVoteKey: 'OPEN_KEY',
    openNodeAddress: ''
  });

  // Open drawer keeps its rows during summary merge so it does not flash empty while silent refetch runs.
  assert.deepEqual(merged.by_vote[0].vote_history, current.by_vote[0].vote_history);
  // Closed drawer whose event_count/latest_height changed has stale cached detail evicted!
  assert.equal(Object.hasOwn(merged.by_vote[1], 'vote_history'), false);
  assert.equal(Object.hasOwn(merged.by_vote[1], 'node_votes'), false);
  assert.equal(Object.hasOwn(merged.by_vote[1], 'detail_pagination'), false);
  // Closed drawer with unchanged metadata retains its cached detail.
  assert.deepEqual(merged.by_vote[2].vote_history, current.by_vote[2].vote_history);
  // Closed node drawer with changed event_count/latest_height is evicted!
  assert.equal(Object.hasOwn(merged.by_node[0], 'vote_history'), false);
});

test('bond-provider filter recognizes valid THOR account and contract addresses only', () => {
  const accountAddr = 'thor120mpler6mkgdszaz6pah65crjenmjr74futj97';
  const contractAddr = 'thor1enhmz57mpn4umspa8hqgqwwqpe02q4hpqmqr0k2zftxr8fu3nxmqjy3tqx';
  assert.equal(isThorBondProviderAddress(`  ${accountAddr.toUpperCase()}  `), accountAddr);
  assert.equal(isThorBondProviderAddress(contractAddr), contractAddr);
  assert.equal(isThorBondProviderAddress('ADR030'), '');
  assert.equal(isThorBondProviderAddress('futj97'), '');
  assert.equal(isThorBondProviderAddress('thor1short'), '');
  assert.equal(isThorBondProviderAddress('thor1b0mpler6mkgdszaz6pah65crjenmjr74futj97'), '');
});

test('bond-provider filter resolves funded nodes, ignores dust/zero slots, and filters By Vote and By Node', () => {
  const bpAddr = 'thor120mpler6mkgdszaz6pah65crjenmjr74futj97';
  const opA = 'thor1qpaaaa22222222222222222222222222222222';
  const opB = 'thor1qpcccc33333333333333333333333333333333';
  const nodeActiveBig = 'thor1nqdeaa2222222222222222222222222222c3aj';
  const nodeActiveSmall = 'thor1nqdecc3333333333333333333333333333jnlg';
  const nodeStandby = 'thor1nqdedd4444444444444444444444444444stqy';
  const nodeZeroSlot = 'thor1nqdeee5555555555555555555555555555zerq';
  const nodeDustSlot = 'thor1nqdeff6666666666666666666666666666dust';
  const nodeOther = 'thor1nqdegg7777777777777777777777777777qthr';

  const snapshotNodes = [
    {
      node_address: nodeActiveSmall,
      node_operator_address: opA,
      status: 'Active',
      bond_providers: {
        providers: [{ bond_address: bpAddr, bond: String(10_000 * 1e8) }]
      }
    },
    {
      node_address: nodeActiveBig,
      node_operator_address: opA,
      status: 'Active',
      bond_providers: {
        providers: [{ bond_address: bpAddr, bond: String(250_000 * 1e8) }]
      }
    },
    {
      node_address: nodeStandby,
      node_operator_address: opB,
      status: 'Standby',
      bond_providers: {
        providers: [{ bond_address: bpAddr, bond: String(500_000 * 1e8) }]
      }
    },
    {
      node_address: nodeZeroSlot,
      node_operator_address: opB,
      status: 'Active',
      bond_providers: {
        providers: [{ bond_address: bpAddr, bond: '0' }]
      }
    },
    {
      node_address: nodeDustSlot,
      node_operator_address: opB,
      status: 'Active',
      bond_providers: {
        providers: [{ bond_address: bpAddr, bond: String(0.5 * 1e8) }]
      }
    },
    {
      node_address: nodeOther,
      node_operator_address: opB,
      status: 'Active',
      bond_providers: {
        providers: [{ bond_address: 'thor1other222222222222222222222222222222222', bond: String(100_000 * 1e8) }]
      }
    }
  ];

  const match = resolveBondProviderNodes(bpAddr, snapshotNodes);
  assert.ok(match);
  assert.equal(match.isDirectNode, false);
  assert.equal(match.isDirectOperator, false);
  assert.equal(match.activeCount, 2);
  assert.equal(match.standbyCount, 1);
  assert.equal(match.totalBondRune, 760_000);
  // Active nodes sorted before Standby, then highest bond descending.
  assert.deepEqual(
    match.nodes.map((item) => item.nodeAddress),
    [nodeActiveBig, nodeActiveSmall, nodeStandby]
  );

  // Legacy node with empty providers falls back to node_operator_address.
  const legacyMatch = resolveBondProviderNodes(opA, [{
    node_address: nodeActiveBig,
    node_operator_address: opA,
    status: 'Active',
    total_bond: String(300_000 * 1e8),
    bond_providers: { providers: [] }
  }]);
  assert.equal(legacyMatch.isDirectOperator, true);
  assert.deepEqual(legacyMatch.nodes.map((item) => item.nodeAddress), [nodeActiveBig]);

  const voteRows = [
    {
      mimir_key: 'UPGRADE-3.22.0',
      mimir_category: 'upgrade',
      values: [
        { value: 'approve', nodes: [nodeActiveBig, nodeOther], operators: [opA, opB] }
      ]
    },
    {
      mimir_key: 'ADR030',
      mimir_category: 'economic',
      values: [
        { value: '1', nodes: [nodeActiveBig, nodeActiveSmall], operators: [opA] }
      ]
    },
    {
      mimir_key: 'UNRELATEDKEY',
      mimir_category: 'operational',
      values: [
        { value: '1', nodes: [nodeOther, nodeZeroSlot, nodeDustSlot], operators: [opB] }
      ]
    }
  ];

  const filteredVotes = filterVoteRowsByQuery(voteRows, {
    term: bpAddr,
    category: 'all',
    bpMatch: match,
    getCategory: (row) => row.mimir_category
  });
  assert.deepEqual(filteredVotes.map((row) => row.mimir_key), ['UPGRADE-3.22.0', 'ADR030']);

  // Stance summary tracks voted vs missing active bonded nodes (ignoring standby).
  const upgradeStances = bondedStancesForVoteRow(voteRows[0], match);
  assert.equal(upgradeStances.stances.length, 1);
  assert.equal(upgradeStances.stances[0].value, 'approve');
  assert.deepEqual(upgradeStances.stances[0].nodes.map((item) => item.shortNode), ['.c3aj']);
  assert.equal(upgradeStances.votedActiveCount, 1);
  assert.equal(upgradeStances.missingActiveCount, 1);

  const nodeRows = [
    { node_address: nodeActiveBig, operator_address: opA, node_status: 'Active', category_counts: { upgrade: 1, economic: 1 } },
    { node_address: nodeStandby, operator_address: opB, node_status: 'Standby', category_counts: { economic: 1 } },
    { node_address: nodeZeroSlot, operator_address: opB, node_status: 'Active', category_counts: { operational: 1 } },
    { node_address: nodeOther, operator_address: opB, node_status: 'Active', category_counts: { upgrade: 1 } }
  ];

  const filteredNodes = filterNodeRowsByQuery(nodeRows, {
    term: bpAddr,
    category: 'all',
    bpMatch: match
  });
  assert.deepEqual(filteredNodes.map((row) => row.node_address), [nodeActiveBig, nodeStandby]);

  // Expanded vote history filters to bonded nodes by default and falls back when 0 match.
  const history = [
    { event_id: 'e1', node_address: nodeOther, vote_value: 'approve' },
    { event_id: 'e2', node_address: nodeActiveBig, vote_value: 'approve' }
  ];
  const bondedOnly = filterVoteHistoryForBondProvider(history, match, { onlyBonded: true });
  assert.equal(bondedOnly.filtered, true);
  assert.equal(bondedOnly.bondedCount, 1);
  assert.deepEqual(bondedOnly.rows.map((row) => row.event_id), ['e2']);

  const allShown = filterVoteHistoryForBondProvider(history, match, { onlyBonded: false });
  assert.equal(allShown.filtered, false);
  assert.equal(allShown.rows.length, 2);

  const emptyBondedPage = filterVoteHistoryForBondProvider([history[0]], match, { onlyBonded: true });
  assert.equal(emptyBondedPage.filtered, false);
  assert.equal(emptyBondedPage.bondedCount, 0);
  assert.equal(emptyBondedPage.rows.length, 1);
});

test('vote event formatter preserves -1 values while flagging removals', () => {
  assert.equal(isVoteRemovalEvent({ vote_value: '-1', vote_removed: true }), true);
  assert.equal(formatVoteEventValue({ vote_value: '-1', vote_removed: true }), '-1');

  assert.equal(isVoteRemovalEvent({ vote_value: '-1' }), true);
  assert.equal(formatVoteEventValue({ vote_value: '-1' }), '-1');

  assert.equal(isVoteRemovalEvent({ vote_value: null, latest_action_value: '-1', vote_removed: true }), true);
  assert.equal(formatVoteEventValue({ vote_value: null, latest_action_value: '-1', vote_removed: true }), '-1');
  assert.equal(formatVoteEventValue({ vote_value: null, vote_removed: true }), '-1');

  assert.equal(isVoteRemovalEvent({ vote_value: '0', vote_removed: false }), false);
  assert.equal(formatVoteEventValue({ vote_value: '0', vote_removed: false }), '0');
  assert.equal(formatVoteEventValue({ vote_value: 'approve' }, { isUpgrade: true }), 'APPROVE');
  assert.equal(formatVoteEventValue({ vote_value: null }), '-');
});
