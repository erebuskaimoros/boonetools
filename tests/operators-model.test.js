import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildConsensusVoteResponse,
  formatVoteResponseDuration
} from '../shared/node-votes/consensus-response.js';
import {
  OPERATOR_BP_DUST_THRESHOLD_RUNE,
  buildOperatorsModel,
  deriveRunebondOperatorName,
  filterOperators,
  sortOperators
} from '../src/lib/operators/model.js';
import {
  CENSOR_BP_DUST_THRESHOLD_RUNE,
  filterNodes,
  findActiveCensorBondExposure,
  getOperatorCensorFlag,
  normalizeNodesDashboard
} from '../src/lib/nodes/model.js';

function isoAt(baseMs, hoursOffset) {
  return new Date(baseMs + hoursOffset * 3_600_000).toISOString();
}

test('buildConsensusVoteResponse isolates 2/3 votes, splits economic value campaigns, and weights proposals equally per operator', () => {
  const baseMs = Date.parse('2026-10-01T00:00:00.000Z');
  const opA = 'thor1operatoraaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
  const opB = 'thor1operatorbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';
  const opC = 'thor1operatorccccccccccccccccccccccccccccccc';
  const nodeA1 = 'thor1nodea1aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
  const nodeA2 = 'thor1nodea2aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
  const nodeB1 = 'thor1nodeb1bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';
  const nodeC1 = 'thor1nodec1ccccccccccccccccccccccccccccccccc';

  const nodeToOperator = {
    [nodeA1]: opA,
    [nodeA2]: opA,
    [nodeB1]: opB,
    [nodeC1]: opC
  };

  const rows = [
    // Operational 3-vote key: MUST be excluded.
    { mimir_key: 'HALTBTCTRADING', mimir_category: 'operational', node_address: nodeA1, vote_value: '1', block_time: isoAt(baseMs, 0) },
    { mimir_key: 'HALTBTCTRADING', mimir_category: 'operational', node_address: nodeB1, vote_value: '1', block_time: isoAt(baseMs, 100) },
    { mimir_key: 'HALTBTCTRADING', mimir_category: 'operational', node_address: nodeC1, vote_value: '1', block_time: isoAt(baseMs, 200) },

    // Economic key campaign 1: MEMOLESSTXNCOST = 200000 at t=0h
    { mimir_key: 'MEMOLESSTXNCOST', mimir_category: 'economic', node_address: nodeB1, vote_value: '200000', block_time: isoAt(baseMs, 0) },
    { mimir_key: 'MEMOLESSTXNCOST', mimir_category: 'economic', node_address: nodeA1, vote_value: '200000', block_time: isoAt(baseMs, 4) },
    { mimir_key: 'MEMOLESSTXNCOST', mimir_category: 'economic', node_address: nodeA2, vote_value: '200000', block_time: isoAt(baseMs, 8) },
    { mimir_key: 'MEMOLESSTXNCOST', mimir_category: 'economic', node_address: nodeC1, vote_value: '200000', block_time: isoAt(baseMs, 12) },

    // Economic key campaign 2 (30 days later): MEMOLESSTXNCOST = 2000000 at t=720h
    // Must measure delay from 720h, NOT 0h!
    { mimir_key: 'MEMOLESSTXNCOST', mimir_category: 'economic', node_address: nodeA1, vote_value: '2000000', block_time: isoAt(baseMs, 720) },
    { mimir_key: 'MEMOLESSTXNCOST', mimir_category: 'economic', node_address: nodeB1, vote_value: '2000000', block_time: isoAt(baseMs, 726) },
    { mimir_key: 'MEMOLESSTXNCOST', mimir_category: 'economic', node_address: nodeC1, vote_value: '2000000', block_time: isoAt(baseMs, 738) },

    // ADR key: yes/no stances share one proposal timeline.
    { mimir_key: 'ADR032', mimir_category: 'economic', node_address: nodeA2, vote_value: '1', block_time: isoAt(baseMs, 800) },
    { mimir_key: 'ADR032', mimir_category: 'economic', node_address: nodeB1, vote_value: '0', block_time: isoAt(baseMs, 810) },
    { mimir_key: 'ADR032', mimir_category: 'economic', node_address: nodeC1, vote_value: '1', block_time: isoAt(baseMs, 820) },

    // Upgrade proposal: approve & reject share one proposal timeline.
    { mimir_key: 'UPGRADE-3.22.0', mimir_category: 'upgrade', node_address: nodeC1, vote_value: 'approve', block_time: isoAt(baseMs, 900) },
    { mimir_key: 'UPGRADE-3.22.0', mimir_category: 'upgrade', node_address: nodeA1, vote_value: 'approve', block_time: isoAt(baseMs, 902) },
    { mimir_key: 'UPGRADE-3.22.0', mimir_category: 'upgrade', node_address: nodeA2, vote_value: 'approve', block_time: isoAt(baseMs, 906) },
    { mimir_key: 'UPGRADE-3.22.0', mimir_category: 'upgrade', node_address: nodeB1, vote_value: 'reject', block_time: isoAt(baseMs, 908) },

    // Low-participation noise key (only 2 nodes < minNodes=3): excluded.
    { mimir_key: 'TYPOKEY', mimir_category: 'economic', node_address: nodeA1, vote_value: '1', block_time: isoAt(baseMs, 950) },
    { mimir_key: 'TYPOKEY', mimir_category: 'economic', node_address: nodeB1, vote_value: '1', block_time: isoAt(baseMs, 951) },

    // Removal event: excluded.
    { mimir_key: 'ADR032', mimir_category: 'economic', node_address: nodeA1, vote_value: '-1', vote_removed: true, block_time: isoAt(baseMs, 790) }
  ];

  const result = buildConsensusVoteResponse({
    rows,
    byVote: [
      { mimir_key: 'UPGRADE-3.22.0', passed_at: isoAt(baseMs, 910), consensus_ready: true },
      { mimir_key: 'MEMOLESSTXNCOST', passed_at: isoAt(baseMs, 740), consensus_ready: true }
    ],
    nodeToOperator,
    minNodes: 3
  });

  assert.equal(result.tracked_proposals, 4);
  assert.deepEqual(result.breakdown, { upgrade: 1, adr: 1, economic: 2, version: 0 });

  // opA earliest delays: MEMOLESSTXNCOST=200000 (4h), MEMOLESSTXNCOST=2000000 (0h), ADR032 (0h), UPGRADE-3.22.0 (2h)
  // Mean = (4 + 0 + 0 + 2) / 4 = 1.5h = 5,400,000 ms; Median = (0 + 2) / 2 = 1h = 3,600,000 ms
  assert.equal(result.by_operator[opA].voted_proposals, 4);
  assert.equal(result.by_operator[opA].avg_response_ms, 1.5 * 3_600_000);
  assert.equal(result.by_operator[opA].median_response_ms, 1 * 3_600_000);
  assert.equal(result.by_operator[opA].proposals['UPGRADE-3.22.0'].nodes_voted, 2);
  assert.equal(result.by_operator[opA].by_subtype.upgrade.avg_ms, 2 * 3_600_000);

  // opB delays: 0h, 6h, 10h, 8h -> mean = 6h, median = 7h
  assert.equal(result.by_operator[opB].avg_response_ms, 6 * 3_600_000);
  assert.equal(result.by_operator[opB].median_response_ms, 7 * 3_600_000);

  // opC delays: 12h, 18h, 20h, 0h -> mean = 12.5h, median = 15h
  assert.equal(result.by_operator[opC].avg_response_ms, 12.5 * 3_600_000);
  assert.equal(result.by_operator[opC].median_response_ms, 15 * 3_600_000);
});

test('buildConsensusVoteResponse penalizes missed votes when active at launch and spares newly activated nodes', () => {
  const baseMs = Date.parse('2026-10-01T00:00:00.000Z');
  const nowMs = Date.parse('2026-11-15T00:00:00.000Z');
  const opDiligent = 'thor1diligent000000000000000000000000000000';
  const opAbstainer = 'thor1abstainer00000000000000000000000000000';
  const opNewcomer = 'thor1newcomer000000000000000000000000000000';
  const opOther = 'thor1other000000000000000000000000000000000';

  const nodes = [
    // Active since block 28,000,000 (before both proposals)
    { node_address: 'thor1ndil', node_operator_address: opDiligent, status: 'Active', active_block_height: 28_000_000 },
    { node_address: 'thor1nabs', node_operator_address: opAbstainer, status: 'Active', active_block_height: 28_000_000 },
    { node_address: 'thor1noth', node_operator_address: opOther, status: 'Active', active_block_height: 28_000_000 },
    // Activated at block 28,500,000 (AFTER proposal 1 at 28,100,000, BEFORE proposal 2 at 28,600,000)
    { node_address: 'thor1nnew', node_operator_address: opNewcomer, status: 'Active', active_block_height: 28_500_000 }
  ];

  const byVote = [
    {
      mimir_key: 'UPGRADE-3.21.0',
      vote_kind: 'upgrade',
      mimir_category: 'upgrade',
      effective_history: [{ effective_value: 'approve', block_time: isoAt(baseMs, 24), change_source: '' }]
    },
    {
      // Never succeeded (still unpassed at nowMs = baseMs + 45d) -> uncapped elapsed penalty!
      mimir_key: 'ADR032',
      vote_kind: 'mimir',
      mimir_category: 'economic',
      current_value: null,
      effective_history: []
    },
    {
      mimir_key: 'UPGRADE-3.22.0',
      vote_kind: 'upgrade',
      mimir_category: 'upgrade',
      effective_history: [{ effective_value: 'approve', block_time: isoAt(baseMs, 972), change_source: '' }]
    }
  ];

  const rows = [
    // Proposal 1 (passed in 24h; launched at height 28,100,000 on Oct 1 -> missed penalty = 24h)
    { mimir_key: 'UPGRADE-3.21.0', mimir_category: 'upgrade', node_address: 'thor1noth', vote_value: 'approve', height: 28_100_000, block_time: isoAt(baseMs, 0) },
    { mimir_key: 'UPGRADE-3.21.0', mimir_category: 'upgrade', node_address: 'thor1ndil', vote_value: 'approve', height: 28_100_500, block_time: isoAt(baseMs, 6) },
    // Newcomer helpfully votes on old proposal after joining on Oct 30 (700h later): must be tagged pre-active, not ruin avg!
    { mimir_key: 'UPGRADE-3.21.0', mimir_category: 'upgrade', node_address: 'thor1nnew', vote_value: 'approve', height: 28_510_000, block_time: isoAt(baseMs, 700) },
    // Abstainer was active at 28,000,000 and NEVER voted on UPGRADE-3.21.0!

    // Proposal 2 (never passed; launched on Oct 1 -> uncapped penalty = 45d = 1080h)
    { mimir_key: 'ADR032', mimir_category: 'economic', node_address: 'thor1noth', vote_value: '1', height: 28_100_010, block_time: isoAt(baseMs, 0) },
    { mimir_key: 'ADR032', mimir_category: 'economic', node_address: 'thor1ndil', vote_value: '1', height: 28_100_600, block_time: isoAt(baseMs, 8) },
    { mimir_key: 'ADR032', mimir_category: 'economic', node_address: 'thor1nnew', vote_value: '1', height: 28_510_100, block_time: isoAt(baseMs, 700) },

    // Proposal 3 (passed in 12h; launched at height 28,600,000 on Nov 10 = baseMs + 960h)
    { mimir_key: 'UPGRADE-3.22.0', mimir_category: 'upgrade', node_address: 'thor1noth', vote_value: 'approve', height: 28_600_000, block_time: isoAt(baseMs, 960) },
    { mimir_key: 'UPGRADE-3.22.0', mimir_category: 'upgrade', node_address: 'thor1nnew', vote_value: 'approve', height: 28_600_100, block_time: isoAt(baseMs, 962) },
    { mimir_key: 'UPGRADE-3.22.0', mimir_category: 'upgrade', node_address: 'thor1nabs', vote_value: 'approve', height: 28_600_200, block_time: isoAt(baseMs, 964) },
    { mimir_key: 'UPGRADE-3.22.0', mimir_category: 'upgrade', node_address: 'thor1ndil', vote_value: 'approve', height: 28_600_500, block_time: isoAt(baseMs, 970) }
  ];

  const res = buildConsensusVoteResponse({ rows, byVote, nodes, minNodes: 3, nowMs });
  assert.equal(res.methodology_version, 4);
  assert.equal(res.missed_penalty_rule, 'until-passed-or-uncapped');

  // Verify passed vs unpassed penalty durations directly on proposals
  const propMap = Object.fromEntries(res.proposals.map((p) => [p.id, p]));
  assert.equal(propMap['UPGRADE-3.21.0'].passed, true);
  assert.equal(propMap['UPGRADE-3.21.0'].missed_penalty_ms, 24 * 3_600_000);
  assert.equal(propMap['ADR032'].passed, false);
  assert.equal(propMap['ADR032'].missed_penalty_ms, 45 * 86_400_000);
  assert.equal(propMap['UPGRADE-3.22.0'].passed, true);
  assert.equal(propMap['UPGRADE-3.22.0'].missed_penalty_ms, 12 * 3_600_000);

  // Diligent voted on all 3 eligible proposals (6h, 8h, 10h) -> avg = 8h, 0 missed.
  const dil = res.by_operator[opDiligent];
  assert.equal(dil.eligible_proposals, 3);
  assert.equal(dil.voted_proposals, 3);
  assert.equal(dil.missed_proposals, 0);
  assert.equal(dil.avg_response_ms, 8 * 3_600_000);

  // Abstainer voted on 1/3 (4h on P3), missed passed P1 (24h), and missed unpassed ADR032 (45d = 1080h uncapped!).
  const abs = res.by_operator[opAbstainer];
  assert.equal(abs.eligible_proposals, 3);
  assert.equal(abs.voted_proposals, 1);
  assert.equal(abs.missed_proposals, 2);
  assert.equal(abs.proposals['UPGRADE-3.21.0'].status, 'missed');
  assert.equal(abs.proposals['UPGRADE-3.21.0'].penalty_ms, 24 * 3_600_000);
  assert.equal(abs.proposals['ADR032'].status, 'missed');
  assert.equal(abs.proposals['ADR032'].penalty_ms, 45 * 86_400_000);
  assert.equal(abs.avg_response_ms, Math.round(((4 + 24 + 45 * 24) * 3_600_000) / 3));

  // Newcomer was only active for P3 (2h), NOT P1/ADR032 -> eligible = 1, avg = 2h, P1 tagged pre-active-voted.
  const newc = res.by_operator[opNewcomer];
  assert.equal(newc.eligible_proposals, 1);
  assert.equal(newc.voted_proposals, 1);
  assert.equal(newc.missed_proposals, 0);
  assert.equal(newc.avg_response_ms, 2 * 3_600_000);
  assert.equal(newc.proposals['UPGRADE-3.21.0'].status, 'pre-active-voted');
});

test('buildConsensusVoteResponse isolates superseded economic campaigns and pre-history adopted mimirs', () => {
  const augMs = Date.parse('2026-08-20T00:00:00.000Z');
  const octMs = Date.parse('2026-10-29T00:00:00.000Z');
  const nowMs = Date.parse('2026-12-11T00:00:00.000Z');
  const nodes = [
    { node_address: 'thor1n1', node_operator_address: 'thor1op1', status: 'Active', active_block_height: 27_000_000 },
    { node_address: 'thor1n2', node_operator_address: 'thor1op2', status: 'Active', active_block_height: 27_000_000 },
    { node_address: 'thor1n3', node_operator_address: 'thor1op3', status: 'Active', active_block_height: 27_000_000 },
    { node_address: 'thor1n4', node_operator_address: 'thor1op4', status: 'Active', active_block_height: 27_000_000 }
  ];
  const byVote = [
    {
      mimir_key: 'MEMOLESSTXNCOST',
      mimir_category: 'economic',
      current_value: '2000000',
      consensus_threshold: 3,
      effective_history: [
        { effective_value: '2000000', block_time: isoAt(octMs, 48), change_source: 'validator_consensus' }
      ]
    },
    {
      mimir_key: 'ENABLESWITCH-GAIA-XUSK',
      mimir_category: 'economic',
      current_value: '1',
      consensus_threshold: 4,
      effective_history: []
    }
  ];
  const rows = [
    // Superseded Aug campaign (=200000): 3rd vote (threshold=3) arrives at +10h, straggler at +72h
    { mimir_key: 'MEMOLESSTXNCOST', mimir_category: 'economic', node_address: 'thor1n1', vote_value: '200000', height: 27_100_000, block_time: isoAt(augMs, 0) },
    { mimir_key: 'MEMOLESSTXNCOST', mimir_category: 'economic', node_address: 'thor1n2', vote_value: '200000', height: 27_100_100, block_time: isoAt(augMs, 4) },
    { mimir_key: 'MEMOLESSTXNCOST', mimir_category: 'economic', node_address: 'thor1n3', vote_value: '200000', height: 27_100_200, block_time: isoAt(augMs, 10) },
    { mimir_key: 'MEMOLESSTXNCOST', mimir_category: 'economic', node_address: 'thor1n4', vote_value: '200000', height: 27_100_900, block_time: isoAt(augMs, 72) },
    // Later Oct campaign (=2000000): passed at +48h via validator_consensus
    { mimir_key: 'MEMOLESSTXNCOST', mimir_category: 'economic', node_address: 'thor1n1', vote_value: '2000000', height: 28_500_000, block_time: isoAt(octMs, 0) },
    { mimir_key: 'MEMOLESSTXNCOST', mimir_category: 'economic', node_address: 'thor1n2', vote_value: '2000000', height: 28_500_100, block_time: isoAt(octMs, 12) },
    { mimir_key: 'MEMOLESSTXNCOST', mimir_category: 'economic', node_address: 'thor1n3', vote_value: '2000000', height: 28_500_200, block_time: isoAt(octMs, 48) },
    // Adopted pre-history mimir (only 3 votes in history < threshold 4, but current_value=1 -> passed at span=30h)
    { mimir_key: 'ENABLESWITCH-GAIA-XUSK', mimir_category: 'economic', node_address: 'thor1n1', vote_value: '1', height: 27_050_000, block_time: isoAt(augMs, 0) },
    { mimir_key: 'ENABLESWITCH-GAIA-XUSK', mimir_category: 'economic', node_address: 'thor1n2', vote_value: '1', height: 27_050_100, block_time: isoAt(augMs, 10) },
    { mimir_key: 'ENABLESWITCH-GAIA-XUSK', mimir_category: 'economic', node_address: 'thor1n3', vote_value: '1', height: 27_050_200, block_time: isoAt(augMs, 30) }
  ];

  const res = buildConsensusVoteResponse({ rows, byVote, nodes, minNodes: 3, nowMs });
  const propMap = Object.fromEntries(res.proposals.map((p) => [p.id, p]));

  assert.equal(propMap['MEMOLESSTXNCOST=200000'].passed, true);
  assert.equal(propMap['MEMOLESSTXNCOST=200000'].missed_penalty_ms, 10 * 3_600_000);
  assert.equal(propMap['MEMOLESSTXNCOST=2000000'].passed, true);
  assert.equal(propMap['MEMOLESSTXNCOST=2000000'].missed_penalty_ms, 48 * 3_600_000);
  assert.equal(propMap['ENABLESWITCH-GAIA-XUSK=1'].passed, true);
  assert.equal(propMap['ENABLESWITCH-GAIA-XUSK=1'].missed_penalty_ms, 30 * 3_600_000);
});

test('formatVoteResponseDuration formats sub-minute, minutes, hours, days, and null', () => {
  assert.equal(formatVoteResponseDuration(null), '—');
  assert.equal(formatVoteResponseDuration(15_000), '<1m');
  assert.equal(formatVoteResponseDuration(22 * 60_000), '22m');
  assert.equal(formatVoteResponseDuration(5.7 * 3_600_000), '5.7h');
  assert.equal(formatVoteResponseDuration(72 * 3_600_000), '3.0d');
});

test('buildOperatorsModel aggregates fleet nodes, unique BPs, total vs own bond, slash pts, and sorting/filtering', () => {
  const op1 = 'thor1op1111111111111111111111111111111111111';
  const op2 = 'thor1op2222222222222222222222222222222222222';
  const op3 = 'thor1op3333333333333333333333333333333333333';
  const bpShared = 'thor1bpshared1111111111111111111111111111111';
  const bpOther = 'thor1bpother22222222222222222222222222222222';

  const snapshot = {
    height: 29_015_000,
    as_of: '2026-12-09T03:00:00Z',
    network: { rune_price_in_tor: '200000000' }, // $2.00
    mimir: {},
    constants: { int_64_values: { MinimumBondInRune: 30_000_000_000_000 } },
    runebond_nodes: [
      {
        node_address: 'thor1n11111111111111111111111111111111111111',
        min_rune: String(1_000 * 1e8),
        max_rune: String(250_000 * 1e8),
        description: 'Open RUNEBond listing'
      }
    ],
    nodes: [
      // op1: 2 active nodes sharing bpShared + 1 standby node
      {
        node_address: 'thor1n11111111111111111111111111111111111111',
        node_operator_address: op1,
        status: 'Active',
        version: '3.21.6',
        active_block_height: 29_015_000 - 144_000, // 10d at 6s/blk
        total_bond: String(1_000_000 * 1e8),
        slash_points: 40_000,
        current_award: String(10_000 * 1e8),
        bond_providers: {
          node_operator_fee: '1500',
          providers: [
            { bond_address: op1, bond: String(200_000 * 1e8) },
            { bond_address: bpShared, bond: String(800_000 * 1e8) }
          ]
        }
      },
      {
        node_address: 'thor1n12222222222222222222222222222222222222',
        node_operator_address: op1,
        status: 'Active',
        version: '3.21.6',
        total_bond: String(1_000_000 * 1e8),
        slash_points: 60_000,
        current_award: String(10_000 * 1e8),
        bond_providers: {
          node_operator_fee: '2500',
          providers: [
            { bond_address: bpShared, bond: String(700_000 * 1e8) },
            { bond_address: bpOther, bond: String(300_000 * 1e8) },
            { bond_address: 'thor1zero11111111111111111111111111111111111', bond: '0' }
          ]
        }
      },
      {
        node_address: 'thor1n1stby1111111111111111111111111111111111',
        node_operator_address: op1,
        status: 'Standby',
        preflight_status: { status: 'Ready' },
        version: '3.21.6',
        total_bond: String(500_000 * 1e8),
        slash_points: 0,
        bond_providers: {
          node_operator_fee: '1500',
          providers: [{ bond_address: op1, bond: String(500_000 * 1e8) }]
        }
      },
      // op2: 1 active self-bonded legacy node (empty providers array -> 100% own bond)
      {
        node_address: 'thor1n21111111111111111111111111111111111111',
        node_operator_address: op2,
        status: 'Active',
        version: '3.21.6',
        total_bond: String(800_000 * 1e8),
        slash_points: 20_000,
        current_award: String(8_000 * 1e8),
        bond_providers: { node_operator_fee: '1000', providers: [] }
      },
      // op3: 1 active jailed node with 0 own bond and no votes
      {
        node_address: 'thor1n31111111111111111111111111111111111111',
        node_operator_address: op3,
        status: 'Active',
        version: '3.21.5',
        total_bond: String(600_000 * 1e8),
        slash_points: 120_000,
        jail: { release_height: 29_020_000, reason: 'missed blocks' },
        bond_providers: {
          node_operator_fee: '9999',
          providers: [{ bond_address: bpOther, bond: String(600_000 * 1e8) }]
        }
      }
    ]
  };

  const consensusResponse = {
    min_nodes: 10,
    tracked_proposals: 10,
    breakdown: { upgrade: 2, adr: 3, economic: 5 },
    proposals: [
      { id: 'UPGRADE-3.22.0', key: 'UPGRADE-3.22.0', label: 'UPGRADE-3.22.0', subtype: 'upgrade', passed: true, node_count: 71, first_vote_at: '2026-12-03T21:00:00Z' }
    ],
    by_operator: {
      [op1]: {
        avg_response_ms: 8 * 3_600_000,
        median_response_ms: 6 * 3_600_000,
        voted_proposals: 9,
        tracked_proposals: 10,
        participation_pct: 90,
        by_subtype: {
          upgrade: { count: 2, avg_ms: 4 * 3_600_000, median_ms: 4 * 3_600_000 },
          adr: { count: 3, avg_ms: 10 * 3_600_000, median_ms: 8 * 3_600_000 },
          economic: { count: 4, avg_ms: 8 * 3_600_000, median_ms: 6 * 3_600_000 }
        },
        proposals: {
          'UPGRADE-3.22.0': { delay_ms: 2 * 3_600_000, nodes_voted: 2, voted_at: '2026-12-03T23:00:00Z', vote_value: 'approve' }
        }
      },
      [op2]: {
        avg_response_ms: 36 * 3_600_000,
        median_response_ms: 24 * 3_600_000,
        voted_proposals: 5,
        tracked_proposals: 10,
        participation_pct: 50,
        by_subtype: {
          upgrade: { count: 1, avg_ms: 24 * 3_600_000, median_ms: 24 * 3_600_000 },
          adr: { count: 1, avg_ms: 48 * 3_600_000, median_ms: 48 * 3_600_000 },
          economic: { count: 3, avg_ms: 36 * 3_600_000, median_ms: 24 * 3_600_000 }
        },
        proposals: {}
      }
    },
    by_node: {
      thor1n11111111111111111111111111111111111111: { avg_response_ms: 8 * 3_600_000, median_response_ms: 6 * 3_600_000, voted_proposals: 9, tracked_proposals: 10 }
    }
  };

  const leaderboard = {
    rows: [
      { node_address: 'thor1n11111111111111111111111111111111111111', avg_per_churn: 12_000, participation: 10 },
      { node_address: 'thor1n12222222222222222222222222222222222222', avg_per_churn: 18_000, participation: 10 }
    ]
  };

  const activeModel = buildOperatorsModel(snapshot, { scope: 'active', consensusResponse, leaderboard });
  assert.equal(activeModel.summary.operatorCount, 3);
  assert.equal(activeModel.summary.nodeCount, 4);

  const r1 = activeModel.operators.find((o) => o.operatorAddress === op1);
  assert.equal(r1.scopedNodeCount, 2);
  assert.equal(r1.standbyNodeCount, 1);
  // Unique funded BPs across op1's 2 active nodes: op1, bpShared (deduplicated!), bpOther = 3
  assert.equal(r1.uniqueBpCount, 3);
  assert.equal(r1.uniqueExternalBpCount, 2);
  assert.equal(r1.totalFundedPositions, 4);
  assert.equal(r1.whitelistedZeroCount, 1);
  assert.equal(r1.scopedBondRune, 2_000_000);
  assert.equal(r1.ownBondRune, 200_000);
  assert.equal(r1.ownBondPct, 10);
  assert.equal(r1.wAvgFeePct, 20);
  assert.equal(r1.totalSlashPoints, 100_000);
  assert.equal(r1.avgSlashPerNode, 50_000);
  assert.equal(r1.leaderboardAvgPerChurn, 15_000);
  assert.equal(r1.voteAvgResponseMs, 8 * 3_600_000);
  assert.equal(r1.isFastVoter, true);
  assert.equal(r1.hasRunebond, true);
  assert.equal(r1.runebondNodeCount, 1);
  assert.equal(r1.runebondCapacityRune, 250_000);
  const n11 = r1.nodes.find((n) => n.nodeAddress === 'thor1n11111111111111111111111111111111111111');
  assert.equal(n11.runebond.url, 'https://app.runebond.com/nodes/thor1n11111111111111111111111111111111111111');
  assert.equal(n11.ageBlocks, 144_000);
  assert.equal(Math.round(n11.ageDays), 10);
  const n1stby = r1.nodes.find((n) => n.nodeAddress === 'thor1n1stby1111111111111111111111111111111111');
  assert.equal(n1stby.ageDays, 0);

  const r2 = activeModel.operators.find((o) => o.operatorAddress === op2);
  assert.equal(r2.ownBondRune, 800_000);
  assert.equal(r2.ownBondPct, 100);
  assert.equal(r2.uniqueBpCount, 1);
  assert.equal(r2.isLowSlash, true);

  const r3 = activeModel.operators.find((o) => o.operatorAddress === op3);
  assert.equal(r3.ownBondRune, 0);
  assert.equal(r3.jailedCount, 1);
  assert.equal(r3.isHighFeeFleet, true);
  assert.equal(r3.isHighSlash, true);
  assert.equal(r3.voteAvgResponseMs, null);

  // Sorting by voteAvgResponseMs keeps null at the bottom for both asc and desc!
  const ascVote = sortOperators(activeModel.operators, 'voteAvgResponseMs', 'asc');
  assert.deepEqual(ascVote.map((o) => o.operatorAddress), [op1, op2, op3]);
  const descVote = sortOperators(activeModel.operators, 'voteAvgResponseMs', 'desc');
  assert.deepEqual(descVote.map((o) => o.operatorAddress), [op2, op1, op3]);

  // Quick filters
  assert.deepEqual(filterOperators(activeModel.operators, { quickFilter: 'multi-node' }).map((o) => o.operatorAddress), [op1]);
  assert.deepEqual(filterOperators(activeModel.operators, { quickFilter: 'self-bonded' }).map((o) => o.operatorAddress), [op2]);
  assert.deepEqual(filterOperators(activeModel.operators, { quickFilter: 'fast-voters' }).map((o) => o.operatorAddress), [op1]);
  assert.deepEqual(filterOperators(activeModel.operators, { quickFilter: 'no-votes' }).map((o) => o.operatorAddress), [op3]);
  assert.deepEqual(filterOperators(activeModel.operators, { quickFilter: 'high-slash' }).map((o) => o.operatorAddress), [op3]);
  assert.deepEqual(filterOperators(activeModel.operators, { quickFilter: 'runebond' }).map((o) => o.operatorAddress), [op1]);
  assert.deepEqual(filterOperators(activeModel.operators, { search: 'runebond' }).map((o) => o.operatorAddress), [op1]);

  // Scope 'all' includes op1's standby node
  const allModel = buildOperatorsModel(snapshot, { scope: 'all', consensusResponse });
  const r1All = allModel.operators.find((o) => o.operatorAddress === op1);
  assert.equal(r1All.scopedNodeCount, 3);
  assert.equal(r1All.scopedBondRune, 2_500_000);
  assert.equal(r1All.ownBondRune, 700_000);
});

test('censor operator flag tags censor operators on both Operators and Nodes models', () => {
  const k6jt = 'thor1tfm4q8u57qzsznpvh02s8j483aga63cl02k6jt';
  const o75l6 = 'thor169wy974lr2c8gsesgv4jjf7z6czgge5pfa75l6';
  const pgtt = 'thor16sa3k77lffrdqm854djjr9lgzv777sadrhpgtt';
  const o3n3a = 'thor1k8kmz5h7dfjthp56dducr9yxq4jjg9teju3n3a';
  const n8ln = 'thor1szt0v993la56rv2q05shjpur8pkjhgnnrdn8ln';
  const clean = 'thor145j86em232hwuh7h483eqe5shamnwp2wwqsg5j';

  assert.equal(getOperatorCensorFlag(k6jt)?.label, 'CENSOR');
  assert.equal(getOperatorCensorFlag(k6jt.toUpperCase())?.nodesVoted, 6);
  assert.equal(getOperatorCensorFlag(o75l6)?.label, 'CENSOR');
  assert.equal(getOperatorCensorFlag(pgtt)?.label, 'CENSOR');
  assert.equal(getOperatorCensorFlag(o3n3a)?.label, 'CENSOR');
  assert.equal(getOperatorCensorFlag(o3n3a)?.shortOp, '3n3a');
  assert.equal(getOperatorCensorFlag(n8ln)?.label, 'CENSOR');
  assert.equal(getOperatorCensorFlag(n8ln)?.shortOp, 'n8ln');
  assert.equal(getOperatorCensorFlag(clean), null);
  assert.match(getOperatorCensorFlag(k6jt).tooltip, /permissionless/i);
  assert.match(getOperatorCensorFlag(o75l6).detail, /Bybit/i);
  assert.match(getOperatorCensorFlag(pgtt).detail, /Bybit/i);
  assert.match(getOperatorCensorFlag(o3n3a).detail, /Bybit/i);
  assert.match(getOperatorCensorFlag(n8ln).detail, /HALTTRADING=1/);

  const snapshot = {
    network: { rune_price_in_tor: '50000000' },
    nodes: [
      {
        node_address: 'thor1nk6jt0000000000000000000000000000000001',
        node_operator_address: k6jt,
        status: 'Active',
        total_bond: '100000000000000',
        current_award: '1000000000000',
        slash_points: 1000,
        version: '3.21.6',
        bond_providers: { node_operator_fee: '2000', providers: [{ bond_address: k6jt, bond: '100000000000000' }] }
      },
      {
        node_address: 'thor1nclean000000000000000000000000000000001',
        node_operator_address: clean,
        status: 'Active',
        total_bond: '100000000000000',
        current_award: '1000000000000',
        slash_points: 1000,
        version: '3.21.6',
        bond_providers: { node_operator_fee: '1000', providers: [{ bond_address: clean, bond: '100000000000000' }] }
      }
    ]
  };
  const opModel = buildOperatorsModel(snapshot, { scope: 'active' });
  assert.equal(opModel.operators.find((o) => o.operatorAddress === k6jt)?.censorFlag?.label, 'CENSOR');
  assert.equal(opModel.operators.find((o) => o.operatorAddress === clean)?.censorFlag, null);
  assert.deepEqual(
    filterOperators(opModel.operators, { search: 'censor' }).map((o) => o.operatorAddress),
    [k6jt]
  );

  const nodesModel = normalizeNodesDashboard({ snapshot });
  assert.equal(nodesModel.nodes.find((n) => n.operatorAddress === k6jt)?.operatorCensorFlag?.label, 'CENSOR');
  assert.equal(nodesModel.nodes.find((n) => n.operatorAddress === clean)?.operatorCensorFlag, null);
  assert.deepEqual(
    filterNodes(nodesModel.nodes, { search: 'censor' }).map((n) => n.operatorAddress),
    [k6jt]
  );
});

test('findActiveCensorBondExposure blocks active non-dust censor BPs and ignores dust, standby, and clean BPs', () => {
  const k6jt = 'thor1tfm4q8u57qzsznpvh02s8j483aga63cl02k6jt';
  const n8ln = 'thor1szt0v993la56rv2q05shjpur8pkjhgnnrdn8ln';
  const cleanOp = 'thor145j86em232hwuh7h483eqe5shamnwp2wwqsg5j';
  const activeCensorBp = 'thor1a8wjscwgac7ts78p38dfjp9rgnq7k5g8ywrh83';
  const dustBp = 'thor1m24nuaxr5g42qec3mc73ucdk7zwf9qsrmkjhx6';
  const standbyOnlyBp = 'thor1standbybp000000000000000000000000000001';
  const cleanBp = 'thor1cleanbp00000000000000000000000000000001';

  const nodes = [
    {
      node_address: 'thor19uyg2vvsja9cfpejdj0c6pm7exfk87envj5s5h',
      node_operator_address: n8ln,
      status: 'Active',
      bond_providers: {
        providers: [
          { bond_address: activeCensorBp, bond: String(44_688 * 1e8) },
          { bond_address: dustBp, bond: String(Math.round(1.07 * 1e8)) },
          { bond_address: n8ln, bond: String(5 * 1e8) }
        ]
      }
    },
    {
      node_address: 'thor1standbycensor00000000000000000000000001',
      node_operator_address: k6jt,
      status: 'Standby',
      bond_providers: {
        providers: [{ bond_address: standbyOnlyBp, bond: String(500_000 * 1e8) }]
      }
    },
    {
      node_address: 'thor1cleannode000000000000000000000000000001',
      node_operator_address: cleanOp,
      status: 'Active',
      bond_providers: {
        providers: [
          { bond_address: cleanBp, bond: String(100_000 * 1e8) },
          { bond_address: dustBp, bond: String(180_000 * 1e8) }
        ]
      }
    }
  ];

  assert.equal(CENSOR_BP_DUST_THRESHOLD_RUNE, 10);

  const blocked = findActiveCensorBondExposure([cleanBp, activeCensorBp.toUpperCase()], nodes);
  assert.ok(blocked);
  assert.deepEqual(blocked.blockedAddresses.map((a) => a.shortAddress), ['rh83']);
  assert.deepEqual(blocked.operators.map((o) => o.shortOp), ['n8ln']);
  assert.deepEqual(blocked.nodes.map((n) => n.shortNode), ['5s5h']);

  assert.equal(findActiveCensorBondExposure(dustBp, nodes), null);
  assert.equal(findActiveCensorBondExposure(standbyOnlyBp, nodes), null);
  assert.equal(findActiveCensorBondExposure(cleanBp, nodes), null);

  const blockedOp = findActiveCensorBondExposure(n8ln, nodes);
  assert.ok(blockedOp);
  assert.equal(blockedOp.blockedAddresses[0].isCensorOperator, true);
  assert.equal(blockedOp.isOperatorOnly, true);

  // Flagged censor operator addresses stay blocked even without active nodes or loaded node lists.
  const blockedOpNoNodes = findActiveCensorBondExposure(k6jt.toUpperCase(), []);
  assert.ok(blockedOpNoNodes);
  assert.equal(blockedOpNoNodes.isOperatorOnly, true);
  assert.equal(blockedOpNoNodes.hasDirectCensorOperator, true);
  assert.deepEqual(blockedOpNoNodes.operators.map((o) => o.shortOp), ['k6jt']);
});

test('buildOperatorsModel excludes external BP dust (< 10 RUNE) while always counting the operator address', () => {
  const opLowSelf = 'thor1oplowself000000000000000000000000000001';
  const opZeroSelf = 'thor1opzeroself00000000000000000000000000001';
  const realBp = 'thor1realbp000000000000000000000000000000001';
  const dustTiny = 'thor1dusttiny0000000000000000000000000000001';
  const dustNine = 'thor1dustnine0000000000000000000000000000001';
  const bpTenExact = 'thor1bptenexact00000000000000000000000000001';

  assert.equal(OPERATOR_BP_DUST_THRESHOLD_RUNE, 10);

  const snapshot = {
    network: { rune_price_in_tor: '100000000' },
    nodes: [
      {
        node_address: 'thor1nodea0000000000000000000000000000000001',
        node_operator_address: opLowSelf,
        status: 'Active',
        version: '3.21.6',
        total_bond: String(500_011 * 1e8),
        bond_providers: {
          node_operator_fee: '1500',
          providers: [
            { bond_address: opLowSelf, bond: String(Math.round(0.8 * 1e8)) },
            { bond_address: realBp, bond: String(500_000 * 1e8) },
            { bond_address: bpTenExact, bond: String(10 * 1e8) },
            { bond_address: dustTiny, bond: '14700' },
            { bond_address: dustNine, bond: String(Math.round(9.99 * 1e8)) },
            { bond_address: 'thor1whitelistedzero000000000000000000000001', bond: '0' }
          ]
        }
      },
      {
        node_address: 'thor1nodeb0000000000000000000000000000000001',
        node_operator_address: opZeroSelf,
        status: 'Active',
        version: '3.21.6',
        total_bond: String(400_000 * 1e8),
        bond_providers: {
          node_operator_fee: '2000',
          providers: [
            { bond_address: opZeroSelf, bond: '0' },
            { bond_address: realBp, bond: String(400_000 * 1e8) },
            { bond_address: dustTiny, bond: String(Math.round(1.5 * 1e8)) }
          ]
        }
      }
    ]
  };

  const model = buildOperatorsModel(snapshot, { scope: 'active' });
  const rLow = model.operators.find((o) => o.operatorAddress === opLowSelf);
  // Operator (0.8 RUNE) + realBp + bpTenExact = 3; dustTiny and dustNine excluded.
  assert.equal(rLow.uniqueBpCount, 3);
  assert.equal(rLow.uniqueExternalBpCount, 2);
  assert.equal(rLow.uniqueDustBpCount, 2);
  assert.equal(rLow.whitelistedZeroCount, 1);
  assert.equal(rLow.nodes[0].fundedBpCount, 3);
  assert.equal(rLow.nodes[0].dustBpCount, 2);
  // Bond accounting retains exact funded base units.
  assert.ok(rLow.ownBondRune > 0.79 && rLow.ownBondRune < 0.81);

  const rZero = model.operators.find((o) => o.operatorAddress === opZeroSelf);
  // Operator (0 RUNE) always counted + realBp = 2; dustTiny excluded.
  assert.equal(rZero.uniqueBpCount, 2);
  assert.equal(rZero.uniqueExternalBpCount, 1);
  assert.equal(rZero.uniqueDustBpCount, 1);
  assert.equal(rZero.whitelistedZeroCount, 0);
  assert.equal(rZero.nodes[0].fundedBpCount, 2);
});

test('buildConsensusVoteResponse counts rolling network version updates while excluding hard forks, finalize_block auto-bumps, and pre-window tails', () => {
  const baseMs = Date.UTC(2026, 11, 1, 0, 0, 0);
  const hour = 3_600_000;
  // 6 active nodes -> 2/3 threshold = ceil(4) = 4; 5 existed before v3.22.2 launch (height 29,000,000), 1 joined later.
  const nodes = [
    { node_address: 'thor1n0', node_operator_address: 'thor1op0', status: 'Active', active_block_height: 28_500_000 },
    { node_address: 'thor1n1', node_operator_address: 'thor1op1', status: 'Active', active_block_height: 28_500_000 },
    { node_address: 'thor1n2', node_operator_address: 'thor1op2', status: 'Active', active_block_height: 28_500_000 },
    { node_address: 'thor1n3', node_operator_address: 'thor1op3', status: 'Active', active_block_height: 28_500_000 },
    { node_address: 'thor1n4', node_operator_address: 'thor1op4', status: 'Active', active_block_height: 28_500_000 },
    { node_address: 'thor1n5', node_operator_address: 'thor1op5', status: 'Active', active_block_height: 29_050_000 }
  ];

  const versionRows = [
    // Rolling patch 3.22.2: 4 of 5 active-at-launch nodes update at +0h, +1h, +3h, +5h -> reaches 2/3 (4) at +5h.
    // thor1op4 misses 3.22.2 -> penalized +5h (time to 2/3 adoption).
    // thor1op5 joined later -> not-active, not penalized.
    { node_address: 'thor1n0', node_operator_address: 'thor1op0', node_status: 'Active', version: '3.22.2', height: 29_000_000, block_time: new Date(baseMs).toISOString(), origin: 'tx' },
    { node_address: 'thor1n1', node_operator_address: 'thor1op1', node_status: 'Active', version: '3.22.2', height: 29_000_600, block_time: new Date(baseMs + 1 * hour).toISOString(), origin: 'tx' },
    { node_address: 'thor1n2', node_operator_address: 'thor1op2', node_status: 'Active', version: '3.22.2', height: 29_001_800, block_time: new Date(baseMs + 3 * hour).toISOString(), origin: 'tx' },
    { node_address: 'thor1n3', node_operator_address: 'thor1op3', node_status: 'Active', version: '3.22.2', height: 29_003_000, block_time: new Date(baseMs + 5 * hour).toISOString(), origin: 'tx' },
    // Duplicate rebroadcast by n0 later must not worsen n0's delay.
    { node_address: 'thor1n0', node_operator_address: 'thor1op0', node_status: 'Active', version: '3.22.2', height: 29_006_000, block_time: new Date(baseMs + 10 * hour).toISOString(), origin: 'tx' },

    // Newer rolling patch 3.22.3 actively rolling out (2 nodes >= minNodes=2, > 3.22.2, < threshold=4) -> OPEN, uncapped penalty!
    { node_address: 'thor1n0', node_operator_address: 'thor1op0', node_status: 'Active', version: '3.22.3', height: 29_060_000, block_time: new Date(baseMs + 20 * hour).toISOString(), origin: 'tx' },
    { node_address: 'thor1n1', node_operator_address: 'thor1op1', node_status: 'Active', version: '3.22.3', height: 29_060_600, block_time: new Date(baseMs + 22 * hour).toISOString(), origin: 'tx' },

    // Scheduled hard fork 3.22.0 (also present in upgradeProposals) -> MUST be excluded from version subtype.
    { node_address: 'thor1n0', node_operator_address: 'thor1op0', node_status: 'Active', version: '3.22.0', height: 28_800_000, block_time: new Date(baseMs - 48 * hour).toISOString(), origin: 'tx' },
    { node_address: 'thor1n1', node_operator_address: 'thor1op1', node_status: 'Active', version: '3.22.0', height: 28_800_010, block_time: new Date(baseMs - 47 * hour).toISOString(), origin: 'tx' },
    { node_address: 'thor1n2', node_operator_address: 'thor1op2', node_status: 'Active', version: '3.22.0', height: 28_800_020, block_time: new Date(baseMs - 46 * hour).toISOString(), origin: 'tx' },
    { node_address: 'thor1n3', node_operator_address: 'thor1op3', node_status: 'Active', version: '3.22.0', height: 28_800_030, block_time: new Date(baseMs - 45 * hour).toISOString(), origin: 'tx' },

    // Pre-window lower version tail 3.20.3 (only 2 nodes < threshold=4 and < 3.22.2) -> MUST be excluded.
    { node_address: 'thor1n0', node_operator_address: 'thor1op0', node_status: 'Active', version: '3.20.3', height: 28_600_000, block_time: new Date(baseMs - 72 * hour).toISOString(), origin: 'tx' },
    { node_address: 'thor1n1', node_operator_address: 'thor1op1', node_status: 'Active', version: '3.20.3', height: 28_600_100, block_time: new Date(baseMs - 71 * hour).toISOString(), origin: 'tx' },

    // Finalize-block auto-bump for 3.22.4 -> MUST be excluded.
    { node_address: 'thor1n0', node_operator_address: 'thor1op0', node_status: 'Active', version: '3.22.4', height: 29_070_000, block_time: new Date(baseMs + 25 * hour).toISOString(), origin: 'finalize_block' },
    { node_address: 'thor1n1', node_operator_address: 'thor1op1', node_status: 'Active', version: '3.22.4', height: 29_070_000, block_time: new Date(baseMs + 25 * hour).toISOString(), origin: 'finalize_block' }
  ];

  const nowMs = baseMs + 30 * hour; // 10h after 3.22.3 launched
  const res = buildConsensusVoteResponse({
    rows: [],
    versionRows,
    upgradeProposals: [{ name: '3.22.0', height: 28_800_000, approved: true }],
    activeNodeCount: 6,
    currentVersion: '3.22.2',
    nodes,
    minNodes: 2,
    nowMs
  });

  assert.equal(res.methodology_version, 4);
  assert.equal(res.tracked_proposals, 2);
  assert.deepEqual(res.breakdown, { upgrade: 0, adr: 0, economic: 0, version: 2 });

  const v3222 = res.proposals.find((p) => p.id === 'VERSION-3.22.2');
  const v3223 = res.proposals.find((p) => p.id === 'VERSION-3.22.3');
  assert.ok(v3222 && v3222.passed === true && v3222.label === 'v3.22.2');
  assert.equal(v3222.missed_penalty_ms, 5 * hour);
  assert.ok(v3223 && v3223.passed === false && v3223.label === 'v3.22.3');
  assert.equal(v3223.missed_penalty_ms, 10 * hour);

  // op0 updated first on both -> avg 0
  assert.equal(res.by_operator.thor1op0.avg_response_ms, 0);
  assert.equal(res.by_operator.thor1op0.by_subtype.version.count, 2);
  // op1 updated +1h on 3.22.2 and +2h on 3.22.3 -> avg 1.5h
  assert.equal(res.by_operator.thor1op1.avg_response_ms, 1.5 * hour);
  // op4 missed both -> penalized 5h (adopted) + 10h (open uncapped) -> avg 7.5h
  assert.equal(res.by_operator.thor1op4.voted_proposals, 0);
  assert.equal(res.by_operator.thor1op4.missed_proposals, 2);
  assert.equal(res.by_operator.thor1op4.avg_response_ms, 7.5 * hour);
  // op5 joined after 3.22.2 (29,050,000 > 29,000,000), before 3.22.3 (29,050,000 <= 29,060,000) -> only eligible for 3.22.3!
  assert.equal(res.by_operator.thor1op5.eligible_proposals, 1);
  assert.equal(res.by_operator.thor1op5.missed_proposals, 1);
  assert.equal(res.by_operator.thor1op5.avg_response_ms, 10 * hour);
  assert.equal(res.by_operator.thor1op5.proposals['VERSION-3.22.2'].status, 'not-active');
});

test('deriveRunebondOperatorName collapses numbered node names, joins distinct names, and buildOperatorsModel exposes searchable runebondName', () => {
  assert.equal(deriveRunebondOperatorName([
    { runebond: { name: 'Coin Phoenix Node 1' } },
    { runebond: { name: 'Coin Phoenix Node 2' } },
    { runebond: { name: 'Coin Phoenix Node 3' } }
  ]), 'Coin Phoenix Node');
  assert.equal(deriveRunebondOperatorName([
    { runebond: { name: 'Berkana' } },
    { runebond: { name: 'Uruz' } }
  ]), 'Berkana / Uruz');
  assert.equal(deriveRunebondOperatorName([
    { runebond: { name: 'Node' } },
    { runebond: { name: '?' } }
  ]), '');

  const makeNode = (addr, op, bond = 100_000) => ({
    node_address: addr,
    node_operator_address: op,
    status: 'Active',
    version: '3.22.2',
    total_bond: String(bond * 1e8),
    bond_providers: {
      node_operator_fee: '2000',
      providers: [{ bond_address: op, bond: String(bond * 1e8) }]
    }
  });
  const model = buildOperatorsModel({
    network: { rune_price_in_tor: '100000000' },
    lastblock: [{ thorchain: 29_000_000 }],
    nodes: [
      makeNode('thor1jnlg', 'thor1sg5j'),
      makeNode('thor1c3aj', 'thor1sg5j'),
      makeNode('thor1mxp4', 'thor1fuwz'),
      makeNode('thor1anon', 'thor1no00')
    ],
    runebond_nodes: [
      { node_address: 'thor1jnlg', min_rune: 1e11, max_rune: 5e13, name: 'Coin Phoenix Node 1' },
      { node_address: 'thor1c3aj', min_rune: 1e11, max_rune: 5e13, name: 'Coin Phoenix Node 2' },
      { node_address: 'thor1mxp4', min_rune: 1e11, max_rune: 5e13, name: 'NightWatch' }
    ]
  });

  const phoenix = model.operators.find((o) => o.operatorAddress === 'thor1sg5j');
  const nightwatch = model.operators.find((o) => o.operatorAddress === 'thor1fuwz');
  const anon = model.operators.find((o) => o.operatorAddress === 'thor1no00');

  assert.equal(phoenix?.runebondName, 'Coin Phoenix Node');
  assert.equal(nightwatch?.runebondName, 'NightWatch');
  assert.equal(anon?.runebondName, '');

  const matchedByName = filterOperators(model.operators, { search: 'nightwatch' });
  assert.deepEqual(matchedByName.map((o) => o.operatorAddress), ['thor1fuwz']);
  const matchedByNodeName = filterOperators(model.operators, { search: 'coin phoenix' });
  assert.deepEqual(matchedByNodeName.map((o) => o.operatorAddress), ['thor1sg5j']);
});

test('buildOperatorsModel extracts current-churn operational Mimir votes per operator including split stances', () => {
  const makeNode = (addr, op, bond = 100_000) => ({
    node_address: addr,
    node_operator_address: op,
    status: 'Active',
    version: '3.22.3',
    total_bond: String(bond * 1e8),
    bond_providers: {
      node_operator_fee: '2000',
      providers: [{ bond_address: op, bond: String(bond * 1e8) }]
    }
  });

  const snapshot = {
    network: { rune_price_in_tor: '100000000' },
    lastblock: [{ thorchain: 29_146_084 }],
    nodes: [
      makeNode('thor1jnlg', 'thor1sg5j'),
      makeNode('thor1c3aj', 'thor1sg5j'),
      makeNode('thor1h5d6', 'thor1sg5j'),
      makeNode('thor1maya', 'thor1mayaop'),
      makeNode('thor1idle', 'thor1idleop')
    ]
  };

  const votesSummary = {
    chain_state: { complete: true, last_churn_height: 29_125_592 },
    by_vote: [
      {
        mimir_key: 'HALTSIGNINGBTC',
        vote_category: 'operational',
        current_vote_source: 'thornode-active-node-mimir',
        current_value: 0,
        consensus_threshold: 3,
        consensus_ready: true,
        latest_vote_at: '2026-12-17T23:24:10.000Z',
        latest_height: 29_141_494,
        values: [
          { value: '0', count: 3, is_active: true, votes_to_consensus: 0, nodes: ['thor1c3aj', 'thor1h5d6', 'thor1maya'] },
          { value: '1', count: 2, is_active: false, votes_to_consensus: 1, nodes: ['thor1jnlg'] }
        ]
      },
      {
        mimir_key: 'HALTXMRCHAIN',
        vote_category: 'operational',
        current_vote_source: 'thornode-active-node-mimir',
        current_value: 1,
        consensus_threshold: 3,
        consensus_ready: true,
        latest_vote_at: '2026-12-17T15:11:06.000Z',
        latest_height: 29_136_499,
        values: [
          { value: '1', count: 7, is_active: true, votes_to_consensus: 0, nodes: ['thor1jnlg', 'thor1c3aj', 'thor1maya'] }
        ]
      },
      {
        // Economic mimir must be excluded from operational tab.
        mimir_key: 'ADR032',
        vote_category: 'economic',
        current_vote_source: 'thornode-active-node-mimir',
        current_value: 1,
        consensus_threshold: 62,
        values: [{ value: '1', count: 70, is_active: true, nodes: ['thor1jnlg'] }]
      },
      {
        // Historical fallback must not leak prior-churn stances.
        mimir_key: 'HALTOLDCHAIN',
        vote_category: 'operational',
        current_vote_source: 'stored-latest-stance',
        current_value: 0,
        consensus_threshold: 3,
        values: [{ value: '1', count: 4, is_active: false, nodes: ['thor1idle'] }]
      }
    ]
  };

  const model = buildOperatorsModel(snapshot, { votesSummary });
  assert.equal(model.operationalVotesAvailable, true);
  assert.equal(model.lastChurnHeight, 29_125_592);

  const sg5j = model.operators.find((o) => o.operatorAddress === 'thor1sg5j');
  const maya = model.operators.find((o) => o.operatorAddress === 'thor1mayaop');
  const idle = model.operators.find((o) => o.operatorAddress === 'thor1idleop');

  assert.equal(sg5j.operationalVoteKeyCount, 2);
  assert.equal(sg5j.operationalVoteNodeCount, 5);
  assert.equal(sg5j.operationalVotes.length, 3);
  assert.deepEqual(
    sg5j.operationalVotes.map((v) => ({
      key: v.mimirKey,
      val: v.voteValue,
      cnt: v.opNodeCount,
      split: v.isSplit,
      active: v.isActiveValue
    })),
    [
      { key: 'HALTSIGNINGBTC', val: '0', cnt: 2, split: true, active: true },
      { key: 'HALTSIGNINGBTC', val: '1', cnt: 1, split: true, active: false },
      { key: 'HALTXMRCHAIN', val: '1', cnt: 2, split: false, active: true }
    ]
  );

  assert.equal(maya.operationalVoteKeyCount, 2);
  assert.equal(maya.operationalVoteNodeCount, 2);
  assert.equal(maya.operationalVotes.every((v) => !v.isSplit), true);

  assert.equal(idle.operationalVoteKeyCount, 0);
  assert.deepEqual(idle.operationalVotes, []);

  // Incomplete chain_state disables current-churn operational votes rather than showing stale data.
  const incompleteModel = buildOperatorsModel(snapshot, {
    votesSummary: { ...votesSummary, chain_state: { complete: false } }
  });
  assert.equal(incompleteModel.operationalVotesAvailable, false);
  assert.equal(incompleteModel.operators[0].operationalVoteKeyCount, 0);
});

test('2/3 consensus NODES VOTED counts only nodes active at proposal time (excluding standby/later-joined nodes)', () => {
  const baseMs = Date.UTC(2026, 11, 10, 0, 0, 0);
  const hour = 3_600_000;
  const opK6jt = 'thor1k6jtop00000000000000000000000000000001';
  const opOther = 'thor1otherop000000000000000000000000000001';

  const makeNode = (addr, op, status, activeHeight = 0) => ({
    node_address: addr,
    node_operator_address: op,
    status,
    version: '3.22.3',
    active_block_height: activeHeight,
    total_bond: String(300_000 * 1e8),
    bond_providers: {
      node_operator_fee: '2000',
      providers: [{ bond_address: op, bond: String(300_000 * 1e8) }]
    }
  });

  // k6jt has 7 Active nodes (5 since 25M, 1 since 28.7M, 1 since 29.125M) + 3 Standby nodes = 10 total.
  const nodes = [
    makeNode('thor1k1', opK6jt, 'Active', 25_000_000),
    makeNode('thor1k2', opK6jt, 'Active', 25_000_000),
    makeNode('thor1k3', opK6jt, 'Active', 25_000_000),
    makeNode('thor1k4', opK6jt, 'Active', 25_000_000),
    makeNode('thor1k5', opK6jt, 'Active', 25_000_000),
    makeNode('thor1k6', opK6jt, 'Active', 28_766_910),
    makeNode('thor1k7', opK6jt, 'Active', 29_125_592),
    makeNode('thor1ks1', opK6jt, 'Standby', 0),
    makeNode('thor1ks2', opK6jt, 'Standby', 0),
    makeNode('thor1ks3', opK6jt, 'Standby', 0),
    makeNode('thor1o1', opOther, 'Active', 25_000_000),
    makeNode('thor1o2', opOther, 'Active', 25_000_000)
  ];

  const rows = [
    // Proposal at 28,600,000: only 5 of k6jt's nodes were active; all 5 voted.
    ...['thor1k1', 'thor1k2', 'thor1k3', 'thor1k4', 'thor1k5', 'thor1o1', 'thor1o2'].map((addr, idx) => ({
      mimir_key: 'SOLANCHORMARGINSECONDS',
      mimir_category: 'economic',
      node_address: addr,
      vote_value: '8',
      height: 28_600_000 + idx,
      block_time: new Date(baseMs - 48 * hour + idx * 60_000).toISOString()
    })),
    // Proposal at 29,139,000: all 7 active nodes of k6jt were active; k6jt missed it (0/7, NOT 0/10).
    ...['thor1o1', 'thor1o2'].map((addr, idx) => ({
      mimir_key: 'ENABLEMONOVAULTKEYGEN',
      mimir_category: 'economic',
      node_address: addr,
      vote_value: '1',
      height: 29_139_000 + idx,
      block_time: new Date(baseMs + idx * 60_000).toISOString()
    }))
  ];

  // Version rollout at 29,130,000: 7 active k6jt nodes + 2 standby k6jt nodes broadcast set_version.
  // Standby nodes MUST NOT inflate nodes_voted or nodes_eligible!
  const versionRows = [
    ...['thor1k1', 'thor1k2', 'thor1k3', 'thor1k4', 'thor1k5', 'thor1k6', 'thor1k7'].map((addr, idx) => ({
      node_address: addr,
      node_operator_address: opK6jt,
      node_status: 'Active',
      version: '3.22.3',
      height: 29_130_000 + idx,
      block_time: new Date(baseMs - 10 * hour + idx * 60_000).toISOString(),
      origin: 'tx'
    })),
    {
      node_address: 'thor1ks1',
      node_operator_address: opK6jt,
      node_status: 'Standby',
      version: '3.22.3',
      height: 29_130_050,
      block_time: new Date(baseMs - 9 * hour).toISOString(),
      origin: 'tx'
    },
    {
      node_address: 'thor1ks2',
      node_operator_address: opK6jt,
      node_status: 'Standby',
      version: '3.22.3',
      height: 29_130_060,
      block_time: new Date(baseMs - 9 * hour).toISOString(),
      origin: 'tx'
    }
  ];

  const consensus = buildConsensusVoteResponse({
    rows,
    versionRows,
    activeNodeCount: 9,
    nodes,
    minNodes: 2,
    nowMs: baseMs + 2 * hour
  });

  const model = buildOperatorsModel(
    { network: { rune_price_in_tor: '100000000' }, lastblock: [{ thorchain: 29_140_000 }], nodes },
    { consensusResponse: consensus }
  );
  const op = model.operators.find((o) => o.operatorAddress === opK6jt);
  assert.equal(op.totalNodeCount, 10);
  assert.equal(op.activeNodeCount, 7);

  const sol = op.voteProposals.find((p) => p.id === 'SOLANCHORMARGINSECONDS=8');
  assert.equal(sol.nodesVoted, 5);
  assert.equal(sol.nodesEligible, 5);

  const mono = op.voteProposals.find((p) => p.id === 'ENABLEMONOVAULTKEYGEN=1');
  assert.equal(mono.nodesVoted, 0);
  assert.equal(mono.nodesEligible, 7);

  const ver = op.voteProposals.find((p) => p.id === 'VERSION-3.22.3');
  assert.equal(ver.nodesVoted, 7);
  assert.equal(ver.nodesEligible, 7);

  // Also test fallback when backend consensus_response omits nodes_eligible (e.g., pre-backend deploy).
  const legacyConsensus = structuredClone(consensus);
  for (const prop of Object.values(legacyConsensus.by_operator[opK6jt].proposals)) {
    delete prop.nodes_eligible;
  }
  const fallbackModel = buildOperatorsModel(
    { network: { rune_price_in_tor: '100000000' }, lastblock: [{ thorchain: 29_140_000 }], nodes },
    { consensusResponse: legacyConsensus }
  );
  const fallbackOp = fallbackModel.operators.find((o) => o.operatorAddress === opK6jt);
  assert.equal(fallbackOp.voteProposals.find((p) => p.id === 'SOLANCHORMARGINSECONDS=8').nodesEligible, 5);
  assert.equal(fallbackOp.voteProposals.find((p) => p.id === 'ENABLEMONOVAULTKEYGEN=1').nodesEligible, 7);
  assert.equal(fallbackOp.voteProposals.find((p) => p.id === 'VERSION-3.22.3').nodesEligible, 7);
});
